import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import type { SearcherEntityProfile, SearcherEntityReport } from "./profile-searcher-entities.js";

export interface ExplorerTransaction {
  readonly hash: Hex;
  readonly blockNumber: number;
  readonly from: Address;
  readonly to: Address | null;
  readonly gasUsed: string;
  readonly gasPrice: string;
  readonly successful: boolean;
}

export interface OriginSwap {
  readonly tokenAddress: Address;
  readonly poolAddress: Address;
  readonly quoteDeltaRaw: string;
  readonly tokenDeltaRaw: string;
  readonly side: "buy" | "sell" | "ambiguous";
}

export interface SearcherTokenPnl {
  readonly tokenAddress: Address;
  readonly poolCount: number;
  readonly buySwapCount: number;
  readonly sellSwapCount: number;
  readonly quoteSpentRaw: string;
  readonly quoteReceivedRaw: string;
  readonly tokenBoughtRaw: string;
  readonly tokenSoldRaw: string;
  readonly firstBuyBlock: number | null;
  readonly firstSellBlock: number | null;
  readonly lastSellBlock: number | null;
  readonly firstExitHoldingBlocks: number | null;
  readonly classification: "closed_winner" | "closed_loser" | "open_inventory" | "external_inventory" | "buy_only" | "sell_only" | "ambiguous";
  readonly grossCashPnlRaw: string;
}

export interface SearcherPnlProfile {
  readonly address: Address;
  readonly recurrencePools: number;
  readonly explorerTransactions: number;
  readonly outgoingSuccessfulTransactions: number;
  readonly indexedSwapTransactions: number;
  readonly indexedSwaps: number;
  readonly quoteSpentRaw: string;
  readonly quoteReceivedRaw: string;
  readonly swapTransactionGasWei: string;
  readonly observedCashPnlAfterSwapGasRaw: string;
  readonly conservativeSelfFinancedPnlRaw: string;
  readonly conservativeCapitalRaw: string;
  readonly conservativeReturnBps: number | null;
  readonly tokenClassifications: Readonly<Record<SearcherTokenPnl["classification"], number>>;
  readonly closedWinnerGrossPnlRaw: string;
  readonly closedLoserGrossPnlRaw: string;
  readonly tokens: readonly SearcherTokenPnl[];
}

export interface SearcherPnlReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly actor: string;
    readonly cashFlow: string;
    readonly conservativePnl: string;
    readonly gas: string;
    readonly coverage: string;
    readonly caveat: string;
  };
  readonly sourceEntityPath: string;
  readonly sourceDatabasePath: string;
  readonly selectedEntities: number;
  readonly profiles: readonly SearcherPnlProfile[];
}

interface BlockscoutRow {
  readonly hash: string;
  readonly blockNumber: string;
  readonly from: string;
  readonly to: string;
  readonly gasUsed: string;
  readonly gasPrice: string;
  readonly isError: string;
  readonly txreceipt_status?: string;
}

interface BlockscoutResponse {
  readonly status: string;
  readonly message: string;
  readonly result: BlockscoutRow[] | string;
}

interface TransactionCache {
  readonly schemaVersion: 1;
  readonly address: Address;
  readonly completed: boolean;
  readonly startBlock: number;
  readonly nextPage: number;
  readonly transactions: readonly ExplorerTransaction[];
}

interface SwapRow {
  readonly token_address: string;
  readonly pool_address: string;
  readonly quote_delta_raw: string;
  readonly token_delta_raw: string;
  readonly side: OriginSwap["side"];
}

interface MutableToken {
  readonly address: Address;
  readonly pools: Set<string>;
  buySwapCount: number;
  sellSwapCount: number;
  ambiguousSwapCount: number;
  quoteSpentRaw: bigint;
  quoteReceivedRaw: bigint;
  tokenBoughtRaw: bigint;
  tokenSoldRaw: bigint;
  firstBuyBlock: number | null;
  firstSellBlock: number | null;
  lastSellBlock: number | null;
}

const BLOCKSCOUT_BASE = "https://robinhoodchain.blockscout.com/api";

export async function analyzeSearcherPnl(input: {
  readonly databasePath: string;
  readonly entities: SearcherEntityReport;
  readonly entityPath: string;
  readonly cacheDirectory: string;
  readonly entityLimit?: number;
  readonly pageSize?: number;
  readonly requestDelayMs?: number;
  readonly progress?: (message: string) => void;
}): Promise<SearcherPnlReport> {
  const databasePath = resolve(input.databasePath);
  const entityLimit = input.entityLimit ?? 5;
  const pageSize = input.pageSize ?? 1_000;
  const requestDelayMs = input.requestDelayMs ?? 500;
  const selected = input.entities.profiles
    .filter((row) => row.classification === "recurrent_direct_eoa_candidate")
    .slice(0, entityLimit);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const swapStatement = database.prepare(`
    SELECT token_address, pool_address, quote_delta_raw, token_delta_raw, side
    FROM swaps WHERE block_number = ? AND transaction_hash = ?
    ORDER BY transaction_index, log_index
  `);
  const profiles: SearcherPnlProfile[] = [];
  for (const [index, entity] of selected.entries()) {
    const transactions = await fetchAddressTransactions({
      address: entity.address,
      cacheDirectory: input.cacheDirectory,
      pageSize,
      requestDelayMs,
      ...(input.progress === undefined ? {} : { progress: input.progress }),
    });
    const outgoing = transactions.filter((row) => row.successful && row.from.toLowerCase() === entity.address.toLowerCase());
    const swapsByTransaction = new Map<string, readonly OriginSwap[]>();
    for (const transaction of outgoing) {
      const rows = swapStatement.all(transaction.blockNumber, transaction.hash.toLowerCase()) as unknown as SwapRow[];
      if (rows.length === 0) continue;
      swapsByTransaction.set(transaction.hash.toLowerCase(), rows.map((row): OriginSwap => ({
        tokenAddress: getAddress(row.token_address),
        poolAddress: getAddress(row.pool_address),
        quoteDeltaRaw: row.quote_delta_raw,
        tokenDeltaRaw: row.token_delta_raw,
        side: row.side,
      })));
    }
    profiles.push(aggregateSearcherPnl({ entity, transactions, swapsByTransaction }));
    input.progress?.(`analyzed searcher PnL ${index + 1}/${selected.length}`);
  }
  database.close();
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      actor: "Successful normal transactions whose initiating from-address equals the profiled direct EOA candidate.",
      cashFlow: "Canonical-WETH pool deltas are joined by exact block and transaction hash; positive quote delta is spend and negative quote delta is receipt.",
      conservativePnl: "Open and buy-only inventory is marked to zero. Proceeds from tokens classified as externally sourced are excluded rather than treated as trading skill.",
      gas: "Full gas is deducted once for each indexed swap transaction. Approval-only and non-swap transaction gas is not included, so costs remain optimistic.",
      coverage: "The swap index covers each pool's first 300,000 blocks. Exits after that pool window are absent and therefore remain open inventory in the conservative view.",
      caveat: "Swap inventory does not reconcile ERC20 transfers or taxes. This is a screening study, not a copy-trading rule or production profitability result.",
    },
    sourceEntityPath: resolve(input.entityPath),
    sourceDatabasePath: databasePath,
    selectedEntities: selected.length,
    profiles,
  };
}

export function aggregateSearcherPnl(input: {
  readonly entity: SearcherEntityProfile;
  readonly transactions: readonly ExplorerTransaction[];
  readonly swapsByTransaction: ReadonlyMap<string, readonly OriginSwap[]>;
}): SearcherPnlProfile {
  const tokens = new Map<string, MutableToken>();
  let quoteSpent = 0n;
  let quoteReceived = 0n;
  let gas = 0n;
  let swapCount = 0;
  for (const transaction of input.transactions) {
    const swaps = input.swapsByTransaction.get(transaction.hash.toLowerCase());
    if (swaps === undefined || swaps.length === 0) continue;
    gas += BigInt(transaction.gasUsed) * BigInt(transaction.gasPrice);
    for (const swap of swaps) {
      swapCount += 1;
      const quoteDelta = BigInt(swap.quoteDeltaRaw);
      const tokenDelta = BigInt(swap.tokenDeltaRaw);
      if (quoteDelta > 0n) quoteSpent += quoteDelta;
      if (quoteDelta < 0n) quoteReceived -= quoteDelta;
      const token = mutableToken(tokens, swap.tokenAddress);
      token.pools.add(swap.poolAddress.toLowerCase());
      if (swap.side === "buy") token.buySwapCount += 1;
      else if (swap.side === "sell") token.sellSwapCount += 1;
      else token.ambiguousSwapCount += 1;
      if (swap.side === "buy") token.firstBuyBlock = minimum(token.firstBuyBlock, transaction.blockNumber);
      if (swap.side === "sell") {
        token.firstSellBlock = minimum(token.firstSellBlock, transaction.blockNumber);
        token.lastSellBlock = Math.max(token.lastSellBlock ?? transaction.blockNumber, transaction.blockNumber);
      }
      if (quoteDelta > 0n) token.quoteSpentRaw += quoteDelta;
      if (quoteDelta < 0n) token.quoteReceivedRaw -= quoteDelta;
      if (tokenDelta > 0n) token.tokenBoughtRaw += tokenDelta;
      if (tokenDelta < 0n) token.tokenSoldRaw -= tokenDelta;
    }
  }
  const tokenRows = [...tokens.values()].map(finalizeToken)
    .sort((left, right) => compareBigint(BigInt(right.grossCashPnlRaw), BigInt(left.grossCashPnlRaw)) || left.tokenAddress.localeCompare(right.tokenAddress));
  const counts = classificationCounts();
  for (const row of tokenRows) counts[row.classification] += 1;
  const nonExternalCash = tokenRows.reduce((sum, row) =>
    sum + (row.classification === "external_inventory" ? -BigInt(row.quoteSpentRaw) : BigInt(row.grossCashPnlRaw)), 0n);
  const conservativePnl = nonExternalCash - gas;
  const capital = tokenRows.reduce((sum, row) => sum + BigInt(row.quoteSpentRaw), 0n) + gas;
  return {
    address: input.entity.address,
    recurrencePools: input.entity.recurrence.distinctPools,
    explorerTransactions: input.transactions.length,
    outgoingSuccessfulTransactions: input.transactions.filter((row) => row.successful && row.from.toLowerCase() === input.entity.address.toLowerCase()).length,
    indexedSwapTransactions: input.swapsByTransaction.size,
    indexedSwaps: swapCount,
    quoteSpentRaw: quoteSpent.toString(),
    quoteReceivedRaw: quoteReceived.toString(),
    swapTransactionGasWei: gas.toString(),
    observedCashPnlAfterSwapGasRaw: (quoteReceived - quoteSpent - gas).toString(),
    conservativeSelfFinancedPnlRaw: conservativePnl.toString(),
    conservativeCapitalRaw: capital.toString(),
    conservativeReturnBps: capital === 0n ? null : Number(conservativePnl * 10_000n / capital),
    tokenClassifications: counts,
    closedWinnerGrossPnlRaw: tokenRows.filter((row) => row.classification === "closed_winner")
      .reduce((sum, row) => sum + BigInt(row.grossCashPnlRaw), 0n).toString(),
    closedLoserGrossPnlRaw: tokenRows.filter((row) => row.classification === "closed_loser")
      .reduce((sum, row) => sum + BigInt(row.grossCashPnlRaw), 0n).toString(),
    tokens: tokenRows,
  };
}

async function fetchAddressTransactions(input: {
  readonly address: Address;
  readonly cacheDirectory: string;
  readonly pageSize: number;
  readonly requestDelayMs: number;
  readonly progress?: (message: string) => void;
}): Promise<ExplorerTransaction[]> {
  const path = resolve(input.cacheDirectory, `${input.address.toLowerCase()}.json`);
  mkdirSync(dirname(path), { recursive: true });
  let cache = readTransactionCache(path, input.address);
  while (!cache.completed) {
    if (cache.nextPage * input.pageSize > 10_000) {
      cache = { ...cache, startBlock: cache.transactions.at(-1)?.blockNumber ?? cache.startBlock, nextPage: 1 };
    }
    const url = new URL(BLOCKSCOUT_BASE);
    url.search = new URLSearchParams({
      module: "account",
      action: "txlist",
      address: input.address,
      startblock: String(cache.startBlock),
      endblock: "99999999",
      page: String(cache.nextPage),
      offset: String(input.pageSize),
      sort: "asc",
    }).toString();
    const response = await retryFetch(url);
    const rows = Array.isArray(response.result) ? response.result : [];
    if (response.status !== "1" && !String(response.result).toLowerCase().includes("no transactions")) {
      throw new Error(`Blockscout txlist failed for ${input.address}: ${response.message}`);
    }
    const normalized = rows.map(parseExplorerTransaction);
    const transactions = [...new Map([...cache.transactions, ...normalized].map((row) => [row.hash.toLowerCase(), row])).values()]
      .sort((left, right) => left.blockNumber - right.blockNumber || left.hash.localeCompare(right.hash));
    const atWindowBoundary = rows.length === input.pageSize && cache.nextPage * input.pageSize >= 10_000;
    cache = {
      schemaVersion: 1,
      address: input.address,
      completed: rows.length < input.pageSize,
      startBlock: atWindowBoundary ? normalized.at(-1)?.blockNumber ?? cache.startBlock : cache.startBlock,
      nextPage: atWindowBoundary ? 1 : cache.nextPage + 1,
      transactions,
    };
    writeJsonAtomic(path, cache);
    input.progress?.(`${input.address}: fetched ${cache.transactions.length} explorer transactions`);
    if (!cache.completed) await delay(input.requestDelayMs);
  }
  return [...cache.transactions];
}

async function retryFetch(url: URL): Promise<BlockscoutResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
      return await response.json() as BlockscoutResponse;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await delay(1_000 * 2 ** attempt);
    }
  }
  throw lastError;
}

function parseExplorerTransaction(row: BlockscoutRow): ExplorerTransaction {
  return {
    hash: row.hash as Hex,
    blockNumber: Number(row.blockNumber),
    from: getAddress(row.from),
    to: /^0x[0-9a-fA-F]{40}$/u.test(row.to) ? getAddress(row.to) : null,
    gasUsed: row.gasUsed,
    gasPrice: row.gasPrice,
    successful: row.isError === "0" && row.txreceipt_status !== "0",
  };
}

function readTransactionCache(path: string, address: Address): TransactionCache {
  if (!existsSync(path)) return { schemaVersion: 1, address, completed: false, startBlock: 0, nextPage: 1, transactions: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as TransactionCache & { readonly startBlock?: number };
  const value: TransactionCache = { ...raw, startBlock: raw.startBlock ?? 0 };
  if (value.address.toLowerCase() !== address.toLowerCase()) throw new Error(`Transaction cache address mismatch: ${path}`);
  return value;
}

function mutableToken(tokens: Map<string, MutableToken>, address: Address): MutableToken {
  const key = address.toLowerCase();
  const existing = tokens.get(key);
  if (existing !== undefined) return existing;
  const created: MutableToken = {
    address, pools: new Set(), buySwapCount: 0, sellSwapCount: 0, ambiguousSwapCount: 0,
    quoteSpentRaw: 0n, quoteReceivedRaw: 0n, tokenBoughtRaw: 0n, tokenSoldRaw: 0n,
    firstBuyBlock: null, firstSellBlock: null, lastSellBlock: null,
  };
  tokens.set(key, created);
  return created;
}

function finalizeToken(token: MutableToken): SearcherTokenPnl {
  const lower = token.tokenBoughtRaw * 95n / 100n;
  const upper = token.tokenBoughtRaw * 105n / 100n;
  const closed = token.buySwapCount > 0 && token.sellSwapCount > 0 && token.tokenSoldRaw >= lower && token.tokenSoldRaw <= upper;
  const external = token.tokenSoldRaw > upper;
  const pnl = token.quoteReceivedRaw - token.quoteSpentRaw;
  let classification: SearcherTokenPnl["classification"];
  if (token.ambiguousSwapCount > 0 && token.buySwapCount === 0 && token.sellSwapCount === 0) classification = "ambiguous";
  else if (closed) classification = pnl > 0n ? "closed_winner" : "closed_loser";
  else if (external) classification = "external_inventory";
  else if (token.buySwapCount > 0 && token.sellSwapCount === 0) classification = "buy_only";
  else if (token.sellSwapCount > 0 && token.buySwapCount === 0) classification = "sell_only";
  else classification = "open_inventory";
  return {
    tokenAddress: token.address,
    poolCount: token.pools.size,
    buySwapCount: token.buySwapCount,
    sellSwapCount: token.sellSwapCount,
    quoteSpentRaw: token.quoteSpentRaw.toString(),
    quoteReceivedRaw: token.quoteReceivedRaw.toString(),
    tokenBoughtRaw: token.tokenBoughtRaw.toString(),
    tokenSoldRaw: token.tokenSoldRaw.toString(),
    firstBuyBlock: token.firstBuyBlock,
    firstSellBlock: token.firstSellBlock,
    lastSellBlock: token.lastSellBlock,
    firstExitHoldingBlocks: token.firstBuyBlock === null || token.firstSellBlock === null ? null : token.firstSellBlock - token.firstBuyBlock,
    classification,
    grossCashPnlRaw: pnl.toString(),
  };
}

function classificationCounts(): Record<SearcherTokenPnl["classification"], number> {
  return { closed_winner: 0, closed_loser: 0, open_inventory: 0, external_inventory: 0, buy_only: 0, sell_only: 0, ambiguous: 0 };
}

function compareBigint(left: bigint, right: bigint): number { return left < right ? -1 : left > right ? 1 : 0; }
function minimum(current: number | null, next: number): number { return current === null ? next : Math.min(current, next); }
function delay(milliseconds: number): Promise<void> { return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)); }

async function main(): Promise<void> {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const entityPath = process.argv[3] ?? "data/research/searcher-entity-profiles.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-pnl.json";
  const cacheDirectory = process.argv[5] ?? "data/research/searcher-pnl-cache";
  const entities = JSON.parse(readFileSync(resolve(entityPath), "utf8")) as SearcherEntityReport;
  const report = await analyzeSearcherPnl({
    databasePath,
    entities,
    entityPath,
    cacheDirectory,
    entityLimit: Number(process.env.SEARCHER_PNL_ENTITY_LIMIT ?? "5"),
    pageSize: Number(process.env.SEARCHER_PNL_PAGE_SIZE ?? "1000"),
    requestDelayMs: Number(process.env.SEARCHER_PNL_REQUEST_DELAY_MS ?? "500"),
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    profiles: report.profiles.map((row) => ({
      address: row.address,
      recurrencePools: row.recurrencePools,
      indexedSwapTransactions: row.indexedSwapTransactions,
      conservativeReturnBps: row.conservativeReturnBps,
      tokenClassifications: row.tokenClassifications,
    })),
  }, null, 2));
}

if (process.argv[1]?.endsWith("/analyze-searcher-pnl.js")) await main();
