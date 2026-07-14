import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hex } from "viem";
import type { GasAdjustedReport } from "../src/oracle/apply-gas-costs.js";
import type { SearcherActivityAnalysis } from "../src/research/analyze-searcher-activity.js";
import { evaluateChronologicalSearchers } from "../src/research/evaluate-chronological-searchers.js";
import type { SearcherTransferReconciliationReport } from "../src/research/reconcile-searcher-transfers.js";

const ACTOR = address(1);
const POOL_ONE = address(2);
const POOL_TWO = address(3);
const TOKEN_ONE = address(4);
const TOKEN_TWO = address(5);
const HISTORY_TOKEN = address(6);

test("uses only predecision closed episodes and matches controls without outcomes", () => {
  const directory = mkdtempSync(join(tmpdir(), "chronological-searchers-"));
  const databasePath = join(directory, "activity.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE pools(pool_address TEXT PRIMARY KEY, token_address TEXT NOT NULL);
    CREATE TABLE swaps(event_recipient TEXT NOT NULL, pool_address TEXT NOT NULL, side TEXT NOT NULL, block_number INTEGER NOT NULL);
  `);
  database.prepare("INSERT INTO pools VALUES (?, ?)").run(POOL_ONE.toLowerCase(), TOKEN_ONE.toLowerCase());
  database.prepare("INSERT INTO pools VALUES (?, ?)").run(POOL_TWO.toLowerCase(), TOKEN_TWO.toLowerCase());
  database.prepare("INSERT INTO swaps VALUES (?, ?, 'buy', 90)").run(ACTOR.toLowerCase(), POOL_ONE.toLowerCase());
  database.close();
  try {
    const report = evaluateChronologicalSearchers({
      databasePath,
      activity: activity(),
      activityPath: "activity.json",
      transfers: transferReport(),
      transferPath: "transfers.json",
      outcomes: outcomes(),
      outcomePath: "outcomes.json",
      bootstrapSamples: 100,
    });
    const treated = report.cases.find((row) => row.caseId === "treated")!;
    assert.equal(treated.reputations[0]!.priorClosedEpisodes, 100);
    assert.equal(treated.reputations[0]!.priorNetPnlRaw, "1000");
    assert.equal(treated.matches.positive_100, true);
    assert.equal(report.summaries["positive_100:all:h1"]!.selectedCases, 1);
    const matched = report.matchedControls.find((row) => row.treatmentRule === "positive_100" && row.horizonKey === "h1")!;
    assert.equal(matched.matchedPairs, 1);
    assert.equal(matched.meanReturnDifferenceBps, 300);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function activity(): SearcherActivityAnalysis {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    methodology: { identity: "test", earlyWindow: "test", chronology: "test", caveat: "test" },
    databasePath: "db",
    cohortPath: "cohort",
    primaryEarlyWindowBlocks: 3_000,
    recurrence: [],
    cohort: [feature("treated", "train", POOL_ONE, 100), feature("control", "train", POOL_TWO, 100)],
  };
}

function feature(caseId: string, split: "train", poolAddress: Address, decisionBlock: number) {
  return {
    caseId,
    split,
    ammVersion: "v3" as const,
    poolAddress,
    decisionBlock,
    uniqueBuyerRecipientsBeforeDecision: 2,
    recurringRecipientCount3: 1,
    recurringRecipientCount10: 1,
    maximumPriorEarlyPools: 10,
    topRecipients: [],
  };
}

function transferReport(): SearcherTransferReconciliationReport {
  const episode = {
    openedBlock: 10,
    openedTransactionIndex: 1,
    openedTransactionHash: `0x${"1".padStart(64, "0")}` as Hex,
    closedBlock: 50,
    quoteSpentRaw: "100",
    selfFinancedQuoteReceivedRaw: "111",
    allocatedSwapGasWeiRaw: "1",
    netPnlRaw: "10",
  };
  const future = { ...episode, openedBlock: 110, closedBlock: 120, netPnlRaw: "9999" };
  const currentPoolLeak = { ...episode, closedBlock: 40, netPnlRaw: "9999" };
  const token = (tokenAddress: Address, closedEpisodes: readonly typeof episode[]) => ({
    tokenAddress,
    transferCount: 1,
    firstBuyBlock: 10,
    lastBuyBlock: 10,
    firstSellBlock: 50,
    lastSellBlock: 50,
    selfFinancedPositionClosed: true,
    swapBuyReceiptRaw: "1",
    swapSellSentRaw: "1",
    externalInboundRaw: "0",
    nonSwapOutboundRaw: "0",
    endingSelfFinancedInventoryRaw: "0",
    endingExternalInventoryRaw: "0",
    unmatchedOutboundRaw: "0",
    quoteSpentRaw: "100",
    quoteReceivedRaw: "111",
    selfFinancedQuoteReceivedRaw: "111",
    excludedExternalQuoteReceivedRaw: "0",
    unresolvedQuoteReceivedRaw: "0",
    poolTokenBoughtRaw: "1",
    poolTokenSoldRaw: "1",
    buyReceiptBps: 10_000,
    sellDeliveryBps: 10_000,
    allocatedSwapGasWeiRaw: "1",
    conservativeCashPnlRaw: "11",
    conservativeNetPnlRaw: "10",
    closedEpisodes,
  });
  return {
    schemaVersion: 2,
    generatedAt: 1,
    methodology: { transferSource: "test", chronology: "test", attribution: "test", valuation: "test", limitations: "test" },
    sourcePnlPath: "pnl",
    sourceDatabasePath: "db",
    transferCachePath: "cache",
    selectedEntities: 1,
    profiles: [{
      address: ACTOR,
      sourceConservativePnlRaw: "0",
      fetchedTransferCount: 1,
      relevantTransferCount: 1,
      swapTokenCount: 2,
      tokensWithNoTransferEvidence: 0,
      tokensWithUnmatchedOutbound: 0,
      quoteSpentRaw: "0",
      quoteReceivedRaw: "0",
      selfFinancedQuoteReceivedRaw: "0",
      excludedExternalQuoteReceivedRaw: "0",
      unresolvedQuoteReceivedRaw: "0",
      swapTransactionGasWei: "0",
      reconciledSelfFinancedPnlRaw: "0",
      reconciledCapitalRaw: "0",
      reconciledReturnBps: 0,
      tokens: [
        token(HISTORY_TOKEN, [...Array.from({ length: 100 }, () => episode), future]),
        token(TOKEN_ONE, [currentPoolLeak]),
      ],
    }],
  };
}

function outcomes(): GasAdjustedReport {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    effectiveGasPriceMultiplierBps: 20_000,
    methodology: "test",
    summaries: {},
    outcomes: [outcome("treated", 200), outcome("control", -100)],
  };
}

function outcome(caseId: string, netReturnBps: number) {
  return {
    entryCaseId: caseId,
    exitCaseId: `${caseId}-h1`,
    split: "train" as const,
    horizonKey: "h1",
    targetExitAt: 1,
    observedExitAt: 1,
    exitBlockNumber: 1,
    requestedUsdE8: "2500",
    entryCostUsdE8: "2500",
    unspentUsdE8: "0",
    status: "complete" as const,
    entryExecutionStatus: "complete",
    exitExecutionStatus: "complete",
    exitProceedsUsdE8: "2500",
    portfolioValueUsdE8: "2500",
    pnlUsdE8: String(netReturnBps),
    returnBps: netReturnBps,
    wethRecoveredRaw: "1",
    unsoldTokenRaw: "0",
    chainlinkRoundId: "1",
    chainlinkAnswerE8: "1",
    chainlinkUpdatedAt: 1,
    chainlinkAgeSeconds: 0,
    entryGasUsed: "1",
    exitGasUsed: "1",
    entryEffectiveGasPriceWei: "1",
    exitEffectiveGasPriceWei: "1",
    entryGasCostUsdE8: "0",
    exitGasCostUsdE8: "0",
    totalGasCostUsdE8: "0",
    netPnlUsdE8: String(netReturnBps),
    netReturnBps,
  };
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
