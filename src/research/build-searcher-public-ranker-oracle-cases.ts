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
  type OracleExitManifest,
  type OracleManifest,
} from "../oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY, usdE8ToWethWei } from "../pricing/chainlink.js";
import type {
  PublicRankerReplayCase,
  PublicRankerReplayCausalFeatures,
  SearcherPublicRankerReplayManifest,
} from "./select-searcher-public-ranker-replay.js";
import type { SearcherReplayHistoricalUsdSizing } from "./size-searcher-matched-replay.js";

const FIXED_NOTIONAL_USD_E8 = "2500000000";
const MAXIMUM_PRICE_AGE_SECONDS = 21_600;
const MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS = 25;
const EXIT_DELAY_BLOCKS = 100;
const MAXIMUM_PAIRS = 200;
const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const SHA256 = /^[0-9a-f]{64}$/u;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;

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

interface PreregisteredExecutionPolicy {
  readonly generatedAt: number;
  readonly fixedNotionalUsdE8: typeof FIXED_NOTIONAL_USD_E8;
  readonly entryBlock: "decision_block_minus_1";
  readonly exitBlock: "decision_block_plus_100";
  readonly historicalBaseFeeMultiplier: 2;
  readonly maximumHistoricalUsdPriceAgeSeconds: typeof MAXIMUM_PRICE_AGE_SECONDS;
}

export interface PublicRankerRegistryMetadata {
  readonly poolAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly registrySource: "factory_log" | "research_seed";
  readonly validationStatus: "validated_against_frozen_pool_registry";
}

export interface PublicRankerModelProvenance {
  readonly evaluationKind: "exogenous_public_ranker";
  readonly originalModelRank: number;
  readonly availableRank: 1 | 2;
  readonly modelScore: number;
  readonly frozenModelSha256: string;
  readonly modelKind: typeof MODEL_KIND;
}

export interface PublicRankerOracleCaseAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: "selected" | "skipped_control";
  readonly controlOrdinal: null | 1;
  readonly chronologySplit: "evaluation";
  readonly causalFeatures: PublicRankerReplayCausalFeatures;
  readonly modelProvenance: PublicRankerModelProvenance;
  readonly registryMetadata: PublicRankerRegistryMetadata;
  readonly pricingProvenance: SearcherReplayHistoricalUsdSizing;
}

export interface PublicRankerOracleAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly source: {
    readonly baseManifestPath: string;
    readonly baseManifestSha256: string;
    readonly baseManifestSchemaVersion: 1;
    readonly baseManifestSources: SearcherPublicRankerReplayManifest["sources"];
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
      readonly entryBlock: "decision_block_minus_1";
      readonly exitBlock: "decision_block_plus_100";
      readonly historicalBaseFeeMultiplier: 2;
      readonly maximumHistoricalUsdPriceAgeSeconds: typeof MAXIMUM_PRICE_AGE_SECONDS;
    };
  };
  readonly cases: Readonly<Record<string, PublicRankerOracleCaseAttribution>>;
}

export interface PublicRankerSelectorExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: "selected" | "skipped_control";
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

export interface PublicRankerSelectorExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly cases: readonly PublicRankerSelectorExitPlanCase[];
}

export interface BuildSearcherPublicRankerOracleCasesInput {
  readonly baseManifestPath: string;
  readonly preregistrationPath: string;
  readonly poolRegistryPath: string;
  readonly blockTimesDatabasePath: string;
  readonly pricingDatabasePath: string;
  readonly oracleManifestOutputPath: string;
  readonly attributionSidecarOutputPath: string;
  readonly selectorExitPlanOutputPath: string;
}

export interface BuiltSearcherPublicRankerOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: PublicRankerOracleAttributionSidecar;
  readonly selectorExitPlan: PublicRankerSelectorExitPlan;
}

/** Converts a frozen actor-free selection into exact, fixed-notional replay inputs. */
export function buildSearcherPublicRankerOracleCases(
  input: BuildSearcherPublicRankerOracleCasesInput,
): BuiltSearcherPublicRankerOracleCases {
  const paths = resolvePaths(input);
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

  const baseSnapshot = snapshotJson(paths.baseManifestPath, "public-ranker replay manifest");
  const preregistrationSnapshot = snapshotJson(paths.preregistrationPath, "preregistration");
  const registrySnapshot = snapshotJson(paths.poolRegistryPath, "pool registry");
  const blockTimesSnapshot = snapshotDatabase(paths.blockTimesDatabasePath, "block-times database");
  const pricingSnapshot = snapshotDatabase(paths.pricingDatabasePath, "pricing database");

  const base = parseBaseManifest(baseSnapshot.value);
  validatePreregistrationDigest(base, preregistrationSnapshot);
  const preregistration = parsePreregistration(preregistrationSnapshot.value);
  validateSourceBinding(base, baseSnapshot, preregistration, preregistrationSnapshot);
  const pools = parsePoolRegistry(registrySnapshot.value);

  const databaseCopyRoot = mkdtempSync(join(tmpdir(), "public-ranker-oracle-sources-"));
  const blockTimesCopyPath = copyDatabaseSnapshot(blockTimesSnapshot, databaseCopyRoot, "block-times");
  const pricingCopyPath = copyDatabaseSnapshot(pricingSnapshot, databaseCopyRoot, "pricing");
  const blockTimes = new DatabaseSync(blockTimesCopyPath, { readOnly: true });
  const pricing = new DatabaseSync(pricingCopyPath, { readOnly: true });
  let built: BuiltSearcherPublicRankerOracleCases;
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
      paths,
      baseSnapshot,
      preregistrationSnapshot,
      registrySnapshot,
      blockTimesSnapshot,
      pricingSnapshot,
    });
    if (sqliteDataVersion(blockTimes) !== blockTimesDataVersion
      || sqliteDataVersion(pricing) !== pricingDataVersion) {
      throw new Error("Source SQLite database changed while public-ranker oracle cases were built");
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
  readonly base: SearcherPublicRankerReplayManifest;
  readonly preregistration: PreregisteredExecutionPolicy;
  readonly pools: ReadonlyMap<string, FrozenPoolRecord>;
  readonly blockTimes: DatabaseSync;
  readonly pricing: DatabaseSync;
  readonly paths: ResolvedPaths;
  readonly baseSnapshot: JsonSnapshot;
  readonly preregistrationSnapshot: JsonSnapshot;
  readonly registrySnapshot: JsonSnapshot;
  readonly blockTimesSnapshot: DatabaseSnapshot;
  readonly pricingSnapshot: DatabaseSnapshot;
}): BuiltSearcherPublicRankerOracleCases {
  const attributionCases: Record<string, PublicRankerOracleCaseAttribution> = {};
  const pricingByCutoff = new Map<number, {
    readonly amountInRaw: string;
    readonly provenance: SearcherReplayHistoricalUsdSizing;
  }>();
  const oracleCases = input.base.cases.map((candidate) => {
    const pool = enrichPool(candidate, input.pools);
    let sizing = pricingByCutoff.get(candidate.causalFeatures.cutoffBlock);
    if (sizing === undefined) {
      sizing = priceAtCutoff(candidate.causalFeatures.cutoffBlock, input.blockTimes, input.pricing);
      pricingByCutoff.set(candidate.causalFeatures.cutoffBlock, sizing);
    }
    attributionCases[candidate.caseId] = {
      pairId: candidate.pairId,
      choiceEventId: candidate.epochId,
      role: candidate.role,
      controlOrdinal: candidate.controlOrdinal,
      chronologySplit: "evaluation",
      causalFeatures: candidate.causalFeatures,
      modelProvenance: {
        evaluationKind: candidate.evaluationKind,
        originalModelRank: candidate.originalModelRank,
        availableRank: candidate.availableRank,
        modelScore: candidate.modelScore,
        frozenModelSha256: input.base.sources.frozenModel.sha256,
        modelKind: MODEL_KIND,
      },
      registryMetadata: pool.metadata,
      pricingProvenance: sizing.provenance,
    };
    return {
      caseId: candidate.caseId,
      ammVersion: candidate.ammVersion,
      blockNumber: candidate.causalFeatures.cutoffBlock,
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
    };
  });
  const oracleManifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.base.generatedAt,
    cases: oracleCases,
  });
  const attributionSidecar: PublicRankerOracleAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.base.generatedAt,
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
        fixedNotionalUsdE8: input.preregistration.fixedNotionalUsdE8,
        entryBlock: input.preregistration.entryBlock,
        exitBlock: input.preregistration.exitBlock,
        historicalBaseFeeMultiplier: input.preregistration.historicalBaseFeeMultiplier,
        maximumHistoricalUsdPriceAgeSeconds: input.preregistration.maximumHistoricalUsdPriceAgeSeconds,
      },
    },
    cases: attributionCases,
  };
  const selectorExitPlan: PublicRankerSelectorExitPlan = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.base.generatedAt,
    cases: input.base.cases.map((candidate) => ({
      caseId: `${candidate.caseId}-exit-b100`,
      entryCaseId: candidate.caseId,
      pairId: candidate.pairId,
      role: candidate.role,
      chronologySplit: "evaluation",
      ammVersion: candidate.ammVersion,
      entryBlockNumber: candidate.decisionBlock,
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
  // Validate the standard fields now; tokenAmountRaw is intentionally unresolved in this selector plan.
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
  return { oracleManifest, attributionSidecar, selectorExitPlan };
}

function parseBaseManifest(value: unknown): SearcherPublicRankerReplayManifest {
  assertNoForbiddenFields(value, "base manifest");
  const root = exactRecord(value, "base manifest", [
    "schemaVersion", "chainId", "generatedAt", "quoteAddress", "fixedQuoteAmountRaw", "sources", "cases",
  ]);
  literal(root.schemaVersion, 1, "base manifest schemaVersion");
  literal(root.chainId, CHAIN_ID, "base manifest chainId");
  const generatedAt = positiveInteger(root.generatedAt, "base manifest generatedAt");
  const quoteAddress = address(root.quoteAddress, "base manifest quoteAddress");
  if (!sameAddress(quoteAddress, QUOTE_TOKENS.weth)) {
    throw new Error("Public-ranker replay manifest must use canonical WETH");
  }
  literal(root.fixedQuoteAmountRaw, "1", "base manifest fixedQuoteAmountRaw");
  const sources = parseBaseSources(root.sources);
  if (!Array.isArray(root.cases) || root.cases.length === 0 || root.cases.length % 2 !== 0) {
    throw new Error("Public-ranker replay manifest must contain whole selected/control pairs");
  }
  const cases = root.cases.map((candidate, index) => parseBaseCase(candidate, index, quoteAddress));
  validateBasePairs(cases);
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    quoteAddress,
    fixedQuoteAmountRaw: "1",
    sources,
    cases,
  };
}

function parseBaseSources(value: unknown): SearcherPublicRankerReplayManifest["sources"] {
  const root = exactRecord(value, "base manifest sources", ["exogenousEpochs", "frozenModel", "preregistration"]);
  const exogenous = exactRecord(root.exogenousEpochs, "sources.exogenousEpochs", [
    "sqliteSha256", "walSha256", "fullSnapshotSha256", "buildMetadataSha256", "buildSchemaVersion",
  ]);
  const model = exactRecord(root.frozenModel, "sources.frozenModel", ["sha256", "schemaVersion", "modelKind"]);
  const preregistration = exactRecord(root.preregistration, "sources.preregistration", ["sha256", "schemaVersion"]);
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
    preregistration: {
      sha256: digest(preregistration.sha256, "sources.preregistration.sha256"),
      schemaVersion: literal(preregistration.schemaVersion, 1, "sources.preregistration.schemaVersion"),
    },
  };
}

function parseBaseCase(value: unknown, index: number, quoteAddress: Address): PublicRankerReplayCase {
  const field = `base manifest cases[${index}]`;
  const row = exactRecord(value, field, [
    "caseId", "pairId", "role", "controlOrdinal", "evaluationKind", "epochId", "decisionBlock",
    "originalModelRank", "availableRank", "modelScore", "ammVersion", "blockNumber", "poolAddress",
    "tokenAddress", "quoteAddress", "amountInRaw", "feeTier", "causalFeatures", "liquidityStatus",
    "executabilityStatus", "feeTierStatus", "oracleInputStatus",
  ]);
  const caseId = nonEmptyString(row.caseId, `${field}.caseId`);
  const pairId = nonEmptyString(row.pairId, `${caseId}.pairId`);
  const role = enumValue(row.role, ["selected", "skipped_control"] as const, `${caseId}.role`);
  const controlOrdinal = row.controlOrdinal === null ? null : literal(row.controlOrdinal, 1, `${caseId}.controlOrdinal`);
  if ((role === "selected") !== (controlOrdinal === null)) throw new Error(`Control ordinal mismatch for ${caseId}`);
  const decisionBlock = positiveInteger(row.decisionBlock, `${caseId}.decisionBlock`);
  const epochId = nonEmptyString(row.epochId, `${caseId}.epochId`);
  if (epochId !== `exogenous-${decisionBlock}`) throw new Error(`Epoch identity mismatch for ${caseId}`);
  const expectedPairId = `public-ranker-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  if (pairId !== expectedPairId) throw new Error(`Pair identity mismatch for ${caseId}`);
  const expectedCaseId = `${pairId}-${role === "selected" ? "selected" : "control-1"}`;
  if (caseId !== expectedCaseId) throw new Error(`Case identity mismatch for ${caseId}`);
  literal(row.evaluationKind, "exogenous_public_ranker", `${caseId}.evaluationKind`);
  const originalModelRank = positiveInteger(row.originalModelRank, `${caseId}.originalModelRank`);
  const availableRank = literal(row.availableRank, role === "selected" ? 1 : 2, `${caseId}.availableRank`);
  if (originalModelRank < availableRank) throw new Error(`Original model rank is inconsistent for ${caseId}`);
  const modelScore = finiteNumber(row.modelScore, `${caseId}.modelScore`);
  const ammVersion = enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`);
  literal(row.blockNumber, decisionBlock, `${caseId}.blockNumber`);
  const poolAddress = address(row.poolAddress, `${caseId}.poolAddress`);
  const tokenAddress = address(row.tokenAddress, `${caseId}.tokenAddress`);
  const caseQuoteAddress = address(row.quoteAddress, `${caseId}.quoteAddress`);
  if (!sameAddress(caseQuoteAddress, quoteAddress) || sameAddress(tokenAddress, quoteAddress)) {
    throw new Error(`Quote/token identity mismatch for ${caseId}`);
  }
  literal(row.amountInRaw, "1", `${caseId}.amountInRaw`);
  literal(row.feeTier, null, `${caseId}.feeTier`);
  const causalFeatures = parseCausalFeatures(row.causalFeatures, caseId, decisionBlock);
  literal(
    row.liquidityStatus,
    "unresolved_activity_source_has_no_as_of_depth",
    `${caseId}.liquidityStatus`,
  );
  literal(
    row.executabilityStatus,
    "unresolved_requires_exact_fixed_notional_replay",
    `${caseId}.executabilityStatus`,
  );
  literal(
    row.feeTierStatus,
    ammVersion === "v2" ? "not_applicable_v2" : "unresolved_activity_source_has_no_v3_fee_tier",
    `${caseId}.feeTierStatus`,
  );
  literal(
    row.oracleInputStatus,
    ammVersion === "v2" ? "ready_for_v2_exact_probe" : "blocked_pending_v3_fee_tier_enrichment",
    `${caseId}.oracleInputStatus`,
  );
  return {
    caseId,
    pairId,
    role,
    controlOrdinal,
    evaluationKind: "exogenous_public_ranker",
    epochId,
    decisionBlock,
    originalModelRank,
    availableRank,
    modelScore,
    ammVersion,
    blockNumber: decisionBlock,
    poolAddress,
    tokenAddress,
    quoteAddress: caseQuoteAddress,
    amountInRaw: "1",
    feeTier: null,
    causalFeatures,
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: ammVersion === "v2"
      ? "not_applicable_v2"
      : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: ammVersion === "v2"
      ? "ready_for_v2_exact_probe"
      : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function parseCausalFeatures(value: unknown, caseId: string, decisionBlock: number): PublicRankerReplayCausalFeatures {
  const row = exactRecord(value, `${caseId}.causalFeatures`, [
    "cutoffBlock", "poolAgeBlocks", "priorSwapsWindow", "priorBuysWindow", "priorSellsWindow",
    "priorRoutingRecipientsWindow", "buyShareBps", "lastSwapBlock", "lastSwapRecencyBlocks",
  ]);
  const features: PublicRankerReplayCausalFeatures = {
    cutoffBlock: positiveInteger(row.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`),
    poolAgeBlocks: positiveInteger(row.poolAgeBlocks, `${caseId}.causalFeatures.poolAgeBlocks`),
    priorSwapsWindow: positiveInteger(row.priorSwapsWindow, `${caseId}.causalFeatures.priorSwapsWindow`),
    priorBuysWindow: nonNegativeInteger(row.priorBuysWindow, `${caseId}.causalFeatures.priorBuysWindow`),
    priorSellsWindow: nonNegativeInteger(row.priorSellsWindow, `${caseId}.causalFeatures.priorSellsWindow`),
    priorRoutingRecipientsWindow: nonNegativeInteger(
      row.priorRoutingRecipientsWindow,
      `${caseId}.causalFeatures.priorRoutingRecipientsWindow`,
    ),
    buyShareBps: integerInRange(row.buyShareBps, 0, 10_000, `${caseId}.causalFeatures.buyShareBps`),
    lastSwapBlock: nonNegativeInteger(row.lastSwapBlock, `${caseId}.causalFeatures.lastSwapBlock`),
    lastSwapRecencyBlocks: positiveInteger(
      row.lastSwapRecencyBlocks,
      `${caseId}.causalFeatures.lastSwapRecencyBlocks`,
    ),
  };
  if (features.cutoffBlock !== decisionBlock - 1
    || features.poolAgeBlocks > decisionBlock
    || features.priorBuysWindow + features.priorSellsWindow > features.priorSwapsWindow
    || features.priorRoutingRecipientsWindow > features.priorSwapsWindow
    || features.buyShareBps !== Math.floor(features.priorBuysWindow * 10_000 / features.priorSwapsWindow)
    || features.lastSwapBlock >= decisionBlock
    || features.lastSwapRecencyBlocks !== decisionBlock - features.lastSwapBlock) {
    throw new Error(`Noncausal or inconsistent b-1 features for ${caseId}`);
  }
  return features;
}

function validateBasePairs(cases: readonly PublicRankerReplayCase[]): void {
  if (cases.length / 2 > MAXIMUM_PAIRS) throw new Error(`Public-ranker replay exceeds ${MAXIMUM_PAIRS} pairs`);
  const caseIds = new Set<string>();
  const pairIds = new Set<string>();
  const tokens = new Set<string>();
  let previousDecisionBlock = -1;
  for (let index = 0; index < cases.length; index += 2) {
    const selected = cases[index]!;
    const control = cases[index + 1]!;
    if (selected.role !== "selected" || control.role !== "skipped_control"
      || selected.pairId !== control.pairId || selected.epochId !== control.epochId
      || selected.decisionBlock !== control.decisionBlock) {
      throw new Error(`Cases at index ${index} do not form exactly one selected/control pair`);
    }
    if (selected.decisionBlock <= previousDecisionBlock) {
      throw new Error("Public-ranker pairs must be the chronological first pairs in strictly ascending order");
    }
    previousDecisionBlock = selected.decisionBlock;
    if (pairIds.has(selected.pairId)) throw new Error(`Duplicate pair ${selected.pairId}`);
    pairIds.add(selected.pairId);
    if (selected.modelScore < control.modelScore
      || (selected.modelScore === control.modelScore
        && selected.tokenAddress.toLowerCase() > control.tokenAddress.toLowerCase())) {
      throw new Error(`Model rank/score order mismatch for ${selected.pairId}`);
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

function parsePreregistration(value: unknown): PreregisteredExecutionPolicy {
  const root = record(value, "preregistration");
  literal(root.schemaVersion, 1, "preregistration schemaVersion");
  literal(root.status, "preregistered_before_model_fit_or_exogenous_return_replay", "preregistration status");
  literal(root.researchOnly, true, "preregistration researchOnly");
  literal(
    root.safetyBoundary,
    "read_only_no_wallet_keys_orders_signatures_broadcasts_or_trades",
    "preregistration safetyBoundary",
  );
  const execution = record(root.executionReplay, "preregistration executionReplay");
  literal(execution.quoteAsset, "canonical_weth", "executionReplay.quoteAsset");
  literal(execution.fixedNotionalUsdE8, FIXED_NOTIONAL_USD_E8, "executionReplay.fixedNotionalUsdE8");
  literal(execution.entryBlock, "decision_block_minus_1", "executionReplay.entryBlock");
  literal(execution.exitBlock, "decision_block_plus_100", "executionReplay.exitBlock");
  literal(execution.historicalBaseFeeMultiplier, 2, "executionReplay.historicalBaseFeeMultiplier");
  literal(
    execution.maximumHistoricalUsdPriceAgeSeconds,
    MAXIMUM_PRICE_AGE_SECONDS,
    "executionReplay.maximumHistoricalUsdPriceAgeSeconds",
  );
  return {
    generatedAt: positiveInteger(root.generatedAt, "preregistration generatedAt"),
    fixedNotionalUsdE8: FIXED_NOTIONAL_USD_E8,
    entryBlock: "decision_block_minus_1",
    exitBlock: "decision_block_plus_100",
    historicalBaseFeeMultiplier: 2,
    maximumHistoricalUsdPriceAgeSeconds: MAXIMUM_PRICE_AGE_SECONDS,
  };
}

function validateSourceBinding(
  base: SearcherPublicRankerReplayManifest,
  baseSnapshot: JsonSnapshot,
  preregistration: PreregisteredExecutionPolicy,
  preregistrationSnapshot: JsonSnapshot,
): void {
  validatePreregistrationDigest(base, preregistrationSnapshot);
  if (base.generatedAt !== preregistration.generatedAt) {
    throw new Error("Base manifest and preregistration generatedAt mismatch");
  }
  if (!SHA256.test(baseSnapshot.sha256)) throw new Error("Base manifest digest is invalid");
}

function validatePreregistrationDigest(
  base: SearcherPublicRankerReplayManifest,
  preregistrationSnapshot: JsonSnapshot,
): void {
  if (base.sources.preregistration.sha256 !== preregistrationSnapshot.sha256) {
    throw new Error("Preregistration hash does not match the base manifest source digest");
  }
}

function parsePoolRegistry(value: unknown): ReadonlyMap<string, FrozenPoolRecord> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("Pool registry must be a non-empty PoolRecord array");
  }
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
  candidate: PublicRankerReplayCase,
  pools: ReadonlyMap<string, FrozenPoolRecord>,
): { readonly feeTier: number | null; readonly metadata: PublicRankerRegistryMetadata } {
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

function priceAtCutoff(
  cutoffBlock: number,
  blockTimes: DatabaseSync,
  pricing: DatabaseSync,
): { readonly amountInRaw: string; readonly provenance: SearcherReplayHistoricalUsdSizing } {
  const timeRow = blockTimes.prepare(`
    SELECT block_number, timestamp_ms FROM block_times
    WHERE block_number >= ? ORDER BY block_number LIMIT 1
  `).get(cutoffBlock) as { readonly block_number: unknown; readonly timestamp_ms: unknown } | undefined;
  if (timeRow === undefined) throw new Error(`Missing conservative block timestamp for cutoff ${cutoffBlock}`);
  const sampleBlock = nonNegativeInteger(timeRow.block_number, "block_times.block_number");
  const timestampMs = positiveInteger(timeRow.timestamp_ms, "block_times.timestamp_ms");
  const sampleLag = sampleBlock - cutoffBlock;
  if (sampleLag < 0 || sampleLag > MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS) {
    throw new Error(`Block timestamp lag ${sampleLag} exceeds ${MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS} for cutoff ${cutoffBlock}`);
  }
  const timestampSeconds = Math.floor(timestampMs / 1_000);
  if (timestampSeconds <= 0) throw new Error(`Invalid conservative block timestamp for cutoff ${cutoffBlock}`);
  const row = pricing.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number, log_index
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT 1
  `).get(
    CHAINLINK_ETH_USD_PROXY.toLowerCase(),
    cutoffBlock,
    timestampSeconds,
  ) as {
    readonly round_id: unknown;
    readonly answer_e8: unknown;
    readonly updated_at: unknown;
    readonly block_number: unknown;
    readonly log_index: unknown;
  } | undefined;
  if (row === undefined) throw new Error(`Missing causal Chainlink ETH/USD price for cutoff ${cutoffBlock}`);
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
    throw new Error(
      `Stale Chainlink price for cutoff ${cutoffBlock}: age ${ageSeconds}s exceeds ${MAXIMUM_PRICE_AGE_SECONDS}s`,
    );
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

function resolvePaths(input: BuildSearcherPublicRankerOracleCasesInput): ResolvedPaths {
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

interface ResolvedPaths extends Required<BuildSearcherPublicRankerOracleCasesInput> {}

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
    throw new Error(`JSON source changed while building public-ranker oracle cases: ${snapshot.path}`);
  }
}

function assertDatabaseStable(snapshot: DatabaseSnapshot, label: string): void {
  const walPath = `${snapshot.path}-wal`;
  const walIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  const walSha256 = existsSync(walPath) ? hashFile(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256
    || walIdentity !== snapshot.walIdentity || walSha256 !== snapshot.walSha256) {
    throw new Error(`${label} changed while building public-ranker oracle cases`);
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
      throw new Error("Public-ranker oracle outputs may not overwrite a source artifact");
    }
  }
  for (let index = 0; index < outputs.length; index += 1) {
    for (let other = index + 1; other < outputs.length; other += 1) {
      if (pathsReferToSameFile(outputs[index]!, outputs[other]!)) {
        throw new Error("Public-ranker oracle outputs must be distinct");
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
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  ] = process.argv.slice(2);
  if (baseManifestPath === undefined || preregistrationPath === undefined || poolRegistryPath === undefined
    || blockTimesDatabasePath === undefined || pricingDatabasePath === undefined
    || oracleManifestOutputPath === undefined || attributionSidecarOutputPath === undefined
    || selectorExitPlanOutputPath === undefined) {
    throw new Error(
      "Usage: build-searcher-public-ranker-oracle-cases <base.json> <preregistration.json> <pools.json> "
      + "<block-times.sqlite> <pricing.sqlite> <oracle.json> <attribution.json> <exit-plan.json>",
    );
  }
  const built = buildSearcherPublicRankerOracleCases({
    baseManifestPath,
    preregistrationPath,
    poolRegistryPath,
    blockTimesDatabasePath,
    pricingDatabasePath,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    selectorExitPlanOutputPath,
  });
  console.log(JSON.stringify({ cases: built.oracleManifest.cases.length, pairs: built.oracleManifest.cases.length / 2 }));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
