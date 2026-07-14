import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID } from "../src/constants.js";
import { buildDelayedEntryTemplate } from "../src/oracle/generate-delayed-entries.js";
import type { OracleManifest } from "../src/oracle/types.js";

const POOL = address(1);
const TOKEN = address(2);
const QUOTE = address(3);

test("anchors delayed entries to first swap and uses the next bounded timestamp sample", () => {
  const activity = new DatabaseSync(":memory:");
  activity.exec("CREATE TABLE pools(pool_address TEXT PRIMARY KEY, first_swap_block INTEGER, token_address TEXT NOT NULL)");
  activity.prepare("INSERT INTO pools VALUES (?, ?, ?)").run(POOL.toLowerCase(), 100, TOKEN.toLowerCase());
  const times = new DatabaseSync(":memory:");
  times.exec("CREATE TABLE block_times(block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  times.prepare("INSERT INTO block_times VALUES (?, ?)").run(205, 1_000_000);
  const result = buildDelayedEntryTemplate({
    template: manifest(),
    activityDatabase: activity,
    blockTimeDatabase: times,
    delayBlocks: 100,
  });
  assert.equal(result.manifest.cases[0]!.blockNumber, 200);
  assert.equal(result.manifest.cases[0]!.selection?.entryAt, 1_000_000);
  assert.equal(result.manifest.cases[0]!.selection?.stratum, "first-swap-delay-100");
  assert.equal(result.manifest.cases[0]!.selection?.h6FinalReturn, null);
  assert.deepEqual(result.sampleLags, [5]);
  activity.close();
  times.close();
});

test("fails closed when the timestamp sample is too far after the target block", () => {
  const activity = new DatabaseSync(":memory:");
  activity.exec("CREATE TABLE pools(pool_address TEXT PRIMARY KEY, first_swap_block INTEGER, token_address TEXT NOT NULL)");
  activity.prepare("INSERT INTO pools VALUES (?, ?, ?)").run(POOL.toLowerCase(), 100, TOKEN.toLowerCase());
  const times = new DatabaseSync(":memory:");
  times.exec("CREATE TABLE block_times(block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  times.prepare("INSERT INTO block_times VALUES (?, ?)").run(226, 1_000_000);
  assert.throws(() => buildDelayedEntryTemplate({
    template: manifest(),
    activityDatabase: activity,
    blockTimeDatabase: times,
    delayBlocks: 100,
  }), /sample lag 26 exceeds 25/u);
  activity.close();
  times.close();
});

function manifest(): OracleManifest {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1,
    cases: [{
      caseId: "case",
      ammVersion: "v2",
      blockNumber: 250,
      poolAddress: POOL,
      tokenAddress: TOKEN,
      quoteAddress: QUOTE,
      amountInRaw: "1",
      selection: { entryAt: 2_000_000, h6FinalReturn: 1, h6MaxReturn: 2, cohortSplit: "train" },
    }],
  };
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
