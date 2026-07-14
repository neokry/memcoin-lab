import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { getAddress } from "viem";
import { loadConfig } from "../config.js";
import { FACTORIES } from "../constants.js";
import { EventEngine, type InternalEvent } from "../engine/index.js";
import { RpcClient } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";
import {
  ACTIVITY_TOPICS,
  FACTORY_TOPICS,
  activityName,
  cryoRowToRpcLog,
  decodeCryoFactoryRows,
  readCryoLogDirectory,
  runCryoLogs,
  type CryoLogRow,
} from "./cryo.js";

const MAX_PILOT_BLOCKS = 50_000;

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function blockTimestamps(input: {
  rpc: RpcClient;
  blocks: readonly number[];
  cachePath: string;
  requestsPerSecond: number;
}): Promise<Map<number, number>> {
  const cached = existsSync(input.cachePath)
    ? JSON.parse(readFileSync(input.cachePath, "utf8")) as Record<string, number>
    : {};
  const delayMs = Math.ceil(1_000 / input.requestsPerSecond);
  const missing = input.blocks.filter((block) => cached[String(block)] === undefined);
  for (const batch of batches(missing, 10)) {
    let timestamps: number[] | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        timestamps = await input.rpc.getBlockTimestamps(batch);
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await sleep(1_000 * 2 ** attempt);
      }
    }
    if (timestamps === undefined) throw new Error("Timestamp batch exhausted retries");
    batch.forEach((block, index) => {
      const timestamp = timestamps[index];
      if (timestamp === undefined) throw new Error(`Missing batch timestamp for block ${block}`);
      cached[String(block)] = timestamp;
    });
    writeJsonAtomic(input.cachePath, cached);
    await sleep(delayMs);
  }
  writeJsonAtomic(input.cachePath, cached);
  return new Map(Object.entries(cached).map(([block, timestamp]) => [Number(block), timestamp]));
}

function batches<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

interface OrderedSource {
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly version: AmmVersion;
  readonly factoryPool?: PoolRecord;
  readonly activityRow?: CryoLogRow;
}

function sourceOrder(left: OrderedSource, right: OrderedSource): number {
  return left.blockNumber - right.blockNumber ||
    left.transactionIndex - right.transactionIndex ||
    left.logIndex - right.logIndex;
}

function normalizeEvents(
  sources: readonly OrderedSource[],
  timestamps: ReadonlyMap<number, number>,
): InternalEvent[] {
  return [...sources].sort(sourceOrder).map((source, index): InternalEvent => {
    const observedAt = timestamps.get(source.blockNumber);
    if (observedAt === undefined) throw new Error(`Missing timestamp for block ${source.blockNumber}`);
    if (source.factoryPool !== undefined) {
      return {
        type: "pool.discovered",
        sequence: index + 1,
        observedAt,
        payload: source.factoryPool,
      };
    }
    const row = source.activityRow;
    if (row === undefined) throw new Error("Historical source has no payload");
    const log = cryoRowToRpcLog(row);
    return {
      type: "amm.log",
      sequence: index + 1,
      observedAt,
      payload: {
        chainId: row.chain_id,
        ammVersion: source.version,
        eventName: activityName(source.version, row.topic0),
        poolAddress: getAddress(row.address),
        blockNumber: row.block_number,
        transactionIndex: row.transaction_index,
        logIndex: row.log_index,
        transactionHash: row.transaction_hash,
        topics: log.topics,
        data: row.data,
      },
    };
  });
}

async function main(): Promise<void> {
  const startBlock = positiveInteger(process.argv[2], "start block");
  const endBlock = positiveInteger(process.argv[3], "end block");
  if (endBlock <= startBlock || endBlock - startBlock > MAX_PILOT_BLOCKS) {
    throw new Error(`Pilot range must contain 1-${MAX_PILOT_BLOCKS} blocks (end is exclusive)`);
  }

  const config = loadConfig();
  const executable = resolve(process.env.CRYO_BIN ?? `${homedir()}/.cargo/bin/cryo`);
  if (!existsSync(executable)) throw new Error(`Cryo executable not found at ${executable}`);
  const requestsPerSecond = positiveInteger(
    process.env.CRYO_REQUESTS_PER_SECOND ?? "2",
    "CRYO_REQUESTS_PER_SECOND",
  );
  const maxConcurrentRequests = positiveInteger(
    process.env.CRYO_MAX_CONCURRENT_REQUESTS ?? "2",
    "CRYO_MAX_CONCURRENT_REQUESTS",
  );
  if (requestsPerSecond > 10 || maxConcurrentRequests > 10) {
    throw new Error("Cryo pilot rate and concurrency limits may not exceed 10");
  }

  const outputRoot = resolve(
    process.env.HISTORY_OUTPUT_DIR ?? `data/history/pilot/${startBlock}-${endBlock - 1}`,
  );
  mkdirSync(outputRoot, { recursive: true });

  const factoryRows = new Map<AmmVersion, CryoLogRow[]>();
  const pools = new Map<AmmVersion, PoolRecord[]>();
  for (const version of ["v2", "v3"] as const) {
    const outputDir = resolve(outputRoot, `${version}-factory`);
    await runCryoLogs({
      executable,
      rpcUrl: config.publicRpcUrl,
      startBlock,
      endBlock,
      addresses: [FACTORIES[version]],
      topics: [FACTORY_TOPICS[version]],
      outputDir,
      requestsPerSecond,
      maxConcurrentRequests,
    });
    const rows = readCryoLogDirectory(outputDir);
    factoryRows.set(version, rows);
    pools.set(version, decodeCryoFactoryRows(rows, version));
  }

  // Cryo expands multiple addresses and topics as a Cartesian request set.
  // On this thin chain, topic-only extraction plus local pool filtering is much cheaper.
  const activityOutputDir = resolve(outputRoot, "activity-all");
  await runCryoLogs({
    executable,
    rpcUrl: config.publicRpcUrl,
    startBlock,
    endBlock,
    addresses: [],
    topics: [
      ...Object.values(ACTIVITY_TOPICS.v2),
      ...Object.values(ACTIVITY_TOPICS.v3),
    ],
    outputDir: activityOutputDir,
    requestsPerSecond,
    maxConcurrentRequests,
  });
  const poolVersions = new Map<string, AmmVersion>();
  for (const version of ["v2", "v3"] as const) {
    for (const pool of pools.get(version) ?? []) {
      poolVersions.set(pool.address.toLowerCase(), version);
    }
  }
  const activityRows = new Map<AmmVersion, CryoLogRow[]>([["v2", []], ["v3", []]]);
  for (const row of readCryoLogDirectory(activityOutputDir)) {
    const version = poolVersions.get(row.address.toLowerCase());
    if (version !== undefined) activityRows.get(version)?.push(row);
  }

  const sources: OrderedSource[] = [];
  for (const version of ["v2", "v3"] as const) {
    const rows = factoryRows.get(version) ?? [];
    const versionPools = pools.get(version) ?? [];
    rows.forEach((row, index) => {
      const factoryPool = versionPools[index];
      if (factoryPool === undefined) throw new Error("Factory row and pool counts diverged");
      sources.push({
        blockNumber: row.block_number,
        transactionIndex: row.transaction_index,
        logIndex: row.log_index,
        version,
        factoryPool,
      });
    });
    for (const row of activityRows.get(version) ?? []) {
      sources.push({
        blockNumber: row.block_number,
        transactionIndex: row.transaction_index,
        logIndex: row.log_index,
        version,
        activityRow: row,
      });
    }
  }

  const uniqueBlocks = [...new Set(sources.map((source) => source.blockNumber))].sort(
    (left, right) => left - right,
  );
  const timestamps = await blockTimestamps({
    rpc: new RpcClient(config.publicRpcUrl),
    blocks: uniqueBlocks,
    cachePath: resolve(outputRoot, "block-timestamps.json"),
    requestsPerSecond,
  });
  const events = normalizeEvents(sources, timestamps);
  const replayCheck = await new EventEngine([]).run(events, { mode: "replay" });
  writeFileSync(
    resolve(outputRoot, "events.jsonl"),
    events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : ""),
    "utf8",
  );

  const summary = {
    chainId: 4663,
    startBlock,
    endBlock,
    outputRoot,
    v2Pools: pools.get("v2")?.length ?? 0,
    v3Pools: pools.get("v3")?.length ?? 0,
    v2ActivityEvents: activityRows.get("v2")?.length ?? 0,
    v3ActivityEvents: activityRows.get("v3")?.length ?? 0,
    timestampedBlocks: uniqueBlocks.length,
    replayCheck,
  };
  writeJsonAtomic(resolve(outputRoot, "manifest.json"), summary);
  console.log(JSON.stringify(summary, null, 2));
}

await main();
