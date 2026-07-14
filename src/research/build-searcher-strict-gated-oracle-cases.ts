import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import {
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleManifest,
} from "../oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY, usdE8ToWethWei } from "../pricing/chainlink.js";
import type { PublicRankerReplayCausalFeatures } from "./select-searcher-public-ranker-replay.js";
import {
  FIRST_STRICT_GATED_DECISION_BLOCK,
  LAST_STRICT_GATED_DECISION_BLOCK,
  MAXIMUM_STRICT_GATED_PAIRS,
  type StrictGatePredicates,
  type StrictGatedCausalFeatures,
  type StrictGatedReplayCase,
  type StrictGatedReplayManifest,
} from "./select-searcher-strict-gated-replay.js";
import type { SearcherReplayHistoricalUsdSizing } from "./size-searcher-matched-replay.js";

const FIXED_NOTIONAL_USD_E8 = "2500000000";
const MAXIMUM_PRICE_AGE_SECONDS = 21_600;
const MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS = 25;
const EXIT_DELAY_BLOCKS = 100;
const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const EXACT_V2_PREREGISTRATION_SHA256 = "e77f2d788751115739d71a6f4c773b0a881ca0704a5979a6d1d6860e0a27cb56";
const SHA256 = /^[0-9a-f]{64}$/u;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;

type EvaluatorRole = "selected" | "skipped_control";
export type PricingMeasurementReason =
  | "missing_block_time_timestamp"
  | "lagging_block_time_timestamp"
  | "missing_causal_chainlink_price"
  | "stale_causal_chainlink_price";

class PricingMeasurementError extends Error {
  constructor(readonly reason: PricingMeasurementReason) {
    super(reason);
    this.name = "PricingMeasurementError";
  }
}

interface JsonSnapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface DatabaseSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
  readonly fullSnapshotSha256: string;
  readonly identity: string;
  readonly walIdentity: string | null;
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

interface V2Preregistration {
  readonly generatedAt: number;
  readonly frozenModelSha256: string;
  readonly exogenousDatabaseSha256: string;
  readonly failedReplaySha256: string;
}

export interface StrictGatedRegistryMetadata {
  readonly poolAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly registrySource: "factory_log" | "research_seed";
  readonly validationStatus: "validated_against_frozen_pool_registry";
}

export interface StrictGatedModelProvenance {
  readonly evaluationKind: "strict_gated_exogenous_replay";
  readonly originalModelRank: number;
  readonly modelScore: number;
  readonly frozenModelSha256: string;
  readonly modelKind: typeof MODEL_KIND;
  readonly gatePredicates: StrictGatePredicates;
}

export interface StrictGatedOracleCaseAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: EvaluatorRole;
  readonly controlOrdinal: null | 1;
  readonly chronologySplit: "evaluation";
  readonly causalFeatures: PublicRankerReplayCausalFeatures;
  readonly modelProvenance: StrictGatedModelProvenance;
  readonly registryMetadata: StrictGatedRegistryMetadata;
  readonly pricingProvenance: SearcherReplayHistoricalUsdSizing;
}

export interface StrictGatedPreExecutionExclusion {
  readonly pairId: string;
  readonly caseIds: readonly [string, string];
  readonly causalCutoffBlock: number;
  readonly category: "pricing_measurement";
  readonly reason: PricingMeasurementReason;
}

export interface StrictGatedOracleAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly basePairCount: number;
  readonly emittedPairCount: number;
  readonly excludedPairCount: number;
  readonly source: {
    readonly baseManifestPath: string;
    readonly baseManifestSha256: string;
    readonly baseManifestSchemaVersion: 1;
    readonly baseManifestSources: StrictGatedReplayManifest["sources"];
    readonly preregistrationPath: string;
    readonly preregistrationSha256: string;
    readonly preregistrationSchemaVersion: 1;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly poolRegistrySchema: "pool_record_array_v1";
    readonly blockTimesDatabasePath: string;
    readonly blockTimesDatabaseSha256: string;
    readonly blockTimesDatabaseWalSha256: string | null;
    readonly blockTimesDatabaseFullSnapshotSha256: string;
    readonly pricingDatabasePath: string;
    readonly pricingDatabaseSha256: string;
    readonly pricingDatabaseWalSha256: string | null;
    readonly pricingDatabaseFullSnapshotSha256: string;
    readonly chainlinkFeedAddress: Address;
    readonly stabilityCheck: "file_identity_digest_and_sqlite_data_version_before_after";
    readonly executionPolicy: {
      readonly fixedNotionalUsdE8: typeof FIXED_NOTIONAL_USD_E8;
      readonly featureCutoff: "decision_block_minus_1";
      readonly entryBlockOffset: 0 | 1;
      readonly exitBlock: "decision_block_plus_100";
      readonly historicalBaseFeeMultiplierBps: 20_000;
      readonly maximumHistoricalPriceAgeSeconds: typeof MAXIMUM_PRICE_AGE_SECONDS;
    };
  };
  readonly preExecutionExclusions: readonly StrictGatedPreExecutionExclusion[];
  readonly cases: Readonly<Record<string, StrictGatedOracleCaseAttribution>>;
}

export interface StrictGatedSelectorExitPlanCase {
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
  readonly horizonKey: "b100";
  readonly tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw";
  readonly executabilityStatus: "unresolved_until_entry_and_exit_exact_replay";
}

export interface StrictGatedSelectorExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly entryBlockOffset: 0 | 1;
  readonly cases: readonly StrictGatedSelectorExitPlanCase[];
}

export interface BuildSearcherStrictGatedOracleCasesInput {
  readonly baseManifestPath: string;
  readonly preregistrationPath: string;
  readonly poolRegistryPath: string;
  readonly blockTimesDatabasePath: string;
  readonly pricingDatabasePath: string;
  readonly entryBlockOffset: number;
  readonly oracleManifestOutputPath: string;
  readonly attributionSidecarOutputPath: string;
  readonly selectorExitPlanOutputPath: string;
}

export interface BuiltSearcherStrictGatedOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: StrictGatedOracleAttributionSidecar;
  readonly selectorExitPlan: StrictGatedSelectorExitPlan;
}

/** Converts the frozen strict-gated cohort into fixed-$25 exact replay inputs. */
export function buildSearcherStrictGatedOracleCases(
  input: BuildSearcherStrictGatedOracleCasesInput,
): BuiltSearcherStrictGatedOracleCases {
  const paths = resolvePaths(input);
  const entryBlockOffset = parseEntryBlockOffset(input.entryBlockOffset);
  const sourcePaths = [
    paths.baseManifestPath,
    paths.preregistrationPath,
    paths.poolRegistryPath,
    paths.blockTimesDatabasePath,
    paths.pricingDatabasePath,
  ];
  const outputPaths = [
    paths.oracleManifestOutputPath,
    paths.attributionSidecarOutputPath,
    paths.selectorExitPlanOutputPath,
  ];
  assertDistinctArtifacts(sourcePaths, outputPaths);

  const baseSnapshot = snapshotJson(paths.baseManifestPath, "strict-gated replay manifest");
  const preregistrationSnapshot = snapshotJson(paths.preregistrationPath, "v2 preregistration");
  const registrySnapshot = snapshotJson(paths.poolRegistryPath, "pool registry");
  const blockTimesSnapshot = snapshotDatabase(paths.blockTimesDatabasePath, "block-times database");
  const pricingSnapshot = snapshotDatabase(paths.pricingDatabasePath, "pricing database");
  const base = parseBaseManifest(baseSnapshot.value);
  const preregistration = parsePreregistration(preregistrationSnapshot);
  validateSourceBinding(base, preregistrationSnapshot, preregistration);
  const pools = parsePoolRegistry(registrySnapshot.value);

  const databaseCopyRoot = mkdtempSync(join(tmpdir(), "strict-gated-oracle-sources-"));
  const blockTimesCopyPath = copyDatabaseSnapshot(blockTimesSnapshot, databaseCopyRoot, "block-times");
  const pricingCopyPath = copyDatabaseSnapshot(pricingSnapshot, databaseCopyRoot, "pricing");
  const blockTimes = new DatabaseSync(blockTimesCopyPath, { readOnly: true });
  const pricing = new DatabaseSync(pricingCopyPath, { readOnly: true });
  let built: BuiltSearcherStrictGatedOracleCases;
  try {
    blockTimes.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    pricing.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateDatabaseSchemas(blockTimes, pricing);
    const blockTimesDataVersion = sqliteDataVersion(blockTimes);
    const pricingDataVersion = sqliteDataVersion(pricing);
    built = materialize({
      base,
      preregistration,
      pools,
      blockTimes,
      pricing,
      entryBlockOffset,
      paths,
      baseSnapshot,
      preregistrationSnapshot,
      registrySnapshot,
      blockTimesSnapshot,
      pricingSnapshot,
    });
    if (sqliteDataVersion(blockTimes) !== blockTimesDataVersion
      || sqliteDataVersion(pricing) !== pricingDataVersion) {
      throw new Error("Source SQLite database changed while strict-gated oracle cases were built");
    }
  } finally {
    pricing.close();
    blockTimes.close();
    rmSync(databaseCopyRoot, { recursive: true, force: true });
  }

  assertJsonStable(baseSnapshot);
  assertJsonStable(preregistrationSnapshot);
  assertJsonStable(registrySnapshot);
  assertDatabaseStable(blockTimesSnapshot, "block-times database");
  assertDatabaseStable(pricingSnapshot, "pricing database");
  writeOutputsAtomically([
    [paths.oracleManifestOutputPath, built.oracleManifest],
    [paths.attributionSidecarOutputPath, built.attributionSidecar],
    [paths.selectorExitPlanOutputPath, built.selectorExitPlan],
  ]);
  return built;
}

function materialize(input: {
  readonly base: StrictGatedReplayManifest;
  readonly preregistration: V2Preregistration;
  readonly pools: ReadonlyMap<string, FrozenPoolRecord>;
  readonly blockTimes: DatabaseSync;
  readonly pricing: DatabaseSync;
  readonly entryBlockOffset: 0 | 1;
  readonly paths: ResolvedPaths;
  readonly baseSnapshot: JsonSnapshot;
  readonly preregistrationSnapshot: JsonSnapshot;
  readonly registrySnapshot: JsonSnapshot;
  readonly blockTimesSnapshot: DatabaseSnapshot;
  readonly pricingSnapshot: DatabaseSnapshot;
}): BuiltSearcherStrictGatedOracleCases {
  const attributions: Record<string, StrictGatedOracleCaseAttribution> = {};
  const preExecutionExclusions: StrictGatedPreExecutionExclusion[] = [];
  const oracleCases: OracleCase[] = [];
  const emittedBaseCases: StrictGatedReplayCase[] = [];
  const enrichedPools = input.base.cases.map((candidate) => enrichPool(candidate, input.pools));
  for (let index = 0; index < input.base.cases.length; index += 2) {
    const pairCases = [input.base.cases[index]!, input.base.cases[index + 1]!] as const;
    const cutoffBlock = pairCases[0].causalFeatures.cutoffBlock;
    let sizing: ReturnType<typeof priceAtCutoff>;
    try {
      sizing = priceAtCutoff(cutoffBlock, input.blockTimes, input.pricing);
    } catch (error) {
      if (!(error instanceof PricingMeasurementError)) throw error;
      preExecutionExclusions.push({
        pairId: pairCases[0].pairId,
        caseIds: [pairCases[0].caseId, pairCases[1].caseId],
        causalCutoffBlock: cutoffBlock,
        category: "pricing_measurement",
        reason: error.reason,
      });
      continue;
    }
    for (let memberIndex = 0; memberIndex < pairCases.length; memberIndex += 1) {
      const candidate = pairCases[memberIndex]!;
      const pool = enrichedPools[index + memberIndex]!;
      const causalFeatures = mapCausalFeatures(candidate.causalFeatures);
      const role = evaluatorRole(candidate.role);
      attributions[candidate.caseId] = {
        pairId: candidate.pairId,
        choiceEventId: candidate.epochId,
        role,
        controlOrdinal: candidate.role === "selected" ? null : 1,
        chronologySplit: "evaluation",
        causalFeatures,
        modelProvenance: {
          evaluationKind: candidate.evaluationKind,
          originalModelRank: candidate.originalModelRank,
          modelScore: candidate.modelScore,
          frozenModelSha256: input.base.sources.frozenModel.sha256,
          modelKind: MODEL_KIND,
          gatePredicates: candidate.gatePredicates,
        },
        registryMetadata: pool.metadata,
        pricingProvenance: sizing.provenance,
      };
      oracleCases.push({
        caseId: candidate.caseId,
        ammVersion: candidate.ammVersion,
        blockNumber: safeAdd(causalFeatures.cutoffBlock, input.entryBlockOffset, `${candidate.caseId}.blockNumber`),
        poolAddress: candidate.poolAddress,
        tokenAddress: candidate.tokenAddress,
        quoteAddress: candidate.quoteAddress,
        amountInRaw: sizing.amountInRaw,
        ...(pool.feeTier === null ? {} : { feeTier: pool.feeTier }),
        selection: {
          entryAt: sizing.provenance.conservativeEntryTimestampMs,
          notionalUsdE8: sizing.provenance.notionalUsdE8,
          chainlinkFeedAddress: sizing.provenance.chainlinkFeedAddress,
          chainlinkRoundId: sizing.provenance.chainlinkRoundId,
          chainlinkAnswerE8: sizing.provenance.chainlinkAnswerE8,
          chainlinkBlockNumber: sizing.provenance.chainlinkBlockNumber,
          chainlinkUpdatedAt: sizing.provenance.chainlinkUpdatedAt,
          chainlinkAgeSeconds: sizing.provenance.chainlinkAgeSeconds,
        },
      });
      emittedBaseCases.push(candidate);
    }
  }
  if (oracleCases.length === 0) {
    throw new Error("Strict-gated oracle materialization requires at least one emitted whole pair");
  }
  const basePairCount = input.base.cases.length / 2;
  const emittedPairCount = oracleCases.length / 2;
  const excludedPairCount = preExecutionExclusions.length;
  const oracleManifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.preregistration.generatedAt,
    cases: oracleCases,
  });
  const attributionSidecar: StrictGatedOracleAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.preregistration.generatedAt,
    basePairCount,
    emittedPairCount,
    excludedPairCount,
    source: {
      baseManifestPath: input.paths.baseManifestPath,
      baseManifestSha256: input.baseSnapshot.sha256,
      baseManifestSchemaVersion: 1,
      baseManifestSources: input.base.sources,
      preregistrationPath: input.paths.preregistrationPath,
      preregistrationSha256: input.preregistrationSnapshot.sha256,
      preregistrationSchemaVersion: 1,
      poolRegistryPath: input.paths.poolRegistryPath,
      poolRegistrySha256: input.registrySnapshot.sha256,
      poolRegistrySchema: "pool_record_array_v1",
      blockTimesDatabasePath: input.paths.blockTimesDatabasePath,
      blockTimesDatabaseSha256: input.blockTimesSnapshot.sha256,
      blockTimesDatabaseWalSha256: input.blockTimesSnapshot.walSha256,
      blockTimesDatabaseFullSnapshotSha256: input.blockTimesSnapshot.fullSnapshotSha256,
      pricingDatabasePath: input.paths.pricingDatabasePath,
      pricingDatabaseSha256: input.pricingSnapshot.sha256,
      pricingDatabaseWalSha256: input.pricingSnapshot.walSha256,
      pricingDatabaseFullSnapshotSha256: input.pricingSnapshot.fullSnapshotSha256,
      chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
      stabilityCheck: "file_identity_digest_and_sqlite_data_version_before_after",
      executionPolicy: {
        fixedNotionalUsdE8: FIXED_NOTIONAL_USD_E8,
        featureCutoff: "decision_block_minus_1",
        entryBlockOffset: input.entryBlockOffset,
        exitBlock: "decision_block_plus_100",
        historicalBaseFeeMultiplierBps: 20_000,
        maximumHistoricalPriceAgeSeconds: MAXIMUM_PRICE_AGE_SECONDS,
      },
    },
    preExecutionExclusions,
    cases: attributions,
  };
  const selectorExitPlan: StrictGatedSelectorExitPlan = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.preregistration.generatedAt,
    entryBlockOffset: input.entryBlockOffset,
    cases: emittedBaseCases.map((candidate) => ({
      caseId: `${candidate.caseId}-exit-b100`,
      entryCaseId: candidate.caseId,
      pairId: candidate.pairId,
      role: evaluatorRole(candidate.role),
      chronologySplit: "evaluation",
      ammVersion: candidate.ammVersion,
      entryBlockNumber: safeAdd(candidate.causalFeatures.cutoffBlock, input.entryBlockOffset, `${candidate.caseId}.entryBlockNumber`),
      exitBlockNumber: safeAdd(candidate.decisionBlock, EXIT_DELAY_BLOCKS, `${candidate.caseId}.exitBlockNumber`),
      poolAddress: candidate.poolAddress,
      tokenAddress: candidate.tokenAddress,
      quoteAddress: candidate.quoteAddress,
      feeTier: null,
      horizonKey: "b100",
      tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw",
      executabilityStatus: "unresolved_until_entry_and_exit_exact_replay",
    })),
  };
  parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: selectorExitPlan.generatedAt,
    cases: selectorExitPlan.cases.map((candidate) => ({
      ...candidate,
      tokenAmountRaw: "1",
      ...(candidate.ammVersion === "v3"
        ? { feeTier: oracleManifest.cases.find((row) => row.caseId === candidate.entryCaseId)!.feeTier }
        : {}),
    })),
  });
  assertNoForbiddenFields(attributionSidecar, "attribution sidecar");
  return { oracleManifest, attributionSidecar, selectorExitPlan };
}

function parseBaseManifest(value: unknown): StrictGatedReplayManifest {
  assertNoForbiddenFields(value, "strict-gated replay manifest");
  const root = exactRecord(value, "strict-gated replay manifest", [
    "schemaVersion", "chainId", "evaluation", "quoteAddress", "sources", "cases",
  ]);
  literal(root.schemaVersion, 1, "manifest schemaVersion");
  literal(root.chainId, CHAIN_ID, "manifest chainId");
  const evaluation = exactRecord(root.evaluation, "manifest evaluation", ["startBlock", "endBlock", "maximumPairs"]);
  literal(evaluation.startBlock, FIRST_STRICT_GATED_DECISION_BLOCK, "evaluation.startBlock");
  literal(evaluation.endBlock, LAST_STRICT_GATED_DECISION_BLOCK, "evaluation.endBlock");
  literal(evaluation.maximumPairs, MAXIMUM_STRICT_GATED_PAIRS, "evaluation.maximumPairs");
  const quoteAddress = address(root.quoteAddress, "manifest quoteAddress");
  if (!sameAddress(quoteAddress, QUOTE_TOKENS.weth)) throw new Error("Strict-gated replay must use canonical WETH");
  const sources = parseBaseSources(root.sources);
  if (!Array.isArray(root.cases) || root.cases.length !== MAXIMUM_STRICT_GATED_PAIRS * 2) {
    throw new Error(`Strict-gated replay must contain exactly ${MAXIMUM_STRICT_GATED_PAIRS} whole pairs`);
  }
  const cases = root.cases.map((candidate, index) => parseBaseCase(candidate, index, quoteAddress));
  validateBasePairs(cases);
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      startBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
      endBlock: LAST_STRICT_GATED_DECISION_BLOCK,
      maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
    },
    quoteAddress,
    sources,
    cases,
  };
}

function parseBaseSources(value: unknown): StrictGatedReplayManifest["sources"] {
  const root = exactRecord(value, "manifest sources", [
    "exogenousEpochs", "frozenModel", "failedReplayQuarantine", "formalPreregistration",
  ]);
  const exogenous = exactRecord(root.exogenousEpochs, "sources.exogenousEpochs", [
    "sqliteSha256", "walSha256", "fullSnapshotSha256", "buildMetadataSha256", "buildSchemaVersion",
  ]);
  const model = exactRecord(root.frozenModel, "sources.frozenModel", ["sha256", "schemaVersion", "modelKind"]);
  const failed = exactRecord(root.failedReplayQuarantine, "sources.failedReplayQuarantine", [
    "sha256", "schemaVersion", "tokenCount", "latestDecisionBlock",
  ]);
  const preregistration = exactRecord(root.formalPreregistration, "sources.formalPreregistration", [
    "sha256", "schemaVersion",
  ]);
  return {
    exogenousEpochs: {
      sqliteSha256: digest(exogenous.sqliteSha256, "sources.exogenousEpochs.sqliteSha256"),
      walSha256: nullableDigest(exogenous.walSha256, "sources.exogenousEpochs.walSha256"),
      fullSnapshotSha256: digest(exogenous.fullSnapshotSha256, "sources.exogenousEpochs.fullSnapshotSha256"),
      buildMetadataSha256: digest(exogenous.buildMetadataSha256, "sources.exogenousEpochs.buildMetadataSha256"),
      buildSchemaVersion: literal(exogenous.buildSchemaVersion, 1, "sources.exogenousEpochs.buildSchemaVersion"),
    },
    frozenModel: {
      sha256: digest(model.sha256, "sources.frozenModel.sha256"),
      schemaVersion: literal(model.schemaVersion, 1, "sources.frozenModel.schemaVersion"),
      modelKind: literal(model.modelKind, MODEL_KIND, "sources.frozenModel.modelKind"),
    },
    failedReplayQuarantine: {
      sha256: digest(failed.sha256, "sources.failedReplayQuarantine.sha256"),
      schemaVersion: literal(failed.schemaVersion, 1, "sources.failedReplayQuarantine.schemaVersion"),
      tokenCount: positiveInteger(failed.tokenCount, "sources.failedReplayQuarantine.tokenCount"),
      latestDecisionBlock: literal(failed.latestDecisionBlock, 6_270_392, "sources.failedReplayQuarantine.latestDecisionBlock"),
    },
    formalPreregistration: {
      sha256: digest(preregistration.sha256, "sources.formalPreregistration.sha256"),
      schemaVersion: literal(preregistration.schemaVersion, 1, "sources.formalPreregistration.schemaVersion"),
    },
  };
}

function parseBaseCase(value: unknown, index: number, quoteAddress: Address): StrictGatedReplayCase {
  const field = `manifest cases[${index}]`;
  const row = exactRecord(value, field, [
    "caseId", "pairId", "role", "evaluationKind", "epochId", "decisionBlock", "originalModelRank",
    "modelScore", "ammVersion", "poolAddress", "tokenAddress", "quoteAddress", "causalFeatures",
    "gatePredicates",
  ]);
  const role = enumValue(row.role, ["selected", "control"] as const, `${field}.role`);
  const decisionBlock = positiveInteger(row.decisionBlock, `${field}.decisionBlock`);
  const epochId = nonEmptyString(row.epochId, `${field}.epochId`);
  if (epochId !== `exogenous-${decisionBlock}`) throw new Error(`Epoch identity mismatch at ${field}`);
  const pairId = nonEmptyString(row.pairId, `${field}.pairId`);
  const expectedPairId = `strict-gated-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  if (pairId !== expectedPairId) throw new Error(`Pair identity mismatch at ${field}`);
  const caseId = nonEmptyString(row.caseId, `${field}.caseId`);
  if (caseId !== `${pairId}-${role}`) throw new Error(`Case identity mismatch for ${caseId}`);
  literal(row.evaluationKind, "strict_gated_exogenous_replay", `${caseId}.evaluationKind`);
  const caseQuoteAddress = address(row.quoteAddress, `${caseId}.quoteAddress`);
  const tokenAddress = address(row.tokenAddress, `${caseId}.tokenAddress`);
  if (!sameAddress(caseQuoteAddress, quoteAddress) || sameAddress(tokenAddress, quoteAddress)) {
    throw new Error(`Quote/token identity mismatch for ${caseId}`);
  }
  const features = parseStrictFeatures(row.causalFeatures, caseId, decisionBlock);
  const gates = parseGatePredicates(row.gatePredicates, caseId, features);
  if ((role === "selected") !== gates.passesAll) throw new Error(`Role/gate mismatch for ${caseId}`);
  return {
    caseId,
    pairId,
    role,
    evaluationKind: "strict_gated_exogenous_replay",
    epochId,
    decisionBlock,
    originalModelRank: positiveInteger(row.originalModelRank, `${caseId}.originalModelRank`),
    modelScore: finiteNumber(row.modelScore, `${caseId}.modelScore`),
    ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`),
    poolAddress: address(row.poolAddress, `${caseId}.poolAddress`),
    tokenAddress,
    quoteAddress: caseQuoteAddress,
    causalFeatures: features,
    gatePredicates: gates,
  };
}

function parseStrictFeatures(value: unknown, caseId: string, decisionBlock: number): StrictGatedCausalFeatures {
  const row = exactRecord(value, `${caseId}.causalFeatures`, [
    "cutoffBlock", "poolAgeBlocks", "priorSwaps", "priorBuys", "priorSells", "distinctPriorRecipients",
    "buyShareBps", "lastSwapBlock", "recencyBlocks",
  ]);
  const features: StrictGatedCausalFeatures = {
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
  features: StrictGatedCausalFeatures,
): StrictGatePredicates {
  const row = exactRecord(value, `${caseId}.gatePredicates`, [
    "poolAgeBlocksAtMost45", "recencyBlocksAtMost3", "priorSwapsAtLeast2",
    "buyShareBpsExactly10000", "passesAll",
  ]);
  const expected: StrictGatePredicates = {
    poolAgeBlocksAtMost45: features.poolAgeBlocks <= 45,
    recencyBlocksAtMost3: features.recencyBlocks <= 3,
    priorSwapsAtLeast2: features.priorSwaps >= 2,
    buyShareBpsExactly10000: features.buyShareBps === 10_000,
    passesAll: features.poolAgeBlocks <= 45
      && features.recencyBlocks <= 3
      && features.priorSwaps >= 2
      && features.buyShareBps === 10_000,
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    literal(row[key], expectedValue, `${caseId}.gatePredicates.${key}`);
  }
  return expected;
}

function validateBasePairs(cases: readonly StrictGatedReplayCase[]): void {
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
      throw new Error("Strict-gated pairs must be in strictly ascending chronological order");
    }
    if (selected.decisionBlock < FIRST_STRICT_GATED_DECISION_BLOCK
      || selected.decisionBlock > LAST_STRICT_GATED_DECISION_BLOCK) {
      throw new Error(`Pair ${selected.pairId} is outside the frozen evaluation range`);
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

function parsePreregistration(snapshot: JsonSnapshot): V2Preregistration {
  if (snapshot.sha256 !== EXACT_V2_PREREGISTRATION_SHA256) {
    throw new Error("Preregistration is not the exact frozen searcher-public-gated-evaluation-v2 artifact");
  }
  const root = record(snapshot.value, "v2 preregistration");
  literal(root.schemaVersion, 1, "preregistration schemaVersion");
  literal(
    root.status,
    "preregistered_before_formal_v2_cohort_materialization_or_return_replay_after_actor_free_feasibility_scan",
    "preregistration status",
  );
  literal(root.researchOnly, true, "preregistration researchOnly");
  const provenance = record(root.provenance, "preregistration provenance");
  const quarantine = record(root.quarantine, "preregistration quarantine");
  const gate = record(root.publicGate, "preregistration publicGate");
  const selection = record(root.caseSelection, "preregistration caseSelection");
  const execution = record(root.executionReplay, "preregistration executionReplay");
  literal(quarantine.failedV1LastDecisionBlock, 6_270_392, "quarantine.failedV1LastDecisionBlock");
  literal(quarantine.fullEmbargoBlocks, 500, "quarantine.fullEmbargoBlocks");
  literal(quarantine.firstPermittedDecisionBlock, FIRST_STRICT_GATED_DECISION_BLOCK, "quarantine.firstPermittedDecisionBlock");
  literal(quarantine.lastPermittedDecisionBlock, LAST_STRICT_GATED_DECISION_BLOCK, "quarantine.lastPermittedDecisionBlock");
  literal(quarantine.excludeEveryFailedV1SelectedAndControlToken, true, "quarantine failed-v1 exclusion");
  literal(quarantine.excludeEveryDevelopmentUniverseToken, true, "quarantine development exclusion");
  literal(gate.maximumPoolAgeBlocks, 45, "publicGate.maximumPoolAgeBlocks");
  literal(gate.maximumLastSwapRecencyBlocks, 3, "publicGate.maximumLastSwapRecencyBlocks");
  literal(gate.minimumPriorSwaps600Blocks, 2, "publicGate.minimumPriorSwaps600Blocks");
  literal(gate.requiredBuyShareBps600Blocks, 10_000, "publicGate.requiredBuyShareBps600Blocks");
  literal(gate.forbidThresholdWeakening, true, "publicGate.forbidThresholdWeakening");
  literal(selection.maximumPairs, MAXIMUM_STRICT_GATED_PAIRS, "caseSelection.maximumPairs");
  literal(selection.maximumPairsPerEpoch, 1, "caseSelection.maximumPairsPerEpoch");
  literal(selection.tokenReuse, "permanent_cohort_quarantine_after_first_selected_or_control_use", "caseSelection.tokenReuse");
  literal(selection.usedOriginalCandidatePolicy, "skip_entire_epoch_without_rank_fallthrough", "caseSelection.usedOriginalCandidatePolicy");
  literal(execution.notionalUsdE8, FIXED_NOTIONAL_USD_E8, "executionReplay.notionalUsdE8");
  literal(execution.featureCutoff, "decision_block_minus_1", "executionReplay.featureCutoff");
  literal(execution.primaryEntryForkBlock, "decision_block", "executionReplay.primaryEntryForkBlock");
  literal(execution.diagnosticEntryForkBlock, "decision_block_minus_1", "executionReplay.diagnosticEntryForkBlock");
  literal(execution.exitForkBlock, "decision_block_plus_100", "executionReplay.exitForkBlock");
  literal(execution.historicalBaseFeeMultiplierBps, 20_000, "executionReplay.historicalBaseFeeMultiplierBps");
  literal(execution.maximumHistoricalPriceAgeSeconds, MAXIMUM_PRICE_AGE_SECONDS, "executionReplay.maximumHistoricalPriceAgeSeconds");
  literal(execution.marketOrExecutionFailureAccounting, "total_loss", "executionReplay market failure accounting");
  literal(execution.infrastructureOrMeasurementFailureAccounting, "exclude_entire_matched_pair", "executionReplay infrastructure accounting");
  return {
    generatedAt: positiveInteger(root.generatedAt, "preregistration generatedAt"),
    frozenModelSha256: digest(provenance.frozenModelSha256, "provenance.frozenModelSha256"),
    exogenousDatabaseSha256: digest(provenance.actorFreeEpochDatabaseSha256, "provenance.actorFreeEpochDatabaseSha256"),
    failedReplaySha256: digest(provenance.failedV1ReplaySha256, "provenance.failedV1ReplaySha256"),
  };
}

function validateSourceBinding(
  base: StrictGatedReplayManifest,
  preregistrationSnapshot: JsonSnapshot,
  preregistration: V2Preregistration,
): void {
  if (base.sources.formalPreregistration.sha256 !== preregistrationSnapshot.sha256) {
    throw new Error("Preregistration hash does not match the strict manifest source digest");
  }
  if (base.sources.frozenModel.sha256 !== preregistration.frozenModelSha256
    || base.sources.exogenousEpochs.sqliteSha256 !== preregistration.exogenousDatabaseSha256
    || base.sources.failedReplayQuarantine.sha256 !== preregistration.failedReplaySha256) {
    throw new Error("Strict manifest sources do not match the exact v2 preregistration provenance");
  }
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
  candidate: StrictGatedReplayCase,
  pools: ReadonlyMap<string, FrozenPoolRecord>,
): { readonly feeTier: number | null; readonly metadata: StrictGatedRegistryMetadata } {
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

function mapCausalFeatures(features: StrictGatedCausalFeatures): PublicRankerReplayCausalFeatures {
  return {
    cutoffBlock: features.cutoffBlock,
    poolAgeBlocks: features.poolAgeBlocks,
    priorSwapsWindow: features.priorSwaps,
    priorBuysWindow: features.priorBuys,
    priorSellsWindow: features.priorSells,
    priorRoutingRecipientsWindow: features.distinctPriorRecipients,
    buyShareBps: features.buyShareBps,
    lastSwapBlock: features.lastSwapBlock,
    lastSwapRecencyBlocks: features.recencyBlocks,
  };
}

function priceAtCutoff(
  cutoffBlock: number,
  blockTimes: DatabaseSync,
  pricing: DatabaseSync,
): { readonly amountInRaw: string; readonly provenance: SearcherReplayHistoricalUsdSizing } {
  const timeRow = blockTimes.prepare(`
    SELECT block_number, timestamp_ms FROM block_times
    WHERE block_number >= ? ORDER BY block_number LIMIT 1
  `).get(cutoffBlock) as { readonly block_number: unknown; readonly timestamp_ms: unknown } | undefined;
  if (timeRow === undefined) throw new PricingMeasurementError("missing_block_time_timestamp");
  const sampleBlock = nonNegativeInteger(timeRow.block_number, "block_times.block_number");
  const timestampMs = positiveInteger(timeRow.timestamp_ms, "block_times.timestamp_ms");
  const sampleLag = sampleBlock - cutoffBlock;
  if (sampleLag < 0 || sampleLag > MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS) {
    throw new PricingMeasurementError("lagging_block_time_timestamp");
  }
  const timestampSeconds = Math.floor(timestampMs / 1_000);
  if (timestampSeconds <= 0) throw new Error(`Invalid conservative block timestamp for cutoff ${cutoffBlock}`);
  const row = pricing.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number, log_index
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT 1
  `).get(CHAINLINK_ETH_USD_PROXY.toLowerCase(), cutoffBlock, timestampSeconds) as {
    readonly round_id: unknown;
    readonly answer_e8: unknown;
    readonly updated_at: unknown;
    readonly block_number: unknown;
    readonly log_index: unknown;
  } | undefined;
  if (row === undefined) throw new PricingMeasurementError("missing_causal_chainlink_price");
  const roundId = positiveDecimal(row.round_id, "chainlink_rounds.round_id");
  const answerE8 = positiveDecimal(row.answer_e8, "chainlink_rounds.answer_e8");
  const updatedAt = positiveInteger(row.updated_at, "chainlink_rounds.updated_at");
  const roundBlock = nonNegativeInteger(row.block_number, "chainlink_rounds.block_number");
  nonNegativeInteger(row.log_index, "chainlink_rounds.log_index");
  if (roundBlock > cutoffBlock || updatedAt > timestampSeconds) {
    throw new Error(`Noncausal Chainlink round selected for cutoff ${cutoffBlock}`);
  }
  const ageSeconds = timestampSeconds - updatedAt;
  if (ageSeconds > MAXIMUM_PRICE_AGE_SECONDS) {
    throw new PricingMeasurementError("stale_causal_chainlink_price");
  }
  const amountInRaw = usdE8ToWethWei(BigInt(FIXED_NOTIONAL_USD_E8), BigInt(answerE8)).toString();
  if (BigInt(amountInRaw) <= 0n) throw new Error(`Fixed-notional sizing rounded to zero for cutoff ${cutoffBlock}`);
  return {
    amountInRaw,
    provenance: {
      notionalUsdE8: FIXED_NOTIONAL_USD_E8,
      causalSizingBlockNumber: cutoffBlock,
      chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
      chainlinkRoundId: roundId,
      chainlinkAnswerE8: answerE8,
      chainlinkBlockNumber: roundBlock,
      chainlinkUpdatedAt: updatedAt,
      chainlinkAgeSeconds: ageSeconds,
      conservativeEntryTimestampMs: timestampMs,
      conservativeEntryTimestampSeconds: timestampSeconds,
      blockTimeSampleBlockNumber: sampleBlock,
      blockTimeSampleLagBlocks: sampleLag,
    },
  };
}

function validateDatabaseSchemas(blockTimes: DatabaseSync, pricing: DatabaseSync): void {
  assertExactColumns(blockTimes, "block_times", ["block_number", "timestamp_ms"]);
  assertExactColumns(pricing, "chainlink_rounds", [
    "feed_address", "round_id", "answer_e8", "updated_at", "block_number", "transaction_hash", "log_index",
  ]);
}

function assertExactColumns(database: DatabaseSync, table: string, expected: readonly string[]): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { readonly name: string }[];
  const actual = rows.map((row) => row.name);
  if (actual.length !== expected.length || expected.some((name, index) => actual[index] !== name)) {
    throw new Error(`Source schema mismatch for ${table}`);
  }
}

function resolvePaths(input: BuildSearcherStrictGatedOracleCasesInput): ResolvedPaths {
  return {
    baseManifestPath: resolve(input.baseManifestPath),
    preregistrationPath: resolve(input.preregistrationPath),
    poolRegistryPath: resolve(input.poolRegistryPath),
    blockTimesDatabasePath: resolve(input.blockTimesDatabasePath),
    pricingDatabasePath: resolve(input.pricingDatabasePath),
    oracleManifestOutputPath: resolve(input.oracleManifestOutputPath),
    attributionSidecarOutputPath: resolve(input.attributionSidecarOutputPath),
    selectorExitPlanOutputPath: resolve(input.selectorExitPlanOutputPath),
  };
}

interface ResolvedPaths extends Omit<BuildSearcherStrictGatedOracleCasesInput, "entryBlockOffset"> {}

function snapshotJson(path: string, label: string): JsonSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; }
  catch (error) { throw new Error(`${label} is not valid JSON: ${String(error)}`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}

function snapshotDatabase(path: string, label: string): DatabaseSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const sha256 = hashFile(path);
  const walPath = `${path}-wal`;
  const walSha256 = existsSync(walPath) ? hashFile(walPath) : null;
  return {
    path,
    sha256,
    walSha256,
    fullSnapshotSha256: hashBytes(Buffer.from(`${sha256}:${walSha256 ?? "none"}`, "utf8")),
    identity: statIdentity(path),
    walIdentity: existsSync(walPath) ? statIdentity(walPath) : null,
  };
}

function copyDatabaseSnapshot(snapshot: DatabaseSnapshot, root: string, name: string): string {
  const copyPath = join(root, `${name}.sqlite`);
  copyFileSync(snapshot.path, copyPath);
  if (hashFile(copyPath) !== snapshot.sha256) {
    throw new Error(`Source database changed while its frozen copy was created: ${snapshot.path}`);
  }
  if (snapshot.walSha256 !== null) {
    const sourceWalPath = `${snapshot.path}-wal`;
    const copyWalPath = `${copyPath}-wal`;
    if (!existsSync(sourceWalPath)) throw new Error(`Source WAL disappeared while copying: ${sourceWalPath}`);
    copyFileSync(sourceWalPath, copyWalPath);
    if (hashFile(copyWalPath) !== snapshot.walSha256) {
      throw new Error(`Source WAL changed while its frozen copy was created: ${sourceWalPath}`);
    }
  }
  return copyPath;
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256) {
    throw new Error(`JSON source changed while building strict-gated oracle cases: ${snapshot.path}`);
  }
}

function assertDatabaseStable(snapshot: DatabaseSnapshot, label: string): void {
  const walPath = `${snapshot.path}-wal`;
  const walIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  const walSha256 = existsSync(walPath) ? hashFile(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256
    || walIdentity !== snapshot.walIdentity || walSha256 !== snapshot.walSha256) {
    throw new Error(`${label} changed while building strict-gated oracle cases`);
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
  for (const output of outputs) {
    if (sources.some((source) => pathsReferToSameFile(source, output))) {
      throw new Error("Strict-gated oracle outputs may not overwrite a source artifact");
    }
  }
  for (let index = 0; index < outputs.length; index += 1) {
    for (let other = index + 1; other < outputs.length; other += 1) {
      if (pathsReferToSameFile(outputs[index]!, outputs[other]!)) {
        throw new Error("Strict-gated oracle outputs must be distinct");
      }
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  return realpathSync(left) === realpathSync(right);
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
      throw new Error(`${field}.${key} is forbidden in actor-free replay input`);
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
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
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

function positiveDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new Error(`${field} must be positive decimal`);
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

function parseEntryBlockOffset(value: unknown): 0 | 1 {
  if (value !== 0 && value !== 1) throw new RangeError("entryBlockOffset must be exactly 0 or 1");
  return value;
}

function evaluatorRole(role: StrictGatedReplayCase["role"]): EvaluatorRole {
  return role === "selected" ? "selected" : "skipped_control";
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function sqliteDataVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA data_version").get() as { readonly data_version: number };
  return nonNegativeInteger(row.data_version, "sqlite data_version");
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashFile(path: string): string {
  return hashBytes(readFileSync(path));
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function main(): void {
  const [
    baseManifestPath,
    preregistrationPath,
    poolRegistryPath,
    blockTimesDatabasePath,
    pricingDatabasePath,
    entryBlockOffsetRaw,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  ] = process.argv.slice(2);
  if (baseManifestPath === undefined || preregistrationPath === undefined || poolRegistryPath === undefined
    || blockTimesDatabasePath === undefined || pricingDatabasePath === undefined || entryBlockOffsetRaw === undefined
    || oracleManifestOutputPath === undefined || attributionSidecarOutputPath === undefined
    || selectorExitPlanOutputPath === undefined) {
    throw new Error(
      "Usage: build-searcher-strict-gated-oracle-cases <strict.json> <v2-preregistration.json> <pools.json> "
      + "<block-times.sqlite> <pricing.sqlite> <entry-offset:0|1> <oracle.json> <attribution.json> <exit-plan.json>",
    );
  }
  const offset = Number(entryBlockOffsetRaw);
  const built = buildSearcherStrictGatedOracleCases({
    baseManifestPath,
    preregistrationPath,
    poolRegistryPath,
    blockTimesDatabasePath,
    pricingDatabasePath,
    entryBlockOffset: parseEntryBlockOffset(offset),
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  });
  console.log(JSON.stringify({
    cases: built.oracleManifest.cases.length,
    pairs: built.oracleManifest.cases.length / 2,
    entryBlockOffset: offset,
  }));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
