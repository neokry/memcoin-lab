import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import {
  ANSWER_UPDATED_TOPIC,
  CHAINLINK_ETH_USD_AGGREGATOR,
  CHAINLINK_ETH_USD_PROXY,
} from "../src/pricing/chainlink.js";
import { ChainlinkRoundIndexer, type PricingLogRpc } from "../src/pricing/indexer.js";
import { ChainlinkPriceStore } from "../src/pricing/store.js";
import type { RpcLog } from "../src/sources/rpc.js";

function word(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}

function log(blockNumber: number, roundId: bigint): RpcLog {
  return {
    address: CHAINLINK_ETH_USD_AGGREGATOR,
    blockNumber: `0x${blockNumber.toString(16)}` as Hex,
    transactionHash: `0x${roundId.toString(16).padStart(64, "0")}` as Hex,
    logIndex: "0x0",
    data: word(BigInt(1_000 + blockNumber)),
    topics: [ANSWER_UPDATED_TOPIC, word(2_000n * 100_000_000n), word(roundId)],
    removed: false,
  };
}

test("collects bounded chunks and resumes from persisted progress", async () => {
  const ranges: Array<[number, number]> = [];
  const rpc: PricingLogRpc = {
    async getBlockNumber() { return 130; },
    async getLogs(filter) {
      assert.equal(filter.address, CHAINLINK_ETH_USD_AGGREGATOR);
      ranges.push([filter.fromBlock, filter.toBlock]);
      return [log(filter.fromBlock, BigInt(filter.fromBlock))];
    },
  };
  const store = new ChainlinkPriceStore(":memory:");
  try {
    const first = new ChainlinkRoundIndexer(store, rpc, {
      startBlock: 100,
      chunkSize: 10,
      confirmationBlocks: 0,
      retryBaseDelayMs: 0,
    });
    const partial = await first.scan({ maximumChunks: 2 });
    assert.equal(partial.complete, false);
    assert.equal(partial.nextBlock, 120);
    assert.deepEqual(ranges, [[100, 109], [110, 119]]);

    const resumed = new ChainlinkRoundIndexer(store, rpc, {
      startBlock: 100,
      chunkSize: 10,
      confirmationBlocks: 0,
      retryBaseDelayMs: 0,
    });
    const complete = await resumed.scan();
    assert.equal(complete.fromBlock, 120);
    assert.equal(complete.nextBlock, 131);
    assert.equal(complete.complete, true);
    assert.deepEqual(ranges, [[100, 109], [110, 119], [120, 129], [130, 130]]);
    assert.equal(store.countRounds(CHAINLINK_ETH_USD_PROXY), 4);
  } finally {
    store.close();
  }
});

test("does not advance progress when an RPC chunk fails", async () => {
  let attempts = 0;
  const rpc: PricingLogRpc = {
    async getBlockNumber() { return 109; },
    async getLogs() {
      attempts += 1;
      throw new Error("provider unavailable");
    },
  };
  const store = new ChainlinkPriceStore(":memory:");
  try {
    const indexer = new ChainlinkRoundIndexer(store, rpc, {
      startBlock: 100,
      chunkSize: 10,
      confirmationBlocks: 0,
      retryAttempts: 2,
      retryBaseDelayMs: 0,
      sleep: async () => undefined,
    });
    await assert.rejects(indexer.scan(), /provider unavailable/u);
    assert.equal(attempts, 2);
    assert.equal(store.getNextBlock(CHAINLINK_ETH_USD_PROXY, 100), 100);
    assert.equal(store.countRounds(CHAINLINK_ETH_USD_PROXY), 0);
  } finally {
    store.close();
  }
});
