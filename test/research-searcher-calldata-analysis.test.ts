import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { analyzeSearcherCalldata } from "../src/research/analyze-searcher-calldata.js";
import { fetchSearcherCalldataIndex, type SearcherCalldataManifest } from "../src/research/index-searcher-calldata.js";

const ACTOR = address(1);
const WRAPPED_NATIVE = address(2);
const WINNER_TOKEN = address(3);
const LOSER_TOKEN = address(4);
const POOL = address(5);
const ROUTER = "0xCaf681a66D020601342297493863E78C959E5cb2" as Address;
const ABI = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
  "function refundETH() payable",
]);

test("analyzes calldata fingerprints deterministically without mutating the source", async () => {
  const fixture = await calldataFixture();
  try {
    const before = readFileSync(fixture.databasePath);
    const first = analyzeSearcherCalldata({ databasePath: fixture.databasePath, outputPath: fixture.outputPath });
    const firstJson = readFileSync(fixture.outputPath, "utf8");
    const second = analyzeSearcherCalldata({ databasePath: fixture.databasePath, outputPath: fixture.outputPath });
    assert.deepEqual(first, second);
    assert.equal(readFileSync(fixture.outputPath, "utf8"), firstJson);
    assert.deepEqual(readFileSync(fixture.databasePath), before);

    assert.deepEqual(first.summary, {
      manifestTransactions: 4,
      openingSamples: 2,
      winnerSamples: 1,
      loserSamples: 1,
      openSamples: 0,
      failedAttemptSamples: 1,
      exactClosingPairs: 1,
      missingClosingPairs: 1,
      ambiguousClosingPairs: 0,
      inferredWrappedNativeTokenCandidates: [WRAPPED_NATIVE.toLowerCase()],
      groups: 3,
    });
    const winner = first.groups.find((row) => row.outcome === "winner")!;
    assert.equal(winner.chronologicalQuartile, 1);
    assert.deepEqual(winner.transactionFingerprint.inferredFundingModes, [{ value: "native_value", count: 1, shareBps: 10_000 }]);
    assert.equal(winner.transactionFingerprint.amountOutMinimumBehavior.zero, 1);
    assert.deepEqual(winner.closingMethods.swapModes, [{ value: "exact_out", count: 1, shareBps: 10_000 }]);
    assert.deepEqual(winner.closingMethods.multicallCompositions, [{
      value: "exact_output_single+refund_eth", count: 1, shareBps: 10_000,
    }]);

    const loser = first.groups.find((row) => row.outcome === "loser")!;
    assert.equal(loser.chronologicalQuartile, 4);
    assert.deepEqual(loser.transactionFingerprint.inferredFundingModes, [{
      value: "inferred_prewrapped_wrapped_native_allowance", count: 1, shareBps: 10_000,
    }]);
    assert.equal(loser.transactionFingerprint.amountOutMinimumBehavior.nonzero, 1);
    assert.deepEqual(loser.transactionFingerprint.deadlines.slackSecondsRaw, {
      minimum: "10", p25: "10", median: "10", p75: "10", maximum: "10",
    });
    assert.deepEqual(loser.transactionFingerprint.recipientRelationships, [{ value: "self", count: 1, shareBps: 10_000 }]);

    const failed = first.groups.find((row) => row.outcome === "failed")!;
    assert.equal(failed.chronologicalQuartile, null);
    assert.deepEqual(failed.failedAttempts, { sampledTransactions: 1, revertedReceipts: 1, successfulReceipts: 0 });
    assert.equal(failed.transactionFingerprint.revertedTransactions, 1);
    assert.match(first.caveats.join(" "), /not true slippage/i);
    assert.match(first.caveats.join(" "), /does not establish causal alpha or profitability/i);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("fails closed when the index schema differs", async () => {
  const fixture = await calldataFixture();
  try {
    const database = new DatabaseSync(fixture.databasePath);
    database.exec("ALTER TABLE decoded_calls ADD COLUMN unexpected TEXT");
    database.close();
    assert.throws(() => analyzeSearcherCalldata({ databasePath: fixture.databasePath }), /Schema mismatch: columns differ for decoded_calls/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("fails closed when persisted attribution differs from the embedded manifest", async () => {
  const fixture = await calldataFixture();
  try {
    const database = new DatabaseSync(fixture.databasePath);
    database.prepare("UPDATE manifest_transactions SET roles_json = ? WHERE transaction_hash = ?")
      .run(JSON.stringify(["failed_router"]), hash(1));
    database.close();
    assert.throws(() => analyzeSearcherCalldata({ databasePath: fixture.databasePath }), /Manifest mismatch/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

async function calldataFixture(): Promise<{ root: string; databasePath: string; outputPath: string }> {
  const root = mkdtempSync(join(tmpdir(), "searcher-calldata-analysis-"));
  const databasePath = join(root, "calldata.sqlite");
  const outputPath = join(root, "analysis.json");
  const winnerInput = encodeFunctionData({
    abi: ABI,
    functionName: "exactInputSingle",
    args: [{ tokenIn: WRAPPED_NATIVE, tokenOut: WINNER_TOKEN, fee: 10_000, recipient: ACTOR, amountIn: 100n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
  });
  const closingSwap = encodeFunctionData({
    abi: ABI,
    functionName: "exactOutputSingle",
    args: [{ tokenIn: WINNER_TOKEN, tokenOut: WRAPPED_NATIVE, fee: 10_000, recipient: ACTOR, amountOut: 50n, amountInMaximum: 200n, sqrtPriceLimitX96: 0n }],
  });
  const closingInput = encodeFunctionData({
    abi: ABI,
    functionName: "multicall",
    args: [1_120n, [closingSwap, encodeFunctionData({ abi: ABI, functionName: "refundETH" })]],
  });
  const loserSwap = encodeFunctionData({
    abi: ABI,
    functionName: "exactInputSingle",
    args: [{ tokenIn: WRAPPED_NATIVE, tokenOut: LOSER_TOKEN, fee: 3_000, recipient: ACTOR, amountIn: 90n, amountOutMinimum: 70n, sqrtPriceLimitX96: 0n }],
  });
  const loserInput = encodeFunctionData({ abi: ABI, functionName: "multicall", args: [2_010n, [loserSwap]] });
  const failedInput = encodeFunctionData({
    abi: ABI,
    functionName: "exactInputSingle",
    args: [{ tokenIn: WRAPPED_NATIVE, tokenOut: LOSER_TOKEN, fee: 10_000, recipient: ROUTER, amountIn: 10n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
  });
  const manifest = manifestFixture();
  const transactions = new Map([
    [hash(1), rpcTransaction(hash(1), 100, winnerInput, 100n)],
    [hash(2), rpcTransaction(hash(2), 110, closingInput, 0n)],
    [hash(3), rpcTransaction(hash(3), 200, loserInput, 0n)],
    [hash(4), rpcTransaction(hash(4), 210, failedInput, 0n)],
  ]);
  const receipts = new Map([...transactions.keys()].map((transactionHash) => [transactionHash, {
    transactionHash,
    blockNumber: transactions.get(transactionHash)!.blockNumber,
    transactionIndex: "0x1",
    status: transactionHash === hash(4) ? "0x0" : "0x1",
    gasUsed: "0xc350",
    effectiveGasPrice: "0x50",
  }]));
  const blocks = new Map([100, 110, 200, 210].map((block) => [`0x${block.toString(16)}`, {
    number: `0x${block.toString(16)}`,
    timestamp: `0x${(block * 10).toString(16)}`,
    baseFeePerGas: "0x40",
  }]));
  await fetchSearcherCalldataIndex({
    manifest,
    outputPath: databasePath,
    batchDelayMs: 0,
    rpc: {
      async batchRequest<T>(method: string, params: readonly unknown[][]): Promise<T[]> {
        if (method === "eth_getTransactionByHash") return params.map((row) => transactions.get(String(row[0]) as Hex) as T);
        if (method === "eth_getTransactionReceipt") return params.map((row) => receipts.get(String(row[0]) as Hex) as T);
        return params.map((row) => blocks.get(String(row[0])) as T);
      },
    },
  });
  return { root, databasePath, outputPath };
}

function manifestFixture(): SearcherCalldataManifest {
  return {
    schemaVersion: 1,
    seed: "searcher-calldata-v1",
    routerAddress: ROUTER,
    methodology: { openingSelection: "fixture", exitPairing: "fixture", failedSelection: "fixture", safety: "read-only fixture" },
    sources: { edgeAnalysisPath: "/fixture/edge.json", edgeAnalysisSha256: "fixture-sha", activityDatabasePath: "/fixture/activity.sqlite", transactionCacheDirectory: "/fixture/cache" },
    requestedOpeningCount: 2,
    requestedFailedRouterCount: 1,
    openings: [
      {
        episodeId: "winner", address: ACTOR, tokenAddress: WINNER_TOKEN, poolAddress: POOL, transactionHash: hash(1),
        openedBlock: 100, closedBlock: 110, profitable: true, chronologicalQuartile: 1, entryStateTimingBin: "first_swap",
        stratum: "winner", closingSellPairing: { status: "exact", candidateCount: 1, transactionHash: hash(2) },
      },
      {
        episodeId: "loser", address: ACTOR, tokenAddress: LOSER_TOKEN, poolAddress: POOL, transactionHash: hash(3),
        openedBlock: 200, closedBlock: 205, profitable: false, chronologicalQuartile: 4, entryStateTimingBin: "flow_11_35",
        stratum: "loser", closingSellPairing: { status: "missing", candidateCount: 0 },
      },
    ],
    failedRouterTransactions: [{ address: ACTOR, transactionHash: hash(4), blockNumber: 210 }],
    transactions: [
      { transactionHash: hash(1), address: ACTOR, blockNumber: 100, roles: ["opening"], episodeIds: ["winner"] },
      { transactionHash: hash(2), address: ACTOR, blockNumber: 110, roles: ["closing_sell"], episodeIds: ["winner"] },
      { transactionHash: hash(3), address: ACTOR, blockNumber: 200, roles: ["opening"], episodeIds: ["loser"] },
      { transactionHash: hash(4), address: ACTOR, blockNumber: 210, roles: ["failed_router"], episodeIds: [] },
    ],
  };
}

function rpcTransaction(transactionHash: Hex, block: number, input: Hex, value: bigint): Record<string, unknown> {
  return {
    hash: transactionHash,
    blockNumber: `0x${block.toString(16)}`,
    transactionIndex: "0x1",
    from: ACTOR,
    to: ROUTER,
    input,
    value: `0x${value.toString(16)}`,
    nonce: `0x${block.toString(16)}`,
    type: "0x2",
    gas: "0x186a0",
    maxFeePerGas: "0x64",
    maxPriorityFeePerGas: "0x2",
  };
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}` as Address;
}

function hash(value: number): Hex {
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}
