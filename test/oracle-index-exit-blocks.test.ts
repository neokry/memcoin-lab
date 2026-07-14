import assert from "node:assert/strict";
import test from "node:test";
import { firstBlockAtOrAfter } from "../src/oracle/index-exit-blocks.js";

test("finds and verifies the exact first block at or after a target timestamp", async () => {
  const timestamps = [0, 10, 20, 20, 30, 40, 50, 60, 70, 80, 90];
  const requested: number[] = [];
  const found = await firstBlockAtOrAfter({
    targetTimestampMs: 25,
    lower: { blockNumber: 2, timestampMs: 20 },
    upper: { blockNumber: 10, timestampMs: 90 },
    source: {
      async getBlockTimestamp(blockNumber) {
        requested.push(blockNumber);
        return timestamps[blockNumber]!;
      },
    },
  });
  assert.deepEqual(found, { blockNumber: 4, timestampMs: 30 });
  assert.ok(requested.includes(3), "the previous block must be verified");
});

test("rejects invalid brackets and invalid RPC timestamps", async () => {
  await assert.rejects(firstBlockAtOrAfter({
    targetTimestampMs: 20,
    lower: { blockNumber: 1, timestampMs: 20 },
    upper: { blockNumber: 2, timestampMs: 30 },
    source: { getBlockTimestamp: async () => 30 },
  }), /bracket/u);
  await assert.rejects(firstBlockAtOrAfter({
    targetTimestampMs: 25,
    lower: { blockNumber: 1, timestampMs: 20 },
    upper: { blockNumber: 4, timestampMs: 30 },
    source: { getBlockTimestamp: async () => -1 },
  }), /Invalid timestamp/u);
});
