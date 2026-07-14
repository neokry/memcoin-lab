import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hex } from "viem";
import type { ExplorerTransaction, SearcherPnlProfile, SearcherPnlReport } from "../src/research/analyze-searcher-pnl.js";
import { clusterSearcherEntities, profileFromTransactions } from "../src/research/cluster-searcher-entities.js";

const LEFT = address(1);
const RIGHT = address(2);
const FUNDER = address(3);
const ROUTER = address(4);

test("identifies only inbound transactions before first activity as pre-activity funding", () => {
  const rows = [
    transaction({ hashValue: 1, block: 1, from: FUNDER, to: LEFT }),
    transaction({ hashValue: 2, block: 2, from: LEFT, to: ROUTER }),
    transaction({ hashValue: 3, block: 3, from: address(5), to: LEFT }),
  ];
  const result = profileFromTransactions(LEFT, rows);
  assert.equal(result.firstSuccessfulOutgoingBlock, 2);
  assert.equal(result.preActivityInboundTransactions, 1);
  assert.deepEqual(result.preActivityFunders, [{ address: FUNDER, transactionCount: 1 }]);
  assert.equal(result.allInboundCounterparties.length, 2);
});

test("reports common funders and early-pool overlap without treating common routers as control", () => {
  const directory = mkdtempSync(join(tmpdir(), "searcher-clusters-"));
  const databasePath = join(directory, "activity.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE early_buys(
      event_recipient TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      launch_delay_blocks INTEGER NOT NULL
    ) STRICT;
  `);
  const insert = database.prepare("INSERT INTO early_buys VALUES (?, ?, ?, ?)");
  insert.run(LEFT.toLowerCase(), address(10).toLowerCase(), 100, 10);
  insert.run(LEFT.toLowerCase(), address(11).toLowerCase(), 110, 20);
  insert.run(RIGHT.toLowerCase(), address(10).toLowerCase(), 105, 15);
  insert.run(RIGHT.toLowerCase(), address(12).toLowerCase(), 120, 30);
  database.close();
  writeCache(directory, LEFT, [
    transaction({ hashValue: 1, block: 1, from: FUNDER, to: LEFT }),
    transaction({ hashValue: 2, block: 2, from: LEFT, to: ROUTER }),
  ]);
  writeCache(directory, RIGHT, [
    transaction({ hashValue: 3, block: 1, from: FUNDER, to: RIGHT }),
    transaction({ hashValue: 4, block: 2, from: RIGHT, to: ROUTER }),
  ]);
  try {
    const report = clusterSearcherEntities({
      databasePath,
      pnl: pnlReport([profile(LEFT), profile(RIGHT)]),
      pnlPath: join(directory, "pnl.json"),
      transactionCacheDirectory: directory,
    });
    const pair = report.pairs[0]!;
    assert.equal(pair.sharedEarlyPools, 1);
    assert.equal(pair.earlyPoolJaccardBps, 3_333);
    assert.equal(pair.medianSharedPoolEntryGapBlocks, 5);
    assert.deepEqual(pair.commonPreActivityFunders, [FUNDER]);
    assert.deepEqual(pair.commonOutgoingTargets, [ROUTER]);
    assert.deepEqual(pair.relatednessFlags, ["common_pre_activity_funder", "high_early_pool_overlap"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function writeCache(directory: string, actor: Address, transactions: readonly ExplorerTransaction[]): void {
  writeFileSync(join(directory, `${actor.toLowerCase()}.json`), JSON.stringify({
    schemaVersion: 1,
    address: actor,
    completed: true,
    startBlock: 0,
    nextPage: 1,
    transactions,
  }));
}

function transaction(input: {
  hashValue: number;
  block: number;
  from: Address;
  to: Address;
}): ExplorerTransaction {
  return {
    hash: hash(input.hashValue),
    blockNumber: input.block,
    from: input.from,
    to: input.to,
    gasUsed: "1",
    gasPrice: "1",
    successful: true,
  };
}

function profile(actor: Address): SearcherPnlProfile {
  return {
    address: actor,
    recurrencePools: 2,
    explorerTransactions: 2,
    outgoingSuccessfulTransactions: 1,
    indexedSwapTransactions: 1,
    indexedSwaps: 1,
    quoteSpentRaw: "1",
    quoteReceivedRaw: "0",
    swapTransactionGasWei: "1",
    observedCashPnlAfterSwapGasRaw: "-2",
    conservativeSelfFinancedPnlRaw: "-2",
    conservativeCapitalRaw: "2",
    conservativeReturnBps: -10_000,
    tokenClassifications: {
      closed_winner: 0, closed_loser: 0, open_inventory: 0, external_inventory: 0,
      buy_only: 1, sell_only: 0, ambiguous: 0,
    },
    closedWinnerGrossPnlRaw: "0",
    closedLoserGrossPnlRaw: "0",
    tokens: [],
  };
}

function pnlReport(profiles: readonly SearcherPnlProfile[]): SearcherPnlReport {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    methodology: {
      actor: "test", cashFlow: "test", conservativePnl: "test", gas: "test", coverage: "test", caveat: "test",
    },
    sourceEntityPath: "entities.json",
    sourceDatabasePath: "activity.sqlite",
    selectedEntities: profiles.length,
    profiles,
  };
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): Hex {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
