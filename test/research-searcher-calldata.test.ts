import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import type { SearcherEdgeEpisode, SearcherEdgeReport } from "../src/research/analyze-searcher-edge.js";
import {
  buildSearcherCalldataManifest,
  decodeRouterCall,
  fetchSearcherCalldataIndex,
  pairClosingSell,
  stratifyOpenings,
  type CalldataOpeningSample,
  type SearcherCalldataManifest,
} from "../src/research/index-searcher-calldata.js";

const ACTOR = "0x0000000000000000000000000000000000000001" as Address;
const TOKEN = "0x0000000000000000000000000000000000000002" as Address;
const POOL = "0x0000000000000000000000000000000000000003" as Address;
const ROUTER = "0xCaf681a66D020601342297493863E78C959E5cb2" as Address;

function hash(value: number): Hex {
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}

function episode(index: number): SearcherEdgeEpisode {
  return {
    episodeId: `episode-${index}`,
    address: ACTOR,
    addressProfitableOverall: true,
    tokenAddress: TOKEN,
    poolAddress: POOL,
    ammVersion: "v3",
    transactionHash: hash(index + 1),
    eventSender: ACTOR,
    openedBlock: 100 + index,
    closedBlock: 200 + index,
    holdingBlocks: 100,
    transactionIndex: index % 5,
    logIndex: 1,
    blocksSincePoolCreation: index,
    blocksSinceFirstSwap: index % 12,
    priorSwaps: index % 50,
    priorBuys: index % 30,
    priorSells: index % 20,
    priorUniqueRecipients: index % 25,
    sameBlockPriorSwaps: 0,
    candidateSearchersEnteredBefore: 0,
    entryQuoteSpentRaw: "100",
    entryQuoteSpentMicroWeth: 0,
    entryShareOfEpisodeBps: 10_000,
    allocatedGasBpsOfEpisode: 100,
    episodeQuoteSpentRaw: "100",
    allocatedGasRaw: "1",
    netPnlRaw: index % 2 === 0 ? "10" : "-10",
    netReturnBps: index % 2 === 0 ? 990 : -990,
    profitable: index % 2 === 0,
  };
}

test("stratification is deterministic and covers labels, chronology, and entry state", () => {
  const rows = Array.from({ length: 80 }, (_, index) => episode(index));
  const first = stratifyOpenings(rows, 40);
  const second = stratifyOpenings([...rows].reverse(), 40);
  assert.deepEqual(first, second);
  assert.equal(new Set(first.map((row) => row.transactionHash)).size, 40);
  assert.deepEqual([...new Set(first.map((row) => row.profitable))].sort(), [false, true]);
  assert.deepEqual([...new Set(first.map((row) => row.chronologicalQuartile))].sort(), [1, 2, 3, 4]);
  assert.ok(new Set(first.map((row) => row.entryStateTimingBin)).size >= 4);
});

test("pairs an exact closing sell and rejects ambiguous closing transactions", () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE swaps(transaction_hash TEXT, block_number INTEGER, token_address TEXT, side TEXT)");
  const opening: Omit<CalldataOpeningSample, "closingSellPairing"> = {
    episodeId: "one",
    address: ACTOR,
    tokenAddress: TOKEN,
    poolAddress: POOL,
    transactionHash: hash(1),
    openedBlock: 100,
    closedBlock: 200,
    profitable: true,
    chronologicalQuartile: 1,
    entryStateTimingBin: "first_swap",
    stratum: "test",
  };
  const transactions = [
    { hash: hash(10), blockNumber: 200, from: ACTOR, to: ROUTER, successful: true },
    { hash: hash(11), blockNumber: 200, from: ACTOR, to: ROUTER, successful: true },
  ];
  database.prepare("INSERT INTO swaps VALUES (?, 200, ?, 'sell')").run(hash(10), TOKEN.toLowerCase());
  assert.deepEqual(pairClosingSell({ database, opening, transactions }), {
    status: "exact", candidateCount: 1, transactionHash: hash(10),
  });
  database.prepare("INSERT INTO swaps VALUES (?, 200, ?, 'sell')").run(hash(11), TOKEN.toLowerCase());
  assert.deepEqual(pairClosingSell({ database, opening, transactions }), { status: "ambiguous", candidateCount: 2 });
  database.close();
});

test("builds the same frozen manifest from complete caches", () => {
  const directory = mkdtempSync(join(tmpdir(), "calldata-manifest-"));
  const databasePath = join(directory, "activity.sqlite");
  const edgePath = join(directory, "edge.json");
  const cacheDirectory = join(directory, "cache");
  mkdirSync(cacheDirectory);
  const database = new DatabaseSync(databasePath);
  database.exec("CREATE TABLE swaps(transaction_hash TEXT, block_number INTEGER, token_address TEXT, side TEXT)");
  database.close();
  const episodes = Array.from({ length: 12 }, (_, index) => episode(index));
  const edge = { schemaVersion: 2, episodes } as unknown as SearcherEdgeReport;
  writeFileSync(edgePath, JSON.stringify(edge));
  writeFileSync(join(cacheDirectory, `${ACTOR.toLowerCase()}.json`), JSON.stringify({
    schemaVersion: 1,
    address: ACTOR,
    completed: true,
    transactions: [
      ...episodes.map((row) => ({ hash: row.transactionHash, blockNumber: row.openedBlock, from: ACTOR, to: ROUTER, successful: true })),
      { hash: hash(500), blockNumber: 500, from: ACTOR, to: ROUTER, successful: false },
    ],
  }));
  try {
    const input = {
      edgeAnalysis: edge,
      edgeAnalysisPath: edgePath,
      databasePath,
      transactionCacheDirectory: cacheDirectory,
      openingTarget: 10,
      failedRouterTarget: 1,
    };
    assert.deepEqual(buildSearcherCalldataManifest(input), buildSearcherCalldataManifest(input));
    const manifest = buildSearcherCalldataManifest(input);
    assert.equal(manifest.openings.length, 10);
    assert.equal(manifest.failedRouterTransactions.length, 1);
    assert.ok(manifest.transactions.some((row) => row.roles.includes("failed_router")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recursively decodes verified multicalls and preserves unknown selectors", () => {
  const abi = parseAbi([
    "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
    "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
  ]);
  const child = encodeFunctionData({
    abi,
    functionName: "exactInputSingle",
    args: [{ tokenIn: ACTOR, tokenOut: TOKEN, fee: 10_000, recipient: ACTOR, amountIn: 123n, amountOutMinimum: 100n, sqrtPriceLimitX96: 0n }],
  });
  const unknown = "0xdeadbeef1234" as Hex;
  const input = encodeFunctionData({ abi, functionName: "multicall", args: [1_234n, [child, unknown]] });
  assert.ok(child.startsWith("0x04e45aaf"));
  assert.ok(input.startsWith("0x5ae401dc"));
  const decoded = decodeRouterCall(input);
  assert.equal(decoded.classification, "multicall");
  assert.equal(decoded.deadlineRaw, "1234");
  assert.equal(decoded.children[0]!.classification, "exact_input_single");
  assert.equal(decoded.children[0]!.amountInRaw, "123");
  assert.equal(decoded.children[0]!.feeTier, 10_000);
  assert.equal(decoded.children[1]!.classification, "unknown");
  assert.equal(decoded.children[1]!.rawInput, unknown);
  assert.equal(decoded.children[1]!.provenance, "unknown");
  const inferred = decodeRouterCall("0x686399cb" as Hex);
  assert.equal(inferred.classification, "inferred_token_launch");
  assert.equal(inferred.provenance, "inferred_unverified");
});

test("decodes the verified no-deadline multicall overload", () => {
  const abi = parseAbi(["function multicall(bytes[] data) payable returns (bytes[] results)"]);
  const child = encodeFunctionData({
    abi: parseAbi(["function refundETH() payable"]),
    functionName: "refundETH",
  });
  const input = encodeFunctionData({ abi, functionName: "multicall", args: [[child]] });
  const decoded = decodeRouterCall(input);
  assert.equal(decoded.selector, "0xac9650d8");
  assert.equal(decoded.classification, "multicall");
  assert.equal(decoded.deadlineRaw, null);
  assert.equal(decoded.children[0]!.classification, "refund_eth");
});

test("decodes verified WETH unwrapping inside a multicall", () => {
  const child = encodeFunctionData({
    abi: parseAbi(["function unwrapWETH9(uint256 amountMinimum,address recipient) payable"]),
    functionName: "unwrapWETH9",
    args: [123n, ACTOR],
  });
  const input = encodeFunctionData({
    abi: parseAbi(["function multicall(bytes[] data) payable returns (bytes[] results)"]),
    functionName: "multicall",
    args: [[child]],
  });
  const decoded = decodeRouterCall(input);
  assert.equal(decoded.children[0]!.classification, "unwrap_weth9");
  assert.equal(decoded.children[0]!.amountOutMinimumRaw, "123");
  assert.equal(decoded.children[0]!.recipient, ACTOR);
});

test("persists raw RPC objects and normalized calldata using only read methods", async () => {
  const directory = mkdtempSync(join(tmpdir(), "calldata-index-"));
  const outputPath = join(directory, "index.sqlite");
  const directAbi = parseAbi([
    "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  ]);
  const calldata = encodeFunctionData({
    abi: directAbi,
    functionName: "exactInputSingle",
    args: [{ tokenIn: ACTOR, tokenOut: TOKEN, fee: 10_000, recipient: ACTOR, amountIn: 123n, amountOutMinimum: 100n, sqrtPriceLimitX96: 0n }],
  });
  const transactionHash = hash(900);
  const manifest = {
    schemaVersion: 1,
    seed: "searcher-calldata-v1",
    routerAddress: ROUTER,
    methodology: { openingSelection: "test", exitPairing: "test", failedSelection: "test", safety: "test" },
    sources: { edgeAnalysisPath: "test", edgeAnalysisSha256: "test", activityDatabasePath: "test", transactionCacheDirectory: "test" },
    requestedOpeningCount: 1,
    requestedFailedRouterCount: 0,
    openings: [],
    failedRouterTransactions: [],
    transactions: [{ transactionHash, address: ACTOR, blockNumber: 100, roles: ["opening"], episodeIds: ["one"] }],
  } as SearcherCalldataManifest;
  const methods: string[] = [];
  const rpc = {
    async batchRequest<T>(method: string, params: readonly unknown[][]): Promise<T[]> {
      methods.push(method);
      const value = method === "eth_getTransactionByHash" ? {
        hash: transactionHash,
        blockNumber: "0x64",
        transactionIndex: "0x2",
        from: ACTOR,
        to: ROUTER,
        input: calldata,
        value: "0x0",
        nonce: "0x1",
        type: "0x2",
        gas: "0x186a0",
        maxFeePerGas: "0x64",
        maxPriorityFeePerGas: "0x2",
      } : method === "eth_getTransactionReceipt" ? {
        transactionHash,
        blockNumber: "0x64",
        transactionIndex: "0x2",
        status: "0x1",
        gasUsed: "0xc350",
        effectiveGasPrice: "0x50",
      } : {
        number: "0x64",
        timestamp: "0x3e8",
        baseFeePerGas: "0x40",
      };
      return params.map(() => value as T);
    },
  };
  try {
    const summary = await fetchSearcherCalldataIndex({ manifest, outputPath, rpc, batchDelayMs: 0 });
    assert.deepEqual(methods, ["eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getBlockByNumber"]);
    assert.deepEqual(summary, { transactions: 1, receipts: 1, blocks: 1, decodedCalls: 1 });
    const database = new DatabaseSync(outputPath, { readOnly: true });
    const normalized = database.prepare("SELECT funding_mode, swap_mode, receipt_status FROM normalized_transactions").get() as {
      funding_mode: string;
      swap_mode: string;
      receipt_status: number;
    };
    assert.deepEqual({ ...normalized }, { funding_mode: "token_allowance", swap_mode: "exact_in", receipt_status: 1 });
    assert.equal((database.prepare("SELECT fee_tier FROM decoded_calls").get() as { fee_tier: number }).fee_tier, 10_000);
    assert.equal((database.prepare("SELECT COUNT(*) AS count FROM rpc_objects").get() as { count: number }).count, 3);
    database.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
