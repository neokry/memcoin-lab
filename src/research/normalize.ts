import type { Address } from "viem";
import { QUOTE_TOKENS } from "../constants.js";
import type { AmmLogEvent } from "../engine/events.js";
import { decodeAmmEvent } from "../history/decode.js";
import type { PoolRecord } from "../types.js";
import type { NormalizedAmmPoint } from "./types.js";

const APPROVED_QUOTES = new Set<string>(
  Object.values(QUOTE_TOKENS).map((address) => address.toLowerCase()),
);
const Q96 = 2 ** 96;

interface PoolOrientation {
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly tokenIs0: boolean;
}

function orientPool(pool: PoolRecord): PoolOrientation | null {
  const token0IsQuote = APPROVED_QUOTES.has(pool.token0.toLowerCase());
  const token1IsQuote = APPROVED_QUOTES.has(pool.token1.toLowerCase());
  if (token0IsQuote === token1IsQuote) return null;

  return token0IsQuote
    ? { tokenAddress: pool.token1, quoteAddress: pool.token0, tokenIs0: false }
    : { tokenAddress: pool.token0, quoteAddress: pool.token1, tokenIs0: true };
}

function validPrice(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function orientToken1PerToken0(
  token1PerToken0: number,
  tokenIs0: boolean,
): number | null {
  return validPrice(tokenIs0 ? token1PerToken0 : 1 / token1PerToken0);
}

function v2Price(
  reserve0: string,
  reserve1: string,
  tokenIs0: boolean,
): number | null {
  const amount0 = Number(reserve0);
  const amount1 = Number(reserve1);
  if (amount0 <= 0 || amount1 <= 0) return null;
  return orientToken1PerToken0(amount1 / amount0, tokenIs0);
}

function v3Price(sqrtPriceX96: string, tokenIs0: boolean): number | null {
  const sqrtRatio = Number(sqrtPriceX96) / Q96;
  return orientToken1PerToken0(sqrtRatio * sqrtRatio, tokenIs0);
}

function orientPair(
  amount0: string,
  amount1: string,
  tokenIs0: boolean,
): readonly [token: string, quote: string] {
  return tokenIs0 ? [amount0, amount1] : [amount1, amount0];
}

function signedV2Delta(amountIn: string, amountOut: string): string {
  return (BigInt(amountIn) - BigInt(amountOut)).toString();
}

/**
 * Normalizes ordered AMM logs into quote-oriented raw-unit points.
 * Pools without exactly one approved quote token produce no points.
 */
export function normalizeAmmLogs(
  pool: PoolRecord,
  events: readonly AmmLogEvent[],
): NormalizedAmmPoint[] {
  const orientation = orientPool(pool);
  if (orientation === null) return [];

  const output: NormalizedAmmPoint[] = [];
  const poolAddress = pool.address.toLowerCase();

  for (const event of events) {
    if (
      event.payload.poolAddress.toLowerCase() !== poolAddress ||
      event.payload.ammVersion !== pool.ammVersion
    ) {
      continue;
    }

    const decoded = decodeAmmEvent(event);
    let priceQuoteRaw: number | null = null;
    let reserveTokenRaw: string | null = null;
    let reserveQuoteRaw: string | null = null;
    let activeLiquidityRaw: string | null = null;
    let sqrtPriceX96: string | null = null;
    let swapTokenDeltaRaw: string | null = null;
    let swapQuoteDeltaRaw: string | null = null;

    if (decoded.ammVersion === "v2") {
      if (decoded.eventName === "sync") {
        priceQuoteRaw = v2Price(
          decoded.reserve0,
          decoded.reserve1,
          orientation.tokenIs0,
        );
        [reserveTokenRaw, reserveQuoteRaw] = orientPair(
          decoded.reserve0,
          decoded.reserve1,
          orientation.tokenIs0,
        );
      } else if (decoded.eventName === "swap") {
        [swapTokenDeltaRaw, swapQuoteDeltaRaw] = orientPair(
          signedV2Delta(decoded.amount0In, decoded.amount0Out),
          signedV2Delta(decoded.amount1In, decoded.amount1Out),
          orientation.tokenIs0,
        );
      }
    } else if (
      decoded.eventName === "initialize" ||
      decoded.eventName === "swap"
    ) {
      sqrtPriceX96 = decoded.sqrtPriceX96;
      priceQuoteRaw = v3Price(decoded.sqrtPriceX96, orientation.tokenIs0);
      if (decoded.eventName === "swap") {
        activeLiquidityRaw = decoded.liquidity;
        [swapTokenDeltaRaw, swapQuoteDeltaRaw] = orientPair(
          decoded.amount0,
          decoded.amount1,
          orientation.tokenIs0,
        );
      }
    }

    output.push({
      poolAddress: pool.address,
      tokenAddress: orientation.tokenAddress,
      quoteAddress: orientation.quoteAddress,
      ammVersion: pool.ammVersion,
      observedAt: event.observedAt,
      blockNumber: event.payload.blockNumber,
      transactionIndex: event.payload.transactionIndex,
      logIndex: event.payload.logIndex,
      eventName: decoded.eventName,
      tokenIs0: orientation.tokenIs0,
      priceQuoteRaw,
      reserveTokenRaw,
      reserveQuoteRaw,
      activeLiquidityRaw,
      sqrtPriceX96,
      swapTokenDeltaRaw,
      swapQuoteDeltaRaw,
    });
  }

  return output;
}
