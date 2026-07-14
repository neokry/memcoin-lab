import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import {
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleManifest,
} from "../oracle/types.js";

export const ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW = "14000000000000000";
export const FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK = 6_790_893;
export const LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK = 7_354_492;
export const MAXIMUM_ESTABLISHED_ATTENTION_PAIRS = 200;

const EXACT_V3_PREREGISTRATION_SHA256 = "4a44095b73e0b2e5d9bfc63d7007eeea59c210d0f4b2de9ee53bfb4eb2a5d56f";
const FROZEN_MODEL_SHA256 = "3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7";
const EXOGENOUS_DATABASE_SHA256 = "f5d5f95e092a06b7b16feba1f225f63b43a20d45c6b8093ddb9147474fc87451";
const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const SHA256 = /^[0-9a-f]{64}$/u;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;

type BaseRole = "selected" | "control";
type EvaluatorRole = "selected" | "skipped_control";
type HorizonKey = "b100" | "b150";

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

export interface EstablishedAttentionGatePredicates {
  readonly poolAgeBlocksAtLeast102: boolean;
  readonly recencyBlocksAtMost3: boolean;
  readonly priorSwapsAtLeast10: boolean;
  readonly distinctPriorRecipientsAtLeast9: boolean;
  readonly buyShareBpsAtLeast6703: boolean;
  readonly passesAll: boolean;
}

export interface EstablishedAttentionReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: BaseRole;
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
  readonly amountInRaw: typeof ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW;
  readonly causalFeatures: EstablishedAttentionCausalFeatures;
  readonly gatePredicates: EstablishedAttentionGatePredicates;
}

export interface EstablishedAttentionReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly evaluation: {
    readonly firstPermittedDecisionBlock: typeof FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
    readonly lastAvailableDecisionBlock: typeof LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
    readonly maximumPairs: typeof MAXIMUM_ESTABLISHED_ATTENTION_PAIRS;
  };
  readonly fixedQuoteNotionalRaw: typeof ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW;
  readonly quoteAddress: Address;
  readonly sources: Readonly<Record<string, unknown>>;
  readonly cases: readonly EstablishedAttentionReplayCase[];
}

export interface EstablishedAttentionSelectorExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: EvaluatorRole;
  readonly chronologySplit: "evaluation";
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: null;
  readonly horizonKey: HorizonKey;
  readonly tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw";
  readonly executabilityStatus: "unresolved_until_entry_and_exit_exact_replay";
}

export interface EstablishedAttentionSelectorExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly cases: readonly EstablishedAttentionSelectorExitPlanCase[];
}

export interface EstablishedAttentionRegistryMetadata {
  readonly poolAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly registrySource: "factory_log" | "research_seed";
  readonly validationStatus: "validated_against_frozen_pool_registry";
}

export interface EstablishedAttentionOracleCaseAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: EvaluatorRole;
  readonly controlOrdinal: null | 1;
  readonly chronologySplit: "evaluation";
  readonly causalFeatures: EstablishedAttentionCausalFeatures;
  readonly modelProvenance: {
    readonly evaluationKind: "established_attention_exogenous_replay";
    readonly originalModelRank: number;
    readonly modelScore: number;
    readonly frozenModelSha256: typeof FROZEN_MODEL_SHA256;
    readonly modelKind: typeof MODEL_KIND;
    readonly gatePredicates: EstablishedAttentionGatePredicates;
  };
  readonly registryMetadata: EstablishedAttentionRegistryMetadata;
}

export interface EstablishedAttentionOracleAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly pairCount: number;
  readonly source: {
    readonly baseManifestPath: string;
    readonly baseManifestSha256: string;
    readonly baseManifestSchemaVersion: 1;
    readonly baseManifestSources: Readonly<Record<string, unknown>>;
    readonly selectorExitPlanPath: string;
    readonly selectorExitPlanSha256: string;
    readonly selectorExitPlanSchemaVersion: 1;
    readonly preregistrationPath: string;
    readonly preregistrationSha256: typeof EXACT_V3_PREREGISTRATION_SHA256;
    readonly preregistrationSchemaVersion: 1;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly poolRegistrySchema: "pool_record_array_v1";
    readonly frozenModelSha256: typeof FROZEN_MODEL_SHA256;
    readonly stabilityCheck: "file_identity_digest_before_after";
    readonly executionPolicy: {
      readonly fixedQuoteNotionalRaw: typeof ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW;
      readonly quoteAsset: "canonical_WETH";
      readonly featureCutoff: "decision_block_minus_1";
      readonly entryBlockOffset: 1;
      readonly entryForkBlock: "decision_block";
      readonly primaryExitForkBlock: "decision_block_plus_100";
      readonly diagnosticExitForkBlock: "decision_block_plus_150";
      readonly historicalBaseFeeMultiplierBps: 20_000;
    };
  };
  readonly cases: Readonly<Record<string, EstablishedAttentionOracleCaseAttribution>>;
}

export interface BuildSearcherEstablishedAttentionOracleCasesInput {
  readonly baseManifestPath: string;
  readonly selectorExitPlanPath: string;
  readonly preregistrationPath: string;
  readonly poolRegistryPath: string;
  readonly oracleManifestOutputPath: string;
  readonly attributionSidecarOutputPath: string;
  readonly selectorExitPlanOutputPath: string;
}

export interface BuiltSearcherEstablishedAttentionOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: EstablishedAttentionOracleAttributionSidecar;
  readonly selectorExitPlan: EstablishedAttentionSelectorExitPlan;
}

interface JsonSnapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface FrozenPoolRecord {
  readonly address: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly source: "factory_log" | "research_seed";
}

interface V3Preregistration {
  readonly generatedAt: number;
  readonly frozenModelSha256: typeof FROZEN_MODEL_SHA256;
  readonly exogenousDatabaseSha256: typeof EXOGENOUS_DATABASE_SHA256;
}

interface EnrichedPool {
  readonly feeTier: number | null;
  readonly metadata: EstablishedAttentionRegistryMetadata;
}

interface SelectorNativeExitPlanCase {
  readonly planCaseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: BaseRole;
  readonly horizon: HorizonKey;
  readonly delayBlocks: 100 | 150;
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly tokenAmountRawSource: "corresponding_entry_replay.tokenReceivedRaw";
}

/** Converts the frozen V3 established-attention selection into exact replay entry inputs. */
export function buildSearcherEstablishedAttentionOracleCases(
  input: BuildSearcherEstablishedAttentionOracleCasesInput,
): BuiltSearcherEstablishedAttentionOracleCases {
  const paths = resolvePaths(input);
  const sourcePaths = [
    paths.baseManifestPath,
    paths.selectorExitPlanPath,
    paths.preregistrationPath,
    paths.poolRegistryPath,
  ];
  const outputPaths = [
    paths.oracleManifestOutputPath,
    paths.attributionSidecarOutputPath,
    paths.selectorExitPlanOutputPath,
  ];
  assertDistinctArtifacts(sourcePaths, outputPaths);

  const baseSnapshot = snapshotJson(paths.baseManifestPath, "established-attention replay manifest");
  const planSnapshot = snapshotJson(paths.selectorExitPlanPath, "established-attention selector exit plan");
  const preregistrationSnapshot = snapshotJson(paths.preregistrationPath, "v3 preregistration");
  const registrySnapshot = snapshotJson(paths.poolRegistryPath, "pool registry");
  const preregistration = parsePreregistration(preregistrationSnapshot);
  const base = parseBaseManifest(baseSnapshot.value);
  const selectorExitPlan = parseSelectorExitPlan(planSnapshot.value, preregistration.generatedAt);
  const pools = parsePoolRegistry(registrySnapshot.value);
  validateSourceBinding(base, preregistrationSnapshot, preregistration, registrySnapshot.sha256);
  const enrichedPools = base.cases.map((candidate) => enrichPool(candidate, pools));
  validateExitPlan(base.cases, selectorExitPlan);

  const oracleCases: OracleCase[] = [];
  const attributions: Record<string, EstablishedAttentionOracleCaseAttribution> = {};
  for (let index = 0; index < base.cases.length; index += 1) {
    const candidate = base.cases[index]!;
    const pool = enrichedPools[index]!;
    const role = evaluatorRole(candidate.role);
    oracleCases.push({
      caseId: candidate.caseId,
      ammVersion: candidate.ammVersion,
      blockNumber: candidate.decisionBlock,
      poolAddress: candidate.poolAddress,
      tokenAddress: candidate.tokenAddress,
      quoteAddress: candidate.quoteAddress,
      amountInRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
      ...(pool.feeTier === null ? {} : { feeTier: pool.feeTier }),
    });
    attributions[candidate.caseId] = {
      pairId: candidate.pairId,
      choiceEventId: candidate.epochId,
      role,
      controlOrdinal: role === "selected" ? null : 1,
      chronologySplit: "evaluation",
      causalFeatures: candidate.causalFeatures,
      modelProvenance: {
        evaluationKind: candidate.evaluationKind,
        originalModelRank: candidate.originalModelRank,
        modelScore: candidate.modelScore,
        frozenModelSha256: FROZEN_MODEL_SHA256,
        modelKind: MODEL_KIND,
        gatePredicates: candidate.gatePredicates,
      },
      registryMetadata: pool.metadata,
    };
  }

  const oracleManifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: preregistration.generatedAt,
    cases: oracleCases,
  });
  const attributionSidecar: EstablishedAttentionOracleAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: preregistration.generatedAt,
    pairCount: base.cases.length / 2,
    source: {
      baseManifestPath: paths.baseManifestPath,
      baseManifestSha256: baseSnapshot.sha256,
      baseManifestSchemaVersion: 1,
      baseManifestSources: base.sources,
      selectorExitPlanPath: paths.selectorExitPlanPath,
      selectorExitPlanSha256: planSnapshot.sha256,
      selectorExitPlanSchemaVersion: 1,
      preregistrationPath: paths.preregistrationPath,
      preregistrationSha256: EXACT_V3_PREREGISTRATION_SHA256,
      preregistrationSchemaVersion: 1,
      poolRegistryPath: paths.poolRegistryPath,
      poolRegistrySha256: registrySnapshot.sha256,
      poolRegistrySchema: "pool_record_array_v1",
      frozenModelSha256: FROZEN_MODEL_SHA256,
      stabilityCheck: "file_identity_digest_before_after",
      executionPolicy: {
        fixedQuoteNotionalRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
        quoteAsset: "canonical_WETH",
        featureCutoff: "decision_block_minus_1",
        entryBlockOffset: 1,
        entryForkBlock: "decision_block",
        primaryExitForkBlock: "decision_block_plus_100",
        diagnosticExitForkBlock: "decision_block_plus_150",
        historicalBaseFeeMultiplierBps: 20_000,
      },
    },
    cases: attributions,
  };
  assertNoForbiddenFields(attributionSidecar, "attribution sidecar");
  validateExitPlanAgainstOracle(selectorExitPlan, oracleManifest);

  for (const snapshot of [baseSnapshot, planSnapshot, preregistrationSnapshot, registrySnapshot]) {
    assertJsonStable(snapshot);
  }
  writeOutputsAtomically([
    [paths.oracleManifestOutputPath, oracleManifest],
    [paths.attributionSidecarOutputPath, attributionSidecar],
    [paths.selectorExitPlanOutputPath, selectorExitPlan],
  ]);
  return { oracleManifest, attributionSidecar, selectorExitPlan };
}

function parseBaseManifest(value: unknown): EstablishedAttentionReplayManifest {
  assertNoForbiddenFields(value, "established-attention replay manifest");
  const root = exactRecord(value, "established-attention replay manifest", [
    "schemaVersion", "chainId", "evaluation", "fixedQuoteNotionalRaw", "quoteAddress", "sources", "cases",
  ]);
  literal(root.schemaVersion, 1, "manifest schemaVersion");
  literal(root.chainId, CHAIN_ID, "manifest chainId");
  const evaluation = exactRecord(root.evaluation, "manifest evaluation", [
    "firstPermittedDecisionBlock", "lastAvailableDecisionBlock", "maximumPairs",
  ]);
  literal(
    evaluation.firstPermittedDecisionBlock,
    FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    "evaluation.firstPermittedDecisionBlock",
  );
  literal(
    evaluation.lastAvailableDecisionBlock,
    LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
    "evaluation.lastAvailableDecisionBlock",
  );
  literal(evaluation.maximumPairs, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS, "evaluation.maximumPairs");
  literal(root.fixedQuoteNotionalRaw, ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW, "manifest fixedQuoteNotionalRaw");
  const quoteAddress = address(root.quoteAddress, "manifest quoteAddress");
  if (!sameAddress(quoteAddress, QUOTE_TOKENS.weth)) throw new Error("Established-attention replay must use canonical WETH");
  const sources = parseBaseSources(root.sources);
  if (!Array.isArray(root.cases) || root.cases.length === 0 || root.cases.length % 2 !== 0
    || root.cases.length > MAXIMUM_ESTABLISHED_ATTENTION_PAIRS * 2) {
    throw new Error(`Established-attention replay must contain 1-${MAXIMUM_ESTABLISHED_ATTENTION_PAIRS} whole pairs`);
  }
  const cases = root.cases.map((candidate, index) => parseBaseCase(candidate, index, quoteAddress));
  validateBasePairs(cases);
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      firstPermittedDecisionBlock: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
      lastAvailableDecisionBlock: LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
      maximumPairs: MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
    },
    fixedQuoteNotionalRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
    quoteAddress,
    sources,
    cases,
  };
}

function parseBaseSources(value: unknown): Readonly<Record<string, unknown>> {
  const root = exactRecord(value, "manifest sources", [
    "formalConfiguration", "exogenousEpochs", "frozenModel", "v1CohortQuarantine",
    "v2CohortQuarantine", "combinedPriorCohortTokenCount",
  ]);
  const configuration = exactRecord(root.formalConfiguration, "sources.formalConfiguration", [
    "sha256", "schemaVersion",
  ]);
  literal(
    digest(configuration.sha256, "sources.formalConfiguration.sha256"),
    EXACT_V3_PREREGISTRATION_SHA256,
    "sources.formalConfiguration.sha256",
  );
  literal(configuration.schemaVersion, 1, "sources.formalConfiguration.schemaVersion");
  const exogenous = exactRecord(root.exogenousEpochs, "sources.exogenousEpochs", [
    "sqliteSha256", "walSha256", "fullSnapshotSha256", "buildMetadataSha256", "reportSha256",
    "buildSchemaVersion",
  ]);
  digest(exogenous.sqliteSha256, "sources.exogenousEpochs.sqliteSha256");
  nullableDigest(exogenous.walSha256, "sources.exogenousEpochs.walSha256");
  digest(exogenous.fullSnapshotSha256, "sources.exogenousEpochs.fullSnapshotSha256");
  digest(exogenous.buildMetadataSha256, "sources.exogenousEpochs.buildMetadataSha256");
  digest(exogenous.reportSha256, "sources.exogenousEpochs.reportSha256");
  literal(exogenous.buildSchemaVersion, 1, "sources.exogenousEpochs.buildSchemaVersion");
  const model = exactRecord(root.frozenModel, "sources.frozenModel", ["sha256", "schemaVersion", "modelKind"]);
  literal(digest(model.sha256, "sources.frozenModel.sha256"), FROZEN_MODEL_SHA256, "sources.frozenModel.sha256");
  literal(model.schemaVersion, 1, "sources.frozenModel.schemaVersion");
  literal(model.modelKind, MODEL_KIND, "sources.frozenModel.modelKind");
  const v1 = exactRecord(root.v1CohortQuarantine, "sources.v1CohortQuarantine", [
    "sha256", "schemaVersion", "pairCount", "tokenCount",
  ]);
  digest(v1.sha256, "sources.v1CohortQuarantine.sha256");
  literal(v1.schemaVersion, 1, "sources.v1CohortQuarantine.schemaVersion");
  literal(v1.pairCount, 200, "sources.v1CohortQuarantine.pairCount");
  positiveInteger(v1.tokenCount, "sources.v1CohortQuarantine.tokenCount");
  const v2 = exactRecord(root.v2CohortQuarantine, "sources.v2CohortQuarantine", [
    "sha256", "schemaVersion", "pairCount", "tokenCount", "latestDecisionBlock",
  ]);
  digest(v2.sha256, "sources.v2CohortQuarantine.sha256");
  literal(v2.schemaVersion, 1, "sources.v2CohortQuarantine.schemaVersion");
  literal(v2.pairCount, 150, "sources.v2CohortQuarantine.pairCount");
  positiveInteger(v2.tokenCount, "sources.v2CohortQuarantine.tokenCount");
  literal(v2.latestDecisionBlock, 6_790_392, "sources.v2CohortQuarantine.latestDecisionBlock");
  positiveInteger(root.combinedPriorCohortTokenCount, "sources.combinedPriorCohortTokenCount");
  return root;
}

function parseBaseCase(value: unknown, index: number, quoteAddress: Address): EstablishedAttentionReplayCase {
  const field = `manifest cases[${index}]`;
  const row = exactRecord(value, field, [
    "caseId", "pairId", "role", "evaluationKind", "epochId", "decisionBlock", "originalModelRank",
    "entryBlockNumber", "modelScore", "ammVersion", "poolAddress", "tokenAddress", "quoteAddress",
    "amountInRaw", "causalFeatures", "gatePredicates",
  ]);
  const role = enumValue(row.role, ["selected", "control"] as const, `${field}.role`);
  const decisionBlock = positiveInteger(row.decisionBlock, `${field}.decisionBlock`);
  const epochId = nonEmptyString(row.epochId, `${field}.epochId`);
  if (epochId !== `exogenous-${decisionBlock}`) throw new Error(`Epoch identity mismatch at ${field}`);
  const pairId = nonEmptyString(row.pairId, `${field}.pairId`);
  const expectedPairId = `established-attention-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  if (pairId !== expectedPairId) throw new Error(`Pair identity mismatch at ${field}`);
  const caseId = nonEmptyString(row.caseId, `${field}.caseId`);
  if (caseId !== `${pairId}-${role}`) throw new Error(`Case identity mismatch for ${caseId}`);
  literal(row.evaluationKind, "established_attention_exogenous_replay", `${caseId}.evaluationKind`);
  literal(row.entryBlockNumber, decisionBlock, `${caseId}.entryBlockNumber`);
  literal(row.amountInRaw, ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW, `${caseId}.amountInRaw`);
  const caseQuoteAddress = address(row.quoteAddress, `${caseId}.quoteAddress`);
  const tokenAddress = address(row.tokenAddress, `${caseId}.tokenAddress`);
  if (!sameAddress(caseQuoteAddress, quoteAddress) || sameAddress(tokenAddress, quoteAddress)) {
    throw new Error(`Quote/token identity mismatch for ${caseId}`);
  }
  const causalFeatures = parseCausalFeatures(row.causalFeatures, caseId, decisionBlock);
  const gatePredicates = parseGatePredicates(row.gatePredicates, caseId, causalFeatures);
  if ((role === "selected") !== gatePredicates.passesAll) throw new Error(`Role/gate mismatch for ${caseId}`);
  return {
    caseId,
    pairId,
    role,
    evaluationKind: "established_attention_exogenous_replay",
    epochId,
    decisionBlock,
    entryBlockNumber: decisionBlock,
    originalModelRank: positiveInteger(row.originalModelRank, `${caseId}.originalModelRank`),
    modelScore: finiteNumber(row.modelScore, `${caseId}.modelScore`),
    ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`),
    poolAddress: address(row.poolAddress, `${caseId}.poolAddress`),
    tokenAddress,
    quoteAddress: caseQuoteAddress,
    amountInRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
    causalFeatures,
    gatePredicates,
  };
}

function parseCausalFeatures(
  value: unknown,
  caseId: string,
  decisionBlock: number,
): EstablishedAttentionCausalFeatures {
  const row = exactRecord(value, `${caseId}.causalFeatures`, [
    "cutoffBlock", "poolAgeBlocks", "priorSwaps", "priorBuys", "priorSells", "distinctPriorRecipients",
    "buyShareBps", "lastSwapBlock", "recencyBlocks",
  ]);
  const features: EstablishedAttentionCausalFeatures = {
    cutoffBlock: positiveInteger(row.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`),
    poolAgeBlocks: positiveInteger(row.poolAgeBlocks, `${caseId}.causalFeatures.poolAgeBlocks`),
    priorSwaps: positiveInteger(row.priorSwaps, `${caseId}.causalFeatures.priorSwaps`),
    priorBuys: nonNegativeInteger(row.priorBuys, `${caseId}.causalFeatures.priorBuys`),
    priorSells: nonNegativeInteger(row.priorSells, `${caseId}.causalFeatures.priorSells`),
    distinctPriorRecipients: nonNegativeInteger(
      row.distinctPriorRecipients,
      `${caseId}.causalFeatures.distinctPriorRecipients`,
    ),
    buyShareBps: integerInRange(row.buyShareBps, 0, 10_000, `${caseId}.causalFeatures.buyShareBps`),
    lastSwapBlock: nonNegativeInteger(row.lastSwapBlock, `${caseId}.causalFeatures.lastSwapBlock`),
    recencyBlocks: positiveInteger(row.recencyBlocks, `${caseId}.causalFeatures.recencyBlocks`),
  };
  if (features.cutoffBlock !== decisionBlock - 1
    || features.poolAgeBlocks > decisionBlock
    || features.priorBuys + features.priorSells > features.priorSwaps
    || features.distinctPriorRecipients > features.priorSwaps
    || features.buyShareBps !== Math.floor(features.priorBuys * 10_000 / features.priorSwaps)
    || features.lastSwapBlock >= decisionBlock
    || features.recencyBlocks !== decisionBlock - features.lastSwapBlock) {
    throw new Error(`Noncausal or inconsistent decision-1 features for ${caseId}`);
  }
  return features;
}

function parseGatePredicates(
  value: unknown,
  caseId: string,
  features: EstablishedAttentionCausalFeatures,
): EstablishedAttentionGatePredicates {
  const row = exactRecord(value, `${caseId}.gatePredicates`, [
    "poolAgeBlocksAtLeast102", "recencyBlocksAtMost3", "priorSwapsAtLeast10",
    "distinctPriorRecipientsAtLeast9", "buyShareBpsAtLeast6703", "passesAll",
  ]);
  const expected: EstablishedAttentionGatePredicates = {
    poolAgeBlocksAtLeast102: features.poolAgeBlocks >= 102,
    recencyBlocksAtMost3: features.recencyBlocks <= 3,
    priorSwapsAtLeast10: features.priorSwaps >= 10,
    distinctPriorRecipientsAtLeast9: features.distinctPriorRecipients >= 9,
    buyShareBpsAtLeast6703: features.buyShareBps >= 6_703,
    passesAll: features.poolAgeBlocks >= 102
      && features.recencyBlocks <= 3
      && features.priorSwaps >= 10
      && features.distinctPriorRecipients >= 9
      && features.buyShareBps >= 6_703,
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    literal(row[key], expectedValue, `${caseId}.gatePredicates.${key}`);
  }
  return expected;
}

function validateBasePairs(cases: readonly EstablishedAttentionReplayCase[]): void {
  const caseIds = new Set<string>();
  const pairIds = new Set<string>();
  const tokens = new Set<string>();
  let previousDecisionBlock = -1;
  for (let index = 0; index < cases.length; index += 2) {
    const selected = cases[index]!;
    const control = cases[index + 1]!;
    if (selected.role !== "selected" || control.role !== "control"
      || selected.pairId !== control.pairId || selected.epochId !== control.epochId
      || selected.decisionBlock !== control.decisionBlock) {
      throw new Error(`Cases at index ${index} do not form exactly one selected/control pair`);
    }
    if (selected.decisionBlock <= previousDecisionBlock) {
      throw new Error("Established-attention pairs must be in strictly ascending chronological order");
    }
    if (selected.decisionBlock < FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK
      || selected.decisionBlock > LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK) {
      throw new Error(`Pair ${selected.pairId} is outside the frozen disjoint evaluation range`);
    }
    previousDecisionBlock = selected.decisionBlock;
    if (pairIds.has(selected.pairId)) throw new Error(`Duplicate pair ${selected.pairId}`);
    pairIds.add(selected.pairId);
    if (selected.originalModelRank === control.originalModelRank) {
      throw new Error(`Pair ${selected.pairId} reuses an original model rank`);
    }
    for (const candidate of [selected, control]) {
      if (caseIds.has(candidate.caseId)) throw new Error(`Duplicate case ${candidate.caseId}`);
      caseIds.add(candidate.caseId);
      const token = candidate.tokenAddress.toLowerCase();
      if (tokens.has(token)) throw new Error(`Token reuse is forbidden: ${candidate.tokenAddress}`);
      tokens.add(token);
    }
  }
}

function parsePreregistration(snapshot: JsonSnapshot): V3Preregistration {
  if (snapshot.sha256 !== EXACT_V3_PREREGISTRATION_SHA256) {
    throw new Error("Preregistration is not the exact frozen searcher-established-attention-evaluation-v3 artifact");
  }
  const root = record(snapshot.value, "v3 preregistration");
  literal(root.schemaVersion, 1, "preregistration schemaVersion");
  literal(
    root.status,
    "preregistered_before_formal_v3_cohort_materialization_or_any_v3_entry_exit_or_return_query",
    "preregistration status",
  );
  literal(root.researchOnly, true, "preregistration researchOnly");
  const provenance = record(root.provenance, "preregistration provenance");
  const gate = record(root.actorDerivedGate, "preregistration actorDerivedGate");
  const quarantine = record(root.quarantine, "preregistration quarantine");
  const selection = record(root.caseSelection, "preregistration caseSelection");
  const execution = record(root.executionReplay, "preregistration executionReplay");
  literal(provenance.frozenModelSha256, FROZEN_MODEL_SHA256, "provenance.frozenModelSha256");
  literal(provenance.actorFreeEpochDatabaseSha256, EXOGENOUS_DATABASE_SHA256, "provenance.actorFreeEpochDatabaseSha256");
  literal(gate.minimumPoolAgeBlocks, 102, "actorDerivedGate.minimumPoolAgeBlocks");
  literal(gate.maximumLastSwapRecencyBlocks, 3, "actorDerivedGate.maximumLastSwapRecencyBlocks");
  literal(gate.minimumPriorSwaps600Blocks, 10, "actorDerivedGate.minimumPriorSwaps600Blocks");
  literal(gate.minimumDistinctPriorRoutingRecipients600Blocks, 9, "actorDerivedGate.minimumDistinctPriorRoutingRecipients600Blocks");
  literal(gate.minimumBuyShareBps600Blocks, 6_703, "actorDerivedGate.minimumBuyShareBps600Blocks");
  literal(gate.forbidThresholdWeakening, true, "actorDerivedGate.forbidThresholdWeakening");
  literal(quarantine.v2FormalLastDecisionBlock, 6_790_392, "quarantine.v2FormalLastDecisionBlock");
  literal(quarantine.fullEmbargoBlocks, 500, "quarantine.fullEmbargoBlocks");
  literal(quarantine.firstPermittedDecisionBlock, FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK, "quarantine.firstPermittedDecisionBlock");
  literal(quarantine.lastAvailableFrozenDecisionBlock, LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK, "quarantine.lastAvailableFrozenDecisionBlock");
  literal(quarantine.excludeEveryDevelopmentUniverseToken, true, "quarantine development exclusion");
  literal(quarantine.excludeEveryV1SelectedAndControlToken, true, "quarantine v1 exclusion");
  literal(quarantine.excludeEveryV2SelectedAndControlTokenIncludingPriceExcludedTail, true, "quarantine v2 exclusion");
  literal(selection.maximumPairs, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS, "caseSelection.maximumPairs");
  literal(selection.maximumPairsPerEpoch, 1, "caseSelection.maximumPairsPerEpoch");
  literal(selection.tokenReuse, "permanent_cohort_quarantine_after_first_selected_or_control_use", "caseSelection.tokenReuse");
  literal(selection.usedOriginalCandidatePolicy, "skip_entire_epoch_without_rank_fallthrough", "caseSelection.usedOriginalCandidatePolicy");
  literal(selection.forbidOutcomeAwareReplacement, true, "caseSelection.forbidOutcomeAwareReplacement");
  literal(execution.fixedQuoteNotionalRaw, ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW, "executionReplay.fixedQuoteNotionalRaw");
  literal(execution.quoteAsset, "canonical_WETH", "executionReplay.quoteAsset");
  literal(execution.featureCutoff, "decision_block_minus_1", "executionReplay.featureCutoff");
  literal(execution.entryForkBlock, "decision_block", "executionReplay.entryForkBlock");
  literal(execution.primaryExitForkBlock, "decision_block_plus_100", "executionReplay.primaryExitForkBlock");
  literal(execution.diagnosticExitForkBlock, "decision_block_plus_150", "executionReplay.diagnosticExitForkBlock");
  literal(execution.historicalBaseFeeMultiplierBps, 20_000, "executionReplay.historicalBaseFeeMultiplierBps");
  literal(execution.forbidCrossHorizonResultReuse, true, "executionReplay.forbidCrossHorizonResultReuse");
  return {
    generatedAt: positiveInteger(root.generatedAt, "preregistration generatedAt"),
    frozenModelSha256: FROZEN_MODEL_SHA256,
    exogenousDatabaseSha256: EXOGENOUS_DATABASE_SHA256,
  };
}

function validateSourceBinding(
  base: EstablishedAttentionReplayManifest,
  preregistrationSnapshot: JsonSnapshot,
  preregistration: V3Preregistration,
  poolRegistrySha256: string,
): void {
  const preregistrationSource = record(base.sources.formalConfiguration, "sources.formalConfiguration");
  if (preregistrationSource.sha256 !== preregistrationSnapshot.sha256) {
    throw new Error("Preregistration hash does not match the established-attention manifest source digest");
  }
  const model = record(base.sources.frozenModel, "sources.frozenModel");
  const exogenous = record(base.sources.exogenousEpochs, "sources.exogenousEpochs");
  if (model.sha256 !== preregistration.frozenModelSha256
    || exogenous.sqliteSha256 !== preregistration.exogenousDatabaseSha256) {
    throw new Error("Established-attention manifest sources do not match the exact v3 preregistration provenance");
  }
  if (!SHA256.test(poolRegistrySha256)) throw new Error("Frozen pool registry digest is invalid");
}

function parsePoolRegistry(value: unknown): ReadonlyMap<string, FrozenPoolRecord> {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError("Pool registry must be a non-empty PoolRecord array");
  const pools = new Map<string, FrozenPoolRecord>();
  value.forEach((candidate, index) => {
    const row = record(candidate, `poolRegistry[${index}]`);
    const poolAddress = address(row.address, `poolRegistry[${index}].address`);
    const key = poolAddress.toLowerCase();
    if (pools.has(key)) throw new Error(`Duplicate pool registry address ${poolAddress}`);
    const ammVersion = enumValue(row.ammVersion, ["v2", "v3"] as const, `poolRegistry[${index}].ammVersion`);
    const token0 = address(row.token0, `poolRegistry[${index}].token0`);
    const token1 = address(row.token1, `poolRegistry[${index}].token1`);
    if (sameAddress(token0, token1)) throw new Error(`Degenerate token pair for ${poolAddress}`);
    const feeBps = finiteNumber(row.feeBps, `poolRegistry[${index}].feeBps`);
    if (feeBps <= 0 || feeBps >= 10_000) throw new Error(`Invalid feeBps for ${poolAddress}`);
    if (ammVersion === "v3") feeTierFromBps(feeBps, poolAddress);
    const createdBlock = nonNegativeInteger(row.createdBlock, `poolRegistry[${index}].createdBlock`);
    if (row.createdTxHash !== undefined && row.createdTxHash !== null
      && (typeof row.createdTxHash !== "string" || !TRANSACTION_HASH.test(row.createdTxHash))) {
      throw new Error(`Invalid pool registry creation hash for ${poolAddress}`);
    }
    const source = enumValue(row.source, ["factory_log", "research_seed"] as const, `poolRegistry[${index}].source`);
    pools.set(key, { address: poolAddress, ammVersion, token0, token1, feeBps, createdBlock, source });
  });
  return pools;
}

function enrichPool(
  candidate: EstablishedAttentionReplayCase,
  pools: ReadonlyMap<string, FrozenPoolRecord>,
): EnrichedPool {
  const pool = pools.get(candidate.poolAddress.toLowerCase());
  if (pool === undefined) throw new Error(`Missing frozen pool registry record for ${candidate.caseId}`);
  if (!sameAddress(pool.address, candidate.poolAddress) || pool.ammVersion !== candidate.ammVersion) {
    throw new Error(`Frozen pool address/version mismatch for ${candidate.caseId}`);
  }
  const expectedTokens = new Set([candidate.tokenAddress.toLowerCase(), candidate.quoteAddress.toLowerCase()]);
  const actualTokens = new Set([pool.token0.toLowerCase(), pool.token1.toLowerCase()]);
  if (expectedTokens.size !== 2 || actualTokens.size !== 2
    || [...expectedTokens].some((token) => !actualTokens.has(token))) {
    throw new Error(`Frozen pool token pair mismatch for ${candidate.caseId}`);
  }
  const expectedCreationBlock = candidate.decisionBlock - candidate.causalFeatures.poolAgeBlocks;
  if (pool.createdBlock !== expectedCreationBlock || pool.createdBlock >= candidate.decisionBlock) {
    throw new Error(`Frozen pool creation block mismatch for ${candidate.caseId}`);
  }
  return {
    feeTier: pool.ammVersion === "v3" ? feeTierFromBps(pool.feeBps, candidate.caseId) : null,
    metadata: {
      poolAddress: pool.address,
      ammVersion: pool.ammVersion,
      token0: pool.token0,
      token1: pool.token1,
      feeBps: pool.feeBps,
      createdBlock: pool.createdBlock,
      registrySource: pool.source,
      validationStatus: "validated_against_frozen_pool_registry",
    },
  };
}

function parseSelectorExitPlan(value: unknown, generatedAt: number): EstablishedAttentionSelectorExitPlan {
  assertNoForbiddenFields(value, "established-attention selector exit plan");
  const root = exactRecord(value, "established-attention selector exit plan", [
    "schemaVersion", "chainId", "horizons", "cases",
  ]);
  literal(root.schemaVersion, 1, "selectorExitPlan.schemaVersion");
  literal(root.chainId, CHAIN_ID, "selectorExitPlan.chainId");
  if (!Array.isArray(root.horizons) || root.horizons.length !== 2) {
    throw new Error("Selector exit plan must freeze exactly B100 and B150 horizons");
  }
  const expectedHorizons = [
    { key: "b100", delayBlocks: 100, promotionEligible: true },
    { key: "b150", delayBlocks: 150, promotionEligible: false },
  ] as const;
  root.horizons.forEach((candidate, index) => {
    const field = `selectorExitPlan.horizons[${index}]`;
    const row = exactRecord(candidate, field, ["key", "delayBlocks", "promotionEligible"]);
    const expected = expectedHorizons[index]!;
    literal(row.key, expected.key, `${field}.key`);
    literal(row.delayBlocks, expected.delayBlocks, `${field}.delayBlocks`);
    literal(row.promotionEligible, expected.promotionEligible, `${field}.promotionEligible`);
  });
  if (!Array.isArray(root.cases) || root.cases.length === 0) {
    throw new Error("Selector exit plan must contain cases");
  }
  const nativeCases = root.cases.map((candidate, index): SelectorNativeExitPlanCase => {
    const field = `selectorExitPlan.cases[${index}]`;
    const row = exactRecord(candidate, field, [
      "planCaseId", "entryCaseId", "pairId", "role", "horizon", "delayBlocks", "entryBlockNumber",
      "exitBlockNumber", "ammVersion", "poolAddress", "tokenAddress", "quoteAddress", "tokenAmountRawSource",
    ]);
    return {
      planCaseId: nonEmptyString(row.planCaseId, `${field}.planCaseId`),
      entryCaseId: nonEmptyString(row.entryCaseId, `${field}.entryCaseId`),
      pairId: nonEmptyString(row.pairId, `${field}.pairId`),
      role: enumValue(row.role, ["selected", "control"] as const, `${field}.role`),
      horizon: enumValue(row.horizon, ["b100", "b150"] as const, `${field}.horizon`),
      delayBlocks: enumNumber(row.delayBlocks, [100, 150] as const, `${field}.delayBlocks`),
      entryBlockNumber: positiveInteger(row.entryBlockNumber, `${field}.entryBlockNumber`),
      exitBlockNumber: positiveInteger(row.exitBlockNumber, `${field}.exitBlockNumber`),
      ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${field}.ammVersion`),
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      tokenAddress: address(row.tokenAddress, `${field}.tokenAddress`),
      quoteAddress: address(row.quoteAddress, `${field}.quoteAddress`),
      tokenAmountRawSource: literal(
        row.tokenAmountRawSource,
        "corresponding_entry_replay.tokenReceivedRaw",
        `${field}.tokenAmountRawSource`,
      ),
    };
  });
  const cases = nativeCases.map((candidate): EstablishedAttentionSelectorExitPlanCase => ({
    caseId: `${candidate.entryCaseId}-exit-${candidate.horizon}`,
    entryCaseId: candidate.entryCaseId,
    pairId: candidate.pairId,
    role: evaluatorRole(candidate.role),
    chronologySplit: "evaluation",
    ammVersion: candidate.ammVersion,
    entryBlockNumber: candidate.entryBlockNumber,
    exitBlockNumber: candidate.exitBlockNumber,
    poolAddress: candidate.poolAddress,
    tokenAddress: candidate.tokenAddress,
    quoteAddress: candidate.quoteAddress,
    feeTier: null,
    horizonKey: candidate.horizon,
    tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw",
    executabilityStatus: "unresolved_until_entry_and_exit_exact_replay",
  }));
  for (let index = 0; index < nativeCases.length; index += 1) {
    const candidate = nativeCases[index]!;
    if (candidate.planCaseId !== `${candidate.entryCaseId}-${candidate.horizon}`
      || candidate.delayBlocks !== (candidate.horizon === "b100" ? 100 : 150)) {
      throw new Error(`Selector-native exit identity or delay mismatch for ${candidate.planCaseId}`);
    }
  }
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, cases };
}

function validateExitPlan(
  baseCases: readonly EstablishedAttentionReplayCase[],
  plan: EstablishedAttentionSelectorExitPlan,
): void {
  if (plan.cases.length !== baseCases.length * 2) {
    throw new Error("Selector exit plan must preserve exactly B100 and B150 for every entry case");
  }
  const baseByCase = new Map(baseCases.map((candidate) => [candidate.caseId, candidate]));
  const planCaseIds = new Set<string>();
  const horizonsByEntry = new Map<string, Set<HorizonKey>>();
  for (const candidate of plan.cases) {
    if (planCaseIds.has(candidate.caseId)) throw new Error(`Duplicate selector exit caseId ${candidate.caseId}`);
    planCaseIds.add(candidate.caseId);
    const base = baseByCase.get(candidate.entryCaseId);
    if (base === undefined) throw new Error(`Selector exit plan references unknown entry ${candidate.entryCaseId}`);
    const expectedRole = evaluatorRole(base.role);
    const expectedDelay = candidate.horizonKey === "b100" ? 100 : 150;
    if (candidate.caseId !== `${base.caseId}-exit-${candidate.horizonKey}`
      || candidate.pairId !== base.pairId || candidate.role !== expectedRole
      || candidate.entryBlockNumber !== base.decisionBlock
      || candidate.exitBlockNumber !== safeAdd(base.decisionBlock, expectedDelay, `${candidate.caseId}.exitBlockNumber`)
      || candidate.ammVersion !== base.ammVersion
      || !sameAddress(candidate.poolAddress, base.poolAddress)
      || !sameAddress(candidate.tokenAddress, base.tokenAddress)
      || !sameAddress(candidate.quoteAddress, base.quoteAddress)) {
      throw new Error(`Selector exit identity or horizon mismatch for ${candidate.caseId}`);
    }
    const horizons = horizonsByEntry.get(base.caseId) ?? new Set<HorizonKey>();
    if (horizons.has(candidate.horizonKey)) {
      throw new Error(`Duplicate selector exit horizon ${candidate.horizonKey} for ${base.caseId}`);
    }
    horizons.add(candidate.horizonKey);
    horizonsByEntry.set(base.caseId, horizons);
  }
  if (horizonsByEntry.size !== baseCases.length
    || [...horizonsByEntry.values()].some((horizons) => horizons.size !== 2
      || !horizons.has("b100") || !horizons.has("b150"))) {
    throw new Error("Selector exit plan has an incomplete B100/B150 horizon grid");
  }
}

function validateExitPlanAgainstOracle(
  plan: EstablishedAttentionSelectorExitPlan,
  oracleManifest: OracleManifest,
): void {
  const entries = new Map(oracleManifest.cases.map((candidate) => [candidate.caseId, candidate]));
  parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: plan.generatedAt,
    cases: plan.cases.map((candidate) => {
      const entry = entries.get(candidate.entryCaseId)!;
      return {
        ...candidate,
        tokenAmountRaw: "1",
        ...(candidate.ammVersion === "v3" ? { feeTier: entry.feeTier } : {}),
      };
    }),
  });
}

interface ResolvedPaths extends BuildSearcherEstablishedAttentionOracleCasesInput {}

function resolvePaths(input: BuildSearcherEstablishedAttentionOracleCasesInput): ResolvedPaths {
  return {
    baseManifestPath: resolve(input.baseManifestPath),
    selectorExitPlanPath: resolve(input.selectorExitPlanPath),
    preregistrationPath: resolve(input.preregistrationPath),
    poolRegistryPath: resolve(input.poolRegistryPath),
    oracleManifestOutputPath: resolve(input.oracleManifestOutputPath),
    attributionSidecarOutputPath: resolve(input.attributionSidecarOutputPath),
    selectorExitPlanOutputPath: resolve(input.selectorExitPlanOutputPath),
  };
}

function snapshotJson(path: string, label: string): JsonSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; }
  catch (error) { throw new Error(`${label} is not valid JSON: ${String(error)}`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256) {
    throw new Error(`JSON source changed while building established-attention oracle cases: ${snapshot.path}`);
  }
}

function writeOutputsAtomically(outputs: readonly (readonly [string, unknown])[]): void {
  const staged = outputs.map(([path, value], index) => {
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.tmp-${process.pid}-${index}`;
    rmSync(temporaryPath, { force: true });
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return { path, temporaryPath };
  });
  try {
    for (const artifact of staged) renameSync(artifact.temporaryPath, artifact.path);
  } catch (error) {
    for (const artifact of staged) rmSync(artifact.temporaryPath, { force: true });
    throw error;
  }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const all = [...sources, ...outputs];
  for (let index = 0; index < all.length; index += 1) {
    for (let other = index + 1; other < all.length; other += 1) {
      if (!pathsReferToSameFile(all[index]!, all[other]!)) continue;
      if (index < sources.length && other < sources.length) {
        throw new Error("Established-attention oracle source artifacts may not alias each other");
      }
      if (index < sources.length) {
        throw new Error("Established-attention oracle outputs may not overwrite or alias source artifacts");
      }
      throw new Error("Established-attention oracle outputs must be distinct artifacts without aliases");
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

function assertNoForbiddenFields(value: unknown, field: string): void {
  if (Array.isArray(value)) {
    value.forEach((candidate, index) => assertNoForbiddenFields(candidate, `${field}[${index}]`));
    return;
  }
  if (typeof value !== "object" || value === null) {
    if (typeof value === "string" && TRANSACTION_HASH.test(value)) {
      throw new Error(`${field} contains forbidden transaction data`);
    }
    return;
  }
  for (const [key, candidate] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
    if (normalized.includes("actor") || normalized.includes("transaction")
      || normalized === "tx" || normalized.startsWith("txhash") || normalized.endsWith("txhash")
      || normalized.includes("label") || normalized.includes("outcome")
      || normalized.includes("return") || normalized.includes("pnl")) {
      throw new Error(`${field}.${key} is forbidden in outcome-free replay input`);
    }
    assertNoForbiddenFields(candidate, `${field}.${key}`);
  }
}

function exactRecord(value: unknown, field: string, keys: readonly string[]): Readonly<Record<string, unknown>> {
  const row = record(value, field);
  const actual = Object.keys(row).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${field} schema mismatch`);
  }
  return row;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function literal<T extends string | number | boolean | null>(value: unknown, expected: T, field: string): T {
  if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`);
  return expected;
}

function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} is invalid`);
  return value as T[number];
}

function enumNumber<const T extends readonly number[]>(value: unknown, allowed: T, field: string): T[number] {
  if (typeof value !== "number" || !allowed.includes(value)) throw new Error(`${field} is invalid`);
  return value as T[number];
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}

function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}

function nullableDigest(value: unknown, field: string): string | null {
  return value === null ? null : digest(value, field);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be finite`);
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive safe integer`);
  return value as number;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be a nonnegative safe integer`);
  return value as number;
}

function integerInRange(value: unknown, minimum: number, maximum: number, field: string): number {
  const parsed = nonNegativeInteger(value, field);
  if (parsed < minimum || parsed > maximum) throw new Error(`${field} is outside its allowed range`);
  return parsed;
}

function feeTierFromBps(feeBps: number, field: string): number {
  const feeTier = feeBps * 100;
  if (!Number.isSafeInteger(feeTier) || feeTier <= 0 || feeTier > 1_000_000) {
    throw new Error(`${field} feeBps does not convert to a valid V3 fee tier`);
  }
  return feeTier;
}

function safeAdd(value: number, increment: number, field: string): number {
  const result = value + increment;
  if (!Number.isSafeInteger(result)) throw new Error(`${field} is not a safe integer`);
  return result;
}

function evaluatorRole(role: BaseRole): EvaluatorRole {
  return role === "selected" ? "selected" : "skipped_control";
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashFile(path: string): string {
  return hashBytes(readFileSync(path));
}

function hashBytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function main(): void {
  const [
    baseManifestPath,
    selectorExitPlanPath,
    preregistrationPath,
    poolRegistryPath,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  ] = process.argv.slice(2);
  if (baseManifestPath === undefined || selectorExitPlanPath === undefined
    || preregistrationPath === undefined || poolRegistryPath === undefined
    || oracleManifestOutputPath === undefined || attributionSidecarOutputPath === undefined
    || selectorExitPlanOutputPath === undefined) {
    throw new Error(
      "Usage: build-searcher-established-attention-oracle-cases <selection.json> <selector-exit-plan.json> "
      + "<v3-preregistration.json> <pools.json> <oracle.json> <attribution.json> <validated-exit-plan.json>",
    );
  }
  const built = buildSearcherEstablishedAttentionOracleCases({
    baseManifestPath,
    selectorExitPlanPath,
    preregistrationPath,
    poolRegistryPath,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  });
  console.log(JSON.stringify({
    oracleManifestOutputPath: resolve(oracleManifestOutputPath),
    attributionSidecarOutputPath: resolve(attributionSidecarOutputPath),
    selectorExitPlanOutputPath: resolve(selectorExitPlanOutputPath),
    pairs: built.attributionSidecar.pairCount,
    entryCases: built.oracleManifest.cases.length,
    exitPlanCases: built.selectorExitPlan.cases.length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
