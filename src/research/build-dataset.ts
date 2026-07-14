import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { getAddress, type Hex } from "viem";
import { CHAIN_ID } from "../constants.js";
import type { AmmLogEvent } from "../engine/events.js";
import { activityName } from "../history/cryo.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { lifecycleBatches } from "../history/backfill.js";
import type { RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";
import { conservativeTimestamp, type BlockTimeSample } from "./block-times.js";
import { evaluateExecutionRisk } from "./execution-risk.js";
import { buildLifecycleLabel } from "./lifecycle.js";
import { normalizeAmmLogs } from "./normalize.js";
import type {
  ExecutionAssumptionSet,
  ExecutionDecision,
  NormalizedAmmPoint,
  PoolLifecycleLabel,
} from "./types.js";

const DEFAULT_ENTRY_DELAY_MS = 60_000;
const DEFAULT_REFERENCE_RESERVE_SHARE_BPS = 10;
const DEFAULT_MAX_RESERVE_SHARE_BPS = 100;
const DEFAULT_MAX_PRICE_IMPACT_BPS = 300;
const DEFAULT_SLIPPAGE_BPS = 500;

interface ResearchPoolRow {
  readonly schemaVersion: 1;
  readonly pool: PoolRecord;
  readonly collectionEndAt: number;
  readonly points: readonly NormalizedAmmPoint[];
  readonly lifecycle: PoolLifecycleLabel | null;
  readonly execution: {
    readonly referenceReserveShareBps: number;
    readonly strict: ExecutionDecision | null;
    readonly sensitivity: ExecutionDecision | null;
  };
}

interface DatasetProgress {
  readonly status: "running" | "complete";
  readonly completedBatches: number;
  readonly totalBatches: number;
  readonly poolsWritten: number;
  readonly pointsWritten: number;
  readonly labelsWritten: number;
  readonly updatedAt: number;
}

interface BatchSummary {
  readonly pools: number;
  readonly points: number;
  readonly labels: number;
}

function nonNegativeInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const parsed = nonNegativeInteger(value, fallback, name);
  if (parsed === 0) throw new Error(`${name} must be positive`);
  return parsed;
}

function numeric(value: Hex | undefined, name: string): number {
  if (value === undefined) throw new Error(`RPC log is missing ${name}`);
  const parsed = Number.parseInt(value, 16);
  if (!Number.isSafeInteger(parsed)) throw new Error(`RPC log has invalid ${name}`);
  return parsed;
}

function chronological(left: RpcLog, right: RpcLog): number {
  return numeric(left.blockNumber, "blockNumber") - numeric(right.blockNumber, "blockNumber")
    || numeric(left.transactionIndex, "transactionIndex") - numeric(right.transactionIndex, "transactionIndex")
    || numeric(left.logIndex, "logIndex") - numeric(right.logIndex, "logIndex");
}

export function rawLogToEvent(
  log: RpcLog,
  version: AmmVersion,
  samples: readonly BlockTimeSample[],
  sequence: number,
): AmmLogEvent {
  const blockNumber = numeric(log.blockNumber, "blockNumber");
  const topic0 = log.topics[0];
  if (topic0 === undefined) throw new Error("Activity log has no topic0");
  return {
    type: "amm.log",
    sequence,
    observedAt: conservativeTimestamp(samples, blockNumber),
    payload: {
      chainId: CHAIN_ID,
      ammVersion: version,
      eventName: activityName(version, topic0),
      poolAddress: getAddress(log.address),
      blockNumber,
      transactionIndex: numeric(log.transactionIndex, "transactionIndex"),
      logIndex: numeric(log.logIndex, "logIndex"),
      transactionHash: log.transactionHash,
      topics: log.topics,
      data: log.data,
    },
  };
}

function loadBlockTimes(path: string): BlockTimeSample[] {
  if (!existsSync(path)) throw new Error(`Block-time index not found: ${path}`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(
      "SELECT block_number AS blockNumber, timestamp_ms AS timestampMs FROM block_times ORDER BY block_number",
    ).all() as unknown as BlockTimeSample[]);
  } finally {
    db.close();
  }
}

function loadLogs(directory: string): RpcLog[] {
  if (!existsSync(directory)) return [];
  const files = readdirSync(directory)
    .filter((name) => /^\d+-\d+\.json$/.test(name))
    .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
  const logs: RpcLog[] = [];
  for (const file of files) {
    const value = JSON.parse(readFileSync(resolve(directory, file), "utf8")) as unknown;
    if (!Array.isArray(value)) throw new TypeError(`Activity chunk is not an array: ${file}`);
    logs.push(...value as RpcLog[]);
  }
  return logs.sort(chronological);
}

function referenceNotional(point: NormalizedAmmPoint, reserveShareBps: number): string | null {
  if (point.ammVersion === "v3") return "1";
  if (point.reserveQuoteRaw === null || !/^\d+$/.test(point.reserveQuoteRaw)) return null;
  const reserve = BigInt(point.reserveQuoteRaw);
  if (reserve <= 0n) return null;
  const amount = reserve * BigInt(reserveShareBps) / 10_000n;
  return (amount > 0n ? amount : 1n).toString();
}

function executionAtEntry(input: {
  points: readonly NormalizedAmmPoint[];
  lifecycle: PoolLifecycleLabel | null;
  reserveShareBps: number;
  maxReserveShareBps: number;
  maxPriceImpactBps: number;
  slippageBps: number;
}): ResearchPoolRow["execution"] {
  const entry = input.lifecycle === null ? undefined : input.points.find((point) =>
    point.blockNumber === input.lifecycle?.entryBlock
    && point.observedAt === input.lifecycle.entryAt
    && point.priceQuoteRaw === input.lifecycle.entryPriceQuoteRaw,
  );
  const notionalQuoteRaw = entry === undefined ? null : referenceNotional(entry, input.reserveShareBps);
  if (entry === undefined || notionalQuoteRaw === null) {
    return { referenceReserveShareBps: input.reserveShareBps, strict: null, sensitivity: null };
  }
  const common: Omit<ExecutionAssumptionSet, "requireKnownTax" | "requireKnownSellability"> = {
    entryDelayMs: 0,
    notionalQuoteRaw,
    maxReserveShareBps: input.maxReserveShareBps,
    maxPriceImpactBps: input.maxPriceImpactBps,
    slippageBps: input.slippageBps,
  };
  const evaluate = (requireEvidence: boolean): ExecutionDecision => evaluateExecutionRisk({
    point: entry,
    assumptions: {
      ...common,
      requireKnownTax: requireEvidence,
      requireKnownSellability: requireEvidence,
    },
    tokenRisk: { taxKnown: false, sellabilityKnown: false },
  });
  return {
    referenceReserveShareBps: input.reserveShareBps,
    strict: evaluate(true),
    sensitivity: evaluate(false),
  };
}

function writeGzipAtomic(path: string, rows: readonly ResearchPoolRow[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  const jsonl = rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");
  writeFileSync(temporary, gzipSync(jsonl, { level: 6 }));
  renameSync(temporary, path);
}

function summarizeRows(rows: readonly ResearchPoolRow[]): BatchSummary {
  return {
    pools: rows.length,
    points: rows.reduce((sum, row) => sum + row.points.length, 0),
    labels: rows.reduce((sum, row) => sum + Number(row.lifecycle !== null), 0),
  };
}

function readExistingSummary(outputPath: string, summaryPath: string): BatchSummary {
  if (existsSync(summaryPath)) {
    return JSON.parse(readFileSync(summaryPath, "utf8")) as BatchSummary;
  }
  const text = gunzipSync(readFileSync(outputPath)).toString("utf8").trim();
  const rows = text.length === 0
    ? []
    : text.split("\n").map((line) => JSON.parse(line) as ResearchPoolRow);
  const summary = summarizeRows(rows);
  writeJsonAtomic(summaryPath, summary);
  return summary;
}

function batchCollectionEndBlock(pools: readonly PoolRecord[], latestBlock: number, followupBlocks: number): number {
  const createdBlocks = pools.flatMap((pool) => pool.createdBlock === null ? [] : [pool.createdBlock]);
  if (createdBlocks.length === 0) throw new Error("Research batch has no creation blocks");
  return Math.min(latestBlock, Math.max(...createdBlocks) + followupBlocks);
}

async function main(): Promise<void> {
  const historyRoot = resolve(process.env.RESEARCH_HISTORY_DIR ?? "data/history/full");
  const outputRoot = resolve(process.env.RESEARCH_OUTPUT_DIR ?? "data/research/dataset");
  const blockTimePath = resolve(process.env.RESEARCH_BLOCK_TIME_DB_PATH ?? "data/research/block-times.sqlite");
  const backfillProgress = JSON.parse(readFileSync(resolve(historyRoot, "progress.json"), "utf8")) as {
    status: string;
    latestBlock: number;
  };
  if (backfillProgress.status !== "complete") throw new Error("Historical backfill is not complete");
  const pools = JSON.parse(readFileSync(resolve(historyRoot, "pools.json"), "utf8")) as PoolRecord[];
  const samples = loadBlockTimes(blockTimePath);
  const latestSample = samples.at(-1);
  if (latestSample === undefined || latestSample.blockNumber < backfillProgress.latestBlock) {
    throw new Error("Block-time index does not cover the completed backfill");
  }

  const entryDelayMs = nonNegativeInteger(process.env.RESEARCH_ENTRY_DELAY_MS, DEFAULT_ENTRY_DELAY_MS, "RESEARCH_ENTRY_DELAY_MS");
  const reserveShareBps = positiveInteger(process.env.RESEARCH_REFERENCE_RESERVE_SHARE_BPS, DEFAULT_REFERENCE_RESERVE_SHARE_BPS, "RESEARCH_REFERENCE_RESERVE_SHARE_BPS");
  const maxReserveShareBps = positiveInteger(process.env.RESEARCH_MAX_RESERVE_SHARE_BPS, DEFAULT_MAX_RESERVE_SHARE_BPS, "RESEARCH_MAX_RESERVE_SHARE_BPS");
  const maxPriceImpactBps = positiveInteger(process.env.RESEARCH_MAX_PRICE_IMPACT_BPS, DEFAULT_MAX_PRICE_IMPACT_BPS, "RESEARCH_MAX_PRICE_IMPACT_BPS");
  const slippageBps = positiveInteger(process.env.RESEARCH_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS, "RESEARCH_SLIPPAGE_BPS");
  const followupBlocks = positiveInteger(process.env.BACKFILL_FOLLOWUP_BLOCKS, 300_000, "BACKFILL_FOLLOWUP_BLOCKS");
  const allBatches = (["v2", "v3"] as const).flatMap((version) =>
    lifecycleBatches(pools, version).map((poolBatch, batchIndex) => ({ version, batchIndex, pools: poolBatch })),
  );
  let poolsWritten = 0;
  let pointsWritten = 0;
  let labelsWritten = 0;
  let completedBatches = 0;

  for (const batch of allBatches) {
    const batchName = `batch-${String(batch.batchIndex).padStart(5, "0")}`;
    const outputPath = resolve(outputRoot, batch.version, `${batchName}.jsonl.gz`);
    const summaryPath = resolve(outputRoot, batch.version, `${batchName}.summary.json`);
    if (existsSync(outputPath)) {
      const summary = readExistingSummary(outputPath, summaryPath);
      poolsWritten += summary.pools;
      pointsWritten += summary.points;
      labelsWritten += summary.labels;
      completedBatches += 1;
      continue;
    }
    const logs = loadLogs(resolve(historyRoot, "raw", "activity", batch.version, batchName));
    const logsByPool = new Map<string, RpcLog[]>();
    for (const log of logs) {
      const key = log.address.toLowerCase();
      const grouped = logsByPool.get(key) ?? [];
      grouped.push(log);
      logsByPool.set(key, grouped);
    }
    const endBlock = batchCollectionEndBlock(batch.pools, backfillProgress.latestBlock, followupBlocks);
    const collectionEndAt = conservativeTimestamp(samples, endBlock);
    const rows = batch.pools.map((pool): ResearchPoolRow => {
      const events = (logsByPool.get(pool.address.toLowerCase()) ?? []).map((log, index) =>
        rawLogToEvent(log, batch.version, samples, index + 1));
      const points = normalizeAmmLogs(pool, events);
      const lifecycle = buildLifecycleLabel(points, { minimumEntryDelayMs: entryDelayMs, datasetEnd: collectionEndAt });
      const execution = executionAtEntry({
        points,
        lifecycle,
        reserveShareBps,
        maxReserveShareBps,
        maxPriceImpactBps,
        slippageBps,
      });
      poolsWritten += 1;
      pointsWritten += points.length;
      labelsWritten += Number(lifecycle !== null);
      return { schemaVersion: 1, pool, collectionEndAt, points, lifecycle, execution };
    });
    writeGzipAtomic(outputPath, rows);
    const summary = summarizeRows(rows);
    writeJsonAtomic(summaryPath, summary);
    completedBatches += 1;
    const progress: DatasetProgress = {
      status: completedBatches === allBatches.length ? "complete" : "running",
      completedBatches,
      totalBatches: allBatches.length,
      poolsWritten,
      pointsWritten,
      labelsWritten,
      updatedAt: Date.now(),
    };
    writeJsonAtomic(resolve(outputRoot, "progress.json"), progress);
    process.stdout.write(`${batch.version}/${basename(outputPath)} pools=${summary.pools} points=${summary.points}\n`);
  }

  writeJsonAtomic(resolve(outputRoot, "manifest.json"), {
    schemaVersion: 1,
    status: "complete",
    historyRoot,
    backfillLatestBlock: backfillProgress.latestBlock,
    blockTimeSamples: samples.length,
    timestampPolicy: "next sampled block, no more than BLOCK_TIME_STEP blocks ahead",
    entryDelayMs,
    execution: {
      referenceReserveShareBps: reserveShareBps,
      maxReserveShareBps,
      maxPriceImpactBps,
      slippageBps,
      strictRequiresKnownTaxAndSellability: true,
      sensitivityRelaxesOnlyUnknownTaxAndSellability: true,
      warning: "Reserve-share sensitivity is not a fixed-capital profitability result.",
    },
    totalBatches: allBatches.length,
    completedBatches,
    poolsWritten,
    pointsWritten,
    labelsWritten,
    completedAt: Date.now(),
  });
}

if (process.argv[1]?.endsWith("/build-dataset.js")) await main();
