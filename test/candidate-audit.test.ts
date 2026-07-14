import assert from "node:assert/strict";
import test from "node:test";
import { RESEARCH_REFERENCES } from "../src/constants.js";
import { CandidateAuditStrategy } from "../src/strategies/candidate-audit.js";
import type { MarketSnapshotEvent } from "../src/engine/events.js";
import type { NormalizedMarketSnapshot } from "../src/types.js";

function event(eligible: boolean): MarketSnapshotEvent {
  const reference = RESEARCH_REFERENCES[0];
  const snapshot: NormalizedMarketSnapshot = {
    observedAt: 1_000,
    pairAddress: reference.pool,
    baseToken: reference.token,
    quoteToken: reference.token1,
    baseSymbol: reference.symbol,
    quoteSymbol: "WETH",
    priceUsd: 1,
    liquidityUsd: 100_000,
    fdv: 1_000_000,
    marketCap: 1_000_000,
    volumeM5: 1,
    volumeH1: 1,
    volumeH6: 1,
    volumeH24: 1,
    buysM5: 1,
    sellsM5: 0,
    buysH1: 1,
    sellsH1: 0,
    buysH6: 1,
    sellsH6: 0,
    buysH24: 1,
    sellsH24: 0,
    pairCreatedAt: 0,
    fdvLiquidityRatio: 10,
    eligible,
    rejectReasons: eligible ? [] : ["fixture"],
  };
  return { type: "market.snapshot", sequence: 1, observedAt: 1_000, payload: snapshot };
}

test("records eligible markets without creating trade actions", async () => {
  const strategy = new CandidateAuditStrategy();
  const actions = await strategy.processEvent(event(true));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.type, "record");
});

test("ignores rejected market snapshots", async () => {
  const strategy = new CandidateAuditStrategy();
  const actions = await strategy.processEvent(event(false));
  assert.deepEqual(actions, []);
});
