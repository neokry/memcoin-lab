import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import type { GasAdjustedOutcome, GasAdjustedReport } from "../oracle/apply-gas-costs.js";
import type { CohortSearcherFeatures, SearcherActivityAnalysis } from "./analyze-searcher-activity.js";
import type { SearcherTransferReconciliationReport } from "./reconcile-searcher-transfers.js";

export type ChronologicalSearcherRule =
  | "all"
  | "any_candidate"
  | "positive_100"
  | "positive_500_2pct"
  | "crowded_2_candidates"
  | "veto_any_candidate"
  | "veto_positive_100";

export interface ChronologicalEntityReputation {
  readonly address: Address;
  readonly firstBuyBlock: number;
  readonly priorClosedEpisodes: number;
  readonly priorWinningEpisodes: number;
  readonly priorNetPnlRaw: string;
  readonly priorCapitalRaw: string;
  readonly priorReturnBps: number | null;
}

export interface ChronologicalSearcherCase {
  readonly caseId: string;
  readonly split: CohortSearcherFeatures["split"];
  readonly ammVersion: CohortSearcherFeatures["ammVersion"];
  readonly poolAddress: Address;
  readonly decisionBlock: number;
  readonly reputations: readonly ChronologicalEntityReputation[];
  readonly matches: Readonly<Record<ChronologicalSearcherRule, boolean>>;
}

export interface ChronologicalStrategySummary {
  readonly selectedCases: number;
  readonly outcomes: number;
  readonly unresolvedOutcomes: number;
  readonly conservativeTotalNetPnlUsdE8: string;
  readonly conservativeMeanNetReturnBps: number | null;
  readonly conservativeMedianNetReturnBps: number | null;
  readonly conservativeMeanReturnCi95Bps: readonly [number, number] | null;
  readonly bootstrapProbabilityMeanPositiveBps: number | null;
  readonly maximumNetReturnBps: number | null;
  readonly leaveBestOutMeanNetReturnBps: number | null;
  readonly topWinnerShareBps: number | null;
}

export interface MatchedControlSummary {
  readonly treatmentRule: ChronologicalSearcherRule;
  readonly horizonKey: string;
  readonly eligibleTreatedCases: number;
  readonly matchedPairs: number;
  readonly conservativeTreatedMeanReturnBps: number | null;
  readonly conservativeControlMeanReturnBps: number | null;
  readonly meanReturnDifferenceBps: number | null;
  readonly medianReturnDifferenceBps: number | null;
  readonly totalNetPnlDifferenceUsdE8: string;
}

export interface ChronologicalSearcherEvaluation {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly status: "development_exploratory";
  readonly methodology: {
    readonly identity: string;
    readonly chronology: string;
    readonly rules: Readonly<Record<ChronologicalSearcherRule, string>>;
    readonly matching: string;
    readonly uncertainty: string;
    readonly caveat: string;
  };
  readonly sourceDatabasePath: string;
  readonly sourceActivityPath: string;
  readonly sourceTransferPath: string;
  readonly sourceOutcomePath: string;
  readonly cases: readonly ChronologicalSearcherCase[];
  readonly summaries: Readonly<Record<string, ChronologicalStrategySummary>>;
  readonly matchedControls: readonly MatchedControlSummary[];
}

interface PresenceRow {
  readonly event_recipient: string;
  readonly first_buy_block: number;
}

interface PoolRow {
  readonly token_address: string;
}

const RULE_DESCRIPTIONS: Readonly<Record<ChronologicalSearcherRule, string>> = {
  all: "All exact fixed-$25 cohort cases.",
  any_candidate: "At least one of the five deeply reconciled direct-address candidates bought by the decision block.",
  positive_100: "A present candidate had at least 100 fully closed prior episodes and positive cumulative after-gas PnL.",
  positive_500_2pct: "A present candidate had at least 500 fully closed prior episodes and at least a 2% cumulative after-gas return.",
  crowded_2_candidates: "At least two reconciled candidates bought by the decision block.",
  veto_any_candidate: "No reconciled candidate bought by the decision block.",
  veto_positive_100: "No present candidate met the positive-100-episode rule.",
};

const TREATMENT_RULES: readonly ChronologicalSearcherRule[] = [
  "any_candidate", "positive_100", "positive_500_2pct", "crowded_2_candidates",
];

export function evaluateChronologicalSearchers(input: {
  readonly databasePath: string;
  readonly activity: SearcherActivityAnalysis;
  readonly activityPath: string;
  readonly transfers: SearcherTransferReconciliationReport;
  readonly transferPath: string;
  readonly outcomes: GasAdjustedReport;
  readonly outcomePath: string;
  readonly bootstrapSamples?: number;
}): ChronologicalSearcherEvaluation {
  const databasePath = resolve(input.databasePath);
  assertCaseIdentity(input.activity, input.outcomes);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const cases = buildChronologicalCases(database, input.activity, input.transfers);
  database.close();
  const horizons = [...new Set(input.outcomes.outcomes.map((row) => row.horizonKey))].sort();
  const splits = [...new Set(cases.map((row) => row.split))].sort();
  const summaries: Record<string, ChronologicalStrategySummary> = {};
  const bootstrapSamples = input.bootstrapSamples ?? 2_000;
  for (const rule of Object.keys(RULE_DESCRIPTIONS) as ChronologicalSearcherRule[]) {
    for (const horizon of horizons) {
      const allCases = cases.filter((row) => row.matches[rule]);
      summaries[`${rule}:all:${horizon}`] = summarize(
        outcomesForCases(input.outcomes, allCases, horizon),
        bootstrapSamples,
        `${rule}:all:${horizon}`,
      );
      for (const split of splits) {
        const splitCases = allCases.filter((row) => row.split === split);
        summaries[`${rule}:${split}:${horizon}`] = summarize(
          outcomesForCases(input.outcomes, splitCases, horizon),
          bootstrapSamples,
          `${rule}:${split}:${horizon}`,
        );
      }
    }
  }
  const matchedControls = TREATMENT_RULES.flatMap((rule) => {
    const matched = matchControls(cases, rule, input.activity.cohort);
    return horizons.map((horizon) => summarizeMatchedControls(rule, horizon, matched.eligibleTreatedCases, matched.pairs, input.outcomes));
  });
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    status: "development_exploratory",
    methodology: {
      identity: "The entity universe is the five direct-address candidates with complete transfer reconciliation; presence is an exact indexed buy by the cohort decision block.",
      chronology: "At decision block t, reputation includes only self-financed inventory episodes closed strictly before t. Current-pool episodes and all still-open episodes are excluded.",
      rules: RULE_DESCRIPTIONS,
      matching: "Greedy one-to-one controls require the same chronological split and AMM, then minimize a fixed distance over log buyer breadth, log maximum prior pools, and decision-block era. Outcomes are never used for matching.",
      uncertainty: `Deterministic ${bootstrapSamples}-sample percentile intervals resample whole conservative case returns with replacement; unresolved outcomes are -100%.`,
      caveat: "The five-address universe and 300-case cohort were selected and inspected using full-period data. Chronological reputation removes outcome leakage inside each address, but global entity selection remains future-exposed; results can reject hypotheses, not confirm production alpha.",
    },
    sourceDatabasePath: databasePath,
    sourceActivityPath: resolve(input.activityPath),
    sourceTransferPath: resolve(input.transferPath),
    sourceOutcomePath: resolve(input.outcomePath),
    cases,
    summaries,
    matchedControls,
  };
}

function buildChronologicalCases(
  database: DatabaseSync,
  activity: SearcherActivityAnalysis,
  transfers: SearcherTransferReconciliationReport,
): ChronologicalSearcherCase[] {
  const addresses = transfers.profiles.map((row) => row.address);
  if (addresses.length === 0) throw new Error("Transfer report contains no searcher profiles");
  const placeholders = addresses.map(() => "?").join(", ");
  const presence = database.prepare(`
    SELECT event_recipient, MIN(block_number) AS first_buy_block
    FROM swaps
    WHERE pool_address = ? AND side = 'buy' AND block_number <= ?
      AND event_recipient IN (${placeholders})
    GROUP BY event_recipient
  `);
  const poolToken = database.prepare("SELECT token_address FROM pools WHERE pool_address = ?");
  return activity.cohort.map((feature): ChronologicalSearcherCase => {
    const pool = poolToken.get(feature.poolAddress.toLowerCase()) as PoolRow | undefined;
    if (pool === undefined) throw new Error(`Missing indexed pool ${feature.poolAddress}`);
    const rows = presence.all(
      feature.poolAddress.toLowerCase(), feature.decisionBlock, ...addresses.map((address) => address.toLowerCase()),
    ) as unknown as PresenceRow[];
    const reputations = rows.map((row): ChronologicalEntityReputation => {
      const profile = transfers.profiles.find((candidate) => candidate.address.toLowerCase() === row.event_recipient);
      if (profile === undefined) throw new Error(`Missing transfer profile ${row.event_recipient}`);
      const episodes = profile.tokens
        .filter((token) => token.tokenAddress.toLowerCase() !== pool.token_address)
        .flatMap((token) => token.closedEpisodes)
        .filter((episode) => episode.closedBlock < feature.decisionBlock);
      const pnl = episodes.reduce((sum, episode) => sum + BigInt(episode.netPnlRaw), 0n);
      const capital = episodes.reduce((sum, episode) =>
        sum + BigInt(episode.quoteSpentRaw) + BigInt(episode.allocatedSwapGasWeiRaw), 0n);
      return {
        address: profile.address,
        firstBuyBlock: Number(row.first_buy_block),
        priorClosedEpisodes: episodes.length,
        priorWinningEpisodes: episodes.filter((episode) => BigInt(episode.netPnlRaw) > 0n).length,
        priorNetPnlRaw: pnl.toString(),
        priorCapitalRaw: capital.toString(),
        priorReturnBps: capital === 0n ? null : Number(pnl * 10_000n / capital),
      };
    }).sort((left, right) => right.priorClosedEpisodes - left.priorClosedEpisodes || left.address.localeCompare(right.address));
    const anyPositive100 = reputations.some((row) => row.priorClosedEpisodes >= 100 && BigInt(row.priorNetPnlRaw) > 0n);
    const anyPositive500 = reputations.some((row) => row.priorClosedEpisodes >= 500 && (row.priorReturnBps ?? -Infinity) >= 200);
    const matches: Record<ChronologicalSearcherRule, boolean> = {
      all: true,
      any_candidate: reputations.length > 0,
      positive_100: anyPositive100,
      positive_500_2pct: anyPositive500,
      crowded_2_candidates: reputations.length >= 2,
      veto_any_candidate: reputations.length === 0,
      veto_positive_100: !anyPositive100,
    };
    return {
      caseId: feature.caseId,
      split: feature.split,
      ammVersion: feature.ammVersion,
      poolAddress: feature.poolAddress,
      decisionBlock: feature.decisionBlock,
      reputations,
      matches,
    };
  });
}

function summarize(
  outcomes: readonly GasAdjustedOutcome[],
  bootstrapSamples: number,
  seed: string,
): ChronologicalStrategySummary {
  const returns = outcomes.map((row) => row.netReturnBps ?? -10_000).sort((left, right) => left - right);
  const pnl = outcomes.map((row) => row.netPnlUsdE8 === null ? -BigInt(row.requestedUsdE8) : BigInt(row.netPnlUsdE8));
  const positivePnl = pnl.filter((value) => value > 0n);
  const positiveTotal = positivePnl.reduce((sum, value) => sum + value, 0n);
  const topWinner = positivePnl.reduce((maximum, value) => value > maximum ? value : maximum, 0n);
  const leaveBest = returns.length <= 1 ? null : mean(returns.slice(0, -1));
  const bootstrap = bootstrapMean(returns, bootstrapSamples, seed);
  return {
    selectedCases: outcomes.length,
    outcomes: outcomes.length,
    unresolvedOutcomes: outcomes.filter((row) => row.netReturnBps === null).length,
    conservativeTotalNetPnlUsdE8: pnl.reduce((sum, value) => sum + value, 0n).toString(),
    conservativeMeanNetReturnBps: mean(returns),
    conservativeMedianNetReturnBps: median(returns),
    conservativeMeanReturnCi95Bps: bootstrap?.interval ?? null,
    bootstrapProbabilityMeanPositiveBps: bootstrap?.positiveProbabilityBps ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
    leaveBestOutMeanNetReturnBps: leaveBest,
    topWinnerShareBps: positiveTotal === 0n ? null : Number(topWinner * 10_000n / positiveTotal),
  };
}

function matchControls(
  cases: readonly ChronologicalSearcherCase[],
  rule: ChronologicalSearcherRule,
  activity: readonly CohortSearcherFeatures[],
): {
  readonly eligibleTreatedCases: number;
  readonly pairs: Array<readonly [ChronologicalSearcherCase, ChronologicalSearcherCase]>;
} {
  const features = new Map(cases.map((row) => [row.caseId, row]));
  const source = new Map(activity.map((row) => [row.caseId, row]));
  if (source.size !== features.size) throw new Error("Chronological matching feature state is incomplete");
  const treated = cases.filter((row) => row.matches[rule]).sort((left, right) => left.decisionBlock - right.decisionBlock || left.caseId.localeCompare(right.caseId));
  const available = new Set(cases.filter((row) => !row.matches[rule]).map((row) => row.caseId));
  const pairs: Array<readonly [ChronologicalSearcherCase, ChronologicalSearcherCase]> = [];
  for (const row of treated) {
    const rowFeature = source.get(row.caseId)!;
    const candidates = cases.filter((control) => available.has(control.caseId) && control.split === row.split && control.ammVersion === row.ammVersion);
    const selected = candidates.sort((left, right) => {
      const distance = matchDistance(rowFeature, source.get(left.caseId)!);
      const otherDistance = matchDistance(rowFeature, source.get(right.caseId)!);
      return distance - otherDistance || left.caseId.localeCompare(right.caseId);
    })[0];
    if (selected === undefined) continue;
    available.delete(selected.caseId);
    pairs.push([row, selected]);
  }
  return { eligibleTreatedCases: treated.length, pairs };
}

function summarizeMatchedControls(
  rule: ChronologicalSearcherRule,
  horizon: string,
  eligibleTreatedCases: number,
  pairs: readonly (readonly [ChronologicalSearcherCase, ChronologicalSearcherCase])[],
  outcomes: GasAdjustedReport,
): MatchedControlSummary {
  const byKey = new Map(outcomes.outcomes.map((row) => [`${row.entryCaseId}:${row.horizonKey}`, row]));
  const rows = pairs.flatMap(([treated, control]) => {
    const treatedOutcome = byKey.get(`${treated.caseId}:${horizon}`);
    const controlOutcome = byKey.get(`${control.caseId}:${horizon}`);
    return treatedOutcome === undefined || controlOutcome === undefined ? [] : [{ treatedOutcome, controlOutcome }];
  });
  const treatedReturns = rows.map(({ treatedOutcome }) => treatedOutcome.netReturnBps ?? -10_000);
  const controlReturns = rows.map(({ controlOutcome }) => controlOutcome.netReturnBps ?? -10_000);
  const differences = rows.map(({ treatedOutcome, controlOutcome }) =>
    (treatedOutcome.netReturnBps ?? -10_000) - (controlOutcome.netReturnBps ?? -10_000)).sort((left, right) => left - right);
  const pnlDifference = rows.reduce((sum, { treatedOutcome, controlOutcome }) => {
    const treatedPnl = treatedOutcome.netPnlUsdE8 === null ? -BigInt(treatedOutcome.requestedUsdE8) : BigInt(treatedOutcome.netPnlUsdE8);
    const controlPnl = controlOutcome.netPnlUsdE8 === null ? -BigInt(controlOutcome.requestedUsdE8) : BigInt(controlOutcome.netPnlUsdE8);
    return sum + treatedPnl - controlPnl;
  }, 0n);
  return {
    treatmentRule: rule,
    horizonKey: horizon,
    eligibleTreatedCases,
    matchedPairs: rows.length,
    conservativeTreatedMeanReturnBps: mean(treatedReturns),
    conservativeControlMeanReturnBps: mean(controlReturns),
    meanReturnDifferenceBps: mean(differences),
    medianReturnDifferenceBps: median(differences),
    totalNetPnlDifferenceUsdE8: pnlDifference.toString(),
  };
}

function matchDistance(left: CohortSearcherFeatures, right: CohortSearcherFeatures): number {
  return Math.abs(Math.log1p(left.uniqueBuyerRecipientsBeforeDecision) - Math.log1p(right.uniqueBuyerRecipientsBeforeDecision)) * 1_000 +
    Math.abs(Math.log1p(left.maximumPriorEarlyPools) - Math.log1p(right.maximumPriorEarlyPools)) * 500 +
    Math.abs(left.decisionBlock - right.decisionBlock) / 10_000;
}

function outcomesForCases(
  report: GasAdjustedReport,
  cases: readonly ChronologicalSearcherCase[],
  horizon: string,
): GasAdjustedOutcome[] {
  const ids = new Set(cases.map((row) => row.caseId));
  return report.outcomes.filter((row) => ids.has(row.entryCaseId) && row.horizonKey === horizon);
}

function assertCaseIdentity(activity: SearcherActivityAnalysis, outcomes: GasAdjustedReport): void {
  const features = new Set(activity.cohort.map((row) => row.caseId));
  const outcomeIds = new Set(outcomes.outcomes.map((row) => row.entryCaseId));
  if (features.size !== activity.cohort.length || features.size !== outcomeIds.size ||
      [...features].some((caseId) => !outcomeIds.has(caseId))) {
    throw new Error("Chronological searcher feature/outcome identity mismatch");
  }
}

function bootstrapMean(values: readonly number[], samples: number, seed: string): {
  readonly interval: readonly [number, number];
  readonly positiveProbabilityBps: number;
} | null {
  if (values.length === 0 || samples <= 0) return null;
  const random = mulberry32(hashSeed(seed));
  const means: number[] = [];
  let positive = 0;
  for (let sample = 0; sample < samples; sample += 1) {
    let sum = 0;
    for (let index = 0; index < values.length; index += 1) sum += values[Math.floor(random() * values.length)]!;
    const value = sum / values.length;
    means.push(value);
    if (value > 0) positive += 1;
  }
  means.sort((left, right) => left - right);
  return {
    interval: [Math.trunc(percentile(means, 0.025)), Math.trunc(percentile(means, 0.975))],
    positiveProbabilityBps: Math.floor(positive * 10_000 / samples),
  };
}

function hashSeed(value: string): number {
  let hash = 2_166_136_261;
  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let value = seed;
  return () => {
    value += 0x6d2b79f5;
    let result = value;
    result = Math.imul(result ^ result >>> 15, result | 1);
    result ^= result + Math.imul(result ^ result >>> 7, result | 61);
    return ((result ^ result >>> 14) >>> 0) / 4_294_967_296;
  };
}

function percentile(sorted: readonly number[], probability: number): number {
  const index = (sorted.length - 1) * probability;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower]!;
  const fraction = index - lower;
  return sorted[lower]! * (1 - fraction) + sorted[upper]! * fraction;
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.trunc(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const values = [...sorted].sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle]! : Math.trunc((values[middle - 1]! + values[middle]!) / 2);
}

function main(): void {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const activityPath = process.argv[3] ?? "data/research/searcher-activity-analysis.json";
  const transferPath = process.argv[4] ?? "data/research/searcher-transfer-reconciliation.json";
  const outcomePath = process.argv[5] ?? "data/oracle/cohort-v1/profitability-usd25-after-gas-300-price-age-6h-sensitivity.json";
  const outputPath = process.argv[6] ?? "data/research/searcher-chronological-evaluation.json";
  const report = evaluateChronologicalSearchers({
    databasePath,
    activity: JSON.parse(readFileSync(resolve(activityPath), "utf8")) as SearcherActivityAnalysis,
    activityPath,
    transfers: JSON.parse(readFileSync(resolve(transferPath), "utf8")) as SearcherTransferReconciliationReport,
    transferPath,
    outcomes: JSON.parse(readFileSync(resolve(outcomePath), "utf8")) as GasAdjustedReport,
    outcomePath,
    bootstrapSamples: Number(process.env.SEARCHER_BOOTSTRAP_SAMPLES ?? "2000"),
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    cases: report.cases.length,
    summaries: Object.fromEntries(Object.entries(report.summaries).filter(([key]) => key.includes(":all:h1"))),
    matchedControls: report.matchedControls.filter((row) => row.horizonKey === "h1"),
  }, null, 2));
}

if (process.argv[1]?.endsWith("/evaluate-chronological-searchers.js")) main();
