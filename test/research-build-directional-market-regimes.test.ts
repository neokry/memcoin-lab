import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildDirectionalMarketRegimes,
  type DirectionalMarketRegimeConfig,
} from "../src/research/build-directional-market-regimes.js";

test("builds causal WETH-flow leaders, deduplicates routes, and tracks persistence", () => {
  const fixture = createFixture();
  const tokenA = address(1);
  const tokenB = address(2);
  const oldToken = address(3);
  const poolAQuiet = address(11);
  const poolABusy = address(12);
  const poolB = address(13);
  const oldPool = address(14);
  addPool(fixture.database, poolAQuiet, tokenA, "v3", 50, 70);
  addPool(fixture.database, poolABusy, tokenA, "v3", 60, 80);
  addPool(fixture.database, poolB, tokenB, "v2", 70, 85);
  addPool(fixture.database, oldPool, oldToken, "v2", 1, 10);

  addSwap(fixture.database, poolABusy, tokenA, "v3", 60, 80, 75, "buy", 20n, address(101));
  addSwap(fixture.database, poolABusy, tokenA, "v3", 60, 80, 94, "buy", 100n, address(102));
  addSwap(fixture.database, poolABusy, tokenA, "v3", 60, 80, 95, "buy", 100n, address(103));
  addSwap(fixture.database, poolABusy, tokenA, "v3", 60, 80, 96, "sell", -20n, address(104));
  addSwap(fixture.database, poolAQuiet, tokenA, "v3", 50, 70, 97, "buy", 50n, address(105));
  addSwap(fixture.database, poolB, tokenB, "v2", 70, 85, 98, "buy", 80n, address(106));
  addSwap(fixture.database, oldPool, oldToken, "v2", 1, 10, 99, "buy", 1_000n, address(107));
  addSwap(fixture.database, poolB, tokenB, "v2", 70, 85, 100, "buy", 10_000n, address(108));
  addSwap(fixture.database, poolABusy, tokenA, "v3", 60, 80, 109, "buy", 20_000n, address(109));
  fixture.database.close();

  const report = runBuild(fixture);
  assert.equal(report.summary.scheduledEpochs, 2);
  assert.equal(report.summary.epochsWithLeader, 2);
  assert.equal(report.summary.uniqueLeaderTokens, 1);

  const output = new DatabaseSync(fixture.outputPath, { readOnly: true });
  const epochs = output.prepare("SELECT * FROM regime_epochs ORDER BY decision_block").all() as unknown as Array<Record<string, string | number | null>>;
  assert.equal(epochs.length, 2);
  assert.deepEqual({
    block: epochs[0]?.decision_block,
    active: epochs[0]?.active_tokens,
    buy: epochs[0]?.short_buy_quote_raw,
    sell: epochs[0]?.short_sell_quote_raw,
    leader: epochs[0]?.leader_token_address,
    share: epochs[0]?.leader_market_buy_share_bps,
    ratio: epochs[0]?.leader_to_second_buy_flow_bps,
    persistence: epochs[0]?.leader_persistence_epochs,
  }, {
    block: 100,
    active: 2,
    buy: "280",
    sell: "20",
    leader: tokenA,
    share: 7142,
    ratio: 25000,
    persistence: 1,
  });
  assert.equal(epochs[1]?.leader_token_address, tokenA);
  assert.equal(epochs[1]?.leader_persistence_epochs, 2);

  const firstMembers = output.prepare(`
    SELECT * FROM regime_members WHERE decision_block = 100 ORDER BY rank
  `).all() as unknown as Array<Record<string, string | number | null>>;
  assert.equal(firstMembers.length, 2);
  assert.equal(firstMembers[0]?.pool_address, poolABusy);
  assert.equal(firstMembers[0]?.route_count, 2);
  assert.equal(firstMembers[0]?.short_buy_quote_raw, "200");
  assert.equal(firstMembers[0]?.short_sell_quote_raw, "20");
  assert.equal(firstMembers[0]?.baseline_buy_quote_raw, "20");
  assert.equal(firstMembers[0]?.buy_rate_acceleration_bps, 200000);
  assert.equal(firstMembers.some((row) => row.token_address === oldToken), false);
  assert.equal(firstMembers.some((row) => row.short_buy_quote_raw === "10000"), false);

  const columns = (output.prepare("PRAGMA table_info(regime_members)").all() as unknown as { name: string }[])
    .map((row) => row.name);
  for (const fragment of ["actor", "transaction", "selected", "label", "outcome", "return", "pnl", "future"]) {
    assert.equal(columns.some((column) => column.includes(fragment)), false);
  }
  output.close();

  const persisted = JSON.parse(readFileSync(fixture.reportPath, "utf8")) as { summary: unknown };
  assert.deepEqual(persisted.summary, report.summary);
});

test("fails closed on malformed schemas, source hash drift, and output aliases", () => {
  const malformed = createFixture();
  malformed.database.exec("ALTER TABLE swaps RENAME TO broken_swaps");
  malformed.database.close();
  assert.throws(() => runBuild(malformed), /Source schema mismatch: swaps\.pool_address is missing/u);
  assert.equal(existsSync(malformed.outputPath), false);
  assert.equal(existsSync(malformed.reportPath), false);

  const drift = createFixture();
  drift.database.close();
  const driftConfig = configFor(drift.databasePath);
  assert.throws(() => buildDirectionalMarketRegimes({
    activityDatabasePath: drift.databasePath,
    config: {
      ...driftConfig,
      source: { ...driftConfig.source, activityDatabaseSha256: "0".repeat(64) },
    },
    outputDatabasePath: drift.outputPath,
    outputReportPath: drift.reportPath,
  }), /hash does not match/u);

  const alias = createFixture();
  alias.database.close();
  const hardlink = join(alias.root, "source-alias.sqlite");
  linkSync(alias.databasePath, hardlink);
  assert.throws(() => buildDirectionalMarketRegimes({
    activityDatabasePath: alias.databasePath,
    config: configFor(alias.databasePath),
    outputDatabasePath: hardlink,
    outputReportPath: alias.reportPath,
  }), /alias source databases/u);
});

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
  readonly outputPath: string;
  readonly reportPath: string;
  readonly database: DatabaseSync;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "directional-market-regimes-"));
  const databasePath = join(root, "activity.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE pools (
      pool_address TEXT PRIMARY KEY,
      first_swap_block INTEGER
    ) STRICT;
    CREATE TABLE swaps (
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL,
      pool_created_block INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      side TEXT NOT NULL,
      quote_delta_raw TEXT NOT NULL,
      event_recipient TEXT NOT NULL
    ) STRICT;
    CREATE INDEX swaps_block_idx ON swaps(block_number);
  `);
  return {
    root,
    databasePath,
    outputPath: join(root, "regimes.sqlite"),
    reportPath: join(root, "regimes.json"),
    database,
  };
}

function addPool(
  database: DatabaseSync,
  pool: string,
  _token: string,
  _version: "v2" | "v3",
  _createdBlock: number,
  firstSwapBlock: number,
): void {
  database.prepare("INSERT INTO pools(pool_address, first_swap_block) VALUES (?, ?)")
    .run(pool, firstSwapBlock);
}

let logIndex = 0;
function addSwap(
  database: DatabaseSync,
  pool: string,
  token: string,
  version: "v2" | "v3",
  createdBlock: number,
  _firstSwapBlock: number,
  block: number,
  side: "buy" | "sell" | "ambiguous",
  quoteDelta: bigint,
  recipient: string,
): void {
  database.prepare(`
    INSERT INTO swaps (
      pool_address, token_address, amm_version, pool_created_block,
      block_number, transaction_index, log_index, side,
      quote_delta_raw, event_recipient
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(pool, token, version, createdBlock, block, 0, logIndex++, side, quoteDelta.toString(), recipient);
}

function runBuild(fixture: Fixture) {
  return buildDirectionalMarketRegimes({
    activityDatabasePath: fixture.databasePath,
    config: configFor(fixture.databasePath),
    outputDatabasePath: fixture.outputPath,
    outputReportPath: fixture.reportPath,
  });
}

function configFor(databasePath: string): DirectionalMarketRegimeConfig {
  return {
    schemaVersion: 1,
    chainId: 4663,
    source: {
      activityDatabaseSha256: sha256(databasePath),
      activityWalSha256: null,
    },
    schedule: { startBlock: 100, endBlock: 110, cadenceBlocks: 10 },
    windows: { shortBlocks: 10, baselineBlocks: 20 },
    universe: { maximumLaunchAgeBlocks: 50, topMembersPerEpoch: 5 },
  };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
