import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_ID } from "../src/constants.js";
import {
  buildSearcherRepeatConfirmationTrajectories,
  REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS,
  type BuildRepeatConfirmationTrajectoriesInput,
} from "../src/research/build-searcher-repeat-confirmation-trajectories.js";
import { scorePublicRankerInput, type PublicRankerScoringModel } from "../src/research/train-searcher-public-ranker.js";

test("reconstructs 62 causal public-state trajectories and exact interval impulses", () => {
  const fixture = createFixture();
  try {
    const databaseBefore = readFileSync(fixture.databasePath);
    const built = buildSearcherRepeatConfirmationTrajectories(fixture.input);
    assert.equal(built.cases.length, 62);
    assert.equal(built.cases[0]!.observations.length, 31);
    assert.equal(built.configuration.maximumOffsetBlocks, REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS);
    const first = built.cases[0]!;
    assert.equal(first.observations[0]!.causalFeatures!.priorSwaps, 10);
    assert.equal(first.observations[0]!.causalFeatures!.priorBuys, 7);
    assert.equal(first.observations[0]!.causalFeatures!.priorSells, 2);
    assert.equal(first.observations[0]!.gatePredicates!.passesAll, true);
    assert.equal(first.observations[1]!.intervalActivity.swaps, 1);
    assert.equal(first.observations[1]!.intervalActivity.buys, 1);
    assert.equal(first.observations[2]!.intervalActivity.sells, 1);
    assert.equal(first.observations[2]!.intervalActivity.lastSwapBlock, first.entryBlockNumber + 15);
    assert.equal(built.developmentOnly, true);
    assert.equal(built.promotionEligible, false);
    assert.deepEqual(readFileSync(fixture.databasePath), databaseBefore);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputPath, "utf8")), built);
    assertOutcomeFree(built);
  } finally { fixture.cleanup(); }
});

test("fails closed on source drift, reconstructed identity mismatch, leakage, and output alias", async (t) => {
  await t.test("model digest drift", () => {
    const fixture = createFixture();
    try {
      writeFileSync(fixture.modelPath, `${readFileSync(fixture.modelPath, "utf8")}\n`);
      assert.throws(() => buildSearcherRepeatConfirmationTrajectories(fixture.input), /model SHA-256 binding mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("pool identity mismatch after explicit digest rebinding", () => {
    const fixture = createFixture();
    try {
      const database = new DatabaseSync(fixture.databasePath);
      database.prepare("UPDATE swaps SET token_address = ? WHERE pool_address = ?").run(address(999_999), address(10_000));
      database.close();
      mutateSelection(fixture, (selection) => {
        selection.sources.activityDatabaseSha256 = sha256(readFileSync(fixture.databasePath));
      });
      assert.throws(() => buildSearcherRepeatConfirmationTrajectories(fixture.input), /Activity pool identity mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("outcome leakage", () => {
    const fixture = createFixture();
    try {
      mutateSelection(fixture, (selection) => { selection.cases[0]!.futureReturn = 1; });
      assert.throws(() => buildSearcherRepeatConfirmationTrajectories(fixture.input), /futureReturn is forbidden/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("source overwrite", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => buildSearcherRepeatConfirmationTrajectories({
        ...fixture.input,
        outputPath: fixture.selectionPath,
      }), /may not overwrite a source artifact/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
  readonly modelPath: string;
  readonly selectionPath: string;
  readonly outputPath: string;
  readonly input: BuildRepeatConfirmationTrajectoriesInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "repeat-confirmation-trajectories-"));
  const databasePath = join(root, "activity.sqlite");
  const modelPath = join(root, "model.json");
  const selectionPath = join(root, "selection.json");
  const outputPath = join(root, "trajectories.json");
  const model = scoringModel();
  writeJson(modelPath, { schemaVersion: 1, modelKind: "event_balanced_linear_conditional_choice_softmax", model });
  const cases = buildDatabaseAndCases(databasePath, model);
  writeJson(selectionPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1,
    developmentOnly: true,
    promotionEligible: false,
    sources: {
      activityDatabaseSha256: sha256(readFileSync(databasePath)),
      modelSha256: sha256(readFileSync(modelPath)),
    },
    cases,
  });
  return {
    root,
    databasePath,
    modelPath,
    selectionPath,
    outputPath,
    input: { selectionManifestPath: selectionPath, activityDatabasePath: databasePath, modelPath, outputPath, generatedAt: 999 },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function buildDatabaseAndCases(path: string, model: PublicRankerScoringModel): Array<Record<string, any>> {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE swaps (
      amm_version TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      quote_token_index INTEGER NOT NULL,
      pool_created_block INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_sender TEXT NOT NULL,
      event_recipient TEXT NOT NULL,
      side TEXT NOT NULL,
      quote_delta_raw TEXT NOT NULL,
      token_delta_raw TEXT NOT NULL,
      PRIMARY KEY(pool_address, transaction_hash, log_index)
    );
  `);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, '1', '1')");
  const cases: Array<Record<string, any>> = [];
  let sequence = 0;
  for (let index = 0; index < 62; index += 1) {
    const entry = 10_000 + index * 1_000;
    const pool = address(10_000 + index);
    const token = address(20_000 + index);
    const pairId = `pair-${Math.floor(index / 2)}`;
    const role = index % 2 === 0 ? "selected" : "control";
    const ammVersion = index % 3 === 0 ? "v2" : "v3";
    for (let swap = 0; swap < 10; swap += 1) {
      sequence += 1;
      const side = swap < 7 ? "buy" : swap < 9 ? "sell" : "ambiguous";
      insert.run(ammVersion, pool, token, entry - 200, entry - 10 + swap, sequence, sequence,
        hash(sequence), address(30_000 + swap), address(40_000 + (swap % 9)), side);
    }
    for (const [offset, side] of [[1, "buy"], [15, "sell"]] as const) {
      sequence += 1;
      insert.run(ammVersion, pool, token, entry - 200, entry + offset, sequence, sequence,
        hash(sequence), address(50_000 + index), address(60_000 + index), side);
    }
    const features = {
      cutoffBlock: entry - 1,
      poolAgeBlocks: 200,
      priorSwaps: 10,
      priorBuys: 7,
      priorSells: 2,
      distinctPriorRecipients: 9,
      lastSwapBlock: entry - 1,
      buyShareBps: 7_000,
      recencyBlocks: 1,
    };
    cases.push({
      caseId: `${pairId}-${role}`,
      pairId,
      role,
      decisionBlock: entry,
      entryBlockNumber: entry,
      ammVersion,
      poolAddress: pool,
      tokenAddress: token,
      causalFeatures: features,
      gatePredicates: {
        poolAgeBlocksAtLeast102: true,
        recencyBlocksAtMost3: true,
        priorSwapsAtLeast10: true,
        distinctPriorRecipientsAtLeast9: true,
        buyShareBpsAtLeast6703: true,
        passesAll: true,
      },
      modelScore: scorePublicRankerInput({
        poolAgeBlocks: features.poolAgeBlocks,
        priorSwaps: features.priorSwaps,
        buyShareBps: features.buyShareBps,
        recencyBlocks: features.recencyBlocks,
        distinctPriorRecipients: features.distinctPriorRecipients,
      }, model),
    });
  }
  database.close();
  return cases;
}

function scoringModel(): PublicRankerScoringModel {
  return {
    features: ["logPoolAgeBlocks", "logPriorSwaps", "buyShare", "logRecencyBlocks", "logDistinctPriorRecipients"],
    means: { logPoolAgeBlocks: 0, logPriorSwaps: 0, buyShare: 0, logRecencyBlocks: 0, logDistinctPriorRecipients: 0 },
    scales: { logPoolAgeBlocks: 1, logPriorSwaps: 1, buyShare: 1, logRecencyBlocks: 1, logDistinctPriorRecipients: 1 },
    coefficients: { logPoolAgeBlocks: 0.1, logPriorSwaps: 0.2, buyShare: 0.3, logRecencyBlocks: -0.4, logDistinctPriorRecipients: 0.5 },
    intercept: 0,
  };
}

function mutateSelection(fixture: Fixture, mutate: (selection: any) => void): void {
  const selection = JSON.parse(readFileSync(fixture.selectionPath, "utf8"));
  mutate(selection);
  writeJson(fixture.selectionPath, selection);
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

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function address(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
