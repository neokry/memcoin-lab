import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  summarizeEpisodes,
  type EpisodeSummary,
  type SearcherEdgeEpisode,
  type SearcherEdgeReport,
} from "./analyze-searcher-edge.js";

const MARKET_FEATURES = [
  "blocksSincePoolCreation",
  "blocksSinceFirstSwap",
  "priorSwaps",
  "priorBuys",
  "priorSells",
  "priorUniqueRecipients",
  "sameBlockPriorSwaps",
  "candidateSearchersEnteredBefore",
] as const satisfies readonly (keyof SearcherEdgeEpisode)[];

type MarketFeature = typeof MARKET_FEATURES[number];
type Direction = "lte" | "gte";

export interface EdgeRule {
  readonly feature: MarketFeature;
  readonly direction: Direction;
  readonly threshold: number;
}

interface SplitRows {
  readonly development: readonly SearcherEdgeEpisode[];
  readonly validation: readonly SearcherEdgeEpisode[];
  readonly test: readonly SearcherEdgeEpisode[];
  readonly developmentCutoffBlock: number;
  readonly validationCutoffBlock: number;
  readonly excludedByEmbargo: number;
  readonly excludedSeenToken: number;
}

interface RuleEvaluation {
  readonly summary: EpisodeSummary;
  readonly complement: EpisodeSummary;
  readonly deltaCapitalReturnBps: number;
  readonly chronologicalTercileCapitalReturnBps: readonly number[];
  readonly bootstrap: {
    readonly iterations: number;
    readonly capitalReturnBpsP025: number | null;
    readonly capitalReturnBpsP50: number | null;
    readonly capitalReturnBpsP975: number | null;
    readonly deltaCapitalReturnBpsP025: number | null;
    readonly deltaCapitalReturnBpsP50: number | null;
    readonly deltaCapitalReturnBpsP975: number | null;
  };
}

interface AddressEvaluation {
  readonly address: string;
  readonly split: Omit<SplitRows, "development" | "validation" | "test"> & {
    readonly developmentEpisodes: number;
    readonly validationEpisodes: number;
    readonly testEpisodes: number;
  };
  readonly developmentBaseline: EpisodeSummary;
  readonly selectedRule: EdgeRule | null;
  readonly selectionReason: string;
  readonly development: RuleEvaluation | null;
  readonly validation: RuleEvaluation | null;
  readonly test: RuleEvaluation | null;
}

export interface SearcherEdgeChronologyReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly objective: string;
    readonly split: string;
    readonly selection: string;
    readonly inference: string;
    readonly limitations: string;
  };
  readonly sourcePath: string;
  readonly embargoBlocks: number;
  readonly bootstrapIterations: number;
  readonly addresses: readonly AddressEvaluation[];
}

function numericFeature(row: SearcherEdgeEpisode, feature: MarketFeature): number | null {
  const value = row[feature];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function matches(row: SearcherEdgeEpisode, rule: EdgeRule): boolean {
  const value = numericFeature(row, rule.feature);
  if (value === null) return false;
  return rule.direction === "lte" ? value <= rule.threshold : value >= rule.threshold;
}

function quantile(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) throw new RangeError("Cannot take a quantile of an empty array");
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * probability))]!;
}

function capitalReturnBps(rows: readonly SearcherEdgeEpisode[]): number {
  return summarizeEpisodes(rows).capitalReturnBps;
}

function chronologicalTerciles(rows: readonly SearcherEdgeEpisode[]): readonly number[] {
  const sorted = [...rows].sort((left, right) => left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId));
  return [0, 1, 2].map((index) => {
    const from = Math.floor(sorted.length * index / 3);
    const to = Math.floor(sorted.length * (index + 1) / 3);
    return capitalReturnBps(sorted.slice(from, to));
  });
}

function splitChronologically(rows: readonly SearcherEdgeEpisode[], embargoBlocks: number): SplitRows {
  const sorted = [...rows].sort((left, right) => left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId));
  if (sorted.length < 4) throw new RangeError("At least four episodes are required for chronological splitting");
  const developmentCutoffBlock = sorted[Math.max(0, Math.floor(sorted.length * 0.5) - 1)]!.openedBlock;
  const validationCutoffBlock = sorted[Math.max(0, Math.floor(sorted.length * 0.75) - 1)]!.openedBlock;
  const development = sorted.filter((row) => row.openedBlock <= developmentCutoffBlock);
  const developmentTokens = new Set(development.map((row) => row.tokenAddress.toLowerCase()));
  const validationCandidates = sorted.filter((row) => row.openedBlock > developmentCutoffBlock && row.openedBlock <= validationCutoffBlock);
  const validation = validationCandidates.filter((row) =>
    row.openedBlock > developmentCutoffBlock + embargoBlocks && !developmentTokens.has(row.tokenAddress.toLowerCase()));
  const priorTokens = new Set([...developmentTokens, ...validation.map((row) => row.tokenAddress.toLowerCase())]);
  const testCandidates = sorted.filter((row) => row.openedBlock > validationCutoffBlock);
  const test = testCandidates.filter((row) =>
    row.openedBlock > validationCutoffBlock + embargoBlocks && !priorTokens.has(row.tokenAddress.toLowerCase()));
  const excludedByEmbargo = validationCandidates.filter((row) => row.openedBlock <= developmentCutoffBlock + embargoBlocks).length
    + testCandidates.filter((row) => row.openedBlock <= validationCutoffBlock + embargoBlocks).length;
  const excludedSeenToken = validationCandidates.filter((row) =>
    row.openedBlock > developmentCutoffBlock + embargoBlocks && developmentTokens.has(row.tokenAddress.toLowerCase())).length
    + testCandidates.filter((row) =>
      row.openedBlock > validationCutoffBlock + embargoBlocks && priorTokens.has(row.tokenAddress.toLowerCase())).length;
  return {
    development,
    validation,
    test,
    developmentCutoffBlock,
    validationCutoffBlock,
    excludedByEmbargo,
    excludedSeenToken,
  };
}

function candidateRules(rows: readonly SearcherEdgeEpisode[]): readonly EdgeRule[] {
  const probabilities = [0.1, 0.25, 0.5, 0.75, 0.9] as const;
  const seen = new Set<string>();
  const rules: EdgeRule[] = [];
  for (const feature of MARKET_FEATURES) {
    const values = rows.flatMap((row) => {
      const value = numericFeature(row, feature);
      return value === null ? [] : [value];
    }).sort((left, right) => left - right);
    if (values.length === 0) continue;
    for (const probability of probabilities) {
      const threshold = quantile(values, probability);
      for (const direction of ["lte", "gte"] as const) {
        const key = `${feature}:${direction}:${threshold}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rules.push({ feature, direction, threshold });
      }
    }
  }
  return rules;
}

function selectRule(rows: readonly SearcherEdgeEpisode[]): { readonly rule: EdgeRule | null; readonly reason: string } {
  const baseline = summarizeEpisodes(rows);
  const minimumSupport = Math.max(100, Math.floor(rows.length * 0.1));
  const eligible = candidateRules(rows).flatMap((rule) => {
    const selected = rows.filter((row) => matches(row, rule));
    const complement = rows.filter((row) => !matches(row, rule));
    if (selected.length < minimumSupport || complement.length < minimumSupport) return [];
    const summary = summarizeEpisodes(selected);
    const terciles = chronologicalTerciles(selected);
    if (summary.capitalReturnBps <= baseline.capitalReturnBps) return [];
    if (BigInt(summary.leaveBestOutNetPnlRaw) <= 0n) return [];
    if (terciles.some((value) => value <= 0)) return [];
    return [{ rule, summary, improvement: summary.capitalReturnBps - baseline.capitalReturnBps }];
  }).sort((left, right) => {
    const improvementOrder = right.improvement - left.improvement;
    if (improvementOrder !== 0) return improvementOrder;
    const pnlOrder = BigInt(right.summary.leaveBestOutNetPnlRaw) - BigInt(left.summary.leaveBestOutNetPnlRaw);
    if (pnlOrder !== 0n) return pnlOrder > 0n ? 1 : -1;
    return left.rule.feature.localeCompare(right.rule.feature)
      || left.rule.direction.localeCompare(right.rule.direction)
      || left.rule.threshold - right.rule.threshold;
  });
  if (eligible.length === 0) {
    return { rule: null, reason: `No one-feature causal-state rule passed minimum support ${minimumSupport}, baseline improvement, leave-best-out, and positive development-tercile criteria.` };
  }
  return { rule: eligible[0]!.rule, reason: `Selected on development only from ${candidateRules(rows).length} one-feature threshold rules with minimum support ${minimumSupport}.` };
}

function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

function percentile(values: readonly number[], probability: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * probability))]!;
}

function bootstrap(rows: readonly SearcherEdgeEpisode[], rule: EdgeRule, iterations: number, seed: number): RuleEvaluation["bootstrap"] {
  const byToken = new Map<string, SearcherEdgeEpisode[]>();
  for (const row of rows) {
    const key = row.tokenAddress.toLowerCase();
    const group = byToken.get(key) ?? [];
    group.push(row);
    byToken.set(key, group);
  }
  const groups = [...byToken.values()];
  const random = makeRandom(seed);
  const selectedReturns: number[] = [];
  const deltaReturns: number[] = [];
  for (let iteration = 0; iteration < iterations && groups.length > 0; iteration += 1) {
    const sample: SearcherEdgeEpisode[] = [];
    for (let index = 0; index < groups.length; index += 1) {
      sample.push(...groups[Math.floor(random() * groups.length)]!);
    }
    const selected = sample.filter((row) => matches(row, rule));
    const complement = sample.filter((row) => !matches(row, rule));
    if (selected.length === 0) continue;
    const selectedReturn = capitalReturnBps(selected);
    selectedReturns.push(selectedReturn);
    if (complement.length > 0) deltaReturns.push(selectedReturn - capitalReturnBps(complement));
  }
  return {
    iterations,
    capitalReturnBpsP025: percentile(selectedReturns, 0.025),
    capitalReturnBpsP50: percentile(selectedReturns, 0.5),
    capitalReturnBpsP975: percentile(selectedReturns, 0.975),
    deltaCapitalReturnBpsP025: percentile(deltaReturns, 0.025),
    deltaCapitalReturnBpsP50: percentile(deltaReturns, 0.5),
    deltaCapitalReturnBpsP975: percentile(deltaReturns, 0.975),
  };
}

function evaluateRule(rows: readonly SearcherEdgeEpisode[], rule: EdgeRule, iterations: number, seed: number): RuleEvaluation {
  const selected = rows.filter((row) => matches(row, rule));
  const complement = rows.filter((row) => !matches(row, rule));
  const summary = summarizeEpisodes(selected);
  const complementSummary = summarizeEpisodes(complement);
  return {
    summary,
    complement: complementSummary,
    deltaCapitalReturnBps: summary.capitalReturnBps - complementSummary.capitalReturnBps,
    chronologicalTercileCapitalReturnBps: chronologicalTerciles(selected),
    bootstrap: bootstrap(rows, rule, iterations, seed),
  };
}

export function evaluateSearcherEdgeChronology(input: {
  readonly source: SearcherEdgeReport;
  readonly sourcePath: string;
  readonly embargoBlocks?: number;
  readonly bootstrapIterations?: number;
}): SearcherEdgeChronologyReport {
  const embargoBlocks = input.embargoBlocks ?? 500;
  const bootstrapIterations = input.bootstrapIterations ?? 10_000;
  const addresses = input.source.byAddress.map((profile, addressIndex): AddressEvaluation => {
    const rows = input.source.episodes.filter((row) => row.address.toLowerCase() === profile.address.toLowerCase());
    const split = splitChronologically(rows, embargoBlocks);
    const selection = selectRule(split.development);
    const base = {
      address: profile.address,
      split: {
        developmentCutoffBlock: split.developmentCutoffBlock,
        validationCutoffBlock: split.validationCutoffBlock,
        excludedByEmbargo: split.excludedByEmbargo,
        excludedSeenToken: split.excludedSeenToken,
        developmentEpisodes: split.development.length,
        validationEpisodes: split.validation.length,
        testEpisodes: split.test.length,
      },
      developmentBaseline: summarizeEpisodes(split.development),
      selectedRule: selection.rule,
      selectionReason: selection.reason,
    };
    if (selection.rule === null) return { ...base, development: null, validation: null, test: null };
    return {
      ...base,
      development: evaluateRule(split.development, selection.rule, bootstrapIterations, 10_000 + addressIndex * 3),
      validation: evaluateRule(split.validation, selection.rule, bootstrapIterations, 10_001 + addressIndex * 3),
      test: evaluateRule(split.test, selection.rule, bootstrapIterations, 10_002 + addressIndex * 3),
    };
  });
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      objective: "Test whether simple pre-entry market-state distinctions within each actor remain associated with returns later; this does not copy actors or estimate profits on pools they skipped.",
      split: `Per actor, the first 50% of episodes defines development and the next/final 25% define validation/test cutoffs. Later splits exclude a ${embargoBlocks}-block embargo and any token observed in an earlier split.`,
      selection: "Development chooses one threshold on one causal market-state feature. It must cover at least 100 and 10% of episodes, improve on the actor baseline, remain profitable without its best episode, and have positive return in all three development terciles.",
      inference: `Later-split confidence intervals use deterministic ${bootstrapIterations}-iteration token-cluster bootstrap resampling and report both selected return and return difference versus the actor's complement entries.`,
      limitations: "Retrospective and exploratory: actor discovery and mechanism-family inspection used full-history data, exits remain the actors' realized exits, transaction inclusion is conditioned on success, and skipped-pool opportunity controls are not included.",
    },
    sourcePath: resolve(input.sourcePath),
    embargoBlocks,
    bootstrapIterations,
    addresses,
  };
}

export function main(): void {
  const sourcePath = resolve(process.argv[2] ?? "data/research/searcher-edge-analysis.json");
  const outputPath = resolve(process.argv[3] ?? "data/research/searcher-edge-chronology.json");
  const source = JSON.parse(readFileSync(sourcePath, "utf8")) as SearcherEdgeReport;
  const report = evaluateSearcherEdgeChronology({ source, sourcePath });
  writeJsonAtomic(outputPath, report);
  console.log(JSON.stringify({
    outputPath,
    addresses: report.addresses.map((row) => ({
      address: row.address,
      split: row.split,
      selectedRule: row.selectedRule,
      validation: row.validation,
      test: row.test,
    })),
  }, null, 2));
}

if (process.argv[1]?.endsWith("/research/evaluate-searcher-edge-chronology.js")) main();
