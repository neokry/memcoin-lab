import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { getAddress } from "viem";
import type { OracleManifest } from "../src/oracle/types.js";
import { analyzeSearcherActivity } from "../src/research/analyze-searcher-activity.js";

const RECIPIENT = "0x0000000000000000000000000000000000000010";
const CURRENT_POOL = "0x0000000000000000000000000000000000000020";

test("uses only other-pool recipient history mined strictly before a cohort decision", () => {
  const root = mkdtempSync(join(tmpdir(), "analyze-searchers-"));
  const databasePath = join(root, "activity.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE pools (pool_address TEXT PRIMARY KEY, first_swap_block INTEGER NOT NULL);
    CREATE TABLE early_buys (
      event_recipient TEXT NOT NULL, pool_address TEXT NOT NULL, amm_version TEXT NOT NULL,
      block_number INTEGER NOT NULL, transaction_index INTEGER NOT NULL, log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL, event_sender TEXT NOT NULL, launch_delay_blocks INTEGER NOT NULL
    );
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
      token_delta_raw TEXT NOT NULL
    );
    CREATE INDEX swaps_recipient_block_idx ON swaps(event_recipient, block_number);
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number);
  `);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, 0, ?, ?, 0, 0, ?, ?, ?, 'buy', '1', '1')");
  for (const [index, block] of [100, 200, 300].entries()) {
    const pool = address(130 + index);
    database.prepare("INSERT INTO pools VALUES (?, ?)").run(pool, block - 10);
    insert.run("v2", pool, address(150 + index), block - 20, block, hash(index + 1), address(160), RECIPIENT);
  }
  database.prepare("INSERT INTO pools VALUES (?, ?)").run(CURRENT_POOL, 350);
  insert.run("v2", CURRENT_POOL, address(80), 350, 390, hash(10), address(60), RECIPIENT);
  database.prepare("INSERT INTO pools VALUES (?, ?)").run(address(90), 390);
  insert.run("v2", address(90), address(91), 380, 400, hash(11), address(60), RECIPIENT);
  database.exec(`
    INSERT INTO early_buys
    SELECT event_recipient, pool_address, amm_version, block_number, transaction_index, log_index,
      transaction_hash, event_sender, block_number - pool_created_block
    FROM swaps WHERE side = 'buy';
    CREATE INDEX early_buys_recipient_block_idx ON early_buys(event_recipient, block_number);
  `);
  database.close();

  const report = analyzeSearcherActivity({
    databasePath,
    cohort: manifest(),
    cohortPath: join(root, "cohort.json"),
    topRecipientLimit: 10,
  });
  assert.equal(report.cohort[0]?.uniqueBuyerRecipientsBeforeDecision, 1);
  assert.equal(report.cohort[0]?.recurringRecipientCount3, 1);
  assert.equal(report.cohort[0]?.maximumPriorEarlyPools, 3);
  assert.equal(report.cohort[0]?.topRecipients[0]?.priorEarlyPools, 3);
  assert.equal(report.cohort[0]?.topRecipients[0]?.priorEarlyTransactions, 3);
  assert.ok(report.recurrence.every((row) => row.topRecipients[0]?.distinctPools === 5));
});

function manifest(): OracleManifest {
  return {
    schemaVersion: 1,
    chainId: 4663,
    generatedAt: 1,
    cases: [{
      caseId: "case-1",
      ammVersion: "v2",
      blockNumber: 400,
      poolAddress: getAddress(CURRENT_POOL),
      tokenAddress: getAddress(address(80)),
      quoteAddress: getAddress(address(1)),
      amountInRaw: "1",
      selection: {
        entryAt: 1,
        cohortRole: "profitability",
        cohortSeed: "test",
        cohortSplit: "test",
        samplingScore: "0".repeat(64),
        samplingWeight: 1,
      },
    }],
  };
}

function address(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
