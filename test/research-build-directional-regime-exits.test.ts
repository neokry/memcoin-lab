import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleExitManifest, parseOracleManifest } from "../src/oracle/types.js";
import { buildDirectionalRegimeExits, type BuildDirectionalRegimeExitsInput } from "../src/research/build-directional-regime-exits.js";

test("applies independent 300 bps eligibility and emits exact b150 exits", () => {
  const fixture = createFixture();
  try {
    const built = buildDirectionalRegimeExits(fixture.input);
    assert.deepEqual(parseOracleExitManifest(built.exitManifest), built.exitManifest);
    assert.equal(built.exitManifest.cases.length, 97);
    assert.deepEqual(built.eligibilityReport.summary, {
      sourceCases: 192,
      eligibleCases: 97,
      eligibleSignals: 96,
      eligibleControls: 1,
      causalNoTradeCases: 95,
      measurementFailureCases: 0,
      fullyEligiblePairs: 1,
      partiallyEligiblePairs: 95,
      noEligibleMemberPairs: 0,
    });
    assert.equal(built.exitManifest.cases[0]!.exitBlockNumber - built.exitManifest.cases[0]!.entryBlockNumber, 150);
    assert.equal(built.exitManifest.cases[0]!.tokenAmountRaw, "1000");
    assert.equal(built.eligibilityReport.cases[3]!.reason, "roundtrip_loss_gt_300_bps");
    assert.deepEqual(JSON.parse(readFileSync(fixture.exitOutputPath, "utf8")), built.exitManifest);
  } finally { fixture.cleanup(); }
});

test("separates infrastructure failures from causal abstentions", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.resultPath);
    report.results[0] = failedResult(report.results[0].input, "setup_failed");
    report.results[1] = failedResult(report.results[1].input, "sell_reverted");
    writeJson(fixture.resultPath, report);
    const built = buildDirectionalRegimeExits(fixture.input);
    assert.equal(built.eligibilityReport.cases[0]!.eligibility, "measurement_failure");
    assert.equal(built.eligibilityReport.cases[1]!.eligibility, "causal_no_trade");
    assert.equal(built.eligibilityReport.summary.measurementFailureCases, 1);
    assert.equal(built.eligibilityReport.summary.causalNoTradeCases, 96);
  } finally { fixture.cleanup(); }
});

test("requires a complete, manifest-bound entry replay", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.resultPath);
    report.results.pop();
    writeJson(fixture.resultPath, report);
    assert.throws(() => buildDirectionalRegimeExits(fixture.input), /entry replay is incomplete/u);
  } finally { fixture.cleanup(); }
});

test("rejects frozen source drift and output aliases", () => {
  const fixture = createFixture();
  try {
    const attribution = readJson(fixture.attributionPath);
    attribution.cases[fixture.cases[0].caseId].exitBlock += 1;
    writeJson(fixture.attributionPath, attribution);
    assert.throws(() => buildDirectionalRegimeExits(fixture.input), /freeze source mismatch/u);
    writeJson(fixture.attributionPath, fixture.attribution);
    assert.throws(() => buildDirectionalRegimeExits({
      ...fixture.input,
      exitManifestOutputPath: fixture.resultPath,
    }), /may not overwrite sources/u);
  } finally { fixture.cleanup(); }
});

interface Fixture {
  readonly cases: any[];
  readonly attribution: any;
  readonly resultPath: string;
  readonly attributionPath: string;
  readonly exitOutputPath: string;
  readonly input: BuildDirectionalRegimeExitsInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "directional-exits-"));
  const entryManifestPath = join(root, "entries.json");
  const resultPath = join(root, "results.json");
  const attributionPath = join(root, "attribution.json");
  const exitPlanPath = join(root, "plan.json");
  const policyPath = join(root, "policy.json");
  const freezePath = join(root, "freeze.json");
  const builderPath = join(root, "builder.ts");
  const exitOutputPath = join(root, "exits.json");
  const eligibilityOutputPath = join(root, "eligibility.json");
  writeFileSync(builderPath, "fixture exit builder\n");
  const rawCases = Array.from({ length: 96 }, (_, pairIndex) => [0, 1].map((memberIndex) => {
    const block = 10_000 + pairIndex * 500;
    const signal = memberIndex === 0;
    return {
      caseId: `directional-development-${block}-${signal ? "signal" : "control"}`,
      ammVersion: "v2",
      blockNumber: block,
      poolAddress: address(100_000 + pairIndex * 2 + memberIndex),
      tokenAddress: address(300_000 + pairIndex * 2 + memberIndex),
      quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: "1000",
    };
  })).flat();
  const manifest = parseOracleManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1_784_044_000_000, cases: rawCases });
  const cases = [...manifest.cases];
  writeJson(entryManifestPath, manifest);
  writeJson(resultPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_784_044_000_000,
    sourceManifestSha256: manifestCasesSha256(cases),
    methodology: "fixture",
    summary: {},
    results: cases.map((entry, index) => completeResult(entry, index % 2 === 0 || index === 1 ? 100 : 400)),
  });
  const attributionCases = Object.fromEntries(cases.map((entry, index) => [entry.caseId, {
    pairId: `directional-development-${entry.blockNumber}`,
    role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control",
    decisionBlock: entry.blockNumber,
    entryBlock: entry.blockNumber,
    exitBlock: entry.blockNumber + 150,
  }]));
  const attribution = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_784_044_000_000,
    developmentOnly: true,
    actorIndependent: true,
    containsOutcomeData: false,
    cases: attributionCases,
  };
  writeJson(attributionPath, attribution);
  writeJson(exitPlanPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_784_044_000_000,
    developmentOnly: true,
    cases: cases.map((entry, index) => ({
      caseId: `${entry.caseId}-exit-b150`,
      entryCaseId: entry.caseId,
      pairId: `directional-development-${entry.blockNumber}`,
      role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control",
      ammVersion: entry.ammVersion,
      entryBlockNumber: entry.blockNumber,
      exitBlockNumber: entry.blockNumber + 150,
      poolAddress: entry.poolAddress,
      tokenAddress: entry.tokenAddress,
      quoteAddress: entry.quoteAddress,
      feeTier: null,
      horizonKey: "b150",
      tokenAmountRawSource: "eligible_entry_replay_result.tokenReceivedRaw",
      eligibilitySource: "complete_roundtrip_loss_lte_300_bps",
    })),
  });
  writeJson(policyPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    entry: {
      maximumImmediateRoundTripLossBps: 300,
      pairAccounting: "Signal and control eligibility are measured independently for absolute returns; paired-delta inference requires both members eligible.",
    },
    exit: { primaryHorizonBlocks: 150 },
  });
  writeJson(freezePath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    status: "frozen_after_two_case_infrastructure_smoke_before_full_entry_results",
    builderSourcePath: builderPath,
    builderSourceSha256: sha256File(builderPath),
    entryManifestSha256: sha256File(entryManifestPath),
    attributionSha256: sha256File(attributionPath),
    exitPlanSha256: sha256File(exitPlanPath),
    policySha256: sha256File(policyPath),
    expectedCases: 192,
  });
  return {
    cases,
    attribution,
    resultPath,
    attributionPath,
    exitOutputPath,
    input: {
      entryManifestPath,
      entryResultPath: resultPath,
      attributionPath,
      exitPlanPath,
      exactPolicyPath: policyPath,
      implementationFreezePath: freezePath,
      exitManifestOutputPath: exitOutputPath,
      eligibilityReportOutputPath: eligibilityOutputPath,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function completeResult(input: any, lossBps: number): any {
  return {
    input,
    status: "complete",
    actorAddress: address(999),
    amountInRaw: input.amountInRaw,
    quoteSpentRaw: input.amountInRaw,
    entryFillBps: 10_000,
    expectedBuyAmountRaw: "1000",
    tokenReceivedRaw: "1000",
    buyOutputVsExpectedBps: 10_000,
    expectedSellAmountRaw: String(1000 - lossBps / 10),
    sellProceedsRaw: String(1000 - lossBps / 10),
    sellOutputVsExpectedBps: 10_000,
    quoteRecoveredRaw: String(1000 - lossBps / 10),
    roundTripReturnBps: 10_000 - lossBps,
    roundTripLossBps: lossBps,
    transactions: [],
    error: null,
  };
}

function failedResult(input: any, status: string): any {
  return {
    ...completeResult(input, 100),
    status,
    tokenReceivedRaw: status === "sell_reverted" ? "1000" : null,
    quoteRecoveredRaw: null,
    roundTripReturnBps: null,
    roundTripLossBps: null,
  };
}

function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function sha256File(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
