import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import { CHAINLINK_ETH_USD_PROXY, wethWeiToUsdE8 } from "../pricing/chainlink.js";
import { ChainlinkPriceStore } from "../pricing/store.js";
import { manifestCasesSha256 } from "./checkpoint.js";
import type { BlockExitHorizon } from "./generate-block-exits.js";
import { DEFAULT_EXIT_HORIZONS, type ExitHorizon } from "./generate-exits.js";
import {
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitManifest,
  type OracleExitReport,
  type OracleExitResult,
  type OracleManifest,
  type OracleReport,
} from "./types.js";

export type CohortOutcomeStatus =
  | "complete"
  | "entry_rejected_no_trade"
  | "entry_infrastructure_failure"
  | "entry_measurement_failure"
  | "missing_exit_block_total_loss"
  | "market_exit_failure_total_loss"
  | "not_run"
  | "infrastructure_failure"
  | "measurement_failure"
  | "pricing_missing"
  | "pricing_stale";

export interface CohortUsdOutcome {
  readonly entryCaseId: string;
  readonly exitCaseId: string | null;
  readonly split: "train" | "validation" | "test";
  readonly horizonKey: string;
  readonly targetExitAt: number;
  readonly observedExitAt: number | null;
  readonly exitBlockNumber: number | null;
  readonly status: CohortOutcomeStatus;
  readonly entryExecutionStatus: string;
  readonly exitExecutionStatus: string | null;
  readonly requestedUsdE8: string;
  readonly entryCostUsdE8: string;
  readonly unspentUsdE8: string;
  readonly exitProceedsUsdE8: string | null;
  readonly portfolioValueUsdE8: string | null;
  readonly pnlUsdE8: string | null;
  readonly returnBps: number | null;
  readonly wethRecoveredRaw: string | null;
  readonly unsoldTokenRaw: string | null;
  readonly chainlinkRoundId: string | null;
  readonly chainlinkAnswerE8: string | null;
  readonly chainlinkUpdatedAt: number | null;
  readonly chainlinkAgeSeconds: number | null;
}

export interface CohortUsdSummary {
  readonly entryCount: number;
  readonly outcomeCount: number;
  readonly resolvedOutcomeCount: number;
  readonly unknownOutcomeCount: number;
  readonly profitableOutcomeCount: number;
  readonly statusCounts: Readonly<Record<CohortOutcomeStatus, number>>;
  readonly totalPnlUsdE8: string;
  readonly meanReturnBps: number | null;
  readonly medianReturnBps: number | null;
  readonly minimumReturnBps: number | null;
  readonly maximumReturnBps: number | null;
}

export interface CohortUsdReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly sourceEntryManifestSha256: string;
  readonly sourceExitManifestSha256: string;
  readonly maximumPriceAgeSeconds: number;
  readonly accounting: {
    readonly returnBasis: string;
    readonly entryFailurePolicy: string;
    readonly missingExitBlockPolicy: string;
    readonly executionFailurePolicy: string;
    readonly gasPolicy: string;
    readonly scopeCaveat: string;
  };
  readonly outcomes: readonly CohortUsdOutcome[];
  readonly summaries: Readonly<Record<string, CohortUsdSummary>>;
}

export type CohortHorizon = ExitHorizon | BlockExitHorizon;

const MARKET_FAILURES = new Set(["invalid_deployment", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const INFRASTRUCTURE_FAILURES = new Set(["setup_failed"]);
const MEASUREMENT_FAILURES = new Set(["unsupported_quote_asset", "balance_layout_unsupported", "balance_seed_failed"]);
const ENTRY_NO_TRADE_STATUSES = new Set([
  "unsupported_quote_funding",
  "invalid_deployment",
  "quote_approval_failed",
  "buy_reverted",
  "zero_buy_output",
]);

function integerString(value: unknown, field: string, positive = false): bigint {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new TypeError(`${field} must be an integer string`);
  const parsed = BigInt(value);
  if (positive ? parsed <= 0n : parsed < 0n) throw new RangeError(`${field} is out of range`);
  return parsed;
}

function signedBps(numerator: bigint, denominator: bigint): number {
  const result = numerator * 10_000n / denominator;
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Return exceeds JavaScript safe integer range");
  }
  return Number(result);
}

function zeroStatusCounts(): Record<CohortOutcomeStatus, number> {
  return {
    complete: 0,
    entry_rejected_no_trade: 0,
    entry_infrastructure_failure: 0,
    entry_measurement_failure: 0,
    missing_exit_block_total_loss: 0,
    market_exit_failure_total_loss: 0,
    not_run: 0,
    infrastructure_failure: 0,
    measurement_failure: 0,
    pricing_missing: 0,
    pricing_stale: 0,
  };
}

function summarize(outcomes: readonly CohortUsdOutcome[]): CohortUsdSummary {
  const statusCounts = zeroStatusCounts();
  const resolved = outcomes.filter((outcome) => outcome.returnBps !== null && outcome.pnlUsdE8 !== null);
  for (const outcome of outcomes) statusCounts[outcome.status] += 1;
  const returns = resolved.map((outcome) => outcome.returnBps as number).sort((left, right) => left - right);
  const middle = Math.floor(returns.length / 2);
  const median = returns.length === 0 ? null : returns.length % 2 === 1
    ? returns[middle]!
    : Math.trunc((returns[middle - 1]! + returns[middle]!) / 2);
  return {
    entryCount: new Set(outcomes.map((outcome) => outcome.entryCaseId)).size,
    outcomeCount: outcomes.length,
    resolvedOutcomeCount: resolved.length,
    unknownOutcomeCount: outcomes.length - resolved.length,
    profitableOutcomeCount: resolved.filter((outcome) => (outcome.pnlUsdE8 as string).startsWith("-") === false && BigInt(outcome.pnlUsdE8 as string) > 0n).length,
    statusCounts,
    totalPnlUsdE8: resolved.reduce((total, outcome) => total + BigInt(outcome.pnlUsdE8 as string), 0n).toString(),
    meanReturnBps: returns.length === 0 ? null : Math.trunc(returns.reduce((total, value) => total + value, 0) / returns.length),
    medianReturnBps: median,
    minimumReturnBps: returns[0] ?? null,
    maximumReturnBps: returns.at(-1) ?? null,
  };
}

function outcome(input: {
  readonly entry: OracleCase;
  readonly entryResult: OracleCaseResult;
  readonly horizon: CohortHorizon;
  readonly exitCase: OracleExitManifest["cases"][number] | undefined;
  readonly exitResult: OracleExitResult | undefined;
  readonly priceStore: ChainlinkPriceStore;
  readonly maximumPriceAgeSeconds: number;
}): CohortUsdOutcome {
  const selection = input.entry.selection;
  if (selection?.cohortSplit === undefined || selection.entryAt === undefined || selection.notionalUsdE8 === undefined ||
      selection.chainlinkAnswerE8 === undefined) {
    throw new Error(`Entry ${input.entry.caseId} lacks frozen cohort or entry-pricing metadata`);
  }
  if (input.entryResult.status !== "complete" || input.entryResult.quoteSpentRaw === null || input.entryResult.tokenReceivedRaw === null) {
    throw new Error(`Entry ${input.entry.caseId} is not an executable completed entry`);
  }
  const requested = integerString(selection.notionalUsdE8, "selection.notionalUsdE8", true);
  const entryAnswer = integerString(selection.chainlinkAnswerE8, "selection.chainlinkAnswerE8", true);
  const entryCost = wethWeiToUsdE8(integerString(input.entryResult.quoteSpentRaw, "quoteSpentRaw"), entryAnswer);
  if (entryCost > requested) throw new Error(`Entry ${input.entry.caseId} spent more than its requested USD notional`);
  const unspent = requested - entryCost;
  const targetExitAt = "delayMs" in input.horizon
    ? selection.entryAt + input.horizon.delayMs
    : blockHorizonTarget(input.entry, input.horizon, input.exitCase);
  const common = {
    entryCaseId: input.entry.caseId,
    exitCaseId: input.exitCase?.caseId ?? null,
    split: selection.cohortSplit,
    horizonKey: input.horizon.key,
    targetExitAt,
    observedExitAt: input.exitCase?.exitAt ?? null,
    exitBlockNumber: input.exitCase?.exitBlockNumber ?? null,
    requestedUsdE8: requested.toString(),
    entryCostUsdE8: entryCost.toString(),
    unspentUsdE8: unspent.toString(),
  } as const;
  const unresolved = (
    status: CohortOutcomeStatus,
    executionStatus: string | null,
    price: { roundId: string; answerE8: string; updatedAt: number; ageSeconds: number } | null = null,
  ): CohortUsdOutcome => ({
    ...common,
    status,
    entryExecutionStatus: input.entryResult.status,
    exitExecutionStatus: executionStatus,
    exitProceedsUsdE8: null,
    portfolioValueUsdE8: null,
    pnlUsdE8: null,
    returnBps: null,
    wethRecoveredRaw: input.exitResult?.wethRecoveredRaw ?? null,
    unsoldTokenRaw: input.exitResult?.tokenAmountRemainingRaw ?? null,
    chainlinkRoundId: price?.roundId ?? null,
    chainlinkAnswerE8: price?.answerE8 ?? null,
    chainlinkUpdatedAt: price?.updatedAt ?? null,
    chainlinkAgeSeconds: price?.ageSeconds ?? null,
  });
  const resolved = (
    status: CohortOutcomeStatus,
    executionStatus: string | null,
    proceeds: bigint,
    price: { roundId: string; answerE8: string; updatedAt: number; ageSeconds: number } | null,
  ): CohortUsdOutcome => {
    const value = unspent + proceeds;
    const pnl = value - requested;
    return {
      ...common,
      status,
      entryExecutionStatus: input.entryResult.status,
      exitExecutionStatus: executionStatus,
      exitProceedsUsdE8: proceeds.toString(),
      portfolioValueUsdE8: value.toString(),
      pnlUsdE8: pnl.toString(),
      returnBps: signedBps(pnl, requested),
      wethRecoveredRaw: input.exitResult?.wethRecoveredRaw ?? null,
      unsoldTokenRaw: input.exitResult?.tokenAmountRemainingRaw ?? null,
      chainlinkRoundId: price?.roundId ?? null,
      chainlinkAnswerE8: price?.answerE8 ?? null,
      chainlinkUpdatedAt: price?.updatedAt ?? null,
      chainlinkAgeSeconds: price?.ageSeconds ?? null,
    };
  };

  if (input.exitCase === undefined) return resolved("missing_exit_block_total_loss", null, 0n, null);
  if (input.exitResult === undefined) return unresolved("not_run", null);
  if (MARKET_FAILURES.has(input.exitResult.status)) {
    return resolved("market_exit_failure_total_loss", input.exitResult.status, 0n, null);
  }
  if (INFRASTRUCTURE_FAILURES.has(input.exitResult.status)) return unresolved("infrastructure_failure", input.exitResult.status);
  if (MEASUREMENT_FAILURES.has(input.exitResult.status)) return unresolved("measurement_failure", input.exitResult.status);
  if (input.exitResult.status !== "complete" || input.exitResult.wethRecoveredRaw === null || input.exitCase.exitAt === undefined) {
    return unresolved("measurement_failure", input.exitResult.status);
  }
  const lookup = input.priceStore.lookupAsOfBlock({
    feedAddress: selection.chainlinkFeedAddress ?? CHAINLINK_ETH_USD_PROXY,
    blockNumber: input.exitCase.exitBlockNumber,
    asOfTimestamp: Math.floor(input.exitCase.exitAt / 1_000),
    maximumAgeSeconds: input.maximumPriceAgeSeconds,
  });
  if (lookup.status === "missing") return unresolved("pricing_missing", input.exitResult.status);
  if (lookup.status === "stale") return unresolved("pricing_stale", input.exitResult.status, {
    roundId: lookup.round.roundId.toString(),
    answerE8: lookup.round.answerE8.toString(),
    updatedAt: lookup.round.updatedAt,
    ageSeconds: lookup.ageSeconds,
  });
  const proceeds = wethWeiToUsdE8(integerString(input.exitResult.wethRecoveredRaw, "wethRecoveredRaw"), lookup.round.answerE8);
  return resolved("complete", input.exitResult.status, proceeds, {
    roundId: lookup.round.roundId.toString(),
    answerE8: lookup.round.answerE8.toString(),
    updatedAt: lookup.round.updatedAt,
    ageSeconds: lookup.ageSeconds,
  });
}

function entryFailureOutcomes(
  entry: OracleCase,
  entryResult: OracleCaseResult,
  horizons: readonly CohortHorizon[],
): CohortUsdOutcome[] {
  const selection = entry.selection;
  if (selection?.cohortSplit === undefined || selection.entryAt === undefined || selection.notionalUsdE8 === undefined) {
    throw new Error(`Entry ${entry.caseId} lacks frozen cohort metadata`);
  }
  const requested = integerString(selection.notionalUsdE8, "selection.notionalUsdE8", true);
  const noTrade = ENTRY_NO_TRADE_STATUSES.has(entryResult.status);
  const status: CohortOutcomeStatus = noTrade
    ? "entry_rejected_no_trade"
    : entryResult.status === "setup_failed"
      ? "entry_infrastructure_failure"
      : "entry_measurement_failure";
  return horizons.map((horizon) => {
    if ("delayBlocks" in horizon) {
      throw new Error(`${entry.caseId}: block-horizon accounting requires a completed entry and exact exit schedule`);
    }
    return ({
      entryCaseId: entry.caseId,
      exitCaseId: null,
      split: selection.cohortSplit!,
      horizonKey: horizon.key,
      targetExitAt: selection.entryAt! + horizon.delayMs,
      observedExitAt: null,
      exitBlockNumber: null,
      status,
      entryExecutionStatus: entryResult.status,
      exitExecutionStatus: null,
      requestedUsdE8: requested.toString(),
      entryCostUsdE8: "0",
      unspentUsdE8: requested.toString(),
      exitProceedsUsdE8: noTrade ? "0" : null,
      portfolioValueUsdE8: noTrade ? requested.toString() : null,
      pnlUsdE8: noTrade ? "0" : null,
      returnBps: noTrade ? 0 : null,
      wethRecoveredRaw: null,
      unsoldTokenRaw: null,
      chainlinkRoundId: null,
      chainlinkAnswerE8: null,
      chainlinkUpdatedAt: null,
      chainlinkAgeSeconds: null,
    });
  });
}

function blockHorizonTarget(
  entry: OracleCase,
  horizon: BlockExitHorizon,
  exitCase: OracleExitManifest["cases"][number] | undefined,
): number {
  const expectedBlock = entry.blockNumber + horizon.delayBlocks;
  if (exitCase === undefined || exitCase.exitAt === undefined) {
    throw new Error(`${entry.caseId}:${horizon.key}: exact block exit case and timestamp are required`);
  }
  if (exitCase.exitBlockNumber !== expectedBlock) {
    throw new Error(`${entry.caseId}:${horizon.key}: exit block ${exitCase.exitBlockNumber} does not match ${expectedBlock}`);
  }
  return exitCase.exitAt;
}

export function buildCohortUsdReport(input: {
  readonly entryManifest: OracleManifest;
  readonly entryReport: OracleReport;
  readonly exitManifest: OracleExitManifest;
  readonly exitReport: OracleExitReport;
  readonly priceStore: ChainlinkPriceStore;
  readonly maximumPriceAgeSeconds: number;
  readonly horizons?: readonly CohortHorizon[];
}): CohortUsdReport {
  if (!Number.isSafeInteger(input.maximumPriceAgeSeconds) || input.maximumPriceAgeSeconds < 0) {
    throw new RangeError("maximumPriceAgeSeconds must be a nonnegative safe integer");
  }
  const entryDigest = manifestCasesSha256(input.entryManifest.cases);
  const exitDigest = manifestCasesSha256(input.exitManifest.cases);
  if (input.entryReport.sourceManifestSha256 !== entryDigest) throw new Error("Entry report does not match entry manifest");
  if (input.exitReport.sourceManifestSha256 !== exitDigest) throw new Error("Exit report does not match exit manifest");
  const entryById = new Map(input.entryManifest.cases.map((entry) => [entry.caseId, entry]));
  const exitById = new Map(input.exitManifest.cases.map((exit) => [exit.caseId, exit]));
  const exitResultById = new Map(input.exitReport.results.map((result) => [result.input.caseId, result]));
  const horizons = input.horizons ?? DEFAULT_EXIT_HORIZONS;
  const outcomes: CohortUsdOutcome[] = [];
  for (const entryResult of input.entryReport.results) {
    const entry = entryById.get(entryResult.input.caseId);
    if (entry === undefined) throw new Error(`Entry report contains unknown case ${entryResult.input.caseId}`);
    if (entryResult.status !== "complete" || entryResult.tokenReceivedRaw === null || BigInt(entryResult.tokenReceivedRaw) <= 0n) {
      outcomes.push(...entryFailureOutcomes(entry, entryResult, horizons));
      continue;
    }
    for (const horizon of horizons) {
      const exitCase = exitById.get(`${entry.caseId}-exit-${horizon.key}`);
      outcomes.push(outcome({
        entry,
        entryResult,
        horizon,
        exitCase,
        exitResult: exitCase === undefined ? undefined : exitResultById.get(exitCase.caseId),
        priceStore: input.priceStore,
        maximumPriceAgeSeconds: input.maximumPriceAgeSeconds,
      }));
    }
  }
  const summaries: Record<string, CohortUsdSummary> = { all: summarize(outcomes) };
  for (const split of ["train", "validation", "test"] as const) {
    for (const horizon of horizons) {
      summaries[`${split}:${horizon.key}`] = summarize(outcomes.filter((value) => value.split === split && value.horizonKey === horizon.key));
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    sourceEntryManifestSha256: entryDigest,
    sourceExitManifestSha256: exitDigest,
    maximumPriceAgeSeconds: input.maximumPriceAgeSeconds,
    accounting: {
      returnBasis: "requested USD notional; unspent entry notional remains cash; recovered WETH uses the last Chainlink round available by exit block and timestamp",
      entryFailurePolicy: "pre-position market rejection is a resolved zero-return no-trade; provider/setup and ambiguous post-buy failures remain explicit unresolved outcomes",
      missingExitBlockPolicy: "zero exit proceeds when no block occurs within the frozen exit scheduling tolerance",
      executionFailurePolicy: "sell/approval/zero-output/deployment failures receive zero proceeds; provider and measurement failures remain unresolved",
      gasPolicy: "gross before gas; no profitability claim is valid until historical transaction costs are deducted",
      scopeCaveat: "execution cohort only; leader regime, signal eligibility, risk vetoes, and prospective shadow evidence are not applied",
    },
    outcomes,
    summaries,
  };
}

export function main(): void {
  const entryManifestPath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-usd25.json");
  const entryReportPath = resolve(process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-entry-report.json");
  const exitManifestPath = resolve(process.argv[4] ?? "data/oracle/cohort-v1/profitability-usd25-exits.json");
  const exitReportPath = resolve(process.argv[5] ?? "data/oracle/cohort-v1/profitability-usd25-exit-report.json");
  const pricingPath = resolve(process.argv[6] ?? "data/research/pricing.sqlite");
  const outputPath = resolve(process.argv[7] ?? "data/oracle/cohort-v1/profitability-usd25-results.json");
  const entryManifest = parseOracleManifest(JSON.parse(readFileSync(entryManifestPath, "utf8")) as unknown);
  const exitManifest = parseOracleExitManifest(JSON.parse(readFileSync(exitManifestPath, "utf8")) as unknown);
  const entryReport = JSON.parse(readFileSync(entryReportPath, "utf8")) as OracleReport;
  const exitReport = JSON.parse(readFileSync(exitReportPath, "utf8")) as OracleExitReport;
  const priceStore = new ChainlinkPriceStore(pricingPath);
  try {
    const blockHorizons = process.env.ORACLE_COHORT_BLOCK_HORIZONS?.split(",").map((part) => {
      const delayBlocks = Number(part.trim());
      if (!Number.isSafeInteger(delayBlocks) || delayBlocks <= 0) throw new Error("ORACLE_COHORT_BLOCK_HORIZONS must contain positive integers");
      return { key: `b${delayBlocks}`, delayBlocks };
    });
    const report = buildCohortUsdReport({
      entryManifest,
      entryReport,
      exitManifest,
      exitReport,
      priceStore,
      maximumPriceAgeSeconds: Number(process.env.ORACLE_PRICE_MAX_AGE_SECONDS ?? "3600"),
      ...(blockHorizons === undefined ? {} : { horizons: blockHorizons }),
    });
    writeJsonAtomic(outputPath, report);
    console.log(JSON.stringify({ outputPath, outcomes: report.outcomes.length, summary: report.summaries.all }, null, 2));
  } finally {
    priceStore.close();
  }
}

if (process.argv[1]?.endsWith("/oracle/build-cohort-results.js")) main();
