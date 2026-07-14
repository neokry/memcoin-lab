import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { loadConfig } from "../config.js";
import { CHAIN_ID } from "../constants.js";
import { EventEngine, type AmmLogEvent, type InternalEvent, type PoolDiscoveredEvent } from "../engine/index.js";
import { RpcClient, type RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";
import { ACTIVITY_TOPICS, activityName } from "./cryo.js";
import { readEventsJsonl, writeEventsJsonl, writeJsonAtomic } from "./event-io.js";

const ADDRESS_BATCH_SIZE = 40;
const DEFAULT_BLOCK_CHUNK = 10_000;

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function batches<T>(values: readonly T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) output.push(values.slice(index, index + size));
  return output;
}

function logKey(log: RpcLog): string {
  return `${log.transactionHash.toLowerCase()}:${log.logIndex.toLowerCase()}`;
}

function numeric(hex: Hex | undefined, name: string): number {
  if (hex === undefined) throw new Error(`RPC log is missing ${name}`);
  return Number.parseInt(hex, 16);
}

async function timestampsFor(
  rpc: RpcClient,
  blocks: readonly number[],
  cachePath: string,
  seed: ReadonlyMap<number, number>,
): Promise<Map<number, number>> {
  const cached = existsSync(cachePath)
    ? JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, number>
    : {};
  for (const [block, timestamp] of seed) cached[String(block)] = timestamp;
  const missing = blocks.filter((block) => cached[String(block)] === undefined);
  for (const batch of batches(missing, 10)) {
    let values: number[] | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        values = await rpc.getBlockTimestamps(batch);
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000 * 2 ** attempt));
      }
    }
    if (values === undefined) throw new Error("Timestamp batch exhausted retries");
    batch.forEach((block, index) => {
      const timestamp = values?.[index];
      if (timestamp === undefined) throw new Error(`Missing timestamp for block ${block}`);
      cached[String(block)] = timestamp;
    });
    writeJsonAtomic(cachePath, cached);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  writeJsonAtomic(cachePath, cached);
  return new Map(Object.entries(cached).map(([block, timestamp]) => [Number(block), timestamp]));
}

export async function extractGroupedActivity(input: {
  rpc: RpcClient;
  pools: readonly PoolRecord[];
  startBlock: number;
  endBlock: number;
  blockChunk: number;
  onRequest?: () => void;
}): Promise<RpcLog[]> {
  const deduped = new Map<string, RpcLog>();
  for (const version of ["v2", "v3"] as const) {
    const addresses = input.pools.filter((pool) => pool.ammVersion === version).map((pool) => pool.address);
    for (const addressBatch of batches<Address>(addresses, ADDRESS_BATCH_SIZE)) {
      for (let fromBlock = input.startBlock; fromBlock < input.endBlock; fromBlock += input.blockChunk) {
        const toBlock = Math.min(input.endBlock - 1, fromBlock + input.blockChunk - 1);
        input.onRequest?.();
        const logs = await input.rpc.getGroupedLogs({
          addresses: addressBatch,
          topic0s: Object.values(ACTIVITY_TOPICS[version]),
          fromBlock,
          toBlock,
        });
        for (const log of logs) deduped.set(logKey(log), log);
      }
    }
  }
  return [...deduped.values()].sort((left, right) =>
    numeric(left.blockNumber, "blockNumber") - numeric(right.blockNumber, "blockNumber") ||
    numeric(left.transactionIndex, "transactionIndex") - numeric(right.transactionIndex, "transactionIndex") ||
    numeric(left.logIndex, "logIndex") - numeric(right.logIndex, "logIndex"),
  );
}

async function main(): Promise<void> {
  const sourcePath = resolve(process.argv[2] ?? "");
  const startBlock = positiveInteger(process.argv[3], "start block");
  const endBlock = positiveInteger(process.argv[4], "end block");
  if (endBlock <= startBlock) throw new Error("end block must be greater than start block");
  if (!existsSync(sourcePath)) throw new Error(`Pool event source not found: ${sourcePath}`);
  const outputRoot = resolve(process.argv[5] ?? `data/history/grouped/${startBlock}-${endBlock - 1}`);
  const blockChunk = positiveInteger(process.env.GROUPED_BLOCK_CHUNK ?? String(DEFAULT_BLOCK_CHUNK), "GROUPED_BLOCK_CHUNK");
  const sourceEvents = readEventsJsonl(sourcePath);
  const poolEvents = sourceEvents.filter((event): event is PoolDiscoveredEvent => event.type === "pool.discovered");
  const pools = [...new Map(poolEvents.map((event) => [event.payload.address.toLowerCase(), event.payload])).values()];
  if (pools.length === 0) throw new Error("Pool event source contains no discovered pools");

  const config = loadConfig();
  const rpc = new RpcClient(config.publicRpcUrl);
  let rpcRequests = 0;
  const logs = await extractGroupedActivity({
    rpc, pools, startBlock, endBlock, blockChunk,
    onRequest: () => { rpcRequests += 1; },
  });

  const versions = new Map(pools.map((pool) => [pool.address.toLowerCase(), pool.ammVersion]));
  const seedTimestamps = new Map<number, number>();
  for (const event of sourceEvents) {
    if (event.type === "amm.log") seedTimestamps.set(event.payload.blockNumber, event.observedAt);
    if (event.type === "pool.discovered" && event.payload.createdBlock !== null) {
      seedTimestamps.set(event.payload.createdBlock, event.observedAt);
    }
  }
  const blocks = [...new Set(logs.map((log) => numeric(log.blockNumber, "blockNumber")))].sort((a, b) => a - b);
  const timestamps = await timestampsFor(rpc, blocks, resolve(outputRoot, "block-timestamps.json"), seedTimestamps);

  const ordered: Array<{ block: number; transaction: number; log: number; event: InternalEvent }> = [];
  for (const poolEvent of poolEvents) {
    const block = poolEvent.payload.createdBlock;
    if (block === null || block < startBlock || block >= endBlock) continue;
    ordered.push({ block, transaction: 0, log: -1, event: poolEvent });
  }
  for (const log of logs) {
    const version = versions.get(log.address.toLowerCase());
    if (version === undefined) throw new Error(`Log address is not a known pool: ${log.address}`);
    const blockNumber = numeric(log.blockNumber, "blockNumber");
    const topic0 = log.topics[0];
    if (topic0 === undefined) throw new Error("Activity log has no topic0");
    const event: AmmLogEvent = {
      type: "amm.log",
      sequence: 0,
      observedAt: timestamps.get(blockNumber) ?? 0,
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
    ordered.push({ block: blockNumber, transaction: event.payload.transactionIndex, log: event.payload.logIndex, event });
  }
  ordered.sort((left, right) => left.block - right.block || left.transaction - right.transaction || left.log - right.log);
  const events = ordered.map(({ event }, index): InternalEvent => ({ ...event, sequence: index + 1 } as InternalEvent));
  const replayCheck = await new EventEngine([]).run(events, { mode: "replay" });
  writeEventsJsonl(resolve(outputRoot, "events.jsonl"), events);
  const manifest = {
    chainId: CHAIN_ID, sourcePath, startBlock, endBlock, pools: pools.length,
    activityEvents: logs.length, timestampedBlocks: blocks.length, rpcRequests,
    blockChunk, replayCheck,
  };
  writeJsonAtomic(resolve(outputRoot, "manifest.json"), manifest);
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1]?.endsWith("/grouped.js")) await main();
