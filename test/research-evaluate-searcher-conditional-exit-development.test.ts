import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import type { OracleCase, OracleExitCase } from "../src/oracle/types.js";
import { CONDITIONAL_EXIT_CONFIGURATION_SHA256 } from "../src/research/build-searcher-conditional-exit-development.js";
import {
  evaluateSearcherConditionalExitDevelopment,
  type EvaluateConditionalExitDevelopmentInput,
} from "../src/research/evaluate-searcher-conditional-exit-development.js";

const POLICIES = [
  { key: "gate_break_2_min20_cap150", kind: "consecutive_gate_failure", minimumHoldBlocks: 20, requiredConsecutiveFailures: 2, maximumHoldBlocks: 150 },
  { key: "gate_break_3_min30_cap150", kind: "consecutive_gate_failure", minimumHoldBlocks: 30, requiredConsecutiveFailures: 3, maximumHoldBlocks: 150 },
  { key: "activity_expiry_50_cap300", kind: "state_changing_activity_expiry", expiryBlocks: 50, maximumHoldBlocks: 300 },
  { key: "activity_expiry_100_cap300", kind: "state_changing_activity_expiry", expiryBlocks: 100, maximumHoldBlocks: 300 },
] as const;
const OFFSETS = [20, 30, 50, 100] as const;

test("evaluates identical selected/control policy timing deterministically", () => {
  const fixture = createFixture();
  try {
    const first = evaluateSearcherConditionalExitDevelopment({ ...fixture.input, generatedAt: 9_999, bootstrapIterations: 100 });
    const second = evaluateSearcherConditionalExitDevelopment({ ...fixture.input, generatedAt: 9_999, bootstrapIterations: 100 });
    assert.equal(first.caseOutcomes.length, 16);
    assert.equal(first.pairOutcomes.length, 8);
    assert.equal(Object.keys(first.summaries).length, 12);
    assert.deepEqual(first, second);
    assert.equal(first.summaries["gate_break_2_min20_cap150:all"]!.includedPairCount, 2);
    assert.ok(first.summaries["gate_break_2_min20_cap150:all"]!.selectedAfterGasReturn.meanBps! > 0);
    assert.ok(first.summaries["gate_break_2_min20_cap150:all"]!.selectedMinusControlAfterGasReturn.meanBps! > 0);
    assert.equal(first.candidatePolicy, null);
    assert.equal(first.candidateReason, "no_policy_passed");
    assert.ok(first.verdicts.every((row) => row.failedRequirements.includes("all.selected.leaveBestFiveOutMeanBps")));
  } finally { fixture.cleanup(); }
});

test("treats post-buy diagnostic entry failure as an acquired position", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.entryReportPath);
    report.results[0].status = "sell_reverted";
    writeJson(fixture.entryReportPath, report);
    refreshSidecarBindings(fixture);
    const evaluation = evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 10 });
    const outcomes = evaluation.caseOutcomes.filter((row) => row.entryCaseId === report.results[0].input.caseId);
    assert.equal(outcomes.length, 4);
    assert.ok(outcomes.every((row) => row.status === "resolved" && row.entryExecutionStatus === "sell_reverted"));
  } finally { fixture.cleanup(); }
});

test("accounts deterministic sell reverts as zero proceeds plus attempted gas", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.exitReportPath);
    report.results[0].status = "sell_reverted";
    report.results[0].wethRecoveredRaw = null;
    report.results[0].transactions[1].succeeded = false;
    writeJson(fixture.exitReportPath, report);
    const evaluation = evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 10 });
    const outcome = evaluation.caseOutcomes.find((row) => row.exitCaseId === report.results[0].input.caseId)!;
    assert.equal(outcome.status, "resolved");
    assert.equal(outcome.exitExecutionStatus, "sell_reverted");
    assert.equal(outcome.exitProceedsWethRaw, "0");
    assert.equal(outcome.afterGasReturnBps, -10_000);
    assert.ok(BigInt(outcome.afterGasPnlWethRaw!) < -14_000_000_000_000_000n);
    assert.ok(BigInt(outcome.totalGasCostWethRaw!) > 0n);
  } finally { fixture.cleanup(); }
});

test("excludes the whole matched policy pair on infrastructure failure", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.exitReportPath);
    report.results[0].status = "setup_failed";
    writeJson(fixture.exitReportPath, report);
    const evaluation = evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 10 });
    const outcome = evaluation.pairOutcomes.find((row) => row.pairId === "pair-1"
      && row.policyKey === "gate_break_2_min20_cap150")!;
    assert.equal(outcome.status, "excluded");
    assert.match(outcome.exclusionReasons.join(" "), /exit_infrastructure:setup_failed/u);
    assert.equal(evaluation.summaries["gate_break_2_min20_cap150:all"]!.excludedPairCount, 1);
  } finally { fixture.cleanup(); }
});

test("fails closed on sidecar drift, report identity drift, leakage, and aliases", async (t) => {
  await t.test("timing drift", () => {
    const fixture = createFixture();
    try {
      const sidecar = readJson(fixture.sidecarPath);
      sidecar.pairs[0].assignments[0].exitOffsetBlocks += 10;
      writeJson(fixture.sidecarPath, sidecar);
      assert.throws(() => evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 1 }), /sidecar offset mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("report input identity", () => {
    const fixture = createFixture();
    try {
      const report = readJson(fixture.exitReportPath);
      report.results[0].input.exitBlockNumber += 1;
      writeJson(fixture.exitReportPath, report);
      assert.throws(() => evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 1 }), /Exit report identity mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("outcome leakage", () => {
    const fixture = createFixture();
    try {
      const sidecar = readJson(fixture.sidecarPath);
      sidecar.futureReturn = 1;
      writeJson(fixture.sidecarPath, sidecar);
      assert.throws(() => evaluateSearcherConditionalExitDevelopment({ ...fixture.input, bootstrapIterations: 1 }), /forbidden leakage/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("source alias", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => evaluateSearcherConditionalExitDevelopment({
        ...fixture.input,
        blockFeeIndexPath: fixture.sidecarPath,
        bootstrapIterations: 1,
      }), /may not alias/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly sidecarPath: string;
  readonly feePath: string;
  readonly input: EvaluateConditionalExitDevelopmentInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "conditional-exit-evaluation-"));
  const entryManifestPath = join(root, "entries.json");
  const entryReportPath = join(root, "entry-report.json");
  const exitManifestPath = join(root, "exits.json");
  const exitReportPath = join(root, "exit-report.json");
  const sidecarPath = join(root, "sidecar.json");
  const feePath = join(root, "fees.json");
  const generatedAt = 1_000;
  const sharedToken = address(900);
  const entries: OracleCase[] = [];
  for (let pair = 1; pair <= 2; pair += 1) {
    for (const role of ["selected", "control"] as const) {
      entries.push({
        caseId: `pair-${pair}-${role}`,
        ammVersion: "v3",
        blockNumber: pair * 100,
        poolAddress: address(pair * 10 + (role === "selected" ? 1 : 2)),
        tokenAddress: role === "selected" ? sharedToken : address(pair * 10 + 3),
        quoteAddress: QUOTE_TOKENS.weth,
        amountInRaw: "14000000000000000",
        feeTier: 10_000,
      });
    }
  }
  const entryManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, cases: entries };
  writeJson(entryManifestPath, entryManifest);
  const entryResults = entries.map((input, index) => ({
    input,
    status: "complete",
    actorAddress: address(999),
    amountInRaw: input.amountInRaw,
    quoteSpentRaw: input.amountInRaw,
    tokenReceivedRaw: String(1_000_000 + index),
    transactions: entryTransactions(),
    error: null,
  }));
  writeJson(entryReportPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    sourceManifestSha256: manifestCasesSha256(entries),
    results: entryResults,
  });

  const exits: OracleExitCase[] = [];
  const assignmentsByPair: unknown[] = [];
  for (let pair = 1; pair <= 2; pair += 1) {
    const selected = entries.find((row) => row.caseId === `pair-${pair}-selected`)!;
    const control = entries.find((row) => row.caseId === `pair-${pair}-control`)!;
    const assignments = POLICIES.map((policy, index) => {
      const offset = OFFSETS[index]!;
      for (const entry of [selected, control]) {
        exits.push({
          caseId: `${entry.caseId}-exit-b${offset}`,
          ammVersion: entry.ammVersion,
          entryBlockNumber: entry.blockNumber,
          exitBlockNumber: entry.blockNumber + offset,
          poolAddress: entry.poolAddress,
          tokenAddress: entry.tokenAddress,
          quoteAddress: entry.quoteAddress,
          tokenAmountRaw: entryResults.find((row) => row.input.caseId === entry.caseId)!.tokenReceivedRaw,
          feeTier: entry.feeTier!,
          horizonKey: `b${offset}`,
        });
      }
      return {
        policyKey: policy.key,
        exitOffsetBlocks: offset,
        exitBlockNumber: selected.blockNumber + offset,
        selectedExitCaseId: `${selected.caseId}-exit-b${offset}`,
        controlExitCaseId: `${control.caseId}-exit-b${offset}`,
        trigger: policy.kind === "consecutive_gate_failure" ? "consecutive_gate_failure" : "activity_expiry",
      };
    });
    assignmentsByPair.push({
      pairId: `pair-${pair}`,
      entryBlockNumber: selected.blockNumber,
      selectedEntryCaseId: selected.caseId,
      controlEntryCaseId: control.caseId,
      assignments,
    });
  }
  writeJson(exitManifestPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, cases: exits });
  const exitResults = exits.map((input) => {
    const pair = Number(input.caseId.match(/^pair-(\d+)/u)![1]);
    const selected = input.caseId.includes("-selected-");
    const recovered = selected ? (pair === 1 ? "16000000000000000" : "15000000000000000")
      : pair === 1 ? "14500000000000000" : "14200000000000000";
    return {
      input,
      status: "complete",
      actorAddress: address(999),
      tokenAmountAttemptedRaw: input.tokenAmountRaw,
      wethRecoveredRaw: recovered,
      transactions: exitTransactions(),
      error: null,
    };
  });
  writeJson(exitReportPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    sourceManifestSha256: manifestCasesSha256(exits),
    results: exitResults,
  });
  writeJson(sidecarPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    source: {
      configurationSha256: CONDITIONAL_EXIT_CONFIGURATION_SHA256,
      entryManifestSha256: fileSha(entryManifestPath),
      entryReportSha256: fileSha(entryReportPath),
    },
    policies: POLICIES,
    pairs: assignmentsByPair,
  });
  const blocks = [...new Set([...entries.map((row) => row.blockNumber), ...exits.map((row) => row.exitBlockNumber)])]
    .sort((a, b) => a - b)
    .map((blockNumber) => ({ blockNumber, baseFeePerGasWei: "1" }));
  writeJson(feePath, { schemaVersion: 1, generatedAt, methodology: "synthetic exact fee", blocks });
  return {
    root,
    entryManifestPath,
    entryReportPath,
    exitManifestPath,
    exitReportPath,
    sidecarPath,
    feePath,
    input: { entryManifestPath, entryReportPath, exitManifestPath, exitReportPath, policySidecarPath: sidecarPath, blockFeeIndexPath: feePath },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function refreshSidecarBindings(fixture: Fixture): void {
  const sidecar = readJson(fixture.sidecarPath);
  sidecar.source.entryManifestSha256 = fileSha(fixture.entryManifestPath);
  sidecar.source.entryReportSha256 = fileSha(fixture.entryReportPath);
  writeJson(fixture.sidecarPath, sidecar);
}

function entryTransactions(): unknown[] {
  return [transaction("fund_quote", true), transaction("approve_quote", true), transaction("buy", true)];
}
function exitTransactions(): unknown[] { return [transaction("approve_token", true), transaction("sell", true)]; }
function transaction(stage: string, succeeded: boolean): unknown {
  return { stage, submitted: true, succeeded, transactionHash: `0x${"1".repeat(64)}`, gasUsed: "100", error: null };
}
function address(value: number): `0x${string}` { return getAddress(`0x${value.toString(16).padStart(40, "0")}`); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function fileSha(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
