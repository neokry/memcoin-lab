import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QUOTE_TOKENS } from "../src/constants.js";
import { buildPrechainScenarios, loadPrechainProtocol } from "../src/research/directional-prechain-exact.js";

test("freezes signal identity while changing only delay and notional", () => {
  const fixture = makeFixture();
  const index = buildPrechainScenarios(fixture.protocolPath, fixture.outputDirectory);
  assert.equal(index.scenarios.length, 3);

  const latency = readJson(join(fixture.outputDirectory, "latency-d5-usd25-entries.json"));
  assert.equal(latency.cases.length, 2);
  assert.equal(latency.cases[0].blockNumber, 105);
  assert.equal(latency.cases[0].amountInRaw, "2500");
  assert.equal(latency.cases[0].selection.originalCaseId, "signal-100");

  const usd2 = readJson(join(fixture.outputDirectory, "size-usd-e8-200000000-entries.json"));
  assert.equal(usd2.cases[0].blockNumber, 100);
  assert.equal(usd2.cases[0].amountInRaw, "200");
  assert.deepEqual(usd2.cases.map((row: any) => row.selection.originalCaseId), ["signal-100", "signal-200"]);
});

test("rejects drift in a protocol-bound source", () => {
  const fixture = makeFixture();
  writeFileSync(fixture.entryManifestPath, `${readFileSync(fixture.entryManifestPath, "utf8")}\n`);
  assert.throws(() => loadPrechainProtocol(fixture.protocolPath), /source drift/u);
});

function makeFixture(): { protocolPath: string; outputDirectory: string; entryManifestPath: string } {
  const root = mkdtempSync(join(tmpdir(), "directional-prechain-"));
  const outputDirectory = join(root, "output");
  const entryManifestPath = join(root, "entries.json");
  const attributionPath = join(root, "attribution.json");
  writeJson(entryManifestPath, { schemaVersion: 1, chainId: 4663, generatedAt: 1, cases: [entry("signal-100", 100, 1), entry("signal-200", 200, 2), entry("control-100", 100, 3)] });
  writeJson(attributionPath, { cases: { "signal-100": { role: "signal", decisionBlock: 100 }, "signal-200": { role: "signal", decisionBlock: 200 }, "control-100": { role: "same_epoch_rank_two_control", decisionBlock: 100 } } });
  const placeholders = Object.fromEntries(["selection", "entry-results", "eligibility", "exit-results", "fees", "policy"].map((name) => { const path = join(root, `${name}.json`); writeJson(path, { name }); return [name, path]; }));
  const sources: Record<string, string> = {};
  bind(sources, "heldoutSelection", placeholders.selection!); bind(sources, "heldoutEntryManifest", entryManifestPath); bind(sources, "heldoutEntryResults", placeholders["entry-results"]!); bind(sources, "heldoutAttribution", attributionPath); bind(sources, "heldoutEligibility", placeholders.eligibility!); bind(sources, "heldoutExitResults", placeholders["exit-results"]!); bind(sources, "heldoutBlockFees", placeholders.fees!); bind(sources, "heldoutPolicy", placeholders.policy!);
  const protocolPath = join(root, "protocol.json");
  writeJson(protocolPath, {
    schemaVersion: 1, chainId: 4663, generatedAt: 1, status: "frozen_before_new_delayed_entry_small_notional_and_fault_injection_runs", sources,
    commonEvaluation: { expectedSignals: 2, maximumImmediateRoundTripLossBps: 300, maximumMeasurementFailureRateBps: 500, minimumPositiveChronologicalSegments: 2, maximumPeakToTroughDrawdownBps: 2000 },
    latencyStress: { entryDelayBlocks: [5], promotionCriticalDelayBlocks: [5], notionalUsdE8: "2500000000", gatesAtEveryPromotionCriticalDelay: { resolvedSignalsAtLeast: 2 } },
    smallNotionalGasStress: { notionalUsdE8: ["200000000", "300000000"], gasMultiplierBps: [10000, 20000, 50000], approvalModes: ["cold_quote_and_token", "warm_quote_cold_token"] },
  });
  return { protocolPath, outputDirectory, entryManifestPath };
}

function entry(caseId: string, blockNumber: number, seed: number): any {
  return { caseId, ammVersion: "v3", blockNumber, poolAddress: address(seed), tokenAddress: address(seed + 10), quoteAddress: QUOTE_TOKENS.weth, amountInRaw: "2500", feeTier: 3000 };
}
function address(seed: number): string { return `0x${seed.toString(16).padStart(40, "0")}`; }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function bind(target: Record<string, string>, stem: string, path: string): void { target[`${stem}Path`] = path; target[`${stem}Sha256`] = createHash("sha256").update(readFileSync(path)).digest("hex"); }
