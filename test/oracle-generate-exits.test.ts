import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { QUOTE_TOKENS } from "../src/constants.js";
import { generateExitCases } from "../src/oracle/generate-exits.js";
import type { OracleCase, OracleCaseResult } from "../src/oracle/types.js";

const entry: OracleCase = {
  caseId: "entry-a",
  ammVersion: "v2",
  blockNumber: 100,
  poolAddress: "0x0000000000000000000000000000000000000001" as Address,
  tokenAddress: "0x0000000000000000000000000000000000000002" as Address,
  quoteAddress: QUOTE_TOKENS.weth,
  amountInRaw: "1000",
  selection: { entryAt: 1_000_000 },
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

test("generates conservative first-block-at-or-after exit cases", () => {
  const horizons = [{ key: "m5", delayMs: 300_000 }, { key: "h1", delayMs: 3_600_000 }];
  const generated = generateExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, result]]),
    horizons,
    maximumTimestampDelayMs: 10_000,
    blockLookup: {
      atOrAfter(timestampMs) {
        return { blockNumber: timestampMs, timestampMs: timestampMs + 2_000 };
      },
    },
  });
  assert.equal(generated.skippedEntries, 0);
  assert.equal(generated.missingExitBlocks, 0);
  assert.deepEqual(generated.cases.map((candidate) => [candidate.horizonKey, candidate.exitAt]), [
    ["m5", 1_302_000],
    ["h1", 4_602_000],
  ]);
  assert.ok(generated.cases.every((candidate) => candidate.tokenAmountRaw === "100"));
});

test("skips entries without token output and rejects delayed block samples", () => {
  const noOutput = { ...result, tokenReceivedRaw: "0" };
  const skipped = generateExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, noOutput]]),
    horizons: [{ key: "m5", delayMs: 300_000 }],
    maximumTimestampDelayMs: 1_000,
    blockLookup: { atOrAfter: () => null },
  });
  assert.equal(skipped.skippedEntries, 1);
  assert.equal(skipped.cases.length, 0);

  const delayed = generateExitCases({
    entries: [entry],
    results: new Map([[entry.caseId, result]]),
    horizons: [{ key: "m5", delayMs: 300_000 }],
    maximumTimestampDelayMs: 1_000,
    blockLookup: { atOrAfter: (timestampMs) => ({ blockNumber: 101, timestampMs: timestampMs + 1_001 }) },
  });
  assert.equal(delayed.missingExitBlocks, 1);
  assert.equal(delayed.cases.length, 0);
});
