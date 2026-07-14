import assert from "node:assert/strict";
import test from "node:test";
import type { Config } from "../src/config.js";
import { ResearchDb } from "../src/db.js";
import { FACTORIES, RESEARCH_REFERENCES } from "../src/constants.js";
import {
  hasPoolLiquidity,
  scheduleAfterObservation,
  type PoolScheduleState,
} from "../src/scanner/scheduler.js";
import type { NormalizedMarketSnapshot } from "../src/types.js";

const config: Pick<
  Config,
  | "hotPoolIntervalMs"
  | "warmPoolIntervalMs"
  | "coldPoolIntervalMs"
  | "archivedPoolIntervalMs"
  | "archiveAfterInactiveObservations"
> = {
  hotPoolIntervalMs: 20_000,
  warmPoolIntervalMs: 300_000,
  coldPoolIntervalMs: 3_600_000,
  archivedPoolIntervalMs: 86_400_000,
  archiveAfterInactiveObservations: 3,
};

const initial: PoolScheduleState = {
  tier: "hot",
  lastAttemptAt: null,
  lastSuccessAt: null,
  nextDueAt: 0,
  consecutiveInactive: 0,
};

function market(overrides: Partial<NormalizedMarketSnapshot> = {}): NormalizedMarketSnapshot {
  const reference = RESEARCH_REFERENCES[0];
  return {
    observedAt: 1_000,
    pairAddress: reference.pool,
    baseToken: reference.token,
    quoteToken: reference.token1,
    baseSymbol: reference.symbol,
    quoteSymbol: "USD",
    priceUsd: 1,
    liquidityUsd: 20_000,
    fdv: 100_000,
    marketCap: 100_000,
    volumeM5: 0,
    volumeH1: 0,
    volumeH6: 0,
    volumeH24: 0,
    buysM5: 0,
    sellsM5: 0,
    buysH1: 0,
    sellsH1: 0,
    buysH6: 0,
    sellsH6: 0,
    buysH24: 0,
    sellsH24: 0,
    pairCreatedAt: 0,
    fdvLiquidityRatio: 5,
    eligible: false,
    rejectReasons: ["fixture"],
    ...overrides,
  };
}

test("eligibility keeps pools hot while activity alone cannot bypass hard filters", () => {
  const eligible = scheduleAfterObservation(
    initial,
    { observedAt: 1_000, market: market({ eligible: true }), hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(eligible.tier, "hot");
  assert.equal(eligible.nextDueAt, 21_000);

  const ineligibleActivity = scheduleAfterObservation(
    initial,
    { observedAt: 1_000, market: market({ buysM5: 1 }), hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(ineligibleActivity.tier, "cold");
  assert.equal(ineligibleActivity.nextDueAt, 3_601_000);
});

test("ineligible hourly activity and inactive liquid pools are cold", () => {
  const ineligibleActivity = scheduleAfterObservation(
    initial,
    { observedAt: 1_000, market: market({ volumeH1: 1 }), hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(ineligibleActivity.tier, "cold");
  assert.equal(ineligibleActivity.nextDueAt, 3_601_000);

  const cold = scheduleAfterObservation(
    initial,
    { observedAt: 1_000, market: market(), hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(cold.tier, "cold");
  assert.equal(cold.nextDueAt, 3_601_000);

  const stillCold = scheduleAfterObservation(
    { ...initial, consecutiveInactive: 10 },
    { observedAt: 2_000, market: market(), hasOnchainLiquidity: false, successful: true },
    config,
  );
  assert.equal(stillCold.tier, "cold", "indexed liquidity prevents false archival");
  assert.equal(stillCold.consecutiveInactive, 0);
});

test("unindexed pools get a hot grace period then archive after repeated proof of inactivity", () => {
  let state = initial;
  for (let count = 1; count <= 3; count++) {
    const update = scheduleAfterObservation(
      state,
      { observedAt: count * 1_000, market: null, hasOnchainLiquidity: false, successful: true },
      config,
    );
    assert.equal(update.tier, count < 3 ? "hot" : "archived");
    state = update;
  }
  assert.equal(state.nextDueAt, 86_403_000);
});

test("liquid pools stay visible while waiting for indexer coverage", () => {
  const first = scheduleAfterObservation(
    initial,
    { observedAt: 1_000, market: null, hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(first.tier, "hot");

  const next = scheduleAfterObservation(
    first,
    { observedAt: 21_000, market: null, hasOnchainLiquidity: true, successful: true },
    config,
  );
  assert.equal(next.tier, "warm");
  assert.equal(next.nextDueAt, 321_000);
});

test("failed observations retain tier and retry on that tier's cadence", () => {
  const previous = { ...initial, tier: "warm" as const, consecutiveInactive: 2 };
  const result = scheduleAfterObservation(
    previous,
    { observedAt: 1_000, market: null, hasOnchainLiquidity: null, successful: false },
    config,
  );
  assert.equal(result.tier, "warm");
  assert.equal(result.consecutiveInactive, 2);
  assert.equal(result.nextDueAt, 301_000);
});

test("pool liquidity recognizes V2 reserves and V3 active liquidity", () => {
  assert.equal(hasPoolLiquidity({ reserve0: "1", reserve1: "2", activeLiquidity: null }), true);
  assert.equal(hasPoolLiquidity({ reserve0: "1", reserve1: "0", activeLiquidity: null }), false);
  assert.equal(hasPoolLiquidity({ reserve0: null, reserve1: null, activeLiquidity: "1" }), true);
});

test("database persists schedules and only returns due pools", () => {
  const db = new ResearchDb(":memory:");
  const reference = RESEARCH_REFERENCES[0];
  try {
    db.upsertPool(
      {
        address: reference.pool,
        factoryAddress: FACTORIES[reference.version],
        ammVersion: reference.version,
        token0: reference.token0,
        token1: reference.token1,
        feeBps: reference.feeBps,
        createdBlock: null,
        createdTxHash: null,
        source: "research_seed",
      },
      1_000,
    );
    assert.equal(db.listDuePools(1_000).length, 1);
    const update = scheduleAfterObservation(
      db.getPoolSchedule(reference.pool),
      { observedAt: 1_000, market: market({ eligible: true }), hasOnchainLiquidity: true, successful: true },
      config,
    );
    db.updatePoolSchedule(reference.pool, update);
    assert.equal(db.listDuePools(20_999).length, 0);
    assert.equal(db.listDuePools(21_000).length, 1);
    assert.equal(db.getPoolSchedule(reference.pool).tier, "hot");
  } finally {
    db.close();
  }
});
