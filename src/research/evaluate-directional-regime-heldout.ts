import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import { ORACLE_EXIT_STATUSES, ORACLE_STATUSES, parseOracleExitManifest, parseOracleManifest, type OracleCase, type OracleCaseResult, type OracleExitCase, type OracleExitResult, type OracleTransactionResult } from "../oracle/types.js";
import type { BlockFeeIndex } from "../oracle/index-block-fees.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const GAS_MULTIPLIER_BPS = 20_000;
const ENTRY_GAS = new Set(["approve_quote", "buy"]);
const EXIT_GAS = new Set(["approve_token", "sell"]);
const MARKET_EXIT_FAILURES = new Set(["invalid_deployment", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const MEASUREMENT_EXIT_FAILURES = new Set(["unsupported_quote_asset", "setup_failed", "balance_layout_unsupported", "balance_seed_failed"]);
type Role = "signal" | "same_epoch_rank_two_control";
interface Snapshot { readonly path: string; readonly value: unknown; readonly sha256: string; readonly identity: string }
interface Attribution { readonly pairId: string; readonly role: Role; readonly decisionBlock: number }
interface Eligibility { readonly pairId: string; readonly role: Role; readonly eligibility: "eligible" | "causal_no_trade" | "measurement_failure"; readonly exitCaseId: string | null }
interface Policy { readonly selectedMinimum: number; readonly minimumResolved: number; readonly maximumMeasurementFailureRateBps: number; readonly bootstrapIterations: number; readonly bootstrapSeed: string; readonly minimumProbabilityPositiveBps: number; readonly segments: number; readonly minimumPositiveSegments: number; readonly bankrollNotionals: number; readonly maximumDrawdownBps: number }
interface Freeze { readonly generatedAt: number; readonly evaluatorSourcePath: string; readonly evaluatorSourceSha256: string; readonly hashes: Readonly<Record<string, string>>; readonly expectedPairs: number; readonly expectedEligibleSignals: number; readonly expectedEligibleControls: number }
interface Outcome { readonly caseId: string; readonly pairId: string; readonly role: Role; readonly decisionBlock: number; readonly status: "resolved" | "measurement_failure"; readonly capitalRaw: string; readonly netPnlRaw: string | null; readonly netReturnBps: number | null }
interface ResolvedOutcome extends Outcome { readonly status: "resolved"; readonly netPnlRaw: string; readonly netReturnBps: number }

export interface HeldoutReturnSummary {
  readonly cases: number; readonly fixedNotionalCapitalReturnBps: number; readonly exactWethCapitalReturnBps: number;
  readonly medianReturnBps: number; readonly minimumReturnBps: number; readonly maximumReturnBps: number;
  readonly positiveCases: number; readonly negativeCases: number; readonly zeroCases: number;
  readonly bootstrap95FixedNotionalReturnBps: readonly [number, number]; readonly bootstrapProbabilityPositiveBps: number;
  readonly chronologicalSegmentReturnBps: readonly number[]; readonly positiveChronologicalSegments: number;
  readonly maximumConsecutiveLosingTrades: number; readonly leaveBestOneOutReturnBps: number | null;
  readonly leaveBestFiveOutReturnBps: number | null; readonly leaveBestTopDecileOutReturnBps: number | null;
  readonly topDecileRemovalCount: number; readonly largestWinnerShareOfPositivePnlBps: number | null;
  readonly bankroll: { readonly startingNotionalUnits: number; readonly endingNotionalUnitsBps: number; readonly maximumPeakToTroughDrawdownBps: number };
}
export interface DirectionalHeldoutEvaluation {
  readonly schemaVersion: 1; readonly chainId: typeof CHAIN_ID; readonly generatedAt: number; readonly heldOut: true;
  readonly aggregateOnlyNoPerCaseReturns: true; readonly productionProfitabilityProven: false;
  readonly sources: Readonly<Record<string, string>>;
  readonly missingness: { readonly selectedPairs: number; readonly eligibleSignals: number; readonly resolvedSignals: number; readonly signalMeasurementFailures: number; readonly signalMeasurementFailureRateBps: number; readonly eligibleControls: number; readonly resolvedPairedControls: number };
  readonly signal: HeldoutReturnSummary;
  readonly pairedControl: { readonly pairs: number; readonly meanSignalMinusControlBps: number | null; readonly medianSignalMinusControlBps: number | null; readonly bootstrap95MeanDeltaBps: readonly [number, number] | null };
  readonly promotionCriteria: Readonly<Record<string, boolean>>;
  readonly verdict: "heldout_pass_to_prospective_paper" | "heldout_fail_retire_rule" | "heldout_insufficient_sample";
}
export interface EvaluateHeldoutInput { readonly entryManifestPath: string; readonly entryResultPath: string; readonly attributionPath: string; readonly eligibilityPath: string; readonly exitManifestPath: string; readonly exitResultPath: string; readonly blockFeeIndexPath: string; readonly heldoutPolicyPath: string; readonly exactPolicyPath: string; readonly implementationFreezePath: string; readonly outputPath: string }

export function evaluateDirectionalRegimeHeldout(input: EvaluateHeldoutInput): DirectionalHeldoutEvaluation {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<EvaluateHeldoutInput>;
  const sourcePaths = Object.entries(paths).filter(([key]) => key !== "outputPath").map(([, path]) => path); assertDistinct(sourcePaths, paths.outputPath);
  const snapshots = Object.fromEntries(sourcePaths.map((path) => [path, snapshot(path)])) as Readonly<Record<string, Snapshot>>;
  const policy = parsePolicy(snapshots[paths.heldoutPolicyPath]!.value, snapshots[paths.exactPolicyPath]!.value); const freeze = parseFreeze(snapshots[paths.implementationFreezePath]!.value); validateBindings(paths, snapshots, freeze);
  const entryManifest = parseOracleManifest(snapshots[paths.entryManifestPath]!.value); const exitManifest = parseOracleExitManifest(snapshots[paths.exitManifestPath]!.value);
  const entries = loadOracleCheckpoint<OracleCase, OracleCaseResult>({ path: paths.entryResultPath, cases: entryManifest.cases, sourceManifestSha256: manifestCasesSha256(entryManifest.cases) });
  const exits = loadOracleCheckpoint<OracleExitCase, OracleExitResult>({ path: paths.exitResultPath, cases: exitManifest.cases, sourceManifestSha256: manifestCasesSha256(exitManifest.cases) });
  if (entries.size !== entryManifest.cases.length || exits.size !== exitManifest.cases.length) throw new Error("Held-out exact result set is incomplete");
  const attribution = parseAttribution(snapshots[paths.attributionPath]!.value, entryManifest.cases); const eligibility = parseEligibility(snapshots[paths.eligibilityPath]!.value, entryManifest.cases, freeze); const fees = parseFees(snapshots[paths.blockFeeIndexPath]!.value);
  const entryById = new Map(entryManifest.cases.map((row) => [row.caseId, row])); const exitById = new Map(exitManifest.cases.map((row) => [row.caseId, row])); const outcomes: Outcome[] = [];
  for (const [caseId, eligible] of eligibility) {
    if (eligible.eligibility !== "eligible") continue;
    const entry = entryById.get(caseId)!; const entryResult = entries.get(caseId)!; const exit = exitById.get(eligible.exitCaseId!); const exitResult = exit === undefined ? undefined : exits.get(exit.caseId);
    if (exit === undefined || exitResult === undefined) throw new Error(`Eligible held-out case has no exit ${caseId}`);
    outcomes.push(buildOutcome(entry, entryResult, exit, exitResult, attribution.get(caseId)!, fees));
  }
  outcomes.sort((left, right) => left.decisionBlock - right.decisionBlock || left.role.localeCompare(right.role));
  const eligibleSignals = outcomes.filter((row) => row.role === "signal"); const signals = eligibleSignals.filter(isResolved).sort(outcomeOrder); const controls = outcomes.filter((row) => row.role === "same_epoch_rank_two_control" && isResolved(row)) as ResolvedOutcome[];
  if (signals.length === 0) throw new Error("Held-out evaluation has no resolved signals");
  const summary = summarize(signals, policy); const controlsByPair = new Map(controls.map((row) => [row.pairId, row])); const deltas = signals.flatMap((row) => { const control = controlsByPair.get(row.pairId); return control === undefined ? [] : [row.netReturnBps - control.netReturnBps]; });
  const paired = summarizePaired(deltas, policy); const measurementFailures = eligibleSignals.length - signals.length; const failureRate = Math.trunc(measurementFailures * 10_000 / Math.max(1, eligibleSignals.length));
  const criteria: Record<string, boolean> = {
    minimumSelectedPairs: freeze.expectedPairs >= policy.selectedMinimum,
    minimumResolvedSignals: signals.length >= policy.minimumResolved,
    measurementFailureRateWithinLimit: failureRate <= policy.maximumMeasurementFailureRateBps,
    fixedNotionalCapitalReturnPositive: summary.fixedNotionalCapitalReturnBps > 0,
    exactWethCapitalReturnPositive: summary.exactWethCapitalReturnBps > 0,
    bootstrapProbabilityPositive: summary.bootstrapProbabilityPositiveBps >= policy.minimumProbabilityPositiveBps,
    chronologicalRecurrence: summary.positiveChronologicalSegments >= policy.minimumPositiveSegments,
    maximumDrawdownWithinLimit: summary.bankroll.maximumPeakToTroughDrawdownBps <= policy.maximumDrawdownBps,
    endingBankrollAboveInitial: summary.bankroll.endingNotionalUnitsBps > policy.bankrollNotionals * 10_000,
  };
  const insufficient = !criteria.minimumSelectedPairs || !criteria.minimumResolvedSignals;
  const report: DirectionalHeldoutEvaluation = {
    schemaVersion: 1, chainId: CHAIN_ID, generatedAt: freeze.generatedAt, heldOut: true, aggregateOnlyNoPerCaseReturns: true, productionProfitabilityProven: false,
    sources: Object.fromEntries(Object.entries(paths).filter(([key]) => key !== "outputPath").map(([key, path]) => [`${key}Sha256`, snapshots[path]!.sha256]).concat([["evaluatorSourceSha256", freeze.evaluatorSourceSha256]])),
    missingness: { selectedPairs: freeze.expectedPairs, eligibleSignals: eligibleSignals.length, resolvedSignals: signals.length, signalMeasurementFailures: measurementFailures, signalMeasurementFailureRateBps: failureRate, eligibleControls: outcomes.filter((row) => row.role === "same_epoch_rank_two_control").length, resolvedPairedControls: deltas.length },
    signal: summary, pairedControl: paired, promotionCriteria: criteria,
    verdict: insufficient ? "heldout_insufficient_sample" : Object.values(criteria).every(Boolean) ? "heldout_pass_to_prospective_paper" : "heldout_fail_retire_rule",
  };
  for (const row of Object.values(snapshots)) assertStable(row); writeJsonAtomic(paths.outputPath, report); return report;
}

function buildOutcome(entry: OracleCase, entryResult: OracleCaseResult, exit: OracleExitCase, exitResult: OracleExitResult, attribution: Attribution, fees: ReadonlyMap<number, bigint>): Outcome {
  if (!ORACLE_STATUSES.includes(entryResult.status) || entryResult.status !== "complete" || entryResult.quoteSpentRaw === null || entryResult.roundTripLossBps === null || entryResult.roundTripLossBps > 300) throw new Error(`Eligible held-out entry inconsistent ${entry.caseId}`);
  if (!ORACLE_EXIT_STATUSES.includes(exitResult.status)) throw new Error(`Invalid held-out exit status ${exit.caseId}`);
  const capital = BigInt(entry.amountInRaw); const spent = BigInt(entryResult.quoteSpentRaw); if (spent > capital) throw new Error(`Held-out entry overspent ${entry.caseId}`); const unspent = capital - spent;
  const entryGas = gasUsed(entryResult.transactions, ENTRY_GAS); const exitGas = gasUsed(exitResult.transactions, EXIT_GAS); const entryCost = entryGas * adjustedGas(requiredFee(fees, entry.blockNumber)); const exitCost = exitGas * adjustedGas(requiredFee(fees, exit.exitBlockNumber));
  let status: Outcome["status"] = "resolved"; let proceeds: bigint | null;
  if (exitResult.status === "complete") { if (exitResult.wethRecoveredRaw === null || BigInt(exitResult.wethRecoveredRaw) <= 0n) throw new Error(`Complete held-out exit has no proceeds ${exit.caseId}`); proceeds = BigInt(exitResult.wethRecoveredRaw); }
  else if (MARKET_EXIT_FAILURES.has(exitResult.status)) proceeds = 0n;
  else if (MEASUREMENT_EXIT_FAILURES.has(exitResult.status)) { status = "measurement_failure"; proceeds = null; }
  else throw new Error(`Unclassified held-out exit ${exitResult.status}`);
  const pnl = proceeds === null ? null : unspent + proceeds - entryCost - exitCost - capital;
  return { caseId: entry.caseId, pairId: attribution.pairId, role: attribution.role, decisionBlock: attribution.decisionBlock, status, capitalRaw: capital.toString(), netPnlRaw: pnl?.toString() ?? null, netReturnBps: pnl === null ? null : signedBps(pnl, capital) };
}

function summarize(rows: readonly ResolvedOutcome[], policy: Policy): HeldoutReturnSummary {
  const returns = rows.map((row) => row.netReturnBps); const capital = rows.reduce((sum, row) => sum + BigInt(row.capitalRaw), 0n); const pnl = rows.reduce((sum, row) => sum + BigInt(row.netPnlRaw), 0n); const boot = bootstrap(returns, policy.bootstrapSeed, policy.bootstrapIterations); const segments = chronologicalSegments(returns, policy.segments); const topDecile = Math.max(1, Math.ceil(rows.length / 10)); const positive = returns.filter((value) => value > 0); const totalPositive = positive.reduce((sum, value) => sum + value, 0); const largest = positive.length === 0 ? null : Math.max(...positive);
  return { cases: rows.length, fixedNotionalCapitalReturnBps: mean(returns), exactWethCapitalReturnBps: signedBps(pnl, capital), medianReturnBps: median(returns), minimumReturnBps: Math.min(...returns), maximumReturnBps: Math.max(...returns), positiveCases: positive.length, negativeCases: returns.filter((value) => value < 0).length, zeroCases: returns.filter((value) => value === 0).length, bootstrap95FixedNotionalReturnBps: boot.interval, bootstrapProbabilityPositiveBps: boot.probabilityPositiveBps, chronologicalSegmentReturnBps: segments, positiveChronologicalSegments: segments.filter((value) => value > 0).length, maximumConsecutiveLosingTrades: maximumLosingStreak(returns), leaveBestOneOutReturnBps: leaveBestOut(returns, 1), leaveBestFiveOutReturnBps: leaveBestOut(returns, 5), leaveBestTopDecileOutReturnBps: leaveBestOut(returns, topDecile), topDecileRemovalCount: topDecile, largestWinnerShareOfPositivePnlBps: largest === null ? null : Math.trunc(largest * 10_000 / totalPositive), bankroll: bankroll(returns, policy.bankrollNotionals) };
}
function summarizePaired(deltas: readonly number[], policy: Policy): DirectionalHeldoutEvaluation["pairedControl"] { if (deltas.length === 0) return { pairs: 0, meanSignalMinusControlBps: null, medianSignalMinusControlBps: null, bootstrap95MeanDeltaBps: null }; return { pairs: deltas.length, meanSignalMinusControlBps: mean(deltas), medianSignalMinusControlBps: median(deltas), bootstrap95MeanDeltaBps: bootstrap(deltas, `${policy.bootstrapSeed}:paired`, policy.bootstrapIterations).interval }; }
function bootstrap(values: readonly number[], seed: string, iterations: number): { readonly interval: readonly [number, number]; readonly probabilityPositiveBps: number } { const random = xorshift32(fnv1a(seed)); const samples: number[] = []; let positive = 0; for (let iteration = 0; iteration < iterations; iteration += 1) { let total = 0; for (let index = 0; index < values.length; index += 1) total += values[Math.floor(random() * values.length)]!; const value = Math.trunc(total / values.length); samples.push(value); if (value > 0) positive += 1; } samples.sort((left, right) => left - right); return { interval: [samples[Math.floor(samples.length * 0.025)]!, samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.975) - 1)]!], probabilityPositiveBps: Math.trunc(positive * 10_000 / iterations) }; }
function chronologicalSegments(values: readonly number[], count: number): number[] { return Array.from({ length: count }, (_, index) => { const slice = values.slice(Math.floor(index * values.length / count), Math.floor((index + 1) * values.length / count)); if (slice.length === 0) throw new Error("Held-out chronological segment empty"); return mean(slice); }); }
function bankroll(values: readonly number[], notionals: number): HeldoutReturnSummary["bankroll"] { const start = notionals * 10_000; let equity = start; let peak = start; let drawdown = 0; for (const value of values) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, Math.trunc((peak - equity) * 10_000 / peak)); } return { startingNotionalUnits: notionals, endingNotionalUnitsBps: equity, maximumPeakToTroughDrawdownBps: drawdown }; }
function maximumLosingStreak(values: readonly number[]): number { let current = 0; let maximum = 0; for (const value of values) { current = value < 0 ? current + 1 : 0; maximum = Math.max(maximum, current); } return maximum; }
function leaveBestOut(values: readonly number[], count: number): number | null { if (values.length <= count) return null; return mean([...values].sort((left, right) => right - left).slice(count)); }

function parsePolicy(heldoutValue: unknown, exactValue: unknown): Policy {
  const root = record(heldoutValue, "heldout policy"); literal(root.status, "frozen_before_any_heldout_feature_feasibility_or_outcome_read", "heldout policy.status"); const selection = record(root.selection, "heldout policy.selection"); const evaluation = record(root.evaluation, "heldout policy.evaluation"); const exact = record(exactValue, "exact policy"); literal(exact.status, "frozen_after_feature_only_selection_before_heldout_pricing_or_exact_replay", "exact policy.status"); const costs = record(exact.costs, "exact policy.costs"); literal(costs.historicalBaseFeeMultiplierBps, GAS_MULTIPLIER_BPS, "exact policy.costs.historicalBaseFeeMultiplierBps"); literal(evaluation.aggregateOnlyNoPerCaseReturns, true, "heldout policy.evaluation.aggregateOnlyNoPerCaseReturns");
  return { selectedMinimum: positiveInteger(selection.minimumSignalsForValidHeldOutTest, "selection.minimumSignals"), minimumResolved: positiveInteger(evaluation.minimumResolvedSignals, "evaluation.minimumResolvedSignals"), maximumMeasurementFailureRateBps: bps(evaluation.maximumMeasurementFailureRateBps, "evaluation.maximumMeasurementFailureRateBps"), bootstrapIterations: positiveInteger(evaluation.bootstrapIterations, "evaluation.bootstrapIterations"), bootstrapSeed: nonEmptyString(evaluation.bootstrapSeed, "evaluation.bootstrapSeed"), minimumProbabilityPositiveBps: bps(evaluation.minimumBootstrapProbabilityPositiveBps, "evaluation.minimumBootstrapProbabilityPositiveBps"), segments: positiveInteger(evaluation.chronologicalSegments, "evaluation.chronologicalSegments"), minimumPositiveSegments: positiveInteger(evaluation.minimumPositiveChronologicalSegments, "evaluation.minimumPositiveChronologicalSegments"), bankrollNotionals: positiveInteger(evaluation.bankrollNotionals, "evaluation.bankrollNotionals"), maximumDrawdownBps: bps(evaluation.maximumPeakToTroughDrawdownBps, "evaluation.maximumDrawdownBps") };
}
function parseFreeze(value: unknown): Freeze { const root = record(value, "freeze"); literal(root.chainId, CHAIN_ID, "freeze.chainId"); literal(root.status, "frozen_after_complete_heldout_exits_before_return_evaluation", "freeze.status"); const hashes = record(root.hashes, "freeze.hashes"); return { generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"), evaluatorSourcePath: nonEmptyString(root.evaluatorSourcePath, "freeze.evaluatorSourcePath"), evaluatorSourceSha256: digest(root.evaluatorSourceSha256, "freeze.evaluatorSourceSha256"), hashes: Object.fromEntries(Object.entries(hashes).map(([key, candidate]) => [key, digest(candidate, `freeze.hashes.${key}`)])), expectedPairs: positiveInteger(root.expectedPairs, "freeze.expectedPairs"), expectedEligibleSignals: positiveInteger(root.expectedEligibleSignals, "freeze.expectedEligibleSignals"), expectedEligibleControls: positiveInteger(root.expectedEligibleControls, "freeze.expectedEligibleControls") }; }
function validateBindings(paths: Required<EvaluateHeldoutInput>, snapshots: Readonly<Record<string, Snapshot>>, freeze: Freeze): void { const bindings: Array<[string, string]> = [[paths.entryManifestPath, "entryManifestSha256"], [paths.entryResultPath, "entryResultSha256"], [paths.attributionPath, "attributionSha256"], [paths.eligibilityPath, "eligibilitySha256"], [paths.exitManifestPath, "exitManifestSha256"], [paths.exitResultPath, "exitResultSha256"], [paths.blockFeeIndexPath, "blockFeeIndexSha256"], [paths.heldoutPolicyPath, "heldoutPolicySha256"], [paths.exactPolicyPath, "exactPolicySha256"]]; for (const [path, key] of bindings) if (snapshots[path]!.sha256 !== freeze.hashes[key]) throw new Error(`Held-out evaluator source hash mismatch ${key}`); const source = resolve(freeze.evaluatorSourcePath); if (!existsSync(source) || hashFile(source) !== freeze.evaluatorSourceSha256) throw new Error("Held-out evaluator source drift"); }
function parseAttribution(value: unknown, cases: readonly OracleCase[]): ReadonlyMap<string, Attribution> { const root = record(value, "attribution"); literal(root.heldOut, true, "attribution.heldOut"); const rows = record(root.cases, "attribution.cases"); return new Map(cases.map((entry) => { const row = record(rows[entry.caseId], `attribution.${entry.caseId}`); return [entry.caseId, { pairId: nonEmptyString(row.pairId, `${entry.caseId}.pairId`), role: role(row.role, `${entry.caseId}.role`), decisionBlock: positiveInteger(row.decisionBlock, `${entry.caseId}.decisionBlock`) }]; })); }
function parseEligibility(value: unknown, cases: readonly OracleCase[], freeze: Freeze): ReadonlyMap<string, Eligibility> { const root = record(value, "eligibility"); literal(root.heldOut, true, "eligibility.heldOut"); if (!Array.isArray(root.cases) || root.cases.length !== cases.length) throw new Error("Held-out eligibility count mismatch"); const rows = new Map<string, Eligibility>(); for (const candidate of root.cases) { const row = record(candidate, "eligibility.case"); const caseId = nonEmptyString(row.caseId, "eligibility.caseId"); rows.set(caseId, { pairId: nonEmptyString(row.pairId, `${caseId}.pairId`), role: role(row.role, `${caseId}.role`), eligibility: enumValue(row.eligibility, ["eligible", "causal_no_trade", "measurement_failure"] as const, `${caseId}.eligibility`), exitCaseId: row.exitCaseId === null ? null : nonEmptyString(row.exitCaseId, `${caseId}.exitCaseId`) }); } const signals = [...rows.values()].filter((row) => row.role === "signal" && row.eligibility === "eligible").length; const controls = [...rows.values()].filter((row) => row.role === "same_epoch_rank_two_control" && row.eligibility === "eligible").length; if (signals !== freeze.expectedEligibleSignals || controls !== freeze.expectedEligibleControls) throw new Error("Held-out eligible count freeze mismatch"); return rows; }
function parseFees(value: unknown): ReadonlyMap<number, bigint> { const root = value as Partial<BlockFeeIndex>; if (root.schemaVersion !== 1 || !Array.isArray(root.blocks)) throw new Error("Invalid held-out fee index"); const fees = new Map<number, bigint>(); for (const row of root.blocks) { if (!Number.isSafeInteger(row.blockNumber) || !/^\d+$/u.test(row.baseFeePerGasWei) || fees.has(row.blockNumber)) throw new Error("Invalid held-out fee row"); fees.set(row.blockNumber, BigInt(row.baseFeePerGasWei)); } return fees; }
function gasUsed(rows: readonly OracleTransactionResult[], stages: ReadonlySet<string>): bigint { return rows.reduce((sum, row) => sum + (row.submitted && stages.has(row.stage) && row.gasUsed !== null ? BigInt(row.gasUsed) : 0n), 0n); }
function adjustedGas(base: bigint): bigint { return (base * BigInt(GAS_MULTIPLIER_BPS) + 9_999n) / 10_000n; }
function requiredFee(fees: ReadonlyMap<number, bigint>, block: number): bigint { const fee = fees.get(block); if (fee === undefined) throw new Error(`Missing held-out base fee ${block}`); return fee; }
function isResolved(row: Outcome): row is ResolvedOutcome { return row.status === "resolved" && row.netPnlRaw !== null && row.netReturnBps !== null; }
function outcomeOrder(left: Outcome, right: Outcome): number { return left.decisionBlock - right.decisionBlock || left.caseId.localeCompare(right.caseId); }
function signedBps(numerator: bigint, denominator: bigint): number { if (denominator <= 0n) throw new Error("Return denominator must be positive"); const value = numerator * 10_000n / denominator; if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Return exceeds safe integer"); return Number(value); }
function mean(values: readonly number[]): number { if (values.length === 0) throw new Error("Mean requires values"); return Math.trunc(values.reduce((sum, value) => sum + value, 0) / values.length); }
function median(values: readonly number[]): number { if (values.length === 0) throw new Error("Median requires values"); const sorted = [...values].sort((left, right) => left - right); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2); }
function fnv1a(value: string): number { let hash = 0x811c9dc5; for (let index = 0; index < value.length; index += 1) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 0x01000193); } return hash >>> 0; }
function xorshift32(seed: number): () => number { let state = seed || 0x9e3779b9; return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; }; }
function snapshot(path: string): Snapshot { if (!existsSync(path)) throw new Error(`Missing source ${path}`); const bytes = readFileSync(path); let value: unknown; try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`Invalid JSON ${path}`); } return { path, value, sha256: hashBytes(bytes), identity: identity(path) }; }
function assertDistinct(sources: readonly string[], output: string): void { if (sources.some((source) => sameFile(source, output))) throw new Error("Held-out evaluation output may not overwrite a source"); }
function sameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function assertStable(row: Snapshot): void { if (row.identity !== identity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Held-out evaluation source changed ${row.path}`); }
function identity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); } function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be object`); return value as Readonly<Record<string, unknown>>; }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] { if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} invalid`); return value as T[number]; }
function role(value: unknown, field: string): Role { return enumValue(value, ["signal", "same_epoch_rank_two_control"] as const, field); }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be positive integer`); return value as number; }
function bps(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 10_000) throw new Error(`${field} must be bps`); return value as number; }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }

export function main(): void { const [entryManifestPath, entryResultPath, attributionPath, eligibilityPath, exitManifestPath, exitResultPath, blockFeeIndexPath, heldoutPolicyPath, exactPolicyPath, implementationFreezePath, outputPath] = process.argv.slice(2); if ([entryManifestPath, entryResultPath, attributionPath, eligibilityPath, exitManifestPath, exitResultPath, blockFeeIndexPath, heldoutPolicyPath, exactPolicyPath, implementationFreezePath, outputPath].some((value) => value === undefined)) throw new Error("Usage: evaluate-directional-regime-heldout <entries> <entry-results> <attribution> <eligibility> <exits> <exit-results> <fees> <heldout-policy> <exact-policy> <freeze> <output>"); const report = evaluateDirectionalRegimeHeldout({ entryManifestPath: entryManifestPath!, entryResultPath: entryResultPath!, attributionPath: attributionPath!, eligibilityPath: eligibilityPath!, exitManifestPath: exitManifestPath!, exitResultPath: exitResultPath!, blockFeeIndexPath: blockFeeIndexPath!, heldoutPolicyPath: heldoutPolicyPath!, exactPolicyPath: exactPolicyPath!, implementationFreezePath: implementationFreezePath!, outputPath: outputPath! }); console.log(JSON.stringify({ verdict: report.verdict, missingness: report.missingness, signal: report.signal, pairedControl: report.pairedControl, promotionCriteria: report.promotionCriteria }, null, 2)); }
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
