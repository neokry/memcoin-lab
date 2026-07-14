import type { Config } from "../config.js";
import type { NormalizedMarketSnapshot } from "../types.js";

export type PoolTier = "hot" | "warm" | "cold" | "archived";

export interface PoolScheduleState {
  tier: PoolTier;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextDueAt: number;
  consecutiveInactive: number;
}

export interface PoolScheduleUpdate extends PoolScheduleState {
  lastMarketActivityAt: number | null;
}

type SchedulerConfig = Pick<
  Config,
  | "hotPoolIntervalMs"
  | "warmPoolIntervalMs"
  | "coldPoolIntervalMs"
  | "archivedPoolIntervalMs"
  | "archiveAfterInactiveObservations"
>;

export interface PoolObservation {
  observedAt: number;
  market: NormalizedMarketSnapshot | null;
  hasOnchainLiquidity: boolean | null;
  successful: boolean;
}

function intervalFor(tier: PoolTier, config: SchedulerConfig): number {
  switch (tier) {
    case "hot":
      return config.hotPoolIntervalMs;
    case "warm":
      return config.warmPoolIntervalMs;
    case "cold":
      return config.coldPoolIntervalMs;
    case "archived":
      return config.archivedPoolIntervalMs;
  }
}

function hasActivity(
  market: NormalizedMarketSnapshot,
  period: "m5" | "h1",
): boolean {
  if (period === "m5") {
    return market.volumeM5 > 0 || market.buysM5 + market.sellsM5 > 0;
  }
  return market.volumeH1 > 0 || market.buysH1 + market.sellsH1 > 0;
}

export function scheduleAfterObservation(
  previous: PoolScheduleState,
  observation: PoolObservation,
  config: SchedulerConfig,
): PoolScheduleUpdate {
  if (!observation.successful) {
    return {
      ...previous,
      lastAttemptAt: observation.observedAt,
      nextDueAt: observation.observedAt + intervalFor(previous.tier, config),
      lastMarketActivityAt: null,
    };
  }

  const market = observation.market;
  const hot = market !== null && market.eligible;
  const warm = market !== null && market.eligible && hasActivity(market, "h1");
  const active = hot || warm;
  const indexedLiquidity = (market?.liquidityUsd ?? 0) > 0;
  const definitelyInactive =
    !active && !indexedLiquidity && observation.hasOnchainLiquidity === false;
  const consecutiveInactive = definitelyInactive
    ? previous.consecutiveInactive + 1
    : 0;

  let tier: PoolTier;
  if (hot) {
    tier = "hot";
  } else if (warm) {
    tier = "warm";
  } else if (market === null && previous.lastSuccessAt === null) {
    // A newly discovered pool can exist onchain before an indexer exposes it.
    tier = "hot";
  } else if (market === null && observation.hasOnchainLiquidity === true) {
    // Keep liquid-but-unindexed pools visible without polling them every cycle.
    tier = "warm";
  } else if (
    definitelyInactive &&
    consecutiveInactive >= config.archiveAfterInactiveObservations
  ) {
    tier = "archived";
  } else if (
    market === null &&
    consecutiveInactive > 0 &&
    consecutiveInactive < config.archiveAfterInactiveObservations
  ) {
    // Give new pools time to be indexed before reducing their polling cadence.
    tier = "hot";
  } else {
    tier = "cold";
  }

  return {
    tier,
    lastAttemptAt: observation.observedAt,
    lastSuccessAt: observation.observedAt,
    lastMarketActivityAt: active ? observation.observedAt : null,
    nextDueAt: observation.observedAt + intervalFor(tier, config),
    consecutiveInactive,
  };
}

export function hasPoolLiquidity(input: {
  reserve0: string | null;
  reserve1: string | null;
  activeLiquidity: string | null;
}): boolean {
  if (input.reserve0 !== null || input.reserve1 !== null) {
    return BigInt(input.reserve0 ?? "0") > 0n && BigInt(input.reserve1 ?? "0") > 0n;
  }
  return BigInt(input.activeLiquidity ?? "0") > 0n;
}
