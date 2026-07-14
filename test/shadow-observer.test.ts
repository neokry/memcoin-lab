import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "viem";
import {
  ShadowObserverStrategy,
  validateFrozenCollectorCompatibility,
} from "../src/strategies/shadow-observer.js";
import type { InternalEvent } from "../src/engine/events.js";

const PAIR = getAddress("0x0000000000000000000000000000000000000010");
const TOKEN = getAddress("0x0000000000000000000000000000000000000020");
const QUOTE = getAddress("0x0000000000000000000000000000000000000030");
const PROTOCOL_SHA256 = "ab".repeat(32);

test("requires runtime scanner thresholds to equal the frozen denominator policy", () => {
  const policy = {
    id: "test-policy",
    lookbackKey: "m5",
    minimumActivityCount: 1,
    minimumBuyFlowShareBps: null,
    minimumLiquidityUsd: 10_000,
    maximumFdvLiquidityRatio: 100,
    requiredQuoteAddress: QUOTE,
  };
  assert.equal(validateFrozenCollectorCompatibility(policy, {
    minLiquidityUsd: 10_000,
    maxFdvLiquidityRatio: 100,
  }).id, policy.id);
  assert.throws(() => validateFrozenCollectorCompatibility(policy, {
    minLiquidityUsd: 20_000,
    maxFdvLiquidityRatio: 100,
  }), /does not match frozen policy/u);
  assert.throws(() => validateFrozenCollectorCompatibility(policy, {
    minLiquidityUsd: 10_000,
    maxFdvLiquidityRatio: 50,
  }), /does not match frozen policy/u);
});

function market(sequence: number, observedAt: number, eligible = true): InternalEvent {
  return {
    type: "market.snapshot",
    sequence,
    observedAt,
    payload: {
      observedAt,
      pairAddress: PAIR,
      baseToken: TOKEN,
      quoteToken: QUOTE,
      baseSymbol: "MEME",
      quoteSymbol: "WETH",
      priceUsd: 0.01,
      liquidityUsd: 50_000,
      fdv: 500_000,
      marketCap: null,
      volumeM5: 5_000,
      volumeH1: 10_000,
      volumeH6: 20_000,
      volumeH24: 40_000,
      buysM5: 20,
      sellsM5: 10,
      buysH1: 40,
      sellsH1: 20,
      buysH6: 80,
      sellsH6: 40,
      buysH24: 160,
      sellsH24: 80,
      pairCreatedAt: observedAt - 60_000,
      fdvLiquidityRatio: 10,
      eligible,
      rejectReasons: eligible ? [] : ["low_liquidity"],
    },
  };
}

function state(sequence: number, observedAt: number): InternalEvent {
  return {
    type: "pool.state",
    sequence,
    observedAt,
    payload: {
      observedAt,
      blockNumber: 7_000_000,
      pairAddress: PAIR,
      ammVersion: "v2",
      reserve0: "1000",
      reserve1: "2000",
      sqrtPriceX96: null,
      tick: null,
      activeLiquidity: null,
    },
  };
}

test("records same-cycle market and pool state without creating trade actions", () => {
  const strategy = new ShadowObserverStrategy(PROTOCOL_SHA256);
  strategy.syncState();
  assert.deepEqual(strategy.processEvent(market(1, 1_000)), []);
  const actions = strategy.processEvent(state(2, 1_000));
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.type, "record");
  assert.equal(actions[0]?.strategy, "shadow-observer");
  if (actions[0]?.type !== "record") throw new Error("Expected record action");
  assert.deepEqual(actions[0].payload.value, {
    schemaVersion: 1,
    status: "pending_exact_replay",
    confirmatoryEligible: true,
    protocolSha256: PROTOCOL_SHA256,
    policyId: null,
    candidateKey: `shadow:v1:${TOKEN.toLowerCase()}:${PAIR.toLowerCase()}:7000000:1000`,
    observedAt: 1_000,
    blockNumber: 7_000_000,
    pairAddress: PAIR,
    tokenAddress: TOKEN,
    quoteAddress: QUOTE,
    ammVersion: "v2",
    eligible: true,
    rejectReasons: [],
    priceUsd: 0.01,
    liquidityUsd: 50_000,
    fdv: 500_000,
    fdvLiquidityRatio: 10,
    volumeM5: 5_000,
    buysM5: 20,
    sellsM5: 10,
    reserve0: "1000",
    reserve1: "2000",
    sqrtPriceX96: null,
    tick: null,
    activeLiquidity: null,
  });
});

test("fails closed when event and payload observation times diverge", () => {
  const strategy = new ShadowObserverStrategy(PROTOCOL_SHA256);
  const marketEvent = market(1, 1_000);
  assert.throws(() => strategy.processEvent({ ...marketEvent, observedAt: 999 }), /times do not match/u);
  strategy.processEvent(marketEvent);
  const stateEvent = state(2, 1_000);
  assert.throws(() => strategy.processEvent({ ...stateEvent, observedAt: 999 }), /times do not match/u);
});

test("records only frozen-policy matches inside the confirmatory window", () => {
  const strategy = new ShadowObserverStrategy({
    protocolSha256: PROTOCOL_SHA256,
    testWindow: { start: 1_000, end: 2_000 },
    policy: {
      id: "m5-positive-flow-v1",
      lookbackKey: "m5",
      minimumActivityCount: 1,
      minimumBuyFlowShareBps: 5_000,
      minimumLiquidityUsd: 10_000,
      maximumFdvLiquidityRatio: 100,
      requiredQuoteAddress: QUOTE,
    },
  });
  strategy.processEvent(market(1, 999));
  assert.deepEqual(strategy.processEvent(state(2, 999)), []);

  const weak = market(3, 1_100);
  if (weak.type !== "market.snapshot") throw new Error("Expected market snapshot");
  strategy.processEvent({
    ...weak,
    payload: { ...weak.payload, buysM5: 1, sellsM5: 2 },
  });
  assert.deepEqual(strategy.processEvent(state(4, 1_100)), []);

  strategy.processEvent(market(5, 1_200));
  const action = strategy.processEvent(state(6, 1_200))[0];
  assert.equal(action?.type, "record");
  if (action?.type !== "record") throw new Error("Expected record action");
  assert.equal((action.payload.value as Record<string, unknown>).policyId, "m5-positive-flow-v1");
});

test("marks missing and invalid frozen protocol hashes as exploratory", () => {
  for (const protocolSha256 of [
    undefined,
    "not-a-sha256",
    PROTOCOL_SHA256.toUpperCase(),
  ] as const) {
    const strategy = new ShadowObserverStrategy(protocolSha256);
    strategy.processEvent(market(1, 1_000));
    const action = strategy.processEvent(state(2, 1_000))[0];
    assert.equal(action?.type, "record");
    if (action?.type !== "record") throw new Error("Expected record action");
    const value = action.payload.value as Record<string, unknown>;
    assert.equal(value.status, "exploratory_unfrozen_protocol");
    assert.equal(value.confirmatoryEligible, false);
    assert.equal(value.protocolSha256, null);
  }
});

test("records only the first same-cycle observation in each eligible episode", () => {
  const strategy = new ShadowObserverStrategy();
  strategy.syncState();
  assert.deepEqual(strategy.processEvent(state(1, 1_000)), []);
  strategy.processEvent(market(2, 1_000));
  assert.deepEqual(strategy.processEvent(state(3, 1_001)), []);
  assert.equal(strategy.processEvent(state(4, 1_000)).length, 1);

  strategy.processEvent(market(5, 2_000));
  assert.deepEqual(strategy.processEvent(state(6, 2_000)), []);

  strategy.processEvent(market(7, 3_000, false));
  assert.deepEqual(strategy.processEvent(state(8, 3_000)), []);
  strategy.processEvent(market(9, 4_000));
  assert.equal(strategy.processEvent(state(10, 4_000)).length, 1);
});
