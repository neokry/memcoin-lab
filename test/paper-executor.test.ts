import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import {
  applyBpsReduction,
  getV2AmountOut,
  getV2PriceImpactBps,
  PaperExecutor,
} from "../src/paper/index.js";
import type {
  PaperExecutionRecord,
  PaperExecutionStorage,
  PaperTradeProposal,
} from "../src/paper/index.js";

const POOL = "0x1111111111111111111111111111111111111111" as Address;
const TOKEN_IN = "0x2222222222222222222222222222222222222222" as Address;
const TOKEN_OUT = "0x3333333333333333333333333333333333333333" as Address;

class MemoryStorage implements PaperExecutionStorage {
  readonly records: PaperExecutionRecord[] = [];

  async recordExecution(record: PaperExecutionRecord): Promise<void> {
    this.records.push(record);
  }
}

function proposal(
  overrides: Partial<PaperTradeProposal> = {},
): PaperTradeProposal {
  return {
    id: "proposal-1",
    action: "enter_long",
    signalAt: 1_000,
    observedBlock: 500,
    poolAddress: POOL,
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    amountIn: 1_000n,
    liquidityUsd: 100_000,
    assumptions: {
      detectionDelayMs: 15_000,
      ammFeeBps: 30,
      inputTaxBps: 0,
      outputTaxBps: 0,
      slippageBps: 0,
    },
    execution: {
      ammVersion: "v2",
      reserveIn: 10_000n,
      reserveOut: 10_000n,
    },
    ...overrides,
  };
}

function executor(storage: MemoryStorage, maxPriceImpactBps = 1_000): PaperExecutor {
  return new PaperExecutor(storage, {
    minLiquidityUsd: 10_000,
    maxPriceImpactBps,
  });
}

test("computes exact constant-product V2 output with bigint", () => {
  assert.equal(getV2AmountOut({
    amountIn: 1_000n,
    reserveIn: 10_000n,
    reserveOut: 10_000n,
    feeBps: 30,
  }), 906n);

  const large = getV2AmountOut({
    amountIn: 123_456_789_012_345_678n,
    reserveIn: 9_876_543_210_987_654_321n,
    reserveOut: 8_765_432_109_876_543_210n,
    feeBps: 100,
  });
  assert.equal(
    large,
    (123_456_789_012_345_678n * 9_900n * 8_765_432_109_876_543_210n) /
      (9_876_543_210_987_654_321n * 10_000n +
        123_456_789_012_345_678n * 9_900n),
  );
});

test("basis-point reductions round down deterministically", () => {
  assert.equal(applyBpsReduction(1_001n, 100), 990n);
  assert.throws(() => applyBpsReduction(1n, 10_000), RangeError);
});

test("accepts a V2 proposal and records its hypothetical fill", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal());

  assert.equal(result.status, "accepted");
  assert.equal(result.fill?.amountOut, 906n);
  assert.equal(result.fill?.priceImpactBps, 913);
  assert.equal(result.fill?.simulatedAt, 16_000);
  assert.equal(storage.records.length, 1);
  assert.strictEqual(storage.records[0], result);
});

test("applies input tax, output tax, and slippage in a fixed order", async () => {
  const storage = new MemoryStorage();
  const input = proposal({
    assumptions: {
      detectionDelayMs: 30_000,
      ammFeeBps: 30,
      inputTaxBps: 100,
      outputTaxBps: 200,
      slippageBps: 100,
    },
  });
  const result = await executor(storage).execute(input);
  const fill = result.fill;

  assert.equal(result.status, "accepted");
  assert.equal(fill?.amountInAfterTax, 990n);
  assert.equal(fill?.amountOutBeforeTaxAndSlippage, 898n);
  assert.equal(fill?.amountOutAfterTax, 880n);
  assert.equal(fill?.amountOut, 871n);
});

test("rejects and records insufficient liquidity before attempting a fill", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    liquidityUsd: 9_999,
    execution: { ammVersion: "v2", reserveIn: 0n, reserveOut: 0n },
  }));

  assert.equal(result.status, "rejected");
  assert.deepEqual(result.vetoes.map((veto) => veto.reason), ["insufficient_liquidity"]);
  assert.equal(result.fill, null);
  assert.equal(storage.records.length, 1);
});

test("enforces the price-impact limit and accepts the exact boundary", async () => {
  const impact = getV2PriceImpactBps({
    amountIn: 1_000n,
    reserveIn: 10_000n,
    reserveOut: 10_000n,
    feeBps: 30,
    amountOut: 906n,
  });
  const boundaryStorage = new MemoryStorage();
  const boundary = await executor(boundaryStorage, impact).execute(proposal());
  assert.equal(boundary.status, "accepted");

  const rejectedStorage = new MemoryStorage();
  const rejected = await executor(rejectedStorage, impact - 1).execute(proposal());
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.vetoes[0]?.reason, "excessive_price_impact");
  assert.equal(rejectedStorage.records.length, 1);
});

test("requires an explicit V3 quote and records rejection when absent", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    execution: { ammVersion: "v3" },
  }));

  assert.equal(result.status, "rejected");
  assert.equal(result.vetoes[0]?.reason, "missing_v3_quote");
  assert.equal(storage.records.length, 1);
});

test("uses a supplied V3 quote without constant-product approximation", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    assumptions: {
      detectionDelayMs: 5_000,
      ammFeeBps: 100,
      inputTaxBps: 100,
      outputTaxBps: 200,
      slippageBps: 100,
    },
    execution: {
      ammVersion: "v3",
      quote: {
        amountIn: 990n,
        amountOut: 2_000n,
        priceImpactBps: 50,
        quotedAt: 6_000,
        blockNumber: 510,
        includesAmmFee: true,
      },
    },
  }));

  assert.equal(result.status, "accepted");
  assert.equal(result.fill?.amountOutBeforeTaxAndSlippage, 2_000n);
  assert.equal(result.fill?.amountOutAfterTax, 1_960n);
  assert.equal(result.fill?.amountOut, 1_940n);
  assert.equal(result.fill?.quoteBlockNumber, 510);
});

test("rejects a V3 quote whose input does not match post-tax input", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    execution: {
      ammVersion: "v3",
      quote: {
        amountIn: 999n,
        amountOut: 2_000n,
        priceImpactBps: 10,
        quotedAt: 1_000,
        blockNumber: 500,
        includesAmmFee: true,
      },
    },
  }));

  assert.equal(result.status, "rejected");
  assert.equal(result.vetoes[0]?.reason, "invalid_quote");
});

test("preserves strategy vetoes and never produces a fill for them", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    vetoes: [{ reason: "adjustable_tax", detail: "owner can change sell tax" }],
  }));

  assert.equal(result.status, "rejected");
  assert.deepEqual(result.vetoes, [
    { reason: "adjustable_tax", detail: "owner can change sell tax" },
  ]);
  assert.equal(result.fill, null);
  assert.equal(storage.records.length, 1);
});

test("invalid assumptions are rejected and still persisted", async () => {
  const storage = new MemoryStorage();
  const input = proposal();
  input.assumptions.slippageBps = 10_000;
  const result = await executor(storage).execute(input);

  assert.equal(result.status, "rejected");
  assert.equal(result.vetoes[0]?.reason, "invalid_assumptions");
  assert.equal(storage.records.length, 1);
});

test("rejects a fill when conservative costs round output down to zero", async () => {
  const storage = new MemoryStorage();
  const result = await executor(storage).execute(proposal({
    amountIn: 100n,
    assumptions: {
      detectionDelayMs: 0,
      ammFeeBps: 0,
      inputTaxBps: 0,
      outputTaxBps: 9_999,
      slippageBps: 0,
    },
    execution: {
      ammVersion: "v2",
      reserveIn: 1_000_000n,
      reserveOut: 1_000_000n,
    },
  }));

  assert.equal(result.status, "rejected");
  assert.equal(result.vetoes[0]?.reason, "invalid_amount");
  assert.equal(result.fill, null);
  assert.equal(storage.records.length, 1);
});
