import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  parseOracleExitManifest,
  type OracleExitManifest,
} from "../oracle/types.js";
import { RpcClient } from "../sources/rpc.js";

const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 100;
const DEFAULT_BATCH_DELAY_MS = 100;
const DEFAULT_MAX_ATTEMPTS = 6;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;

export interface ExitTimestampSource {
  getBlockTimestamps(blockNumbers: readonly number[]): Promise<number[]>;
}

export interface ExitTimestampAnnotationOptions {
  readonly batchSize?: number;
  readonly batchDelayMs?: number;
  readonly maxAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface IndexSearcherExitTimestampsInput {
  readonly sourcePath: string;
  readonly outputPath: string;
  readonly timestampSource: ExitTimestampSource;
  readonly options?: ExitTimestampAnnotationOptions;
}

interface ResolvedOptions {
  readonly batchSize: number;
  readonly batchDelayMs: number;
  readonly maxAttempts: number;
  readonly retryBaseDelayMs: number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

interface SourceSnapshot {
  readonly identity: string;
  readonly bytes: Buffer;
}

/** Adds exact millisecond timestamps without mutating or reordering manifest cases. */
export async function annotateSearcherExitTimestamps(
  manifestValue: unknown,
  timestampSource: ExitTimestampSource,
  options: ExitTimestampAnnotationOptions = {},
): Promise<OracleExitManifest> {
  const manifest = parseOracleExitManifest(manifestValue);
  const resolved = resolveOptions(options);
  const blocks = [...new Set(manifest.cases.map((candidate) => candidate.exitBlockNumber))]
    .sort((left, right) => left - right);
  const timestampByBlock = new Map<number, number>();

  for (let offset = 0; offset < blocks.length; offset += resolved.batchSize) {
    const batch = blocks.slice(offset, offset + resolved.batchSize);
    const timestamps = await fetchTimestampBatch(batch, timestampSource, resolved);
    batch.forEach((blockNumber, index) => {
      timestampByBlock.set(blockNumber, timestamps[index]!);
    });
    if (offset + batch.length < blocks.length && resolved.batchDelayMs > 0) {
      await resolved.sleep(resolved.batchDelayMs);
    }
  }

  return parseOracleExitManifest({
    ...manifest,
    cases: manifest.cases.map((candidate) => ({
      ...candidate,
      exitAt: timestampByBlock.get(candidate.exitBlockNumber),
    })),
  });
}

/** Reads, annotates, verifies immutability, and atomically writes a distinct artifact. */
export async function indexSearcherExitTimestamps(
  input: IndexSearcherExitTimestampsInput,
): Promise<OracleExitManifest> {
  const sourcePath = resolve(input.sourcePath);
  const outputPath = resolve(input.outputPath);
  assertOutputDoesNotAliasSource(sourcePath, outputPath);
  const source = readStableSnapshot(sourcePath);
  const manifest = await annotateSearcherExitTimestamps(
    JSON.parse(source.bytes.toString("utf8")) as unknown,
    input.timestampSource,
    input.options,
  );
  const current = readStableSnapshot(sourcePath);
  if (current.identity !== source.identity || !current.bytes.equals(source.bytes)) {
    throw new Error(`Source exit manifest changed while indexing timestamps: ${sourcePath}`);
  }
  assertOutputDoesNotAliasSource(sourcePath, outputPath);
  writeJsonAtomic(outputPath, manifest);
  return manifest;
}

async function fetchTimestampBatch(
  blocks: readonly number[],
  timestampSource: ExitTimestampSource,
  options: ResolvedOptions,
): Promise<readonly number[]> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    try {
      const timestamps = await timestampSource.getBlockTimestamps(blocks);
      validateTimestampBatch(blocks, timestamps);
      return timestamps;
    } catch (error) {
      lastError = error;
      if (attempt < options.maxAttempts) {
        const backoff = Math.min(
          MAX_DELAY_MS,
          options.retryBaseDelayMs * 2 ** (attempt - 1),
        );
        if (backoff > 0) await options.sleep(backoff);
      }
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `Failed to fetch exact exit timestamps for ${blocks.length} blocks after ${options.maxAttempts} attempts: ${detail}`,
  );
}

function validateTimestampBatch(
  blocks: readonly number[],
  timestamps: readonly number[],
): void {
  if (timestamps.length !== blocks.length) {
    throw new Error(
      `Timestamp source returned ${timestamps.length} results for ${blocks.length} requested blocks`,
    );
  }
  timestamps.forEach((timestamp, index) => {
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw new TypeError(`Timestamp for block ${blocks[index]} must be a positive safe integer`);
    }
  });
}

function resolveOptions(options: ExitTimestampAnnotationOptions): ResolvedOptions {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const batchDelayMs = options.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  positiveBoundedInteger(batchSize, MAX_BATCH_SIZE, "batchSize");
  nonNegativeBoundedInteger(batchDelayMs, MAX_DELAY_MS, "batchDelayMs");
  positiveBoundedInteger(maxAttempts, 10, "maxAttempts");
  nonNegativeBoundedInteger(retryBaseDelayMs, MAX_DELAY_MS, "retryBaseDelayMs");
  return {
    batchSize,
    batchDelayMs,
    maxAttempts,
    retryBaseDelayMs,
    sleep: options.sleep ?? delay,
  };
}

function readStableSnapshot(path: string): SourceSnapshot {
  const before = statIdentity(path);
  const bytes = readFileSync(path);
  const after = statIdentity(path);
  if (before !== after) throw new Error(`Source exit manifest changed while reading: ${path}`);
  return { identity: after, bytes };
}

function assertOutputDoesNotAliasSource(sourcePath: string, outputPath: string): void {
  for (const candidate of [outputPath, `${outputPath}.tmp`]) {
    if (sameFile(sourcePath, candidate)) {
      throw new Error("Output exit manifest must not overwrite or alias the source manifest");
    }
  }
}

function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return realpathSync(left) === realpathSync(right)
    || (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function positiveBoundedInteger(value: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new RangeError(`${name} must be a positive integer no greater than ${maximum}`);
  }
}

function nonNegativeBoundedInteger(value: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${name} must be a non-negative integer no greater than ${maximum}`);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export async function main(): Promise<void> {
  const sourcePath = process.argv[2];
  const outputPath = process.argv[3];
  if (sourcePath === undefined || outputPath === undefined || process.argv.length > 4) {
    throw new Error("Usage: index-searcher-exit-timestamps <exit-manifest> <output-manifest>");
  }
  const config = loadConfig();
  const manifest = await indexSearcherExitTimestamps({
    sourcePath,
    outputPath,
    timestampSource: new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl),
  });
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    cases: manifest.cases.length,
    uniqueExitBlocks: new Set(manifest.cases.map((candidate) => candidate.exitBlockNumber)).size,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
