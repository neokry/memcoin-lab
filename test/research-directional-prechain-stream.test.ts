import assert from "node:assert/strict";
import test from "node:test";
import { ReconciledHistoricalObserver, type HistoricalStreamSlice } from "../src/research/directional-prechain-stream.js";

const parameters = { shortBlocks: 10, baselineBlocks: 20, maximumLaunchAgeBlocks: 100, topMembersPerEpoch: 10, cadenceBlocks: 5, confirmationBlocks: 2 };

test("two-source observer suppresses mismatched event sets and survives restart", () => {
  const slice = syntheticSlice();
  let observer = new ReconciledHistoricalObserver();
  observer.ingest("primary", slice.events[0]!);
  observer.setHead("primary", 42, "same");
  observer.setHead("secondary", 42, "same");
  assert.equal(observer.finalize(slice, parameters), null);
  assert.deepEqual(observer.auditReasons(), ["canonical_log_set_disagreement"]);

  observer = new ReconciledHistoricalObserver(observer.checkpoint());
  observer.ingest("secondary", slice.events[0]!);
  assert.deepEqual(observer.finalize(slice, parameters), slice.expectedEpoch);
  assert.equal(observer.finalize(slice, parameters), null);
  assert.equal(observer.auditReasons().at(-1), "epoch_already_emitted");
});

test("two-source observer suppresses stale and disagreeing heads", () => {
  const slice = syntheticSlice();
  const observer = new ReconciledHistoricalObserver();
  observer.ingest("primary", slice.events[0]!);
  observer.ingest("secondary", slice.events[0]!);
  observer.setHead("primary", 42, "a");
  observer.setHead("secondary", 41, "b");
  assert.equal(observer.finalize(slice, parameters), null);
  observer.setHead("secondary", 42, "b");
  assert.equal(observer.finalize(slice, parameters), null);
  assert.deepEqual(observer.auditReasons(), ["rpc_head_stale", "rpc_block_hash_disagreement"]);
});

function syntheticSlice(): HistoricalStreamSlice {
  const row = { pool_address: address(1), token_address: address(2), amm_version: "v3", pool_created_block: 1, first_swap_block: 5, block_number: 39, transaction_index: 0, log_index: 0, side: "buy", quote_delta_raw: "100", event_recipient: address(3) };
  return {
    decisionBlock: 40,
    events: [{ id: "tx:0", blockHash: "block-39", row }],
    previous: { leaderTokenAddress: null, decisionBlock: null, persistence: 0 },
    expectedEpoch: {
      decisionBlock: 40, activeTokens: 1, shortSwaps: 1, shortBuyQuoteRaw: "100", shortSellQuoteRaw: "0", marketBuyShareBps: 10_000,
      leaderTokenAddress: address(2), leaderPoolAddress: address(1), leaderMarketBuyShareBps: 10_000, leaderToSecondBuyFlowBps: null, leaderPersistenceEpochs: 1,
      members: [{ rank: 1, poolAddress: address(1), tokenAddress: address(2), ammVersion: "v3", createdBlock: 1, firstSwapBlock: 5, launchAgeBlocks: 35, recencyBlocks: 1, shortSwaps: 1, shortBuys: 1, shortSells: 0, shortRecipients: 1, shortBuyQuoteRaw: "100", shortSellQuoteRaw: "0", shortNetQuoteRaw: "100", shortBuyShareBps: 10_000, shortMarketBuyShareBps: 10_000, baselineSwaps: 0, baselineBuys: 0, baselineSells: 0, baselineRecipients: 0, baselineBuyQuoteRaw: "0", baselineSellQuoteRaw: "0", buyRateAccelerationBps: null, routeCount: 1 }],
    },
  };
}

function address(seed: number): string { return `0x${seed.toString(16).padStart(40, "0")}`; }
