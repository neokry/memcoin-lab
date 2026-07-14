import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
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
import { wethWeiToUsdE8 } from "../pricing/chainlink.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const DEFAULT_MAXIMUM_PRICE_AGE_SECONDS = 21_600;
const DEFAULT_GAS_MULTIPLIER_BPS = 20_000;
const DEFAULT_BOOTSTRAP_ITERATIONS = 10_000;
const DEFAULT_BOOTSTRAP_SEED = "searcher-oracle-replay-cluster-bootstrap-v1";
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

type SearcherRole = "selected" | "skipped_control";
type ChronologySplit = "development" | "evaluation";
type OutcomeStatus = "resolved" | "unresolved";
type EntryMarketFailureAccounting = "unresolved" | "total_loss";

interface ParsedAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: SearcherRole;
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly causalCutoffBlock: number;
  readonly pricingProvenance: {
    readonly notionalUsdE8: string;
    readonly causalSizingBlockNumber: number;
    readonly chainlinkFeedAddress: Address;
    readonly chainlinkRoundId: string;
    readonly chainlinkAnswerE8: string;
    readonly chainlinkBlockNumber: number;
    readonly chainlinkUpdatedAt: number;
    readonly chainlinkAgeSeconds: number;
    readonly conservativeEntryTimestampMs: number;
  };
}

interface ParsedAttributionSidecar {
  readonly generatedAt: number;
  readonly frozenEntryPricingDatabasePath: string;
  readonly frozenEntryPricingDatabaseSha256: string;
  readonly cases: Readonly<Record<string, ParsedAttribution>>;
}

interface ParsedEntryReport {
  readonly results: ReadonlyMap<string, OracleCaseResult>;
}

interface ParsedExitReport {
  readonly results: ReadonlyMap<string, OracleExitResult>;
}

interface PriceEvidence {
  readonly roundId: string;
  readonly answerE8: string;
  readonly updatedAt: number;
  readonly blockNumber: number;
  readonly ageSeconds: number;
}

export interface SearcherOracleCaseOutcome {
  readonly caseId: string;
  readonly exitCaseId: string | null;
  readonly pairId: string;
  readonly role: SearcherRole;
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly horizonKey: string;
  readonly status: OutcomeStatus;
  readonly unresolvedReason: string | null;
  readonly entryExecutionStatus: string | null;
  readonly exitExecutionStatus: string | null;
  readonly requestedUsdE8: string;
  readonly entryCostUsdE8: string | null;
  readonly unspentUsdE8: string | null;
  readonly exitProceedsUsdE8: string | null;
  readonly grossPnlUsdE8: string | null;
  readonly grossReturnBps: number | null;
  readonly entryGasUsed: string | null;
  readonly exitGasUsed: string | null;
  readonly entryGasCostUsdE8: string | null;
  readonly exitGasCostUsdE8: string | null;
  readonly totalGasCostUsdE8: string | null;
  readonly afterGasPnlUsdE8: string | null;
  readonly afterGasReturnBps: number | null;
  readonly entryPrice: PriceEvidence;
  readonly exitPrice: PriceEvidence | null;
}

export interface SearcherOraclePairOutcome {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly chronologySplit: ChronologySplit;
  readonly horizonKey: string;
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
  readonly iterations: number;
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

export interface SearcherOracleReplaySummary {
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

export interface SearcherOracleReplayEvaluation {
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
    readonly frozenEntryPricingDatabasePath: string;
    readonly frozenEntryPricingDatabaseSha256: string;
    readonly evaluationPricingDatabasePath: string;
    readonly evaluationPricingDatabaseSha256: string;
    readonly blockFeeIndexPath: string;
    readonly blockFeeIndexSha256: string;
  };
  readonly configuration: {
    readonly fixedNotionalUsdE8: string;
    readonly entryBlockOffset: number;
    readonly maximumExitPriceAgeSeconds: number;
    readonly gasMultiplierBps: number;
    readonly bootstrapIterations: number;
    readonly bootstrapSeed: string;
    readonly entryMarketFailureAccounting: EntryMarketFailureAccounting;
  };
  readonly methodology: {
    readonly temporalContract: string;
    readonly returnAccounting: string;
    readonly failurePolicy: string;
    readonly gasAccounting: string;
    readonly pairing: string;
    readonly uncertainty: string;
    readonly interpretation: string;
  };
  readonly horizons: readonly { readonly key: string; readonly delayBlocks: number }[];
  readonly caseOutcomes: readonly SearcherOracleCaseOutcome[];
  readonly pairOutcomes: readonly SearcherOraclePairOutcome[];
  readonly summaries: Readonly<Record<string, SearcherOracleReplaySummary>>;
}

export interface EvaluateSearcherOracleReplayInput {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly attributionSidecarPath: string;
  readonly pricingDatabasePath: string;
  readonly blockFeeIndexPath: string;
  readonly outputPath?: string;
  readonly entryBlockOffset?: number;
  readonly maximumExitPriceAgeSeconds?: number;
  readonly gasMultiplierBps?: number;
  readonly bootstrapIterations?: number;
  readonly bootstrapSeed?: string;
  readonly entryMarketFailureAccounting?: EntryMarketFailureAccounting;
  readonly generatedAt?: number;
}

interface EvaluationContext {
  readonly entryResults: ReadonlyMap<string, OracleCaseResult>;
  readonly exitByEntryAndHorizon: ReadonlyMap<string, OracleExitCase>;
  readonly exitResults: ReadonlyMap<string, OracleExitResult>;
  readonly prices: DatabaseSync;
  readonly fees: ReadonlyMap<number, bigint>;
  readonly maximumExitPriceAgeSeconds: number;
  readonly gasMultiplierBps: number;
  readonly entryMarketFailureAccounting: EntryMarketFailureAccounting;
}

/** Joins frozen exact-replay artifacts without RPC, signing, or transaction construction. */
export function evaluateSearcherOracleReplay(
  input: EvaluateSearcherOracleReplayInput,
): SearcherOracleReplayEvaluation {
  const paths = {
    entryManifestPath: resolve(input.entryManifestPath),
    entryReportPath: resolve(input.entryReportPath),
    exitManifestPath: resolve(input.exitManifestPath),
    exitReportPath: resolve(input.exitReportPath),
    attributionSidecarPath: resolve(input.attributionSidecarPath),
    pricingDatabasePath: resolve(input.pricingDatabasePath),
    blockFeeIndexPath: resolve(input.blockFeeIndexPath),
  };
  const sourcePaths = Object.values(paths);
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  if (outputPath !== undefined && sourcePaths.some((path) => pathsReferToSameFile(path, outputPath))) {
    throw new Error("Searcher replay evaluation output may not overwrite a source artifact");
  }
  const entryBlockOffset = nonNegativeInteger(
    input.entryBlockOffset ?? 0,
    "entryBlockOffset",
  );
  const maximumExitPriceAgeSeconds = nonNegativeInteger(
    input.maximumExitPriceAgeSeconds ?? DEFAULT_MAXIMUM_PRICE_AGE_SECONDS,
    "maximumExitPriceAgeSeconds",
  );
  const gasMultiplierBps = safeInteger(
    input.gasMultiplierBps ?? DEFAULT_GAS_MULTIPLIER_BPS,
    "gasMultiplierBps",
    10_000,
  );
  const bootstrapIterations = safeInteger(
    input.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS,
    "bootstrapIterations",
    1,
  );
  const bootstrapSeed = nonemptyString(input.bootstrapSeed ?? DEFAULT_BOOTSTRAP_SEED, "bootstrapSeed");
  const entryMarketFailureAccounting = parseEntryMarketFailureAccounting(
    input.entryMarketFailureAccounting ?? "unresolved",
    "entryMarketFailureAccounting",
  );
  const generatedAt = safeInteger(input.generatedAt ?? Date.now(), "generatedAt", 1);

  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const sourceBytes = new Map(sourcePaths.map((path) => [path, readFileSync(path)]));
  const sourceSha = new Map([...sourceBytes].map(([path, bytes]) => [path, sha256(bytes)]));
  const entryManifest = parseOracleManifest(parseJson(sourceBytes.get(paths.entryManifestPath)!, "entry manifest"));
  const exitManifest = parseOracleExitManifest(parseJson(sourceBytes.get(paths.exitManifestPath)!, "exit manifest"));
  const attribution = parseAttribution(parseJson(sourceBytes.get(paths.attributionSidecarPath)!, "attribution sidecar"));
  const entryDigest = manifestCasesSha256(entryManifest.cases);
  const exitDigest = manifestCasesSha256(exitManifest.cases);
  const entryReport = parseEntryReport(
    parseJson(sourceBytes.get(paths.entryReportPath)!, "entry report"),
    entryManifest,
    entryDigest,
  );
  const exitReport = parseExitReport(
    parseJson(sourceBytes.get(paths.exitReportPath)!, "exit report"),
    exitManifest,
    exitDigest,
  );
  const feeIndex = parseBlockFeeIndex(parseJson(sourceBytes.get(paths.blockFeeIndexPath)!, "block fee index"));

  validateTopLevelIdentity(entryManifest.generatedAt, exitManifest.generatedAt, attribution.generatedAt);
  validateAttributionCases(entryManifest.cases, attribution.cases, entryBlockOffset);
  const evaluationPricingDatabaseSha256 = sourceSha.get(paths.pricingDatabasePath)!;
  const fixedNotionalUsdE8 = validateEntryPricing(entryManifest.cases, attribution.cases);
  const horizons = indexAndValidateExits(
    entryManifest.cases,
    attribution.cases,
    exitManifest.cases,
    entryBlockOffset,
  );
  const exitByEntryAndHorizon = new Map(exitManifest.cases.map((candidate) => [
    exitLookupKey(entryCaseIdFromExit(candidate), requiredHorizon(candidate)),
    candidate,
  ]));
  const fees = indexFees(feeIndex);
  const requiredBlocks = new Set([
    ...entryManifest.cases.map((candidate) => candidate.blockNumber),
    ...exitManifest.cases.map((candidate) => candidate.exitBlockNumber),
  ]);
  for (const block of requiredBlocks) {
    if (!fees.has(block)) throw new Error(`Block fee index is missing required block ${block}`);
  }

  const prices = new DatabaseSync(paths.pricingDatabasePath, { readOnly: true });
  let caseOutcomes: SearcherOracleCaseOutcome[];
  try {
    prices.exec("PRAGMA query_only = ON");
    requirePricingSchema(prices);
    validateFrozenEntryRounds(prices, entryManifest.cases);
    const context: EvaluationContext = {
      entryResults: entryReport.results,
      exitByEntryAndHorizon,
      exitResults: exitReport.results,
      prices,
      fees,
      maximumExitPriceAgeSeconds,
      gasMultiplierBps,
      entryMarketFailureAccounting,
    };
    caseOutcomes = entryManifest.cases.flatMap((entry) => horizons.map((horizon) => evaluateCase(
      entry,
      attribution.cases[entry.caseId]!,
      horizon.key,
      context,
    )));
  } finally {
    prices.close();
  }

  const pairDefinitions = buildPairDefinitions(entryManifest.cases, attribution.cases);
  const clusterByPair = connectedTokenClusters(pairDefinitions);
  const outcomesByCaseHorizon = new Map(caseOutcomes.map((candidate) => [
    exitLookupKey(candidate.caseId, candidate.horizonKey),
    candidate,
  ]));
  const pairOutcomes = pairDefinitions.flatMap((pair) => horizons.map((horizon) => evaluatePair(
    pair,
    horizon.key,
    outcomesByCaseHorizon,
    clusterByPair.get(pair.pairId)!,
  )));
  const summaries: Record<string, SearcherOracleReplaySummary> = {};
  for (const horizon of horizons) {
    for (const split of ["all", "development", "evaluation"] as const) {
      const rows = pairOutcomes.filter((candidate) => candidate.horizonKey === horizon.key
        && (split === "all" || candidate.chronologySplit === split));
      summaries[`${split}:${horizon.key}`] = summarizePairs(
        rows,
        bootstrapIterations,
        `${bootstrapSeed}:${split}:${horizon.key}`,
      );
    }
  }

  for (const path of sourcePaths) {
    if (statIdentity(path) !== identitiesBefore.get(path)) {
      throw new Error(`Source artifact changed during searcher replay evaluation: ${path}`);
    }
  }
  const evaluation: SearcherOracleReplayEvaluation = {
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
      frozenEntryPricingDatabasePath: attribution.frozenEntryPricingDatabasePath,
      frozenEntryPricingDatabaseSha256: attribution.frozenEntryPricingDatabaseSha256,
      evaluationPricingDatabasePath: paths.pricingDatabasePath,
      evaluationPricingDatabaseSha256,
      blockFeeIndexPath: paths.blockFeeIndexPath,
      blockFeeIndexSha256: sourceSha.get(paths.blockFeeIndexPath)!,
    },
    configuration: {
      fixedNotionalUsdE8,
      entryBlockOffset,
      maximumExitPriceAgeSeconds,
      gasMultiplierBps,
      bootstrapIterations,
      bootstrapSeed,
      entryMarketFailureAccounting,
    },
    methodology: {
      temporalContract: `entry fork is causal cutoff plus the frozen ${entryBlockOffset}-block entry offset; exit fork is original decision block causal cutoff plus 1 plus the frozen horizon delay, independent of entry offset`,
      returnAccounting: "fixed requested USD notional; unspent entry notional remains cash; exact recovered WETH is valued with historical Chainlink prices",
      failurePolicy: entryMarketFailureAccounting === "total_loss"
        ? "preregistered market entry failures receive a full-notional loss plus available measured entry gas without requiring an exit; market exit failures receive zero exit proceeds; infrastructure, measurement, missing-result, and pricing failures remain unresolved and exclude the whole matched pair at that horizon"
        : "market exit failures receive zero exit proceeds; all entry failures plus infrastructure, measurement, missing-result, and pricing failures remain unresolved and exclude the whole matched pair at that horizon",
      gasAccounting: "approve_quote plus buy at entry and approve_token plus attempted sell at exit, using exact gas units and historical base fee multiplied by the configured basis points",
      pairing: "selected absolute return minus the arithmetic mean of all controls in the same frozen matched pair",
      uncertainty: "deterministic percentile bootstrap of means over connected token clusters; pairs linked directly or transitively by either token are resampled together",
      interpretation: "descriptive exact matched-replay estimates only; no deployment conclusion is encoded",
    },
    horizons,
    caseOutcomes,
    pairOutcomes,
    summaries,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, evaluation);
  return evaluation;
}

interface PairDefinition {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly chronologySplit: ChronologySplit;
  readonly selectedCaseId: string;
  readonly controlCaseIds: readonly string[];
  readonly tokenAddresses: readonly Address[];
}

function evaluateCase(
  entry: OracleCase,
  attribution: ParsedAttribution,
  horizonKey: string,
  context: EvaluationContext,
): SearcherOracleCaseOutcome {
  const selection = entry.selection!;
  const requested = positiveRaw(selection.notionalUsdE8, `${entry.caseId}.selection.notionalUsdE8`);
  const entryPrice = frozenEntryPrice(entry);
  const common = {
    caseId: entry.caseId,
    pairId: attribution.pairId,
    role: attribution.role,
    controlOrdinal: attribution.controlOrdinal,
    chronologySplit: attribution.chronologySplit,
    horizonKey,
    requestedUsdE8: requested.toString(),
    entryPrice,
  } as const;
  const unresolved = (
    reason: string,
    entryStatus: string | null,
    exitStatus: string | null,
    exitCase: OracleExitCase | undefined,
    exitPrice: PriceEvidence | null = null,
  ): SearcherOracleCaseOutcome => ({
    ...common,
    exitCaseId: exitCase?.caseId ?? null,
    status: "unresolved",
    unresolvedReason: reason,
    entryExecutionStatus: entryStatus,
    exitExecutionStatus: exitStatus,
    entryCostUsdE8: null,
    unspentUsdE8: null,
    exitProceedsUsdE8: null,
    grossPnlUsdE8: null,
    grossReturnBps: null,
    entryGasUsed: null,
    exitGasUsed: null,
    entryGasCostUsdE8: null,
    exitGasCostUsdE8: null,
    totalGasCostUsdE8: null,
    afterGasPnlUsdE8: null,
    afterGasReturnBps: null,
    exitPrice,
  });

  const entryResult = context.entryResults.get(entry.caseId);
  const exitCase = context.exitByEntryAndHorizon.get(exitLookupKey(entry.caseId, horizonKey));
  if (entryResult === undefined) return unresolved("entry_result_missing", null, null, exitCase);
  if (entryResult.status !== "complete") {
    if (context.entryMarketFailureAccounting === "total_loss"
      && MARKET_ENTRY_FAILURES.has(entryResult.status)) {
      const entryGas = availableMeasuredGas(entryResult.transactions, ENTRY_GAS_STAGES);
      const entryFee = context.fees.get(entry.blockNumber)!;
      const entryGasCost = wethWeiToUsdE8(
        entryGas * adjustedGasPrice(entryFee, context.gasMultiplierBps),
        BigInt(entryPrice.answerE8),
      );
      const grossPnl = -requested;
      const afterGasPnl = grossPnl - entryGasCost;
      return {
        ...common,
        exitCaseId: null,
        status: "resolved",
        unresolvedReason: null,
        entryExecutionStatus: entryResult.status,
        exitExecutionStatus: "not_required_entry_market_failure",
        entryCostUsdE8: requested.toString(),
        unspentUsdE8: "0",
        exitProceedsUsdE8: "0",
        grossPnlUsdE8: grossPnl.toString(),
        grossReturnBps: -10_000,
        entryGasUsed: entryGas.toString(),
        exitGasUsed: "0",
        entryGasCostUsdE8: entryGasCost.toString(),
        exitGasCostUsdE8: "0",
        totalGasCostUsdE8: entryGasCost.toString(),
        afterGasPnlUsdE8: afterGasPnl.toString(),
        afterGasReturnBps: signedBps(afterGasPnl, requested),
        exitPrice: null,
      };
    }
    const kind = entryResult.status === "setup_failed" ? "infrastructure" : "measurement";
    return unresolved(`entry_${kind}:${entryResult.status}`, entryResult.status, null, exitCase);
  }
  if (entryResult.quoteSpentRaw === null || entryResult.tokenReceivedRaw === null) {
    return unresolved("entry_measurement:missing_exact_fill", entryResult.status, null, exitCase);
  }
  positiveRaw(entryResult.tokenReceivedRaw, `${entry.caseId}.tokenReceivedRaw`);
  const quoteSpent = positiveRaw(entryResult.quoteSpentRaw, `${entry.caseId}.quoteSpentRaw`);
  const entryCost = wethWeiToUsdE8(quoteSpent, BigInt(entryPrice.answerE8));
  if (entryCost > requested) throw new Error(`${entry.caseId} spent more than its fixed USD notional`);
  const unspent = requested - entryCost;
  const entryGas = measuredGas(entryResult.transactions, ENTRY_GAS_STAGES, `${entry.caseId}:entry`, true);
  if (entryGas === null) return unresolved("entry_measurement:gas_missing", entryResult.status, null, exitCase);
  const entryFee = context.fees.get(entry.blockNumber)!;
  const entryGasCost = wethWeiToUsdE8(
    entryGas * adjustedGasPrice(entryFee, context.gasMultiplierBps),
    BigInt(entryPrice.answerE8),
  );
  if (exitCase === undefined) {
    return unresolved("exit_manifest_case_missing", entryResult.status, null, undefined);
  }
  if (exitCase.tokenAmountRaw !== entryResult.tokenReceivedRaw) {
    throw new Error(`Exit token amount does not match exact entry fill for ${exitCase.caseId}`);
  }
  const exitResult = context.exitResults.get(exitCase.caseId);
  if (exitResult === undefined) return unresolved("exit_result_missing", entryResult.status, null, exitCase);
  const exitPriceLookup = lookupExitPrice(
    context.prices,
    getAddress(selection.chainlinkFeedAddress!),
    exitCase,
    context.maximumExitPriceAgeSeconds,
  );
  if (exitPriceLookup.status !== "valid") {
    return unresolved(`pricing_${exitPriceLookup.status}`, entryResult.status, exitResult.status, exitCase, exitPriceLookup.price);
  }
  const exitPrice = exitPriceLookup.price!;
  const requireSuccessfulStages = exitResult.status === "complete";
  const exitGas = measuredGas(exitResult.transactions, EXIT_GAS_STAGES, `${exitCase.caseId}:exit`, requireSuccessfulStages);
  if (exitGas === null) {
    return unresolved("exit_measurement:gas_missing", entryResult.status, exitResult.status, exitCase, exitPrice);
  }
  if (!hasRequiredFailureGasStages(exitResult)) {
    return unresolved("exit_measurement:gas_stage_missing", entryResult.status, exitResult.status, exitCase, exitPrice);
  }
  const exitFee = context.fees.get(exitCase.exitBlockNumber)!;
  const exitGasCost = wethWeiToUsdE8(
    exitGas * adjustedGasPrice(exitFee, context.gasMultiplierBps),
    BigInt(exitPrice.answerE8),
  );
  let proceeds: bigint;
  if (MARKET_EXIT_FAILURES.has(exitResult.status)) {
    proceeds = 0n;
  } else if (INFRASTRUCTURE_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_infrastructure:${exitResult.status}`, entryResult.status, exitResult.status, exitCase, exitPrice);
  } else if (MEASUREMENT_EXIT_FAILURES.has(exitResult.status)) {
    return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status, exitCase, exitPrice);
  } else if (exitResult.status !== "complete" || exitResult.wethRecoveredRaw === null) {
    return unresolved(`exit_measurement:${exitResult.status}`, entryResult.status, exitResult.status, exitCase, exitPrice);
  } else {
    proceeds = wethWeiToUsdE8(
      positiveRaw(exitResult.wethRecoveredRaw, `${exitCase.caseId}.wethRecoveredRaw`),
      BigInt(exitPrice.answerE8),
    );
  }
  const grossPnl = unspent + proceeds - requested;
  const totalGas = entryGasCost + exitGasCost;
  const afterGasPnl = grossPnl - totalGas;
  return {
    ...common,
    exitCaseId: exitCase.caseId,
    status: "resolved",
    unresolvedReason: null,
    entryExecutionStatus: entryResult.status,
    exitExecutionStatus: exitResult.status,
    entryCostUsdE8: entryCost.toString(),
    unspentUsdE8: unspent.toString(),
    exitProceedsUsdE8: proceeds.toString(),
    grossPnlUsdE8: grossPnl.toString(),
    grossReturnBps: signedBps(grossPnl, requested),
    entryGasUsed: entryGas.toString(),
    exitGasUsed: exitGas.toString(),
    entryGasCostUsdE8: entryGasCost.toString(),
    exitGasCostUsdE8: exitGasCost.toString(),
    totalGasCostUsdE8: totalGas.toString(),
    afterGasPnlUsdE8: afterGasPnl.toString(),
    afterGasReturnBps: signedBps(afterGasPnl, requested),
    exitPrice,
  };
}

function evaluatePair(
  pair: PairDefinition,
  horizonKey: string,
  outcomes: ReadonlyMap<string, SearcherOracleCaseOutcome>,
  clusterId: string,
): SearcherOraclePairOutcome {
  const selected = outcomes.get(exitLookupKey(pair.selectedCaseId, horizonKey))!;
  const controls = pair.controlCaseIds.map((caseId) => outcomes.get(exitLookupKey(caseId, horizonKey))!);
  const unresolved = [selected, ...controls].filter((candidate) => candidate.status === "unresolved");
  const exclusionReasons = [...new Set(unresolved.map((candidate) => `${candidate.role}:${candidate.unresolvedReason!}`))].sort();
  const common = {
    pairId: pair.pairId,
    choiceEventId: pair.choiceEventId,
    chronologySplit: pair.chronologySplit,
    horizonKey,
    clusterId,
    selectedCaseId: pair.selectedCaseId,
    controlCaseIds: pair.controlCaseIds,
  } as const;
  if (unresolved.length > 0) return {
    ...common,
    status: "excluded",
    exclusionReasons,
    selectedGrossReturnBps: null,
    controlMeanGrossReturnBps: null,
    selectedMinusControlGrossReturnBps: null,
    selectedAfterGasReturnBps: null,
    controlMeanAfterGasReturnBps: null,
    selectedMinusControlAfterGasReturnBps: null,
  };
  const selectedGross = preciseBps(BigInt(selected.grossPnlUsdE8!), BigInt(selected.requestedUsdE8));
  const selectedAfterGas = preciseBps(BigInt(selected.afterGasPnlUsdE8!), BigInt(selected.requestedUsdE8));
  const controlGross = mean(controls.map((candidate) => preciseBps(
    BigInt(candidate.grossPnlUsdE8!),
    BigInt(candidate.requestedUsdE8),
  )));
  const controlAfterGas = mean(controls.map((candidate) => preciseBps(
    BigInt(candidate.afterGasPnlUsdE8!),
    BigInt(candidate.requestedUsdE8),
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

function summarizePairs(
  rows: readonly SearcherOraclePairOutcome[],
  iterations: number,
  seed: string,
): SearcherOracleReplaySummary {
  const included = rows.filter((candidate) => candidate.status === "included");
  const clusters = new Set(included.map((candidate) => candidate.clusterId));
  const reasons: Record<string, number> = {};
  for (const row of rows.filter((candidate) => candidate.status === "excluded")) {
    for (const reason of row.exclusionReasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  const metric = (field: keyof SearcherOraclePairOutcome): ReturnMetricSummary => summarizeMetric(
    included.map((candidate) => ({
      clusterId: candidate.clusterId,
      value: candidate[field] as number,
    })),
    iterations,
    `${seed}:${String(field)}`,
  );
  return {
    sourcePairCount: rows.length,
    includedPairCount: included.length,
    excludedPairCount: rows.length - included.length,
    connectedClusterCount: clusters.size,
    exclusionReasonCounts: Object.fromEntries(Object.entries(reasons).sort(([left], [right]) => left.localeCompare(right))),
    selectedGrossReturn: metric("selectedGrossReturnBps"),
    controlGrossReturn: metric("controlMeanGrossReturnBps"),
    selectedMinusControlGrossReturn: metric("selectedMinusControlGrossReturnBps"),
    selectedAfterGasReturn: metric("selectedAfterGasReturnBps"),
    controlAfterGasReturn: metric("controlMeanAfterGasReturnBps"),
    selectedMinusControlAfterGasReturn: metric("selectedMinusControlAfterGasReturnBps"),
  };
}

function summarizeMetric(
  rows: readonly { readonly clusterId: string; readonly value: number }[],
  iterations: number,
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
  for (let iteration = 0; iteration < iterations; iteration += 1) {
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
    leaveBestOneOutMeanBps: orderedValues.length > 1
      ? mean(orderedValues.slice(0, -1))
      : null,
    leaveBestFiveOutMeanBps: orderedValues.length > 5
      ? mean(orderedValues.slice(0, -5))
      : null,
    bootstrap95: {
      lowerBps: percentile(samples, 0.025),
      upperBps: percentile(samples, 0.975),
      iterations,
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
    const group = grouped.get(pairId) ?? [];
    group.push(entry);
    grouped.set(pairId, group);
  }
  return [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([pairId, group]) => {
    const selected = group.filter((candidate) => attributions[candidate.caseId]!.role === "selected");
    const controls = group.filter((candidate) => attributions[candidate.caseId]!.role === "skipped_control")
      .sort((left, right) => attributions[left.caseId]!.controlOrdinal! - attributions[right.caseId]!.controlOrdinal!);
    const first = attributions[group[0]!.caseId]!;
    if (selected.length !== 1 || controls.length === 0) throw new Error(`Pair ${pairId} must have one selected case and at least one control`);
    if (new Set(controls.map((candidate) => attributions[candidate.caseId]!.controlOrdinal)).size !== controls.length) {
      throw new Error(`Pair ${pairId} has duplicate control ordinals`);
    }
    if (group.some((candidate) => {
      const attribution = attributions[candidate.caseId]!;
      return attribution.choiceEventId !== first.choiceEventId
        || attribution.chronologySplit !== first.chronologySplit
        || attribution.causalCutoffBlock !== first.causalCutoffBlock;
    })) throw new Error(`Pair ${pairId} has inconsistent attribution`);
    return {
      pairId,
      choiceEventId: first.choiceEventId,
      chronologySplit: first.chronologySplit,
      selectedCaseId: selected[0]!.caseId,
      controlCaseIds: controls.map((candidate) => candidate.caseId),
      tokenAddresses: [...new Set(group.map((candidate) => candidate.tokenAddress.toLowerCase()))]
        .sort().map((address) => getAddress(address)),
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
    const group = members.get(root) ?? [];
    group.push(pair.pairId);
    members.set(root, group);
  }
  const output = new Map<string, string>();
  for (const group of members.values()) {
    group.sort();
    const clusterId = `token-cluster-${sha256(Buffer.from(group.join("\n"))).slice(0, 16)}`;
    for (const pairId of group) output.set(pairId, clusterId);
  }
  return output;
}

function indexAndValidateExits(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
  exits: readonly OracleExitCase[],
  entryBlockOffset: number,
): readonly { readonly key: string; readonly delayBlocks: number }[] {
  const entriesById = new Map(entries.map((candidate) => [candidate.caseId, candidate]));
  const delays = new Map<string, number>();
  const seen = new Set<string>();
  for (const exit of exits) {
    const entryCaseId = entryCaseIdFromExit(exit);
    const horizonKey = requiredHorizon(exit);
    const entry = entriesById.get(entryCaseId);
    if (entry === undefined) throw new Error(`Exit ${exit.caseId} has no matching entry case`);
    const attribution = attributions[entryCaseId]!;
    if (exit.caseId !== `${entryCaseId}-exit-${horizonKey}`) throw new Error(`Exit caseId mismatch for ${exit.caseId}`);
    const expectedEntryBlock = offsetBlock(
      attribution.causalCutoffBlock,
      entryBlockOffset,
      `${entryCaseId} entry block`,
    );
    if (exit.entryBlockNumber !== expectedEntryBlock) {
      throw new Error(`${exit.caseId} violates frozen entry-fork offset contract`);
    }
    const originalChoiceBlock = attribution.causalCutoffBlock + 1;
    const delay = exit.exitBlockNumber - originalChoiceBlock;
    if (!Number.isSafeInteger(delay) || delay <= 0) throw new Error(`${exit.caseId} has an invalid b+horizon exit block`);
    const known = delays.get(horizonKey);
    if (known !== undefined && known !== delay) throw new Error(`Horizon ${horizonKey} has inconsistent b+horizon delays`);
    delays.set(horizonKey, delay);
    if (exit.ammVersion !== entry.ammVersion
      || !sameAddress(exit.poolAddress, entry.poolAddress)
      || !sameAddress(exit.tokenAddress, entry.tokenAddress)
      || !sameAddress(exit.quoteAddress, entry.quoteAddress)
      || exit.tokenAmountRaw === "0") throw new Error(`Exit market identity mismatch for ${exit.caseId}`);
    if (entry.ammVersion === "v3" && exit.feeTier !== entry.feeTier) throw new Error(`Exit fee tier mismatch for ${exit.caseId}`);
    const key = exitLookupKey(entryCaseId, horizonKey);
    if (seen.has(key)) throw new Error(`Duplicate exit horizon for ${key}`);
    seen.add(key);
  }
  if (delays.size === 0) throw new Error("Exit manifest contains no horizon grid");
  return [...delays].map(([key, delayBlocks]) => ({ key, delayBlocks }))
    .sort((left, right) => left.delayBlocks - right.delayBlocks || left.key.localeCompare(right.key));
}

function validateAttributionCases(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
  entryBlockOffset: number,
): void {
  const ids = new Set(entries.map((candidate) => candidate.caseId));
  if (ids.size !== entries.length || Object.keys(attributions).length !== entries.length
    || Object.keys(attributions).some((caseId) => !ids.has(caseId))) {
    throw new Error("Entry manifest and attribution sidecar must have identical case sets");
  }
  for (const entry of entries) {
    const attribution = attributions[entry.caseId]!;
    const expectedEntryBlock = offsetBlock(
      attribution.causalCutoffBlock,
      entryBlockOffset,
      `${entry.caseId} entry block`,
    );
    if (entry.blockNumber !== expectedEntryBlock) {
      throw new Error(`Entry ${entry.caseId} violates frozen entry-fork offset contract`);
    }
  }
}

function validateEntryPricing(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
): string {
  let fixedNotional: string | null = null;
  for (const entry of entries) {
    const selection = entry.selection;
    const provenance = attributions[entry.caseId]!.pricingProvenance;
    if (selection?.entryAt === undefined || selection.notionalUsdE8 === undefined
      || selection.chainlinkFeedAddress === undefined || selection.chainlinkRoundId === undefined
      || selection.chainlinkAnswerE8 === undefined || selection.chainlinkBlockNumber === undefined
      || selection.chainlinkUpdatedAt === undefined || selection.chainlinkAgeSeconds === undefined) {
      throw new Error(`Entry ${entry.caseId} lacks frozen historical Chainlink selection metadata`);
    }
    const fields = [
      [selection.notionalUsdE8, provenance.notionalUsdE8],
      [selection.chainlinkRoundId, provenance.chainlinkRoundId],
      [selection.chainlinkAnswerE8, provenance.chainlinkAnswerE8],
      [selection.chainlinkBlockNumber, provenance.chainlinkBlockNumber],
      [selection.chainlinkUpdatedAt, provenance.chainlinkUpdatedAt],
      [selection.chainlinkAgeSeconds, provenance.chainlinkAgeSeconds],
      [selection.entryAt, provenance.conservativeEntryTimestampMs],
      [attributions[entry.caseId]!.causalCutoffBlock, provenance.causalSizingBlockNumber],
    ] as const;
    if (fields.some(([left, right]) => left !== right)
      || !sameAddress(selection.chainlinkFeedAddress, provenance.chainlinkFeedAddress)) {
      throw new Error(`Entry pricing provenance mismatch for ${entry.caseId}`);
    }
    const requested = positiveRaw(selection.notionalUsdE8, `${entry.caseId}.selection.notionalUsdE8`);
    const answer = positiveRaw(selection.chainlinkAnswerE8, `${entry.caseId}.selection.chainlinkAnswerE8`);
    const expectedAmount = requested * 10n ** 18n / answer;
    if (BigInt(entry.amountInRaw) !== expectedAmount) throw new Error(`Entry amount conversion mismatch for ${entry.caseId}`);
    if (fixedNotional === null) fixedNotional = selection.notionalUsdE8;
    else if (selection.notionalUsdE8 !== fixedNotional) throw new Error("Entry cases do not use one fixed USD notional");
  }
  return fixedNotional!;
}

function validateFrozenEntryRounds(prices: DatabaseSync, entries: readonly OracleCase[]): void {
  const statement = prices.prepare(`
    SELECT answer_e8, updated_at, block_number
    FROM chainlink_rounds
    WHERE feed_address = ? AND round_id = ?
  `);
  for (const entry of entries) {
    const selection = entry.selection!;
    const row = statement.get(
      selection.chainlinkFeedAddress!.toLowerCase(),
      selection.chainlinkRoundId!,
    ) as { answer_e8: string; updated_at: number; block_number: number } | undefined;
    if (row === undefined || row.answer_e8 !== selection.chainlinkAnswerE8
      || row.updated_at !== selection.chainlinkUpdatedAt
      || row.block_number !== selection.chainlinkBlockNumber) {
      throw new Error(`Frozen Chainlink entry round mismatch for ${entry.caseId}`);
    }
  }
}

function lookupExitPrice(
  prices: DatabaseSync,
  feedAddress: Address,
  exit: OracleExitCase,
  maximumAgeSeconds: number,
): { readonly status: "valid" | "missing" | "stale"; readonly price: PriceEvidence | null } {
  if (exit.exitAt === undefined || !Number.isSafeInteger(exit.exitAt) || exit.exitAt <= 0) {
    return { status: "missing", price: null };
  }
  const timestamp = Math.floor(exit.exitAt / 1_000);
  const row = prices.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT 1
  `).get(feedAddress.toLowerCase(), exit.exitBlockNumber, timestamp) as {
    round_id: string;
    answer_e8: string;
    updated_at: number;
    block_number: number;
  } | undefined;
  if (row === undefined) return { status: "missing", price: null };
  const ageSeconds = timestamp - row.updated_at;
  const price: PriceEvidence = {
    roundId: row.round_id,
    answerE8: positiveRaw(row.answer_e8, `${exit.caseId}.exitPrice.answerE8`).toString(),
    updatedAt: row.updated_at,
    blockNumber: row.block_number,
    ageSeconds,
  };
  return { status: ageSeconds <= maximumAgeSeconds ? "valid" : "stale", price };
}

function parseAttribution(value: unknown): ParsedAttributionSidecar {
  const root = record(value, "attribution sidecar");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) throw new Error("Attribution sidecar schema mismatch");
  const source = record(root.source, "attribution.source");
  const frozenEntryPricingDatabasePath = nonemptyString(
    source.pricingDatabasePath,
    "attribution.source.pricingDatabasePath",
  );
  const frozenEntryPricingDatabaseSha256 = digest(
    source.pricingDatabaseSha256,
    "attribution.source.pricingDatabaseSha256",
  );
  const rawCases = record(root.cases, "attribution.cases");
  const cases: Record<string, ParsedAttribution> = {};
  for (const [caseId, value] of Object.entries(rawCases)) {
    const row = record(value, `attribution.cases.${caseId}`);
    const causal = record(row.causalFeatures, `${caseId}.causalFeatures`);
    record(row.registryMetadata, `${caseId}.registryMetadata`);
    const pricing = record(row.pricingProvenance, `${caseId}.pricingProvenance`);
    const role = parseRole(row.role, `${caseId}.role`);
    const controlOrdinal = row.controlOrdinal === null ? null : safeInteger(row.controlOrdinal, `${caseId}.controlOrdinal`, 1);
    if ((role === "selected") !== (controlOrdinal === null)) throw new Error(`Control ordinal mismatch for ${caseId}`);
    cases[caseId] = {
      pairId: nonemptyString(row.pairId, `${caseId}.pairId`),
      choiceEventId: nonemptyString(row.choiceEventId, `${caseId}.choiceEventId`),
      role,
      controlOrdinal,
      chronologySplit: parseSplit(row.chronologySplit, `${caseId}.chronologySplit`),
      causalCutoffBlock: safeInteger(causal.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`, 1),
      pricingProvenance: {
        notionalUsdE8: positiveRawString(pricing.notionalUsdE8, `${caseId}.pricing.notionalUsdE8`),
        causalSizingBlockNumber: safeInteger(pricing.causalSizingBlockNumber, `${caseId}.pricing.causalSizingBlockNumber`, 1),
        chainlinkFeedAddress: address(pricing.chainlinkFeedAddress, `${caseId}.pricing.chainlinkFeedAddress`),
        chainlinkRoundId: positiveRawString(pricing.chainlinkRoundId, `${caseId}.pricing.chainlinkRoundId`),
        chainlinkAnswerE8: positiveRawString(pricing.chainlinkAnswerE8, `${caseId}.pricing.chainlinkAnswerE8`),
        chainlinkBlockNumber: safeInteger(pricing.chainlinkBlockNumber, `${caseId}.pricing.chainlinkBlockNumber`, 0),
        chainlinkUpdatedAt: safeInteger(pricing.chainlinkUpdatedAt, `${caseId}.pricing.chainlinkUpdatedAt`, 1),
        chainlinkAgeSeconds: nonNegativeInteger(pricing.chainlinkAgeSeconds, `${caseId}.pricing.chainlinkAgeSeconds`),
        conservativeEntryTimestampMs: safeInteger(pricing.conservativeEntryTimestampMs, `${caseId}.pricing.conservativeEntryTimestampMs`, 1),
      },
    };
  }
  if (Object.keys(cases).length === 0) throw new Error("Attribution sidecar has no cases");
  return {
    generatedAt: safeInteger(root.generatedAt, "attribution.generatedAt", 1),
    frozenEntryPricingDatabasePath,
    frozenEntryPricingDatabaseSha256,
    cases,
  };
}

function parseEntryReport(value: unknown, manifest: ReturnType<typeof parseOracleManifest>, digestValue: string): ParsedEntryReport {
  const root = record(value, "entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== digestValue) {
    throw new Error("Entry report source digest or schema mismatch");
  }
  if (!Array.isArray(root.results)) throw new Error("Entry report results must be an array");
  const expected = new Map(manifest.cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleCaseResult>();
  for (const [index, value] of root.results.entries()) {
    const row = record(value, `entryReport.results[${index}]`) as unknown as OracleCaseResult;
    const caseId = row.input?.caseId;
    const input = caseId === undefined ? undefined : expected.get(caseId);
    if (input === undefined || JSON.stringify(row.input) !== JSON.stringify(input)) throw new Error(`Entry report case identity mismatch at result ${index}`);
    if (!ORACLE_STATUSES.includes(row.status) || results.has(caseId)) throw new Error(`Invalid or duplicate entry result ${caseId}`);
    validateTransactions(row.transactions, `${caseId}.transactions`);
    results.set(caseId, row);
  }
  return { results };
}

function parseExitReport(value: unknown, manifest: ReturnType<typeof parseOracleExitManifest>, digestValue: string): ParsedExitReport {
  const root = record(value, "exit report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== digestValue) {
    throw new Error("Exit report source digest or schema mismatch");
  }
  if (!Array.isArray(root.results)) throw new Error("Exit report results must be an array");
  const expected = new Map(manifest.cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleExitResult>();
  for (const [index, value] of root.results.entries()) {
    const row = record(value, `exitReport.results[${index}]`) as unknown as OracleExitResult;
    const caseId = row.input?.caseId;
    const input = caseId === undefined ? undefined : expected.get(caseId);
    if (input === undefined || JSON.stringify(row.input) !== JSON.stringify(input)) throw new Error(`Exit report case identity mismatch at result ${index}`);
    if (!ORACLE_EXIT_STATUSES.includes(row.status) || results.has(caseId)) throw new Error(`Invalid or duplicate exit result ${caseId}`);
    validateTransactions(row.transactions, `${caseId}.transactions`);
    results.set(caseId, row);
  }
  return { results };
}

function parseBlockFeeIndex(value: unknown): BlockFeeIndex {
  const root = record(value, "block fee index");
  if (root.schemaVersion !== 1 || !Number.isSafeInteger(root.generatedAt) || !Array.isArray(root.blocks)) {
    throw new Error("Block fee index schema mismatch");
  }
  const blocks = root.blocks.map((value, index) => {
    const row = record(value, `blockFees.blocks[${index}]`);
    return {
      blockNumber: safeInteger(row.blockNumber, `blockFees.blocks[${index}].blockNumber`, 1),
      baseFeePerGasWei: nonNegativeRaw(row.baseFeePerGasWei, `blockFees.blocks[${index}].baseFeePerGasWei`).toString(),
    };
  });
  return {
    schemaVersion: 1,
    generatedAt: root.generatedAt as number,
    methodology: nonemptyString(root.methodology, "blockFees.methodology"),
    blocks,
  };
}

function indexFees(index: BlockFeeIndex): ReadonlyMap<number, bigint> {
  const fees = new Map<number, bigint>();
  for (const sample of index.blocks) {
    if (fees.has(sample.blockNumber)) throw new Error(`Duplicate block fee ${sample.blockNumber}`);
    fees.set(sample.blockNumber, BigInt(sample.baseFeePerGasWei));
  }
  return fees;
}

function requirePricingSchema(database: DatabaseSync): void {
  const rows = database.prepare("PRAGMA table_info(chainlink_rounds)").all() as { name: string }[];
  const columns = new Set(rows.map((candidate) => candidate.name));
  for (const column of ["feed_address", "round_id", "answer_e8", "updated_at", "block_number", "log_index"]) {
    if (!columns.has(column)) throw new Error(`Pricing database lacks chainlink_rounds.${column}`);
  }
}

function frozenEntryPrice(entry: OracleCase): PriceEvidence {
  const selection = entry.selection!;
  return {
    roundId: selection.chainlinkRoundId!,
    answerE8: selection.chainlinkAnswerE8!,
    updatedAt: selection.chainlinkUpdatedAt!,
    blockNumber: selection.chainlinkBlockNumber!,
    ageSeconds: selection.chainlinkAgeSeconds!,
  };
}

function measuredGas(
  transactions: readonly OracleTransactionResult[],
  stages: ReadonlySet<string>,
  label: string,
  requireSuccessfulStages: boolean,
): bigint | null {
  let total = 0n;
  const observed = new Set<string>();
  for (const transaction of transactions) {
    if (!stages.has(transaction.stage)) continue;
    observed.add(transaction.stage);
    if (!transaction.submitted) {
      if (requireSuccessfulStages) return null;
      continue;
    }
    if (transaction.gasUsed === null || !/^\d+$/u.test(transaction.gasUsed)) return null;
    total += BigInt(transaction.gasUsed);
    if (requireSuccessfulStages && !transaction.succeeded) return null;
  }
  if (requireSuccessfulStages && [...stages].some((stage) => !observed.has(stage))) {
    throw new Error(`${label} lacks a required transaction stage`);
  }
  return total;
}

function availableMeasuredGas(
  transactions: readonly OracleTransactionResult[],
  stages: ReadonlySet<string>,
): bigint {
  let total = 0n;
  for (const transaction of transactions) {
    if (!stages.has(transaction.stage) || !transaction.submitted || transaction.gasUsed === null) continue;
    total += BigInt(transaction.gasUsed);
  }
  return total;
}

function hasRequiredFailureGasStages(result: OracleExitResult): boolean {
  const submitted = new Set(result.transactions
    .filter((candidate) => candidate.submitted && candidate.gasUsed !== null)
    .map((candidate) => candidate.stage));
  if (result.status === "token_approval_failed") return submitted.has("approve_token");
  if (result.status === "sell_reverted" || result.status === "zero_sell_output") {
    return submitted.has("approve_token") && submitted.has("sell");
  }
  return true;
}

function validateTransactions(value: unknown, field: string): asserts value is readonly OracleTransactionResult[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const stages = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const row = record(candidate, `${field}[${index}]`);
    if (!["fund_quote", "approve_quote", "buy", "approve_token", "sell"].includes(String(row.stage))
      || typeof row.submitted !== "boolean" || typeof row.succeeded !== "boolean"
      || (row.gasUsed !== null && (typeof row.gasUsed !== "string" || !/^\d+$/u.test(row.gasUsed)))) {
      throw new Error(`${field}[${index}] is malformed`);
    }
    if (stages.has(String(row.stage))) throw new Error(`${field} contains duplicate stage ${String(row.stage)}`);
    stages.add(String(row.stage));
  }
}

function validateTopLevelIdentity(entryGeneratedAt: number, exitGeneratedAt: number, attributionGeneratedAt: number): void {
  if (entryGeneratedAt !== exitGeneratedAt || entryGeneratedAt !== attributionGeneratedAt) {
    throw new Error("Entry, exit, and attribution generatedAt mismatch");
  }
}

function requiredHorizon(exit: OracleExitCase): string {
  if (typeof exit.horizonKey !== "string" || !/^[a-z0-9][a-z0-9_-]*$/u.test(exit.horizonKey)) {
    throw new Error(`Exit ${exit.caseId} lacks a valid horizonKey`);
  }
  return exit.horizonKey;
}

function entryCaseIdFromExit(exit: OracleExitCase): string {
  const horizon = requiredHorizon(exit);
  const suffix = `-exit-${horizon}`;
  if (!exit.caseId.endsWith(suffix) || exit.caseId.length === suffix.length) throw new Error(`Exit caseId ${exit.caseId} is malformed`);
  return exit.caseId.slice(0, -suffix.length);
}

function exitLookupKey(entryCaseId: string, horizonKey: string): string {
  return `${entryCaseId}\u0000${horizonKey}`;
}

function adjustedGasPrice(baseFee: bigint, multiplierBps: number): bigint {
  return (baseFee * BigInt(multiplierBps) + 9_999n) / 10_000n;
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

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function positiveRawString(value: unknown, field: string): string {
  return positiveRaw(value, field).toString();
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

function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a lowercase SHA-256 digest`);
  return value;
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}

function nonNegativeInteger(value: unknown, field: string): number {
  return safeInteger(value, field, 0);
}

function offsetBlock(cutoffBlock: number, offset: number, field: string): number {
  return safeInteger(cutoffBlock + offset, field, 1);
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

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino)
    || realpathSync(left) === realpathSync(right);
}

function positiveIntegerEnv(raw: string | undefined, fallback: number, field: string): number {
  return safeInteger(raw === undefined ? fallback : Number(raw), field, 1);
}

function nonNegativeIntegerEnv(raw: string | undefined, fallback: number, field: string): number {
  return safeInteger(raw === undefined ? fallback : Number(raw), field, 0);
}

function parseEntryMarketFailureAccounting(value: unknown, field: string): EntryMarketFailureAccounting {
  if (value !== "unresolved" && value !== "total_loss") {
    throw new Error(`${field} must be unresolved or total_loss`);
  }
  return value;
}

export function main(): void {
  const args = process.argv.slice(2);
  if (args.length < 8) {
    throw new Error("Usage: evaluate-searcher-oracle-replay <entry-manifest> <entry-report> <exit-manifest> <exit-report> <attribution-sidecar> <pricing.sqlite> <block-fees.json> <output.json>");
  }
  const evaluation = evaluateSearcherOracleReplay({
    entryManifestPath: args[0]!,
    entryReportPath: args[1]!,
    exitManifestPath: args[2]!,
    exitReportPath: args[3]!,
    attributionSidecarPath: args[4]!,
    pricingDatabasePath: args[5]!,
    blockFeeIndexPath: args[6]!,
    outputPath: args[7]!,
    entryBlockOffset: nonNegativeIntegerEnv(process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET, 0, "SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET"),
    maximumExitPriceAgeSeconds: nonNegativeIntegerEnv(process.env.SEARCHER_REPLAY_MAX_PRICE_AGE_SECONDS, DEFAULT_MAXIMUM_PRICE_AGE_SECONDS, "SEARCHER_REPLAY_MAX_PRICE_AGE_SECONDS"),
    gasMultiplierBps: positiveIntegerEnv(process.env.SEARCHER_REPLAY_GAS_MULTIPLIER_BPS, DEFAULT_GAS_MULTIPLIER_BPS, "SEARCHER_REPLAY_GAS_MULTIPLIER_BPS"),
    bootstrapIterations: positiveIntegerEnv(process.env.SEARCHER_REPLAY_BOOTSTRAP_ITERATIONS, DEFAULT_BOOTSTRAP_ITERATIONS, "SEARCHER_REPLAY_BOOTSTRAP_ITERATIONS"),
    bootstrapSeed: process.env.SEARCHER_REPLAY_BOOTSTRAP_SEED ?? DEFAULT_BOOTSTRAP_SEED,
    entryMarketFailureAccounting: parseEntryMarketFailureAccounting(
      process.env.SEARCHER_REPLAY_ENTRY_MARKET_FAILURE_ACCOUNTING ?? "unresolved",
      "SEARCHER_REPLAY_ENTRY_MARKET_FAILURE_ACCOUNTING",
    ),
  });
  console.log(JSON.stringify({
    outputPath: resolve(args[7]!),
    caseOutcomes: evaluation.caseOutcomes.length,
    pairOutcomes: evaluation.pairOutcomes.length,
    summaries: Object.keys(evaluation.summaries).length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
