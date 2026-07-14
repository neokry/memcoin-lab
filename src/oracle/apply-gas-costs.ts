import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import { wethWeiToUsdE8 } from "../pricing/chainlink.js";
import type { CohortUsdOutcome, CohortUsdReport } from "./build-cohort-results.js";
import type { BlockFeeIndex } from "./index-block-fees.js";
import type { OracleExitReport, OracleReport, OracleTransactionResult } from "./types.js";

export interface GasAdjustedOutcome extends CohortUsdOutcome {
  readonly entryGasUsed: string;
  readonly exitGasUsed: string;
  readonly entryEffectiveGasPriceWei: string;
  readonly exitEffectiveGasPriceWei: string | null;
  readonly entryGasCostUsdE8: string;
  readonly exitGasCostUsdE8: string;
  readonly totalGasCostUsdE8: string;
  readonly netPnlUsdE8: string | null;
  readonly netReturnBps: number | null;
}

interface GasSummary {
  readonly outcomeCount: number;
  readonly resolvedOutcomeCount: number;
  readonly totalGasCostUsdE8: string;
  readonly totalNetPnlUsdE8: string;
  readonly meanNetReturnBps: number | null;
  readonly medianNetReturnBps: number | null;
  readonly minimumNetReturnBps: number | null;
  readonly maximumNetReturnBps: number | null;
}

export interface GasAdjustedReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly effectiveGasPriceMultiplierBps: number;
  readonly methodology: string;
  readonly outcomes: readonly GasAdjustedOutcome[];
  readonly summaries: Readonly<Record<string, GasSummary>>;
}

function gasUsed(transactions: readonly OracleTransactionResult[], stages: ReadonlySet<string>): bigint {
  return transactions.reduce((total, transaction) => {
    if (!stages.has(transaction.stage) || transaction.gasUsed === null || !transaction.submitted) return total;
    return total + BigInt(transaction.gasUsed);
  }, 0n);
}

function adjustedGasPrice(baseFee: bigint, multiplierBps: number): bigint {
  return (baseFee * BigInt(multiplierBps) + 9_999n) / 10_000n;
}

function signedBps(value: bigint, denominator: bigint): number {
  const result = value * 10_000n / denominator;
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Gas-adjusted return exceeds safe integer range");
  return Number(result);
}

function summarize(outcomes: readonly GasAdjustedOutcome[]): GasSummary {
  const resolved = outcomes.filter((outcome) => outcome.netPnlUsdE8 !== null && outcome.netReturnBps !== null);
  const returns = resolved.map((outcome) => outcome.netReturnBps as number).sort((left, right) => left - right);
  const middle = Math.floor(returns.length / 2);
  return {
    outcomeCount: outcomes.length,
    resolvedOutcomeCount: resolved.length,
    totalGasCostUsdE8: outcomes.reduce((total, outcome) => total + BigInt(outcome.totalGasCostUsdE8), 0n).toString(),
    totalNetPnlUsdE8: resolved.reduce((total, outcome) => total + BigInt(outcome.netPnlUsdE8 as string), 0n).toString(),
    meanNetReturnBps: returns.length === 0 ? null : Math.trunc(returns.reduce((total, value) => total + value, 0) / returns.length),
    medianNetReturnBps: returns.length === 0 ? null : returns.length % 2 === 1 ? returns[middle]! : Math.trunc((returns[middle - 1]! + returns[middle]!) / 2),
    minimumNetReturnBps: returns[0] ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
  };
}

export function applyGasCosts(input: {
  readonly cohort: CohortUsdReport;
  readonly entryReport: OracleReport;
  readonly exitReport: OracleExitReport;
  readonly blockFees: BlockFeeIndex;
  readonly effectiveGasPriceMultiplierBps: number;
}): GasAdjustedReport {
  if (!Number.isSafeInteger(input.effectiveGasPriceMultiplierBps) || input.effectiveGasPriceMultiplierBps < 10_000) {
    throw new RangeError("effectiveGasPriceMultiplierBps must be an integer at least 10000");
  }
  const fees = new Map(input.blockFees.blocks.map((sample) => [sample.blockNumber, BigInt(sample.baseFeePerGasWei)]));
  const entries = new Map(input.entryReport.results.map((result) => [result.input.caseId, result]));
  const exits = new Map(input.exitReport.results.map((result) => [result.input.caseId, result]));
  const outcomes = input.cohort.outcomes.map((outcome): GasAdjustedOutcome => {
    const entry = entries.get(outcome.entryCaseId);
    if (entry === undefined) throw new Error(`Missing entry result ${outcome.entryCaseId}`);
    const entryBaseFee = fees.get(entry.input.blockNumber);
    if (entryBaseFee === undefined) throw new Error(`Missing entry block fee ${entry.input.blockNumber}`);
    const entryPrice = entry.input.selection?.chainlinkAnswerE8;
    if (entryPrice === undefined) throw new Error(`Missing entry USD price ${outcome.entryCaseId}`);
    const entryUnits = gasUsed(entry.transactions, new Set(["approve_quote", "buy"]));
    const entryEffective = adjustedGasPrice(entryBaseFee, input.effectiveGasPriceMultiplierBps);
    const entryGasUsd = wethWeiToUsdE8(entryUnits * entryEffective, BigInt(entryPrice));
    const exit = outcome.exitCaseId === null ? undefined : exits.get(outcome.exitCaseId);
    const exitUnits = exit === undefined ? 0n : gasUsed(exit.transactions, new Set(["approve_token", "sell"]));
    let exitEffective: bigint | null = null;
    let exitGasUsd = 0n;
    if (exit !== undefined) {
      const exitBaseFee = fees.get(exit.input.exitBlockNumber);
      if (exitBaseFee === undefined) throw new Error(`Missing exit block fee ${exit.input.exitBlockNumber}`);
      exitEffective = adjustedGasPrice(exitBaseFee, input.effectiveGasPriceMultiplierBps);
      const exitPrice = outcome.chainlinkAnswerE8;
      if (exitPrice !== null) exitGasUsd = wethWeiToUsdE8(exitUnits * exitEffective, BigInt(exitPrice));
    }
    const totalGas = entryGasUsd + exitGasUsd;
    const grossPnl = outcome.pnlUsdE8 === null ? null : BigInt(outcome.pnlUsdE8);
    const netPnl = grossPnl === null ? null : grossPnl - totalGas;
    return {
      ...outcome,
      entryGasUsed: entryUnits.toString(),
      exitGasUsed: exitUnits.toString(),
      entryEffectiveGasPriceWei: entryEffective.toString(),
      exitEffectiveGasPriceWei: exitEffective?.toString() ?? null,
      entryGasCostUsdE8: entryGasUsd.toString(),
      exitGasCostUsdE8: exitGasUsd.toString(),
      totalGasCostUsdE8: totalGas.toString(),
      netPnlUsdE8: netPnl?.toString() ?? null,
      netReturnBps: netPnl === null ? null : signedBps(netPnl, BigInt(outcome.requestedUsdE8)),
    };
  });
  const summaries: Record<string, GasSummary> = { all: summarize(outcomes) };
  const horizonKeys = [...new Set(outcomes.map((outcome) => outcome.horizonKey))].sort();
  for (const split of ["train", "validation", "test"] as const) {
    for (const horizon of horizonKeys) summaries[`${split}:${horizon}`] = summarize(outcomes.filter((outcome) => outcome.split === split && outcome.horizonKey === horizon));
  }
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    effectiveGasPriceMultiplierBps: input.effectiveGasPriceMultiplierBps,
    methodology: "Entry gas includes quote approval and buy; exit gas includes token approval and attempted sell; effective gas price is historical block base fee times the explicit scenario multiplier",
    outcomes,
    summaries,
  };
}

export function main(): void {
  const cohortPath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-usd25-results-exact-merged-60-price-age-6h-sensitivity.json");
  const entryReportPath = resolve(process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-entry-report.json");
  const exitReportPath = resolve(process.argv[4] ?? "data/oracle/cohort-v1/profitability-usd25-exit-report-exact-merged-60.json");
  const blockFeesPath = resolve(process.argv[5] ?? "data/oracle/cohort-v1/profitability-usd25-block-fees-60.json");
  const outputPath = resolve(process.argv[6] ?? "data/oracle/cohort-v1/profitability-usd25-after-gas-60.json");
  const report = applyGasCosts({
    cohort: JSON.parse(readFileSync(cohortPath, "utf8")) as CohortUsdReport,
    entryReport: JSON.parse(readFileSync(entryReportPath, "utf8")) as OracleReport,
    exitReport: JSON.parse(readFileSync(exitReportPath, "utf8")) as OracleExitReport,
    blockFees: JSON.parse(readFileSync(blockFeesPath, "utf8")) as BlockFeeIndex,
    effectiveGasPriceMultiplierBps: Number(process.env.ORACLE_GAS_PRICE_MULTIPLIER_BPS ?? "20000"),
  });
  writeJsonAtomic(outputPath, report);
  console.log(JSON.stringify({ outputPath, summary: report.summaries.all }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/apply-gas-costs.js")) main();
