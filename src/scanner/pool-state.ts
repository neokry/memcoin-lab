import type { Hex } from "viem";
import { RpcClient } from "../sources/rpc.js";
import type { PoolRecord, PoolStateSnapshot } from "../types.js";

const GET_RESERVES_SELECTOR = "0x0902f1ac";
const SLOT0_SELECTOR = "0x3850c7bd";
const LIQUIDITY_SELECTOR = "0x1a686502";

function word(data: Hex, index: number): bigint {
  const start = 2 + index * 64;
  const value = data.slice(start, start + 64);
  if (value.length !== 64) throw new Error(`Missing result word ${index}`);
  return BigInt(`0x${value}`);
}

function signedWord(data: Hex, index: number): bigint {
  const value = word(data, index);
  const signBit = 1n << 255n;
  return value & signBit ? value - (1n << 256n) : value;
}

export function parseV2State(
  data: Hex,
  pool: PoolRecord,
  observedAt: number,
  blockNumber: number,
): PoolStateSnapshot {
  return {
    observedAt,
    blockNumber,
    pairAddress: pool.address,
    ammVersion: "v2",
    reserve0: word(data, 0).toString(),
    reserve1: word(data, 1).toString(),
    sqrtPriceX96: null,
    tick: null,
    activeLiquidity: null,
  };
}

export function parseV3State(
  slot0: Hex,
  liquidity: Hex,
  pool: PoolRecord,
  observedAt: number,
  blockNumber: number,
): PoolStateSnapshot {
  return {
    observedAt,
    blockNumber,
    pairAddress: pool.address,
    ammVersion: "v3",
    reserve0: null,
    reserve1: null,
    sqrtPriceX96: word(slot0, 0).toString(),
    tick: Number(signedWord(slot0, 1)),
    activeLiquidity: word(liquidity, 0).toString(),
  };
}

export async function readPoolState(input: {
  rpc: RpcClient;
  pool: PoolRecord;
  observedAt: number;
  blockNumber: number;
}): Promise<{ state: PoolStateSnapshot; payload: unknown }> {
  if (input.pool.ammVersion === "v2") {
    const reserves = await input.rpc.call(
      input.pool.address,
      GET_RESERVES_SELECTOR,
      input.blockNumber,
    );
    return {
      state: parseV2State(
        reserves,
        input.pool,
        input.observedAt,
        input.blockNumber,
      ),
      payload: { method: "getReserves", result: reserves },
    };
  }

  const [slot0, liquidity] = await Promise.all([
    input.rpc.call(input.pool.address, SLOT0_SELECTOR, input.blockNumber),
    input.rpc.call(input.pool.address, LIQUIDITY_SELECTOR, input.blockNumber),
  ]);
  return {
    state: parseV3State(
      slot0,
      liquidity,
      input.pool,
      input.observedAt,
      input.blockNumber,
    ),
    payload: {
      slot0: { method: "slot0", result: slot0 },
      liquidity: { method: "liquidity", result: liquidity },
    },
  };
}
