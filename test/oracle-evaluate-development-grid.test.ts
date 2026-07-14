import assert from "node:assert/strict";
import test from "node:test";
import type { GasAdjustedOutcome, GasAdjustedReport } from "../src/oracle/apply-gas-costs.js";
import {
  evaluateDevelopmentGrid,
  type DevelopmentGridFreeze,
} from "../src/oracle/evaluate-development-grid.js";

const freeze: DevelopmentGridFreeze = {
  schemaVersion: 1,
  frozenAt: 1,
  status: "development_only",
  notionalUsdE8: "2500000000",
  expectedTrainCasesPerPolicy: 6,
  entryDelayBlocks: [100],
  holdingPeriodBlocks: [50],
  splitUsedForSelection: "train",
  sealedSplits: ["validation", "test"],
  bootstrap: { replicates: 100, unit: "whole_case", seed: "unit" },
  gasScenarios: { historicalBaseFeeMultipliersBps: [20_000, 30_000] },
};

function outcome(index: number, returnBps: number): GasAdjustedOutcome {
  return {
    entryCaseId: `entry-${index}`,
    split: "train",
    horizonKey: "b50",
    targetExitAt: 1_000 + index,
    netPnlUsdE8: String(returnBps * 10),
    netReturnBps: returnBps,
  } as unknown as GasAdjustedOutcome;
}

function report(multiplier: number, returns: readonly number[]): GasAdjustedReport {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    effectiveGasPriceMultiplierBps: multiplier,
    methodology: "test",
    outcomes: returns.map((returnBps, index) => outcome(index, returnBps)),
    summaries: {},
  };
}

test("selects only a policy that passes every frozen robustness criterion", () => {
  const result = evaluateDevelopmentGrid({
    freeze,
    scenarios: [
      { entryDelayBlocks: 100, gasMultiplierBps: 20_000, report: report(20_000, [100, 100, 100, 100, 100, 100]) },
      { entryDelayBlocks: 100, gasMultiplierBps: 30_000, report: report(30_000, [100, 100, 100, 100, 100, 100]) },
    ],
  });
  assert.equal(result.verdict, "training_policy_selected");
  assert.deepEqual(result.selectedPolicy, { entryDelayBlocks: 100, holdingPeriodBlocks: 50, horizonKey: "b50" });
  assert.ok(result.policies[0]?.passes);
});

test("selects no policy when 3x-gas robustness fails", () => {
  const result = evaluateDevelopmentGrid({
    freeze,
    scenarios: [
      { entryDelayBlocks: 100, gasMultiplierBps: 20_000, report: report(20_000, [100, 100, 100, 100, 100, 100]) },
      { entryDelayBlocks: 100, gasMultiplierBps: 30_000, report: report(30_000, [-100, -100, -100, -100, -100, -100]) },
    ],
  });
  assert.equal(result.verdict, "no_training_policy_passed");
  assert.equal(result.selectedPolicy, null);
  assert.equal(result.policies[0]?.passes, false);
});

test("fails one policy closed on unresolved outcomes without aborting the grid", () => {
  const unresolved = { ...outcome(5, 100), netPnlUsdE8: null, netReturnBps: null };
  const reportWithUnknown = { ...report(30_000, [100, 100, 100, 100, 100, 100]), outcomes: [
    ...report(30_000, [100, 100, 100, 100, 100]).outcomes,
    unresolved,
  ] };
  const result = evaluateDevelopmentGrid({
    freeze,
    scenarios: [
      { entryDelayBlocks: 100, gasMultiplierBps: 20_000, report: report(20_000, [100, 100, 100, 100, 100, 100]) },
      { entryDelayBlocks: 100, gasMultiplierBps: 30_000, report: reportWithUnknown },
    ],
  });
  assert.equal(result.verdict, "no_training_policy_passed");
  assert.equal(result.policies[0]?.criteria.everyCaseResolved, false);
  assert.equal(result.policies[0]?.metricsByGasMultiplierBps["30000"]?.unresolvedCases, 1);
});
