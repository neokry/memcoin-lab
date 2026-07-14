import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { QUOTE_TOKENS } from "../src/constants.js";
import { generateBlockExitCases } from "../src/oracle/generate-block-exits.js";
import type { OracleCase, OracleCaseResult } from "../src/oracle/types.js";

const entry: OracleCase = {
  caseId: "entry-a",
  ammVersion: "v2",
  blockNumber: 100,
  poolAddress: "0x0000000000000000000000000000000000000001" as Address,
  tokenAddress: "0x0000000000000000000000000000000000000002" as Address,
  quoteAddress: QUOTE_TOKENS.weth,
  amountInRaw: "1000",
};

const result: OracleCaseResult = {
  input: entry,
  status: "complete",
  actorAddress: "0x000000000000000000000000000000000000a11c",
  amountInRaw: "1000",
  quoteSpentRaw: "1000",
  entryFillBps: 10_000,
  expectedBuyAmountRaw: "100",
  tokenReceivedRaw: "100",
  buyOutputVsExpectedBps: 10_000,
  expectedSellAmountRaw: "900",
  sellProceedsRaw: "900",
  sellOutputVsExpectedBps: 10_000,
  quoteRecoveredRaw: "900",
  roundTripReturnBps: 9_000,
  roundTripLossBps: 1_000,
  transactions: [],
  error: null,
};

test("generates exact block-delay exits with timestamps from those blocks", async () => {
  const requested: number[][] = [];
  const generated = await generateBlockExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, result]]),
    horizons: [{ key: "b50", delayBlocks: 50 }, { key: "b150", delayBlocks: 150 }],
    timestampSource: {
      async getBlockTimestamps(blockNumbers) {
        requested.push([...blockNumbers]);
        return blockNumbers.map((block) => block * 1_000);
      },
    },
  });
  assert.deepEqual(requested, [[150, 250]]);
  assert.equal(generated.skippedEntries, 0);
  assert.deepEqual(generated.cases.map((candidate) => [candidate.horizonKey, candidate.exitBlockNumber, candidate.exitAt]), [
    ["b50", 150, 150_000],
    ["b150", 250, 250_000],
  ]);
  assert.ok(generated.cases.every((candidate) => candidate.tokenAmountRaw === "100"));
});

test("skips incomplete entries and validates the horizon grid", async () => {
  const skipped = await generateBlockExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, { ...result, status: "setup_failed", tokenReceivedRaw: null }]]),
    horizons: [{ key: "b50", delayBlocks: 50 }],
    timestampSource: { async getBlockTimestamps() { return []; } },
  });
  assert.equal(skipped.skippedEntries, 1);
  assert.equal(skipped.cases.length, 0);
  await assert.rejects(generateBlockExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, result]]),
    horizons: [{ key: "b50", delayBlocks: 50 }, { key: "b40", delayBlocks: 40 }],
    timestampSource: { async getBlockTimestamps() { return []; } },
  }), /increasing positive delays/);
});
