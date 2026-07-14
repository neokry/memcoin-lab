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
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_TRAILING_WINDOW_BLOCKS = 600;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const FORBIDDEN_OUTPUT_COLUMN_FRAGMENTS = [
  "actor", "candidate", "transaction", "selected", "label", "outcome", "return", "pnl", "future",
] as const;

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

export interface ExogenousEpochMember {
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

export interface SearcherExogenousEpochsReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly configuration: {
    readonly evaluationStartBlock: number;
    readonly evaluationEndBlock: number;
    readonly cadenceBlocks: number;
    readonly trailingWindowBlocks: number;
    readonly embargoBlocks: number;
    readonly developmentLatestDecisionBlock: number;
  };
  readonly methodology: {
    readonly schedule: string;
    readonly causalCutoff: string;
    readonly opportunitySet: string;
    readonly developmentTokenEmbargo: string;
    readonly tokenDeduplication: string;
    readonly omittedEpochs: string;
  };
  readonly limitations: readonly string[];
  readonly sources: {
    readonly activityDatabase: SourceReport;
    readonly developmentChoiceSetDatabase: SourceReport;
    readonly stabilityCheck: "file_identity_and_sqlite_data_version_before_after";
  };
  readonly outputDatabasePath: string;
  readonly summary: {
    readonly scheduledEpochs: number;
    readonly emittedEpochs: number;
    readonly skippedEpochs: number;
    readonly skippedEpochsByReason: {
      readonly fewerThanTwoEligibleUnseenTokens: number;
    };
    readonly members: number;
    readonly developmentEmbargoTokens: number;
    readonly developmentEmbargoedRoutes: number;
    readonly rawEligiblePoolsAfterEmbargo: number;
    readonly duplicateTokenRoutesRemoved: number;
    readonly earliestScheduledBlock: number;
    readonly latestScheduledBlock: number;
    readonly earliestEmittedBlock: number | null;
    readonly latestEmittedBlock: number | null;
  };
}

interface SourceReport {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
}

export interface BuildSearcherExogenousEpochsInput {
  readonly activityDatabasePath: string;
  readonly developmentChoiceSetDatabasePath: string;
  readonly evaluationStartBlock: number;
  readonly evaluationEndBlock: number;
  readonly cadenceBlocks: number;
  readonly trailingWindowBlocks?: number;
  readonly embargoBlocks: number;
  readonly outputDatabasePath: string;
  readonly outputReportPath: string;
}

/**
 * Builds wallet-independent evaluation epochs from a fixed block schedule.
 * It performs no RPC, wallet, transaction, outcome, or return operations.
 */
export function buildSearcherExogenousEpochs(
  input: BuildSearcherExogenousEpochsInput,
): SearcherExogenousEpochsReport {
  const activityPath = resolve(input.activityDatabasePath);
  const developmentPath = resolve(input.developmentChoiceSetDatabasePath);
  const outputPath = resolve(input.outputDatabasePath);
  const reportPath = resolve(input.outputReportPath);
  const trailingWindowBlocks = input.trailingWindowBlocks ?? DEFAULT_TRAILING_WINDOW_BLOCKS;

  assertNonNegativeSafeInteger(input.evaluationStartBlock, "evaluationStartBlock");
  assertNonNegativeSafeInteger(input.evaluationEndBlock, "evaluationEndBlock");
  assertPositiveSafeInteger(input.cadenceBlocks, "cadenceBlocks");
  assertPositiveSafeInteger(trailingWindowBlocks, "trailingWindowBlocks");
  assertNonNegativeSafeInteger(input.embargoBlocks, "embargoBlocks");
  if (input.evaluationEndBlock < input.evaluationStartBlock) {
    throw new RangeError("evaluationEndBlock must be at or after evaluationStartBlock");
  }
  assertDistinctArtifacts([activityPath, developmentPath], [outputPath, reportPath]);

  const activitySnapshot = snapshotSource(activityPath);
  const developmentSnapshot = snapshotSource(developmentPath);
  const temporaryOutputPath = `${outputPath}.tmp-${process.pid}`;
  const temporaryReportPath = `${reportPath}.tmp-${process.pid}`;
  assertDistinctArtifacts(
    [activityPath, developmentPath],
    [outputPath, reportPath, temporaryOutputPath, temporaryReportPath],
  );
  mkdirSync(dirname(outputPath), { recursive: true });
  mkdirSync(dirname(reportPath), { recursive: true });
  rmSync(temporaryOutputPath, { force: true });
  rmSync(temporaryReportPath, { force: true });

  const activity = new DatabaseSync(activityPath, { readOnly: true });
  const development = new DatabaseSync(developmentPath, { readOnly: true });
  const output = new DatabaseSync(temporaryOutputPath);
  let report: SearcherExogenousEpochsReport;
  try {
    activity.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -262144;");
    development.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateSourceSchemas(activity, development);
    const activityDataVersion = sqliteDataVersion(activity);
    const developmentDataVersion = sqliteDataVersion(development);
    const developmentState = readDevelopmentState(development);
    validateEvaluationBoundary(input, developmentState.latestDecisionBlock);
    initializeOutput(output);
    report = materialize({
      activity,
      output,
      developmentTokens: developmentState.tokens,
      developmentLatestDecisionBlock: developmentState.latestDecisionBlock,
      evaluationStartBlock: input.evaluationStartBlock,
      evaluationEndBlock: input.evaluationEndBlock,
      cadenceBlocks: input.cadenceBlocks,
      trailingWindowBlocks,
      embargoBlocks: input.embargoBlocks,
      activitySnapshot,
      developmentSnapshot,
      outputPath,
    });
    validateOutput(output, {
      evaluationStartBlock: input.evaluationStartBlock,
      cadenceBlocks: input.cadenceBlocks,
      developmentTokens: developmentState.tokens,
    });
    if (sqliteDataVersion(activity) !== activityDataVersion
      || sqliteDataVersion(development) !== developmentDataVersion) {
      throw new Error("Source SQLite database changed while exogenous epochs were being built");
    }
  } catch (error) {
    output.close();
    development.close();
    activity.close();
    rmSync(temporaryOutputPath, { force: true });
    rmSync(temporaryReportPath, { force: true });
    throw error;
  }
  output.close();
  development.close();
  activity.close();

  try {
    assertSourceStable(activitySnapshot);
    assertSourceStable(developmentSnapshot);
    writeFileSync(temporaryReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    renameSync(temporaryOutputPath, outputPath);
    renameSync(temporaryReportPath, reportPath);
  } catch (error) {
    rmSync(temporaryOutputPath, { force: true });
    rmSync(temporaryReportPath, { force: true });
    throw error;
  }
  return report;
}

function materialize(input: {
  readonly activity: DatabaseSync;
  readonly output: DatabaseSync;
  readonly developmentTokens: ReadonlySet<string>;
  readonly developmentLatestDecisionBlock: number;
  readonly evaluationStartBlock: number;
  readonly evaluationEndBlock: number;
  readonly cadenceBlocks: number;
  readonly trailingWindowBlocks: number;
  readonly embargoBlocks: number;
  readonly activitySnapshot: SourceSnapshot;
  readonly developmentSnapshot: SourceSnapshot;
  readonly outputPath: string;
}): SearcherExogenousEpochsReport {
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
    INSERT INTO exogenous_epoch_members (
      epoch_id, decision_block, pool_address, token_address, amm_version,
      created_block, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let scheduledEpochs = 0;
  let emittedEpochs = 0;
  let skippedEpochs = 0;
  let members = 0;
  let developmentEmbargoedRoutes = 0;
  let rawEligiblePoolsAfterEmbargo = 0;
  let duplicateTokenRoutesRemoved = 0;
  let earliestEmittedBlock: number | null = null;
  let latestEmittedBlock: number | null = null;

  input.output.exec("BEGIN");
  try {
    for (let decisionBlock = input.evaluationStartBlock;
      decisionBlock <= input.evaluationEndBlock;) {
      scheduledEpochs += 1;
      const startBlock = Math.max(0, decisionBlock - input.trailingWindowBlocks);
      const allPools = (opportunity.all(startBlock, decisionBlock, decisionBlock) as unknown as OpportunityRow[])
        .map(parseOpportunityRow);
      const unseenPools = allPools.filter((pool) => {
        const embargoed = input.developmentTokens.has(pool.tokenAddress);
        if (embargoed) developmentEmbargoedRoutes += 1;
        return !embargoed;
      });
      rawEligiblePoolsAfterEmbargo += unseenPools.length;
      const epochMembers = deduplicateExogenousRoutes(unseenPools);
      duplicateTokenRoutesRemoved += unseenPools.length - epochMembers.length;
      if (epochMembers.length < 2) {
        skippedEpochs += 1;
      } else {
        emittedEpochs += 1;
        earliestEmittedBlock ??= decisionBlock;
        latestEmittedBlock = decisionBlock;
        const epochId = `exogenous-${decisionBlock}`;
        for (const member of epochMembers) {
          const poolAgeBlocks = decisionBlock - member.createdBlock;
          const recencyBlocks = decisionBlock - member.lastSwapBlock;
          if (poolAgeBlocks <= 0 || recencyBlocks <= 0 || member.priorSwaps <= 0) {
            throw new Error(`Invalid causal member state for ${epochId}/${member.poolAddress}`);
          }
          insertMember.run(
            epochId,
            decisionBlock,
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
          );
          members += 1;
        }
      }
      if (input.evaluationEndBlock - decisionBlock < input.cadenceBlocks) break;
      decisionBlock += input.cadenceBlocks;
    }

    const latestScheduledBlock = input.evaluationStartBlock
      + (scheduledEpochs - 1) * input.cadenceBlocks;
    const report: SearcherExogenousEpochsReport = {
      schemaVersion: 1,
      generatedAt: Date.now(),
      configuration: {
        evaluationStartBlock: input.evaluationStartBlock,
        evaluationEndBlock: input.evaluationEndBlock,
        cadenceBlocks: input.cadenceBlocks,
        trailingWindowBlocks: input.trailingWindowBlocks,
        embargoBlocks: input.embargoBlocks,
        developmentLatestDecisionBlock: input.developmentLatestDecisionBlock,
      },
      methodology: {
        schedule: "Decision blocks are the predeclared arithmetic sequence start + k * cadence through the inclusive end block. No wallet, transaction, token, flow, volume, outcome, or future-state trigger schedules an epoch.",
        causalCutoff: "Every feature uses public indexed state only through block b-1. Swaps in decision block b and later are excluded.",
        opportunitySet: `Pools created before b with at least one indexed swap in [b-${input.trailingWindowBlocks}, b-1].`,
        developmentTokenEmbargo: "Every token appearing anywhere in development choice_set_members is excluded from every evaluation epoch.",
        tokenDeduplication: "Each unseen token keeps the route with latest prior swap, then greatest trailing prior swap count, then lowercase pool address.",
        omittedEpochs: "Scheduled epochs with fewer than two eligible unseen tokens are omitted from the inference table and counted in the report.",
      },
      limitations: [
        "The activity index lacks as-of liquidity, pool-risk state, route quality, fee-tier effects, and fixed-notional executability.",
        "Distinct event recipients measure routing-recipient breadth, not verified independent economic participants.",
        "Finite source indexing can omit activity outside the collected pool histories.",
        "This artifact contains no actor identifiers, transaction hashes, selected labels, outcomes, returns, PnL, future features, or execution instructions.",
      ],
      sources: {
        activityDatabase: sourceReport(input.activitySnapshot),
        developmentChoiceSetDatabase: sourceReport(input.developmentSnapshot),
        stabilityCheck: "file_identity_and_sqlite_data_version_before_after",
      },
      outputDatabasePath: input.outputPath,
      summary: {
        scheduledEpochs,
        emittedEpochs,
        skippedEpochs,
        skippedEpochsByReason: {
          fewerThanTwoEligibleUnseenTokens: skippedEpochs,
        },
        members,
        developmentEmbargoTokens: input.developmentTokens.size,
        developmentEmbargoedRoutes,
        rawEligiblePoolsAfterEmbargo,
        duplicateTokenRoutesRemoved,
        earliestScheduledBlock: input.evaluationStartBlock,
        latestScheduledBlock,
        earliestEmittedBlock,
        latestEmittedBlock,
      },
    };
    input.output.prepare("INSERT INTO build_metadata(key, value_json) VALUES ('report', ?)")
      .run(JSON.stringify(report));
    input.output.exec("COMMIT");
    return report;
  } catch (error) {
    input.output.exec("ROLLBACK");
    throw error;
  }
}

/** Applies the frozen route preference independently of input order. */
export function deduplicateExogenousRoutes(
  pools: readonly ExogenousEpochMember[],
): readonly ExogenousEpochMember[] {
  const ordered = [...pools].sort((left, right) =>
    left.tokenAddress.localeCompare(right.tokenAddress)
    || right.lastSwapBlock - left.lastSwapBlock
    || right.priorSwaps - left.priorSwaps
    || left.poolAddress.localeCompare(right.poolAddress));
  const result: ExogenousEpochMember[] = [];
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
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE exogenous_epoch_members (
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
      PRIMARY KEY(epoch_id, token_address)
    ) STRICT;
    CREATE INDEX exogenous_epoch_members_decision_idx
      ON exogenous_epoch_members(decision_block, epoch_id, token_address);
    CREATE INDEX exogenous_epoch_members_pool_idx
      ON exogenous_epoch_members(pool_address, decision_block);
  `);
}

function readDevelopmentState(development: DatabaseSync): {
  readonly latestDecisionBlock: number;
  readonly tokens: ReadonlySet<string>;
} {
  const latest = development.prepare(`
    SELECT MAX(decision_block) AS latest_decision_block FROM choice_set_members
  `).get() as { readonly latest_decision_block: number | null };
  if (latest.latest_decision_block === null) {
    throw new Error("Development choice_set_members is empty");
  }
  const latestDecisionBlock = Number(latest.latest_decision_block);
  assertNonNegativeSafeInteger(latestDecisionBlock, "development latest decision block");
  const rows = development.prepare(`
    SELECT DISTINCT lower(token_address) AS token_address
    FROM choice_set_members ORDER BY lower(token_address)
  `).all() as unknown as { readonly token_address: string }[];
  const tokens = new Set<string>();
  for (const row of rows) tokens.add(normalizeAddress(row.token_address, "development token_address"));
  if (tokens.size === 0) throw new Error("Development choice_set_members contains no tokens");
  return { latestDecisionBlock, tokens };
}

function validateEvaluationBoundary(
  input: BuildSearcherExogenousEpochsInput,
  developmentLatestDecisionBlock: number,
): void {
  const firstAllowedExclusive = developmentLatestDecisionBlock + input.embargoBlocks;
  if (!Number.isSafeInteger(firstAllowedExclusive)) {
    throw new RangeError("development latest decision block plus embargoBlocks exceeds safe integer range");
  }
  if (input.evaluationStartBlock <= firstAllowedExclusive) {
    throw new RangeError("evaluationStartBlock must be greater than development latest decision block plus embargoBlocks");
  }
}

function parseOpportunityRow(row: OpportunityRow): ExogenousEpochMember {
  const member: ExogenousEpochMember = {
    poolAddress: normalizeAddress(row.pool_address, "activity pool_address"),
    tokenAddress: normalizeAddress(row.token_address, "activity token_address"),
    ammVersion: row.amm_version,
    createdBlock: Number(row.created_block),
    priorSwaps: Number(row.prior_swaps),
    priorBuys: Number(row.prior_buys),
    priorSells: Number(row.prior_sells),
    distinctPriorRecipients: Number(row.distinct_prior_recipients),
    lastSwapBlock: Number(row.last_swap_block),
  };
  if (member.ammVersion !== "v2" && member.ammVersion !== "v3") {
    throw new Error(`Invalid AMM version for ${member.poolAddress}`);
  }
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

function validateSourceSchemas(activity: DatabaseSync, development: DatabaseSync): void {
  requireColumns(activity, "pools", ["pool_address", "amm_version", "token_address", "created_block"]);
  requireColumns(activity, "swaps", ["pool_address", "block_number", "event_recipient", "side"]);
  requireColumns(development, "choice_set_members", ["decision_block", "token_address"]);
}

function validateOutput(database: DatabaseSync, input: {
  readonly evaluationStartBlock: number;
  readonly cadenceBlocks: number;
  readonly developmentTokens: ReadonlySet<string>;
}): void {
  const integrity = database.prepare("PRAGMA integrity_check").get() as { readonly integrity_check: string };
  if (integrity.integrity_check !== "ok") throw new Error(`Output SQLite integrity check failed: ${integrity.integrity_check}`);
  const expected = [
    "epoch_id", "decision_block", "pool_address", "token_address", "amm_version",
    "created_block", "prior_swaps", "prior_buys", "prior_sells", "distinct_prior_recipients",
    "last_swap_block", "pool_age_blocks", "buy_share_bps", "recency_blocks",
  ];
  const rows = database.prepare("PRAGMA table_info(exogenous_epoch_members)").all() as unknown as { readonly name: string }[];
  const columns = rows.map((row) => row.name);
  if (columns.length !== expected.length || expected.some((column, index) => columns[index] !== column)) {
    throw new Error("Output schema mismatch for exogenous_epoch_members");
  }
  for (const column of columns) {
    if (FORBIDDEN_OUTPUT_COLUMN_FRAGMENTS.some((fragment) => column.includes(fragment))) {
      throw new Error(`Forbidden output column: ${column}`);
    }
  }
  const invalid = database.prepare(`
    SELECT epoch_id, decision_block, token_address
    FROM exogenous_epoch_members
    WHERE created_block >= decision_block OR last_swap_block >= decision_block
      OR pool_age_blocks != decision_block - created_block
      OR recency_blocks != decision_block - last_swap_block
      OR prior_swaps <= 0 OR prior_buys < 0 OR prior_sells < 0
      OR prior_buys + prior_sells > prior_swaps
      OR buy_share_bps < 0 OR buy_share_bps > 10000
    LIMIT 1
  `).get() as { readonly epoch_id: string } | undefined;
  if (invalid !== undefined) throw new Error(`Output causal invariant failed for ${invalid.epoch_id}`);
  const blocks = database.prepare(`
    SELECT decision_block, COUNT(*) AS members
    FROM exogenous_epoch_members GROUP BY decision_block
  `).all() as unknown as { readonly decision_block: number; readonly members: number }[];
  for (const block of blocks) {
    if ((block.decision_block - input.evaluationStartBlock) % input.cadenceBlocks !== 0) {
      throw new Error(`Output decision block is off the predeclared cadence: ${block.decision_block}`);
    }
    if (block.members < 2) throw new Error(`Output epoch has fewer than two members: ${block.decision_block}`);
  }
  const outputTokens = database.prepare(`
    SELECT DISTINCT token_address FROM exogenous_epoch_members
  `).all() as unknown as { readonly token_address: string }[];
  for (const row of outputTokens) {
    if (input.developmentTokens.has(row.token_address)) {
      throw new Error(`Development token leaked into exogenous output: ${row.token_address}`);
    }
  }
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
    throw new Error(`Source database changed while exogenous epochs were being built: ${snapshot.path}`);
  }
}

function sourceReport(snapshot: SourceSnapshot): SourceReport {
  return { path: snapshot.path, sha256: snapshot.sha256, walSha256: snapshot.walSha256 };
}

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  for (let leftIndex = 0; leftIndex < outputs.length; leftIndex += 1) {
    const left = outputs[leftIndex];
    if (left === undefined) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < outputs.length; rightIndex += 1) {
      const right = outputs[rightIndex];
      if (right !== undefined && pathsReferToSameFile(left, right)) {
        throw new Error("Output database and report paths must be distinct artifacts");
      }
    }
  }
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

export function main(): void {
  const [activityDatabasePath, developmentChoiceSetDatabasePath, evaluationStartRaw,
    evaluationEndRaw, cadenceRaw, embargoRaw, outputDatabasePath, outputReportPath,
    trailingWindowRaw] = process.argv.slice(2);
  if (activityDatabasePath === undefined || developmentChoiceSetDatabasePath === undefined
    || evaluationStartRaw === undefined || evaluationEndRaw === undefined
    || cadenceRaw === undefined || embargoRaw === undefined
    || outputDatabasePath === undefined || outputReportPath === undefined) {
    throw new Error("Usage: build-searcher-exogenous-epochs <searcher-activity.sqlite> <development-full-choice-sets.sqlite> <evaluation-start-block> <evaluation-end-block> <cadence-blocks> <embargo-blocks> <output.sqlite> <output-report.json> [trailing-window-blocks]");
  }
  const report = buildSearcherExogenousEpochs({
    activityDatabasePath,
    developmentChoiceSetDatabasePath,
    evaluationStartBlock: Number(evaluationStartRaw),
    evaluationEndBlock: Number(evaluationEndRaw),
    cadenceBlocks: Number(cadenceRaw),
    embargoBlocks: Number(embargoRaw),
    outputDatabasePath,
    outputReportPath,
    ...(trailingWindowRaw === undefined ? {} : { trailingWindowBlocks: Number(trailingWindowRaw) }),
  });
  console.log(JSON.stringify({ outputDatabasePath: report.outputDatabasePath, summary: report.summary }, null, 2));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
