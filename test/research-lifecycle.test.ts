import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { buildLifecycleLabel } from "../src/research/lifecycle.js";
import type { NormalizedAmmPoint } from "../src/research/types.js";

const POOL = "0x0000000000000000000000000000000000000001" as Address;
const TOKEN = "0x0000000000000000000000000000000000000002" as Address;
const QUOTE = "0x0000000000000000000000000000000000000003" as Address;

function point(
  observedAt: number,
  priceQuoteRaw: number | null,
  overrides: Partial<NormalizedAmmPoint> = {},
): NormalizedAmmPoint {
  return {
    poolAddress: POOL,
    tokenAddress: TOKEN,
    quoteAddress: QUOTE,
    ammVersion: "v2",
    observedAt,
    blockNumber: observedAt,
    transactionIndex: 0,
    logIndex: 0,
    eventName: "sync",
    tokenIs0: true,
    priceQuoteRaw,
    reserveTokenRaw: "100",
    reserveQuoteRaw: "100",
    activeLiquidityRaw: null,
    sqrtPriceX96: null,
    swapTokenDeltaRaw: null,
    swapQuoteDeltaRaw: null,
    ...overrides,
  };
}

test("uses delayed entry and computes complete returns, drawdown, and threshold order", () => {
  const label = buildLifecycleLabel([
    point(120_000, 200),
    point(0, 10),
    point(60_000, 100),
    point(180_000, 40),
    point(240_000, 225),
    point(300_000, 150),
  ], { minimumEntryDelayMs: 60_000, datasetEnd: 6 * 60 * 60_000 + 60_000 });

  assert.ok(label);
  assert.equal(label.entryAt, 60_000);
  assert.equal(label.observationCount, 5);
  assert.deepEqual(label.horizons.m5, {
    horizonMs: 300_000,
    complete: true,
    finalReturn: 0.5,
    maxReturn: 1.25,
    minReturn: -0.6,
    maxDrawdown: -0.8,
    hit2xBeforeMinus50: true,
  });
  assert.equal(label.horizons.h1.complete, true);
  assert.equal(label.horizons.h6.complete, true);
});

test("does not turn incomplete horizons into outcomes", () => {
  const label = buildLifecycleLabel(
    [point(0, 10), point(60_000, 20), point(120_000, 5)],
    { minimumEntryDelayMs: 60_000, datasetEnd: 120_000 },
  );

  assert.ok(label);
  for (const horizon of Object.values(label.horizons)) {
    assert.equal(horizon.complete, false);
    assert.equal(horizon.finalReturn, null);
    assert.equal(horizon.maxReturn, null);
    assert.equal(horizon.minReturn, null);
    assert.equal(horizon.maxDrawdown, null);
    assert.equal(horizon.hit2xBeforeMinus50, null);
  }
});

test("marks minus 50 first as false and uses the last in-dataset liquidity state", () => {
  const label = buildLifecycleLabel([
    point(0, 100),
    point(60_000, 100),
    point(120_000, 50),
    point(180_000, 220),
    point(300_000, 120, { reserveQuoteRaw: null }),
    point(400_000, 130, { reserveQuoteRaw: "999" }),
  ], { minimumEntryDelayMs: 60_000, datasetEnd: 360_000 });

  assert.ok(label);
  assert.equal(label.horizons.m5.hit2xBeforeMinus50, false);
  assert.equal(label.deadAtEnd, true);
  assert.equal(label.observationCount, 4);
});

test("uses active liquidity for v3 dead-at-end classification", () => {
  const label = buildLifecycleLabel([
    point(0, 1, { ammVersion: "v3", activeLiquidityRaw: "10" }),
    point(60_000, 1, { ammVersion: "v3", activeLiquidityRaw: "0" }),
  ], { minimumEntryDelayMs: 0, datasetEnd: 60_000 });

  assert.ok(label);
  assert.equal(label.deadAtEnd, true);
});

test("does not mark a v2 pool dead merely because its final event is a swap", () => {
  const label = buildLifecycleLabel([
    point(0, 1),
    point(60_000, null, {
      eventName: "swap",
      reserveTokenRaw: null,
      reserveQuoteRaw: null,
      swapTokenDeltaRaw: "1",
      swapQuoteDeltaRaw: "-1",
    }),
  ], { minimumEntryDelayMs: 0, datasetEnd: 60_000 });

  assert.ok(label);
  assert.equal(label.deadAtEnd, false);
});

test("counts an explicit liquidity collapse as a total-loss outcome", () => {
  const label = buildLifecycleLabel([
    point(0, 100),
    point(60_000, 100),
    point(120_000, null, { reserveTokenRaw: "0", reserveQuoteRaw: "100" }),
  ], { minimumEntryDelayMs: 60_000, datasetEnd: 360_000 });

  assert.ok(label);
  assert.equal(label.horizons.m5.finalReturn, -1);
  assert.equal(label.horizons.m5.minReturn, -1);
  assert.equal(label.horizons.m5.maxDrawdown, -1);
  assert.equal(label.horizons.m5.hit2xBeforeMinus50, false);
  assert.equal(label.deadAtEnd, true);
});

test("returns null without a delayed positive-price entry", () => {
  assert.equal(buildLifecycleLabel(
    [point(0, 1), point(50_000, null), point(59_999, 2)],
    { minimumEntryDelayMs: 60_000, datasetEnd: 1_000_000 },
  ), null);
});

test("rejects mixed-pool series", () => {
  assert.throws(() => buildLifecycleLabel([
    point(0, 1),
    point(1, 1, { poolAddress: "0x0000000000000000000000000000000000000004" as Address }),
  ], { minimumEntryDelayMs: 0, datasetEnd: 1 }), /exactly one pool/);
});
