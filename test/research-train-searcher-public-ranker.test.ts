import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  scorePublicRankerInput,
  selectBestRankerCandidate,
  splitDevelopmentEpochs,
  trainSearcherPublicRanker,
  validatePublicRankerModel,
  type PublicRankerFeature,
  type RankerCandidateSummary,
} from "../src/research/train-searcher-public-ranker.js";

const SECRET_ACTOR = address(999_001);
const SECRET_TRANSACTION = transactionHash(999_002);

test("trains a byte-deterministic public-only ranker without provenance leakage", () => {
  const fixture = createFixture(10);
  const firstOutput = join(fixture.root, "model-a.json");
  const secondOutput = join(fixture.root, "model-b.json");

  const first = trainSearcherPublicRanker({
    sourceDatabasePath: fixture.databasePath,
    outputPath: firstOutput,
  });
  const second = trainSearcherPublicRanker({
    sourceDatabasePath: fixture.databasePath,
    outputPath: secondOutput,
  });

  assert.deepEqual(second, first);
  assert.equal(readFileSync(secondOutput, "utf8"), readFileSync(firstOutput, "utf8"));
  assert.equal(first.counts.developmentEpochs, 10);
  assert.equal(first.counts.trainEpochs, 7);
  assert.equal(first.counts.validationEpochs, 3);
  assert.equal(first.split.trainLastBlock, 160);
  assert.equal(first.split.validationFirstBlock, 170);
  assert.equal(first.tuning.candidateCount, 16);
  assert.equal(first.metrics.validation.epochs, 3);
  assert.ok(first.metrics.validation.top1Accuracy >= 0 && first.metrics.validation.top1Accuracy <= 1);
  assert.ok(first.metrics.validation.meanReciprocalRank > 0);
  assert.match(first.source.sqliteSha256, /^[0-9a-f]{64}$/u);
  assert.match(first.source.fullSnapshotSha256, /^[0-9a-f]{64}$/u);
  assert.equal(first.source.developmentEndBlock, 190);
  assert.equal(first.source.trailingWindowBlocks, 600);
  validatePublicRankerModel(first.model);
  assert.ok(Number.isFinite(scorePublicRankerInput({
    poolAgeBlocks: 25,
    priorSwaps: 12,
    buyShareBps: 7_500,
    recencyBlocks: 2,
    distinctPriorRecipients: 8,
  }, first.model)));

  const serialized = JSON.stringify(first).toLowerCase();
  assert.equal(serialized.includes(SECRET_ACTOR), false);
  assert.equal(serialized.includes(SECRET_TRANSACTION), false);
  assert.equal(serialized.includes("epoch_label_provenance"), false);
  assert.equal(serialized.includes(fixture.databasePath.toLowerCase()), false);
  assert.equal(serialized.includes("actor_address"), false);
  assert.equal(serialized.includes("transaction_hash"), false);
});

test("chronological split and candidate metric ties have stable ordering", () => {
  const epochs = [
    { epochId: "epoch-c", decisionBlock: 30 },
    { epochId: "epoch-b", decisionBlock: 20 },
    { epochId: "epoch-a", decisionBlock: 20 },
    { epochId: "epoch-d", decisionBlock: 40 },
    { epochId: "epoch-e", decisionBlock: 50 },
  ];
  const split = splitDevelopmentEpochs(epochs);
  assert.deepEqual(split.train.map((row) => row.epochId), ["epoch-a", "epoch-b", "epoch-c"]);
  assert.deepEqual(split.validation.map((row) => row.epochId), ["epoch-d", "epoch-e"]);

  const timing = candidate("timing", ["logPoolAgeBlocks", "logRecencyBlocks"], 1, 0.5, 0.75);
  const flowWeak = candidate("flow", ["logPriorSwaps"], 0.1, 0.5, 0.75);
  const flowStrong = candidate("flow", ["logPriorSwaps"], 10, 0.5, 0.75);
  const lowerMrr = candidate("compact", ["buyShare"], 10, 0.5, 0.7);
  const lowerTop1 = candidate("other", ["buyShare"], 10, 0.4, 1);
  assert.equal(
    selectBestRankerCandidate([timing, lowerTop1, flowWeak, lowerMrr, flowStrong]),
    flowStrong,
  );
});

test("fails closed on malformed labels, duplicate tokens, schema drift, and output alias", () => {
  const malformedLabel = createFixture(3);
  const labels = new DatabaseSync(malformedLabel.databasePath);
  labels.prepare("UPDATE choice_set_members SET selected_label = 0 WHERE epoch_id = 'epoch-00000001'").run();
  labels.close();
  assert.throws(() => trainSearcherPublicRanker({
    sourceDatabasePath: malformedLabel.databasePath,
    outputPath: join(malformedLabel.root, "labels.json"),
  }), /exactly one selected label/u);

  const inconsistentBlock = createFixture(3);
  const blocks = new DatabaseSync(inconsistentBlock.databasePath);
  blocks.prepare(`
    UPDATE choice_set_members SET decision_block = decision_block + 1
    WHERE rowid = (
      SELECT rowid FROM choice_set_members WHERE epoch_id = 'epoch-00000001' LIMIT 1
    )
  `).run();
  blocks.close();
  assert.throws(() => trainSearcherPublicRanker({
    sourceDatabasePath: inconsistentBlock.databasePath,
    outputPath: join(inconsistentBlock.root, "blocks.json"),
  }), /multiple decision blocks/u);

  const duplicate = createFixture(3);
  const duplicates = new DatabaseSync(duplicate.databasePath);
  const copied = duplicates.prepare(`
    SELECT decision_block, token_address, amm_version, created_block,
      prior_swaps, prior_buys, prior_sells, distinct_prior_recipients,
      last_swap_block, pool_age_blocks, buy_share_bps, recency_blocks
    FROM choice_set_members
    WHERE epoch_id = 'epoch-00000001' AND selected_label = 0 LIMIT 1
  `).get() as {
    readonly decision_block: number;
    readonly token_address: string;
    readonly amm_version: string;
    readonly created_block: number;
    readonly prior_swaps: number;
    readonly prior_buys: number;
    readonly prior_sells: number;
    readonly distinct_prior_recipients: number;
    readonly last_swap_block: number;
    readonly pool_age_blocks: number;
    readonly buy_share_bps: number;
    readonly recency_blocks: number;
  };
  const duplicateToken = copied.token_address.toUpperCase().replace("0X", "0x");
  duplicates.prepare(`
    INSERT INTO choice_set_members VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
  `).run(
    "epoch-00000001",
    copied.decision_block,
    address(888_001),
    duplicateToken,
    copied.amm_version,
    copied.created_block,
    copied.prior_swaps,
    copied.prior_buys,
    copied.prior_sells,
    copied.distinct_prior_recipients,
    copied.last_swap_block,
    copied.pool_age_blocks,
    copied.buy_share_bps,
    copied.recency_blocks,
    0,
  );
  updateMetadataCounts(duplicates, 3, 10);
  duplicates.close();
  assert.throws(() => trainSearcherPublicRanker({
    sourceDatabasePath: duplicate.databasePath,
    outputPath: join(duplicate.root, "duplicate.json"),
  }), /duplicate token/u);

  const driftRoot = mkdtempSync(join(tmpdir(), "public-ranker-schema-"));
  const driftPath = join(driftRoot, "drift.sqlite");
  const drift = new DatabaseSync(driftPath);
  drift.exec(`
    CREATE TABLE build_metadata (key TEXT PRIMARY KEY, value_json TEXT NOT NULL) STRICT;
    CREATE TABLE choice_set_members (epoch_id TEXT NOT NULL) STRICT;
  `);
  drift.close();
  assert.throws(() => trainSearcherPublicRanker({
    sourceDatabasePath: driftPath,
    outputPath: join(driftRoot, "drift.json"),
  }), /Source schema mismatch/u);

  const alias = createFixture(3);
  assert.throws(() => trainSearcherPublicRanker({
    sourceDatabasePath: alias.databasePath,
    outputPath: alias.databasePath,
  }), /overwrite or alias/u);
});

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
}

function createFixture(epochCount: number): Fixture {
  const root = mkdtempSync(join(tmpdir(), "public-ranker-"));
  const databasePath = join(root, "full-choice-sets.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE epoch_label_provenance (
      epoch_id TEXT PRIMARY KEY,
      actor_address TEXT NOT NULL,
      transaction_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE choice_set_members (
      epoch_id TEXT NOT NULL,
      decision_block INTEGER NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL,
      created_block INTEGER NOT NULL,
      prior_swaps INTEGER NOT NULL,
      prior_buys INTEGER NOT NULL,
      prior_sells INTEGER NOT NULL,
      distinct_prior_recipients INTEGER NOT NULL,
      last_swap_block INTEGER NOT NULL,
      pool_age_blocks INTEGER NOT NULL,
      buy_share_bps INTEGER NOT NULL,
      recency_blocks INTEGER NOT NULL,
      selected_label INTEGER NOT NULL,
      PRIMARY KEY(epoch_id, token_address)
    ) STRICT;
  `);
  const insert = database.prepare(`
    INSERT INTO choice_set_members VALUES (?, ?, ?, ?, 'v3', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertProvenance = database.prepare(
    "INSERT INTO epoch_label_provenance VALUES (?, ?, ?)",
  );
  let memberCount = 0;
  for (let epochIndex = epochCount - 1; epochIndex >= 0; epochIndex -= 1) {
    const epochId = `epoch-${String(epochIndex + 1).padStart(8, "0")}`;
    const decisionBlock = 100 + epochIndex * 10;
    insertProvenance.run(epochId, SECRET_ACTOR, SECRET_TRANSACTION);
    for (let memberIndex = 0; memberIndex < 3; memberIndex += 1) {
      const selected = memberIndex === epochIndex % 3;
      const priorSwaps = selected ? 20 + epochIndex : 2 + memberIndex;
      const priorBuys = selected ? Math.floor(priorSwaps * 0.8) : 1;
      const poolAge = selected ? 25 + epochIndex : 80 + memberIndex * 20;
      const recency = selected ? 1 + epochIndex % 2 : 8 + memberIndex;
      insert.run(
        epochId,
        decisionBlock,
        address(100_000 + epochIndex * 10 + memberIndex),
        address(200_000 + epochIndex * 10 + memberIndex),
        decisionBlock - poolAge,
        priorSwaps,
        priorBuys,
        priorSwaps - priorBuys,
        selected ? 10 + epochIndex : 1 + memberIndex,
        decisionBlock - recency,
        poolAge,
        Math.floor(priorBuys * 10_000 / priorSwaps),
        recency,
        selected ? 1 : 0,
      );
      memberCount += 1;
    }
  }
  database.prepare("INSERT INTO build_metadata VALUES ('report', ?)").run(JSON.stringify({
    schemaVersion: 1,
    actor_address: SECRET_ACTOR,
    transaction_hash: SECRET_TRANSACTION,
    configuration: {
      developmentEndBlock: 100 + (epochCount - 1) * 10,
      trailingWindowBlocks: 600,
      actorFilterApplied: true,
    },
    methodology: {
      causalCutoff: "All public activity stops at b-1.",
      opportunitySet: "All eligible public pools.",
      selectedLabel: "One selected label per epoch.",
    },
    summary: {
      epochs: epochCount,
      choiceSetMembers: memberCount,
      selectedMembers: epochCount,
    },
  }));
  database.close();
  return { root, databasePath };
}

function updateMetadataCounts(database: DatabaseSync, epochs: number, members: number): void {
  database.prepare("UPDATE build_metadata SET value_json = ? WHERE key = 'report'").run(JSON.stringify({
    schemaVersion: 1,
    actor_address: SECRET_ACTOR,
    transaction_hash: SECRET_TRANSACTION,
    configuration: {
      developmentEndBlock: 100 + (epochs - 1) * 10,
      trailingWindowBlocks: 600,
      actorFilterApplied: true,
    },
    methodology: {
      causalCutoff: "All public activity stops at b-1.",
      opportunitySet: "All eligible public pools.",
      selectedLabel: "One selected label per epoch.",
    },
    summary: { epochs, choiceSetMembers: members, selectedMembers: epochs },
  }));
}

function candidate(
  subsetId: string,
  features: readonly PublicRankerFeature[],
  l2: number,
  top1Accuracy: number,
  meanReciprocalRank: number,
): RankerCandidateSummary {
  return {
    subsetId,
    features,
    l2,
    validation: { epochs: 2, top1Accuracy, meanReciprocalRank },
  };
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function transactionHash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
