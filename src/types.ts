import type { Address, Hex } from "viem";

export type AmmVersion = "v2" | "v3";

export interface PoolRecord {
  address: Address;
  factoryAddress: Address;
  ammVersion: AmmVersion;
  token0: Address;
  token1: Address;
  feeBps: number | null;
  createdBlock: number | null;
  createdTxHash: Hex | null;
  source: "factory_log" | "research_seed";
}

export interface DexToken {
  address: Address;
  name: string;
  symbol: string;
}

export interface DexTransactions {
  buys?: number;
  sells?: number;
}

export interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: Address;
  url?: string;
  baseToken: DexToken;
  quoteToken: DexToken;
  priceNative?: string;
  priceUsd?: string | null;
  txns?: Record<string, DexTransactions>;
  volume?: Record<string, number>;
  liquidity?: {
    usd?: number;
    base?: number;
    quote?: number;
  } | null;
  fdv?: number | null;
  marketCap?: number | null;
  pairCreatedAt?: number | null;
}

export interface NormalizedMarketSnapshot {
  observedAt: number;
  pairAddress: Address;
  baseToken: Address;
  quoteToken: Address;
  baseSymbol: string;
  quoteSymbol: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  fdv: number | null;
  marketCap: number | null;
  volumeM5: number;
  volumeH1: number;
  volumeH6: number;
  volumeH24: number;
  buysM5: number;
  sellsM5: number;
  buysH1: number;
  sellsH1: number;
  buysH6: number;
  sellsH6: number;
  buysH24: number;
  sellsH24: number;
  pairCreatedAt: number | null;
  fdvLiquidityRatio: number | null;
  eligible: boolean;
  rejectReasons: string[];
}

export interface PoolStateSnapshot {
  observedAt: number;
  blockNumber: number;
  pairAddress: Address;
  ammVersion: AmmVersion;
  reserve0: string | null;
  reserve1: string | null;
  sqrtPriceX96: string | null;
  tick: number | null;
  activeLiquidity: string | null;
}
