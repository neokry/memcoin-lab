import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import type { ExplorerTransaction, SearcherPnlProfile, SearcherPnlReport } from "./analyze-searcher-pnl.js";
import {
  fetchSearcherTokenTransfers,
  initializeSearcherTransferCache,
  loadSearcherTokenTransfers,
  type SearcherTokenTransfer,
} from "./searcher-transfers.js";

export interface SearcherDetailedSwap {
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly transactionHash: Hex;
  readonly transactionGasWeiRaw: string;
  readonly tokenAddress: Address;
  readonly quoteDeltaRaw: string;
  readonly tokenDeltaRaw: string;
  readonly side: "buy" | "sell" | "ambiguous";
}

export interface SearcherTransferTokenReconciliation {
  readonly tokenAddress: Address;
  readonly transferCount: number;
  readonly firstBuyBlock: number | null;
  readonly lastBuyBlock: number | null;
  readonly firstSellBlock: number | null;
  readonly lastSellBlock: number | null;
  readonly selfFinancedPositionClosed: boolean;
  readonly swapBuyReceiptRaw: string;
  readonly swapSellSentRaw: string;
  readonly externalInboundRaw: string;
  readonly nonSwapOutboundRaw: string;
  readonly endingSelfFinancedInventoryRaw: string;
  readonly endingExternalInventoryRaw: string;
  readonly unmatchedOutboundRaw: string;
  readonly quoteSpentRaw: string;
  readonly quoteReceivedRaw: string;
  readonly selfFinancedQuoteReceivedRaw: string;
  readonly excludedExternalQuoteReceivedRaw: string;
  readonly unresolvedQuoteReceivedRaw: string;
  readonly poolTokenBoughtRaw: string;
  readonly poolTokenSoldRaw: string;
  readonly buyReceiptBps: number | null;
  readonly sellDeliveryBps: number | null;
  readonly allocatedSwapGasWeiRaw: string;
  readonly conservativeCashPnlRaw: string;
  readonly conservativeNetPnlRaw: string;
  readonly closedEpisodes: readonly SearcherTransferClosedEpisode[];
}

export interface SearcherTransferClosedEpisode {
  readonly openedBlock: number;
  readonly openedTransactionIndex: number;
  readonly openedTransactionHash: Hex;
  readonly closedBlock: number;
  readonly quoteSpentRaw: string;
  readonly selfFinancedQuoteReceivedRaw: string;
  readonly allocatedSwapGasWeiRaw: string;
  readonly netPnlRaw: string;
}

export interface SearcherTransferReconciliationProfile {
  readonly address: Address;
  readonly sourceConservativePnlRaw: string;
  readonly fetchedTransferCount: number;
  readonly relevantTransferCount: number;
  readonly swapTokenCount: number;
  readonly tokensWithNoTransferEvidence: number;
  readonly tokensWithUnmatchedOutbound: number;
  readonly quoteSpentRaw: string;
  readonly quoteReceivedRaw: string;
  readonly selfFinancedQuoteReceivedRaw: string;
  readonly excludedExternalQuoteReceivedRaw: string;
  readonly unresolvedQuoteReceivedRaw: string;
  readonly swapTransactionGasWei: string;
  readonly reconciledSelfFinancedPnlRaw: string;
  readonly reconciledCapitalRaw: string;
  readonly reconciledReturnBps: number | null;
  readonly tokens: readonly SearcherTransferTokenReconciliation[];
}

export interface SearcherTransferReconciliationReport {
  readonly schemaVersion: 2;
  readonly generatedAt: number;
  readonly methodology: {
    readonly transferSource: string;
    readonly chronology: string;
    readonly attribution: string;
    readonly valuation: string;
    readonly limitations: string;
  };
  readonly sourcePnlPath: string;
  readonly sourceDatabasePath: string;
  readonly transferCachePath: string;
  readonly selectedEntities: number;
  readonly profiles: readonly SearcherTransferReconciliationProfile[];
}

interface TransactionCache {
  readonly address: Address;
  readonly completed: boolean;
  readonly transactions: readonly ExplorerTransaction[];
}

interface SwapRow {
  readonly block_number: number;
  readonly transaction_index: number;
  readonly transaction_hash: string;
  readonly token_address: string;
  readonly quote_delta_raw: string;
  readonly token_delta_raw: string;
  readonly side: SearcherDetailedSwap["side"];
  readonly transaction_gas_wei_raw: string;
}

interface MutableInventory {
  self: bigint;
  external: bigint;
  unmatched: bigint;
}

interface MutableSellAttribution {
  totalSent: bigint;
  selfSent: bigint;
  externalSent: bigint;
  unmatchedSent: bigint;
}

interface MutableTokenResult {
  readonly tokenAddress: Address;
  transferCount: number;
  swapBuyReceipt: bigint;
  swapSellSent: bigint;
  externalInbound: bigint;
  nonSwapOutbound: bigint;
  readonly inventory: MutableInventory;
  readonly sellByTransaction: Map<string, MutableSellAttribution>;
}

export async function reconcileSearcherTransfers(input: {
  readonly databasePath: string;
  readonly pnl: SearcherPnlReport;
  readonly pnlPath: string;
  readonly transactionCacheDirectory: string;
  readonly transferCachePath: string;
  readonly entityLimit?: number;
  readonly pageSize?: number;
  readonly requestDelayMs?: number;
  readonly progress?: (message: string) => void;
}): Promise<SearcherTransferReconciliationReport> {
  const databasePath = resolve(input.databasePath);
  const transferCachePath = resolve(input.transferCachePath);
  const activity = new DatabaseSync(databasePath, { readOnly: true });
  const transfersDatabase = new DatabaseSync(transferCachePath);
  initializeSearcherTransferCache(transfersDatabase);
  const selected = input.pnl.profiles.slice(0, input.entityLimit ?? input.pnl.profiles.length);
  const profiles: SearcherTransferReconciliationProfile[] = [];
  try {
    for (const [index, profile] of selected.entries()) {
      await fetchSearcherTokenTransfers({
        database: transfersDatabase,
        address: profile.address,
        pageSize: input.pageSize ?? 1_000,
        requestDelayMs: input.requestDelayMs ?? 300,
        ...(input.progress === undefined ? {} : { progress: input.progress }),
      });
      const transactions = readTransactionCache(input.transactionCacheDirectory, profile.address);
      const swaps = loadDetailedSwaps(activity, transactions, profile.address);
      const transfers = loadSearcherTokenTransfers(transfersDatabase, profile.address);
      profiles.push(reconcileSearcherProfile({ profile, swaps, transfers }));
      input.progress?.(`reconciled searcher transfers ${index + 1}/${selected.length}`);
    }
    transfersDatabase.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  } finally {
    activity.close();
    transfersDatabase.close();
  }
  return {
    schemaVersion: 2,
    generatedAt: Date.now(),
    methodology: {
      transferSource: "Complete paginated public Blockscout ERC20 transfer histories for each selected direct-address candidate.",
      chronology: "Transfers are replayed by block, transaction index, and explorer response sequence. Swap evidence and each closed episode's opening transaction are retained by exact transaction hash.",
      attribution: "External inventory is consumed before self-financed inventory on sells; self-financed inventory is consumed first on non-swap outflows. Sell proceeds are attributed pro rata and unresolved proceeds are excluded.",
      valuation: "All quote spend and swap-transaction gas are charged. Open inventory is valued at zero; externally financed and unresolved sell proceeds receive zero credit.",
      limitations: "The legacy explorer feed omits log index, so within-transaction response order is retained. Transfer-tax and airdrop flows are visible, but rebasing or balance changes without ERC20 Transfer events fail closed only when they create an observed deficit.",
    },
    sourcePnlPath: resolve(input.pnlPath),
    sourceDatabasePath: databasePath,
    transferCachePath,
    selectedEntities: selected.length,
    profiles,
  };
}

export function reconcileSearcherProfile(input: {
  readonly profile: SearcherPnlProfile;
  readonly swaps: readonly SearcherDetailedSwap[];
  readonly transfers: readonly SearcherTokenTransfer[];
}): SearcherTransferReconciliationProfile {
  const actor = input.profile.address.toLowerCase();
  const swapsByToken = groupBy(input.swaps, (row) => row.tokenAddress.toLowerCase());
  const gasAllocation = allocateTransactionGas(input.swaps);
  const swapsByTokenTransaction = new Map<string, Map<string, SearcherDetailedSwap[]>>();
  for (const [token, swaps] of swapsByToken) swapsByTokenTransaction.set(token, groupBy(swaps, (row) => row.transactionHash.toLowerCase()));
  const relevantTransfers = input.transfers.filter((row) => swapsByToken.has(row.tokenAddress.toLowerCase()));
  const transfersByToken = groupBy(relevantTransfers, (row) => row.tokenAddress.toLowerCase());
  const tokenResults: SearcherTransferTokenReconciliation[] = [];

  for (const [tokenKey, tokenSwaps] of swapsByToken) {
    const tokenAddress = getAddress(tokenKey);
    const txSwaps = swapsByTokenTransaction.get(tokenKey) ?? new Map();
    const mutable: MutableTokenResult = {
      tokenAddress,
      transferCount: 0,
      swapBuyReceipt: 0n,
      swapSellSent: 0n,
      externalInbound: 0n,
      nonSwapOutbound: 0n,
      inventory: { self: 0n, external: 0n, unmatched: 0n },
      sellByTransaction: new Map(),
    };
    for (const transfer of transfersByToken.get(tokenKey) ?? []) {
      mutable.transferCount += 1;
      const hash = transfer.transactionHash.toLowerCase();
      const tx = summarizeTransactionSwaps(txSwaps.get(hash) ?? []);
      const value = BigInt(transfer.valueRaw);
      const inbound = transfer.to.toLowerCase() === actor;
      const outbound = transfer.from.toLowerCase() === actor;
      if (inbound) {
        if (tx.quoteSpent > 0n) {
          mutable.inventory.self += value;
          mutable.swapBuyReceipt += value;
        } else {
          mutable.inventory.external += value;
          mutable.externalInbound += value;
        }
      }
      if (outbound) {
        if (tx.quoteReceived > 0n) {
          const attribution = mutable.sellByTransaction.get(hash) ?? {
            totalSent: 0n, selfSent: 0n, externalSent: 0n, unmatchedSent: 0n,
          };
          const consumed = consumeForSell(mutable.inventory, value);
          attribution.totalSent += value;
          attribution.selfSent += consumed.self;
          attribution.externalSent += consumed.external;
          attribution.unmatchedSent += consumed.unmatched;
          mutable.sellByTransaction.set(hash, attribution);
          mutable.swapSellSent += value;
        } else {
          mutable.nonSwapOutbound += value;
          consumeForNonSwapOutflow(mutable.inventory, value);
        }
      }
    }

    const quoteSpent = tokenSwaps.reduce((sum, row) => sum + positive(BigInt(row.quoteDeltaRaw)), 0n);
    const quoteReceived = tokenSwaps.reduce((sum, row) => sum + positive(-BigInt(row.quoteDeltaRaw)), 0n);
    const poolBought = tokenSwaps.reduce((sum, row) => sum + positive(BigInt(row.tokenDeltaRaw)), 0n);
    const poolSold = tokenSwaps.reduce((sum, row) => sum + positive(-BigInt(row.tokenDeltaRaw)), 0n);
    const firstBuyBlock = minimumBlock(tokenSwaps.filter((row) => row.side === "buy").map((row) => row.blockNumber));
    const lastBuyBlock = maximumBlock(tokenSwaps.filter((row) => row.side === "buy").map((row) => row.blockNumber));
    const firstSellBlock = minimumBlock(tokenSwaps.filter((row) => row.side === "sell").map((row) => row.blockNumber));
    const lastSellBlock = maximumBlock(tokenSwaps.filter((row) => row.side === "sell").map((row) => row.blockNumber));
    let selfProceeds = 0n;
    let externalProceeds = 0n;
    let unresolvedProceeds = 0n;
    for (const [hash, swaps] of txSwaps) {
      const received = summarizeTransactionSwaps(swaps).quoteReceived;
      if (received === 0n) continue;
      const attribution = mutable.sellByTransaction.get(hash);
      if (attribution === undefined || attribution.totalSent === 0n) {
        unresolvedProceeds += received;
        continue;
      }
      const self = received * attribution.selfSent / attribution.totalSent;
      const external = received * attribution.externalSent / attribution.totalSent;
      selfProceeds += self;
      externalProceeds += external;
      unresolvedProceeds += received - self - external;
    }
    const allocatedGas = gasAllocation.byToken.get(tokenKey) ?? 0n;
    const conservativeCashPnl = selfProceeds - quoteSpent;
    const closedEpisodes = buildClosedEpisodes({
      actor,
      tokenSwaps,
      transfers: transfersByToken.get(tokenKey) ?? [],
      gasByTransaction: gasAllocation.byTokenTransaction.get(tokenKey) ?? new Map(),
    });
    tokenResults.push({
      tokenAddress,
      transferCount: mutable.transferCount,
      firstBuyBlock,
      lastBuyBlock,
      firstSellBlock,
      lastSellBlock,
      selfFinancedPositionClosed: firstBuyBlock !== null && lastSellBlock !== null && mutable.inventory.self === 0n,
      swapBuyReceiptRaw: mutable.swapBuyReceipt.toString(),
      swapSellSentRaw: mutable.swapSellSent.toString(),
      externalInboundRaw: mutable.externalInbound.toString(),
      nonSwapOutboundRaw: mutable.nonSwapOutbound.toString(),
      endingSelfFinancedInventoryRaw: mutable.inventory.self.toString(),
      endingExternalInventoryRaw: mutable.inventory.external.toString(),
      unmatchedOutboundRaw: mutable.inventory.unmatched.toString(),
      quoteSpentRaw: quoteSpent.toString(),
      quoteReceivedRaw: quoteReceived.toString(),
      selfFinancedQuoteReceivedRaw: selfProceeds.toString(),
      excludedExternalQuoteReceivedRaw: externalProceeds.toString(),
      unresolvedQuoteReceivedRaw: unresolvedProceeds.toString(),
      poolTokenBoughtRaw: poolBought.toString(),
      poolTokenSoldRaw: poolSold.toString(),
      buyReceiptBps: ratioBps(mutable.swapBuyReceipt, poolBought),
      sellDeliveryBps: ratioBps(poolSold, mutable.swapSellSent),
      allocatedSwapGasWeiRaw: allocatedGas.toString(),
      conservativeCashPnlRaw: conservativeCashPnl.toString(),
      conservativeNetPnlRaw: (conservativeCashPnl - allocatedGas).toString(),
      closedEpisodes,
    });
  }
  tokenResults.sort((left, right) => compareBigint(BigInt(right.conservativeCashPnlRaw), BigInt(left.conservativeCashPnlRaw)) ||
    left.tokenAddress.localeCompare(right.tokenAddress));
  const quoteSpent = sumField(tokenResults, "quoteSpentRaw");
  const quoteReceived = sumField(tokenResults, "quoteReceivedRaw");
  const selfReceived = sumField(tokenResults, "selfFinancedQuoteReceivedRaw");
  const externalReceived = sumField(tokenResults, "excludedExternalQuoteReceivedRaw");
  const unresolvedReceived = sumField(tokenResults, "unresolvedQuoteReceivedRaw");
  const gas = sumField(tokenResults, "allocatedSwapGasWeiRaw");
  if (gas !== BigInt(input.profile.swapTransactionGasWei)) {
    throw new Error(`Allocated swap gas does not match source PnL for ${input.profile.address}`);
  }
  const pnl = selfReceived - quoteSpent - gas;
  const capital = quoteSpent + gas;
  return {
    address: input.profile.address,
    sourceConservativePnlRaw: input.profile.conservativeSelfFinancedPnlRaw,
    fetchedTransferCount: input.transfers.length,
    relevantTransferCount: relevantTransfers.length,
    swapTokenCount: tokenResults.length,
    tokensWithNoTransferEvidence: tokenResults.filter((row) => row.transferCount === 0).length,
    tokensWithUnmatchedOutbound: tokenResults.filter((row) => BigInt(row.unmatchedOutboundRaw) > 0n).length,
    quoteSpentRaw: quoteSpent.toString(),
    quoteReceivedRaw: quoteReceived.toString(),
    selfFinancedQuoteReceivedRaw: selfReceived.toString(),
    excludedExternalQuoteReceivedRaw: externalReceived.toString(),
    unresolvedQuoteReceivedRaw: unresolvedReceived.toString(),
    swapTransactionGasWei: gas.toString(),
    reconciledSelfFinancedPnlRaw: pnl.toString(),
    reconciledCapitalRaw: capital.toString(),
    reconciledReturnBps: capital === 0n ? null : Number(pnl * 10_000n / capital),
    tokens: tokenResults,
  };
}

function loadDetailedSwaps(
  database: DatabaseSync,
  transactions: readonly ExplorerTransaction[],
  address: Address,
): SearcherDetailedSwap[] {
  database.exec(`
    CREATE TEMP TABLE IF NOT EXISTS detailed_swap_transactions (
      transaction_hash TEXT PRIMARY KEY,
      block_number INTEGER NOT NULL,
      transaction_gas_wei_raw TEXT NOT NULL
    ) WITHOUT ROWID;
    DELETE FROM detailed_swap_transactions;
  `);
  const insert = database.prepare(`
    INSERT OR REPLACE INTO detailed_swap_transactions(
      transaction_hash, block_number, transaction_gas_wei_raw
    ) VALUES (?, ?, ?)
  `);
  database.exec("BEGIN");
  try {
    for (const transaction of transactions) {
      if (!transaction.successful || transaction.from.toLowerCase() !== address.toLowerCase()) continue;
      insert.run(
        transaction.hash.toLowerCase(),
        transaction.blockNumber,
        (BigInt(transaction.gasUsed) * BigInt(transaction.gasPrice)).toString(),
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  const found = database.prepare(`
    SELECT s.block_number, s.transaction_index, s.transaction_hash, s.token_address,
      s.quote_delta_raw, s.token_delta_raw, s.side, tx.transaction_gas_wei_raw
    FROM detailed_swap_transactions tx
    CROSS JOIN swaps s INDEXED BY swaps_block_tx_idx
    WHERE s.block_number = tx.block_number AND s.transaction_hash = tx.transaction_hash
    ORDER BY s.block_number, s.transaction_index, s.log_index
  `).all() as unknown as SwapRow[];
  const rows: SearcherDetailedSwap[] = [];
  for (const row of found) rows.push({
      blockNumber: Number(row.block_number),
      transactionIndex: Number(row.transaction_index),
      transactionHash: row.transaction_hash as Hex,
      transactionGasWeiRaw: row.transaction_gas_wei_raw,
      tokenAddress: getAddress(row.token_address),
      quoteDeltaRaw: row.quote_delta_raw,
      tokenDeltaRaw: row.token_delta_raw,
      side: row.side,
    });
  return rows;
}

function readTransactionCache(directory: string, address: Address): readonly ExplorerTransaction[] {
  const path = resolve(directory, `${address.toLowerCase()}.json`);
  if (!existsSync(path)) throw new Error(`Missing transaction cache: ${path}`);
  const cache = JSON.parse(readFileSync(path, "utf8")) as TransactionCache;
  if (cache.address.toLowerCase() !== address.toLowerCase()) throw new Error(`Transaction cache address mismatch: ${path}`);
  if (!cache.completed) throw new Error(`Transaction cache is incomplete: ${path}`);
  return cache.transactions;
}

function summarizeTransactionSwaps(swaps: readonly SearcherDetailedSwap[]): { quoteSpent: bigint; quoteReceived: bigint } {
  return {
    quoteSpent: swaps.reduce((sum, row) => sum + positive(BigInt(row.quoteDeltaRaw)), 0n),
    quoteReceived: swaps.reduce((sum, row) => sum + positive(-BigInt(row.quoteDeltaRaw)), 0n),
  };
}

function allocateTransactionGas(swaps: readonly SearcherDetailedSwap[]): {
  readonly byToken: Map<string, bigint>;
  readonly byTokenTransaction: Map<string, Map<string, bigint>>;
} {
  const byToken = new Map<string, bigint>();
  const byTokenTransaction = new Map<string, Map<string, bigint>>();
  const byTransaction = groupBy(swaps, (row) => row.transactionHash.toLowerCase());
  for (const [hash, rows] of byTransaction) {
    const gasValues = new Set(rows.map((row) => row.transactionGasWeiRaw));
    if (gasValues.size !== 1) throw new Error(`Inconsistent gas evidence for swap transaction ${hash}`);
    const gas = BigInt(rows[0]!.transactionGasWeiRaw);
    const tokens = [...new Set(rows.map((row) => row.tokenAddress.toLowerCase()))].sort();
    const base = gas / BigInt(tokens.length);
    let remainder = gas % BigInt(tokens.length);
    for (const token of tokens) {
      const allocation = base + (remainder > 0n ? 1n : 0n);
      if (remainder > 0n) remainder -= 1n;
      byToken.set(token, (byToken.get(token) ?? 0n) + allocation);
      const transactions = byTokenTransaction.get(token) ?? new Map<string, bigint>();
      transactions.set(hash, allocation);
      byTokenTransaction.set(token, transactions);
    }
  }
  return { byToken, byTokenTransaction };
}

function buildClosedEpisodes(input: {
  readonly actor: string;
  readonly tokenSwaps: readonly SearcherDetailedSwap[];
  readonly transfers: readonly SearcherTokenTransfer[];
  readonly gasByTransaction: ReadonlyMap<string, bigint>;
}): SearcherTransferClosedEpisode[] {
  interface TransactionEvent {
    blockNumber: number;
    transactionIndex: number;
    hash: string;
    swaps: SearcherDetailedSwap[];
    transfers: SearcherTokenTransfer[];
  }
  interface MutableEpisode {
    openedBlock: number;
    openedTransactionIndex: number;
    openedTransactionHash: Hex;
    quoteSpent: bigint;
    selfProceeds: bigint;
    gas: bigint;
  }
  const events = new Map<string, TransactionEvent>();
  for (const swap of input.tokenSwaps) {
    const hash = swap.transactionHash.toLowerCase();
    const event = events.get(hash) ?? {
      blockNumber: swap.blockNumber,
      transactionIndex: swap.transactionIndex,
      hash,
      swaps: [],
      transfers: [],
    };
    event.swaps.push(swap);
    events.set(hash, event);
  }
  for (const transfer of input.transfers) {
    const hash = transfer.transactionHash.toLowerCase();
    const event = events.get(hash) ?? {
      blockNumber: transfer.blockNumber,
      transactionIndex: transfer.transactionIndex,
      hash,
      swaps: [],
      transfers: [],
    };
    event.transfers.push(transfer);
    events.set(hash, event);
  }
  const ordered = [...events.values()].sort((left, right) =>
    left.blockNumber - right.blockNumber || left.transactionIndex - right.transactionIndex || left.hash.localeCompare(right.hash));
  const inventory: MutableInventory = { self: 0n, external: 0n, unmatched: 0n };
  const episodes: SearcherTransferClosedEpisode[] = [];
  let active: MutableEpisode | null = null;
  for (const event of ordered) {
    const summary = summarizeTransactionSwaps(event.swaps);
    const gas = input.gasByTransaction.get(event.hash) ?? 0n;
    if (active === null && summary.quoteSpent > 0n) {
      active = {
        openedBlock: event.blockNumber,
        openedTransactionIndex: event.transactionIndex,
        openedTransactionHash: event.hash as Hex,
        quoteSpent: 0n,
        selfProceeds: 0n,
        gas: 0n,
      };
    }
    let selfInbound = 0n;
    let selfConsumed = 0n;
    let sellTotal = 0n;
    let sellSelf = 0n;
    for (const transfer of event.transfers.sort((left, right) => left.sequence - right.sequence)) {
      const value = BigInt(transfer.valueRaw);
      const inbound = transfer.to.toLowerCase() === input.actor;
      const outbound = transfer.from.toLowerCase() === input.actor;
      if (inbound) {
        if (summary.quoteSpent > 0n) {
          inventory.self += value;
          selfInbound += value;
          if (active === null) active = {
            openedBlock: event.blockNumber,
            openedTransactionIndex: event.transactionIndex,
            openedTransactionHash: event.hash as Hex,
            quoteSpent: 0n,
            selfProceeds: 0n,
            gas: 0n,
          };
        } else {
          inventory.external += value;
        }
      }
      if (outbound) {
        if (summary.quoteReceived > 0n) {
          const consumed = consumeForSell(inventory, value);
          selfConsumed += consumed.self;
          sellTotal += value;
          sellSelf += consumed.self;
        } else {
          const before = inventory.self;
          consumeForNonSwapOutflow(inventory, value);
          selfConsumed += before - inventory.self;
        }
      }
    }
    const selfProceeds = sellTotal === 0n ? 0n : summary.quoteReceived * sellSelf / sellTotal;
    if (active !== null) {
      active.quoteSpent += summary.quoteSpent;
      active.selfProceeds += selfProceeds;
      active.gas += gas;
      const closes = inventory.self === 0n && (selfConsumed > 0n || (summary.quoteSpent > 0n && selfInbound === 0n));
      if (closes) {
        episodes.push(finalizeEpisode(active, event.blockNumber));
        active = null;
      }
    } else if (gas > 0n && (summary.quoteSpent > 0n || summary.quoteReceived > 0n)) {
      episodes.push(finalizeEpisode({
        openedBlock: event.blockNumber,
        openedTransactionIndex: event.transactionIndex,
        openedTransactionHash: event.hash as Hex,
        quoteSpent: summary.quoteSpent,
        selfProceeds,
        gas,
      }, event.blockNumber));
    }
  }
  return episodes;
}

function finalizeEpisode(episode: {
  readonly openedBlock: number;
  readonly openedTransactionIndex: number;
  readonly openedTransactionHash: Hex;
  readonly quoteSpent: bigint;
  readonly selfProceeds: bigint;
  readonly gas: bigint;
}, closedBlock: number): SearcherTransferClosedEpisode {
  return {
    openedBlock: episode.openedBlock,
    openedTransactionIndex: episode.openedTransactionIndex,
    openedTransactionHash: episode.openedTransactionHash,
    closedBlock,
    quoteSpentRaw: episode.quoteSpent.toString(),
    selfFinancedQuoteReceivedRaw: episode.selfProceeds.toString(),
    allocatedSwapGasWeiRaw: episode.gas.toString(),
    netPnlRaw: (episode.selfProceeds - episode.quoteSpent - episode.gas).toString(),
  };
}

function consumeForSell(inventory: MutableInventory, amount: bigint): { self: bigint; external: bigint; unmatched: bigint } {
  const external = minimum(inventory.external, amount);
  inventory.external -= external;
  const afterExternal = amount - external;
  const self = minimum(inventory.self, afterExternal);
  inventory.self -= self;
  const unmatched = afterExternal - self;
  inventory.unmatched += unmatched;
  return { self, external, unmatched };
}

function consumeForNonSwapOutflow(inventory: MutableInventory, amount: bigint): void {
  const self = minimum(inventory.self, amount);
  inventory.self -= self;
  const afterSelf = amount - self;
  const external = minimum(inventory.external, afterSelf);
  inventory.external -= external;
  inventory.unmatched += afterSelf - external;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const value = key(row);
    const group = grouped.get(value) ?? [];
    group.push(row);
    grouped.set(value, group);
  }
  return grouped;
}

function sumField<T extends object, K extends keyof T>(rows: readonly T[], key: K): bigint {
  return rows.reduce((sum, row) => sum + BigInt(String(row[key])), 0n);
}

function ratioBps(numerator: bigint, denominator: bigint): number | null {
  if (denominator === 0n) return null;
  return Number(numerator * 10_000n / denominator);
}

function minimumBlock(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.min(...values);
}

function maximumBlock(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.max(...values);
}

function positive(value: bigint): bigint { return value > 0n ? value : 0n; }
function minimum(left: bigint, right: bigint): bigint { return left < right ? left : right; }
function compareBigint(left: bigint, right: bigint): number { return left < right ? -1 : left > right ? 1 : 0; }

async function main(): Promise<void> {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const pnlPath = process.argv[3] ?? "data/research/searcher-pnl.json";
  const transactionCacheDirectory = process.argv[4] ?? "data/research/searcher-pnl-cache";
  const transferCachePath = process.argv[5] ?? "data/research/searcher-transfer-cache.sqlite";
  const outputPath = process.argv[6] ?? "data/research/searcher-transfer-reconciliation.json";
  const pnl = JSON.parse(readFileSync(resolve(pnlPath), "utf8")) as SearcherPnlReport;
  const report = await reconcileSearcherTransfers({
    databasePath,
    pnl,
    pnlPath,
    transactionCacheDirectory,
    transferCachePath,
    entityLimit: Number(process.env.SEARCHER_TRANSFER_ENTITY_LIMIT ?? String(pnl.profiles.length)),
    pageSize: Number(process.env.SEARCHER_TRANSFER_PAGE_SIZE ?? "1000"),
    requestDelayMs: Number(process.env.SEARCHER_TRANSFER_REQUEST_DELAY_MS ?? "300"),
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    profiles: report.profiles.map((row) => ({
      address: row.address,
      fetchedTransferCount: row.fetchedTransferCount,
      reconciledReturnBps: row.reconciledReturnBps,
      excludedExternalQuoteReceivedRaw: row.excludedExternalQuoteReceivedRaw,
      unresolvedQuoteReceivedRaw: row.unresolvedQuoteReceivedRaw,
      tokensWithUnmatchedOutbound: row.tokensWithUnmatchedOutbound,
    })),
  }, null, 2));
}

if (process.argv[1]?.endsWith("/reconcile-searcher-transfers.js")) await main();
