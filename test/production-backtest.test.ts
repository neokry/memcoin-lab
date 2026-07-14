import assert from "node:assert/strict";
import test from "node:test";
import {
  LEADER_ONLY_BASELINE,
  NO_TRADE_BASELINE,
  assignChronologicalSplit,
  randomEligibleBaseline,
  runBacktestComparisons,
  runProductionBacktest,
  type ProductionBacktestConfig,
  type ProductionCandidate,
} from "../src/backtest/production.js";

const USD = 100_000_000;
const SPLITS = {
  train: { startAt: 0, endAt: 1_000 },
  validation: { startAt: 1_100, endAt: 2_000 },
  test: { startAt: 2_100, endAt: 3_000 },
  embargoMs: 100,
} as const;

const CONFIG: ProductionBacktestConfig = {
  initialCashUsdE8: String(300 * USD),
  maxExposureUsdE8: String(200 * USD),
  maxConcurrentPositions: 2,
  minimumEntryFillBps: 8_000,
  maximumObservationLatencyMs: 50,
  targetReturnBps: 10_000,
  stopReturnBps: -5_000,
  requiredRiskKeys: ["holders", "liquidity"],
  vetoUnknownRisk: true,
  splits: SPLITS,
  policy: { label: "production", mode: "eligible" },
  bootstrapIterations: 200,
  bootstrapConfidenceBps: 9_000,
  bootstrapSeed: 42,
};

function candidate(id: string, decisionAt: number, overrides: Partial<ProductionCandidate> = {}): ProductionCandidate {
  const decisionBlock = decisionAt + 1;
  return {
    id,
    tokenAddress: `token-${id}`,
    poolAddress: `pool-${id}`,
    signalAt: decisionAt - 10,
    signalBlock: decisionBlock - 1,
    decisionAt,
    decisionBlock,
    observationLatencyMs: 10,
    leaderRegime: { at: decisionAt, blockNumber: decisionBlock, active: true, isLeader: true },
    requestedUsdE8: String(100 * USD),
    entry: { at: decisionAt + 1, blockNumber: decisionBlock + 1, accepted: true, fillBps: 10_000, costUsdE8: String(100 * USD), failureReason: null },
    exitObservations: [
      { at: decisionAt + 10, blockNumber: decisionBlock + 10, kind: "valuation", executable: true, proceedsUsdE8: String(210 * USD), failureReason: null },
      { at: decisionAt + 20, blockNumber: decisionBlock + 20, kind: "horizon", executable: true, proceedsUsdE8: String(20 * USD), failureReason: null },
    ],
    riskEvidence: [
      { key: "holders", status: "pass", at: decisionAt, blockNumber: decisionBlock },
      { key: "liquidity", status: "pass", at: decisionAt, blockNumber: decisionBlock },
    ],
    ...overrides,
  };
}

test("assigns explicit chronological splits and excludes embargo observations", () => {
  assert.equal(assignChronologicalSplit(999, SPLITS), "train");
  assert.equal(assignChronologicalSplit(1_000, SPLITS), "embargo");
  assert.equal(assignChronologicalSplit(1_100, SPLITS), "validation");
  assert.equal(assignChronologicalSplit(2_050, SPLITS), "embargo");
  assert.equal(assignChronologicalSplit(3_000, SPLITS), "outside");

  const report = runProductionBacktest([candidate("train", 500), candidate("gap", 1_050)], CONFIG);
  assert.equal(report.embargoedCandidateCount, 1);
  assert.equal(report.splits.train.statistics.candidateCount, 1);
});

test("resolves the first chronological target before a later stop", () => {
  const report = runProductionBacktest([candidate("ordered", 500)], CONFIG);
  const trade = report.splits.train.trades[0];
  assert.equal(trade?.exitKind, "target");
  assert.equal(trade?.returnBps, 11_000);
  assert.equal(report.splits.train.statistics.totalPnlUsdE8, String(110 * USD));
  assert.equal(report.splits.train.statistics.targetHitCount, 1);
});

test("treats a failed exit as total loss and reports deterministic statistics", () => {
  const failed = candidate("failed", 500, {
    exitObservations: [{ at: 520, blockNumber: 522, kind: "horizon", executable: false, proceedsUsdE8: null, failureReason: "sell_reverted" }],
  });
  const first = runProductionBacktest([failed], CONFIG);
  const second = runProductionBacktest([failed], CONFIG);
  const trade = first.splits.train.trades[0];
  assert.equal(trade?.exitKind, "failed_exit");
  assert.equal(trade?.returnBps, -10_000);
  assert.equal(trade?.proceedsUsdE8, "0");
  assert.equal(first.splits.train.statistics.exitFailureRateBps, 10_000);
  assert.equal(first.splits.train.statistics.maxDrawdownBps, -3_333);
  assert.deepEqual(first.splits.train.statistics.meanReturnBootstrap, second.splits.train.statistics.meanReturnBootstrap);
});

test("enforces risk, token deduplication, pending concurrency, fill, and cash constraints", () => {
  const duplicate = candidate("duplicate", 505, { tokenAddress: "token-open" });
  const rows = [
    candidate("risk", 450, { riskEvidence: [{ key: "holders", status: "veto", at: 450, blockNumber: 451 }, { key: "liquidity", status: "pass", at: 450, blockNumber: 451 }] }),
    candidate("open", 500, { tokenAddress: "token-open", entry: { at: 550, blockNumber: 551, accepted: true, fillBps: 10_000, costUsdE8: String(100 * USD), failureReason: null }, exitObservations: [{ at: 700, blockNumber: 701, kind: "horizon", executable: true, proceedsUsdE8: String(100 * USD), failureReason: null }] }),
    duplicate,
    candidate("second", 510, { entry: { at: 560, blockNumber: 561, accepted: true, fillBps: 7_999, costUsdE8: String(80 * USD), failureReason: null }, exitObservations: [{ at: 600, blockNumber: 601, kind: "horizon", executable: true, proceedsUsdE8: String(100 * USD), failureReason: null }] }),
    candidate("capacity", 515),
  ];
  const report = runProductionBacktest(rows, { ...CONFIG, maxConcurrentPositions: 2 });
  const reasons = Object.fromEntries(report.splits.train.decisions.map((decision) => [decision.candidateId, decision.reason]));
  assert.equal(reasons.risk, "risk_veto");
  assert.equal(reasons.duplicate, "duplicate_token");
  assert.equal(reasons.second, "entry_below_minimum_fill");
  assert.equal(reasons.capacity, "max_concurrent_positions");
  assert.equal(report.splits.train.statistics.attemptedEntryCount, 2);
  assert.equal(report.splits.train.statistics.tradeCount, 1);
});

test("enforces cash and exposure independently and resets capital between splits", () => {
  const expensive = candidate("expensive", 500, { requestedUsdE8: String(250 * USD), entry: { at: 501, blockNumber: 502, accepted: true, fillBps: 10_000, costUsdE8: String(250 * USD), failureReason: null } });
  const priorLoss = candidate("prior-loss", 450, { exitObservations: [{ at: 470, blockNumber: 471, kind: "horizon", executable: false, proceedsUsdE8: null, failureReason: "dead" }] });
  const cashReport = runProductionBacktest([priorLoss, expensive], { ...CONFIG, maxExposureUsdE8: String(300 * USD) });
  assert.equal(cashReport.splits.train.decisions.find((decision) => decision.candidateId === "expensive")?.reason, "cash_constraint");

  const exposureReport = runProductionBacktest([expensive], CONFIG);
  assert.equal(exposureReport.splits.train.decisions[0]?.reason, "exposure_constraint");

  const trainLoss = candidate("train-loss", 500, { exitObservations: [{ at: 520, blockNumber: 521, kind: "horizon", executable: false, proceedsUsdE8: null, failureReason: "dead" }] });
  const validationTrade = candidate("validation-trade", 1_500, { requestedUsdE8: String(300 * USD), entry: { at: 1_501, blockNumber: 1_502, accepted: true, fillBps: 10_000, costUsdE8: String(300 * USD), failureReason: null } });
  const isolated = runProductionBacktest([trainLoss, validationTrade], { ...CONFIG, maxExposureUsdE8: String(300 * USD) });
  assert.equal(isolated.splits.train.statistics.totalReturnBps, -3_333);
  assert.equal(isolated.splits.validation.statistics.tradeCount, 1);
});

test("rejects future decision evidence instead of silently introducing lookahead", () => {
  const row = candidate("future-risk", 500, {
    riskEvidence: [
      { key: "holders", status: "pass", at: 501, blockNumber: 502 },
      { key: "liquidity", status: "pass", at: 500, blockNumber: 501 },
    ],
  });
  assert.throws(() => runProductionBacktest([row], CONFIG), /lookahead/);
});

test("runs isolated labeled baselines with stable random eligibility", () => {
  const rows = [candidate("a", 500), candidate("b", 510, { leaderRegime: { at: 510, blockNumber: 511, active: true, isLeader: false } })];
  const { policy: _policy, ...shared } = CONFIG;
  const policies = [NO_TRADE_BASELINE, LEADER_ONLY_BASELINE, randomEligibleBaseline(7, 5_000)];
  const first = runBacktestComparisons(rows, shared, policies);
  const second = runBacktestComparisons(rows, shared, policies);
  assert.equal(first["no-trade"]?.splits.train.statistics.tradeCount, 0);
  assert.equal(first["leader-only"]?.splits.train.statistics.tradeCount, 1);
  assert.deepEqual(first[policies[2]?.label ?? ""], second[policies[2]?.label ?? ""]);
  assert.equal(runProductionBacktest(rows, CONFIG).policyLabel, "production");
});
