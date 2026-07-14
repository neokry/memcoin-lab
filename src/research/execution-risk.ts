import {
  applyBpsReduction,
  getV2AmountOut,
  getV2PriceImpactBps,
} from "../paper/v2.js";
import type {
  ExecutionAssumptionSet,
  ExecutionDecision,
  NormalizedAmmPoint,
  VetoReason,
} from "./types.js";

const BPS = 10_000n;
const V2_FEE_BPS = 30;

const VETO_ORDER: readonly VetoReason[] = [
  "missing_price",
  "missing_liquidity",
  "insufficient_liquidity",
  "excessive_price_impact",
  "unsupported_v3_quote",
  "unknown_token_tax",
  "unknown_sellability",
];

export interface TokenRiskEvidence {
  readonly taxKnown: boolean;
  readonly sellabilityKnown: boolean;
}

export interface ExecutionRiskInput {
  readonly point: NormalizedAmmPoint;
  readonly assumptions: ExecutionAssumptionSet;
  readonly tokenRisk: TokenRiskEvidence;
}

function assertBps(name: string, value: number, allowFullReserve = false): void {
  const upperBound = allowFullReserve ? 10_000 : 9_999;
  if (!Number.isInteger(value) || value < 0 || value > upperBound) {
    throw new RangeError(`${name} must be an integer from 0 to ${upperBound}`);
  }
}

function parsePositiveRaw(value: string | null): bigint | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n ? parsed : null;
}

/**
 * Evaluates whether a normalized historical point supports a hypothetical
 * quote-token entry. This is analysis only and never submits a transaction.
 */
export function evaluateExecutionRisk(input: ExecutionRiskInput): ExecutionDecision {
  const { point, assumptions, tokenRisk } = input;
  const notional = parsePositiveRaw(assumptions.notionalQuoteRaw);
  if (notional === null) {
    throw new RangeError("notionalQuoteRaw must be a positive integer string");
  }
  assertBps("maxReserveShareBps", assumptions.maxReserveShareBps, true);
  assertBps("maxPriceImpactBps", assumptions.maxPriceImpactBps, true);
  assertBps("slippageBps", assumptions.slippageBps);

  const vetoes = new Set<VetoReason>();
  let expectedAmountOut: bigint | null = null;
  let minimumAmountOut: bigint | null = null;
  let priceImpactBps: number | null = null;

  if (point.priceQuoteRaw === null ||
      !Number.isFinite(point.priceQuoteRaw) ||
      point.priceQuoteRaw <= 0) {
    vetoes.add("missing_price");
  }

  if (point.ammVersion === "v3") {
    if (parsePositiveRaw(point.activeLiquidityRaw) === null) {
      vetoes.add("missing_liquidity");
    }
    vetoes.add("unsupported_v3_quote");
  } else {
    const reserveQuote = parsePositiveRaw(point.reserveQuoteRaw);
    const reserveToken = parsePositiveRaw(point.reserveTokenRaw);

    if (reserveQuote === null || reserveToken === null) {
      vetoes.add("missing_liquidity");
    } else {
      if (notional * BPS >
          reserveQuote * BigInt(assumptions.maxReserveShareBps)) {
        vetoes.add("insufficient_liquidity");
      }
      const amountOut = getV2AmountOut({
        amountIn: notional,
        reserveIn: reserveQuote,
        reserveOut: reserveToken,
        feeBps: V2_FEE_BPS,
      });

      if (amountOut === 0n) {
        vetoes.add("insufficient_liquidity");
      } else {
        expectedAmountOut = amountOut;
        minimumAmountOut = applyBpsReduction(amountOut, assumptions.slippageBps);
        priceImpactBps = getV2PriceImpactBps({
          amountIn: notional,
          reserveIn: reserveQuote,
          reserveOut: reserveToken,
          feeBps: V2_FEE_BPS,
          amountOut,
        });
        if (priceImpactBps > assumptions.maxPriceImpactBps) {
          vetoes.add("excessive_price_impact");
        }
      }
    }
  }

  if (assumptions.requireKnownTax && !tokenRisk.taxKnown) {
    vetoes.add("unknown_token_tax");
  }
  if (assumptions.requireKnownSellability && !tokenRisk.sellabilityKnown) {
    vetoes.add("unknown_sellability");
  }

  const orderedVetoes = VETO_ORDER.filter((reason) => vetoes.has(reason));
  return {
    accepted: orderedVetoes.length === 0,
    vetoes: orderedVetoes,
    expectedAmountOutRaw: expectedAmountOut?.toString() ?? null,
    minimumAmountOutRaw: minimumAmountOut?.toString() ?? null,
    priceImpactBps,
  };
}
