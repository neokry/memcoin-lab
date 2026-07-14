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
const PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK = 6_270_392;
const POST_FAILED_REPLAY_EMBARGO_BLOCKS = 500;
export const FIRST_STRICT_GATED_DECISION_BLOCK = 6_270_893;
export const LAST_STRICT_GATED_DECISION_BLOCK = 7_354_423;
export const MAXIMUM_STRICT_GATED_PAIRS = 150;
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

export interface StrictGatePredicates {
  readonly poolAgeBlocksAtMost45: boolean;
  readonly recencyBlocksAtMost3: boolean;
  readonly priorSwapsAtLeast2: boolean;
  readonly buyShareBpsExactly10000: boolean;
  readonly passesAll: boolean;
}

export interface StrictGatedCausalFeatures {
  readonly cutoffBlock: number;
  readonly poolAgeBlocks: number;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly distinctPriorRecipients: number;
  readonly buyShareBps: number;
  readonly lastSwapBlock: number;
  readonly recencyBlocks: number;
}

export interface StrictGatedReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly evaluationKind: "strict_gated_exogenous_replay";
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly originalModelRank: number;
  readonly modelScore: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly causalFeatures: StrictGatedCausalFeatures;
  readonly gatePredicates: StrictGatePredicates;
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
  readonly failedReplayQuarantine: {
    readonly sha256: string;
    readonly schemaVersion: 1;
    readonly tokenCount: number;
    readonly latestDecisionBlock: typeof PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK;
  };
  readonly formalPreregistration: {
    readonly sha256: string;
    readonly schemaVersion: 1;
  };
}

export interface StrictGatedReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly evaluation: {
    readonly startBlock: number;
    readonly endBlock: number;
    readonly maximumPairs: number;
  };
  readonly quoteAddress: Address;
  readonly sources: SourceDigests;
  readonly cases: readonly StrictGatedReplayCase[];
}

export type StrictGatedSkipReason =
  | "post_failed_replay_embargo"
  | "no_unquarantined_gated_member"
  | "no_unquarantined_gate_failing_member"
  | "original_selected_previously_used"
  | "original_control_previously_used"
  | "both_original_tokens_previously_used";

export interface OriginalChoiceRecord {
  readonly tokenAddress: Address;
  readonly originalModelRank: number;
  readonly modelScore: number;
  readonly gatePredicates: StrictGatePredicates;
}

export interface StrictGatedEpochDecision {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly disposition: "emitted" | "skipped";
  readonly skipReason: StrictGatedSkipReason | null;
  readonly quarantinedMembersExcluded: number;
  readonly originalSelected: OriginalChoiceRecord | null;
  readonly originalControl: OriginalChoiceRecord | null;
}

export interface StrictGatedSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly evaluation: {
    readonly requestedStartBlock: number;
    readonly requestedEndBlock: number;
    readonly firstPermittedDecisionBlock: typeof FIRST_STRICT_GATED_DECISION_BLOCK;
    readonly lastPermittedDecisionBlock: typeof LAST_STRICT_GATED_DECISION_BLOCK;
    readonly maximumPairs: number;
  };
  readonly sources: SourceDigests & {
    readonly sourceStability: {
      readonly status: "verified_unchanged";
      readonly method: "file_identity_digest_and_sqlite_data_version_before_after";
    };
  };
  readonly gates: {
    readonly poolAgeBlocksMaximum: 45;
    readonly recencyBlocksMaximum: 3;
    readonly priorSwapsMinimum: 2;
    readonly buyShareBpsRequired: 10_000;
  };
  readonly methodology: {
    readonly ordering: string;
    readonly ranking: string;
    readonly quarantine: string;
    readonly pairing: string;
    readonly reuse: string;
    readonly causalBoundary: string;
  };
  readonly summary: {
    readonly sourceScheduledEpochs: number;
    readonly sourceEmittedEpochs: number;
    readonly sourceSkippedEpochs: number;
    readonly epochsInRequestedRange: number;
    readonly consideredEpochs: number;
    readonly consideredMembers: number;
    readonly quarantinedMembersExcluded: number;
    readonly emittedPairs: number;
    readonly emittedCases: number;
    readonly skippedEpochs: number;
    readonly skippedEpochsByReason: Readonly<Record<StrictGatedSkipReason, number>>;
    readonly exactScoreTies: number;
    readonly unconsideredEpochsAfterCap: number;
    readonly stopReason: "maximum_pairs_reached" | "evaluation_range_exhausted";
  };
  readonly epochDecisions: readonly StrictGatedEpochDecision[];
  readonly limitations: readonly string[];
}

export interface SelectSearcherStrictGatedReplayInput {
  readonly exogenousDatabasePath: string;
  readonly modelPath: string;
  readonly failedReplayManifestPath: string;
  readonly preregistrationPath: string;
  readonly evaluationStartBlock: number;
  readonly evaluationEndBlock: number;
  readonly maximumPairs: number;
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
  };
}

interface ModelArtifact {
  readonly source: {
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
  };
  readonly model: PublicRankerScoringModel;
}

interface FormalPreregistration {
  readonly provenance: {
    readonly frozenModelSha256: string;
    readonly exogenousDatabaseSha256: string;
    readonly failedReplaySha256: string;
  };
  readonly evaluationStartBlock: typeof FIRST_STRICT_GATED_DECISION_BLOCK;
  readonly evaluationEndBlock: typeof LAST_STRICT_GATED_DECISION_BLOCK;
  readonly maximumPairs: typeof MAXIMUM_STRICT_GATED_PAIRS;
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
  readonly gatePredicates: StrictGatePredicates;
}

interface SourceCounts {
  readonly members: number;
  readonly epochs: number;
  readonly earliestBlock: number | null;
  readonly latestBlock: number | null;
}

/** Selects causal strict-gated pairs without reading execution or performance data. */
export function selectSearcherStrictGatedReplay(
  input: SelectSearcherStrictGatedReplayInput,
): { readonly manifest: StrictGatedReplayManifest; readonly report: StrictGatedSelectionReport } {
  const evaluationStartBlock = nonNegativeInteger(input.evaluationStartBlock, "evaluationStartBlock");
  const evaluationEndBlock = nonNegativeInteger(input.evaluationEndBlock, "evaluationEndBlock");
  const maximumPairs = positiveInteger(input.maximumPairs, "maximumPairs");
  if (evaluationEndBlock < evaluationStartBlock) {
    throw new RangeError("evaluationEndBlock must be greater than or equal to evaluationStartBlock");
  }
  if (maximumPairs > MAXIMUM_STRICT_GATED_PAIRS) {
    throw new RangeError(`maximumPairs must be at most ${MAXIMUM_STRICT_GATED_PAIRS}`);
  }

  const databasePath = resolve(input.exogenousDatabasePath);
  const modelPath = resolve(input.modelPath);
  const failedReplayPath = resolve(input.failedReplayManifestPath);
  const preregistrationPath = resolve(input.preregistrationPath);
  const manifestPath = resolve(input.manifestOutputPath);
  const reportPath = resolve(input.reportOutputPath);
  const sourcePaths = [databasePath, modelPath, failedReplayPath, preregistrationPath];
  assertDistinctArtifacts(sourcePaths, [manifestPath, reportPath]);

  const databaseSnapshot = snapshotDatabase(databasePath);
  const modelSnapshot = snapshotJson(modelPath, "frozen model");
  const failedReplaySnapshot = snapshotJson(failedReplayPath, "failed replay manifest");
  const preregistrationSnapshot = snapshotJson(preregistrationPath, "formal preregistration");
  const modelArtifact = parseModelArtifact(modelSnapshot.value);
  const quarantine = parseFailedReplayQuarantine(failedReplaySnapshot.value);
  const preregistration = parseFormalPreregistration(preregistrationSnapshot.value);
  validateRequestedEvaluation(preregistration, evaluationStartBlock, evaluationEndBlock, maximumPairs);
  validatePreregisteredDigests(
    preregistration,
    databaseSnapshot,
    modelSnapshot,
    failedReplaySnapshot,
  );

  const database = new DatabaseSync(databasePath, { readOnly: true });
  let buildReport: ExogenousBuildReport;
  let buildMetadataSha256: string;
  let epochs: readonly Epoch[];
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateExactSourceSchema(database);
    const dataVersion = sqliteDataVersion(database);
    const metadata = readBuildMetadata(database);
    buildReport = metadata.report;
    buildMetadataSha256 = metadata.sha256;
    const sourceCounts = readSourceCounts(database);
    validateBuildReport(buildReport, sourceCounts);
    validateCrossSourceContract(buildReport, modelArtifact, evaluationStartBlock, evaluationEndBlock);
    epochs = readEpochs(database, evaluationStartBlock, evaluationEndBlock);
    validateEpochSchedule(epochs, buildReport);
    if (sqliteDataVersion(database) !== dataVersion) {
      throw new Error("Exogenous database changed while strict-gated replay cases were selected");
    }
  } finally {
    database.close();
  }

  assertDatabaseStable(databaseSnapshot);
  assertJsonStable(modelSnapshot);
  assertJsonStable(failedReplaySnapshot);
  assertJsonStable(preregistrationSnapshot);

  const sources: SourceDigests = {
    exogenousEpochs: {
      sqliteSha256: databaseSnapshot.sha256,
      walSha256: databaseSnapshot.walSha256,
      fullSnapshotSha256: combinedDatabaseHash(databaseSnapshot),
      buildMetadataSha256,
      buildSchemaVersion: 1,
    },
    frozenModel: {
      sha256: modelSnapshot.sha256,
      schemaVersion: 1,
      modelKind: MODEL_KIND,
    },
    failedReplayQuarantine: {
      sha256: failedReplaySnapshot.sha256,
      schemaVersion: 1,
      tokenCount: quarantine.tokens.size,
      latestDecisionBlock: PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK,
    },
    formalPreregistration: {
      sha256: preregistrationSnapshot.sha256,
      schemaVersion: 1,
    },
  };
  const selection = selectCases(epochs, modelArtifact.model, quarantine.tokens, maximumPairs);
  const manifest: StrictGatedReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      startBlock: evaluationStartBlock,
      endBlock: evaluationEndBlock,
      maximumPairs,
    },
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    sources,
    cases: selection.cases,
  };
  const report: StrictGatedSelectionReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      requestedStartBlock: evaluationStartBlock,
      requestedEndBlock: evaluationEndBlock,
      firstPermittedDecisionBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
      lastPermittedDecisionBlock: LAST_STRICT_GATED_DECISION_BLOCK,
      maximumPairs,
    },
    sources: {
      ...sources,
      sourceStability: {
        status: "verified_unchanged",
        method: "file_identity_digest_and_sqlite_data_version_before_after",
      },
    },
    gates: {
      poolAgeBlocksMaximum: 45,
      recencyBlocksMaximum: 3,
      priorSwapsMinimum: 2,
      buyShareBpsRequired: 10_000,
    },
    methodology: {
      ordering: "Epochs are considered by ascending decision block and epoch id, with at most one pair per epoch.",
      ranking: "Every member receives one frozen-model score; descending score ties use lowercase token address.",
      quarantine: "Every token present in the failed replay manifest is removed before either original choice is identified.",
      pairing: "The original selected choice is the highest-ranked gated member and the original control is the highest-ranked member failing one or more gates.",
      reuse: "If either original choice was emitted earlier, the epoch is skipped without trying a lower-ranked replacement.",
      causalBoundary: "Only fields fixed through decision block minus one are scored, and decision blocks must follow the full post-replay embargo.",
    },
    summary: {
      sourceScheduledEpochs: buildReport.summary.scheduledEpochs,
      sourceEmittedEpochs: buildReport.summary.emittedEpochs,
      sourceSkippedEpochs: buildReport.summary.skippedEpochs,
      epochsInRequestedRange: epochs.length,
      consideredEpochs: selection.decisions.length,
      consideredMembers: selection.consideredMembers,
      quarantinedMembersExcluded: selection.quarantinedMembersExcluded,
      emittedPairs: selection.cases.length / 2,
      emittedCases: selection.cases.length,
      skippedEpochs: selection.decisions.filter((decision) => decision.disposition === "skipped").length,
      skippedEpochsByReason: selection.skippedEpochsByReason,
      exactScoreTies: selection.exactScoreTies,
      unconsideredEpochsAfterCap: epochs.length - selection.decisions.length,
      stopReason: selection.cases.length / 2 === maximumPairs
        ? "maximum_pairs_reached"
        : "evaluation_range_exhausted",
    },
    epochDecisions: selection.decisions,
    limitations: [
      "The source has causal activity counts but no historical depth, route quality, or fee-tier enrichment.",
      "A frozen ranking score and strict public gates do not establish economic viability.",
      "Address-level nonreuse does not prove that distinct addresses represent independent economic participants.",
    ],
  };

  assertNoForbiddenInferenceFields(manifest);
  assertNoForbiddenInferenceFields(report);
  writeOutputsAtomically(manifestPath, manifest, reportPath, report, sourcePaths);
  return { manifest, report };
}

function selectCases(
  epochs: readonly Epoch[],
  model: PublicRankerScoringModel,
  quarantinedTokens: ReadonlySet<string>,
  maximumPairs: number,
): {
  readonly cases: readonly StrictGatedReplayCase[];
  readonly decisions: readonly StrictGatedEpochDecision[];
  readonly consideredMembers: number;
  readonly quarantinedMembersExcluded: number;
  readonly exactScoreTies: number;
  readonly skippedEpochsByReason: Readonly<Record<StrictGatedSkipReason, number>>;
} {
  const usedTokens = new Set<string>();
  const cases: StrictGatedReplayCase[] = [];
  const decisions: StrictGatedEpochDecision[] = [];
  const skippedEpochsByReason = emptySkipCounts();
  let consideredMembers = 0;
  let quarantinedMembersExcluded = 0;
  let exactScoreTies = 0;

  for (const epoch of epochs) {
    if (cases.length / 2 >= maximumPairs) break;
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
      gatePredicates: evaluateGates(member),
    })).sort((left, right) => right.score - left.score
      || compareLowercaseAddress(left.member.tokenAddress, right.member.tokenAddress));
    for (let index = 1; index < ranked.length; index += 1) {
      if (ranked[index - 1]!.score === ranked[index]!.score) exactScoreTies += 1;
    }
    const rankedWithOriginalRanks: RankedMember[] = ranked.map((member, index) => ({
      ...member,
      originalModelRank: index + 1,
    }));
    const unquarantined = rankedWithOriginalRanks.filter((member) => {
      if (!quarantinedTokens.has(member.member.tokenAddress)) return true;
      quarantinedMembersExcluded += 1;
      return false;
    });
    const originalSelected = unquarantined.find((member) => member.gatePredicates.passesAll) ?? null;
    const originalControl = unquarantined.find((member) => !member.gatePredicates.passesAll) ?? null;
    const base = {
      epochId: epoch.epochId,
      decisionBlock: epoch.decisionBlock,
      quarantinedMembersExcluded: rankedWithOriginalRanks.length - unquarantined.length,
      originalSelected: originalSelected === null ? null : choiceRecord(originalSelected),
      originalControl: originalControl === null ? null : choiceRecord(originalControl),
    };

    let skipReason: StrictGatedSkipReason | null = null;
    if (epoch.decisionBlock < FIRST_STRICT_GATED_DECISION_BLOCK) {
      skipReason = "post_failed_replay_embargo";
    } else if (originalSelected === null) {
      skipReason = "no_unquarantined_gated_member";
    } else if (originalControl === null) {
      skipReason = "no_unquarantined_gate_failing_member";
    } else {
      const selectedUsed = usedTokens.has(originalSelected.member.tokenAddress);
      const controlUsed = usedTokens.has(originalControl.member.tokenAddress);
      if (selectedUsed && controlUsed) skipReason = "both_original_tokens_previously_used";
      else if (selectedUsed) skipReason = "original_selected_previously_used";
      else if (controlUsed) skipReason = "original_control_previously_used";
    }

    if (skipReason !== null) {
      skippedEpochsByReason[skipReason] += 1;
      decisions.push({ ...base, disposition: "skipped", skipReason });
      continue;
    }

    const selected = originalSelected!;
    const control = originalControl!;
    const pairId = `strict-gated-${createHash("sha256").update(epoch.epochId).digest("hex").slice(0, 20)}`;
    cases.push(
      replayCase(epoch, selected, pairId, "selected"),
      replayCase(epoch, control, pairId, "control"),
    );
    usedTokens.add(selected.member.tokenAddress);
    usedTokens.add(control.member.tokenAddress);
    decisions.push({ ...base, disposition: "emitted", skipReason: null });
  }

  return {
    cases,
    decisions,
    consideredMembers,
    quarantinedMembersExcluded,
    exactScoreTies,
    skippedEpochsByReason,
  };
}

function evaluateGates(member: EpochMember): StrictGatePredicates {
  const poolAgeBlocksAtMost45 = member.poolAgeBlocks <= 45;
  const recencyBlocksAtMost3 = member.recencyBlocks <= 3;
  const priorSwapsAtLeast2 = member.priorSwaps >= 2;
  const buyShareBpsExactly10000 = member.buyShareBps === 10_000;
  return {
    poolAgeBlocksAtMost45,
    recencyBlocksAtMost3,
    priorSwapsAtLeast2,
    buyShareBpsExactly10000,
    passesAll: poolAgeBlocksAtMost45
      && recencyBlocksAtMost3
      && priorSwapsAtLeast2
      && buyShareBpsExactly10000,
  };
}

function choiceRecord(ranked: RankedMember): OriginalChoiceRecord {
  return {
    tokenAddress: getAddress(ranked.member.tokenAddress),
    originalModelRank: ranked.originalModelRank,
    modelScore: ranked.score,
    gatePredicates: ranked.gatePredicates,
  };
}

function replayCase(
  epoch: Epoch,
  ranked: RankedMember,
  pairId: string,
  role: "selected" | "control",
): StrictGatedReplayCase {
  const member = ranked.member;
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    role,
    evaluationKind: "strict_gated_exogenous_replay",
    epochId: epoch.epochId,
    decisionBlock: epoch.decisionBlock,
    originalModelRank: ranked.originalModelRank,
    modelScore: ranked.score,
    ammVersion: member.ammVersion,
    poolAddress: getAddress(member.poolAddress),
    tokenAddress: getAddress(member.tokenAddress),
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    causalFeatures: {
      cutoffBlock: epoch.decisionBlock - 1,
      poolAgeBlocks: member.poolAgeBlocks,
      priorSwaps: member.priorSwaps,
      priorBuys: member.priorBuys,
      priorSells: member.priorSells,
      distinctPriorRecipients: member.distinctPriorRecipients,
      buyShareBps: member.buyShareBps,
      lastSwapBlock: member.lastSwapBlock,
      recencyBlocks: member.recencyBlocks,
    },
    gatePredicates: ranked.gatePredicates,
  };
}

function emptySkipCounts(): Record<StrictGatedSkipReason, number> {
  return {
    post_failed_replay_embargo: 0,
    no_unquarantined_gated_member: 0,
    no_unquarantined_gate_failing_member: 0,
    original_selected_previously_used: 0,
    original_control_previously_used: 0,
    both_original_tokens_previously_used: 0,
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
  let value: unknown;
  try {
    value = JSON.parse(rows[0]!.value_json);
  } catch (error) {
    throw new TypeError(`Exogenous build_metadata report is not valid JSON: ${String(error)}`);
  }
  return {
    report: parseBuildReport(value),
    sha256: createHash("sha256").update(rows[0]!.value_json).digest("hex"),
  };
}

function parseBuildReport(value: unknown): ExogenousBuildReport {
  const root = record(value, "exogenous build report");
  literal(root.schemaVersion, 1, "exogenous build report schemaVersion");
  const configuration = record(root.configuration, "exogenous build report configuration");
  const summary = record(root.summary, "exogenous build report summary");
  return {
    schemaVersion: 1,
    configuration: {
      evaluationStartBlock: nonNegativeInteger(configuration.evaluationStartBlock, "source evaluationStartBlock"),
      evaluationEndBlock: nonNegativeInteger(configuration.evaluationEndBlock, "source evaluationEndBlock"),
      cadenceBlocks: positiveInteger(configuration.cadenceBlocks, "source cadenceBlocks"),
      trailingWindowBlocks: positiveInteger(configuration.trailingWindowBlocks, "source trailingWindowBlocks"),
      embargoBlocks: nonNegativeInteger(configuration.embargoBlocks, "source embargoBlocks"),
      developmentLatestDecisionBlock: nonNegativeInteger(
        configuration.developmentLatestDecisionBlock,
        "source developmentLatestDecisionBlock",
      ),
    },
    summary: {
      scheduledEpochs: positiveInteger(summary.scheduledEpochs, "source scheduledEpochs"),
      emittedEpochs: nonNegativeInteger(summary.emittedEpochs, "source emittedEpochs"),
      skippedEpochs: nonNegativeInteger(summary.skippedEpochs, "source skippedEpochs"),
      members: nonNegativeInteger(summary.members, "source members"),
      earliestScheduledBlock: nonNegativeInteger(summary.earliestScheduledBlock, "source earliestScheduledBlock"),
      latestScheduledBlock: nonNegativeInteger(summary.latestScheduledBlock, "source latestScheduledBlock"),
      earliestEmittedBlock: nullableNonNegativeInteger(summary.earliestEmittedBlock, "source earliestEmittedBlock"),
      latestEmittedBlock: nullableNonNegativeInteger(summary.latestEmittedBlock, "source latestEmittedBlock"),
    },
  };
}

function readSourceCounts(database: DatabaseSync): SourceCounts {
  const row = database.prepare(`
    SELECT COUNT(*) AS members, COUNT(DISTINCT epoch_id) AS epochs,
      MIN(decision_block) AS earliest_block, MAX(decision_block) AS latest_block
    FROM exogenous_epoch_members
  `).get() as unknown as {
    readonly members: number;
    readonly epochs: number;
    readonly earliest_block: number | null;
    readonly latest_block: number | null;
  };
  return {
    members: nonNegativeInteger(row.members, "source member count"),
    epochs: nonNegativeInteger(row.epochs, "source epoch count"),
    earliestBlock: nullableNonNegativeInteger(row.earliest_block, "source earliest row block"),
    latestBlock: nullableNonNegativeInteger(row.latest_block, "source latest row block"),
  };
}

function validateBuildReport(report: ExogenousBuildReport, counts: SourceCounts): void {
  const { configuration, summary } = report;
  if (configuration.evaluationEndBlock < configuration.evaluationStartBlock) {
    throw new Error("Exogenous build report has a reversed evaluation schedule");
  }
  const scheduledEpochs = Math.floor(
    (configuration.evaluationEndBlock - configuration.evaluationStartBlock) / configuration.cadenceBlocks,
  ) + 1;
  const latestScheduledBlock = configuration.evaluationStartBlock
    + (scheduledEpochs - 1) * configuration.cadenceBlocks;
  if (summary.scheduledEpochs !== scheduledEpochs
    || summary.earliestScheduledBlock !== configuration.evaluationStartBlock
    || summary.latestScheduledBlock !== latestScheduledBlock
    || summary.emittedEpochs !== counts.epochs
    || summary.skippedEpochs !== summary.scheduledEpochs - summary.emittedEpochs
    || summary.members !== counts.members
    || summary.earliestEmittedBlock !== counts.earliestBlock
    || summary.latestEmittedBlock !== counts.latestBlock) {
    throw new Error("Exogenous build_metadata counts or schedule do not match the source rows");
  }
  if (configuration.evaluationStartBlock
    <= configuration.developmentLatestDecisionBlock + configuration.embargoBlocks) {
    throw new Error("Exogenous source does not preserve its declared development embargo");
  }
}

function validateCrossSourceContract(
  report: ExogenousBuildReport,
  model: ModelArtifact,
  evaluationStartBlock: number,
  evaluationEndBlock: number,
): void {
  const configuration = report.configuration;
  if (model.source.developmentEndBlock !== configuration.developmentLatestDecisionBlock
    || model.source.trailingWindowBlocks !== configuration.trailingWindowBlocks) {
    throw new Error("Frozen model and exogenous source timing contracts do not match exactly");
  }
  if (evaluationStartBlock < configuration.evaluationStartBlock
    || evaluationEndBlock > configuration.evaluationEndBlock) {
    throw new RangeError("Requested evaluation range must be contained in the exogenous source schedule");
  }
}

function validateEpochSchedule(epochs: readonly Epoch[], report: ExogenousBuildReport): void {
  const configuration = report.configuration;
  for (const epoch of epochs) {
    if (epoch.decisionBlock < configuration.evaluationStartBlock
      || epoch.decisionBlock > configuration.evaluationEndBlock
      || (epoch.decisionBlock - configuration.evaluationStartBlock) % configuration.cadenceBlocks !== 0) {
      throw new Error(`Exogenous epoch is outside the declared arithmetic schedule: ${epoch.epochId}`);
    }
  }
}

function readEpochs(database: DatabaseSync, startBlock: number, endBlock: number): readonly Epoch[] {
  const rows = database.prepare(`
    SELECT epoch_id, decision_block, pool_address, token_address, amm_version,
      created_block, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks
    FROM exogenous_epoch_members
    WHERE decision_block BETWEEN ? AND ?
    ORDER BY decision_block, epoch_id, lower(token_address)
  `).all(startBlock, endBlock) as unknown as MemberRow[];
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
  if (member.createdBlock >= decisionBlock
    || member.lastSwapBlock >= decisionBlock
    || member.poolAgeBlocks !== decisionBlock - member.createdBlock
    || member.recencyBlocks !== decisionBlock - member.lastSwapBlock
    || member.priorBuys + member.priorSells > member.priorSwaps
    || member.distinctPriorRecipients > member.priorSwaps
    || member.buyShareBps !== Math.floor(member.priorBuys * 10_000 / member.priorSwaps)) {
    throw new Error(`Noncausal or inconsistent public fields in ${epochId}/${tokenAddress}`);
  }
  return member;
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

function parseFailedReplayQuarantine(value: unknown): { readonly tokens: ReadonlySet<string> } {
  const root = record(value, "failed replay manifest");
  literal(root.schemaVersion, 1, "failed replay manifest schemaVersion");
  if (!Array.isArray(root.cases) || root.cases.length === 0) {
    throw new TypeError("failed replay manifest cases must be a non-empty array");
  }
  const tokens = new Set<string>();
  let latestDecisionBlock = -1;
  for (let index = 0; index < root.cases.length; index += 1) {
    const replayCase = record(root.cases[index], `failed replay manifest cases[${index}]`);
    tokens.add(normalizeAddress(replayCase.tokenAddress, `failed replay manifest cases[${index}].tokenAddress`));
    latestDecisionBlock = Math.max(
      latestDecisionBlock,
      nonNegativeInteger(replayCase.decisionBlock, `failed replay manifest cases[${index}].decisionBlock`),
    );
  }
  if (latestDecisionBlock !== PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK) {
    throw new Error(
      `Failed replay quarantine must end at decision block ${PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK}`,
    );
  }
  if (FIRST_STRICT_GATED_DECISION_BLOCK
    !== latestDecisionBlock + POST_FAILED_REPLAY_EMBARGO_BLOCKS + 1) {
    throw new Error("Internal post-replay embargo boundary is inconsistent");
  }
  return { tokens };
}

function parseFormalPreregistration(value: unknown): FormalPreregistration {
  const root = record(value, "formal preregistration");
  literal(root.schemaVersion, 1, "formal preregistration schemaVersion");
  literal(
    root.status,
    "preregistered_before_formal_v2_cohort_materialization_or_return_replay_after_actor_free_feasibility_scan",
    "formal preregistration status",
  );
  literal(root.researchOnly, true, "formal preregistration researchOnly");

  const provenance = record(root.provenance, "formal preregistration provenance");
  literal(
    provenance.frozenModelPath,
    "data/research/searcher-public-ranker-5eb1-development-v1.json",
    "formal preregistration frozenModelPath",
  );
  literal(
    provenance.actorFreeEpochDatabasePath,
    "data/research/searcher-exogenous-epochs-v1.sqlite",
    "formal preregistration actorFreeEpochDatabasePath",
  );
  literal(
    provenance.failedV1ReplayPath,
    "data/research/searcher-public-ranker-exogenous-replay-v1.json",
    "formal preregistration failedV1ReplayPath",
  );

  const quarantine = record(root.quarantine, "formal preregistration quarantine");
  literal(
    quarantine.failedV1LastDecisionBlock,
    PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK,
    "formal preregistration failedV1LastDecisionBlock",
  );
  literal(
    quarantine.fullEmbargoBlocks,
    POST_FAILED_REPLAY_EMBARGO_BLOCKS,
    "formal preregistration fullEmbargoBlocks",
  );
  literal(
    quarantine.firstPermittedDecisionBlock,
    FIRST_STRICT_GATED_DECISION_BLOCK,
    "formal preregistration firstPermittedDecisionBlock",
  );
  literal(
    quarantine.lastPermittedDecisionBlock,
    LAST_STRICT_GATED_DECISION_BLOCK,
    "formal preregistration lastPermittedDecisionBlock",
  );
  literal(
    quarantine.excludeEveryFailedV1SelectedAndControlToken,
    true,
    "formal preregistration failed replay token quarantine",
  );
  literal(
    quarantine.excludeEveryDevelopmentUniverseToken,
    true,
    "formal preregistration development token quarantine",
  );
  if (FIRST_STRICT_GATED_DECISION_BLOCK
    !== PRIOR_FAILED_REPLAY_LAST_DECISION_BLOCK + POST_FAILED_REPLAY_EMBARGO_BLOCKS + 1) {
    throw new Error("Internal formal cohort embargo boundary is inconsistent");
  }

  const gate = record(root.publicGate, "formal preregistration publicGate");
  literal(gate.maximumPoolAgeBlocks, 45, "formal preregistration maximumPoolAgeBlocks");
  literal(gate.maximumLastSwapRecencyBlocks, 3, "formal preregistration maximumLastSwapRecencyBlocks");
  literal(gate.minimumPriorSwaps600Blocks, 2, "formal preregistration minimumPriorSwaps600Blocks");
  literal(gate.requiredBuyShareBps600Blocks, 10_000, "formal preregistration requiredBuyShareBps600Blocks");
  literal(gate.forbidThresholdWeakening, true, "formal preregistration forbidThresholdWeakening");

  const selection = record(root.caseSelection, "formal preregistration caseSelection");
  literal(
    selection.schedule,
    "existing_actor_free_100_block_arithmetic_epochs",
    "formal preregistration selection schedule",
  );
  literal(selection.order, "decision_block_ascending", "formal preregistration selection order");
  literal(
    selection.selected,
    "original_highest_frozen_model_score_member_passing_every_public_gate",
    "formal preregistration selected policy",
  );
  literal(
    selection.control,
    "original_highest_frozen_model_score_member_failing_at_least_one_public_gate",
    "formal preregistration control policy",
  );
  literal(selection.maximumPairs, MAXIMUM_STRICT_GATED_PAIRS, "formal preregistration maximumPairs");
  literal(selection.maximumPairsPerEpoch, 1, "formal preregistration maximumPairsPerEpoch");
  literal(
    selection.tokenReuse,
    "permanent_cohort_quarantine_after_first_selected_or_control_use",
    "formal preregistration tokenReuse",
  );
  literal(
    selection.usedOriginalCandidatePolicy,
    "skip_entire_epoch_without_rank_fallthrough",
    "formal preregistration usedOriginalCandidatePolicy",
  );
  literal(
    selection.stopRule,
    "first_150_valid_unique_pairs_or_exhaust_frozen_schedule",
    "formal preregistration stopRule",
  );
  literal(selection.forbidOutcomeAwareReplacement, true, "formal preregistration replacement policy");

  return {
    provenance: {
      frozenModelSha256: sha256Digest(provenance.frozenModelSha256, "formal preregistration frozenModelSha256"),
      exogenousDatabaseSha256: sha256Digest(
        provenance.actorFreeEpochDatabaseSha256,
        "formal preregistration actorFreeEpochDatabaseSha256",
      ),
      failedReplaySha256: sha256Digest(
        provenance.failedV1ReplaySha256,
        "formal preregistration failedV1ReplaySha256",
      ),
    },
    evaluationStartBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
    evaluationEndBlock: LAST_STRICT_GATED_DECISION_BLOCK,
    maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
  };
}

function validateRequestedEvaluation(
  preregistration: FormalPreregistration,
  evaluationStartBlock: number,
  evaluationEndBlock: number,
  maximumPairs: number,
): void {
  if (evaluationStartBlock !== preregistration.evaluationStartBlock
    || evaluationEndBlock !== preregistration.evaluationEndBlock
    || maximumPairs !== preregistration.maximumPairs) {
    throw new Error("Requested evaluation start, end, and maximumPairs must exactly match the formal preregistration");
  }
}

function validatePreregisteredDigests(
  preregistration: FormalPreregistration,
  database: DatabaseSnapshot,
  model: JsonSnapshot,
  failedReplay: JsonSnapshot,
): void {
  if (preregistration.provenance.exogenousDatabaseSha256 !== database.sha256) {
    throw new Error("Exogenous database digest does not match the formal preregistration");
  }
  if (preregistration.provenance.frozenModelSha256 !== model.sha256) {
    throw new Error("Frozen model digest does not match the formal preregistration");
  }
  if (preregistration.provenance.failedReplaySha256 !== failedReplay.sha256) {
    throw new Error("Failed replay digest does not match the formal preregistration");
  }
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
    throw new Error("Exogenous database changed while strict-gated replay cases were selected");
  }
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || sha256File(snapshot.path) !== snapshot.sha256) {
    throw new Error(`Source JSON changed while strict-gated replay cases were selected: ${snapshot.path}`);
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
  manifest: StrictGatedReplayManifest,
  reportPath: string,
  report: StrictGatedSelectionReport,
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
  const resolvedOutputs = outputs.map((output) => resolve(output));
  for (let index = 0; index < resolvedOutputs.length; index += 1) {
    for (let other = index + 1; other < resolvedOutputs.length; other += 1) {
      if (pathsReferToSameFile(resolvedOutputs[index]!, resolvedOutputs[other]!)) {
        throw new Error("Strict-gated replay outputs must be distinct artifacts");
      }
    }
    for (const source of sources) {
      if (pathsReferToSameFile(source, resolvedOutputs[index]!)) {
        throw new Error("Strict-gated replay outputs may not overwrite or alias source artifacts");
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

function assertNoForbiddenInferenceFields(value: unknown): void {
  const forbidden = /actor|transaction|outcome|return/iu;
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const entry of current) visit(entry);
      return;
    }
    if (typeof current !== "object" || current === null) return;
    for (const [key, entry] of Object.entries(current)) {
      if (forbidden.test(key)) throw new Error(`Forbidden inference field: ${key}`);
      visit(entry);
    }
  };
  visit(value);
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

function compareLowercaseAddress(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T {
  if (value !== expected) throw new TypeError(`${field} must equal ${JSON.stringify(expected)}`);
  return expected;
}

function sha256Digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new TypeError(`${field} must be a lowercase SHA-256 digest`);
  }
  return value;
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
  const [
    exogenousDatabasePath,
    modelPath,
    failedReplayManifestPath,
    preregistrationPath,
    evaluationStartText,
    evaluationEndText,
    maximumPairsText,
    manifestOutputPath,
    reportOutputPath,
  ] = process.argv.slice(2);
  if (exogenousDatabasePath === undefined
    || modelPath === undefined
    || failedReplayManifestPath === undefined
    || preregistrationPath === undefined
    || evaluationStartText === undefined
    || evaluationEndText === undefined
    || maximumPairsText === undefined
    || manifestOutputPath === undefined
    || reportOutputPath === undefined) {
    throw new Error("Usage: select-searcher-strict-gated-replay <exogenous.sqlite> <frozen-model.json> <failed-replay.json> <preregistration.json> <evaluation-start> <evaluation-end> <maximum-pairs> <manifest.json> <report.json>");
  }
  const result = selectSearcherStrictGatedReplay({
    exogenousDatabasePath,
    modelPath,
    failedReplayManifestPath,
    preregistrationPath,
    evaluationStartBlock: parseIntegerArgument(evaluationStartText, "evaluation-start"),
    evaluationEndBlock: parseIntegerArgument(evaluationEndText, "evaluation-end"),
    maximumPairs: parseIntegerArgument(maximumPairsText, "maximum-pairs"),
    manifestOutputPath,
    reportOutputPath,
  });
  console.log(JSON.stringify({
    manifestOutputPath: resolve(manifestOutputPath),
    reportOutputPath: resolve(reportOutputPath),
    summary: result.report.summary,
  }, null, 2));
}

function parseIntegerArgument(value: string, name: string): number {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) throw new RangeError(`${name} must be a non-negative integer`);
  return nonNegativeInteger(Number(value), name);
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
