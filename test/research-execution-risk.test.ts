import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { evaluateExecutionRisk } from "../src/research/execution-risk.js";
import type {
  ExecutionAssumptionSet,
  NormalizedAmmPoint,
} from "../src/research/types.js";

const ADDRESS = "0x1111111111111111111111111111111111111111" as Address;

function point(overrides: Partial<NormalizedAmmPoint> = {}): NormalizedAmmPoint {
  return {
    poolAddress: ADDRESS,
    tokenAddress: ADDRESS,
    quoteAddress: ADDRESS,
    ammVersion: "v2",
    observedAt: 1_000,
    blockNumber: 100,
    transactionIndex: 0,
    logIndex: 0,
    eventName: "sync",
    tokenIs0: true,
    priceQuoteRaw: 1,
    reserveTokenRaw: "10000",
    reserveQuoteRaw: "10000",
    activeLiquidityRaw: null,
    sqrtPriceX96: null,
    swapTokenDeltaRaw: null,
    swapQuoteDeltaRaw: null,
    ...overrides,
  };
}

function assumptions(
  overrides: Partial<ExecutionAssumptionSet> = {},
): ExecutionAssumptionSet {
  return {
    entryDelayMs: 15_000,
    notionalQuoteRaw: "1000",
    maxReserveShareBps: 1_000,
    maxPriceImpactBps: 1_000,
    slippageBps: 100,
    requireKnownTax: true,
    requireKnownSellability: true,
    ...overrides,
  };
}

const KNOWN_RISK = { taxKnown: true, sellabilityKnown: true } as const;

test("accepts a liquid V2 entry using exact amount-out and slippage math", () => {
  const decision = evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions(),
    tokenRisk: KNOWN_RISK,
  });

  assert.deepEqual(decision, {
    accepted: true,
    vetoes: [],
    expectedAmountOutRaw: "906",
    minimumAmountOutRaw: "896",
    priceImpactBps: 913,
  });
});

test("vetoes an entry above the exact configured reserve-share boundary", () => {
  const boundary = evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions(),
    tokenRisk: KNOWN_RISK,
  });
  const overBoundary = evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions({ notionalQuoteRaw: "1001" }),
    tokenRisk: KNOWN_RISK,
  });

  assert.equal(boundary.accepted, true);
  assert.deepEqual(overBoundary.vetoes, ["insufficient_liquidity"]);
  assert.notEqual(overBoundary.expectedAmountOutRaw, null);
});

test("reports reserve-share and price-impact breaches together", () => {
  const decision = evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions({
      notionalQuoteRaw: "5000",
      maxReserveShareBps: 1_000,
      maxPriceImpactBps: 1_000,
    }),
    tokenRisk: KNOWN_RISK,
  });

  assert.deepEqual(decision.vetoes, [
    "insufficient_liquidity",
    "excessive_price_impact",
  ]);
  assert.notEqual(decision.expectedAmountOutRaw, null);
});

test("returns every applicable veto in deterministic order", () => {
  const decision = evaluateExecutionRisk({
    point: point({ priceQuoteRaw: null, reserveQuoteRaw: null }),
    assumptions: assumptions(),
    tokenRisk: { taxKnown: false, sellabilityKnown: false },
  });

  assert.deepEqual(decision.vetoes, [
    "missing_price",
    "missing_liquidity",
    "unknown_token_tax",
    "unknown_sellability",
  ]);
  assert.equal(decision.accepted, false);
});

test("calculates a V2 quote even when price impact vetoes the entry", () => {
  const decision = evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions({ maxPriceImpactBps: 912 }),
    tokenRisk: KNOWN_RISK,
  });

  assert.deepEqual(decision.vetoes, ["excessive_price_impact"]);
  assert.equal(decision.expectedAmountOutRaw, "906");
  assert.equal(decision.minimumAmountOutRaw, "896");
  assert.equal(decision.priceImpactBps, 913);
});

test("conservatively rejects V3 even when active liquidity is present", () => {
  const decision = evaluateExecutionRisk({
    point: point({
      ammVersion: "v3",
      reserveTokenRaw: null,
      reserveQuoteRaw: null,
      activeLiquidityRaw: "1000000",
      sqrtPriceX96: "79228162514264337593543950336",
    }),
    assumptions: assumptions(),
    tokenRisk: KNOWN_RISK,
  });

  assert.deepEqual(decision.vetoes, ["unsupported_v3_quote"]);
  assert.equal(decision.expectedAmountOutRaw, null);
});

test("requires V3 liquidity evidence and respects optional token-risk checks", () => {
  const decision = evaluateExecutionRisk({
    point: point({
      ammVersion: "v3",
      reserveTokenRaw: null,
      reserveQuoteRaw: null,
      activeLiquidityRaw: null,
    }),
    assumptions: assumptions({
      requireKnownTax: false,
      requireKnownSellability: false,
    }),
    tokenRisk: { taxKnown: false, sellabilityKnown: false },
  });

  assert.deepEqual(decision.vetoes, [
    "missing_liquidity",
    "unsupported_v3_quote",
  ]);
});

test("rejects invalid raw notionals and basis-point assumptions", () => {
  assert.throws(() => evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions({ notionalQuoteRaw: "1.5" }),
    tokenRisk: KNOWN_RISK,
  }), /notionalQuoteRaw/);

  assert.throws(() => evaluateExecutionRisk({
    point: point(),
    assumptions: assumptions({ slippageBps: 10_000 }),
    tokenRisk: KNOWN_RISK,
  }), /slippageBps/);
});
