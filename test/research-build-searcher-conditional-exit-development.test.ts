import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  buildSearcherConditionalExitDevelopment,
  CONDITIONAL_EXIT_CONFIGURATION_SHA256,
  type BuildConditionalExitDevelopmentInput,
} from "../src/research/build-searcher-conditional-exit-development.js";

test("builds 248 pair-policy assignments with identical selected/control timing and deduplicated exits", () => {
  const fixture = createFixture();
  try {
    const before = sourcePaths(fixture).map((path) => readFileSync(path));
    const built = buildSearcherConditionalExitDevelopment(fixture.input);
    assert.equal(built.policySidecar.pairs.length, 31);
    assert.equal(built.policySidecar.policies.length, 4);
    assert.equal(built.exitManifest.cases.length, 236);
    assert.equal(built.policySidecar.source.configurationSha256, CONDITIONAL_EXIT_CONFIGURATION_SHA256);
    for (const pair of built.policySidecar.pairs) {
      assert.equal(pair.assignments.length, 4);
      for (const assignment of pair.assignments) {
        assert.equal(assignment.exitBlockNumber, pair.entryBlockNumber + assignment.exitOffsetBlocks);
        const selected = built.exitManifest.cases.find((row) => row.caseId === assignment.selectedExitCaseId)!;
        const control = built.exitManifest.cases.find((row) => row.caseId === assignment.controlExitCaseId)!;
        assert.equal(selected.exitBlockNumber - selected.entryBlockNumber, assignment.exitOffsetBlocks);
        assert.equal(control.exitBlockNumber - control.entryBlockNumber, assignment.exitOffsetBlocks);
      }
    }
    const b150 = built.exitManifest.cases.find((row) => row.horizonKey === "b150")!;
    assert.equal(b150.caseId, `${entryId(b150.caseId)}-exit-b150`);
    assert.ok(/^\d+$/u.test(b150.tokenAmountRaw));
    assert.deepEqual(sourcePaths(fixture).map((path) => readFileSync(path)), before);
    assert.deepEqual(JSON.parse(readFileSync(fixture.exitOutputPath, "utf8")), built.exitManifest);
    assert.deepEqual(JSON.parse(readFileSync(fixture.sidecarOutputPath, "utf8")), built.policySidecar);
    assertOutcomeFree(built.policySidecar);
  } finally { fixture.cleanup(); }
});

test("fails closed on configuration drift, source binding drift, leakage, and aliases", async (t) => {
  await t.test("configuration bytes", () => {
    const fixture = createFixture();
    try {
      writeFileSync(fixture.configurationPath, `${readFileSync(fixture.configurationPath, "utf8")}\n`);
      assert.throws(() => buildSearcherConditionalExitDevelopment(fixture.input), /not the exact frozen/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("entry report binding", () => {
    const fixture = createFixture();
    try {
      writeFileSync(fixture.entryReportPath, `${readFileSync(fixture.entryReportPath, "utf8")}\n`);
      assert.throws(() => buildSearcherConditionalExitDevelopment(fixture.input), /source binding mismatch for entryReport/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("trajectory leakage", () => {
    const fixture = createFixture();
    try {
      const trajectory = JSON.parse(readFileSync(fixture.trajectoryPath, "utf8"));
      trajectory.cases[0].futureReturn = 1;
      writeFileSync(fixture.trajectoryPath, `${JSON.stringify(trajectory)}\n`);
      assert.throws(() => buildSearcherConditionalExitDevelopment(fixture.input), /futureReturn is forbidden/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("source overwrite", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => buildSearcherConditionalExitDevelopment({
        ...fixture.input,
        exitManifestOutputPath: fixture.entryManifestPath,
      }), /may not overwrite a source/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly configurationPath: string;
  readonly trajectoryPath: string;
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitOutputPath: string;
  readonly sidecarOutputPath: string;
  readonly input: BuildConditionalExitDevelopmentInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "conditional-exit-development-"));
  const configurationPath = copy(root, "configuration.json", "config/searcher-conditional-exit-development-v1.json");
  const trajectoryPath = copy(root, "trajectories.json", "data/research/searcher-repeat-confirmation-trajectories-development-v1.json");
  const entryManifestPath = copy(root, "entries.json", "data/oracle/searcher-repeat-confirmation-development-v1-entry.json");
  const entryReportPath = copy(root, "entry-report.json", "data/oracle/searcher-repeat-confirmation-development-v1-entry-report.json");
  const exitOutputPath = join(root, "exits.json");
  const sidecarOutputPath = join(root, "sidecar.json");
  return {
    root,
    configurationPath,
    trajectoryPath,
    entryManifestPath,
    entryReportPath,
    exitOutputPath,
    sidecarOutputPath,
    input: {
      configurationPath,
      trajectoryPath,
      entryManifestPath,
      entryReportPath,
      exitManifestOutputPath: exitOutputPath,
      policySidecarOutputPath: sidecarOutputPath,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function copy(root: string, name: string, source: string): string {
  const target = join(root, name);
  copyFileSync(resolve(source), target);
  return target;
}

function sourcePaths(fixture: Fixture): readonly string[] {
  return [fixture.configurationPath, fixture.trajectoryPath, fixture.entryManifestPath, fixture.entryReportPath];
}

function entryId(exitCaseId: string): string {
  return exitCaseId.replace(/-exit-b\d+$/u, "");
}

function assertOutcomeFree(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) { candidate.forEach(visit); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase();
      for (const term of ["actor", "wallet", "outcome", "return", "pnl", "future"]) {
        assert.equal(normalized.includes(term), false, `forbidden key ${key}`);
      }
      visit(nested);
    }
  };
  visit(value);
}
