import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";
import {
  CHAIN_ID,
  FACTORIES,
  QUOTE_TOKENS,
  UNISWAP_DEPLOYMENTS,
} from "../constants.js";
import type { ConfirmatoryShadowCandidate } from "../db.js";
import type { JsonValue } from "../engine/strategy.js";
import type { OracleCase, OracleManifest } from "../oracle/types.js";
import {
  CHAINLINK_ETH_USD_PROXY,
  usdE8ToWethWei,
} from "../pricing/chainlink.js";
import {
  confirmatoryCreationEvidenceSourceSha256,
  parseContractCreationResponse,
  parseRpcContractCreationProof,
  type ContractCreation,
} from "../risk/generate-cohort-manifest.js";
import type { RiskSubject } from "../risk/store.js";
import type { PoolRecord } from "../types.js";
import {
  canonicalJson,
  verifyConfirmatoryFreeze,
  type JsonObject,
  type VerifiedConfirmatoryFreeze,
} from "./confirmatory-freeze.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const POSITIVE_INTEGER_STRING = /^[1-9]\d*$/u;
const REQUIRED_RISK_THRESHOLDS = [
  "maxHolderTop1Bps",
  "maxHolderTop5Bps",
  "minV2BurnedLpBps",
  "maxV2CreatorLinkedLpBps",
] as const;

type RequiredRiskThreshold = typeof REQUIRED_RISK_THRESHOLDS[number];
type RiskThresholdStrings = Readonly<Record<RequiredRiskThreshold, string>>;

interface ShadowCandidateRow {
  readonly protocol_hash: string;
  readonly token_address: string;
  readonly pair_address: string;
  readonly candidate_key: string;
  readonly first_observed_at: number;
  readonly first_observed_block: number;
  readonly snapshot_json: string;
}

interface PoolRow {
  readonly address: string;
  readonly factory_address: string;
  readonly amm_version: "v2" | "v3";
  readonly token0: string;
  readonly token1: string;
  readonly fee_bps: number | null;
  readonly created_block: number | null;
  readonly created_tx_hash: string | null;
  readonly source: "factory_log" | "research_seed";
}

interface RoundRow {
  readonly round_id: string;
  readonly answer_e8: string;
  readonly updated_at: number;
  readonly block_number: number;
  readonly transaction_hash: string;
  readonly log_index: number;
}

interface ValidatedCandidate {
  readonly source: ConfirmatoryShadowCandidate;
  readonly tokenAddress: Address;
  readonly poolAddress: Address;
  readonly quoteAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly pool: PoolRecord;
}

export interface ConfirmatoryRiskCase {
  readonly caseId: string;
  readonly candidateKey: string;
  readonly protocolSha256: string;
  readonly decisionAt: number;
  readonly decisionBlock: number;
  readonly ammVersion: "v2" | "v3";
  readonly tokenAddress: Address;
  readonly tokenCreationBlock: number;
  readonly poolAddress: Address;
  readonly poolCreationBlock: number;
  readonly creatorAddresses: readonly Address[];
  readonly unsupportedCreationRoles?: readonly ("token" | "pool" | "position_manager")[];
  readonly positionManagerAddress?: Address;
  readonly positionManagerCreationBlock?: number;
}

interface ParsedCreationEvidence {
  readonly confirmed: ReadonlyMap<string, ContractCreation>;
  readonly unsupported: ReadonlySet<string>;
}

/** One artifact can be consumed by both risk:index and risk:report. */
export interface ConfirmatoryRiskManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly protocolSha256: string;
  readonly thresholds: RiskThresholdStrings;
  readonly frozenRiskThresholds: JsonObject;
  readonly lockerAssumptions: JsonObject;
  readonly subjects: readonly RiskSubject[];
  readonly cases: readonly ConfirmatoryRiskCase[];
}

export interface PrepareConfirmatoryReplayInput {
  readonly freezeManifestPath: string;
  readonly researchDatabasePath: string;
  readonly pricingDatabasePath: string;
  readonly creationEvidencePath: string;
  readonly oracleOutputPath: string;
  readonly riskOutputPath: string;
  readonly includePending?: boolean;
  /** Evaluation time only. It is not serialized, keeping output bytes repeatable. */
  readonly now?: number;
}

export interface PreparedConfirmatoryReplay {
  readonly protocolSha256: string;
  readonly totalCandidates: number;
  readonly pendingCandidates: number;
  readonly emittedCandidates: number;
  readonly oracleManifest: OracleManifest | null;
  readonly riskManifest: ConfirmatoryRiskManifest | null;
}

/**
 * Verifies immutable inputs, reads both SQLite databases without migration or
 * pragmas, and atomically replaces only the two designated output artifacts.
 */
export async function prepareConfirmatoryReplay(
  input: PrepareConfirmatoryReplayInput,
): Promise<PreparedConfirmatoryReplay> {
  const paths = resolvePaths(input);
  const freeze = await verifyConfirmatoryFreeze(paths.freezeManifestPath);
  await rejectProtectedOutputs(paths, freeze);
  const now = nonNegativeSafeInteger(input.now ?? Date.now(), "now");
  const evidenceValue = await readJson(paths.creationEvidencePath, "contract-creation evidence");

  const researchDatabase = new DatabaseSync(paths.researchDatabasePath, { readOnly: true });
  const pricingDatabase = new DatabaseSync(paths.pricingDatabasePath, { readOnly: true });
  let prepared: Omit<PreparedConfirmatoryReplay, "protocolSha256">;
  try {
    const candidates = loadCandidates(researchDatabase, freeze);
    if (candidates.length === 0) {
      throw new Error(`Confirmatory denominator is empty for protocol ${freeze.protocolSha256}`);
    }
    const pools = loadPools(researchDatabase);
    const validated = validateCandidates(candidates, pools, freeze);
    const creations = parseCreationEvidence(evidenceValue, expectedCreationAddresses(validated), freeze.protocolSha256);
    validateCreationEvidence(validated, creations);
    const pending = validated.filter((candidate) => !isMature(candidate, freeze, now));
    if (pending.length > 0 && input.includePending !== true) {
      throw new Error(
        `${pending.length} confirmatory candidate(s) have not reached the frozen horizon plus maximum scheduling delay`,
      );
    }
    const emitted = validated.filter((candidate) => isMature(candidate, freeze, now));
    if (emitted.length === 0) {
      prepared = {
        totalCandidates: validated.length,
        pendingCandidates: pending.length,
        emittedCandidates: 0,
        oracleManifest: null,
        riskManifest: null,
      };
    } else {
      const oracleManifest = buildOracleManifest(emitted, pricingDatabase, freeze);
      const riskManifest = buildRiskManifest(emitted, creations, freeze);
      prepared = {
        totalCandidates: validated.length,
        pendingCandidates: pending.length,
        emittedCandidates: emitted.length,
        oracleManifest,
        riskManifest,
      };
    }
  } finally {
    pricingDatabase.close();
    researchDatabase.close();
  }

  if (prepared.oracleManifest !== null && prepared.riskManifest !== null) {
    await writeArtifactsAtomic([
      { path: paths.oracleOutputPath, value: prepared.oracleManifest },
      { path: paths.riskOutputPath, value: prepared.riskManifest },
    ]);
  }
  return { protocolSha256: freeze.protocolSha256, ...prepared };
}

export async function runPrepareConfirmatoryReplayCli(args: readonly string[]): Promise<void> {
  const includePendingCount = args.filter((argument) => argument === "--include-pending").length;
  const positional = args.filter((argument) => argument !== "--include-pending");
  if (includePendingCount > 1 || positional.length !== 6 || positional.some((argument) => argument.startsWith("--"))) {
    throw new Error(
      "Usage: prepare-confirmatory-replay <freeze.json> <research.sqlite> <pricing.sqlite> " +
      "<creation-evidence.json> <oracle-manifest.json> <risk-manifest.json> [--include-pending]",
    );
  }
  const result = await prepareConfirmatoryReplay({
    freezeManifestPath: positional[0]!,
    researchDatabasePath: positional[1]!,
    pricingDatabasePath: positional[2]!,
    creationEvidencePath: positional[3]!,
    oracleOutputPath: positional[4]!,
    riskOutputPath: positional[5]!,
    includePending: includePendingCount === 1,
  });
  process.stdout.write(`${JSON.stringify({
    protocolSha256: result.protocolSha256,
    oracleOutputPath: resolve(positional[4]!),
    riskOutputPath: resolve(positional[5]!),
    totalCandidates: result.totalCandidates,
    pendingCandidates: result.pendingCandidates,
    emittedCandidates: result.emittedCandidates,
  })}\n`);
}

function resolvePaths(input: PrepareConfirmatoryReplayInput): Required<Pick<
  PrepareConfirmatoryReplayInput,
  "freezeManifestPath" | "researchDatabasePath" | "pricingDatabasePath" |
  "creationEvidencePath" | "oracleOutputPath" | "riskOutputPath"
>> {
  return {
    freezeManifestPath: resolve(input.freezeManifestPath),
    researchDatabasePath: resolve(input.researchDatabasePath),
    pricingDatabasePath: resolve(input.pricingDatabasePath),
    creationEvidencePath: resolve(input.creationEvidencePath),
    oracleOutputPath: resolve(input.oracleOutputPath),
    riskOutputPath: resolve(input.riskOutputPath),
  };
}

async function rejectProtectedOutputs(
  paths: ReturnType<typeof resolvePaths>,
  freeze: VerifiedConfirmatoryFreeze,
): Promise<void> {
  if (paths.oracleOutputPath === paths.riskOutputPath) {
    throw new Error("Oracle and risk output paths must be different");
  }
  const protectedPaths = [
    paths.freezeManifestPath,
    paths.researchDatabasePath,
    paths.pricingDatabasePath,
    paths.creationEvidencePath,
    ...freeze.protocol.artifacts.map((artifact) =>
      resolve(dirname(paths.freezeManifestPath), artifact.path)),
  ];
  for (const outputPath of [paths.oracleOutputPath, paths.riskOutputPath]) {
    for (const protectedPath of protectedPaths) {
      if (await pathsReferToSameFile(outputPath, protectedPath)) {
        throw new Error(`Output path would overwrite immutable input ${protectedPath}`);
      }
    }
  }
}

async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  return await realpath(left) === await realpath(right);
}

function loadCandidates(
  database: DatabaseSync,
  freeze: VerifiedConfirmatoryFreeze,
): ConfirmatoryShadowCandidate[] {
  const rows = database.prepare(`
    SELECT protocol_hash, token_address, pair_address, candidate_key,
           first_observed_at, first_observed_block, snapshot_json
    FROM shadow_candidates
    WHERE protocol_hash = ?
    ORDER BY first_observed_block, first_observed_at, pair_address,
             token_address, candidate_key
  `).all(freeze.protocolSha256) as unknown as ShadowCandidateRow[];
  return rows.map((row, index) => ({
    protocolSha256: sha256(row.protocol_hash, `Candidate ${index} protocol_hash`),
    tokenAddress: address(row.token_address, `Candidate ${index} token_address`),
    pairAddress: address(row.pair_address, `Candidate ${index} pair_address`),
    candidateKey: nonEmptyString(row.candidate_key, `Candidate ${index} candidate_key`),
    firstObservedAt: nonNegativeSafeInteger(row.first_observed_at, `Candidate ${index} first_observed_at`),
    firstObservedBlock: nonNegativeSafeInteger(row.first_observed_block, `Candidate ${index} first_observed_block`),
    snapshot: parseSnapshotJson(row.snapshot_json, index),
  }));
}

function parseSnapshotJson(value: unknown, index: number): JsonValue {
  if (typeof value !== "string") throw new TypeError(`Candidate ${index} snapshot_json must be text`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new TypeError(`Candidate ${index} snapshot_json must be valid JSON`);
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new TypeError(`Candidate ${index} snapshot must be an object`);
  }
  return parsed as JsonValue;
}

function loadPools(database: DatabaseSync): Map<string, PoolRecord> {
  const rows = database.prepare(`
    SELECT address, factory_address, amm_version, token0, token1, fee_bps,
           created_block, created_tx_hash, source
    FROM pools
    ORDER BY address
  `).all() as unknown as PoolRow[];
  const pools = new Map<string, PoolRecord>();
  for (const [index, row] of rows.entries()) {
    const pool: PoolRecord = {
      address: address(row.address, `Pool ${index} address`),
      factoryAddress: address(row.factory_address, `Pool ${index} factory_address`),
      ammVersion: ammVersion(row.amm_version, `Pool ${index} amm_version`),
      token0: address(row.token0, `Pool ${index} token0`),
      token1: address(row.token1, `Pool ${index} token1`),
      feeBps: nullableNonNegativeSafeInteger(row.fee_bps, `Pool ${index} fee_bps`),
      createdBlock: nullableNonNegativeSafeInteger(row.created_block, `Pool ${index} created_block`),
      createdTxHash: row.created_tx_hash === null
        ? null
        : transactionHash(row.created_tx_hash, `Pool ${index} created_tx_hash`),
      source: row.source,
    };
    const key = pool.address.toLowerCase();
    if (pools.has(key)) throw new Error(`Pools table contains ambiguous duplicate address ${pool.address}`);
    pools.set(key, pool);
  }
  return pools;
}

function validateCandidates(
  candidates: readonly ConfirmatoryShadowCandidate[],
  pools: ReadonlyMap<string, PoolRecord>,
  freeze: VerifiedConfirmatoryFreeze,
): ValidatedCandidate[] {
  const keys = new Set<string>();
  const markets = new Set<string>();
  return candidates.map((candidate): ValidatedCandidate => {
    if (candidate.protocolSha256 !== freeze.protocolSha256) {
      throw new Error(`${candidate.candidateKey}: candidate protocol does not match the frozen protocol`);
    }
    if (candidate.firstObservedAt < freeze.protocol.testWindow.start ||
        candidate.firstObservedAt >= freeze.protocol.testWindow.end) {
      throw new Error(`${candidate.candidateKey}: candidate decision time is outside the frozen test window`);
    }
    const tokenAddress = getAddress(candidate.tokenAddress);
    const poolAddress = getAddress(candidate.pairAddress);
    const expectedKey = [
      "shadow:v1",
      tokenAddress.toLowerCase(),
      poolAddress.toLowerCase(),
      candidate.firstObservedBlock,
      candidate.firstObservedAt,
    ].join(":");
    if (candidate.candidateKey !== expectedKey) {
      throw new Error(`${candidate.candidateKey}: candidate identity is inconsistent`);
    }
    if (keys.has(candidate.candidateKey)) {
      throw new Error(`Candidate denominator contains duplicate candidateKey ${candidate.candidateKey}`);
    }
    keys.add(candidate.candidateKey);
    const market = `${tokenAddress.toLowerCase()}:${poolAddress.toLowerCase()}`;
    if (markets.has(market)) {
      throw new Error(`Candidate denominator contains ambiguous duplicate market ${market}`);
    }
    markets.add(market);

    const snapshot = record(candidate.snapshot, `${candidate.candidateKey} snapshot`);
    assertEqual(snapshot.schemaVersion, 1, candidate.candidateKey, "schemaVersion");
    assertEqual(snapshot.status, "pending_exact_replay", candidate.candidateKey, "status");
    assertEqual(snapshot.confirmatoryEligible, true, candidate.candidateKey, "confirmatoryEligible");
    assertEqual(snapshot.protocolSha256, freeze.protocolSha256, candidate.candidateKey, "protocolSha256");
    assertEqual(snapshot.policyId, freeze.protocol.policyId, candidate.candidateKey, "policyId");
    assertEqual(snapshot.candidateKey, candidate.candidateKey, candidate.candidateKey, "candidateKey");
    assertEqual(snapshot.observedAt, candidate.firstObservedAt, candidate.candidateKey, "observedAt");
    assertEqual(snapshot.blockNumber, candidate.firstObservedBlock, candidate.candidateKey, "blockNumber");
    const snapshotToken = address(snapshot.tokenAddress, `${candidate.candidateKey} snapshot.tokenAddress`);
    const snapshotPool = address(snapshot.pairAddress, `${candidate.candidateKey} snapshot.pairAddress`);
    if (snapshotToken !== tokenAddress || snapshotPool !== poolAddress) {
      throw new Error(`${candidate.candidateKey}: snapshot token or pool identity does not match the denominator`);
    }
    const quoteAddress = address(snapshot.quoteAddress, `${candidate.candidateKey} snapshot.quoteAddress`);
    const version = ammVersion(snapshot.ammVersion, `${candidate.candidateKey} snapshot.ammVersion`);
    if (quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) {
      throw new Error(`${candidate.candidateKey}: fixed-USD replay requires canonical WETH quote`);
    }
    const pool = pools.get(poolAddress.toLowerCase());
    if (pool === undefined) throw new Error(`${candidate.candidateKey}: missing pool metadata for ${poolAddress}`);
    validatePoolMetadata(candidate.candidateKey, snapshot, pool, tokenAddress, quoteAddress, version);
    return { source: candidate, tokenAddress, poolAddress, quoteAddress, ammVersion: version, pool };
  }).sort(candidateOrder);
}

function validatePoolMetadata(
  candidateKey: string,
  snapshot: Record<string, unknown>,
  pool: PoolRecord,
  tokenAddress: Address,
  quoteAddress: Address,
  version: "v2" | "v3",
): void {
  if (pool.ammVersion !== version) throw new Error(`${candidateKey}: pool AMM version mismatch`);
  if (pool.factoryAddress.toLowerCase() !== FACTORIES[version].toLowerCase()) {
    throw new Error(`${candidateKey}: pool factory is not the canonical ${version} factory`);
  }
  const actualTokens = [pool.token0.toLowerCase(), pool.token1.toLowerCase()].sort();
  const expectedTokens = [tokenAddress.toLowerCase(), quoteAddress.toLowerCase()].sort();
  if (actualTokens[0] !== expectedTokens[0] || actualTokens[1] !== expectedTokens[1]) {
    throw new Error(`${candidateKey}: pool token metadata does not match candidate token and quote`);
  }
  if (version === "v3" &&
      (pool.feeBps === null || pool.feeBps <= 0 || pool.feeBps > 1_000_000)) {
    throw new Error(`${candidateKey}: V3 pool requires a canonical positive fee tier`);
  }
  validateOptionalAddress(snapshot, "factoryAddress", pool.factoryAddress, candidateKey);
  validateOptionalAddress(snapshot, "token0", pool.token0, candidateKey);
  validateOptionalAddress(snapshot, "token1", pool.token1, candidateKey);
  if (snapshot.feeTier !== undefined && snapshot.feeTier !== pool.feeBps) {
    throw new Error(`${candidateKey}: snapshot fee tier does not match pools table`);
  }
}

function validateOptionalAddress(
  snapshot: Record<string, unknown>,
  field: string,
  expected: Address,
  candidateKey: string,
): void {
  if (snapshot[field] === undefined) return;
  const actual = address(snapshot[field], `${candidateKey} snapshot.${field}`);
  if (actual !== expected) throw new Error(`${candidateKey}: snapshot ${field} does not match pools table`);
}

function candidateOrder(left: ValidatedCandidate, right: ValidatedCandidate): number {
  return left.source.firstObservedBlock - right.source.firstObservedBlock ||
    left.source.firstObservedAt - right.source.firstObservedAt ||
    left.poolAddress.toLowerCase().localeCompare(right.poolAddress.toLowerCase()) ||
    left.tokenAddress.toLowerCase().localeCompare(right.tokenAddress.toLowerCase()) ||
    left.source.candidateKey.localeCompare(right.source.candidateKey);
}

function expectedCreationAddresses(candidates: readonly ValidatedCandidate[]): Address[] {
  const addresses = candidates.flatMap((candidate) => [candidate.tokenAddress, candidate.poolAddress]);
  if (candidates.some((candidate) => candidate.ammVersion === "v3")) {
    addresses.push(UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager);
  }
  return [...new Map(addresses.map((value) => [value.toLowerCase(), value])).values()]
    .sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
}

function parseCreationEvidence(
  value: unknown,
  expectedAddresses: readonly Address[],
  protocolSha256: string,
): ParsedCreationEvidence {
  const input = record(value, "Contract-creation evidence");
  if (input.schemaVersion !== 1 && input.schemaVersion !== 2) {
    throw new TypeError("Contract-creation evidence schemaVersion must be 1 or 2");
  }
  const isV2 = input.schemaVersion === 2;
  exactKeys(input, isV2
    ? ["schemaVersion", "generatedAt", "apiUrl", "rpcUrl", "sourceManifestSha256", "requestedAddresses",
      "blockscoutBatches", "rpcCreations", "unsupportedCreations"]
    : ["schemaVersion", "generatedAt", "apiUrl", "sourceManifestSha256", "requestedAddresses", "batches"],
  "Contract-creation evidence");
  positiveSafeInteger(input.generatedAt, "Contract-creation evidence generatedAt");
  nonEmptyString(input.apiUrl, "Contract-creation evidence apiUrl");
  if (isV2) nonEmptyString(input.rpcUrl, "Contract-creation evidence rpcUrl");
  sha256(input.sourceManifestSha256, "Contract-creation evidence sourceManifestSha256");
  const requested = addressArray(input.requestedAddresses, "Contract-creation evidence requestedAddresses");
  assertExactAddressCoverage(requested, expectedAddresses, "Contract-creation evidence");
  if (isV2 && input.sourceManifestSha256 !==
      confirmatoryCreationEvidenceSourceSha256(protocolSha256, requested)) {
    throw new Error("Contract-creation evidence source manifest does not match the protocol and address set");
  }
  const batchValues = isV2 ? input.blockscoutBatches : input.batches;
  const rpcValues = isV2 ? input.rpcCreations : [];
  const unsupportedValues = isV2 ? input.unsupportedCreations : [];
  if (!Array.isArray(batchValues) || !Array.isArray(rpcValues) || !Array.isArray(unsupportedValues) ||
      batchValues.length + rpcValues.length + unsupportedValues.length === 0) {
    throw new TypeError("Contract-creation evidence sources must be non-empty arrays");
  }

  const requestedInSources: Address[] = [];
  const creations = new Map<string, ContractCreation>();
  const unsupported = new Set<string>();
  const addCreation = (creation: ContractCreation): void => {
    const key = creation.contractAddress.toLowerCase();
    if (creations.has(key)) {
      throw new Error(`Contract-creation evidence contains duplicate record for ${creation.contractAddress}`);
    }
    creations.set(key, creation);
  };
  for (const [index, valueBatch] of batchValues.entries()) {
    const batch = record(valueBatch, `Contract-creation evidence batch ${index}`);
    exactKeys(batch, ["requestedAddresses", "response"], `Contract-creation evidence batch ${index}`);
    const batchRequested = addressArray(
      batch.requestedAddresses,
      `Contract-creation evidence batch ${index} requestedAddresses`,
    );
    requestedInSources.push(...batchRequested);
    const response = parseContractCreationResponse(batch.response);
    assertExactAddressCoverage(
      response.map((creation) => creation.contractAddress),
      batchRequested,
      `Contract-creation evidence batch ${index} response`,
    );
    for (const creation of response) addCreation(creation);
  }
  for (const [index, valueProof] of rpcValues.entries()) {
    const creation = parseRpcContractCreationProof(valueProof);
    requestedInSources.push(creation.contractAddress);
    addCreation(creation);
  }
  for (const [index, valueUnsupported] of unsupportedValues.entries()) {
    const row = record(valueUnsupported, `Unsupported creation evidence ${index}`);
    exactKeys(row, ["requestedAddress", "reason", "blockscoutResponse"], `Unsupported creation evidence ${index}`);
    const requestedAddress = address(row.requestedAddress, `Unsupported creation evidence ${index} requestedAddress`);
    if (row.reason !== "unsupported_internal_creation_proof" ||
        !isExplicitBlockscoutOmission(row.blockscoutResponse)) {
      throw new Error(`Unsupported creation evidence ${index} is not an explicit Blockscout omission`);
    }
    const key = requestedAddress.toLowerCase();
    if (unsupported.has(key) || creations.has(key)) {
      throw new Error(`Contract-creation evidence contains duplicate record for ${requestedAddress}`);
    }
    unsupported.add(key);
    requestedInSources.push(requestedAddress);
  }
  assertExactAddressCoverage(requestedInSources, requested, "Contract-creation evidence sources");
  return { confirmed: creations, unsupported };
}

function isExplicitBlockscoutOmission(value: unknown): boolean {
  const response = record(value, "Unsupported Blockscout response");
  if (Array.isArray(response.result) && response.result.length === 0 && response.status === "1") return true;
  const message = `${String(response.message ?? "")} ${String(response.result ?? "")}`.toLowerCase();
  return response.status === "0" && /(?:no (?:data|records?|contracts?)|not found)/u.test(message);
}

function addressArray(value: unknown, field: string): Address[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${field} must be a non-empty array`);
  return value.map((item, index) => address(item, `${field}[${index}]`));
}

function assertExactAddressCoverage(
  actual: readonly Address[],
  expected: readonly Address[],
  field: string,
): void {
  const actualKeys = actual.map((value) => value.toLowerCase());
  const expectedKeys = expected.map((value) => value.toLowerCase());
  if (new Set(actualKeys).size !== actualKeys.length) throw new Error(`${field} contains duplicate addresses`);
  const actualSorted = [...actualKeys].sort();
  const expectedSorted = [...expectedKeys].sort();
  if (actualSorted.length !== expectedSorted.length ||
      actualSorted.some((value, index) => value !== expectedSorted[index])) {
    throw new Error(`${field} does not provide exact address coverage`);
  }
}

function validateCreationEvidence(
  candidates: readonly ValidatedCandidate[],
  creations: ParsedCreationEvidence,
): void {
  for (const candidate of candidates) {
    const tokenCreation = creationFor(creations, candidate.tokenAddress, "token", candidate);
    const poolCreation = creationFor(creations, candidate.poolAddress, "pool", candidate);
    if (poolCreation !== null && candidate.pool.createdBlock !== null && candidate.pool.createdBlock !== poolCreation.blockNumber) {
      throw new Error(`${candidate.source.candidateKey}: pool creation block conflicts with pools table`);
    }
    if (poolCreation !== null && candidate.pool.createdTxHash !== null &&
        candidate.pool.createdTxHash.toLowerCase() !== poolCreation.transactionHash.toLowerCase()) {
      throw new Error(`${candidate.source.candidateKey}: pool creation transaction conflicts with pools table`);
    }
    if (tokenCreation !== null) validateCreatedBeforeDecision(tokenCreation, candidate, "token");
    if (poolCreation !== null) validateCreatedBeforeDecision(poolCreation, candidate, "pool");
    if (candidate.ammVersion === "v3") {
      const manager = creationFor(
        creations,
        UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
        "V3 position manager",
        candidate,
      );
      if (manager !== null) validateCreatedBeforeDecision(manager, candidate, "V3 position manager");
    }
  }
}

function creationFor(
  creations: ParsedCreationEvidence,
  expectedAddress: Address,
  role: string,
  candidate: ValidatedCandidate,
): ContractCreation | null {
  const key = expectedAddress.toLowerCase();
  if (creations.unsupported.has(key)) return null;
  const creation = creations.confirmed.get(key);
  if (creation === undefined) {
    throw new Error(`${candidate.source.candidateKey}: missing ${role} creation evidence for ${expectedAddress}`);
  }
  if (creation.contractAddress.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error(`${candidate.source.candidateKey}: ${role} creation address mismatch`);
  }
  return creation;
}

function validateCreatedBeforeDecision(
  creation: ContractCreation,
  candidate: ValidatedCandidate,
  role: string,
): void {
  if (creation.blockNumber > candidate.source.firstObservedBlock) {
    throw new Error(`${candidate.source.candidateKey}: ${role} was created after the decision block`);
  }
  if (creation.timestamp !== null &&
      creation.timestamp > Math.floor(candidate.source.firstObservedAt / 1_000)) {
    throw new Error(`${candidate.source.candidateKey}: ${role} was created after the decision time`);
  }
}

function isMature(
  candidate: ValidatedCandidate,
  freeze: VerifiedConfirmatoryFreeze,
  now: number,
): boolean {
  const target = safeAdd(
    candidate.source.firstObservedAt,
    freeze.protocol.horizonMs,
    `${candidate.source.candidateKey} horizon`,
  );
  const latest = safeAdd(
    target,
    freeze.protocol.maxExitSchedulingDelayMs,
    `${candidate.source.candidateKey} scheduling delay`,
  );
  return now >= latest;
}

function buildOracleManifest(
  candidates: readonly ValidatedCandidate[],
  pricingDatabase: DatabaseSync,
  freeze: VerifiedConfirmatoryFreeze,
): OracleManifest {
  const notionalUsdE8 = positiveIntegerString(
    freeze.protocol.fixedUsdNotionalE8,
    "fixedUsdNotionalE8",
  );
  const cases = candidates.map((candidate): OracleCase => {
    const round = priceAsOfDecision(pricingDatabase, candidate, freeze.protocol.maxOraclePriceAgeMs);
    return {
      caseId: candidate.source.candidateKey,
      ammVersion: candidate.ammVersion,
      blockNumber: candidate.source.firstObservedBlock,
      poolAddress: candidate.poolAddress,
      tokenAddress: candidate.tokenAddress,
      quoteAddress: candidate.quoteAddress,
      amountInRaw: usdE8ToWethWei(notionalUsdE8, round.answerE8).toString(),
      ...(candidate.ammVersion === "v3" ? { feeTier: candidate.pool.feeBps! } : {}),
      selection: {
        entryAt: candidate.source.firstObservedAt,
        notionalUsdE8: notionalUsdE8.toString(),
        cohortRole: "profitability",
        cohortSplit: "test",
        chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
        chainlinkRoundId: round.roundId.toString(),
        chainlinkAnswerE8: round.answerE8.toString(),
        chainlinkBlockNumber: round.blockNumber,
        chainlinkUpdatedAt: round.updatedAt,
        chainlinkAgeSeconds: round.ageMs / 1_000,
      },
    };
  });
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: freeze.protocol.frozenAt, cases };
}

function priceAsOfDecision(
  database: DatabaseSync,
  candidate: ValidatedCandidate,
  maximumAgeMs: number,
): {
  readonly roundId: bigint;
  readonly answerE8: bigint;
  readonly updatedAt: number;
  readonly blockNumber: number;
  readonly ageMs: number;
} {
  const asOfTimestamp = Math.floor(candidate.source.firstObservedAt / 1_000);
  const rows = database.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number,
           transaction_hash, log_index
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT 2
  `).all(
    CHAINLINK_ETH_USD_PROXY.toLowerCase(),
    candidate.source.firstObservedBlock,
    asOfTimestamp,
  ) as unknown as RoundRow[];
  const row = rows[0];
  if (row === undefined) {
    throw new Error(
      `${candidate.source.candidateKey}: missing Chainlink price at decision block and timestamp`,
    );
  }
  const second = rows[1];
  if (second !== undefined && second.block_number === row.block_number && second.log_index === row.log_index) {
    throw new Error(`${candidate.source.candidateKey}: ambiguous duplicate Chainlink round ordering`);
  }
  const roundId = positiveIntegerString(row.round_id, "Chainlink round_id");
  const answerE8 = positiveIntegerString(row.answer_e8, "Chainlink answer_e8");
  const updatedAt = positiveSafeInteger(row.updated_at, "Chainlink updated_at");
  const blockNumber = nonNegativeSafeInteger(row.block_number, "Chainlink block_number");
  nonNegativeSafeInteger(row.log_index, "Chainlink log_index");
  transactionHash(row.transaction_hash, "Chainlink transaction_hash");
  if (blockNumber > candidate.source.firstObservedBlock || updatedAt > asOfTimestamp) {
    throw new Error(`${candidate.source.candidateKey}: Chainlink lookup returned a future round`);
  }
  const ageMs = candidate.source.firstObservedAt - updatedAt * 1_000;
  if (!Number.isSafeInteger(ageMs) || ageMs < 0) {
    throw new Error(`${candidate.source.candidateKey}: invalid Chainlink round age`);
  }
  if (ageMs > maximumAgeMs) {
    throw new Error(
      `${candidate.source.candidateKey}: stale Chainlink price age ${ageMs}ms exceeds frozen maximum ${maximumAgeMs}ms`,
    );
  }
  return { roundId, answerE8, updatedAt, blockNumber, ageMs };
}

function buildRiskManifest(
  candidates: readonly ValidatedCandidate[],
  creations: ParsedCreationEvidence,
  freeze: VerifiedConfirmatoryFreeze,
): ConfirmatoryRiskManifest {
  const subjects: RiskSubject[] = [];
  const cases = candidates.map((candidate): ConfirmatoryRiskCase => {
    const token = creations.confirmed.get(candidate.tokenAddress.toLowerCase()) ?? null;
    const pool = creations.confirmed.get(candidate.poolAddress.toLowerCase()) ?? null;
    const manager = candidate.ammVersion === "v3"
      ? creations.confirmed.get(UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager.toLowerCase()) ?? null
      : null;
    const unsupportedCreationRoles: Array<"token" | "pool" | "position_manager"> = [];
    if (token === null) unsupportedCreationRoles.push("token");
    if (pool === null) unsupportedCreationRoles.push("pool");
    if (candidate.ammVersion === "v3" && manager === null) unsupportedCreationRoles.push("position_manager");
    if (token !== null) subjects.push({
      kind: "token_transfer", address: candidate.tokenAddress, fromBlock: token.blockNumber,
      throughBlock: candidate.source.firstObservedBlock,
    });
    if (pool !== null) subjects.push({
      kind: candidate.ammVersion === "v2" ? "v2_lp_transfer" : "v3_pool_liquidity",
      address: candidate.poolAddress, fromBlock: pool.blockNumber,
      throughBlock: candidate.source.firstObservedBlock,
    });
    const identity = {
      caseId: candidate.source.candidateKey,
      candidateKey: candidate.source.candidateKey,
      protocolSha256: freeze.protocolSha256,
      decisionAt: candidate.source.firstObservedAt,
      decisionBlock: candidate.source.firstObservedBlock,
      ammVersion: candidate.ammVersion,
      tokenAddress: candidate.tokenAddress,
      tokenCreationBlock: token?.blockNumber ?? 0,
      poolAddress: candidate.poolAddress,
      poolCreationBlock: pool?.blockNumber ?? 0,
      creatorAddresses: token === null ? [] : [token.contractCreator],
      ...(unsupportedCreationRoles.length === 0 ? {} : { unsupportedCreationRoles }),
    } as const;
    if (candidate.ammVersion === "v2") return identity;
    return {
      ...identity,
      positionManagerAddress: UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
      positionManagerCreationBlock: manager?.blockNumber ?? 0,
    };
  });
  const v3Cases = candidates.filter((candidate) => candidate.ammVersion === "v3");
  if (v3Cases.length > 0) {
    const manager = creations.confirmed.get(UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager.toLowerCase());
    if (manager !== undefined) subjects.push({
      kind: "v3_position_manager",
      address: UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager,
      fromBlock: manager.blockNumber,
      throughBlock: Math.max(...v3Cases.map((candidate) => candidate.source.firstObservedBlock)),
    });
  }
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: freeze.protocol.frozenAt,
    protocolSha256: freeze.protocolSha256,
    thresholds: riskThresholds(freeze.protocol.riskThresholds),
    frozenRiskThresholds: sortedJsonObject(freeze.protocol.riskThresholds),
    lockerAssumptions: sortedJsonObject(freeze.protocol.lockerAssumptions),
    subjects: mergeSubjects(subjects),
    cases,
  };
}

function riskThresholds(value: JsonObject): RiskThresholdStrings {
  return Object.fromEntries(REQUIRED_RISK_THRESHOLDS.map((key) => {
    const threshold = value[key];
    const parsed = typeof threshold === "string" && /^\d+$/u.test(threshold)
      ? Number(threshold)
      : threshold;
    if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10_000) {
      throw new TypeError(`Frozen riskThresholds.${key} must be basis points`);
    }
    return [key, String(parsed)];
  })) as unknown as RiskThresholdStrings;
}

function sortedJsonObject(value: JsonObject): JsonObject {
  return JSON.parse(canonicalJson(value)) as JsonObject;
}

function mergeSubjects(subjects: readonly RiskSubject[]): RiskSubject[] {
  const merged = new Map<string, RiskSubject>();
  for (const subject of subjects) {
    const key = `${subject.kind}:${subject.address.toLowerCase()}:${subject.fromBlock}`;
    const prior = merged.get(key);
    if (prior === undefined || subject.throughBlock > prior.throughBlock) merged.set(key, subject);
  }
  return [...merged.values()].sort((left, right) =>
    left.kind.localeCompare(right.kind) ||
    left.address.toLowerCase().localeCompare(right.address.toLowerCase()) ||
    left.fromBlock - right.fromBlock ||
    left.throughBlock - right.throughBlock);
}

async function readJson(path: string, description: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to read ${description} ${path}: ${errorMessage(error)}`);
  }
}

async function writeArtifactsAtomic(
  artifacts: readonly { readonly path: string; readonly value: unknown }[],
): Promise<void> {
  const staged: Array<{ path: string; temporaryPath: string }> = [];
  try {
    for (const artifact of artifacts) {
      const directory = dirname(artifact.path);
      await mkdir(directory, { recursive: true });
      const temporaryPath = resolve(directory, `.${randomUUID()}.confirmatory-replay.tmp`);
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(artifact.value, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      staged.push({ path: artifact.path, temporaryPath });
    }
    for (const artifact of staged) await rename(artifact.temporaryPath, artifact.path);
  } catch (error) {
    await Promise.all(staged.map(async (artifact) =>
      rm(artifact.temporaryPath, { force: true }).catch(() => undefined)));
    throw error;
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const expected = new Set(keys);
  const extra = Object.keys(value).filter((key) => !expected.has(key));
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (extra.length > 0) throw new TypeError(`${field} has unknown field ${extra[0]}`);
  if (missing.length > 0) throw new TypeError(`${field} is missing field ${missing[0]}`);
}

function assertEqual(actual: unknown, expected: unknown, candidateKey: string, field: string): void {
  if (actual !== expected) throw new Error(`${candidateKey}: snapshot ${field} mismatch`);
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try {
    return getAddress(value);
  } catch {
    throw new TypeError(`${field} must be an address`);
  }
}

function ammVersion(value: unknown, field: string): "v2" | "v3" {
  if (value !== "v2" && value !== "v3") throw new TypeError(`${field} must be v2 or v3`);
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function sha256(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function nonNegativeSafeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function positiveSafeInteger(value: unknown, field: string): number {
  const parsed = nonNegativeSafeInteger(value, field);
  if (parsed === 0) throw new TypeError(`${field} must be positive`);
  return parsed;
}

function nullableNonNegativeSafeInteger(value: unknown, field: string): number | null {
  return value === null ? null : nonNegativeSafeInteger(value, field);
}

function positiveIntegerString(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !POSITIVE_INTEGER_STRING.test(value)) {
    throw new TypeError(`${field} must be a positive integer string`);
  }
  return BigInt(value);
}

function transactionHash(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(value)) {
    throw new TypeError(`${field} must be a 32-byte transaction hash`);
  }
  return value.toLowerCase() as Hex;
}

function safeAdd(left: number, right: number, field: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result)) throw new RangeError(`${field} exceeds the safe integer range`);
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1]?.endsWith("/research/prepare-confirmatory-replay.js")) {
  runPrepareConfirmatoryReplayCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
