import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { selectDirectionalRegimeRiskVeto } from "../src/research/select-directional-regime-risk-veto.js";

const SOURCE_PATH = resolve("src/research/select-directional-regime-risk-veto.ts");

test("selects on the chronological discovery split without using validation outcomes", () => {
  const fixture = buildFixture();
  const first = selectDirectionalRegimeRiskVeto(fixture.input);
  assert.equal(first.verdict, "candidate_selected_for_internal_validation");
  assert.equal(first.selectedCandidate?.id, "recent");
  assert.equal(first.split.discoveryPairs, 4);
  assert.equal(first.split.internalValidationPairs, 2);
  assert.equal(first.validationOutcomeDataUsed, false);

  const evaluation = JSON.parse(readFileSync(fixture.input.evaluationPath, "utf8")) as { outcomes: Array<Record<string, unknown>> };
  for (const row of evaluation.outcomes.slice(4)) {
    row.netPnlRaw = "999999";
    row.netReturnBps = 999999;
  }
  writeFileSync(fixture.input.evaluationPath, `${JSON.stringify(evaluation, null, 2)}\n`);
  rewriteProtocolAndFreeze(fixture);
  const second = selectDirectionalRegimeRiskVeto({ ...fixture.input, outputPath: join(fixture.directory, "selection-two.json") });
  assert.deepEqual(second.selectedCandidate, first.selectedCandidate);
  assert.deepEqual(second.candidates, first.candidates);
  assert.deepEqual(second.baselineDiscovery, first.baselineDiscovery);
});

test("returns no candidate when minimum retention and positive discovery return both fail", () => {
  const fixture = buildFixture();
  const evaluation = JSON.parse(readFileSync(fixture.input.evaluationPath, "utf8")) as { outcomes: Array<Record<string, unknown>> };
  for (const row of evaluation.outcomes.slice(0, 4)) {
    row.netPnlRaw = "-100";
    row.netReturnBps = -100;
  }
  writeFileSync(fixture.input.evaluationPath, `${JSON.stringify(evaluation, null, 2)}\n`);
  rewriteProtocolAndFreeze(fixture);
  const report = selectDirectionalRegimeRiskVeto(fixture.input);
  assert.equal(report.verdict, "no_eligible_candidate");
  assert.equal(report.selectedCandidate, null);
  assert.ok(report.candidates.every((row) => !row.eligibleForSelection));
});

test("rejects a split that is not strictly chronological", () => {
  const fixture = buildFixture();
  const attribution = JSON.parse(readFileSync(fixture.input.attributionPath, "utf8")) as { cases: Record<string, Record<string, unknown>> };
  attribution.cases["case-4"]!.decisionBlock = 4;
  writeFileSync(fixture.input.attributionPath, `${JSON.stringify(attribution, null, 2)}\n`);
  rewriteProtocolAndFreeze(fixture);
  assert.throws(() => selectDirectionalRegimeRiskVeto(fixture.input), /strictly chronological/);
});

test("rejects protocol, data, and selector source drift", () => {
  const fixture = buildFixture();
  const freeze = JSON.parse(readFileSync(fixture.input.implementationFreezePath, "utf8")) as Record<string, unknown>;
  freeze.selectorSourceSha256 = "0".repeat(64);
  writeFileSync(fixture.input.implementationFreezePath, `${JSON.stringify(freeze, null, 2)}\n`);
  assert.throws(() => selectDirectionalRegimeRiskVeto(fixture.input), /Selector source drift/);
});

interface Fixture {
  readonly directory: string;
  readonly input: {
    readonly protocolPath: string;
    readonly implementationFreezePath: string;
    readonly attributionPath: string;
    readonly evaluationPath: string;
    readonly outputPath: string;
  };
}

function buildFixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "directional-risk-veto-"));
  const attributionPath = join(directory, "attribution.json");
  const evaluationPath = join(directory, "evaluation.json");
  const protocolPath = join(directory, "protocol.json");
  const implementationFreezePath = join(directory, "freeze.json");
  const outputPath = join(directory, "selection.json");
  const rows = [
    { block: 1, amm: "v2", recency: 10, pnl: 100 },
    { block: 2, amm: "v2", recency: 20, pnl: 300 },
    { block: 3, amm: "v2", recency: 50, pnl: -100 },
    { block: 4, amm: "v3", recency: 60, pnl: -100 },
    { block: 5, amm: "v3", recency: 10, pnl: -9000 },
    { block: 6, amm: "v3", recency: 10, pnl: -9000 },
  ];
  const cases = Object.fromEntries(rows.map((row, index) => {
    const id = `case-${index}`;
    return [id, {
      caseId: id,
      pairId: `pair-${index}`,
      role: "signal",
      decisionBlock: row.block,
      ammVersion: row.amm,
      marketFeatures: {
        leaderPersistenceEpochs: 4,
        leaderMarketBuyShareBps: 3000,
        leaderToSecondBuyFlowBps: 20_000,
        marketBuyShareBps: 7000,
      },
      memberFeatures: {
        launchAgeBlocks: 2000,
        recencyBlocks: row.recency,
        shortBuyShareBps: 9000,
        buyRateAccelerationBps: 12_000,
        shortRecipients: 25,
      },
    }];
  }));
  writeFileSync(attributionPath, `${JSON.stringify({
    schemaVersion: 1,
    developmentOnly: true,
    containsOutcomeData: false,
    cases,
  }, null, 2)}\n`);
  writeFileSync(evaluationPath, `${JSON.stringify({
    schemaVersion: 1,
    developmentOnly: true,
    heldOutDataRead: false,
    outcomes: rows.map((row, index) => ({
      caseId: `case-${index}`,
      pairId: `pair-${index}`,
      role: "signal",
      decisionBlock: row.block,
      status: "resolved",
      capitalRaw: "10000",
      netPnlRaw: String(row.pnl),
      netReturnBps: row.pnl,
    })),
  }, null, 2)}\n`);
  const production = JSON.parse(readFileSync(resolve("config/directional-regime-risk-veto-study-v1.json"), "utf8")) as Record<string, unknown>;
  const boundaries = production.dataBoundaries as Record<string, unknown>;
  boundaries.expectedPairs = 6;
  boundaries.discoveryPairs = 4;
  boundaries.internalValidationPairs = 2;
  const selection = production.candidateSelection as Record<string, unknown>;
  selection.minimumResolvedDiscoverySignals = 2;
  selection.bootstrapIterations = 1000;
  production.candidates = [
    { id: "v2", field: "ammVersion", operator: "eq", value: "v2" },
    { id: "recent", field: "memberFeatures.recencyBlocks", operator: "lte", value: 25 },
    { id: "v3", field: "ammVersion", operator: "eq", value: "v3" },
  ];
  const sources = production.sources as Record<string, unknown>;
  sources.attributionPath = attributionPath;
  sources.exactEvaluationPath = evaluationPath;
  sources.attributionSha256 = hashFile(attributionPath);
  sources.exactEvaluationSha256 = hashFile(evaluationPath);
  writeFileSync(protocolPath, `${JSON.stringify(production, null, 2)}\n`);
  writeFreeze(protocolPath, implementationFreezePath);
  return { directory, input: { protocolPath, implementationFreezePath, attributionPath, evaluationPath, outputPath } };
}

function rewriteProtocolAndFreeze(fixture: Fixture): void {
  const protocol = JSON.parse(readFileSync(fixture.input.protocolPath, "utf8")) as { sources: Record<string, unknown> };
  protocol.sources.attributionSha256 = hashFile(fixture.input.attributionPath);
  protocol.sources.exactEvaluationSha256 = hashFile(fixture.input.evaluationPath);
  writeFileSync(fixture.input.protocolPath, `${JSON.stringify(protocol, null, 2)}\n`);
  writeFreeze(fixture.input.protocolPath, fixture.input.implementationFreezePath);
}

function writeFreeze(protocolPath: string, freezePath: string): void {
  writeFileSync(freezePath, `${JSON.stringify({
    schemaVersion: 1,
    chainId: 4663,
    generatedAt: 1,
    status: "frozen_before_real_feature_outcome_selection",
    protocolSha256: hashFile(protocolPath),
    selectorSourcePath: SOURCE_PATH,
    selectorSourceSha256: hashFile(SOURCE_PATH),
  }, null, 2)}\n`);
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
