import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { QUOTE_TOKENS } from "../src/constants.js";
import {
  applyCrossPairFilters,
  normalizePair,
} from "../src/scanner/normalize.js";
import type { DexPair } from "../src/types.js";

const BASE = "0x020bfC650A365f8BB26819deAAbF3E21291018b4" as Address;
const PAIR = "0xA70fc67C9F69da90B63a0e4C05D229954574E313" as Address;

function pair(overrides: Partial<DexPair> = {}): DexPair {
  return {
    chainId: "robinhood",
    dexId: "uniswap",
    pairAddress: PAIR,
    baseToken: { address: BASE, name: "Cash Cat", symbol: "CASHCAT" },
    quoteToken: { address: QUOTE_TOKENS.weth, name: "WETH", symbol: "WETH" },
    priceUsd: "0.15",
    liquidity: { usd: 1_000_000 },
    fdv: 50_000_000,
    volume: { m5: 10, h1: 100, h6: 500, h24: 2_000 },
    txns: { h1: { buys: 12, sells: 8 } },
    ...overrides,
  };
}

const config = { minLiquidityUsd: 10_000, maxFdvLiquidityRatio: 100 };

test("normalizes an eligible canonical market snapshot", () => {
  const result = normalizePair(pair(), 1234, config);

  assert.equal(result.eligible, true);
  assert.deepEqual(result.rejectReasons, []);
  assert.equal(result.fdvLiquidityRatio, 50);
  assert.equal(result.buysH1, 12);
  assert.equal(result.sellsH1, 8);
});

test("rejects low-liquidity and overvalued pools", () => {
  const result = normalizePair(
    pair({ liquidity: { usd: 2_000 }, fdv: 1_000_000 }),
    1234,
    config,
  );

  assert.equal(result.eligible, false);
  assert.ok(result.rejectReasons.includes("low_liquidity"));
  assert.ok(result.rejectReasons.includes("high_fdv_liquidity_ratio"));
});

test("rejects unapproved quote assets", () => {
  const result = normalizePair(
    pair({
      quoteToken: {
        address: "0x1111111111111111111111111111111111111111",
        name: "Unknown",
        symbol: "UNKNOWN",
      },
    }),
    1234,
    config,
  );

  assert.ok(result.rejectReasons.includes("unsupported_quote"));
});

test("rejects noncanonical contracts that reuse a reference symbol", () => {
  const canonical = normalizePair(pair(), 1234, config);
  const copy = normalizePair(
    pair({
      pairAddress: "0x2222222222222222222222222222222222222222",
      baseToken: {
        address: "0x3333333333333333333333333333333333333333",
        name: "Cash Cat",
        symbol: "CASHCAT",
      },
    }),
    1234,
    config,
  );
  const result = applyCrossPairFilters(
    [canonical, copy],
    new Map([["CASHCAT", BASE]]),
  );

  assert.equal(result[0]?.eligible, true);
  assert.ok(result[1]?.rejectReasons.includes("duplicate_symbol_contract"));
});

test("keeps only the deepest pool for the same token and quote", () => {
  const deep = normalizePair(pair(), 1234, config);
  const shallow = normalizePair(
    pair({
      pairAddress: "0x2222222222222222222222222222222222222222",
      liquidity: { usd: 20_000 },
      fdv: 200_000,
    }),
    1234,
    config,
  );
  const result = applyCrossPairFilters([deep, shallow], new Map());

  assert.equal(result[0]?.eligible, true);
  assert.ok(result[1]?.rejectReasons.includes("secondary_pool"));
});
