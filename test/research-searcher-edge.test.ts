import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SearcherEdgeEpisode } from "../src/research/analyze-searcher-edge.js";
import { analyzeSearcherEdge, compareFeature, summarizeEpisodes } from "../src/research/analyze-searcher-edge.js";

function episode(id: string, returnBps: number, pnl: string, priorSwaps: number): SearcherEdgeEpisode {
  return {
    episodeId: id,
    address: "0x0000000000000000000000000000000000000001",
    addressProfitableOverall: true,
    tokenAddress: "0x0000000000000000000000000000000000000002",
    poolAddress: "0x0000000000000000000000000000000000000003",
    ammVersion: "v3",
    transactionHash: `0x${id.padStart(64, "0")}`,
    eventSender: "0x0000000000000000000000000000000000000004",
    openedBlock: 100,
    closedBlock: 110,
    holdingBlocks: 10,
    transactionIndex: 1,
    logIndex: 1,
    blocksSincePoolCreation: 10,
    blocksSinceFirstSwap: 5,
    priorSwaps,
    priorBuys: priorSwaps,
    priorSells: 0,
    priorUniqueRecipients: priorSwaps,
    sameBlockPriorSwaps: 0,
    candidateSearchersEnteredBefore: 0,
    entryQuoteSpentRaw: "100",
    entryQuoteSpentMicroWeth: 0,
    entryShareOfEpisodeBps: 10_000,
    allocatedGasBpsOfEpisode: 1_000,
    episodeQuoteSpentRaw: "100",
    allocatedGasRaw: "10",
    netPnlRaw: pnl,
    netReturnBps: returnBps,
    profitable: BigInt(pnl) > 0n,
  };
}

test("summarizes exact episode capital, tail dependence, and holding behavior", () => {
  const rows = [episode("1", 1_000, "11", 0), episode("2", -500, "-6", 10)];
  const summary = summarizeEpisodes(rows);
  assert.equal(summary.totalCapitalRaw, "220");
  assert.equal(summary.totalNetPnlRaw, "5");
  assert.equal(summary.winnerRateBps, 5_000);
  assert.equal(summary.bestEpisodePnlRaw, "11");
  assert.equal(summary.leaveBestOutNetPnlRaw, "-6");
  assert.equal(summary.medianHoldingBlocks, 10);
});

test("compares winner and loser entry-state features without using future values for bins", () => {
  const rows = [
    episode("1", 100, "1", 0),
    episode("2", 100, "1", 1),
    episode("3", -100, "-1", 10),
    episode("4", -100, "-1", 20),
  ];
  const comparison = compareFeature(rows, "priorSwaps");
  assert.equal(comparison.winnerMedian, 0);
  assert.equal(comparison.loserMedian, 15);
  assert.deepEqual(comparison.quartiles.map((quartile) => quartile.summary.episodes), [1, 1, 1, 1]);
});

test("joins the exact opening transaction and excludes every log from that transaction from causal state", () => {
  const directory = mkdtempSync(join(tmpdir(), "searcher-edge-"));
  const databasePath = join(directory, "activity.sqlite");
  const cacheDirectory = join(directory, "cache");
  mkdirSync(cacheDirectory);
  const actor = "0x0000000000000000000000000000000000000001";
  const token = "0x0000000000000000000000000000000000000002";
  const pool = "0x0000000000000000000000000000000000000003";
  const priorHash = `0x${"1".padStart(64, "0")}`;
  const openingHash = `0x${"2".padStart(64, "0")}`;
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE pools(pool_address TEXT PRIMARY KEY, first_swap_block INTEGER);
    CREATE TABLE swaps(
      pool_address TEXT, amm_version TEXT, block_number INTEGER, transaction_index INTEGER,
      log_index INTEGER, transaction_hash TEXT, event_sender TEXT, event_recipient TEXT,
      quote_delta_raw TEXT, token_delta_raw TEXT, pool_created_block INTEGER,
      token_address TEXT, side TEXT
    );
    CREATE TABLE early_buys(
      pool_address TEXT, event_recipient TEXT, block_number INTEGER,
      transaction_index INTEGER, log_index INTEGER
    );
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);
  `);
  database.prepare("INSERT INTO pools VALUES (?, ?)").run(pool, 90);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, 'v3', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(pool, 99, 9, 1, priorHash, actor, actor, "10", "10", 80, token, "buy");
  insert.run(pool, 100, 10, 1, openingHash, actor, actor, "-5", "-5", 80, token, "sell");
  insert.run(pool, 100, 10, 2, openingHash, actor, actor, "100", "100", 80, token, "buy");
  database.prepare("INSERT INTO early_buys VALUES (?, ?, 99, 9, 1)").run(pool, actor);
  database.prepare("INSERT INTO early_buys VALUES (?, ?, 100, 10, 2)").run(pool, actor);
  database.close();
  writeFileSync(join(cacheDirectory, `${actor}.json`), JSON.stringify({
    transactions: [
      { hash: priorHash, from: actor, successful: true },
      { hash: openingHash, from: actor, successful: true },
    ],
  }));
  try {
    const report = analyzeSearcherEdge({
      reconciliation: {
        profiles: [{
          address: actor,
          reconciledSelfFinancedPnlRaw: "10",
          tokens: [{
            tokenAddress: token,
            closedEpisodes: [{
              openedBlock: 100,
              openedTransactionIndex: 10,
              openedTransactionHash: openingHash,
              closedBlock: 110,
              quoteSpentRaw: "100",
              selfFinancedQuoteReceivedRaw: "120",
              allocatedSwapGasWeiRaw: "10",
              netPnlRaw: "10",
            }],
          }],
        }],
      },
      reconciliationPath: join(directory, "reconciliation.json"),
      databasePath,
      transactionCacheDirectory: cacheDirectory,
    });
    assert.equal(report.unmatchedEpisodes, 0);
    assert.equal(report.episodes[0]!.transactionHash, openingHash);
    assert.equal(report.episodes[0]!.transactionIndex, 10);
    assert.equal(report.episodes[0]!.priorSwaps, 1);
    assert.equal(report.episodes[0]!.priorSells, 0);
    assert.equal(report.episodes[0]!.sameBlockPriorSwaps, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("computes causal prefixes in one ordered pass with transaction and first-swap semantics", () => {
  const directory = mkdtempSync(join(tmpdir(), "searcher-edge-prefix-"));
  const databasePath = join(directory, "activity.sqlite");
  const cacheDirectory = join(directory, "cache");
  mkdirSync(cacheDirectory);
  const actor = "0x0000000000000000000000000000000000000001";
  const candidate = "0x0000000000000000000000000000000000000002";
  const other = "0x0000000000000000000000000000000000000003";
  const hash = (value: number): string => `0x${value.toString(16).padStart(64, "0")}`;
  const [poolA, poolB, poolC, poolD] = [4, 5, 6, 7].map((value) => `0x${value.toString(16).padStart(40, "0")}`) as [string, string, string, string];
  const [tokenA, tokenB, tokenC, tokenD] = [8, 9, 10, 11].map((value) => `0x${value.toString(16).padStart(40, "0")}`) as [string, string, string, string];
  const [openingA1, openingA2, openingB, openingC, openingD] = [10, 20, 30, 40, 50].map(hash) as [string, string, string, string, string];
  const openingHashes = [openingA1, openingA2, openingB, openingC, openingD];
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE pools(pool_address TEXT PRIMARY KEY, first_swap_block INTEGER);
    CREATE TABLE swaps(
      pool_address TEXT, amm_version TEXT, block_number INTEGER, transaction_index INTEGER,
      log_index INTEGER, transaction_hash TEXT, event_sender TEXT, event_recipient TEXT,
      quote_delta_raw TEXT, token_delta_raw TEXT, pool_created_block INTEGER,
      token_address TEXT, side TEXT
    );
    CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);
    CREATE TABLE early_buys(
      pool_address TEXT, event_recipient TEXT, block_number INTEGER,
      transaction_index INTEGER, log_index INTEGER
    );
  `);
  const insertPool = database.prepare("INSERT INTO pools VALUES (?, ?)");
  insertPool.run(poolA, 90);
  insertPool.run(poolB, 200);
  insertPool.run(poolC, null);
  insertPool.run(poolD, 100);
  const insertSwap = database.prepare("INSERT INTO swaps VALUES (?, 'v3', ?, ?, ?, ?, ?, ?, ?, '1', ?, ?, ?)");
  insertSwap.run(poolA, 90, 1, 1, hash(1), other, candidate, "1", 80, tokenA, "buy");
  insertSwap.run(poolA, 99, 2, 1, hash(2), other, other, "1", 80, tokenA, "sell");
  insertSwap.run(poolA, 100, 5, 1, hash(3), other, actor, "1", 80, tokenA, "buy");
  insertSwap.run(poolA, 100, 10, 1, openingA1, actor, actor, "1", 80, tokenA, "sell");
  insertSwap.run(poolA, 100, 10, 2, openingA1, actor, actor, "100", 80, tokenA, "buy");
  insertSwap.run(poolA, 100, 20, 1, openingA2, actor, actor, "200", 80, tokenA, "buy");
  insertSwap.run(poolB, 200, 1, 1, openingB, actor, actor, "100", 180, tokenB, "buy");
  insertSwap.run(poolC, 299, 1, 1, hash(4), other, candidate, "1", 250, tokenC, "buy");
  insertSwap.run(poolC, 300, 2, 1, openingC, actor, actor, "100", 250, tokenC, "buy");
  insertSwap.run(poolD, 9_100, 1, 1, hash(5), other, candidate, "1", 90, tokenD, "buy");
  insertSwap.run(poolD, 9_101, 1, 1, hash(6), other, actor, "1", 90, tokenD, "buy");
  insertSwap.run(poolD, 9_200, 2, 1, openingD, actor, actor, "100", 90, tokenD, "buy");
  const insertEarlyBuy = database.prepare("INSERT INTO early_buys VALUES (?, ?, ?, ?, ?)");
  insertEarlyBuy.run(poolA, candidate, 90, 1, 1);
  insertEarlyBuy.run(poolA, actor, 100, 5, 1);
  insertEarlyBuy.run(poolA, actor, 100, 10, 2);
  insertEarlyBuy.run(poolA, actor, 100, 20, 1);
  insertEarlyBuy.run(poolB, actor, 200, 1, 1);
  insertEarlyBuy.run(poolD, candidate, 9_100, 1, 1);
  database.close();

  writeFileSync(join(cacheDirectory, `${actor}.json`), JSON.stringify({
    transactions: openingHashes.map((transactionHash) => ({ hash: transactionHash, from: actor, successful: true })),
  }));
  writeFileSync(join(cacheDirectory, `${candidate}.json`), JSON.stringify({ transactions: [] }));
  const closedEpisode = (openedBlock: number, openedTransactionHash: string, quoteSpentRaw = "100") => ({
    openedBlock,
    openedTransactionHash,
    closedBlock: openedBlock + 10,
    quoteSpentRaw,
    selfFinancedQuoteReceivedRaw: quoteSpentRaw,
    allocatedSwapGasWeiRaw: "1",
    netPnlRaw: "0",
  });

  try {
    const report = analyzeSearcherEdge({
      reconciliation: {
        profiles: [
          {
            address: actor,
            reconciledSelfFinancedPnlRaw: "1",
            tokens: [
              { tokenAddress: tokenA, closedEpisodes: [
                closedEpisode(100, openingA1),
                closedEpisode(100, openingA2, "200"),
              ] },
              { tokenAddress: tokenB, closedEpisodes: [closedEpisode(200, openingB)] },
              { tokenAddress: tokenC, closedEpisodes: [closedEpisode(300, openingC)] },
              { tokenAddress: tokenD, closedEpisodes: [closedEpisode(9_200, openingD)] },
            ],
          },
          { address: candidate, reconciledSelfFinancedPnlRaw: "0", tokens: [] },
        ],
      },
      reconciliationPath: join(directory, "reconciliation.json"),
      databasePath,
      transactionCacheDirectory: cacheDirectory,
    });
    const byHash = new Map(report.episodes.map((row) => [row.transactionHash, row]));
    assert.deepEqual(
      {
        swaps: byHash.get(openingA1)!.priorSwaps,
        buys: byHash.get(openingA1)!.priorBuys,
        sells: byHash.get(openingA1)!.priorSells,
        recipients: byHash.get(openingA1)!.priorUniqueRecipients,
        sameBlock: byHash.get(openingA1)!.sameBlockPriorSwaps,
        candidates: byHash.get(openingA1)!.candidateSearchersEnteredBefore,
      },
      { swaps: 3, buys: 2, sells: 1, recipients: 3, sameBlock: 1, candidates: 2 },
    );
    assert.deepEqual(
      {
        swaps: byHash.get(openingA2)!.priorSwaps,
        buys: byHash.get(openingA2)!.priorBuys,
        sells: byHash.get(openingA2)!.priorSells,
        sameBlock: byHash.get(openingA2)!.sameBlockPriorSwaps,
      },
      { swaps: 5, buys: 3, sells: 2, sameBlock: 3 },
    );
    assert.equal(byHash.get(openingB)!.priorSwaps, 0);
    assert.equal(byHash.get(openingB)!.blocksSinceFirstSwap, null);
    assert.equal(byHash.get(openingC)!.priorSwaps, 1);
    assert.equal(byHash.get(openingC)!.blocksSinceFirstSwap, null);
    assert.equal(byHash.get(openingC)!.candidateSearchersEnteredBefore, 0);
    assert.equal(byHash.get(openingD)!.priorSwaps, 2);
    assert.equal(byHash.get(openingD)!.candidateSearchersEnteredBefore, 1);

    const source = new DatabaseSync(databasePath, { readOnly: true });
    const persistedTargetTables = source.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'target_pools'").get() as { count: number };
    source.close();
    assert.equal(persistedTargetTables.count, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
