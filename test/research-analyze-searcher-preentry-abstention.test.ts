import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeSearcherPreentryAbstention,
  PREENTRY_HYPOTHESIS_ADDRESS,
  splitChronologicalUnseenTokens,
} from "../src/research/analyze-searcher-preentry-abstention.js";

test("chronological split embargoes boundary rows and never reuses a token", () => {
  const tokens = Array.from({ length: 12 }, (_, index) => address(index + 1));
  tokens[7] = tokens[0]!;
  tokens[10] = tokens[8]!;
  const blocks = [0, 1_000, 2_000, 3_000, 4_000, 5_000, 5_200, 6_000, 7_000, 7_200, 8_000, 9_000];
  const split = splitChronologicalUnseenTokens(blocks.map((openedBlock, index) => ({
    episodeId: `episode-${index}`,
    tokenAddress: tokens[index]!,
    openedBlock,
  })), 500);
  assert.deepEqual(split.trainEpisodeIds, ["episode-0", "episode-1", "episode-2", "episode-3", "episode-4", "episode-5"]);
  assert.deepEqual(split.validationEpisodeIds, ["episode-8"]);
  assert.deepEqual(split.testEpisodeIds, ["episode-11"]);
  assert.equal(split.excludedByEmbargo, 2);
  assert.equal(split.excludedSeenToken, 2);
  const membership = [split.trainEpisodeIds, split.validationEpisodeIds, split.testEpisodeIds].flat();
  assert.equal(new Set(membership).size, membership.length);
});

test("builds a deterministic actor-hypothesis report with exact source binding", () => {
  const fixture = createFixture();
  try {
    const first = analyzeSearcherPreentryAbstention({ ...fixture.input, generatedAt: 9_999, bootstrapIterations: 100 });
    const second = analyzeSearcherPreentryAbstention({ ...fixture.input, generatedAt: 9_999, bootstrapIterations: 100 });
    assert.deepEqual(first, second);
    assert.deepEqual((first.summary as any).splitEpisodes, { train: 12, validation: 6, test: 6 });
    assert.equal((first as any).methodology.forbiddenLiveInputs.includes("actor identity"), true);
    assert.equal((first as any).developmentOnly, true);
    assert.equal((first as any).promotionEligible, false);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputPath, "utf8")), first);
  } finally { fixture.cleanup(); }
});

test("requires an exact preregistration binding before a result can advance", () => {
  const fixture = createFixture();
  try {
    const preregistrationPath = join(fixture.root, "freeze.json");
    writePreregistration(preregistrationPath, fixture, 100);
    const report = analyzeSearcherPreentryAbstention({
      ...fixture.input,
      preregistrationPath,
      bootstrapIterations: 100,
      generatedAt: 9_999,
    }) as any;
    assert.equal(report.actorFreeControlValidationGate.preregisteredBeforeProductionTestRead, true);
    const freeze = JSON.parse(readFileSync(preregistrationPath, "utf8"));
    freeze.actorFreeControlValidationGate.testScoreAucMinimum = 0.54;
    writeJson(preregistrationPath, freeze);
    assert.throws(() => analyzeSearcherPreentryAbstention({
      ...fixture.input,
      preregistrationPath,
      bootstrapIterations: 100,
    }), /preregistration does not match/u);
  } finally { fixture.cleanup(); }
});

test("validation model choice is independent of all test-period labels and outcomes", () => {
  const fixture = createFixture();
  try {
    const before = analyzeSearcherPreentryAbstention({ ...fixture.input, generatedAt: 1, bootstrapIterations: 50 }) as any;
    const edge = JSON.parse(readFileSync(fixture.edgePath, "utf8"));
    const execution = JSON.parse(readFileSync(fixture.executionPath, "utf8"));
    for (const row of edge.episodes.filter((value: any) => value.openedBlock >= 18_000)) flipOutcome(row);
    for (const row of execution.episodes.filter((value: any) => value.openedBlock >= 18_000)) flipOutcome(row);
    writeJson(fixture.edgePath, edge);
    writeJson(fixture.executionPath, execution);
    const after = analyzeSearcherPreentryAbstention({ ...fixture.input, generatedAt: 1, bootstrapIterations: 50 }) as any;
    assert.equal(after.chosen.fraction, before.chosen.fraction);
    assert.equal(after.chosen.threshold, before.chosen.threshold);
    assert.deepEqual(after.thresholdCandidates, before.thresholdCandidates);
    assert.deepEqual(after.scoreAuc.train, before.scoreAuc.train);
    assert.deepEqual(after.scoreAuc.validation, before.scoreAuc.validation);
    assert.notEqual(after.scoreAuc.test, before.scoreAuc.test);
    assert.notDeepEqual(after.chosen.classification.test, before.chosen.classification.test);
  } finally { fixture.cleanup(); }
});

test("fails closed on join mismatches, malformed causal fields, and source aliases", async (t) => {
  await t.test("missing execution episode", () => {
    const fixture = createFixture();
    try {
      const source = JSON.parse(readFileSync(fixture.executionPath, "utf8"));
      source.episodes.pop();
      writeJson(fixture.executionPath, source);
      assert.throws(() => analyzeSearcherPreentryAbstention({ ...fixture.input, bootstrapIterations: 1 }), /episode join mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("duplicate edge episode", () => {
    const fixture = createFixture();
    try {
      const source = JSON.parse(readFileSync(fixture.edgePath, "utf8"));
      source.episodes.push(source.episodes[0]);
      writeJson(fixture.edgePath, source);
      assert.throws(() => analyzeSearcherPreentryAbstention({ ...fixture.input, expectedEpisodeCount: 25, bootstrapIterations: 1 }), /Duplicate edge episode/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("null pool age", () => {
    const fixture = createFixture();
    try {
      const source = JSON.parse(readFileSync(fixture.edgePath, "utf8"));
      source.episodes[0].blocksSincePoolCreation = null;
      writeJson(fixture.edgePath, source);
      assert.throws(() => analyzeSearcherPreentryAbstention({ ...fixture.input, bootstrapIterations: 1 }), /blocksSincePoolCreation must be/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("output hard-links a source", () => {
    const fixture = createFixture();
    try {
      rmSync(fixture.outputPath, { force: true });
      linkSync(fixture.edgePath, fixture.outputPath);
      assert.throws(() => analyzeSearcherPreentryAbstention({ ...fixture.input, bootstrapIterations: 1 }), /may not overwrite a source/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly edgePath: string;
  readonly executionPath: string;
  readonly outputPath: string;
  readonly input: {
    readonly edgeReportPath: string;
    readonly executionReportPath: string;
    readonly outputPath: string;
    readonly expectedEpisodeCount: number;
  };
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "preentry-abstention-"));
  const edgePath = join(root, "edge.json");
  const executionPath = join(root, "execution.json");
  const outputPath = join(root, "output.json");
  const edges: any[] = [];
  const executions: any[] = [];
  for (let index = 0; index < 24; index += 1) {
    const target = index % 2 === 0;
    const profitable = target;
    const netPnlRaw = profitable ? String(2_000 + index) : String(-1_000 - index);
    const netReturnBps = profitable ? 2_000 + index : -1_000 - index;
    const common = {
      episodeId: `episode-${index}`,
      address: PREENTRY_HYPOTHESIS_ADDRESS,
      tokenAddress: address(1_000 + index),
      openedBlock: index * 1_000,
      profitable,
      netPnlRaw,
      netReturnBps,
    };
    edges.push({
      ...common,
      blocksSincePoolCreation: target ? 1_000 + index : 5 + index,
      priorSwaps: target ? 100 + index : 10 + index,
      priorBuys: target ? 80 + index : 2,
      priorSells: target ? 20 : 8 + index,
      priorUniqueRecipients: target ? 50 + index : 2,
      sameBlockPriorSwaps: target ? 3 : 0,
    });
    executions.push({
      ...common,
      capitalRaw: "10000",
      continuationClass: target ? "externally_confirmed_every_add" : "one_buy",
      pricePathClass: target ? "averaging_up" : "one_buy",
    });
  }
  writeJson(edgePath, { schemaVersion: 2, episodes: edges });
  writeJson(executionPath, { schemaVersion: 1, episodes: executions });
  return {
    root,
    edgePath,
    executionPath,
    outputPath,
    input: { edgeReportPath: edgePath, executionReportPath: executionPath, outputPath, expectedEpisodeCount: 24 },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function flipOutcome(row: any): void {
  const target = row.pricePathClass === undefined ? row.profitable : row.pricePathClass === "averaging_up";
  row.profitable = !target;
  row.netPnlRaw = row.profitable ? "2500" : "-1500";
  row.netReturnBps = row.profitable ? 2_500 : -1_500;
  if (row.pricePathClass !== undefined) {
    row.continuationClass = target ? "one_buy" : "externally_confirmed_every_add";
    row.pricePathClass = target ? "one_buy" : "averaging_up";
  }
}

function writePreregistration(path: string, fixture: Fixture, bootstrapIterations: number): void {
  const analyzerSourcePath = join(process.cwd(), "src/research/analyze-searcher-preentry-abstention.ts");
  writeJson(path, {
    schemaVersion: 1,
    developmentOnly: true,
    targetAddress: PREENTRY_HYPOTHESIS_ADDRESS,
    expectedEpisodeCount: 24,
    edgeReport: { path: fixture.edgePath, sha256: sha256(readFileSync(fixture.edgePath)) },
    executionReport: { path: fixture.executionPath, sha256: sha256(readFileSync(fixture.executionPath)) },
    analyzerSource: { path: analyzerSourcePath, sha256: sha256(readFileSync(analyzerSourcePath)) },
    targetLabel: "profitable episode with nonmechanical averaging-up continuation",
    features: ["logPoolAge", "logPriorSwaps", "buyShare", "logRecipients", "logSameBlockPriorSwaps"],
    modelSpecification: "train-AUC-directed weighted standardized public-feature score; validation selects a top-score fraction",
    candidateFractions: [0.05, 0.1, 0.2, 0.3, 0.4],
    embargoBlocks: 500,
    bootstrapIterations,
    bootstrapSeed: "searcher-preentry-abstention-token-bootstrap-v1",
    actorFreeControlValidationGate: {
      validationPrecisionLiftBpsExclusiveMinimum: 0,
      validationClusterBootstrap95LowerBpsExclusiveMinimum: 0,
      testScoreAucMinimum: 0.55,
      testSelectedEpisodesMinimum: 100,
      testTargetHitsMinimum: 20,
      testPrecisionLiftBpsMinimum: 500,
      testClusterBootstrap95LowerBpsExclusiveMinimum: 0,
      requirePositiveTestSelectedCapitalMedianLeaveBestFiveAndChronologicalHalves: true,
    },
  });
}

function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
