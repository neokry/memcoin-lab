import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const INTEGER_RAW = /^-?\d+$/u;

type Role = "signal" | "same_epoch_rank_two_control";
type CandidateField =
  | "ammVersion"
  | "memberFeatures.launchAgeBlocks"
  | "memberFeatures.recencyBlocks"
  | "memberFeatures.shortBuyShareBps"
  | "memberFeatures.buyRateAccelerationBps"
  | "memberFeatures.shortRecipients"
  | "marketFeatures.leaderPersistenceEpochs"
  | "marketFeatures.leaderMarketBuyShareBps"
  | "marketFeatures.leaderToSecondBuyFlowBps"
  | "marketFeatures.marketBuyShareBps";
type CandidateOperator = "eq" | "gte" | "lte";

interface Snapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface Candidate {
  readonly id: string;
  readonly field: CandidateField;
  readonly operator: CandidateOperator;
  readonly value: string | number;
}

interface Protocol {
  readonly generatedAt: number;
  readonly attributionPath: string;
  readonly attributionSha256: string;
  readonly evaluationPath: string;
  readonly evaluationSha256: string;
  readonly expectedPairs: number;
  readonly discoveryPairs: number;
  readonly validationPairs: number;
  readonly minimumResolvedDiscoverySignals: number;
  readonly bootstrapIterations: number;
  readonly bootstrapSeed: string;
  readonly candidates: readonly Candidate[];
}

interface Freeze {
  readonly generatedAt: number;
  readonly protocolSha256: string;
  readonly selectorSourcePath: string;
  readonly selectorSourceSha256: string;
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

export interface CandidateDiscoveryResult {
  readonly id: string;
  readonly field: CandidateField;
  readonly operator: CandidateOperator;
  readonly value: string | number;
  readonly retainedSignalCases: number;
  readonly measurementFailureCases: number;
  readonly resolvedSignalCases: number;
  readonly capitalReturnBps: number | null;
  readonly medianReturnBps: number | null;
  readonly minimumReturnBps: number | null;
  readonly maximumReturnBps: number | null;
  readonly bootstrap95CapitalReturnBps: readonly [number, number] | null;
  readonly eligibleForSelection: boolean;
  readonly ineligibilityReasons: readonly string[];
}

export interface DirectionalRiskVetoSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly heldOutDataRead: false;
  readonly validationOutcomeDataUsed: false;
  readonly sources: Readonly<Record<string, string>>;
  readonly split: {
    readonly totalPairs: number;
    readonly discoveryPairs: number;
    readonly internalValidationPairs: number;
    readonly discoveryFirstDecisionBlock: number;
    readonly discoveryLastDecisionBlock: number;
    readonly validationFirstDecisionBlock: number;
    readonly validationLastDecisionBlock: number;
    readonly discoveryPairIdentitySha256: string;
    readonly validationPairIdentitySha256: string;
  };
  readonly baselineDiscovery: Omit<CandidateDiscoveryResult, "id" | "field" | "operator" | "value" | "eligibleForSelection" | "ineligibilityReasons">;
  readonly candidates: readonly CandidateDiscoveryResult[];
  readonly selectedCandidate: Candidate | null;
  readonly verdict: "candidate_selected_for_internal_validation" | "no_eligible_candidate";
}

export interface SelectDirectionalRiskVetoInput {
  readonly protocolPath: string;
  readonly implementationFreezePath: string;
  readonly attributionPath: string;
  readonly evaluationPath: string;
  readonly outputPath: string;
}

export function selectDirectionalRegimeRiskVeto(input: SelectDirectionalRiskVetoInput): DirectionalRiskVetoSelectionReport {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<SelectDirectionalRiskVetoInput>;
  const sourcePaths = [paths.protocolPath, paths.implementationFreezePath, paths.attributionPath, paths.evaluationPath];
  assertDistinct(sourcePaths, paths.outputPath);
  const snapshots = Object.fromEntries(sourcePaths.map((path) => [path, snapshot(path)])) as Readonly<Record<string, Snapshot>>;
  const protocolSnapshot = snapshots[paths.protocolPath]!;
  const freezeSnapshot = snapshots[paths.implementationFreezePath]!;
  const attributionSnapshot = snapshots[paths.attributionPath]!;
  const evaluationSnapshot = snapshots[paths.evaluationPath]!;
  const protocol = parseProtocol(protocolSnapshot.value);
  const freeze = parseFreeze(freezeSnapshot.value);
  validateBindings({ paths, protocol, freeze, protocolSnapshot, attributionSnapshot, evaluationSnapshot });

  const attributions = parseAttributions(attributionSnapshot.value);
  const outcomes = parseOutcomes(evaluationSnapshot.value);
  const signalAttributions = attributions.filter((row) => row.role === "signal")
    .sort((left, right) => left.decisionBlock - right.decisionBlock || left.pairId.localeCompare(right.pairId));
  if (signalAttributions.length !== protocol.expectedPairs || new Set(signalAttributions.map((row) => row.pairId)).size !== protocol.expectedPairs) {
    throw new Error("Signal attribution pair count does not match protocol");
  }
  const discoveryAttributions = signalAttributions.slice(0, protocol.discoveryPairs);
  const validationAttributions = signalAttributions.slice(protocol.discoveryPairs);
  if (validationAttributions.length !== protocol.validationPairs) throw new Error("Internal validation split count mismatch");
  if (discoveryAttributions.at(-1)!.decisionBlock >= validationAttributions[0]!.decisionBlock) throw new Error("Split is not strictly chronological");
  const discoveryIds = new Set(discoveryAttributions.map((row) => row.caseId));
  const discoveryOutcomes = outcomes.filter((row) => row.role === "signal" && discoveryIds.has(row.caseId));
  assertOutcomeAttributionMatch(discoveryAttributions, discoveryOutcomes);

  const baseline = summarizeCandidate(discoveryAttributions, discoveryOutcomes, null, protocol);
  const candidates = protocol.candidates.map((candidate) => summarizeCandidate(discoveryAttributions, discoveryOutcomes, candidate, protocol));
  const selected = candidates.filter((row) => row.eligibleForSelection).sort(compareCandidates)[0] ?? null;
  const report: DirectionalRiskVetoSelectionReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: freeze.generatedAt,
    developmentOnly: true,
    heldOutDataRead: false,
    validationOutcomeDataUsed: false,
    sources: {
      protocolSha256: protocolSnapshot.sha256,
      implementationFreezeSha256: freezeSnapshot.sha256,
      attributionSha256: attributionSnapshot.sha256,
      evaluationSha256: evaluationSnapshot.sha256,
      selectorSourceSha256: freeze.selectorSourceSha256,
    },
    split: {
      totalPairs: signalAttributions.length,
      discoveryPairs: discoveryAttributions.length,
      internalValidationPairs: validationAttributions.length,
      discoveryFirstDecisionBlock: discoveryAttributions[0]!.decisionBlock,
      discoveryLastDecisionBlock: discoveryAttributions.at(-1)!.decisionBlock,
      validationFirstDecisionBlock: validationAttributions[0]!.decisionBlock,
      validationLastDecisionBlock: validationAttributions.at(-1)!.decisionBlock,
      discoveryPairIdentitySha256: hashText(JSON.stringify(discoveryAttributions.map((row) => row.pairId))),
      validationPairIdentitySha256: hashText(JSON.stringify(validationAttributions.map((row) => row.pairId))),
    },
    baselineDiscovery: stripSelectionFields(baseline),
    candidates,
    selectedCandidate: selected === null ? null : protocol.candidates.find((row) => row.id === selected.id)!,
    verdict: selected === null ? "no_eligible_candidate" : "candidate_selected_for_internal_validation",
  };
  for (const row of Object.values(snapshots)) assertStable(row);
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function summarizeCandidate(
  attributions: readonly Attribution[],
  outcomes: readonly Outcome[],
  candidate: Candidate | null,
  protocol: Protocol,
): CandidateDiscoveryResult {
  const retained = candidate === null ? attributions : attributions.filter((row) => predicateMatches(row, candidate));
  const retainedIds = new Set(retained.map((row) => row.caseId));
  const retainedOutcomes = outcomes.filter((row) => retainedIds.has(row.caseId));
  const resolved = retainedOutcomes.filter((row): row is Outcome & { readonly netPnlRaw: string; readonly netReturnBps: number } =>
    row.status === "resolved" && row.netPnlRaw !== null && row.netReturnBps !== null);
  const measurementFailures = retainedOutcomes.length - resolved.length;
  const capital = resolved.reduce((sum, row) => sum + BigInt(row.capitalRaw), 0n);
  const pnl = resolved.reduce((sum, row) => sum + BigInt(row.netPnlRaw), 0n);
  const capitalReturn = resolved.length === 0 ? null : signedBps(pnl, capital);
  const reasons: string[] = [];
  if (candidate !== null && resolved.length < protocol.minimumResolvedDiscoverySignals) reasons.push("insufficient_resolved_discovery_signals");
  if (candidate !== null && (capitalReturn ?? 0) <= 0) reasons.push("discovery_capital_return_not_positive");
  const returns = resolved.map((row) => row.netReturnBps);
  return {
    id: candidate?.id ?? "unfiltered_baseline",
    field: candidate?.field ?? "ammVersion",
    operator: candidate?.operator ?? "eq",
    value: candidate?.value ?? "all",
    retainedSignalCases: retained.length,
    measurementFailureCases: measurementFailures,
    resolvedSignalCases: resolved.length,
    capitalReturnBps: capitalReturn,
    medianReturnBps: returns.length === 0 ? null : median(returns),
    minimumReturnBps: returns.length === 0 ? null : Math.min(...returns),
    maximumReturnBps: returns.length === 0 ? null : Math.max(...returns),
    bootstrap95CapitalReturnBps: resolved.length === 0 ? null : bootstrapCapitalReturn(resolved, `${protocol.bootstrapSeed}:${candidate?.id ?? "baseline"}`, protocol.bootstrapIterations),
    eligibleForSelection: candidate !== null && reasons.length === 0,
    ineligibilityReasons: reasons,
  };
}

function compareCandidates(left: CandidateDiscoveryResult, right: CandidateDiscoveryResult): number {
  const lower = right.bootstrap95CapitalReturnBps![0] - left.bootstrap95CapitalReturnBps![0];
  if (lower !== 0) return lower;
  const capital = right.capitalReturnBps! - left.capitalReturnBps!;
  if (capital !== 0) return capital;
  const retained = right.resolvedSignalCases - left.resolvedSignalCases;
  return retained !== 0 ? retained : left.id.localeCompare(right.id);
}

function predicateMatches(row: Attribution, candidate: Candidate): boolean {
  const value = featureValue(row, candidate.field);
  if (value === null || value === undefined) return false;
  if (candidate.operator === "eq") return value === candidate.value;
  if (typeof value !== "number" || typeof candidate.value !== "number") throw new Error(`Numeric operator mismatch for ${candidate.id}`);
  return candidate.operator === "gte" ? value >= candidate.value : value <= candidate.value;
}

function featureValue(row: Attribution, field: CandidateField): unknown {
  if (field === "ammVersion") return row.ammVersion;
  const [group, name] = field.split(".") as ["marketFeatures" | "memberFeatures", string];
  return row[group][name];
}

function parseProtocol(value: unknown): Protocol {
  const root = record(value, "protocol");
  literal(root.schemaVersion, 1, "protocol.schemaVersion");
  literal(root.chainId, CHAIN_ID, "protocol.chainId");
  literal(root.status, "preregistered_before_any_per_case_feature_outcome_join", "protocol.status");
  const sources = record(root.sources, "protocol.sources");
  const boundaries = record(root.dataBoundaries, "protocol.dataBoundaries");
  const strategy = record(root.strategy, "protocol.strategy");
  const selection = record(root.candidateSelection, "protocol.candidateSelection");
  const validation = record(root.internalValidation, "protocol.internalValidation");
  const promotion = record(root.promotionBoundary, "protocol.promotionBoundary");
  literal(boundaries.splitUnit, "pair", "protocol.dataBoundaries.splitUnit");
  literal(boundaries.splitOrder, "decision_block_then_pair_id", "protocol.dataBoundaries.splitOrder");
  literal(boundaries.discoveryUsesFirstPairs, true, "protocol.dataBoundaries.discoveryUsesFirstPairs");
  literal(boundaries.validationMayNotInfluenceCandidateSelection, true, "protocol.dataBoundaries.validationMayNotInfluenceCandidateSelection");
  literal(boundaries.heldOutDataRead, false, "protocol.dataBoundaries.heldOutDataRead");
  literal(strategy.role, "signal", "protocol.strategy.role");
  literal(strategy.candidateForm, "one_feature_predicate_only", "protocol.strategy.candidateForm");
  literal(selection.requireDiscoveryCapitalReturnPositive, true, "protocol.candidateSelection.requireDiscoveryCapitalReturnPositive");
  literal(selection.selectExactlyOneEligibleCandidate, true, "protocol.candidateSelection.selectExactlyOneEligibleCandidate");
  literal(validation.runOnlyAfterSelectedCandidateAndImplementationAreHashFrozen, true, "protocol.internalValidation.runOnlyAfterSelectedCandidateAndImplementationAreHashFrozen");
  literal(validation.leaveBestOneFiveAndTopDecileAreDiagnostic, true, "protocol.internalValidation.leaveBestOneFiveAndTopDecileAreDiagnostic");
  literal(promotion.internalValidationPassDoesNotProveProductionProfitability, true, "protocol.promotionBoundary.internalValidationPassDoesNotProveProductionProfitability");
  if (!Array.isArray(root.candidates) || root.candidates.length === 0) throw new Error("Protocol candidates must be non-empty");
  const candidates = root.candidates.map((row, index) => parseCandidate(row, index));
  if (new Set(candidates.map((row) => row.id)).size !== candidates.length) throw new Error("Protocol candidate ids must be unique");
  const expectedPairs = positiveInteger(boundaries.expectedPairs, "protocol.dataBoundaries.expectedPairs");
  const discoveryPairs = positiveInteger(boundaries.discoveryPairs, "protocol.dataBoundaries.discoveryPairs");
  const validationPairs = positiveInteger(boundaries.internalValidationPairs, "protocol.dataBoundaries.internalValidationPairs");
  if (discoveryPairs + validationPairs !== expectedPairs) throw new Error("Protocol split does not cover expected pairs");
  return {
    generatedAt: positiveInteger(root.generatedAt, "protocol.generatedAt"),
    attributionPath: nonEmptyString(sources.attributionPath, "protocol.sources.attributionPath"),
    attributionSha256: digest(sources.attributionSha256, "protocol.sources.attributionSha256"),
    evaluationPath: nonEmptyString(sources.exactEvaluationPath, "protocol.sources.exactEvaluationPath"),
    evaluationSha256: digest(sources.exactEvaluationSha256, "protocol.sources.exactEvaluationSha256"),
    expectedPairs,
    discoveryPairs,
    validationPairs,
    minimumResolvedDiscoverySignals: positiveInteger(selection.minimumResolvedDiscoverySignals, "protocol.candidateSelection.minimumResolvedDiscoverySignals"),
    bootstrapIterations: positiveInteger(selection.bootstrapIterations, "protocol.candidateSelection.bootstrapIterations"),
    bootstrapSeed: nonEmptyString(selection.bootstrapSeed, "protocol.candidateSelection.bootstrapSeed"),
    candidates,
  };
}

function parseCandidate(value: unknown, index: number): Candidate {
  const row = record(value, `protocol.candidates[${index}]`);
  const field = enumValue(row.field, [
    "ammVersion", "memberFeatures.launchAgeBlocks", "memberFeatures.recencyBlocks", "memberFeatures.shortBuyShareBps",
    "memberFeatures.buyRateAccelerationBps", "memberFeatures.shortRecipients", "marketFeatures.leaderPersistenceEpochs",
    "marketFeatures.leaderMarketBuyShareBps", "marketFeatures.leaderToSecondBuyFlowBps", "marketFeatures.marketBuyShareBps",
  ] as const, `protocol.candidates[${index}].field`);
  const operator = enumValue(row.operator, ["eq", "gte", "lte"] as const, `protocol.candidates[${index}].operator`);
  const candidateValue = row.value;
  if ((operator === "eq" && typeof candidateValue !== "string") || (operator !== "eq" && !Number.isSafeInteger(candidateValue))) {
    throw new Error(`Invalid candidate value at index ${index}`);
  }
  return { id: nonEmptyString(row.id, `protocol.candidates[${index}].id`), field, operator, value: candidateValue as string | number };
}

function parseFreeze(value: unknown): Freeze {
  const root = record(value, "freeze");
  literal(root.schemaVersion, 1, "freeze.schemaVersion");
  literal(root.chainId, CHAIN_ID, "freeze.chainId");
  literal(root.status, "frozen_before_real_feature_outcome_selection", "freeze.status");
  return {
    generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"),
    protocolSha256: digest(root.protocolSha256, "freeze.protocolSha256"),
    selectorSourcePath: nonEmptyString(root.selectorSourcePath, "freeze.selectorSourcePath"),
    selectorSourceSha256: digest(root.selectorSourceSha256, "freeze.selectorSourceSha256"),
  };
}

function parseAttributions(value: unknown): Attribution[] {
  const root = record(value, "attribution");
  literal(root.developmentOnly, true, "attribution.developmentOnly");
  literal(root.containsOutcomeData, false, "attribution.containsOutcomeData");
  const cases = record(root.cases, "attribution.cases");
  return Object.entries(cases).map(([caseId, value]) => {
    const row = record(value, `attribution.${caseId}`);
    if (row.caseId !== caseId) throw new Error(`Attribution case id mismatch for ${caseId}`);
    return {
      caseId,
      pairId: nonEmptyString(row.pairId, `${caseId}.pairId`),
      role: role(row.role, `${caseId}.role`),
      decisionBlock: positiveInteger(row.decisionBlock, `${caseId}.decisionBlock`),
      ammVersion: nonEmptyString(row.ammVersion, `${caseId}.ammVersion`),
      marketFeatures: record(row.marketFeatures, `${caseId}.marketFeatures`),
      memberFeatures: record(row.memberFeatures, `${caseId}.memberFeatures`),
    };
  });
}

function parseOutcomes(value: unknown): Outcome[] {
  const root = record(value, "evaluation");
  literal(root.developmentOnly, true, "evaluation.developmentOnly");
  literal(root.heldOutDataRead, false, "evaluation.heldOutDataRead");
  if (!Array.isArray(root.outcomes)) throw new Error("Evaluation outcomes must be an array");
  return root.outcomes.map((value, index) => {
    const row = record(value, `evaluation.outcomes[${index}]`);
    const status = enumValue(row.status, ["resolved", "measurement_failure"] as const, `outcomes[${index}].status`);
    const capitalRaw = raw(row.capitalRaw, `outcomes[${index}].capitalRaw`, false);
    const netPnlRaw = row.netPnlRaw === null ? null : raw(row.netPnlRaw, `outcomes[${index}].netPnlRaw`, true);
    const netReturnBps = row.netReturnBps === null ? null : safeInteger(row.netReturnBps, `outcomes[${index}].netReturnBps`);
    if ((status === "resolved") !== (netPnlRaw !== null && netReturnBps !== null)) throw new Error(`Outcome resolution mismatch at ${index}`);
    return {
      caseId: nonEmptyString(row.caseId, `outcomes[${index}].caseId`),
      pairId: nonEmptyString(row.pairId, `outcomes[${index}].pairId`),
      role: role(row.role, `outcomes[${index}].role`),
      decisionBlock: positiveInteger(row.decisionBlock, `outcomes[${index}].decisionBlock`),
      status,
      capitalRaw,
      netPnlRaw,
      netReturnBps,
    };
  });
}

function assertOutcomeAttributionMatch(attributions: readonly Attribution[], outcomes: readonly Outcome[]): void {
  const byCase = new Map(outcomes.map((row) => [row.caseId, row]));
  if (byCase.size !== outcomes.length) throw new Error("Duplicate discovery outcome case id");
  for (const row of attributions) {
    const outcome = byCase.get(row.caseId);
    if (outcome === undefined || outcome.pairId !== row.pairId || outcome.decisionBlock !== row.decisionBlock || outcome.role !== row.role) {
      throw new Error(`Missing or mismatched discovery outcome for ${row.caseId}`);
    }
  }
}

function validateBindings(input: {
  readonly paths: Required<SelectDirectionalRiskVetoInput>;
  readonly protocol: Protocol;
  readonly freeze: Freeze;
  readonly protocolSnapshot: Snapshot;
  readonly attributionSnapshot: Snapshot;
  readonly evaluationSnapshot: Snapshot;
}): void {
  if (input.freeze.protocolSha256 !== input.protocolSnapshot.sha256) throw new Error("Freeze protocol hash mismatch");
  if (input.protocol.attributionSha256 !== input.attributionSnapshot.sha256 || input.protocol.evaluationSha256 !== input.evaluationSnapshot.sha256) {
    throw new Error("Protocol data source hash mismatch");
  }
  if (resolve(input.protocol.attributionPath) !== input.paths.attributionPath || resolve(input.protocol.evaluationPath) !== input.paths.evaluationPath) {
    throw new Error("Protocol data source path mismatch");
  }
  const sourcePath = resolve(input.freeze.selectorSourcePath);
  if (!existsSync(sourcePath) || hashFile(sourcePath) !== input.freeze.selectorSourceSha256) throw new Error("Selector source drift");
}

function stripSelectionFields(row: CandidateDiscoveryResult): DirectionalRiskVetoSelectionReport["baselineDiscovery"] {
  const { id: _id, field: _field, operator: _operator, value: _value, eligibleForSelection: _eligible, ineligibilityReasons: _reasons, ...baseline } = row;
  return baseline;
}

function bootstrapCapitalReturn(
  rows: readonly (Outcome & { readonly netPnlRaw: string })[],
  seed: string,
  iterations: number,
): readonly [number, number] {
  const random = xorshift32(fnv1a(seed));
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let capital = 0n;
    let pnl = 0n;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[Math.floor(random() * rows.length)]!;
      capital += BigInt(row.capitalRaw);
      pnl += BigInt(row.netPnlRaw);
    }
    samples.push(signedBps(pnl, capital));
  }
  samples.sort((left, right) => left - right);
  return [samples[Math.floor(samples.length * 0.025)]!, samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.975) - 1)]!];
}

function signedBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) throw new Error("Return denominator must be positive");
  const value = numerator * 10_000n / denominator;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Return exceeds safe integer range");
  return Number(value);
}
function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("Median requires values");
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2);
}
function fnv1a(value: string): number { let hash = 0x811c9dc5; for (let index = 0; index < value.length; index += 1) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 0x01000193); } return hash >>> 0; }
function xorshift32(seed: number): () => number { let state = seed || 0x9e3779b9; return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; }; }

function snapshot(path: string): Snapshot {
  if (!existsSync(path)) throw new Error(`Source does not exist: ${path}`);
  const bytes = readFileSync(path); let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error(`Source is not JSON: ${path}`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}
function assertDistinct(sources: readonly string[], output: string): void {
  if (new Set(sources.map((path) => resolve(path))).size !== sources.length) throw new Error("Risk-veto sources must be distinct");
  if (sources.some((path) => pathsReferToSameFile(path, output))) throw new Error("Risk-veto output may not overwrite a source");
}
function pathsReferToSameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function assertStable(row: Snapshot): void { if (row.identity !== statIdentity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Source changed during selection: ${row.path}`); }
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
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }
function raw(value: unknown, field: string, signed: boolean): string { if (typeof value !== "string" || !INTEGER_RAW.test(value) || (!signed && BigInt(value) <= 0n)) throw new Error(`${field} must be an integer raw amount`); return value; }

export function main(): void {
  const [protocolPath, implementationFreezePath, attributionPath, evaluationPath, outputPath] = process.argv.slice(2);
  if ([protocolPath, implementationFreezePath, attributionPath, evaluationPath, outputPath].some((value) => value === undefined)) {
    throw new Error("Usage: select-directional-regime-risk-veto <protocol> <freeze> <attribution> <evaluation> <output>");
  }
  const report = selectDirectionalRegimeRiskVeto({ protocolPath: protocolPath!, implementationFreezePath: implementationFreezePath!, attributionPath: attributionPath!, evaluationPath: evaluationPath!, outputPath: outputPath! });
  console.log(JSON.stringify({ verdict: report.verdict, selectedCandidate: report.selectedCandidate, split: report.split }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
