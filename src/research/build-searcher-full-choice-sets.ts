import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";

const DEFAULT_TRAILING_WINDOW_BLOCKS = 600;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;

interface ChoiceEventRow {
  readonly event_id: string;
  readonly candidate_address: string;
  readonly transaction_hash: string;
  readonly entry_block: number;
  readonly entry_transaction_index: number;
  readonly token_address: string;
  readonly selected_pool_address: string;
  readonly selected_amm_version: "v2" | "v3";
  readonly selected_route_resolution: string;
  readonly selected_pool_count: number;
  readonly trailing_window_blocks: number;
  readonly eligible_pool_count: number;
  readonly eligible_token_count: number;
}

interface OpportunityRow {
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: "v2" | "v3";
  readonly created_block: number;
  readonly prior_swaps: number;
  readonly prior_buys: number;
  readonly prior_sells: number;
  readonly distinct_prior_recipients: number;
  readonly last_swap_block: number;
}

export interface FullChoiceSetMember {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly distinctPriorRecipients: number;
  readonly lastSwapBlock: number;
}

interface SourceSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
  readonly identity: string;
  readonly walIdentity: string | null;
}

export interface SearcherFullChoiceSetsReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly configuration: {
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
    readonly actorFilterApplied: true;
  };
  readonly methodology: {
    readonly trainingEpochs: string;
    readonly causalCutoff: string;
    readonly opportunitySet: string;
    readonly tokenDeduplication: string;
    readonly selectedLabel: string;
    readonly countValidation: string;
  };
  readonly limitations: readonly string[];
  readonly sources: {
    readonly activityDatabase: {
      readonly path: string;
      readonly sha256: string;
      readonly walSha256: string | null;
    };
    readonly controlsDatabase: {
      readonly path: string;
      readonly sha256: string;
      readonly walSha256: string | null;
    };
    readonly stabilityCheck: "file_identity_and_sqlite_data_version_before_after";
  };
  readonly outputDatabasePath: string;
  readonly summary: {
    readonly epochs: number;
    readonly choiceSetMembers: number;
    readonly selectedMembers: number;
    readonly skippedMembers: number;
    readonly rawEligiblePools: number;
    readonly duplicateSkippedTokenRoutesRemoved: number;
    readonly earliestDecisionBlock: number | null;
    readonly latestDecisionBlock: number | null;
  };
}

export interface BuildSearcherFullChoiceSetsInput {
  readonly activityDatabasePath: string;
  readonly controlsDatabasePath: string;
  readonly actorAddress: string;
  readonly developmentEndBlock: number;
  readonly trailingWindowBlocks?: number;
  readonly outputDatabasePath: string;
  readonly outputReportPath: string;
}

/**
 * Builds actor-labeled development choice sets from causal public activity only.
 * It performs no RPC, wallet, transaction, outcome, or return operations.
 */
export function buildSearcherFullChoiceSets(
  input: BuildSearcherFullChoiceSetsInput,
): SearcherFullChoiceSetsReport {
  const activityPath = resolve(input.activityDatabasePath);
  const controlsPath = resolve(input.controlsDatabasePath);
  const outputPath = resolve(input.outputDatabasePath);
  const reportPath = resolve(input.outputReportPath);
  const actorAddress = normalizeAddress(input.actorAddress, "actorAddress");
  const trailingWindowBlocks = input.trailingWindowBlocks ?? DEFAULT_TRAILING_WINDOW_BLOCKS;
  assertNonNegativeSafeInteger(input.developmentEndBlock, "developmentEndBlock");
  assertPositiveSafeInteger(trailingWindowBlocks, "trailingWindowBlocks");
  assertDistinctArtifacts([activityPath, controlsPath], [outputPath, reportPath]);

  const activitySnapshot = snapshotSource(activityPath);
  const controlsSnapshot = snapshotSource(controlsPath);
  const temporaryOutputPath = `${outputPath}.tmp-${process.pid}`;
  mkdirSync(dirname(outputPath), { recursive: true });
  rmSync(temporaryOutputPath, { force: true });

  const activity = new DatabaseSync(activityPath, { readOnly: true });
  const controls = new DatabaseSync(controlsPath, { readOnly: true });
  const output = new DatabaseSync(temporaryOutputPath);
  let report: SearcherFullChoiceSetsReport;
  try {
    activity.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -262144;");
    controls.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateSourceSchemas(activity, controls);
    const activityDataVersion = sqliteDataVersion(activity);
    const controlsDataVersion = sqliteDataVersion(controls);
    initializeOutput(output);
    report = materialize({
      activity,
      controls,
      output,
      actorAddress,
      developmentEndBlock: input.developmentEndBlock,
      trailingWindowBlocks,
      activitySnapshot,
      controlsSnapshot,
      outputPath,
    });
    if (sqliteDataVersion(activity) !== activityDataVersion
      || sqliteDataVersion(controls) !== controlsDataVersion) {
      throw new Error("Source SQLite database changed while full choice sets were being built");
    }
  } catch (error) {
    output.close();
    controls.close();
    activity.close();
    rmSync(temporaryOutputPath, { force: true });
    throw error;
  }
  output.close();
  controls.close();
  activity.close();

  assertSourceStable(activitySnapshot);
  assertSourceStable(controlsSnapshot);
  renameSync(temporaryOutputPath, outputPath);
  writeJsonAtomic(reportPath, report);
  return report;
}

function materialize(input: {
  readonly activity: DatabaseSync;
  readonly controls: DatabaseSync;
  readonly output: DatabaseSync;
  readonly actorAddress: string;
  readonly developmentEndBlock: number;
  readonly trailingWindowBlocks: number;
  readonly activitySnapshot: SourceSnapshot;
  readonly controlsSnapshot: SourceSnapshot;
  readonly outputPath: string;
}): SearcherFullChoiceSetsReport {
  const events = input.controls.prepare(`
    SELECT event_id, candidate_address, transaction_hash, entry_block,
      entry_transaction_index, token_address, selected_pool_address,
      selected_amm_version, selected_route_resolution, selected_pool_count,
      trailing_window_blocks, eligible_pool_count, eligible_token_count
    FROM choice_events
    WHERE lower(candidate_address) = ?
      AND entry_block <= ?
      AND status = 'flow_confirmation'
      AND selected_route_resolution = 'single_pool'
      AND selected_pool_count = 1
    ORDER BY entry_block, entry_transaction_index, event_id
  `).all(input.actorAddress, input.developmentEndBlock) as unknown as ChoiceEventRow[];
  if (events.length === 0) {
    throw new Error("No eligible actor development choice events matched the requested boundary");
  }

  const opportunity = input.activity.prepare(`
    SELECT s.pool_address, p.token_address, p.amm_version, p.created_block,
      COUNT(*) AS prior_swaps,
      SUM(CASE WHEN s.side = 'buy' THEN 1 ELSE 0 END) AS prior_buys,
      SUM(CASE WHEN s.side = 'sell' THEN 1 ELSE 0 END) AS prior_sells,
      COUNT(DISTINCT lower(s.event_recipient)) AS distinct_prior_recipients,
      MAX(s.block_number) AS last_swap_block
    FROM swaps s
    JOIN pools p ON p.pool_address = s.pool_address
    WHERE s.block_number >= ? AND s.block_number < ? AND p.created_block < ?
    GROUP BY s.pool_address, p.token_address, p.amm_version, p.created_block
    ORDER BY lower(p.token_address), lower(s.pool_address)
  `);
  const insertMember = input.output.prepare(`
    INSERT INTO choice_set_members (
      epoch_id, decision_block, pool_address, token_address, amm_version,
      created_block, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks, selected_label
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertProvenance = input.output.prepare(`
    INSERT INTO epoch_label_provenance (
      epoch_id, source_event_id, actor_address, transaction_hash,
      transaction_index, selected_token_address, selected_pool_address,
      controls_eligible_pool_count, controls_eligible_token_count,
      rebuilt_skipped_token_count, full_choice_set_token_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let choiceSetMembers = 0;
  let rawEligiblePools = 0;
  let duplicateRoutesRemoved = 0;
  let cachedBlock: number | null = null;
  let cachedPools: readonly FullChoiceSetMember[] = [];
  input.output.exec("BEGIN");
  try {
    for (const [eventIndex, event] of events.entries()) {
      validateChoiceEvent(event, input.trailingWindowBlocks);
      if (cachedBlock !== event.entry_block) {
        const startBlock = Math.max(0, event.entry_block - input.trailingWindowBlocks);
        cachedPools = (opportunity.all(startBlock, event.entry_block, event.entry_block) as unknown as OpportunityRow[])
          .map(parseOpportunityRow);
        cachedBlock = event.entry_block;
      }
      if (cachedPools.length !== event.eligible_pool_count) {
        throw new Error(`Eligible pool count mismatch for ${event.event_id}: controls=${event.eligible_pool_count}, rebuilt=${cachedPools.length}`);
      }

      const selectedToken = event.token_address.toLowerCase();
      const selectedPoolAddress = event.selected_pool_address.toLowerCase();
      const selectedPool = cachedPools.find((pool) => pool.poolAddress === selectedPoolAddress);
      if (selectedPool === undefined || selectedPool.tokenAddress !== selectedToken
        || selectedPool.ammVersion !== event.selected_amm_version) {
        throw new Error(`Selected route is absent or inconsistent in causal opportunity set for ${event.event_id}`);
      }
      const skippedRoutes = cachedPools.filter((pool) => pool.tokenAddress !== selectedToken);
      const skipped = deduplicateFullChoiceSetRoutes(skippedRoutes);
      if (skipped.length !== event.eligible_token_count) {
        throw new Error(`Eligible token count mismatch for ${event.event_id}: controls=${event.eligible_token_count}, rebuilt=${skipped.length}`);
      }
      const members = [selectedPool, ...skipped].sort(compareMember);
      const epochId = `epoch-${String(eventIndex + 1).padStart(8, "0")}`;
      insertProvenance.run(
        epochId,
        event.event_id,
        event.candidate_address.toLowerCase(),
        event.transaction_hash.toLowerCase(),
        event.entry_transaction_index,
        selectedToken,
        selectedPoolAddress,
        event.eligible_pool_count,
        event.eligible_token_count,
        skipped.length,
        members.length,
      );
      let selectedLabels = 0;
      for (const member of members) {
        const selectedLabel = member.poolAddress === selectedPoolAddress ? 1 : 0;
        selectedLabels += selectedLabel;
        const poolAgeBlocks = event.entry_block - member.createdBlock;
        const recencyBlocks = event.entry_block - member.lastSwapBlock;
        if (poolAgeBlocks <= 0 || recencyBlocks <= 0 || member.priorSwaps <= 0) {
          throw new Error(`Invalid causal member state for ${event.event_id}/${member.poolAddress}`);
        }
        insertMember.run(
          epochId,
          event.entry_block,
          member.poolAddress,
          member.tokenAddress,
          member.ammVersion,
          member.createdBlock,
          member.priorSwaps,
          member.priorBuys,
          member.priorSells,
          member.distinctPriorRecipients,
          member.lastSwapBlock,
          poolAgeBlocks,
          Math.floor(member.priorBuys * 10_000 / member.priorSwaps),
          recencyBlocks,
          selectedLabel,
        );
      }
      if (selectedLabels !== 1) throw new Error(`Epoch ${event.event_id} did not produce exactly one selected label`);
      choiceSetMembers += members.length;
      rawEligiblePools += cachedPools.length;
      duplicateRoutesRemoved += skippedRoutes.length - skipped.length;
    }

    const generatedAt = Date.now();
    const report: SearcherFullChoiceSetsReport = {
      schemaVersion: 1,
      generatedAt,
      configuration: {
        developmentEndBlock: input.developmentEndBlock,
        trailingWindowBlocks: input.trailingWindowBlocks,
        actorFilterApplied: true,
      },
      methodology: {
        trainingEpochs: "Eligible epochs are actor-labeled development choice_events with flow_confirmation status, one unambiguous selected pool, and entry block at or before the frozen development boundary.",
        causalCutoff: "All activity features stop at block b-1. Every swap in decision block b, including the actor transaction, is excluded.",
        opportunitySet: `All indexed quote pools created before b with at least one swap in [b-${input.trailingWindowBlocks}, b-1]. No sampled-control cap is applied.`,
        tokenDeduplication: "The observed selected route represents its token. Every other token keeps the route with latest prior swap, then greatest trailing swap count, then lowercase pool address.",
        selectedLabel: "Exactly one member per epoch is labeled selected. Actor and transaction identifiers exist only in epoch_label_provenance, never in choice_set_members.",
        countValidation: "Rebuilt raw pool count must equal controls eligible_pool_count; rebuilt token-deduplicated skipped count must equal controls eligible_token_count. The full set adds the selected token to that validated skipped universe.",
      },
      limitations: [
        "Training epochs and labels are conditioned on observed successful actor choices and are not wallet-independent evaluation epochs.",
        "The activity index has no as-of liquidity, route quality, fee tier, risk state, or fixed-notional executability.",
        "Distinct event recipients measure routing-recipient breadth, not verified economic participants.",
        "Finite source indexing can omit activity outside the collected pool histories.",
        "This artifact contains no outcomes, returns, PnL, future features, model fitting, or evaluation scheduling.",
      ],
      sources: {
        activityDatabase: sourceReport(input.activitySnapshot),
        controlsDatabase: sourceReport(input.controlsSnapshot),
        stabilityCheck: "file_identity_and_sqlite_data_version_before_after",
      },
      outputDatabasePath: input.outputPath,
      summary: {
        epochs: events.length,
        choiceSetMembers,
        selectedMembers: events.length,
        skippedMembers: choiceSetMembers - events.length,
        rawEligiblePools,
        duplicateSkippedTokenRoutesRemoved: duplicateRoutesRemoved,
        earliestDecisionBlock: events[0]?.entry_block ?? null,
        latestDecisionBlock: events.at(-1)?.entry_block ?? null,
      },
    };
    input.output.prepare("INSERT INTO build_metadata(key, value_json) VALUES ('report', ?)").run(JSON.stringify(report));
    input.output.exec("COMMIT");
    return report;
  } catch (error) {
    input.output.exec("ROLLBACK");
    throw error;
  }
}

/** Matches the controls builder's deterministic one-route-per-skipped-token rule. */
export function deduplicateFullChoiceSetRoutes(
  pools: readonly FullChoiceSetMember[],
): readonly FullChoiceSetMember[] {
  const ordered = [...pools].sort((left, right) =>
    left.tokenAddress.localeCompare(right.tokenAddress)
    || right.lastSwapBlock - left.lastSwapBlock
    || right.priorSwaps - left.priorSwaps
    || left.poolAddress.localeCompare(right.poolAddress));
  const result: FullChoiceSetMember[] = [];
  let previousToken: string | null = null;
  for (const pool of ordered) {
    if (pool.tokenAddress === previousToken) continue;
    result.push(pool);
    previousToken = pool.tokenAddress;
  }
  return result;
}

function initializeOutput(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE epoch_label_provenance (
      epoch_id TEXT PRIMARY KEY,
      source_event_id TEXT NOT NULL UNIQUE,
      actor_address TEXT NOT NULL,
      transaction_hash TEXT NOT NULL,
      transaction_index INTEGER NOT NULL,
      selected_token_address TEXT NOT NULL,
      selected_pool_address TEXT NOT NULL,
      controls_eligible_pool_count INTEGER NOT NULL,
      controls_eligible_token_count INTEGER NOT NULL,
      rebuilt_skipped_token_count INTEGER NOT NULL,
      full_choice_set_token_count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE choice_set_members (
      epoch_id TEXT NOT NULL,
      decision_block INTEGER NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      created_block INTEGER NOT NULL,
      prior_swaps INTEGER NOT NULL,
      prior_buys INTEGER NOT NULL,
      prior_sells INTEGER NOT NULL,
      distinct_prior_recipients INTEGER NOT NULL,
      last_swap_block INTEGER NOT NULL,
      pool_age_blocks INTEGER NOT NULL,
      buy_share_bps INTEGER NOT NULL CHECK (buy_share_bps BETWEEN 0 AND 10000),
      recency_blocks INTEGER NOT NULL,
      selected_label INTEGER NOT NULL CHECK (selected_label IN (0, 1)),
      PRIMARY KEY(epoch_id, token_address),
      FOREIGN KEY(epoch_id) REFERENCES epoch_label_provenance(epoch_id)
    ) STRICT;
    CREATE INDEX choice_set_members_decision_idx
      ON choice_set_members(decision_block, epoch_id, token_address);
    CREATE INDEX choice_set_members_pool_idx
      ON choice_set_members(pool_address, decision_block);
  `);
}

function parseOpportunityRow(row: OpportunityRow): FullChoiceSetMember {
  const member: FullChoiceSetMember = {
    poolAddress: row.pool_address.toLowerCase(),
    tokenAddress: row.token_address.toLowerCase(),
    ammVersion: row.amm_version,
    createdBlock: Number(row.created_block),
    priorSwaps: Number(row.prior_swaps),
    priorBuys: Number(row.prior_buys),
    priorSells: Number(row.prior_sells),
    distinctPriorRecipients: Number(row.distinct_prior_recipients),
    lastSwapBlock: Number(row.last_swap_block),
  };
  for (const [field, value] of Object.entries({
    createdBlock: member.createdBlock,
    priorSwaps: member.priorSwaps,
    priorBuys: member.priorBuys,
    priorSells: member.priorSells,
    distinctPriorRecipients: member.distinctPriorRecipients,
    lastSwapBlock: member.lastSwapBlock,
  })) assertNonNegativeSafeInteger(value, field);
  if (member.priorBuys + member.priorSells > member.priorSwaps) {
    throw new Error(`Buy/sell counts exceed swaps for ${member.poolAddress}`);
  }
  return member;
}

function validateChoiceEvent(event: ChoiceEventRow, trailingWindowBlocks: number): void {
  if (event.trailing_window_blocks !== trailingWindowBlocks) {
    throw new Error(`Trailing window mismatch for ${event.event_id}: controls=${event.trailing_window_blocks}, requested=${trailingWindowBlocks}`);
  }
  normalizeAddress(event.candidate_address, `${event.event_id}.candidate_address`);
  normalizeAddress(event.token_address, `${event.event_id}.token_address`);
  normalizeAddress(event.selected_pool_address, `${event.event_id}.selected_pool_address`);
  if (!/^0x[0-9a-fA-F]{64}$/u.test(event.transaction_hash)) {
    throw new TypeError(`Invalid transaction hash for ${event.event_id}`);
  }
  assertNonNegativeSafeInteger(event.entry_block, `${event.event_id}.entry_block`);
  assertNonNegativeSafeInteger(event.entry_transaction_index, `${event.event_id}.entry_transaction_index`);
  assertNonNegativeSafeInteger(event.eligible_pool_count, `${event.event_id}.eligible_pool_count`);
  assertNonNegativeSafeInteger(event.eligible_token_count, `${event.event_id}.eligible_token_count`);
}

function validateSourceSchemas(activity: DatabaseSync, controls: DatabaseSync): void {
  requireColumns(activity, "pools", ["pool_address", "amm_version", "token_address", "created_block"]);
  requireColumns(activity, "swaps", ["pool_address", "block_number", "event_recipient", "side"]);
  requireColumns(controls, "choice_events", [
    "event_id", "candidate_address", "transaction_hash", "entry_block",
    "entry_transaction_index", "token_address", "selected_pool_address",
    "selected_amm_version", "selected_route_resolution", "selected_pool_count",
    "status", "trailing_window_blocks", "eligible_pool_count", "eligible_token_count",
  ]);
}

function requireColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { readonly name: string }[];
  const columns = new Set(rows.map((row) => row.name));
  for (const column of required) {
    if (!columns.has(column)) throw new Error(`Source schema mismatch: ${table}.${column} is missing`);
  }
}

function snapshotSource(path: string): SourceSnapshot {
  if (!existsSync(path)) throw new Error(`Source database does not exist: ${path}`);
  const walPath = `${path}-wal`;
  return {
    path,
    sha256: sha256FileSync(path),
    walSha256: existsSync(walPath) ? sha256FileSync(walPath) : null,
    identity: statIdentity(path),
    walIdentity: existsSync(walPath) ? statIdentity(walPath) : null,
  };
}

function assertSourceStable(snapshot: SourceSnapshot): void {
  const walPath = `${snapshot.path}-wal`;
  const currentWalIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity || currentWalIdentity !== snapshot.walIdentity) {
    throw new Error(`Source database changed while full choice sets were being built: ${snapshot.path}`);
  }
}

function sourceReport(snapshot: SourceSnapshot): { path: string; sha256: string; walSha256: string | null } {
  return { path: snapshot.path, sha256: snapshot.sha256, walSha256: snapshot.walSha256 };
}

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const allOutputs = new Set(outputs);
  if (allOutputs.size !== outputs.length) throw new Error("Output database and report paths must be distinct");
  for (const output of outputs) {
    for (const source of sources) {
      if (pathsReferToSameFile(source, output)) throw new Error("Outputs may not overwrite or alias source databases");
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(realpathSync(left));
  const rightStat = statSync(realpathSync(right));
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function sha256FileSync(path: string): string {
  const descriptor = openSync(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

function normalizeAddress(value: string, field: string): string {
  if (!ADDRESS.test(value)) throw new TypeError(`${field} must be a 20-byte hex address`);
  return value.toLowerCase();
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${field} must be a positive safe integer`);
}

function assertNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${field} must be a non-negative safe integer`);
}

function compareMember(left: FullChoiceSetMember, right: FullChoiceSetMember): number {
  return left.tokenAddress.localeCompare(right.tokenAddress) || left.poolAddress.localeCompare(right.poolAddress);
}

export function main(): void {
  const [activityDatabasePath, controlsDatabasePath, actorAddress, developmentEndRaw,
    outputDatabasePath, outputReportPath, trailingWindowRaw] = process.argv.slice(2);
  if (activityDatabasePath === undefined || controlsDatabasePath === undefined
    || actorAddress === undefined || developmentEndRaw === undefined
    || outputDatabasePath === undefined || outputReportPath === undefined) {
    throw new Error("Usage: build-searcher-full-choice-sets <searcher-activity.sqlite> <searcher-controls.sqlite> <actor-address> <development-end-block> <output.sqlite> <output-report.json> [trailing-window-blocks]");
  }
  const report = buildSearcherFullChoiceSets({
    activityDatabasePath,
    controlsDatabasePath,
    actorAddress,
    developmentEndBlock: Number(developmentEndRaw),
    ...(trailingWindowRaw === undefined ? {} : { trailingWindowBlocks: Number(trailingWindowRaw) }),
    outputDatabasePath,
    outputReportPath,
  });
  console.log(JSON.stringify({ outputDatabasePath: report.outputDatabasePath, summary: report.summary }, null, 2));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
