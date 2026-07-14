import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleExitManifest, parseOracleManifest } from "../src/oracle/types.js";
import { evaluateDirectionalRegimeHeldout } from "../src/research/evaluate-directional-regime-heldout.js";

const SOURCE_PATH = resolve("src/research/evaluate-directional-regime-heldout.ts");

test("passes a preregistered heavy-tail held-out sample without requiring winner removal", () => {
  const fixture = buildFixture(); const report = evaluateDirectionalRegimeHeldout(fixture.input);
  assert.equal(report.verdict, "heldout_pass_to_prospective_paper");
  assert.equal(report.signal.fixedNotionalCapitalReturnBps, 1000);
  assert.equal(report.signal.medianReturnBps, -1000);
  assert.equal(report.signal.leaveBestOneOutReturnBps, -1000);
  assert.equal(report.signal.positiveChronologicalSegments, 1);
  assert.equal(report.aggregateOnlyNoPerCaseReturns, true);
  assert.equal(report.productionProfitabilityProven, false);
  assert.equal("outcomes" in report, false);
});

test("values a market sell revert at zero proceeds and fails expectancy", () => {
  const fixture = buildFixture(); const exits = readJson(fixture.input.exitResultPath);
  const positive = exits.results.find((row: any) => row.input.caseId.includes("signal") && row.input.entryBlockNumber === 600)!;
  Object.assign(positive, failedExit(positive.input, "sell_reverted")); writeJson(fixture.input.exitResultPath, exits); rewriteFreeze(fixture);
  const report = evaluateDirectionalRegimeHeldout(fixture.input);
  assert.equal(report.verdict, "heldout_fail_retire_rule");
  assert.equal(report.promotionCriteria.fixedNotionalCapitalReturnPositive, false);
});

test("excludes measurement failures, reports their rate, and enforces the limit", () => {
  const fixture = buildFixture(); const exits = readJson(fixture.input.exitResultPath);
  const first = exits.results.find((row: any) => row.input.caseId.includes("signal"))!;
  Object.assign(first, failedExit(first.input, "setup_failed")); writeJson(fixture.input.exitResultPath, exits);
  const policy = readJson(fixture.input.heldoutPolicyPath); policy.evaluation.chronologicalSegments = 2; policy.evaluation.minimumResolvedSignals = 2; writeJson(fixture.input.heldoutPolicyPath, policy); rewriteFreeze(fixture);
  const report = evaluateDirectionalRegimeHeldout(fixture.input);
  assert.equal(report.missingness.signalMeasurementFailures, 1);
  assert.equal(report.promotionCriteria.measurementFailureRateWithinLimit, false);
  assert.equal(report.verdict, "heldout_fail_retire_rule");
});

test("rejects incomplete exits, frozen source drift, and output aliases", () => {
  const fixture = buildFixture(); const exits = readJson(fixture.input.exitResultPath); exits.results.pop(); writeJson(fixture.input.exitResultPath, exits); rewriteFreeze(fixture);
  assert.throws(() => evaluateDirectionalRegimeHeldout(fixture.input), /result set is incomplete|checkpoint/u);
  const clean = buildFixture(); const freeze = readJson(clean.input.implementationFreezePath); freeze.evaluatorSourceSha256 = "0".repeat(64); writeJson(clean.input.implementationFreezePath, freeze);
  assert.throws(() => evaluateDirectionalRegimeHeldout(clean.input), /evaluator source drift/u);
  const alias = buildFixture(); assert.throws(() => evaluateDirectionalRegimeHeldout({ ...alias.input, outputPath: alias.input.exitResultPath }), /may not overwrite/u);
});

function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), "heldout-evaluation-"));
  const input = { entryManifestPath: join(root, "entries.json"), entryResultPath: join(root, "entry-results.json"), attributionPath: join(root, "attribution.json"), eligibilityPath: join(root, "eligibility.json"), exitManifestPath: join(root, "exits.json"), exitResultPath: join(root, "exit-results.json"), blockFeeIndexPath: join(root, "fees.json"), heldoutPolicyPath: join(root, "heldout-policy.json"), exactPolicyPath: join(root, "exact-policy.json"), implementationFreezePath: join(root, "freeze.json"), outputPath: join(root, "report.json") };
  const signalProceeds = ["900", "900", "1500"];
  const entries = [100, 600, 1100].flatMap((block, pair) => [0, 1].map((member) => ({ caseId: `directional-heldout-${block}-${member === 0 ? "signal" : "control"}`, ammVersion: "v2", blockNumber: block, poolAddress: address(pair * 2 + member + 1), tokenAddress: address(pair * 2 + member + 20), quoteAddress: QUOTE_TOKENS.weth, amountInRaw: "1000" })));
  const entryManifest = parseOracleManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: entries }); writeJson(input.entryManifestPath, entryManifest);
  writeJson(input.entryResultPath, report(entryManifest.cases, entryManifest.cases.map(completeEntry)));
  writeJson(input.attributionPath, { heldOut: true, cases: Object.fromEntries(entryManifest.cases.map((entry, index) => [entry.caseId, { pairId: `directional-heldout-${entry.blockNumber}`, role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control", decisionBlock: entry.blockNumber }])) });
  const exits = entryManifest.cases.map((entry) => ({ caseId: `${entry.caseId}-exit-b150`, ammVersion: entry.ammVersion, entryBlockNumber: entry.blockNumber, exitBlockNumber: entry.blockNumber + 150, poolAddress: entry.poolAddress, tokenAddress: entry.tokenAddress, quoteAddress: entry.quoteAddress, tokenAmountRaw: "1000", horizonKey: "b150" }));
  const exitManifest = parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: exits }); writeJson(input.exitManifestPath, exitManifest);
  writeJson(input.exitResultPath, report(exitManifest.cases, exitManifest.cases.map((exit, index) => completeExit(exit, index % 2 === 0 ? signalProceeds[Math.floor(index / 2)]! : "800"))));
  writeJson(input.eligibilityPath, { heldOut: true, cases: entryManifest.cases.map((entry, index) => ({ caseId: entry.caseId, pairId: `directional-heldout-${entry.blockNumber}`, role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control", eligibility: "eligible", exitCaseId: `${entry.caseId}-exit-b150` })) });
  writeJson(input.blockFeeIndexPath, { schemaVersion: 1, blocks: [100, 250, 600, 750, 1100, 1250].map((blockNumber) => ({ blockNumber, baseFeePerGasWei: "0" })) });
  const heldoutPolicy = JSON.parse(readFileSync(resolve("config/directional-regime-heldout-policy-v1.json"), "utf8")); heldoutPolicy.selection.minimumSignalsForValidHeldOutTest = 3; Object.assign(heldoutPolicy.evaluation, { minimumResolvedSignals: 3, bootstrapIterations: 1000, minimumBootstrapProbabilityPositiveBps: 6000, chronologicalSegments: 3, minimumPositiveChronologicalSegments: 1, bankrollNotionals: 20, maximumPeakToTroughDrawdownBps: 2000, maximumMeasurementFailureRateBps: 500 }); writeJson(input.heldoutPolicyPath, heldoutPolicy);
  const exactPolicy = JSON.parse(readFileSync(resolve("config/directional-regime-heldout-exact-policy-v1.json"), "utf8")); writeJson(input.exactPolicyPath, exactPolicy);
  rewriteFreeze({ input }); return { input };
}

function rewriteFreeze(fixture: { input: any }): void { const input = fixture.input; writeJson(input.implementationFreezePath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, status: "frozen_after_complete_heldout_exits_before_return_evaluation", evaluatorSourcePath: SOURCE_PATH, evaluatorSourceSha256: hashFile(SOURCE_PATH), expectedPairs: 3, expectedEligibleSignals: 3, expectedEligibleControls: 3, hashes: { entryManifestSha256: hashFile(input.entryManifestPath), entryResultSha256: hashFile(input.entryResultPath), attributionSha256: hashFile(input.attributionPath), eligibilitySha256: hashFile(input.eligibilityPath), exitManifestSha256: hashFile(input.exitManifestPath), exitResultSha256: hashFile(input.exitResultPath), blockFeeIndexSha256: hashFile(input.blockFeeIndexPath), heldoutPolicySha256: hashFile(input.heldoutPolicyPath), exactPolicySha256: hashFile(input.exactPolicyPath) } }); }
function completeEntry(input: any): any { return { input, status: "complete", actorAddress: address(999), amountInRaw: "1000", quoteSpentRaw: "1000", entryFillBps: 10_000, expectedBuyAmountRaw: "1000", tokenReceivedRaw: "1000", buyOutputVsExpectedBps: 10_000, expectedSellAmountRaw: "990", sellProceedsRaw: "990", sellOutputVsExpectedBps: 10_000, quoteRecoveredRaw: "990", roundTripReturnBps: 9900, roundTripLossBps: 100, transactions: [transaction("approve_quote"), transaction("buy")], error: null }; }
function completeExit(input: any, proceeds: string): any { return { input, status: "complete", actorAddress: address(999), forkBlockNumber: input.exitBlockNumber, deployment: {}, balanceSeed: {}, tokenAmountAttemptedRaw: "1000", tokenBalanceBeforeSellRaw: "1000", tokenAmountSoldRaw: "1000", tokenAmountRemainingRaw: "0", expectedWethRaw: proceeds, wethRecoveredRaw: proceeds, sellOutputVsExpectedBps: 10_000, quoteError: null, transactions: [transaction("approve_token"), transaction("sell")], transferabilityCaveat: "fixture", error: null }; }
function failedExit(input: any, status: string): any { return { ...completeExit(input, "1"), status, wethRecoveredRaw: null, transactions: status === "sell_reverted" ? [transaction("approve_token"), transaction("sell")] : [] }; }
function transaction(stage: string): any { return { stage, submitted: true, succeeded: true, transactionHash: `0x${"1".repeat(64)}`, gasUsed: "100", error: null }; }
function report(cases: readonly any[], results: readonly any[]): any { return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, sourceManifestSha256: manifestCasesSha256(cases), methodology: "fixture", results, summary: {} }; }
function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function hashFile(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
