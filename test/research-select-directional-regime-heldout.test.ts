import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { selectDirectionalRegimeHeldout } from "../src/research/select-directional-regime-heldout.js";

const SOURCE_PATH = resolve("src/research/select-directional-regime-heldout.ts");

test("selects frozen held-out V3 leaders with development reuse and spacing bans", () => {
  const fixture = buildFixture();
  const report = selectDirectionalRegimeHeldout(fixture.input);
  assert.equal(report.verdict, "heldout_selection_ready");
  assert.equal(report.feasibility.heldoutEpochs, 7);
  assert.equal(report.feasibility.gateAndVetoPassingEpochs, 5);
  assert.equal(report.feasibility.reuseSkipped, 1);
  assert.equal(report.feasibility.spacingSkipped, 1);
  assert.equal(report.feasibility.emittedPairs, 3);
  assert.deepEqual(report.pairs.map((row) => row.decisionBlock), [300, 500, 700]);
  assert.ok(report.pairs.every((row) => row.members[0].ammVersion === "v3"));
  assert.equal(report.containsOutcomeData, false);
});

test("emits an explicit insufficient-sample verdict without changing selected pairs", () => {
  const fixture = buildFixture();
  const policy = JSON.parse(readFileSync(fixture.input.heldoutPolicyPath, "utf8")) as { selection: Record<string, unknown> };
  policy.selection.minimumSignalsForValidHeldOutTest = 4;
  writeFileSync(fixture.input.heldoutPolicyPath, `${JSON.stringify(policy, null, 2)}\n`);
  rewriteFreeze(fixture);
  const report = selectDirectionalRegimeHeldout(fixture.input);
  assert.equal(report.verdict, "heldout_insufficient_sample");
  assert.equal(report.pairs.length, 3);
});

test("rejects changed source bytes and selector implementation drift", () => {
  const fixture = buildFixture();
  const freeze = JSON.parse(readFileSync(fixture.input.implementationFreezePath, "utf8")) as Record<string, unknown>;
  freeze.selectorSourceSha256 = "0".repeat(64);
  writeFileSync(fixture.input.implementationFreezePath, `${JSON.stringify(freeze, null, 2)}\n`);
  assert.throws(() => selectDirectionalRegimeHeldout(fixture.input), /selector source drift/);
});

test("rejects a held-out output that aliases any immutable source", () => {
  const fixture = buildFixture();
  assert.throws(() => selectDirectionalRegimeHeldout({ ...fixture.input, outputPath: fixture.input.riskVetoValidationPath }), /may not overwrite/);
});

interface Fixture {
  readonly directory: string;
  readonly input: {
    readonly regimeDatabasePath: string;
    readonly regimeReportPath: string;
    readonly gateCandidatesPath: string;
    readonly developmentAttributionPath: string;
    readonly riskVetoSelectionPath: string;
    readonly riskVetoValidationPath: string;
    readonly heldoutPolicyPath: string;
    readonly implementationFreezePath: string;
    readonly outputPath: string;
  };
}

function buildFixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "directional-heldout-"));
  const paths = {
    regimeDatabasePath: join(directory, "regime.sqlite"),
    regimeReportPath: join(directory, "regime-report.json"),
    gateCandidatesPath: join(directory, "gate.json"),
    developmentAttributionPath: join(directory, "development.json"),
    riskVetoSelectionPath: join(directory, "risk-selection.json"),
    riskVetoValidationPath: join(directory, "risk-validation.json"),
    heldoutPolicyPath: join(directory, "policy.json"),
    implementationFreezePath: join(directory, "freeze.json"),
    outputPath: join(directory, "heldout.json"),
  };
  const report = { schemaVersion: 1, fixture: true };
  writeFileSync(paths.regimeReportPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(paths.gateCandidatesPath, readFileSync(resolve("config/directional-regime-gate-candidates-v1.json")));
  const developmentToken = address(1);
  writeFileSync(paths.developmentAttributionPath, `${JSON.stringify({ containsOutcomeData: false, cases: { old: { tokenAddress: developmentToken } } }, null, 2)}\n`);
  writeFileSync(paths.riskVetoSelectionPath, `${JSON.stringify({ verdict: "candidate_selected_for_internal_validation", selectedCandidate: { id: "amm_v3_only", value: "v3" } }, null, 2)}\n`);
  writeFileSync(paths.riskVetoValidationPath, `${JSON.stringify({ verdict: "internal_validation_pass", heldOutDataRead: false }, null, 2)}\n`);
  buildDatabase(paths.regimeDatabasePath, report, developmentToken);

  const policy = JSON.parse(readFileSync(resolve("config/directional-regime-heldout-policy-v1.json"), "utf8")) as { sources: Record<string, unknown>; chronology: Record<string, unknown>; selection: Record<string, unknown> };
  policy.chronology.firstHeldOutDecisionBlock = 100;
  policy.chronology.lastHeldOutDecisionBlock = 1000;
  policy.selection.minimumDecisionSpacingBlocks = 100;
  policy.selection.maximumSignals = 3;
  policy.selection.minimumSignalsForValidHeldOutTest = 2;
  bindPolicySources(policy.sources, paths);
  writeFileSync(paths.heldoutPolicyPath, `${JSON.stringify(policy, null, 2)}\n`);
  writeFreeze(paths.heldoutPolicyPath, paths.implementationFreezePath);
  return { directory, input: paths };
}

function buildDatabase(path: string, report: unknown, developmentToken: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE build_metadata (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    CREATE TABLE regime_epochs (
      decision_block INTEGER PRIMARY KEY,
      market_buy_share_bps INTEGER NOT NULL,
      leader_market_buy_share_bps INTEGER,
      leader_to_second_buy_flow_bps INTEGER,
      leader_persistence_epochs INTEGER NOT NULL
    );
    CREATE TABLE regime_members (
      decision_block INTEGER NOT NULL, rank INTEGER NOT NULL, pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL, amm_version TEXT NOT NULL, created_block INTEGER NOT NULL,
      first_swap_block INTEGER NOT NULL, launch_age_blocks INTEGER NOT NULL,
      recency_blocks INTEGER NOT NULL, short_swaps INTEGER NOT NULL, short_buys INTEGER NOT NULL,
      short_sells INTEGER NOT NULL, short_recipients INTEGER NOT NULL,
      short_buy_quote_raw TEXT NOT NULL, short_sell_quote_raw TEXT NOT NULL,
      short_net_quote_raw TEXT NOT NULL, short_buy_share_bps INTEGER NOT NULL,
      short_market_buy_share_bps INTEGER NOT NULL, baseline_swaps INTEGER NOT NULL,
      baseline_buys INTEGER NOT NULL, baseline_sells INTEGER NOT NULL,
      baseline_recipients INTEGER NOT NULL, baseline_buy_quote_raw TEXT NOT NULL,
      baseline_sell_quote_raw TEXT NOT NULL, buy_rate_acceleration_bps INTEGER,
      route_count INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO build_metadata VALUES (?, ?)").run("report", JSON.stringify(report));
  const blocks = [100, 200, 300, 350, 500, 700, 900];
  for (const [index, block] of blocks.entries()) {
    db.prepare("INSERT INTO regime_epochs VALUES (?, 7000, 3000, 20000, 4)").run(block);
    const signalAmm = block === 200 || block === 900 ? "v2" : "v3";
    const signalToken = block === 100 ? developmentToken : address(index * 2 + 10);
    insertMember(db, block, 1, signalToken, signalAmm, index * 2 + 20);
    insertMember(db, block, 2, address(index * 2 + 11), "v2", index * 2 + 21);
  }
  db.close();
}

function insertMember(db: DatabaseSync, block: number, rank: number, token: string, amm: string, poolSeed: number): void {
  db.prepare(`INSERT INTO regime_members VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, 2, 20, 15, 5, 10,
    '50000000000000000', '10000000000000000', '40000000000000000',
    8000, 2000, 100, 50, 50, 30,
    '100000000000000000', '80000000000000000', 12000, 1
  )`).run(block, rank, address(poolSeed), token, amm, block - 100, block - 50, 50);
}

function bindPolicySources(sources: Record<string, unknown>, paths: Fixture["input"]): void {
  sources.regimeDatabasePath = paths.regimeDatabasePath;
  sources.regimeDatabaseSha256 = hashFile(paths.regimeDatabasePath);
  sources.regimeReportPath = paths.regimeReportPath;
  sources.regimeReportSha256 = hashFile(paths.regimeReportPath);
  sources.gateCandidatesPath = paths.gateCandidatesPath;
  sources.gateCandidatesSha256 = hashFile(paths.gateCandidatesPath);
  sources.developmentAttributionPath = paths.developmentAttributionPath;
  sources.developmentAttributionSha256 = hashFile(paths.developmentAttributionPath);
  sources.riskVetoSelectionPath = paths.riskVetoSelectionPath;
  sources.riskVetoSelectionSha256 = hashFile(paths.riskVetoSelectionPath);
  sources.riskVetoValidationPath = paths.riskVetoValidationPath;
  sources.riskVetoValidationSha256 = hashFile(paths.riskVetoValidationPath);
}

function rewriteFreeze(fixture: Fixture): void { writeFreeze(fixture.input.heldoutPolicyPath, fixture.input.implementationFreezePath); }
function writeFreeze(policyPath: string, freezePath: string): void {
  writeFileSync(freezePath, `${JSON.stringify({ schemaVersion: 1, chainId: 4663, generatedAt: 1, status: "frozen_before_heldout_feature_selection", policySha256: hashFile(policyPath), selectorSourcePath: SOURCE_PATH, selectorSourceSha256: hashFile(SOURCE_PATH) }, null, 2)}\n`);
}
function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function hashFile(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
