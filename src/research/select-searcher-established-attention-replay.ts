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
export const ESTABLISHED_ATTENTION_CONFIGURATION_SHA256 =
  "4a44095b73e0b2e5d9bfc63d7007eeea59c210d0f4b2de9ee53bfb4eb2a5d56f";
export const FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK = 6_790_893;
export const LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK = 7_354_492;
export const MAXIMUM_ESTABLISHED_ATTENTION_PAIRS = 200;
export const ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW = "14000000000000000";
const V2_LAST_DECISION_BLOCK = 6_790_392;
const FULL_EMBARGO_BLOCKS = 500;
const V1_EXPECTED_PAIRS = 200;
const V2_EXPECTED_PAIRS = 150;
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

export interface EstablishedAttentionGatePredicates {
  readonly poolAgeBlocksAtLeast102: boolean;
  readonly recencyBlocksAtMost3: boolean;
  readonly priorSwapsAtLeast10: boolean;
  readonly distinctPriorRecipientsAtLeast9: boolean;
  readonly buyShareBpsAtLeast6703: boolean;
  readonly passesAll: boolean;
}

export interface EstablishedAttentionMemberInput {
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

export interface EstablishedAttentionEpochInput {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly members: readonly EstablishedAttentionMemberInput[];
}

export interface EstablishedAttentionCausalFeatures {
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

export interface EstablishedAttentionReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly evaluationKind: "established_attention_exogenous_replay";
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly entryBlockNumber: number;
  readonly originalModelRank: number;
  readonly modelScore: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly amountInRaw: typeof ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW;
  readonly causalFeatures: EstablishedAttentionCausalFeatures;
  readonly gatePredicates: EstablishedAttentionGatePredicates;
}

export type EstablishedAttentionSkipReason =
  | "full_v2_embargo"
  | "no_unquarantined_gate_passing_member"
  | "no_unquarantined_gate_failing_member"
  | "original_selected_previously_used"
  | "original_control_previously_used"
  | "both_original_tokens_previously_used";

export interface EstablishedAttentionOriginalChoice {
  readonly tokenAddress: Address;
  readonly originalModelRank: number;
  readonly modelScore: number;
  readonly gatePredicates: EstablishedAttentionGatePredicates;
}

export interface EstablishedAttentionEpochDecision {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly disposition: "emitted" | "skipped";
  readonly skipReason: EstablishedAttentionSkipReason | null;
  readonly priorCohortMembersExcluded: number;
  readonly originalSelected: EstablishedAttentionOriginalChoice | null;
  readonly originalControl: EstablishedAttentionOriginalChoice | null;
}

export interface EstablishedAttentionPairSelection {
  readonly cases: readonly EstablishedAttentionReplayCase[];
  readonly decisions: readonly EstablishedAttentionEpochDecision[];
  readonly consideredMembers: number;
  readonly priorCohortMembersExcluded: number;
  readonly exactScoreTies: number;
  readonly skippedEpochsByReason: Readonly<Record<EstablishedAttentionSkipReason, number>>;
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

interface SourceDigests {
  readonly formalConfiguration: {
    readonly sha256: typeof ESTABLISHED_ATTENTION_CONFIGURATION_SHA256;
    readonly schemaVersion: 1;
  };
  readonly exogenousEpochs: {
    readonly sqliteSha256: string;
    readonly walSha256: string | null;
    readonly fullSnapshotSha256: string;
    readonly buildMetadataSha256: string;
    readonly reportSha256: string;
    readonly buildSchemaVersion: 1;
  };
  readonly frozenModel: {
    readonly sha256: string;
    readonly schemaVersion: 1;
    readonly modelKind: typeof MODEL_KIND;
  };
  readonly v1CohortQuarantine: {
    readonly sha256: string;
    readonly schemaVersion: 1;
    readonly pairCount: typeof V1_EXPECTED_PAIRS;
    readonly tokenCount: number;
  };
  readonly v2CohortQuarantine: {
    readonly sha256: string;
    readonly schemaVersion: 1;
    readonly pairCount: typeof V2_EXPECTED_PAIRS;
    readonly tokenCount: number;
    readonly latestDecisionBlock: typeof V2_LAST_DECISION_BLOCK;
  };
  readonly combinedPriorCohortTokenCount: number;
}

export interface EstablishedAttentionReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly evaluation: {
    readonly firstPermittedDecisionBlock: typeof FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
    readonly lastAvailableDecisionBlock: typeof LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
    readonly maximumPairs: typeof MAXIMUM_ESTABLISHED_ATTENTION_PAIRS;
  };
  readonly fixedQuoteNotionalRaw: typeof ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW;
  readonly quoteAddress: Address;
  readonly sources: SourceDigests;
  readonly cases: readonly EstablishedAttentionReplayCase[];
}

export interface EstablishedAttentionExitPlanCase {
  readonly planCaseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly horizon: "b100" | "b150";
  readonly delayBlocks: 100 | 150;
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly tokenAmountRawSource: "corresponding_entry_replay.tokenReceivedRaw";
}

export interface EstablishedAttentionExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly horizons: readonly [
    { readonly key: "b100"; readonly delayBlocks: 100; readonly promotionEligible: true },
    { readonly key: "b150"; readonly delayBlocks: 150; readonly promotionEligible: false },
  ];
  readonly cases: readonly EstablishedAttentionExitPlanCase[];
}

export interface EstablishedAttentionSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly evaluation: EstablishedAttentionReplayManifest["evaluation"];
  readonly sources: SourceDigests & {
    readonly sourceStability: {
      readonly status: "verified_unchanged";
      readonly method: "file_identity_digest_and_sqlite_data_version_before_after";
    };
  };
  readonly gates: {
    readonly poolAgeBlocksMinimum: 102;
    readonly recencyBlocksMaximum: 3;
    readonly priorSwapsMinimum: 10;
    readonly distinctPriorRecipientsMinimum: 9;
    readonly buyShareBpsMinimum: 6703;
  };
  readonly methodology: {
    readonly ordering: string;
    readonly ranking: string;
    readonly priorCohortQuarantine: string;
    readonly pairing: string;
    readonly reuse: string;
    readonly causalBoundary: string;
    readonly exitPlanning: string;
  };
  readonly summary: {
    readonly sourceScheduledEpochs: number;
    readonly sourceEmittedEpochs: number;
    readonly sourceSkippedEpochs: number;
    readonly epochsInFormalRange: number;
    readonly consideredEpochs: number;
    readonly consideredMembers: number;
    readonly priorCohortMembersExcluded: number;
    readonly emittedPairs: number;
    readonly emittedCases: number;
    readonly exitPlanCases: number;
    readonly skippedEpochs: number;
    readonly skippedEpochsByReason: Readonly<Record<EstablishedAttentionSkipReason, number>>;
    readonly exactScoreTies: number;
    readonly unconsideredEpochsAfterCap: number;
    readonly stopReason: "maximum_pairs_reached" | "frozen_schedule_exhausted";
  };
  readonly epochDecisions: readonly EstablishedAttentionEpochDecision[];
  readonly limitations: readonly string[];
}

export interface SelectSearcherEstablishedAttentionReplayInput {
  readonly configurationPath: string;
  readonly exogenousDatabasePath: string;
  readonly exogenousReportPath: string;
  readonly modelPath: string;
  readonly v1ReplayManifestPath: string;
  readonly v2ReplayManifestPath: string;
  readonly replayOutputPath: string;
  readonly reportOutputPath: string;
  readonly exitPlanOutputPath: string;
}

interface FormalConfiguration {
  readonly modelSha256: string;
  readonly databaseSha256: string;
  readonly reportSha256: string;
}

interface ModelArtifact {
  readonly source: {
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
  };
  readonly model: PublicRankerScoringModel;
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

interface RankedMember {
  readonly member: EstablishedAttentionMemberInput;
  readonly score: number;
  readonly originalModelRank: number;
  readonly gatePredicates: EstablishedAttentionGatePredicates;
}

interface SourceCounts {
  readonly members: number;
  readonly epochs: number;
  readonly earliestBlock: number | null;
  readonly latestBlock: number | null;
}

interface PriorCohortQuarantine {
  readonly tokens: ReadonlySet<string>;
  readonly pairCount: number;
  readonly latestDecisionBlock: number;
}

export function collectEstablishedAttentionPriorCohortTokens(
  v1Value: unknown,
  v2Value: unknown,
): {
  readonly tokens: ReadonlySet<string>;
  readonly v1TokenCount: number;
  readonly v2TokenCount: number;
} {
  assertNoForbiddenInferenceFields(v1Value, "V1 replay manifest");
  assertNoForbiddenInferenceFields(v2Value, "V2 replay manifest");
  const v1 = parsePriorCohort(v1Value, "V1 replay manifest", V1_EXPECTED_PAIRS, "skipped_control");
  const v2 = parsePriorCohort(v2Value, "V2 replay manifest", V2_EXPECTED_PAIRS, "control");
  if (v2.latestDecisionBlock !== V2_LAST_DECISION_BLOCK) {
    throw new Error(`V2 replay quarantine must end at decision block ${V2_LAST_DECISION_BLOCK}`);
  }
  return {
    tokens: new Set([...v1.tokens, ...v2.tokens]),
    v1TokenCount: v1.tokens.size,
    v2TokenCount: v2.tokens.size,
  };
}

export function evaluateEstablishedAttentionGates(
  member: Pick<EstablishedAttentionMemberInput,
  "poolAgeBlocks" | "recencyBlocks" | "priorSwaps" | "distinctPriorRecipients" | "buyShareBps">,
): EstablishedAttentionGatePredicates {
  const poolAgeBlocksAtLeast102 = member.poolAgeBlocks >= 102;
  const recencyBlocksAtMost3 = member.recencyBlocks <= 3;
  const priorSwapsAtLeast10 = member.priorSwaps >= 10;
  const distinctPriorRecipientsAtLeast9 = member.distinctPriorRecipients >= 9;
  const buyShareBpsAtLeast6703 = member.buyShareBps >= 6_703;
  return {
    poolAgeBlocksAtLeast102,
    recencyBlocksAtMost3,
    priorSwapsAtLeast10,
    distinctPriorRecipientsAtLeast9,
    buyShareBpsAtLeast6703,
    passesAll: poolAgeBlocksAtLeast102
      && recencyBlocksAtMost3
      && priorSwapsAtLeast10
      && distinctPriorRecipientsAtLeast9
      && buyShareBpsAtLeast6703,
  };
}

/** Selects deterministic pairs from causal epoch members without reading execution or performance data. */
export function selectEstablishedAttentionPairs(input: {
  readonly epochs: readonly EstablishedAttentionEpochInput[];
  readonly model: PublicRankerScoringModel;
  readonly quarantinedTokens: ReadonlySet<string>;
  readonly maximumPairs?: number;
}): EstablishedAttentionPairSelection {
  validatePublicRankerModel(input.model);
  const maximumPairs = input.maximumPairs === undefined
    ? MAXIMUM_ESTABLISHED_ATTENTION_PAIRS
    : positiveInteger(input.maximumPairs, "maximumPairs");
  if (maximumPairs > MAXIMUM_ESTABLISHED_ATTENTION_PAIRS) {
    throw new RangeError(`maximumPairs must be at most ${MAXIMUM_ESTABLISHED_ATTENTION_PAIRS}`);
  }
  const epochs = input.epochs.map((epoch) => ({
    ...epoch,
    members: epoch.members.map((member) => ({
      ...member,
      poolAddress: normalizeAddress(member.poolAddress, `${epoch.epochId}.poolAddress`),
      tokenAddress: normalizeAddress(member.tokenAddress, `${epoch.epochId}.tokenAddress`),
    })),
  })).sort((left, right) => left.decisionBlock - right.decisionBlock
    || compareStrings(left.epochId, right.epochId));
  validatePureEpochs(epochs);
  const quarantinedTokens = new Set([...input.quarantinedTokens].map((token, index) =>
    normalizeAddress(token, `quarantinedTokens[${index}]`)));
  const usedTokens = new Set<string>();
  const cases: EstablishedAttentionReplayCase[] = [];
  const decisions: EstablishedAttentionEpochDecision[] = [];
  const skippedEpochsByReason = emptySkipCounts();
  let consideredMembers = 0;
  let priorCohortMembersExcluded = 0;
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
      }, input.model),
      gatePredicates: evaluateEstablishedAttentionGates(member),
    })).sort((left, right) => right.score - left.score
      || compareStrings(left.member.tokenAddress, right.member.tokenAddress));
    for (let index = 1; index < ranked.length; index += 1) {
      if (ranked[index - 1]!.score === ranked[index]!.score) exactScoreTies += 1;
    }
    const rankedWithOriginalRanks: RankedMember[] = ranked.map((entry, index) => ({
      ...entry,
      originalModelRank: index + 1,
    }));
    const unquarantined = rankedWithOriginalRanks.filter((entry) => {
      if (!quarantinedTokens.has(entry.member.tokenAddress)) return true;
      priorCohortMembersExcluded += 1;
      return false;
    });
    const originalSelected = unquarantined.find((entry) => entry.gatePredicates.passesAll) ?? null;
    const originalControl = unquarantined.find((entry) => !entry.gatePredicates.passesAll) ?? null;
    const base = {
      epochId: epoch.epochId,
      decisionBlock: epoch.decisionBlock,
      priorCohortMembersExcluded: rankedWithOriginalRanks.length - unquarantined.length,
      originalSelected: originalSelected === null ? null : choiceRecord(originalSelected),
      originalControl: originalControl === null ? null : choiceRecord(originalControl),
    };

    let skipReason: EstablishedAttentionSkipReason | null = null;
    if (epoch.decisionBlock < FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK) {
      skipReason = "full_v2_embargo";
    } else if (originalSelected === null) {
      skipReason = "no_unquarantined_gate_passing_member";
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
    const pairId = `established-attention-${createHash("sha256").update(epoch.epochId).digest("hex").slice(0, 20)}`;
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
    priorCohortMembersExcluded,
    exactScoreTies,
    skippedEpochsByReason,
  };
}

/** Builds the formal V3 cohort and its two frozen block-horizon plans. */
export function selectSearcherEstablishedAttentionReplay(
  input: SelectSearcherEstablishedAttentionReplayInput,
): {
  readonly replay: EstablishedAttentionReplayManifest;
  readonly report: EstablishedAttentionSelectionReport;
  readonly exitPlan: EstablishedAttentionExitPlan;
} {
  const configurationPath = resolve(input.configurationPath);
  const databasePath = resolve(input.exogenousDatabasePath);
  const exogenousReportPath = resolve(input.exogenousReportPath);
  const modelPath = resolve(input.modelPath);
  const v1Path = resolve(input.v1ReplayManifestPath);
  const v2Path = resolve(input.v2ReplayManifestPath);
  const replayPath = resolve(input.replayOutputPath);
  const reportPath = resolve(input.reportOutputPath);
  const exitPlanPath = resolve(input.exitPlanOutputPath);
  const sourcePaths = [configurationPath, databasePath, exogenousReportPath, modelPath, v1Path, v2Path];
  assertDistinctArtifacts(sourcePaths, [replayPath, reportPath, exitPlanPath]);

  const configurationSnapshot = snapshotJson(configurationPath, "formal V3 configuration");
  if (configurationSnapshot.sha256 !== ESTABLISHED_ATTENTION_CONFIGURATION_SHA256) {
    throw new Error("Formal V3 configuration digest does not match the frozen SHA-256");
  }
  const configuration = parseFormalConfiguration(configurationSnapshot.value);
  const databaseSnapshot = snapshotDatabase(databasePath);
  const exogenousReportSnapshot = snapshotJson(exogenousReportPath, "exogenous build report");
  const modelSnapshot = snapshotJson(modelPath, "frozen model");
  const v1Snapshot = snapshotJson(v1Path, "V1 replay manifest");
  const v2Snapshot = snapshotJson(v2Path, "V2 replay manifest");
  validateConfiguredDigests(
    configuration,
    databaseSnapshot,
    exogenousReportSnapshot,
    modelSnapshot,
  );
  assertNoForbiddenInferenceFields(exogenousReportSnapshot.value, "exogenous build report");
  assertNoForbiddenInferenceFields(modelSnapshot.value, "frozen model");
  assertNoForbiddenInferenceFields(v1Snapshot.value, "V1 replay manifest");
  assertNoForbiddenInferenceFields(v2Snapshot.value, "V2 replay manifest");
  const externalBuildReport = parseBuildReport(exogenousReportSnapshot.value);
  const modelArtifact = parseModelArtifact(modelSnapshot.value);
  const priorCohorts = collectEstablishedAttentionPriorCohortTokens(v1Snapshot.value, v2Snapshot.value);
  const quarantinedTokens = priorCohorts.tokens;

  const database = new DatabaseSync(databasePath, { readOnly: true });
  let internalBuildReport: ExogenousBuildReport;
  let buildMetadataSha256: string;
  let epochs: readonly EstablishedAttentionEpochInput[];
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateExactSourceSchema(database);
    const dataVersion = sqliteDataVersion(database);
    const metadata = readBuildMetadata(database);
    internalBuildReport = metadata.report;
    buildMetadataSha256 = metadata.sha256;
    if (JSON.stringify(internalBuildReport) !== JSON.stringify(externalBuildReport)) {
      throw new Error("External exogenous report does not match database build metadata");
    }
    const counts = readSourceCounts(database);
    validateBuildReport(internalBuildReport, counts);
    validateCrossSourceContract(internalBuildReport, modelArtifact);
    epochs = readEpochs(
      database,
      FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
      LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    );
    validateEpochSchedule(epochs, internalBuildReport);
    if (sqliteDataVersion(database) !== dataVersion) {
      throw new Error("Exogenous database changed while established-attention cases were selected");
    }
  } finally {
    database.close();
  }

  assertDatabaseStable(databaseSnapshot);
  for (const snapshot of [configurationSnapshot, exogenousReportSnapshot, modelSnapshot, v1Snapshot, v2Snapshot]) {
    assertJsonStable(snapshot);
  }

  const sources: SourceDigests = {
    formalConfiguration: {
      sha256: ESTABLISHED_ATTENTION_CONFIGURATION_SHA256,
      schemaVersion: 1,
    },
    exogenousEpochs: {
      sqliteSha256: databaseSnapshot.sha256,
      walSha256: databaseSnapshot.walSha256,
      fullSnapshotSha256: combinedDatabaseHash(databaseSnapshot),
      buildMetadataSha256,
      reportSha256: exogenousReportSnapshot.sha256,
      buildSchemaVersion: 1,
    },
    frozenModel: {
      sha256: modelSnapshot.sha256,
      schemaVersion: 1,
      modelKind: MODEL_KIND,
    },
    v1CohortQuarantine: {
      sha256: v1Snapshot.sha256,
      schemaVersion: 1,
      pairCount: V1_EXPECTED_PAIRS,
      tokenCount: priorCohorts.v1TokenCount,
    },
    v2CohortQuarantine: {
      sha256: v2Snapshot.sha256,
      schemaVersion: 1,
      pairCount: V2_EXPECTED_PAIRS,
      tokenCount: priorCohorts.v2TokenCount,
      latestDecisionBlock: V2_LAST_DECISION_BLOCK,
    },
    combinedPriorCohortTokenCount: quarantinedTokens.size,
  };
  const selection = selectEstablishedAttentionPairs({
    epochs,
    model: modelArtifact.model,
    quarantinedTokens,
    maximumPairs: MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
  });
  const evaluation = {
    firstPermittedDecisionBlock: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    lastAvailableDecisionBlock: LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    maximumPairs: MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
  } as const;
  const replay: EstablishedAttentionReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation,
    fixedQuoteNotionalRaw: ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW,
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    sources,
    cases: selection.cases,
  };
  const exitPlan = buildExitPlan(selection.cases);
  const report: EstablishedAttentionSelectionReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation,
    sources: {
      ...sources,
      sourceStability: {
        status: "verified_unchanged",
        method: "file_identity_digest_and_sqlite_data_version_before_after",
      },
    },
    gates: {
      poolAgeBlocksMinimum: 102,
      recencyBlocksMaximum: 3,
      priorSwapsMinimum: 10,
      distinctPriorRecipientsMinimum: 9,
      buyShareBpsMinimum: 6_703,
    },
    methodology: {
      ordering: "Epochs are considered by ascending decision block and epoch id, with at most one pair per epoch.",
      ranking: "Every member receives one frozen-model score; descending score ties use lowercase token address.",
      priorCohortQuarantine: "Every V1 and V2 selected or control token is removed before either original choice is identified; the V2 manifest must contain all 150 pairs.",
      pairing: "The original selected choice is the highest-ranked member passing all five gates and the original control is the highest-ranked member failing at least one gate.",
      reuse: "A token is permanently unavailable after first emitted use. If either original choice was used, the epoch is skipped without rank fallthrough.",
      causalBoundary: "Only fields fixed through decision block minus one are scored, and the first permitted decision block follows the full V2 embargo.",
      exitPlanning: "Each frozen entry case has B100 and B150 full-inventory block plans; only B100 is promotion eligible.",
    },
    summary: {
      sourceScheduledEpochs: internalBuildReport.summary.scheduledEpochs,
      sourceEmittedEpochs: internalBuildReport.summary.emittedEpochs,
      sourceSkippedEpochs: internalBuildReport.summary.skippedEpochs,
      epochsInFormalRange: epochs.length,
      consideredEpochs: selection.decisions.length,
      consideredMembers: selection.consideredMembers,
      priorCohortMembersExcluded: selection.priorCohortMembersExcluded,
      emittedPairs: selection.cases.length / 2,
      emittedCases: selection.cases.length,
      exitPlanCases: exitPlan.cases.length,
      skippedEpochs: selection.decisions.filter((decision) => decision.disposition === "skipped").length,
      skippedEpochsByReason: selection.skippedEpochsByReason,
      exactScoreTies: selection.exactScoreTies,
      unconsideredEpochsAfterCap: epochs.length - selection.decisions.length,
      stopReason: selection.cases.length / 2 === MAXIMUM_ESTABLISHED_ATTENTION_PAIRS
        ? "maximum_pairs_reached"
        : "frozen_schedule_exhausted",
    },
    epochDecisions: selection.decisions,
    limitations: [
      "The causal source has activity counts but no historical depth, route quality, or fee-tier enrichment.",
      "A frozen ranking score and established-attention gates do not establish economic viability.",
      "Routing-recipient breadth does not establish independent wallets or economic participants.",
    ],
  };

  assertNoForbiddenInferenceFields(replay, "base replay output");
  assertNoForbiddenInferenceFields(report, "selection report output");
  assertNoForbiddenInferenceFields(exitPlan, "exit plan output");
  writeOutputsAtomically([
    [replayPath, replay],
    [reportPath, report],
    [exitPlanPath, exitPlan],
  ], sourcePaths);
  return { replay, report, exitPlan };
}

export function buildEstablishedAttentionExitPlan(
  cases: readonly EstablishedAttentionReplayCase[],
): EstablishedAttentionExitPlan {
  return buildExitPlan(cases);
}

function buildExitPlan(cases: readonly EstablishedAttentionReplayCase[]): EstablishedAttentionExitPlan {
  const horizons = [
    { key: "b100", delayBlocks: 100, promotionEligible: true },
    { key: "b150", delayBlocks: 150, promotionEligible: false },
  ] as const;
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    horizons,
    cases: cases.flatMap((entry) => horizons.map((horizon): EstablishedAttentionExitPlanCase => ({
      planCaseId: `${entry.caseId}-${horizon.key}`,
      entryCaseId: entry.caseId,
      pairId: entry.pairId,
      role: entry.role,
      horizon: horizon.key,
      delayBlocks: horizon.delayBlocks,
      entryBlockNumber: entry.entryBlockNumber,
      exitBlockNumber: safeAdd(entry.entryBlockNumber, horizon.delayBlocks, `${entry.caseId}/${horizon.key}`),
      ammVersion: entry.ammVersion,
      poolAddress: entry.poolAddress,
      tokenAddress: entry.tokenAddress,
      quoteAddress: entry.quoteAddress,
      tokenAmountRawSource: "corresponding_entry_replay.tokenReceivedRaw",
    }))),
  };
}

function replayCase(
  epoch: EstablishedAttentionEpochInput,
  ranked: RankedMember,
  pairId: string,
  role: "selected" | "control",
): EstablishedAttentionReplayCase {
  const member = ranked.member;
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    role,
    evaluationKind: "established_attention_exogenous_replay",
    epochId: epoch.epochId,
    decisionBlock: epoch.decisionBlock,
    entryBlockNumber: epoch.decisionBlock,
    originalModelRank: ranked.originalModelRank,
    modelScore: ranked.score,
    ammVersion: member.ammVersion,
    poolAddress: getAddress(member.poolAddress),
    tokenAddress: getAddress(member.tokenAddress),
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    amountInRaw: ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW,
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

function choiceRecord(ranked: RankedMember): EstablishedAttentionOriginalChoice {
  return {
    tokenAddress: getAddress(ranked.member.tokenAddress),
    originalModelRank: ranked.originalModelRank,
    modelScore: ranked.score,
    gatePredicates: ranked.gatePredicates,
  };
}

function emptySkipCounts(): Record<EstablishedAttentionSkipReason, number> {
  return {
    full_v2_embargo: 0,
    no_unquarantined_gate_passing_member: 0,
    no_unquarantined_gate_failing_member: 0,
    original_selected_previously_used: 0,
    original_control_previously_used: 0,
    both_original_tokens_previously_used: 0,
  };
}

function validatePureEpochs(epochs: readonly EstablishedAttentionEpochInput[]): void {
  const seenEpochIds = new Set<string>();
  const seenBlocks = new Set<number>();
  for (const epoch of epochs) {
    const decisionBlock = nonNegativeInteger(epoch.decisionBlock, `${epoch.epochId}.decisionBlock`);
    if (epoch.epochId !== `exogenous-${decisionBlock}`) {
      throw new Error(`Malformed exogenous epoch id for decision block ${decisionBlock}`);
    }
    if (seenEpochIds.has(epoch.epochId) || seenBlocks.has(decisionBlock)) {
      throw new Error(`Duplicate exogenous epoch: ${epoch.epochId}`);
    }
    seenEpochIds.add(epoch.epochId);
    seenBlocks.add(decisionBlock);
    if (epoch.members.length < 2) throw new Error(`Exogenous epoch has fewer than two members: ${epoch.epochId}`);
    const seenTokens = new Set<string>();
    for (const member of epoch.members) {
      const token = normalizeAddress(member.tokenAddress, `${epoch.epochId}.tokenAddress`);
      normalizeAddress(member.poolAddress, `${epoch.epochId}.poolAddress`);
      if (seenTokens.has(token)) throw new Error(`Duplicate token in exogenous epoch ${epoch.epochId}: ${token}`);
      seenTokens.add(token);
      validateMember(member, epoch.epochId, decisionBlock);
    }
  }
}

function validateMember(member: EstablishedAttentionMemberInput, epochId: string, decisionBlock: number): void {
  nonNegativeInteger(member.createdBlock, `${epochId}.createdBlock`);
  positiveInteger(member.priorSwaps, `${epochId}.priorSwaps`);
  nonNegativeInteger(member.priorBuys, `${epochId}.priorBuys`);
  nonNegativeInteger(member.priorSells, `${epochId}.priorSells`);
  nonNegativeInteger(member.distinctPriorRecipients, `${epochId}.distinctPriorRecipients`);
  nonNegativeInteger(member.lastSwapBlock, `${epochId}.lastSwapBlock`);
  positiveInteger(member.poolAgeBlocks, `${epochId}.poolAgeBlocks`);
  integerInRange(member.buyShareBps, 0, 10_000, `${epochId}.buyShareBps`);
  positiveInteger(member.recencyBlocks, `${epochId}.recencyBlocks`);
  if (member.createdBlock >= decisionBlock
    || member.lastSwapBlock >= decisionBlock
    || member.poolAgeBlocks !== decisionBlock - member.createdBlock
    || member.recencyBlocks !== decisionBlock - member.lastSwapBlock
    || member.priorBuys + member.priorSells > member.priorSwaps
    || member.distinctPriorRecipients > member.priorSwaps
    || member.buyShareBps !== Math.floor(member.priorBuys * 10_000 / member.priorSwaps)) {
    throw new Error(`Noncausal or inconsistent public fields in ${epochId}/${member.tokenAddress}`);
  }
}

function parseFormalConfiguration(value: unknown): FormalConfiguration {
  const root = record(value, "formal V3 configuration");
  literal(root.schemaVersion, 1, "formal V3 schemaVersion");
  literal(
    root.status,
    "preregistered_before_formal_v3_cohort_materialization_or_any_v3_entry_exit_or_return_query",
    "formal V3 status",
  );
  literal(root.researchOnly, true, "formal V3 researchOnly");
  const provenance = record(root.provenance, "formal V3 provenance");
  literal(
    provenance.frozenModelPath,
    "data/research/searcher-public-ranker-5eb1-development-v1.json",
    "formal V3 frozenModelPath",
  );
  literal(
    provenance.actorFreeEpochDatabasePath,
    "data/research/searcher-exogenous-epochs-v1.sqlite",
    "formal V3 exogenous database path",
  );
  literal(
    provenance.actorFreeEpochReportPath,
    "data/research/searcher-exogenous-epochs-v1-report.json",
    "formal V3 exogenous report path",
  );

  const gate = record(root.actorDerivedGate, "formal V3 gate");
  literal(gate.minimumPoolAgeBlocks, 102, "formal V3 minimumPoolAgeBlocks");
  literal(gate.maximumLastSwapRecencyBlocks, 3, "formal V3 maximumLastSwapRecencyBlocks");
  literal(gate.minimumPriorSwaps600Blocks, 10, "formal V3 minimumPriorSwaps600Blocks");
  literal(
    gate.minimumDistinctPriorRoutingRecipients600Blocks,
    9,
    "formal V3 minimumDistinctPriorRoutingRecipients600Blocks",
  );
  literal(gate.minimumBuyShareBps600Blocks, 6_703, "formal V3 minimumBuyShareBps600Blocks");
  literal(gate.forbidThresholdWeakening, true, "formal V3 forbidThresholdWeakening");

  const quarantine = record(root.quarantine, "formal V3 quarantine");
  literal(quarantine.v2FormalLastDecisionBlock, V2_LAST_DECISION_BLOCK, "formal V3 v2FormalLastDecisionBlock");
  literal(quarantine.fullEmbargoBlocks, FULL_EMBARGO_BLOCKS, "formal V3 fullEmbargoBlocks");
  literal(
    quarantine.firstPermittedDecisionBlock,
    FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    "formal V3 firstPermittedDecisionBlock",
  );
  literal(
    quarantine.lastAvailableFrozenDecisionBlock,
    LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    "formal V3 lastAvailableFrozenDecisionBlock",
  );
  literal(quarantine.excludeEveryDevelopmentUniverseToken, true, "formal V3 development token exclusion");
  literal(quarantine.excludeEveryV1SelectedAndControlToken, true, "formal V3 V1 token exclusion");
  literal(
    quarantine.excludeEveryV2SelectedAndControlTokenIncludingPriceExcludedTail,
    true,
    "formal V3 V2 token exclusion",
  );
  if (FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK !== V2_LAST_DECISION_BLOCK + FULL_EMBARGO_BLOCKS + 1) {
    throw new Error("Internal V3 embargo boundary is inconsistent");
  }

  const selection = record(root.caseSelection, "formal V3 caseSelection");
  literal(selection.schedule, "existing_actor_free_100_block_arithmetic_epochs", "formal V3 schedule");
  literal(selection.order, "decision_block_ascending", "formal V3 order");
  literal(
    selection.selected,
    "original_highest_frozen_model_score_member_passing_every_actor_derived_gate",
    "formal V3 selected policy",
  );
  literal(
    selection.control,
    "original_highest_frozen_model_score_member_failing_at_least_one_actor_derived_gate",
    "formal V3 control policy",
  );
  literal(selection.maximumPairs, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS, "formal V3 maximumPairs");
  literal(selection.maximumPairsPerEpoch, 1, "formal V3 maximumPairsPerEpoch");
  literal(
    selection.tokenReuse,
    "permanent_cohort_quarantine_after_first_selected_or_control_use",
    "formal V3 tokenReuse",
  );
  literal(
    selection.usedOriginalCandidatePolicy,
    "skip_entire_epoch_without_rank_fallthrough",
    "formal V3 usedOriginalCandidatePolicy",
  );
  literal(
    selection.stopRule,
    "first_200_valid_unique_pairs_or_exhaust_frozen_schedule",
    "formal V3 stopRule",
  );
  literal(selection.forbidOutcomeAwareReplacement, true, "formal V3 replacement policy");

  const execution = record(root.executionReplay, "formal V3 executionReplay");
  literal(execution.fixedQuoteNotionalRaw, ESTABLISHED_ATTENTION_FIXED_QUOTE_NOTIONAL_RAW, "formal V3 notional");
  literal(execution.quoteAsset, "canonical_WETH", "formal V3 quoteAsset");
  literal(execution.featureCutoff, "decision_block_minus_1", "formal V3 featureCutoff");
  literal(execution.entryForkBlock, "decision_block", "formal V3 entryForkBlock");
  literal(execution.primaryExitForkBlock, "decision_block_plus_100", "formal V3 primaryExitForkBlock");
  literal(execution.diagnosticExitForkBlock, "decision_block_plus_150", "formal V3 diagnosticExitForkBlock");
  literal(execution.forbidCrossHorizonResultReuse, true, "formal V3 cross-horizon policy");

  return {
    modelSha256: sha256Digest(provenance.frozenModelSha256, "formal V3 frozenModelSha256"),
    databaseSha256: sha256Digest(
      provenance.actorFreeEpochDatabaseSha256,
      "formal V3 exogenous database SHA-256",
    ),
    reportSha256: sha256Digest(provenance.actorFreeEpochReportSha256, "formal V3 exogenous report SHA-256"),
  };
}

function validateConfiguredDigests(
  configuration: FormalConfiguration,
  database: DatabaseSnapshot,
  exogenousReport: JsonSnapshot,
  model: JsonSnapshot,
): void {
  if (configuration.databaseSha256 !== database.sha256) {
    throw new Error("Exogenous database digest does not match the formal V3 configuration");
  }
  if (configuration.reportSha256 !== exogenousReport.sha256) {
    throw new Error("Exogenous report digest does not match the formal V3 configuration");
  }
  if (configuration.modelSha256 !== model.sha256) {
    throw new Error("Frozen model digest does not match the formal V3 configuration");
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

function parsePriorCohort(
  value: unknown,
  label: string,
  expectedPairs: number,
  controlRole: "control" | "skipped_control",
): PriorCohortQuarantine {
  const root = record(value, label);
  literal(root.schemaVersion, 1, `${label} schemaVersion`);
  if (!Array.isArray(root.cases) || root.cases.length !== expectedPairs * 2) {
    throw new Error(`${label} must contain exactly ${expectedPairs * 2} cases`);
  }
  const pairs = new Map<string, Set<string>>();
  const tokens = new Set<string>();
  let latestDecisionBlock = -1;
  for (let index = 0; index < root.cases.length; index += 1) {
    const entry = record(root.cases[index], `${label} cases[${index}]`);
    const pairId = nonEmptyString(entry.pairId, `${label} cases[${index}].pairId`);
    const role = nonEmptyString(entry.role, `${label} cases[${index}].role`);
    if (role !== "selected" && role !== controlRole) {
      throw new Error(`${label} cases[${index}].role is not selected or ${controlRole}`);
    }
    const pairRoles = pairs.get(pairId) ?? new Set<string>();
    if (pairRoles.has(role)) throw new Error(`${label} pair ${pairId} repeats role ${role}`);
    pairRoles.add(role);
    pairs.set(pairId, pairRoles);
    const token = normalizeAddress(entry.tokenAddress, `${label} cases[${index}].tokenAddress`);
    if (tokens.has(token)) throw new Error(`${label} reuses token ${token}`);
    tokens.add(token);
    latestDecisionBlock = Math.max(
      latestDecisionBlock,
      nonNegativeInteger(entry.decisionBlock, `${label} cases[${index}].decisionBlock`),
    );
  }
  if (pairs.size !== expectedPairs
    || [...pairs.values()].some((roles) => !roles.has("selected") || !roles.has(controlRole))) {
    throw new Error(`${label} must contain exactly one selected and one control case per pair`);
  }
  return { tokens, pairCount: pairs.size, latestDecisionBlock };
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
  assertNoForbiddenInferenceFields(value, "database build metadata");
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
    || summary.latestEmittedBlock !== counts.latestBlock
    || summary.latestScheduledBlock !== LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK) {
    throw new Error("Exogenous build metadata counts or schedule do not match the source rows and V3 freeze");
  }
  if (configuration.evaluationStartBlock
    <= configuration.developmentLatestDecisionBlock + configuration.embargoBlocks) {
    throw new Error("Exogenous source does not preserve its declared development embargo");
  }
}

function validateCrossSourceContract(report: ExogenousBuildReport, model: ModelArtifact): void {
  if (model.source.developmentEndBlock !== report.configuration.developmentLatestDecisionBlock
    || model.source.trailingWindowBlocks !== report.configuration.trailingWindowBlocks
    || FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK < report.configuration.evaluationStartBlock
    || LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK > report.configuration.evaluationEndBlock) {
    throw new Error("Frozen model, V3 configuration, and exogenous source timing contracts do not match exactly");
  }
}

function validateEpochSchedule(
  epochs: readonly EstablishedAttentionEpochInput[],
  report: ExogenousBuildReport,
): void {
  for (const epoch of epochs) {
    if (epoch.decisionBlock < FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK
      || epoch.decisionBlock > LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK
      || (epoch.decisionBlock - report.configuration.evaluationStartBlock)
        % report.configuration.cadenceBlocks !== 0) {
      throw new Error(`Exogenous epoch is outside the frozen arithmetic schedule: ${epoch.epochId}`);
    }
  }
}

function readEpochs(
  database: DatabaseSync,
  startBlock: number,
  endBlock: number,
): readonly EstablishedAttentionEpochInput[] {
  const rows = database.prepare(`
    SELECT epoch_id, decision_block, pool_address, token_address, amm_version,
      created_block, prior_swaps, prior_buys, prior_sells,
      distinct_prior_recipients, last_swap_block, pool_age_blocks,
      buy_share_bps, recency_blocks
    FROM exogenous_epoch_members
    WHERE decision_block BETWEEN ? AND ?
    ORDER BY decision_block, epoch_id, lower(token_address)
  `).all(startBlock, endBlock) as unknown as MemberRow[];
  const epochs: { epochId: string; decisionBlock: number; members: EstablishedAttentionMemberInput[] }[] = [];
  let current: { epochId: string; decisionBlock: number; members: EstablishedAttentionMemberInput[] } | null = null;
  for (const row of rows) {
    const epochId = nonEmptyString(row.epoch_id, "epoch_id");
    const decisionBlock = nonNegativeInteger(row.decision_block, `${epochId}.decision_block`);
    if (current === null || current.epochId !== epochId) {
      current = { epochId, decisionBlock, members: [] };
      epochs.push(current);
    } else if (current.decisionBlock !== decisionBlock) {
      throw new Error(`Exogenous epoch spans multiple decision blocks: ${epochId}`);
    }
    current.members.push(parseMember(row, epochId, decisionBlock));
  }
  validatePureEpochs(epochs);
  return epochs;
}

function parseMember(row: MemberRow, epochId: string, decisionBlock: number): EstablishedAttentionMemberInput {
  if (row.amm_version !== "v2" && row.amm_version !== "v3") {
    throw new TypeError(`${epochId}.amm_version must be v2 or v3`);
  }
  const member: EstablishedAttentionMemberInput = {
    poolAddress: normalizeAddress(row.pool_address, `${epochId}.pool_address`),
    tokenAddress: normalizeAddress(row.token_address, `${epochId}.token_address`),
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
  validateMember(member, epochId, decisionBlock);
  return member;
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
    throw new Error("Exogenous database changed while established-attention cases were selected");
  }
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || sha256File(snapshot.path) !== snapshot.sha256) {
    throw new Error(`Source JSON changed while established-attention cases were selected: ${snapshot.path}`);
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
  outputs: readonly (readonly [string, unknown])[],
  sourcePaths: readonly string[],
): void {
  const temporaryOutputs = outputs.map(([path, value]) => [`${path}.tmp-${process.pid}`, value] as const);
  assertDistinctArtifacts(sourcePaths, [
    ...outputs.map(([path]) => path),
    ...temporaryOutputs.map(([path]) => path),
  ]);
  for (const [path] of outputs) mkdirSync(dirname(path), { recursive: true });
  for (const [path] of temporaryOutputs) rmSync(path, { force: true });
  try {
    for (const [path, value] of temporaryOutputs) {
      writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    }
    for (let index = 0; index < outputs.length; index += 1) {
      renameSync(temporaryOutputs[index]![0], outputs[index]![0]);
    }
  } catch (error) {
    for (const [path] of temporaryOutputs) rmSync(path, { force: true });
    throw error;
  }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const resolvedOutputs = outputs.map((output) => resolve(output));
  for (let index = 0; index < resolvedOutputs.length; index += 1) {
    for (let other = index + 1; other < resolvedOutputs.length; other += 1) {
      if (pathsReferToSameFile(resolvedOutputs[index]!, resolvedOutputs[other]!)) {
        throw new Error("Established-attention outputs must be distinct artifacts");
      }
    }
    for (const source of sources) {
      if (pathsReferToSameFile(source, resolvedOutputs[index]!)) {
        throw new Error("Established-attention outputs may not overwrite or alias source artifacts");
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

function assertNoForbiddenInferenceFields(value: unknown, label: string): void {
  const forbidden = /actor|outcome|transaction|return/iu;
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const entry of current) visit(entry);
      return;
    }
    if (typeof current !== "object" || current === null) return;
    for (const [key, entry] of Object.entries(current)) {
      if (forbidden.test(key)) throw new Error(`${label} contains forbidden inference field: ${key}`);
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

function compareStrings(left: string, right: string): number {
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

function safeAdd(left: number, right: number, field: string): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) throw new RangeError(`${field} exceeds the safe integer range`);
  return sum;
}

export function main(): void {
  const [
    configurationPath,
    exogenousDatabasePath,
    exogenousReportPath,
    modelPath,
    v1ReplayManifestPath,
    v2ReplayManifestPath,
    replayOutputPath,
    reportOutputPath,
    exitPlanOutputPath,
  ] = process.argv.slice(2);
  if (configurationPath === undefined
    || exogenousDatabasePath === undefined
    || exogenousReportPath === undefined
    || modelPath === undefined
    || v1ReplayManifestPath === undefined
    || v2ReplayManifestPath === undefined
    || replayOutputPath === undefined
    || reportOutputPath === undefined
    || exitPlanOutputPath === undefined) {
    throw new Error("Usage: select-searcher-established-attention-replay <v3-config.json> <exogenous.sqlite> <exogenous-report.json> <frozen-model.json> <v1-replay.json> <v2-replay.json> <base-replay.json> <selection-report.json> <exit-plan.json>");
  }
  const result = selectSearcherEstablishedAttentionReplay({
    configurationPath,
    exogenousDatabasePath,
    exogenousReportPath,
    modelPath,
    v1ReplayManifestPath,
    v2ReplayManifestPath,
    replayOutputPath,
    reportOutputPath,
    exitPlanOutputPath,
  });
  console.log(JSON.stringify({
    replayOutputPath: resolve(replayOutputPath),
    reportOutputPath: resolve(reportOutputPath),
    exitPlanOutputPath: resolve(exitPlanOutputPath),
    summary: result.report.summary,
  }, null, 2));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
