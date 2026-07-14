import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDirectionalGateProfile,
  passesDirectionalGate,
  type DirectionalRegimeSelectionRow,
  type GateCandidatesConfig,
  type GateProfile,
} from "../src/research/select-directional-regime-development.js";

const PROFILE: GateProfile = {
  id: "fixture",
  minimumLeaderBuyFlowRaw: "100",
  minimumLeaderMarketBuyShareBps: 2000,
  minimumLeaderToSecondBuyFlowBps: 12500,
  minimumMarketBuyShareBps: 5500,
  minimumLeaderPersistenceEpochs: 2,
  minimumShortBuyShareBps: 6500,
  minimumShortSwaps: 10,
  minimumShortRecipients: 5,
  maximumRecencyBlocks: 3,
  minimumBuyRateAccelerationBps: 11000,
  allowZeroBaselineBuyFlow: true,
};

test("enforces frozen spacing, token reuse, and exact rank-two controls without fallthrough", () => {
  const rows = [
    ...epoch(100, address(1), address(2)),
    ...epoch(300, address(3), address(4)),
    ...epoch(600, address(5), address(6)),
    ...epoch(1200, address(1), address(7)),
    signalRow(1800, address(8), 1),
  ];
  const result = evaluateDirectionalGateProfile(rows, PROFILE, config());
  assert.deepEqual(result.summary, {
    id: "fixture",
    developmentEpochs: 5,
    gatePassingEpochs: 5,
    missingControl: 1,
    spacingSkipped: 1,
    reuseSkipped: 1,
    emittedPairs: 2,
    earliestDecisionBlock: 100,
    latestDecisionBlock: 600,
  });
  assert.deepEqual(result.pairs.map((pair) => pair.decisionBlock), [100, 600]);
  assert.deepEqual(result.pairs[0]?.members.map((member) => member.role), [
    "signal",
    "same_epoch_rank_two_control",
  ]);
  assert.equal(result.pairs[0]?.featureCutoffBlock, 99);
  assert.equal(result.pairs[0]?.entryBlock, 100);
});

test("applies every directional gate boundary and handles zero baseline explicitly", () => {
  const row = signalRow(100, address(10), 1);
  assert.equal(passesDirectionalGate(row, PROFILE), true);
  assert.equal(passesDirectionalGate({ ...row, short_buy_quote_raw: "99" }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, leader_market_buy_share_bps: 1999 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, leader_to_second_buy_flow_bps: 12499 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, market_buy_share_bps: 5499 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, leader_persistence_epochs: 1 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, short_buy_share_bps: 6499 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, short_swaps: 9 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, short_recipients: 4 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, recency_blocks: 4 }, PROFILE), false);
  assert.equal(passesDirectionalGate({ ...row, buy_rate_acceleration_bps: 10999 }, PROFILE), false);
  assert.equal(passesDirectionalGate({
    ...row,
    baseline_buy_quote_raw: "0",
    buy_rate_acceleration_bps: null,
  }, PROFILE), true);
  assert.equal(passesDirectionalGate({
    ...row,
    baseline_buy_quote_raw: "0",
    buy_rate_acceleration_bps: null,
  }, { ...PROFILE, allowZeroBaselineBuyFlow: false }), false);
});

function config(): GateCandidatesConfig {
  return {
    schemaVersion: 1,
    chainId: 4663,
    featureFoundation: {
      configurationPath: "config.json",
      configurationSha256: "0".repeat(64),
      builderSourcePath: "builder.ts",
      builderSourceSha256: "0".repeat(64),
      activityDatabaseSha256: "0".repeat(64),
    },
    chronology: {
      developmentStartBlock: 0,
      developmentEndBlock: 2000,
      heldOutEmbargoBlocks: 500,
      firstHeldOutDecisionBlock: 2501,
      lastAvailableDecisionBlock: 3000,
      forbidHeldOutFeatureFeasibilityInspection: true,
      forbidAnyOutcomeOrReturnInput: true,
    },
    casePolicy: {
      signalMemberRank: 1,
      sameEpochControlRank: 2,
      minimumDecisionSpacingBlocks: 500,
      permanentTokenReuseBan: true,
      maximumDevelopmentSignals: 150,
      minimumDevelopmentSignalsForEligibility: 1,
      maximumSignalsPerEpoch: 1,
      forbidThresholdInterpolation: true,
      forbidRankFallthrough: true,
    },
    profiles: [PROFILE],
  };
}

function epoch(block: number, signalToken: string, controlToken: string): DirectionalRegimeSelectionRow[] {
  return [signalRow(block, signalToken, 1), signalRow(block, controlToken, 2)];
}

function signalRow(block: number, token: string, rank: 1 | 2): DirectionalRegimeSelectionRow {
  return {
    decision_block: block,
    market_buy_share_bps: 5500,
    leader_market_buy_share_bps: 2000,
    leader_to_second_buy_flow_bps: 12500,
    leader_persistence_epochs: 2,
    rank,
    pool_address: address(Number(BigInt(token) + 1000n)),
    token_address: token,
    amm_version: "v3",
    created_block: 1,
    first_swap_block: 10,
    launch_age_blocks: block - 10,
    recency_blocks: 3,
    short_swaps: 10,
    short_buys: 8,
    short_sells: 2,
    short_recipients: 5,
    short_buy_quote_raw: "100",
    short_sell_quote_raw: "20",
    short_net_quote_raw: "80",
    short_buy_share_bps: 6500,
    short_market_buy_share_bps: rank === 1 ? 2000 : 1000,
    baseline_swaps: 5,
    baseline_buys: 3,
    baseline_sells: 2,
    baseline_recipients: 3,
    baseline_buy_quote_raw: "50",
    baseline_sell_quote_raw: "20",
    buy_rate_acceleration_bps: 11000,
    route_count: 1,
  };
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
