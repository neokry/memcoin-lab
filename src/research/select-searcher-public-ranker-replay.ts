import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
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
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import {
  scorePublicRankerInput,
  validatePublicRankerModel,
  type PublicRankerScoringModel,
} from "./train-searcher-public-ranker.js";

const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const FIXED_QUOTE_AMOUNT_RAW = "1";
const MAXIMUM_PAIRS = 200;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const EXPECTED_TABLES = ["build_metadata", "exogenous_epoch_members"] as const;
const EXPECTED_METADATA_COLUMNS = ["key", "value_json"] as const;
const EXPECTED_MEMBER_COLUMNS = [
  "epoch_id",
  "decision_block",
  "pool_address",
  "token_address",
  "amm_version",
  "created_block",
  "prior_swaps",
  "prior_buys",
  "prior_sells",
  "distinct_prior_recipients",
  "last_swap_block",
  "pool_age_blocks",
  "buy_share_bps",
  "recency_blocks",
] as const;

export interface PublicRankerReplayCausalFeatures {
  readonly cutoffBlock: number;
  readonly poolAgeBlocks: number;
  readonly priorSwapsWindow: number;
  readonly priorBuysWindow: number;
  readonly priorSellsWindow: number;
  readonly priorRoutingRecipientsWindow: number;
  readonly buyShareBps: number;
  readonly lastSwapBlock: number;
  readonly lastSwapRecencyBlocks: number;
}

export interface PublicRankerReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "skipped_control";
  readonly controlOrdinal: null | 1;
  readonly evaluationKind: "exogenous_public_ranker";
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly originalModelRank: number;
  readonly availableRank: 1 | 2;
  readonly modelScore: number;
  readonly ammVersion: "v2" | "v3";
  readonly blockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly amountInRaw: "1";
  readonly feeTier: null;
  readonly causalFeatures: PublicRankerReplayCausalFeatures;
  readonly liquidityStatus: "unresolved_activity_source_has_no_as_of_depth";
  readonly executabilityStatus: "unresolved_requires_exact_fixed_notional_replay";
  readonly feeTierStatus: "not_applicable_v2" | "unresolved_activity_source_has_no_v3_fee_tier";
  readonly oracleInputStatus: "ready_for_v2_exact_probe" | "blocked_pending_v3_fee_tier_enrichment";
}

interface SourceDigests {
  readonly exogenousEpochs: {
    readonly sqliteSha256: string;
    readonly walSha256: string | null;
    readonly fullSnapshotSha256: string;
    readonly buildMetadataSha256: string;
    readonly buildSchemaVersion: 1;
  };
  readonly frozenModel: {
    readonly sha256: string;
    readonly schemaVersion: 1;
    readonly modelKind: typeof MODEL_KIND;
  };
  readonly preregistration: {
    readonly sha256: string;
    readonly schemaVersion: 1;
  };
}

export interface SearcherPublicRankerReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly quoteAddress: Address;
  readonly fixedQuoteAmountRaw: "1";
  readonly sources: SourceDigests;
  readonly cases: readonly PublicRankerReplayCase[];
}

interface NumericSummary {
  readonly count: number;
  readonly minimum: number | null;
  readonly maximum: number | null;
  readonly mean: number | null;
  readonly median: number | null;
}

export interface SearcherPublicRankerSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly sources: SourceDigests & {
    readonly stabilityCheck: "file_identity_digest_and_sqlite_data_version_before_after";
  };
  readonly methodology: {
    readonly schedule: string;
    readonly scoring: string;
    readonly ranking: string;
    readonly reuse: string;
    readonly stopping: string;
    readonly causalBoundary: string;
    readonly replayBoundary: string;
  };
  readonly summary: {
    readonly scheduledEpochs: number;
    readonly sourceEmittedEpochs: number;
    readonly sourceSkippedEpochs: number;
    readonly consideredEpochs: number;
    readonly consideredMembers: number;
    readonly emittedPairs: number;
    readonly emittedCases: number;
    readonly selectionSkippedEpochs: number;
    readonly totalSkippedEpochs: number;
    readonly reuseExcludedMembers: number;
    readonly unconsideredEmittedEpochsAfterCap: number;
    readonly exactScoreTies: number;
    readonly stopReason: "maximum_pairs_reached" | "schedule_exhausted";
  };
  readonly scoreAndRank: {
    readonly selectedScores: NumericSummary;
    readonly controlScores: NumericSummary;
    readonly selectedOriginalRanks: NumericSummary;
    readonly controlOriginalRanks: NumericSummary;
    readonly pairsWithOriginalRankAboveAvailableRank: number;
  };
  readonly limitations: readonly string[];
}

export interface SelectSearcherPublicRankerReplayInput {
  readonly exogenousDatabasePath: string;
  readonly modelPath: string;
  readonly preregistrationPath: string;
  readonly manifestOutputPath: string;
  readonly reportOutputPath: string;
}

interface DatabaseSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
  readonly identity: string;
  readonly walIdentity: string | null;
}

interface JsonSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly identity: string;
  readonly value: unknown;
}

interface Preregistration {
  readonly generatedAt: number;
  readonly developmentLatestDecisionBlock: number;
  readonly embargoBlocks: number;
  readonly firstDecisionBlock: number;
  readonly lastDecisionBlock: number;
  readonly cadenceBlocks: number;
  readonly trailingWindowBlocks: number;
  readonly maximumPairs: 200;
}

interface ExogenousBuildReport {
  readonly schemaVersion: 1;
  readonly configuration: {
    readonly evaluationStartBlock: number;
    readonly evaluationEndBlock: number;
    readonly cadenceBlocks: number;
    readonly trailingWindowBlocks: number;
    readonly embargoBlocks: number;
    readonly developmentLatestDecisionBlock: number;
  };
  readonly summary: {
    readonly scheduledEpochs: number;
    readonly emittedEpochs: number;
    readonly skippedEpochs: number;
    readonly members: number;
    readonly earliestScheduledBlock: number;
    readonly latestScheduledBlock: number;
    readonly earliestEmittedBlock: number | null;
    readonly latestEmittedBlock: number | null;
    readonly skippedEpochsByReason: {
      readonly fewerThanTwoEligibleUnseenTokens: number;
    };
  };
}

interface ModelArtifact {
  readonly source: {
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
  };
  readonly model: PublicRankerScoringModel;
}

interface MemberRow {
  readonly epoch_id: string;
  readonly decision_block: number;
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: string;
  readonly created_block: number;
  readonly prior_swaps: number;
  readonly prior_buys: number;
  readonly prior_sells: number;
  readonly distinct_prior_recipients: number;
  readonly last_swap_block: number;
  readonly pool_age_blocks: number;
  readonly buy_share_bps: number;
  readonly recency_blocks: number;
}

interface EpochMember {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly distinctPriorRecipients: number;
  readonly lastSwapBlock: number;
  readonly poolAgeBlocks: number;
  readonly buyShareBps: number;
  readonly recencyBlocks: number;
}

interface Epoch {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly members: readonly EpochMember[];
}

interface RankedMember {
  readonly member: EpochMember;
  readonly score: number;
  readonly originalModelRank: number;
}

/** Freezes the first preregistered actor-free ranker cases without reading replay results. */
export function selectSearcherPublicRankerReplay(
  input: SelectSearcherPublicRankerReplayInput,
): { readonly manifest: SearcherPublicRankerReplayManifest; readonly report: SearcherPublicRankerSelectionReport } {
  const databasePath = resolve(input.exogenousDatabasePath);
  const modelPath = resolve(input.modelPath);
  const preregistrationPath = resolve(input.preregistrationPath);
  const manifestPath = resolve(input.manifestOutputPath);
  const reportPath = resolve(input.reportOutputPath);
  const sourcePaths = [databasePath, modelPath, preregistrationPath];
  const outputPaths = [manifestPath, reportPath];
  assertDistinctArtifacts(sourcePaths, outputPaths);

  const databaseSnapshot = snapshotDatabase(databasePath);
  const modelSnapshot = snapshotJson(modelPath, "frozen model");
  const preregistrationSnapshot = snapshotJson(preregistrationPath, "preregistration");
  const preregistration = parsePreregistration(preregistrationSnapshot.value);
  const modelArtifact = parseModelArtifact(modelSnapshot.value);

  const database = new DatabaseSync(databasePath, { readOnly: true });
  let buildReport: ExogenousBuildReport;
  let metadataSha256: string;
  let epochs: readonly Epoch[];
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateExactSourceSchema(database);
    const dataVersion = sqliteDataVersion(database);
    const metadata = readBuildMetadata(database);
    buildReport = metadata.report;
    metadataSha256 = metadata.sha256;
    epochs = readEpochs(database);
    validateBuildReport(buildReport, epochs);
    validateCrossSourceContract(preregistration, buildReport, modelArtifact);
    if (sqliteDataVersion(database) !== dataVersion) {
      throw new Error("Source SQLite database changed while public replay cases were selected");
    }
  } finally {
    database.close();
  }

  assertDatabaseStable(databaseSnapshot);
  assertJsonStable(modelSnapshot);
  assertJsonStable(preregistrationSnapshot);

  const sourceDigests: SourceDigests = {
    exogenousEpochs: {
      sqliteSha256: databaseSnapshot.sha256,
      walSha256: databaseSnapshot.walSha256,
      fullSnapshotSha256: combinedDatabaseHash(databaseSnapshot),
      buildMetadataSha256: metadataSha256,
      buildSchemaVersion: 1,
    },
    frozenModel: {
      sha256: modelSnapshot.sha256,
      schemaVersion: 1,
      modelKind: MODEL_KIND,
    },
    preregistration: {
      sha256: preregistrationSnapshot.sha256,
      schemaVersion: 1,
    },
  };
  const selection = selectCases(epochs, modelArtifact.model, preregistration.maximumPairs);
  const manifest: SearcherPublicRankerReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: preregistration.generatedAt,
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    fixedQuoteAmountRaw: FIXED_QUOTE_AMOUNT_RAW,
    sources: sourceDigests,
    cases: selection.cases,
  };
  const report: SearcherPublicRankerSelectionReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: preregistration.generatedAt,
    sources: {
      ...sourceDigests,
      stabilityCheck: "file_identity_digest_and_sqlite_data_version_before_after",
    },
    methodology: {
      schedule: "Emitted epochs are consumed once in ascending decision block and epoch id order from the fixed preregistered arithmetic schedule.",
      scoring: "Each member is scored only from frozen pool age, trailing swaps, buy share, recency, and routing-recipient breadth through b-1.",
      ranking: "Members sort by descending finite frozen-model score, then lowercase token address; exact score ties use only that address order.",
      reuse: "Tokens frozen in an earlier pair are unavailable forever; each later epoch takes the first two still-available model ranks or emits nothing.",
      stopping: "At most one pair is emitted per epoch, with no score threshold or replacement, until 200 pairs or schedule exhaustion.",
      causalBoundary: "Creation and last-swap blocks must be earlier than b, and all derived feature identities are revalidated before scoring.",
      replayBoundary: "The base cases retain unit quote input and unresolved depth, route, fee, and executability state for later deterministic enrichment and sizing.",
    },
    summary: {
      scheduledEpochs: buildReport.summary.scheduledEpochs,
      sourceEmittedEpochs: buildReport.summary.emittedEpochs,
      sourceSkippedEpochs: buildReport.summary.skippedEpochs,
      consideredEpochs: selection.consideredEpochs,
      consideredMembers: selection.consideredMembers,
      emittedPairs: selection.pairs,
      emittedCases: selection.cases.length,
      selectionSkippedEpochs: selection.skippedEpochs,
      totalSkippedEpochs: buildReport.summary.skippedEpochs + selection.skippedEpochs,
      reuseExcludedMembers: selection.reuseExcludedMembers,
      unconsideredEmittedEpochsAfterCap: buildReport.summary.emittedEpochs - selection.consideredEpochs,
      exactScoreTies: selection.exactScoreTies,
      stopReason: selection.pairs === preregistration.maximumPairs
        ? "maximum_pairs_reached"
        : "schedule_exhausted",
    },
    scoreAndRank: {
      selectedScores: numericSummary(selection.selectedScores),
      controlScores: numericSummary(selection.controlScores),
      selectedOriginalRanks: numericSummary(selection.selectedRanks),
      controlOriginalRanks: numericSummary(selection.controlRanks),
      pairsWithOriginalRankAboveAvailableRank: selection.pairsWithRankDisplacement,
    },
    limitations: [
      "The source index does not provide historical depth, pool risk, route quality, v3 fee tiers, or fixed-notional executability.",
      "Selection quality does not establish profitability; exact historical replay with frozen sizing and cost accounting remains required.",
      "Distinct routing recipients are an attention proxy and are not verified independent economic participants.",
    ],
  };

  writeOutputsAtomically(manifestPath, manifest, reportPath, report, sourcePaths);
  return { manifest, report };
}

function selectCases(
  epochs: readonly Epoch[],
  model: PublicRankerScoringModel,
  maximumPairs: number,
): {
  readonly cases: readonly PublicRankerReplayCase[];
  readonly pairs: number;
  readonly consideredEpochs: number;
  readonly consideredMembers: number;
  readonly skippedEpochs: number;
  readonly reuseExcludedMembers: number;
  readonly exactScoreTies: number;
  readonly selectedScores: readonly number[];
  readonly controlScores: readonly number[];
  readonly selectedRanks: readonly number[];
  readonly controlRanks: readonly number[];
  readonly pairsWithRankDisplacement: number;
} {
  const usedTokens = new Set<string>();
  const cases: PublicRankerReplayCase[] = [];
  const selectedScores: number[] = [];
  const controlScores: number[] = [];
  const selectedRanks: number[] = [];
  const controlRanks: number[] = [];
  let consideredEpochs = 0;
  let consideredMembers = 0;
  let skippedEpochs = 0;
  let reuseExcludedMembers = 0;
  let exactScoreTies = 0;
  let pairsWithRankDisplacement = 0;

  for (const epoch of epochs) {
    if (cases.length / 2 >= maximumPairs) break;
    consideredEpochs += 1;
    consideredMembers += epoch.members.length;
    const ranked = epoch.members.map((member) => ({
      member,
      score: scorePublicRankerInput({
        poolAgeBlocks: member.poolAgeBlocks,
        priorSwaps: member.priorSwaps,
        buyShareBps: member.buyShareBps,
        recencyBlocks: member.recencyBlocks,
        distinctPriorRecipients: member.distinctPriorRecipients,
      }, model),
    })).sort((left, right) => right.score - left.score
      || left.member.tokenAddress.localeCompare(right.member.tokenAddress));
    for (let index = 1; index < ranked.length; index += 1) {
      if (ranked[index - 1]!.score === ranked[index]!.score) exactScoreTies += 1;
    }
    const rankedWithOrdinal: RankedMember[] = ranked.map((row, index) => ({
      ...row,
      originalModelRank: index + 1,
    }));
    const available = rankedWithOrdinal.filter((row) => {
      const reused = usedTokens.has(row.member.tokenAddress);
      if (reused) reuseExcludedMembers += 1;
      return !reused;
    });
    if (available.length < 2) {
      skippedEpochs += 1;
      continue;
    }
    const selected = available[0]!;
    const control = available[1]!;
    const pairId = `public-ranker-${createHash("sha256").update(epoch.epochId).digest("hex").slice(0, 20)}`;
    cases.push(
      replayCase(epoch, selected, pairId, "selected", null, 1),
      replayCase(epoch, control, pairId, "skipped_control", 1, 2),
    );
    usedTokens.add(selected.member.tokenAddress);
    usedTokens.add(control.member.tokenAddress);
    selectedScores.push(selected.score);
    controlScores.push(control.score);
    selectedRanks.push(selected.originalModelRank);
    controlRanks.push(control.originalModelRank);
    if (selected.originalModelRank > 1 || control.originalModelRank > 2) {
      pairsWithRankDisplacement += 1;
    }
  }
  return {
    cases,
    pairs: cases.length / 2,
    consideredEpochs,
    consideredMembers,
    skippedEpochs,
    reuseExcludedMembers,
    exactScoreTies,
    selectedScores,
    controlScores,
    selectedRanks,
    controlRanks,
    pairsWithRankDisplacement,
  };
}

function replayCase(
  epoch: Epoch,
  ranked: RankedMember,
  pairId: string,
  role: "selected" | "skipped_control",
  controlOrdinal: null | 1,
  availableRank: 1 | 2,
): PublicRankerReplayCase {
  const member = ranked.member;
  return {
    caseId: `${pairId}-${role === "selected" ? "selected" : "control-1"}`,
    pairId,
    role,
    controlOrdinal,
    evaluationKind: "exogenous_public_ranker",
    epochId: epoch.epochId,
    decisionBlock: epoch.decisionBlock,
    originalModelRank: ranked.originalModelRank,
    availableRank,
    modelScore: ranked.score,
    ammVersion: member.ammVersion,
    blockNumber: epoch.decisionBlock,
    poolAddress: getAddress(member.poolAddress),
    tokenAddress: getAddress(member.tokenAddress),
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    amountInRaw: FIXED_QUOTE_AMOUNT_RAW,
    feeTier: null,
    causalFeatures: {
      cutoffBlock: epoch.decisionBlock - 1,
      poolAgeBlocks: member.poolAgeBlocks,
      priorSwapsWindow: member.priorSwaps,
      priorBuysWindow: member.priorBuys,
      priorSellsWindow: member.priorSells,
      priorRoutingRecipientsWindow: member.distinctPriorRecipients,
      buyShareBps: member.buyShareBps,
      lastSwapBlock: member.lastSwapBlock,
      lastSwapRecencyBlocks: member.recencyBlocks,
    },
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: member.ammVersion === "v2"
      ? "not_applicable_v2"
      : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: member.ammVersion === "v2"
      ? "ready_for_v2_exact_probe"
      : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function validateExactSourceSchema(database: DatabaseSync): void {
  const objects = database.prepare(`
    SELECT type, name FROM sqlite_schema
    WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite_%'
    ORDER BY type, name
  `).all() as unknown as { readonly type: string; readonly name: string }[];
  if (objects.length !== EXPECTED_TABLES.length
    || objects.some((row, index) => row.type !== "table" || row.name !== EXPECTED_TABLES[index])) {
    throw new Error("Exogenous source schema mismatch: unexpected tables, views, or triggers");
  }
  assertExactColumns(database, "build_metadata", EXPECTED_METADATA_COLUMNS);
  assertExactColumns(database, "exogenous_epoch_members", EXPECTED_MEMBER_COLUMNS);
}

function assertExactColumns(database: DatabaseSync, table: string, expected: readonly string[]): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { readonly name: string }[];
  const actual = rows.map((row) => row.name);
  if (actual.length !== expected.length || expected.some((name, index) => actual[index] !== name)) {
    throw new Error(`Exogenous source schema mismatch for ${table}`);
  }
}

function readBuildMetadata(database: DatabaseSync): { readonly report: ExogenousBuildReport; readonly sha256: string } {
  const rows = database.prepare("SELECT key, value_json FROM build_metadata ORDER BY key")
    .all() as unknown as { readonly key: string; readonly value_json: string }[];
  if (rows.length !== 1 || rows[0]!.key !== "report") {
    throw new Error("Exogenous build_metadata must contain exactly one report row");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rows[0]!.value_json);
  } catch (error) {
    throw new TypeError(`Exogenous build_metadata report is not valid JSON: ${String(error)}`);
  }
  const report = parseBuildReport(parsed);
  return {
    report,
    sha256: createHash("sha256").update(rows[0]!.value_json).digest("hex"),
  };
}

function parseBuildReport(value: unknown): ExogenousBuildReport {
  const root = record(value, "exogenous build report");
  literal(root.schemaVersion, 1, "exogenous build report schemaVersion");
  const configuration = record(root.configuration, "exogenous build report configuration");
  const summary = record(root.summary, "exogenous build report summary");
  const skipped = record(summary.skippedEpochsByReason, "exogenous skipped reason summary");
  return {
    schemaVersion: 1,
    configuration: {
      evaluationStartBlock: nonNegativeInteger(configuration.evaluationStartBlock, "evaluationStartBlock"),
      evaluationEndBlock: nonNegativeInteger(configuration.evaluationEndBlock, "evaluationEndBlock"),
      cadenceBlocks: positiveInteger(configuration.cadenceBlocks, "cadenceBlocks"),
      trailingWindowBlocks: positiveInteger(configuration.trailingWindowBlocks, "trailingWindowBlocks"),
      embargoBlocks: nonNegativeInteger(configuration.embargoBlocks, "embargoBlocks"),
      developmentLatestDecisionBlock: nonNegativeInteger(
        configuration.developmentLatestDecisionBlock,
        "developmentLatestDecisionBlock",
      ),
    },
    summary: {
      scheduledEpochs: positiveInteger(summary.scheduledEpochs, "scheduledEpochs"),
      emittedEpochs: nonNegativeInteger(summary.emittedEpochs, "emittedEpochs"),
      skippedEpochs: nonNegativeInteger(summary.skippedEpochs, "skippedEpochs"),
      members: nonNegativeInteger(summary.members, "members"),
      earliestScheduledBlock: nonNegativeInteger(summary.earliestScheduledBlock, "earliestScheduledBlock"),
      latestScheduledBlock: nonNegativeInteger(summary.latestScheduledBlock, "latestScheduledBlock"),
      earliestEmittedBlock: nullableNonNegativeInteger(summary.earliestEmittedBlock, "earliestEmittedBlock"),
      latestEmittedBlock: nullableNonNegativeInteger(summary.latestEmittedBlock, "latestEmittedBlock"),
      skippedEpochsByReason: {
        fewerThanTwoEligibleUnseenTokens: nonNegativeInteger(
          skipped.fewerThanTwoEligibleUnseenTokens,
          "fewerThanTwoEligibleUnseenTokens",
        ),
      },
    },
  };
}

function readEpochs(database: DatabaseSync): readonly Epoch[] {
  const rows = database.prepare(`
    SELECT epoch_id, decision_block, pool_address, token_address, amm_version,
      created_block, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks
    FROM exogenous_epoch_members
    ORDER BY decision_block, epoch_id, lower(token_address)
  `).all() as unknown as MemberRow[];
  const epochs: Epoch[] = [];
  let current: { epochId: string; decisionBlock: number; members: EpochMember[] } | null = null;
  const seenEpochs = new Set<string>();
  const seenBlocks = new Set<number>();
  for (const row of rows) {
    const epochId = nonEmptyString(row.epoch_id, "epoch_id");
    const decisionBlock = nonNegativeInteger(row.decision_block, `${epochId}.decision_block`);
    if (epochId !== `exogenous-${decisionBlock}`) {
      throw new Error(`Malformed exogenous epoch id for decision block ${decisionBlock}`);
    }
    if (current === null || current.epochId !== epochId) {
      if (seenEpochs.has(epochId) || seenBlocks.has(decisionBlock)) {
        throw new Error(`Duplicate or noncontiguous exogenous epoch: ${epochId}`);
      }
      seenEpochs.add(epochId);
      seenBlocks.add(decisionBlock);
      current = { epochId, decisionBlock, members: [] };
      epochs.push(current);
    } else if (current.decisionBlock !== decisionBlock) {
      throw new Error(`Exogenous epoch spans multiple decision blocks: ${epochId}`);
    }
    const member = parseMember(row, epochId, decisionBlock);
    if (current.members.some((existing) => existing.tokenAddress === member.tokenAddress)) {
      throw new Error(`Duplicate token in exogenous epoch ${epochId}: ${member.tokenAddress}`);
    }
    current.members.push(member);
  }
  for (const epoch of epochs) {
    if (epoch.members.length < 2) throw new Error(`Exogenous epoch has fewer than two members: ${epoch.epochId}`);
  }
  return epochs;
}

function parseMember(row: MemberRow, epochId: string, decisionBlock: number): EpochMember {
  const poolAddress = normalizeAddress(row.pool_address, `${epochId}.pool_address`);
  const tokenAddress = normalizeAddress(row.token_address, `${epochId}.token_address`);
  if (row.amm_version !== "v2" && row.amm_version !== "v3") {
    throw new TypeError(`${epochId}.amm_version must be v2 or v3`);
  }
  const member: EpochMember = {
    poolAddress,
    tokenAddress,
    ammVersion: row.amm_version,
    createdBlock: nonNegativeInteger(row.created_block, `${epochId}.created_block`),
    priorSwaps: positiveInteger(row.prior_swaps, `${epochId}.prior_swaps`),
    priorBuys: nonNegativeInteger(row.prior_buys, `${epochId}.prior_buys`),
    priorSells: nonNegativeInteger(row.prior_sells, `${epochId}.prior_sells`),
    distinctPriorRecipients: nonNegativeInteger(
      row.distinct_prior_recipients,
      `${epochId}.distinct_prior_recipients`,
    ),
    lastSwapBlock: nonNegativeInteger(row.last_swap_block, `${epochId}.last_swap_block`),
    poolAgeBlocks: positiveInteger(row.pool_age_blocks, `${epochId}.pool_age_blocks`),
    buyShareBps: integerInRange(row.buy_share_bps, 0, 10_000, `${epochId}.buy_share_bps`),
    recencyBlocks: positiveInteger(row.recency_blocks, `${epochId}.recency_blocks`),
  };
  if (member.createdBlock >= decisionBlock || member.lastSwapBlock >= decisionBlock
    || member.poolAgeBlocks !== decisionBlock - member.createdBlock
    || member.recencyBlocks !== decisionBlock - member.lastSwapBlock
    || member.priorBuys + member.priorSells > member.priorSwaps
    || member.distinctPriorRecipients > member.priorSwaps
    || member.buyShareBps !== Math.floor(member.priorBuys * 10_000 / member.priorSwaps)) {
    throw new Error(`Noncausal or inconsistent public fields in ${epochId}/${tokenAddress}`);
  }
  return member;
}

function validateBuildReport(report: ExogenousBuildReport, epochs: readonly Epoch[]): void {
  const { configuration, summary } = report;
  if (configuration.evaluationEndBlock < configuration.evaluationStartBlock) {
    throw new Error("Exogenous build report has a reversed evaluation schedule");
  }
  const expectedScheduled = Math.floor(
    (configuration.evaluationEndBlock - configuration.evaluationStartBlock) / configuration.cadenceBlocks,
  ) + 1;
  const expectedLatest = configuration.evaluationStartBlock + (expectedScheduled - 1) * configuration.cadenceBlocks;
  const memberCount = epochs.reduce((sum, epoch) => sum + epoch.members.length, 0);
  const earliest = epochs[0]?.decisionBlock ?? null;
  const latest = epochs.at(-1)?.decisionBlock ?? null;
  if (summary.scheduledEpochs !== expectedScheduled
    || summary.earliestScheduledBlock !== configuration.evaluationStartBlock
    || summary.latestScheduledBlock !== expectedLatest
    || summary.emittedEpochs !== epochs.length
    || summary.skippedEpochs !== summary.scheduledEpochs - summary.emittedEpochs
    || summary.skippedEpochsByReason.fewerThanTwoEligibleUnseenTokens !== summary.skippedEpochs
    || summary.members !== memberCount
    || summary.earliestEmittedBlock !== earliest
    || summary.latestEmittedBlock !== latest) {
    throw new Error("Exogenous build_metadata counts or schedule do not match the source rows");
  }
  for (const epoch of epochs) {
    if (epoch.decisionBlock < configuration.evaluationStartBlock
      || epoch.decisionBlock > configuration.evaluationEndBlock
      || (epoch.decisionBlock - configuration.evaluationStartBlock) % configuration.cadenceBlocks !== 0) {
      throw new Error(`Exogenous epoch is outside the frozen schedule: ${epoch.epochId}`);
    }
  }
}

function parseModelArtifact(value: unknown): ModelArtifact {
  const root = record(value, "frozen model");
  literal(root.schemaVersion, 1, "frozen model schemaVersion");
  literal(root.modelKind, MODEL_KIND, "frozen model modelKind");
  const source = record(root.source, "frozen model source");
  const model = record(root.model, "frozen model scoring parameters") as unknown as PublicRankerScoringModel;
  validatePublicRankerModel(model);
  return {
    source: {
      developmentEndBlock: nonNegativeInteger(source.developmentEndBlock, "model developmentEndBlock"),
      trailingWindowBlocks: positiveInteger(source.trailingWindowBlocks, "model trailingWindowBlocks"),
    },
    model,
  };
}

function parsePreregistration(value: unknown): Preregistration {
  const root = record(value, "preregistration");
  literal(root.schemaVersion, 1, "preregistration schemaVersion");
  literal(root.status, "preregistered_before_model_fit_or_exogenous_return_replay", "preregistration status");
  literal(root.researchOnly, true, "preregistration researchOnly");
  literal(
    root.safetyBoundary,
    "read_only_no_wallet_keys_orders_signatures_broadcasts_or_trades",
    "preregistration safetyBoundary",
  );
  const development = record(root.development, "preregistration development");
  const exogenous = record(root.exogenousEpochs, "preregistration exogenousEpochs");
  const selection = record(root.caseSelection, "preregistration caseSelection");
  literal(development.excludeEveryDevelopmentMemberToken, true, "development token exclusion");
  literal(exogenous.minimumEligibleUnseenTokens, 2, "minimumEligibleUnseenTokens");
  literal(exogenous.causalCutoff, "decision_block_minus_1", "causalCutoff");
  literal(
    exogenous.schedule,
    "fixed_arithmetic_block_grid_independent_of_wallets_activity_triggers_or_outcomes",
    "exogenous schedule",
  );
  literal(selection.order, "decision_block_ascending", "caseSelection order");
  literal(
    selection.selected,
    "highest_frozen_model_score_then_lowercase_token_address",
    "selected policy",
  );
  literal(
    selection.control,
    "next_highest_frozen_model_score_then_lowercase_token_address",
    "control policy",
  );
  literal(selection.maximumPairs, MAXIMUM_PAIRS, "maximumPairs");
  literal(selection.maximumPairsPerEpoch, 1, "maximumPairsPerEpoch");
  literal(
    selection.tokenReuse,
    "exclude_a_token_from_all_later_selected_and_control_cases_after_its_first_use",
    "tokenReuse",
  );
  literal(selection.selectionThreshold, null, "selectionThreshold");
  literal(selection.stopRule, "first_200_valid_unique_pairs_or_exhaust_schedule", "stopRule");
  literal(selection.forbidOutcomeAwareReplacement, true, "replacement policy");
  return {
    generatedAt: positiveInteger(root.generatedAt, "preregistration generatedAt"),
    developmentLatestDecisionBlock: nonNegativeInteger(
      development.latestDecisionBlock,
      "preregistration development latestDecisionBlock",
    ),
    embargoBlocks: nonNegativeInteger(development.embargoBlocks, "preregistration embargoBlocks"),
    firstDecisionBlock: nonNegativeInteger(exogenous.firstDecisionBlock, "firstDecisionBlock"),
    lastDecisionBlock: nonNegativeInteger(exogenous.lastDecisionBlock, "lastDecisionBlock"),
    cadenceBlocks: positiveInteger(exogenous.cadenceBlocks, "preregistration cadenceBlocks"),
    trailingWindowBlocks: positiveInteger(
      exogenous.trailingWindowBlocks,
      "preregistration trailingWindowBlocks",
    ),
    maximumPairs: MAXIMUM_PAIRS,
  };
}

function validateCrossSourceContract(
  preregistration: Preregistration,
  report: ExogenousBuildReport,
  model: ModelArtifact,
): void {
  const configuration = report.configuration;
  if (preregistration.firstDecisionBlock !== configuration.evaluationStartBlock
    || preregistration.lastDecisionBlock !== configuration.evaluationEndBlock
    || preregistration.cadenceBlocks !== configuration.cadenceBlocks
    || preregistration.trailingWindowBlocks !== configuration.trailingWindowBlocks
    || preregistration.embargoBlocks !== configuration.embargoBlocks
    || preregistration.developmentLatestDecisionBlock !== configuration.developmentLatestDecisionBlock
    || model.source.developmentEndBlock !== configuration.developmentLatestDecisionBlock
    || model.source.trailingWindowBlocks !== configuration.trailingWindowBlocks) {
    throw new Error("Preregistration, model, and exogenous build schedule do not match exactly");
  }
}

function numericSummary(values: readonly number[]): NumericSummary {
  if (values.length === 0) return { count: 0, minimum: null, maximum: null, mean: null, median: null };
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    count: values.length,
    minimum: sorted[0]!,
    maximum: sorted.at(-1)!,
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    median,
  };
}

function snapshotDatabase(path: string): DatabaseSnapshot {
  if (!existsSync(path)) throw new Error(`Exogenous database does not exist: ${path}`);
  const walPath = `${path}-wal`;
  return {
    path,
    sha256: sha256File(path),
    walSha256: existsSync(walPath) ? sha256File(walPath) : null,
    identity: statIdentity(path),
    walIdentity: existsSync(walPath) ? statIdentity(walPath) : null,
  };
}

function snapshotJson(path: string, label: string): JsonSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const bytes = readFileSync(path);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new TypeError(`${label} is not valid JSON: ${String(error)}`);
  }
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    identity: statIdentity(path),
    value,
  };
}

function assertDatabaseStable(snapshot: DatabaseSnapshot): void {
  const walPath = `${snapshot.path}-wal`;
  const walIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  const walSha256 = existsSync(walPath) ? sha256File(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity
    || sha256File(snapshot.path) !== snapshot.sha256
    || walIdentity !== snapshot.walIdentity
    || walSha256 !== snapshot.walSha256) {
    throw new Error("Exogenous database changed while public replay cases were selected");
  }
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || sha256File(snapshot.path) !== snapshot.sha256) {
    throw new Error(`Source JSON changed while public replay cases were selected: ${snapshot.path}`);
  }
}

function combinedDatabaseHash(snapshot: DatabaseSnapshot): string {
  return createHash("sha256")
    .update(`sqlite:${snapshot.sha256}\nwal:${snapshot.walSha256 ?? "none"}\n`)
    .digest("hex");
}

function sha256File(path: string): string {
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

function writeOutputsAtomically(
  manifestPath: string,
  manifest: SearcherPublicRankerReplayManifest,
  reportPath: string,
  report: SearcherPublicRankerSelectionReport,
  sourcePaths: readonly string[],
): void {
  const temporaryManifest = `${manifestPath}.tmp-${process.pid}`;
  const temporaryReport = `${reportPath}.tmp-${process.pid}`;
  assertDistinctArtifacts(sourcePaths, [manifestPath, reportPath, temporaryManifest, temporaryReport]);
  mkdirSync(dirname(manifestPath), { recursive: true });
  mkdirSync(dirname(reportPath), { recursive: true });
  rmSync(temporaryManifest, { force: true });
  rmSync(temporaryReport, { force: true });
  try {
    writeFileSync(temporaryManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    writeFileSync(temporaryReport, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    renameSync(temporaryManifest, manifestPath);
    renameSync(temporaryReport, reportPath);
  } catch (error) {
    rmSync(temporaryManifest, { force: true });
    rmSync(temporaryReport, { force: true });
    throw error;
  }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const allOutputs = outputs.map((output) => resolve(output));
  for (let index = 0; index < allOutputs.length; index += 1) {
    for (let other = index + 1; other < allOutputs.length; other += 1) {
      if (pathsReferToSameFile(allOutputs[index]!, allOutputs[other]!)) {
        throw new Error("Public replay outputs must be distinct artifacts");
      }
    }
    for (const source of sources) {
      if (pathsReferToSameFile(source, allOutputs[index]!)) {
        throw new Error("Public replay outputs may not overwrite or alias source artifacts");
      }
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

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { readonly data_version: number }).data_version);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function normalizeAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new TypeError(`${field} must be a 20-byte hex address`);
  }
  return value.toLowerCase();
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function literal<T extends string | number | boolean | null>(value: unknown, expected: T, field: string): T {
  if (value !== expected) throw new TypeError(`${field} must equal ${JSON.stringify(expected)}`);
  return expected;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function nullableNonNegativeInteger(value: unknown, field: string): number | null {
  return value === null ? null : nonNegativeInteger(value, field);
}

function integerInRange(value: unknown, minimum: number, maximum: number, field: string): number {
  const parsed = nonNegativeInteger(value, field);
  if (parsed < minimum || parsed > maximum) throw new RangeError(`${field} is outside its allowed range`);
  return parsed;
}

export function main(): void {
  const [exogenousDatabasePath, modelPath, preregistrationPath, manifestOutputPath, reportOutputPath]
    = process.argv.slice(2);
  if (exogenousDatabasePath === undefined || modelPath === undefined
    || preregistrationPath === undefined || manifestOutputPath === undefined
    || reportOutputPath === undefined) {
    throw new Error("Usage: select-searcher-public-ranker-replay <exogenous.sqlite> <frozen-model.json> <preregistration.json> <base-manifest.json> <selection-report.json>");
  }
  const result = selectSearcherPublicRankerReplay({
    exogenousDatabasePath,
    modelPath,
    preregistrationPath,
    manifestOutputPath,
    reportOutputPath,
  });
  console.log(JSON.stringify({
    manifestOutputPath: resolve(manifestOutputPath),
    reportOutputPath: resolve(reportOutputPath),
    summary: result.report.summary,
  }, null, 2));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
