import type { Address } from "viem";
import type { AmmVersion } from "../types.js";

export interface NormalizedAmmPoint {
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly ammVersion: AmmVersion;
  readonly observedAt: number;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly eventName: "initialize" | "swap" | "sync" | "mint" | "burn";
  readonly tokenIs0: boolean;
  readonly priceQuoteRaw: number | null;
  readonly reserveTokenRaw: string | null;
  readonly reserveQuoteRaw: string | null;
  readonly activeLiquidityRaw: string | null;
  readonly sqrtPriceX96: string | null;
  readonly swapTokenDeltaRaw: string | null;
  readonly swapQuoteDeltaRaw: string | null;
}

export interface ReturnHorizonLabel {
  readonly horizonMs: number;
  readonly complete: boolean;
  readonly finalReturn: number | null;
  readonly maxReturn: number | null;
  readonly minReturn: number | null;
  readonly maxDrawdown: number | null;
  readonly hit2xBeforeMinus50: boolean | null;
}

export interface PoolLifecycleLabel {
  readonly poolAddress: Address;
  readonly entryAt: number;
  readonly entryBlock: number;
  readonly entryPriceQuoteRaw: number;
  readonly observationCount: number;
  readonly horizons: Readonly<Record<"m5" | "h1" | "h6", ReturnHorizonLabel>>;
  readonly deadAtEnd: boolean;
}

export type VetoReason =
  | "missing_price"
  | "missing_liquidity"
  | "insufficient_liquidity"
  | "excessive_price_impact"
  | "unsupported_v3_quote"
  | "unknown_token_tax"
  | "unknown_sellability";

export interface ExecutionAssumptionSet {
  readonly entryDelayMs: number;
  readonly notionalQuoteRaw: string;
  readonly maxReserveShareBps: number;
  readonly maxPriceImpactBps: number;
  readonly slippageBps: number;
  readonly requireKnownTax: boolean;
  readonly requireKnownSellability: boolean;
}

export interface ExecutionDecision {
  readonly accepted: boolean;
  readonly vetoes: readonly VetoReason[];
  readonly expectedAmountOutRaw: string | null;
  readonly minimumAmountOutRaw: string | null;
  readonly priceImpactBps: number | null;
}

export interface ChronologicalSplit {
  readonly trainStart: number;
  readonly trainEnd: number;
  readonly testStart: number;
  readonly testEnd: number;
}
