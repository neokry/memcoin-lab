import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";
import type { SearcherEdgeEpisode, SearcherEdgeReport } from "./analyze-searcher-edge.js";

interface CachedTransaction {
  readonly hash: string;
  readonly blockNumber: number;
  readonly from: string;
  readonly successful: boolean;
}

interface TransactionCache {
  readonly schemaVersion: number;
  readonly address: string;
  readonly completed: boolean;
  readonly transactions: readonly CachedTransaction[];
}

interface SwapRow {
  readonly pool_address: string;
  readonly token_address: string;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly transaction_hash: string;
  readonly event_recipient: string;
  readonly side: "buy" | "sell" | "ambiguous";
  readonly quote_delta_raw: string;
  readonly token_delta_raw: string;
}

interface ActorTrade {
  readonly transactionHash: string;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly firstLogIndex: number;
  readonly side: "buy" | "sell";
  readonly poolAddresses: readonly string[];
  readonly quoteAmountRaw: string;
  readonly tokenAmountRaw: string;
}

export interface ExternalInterval {
  readonly fromActorTransactionHash: string;
  readonly toActorTransactionHash: string;
  readonly elapsedBlocks: number;
  readonly swaps: number;
  readonly buys: number;
  readonly sells: number;
  readonly ambiguous: number;
  readonly distinctRoutingRecipients: number;
  readonly netBuyFlow: boolean;
}

export interface BuyTranche {
  readonly ordinal: number;
  readonly transactionHash: string;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly quoteSpentRaw: string;
  readonly tokenReceivedRaw: string;
  readonly outputPerQuoteBpsVsFirst: number;
  readonly outputPerQuoteBpsVsPrevious: number;
  readonly externalIntervalBefore: ExternalInterval | null;
}

export interface ExecutionEpisode {
  readonly episodeId: string;
  readonly address: string;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly openedBlock: number;
  readonly closedBlock: number;
  readonly netPnlRaw: string;
  readonly capitalRaw: string;
  readonly netReturnBps: number;
  readonly profitable: boolean;
  readonly buyTransactions: number;
  readonly sellTransactions: number;
  readonly sellTransactionsBeforeLastBuy: number;
  readonly distinctBuyBlocks: number;
  readonly buySpanBlocks: number;
  readonly lastBuyToCloseBlocks: number;
  readonly quoteSpentFromSwapsRaw: string;
  readonly quoteSpendMatchesEpisode: boolean;
  readonly multiPoolActorTransactions: number;
  readonly openingTransactionIndex: number;
  readonly openingPriorSwaps: number;
  readonly openingSameBlockPriorSwaps: number;
  readonly continuationClass: "one_buy" | "mechanical_no_external_flow" | "externally_confirmed_every_add" | "mixed_external_flow";
  readonly pricePathClass: "one_buy" | "averaging_up" | "approximately_flat" | "averaging_down";
  readonly allAddsHadExternalSwap: boolean | null;
  readonly allAddsHadExternalNetBuyFlow: boolean | null;
  readonly lastBuyOutputPerQuoteBpsVsFirst: number;
  readonly tranches: readonly BuyTranche[];
}

export interface MechanismPnlSummary {
  readonly episodes: number;
  readonly winners: number;
  readonly winnerRateBps: number;
  readonly capitalRaw: string;
  readonly netPnlRaw: string;
  readonly capitalReturnBps: number | null;
  readonly meanEpisodeReturnBps: number | null;
  readonly medianEpisodeReturnBps: number | null;
  readonly leaveBestFiveCapitalReturnBps: number | null;
  readonly earlyHalfCapitalReturnBps: number | null;
  readonly earlyHalfMedianReturnBps: number | null;
  readonly lateHalfCapitalReturnBps: number | null;
  readonly lateHalfMedianReturnBps: number | null;
}

export interface IntegerQuantileSummary {
  readonly count: number;
  readonly minimum: number | null;
  readonly p25: number | null;
  readonly median: number | null;
  readonly p75: number | null;
  readonly p90: number | null;
  readonly p99: number | null;
  readonly maximum: number | null;
}

export interface SearcherExecutionMechanismReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly source: {
    readonly edgeAnalysisPath: string;
    readonly edgeAnalysisSha256: string;
    readonly activityDatabasePath: string;
    readonly activityDatabaseIdentity: string;
    readonly transactionCacheDirectory: string;
    readonly transactionCacheSha256ByAddress: Readonly<Record<string, string>>;
  };
  readonly methodology: {
    readonly scope: string;
    readonly actorAttribution: string;
    readonly episodeBoundary: string;
    readonly publicInterval: string;
    readonly fillDirection: string;
    readonly interpretation: string;
  };
  readonly summary: {
    readonly sourceEpisodes: number;
    readonly reconstructedEpisodes: number;
    readonly unmatchedOpeningEpisodes: number;
    readonly quoteSpendMismatchEpisodes: number;
    readonly actors: number;
  };
  readonly byAddress: readonly {
    readonly address: string;
    readonly overall: MechanismPnlSummary;
    readonly byBuyCount: Readonly<Record<string, MechanismPnlSummary>>;
    readonly byContinuationClass: Readonly<Record<string, MechanismPnlSummary>>;
    readonly byPricePathClass: Readonly<Record<string, MechanismPnlSummary>>;
    readonly byContinuationAndPricePath: Readonly<Record<string, MechanismPnlSummary>>;
    readonly byOpeningPriority: Readonly<Record<string, MechanismPnlSummary>>;
    readonly externallyConditionedAveragingUp: MechanismPnlSummary;
    readonly diagnostics: {
      readonly multiBuyEpisodes: number;
      readonly allAddsHadExternalSwapEpisodes: number;
      readonly allAddsHadExternalNetBuyFlowEpisodes: number;
      readonly sellBeforeLastBuyEpisodes: number;
      readonly medianBuySpanBlocks: number | null;
      readonly medianLastBuyOutputPerQuoteBpsVsFirst: number | null;
      readonly addIntervals: number;
      readonly addIntervalsAtMostOneBlock: number;
      readonly interBuyElapsedBlocks: IntegerQuantileSummary;
      readonly externalSwapsPerAddInterval: IntegerQuantileSummary;
      readonly externalRecipientsPerAddInterval: IntegerQuantileSummary;
      readonly lastBuyToCloseBlocksForExternallyConditionedAveragingUp: IntegerQuantileSummary;
    };
  }[];
  readonly episodes: readonly ExecutionEpisode[];
}

export interface AnalyzeSearcherExecutionMechanismsInput {
  readonly edgeAnalysisPath: string;
  readonly activityDatabasePath: string;
  readonly transactionCacheDirectory: string;
  readonly outputPath?: string;
  readonly generatedAt?: number;
}

/** Reconstructs actor episode execution for hypothesis generation only. */
export function analyzeSearcherExecutionMechanisms(
  input: AnalyzeSearcherExecutionMechanismsInput,
): SearcherExecutionMechanismReport {
  const edgeAnalysisPath = resolve(input.edgeAnalysisPath);
  const activityDatabasePath = resolve(input.activityDatabasePath);
  const transactionCacheDirectory = resolve(input.transactionCacheDirectory);
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  for (const path of [edgeAnalysisPath, activityDatabasePath]) if (!existsSync(path)) throw new Error(`Missing source ${path}`);
  if (outputPath !== undefined && [edgeAnalysisPath, activityDatabasePath].some((path) => sameFile(path, outputPath))) {
    throw new Error("Execution mechanism output may not overwrite a source");
  }
  const edgeBytes = readFileSync(edgeAnalysisPath);
  const edge = parseEdge(JSON.parse(edgeBytes.toString("utf8")) as unknown);
  const sourceDatabaseIdentity = statIdentity(activityDatabasePath);
  const addresses = [...new Set(edge.episodes.map((row) => row.address.toLowerCase()))].sort();
  const cacheDigests: Record<string, string> = {};
  const actorTransactions = new Map<string, Map<string, CachedTransaction>>();
  for (const address of addresses) {
    const cachePath = resolve(transactionCacheDirectory, `${address}.json`);
    const bytes = readFileSync(cachePath);
    cacheDigests[address] = sha256(bytes);
    actorTransactions.set(address, parseTransactionCache(JSON.parse(bytes.toString("utf8")) as unknown, address));
  }

  const database = new DatabaseSync(activityDatabasePath, { readOnly: true });
  database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -131072");
  const swapsByTransaction = database.prepare(`
    SELECT pool_address, token_address, block_number, transaction_index, log_index,
      transaction_hash, event_recipient, side, quote_delta_raw, token_delta_raw
    FROM swaps
    WHERE block_number = ? AND transaction_hash = ?
    ORDER BY log_index, pool_address
  `);
  const poolInterval = database.prepare(`
    SELECT pool_address, token_address, block_number, transaction_index, log_index,
      transaction_hash, event_recipient, side, quote_delta_raw, token_delta_raw
    FROM swaps
    WHERE pool_address = ? AND (
      block_number > ? OR (block_number = ? AND transaction_index > ?)
    ) AND (
      block_number < ? OR (block_number = ? AND transaction_index < ?)
    )
    ORDER BY block_number, transaction_index, log_index
  `);
  let reconstructed: ExecutionEpisode[];
  let unmatchedOpeningEpisodes = 0;
  try {
    const actorSwapsByAddress = new Map<string, Map<string, SwapRow[]>>();
    for (const address of addresses) {
      const byToken = new Map<string, SwapRow[]>();
      for (const transaction of actorTransactions.get(address)!.values()) {
        if (!transaction.successful || transaction.from.toLowerCase() !== address) continue;
        const rows = swapsByTransaction.all(transaction.blockNumber, transaction.hash.toLowerCase()) as unknown as SwapRow[];
        for (const row of rows) {
          const token = row.token_address.toLowerCase();
          byToken.set(token, [...(byToken.get(token) ?? []), row]);
        }
      }
      for (const rows of byToken.values()) rows.sort(compareSwap);
      actorSwapsByAddress.set(address, byToken);
    }

    const edgeGroups = groupEpisodes(edge.episodes);
    reconstructed = [];
    for (const source of edge.episodes) {
      const address = source.address.toLowerCase();
      const token = source.tokenAddress.toLowerCase();
      const group = edgeGroups.get(`${address}:${token}`)!;
      const sourceIndex = group.findIndex((row) => row.episodeId === source.episodeId);
      const next = group[sourceIndex + 1];
      const rows = (actorSwapsByAddress.get(address)?.get(token) ?? []).filter((row) =>
        atOrAfterOpening(row, source) && row.block_number <= source.closedBlock
        && (next === undefined || beforeOpening(row, next)));
      const opening = rows.find((row) => row.transaction_hash.toLowerCase() === source.transactionHash.toLowerCase()
        && row.side === "buy");
      if (opening === undefined) { unmatchedOpeningEpisodes += 1; continue; }
      const trades = aggregateTrades(rows);
      const buys = trades.filter((row) => row.side === "buy");
      const sells = trades.filter((row) => row.side === "sell");
      if (buys.length === 0 || buys[0]!.transactionHash.toLowerCase() !== source.transactionHash.toLowerCase()) {
        unmatchedOpeningEpisodes += 1;
        continue;
      }
      const actorHashes = new Set([...actorTransactions.get(address)!.values()]
        .filter((row) => row.successful && row.from.toLowerCase() === address)
        .map((row) => row.hash));
      const tranches: BuyTranche[] = buys.map((buy, index) => {
        const first = buys[0]!;
        const previous = buys[Math.max(0, index - 1)]!;
        const externalIntervalBefore = index === 0 ? null : summarizeExternalInterval(
          poolInterval.all(
            buy.poolAddresses[0]!, previous.blockNumber, previous.blockNumber, previous.transactionIndex,
            buy.blockNumber, buy.blockNumber, buy.transactionIndex,
          ) as unknown as SwapRow[],
          actorHashes,
          previous,
          buy,
        );
        return {
          ordinal: index + 1,
          transactionHash: buy.transactionHash,
          blockNumber: buy.blockNumber,
          transactionIndex: buy.transactionIndex,
          quoteSpentRaw: buy.quoteAmountRaw,
          tokenReceivedRaw: buy.tokenAmountRaw,
          outputPerQuoteBpsVsFirst: relativeOutputBps(buy, first),
          outputPerQuoteBpsVsPrevious: relativeOutputBps(buy, previous),
          externalIntervalBefore,
        };
      });
      const intervals = tranches.slice(1).map((row) => row.externalIntervalBefore!);
      const allAddsHadExternalSwap = intervals.length === 0 ? null : intervals.every((row) => row.swaps > 0);
      const allAddsHadExternalNetBuyFlow = intervals.length === 0 ? null
        : intervals.every((row) => row.swaps > 0 && row.netBuyFlow);
      const continuationClass = buys.length === 1 ? "one_buy"
        : intervals.every((row) => row.swaps === 0) ? "mechanical_no_external_flow"
          : intervals.every((row) => row.swaps > 0 && row.netBuyFlow) ? "externally_confirmed_every_add"
            : "mixed_external_flow";
      const lastVsFirst = tranches.at(-1)!.outputPerQuoteBpsVsFirst;
      const pricePathClass = buys.length === 1 ? "one_buy"
        : lastVsFirst < 9_500 ? "averaging_up"
          : lastVsFirst > 10_500 ? "averaging_down" : "approximately_flat";
      const quoteSpent = buys.reduce((sum, row) => sum + BigInt(row.quoteAmountRaw), 0n);
      const capital = BigInt(source.episodeQuoteSpentRaw) + BigInt(source.allocatedGasRaw);
      reconstructed.push({
        episodeId: source.episodeId,
        address: source.address,
        tokenAddress: source.tokenAddress,
        poolAddress: source.poolAddress,
        openedBlock: source.openedBlock,
        closedBlock: source.closedBlock,
        netPnlRaw: source.netPnlRaw,
        capitalRaw: capital.toString(),
        netReturnBps: source.netReturnBps,
        profitable: source.profitable,
        buyTransactions: buys.length,
        sellTransactions: sells.length,
        sellTransactionsBeforeLastBuy: sells.filter((row) => compareTrade(row, buys.at(-1)!) < 0).length,
        distinctBuyBlocks: new Set(buys.map((row) => row.blockNumber)).size,
        buySpanBlocks: buys.at(-1)!.blockNumber - buys[0]!.blockNumber,
        lastBuyToCloseBlocks: source.closedBlock - buys.at(-1)!.blockNumber,
        quoteSpentFromSwapsRaw: quoteSpent.toString(),
        quoteSpendMatchesEpisode: quoteSpent === BigInt(source.episodeQuoteSpentRaw),
        multiPoolActorTransactions: trades.filter((row) => row.poolAddresses.length > 1).length,
        openingTransactionIndex: source.transactionIndex,
        openingPriorSwaps: source.priorSwaps,
        openingSameBlockPriorSwaps: source.sameBlockPriorSwaps,
        continuationClass,
        pricePathClass,
        allAddsHadExternalSwap,
        allAddsHadExternalNetBuyFlow,
        lastBuyOutputPerQuoteBpsVsFirst: lastVsFirst,
        tranches,
      });
    }
  } finally {
    database.close();
  }
  reconstructed.sort((left, right) => left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId));
  if (statIdentity(activityDatabasePath) !== sourceDatabaseIdentity) throw new Error("Activity database changed during execution analysis");
  const byAddress = addresses.map((address) => {
    const rows = reconstructed.filter((row) => row.address.toLowerCase() === address);
    const multi = rows.filter((row) => row.buyTransactions > 1);
    const intervals = multi.flatMap((row) => row.tranches.slice(1).map((tranche) => tranche.externalIntervalBefore!));
    const externallyConditionedAveragingUp = multi.filter((row) => row.pricePathClass === "averaging_up"
      && row.continuationClass !== "mechanical_no_external_flow");
    return {
      address,
      overall: summarizePnl(rows),
      byBuyCount: summarizeGroups(rows, (row) => row.buyTransactions === 1 ? "one"
        : row.buyTransactions === 2 ? "two" : row.buyTransactions <= 4 ? "three_to_four" : "five_plus"),
      byContinuationClass: summarizeGroups(rows, (row) => row.continuationClass),
      byPricePathClass: summarizeGroups(rows, (row) => row.pricePathClass),
      byContinuationAndPricePath: summarizeGroups(rows, (row) => `${row.continuationClass}|${row.pricePathClass}`),
      byOpeningPriority: summarizeGroups(rows, (row) => row.openingSameBlockPriorSwaps === 0 ? "first_in_block"
        : row.openingSameBlockPriorSwaps <= 2 ? "after_one_or_two_same_block_swaps" : "after_three_plus_same_block_swaps"),
      externallyConditionedAveragingUp: summarizePnl(externallyConditionedAveragingUp),
      diagnostics: {
        multiBuyEpisodes: multi.length,
        allAddsHadExternalSwapEpisodes: multi.filter((row) => row.allAddsHadExternalSwap).length,
        allAddsHadExternalNetBuyFlowEpisodes: multi.filter((row) => row.allAddsHadExternalNetBuyFlow).length,
        sellBeforeLastBuyEpisodes: multi.filter((row) => row.sellTransactionsBeforeLastBuy > 0).length,
        medianBuySpanBlocks: median(multi.map((row) => row.buySpanBlocks)),
        medianLastBuyOutputPerQuoteBpsVsFirst: median(multi.map((row) => row.lastBuyOutputPerQuoteBpsVsFirst)),
        addIntervals: intervals.length,
        addIntervalsAtMostOneBlock: intervals.filter((row) => row.elapsedBlocks <= 1).length,
        interBuyElapsedBlocks: integerQuantiles(intervals.map((row) => row.elapsedBlocks)),
        externalSwapsPerAddInterval: integerQuantiles(intervals.map((row) => row.swaps)),
        externalRecipientsPerAddInterval: integerQuantiles(intervals.map((row) => row.distinctRoutingRecipients)),
        lastBuyToCloseBlocksForExternallyConditionedAveragingUp: integerQuantiles(
          externallyConditionedAveragingUp.map((row) => row.lastBuyToCloseBlocks),
        ),
      },
    };
  });
  const report: SearcherExecutionMechanismReport = {
    schemaVersion: 1,
    generatedAt: safeInteger(input.generatedAt ?? Date.now(), "generatedAt", 1),
    source: {
      edgeAnalysisPath,
      edgeAnalysisSha256: sha256(edgeBytes),
      activityDatabasePath,
      activityDatabaseIdentity: sourceDatabaseIdentity,
      transactionCacheDirectory,
      transactionCacheSha256ByAddress: cacheDigests,
    },
    methodology: {
      scope: "Actor-specific transfer-reconciled closed episodes; addresses and realized PnL are hypothesis-generation labels only.",
      actorAttribution: "Only successful transactions whose public transaction origin equals the profiled EOA are treated as actor trades; swaps are joined by exact block and transaction hash.",
      episodeBoundary: "Actor swaps are assigned from the exact opening transaction through the reconciled close block and before any next opening for the same actor-token.",
      publicInterval: "Between-tranche activity excludes every transaction originated by the same actor and excludes both boundary transactions.",
      fillDirection: "Token output per raw quote is compared by exact integer cross-products; below 9500 bps at the last add is averaging up and above 10500 is averaging down.",
      interpretation: "This report separates priority, mechanical time-slicing, public-flow-conditioned continuation, averaging direction, and inventory cycling. It does not define a follower or trading signal.",
    },
    summary: {
      sourceEpisodes: edge.episodes.length,
      reconstructedEpisodes: reconstructed.length,
      unmatchedOpeningEpisodes,
      quoteSpendMismatchEpisodes: reconstructed.filter((row) => !row.quoteSpendMatchesEpisode).length,
      actors: addresses.length,
    },
    byAddress,
    episodes: reconstructed,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, report);
  return report;
}

function aggregateTrades(rows: readonly SwapRow[]): ActorTrade[] {
  const grouped = new Map<string, SwapRow[]>();
  for (const row of rows) {
    if (row.side === "ambiguous") continue;
    grouped.set(row.transaction_hash.toLowerCase(), [...(grouped.get(row.transaction_hash.toLowerCase()) ?? []), row]);
  }
  return [...grouped.values()].map((group) => {
    const first = group[0]!;
    if (group.some((row) => row.block_number !== first.block_number || row.transaction_index !== first.transaction_index
      || row.side !== first.side)) throw new Error(`Inconsistent actor swap transaction ${first.transaction_hash}`);
    return {
      transactionHash: first.transaction_hash,
      blockNumber: first.block_number,
      transactionIndex: first.transaction_index,
      firstLogIndex: Math.min(...group.map((row) => row.log_index)),
      side: first.side as "buy" | "sell",
      poolAddresses: [...new Set(group.map((row) => row.pool_address.toLowerCase()))].sort(),
      quoteAmountRaw: group.reduce((sum, row) => sum + abs(BigInt(row.quote_delta_raw)), 0n).toString(),
      tokenAmountRaw: group.reduce((sum, row) => sum + abs(BigInt(row.token_delta_raw)), 0n).toString(),
    };
  }).sort(compareTrade);
}

function summarizeExternalInterval(
  rows: readonly SwapRow[], actorHashes: ReadonlySet<string>, previous: ActorTrade, current: ActorTrade,
): ExternalInterval {
  const external = rows.filter((row) => !actorHashes.has(row.transaction_hash.toLowerCase()));
  const buys = external.filter((row) => row.side === "buy").length;
  const sells = external.filter((row) => row.side === "sell").length;
  return {
    fromActorTransactionHash: previous.transactionHash,
    toActorTransactionHash: current.transactionHash,
    elapsedBlocks: current.blockNumber - previous.blockNumber,
    swaps: external.length,
    buys,
    sells,
    ambiguous: external.length - buys - sells,
    distinctRoutingRecipients: new Set(external.map((row) => row.event_recipient.toLowerCase())).size,
    netBuyFlow: buys > sells,
  };
}

function summarizePnl(rows: readonly ExecutionEpisode[]): MechanismPnlSummary {
  if (rows.length === 0) return {
    episodes: 0, winners: 0, winnerRateBps: 0, capitalRaw: "0", netPnlRaw: "0",
    capitalReturnBps: null, meanEpisodeReturnBps: null, medianEpisodeReturnBps: null,
    leaveBestFiveCapitalReturnBps: null, earlyHalfCapitalReturnBps: null,
    earlyHalfMedianReturnBps: null, lateHalfCapitalReturnBps: null, lateHalfMedianReturnBps: null,
  };
  const ordered = [...rows].sort((a, b) => a.openedBlock - b.openedBlock || a.episodeId.localeCompare(b.episodeId));
  const earlyCount = Math.floor(ordered.length / 2);
  const early = ordered.slice(0, earlyCount);
  const late = ordered.slice(earlyCount);
  const byPnl = [...rows].sort((a, b) => compareBigInt(BigInt(a.netPnlRaw), BigInt(b.netPnlRaw)));
  const trimmed = byPnl.length > 5 ? byPnl.slice(0, -5) : [];
  const capital = sumRaw(rows, "capitalRaw");
  const pnl = sumRaw(rows, "netPnlRaw");
  return {
    episodes: rows.length,
    winners: rows.filter((row) => row.profitable).length,
    winnerRateBps: Math.trunc(rows.filter((row) => row.profitable).length * 10_000 / rows.length),
    capitalRaw: capital.toString(),
    netPnlRaw: pnl.toString(),
    capitalReturnBps: ratioOrNull(pnl, capital),
    meanEpisodeReturnBps: mean(rows.map((row) => row.netReturnBps)),
    medianEpisodeReturnBps: median(rows.map((row) => row.netReturnBps)),
    leaveBestFiveCapitalReturnBps: trimmed.length === 0 ? null : ratioOrNull(sumRaw(trimmed, "netPnlRaw"), sumRaw(trimmed, "capitalRaw")),
    earlyHalfCapitalReturnBps: early.length === 0 ? null : ratioOrNull(sumRaw(early, "netPnlRaw"), sumRaw(early, "capitalRaw")),
    earlyHalfMedianReturnBps: median(early.map((row) => row.netReturnBps)),
    lateHalfCapitalReturnBps: ratioOrNull(sumRaw(late, "netPnlRaw"), sumRaw(late, "capitalRaw")),
    lateHalfMedianReturnBps: median(late.map((row) => row.netReturnBps)),
  };
}

function summarizeGroups(
  rows: readonly ExecutionEpisode[], key: (row: ExecutionEpisode) => string,
): Readonly<Record<string, MechanismPnlSummary>> {
  const grouped = new Map<string, ExecutionEpisode[]>();
  for (const row of rows) grouped.set(key(row), [...(grouped.get(key(row)) ?? []), row]);
  return Object.fromEntries([...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [name, summarizePnl(group)]));
}

function integerQuantiles(values: readonly number[]): IntegerQuantileSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (probability: number): number | null => sorted.length === 0
    ? null : sorted[Math.floor((sorted.length - 1) * probability)]!;
  return {
    count: sorted.length,
    minimum: at(0),
    p25: at(0.25),
    median: at(0.5),
    p75: at(0.75),
    p90: at(0.9),
    p99: at(0.99),
    maximum: at(1),
  };
}

function parseEdge(value: unknown): SearcherEdgeReport {
  const root = record(value, "edge analysis");
  if (root.schemaVersion !== 2 || !Array.isArray(root.episodes) || root.episodes.length === 0) throw new Error("Edge analysis schema mismatch");
  for (const [index, value] of root.episodes.entries()) {
    const row = record(value, `edge episodes[${index}]`);
    safeInteger(row.openedBlock, `${index}.openedBlock`, 1);
    safeInteger(row.closedBlock, `${index}.closedBlock`, Number(row.openedBlock));
    integerString(row.episodeQuoteSpentRaw, `${index}.episodeQuoteSpentRaw`, false);
    integerString(row.allocatedGasRaw, `${index}.allocatedGasRaw`, false);
    integerString(row.netPnlRaw, `${index}.netPnlRaw`, true);
  }
  return value as SearcherEdgeReport;
}

function parseTransactionCache(value: unknown, expectedAddress: string): Map<string, CachedTransaction> {
  const root = record(value, `transaction cache ${expectedAddress}`) as unknown as TransactionCache;
  if (root.completed !== true || root.address.toLowerCase() !== expectedAddress || !Array.isArray(root.transactions)) {
    throw new Error(`Incomplete or mismatched transaction cache for ${expectedAddress}`);
  }
  const output = new Map<string, CachedTransaction>();
  for (const transaction of root.transactions) {
    const hash = transaction.hash.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/u.test(hash) || output.has(hash) || !Number.isSafeInteger(transaction.blockNumber)) {
      throw new Error(`Malformed transaction cache row for ${expectedAddress}`);
    }
    output.set(hash, { ...transaction, hash });
  }
  return output;
}

function groupEpisodes(rows: readonly SearcherEdgeEpisode[]): ReadonlyMap<string, SearcherEdgeEpisode[]> {
  const groups = new Map<string, SearcherEdgeEpisode[]>();
  for (const row of rows) {
    const key = `${row.address.toLowerCase()}:${row.tokenAddress.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) group.sort((a, b) => a.openedBlock - b.openedBlock
    || a.transactionIndex - b.transactionIndex || a.episodeId.localeCompare(b.episodeId));
  return groups;
}

function atOrAfterOpening(row: SwapRow, episode: SearcherEdgeEpisode): boolean {
  return row.block_number > episode.openedBlock || (row.block_number === episode.openedBlock
    && (row.transaction_index > episode.transactionIndex || (row.transaction_index === episode.transactionIndex
      && row.log_index >= episode.logIndex)));
}
function beforeOpening(row: SwapRow, episode: SearcherEdgeEpisode): boolean {
  return row.block_number < episode.openedBlock || (row.block_number === episode.openedBlock
    && (row.transaction_index < episode.transactionIndex || (row.transaction_index === episode.transactionIndex
      && row.log_index < episode.logIndex)));
}
function compareSwap(a: SwapRow, b: SwapRow): number {
  return a.block_number - b.block_number || a.transaction_index - b.transaction_index || a.log_index - b.log_index
    || a.pool_address.localeCompare(b.pool_address);
}
function compareTrade(a: ActorTrade, b: ActorTrade): number {
  return a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.firstLogIndex - b.firstLogIndex
    || a.transactionHash.localeCompare(b.transactionHash);
}
function relativeOutputBps(value: ActorTrade, reference: ActorTrade): number {
  const numerator = BigInt(value.tokenAmountRaw) * BigInt(reference.quoteAmountRaw) * 10_000n;
  const denominator = BigInt(value.quoteAmountRaw) * BigInt(reference.tokenAmountRaw);
  if (denominator <= 0n) throw new Error("Cannot compare zero actor fill");
  return safeBigIntNumber(numerator / denominator, "relative output bps");
}
function sumRaw<K extends "capitalRaw" | "netPnlRaw">(rows: readonly ExecutionEpisode[], field: K): bigint {
  return rows.reduce((sum, row) => sum + BigInt(row[field]), 0n);
}
function ratioOrNull(numerator: bigint, denominator: bigint): number | null {
  return denominator === 0n ? null : safeBigIntNumber(numerator * 10_000n / denominator, "return bps");
}
function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}
function compareBigInt(a: bigint, b: bigint): number { return a < b ? -1 : a > b ? 1 : 0; }
function abs(value: bigint): bigint { return value < 0n ? -value : value; }
function safeBigIntNumber(value: bigint, field: string): number {
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`${field} exceeds safe integer range`);
  return Number(value);
}
function integerString(value: unknown, field: string, signed: boolean): string {
  const pattern = signed ? /^-?\d+$/u : /^\d+$/u;
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${field} must be an integer string`);
  return value;
}
function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}
function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const a = statSync(left);
  const b = statSync(right);
  return (a.dev === b.dev && a.ino === b.ino) || realpathSync(left) === realpathSync(right);
}

export function main(): void {
  const edgeAnalysisPath = process.argv[2] ?? "data/research/searcher-edge-analysis.json";
  const activityDatabasePath = process.argv[3] ?? "data/research/searcher-activity.sqlite";
  const transactionCacheDirectory = process.argv[4] ?? "data/research/searcher-pnl-cache";
  const outputPath = process.argv[5] ?? "data/research/searcher-execution-mechanisms-v1.json";
  const report = analyzeSearcherExecutionMechanisms({ edgeAnalysisPath, activityDatabasePath, transactionCacheDirectory, outputPath });
  console.log(JSON.stringify({ outputPath: resolve(outputPath), ...report.summary }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
