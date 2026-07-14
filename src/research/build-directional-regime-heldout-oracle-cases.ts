import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { parseOracleExitManifest, parseOracleManifest, type OracleManifest } from "../oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY, usdE8ToWethWei } from "../pricing/chainlink.js";

const FIXED_NOTIONAL_USD_E8 = "2500000000";
const EXIT_BLOCKS = 150;
const MAX_PRICE_AGE_SECONDS = 86_400;
const MAX_TIME_LAG_BLOCKS = 25;
const MAX_ROUND_TRIP_LOSS_BPS = 300;
const SHA256 = /^[0-9a-f]{64}$/u;

type Role = "signal" | "same_epoch_rank_two_control";
interface Snapshot { readonly path: string; readonly value?: unknown; readonly sha256: string; readonly identity: string }
interface Member { readonly caseId: string; readonly role: Role; readonly originalRank: 1 | 2; readonly poolAddress: Address; readonly tokenAddress: Address; readonly ammVersion: "v2" | "v3"; readonly createdBlock: number; readonly firstSwapBlock: number; readonly features: Readonly<Record<string, unknown>> }
interface Pair { readonly pairId: string; readonly decisionBlock: number; readonly featureCutoffBlock: number; readonly entryBlock: number; readonly marketFeatures: Readonly<Record<string, unknown>>; readonly members: readonly [Member, Member] }
interface Selection { readonly generatedAt: number; readonly pairIdentitySha256: string; readonly pairs: readonly Pair[] }
interface Pool { readonly address: Address; readonly ammVersion: "v2" | "v3"; readonly token0: Address; readonly token1: Address; readonly feeBps: number; readonly createdBlock: number; readonly source: string }
interface Policy { readonly generatedAt: number; readonly expectedPairs: number; readonly expectedCases: number; readonly expectedPairIdentitySha256: string; readonly hashes: Readonly<Record<string, string>> }
interface Freeze { readonly generatedAt: number; readonly policyPath: string; readonly policySha256: string; readonly builderSourcePath: string; readonly builderSourceSha256: string }
interface Pricing {
  readonly notionalUsdE8: typeof FIXED_NOTIONAL_USD_E8;
  readonly causalSizingBlockNumber: number;
  readonly chainlinkFeedAddress: Address;
  readonly chainlinkRoundId: string;
  readonly chainlinkAnswerE8: string;
  readonly chainlinkBlockNumber: number;
  readonly chainlinkUpdatedAt: number;
  readonly chainlinkAgeSeconds: number;
  readonly conservativeEntryTimestampMs: number;
  readonly blockTimeSampleBlockNumber: number;
  readonly blockTimeSampleLagBlocks: number;
}

export interface HeldoutOracleAttribution {
  readonly caseId: string; readonly pairId: string; readonly role: Role; readonly originalRank: 1 | 2;
  readonly decisionBlock: number; readonly featureCutoffBlock: number; readonly entryBlock: number; readonly exitBlock: number;
  readonly poolAddress: Address; readonly tokenAddress: Address; readonly quoteAddress: Address;
  readonly ammVersion: "v2" | "v3"; readonly feeBps: number; readonly createdBlock: number; readonly registrySource: string;
  readonly marketFeatures: Readonly<Record<string, unknown>>; readonly memberFeatures: Readonly<Record<string, unknown>>; readonly pricing: Pricing;
}
export interface HeldoutExitPlanCase {
  readonly caseId: string; readonly entryCaseId: string; readonly pairId: string; readonly role: Role;
  readonly ammVersion: "v2" | "v3"; readonly entryBlockNumber: number; readonly exitBlockNumber: number;
  readonly poolAddress: Address; readonly tokenAddress: Address; readonly quoteAddress: Address; readonly feeTier: number | null;
  readonly horizonKey: "b150"; readonly tokenAmountRawSource: "eligible_entry_replay_result.tokenReceivedRaw";
  readonly eligibilitySource: "complete_roundtrip_loss_lte_300_bps";
}
export interface BuiltHeldoutOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attribution: {
    readonly schemaVersion: 1; readonly chainId: typeof CHAIN_ID; readonly generatedAt: number; readonly heldOut: true;
    readonly actorIndependent: true; readonly containsOutcomeData: false; readonly sources: Readonly<Record<string, string>>;
    readonly executionPolicy: Readonly<Record<string, string | number | boolean>>; readonly pairCount: number; readonly caseCount: number;
    readonly pairIdentitySha256: string; readonly cases: Readonly<Record<string, HeldoutOracleAttribution>>;
  };
  readonly exitPlan: { readonly schemaVersion: 1; readonly chainId: typeof CHAIN_ID; readonly generatedAt: number; readonly heldOut: true; readonly cases: readonly HeldoutExitPlanCase[] };
}
export interface BuildHeldoutOracleCasesInput {
  readonly selectionPath: string; readonly exactPolicyPath: string; readonly implementationFreezePath: string;
  readonly poolRegistryPath: string; readonly blockTimesDatabasePath: string; readonly pricingDatabasePath: string;
  readonly oracleManifestOutputPath: string; readonly attributionOutputPath: string; readonly exitPlanOutputPath: string;
}

export function buildDirectionalRegimeHeldoutOracleCases(input: BuildHeldoutOracleCasesInput): BuiltHeldoutOracleCases {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<BuildHeldoutOracleCasesInput>;
  const selection = snapshotJson(paths.selectionPath); const policySnapshot = snapshotJson(paths.exactPolicyPath);
  const freezeSnapshot = snapshotJson(paths.implementationFreezePath); const registry = snapshotJson(paths.poolRegistryPath);
  const blockTimes = snapshotDatabase(paths.blockTimesDatabasePath); const pricing = snapshotDatabase(paths.pricingDatabasePath);
  const sources = [selection.path, policySnapshot.path, freezeSnapshot.path, registry.path, blockTimes.path, pricing.path];
  const outputs = [paths.oracleManifestOutputPath, paths.attributionOutputPath, paths.exitPlanOutputPath];
  assertDistinct(sources, outputs);
  const policy = parsePolicy(policySnapshot.value); const freeze = parseFreeze(freezeSnapshot.value);
  validateBindings(paths, { selection, policySnapshot, registry, blockTimes, pricing }, policy, freeze);
  const selected = parseSelection(selection.value, policy); const pools = parsePools(registry.value);
  const blockDb = new DatabaseSync(blockTimes.path, { readOnly: true }); const priceDb = new DatabaseSync(pricing.path, { readOnly: true });
  let built: BuiltHeldoutOracleCases;
  try {
    blockDb.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;"); priceDb.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateSchemas(blockDb, priceDb); const blockVersion = dataVersion(blockDb); const priceVersion = dataVersion(priceDb);
    built = materialize(paths, selected, policy, freeze, pools, blockDb, priceDb, { selection, policySnapshot, freezeSnapshot, registry, blockTimes, pricing });
    if (dataVersion(blockDb) !== blockVersion || dataVersion(priceDb) !== priceVersion) throw new Error("Held-out pricing database changed during build");
  } finally { priceDb.close(); blockDb.close(); }
  for (const row of [selection, policySnapshot, freezeSnapshot, registry, blockTimes, pricing]) assertStable(row);
  writeJsonAtomic(paths.oracleManifestOutputPath, built.oracleManifest); writeJsonAtomic(paths.attributionOutputPath, built.attribution); writeJsonAtomic(paths.exitPlanOutputPath, built.exitPlan);
  return built;
}

function materialize(
  paths: Required<BuildHeldoutOracleCasesInput>, selection: Selection, policy: Policy, freeze: Freeze,
  pools: ReadonlyMap<string, Pool>, blockDb: DatabaseSync, priceDb: DatabaseSync, snapshots: Readonly<Record<string, Snapshot>>,
): BuiltHeldoutOracleCases {
  const prices = new Map<number, { readonly amount: string; readonly provenance: Pricing }>();
  const cases: OracleManifest["cases"][number][] = []; const attributions: Record<string, HeldoutOracleAttribution> = {}; const exits: HeldoutExitPlanCase[] = [];
  for (const pair of selection.pairs) {
    let sized = prices.get(pair.featureCutoffBlock); if (sized === undefined) { sized = priceAt(pair.featureCutoffBlock, blockDb, priceDb); prices.set(pair.featureCutoffBlock, sized); }
    for (const member of pair.members) {
      const pool = pools.get(member.poolAddress.toLowerCase()); if (pool === undefined) throw new Error(`Missing pool ${member.poolAddress}`); validatePool(member, pool);
      const feeTier = member.ammVersion === "v3" ? pool.feeBps * 100 : null;
      cases.push({ caseId: member.caseId, ammVersion: member.ammVersion, blockNumber: pair.entryBlock, poolAddress: member.poolAddress, tokenAddress: member.tokenAddress, quoteAddress: getAddress(QUOTE_TOKENS.weth), amountInRaw: sized.amount, ...(feeTier === null ? {} : { feeTier }), selection: { entryAt: sized.provenance.conservativeEntryTimestampMs, notionalUsdE8: FIXED_NOTIONAL_USD_E8, chainlinkFeedAddress: sized.provenance.chainlinkFeedAddress, chainlinkRoundId: sized.provenance.chainlinkRoundId, chainlinkAnswerE8: sized.provenance.chainlinkAnswerE8, chainlinkBlockNumber: sized.provenance.chainlinkBlockNumber, chainlinkUpdatedAt: sized.provenance.chainlinkUpdatedAt, chainlinkAgeSeconds: sized.provenance.chainlinkAgeSeconds } });
      attributions[member.caseId] = { caseId: member.caseId, pairId: pair.pairId, role: member.role, originalRank: member.originalRank, decisionBlock: pair.decisionBlock, featureCutoffBlock: pair.featureCutoffBlock, entryBlock: pair.entryBlock, exitBlock: pair.decisionBlock + EXIT_BLOCKS, poolAddress: member.poolAddress, tokenAddress: member.tokenAddress, quoteAddress: getAddress(QUOTE_TOKENS.weth), ammVersion: member.ammVersion, feeBps: pool.feeBps, createdBlock: member.createdBlock, registrySource: pool.source, marketFeatures: pair.marketFeatures, memberFeatures: member.features, pricing: sized.provenance };
      exits.push({ caseId: `${member.caseId}-exit-b150`, entryCaseId: member.caseId, pairId: pair.pairId, role: member.role, ammVersion: member.ammVersion, entryBlockNumber: pair.entryBlock, exitBlockNumber: pair.decisionBlock + EXIT_BLOCKS, poolAddress: member.poolAddress, tokenAddress: member.tokenAddress, quoteAddress: getAddress(QUOTE_TOKENS.weth), feeTier, horizonKey: "b150", tokenAmountRawSource: "eligible_entry_replay_result.tokenReceivedRaw", eligibilitySource: "complete_roundtrip_loss_lte_300_bps" });
    }
  }
  const oracleManifest = parseOracleManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: policy.generatedAt, cases });
  parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: policy.generatedAt, cases: exits.map((row) => ({ ...row, tokenAmountRaw: "1", ...(row.feeTier === null ? {} : { feeTier: row.feeTier }) })) });
  return {
    oracleManifest,
    attribution: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: policy.generatedAt, heldOut: true, actorIndependent: true, containsOutcomeData: false, sources: { selectionSha256: snapshots.selection!.sha256, exactPolicySha256: snapshots.policySnapshot!.sha256, implementationFreezeSha256: snapshots.freezeSnapshot!.sha256, poolRegistrySha256: snapshots.registry!.sha256, blockTimesDatabaseSha256: snapshots.blockTimes!.sha256, pricingDatabaseSha256: snapshots.pricing!.sha256, builderSourceSha256: freeze.builderSourceSha256 }, executionPolicy: { fixedNotionalUsdE8: FIXED_NOTIONAL_USD_E8, featureCutoff: "decision_block_minus_1", entryForkBlock: "decision_block", exitForkBlock: "decision_block_plus_150", maximumImmediateRoundTripLossBps: MAX_ROUND_TRIP_LOSS_BPS, maximumPriceAgeSeconds: MAX_PRICE_AGE_SECONDS, maximumTimestampSampleLagBlocks: MAX_TIME_LAG_BLOCKS, resultArtifactsRead: false }, pairCount: selection.pairs.length, caseCount: cases.length, pairIdentitySha256: selection.pairIdentitySha256, cases: attributions },
    exitPlan: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: policy.generatedAt, heldOut: true, cases: exits },
  };
}

function parseSelection(value: unknown, policy: Policy): Selection {
  const root = record(value, "selection"); literal(root.chainId, CHAIN_ID, "selection.chainId"); literal(root.heldOut, true, "selection.heldOut"); literal(root.containsOutcomeData, false, "selection.containsOutcomeData"); literal(root.verdict, "heldout_selection_ready", "selection.verdict");
  if (!Array.isArray(root.pairs) || root.pairs.length !== policy.expectedPairs || hashText(JSON.stringify(root.pairs)) !== policy.expectedPairIdentitySha256) throw new Error("Held-out selection identity mismatch");
  assertNoLeakage(root.pairs, "selection.pairs"); const tokens = new Set<string>(); let previous = -1;
  const pairs = root.pairs.map((candidate, index): Pair => {
    const row = record(candidate, `pairs[${index}]`); const decisionBlock = positiveInteger(row.decisionBlock, `pairs[${index}].decisionBlock`); const pairId = nonEmptyString(row.pairId, `pairs[${index}].pairId`);
    if (pairId !== `directional-heldout-${decisionBlock}` || decisionBlock <= previous || (previous >= 0 && decisionBlock - previous < 500)) throw new Error("Held-out pair chronology or identity mismatch"); previous = decisionBlock;
    if (row.featureCutoffBlock !== decisionBlock - 1 || row.entryBlock !== decisionBlock || !Array.isArray(row.members) || row.members.length !== 2) throw new Error(`Held-out pair causality mismatch ${pairId}`);
    const members = row.members.map((member, memberIndex) => parseMember(member, pairId, decisionBlock, memberIndex)) as [Member, Member];
    if (members[0].ammVersion !== "v3") throw new Error("Held-out signal must be V3");
    for (const member of members) { const token = member.tokenAddress.toLowerCase(); if (tokens.has(token)) throw new Error(`Held-out token reuse ${token}`); tokens.add(token); }
    return { pairId, decisionBlock, featureCutoffBlock: decisionBlock - 1, entryBlock: decisionBlock, marketFeatures: omit(row, ["pairId", "decisionBlock", "featureCutoffBlock", "entryBlock", "members"]), members };
  });
  return { generatedAt: positiveInteger(root.generatedAt, "selection.generatedAt"), pairIdentitySha256: digest(root.pairIdentitySha256, "selection.pairIdentitySha256"), pairs };
}

function parseMember(value: unknown, pairId: string, block: number, index: number): Member {
  const row = record(value, `${pairId}.members[${index}]`); const role = index === 0 ? literal(row.role, "signal", "signal.role") : literal(row.role, "same_epoch_rank_two_control", "control.role"); const suffix = index === 0 ? "signal" : "control"; const caseId = nonEmptyString(row.caseId, "member.caseId");
  if (caseId !== `${pairId}-${suffix}` || row.originalRank !== index + 1) throw new Error(`Held-out member identity mismatch ${caseId}`);
  const firstSwapBlock = positiveInteger(row.firstSwapBlock, `${caseId}.firstSwapBlock`); const createdBlock = nonNegativeInteger(row.createdBlock, `${caseId}.createdBlock`); if (createdBlock > firstSwapBlock || firstSwapBlock >= block || row.launchAgeBlocks !== block - firstSwapBlock) throw new Error(`Held-out member chronology mismatch ${caseId}`);
  return { caseId, role, originalRank: index + 1 as 1 | 2, poolAddress: address(row.poolAddress, `${caseId}.poolAddress`), tokenAddress: address(row.tokenAddress, `${caseId}.tokenAddress`), ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`), createdBlock, firstSwapBlock, features: omit(row, ["caseId", "role", "originalRank", "poolAddress", "tokenAddress", "ammVersion", "createdBlock", "firstSwapBlock"]) };
}

function parsePolicy(value: unknown): Policy {
  const root = record(value, "policy"); literal(root.chainId, CHAIN_ID, "policy.chainId"); literal(root.status, "frozen_after_feature_only_selection_before_heldout_pricing_or_exact_replay", "policy.status"); const sources = record(root.sources, "policy.sources"); const selection = record(root.selection, "policy.selection"); const sizing = record(root.sizing, "policy.sizing"); const entry = record(root.entry, "policy.entry"); const exit = record(root.exit, "policy.exit"); const costs = record(root.costs, "policy.costs");
  literal(sizing.fixedNotionalUsdE8, FIXED_NOTIONAL_USD_E8, "policy.sizing.fixedNotionalUsdE8"); literal(sizing.maximumPriceAgeSeconds, MAX_PRICE_AGE_SECONDS, "policy.sizing.maximumPriceAgeSeconds"); literal(sizing.maximumTimestampSampleLagBlocks, MAX_TIME_LAG_BLOCKS, "policy.sizing.maximumTimestampSampleLagBlocks"); literal(entry.maximumImmediateRoundTripLossBps, MAX_ROUND_TRIP_LOSS_BPS, "policy.entry.maximumImmediateRoundTripLossBps"); literal(exit.primaryHorizonBlocks, EXIT_BLOCKS, "policy.exit.primaryHorizonBlocks"); literal(costs.historicalBaseFeeMultiplierBps, 20_000, "policy.costs.historicalBaseFeeMultiplierBps");
  return { generatedAt: positiveInteger(root.generatedAt, "policy.generatedAt"), expectedPairs: positiveInteger(selection.expectedPairs, "policy.selection.expectedPairs"), expectedCases: positiveInteger(selection.expectedCases, "policy.selection.expectedCases"), expectedPairIdentitySha256: digest(selection.expectedPairIdentitySha256, "policy.selection.expectedPairIdentitySha256"), hashes: { heldoutPolicySha256: digest(sources.heldoutPolicySha256, "sources.heldoutPolicySha256"), heldoutSelectionSha256: digest(sources.heldoutSelectionSha256, "sources.heldoutSelectionSha256"), poolRegistrySha256: digest(sources.poolRegistrySha256, "sources.poolRegistrySha256"), blockTimesDatabaseSha256: digest(sources.blockTimesDatabaseSha256, "sources.blockTimesDatabaseSha256"), pricingDatabaseSha256: digest(sources.pricingDatabaseSha256, "sources.pricingDatabaseSha256") } };
}
function parseFreeze(value: unknown): Freeze { const root = record(value, "freeze"); literal(root.chainId, CHAIN_ID, "freeze.chainId"); literal(root.status, "frozen_before_heldout_oracle_manifest_build", "freeze.status"); return { generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"), policyPath: nonEmptyString(root.policyPath, "freeze.policyPath"), policySha256: digest(root.policySha256, "freeze.policySha256"), builderSourcePath: nonEmptyString(root.builderSourcePath, "freeze.builderSourcePath"), builderSourceSha256: digest(root.builderSourceSha256, "freeze.builderSourceSha256") }; }

function validateBindings(paths: Required<BuildHeldoutOracleCasesInput>, snapshots: Readonly<Record<string, Snapshot>>, policy: Policy, freeze: Freeze): void {
  if (snapshots.selection!.sha256 !== policy.hashes.heldoutSelectionSha256 || snapshots.registry!.sha256 !== policy.hashes.poolRegistrySha256 || snapshots.blockTimes!.sha256 !== policy.hashes.blockTimesDatabaseSha256 || snapshots.pricing!.sha256 !== policy.hashes.pricingDatabaseSha256) throw new Error("Held-out exact source hash mismatch");
  if (snapshots.policySnapshot!.sha256 !== freeze.policySha256 || !sameFile(paths.exactPolicyPath, resolve(freeze.policyPath))) throw new Error("Held-out exact policy freeze mismatch");
  const builder = resolve(freeze.builderSourcePath); if (!existsSync(builder) || hashFile(builder) !== freeze.builderSourceSha256) throw new Error("Held-out oracle builder source drift");
  if (policy.expectedCases !== policy.expectedPairs * 2) throw new Error("Held-out exact expected case count mismatch");
}

function parsePools(value: unknown): ReadonlyMap<string, Pool> { if (!Array.isArray(value)) throw new Error("Pool registry must be an array"); const pools = new Map<string, Pool>(); value.forEach((candidate, index) => { const row = record(candidate, `pool[${index}]`); const pool: Pool = { address: address(row.address, `pool[${index}].address`), ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `pool[${index}].ammVersion`), token0: address(row.token0, `pool[${index}].token0`), token1: address(row.token1, `pool[${index}].token1`), feeBps: positiveInteger(row.feeBps, `pool[${index}].feeBps`), createdBlock: nonNegativeInteger(row.createdBlock, `pool[${index}].createdBlock`), source: nonEmptyString(row.source, `pool[${index}].source`) }; if (pools.has(pool.address.toLowerCase())) throw new Error("Duplicate pool"); pools.set(pool.address.toLowerCase(), pool); }); return pools; }
function validatePool(member: Member, pool: Pool): void { const tokens = new Set([pool.token0.toLowerCase(), pool.token1.toLowerCase()]); if (pool.ammVersion !== member.ammVersion || pool.createdBlock !== member.createdBlock || !tokens.has(member.tokenAddress.toLowerCase()) || !tokens.has(QUOTE_TOKENS.weth.toLowerCase()) || pool.feeBps <= 0 || pool.feeBps >= 10_000) throw new Error(`Held-out pool identity mismatch ${member.caseId}`); }

function priceAt(cutoff: number, blockDb: DatabaseSync, priceDb: DatabaseSync): { readonly amount: string; readonly provenance: Pricing } {
  const time = blockDb.prepare("SELECT block_number, timestamp_ms FROM block_times WHERE block_number >= ? ORDER BY block_number LIMIT 1").get(cutoff) as { block_number: unknown; timestamp_ms: unknown } | undefined; if (time === undefined) throw new Error(`Missing held-out block time ${cutoff}`);
  const sampleBlock = nonNegativeInteger(time.block_number, "block_time.block_number"); const timestampMs = positiveInteger(time.timestamp_ms, "block_time.timestamp_ms"); const lag = sampleBlock - cutoff; if (lag < 0 || lag > MAX_TIME_LAG_BLOCKS) throw new Error(`Held-out block time lag ${lag}`);
  const timestampSeconds = Math.floor(timestampMs / 1000); const row = priceDb.prepare("SELECT round_id, answer_e8, updated_at, block_number, log_index FROM chainlink_rounds WHERE feed_address = ? AND block_number <= ? AND updated_at <= ? ORDER BY block_number DESC, log_index DESC LIMIT 1").get(CHAINLINK_ETH_USD_PROXY.toLowerCase(), cutoff, timestampSeconds) as { round_id: unknown; answer_e8: unknown; updated_at: unknown; block_number: unknown; log_index: unknown } | undefined; if (row === undefined) throw new Error(`Missing held-out causal price ${cutoff}`);
  const answer = positiveDecimal(row.answer_e8, "price.answer"); const updatedAt = positiveInteger(row.updated_at, "price.updated_at"); const priceBlock = nonNegativeInteger(row.block_number, "price.block"); const age = timestampSeconds - updatedAt; if (priceBlock > cutoff || age < 0 || age > MAX_PRICE_AGE_SECONDS) throw new Error(`Held-out stale or noncausal price ${cutoff}: ${age}`);
  const provenance: Pricing = { notionalUsdE8: FIXED_NOTIONAL_USD_E8, causalSizingBlockNumber: cutoff, chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY), chainlinkRoundId: positiveDecimal(row.round_id, "price.round"), chainlinkAnswerE8: answer, chainlinkBlockNumber: priceBlock, chainlinkUpdatedAt: updatedAt, chainlinkAgeSeconds: age, conservativeEntryTimestampMs: timestampMs, blockTimeSampleBlockNumber: sampleBlock, blockTimeSampleLagBlocks: lag };
  return { amount: usdE8ToWethWei(BigInt(FIXED_NOTIONAL_USD_E8), BigInt(answer)).toString(), provenance };
}

function validateSchemas(blockDb: DatabaseSync, priceDb: DatabaseSync): void { columns(blockDb, "block_times", ["block_number", "timestamp_ms"]); columns(priceDb, "chainlink_rounds", ["feed_address", "round_id", "answer_e8", "updated_at", "block_number", "transaction_hash", "log_index"]); }
function columns(db: DatabaseSync, table: string, expected: readonly string[]): void { const actual = (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name); if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Held-out source schema mismatch ${table}`); }
function dataVersion(db: DatabaseSync): number { return Number((db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version); }
function snapshotJson(path: string): Snapshot { if (!existsSync(path)) throw new Error(`Missing source ${path}`); const bytes = readFileSync(path); let value: unknown; try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`Invalid JSON ${path}`); } return { path, value, sha256: hashBytes(bytes), identity: identity(path) }; }
function snapshotDatabase(path: string): Snapshot { if (!existsSync(path) || (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0)) throw new Error(`Held-out database is missing or has nonempty WAL ${path}`); return { path, sha256: hashFile(path), identity: identity(path) }; }
function assertStable(row: Snapshot): void { if (identity(row.path) !== row.identity || hashFile(row.path) !== row.sha256 || (row.path.endsWith(".sqlite") && existsSync(`${row.path}-wal`) && statSync(`${row.path}-wal`).size > 0)) throw new Error(`Held-out source changed ${row.path}`); }
function assertDistinct(sources: readonly string[], outputs: readonly string[]): void { for (const output of outputs) { if (sources.some((source) => sameFile(source, output)) || outputs.filter((other) => sameFile(other, output)).length > 1) throw new Error("Held-out outputs must be distinct from all sources and outputs"); } }
function sameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function assertNoLeakage(value: unknown, field: string): void { if (Array.isArray(value)) { value.forEach((row, index) => assertNoLeakage(row, `${field}[${index}]`)); return; } if (typeof value !== "object" || value === null) return; for (const [key, candidate] of Object.entries(value)) { const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/gu, ""); if (["actor", "wallet", "transaction", "outcome", "return", "pnl", "profit", "label"].some((term) => normalized.includes(term))) throw new Error(`${field}.${key} is forbidden`); assertNoLeakage(candidate, `${field}.${key}`); } }
function identity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); } function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); } function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Readonly<Record<string, unknown>>; }
function omit(row: Readonly<Record<string, unknown>>, keys: readonly string[]): Readonly<Record<string, unknown>> { const excluded = new Set(keys); return Object.fromEntries(Object.entries(row).filter(([key]) => !excluded.has(key))); }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] { if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} is invalid`); return value as T[number]; }
function address(value: unknown, field: string): Address { if (typeof value !== "string") throw new Error(`${field} must be address`); try { return getAddress(value); } catch { throw new Error(`${field} must be address`); } }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveDecimal(value: unknown, field: string): string { if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new Error(`${field} must be positive decimal`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be positive integer`); return value as number; }
function nonNegativeInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be nonnegative integer`); return value as number; }

export function main(): void {
  const [selectionPath, exactPolicyPath, implementationFreezePath, poolRegistryPath, blockTimesDatabasePath, pricingDatabasePath, oracleManifestOutputPath, attributionOutputPath, exitPlanOutputPath] = process.argv.slice(2);
  if ([selectionPath, exactPolicyPath, implementationFreezePath, poolRegistryPath, blockTimesDatabasePath, pricingDatabasePath, oracleManifestOutputPath, attributionOutputPath, exitPlanOutputPath].some((value) => value === undefined)) throw new Error("Usage: build-directional-regime-heldout-oracle-cases <selection> <policy> <freeze> <registry> <block-times> <pricing> <manifest> <attribution> <exit-plan>");
  const built = buildDirectionalRegimeHeldoutOracleCases({ selectionPath: selectionPath!, exactPolicyPath: exactPolicyPath!, implementationFreezePath: implementationFreezePath!, poolRegistryPath: poolRegistryPath!, blockTimesDatabasePath: blockTimesDatabasePath!, pricingDatabasePath: pricingDatabasePath!, oracleManifestOutputPath: oracleManifestOutputPath!, attributionOutputPath: attributionOutputPath!, exitPlanOutputPath: exitPlanOutputPath! });
  console.log(JSON.stringify({ pairCount: built.attribution.pairCount, caseCount: built.attribution.caseCount, pairIdentitySha256: built.attribution.pairIdentitySha256 }, null, 2));
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
