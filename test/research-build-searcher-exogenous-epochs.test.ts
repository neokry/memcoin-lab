import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildSearcherExogenousEpochs,
  deduplicateExogenousRoutes,
  type ExogenousEpochMember,
} from "../src/research/build-searcher-exogenous-epochs.js";

const DEVELOPMENT_SELECTED_TOKEN = address(10);
const DEVELOPMENT_SKIPPED_TOKEN = address(11);

test("builds fixed exogenous epochs through b-1 and embargoes every development token", () => {
  const fixture = createFixture();
  const developmentPool = address(20);
  const tokenA = address(30);
  const tokenAOlderPool = address(31);
  const tokenALatestPool = address(32);
  const tokenB = address(40);
  const tokenBPool = address(41);
  const atDecisionToken = address(50);
  const atDecisionPool = address(51);
  const futureCreatedToken = address(60);
  const futureCreatedPool = address(61);

  addDevelopmentMember(fixture.development, "development-1", 90, DEVELOPMENT_SELECTED_TOKEN, 1);
  addDevelopmentMember(fixture.development, "development-2", 100, DEVELOPMENT_SKIPPED_TOKEN);

  addPool(fixture.activity, developmentPool, DEVELOPMENT_SKIPPED_TOKEN, 50);
  addPool(fixture.activity, tokenAOlderPool, tokenA, 50);
  addPool(fixture.activity, tokenALatestPool, tokenA, 60);
  addPool(fixture.activity, tokenBPool, tokenB, 70);
  addPool(fixture.activity, atDecisionPool, atDecisionToken, 90);
  addPool(fixture.activity, futureCreatedPool, futureCreatedToken, 110);

  addSwap(fixture.activity, developmentPool, 109, "buy", address(101));
  addSwap(fixture.activity, tokenAOlderPool, 101, "buy", address(102));
  addSwap(fixture.activity, tokenAOlderPool, 108, "sell", address(103));
  addSwap(fixture.activity, tokenALatestPool, 109, "buy", address(104));
  addSwap(fixture.activity, tokenBPool, 105, "ambiguous", address(105));
  addSwap(fixture.activity, atDecisionPool, 110, "buy", address(106));
  addSwap(fixture.activity, tokenALatestPool, 111, "sell", address(107));
  addSwap(fixture.activity, atDecisionPool, 120, "sell", address(108));
  // Deliberately inconsistent source chronology: created_block still has to be < b.
  addSwap(fixture.activity, futureCreatedPool, 109, "buy", address(109));
  fixture.activity.close();
  fixture.development.close();

  const report = build(fixture);
  assert.deepEqual(report.summary, {
    scheduledEpochs: 3,
    emittedEpochs: 2,
    skippedEpochs: 1,
    skippedEpochsByReason: { fewerThanTwoEligibleUnseenTokens: 1 },
    members: 4,
    developmentEmbargoTokens: 2,
    developmentEmbargoedRoutes: 1,
    rawEligiblePoolsAfterEmbargo: 6,
    duplicateTokenRoutesRemoved: 1,
    earliestScheduledBlock: 110,
    latestScheduledBlock: 130,
    earliestEmittedBlock: 110,
    latestEmittedBlock: 120,
  });
  assert.equal(report.configuration.developmentLatestDecisionBlock, 100);
  assert.match(report.sources.activityDatabase.sha256, /^[0-9a-f]{64}$/u);
  assert.match(report.sources.developmentChoiceSetDatabase.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(report.limitations.some((value) => /lacks as-of liquidity.*risk.*executability/u.test(value)));

  const output = new DatabaseSync(fixture.outputPath, { readOnly: true });
  const tables = (output.prepare(`
    SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name
  `).all() as { name: string }[]).map((row) => row.name);
  assert.deepEqual(tables, ["build_metadata", "exogenous_epoch_members"]);

  const columns = (output.prepare("PRAGMA table_info(exogenous_epoch_members)").all() as { name: string }[])
    .map((row) => row.name);
  assert.deepEqual(columns, [
    "epoch_id", "decision_block", "pool_address", "token_address", "amm_version",
    "created_block", "prior_swaps", "prior_buys", "prior_sells", "distinct_prior_recipients",
    "last_swap_block", "pool_age_blocks", "buy_share_bps", "recency_blocks",
  ]);
  for (const forbidden of ["actor", "candidate", "transaction", "selected", "label", "outcome", "return", "pnl", "future"]) {
    assert.equal(columns.some((column) => column.includes(forbidden)), false);
  }

  const members = output.prepare(`
    SELECT epoch_id, decision_block, pool_address, token_address, prior_swaps,
      prior_buys, prior_sells, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks
    FROM exogenous_epoch_members ORDER BY decision_block, token_address
  `).all() as unknown as Array<Record<string, string | number>>;
  assert.deepEqual([...new Set(members.map((row) => row.decision_block))], [110, 120]);
  assert.equal(members.some((row) => row.decision_block === 130), false);
  assert.equal(members.some((row) => row.token_address === DEVELOPMENT_SELECTED_TOKEN), false);
  assert.equal(members.some((row) => row.token_address === DEVELOPMENT_SKIPPED_TOKEN), false);
  assert.equal(members.some((row) => row.token_address === futureCreatedToken), false);

  const firstA = members.find((row) => row.decision_block === 110 && row.token_address === tokenA);
  assert.deepEqual(firstA === undefined ? undefined : { ...firstA }, {
    epoch_id: "exogenous-110",
    decision_block: 110,
    pool_address: tokenALatestPool,
    token_address: tokenA,
    prior_swaps: 1,
    prior_buys: 1,
    prior_sells: 0,
    last_swap_block: 109,
    pool_age_blocks: 50,
    buy_share_bps: 10000,
    recency_blocks: 1,
  });
  assert.equal(
    members.some((row) => row.decision_block === 110 && row.token_address === atDecisionToken),
    false,
  );
  assert.equal(
    members.some((row) => row.decision_block === 120 && row.token_address === atDecisionToken),
    true,
  );
  output.close();

  const persisted = JSON.parse(readFileSync(fixture.reportPath, "utf8")) as { summary: unknown };
  assert.deepEqual(persisted.summary, report.summary);
});

test("route deduplication is order-independent and applies recency, count, then address", () => {
  const token = address(70);
  const otherToken = address(71);
  const staleBusy = member(address(80), token, 100, 20);
  const latestQuiet = member(address(83), token, 101, 1);
  const latestBusyHigh = member(address(82), token, 101, 3);
  const latestBusyLow = member(address(81), token, 101, 3);
  const other = member(address(90), otherToken, 99, 2);
  const forward = deduplicateExogenousRoutes([
    staleBusy, latestQuiet, latestBusyHigh, latestBusyLow, other,
  ]);
  const reverse = deduplicateExogenousRoutes([
    other, latestBusyLow, latestBusyHigh, latestQuiet, staleBusy,
  ]);
  assert.deepEqual(forward, reverse);
  assert.deepEqual(forward.map((row) => row.poolAddress), [latestBusyLow.poolAddress, other.poolAddress]);
});

test("fails closed on malformed source schemas and leaves no artifacts", () => {
  const fixture = createFixture();
  addDevelopmentMember(fixture.development, "development-1", 100, DEVELOPMENT_SELECTED_TOKEN);
  fixture.activity.exec("DROP TABLE swaps");
  fixture.activity.exec(`
    CREATE TABLE swaps (
      pool_address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      side TEXT NOT NULL
    ) STRICT
  `);
  fixture.activity.close();
  fixture.development.close();

  assert.throws(() => build(fixture), /Source schema mismatch: swaps\.event_recipient is missing/u);
  assert.equal(existsSync(fixture.outputPath), false);
  assert.equal(existsSync(fixture.reportPath), false);

  const missingDevelopment = createFixture();
  missingDevelopment.development.exec("DROP TABLE choice_set_members");
  missingDevelopment.development.exec("CREATE TABLE choice_set_members (decision_block INTEGER) STRICT");
  missingDevelopment.activity.close();
  missingDevelopment.development.close();
  assert.throws(
    () => build(missingDevelopment),
    /Source schema mismatch: choice_set_members\.token_address is missing/u,
  );
  assert.equal(existsSync(missingDevelopment.outputPath), false);
});

test("rejects source aliases and an evaluation boundary inside the embargo", () => {
  const aliasFixture = createFixture();
  addDevelopmentMember(aliasFixture.development, "development-1", 100, DEVELOPMENT_SELECTED_TOKEN);
  aliasFixture.activity.close();
  aliasFixture.development.close();
  const outputAlias = join(aliasFixture.root, "activity-output-alias.sqlite");
  linkSync(aliasFixture.activityPath, outputAlias);
  assert.throws(
    () => buildSearcherExogenousEpochs({
      ...buildInput(aliasFixture),
      outputDatabasePath: outputAlias,
    }),
    /alias source databases/u,
  );

  const embargoFixture = createFixture();
  addDevelopmentMember(embargoFixture.development, "development-1", 100, DEVELOPMENT_SELECTED_TOKEN);
  embargoFixture.activity.close();
  embargoFixture.development.close();
  assert.throws(
    () => buildSearcherExogenousEpochs({
      ...buildInput(embargoFixture),
      evaluationStartBlock: 109,
      evaluationEndBlock: 129,
    }),
    /must be greater than development latest decision block plus embargoBlocks/u,
  );
  assert.equal(existsSync(embargoFixture.outputPath), false);
  assert.equal(existsSync(embargoFixture.reportPath), false);
});

interface Fixture {
  readonly root: string;
  readonly activityPath: string;
  readonly developmentPath: string;
  readonly outputPath: string;
  readonly reportPath: string;
  readonly activity: DatabaseSync;
  readonly development: DatabaseSync;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-exogenous-epochs-"));
  const activityPath = join(root, "activity.sqlite");
  const developmentPath = join(root, "development.sqlite");
  const activity = new DatabaseSync(activityPath);
  activity.exec(`
    CREATE TABLE pools (
      pool_address TEXT PRIMARY KEY,
      amm_version TEXT NOT NULL,
      token_address TEXT NOT NULL,
      created_block INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE swaps (
      pool_address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_recipient TEXT NOT NULL,
      side TEXT NOT NULL
    ) STRICT;
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number);
  `);
  const development = new DatabaseSync(developmentPath);
  development.exec(`
    CREATE TABLE choice_set_members (
      epoch_id TEXT NOT NULL,
      decision_block INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      selected_label INTEGER NOT NULL
    ) STRICT;
  `);
  return {
    root,
    activityPath,
    developmentPath,
    outputPath: join(root, "exogenous.sqlite"),
    reportPath: join(root, "exogenous.json"),
    activity,
    development,
  };
}

function build(fixture: Fixture) {
  return buildSearcherExogenousEpochs(buildInput(fixture));
}

function buildInput(fixture: Fixture) {
  return {
    activityDatabasePath: fixture.activityPath,
    developmentChoiceSetDatabasePath: fixture.developmentPath,
    evaluationStartBlock: 110,
    evaluationEndBlock: 130,
    cadenceBlocks: 10,
    trailingWindowBlocks: 10,
    embargoBlocks: 9,
    outputDatabasePath: fixture.outputPath,
    outputReportPath: fixture.reportPath,
  };
}

function addDevelopmentMember(
  database: DatabaseSync,
  epochId: string,
  decisionBlock: number,
  tokenAddress: string,
  selectedLabel = 0,
): void {
  database.prepare("INSERT INTO choice_set_members VALUES (?, ?, ?, ?)")
    .run(epochId, decisionBlock, tokenAddress, selectedLabel);
}

function addPool(database: DatabaseSync, pool: string, token: string, createdBlock: number): void {
  database.prepare("INSERT INTO pools VALUES (?, 'v3', ?, ?)").run(pool, token, createdBlock);
}

let swapSequence = 0;
function addSwap(
  database: DatabaseSync,
  pool: string,
  block: number,
  side: "buy" | "sell" | "ambiguous",
  recipient: string,
): void {
  swapSequence += 1;
  database.prepare("INSERT INTO swaps VALUES (?, ?, 0, ?, ?, ?, ?)").run(
    pool,
    block,
    swapSequence,
    hash(1000 + swapSequence),
    recipient,
    side,
  );
}

function member(
  poolAddress: string,
  tokenAddress: string,
  lastSwapBlock: number,
  priorSwaps: number,
): ExogenousEpochMember {
  return {
    poolAddress,
    tokenAddress,
    ammVersion: "v3",
    createdBlock: 1,
    priorSwaps,
    priorBuys: priorSwaps,
    priorSells: 0,
    distinctPriorRecipients: priorSwaps,
    lastSwapBlock,
  };
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
