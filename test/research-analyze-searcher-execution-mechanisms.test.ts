import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  analyzeSearcherExecutionMechanisms,
  type AnalyzeSearcherExecutionMechanismsInput,
} from "../src/research/analyze-searcher-execution-mechanisms.js";

const ACTOR = "0x00000000000000000000000000000000000000aa";
const TOKEN = "0x00000000000000000000000000000000000000bb";
const POOL = "0x00000000000000000000000000000000000000cc";

test("separates mechanical adds, external confirmation, fill direction, and inventory cycling", () => {
  const fixture = createFixture();
  try {
    const report = analyzeSearcherExecutionMechanisms({ ...fixture.input, generatedAt: 9_999 });
    assert.deepEqual(report.summary, {
      sourceEpisodes: 2,
      reconstructedEpisodes: 2,
      unmatchedOpeningEpisodes: 0,
      quoteSpendMismatchEpisodes: 0,
      actors: 1,
    });
    const first = report.episodes.find((row) => row.episodeId === "episode-1")!;
    assert.equal(first.buyTransactions, 1);
    assert.equal(first.continuationClass, "one_buy");
    const staged = report.episodes.find((row) => row.episodeId === "episode-2")!;
    assert.equal(staged.buyTransactions, 3);
    assert.equal(staged.sellTransactions, 1);
    assert.equal(staged.sellTransactionsBeforeLastBuy, 0);
    assert.equal(staged.buySpanBlocks, 3);
    assert.equal(staged.lastBuyToCloseBlocks, 2);
    assert.equal(staged.continuationClass, "mixed_external_flow");
    assert.equal(staged.pricePathClass, "averaging_up");
    assert.equal(staged.lastBuyOutputPerQuoteBpsVsFirst, 8_000);
    assert.equal(staged.allAddsHadExternalSwap, false);
    assert.equal(staged.allAddsHadExternalNetBuyFlow, false);
    assert.deepEqual(staged.tranches.slice(1).map((row) => row.externalIntervalBefore?.swaps), [1, 0]);
    assert.equal(staged.tranches[1]!.externalIntervalBefore!.buys, 1);
    assert.equal(report.byAddress[0]!.byBuyCount.one!.episodes, 1);
    assert.equal(report.byAddress[0]!.byBuyCount.three_to_four!.episodes, 1);
    assert.equal(report.byAddress[0]!.diagnostics.medianLastBuyOutputPerQuoteBpsVsFirst, 8_000);
    assert.equal(report.byAddress[0]!.diagnostics.addIntervals, 2);
    assert.equal(report.byAddress[0]!.diagnostics.addIntervalsAtMostOneBlock, 1);
    assert.deepEqual(report.byAddress[0]!.diagnostics.interBuyElapsedBlocks, {
      count: 2, minimum: 1, p25: 1, median: 1, p75: 1, p90: 1, p99: 1, maximum: 2,
    });
    assert.equal(report.byAddress[0]!.externallyConditionedAveragingUp.episodes, 1);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputPath, "utf8")), report);
  } finally { fixture.cleanup(); }
});

test("fails closed on incomplete caches and source overwrite aliases", async (t) => {
  await t.test("incomplete transaction cache", () => {
    const fixture = createFixture();
    try {
      const path = join(fixture.cacheDirectory, `${ACTOR}.json`);
      const cache = JSON.parse(readFileSync(path, "utf8"));
      cache.completed = false;
      writeJson(path, cache);
      assert.throws(() => analyzeSearcherExecutionMechanisms(fixture.input), /Incomplete or mismatched/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("output aliases edge source", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => analyzeSearcherExecutionMechanisms({
        ...fixture.input,
        outputPath: fixture.edgePath,
      }), /may not overwrite a source/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly edgePath: string;
  readonly databasePath: string;
  readonly cacheDirectory: string;
  readonly outputPath: string;
  readonly input: AnalyzeSearcherExecutionMechanismsInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "execution-mechanisms-"));
  const edgePath = join(root, "edge.json");
  const databasePath = join(root, "activity.sqlite");
  const cacheDirectory = join(root, "cache");
  const outputPath = join(root, "output.json");
  mkdirSync(cacheDirectory);
  const hashes = {
    open1: hash(1), sell1: hash(2), open2: hash(3), add2: hash(4), add3: hash(5), sell2: hash(6), external: hash(7),
  };
  writeJson(edgePath, {
    schemaVersion: 2,
    episodes: [
      episode("episode-1", hashes.open1, 10, 1, 12, "100", "-10", -1_000, false, 0),
      episode("episode-2", hashes.open2, 20, 1, 25, "300", "100", 3_333, true, 2),
    ],
  });
  writeJson(join(cacheDirectory, `${ACTOR}.json`), {
    schemaVersion: 1,
    address: ACTOR,
    completed: true,
    transactions: [
      tx(hashes.open1, 10), tx(hashes.sell1, 12), tx(hashes.open2, 20),
      tx(hashes.add2, 22), tx(hashes.add3, 23), tx(hashes.sell2, 25),
    ],
  });
  const database = new DatabaseSync(databasePath);
  database.exec(`CREATE TABLE swaps (
    pool_address TEXT NOT NULL, token_address TEXT NOT NULL, block_number INTEGER NOT NULL,
    transaction_index INTEGER NOT NULL, log_index INTEGER NOT NULL, transaction_hash TEXT NOT NULL,
    event_recipient TEXT NOT NULL, side TEXT NOT NULL, quote_delta_raw TEXT NOT NULL,
    token_delta_raw TEXT NOT NULL
  ) STRICT;
  CREATE INDEX swaps_block_tx_idx ON swaps(block_number, transaction_hash);
  CREATE INDEX swaps_pool_block_idx ON swaps(pool_address, block_number, transaction_index, log_index);`);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(POOL, TOKEN, 10, 1, 1, hashes.open1, ACTOR, "buy", "100", "1000");
  insert.run(POOL, TOKEN, 12, 1, 1, hashes.sell1, ACTOR, "sell", "-90", "-1000");
  insert.run(POOL, TOKEN, 20, 1, 1, hashes.open2, ACTOR, "buy", "100", "1000");
  insert.run(POOL, TOKEN, 21, 1, 1, hashes.external, "0x00000000000000000000000000000000000000dd", "buy", "50", "475");
  insert.run(POOL, TOKEN, 22, 2, 1, hashes.add2, ACTOR, "buy", "100", "900");
  insert.run(POOL, TOKEN, 23, 2, 1, hashes.add3, ACTOR, "buy", "100", "800");
  insert.run(POOL, TOKEN, 25, 1, 1, hashes.sell2, ACTOR, "sell", "-400", "-2700");
  database.close();
  return {
    root,
    edgePath,
    databasePath,
    cacheDirectory,
    outputPath,
    input: { edgeAnalysisPath: edgePath, activityDatabasePath: databasePath, transactionCacheDirectory: cacheDirectory, outputPath },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function episode(
  episodeId: string, transactionHash: string, openedBlock: number, transactionIndex: number,
  closedBlock: number, episodeQuoteSpentRaw: string, netPnlRaw: string, netReturnBps: number,
  profitable: boolean, sameBlockPriorSwaps: number,
): unknown {
  return {
    episodeId, address: ACTOR, tokenAddress: TOKEN, poolAddress: POOL, transactionHash,
    openedBlock, closedBlock, transactionIndex, logIndex: 1, episodeQuoteSpentRaw,
    allocatedGasRaw: "0", netPnlRaw, netReturnBps, profitable, priorSwaps: sameBlockPriorSwaps,
    sameBlockPriorSwaps,
  };
}
function tx(hashValue: string, blockNumber: number): unknown {
  return { hash: hashValue, blockNumber, from: ACTOR, successful: true };
}
function hash(value: number): string { return `0x${value.toString(16).padStart(64, "0")}`; }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
