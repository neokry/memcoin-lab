import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { evaluateSearcherStagedEntryDevelopment } from "../src/research/evaluate-searcher-staged-entry-development.js";

test("accounts for reserved cash, multi-stage gas, matched chronology, and deterministic exit failure", () => {
  const root = mkdtempSync(join(tmpdir(), "staged-entry-evaluation-"));
  try {
    const paths = fixture(root);
    const report = evaluateSearcherStagedEntryDevelopment({ ...paths, generatedAt: 999 });
    assert.equal(report.caseOutcomes.length, 124);
    assert.deepEqual(report.passingPolicies, ["public-pyramid-1b", "public-pyramid-10b"]);
    assert.ok(report.summaries["public-pyramid-1b:all"]!.selected.meanBps > 0);
    assert.ok(report.summaries["public-pyramid-1b:all"]!.matchedDelta.bootstrap95.lowerBps > 0);
    const reverted = report.caseOutcomes.filter((row) => row.exitStatus === "sell_reverted");
    assert.equal(reverted.length, 2);
    assert.ok(reverted.every((row) => row.exitProceedsRaw === "0" && BigInt(row.exitGasRaw) > 0n));
    assert.deepEqual(JSON.parse(readFileSync(paths.outputPath, "utf8")), report);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("rejects a drifted bound entry report", () => {
  const root = mkdtempSync(join(tmpdir(), "staged-entry-evaluation-drift-"));
  try {
    const paths = fixture(root);
    const value = JSON.parse(readFileSync(paths.baseEntryReportPath, "utf8"));
    value.generatedAt = 2;
    writeJson(paths.baseEntryReportPath, value);
    assert.throws(() => evaluateSearcherStagedEntryDevelopment(paths), /Sidecar source mismatch/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fixture(root: string): {
  exitAttributionPath: string; baseEntryReportPath: string; addEntryReportPath: string;
  exitReportPath: string; baseBlockFeePath: string; stagedBlockFeePath: string; outputPath: string;
} {
  const baseEntryReportPath = join(root, "base.json");
  const addEntryReportPath = join(root, "adds.json");
  const exitReportPath = join(root, "exits.json");
  const exitAttributionPath = join(root, "sidecar.json");
  const baseBlockFeePath = join(root, "base-fees.json");
  const stagedBlockFeePath = join(root, "staged-fees.json");
  const outputPath = join(root, "evaluation.json");
  const baseResults: any[] = [];
  const exitResults: any[] = [];
  const plans: any[] = [];
  const baseFees: any[] = [];
  const exitFees: any[] = [];
  for (let index = 0; index < 62; index += 1) {
    const pairId = `pair-${Math.floor(index / 2)}`;
    const role = index % 2 === 0 ? "selected" : "control";
    const baseCaseId = `${pairId}-${role}`;
    const entryBlock = 10_000 + index * 10;
    const exitBlock = entryBlock + 150;
    const exitCaseId = `${baseCaseId}-exit`;
    const input = { caseId: baseCaseId, ammVersion: "v2", blockNumber: entryBlock,
      poolAddress: address(1_000 + index), tokenAddress: address(2_000 + index), quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: "14000000000000000" };
    baseResults.push({ input, status: "complete", amountInRaw: input.amountInRaw,
      quoteSpentRaw: input.amountInRaw, tokenReceivedRaw: "1000000",
      transactions: [transaction("approve_quote", 100), transaction("buy", 100)] });
    const exitInput = { caseId: exitCaseId, ammVersion: "v2", entryBlockNumber: entryBlock, exitBlockNumber: exitBlock,
      poolAddress: input.poolAddress, tokenAddress: input.tokenAddress, quoteAddress: input.quoteAddress,
      tokenAmountRaw: "1000000" };
    const reverted = index === 1;
    exitResults.push({ input: exitInput, status: reverted ? "sell_reverted" : "complete",
      tokenAmountAttemptedRaw: "1000000", wethRecoveredRaw: reverted ? null : role === "selected" ? "21000000000000000" : "14000000000000000",
      transactions: [transaction("approve_token", 100), transaction("sell", 100, !reverted)] });
    for (const policyId of ["public-pyramid-1b", "public-pyramid-10b"]) plans.push({
      planId: `${baseCaseId}-${policyId}`, policyId, baseCaseId, pairId, role, exitCaseId, exitBlock,
      acquisitionCaseIds: [baseCaseId], acquisitionTokenAmountsRaw: ["1000000"], totalTokenAmountRaw: "1000000",
      reservedCapitalRaw: "70000000000000000", deployedCapitalRaw: "14000000000000000", idleCapitalRaw: "56000000000000000",
    });
    baseFees.push({ blockNumber: entryBlock, baseFeePerGasWei: "1" });
    exitFees.push({ blockNumber: exitBlock, baseFeePerGasWei: "1" });
  }
  writeJson(baseEntryReportPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, results: baseResults });
  writeJson(addEntryReportPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, results: [] });
  writeJson(exitReportPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, results: exitResults });
  writeJson(baseBlockFeePath, { schemaVersion: 1, generatedAt: 1, blocks: baseFees });
  writeJson(stagedBlockFeePath, { schemaVersion: 1, generatedAt: 1, blocks: exitFees });
  writeJson(exitAttributionPath, {
    schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, developmentOnly: true, promotionEligible: false,
    source: {
      baseEntryReportPath: { path: baseEntryReportPath, sha256: sha256(readFileSync(baseEntryReportPath)) },
      addEntryReportPath: { path: addEntryReportPath, sha256: sha256(readFileSync(addEntryReportPath)) },
    },
    plans,
  });
  return { exitAttributionPath, baseEntryReportPath, addEntryReportPath, exitReportPath,
    baseBlockFeePath, stagedBlockFeePath, outputPath };
}

function transaction(stage: string, gas: number, succeeded = true): any {
  return { stage, submitted: true, succeeded, transactionHash: "0x1", gasUsed: String(gas), error: succeeded ? null : "reverted" };
}
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function address(value: number): `0x${string}` { return `0x${value.toString(16).padStart(40, "0")}`; }
