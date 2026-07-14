import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Address, getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import type { BlockFeeIndex } from "../oracle/index-block-fees.js";
import {
  ORACLE_EXIT_STATUSES,
  ORACLE_STATUSES,
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitResult,
  type OracleTransactionResult,
} from "../oracle/types.js";
import {
  CONDITIONAL_EXIT_CONFIGURATION_SHA256,
  type ConditionalExitPolicyKey,
} from "./build-searcher-conditional-exit-development.js";

const FIXED_AMOUNT_IN_RAW = 14_000_000_000_000_000n;
const GAS_MULTIPLIER_BPS = 20_000;
const DEFAULT_BOOTSTRAP_ITERATIONS = 10_000;
const BOOTSTRAP_SEED = "searcher-conditional-exit-development-connected-token-bootstrap-v1";
const POLICY_KEYS = [
  "gate_break_2_min20_cap150",
  "gate_break_3_min30_cap150",
  "activity_expiry_50_cap300",
  "activity_expiry_100_cap300",
] as const satisfies readonly ConditionalExitPolicyKey[];
const FROZEN_POLICY_DEFINITIONS = [
  { key: "gate_break_2_min20_cap150", kind: "consecutive_gate_failure", minimumHoldBlocks: 20, requiredConsecutiveFailures: 2, maximumHoldBlocks: 150 },
  { key: "gate_break_3_min30_cap150", kind: "consecutive_gate_failure", minimumHoldBlocks: 30, requiredConsecutiveFailures: 3, maximumHoldBlocks: 150 },
  { key: "activity_expiry_50_cap300", kind: "state_changing_activity_expiry", expiryBlocks: 50, maximumHoldBlocks: 300 },
  { key: "activity_expiry_100_cap300", kind: "state_changing_activity_expiry", expiryBlocks: 100, maximumHoldBlocks: 300 },
] as const;
const POST_BUY_DIAGNOSTIC_FAILURES = new Set(["token_approval_failed", "sell_reverted", "zero_sell_output"]);
const MARKET_EXIT_FAILURES = new Set(["invalid_deployment", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const INFRASTRUCTURE_EXIT_FAILURES = new Set(["setup_failed"]);
const MEASUREMENT_EXIT_FAILURES = new Set(["unsupported_quote_asset", "balance_layout_unsupported", "balance_seed_failed"]);
const ENTRY_GAS_STAGES = new Set(["approve_quote", "buy"]);
const EXIT_GAS_STAGES = new Set(["approve_token", "sell"]);

type Role = "selected" | "control";
type Slice = "all" | "early_half" | "late_half";

interface ParsedAssignment {
  readonly policyKey: ConditionalExitPolicyKey;
  readonly exitOffsetBlocks: number;
  readonly exitBlockNumber: number;
  readonly selectedExitCaseId: string;
  readonly controlExitCaseId: string;
  readonly trigger: "consecutive_gate_failure" | "activity_expiry" | "maximum_hold_cap";
}

interface ParsedPair {
  readonly pairId: string;
  readonly entryBlockNumber: number;
  readonly selectedEntryCaseId: string;
  readonly controlEntryCaseId: string;
  readonly assignments: readonly ParsedAssignment[];
}

interface ParsedSidecar {
  readonly generatedAt: number;
  readonly sourceEntryManifestSha256: string;
  readonly sourceEntryReportSha256: string;
  readonly pairs: readonly ParsedPair[];
}

interface EvaluationContext {
  readonly entries: ReadonlyMap<string, OracleCase>;
  readonly entryResults: ReadonlyMap<string, OracleCaseResult>;
  readonly exits: ReadonlyMap<string, OracleExitCase>;
  readonly exitResults: ReadonlyMap<string, OracleExitResult>;
  readonly fees: ReadonlyMap<number, bigint>;
}

export interface ConditionalExitCaseOutcome {
  readonly pairId: string;
  readonly policyKey: ConditionalExitPolicyKey;
  readonly role: Role;
  readonly entryCaseId: string;
  readonly exitCaseId: string;
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly exitOffsetBlocks: number;
  readonly status: "resolved" | "unresolved";
  readonly unresolvedReason: string | null;
  readonly entryExecutionStatus: string | null;
  readonly exitExecutionStatus: string | null;
  readonly requestedAmountInRaw: "14000000000000000";
  readonly entryCostWethRaw: string | null;
  readonly unspentWethRaw: string | null;
  readonly exitProceedsWethRaw: string | null;
  readonly grossPnlWethRaw: string | null;
  readonly grossReturnBps: number | null;
  readonly entryGasUsed: string | null;
  readonly exitGasUsed: string | null;
  readonly entryGasCostWethRaw: string | null;
  readonly exitGasCostWethRaw: string | null;
  readonly totalGasCostWethRaw: string | null;
  readonly afterGasPnlWethRaw: string | null;
  readonly afterGasReturnBps: number | null;
}

export interface ConditionalExitPairOutcome {
  readonly pairId: string;
  readonly policyKey: ConditionalExitPolicyKey;
  readonly chronologicalIndex: number;
  readonly chronologySlice: "early_half" | "late_half";
  readonly clusterId: string;
  readonly exitOffsetBlocks: number;
  readonly status: "included" | "excluded";
  readonly exclusionReasons: readonly string[];
  readonly selectedAfterGasReturnBps: number | null;
  readonly controlAfterGasReturnBps: number | null;
  readonly selectedMinusControlAfterGasReturnBps: number | null;
}

export interface ConditionalExitMetricSummary {
  readonly meanBps: number | null;
  readonly medianBps: number | null;
  readonly minimumBps: number | null;
  readonly maximumBps: number | null;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly leaveBestOneOutMeanBps: number | null;
  readonly leaveBestFiveOutMeanBps: number | null;
  readonly bootstrap95: null | {
    readonly lowerBps: number;
    readonly upperBps: number;
    readonly iterations: number;
    readonly resamplingUnit: "connected_token_cluster";
  };
}

export interface ConditionalExitSummary {
  readonly sourcePairCount: number;
  readonly includedPairCount: number;
  readonly excludedPairCount: number;
  readonly connectedClusterCount: number;
  readonly exclusionReasonCounts: Readonly<Record<string, number>>;
  readonly selectedAfterGasReturn: ConditionalExitMetricSummary;
  readonly controlAfterGasReturn: ConditionalExitMetricSummary;
  readonly selectedMinusControlAfterGasReturn: ConditionalExitMetricSummary;
}

export interface ConditionalExitPolicyVerdict {
  readonly policyKey: ConditionalExitPolicyKey;
  readonly passed: boolean;
  readonly failedRequirements: readonly string[];
}

export interface ConditionalExitDevelopmentEvaluation {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly source: {
    readonly entryManifestPath: string;
    readonly entryManifestSha256: string;
    readonly entryManifestCasesSha256: string;
    readonly entryReportPath: string;
    readonly entryReportSha256: string;
    readonly exitManifestPath: string;
    readonly exitManifestSha256: string;
    readonly exitManifestCasesSha256: string;
    readonly exitReportPath: string;
    readonly exitReportSha256: string;
    readonly policySidecarPath: string;
    readonly policySidecarSha256: string;
    readonly blockFeeIndexPath: string;
    readonly blockFeeIndexSha256: string;
  };
  readonly configuration: {
    readonly conditionalExitConfigurationSha256: typeof CONDITIONAL_EXIT_CONFIGURATION_SHA256;
    readonly fixedAmountInRaw: "14000000000000000";
    readonly quoteAsset: "canonical_WETH";
    readonly gasMultiplierBps: 20_000;
    readonly bootstrapIterations: number;
    readonly bootstrapSeed: typeof BOOTSTRAP_SEED;
    readonly marketExitFailureAccounting: "zero_proceeds_plus_attempted_gas";
    readonly unresolvedPairAccounting: "exclude_whole_matched_pair_for_policy";
  };
  readonly methodology: {
    readonly timing: string;
    readonly returnAccounting: string;
    readonly failurePolicy: string;
    readonly gasAccounting: string;
    readonly uncertainty: string;
    readonly decisionRule: string;
  };
  readonly policyKeys: readonly ConditionalExitPolicyKey[];
  readonly caseOutcomes: readonly ConditionalExitCaseOutcome[];
  readonly pairOutcomes: readonly ConditionalExitPairOutcome[];
  readonly summaries: Readonly<Record<string, ConditionalExitSummary>>;
  readonly verdicts: readonly ConditionalExitPolicyVerdict[];
  readonly passingPolicies: readonly ConditionalExitPolicyKey[];
  readonly candidatePolicy: ConditionalExitPolicyKey | null;
  readonly candidateReason: "exactly_one_policy_passed" | "no_policy_passed" | "multiple_policies_require_predefined_tie_break";
}

export interface EvaluateConditionalExitDevelopmentInput {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly policySidecarPath: string;
  readonly blockFeeIndexPath: string;
  readonly outputPath?: string;
  readonly generatedAt?: number;
  readonly bootstrapIterations?: number;
}

/** Evaluates the frozen development-only conditional-exit grid without RPC access. */
export function evaluateSearcherConditionalExitDevelopment(
  input: EvaluateConditionalExitDevelopmentInput,
): ConditionalExitDevelopmentEvaluation {
  const paths = {
    entryManifestPath: resolve(input.entryManifestPath),
    entryReportPath: resolve(input.entryReportPath),
    exitManifestPath: resolve(input.exitManifestPath),
    exitReportPath: resolve(input.exitReportPath),
    policySidecarPath: resolve(input.policySidecarPath),
    blockFeeIndexPath: resolve(input.blockFeeIndexPath),
  };
  const sourcePaths = Object.values(paths);
  rejectAliases(sourcePaths, "Conditional-exit evaluation sources may not alias each other");
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  if (outputPath !== undefined && sourcePaths.some((path) => sameFile(path, outputPath))) {
    throw new Error("Conditional-exit evaluation output may not overwrite a source artifact");
  }
  const bootstrapIterations = safeInteger(
    input.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS,
    "bootstrapIterations",
    1,
  );
  const generatedAt = safeInteger(input.generatedAt ?? Date.now(), "generatedAt", 1);
  const identities = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const bytes = new Map(sourcePaths.map((path) => [path, readFileSync(path)]));
  const digests = new Map([...bytes].map(([path, value]) => [path, sha256(value)]));

  const rawEntryManifest = parseJson(bytes.get(paths.entryManifestPath)!, "entry manifest");
  const rawExitManifest = parseJson(bytes.get(paths.exitManifestPath)!, "exit manifest");
  const rawSidecar = parseJson(bytes.get(paths.policySidecarPath)!, "policy sidecar");
  assertNoLeakage(rawEntryManifest, "entry manifest");
  assertNoLeakage(rawExitManifest, "exit manifest");
  assertNoLeakage(rawSidecar, "policy sidecar");
  const entryManifest = parseOracleManifest(rawEntryManifest);
  const exitManifest = parseOracleExitManifest(rawExitManifest);
  const sidecar = parseSidecar(rawSidecar);
  if (entryManifest.generatedAt !== exitManifest.generatedAt || entryManifest.generatedAt !== sidecar.generatedAt) {
    throw new Error("Entry, exit, and policy-sidecar generatedAt mismatch");
  }
  if (sidecar.sourceEntryManifestSha256 !== digests.get(paths.entryManifestPath)
    || sidecar.sourceEntryReportSha256 !== digests.get(paths.entryReportPath)) {
    throw new Error("Policy sidecar source binding mismatch");
  }
  const entryDigest = manifestCasesSha256(entryManifest.cases);
  const exitDigest = manifestCasesSha256(exitManifest.cases);
  const entryResults = parseEntryReport(
    parseJson(bytes.get(paths.entryReportPath)!, "entry report"), entryManifest.cases, entryDigest,
  );
  const exitResults = parseExitReport(
    parseJson(bytes.get(paths.exitReportPath)!, "exit report"), exitManifest.cases, exitDigest,
  );
  const fees = parseFees(parseJson(bytes.get(paths.blockFeeIndexPath)!, "block fee index"));
  const entries = new Map(entryManifest.cases.map((row) => [row.caseId, row]));
  const exits = new Map(exitManifest.cases.map((row) => [row.caseId, row]));
  validateEntries(entryManifest.cases);
  validateAssignments(sidecar.pairs, entries, exits, entryResults);
  for (const block of new Set([
    ...entryManifest.cases.map((row) => row.blockNumber),
    ...exitManifest.cases.map((row) => row.exitBlockNumber),
  ])) if (!fees.has(block)) throw new Error(`Block fee index is missing required block ${block}`);

  const clusterByPair = connectedTokenClusters(sidecar.pairs, entries);
  const context: EvaluationContext = { entries, entryResults, exits, exitResults, fees };
  const caseOutcomes: ConditionalExitCaseOutcome[] = [];
  const pairOutcomes: ConditionalExitPairOutcome[] = [];
  const earlyCount = Math.floor(sidecar.pairs.length / 2);
  sidecar.pairs.forEach((pair, chronologicalIndex) => {
    for (const assignment of pair.assignments) {
      const selected = evaluateCase(pair, assignment, "selected", context);
      const control = evaluateCase(pair, assignment, "control", context);
      caseOutcomes.push(selected, control);
      const unresolved = [selected, control].filter((row) => row.status === "unresolved");
      const common = {
        pairId: pair.pairId,
        policyKey: assignment.policyKey,
        chronologicalIndex,
        chronologySlice: chronologicalIndex < earlyCount ? "early_half" as const : "late_half" as const,
        clusterId: clusterByPair.get(pair.pairId)!,
        exitOffsetBlocks: assignment.exitOffsetBlocks,
      };
      if (unresolved.length > 0) {
        pairOutcomes.push({
          ...common,
          status: "excluded",
          exclusionReasons: uniqueSorted(unresolved.map((row) => `${row.role}:${row.unresolvedReason!}`)),
          selectedAfterGasReturnBps: null,
          controlAfterGasReturnBps: null,
          selectedMinusControlAfterGasReturnBps: null,
        });
      } else {
        const selectedReturn = preciseBps(BigInt(selected.afterGasPnlWethRaw!), FIXED_AMOUNT_IN_RAW);
        const controlReturn = preciseBps(BigInt(control.afterGasPnlWethRaw!), FIXED_AMOUNT_IN_RAW);
        pairOutcomes.push({
          ...common,
          status: "included",
          exclusionReasons: [],
          selectedAfterGasReturnBps: selectedReturn,
          controlAfterGasReturnBps: controlReturn,
          selectedMinusControlAfterGasReturnBps: selectedReturn - controlReturn,
        });
      }
    }
  });

  const summaries: Record<string, ConditionalExitSummary> = {};
  for (const policyKey of POLICY_KEYS) {
    for (const slice of ["all", "early_half", "late_half"] as const) {
      summaries[`${policyKey}:${slice}`] = summarize(
        pairOutcomes.filter((row) => row.policyKey === policyKey
          && (slice === "all" || row.chronologySlice === slice)),
        `${BOOTSTRAP_SEED}:${policyKey}:${slice}`,
        bootstrapIterations,
      );
    }
  }
  const verdicts = POLICY_KEYS.map((policyKey) => verdict(policyKey, summaries));
  const passingPolicies = verdicts.filter((row) => row.passed).map((row) => row.policyKey);
  const candidatePolicy = passingPolicies.length === 1 ? passingPolicies[0]! : null;
  const candidateReason = passingPolicies.length === 1
    ? "exactly_one_policy_passed" as const
    : passingPolicies.length === 0
      ? "no_policy_passed" as const
      : "multiple_policies_require_predefined_tie_break" as const;

  assertSourcesStable(sourcePaths, identities, digests);
  const evaluation: ConditionalExitDevelopmentEvaluation = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    source: {
      entryManifestPath: paths.entryManifestPath,
      entryManifestSha256: digests.get(paths.entryManifestPath)!,
      entryManifestCasesSha256: entryDigest,
      entryReportPath: paths.entryReportPath,
      entryReportSha256: digests.get(paths.entryReportPath)!,
      exitManifestPath: paths.exitManifestPath,
      exitManifestSha256: digests.get(paths.exitManifestPath)!,
      exitManifestCasesSha256: exitDigest,
      exitReportPath: paths.exitReportPath,
      exitReportSha256: digests.get(paths.exitReportPath)!,
      policySidecarPath: paths.policySidecarPath,
      policySidecarSha256: digests.get(paths.policySidecarPath)!,
      blockFeeIndexPath: paths.blockFeeIndexPath,
      blockFeeIndexSha256: digests.get(paths.blockFeeIndexPath)!,
    },
    configuration: {
      conditionalExitConfigurationSha256: CONDITIONAL_EXIT_CONFIGURATION_SHA256,
      fixedAmountInRaw: "14000000000000000",
      quoteAsset: "canonical_WETH",
      gasMultiplierBps: GAS_MULTIPLIER_BPS,
      bootstrapIterations,
      bootstrapSeed: BOOTSTRAP_SEED,
      marketExitFailureAccounting: "zero_proceeds_plus_attempted_gas",
      unresolvedPairAccounting: "exclude_whole_matched_pair_for_policy",
    },
    methodology: {
      timing: "each policy derives one selected-pool state exit offset and applies that identical pair-relative offset to its contemporaneous control",
      returnAccounting: "fixed canonical-WETH notional; unspent entry quote remains cash and exact recovered WETH is exit proceeds",
      failurePolicy: "deterministic market exit failures have zero proceeds plus attempted gas; infrastructure or measurement failures exclude the whole matched pair for that policy",
      gasAccounting: "approve_quote plus buy and approve_token plus sell gas, each at the exact historical block base fee multiplied by 20000 basis points",
      uncertainty: "deterministic percentile bootstrap of means over connected token clusters",
      decisionRule: "pass only if pooled selected mean, median, leave-best-five mean, and bootstrap lower bound are positive; early and late selected mean and median are positive; and pooled matched versions of the same four metrics are positive",
    },
    policyKeys: POLICY_KEYS,
    caseOutcomes,
    pairOutcomes,
    summaries,
    verdicts,
    passingPolicies,
    candidatePolicy,
    candidateReason,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, evaluation);
  return evaluation;
}

function evaluateCase(
  pair: ParsedPair,
  assignment: ParsedAssignment,
  role: Role,
  context: EvaluationContext,
): ConditionalExitCaseOutcome {
  const entryCaseId = role === "selected" ? pair.selectedEntryCaseId : pair.controlEntryCaseId;
  const exitCaseId = role === "selected" ? assignment.selectedExitCaseId : assignment.controlExitCaseId;
  const entry = context.entries.get(entryCaseId)!;
  const exit = context.exits.get(exitCaseId)!;
  const common = {
    pairId: pair.pairId,
    policyKey: assignment.policyKey,
    role,
    entryCaseId,
    exitCaseId,
    entryBlockNumber: entry.blockNumber,
    exitBlockNumber: exit.exitBlockNumber,
    exitOffsetBlocks: assignment.exitOffsetBlocks,
    requestedAmountInRaw: "14000000000000000" as const,
  };
  const unresolved = (
    reason: string, entryStatus: string | null, exitStatus: string | null,
  ): ConditionalExitCaseOutcome => ({
    ...common,
    status: "unresolved",
    unresolvedReason: reason,
    entryExecutionStatus: entryStatus,
    exitExecutionStatus: exitStatus,
    entryCostWethRaw: null,
    unspentWethRaw: null,
    exitProceedsWethRaw: null,
    grossPnlWethRaw: null,
    grossReturnBps: null,
    entryGasUsed: null,
    exitGasUsed: null,
    entryGasCostWethRaw: null,
    exitGasCostWethRaw: null,
    totalGasCostWethRaw: null,
    afterGasPnlWethRaw: null,
    afterGasReturnBps: null,
  });
  const entryResult = context.entryResults.get(entryCaseId);
  if (entryResult === undefined) return unresolved("entry_result_missing", null, null);
  const acquired = (entryResult.status === "complete" || POST_BUY_DIAGNOSTIC_FAILURES.has(entryResult.status))
    && positiveRawOrNull(entryResult.quoteSpentRaw) !== null
    && positiveRawOrNull(entryResult.tokenReceivedRaw) !== null;
  if (!acquired) return unresolved(`entry_measurement:no_positive_acquisition:${entryResult.status}`, entryResult.status, null);
  const quoteSpent = positiveRaw(entryResult.quoteSpentRaw, `${entryCaseId}.quoteSpentRaw`);
  if (quoteSpent > FIXED_AMOUNT_IN_RAW) throw new Error(`${entryCaseId} spent more than fixed notional`);
  const entryGas = successfulGas(entryResult.transactions, ENTRY_GAS_STAGES, `${entryCaseId}:entry`);
  if (entryGas === null) return unresolved("entry_measurement:gas_missing", entryResult.status, null);
  const entryGasCost = gasCost(entryGas, context.fees.get(entry.blockNumber)!);
  const exitResult = context.exitResults.get(exitCaseId);
  if (exitResult === undefined) return unresolved("exit_result_missing", entryResult.status, null);
  if (INFRASTRUCTURE_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_infrastructure:${exitResult.status}`, entryResult.status, exitResult.status);
  }
  if (MEASUREMENT_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status);
  }
  const exitGas = exitResult.status === "complete"
    ? successfulGas(exitResult.transactions, EXIT_GAS_STAGES, `${exitCaseId}:exit`)
    : failureExitGas(exitResult);
  if (exitGas === null) return unresolved("exit_measurement:gas_missing", entryResult.status, exitResult.status);
  let proceeds: bigint;
  if (MARKET_EXIT_FAILURES.has(exitResult.status)) proceeds = 0n;
  else if (exitResult.status === "complete") proceeds = nonNegativeRaw(exitResult.wethRecoveredRaw, `${exitCaseId}.wethRecoveredRaw`);
  else return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status);
  const unspent = FIXED_AMOUNT_IN_RAW - quoteSpent;
  const grossPnl = unspent + proceeds - FIXED_AMOUNT_IN_RAW;
  const exitGasCost = gasCost(exitGas, context.fees.get(exit.exitBlockNumber)!);
  const totalGasCost = entryGasCost + exitGasCost;
  const afterGasPnl = grossPnl - totalGasCost;
  return {
    ...common,
    status: "resolved",
    unresolvedReason: null,
    entryExecutionStatus: entryResult.status,
    exitExecutionStatus: exitResult.status,
    entryCostWethRaw: quoteSpent.toString(),
    unspentWethRaw: unspent.toString(),
    exitProceedsWethRaw: proceeds.toString(),
    grossPnlWethRaw: grossPnl.toString(),
    grossReturnBps: signedBps(grossPnl, FIXED_AMOUNT_IN_RAW),
    entryGasUsed: entryGas.toString(),
    exitGasUsed: exitGas.toString(),
    entryGasCostWethRaw: entryGasCost.toString(),
    exitGasCostWethRaw: exitGasCost.toString(),
    totalGasCostWethRaw: totalGasCost.toString(),
    afterGasPnlWethRaw: afterGasPnl.toString(),
    afterGasReturnBps: signedBps(afterGasPnl, FIXED_AMOUNT_IN_RAW),
  };
}

function summarize(
  rows: readonly ConditionalExitPairOutcome[], seed: string, iterations: number,
): ConditionalExitSummary {
  const included = rows.filter((row) => row.status === "included");
  const metric = (field: "selectedAfterGasReturnBps" | "controlAfterGasReturnBps" | "selectedMinusControlAfterGasReturnBps") =>
    summarizeMetric(included.map((row) => ({ clusterId: row.clusterId, value: row[field]! })), `${seed}:${field}`, iterations);
  return {
    sourcePairCount: rows.length,
    includedPairCount: included.length,
    excludedPairCount: rows.length - included.length,
    connectedClusterCount: new Set(included.map((row) => row.clusterId)).size,
    exclusionReasonCounts: countReasons(rows.filter((row) => row.status === "excluded").flatMap((row) => row.exclusionReasons)),
    selectedAfterGasReturn: metric("selectedAfterGasReturnBps"),
    controlAfterGasReturn: metric("controlAfterGasReturnBps"),
    selectedMinusControlAfterGasReturn: metric("selectedMinusControlAfterGasReturnBps"),
  };
}

function summarizeMetric(
  rows: readonly { readonly clusterId: string; readonly value: number }[], seed: string, iterations: number,
): ConditionalExitMetricSummary {
  if (rows.length === 0) return {
    meanBps: null, medianBps: null, minimumBps: null, maximumBps: null,
    positiveCount: 0, negativeCount: 0, leaveBestOneOutMeanBps: null,
    leaveBestFiveOutMeanBps: null, bootstrap95: null,
  };
  const values = rows.map((row) => row.value).sort((a, b) => a - b);
  const byCluster = new Map<string, number[]>();
  for (const row of rows) byCluster.set(row.clusterId, [...(byCluster.get(row.clusterId) ?? []), row.value]);
  const clusterIds = [...byCluster.keys()].sort();
  const random = seededRandom(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let total = 0;
    let count = 0;
    for (let draw = 0; draw < clusterIds.length; draw += 1) {
      for (const value of byCluster.get(clusterIds[Math.floor(random() * clusterIds.length)]!)!) {
        total += value;
        count += 1;
      }
    }
    samples.push(total / count);
  }
  samples.sort((a, b) => a - b);
  return {
    meanBps: mean(values),
    medianBps: median(values),
    minimumBps: values[0]!,
    maximumBps: values.at(-1)!,
    positiveCount: values.filter((value) => value > 0).length,
    negativeCount: values.filter((value) => value < 0).length,
    leaveBestOneOutMeanBps: values.length > 1 ? mean(values.slice(0, -1)) : null,
    leaveBestFiveOutMeanBps: values.length > 5 ? mean(values.slice(0, -5)) : null,
    bootstrap95: {
      lowerBps: percentile(samples, 0.025),
      upperBps: percentile(samples, 0.975),
      iterations,
      resamplingUnit: "connected_token_cluster",
    },
  };
}

function verdict(
  policyKey: ConditionalExitPolicyKey,
  summaries: Readonly<Record<string, ConditionalExitSummary>>,
): ConditionalExitPolicyVerdict {
  const all = summaries[`${policyKey}:all`]!;
  const early = summaries[`${policyKey}:early_half`]!;
  const late = summaries[`${policyKey}:late_half`]!;
  const failed: string[] = [];
  const positive = (value: number | null): boolean => value !== null && value > 0;
  const checkPooled = (label: string, metric: ConditionalExitMetricSummary): void => {
    if (!positive(metric.meanBps)) failed.push(`${label}.meanBps`);
    if (!positive(metric.medianBps)) failed.push(`${label}.medianBps`);
    if (!positive(metric.leaveBestFiveOutMeanBps)) failed.push(`${label}.leaveBestFiveOutMeanBps`);
    if (!positive(metric.bootstrap95?.lowerBps ?? null)) failed.push(`${label}.bootstrap95.lowerBps`);
  };
  checkPooled("all.selected", all.selectedAfterGasReturn);
  checkPooled("all.matched", all.selectedMinusControlAfterGasReturn);
  for (const [label, summary] of [["early", early], ["late", late]] as const) {
    if (!positive(summary.selectedAfterGasReturn.meanBps)) failed.push(`${label}.selected.meanBps`);
    if (!positive(summary.selectedAfterGasReturn.medianBps)) failed.push(`${label}.selected.medianBps`);
  }
  return { policyKey, passed: failed.length === 0, failedRequirements: failed };
}

function parseSidecar(value: unknown): ParsedSidecar {
  const root = record(value, "policy sidecar");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.developmentOnly !== true
    || root.promotionEligible !== false || !Array.isArray(root.policies) || !Array.isArray(root.pairs)) {
    throw new Error("Policy sidecar envelope mismatch");
  }
  const source = record(root.source, "policy sidecar source");
  if (source.configurationSha256 !== CONDITIONAL_EXIT_CONFIGURATION_SHA256) {
    throw new Error("Policy sidecar configuration binding mismatch");
  }
  const policyRows = root.policies.map((value, index) => record(value, `policy sidecar policies[${index}]`));
  if (policyRows.length !== POLICY_KEYS.length
    || policyRows.some((row, index) => {
      const expected = FROZEN_POLICY_DEFINITIONS[index]!;
      return Object.keys(row).length !== Object.keys(expected).length
        || Object.entries(expected).some(([key, expectedValue]) => row[key] !== expectedValue);
    })) {
    throw new Error("Policy sidecar must contain the exact frozen policy order");
  }
  const seenPairs = new Set<string>();
  const pairs = root.pairs.map((value, pairIndex): ParsedPair => {
    const row = record(value, `policy sidecar pairs[${pairIndex}]`);
    const pairId = nonemptyString(row.pairId, `pairs[${pairIndex}].pairId`);
    if (seenPairs.has(pairId)) throw new Error(`Duplicate policy pair ${pairId}`);
    seenPairs.add(pairId);
    if (!Array.isArray(row.assignments) || row.assignments.length !== POLICY_KEYS.length) {
      throw new Error(`Pair ${pairId} must contain the exact four policy assignments`);
    }
    const assignments = row.assignments.map((value, assignmentIndex): ParsedAssignment => {
      const assignment = record(value, `${pairId}.assignments[${assignmentIndex}]`);
      const expectedPolicyKey = POLICY_KEYS[assignmentIndex]!;
      if (assignment.policyKey !== expectedPolicyKey) throw new Error(`Policy order mismatch for ${pairId}`);
      const policyKey = expectedPolicyKey;
      const trigger = assignment.trigger;
      if (trigger !== "consecutive_gate_failure" && trigger !== "activity_expiry" && trigger !== "maximum_hold_cap") {
        throw new Error(`Invalid trigger for ${pairId}:${policyKey}`);
      }
      return {
        policyKey,
        exitOffsetBlocks: safeInteger(assignment.exitOffsetBlocks, `${pairId}.exitOffsetBlocks`, 1),
        exitBlockNumber: safeInteger(assignment.exitBlockNumber, `${pairId}.exitBlockNumber`, 1),
        selectedExitCaseId: nonemptyString(assignment.selectedExitCaseId, `${pairId}.selectedExitCaseId`),
        controlExitCaseId: nonemptyString(assignment.controlExitCaseId, `${pairId}.controlExitCaseId`),
        trigger,
      };
    });
    return {
      pairId,
      entryBlockNumber: safeInteger(row.entryBlockNumber, `${pairId}.entryBlockNumber`, 1),
      selectedEntryCaseId: nonemptyString(row.selectedEntryCaseId, `${pairId}.selectedEntryCaseId`),
      controlEntryCaseId: nonemptyString(row.controlEntryCaseId, `${pairId}.controlEntryCaseId`),
      assignments,
    };
  });
  if (pairs.length < 2) throw new Error("Policy sidecar requires at least two chronological pairs");
  if (pairs.some((pair, index) => index > 0 && pair.entryBlockNumber < pairs[index - 1]!.entryBlockNumber)) {
    throw new Error("Policy pairs must be chronological");
  }
  return {
    generatedAt: safeInteger(root.generatedAt, "policy sidecar generatedAt", 1),
    sourceEntryManifestSha256: hexDigest(source.entryManifestSha256, "source.entryManifestSha256"),
    sourceEntryReportSha256: hexDigest(source.entryReportSha256, "source.entryReportSha256"),
    pairs,
  };
}

function validateEntries(entries: readonly OracleCase[]): void {
  for (const entry of entries) {
    if (!sameAddress(entry.quoteAddress, QUOTE_TOKENS.weth)) throw new Error(`${entry.caseId} does not use canonical WETH`);
    if (BigInt(entry.amountInRaw) !== FIXED_AMOUNT_IN_RAW) throw new Error(`${entry.caseId} does not use fixed notional`);
  }
}

function validateAssignments(
  pairs: readonly ParsedPair[],
  entries: ReadonlyMap<string, OracleCase>,
  exits: ReadonlyMap<string, OracleExitCase>,
  entryResults: ReadonlyMap<string, OracleCaseResult>,
): void {
  const referencedEntries = new Set<string>();
  const referencedExits = new Set<string>();
  for (const pair of pairs) {
    const selected = entries.get(pair.selectedEntryCaseId);
    const control = entries.get(pair.controlEntryCaseId);
    if (selected === undefined || control === undefined || selected.caseId === control.caseId) {
      throw new Error(`Pair ${pair.pairId} has invalid entry identities`);
    }
    if (selected.blockNumber !== pair.entryBlockNumber || control.blockNumber !== pair.entryBlockNumber) {
      throw new Error(`Pair ${pair.pairId} selected/control entry timing mismatch`);
    }
    referencedEntries.add(selected.caseId);
    referencedEntries.add(control.caseId);
    for (const assignment of pair.assignments) {
      if (assignment.exitBlockNumber !== pair.entryBlockNumber + assignment.exitOffsetBlocks) {
        throw new Error(`Pair ${pair.pairId}:${assignment.policyKey} sidecar offset mismatch`);
      }
      for (const [entry, exitCaseId] of [[selected, assignment.selectedExitCaseId], [control, assignment.controlExitCaseId]] as const) {
        const exit = exits.get(exitCaseId);
        if (exit === undefined || exit.caseId !== `${entry.caseId}-exit-b${assignment.exitOffsetBlocks}`
          || exit.horizonKey !== `b${assignment.exitOffsetBlocks}`
          || exit.entryBlockNumber !== entry.blockNumber || exit.exitBlockNumber !== assignment.exitBlockNumber
          || exit.ammVersion !== entry.ammVersion || !sameAddress(exit.poolAddress, entry.poolAddress)
          || !sameAddress(exit.tokenAddress, entry.tokenAddress) || !sameAddress(exit.quoteAddress, entry.quoteAddress)
          || exit.feeTier !== entry.feeTier) {
          throw new Error(`Exit identity or timing mismatch for ${exitCaseId}`);
        }
        const entryResult = entryResults.get(entry.caseId);
        if (entryResult === undefined || exit.tokenAmountRaw !== entryResult.tokenReceivedRaw) {
          throw new Error(`Exit amount does not match exact acquisition for ${exitCaseId}`);
        }
        referencedExits.add(exitCaseId);
      }
    }
  }
  if (referencedEntries.size !== entries.size) throw new Error("Entry manifest contains unassigned cases");
  if (referencedExits.size !== exits.size) throw new Error("Exit manifest contains unassigned cases");
}

function parseEntryReport(
  value: unknown, cases: readonly OracleCase[], digest: string,
): ReadonlyMap<string, OracleCaseResult> {
  const root = record(value, "entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== digest || !Array.isArray(root.results)) {
    throw new Error("Entry report source digest or schema mismatch");
  }
  const expected = new Map(cases.map((row) => [row.caseId, row]));
  const results = new Map<string, OracleCaseResult>();
  root.results.forEach((value, index) => {
    const row = record(value, `entry results[${index}]`) as unknown as OracleCaseResult;
    const expectedInput = expected.get(row.input?.caseId);
    if (expectedInput === undefined || JSON.stringify(row.input) !== JSON.stringify(expectedInput)
      || !ORACLE_STATUSES.includes(row.status) || results.has(row.input.caseId)) {
      throw new Error(`Entry result identity mismatch at ${index}`);
    }
    validateTransactions(row.transactions, `${row.input.caseId}.transactions`);
    if (row.amountInRaw !== row.input.amountInRaw) throw new Error(`Entry amount mismatch for ${row.input.caseId}`);
    results.set(row.input.caseId, row);
  });
  if (results.size !== cases.length) throw new Error("Entry report is incomplete");
  return results;
}

function parseExitReport(
  value: unknown, cases: readonly OracleExitCase[], digest: string,
): ReadonlyMap<string, OracleExitResult> {
  const root = record(value, "exit report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== digest || !Array.isArray(root.results)) {
    throw new Error("Exit report source digest or schema mismatch");
  }
  const expected = new Map(cases.map((row) => [row.caseId, row]));
  const results = new Map<string, OracleExitResult>();
  root.results.forEach((value, index) => {
    const row = record(value, `exit results[${index}]`) as unknown as OracleExitResult;
    const expectedInput = expected.get(row.input?.caseId);
    if (expectedInput === undefined || JSON.stringify(row.input) !== JSON.stringify(expectedInput)
      || !ORACLE_EXIT_STATUSES.includes(row.status) || results.has(row.input.caseId)) {
      throw new Error(`Exit report identity mismatch at ${index}`);
    }
    if (row.tokenAmountAttemptedRaw !== row.input.tokenAmountRaw) throw new Error(`Exit attempted amount mismatch for ${row.input.caseId}`);
    validateTransactions(row.transactions, `${row.input.caseId}.transactions`);
    results.set(row.input.caseId, row);
  });
  if (results.size !== cases.length) throw new Error("Exit report is incomplete");
  return results;
}

function parseFees(value: unknown): ReadonlyMap<number, bigint> {
  const root = record(value, "block fee index") as unknown as BlockFeeIndex;
  if (root.schemaVersion !== 1 || !Number.isSafeInteger(root.generatedAt) || !Array.isArray(root.blocks)) {
    throw new Error("Block fee index schema mismatch");
  }
  const fees = new Map<number, bigint>();
  root.blocks.forEach((row, index) => {
    const block = safeInteger(row.blockNumber, `block fees[${index}].blockNumber`, 1);
    const fee = nonNegativeRaw(row.baseFeePerGasWei, `block fees[${index}].baseFeePerGasWei`);
    if (fees.has(block)) throw new Error(`Duplicate block fee ${block}`);
    fees.set(block, fee);
  });
  return fees;
}

function connectedTokenClusters(
  pairs: readonly ParsedPair[], entries: ReadonlyMap<string, OracleCase>,
): ReadonlyMap<string, string> {
  const parent = new Map(pairs.map((pair) => [pair.pairId, pair.pairId]));
  const find = (id: string): string => {
    const current = parent.get(id)!;
    if (current === id) return id;
    const root = find(current);
    parent.set(id, root);
    return root;
  };
  const union = (left: string, right: string): void => {
    const a = find(left);
    const b = find(right);
    if (a === b) return;
    if (a.localeCompare(b) < 0) parent.set(b, a); else parent.set(a, b);
  };
  const firstByToken = new Map<string, string>();
  for (const pair of pairs) {
    for (const entryId of [pair.selectedEntryCaseId, pair.controlEntryCaseId]) {
      const token = entries.get(entryId)!.tokenAddress.toLowerCase();
      const first = firstByToken.get(token);
      if (first === undefined) firstByToken.set(token, pair.pairId); else union(first, pair.pairId);
    }
  }
  const members = new Map<string, string[]>();
  for (const pair of pairs) members.set(find(pair.pairId), [...(members.get(find(pair.pairId)) ?? []), pair.pairId]);
  const output = new Map<string, string>();
  for (const group of members.values()) {
    group.sort();
    const cluster = `token-cluster-${sha256(Buffer.from(group.join("\n"))).slice(0, 16)}`;
    group.forEach((pairId) => output.set(pairId, cluster));
  }
  return output;
}

function successfulGas(
  transactions: readonly OracleTransactionResult[], stages: ReadonlySet<string>, label: string,
): bigint | null {
  let total = 0n;
  const seen = new Set<string>();
  for (const transaction of transactions) {
    if (!stages.has(transaction.stage)) continue;
    seen.add(transaction.stage);
    if (!transaction.submitted || !transaction.succeeded || transaction.gasUsed === null) return null;
    total += BigInt(transaction.gasUsed);
  }
  if ([...stages].some((stage) => !seen.has(stage))) throw new Error(`${label} lacks required transaction stage`);
  return total;
}

function failureExitGas(result: OracleExitResult): bigint | null {
  const required = result.status === "invalid_deployment" ? []
    : result.status === "token_approval_failed" ? ["approve_token"] : ["approve_token", "sell"];
  let total = 0n;
  const seen = new Set<string>();
  for (const transaction of result.transactions) {
    if (!EXIT_GAS_STAGES.has(transaction.stage) || !transaction.submitted) continue;
    if (transaction.gasUsed === null) return null;
    seen.add(transaction.stage);
    total += BigInt(transaction.gasUsed);
  }
  return required.some((stage) => !seen.has(stage)) ? null : total;
}

function validateTransactions(value: unknown, field: string): asserts value is readonly OracleTransactionResult[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const row = record(candidate, `${field}[${index}]`);
    const stage = String(row.stage);
    if (!["fund_quote", "approve_quote", "buy", "approve_token", "sell"].includes(stage)
      || typeof row.submitted !== "boolean" || typeof row.succeeded !== "boolean"
      || (row.gasUsed !== null && (typeof row.gasUsed !== "string" || !/^[1-9]\d*$/u.test(row.gasUsed)))) {
      throw new Error(`${field}[${index}] has malformed gas state`);
    }
    if (row.submitted === false && (row.succeeded !== false || row.gasUsed !== null)) throw new Error(`${field}[${index}] malformed submission`);
    if (seen.has(stage)) throw new Error(`${field} duplicate stage ${stage}`);
    seen.add(stage);
  }
}

function assertNoLeakage(value: unknown, field: string): void {
  if (Array.isArray(value)) { value.forEach((row, index) => assertNoLeakage(row, `${field}[${index}]`)); return; }
  if (value === null || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    const normalized = key.replace(/[^a-z0-9]/giu, "").toLowerCase();
    if (normalized === "actor" || normalized.startsWith("actoraddress") || normalized.includes("wallet")
      || normalized.includes("outcome") || normalized.includes("pnl") || normalized.includes("profit")
      || normalized.includes("proceeds") || normalized.includes("recovered") || normalized.includes("return")
      || normalized.includes("futureprice")) throw new Error(`${field}.${key} contains forbidden leakage`);
    assertNoLeakage(nested, `${field}.${key}`);
  }
}

function gasCost(gas: bigint, baseFee: bigint): bigint {
  return gas * baseFee * BigInt(GAS_MULTIPLIER_BPS) / 10_000n;
}

function signedBps(numerator: bigint, denominator: bigint): number {
  const value = numerator * 10_000n / denominator;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Return exceeds safe integer range");
  return Number(value);
}

function preciseBps(numerator: bigint, denominator: bigint): number {
  const value = numerator * 100_000_000n / denominator;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Return exceeds safe integer range");
  return Number(value) / 10_000;
}

function mean(values: readonly number[]): number { return values.reduce((sum, value) => sum + value, 0) / values.length; }
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
function percentile(sorted: readonly number[], probability: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(probability * sorted.length) - 1))]!;
}
function seededRandom(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 0x9e3779b9;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; };
}

function positiveRawOrNull(value: unknown): bigint | null {
  return typeof value === "string" && /^\d+$/u.test(value) && BigInt(value) > 0n ? BigInt(value) : null;
}
function positiveRaw(value: unknown, field: string): bigint {
  const parsed = nonNegativeRaw(value, field);
  if (parsed <= 0n) throw new Error(`${field} must be positive`);
  return parsed;
}
function nonNegativeRaw(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new Error(`${field} must be a nonnegative integer string`);
  return BigInt(value);
}
function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be nonempty`);
  return value;
}
function hexDigest(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}
function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}
function sameAddress(left: string, right: string): boolean { return getAddress(left) === getAddress(right); }
function uniqueSorted(values: readonly string[]): string[] { return [...new Set(values)].sort(); }
function countReasons(reasons: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  reasons.forEach((reason) => { counts[reason] = (counts[reason] ?? 0) + 1; });
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}
function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}
function parseJson(bytes: Buffer, field: string): unknown {
  try { return JSON.parse(bytes.toString("utf8")) as unknown; } catch (error) { throw new Error(`Cannot parse ${field}: ${String(error)}`); }
}
function sha256(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const a = statSync(left);
  const b = statSync(right);
  return (a.dev === b.dev && a.ino === b.ino) || realpathSync(left) === realpathSync(right);
}
function rejectAliases(paths: readonly string[], message: string): void {
  for (let i = 0; i < paths.length; i += 1) for (let j = i + 1; j < paths.length; j += 1) if (sameFile(paths[i]!, paths[j]!)) throw new Error(message);
}
function assertSourcesStable(
  paths: readonly string[], identities: ReadonlyMap<string, string>, digests: ReadonlyMap<string, string>,
): void {
  for (const path of paths) if (statIdentity(path) !== identities.get(path) || sha256(readFileSync(path)) !== digests.get(path)) {
    throw new Error(`Source artifact changed during conditional-exit evaluation: ${path}`);
  }
}

export function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 7) throw new Error("Usage: evaluate-searcher-conditional-exit-development <entry-manifest> <entry-report> <exit-manifest> <exit-report> <policy-sidecar> <block-fees> <output>");
  const evaluation = evaluateSearcherConditionalExitDevelopment({
    entryManifestPath: args[0]!, entryReportPath: args[1]!, exitManifestPath: args[2]!,
    exitReportPath: args[3]!, policySidecarPath: args[4]!, blockFeeIndexPath: args[5]!, outputPath: args[6]!,
  });
  console.log(JSON.stringify({
    outputPath: resolve(args[6]!),
    caseOutcomes: evaluation.caseOutcomes.length,
    pairOutcomes: evaluation.pairOutcomes.length,
    passingPolicies: evaluation.passingPolicies,
    candidatePolicy: evaluation.candidatePolicy,
    candidateReason: evaluation.candidateReason,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
