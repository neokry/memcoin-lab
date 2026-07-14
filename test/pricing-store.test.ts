import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { CHAINLINK_ETH_USD_PROXY, type ChainlinkRound } from "../src/pricing/chainlink.js";
import { ChainlinkPriceStore } from "../src/pricing/store.js";

function round(roundId: bigint, blockNumber: number, updatedAt: number, logIndex = 0): ChainlinkRound {
  return {
    roundId,
    answerE8: (2_000n + roundId) * 100_000_000n,
    updatedAt,
    blockNumber,
    transactionHash: `0x${roundId.toString(16).padStart(64, "0")}` as Hex,
    logIndex,
  };
}

test("performs exact no-lookahead as-of block and timestamp lookups", () => {
  const store = new ChainlinkPriceStore(":memory:");
  try {
    store.commitRange({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      fromBlock: 100,
      toBlock: 199,
      rounds: [round(1n, 110, 1_000), round(2n, 150, 1_100), round(3n, 150, 1_101, 1)],
    });

    const byBlock = store.lookupAsOfBlock({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      blockNumber: 149,
      asOfTimestamp: 1_099,
      maximumAgeSeconds: 100,
    });
    assert.equal(byBlock.status, "valid");
    assert.equal(byBlock.round?.roundId, 1n);

    const sameBlock = store.lookupAsOfBlock({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      blockNumber: 150,
      asOfTimestamp: 1_100,
      maximumAgeSeconds: 100,
    });
    assert.equal(sameBlock.round?.roundId, 2n, "later same-block round has a future timestamp");

    const byTime = store.lookupAsOfTimestamp({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      asOfTimestamp: 1_100,
      maximumAgeSeconds: 100,
    });
    assert.equal(byTime.round?.roundId, 2n);

    const beforeFirst = store.lookupAsOfTimestamp({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      asOfTimestamp: 999,
      maximumAgeSeconds: 100,
    });
    assert.deepEqual(beforeFirst, { status: "missing", round: null, ageSeconds: null });
  } finally {
    store.close();
  }
});

test("distinguishes valid and stale prices at the configured maximum age", () => {
  const store = new ChainlinkPriceStore(":memory:");
  try {
    store.commitRange({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      fromBlock: 100,
      toBlock: 100,
      rounds: [round(1n, 100, 1_000)],
    });
    assert.equal(store.lookupAsOfTimestamp({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      asOfTimestamp: 1_060,
      maximumAgeSeconds: 60,
    }).status, "valid");
    assert.equal(store.lookupAsOfTimestamp({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      asOfTimestamp: 1_061,
      maximumAgeSeconds: 60,
    }).status, "stale");
  } finally {
    store.close();
  }
});

test("commits rounds and cursor atomically and rejects noncontiguous progress", () => {
  const store = new ChainlinkPriceStore(":memory:");
  try {
    store.commitRange({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      fromBlock: 100,
      toBlock: 109,
      rounds: [round(1n, 105, 1_000)],
    });
    assert.equal(store.getNextBlock(CHAINLINK_ETH_USD_PROXY, 100), 110);
    assert.throws(() => store.commitRange({
      feedAddress: CHAINLINK_ETH_USD_PROXY,
      fromBlock: 111,
      toBlock: 120,
      rounds: [],
    }), /Noncontiguous/u);
    assert.equal(store.getNextBlock(CHAINLINK_ETH_USD_PROXY, 100), 110);
    assert.equal(store.countRounds(CHAINLINK_ETH_USD_PROXY), 1);
  } finally {
    store.close();
  }
});
