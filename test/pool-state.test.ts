import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { FACTORIES, QUOTE_TOKENS } from "../src/constants.js";
import { parseV2State, parseV3State } from "../src/scanner/pool-state.js";
import type { PoolRecord } from "../src/types.js";

const BASE = "0x020bfC650A365f8BB26819deAAbF3E21291018b4" as Address;
const PAIR = "0xA70fc67C9F69da90B63a0e4C05D229954574E313" as Address;

function word(value: bigint): string {
  const normalized = value < 0 ? (1n << 256n) + value : value;
  return normalized.toString(16).padStart(64, "0");
}

function pool(version: "v2" | "v3"): PoolRecord {
  return {
    address: PAIR,
    factoryAddress: FACTORIES[version],
    ammVersion: version,
    token0: BASE,
    token1: QUOTE_TOKENS.weth,
    feeBps: version === "v2" ? 30 : 100,
    createdBlock: null,
    createdTxHash: null,
    source: "research_seed",
  };
}

test("parses V2 reserves without losing integer precision", () => {
  const data = `0x${word(123456789012345678901n)}${word(987654321098765432109n)}${word(42n)}` as Hex;
  const result = parseV2State(data, pool("v2"), 1000, 123);

  assert.equal(result.reserve0, "123456789012345678901");
  assert.equal(result.reserve1, "987654321098765432109");
});

test("parses V3 sqrt price, signed tick, and liquidity", () => {
  const slot0 = `0x${word(2n ** 96n)}${word(-123n)}${word(0n).repeat(5)}` as Hex;
  const liquidity = `0x${word(555n)}` as Hex;
  const result = parseV3State(slot0, liquidity, pool("v3"), 1000, 123);

  assert.equal(result.sqrtPriceX96, (2n ** 96n).toString());
  assert.equal(result.tick, -123);
  assert.equal(result.activeLiquidity, "555");
});
