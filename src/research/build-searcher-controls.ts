import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";

interface CachedTransaction {
  readonly hash: string;
  readonly blockNumber: number;
  readonly from: string;
  readonly successful: boolean;
}

interface TransactionCache {
  readonly address: string;
  readonly completed: boolean;
  readonly transactions: readonly CachedTransaction[];
}

interface EntrySwapRow {
  readonly candidate_address: string;
  readonly token_address: string;
  readonly pool_address: string;
  readonly amm_version: "v2" | "v3";
  readonly created_block: number;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly transaction_hash: string;
}

interface PriorCountRow {
  readonly prior_swaps: number;
  readonly last_swap_block: number | null;
}

interface OpportunityRow {
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: "v2" | "v3";
  readonly created_block: number;
  readonly prior_swaps_window: number;
  readonly prior_buys_window: number;
  readonly prior_sells_window: number;
  readonly prior_event_recipients_window: number;
  readonly last_swap_block: number;
}

interface MutableChoiceEvent {
  readonly candidateAddress: string;
  readonly tokenAddress: string;
  readonly transactionHash: string;
  readonly entryBlock: number;
  readonly entryTransactionIndex: number;
  readonly selectedSwaps: EntrySwapRow[];
}

export interface OpportunityPoolState {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly priorSwapsWindow: number;
  readonly priorBuysWindow: number;
  readonly priorSellsWindow: number;
  readonly priorEventRecipientsWindow: number;
  readonly lastSwapBlock: number;
}

export interface SampledControl extends OpportunityPoolState {
  readonly sampleScore: string;
}

export interface SearcherControlsReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly configuration: {
    readonly trailingWindowBlocks: number;
    readonly maxControls: number;
    readonly deterministicSeed: string;
  };
  readonly methodology: {
    readonly choiceEvent: string;
    readonly actorFilter: string;
    readonly causalCutoff: string;
    readonly opportunitySet: string;
    readonly tokenDeduplication: string;
    readonly controlSampling: string;
  };
  readonly limitations: readonly string[];
  readonly source: {
    readonly databasePath: string;
    readonly transactionCacheDirectory: string;
    readonly completeTransactionCaches: number;
    readonly candidateAddresses: readonly string[];
    readonly successfulCandidateOriginTransactions: number;
  };
  readonly outputDatabasePath: string;
  readonly summary: {
    readonly choiceEvents: number;
    readonly flowConfirmationEvents: number;
    readonly unsupportedLaunchEvents: number;
    readonly unsupportedInactiveEvents: number;
    readonly ambiguousSelectedRouteEvents: number;
    readonly eventsWithControls: number;
    readonly sampledControls: number;
    readonly eligiblePoolsAcrossEvents: number;
    readonly eligibleTokensAcrossEvents: number;
    readonly excludedDuplicateRoutes: number;
    readonly excludedSelectedTokenRoutes: number;
    readonly excludedBySampleCap: number;
  };
  readonly byCandidate: readonly {
    readonly address: string;
    readonly choiceEvents: number;
    readonly flowConfirmationEvents: number;
    readonly unsupportedEvents: number;
    readonly sampledControls: number;
  }[];
}

const DEFAULT_WINDOW = 600;
const DEFAULT_MAX_CONTROLS = 10;
const DEFAULT_SEED = "searcher-controls-v1";
const UNAVAILABLE = "unavailable_in_searcher_activity_index";

/**
 * Keeps one activity-based route per token. This is not a best-price claim:
 * the source index has no as-of liquidity or executable quote state.
 */
export function deduplicateTokenRoutes(pools: readonly OpportunityPoolState[]): readonly OpportunityPoolState[] {
  const ordered = [...pools].sort((left, right) =>
    left.tokenAddress.localeCompare(right.tokenAddress)
    || right.lastSwapBlock - left.lastSwapBlock
    || right.priorSwapsWindow - left.priorSwapsWindow
    || left.poolAddress.localeCompare(right.poolAddress));
  const result: OpportunityPoolState[] = [];
  let previousToken: string | null = null;
  for (const pool of ordered) {
    const token = pool.tokenAddress.toLowerCase();
    if (token === previousToken) continue;
    result.push(pool);
    previousToken = token;
  }
  return result;
}

/** Stable pseudo-random control sample, independent of database row order. */
export function sampleSkippedControls(input: {
  readonly eventId: string;
  readonly pools: readonly OpportunityPoolState[];
  readonly maxControls?: number;
  readonly seed?: string;
}): readonly SampledControl[] {
  const maximum = input.maxControls ?? DEFAULT_MAX_CONTROLS;
  assertNonNegativeInteger(maximum, "maxControls");
  const seed = input.seed ?? DEFAULT_SEED;
  return input.pools.map((pool): SampledControl => ({
    ...pool,
    sampleScore: createHash("sha256")
      .update(`${seed}\0${input.eventId}\0${pool.tokenAddress.toLowerCase()}\0${pool.poolAddress.toLowerCase()}`)
      .digest("hex"),
  })).sort((left, right) =>
    left.sampleScore.localeCompare(right.sampleScore)
    || left.tokenAddress.localeCompare(right.tokenAddress)
    || left.poolAddress.localeCompare(right.poolAddress))
    .slice(0, maximum);
}

export function buildSearcherControls(input: {
  readonly databasePath: string;
  readonly transactionCacheDirectory: string;
  readonly outputDatabasePath: string;
  readonly outputReportPath?: string;
  readonly trailingWindowBlocks?: number;
  readonly maxControls?: number;
  readonly seed?: string;
}): SearcherControlsReport {
  const databasePath = resolve(input.databasePath);
  const cacheDirectory = resolve(input.transactionCacheDirectory);
  const outputDatabasePath = resolve(input.outputDatabasePath);
  const trailingWindowBlocks = input.trailingWindowBlocks ?? DEFAULT_WINDOW;
  const maxControls = input.maxControls ?? DEFAULT_MAX_CONTROLS;
  const seed = input.seed ?? DEFAULT_SEED;
  assertPositiveInteger(trailingWindowBlocks, "trailingWindowBlocks");
  assertNonNegativeInteger(maxControls, "maxControls");

  const caches = readCompleteCaches(cacheDirectory);
  const candidateAddresses = [...new Set(caches.map((cache) => cache.address.toLowerCase()))].sort();
  const source = new DatabaseSync(databasePath, { readOnly: true });
  const temporaryOutputPath = `${outputDatabasePath}.tmp`;
  mkdirSync(dirname(outputDatabasePath), { recursive: true });
  rmSync(temporaryOutputPath, { force: true });
  const output = new DatabaseSync(temporaryOutputPath);
  let report: SearcherControlsReport;
  try {
    initializeSourceTransactions(source, caches);
    initializeOutput(output);
    const choices = readChoiceEvents(source);
    report = materializeChoices({
      source,
      output,
      choices,
      trailingWindowBlocks,
      maxControls,
      seed,
      sourceMetadata: {
        databasePath,
        cacheDirectory,
        cacheCount: caches.length,
        candidateAddresses,
        successfulTransactions: countSuccessfulOriginTransactions(caches),
      },
      outputDatabasePath,
    });
  } catch (error) {
    output.close();
    source.close();
    rmSync(temporaryOutputPath, { force: true });
    throw error;
  }
  output.close();
  source.close();
  renameSync(temporaryOutputPath, outputDatabasePath);
  if (input.outputReportPath !== undefined) writeJsonAtomic(resolve(input.outputReportPath), report);
  return report;
}

function readCompleteCaches(directory: string): readonly TransactionCache[] {
  const paths = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => resolve(directory, entry.name))
    .sort();
  if (paths.length === 0) throw new Error(`No transaction-cache JSON files found under ${directory}`);
  return paths.map((path) => {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<TransactionCache>;
    if (value.completed !== true || typeof value.address !== "string" || !Array.isArray(value.transactions)) {
      throw new Error(`Transaction cache must be complete and well formed: ${path}`);
    }
    for (const transaction of value.transactions) {
      if (typeof transaction.hash !== "string" || !Number.isSafeInteger(transaction.blockNumber)
        || typeof transaction.from !== "string" || typeof transaction.successful !== "boolean") {
        throw new Error(`Invalid transaction in cache: ${path}`);
      }
    }
    return value as TransactionCache;
  });
}

function countSuccessfulOriginTransactions(caches: readonly TransactionCache[]): number {
  const hashes = new Set<string>();
  for (const cache of caches) {
    const address = cache.address.toLowerCase();
    for (const transaction of cache.transactions) {
      if (transaction.successful && transaction.from.toLowerCase() === address) {
        hashes.add(`${address}:${transaction.hash.toLowerCase()}`);
      }
    }
  }
  return hashes.size;
}

function initializeSourceTransactions(source: DatabaseSync, caches: readonly TransactionCache[]): void {
  source.exec(`
    CREATE TEMP TABLE candidate_origin_transactions (
      candidate_address TEXT NOT NULL,
      transaction_hash TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      PRIMARY KEY(candidate_address, transaction_hash)
    ) WITHOUT ROWID;
  `);
  const insert = source.prepare(`
    INSERT OR IGNORE INTO candidate_origin_transactions(candidate_address, transaction_hash, block_number)
    VALUES (?, ?, ?)
  `);
  source.exec("BEGIN");
  try {
    for (const cache of caches) {
      const address = cache.address.toLowerCase();
      for (const transaction of cache.transactions) {
        if (!transaction.successful || transaction.from.toLowerCase() !== address) continue;
        insert.run(address, transaction.hash.toLowerCase(), transaction.blockNumber);
      }
    }
    source.exec("COMMIT");
  } catch (error) {
    source.exec("ROLLBACK");
    throw error;
  }
}

function readChoiceEvents(source: DatabaseSync): readonly MutableChoiceEvent[] {
  const rows = source.prepare(`
    SELECT tx.candidate_address, s.token_address, s.pool_address, s.amm_version,
      p.created_block, s.block_number, s.transaction_index, s.log_index, s.transaction_hash
    FROM candidate_origin_transactions tx
    JOIN swaps s ON s.transaction_hash = tx.transaction_hash AND s.block_number = tx.block_number
    JOIN pools p ON p.pool_address = s.pool_address
    WHERE s.side = 'buy'
    ORDER BY s.block_number, s.transaction_index, s.transaction_hash, tx.candidate_address,
      s.token_address, s.log_index, s.pool_address
  `).all() as unknown as EntrySwapRow[];
  const choices = new Map<string, MutableChoiceEvent>();
  for (const row of rows) {
    const key = `${row.candidate_address.toLowerCase()}:${row.transaction_hash.toLowerCase()}:${row.token_address.toLowerCase()}`;
    const existing = choices.get(key);
    if (existing === undefined) {
      choices.set(key, {
        candidateAddress: row.candidate_address.toLowerCase(),
        tokenAddress: row.token_address.toLowerCase(),
        transactionHash: row.transaction_hash.toLowerCase(),
        entryBlock: row.block_number,
        entryTransactionIndex: row.transaction_index,
        selectedSwaps: [row],
      });
    } else {
      existing.selectedSwaps.push(row);
    }
  }
  return [...choices.values()];
}

function initializeOutput(output: DatabaseSync): void {
  output.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE choice_events (
      event_id TEXT PRIMARY KEY,
      candidate_address TEXT NOT NULL,
      transaction_hash TEXT NOT NULL,
      entry_block INTEGER NOT NULL,
      entry_transaction_index INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      selected_pool_address TEXT NOT NULL,
      selected_amm_version TEXT NOT NULL CHECK (selected_amm_version IN ('v2', 'v3')),
      selected_route_resolution TEXT NOT NULL,
      selected_pool_count INTEGER NOT NULL,
      status TEXT NOT NULL,
      selected_created_block INTEGER NOT NULL,
      selected_prior_swaps_total INTEGER NOT NULL,
      selected_last_swap_block INTEGER,
      trailing_window_blocks INTEGER NOT NULL,
      eligible_pool_count INTEGER NOT NULL,
      eligible_token_count INTEGER NOT NULL,
      sampled_control_count INTEGER NOT NULL,
      liquidity_status TEXT NOT NULL,
      executability_status TEXT NOT NULL,
      fee_tier_status TEXT NOT NULL,
      creation_transaction_ordering_status TEXT NOT NULL
    ) STRICT;
    CREATE TABLE choice_members (
      event_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('selected', 'skipped_control')),
      ordinal INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      created_block INTEGER NOT NULL,
      prior_swaps_window INTEGER NOT NULL,
      prior_buys_window INTEGER NOT NULL,
      prior_sells_window INTEGER NOT NULL,
      prior_event_recipients_window INTEGER NOT NULL,
      last_swap_block INTEGER,
      inclusion_status TEXT NOT NULL,
      sample_score TEXT,
      liquidity_status TEXT NOT NULL,
      executability_status TEXT NOT NULL,
      fee_tier_status TEXT NOT NULL,
      creation_transaction_ordering_status TEXT NOT NULL,
      PRIMARY KEY(event_id, role, ordinal),
      FOREIGN KEY(event_id) REFERENCES choice_events(event_id)
    ) STRICT;
    CREATE TABLE choice_exclusions (
      event_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      excluded_count INTEGER NOT NULL,
      PRIMARY KEY(event_id, reason),
      FOREIGN KEY(event_id) REFERENCES choice_events(event_id)
    ) STRICT;
    CREATE INDEX choice_events_candidate_block_idx ON choice_events(candidate_address, entry_block);
    CREATE INDEX choice_members_pool_idx ON choice_members(pool_address, event_id);
  `);
}

function materializeChoices(input: {
  readonly source: DatabaseSync;
  readonly output: DatabaseSync;
  readonly choices: readonly MutableChoiceEvent[];
  readonly trailingWindowBlocks: number;
  readonly maxControls: number;
  readonly seed: string;
  readonly sourceMetadata: {
    readonly databasePath: string;
    readonly cacheDirectory: string;
    readonly cacheCount: number;
    readonly candidateAddresses: readonly string[];
    readonly successfulTransactions: number;
  };
  readonly outputDatabasePath: string;
}): SearcherControlsReport {
  const opportunity = input.source.prepare(`
    SELECT s.pool_address, p.token_address, p.amm_version, p.created_block,
      COUNT(*) AS prior_swaps_window,
      SUM(CASE WHEN s.side = 'buy' THEN 1 ELSE 0 END) AS prior_buys_window,
      SUM(CASE WHEN s.side = 'sell' THEN 1 ELSE 0 END) AS prior_sells_window,
      COUNT(DISTINCT s.event_recipient) AS prior_event_recipients_window,
      MAX(s.block_number) AS last_swap_block
    FROM swaps s JOIN pools p ON p.pool_address = s.pool_address
    WHERE s.block_number >= ? AND s.block_number < ? AND p.created_block < ?
    GROUP BY s.pool_address, p.token_address, p.amm_version, p.created_block
    ORDER BY p.token_address, s.pool_address
  `);
  const selectedPrior = input.source.prepare(`
    SELECT COUNT(*) AS prior_swaps, MAX(block_number) AS last_swap_block
    FROM swaps WHERE pool_address = ? AND block_number < ?
  `);
  const insertEvent = input.output.prepare(`
    INSERT INTO choice_events (
      event_id, candidate_address, transaction_hash, entry_block, entry_transaction_index,
      token_address, selected_pool_address, selected_amm_version, selected_route_resolution,
      selected_pool_count, status, selected_created_block, selected_prior_swaps_total,
      selected_last_swap_block, trailing_window_blocks, eligible_pool_count, eligible_token_count,
      sampled_control_count, liquidity_status, executability_status, fee_tier_status,
      creation_transaction_ordering_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMember = input.output.prepare(`
    INSERT INTO choice_members (
      event_id, role, ordinal, token_address, pool_address, amm_version, created_block,
      prior_swaps_window, prior_buys_window, prior_sells_window,
      prior_event_recipients_window, last_swap_block, inclusion_status, sample_score,
      liquidity_status, executability_status, fee_tier_status, creation_transaction_ordering_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertExclusion = input.output.prepare("INSERT INTO choice_exclusions VALUES (?, ?, ?)");
  const statuses = { flow: 0, launch: 0, inactive: 0 };
  const byCandidate = new Map<string, { choiceEvents: number; flowConfirmationEvents: number; unsupportedEvents: number; sampledControls: number }>();
  let ambiguous = 0;
  let eventsWithControls = 0;
  let sampledControls = 0;
  let eligiblePoolsTotal = 0;
  let eligibleTokensTotal = 0;
  let duplicateRoutesTotal = 0;
  let selectedTokenRoutesTotal = 0;
  let sampleCapTotal = 0;
  let cachedBlock: number | null = null;
  let cachedPools: readonly OpportunityPoolState[] = [];

  input.output.exec("BEGIN");
  try {
    for (const choice of input.choices) {
      if (cachedBlock !== choice.entryBlock) {
        const startBlock = Math.max(0, choice.entryBlock - input.trailingWindowBlocks);
        cachedPools = (opportunity.all(startBlock, choice.entryBlock, choice.entryBlock) as unknown as OpportunityRow[])
          .map(poolState);
        cachedBlock = choice.entryBlock;
      }
      const selected = [...choice.selectedSwaps].sort((left, right) =>
        left.log_index - right.log_index || left.pool_address.localeCompare(right.pool_address))[0]!;
      const selectedPools = new Set(choice.selectedSwaps.map((row) => row.pool_address.toLowerCase()));
      const selectedRouteResolution = selectedPools.size === 1 ? "single_pool" : "ambiguous_first_log_pool";
      if (selectedPools.size > 1) ambiguous += 1;
      const eventId = `${choice.candidateAddress}:${choice.transactionHash}:${choice.tokenAddress}`;
      const selectedWindow = cachedPools.find((pool) => pool.poolAddress.toLowerCase() === selected.pool_address.toLowerCase());
      const prior = selectedPrior.get(selected.pool_address, choice.entryBlock) as unknown as PriorCountRow;
      const priorSwaps = Number(prior.prior_swaps);
      const status = priorSwaps === 0 || selected.created_block >= choice.entryBlock
        ? "unsupported_launch_zero_prior_state"
        : selectedWindow === undefined
          ? "unsupported_selected_pool_inactive"
          : "flow_confirmation";
      if (status === "flow_confirmation") statuses.flow += 1;
      else if (status === "unsupported_selected_pool_inactive") statuses.inactive += 1;
      else statuses.launch += 1;

      const eligiblePools = status === "flow_confirmation" ? cachedPools : [];
      const withoutSelectedToken = eligiblePools.filter((pool) => pool.tokenAddress.toLowerCase() !== choice.tokenAddress);
      const selectedTokenRoutes = eligiblePools.length - withoutSelectedToken.length;
      const deduplicated = deduplicateTokenRoutes(withoutSelectedToken);
      const duplicateRoutes = withoutSelectedToken.length - deduplicated.length;
      const controls = sampleSkippedControls({ eventId, pools: deduplicated, maxControls: input.maxControls, seed: input.seed });
      const excludedByCap = deduplicated.length - controls.length;
      const selectedState: OpportunityPoolState = selectedWindow ?? {
        poolAddress: selected.pool_address,
        tokenAddress: selected.token_address,
        ammVersion: selected.amm_version,
        createdBlock: selected.created_block,
        priorSwapsWindow: 0,
        priorBuysWindow: 0,
        priorSellsWindow: 0,
        priorEventRecipientsWindow: 0,
        lastSwapBlock: prior.last_swap_block ?? choice.entryBlock,
      };

      insertEvent.run(
        eventId, choice.candidateAddress, choice.transactionHash, choice.entryBlock, choice.entryTransactionIndex,
        choice.tokenAddress, selected.pool_address, selected.amm_version, selectedRouteResolution, selectedPools.size,
        status, selected.created_block, priorSwaps, prior.last_swap_block, input.trailingWindowBlocks,
        eligiblePools.length, deduplicated.length, controls.length, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE,
      );
      insertMember.run(
        eventId, "selected", 0, selectedState.tokenAddress, selectedState.poolAddress, selectedState.ammVersion,
        selectedState.createdBlock, selectedState.priorSwapsWindow, selectedState.priorBuysWindow,
        selectedState.priorSellsWindow, selectedState.priorEventRecipientsWindow,
        prior.last_swap_block, status, null, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE,
      );
      for (const [index, control] of controls.entries()) {
        insertMember.run(
          eventId, "skipped_control", index + 1, control.tokenAddress, control.poolAddress, control.ammVersion,
          control.createdBlock, control.priorSwapsWindow, control.priorBuysWindow, control.priorSellsWindow,
          control.priorEventRecipientsWindow, control.lastSwapBlock, "sampled_activity_control", control.sampleScore,
          UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE,
        );
      }
      const exclusions = [
        ["duplicate_token_route", duplicateRoutes],
        ["selected_token_route", selectedTokenRoutes],
        ["deterministic_sample_cap", excludedByCap],
        ["unsupported_launch_or_zero_prior_state", status.startsWith("unsupported_launch") ? 1 : 0],
        ["unsupported_selected_pool_inactive", status === "unsupported_selected_pool_inactive" ? 1 : 0],
      ] as const;
      for (const [reason, count] of exclusions) if (count > 0) insertExclusion.run(eventId, reason, count);

      eligiblePoolsTotal += eligiblePools.length;
      eligibleTokensTotal += deduplicated.length;
      duplicateRoutesTotal += duplicateRoutes;
      selectedTokenRoutesTotal += selectedTokenRoutes;
      sampleCapTotal += excludedByCap;
      sampledControls += controls.length;
      if (controls.length > 0) eventsWithControls += 1;
      const candidate = byCandidate.get(choice.candidateAddress) ?? {
        choiceEvents: 0,
        flowConfirmationEvents: 0,
        unsupportedEvents: 0,
        sampledControls: 0,
      };
      candidate.choiceEvents += 1;
      if (status === "flow_confirmation") candidate.flowConfirmationEvents += 1;
      else candidate.unsupportedEvents += 1;
      candidate.sampledControls += controls.length;
      byCandidate.set(choice.candidateAddress, candidate);
    }
    const generatedAt = Date.now();
    const report: SearcherControlsReport = {
      schemaVersion: 1,
      generatedAt,
      configuration: {
        trailingWindowBlocks: input.trailingWindowBlocks,
        maxControls: input.maxControls,
        deterministicSeed: input.seed,
      },
      methodology: {
        choiceEvent: "One event per successful candidate-origin transaction and bought token. Multi-pool routes select the earliest indexed buy only for representation and are flagged ambiguous.",
        actorFilter: "Only complete transaction-cache rows marked successful whose from address equals the cache candidate address are joined by exact transaction hash and block.",
        causalCutoff: "Conservative primary state uses swaps through block b-1. The entire entry block, including all logs in the current transaction, is excluded.",
        opportunitySet: `WETH-quoted indexed pools created before entry block b with at least one swap in [b-${input.trailingWindowBlocks}, b-1].`,
        tokenDeduplication: "One activity-based route per token: latest prior swap, then greater trailing swap count, then lowercase pool address. This is not a best-price route claim.",
        controlSampling: `Up to ${input.maxControls} skipped tokens ranked by SHA-256(seed, event, token, pool); selected-token routes are excluded.`,
      },
      limitations: [
        "The activity index has no as-of liquidity or fixed-notional executability. Included controls are activity controls, not proven tradable alternatives.",
        "Fee tier is not stored in searcher-activity.sqlite, so fee-tier matching is unavailable.",
        "Pool creation transaction position is unavailable. Pools created in the entry block are unsupported rather than ordered within the block.",
        "Launch and zero-prior-swap entries are unsupported because pre-swap initialization and liquidity state are absent.",
        "event_recipient breadth is routing-recipient breadth, not verified economic-actor breadth.",
        "The source index covers finite per-pool history; activity outside indexed windows is not observed.",
      ],
      source: {
        databasePath: input.sourceMetadata.databasePath,
        transactionCacheDirectory: input.sourceMetadata.cacheDirectory,
        completeTransactionCaches: input.sourceMetadata.cacheCount,
        candidateAddresses: input.sourceMetadata.candidateAddresses,
        successfulCandidateOriginTransactions: input.sourceMetadata.successfulTransactions,
      },
      outputDatabasePath: input.outputDatabasePath,
      summary: {
        choiceEvents: input.choices.length,
        flowConfirmationEvents: statuses.flow,
        unsupportedLaunchEvents: statuses.launch,
        unsupportedInactiveEvents: statuses.inactive,
        ambiguousSelectedRouteEvents: ambiguous,
        eventsWithControls,
        sampledControls,
        eligiblePoolsAcrossEvents: eligiblePoolsTotal,
        eligibleTokensAcrossEvents: eligibleTokensTotal,
        excludedDuplicateRoutes: duplicateRoutesTotal,
        excludedSelectedTokenRoutes: selectedTokenRoutesTotal,
        excludedBySampleCap: sampleCapTotal,
      },
      byCandidate: [...byCandidate.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([address, value]) => ({ address, ...value })),
    };
    const metadata = input.output.prepare("INSERT INTO build_metadata(key, value_json) VALUES (?, ?)");
    metadata.run("report", JSON.stringify(report));
    input.output.exec("COMMIT");
    return report;
  } catch (error) {
    input.output.exec("ROLLBACK");
    throw error;
  }
}

function poolState(row: OpportunityRow): OpportunityPoolState {
  return {
    poolAddress: row.pool_address.toLowerCase(),
    tokenAddress: row.token_address.toLowerCase(),
    ammVersion: row.amm_version,
    createdBlock: row.created_block,
    priorSwapsWindow: Number(row.prior_swaps_window),
    priorBuysWindow: Number(row.prior_buys_window),
    priorSellsWindow: Number(row.prior_sells_window),
    priorEventRecipientsWindow: Number(row.prior_event_recipients_window),
    lastSwapBlock: Number(row.last_swap_block),
  };
}

function assertPositiveInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${field} must be a positive safe integer`);
}

function assertNonNegativeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${field} must be a non-negative safe integer`);
}

export function main(): void {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const transactionCacheDirectory = process.argv[3] ?? "data/research/searcher-pnl-cache";
  const outputDatabasePath = process.argv[4] ?? "data/research/searcher-controls.sqlite";
  const outputReportPath = process.argv[5] ?? "data/research/searcher-controls-report.json";
  const trailingWindowBlocks = Number(process.argv[6] ?? DEFAULT_WINDOW);
  const maxControls = Number(process.argv[7] ?? DEFAULT_MAX_CONTROLS);
  const report = buildSearcherControls({
    databasePath,
    transactionCacheDirectory,
    outputDatabasePath,
    outputReportPath,
    trailingWindowBlocks,
    maxControls,
  });
  console.log(JSON.stringify({ outputDatabasePath: report.outputDatabasePath, summary: report.summary }, null, 2));
}

if (process.argv[1]?.endsWith("/research/build-searcher-controls.js")) main();
