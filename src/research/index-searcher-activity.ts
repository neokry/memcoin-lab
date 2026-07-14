import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { relative, resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { QUOTE_TOKENS } from "../constants.js";
import { ACTIVITY_TOPICS } from "../history/cryo.js";
import type { RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";

export interface IndexedSearcherSwap {
  readonly ammVersion: AmmVersion;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteTokenIndex: 0 | 1;
  readonly poolCreatedBlock: number;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  readonly eventSender: Address;
  readonly eventRecipient: Address;
  readonly side: "buy" | "sell" | "ambiguous";
  readonly quoteDeltaRaw: string;
  readonly tokenDeltaRaw: string;
}

export interface SearcherIndexReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly quoteAddress: Address;
  readonly databasePath: string;
  readonly source: {
    readonly poolsPath: string;
    readonly rawRoot: string;
    readonly filesCompleted: number;
    readonly rawLogsRead: number;
  };
  readonly coverage: {
    readonly quotePools: number;
    readonly indexedSwaps: number;
    readonly buySwaps: number;
    readonly sellSwaps: number;
    readonly ambiguousSwaps: number;
    readonly distinctPools: number;
    readonly distinctRecipients: number;
    readonly distinctTransactions: number;
  };
}

interface QuotePool {
  readonly address: Address;
  readonly ammVersion: AmmVersion;
  readonly tokenAddress: Address;
  readonly quoteTokenIndex: 0 | 1;
  readonly createdBlock: number;
}

export interface RawSearcherLog extends RpcLog {
  readonly transactionIndex?: Hex;
}

interface SourceFileRow {
  readonly size_bytes: number;
  readonly modified_ms: number;
}

const ADDRESS_WORD = /^0x[0-9a-fA-F]{64}$/u;

export function decodeIndexedSearcherSwap(log: RawSearcherLog, pool: QuotePool): IndexedSearcherSwap | null {
  if (log.address.toLowerCase() !== pool.address.toLowerCase()) return null;
  const expectedTopic = ACTIVITY_TOPICS[pool.ammVersion].swap.toLowerCase();
  if (log.topics[0]?.toLowerCase() !== expectedTopic) return null;
  if (log.topics.length < 3) throw new TypeError("Swap event is missing indexed sender or recipient");

  let quoteDelta: bigint;
  let tokenDelta: bigint;
  if (pool.ammVersion === "v2") {
    const words = unsignedWords(log.data, 4);
    const quoteIn = words[pool.quoteTokenIndex]!;
    const tokenIn = words[1 - pool.quoteTokenIndex]!;
    const quoteOut = words[2 + pool.quoteTokenIndex]!;
    const tokenOut = words[3 - pool.quoteTokenIndex]!;
    quoteDelta = quoteIn - quoteOut;
    tokenDelta = tokenOut - tokenIn;
  } else {
    const words = signedWords(log.data, 5);
    quoteDelta = words[pool.quoteTokenIndex]!;
    tokenDelta = -words[1 - pool.quoteTokenIndex]!;
  }

  const side = quoteDelta > 0n && tokenDelta > 0n
    ? "buy"
    : quoteDelta < 0n && tokenDelta < 0n
      ? "sell"
      : "ambiguous";
  return {
    ammVersion: pool.ammVersion,
    poolAddress: pool.address,
    tokenAddress: pool.tokenAddress,
    quoteTokenIndex: pool.quoteTokenIndex,
    poolCreatedBlock: pool.createdBlock,
    blockNumber: hexInteger(log.blockNumber, "block number"),
    transactionIndex: hexInteger(log.transactionIndex ?? "0x0", "transaction index"),
    logIndex: hexInteger(log.logIndex, "log index"),
    transactionHash: log.transactionHash,
    eventSender: topicAddress(log.topics[1]!, "sender"),
    eventRecipient: topicAddress(log.topics[2]!, "recipient"),
    side,
    quoteDeltaRaw: quoteDelta.toString(),
    tokenDeltaRaw: tokenDelta.toString(),
  };
}

export function buildSearcherActivityIndex(input: {
  readonly poolsPath: string;
  readonly rawRoot: string;
  readonly databasePath: string;
  readonly quoteAddress?: Address;
  readonly finalizeOnly?: boolean;
  readonly progress?: (message: string) => void;
}): SearcherIndexReport {
  const poolsPath = resolve(input.poolsPath);
  const rawRoot = resolve(input.rawRoot);
  const databasePath = resolve(input.databasePath);
  const quoteAddress = getAddress(input.quoteAddress ?? QUOTE_TOKENS.weth);
  if (!existsSync(poolsPath)) throw new Error(`Pool manifest not found: ${poolsPath}`);
  if (!existsSync(rawRoot)) throw new Error(`Raw activity root not found: ${rawRoot}`);
  const pools = quotePools(JSON.parse(readFileSync(poolsPath, "utf8")) as unknown, quoteAddress);
  const files = input.finalizeOnly === true ? [] : jsonFiles(rawRoot);
  const database = new DatabaseSync(databasePath);
  initialize(database);
  upsertPools(database, pools.values());

  const completed = database.prepare("SELECT size_bytes, modified_ms FROM source_files WHERE path = ?");
  const insertSwap = database.prepare(`
    INSERT OR IGNORE INTO swaps (
      amm_version, pool_address, token_address, quote_token_index, pool_created_block,
      block_number, transaction_index, log_index, transaction_hash,
      event_sender, event_recipient, side, quote_delta_raw, token_delta_raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFile = database.prepare(`
    INSERT INTO source_files (path, size_bytes, modified_ms, raw_log_count, indexed_swap_count, completed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size_bytes = excluded.size_bytes,
      modified_ms = excluded.modified_ms,
      raw_log_count = excluded.raw_log_count,
      indexed_swap_count = excluded.indexed_swap_count,
      completed_at = excluded.completed_at
  `);

  for (const [index, path] of files.entries()) {
    const name = relative(rawRoot, path);
    const stats = statSync(path);
    const prior = completed.get(name) as SourceFileRow | undefined;
    if (prior?.size_bytes === stats.size && prior.modified_ms === Math.trunc(stats.mtimeMs)) continue;
    const logs = parseRawLogs(path);
    let indexed = 0;
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const log of logs) {
        const pool = pools.get(log.address.toLowerCase());
        if (pool === undefined) continue;
        const swap = decodeIndexedSearcherSwap(log, pool);
        if (swap === null) continue;
        insertSwap.run(
          swap.ammVersion,
          swap.poolAddress.toLowerCase(),
          swap.tokenAddress.toLowerCase(),
          swap.quoteTokenIndex,
          swap.poolCreatedBlock,
          swap.blockNumber,
          swap.transactionIndex,
          swap.logIndex,
          swap.transactionHash.toLowerCase(),
          swap.eventSender.toLowerCase(),
          swap.eventRecipient.toLowerCase(),
          swap.side,
          swap.quoteDeltaRaw,
          swap.tokenDeltaRaw,
        );
        indexed += 1;
      }
      insertFile.run(name, stats.size, Math.trunc(stats.mtimeMs), logs.length, indexed, Date.now());
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    if ((index + 1) % 250 === 0 || index + 1 === files.length) {
      input.progress?.(`indexed ${index + 1}/${files.length} files`);
    }
  }

  refreshFirstSwapBlocks(database);
  materializeEarlyBuys(database);

  const report = reportFromDatabase(database, {
    quoteAddress,
    databasePath,
    poolsPath,
    rawRoot,
  });
  database.close();
  return report;
}

function quotePools(value: unknown, quoteAddress: Address): Map<string, QuotePool> {
  if (!Array.isArray(value)) throw new TypeError("Pool manifest must be an array");
  const quoteKey = quoteAddress.toLowerCase();
  const result = new Map<string, QuotePool>();
  for (const item of value) {
    const pool = item as PoolRecord;
    if (pool.createdBlock === null) continue;
    const token0 = pool.token0.toLowerCase();
    const token1 = pool.token1.toLowerCase();
    const quoteTokenIndex = token0 === quoteKey ? 0 : token1 === quoteKey ? 1 : null;
    if (quoteTokenIndex === null) continue;
    result.set(pool.address.toLowerCase(), {
      address: getAddress(pool.address),
      ammVersion: pool.ammVersion,
      tokenAddress: getAddress(quoteTokenIndex === 0 ? pool.token1 : pool.token0),
      quoteTokenIndex,
      createdBlock: pool.createdBlock,
    });
  }
  return result;
}

function jsonFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.name.endsWith(".json")) files.push(child);
    }
  };
  visit(root);
  return files.sort();
}

function parseRawLogs(path: string): RawSearcherLog[] {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(value)) throw new TypeError(`Raw activity file must be an array: ${path}`);
  return value as RawSearcherLog[];
}

function initialize(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS pools (
      pool_address TEXT PRIMARY KEY,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      token_address TEXT NOT NULL,
      quote_token_index INTEGER NOT NULL CHECK (quote_token_index IN (0, 1)),
      created_block INTEGER NOT NULL,
      first_swap_block INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS swaps (
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      quote_token_index INTEGER NOT NULL CHECK (quote_token_index IN (0, 1)),
      pool_created_block INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_sender TEXT NOT NULL,
      event_recipient TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('buy', 'sell', 'ambiguous')),
      quote_delta_raw TEXT NOT NULL,
      token_delta_raw TEXT NOT NULL,
      PRIMARY KEY (pool_address, transaction_hash, log_index)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS swaps_recipient_block_idx ON swaps(event_recipient, block_number);
    CREATE INDEX IF NOT EXISTS swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);
    CREATE INDEX IF NOT EXISTS swaps_block_tx_idx ON swaps(block_number, transaction_hash);
    CREATE TABLE IF NOT EXISTS source_files (
      path TEXT PRIMARY KEY,
      size_bytes INTEGER NOT NULL,
      modified_ms INTEGER NOT NULL,
      raw_log_count INTEGER NOT NULL,
      indexed_swap_count INTEGER NOT NULL,
      completed_at INTEGER NOT NULL
    ) STRICT;
  `);
  const columns = database.prepare("PRAGMA table_info(pools)").all() as unknown as { name: string }[];
  if (!columns.some((column) => column.name === "first_swap_block")) {
    database.exec("ALTER TABLE pools ADD COLUMN first_swap_block INTEGER");
  }
}

function upsertPools(database: DatabaseSync, pools: Iterable<QuotePool>): void {
  const statement = database.prepare(`
    INSERT INTO pools (pool_address, amm_version, token_address, quote_token_index, created_block)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(pool_address) DO UPDATE SET
      amm_version = excluded.amm_version,
      token_address = excluded.token_address,
      quote_token_index = excluded.quote_token_index,
      created_block = excluded.created_block
  `);
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const pool of pools) {
      statement.run(pool.address.toLowerCase(), pool.ammVersion, pool.tokenAddress.toLowerCase(), pool.quoteTokenIndex, pool.createdBlock);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function refreshFirstSwapBlocks(database: DatabaseSync): void {
  database.exec(`
    UPDATE pools SET first_swap_block = (
      SELECT MIN(swaps.block_number) FROM swaps WHERE swaps.pool_address = pools.pool_address
    )
  `);
}

function materializeEarlyBuys(database: DatabaseSync): void {
  database.exec(`
    DROP TABLE IF EXISTS early_buys;
    CREATE TABLE early_buys (
      event_recipient TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_sender TEXT NOT NULL,
      launch_delay_blocks INTEGER NOT NULL,
      PRIMARY KEY (pool_address, transaction_hash, log_index)
    ) STRICT;
    INSERT INTO early_buys
    SELECT
      s.event_recipient,
      s.pool_address,
      s.amm_version,
      s.block_number,
      s.transaction_index,
      s.log_index,
      s.transaction_hash,
      s.event_sender,
      s.block_number - p.first_swap_block
    FROM swaps s JOIN pools p ON p.pool_address = s.pool_address
    WHERE s.side = 'buy' AND s.block_number - p.first_swap_block BETWEEN 0 AND 9000;
    CREATE INDEX early_buys_recipient_block_idx ON early_buys(event_recipient, block_number);
    CREATE INDEX early_buys_pool_block_idx ON early_buys(pool_address, block_number, transaction_index, log_index);
    CREATE INDEX early_buys_delay_recipient_idx ON early_buys(launch_delay_blocks, event_recipient);
  `);
}

function reportFromDatabase(database: DatabaseSync, paths: {
  readonly quoteAddress: Address;
  readonly databasePath: string;
  readonly poolsPath: string;
  readonly rawRoot: string;
}): SearcherIndexReport {
  const count = (sql: string): number => Number((database.prepare(sql).get() as { count: number }).count);
  const source = database.prepare(`
    SELECT COUNT(*) AS files, COALESCE(SUM(raw_log_count), 0) AS logs FROM source_files
  `).get() as { files: number; logs: number };
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    quoteAddress: paths.quoteAddress,
    databasePath: paths.databasePath,
    source: {
      poolsPath: paths.poolsPath,
      rawRoot: paths.rawRoot,
      filesCompleted: Number(source.files),
      rawLogsRead: Number(source.logs),
    },
    coverage: {
      quotePools: count("SELECT COUNT(*) AS count FROM pools"),
      indexedSwaps: count("SELECT COUNT(*) AS count FROM swaps"),
      buySwaps: count("SELECT COUNT(*) AS count FROM swaps WHERE side = 'buy'"),
      sellSwaps: count("SELECT COUNT(*) AS count FROM swaps WHERE side = 'sell'"),
      ambiguousSwaps: count("SELECT COUNT(*) AS count FROM swaps WHERE side = 'ambiguous'"),
      distinctPools: count("SELECT COUNT(DISTINCT pool_address) AS count FROM swaps"),
      distinctRecipients: count("SELECT COUNT(DISTINCT event_recipient) AS count FROM swaps"),
      distinctTransactions: count("SELECT COUNT(DISTINCT transaction_hash) AS count FROM swaps"),
    },
  };
}

function unsignedWords(data: string, count: number): bigint[] {
  if (!new RegExp(`^0x[0-9a-fA-F]{${count * 64}}$`, "u").test(data)) {
    throw new TypeError(`Swap data must contain ${count} words`);
  }
  return Array.from({ length: count }, (_, index) => BigInt(`0x${data.slice(2 + index * 64, 2 + (index + 1) * 64)}`));
}

function signedWords(data: string, count: number): bigint[] {
  const modulus = 1n << 256n;
  const sign = 1n << 255n;
  return unsignedWords(data, count).map((value) => value >= sign ? value - modulus : value);
}

function topicAddress(value: string, name: string): Address {
  if (!ADDRESS_WORD.test(value)) throw new TypeError(`Invalid indexed ${name}`);
  return getAddress(`0x${value.slice(-40)}`);
}

function hexInteger(value: string, name: string): number {
  if (!/^0x[0-9a-fA-F]+$/u.test(value)) throw new TypeError(`Invalid ${name}`);
  const parsed = Number.parseInt(value, 16);
  if (!Number.isSafeInteger(parsed)) throw new TypeError(`${name} exceeds safe integer range`);
  return parsed;
}

async function main(): Promise<void> {
  const poolsPath = process.argv[2] ?? "data/history/full/pools.json";
  const rawRoot = process.argv[3] ?? "data/history/full/raw/activity";
  const databasePath = process.argv[4] ?? "data/research/searcher-activity.sqlite";
  const report = buildSearcherActivityIndex({
    poolsPath,
    rawRoot,
    databasePath,
    finalizeOnly: process.env.SEARCHER_INDEX_FINALIZE_ONLY === "1",
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1]?.endsWith("/index-searcher-activity.js")) await main();
