import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";

export const STAGED_ENTRY_TRANCHE_RAW = "14000000000000000";
export const STAGED_ENTRY_MAX_ADDS = 4;
export const STAGED_ENTRY_SIGNAL_WINDOW_BLOCKS = 150;
export const STAGED_ENTRY_EXIT_DELAY_BLOCKS = 150;
export const STAGED_ENTRY_EXECUTION_DELAY_BLOCKS = 1;
export const STAGED_ENTRY_MIN_PRICE_VS_ENTRY_BPS = 10_500;
export const STAGED_ENTRY_MIN_PRICE_VS_PREVIOUS_ADD_BPS = 10_100;

const EXPECTED_CASES = 62;
const EXPECTED_PAIRS = 31;
const TRAJECTORY_CADENCE_BLOCKS = 10;
const SHA256 = /^[0-9a-f]{64}$/u;
const RAW_INTEGER = /^-?\d+$/u;
const READ_BUFFER_BYTES = 1024 * 1024;
const POLICIES = [
  { policyId: "public-pyramid-1b", observationCadenceBlocks: 1 },
  { policyId: "public-pyramid-10b", observationCadenceBlocks: 10 },
] as const;

type PolicyId = typeof POLICIES[number]["policyId"];
type Role = "selected" | "control";

interface TrajectoryCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly entryBlockNumber: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
}

interface SwapRow {
  readonly amm_version: "v2" | "v3";
  readonly token_address: string;
  readonly quote_token_index: number;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly event_recipient: string;
  readonly side: "buy" | "sell" | "ambiguous";
  readonly quote_delta_raw: string;
  readonly token_delta_raw: string;
}

interface PricePoint {
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly quoteRaw: bigint;
  readonly tokenRaw: bigint;
}

export interface StagedEntryAddDecision {
  readonly addOrdinal: number;
  readonly decisionBlock: number;
  readonly observedThroughBlock: number;
  readonly executionBlock: number;
  readonly intervalStartBlockInclusive: number;
  readonly intervalEndBlockExclusive: number;
  readonly intervalSwaps: number;
  readonly intervalBuys: number;
  readonly intervalSells: number;
  readonly intervalAmbiguous: number;
  readonly intervalDistinctRecipients: number;
  readonly lastSwapSide: "buy";
  readonly lastSwapBlock: number;
  readonly priceBpsVsEntry: string;
  readonly priceBpsVsPreviousAdd: string;
  readonly fixedQuoteNotionalRaw: typeof STAGED_ENTRY_TRANCHE_RAW;
}

export interface StagedEntryPlanCase {
  readonly planId: string;
  readonly policyId: PolicyId;
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly initialEntryBlock: number;
  readonly initialEntryCaseId: string;
  readonly initialEntryNotionalRaw: typeof STAGED_ENTRY_TRANCHE_RAW;
  readonly baselinePrice: {
    readonly source: "last_public_swap_strictly_before_initial_entry";
    readonly blockNumber: number;
    readonly transactionIndex: number;
    readonly logIndex: number;
    readonly quoteDeltaAbsRaw: string;
    readonly tokenDeltaAbsRaw: string;
  };
  readonly adds: readonly StagedEntryAddDecision[];
  readonly exitBlock: number;
  readonly reservedCapitalRaw: string;
  readonly deployedCapitalRaw: string;
  readonly idleCapitalRaw: string;
}

export interface StagedEntryDevelopmentManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly actorFree: true;
  readonly configuration: {
    readonly policies: typeof POLICIES;
    readonly featureCutoff: "decision_block_minus_1";
    readonly executionTiming: "decision_block_plus_1";
    readonly signalWindowBlocks: typeof STAGED_ENTRY_SIGNAL_WINDOW_BLOCKS;
    readonly maximumAdds: typeof STAGED_ENTRY_MAX_ADDS;
    readonly fixedQuoteNotionalRaw: typeof STAGED_ENTRY_TRANCHE_RAW;
    readonly reservedCapitalRaw: string;
    readonly minimumIntervalSwaps: 1;
    readonly requireStrictNetBuyFlow: true;
    readonly requireLastSwapBuy: true;
    readonly minimumDistinctRecipients: 1;
    readonly minimumPriceBpsVsEntry: typeof STAGED_ENTRY_MIN_PRICE_VS_ENTRY_BPS;
    readonly minimumPriceBpsVsPreviousAdd: typeof STAGED_ENTRY_MIN_PRICE_VS_PREVIOUS_ADD_BPS;
    readonly exitDelayAfterLastAddBlocks: typeof STAGED_ENTRY_EXIT_DELAY_BLOCKS;
    readonly noAddExitDelayBlocks: typeof STAGED_ENTRY_EXIT_DELAY_BLOCKS;
  };
  readonly source: {
    readonly trajectoryPath: string;
    readonly trajectorySha256: string;
    readonly activityDatabasePath: string;
    readonly activityDatabaseSha256InheritedFromTrajectory: string;
    readonly stabilityCheck: "trajectory_digest_database_digest_file_identity_and_data_version";
    readonly forbiddenInputs: readonly ["actor_identity", "wallet_identity", "returns", "pnl", "outcomes", "future_state"];
  };
  readonly summary: {
    readonly sourceCases: typeof EXPECTED_CASES;
    readonly sourcePairs: typeof EXPECTED_PAIRS;
    readonly plans: number;
    readonly byPolicyAndRole: Readonly<Record<string, {
      readonly cases: number;
      readonly casesWithAdds: number;
      readonly totalAdds: number;
      readonly addCountDistribution: Readonly<Record<string, number>>;
      readonly maximumExitBlock: number;
    }>>;
  };
  readonly plans: readonly StagedEntryPlanCase[];
}

export interface BuildStagedEntryDevelopmentInput {
  readonly trajectoryPath: string;
  readonly activityDatabasePath: string;
  readonly outputPath: string;
  readonly generatedAt?: number;
}

/** Builds actor-free staged-entry decisions without reading execution results or returns. */
export function buildSearcherStagedEntryDevelopment(
  input: BuildStagedEntryDevelopmentInput,
): StagedEntryDevelopmentManifest {
  const paths = {
    trajectory: resolve(input.trajectoryPath),
    activity: resolve(input.activityDatabasePath),
    output: resolve(input.outputPath),
  };
  assertDistinctPaths([paths.trajectory, paths.activity], paths.output);
  const trajectoryBytes = readFileSync(paths.trajectory);
  const trajectoryValue: unknown = JSON.parse(trajectoryBytes.toString("utf8"));
  assertNoLeakage(trajectoryValue);
  const parsed = parseTrajectory(trajectoryValue);
  if (realpathSync(paths.activity) !== realpathSync(parsed.activityDatabasePath)) {
    throw new Error("Activity database path does not match trajectory provenance");
  }
  const activityDatabaseSha256 = sha256File(paths.activity);
  if (activityDatabaseSha256 !== parsed.activityDatabaseSha256) {
    throw new Error("Activity database SHA-256 does not match trajectory provenance");
  }
  const databaseIdentity = fileIdentity(paths.activity);
  const database = new DatabaseSync(paths.activity, { readOnly: true });
  let plans: StagedEntryPlanCase[];
  let dataVersion: number;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateDatabase(database);
    dataVersion = sqliteDataVersion(database);
    plans = parsed.cases.flatMap((candidate) => POLICIES.map((policy) =>
      buildPlan(database, candidate, policy.policyId, policy.observationCadenceBlocks)));
    if (sqliteDataVersion(database) !== dataVersion) throw new Error("Activity database changed during staged-plan construction");
  } finally {
    database.close();
  }
  if (fileIdentity(paths.activity) !== databaseIdentity) throw new Error("Activity database file identity changed during staged-plan construction");
  if (sha256(readFileSync(paths.trajectory)) !== sha256(trajectoryBytes)) throw new Error("Trajectory changed during staged-plan construction");
  const generatedAt = input.generatedAt ?? Date.now();
  positiveInteger(generatedAt, "generatedAt");
  const reservedCapitalRaw = (BigInt(STAGED_ENTRY_TRANCHE_RAW) * BigInt(STAGED_ENTRY_MAX_ADDS + 1)).toString();
  const manifest: StagedEntryDevelopmentManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    actorFree: true,
    configuration: {
      policies: POLICIES,
      featureCutoff: "decision_block_minus_1",
      executionTiming: "decision_block_plus_1",
      signalWindowBlocks: STAGED_ENTRY_SIGNAL_WINDOW_BLOCKS,
      maximumAdds: STAGED_ENTRY_MAX_ADDS,
      fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
      reservedCapitalRaw,
      minimumIntervalSwaps: 1,
      requireStrictNetBuyFlow: true,
      requireLastSwapBuy: true,
      minimumDistinctRecipients: 1,
      minimumPriceBpsVsEntry: STAGED_ENTRY_MIN_PRICE_VS_ENTRY_BPS,
      minimumPriceBpsVsPreviousAdd: STAGED_ENTRY_MIN_PRICE_VS_PREVIOUS_ADD_BPS,
      exitDelayAfterLastAddBlocks: STAGED_ENTRY_EXIT_DELAY_BLOCKS,
      noAddExitDelayBlocks: STAGED_ENTRY_EXIT_DELAY_BLOCKS,
    },
    source: {
      trajectoryPath: paths.trajectory,
      trajectorySha256: sha256(trajectoryBytes),
      activityDatabasePath: paths.activity,
      activityDatabaseSha256InheritedFromTrajectory: parsed.activityDatabaseSha256,
      stabilityCheck: "trajectory_digest_database_digest_file_identity_and_data_version",
      forbiddenInputs: ["actor_identity", "wallet_identity", "returns", "pnl", "outcomes", "future_state"],
    },
    summary: {
      sourceCases: EXPECTED_CASES,
      sourcePairs: EXPECTED_PAIRS,
      plans: plans.length,
      byPolicyAndRole: summarizePlans(plans),
    },
    plans,
  };
  assertNoLeakage(manifest);
  writeJsonAtomic(paths.output, manifest);
  return manifest;
}

function buildPlan(
  database: DatabaseSync,
  candidate: TrajectoryCase,
  policyId: PolicyId,
  cadence: number,
): StagedEntryPlanCase {
  const rows = database.prepare(`
    SELECT amm_version, token_address, quote_token_index, block_number,
      transaction_index, log_index, event_recipient, side,
      quote_delta_raw, token_delta_raw
    FROM swaps
    WHERE pool_address = ? AND block_number >= ? AND block_number < ?
    ORDER BY block_number, transaction_index, log_index
  `).all(
    candidate.poolAddress.toLowerCase(),
    candidate.entryBlockNumber - 600,
    candidate.entryBlockNumber + STAGED_ENTRY_SIGNAL_WINDOW_BLOCKS,
  ) as unknown as SwapRow[];
  const swaps = rows.map((row, index) => parseSwap(row, candidate, index));
  const baseline = swaps.filter((row) => row.block_number < candidate.entryBlockNumber)
    .flatMap((row) => { const point = pricePoint(row); return point === null ? [] : [point]; }).at(-1);
  if (baseline === undefined) throw new Error(`No causal baseline price for ${candidate.caseId}`);
  const adds: StagedEntryAddDecision[] = [];
  let priorAddPrice = baseline;
  for (let offset = cadence; offset <= STAGED_ENTRY_SIGNAL_WINDOW_BLOCKS && adds.length < STAGED_ENTRY_MAX_ADDS; offset += cadence) {
    const decisionBlock = candidate.entryBlockNumber + offset;
    const intervalStart = decisionBlock - cadence;
    const interval = swaps.filter((row) => row.block_number >= intervalStart && row.block_number < decisionBlock);
    const priced = interval.flatMap((row) => {
      const price = pricePoint(row);
      return price === null ? [] : [{ row, price }];
    });
    const last = priced.at(-1);
    const buys = interval.filter((row) => row.side === "buy").length;
    const sells = interval.filter((row) => row.side === "sell").length;
    const ambiguous = interval.filter((row) => row.side === "ambiguous").length;
    const recipients = new Set(interval.map((row) => row.event_recipient.toLowerCase())).size;
    if (interval.length < 1 || buys <= sells || recipients < 1 || last === undefined || last.row.side !== "buy") continue;
    if (!ratioAtLeast(last.price, baseline, STAGED_ENTRY_MIN_PRICE_VS_ENTRY_BPS)
      || !ratioAtLeast(last.price, priorAddPrice, STAGED_ENTRY_MIN_PRICE_VS_PREVIOUS_ADD_BPS)) continue;
    adds.push({
      addOrdinal: adds.length + 1,
      decisionBlock,
      observedThroughBlock: decisionBlock - 1,
      executionBlock: decisionBlock + STAGED_ENTRY_EXECUTION_DELAY_BLOCKS,
      intervalStartBlockInclusive: intervalStart,
      intervalEndBlockExclusive: decisionBlock,
      intervalSwaps: interval.length,
      intervalBuys: buys,
      intervalSells: sells,
      intervalAmbiguous: ambiguous,
      intervalDistinctRecipients: recipients,
      lastSwapSide: "buy",
      lastSwapBlock: last.price.blockNumber,
      priceBpsVsEntry: ratioBps(last.price, baseline),
      priceBpsVsPreviousAdd: ratioBps(last.price, priorAddPrice),
      fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
    });
    priorAddPrice = last.price;
  }
  const tranches = adds.length + 1;
  const deployed = BigInt(STAGED_ENTRY_TRANCHE_RAW) * BigInt(tranches);
  const reserved = BigInt(STAGED_ENTRY_TRANCHE_RAW) * BigInt(STAGED_ENTRY_MAX_ADDS + 1);
  const lastEntryBlock = adds.at(-1)?.executionBlock ?? candidate.entryBlockNumber;
  return {
    planId: `${candidate.caseId}-${policyId}`,
    policyId,
    caseId: candidate.caseId,
    pairId: candidate.pairId,
    role: candidate.role,
    ammVersion: candidate.ammVersion,
    poolAddress: candidate.poolAddress,
    tokenAddress: candidate.tokenAddress,
    quoteAddress: QUOTE_TOKENS.weth,
    initialEntryBlock: candidate.entryBlockNumber,
    initialEntryCaseId: candidate.caseId,
    initialEntryNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
    baselinePrice: {
      source: "last_public_swap_strictly_before_initial_entry",
      blockNumber: baseline.blockNumber,
      transactionIndex: baseline.transactionIndex,
      logIndex: baseline.logIndex,
      quoteDeltaAbsRaw: baseline.quoteRaw.toString(),
      tokenDeltaAbsRaw: baseline.tokenRaw.toString(),
    },
    adds,
    exitBlock: lastEntryBlock + STAGED_ENTRY_EXIT_DELAY_BLOCKS,
    reservedCapitalRaw: reserved.toString(),
    deployedCapitalRaw: deployed.toString(),
    idleCapitalRaw: (reserved - deployed).toString(),
  };
}

function parseSwap(row: SwapRow, candidate: TrajectoryCase, index: number): SwapRow {
  if (row.amm_version !== candidate.ammVersion
    || row.token_address.toLowerCase() !== candidate.tokenAddress.toLowerCase()
    || (row.quote_token_index !== 0 && row.quote_token_index !== 1)) {
    throw new Error(`Activity pool identity mismatch at swap row ${index} for ${candidate.caseId}`);
  }
  if (!Number.isSafeInteger(row.block_number) || row.block_number <= 0
    || !Number.isSafeInteger(row.transaction_index) || row.transaction_index < 0
    || !Number.isSafeInteger(row.log_index) || row.log_index < 0
    || (row.side !== "buy" && row.side !== "sell" && row.side !== "ambiguous")
    || !RAW_INTEGER.test(row.quote_delta_raw) || !RAW_INTEGER.test(row.token_delta_raw)) {
    throw new Error(`Malformed swap row ${index} for ${candidate.caseId}`);
  }
  try { getAddress(row.event_recipient); } catch { throw new Error(`Malformed swap recipient ${index} for ${candidate.caseId}`); }
  return row;
}

function pricePoint(row: SwapRow): PricePoint | null {
  const quoteRaw = abs(BigInt(row.quote_delta_raw));
  const tokenRaw = abs(BigInt(row.token_delta_raw));
  if (quoteRaw === 0n || tokenRaw === 0n) return null;
  return {
    blockNumber: row.block_number,
    transactionIndex: row.transaction_index,
    logIndex: row.log_index,
    quoteRaw,
    tokenRaw,
  };
}

function ratioAtLeast(current: PricePoint, reference: PricePoint, thresholdBps: number): boolean {
  return current.quoteRaw * reference.tokenRaw * 10_000n
    >= current.tokenRaw * reference.quoteRaw * BigInt(thresholdBps);
}

function ratioBps(current: PricePoint, reference: PricePoint): string {
  return ((current.quoteRaw * reference.tokenRaw * 10_000n)
    / (current.tokenRaw * reference.quoteRaw)).toString();
}

function summarizePlans(plans: readonly StagedEntryPlanCase[]): StagedEntryDevelopmentManifest["summary"]["byPolicyAndRole"] {
  const output: Record<string, {
    cases: number;
    casesWithAdds: number;
    totalAdds: number;
    addCountDistribution: Record<string, number>;
    maximumExitBlock: number;
  }> = {};
  for (const plan of plans) {
    const key = `${plan.policyId}|${plan.role}`;
    const row = output[key] ?? {
      cases: 0, casesWithAdds: 0, totalAdds: 0,
      addCountDistribution: { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0 },
      maximumExitBlock: 0,
    };
    row.cases += 1;
    row.casesWithAdds += plan.adds.length > 0 ? 1 : 0;
    row.totalAdds += plan.adds.length;
    row.addCountDistribution[String(plan.adds.length)] = (row.addCountDistribution[String(plan.adds.length)] ?? 0) + 1;
    row.maximumExitBlock = Math.max(row.maximumExitBlock, plan.exitBlock);
    output[key] = row;
  }
  return output;
}

function parseTrajectory(value: unknown): {
  readonly cases: readonly TrajectoryCase[];
  readonly activityDatabasePath: string;
  readonly activityDatabaseSha256: string;
} {
  const root = record(value, "trajectory");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.developmentOnly !== true
    || root.promotionEligible !== false || !Array.isArray(root.cases) || root.cases.length !== EXPECTED_CASES) {
    throw new Error("Trajectory does not match the consumed development cohort");
  }
  const configuration = record(root.configuration, "trajectory.configuration");
  if (configuration.observationCadenceBlocks !== TRAJECTORY_CADENCE_BLOCKS
    || configuration.causalCutoff !== "observation_block_minus_1") {
    throw new Error("Trajectory causal configuration mismatch");
  }
  const source = record(root.source, "trajectory.source");
  const activityDatabasePath = string(source.activityDatabasePath, "trajectory.source.activityDatabasePath");
  const activityDatabaseSha256 = digest(source.activityDatabaseSha256, "trajectory.source.activityDatabaseSha256");
  const ids = new Set<string>();
  const tokens = new Set<string>();
  const pairs = new Map<string, Set<Role>>();
  const cases = root.cases.map((value, index): TrajectoryCase => {
    const field = `trajectory.cases[${index}]`;
    const row = record(value, field);
    const caseId = string(row.caseId, `${field}.caseId`);
    const pairId = string(row.pairId, `${field}.pairId`);
    const role = row.role === "selected" || row.role === "control" ? row.role : invalid(`${field}.role`);
    if (caseId !== `${pairId}-${role}` || ids.has(caseId)) throw new Error(`Invalid or duplicate case identity at ${field}`);
    ids.add(caseId);
    const tokenAddress = address(row.tokenAddress, `${field}.tokenAddress`);
    if (tokens.has(tokenAddress.toLowerCase())) throw new Error(`Token reuse at ${field}`);
    tokens.add(tokenAddress.toLowerCase());
    const roles = pairs.get(pairId) ?? new Set<Role>();
    if (roles.has(role)) throw new Error(`Duplicate pair role at ${field}`);
    roles.add(role);
    pairs.set(pairId, roles);
    if (!Array.isArray(row.observations) || row.observations.length !== 31) throw new Error(`Observation grid mismatch at ${field}`);
    const first = record(row.observations[0], `${field}.observations[0]`);
    const entryBlockNumber = positiveInteger(row.entryBlockNumber, `${field}.entryBlockNumber`);
    if (first.blockNumber !== entryBlockNumber || first.offsetBlocks !== 0) throw new Error(`Entry observation mismatch at ${field}`);
    return {
      caseId,
      pairId,
      role,
      entryBlockNumber,
      ammVersion: row.ammVersion === "v2" || row.ammVersion === "v3" ? row.ammVersion : invalid(`${field}.ammVersion`),
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      tokenAddress,
    };
  });
  if (pairs.size !== EXPECTED_PAIRS || [...pairs.values()].some((roles) => roles.size !== 2)) {
    throw new Error("Trajectory must contain 31 complete selected/control pairs");
  }
  return { cases, activityDatabasePath, activityDatabaseSha256 };
}

function validateDatabase(database: DatabaseSync): void {
  const columns = new Set((database.prepare("PRAGMA table_info(swaps)").all() as Array<{ name: string }>).map((row) => row.name));
  for (const column of ["amm_version", "pool_address", "token_address", "quote_token_index",
    "block_number", "transaction_index", "log_index", "event_recipient",
    "side", "quote_delta_raw", "token_delta_raw"]) {
    if (!columns.has(column)) throw new Error(`Activity database swaps table is missing ${column}`);
  }
}

function sqliteDataVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA data_version").get() as { data_version: number };
  return row.data_version;
}

function assertNoLeakage(value: unknown): void {
  const visit = (candidate: unknown, path = "artifact"): void => {
    if (Array.isArray(candidate)) { candidate.forEach((nested, index) => visit(nested, `${path}[${index}]`)); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (normalized !== "actorfree"
        && ["actor", "wallet", "outcome", "return", "pnl", "profit", "future"].some((term) => normalized.includes(term))) {
        throw new Error(`${path}.${key} is forbidden in actor-free staged-entry evidence`);
      }
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value);
}

function assertDistinctPaths(sources: readonly string[], output: string): void {
  const canonical = (path: string): string => existsSync(path) ? realpathSync(path) : resolve(path);
  const sourceSet = new Set(sources.map(canonical));
  if (sourceSet.size !== sources.length) throw new Error("Staged-entry sources must be distinct");
  if (sourceSet.has(canonical(output))) throw new Error("Staged-entry output may not overwrite a source artifact");
}

function fileIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function abs(value: bigint): bigint { return value < 0n ? -value : value; }
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function sha256File(path: string): string {
  const hash = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally { closeSync(descriptor); }
  return hash.digest("hex");
}
function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}
function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}
function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`);
  return value as number;
}
function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}
function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}
function invalid(field: string): never { throw new Error(`${field} is invalid`); }

export function main(): void {
  const trajectoryPath = process.argv[2] ?? "data/research/searcher-repeat-confirmation-trajectories-development-v1.json";
  const activityDatabasePath = process.argv[3] ?? "data/research/searcher-activity.sqlite";
  const outputPath = process.argv[4] ?? "data/research/searcher-staged-entry-development-v1.json";
  const manifest = buildSearcherStagedEntryDevelopment({ trajectoryPath, activityDatabasePath, outputPath });
  process.stdout.write(`${JSON.stringify({ outputPath: resolve(outputPath), summary: manifest.summary }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
