import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { CHAINLINK_ETH_USD_PROXY, type ChainlinkRound } from "../pricing/chainlink.js";
import { ChainlinkPriceStore, type PriceLookup } from "../pricing/store.js";
import type { ResearchDatasetRow } from "../research/audit-dataset.js";
import type { NormalizedAmmPoint } from "../research/types.js";
import type { OracleAmmVersion, OracleCase, OracleManifest } from "./types.js";

export type CohortSplit = "train" | "validation" | "test";
export type StressClass = "extreme_upside" | "extreme_loss" | "dead_pool";

export interface CohortWindow {
  readonly split: CohortSplit;
  readonly startAt: number;
  readonly endAt: number;
  readonly targetCount: number;
}

export interface CohortConfig {
  readonly schemaVersion: 1;
  readonly cohortId: string;
  readonly seed: string;
  readonly maximumPriceAgeSeconds: number;
  readonly stressCasesPerClass: number;
  readonly windows: readonly CohortWindow[];
}

export interface CohortCandidate {
  readonly identity: string;
  readonly ammVersion: OracleAmmVersion;
  readonly blockNumber: number;
  readonly entryAt: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: number | null;
  readonly createdBlock: number | null;
  readonly reserveQuoteRaw: string | null;
  readonly activeLiquidityRaw: string | null;
  readonly h6Complete: boolean;
  readonly h6FinalReturn: number | null;
  readonly h6MaxReturn: number | null;
  readonly deadAtEnd: boolean;
}

export interface PricedCohortCandidate extends CohortCandidate {
  readonly price: { readonly status: "valid"; readonly round: ChainlinkRound; readonly ageSeconds: number };
}

export interface SelectedProfitabilityCandidate extends PricedCohortCandidate {
  readonly split: CohortSplit;
  readonly samplingScore: string;
  readonly samplingWeight: number;
}

export interface SelectedStressCandidate extends PricedCohortCandidate {
  readonly stressClass: StressClass;
}

export interface CohortSelection {
  readonly profitability: readonly SelectedProfitabilityCandidate[];
  readonly stress: readonly SelectedStressCandidate[];
  readonly populationBySplit: Readonly<Record<CohortSplit, number>>;
}

interface CohortAudit {
  rows: number;
  lifecycleCandidates: number;
  canonicalWethCandidates: number;
  priceValid: number;
  priceStale: number;
  priceMissing: number;
  tokenDeduplicated: number;
  outsideWindows: number;
}

function safeInteger(value: unknown, name: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be a safe integer >= ${minimum}`);
  }
  return value;
}

export function parseCohortConfig(value: unknown): CohortConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Cohort config must be an object");
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 1) throw new TypeError("Cohort config schemaVersion must be 1");
  if (typeof row.cohortId !== "string" || row.cohortId.length === 0) throw new TypeError("Cohort config requires cohortId");
  if (typeof row.seed !== "string" || row.seed.length === 0) throw new TypeError("Cohort config requires seed");
  if (!Array.isArray(row.windows) || row.windows.length !== 3) throw new TypeError("Cohort config requires three windows");
  const windows = row.windows.map((candidate, index): CohortWindow => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) throw new TypeError(`windows[${index}] must be an object`);
    const window = candidate as Record<string, unknown>;
    if (window.split !== "train" && window.split !== "validation" && window.split !== "test") throw new TypeError(`windows[${index}] has invalid split`);
    const startAt = safeInteger(window.startAt, `windows[${index}].startAt`);
    const endAt = safeInteger(window.endAt, `windows[${index}].endAt`, 1);
    if (endAt <= startAt) throw new RangeError(`windows[${index}] must have positive duration`);
    return { split: window.split, startAt, endAt, targetCount: safeInteger(window.targetCount, `windows[${index}].targetCount`, 1) };
  });
  if (new Set(windows.map((window) => window.split)).size !== 3) throw new Error("Cohort windows must contain train, validation, and test once each");
  const ordered = [...windows].sort((left, right) => left.startAt - right.startAt);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.startAt < ordered[index - 1]!.endAt) throw new Error("Cohort windows must not overlap");
  }
  return {
    schemaVersion: 1,
    cohortId: row.cohortId,
    seed: row.seed,
    maximumPriceAgeSeconds: safeInteger(row.maximumPriceAgeSeconds, "maximumPriceAgeSeconds"),
    stressCasesPerClass: safeInteger(row.stressCasesPerClass, "stressCasesPerClass", 1),
    windows,
  };
}

function findEntry(row: ResearchDatasetRow): NormalizedAmmPoint | null {
  if (row.lifecycle === null) return null;
  return row.points.find((point) =>
    point.blockNumber === row.lifecycle?.entryBlock
    && point.observedAt === row.lifecycle.entryAt
    && point.priceQuoteRaw === row.lifecycle.entryPriceQuoteRaw,
  ) ?? null;
}

export function cohortCandidate(row: ResearchDatasetRow): CohortCandidate | null {
  const entry = findEntry(row);
  if (entry === null || row.lifecycle === null) return null;
  if (entry.quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) return null;
  if (entry.tokenAddress.toLowerCase() === entry.quoteAddress.toLowerCase()) return null;
  if (row.pool.ammVersion === "v3" && row.pool.feeBps === null) return null;
  const horizon = row.lifecycle.horizons.h6;
  return {
    identity: [
      row.pool.ammVersion,
      entry.tokenAddress.toLowerCase(),
      row.pool.address.toLowerCase(),
      entry.blockNumber,
      entry.observedAt,
    ].join(":"),
    ammVersion: row.pool.ammVersion,
    blockNumber: entry.blockNumber,
    entryAt: entry.observedAt,
    poolAddress: row.pool.address,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    feeTier: row.pool.ammVersion === "v3" ? Math.round((row.pool.feeBps as number) * 100) : null,
    createdBlock: row.pool.createdBlock,
    reserveQuoteRaw: entry.reserveQuoteRaw,
    activeLiquidityRaw: entry.activeLiquidityRaw,
    h6Complete: horizon.complete,
    h6FinalReturn: horizon.finalReturn,
    h6MaxReturn: horizon.maxReturn,
    deadAtEnd: row.lifecycle.deadAtEnd,
  };
}

function score(seed: string, identity: string): string {
  return createHash("sha256").update(seed).update("|").update(identity).digest("hex");
}

function splitFor(entryAt: number, windows: readonly CohortWindow[]): CohortSplit | null {
  return windows.find((window) => entryAt >= window.startAt && entryAt < window.endAt)?.split ?? null;
}

function finite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

function deduplicateTokens(values: readonly PricedCohortCandidate[]): PricedCohortCandidate[] {
  const selected = new Map<string, PricedCohortCandidate>();
  for (const candidate of [...values].sort((left, right) =>
    left.entryAt - right.entryAt || left.blockNumber - right.blockNumber || left.poolAddress.localeCompare(right.poolAddress))) {
    const token = candidate.tokenAddress.toLowerCase();
    if (!selected.has(token)) selected.set(token, candidate);
  }
  return [...selected.values()];
}

export function selectCohorts(candidates: readonly PricedCohortCandidate[], config: CohortConfig): CohortSelection {
  const deduplicated = deduplicateTokens(candidates);
  const populationBySplit: Record<CohortSplit, number> = { train: 0, validation: 0, test: 0 };
  const profitability: SelectedProfitabilityCandidate[] = [];
  for (const window of config.windows) {
    const population = deduplicated.filter((candidate) => splitFor(candidate.entryAt, config.windows) === window.split);
    populationBySplit[window.split] = population.length;
    const chosen = population
      .map((candidate) => ({ candidate, samplingScore: score(config.seed, candidate.identity) }))
      .sort((left, right) => left.samplingScore.localeCompare(right.samplingScore) || left.candidate.identity.localeCompare(right.candidate.identity))
      .slice(0, window.targetCount);
    const samplingWeight = chosen.length === 0 ? 0 : population.length / chosen.length;
    profitability.push(...chosen.map(({ candidate, samplingScore }) => ({
      ...candidate,
      split: window.split,
      samplingScore,
      samplingWeight,
    })));
  }
  const bySplit = Object.fromEntries((["train", "validation", "test"] as const).map((split) =>
    [split, profitability.filter((candidate) => candidate.split === split)])) as Record<CohortSplit, SelectedProfitabilityCandidate[]>;
  profitability.length = 0;
  const longestSplit = Math.max(...Object.values(bySplit).map((values) => values.length));
  for (let index = 0; index < longestSplit; index += 1) {
    for (const split of ["train", "validation", "test"] as const) {
      const candidate = bySplit[split][index];
      if (candidate !== undefined) profitability.push(candidate);
    }
  }

  const stress: SelectedStressCandidate[] = [];
  const seen = new Set<string>();
  const retain = (stressClass: StressClass, ordered: readonly PricedCohortCandidate[]): void => {
    for (const candidate of ordered) {
      if (seen.has(candidate.identity)) continue;
      stress.push({ ...candidate, stressClass });
      seen.add(candidate.identity);
      if (stress.filter((value) => value.stressClass === stressClass).length >= config.stressCasesPerClass) break;
    }
  };
  const known = deduplicated.filter((candidate) => candidate.h6Complete);
  retain("extreme_upside", [...known].filter((candidate) => finite(candidate.h6MaxReturn)).sort((left, right) =>
    (right.h6MaxReturn as number) - (left.h6MaxReturn as number) || left.identity.localeCompare(right.identity)));
  retain("extreme_loss", [...known].filter((candidate) => finite(candidate.h6FinalReturn)).sort((left, right) =>
    (left.h6FinalReturn as number) - (right.h6FinalReturn as number) || left.identity.localeCompare(right.identity)));
  retain("dead_pool", [...known].filter((candidate) => candidate.deadAtEnd).sort((left, right) =>
    score(config.seed, left.identity).localeCompare(score(config.seed, right.identity))));
  return { profitability, stress, populationBySplit };
}

function toOracleCase(
  candidate: SelectedProfitabilityCandidate | SelectedStressCandidate,
  config: CohortConfig,
): OracleCase {
  const profitability = "split" in candidate;
  return {
    caseId: `${config.cohortId}-${profitability ? candidate.split : candidate.stressClass}-${candidate.poolAddress.slice(2, 10).toLowerCase()}-${candidate.blockNumber}`,
    ammVersion: candidate.ammVersion,
    blockNumber: candidate.blockNumber,
    poolAddress: candidate.poolAddress,
    tokenAddress: candidate.tokenAddress,
    quoteAddress: candidate.quoteAddress,
    amountInRaw: "1",
    ...(candidate.feeTier === null ? {} : { feeTier: candidate.feeTier }),
    selection: {
      entryAt: candidate.entryAt,
      h6FinalReturn: candidate.h6FinalReturn,
      h6MaxReturn: candidate.h6MaxReturn,
      cohortRole: profitability ? "profitability" : "diagnostic_only",
      cohortSeed: config.seed,
      ...(profitability ? {
        cohortSplit: candidate.split,
        samplingScore: candidate.samplingScore,
        samplingWeight: candidate.samplingWeight,
      } : { stressClass: candidate.stressClass }),
      chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
      chainlinkRoundId: candidate.price.round.roundId.toString(),
      chainlinkAnswerE8: candidate.price.round.answerE8.toString(),
      chainlinkBlockNumber: candidate.price.round.blockNumber,
      chainlinkUpdatedAt: candidate.price.round.updatedAt,
      chainlinkAgeSeconds: candidate.price.ageSeconds,
    },
  };
}

async function streamRows(path: string, consume: (row: ResearchDatasetRow) => void): Promise<void> {
  const input = createReadStream(path);
  const gunzip = createGunzip();
  input.pipe(gunzip);
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.trim().length > 0) consume(JSON.parse(line) as ResearchDatasetRow);
  } finally {
    lines.close();
    input.destroy();
    gunzip.destroy();
  }
}

export async function buildCohortArtifacts(input: {
  readonly datasetRoot: string;
  readonly priceStore: ChainlinkPriceStore;
  readonly outputRoot: string;
  readonly config: CohortConfig;
}): Promise<{ readonly profitability: OracleManifest; readonly stress: OracleManifest; readonly audit: unknown }> {
  const candidates: CohortCandidate[] = [];
  const audit: CohortAudit = {
    rows: 0,
    lifecycleCandidates: 0,
    canonicalWethCandidates: 0,
    priceValid: 0,
    priceStale: 0,
    priceMissing: 0,
    tokenDeduplicated: 0,
    outsideWindows: 0,
  };
  for (const version of ["v2", "v3"] as const) {
    const directory = resolve(input.datasetRoot, version);
    const names = (await readdir(directory)).filter((name) => /^batch-.*\.jsonl\.gz$/u.test(name)).sort();
    for (const name of names) await streamRows(resolve(directory, name), (row) => {
      audit.rows += 1;
      if (row.lifecycle !== null) audit.lifecycleCandidates += 1;
      const candidate = cohortCandidate(row);
      if (candidate !== null) {
        audit.canonicalWethCandidates += 1;
        candidates.push(candidate);
      }
    });
  }

  const priced: PricedCohortCandidate[] = [];
  for (const candidate of candidates) {
    const lookup = input.priceStore.lookupAsOfBlock({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      blockNumber: candidate.blockNumber,
      asOfTimestamp: Math.floor(candidate.entryAt / 1_000),
      maximumAgeSeconds: input.config.maximumPriceAgeSeconds,
    });
    if (lookup.status === "valid") {
      audit.priceValid += 1;
      priced.push({ ...candidate, price: { status: "valid", round: lookup.round, ageSeconds: lookup.ageSeconds } });
    } else if (lookup.status === "stale") audit.priceStale += 1;
    else audit.priceMissing += 1;
  }
  audit.tokenDeduplicated = priced.length - deduplicateTokens(priced).length;
  audit.outsideWindows = deduplicateTokens(priced).filter((candidate) => splitFor(candidate.entryAt, input.config.windows) === null).length;

  const selection = selectCohorts(priced, input.config);
  const profitability: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: Date.now(),
    cases: selection.profitability.map((candidate) => toOracleCase(candidate, input.config)),
  };
  const stress: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: profitability.generatedAt,
    cases: selection.stress.map((candidate) => toOracleCase(candidate, input.config)),
  };
  const report = {
    schemaVersion: 1,
    generatedAt: profitability.generatedAt,
    config: input.config,
    audit,
    populationBySplit: selection.populationBySplit,
    selectedBySplit: Object.fromEntries((["train", "validation", "test"] as const).map((split) =>
      [split, selection.profitability.filter((candidate) => candidate.split === split).length])),
    selectedStressByClass: Object.fromEntries((["extreme_upside", "extreme_loss", "dead_pool"] as const).map((stressClass) =>
      [stressClass, selection.stress.filter((candidate) => candidate.stressClass === stressClass).length])),
    methodology: {
      profitability: "minimum SHA-256 score by frozen seed within fixed chronological windows; no lifecycle outcome participates in membership",
      tokenPolicy: "first fresh-priced WETH candidate per token by decision time",
      stress: "outcome-selected diagnostic-only tails; excluded from profitability claims",
      pricing: "last Chainlink ETH/USD round available by both block and timestamp, bounded by maximumPriceAgeSeconds",
    },
  };
  writeJsonAtomic(resolve(input.outputRoot, "profitability-template.json"), profitability);
  writeJsonAtomic(resolve(input.outputRoot, "stress-template.json"), stress);
  writeJsonAtomic(resolve(input.outputRoot, "cohort-audit.json"), report);
  return { profitability, stress, audit: report };
}

async function main(): Promise<void> {
  const datasetRoot = resolve(process.argv[2] ?? "data/research/dataset");
  const pricingDatabasePath = resolve(process.argv[3] ?? "data/research/pricing.sqlite");
  const configPath = resolve(process.argv[4] ?? "config/research-cohort-v1.json");
  const outputRoot = resolve(process.argv[5] ?? "data/oracle/cohort-v1");
  const config = parseCohortConfig(JSON.parse(readFileSync(configPath, "utf8")) as unknown);
  const priceStore = new ChainlinkPriceStore(pricingDatabasePath);
  try {
    const result = await buildCohortArtifacts({ datasetRoot, priceStore, outputRoot, config });
    console.log(JSON.stringify({ outputRoot, profitabilityCases: result.profitability.cases.length, stressCases: result.stress.cases.length }, null, 2));
  } finally {
    priceStore.close();
  }
}

if (process.argv[1]?.endsWith("/oracle/build-cohort.js")) await main();
