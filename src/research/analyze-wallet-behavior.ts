import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { loadConfig } from "../config.js";
import { QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";

const V2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const DEFAULT_RPC_BATCH_SIZE = 20;
const DEFAULT_RPC_BATCH_DELAY_MS = 1_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 30_000;

export interface RawActivityLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly blockNumber: string;
  readonly transactionHash: string;
  readonly transactionIndex: string;
  readonly logIndex: string;
}

export interface DecodedV2Swap {
  readonly poolAddress: Address;
  readonly transactionHash: Hex;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly pairSender: Address;
  readonly recipient: Address;
  readonly amount0In: bigint;
  readonly amount1In: bigint;
  readonly amount0Out: bigint;
  readonly amount1Out: bigint;
}

export interface WalletTransaction {
  readonly hash: Hex;
  readonly from: Address;
  readonly to: Address | null;
  readonly input: Hex;
}

export interface WalletReceipt {
  readonly transactionHash: Hex;
  readonly gasUsed: Hex;
  readonly effectiveGasPrice: Hex;
  readonly status: Hex;
}

export interface WalletBehaviorRow {
  readonly wallet: Address;
  readonly transactionCount: number;
  readonly buyCount: number;
  readonly sellCount: number;
  readonly ambiguousSwapCount: number;
  readonly directBuyRecipientCount: number;
  readonly firstBuyBlock: number | null;
  readonly firstSellBlock: number | null;
  readonly lastSellBlock: number | null;
  readonly entryDelayBlocks: number | null;
  readonly firstExitHoldingBlocks: number | null;
  readonly quoteSpentRaw: string;
  readonly quoteReceivedRaw: string;
  readonly tokenBoughtRaw: string;
  readonly tokenSoldRaw: string;
  readonly swapInventoryRaw: string;
  readonly gasCostWei: string;
  readonly netCashPnlRaw: string | null;
  readonly netCashReturnBps: number | null;
  readonly classification: "closed_winner" | "closed_loser" | "open_inventory" | "external_inventory" | "sell_only" | "buy_only" | "ambiguous";
}

export interface WalletBehaviorReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly actor: string;
    readonly pnl: string;
    readonly closedPosition: string;
    readonly caveat: string;
  };
  readonly poolAddress: Address;
  readonly quoteAddress: Address;
  readonly quoteTokenIndex: 0 | 1;
  readonly gasComparableToQuote: boolean;
  readonly startBlock: number;
  readonly endBlock: number;
  readonly coverage: {
    readonly swapCount: number;
    readonly transactionCount: number;
    readonly resolvedTransactionCount: number;
    readonly receiptRequestedTransactionCount: number;
    readonly resolvedReceiptCount: number;
    readonly walletCount: number;
    readonly closedWalletCount: number;
    readonly closedWinnerCount: number;
  };
  readonly wallets: readonly WalletBehaviorRow[];
}

interface MutableWallet {
  readonly wallet: Address;
  readonly transactionHashes: Set<string>;
  buyCount: number;
  sellCount: number;
  ambiguousSwapCount: number;
  directBuyRecipientCount: number;
  firstBuyBlock: number | null;
  firstSellBlock: number | null;
  lastSellBlock: number | null;
  quoteSpentRaw: bigint;
  quoteReceivedRaw: bigint;
  tokenBoughtRaw: bigint;
  tokenSoldRaw: bigint;
  gasCostWei: bigint;
}

interface RpcTransactionResult {
  readonly hash: Hex;
  readonly from: Address;
  readonly to: Address | null;
  readonly input: Hex;
}

interface CacheFile {
  readonly transactions: Readonly<Record<string, WalletTransaction | null>>;
  readonly receipts: Readonly<Record<string, WalletReceipt | null>>;
}

export function decodeV2Swap(log: RawActivityLog): DecodedV2Swap {
  if (log.topics[0]?.toLowerCase() !== V2_SWAP_TOPIC) throw new TypeError("Log is not a V2 Swap event");
  if (log.topics.length < 3) throw new TypeError("V2 Swap event is missing indexed sender or recipient");
  if (!/^0x[0-9a-fA-F]{256}$/u.test(log.data)) throw new TypeError("V2 Swap data must contain four words");
  return {
    poolAddress: getAddress(log.address),
    transactionHash: fixedHex(log.transactionHash, 32, "transaction hash"),
    blockNumber: hexNumber(log.blockNumber, "block number"),
    transactionIndex: hexNumber(log.transactionIndex, "transaction index"),
    logIndex: hexNumber(log.logIndex, "log index"),
    pairSender: topicAddress(log.topics[1]!, "sender"),
    recipient: topicAddress(log.topics[2]!, "recipient"),
    amount0In: word(log.data, 0),
    amount1In: word(log.data, 1),
    amount0Out: word(log.data, 2),
    amount1Out: word(log.data, 3),
  };
}

export function aggregateWalletBehavior(input: {
  readonly swaps: readonly DecodedV2Swap[];
  readonly transactions: ReadonlyMap<string, WalletTransaction | null>;
  readonly receipts: ReadonlyMap<string, WalletReceipt | null>;
  readonly quoteTokenIndex: 0 | 1;
  readonly gasComparableToQuote: boolean;
}): readonly WalletBehaviorRow[] {
  const firstSwapBlock = input.swaps.reduce((minimum, swap) => Math.min(minimum, swap.blockNumber), Number.POSITIVE_INFINITY);
  const wallets = new Map<string, MutableWallet>();

  for (const swap of input.swaps) {
    const transaction = input.transactions.get(swap.transactionHash.toLowerCase());
    if (transaction === null || transaction === undefined) continue;
    const wallet = mutableWallet(wallets, transaction.from);
    const hashKey = swap.transactionHash.toLowerCase();
    if (!wallet.transactionHashes.has(hashKey)) {
      wallet.transactionHashes.add(hashKey);
      const receipt = input.receipts.get(hashKey);
      if (receipt !== null && receipt !== undefined && receipt.status !== "0x0") {
        wallet.gasCostWei += BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
      }
    }

    const quoteSpent = input.quoteTokenIndex === 0 ? swap.amount0In : swap.amount1In;
    const quoteReceived = input.quoteTokenIndex === 0 ? swap.amount0Out : swap.amount1Out;
    const tokenBought = input.quoteTokenIndex === 0 ? swap.amount1Out : swap.amount0Out;
    const tokenSold = input.quoteTokenIndex === 0 ? swap.amount1In : swap.amount0In;
    const buy = quoteSpent > 0n && tokenBought > 0n && quoteReceived === 0n && tokenSold === 0n;
    const sell = quoteReceived > 0n && tokenSold > 0n && quoteSpent === 0n && tokenBought === 0n;

    if (buy) {
      wallet.buyCount += 1;
      wallet.quoteSpentRaw += quoteSpent;
      wallet.tokenBoughtRaw += tokenBought;
      wallet.firstBuyBlock = minimumBlock(wallet.firstBuyBlock, swap.blockNumber);
      if (swap.recipient.toLowerCase() === transaction.from.toLowerCase()) wallet.directBuyRecipientCount += 1;
    } else if (sell) {
      wallet.sellCount += 1;
      wallet.quoteReceivedRaw += quoteReceived;
      wallet.tokenSoldRaw += tokenSold;
      wallet.firstSellBlock = minimumBlock(wallet.firstSellBlock, swap.blockNumber);
      wallet.lastSellBlock = Math.max(wallet.lastSellBlock ?? swap.blockNumber, swap.blockNumber);
    } else {
      wallet.ambiguousSwapCount += 1;
    }
  }

  return [...wallets.values()].map((wallet) => finalizeWallet(wallet, firstSwapBlock, input.gasComparableToQuote))
    .sort((left, right) => comparePnl(right, left) || left.wallet.localeCompare(right.wallet));
}

export async function analyzeWalletBehavior(input: {
  readonly rawDirectory: string;
  readonly poolAddress: Address;
  readonly quoteAddress: Address;
  readonly quoteTokenIndex: 0 | 1;
  readonly outputPath: string;
  readonly rpc: RpcClient;
  readonly startBlock: number;
  readonly endBlock: number;
}): Promise<WalletBehaviorReport> {
  const swaps = readPoolSwaps(input.rawDirectory, input.poolAddress, input.startBlock, input.endBlock);
  if (swaps.length === 0) throw new Error("No matching V2 swaps found in the requested range");
  const hashes = [...new Set(swaps.map((swap) => swap.transactionHash.toLowerCase()))].sort();
  const cachePath = `${input.outputPath}.rpc-cache.json`;
  const cache = readCache(cachePath);
  await enrichTransactions(cache, hashes, input.rpc, cachePath);
  const transactions = new Map(Object.entries(cache.transactions));
  const preliminary = aggregateWalletBehavior({
    swaps,
    transactions,
    receipts: new Map(),
    quoteTokenIndex: input.quoteTokenIndex,
    gasComparableToQuote: false,
  });
  const closedWallets = new Set(preliminary
    .filter((wallet) => wallet.netCashPnlRaw !== null)
    .map((wallet) => wallet.wallet.toLowerCase()));
  const receiptHashes = hashes.filter((hash) => {
    const transaction = transactions.get(hash);
    return transaction !== null && transaction !== undefined && closedWallets.has(transaction.from.toLowerCase());
  });
  await enrichReceipts(cache, receiptHashes, input.rpc, cachePath);
  const receipts = new Map(Object.entries(cache.receipts));
  const gasComparableToQuote = input.quoteAddress.toLowerCase() === QUOTE_TOKENS.weth.toLowerCase();
  const wallets = aggregateWalletBehavior({
    swaps,
    transactions,
    receipts,
    quoteTokenIndex: input.quoteTokenIndex,
    gasComparableToQuote,
  });
  const report: WalletBehaviorReport = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      actor: "Transaction from-address; V2 recipient is retained to measure direct delivery. Smart accounts, relayers, and transfers outside swaps remain ambiguous.",
      pnl: "Closed-position quote cash flow is quote received minus quote spent and, for WETH quotes, full transaction gas. No future mark price is used.",
      closedPosition: "At least one buy and sell, with swap-attributed token sold between 95% and 105% of token bought.",
      caveat: "This is descriptive wallet research. A winning label becomes an entry feature only when computed from trades closed strictly before the simulated decision.",
    },
    poolAddress: input.poolAddress,
    quoteAddress: input.quoteAddress,
    quoteTokenIndex: input.quoteTokenIndex,
    gasComparableToQuote,
    startBlock: input.startBlock,
    endBlock: input.endBlock,
    coverage: {
      swapCount: swaps.length,
      transactionCount: hashes.length,
      resolvedTransactionCount: hashes.filter((hash) => transactions.get(hash) !== null && transactions.get(hash) !== undefined).length,
      receiptRequestedTransactionCount: receiptHashes.length,
      resolvedReceiptCount: receiptHashes.filter((hash) => receipts.get(hash) !== null && receipts.get(hash) !== undefined).length,
      walletCount: wallets.length,
      closedWalletCount: wallets.filter((wallet) => wallet.classification === "closed_winner" || wallet.classification === "closed_loser").length,
      closedWinnerCount: wallets.filter((wallet) => wallet.classification === "closed_winner").length,
    },
    wallets,
  };
  writeJsonAtomic(input.outputPath, report);
  return report;
}

function readPoolSwaps(directory: string, poolAddress: Address, startBlock: number, endBlock: number): DecodedV2Swap[] {
  const poolKey = poolAddress.toLowerCase();
  const swaps: DecodedV2Swap[] = [];
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".json")).sort()) {
    const rows = JSON.parse(readFileSync(resolve(directory, name), "utf8")) as RawActivityLog[];
    for (const row of rows) {
      if (row.address.toLowerCase() !== poolKey || row.topics[0]?.toLowerCase() !== V2_SWAP_TOPIC) continue;
      const swap = decodeV2Swap(row);
      if (swap.blockNumber >= startBlock && swap.blockNumber <= endBlock) swaps.push(swap);
    }
  }
  return swaps.sort((left, right) => left.blockNumber - right.blockNumber ||
    left.transactionIndex - right.transactionIndex || left.logIndex - right.logIndex);
}

function mutableWallet(wallets: Map<string, MutableWallet>, address: Address): MutableWallet {
  const key = address.toLowerCase();
  const existing = wallets.get(key);
  if (existing !== undefined) return existing;
  const created: MutableWallet = {
    wallet: getAddress(address), transactionHashes: new Set(), buyCount: 0, sellCount: 0,
    ambiguousSwapCount: 0, directBuyRecipientCount: 0, firstBuyBlock: null,
    firstSellBlock: null, lastSellBlock: null, quoteSpentRaw: 0n, quoteReceivedRaw: 0n,
    tokenBoughtRaw: 0n, tokenSoldRaw: 0n, gasCostWei: 0n,
  };
  wallets.set(key, created);
  return created;
}

function finalizeWallet(wallet: MutableWallet, firstSwapBlock: number, gasComparableToQuote: boolean): WalletBehaviorRow {
  const inventory = wallet.tokenBoughtRaw - wallet.tokenSoldRaw;
  const lowerClosed = wallet.tokenBoughtRaw * 95n / 100n;
  const upperClosed = wallet.tokenBoughtRaw * 105n / 100n;
  const closed = wallet.buyCount > 0 && wallet.sellCount > 0 &&
    wallet.tokenSoldRaw >= lowerClosed && wallet.tokenSoldRaw <= upperClosed;
  const externalInventory = wallet.tokenBoughtRaw > 0n && wallet.tokenSoldRaw > upperClosed;
  const grossPnl = wallet.quoteReceivedRaw - wallet.quoteSpentRaw;
  const netPnl = closed ? grossPnl - (gasComparableToQuote ? wallet.gasCostWei : 0n) : null;
  const capital = closed ? wallet.quoteSpentRaw + (gasComparableToQuote ? wallet.gasCostWei : 0n) : 0n;
  const returnBps = netPnl !== null && capital > 0n ? Number(netPnl * 10_000n / capital) : null;
  let classification: WalletBehaviorRow["classification"];
  if (wallet.ambiguousSwapCount > 0 && wallet.buyCount === 0 && wallet.sellCount === 0) classification = "ambiguous";
  else if (closed) classification = (netPnl ?? grossPnl) > 0n ? "closed_winner" : "closed_loser";
  else if (externalInventory) classification = "external_inventory";
  else if (wallet.buyCount > 0 && wallet.sellCount === 0) classification = "buy_only";
  else if (wallet.sellCount > 0 && wallet.buyCount === 0) classification = "sell_only";
  else classification = "open_inventory";
  return {
    wallet: wallet.wallet,
    transactionCount: wallet.transactionHashes.size,
    buyCount: wallet.buyCount,
    sellCount: wallet.sellCount,
    ambiguousSwapCount: wallet.ambiguousSwapCount,
    directBuyRecipientCount: wallet.directBuyRecipientCount,
    firstBuyBlock: wallet.firstBuyBlock,
    firstSellBlock: wallet.firstSellBlock,
    lastSellBlock: wallet.lastSellBlock,
    entryDelayBlocks: wallet.firstBuyBlock === null ? null : wallet.firstBuyBlock - firstSwapBlock,
    firstExitHoldingBlocks: wallet.firstBuyBlock === null || wallet.firstSellBlock === null ? null : wallet.firstSellBlock - wallet.firstBuyBlock,
    quoteSpentRaw: wallet.quoteSpentRaw.toString(),
    quoteReceivedRaw: wallet.quoteReceivedRaw.toString(),
    tokenBoughtRaw: wallet.tokenBoughtRaw.toString(),
    tokenSoldRaw: wallet.tokenSoldRaw.toString(),
    swapInventoryRaw: inventory.toString(),
    gasCostWei: wallet.gasCostWei.toString(),
    netCashPnlRaw: netPnl?.toString() ?? null,
    netCashReturnBps: returnBps,
    classification,
  };
}

function comparePnl(left: WalletBehaviorRow, right: WalletBehaviorRow): number {
  const leftPnl = left.netCashPnlRaw === null ? null : BigInt(left.netCashPnlRaw);
  const rightPnl = right.netCashPnlRaw === null ? null : BigInt(right.netCashPnlRaw);
  if (leftPnl === null && rightPnl === null) return 0;
  if (leftPnl === null) return -1;
  if (rightPnl === null) return 1;
  return leftPnl < rightPnl ? -1 : leftPnl > rightPnl ? 1 : 0;
}

async function enrichTransactions(cache: { transactions: Record<string, WalletTransaction | null>; receipts: Record<string, WalletReceipt | null> }, hashes: readonly string[], rpc: RpcClient, cachePath: string): Promise<void> {
  const missingTransactions = hashes.filter((hash) => cache.transactions[hash] === undefined);
  await enrichMethod(missingTransactions, "eth_getTransactionByHash", rpc, (hash, value) => {
    const row = value as RpcTransactionResult | null;
    cache.transactions[hash] = row === null ? null : {
      hash: fixedHex(row.hash, 32, "RPC transaction hash"),
      from: getAddress(row.from),
      to: row.to === null ? null : getAddress(row.to),
      input: fixedHex(row.input, null, "RPC transaction input"),
    };
  }, () => writeJsonAtomic(cachePath, cache));
  writeJsonAtomic(cachePath, cache);
}

async function enrichReceipts(cache: { transactions: Record<string, WalletTransaction | null>; receipts: Record<string, WalletReceipt | null> }, hashes: readonly string[], rpc: RpcClient, cachePath: string): Promise<void> {
  const missingReceipts = hashes.filter((hash) => cache.receipts[hash] === undefined);
  await enrichMethod(missingReceipts, "eth_getTransactionReceipt", rpc, (hash, value) => {
    const row = value as WalletReceipt | null;
    cache.receipts[hash] = row === null ? null : row;
  }, () => writeJsonAtomic(cachePath, cache));
  writeJsonAtomic(cachePath, cache);
}

async function enrichMethod(hashes: readonly string[], method: string, rpc: RpcClient, assign: (hash: string, value: unknown) => void, checkpoint: () => void): Promise<void> {
  const batchSize = environmentInteger("WALLET_RPC_BATCH_SIZE", DEFAULT_RPC_BATCH_SIZE);
  const batchDelayMs = environmentInteger("WALLET_RPC_BATCH_DELAY_MS", DEFAULT_RPC_BATCH_DELAY_MS);
  const rateLimitBackoffMs = environmentInteger("WALLET_RPC_RATE_LIMIT_BACKOFF_MS", DEFAULT_RATE_LIMIT_BACKOFF_MS);
  for (let index = 0; index < hashes.length; index += batchSize) {
    const batch = hashes.slice(index, index + batchSize);
    let values: unknown[] | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        values = await rpc.batchRequest<unknown>(method, batch.map((hash) => [hash]));
        break;
      } catch (error) {
        if (attempt === 7) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const delay = message.includes("429") ? rateLimitBackoffMs * (attempt + 1) : 500 * 2 ** attempt;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, delay));
      }
    }
    if (values === undefined) throw new Error(`${method} exhausted retries`);
    batch.forEach((hash, offset) => assign(hash, values![offset]));
    if (index % (batchSize * 10) === 0) checkpoint();
    process.stderr.write(`${method}: ${Math.min(index + batch.length, hashes.length)}/${hashes.length}\r`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, batchDelayMs));
  }
  if (hashes.length > 0) process.stderr.write("\n");
}

function readCache(path: string): { transactions: Record<string, WalletTransaction | null>; receipts: Record<string, WalletReceipt | null> } {
  if (!existsSync(path)) return { transactions: {}, receipts: {} };
  const value = JSON.parse(readFileSync(path, "utf8")) as CacheFile;
  return { transactions: { ...value.transactions }, receipts: { ...value.receipts } };
}

function word(data: string, index: number): bigint {
  return BigInt(`0x${data.slice(2 + index * 64, 2 + (index + 1) * 64)}`);
}

function topicAddress(value: string, name: string): Address {
  if (!/^0x[0-9a-fA-F]{64}$/u.test(value)) throw new TypeError(`Invalid ${name} topic`);
  return getAddress(`0x${value.slice(-40)}`);
}

function fixedHex(value: string, bytes: number | null, name: string): Hex {
  const pattern = bytes === null ? /^0x(?:[0-9a-fA-F]{2})*$/u : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`, "u");
  if (!pattern.test(value)) throw new TypeError(`Invalid ${name}`);
  return value as Hex;
}

function hexNumber(value: string, name: string): number {
  if (!/^0x[0-9a-fA-F]+$/u.test(value)) throw new TypeError(`Invalid ${name}`);
  const parsed = Number.parseInt(value, 16);
  if (!Number.isSafeInteger(parsed)) throw new TypeError(`${name} exceeds safe integer range`);
  return parsed;
}

function minimumBlock(current: number | null, next: number): number {
  return current === null ? next : Math.min(current, next);
}

function parseBlock(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(`${name} must be a non-negative integer`);
  return parsed;
}

function environmentInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new TypeError(`${name} must be a positive integer`);
  return parsed;
}

async function main(): Promise<void> {
  const rawDirectory = resolve(process.argv[2] ?? "");
  if (!existsSync(rawDirectory)) throw new Error(`Raw activity directory not found: ${rawDirectory}`);
  const poolAddress = getAddress(process.argv[3] ?? "");
  const quoteAddress = getAddress(process.argv[4] ?? "");
  const quoteTokenIndexValue = Number(process.argv[5]);
  if (quoteTokenIndexValue !== 0 && quoteTokenIndexValue !== 1) throw new TypeError("quote token index must be 0 or 1");
  const outputPath = resolve(process.argv[6] ?? "data/research/wallet-behavior-pilot.json");
  const startBlock = parseBlock(process.argv[7], 0, "start block");
  const endBlock = parseBlock(process.argv[8], Number.MAX_SAFE_INTEGER, "end block");
  if (endBlock < startBlock) throw new TypeError("end block must be greater than or equal to start block");
  const config = loadConfig();
  const rpcSource = process.env.WALLET_RPC_SOURCE ?? "public";
  if (rpcSource !== "public" && rpcSource !== "archive") throw new TypeError("WALLET_RPC_SOURCE must be public or archive");
  const rpcUrl = rpcSource === "archive" ? config.archiveRpcUrl : config.publicRpcUrl;
  if (rpcUrl === null) throw new Error("WALLET_RPC_SOURCE=archive requires the configured Alchemy key");
  const report = await analyzeWalletBehavior({
    rawDirectory,
    poolAddress,
    quoteAddress,
    quoteTokenIndex: quoteTokenIndexValue,
    outputPath,
    rpc: new RpcClient(rpcUrl),
    startBlock,
    endBlock,
  });
  console.log(JSON.stringify({ outputPath, coverage: report.coverage }, null, 2));
}

if (process.argv[1]?.endsWith("/analyze-wallet-behavior.js")) await main();
