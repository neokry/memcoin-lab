import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";

export type EvaluationSplit = "train" | "validation" | "test";
export type RiskStatus = "pass" | "veto" | "unknown";
export type SelectionObjective = "mean_net_return_bps" | "bootstrap_lower_mean_net_return_bps";
export type SplitVerdict = "positive_after_cost_edge" | "no_positive_after_cost_edge" | "insufficient_sample";

export interface ResearchPolicy {
  readonly id: string;
  readonly lookbackKey: string;
  readonly maximumQuoteFlowRank: number | null;
  readonly minimumActivityCount: number;
  readonly minimumBuyFlowShareBps: number | null;
  readonly requireLeader: boolean;
  readonly allowedHolderStatuses: readonly RiskStatus[];
  readonly allowedLiquidityStatuses: readonly RiskStatus[];
}

export interface ResearchEvaluationConfig {
  readonly horizonKey: string;
  readonly minimumResolvedSamplesPerSplit: number;
  readonly selectionObjective: SelectionObjective;
  readonly bootstrap: {
    readonly samples: number;
    readonly confidenceLevel: number;
    readonly seed: string;
  };
  readonly policies: readonly ResearchPolicy[];
}

interface LookbackFeatures {
  readonly candidateRankByQuoteFlow: number | null;
  readonly candidateIsLeader: boolean;
  readonly candidate: {
    readonly activityCount: number;
    readonly buyFlowShareBps: number | null;
  };
}

interface FeatureCase {
  readonly caseId: string;
  readonly decisionAt: number;
  readonly decisionBlockNumber: number;
  readonly candidatePoolAddress: string;
  readonly candidateTokenAddress: string;
  readonly lookbacks: Readonly<Record<string, LookbackFeatures>>;
}

interface RiskAssessment {
  readonly caseId: string;
  readonly decisionBlock: number;
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly holders: { readonly status: RiskStatus };
  readonly liquidity: { readonly status: RiskStatus };
  readonly evidenceSourceBlocks: readonly number[];
}

interface AfterGasOutcome {
  readonly entryCaseId: string;
  readonly split: EvaluationSplit;
  readonly horizonKey: string;
  readonly targetExitAt: number;
  readonly observedExitAt: number | null;
  readonly requestedUsdE8: string;
  readonly netPnlUsdE8: string | null;
  readonly netReturnBps: number | null;
}

export interface JoinedEvaluationRow {
  readonly caseId: string;
  readonly decisionAt: number;
  readonly decisionBlockNumber: number;
  readonly split: EvaluationSplit;
  readonly horizonKey: string;
  readonly targetExitAt: number;
  readonly observedExitAt: number | null;
  readonly requestedUsdE8: string;
  readonly netPnlUsdE8: string | null;
  readonly netReturnBps: number | null;
  readonly holderStatus: RiskStatus;
  readonly liquidityStatus: RiskStatus;
  readonly lookbacks: Readonly<Record<string, LookbackFeatures>>;
}

export interface BootstrapInterval {
  readonly confidenceLevel: number;
  readonly lower: number;
  readonly upper: number;
  readonly samples: number;
}

export interface EvaluationStatistics {
  readonly eligibleCount: number;
  readonly resolvedCount: number;
  readonly unresolvedCount: number;
  readonly winCount: number;
  readonly winRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly medianNetReturnBps: number | null;
  readonly minimumNetReturnBps: number | null;
  readonly maximumNetReturnBps: number | null;
  readonly totalNetPnlUsdE8: string;
  readonly meanNetReturnBootstrapCi: BootstrapInterval | null;
  readonly verdict: SplitVerdict;
  readonly insufficientSampleReason: string | null;
}

export interface TrainingPolicyEvaluation {
  readonly policy: ResearchPolicy;
  readonly statistics: EvaluationStatistics;
  readonly objectiveValue: number | null;
  readonly selectable: boolean;
}

export interface FrozenPolicyEvaluation {
  readonly policy: ResearchPolicy;
  readonly splits: Readonly<Record<EvaluationSplit, EvaluationStatistics>>;
}

export interface ResearchEvaluationReport {
  readonly schemaVersion: 1;
  readonly horizonKey: string;
  readonly methodology: {
    readonly featureObservationWindow: "[decisionAt - lookbackMs, decisionAt)";
    readonly outcomeUnit: "one case at one frozen horizon";
    readonly policySelection: "train only";
    readonly splitEnforcement: "strict chronological train before validation before test";
    readonly returnHandling: "exact after-gas values; returns below -100% are retained without flooring";
    readonly profitabilityVerdict: string;
  };
  readonly inputMetadata: {
    readonly featureCaseCount: number;
    readonly riskAssessmentCount: number;
    readonly selectedHorizonOutcomeCount: number;
    readonly afterGasEffectiveGasPriceMultiplierBps: number;
  };
  readonly coverage: {
    readonly joinedCount: number;
    readonly joinedBySplit: Readonly<Record<EvaluationSplit, number>>;
    readonly outcomeMissingFeatureCaseIds: readonly string[];
    readonly outcomeMissingRiskCaseIds: readonly string[];
    readonly featureAndRiskMissingOutcomeCaseIds: readonly string[];
  };
  readonly trainingSelection: {
    readonly objective: SelectionObjective;
    readonly minimumResolvedSamples: number;
    readonly bootstrap: ResearchEvaluationConfig["bootstrap"];
    readonly candidates: readonly TrainingPolicyEvaluation[];
    readonly selectedPolicyId: string | null;
    readonly verdict: "selected" | "insufficient_train_sample";
  };
  readonly frozenEvaluation: FrozenPolicyEvaluation | null;
  readonly overallVerdict: "positive_after_cost_edge" | "no_positive_after_cost_edge" | "insufficient_sample";
  readonly overallVerdictReason: string;
}

interface ParsedArtifacts {
  readonly features: readonly FeatureCase[];
  readonly risks: readonly RiskAssessment[];
  readonly outcomes: readonly AfterGasOutcome[];
  readonly featureObservationWindow: string;
  readonly effectiveGasPriceMultiplierBps: number;
}

const SPLITS: readonly EvaluationSplit[] = ["train", "validation", "test"];
const SPLIT_ORDER: Readonly<Record<EvaluationSplit, number>> = { train: 0, validation: 1, test: 2 };
const RISK_STATUSES: readonly RiskStatus[] = ["pass", "veto", "unknown"];

export function evaluateResearchArtifacts(input: {
  readonly featureArtifact: unknown;
  readonly riskArtifact: unknown;
  readonly afterGasArtifact: unknown;
  readonly config: ResearchEvaluationConfig;
}): ResearchEvaluationReport {
  const config = validateConfig(input.config);
  const artifacts = parseArtifacts(input.featureArtifact, input.riskArtifact, input.afterGasArtifact, config.horizonKey);
  if (artifacts.featureObservationWindow !== "[decisionAt - lookbackMs, decisionAt)") {
    throw new Error(`Feature artifact has unsafe observation window: ${artifacts.featureObservationWindow}`);
  }

  const { rows, coverage } = joinArtifacts(artifacts, config);
  enforceChronologicalSplits(rows);
  const trainingSelection = selectPolicyFromTrain(rows, config);
  const selected = trainingSelection.find((candidate) => candidate.selectable);
  const frozenEvaluation = selected === undefined
    ? null
    : evaluateFrozenPolicy(rows, selected.policy, config);
  const overall = overallVerdict(frozenEvaluation);

  return {
    schemaVersion: 1,
    horizonKey: config.horizonKey,
    methodology: {
      featureObservationWindow: "[decisionAt - lookbackMs, decisionAt)",
      outcomeUnit: "one case at one frozen horizon",
      policySelection: "train only",
      splitEnforcement: "strict chronological train before validation before test",
      returnHandling: "exact after-gas values; returns below -100% are retained without flooring",
      profitabilityVerdict: "Validation and test must both have sufficient samples and bootstrap lower mean-return bounds above zero.",
    },
    inputMetadata: {
      featureCaseCount: artifacts.features.length,
      riskAssessmentCount: artifacts.risks.length,
      selectedHorizonOutcomeCount: artifacts.outcomes.length,
      afterGasEffectiveGasPriceMultiplierBps: artifacts.effectiveGasPriceMultiplierBps,
    },
    coverage,
    trainingSelection: {
      objective: config.selectionObjective,
      minimumResolvedSamples: config.minimumResolvedSamplesPerSplit,
      bootstrap: config.bootstrap,
      candidates: trainingSelection,
      selectedPolicyId: selected?.policy.id ?? null,
      verdict: selected === undefined ? "insufficient_train_sample" : "selected",
    },
    frozenEvaluation,
    overallVerdict: overall.verdict,
    overallVerdictReason: overall.reason,
  };
}

/**
 * Selects and orders policies using train rows only. The first selectable row
 * is the frozen policy; validation and test rows are never read here.
 */
export function selectPolicyFromTrain(
  rows: readonly JoinedEvaluationRow[],
  config: ResearchEvaluationConfig,
): readonly TrainingPolicyEvaluation[] {
  const validated = validateConfig(config);
  const trainRows = rows.filter((row) => row.split === "train");
  const candidates = validated.policies.map((policy): TrainingPolicyEvaluation => {
    const statistics = summarizeRows(
      trainRows.filter((row) => policyMatches(row, policy)),
      validated,
      `${policy.id}:train`,
    );
    const objectiveValue = statistics.verdict === "insufficient_sample"
      ? null
      : validated.selectionObjective === "mean_net_return_bps"
        ? statistics.meanNetReturnBps
        : statistics.meanNetReturnBootstrapCi?.lower ?? null;
    return { policy, statistics, objectiveValue, selectable: objectiveValue !== null };
  });
  candidates.sort(compareTrainingCandidates);
  return candidates;
}

/** Evaluates an already frozen policy without selecting or changing it. */
export function evaluateFrozenPolicy(
  rows: readonly JoinedEvaluationRow[],
  policy: ResearchPolicy,
  config: ResearchEvaluationConfig,
): FrozenPolicyEvaluation {
  const validated = validateConfig(config);
  validatePolicy(policy, "policy");
  return {
    policy,
    splits: Object.fromEntries(SPLITS.map((split) => [
      split,
      summarizeRows(
        rows.filter((row) => row.split === split && policyMatches(row, policy)),
        validated,
        `${policy.id}:${split}`,
      ),
    ])) as Record<EvaluationSplit, EvaluationStatistics>,
  };
}

export function enforceChronologicalSplits(rows: readonly JoinedEvaluationRow[]): void {
  const ordered = [...rows].sort((left, right) => left.decisionAt - right.decisionAt || left.caseId.localeCompare(right.caseId));
  let previousOrder = -1;
  for (const row of ordered) {
    const currentOrder = SPLIT_ORDER[row.split];
    if (currentOrder < previousOrder) {
      throw new Error(`Chronological split violation at ${row.caseId}: ${row.split} appears after a later split`);
    }
    previousOrder = currentOrder;
  }
  for (let earlierIndex = 0; earlierIndex < SPLITS.length - 1; earlierIndex += 1) {
    for (let laterIndex = earlierIndex + 1; laterIndex < SPLITS.length; laterIndex += 1) {
      const earlierSplit = SPLITS[earlierIndex]!;
      const laterSplit = SPLITS[laterIndex]!;
      const earlier = rows.filter((row) => row.split === earlierSplit);
      const later = rows.filter((row) => row.split === laterSplit);
      if (earlier.length === 0 || later.length === 0) continue;
      const earlierMax = Math.max(...earlier.map((row) => row.decisionAt));
      const laterMin = Math.min(...later.map((row) => row.decisionAt));
      if (earlierMax >= laterMin) {
        throw new Error(`${earlierSplit} decision times must be strictly before ${laterSplit} decision times`);
      }
    }
  }
}

function joinArtifacts(
  artifacts: ParsedArtifacts,
  config: ResearchEvaluationConfig,
): {
  readonly rows: readonly JoinedEvaluationRow[];
  readonly coverage: ResearchEvaluationReport["coverage"];
} {
  const features = uniqueByCaseId(artifacts.features, "feature");
  const risks = uniqueByCaseId(artifacts.risks, "risk assessment");
  const outcomes = uniqueByCaseId(artifacts.outcomes, `after-gas ${config.horizonKey} outcome`, "entryCaseId");
  const outcomeMissingFeatureCaseIds: string[] = [];
  const outcomeMissingRiskCaseIds: string[] = [];
  const rows: JoinedEvaluationRow[] = [];

  for (const outcome of artifacts.outcomes) {
    const feature = features.get(outcome.entryCaseId);
    const risk = risks.get(outcome.entryCaseId);
    if (feature === undefined) outcomeMissingFeatureCaseIds.push(outcome.entryCaseId);
    if (risk === undefined) outcomeMissingRiskCaseIds.push(outcome.entryCaseId);
    if (feature === undefined || risk === undefined) continue;
    validateJoinedRow(feature, risk, outcome, config);
    rows.push({
      caseId: outcome.entryCaseId,
      decisionAt: feature.decisionAt,
      decisionBlockNumber: feature.decisionBlockNumber,
      split: outcome.split,
      horizonKey: outcome.horizonKey,
      targetExitAt: outcome.targetExitAt,
      observedExitAt: outcome.observedExitAt,
      requestedUsdE8: outcome.requestedUsdE8,
      netPnlUsdE8: outcome.netPnlUsdE8,
      netReturnBps: outcome.netReturnBps,
      holderStatus: risk.holders.status,
      liquidityStatus: risk.liquidity.status,
      lookbacks: feature.lookbacks,
    });
  }

  const outcomeIds = new Set(artifacts.outcomes.map((outcome) => outcome.entryCaseId));
  const featureAndRiskMissingOutcomeCaseIds = [...features.keys()]
    .filter((caseId) => risks.has(caseId) && !outcomeIds.has(caseId))
    .sort();
  rows.sort((left, right) => left.decisionAt - right.decisionAt || left.caseId.localeCompare(right.caseId));
  return {
    rows,
    coverage: {
      joinedCount: rows.length,
      joinedBySplit: Object.fromEntries(SPLITS.map((split) => [split, rows.filter((row) => row.split === split).length])) as Record<EvaluationSplit, number>,
      outcomeMissingFeatureCaseIds: uniqueSorted(outcomeMissingFeatureCaseIds),
      outcomeMissingRiskCaseIds: uniqueSorted(outcomeMissingRiskCaseIds),
      featureAndRiskMissingOutcomeCaseIds,
    },
  };
}

function validateJoinedRow(
  feature: FeatureCase,
  risk: RiskAssessment,
  outcome: AfterGasOutcome,
  config: ResearchEvaluationConfig,
): void {
  if (feature.decisionBlockNumber !== risk.decisionBlock) {
    throw new Error(`${feature.caseId}: risk decision block ${risk.decisionBlock} does not match feature block ${feature.decisionBlockNumber}`);
  }
  if (addressKey(feature.candidatePoolAddress) !== addressKey(risk.poolAddress)) {
    throw new Error(`${feature.caseId}: risk pool does not match feature pool`);
  }
  if (addressKey(feature.candidateTokenAddress) !== addressKey(risk.tokenAddress)) {
    throw new Error(`${feature.caseId}: risk token does not match feature token`);
  }
  const futureEvidenceBlock = risk.evidenceSourceBlocks.find((sourceBlock) => sourceBlock > risk.decisionBlock);
  if (futureEvidenceBlock !== undefined) {
    throw new Error(`${feature.caseId}: risk evidence block ${futureEvidenceBlock} is after decision block ${risk.decisionBlock}`);
  }
  if (outcome.horizonKey !== config.horizonKey) throw new Error(`${feature.caseId}: unexpected outcome horizon`);
  if (outcome.targetExitAt <= feature.decisionAt) throw new Error(`${feature.caseId}: target exit is not after the decision time`);
  if (outcome.observedExitAt !== null && outcome.observedExitAt < outcome.targetExitAt) {
    throw new Error(`${feature.caseId}: observed exit predates the frozen target time`);
  }
  for (const policy of config.policies) {
    if (feature.lookbacks[policy.lookbackKey] === undefined) {
      throw new Error(`${feature.caseId}: missing configured lookback ${policy.lookbackKey}`);
    }
  }
  if ((outcome.netPnlUsdE8 === null) !== (outcome.netReturnBps === null)) {
    throw new Error(`${feature.caseId}: net PnL and net return must both be resolved or unresolved`);
  }
  if (outcome.netPnlUsdE8 !== null && outcome.netReturnBps !== null) {
    const expectedReturn = BigInt(outcome.netPnlUsdE8) * 10_000n / BigInt(outcome.requestedUsdE8);
    if (expectedReturn !== BigInt(outcome.netReturnBps)) {
      throw new Error(`${feature.caseId}: netReturnBps is inconsistent with exact net PnL and requested notional`);
    }
  }
}

function policyMatches(row: JoinedEvaluationRow, policy: ResearchPolicy): boolean {
  if (!policy.allowedHolderStatuses.includes(row.holderStatus)) return false;
  if (!policy.allowedLiquidityStatuses.includes(row.liquidityStatus)) return false;
  const lookback = row.lookbacks[policy.lookbackKey];
  if (lookback === undefined) throw new Error(`${row.caseId}: missing lookback ${policy.lookbackKey}`);
  if (policy.maximumQuoteFlowRank !== null
    && (lookback.candidateRankByQuoteFlow === null || lookback.candidateRankByQuoteFlow > policy.maximumQuoteFlowRank)) return false;
  if (lookback.candidate.activityCount < policy.minimumActivityCount) return false;
  if (policy.minimumBuyFlowShareBps !== null
    && (lookback.candidate.buyFlowShareBps === null || lookback.candidate.buyFlowShareBps < policy.minimumBuyFlowShareBps)) return false;
  if (policy.requireLeader && !lookback.candidateIsLeader) return false;
  return true;
}

function summarizeRows(
  rows: readonly JoinedEvaluationRow[],
  config: ResearchEvaluationConfig,
  bootstrapContext: string,
): EvaluationStatistics {
  const resolved = rows.filter((row): row is JoinedEvaluationRow & { netPnlUsdE8: string; netReturnBps: number } =>
    row.netPnlUsdE8 !== null && row.netReturnBps !== null);
  const returns = resolved.map((row) => row.netReturnBps).sort((left, right) => left - right);
  const totalPnl = resolved.reduce((total, row) => total + BigInt(row.netPnlUsdE8), 0n);
  const meanReturn = mean(returns);
  const interval = returns.length < 2
    ? null
    : bootstrapMeanInterval(returns, config.bootstrap, `${config.bootstrap.seed}:${bootstrapContext}`);
  const insufficient = resolved.length < config.minimumResolvedSamplesPerSplit;
  const positive = !insufficient && interval !== null && interval.lower > 0 && totalPnl > 0n;
  return {
    eligibleCount: rows.length,
    resolvedCount: resolved.length,
    unresolvedCount: rows.length - resolved.length,
    winCount: resolved.filter((row) => BigInt(row.netPnlUsdE8) > 0n).length,
    winRate: resolved.length === 0 ? null : resolved.filter((row) => BigInt(row.netPnlUsdE8) > 0n).length / resolved.length,
    meanNetReturnBps: meanReturn,
    medianNetReturnBps: median(returns),
    minimumNetReturnBps: returns[0] ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
    totalNetPnlUsdE8: totalPnl.toString(),
    meanNetReturnBootstrapCi: interval,
    verdict: insufficient ? "insufficient_sample" : positive ? "positive_after_cost_edge" : "no_positive_after_cost_edge",
    insufficientSampleReason: insufficient
      ? `resolved sample count ${resolved.length} is below required minimum ${config.minimumResolvedSamplesPerSplit}`
      : null,
  };
}

function bootstrapMeanInterval(
  values: readonly number[],
  options: ResearchEvaluationConfig["bootstrap"],
  seed: string,
): BootstrapInterval {
  const random = xorshift32(fnv1a(seed));
  const means: number[] = [];
  for (let sample = 0; sample < options.samples; sample += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) {
      total += values[Math.floor(random() * values.length)]!;
    }
    means.push(total / values.length);
  }
  means.sort((left, right) => left - right);
  const alpha = (1 - options.confidenceLevel) / 2;
  return {
    confidenceLevel: options.confidenceLevel,
    lower: roundDecimal(percentile(means, alpha), 6),
    upper: roundDecimal(percentile(means, 1 - alpha), 6),
    samples: options.samples,
  };
}

function compareTrainingCandidates(left: TrainingPolicyEvaluation, right: TrainingPolicyEvaluation): number {
  if (left.selectable !== right.selectable) return left.selectable ? -1 : 1;
  if (left.objectiveValue !== null && right.objectiveValue !== null && left.objectiveValue !== right.objectiveValue) {
    return right.objectiveValue - left.objectiveValue;
  }
  const leftMean = left.statistics.meanNetReturnBps ?? Number.NEGATIVE_INFINITY;
  const rightMean = right.statistics.meanNetReturnBps ?? Number.NEGATIVE_INFINITY;
  if (leftMean !== rightMean) return rightMean - leftMean;
  const leftMedian = left.statistics.medianNetReturnBps ?? Number.NEGATIVE_INFINITY;
  const rightMedian = right.statistics.medianNetReturnBps ?? Number.NEGATIVE_INFINITY;
  if (leftMedian !== rightMedian) return rightMedian - leftMedian;
  if (left.statistics.resolvedCount !== right.statistics.resolvedCount) {
    return right.statistics.resolvedCount - left.statistics.resolvedCount;
  }
  return left.policy.id.localeCompare(right.policy.id);
}

function overallVerdict(evaluation: FrozenPolicyEvaluation | null): {
  readonly verdict: ResearchEvaluationReport["overallVerdict"];
  readonly reason: string;
} {
  if (evaluation === null) {
    return { verdict: "insufficient_sample", reason: "No candidate policy met the train sample requirement." };
  }
  const holdouts = [evaluation.splits.validation, evaluation.splits.test];
  if (holdouts.some((summary) => summary.verdict === "insufficient_sample")) {
    return { verdict: "insufficient_sample", reason: "At least one chronological holdout has insufficient resolved samples." };
  }
  if (holdouts.every((summary) => summary.verdict === "positive_after_cost_edge")) {
    return { verdict: "positive_after_cost_edge", reason: "Both validation and test have positive lower bootstrap bounds after costs." };
  }
  return { verdict: "no_positive_after_cost_edge", reason: "The frozen train-selected policy did not show positive after-cost evidence in both holdouts." };
}

function parseArtifacts(
  featureArtifact: unknown,
  riskArtifact: unknown,
  afterGasArtifact: unknown,
  horizonKey: string,
): ParsedArtifacts {
  const featureRoot = object(featureArtifact, "feature artifact");
  const riskRoot = object(riskArtifact, "risk artifact");
  const gasRoot = object(afterGasArtifact, "after-gas artifact");
  const featureMethodology = object(featureRoot.methodology, "feature artifact methodology");
  const featureObservationWindow = stringValue(featureMethodology.observationWindow, "feature observation window");
  const features = array(featureRoot.cases, "feature cases").map(parseFeatureCase);
  const risks = array(riskRoot.assessments, "risk assessments").map(parseRiskAssessment);
  const allOutcomes = array(gasRoot.outcomes, "after-gas outcomes");
  const outcomes = allOutcomes
    .filter((value) => object(value, "after-gas outcome").horizonKey === horizonKey)
    .map(parseAfterGasOutcome);
  const effectiveGasPriceMultiplierBps = safeInteger(
    gasRoot.effectiveGasPriceMultiplierBps,
    "effectiveGasPriceMultiplierBps",
    1,
  );
  return { features, risks, outcomes, featureObservationWindow, effectiveGasPriceMultiplierBps };
}

function parseFeatureCase(value: unknown, index: number): FeatureCase {
  const row = object(value, `feature cases[${index}]`);
  const lookbackRoot = object(row.lookbacks, `feature cases[${index}].lookbacks`);
  const lookbacks = Object.fromEntries(Object.entries(lookbackRoot).map(([key, candidate]) => {
    const lookback = object(candidate, `feature cases[${index}].lookbacks.${key}`);
    const features = object(lookback.candidate, `feature cases[${index}].lookbacks.${key}.candidate`);
    return [key, {
      candidateRankByQuoteFlow: nullableSafeInteger(lookback.candidateRankByQuoteFlow, `${key}.candidateRankByQuoteFlow`, 1),
      candidateIsLeader: booleanValue(lookback.candidateIsLeader, `${key}.candidateIsLeader`),
      candidate: {
        activityCount: safeInteger(features.activityCount, `${key}.activityCount`, 0),
        buyFlowShareBps: nullableSafeInteger(features.buyFlowShareBps, `${key}.buyFlowShareBps`, 0, 10_000),
      },
    } satisfies LookbackFeatures];
  }));
  return {
    caseId: stringValue(row.caseId, `feature cases[${index}].caseId`),
    decisionAt: safeInteger(row.decisionAt, `feature cases[${index}].decisionAt`, 0),
    decisionBlockNumber: safeInteger(row.decisionBlockNumber, `feature cases[${index}].decisionBlockNumber`, 1),
    candidatePoolAddress: stringValue(row.candidatePoolAddress, `feature cases[${index}].candidatePoolAddress`),
    candidateTokenAddress: stringValue(row.candidateTokenAddress, `feature cases[${index}].candidateTokenAddress`),
    lookbacks,
  };
}

function parseRiskAssessment(value: unknown, index: number): RiskAssessment {
  const row = object(value, `risk assessments[${index}]`);
  const holders = object(row.holders, `risk assessments[${index}].holders`);
  const liquidity = object(row.liquidity, `risk assessments[${index}].liquidity`);
  const evidenceSourceBlocks = [
    "holderSnapshot",
    "liquiditySnapshot",
    "directV3PositionSnapshot",
    "v3NftControlSnapshot",
  ].flatMap((field) => {
    if (row[field] === undefined || row[field] === null) return [];
    const evidence = object(row[field], `risk assessments[${index}].${field}`);
    return [safeInteger(evidence.sourceBlock, `risk assessments[${index}].${field}.sourceBlock`, 1)];
  });
  return {
    caseId: stringValue(row.caseId, `risk assessments[${index}].caseId`),
    decisionBlock: safeInteger(row.decisionBlock, `risk assessments[${index}].decisionBlock`, 1),
    poolAddress: stringValue(row.poolAddress, `risk assessments[${index}].poolAddress`),
    tokenAddress: stringValue(row.tokenAddress, `risk assessments[${index}].tokenAddress`),
    holders: { status: riskStatus(holders.status, `risk assessments[${index}].holders.status`) },
    liquidity: { status: riskStatus(liquidity.status, `risk assessments[${index}].liquidity.status`) },
    evidenceSourceBlocks,
  };
}

function parseAfterGasOutcome(value: unknown, index: number): AfterGasOutcome {
  const row = object(value, `after-gas outcomes[${index}]`);
  const netPnlUsdE8 = nullableIntegerString(row.netPnlUsdE8, `after-gas outcomes[${index}].netPnlUsdE8`);
  const netReturnBps = row.netReturnBps === null
    ? null
    : safeInteger(row.netReturnBps, `after-gas outcomes[${index}].netReturnBps`);
  return {
    entryCaseId: stringValue(row.entryCaseId, `after-gas outcomes[${index}].entryCaseId`),
    split: split(row.split, `after-gas outcomes[${index}].split`),
    horizonKey: stringValue(row.horizonKey, `after-gas outcomes[${index}].horizonKey`),
    targetExitAt: safeInteger(row.targetExitAt, `after-gas outcomes[${index}].targetExitAt`, 0),
    observedExitAt: row.observedExitAt === null
      ? null
      : safeInteger(row.observedExitAt, `after-gas outcomes[${index}].observedExitAt`, 0),
    requestedUsdE8: positiveIntegerString(row.requestedUsdE8, `after-gas outcomes[${index}].requestedUsdE8`),
    netPnlUsdE8,
    netReturnBps,
  };
}

function validateConfig(config: ResearchEvaluationConfig): ResearchEvaluationConfig {
  const value = object(config, "evaluation config") as unknown as ResearchEvaluationConfig;
  stringValue(value.horizonKey, "config.horizonKey");
  safeInteger(value.minimumResolvedSamplesPerSplit, "config.minimumResolvedSamplesPerSplit", 1);
  if (value.selectionObjective !== "mean_net_return_bps" && value.selectionObjective !== "bootstrap_lower_mean_net_return_bps") {
    throw new TypeError("config.selectionObjective is invalid");
  }
  const bootstrap = object(value.bootstrap, "config.bootstrap") as unknown as ResearchEvaluationConfig["bootstrap"];
  safeInteger(bootstrap.samples, "config.bootstrap.samples", 100, 100_000);
  if (typeof bootstrap.confidenceLevel !== "number" || !Number.isFinite(bootstrap.confidenceLevel)
    || bootstrap.confidenceLevel < 0.8 || bootstrap.confidenceLevel >= 1) {
    throw new RangeError("config.bootstrap.confidenceLevel must be in [0.8, 1)");
  }
  stringValue(bootstrap.seed, "config.bootstrap.seed");
  if (!Array.isArray(value.policies) || value.policies.length === 0) throw new TypeError("config.policies must not be empty");
  const ids = new Set<string>();
  value.policies.forEach((policy, index) => {
    validatePolicy(policy, `config.policies[${index}]`);
    if (ids.has(policy.id)) throw new TypeError(`Duplicate policy id: ${policy.id}`);
    ids.add(policy.id);
  });
  return value;
}

function validatePolicy(policy: ResearchPolicy, field: string): void {
  object(policy, field);
  stringValue(policy.id, `${field}.id`);
  stringValue(policy.lookbackKey, `${field}.lookbackKey`);
  nullableSafeInteger(policy.maximumQuoteFlowRank, `${field}.maximumQuoteFlowRank`, 1);
  safeInteger(policy.minimumActivityCount, `${field}.minimumActivityCount`, 0);
  nullableSafeInteger(policy.minimumBuyFlowShareBps, `${field}.minimumBuyFlowShareBps`, 0, 10_000);
  booleanValue(policy.requireLeader, `${field}.requireLeader`);
  validateRiskStatuses(policy.allowedHolderStatuses, `${field}.allowedHolderStatuses`);
  validateRiskStatuses(policy.allowedLiquidityStatuses, `${field}.allowedLiquidityStatuses`);
}

function validateRiskStatuses(value: readonly RiskStatus[], field: string): void {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${field} must not be empty`);
  const seen = new Set<RiskStatus>();
  for (const item of value) {
    const status = riskStatus(item, field);
    if (seen.has(status)) throw new TypeError(`${field} contains duplicate ${status}`);
    seen.add(status);
  }
}

function uniqueByCaseId<T extends object>(
  values: readonly T[],
  label: string,
  field: "caseId" | "entryCaseId" = "caseId",
): ReadonlyMap<string, T> {
  const result = new Map<string, T>();
  for (const value of values) {
    const caseId = (value as Record<string, unknown>)[field];
    if (typeof caseId !== "string") throw new TypeError(`${label} is missing ${field}`);
    if (result.has(caseId)) throw new Error(`Duplicate ${label} for ${caseId}`);
    result.set(caseId, value);
  }
  return result;
}

function percentile(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) throw new RangeError("Cannot compute percentile of an empty sample");
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const weight = position - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length;
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function roundDecimal(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0 || 0x9e3779b9;
}

function xorshift32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function addressKey(value: string): string {
  return value.toLowerCase();
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  return value;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${field} must be boolean`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum?: number, maximum?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new TypeError(`${field} must be a safe integer`);
  if (minimum !== undefined && value < minimum) throw new RangeError(`${field} must be at least ${minimum}`);
  if (maximum !== undefined && value > maximum) throw new RangeError(`${field} must be at most ${maximum}`);
  return value;
}

function nullableSafeInteger(value: unknown, field: string, minimum?: number, maximum?: number): number | null {
  return value === null ? null : safeInteger(value, field, minimum, maximum);
}

function nullableIntegerString(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^-?\d+$/u.test(value)) throw new TypeError(`${field} must be an integer string or null`);
  return value;
}

function positiveIntegerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d+$/u.test(value) || BigInt(value) <= 0n) {
    throw new TypeError(`${field} must be a positive integer string`);
  }
  return value;
}

function split(value: unknown, field: string): EvaluationSplit {
  if (value !== "train" && value !== "validation" && value !== "test") throw new TypeError(`${field} is invalid`);
  return value;
}

function riskStatus(value: unknown, field: string): RiskStatus {
  if (!RISK_STATUSES.includes(value as RiskStatus)) throw new TypeError(`${field} is invalid`);
  return value as RiskStatus;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
}

function main(): void {
  const [featurePath, riskPath, afterGasPath, configPath, outputPath] = process.argv.slice(2);
  if (featurePath === undefined || riskPath === undefined || afterGasPath === undefined
    || configPath === undefined || outputPath === undefined) {
    throw new Error("Usage: evaluate-cohort <features.json> <risk.json> <after-gas.json> <config.json> <output.json>");
  }
  const report = evaluateResearchArtifacts({
    featureArtifact: readJson(featurePath),
    riskArtifact: readJson(riskPath),
    afterGasArtifact: readJson(afterGasPath),
    config: readJson(configPath) as ResearchEvaluationConfig,
  });
  writeJsonAtomic(resolve(outputPath), report);
  process.stdout.write(`${JSON.stringify({
    outputPath: resolve(outputPath),
    horizonKey: report.horizonKey,
    joinedCount: report.coverage.joinedCount,
    selectedPolicyId: report.trainingSelection.selectedPolicyId,
    overallVerdict: report.overallVerdict,
  })}\n`);
}

if (process.argv[1]?.endsWith("/research/evaluate-cohort.js")) main();
