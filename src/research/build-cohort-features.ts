import { createReadStream, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import type { Address } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleManifest,
} from "../oracle/types.js";
import type { ResearchDatasetRow } from "./audit-dataset.js";
import type { NormalizedAmmPoint } from "./types.js";

export const COHORT_FEATURE_LOOKBACKS = [
  { key: "s60", lookbackMs: 60_000 },
  { key: "m5", lookbackMs: 5 * 60_000 },
  { key: "m15", lookbackMs: 15 * 60_000 },
] as const;

export type CohortFeatureLookbackKey = typeof COHORT_FEATURE_LOOKBACKS[number]["key"];

export interface PoolQuoteFlowFeatures {
  readonly poolAddress: Address;
  readonly absoluteQuoteFlowRaw: string;
  readonly positiveQuoteFlowRaw: string;
  readonly negativeAbsoluteQuoteFlowRaw: string;
  readonly activityCount: number;
  readonly buyFlowShareBps: number | null;
}

export interface CohortLookbackFeatures {
  readonly lookbackMs: number;
  readonly candidate: PoolQuoteFlowFeatures;
  readonly observedPoolCount: number;
  readonly candidateRankByQuoteFlow: number | null;
  readonly leaderPool: Address | null;
  readonly candidateIsLeader: boolean;
}

export interface CohortCaseFeatures {
  readonly caseId: string;
  readonly decisionAt: number;
  readonly decisionBlockNumber: number;
  readonly candidatePoolAddress: Address;
  readonly candidateTokenAddress: Address;
  readonly quoteAddress: Address;
  readonly ammVersion: OracleCase["ammVersion"];
  readonly lookbacks: Readonly<Record<CohortFeatureLookbackKey, CohortLookbackFeatures>>;
}

export interface CohortFeatureReport {
  readonly schemaVersion: 1;
  readonly chainId: OracleManifest["chainId"];
  readonly sourceManifestGeneratedAt: number;
  readonly methodology: {
    readonly observationWindow: "[decisionAt - lookbackMs, decisionAt)";
    readonly quoteFlowSignConvention: string;
    readonly ranking: string;
  };
  readonly cases: readonly CohortCaseFeatures[];
}

export interface AggregatePoolQuoteFlowsOptions {
  readonly decisionAt: number;
  readonly lookbackMs: number;
  readonly quoteAddress: Address;
}

interface MutablePoolQuoteFlow {
  absoluteQuoteFlowRaw: bigint;
  positiveQuoteFlowRaw: bigint;
  negativeAbsoluteQuoteFlowRaw: bigint;
  activityCount: number;
}

interface MutableCaseFeatures {
  readonly oracleCase: OracleCase;
  readonly decisionAt: number;
  readonly pools: Record<CohortFeatureLookbackKey, Map<string, MutablePoolQuoteFlow>>;
}

interface FeatureAccumulator {
  readonly cases: readonly MutableCaseFeatures[];
  readonly casesByQuote: ReadonlyMap<string, readonly MutableCaseFeatures[]>;
}

const SIGN_CONVENTION =
  "Observed quote reserve delta: positive is quote entering the pool (token buy); negative is quote leaving the pool (token sell).";
const RANKING_METHOD =
  "Observed pools sharing the case quote asset are ordered by absolute quote flow descending, then lowercase pool address ascending.";

/**
 * Aggregates observations by pool in [decisionAt - lookbackMs, decisionAt).
 * Quote reserve delta signs are interpreted as positive for token buys and
 * negative for token sells.
 */
export function aggregatePoolQuoteFlows(
  points: Iterable<NormalizedAmmPoint>,
  options: AggregatePoolQuoteFlowsOptions,
): readonly PoolQuoteFlowFeatures[] {
  assertTimestamp(options.decisionAt, "decisionAt");
  assertLookback(options.lookbackMs);
  const pools = new Map<string, MutablePoolQuoteFlow>();
  const quoteKey = addressKey(options.quoteAddress);
  const lookbackStart = options.decisionAt - options.lookbackMs;

  for (const point of points) {
    if (addressKey(point.quoteAddress) !== quoteKey) continue;
    if (point.observedAt < lookbackStart || point.observedAt >= options.decisionAt) continue;
    addPoint(pools, point);
  }

  return rankPools(pools);
}

/** Pure aggregation for one decision case. */
export function aggregateCaseFeatures(
  oracleCase: OracleCase,
  points: Iterable<NormalizedAmmPoint>,
): CohortCaseFeatures {
  const accumulator = createAccumulator([oracleCase]);
  for (const point of points) addPointToAccumulator(accumulator, point);
  return finalizeCase(accumulator.cases[0]!);
}

/** Pure aggregation for in-memory dataset rows. */
export function aggregateCohortFeatures(
  manifest: OracleManifest,
  rows: Iterable<ResearchDatasetRow>,
): CohortFeatureReport {
  const accumulator = createAccumulator(manifest.cases);
  for (const row of rows) {
    for (const point of row.points) addPointToAccumulator(accumulator, point);
  }
  return finalizeReport(manifest, accumulator);
}

/** Streams batch-*.jsonl.gz partitions without retaining dataset rows. */
export async function buildCohortFeatures(input: {
  readonly manifest: OracleManifest;
  readonly datasetRoot: string;
}): Promise<CohortFeatureReport> {
  const root = resolve(input.datasetRoot);
  const accumulator = createAccumulator(input.manifest.cases);
  let fileCount = 0;

  for (const version of ["v2", "v3"] as const) {
    const directory = resolve(root, version);
    let names: string[];
    try {
      names = (await readdir(directory))
        .filter((name) => /^batch-.*\.jsonl\.gz$/u.test(name))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    for (const name of names) {
      const path = resolve(directory, name);
      fileCount += 1;
      await streamRows(path, (row) => {
        if (row.pool.ammVersion !== version) {
          throw new Error(`${path} contains ${row.pool.ammVersion} row in ${version} partition`);
        }
        for (const point of row.points) addPointToAccumulator(accumulator, point);
      });
    }
  }

  if (fileCount === 0) throw new Error(`No batch-*.jsonl.gz files found under ${root}`);
  return finalizeReport(input.manifest, accumulator);
}

export async function writeCohortFeatures(input: {
  readonly cohortPath: string;
  readonly datasetRoot: string;
  readonly outputPath: string;
}): Promise<CohortFeatureReport> {
  const cohortPath = resolve(input.cohortPath);
  const manifest = parseOracleManifest(JSON.parse(readFileSync(cohortPath, "utf8")) as unknown);
  const report = await buildCohortFeatures({ manifest, datasetRoot: input.datasetRoot });
  writeJsonAtomic(resolve(input.outputPath), report);
  return report;
}

function createAccumulator(cases: readonly OracleCase[]): FeatureAccumulator {
  const mutableCases = cases.map((oracleCase): MutableCaseFeatures => ({
    oracleCase,
    decisionAt: decisionAt(oracleCase),
    pools: {
      s60: new Map(),
      m5: new Map(),
      m15: new Map(),
    },
  }));
  const casesByQuote = new Map<string, MutableCaseFeatures[]>();
  for (const entry of mutableCases) {
    const key = addressKey(entry.oracleCase.quoteAddress);
    const matching = casesByQuote.get(key) ?? [];
    matching.push(entry);
    casesByQuote.set(key, matching);
  }
  for (const matching of casesByQuote.values()) {
    matching.sort((left, right) => left.decisionAt - right.decisionAt || left.oracleCase.caseId.localeCompare(right.oracleCase.caseId));
  }
  return { cases: mutableCases, casesByQuote };
}

function addPointToAccumulator(accumulator: FeatureAccumulator, point: NormalizedAmmPoint): void {
  const matchingCases = accumulator.casesByQuote.get(addressKey(point.quoteAddress));
  if (matchingCases === undefined) return;
  const maximumDecisionAt = point.observedAt + 15 * 60_000;
  for (let index = firstDecisionAfter(matchingCases, point.observedAt); index < matchingCases.length; index += 1) {
    const entry = matchingCases[index]!;
    if (entry.decisionAt > maximumDecisionAt) break;
    for (const lookback of COHORT_FEATURE_LOOKBACKS) {
      if (point.observedAt >= entry.decisionAt - lookback.lookbackMs) {
        addPoint(entry.pools[lookback.key], point);
      }
    }
  }
}

function firstDecisionAfter(cases: readonly MutableCaseFeatures[], observedAt: number): number {
  let low = 0;
  let high = cases.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (cases[middle]!.decisionAt <= observedAt) low = middle + 1;
    else high = middle;
  }
  return low;
}

function addPoint(pools: Map<string, MutablePoolQuoteFlow>, point: NormalizedAmmPoint): void {
  const key = addressKey(point.poolAddress);
  const aggregate = pools.get(key) ?? {
    absoluteQuoteFlowRaw: 0n,
    positiveQuoteFlowRaw: 0n,
    negativeAbsoluteQuoteFlowRaw: 0n,
    activityCount: 0,
  };
  aggregate.activityCount += 1;
  if (point.swapQuoteDeltaRaw !== null) {
    const delta = parseRawDelta(point.swapQuoteDeltaRaw, point);
    if (delta > 0n) aggregate.positiveQuoteFlowRaw += delta;
    if (delta < 0n) aggregate.negativeAbsoluteQuoteFlowRaw -= delta;
    aggregate.absoluteQuoteFlowRaw += delta < 0n ? -delta : delta;
  }
  pools.set(key, aggregate);
}

function finalizeReport(manifest: OracleManifest, accumulator: FeatureAccumulator): CohortFeatureReport {
  return {
    schemaVersion: 1,
    chainId: manifest.chainId,
    sourceManifestGeneratedAt: manifest.generatedAt,
    methodology: {
      observationWindow: "[decisionAt - lookbackMs, decisionAt)",
      quoteFlowSignConvention: SIGN_CONVENTION,
      ranking: RANKING_METHOD,
    },
    cases: accumulator.cases.map(finalizeCase),
  };
}

function finalizeCase(entry: MutableCaseFeatures): CohortCaseFeatures {
  const lookbacks = Object.fromEntries(COHORT_FEATURE_LOOKBACKS.map((lookback) => [
    lookback.key,
    finalizeLookback(entry.oracleCase.poolAddress, lookback.lookbackMs, entry.pools[lookback.key]),
  ])) as Record<CohortFeatureLookbackKey, CohortLookbackFeatures>;
  return {
    caseId: entry.oracleCase.caseId,
    decisionAt: entry.decisionAt,
    decisionBlockNumber: entry.oracleCase.blockNumber,
    candidatePoolAddress: entry.oracleCase.poolAddress,
    candidateTokenAddress: entry.oracleCase.tokenAddress,
    quoteAddress: entry.oracleCase.quoteAddress,
    ammVersion: entry.oracleCase.ammVersion,
    lookbacks,
  };
}

function finalizeLookback(
  candidatePoolAddress: Address,
  lookbackMs: number,
  pools: ReadonlyMap<string, MutablePoolQuoteFlow>,
): CohortLookbackFeatures {
  const ranked = rankPools(pools);
  const candidateKey = addressKey(candidatePoolAddress);
  const candidateIndex = ranked.findIndex((pool) => addressKey(pool.poolAddress) === candidateKey);
  const candidate = candidateIndex < 0
    ? emptyPoolFeatures(candidatePoolAddress)
    : { ...ranked[candidateIndex]!, poolAddress: candidatePoolAddress };
  const leaderPool = ranked[0]?.poolAddress ?? null;
  return {
    lookbackMs,
    candidate,
    observedPoolCount: ranked.length,
    candidateRankByQuoteFlow: candidateIndex < 0 ? null : candidateIndex + 1,
    leaderPool,
    candidateIsLeader: leaderPool !== null && addressKey(leaderPool) === candidateKey,
  };
}

function rankPools(pools: ReadonlyMap<string, MutablePoolQuoteFlow>): PoolQuoteFlowFeatures[] {
  return [...pools.entries()]
    .map(([poolAddress, aggregate]) => toPoolFeatures(poolAddress as Address, aggregate))
    .sort((left, right) => {
      const difference = BigInt(right.absoluteQuoteFlowRaw) - BigInt(left.absoluteQuoteFlowRaw);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
      return addressKey(left.poolAddress).localeCompare(addressKey(right.poolAddress));
    });
}

function toPoolFeatures(poolAddress: Address, aggregate: MutablePoolQuoteFlow): PoolQuoteFlowFeatures {
  return {
    poolAddress,
    absoluteQuoteFlowRaw: aggregate.absoluteQuoteFlowRaw.toString(),
    positiveQuoteFlowRaw: aggregate.positiveQuoteFlowRaw.toString(),
    negativeAbsoluteQuoteFlowRaw: aggregate.negativeAbsoluteQuoteFlowRaw.toString(),
    activityCount: aggregate.activityCount,
    buyFlowShareBps: aggregate.absoluteQuoteFlowRaw === 0n
      ? null
      : Number(aggregate.positiveQuoteFlowRaw * 10_000n / aggregate.absoluteQuoteFlowRaw),
  };
}

function emptyPoolFeatures(poolAddress: Address): PoolQuoteFlowFeatures {
  return {
    poolAddress,
    absoluteQuoteFlowRaw: "0",
    positiveQuoteFlowRaw: "0",
    negativeAbsoluteQuoteFlowRaw: "0",
    activityCount: 0,
    buyFlowShareBps: null,
  };
}

function decisionAt(oracleCase: OracleCase): number {
  const value = oracleCase.selection?.entryAt;
  assertTimestamp(value, `${oracleCase.caseId}.selection.entryAt`);
  return value;
}

function assertTimestamp(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

function assertLookback(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("lookbackMs must be a positive safe integer");
}

function addressKey(address: Address): string {
  return address.toLowerCase();
}

function parseRawDelta(value: string, point: NormalizedAmmPoint): bigint {
  if (!/^-?\d+$/u.test(value)) {
    throw new TypeError(`Invalid swapQuoteDeltaRaw for ${point.poolAddress} at ${point.observedAt}`);
  }
  return BigInt(value);
}

async function streamRows(path: string, consume: (row: ResearchDatasetRow) => void): Promise<void> {
  const input = createReadStream(path);
  const gunzip = createGunzip();
  input.pipe(gunzip);
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber += 1;
      if (line.trim().length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch (error) {
        throw new SyntaxError(`${path}:${lineNumber}: invalid JSON: ${String(error)}`);
      }
      assertDatasetRow(value, path, lineNumber);
      consume(value);
    }
  } finally {
    lines.close();
    input.destroy();
    gunzip.destroy();
  }
}

function assertDatasetRow(value: unknown, path: string, lineNumber: number): asserts value is ResearchDatasetRow {
  if (value === null || typeof value !== "object") throw new TypeError(`${path}:${lineNumber}: row is not an object`);
  const row = value as Partial<ResearchDatasetRow>;
  if (row.schemaVersion !== 1 || row.pool === undefined || !Array.isArray(row.points)) {
    throw new TypeError(`${path}:${lineNumber}: invalid research dataset row`);
  }
}

async function main(): Promise<void> {
  const cohortPath = process.argv[2];
  const datasetRoot = process.argv[3];
  const outputPath = process.argv[4];
  if (cohortPath === undefined || datasetRoot === undefined || outputPath === undefined) {
    throw new Error("Usage: build-cohort-features <cohort.json> <dataset-root> <output.json>");
  }
  const report = await writeCohortFeatures({ cohortPath, datasetRoot, outputPath });
  process.stdout.write(`${JSON.stringify({ outputPath: resolve(outputPath), cases: report.cases.length })}\n`);
}

if (process.argv[1]?.endsWith("/research/build-cohort-features.js")) await main();
