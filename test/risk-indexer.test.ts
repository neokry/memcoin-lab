import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { RiskLogIndexer, parseRiskManifest, type RiskLogRpc } from "../src/risk/indexer.js";
import { TRANSFER_TOPIC, V3_BURN_TOPIC, V3_MINT_TOPIC } from "../src/risk/logs.js";
import { RiskLogStore } from "../src/risk/store.js";
import type { RpcLog } from "../src/sources/rpc.js";

const TOKEN = "0x0000000000000000000000000000000000000011" as Address;
const POOL = "0x0000000000000000000000000000000000000022" as Address;

function rpcLog(address: Address, block: number, index: number, topic0: Hex = TRANSFER_TOPIC): RpcLog {
  return {
    address,
    blockNumber: `0x${block.toString(16)}` as Hex,
    transactionHash: `0x${(block * 100 + index).toString(16).padStart(64, "0")}` as Hex,
    transactionIndex: "0x1",
    logIndex: `0x${index.toString(16)}` as Hex,
    topics: [topic0],
    data: "0x",
    removed: false,
  };
}

test("accepts an empty risk manifest as a no-op for an all-veto denominator", () => {
  assert.deepEqual(parseRiskManifest({ subjects: [] }), { subjects: [] });
});

test("scans only manifest ranges, selects topics, orders, deduplicates, and resumes", async () => {
  const calls: unknown[] = [];
  const rpc: RiskLogRpc = {
    async getLogs(filter) {
      calls.push(filter);
      const late = rpcLog(filter.address, filter.toBlock, 2);
      const early = rpcLog(filter.address, filter.fromBlock, 1);
      return [late, early, early];
    },
    async getGroupedLogs(filter) {
      calls.push(filter);
      return [
        rpcLog(filter.addresses[0]!, filter.toBlock, 2, V3_BURN_TOPIC),
        rpcLog(filter.addresses[0]!, filter.fromBlock, 1, V3_MINT_TOPIC),
      ];
    },
  };
  const manifest = parseRiskManifest({ subjects: [
    { kind: "token_transfer", address: TOKEN, creationBlock: 100, throughDecisionBlock: 109 },
    { kind: "v3_pool_liquidity", address: POOL, fromBlock: 200, throughBlock: 205 },
  ] });
  const store = new RiskLogStore(":memory:");
  try {
    const indexer = new RiskLogIndexer(store, rpc, { chunkSize: 5, retryBaseDelayMs: 0 });
    const partial = await indexer.scanManifest(manifest, { maximumChunksPerSubject: 1 });
    assert.deepEqual(partial.map((result) => result.complete), [false, false]);
    assert.equal(store.listSubjects()[0]?.nextBlock, 105);

    const completed = await indexer.scanManifest(manifest);
    assert.deepEqual(completed.map((result) => result.complete), [true, true]);
    assert.deepEqual(calls, [
      { address: TOKEN, topic0: TRANSFER_TOPIC, fromBlock: 100, toBlock: 104 },
      { addresses: [POOL], topic0s: [V3_MINT_TOPIC, V3_BURN_TOPIC], fromBlock: 200, toBlock: 204 },
      { address: TOKEN, topic0: TRANSFER_TOPIC, fromBlock: 105, toBlock: 109 },
      { addresses: [POOL], topic0s: [V3_MINT_TOPIC, V3_BURN_TOPIC], fromBlock: 205, toBlock: 205 },
    ]);
    const transferReplay = store.getReplay(store.listSubjects()[0]!.id);
    assert.equal(transferReplay.subject.status, "complete");
    assert.deepEqual(transferReplay.logs.map((log) => log.blockNumber), [100, 104, 105, 109]);
    assert.equal(store.countLogs(), 8, "duplicates returned by the RPC are stored once");
  } finally {
    store.close();
  }
});

test("never advances coverage when a chunk fails and reports incomplete coverage", async () => {
  let attempts = 0;
  const rpc: RiskLogRpc = {
    async getLogs() {
      attempts += 1;
      throw new Error("RPC unavailable");
    },
  };
  const subject = parseRiskManifest([{ kind: "v2_lp_transfer", address: POOL, fromBlock: 50, throughBlock: 60 }]).subjects[0]!;
  const store = new RiskLogStore(":memory:");
  try {
    const indexer = new RiskLogIndexer(store, rpc, {
      chunkSize: 5,
      retryAttempts: 2,
      retryBaseDelayMs: 0,
      sleep: async () => undefined,
    });
    await assert.rejects(indexer.scanSubject(subject), /RPC unavailable/u);
    assert.equal(attempts, 2);
    const coverage = store.listSubjects()[0]!;
    assert.equal(coverage.nextBlock, 50);
    assert.equal(coverage.status, "pending");
    assert.equal(store.getReplay(coverage.id).logs.length, 0);
  } finally {
    store.close();
  }
});

test("does not commit a V3 chunk unless both fallback topic requests succeed", async () => {
  const topics: Hex[] = [];
  const rpc: RiskLogRpc = {
    async getLogs(filter) {
      topics.push(filter.topic0);
      if (filter.topic0 === V3_BURN_TOPIC) throw new Error("burn query failed");
      return [rpcLog(filter.address, filter.fromBlock, 0, filter.topic0)];
    },
  };
  const subject = parseRiskManifest([{ kind: "v3_pool_liquidity", address: POOL, fromBlock: 10, throughBlock: 12 }]).subjects[0]!;
  const store = new RiskLogStore(":memory:");
  try {
    const indexer = new RiskLogIndexer(store, rpc, { retryAttempts: 1, retryBaseDelayMs: 0 });
    await assert.rejects(indexer.scanSubject(subject), /burn query failed/u);
    assert.deepEqual(topics, [V3_MINT_TOPIC, V3_BURN_TOPIC]);
    assert.equal(store.listSubjects()[0]?.nextBlock, 10);
    assert.equal(store.countLogs(), 0);
  } finally {
    store.close();
  }
});

test("paces successful chunks with the explicit request delay", async () => {
  const delays: number[] = [];
  const rpc: RiskLogRpc = { async getLogs() { return []; } };
  const subject = parseRiskManifest([{
    kind: "token_transfer",
    address: TOKEN,
    fromBlock: 1,
    throughBlock: 5,
  }]).subjects[0]!;
  const store = new RiskLogStore(":memory:");
  try {
    const indexer = new RiskLogIndexer(store, rpc, {
      chunkSize: 2,
      requestDelayMs: 7,
      sleep: async (milliseconds) => { delays.push(milliseconds); },
    });
    await indexer.scanSubject(subject);
    assert.deepEqual(delays, [7, 7, 7]);
  } finally {
    store.close();
  }
});
