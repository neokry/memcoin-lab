import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildSearcherControls,
  deduplicateTokenRoutes,
  sampleSkippedControls,
  type OpportunityPoolState,
} from "../src/research/build-searcher-controls.js";

const ACTOR = address(1);
const SELECTED_TOKEN = address(2);
const SELECTED_POOL = address(3);

test("conservative cutoff excludes every swap in the current transaction and block", () => {
  const fixture = createFixture();
  addPool(fixture.database, SELECTED_POOL, SELECTED_TOKEN, 90);
  addSwap(fixture.database, { pool: SELECTED_POOL, token: SELECTED_TOKEN, block: 100, txIndex: 1, logIndex: 1, hash: hash(1), side: "sell" });
  addSwap(fixture.database, { pool: SELECTED_POOL, token: SELECTED_TOKEN, block: 100, txIndex: 1, logIndex: 2, hash: hash(1), side: "buy" });
  fixture.database.close();
  writeCache(fixture.cacheDirectory, [{ hash: hash(1), blockNumber: 100, from: ACTOR, successful: true }]);

  build(fixture);
  const output = new DatabaseSync(fixture.outputPath, { readOnly: true });
  const row = output.prepare("SELECT status, selected_prior_swaps_total FROM choice_events").get() as {
    status: string; selected_prior_swaps_total: number;
  };
  assert.equal(row.status, "unsupported_launch_zero_prior_state");
  assert.equal(row.selected_prior_swaps_total, 0);
  output.close();
});

test("token route deduplication is deterministic and favors latest trailing activity", () => {
  const token = address(10);
  const older = state(address(11), token, 195, 8);
  const latest = state(address(12), token, 199, 1);
  const other = state(address(13), address(14), 198, 3);
  const result = deduplicateTokenRoutes([older, other, latest]);
  assert.deepEqual(result.map((row) => row.poolAddress), [latest.poolAddress, other.poolAddress]);
});

test("control sampling is stable across source order", () => {
  const pools = Array.from({ length: 20 }, (_, index) => state(address(100 + index), address(200 + index), 199, 1));
  const first = sampleSkippedControls({ eventId: "event", pools, maxControls: 10, seed: "fixed" });
  const second = sampleSkippedControls({ eventId: "event", pools: [...pools].reverse(), maxControls: 10, seed: "fixed" });
  assert.equal(first.length, 10);
  assert.deepEqual(first, second);
});

test("launch entries are retained as unsupported and receive no skipped controls", () => {
  const fixture = createFixture();
  addPool(fixture.database, SELECTED_POOL, SELECTED_TOKEN, 100);
  addPool(fixture.database, address(4), address(5), 80);
  addSwap(fixture.database, { pool: address(4), token: address(5), block: 99, txIndex: 0, logIndex: 1, hash: hash(9), side: "buy" });
  addSwap(fixture.database, { pool: SELECTED_POOL, token: SELECTED_TOKEN, block: 100, txIndex: 1, logIndex: 1, hash: hash(1), side: "buy" });
  fixture.database.close();
  writeCache(fixture.cacheDirectory, [{ hash: hash(1), blockNumber: 100, from: ACTOR, successful: true }]);

  const report = build(fixture);
  assert.equal(report.summary.choiceEvents, 1);
  assert.equal(report.summary.unsupportedLaunchEvents, 1);
  assert.equal(report.summary.sampledControls, 0);
  const output = new DatabaseSync(fixture.outputPath, { readOnly: true });
  assert.equal((output.prepare("SELECT COUNT(*) AS count FROM choice_members WHERE role = 'skipped_control'").get() as { count: number }).count, 0);
  assert.equal((output.prepare("SELECT excluded_count FROM choice_exclusions WHERE reason = 'unsupported_launch_or_zero_prior_state'").get() as { excluded_count: number }).excluded_count, 1);
  output.close();
});

interface Fixture {
  readonly root: string;
  readonly sourcePath: string;
  readonly cacheDirectory: string;
  readonly outputPath: string;
  readonly reportPath: string;
  readonly database: DatabaseSync;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-controls-"));
  const sourcePath = join(root, "source.sqlite");
  const cacheDirectory = join(root, "cache");
  mkdirSync(cacheDirectory);
  const database = new DatabaseSync(sourcePath);
  database.exec(`
    CREATE TABLE pools (
      pool_address TEXT PRIMARY KEY,
      amm_version TEXT NOT NULL,
      token_address TEXT NOT NULL,
      quote_token_index INTEGER NOT NULL,
      created_block INTEGER NOT NULL,
      first_swap_block INTEGER
    ) STRICT;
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
    ) STRICT;
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);
    CREATE INDEX swaps_block_tx_idx ON swaps(block_number, transaction_hash);
  `);
  return {
    root,
    sourcePath,
    cacheDirectory,
    outputPath: join(root, "controls.sqlite"),
    reportPath: join(root, "controls.json"),
    database,
  };
}

function build(fixture: Fixture) {
  return buildSearcherControls({
    databasePath: fixture.sourcePath,
    transactionCacheDirectory: fixture.cacheDirectory,
    outputDatabasePath: fixture.outputPath,
    outputReportPath: fixture.reportPath,
    trailingWindowBlocks: 20,
    maxControls: 10,
    seed: "test",
  });
}

function addPool(database: DatabaseSync, pool: string, token: string, createdBlock: number): void {
  database.prepare("INSERT INTO pools VALUES (?, 'v3', ?, 0, ?, NULL)").run(pool, token, createdBlock);
}

function addSwap(database: DatabaseSync, input: {
  readonly pool: string;
  readonly token: string;
  readonly block: number;
  readonly txIndex: number;
  readonly logIndex: number;
  readonly hash: string;
  readonly side: "buy" | "sell";
}): void {
  database.prepare("INSERT INTO swaps VALUES ('v3', ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, '1', '1')").run(
    input.pool,
    input.token,
    input.block,
    input.txIndex,
    input.logIndex,
    input.hash,
    ACTOR,
    address(999),
    input.side,
  );
}

function writeCache(directory: string, transactions: readonly { readonly hash: string; readonly blockNumber: number; readonly from: string; readonly successful: boolean }[]): void {
  writeFileSync(join(directory, `${ACTOR}.json`), JSON.stringify({
    schemaVersion: 1,
    address: ACTOR,
    completed: true,
    startBlock: 0,
    nextPage: 1,
    transactions: transactions.map((transaction) => ({ ...transaction, to: null, gasUsed: "1", gasPrice: "1" })),
  }));
}

function state(poolAddress: string, tokenAddress: string, lastSwapBlock: number, priorSwapsWindow: number): OpportunityPoolState {
  return {
    poolAddress,
    tokenAddress,
    ammVersion: "v3",
    createdBlock: 1,
    priorSwapsWindow,
    priorBuysWindow: priorSwapsWindow,
    priorSellsWindow: 0,
    priorEventRecipientsWindow: priorSwapsWindow,
    lastSwapBlock,
  };
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
