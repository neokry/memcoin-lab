import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Hex } from "viem";
import {
  buildSearcherActivityIndex,
  decodeIndexedSearcherSwap,
  type RawSearcherLog,
} from "../src/research/index-searcher-activity.js";

const WETH = getAddress("0x0000000000000000000000000000000000000001");
const TOKEN = getAddress("0x0000000000000000000000000000000000000002");
const POOL = getAddress("0x0000000000000000000000000000000000000003");
const SENDER = "0x0000000000000000000000000000000000000004";
const RECIPIENT = "0x0000000000000000000000000000000000000005";
const V2_SWAP = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const V3_SWAP = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

test("decodes quote-oriented V2 and signed V3 swap flow", () => {
  const v2 = decodeIndexedSearcherSwap(log(V2_SWAP, words(100n, 0n, 0n, 50n)), {
    address: POOL, ammVersion: "v2", tokenAddress: TOKEN, quoteTokenIndex: 0, createdBlock: 90,
  });
  assert.equal(v2?.side, "buy");
  assert.equal(v2?.quoteDeltaRaw, "100");
  assert.equal(v2?.tokenDeltaRaw, "50");
  assert.equal(v2?.eventRecipient, getAddress(RECIPIENT));

  const v3 = decodeIndexedSearcherSwap(log(V3_SWAP, words(signed(-50n), 100n, 0n, 0n, 0n)), {
    address: POOL, ammVersion: "v3", tokenAddress: TOKEN, quoteTokenIndex: 1, createdBlock: 90,
  });
  assert.equal(v3?.side, "buy");
  assert.equal(v3?.quoteDeltaRaw, "100");
  assert.equal(v3?.tokenDeltaRaw, "50");
});

test("builds a resumable canonical-quote swap index", () => {
  const root = mkdtempSync(join(tmpdir(), "searcher-index-"));
  const raw = join(root, "raw", "v2", "batch-00000");
  mkdirSync(raw, { recursive: true });
  const poolsPath = join(root, "pools.json");
  const databasePath = join(root, "searchers.sqlite");
  writeFileSync(poolsPath, JSON.stringify([{
    address: POOL,
    factoryAddress: SENDER,
    ammVersion: "v2",
    token0: WETH,
    token1: TOKEN,
    feeBps: 30,
    createdBlock: 90,
    createdTxHash: hash(9),
    source: "factory_log",
  }]));
  writeFileSync(join(raw, "90-100.json"), JSON.stringify([
    log(V2_SWAP, words(100n, 0n, 0n, 50n)),
    log("0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1", words(100n, 50n)),
  ]));

  const first = buildSearcherActivityIndex({ poolsPath, rawRoot: join(root, "raw"), databasePath, quoteAddress: WETH });
  const second = buildSearcherActivityIndex({ poolsPath, rawRoot: join(root, "raw"), databasePath, quoteAddress: WETH });
  assert.equal(first.coverage.indexedSwaps, 1);
  assert.equal(first.coverage.buySwaps, 1);
  assert.equal(first.source.rawLogsRead, 2);
  assert.deepEqual(second.coverage, first.coverage);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  assert.equal((database.prepare("SELECT COUNT(*) AS count FROM swaps").get() as { count: number }).count, 1);
  database.close();
  assert.ok(readFileSync(poolsPath, "utf8").length > 0);
});

function log(topic: string, data: Hex): RawSearcherLog {
  return {
    address: POOL,
    topics: [topic as Hex, topicAddress(SENDER), topicAddress(RECIPIENT)],
    data,
    blockNumber: "0x64" as Hex,
    transactionHash: hash(1),
    transactionIndex: "0x2" as Hex,
    logIndex: "0x3" as Hex,
    removed: false,
  };
}

function words(...values: bigint[]): Hex {
  return `0x${values.map((value) => value.toString(16).padStart(64, "0")).join("")}` as Hex;
}

function signed(value: bigint): bigint {
  return value < 0n ? (1n << 256n) + value : value;
}

function topicAddress(address: string): Hex {
  return `0x${address.slice(2).padStart(64, "0")}` as Hex;
}

function hash(value: number): Hex {
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}
