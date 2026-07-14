import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const INTEGER_RAW = /^-?\d+$/u;

type Role = "signal" | "same_epoch_rank_two_control";
type CandidateOperator = "eq" | "gte" | "lte";

interface Snapshot { readonly path: string; readonly value: unknown; readonly sha256: string; readonly identity: string }
interface Candidate { readonly id: string; readonly field: string; readonly operator: CandidateOperator; readonly value: string | number }
interface Protocol {
  readonly expectedPairs: number;
  readonly discoveryPairs: number;
  readonly validationPairs: number;
  readonly minimumResolvedSignals: number;
  readonly bootstrapIterations: number;
  readonly bootstrapSeed: string;
  readonly minimumBootstrapProbabilityPositiveBps: number;
  readonly chronologicalSegments: number;
  readonly minimumPositiveChronologicalSegments: number;
  readonly bankrollNotionals: number;
  readonly maximumDrawdownBps: number;
}
interface Freeze {
  readonly generatedAt: number;
  readonly protocolSha256: string;
  readonly selectionSha256: string;
  readonly evaluatorSourcePath: string;
  readonly evaluatorSourceSha256: string;
}
interface Attribution {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly decisionBlock: number;
  readonly ammVersion: string;
  readonly marketFeatures: Readonly<Record<string, unknown>>;
  readonly memberFeatures: Readonly<Record<string, unknown>>;
}
interface Outcome {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly decisionBlock: number;
  readonly status: "resolved" | "measurement_failure";
  readonly capitalRaw: string;
  readonly netPnlRaw: string | null;
  readonly netReturnBps: number | null;
}
interface ResolvedOutcome extends Outcome { readonly status: "resolved"; readonly netPnlRaw: string; readonly netReturnBps: number }

export interface RiskVetoReturnSummary {
  readonly cases: number;
  readonly fixedNotionalCapitalReturnBps: number;
  readonly exactWethCapitalReturnBps: number;
  readonly medianReturnBps: number;
  readonly minimumReturnBps: number;
  readonly maximumReturnBps: number;
  readonly positiveCases: number;
  readonly negativeCases: number;
  readonly bootstrap95FixedNotionalReturnBps: readonly [number, number];
  readonly bootstrapProbabilityPositiveBps: number;
  readonly chronologicalSegmentReturnBps: readonly number[];
  readonly positiveChronologicalSegments: number;
  readonly leaveBestOneOutReturnBps: number | null;
  readonly leaveBestFiveOutReturnBps: number | null;
  readonly leaveBestTopDecileOutReturnBps: number | null;
  readonly topDecileRemovalCount: number;
  readonly largestWinnerShareOfPositivePnlBps: number | null;
  readonly bankroll: {
    readonly startingNotionalUnits: number;
    readonly endingNotionalUnitsBps: number;
    readonly maximumPeakToTroughDrawdownBps: number;
  };
}

export interface DirectionalRiskVetoValidationReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly heldOutDataRead: false;
  readonly aggregateOnlyNoPerCaseReturns: true;
  readonly sources: Readonly<Record<string, string>>;
  readonly candidate: Candidate;
  readonly split: {
    readonly totalPairs: number;
    readonly discoveryPairs: number;
    readonly internalValidationPairs: number;
    readonly validationFirstDecisionBlock: number;
    readonly validationLastDecisionBlock: number;
    readonly validationPairIdentitySha256: string;
  };
  readonly missingness: {
    readonly retainedSignals: number;
    readonly resolvedSignals: number;
    readonly measurementFailureSignals: number;
    readonly resolvedPairedControls: number;
  };
  readonly signal: RiskVetoReturnSummary;
  readonly pairedControl: {
    readonly pairs: number;
    readonly meanSignalMinusControlBps: number | null;
    readonly medianSignalMinusControlBps: number | null;
    readonly bootstrap95MeanDeltaBps: readonly [number, number] | null;
  };
  readonly promotionCriteria: Readonly<Record<string, boolean>>;
  readonly verdict: "internal_validation_pass" | "internal_validation_fail";
}

export interface EvaluateDirectionalRiskVetoInput {
  readonly protocolPath: string;
  readonly selectionPath: string;
  readonly implementationFreezePath: string;
  readonly attributionPath: string;
  readonly evaluationPath: string;
  readonly outputPath: string;
}

export function evaluateDirectionalRegimeRiskVeto(input: EvaluateDirectionalRiskVetoInput): DirectionalRiskVetoValidationReport {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<EvaluateDirectionalRiskVetoInput>;
  const sourcePaths = [paths.protocolPath, paths.selectionPath, paths.implementationFreezePath, paths.attributionPath, paths.evaluationPath];
  assertDistinct(sourcePaths, paths.outputPath);
  const snapshots = Object.fromEntries(sourcePaths.map((path) => [path, snapshot(path)])) as Readonly<Record<string, Snapshot>>;
  const protocol = parseProtocol(snapshots[paths.protocolPath]!.value);
  const freeze = parseFreeze(snapshots[paths.implementationFreezePath]!.value);
  const selection = parseSelection(snapshots[paths.selectionPath]!.value);
  validateBindings({ paths, snapshots, freeze, selection });
  const attributions = parseAttributions(snapshots[paths.attributionPath]!.value);
  const outcomes = parseOutcomes(snapshots[paths.evaluationPath]!.value);
  const signalAttributions = attributions.filter((row) => row.role === "signal")
    .sort((left, right) => left.decisionBlock - right.decisionBlock || left.pairId.localeCompare(right.pairId));
  if (signalAttributions.length !== protocol.expectedPairs) throw new Error("Validation pair count does not match protocol");
  const validationAttributions = signalAttributions.slice(protocol.discoveryPairs);
  if (validationAttributions.length !== protocol.validationPairs) throw new Error("Validation split count mismatch");
  const validationIdentity = hashText(JSON.stringify(validationAttributions.map((row) => row.pairId)));
  if (validationIdentity !== selection.validationPairIdentitySha256) throw new Error("Validation split identity drift");
  const retained = validationAttributions.filter((row) => predicateMatches(row, selection.candidate));
  const retainedIds = new Set(retained.map((row) => row.caseId));
  const signalOutcomes = outcomes.filter((row) => row.role === "signal" && retainedIds.has(row.caseId));
  assertOutcomeAttributionMatch(retained, signalOutcomes);
  const resolved = signalOutcomes.filter(isResolved).sort(outcomeOrder);
  if (resolved.length === 0) throw new Error("Selected candidate has no resolved validation signals");
  const signal = summarizeReturns(resolved, protocol);
  const controlsByPair = new Map(outcomes.filter((row) => row.role === "same_epoch_rank_two_control" && isResolved(row)).map((row) => [row.pairId, row as ResolvedOutcome]));
  const deltas = resolved.flatMap((row) => {
    const control = controlsByPair.get(row.pairId);
    return control === undefined ? [] : [row.netReturnBps - control.netReturnBps];
  });
  const paired = summarizePaired(deltas, protocol);
  const criteria: Record<string, boolean> = {
    minimumResolvedSignals: resolved.length >= protocol.minimumResolvedSignals,
    fixedNotionalCapitalReturnPositive: signal.fixedNotionalCapitalReturnBps > 0,
    exactWethCapitalReturnPositive: signal.exactWethCapitalReturnBps > 0,
    bootstrapProbabilityPositive: signal.bootstrapProbabilityPositiveBps >= protocol.minimumBootstrapProbabilityPositiveBps,
    chronologicalRecurrence: signal.positiveChronologicalSegments >= protocol.minimumPositiveChronologicalSegments,
    maximumDrawdownWithinLimit: signal.bankroll.maximumPeakToTroughDrawdownBps <= protocol.maximumDrawdownBps,
    endingBankrollAboveInitial: signal.bankroll.endingNotionalUnitsBps > protocol.bankrollNotionals * 10_000,
  };
  const report: DirectionalRiskVetoValidationReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: freeze.generatedAt,
    developmentOnly: true,
    heldOutDataRead: false,
    aggregateOnlyNoPerCaseReturns: true,
    sources: {
      protocolSha256: snapshots[paths.protocolPath]!.sha256,
      selectionSha256: snapshots[paths.selectionPath]!.sha256,
      implementationFreezeSha256: snapshots[paths.implementationFreezePath]!.sha256,
      attributionSha256: snapshots[paths.attributionPath]!.sha256,
      evaluationSha256: snapshots[paths.evaluationPath]!.sha256,
      evaluatorSourceSha256: freeze.evaluatorSourceSha256,
    },
    candidate: selection.candidate,
    split: {
      totalPairs: signalAttributions.length,
      discoveryPairs: protocol.discoveryPairs,
      internalValidationPairs: validationAttributions.length,
      validationFirstDecisionBlock: validationAttributions[0]!.decisionBlock,
      validationLastDecisionBlock: validationAttributions.at(-1)!.decisionBlock,
      validationPairIdentitySha256: validationIdentity,
    },
    missingness: {
      retainedSignals: retained.length,
      resolvedSignals: resolved.length,
      measurementFailureSignals: signalOutcomes.length - resolved.length,
      resolvedPairedControls: deltas.length,
    },
    signal,
    pairedControl: paired,
    promotionCriteria: criteria,
    verdict: Object.values(criteria).every(Boolean) ? "internal_validation_pass" : "internal_validation_fail",
  };
  for (const row of Object.values(snapshots)) assertStable(row);
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function summarizeReturns(rows: readonly ResolvedOutcome[], protocol: Protocol): RiskVetoReturnSummary {
  const returns = rows.map((row) => row.netReturnBps);
  const fixedReturn = Math.trunc(returns.reduce((sum, value) => sum + value, 0) / returns.length);
  const capital = rows.reduce((sum, row) => sum + BigInt(row.capitalRaw), 0n);
  const pnl = rows.reduce((sum, row) => sum + BigInt(row.netPnlRaw), 0n);
  const bootstrap = bootstrapReturns(returns, protocol.bootstrapSeed, protocol.bootstrapIterations);
  const segmentReturns = chronologicalSegments(returns, protocol.chronologicalSegments);
  const topDecile = Math.max(1, Math.ceil(rows.length / 10));
  const positiveReturns = returns.filter((value) => value > 0);
  const largestWinner = positiveReturns.length === 0 ? null : Math.max(...positiveReturns);
  const positivePnl = positiveReturns.reduce((sum, value) => sum + value, 0);
  return {
    cases: rows.length,
    fixedNotionalCapitalReturnBps: fixedReturn,
    exactWethCapitalReturnBps: signedBps(pnl, capital),
    medianReturnBps: median(returns),
    minimumReturnBps: Math.min(...returns),
    maximumReturnBps: Math.max(...returns),
    positiveCases: positiveReturns.length,
    negativeCases: returns.filter((value) => value < 0).length,
    bootstrap95FixedNotionalReturnBps: bootstrap.interval,
    bootstrapProbabilityPositiveBps: bootstrap.probabilityPositiveBps,
    chronologicalSegmentReturnBps: segmentReturns,
    positiveChronologicalSegments: segmentReturns.filter((value) => value > 0).length,
    leaveBestOneOutReturnBps: leaveBestOut(returns, 1),
    leaveBestFiveOutReturnBps: leaveBestOut(returns, 5),
    leaveBestTopDecileOutReturnBps: leaveBestOut(returns, topDecile),
    topDecileRemovalCount: topDecile,
    largestWinnerShareOfPositivePnlBps: largestWinner === null ? null : Math.trunc(largestWinner * 10_000 / positivePnl),
    bankroll: bankrollSummary(returns, protocol.bankrollNotionals),
  };
}

function bootstrapReturns(values: readonly number[], seed: string, iterations: number): { readonly interval: readonly [number, number]; readonly probabilityPositiveBps: number } {
  const random = xorshift32(fnv1a(seed));
  const samples: number[] = [];
  let positive = 0;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) total += values[Math.floor(random() * values.length)]!;
    const mean = Math.trunc(total / values.length);
    samples.push(mean);
    if (mean > 0) positive += 1;
  }
  samples.sort((left, right) => left - right);
  return {
    interval: [samples[Math.floor(samples.length * 0.025)]!, samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.975) - 1)]!],
    probabilityPositiveBps: Math.trunc(positive * 10_000 / iterations),
  };
}

function chronologicalSegments(values: readonly number[], count: number): number[] {
  const segments: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = Math.floor(index * values.length / count);
    const end = Math.floor((index + 1) * values.length / count);
    const slice = values.slice(start, end);
    if (slice.length === 0) throw new Error("Chronological segment is empty");
    segments.push(Math.trunc(slice.reduce((sum, value) => sum + value, 0) / slice.length));
  }
  return segments;
}

function bankrollSummary(values: readonly number[], notionals: number): RiskVetoReturnSummary["bankroll"] {
  const starting = notionals * 10_000;
  let equity = starting;
  let peak = starting;
  let maximumDrawdown = 0;
  for (const value of values) {
    equity += value;
    peak = Math.max(peak, equity);
    maximumDrawdown = Math.max(maximumDrawdown, Math.trunc((peak - equity) * 10_000 / peak));
  }
  return { startingNotionalUnits: notionals, endingNotionalUnitsBps: equity, maximumPeakToTroughDrawdownBps: maximumDrawdown };
}

function leaveBestOut(values: readonly number[], count: number): number | null {
  if (values.length <= count) return null;
  const retained = [...values].sort((left, right) => right - left).slice(count);
  return Math.trunc(retained.reduce((sum, value) => sum + value, 0) / retained.length);
}

function summarizePaired(deltas: readonly number[], protocol: Protocol): DirectionalRiskVetoValidationReport["pairedControl"] {
  if (deltas.length === 0) return { pairs: 0, meanSignalMinusControlBps: null, medianSignalMinusControlBps: null, bootstrap95MeanDeltaBps: null };
  return {
    pairs: deltas.length,
    meanSignalMinusControlBps: Math.trunc(deltas.reduce((sum, value) => sum + value, 0) / deltas.length),
    medianSignalMinusControlBps: median(deltas),
    bootstrap95MeanDeltaBps: bootstrapReturns(deltas, `${protocol.bootstrapSeed}:paired`, protocol.bootstrapIterations).interval,
  };
}

function parseProtocol(value: unknown): Protocol {
  const root = record(value, "protocol");
  literal(root.schemaVersion, 1, "protocol.schemaVersion"); literal(root.chainId, CHAIN_ID, "protocol.chainId");
  literal(root.status, "preregistered_before_any_per_case_feature_outcome_join", "protocol.status");
  const boundaries = record(root.dataBoundaries, "protocol.dataBoundaries");
  const validation = record(root.internalValidation, "protocol.internalValidation");
  literal(boundaries.heldOutDataRead, false, "protocol.dataBoundaries.heldOutDataRead");
  literal(validation.requireCapitalReturnPositive, true, "protocol.internalValidation.requireCapitalReturnPositive");
  literal(validation.requireEndingBankrollAboveInitial, true, "protocol.internalValidation.requireEndingBankrollAboveInitial");
  literal(validation.leaveBestOneFiveAndTopDecileAreDiagnostic, true, "protocol.internalValidation.leaveBestOneFiveAndTopDecileAreDiagnostic");
  const expectedPairs = positiveInteger(boundaries.expectedPairs, "protocol.dataBoundaries.expectedPairs");
  const discoveryPairs = positiveInteger(boundaries.discoveryPairs, "protocol.dataBoundaries.discoveryPairs");
  const validationPairs = positiveInteger(boundaries.internalValidationPairs, "protocol.dataBoundaries.internalValidationPairs");
  if (discoveryPairs + validationPairs !== expectedPairs) throw new Error("Protocol split does not cover expected pairs");
  return {
    expectedPairs,
    discoveryPairs,
    validationPairs,
    minimumResolvedSignals: positiveInteger(validation.minimumResolvedSignals, "protocol.internalValidation.minimumResolvedSignals"),
    bootstrapIterations: positiveInteger(validation.bootstrapIterations, "protocol.internalValidation.bootstrapIterations"),
    bootstrapSeed: nonEmptyString(validation.bootstrapSeed, "protocol.internalValidation.bootstrapSeed"),
    minimumBootstrapProbabilityPositiveBps: bps(validation.minimumBootstrapProbabilityPositiveBps, "protocol.internalValidation.minimumBootstrapProbabilityPositiveBps"),
    chronologicalSegments: positiveInteger(validation.chronologicalSegments, "protocol.internalValidation.chronologicalSegments"),
    minimumPositiveChronologicalSegments: positiveInteger(validation.minimumPositiveChronologicalSegments, "protocol.internalValidation.minimumPositiveChronologicalSegments"),
    bankrollNotionals: positiveInteger(validation.bankrollNotionals, "protocol.internalValidation.bankrollNotionals"),
    maximumDrawdownBps: bps(validation.maximumPeakToTroughDrawdownBps, "protocol.internalValidation.maximumPeakToTroughDrawdownBps"),
  };
}

function parseFreeze(value: unknown): Freeze {
  const root = record(value, "freeze");
  literal(root.schemaVersion, 1, "freeze.schemaVersion"); literal(root.chainId, CHAIN_ID, "freeze.chainId");
  literal(root.status, "frozen_after_discovery_selection_before_internal_validation", "freeze.status");
  return {
    generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"),
    protocolSha256: digest(root.protocolSha256, "freeze.protocolSha256"),
    selectionSha256: digest(root.selectionSha256, "freeze.selectionSha256"),
    evaluatorSourcePath: nonEmptyString(root.evaluatorSourcePath, "freeze.evaluatorSourcePath"),
    evaluatorSourceSha256: digest(root.evaluatorSourceSha256, "freeze.evaluatorSourceSha256"),
  };
}

function parseSelection(value: unknown): { readonly candidate: Candidate; readonly validationPairIdentitySha256: string; readonly protocolSha256: string } {
  const root = record(value, "selection");
  literal(root.verdict, "candidate_selected_for_internal_validation", "selection.verdict");
  literal(root.validationOutcomeDataUsed, false, "selection.validationOutcomeDataUsed");
  const sources = record(root.sources, "selection.sources");
  const split = record(root.split, "selection.split");
  const row = record(root.selectedCandidate, "selection.selectedCandidate");
  const operator = enumValue(row.operator, ["eq", "gte", "lte"] as const, "selection.selectedCandidate.operator");
  if (typeof row.value !== "string" && !Number.isSafeInteger(row.value)) throw new Error("Invalid selected candidate value");
  return {
    candidate: { id: nonEmptyString(row.id, "candidate.id"), field: nonEmptyString(row.field, "candidate.field"), operator, value: row.value as string | number },
    validationPairIdentitySha256: digest(split.validationPairIdentitySha256, "selection.split.validationPairIdentitySha256"),
    protocolSha256: digest(sources.protocolSha256, "selection.sources.protocolSha256"),
  };
}

function parseAttributions(value: unknown): Attribution[] {
  const root = record(value, "attribution"); literal(root.containsOutcomeData, false, "attribution.containsOutcomeData");
  const cases = record(root.cases, "attribution.cases");
  return Object.entries(cases).map(([caseId, value]) => {
    const row = record(value, `attribution.${caseId}`);
    return { caseId, pairId: nonEmptyString(row.pairId, `${caseId}.pairId`), role: role(row.role, `${caseId}.role`), decisionBlock: positiveInteger(row.decisionBlock, `${caseId}.decisionBlock`), ammVersion: nonEmptyString(row.ammVersion, `${caseId}.ammVersion`), marketFeatures: record(row.marketFeatures, `${caseId}.marketFeatures`), memberFeatures: record(row.memberFeatures, `${caseId}.memberFeatures`) };
  });
}

function parseOutcomes(value: unknown): Outcome[] {
  const root = record(value, "evaluation"); literal(root.heldOutDataRead, false, "evaluation.heldOutDataRead");
  if (!Array.isArray(root.outcomes)) throw new Error("Evaluation outcomes must be an array");
  return root.outcomes.map((value, index) => {
    const row = record(value, `outcomes[${index}]`);
    const status = enumValue(row.status, ["resolved", "measurement_failure"] as const, `outcomes[${index}].status`);
    const netPnlRaw = row.netPnlRaw === null ? null : raw(row.netPnlRaw, `outcomes[${index}].netPnlRaw`, true);
    const netReturnBps = row.netReturnBps === null ? null : safeInteger(row.netReturnBps, `outcomes[${index}].netReturnBps`);
    if ((status === "resolved") !== (netPnlRaw !== null && netReturnBps !== null)) throw new Error(`Outcome resolution mismatch at ${index}`);
    return { caseId: nonEmptyString(row.caseId, `outcomes[${index}].caseId`), pairId: nonEmptyString(row.pairId, `outcomes[${index}].pairId`), role: role(row.role, `outcomes[${index}].role`), decisionBlock: positiveInteger(row.decisionBlock, `outcomes[${index}].decisionBlock`), status, capitalRaw: raw(row.capitalRaw, `outcomes[${index}].capitalRaw`, false), netPnlRaw, netReturnBps };
  });
}

function predicateMatches(row: Attribution, candidate: Candidate): boolean {
  let value: unknown;
  if (candidate.field === "ammVersion") value = row.ammVersion;
  else {
    const [group, name] = candidate.field.split(".");
    if ((group !== "marketFeatures" && group !== "memberFeatures") || name === undefined) throw new Error("Selected candidate field is unsupported");
    value = row[group][name];
  }
  if (value === null || value === undefined) return false;
  if (candidate.operator === "eq") return value === candidate.value;
  if (typeof value !== "number" || typeof candidate.value !== "number") throw new Error("Selected candidate numeric operator mismatch");
  return candidate.operator === "gte" ? value >= candidate.value : value <= candidate.value;
}

function validateBindings(input: { readonly paths: Required<EvaluateDirectionalRiskVetoInput>; readonly snapshots: Readonly<Record<string, Snapshot>>; readonly freeze: Freeze; readonly selection: ReturnType<typeof parseSelection> }): void {
  const protocol = input.snapshots[input.paths.protocolPath]!;
  const selection = input.snapshots[input.paths.selectionPath]!;
  if (input.freeze.protocolSha256 !== protocol.sha256 || input.selection.protocolSha256 !== protocol.sha256) throw new Error("Protocol hash binding mismatch");
  if (input.freeze.selectionSha256 !== selection.sha256) throw new Error("Selection hash binding mismatch");
  const evaluator = resolve(input.freeze.evaluatorSourcePath);
  if (!existsSync(evaluator) || hashFile(evaluator) !== input.freeze.evaluatorSourceSha256) throw new Error("Risk-veto evaluator source drift");
}

function assertOutcomeAttributionMatch(attributions: readonly Attribution[], outcomes: readonly Outcome[]): void {
  const byCase = new Map(outcomes.map((row) => [row.caseId, row]));
  if (byCase.size !== outcomes.length) throw new Error("Duplicate retained signal outcome");
  for (const row of attributions) { const outcome = byCase.get(row.caseId); if (outcome === undefined || outcome.pairId !== row.pairId || outcome.decisionBlock !== row.decisionBlock) throw new Error(`Missing or mismatched retained outcome for ${row.caseId}`); }
}
function isResolved(row: Outcome): row is ResolvedOutcome { return row.status === "resolved" && row.netPnlRaw !== null && row.netReturnBps !== null; }
function outcomeOrder(left: Outcome, right: Outcome): number { return left.decisionBlock - right.decisionBlock || left.caseId.localeCompare(right.caseId); }
function signedBps(numerator: bigint, denominator: bigint): number { if (denominator <= 0n) throw new Error("Return denominator must be positive"); const value = numerator * 10_000n / denominator; if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Return exceeds safe integer range"); return Number(value); }
function median(values: readonly number[]): number { if (values.length === 0) throw new Error("Median requires values"); const sorted = [...values].sort((left, right) => left - right); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2); }
function fnv1a(value: string): number { let hash = 0x811c9dc5; for (let index = 0; index < value.length; index += 1) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 0x01000193); } return hash >>> 0; }
function xorshift32(seed: number): () => number { let state = seed || 0x9e3779b9; return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; }; }
function snapshot(path: string): Snapshot { if (!existsSync(path)) throw new Error(`Source does not exist: ${path}`); const bytes = readFileSync(path); let value: unknown; try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error(`Source is not JSON: ${path}`); } return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) }; }
function assertDistinct(sources: readonly string[], output: string): void { if (new Set(sources.map((path) => resolve(path))).size !== sources.length) throw new Error("Validation sources must be distinct"); if (sources.some((path) => pathsReferToSameFile(path, output))) throw new Error("Validation output may not overwrite a source"); }
function pathsReferToSameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function assertStable(row: Snapshot): void { if (row.identity !== statIdentity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Source changed during validation: ${row.path}`); }
function statIdentity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); }
function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Readonly<Record<string, unknown>>; }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] { if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} is invalid`); return value as T[number]; }
function role(value: unknown, field: string): Role { return enumValue(value, ["signal", "same_epoch_rank_two_control"] as const, field); }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveInteger(value: unknown, field: string): number { const parsed = safeInteger(value, field); if (parsed <= 0) throw new Error(`${field} must be positive`); return parsed; }
function safeInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value)) throw new Error(`${field} must be a safe integer`); return value as number; }
function bps(value: unknown, field: string): number { const parsed = safeInteger(value, field); if (parsed < 0 || parsed > 10_000) throw new Error(`${field} must be basis points`); return parsed; }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }
function raw(value: unknown, field: string, signed: boolean): string { if (typeof value !== "string" || !INTEGER_RAW.test(value) || (!signed && BigInt(value) <= 0n)) throw new Error(`${field} must be an integer raw amount`); return value; }

export function main(): void {
  const [protocolPath, selectionPath, implementationFreezePath, attributionPath, evaluationPath, outputPath] = process.argv.slice(2);
  if ([protocolPath, selectionPath, implementationFreezePath, attributionPath, evaluationPath, outputPath].some((value) => value === undefined)) throw new Error("Usage: evaluate-directional-regime-risk-veto <protocol> <selection> <freeze> <attribution> <evaluation> <output>");
  const report = evaluateDirectionalRegimeRiskVeto({ protocolPath: protocolPath!, selectionPath: selectionPath!, implementationFreezePath: implementationFreezePath!, attributionPath: attributionPath!, evaluationPath: evaluationPath!, outputPath: outputPath! });
  console.log(JSON.stringify({ verdict: report.verdict, candidate: report.candidate, missingness: report.missingness, signal: report.signal, pairedControl: report.pairedControl, promotionCriteria: report.promotionCriteria }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
