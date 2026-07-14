import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleExitManifest, parseOracleManifest } from "../src/oracle/types.js";
import { evaluateDirectionalRegimeDevelopment, type EvaluateDirectionalRegimeDevelopmentInput } from "../src/research/evaluate-directional-regime-development.js";

test("evaluates absolute and paired after-gas evidence under the frozen gates", () => {
  const fixture = createFixture();
  try {
    const report = evaluateDirectionalRegimeDevelopment(fixture.input);
    assert.equal(report.verdict, "development_pass");
    assert.equal(report.signal.cases, 6);
    assert.equal(report.signal.capitalReturnBps, 2_000);
    assert.equal(report.signal.leaveBestFiveOutCapitalReturnBps, 2_000);
    assert.deepEqual(report.signal.clusterBootstrap95CapitalReturnBps, [2_000, 2_000]);
    assert.equal(report.pairedDelta.meanDeltaBps, 2_000);
    assert.deepEqual(report.pairedDelta.clusterBootstrap95MeanDeltaBps, [2_000, 2_000]);
    assert.equal(report.missingness.measurementFailureCases, 0);
    assert.equal(report.heldOutDataRead, false);
  } finally { fixture.cleanup(); }
});

test("values market exit failure at zero and excludes measurement failure", () => {
  const fixture = createFixture();
  try {
    const exits = readJson(fixture.exitResultPath);
    exits.results[0] = failedExit(exits.results[0].input, "sell_reverted");
    exits.results[2] = failedExit(exits.results[2].input, "setup_failed");
    writeJson(fixture.exitResultPath, exits);
    const report = evaluateDirectionalRegimeDevelopment(fixture.input);
    const marketFailure = report.outcomes.find((row) => row.exitCaseId === exits.results[0].input.caseId)!;
    const measurementFailure = report.outcomes.find((row) => row.exitCaseId === exits.results[2].input.caseId)!;
    assert.equal(marketFailure.netReturnBps, -10_000);
    assert.equal(marketFailure.exitProceedsRaw, "0");
    assert.equal(measurementFailure.status, "measurement_failure");
    assert.equal(measurementFailure.netReturnBps, null);
    assert.equal(report.missingness.measurementFailureCases, 1);
    assert.equal(report.verdict, "retire_frozen_rule");
  } finally { fixture.cleanup(); }
});

test("requires complete manifest-bound exit evidence", () => {
  const fixture = createFixture();
  try {
    const exits = readJson(fixture.exitResultPath);
    exits.results.pop();
    writeJson(fixture.exitResultPath, exits);
    assert.throws(() => evaluateDirectionalRegimeDevelopment(fixture.input), /Exit result set is incomplete/u);
  } finally { fixture.cleanup(); }
});

test("rejects frozen source drift and output aliasing", () => {
  const fixture = createFixture();
  try {
    const eligibility = readJson(fixture.eligibilityPath);
    eligibility.cases[0].role = "same_epoch_rank_two_control";
    writeJson(fixture.eligibilityPath, eligibility);
    assert.throws(() => evaluateDirectionalRegimeDevelopment(fixture.input), /freeze source mismatch/u);
    assert.throws(() => evaluateDirectionalRegimeDevelopment({
      ...fixture.input,
      outputPath: fixture.exitResultPath,
    }), /may not overwrite a source/u);
  } finally { fixture.cleanup(); }
});

interface Fixture {
  readonly exitResultPath: string;
  readonly eligibilityPath: string;
  readonly input: EvaluateDirectionalRegimeDevelopmentInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "directional-evaluation-"));
  const paths = {
    entryManifestPath: join(root, "entries.json"),
    entryResultPath: join(root, "entry-results.json"),
    attributionPath: join(root, "attribution.json"),
    eligibilityPath: join(root, "eligibility.json"),
    exitManifestPath: join(root, "exits.json"),
    exitResultPath: join(root, "exit-results.json"),
    blockFeeIndexPath: join(root, "fees.json"),
    exactPolicyPath: join(root, "policy.json"),
    implementationFreezePath: join(root, "freeze.json"),
    outputPath: join(root, "evaluation.json"),
  };
  const builderPath = join(root, "evaluator.ts");
  writeFileSync(builderPath, "fixture evaluator\n");
  const rawEntries = Array.from({ length: 6 }, (_, pairIndex) => [0, 1].map((memberIndex) => {
    const block = 10_000 + pairIndex * 500;
    return {
      caseId: `directional-development-${block}-${memberIndex === 0 ? "signal" : "control"}`,
      ammVersion: "v2",
      blockNumber: block,
      poolAddress: address(100_000 + pairIndex * 2 + memberIndex),
      tokenAddress: address(300_000 + pairIndex * 2 + memberIndex),
      quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: "1000",
    };
  })).flat();
  const entryManifest = parseOracleManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1_784_044_500_000, cases: rawEntries });
  writeJson(paths.entryManifestPath, entryManifest);
  writeJson(paths.entryResultPath, oracleReport(entryManifest.cases, entryManifest.cases.map((entry) => completeEntry(entry))));
  const attributionCases = Object.fromEntries(entryManifest.cases.map((entry, index) => [entry.caseId, {
    pairId: `directional-development-${entry.blockNumber}`,
    role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control",
    decisionBlock: entry.blockNumber,
  }]));
  writeJson(paths.attributionPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: entryManifest.generatedAt, cases: attributionCases });
  const rawExits = entryManifest.cases.map((entry) => ({
    caseId: `${entry.caseId}-exit-b150`,
    ammVersion: entry.ammVersion,
    entryBlockNumber: entry.blockNumber,
    exitBlockNumber: entry.blockNumber + 150,
    poolAddress: entry.poolAddress,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    tokenAmountRaw: "1000",
    horizonKey: "b150",
  }));
  const exitManifest = parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: entryManifest.generatedAt, cases: rawExits });
  writeJson(paths.exitManifestPath, exitManifest);
  writeJson(paths.exitResultPath, exitReport(exitManifest.cases, exitManifest.cases.map((exit, index) => completeExit(exit, index % 2 === 0 ? "1200" : "1000"))));
  const eligibilityCases = entryManifest.cases.map((entry, index) => ({
    caseId: entry.caseId,
    pairId: `directional-development-${entry.blockNumber}`,
    role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control",
    entryStatus: "complete",
    eligibility: "eligible",
    reason: "complete_roundtrip_loss_lte_300_bps",
    roundTripLossBps: 100,
    tokenReceivedRaw: "1000",
    exitCaseId: `${entry.caseId}-exit-b150`,
  }));
  writeJson(paths.eligibilityPath, { schemaVersion: 1, chainId: CHAIN_ID, cases: eligibilityCases });
  const blocks = entryManifest.cases.flatMap((entry) => [entry.blockNumber, entry.blockNumber + 150]);
  writeJson(paths.blockFeeIndexPath, {
    schemaVersion: 1,
    generatedAt: entryManifest.generatedAt,
    methodology: "fixture",
    blocks: [...new Set(blocks)].sort((a, b) => a - b).map((blockNumber) => ({ blockNumber, baseFeePerGasWei: "0" })),
  });
  writeJson(paths.exactPolicyPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    entry: { maximumImmediateRoundTripLossBps: 300 },
    costs: { historicalBaseFeeMultiplierBps: 20_000 },
    developmentEvaluation: { bootstrapIterations: 10_000, minimumEligibleSignalCases: 2 },
  });
  writeJson(paths.implementationFreezePath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    status: "frozen_after_entry_eligibility_before_exit_results",
    builderSourcePath: builderPath,
    builderSourceSha256: sha256File(builderPath),
    policySha256: sha256File(paths.exactPolicyPath),
    entryManifestSha256: sha256File(paths.entryManifestPath),
    attributionSha256: sha256File(paths.attributionPath),
    eligibilitySha256: sha256File(paths.eligibilityPath),
    exitManifestSha256: sha256File(paths.exitManifestPath),
    expectedEligibleSignals: 6,
    expectedEligibleControls: 6,
    bootstrapIterations: 10_000,
    bootstrapSeed: "fixture-directional-bootstrap-v1",
  });
  return {
    exitResultPath: paths.exitResultPath,
    eligibilityPath: paths.eligibilityPath,
    input: paths,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function completeEntry(input: any): any {
  return {
    input,
    status: "complete",
    actorAddress: address(999),
    amountInRaw: "1000",
    quoteSpentRaw: "1000",
    entryFillBps: 10_000,
    expectedBuyAmountRaw: "1000",
    tokenReceivedRaw: "1000",
    buyOutputVsExpectedBps: 10_000,
    expectedSellAmountRaw: "990",
    sellProceedsRaw: "990",
    sellOutputVsExpectedBps: 10_000,
    quoteRecoveredRaw: "990",
    roundTripReturnBps: 9_900,
    roundTripLossBps: 100,
    transactions: [transaction("approve_quote", "100"), transaction("buy", "200")],
    error: null,
  };
}

function completeExit(input: any, proceeds: string): any {
  return {
    input,
    status: "complete",
    actorAddress: address(999),
    forkBlockNumber: input.exitBlockNumber,
    deployment: {},
    balanceSeed: {},
    tokenAmountAttemptedRaw: input.tokenAmountRaw,
    tokenBalanceBeforeSellRaw: input.tokenAmountRaw,
    tokenAmountSoldRaw: input.tokenAmountRaw,
    tokenAmountRemainingRaw: "0",
    expectedWethRaw: proceeds,
    wethRecoveredRaw: proceeds,
    sellOutputVsExpectedBps: 10_000,
    quoteError: null,
    transactions: [transaction("approve_token", "100"), transaction("sell", "200")],
    transferabilityCaveat: "fixture",
    error: null,
  };
}

function failedExit(input: any, status: string): any {
  return {
    ...completeExit(input, "1"),
    status,
    wethRecoveredRaw: null,
    transactions: status === "sell_reverted" ? [transaction("approve_token", "100"), transaction("sell", "250")] : [],
  };
}

function transaction(stage: string, gasUsed: string): any {
  return { stage, submitted: true, succeeded: true, transactionHash: `0x${"1".repeat(64)}`, gasUsed, error: null };
}

function oracleReport(cases: readonly any[], results: readonly any[]): any {
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, sourceManifestSha256: manifestCasesSha256(cases), methodology: "fixture", results, summary: {} };
}
function exitReport(cases: readonly any[], results: readonly any[]): any { return oracleReport(cases, results); }
function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function sha256File(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
