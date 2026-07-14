import assert from "node:assert/strict";
import test from "node:test";
import type { GasAdjustedReport } from "../src/oracle/apply-gas-costs.js";
import type { SearcherActivityAnalysis } from "../src/research/analyze-searcher-activity.js";
import { evaluateSearcherStrategies } from "../src/research/evaluate-searcher-strategies.js";

test("evaluates fixed recipient-history rules and retains unresolved opportunities", () => {
  const report = evaluateSearcherStrategies({
    analysis: analysis(),
    outcomes: outcomes(),
    analysisPath: "analysis.json",
    outcomePath: "outcomes.json",
  });
  const prior3 = report.summaries["any_prior3:all:h1"]!;
  assert.equal(prior3.selectedCases, 1);
  assert.equal(prior3.outcomes, 1);
  assert.equal(prior3.totalNetPnlUsdE8, "500");
  assert.equal(prior3.meanNetReturnBps, 200);
  const all = report.summaries["all:all:h1"]!;
  assert.equal(all.unresolvedOutcomes, 1);
  assert.equal(all.conservativeTotalNetPnlUsdE8, "-2000");
  assert.equal(all.conservativeMeanNetReturnBps, -4900);
});

function analysis(): SearcherActivityAnalysis {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    methodology: { identity: "test", earlyWindow: "test", chronology: "test", caveat: "test" },
    databasePath: "db",
    cohortPath: "cohort",
    primaryEarlyWindowBlocks: 3_000,
    recurrence: [],
    cohort: [feature("one", "train", 1, 0), feature("two", "test", 0, 0)],
  };
}

function feature(caseId: string, split: "train" | "validation" | "test", prior3: number, prior10: number) {
  return {
    caseId,
    split,
    ammVersion: "v2" as const,
    poolAddress: "0x0000000000000000000000000000000000000001" as const,
    decisionBlock: 1,
    uniqueBuyerRecipientsBeforeDecision: prior3,
    recurringRecipientCount3: prior3,
    recurringRecipientCount10: prior10,
    maximumPriorEarlyPools: prior10 > 0 ? 10 : prior3 > 0 ? 3 : 0,
    topRecipients: [],
  };
}

function outcomes(): GasAdjustedReport {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    effectiveGasPriceMultiplierBps: 20_000,
    methodology: "test",
    summaries: {},
    outcomes: [outcome("one", "train", "500", 200), outcome("two", "test", null, null)],
  };
}

function outcome(caseId: string, split: "train" | "validation" | "test", pnl: string | null, returnBps: number | null) {
  return {
    entryCaseId: caseId,
    exitCaseId: `${caseId}-h1`,
    split,
    horizonKey: "h1",
    targetExitAt: 1,
    observedExitAt: 1,
    exitBlockNumber: 1,
    requestedUsdE8: "2500",
    entryCostUsdE8: "2500",
    unspentUsdE8: "0",
    status: pnl === null ? "infrastructure_failure" as const : "complete" as const,
    entryExecutionStatus: "complete",
    exitExecutionStatus: pnl === null ? "setup_failed" : "complete",
    exitProceedsUsdE8: pnl === null ? null : "3000",
    portfolioValueUsdE8: pnl === null ? null : "3000",
    pnlUsdE8: pnl,
    returnBps,
    wethRecoveredRaw: pnl === null ? null : "1",
    unsoldTokenRaw: pnl === null ? null : "0",
    chainlinkRoundId: pnl === null ? null : "1",
    chainlinkAnswerE8: pnl === null ? null : "1",
    chainlinkUpdatedAt: pnl === null ? null : 1,
    chainlinkAgeSeconds: pnl === null ? null : 0,
    entryGasUsed: "1",
    exitGasUsed: "1",
    entryEffectiveGasPriceWei: "1",
    exitEffectiveGasPriceWei: pnl === null ? null : "1",
    entryGasCostUsdE8: "0",
    exitGasCostUsdE8: "0",
    totalGasCostUsdE8: "0",
    netPnlUsdE8: pnl,
    netReturnBps: returnBps,
  };
}
