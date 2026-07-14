import { getAddress } from "viem";
import { DEX_SCREENER_CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import type { Config } from "../config.js";
import type { DexPair, NormalizedMarketSnapshot } from "../types.js";

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function count(pair: DexPair, interval: string, side: "buys" | "sells"): number {
  return pair.txns?.[interval]?.[side] ?? 0;
}

export function normalizePair(
  pair: DexPair,
  observedAt: number,
  config: Pick<Config, "minLiquidityUsd" | "maxFdvLiquidityRatio">,
): NormalizedMarketSnapshot {
  const priceUsd = finite(pair.priceUsd);
  const liquidityUsd = finite(pair.liquidity?.usd);
  const fdv = finite(pair.fdv);
  const marketCap = finite(pair.marketCap);
  const fdvLiquidityRatio =
    fdv !== null && liquidityUsd !== null && liquidityUsd > 0
      ? fdv / liquidityUsd
      : null;
  const rejectReasons: string[] = [];
  const allowedQuotes = new Set(
    Object.values(QUOTE_TOKENS).map((address) => address.toLowerCase()),
  );

  if (pair.chainId !== DEX_SCREENER_CHAIN_ID) rejectReasons.push("wrong_chain");
  if (pair.dexId !== "uniswap") rejectReasons.push("unsupported_dex");
  if (priceUsd === null || priceUsd <= 0) rejectReasons.push("missing_price");
  if (liquidityUsd === null || liquidityUsd <= 0) {
    rejectReasons.push("missing_liquidity");
  } else if (liquidityUsd < config.minLiquidityUsd) {
    rejectReasons.push("low_liquidity");
  }
  if (fdv === null || fdv <= 0) rejectReasons.push("missing_fdv");
  if (
    fdvLiquidityRatio !== null &&
    fdvLiquidityRatio > config.maxFdvLiquidityRatio
  ) {
    rejectReasons.push("high_fdv_liquidity_ratio");
  }
  if (!allowedQuotes.has(pair.quoteToken.address.toLowerCase())) {
    rejectReasons.push("unsupported_quote");
  }

  return {
    observedAt,
    pairAddress: getAddress(pair.pairAddress),
    baseToken: getAddress(pair.baseToken.address),
    quoteToken: getAddress(pair.quoteToken.address),
    baseSymbol: pair.baseToken.symbol,
    quoteSymbol: pair.quoteToken.symbol,
    priceUsd,
    liquidityUsd,
    fdv,
    marketCap,
    volumeM5: pair.volume?.m5 ?? 0,
    volumeH1: pair.volume?.h1 ?? 0,
    volumeH6: pair.volume?.h6 ?? 0,
    volumeH24: pair.volume?.h24 ?? 0,
    buysM5: count(pair, "m5", "buys"),
    sellsM5: count(pair, "m5", "sells"),
    buysH1: count(pair, "h1", "buys"),
    sellsH1: count(pair, "h1", "sells"),
    buysH6: count(pair, "h6", "buys"),
    sellsH6: count(pair, "h6", "sells"),
    buysH24: count(pair, "h24", "buys"),
    sellsH24: count(pair, "h24", "sells"),
    pairCreatedAt: pair.pairCreatedAt ?? null,
    fdvLiquidityRatio,
    eligible: rejectReasons.length === 0,
    rejectReasons,
  };
}

function reject(
  snapshot: NormalizedMarketSnapshot,
  reason: string,
): NormalizedMarketSnapshot {
  if (snapshot.rejectReasons.includes(reason)) return snapshot;
  return {
    ...snapshot,
    eligible: false,
    rejectReasons: [...snapshot.rejectReasons, reason],
  };
}

export function applyCrossPairFilters(
  snapshots: NormalizedMarketSnapshot[],
  canonicalTokensBySymbol: ReadonlyMap<string, string>,
): NormalizedMarketSnapshot[] {
  let result = [...snapshots];
  const symbolGroups = new Map<string, NormalizedMarketSnapshot[]>();

  for (const snapshot of result) {
    const symbol = snapshot.baseSymbol.trim().toUpperCase();
    const group = symbolGroups.get(symbol) ?? [];
    group.push(snapshot);
    symbolGroups.set(symbol, group);
  }

  const symbolRejected = new Set<string>();
  for (const [symbol, group] of symbolGroups) {
    const contracts = new Set(group.map((row) => row.baseToken.toLowerCase()));
    if (contracts.size <= 1) continue;

    const canonical = canonicalTokensBySymbol.get(symbol)?.toLowerCase();
    for (const row of group) {
      if (!canonical || row.baseToken.toLowerCase() !== canonical) {
        symbolRejected.add(row.pairAddress.toLowerCase());
      }
    }
  }

  result = result.map((snapshot) =>
    symbolRejected.has(snapshot.pairAddress.toLowerCase())
      ? reject(snapshot, "duplicate_symbol_contract")
      : snapshot,
  );

  const marketGroups = new Map<string, NormalizedMarketSnapshot[]>();
  for (const snapshot of result) {
    const key = `${snapshot.baseToken.toLowerCase()}:${snapshot.quoteToken.toLowerCase()}`;
    const group = marketGroups.get(key) ?? [];
    group.push(snapshot);
    marketGroups.set(key, group);
  }

  const secondaryPools = new Set<string>();
  for (const group of marketGroups.values()) {
    if (group.length <= 1) continue;
    const ordered = [...group].sort(
      (left, right) => (right.liquidityUsd ?? 0) - (left.liquidityUsd ?? 0),
    );
    for (const row of ordered.slice(1)) {
      secondaryPools.add(row.pairAddress.toLowerCase());
    }
  }

  return result.map((snapshot) =>
    secondaryPools.has(snapshot.pairAddress.toLowerCase())
      ? reject(snapshot, "secondary_pool")
      : snapshot,
  );
}
