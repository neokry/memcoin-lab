import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, type Address, type Hex } from "viem";
import { QUOTE_TOKENS } from "../src/constants.js";
import type { AmmLogEvent } from "../src/engine/events.js";
import { normalizeAmmLogs } from "../src/research/normalize.js";
import type { PoolRecord } from "../src/types.js";

const TOKEN_A = "0x00000000000000000000000000000000000000a1" as Address;
const TOKEN_B = "0x00000000000000000000000000000000000000b1" as Address;
const POOL = "0x0000000000000000000000000000000000000011" as Address;

function pool(input: Partial<PoolRecord> = {}): PoolRecord {
  return {
    address: POOL,
    factoryAddress: "0x0000000000000000000000000000000000000022",
    ammVersion: "v2",
    token0: TOKEN_A,
    token1: QUOTE_TOKENS.weth,
    feeBps: 30,
    createdBlock: 1,
    createdTxHash: null,
    source: "factory_log",
    ...input,
  };
}

function event(
  ammVersion: "v2" | "v3",
  eventName: AmmLogEvent["payload"]["eventName"],
  data: Hex,
  input: Partial<AmmLogEvent["payload"]> & { observedAt?: number } = {},
): AmmLogEvent {
  const { observedAt = 1_000, ...payload } = input;
  return {
    type: "amm.log",
    sequence: 1,
    observedAt,
    payload: {
      chainId: 4663,
      ammVersion,
      eventName,
      poolAddress: POOL,
      blockNumber: 10,
      transactionIndex: 2,
      logIndex: 3,
      transactionHash: `0x${"ab".repeat(32)}`,
      topics: [],
      data,
      ...payload,
    },
  };
}

test("normalizes V2 Sync price and reserves when token is token0", () => {
  const hugeReserve = 12_345_678_901_234_567_890n;
  const rows = normalizeAmmLogs(pool(), [event(
    "v2",
    "sync",
    encodeAbiParameters(
      [{ type: "uint112" }, { type: "uint112" }],
      [hugeReserve, hugeReserve * 4n],
    ),
  )]);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    poolAddress: POOL,
    tokenAddress: TOKEN_A,
    quoteAddress: QUOTE_TOKENS.weth,
    ammVersion: "v2",
    observedAt: 1_000,
    blockNumber: 10,
    transactionIndex: 2,
    logIndex: 3,
    eventName: "sync",
    tokenIs0: true,
    priceQuoteRaw: 4,
    reserveTokenRaw: hugeReserve.toString(),
    reserveQuoteRaw: (hugeReserve * 4n).toString(),
    activeLiquidityRaw: null,
    sqrtPriceX96: null,
    swapTokenDeltaRaw: null,
    swapQuoteDeltaRaw: null,
  });
});

test("orients V2 signed swap deltas when quote is token0", () => {
  const rows = normalizeAmmLogs(pool({
    token0: QUOTE_TOKENS.weth,
    token1: TOKEN_A,
  }), [event(
    "v2",
    "swap",
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
      ],
      [500n, 0n, 0n, 125n],
    ),
  )]);

  assert.equal(rows[0]?.tokenIs0, false);
  assert.equal(rows[0]?.swapTokenDeltaRaw, "-125");
  assert.equal(rows[0]?.swapQuoteDeltaRaw, "500");
});

test("normalizes V3 price, liquidity, and signed deltas in both orientations", () => {
  const sqrtPriceX96 = 2n * 2n ** 96n;
  const swap = event(
    "v3",
    "swap",
    encodeAbiParameters(
      [
        { type: "int256" },
        { type: "int256" },
        { type: "uint160" },
        { type: "uint128" },
        { type: "int24" },
      ],
      [-9_876_543_210_123_456_789n, 40n, sqrtPriceX96, 999_999_999_999_999_999n, 1],
    ),
  );

  const token0Rows = normalizeAmmLogs(pool({ ammVersion: "v3" }), [swap]);
  assert.equal(token0Rows[0]?.priceQuoteRaw, 4);
  assert.equal(token0Rows[0]?.sqrtPriceX96, sqrtPriceX96.toString());
  assert.equal(token0Rows[0]?.activeLiquidityRaw, "999999999999999999");
  assert.equal(token0Rows[0]?.swapTokenDeltaRaw, "-9876543210123456789");
  assert.equal(token0Rows[0]?.swapQuoteDeltaRaw, "40");

  const token1Rows = normalizeAmmLogs(pool({
    ammVersion: "v3",
    token0: QUOTE_TOKENS.weth,
    token1: TOKEN_A,
  }), [swap]);
  assert.equal(token1Rows[0]?.priceQuoteRaw, 0.25);
  assert.equal(token1Rows[0]?.swapTokenDeltaRaw, "40");
  assert.equal(token1Rows[0]?.swapQuoteDeltaRaw, "-9876543210123456789");
});

test("preserves input order and emits V3 Initialize state", () => {
  const q96 = 2n ** 96n;
  const initialize = (observedAt: number, logIndex: number) => event(
    "v3",
    "initialize",
    encodeAbiParameters(
      [{ type: "uint160" }, { type: "int24" }],
      [q96, 0],
    ),
    { observedAt, logIndex },
  );
  const rows = normalizeAmmLogs(pool({ ammVersion: "v3" }), [
    initialize(2_000, 8),
    initialize(1_000, 4),
  ]);

  assert.deepEqual(rows.map((row) => row.observedAt), [2_000, 1_000]);
  assert.deepEqual(rows.map((row) => row.logIndex), [8, 4]);
  assert.ok(rows.every((row) => row.eventName === "initialize"));
  assert.ok(rows.every((row) => row.priceQuoteRaw === 1));
  assert.ok(rows.every((row) => row.sqrtPriceX96 === q96.toString()));
});

test("skips pools without exactly one approved quote", () => {
  const sync = event(
    "v2",
    "sync",
    encodeAbiParameters(
      [{ type: "uint112" }, { type: "uint112" }],
      [1n, 2n],
    ),
  );

  assert.deepEqual(normalizeAmmLogs(pool({ token0: TOKEN_A, token1: TOKEN_B }), [sync]), []);
  assert.deepEqual(normalizeAmmLogs(pool({
    token0: QUOTE_TOKENS.weth,
    token1: QUOTE_TOKENS.usdg,
  }), [sync]), []);
});

test("skips logs from another pool or AMM version", () => {
  const syncData = encodeAbiParameters(
    [{ type: "uint112" }, { type: "uint112" }],
    [1n, 2n],
  );
  const rows = normalizeAmmLogs(pool(), [
    event("v2", "sync", syncData, {
      poolAddress: "0x0000000000000000000000000000000000000099",
    }),
    event("v3", "sync", syncData),
  ]);

  assert.deepEqual(rows, []);
});
