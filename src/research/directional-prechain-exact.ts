import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { fetchBlockFees, type BlockFeeIndex } from "../oracle/index-block-fees.js";
import { parseOracleExitManifest, parseOracleManifest, type OracleCase, type OracleCaseResult, type OracleExitCase, type OracleExitResult, type OracleReport, type OracleExitReport, type OracleTransactionResult } from "../oracle/types.js";
import { RpcClient } from "../sources/rpc.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const ENTRY_MARKET_FAILURES = new Set(["invalid_deployment", "quote_approval_failed", "buy_reverted", "zero_buy_output", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const ENTRY_MEASUREMENT_FAILURES = new Set(["unsupported_quote_funding", "setup_failed"]);
const EXIT_MARKET_FAILURES = new Set(["invalid_deployment", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const EXIT_MEASUREMENT_FAILURES = new Set(["unsupported_quote_asset", "setup_failed", "balance_layout_unsupported", "balance_seed_failed"]);

type ApprovalMode = "cold_quote_and_token" | "warm_quote_cold_token";
type ScenarioKind = "latency" | "small_notional";

interface Protocol {
  readonly generatedAt: number;
  readonly sha256: string;
  readonly sources: Readonly<Record<string, string>>;
  readonly expectedSignals: number;
  readonly maximumRoundTripLossBps: number;
  readonly latencyDelays: readonly number[];
  readonly promotionCriticalDelays: ReadonlySet<number>;
  readonly latencyNotionalUsdE8: string;
  readonly smallNotionalsUsdE8: readonly string[];
  readonly gasMultipliersBps: readonly number[];
  readonly approvalModes: readonly ApprovalMode[];
  readonly minimumResolved: number;
  readonly maximumMeasurementFailureRateBps: number;
  readonly minimumPositiveSegments: number;
  readonly maximumDrawdownBps: number;
}

export interface PrechainScenario {
  readonly id: string;
  readonly kind: ScenarioKind;
  readonly delayBlocks: number;
  readonly notionalUsdE8: string;
  readonly entryManifestFile: string;
  readonly entryReportFile: string;
  readonly eligibilityFile: string;
  readonly exitManifestFile: string;
  readonly exitReportFile: string;
}

export interface PrechainScenarioIndex {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly protocolPath: string;
  readonly protocolSha256: string;
  readonly scenarios: readonly PrechainScenario[];
}

interface EligibilityRow {
  readonly entryCaseId: string;
  readonly originalCaseId: string;
  readonly originalDecisionBlock: number;
  readonly eligibility: "eligible" | "causal_no_trade" | "measurement_failure";
  readonly reason: string;
  readonly exitCaseId: string | null;
}

interface ScenarioMetrics {
  readonly selectedSignals: number;
  readonly eligibleSignals: number;
  readonly resolvedSignals: number;
  readonly measurementFailures: number;
  readonly measurementFailureRateBps: number;
  readonly fixedNotionalCapitalReturnBps: number | null;
  readonly exactWethCapitalReturnBps: number | null;
  readonly medianReturnBps: number | null;
  readonly chronologicalSegmentReturnBps: readonly number[];
  readonly positiveChronologicalSegments: number;
  readonly leaveBestFiveOutReturnBps: number | null;
  readonly maximumPeakToTroughDrawdownBps: number | null;
}

interface MetricVariant {
  readonly gasMultiplierBps: number;
  readonly approvalMode: ApprovalMode;
  readonly metrics: ScenarioMetrics;
}

export interface PrechainExactEvaluation {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly protocolSha256: string;
  readonly postHocRobustnessOnly: true;
  readonly scenarios: readonly (PrechainScenario & { readonly variants: readonly MetricVariant[] })[];
  readonly gates: {
    readonly latency: readonly { readonly delayBlocks: number; readonly promotionCritical: boolean; readonly passes: boolean; readonly criteria: Readonly<Record<string, boolean>> }[];
    readonly smallNotional: readonly { readonly notionalUsdE8: string; readonly passes: boolean; readonly criteria: Readonly<Record<string, boolean>> }[];
  };
  readonly verdict: "offline_exact_pass" | "offline_exact_fail";
}

function bytes(path: string): Buffer { return readFileSync(resolve(path)); }
function hash(value: Buffer | string): string { return createHash("sha256").update(value).digest("hex"); }
function json(path: string): unknown { return JSON.parse(bytes(path).toString("utf8")) as unknown; }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Readonly<Record<string, unknown>>; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`); return value as number; }
function positiveIntegers(value: unknown, field: string): number[] { if (!Array.isArray(value)) throw new Error(`${field} must be an array`); const rows = value.map((row, index) => positiveInteger(row, `${field}[${index}]`)); if (new Set(rows).size !== rows.length) throw new Error(`${field} must be unique`); return rows; }
function positiveDecimals(value: unknown, field: string): string[] { if (!Array.isArray(value)) throw new Error(`${field} must be an array`); return value.map((row, index) => { if (typeof row !== "string" || !/^[1-9]\d*$/u.test(row)) throw new Error(`${field}[${index}] invalid`); return row; }); }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }
function stringValue(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }

export function loadPrechainProtocol(protocolPath: string): Protocol {
  const path = resolve(protocolPath); const raw = bytes(path); const root = record(JSON.parse(raw.toString("utf8")), "protocol");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.status !== "frozen_before_new_delayed_entry_small_notional_and_fault_injection_runs") throw new Error("Invalid prechain protocol identity");
  const sources = record(root.sources, "protocol.sources");
  for (const [key, value] of Object.entries(sources)) if (key.endsWith("Sha256")) digest(value, `protocol.sources.${key}`);
  for (const [key, value] of Object.entries(sources)) {
    if (!key.endsWith("Path")) continue;
    const hashKey = `${key.slice(0, -4)}Sha256`; const expected = digest(sources[hashKey], `protocol.sources.${hashKey}`); const sourcePath = resolve(stringValue(value, `protocol.sources.${key}`));
    if (!existsSync(sourcePath) || hash(bytes(sourcePath)) !== expected) throw new Error(`Prechain source drift: ${key}`);
  }
  const common = record(root.commonEvaluation, "protocol.commonEvaluation"); const latency = record(root.latencyStress, "protocol.latencyStress"); const small = record(root.smallNotionalGasStress, "protocol.smallNotionalGasStress");
  const approvalModes = positiveStrings(small.approvalModes, "approvalModes").map((row) => { if (row !== "cold_quote_and_token" && row !== "warm_quote_cold_token") throw new Error(`Invalid approval mode ${row}`); return row; });
  return {
    generatedAt: positiveInteger(root.generatedAt, "protocol.generatedAt"), sha256: hash(raw), sources: sources as Readonly<Record<string, string>>,
    expectedSignals: positiveInteger(common.expectedSignals, "common.expectedSignals"), maximumRoundTripLossBps: positiveInteger(common.maximumImmediateRoundTripLossBps, "common.maximumImmediateRoundTripLossBps"),
    latencyDelays: positiveIntegers(latency.entryDelayBlocks, "latency.entryDelayBlocks"), promotionCriticalDelays: new Set(positiveIntegers(latency.promotionCriticalDelayBlocks, "latency.promotionCriticalDelayBlocks")), latencyNotionalUsdE8: stringValue(latency.notionalUsdE8, "latency.notionalUsdE8"),
    smallNotionalsUsdE8: positiveDecimals(small.notionalUsdE8, "small.notionalUsdE8"), gasMultipliersBps: positiveIntegers(small.gasMultiplierBps, "small.gasMultiplierBps"), approvalModes,
    minimumResolved: positiveInteger(record(latency.gatesAtEveryPromotionCriticalDelay, "latency.gates").resolvedSignalsAtLeast, "latency.resolvedSignalsAtLeast"), maximumMeasurementFailureRateBps: positiveInteger(common.maximumMeasurementFailureRateBps, "common.maximumMeasurementFailureRateBps"), minimumPositiveSegments: positiveInteger(common.minimumPositiveChronologicalSegments, "common.minimumPositiveChronologicalSegments"), maximumDrawdownBps: positiveInteger(common.maximumPeakToTroughDrawdownBps, "common.maximumPeakToTroughDrawdownBps"),
  };
}

function positiveStrings(value: unknown, field: string): string[] { if (!Array.isArray(value) || value.length === 0 || value.some((row) => typeof row !== "string" || row.length === 0)) throw new Error(`${field} invalid`); return value as string[]; }

function scenario(id: string, kind: ScenarioKind, delayBlocks: number, notionalUsdE8: string): PrechainScenario {
  return { id, kind, delayBlocks, notionalUsdE8, entryManifestFile: `${id}-entries.json`, entryReportFile: `${id}-entry-results.json`, eligibilityFile: `${id}-eligibility.json`, exitManifestFile: `${id}-exits.json`, exitReportFile: `${id}-exit-results.json` };
}

export function buildPrechainScenarios(protocolPath: string, outputDirectory: string): PrechainScenarioIndex {
  const protocol = loadPrechainProtocol(protocolPath); const directory = resolve(outputDirectory); mkdirSync(directory, { recursive: true });
  const manifestPath = stringValue(protocol.sources.heldoutEntryManifestPath, "sources.heldoutEntryManifestPath"); const attributionPath = stringValue(protocol.sources.heldoutAttributionPath, "sources.heldoutAttributionPath");
  const manifest = parseOracleManifest(json(manifestPath)); const attribution = record(record(json(attributionPath), "attribution").cases, "attribution.cases"); const byId = new Map(manifest.cases.map((row) => [row.caseId, row]));
  const signals = Object.entries(attribution).flatMap(([caseId, value]) => { const row = record(value, `attribution.${caseId}`); return row.role === "signal" ? [{ original: byId.get(caseId), caseId, decisionBlock: positiveInteger(row.decisionBlock, `${caseId}.decisionBlock`) }] : []; });
  if (signals.length !== protocol.expectedSignals || signals.some((row) => row.original === undefined)) throw new Error("Prechain signal identity mismatch");
  signals.sort((left, right) => left.decisionBlock - right.decisionBlock || left.caseId.localeCompare(right.caseId));
  const scenarios = [
    ...protocol.latencyDelays.map((delay) => scenario(`latency-d${delay}-usd25`, "latency", delay, protocol.latencyNotionalUsdE8)),
    ...protocol.smallNotionalsUsdE8.map((notional) => scenario(`size-usd-e8-${notional}`, "small_notional", 0, notional)),
  ];
  for (const item of scenarios) {
    const cases = signals.map(({ original, caseId, decisionBlock }): OracleCase => {
      const base = original!; const amount = BigInt(base.amountInRaw) * BigInt(item.notionalUsdE8) / BigInt(protocol.latencyNotionalUsdE8);
      if (amount <= 0n) throw new Error(`Scaled amount is zero for ${caseId}`);
      return { ...base, caseId: `prechain-${item.id}-${caseId}`, blockNumber: decisionBlock + item.delayBlocks, amountInRaw: amount.toString(), selection: { ...base.selection, notionalUsdE8: item.notionalUsdE8, originalCaseId: caseId, originalDecisionBlock: decisionBlock, prechainScenarioId: item.id } };
    });
    writeJsonAtomic(resolve(directory, item.entryManifestFile), { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: protocol.generatedAt, cases });
  }
  const index: PrechainScenarioIndex = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: protocol.generatedAt, protocolPath: resolve(protocolPath), protocolSha256: protocol.sha256, scenarios };
  writeJsonAtomic(resolve(directory, "scenario-index.json"), index); return index;
}

function readIndex(path: string, protocol: Protocol): PrechainScenarioIndex { const root = json(path) as PrechainScenarioIndex; if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.protocolSha256 !== protocol.sha256 || !Array.isArray(root.scenarios)) throw new Error("Invalid prechain scenario index"); return root; }
function selectionIdentity(entry: OracleCase): { originalCaseId: string; originalDecisionBlock: number } { const id = entry.selection?.originalCaseId; const block = entry.selection?.originalDecisionBlock; if (typeof id !== "string" || !Number.isSafeInteger(block) || (block ?? 0) <= 0) throw new Error(`Missing prechain identity for ${entry.caseId}`); return { originalCaseId: id, originalDecisionBlock: block as number }; }

export function buildPrechainExitManifests(protocolPath: string, outputDirectory: string): void {
  const protocol = loadPrechainProtocol(protocolPath); const directory = resolve(outputDirectory); const index = readIndex(resolve(directory, "scenario-index.json"), protocol);
  for (const item of index.scenarios) {
    const manifest = parseOracleManifest(json(resolve(directory, item.entryManifestFile))); const report = json(resolve(directory, item.entryReportFile)) as OracleReport; const results = new Map(report.results.map((row) => [row.input.caseId, row])); if (results.size !== manifest.cases.length) throw new Error(`Incomplete entry report ${item.id}`);
    const eligibility: EligibilityRow[] = []; const exits: OracleExitCase[] = [];
    for (const entry of manifest.cases) {
      const result = results.get(entry.caseId); if (result === undefined) throw new Error(`Missing entry result ${entry.caseId}`); const identity = selectionIdentity(entry); let disposition: EligibilityRow["eligibility"]; let reason: string;
      if (ENTRY_MEASUREMENT_FAILURES.has(result.status)) { disposition = "measurement_failure"; reason = result.status; }
      else if (ENTRY_MARKET_FAILURES.has(result.status) || result.status !== "complete" || result.roundTripLossBps === null || result.roundTripLossBps > protocol.maximumRoundTripLossBps) { disposition = "causal_no_trade"; reason = result.status === "complete" ? "roundtrip_loss_above_limit" : result.status; }
      else { disposition = "eligible"; reason = "complete_roundtrip_within_limit"; }
      const exitCaseId = disposition === "eligible" ? `${entry.caseId}-exit-original-b150` : null;
      if (exitCaseId !== null) exits.push({ caseId: exitCaseId, ammVersion: entry.ammVersion, entryBlockNumber: entry.blockNumber, exitBlockNumber: identity.originalDecisionBlock + 150, poolAddress: entry.poolAddress, tokenAddress: entry.tokenAddress, quoteAddress: entry.quoteAddress, tokenAmountRaw: result.tokenReceivedRaw!, ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }), horizonKey: "original-b150" });
      eligibility.push({ entryCaseId: entry.caseId, ...identity, eligibility: disposition, reason, exitCaseId });
    }
    writeJsonAtomic(resolve(directory, item.eligibilityFile), { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: protocol.generatedAt, scenarioId: item.id, cases: eligibility });
    writeJsonAtomic(resolve(directory, item.exitManifestFile), parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: protocol.generatedAt, cases: exits }, { allowEmpty: true }));
  }
}

export async function indexPrechainBlockFees(protocolPath: string, outputDirectory: string): Promise<BlockFeeIndex> {
  const protocol = loadPrechainProtocol(protocolPath); const directory = resolve(outputDirectory); const index = readIndex(resolve(directory, "scenario-index.json"), protocol); const blocks: number[] = [];
  for (const item of index.scenarios) { blocks.push(...parseOracleManifest(json(resolve(directory, item.entryManifestFile))).cases.map((row) => row.blockNumber)); blocks.push(...parseOracleExitManifest(json(resolve(directory, item.exitManifestFile)), { allowEmpty: true }).cases.map((row) => row.exitBlockNumber)); }
  const config = loadConfig(); const rpc = new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl); const samples = await fetchBlockFees({ rpc, blockNumbers: blocks, batchSize: 25, delayMs: 250 });
  const report: BlockFeeIndex = { schemaVersion: 1, generatedAt: protocol.generatedAt, methodology: "Exact historical base fees for frozen prechain entry and original-b150 exit blocks", blocks: samples }; writeJsonAtomic(resolve(directory, "block-fees.json"), report); return report;
}

function gasUsed(rows: readonly OracleTransactionResult[], stages: ReadonlySet<string>): bigint { return rows.reduce((sum, row) => sum + (row.submitted && row.gasUsed !== null && stages.has(row.stage) ? BigInt(row.gasUsed) : 0n), 0n); }
function signedBps(numerator: bigint, denominator: bigint): number { return Number(numerator * 10_000n / denominator); }
function mean(values: readonly number[]): number { return Math.trunc(values.reduce((sum, value) => sum + value, 0) / values.length); }
function median(values: readonly number[]): number { const sorted = [...values].sort((a, b) => a - b); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2); }
function evaluateMetrics(item: PrechainScenario, directory: string, fees: ReadonlyMap<number, bigint>, gasMultiplierBps: number, approvalMode: ApprovalMode, expectedSignals: number): ScenarioMetrics {
  const manifest = parseOracleManifest(json(resolve(directory, item.entryManifestFile))); const entryReport = json(resolve(directory, item.entryReportFile)) as OracleReport; const eligibilityRoot = record(json(resolve(directory, item.eligibilityFile)), "eligibility"); const eligibility = eligibilityRoot.cases as EligibilityRow[]; const exitManifest = parseOracleExitManifest(json(resolve(directory, item.exitManifestFile)), { allowEmpty: true }); const exitReport = json(resolve(directory, item.exitReportFile)) as OracleExitReport;
  const entries = new Map(entryReport.results.map((row) => [row.input.caseId, row])); const exits = new Map(exitReport.results.map((row) => [row.input.caseId, row])); const exitCases = new Map(exitManifest.cases.map((row) => [row.caseId, row])); const entryCases = new Map(manifest.cases.map((row) => [row.caseId, row])); const outcomes: Array<{ block: number; capital: bigint; pnl: bigint; returnBps: number }> = []; let measurementFailures = 0; let eligibleSignals = 0;
  for (const row of eligibility) {
    if (row.eligibility === "measurement_failure") { measurementFailures += 1; continue; } if (row.eligibility !== "eligible") continue; eligibleSignals += 1;
    const entry = entryCases.get(row.entryCaseId)!; const entryResult = entries.get(row.entryCaseId)!; const exitCase = exitCases.get(row.exitCaseId!); const exitResult = exits.get(row.exitCaseId!); if (exitCase === undefined || exitResult === undefined) throw new Error(`Missing exit result ${row.exitCaseId}`);
    let proceeds: bigint; if (exitResult.status === "complete" && exitResult.wethRecoveredRaw !== null) proceeds = BigInt(exitResult.wethRecoveredRaw); else if (EXIT_MARKET_FAILURES.has(exitResult.status)) proceeds = 0n; else if (EXIT_MEASUREMENT_FAILURES.has(exitResult.status)) { measurementFailures += 1; continue; } else throw new Error(`Unclassified exit ${exitResult.status}`);
    const capital = BigInt(entry.amountInRaw); const spent = BigInt(entryResult.quoteSpentRaw!); const entryStages = approvalMode === "cold_quote_and_token" ? new Set(["approve_quote", "buy"]) : new Set(["buy"]); const entryGas = gasUsed(entryResult.transactions, entryStages); const exitGas = gasUsed(exitResult.transactions, new Set(["approve_token", "sell"])); const multiplier = BigInt(gasMultiplierBps); const gas = (entryGas * fees.get(entry.blockNumber)! + exitGas * fees.get(exitCase.exitBlockNumber)!) * multiplier / 10_000n; const pnl = capital - spent + proceeds - gas - capital;
    outcomes.push({ block: row.originalDecisionBlock, capital, pnl, returnBps: signedBps(pnl, capital) });
  }
  outcomes.sort((a, b) => a.block - b.block); const returns = outcomes.map((row) => row.returnBps); const segments = returns.length === 0 ? [] : [0, 1, 2].map((part) => mean(returns.slice(Math.floor(part * returns.length / 3), Math.floor((part + 1) * returns.length / 3)))); const totalCapital = outcomes.reduce((sum, row) => sum + row.capital, 0n); const totalPnl = outcomes.reduce((sum, row) => sum + row.pnl, 0n); let equity = 200_000; let peak = equity; let drawdown = 0; for (const value of returns) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, Math.trunc((peak - equity) * 10_000 / peak)); }
  return { selectedSignals: expectedSignals, eligibleSignals, resolvedSignals: outcomes.length, measurementFailures, measurementFailureRateBps: Math.trunc(measurementFailures * 10_000 / expectedSignals), fixedNotionalCapitalReturnBps: returns.length === 0 ? null : mean(returns), exactWethCapitalReturnBps: totalCapital === 0n ? null : signedBps(totalPnl, totalCapital), medianReturnBps: returns.length === 0 ? null : median(returns), chronologicalSegmentReturnBps: segments, positiveChronologicalSegments: segments.filter((row) => row > 0).length, leaveBestFiveOutReturnBps: returns.length <= 5 ? null : mean([...returns].sort((a, b) => b - a).slice(5)), maximumPeakToTroughDrawdownBps: returns.length === 0 ? null : drawdown };
}

export function evaluatePrechainExact(protocolPath: string, outputDirectory: string): PrechainExactEvaluation {
  const protocol = loadPrechainProtocol(protocolPath); const directory = resolve(outputDirectory); const index = readIndex(resolve(directory, "scenario-index.json"), protocol); const feeIndex = json(resolve(directory, "block-fees.json")) as BlockFeeIndex; const fees = new Map(feeIndex.blocks.map((row) => [row.blockNumber, BigInt(row.baseFeePerGasWei)]));
  const scenarios = index.scenarios.map((item) => { const variants = (item.kind === "latency" ? [{ gasMultiplierBps: 20_000, approvalMode: "cold_quote_and_token" as const }] : protocol.gasMultipliersBps.flatMap((gasMultiplierBps) => protocol.approvalModes.map((approvalMode) => ({ gasMultiplierBps, approvalMode })))).map((variant) => ({ ...variant, metrics: evaluateMetrics(item, directory, fees, variant.gasMultiplierBps, variant.approvalMode, protocol.expectedSignals) })); return { ...item, variants }; });
  const latency = scenarios.filter((row) => row.kind === "latency").map((row) => { const metrics = row.variants[0]!.metrics; const criteria: Record<string, boolean> = { resolvedSignals: metrics.resolvedSignals >= protocol.minimumResolved, measurementFailureRate: metrics.measurementFailureRateBps <= protocol.maximumMeasurementFailureRateBps, fixedNotionalReturn: (metrics.fixedNotionalCapitalReturnBps ?? -1) > 0, exactWethReturn: (metrics.exactWethCapitalReturnBps ?? -1) > 0, chronologicalSegments: metrics.positiveChronologicalSegments >= protocol.minimumPositiveSegments, drawdown: (metrics.maximumPeakToTroughDrawdownBps ?? Number.MAX_SAFE_INTEGER) <= protocol.maximumDrawdownBps, ...(row.delayBlocks === 10 ? { leaveBestFive: (metrics.leaveBestFiveOutReturnBps ?? -1) > 0 } : {}) }; const critical = protocol.promotionCriticalDelays.has(row.delayBlocks); return { delayBlocks: row.delayBlocks, promotionCritical: critical, passes: !critical || Object.values(criteria).every(Boolean), criteria }; });
  const smallNotional = scenarios.filter((row) => row.kind === "small_notional").map((row) => { const twoX = row.variants.find((v) => v.gasMultiplierBps === 20_000 && v.approvalMode === "cold_quote_and_token")!.metrics; const fiveX = row.variants.find((v) => v.gasMultiplierBps === 50_000 && v.approvalMode === "cold_quote_and_token")!.metrics; const criteria: Record<string, boolean> = { resolvedSignals: twoX.resolvedSignals >= protocol.minimumResolved, measurementFailureRate: twoX.measurementFailureRateBps <= protocol.maximumMeasurementFailureRateBps, twoXFixedNotionalReturn: (twoX.fixedNotionalCapitalReturnBps ?? -1) > 0, twoXExactWethReturn: (twoX.exactWethCapitalReturnBps ?? -1) > 0, ...(row.notionalUsdE8 === "500000000" ? { fiveXFixedNotionalReturn: (fiveX.fixedNotionalCapitalReturnBps ?? -1) > 0, fiveXExactWethReturn: (fiveX.exactWethCapitalReturnBps ?? -1) > 0 } : {}) }; return { notionalUsdE8: row.notionalUsdE8, passes: Object.values(criteria).every(Boolean), criteria }; });
  const verdict = latency.every((row) => row.passes) && smallNotional.every((row) => row.passes) ? "offline_exact_pass" : "offline_exact_fail"; const report: PrechainExactEvaluation = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: protocol.generatedAt, protocolSha256: protocol.sha256, postHocRobustnessOnly: true, scenarios, gates: { latency, smallNotional }, verdict }; writeJsonAtomic(resolve(directory, "exact-evaluation.json"), report); return report;
}

async function main(): Promise<void> {
  const [command = "build", protocolPath = "config/directional-prechain-offline-validation-v1.json", outputDirectory = "data/research/directional-prechain-v1"] = process.argv.slice(2);
  if (command === "build") { const result = buildPrechainScenarios(protocolPath, outputDirectory); console.log(JSON.stringify({ scenarios: result.scenarios.length, outputDirectory: resolve(outputDirectory) }, null, 2)); return; }
  if (command === "build-exits") { buildPrechainExitManifests(protocolPath, outputDirectory); console.log(JSON.stringify({ outputDirectory: resolve(outputDirectory), exitsBuilt: true }, null, 2)); return; }
  if (command === "index-fees") { const result = await indexPrechainBlockFees(protocolPath, outputDirectory); console.log(JSON.stringify({ blocks: result.blocks.length }, null, 2)); return; }
  if (command === "evaluate") { const result = evaluatePrechainExact(protocolPath, outputDirectory); console.log(JSON.stringify({ verdict: result.verdict, gates: result.gates }, null, 2)); return; }
  throw new Error(`Unknown directional-prechain-exact command: ${command}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
