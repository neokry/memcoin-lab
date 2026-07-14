import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import type { GasAdjustedOutcome, GasAdjustedReport } from "../oracle/apply-gas-costs.js";
import type { CohortSearcherFeatures, SearcherActivityAnalysis } from "./analyze-searcher-activity.js";

export type SearcherStrategyKey = "all" | "any_prior3" | "any_prior10";

export interface SearcherStrategySummary {
  readonly selectedCases: number;
  readonly outcomes: number;
  readonly resolvedOutcomes: number;
  readonly unresolvedOutcomes: number;
  readonly profitableOutcomes: number;
  readonly totalNetPnlUsdE8: string;
  readonly conservativeTotalNetPnlUsdE8: string;
  readonly meanNetReturnBps: number | null;
  readonly conservativeMeanNetReturnBps: number | null;
  readonly medianNetReturnBps: number | null;
  readonly minimumNetReturnBps: number | null;
  readonly maximumNetReturnBps: number | null;
  readonly leaveBestOutMeanNetReturnBps: number | null;
  readonly topWinnerShareBps: number | null;
}

export interface SearcherStrategyEvaluation {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly status: "development_exploratory";
  readonly methodology: {
    readonly strategies: Readonly<Record<SearcherStrategyKey, string>>;
    readonly chronology: string;
    readonly execution: string;
    readonly unresolvedSensitivity: string;
    readonly caveat: string;
  };
  readonly sourceAnalysisPath: string;
  readonly sourceOutcomePath: string;
  readonly coverage: {
    readonly featureCases: number;
    readonly outcomeCases: number;
    readonly matchedCases: number;
    readonly horizons: readonly string[];
  };
  readonly summaries: Readonly<Record<string, SearcherStrategySummary>>;
}

const STRATEGIES: Readonly<Record<SearcherStrategyKey, (row: CohortSearcherFeatures) => boolean>> = {
  all: () => true,
  any_prior3: (row) => row.recurringRecipientCount3 > 0,
  any_prior10: (row) => row.recurringRecipientCount10 > 0,
};

export function evaluateSearcherStrategies(input: {
  readonly analysis: SearcherActivityAnalysis;
  readonly outcomes: GasAdjustedReport;
  readonly analysisPath: string;
  readonly outcomePath: string;
}): SearcherStrategyEvaluation {
  const features = new Map(input.analysis.cohort.map((row) => [row.caseId, row]));
  if (features.size !== input.analysis.cohort.length) throw new Error("Searcher analysis contains duplicate case IDs");
  const outcomeCaseIds = new Set(input.outcomes.outcomes.map((row) => row.entryCaseId));
  const missingFeatures = [...outcomeCaseIds].filter((caseId) => !features.has(caseId));
  const missingOutcomes = [...features.keys()].filter((caseId) => !outcomeCaseIds.has(caseId));
  if (missingFeatures.length > 0 || missingOutcomes.length > 0) {
    throw new Error(`Feature/outcome identity mismatch: missing features=${missingFeatures.length}, missing outcomes=${missingOutcomes.length}`);
  }
  const horizons = [...new Set(input.outcomes.outcomes.map((row) => row.horizonKey))].sort();
  const splits = [...new Set(input.analysis.cohort.map((row) => row.split))].sort();
  const summaries: Record<string, SearcherStrategySummary> = {};
  for (const [strategy, predicate] of Object.entries(STRATEGIES) as [SearcherStrategyKey, (row: CohortSearcherFeatures) => boolean][]) {
    const selected = new Set(input.analysis.cohort.filter(predicate).map((row) => row.caseId));
    for (const horizon of horizons) {
      const rows = input.outcomes.outcomes.filter((row) => selected.has(row.entryCaseId) && row.horizonKey === horizon);
      summaries[`${strategy}:all:${horizon}`] = summarize(rows, selected.size);
      for (const split of splits) {
        const splitCases = input.analysis.cohort.filter((row) => selected.has(row.caseId) && row.split === split).length;
        summaries[`${strategy}:${split}:${horizon}`] = summarize(rows.filter((row) => row.split === split), splitCases);
      }
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    status: "development_exploratory",
    methodology: {
      strategies: {
        all: "All exact-replay cohort cases.",
        any_prior3: "At least one indexed recipient bought before the decision and had early buys in at least three other pools strictly before that block.",
        any_prior10: "The same rule with at least ten prior early pools.",
      },
      chronology: "Activity features use only transactions mined before each simulated decision; current-pool activity is excluded from prior history.",
      execution: "Returns and PnL come from exact fixed-$25 entry/exit replay with historical gas and failed market exits retained as losses.",
      unresolvedSensitivity: "The conservative view assigns each unresolved outcome a loss equal to its full requested notional; resolved outcomes retain exact net PnL.",
      caveat: "The 300-case cohort has been exposed during development. These summaries generate or reject hypotheses but cannot confirm production profitability.",
    },
    sourceAnalysisPath: resolve(input.analysisPath),
    sourceOutcomePath: resolve(input.outcomePath),
    coverage: {
      featureCases: features.size,
      outcomeCases: outcomeCaseIds.size,
      matchedCases: features.size,
      horizons,
    },
    summaries,
  };
}

function summarize(outcomes: readonly GasAdjustedOutcome[], selectedCases: number): SearcherStrategySummary {
  const resolved = outcomes.filter((row): row is GasAdjustedOutcome & { netPnlUsdE8: string; netReturnBps: number } =>
    row.netPnlUsdE8 !== null && row.netReturnBps !== null);
  const returns = resolved.map((row) => row.netReturnBps).sort((left, right) => left - right);
  const pnl = resolved.map((row) => BigInt(row.netPnlUsdE8));
  const total = pnl.reduce((sum, value) => sum + value, 0n);
  const conservativeTotal = outcomes.reduce((sum, row) =>
    sum + (row.netPnlUsdE8 === null ? -BigInt(row.requestedUsdE8) : BigInt(row.netPnlUsdE8)), 0n);
  const conservativeReturns = outcomes.map((row) => row.netReturnBps ?? -10_000);
  const positive = pnl.filter((value) => value > 0n);
  const positiveTotal = positive.reduce((sum, value) => sum + value, 0n);
  const topWinner = positive.reduce((maximum, value) => value > maximum ? value : maximum, 0n);
  const bestIndex = returns.length === 0 ? -1 : returns.length - 1;
  const leaveBest = bestIndex <= 0 ? null : Math.trunc(returns.slice(0, bestIndex).reduce((sum, value) => sum + value, 0) / bestIndex);
  return {
    selectedCases,
    outcomes: outcomes.length,
    resolvedOutcomes: resolved.length,
    unresolvedOutcomes: outcomes.length - resolved.length,
    profitableOutcomes: positive.length,
    totalNetPnlUsdE8: total.toString(),
    conservativeTotalNetPnlUsdE8: conservativeTotal.toString(),
    meanNetReturnBps: mean(returns),
    conservativeMeanNetReturnBps: mean(conservativeReturns),
    medianNetReturnBps: median(returns),
    minimumNetReturnBps: returns[0] ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
    leaveBestOutMeanNetReturnBps: leaveBest,
    topWinnerShareBps: positiveTotal === 0n ? null : Number(topWinner * 10_000n / positiveTotal),
  };
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.trunc(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function main(): void {
  const analysisPath = process.argv[2] ?? "data/research/searcher-activity-analysis.json";
  const outcomePath = process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-after-gas-300-price-age-6h-sensitivity.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-strategy-evaluation.json";
  const report = evaluateSearcherStrategies({
    analysis: JSON.parse(readFileSync(resolve(analysisPath), "utf8")) as SearcherActivityAnalysis,
    outcomes: JSON.parse(readFileSync(resolve(outcomePath), "utf8")) as GasAdjustedReport,
    analysisPath,
    outcomePath,
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({ outputPath: resolve(outputPath), coverage: report.coverage, summaries: report.summaries }, null, 2));
}

if (process.argv[1]?.endsWith("/evaluate-searcher-strategies.js")) main();
