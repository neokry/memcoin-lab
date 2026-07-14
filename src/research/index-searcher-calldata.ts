import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  decodeFunctionData,
  getAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";
import type { SearcherEdgeEpisode, SearcherEdgeReport } from "./analyze-searcher-edge.js";

const ROUTER = "0xCaf681a66D020601342297493863E78C959E5cb2" as Address;
const MANIFEST_SEED = "searcher-calldata-v1";
const DEFAULT_OPENING_TARGET = 1_000;
const DEFAULT_FAILED_TARGET = 100;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_BATCH_DELAY_MS = 250;

const ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function unwrapWETH9(uint256 amountMinimum,address recipient) payable",
  "function refundETH() payable",
]);

interface TransactionCache {
  readonly schemaVersion: number;
  readonly address: Address;
  readonly completed: boolean;
  readonly transactions: readonly CachedTransaction[];
}

interface CachedTransaction {
  readonly hash: Hex;
  readonly blockNumber: number;
  readonly from: Address;
  readonly to: Address | null;
  readonly successful: boolean;
}

export type EntryStateTimingBin =
  | "first_swap"
  | "launch_1_prior"
  | "early_2_10"
  | "flow_11_35"
  | "flow_36_plus";

export interface CalldataOpeningSample {
  readonly episodeId: string;
  readonly address: Address;
  readonly tokenAddress: Address;
  readonly poolAddress: Address;
  readonly transactionHash: Hex;
  readonly openedBlock: number;
  readonly closedBlock: number;
  readonly profitable: boolean;
  readonly chronologicalQuartile: 1 | 2 | 3 | 4;
  readonly entryStateTimingBin: EntryStateTimingBin;
  readonly stratum: string;
  readonly closingSellPairing:
    | { readonly status: "exact"; readonly candidateCount: 1; readonly transactionHash: Hex }
    | { readonly status: "missing" | "ambiguous"; readonly candidateCount: number };
}

export interface CalldataManifestTransaction {
  readonly transactionHash: Hex;
  readonly address: Address;
  readonly blockNumber: number;
  readonly roles: readonly ("opening" | "closing_sell" | "failed_router")[];
  readonly episodeIds: readonly string[];
}

export interface SearcherCalldataManifest {
  readonly schemaVersion: 1;
  readonly seed: typeof MANIFEST_SEED;
  readonly routerAddress: Address;
  readonly methodology: {
    readonly openingSelection: string;
    readonly exitPairing: string;
    readonly failedSelection: string;
    readonly safety: string;
  };
  readonly sources: {
    readonly edgeAnalysisPath: string;
    readonly edgeAnalysisSha256: string;
    readonly activityDatabasePath: string;
    readonly transactionCacheDirectory: string;
  };
  readonly requestedOpeningCount: number;
  readonly requestedFailedRouterCount: number;
  readonly openings: readonly CalldataOpeningSample[];
  readonly failedRouterTransactions: readonly {
    readonly address: Address;
    readonly transactionHash: Hex;
    readonly blockNumber: number;
  }[];
  readonly transactions: readonly CalldataManifestTransaction[];
}

export type CallProvenance = "verified_swap_router_02" | "inferred_unverified" | "unknown";
export type CallClassification =
  | "exact_input_single"
  | "exact_output_single"
  | "multicall"
  | "unwrap_weth9"
  | "refund_eth"
  | "inferred_token_launch"
  | "unknown";

export interface DecodedCall {
  readonly path: string;
  readonly depth: number;
  readonly selector: Hex;
  readonly classification: CallClassification;
  readonly functionName: string | null;
  readonly provenance: CallProvenance;
  readonly rawInput: Hex;
  readonly deadlineRaw: string | null;
  readonly tokenIn: Address | null;
  readonly tokenOut: Address | null;
  readonly feeTier: number | null;
  readonly recipient: Address | null;
  readonly amountInRaw: string | null;
  readonly amountOutMinimumRaw: string | null;
  readonly amountOutRaw: string | null;
  readonly amountInMaximumRaw: string | null;
  readonly sqrtPriceLimitX96Raw: string | null;
  readonly children: readonly DecodedCall[];
}

interface RpcTransaction {
  readonly hash: Hex;
  readonly blockNumber: Hex;
  readonly transactionIndex: Hex;
  readonly from: Address;
  readonly to: Address | null;
  readonly input: Hex;
  readonly value: Hex;
  readonly nonce: Hex;
  readonly type?: Hex;
  readonly gas: Hex;
  readonly gasPrice?: Hex;
  readonly maxFeePerGas?: Hex;
  readonly maxPriorityFeePerGas?: Hex;
}

interface RpcReceipt {
  readonly transactionHash: Hex;
  readonly blockNumber: Hex;
  readonly transactionIndex: Hex;
  readonly status: Hex;
  readonly gasUsed: Hex;
  readonly effectiveGasPrice?: Hex;
}

interface RpcBlock {
  readonly number: Hex;
  readonly timestamp: Hex;
  readonly baseFeePerGas?: Hex;
}

export interface ReadOnlyBatchRpc {
  batchRequest<T>(method: string, paramsList: readonly unknown[][]): Promise<T[]>;
}

export function entryStateTimingBin(episode: Pick<SearcherEdgeEpisode, "priorSwaps" | "blocksSinceFirstSwap">): EntryStateTimingBin {
  if (episode.priorSwaps === 0) return "first_swap";
  if (episode.priorSwaps === 1 || (episode.blocksSinceFirstSwap ?? Number.POSITIVE_INFINITY) <= 1) return "launch_1_prior";
  if (episode.priorSwaps <= 10 || (episode.blocksSinceFirstSwap ?? Number.POSITIVE_INFINITY) <= 10) return "early_2_10";
  if (episode.priorSwaps <= 35) return "flow_11_35";
  return "flow_36_plus";
}

export function stratifyOpenings(
  episodes: readonly SearcherEdgeEpisode[],
  target = DEFAULT_OPENING_TARGET,
): Omit<CalldataOpeningSample, "closingSellPairing">[] {
  positiveInteger(target, "target");
  const unique = new Map<string, SearcherEdgeEpisode>();
  for (const episode of [...episodes].sort(episodeOrder)) {
    const hash = episode.transactionHash.toLowerCase();
    if (!unique.has(hash)) unique.set(hash, episode);
  }
  const quartileByEpisode = new Map<string, 1 | 2 | 3 | 4>();
  const addresses = [...new Set([...unique.values()].map((row) => row.address.toLowerCase()))].sort();
  for (const address of addresses) {
    const rows = [...unique.values()].filter((row) => row.address.toLowerCase() === address).sort(episodeOrder);
    rows.forEach((row, index) => {
      quartileByEpisode.set(row.episodeId, Math.min(4, Math.floor(index * 4 / rows.length) + 1) as 1 | 2 | 3 | 4);
    });
  }
  const strata = new Map<string, SearcherEdgeEpisode[]>();
  for (const episode of unique.values()) {
    const quartile = quartileByEpisode.get(episode.episodeId)!;
    const bin = entryStateTimingBin(episode);
    const key = [episode.address.toLowerCase(), episode.profitable ? "winner" : "loser", `q${quartile}`, bin].join(":");
    const rows = strata.get(key) ?? [];
    rows.push(episode);
    strata.set(key, rows);
  }
  for (const rows of strata.values()) {
    rows.sort((left, right) => deterministicRank(left).localeCompare(deterministicRank(right)) || episodeOrder(left, right));
  }
  const keys = [...strata.keys()].sort();
  const offsets = new Map(keys.map((key) => [key, 0]));
  const selected: SearcherEdgeEpisode[] = [];
  const limit = Math.min(target, unique.size);
  while (selected.length < limit) {
    let added = false;
    for (const key of keys) {
      const offset = offsets.get(key)!;
      const row = strata.get(key)![offset];
      if (row === undefined) continue;
      selected.push(row);
      offsets.set(key, offset + 1);
      added = true;
      if (selected.length === limit) break;
    }
    if (!added) break;
  }
  return selected.map((episode) => {
    const quartile = quartileByEpisode.get(episode.episodeId)!;
    const bin = entryStateTimingBin(episode);
    return {
      episodeId: episode.episodeId,
      address: getAddress(episode.address),
      tokenAddress: getAddress(episode.tokenAddress),
      poolAddress: getAddress(episode.poolAddress),
      transactionHash: episode.transactionHash.toLowerCase() as Hex,
      openedBlock: episode.openedBlock,
      closedBlock: episode.closedBlock,
      profitable: episode.profitable,
      chronologicalQuartile: quartile,
      entryStateTimingBin: bin,
      stratum: [episode.address.toLowerCase(), episode.profitable ? "winner" : "loser", `q${quartile}`, bin].join(":"),
    };
  });
}

export function pairClosingSell(input: {
  readonly database: DatabaseSync;
  readonly opening: Omit<CalldataOpeningSample, "closingSellPairing">;
  readonly transactions: readonly CachedTransaction[];
}): CalldataOpeningSample["closingSellPairing"] {
  const actor = input.opening.address.toLowerCase();
  const candidates = input.transactions.filter((transaction) =>
    transaction.successful &&
    transaction.from.toLowerCase() === actor &&
    transaction.blockNumber === input.opening.closedBlock
  );
  const hasSell = input.database.prepare(`
    SELECT COUNT(*) AS count FROM swaps
    WHERE transaction_hash = ? AND block_number = ? AND token_address = ? AND side = 'sell'
  `);
  const matches = candidates.filter((transaction) => {
    const row = hasSell.get(
      transaction.hash.toLowerCase(),
      input.opening.closedBlock,
      input.opening.tokenAddress.toLowerCase(),
    ) as { count: number };
    return Number(row.count) > 0;
  }).sort(transactionOrder);
  if (matches.length === 1) {
    return { status: "exact", candidateCount: 1, transactionHash: matches[0]!.hash.toLowerCase() as Hex };
  }
  return { status: matches.length === 0 ? "missing" : "ambiguous", candidateCount: matches.length };
}

export function buildSearcherCalldataManifest(input: {
  readonly edgeAnalysis: SearcherEdgeReport;
  readonly edgeAnalysisPath: string;
  readonly databasePath: string;
  readonly transactionCacheDirectory: string;
  readonly openingTarget?: number;
  readonly failedRouterTarget?: number;
}): SearcherCalldataManifest {
  const openingTarget = input.openingTarget ?? DEFAULT_OPENING_TARGET;
  const failedTarget = input.failedRouterTarget ?? DEFAULT_FAILED_TARGET;
  positiveInteger(openingTarget, "openingTarget");
  nonNegativeInteger(failedTarget, "failedRouterTarget");
  const cacheByAddress = new Map<string, TransactionCache>();
  for (const address of [...new Set(input.edgeAnalysis.episodes.map((row) => row.address.toLowerCase()))].sort()) {
    const path = resolve(input.transactionCacheDirectory, `${address}.json`);
    if (!existsSync(path)) throw new Error(`Missing transaction cache for ${address}: ${path}`);
    const cache = JSON.parse(readFileSync(path, "utf8")) as TransactionCache;
    if (!cache.completed) throw new Error(`Transaction cache is incomplete for ${address}`);
    if (cache.address.toLowerCase() !== address) throw new Error(`Transaction cache address mismatch for ${address}`);
    cacheByAddress.set(address, cache);
  }
  const database = new DatabaseSync(resolve(input.databasePath), { readOnly: true });
  let openings: CalldataOpeningSample[];
  try {
    openings = stratifyOpenings(input.edgeAnalysis.episodes, openingTarget).map((opening) => ({
      ...opening,
      closingSellPairing: pairClosingSell({
        database,
        opening,
        transactions: cacheByAddress.get(opening.address.toLowerCase())!.transactions,
      }),
    }));
  } finally {
    database.close();
  }
  const failedByAddress = new Map<string, CachedTransaction[]>();
  for (const [address, cache] of cacheByAddress) {
    failedByAddress.set(address, cache.transactions.filter((row) =>
      !row.successful &&
      row.from.toLowerCase() === address &&
      row.to?.toLowerCase() === ROUTER.toLowerCase()
    ).sort(transactionOrder));
  }
  const failed = roundRobinTransactions(failedByAddress, failedTarget).map((row) => ({
    address: getAddress(row.from),
    transactionHash: row.hash.toLowerCase() as Hex,
    blockNumber: row.blockNumber,
  }));
  const transactions = new Map<string, {
    transactionHash: Hex;
    address: Address;
    blockNumber: number;
    roles: Set<"opening" | "closing_sell" | "failed_router">;
    episodeIds: Set<string>;
  }>();
  const add = (row: {
    hash: Hex;
    address: Address;
    blockNumber: number;
    role: "opening" | "closing_sell" | "failed_router";
    episodeId?: string;
  }): void => {
    const key = row.hash.toLowerCase();
    const existing = transactions.get(key) ?? {
      transactionHash: key as Hex,
      address: row.address,
      blockNumber: row.blockNumber,
      roles: new Set(),
      episodeIds: new Set(),
    };
    existing.roles.add(row.role);
    if (row.episodeId !== undefined) existing.episodeIds.add(row.episodeId);
    transactions.set(key, existing);
  };
  for (const opening of openings) {
    add({ hash: opening.transactionHash, address: opening.address, blockNumber: opening.openedBlock, role: "opening", episodeId: opening.episodeId });
    if (opening.closingSellPairing.status === "exact") {
      add({
        hash: opening.closingSellPairing.transactionHash,
        address: opening.address,
        blockNumber: opening.closedBlock,
        role: "closing_sell",
        episodeId: opening.episodeId,
      });
    }
  }
  for (const row of failed) add({ hash: row.transactionHash, address: row.address, blockNumber: row.blockNumber, role: "failed_router" });
  return {
    schemaVersion: 1,
    seed: MANIFEST_SEED,
    routerAddress: ROUTER,
    methodology: {
      openingSelection: `Deterministic round-robin sample of up to ${openingTarget} unique opening hashes across address, winner/loser label, within-address chronological quartile, and pre-entry state/timing bin. Within-stratum order is SHA-256 ranked with seed ${MANIFEST_SEED}.`,
      exitPairing: "A closing sell is paired only when exactly one successful transaction sent by the same address at the episode closed block contains an indexed sell for the same token.",
      failedSelection: `Deterministic address-round-robin sample of up to ${failedTarget} failed outgoing transactions whose explorer target is the verified SwapRouter02 address.`,
      safety: "The fetch stage permits only eth_getTransactionByHash, eth_getTransactionReceipt, and eth_getBlockByNumber. It never constructs, signs, simulates, or broadcasts transactions.",
    },
    sources: {
      edgeAnalysisPath: resolve(input.edgeAnalysisPath),
      edgeAnalysisSha256: sha256(readFileSync(resolve(input.edgeAnalysisPath))),
      activityDatabasePath: resolve(input.databasePath),
      transactionCacheDirectory: resolve(input.transactionCacheDirectory),
    },
    requestedOpeningCount: openingTarget,
    requestedFailedRouterCount: failedTarget,
    openings,
    failedRouterTransactions: failed,
    transactions: [...transactions.values()].map((row) => ({
      transactionHash: row.transactionHash,
      address: row.address,
      blockNumber: row.blockNumber,
      roles: [...row.roles].sort(),
      episodeIds: [...row.episodeIds].sort(),
    })).sort((left, right) => left.blockNumber - right.blockNumber || left.transactionHash.localeCompare(right.transactionHash)),
  };
}

export function decodeRouterCall(input: Hex, path = "0"): DecodedCall {
  const selector = input.length >= 10 ? input.slice(0, 10).toLowerCase() as Hex : "0x";
  const base = {
    path,
    depth: path.split(".").length - 1,
    selector,
    rawInput: input,
    deadlineRaw: null,
    tokenIn: null,
    tokenOut: null,
    feeTier: null,
    recipient: null,
    amountInRaw: null,
    amountOutMinimumRaw: null,
    amountOutRaw: null,
    amountInMaximumRaw: null,
    sqrtPriceLimitX96Raw: null,
    children: [],
  } as const;
  if (selector === "0x686399cb") {
    return { ...base, classification: "inferred_token_launch", functionName: "launchToken", provenance: "inferred_unverified" };
  }
  if (!["0x04e45aaf", "0x5023b4df", "0x5ae401dc", "0xac9650d8", "0x49404b7c", "0x12210e8a"].includes(selector)) {
    return { ...base, classification: "unknown", functionName: null, provenance: "unknown" };
  }
  try {
    const decoded = decodeFunctionData({ abi: ROUTER_ABI, data: input });
    if (decoded.functionName === "exactInputSingle") {
      const params = decoded.args[0];
      return {
        ...base,
        classification: "exact_input_single",
        functionName: decoded.functionName,
        provenance: "verified_swap_router_02",
        tokenIn: getAddress(params.tokenIn),
        tokenOut: getAddress(params.tokenOut),
        feeTier: params.fee,
        recipient: getAddress(params.recipient),
        amountInRaw: params.amountIn.toString(),
        amountOutMinimumRaw: params.amountOutMinimum.toString(),
        sqrtPriceLimitX96Raw: params.sqrtPriceLimitX96.toString(),
      };
    }
    if (decoded.functionName === "exactOutputSingle") {
      const params = decoded.args[0];
      return {
        ...base,
        classification: "exact_output_single",
        functionName: decoded.functionName,
        provenance: "verified_swap_router_02",
        tokenIn: getAddress(params.tokenIn),
        tokenOut: getAddress(params.tokenOut),
        feeTier: params.fee,
        recipient: getAddress(params.recipient),
        amountOutRaw: params.amountOut.toString(),
        amountInMaximumRaw: params.amountInMaximum.toString(),
        sqrtPriceLimitX96Raw: params.sqrtPriceLimitX96.toString(),
      };
    }
    if (decoded.functionName === "multicall") {
      const args = decoded.args as readonly unknown[];
      const hasDeadline = typeof args[0] === "bigint";
      const deadline = hasDeadline ? args[0] as bigint : null;
      const data = (hasDeadline ? args[1] : args[0]) as readonly Hex[];
      return {
        ...base,
        classification: "multicall",
        functionName: decoded.functionName,
        provenance: "verified_swap_router_02",
        deadlineRaw: deadline?.toString() ?? null,
        children: data.map((child, index) => decodeRouterCall(child, `${path}.${index}`)),
      };
    }
    if (decoded.functionName === "unwrapWETH9") {
      const [amountMinimum, recipient] = decoded.args;
      return {
        ...base,
        classification: "unwrap_weth9",
        functionName: decoded.functionName,
        provenance: "verified_swap_router_02",
        recipient: getAddress(recipient),
        amountOutMinimumRaw: amountMinimum.toString(),
      };
    }
    return { ...base, classification: "refund_eth", functionName: "refundETH", provenance: "verified_swap_router_02" };
  } catch {
    return { ...base, classification: "unknown", functionName: null, provenance: "unknown" };
  }
}

export async function fetchSearcherCalldataIndex(input: {
  readonly manifest: SearcherCalldataManifest;
  readonly outputPath: string;
  readonly rpc: ReadOnlyBatchRpc;
  readonly batchSize?: number;
  readonly batchDelayMs?: number;
  readonly progress?: (message: string) => void;
}): Promise<{ transactions: number; receipts: number; blocks: number; decodedCalls: number }> {
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const delayMs = input.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  positiveInteger(batchSize, "batchSize");
  nonNegativeInteger(delayMs, "batchDelayMs");
  const outputPath = resolve(input.outputPath);
  mkdirSync(dirname(outputPath), { recursive: true });
  const database = new DatabaseSync(outputPath);
  initializeOutputDatabase(database);
  const manifestJson = JSON.stringify(input.manifest);
  const existingManifest = database.prepare("SELECT value FROM metadata WHERE key = 'manifest'").get() as { value: string } | undefined;
  if (existingManifest !== undefined && existingManifest.value !== manifestJson) {
    database.close();
    throw new Error(`Output database is already bound to a different frozen manifest: ${outputPath}`);
  }
  database.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('manifest', ?)").run(manifestJson);
  const insertManifest = database.prepare(`
    INSERT OR REPLACE INTO manifest_transactions(transaction_hash, address, block_number, roles_json, episode_ids_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const row of input.manifest.transactions) {
    insertManifest.run(row.transactionHash.toLowerCase(), row.address.toLowerCase(), row.blockNumber, JSON.stringify(row.roles), JSON.stringify(row.episodeIds));
  }
  try {
    await fetchMissingObjects({
      database,
      rpc: input.rpc,
      kind: "transaction",
      method: "eth_getTransactionByHash",
      keys: input.manifest.transactions.map((row) => row.transactionHash.toLowerCase()),
      params: (key) => [key],
      batchSize,
      delayMs,
      ...(input.progress === undefined ? {} : { progress: input.progress }),
    });
    await fetchMissingObjects({
      database,
      rpc: input.rpc,
      kind: "receipt",
      method: "eth_getTransactionReceipt",
      keys: input.manifest.transactions.map((row) => row.transactionHash.toLowerCase()),
      params: (key) => [key],
      batchSize,
      delayMs,
      ...(input.progress === undefined ? {} : { progress: input.progress }),
    });
    const transactions = readRpcObjects<RpcTransaction>(database, "transaction");
    const blocks = [...new Set(transactions.map((row) => hexNumber(row.blockNumber)))].sort((left, right) => left - right);
    await fetchMissingObjects({
      database,
      rpc: input.rpc,
      kind: "block",
      method: "eth_getBlockByNumber",
      keys: blocks.map((block) => block.toString()),
      params: (key) => [`0x${Number(key).toString(16)}`, false],
      batchSize,
      delayMs,
      ...(input.progress === undefined ? {} : { progress: input.progress }),
    });
    normalizeDatabase(database);
    return {
      transactions: countRows(database, "rpc_objects", "kind = 'transaction'"),
      receipts: countRows(database, "rpc_objects", "kind = 'receipt'"),
      blocks: countRows(database, "rpc_objects", "kind = 'block'"),
      decodedCalls: countRows(database, "decoded_calls"),
    };
  } finally {
    database.close();
  }
}

function initializeOutputDatabase(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS manifest_transactions(
      transaction_hash TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      roles_json TEXT NOT NULL,
      episode_ids_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rpc_objects(
      kind TEXT NOT NULL CHECK(kind IN ('transaction', 'receipt', 'block')),
      object_key TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      PRIMARY KEY(kind, object_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS normalized_transactions(
      transaction_hash TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      target TEXT,
      selector TEXT NOT NULL,
      funding_mode TEXT NOT NULL,
      swap_mode TEXT NOT NULL,
      value_raw TEXT NOT NULL,
      nonce_raw TEXT NOT NULL,
      type_raw TEXT,
      gas_limit_raw TEXT NOT NULL,
      gas_price_raw TEXT,
      max_fee_per_gas_raw TEXT,
      max_priority_fee_per_gas_raw TEXT,
      receipt_status INTEGER NOT NULL,
      gas_used_raw TEXT NOT NULL,
      effective_gas_price_raw TEXT,
      block_timestamp INTEGER NOT NULL,
      block_base_fee_raw TEXT,
      normalized_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS decoded_calls(
      transaction_hash TEXT NOT NULL,
      call_path TEXT NOT NULL,
      parent_path TEXT,
      depth INTEGER NOT NULL,
      selector TEXT NOT NULL,
      classification TEXT NOT NULL,
      function_name TEXT,
      provenance TEXT NOT NULL,
      raw_input TEXT NOT NULL,
      deadline_raw TEXT,
      token_in TEXT,
      token_out TEXT,
      fee_tier INTEGER,
      recipient TEXT,
      amount_in_raw TEXT,
      amount_out_minimum_raw TEXT,
      amount_out_raw TEXT,
      amount_in_maximum_raw TEXT,
      sqrt_price_limit_x96_raw TEXT,
      PRIMARY KEY(transaction_hash, call_path)
    ) STRICT;
  `);
}

async function fetchMissingObjects(input: {
  readonly database: DatabaseSync;
  readonly rpc: ReadOnlyBatchRpc;
  readonly kind: "transaction" | "receipt" | "block";
  readonly method: "eth_getTransactionByHash" | "eth_getTransactionReceipt" | "eth_getBlockByNumber";
  readonly keys: readonly string[];
  readonly params: (key: string) => unknown[];
  readonly batchSize: number;
  readonly delayMs: number;
  readonly progress?: (message: string) => void;
}): Promise<void> {
  const exists = input.database.prepare("SELECT 1 FROM rpc_objects WHERE kind = ? AND object_key = ?");
  const missing = [...new Set(input.keys)].filter((key) => exists.get(input.kind, key) === undefined);
  const insert = input.database.prepare("INSERT OR REPLACE INTO rpc_objects(kind, object_key, raw_json) VALUES (?, ?, ?)");
  for (let offset = 0; offset < missing.length; offset += input.batchSize) {
    const keys = missing.slice(offset, offset + input.batchSize);
    const values = await input.rpc.batchRequest<unknown>(input.method, keys.map(input.params));
    if (values.length !== keys.length || values.some((value) => value === null || value === undefined)) {
      throw new Error(`${input.method} returned an incomplete immutable-data batch`);
    }
    input.database.exec("BEGIN IMMEDIATE");
    try {
      keys.forEach((key, index) => insert.run(input.kind, key, JSON.stringify(values[index])));
      input.database.exec("COMMIT");
    } catch (error) {
      input.database.exec("ROLLBACK");
      throw error;
    }
    input.progress?.(`${input.kind} ${Math.min(offset + keys.length, missing.length)}/${missing.length}`);
    if (offset + keys.length < missing.length && input.delayMs > 0) await delay(input.delayMs);
  }
}

function normalizeDatabase(database: DatabaseSync): void {
  const transactions = readRpcObjects<RpcTransaction>(database, "transaction");
  const receipts = new Map(readRpcObjects<RpcReceipt>(database, "receipt").map((row) => [row.transactionHash.toLowerCase(), row]));
  const blocks = new Map(readRpcObjects<RpcBlock>(database, "block").map((row) => [hexNumber(row.number), row]));
  const manifest = new Map((database.prepare("SELECT * FROM manifest_transactions").all() as unknown as {
    transaction_hash: string;
    address: string;
    block_number: number;
    roles_json: string;
    episode_ids_json: string;
  }[]).map((row) => [row.transaction_hash, row]));
  const insertTransaction = database.prepare(`
    INSERT OR REPLACE INTO normalized_transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertCall = database.prepare(`
    INSERT INTO decoded_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec("DELETE FROM normalized_transactions; DELETE FROM decoded_calls;");
    for (const transaction of transactions) {
      const hash = transaction.hash.toLowerCase();
      const receipt = receipts.get(hash);
      const blockNumber = hexNumber(transaction.blockNumber);
      const block = blocks.get(blockNumber);
      const manifestRow = manifest.get(hash);
      if (receipt === undefined || block === undefined || manifestRow === undefined) throw new Error(`Missing joined RPC data for ${hash}`);
      if (transaction.from.toLowerCase() !== manifestRow.address || blockNumber !== manifestRow.block_number) {
        throw new Error(`RPC transaction does not match frozen manifest attribution for ${hash}`);
      }
      if (receipt.transactionHash.toLowerCase() !== hash || hexNumber(receipt.blockNumber) !== blockNumber) {
        throw new Error(`RPC receipt does not match transaction ${hash}`);
      }
      const root = decodeRouterCall(transaction.input);
      const calls = flattenCalls(root);
      const swapClasses = new Set(calls.flatMap((call) =>
        call.classification === "exact_input_single" ? ["exact_in"] :
          call.classification === "exact_output_single" ? ["exact_out"] : []
      ));
      const swapMode = swapClasses.size === 0 ? "none" : swapClasses.size === 2 ? "mixed" : [...swapClasses][0]!;
      const value = hexBigInt(transaction.value);
      const fundingMode = value > 0n ? "native_value" : swapClasses.size > 0 ? "token_allowance" : "none";
      const normalized = {
        roles: JSON.parse(manifestRow.roles_json) as unknown,
        episodeIds: JSON.parse(manifestRow.episode_ids_json) as unknown,
        fundingMode,
        swapMode,
        calls: root,
      };
      insertTransaction.run(
        hash,
        transaction.from.toLowerCase(),
        blockNumber,
        hexNumber(transaction.transactionIndex),
        transaction.to?.toLowerCase() ?? null,
        root.selector,
        fundingMode,
        swapMode,
        value.toString(),
        hexBigInt(transaction.nonce).toString(),
        nullableHexBigInt(transaction.type),
        hexBigInt(transaction.gas).toString(),
        nullableHexBigInt(transaction.gasPrice),
        nullableHexBigInt(transaction.maxFeePerGas),
        nullableHexBigInt(transaction.maxPriorityFeePerGas),
        hexBigInt(receipt.status) === 1n ? 1 : 0,
        hexBigInt(receipt.gasUsed).toString(),
        nullableHexBigInt(receipt.effectiveGasPrice),
        hexNumber(block.timestamp),
        nullableHexBigInt(block.baseFeePerGas),
        JSON.stringify(normalized),
      );
      for (const call of calls) {
        insertCall.run(
          hash,
          call.path,
          call.path.includes(".") ? call.path.slice(0, call.path.lastIndexOf(".")) : null,
          call.depth,
          call.selector,
          call.classification,
          call.functionName,
          call.provenance,
          call.rawInput,
          call.deadlineRaw,
          call.tokenIn?.toLowerCase() ?? null,
          call.tokenOut?.toLowerCase() ?? null,
          call.feeTier,
          call.recipient?.toLowerCase() ?? null,
          call.amountInRaw,
          call.amountOutMinimumRaw,
          call.amountOutRaw,
          call.amountInMaximumRaw,
          call.sqrtPriceLimitX96Raw,
        );
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function readRpcObjects<T>(database: DatabaseSync, kind: "transaction" | "receipt" | "block"): T[] {
  return (database.prepare("SELECT raw_json FROM rpc_objects WHERE kind = ? ORDER BY object_key").all(kind) as unknown as { raw_json: string }[])
    .map((row) => JSON.parse(row.raw_json) as T);
}

function flattenCalls(root: DecodedCall): DecodedCall[] {
  return [root, ...root.children.flatMap(flattenCalls)];
}

function roundRobinTransactions(groups: ReadonlyMap<string, readonly CachedTransaction[]>, target: number): CachedTransaction[] {
  const keys = [...groups.keys()].sort();
  const offsets = new Map(keys.map((key) => [key, 0]));
  const selected: CachedTransaction[] = [];
  while (selected.length < target) {
    let added = false;
    for (const key of keys) {
      const offset = offsets.get(key)!;
      const row = groups.get(key)![offset];
      if (row === undefined) continue;
      selected.push(row);
      offsets.set(key, offset + 1);
      added = true;
      if (selected.length === target) break;
    }
    if (!added) break;
  }
  return selected;
}

function deterministicRank(episode: SearcherEdgeEpisode): string {
  return sha256(`${MANIFEST_SEED}:${episode.episodeId}:${episode.transactionHash.toLowerCase()}`);
}

function episodeOrder(left: SearcherEdgeEpisode, right: SearcherEdgeEpisode): number {
  return left.openedBlock - right.openedBlock || left.transactionIndex - right.transactionIndex || left.episodeId.localeCompare(right.episodeId);
}

function transactionOrder(left: CachedTransaction, right: CachedTransaction): number {
  return left.blockNumber - right.blockNumber || left.hash.toLowerCase().localeCompare(right.hash.toLowerCase());
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hexBigInt(value: Hex): bigint {
  return BigInt(value);
}

function nullableHexBigInt(value: Hex | undefined): string | null {
  return value === undefined ? null : hexBigInt(value).toString();
}

function hexNumber(value: Hex): number {
  const parsed = Number(hexBigInt(value));
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`Hex quantity exceeds safe integer range: ${value}`);
  return parsed;
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
}

function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
}

function countRows(database: DatabaseSync, table: string, where?: string): number {
  const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}${where === undefined ? "" : ` WHERE ${where}`}`).get() as { count: number };
  return Number(row.count);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "manifest") {
    const edgePath = resolve(process.argv[3] ?? "data/research/searcher-edge-analysis.json");
    const databasePath = resolve(process.argv[4] ?? "data/research/searcher-activity.sqlite");
    const cacheDirectory = resolve(process.argv[5] ?? "data/research/searcher-pnl-cache");
    const outputPath = resolve(process.argv[6] ?? "data/research/searcher-calldata-manifest-v1.json");
    const openingTarget = Number(process.argv[7] ?? DEFAULT_OPENING_TARGET);
    const failedTarget = Number(process.argv[8] ?? DEFAULT_FAILED_TARGET);
    const manifest = buildSearcherCalldataManifest({
      edgeAnalysis: JSON.parse(readFileSync(edgePath, "utf8")) as SearcherEdgeReport,
      edgeAnalysisPath: edgePath,
      databasePath,
      transactionCacheDirectory: cacheDirectory,
      openingTarget,
      failedRouterTarget: failedTarget,
    });
    writeJsonAtomic(outputPath, manifest);
    console.log(JSON.stringify({
      outputPath,
      openings: manifest.openings.length,
      exactClosingSells: manifest.openings.filter((row) => row.closingSellPairing.status === "exact").length,
      ambiguousClosingSells: manifest.openings.filter((row) => row.closingSellPairing.status === "ambiguous").length,
      failedRouterTransactions: manifest.failedRouterTransactions.length,
      transactions: manifest.transactions.length,
    }, null, 2));
    return;
  }
  if (command === "fetch") {
    const manifestPath = resolve(process.argv[3] ?? "data/research/searcher-calldata-manifest-v1.json");
    const outputPath = resolve(process.argv[4] ?? "data/research/searcher-calldata-v1.sqlite");
    const batchSize = Number(process.argv[5] ?? DEFAULT_BATCH_SIZE);
    const batchDelayMs = Number(process.argv[6] ?? DEFAULT_BATCH_DELAY_MS);
    const config = loadConfig();
    const summary = await fetchSearcherCalldataIndex({
      manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as SearcherCalldataManifest,
      outputPath,
      rpc: new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl),
      batchSize,
      batchDelayMs,
      progress: (message) => console.error(message),
    });
    console.log(JSON.stringify({ outputPath, ...summary }, null, 2));
    return;
  }
  throw new Error("Usage: index-searcher-calldata <manifest|fetch> [arguments]");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
