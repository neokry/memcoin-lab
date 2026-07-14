import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Address, Hex } from "viem";
import { loadConfig } from "../config.js";
import { FACTORIES } from "../constants.js";
import { decodeFactoryLog } from "../scanner/discovery.js";
import { RpcClient, type RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";
import { ACTIVITY_TOPICS, FACTORY_TOPICS } from "./cryo.js";
import { writeJsonAtomic } from "./event-io.js";

const ADDRESS_BATCH_SIZE = 40;
const DEFAULT_FACTORY_CHUNK = 250_000;
const DEFAULT_ACTIVITY_CHUNK = 5_000;
const DEFAULT_FOLLOWUP_BLOCKS = 300_000;

interface BackfillProgress {
  status: "factory" | "activity" | "complete";
  latestBlock: number;
  factoryPools: number;
  activityLogs: number;
  completedFactoryChunks: number;
  completedActivityChunks: number;
  rpcRequests: number;
  updatedAt: number;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function batches<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function compactJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), "utf8");
  renameSync(temporary, path);
}

function readLogs(path: string): RpcLog[] {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(value)) throw new TypeError(`Backfill chunk is not an array: ${path}`);
  return value as RpcLog[];
}

class ThrottledRpc {
  private nextRequestAt = 0;
  requests = 0;

  constructor(
    readonly client: RpcClient,
    private readonly requestsPerSecond: number,
  ) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const delay = this.nextRequestAt - Date.now();
    if (delay > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, delay));
    this.nextRequestAt = Date.now() + Math.ceil(1_000 / this.requestsPerSecond);
    this.requests += 1;
    return operation();
  }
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

async function groupedRange(input: {
  rpc: ThrottledRpc;
  addresses: readonly Address[];
  topics: readonly Hex[];
  fromBlock: number;
  toBlock: number;
}): Promise<RpcLog[]> {
  try {
    return await retry(() => input.rpc.run(() => input.rpc.client.getGroupedLogs({
      addresses: input.addresses,
      topic0s: input.topics,
      fromBlock: input.fromBlock,
      toBlock: input.toBlock,
    })));
  } catch (error) {
    if (input.fromBlock >= input.toBlock) throw error;
    const middle = Math.floor((input.fromBlock + input.toBlock) / 2);
    const left = await groupedRange({ ...input, toBlock: middle });
    const right = await groupedRange({ ...input, fromBlock: middle + 1 });
    return [...left, ...right];
  }
}

export function lifecycleBatches(
  pools: readonly PoolRecord[],
  version: AmmVersion,
): PoolRecord[][] {
  return batches(
    pools
      .filter((pool) => pool.ammVersion === version && pool.createdBlock !== null)
      .sort((left, right) => (left.createdBlock ?? 0) - (right.createdBlock ?? 0)),
    ADDRESS_BATCH_SIZE,
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  const outputRoot = resolve(process.env.BACKFILL_OUTPUT_DIR ?? "data/history/full");
  const factoryChunk = positiveInteger(process.env.BACKFILL_FACTORY_CHUNK, DEFAULT_FACTORY_CHUNK, "BACKFILL_FACTORY_CHUNK");
  const activityChunk = positiveInteger(process.env.BACKFILL_ACTIVITY_CHUNK, DEFAULT_ACTIVITY_CHUNK, "BACKFILL_ACTIVITY_CHUNK");
  const followupBlocks = positiveInteger(process.env.BACKFILL_FOLLOWUP_BLOCKS, DEFAULT_FOLLOWUP_BLOCKS, "BACKFILL_FOLLOWUP_BLOCKS");
  const requestsPerSecond = positiveInteger(process.env.BACKFILL_REQUESTS_PER_SECOND, 3, "BACKFILL_REQUESTS_PER_SECOND");
  if (requestsPerSecond > 10) throw new Error("BACKFILL_REQUESTS_PER_SECOND may not exceed 10");

  const rawRpc = new RpcClient(config.publicRpcUrl);
  const latestBlock = await rawRpc.getBlockNumber();
  const rpc = new ThrottledRpc(rawRpc, requestsPerSecond);
  const progressPath = resolve(outputRoot, "progress.json");
  const progress: BackfillProgress = {
    status: "factory",
    latestBlock,
    factoryPools: 0,
    activityLogs: 0,
    completedFactoryChunks: 0,
    completedActivityChunks: 0,
    rpcRequests: 0,
    updatedAt: Date.now(),
  };
  const checkpoint = (): void => {
    progress.rpcRequests = rpc.requests;
    progress.updatedAt = Date.now();
    writeJsonAtomic(progressPath, progress);
  };

  const pools: PoolRecord[] = [];
  for (const version of ["v2", "v3"] as const) {
    for (let fromBlock = 0; fromBlock <= latestBlock; fromBlock += factoryChunk) {
      const toBlock = Math.min(latestBlock, fromBlock + factoryChunk - 1);
      const path = resolve(outputRoot, "raw", "factories", version, `${fromBlock}-${toBlock}.json`);
      let logs: RpcLog[];
      if (existsSync(path)) {
        logs = readLogs(path);
      } else {
        logs = await retry(() => rpc.run(() => rawRpc.getLogs({
          address: FACTORIES[version],
          topic0: FACTORY_TOPICS[version],
          fromBlock,
          toBlock,
        })));
        compactJsonAtomic(path, logs);
      }
      pools.push(...logs.map((log) => decodeFactoryLog(log, version)));
      progress.completedFactoryChunks += 1;
      progress.factoryPools = pools.length;
      checkpoint();
    }
  }

  const uniquePools = [...new Map(pools.map((pool) => [pool.address.toLowerCase(), pool])).values()];
  compactJsonAtomic(resolve(outputRoot, "pools.json"), uniquePools);
  progress.status = "activity";
  progress.factoryPools = uniquePools.length;
  checkpoint();

  for (const version of ["v2", "v3"] as const) {
    for (const [batchIndex, poolBatch] of lifecycleBatches(uniquePools, version).entries()) {
      const createdBlocks = poolBatch.flatMap((pool) => pool.createdBlock === null ? [] : [pool.createdBlock]);
      const startBlock = Math.min(...createdBlocks);
      const endBlock = Math.min(latestBlock, Math.max(...createdBlocks) + followupBlocks);
      const addresses = poolBatch.map((pool) => pool.address);
      for (let fromBlock = startBlock; fromBlock <= endBlock; fromBlock += activityChunk) {
        const toBlock = Math.min(endBlock, fromBlock + activityChunk - 1);
        const path = resolve(
          outputRoot,
          "raw",
          "activity",
          version,
          `batch-${String(batchIndex).padStart(5, "0")}`,
          `${fromBlock}-${toBlock}.json`,
        );
        let logs: RpcLog[];
        if (existsSync(path)) {
          logs = readLogs(path);
        } else {
          logs = await groupedRange({
            rpc,
            addresses,
            topics: Object.values(ACTIVITY_TOPICS[version]),
            fromBlock,
            toBlock,
          });
          compactJsonAtomic(path, logs);
        }
        progress.activityLogs += logs.length;
        progress.completedActivityChunks += 1;
        checkpoint();
      }
    }
  }

  progress.status = "complete";
  checkpoint();
  console.log(JSON.stringify(progress, null, 2));
}

if (process.argv[1]?.endsWith("/backfill.js")) await main();
