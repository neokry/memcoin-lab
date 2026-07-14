import assert from "node:assert/strict";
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
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { selectSearcherPublicRankerReplay } from "../src/research/select-searcher-public-ranker-replay.js";

test("selects deterministically by score and token tie-break while preserving displaced ranks", () => {
  const token10 = address(10);
  const token20 = address(20);
  const token30 = address(30);
  const token40 = address(40);
  const fixture = createFixture([
    epoch(100, [member(token20, 10), member(token10, 10)]),
    epoch(110, [
      member(token40, 17), member(token20, 19), member(token30, 18), member(token10, 20),
    ]),
    epoch(120, [member(token30, 30), member(token40, 29)]),
  ]);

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

  assert.equal(first.manifest.schemaVersion, 1);
  assert.equal(first.manifest.chainId, CHAIN_ID);
  assert.equal(first.manifest.quoteAddress.toLowerCase(), QUOTE_TOKENS.weth.toLowerCase());
  assert.equal(first.manifest.fixedQuoteAmountRaw, "1");
  assert.equal(first.manifest.cases.length, 4);
  assert.deepEqual(first.manifest.cases.map((entry) => ({
    block: entry.decisionBlock,
    token: entry.tokenAddress.toLowerCase(),
    role: entry.role,
    originalRank: entry.originalModelRank,
    availableRank: entry.availableRank,
  })), [
    { block: 100, token: token10, role: "selected", originalRank: 1, availableRank: 1 },
    { block: 100, token: token20, role: "skipped_control", originalRank: 2, availableRank: 2 },
    { block: 110, token: token30, role: "selected", originalRank: 3, availableRank: 1 },
    { block: 110, token: token40, role: "skipped_control", originalRank: 4, availableRank: 2 },
  ]);
  assert.equal(first.manifest.cases[0]!.modelScore, first.manifest.cases[1]!.modelScore);
  for (const replayCase of first.manifest.cases) {
    assert.equal(replayCase.evaluationKind, "exogenous_public_ranker");
    assert.equal(replayCase.blockNumber, replayCase.decisionBlock);
    assert.equal(replayCase.causalFeatures.cutoffBlock, replayCase.decisionBlock - 1);
    assert.equal(replayCase.amountInRaw, "1");
    assert.equal(replayCase.feeTier, null);
  }
  assert.deepEqual(first.report.summary, {
    scheduledEpochs: 4,
    sourceEmittedEpochs: 3,
    sourceSkippedEpochs: 1,
    consideredEpochs: 3,
    consideredMembers: 8,
    emittedPairs: 2,
    emittedCases: 4,
    selectionSkippedEpochs: 1,
    totalSkippedEpochs: 2,
    reuseExcludedMembers: 4,
    unconsideredEmittedEpochsAfterCap: 0,
    exactScoreTies: 1,
    stopReason: "schedule_exhausted",
  });
  assert.equal(first.report.scoreAndRank.pairsWithOriginalRankAboveAvailableRank, 1);
  assert.equal(first.report.scoreAndRank.selectedOriginalRanks.maximum, 3);
  assert.equal(first.report.scoreAndRank.controlOriginalRanks.maximum, 4);
  assert.match(first.manifest.sources.frozenModel.sha256, /^[0-9a-f]{64}$/u);
  assert.match(first.report.sources.exogenousEpochs.fullSnapshotSha256, /^[0-9a-f]{64}$/u);

  const serialized = `${JSON.stringify(first.manifest)}\n${JSON.stringify(first.report)}`;
  for (const forbidden of ["actor", "transaction", "outcome", "choice_label", "pnl"]) {
    assert.equal(serialized.toLowerCase().includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.deepEqual(second, first);
});

test("fails closed when preregistration, model, and exogenous schedules differ", () => {
  const fixture = createFixture([
    epoch(100, [member(address(1), 10), member(address(2), 9)]),
  ]);
  mutateJson(fixture.preregistrationPath, (root) => {
    (root.exogenousEpochs as Record<string, unknown>).firstDecisionBlock = 101;
  });
  assert.throws(() => run(fixture), /schedule do not match exactly/u);
  assert.equal(existsSync(join(fixture.root, "manifest.json")), false);

  const policy = createFixture([
    epoch(100, [member(address(3), 10), member(address(4), 9)]),
  ]);
  mutateJson(policy.preregistrationPath, (root) => {
    (root.caseSelection as Record<string, unknown>).maximumPairs = 199;
  });
  assert.throws(() => run(policy), /maximumPairs must equal 200/u);

  const modelMismatch = createFixture([
    epoch(100, [member(address(5), 10), member(address(6), 9)]),
  ]);
  mutateJson(modelMismatch.modelPath, (root) => {
    (root.source as Record<string, unknown>).trailingWindowBlocks = 21;
  });
  assert.throws(() => run(modelMismatch), /schedule do not match exactly/u);
});

test("rejects malformed schemas, duplicate tokens, noncausal rows, and invalid model scores", () => {
  const drift = createFixture([
    epoch(100, [member(address(10), 10), member(address(11), 9)]),
  ]);
  const driftDb = new DatabaseSync(drift.databasePath);
  driftDb.exec("ALTER TABLE exogenous_epoch_members ADD COLUMN future_price REAL");
  driftDb.close();
  assert.throws(() => run(drift), /source schema mismatch/u);

  const tooSmall = createFixture([epoch(100, [member(address(20), 10)])]);
  assert.throws(() => run(tooSmall), /fewer than two members/u);

  const duplicateToken = address(30);
  const duplicate = createFixture([
    epoch(100, [
      member(duplicateToken, 10),
      member(`0x${duplicateToken.slice(2).toUpperCase()}`, 9),
    ]),
  ]);
  assert.throws(() => run(duplicate), /Duplicate token/u);

  const noncausal = createFixture([
    epoch(100, [member(address(40), 10), member(address(41), 9)]),
  ]);
  const noncausalDb = new DatabaseSync(noncausal.databasePath);
  noncausalDb.prepare(`
    UPDATE exogenous_epoch_members SET last_swap_block = decision_block
    WHERE token_address = ?
  `).run(address(40));
  noncausalDb.close();
  assert.throws(() => run(noncausal), /Noncausal or inconsistent public fields/u);

  const model = createFixture([
    epoch(100, [member(address(50), 10), member(address(51), 9)]),
  ]);
  mutateJson(model.modelPath, (root) => {
    ((root.model as Record<string, unknown>).coefficients as Record<string, unknown>).logPriorSwaps = null;
  });
  assert.throws(() => run(model), /Invalid public ranker parameter/u);

  const config = createFixture([
    epoch(100, [member(address(60), 10), member(address(61), 9)]),
  ]);
  mutateJson(config.preregistrationPath, (root) => { root.schemaVersion = 2; });
  assert.throws(() => run(config), /preregistration schemaVersion must equal 1/u);
});

test("rejects source and output aliases", () => {
  const fixture = createFixture([
    epoch(100, [member(address(70), 10), member(address(71), 9)]),
  ]);
  const manifestAlias = join(fixture.root, "model-alias.json");
  linkSync(fixture.modelPath, manifestAlias);
  assert.throws(() => selectSearcherPublicRankerReplay({
    exogenousDatabasePath: fixture.databasePath,
    modelPath: fixture.modelPath,
    preregistrationPath: fixture.preregistrationPath,
    manifestOutputPath: manifestAlias,
    reportOutputPath: join(fixture.root, "report.json"),
  }), /may not overwrite or alias source artifacts/u);

  assert.throws(() => selectSearcherPublicRankerReplay({
    exogenousDatabasePath: fixture.databasePath,
    modelPath: fixture.modelPath,
    preregistrationPath: fixture.preregistrationPath,
    manifestOutputPath: join(fixture.root, "same.json"),
    reportOutputPath: join(fixture.root, "same.json"),
  }), /must be distinct artifacts/u);
});

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
  readonly modelPath: string;
  readonly preregistrationPath: string;
}

interface FixtureMember {
  readonly tokenAddress: string;
  readonly priorSwaps: number;
  readonly poolAgeBlocks: number;
  readonly recencyBlocks: number;
}

interface FixtureEpoch {
  readonly decisionBlock: number;
  readonly members: readonly FixtureMember[];
}

function createFixture(epochs: readonly FixtureEpoch[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "public-ranker-replay-"));
  const databasePath = join(root, "exogenous.sqlite");
  const modelPath = join(root, "model.json");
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
  let poolSequence = 1000;
  let memberCount = 0;
  for (const currentEpoch of epochs) {
    const epochId = `exogenous-${currentEpoch.decisionBlock}`;
    for (const currentMember of currentEpoch.members) {
      poolSequence += 1;
      const priorBuys = currentMember.priorSwaps;
      insert.run(
        epochId,
        currentEpoch.decisionBlock,
        address(poolSequence),
        currentMember.tokenAddress,
        currentEpoch.decisionBlock - currentMember.poolAgeBlocks,
        currentMember.priorSwaps,
        priorBuys,
        0,
        Math.min(5, currentMember.priorSwaps),
        currentEpoch.decisionBlock - currentMember.recencyBlocks,
        currentMember.poolAgeBlocks,
        10_000,
        currentMember.recencyBlocks,
      );
      memberCount += 1;
    }
  }
  const emittedBlocks = epochs.map((value) => value.decisionBlock).sort((left, right) => left - right);
  const emittedEpochs = epochs.length;
  const scheduledEpochs = 4;
  const report = {
    schemaVersion: 1,
    generatedAt: 123,
    configuration: {
      evaluationStartBlock: 100,
      evaluationEndBlock: 130,
      cadenceBlocks: 10,
      trailingWindowBlocks: 20,
      embargoBlocks: 10,
      developmentLatestDecisionBlock: 80,
    },
    methodology: {},
    limitations: [],
    sources: {},
    outputDatabasePath: databasePath,
    summary: {
      scheduledEpochs,
      emittedEpochs,
      skippedEpochs: scheduledEpochs - emittedEpochs,
      skippedEpochsByReason: {
        fewerThanTwoEligibleUnseenTokens: scheduledEpochs - emittedEpochs,
      },
      members: memberCount,
      developmentEmbargoTokens: 1,
      developmentEmbargoedRoutes: 0,
      rawEligiblePoolsAfterEmbargo: memberCount,
      duplicateTokenRoutesRemoved: 0,
      earliestScheduledBlock: 100,
      latestScheduledBlock: 130,
      earliestEmittedBlock: emittedBlocks[0] ?? null,
      latestEmittedBlock: emittedBlocks.at(-1) ?? null,
    },
  };
  database.prepare("INSERT INTO build_metadata VALUES ('report', ?)").run(JSON.stringify(report));
  database.close();

  writeJson(modelPath, {
    schemaVersion: 1,
    modelKind: "event_balanced_linear_conditional_choice_softmax",
    source: {
      developmentEndBlock: 80,
      trailingWindowBlocks: 20,
    },
    model: scoringModel(),
  });
  writeJson(preregistrationPath, preregistration());
  return { root, databasePath, modelPath, preregistrationPath };
}

function run(fixture: Fixture, manifestName = "manifest.json", reportName = "report.json") {
  return selectSearcherPublicRankerReplay({
    exogenousDatabasePath: fixture.databasePath,
    modelPath: fixture.modelPath,
    preregistrationPath: fixture.preregistrationPath,
    manifestOutputPath: join(fixture.root, manifestName),
    reportOutputPath: join(fixture.root, reportName),
  });
}

function scoringModel() {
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
      logPriorSwaps: 1,
      buyShare: 0,
      logRecencyBlocks: 0,
      logDistinctPriorRecipients: 0,
    },
    intercept: 0,
  };
}

function preregistration() {
  return {
    schemaVersion: 1,
    generatedAt: 1_784_011_860_134,
    status: "preregistered_before_model_fit_or_exogenous_return_replay",
    researchOnly: true,
    safetyBoundary: "read_only_no_wallet_keys_orders_signatures_broadcasts_or_trades",
    development: {
      latestDecisionBlock: 80,
      embargoBlocks: 10,
      excludeEveryDevelopmentMemberToken: true,
    },
    exogenousEpochs: {
      firstDecisionBlock: 100,
      lastDecisionBlock: 130,
      cadenceBlocks: 10,
      trailingWindowBlocks: 20,
      minimumEligibleUnseenTokens: 2,
      causalCutoff: "decision_block_minus_1",
      schedule: "fixed_arithmetic_block_grid_independent_of_wallets_activity_triggers_or_outcomes",
    },
    caseSelection: {
      order: "decision_block_ascending",
      selected: "highest_frozen_model_score_then_lowercase_token_address",
      control: "next_highest_frozen_model_score_then_lowercase_token_address",
      maximumPairs: 200,
      maximumPairsPerEpoch: 1,
      tokenReuse: "exclude_a_token_from_all_later_selected_and_control_cases_after_its_first_use",
      selectionThreshold: null,
      stopRule: "first_200_valid_unique_pairs_or_exhaust_schedule",
      forbidOutcomeAwareReplacement: true,
    },
  };
}

function epoch(decisionBlock: number, members: readonly FixtureMember[]): FixtureEpoch {
  return { decisionBlock, members };
}

function member(
  tokenAddress: string,
  priorSwaps: number,
  poolAgeBlocks = 20,
  recencyBlocks = 1,
): FixtureMember {
  return { tokenAddress, priorSwaps, poolAgeBlocks, recencyBlocks };
}

function mutateJson(path: string, mutate: (root: Record<string, unknown>) => void): void {
  const root = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  mutate(root);
  writeJson(path, root);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
