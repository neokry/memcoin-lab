import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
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

const FIXED_AMOUNT_IN_RAW = 14_000_000_000_000_000n;
const GAS_MULTIPLIER_BPS = 20_000;
const BOOTSTRAP_ITERATIONS = 10_000;
const BOOTSTRAP_SEED = "searcher-quote-replay-connected-token-bootstrap-v1";
const ENTRY_GAS_STAGES = new Set(["approve_quote", "buy"]);
const EXIT_GAS_STAGES = new Set(["approve_token", "sell"]);
const MARKET_ENTRY_FAILURES = new Set([
  "invalid_deployment",
  "quote_approval_failed",
  "buy_reverted",
  "zero_buy_output",
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
]);
const MARKET_EXIT_FAILURES = new Set([
  "invalid_deployment",
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
]);
const INFRASTRUCTURE_EXIT_FAILURES = new Set(["setup_failed"]);
const MEASUREMENT_EXIT_FAILURES = new Set([
  "unsupported_quote_asset",
  "balance_layout_unsupported",
  "balance_seed_failed",
]);
const POST_BUY_DIAGNOSTIC_FAILURES = new Set([
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
]);
const HORIZONS = {
  b100: 100,
  b150: 150,
} as const;

type SearcherRole = "selected" | "skipped_control";
type ChronologySplit = "development" | "evaluation";
type HorizonKey = keyof typeof HORIZONS;

interface ParsedAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: SearcherRole;
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly causalCutoffBlock: number;
}

interface ParsedAttributionSidecar {
  readonly generatedAt: number;
  readonly cases: Readonly<Record<string, ParsedAttribution>>;
}

interface PairDefinition {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly chronologySplit: ChronologySplit;
  readonly causalCutoffBlock: number;
  readonly selectedCaseId: string;
  readonly controlCaseIds: readonly string[];
  readonly tokenAddresses: readonly Address[];
}

interface EvaluationContext {
  readonly entryResults: ReadonlyMap<string, OracleCaseResult>;
  readonly exitByEntryAndHorizon: ReadonlyMap<string, OracleExitCase>;
  readonly exitResults: ReadonlyMap<string, OracleExitResult>;
  readonly fees: ReadonlyMap<number, bigint>;
}

export interface SearcherQuoteCaseOutcome {
  readonly caseId: string;
  readonly exitCaseId: string | null;
  readonly pairId: string;
  readonly role: SearcherRole;
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly horizonKey: HorizonKey;
  readonly status: "resolved" | "unresolved";
  readonly unresolvedReason: string | null;
  readonly entryExecutionStatus: string | null;
  readonly exitExecutionStatus: string | null;
  readonly requestedAmountInRaw: string;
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

export interface SearcherQuotePairOutcome {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly chronologySplit: ChronologySplit;
  readonly causalCutoffBlock: number;
  readonly horizonKey: HorizonKey;
  readonly clusterId: string;
  readonly selectedCaseId: string;
  readonly controlCaseIds: readonly string[];
  readonly status: "included" | "excluded";
  readonly exclusionReasons: readonly string[];
  readonly selectedGrossReturnBps: number | null;
  readonly controlMeanGrossReturnBps: number | null;
  readonly selectedMinusControlGrossReturnBps: number | null;
  readonly selectedAfterGasReturnBps: number | null;
  readonly controlMeanAfterGasReturnBps: number | null;
  readonly selectedMinusControlAfterGasReturnBps: number | null;
}

export interface BootstrapInterval {
  readonly lowerBps: number;
  readonly upperBps: number;
  readonly iterations: 10_000;
  readonly resamplingUnit: "connected_token_cluster";
}

export interface ReturnMetricSummary {
  readonly meanBps: number | null;
  readonly medianBps: number | null;
  readonly minimumBps: number | null;
  readonly maximumBps: number | null;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly leaveBestOneOutMeanBps: number | null;
  readonly leaveBestFiveOutMeanBps: number | null;
  readonly bootstrap95: BootstrapInterval | null;
}

export interface SearcherQuoteReplaySummary {
  readonly sourcePairCount: number;
  readonly includedPairCount: number;
  readonly excludedPairCount: number;
  readonly connectedClusterCount: number;
  readonly exclusionReasonCounts: Readonly<Record<string, number>>;
  readonly selectedGrossReturn: ReturnMetricSummary;
  readonly controlGrossReturn: ReturnMetricSummary;
  readonly selectedMinusControlGrossReturn: ReturnMetricSummary;
  readonly selectedAfterGasReturn: ReturnMetricSummary;
  readonly controlAfterGasReturn: ReturnMetricSummary;
  readonly selectedMinusControlAfterGasReturn: ReturnMetricSummary;
}

export interface SearcherQuoteTimingDiagnostic {
  readonly pairId: string;
  readonly selectedCaseId: string;
  readonly chronologySplit: ChronologySplit;
  readonly clusterId: string;
  readonly status: "included" | "excluded";
  readonly exclusionReasons: readonly string[];
  readonly b100AfterGasReturnBps: number | null;
  readonly b150AfterGasReturnBps: number | null;
  readonly b150MinusB100AfterGasReturnBps: number | null;
  readonly b100AfterGasPnlWethRaw: string | null;
  readonly b150AfterGasPnlWethRaw: string | null;
  readonly b150MinusB100AfterGasPnlWethRaw: string | null;
}

export interface SearcherQuoteTimingSummary {
  readonly sourceSelectedCount: number;
  readonly includedSelectedCount: number;
  readonly excludedSelectedCount: number;
  readonly connectedClusterCount: number;
  readonly exclusionReasonCounts: Readonly<Record<string, number>>;
  readonly b150MinusB100AfterGasReturn: ReturnMetricSummary;
}

export interface SearcherQuoteReplayEvaluation {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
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
    readonly attributionSidecarPath: string;
    readonly attributionSidecarSha256: string;
    readonly blockFeeIndexPath: string;
    readonly blockFeeIndexSha256: string;
  };
  readonly configuration: {
    readonly fixedAmountInRaw: "14000000000000000";
    readonly quoteAsset: "canonical_WETH";
    readonly entryBlockOffsetFromCausalCutoff: 1;
    readonly gasMultiplierBps: 20_000;
    readonly bootstrapIterations: 10_000;
    readonly bootstrapSeed: string;
    readonly marketFailureAccounting: "total_loss";
  };
  readonly methodology: {
    readonly temporalContract: string;
    readonly returnAccounting: string;
    readonly failurePolicy: string;
    readonly gasAccounting: string;
    readonly pairing: string;
    readonly uncertainty: string;
    readonly timingDiagnostic: string;
    readonly interpretation: string;
  };
  readonly horizons: readonly { readonly key: HorizonKey; readonly delayBlocks: 100 | 150 }[];
  readonly caseOutcomes: readonly SearcherQuoteCaseOutcome[];
  readonly pairOutcomes: readonly SearcherQuotePairOutcome[];
  readonly summaries: Readonly<Record<string, SearcherQuoteReplaySummary>>;
  readonly timingDiagnostics: readonly SearcherQuoteTimingDiagnostic[];
  readonly timingSummaries: Readonly<Record<string, SearcherQuoteTimingSummary>>;
}

export interface EvaluateSearcherQuoteReplayInput {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly attributionSidecarPath: string;
  readonly blockFeeIndexPath: string;
  readonly outputPath?: string;
  readonly generatedAt?: number;
}

/** Evaluates frozen exact replay artifacts without RPC, wallets, or transaction construction. */
export function evaluateSearcherQuoteReplay(
  input: EvaluateSearcherQuoteReplayInput,
): SearcherQuoteReplayEvaluation {
  const paths = {
    entryManifestPath: resolve(input.entryManifestPath),
    entryReportPath: resolve(input.entryReportPath),
    exitManifestPath: resolve(input.exitManifestPath),
    exitReportPath: resolve(input.exitReportPath),
    attributionSidecarPath: resolve(input.attributionSidecarPath),
    blockFeeIndexPath: resolve(input.blockFeeIndexPath),
  };
  const sourcePaths = Object.values(paths);
  rejectAliases(sourcePaths, "Source artifacts may not alias each other");
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  if (outputPath !== undefined && sourcePaths.some((path) => pathsReferToSameFile(path, outputPath))) {
    throw new Error("Quote replay evaluation output may not overwrite or alias a source artifact");
  }
  const generatedAt = safeInteger(input.generatedAt ?? Date.now(), "generatedAt", 1);
  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const sourceBytes = new Map(sourcePaths.map((path) => [path, readFileSync(path)]));
  const sourceSha = new Map([...sourceBytes].map(([path, bytes]) => [path, sha256(bytes)]));

  const rawEntryManifest = parseJson(sourceBytes.get(paths.entryManifestPath)!, "entry manifest");
  const rawExitManifest = parseJson(sourceBytes.get(paths.exitManifestPath)!, "exit manifest");
  const rawAttribution = parseJson(sourceBytes.get(paths.attributionSidecarPath)!, "attribution sidecar");
  assertNoActorOrOutcomeLeakage(rawEntryManifest, "entry manifest");
  assertNoActorOrOutcomeLeakage(rawExitManifest, "exit manifest");
  assertNoActorOrOutcomeLeakage(rawAttribution, "attribution sidecar");
  const entryManifest = parseOracleManifest(rawEntryManifest);
  const exitManifest = parseOracleExitManifest(rawExitManifest);
  const attribution = parseAttribution(rawAttribution);
  const entryDigest = manifestCasesSha256(entryManifest.cases);
  const exitDigest = manifestCasesSha256(exitManifest.cases);
  const entryResults = parseEntryReport(
    parseJson(sourceBytes.get(paths.entryReportPath)!, "entry report"),
    entryManifest.cases,
    entryDigest,
  );
  const exitResults = parseExitReport(
    parseJson(sourceBytes.get(paths.exitReportPath)!, "exit report"),
    exitManifest.cases,
    exitDigest,
  );
  const feeIndex = parseBlockFeeIndex(parseJson(sourceBytes.get(paths.blockFeeIndexPath)!, "block fee index"));
  if (entryManifest.generatedAt !== exitManifest.generatedAt
    || entryManifest.generatedAt !== attribution.generatedAt) {
    throw new Error("Entry, exit, and attribution generatedAt mismatch");
  }
  validateEntries(entryManifest.cases, attribution.cases);
  const horizons = validateAndIndexExits(entryManifest.cases, exitManifest.cases);
  const exitByEntryAndHorizon = new Map(exitManifest.cases.map((candidate) => [
    lookupKey(entryCaseIdFromExit(candidate), requiredHorizon(candidate)),
    candidate,
  ]));
  const fees = indexFees(feeIndex);
  for (const block of new Set([
    ...entryManifest.cases.map((candidate) => candidate.blockNumber),
    ...exitManifest.cases.map((candidate) => candidate.exitBlockNumber),
  ])) {
    if (!fees.has(block)) throw new Error(`Block fee index is missing required block ${block}`);
  }

  const context: EvaluationContext = {
    entryResults,
    exitByEntryAndHorizon,
    exitResults,
    fees,
  };
  const caseOutcomes = entryManifest.cases.flatMap((entry) => horizons.map((horizon) => evaluateCase(
    entry,
    attribution.cases[entry.caseId]!,
    horizon.key,
    context,
  )));
  const pairs = buildPairDefinitions(entryManifest.cases, attribution.cases);
  const clusterByPair = connectedTokenClusters(pairs);
  const outcomes = new Map(caseOutcomes.map((candidate) => [
    lookupKey(candidate.caseId, candidate.horizonKey),
    candidate,
  ]));
  const pairOutcomes = pairs.flatMap((pair) => horizons.map((horizon) => evaluatePair(
    pair,
    horizon.key,
    outcomes,
    clusterByPair.get(pair.pairId)!,
  )));
  const summaries: Record<string, SearcherQuoteReplaySummary> = {};
  for (const horizon of horizons) {
    for (const split of ["all", "development", "evaluation"] as const) {
      summaries[`${split}:${horizon.key}`] = summarizePairs(
        pairOutcomes.filter((candidate) => candidate.horizonKey === horizon.key
          && (split === "all" || candidate.chronologySplit === split)),
        `${BOOTSTRAP_SEED}:${split}:${horizon.key}`,
      );
    }
    const development = pairOutcomes.filter((candidate) => candidate.horizonKey === horizon.key
      && candidate.chronologySplit === "development")
      .sort((left, right) => left.causalCutoffBlock - right.causalCutoffBlock
        || left.pairId.localeCompare(right.pairId));
    const earlyCount = Math.floor(development.length / 2);
    summaries[`development_early_half:${horizon.key}`] = summarizePairs(
      development.slice(0, earlyCount),
      `${BOOTSTRAP_SEED}:development_early_half:${horizon.key}`,
    );
    summaries[`development_late_half:${horizon.key}`] = summarizePairs(
      development.slice(earlyCount),
      `${BOOTSTRAP_SEED}:development_late_half:${horizon.key}`,
    );
  }

  const hasBothHorizons = horizons.some((candidate) => candidate.key === "b100")
    && horizons.some((candidate) => candidate.key === "b150");
  const timingDiagnostics = hasBothHorizons
    ? pairs.map((pair) => evaluateTiming(pair, outcomes, clusterByPair.get(pair.pairId)!))
    : [];
  const timingSummaries: Record<string, SearcherQuoteTimingSummary> = {};
  if (hasBothHorizons) {
    for (const split of ["all", "development", "evaluation"] as const) {
      timingSummaries[split] = summarizeTiming(
        timingDiagnostics.filter((candidate) => split === "all" || candidate.chronologySplit === split),
        `${BOOTSTRAP_SEED}:timing:${split}`,
      );
    }
  }

  assertSourcesUnchanged(sourcePaths, identitiesBefore, sourceSha);
  const evaluation: SearcherQuoteReplayEvaluation = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    source: {
      entryManifestPath: paths.entryManifestPath,
      entryManifestSha256: sourceSha.get(paths.entryManifestPath)!,
      entryManifestCasesSha256: entryDigest,
      entryReportPath: paths.entryReportPath,
      entryReportSha256: sourceSha.get(paths.entryReportPath)!,
      exitManifestPath: paths.exitManifestPath,
      exitManifestSha256: sourceSha.get(paths.exitManifestPath)!,
      exitManifestCasesSha256: exitDigest,
      exitReportPath: paths.exitReportPath,
      exitReportSha256: sourceSha.get(paths.exitReportPath)!,
      attributionSidecarPath: paths.attributionSidecarPath,
      attributionSidecarSha256: sourceSha.get(paths.attributionSidecarPath)!,
      blockFeeIndexPath: paths.blockFeeIndexPath,
      blockFeeIndexSha256: sourceSha.get(paths.blockFeeIndexPath)!,
    },
    configuration: {
      fixedAmountInRaw: "14000000000000000",
      quoteAsset: "canonical_WETH",
      entryBlockOffsetFromCausalCutoff: 1,
      gasMultiplierBps: GAS_MULTIPLIER_BPS,
      bootstrapIterations: BOOTSTRAP_ITERATIONS,
      bootstrapSeed: BOOTSTRAP_SEED,
      marketFailureAccounting: "total_loss",
    },
    methodology: {
      temporalContract: "features stop at decision block minus one; entry is decision block; exits are the same decision block plus exactly 100 or 150 blocks",
      returnAccounting: "fixed canonical-WETH raw-unit notional; unspent entry quote remains cash and exact recovered WETH is proceeds",
      failurePolicy: "market entry failures are full-notional losses plus measured attempted entry gas; market exit failures have zero proceeds plus measured attempted exit gas; infrastructure, measurement, and missing failures exclude the entire matched pair only at that horizon",
      gasAccounting: "exact approve_quote plus buy entry gas and approve_token plus sell exit gas, each multiplied by its fork block historical base fee and the frozen 20000 basis-point multiplier",
      pairing: "one selected case minus the arithmetic mean of one or more controls in the same frozen pair",
      uncertainty: "deterministic 10000-iteration percentile bootstrap of means over connected token clusters",
      timingDiagnostic: "descriptive selected-case b150 minus b100 after-gas return on identical frozen cases when both horizons resolve",
      interpretation: "descriptive exact matched-replay estimates only; no promotion or deployment decision is encoded",
    },
    horizons,
    caseOutcomes,
    pairOutcomes,
    summaries,
    timingDiagnostics,
    timingSummaries,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, evaluation);
  return evaluation;
}

function evaluateCase(
  entry: OracleCase,
  attribution: ParsedAttribution,
  horizonKey: HorizonKey,
  context: EvaluationContext,
): SearcherQuoteCaseOutcome {
  const requested = FIXED_AMOUNT_IN_RAW;
  const common = {
    caseId: entry.caseId,
    pairId: attribution.pairId,
    role: attribution.role,
    controlOrdinal: attribution.controlOrdinal,
    chronologySplit: attribution.chronologySplit,
    horizonKey,
    requestedAmountInRaw: requested.toString(),
  } as const;
  const exitCase = context.exitByEntryAndHorizon.get(lookupKey(entry.caseId, horizonKey));
  const unresolved = (
    reason: string,
    entryStatus: string | null,
    exitStatus: string | null,
  ): SearcherQuoteCaseOutcome => ({
    ...common,
    exitCaseId: exitCase?.caseId ?? null,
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

  const entryResult = context.entryResults.get(entry.caseId);
  if (entryResult === undefined) return unresolved("entry_result_missing", null, null);
  if (entryResult.amountInRaw !== entry.amountInRaw) {
    throw new Error(`Entry result amountInRaw mismatch for ${entry.caseId}`);
  }
  const acquiredToken = (entryResult.status === "complete" || POST_BUY_DIAGNOSTIC_FAILURES.has(entryResult.status))
    && isPositiveRaw(entryResult.quoteSpentRaw)
    && isPositiveRaw(entryResult.tokenReceivedRaw);
  if (entryResult.status !== "complete" && !acquiredToken) {
    if (MARKET_ENTRY_FAILURES.has(entryResult.status)) {
      const entryGas = measuredFailureEntryGas(entryResult);
      if (entryGas === null) return unresolved("entry_measurement:gas_missing", entryResult.status, null);
      const entryGasCost = gasCost(entryGas, context.fees.get(entry.blockNumber)!);
      const grossPnl = -requested;
      const afterGasPnl = grossPnl - entryGasCost;
      return {
        ...common,
        exitCaseId: null,
        status: "resolved",
        unresolvedReason: null,
        entryExecutionStatus: entryResult.status,
        exitExecutionStatus: "not_required_entry_market_failure",
        entryCostWethRaw: requested.toString(),
        unspentWethRaw: "0",
        exitProceedsWethRaw: "0",
        grossPnlWethRaw: grossPnl.toString(),
        grossReturnBps: -10_000,
        entryGasUsed: entryGas.toString(),
        exitGasUsed: "0",
        entryGasCostWethRaw: entryGasCost.toString(),
        exitGasCostWethRaw: "0",
        totalGasCostWethRaw: entryGasCost.toString(),
        afterGasPnlWethRaw: afterGasPnl.toString(),
        afterGasReturnBps: signedBps(afterGasPnl, requested),
      };
    }
    const kind = entryResult.status === "setup_failed" ? "infrastructure" : "measurement";
    return unresolved(`entry_${kind}:${entryResult.status}`, entryResult.status, null);
  }
  if (!acquiredToken) {
    return unresolved("entry_measurement:missing_exact_fill", entryResult.status, null);
  }
  const quoteSpent = positiveRaw(entryResult.quoteSpentRaw, `${entry.caseId}.quoteSpentRaw`);
  positiveRaw(entryResult.tokenReceivedRaw, `${entry.caseId}.tokenReceivedRaw`);
  if (quoteSpent > requested) throw new Error(`${entry.caseId} spent more than its fixed quote notional`);
  const entryGas = measuredSuccessfulGas(entryResult.transactions, ENTRY_GAS_STAGES, `${entry.caseId}:entry`);
  if (entryGas === null) return unresolved("entry_measurement:gas_missing", entryResult.status, null);
  const entryGasCost = gasCost(entryGas, context.fees.get(entry.blockNumber)!);
  const unspent = requested - quoteSpent;
  if (exitCase === undefined) return unresolved("exit_manifest_case_missing", entryResult.status, null);
  if (exitCase.tokenAmountRaw !== entryResult.tokenReceivedRaw) {
    throw new Error(`Exit token amount does not match exact entry fill for ${exitCase.caseId}`);
  }
  const exitResult = context.exitResults.get(exitCase.caseId);
  if (exitResult === undefined) return unresolved("exit_result_missing", entryResult.status, null);
  if (exitResult.tokenAmountAttemptedRaw !== exitCase.tokenAmountRaw) {
    throw new Error(`Exit attempted amount identity mismatch for ${exitCase.caseId}`);
  }
  if (INFRASTRUCTURE_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_infrastructure:${exitResult.status}`, entryResult.status, exitResult.status);
  }
  if (MEASUREMENT_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status);
  }
  const exitGas = exitResult.status === "complete"
    ? measuredSuccessfulGas(exitResult.transactions, EXIT_GAS_STAGES, `${exitCase.caseId}:exit`)
    : measuredFailureExitGas(exitResult);
  if (exitGas === null) return unresolved("exit_measurement:gas_missing", entryResult.status, exitResult.status);
  const exitGasCost = gasCost(exitGas, context.fees.get(exitCase.exitBlockNumber)!);
  let proceeds: bigint;
  if (MARKET_EXIT_FAILURES.has(exitResult.status)) {
    proceeds = 0n;
  } else if (exitResult.status === "complete" && exitResult.wethRecoveredRaw !== null) {
    proceeds = positiveRaw(exitResult.wethRecoveredRaw, `${exitCase.caseId}.wethRecoveredRaw`);
  } else {
    return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status);
  }
  const grossPnl = unspent + proceeds - requested;
  const totalGasCost = entryGasCost + exitGasCost;
  const afterGasPnl = grossPnl - totalGasCost;
  return {
    ...common,
    exitCaseId: exitCase.caseId,
    status: "resolved",
    unresolvedReason: null,
    entryExecutionStatus: entryResult.status,
    exitExecutionStatus: exitResult.status,
    entryCostWethRaw: quoteSpent.toString(),
    unspentWethRaw: unspent.toString(),
    exitProceedsWethRaw: proceeds.toString(),
    grossPnlWethRaw: grossPnl.toString(),
    grossReturnBps: signedBps(grossPnl, requested),
    entryGasUsed: entryGas.toString(),
    exitGasUsed: exitGas.toString(),
    entryGasCostWethRaw: entryGasCost.toString(),
    exitGasCostWethRaw: exitGasCost.toString(),
    totalGasCostWethRaw: totalGasCost.toString(),
    afterGasPnlWethRaw: afterGasPnl.toString(),
    afterGasReturnBps: signedBps(afterGasPnl, requested),
  };
}

function evaluatePair(
  pair: PairDefinition,
  horizonKey: HorizonKey,
  outcomes: ReadonlyMap<string, SearcherQuoteCaseOutcome>,
  clusterId: string,
): SearcherQuotePairOutcome {
  const selected = outcomes.get(lookupKey(pair.selectedCaseId, horizonKey))!;
  const controls = pair.controlCaseIds.map((caseId) => outcomes.get(lookupKey(caseId, horizonKey))!);
  const unresolved = [selected, ...controls].filter((candidate) => candidate.status === "unresolved");
  const common = {
    pairId: pair.pairId,
    choiceEventId: pair.choiceEventId,
    chronologySplit: pair.chronologySplit,
    causalCutoffBlock: pair.causalCutoffBlock,
    horizonKey,
    clusterId,
    selectedCaseId: pair.selectedCaseId,
    controlCaseIds: pair.controlCaseIds,
  } as const;
  if (unresolved.length > 0) return {
    ...common,
    status: "excluded",
    exclusionReasons: uniqueSorted(unresolved.map((candidate) => `${candidate.role}:${candidate.unresolvedReason!}`)),
    selectedGrossReturnBps: null,
    controlMeanGrossReturnBps: null,
    selectedMinusControlGrossReturnBps: null,
    selectedAfterGasReturnBps: null,
    controlMeanAfterGasReturnBps: null,
    selectedMinusControlAfterGasReturnBps: null,
  };
  const selectedGross = preciseBps(BigInt(selected.grossPnlWethRaw!), FIXED_AMOUNT_IN_RAW);
  const selectedAfterGas = preciseBps(BigInt(selected.afterGasPnlWethRaw!), FIXED_AMOUNT_IN_RAW);
  const controlGross = mean(controls.map((candidate) => preciseBps(
    BigInt(candidate.grossPnlWethRaw!),
    FIXED_AMOUNT_IN_RAW,
  )));
  const controlAfterGas = mean(controls.map((candidate) => preciseBps(
    BigInt(candidate.afterGasPnlWethRaw!),
    FIXED_AMOUNT_IN_RAW,
  )));
  return {
    ...common,
    status: "included",
    exclusionReasons: [],
    selectedGrossReturnBps: selectedGross,
    controlMeanGrossReturnBps: controlGross,
    selectedMinusControlGrossReturnBps: selectedGross - controlGross,
    selectedAfterGasReturnBps: selectedAfterGas,
    controlMeanAfterGasReturnBps: controlAfterGas,
    selectedMinusControlAfterGasReturnBps: selectedAfterGas - controlAfterGas,
  };
}

function evaluateTiming(
  pair: PairDefinition,
  outcomes: ReadonlyMap<string, SearcherQuoteCaseOutcome>,
  clusterId: string,
): SearcherQuoteTimingDiagnostic {
  const b100 = outcomes.get(lookupKey(pair.selectedCaseId, "b100"))!;
  const b150 = outcomes.get(lookupKey(pair.selectedCaseId, "b150"))!;
  const unresolved = [b100, b150].filter((candidate) => candidate.status === "unresolved");
  const common = {
    pairId: pair.pairId,
    selectedCaseId: pair.selectedCaseId,
    chronologySplit: pair.chronologySplit,
    clusterId,
  } as const;
  if (unresolved.length > 0) return {
    ...common,
    status: "excluded",
    exclusionReasons: uniqueSorted(unresolved.map((candidate) => `${candidate.horizonKey}:${candidate.unresolvedReason!}`)),
    b100AfterGasReturnBps: null,
    b150AfterGasReturnBps: null,
    b150MinusB100AfterGasReturnBps: null,
    b100AfterGasPnlWethRaw: null,
    b150AfterGasPnlWethRaw: null,
    b150MinusB100AfterGasPnlWethRaw: null,
  };
  const b100Pnl = BigInt(b100.afterGasPnlWethRaw!);
  const b150Pnl = BigInt(b150.afterGasPnlWethRaw!);
  const b100Return = preciseBps(b100Pnl, FIXED_AMOUNT_IN_RAW);
  const b150Return = preciseBps(b150Pnl, FIXED_AMOUNT_IN_RAW);
  return {
    ...common,
    status: "included",
    exclusionReasons: [],
    b100AfterGasReturnBps: b100Return,
    b150AfterGasReturnBps: b150Return,
    b150MinusB100AfterGasReturnBps: preciseBps(b150Pnl - b100Pnl, FIXED_AMOUNT_IN_RAW),
    b100AfterGasPnlWethRaw: b100Pnl.toString(),
    b150AfterGasPnlWethRaw: b150Pnl.toString(),
    b150MinusB100AfterGasPnlWethRaw: (b150Pnl - b100Pnl).toString(),
  };
}

function summarizePairs(rows: readonly SearcherQuotePairOutcome[], seed: string): SearcherQuoteReplaySummary {
  const included = rows.filter((candidate) => candidate.status === "included");
  const metric = (field: keyof SearcherQuotePairOutcome): ReturnMetricSummary => summarizeMetric(
    included.map((candidate) => ({ clusterId: candidate.clusterId, value: candidate[field] as number })),
    `${seed}:${String(field)}`,
  );
  return {
    sourcePairCount: rows.length,
    includedPairCount: included.length,
    excludedPairCount: rows.length - included.length,
    connectedClusterCount: new Set(included.map((candidate) => candidate.clusterId)).size,
    exclusionReasonCounts: exclusionCounts(rows.filter((candidate) => candidate.status === "excluded")
      .flatMap((candidate) => candidate.exclusionReasons)),
    selectedGrossReturn: metric("selectedGrossReturnBps"),
    controlGrossReturn: metric("controlMeanGrossReturnBps"),
    selectedMinusControlGrossReturn: metric("selectedMinusControlGrossReturnBps"),
    selectedAfterGasReturn: metric("selectedAfterGasReturnBps"),
    controlAfterGasReturn: metric("controlMeanAfterGasReturnBps"),
    selectedMinusControlAfterGasReturn: metric("selectedMinusControlAfterGasReturnBps"),
  };
}

function summarizeTiming(rows: readonly SearcherQuoteTimingDiagnostic[], seed: string): SearcherQuoteTimingSummary {
  const included = rows.filter((candidate) => candidate.status === "included");
  return {
    sourceSelectedCount: rows.length,
    includedSelectedCount: included.length,
    excludedSelectedCount: rows.length - included.length,
    connectedClusterCount: new Set(included.map((candidate) => candidate.clusterId)).size,
    exclusionReasonCounts: exclusionCounts(rows.filter((candidate) => candidate.status === "excluded")
      .flatMap((candidate) => candidate.exclusionReasons)),
    b150MinusB100AfterGasReturn: summarizeMetric(included.map((candidate) => ({
      clusterId: candidate.clusterId,
      value: candidate.b150MinusB100AfterGasReturnBps!,
    })), `${seed}:b150MinusB100AfterGasReturnBps`),
  };
}

function summarizeMetric(
  rows: readonly { readonly clusterId: string; readonly value: number }[],
  seed: string,
): ReturnMetricSummary {
  if (rows.length === 0) return {
    meanBps: null,
    medianBps: null,
    minimumBps: null,
    maximumBps: null,
    positiveCount: 0,
    negativeCount: 0,
    leaveBestOneOutMeanBps: null,
    leaveBestFiveOutMeanBps: null,
    bootstrap95: null,
  };
  const orderedValues = rows.map((candidate) => candidate.value).sort((left, right) => left - right);
  const byCluster = new Map<string, number[]>();
  for (const row of rows) {
    const values = byCluster.get(row.clusterId) ?? [];
    values.push(row.value);
    byCluster.set(row.clusterId, values);
  }
  const clusterIds = [...byCluster.keys()].sort();
  const random = seededRandom(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration += 1) {
    let total = 0;
    let count = 0;
    for (let draw = 0; draw < clusterIds.length; draw += 1) {
      const cluster = byCluster.get(clusterIds[Math.floor(random() * clusterIds.length)]!)!;
      for (const value of cluster) {
        total += value;
        count += 1;
      }
    }
    samples.push(total / count);
  }
  samples.sort((left, right) => left - right);
  return {
    meanBps: mean(orderedValues),
    medianBps: median(orderedValues),
    minimumBps: orderedValues[0]!,
    maximumBps: orderedValues.at(-1)!,
    positiveCount: orderedValues.filter((value) => value > 0).length,
    negativeCount: orderedValues.filter((value) => value < 0).length,
    leaveBestOneOutMeanBps: orderedValues.length > 1 ? mean(orderedValues.slice(0, -1)) : null,
    leaveBestFiveOutMeanBps: orderedValues.length > 5 ? mean(orderedValues.slice(0, -5)) : null,
    bootstrap95: {
      lowerBps: percentile(samples, 0.025),
      upperBps: percentile(samples, 0.975),
      iterations: BOOTSTRAP_ITERATIONS,
      resamplingUnit: "connected_token_cluster",
    },
  };
}

function buildPairDefinitions(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
): PairDefinition[] {
  const grouped = new Map<string, OracleCase[]>();
  for (const entry of entries) {
    const pairId = attributions[entry.caseId]!.pairId;
    grouped.set(pairId, [...(grouped.get(pairId) ?? []), entry]);
  }
  const choiceEvents = new Set<string>();
  return [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([pairId, group]) => {
    const selected = group.filter((candidate) => attributions[candidate.caseId]!.role === "selected");
    const controls = group.filter((candidate) => attributions[candidate.caseId]!.role === "skipped_control")
      .sort((left, right) => attributions[left.caseId]!.controlOrdinal! - attributions[right.caseId]!.controlOrdinal!);
    const first = attributions[group[0]!.caseId]!;
    if (selected.length !== 1 || controls.length === 0) {
      throw new Error(`Pair ${pairId} must have one selected case and at least one control`);
    }
    if (group.some((candidate) => {
      const row = attributions[candidate.caseId]!;
      return row.choiceEventId !== first.choiceEventId
        || row.chronologySplit !== first.chronologySplit
        || row.causalCutoffBlock !== first.causalCutoffBlock;
    })) throw new Error(`Pair ${pairId} has inconsistent attribution`);
    if (choiceEvents.has(first.choiceEventId)) throw new Error(`Duplicate choiceEventId across pairs: ${first.choiceEventId}`);
    choiceEvents.add(first.choiceEventId);
    const ordinals = controls.map((candidate) => attributions[candidate.caseId]!.controlOrdinal!);
    if (ordinals.some((ordinal, index) => ordinal !== index + 1)) {
      throw new Error(`Pair ${pairId} has duplicate or missing control ordinals`);
    }
    return {
      pairId,
      choiceEventId: first.choiceEventId,
      chronologySplit: first.chronologySplit,
      causalCutoffBlock: first.causalCutoffBlock,
      selectedCaseId: selected[0]!.caseId,
      controlCaseIds: controls.map((candidate) => candidate.caseId),
      tokenAddresses: [...new Set(group.map((candidate) => candidate.tokenAddress.toLowerCase()))]
        .sort().map((candidate) => getAddress(candidate)),
    };
  });
}

function connectedTokenClusters(pairs: readonly PairDefinition[]): ReadonlyMap<string, string> {
  const parent = new Map(pairs.map((candidate) => [candidate.pairId, candidate.pairId]));
  const find = (value: string): string => {
    const current = parent.get(value)!;
    if (current === value) return value;
    const root = find(current);
    parent.set(value, root);
    return root;
  };
  const union = (left: string, right: string): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if (leftRoot.localeCompare(rightRoot) < 0) parent.set(rightRoot, leftRoot);
    else parent.set(leftRoot, rightRoot);
  };
  const firstByToken = new Map<string, string>();
  for (const pair of pairs) {
    for (const token of pair.tokenAddresses) {
      const key = token.toLowerCase();
      const first = firstByToken.get(key);
      if (first === undefined) firstByToken.set(key, pair.pairId);
      else union(first, pair.pairId);
    }
  }
  const members = new Map<string, string[]>();
  for (const pair of pairs) {
    const root = find(pair.pairId);
    members.set(root, [...(members.get(root) ?? []), pair.pairId]);
  }
  const output = new Map<string, string>();
  for (const group of members.values()) {
    group.sort();
    const clusterId = `token-cluster-${sha256(Buffer.from(group.join("\n"))).slice(0, 16)}`;
    for (const pairId of group) output.set(pairId, clusterId);
  }
  return output;
}

function validateEntries(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
): void {
  const ids = new Set(entries.map((candidate) => candidate.caseId));
  if (Object.keys(attributions).length !== entries.length
    || Object.keys(attributions).some((caseId) => !ids.has(caseId))) {
    throw new Error("Entry manifest and attribution sidecar must have identical case identities");
  }
  for (const entry of entries) {
    if (!sameAddress(entry.quoteAddress, QUOTE_TOKENS.weth)) {
      throw new Error(`Entry ${entry.caseId} must use canonical WETH`);
    }
    if (BigInt(entry.amountInRaw) !== FIXED_AMOUNT_IN_RAW) {
      throw new Error(`Entry ${entry.caseId} amountInRaw must equal the frozen quote notional`);
    }
    const expectedBlock = attributions[entry.caseId]!.causalCutoffBlock + 1;
    if (entry.blockNumber !== expectedBlock) {
      throw new Error(`Entry ${entry.caseId} violates decision-block entry contract`);
    }
  }
}

function validateAndIndexExits(
  entries: readonly OracleCase[],
  exits: readonly OracleExitCase[],
): readonly { readonly key: HorizonKey; readonly delayBlocks: 100 | 150 }[] {
  const entriesById = new Map(entries.map((candidate) => [candidate.caseId, candidate]));
  const seen = new Set<string>();
  const horizonKeys = new Set<HorizonKey>();
  for (const exit of exits) {
    const entryCaseId = entryCaseIdFromExit(exit);
    const horizonKey = requiredHorizon(exit);
    const entry = entriesById.get(entryCaseId);
    if (entry === undefined) throw new Error(`Exit ${exit.caseId} has no matching entry identity`);
    if (exit.caseId !== `${entryCaseId}-exit-${horizonKey}`) throw new Error(`Exit caseId mismatch for ${exit.caseId}`);
    if (exit.entryBlockNumber !== entry.blockNumber) throw new Error(`${exit.caseId} entry block mismatch`);
    if (exit.exitBlockNumber !== entry.blockNumber + HORIZONS[horizonKey]) {
      throw new Error(`${exit.caseId} block does not match horizon ${horizonKey}`);
    }
    if (exit.ammVersion !== entry.ammVersion
      || !sameAddress(exit.poolAddress, entry.poolAddress)
      || !sameAddress(exit.tokenAddress, entry.tokenAddress)
      || !sameAddress(exit.quoteAddress, entry.quoteAddress)
      || exit.feeTier !== entry.feeTier) {
      throw new Error(`Exit market identity mismatch for ${exit.caseId}`);
    }
    const key = lookupKey(entryCaseId, horizonKey);
    if (seen.has(key)) throw new Error(`Duplicate exit identity for ${entryCaseId}:${horizonKey}`);
    seen.add(key);
    horizonKeys.add(horizonKey);
  }
  if (horizonKeys.size === 0) throw new Error("Exit manifest contains no b100 or b150 horizon");
  return (["b100", "b150"] as const)
    .filter((key) => horizonKeys.has(key))
    .map((key) => ({ key, delayBlocks: HORIZONS[key] }));
}

function parseAttribution(value: unknown): ParsedAttributionSidecar {
  const root = record(value, "attribution sidecar");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) throw new Error("Attribution sidecar schema mismatch");
  record(root.source, "attribution.source");
  const rawCases = record(root.cases, "attribution.cases");
  const cases: Record<string, ParsedAttribution> = {};
  for (const [caseId, value] of Object.entries(rawCases)) {
    const row = record(value, `attribution.cases.${caseId}`);
    const causal = record(row.causalFeatures, `${caseId}.causalFeatures`);
    const role = parseRole(row.role, `${caseId}.role`);
    const controlOrdinal = row.controlOrdinal === null
      ? null
      : safeInteger(row.controlOrdinal, `${caseId}.controlOrdinal`, 1);
    if ((role === "selected") !== (controlOrdinal === null)) throw new Error(`Control ordinal mismatch for ${caseId}`);
    cases[caseId] = {
      pairId: nonemptyString(row.pairId, `${caseId}.pairId`),
      choiceEventId: nonemptyString(row.choiceEventId, `${caseId}.choiceEventId`),
      role,
      controlOrdinal,
      chronologySplit: parseSplit(row.chronologySplit, `${caseId}.chronologySplit`),
      causalCutoffBlock: safeInteger(causal.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`, 1),
    };
  }
  if (Object.keys(cases).length === 0) throw new Error("Attribution sidecar has no cases");
  return {
    generatedAt: safeInteger(root.generatedAt, "attribution.generatedAt", 1),
    cases,
  };
}

function parseEntryReport(
  value: unknown,
  cases: readonly OracleCase[],
  manifestDigest: string,
): ReadonlyMap<string, OracleCaseResult> {
  const root = record(value, "entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== manifestDigest) {
    throw new Error("Entry report source digest or schema mismatch");
  }
  if (!Array.isArray(root.results)) throw new Error("Entry report results must be an array");
  const expected = new Map(cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleCaseResult>();
  for (const [index, value] of root.results.entries()) {
    const row = record(value, `entryReport.results[${index}]`) as unknown as OracleCaseResult;
    const caseId = row.input?.caseId;
    const input = caseId === undefined ? undefined : expected.get(caseId);
    if (input === undefined || JSON.stringify(row.input) !== JSON.stringify(input)) {
      throw new Error(`Entry report case identity mismatch at result ${index}`);
    }
    if (!ORACLE_STATUSES.includes(row.status) || results.has(caseId)) {
      throw new Error(`Invalid or duplicate entry result ${caseId}`);
    }
    validateTransactions(row.transactions, `${caseId}.transactions`);
    results.set(caseId, row);
  }
  return results;
}

function parseExitReport(
  value: unknown,
  cases: readonly OracleExitCase[],
  manifestDigest: string,
): ReadonlyMap<string, OracleExitResult> {
  const root = record(value, "exit report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== manifestDigest) {
    throw new Error("Exit report source digest or schema mismatch");
  }
  if (!Array.isArray(root.results)) throw new Error("Exit report results must be an array");
  const expected = new Map(cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleExitResult>();
  for (const [index, value] of root.results.entries()) {
    const row = record(value, `exitReport.results[${index}]`) as unknown as OracleExitResult;
    const caseId = row.input?.caseId;
    const input = caseId === undefined ? undefined : expected.get(caseId);
    if (input === undefined || JSON.stringify(row.input) !== JSON.stringify(input)) {
      throw new Error(`Exit report case identity mismatch at result ${index}`);
    }
    if (!ORACLE_EXIT_STATUSES.includes(row.status) || results.has(caseId)) {
      throw new Error(`Invalid or duplicate exit result ${caseId}`);
    }
    validateTransactions(row.transactions, `${caseId}.transactions`);
    results.set(caseId, row);
  }
  return results;
}

function parseBlockFeeIndex(value: unknown): BlockFeeIndex {
  const root = record(value, "block fee index");
  if (root.schemaVersion !== 1 || !Number.isSafeInteger(root.generatedAt) || !Array.isArray(root.blocks)) {
    throw new Error("Block fee index schema mismatch");
  }
  return {
    schemaVersion: 1,
    generatedAt: root.generatedAt as number,
    methodology: nonemptyString(root.methodology, "blockFees.methodology"),
    blocks: root.blocks.map((value, index) => {
      const row = record(value, `blockFees.blocks[${index}]`);
      return {
        blockNumber: safeInteger(row.blockNumber, `blockFees.blocks[${index}].blockNumber`, 1),
        baseFeePerGasWei: nonNegativeRaw(row.baseFeePerGasWei, `blockFees.blocks[${index}].baseFeePerGasWei`).toString(),
      };
    }),
  };
}

function indexFees(index: BlockFeeIndex): ReadonlyMap<number, bigint> {
  const fees = new Map<number, bigint>();
  for (const row of index.blocks) {
    if (fees.has(row.blockNumber)) throw new Error(`Duplicate block fee ${row.blockNumber}`);
    fees.set(row.blockNumber, BigInt(row.baseFeePerGasWei));
  }
  return fees;
}

function measuredSuccessfulGas(
  transactions: readonly OracleTransactionResult[],
  requiredStages: ReadonlySet<string>,
  label: string,
): bigint | null {
  let total = 0n;
  const observed = new Set<string>();
  for (const transaction of transactions) {
    if (!requiredStages.has(transaction.stage)) continue;
    observed.add(transaction.stage);
    if (!transaction.submitted || !transaction.succeeded || transaction.gasUsed === null) return null;
    total += BigInt(transaction.gasUsed);
  }
  if ([...requiredStages].some((stage) => !observed.has(stage))) {
    throw new Error(`${label} lacks a required transaction stage`);
  }
  return total;
}

function measuredFailureEntryGas(result: OracleCaseResult): bigint | null {
  const required = result.status === "invalid_deployment"
    ? []
    : result.status === "quote_approval_failed"
      ? ["approve_quote"]
      : ["approve_quote", "buy"];
  return measuredAttemptedGas(result.transactions, ENTRY_GAS_STAGES, required);
}

function measuredFailureExitGas(result: OracleExitResult): bigint | null {
  const required = result.status === "invalid_deployment"
    ? []
    : result.status === "token_approval_failed"
      ? ["approve_token"]
      : ["approve_token", "sell"];
  return measuredAttemptedGas(result.transactions, EXIT_GAS_STAGES, required);
}

function measuredAttemptedGas(
  transactions: readonly OracleTransactionResult[],
  countedStages: ReadonlySet<string>,
  requiredStages: readonly string[],
): bigint | null {
  let total = 0n;
  const measured = new Set<string>();
  for (const transaction of transactions) {
    if (!countedStages.has(transaction.stage) || !transaction.submitted) continue;
    if (transaction.gasUsed === null) return null;
    measured.add(transaction.stage);
    total += BigInt(transaction.gasUsed);
  }
  return requiredStages.some((stage) => !measured.has(stage)) ? null : total;
}

function validateTransactions(value: unknown, field: string): asserts value is readonly OracleTransactionResult[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const stages = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const row = record(candidate, `${field}[${index}]`);
    const stage = String(row.stage);
    if (!["fund_quote", "approve_quote", "buy", "approve_token", "sell"].includes(stage)
      || typeof row.submitted !== "boolean" || typeof row.succeeded !== "boolean"
      || (row.gasUsed !== null && (typeof row.gasUsed !== "string" || !/^[1-9]\d*$/u.test(row.gasUsed)))) {
      throw new Error(`${field}[${index}] has malformed gas math`);
    }
    if (row.submitted === false && (row.succeeded !== false || row.gasUsed !== null)) {
      throw new Error(`${field}[${index}] has malformed submission/gas state`);
    }
    if (stages.has(stage)) throw new Error(`${field} contains duplicate stage ${stage}`);
    stages.add(stage);
  }
}

function gasCost(gasUsed: bigint, baseFeePerGasWei: bigint): bigint {
  return gasUsed * baseFeePerGasWei * BigInt(GAS_MULTIPLIER_BPS) / 10_000n;
}

function requiredHorizon(exit: OracleExitCase): HorizonKey {
  if (exit.horizonKey !== "b100" && exit.horizonKey !== "b150") {
    throw new Error(`Exit ${exit.caseId} must use b100 or b150 horizon`);
  }
  return exit.horizonKey;
}

function entryCaseIdFromExit(exit: OracleExitCase): string {
  const horizon = requiredHorizon(exit);
  const suffix = `-exit-${horizon}`;
  if (!exit.caseId.endsWith(suffix) || exit.caseId.length === suffix.length) {
    throw new Error(`Exit caseId ${exit.caseId} is malformed`);
  }
  return exit.caseId.slice(0, -suffix.length);
}

function lookupKey(caseId: string, horizon: HorizonKey): string {
  return `${caseId}\u0000${horizon}`;
}

function assertNoActorOrOutcomeLeakage(value: unknown, field: string): void {
  walkKeys(value, field, (key) => {
    const normalized = key.replace(/[^a-z0-9]/giu, "").toLowerCase();
    return normalized === "actor" || normalized.startsWith("actoraddress")
      || normalized.startsWith("actortransaction") || normalized.includes("outcome")
      || normalized.includes("pnl") || normalized.includes("profit")
      || normalized.includes("proceeds") || normalized.includes("recovered")
      || normalized.includes("return")
      || normalized.includes("futureprice");
  }, "actor/outcome leakage");
}

function walkKeys(
  value: unknown,
  field: string,
  forbidden: (key: string) => boolean,
  label: string,
): void {
  if (Array.isArray(value)) {
    value.forEach((candidate, index) => walkKeys(candidate, `${field}[${index}]`, forbidden, label));
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, candidate] of Object.entries(value)) {
    if (forbidden(key)) throw new Error(`${field}.${key} contains forbidden ${label}`);
    walkKeys(candidate, `${field}.${key}`, forbidden, label);
  }
}

function assertSourcesUnchanged(
  paths: readonly string[],
  identities: ReadonlyMap<string, string>,
  digests: ReadonlyMap<string, string>,
): void {
  for (const path of paths) {
    if (statIdentity(path) !== identities.get(path) || sha256(readFileSync(path)) !== digests.get(path)) {
      throw new Error(`Source artifact changed during quote replay evaluation: ${path}`);
    }
  }
}

function rejectAliases(paths: readonly string[], message: string): void {
  for (let index = 0; index < paths.length; index += 1) {
    for (let other = index + 1; other < paths.length; other += 1) {
      if (pathsReferToSameFile(paths[index]!, paths[other]!)) throw new Error(message);
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino)
    || realpathSync(left) === realpathSync(right);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function exclusionCounts(reasons: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const reason of reasons) counts[reason] = (counts[reason] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function signedBps(numerator: bigint, denominator: bigint): number {
  const result = numerator * 10_000n / denominator;
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Return exceeds JavaScript safe integer range");
  }
  return Number(result);
}

function preciseBps(numerator: bigint, denominator: bigint): number {
  const scaled = numerator * 100_000_000n / denominator;
  if (scaled < BigInt(Number.MIN_SAFE_INTEGER) || scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Precise return exceeds JavaScript safe integer range");
  }
  return Number(scaled) / 10_000;
}

function seededRandom(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function percentile(sorted: readonly number[], probability: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(probability * sorted.length) - 1));
  return sorted[index]!;
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function parseRole(value: unknown, field: string): SearcherRole {
  if (value !== "selected" && value !== "skipped_control") throw new Error(`${field} is invalid`);
  return value;
}

function parseSplit(value: unknown, field: string): ChronologySplit {
  if (value !== "development" && value !== "evaluation") throw new Error(`${field} is invalid`);
  return value;
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function positiveRaw(value: unknown, field: string): bigint {
  const parsed = nonNegativeRaw(value, field);
  if (parsed <= 0n) throw new Error(`${field} must be positive`);
  return parsed;
}

function isPositiveRaw(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/u.test(value) && BigInt(value) > 0n;
}

function nonNegativeRaw(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new Error(`${field} must be a nonnegative integer string`);
  }
  return BigInt(value);
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${field} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function parseJson(bytes: Buffer, field: string): unknown {
  try { return JSON.parse(bytes.toString("utf8")) as unknown; }
  catch (error) { throw new Error(`Unable to parse ${field}: ${String(error)}`); }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 7) {
    throw new Error("Usage: evaluate-searcher-quote-replay <entry-manifest> <entry-report> <exit-manifest> <exit-report> <attribution-sidecar> <block-fees.json> <output.json>");
  }
  const evaluation = evaluateSearcherQuoteReplay({
    entryManifestPath: args[0]!,
    entryReportPath: args[1]!,
    exitManifestPath: args[2]!,
    exitReportPath: args[3]!,
    attributionSidecarPath: args[4]!,
    blockFeeIndexPath: args[5]!,
    outputPath: args[6]!,
  });
  console.log(JSON.stringify({
    outputPath: resolve(args[6]!),
    caseOutcomes: evaluation.caseOutcomes.length,
    pairOutcomes: evaluation.pairOutcomes.length,
    summaries: Object.keys(evaluation.summaries).length,
    timingDiagnostics: evaluation.timingDiagnostics.length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
