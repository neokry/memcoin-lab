import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hex } from "viem";
import type { SearcherPnlProfile } from "../src/research/analyze-searcher-pnl.js";
import {
  reconcileSearcherProfile,
  type SearcherDetailedSwap,
} from "../src/research/reconcile-searcher-transfers.js";
import {
  fetchSearcherTokenTransfers,
  loadSearcherTokenTransfers,
  type SearcherTokenTransfer,
} from "../src/research/searcher-transfers.js";

const ACTOR = address(1);
const TOKEN = address(2);
const POOL = address(3);

test("attributes external inventory first on sells and uses wallet receipts for taxed tokens", () => {
  const swaps: SearcherDetailedSwap[] = [
    swap({ block: 10, hash: 10, quote: 100, token: 1_000, side: "buy" }),
    swap({ block: 12, hash: 12, quote: -150, token: -1_000, side: "sell" }),
  ];
  const transfers: SearcherTokenTransfer[] = [
    transfer({ sequence: 1, block: 10, hash: 10, from: POOL, to: ACTOR, value: 900 }),
    transfer({ sequence: 2, block: 11, hash: 11, from: address(4), to: ACTOR, value: 200 }),
    transfer({ sequence: 3, block: 12, hash: 12, from: ACTOR, to: POOL, value: 1_000 }),
  ];
  const result = reconcileSearcherProfile({ profile: profile(), swaps, transfers });
  const token = result.tokens[0]!;
  assert.equal(token.buyReceiptBps, 9_000);
  assert.equal(token.sellDeliveryBps, 10_000);
  assert.equal(token.selfFinancedQuoteReceivedRaw, "120");
  assert.equal(token.excludedExternalQuoteReceivedRaw, "30");
  assert.equal(token.unresolvedQuoteReceivedRaw, "0");
  assert.equal(token.endingSelfFinancedInventoryRaw, "100");
  assert.equal(result.reconciledSelfFinancedPnlRaw, "10");
  assert.equal(result.reconciledReturnBps, 909);
  assert.equal(token.closedEpisodes.length, 0);
});

test("closes a causal reputation episode when self-financed inventory returns to zero", () => {
  const swaps: SearcherDetailedSwap[] = [
    swap({ block: 10, hash: 10, quote: 100, token: 1_000, side: "buy" }),
    swap({ block: 12, hash: 12, quote: -150, token: -1_000, side: "sell" }),
  ];
  const transfers: SearcherTokenTransfer[] = [
    transfer({ sequence: 1, block: 10, hash: 10, from: POOL, to: ACTOR, value: 1_000 }),
    transfer({ sequence: 2, block: 12, hash: 12, from: ACTOR, to: POOL, value: 1_000 }),
  ];
  const result = reconcileSearcherProfile({ profile: profile(), swaps, transfers });
  assert.deepEqual(result.tokens[0]!.closedEpisodes, [{
    openedBlock: 10,
    openedTransactionIndex: 1,
    openedTransactionHash: hash(10),
    closedBlock: 12,
    quoteSpentRaw: "100",
    selfFinancedQuoteReceivedRaw: "150",
    allocatedSwapGasWeiRaw: "10",
    netPnlRaw: "40",
  }]);
});

test("excludes sell proceeds when no wallet transfer evidence exists", () => {
  const swaps: SearcherDetailedSwap[] = [
    swap({ block: 10, hash: 10, quote: 100, token: 1_000, side: "buy" }),
    swap({ block: 12, hash: 12, quote: -150, token: -1_000, side: "sell" }),
  ];
  const result = reconcileSearcherProfile({ profile: profile(), swaps, transfers: [] });
  assert.equal(result.tokensWithNoTransferEvidence, 1);
  assert.equal(result.unresolvedQuoteReceivedRaw, "150");
  assert.equal(result.selfFinancedQuoteReceivedRaw, "0");
  assert.equal(result.reconciledSelfFinancedPnlRaw, "-110");
});

test("caches paginated transfers without collapsing identical event rows", async () => {
  const database = new DatabaseSync(":memory:");
  const calls: number[] = [];
  const row = {
    blockNumber: "10",
    transactionIndex: "1",
    hash: hash(10),
    contractAddress: TOKEN,
    from: POOL,
    to: ACTOR,
    value: "5",
  };
  const state = await fetchSearcherTokenTransfers({
    database,
    address: ACTOR,
    pageSize: 2,
    requestDelayMs: 0,
    fetchPage: async ({ page }) => {
      calls.push(page);
      return page === 1 ? [row, row] : [{ ...row, blockNumber: "11", hash: hash(11) }];
    },
  });
  const transfers = loadSearcherTokenTransfers(database, ACTOR);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(state.completed, true);
  assert.equal(state.transferCount, 3);
  assert.equal(transfers.length, 3);
  assert.equal(transfers.filter((event) => event.transactionHash === hash(10)).length, 2);
  database.close();
});

function profile(): SearcherPnlProfile {
  return {
    address: ACTOR,
    recurrencePools: 1,
    explorerTransactions: 2,
    outgoingSuccessfulTransactions: 2,
    indexedSwapTransactions: 2,
    indexedSwaps: 2,
    quoteSpentRaw: "100",
    quoteReceivedRaw: "150",
    swapTransactionGasWei: "10",
    observedCashPnlAfterSwapGasRaw: "40",
    conservativeSelfFinancedPnlRaw: "40",
    conservativeCapitalRaw: "110",
    conservativeReturnBps: 3_636,
    tokenClassifications: {
      closed_winner: 1, closed_loser: 0, open_inventory: 0, external_inventory: 0,
      buy_only: 0, sell_only: 0, ambiguous: 0,
    },
    closedWinnerGrossPnlRaw: "50",
    closedLoserGrossPnlRaw: "0",
    tokens: [],
  };
}

function swap(input: {
  block: number;
  hash: number;
  quote: number;
  token: number;
  side: SearcherDetailedSwap["side"];
}): SearcherDetailedSwap {
  return {
    blockNumber: input.block,
    transactionIndex: 1,
    transactionHash: hash(input.hash),
    transactionGasWeiRaw: "5",
    tokenAddress: TOKEN,
    quoteDeltaRaw: String(input.quote),
    tokenDeltaRaw: String(input.token),
    side: input.side,
  };
}

function transfer(input: {
  sequence: number;
  block: number;
  hash: number;
  from: Address;
  to: Address;
  value: number;
}): SearcherTokenTransfer {
  return {
    sequence: input.sequence,
    blockNumber: input.block,
    transactionIndex: 1,
    transactionHash: hash(input.hash),
    tokenAddress: TOKEN,
    from: input.from,
    to: input.to,
    valueRaw: String(input.value),
  };
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): Hex {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
