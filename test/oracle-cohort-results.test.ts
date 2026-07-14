import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { buildCohortUsdReport } from "../src/oracle/build-cohort-results.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import type {
  OracleCase,
  OracleCaseResult,
  OracleExitCase,
  OracleExitManifest,
  OracleExitReport,
  OracleExitResult,
  OracleManifest,
  OracleReport,
} from "../src/oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY, type ChainlinkRound } from "../src/pricing/chainlink.js";
import { ChainlinkPriceStore } from "../src/pricing/store.js";

const address = (suffix: string): Address => `0x${suffix.padStart(40, "0")}` as Address;
const entry: OracleCase = {
  caseId: "entry-a",
  ammVersion: "v2",
  blockNumber: 100,
  poolAddress: address("1"),
  tokenAddress: address("2"),
  quoteAddress: QUOTE_TOKENS.weth,
  amountInRaw: "10000000000000000",
  selection: {
    entryAt: 1_000_000,
    cohortRole: "profitability",
    cohortSplit: "train",
    notionalUsdE8: "2500000000",
    chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
    chainlinkAnswerE8: "200000000000",
  },
};
const entryResult: OracleCaseResult = {
  input: entry,
  status: "complete",
  actorAddress: address("a11c"),
  amountInRaw: entry.amountInRaw,
  quoteSpentRaw: entry.amountInRaw,
  entryFillBps: 10_000,
  expectedBuyAmountRaw: "100",
  tokenReceivedRaw: "100",
  buyOutputVsExpectedBps: 10_000,
  expectedSellAmountRaw: "19000000000000000",
  sellProceedsRaw: "19000000000000000",
  sellOutputVsExpectedBps: 10_000,
  quoteRecoveredRaw: "19000000000000000",
  roundTripReturnBps: 19_000,
  roundTripLossBps: -9_000,
  transactions: [],
  error: null,
};

function exitCase(horizonKey: string, exitBlockNumber: number, exitAt: number): OracleExitCase {
  return {
    caseId: `${entry.caseId}-exit-${horizonKey}`,
    ammVersion: "v2",
    entryBlockNumber: entry.blockNumber,
    exitBlockNumber,
    poolAddress: entry.poolAddress,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    tokenAmountRaw: "100",
    horizonKey,
    exitAt,
  };
}

function exitResult(input: OracleExitCase, status: OracleExitResult["status"], recovered: string | null): OracleExitResult {
  return {
    input,
    status,
    actorAddress: address("a11c"),
    forkBlockNumber: input.exitBlockNumber,
    deployment: null,
    balanceSeed: null,
    tokenAmountAttemptedRaw: "100",
    tokenBalanceBeforeSellRaw: "100",
    tokenAmountSoldRaw: status === "complete" ? "100" : null,
    tokenAmountRemainingRaw: status === "complete" ? "0" : "100",
    expectedWethRaw: recovered,
    wethRecoveredRaw: recovered,
    sellOutputVsExpectedBps: status === "complete" ? 10_000 : null,
    quoteError: null,
    transactions: [],
    transferabilityCaveat: "test",
    error: status === "complete" ? null : "failed",
  };
}

test("values exact exits without clipping and preserves conservative missing and failed exits", () => {
  const store = new ChainlinkPriceStore(":memory:");
  const m5 = exitCase("m5", 110, 1_300_000);
  const h1 = exitCase("h1", 120, 4_600_000);
  const round: ChainlinkRound = {
    roundId: 1n,
    answerE8: 2_000n * 100_000_000n,
    updatedAt: 1_250,
    blockNumber: 109,
    transactionHash: `0x${"1".padStart(64, "0")}` as Hex,
    logIndex: 0,
  };
  store.commitRange({ feedAddress: CHAINLINK_ETH_USD_PROXY, fromBlock: 100, toBlock: 130, rounds: [round] });
  try {
    const entryManifest: OracleManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [entry] };
    const entryReport: OracleReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(entryManifest.cases),
      methodology: "test",
      results: [entryResult],
      summary: {} as OracleReport["summary"],
    };
    const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [m5, h1] };
    const exits = [exitResult(m5, "complete", "100000000000000000"), exitResult(h1, "sell_reverted", null)];
    const exitReport: OracleExitReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(exitManifest.cases),
      methodology: "test",
      results: exits,
      summary: {} as OracleExitReport["summary"],
    };
    const report = buildCohortUsdReport({
      entryManifest,
      entryReport,
      exitManifest,
      exitReport,
      priceStore: store,
      maximumPriceAgeSeconds: 3_600,
    });
    assert.deepEqual(report.outcomes.map((value) => [value.horizonKey, value.status, value.returnBps]), [
      ["m5", "complete", 72_000],
      ["h1", "market_exit_failure_total_loss", -8_000],
      ["h6", "missing_exit_block_total_loss", -8_000],
    ]);
    assert.equal(report.outcomes[0]?.exitProceedsUsdE8, "20000000000");
    assert.equal(report.summaries.all!.maximumReturnBps, 72_000, "extreme return must not be winsorized");
  } finally {
    store.close();
  }
});

test("keeps stale pricing and absent replay results unresolved", () => {
  const store = new ChainlinkPriceStore(":memory:");
  const m5 = exitCase("m5", 110, 10_000_000);
  const h1 = exitCase("h1", 120, 10_100_000);
  store.commitRange({
    feedAddress: CHAINLINK_ETH_USD_PROXY,
    fromBlock: 100,
    toBlock: 130,
    rounds: [{
      roundId: 1n,
      answerE8: 2_000n * 100_000_000n,
      updatedAt: 1,
      blockNumber: 100,
      transactionHash: `0x${"1".padStart(64, "0")}` as Hex,
      logIndex: 0,
    }],
  });
  try {
    const entryManifest: OracleManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [entry] };
    const entryReport: OracleReport = {
      schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(entryManifest.cases), methodology: "test", results: [entryResult],
      summary: {} as OracleReport["summary"],
    };
    const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [m5, h1] };
    const exitReport: OracleExitReport = {
      schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(exitManifest.cases), methodology: "test",
      results: [exitResult(m5, "complete", "10000000000000000")], summary: {} as OracleExitReport["summary"],
    };
    const report = buildCohortUsdReport({ entryManifest, entryReport, exitManifest, exitReport, priceStore: store, maximumPriceAgeSeconds: 60 });
    assert.equal(report.outcomes[0]?.status, "pricing_stale");
    assert.equal(report.outcomes[0]?.returnBps, null);
    assert.equal(report.outcomes[1]?.status, "not_run");
    assert.equal(report.summaries.all!.unknownOutcomeCount, 2);
  } finally {
    store.close();
  }
});

test("accounts for block horizons at their exact target block and timestamp", () => {
  const store = new ChainlinkPriceStore(":memory:");
  const b50 = exitCase("b50", 150, 1_050_000);
  store.commitRange({
    feedAddress: CHAINLINK_ETH_USD_PROXY,
    fromBlock: 100,
    toBlock: 150,
    rounds: [{
      roundId: 1n,
      answerE8: 2_000n * 100_000_000n,
      updatedAt: 1_000,
      blockNumber: 100,
      transactionHash: `0x${"1".padStart(64, "0")}` as Hex,
      logIndex: 0,
    }],
  });
  try {
    const entryManifest: OracleManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [entry] };
    const entryReport: OracleReport = {
      schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(entryManifest.cases), methodology: "test", results: [entryResult],
      summary: {} as OracleReport["summary"],
    };
    const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [b50] };
    const exitReport: OracleExitReport = {
      schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(exitManifest.cases), methodology: "test",
      results: [exitResult(b50, "complete", "10000000000000000")], summary: {} as OracleExitReport["summary"],
    };
    const report = buildCohortUsdReport({
      entryManifest,
      entryReport,
      exitManifest,
      exitReport,
      priceStore: store,
      maximumPriceAgeSeconds: 3_600,
      horizons: [{ key: "b50", delayBlocks: 50 }],
    });
    assert.equal(report.outcomes[0]?.targetExitAt, 1_050_000);
    assert.equal(report.outcomes[0]?.exitBlockNumber, 150);
    assert.equal(report.summaries["train:b50"]?.resolvedOutcomeCount, 1);
    const wrongBlock: OracleExitCase = { ...b50, exitBlockNumber: 151 };
    assert.throws(() => buildCohortUsdReport({
      entryManifest,
      entryReport,
      exitManifest: { ...exitManifest, cases: [wrongBlock] },
      exitReport: { ...exitReport, sourceManifestSha256: manifestCasesSha256([wrongBlock]) },
      priceStore: store,
      maximumPriceAgeSeconds: 3_600,
      horizons: [{ key: "b50", delayBlocks: 50 }],
    }), /does not match 150/);
  } finally {
    store.close();
  }
});

test("keeps failed entries in the denominator with explicit accounting", () => {
  const store = new ChainlinkPriceStore(":memory:");
  try {
    const failedEntry = { ...entry, caseId: "entry-failed" };
    const infrastructure = {
      ...entryResult,
      input: failedEntry,
      status: "setup_failed" as const,
      quoteSpentRaw: null,
      tokenReceivedRaw: null,
    };
    const rejectedEntry = { ...entry, caseId: "entry-rejected" };
    const rejected = {
      ...entryResult,
      input: rejectedEntry,
      status: "zero_buy_output" as const,
      quoteSpentRaw: null,
      tokenReceivedRaw: null,
    };
    const cases = [failedEntry, rejectedEntry];
    const entryManifest: OracleManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases };
    const entryReport: OracleReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(cases),
      methodology: "test",
      results: [infrastructure, rejected],
      summary: {} as OracleReport["summary"],
    };
    const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [] };
    const exitReport: OracleExitReport = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256([]),
      methodology: "test",
      results: [],
      summary: {} as OracleExitReport["summary"],
    };
    const report = buildCohortUsdReport({ entryManifest, entryReport, exitManifest, exitReport, priceStore: store, maximumPriceAgeSeconds: 60 });
    assert.equal(report.outcomes.length, 6);
    assert.equal(report.summaries.all!.entryCount, 2);
    assert.equal(report.summaries.all!.statusCounts.entry_infrastructure_failure, 3);
    assert.equal(report.summaries.all!.statusCounts.entry_rejected_no_trade, 3);
    assert.equal(report.summaries.all!.resolvedOutcomeCount, 3);
    assert.equal(report.outcomes.find((value) => value.entryCaseId === "entry-rejected")?.returnBps, 0);
  } finally {
    store.close();
  }
});
