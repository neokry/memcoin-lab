import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  FIRST_STRICT_GATED_DECISION_BLOCK,
  LAST_STRICT_GATED_DECISION_BLOCK,
  MAXIMUM_STRICT_GATED_PAIRS,
  selectSearcherStrictGatedReplay,
} from "../src/research/select-searcher-strict-gated-replay.js";

const BOUNDARY_SCHEDULE_BLOCK = 6_270_892;
const FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY = 6_270_992;
const SOURCE_START_BLOCK = 6_249_292;
const SOURCE_END_BLOCK = 7_354_523;

test("applies strict gates, quarantine, boundary, and reuse vetoes without rank fallthrough", () => {
  const quarantined = address(1);
  const selectedA = address(5);
  const controlA = address(4);
  const alternateSelected = address(7);
  const alternateControl = address(10);
  const fixture = createFixture([
    epoch(BOUNDARY_SCHEDULE_BLOCK, [
      member(address(2), 10),
      member(address(3), 9, { poolAgeBlocks: 46 }),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(quarantined, 100),
      member(controlA, 30, { poolAgeBlocks: 46 }),
      member(selectedA, 20),
      member(address(6), 19),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 100, [
      member(selectedA, 40),
      member(alternateSelected, 39),
      member(address(8), 30, { recencyBlocks: 4 }),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 200, [
      member(address(9), 40),
      member(controlA, 30, { buyShareBps: 5_000 }),
      member(alternateControl, 29, { poolAgeBlocks: 46 }),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 300, [
      member(address(11), 20),
      member(address(12), 19, { priorSwaps: 1 }),
    ]),
  ], [quarantined]);

  const first = run(fixture, "first-manifest.json", "first-report.json");
  const second = run(fixture, "second-manifest.json", "second-report.json");

  assert.equal(
    readFileSync(join(fixture.root, "first-manifest.json"), "utf8"),
    readFileSync(join(fixture.root, "second-manifest.json"), "utf8"),
  );
  assert.equal(
    readFileSync(join(fixture.root, "first-report.json"), "utf8"),
    readFileSync(join(fixture.root, "second-report.json"), "utf8"),
  );
  assert.deepEqual(second, first);

  assert.equal(FIRST_STRICT_GATED_DECISION_BLOCK, 6_270_893);
  assert.equal(first.manifest.cases.length, 4);
  assert.deepEqual(first.manifest.cases.map((entry) => ({
    block: entry.decisionBlock,
    role: entry.role,
    token: entry.tokenAddress.toLowerCase(),
    rank: entry.originalModelRank,
  })), [
    { block: FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, role: "selected", token: selectedA, rank: 3 },
    { block: FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, role: "control", token: controlA, rank: 2 },
    { block: FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 300, role: "selected", token: address(11), rank: 1 },
    { block: FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 300, role: "control", token: address(12), rank: 2 },
  ]);
  assert.equal(first.manifest.cases.some((entry) => entry.tokenAddress.toLowerCase() === quarantined), false);
  assert.equal(first.manifest.cases.some((entry) => entry.tokenAddress.toLowerCase() === alternateSelected), false);
  assert.equal(first.manifest.cases.some((entry) => entry.tokenAddress.toLowerCase() === alternateControl), false);

  assert.deepEqual(first.report.epochDecisions.map((decision) => decision.skipReason), [
    null,
    "original_selected_previously_used",
    "original_control_previously_used",
    null,
  ]);
  assert.equal(first.report.epochDecisions[0]!.quarantinedMembersExcluded, 1);
  assert.equal(first.report.epochDecisions[0]!.originalSelected!.originalModelRank, 3);
  assert.equal(first.report.epochDecisions[1]!.originalSelected!.tokenAddress.toLowerCase(), selectedA);
  assert.equal(first.report.epochDecisions[2]!.originalControl!.tokenAddress.toLowerCase(), controlA);
  assert.equal(first.report.summary.emittedPairs, 2);
  assert.equal(first.report.summary.skippedEpochs, 2);
  assert.equal(first.report.summary.quarantinedMembersExcluded, 1);
  assert.equal(first.report.evaluation.firstPermittedDecisionBlock, FIRST_STRICT_GATED_DECISION_BLOCK);
  assert.equal(first.report.evaluation.lastPermittedDecisionBlock, LAST_STRICT_GATED_DECISION_BLOCK);
  assert.match(first.manifest.sources.formalPreregistration.sha256, /^[0-9a-f]{64}$/u);

  for (const replayCase of first.manifest.cases) {
    assert.equal(replayCase.causalFeatures.cutoffBlock, replayCase.decisionBlock - 1);
    assert.equal(replayCase.role === "selected", replayCase.gatePredicates.passesAll);
    assert.deepEqual(Object.keys(replayCase.gatePredicates), [
      "poolAgeBlocksAtMost45",
      "recencyBlocksAtMost3",
      "priorSwapsAtLeast2",
      "buyShareBpsExactly10000",
      "passesAll",
    ]);
  }
  assertNoForbiddenKeys(first.manifest);
  assertNoForbiddenKeys(first.report);
});

test("breaks exact frozen-score ties by lowercase token address", () => {
  const fixture = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(30), 5),
      member(address(10), 5, { poolAgeBlocks: 46 }),
      member(address(20), 5),
      member(address(40), 5, { recencyBlocks: 4 }),
    ]),
  ], [address(999)], 0);

  const result = run(fixture);
  assert.deepEqual(result.manifest.cases.map((entry) => ({
    role: entry.role,
    token: entry.tokenAddress.toLowerCase(),
    rank: entry.originalModelRank,
  })), [
    { role: "selected", token: address(20), rank: 2 },
    { role: "control", token: address(10), rank: 1 },
  ]);
  assert.equal(result.report.summary.exactScoreTies, 3);
});

test("requires the exact preregistered evaluation range and first-150 cap", () => {
  const fixture = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(101), 10), member(address(102), 9, { poolAgeBlocks: 46 }),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 100, [
      member(address(103), 10), member(address(104), 9, { poolAgeBlocks: 46 }),
    ]),
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 200, [
      member(address(105), 10), member(address(106), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);

  const result = run(fixture);
  assert.equal(result.manifest.evaluation.startBlock, FIRST_STRICT_GATED_DECISION_BLOCK);
  assert.equal(result.manifest.evaluation.endBlock, LAST_STRICT_GATED_DECISION_BLOCK);
  assert.equal(result.manifest.evaluation.maximumPairs, MAXIMUM_STRICT_GATED_PAIRS);
  assert.equal(result.report.summary.emittedPairs, 3);
  assert.equal(result.report.summary.stopReason, "evaluation_range_exhausted");

  assert.throws(() => selectSearcherStrictGatedReplay({
    ...baseInput(fixture),
    evaluationStartBlock: FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY + 100,
    evaluationEndBlock: LAST_STRICT_GATED_DECISION_BLOCK,
    maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
    manifestOutputPath: join(fixture.root, "range-manifest.json"),
    reportOutputPath: join(fixture.root, "range-report.json"),
  }), /must exactly match the formal preregistration/u);
  assert.throws(() => selectSearcherStrictGatedReplay({
    ...baseInput(fixture),
    evaluationStartBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
    evaluationEndBlock: LAST_STRICT_GATED_DECISION_BLOCK,
    maximumPairs: MAXIMUM_STRICT_GATED_PAIRS - 1,
    manifestOutputPath: join(fixture.root, "over-manifest.json"),
    reportOutputPath: join(fixture.root, "over-report.json"),
  }), /must exactly match the formal preregistration/u);
});

test("fails closed on preregistered digest mismatch or contract mutation", () => {
  const digestMismatch = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(151), 10), member(address(152), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  mutateJson(digestMismatch.preregistrationPath, (root) => {
    const provenance = root.provenance as Record<string, unknown>;
    provenance.frozenModelSha256 = "0".repeat(64);
  });
  assert.throws(() => run(digestMismatch), /Frozen model digest does not match/u);

  const contractMutation = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(153), 10), member(address(154), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  mutateJson(contractMutation.preregistrationPath, (root) => {
    const gate = root.publicGate as Record<string, unknown>;
    gate.maximumPoolAgeBlocks = 46;
  });
  assert.throws(() => run(contractMutation), /maximumPoolAgeBlocks must equal 45/u);

  const stopRuleMutation = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(155), 10), member(address(156), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  mutateJson(stopRuleMutation.preregistrationPath, (root) => {
    const selection = root.caseSelection as Record<string, unknown>;
    selection.stopRule = "first_149_valid_unique_pairs_or_exhaust_frozen_schedule";
  });
  assert.throws(() => run(stopRuleMutation), /stopRule must equal/u);
});

test("rejects noncausal rows and malformed source schemas", () => {
  const noncausal = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(201), 10), member(address(202), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  const noncausalDatabase = new DatabaseSync(noncausal.databasePath);
  noncausalDatabase.prepare(`
    UPDATE exogenous_epoch_members SET last_swap_block = decision_block
    WHERE token_address = ?
  `).run(address(201));
  noncausalDatabase.close();
  refreshDatabaseDigest(noncausal);
  assert.throws(() => run(noncausal), /Noncausal or inconsistent public fields/u);
  assert.equal(existsSync(join(noncausal.root, "manifest.json")), false);

  const malformed = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(203), 10), member(address(204), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  const malformedDatabase = new DatabaseSync(malformed.databasePath);
  malformedDatabase.exec("ALTER TABLE exogenous_epoch_members ADD COLUMN future_value REAL");
  malformedDatabase.close();
  refreshDatabaseDigest(malformed);
  assert.throws(() => run(malformed), /source schema mismatch/u);
});

test("keeps every source immutable and rejects source-output aliases", () => {
  const fixture = createFixture([
    epoch(FIRST_SCHEDULED_BLOCK_AFTER_BOUNDARY, [
      member(address(301), 10), member(address(302), 9, { poolAgeBlocks: 46 }),
    ]),
  ], [address(999)]);
  const before = sourceHashes(fixture);
  const result = run(fixture);
  assert.deepEqual(sourceHashes(fixture), before);
  assert.equal(result.report.sources.sourceStability.status, "verified_unchanged");
  assert.equal(result.report.sources.exogenousEpochs.sqliteSha256, before.database);
  assert.equal(result.report.sources.frozenModel.sha256, before.model);
  assert.equal(result.report.sources.failedReplayQuarantine.sha256, before.failedReplay);
  assert.equal(result.report.sources.formalPreregistration.sha256, before.preregistration);

  const aliasPath = join(fixture.root, "model-alias.json");
  linkSync(fixture.modelPath, aliasPath);
  assert.throws(() => selectSearcherStrictGatedReplay({
    ...baseInput(fixture),
    evaluationStartBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
    evaluationEndBlock: LAST_STRICT_GATED_DECISION_BLOCK,
    maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
    manifestOutputPath: aliasPath,
    reportOutputPath: join(fixture.root, "alias-report.json"),
  }), /may not overwrite or alias source artifacts/u);
});

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
  readonly modelPath: string;
  readonly failedReplayPath: string;
  readonly preregistrationPath: string;
}

interface FixtureMember {
  readonly tokenAddress: string;
  readonly priorSwaps: number;
  readonly poolAgeBlocks: number;
  readonly recencyBlocks: number;
  readonly buyShareBps: number;
}

interface FixtureEpoch {
  readonly decisionBlock: number;
  readonly members: readonly FixtureMember[];
}

function createFixture(
  epochs: readonly FixtureEpoch[],
  quarantinedTokens: readonly string[],
  scoreWeight = 1,
): Fixture {
  assert.ok(epochs.length > 0);
  const sortedEpochs = [...epochs].sort((left, right) => left.decisionBlock - right.decisionBlock);
  const firstBlock = sortedEpochs[0]!.decisionBlock;
  const lastBlock = sortedEpochs.at(-1)!.decisionBlock;
  const root = mkdtempSync(join(tmpdir(), "strict-gated-replay-"));
  const databasePath = join(root, "exogenous.sqlite");
  const modelPath = join(root, "model.json");
  const failedReplayPath = join(root, "failed-replay.json");
  const preregistrationPath = join(root, "preregistration.json");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE exogenous_epoch_members (
      epoch_id TEXT NOT NULL,
      decision_block INTEGER NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      created_block INTEGER NOT NULL,
      prior_swaps INTEGER NOT NULL,
      prior_buys INTEGER NOT NULL,
      prior_sells INTEGER NOT NULL,
      distinct_prior_recipients INTEGER NOT NULL,
      last_swap_block INTEGER NOT NULL,
      pool_age_blocks INTEGER NOT NULL,
      buy_share_bps INTEGER NOT NULL CHECK (buy_share_bps BETWEEN 0 AND 10000),
      recency_blocks INTEGER NOT NULL,
      PRIMARY KEY(epoch_id, token_address)
    ) STRICT;
  `);
  const insert = database.prepare(`
    INSERT INTO exogenous_epoch_members VALUES (?, ?, ?, ?, 'v3', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let poolSequence = 10_000;
  let memberCount = 0;
  for (const currentEpoch of sortedEpochs) {
    for (const currentMember of currentEpoch.members) {
      poolSequence += 1;
      const priorBuys = Math.ceil(currentMember.buyShareBps * currentMember.priorSwaps / 10_000);
      const actualBuyShare = Math.floor(priorBuys * 10_000 / currentMember.priorSwaps);
      assert.equal(actualBuyShare, currentMember.buyShareBps);
      insert.run(
        `exogenous-${currentEpoch.decisionBlock}`,
        currentEpoch.decisionBlock,
        address(poolSequence),
        currentMember.tokenAddress,
        currentEpoch.decisionBlock - currentMember.poolAgeBlocks,
        currentMember.priorSwaps,
        priorBuys,
        currentMember.priorSwaps - priorBuys,
        Math.min(2, currentMember.priorSwaps),
        currentEpoch.decisionBlock - currentMember.recencyBlocks,
        currentMember.poolAgeBlocks,
        currentMember.buyShareBps,
        currentMember.recencyBlocks,
      );
      memberCount += 1;
    }
  }
  const scheduledEpochs = Math.floor((SOURCE_END_BLOCK - SOURCE_START_BLOCK) / 100) + 1;
  const sourceReport = {
    schemaVersion: 1,
    configuration: {
      evaluationStartBlock: SOURCE_START_BLOCK,
      evaluationEndBlock: SOURCE_END_BLOCK,
      cadenceBlocks: 100,
      trailingWindowBlocks: 600,
      embargoBlocks: 500,
      developmentLatestDecisionBlock: 6_248_791,
    },
    summary: {
      scheduledEpochs,
      emittedEpochs: sortedEpochs.length,
      skippedEpochs: scheduledEpochs - sortedEpochs.length,
      members: memberCount,
      earliestScheduledBlock: SOURCE_START_BLOCK,
      latestScheduledBlock: SOURCE_START_BLOCK + (scheduledEpochs - 1) * 100,
      earliestEmittedBlock: firstBlock,
      latestEmittedBlock: lastBlock,
    },
  };
  database.prepare("INSERT INTO build_metadata VALUES ('report', ?)").run(JSON.stringify(sourceReport));
  database.close();

  writeJson(modelPath, {
    schemaVersion: 1,
    modelKind: "event_balanced_linear_conditional_choice_softmax",
    source: {
      developmentEndBlock: 6_248_791,
      trailingWindowBlocks: 600,
    },
    model: scoringModel(scoreWeight),
  });
  writeJson(failedReplayPath, {
    schemaVersion: 1,
    cases: quarantinedTokens.map((tokenAddress, index) => ({
      caseId: `failed-${index}`,
      decisionBlock: 6_270_392,
      tokenAddress,
    })),
  });
  writeJson(preregistrationPath, formalPreregistration({
    databaseSha256: sha256(databasePath),
    modelSha256: sha256(modelPath),
    failedReplaySha256: sha256(failedReplayPath),
  }));
  return { root, databasePath, modelPath, failedReplayPath, preregistrationPath };
}

function run(
  fixture: Fixture,
  manifestName = "manifest.json",
  reportName = "report.json",
) {
  return selectSearcherStrictGatedReplay({
    ...baseInput(fixture),
    evaluationStartBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
    evaluationEndBlock: LAST_STRICT_GATED_DECISION_BLOCK,
    maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
    manifestOutputPath: join(fixture.root, manifestName),
    reportOutputPath: join(fixture.root, reportName),
  });
}

function baseInput(fixture: Fixture) {
  return {
    exogenousDatabasePath: fixture.databasePath,
    modelPath: fixture.modelPath,
    failedReplayManifestPath: fixture.failedReplayPath,
    preregistrationPath: fixture.preregistrationPath,
  };
}

function formalPreregistration(digests: {
  readonly databaseSha256: string;
  readonly modelSha256: string;
  readonly failedReplaySha256: string;
}) {
  return {
    schemaVersion: 1,
    status: "preregistered_before_formal_v2_cohort_materialization_or_return_replay_after_actor_free_feasibility_scan",
    researchOnly: true,
    provenance: {
      frozenModelPath: "data/research/searcher-public-ranker-5eb1-development-v1.json",
      frozenModelSha256: digests.modelSha256,
      actorFreeEpochDatabasePath: "data/research/searcher-exogenous-epochs-v1.sqlite",
      actorFreeEpochDatabaseSha256: digests.databaseSha256,
      failedV1ReplayPath: "data/research/searcher-public-ranker-exogenous-replay-v1.json",
      failedV1ReplaySha256: digests.failedReplaySha256,
    },
    quarantine: {
      failedV1LastDecisionBlock: 6_270_392,
      fullEmbargoBlocks: 500,
      firstPermittedDecisionBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
      lastPermittedDecisionBlock: LAST_STRICT_GATED_DECISION_BLOCK,
      excludeEveryFailedV1SelectedAndControlToken: true,
      excludeEveryDevelopmentUniverseToken: true,
    },
    publicGate: {
      maximumPoolAgeBlocks: 45,
      maximumLastSwapRecencyBlocks: 3,
      minimumPriorSwaps600Blocks: 2,
      requiredBuyShareBps600Blocks: 10_000,
      forbidThresholdWeakening: true,
    },
    caseSelection: {
      schedule: "existing_actor_free_100_block_arithmetic_epochs",
      order: "decision_block_ascending",
      selected: "original_highest_frozen_model_score_member_passing_every_public_gate",
      control: "original_highest_frozen_model_score_member_failing_at_least_one_public_gate",
      maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
      maximumPairsPerEpoch: 1,
      tokenReuse: "permanent_cohort_quarantine_after_first_selected_or_control_use",
      usedOriginalCandidatePolicy: "skip_entire_epoch_without_rank_fallthrough",
      stopRule: "first_150_valid_unique_pairs_or_exhaust_frozen_schedule",
      forbidOutcomeAwareReplacement: true,
    },
  };
}

function scoringModel(scoreWeight: number) {
  return {
    features: ["logPriorSwaps"],
    means: {
      logPoolAgeBlocks: 0,
      logPriorSwaps: 0,
      buyShare: 0,
      logRecencyBlocks: 0,
      logDistinctPriorRecipients: 0,
    },
    scales: {
      logPoolAgeBlocks: 1,
      logPriorSwaps: 1,
      buyShare: 1,
      logRecencyBlocks: 1,
      logDistinctPriorRecipients: 1,
    },
    coefficients: {
      logPoolAgeBlocks: 0,
      logPriorSwaps: scoreWeight,
      buyShare: 0,
      logRecencyBlocks: 0,
      logDistinctPriorRecipients: 0,
    },
    intercept: 0,
  };
}

function epoch(decisionBlock: number, members: readonly FixtureMember[]): FixtureEpoch {
  return { decisionBlock, members };
}

function member(
  tokenAddress: string,
  defaultPriorSwaps: number,
  overrides: Partial<Omit<FixtureMember, "tokenAddress">> = {},
): FixtureMember {
  return {
    tokenAddress,
    priorSwaps: overrides.priorSwaps ?? defaultPriorSwaps,
    poolAgeBlocks: overrides.poolAgeBlocks ?? 20,
    recencyBlocks: overrides.recencyBlocks ?? 1,
    buyShareBps: overrides.buyShareBps ?? 10_000,
  };
}

function sourceHashes(fixture: Fixture) {
  return {
    database: sha256(fixture.databasePath),
    model: sha256(fixture.modelPath),
    failedReplay: sha256(fixture.failedReplayPath),
    preregistration: sha256(fixture.preregistrationPath),
  };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function assertNoForbiddenKeys(value: unknown): void {
  const forbidden = /actor|transaction|outcome|return/iu;
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      current.forEach(visit);
      return;
    }
    if (typeof current !== "object" || current === null) return;
    for (const [key, entry] of Object.entries(current)) {
      assert.equal(forbidden.test(key), false, `forbidden inference key: ${key}`);
      visit(entry);
    }
  };
  visit(value);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function mutateJson(path: string, mutate: (root: Record<string, unknown>) => void): void {
  const root = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  mutate(root);
  writeJson(path, root);
}

function refreshDatabaseDigest(fixture: Fixture): void {
  mutateJson(fixture.preregistrationPath, (root) => {
    const provenance = root.provenance as Record<string, unknown>;
    provenance.actorFreeEpochDatabaseSha256 = sha256(fixture.databasePath);
  });
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
