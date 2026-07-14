import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, UNISWAP_DEPLOYMENTS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import { parseOracleManifest, type OracleCase, type OracleReport } from "../oracle/types.js";
import { riskSubjectId, type RiskSubject } from "./store.js";

export const BLOCKSCOUT_CONTRACT_API = "https://robinhoodchain.blockscout.com/api";

export interface ContractCreation {
  readonly contractAddress: Address;
  readonly contractCreator: Address;
  readonly contractFactory: Address | null;
  readonly transactionHash: Hex;
  readonly blockNumber: number;
  readonly timestamp: number | null;
}

export interface ContractCreationBatch {
  readonly requestedAddresses: readonly Address[];
  readonly response: unknown;
}

export interface ContractCreationEvidence {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly apiUrl: string;
  readonly sourceManifestSha256: string;
  readonly requestedAddresses: readonly Address[];
  readonly batches: readonly ContractCreationBatch[];
}

export interface RpcContractCreationProof {
  readonly requestedAddress: Address;
  readonly lastAbsentBlock: number;
  readonly firstCodeBlock: number;
  readonly chainIdResponse: unknown;
  readonly previousBlockResponse: unknown;
  readonly previousCodeResponse: unknown;
  readonly creationCodeResponse: unknown;
  readonly logsResponse: unknown;
  readonly transactionResponse: unknown;
  readonly receiptResponse: unknown;
  readonly blockResponse: unknown;
}

export function confirmatoryCreationEvidenceSourceSha256(
  protocolSha256: string,
  requestedAddresses: readonly Address[],
): string {
  if (!/^[0-9a-f]{64}$/u.test(protocolSha256)) throw new TypeError("Protocol hash must be a lowercase SHA-256 digest");
  return createHash("sha256").update(JSON.stringify({
    protocolSha256,
    requestedAddresses: requestedAddresses.map((address) => getAddress(address).toLowerCase()),
  })).digest("hex");
}

export interface CohortRiskArtifacts {
  readonly riskManifest: { readonly subjects: readonly RiskSubject[] };
  readonly assessmentManifest: {
    readonly thresholds: {
      readonly maxHolderTop1Bps: "2000";
      readonly maxHolderTop5Bps: "5000";
      readonly minV2BurnedLpBps: "8000";
      readonly maxV2CreatorLinkedLpBps: "1000";
    };
    readonly cases: readonly {
      readonly caseId: string;
      readonly ammVersion: "v2" | "v3";
      readonly tokenAddress: Address;
      readonly tokenCreationBlock: number;
      readonly poolAddress: Address;
      readonly poolCreationBlock: number;
      readonly decisionBlock: number;
      readonly creatorAddresses: readonly Address[];
      readonly positionManagerAddress?: Address;
      readonly positionManagerCreationBlock?: number;
    }[];
  };
}

interface BlockscoutCreationRow {
  readonly contractAddress?: unknown;
  readonly contractCreator?: unknown;
  readonly contractFactory?: unknown;
  readonly txHash?: unknown;
  readonly blockNumber?: unknown;
  readonly timestamp?: unknown;
}

function nonnegativeInteger(value: unknown, name: string): number {
  const parsed = typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new TypeError(`${name} must be a nonnegative safe integer`);
  }
  return parsed;
}

function optionalAddress(value: unknown, name: string): Address | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new TypeError(`${name} must be an address or null`);
  return getAddress(value);
}

function transactionHash(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(value)) {
    throw new TypeError("Blockscout creation txHash must be a 32-byte hash");
  }
  return value.toLowerCase() as Hex;
}

function hexQuantity(value: unknown, name: string): number {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/u.test(value)) {
    throw new TypeError(`${name} must be a canonical hex quantity`);
  }
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`${name} exceeds the safe integer range`);
  return parsed;
}

function rpcResult(value: unknown, name: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be a JSON-RPC response object`);
  }
  const response = value as Record<string, unknown>;
  if (response.jsonrpc !== "2.0" || !Object.hasOwn(response, "id") ||
      !Object.hasOwn(response, "result") || response.error !== undefined) {
    throw new Error(`${name} is not a successful JSON-RPC response`);
  }
  return response.result;
}

function rpcRecord(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} result must be an object`);
  }
  return value as Record<string, unknown>;
}

function rpcLog(value: unknown, name: string): {
  readonly address: Address;
  readonly blockNumber: number;
  readonly blockHash: Hex;
  readonly transactionHash: Hex;
  readonly logIndex: number;
  readonly topics: readonly Hex[];
  readonly data: Hex;
} {
  const row = rpcRecord(value, name);
  if (!Array.isArray(row.topics) || row.topics.some((topic) =>
    typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(topic))) {
    throw new TypeError(`${name}.topics must contain 32-byte hashes`);
  }
  if (typeof row.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/u.test(row.data)) {
    throw new TypeError(`${name}.data must be hex bytes`);
  }
  if (typeof row.blockHash !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(row.blockHash)) {
    throw new TypeError(`${name}.blockHash must be a 32-byte hash`);
  }
  return {
    address: getAddress(String(row.address)),
    blockNumber: hexQuantity(row.blockNumber, `${name}.blockNumber`),
    blockHash: row.blockHash.toLowerCase() as Hex,
    transactionHash: transactionHash(row.transactionHash),
    logIndex: hexQuantity(row.logIndex, `${name}.logIndex`),
    topics: (row.topics as string[]).map((topic) => topic.toLowerCase() as Hex),
    data: row.data.toLowerCase() as Hex,
  };
}

const OWNERSHIP_TRANSFERRED_TOPIC = "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PORTAL_TOKEN_CREATED_TOPIC = "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603";
const ZERO_WORD = `0x${"0".repeat(64)}`;
const EIP1167_RUNTIME_PATTERN = /^0x363d3d373d3d3d363d73[0-9a-fA-F]{40}5af43d82803e903d91602b57fd5bf3$/u;

function addressWord(value: Address): string {
  return value.toLowerCase().slice(2).padStart(64, "0");
}

function logIdentity(value: ReturnType<typeof rpcLog>): string {
  return [value.blockHash, value.transactionHash, value.logIndex, value.address.toLowerCase(),
    value.topics.join(","), value.data].join(":");
}

/**
 * Verifies an internally-created contract from adjacent code state and the
 * complete creation transaction. This deliberately supports only the
 * launchpad-clone shape whose creator/factory semantics can be proven.
 */
export function parseRpcContractCreationProof(value: unknown): ContractCreation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("RPC creation proof must be an object");
  }
  const proof = value as Record<string, unknown>;
  const expectedKeys = ["requestedAddress", "lastAbsentBlock", "firstCodeBlock", "chainIdResponse",
    "previousBlockResponse", "previousCodeResponse",
    "creationCodeResponse", "logsResponse", "transactionResponse", "receiptResponse", "blockResponse"];
  const actualKeys = Object.keys(proof);
  const extra = actualKeys.filter((key) => !expectedKeys.includes(key));
  const missing = expectedKeys.filter((key) => !Object.hasOwn(proof, key));
  if (extra.length > 0 || missing.length > 0) {
    throw new TypeError(`RPC creation proof has invalid fields: ${[...extra, ...missing].join(", ")}`);
  }

  const contractAddress = getAddress(String(proof.requestedAddress));
  const lastAbsentBlock = nonnegativeInteger(proof.lastAbsentBlock, "RPC creation proof lastAbsentBlock");
  const firstCodeBlock = nonnegativeInteger(proof.firstCodeBlock, "RPC creation proof firstCodeBlock");
  if (lastAbsentBlock + 1 !== firstCodeBlock) throw new Error("RPC creation proof blocks must be adjacent");
  if (hexQuantity(rpcResult(proof.chainIdResponse, "Chain-ID response"), "RPC creation proof chain ID") !== CHAIN_ID) {
    throw new Error(`RPC creation proof must come from chain ${CHAIN_ID}`);
  }
  const previousBlock = rpcRecord(rpcResult(proof.previousBlockResponse, "Previous-block response"), "Previous block");
  if (hexQuantity(previousBlock.number, "Previous block number") !== lastAbsentBlock ||
      typeof previousBlock.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(previousBlock.hash)) {
    throw new Error("RPC creation proof previous-block identity is inconsistent");
  }
  if (rpcResult(proof.previousCodeResponse, "Previous-code response") !== "0x") {
    throw new Error("RPC creation proof requires absent code at the preceding block");
  }
  const creationCode = rpcResult(proof.creationCodeResponse, "Creation-code response");
  if (typeof creationCode !== "string" || !EIP1167_RUNTIME_PATTERN.test(creationCode)) {
    throw new Error("RPC creation proof requires exact EIP-1167 runtime code at the creation block");
  }

  const rawLogs = rpcResult(proof.logsResponse, "Creation-logs response");
  if (!Array.isArray(rawLogs) || rawLogs.length === 0) {
    throw new Error("RPC creation proof requires creation-block logs from the contract");
  }
  const logs = rawLogs.map((log, index) => rpcLog(log, `Creation log ${index}`));
  if (logs.some((log) => log.address.toLowerCase() !== contractAddress.toLowerCase() ||
      log.blockNumber !== firstCodeBlock)) {
    throw new Error("RPC creation proof logs do not match the contract and creation block");
  }
  const transactionHashes = new Set(logs.map((log) => log.transactionHash));
  const blockHashes = new Set(logs.map((log) => log.blockHash));
  if (transactionHashes.size !== 1 || blockHashes.size !== 1) {
    throw new Error("RPC creation proof must identify one creation transaction and block");
  }
  const creationTransactionHash = logs[0]!.transactionHash;
  const creationBlockHash = logs[0]!.blockHash;

  const transaction = rpcRecord(rpcResult(proof.transactionResponse, "Creation-transaction response"), "Creation transaction");
  if (transactionHash(transaction.hash) !== creationTransactionHash ||
      hexQuantity(transaction.blockNumber, "Creation transaction blockNumber") !== firstCodeBlock ||
      String(transaction.blockHash).toLowerCase() !== creationBlockHash) {
    throw new Error("RPC creation transaction identity is inconsistent");
  }
  const contractCreator = getAddress(String(transaction.from));
  if (transaction.to === null || transaction.to === undefined) {
    throw new Error("RPC creation proof requires a non-null factory transaction target");
  }
  const contractFactory = getAddress(String(transaction.to));

  const receipt = rpcRecord(rpcResult(proof.receiptResponse, "Creation-receipt response"), "Creation receipt");
  if (transactionHash(receipt.transactionHash) !== creationTransactionHash || receipt.status !== "0x1" ||
      hexQuantity(receipt.blockNumber, "Creation receipt blockNumber") !== firstCodeBlock ||
      String(receipt.blockHash).toLowerCase() !== creationBlockHash ||
      getAddress(String(receipt.from)).toLowerCase() !== contractCreator.toLowerCase() ||
      getAddress(String(receipt.to)).toLowerCase() !== contractFactory.toLowerCase()) {
    throw new Error("RPC creation receipt identity is inconsistent");
  }
  if (!Array.isArray(receipt.logs)) throw new TypeError("Creation receipt logs must be an array");
  const receiptLogs = receipt.logs.map((log, index) => rpcLog(log, `Creation receipt log ${index}`));
  const receiptLogIdentities = new Set(receiptLogs.map(logIdentity));
  if (logs.some((log) => !receiptLogIdentities.has(logIdentity(log)))) {
    throw new Error("RPC creation proof logs are not contained in the creation receipt");
  }

  const factoryWord = `0x${addressWord(contractFactory)}`;
  const hasOwnershipInitialization = receiptLogs.some((log) =>
    log.address.toLowerCase() === contractAddress.toLowerCase() &&
    log.topics[0] === OWNERSHIP_TRANSFERRED_TOPIC && log.topics[1] === ZERO_WORD && log.topics[2] === factoryWord);
  const hasMintInitialization = receiptLogs.some((log) =>
    log.address.toLowerCase() === contractAddress.toLowerCase() &&
    log.topics[0] === TRANSFER_TOPIC && log.topics[1] === ZERO_WORD && log.topics[2] === factoryWord);
  const contractWord = addressWord(contractAddress);
  const creatorWord = addressWord(contractCreator);
  const hasPortalCreationEvent = receiptLogs.some((log) => {
    if (log.address.toLowerCase() !== contractFactory.toLowerCase() ||
        log.topics[0] !== PORTAL_TOKEN_CREATED_TOPIC) return false;
    const data = log.data.slice(2);
    return data.length >= 4 * 64 && data.slice(64, 128) === creatorWord && data.slice(3 * 64, 4 * 64) === contractWord;
  });
  if (!hasOwnershipInitialization || !hasMintInitialization || !hasPortalCreationEvent) {
    throw new Error("RPC creation proof lacks the required launchpad-clone initialization evidence");
  }

  const block = rpcRecord(rpcResult(proof.blockResponse, "Creation-block response"), "Creation block");
  if (hexQuantity(block.number, "Creation block number") !== firstCodeBlock ||
      String(block.hash).toLowerCase() !== creationBlockHash || !Array.isArray(block.transactions) ||
      !block.transactions.some((value) =>
        typeof value === "string" && value.toLowerCase() === creationTransactionHash) ||
      String(block.parentHash).toLowerCase() !== String(previousBlock.hash).toLowerCase()) {
    throw new Error("RPC creation block identity is inconsistent");
  }
  return {
    contractAddress,
    contractCreator,
    contractFactory,
    transactionHash: creationTransactionHash,
    blockNumber: firstCodeBlock,
    timestamp: hexQuantity(block.timestamp, "Creation block timestamp"),
  };
}

export function parseContractCreationResponse(value: unknown): ContractCreation[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Blockscout response must be an object");
  }
  const response = value as { readonly status?: unknown; readonly message?: unknown; readonly result?: unknown };
  if (response.status !== "1" || !Array.isArray(response.result)) {
    throw new Error(`Blockscout creation request failed: ${String(response.message ?? response.status)}`);
  }
  return response.result.map((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError(`Blockscout creation result ${index} must be an object`);
    }
    const row = raw as BlockscoutCreationRow;
    if (typeof row.contractAddress !== "string" || typeof row.contractCreator !== "string") {
      throw new TypeError(`Blockscout creation result ${index} requires contract and creator addresses`);
    }
    return {
      contractAddress: getAddress(row.contractAddress),
      contractCreator: getAddress(row.contractCreator),
      contractFactory: optionalAddress(row.contractFactory, `Blockscout creation result ${index} contractFactory`),
      transactionHash: transactionHash(row.txHash),
      blockNumber: nonnegativeInteger(row.blockNumber, `Blockscout creation result ${index} blockNumber`),
      timestamp: row.timestamp === null || row.timestamp === undefined || row.timestamp === ""
        ? null
        : nonnegativeInteger(row.timestamp, `Blockscout creation result ${index} timestamp`),
    };
  });
}

function reportedCases(manifestCases: readonly OracleCase[], report: OracleReport): OracleCase[] {
  const digest = manifestCasesSha256(manifestCases);
  if (report.sourceManifestSha256 !== digest) throw new Error("Entry report does not match the cohort manifest");
  if (!Array.isArray(report.results) || report.results.length === 0) throw new Error("Entry report contains no results");
  const expected = new Map(manifestCases.map((candidate) => [candidate.caseId, candidate]));
  const seen = new Set<string>();
  return report.results.flatMap((result, index) => {
    const candidate = expected.get(result.input?.caseId);
    if (candidate === undefined) throw new Error(`Entry result ${index} has an unknown caseId`);
    if (seen.has(candidate.caseId)) throw new Error(`Entry report contains duplicate result ${candidate.caseId}`);
    seen.add(candidate.caseId);
    if (JSON.stringify(result.input) !== JSON.stringify(candidate)) {
      throw new Error(`Entry result ${candidate.caseId} input differs from the cohort manifest`);
    }
    return [candidate];
  });
}

function mergeSubjects(subjects: readonly RiskSubject[]): RiskSubject[] {
  const merged = new Map<string, RiskSubject>();
  for (const subject of subjects) {
    const id = riskSubjectId(subject);
    const prior = merged.get(id);
    merged.set(id, prior === undefined || subject.throughBlock > prior.throughBlock ? subject : prior);
  }
  return [...merged.values()].sort((left, right) =>
    left.kind.localeCompare(right.kind) ||
    left.address.toLowerCase().localeCompare(right.address.toLowerCase()) ||
    left.fromBlock - right.fromBlock);
}

export function buildCohortRiskArtifacts(input: {
  readonly manifestCases: readonly OracleCase[];
  readonly entryReport: OracleReport;
  readonly creationByAddress: ReadonlyMap<string, ContractCreation>;
}): CohortRiskArtifacts {
  const cases = reportedCases(input.manifestCases, input.entryReport);
  const creations = (address: Address, role: string, decisionBlock: number): ContractCreation => {
    const creation = input.creationByAddress.get(address.toLowerCase());
    if (creation === undefined) throw new Error(`Missing ${role} creation evidence for ${address}`);
    if (creation.contractAddress.toLowerCase() !== address.toLowerCase()) {
      throw new Error(`${role} creation evidence address mismatch for ${address}`);
    }
    if (creation.blockNumber > decisionBlock) {
      throw new Error(`${role} ${address} was created after decision block ${decisionBlock}`);
    }
    return creation;
  };

  const subjects: RiskSubject[] = [];
  const managerCreation = cases.some((candidate) => candidate.ammVersion === "v3")
    ? creations(UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager, "V3 position manager", Math.max(...cases.map((candidate) => candidate.blockNumber)))
    : null;
  const assessmentCases = cases.map((candidate) => {
    const token = creations(candidate.tokenAddress, "token", candidate.blockNumber);
    const pool = creations(candidate.poolAddress, "pool", candidate.blockNumber);
    subjects.push({
      kind: "token_transfer",
      address: candidate.tokenAddress,
      fromBlock: token.blockNumber,
      throughBlock: candidate.blockNumber,
    });
    subjects.push({
      kind: candidate.ammVersion === "v2" ? "v2_lp_transfer" : "v3_pool_liquidity",
      address: candidate.poolAddress,
      fromBlock: pool.blockNumber,
      throughBlock: candidate.blockNumber,
    });
    return {
      caseId: candidate.caseId,
      ammVersion: candidate.ammVersion,
      tokenAddress: candidate.tokenAddress,
      tokenCreationBlock: token.blockNumber,
      poolAddress: candidate.poolAddress,
      poolCreationBlock: pool.blockNumber,
      decisionBlock: candidate.blockNumber,
      creatorAddresses: [token.contractCreator],
      ...(candidate.ammVersion === "v3" && managerCreation !== null ? {
        positionManagerAddress: UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
        positionManagerCreationBlock: managerCreation.blockNumber,
      } : {}),
    };
  });
  if (managerCreation !== null) subjects.push({
    kind: "v3_position_manager",
    address: UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
    fromBlock: managerCreation.blockNumber,
    throughBlock: Math.max(...cases.filter((candidate) => candidate.ammVersion === "v3").map((candidate) => candidate.blockNumber)),
  });
  return {
    riskManifest: { subjects: mergeSubjects(subjects) },
    assessmentManifest: {
      thresholds: {
        maxHolderTop1Bps: "2000",
        maxHolderTop5Bps: "5000",
        minV2BurnedLpBps: "8000",
        maxV2CreatorLinkedLpBps: "1000",
      },
      cases: assessmentCases,
    },
  };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function positiveIntegerSetting(name: string, raw: string | undefined, fallback: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function fetchBatch(apiUrl: string, addresses: readonly Address[], attempts: number): Promise<unknown> {
  const url = new URL(apiUrl);
  url.searchParams.set("module", "contract");
  url.searchParams.set("action", "getcontractcreation");
  url.searchParams.set("contractaddresses", addresses.join(","));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
      const value = await response.json() as unknown;
      parseContractCreationResponse(value);
      return value;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError;
}

function evidenceCreations(evidence: ContractCreationEvidence): Map<string, ContractCreation> {
  const values = evidence.batches.flatMap((batch) => parseContractCreationResponse(batch.response));
  const map = new Map<string, ContractCreation>();
  for (const creation of values) {
    const key = creation.contractAddress.toLowerCase();
    const prior = map.get(key);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(creation)) {
      throw new Error(`Conflicting creation evidence for ${creation.contractAddress}`);
    }
    map.set(key, creation);
  }
  return map;
}

export async function main(): Promise<void> {
  const cohortPath = resolve(argument("--cohort") ?? "data/oracle/cohort-v1/profitability-usd25.json");
  const reportPath = resolve(argument("--entry-report") ?? "data/oracle/cohort-v1/profitability-usd25-entry-report.json");
  const riskManifestPath = resolve(argument("--risk-manifest") ?? "data/research/cohort-risk-manifest-60.json");
  const assessmentManifestPath = resolve(argument("--assessment-manifest") ?? "data/research/cohort-risk-assessment-manifest-60.json");
  const evidencePath = resolve(argument("--evidence") ?? "data/research/cohort-risk-creation-evidence-60.json");
  const apiUrl = argument("--api-url") ?? BLOCKSCOUT_CONTRACT_API;
  const batchSize = positiveIntegerSetting("RISK_CREATION_BATCH_SIZE", process.env.RISK_CREATION_BATCH_SIZE, 10);
  if (batchSize > 10) throw new RangeError("RISK_CREATION_BATCH_SIZE must not exceed Blockscout's limit of 10");
  const delayMs = positiveIntegerSetting("RISK_CREATION_DELAY_MS", process.env.RISK_CREATION_DELAY_MS, 500);
  const attempts = positiveIntegerSetting("RISK_CREATION_RETRY_ATTEMPTS", process.env.RISK_CREATION_RETRY_ATTEMPTS, 5);

  const manifest = parseOracleManifest(JSON.parse(readFileSync(cohortPath, "utf8")) as unknown);
  const entryReport = JSON.parse(readFileSync(reportPath, "utf8")) as OracleReport;
  const selected = reportedCases(manifest.cases, entryReport);
  const requestedAddresses = [...new Map(selected.flatMap((candidate) => [candidate.tokenAddress, candidate.poolAddress])
    .concat(selected.some((candidate) => candidate.ammVersion === "v3") ? [UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager] : [])
    .map((address) => [address.toLowerCase(), address])).values()];
  const sourceManifestSha256 = manifestCasesSha256(manifest.cases);
  let evidence: ContractCreationEvidence;
  if (existsSync(evidencePath)) {
    evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as ContractCreationEvidence;
    if (evidence.schemaVersion !== 1 || evidence.sourceManifestSha256 !== sourceManifestSha256 || evidence.apiUrl !== apiUrl) {
      throw new Error("Existing creation evidence belongs to different inputs");
    }
    const requested = new Set(requestedAddresses.map((address) => address.toLowerCase()));
    if (evidence.requestedAddresses.some((address) => !requested.has(address.toLowerCase()))) {
      throw new Error("Existing creation evidence contains addresses outside the current selection");
    }
  } else {
    evidence = { schemaVersion: 1, generatedAt: Date.now(), apiUrl, sourceManifestSha256, requestedAddresses, batches: [] };
  }
  let creationByAddress = evidenceCreations(evidence);
  const missing = requestedAddresses.filter((address) => !creationByAddress.has(address.toLowerCase()));
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const addresses = missing.slice(offset, offset + batchSize);
    const response = await fetchBatch(apiUrl, addresses, attempts);
    const returned = new Set(parseContractCreationResponse(response).map((value) => value.contractAddress.toLowerCase()));
    const absent = addresses.filter((address) => !returned.has(address.toLowerCase()));
    if (absent.length > 0) throw new Error(`Blockscout omitted creation evidence for ${absent.join(", ")}`);
    evidence = { ...evidence, generatedAt: Date.now(), requestedAddresses, batches: [...evidence.batches, { requestedAddresses: addresses, response }] };
    writeJsonAtomic(evidencePath, evidence);
    process.stdout.write(`[${Math.min(offset + addresses.length, missing.length)}/${missing.length}] creation evidence\n`);
    if (offset + addresses.length < missing.length) await sleep(delayMs);
  }
  creationByAddress = evidenceCreations(evidence);
  const artifacts = buildCohortRiskArtifacts({ manifestCases: manifest.cases, entryReport, creationByAddress });
  writeJsonAtomic(riskManifestPath, artifacts.riskManifest);
  writeJsonAtomic(assessmentManifestPath, artifacts.assessmentManifest);
  console.log(JSON.stringify({
    cohortPath,
    reportPath,
    evidencePath,
    riskManifestPath,
    assessmentManifestPath,
    cases: artifacts.assessmentManifest.cases.length,
    subjects: artifacts.riskManifest.subjects.length,
    creationRecords: creationByAddress.size,
  }, null, 2));
}

if (process.argv[1]?.endsWith("/risk/generate-cohort-manifest.js")) await main();
