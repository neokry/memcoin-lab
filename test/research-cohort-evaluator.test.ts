import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateResearchArtifacts,
  type EvaluationSplit,
  type ResearchEvaluationConfig,
  type ResearchPolicy,
} from "../src/research/evaluate-cohort.js";

const POOL = "0x0000000000000000000000000000000000000001";
const TOKEN = "0x0000000000000000000000000000000000000002";

test("joins one frozen horizon and preserves after-gas returns below minus 100 percent", () => {
  const fixture = artifacts([
    row("train-a", "train", 1_000, -12_000, true),
    row("train-b", "train", 2_000, 2_000, false),
    row("validation-a", "validation", 3_000, 500, true),
    row("validation-b", "validation", 4_000, 700, false),
    row("test-a", "test", 5_000, 600, true),
    row("test-b", "test", 6_000, 800, false),
  ], true);
  const report = evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 2) });

  assert.equal(report.inputMetadata.selectedHorizonOutcomeCount, 6);
  assert.equal(report.coverage.joinedCount, 6);
  assert.equal(report.frozenEvaluation?.splits.train.minimumNetReturnBps, -12_000);
  assert.equal(report.frozenEvaluation?.splits.train.meanNetReturnBps, -5_000);
  assert.equal(report.frozenEvaluation?.splits.train.totalNetPnlUsdE8, "-100000000");
  assert.deepEqual(
    report.frozenEvaluation?.splits.train.meanNetReturnBootstrapCi,
    evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 2) })
      .frozenEvaluation?.splits.train.meanNetReturnBootstrapCi,
  );
});

test("policy selection is train-only and is invariant to validation and test outcomes", () => {
  const rows = [
    row("train-leader-a", "train", 1_000, 1_000, true),
    row("train-leader-b", "train", 2_000, 800, true),
    row("train-other-a", "train", 3_000, -500, false),
    row("train-other-b", "train", 4_000, -700, false),
    row("validation-a", "validation", 5_000, -200, true),
    row("validation-b", "validation", 6_000, -300, true),
    row("test-a", "test", 7_000, -400, true),
    row("test-b", "test", 8_000, -500, true),
  ];
  const policies = [broadPolicy(), leaderPolicy()];
  const baseline = evaluateResearchArtifacts({ ...artifacts(rows), config: config(policies, 2) });
  const mutatedRows = rows.map((value) => value.split === "train" ? value : { ...value, returnBps: value.returnBps * -100 });
  const mutated = evaluateResearchArtifacts({ ...artifacts(mutatedRows), config: config(policies, 2) });

  assert.equal(baseline.trainingSelection.selectedPolicyId, "leader");
  assert.equal(mutated.trainingSelection.selectedPolicyId, "leader");
  assert.deepEqual(baseline.trainingSelection.candidates, mutated.trainingSelection.candidates);
  assert.notDeepEqual(
    baseline.frozenEvaluation?.splits.validation,
    mutated.frozenEvaluation?.splits.validation,
  );
});

test("rejects split labels that violate chronological order", () => {
  const fixture = artifacts([
    row("validation-first", "validation", 1_000, 100, true),
    row("train-late", "train", 2_000, 100, true),
  ]);
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 1) }),
    /Chronological split violation/u,
  );
});

test("requires strict train-test separation when validation is absent", () => {
  const fixture = artifacts([
    row("a-train", "train", 1_000, 100, true),
    row("z-test", "test", 1_000, 100, true),
  ]);
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 1) }),
    /train decision times must be strictly before test decision times/u,
  );
});

test("rejects risk evidence from a different decision block", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)]);
  const riskArtifact = structuredClone(fixture.riskArtifact) as ReturnType<typeof artifacts>["riskArtifact"];
  riskArtifact.assessments[0]!.decisionBlock += 1;
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, riskArtifact, config: config([broadPolicy()], 1) }),
    /risk decision block/u,
  );
});

test("rejects nested risk evidence sourced after the decision block", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)]);
  const riskArtifact = structuredClone(fixture.riskArtifact) as ReturnType<typeof artifacts>["riskArtifact"] & {
    assessments: Array<ReturnType<typeof artifacts>["riskArtifact"]["assessments"][number] & {
      holderSnapshot?: { sourceBlock: number };
    }>;
  };
  riskArtifact.assessments[0]!.holderSnapshot = { sourceBlock: 2 };
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, riskArtifact, config: config([broadPolicy()], 1) }),
    /risk evidence block 2 is after decision block 1/u,
  );
});

test("accepts null snapshots for evidence that does not apply to an AMM version", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)]);
  const riskArtifact = structuredClone(fixture.riskArtifact) as ReturnType<typeof artifacts>["riskArtifact"] & {
    assessments: Array<ReturnType<typeof artifacts>["riskArtifact"]["assessments"][number] & {
      directV3PositionSnapshot?: null;
    }>;
  };
  riskArtifact.assessments[0]!.directV3PositionSnapshot = null;
  const report = evaluateResearchArtifacts({ ...fixture, riskArtifact, config: config([broadPolicy()], 1) });
  assert.equal(report.coverage.joinedCount, 1);
});

test("rejects an exit target at or before the feature decision", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)]);
  const afterGasArtifact = structuredClone(fixture.afterGasArtifact) as ReturnType<typeof artifacts>["afterGasArtifact"];
  afterGasArtifact.outcomes[0]!.targetExitAt = 1_000;
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, afterGasArtifact, config: config([broadPolicy()], 1) }),
    /target exit is not after/u,
  );
});

test("rejects an observed exit before the frozen horizon target", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)]);
  const afterGasArtifact = structuredClone(fixture.afterGasArtifact) as ReturnType<typeof artifacts>["afterGasArtifact"];
  afterGasArtifact.outcomes[0]!.observedExitAt = 1_050;
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, afterGasArtifact, config: config([broadPolicy()], 1) }),
    /observed exit predates the frozen target/u,
  );
});

test("rejects duplicate outcomes for the chosen horizon without counting other horizons as trades", () => {
  const fixture = artifacts([row("case-a", "train", 1_000, 100, true)], true);
  const report = evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 1) });
  assert.equal(report.inputMetadata.selectedHorizonOutcomeCount, 1);

  const afterGasArtifact = structuredClone(fixture.afterGasArtifact) as ReturnType<typeof artifacts>["afterGasArtifact"];
  afterGasArtifact.outcomes.push(structuredClone(afterGasArtifact.outcomes[0]!));
  assert.throws(
    () => evaluateResearchArtifacts({ ...fixture, afterGasArtifact, config: config([broadPolicy()], 1) }),
    /Duplicate after-gas h1 outcome/u,
  );
});

test("emits an explicit insufficient-sample verdict instead of selecting a policy", () => {
  const fixture = artifacts([
    row("train-a", "train", 1_000, 100, true),
    row("validation-a", "validation", 2_000, 100, true),
    row("test-a", "test", 3_000, 100, true),
  ]);
  const report = evaluateResearchArtifacts({ ...fixture, config: config([broadPolicy()], 2) });

  assert.equal(report.trainingSelection.verdict, "insufficient_train_sample");
  assert.equal(report.trainingSelection.selectedPolicyId, null);
  assert.equal(report.frozenEvaluation, null);
  assert.equal(report.overallVerdict, "insufficient_sample");
  assert.match(report.trainingSelection.candidates[0]!.statistics.insufficientSampleReason ?? "", /below required minimum 2/u);
});

interface FixtureRow {
  readonly caseId: string;
  readonly split: EvaluationSplit;
  readonly decisionAt: number;
  readonly returnBps: number;
  readonly leader: boolean;
}

function row(
  caseId: string,
  split: EvaluationSplit,
  decisionAt: number,
  returnBps: number,
  leader: boolean,
): FixtureRow {
  return { caseId, split, decisionAt, returnBps, leader };
}

function artifacts(rows: readonly FixtureRow[], includeOtherHorizon = false) {
  const featureArtifact = {
    schemaVersion: 1,
    methodology: { observationWindow: "[decisionAt - lookbackMs, decisionAt)" },
    cases: rows.map((value, index) => ({
      caseId: value.caseId,
      decisionAt: value.decisionAt,
      decisionBlockNumber: index + 1,
      candidatePoolAddress: POOL,
      candidateTokenAddress: TOKEN,
      lookbacks: {
        m5: {
          candidateRankByQuoteFlow: value.leader ? 1 : 2,
          candidateIsLeader: value.leader,
          candidate: { activityCount: 5, buyFlowShareBps: 7_000 },
        },
      },
    })),
  };
  const riskArtifact = {
    schemaVersion: 1,
    assessments: rows.map((value, index) => ({
      caseId: value.caseId,
      decisionBlock: index + 1,
      poolAddress: POOL,
      tokenAddress: TOKEN,
      holders: { status: "pass" as const },
      liquidity: { status: "pass" as const },
    })),
  };
  const outcomes = rows.map((value) => outcome(value, "h1"));
  if (includeOtherHorizon) outcomes.push(...rows.map((value) => outcome(value, "m5")));
  const afterGasArtifact = {
    schemaVersion: 1,
    effectiveGasPriceMultiplierBps: 20_000,
    methodology: "exact fixture",
    outcomes,
  };
  return { featureArtifact, riskArtifact, afterGasArtifact };
}

function outcome(value: FixtureRow, horizonKey: string) {
  const requestedUsdE8 = 100_000_000n;
  const pnlUsdE8 = BigInt(value.returnBps) * requestedUsdE8 / 10_000n;
  return {
    entryCaseId: value.caseId,
    split: value.split,
    horizonKey,
    targetExitAt: value.decisionAt + 100,
    observedExitAt: value.decisionAt + 110,
    requestedUsdE8: requestedUsdE8.toString(),
    netPnlUsdE8: pnlUsdE8.toString(),
    netReturnBps: value.returnBps,
  };
}

function config(
  policies: readonly ResearchPolicy[],
  minimumResolvedSamplesPerSplit: number,
): ResearchEvaluationConfig {
  return {
    horizonKey: "h1",
    minimumResolvedSamplesPerSplit,
    selectionObjective: "mean_net_return_bps",
    bootstrap: { samples: 200, confidenceLevel: 0.95, seed: "test-seed" },
    policies,
  };
}

function broadPolicy(): ResearchPolicy {
  return {
    id: "broad",
    lookbackKey: "m5",
    maximumQuoteFlowRank: 2,
    minimumActivityCount: 1,
    minimumBuyFlowShareBps: 5_000,
    requireLeader: false,
    allowedHolderStatuses: ["pass"],
    allowedLiquidityStatuses: ["pass"],
  };
}

function leaderPolicy(): ResearchPolicy {
  return { ...broadPolicy(), id: "leader", maximumQuoteFlowRank: 1, requireLeader: true };
}
