import assert from "node:assert/strict";
import test from "node:test";
import { conservativeTimestamp } from "../src/research/block-times.js";

test("uses the next sampled timestamp as a conservative no-lookahead bound", () => {
  const samples = [
    { blockNumber: 100, timestampMs: 1_000 },
    { blockNumber: 125, timestampMs: 1_020 },
    { blockNumber: 150, timestampMs: 1_040 },
  ];
  assert.equal(conservativeTimestamp(samples, 100), 1_000);
  assert.equal(conservativeTimestamp(samples, 101), 1_020);
  assert.equal(conservativeTimestamp(samples, 149), 1_040);
  assert.throws(() => conservativeTimestamp(samples, 151), /beyond/u);
});
