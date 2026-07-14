import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { evaluateDirectionalRegimeRiskVeto } from "../src/research/evaluate-directional-regime-risk-veto.js";

const SOURCE_PATH = resolve("src/research/evaluate-directional-regime-risk-veto.ts");

test("passes a positive heavy-tail validation while keeping winner-removal diagnostic", () => {
  const fixture = buildFixture();
  const report = evaluateDirectionalRegimeRiskVeto(fixture.input);
  assert.equal(report.verdict, "internal_validation_pass");
  assert.equal(report.signal.fixedNotionalCapitalReturnBps, 1000);
  assert.equal(report.signal.medianReturnBps, -1000);
  assert.equal(report.signal.leaveBestOneOutReturnBps, -1000);
  assert.equal(report.signal.positiveChronologicalSegments, 1);
  assert.equal(report.aggregateOnlyNoPerCaseReturns, true);
  assert.equal("outcomes" in report, false);
});

test("fails when fixed-notional return, probability, and bankroll criteria fail", () => {
  const fixture = buildFixture();
  const evaluation = JSON.parse(readFileSync(fixture.input.evaluationPath, "utf8")) as { outcomes: Array<Record<string, unknown>> };
  for (const row of evaluation.outcomes.filter((row) => row.role === "signal" && Number(row.decisionBlock) >= 4)) {
    row.netPnlRaw = "-9000";
    row.netReturnBps = -9000;
  }
  writeFileSync(fixture.input.evaluationPath, `${JSON.stringify(evaluation, null, 2)}\n`);
  const report = evaluateDirectionalRegimeRiskVeto(fixture.input);
  assert.equal(report.verdict, "internal_validation_fail");
  assert.equal(report.promotionCriteria.fixedNotionalCapitalReturnPositive, false);
  assert.equal(report.promotionCriteria.endingBankrollAboveInitial, false);
});

test("does not let discovery outcomes affect one-shot validation metrics", () => {
  const fixture = buildFixture();
  const first = evaluateDirectionalRegimeRiskVeto(fixture.input);
  const evaluation = JSON.parse(readFileSync(fixture.input.evaluationPath, "utf8")) as { outcomes: Array<Record<string, unknown>> };
  for (const row of evaluation.outcomes.filter((row) => Number(row.decisionBlock) <= 3)) {
    row.netPnlRaw = "999999";
    row.netReturnBps = 999999;
  }
  writeFileSync(fixture.input.evaluationPath, `${JSON.stringify(evaluation, null, 2)}\n`);
  const second = evaluateDirectionalRegimeRiskVeto({ ...fixture.input, outputPath: join(fixture.directory, "validation-two.json") });
  assert.deepEqual(second.signal, first.signal);
  assert.deepEqual(second.pairedControl, first.pairedControl);
  assert.deepEqual(second.promotionCriteria, first.promotionCriteria);
});

test("rejects selection and evaluator source drift", () => {
  const fixture = buildFixture();
  const freeze = JSON.parse(readFileSync(fixture.input.implementationFreezePath, "utf8")) as Record<string, unknown>;
  freeze.evaluatorSourceSha256 = "0".repeat(64);
  writeFileSync(fixture.input.implementationFreezePath, `${JSON.stringify(freeze, null, 2)}\n`);
  assert.throws(() => evaluateDirectionalRegimeRiskVeto(fixture.input), /evaluator source drift/);
});

interface Fixture {
  readonly directory: string;
  readonly input: {
    readonly protocolPath: string;
    readonly selectionPath: string;
    readonly implementationFreezePath: string;
    readonly attributionPath: string;
    readonly evaluationPath: string;
    readonly outputPath: string;
  };
}

function buildFixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "directional-veto-validation-"));
  const protocolPath = join(directory, "protocol.json");
  const selectionPath = join(directory, "selection.json");
  const implementationFreezePath = join(directory, "freeze.json");
  const attributionPath = join(directory, "attribution.json");
  const evaluationPath = join(directory, "evaluation.json");
  const outputPath = join(directory, "validation.json");
  const protocol = JSON.parse(readFileSync(resolve("config/directional-regime-risk-veto-study-v1.json"), "utf8")) as Record<string, unknown>;
  const boundaries = protocol.dataBoundaries as Record<string, unknown>;
  boundaries.expectedPairs = 6;
  boundaries.discoveryPairs = 3;
  boundaries.internalValidationPairs = 3;
  const validation = protocol.internalValidation as Record<string, unknown>;
  validation.minimumResolvedSignals = 3;
  validation.bootstrapIterations = 1000;
  validation.minimumBootstrapProbabilityPositiveBps = 6000;
  writeFileSync(protocolPath, `${JSON.stringify(protocol, null, 2)}\n`);

  const cases: Record<string, unknown> = {};
  const outcomes: Array<Record<string, unknown>> = [];
  const signalReturns = [0, 0, 0, -1000, -1000, 5000];
  for (let index = 0; index < 6; index += 1) {
    const signalId = `signal-${index}`;
    const controlId = `control-${index}`;
    const pairId = `pair-${index}`;
    for (const [caseId, role] of [[signalId, "signal"], [controlId, "same_epoch_rank_two_control"]] as const) {
      cases[caseId] = {
        caseId,
        pairId,
        role,
        decisionBlock: index + 1,
        ammVersion: "v3",
        marketFeatures: {},
        memberFeatures: {},
      };
    }
    outcomes.push(outcome(signalId, pairId, "signal", index + 1, signalReturns[index]!));
    outcomes.push(outcome(controlId, pairId, "same_epoch_rank_two_control", index + 1, -2000));
  }
  writeFileSync(attributionPath, `${JSON.stringify({ containsOutcomeData: false, cases }, null, 2)}\n`);
  writeFileSync(evaluationPath, `${JSON.stringify({ heldOutDataRead: false, outcomes }, null, 2)}\n`);
  const validationPairIds = ["pair-3", "pair-4", "pair-5"];
  writeFileSync(selectionPath, `${JSON.stringify({
    verdict: "candidate_selected_for_internal_validation",
    validationOutcomeDataUsed: false,
    sources: { protocolSha256: hashFile(protocolPath) },
    split: { validationPairIdentitySha256: hashText(JSON.stringify(validationPairIds)) },
    selectedCandidate: { id: "amm_v3_only", field: "ammVersion", operator: "eq", value: "v3" },
  }, null, 2)}\n`);
  writeFileSync(implementationFreezePath, `${JSON.stringify({
    schemaVersion: 1,
    chainId: 4663,
    generatedAt: 1,
    status: "frozen_after_discovery_selection_before_internal_validation",
    protocolSha256: hashFile(protocolPath),
    selectionSha256: hashFile(selectionPath),
    evaluatorSourcePath: SOURCE_PATH,
    evaluatorSourceSha256: hashFile(SOURCE_PATH),
  }, null, 2)}\n`);
  return { directory, input: { protocolPath, selectionPath, implementationFreezePath, attributionPath, evaluationPath, outputPath } };
}

function outcome(caseId: string, pairId: string, role: string, decisionBlock: number, returnBps: number): Record<string, unknown> {
  return { caseId, pairId, role, decisionBlock, status: "resolved", capitalRaw: "10000", netPnlRaw: String(returnBps), netReturnBps: returnBps };
}
function hashFile(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
