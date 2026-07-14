import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import {
  buildChronologicalSplits,
  selectLeader,
  summarizeLifecycleLabels,
} from "../src/research/evaluation.js";
import type { NormalizedAmmPoint, PoolLifecycleLabel, ReturnHorizonLabel } from "../src/research/types.js";

const POOL_A = "0x000000000000000000000000000000000000000a";
const POOL_B = "0x000000000000000000000000000000000000000b";

test("chronological splits have deterministic, non-overlapping leakage boundaries", () => {
  const splits = buildChronologicalSplits({
    start: 0,
    end: 1_000,
    trainDurationMs: 400,
    testDurationMs: 200,
    gapMs: 50,
    stepMs: 200,
  });

  assert.deepEqual(splits, [
    { trainStart: 0, trainEnd: 400, testStart: 450, testEnd: 650 },
    { trainStart: 200, trainEnd: 600, testStart: 650, testEnd: 850 },
  ]);
  for (const split of splits) assert.ok(split.trainEnd <= split.testStart);
});

test("lifecycle summaries exclude incomplete horizons from outcome aggregates", () => {
  const labels = [
    lifecycle(false, horizon(true, 1), horizon(true, 3), horizon(false, 100)),
    lifecycle(true, horizon(true, -0.5), horizon(false, 200), horizon(false, 300)),
  ];
  const summary = summarizeLifecycleLabels(labels);

  assert.equal(summary.poolCount, 2);
  assert.equal(summary.deadAtEndCount, 1);
  assert.equal(summary.horizons.m5.completeCount, 2);
  assert.equal(summary.horizons.m5.meanFinalReturn, 0.25);
  assert.equal(summary.horizons.h1.completeCount, 1);
  assert.equal(summary.horizons.h1.meanFinalReturn, 3);
  assert.equal(summary.horizons.h6.completeCount, 0);
  assert.equal(summary.horizons.h6.meanFinalReturn, null);
});

test("leader selection never reads the decision point or future observations", () => {
  const points = [
    point(POOL_A, 900, "100"),
    point(POOL_B, 999, "90"),
    point(POOL_B, 1_000, "10000"),
    point(POOL_B, 1_001, "10000"),
  ];

  const selection = selectLeader(points, 1_000, { lookbackMs: 200 });
  assert.equal(selection.leader?.poolAddress, POOL_A);
  assert.equal(selection.candidates.length, 2);
});

test("leader transitions follow newly observed quote flow with deterministic ties", () => {
  const points = [
    point(POOL_A, 100, "100"),
    point(POOL_B, 100, "100"),
    point(POOL_B, 150, "25"),
  ];

  assert.equal(selectLeader(points, 140, { lookbackMs: 100 }).leader?.poolAddress, POOL_A);
  assert.equal(selectLeader(points, 160, { lookbackMs: 100 }).leader?.poolAddress, POOL_B);
  assert.equal(selectLeader(points, 151, { lookbackMs: 100, metric: "activity" }).leader?.poolAddress, POOL_B);
});

function point(poolAddress: Address, observedAt: number, quoteDelta: string | null): NormalizedAmmPoint {
  return {
    poolAddress,
    tokenAddress: "0x0000000000000000000000000000000000000011",
    quoteAddress: "0x0000000000000000000000000000000000000012",
    ammVersion: "v2",
    observedAt,
    blockNumber: observedAt,
    transactionIndex: 0,
    logIndex: 0,
    eventName: "swap",
    tokenIs0: true,
    priceQuoteRaw: 1,
    reserveTokenRaw: null,
    reserveQuoteRaw: null,
    activeLiquidityRaw: null,
    sqrtPriceX96: null,
    swapTokenDeltaRaw: null,
    swapQuoteDeltaRaw: quoteDelta,
  };
}

function lifecycle(
  deadAtEnd: boolean,
  m5: ReturnHorizonLabel,
  h1: ReturnHorizonLabel,
  h6: ReturnHorizonLabel,
): PoolLifecycleLabel {
  return {
    poolAddress: POOL_A,
    entryAt: 0,
    entryBlock: 0,
    entryPriceQuoteRaw: 1,
    observationCount: 1,
    horizons: { m5, h1, h6 },
    deadAtEnd,
  };
}

function horizon(complete: boolean, finalReturn: number): ReturnHorizonLabel {
  return {
    horizonMs: 1,
    complete,
    finalReturn,
    maxReturn: finalReturn,
    minReturn: finalReturn,
    maxDrawdown: finalReturn < 0 ? -finalReturn : 0,
    hit2xBeforeMinus50: finalReturn >= 1,
  };
}
