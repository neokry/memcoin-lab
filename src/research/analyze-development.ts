import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";

export const DEVELOPMENT_ANALYSIS_LABEL = "exploratory/development-only" as const;
const FEATURE_OBSERVATION_WINDOW = "[decisionAt - lookbackMs, decisionAt)" as const;
const TOTAL_LOSS_RETURN_BPS = -10_000 as const;
const RISK_STATUSES = ["pass", "veto", "unknown"] as const;
const ENTRY_EXECUTION_STATUSES = [
  "complete",
  "unsupported_quote_funding",
  "invalid_deployment",
  "setup_failed",
  "quote_approval_failed",
  "buy_reverted",
  "zero_buy_output",
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
] as const;

export type DevelopmentHorizon = "m5" | "h1" | "h6";
export type DevelopmentRiskStatus = typeof RISK_STATUSES[number];
export type DevelopmentOpportunityStatus =
  | "resolved_trade"
  | "no_trade_policy_veto"
  | "no_trade_holder_veto"
  | "no_trade_liquidity_veto"
  | "no_trade_execution_veto"
  | "unresolved_holder_measurement"
  | "unresolved_liquidity_measurement"
  | "unresolved_entry_measurement"
  | "unresolved_outcome_measurement";

const OPPORTUNITY_STATUSES: readonly DevelopmentOpportunityStatus[] = [
  "resolved_trade",
  "no_trade_policy_veto",
  "no_trade_holder_veto",
  "no_trade_liquidity_veto",
  "no_trade_execution_veto",
  "unresolved_holder_measurement",
  "unresolved_liquidity_measurement",
  "unresolved_entry_measurement",
  "unresolved_outcome_measurement",
];

const EXECUTION_VETO_STATUSES = new Set([
  "buy_reverted",
  "zero_buy_output",
  "sell_reverted",
  "zero_sell_output",
]);

export interface DevelopmentPolicy {
  readonly id: string;
  readonly lookbackKey: string;
  readonly minimumActivityCount: number;
  readonly minimumBuyFlowShareBps: number | null;
  readonly maximumQuoteFlowRank: number | null;
  readonly requireLeader: boolean;
}

export interface DevelopmentPeriodConfig {
  readonly id: string;
  readonly startAt: number;
  readonly endAt: number;
  readonly expectedCount: number;
}

export interface DevelopmentAnalysisConfig {
  readonly schemaVersion: 3;
  readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
  readonly expectedCohortSize: number;
  readonly requiredEffectiveGasPriceMultiplierBps: 20_000;
  readonly horizons: readonly DevelopmentHorizon[];
  readonly periods: readonly DevelopmentPeriodConfig[];
  readonly bootstrap: {
    readonly samples: number;
    readonly confidenceLevel: number;
    readonly seed: string;
  };
  readonly execution: {
    readonly maximumRoundTripLossBps: number;
  };
  readonly selection: {
    readonly criterion: "stability_flag";
  };
  readonly policies: readonly DevelopmentPolicy[];
}

interface LookbackFeatures {
  readonly candidateRankByQuoteFlow: number | null;
  readonly candidateIsLeader: boolean;
  readonly activityCount: number;
  readonly buyFlowShareBps: number | null;
}

interface FeatureCase {
  readonly caseId: string;
  readonly decisionAt: number;
  readonly decisionBlockNumber: number;
  readonly candidatePoolAddress: string;
  readonly candidateTokenAddress: string;
  readonly quoteAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly lookbacks: Readonly<Record<string, LookbackFeatures>>;
}

interface RiskAssessment {
  readonly caseId: string;
  readonly decisionBlock: number;
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly holderStatus: DevelopmentRiskStatus;
  readonly liquidityStatus: DevelopmentRiskStatus;
  readonly evidenceSourceBlocks: readonly number[];
}

interface EntryExecution {
  readonly caseId: string;
  readonly blockNumber: number;
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly quoteAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly entryAt: number;
  readonly sourcePeriodLabel: string;
  readonly notionalUsdE8: string;
  readonly status: string;
  readonly roundTripReturnBps: number | null;
  readonly roundTripLossBps: number | null;
}

interface AfterGasOutcome {
  readonly entryCaseId: string;
  readonly sourcePeriodLabel: string;
  readonly horizonKey: DevelopmentHorizon;
  readonly targetExitAt: number;
  readonly observedExitAt: number | null;
  readonly requestedUsdE8: string;
  readonly entryExecutionStatus: string;
  readonly netPnlUsdE8: string | null;
  readonly netReturnBps: number | null;
}

interface JoinedCase {
  readonly feature: FeatureCase;
  readonly risk: RiskAssessment;
  readonly entry: EntryExecution;
  readonly periodId: string;
  readonly outcomes: Readonly<Record<DevelopmentHorizon, AfterGasOutcome>>;
}

interface OpportunityRow {
  readonly caseId: string;
  readonly periodId: string;
  readonly status: DevelopmentOpportunityStatus;
  readonly netPnlUsdE8: bigint | null;
  readonly netReturnBps: number | null;
}

export interface DevelopmentBootstrapInterval {
  readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
  readonly confidenceLevel: number;
  readonly lower: number;
  readonly upper: number;
  readonly samples: number;
}

export interface DevelopmentMetrics {
  readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
  readonly denominatorCount: number;
  readonly statusCounts: Readonly<Record<DevelopmentOpportunityStatus, number>>;
  readonly resolvedCount: number;
  readonly resolvedTradeCount: number;
  readonly resolvedNoTradeCount: number;
  readonly unresolvedCount: number;
  readonly winCount: number;
  readonly winRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly meanNetReturnBootstrapCi: DevelopmentBootstrapInterval | null;
  readonly medianNetReturnBps: number | null;
  readonly minimumNetReturnBps: number | null;
  readonly maximumNetReturnBps: number | null;
  readonly totalNetPnlUsdE8: string;
  readonly largestWinnerCaseId: string | null;
  readonly largestWinnerNetReturnBps: number | null;
  readonly largestWinnerNetPnlUsdE8: string | null;
  readonly leaveLargestWinnerOutMeanNetReturnBps: number | null;
  readonly topWinnerContributionToPositivePnl: number | null;
  readonly unresolvedAsTotalLoss: {
    readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
    readonly assumedReturnPerUnresolvedBps: -10_000;
    readonly meanNetReturnBps: number | null;
    readonly meanNetReturnBootstrapCi: DevelopmentBootstrapInterval | null;
  };
}

export interface DevelopmentPolicyHorizonEvaluation {
  readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
  readonly policy: DevelopmentPolicy;
  readonly horizonKey: DevelopmentHorizon;
  readonly periods: Readonly<Record<string, DevelopmentMetrics>>;
  readonly pooled: DevelopmentMetrics;
  readonly allPeriodsPositive: boolean;
  readonly allPeriodLowerConfidenceBoundsPositive: boolean;
  readonly stabilityFlag: boolean;
}

export interface DevelopmentAnalysisReport {
  readonly schemaVersion: 3;
  readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
  readonly title: "Historical cohort robustness analysis - exploratory/development-only";
  readonly disclaimer: string;
  readonly methodology: {
    readonly analysisUse: typeof DEVELOPMENT_ANALYSIS_LABEL;
    readonly exposedLabels: "ignored for inference; used only for cross-artifact identity checks";
    readonly opportunityDenominator: string;
    readonly unresolvedSensitivity: string;
    readonly outlierHandling: string;
    readonly featureObservationWindow: typeof FEATURE_OBSERVATION_WINDOW;
    readonly selectionMeaning: string;
  };
  readonly inputAccounting: {
    readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
    readonly featureCaseCount: number;
    readonly riskAssessmentCount: number;
    readonly entryExecutionCount: number;
    readonly afterGasOutcomeCount: number;
    readonly expectedCohortSize: number;
    readonly effectiveGasPriceMultiplierBps: number;
    readonly periodCounts: Readonly<Record<string, number>>;
  };
  readonly evaluations: readonly DevelopmentPolicyHorizonEvaluation[];
  readonly selection: {
    readonly analysisLabel: typeof DEVELOPMENT_ANALYSIS_LABEL;
    readonly criterion: "stability_flag";
    readonly status: "development_candidate_selected" | "no_candidate";
    readonly selectedPolicyId: string | null;
    readonly selectedHorizonKey: DevelopmentHorizon | null;
    readonly reason: string;
  };
  readonly productionVerdict: "not_applicable_development_only";
}

interface ParsedArtifacts {
  readonly features: readonly FeatureCase[];
  readonly risks: readonly RiskAssessment[];
  readonly entries: readonly EntryExecution[];
  readonly outcomes: readonly AfterGasOutcome[];
  readonly effectiveGasPriceMultiplierBps: number;
  readonly observationWindow: string;
}

const CONFIG_KEYS = [
  "schemaVersion",
  "analysisLabel",
  "expectedCohortSize",
  "requiredEffectiveGasPriceMultiplierBps",
  "horizons",
  "periods",
  "bootstrap",
  "execution",
  "selection",
  "policies",
] as const;
const PERIOD_KEYS = ["id", "startAt", "endAt", "expectedCount"] as const;
const BOOTSTRAP_KEYS = ["samples", "confidenceLevel", "seed"] as const;
const EXECUTION_KEYS = ["maximumRoundTripLossBps"] as const;
const SELECTION_KEYS = ["criterion"] as const;
const POLICY_KEYS = [
  "id",
  "lookbackKey",
  "minimumActivityCount",
  "minimumBuyFlowShareBps",
  "maximumQuoteFlowRank",
  "requireLeader",
] as const;

export function analyzeDevelopmentArtifacts(input: {
  readonly featureArtifact: unknown;
  readonly riskArtifact: unknown;
  readonly afterGasArtifact: unknown;
  readonly entryExecutionArtifact: unknown;
  readonly config: unknown;
}): DevelopmentAnalysisReport {
  const config = parseDevelopmentAnalysisConfig(input.config);
  const artifacts = parseArtifacts(input, config);
  if (artifacts.observationWindow !== FEATURE_OBSERVATION_WINDOW) {
    throw new Error(`Feature artifact has unsafe observation window: ${artifacts.observationWindow}`);
  }
  if (artifacts.effectiveGasPriceMultiplierBps !== config.requiredEffectiveGasPriceMultiplierBps) {
    throw new Error(
      `After-gas multiplier ${artifacts.effectiveGasPriceMultiplierBps} does not match required 2x gas multiplier ${config.requiredEffectiveGasPriceMultiplierBps}`,
    );
  }

  const joined = joinAndValidateArtifacts(artifacts, config);
  const periodCounts = Object.fromEntries(config.periods.map((period) => [
    period.id,
    joined.filter((row) => row.periodId === period.id).length,
  ]));
  const evaluations = config.policies.flatMap((policy) => config.horizons.map((horizonKey) =>
    evaluatePolicyHorizon(joined, policy, horizonKey, config)));
  const stable = evaluations.filter((evaluation) => evaluation.stabilityFlag).sort(compareCandidates);
  const selected = stable[0];

  return {
    schemaVersion: 3,
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    title: "Historical cohort robustness analysis - exploratory/development-only",
    disclaimer: "Development diagnostic only. Previously exposed chronological labels make this completed cohort ineligible as a holdout, confirmatory test, production policy, or production verdict.",
    methodology: {
      analysisUse: DEVELOPMENT_ANALYSIS_LABEL,
      exposedLabels: "ignored for inference; used only for cross-artifact identity checks",
      opportunityDenominator: "Every cohort case is retained. Feature-policy, holder, liquidity, and execution vetoes are resolved zero-return no-trades; measurement and infrastructure gaps remain unresolved.",
      unresolvedSensitivity: "Every unresolved opportunity is assigned a -10000 bps total loss in the pessimistic sensitivity.",
      outlierHandling: "Exact after-gas returns are not winsorized, capped, or floored; genuine values below -100 percent are retained.",
      featureObservationWindow: FEATURE_OBSERVATION_WINDOW,
      selectionMeaning: "A stability flag and any selected candidate are exploratory development diagnostics only, not a holdout result or production recommendation.",
    },
    inputAccounting: {
      analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
      featureCaseCount: artifacts.features.length,
      riskAssessmentCount: artifacts.risks.length,
      entryExecutionCount: artifacts.entries.length,
      afterGasOutcomeCount: artifacts.outcomes.length,
      expectedCohortSize: config.expectedCohortSize,
      effectiveGasPriceMultiplierBps: artifacts.effectiveGasPriceMultiplierBps,
      periodCounts,
    },
    evaluations,
    selection: {
      analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
      criterion: "stability_flag",
      status: selected === undefined ? "no_candidate" : "development_candidate_selected",
      selectedPolicyId: selected?.policy.id ?? null,
      selectedHorizonKey: selected?.horizonKey ?? null,
      reason: selected === undefined
        ? "No policy/horizon had a positive mean and bootstrap lower mean bound in every chronological development period."
        : "Selected deterministically from stability-flagged development diagnostics by pooled lower confidence bound, pooled mean, horizon, then policy id.",
    },
    productionVerdict: "not_applicable_development_only",
  };
}

export function parseDevelopmentAnalysisConfig(value: unknown): DevelopmentAnalysisConfig {
  const input = record(value, "Development analysis config");
  exactKeys(input, CONFIG_KEYS, "Development analysis config");
  if (input.schemaVersion !== 3) throw new TypeError("Development analysis config.schemaVersion must be 3");
  if (input.analysisLabel !== DEVELOPMENT_ANALYSIS_LABEL) {
    throw new TypeError(`Development analysis config.analysisLabel must be ${DEVELOPMENT_ANALYSIS_LABEL}`);
  }
  const expectedCohortSize = positiveSafeInteger(input.expectedCohortSize, "config.expectedCohortSize");
  if (input.requiredEffectiveGasPriceMultiplierBps !== 20_000) {
    throw new TypeError("config.requiredEffectiveGasPriceMultiplierBps must be exactly 20000");
  }
  if (!Array.isArray(input.horizons) || input.horizons.length === 0) {
    throw new TypeError("config.horizons must be a non-empty array");
  }
  const horizons = input.horizons.map((horizon, index) => developmentHorizon(horizon, `config.horizons[${index}]`));
  if (new Set(horizons).size !== horizons.length) throw new TypeError("config.horizons contains duplicates");
  if (!Array.isArray(input.periods) || input.periods.length === 0) throw new TypeError("config.periods must be non-empty");
  const periods = input.periods.map((value, index): DevelopmentPeriodConfig => {
    const period = record(value, `config.periods[${index}]`);
    exactKeys(period, PERIOD_KEYS, `config.periods[${index}]`);
    const startAt = nonNegativeSafeInteger(period.startAt, `config.periods[${index}].startAt`);
    const endAt = positiveSafeInteger(period.endAt, `config.periods[${index}].endAt`);
    if (endAt <= startAt) throw new RangeError(`config.periods[${index}].endAt must be after startAt`);
    return {
      id: developmentOnlyId(period.id, `config.periods[${index}].id`),
      startAt,
      endAt,
      expectedCount: positiveSafeInteger(period.expectedCount, `config.periods[${index}].expectedCount`),
    };
  });
  validatePeriods(periods, expectedCohortSize);

  const bootstrapInput = record(input.bootstrap, "config.bootstrap");
  exactKeys(bootstrapInput, BOOTSTRAP_KEYS, "config.bootstrap");
  const samples = safeIntegerInRange(bootstrapInput.samples, "config.bootstrap.samples", 100, 100_000);
  const confidenceLevel = finiteNumber(bootstrapInput.confidenceLevel, "config.bootstrap.confidenceLevel");
  if (confidenceLevel < 0.8 || confidenceLevel >= 1) {
    throw new RangeError("config.bootstrap.confidenceLevel must be in [0.8, 1)");
  }
  const bootstrap = {
    samples,
    confidenceLevel,
    seed: developmentOnlyId(bootstrapInput.seed, "config.bootstrap.seed"),
  };

  const executionInput = record(input.execution, "config.execution");
  exactKeys(executionInput, EXECUTION_KEYS, "config.execution");
  const execution = {
    maximumRoundTripLossBps: safeIntegerInRange(
      executionInput.maximumRoundTripLossBps,
      "config.execution.maximumRoundTripLossBps",
      0,
      10_000,
    ),
  };

  const selectionInput = record(input.selection, "config.selection");
  exactKeys(selectionInput, SELECTION_KEYS, "config.selection");
  if (selectionInput.criterion !== "stability_flag") {
    throw new TypeError("config.selection.criterion must be stability_flag");
  }

  if (!Array.isArray(input.policies) || input.policies.length === 0) throw new TypeError("config.policies must be non-empty");
  const policies = input.policies.map((value, index): DevelopmentPolicy => {
    const policy = record(value, `config.policies[${index}]`);
    exactKeys(policy, POLICY_KEYS, `config.policies[${index}]`);
    return {
      id: developmentOnlyId(policy.id, `config.policies[${index}].id`),
      lookbackKey: nonEmptyString(policy.lookbackKey, `config.policies[${index}].lookbackKey`),
      minimumActivityCount: nonNegativeSafeInteger(policy.minimumActivityCount, `config.policies[${index}].minimumActivityCount`),
      minimumBuyFlowShareBps: nullableSafeIntegerInRange(
        policy.minimumBuyFlowShareBps,
        `config.policies[${index}].minimumBuyFlowShareBps`,
        0,
        10_000,
      ),
      maximumQuoteFlowRank: nullableSafeIntegerInRange(
        policy.maximumQuoteFlowRank,
        `config.policies[${index}].maximumQuoteFlowRank`,
        1,
        Number.MAX_SAFE_INTEGER,
      ),
      requireLeader: booleanValue(policy.requireLeader, `config.policies[${index}].requireLeader`),
    };
  });
  if (new Set(policies.map((policy) => policy.id)).size !== policies.length) {
    throw new TypeError("config.policies contains duplicate ids");
  }

  return {
    schemaVersion: 3,
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    expectedCohortSize,
    requiredEffectiveGasPriceMultiplierBps: 20_000,
    horizons,
    periods,
    bootstrap,
    execution,
    selection: { criterion: "stability_flag" },
    policies,
  };
}

function parseArtifacts(
  input: {
    readonly featureArtifact: unknown;
    readonly riskArtifact: unknown;
    readonly afterGasArtifact: unknown;
    readonly entryExecutionArtifact: unknown;
  },
  config: DevelopmentAnalysisConfig,
): ParsedArtifacts {
  const featureRoot = record(input.featureArtifact, "Feature artifact");
  const featureMethodology = record(featureRoot.methodology, "Feature artifact methodology");
  const riskRoot = record(input.riskArtifact, "Risk artifact");
  const afterGasRoot = record(input.afterGasArtifact, "After-gas artifact");
  const entryRoot = record(input.entryExecutionArtifact, "Entry execution artifact");
  if (featureRoot.schemaVersion !== 1 || riskRoot.schemaVersion !== 1
    || afterGasRoot.schemaVersion !== 1 || entryRoot.schemaVersion !== 1) {
    throw new TypeError("All input artifacts must have schemaVersion 1");
  }
  return {
    features: array(featureRoot.cases, "Feature artifact.cases").map(parseFeatureCase),
    risks: array(riskRoot.assessments, "Risk artifact.assessments").map(parseRiskAssessment),
    entries: array(entryRoot.results, "Entry execution artifact.results").map(parseEntryExecution),
    outcomes: array(afterGasRoot.outcomes, "After-gas artifact.outcomes")
      .map(parseAfterGasOutcome)
      .filter((outcome) => config.horizons.includes(outcome.horizonKey)),
    effectiveGasPriceMultiplierBps: positiveSafeInteger(
      afterGasRoot.effectiveGasPriceMultiplierBps,
      "After-gas artifact.effectiveGasPriceMultiplierBps",
    ),
    observationWindow: nonEmptyString(featureMethodology.observationWindow, "Feature artifact observationWindow"),
  };
}

function parseFeatureCase(value: unknown, index: number): FeatureCase {
  const row = record(value, `Feature cases[${index}]`);
  const lookbackRoot = record(row.lookbacks, `Feature cases[${index}].lookbacks`);
  const lookbacks = Object.fromEntries(Object.entries(lookbackRoot).map(([key, value]) => {
    const lookback = record(value, `Feature cases[${index}].lookbacks.${key}`);
    const candidate = record(lookback.candidate, `Feature cases[${index}].lookbacks.${key}.candidate`);
    return [key, {
      candidateRankByQuoteFlow: nullableSafeIntegerInRange(
        lookback.candidateRankByQuoteFlow,
        `Feature cases[${index}].lookbacks.${key}.candidateRankByQuoteFlow`,
        1,
        Number.MAX_SAFE_INTEGER,
      ),
      candidateIsLeader: booleanValue(lookback.candidateIsLeader, `Feature cases[${index}].lookbacks.${key}.candidateIsLeader`),
      activityCount: nonNegativeSafeInteger(candidate.activityCount, `Feature cases[${index}].lookbacks.${key}.candidate.activityCount`),
      buyFlowShareBps: nullableSafeIntegerInRange(
        candidate.buyFlowShareBps,
        `Feature cases[${index}].lookbacks.${key}.candidate.buyFlowShareBps`,
        0,
        10_000,
      ),
    } satisfies LookbackFeatures];
  }));
  return {
    caseId: nonEmptyString(row.caseId, `Feature cases[${index}].caseId`),
    decisionAt: nonNegativeSafeInteger(row.decisionAt, `Feature cases[${index}].decisionAt`),
    decisionBlockNumber: positiveSafeInteger(row.decisionBlockNumber, `Feature cases[${index}].decisionBlockNumber`),
    candidatePoolAddress: nonEmptyString(row.candidatePoolAddress, `Feature cases[${index}].candidatePoolAddress`),
    candidateTokenAddress: nonEmptyString(row.candidateTokenAddress, `Feature cases[${index}].candidateTokenAddress`),
    quoteAddress: nonEmptyString(row.quoteAddress, `Feature cases[${index}].quoteAddress`),
    ammVersion: ammVersion(row.ammVersion, `Feature cases[${index}].ammVersion`),
    lookbacks,
  };
}

function parseRiskAssessment(value: unknown, index: number): RiskAssessment {
  const row = record(value, `Risk assessments[${index}]`);
  const holders = record(row.holders, `Risk assessments[${index}].holders`);
  const liquidity = record(row.liquidity, `Risk assessments[${index}].liquidity`);
  return {
    caseId: nonEmptyString(row.caseId, `Risk assessments[${index}].caseId`),
    decisionBlock: positiveSafeInteger(row.decisionBlock, `Risk assessments[${index}].decisionBlock`),
    poolAddress: nonEmptyString(row.poolAddress, `Risk assessments[${index}].poolAddress`),
    tokenAddress: nonEmptyString(row.tokenAddress, `Risk assessments[${index}].tokenAddress`),
    ammVersion: ammVersion(row.ammVersion, `Risk assessments[${index}].ammVersion`),
    holderStatus: riskStatus(holders.status, `Risk assessments[${index}].holders.status`),
    liquidityStatus: riskStatus(liquidity.status, `Risk assessments[${index}].liquidity.status`),
    evidenceSourceBlocks: collectEvidenceSourceBlocks(row, `Risk assessments[${index}]`),
  };
}

function parseEntryExecution(value: unknown, index: number): EntryExecution {
  const row = record(value, `Entry results[${index}]`);
  const entryInput = record(row.input, `Entry results[${index}].input`);
  const selection = record(entryInput.selection, `Entry results[${index}].input.selection`);
  const roundTripReturnBps = nullableSafeInteger(row.roundTripReturnBps, `Entry results[${index}].roundTripReturnBps`);
  const roundTripLossBps = nullableSafeIntegerInRange(
    row.roundTripLossBps,
    `Entry results[${index}].roundTripLossBps`,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const status = nonEmptyString(row.status, `Entry results[${index}].status`);
  if (!ENTRY_EXECUTION_STATUSES.includes(status as typeof ENTRY_EXECUTION_STATUSES[number])) {
    throw new TypeError(`Entry results[${index}].status is not a recognized oracle status`);
  }
  if (status === "complete") {
    if (roundTripReturnBps === null || roundTripLossBps === null) {
      throw new Error(`Entry results[${index}] complete execution requires exact round-trip fields`);
    }
    if (roundTripReturnBps + roundTripLossBps !== 10_000) {
      throw new Error(`Entry results[${index}] round-trip return/loss identity is inconsistent`);
    }
  } else if (roundTripReturnBps !== null || roundTripLossBps !== null) {
    throw new Error(`Entry results[${index}] non-complete execution cannot contain exact round-trip fields`);
  }
  return {
    caseId: nonEmptyString(entryInput.caseId, `Entry results[${index}].input.caseId`),
    blockNumber: positiveSafeInteger(entryInput.blockNumber, `Entry results[${index}].input.blockNumber`),
    poolAddress: nonEmptyString(entryInput.poolAddress, `Entry results[${index}].input.poolAddress`),
    tokenAddress: nonEmptyString(entryInput.tokenAddress, `Entry results[${index}].input.tokenAddress`),
    quoteAddress: nonEmptyString(entryInput.quoteAddress, `Entry results[${index}].input.quoteAddress`),
    ammVersion: ammVersion(entryInput.ammVersion, `Entry results[${index}].input.ammVersion`),
    entryAt: nonNegativeSafeInteger(selection.entryAt, `Entry results[${index}].input.selection.entryAt`),
    sourcePeriodLabel: nonEmptyString(selection.cohortSplit, `Entry results[${index}].input.selection.cohortSplit`),
    notionalUsdE8: positiveIntegerString(selection.notionalUsdE8, `Entry results[${index}].input.selection.notionalUsdE8`),
    status,
    roundTripReturnBps,
    roundTripLossBps,
  };
}

function parseAfterGasOutcome(value: unknown, index: number): AfterGasOutcome {
  const row = record(value, `After-gas outcomes[${index}]`);
  const netPnlUsdE8 = nullableIntegerString(row.netPnlUsdE8, `After-gas outcomes[${index}].netPnlUsdE8`);
  const netReturnBps = nullableSafeInteger(row.netReturnBps, `After-gas outcomes[${index}].netReturnBps`);
  if ((netPnlUsdE8 === null) !== (netReturnBps === null)) {
    throw new Error(`After-gas outcomes[${index}] net PnL and return must both be resolved or unresolved`);
  }
  return {
    entryCaseId: nonEmptyString(row.entryCaseId, `After-gas outcomes[${index}].entryCaseId`),
    sourcePeriodLabel: nonEmptyString(row.split, `After-gas outcomes[${index}].split`),
    horizonKey: developmentHorizon(row.horizonKey, `After-gas outcomes[${index}].horizonKey`),
    targetExitAt: positiveSafeInteger(row.targetExitAt, `After-gas outcomes[${index}].targetExitAt`),
    observedExitAt: row.observedExitAt === null
      ? null
      : nonNegativeSafeInteger(row.observedExitAt, `After-gas outcomes[${index}].observedExitAt`),
    requestedUsdE8: positiveIntegerString(row.requestedUsdE8, `After-gas outcomes[${index}].requestedUsdE8`),
    entryExecutionStatus: nonEmptyString(row.entryExecutionStatus, `After-gas outcomes[${index}].entryExecutionStatus`),
    netPnlUsdE8,
    netReturnBps,
  };
}

function joinAndValidateArtifacts(
  artifacts: ParsedArtifacts,
  config: DevelopmentAnalysisConfig,
): readonly JoinedCase[] {
  assertExactCount(artifacts.features.length, config.expectedCohortSize, "feature cases");
  assertExactCount(artifacts.risks.length, config.expectedCohortSize, "risk assessments");
  assertExactCount(artifacts.entries.length, config.expectedCohortSize, "entry executions");
  assertExactCount(
    artifacts.outcomes.length,
    config.expectedCohortSize * config.horizons.length,
    "selected after-gas outcomes",
  );
  const features = uniqueMap(artifacts.features, (row) => row.caseId, "feature case");
  const risks = uniqueMap(artifacts.risks, (row) => row.caseId, "risk assessment");
  const entries = uniqueMap(artifacts.entries, (row) => row.caseId, "entry execution");
  const outcomes = uniqueMap(
    artifacts.outcomes,
    (row) => `${row.entryCaseId}:${row.horizonKey}`,
    "after-gas case/horizon",
  );
  assertSameKeys(features, risks, "feature", "risk");
  assertSameKeys(features, entries, "feature", "entry execution");

  const periodActualCounts = new Map(config.periods.map((period) => [period.id, 0]));
  const joined = [...features.values()].map((feature): JoinedCase => {
    const risk = risks.get(feature.caseId)!;
    const entry = entries.get(feature.caseId)!;
    const period = periodFor(feature, config.periods);
    periodActualCounts.set(period.id, periodActualCounts.get(period.id)! + 1);
    validateIdentity(feature, risk, entry);
    for (const sourceBlock of risk.evidenceSourceBlocks) {
      if (sourceBlock > risk.decisionBlock) {
        throw new Error(`${feature.caseId}: risk evidence sourceBlock ${sourceBlock} is after decision block ${risk.decisionBlock}`);
      }
    }
    for (const policy of config.policies) {
      if (feature.lookbacks[policy.lookbackKey] === undefined) {
        throw new Error(`${feature.caseId}: missing configured lookback ${policy.lookbackKey}`);
      }
    }
    const caseOutcomes = Object.fromEntries(config.horizons.map((horizonKey) => {
      const outcome = outcomes.get(`${feature.caseId}:${horizonKey}`);
      if (outcome === undefined) throw new Error(`${feature.caseId}: missing ${horizonKey} after-gas outcome`);
      validateOutcomeIdentity(feature, entry, outcome);
      return [horizonKey, outcome];
    })) as Record<DevelopmentHorizon, AfterGasOutcome>;
    return { feature, risk, entry, periodId: period.id, outcomes: caseOutcomes };
  });
  for (const period of config.periods) {
    const actual = periodActualCounts.get(period.id)!;
    if (actual !== period.expectedCount) {
      throw new Error(`${period.id}: expected ${period.expectedCount} cohort cases, received ${actual}`);
    }
  }
  joined.sort((left, right) => left.feature.decisionAt - right.feature.decisionAt
    || left.feature.caseId.localeCompare(right.feature.caseId));
  return joined;
}

function validateIdentity(feature: FeatureCase, risk: RiskAssessment, entry: EntryExecution): void {
  if (risk.decisionBlock !== feature.decisionBlockNumber || entry.blockNumber !== feature.decisionBlockNumber) {
    throw new Error(`${feature.caseId}: decision block identity mismatch`);
  }
  if (entry.entryAt !== feature.decisionAt) throw new Error(`${feature.caseId}: decision time identity mismatch`);
  if (risk.ammVersion !== feature.ammVersion || entry.ammVersion !== feature.ammVersion) {
    throw new Error(`${feature.caseId}: AMM version identity mismatch`);
  }
  if (addressKey(risk.poolAddress) !== addressKey(feature.candidatePoolAddress)
    || addressKey(entry.poolAddress) !== addressKey(feature.candidatePoolAddress)) {
    throw new Error(`${feature.caseId}: pool address identity mismatch`);
  }
  if (addressKey(risk.tokenAddress) !== addressKey(feature.candidateTokenAddress)
    || addressKey(entry.tokenAddress) !== addressKey(feature.candidateTokenAddress)) {
    throw new Error(`${feature.caseId}: token address identity mismatch`);
  }
  if (addressKey(entry.quoteAddress) !== addressKey(feature.quoteAddress)) {
    throw new Error(`${feature.caseId}: quote address identity mismatch`);
  }
}

function validateOutcomeIdentity(feature: FeatureCase, entry: EntryExecution, outcome: AfterGasOutcome): void {
  if (outcome.sourcePeriodLabel !== entry.sourcePeriodLabel) {
    throw new Error(`${feature.caseId}:${outcome.horizonKey}: exposed source period identity mismatch`);
  }
  if (outcome.entryExecutionStatus !== entry.status) {
    throw new Error(`${feature.caseId}:${outcome.horizonKey}: entry execution status identity mismatch`);
  }
  if (outcome.requestedUsdE8 !== entry.notionalUsdE8) {
    throw new Error(`${feature.caseId}:${outcome.horizonKey}: requested notional identity mismatch`);
  }
  if (outcome.targetExitAt <= feature.decisionAt) {
    throw new Error(`${feature.caseId}:${outcome.horizonKey}: target exit is not after decision time`);
  }
  if (outcome.observedExitAt !== null && outcome.observedExitAt < outcome.targetExitAt) {
    throw new Error(`${feature.caseId}:${outcome.horizonKey}: observed exit predates target exit`);
  }
  if (outcome.netPnlUsdE8 !== null && outcome.netReturnBps !== null) {
    const expected = BigInt(outcome.netPnlUsdE8) * 10_000n / BigInt(outcome.requestedUsdE8);
    if (expected < BigInt(Number.MIN_SAFE_INTEGER) || expected > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`${feature.caseId}:${outcome.horizonKey}: exact return exceeds safe integer range`);
    }
    if (outcome.netReturnBps !== Number(expected)) {
      throw new Error(`${feature.caseId}:${outcome.horizonKey}: net return is inconsistent with exact PnL and notional`);
    }
  }
}

function evaluatePolicyHorizon(
  joined: readonly JoinedCase[],
  policy: DevelopmentPolicy,
  horizonKey: DevelopmentHorizon,
  config: DevelopmentAnalysisConfig,
): DevelopmentPolicyHorizonEvaluation {
  const rows = joined.map((row) => classifyOpportunity(row, policy, horizonKey, config));
  const periods = Object.fromEntries(config.periods.map((period) => [
    period.id,
    summarizeRows(rows.filter((row) => row.periodId === period.id), config, `${policy.id}:${horizonKey}:${period.id}`),
  ]));
  const periodMetrics = config.periods.map((period) => periods[period.id]!);
  const allPeriodsPositive = periodMetrics.every((metrics) => (metrics.meanNetReturnBps ?? Number.NEGATIVE_INFINITY) > 0);
  const allPeriodLowerConfidenceBoundsPositive = periodMetrics.every((metrics) =>
    (metrics.meanNetReturnBootstrapCi?.lower ?? Number.NEGATIVE_INFINITY) > 0);
  return {
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    policy,
    horizonKey,
    periods,
    pooled: summarizeRows(rows, config, `${policy.id}:${horizonKey}:pooled`),
    allPeriodsPositive,
    allPeriodLowerConfidenceBoundsPositive,
    stabilityFlag: allPeriodsPositive && allPeriodLowerConfidenceBoundsPositive,
  };
}

function classifyOpportunity(
  row: JoinedCase,
  policy: DevelopmentPolicy,
  horizonKey: DevelopmentHorizon,
  config: DevelopmentAnalysisConfig,
): OpportunityRow {
  if (!policyMatches(row.feature, policy)) return noTrade(row, "no_trade_policy_veto");
  if (row.risk.holderStatus === "veto") return noTrade(row, "no_trade_holder_veto");
  if (row.risk.holderStatus === "unknown") return unresolved(row, "unresolved_holder_measurement");
  if (row.risk.liquidityStatus === "veto") return noTrade(row, "no_trade_liquidity_veto");
  if (row.risk.liquidityStatus === "unknown") return unresolved(row, "unresolved_liquidity_measurement");
  if (EXECUTION_VETO_STATUSES.has(row.entry.status)) return noTrade(row, "no_trade_execution_veto");
  if (row.entry.status !== "complete" || row.entry.roundTripLossBps === null) {
    return unresolved(row, "unresolved_entry_measurement");
  }
  if (row.entry.roundTripLossBps > config.execution.maximumRoundTripLossBps) {
    return noTrade(row, "no_trade_execution_veto");
  }
  const outcome = row.outcomes[horizonKey];
  if (outcome.netPnlUsdE8 === null || outcome.netReturnBps === null) {
    return unresolved(row, "unresolved_outcome_measurement");
  }
  return {
    caseId: row.feature.caseId,
    periodId: row.periodId,
    status: "resolved_trade",
    netPnlUsdE8: BigInt(outcome.netPnlUsdE8),
    netReturnBps: outcome.netReturnBps,
  };
}

function policyMatches(feature: FeatureCase, policy: DevelopmentPolicy): boolean {
  const lookback = feature.lookbacks[policy.lookbackKey];
  if (lookback === undefined) throw new Error(`${feature.caseId}: missing lookback ${policy.lookbackKey}`);
  if (lookback.activityCount < policy.minimumActivityCount) return false;
  if (policy.minimumBuyFlowShareBps !== null
    && (lookback.buyFlowShareBps === null || lookback.buyFlowShareBps < policy.minimumBuyFlowShareBps)) return false;
  if (policy.maximumQuoteFlowRank !== null
    && (lookback.candidateRankByQuoteFlow === null || lookback.candidateRankByQuoteFlow > policy.maximumQuoteFlowRank)) return false;
  if (policy.requireLeader && !lookback.candidateIsLeader) return false;
  return true;
}

function noTrade(row: JoinedCase, status: DevelopmentOpportunityStatus): OpportunityRow {
  return { caseId: row.feature.caseId, periodId: row.periodId, status, netPnlUsdE8: 0n, netReturnBps: 0 };
}

function unresolved(row: JoinedCase, status: DevelopmentOpportunityStatus): OpportunityRow {
  return { caseId: row.feature.caseId, periodId: row.periodId, status, netPnlUsdE8: null, netReturnBps: null };
}

function summarizeRows(
  rows: readonly OpportunityRow[],
  config: DevelopmentAnalysisConfig,
  context: string,
): DevelopmentMetrics {
  const statusCounts = Object.fromEntries(OPPORTUNITY_STATUSES.map((status) => [
    status,
    rows.filter((row) => row.status === status).length,
  ])) as Record<DevelopmentOpportunityStatus, number>;
  const resolved = rows.filter((row): row is OpportunityRow & { netPnlUsdE8: bigint; netReturnBps: number } =>
    row.netPnlUsdE8 !== null && row.netReturnBps !== null);
  const unresolvedCount = rows.length - resolved.length;
  const returns = resolved.map((row) => row.netReturnBps).sort((left, right) => left - right);
  const totalPnl = resolved.reduce((total, row) => total + row.netPnlUsdE8, 0n);
  const winners = resolved.filter((row) => row.netPnlUsdE8 > 0n).sort((left, right) => {
    if (left.netPnlUsdE8 !== right.netPnlUsdE8) return left.netPnlUsdE8 > right.netPnlUsdE8 ? -1 : 1;
    return left.caseId.localeCompare(right.caseId);
  });
  const largestWinner = winners[0];
  const positivePnl = winners.reduce((total, row) => total + row.netPnlUsdE8, 0n);
  const leaveWinnerOutReturns = largestWinner === undefined
    ? []
    : resolved.filter((row) => row !== largestWinner).map((row) => row.netReturnBps);
  const sensitivityReturns = rows.map((row) => row.netReturnBps ?? TOTAL_LOSS_RETURN_BPS);
  const winCount = winners.length;
  const countIdentity = Object.values(statusCounts).reduce((total, count) => total + count, 0);
  if (countIdentity !== rows.length) throw new Error(`${context}: status counts do not equal denominator`);
  return {
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    denominatorCount: rows.length,
    statusCounts,
    resolvedCount: resolved.length,
    resolvedTradeCount: statusCounts.resolved_trade,
    resolvedNoTradeCount: resolved.length - statusCounts.resolved_trade,
    unresolvedCount,
    winCount,
    winRate: resolved.length === 0 ? null : winCount / resolved.length,
    meanNetReturnBps: mean(returns),
    meanNetReturnBootstrapCi: returns.length === 0
      ? null
      : bootstrapMeanInterval(returns, config, `${context}:ordinary`),
    medianNetReturnBps: median(returns),
    minimumNetReturnBps: returns[0] ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
    totalNetPnlUsdE8: totalPnl.toString(),
    largestWinnerCaseId: largestWinner?.caseId ?? null,
    largestWinnerNetReturnBps: largestWinner?.netReturnBps ?? null,
    largestWinnerNetPnlUsdE8: largestWinner?.netPnlUsdE8.toString() ?? null,
    leaveLargestWinnerOutMeanNetReturnBps: largestWinner === undefined ? null : mean(leaveWinnerOutReturns),
    topWinnerContributionToPositivePnl: largestWinner === undefined || positivePnl === 0n
      ? null
      : bigintRatio(largestWinner.netPnlUsdE8, positivePnl, 8),
    unresolvedAsTotalLoss: {
      analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
      assumedReturnPerUnresolvedBps: TOTAL_LOSS_RETURN_BPS,
      meanNetReturnBps: mean(sensitivityReturns),
      meanNetReturnBootstrapCi: sensitivityReturns.length === 0
        ? null
        : bootstrapMeanInterval(sensitivityReturns, config, `${context}:unresolved-total-loss`),
    },
  };
}

function bootstrapMeanInterval(
  values: readonly number[],
  config: DevelopmentAnalysisConfig,
  context: string,
): DevelopmentBootstrapInterval {
  const random = xorshift32(fnv1a(`${config.bootstrap.seed}:${context}`));
  const means: number[] = [];
  for (let sample = 0; sample < config.bootstrap.samples; sample += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) {
      total += values[Math.floor(random() * values.length)]!;
    }
    means.push(total / values.length);
  }
  means.sort((left, right) => left - right);
  const alpha = (1 - config.bootstrap.confidenceLevel) / 2;
  return {
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    confidenceLevel: config.bootstrap.confidenceLevel,
    lower: roundDecimal(percentile(means, alpha), 6),
    upper: roundDecimal(percentile(means, 1 - alpha), 6),
    samples: config.bootstrap.samples,
  };
}

function compareCandidates(
  left: DevelopmentPolicyHorizonEvaluation,
  right: DevelopmentPolicyHorizonEvaluation,
): number {
  const lowerDifference = (right.pooled.meanNetReturnBootstrapCi?.lower ?? Number.NEGATIVE_INFINITY)
    - (left.pooled.meanNetReturnBootstrapCi?.lower ?? Number.NEGATIVE_INFINITY);
  if (lowerDifference !== 0) return lowerDifference;
  const meanDifference = (right.pooled.meanNetReturnBps ?? Number.NEGATIVE_INFINITY)
    - (left.pooled.meanNetReturnBps ?? Number.NEGATIVE_INFINITY);
  if (meanDifference !== 0) return meanDifference;
  const horizonDifference = left.horizonKey.localeCompare(right.horizonKey);
  return horizonDifference !== 0 ? horizonDifference : left.policy.id.localeCompare(right.policy.id);
}

function periodFor(feature: FeatureCase, periods: readonly DevelopmentPeriodConfig[]): DevelopmentPeriodConfig {
  const matches = periods.filter((period) => feature.decisionAt >= period.startAt && feature.decisionAt < period.endAt);
  if (matches.length !== 1) {
    throw new Error(`${feature.caseId}: decision time must belong to exactly one chronological development period`);
  }
  return matches[0]!;
}

function validatePeriods(periods: readonly DevelopmentPeriodConfig[], expectedCohortSize: number): void {
  if (new Set(periods.map((period) => period.id)).size !== periods.length) {
    throw new TypeError("config.periods contains duplicate ids");
  }
  const ordered = [...periods].sort((left, right) => left.startAt - right.startAt);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.startAt < ordered[index - 1]!.endAt) {
      throw new Error("config.periods must not overlap");
    }
  }
  const total = periods.reduce((sum, period) => sum + period.expectedCount, 0);
  if (total !== expectedCohortSize) {
    throw new Error(`config.period expected counts ${total} do not equal cohort size ${expectedCohortSize}`);
  }
}

function collectEvidenceSourceBlocks(value: unknown, field: string): readonly number[] {
  const blocks: number[] = [];
  const visit = (candidate: unknown, candidateField: string): void => {
    if (candidate === null || typeof candidate !== "object") return;
    if (Array.isArray(candidate)) {
      candidate.forEach((entry, index) => visit(entry, `${candidateField}[${index}]`));
      return;
    }
    for (const [key, entry] of Object.entries(candidate as Record<string, unknown>)) {
      if (key === "sourceBlock") blocks.push(positiveSafeInteger(entry, `${candidateField}.sourceBlock`));
      visit(entry, `${candidateField}.${key}`);
    }
  };
  visit(value, field);
  return blocks;
}

function uniqueMap<T>(values: readonly T[], key: (value: T) => string, label: string): ReadonlyMap<string, T> {
  const result = new Map<string, T>();
  for (const value of values) {
    const id = key(value);
    if (result.has(id)) throw new Error(`Duplicate ${label}: ${id}`);
    result.set(id, value);
  }
  return result;
}

function assertSameKeys<T, U>(
  left: ReadonlyMap<string, T>,
  right: ReadonlyMap<string, U>,
  leftLabel: string,
  rightLabel: string,
): void {
  for (const key of left.keys()) if (!right.has(key)) throw new Error(`${key}: ${leftLabel} has no ${rightLabel}`);
  for (const key of right.keys()) if (!left.has(key)) throw new Error(`${key}: ${rightLabel} has no ${leftLabel}`);
}

function assertExactCount(actual: number, expected: number, label: string): void {
  if (actual !== expected) throw new Error(`Expected exactly ${expected} ${label}, received ${actual}`);
}

function percentile(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) throw new RangeError("Cannot compute a percentile of an empty sample");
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

function bigintRatio(numerator: bigint, denominator: bigint, digits: number): number {
  if (denominator === 0n) throw new RangeError("Cannot calculate a ratio with a zero denominator");
  const scale = 10n ** BigInt(digits);
  return Number((numerator * scale + denominator / 2n) / denominator) / Number(scale);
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

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  return value;
}

function exactKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[], field: string): void {
  const expectedSet = new Set(expected);
  for (const key of Object.keys(value)) if (!expectedSet.has(key)) throw new TypeError(`${field} has unknown field: ${key}`);
  for (const key of expected) if (!(key in value)) throw new TypeError(`${field} is missing required field: ${key}`);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function developmentOnlyId(value: unknown, field: string): string {
  const parsed = nonEmptyString(value, field);
  const lower = parsed.toLowerCase();
  if (lower.includes("train") || lower.includes("validation") || lower.includes("test")
    || lower.includes("holdout") || lower.includes("confirmatory") || lower.includes("production")) {
    throw new TypeError(`${field} must use development-only terminology`);
  }
  return parsed;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${field} must be a boolean`);
  return value;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${field} must be a finite number`);
  return value;
}

function nullableSafeInteger(value: unknown, field: string): number | null {
  return value === null ? null : safeInteger(value, field);
}

function nullableSafeIntegerInRange(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number | null {
  return value === null ? null : safeIntegerInRange(value, field, minimum, maximum);
}

function safeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new TypeError(`${field} must be a safe integer`);
  return value;
}

function safeIntegerInRange(value: unknown, field: string, minimum: number, maximum: number): number {
  const parsed = safeInteger(value, field);
  if (parsed < minimum || parsed > maximum) throw new RangeError(`${field} must be from ${minimum} to ${maximum}`);
  return parsed;
}

function nonNegativeSafeInteger(value: unknown, field: string): number {
  return safeIntegerInRange(value, field, 0, Number.MAX_SAFE_INTEGER);
}

function positiveSafeInteger(value: unknown, field: string): number {
  return safeIntegerInRange(value, field, 1, Number.MAX_SAFE_INTEGER);
}

function positiveIntegerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value) || BigInt(value) <= 0n) {
    throw new TypeError(`${field} must be a positive canonical integer string`);
  }
  return value;
}

function nullableIntegerString(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^-?(?:0|[1-9]\d*)$/u.test(value)) {
    throw new TypeError(`${field} must be a canonical signed integer string or null`);
  }
  return value;
}

function ammVersion(value: unknown, field: string): "v2" | "v3" {
  if (value !== "v2" && value !== "v3") throw new TypeError(`${field} must be v2 or v3`);
  return value;
}

function developmentHorizon(value: unknown, field: string): DevelopmentHorizon {
  if (value !== "m5" && value !== "h1" && value !== "h6") throw new TypeError(`${field} must be m5, h1, or h6`);
  return value;
}

function riskStatus(value: unknown, field: string): DevelopmentRiskStatus {
  if (!RISK_STATUSES.includes(value as DevelopmentRiskStatus)) throw new TypeError(`${field} has invalid risk status`);
  return value as DevelopmentRiskStatus;
}

function addressKey(value: string): string {
  return value.toLowerCase();
}

function option(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a path`);
  return value;
}

export function runDevelopmentAnalyzerCli(args: readonly string[]): void {
  const featurePath = resolve(option(args, "--features", "data/research/cohort-features-300.json"));
  const riskPath = resolve(option(args, "--risk", "data/research/risk-cohort-300-v3-report-locker-aware.json"));
  const afterGasPath = resolve(option(args, "--after-gas", "data/oracle/cohort-v1/profitability-usd25-after-gas-300.json"));
  const entryPath = resolve(option(args, "--entry", "data/oracle/cohort-v1/profitability-usd25-entry-report.json"));
  const configPath = resolve(option(args, "--config", "config/research-development-v3.json"));
  const outputPath = resolve(option(args, "--output", "data/research/development-robustness-v3.json"));
  const report = analyzeDevelopmentArtifacts({
    featureArtifact: JSON.parse(readFileSync(featurePath, "utf8")) as unknown,
    riskArtifact: JSON.parse(readFileSync(riskPath, "utf8")) as unknown,
    afterGasArtifact: JSON.parse(readFileSync(afterGasPath, "utf8")) as unknown,
    entryExecutionArtifact: JSON.parse(readFileSync(entryPath, "utf8")) as unknown,
    config: JSON.parse(readFileSync(configPath, "utf8")) as unknown,
  });
  writeJsonAtomic(outputPath, report);
  process.stdout.write(`${JSON.stringify({
    analysisLabel: report.analysisLabel,
    outputPath,
    evaluations: report.evaluations.length,
    selection: report.selection,
    productionVerdict: report.productionVerdict,
  }, null, 2)}\n`);
}

if (process.argv[1]?.endsWith("/research/analyze-development.js")) {
  try {
    runDevelopmentAnalyzerCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
