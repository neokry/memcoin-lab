import assert from "node:assert/strict";
import test from "node:test";
import type { SearcherEdgeEpisode, SearcherEdgeReport } from "../src/research/analyze-searcher-edge.js";
import { evaluateSearcherEdgeChronology } from "../src/research/evaluate-searcher-edge-chronology.js";

function episode(index: number, token: number, priorSwaps: number, pnl: number): SearcherEdgeEpisode {
  return {
    episodeId: `${index}`,
    address: "0x0000000000000000000000000000000000000001",
    addressProfitableOverall: true,
    tokenAddress: `0x${token.toString(16).padStart(40, "0")}`,
    poolAddress: `0x${token.toString(16).padStart(40, "0")}`,
    ammVersion: "v3",
    transactionHash: `0x${index.toString(16).padStart(64, "0")}`,
    eventSender: "0x0000000000000000000000000000000000000004",
    openedBlock: index * 10,
    closedBlock: index * 10 + 5,
    holdingBlocks: 5,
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
    entryQuoteSpentMicroWeth: 1,
    entryShareOfEpisodeBps: 10_000,
    allocatedGasBpsOfEpisode: 0,
    episodeQuoteSpentRaw: "100",
    allocatedGasRaw: "0",
    netPnlRaw: `${pnl}`,
    netReturnBps: pnl * 100,
    profitable: pnl > 0,
  };
}

function report(episodes: readonly SearcherEdgeEpisode[]): SearcherEdgeReport {
  const summary = {
    episodes: 0,
    winners: 0,
    winnerRateBps: 0,
    totalCapitalRaw: "0",
    totalNetPnlRaw: "0",
    capitalReturnBps: 0,
    medianNetReturnBps: 0,
    medianHoldingBlocks: 0,
    bestEpisodePnlRaw: "0",
    leaveBestOutNetPnlRaw: "0",
  };
  return {
    schemaVersion: 2,
    generatedAt: 0,
    methodology: { labels: "", entryJoin: "", causalFeatures: "", interpretation: "", limitations: "" },
    sourceReconciliationPath: "",
    sourceDatabasePath: "",
    sourceTransactionCacheDirectory: "",
    candidateAddresses: [episodes[0]!.address],
    excludedZeroSpendEpisodes: 0,
    unmatchedEpisodes: 0,
    ambiguousEntryEpisodes: 0,
    overall: summary,
    byAddress: [{ address: episodes[0]!.address, summary, featureComparisons: [] }],
    featureComparisons: [],
    holdingPeriodBins: [],
    episodes,
  };
}

test("learns on development and evaluates the same causal rule on embargoed unseen tokens", () => {
  const episodes = Array.from({ length: 800 }, (_, offset) => {
    const index = offset + 1;
    const highFlow = index % 2 === 0;
    return episode(index, index, highFlow ? 20 : 0, highFlow ? 10 : -5);
  });
  const result = evaluateSearcherEdgeChronology({
    source: report(episodes),
    sourcePath: "source.json",
    embargoBlocks: 0,
    bootstrapIterations: 100,
  });
  const address = result.addresses[0]!;
  assert.ok(address.selectedRule);
  assert.equal(address.selectedRule.feature === "priorSwaps" || address.selectedRule.feature === "priorBuys" || address.selectedRule.feature === "priorUniqueRecipients", true);
  assert.equal(address.selectedRule.direction, "gte");
  assert.ok(address.validation!.summary.capitalReturnBps > 0);
  assert.ok(address.test!.summary.capitalReturnBps > 0);
  assert.ok(address.test!.deltaCapitalReturnBps > 0);
});

test("excludes tokens already observed in an earlier chronological split", () => {
  const episodes = Array.from({ length: 400 }, (_, offset) => {
    const index = offset + 1;
    const token = index <= 200 || index > 300 ? 1 : index;
    return episode(index, token, index % 2 === 0 ? 20 : 0, index % 2 === 0 ? 10 : -5);
  });
  const result = evaluateSearcherEdgeChronology({
    source: report(episodes),
    sourcePath: "source.json",
    embargoBlocks: 0,
    bootstrapIterations: 10,
  });
  assert.ok(result.addresses[0]!.split.excludedSeenToken > 0);
  assert.ok(result.addresses[0]!.split.testEpisodes < 100);
});
