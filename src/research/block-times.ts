import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../config.js";
import { RpcClient } from "../sources/rpc.js";
import { writeJsonAtomic } from "../history/event-io.js";

export interface BlockTimeSample {
  readonly blockNumber: number;
  readonly timestampMs: number;
}

export function conservativeTimestamp(
  samples: readonly BlockTimeSample[],
  blockNumber: number,
): number {
  if (samples.length === 0) throw new Error("Block-time index is empty");
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((samples[middle]?.blockNumber ?? Infinity) < blockNumber) low = middle + 1;
    else high = middle;
  }
  const sample = samples[low];
  if (sample === undefined || sample.blockNumber < blockNumber) {
    throw new Error(`Block ${blockNumber} is beyond the block-time index`);
  }
  return sample.timestampMs;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

async function retry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < 5) await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000 * 2 ** attempt));
    }
  }
  throw lastError;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const outputPath = resolve(process.env.BLOCK_TIME_DB_PATH ?? "data/research/block-times.sqlite");
  const progressPath = resolve(process.env.BLOCK_TIME_PROGRESS_PATH ?? "data/research/block-times-progress.json");
  const step = positiveInteger(process.env.BLOCK_TIME_STEP, 25, "BLOCK_TIME_STEP");
  const requestsPerSecond = positiveInteger(process.env.BLOCK_TIME_REQUESTS_PER_SECOND, 3, "BLOCK_TIME_REQUESTS_PER_SECOND");
  if (requestsPerSecond > 10) throw new Error("BLOCK_TIME_REQUESTS_PER_SECOND may not exceed 10");
  mkdirSync(dirname(outputPath), { recursive: true });
  const db = new DatabaseSync(outputPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS block_times (
      block_number INTEGER PRIMARY KEY,
      timestamp_ms INTEGER NOT NULL
    );
  `);
  const rpc = new RpcClient(config.publicRpcUrl);
  const latestBlock = await rpc.getBlockNumber();
  const maxRow = db.prepare("SELECT max(block_number) AS block_number FROM block_times").get() as
    { block_number: number | null };
  let nextBlock = maxRow.block_number === null ? 0 : maxRow.block_number + step;
  let requests = 0;
  let samples = Number((db.prepare("SELECT count(*) AS count FROM block_times").get() as { count: number }).count);
  const insert = db.prepare("INSERT OR REPLACE INTO block_times(block_number, timestamp_ms) VALUES (?, ?)");
  const delayMs = Math.ceil(1_000 / requestsPerSecond);

  while (nextBlock <= latestBlock) {
    const blocks: number[] = [];
    for (let index = 0; index < 10 && nextBlock <= latestBlock; index += 1) {
      blocks.push(nextBlock);
      nextBlock += step;
    }
    const timestamps = await retry(() => rpc.getBlockTimestamps(blocks));
    db.exec("BEGIN");
    try {
      blocks.forEach((block, index) => {
        const timestamp = timestamps[index];
        if (timestamp === undefined) throw new Error(`Missing timestamp for block ${block}`);
        insert.run(block, timestamp);
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    requests += 1;
    samples += blocks.length;
    writeJsonAtomic(progressPath, {
      status: "running",
      latestBlock,
      step,
      samples,
      requests,
      lastBlock: blocks.at(-1),
      updatedAt: Date.now(),
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
  }

  if (latestBlock % step !== 0) {
    const [timestamp] = await retry(() => rpc.getBlockTimestamps([latestBlock]));
    if (timestamp === undefined) throw new Error(`Missing timestamp for block ${latestBlock}`);
    insert.run(latestBlock, timestamp);
    samples += 1;
    requests += 1;
  }
  writeJsonAtomic(progressPath, {
    status: "complete",
    latestBlock,
    step,
    samples,
    requests,
    lastBlock: latestBlock,
    updatedAt: Date.now(),
  });
  db.close();
}

if (process.argv[1]?.endsWith("/block-times.js")) await main();
