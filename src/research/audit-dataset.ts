import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { createGunzip } from "node:zlib";
import type { PoolRecord } from "../types.js";
import type {
  ExecutionDecision,
  NormalizedAmmPoint,
  PoolLifecycleLabel,
  ReturnHorizonLabel,
  VetoReason,
} from "./types.js";

const HORIZONS = ["m5", "h1", "h6"] as const;
const EXECUTION_MODES = ["strict", "sensitivity"] as const;
const VETO_REASONS: readonly VetoReason[] = [
  "missing_price",
  "missing_liquidity",
  "insufficient_liquidity",
  "excessive_price_impact",
  "unsupported_v3_quote",
  "unknown_token_tax",
  "unknown_sellability",
];

type HorizonName = typeof HORIZONS[number];
type ExecutionMode = typeof EXECUTION_MODES[number];
type AmmVersion = "v2" | "v3";

export interface ResearchDatasetRow {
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

export interface NumericStats {
  readonly count: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

interface NumericStatsAccumulator {
  count: number;
  sum: number;
  min: number | null;
  max: number | null;
}

export interface HorizonAudit {
  completeCount: number;
  incompleteCount: number;
  finalReturn: NumericStats;
  maxReturn: NumericStats;
  minReturn: NumericStats;
  maxDrawdown: NumericStats;
  hit2xBeforeMinus50Count: number;
  hit2xBeforeMinus50KnownCount: number;
}

interface HorizonAuditAccumulator extends Omit<HorizonAudit,
  "finalReturn" | "maxReturn" | "minReturn" | "maxDrawdown"> {
  finalReturn: NumericStatsAccumulator;
  maxReturn: NumericStatsAccumulator;
  minReturn: NumericStatsAccumulator;
  maxDrawdown: NumericStatsAccumulator;
}

export interface ExecutionAudit {
  evaluatedCount: number;
  acceptedCount: number;
  rejectedCount: number;
  unavailableCount: number;
  vetoCounts: Record<VetoReason, number>;
}

export interface DatasetAuditAggregate {
  poolCount: number;
  pointCount: number;
  labelCount: number;
  deadAtEndCount: number;
  horizons: Record<HorizonName, HorizonAudit>;
  execution: Record<ExecutionMode, ExecutionAudit>;
}

interface DatasetAuditAccumulator extends Omit<DatasetAuditAggregate, "horizons"> {
  horizons: Record<HorizonName, HorizonAuditAccumulator>;
}

export interface DatasetAuditReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly datasetRoot: string;
  readonly outputPath: string;
  readonly files: Readonly<Record<"total" | AmmVersion, number>>;
  readonly total: DatasetAuditAggregate;
  readonly byVersion: Readonly<Record<AmmVersion, DatasetAuditAggregate>>;
}

/** Pure aggregation entrypoint for tests and in-memory callers. */
export function aggregateDatasetRows(rows: Iterable<ResearchDatasetRow>): DatasetAuditAggregate {
  const accumulator = createAccumulator();
  for (const row of rows) addRow(accumulator, row);
  return finalizeAccumulator(accumulator);
}

/** Pure merge helper used to combine independently streamed partitions. */
export function mergeDatasetAggregates(
  left: DatasetAuditAggregate,
  right: DatasetAuditAggregate,
): DatasetAuditAggregate {
  const mergeHorizon = (a: HorizonAudit, b: HorizonAudit): HorizonAudit => ({
    completeCount: a.completeCount + b.completeCount,
    incompleteCount: a.incompleteCount + b.incompleteCount,
    finalReturn: mergeNumeric(a.finalReturn, b.finalReturn),
    maxReturn: mergeNumeric(a.maxReturn, b.maxReturn),
    minReturn: mergeNumeric(a.minReturn, b.minReturn),
    maxDrawdown: mergeNumeric(a.maxDrawdown, b.maxDrawdown),
    hit2xBeforeMinus50Count: a.hit2xBeforeMinus50Count + b.hit2xBeforeMinus50Count,
    hit2xBeforeMinus50KnownCount: a.hit2xBeforeMinus50KnownCount + b.hit2xBeforeMinus50KnownCount,
  });
  const mergeExecution = (a: ExecutionAudit, b: ExecutionAudit): ExecutionAudit => ({
    evaluatedCount: a.evaluatedCount + b.evaluatedCount,
    acceptedCount: a.acceptedCount + b.acceptedCount,
    rejectedCount: a.rejectedCount + b.rejectedCount,
    unavailableCount: a.unavailableCount + b.unavailableCount,
    vetoCounts: Object.fromEntries(VETO_REASONS.map((reason) =>
      [reason, a.vetoCounts[reason] + b.vetoCounts[reason]])) as Record<VetoReason, number>,
  });
  return {
    poolCount: left.poolCount + right.poolCount,
    pointCount: left.pointCount + right.pointCount,
    labelCount: left.labelCount + right.labelCount,
    deadAtEndCount: left.deadAtEndCount + right.deadAtEndCount,
    horizons: {
      m5: mergeHorizon(left.horizons.m5, right.horizons.m5),
      h1: mergeHorizon(left.horizons.h1, right.horizons.h1),
      h6: mergeHorizon(left.horizons.h6, right.horizons.h6),
    },
    execution: {
      strict: mergeExecution(left.execution.strict, right.execution.strict),
      sensitivity: mergeExecution(left.execution.sensitivity, right.execution.sensitivity),
    },
  };
}

export async function auditDataset(
  datasetRoot: string,
  outputPath: string,
): Promise<DatasetAuditReport> {
  const root = resolve(datasetRoot);
  const destination = resolve(outputPath);
  const total = createAccumulator();
  const byVersion = { v2: createAccumulator(), v3: createAccumulator() };
  const fileCounts = { total: 0, v2: 0, v3: 0 };

  for (const version of ["v2", "v3"] as const) {
    const directory = resolve(root, version);
    let names: string[];
    try {
      names = (await readdir(directory))
        .filter((name) => /^batch-.*\.jsonl\.gz$/.test(name))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    fileCounts[version] = names.length;
    fileCounts.total += names.length;
    for (const name of names) {
      const path = resolve(directory, name);
      await streamRows(path, (row) => {
        if (row.pool.ammVersion !== version) {
          throw new Error(`${path} contains ${row.pool.ammVersion} row in ${version} partition`);
        }
        addRow(total, row);
        addRow(byVersion[version], row);
      });
    }
  }
  if (fileCounts.total === 0) throw new Error(`No batch-*.jsonl.gz files found under ${root}`);

  const report: DatasetAuditReport = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    datasetRoot: root,
    outputPath: destination,
    files: fileCounts,
    total: finalizeAccumulator(total),
    byVersion: {
      v2: finalizeAccumulator(byVersion.v2),
      v3: finalizeAccumulator(byVersion.v3),
    },
  };
  await writeJsonAtomic(destination, report);
  return report;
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
      let row: unknown;
      try {
        row = JSON.parse(line) as unknown;
      } catch (error) {
        throw new SyntaxError(`${path}:${lineNumber}: invalid JSON: ${String(error)}`);
      }
      assertDatasetRow(row, path, lineNumber);
      consume(row);
    }
  } finally {
    lines.close();
    input.destroy();
    gunzip.destroy();
  }
}

function assertDatasetRow(value: unknown, path: string, lineNumber: number): asserts value is ResearchDatasetRow {
  if (typeof value !== "object" || value === null) throw new TypeError(`${path}:${lineNumber}: row is not an object`);
  const row = value as Partial<ResearchDatasetRow>;
  if (row.schemaVersion !== 1 || !Array.isArray(row.points) || row.pool === undefined || row.execution === undefined) {
    throw new TypeError(`${path}:${lineNumber}: invalid research dataset row`);
  }
}

function createAccumulator(): DatasetAuditAccumulator {
  return {
    poolCount: 0,
    pointCount: 0,
    labelCount: 0,
    deadAtEndCount: 0,
    horizons: { m5: createHorizon(), h1: createHorizon(), h6: createHorizon() },
    execution: { strict: createExecution(), sensitivity: createExecution() },
  };
}

function createHorizon(): HorizonAuditAccumulator {
  return {
    completeCount: 0,
    incompleteCount: 0,
    finalReturn: createNumeric(),
    maxReturn: createNumeric(),
    minReturn: createNumeric(),
    maxDrawdown: createNumeric(),
    hit2xBeforeMinus50Count: 0,
    hit2xBeforeMinus50KnownCount: 0,
  };
}

function createNumeric(): NumericStatsAccumulator {
  return { count: 0, sum: 0, min: null, max: null };
}

function createExecution(): ExecutionAudit {
  return {
    evaluatedCount: 0,
    acceptedCount: 0,
    rejectedCount: 0,
    unavailableCount: 0,
    vetoCounts: Object.fromEntries(VETO_REASONS.map((reason) => [reason, 0])) as Record<VetoReason, number>,
  };
}

function addRow(target: DatasetAuditAccumulator, row: ResearchDatasetRow): void {
  target.poolCount += 1;
  target.pointCount += row.points.length;
  if (row.lifecycle !== null) {
    target.labelCount += 1;
    target.deadAtEndCount += Number(row.lifecycle.deadAtEnd);
    for (const horizon of HORIZONS) addHorizon(target.horizons[horizon], row.lifecycle.horizons[horizon]);
  }
  for (const mode of EXECUTION_MODES) addExecution(target.execution[mode], row.execution[mode]);
}

function addHorizon(target: HorizonAuditAccumulator, label: ReturnHorizonLabel): void {
  if (!label.complete) {
    target.incompleteCount += 1;
    return;
  }
  target.completeCount += 1;
  addNumeric(target.finalReturn, label.finalReturn);
  addNumeric(target.maxReturn, label.maxReturn);
  addNumeric(target.minReturn, label.minReturn);
  addNumeric(target.maxDrawdown, label.maxDrawdown);
  if (label.hit2xBeforeMinus50 !== null) {
    target.hit2xBeforeMinus50KnownCount += 1;
    target.hit2xBeforeMinus50Count += Number(label.hit2xBeforeMinus50);
  }
}

function addNumeric(target: NumericStatsAccumulator, value: number | null): void {
  if (value === null || !Number.isFinite(value)) return;
  target.count += 1;
  target.sum += value;
  target.min = target.min === null ? value : Math.min(target.min, value);
  target.max = target.max === null ? value : Math.max(target.max, value);
}

function addExecution(target: ExecutionAudit, decision: ExecutionDecision | null): void {
  if (decision === null) {
    target.unavailableCount += 1;
    return;
  }
  target.evaluatedCount += 1;
  target.acceptedCount += Number(decision.accepted);
  target.rejectedCount += Number(!decision.accepted);
  for (const veto of decision.vetoes) target.vetoCounts[veto] += 1;
}

function finalizeAccumulator(source: DatasetAuditAccumulator): DatasetAuditAggregate {
  const horizon = (value: HorizonAuditAccumulator): HorizonAudit => ({
    completeCount: value.completeCount,
    incompleteCount: value.incompleteCount,
    finalReturn: finalizeNumeric(value.finalReturn),
    maxReturn: finalizeNumeric(value.maxReturn),
    minReturn: finalizeNumeric(value.minReturn),
    maxDrawdown: finalizeNumeric(value.maxDrawdown),
    hit2xBeforeMinus50Count: value.hit2xBeforeMinus50Count,
    hit2xBeforeMinus50KnownCount: value.hit2xBeforeMinus50KnownCount,
  });
  return {
    poolCount: source.poolCount,
    pointCount: source.pointCount,
    labelCount: source.labelCount,
    deadAtEndCount: source.deadAtEndCount,
    horizons: { m5: horizon(source.horizons.m5), h1: horizon(source.horizons.h1), h6: horizon(source.horizons.h6) },
    execution: structuredClone(source.execution),
  };
}

function finalizeNumeric(value: NumericStatsAccumulator): NumericStats {
  return {
    count: value.count,
    min: value.min,
    max: value.max,
    mean: value.count === 0 ? null : value.sum / value.count,
  };
}

function mergeNumeric(left: NumericStats, right: NumericStats): NumericStats {
  const count = left.count + right.count;
  return {
    count,
    min: left.min === null ? right.min : right.min === null ? left.min : Math.min(left.min, right.min),
    max: left.max === null ? right.max : right.max === null ? left.max : Math.max(left.max, right.max),
    mean: count === 0
      ? null
      : ((left.mean ?? 0) * left.count + (right.mean ?? 0) * right.count) / count,
  };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function main(): Promise<void> {
  const datasetRoot = process.argv[2] ?? process.env.RESEARCH_DATASET_DIR ?? "data/research/dataset";
  const outputPath = process.argv[3] ?? process.env.RESEARCH_AUDIT_PATH ?? "data/research/dataset-audit.json";
  const report = await auditDataset(datasetRoot, outputPath);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1]?.endsWith("/audit-dataset.js")) await main();
