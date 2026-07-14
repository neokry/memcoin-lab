import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeDevelopmentArtifacts,
  DEVELOPMENT_ANALYSIS_LABEL,
  parseDevelopmentAnalysisConfig,
  type DevelopmentAnalysisConfig,
} from "../src/research/analyze-development.js";

const POOL = "0x0000000000000000000000000000000000000001";
const TOKEN = "0x0000000000000000000000000000000000000002";
const QUOTE = "0x0000000000000000000000000000000000000003";
const NOTIONAL = 100_000_000n;

interface FixtureRow {
  readonly caseId: string;
  readonly decisionAt: number;
  readonly activityCount?: number;
  readonly holderStatus?: "pass" | "veto" | "unknown";
  readonly liquidityStatus?: "pass" | "veto" | "unknown";
  readonly entryStatus?: string;
  readonly roundTripLossBps?: number | null;
  readonly returnBps: number | null;
}

test("keeps policy, holder, liquidity, and execution vetoes as zero-return denominator rows", () => {
  const fixture = artifacts([
    row("trade", 1_000, 1_000),
    { ...row("policy-veto", 2_000, 90_000), activityCount: 0 },
    { ...row("holder-veto", 3_000, 90_000), holderStatus: "veto" },
    { ...row("liquidity-veto", 4_000, 90_000), liquidityStatus: "veto" },
    { ...row("execution-veto", 5_000, 90_000), roundTripLossBps: 301 },
  ]);
  const report = analyzeDevelopmentArtifacts({ ...fixture, config: config(5) });
  const metrics = report.evaluations[0]!.pooled;

  assert.equal(metrics.denominatorCount, 5);
  assert.equal(metrics.resolvedCount, 5);
  assert.equal(metrics.resolvedTradeCount, 1);
  assert.equal(metrics.resolvedNoTradeCount, 4);
  assert.equal(metrics.statusCounts.resolved_trade, 1);
  assert.equal(metrics.statusCounts.no_trade_policy_veto, 1);
  assert.equal(metrics.statusCounts.no_trade_holder_veto, 1);
  assert.equal(metrics.statusCounts.no_trade_liquidity_veto, 1);
  assert.equal(metrics.statusCounts.no_trade_execution_veto, 1);
  assert.equal(metrics.meanNetReturnBps, 200);
  assert.equal(metrics.medianNetReturnBps, 0);
  assert.equal(metrics.totalNetPnlUsdE8, "10000000");
});

test("retains genuine extreme returns and reports leave-largest-winner-out robustness", () => {
  const fixture = artifacts([
    row("extreme-loss", 1_000, -12_000),
    row("ordinary-win", 2_000, 1_000),
    row("largest-win", 3_000, 50_000),
  ]);
  const first = analyzeDevelopmentArtifacts({ ...fixture, config: config(3) });
  const second = analyzeDevelopmentArtifacts({ ...fixture, config: config(3) });
  const metrics = first.evaluations[0]!.pooled;

  assert.equal(metrics.minimumNetReturnBps, -12_000);
  assert.equal(metrics.maximumNetReturnBps, 50_000);
  assert.equal(metrics.meanNetReturnBps, 13_000);
  assert.equal(metrics.totalNetPnlUsdE8, "390000000");
  assert.equal(metrics.largestWinnerCaseId, "largest-win");
  assert.equal(metrics.leaveLargestWinnerOutMeanNetReturnBps, -5_500);
  assert.equal(metrics.topWinnerContributionToPositivePnl, 0.98039216);
  assert.deepEqual(metrics.meanNetReturnBootstrapCi, second.evaluations[0]!.pooled.meanNetReturnBootstrapCi);
});

test("keeps measurement gaps unresolved and applies unresolved-as-total-loss sensitivity", () => {
  const fixture = artifacts([
    row("resolved", 1_000, 1_000),
    row("missing-measurement", 2_000, null),
  ]);
  const report = analyzeDevelopmentArtifacts({ ...fixture, config: config(2) });
  const metrics = report.evaluations[0]!.pooled;

  assert.equal(metrics.denominatorCount, 2);
  assert.equal(metrics.resolvedCount, 1);
  assert.equal(metrics.unresolvedCount, 1);
  assert.equal(metrics.statusCounts.unresolved_outcome_measurement, 1);
  assert.equal(metrics.meanNetReturnBps, 1_000);
  assert.equal(metrics.unresolvedAsTotalLoss.assumedReturnPerUnresolvedBps, -10_000);
  assert.equal(metrics.unresolvedAsTotalLoss.meanNetReturnBps, -4_500);
  assert.equal(metrics.unresolvedAsTotalLoss.analysisLabel, DEVELOPMENT_ANALYSIS_LABEL);
});

test("rejects cross-artifact identity failures and inconsistent exact return identities", () => {
  const baseline = artifacts([row("identity", 1_000, 1_000)]);

  const wrongBlock = structuredClone(baseline);
  wrongBlock.riskArtifact.assessments[0]!.decisionBlock += 1;
  assert.throws(
    () => analyzeDevelopmentArtifacts({ ...wrongBlock, config: config(1) }),
    /decision block identity mismatch/u,
  );

  const wrongPnl = structuredClone(baseline);
  wrongPnl.afterGasArtifact.outcomes[0]!.netPnlUsdE8 = "1";
  assert.throws(
    () => analyzeDevelopmentArtifacts({ ...wrongPnl, config: config(1) }),
    /net return is inconsistent with exact PnL/u,
  );
});

test("rejects risk evidence recursively when any source block is after the decision", () => {
  const fixture = artifacts([row("future-risk", 1_000, 1_000)]);
  fixture.riskArtifact.assessments[0]!.holderSnapshot.value.provenance = { sourceBlock: 2 };

  assert.throws(
    () => analyzeDevelopmentArtifacts({ ...fixture, config: config(1) }),
    /risk evidence sourceBlock 2 is after decision block 1/u,
  );
});

test("uses development-only output labels and emits an explicit no-candidate result", () => {
  const fixture = artifacts([row("loss", 1_000, -1_000)]);
  const report = analyzeDevelopmentArtifacts({ ...fixture, config: config(1) });

  assert.equal(report.analysisLabel, DEVELOPMENT_ANALYSIS_LABEL);
  assert.equal(report.inputAccounting.analysisLabel, DEVELOPMENT_ANALYSIS_LABEL);
  assert.equal(report.evaluations[0]!.analysisLabel, DEVELOPMENT_ANALYSIS_LABEL);
  assert.equal(report.evaluations[0]!.periods["development-period-1"]!.analysisLabel, DEVELOPMENT_ANALYSIS_LABEL);
  assert.equal(report.selection.status, "no_candidate");
  assert.equal(report.selection.selectedPolicyId, null);
  assert.equal(report.selection.selectedHorizonKey, null);
  assert.equal(report.productionVerdict, "not_applicable_development_only");
});

test("rejects unknown strict-config fields and non-development identifiers", () => {
  assert.throws(
    () => parseDevelopmentAnalysisConfig({ ...config(1), unexpected: true }),
    /unknown field: unexpected/u,
  );
  assert.throws(
    () => parseDevelopmentAnalysisConfig({
      ...config(1),
      periods: [{ id: "test-period", startAt: 0, endAt: 10_000, expectedCount: 1 }],
    }),
    /development-only terminology/u,
  );
});

function row(caseId: string, decisionAt: number, returnBps: number | null): FixtureRow {
  return { caseId, decisionAt, returnBps };
}

function artifacts(rows: readonly FixtureRow[]) {
  const featureArtifact = {
    schemaVersion: 1,
    methodology: { observationWindow: "[decisionAt - lookbackMs, decisionAt)" },
    cases: rows.map((value, index) => ({
      caseId: value.caseId,
      decisionAt: value.decisionAt,
      decisionBlockNumber: index + 1,
      candidatePoolAddress: POOL,
      candidateTokenAddress: TOKEN,
      quoteAddress: QUOTE,
      ammVersion: "v2",
      lookbacks: {
        m5: {
          candidateRankByQuoteFlow: 1,
          candidateIsLeader: true,
          candidate: {
            activityCount: value.activityCount ?? 2,
            buyFlowShareBps: 6_000,
          },
        },
      },
    })),
  };
  const riskArtifact = {
    schemaVersion: 1,
    assessments: rows.map((value, index) => ({
      caseId: value.caseId,
      ammVersion: "v2",
      decisionBlock: index + 1,
      poolAddress: POOL,
      tokenAddress: TOKEN,
      holders: { status: value.holderStatus ?? "pass" },
      liquidity: { status: value.liquidityStatus ?? "pass" },
      holderSnapshot: { sourceBlock: index + 1, value: { provenance: { sourceBlock: index + 1 } } },
    })),
  };
  const entryExecutionArtifact = {
    schemaVersion: 1,
    results: rows.map((value, index) => {
      const status = value.entryStatus ?? "complete";
      const roundTripLossBps = value.roundTripLossBps === undefined ? 200 : value.roundTripLossBps;
      return {
        input: {
          caseId: value.caseId,
          ammVersion: "v2",
          blockNumber: index + 1,
          poolAddress: POOL,
          tokenAddress: TOKEN,
          quoteAddress: QUOTE,
          selection: {
            entryAt: value.decisionAt,
            cohortSplit: "legacy-exposed-period",
            notionalUsdE8: NOTIONAL.toString(),
          },
        },
        status,
        roundTripReturnBps: status === "complete" && roundTripLossBps !== null ? 10_000 - roundTripLossBps : null,
        roundTripLossBps: status === "complete" ? roundTripLossBps : null,
      };
    }),
  };
  const afterGasArtifact = {
    schemaVersion: 1,
    effectiveGasPriceMultiplierBps: 20_000,
    outcomes: rows.map((value) => ({
      entryCaseId: value.caseId,
      split: "legacy-exposed-period",
      horizonKey: "h1",
      targetExitAt: value.decisionAt + 100,
      observedExitAt: value.decisionAt + 110,
      requestedUsdE8: NOTIONAL.toString(),
      entryExecutionStatus: value.entryStatus ?? "complete",
      netPnlUsdE8: value.returnBps === null ? null : (BigInt(value.returnBps) * NOTIONAL / 10_000n).toString(),
      netReturnBps: value.returnBps,
    })),
  };
  return { featureArtifact, riskArtifact, afterGasArtifact, entryExecutionArtifact };
}

function config(expectedCohortSize: number): DevelopmentAnalysisConfig {
  return {
    schemaVersion: 3,
    analysisLabel: DEVELOPMENT_ANALYSIS_LABEL,
    expectedCohortSize,
    requiredEffectiveGasPriceMultiplierBps: 20_000,
    horizons: ["h1"],
    periods: [{ id: "development-period-1", startAt: 0, endAt: 10_000, expectedCount: expectedCohortSize }],
    bootstrap: { samples: 200, confidenceLevel: 0.95, seed: "development-unit-seed" },
    execution: { maximumRoundTripLossBps: 300 },
    selection: { criterion: "stability_flag" },
    policies: [{
      id: "development-broad-active",
      lookbackKey: "m5",
      minimumActivityCount: 1,
      minimumBuyFlowShareBps: null,
      maximumQuoteFlowRank: null,
      requireLeader: false,
    }],
  };
}
