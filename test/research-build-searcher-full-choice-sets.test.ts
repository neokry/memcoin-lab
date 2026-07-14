import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildSearcherFullChoiceSets,
  deduplicateFullChoiceSetRoutes,
  type FullChoiceSetMember,
} from "../src/research/build-searcher-full-choice-sets.js";

const ACTOR = address(1);
const OTHER_ACTOR = address(2);
const SELECTED_TOKEN = address(10);
const SELECTED_POOL = address(11);

test("builds every causal token choice and isolates actor provenance", () => {
  const fixture = createFixture();
  const selectedAlternate = address(12);
  const skippedToken = address(20);
  const skippedOlder = address(21);
  const skippedLatest = address(22);
  const otherToken = address(30);
  const otherPool = address(31);
  const currentBlockOnlyToken = address(40);
  const currentBlockOnlyPool = address(41);

  addPool(fixture.activity, SELECTED_POOL, SELECTED_TOKEN, 50);
  addPool(fixture.activity, selectedAlternate, SELECTED_TOKEN, 70);
  addPool(fixture.activity, skippedOlder, skippedToken, 60);
  addPool(fixture.activity, skippedLatest, skippedToken, 65);
  addPool(fixture.activity, otherPool, otherToken, 80);
  addPool(fixture.activity, currentBlockOnlyPool, currentBlockOnlyToken, 90);

  addSwap(fixture.activity, SELECTED_POOL, 90, "buy", address(101));
  addSwap(fixture.activity, SELECTED_POOL, 99, "sell", address(102));
  addSwap(fixture.activity, SELECTED_POOL, 100, "buy", address(103));
  addSwap(fixture.activity, selectedAlternate, 98, "buy", address(104));
  addSwap(fixture.activity, skippedOlder, 97, "buy", address(105));
  addSwap(fixture.activity, skippedOlder, 98, "sell", address(106));
  addSwap(fixture.activity, skippedLatest, 99, "buy", address(107));
  addSwap(fixture.activity, skippedLatest, 100, "sell", address(108));
  addSwap(fixture.activity, otherPool, 80, "ambiguous", address(109));
  addSwap(fixture.activity, currentBlockOnlyPool, 100, "buy", address(110));

  addChoiceEvent(fixture.controls, {
    eventId: "selected-event",
    actor: ACTOR,
    transactionHash: hash(1),
    block: 100,
    transactionIndex: 7,
    selectedToken: SELECTED_TOKEN,
    selectedPool: SELECTED_POOL,
    eligiblePoolCount: 5,
    eligibleTokenCount: 2,
  });
  addChoiceEvent(fixture.controls, {
    eventId: "future-event",
    actor: ACTOR,
    transactionHash: hash(2),
    block: 101,
    transactionIndex: 1,
    selectedToken: SELECTED_TOKEN,
    selectedPool: SELECTED_POOL,
    eligiblePoolCount: 0,
    eligibleTokenCount: 0,
  });
  addChoiceEvent(fixture.controls, {
    eventId: "other-actor-event",
    actor: OTHER_ACTOR,
    transactionHash: hash(3),
    block: 100,
    transactionIndex: 2,
    selectedToken: SELECTED_TOKEN,
    selectedPool: SELECTED_POOL,
    eligiblePoolCount: 0,
    eligibleTokenCount: 0,
  });
  fixture.activity.close();
  fixture.controls.close();

  const report = build(fixture);
  assert.deepEqual(report.summary, {
    epochs: 1,
    choiceSetMembers: 3,
    selectedMembers: 1,
    skippedMembers: 2,
    rawEligiblePools: 5,
    duplicateSkippedTokenRoutesRemoved: 1,
    earliestDecisionBlock: 100,
    latestDecisionBlock: 100,
  });
  assert.match(report.sources.activityDatabase.sha256, /^[0-9a-f]{64}$/u);
  assert.match(report.sources.controlsDatabase.sha256, /^[0-9a-f]{64}$/u);

  const output = new DatabaseSync(fixture.outputPath, { readOnly: true });
  const memberColumns = (output.prepare("PRAGMA table_info(choice_set_members)").all() as { name: string }[])
    .map((row) => row.name);
  assert.equal(memberColumns.includes("actor_address"), false);
  assert.equal(memberColumns.includes("transaction_hash"), false);
  assert.equal(memberColumns.includes("source_event_id"), false);

  const members = output.prepare(`
    SELECT pool_address, token_address, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks, selected_label
    FROM choice_set_members ORDER BY token_address
  `).all() as unknown as Array<Record<string, string | number>>;
  assert.equal(members.length, 3);
  assert.deepEqual({ ...members.find((row) => row.selected_label === 1) }, {
    pool_address: SELECTED_POOL,
    token_address: SELECTED_TOKEN,
    prior_swaps: 2,
    prior_buys: 1,
    prior_sells: 1,
    distinct_prior_recipients: 2,
    last_swap_block: 99,
    pool_age_blocks: 50,
    buy_share_bps: 5000,
    recency_blocks: 1,
    selected_label: 1,
  });
  const skipped = members.find((row) => row.token_address === skippedToken);
  assert.equal(skipped?.pool_address, skippedLatest);
  assert.equal(skipped?.prior_swaps, 1);
  assert.equal(skipped?.last_swap_block, 99);
  assert.equal(members.some((row) => row.token_address === currentBlockOnlyToken), false);

  assert.deepEqual({ ...output.prepare(`
    SELECT source_event_id, actor_address, transaction_hash, transaction_index,
      controls_eligible_token_count, rebuilt_skipped_token_count,
      full_choice_set_token_count
    FROM epoch_label_provenance
  `).get() }, {
    source_event_id: "selected-event",
    actor_address: ACTOR,
    transaction_hash: hash(1),
    transaction_index: 7,
    controls_eligible_token_count: 2,
    rebuilt_skipped_token_count: 2,
    full_choice_set_token_count: 3,
  });
  output.close();

  const persisted = JSON.parse(readFileSync(fixture.reportPath, "utf8")) as { summary: unknown };
  assert.deepEqual(persisted.summary, report.summary);
});

test("fails closed when the rebuilt eligible token count differs from controls", () => {
  const fixture = createFixture();
  const skippedToken = address(20);
  const skippedPool = address(21);
  addPool(fixture.activity, SELECTED_POOL, SELECTED_TOKEN, 50);
  addPool(fixture.activity, skippedPool, skippedToken, 60);
  addSwap(fixture.activity, SELECTED_POOL, 99, "buy", address(101));
  addSwap(fixture.activity, skippedPool, 99, "buy", address(102));
  addChoiceEvent(fixture.controls, {
    eventId: "mismatch",
    actor: ACTOR,
    transactionHash: hash(1),
    block: 100,
    transactionIndex: 1,
    selectedToken: SELECTED_TOKEN,
    selectedPool: SELECTED_POOL,
    eligiblePoolCount: 2,
    eligibleTokenCount: 2,
  });
  fixture.activity.close();
  fixture.controls.close();

  assert.throws(() => build(fixture), /Eligible token count mismatch/u);
  assert.equal(existsSync(fixture.outputPath), false);
  assert.equal(existsSync(fixture.reportPath), false);
});

test("route deduplication is deterministic and prefers recency before count", () => {
  const token = address(50);
  const olderBusy = member(address(51), token, 98, 10);
  const latestQuiet = member(address(52), token, 99, 1);
  const other = member(address(53), address(54), 97, 2);
  assert.deepEqual(
    deduplicateFullChoiceSetRoutes([olderBusy, other, latestQuiet]),
    deduplicateFullChoiceSetRoutes([latestQuiet, other, olderBusy]),
  );
  assert.deepEqual(
    deduplicateFullChoiceSetRoutes([olderBusy, other, latestQuiet]).map((row) => row.poolAddress),
    [latestQuiet.poolAddress, other.poolAddress],
  );
});

interface Fixture {
  readonly root: string;
  readonly activityPath: string;
  readonly controlsPath: string;
  readonly outputPath: string;
  readonly reportPath: string;
  readonly activity: DatabaseSync;
  readonly controls: DatabaseSync;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-full-choice-sets-"));
  const activityPath = join(root, "activity.sqlite");
  const controlsPath = join(root, "controls.sqlite");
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
  const controls = new DatabaseSync(controlsPath);
  controls.exec(`
    CREATE TABLE choice_events (
      event_id TEXT PRIMARY KEY,
      candidate_address TEXT NOT NULL,
      transaction_hash TEXT NOT NULL,
      entry_block INTEGER NOT NULL,
      entry_transaction_index INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      selected_pool_address TEXT NOT NULL,
      selected_amm_version TEXT NOT NULL,
      selected_route_resolution TEXT NOT NULL,
      selected_pool_count INTEGER NOT NULL,
      status TEXT NOT NULL,
      trailing_window_blocks INTEGER NOT NULL,
      eligible_pool_count INTEGER NOT NULL,
      eligible_token_count INTEGER NOT NULL
    ) STRICT;
  `);
  return {
    root,
    activityPath,
    controlsPath,
    outputPath: join(root, "full.sqlite"),
    reportPath: join(root, "full.json"),
    activity,
    controls,
  };
}

function build(fixture: Fixture) {
  return buildSearcherFullChoiceSets({
    activityDatabasePath: fixture.activityPath,
    controlsDatabasePath: fixture.controlsPath,
    actorAddress: ACTOR,
    developmentEndBlock: 100,
    trailingWindowBlocks: 20,
    outputDatabasePath: fixture.outputPath,
    outputReportPath: fixture.reportPath,
  });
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

function addChoiceEvent(database: DatabaseSync, input: {
  readonly eventId: string;
  readonly actor: string;
  readonly transactionHash: string;
  readonly block: number;
  readonly transactionIndex: number;
  readonly selectedToken: string;
  readonly selectedPool: string;
  readonly eligiblePoolCount: number;
  readonly eligibleTokenCount: number;
}): void {
  database.prepare(`
    INSERT INTO choice_events VALUES (?, ?, ?, ?, ?, ?, ?, 'v3',
      'single_pool', 1, 'flow_confirmation', 20, ?, ?)
  `).run(
    input.eventId,
    input.actor,
    input.transactionHash,
    input.block,
    input.transactionIndex,
    input.selectedToken,
    input.selectedPool,
    input.eligiblePoolCount,
    input.eligibleTokenCount,
  );
}

function member(
  poolAddress: string,
  tokenAddress: string,
  lastSwapBlock: number,
  priorSwaps: number,
): FullChoiceSetMember {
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
