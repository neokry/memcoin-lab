import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { aggregateSearcherPnl, type ExplorerTransaction, type OriginSwap } from "../src/research/analyze-searcher-pnl.js";
import type { SearcherEntityProfile } from "../src/research/profile-searcher-entities.js";

test("values open inventory at zero, excludes external proceeds, and deducts swap gas once", () => {
  const transactions = [transaction(1), transaction(2), transaction(3)];
  const swaps = new Map<string, readonly OriginSwap[]>([
    [transactions[0]!.hash.toLowerCase(), [swap(10, 100, "buy")]],
    [transactions[1]!.hash.toLowerCase(), [swap(-15, -100, "sell")]],
    [transactions[2]!.hash.toLowerCase(), [swap(-20, -200, "sell", 3)]],
  ]);
  const result = aggregateSearcherPnl({ entity: entity(), transactions, swapsByTransaction: swaps });
  assert.equal(result.indexedSwapTransactions, 3);
  assert.equal(result.swapTransactionGasWei, "6");
  assert.equal(result.observedCashPnlAfterSwapGasRaw, "19");
  assert.equal(result.conservativeSelfFinancedPnlRaw, "-1");
  assert.equal(result.tokenClassifications.closed_winner, 1);
  assert.equal(result.tokenClassifications.external_inventory, 1);
});

function transaction(value: number): ExplorerTransaction {
  return {
    hash: hash(value), blockNumber: value, from: entity().address,
    to: null, gasUsed: "2", gasPrice: "1", successful: true,
  };
}

function swap(quote: number, token: number, side: OriginSwap["side"], tokenAddress = 2): OriginSwap {
  return {
    tokenAddress: `0x${tokenAddress.toString(16).padStart(40, "0")}`,
    poolAddress: `0x${(tokenAddress + 10).toString(16).padStart(40, "0")}`,
    quoteDeltaRaw: String(quote), tokenDeltaRaw: String(token), side,
  };
}

function entity(): SearcherEntityProfile {
  return {
    address: "0x0000000000000000000000000000000000000001",
    recurrence: {
      address: "0x0000000000000000000000000000000000000001",
      distinctPools: 10, distinctTransactions: 10, firstBlock: 1, lastBlock: 10,
      minimumEntryDelayBlocks: 0, medianEntryDelayBlocks: 1, v2Pools: 0, v3Pools: 10,
    },
    classification: "recurrent_direct_eoa_candidate",
    codeAtFirstActivity: "0x",
    sampledTransactionCount: 10,
    resolvedTransactionCount: 10,
    sameOriginCount: 10,
    sameOriginShareBps: 10_000,
    origins: [], targets: [], selectors: [], eventSenders: [],
  };
}

function hash(value: number): Hex { return `0x${value.toString(16).padStart(64, "0")}` as Hex; }
