import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_ID } from "../src/constants.js";
import {
  buildSearcherStagedEntryDevelopment,
  STAGED_ENTRY_MAX_ADDS,
  STAGED_ENTRY_TRANCHE_RAW,
  type BuildStagedEntryDevelopmentInput,
} from "../src/research/build-searcher-staged-entry-development.js";

test("builds causal one-block and ten-block actor-free staged-entry plans", () => {
  const fixture = createFixture();
  try {
    const trajectoryBefore = readFileSync(fixture.trajectoryPath);
    const databaseBefore = readFileSync(fixture.databasePath);
    const built = buildSearcherStagedEntryDevelopment(fixture.input);
    assert.equal(built.actorFree, true);
    assert.equal(built.plans.length, 124);
    assert.equal(built.configuration.maximumAdds, STAGED_ENTRY_MAX_ADDS);
    assert.equal(built.configuration.reservedCapitalRaw, "70000000000000000");

    const fast = built.plans.find((row) => row.caseId === "pair-0-selected" && row.policyId === "public-pyramid-1b")!;
    assert.equal(fast.adds.length, 4);
    assert.deepEqual(fast.adds.map((row) => row.decisionBlock - fast.initialEntryBlock), [1, 2, 10, 11]);
    assert.deepEqual(fast.adds.map((row) => row.executionBlock - row.decisionBlock), [1, 1, 1, 1]);
    assert.ok(fast.adds.every((row) => row.observedThroughBlock === row.decisionBlock - 1));
    assert.equal(fast.deployedCapitalRaw, "70000000000000000");
    assert.equal(fast.idleCapitalRaw, "0");
    assert.equal(fast.exitBlock, fast.initialEntryBlock + 162);

    const slow = built.plans.find((row) => row.caseId === "pair-0-selected" && row.policyId === "public-pyramid-10b")!;
    assert.equal(slow.adds.length, 2);
    assert.deepEqual(slow.adds.map((row) => row.decisionBlock - slow.initialEntryBlock), [10, 20]);
    assert.equal(slow.deployedCapitalRaw, (BigInt(STAGED_ENTRY_TRANCHE_RAW) * 3n).toString());
    assert.equal(slow.idleCapitalRaw, (BigInt(STAGED_ENTRY_TRANCHE_RAW) * 2n).toString());
    assert.equal(slow.exitBlock, slow.initialEntryBlock + 171);

    assert.deepEqual(built.summary.byPolicyAndRole["public-pyramid-1b|selected"], {
      cases: 31,
      casesWithAdds: 31,
      totalAdds: 124,
      addCountDistribution: { "0": 0, "1": 0, "2": 0, "3": 0, "4": 31 },
      maximumExitBlock: 40_162,
    });
    assert.deepEqual(readFileSync(fixture.trajectoryPath), trajectoryBefore);
    assert.deepEqual(readFileSync(fixture.databasePath), databaseBefore);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputPath, "utf8")), built);
    assertNoSensitiveEvidence(built);
  } finally { fixture.cleanup(); }
});

test("fails closed on leakage, causal-grid drift, malformed swaps, and output aliases", async (t) => {
  await t.test("outcome leakage", () => {
    const fixture = createFixture();
    try {
      mutateTrajectory(fixture, (value) => { value.cases[0].futureReturn = 12; });
      assert.throws(() => buildSearcherStagedEntryDevelopment(fixture.input), /futureReturn is forbidden/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("actor identity leakage", () => {
    const fixture = createFixture();
    try {
      mutateTrajectory(fixture, (value) => { value.cases[0].actorAddress = address(99); });
      assert.throws(() => buildSearcherStagedEntryDevelopment(fixture.input), /actorAddress is forbidden/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("entry observation mismatch", () => {
    const fixture = createFixture();
    try {
      mutateTrajectory(fixture, (value) => { value.cases[0].observations[0].blockNumber += 1; });
      assert.throws(() => buildSearcherStagedEntryDevelopment(fixture.input), /Entry observation mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("malformed raw delta", () => {
    const fixture = createFixture();
    try {
      const database = new DatabaseSync(fixture.databasePath);
      database.prepare("UPDATE swaps SET quote_delta_raw = '1.5' WHERE pool_address = ?").run(address(1_000));
      database.close();
      mutateTrajectory(fixture, (value) => {
        value.source.activityDatabaseSha256 = createHash("sha256")
          .update(readFileSync(fixture.databasePath)).digest("hex");
      });
      assert.throws(() => buildSearcherStagedEntryDevelopment(fixture.input), /Malformed swap row/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("output aliases trajectory", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => buildSearcherStagedEntryDevelopment({
        ...fixture.input,
        outputPath: fixture.trajectoryPath,
      }), /may not overwrite a source artifact/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly trajectoryPath: string;
  readonly databasePath: string;
  readonly outputPath: string;
  readonly input: BuildStagedEntryDevelopmentInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "staged-entry-development-"));
  const trajectoryPath = join(root, "trajectories.json");
  const databasePath = join(root, "activity.sqlite");
  const outputPath = join(root, "plans.json");
  const database = new DatabaseSync(databasePath);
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
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);
  `);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const cases: Array<Record<string, unknown>> = [];
  let sequence = 0;
  for (let index = 0; index < 62; index += 1) {
    const entry = 10_000 + index * 500;
    const pool = address(1_000 + index);
    const token = address(2_000 + index);
    const role = index % 2 === 0 ? "selected" : "control";
    const pairId = `pair-${Math.floor(index / 2)}`;
    const ammVersion = index % 3 === 0 ? "v2" : "v3";
    for (const [offset, side, quote] of [
      [-1, "buy", 100],
      [0, "buy", 105],
      [1, "buy", 107],
      [2, "buy", 108],
      [3, "sell", 120],
      [9, "buy", 110],
      [10, "buy", 112],
    ] as const) {
      sequence += 1;
      insert.run(ammVersion, pool, token, entry - 200, entry + offset, sequence, sequence,
        hash(sequence), address(3_000 + index), address(4_000 + sequence), side, String(quote), "-100");
    }
    cases.push({
      caseId: `${pairId}-${role}`,
      pairId,
      role,
      entryBlockNumber: entry,
      ammVersion,
      poolAddress: pool,
      tokenAddress: token,
      observations: Array.from({ length: 31 }, (_, observation) => ({
        blockNumber: entry + observation * 10,
        offsetBlocks: observation * 10,
      })),
    });
  }
  database.close();
  writeJson(trajectoryPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1,
    developmentOnly: true,
    promotionEligible: false,
    configuration: { observationCadenceBlocks: 10, causalCutoff: "observation_block_minus_1" },
    source: {
      activityDatabasePath: databasePath,
      activityDatabaseSha256: createHash("sha256").update(readFileSync(databasePath)).digest("hex"),
    },
    cases,
  });
  return {
    root,
    trajectoryPath,
    databasePath,
    outputPath,
    input: { trajectoryPath, activityDatabasePath: databasePath, outputPath, generatedAt: 999 },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function mutateTrajectory(fixture: Fixture, mutate: (value: any) => void): void {
  const value = JSON.parse(readFileSync(fixture.trajectoryPath, "utf8"));
  mutate(value);
  writeJson(fixture.trajectoryPath, value);
}

function assertNoSensitiveEvidence(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) { candidate.forEach(visit); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (normalized !== "actorfree") {
        assert.ok(!["actor", "wallet", "outcome", "return", "pnl", "profit", "future"]
          .some((term) => normalized.includes(term)), `sensitive key ${key}`);
      }
      visit(nested);
    }
  };
  visit(value);
}

function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function address(value: number): `0x${string}` { return `0x${value.toString(16).padStart(40, "0")}`; }
function hash(value: number): `0x${string}` { return `0x${value.toString(16).padStart(64, "0")}`; }
