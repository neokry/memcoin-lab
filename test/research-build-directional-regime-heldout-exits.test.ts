import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import { buildDirectionalRegimeHeldoutExits } from "../src/research/build-directional-regime-heldout-exits.js";

const SOURCE_PATH = resolve("src/research/build-directional-regime-heldout-exits.ts");

test("applies independent 300 bps held-out eligibility and builds b150 exits", () => {
  const fixture = buildFixture();
  const built = buildDirectionalRegimeHeldoutExits(fixture.input);
  assert.deepEqual(built.eligibility.counts, { total: 4, eligible: 2, eligibleSignals: 2, eligibleControls: 0, causalNoTrade: 2, measurementFailure: 0 });
  assert.equal(built.exitManifest.cases.length, 2);
  assert.ok(built.exitManifest.cases.every((row) => row.exitBlockNumber - row.entryBlockNumber === 150));
  assert.ok(built.exitManifest.cases.every((row) => row.tokenAmountRaw === "1000"));
});

test("separates setup measurement failures from market no-trades", () => {
  const fixture = buildFixture();
  const report = readJson(fixture.input.entryResultPath);
  report.results[0] = failedResult(report.results[0].input, "setup_failed");
  report.results[1] = failedResult(report.results[1].input, "buy_reverted");
  writeJson(fixture.input.entryResultPath, report); rewriteFreeze(fixture);
  const built = buildDirectionalRegimeHeldoutExits(fixture.input);
  assert.equal(built.eligibility.cases[0]!.eligibility, "measurement_failure");
  assert.equal(built.eligibility.cases[1]!.eligibility, "causal_no_trade");
});

test("requires a complete manifest-bound result set", () => {
  const fixture = buildFixture(); const report = readJson(fixture.input.entryResultPath); report.results.pop(); writeJson(fixture.input.entryResultPath, report); rewriteFreeze(fixture);
  assert.throws(() => buildDirectionalRegimeHeldoutExits(fixture.input), /results are incomplete|checkpoint/u);
});

test("rejects source drift and output aliases", () => {
  const fixture = buildFixture(); const freeze = readJson(fixture.input.implementationFreezePath); freeze.builderSourceSha256 = "0".repeat(64); writeJson(fixture.input.implementationFreezePath, freeze);
  assert.throws(() => buildDirectionalRegimeHeldoutExits(fixture.input), /builder source drift/u);
  const clean = buildFixture();
  assert.throws(() => buildDirectionalRegimeHeldoutExits({ ...clean.input, eligibilityOutputPath: clean.input.entryResultPath }), /must be distinct/u);
});

function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), "heldout-exits-"));
  const input = { entryManifestPath: join(root, "manifest.json"), entryResultPath: join(root, "results.json"), attributionPath: join(root, "attribution.json"), exitPlanPath: join(root, "plan.json"), implementationFreezePath: join(root, "freeze.json"), eligibilityOutputPath: join(root, "eligibility.json"), exitManifestOutputPath: join(root, "exits.json") };
  const rawCases = [100, 600].flatMap((block, pair) => [0, 1].map((member) => ({ caseId: `directional-heldout-${block}-${member === 0 ? "signal" : "control"}`, ammVersion: "v2", blockNumber: block, poolAddress: address(pair * 2 + member + 1), tokenAddress: address(pair * 2 + member + 20), quoteAddress: QUOTE_TOKENS.weth, amountInRaw: "1000" })));
  const manifest = parseOracleManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: rawCases }); writeJson(input.entryManifestPath, manifest);
  writeJson(input.entryResultPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, sourceManifestSha256: manifestCasesSha256(manifest.cases), methodology: "fixture", summary: {}, results: manifest.cases.map((entry, index) => completeResult(entry, index % 2 === 0 ? 100 : index === 1 ? 400 : 1000)) });
  writeJson(input.attributionPath, { heldOut: true, containsOutcomeData: false, cases: Object.fromEntries(manifest.cases.map((entry, index) => [entry.caseId, { pairId: `directional-heldout-${entry.blockNumber}`, role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control", decisionBlock: entry.blockNumber }])) });
  writeJson(input.exitPlanPath, { heldOut: true, cases: manifest.cases.map((entry, index) => ({ caseId: `${entry.caseId}-exit-b150`, entryCaseId: entry.caseId, pairId: `directional-heldout-${entry.blockNumber}`, role: index % 2 === 0 ? "signal" : "same_epoch_rank_two_control", ammVersion: entry.ammVersion, entryBlockNumber: entry.blockNumber, exitBlockNumber: entry.blockNumber + 150, poolAddress: entry.poolAddress, tokenAddress: entry.tokenAddress, quoteAddress: entry.quoteAddress, feeTier: null })) });
  rewriteFreeze({ input }); return { input };
}

function rewriteFreeze(fixture: { input: ReturnType<typeof buildFixture>["input"] } | { input: any }): void {
  const input = fixture.input;
  writeJson(input.implementationFreezePath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, status: "frozen_after_complete_heldout_entries_before_exit_manifest", builderSourcePath: SOURCE_PATH, builderSourceSha256: hashFile(SOURCE_PATH), expectedCases: 4, hashes: { entryManifestSha256: hashFile(input.entryManifestPath), entryResultSha256: hashFile(input.entryResultPath), attributionSha256: hashFile(input.attributionPath), exitPlanSha256: hashFile(input.exitPlanPath) } });
}
function completeResult(input: any, loss: number): any { return { input, status: "complete", actorAddress: address(999), amountInRaw: "1000", quoteSpentRaw: "1000", entryFillBps: 10_000, expectedBuyAmountRaw: "1000", tokenReceivedRaw: "1000", buyOutputVsExpectedBps: 10_000, expectedSellAmountRaw: "900", sellProceedsRaw: "900", sellOutputVsExpectedBps: 10_000, quoteRecoveredRaw: "900", roundTripReturnBps: 10_000 - loss, roundTripLossBps: loss, transactions: [], error: null }; }
function failedResult(input: any, status: string): any { return { ...completeResult(input, 100), status, tokenReceivedRaw: null, quoteRecoveredRaw: null, roundTripReturnBps: null, roundTripLossBps: null }; }
function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function hashFile(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
