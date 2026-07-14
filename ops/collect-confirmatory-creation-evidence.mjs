import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress } from "viem";
import { UNISWAP_DEPLOYMENTS } from "../dist/src/constants.js";
import {
  BLOCKSCOUT_CONTRACT_API,
  confirmatoryCreationEvidenceSourceSha256,
  parseContractCreationResponse,
} from "../dist/src/risk/generate-cohort-manifest.js";
import { verifyConfirmatoryFreeze } from "../dist/src/research/confirmatory-freeze.js";

const ROOT = "/home/openclaw/Code/memecoin-lab";
const FREEZE_PATH = resolve(ROOT, "confirmatory-freeze-v1.json");
const DATABASE_PATH = resolve(ROOT, "data/memecoin-lab.sqlite");
const OUTPUT_PATH = resolve(ROOT, "data/confirmatory/creation-evidence.json");
const ROBINHOOD_PUBLIC_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const BATCH_SIZE = 10;
const OWNERSHIP_TRANSFERRED_TOPIC = "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PORTAL_TOKEN_CREATED_TOPIC = "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603";
const ZERO_WORD = `0x${"0".repeat(64)}`;
const EIP1167_RUNTIME_PATTERN = /^0x363d3d373d3d3d363d73[0-9a-fA-F]{40}5af43d82803e903d91602b57fd5bf3$/u;
const RPC_PROOF_KEYS = [
  "requestedAddress",
  "lastAbsentBlock",
  "firstCodeBlock",
  "chainIdResponse",
  "previousBlockResponse",
  "previousCodeResponse",
  "creationCodeResponse",
  "logsResponse",
  "transactionResponse",
  "receiptResponse",
  "blockResponse",
];

function sleep(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

class UnsupportedCreationShapeError extends Error {}

function addressSet(addresses) {
  return new Set(addresses.map((address) => getAddress(address).toLowerCase()));
}

function requireSameAddresses(actual, expected, label) {
  const actualSet = addressSet(actual);
  const expectedSet = addressSet(expected);
  if (actualSet.size !== actual.length || expectedSet.size !== expected.length ||
      actualSet.size !== expectedSet.size || [...actualSet].some((address) => !expectedSet.has(address))) {
    throw new Error(`${label} does not have exact unique address coverage`);
  }
}

function record(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function successfulRpcResult(response, label) {
  const value = record(response, `${label} response`);
  if (value.jsonrpc !== "2.0" || !Object.hasOwn(value, "id") ||
      !Object.hasOwn(value, "result") || value.error !== undefined) {
    throw new Error(`${label} is not a successful JSON-RPC response`);
  }
  return value.result;
}

function hexQuantity(value, label) {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/u.test(value)) {
    throw new TypeError(`${label} must be a canonical hex quantity`);
  }
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`${label} exceeds the safe integer range`);
  return parsed;
}

function blockTag(blockNumber) {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new RangeError("Block number must be a nonnegative safe integer");
  }
  return `0x${blockNumber.toString(16)}`;
}

function hash(value, label) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(value)) {
    throw new TypeError(`${label} must be a 32-byte hash`);
  }
  return value.toLowerCase();
}

function addressWord(address) {
  return getAddress(address).toLowerCase().slice(2).padStart(64, "0");
}

function parseRpcLog(value, label) {
  const log = record(value, label);
  if (!Array.isArray(log.topics) || log.topics.some((topic) =>
    typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(topic))) {
    throw new TypeError(`${label}.topics must contain 32-byte hashes`);
  }
  if (typeof log.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/u.test(log.data)) {
    throw new TypeError(`${label}.data must be hex bytes`);
  }
  return {
    address: getAddress(String(log.address)),
    blockNumber: hexQuantity(log.blockNumber, `${label}.blockNumber`),
    blockHash: hash(log.blockHash, `${label}.blockHash`),
    transactionHash: hash(log.transactionHash, `${label}.transactionHash`),
    logIndex: hexQuantity(log.logIndex, `${label}.logIndex`),
    topics: log.topics.map((topic) => topic.toLowerCase()),
    data: log.data.toLowerCase(),
  };
}

function logIdentity(log) {
  return [log.blockHash, log.transactionHash, log.logIndex, log.address.toLowerCase(),
    log.topics.join(","), log.data].join(":");
}

function validateRpcCreationProof(proofValue) {
  const proof = record(proofValue, "RPC creation proof");
  const keys = Object.keys(proof);
  if (keys.length !== RPC_PROOF_KEYS.length ||
      RPC_PROOF_KEYS.some((key) => !Object.hasOwn(proof, key)) ||
      keys.some((key) => !RPC_PROOF_KEYS.includes(key))) {
    throw new Error("RPC creation proof does not have the exact schema-v2 fields");
  }

  const targetAddress = getAddress(String(proof.requestedAddress));
  const lastAbsentBlock = proof.lastAbsentBlock;
  const firstCodeBlock = proof.firstCodeBlock;
  if (!Number.isSafeInteger(lastAbsentBlock) || lastAbsentBlock < 0 ||
      !Number.isSafeInteger(firstCodeBlock) || lastAbsentBlock + 1 !== firstCodeBlock) {
    throw new Error("RPC creation proof must use adjacent nonnegative block numbers");
  }
  if (hexQuantity(successfulRpcResult(proof.chainIdResponse, "Chain-ID response"), "Chain ID") !== 4663) {
    throw new Error("RPC creation proof must come from Robinhood Chain ID 4663");
  }
  const previousBlock = record(
    successfulRpcResult(proof.previousBlockResponse, "Previous-block response"),
    "Previous block",
  );
  if (hexQuantity(previousBlock.number, "Previous block number") !== lastAbsentBlock) {
    throw new Error("Previous block response does not match lastAbsentBlock");
  }
  const previousBlockHash = hash(previousBlock.hash, "Previous block hash");
  if (successfulRpcResult(proof.previousCodeResponse, "Previous-code response") !== "0x") {
    throw new Error("Target code is not absent at the previous block");
  }
  const creationCode = successfulRpcResult(proof.creationCodeResponse, "Creation-code response");
  if (typeof creationCode !== "string" || !EIP1167_RUNTIME_PATTERN.test(creationCode)) {
    throw new Error("Target code is not exact EIP-1167 runtime at the creation block");
  }

  const rawLogs = successfulRpcResult(proof.logsResponse, "Creation-logs response");
  if (!Array.isArray(rawLogs) || rawLogs.length === 0) {
    throw new Error("Creation-block target log query returned no logs");
  }
  const logs = rawLogs.map((log, index) => parseRpcLog(log, `Creation log ${index}`));
  if (logs.some((log) => log.address.toLowerCase() !== targetAddress.toLowerCase() ||
      log.blockNumber !== firstCodeBlock)) {
    throw new Error("Creation log query returned a different address or block");
  }
  const transactionHashes = new Set(logs.map((log) => log.transactionHash));
  const blockHashes = new Set(logs.map((log) => log.blockHash));
  if (transactionHashes.size !== 1 || blockHashes.size !== 1) {
    throw new Error("Target initialization does not identify exactly one transaction and block hash");
  }
  const transactionHash = logs[0].transactionHash;
  const blockHash = logs[0].blockHash;

  const transaction = record(
    successfulRpcResult(proof.transactionResponse, "Creation-transaction response"),
    "Creation transaction",
  );
  if (hash(transaction.hash, "Creation transaction hash") !== transactionHash ||
      hexQuantity(transaction.blockNumber, "Creation transaction blockNumber") !== firstCodeBlock ||
      hash(transaction.blockHash, "Creation transaction blockHash") !== blockHash) {
    throw new Error("Creation transaction identity does not match the target logs");
  }
  getAddress(String(transaction.from));
  if (transaction.to === null || transaction.to === undefined) {
    throw new Error("Creation transaction must have a non-null factory target");
  }
  const factoryAddress = getAddress(String(transaction.to));

  const receipt = record(
    successfulRpcResult(proof.receiptResponse, "Creation-receipt response"),
    "Creation receipt",
  );
  if (hexQuantity(receipt.status, "Creation receipt status") !== 1 ||
      hash(receipt.transactionHash, "Creation receipt transactionHash") !== transactionHash ||
      hexQuantity(receipt.blockNumber, "Creation receipt blockNumber") !== firstCodeBlock ||
      hash(receipt.blockHash, "Creation receipt blockHash") !== blockHash ||
      getAddress(String(receipt.from)).toLowerCase() !== getAddress(String(transaction.from)).toLowerCase() ||
      receipt.to === null || getAddress(String(receipt.to)).toLowerCase() !== factoryAddress.toLowerCase()) {
    throw new Error("Creation receipt status or identity is inconsistent");
  }
  if (!Array.isArray(receipt.logs)) throw new TypeError("Creation receipt logs must be an array");
  const receiptLogs = receipt.logs.map((log, index) => parseRpcLog(log, `Creation receipt log ${index}`));
  if (receiptLogs.some((log) => log.transactionHash !== transactionHash ||
      log.blockNumber !== firstCodeBlock || log.blockHash !== blockHash)) {
    throw new Error("Creation receipt contains a log from a different transaction or block");
  }
  const receiptLogIdentities = new Set(receiptLogs.map(logIdentity));
  if (logs.some((log) => !receiptLogIdentities.has(logIdentity(log)))) {
    throw new Error("Target log query is not contained in the creation receipt");
  }

  const factoryWord = `0x${addressWord(factoryAddress)}`;
  const targetLogs = receiptLogs.filter((log) =>
    log.address.toLowerCase() === targetAddress.toLowerCase());
  const hasOwnershipInitialization = targetLogs.some((log) =>
    log.topics[0] === OWNERSHIP_TRANSFERRED_TOPIC &&
    log.topics[1] === ZERO_WORD && log.topics[2] === factoryWord);
  const hasMintInitialization = targetLogs.some((log) =>
    log.topics[0] === TRANSFER_TOPIC &&
    log.topics[1] === ZERO_WORD && log.topics[2] === factoryWord);
  const creatorWord = addressWord(getAddress(String(transaction.from)));
  const targetWord = addressWord(targetAddress);
  const hasPortalCreationEvent = receiptLogs.some((log) => {
    if (log.address.toLowerCase() !== factoryAddress.toLowerCase() ||
        log.topics[0] !== PORTAL_TOKEN_CREATED_TOPIC) return false;
    const data = log.data.slice(2);
    return data.length >= 4 * 64 && data.slice(64, 128) === creatorWord &&
      data.slice(3 * 64, 4 * 64) === targetWord;
  });
  if (!hasOwnershipInitialization || !hasMintInitialization || !hasPortalCreationEvent) {
    throw new Error("Creation receipt lacks required initialization or factory evidence");
  }

  const block = record(successfulRpcResult(proof.blockResponse, "Creation-block response"), "Creation block");
  if (hexQuantity(block.number, "Creation block number") !== firstCodeBlock ||
      hash(block.hash, "Creation block hash") !== blockHash || !Array.isArray(block.transactions) ||
      !block.transactions.some((value) => typeof value === "string" && value.toLowerCase() === transactionHash) ||
      hash(block.parentHash, "Creation block parentHash") !== previousBlockHash) {
    throw new Error("Creation block identity does not contain the creation transaction");
  }
  return targetAddress;
}

async function requestBlockscout(addresses) {
  const query = new URLSearchParams({
    module: "contract",
    action: "getcontractcreation",
    contractaddresses: addresses.join(","),
  });
  const url = `${BLOCKSCOUT_CONTRACT_API}?${query}`;
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(1_000 * 2 ** attempt);
    }
  }
  throw lastError;
}

function isOmittedSingleResponse(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const message = `${String(payload.message ?? "")} ${String(payload.result ?? "")}`.toLowerCase();
  const explicitlyMissing = /(?:no (?:data|records?|contracts?)|not found)/u.test(message);
  if (Array.isArray(payload.result)) {
    return payload.result.length === 0 && (payload.status === "1" || explicitlyMissing);
  }
  return payload.status === "0" && explicitlyMissing;
}

let nextRpcId = 1;
async function rpcCall(method, params) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    const id = nextRpcId++;
    try {
      const response = await fetch(ROBINHOOD_PUBLIC_RPC_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Robinhood RPC HTTP ${response.status}`);
      const payload = await response.json();
      successfulRpcResult(payload, method);
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(1_000 * 2 ** attempt);
    }
  }
  throw lastError;
}

async function collectRpcCreation(requestedAddress) {
  const targetAddress = getAddress(requestedAddress);
  const [chainIdResponse, tipResponse] = await Promise.all([
    rpcCall("eth_chainId", []),
    rpcCall("eth_blockNumber", []),
  ]);
  const tip = hexQuantity(successfulRpcResult(tipResponse, "eth_blockNumber"), "Chain tip");

  let lastAbsentBlock = 0;
  let previousCodeResponse = await rpcCall("eth_getCode", [targetAddress, blockTag(lastAbsentBlock)]);
  if (successfulRpcResult(previousCodeResponse, "Genesis-code response") !== "0x") {
    throw new UnsupportedCreationShapeError(`${targetAddress} already has code at block zero`);
  }
  let firstCodeBlock = tip;
  let creationCodeResponse = await rpcCall("eth_getCode", [targetAddress, blockTag(firstCodeBlock)]);
  const tipCode = successfulRpcResult(creationCodeResponse, "Tip-code response");
  if (typeof tipCode !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/u.test(tipCode)) {
    throw new Error(`${targetAddress} has no code at the current chain tip`);
  }

  while (lastAbsentBlock + 1 < firstCodeBlock) {
    const middleBlock = Math.floor((lastAbsentBlock + firstCodeBlock) / 2);
    const middleResponse = await rpcCall("eth_getCode", [targetAddress, blockTag(middleBlock)]);
    const middleCode = successfulRpcResult(middleResponse, `Code response at block ${middleBlock}`);
    if (middleCode === "0x") {
      lastAbsentBlock = middleBlock;
      previousCodeResponse = middleResponse;
    } else if (typeof middleCode === "string" && /^0x(?:[0-9a-fA-F]{2})+$/u.test(middleCode)) {
      firstCodeBlock = middleBlock;
      creationCodeResponse = middleResponse;
    } else {
      throw new Error(`eth_getCode returned invalid code at block ${middleBlock}`);
    }
  }

  const previousBlockTag = blockTag(lastAbsentBlock);
  const creationBlockTag = blockTag(firstCodeBlock);
  const [previousBlockResponse, blockResponse] = await Promise.all([
    rpcCall("eth_getBlockByNumber", [previousBlockTag, false]),
    rpcCall("eth_getBlockByNumber", [creationBlockTag, false]),
  ]);
  const previousBlock = record(successfulRpcResult(previousBlockResponse, "Previous block"), "Previous block");
  const creationBlock = record(successfulRpcResult(blockResponse, "Creation block"), "Creation block");
  const previousBlockHash = hash(previousBlock.hash, "Previous block hash");
  const creationBlockHash = hash(creationBlock.hash, "Creation block hash");
  [previousCodeResponse, creationCodeResponse] = await Promise.all([
    rpcCall("eth_getCode", [targetAddress, { blockHash: previousBlockHash, requireCanonical: true }]),
    rpcCall("eth_getCode", [targetAddress, { blockHash: creationBlockHash, requireCanonical: true }]),
  ]);
  const logsResponse = await rpcCall("eth_getLogs", [{
    address: targetAddress,
    blockHash: creationBlockHash,
  }]);
  const rawLogs = successfulRpcResult(logsResponse, "Creation logs");
  if (!Array.isArray(rawLogs) || rawLogs.length === 0) {
    throw new UnsupportedCreationShapeError(`${targetAddress} emitted no logs in its first code block`);
  }
  const creationTransactionHashes = new Set(rawLogs.map((log, index) =>
    parseRpcLog(log, `Creation log ${index}`).transactionHash));
  if (creationTransactionHashes.size !== 1) {
    throw new UnsupportedCreationShapeError(`${targetAddress} has ${creationTransactionHashes.size} initialization transactions`);
  }
  const [creationTransactionHash] = creationTransactionHashes;
  const [transactionResponse, receiptResponse] = await Promise.all([
    rpcCall("eth_getTransactionByHash", [creationTransactionHash]),
    rpcCall("eth_getTransactionReceipt", [creationTransactionHash]),
  ]);
  const proof = {
    requestedAddress: targetAddress,
    lastAbsentBlock,
    firstCodeBlock,
    chainIdResponse,
    previousBlockResponse,
    previousCodeResponse,
    creationCodeResponse,
    logsResponse,
    transactionResponse,
    receiptResponse,
    blockResponse,
  };
  try {
    validateRpcCreationProof(proof);
  } catch (error) {
    if (error instanceof Error && /(?:exact EIP-1167|lacks required initialization)/u.test(error.message)) {
      throw new UnsupportedCreationShapeError(error.message, { cause: error });
    }
    throw error;
  }
  return proof;
}

function validateBlockscoutBatch(batch, label) {
  const value = record(batch, label);
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "requestedAddresses") ||
      !Object.hasOwn(value, "response")) {
    throw new TypeError(`${label} must contain only requestedAddresses and response`);
  }
  if (!Array.isArray(value.requestedAddresses)) throw new TypeError(`${label}.requestedAddresses must be an array`);
  const creations = parseContractCreationResponse(value.response);
  requireSameAddresses(
    creations.map((creation) => creation.contractAddress),
    value.requestedAddresses,
    `${label} response`,
  );
}

function validateUnsupportedCreation(value, label) {
  const row = record(value, label);
  const keys = Object.keys(row);
  if (keys.length !== 3 || !Object.hasOwn(row, "requestedAddress") ||
      row.reason !== "unsupported_internal_creation_proof" ||
      !Object.hasOwn(row, "blockscoutResponse") || !isOmittedSingleResponse(row.blockscoutResponse)) {
    throw new TypeError(`${label} must be an explicit unsupported Blockscout omission`);
  }
  getAddress(String(row.requestedAddress));
}

const freeze = await verifyConfirmatoryFreeze(FREEZE_PATH);
const protocolSha256 = freeze.protocolSha256;

const database = new DatabaseSync(DATABASE_PATH, { readOnly: true });
let candidates;
try {
  candidates = database.prepare(`
    SELECT token_address, pair_address, snapshot_json
    FROM shadow_candidates
    WHERE protocol_hash = ?
    ORDER BY first_observed_block, first_observed_at, pair_address, token_address
  `).all(protocolSha256);
} finally {
  database.close();
}
if (candidates.length === 0) {
  process.stdout.write(`${JSON.stringify({ protocolSha256, candidateCount: 0, status: "empty" })}\n`);
  process.exit(0);
}

const byAddress = new Map();
let hasV3 = false;
for (const row of candidates) {
  const snapshot = JSON.parse(row.snapshot_json);
  for (const address of [row.token_address, row.pair_address]) {
    const normalized = getAddress(address);
    byAddress.set(normalized.toLowerCase(), normalized);
  }
  if (snapshot.ammVersion === "v3") hasV3 = true;
}
if (hasV3) {
  const manager = getAddress(UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager);
  byAddress.set(manager.toLowerCase(), manager);
}
const requestedAddresses = [...byAddress.values()].sort((left, right) =>
  left.toLowerCase().localeCompare(right.toLowerCase()));
const expectedAddressSet = addressSet(requestedAddresses);

let blockscoutBatches = [];
let rpcCreations = [];
let unsupportedCreations = [];
let migratedFromV1 = false;
if (existsSync(OUTPUT_PATH)) {
  const existing = JSON.parse(readFileSync(OUTPUT_PATH, "utf8"));
  if ((existing.schemaVersion !== 1 && existing.schemaVersion !== 2) ||
      existing.apiUrl !== BLOCKSCOUT_CONTRACT_API ||
      !Array.isArray(existing.requestedAddresses)) {
    throw new Error("Existing creation evidence has an unsupported schema or API URL");
  }
  if (existing.sourceManifestSha256 !==
      confirmatoryCreationEvidenceSourceSha256(protocolSha256, existing.requestedAddresses)) {
    throw new Error("Existing creation evidence is not bound to its ordered protocol address set");
  }
  for (const address of existing.requestedAddresses) {
    if (!expectedAddressSet.has(getAddress(address).toLowerCase())) {
      throw new Error(`Existing creation evidence contains unexpected address ${address}`);
    }
  }
  if (existing.schemaVersion === 1) {
    if (!Array.isArray(existing.batches)) throw new Error("Existing schema-v1 evidence has no batches");
    blockscoutBatches = existing.batches;
    rpcCreations = [];
    unsupportedCreations = [];
    migratedFromV1 = true;
  } else {
    if (existing.rpcUrl !== ROBINHOOD_PUBLIC_RPC_URL ||
        !Array.isArray(existing.blockscoutBatches) || !Array.isArray(existing.rpcCreations) ||
        !Array.isArray(existing.unsupportedCreations)) {
      throw new Error("Existing schema-v2 evidence has unsupported RPC or evidence fields");
    }
    blockscoutBatches = existing.blockscoutBatches;
    rpcCreations = existing.rpcCreations;
    unsupportedCreations = existing.unsupportedCreations;
  }
  blockscoutBatches.forEach((batch, index) =>
    validateBlockscoutBatch(batch, `Stored Blockscout batch ${index}`));
  rpcCreations.forEach((proof) => validateRpcCreationProof(proof));
  unsupportedCreations.forEach((row, index) => validateUnsupportedCreation(row, `Unsupported creation ${index}`));
  requireSameAddresses([
    ...blockscoutBatches.flatMap((batch) => batch.requestedAddresses),
    ...rpcCreations.map((proof) => proof.requestedAddress),
    ...unsupportedCreations.map((row) => row.requestedAddress),
  ], existing.requestedAddresses, "Stored creation evidence");
}

function coveredAddresses() {
  const covered = addressSet([
    ...blockscoutBatches.flatMap((batch) => batch.requestedAddresses),
    ...rpcCreations.map((proof) => proof.requestedAddress),
    ...unsupportedCreations.map((row) => row.requestedAddress),
  ]);
  return requestedAddresses.filter((address) => covered.has(address.toLowerCase()));
}

function writeCheckpoint() {
  const checkpointAddresses = coveredAddresses();
  requireSameAddresses([
    ...blockscoutBatches.flatMap((batch) => batch.requestedAddresses),
    ...rpcCreations.map((proof) => proof.requestedAddress),
    ...unsupportedCreations.map((row) => row.requestedAddress),
  ], checkpointAddresses, "Checkpoint creation evidence");
  const artifact = {
    schemaVersion: 2,
    generatedAt: Date.now(),
    apiUrl: BLOCKSCOUT_CONTRACT_API,
    rpcUrl: ROBINHOOD_PUBLIC_RPC_URL,
    sourceManifestSha256: confirmatoryCreationEvidenceSourceSha256(protocolSha256, checkpointAddresses),
    requestedAddresses: checkpointAddresses,
    blockscoutBatches,
    rpcCreations,
    unsupportedCreations,
  };
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const temporaryPath = resolve(dirname(OUTPUT_PATH), `.${randomUUID()}.creation-evidence.tmp`);
  writeFileSync(temporaryPath, `${JSON.stringify(artifact, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporaryPath, OUTPUT_PATH);
}

async function collectAddresses(addresses) {
  let response;
  let failure;
  try {
    response = await requestBlockscout(addresses);
    const creations = parseContractCreationResponse(response);
    requireSameAddresses(
      creations.map((creation) => creation.contractAddress),
      addresses,
      "Blockscout response",
    );
    blockscoutBatches.push({ requestedAddresses: addresses, response });
    writeCheckpoint();
    return;
  } catch (error) {
    failure = error;
  }

  if (addresses.length > 1) {
    const middle = Math.floor(addresses.length / 2);
    await collectAddresses(addresses.slice(0, middle));
    await sleep(500);
    await collectAddresses(addresses.slice(middle));
    return;
  }
  if (response !== undefined && isOmittedSingleResponse(response)) {
    try {
      const proof = await collectRpcCreation(addresses[0]);
      rpcCreations.push(proof);
    } catch (error) {
      if (!(error instanceof UnsupportedCreationShapeError)) throw error;
      unsupportedCreations.push({
        requestedAddress: getAddress(addresses[0]),
        reason: "unsupported_internal_creation_proof",
        blockscoutResponse: response,
      });
    }
    writeCheckpoint();
    return;
  }
  throw new Error(`Blockscout single-address request failed for ${addresses[0]}`, { cause: failure });
}

if (migratedFromV1) writeCheckpoint();
const initiallyCovered = addressSet(coveredAddresses());
const missing = requestedAddresses.filter((address) => !initiallyCovered.has(address.toLowerCase()));
for (let offset = 0; offset < missing.length; offset += BATCH_SIZE) {
  await collectAddresses(missing.slice(offset, offset + BATCH_SIZE));
  if (offset + BATCH_SIZE < missing.length) await sleep(500);
}

requireSameAddresses(coveredAddresses(), requestedAddresses, "Final creation evidence");
writeCheckpoint();
process.stdout.write(`${JSON.stringify({
  protocolSha256,
  candidateCount: candidates.length,
  requestedAddressCount: requestedAddresses.length,
  newAddressCount: missing.length,
  blockscoutBatchCount: blockscoutBatches.length,
  rpcCreationCount: rpcCreations.length,
  unsupportedCreationCount: unsupportedCreations.length,
  outputPath: OUTPUT_PATH,
})}\n`);
