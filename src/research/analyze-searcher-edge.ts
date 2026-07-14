import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";

interface ClosedEpisodeInput {
  readonly openedBlock: number;
  readonly openedTransactionIndex?: number;
  readonly openedTransactionHash?: string;
  readonly closedBlock: number;
  readonly quoteSpentRaw: string;
  readonly selfFinancedQuoteReceivedRaw: string;
  readonly allocatedSwapGasWeiRaw: string;
  readonly netPnlRaw: string;
}

interface ReconciledTokenInput {
  readonly tokenAddress: string;
  readonly closedEpisodes: readonly ClosedEpisodeInput[];
}

interface ReconciledProfileInput {
  readonly address: string;
  readonly reconciledSelfFinancedPnlRaw: string;
  readonly tokens: readonly ReconciledTokenInput[];
}

interface ReconciliationInput {
  readonly profiles: readonly ReconciledProfileInput[];
}

interface EntryRow {
  readonly pool_address: string;
  readonly amm_version: "v2" | "v3";
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly transaction_hash: string;
  readonly event_sender: string;
  readonly quote_delta_raw: string;
  readonly token_delta_raw: string;
  readonly pool_created_block: number;
  readonly first_swap_block: number | null;
}

interface PriorRow {
  readonly prior_swaps: number;
  readonly prior_buys: number;
  readonly prior_sells: number;
  readonly prior_unique_recipients: number;
  readonly same_block_prior_swaps: number;
}

interface PrefixSwapRow {
  readonly pool_address: string;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly event_recipient: string;
  readonly side: "buy" | "sell" | "ambiguous";
}

interface PrefixSnapshot extends PriorRow {
  readonly candidate_searchers_entered_before: number;
}

interface PendingEpisode {
  readonly profile: ReconciledProfileInput;
  readonly tokenAddress: string;
  readonly episodeIndex: number;
  readonly closed: ClosedEpisodeInput;
  readonly opened: EntryRow;
}

export interface SearcherEdgeEpisode {
  readonly episodeId: string;
  readonly address: string;
  readonly addressProfitableOverall: boolean;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly transactionHash: string;
  readonly eventSender: string;
  readonly openedBlock: number;
  readonly closedBlock: number;
  readonly holdingBlocks: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly blocksSincePoolCreation: number | null;
  readonly blocksSinceFirstSwap: number | null;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly priorUniqueRecipients: number;
  readonly sameBlockPriorSwaps: number;
  readonly candidateSearchersEnteredBefore: number;
  readonly entryQuoteSpentRaw: string;
  readonly entryQuoteSpentMicroWeth: number;
  readonly entryShareOfEpisodeBps: number;
  readonly allocatedGasBpsOfEpisode: number;
  readonly episodeQuoteSpentRaw: string;
  readonly allocatedGasRaw: string;
  readonly netPnlRaw: string;
  readonly netReturnBps: number;
  readonly profitable: boolean;
}

export interface EpisodeSummary {
  readonly episodes: number;
  readonly winners: number;
  readonly winnerRateBps: number;
  readonly totalCapitalRaw: string;
  readonly totalNetPnlRaw: string;
  readonly capitalReturnBps: number;
  readonly medianNetReturnBps: number;
  readonly medianHoldingBlocks: number;
  readonly bestEpisodePnlRaw: string;
  readonly leaveBestOutNetPnlRaw: string;
}

interface FeatureComparison {
  readonly feature: keyof SearcherEdgeEpisode;
  readonly winnerMedian: number | null;
  readonly loserMedian: number | null;
  readonly quartiles: readonly {
    readonly fromInclusive: number;
    readonly toInclusive: number;
    readonly summary: EpisodeSummary;
  }[];
}

export interface SearcherEdgeReport {
  readonly schemaVersion: 2;
  readonly generatedAt: number;
  readonly methodology: {
    readonly labels: string;
    readonly entryJoin: string;
    readonly causalFeatures: string;
    readonly interpretation: string;
    readonly limitations: string;
  };
  readonly sourceReconciliationPath: string;
  readonly sourceDatabasePath: string;
  readonly sourceTransactionCacheDirectory: string;
  readonly candidateAddresses: readonly string[];
  readonly excludedZeroSpendEpisodes: number;
  readonly unmatchedEpisodes: number;
  readonly ambiguousEntryEpisodes: number;
  readonly overall: EpisodeSummary;
  readonly byAddress: readonly { readonly address: string; readonly summary: EpisodeSummary; readonly featureComparisons: readonly FeatureComparison[] }[];
  readonly featureComparisons: readonly FeatureComparison[];
  readonly holdingPeriodBins: readonly { readonly key: string; readonly summary: EpisodeSummary }[];
  readonly episodes: readonly SearcherEdgeEpisode[];
}

const FEATURES = [
  "blocksSincePoolCreation",
  "blocksSinceFirstSwap",
  "priorSwaps",
  "priorBuys",
  "priorSells",
  "priorUniqueRecipients",
  "sameBlockPriorSwaps",
  "candidateSearchersEnteredBefore",
  "transactionIndex",
  "entryQuoteSpentMicroWeth",
  "entryShareOfEpisodeBps",
  "allocatedGasBpsOfEpisode",
] as const satisfies readonly (keyof SearcherEdgeEpisode)[];

function integer(value: string, field: string): bigint {
  if (!/^-?\d+$/u.test(value)) throw new Error(`${field} must be an integer string`);
  return BigInt(value);
}

function ratioBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) throw new RangeError("Return denominator must be positive");
  const value = numerator * 10_000n / denominator;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Return exceeds safe integer range");
  return Number(value);
}

function microWeth(value: bigint): number {
  const scaled = value / 1_000_000_000_000n;
  if (scaled < BigInt(Number.MIN_SAFE_INTEGER) || scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("WETH amount exceeds safe micro-WETH range");
  }
  return Number(scaled);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2);
}

export function summarizeEpisodes(episodes: readonly SearcherEdgeEpisode[]): EpisodeSummary {
  const capitals = episodes.map((row) => integer(row.episodeQuoteSpentRaw, "episodeQuoteSpentRaw") + integer(row.allocatedGasRaw, "allocatedGasRaw"));
  const pnls = episodes.map((row) => integer(row.netPnlRaw, "netPnlRaw"));
  const capital = capitals.reduce((sum, value) => sum + value, 0n);
  const pnl = pnls.reduce((sum, value) => sum + value, 0n);
  const best = pnls.length === 0 ? 0n : pnls.reduce((highest, value) => value > highest ? value : highest);
  const winners = episodes.filter((row) => row.profitable).length;
  return {
    episodes: episodes.length,
    winners,
    winnerRateBps: episodes.length === 0 ? 0 : Math.trunc(winners * 10_000 / episodes.length),
    totalCapitalRaw: capital.toString(),
    totalNetPnlRaw: pnl.toString(),
    capitalReturnBps: capital === 0n ? 0 : ratioBps(pnl, capital),
    medianNetReturnBps: median(episodes.map((row) => row.netReturnBps)) ?? 0,
    medianHoldingBlocks: median(episodes.map((row) => row.holdingBlocks)) ?? 0,
    bestEpisodePnlRaw: best.toString(),
    leaveBestOutNetPnlRaw: (pnl - best).toString(),
  };
}

function numericFeature(row: SearcherEdgeEpisode, feature: keyof SearcherEdgeEpisode): number | null {
  const value = row[feature];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function compareFeature(episodes: readonly SearcherEdgeEpisode[], feature: keyof SearcherEdgeEpisode): FeatureComparison {
  const available = episodes.flatMap((row) => {
    const value = numericFeature(row, feature);
    return value === null ? [] : [{ row, value }];
  }).sort((left, right) => left.value - right.value || left.row.episodeId.localeCompare(right.row.episodeId));
  const quartiles = [0, 1, 2, 3].map((quartile) => {
    const from = Math.floor(available.length * quartile / 4);
    const to = Math.floor(available.length * (quartile + 1) / 4);
    const slice = available.slice(from, to);
    return {
      fromInclusive: slice[0]?.value ?? 0,
      toInclusive: slice.at(-1)?.value ?? 0,
      summary: summarizeEpisodes(slice.map((value) => value.row)),
    };
  });
  return {
    feature,
    winnerMedian: median(available.filter((value) => value.row.profitable).map((value) => value.value)),
    loserMedian: median(available.filter((value) => !value.row.profitable).map((value) => value.value)),
    quartiles,
  };
}

function prefixKey(poolAddress: string, blockNumber: number, transactionIndex: number): string {
  return `${poolAddress}:${blockNumber}:${transactionIndex}`;
}

function computeCausalPrefixes(
  database: DatabaseSync,
  pendingEpisodes: readonly PendingEpisode[],
  candidateAddresses: ReadonlySet<string>,
): ReadonlyMap<string, PrefixSnapshot> {
  if (pendingEpisodes.length === 0) return new Map();

  const limits = new Map<string, { blockNumber: number; transactionIndex: number }>();
  const firstSwapBlocks = new Map<string, number | null>();
  const targets = new Set<string>();
  for (const { opened } of pendingEpisodes) {
    const poolAddress = opened.pool_address;
    const current = limits.get(poolAddress);
    if (current === undefined || opened.block_number > current.blockNumber
      || (opened.block_number === current.blockNumber && opened.transaction_index > current.transactionIndex)) {
      limits.set(poolAddress, { blockNumber: opened.block_number, transactionIndex: opened.transaction_index });
    }
    firstSwapBlocks.set(poolAddress, opened.first_swap_block);
    targets.add(prefixKey(poolAddress, opened.block_number, opened.transaction_index));
  }

  database.exec(`CREATE TEMP TABLE target_pools (
    pool_address TEXT PRIMARY KEY,
    max_block INTEGER NOT NULL,
    max_transaction_index INTEGER NOT NULL
  ) WITHOUT ROWID`);
  const insertTargetPool = database.prepare("INSERT INTO target_pools VALUES (?, ?, ?)");
  database.exec("BEGIN");
  try {
    for (const [poolAddress, limit] of limits) {
      insertTargetPool.run(poolAddress, limit.blockNumber, limit.transactionIndex);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const orderedSwaps = database.prepare(`
    SELECT s.pool_address, s.block_number, s.transaction_index, s.log_index,
      s.event_recipient, s.side
    FROM swaps s NOT INDEXED
    CROSS JOIN target_pools t
    WHERE s.pool_address = t.pool_address AND (
      s.block_number < t.max_block OR (
        s.block_number = t.max_block AND s.transaction_index <= t.max_transaction_index
      )
    )
    ORDER BY s.pool_address, s.block_number, s.transaction_index, s.log_index
  `);
  const snapshots = new Map<string, PrefixSnapshot>();
  let currentPoolAddress: string | undefined;
  let group: PrefixSwapRow[] = [];
  let priorSwaps = 0;
  let priorBuys = 0;
  let priorSells = 0;
  let lastBlock: number | undefined;
  let swapsInLastBlock = 0;
  let recipients = new Set<string>();
  let candidateRecipients = new Set<string>();

  const startPool = (poolAddress: string): void => {
    currentPoolAddress = poolAddress;
    priorSwaps = 0;
    priorBuys = 0;
    priorSells = 0;
    lastBlock = undefined;
    swapsInLastBlock = 0;
    recipients = new Set();
    candidateRecipients = new Set();
  };
  const applyGroup = (): void => {
    if (group.length === 0) return;
    const first = group[0]!;
    const key = prefixKey(first.pool_address, first.block_number, first.transaction_index);
    if (targets.has(key)) {
      snapshots.set(key, {
        prior_swaps: priorSwaps,
        prior_buys: priorBuys,
        prior_sells: priorSells,
        prior_unique_recipients: recipients.size,
        same_block_prior_swaps: lastBlock === first.block_number ? swapsInLastBlock : 0,
        candidate_searchers_entered_before: candidateRecipients.size,
      });
    }

    const firstSwapBlock = firstSwapBlocks.get(first.pool_address) ?? null;
    for (const row of group) {
      if (lastBlock !== row.block_number) {
        lastBlock = row.block_number;
        swapsInLastBlock = 0;
      }
      priorSwaps += 1;
      swapsInLastBlock += 1;
      if (row.side === "buy") priorBuys += 1;
      if (row.side === "sell") priorSells += 1;
      recipients.add(row.event_recipient);
      if (row.side === "buy" && candidateAddresses.has(row.event_recipient)
        && firstSwapBlock !== null && row.block_number - firstSwapBlock >= 0
        && row.block_number - firstSwapBlock <= 9_000) {
        candidateRecipients.add(row.event_recipient);
      }
    }
    group = [];
  };

  for (const row of orderedSwaps.iterate() as IterableIterator<PrefixSwapRow>) {
    const startsNewGroup = group.length > 0 && (
      row.pool_address !== group[0]!.pool_address
      || row.block_number !== group[0]!.block_number
      || row.transaction_index !== group[0]!.transaction_index
    );
    if (startsNewGroup) applyGroup();
    if (currentPoolAddress !== row.pool_address) startPool(row.pool_address);
    group.push(row);
  }
  applyGroup();

  if (snapshots.size !== targets.size) {
    throw new Error(`Missing causal prefix snapshots: expected ${targets.size}, found ${snapshots.size}`);
  }
  return snapshots;
}

export function analyzeSearcherEdge(input: {
  readonly reconciliation: ReconciliationInput;
  readonly reconciliationPath: string;
  readonly databasePath: string;
  readonly transactionCacheDirectory: string;
}): SearcherEdgeReport {
  const database = new DatabaseSync(resolve(input.databasePath), { readOnly: true });
  database.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -262144");
  database.exec(`CREATE TEMP TABLE initiating_transactions (
    address TEXT NOT NULL,
    transaction_hash TEXT NOT NULL,
    PRIMARY KEY(address, transaction_hash)
  ) WITHOUT ROWID`);
  const insertTransaction = database.prepare("INSERT OR IGNORE INTO initiating_transactions(address, transaction_hash) VALUES (?, ?)");
  database.exec("BEGIN");
  try {
    for (const profile of input.reconciliation.profiles) {
      const cachePath = resolve(input.transactionCacheDirectory, `${profile.address.toLowerCase()}.json`);
      const cache = JSON.parse(readFileSync(cachePath, "utf8")) as {
        readonly transactions: readonly { readonly hash: string; readonly from: string; readonly successful: boolean }[];
      };
      for (const transaction of cache.transactions) {
        if (transaction.successful && transaction.from.toLowerCase() === profile.address.toLowerCase()) {
          insertTransaction.run(profile.address.toLowerCase(), transaction.hash.toLowerCase());
        }
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }
  const entry = database.prepare(`
    SELECT s.pool_address, s.amm_version, s.block_number, s.transaction_index, s.log_index,
      s.transaction_hash, s.event_sender, s.quote_delta_raw, s.token_delta_raw,
      s.pool_created_block, p.first_swap_block
    FROM swaps s JOIN pools p ON p.pool_address = s.pool_address
    JOIN initiating_transactions tx ON tx.transaction_hash = s.transaction_hash
    WHERE tx.address = ? AND s.token_address = ? AND s.block_number = ? AND s.side = 'buy'
    ORDER BY s.transaction_index, s.log_index, s.pool_address
  `);
  // The known opening block makes the existing (block_number, transaction_hash) index usable.
  const entryByTransaction = database.prepare(`
    SELECT s.pool_address, s.amm_version, s.block_number, s.transaction_index, s.log_index,
      s.transaction_hash, s.event_sender, s.quote_delta_raw, s.token_delta_raw,
      s.pool_created_block, p.first_swap_block
    FROM swaps s JOIN pools p ON p.pool_address = s.pool_address
    JOIN initiating_transactions tx ON tx.transaction_hash = s.transaction_hash
    WHERE tx.address = ? AND s.token_address = ? AND s.block_number = ?
      AND s.transaction_hash = ? AND s.side = 'buy'
    ORDER BY s.log_index, s.pool_address
  `);
  const addresses = input.reconciliation.profiles.map((profile) => profile.address.toLowerCase());
  const pendingEpisodes: PendingEpisode[] = [];
  let excludedZeroSpendEpisodes = 0;
  let unmatchedEpisodes = 0;
  let ambiguousEntryEpisodes = 0;
  try {
    for (const profile of input.reconciliation.profiles) {
      for (const token of profile.tokens) {
        for (const [episodeIndex, closed] of token.closedEpisodes.entries()) {
          if (integer(closed.quoteSpentRaw, "quoteSpentRaw") === 0n) {
            excludedZeroSpendEpisodes += 1;
            continue;
          }
          const matches = closed.openedTransactionHash === undefined
            ? entry.all(profile.address.toLowerCase(), token.tokenAddress.toLowerCase(), closed.openedBlock) as unknown as EntryRow[]
            : entryByTransaction.all(
              profile.address.toLowerCase(),
              token.tokenAddress.toLowerCase(),
              closed.openedBlock,
              closed.openedTransactionHash.toLowerCase(),
            ) as unknown as EntryRow[];
          if (matches.length === 0) {
            unmatchedEpisodes += 1;
            continue;
          }
          if (new Set(matches.map((row) => row.pool_address)).size > 1) ambiguousEntryEpisodes += 1;
          const opened = matches[0]!;
          pendingEpisodes.push({ profile, tokenAddress: token.tokenAddress, episodeIndex, closed, opened });
        }
      }
    }

    const prefixes = computeCausalPrefixes(database, pendingEpisodes, new Set(addresses));
    const episodes: SearcherEdgeEpisode[] = [];
    for (const { profile, tokenAddress, episodeIndex, closed, opened } of pendingEpisodes) {
      const counts = prefixes.get(prefixKey(opened.pool_address, opened.block_number, opened.transaction_index));
      if (counts === undefined) throw new Error(`Missing causal prefix for ${opened.transaction_hash}`);
      const quoteSpent = integer(closed.quoteSpentRaw, "quoteSpentRaw");
      const entryQuoteSpent = integer(opened.quote_delta_raw, "quote_delta_raw");
      const gas = integer(closed.allocatedSwapGasWeiRaw, "allocatedSwapGasWeiRaw");
      const pnl = integer(closed.netPnlRaw, "netPnlRaw");
      episodes.push({
        episodeId: `${profile.address.toLowerCase()}:${tokenAddress.toLowerCase()}:${episodeIndex}:${closed.openedBlock}`,
        address: profile.address,
        addressProfitableOverall: integer(profile.reconciledSelfFinancedPnlRaw, "reconciledSelfFinancedPnlRaw") > 0n,
        tokenAddress,
        poolAddress: opened.pool_address,
        ammVersion: opened.amm_version,
        transactionHash: opened.transaction_hash,
        eventSender: opened.event_sender,
        openedBlock: closed.openedBlock,
        closedBlock: closed.closedBlock,
        holdingBlocks: closed.closedBlock - closed.openedBlock,
        transactionIndex: opened.transaction_index,
        logIndex: opened.log_index,
        blocksSincePoolCreation: opened.pool_created_block >= opened.block_number ? null : opened.block_number - opened.pool_created_block,
        blocksSinceFirstSwap: Number(counts.prior_swaps) === 0 || opened.first_swap_block === null
          ? null
          : opened.block_number - opened.first_swap_block,
        priorSwaps: Number(counts.prior_swaps),
        priorBuys: Number(counts.prior_buys),
        priorSells: Number(counts.prior_sells),
        priorUniqueRecipients: Number(counts.prior_unique_recipients),
        sameBlockPriorSwaps: Number(counts.same_block_prior_swaps),
        candidateSearchersEnteredBefore: counts.candidate_searchers_entered_before,
        entryQuoteSpentRaw: entryQuoteSpent.toString(),
        entryQuoteSpentMicroWeth: microWeth(entryQuoteSpent),
        entryShareOfEpisodeBps: ratioBps(entryQuoteSpent, quoteSpent),
        allocatedGasBpsOfEpisode: ratioBps(gas, quoteSpent),
        episodeQuoteSpentRaw: quoteSpent.toString(),
        allocatedGasRaw: gas.toString(),
        netPnlRaw: pnl.toString(),
        netReturnBps: ratioBps(pnl, quoteSpent + gas),
        profitable: pnl > 0n,
      });
    }
    episodes.sort((left, right) => left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId));
    const comparison = (rows: readonly SearcherEdgeEpisode[]) => FEATURES.map((feature) => compareFeature(rows, feature));
    const holdingBins = [
      { key: "b0_10", test: (value: number) => value <= 10 },
      { key: "b11_50", test: (value: number) => value > 10 && value <= 50 },
      { key: "b51_150", test: (value: number) => value > 50 && value <= 150 },
      { key: "b151_500", test: (value: number) => value > 150 && value <= 500 },
      { key: "b501_plus", test: (value: number) => value > 500 },
    ];
    return {
      schemaVersion: 2,
      generatedAt: Date.now(),
      methodology: {
        labels: "Positive-spend transfer-reconciled self-financed closed inventory episodes; net PnL deducts allocated indexed swap gas and excludes externally sourced proceeds. Zero-spend external-inventory closures are counted separately and excluded.",
        entryJoin: "Each episode is joined by exact opening transaction hash to an indexed buy initiated by the profiled EOA with matching token; router recipients are not treated as actor identity. Legacy reports lacking the opening hash fall back to the earliest opening-block match.",
        causalFeatures: "Pool age, prior pool flow, same-block ordering, transaction position, and prior candidate-searcher presence exclude the entire opening transaction. Same-block creation and first-swap state are unavailable unless observed before that transaction.",
        interpretation: "Winner/loser and feature-quartile contrasts are exploratory mechanism evidence, not a copy-trading rule or causal profitability estimate.",
        limitations: "No calldata/trace, private-order-flow, reverted transaction, balance outside indexed pools, or skipped-pool counterfactual is represented yet; ambiguous multi-pool opening transactions use the earliest indexed buy and are counted. Recipient breadth is event-recipient breadth, not verified economic-actor breadth.",
      },
      sourceReconciliationPath: resolve(input.reconciliationPath),
      sourceDatabasePath: resolve(input.databasePath),
      sourceTransactionCacheDirectory: resolve(input.transactionCacheDirectory),
      candidateAddresses: input.reconciliation.profiles.map((profile) => profile.address),
      excludedZeroSpendEpisodes,
      unmatchedEpisodes,
      ambiguousEntryEpisodes,
      overall: summarizeEpisodes(episodes),
      byAddress: input.reconciliation.profiles.map((profile) => {
        const rows = episodes.filter((episode) => episode.address.toLowerCase() === profile.address.toLowerCase());
        return { address: profile.address, summary: summarizeEpisodes(rows), featureComparisons: comparison(rows) };
      }),
      featureComparisons: comparison(episodes),
      holdingPeriodBins: holdingBins.map((bin) => ({ key: bin.key, summary: summarizeEpisodes(episodes.filter((row) => bin.test(row.holdingBlocks))) })),
      episodes,
    };
  } finally {
    database.close();
  }
}

export function main(): void {
  const reconciliationPath = resolve(process.argv[2] ?? "data/research/searcher-transfer-reconciliation.json");
  const databasePath = resolve(process.argv[3] ?? "data/research/searcher-activity.sqlite");
  const transactionCacheDirectory = resolve(process.argv[4] ?? "data/research/searcher-pnl-cache");
  const outputPath = resolve(process.argv[5] ?? "data/research/searcher-edge-analysis.json");
  const report = analyzeSearcherEdge({
    reconciliation: JSON.parse(readFileSync(reconciliationPath, "utf8")) as ReconciliationInput,
    reconciliationPath,
    databasePath,
    transactionCacheDirectory,
  });
  writeJsonAtomic(outputPath, report);
  console.log(JSON.stringify({
    outputPath,
    episodes: report.episodes.length,
    excludedZeroSpendEpisodes: report.excludedZeroSpendEpisodes,
    unmatchedEpisodes: report.unmatchedEpisodes,
    ambiguousEntryEpisodes: report.ambiguousEntryEpisodes,
    overall: report.overall,
    byAddress: report.byAddress.map((row) => ({ address: row.address, summary: row.summary })),
    holdingPeriodBins: report.holdingPeriodBins,
  }, null, 2));
}

if (process.argv[1]?.endsWith("/research/analyze-searcher-edge.js")) main();
