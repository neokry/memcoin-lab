import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import {
  ORACLE_EXIT_STATUSES,
  parseOracleExitManifest,
  type OracleExitCase,
  type OracleExitReport,
  type OracleExitResult,
} from "../src/oracle/types.js";
import {
  seedEquivalentSearcherExits,
  seedEquivalentSearcherExitValues,
} from "../src/research/seed-equivalent-searcher-exits.js";

test("seeds only complete strictly equivalent results in target order with provenance", () => {
  const sourceA = exitCase("source-a", 1);
  const sourceB = exitCase("source-b", 2);
  const targetA = { ...sourceA, caseId: "target-a" };
  const targetB = { ...sourceB, caseId: "target-b" };
  const targetUnmatched = exitCase("target-unmatched", 3);
  const sourceManifest = manifest([sourceA, sourceB]);
  const targetManifest = manifest([targetB, targetUnmatched, targetA]);
  const sourceReport = report(sourceManifest.cases, [
    result(sourceA, "complete", "11"),
    result(sourceB, "sell_reverted", null),
  ]);
  const reportHash = hashJson(sourceReport);
  const seeded = seedEquivalentSearcherExitValues({
    targetManifestValue: targetManifest,
    sources: [{ manifestValue: sourceManifest, reportValue: sourceReport, reportSha256: reportHash }],
    generatedAt: 999,
  });

  assert.deepEqual(seeded.report.results.map((row) => row.input.caseId), ["target-a"]);
  assert.deepEqual(seeded.report.results[0]!.input, targetA);
  assert.equal(seeded.report.results[0]!.wethRecoveredRaw, "11");
  assert.equal(seeded.report.sourceManifestSha256, manifestCasesSha256(targetManifest.cases));
  assert.equal(seeded.report.summary.complete, 1);
  for (const status of ORACLE_EXIT_STATUSES.filter((status) => status !== "complete")) {
    assert.equal(seeded.report.summary[status], 0);
  }
  assert.deepEqual(seeded.mappings, [{
    sourceReportSha256: reportHash,
    sourceCaseId: "source-a",
    targetCaseId: "target-a",
  }]);
  assert.match(seeded.report.methodology, new RegExp(reportHash, "u"));
  assert.match(seeded.report.methodology, /source-a/u);
  assert.match(seeded.report.methodology, /target-a/u);
});

test("preserves existing partial results and remains checkpoint-compatible", () => {
  const sourceCase = exitCase("source", 1);
  const existingCase = { ...sourceCase, caseId: "target-existing" };
  const seededCase = { ...sourceCase, caseId: "target-seeded" };
  const targetManifest = manifest([seededCase, existingCase]);
  const sourceManifest = manifest([sourceCase]);
  const existingResult = result(existingCase, "setup_failed", null);
  const sourceReport = report(sourceManifest.cases, [result(sourceCase, "complete", "12")]);
  const seeded = seedEquivalentSearcherExitValues({
    targetManifestValue: targetManifest,
    existingTargetReportValue: report(targetManifest.cases, [existingResult]),
    existingTargetReportSha256: "a".repeat(64),
    sources: [{
      manifestValue: sourceManifest,
      reportValue: sourceReport,
      reportSha256: "b".repeat(64),
    }],
    generatedAt: 1,
  });
  assert.deepEqual(seeded.report.results.map((row) => row.input.caseId), ["target-seeded", "target-existing"]);
  assert.equal(seeded.report.results[1], existingResult);
  assert.equal(seeded.report.summary.complete, 1);
  assert.equal(seeded.report.summary.setup_failed, 1);

  const root = mkdtempSync(join(tmpdir(), "equivalent-exit-checkpoint-"));
  try {
    const path = join(root, "report.json");
    writeJson(path, seeded.report);
    const loaded = loadOracleCheckpoint<OracleExitCase, OracleExitResult>({
      path,
      cases: targetManifest.cases,
      sourceManifestSha256: manifestCasesSha256(targetManifest.cases),
    });
    assert.equal(loaded.size, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preserves repeatability-divergent existing results and still seeds missing equivalents", () => {
  const sourceCase = exitCase("source", 1);
  const existingCase = { ...sourceCase, caseId: "target-existing" };
  const missingCase = { ...sourceCase, caseId: "target-missing" };
  const targetManifest = manifest([existingCase, missingCase]);
  const sourceManifest = manifest([sourceCase]);
  const transaction = {
    stage: "sell" as const,
    submitted: true,
    succeeded: true,
    transactionHash: `0x${"1".repeat(64)}`,
    gasUsed: "100000",
    error: null,
  };
  const existingResult = {
    ...result(existingCase, "complete", "12"),
    transactions: [{ ...transaction, gasUsed: "103876" }],
  };
  const sourceResult = {
    ...result(sourceCase, "complete", "12"),
    transactions: [transaction],
  };
  const sourceReportHash = "b".repeat(64);
  const seeded = seedEquivalentSearcherExitValues({
    targetManifestValue: targetManifest,
    existingTargetReportValue: report(targetManifest.cases, [existingResult]),
    existingTargetReportSha256: "a".repeat(64),
    sources: [{
      manifestValue: sourceManifest,
      reportValue: report(sourceManifest.cases, [sourceResult]),
      reportSha256: sourceReportHash,
    }],
    generatedAt: 1,
  });

  assert.equal(seeded.report.results[0], existingResult);
  assert.deepEqual(seeded.report.results.map((row) => row.input.caseId), [
    "target-existing",
    "target-missing",
  ]);
  assert.deepEqual(seeded.existingEquivalentDivergences, [{
    targetCaseId: "target-existing",
    sourceCaseId: "source",
    sourceReportSha256: sourceReportHash,
    differingTopLevelFields: ["transactions"],
  }]);
  assert.match(seeded.report.methodology, /existingEquivalentDivergences/u);
  assert.deepEqual(seeded.mappings.map((mapping) => mapping.targetCaseId), ["target-missing"]);
});

test("rejects digest, embedded identity, strict field, and conflicting result mismatches", () => {
  const sourceCase = exitCase("source", 1);
  const target = { ...sourceCase, caseId: "target" };
  const sourceManifest = manifest([sourceCase]);
  const goodReport = report(sourceManifest.cases, [result(sourceCase, "complete", "10")]);
  assert.throws(() => seedEquivalentSearcherExitValues({
    targetManifestValue: manifest([target]),
    sources: [{
      manifestValue: sourceManifest,
      reportValue: { ...goodReport, sourceManifestSha256: "0".repeat(64) },
      reportSha256: "a".repeat(64),
    }],
  }), /digest/u);

  const changedInput = structuredClone(goodReport) as any;
  changedInput.results[0].input.exitBlockNumber += 1;
  assert.throws(() => seedEquivalentSearcherExitValues({
    targetManifestValue: manifest([target]),
    sources: [{ manifestValue: sourceManifest, reportValue: changedInput, reportSha256: "a".repeat(64) }],
  }), /exactly match/u);

  const nonEquivalentTarget = { ...target, exitAt: 123 };
  const unmatched = seedEquivalentSearcherExitValues({
    targetManifestValue: manifest([nonEquivalentTarget]),
    sources: [{ manifestValue: sourceManifest, reportValue: goodReport, reportSha256: "a".repeat(64) }],
  });
  assert.equal(unmatched.report.results.length, 0);

  const conflictingReport = report(sourceManifest.cases, [result(sourceCase, "complete", "999")]);
  assert.throws(() => seedEquivalentSearcherExitValues({
    targetManifestValue: manifest([target]),
    sources: [
      { manifestValue: sourceManifest, reportValue: goodReport, reportSha256: "a".repeat(64) },
      { manifestValue: sourceManifest, reportValue: conflictingReport, reportSha256: "b".repeat(64) },
    ],
  }), /Conflicting complete equivalent/u);
});

test("file transform validates hashes and refuses to overwrite source artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "equivalent-exit-seeder-"));
  try {
    const targetManifestPath = join(root, "target-manifest.json");
    const sourceManifestPath = join(root, "source-manifest.json");
    const sourceReportPath = join(root, "source-report.json");
    const outputPath = join(root, "output-report.json");
    const sourceCase = exitCase("source", 1);
    const targetCase = { ...sourceCase, caseId: "target" };
    const targetManifest = manifest([targetCase]);
    const sourceManifest = manifest([sourceCase]);
    writeJson(targetManifestPath, targetManifest);
    writeJson(sourceManifestPath, sourceManifest);
    writeJson(sourceReportPath, report(sourceManifest.cases, [result(sourceCase, "complete", "10")]));
    const seeded = seedEquivalentSearcherExits({
      targetManifestPath,
      sources: [{ manifestPath: sourceManifestPath, reportPath: sourceReportPath }],
      outputPath,
    });
    const written = JSON.parse(readFileSync(outputPath, "utf8")) as OracleExitReport;
    assert.deepEqual(written, seeded.report);
    assert.deepEqual(parseOracleExitManifest(targetManifest), targetManifest);

    assert.throws(() => seedEquivalentSearcherExits({
      targetManifestPath,
      sources: [{ manifestPath: sourceManifestPath, reportPath: sourceReportPath }],
      outputPath: sourceReportPath,
    }), /may not overwrite/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function manifest(cases: readonly OracleExitCase[]) {
  return parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 100, cases }, { allowEmpty: true });
}

function exitCase(caseId: string, ordinal: number): OracleExitCase {
  return {
    caseId,
    ammVersion: "v3",
    entryBlockNumber: 1_000,
    exitBlockNumber: 1_100 + ordinal,
    poolAddress: address(ordinal),
    tokenAddress: address(ordinal + 100),
    quoteAddress: QUOTE_TOKENS.weth,
    tokenAmountRaw: "1000",
    feeTier: 10_000,
    horizonKey: "h100",
    exitAt: 1_700_000_000_000 + ordinal,
  };
}

function report(cases: readonly OracleExitCase[], results: readonly OracleExitResult[]): OracleExitReport {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 200,
    sourceManifestSha256: manifestCasesSha256(cases),
    methodology: "fixture",
    results,
    summary: {} as OracleExitReport["summary"],
  };
}

function result(input: OracleExitCase, status: OracleExitResult["status"], recovered: string | null): OracleExitResult {
  return {
    input,
    status,
    actorAddress: address(999),
    forkBlockNumber: input.exitBlockNumber,
    deployment: null,
    balanceSeed: null,
    tokenAmountAttemptedRaw: input.tokenAmountRaw,
    tokenBalanceBeforeSellRaw: input.tokenAmountRaw,
    tokenAmountSoldRaw: status === "complete" ? input.tokenAmountRaw : null,
    tokenAmountRemainingRaw: status === "complete" ? "0" : null,
    expectedWethRaw: recovered,
    wethRecoveredRaw: recovered,
    sellOutputVsExpectedBps: status === "complete" ? 10_000 : null,
    quoteError: null,
    transactions: [],
    transferabilityCaveat: "fixture",
    error: status === "complete" ? null : "fixture failure",
  };
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function address(ordinal: number): Address {
  return `0x${ordinal.toString(16).padStart(40, "0")}`;
}
