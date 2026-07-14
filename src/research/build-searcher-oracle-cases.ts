import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  parseOracleManifest,
  type OracleManifest,
} from "../oracle/types.js";
import type {
  EnrichedSearcherPoolMetadata,
  PoolMetadataEnrichedMatchedEntryReplayCase,
  PoolMetadataEnrichedMatchedEntryReplayManifest,
} from "./enrich-searcher-matched-replay.js";
import type {
  CausalActivityFeatures,
  MatchedEntryReplayCase,
  MatchedEntryReplayManifest,
} from "./select-searcher-matched-replay.js";
import type {
  HistoricalUsdSizedMatchedEntryReplayCase,
  HistoricalUsdSizedMatchedEntryReplayManifest,
  SearcherReplayHistoricalUsdSizing,
} from "./size-searcher-matched-replay.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;
const SAMPLE_SCORE = /^[0-9a-f]{64}$/u;

type ParsedCommonCase = Omit<
  MatchedEntryReplayCase,
  "feeTier" | "feeTierStatus" | "oracleInputStatus"
> & {
  readonly feeTier: number | null;
  readonly feeTierStatus: "not_applicable_v2" | "unresolved_activity_source_has_no_v3_fee_tier"
    | "resolved_from_frozen_pool_registry";
  readonly oracleInputStatus: "ready_for_v2_exact_probe" | "blocked_pending_v3_fee_tier_enrichment"
    | "ready_for_v3_exact_probe";
};

export interface SearcherOracleCaseAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly actor: {
    readonly address: Address;
    readonly transactionHash: Hex;
    readonly transactionIndex: number;
  };
  readonly role: "selected" | "skipped_control";
  readonly controlOrdinal: number | null;
  readonly chronologySplit: "development" | "evaluation";
  readonly causalFeatures: CausalActivityFeatures;
  readonly sourceSampleScore: string | null;
  readonly registryMetadata: EnrichedSearcherPoolMetadata;
  readonly pricingProvenance: SearcherReplayHistoricalUsdSizing;
}

export interface SearcherOracleAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly source: {
    readonly baseManifestPath: string;
    readonly baseManifestSha256: string;
    readonly baseManifestSchemaVersion: 1;
    readonly enrichedManifestPath: string;
    readonly enrichedManifestSha256: string;
    readonly sizedManifestPath: string;
    readonly sizedManifestSha256: string;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly poolRegistrySchema: "pool_record_array_v1";
    readonly blockTimesDatabasePath: string;
    readonly blockTimesDatabaseSha256: string;
    readonly pricingDatabasePath: string;
    readonly pricingDatabaseSha256: string;
  };
  readonly cases: Readonly<Record<string, SearcherOracleCaseAttribution>>;
}

export interface BuildSearcherOracleCasesInput {
  readonly baseManifestPath: string;
  readonly enrichedManifestPath: string;
  readonly sizedManifestPath: string;
  readonly oracleManifestOutputPath?: string;
  readonly attributionSidecarOutputPath?: string;
}

export interface BuiltSearcherOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: SearcherOracleAttributionSidecar;
}

/**
 * Adapts frozen matched-replay evidence to the exact execution oracle without
 * performing any network or transaction operation.
 */
export function buildSearcherOracleCases(
  input: BuildSearcherOracleCasesInput,
): BuiltSearcherOracleCases {
  const baseManifestPath = resolve(input.baseManifestPath);
  const enrichedManifestPath = resolve(input.enrichedManifestPath);
  const sizedManifestPath = resolve(input.sizedManifestPath);
  const sourcePaths = [baseManifestPath, enrichedManifestPath, sizedManifestPath];
  const outputPaths = [input.oracleManifestOutputPath, input.attributionSidecarOutputPath]
    .filter((value): value is string => value !== undefined)
    .map((value) => resolve(value));
  assertDistinctPaths(sourcePaths, outputPaths);

  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const baseSource = readFrozenJson(baseManifestPath, "base matched replay manifest");
  const enrichedSource = readFrozenJson(enrichedManifestPath, "pool-enriched matched replay manifest");
  const sizedSource = readFrozenJson(sizedManifestPath, "historical-USD-sized matched replay manifest");
  const base = parseBaseManifest(baseSource.value);
  const enriched = parseEnrichedManifest(enrichedSource.value);
  const sized = parseSizedManifest(sizedSource.value);

  validateManifestProvenance({
    base,
    enriched,
    sized,
    baseManifestPath,
    baseManifestSha256: baseSource.sha256,
  });
  const enrichedById = indexCases(enriched.cases, "pool-enriched manifest");
  const sizedById = indexCases(sized.cases, "historical-USD-sized manifest");
  assertIdenticalCaseSets(base.cases, enrichedById, sizedById);

  const attribution: Record<string, SearcherOracleCaseAttribution> = {};
  const oracleCandidate: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: base.generatedAt,
    cases: base.cases.map((baseCase) => {
      const enrichedCase = enrichedById.get(baseCase.caseId)!;
      const sizedCase = sizedById.get(baseCase.caseId)!;
      validateJoinedCase(baseCase, enrichedCase, sizedCase, sized);
      attribution[baseCase.caseId] = {
        pairId: baseCase.pairId,
        choiceEventId: baseCase.choiceEventId,
        actor: {
          address: baseCase.actorAddress,
          transactionHash: baseCase.actorTransactionHash as Hex,
          transactionIndex: baseCase.actorTransactionIndex,
        },
        role: baseCase.role,
        controlOrdinal: baseCase.controlOrdinal,
        chronologySplit: baseCase.chronologySplit,
        causalFeatures: baseCase.causalFeatures,
        sourceSampleScore: baseCase.sourceSampleScore,
        registryMetadata: enrichedCase.poolMetadata,
        pricingProvenance: sizedCase.historicalUsdSizing,
      };
      return {
        caseId: baseCase.caseId,
        ammVersion: baseCase.ammVersion,
        blockNumber: baseCase.causalFeatures.cutoffBlock,
        poolAddress: baseCase.poolAddress,
        tokenAddress: baseCase.tokenAddress,
        quoteAddress: baseCase.quoteAddress,
        amountInRaw: sizedCase.amountInRaw,
        ...(baseCase.ammVersion === "v3" ? { feeTier: enrichedCase.feeTier! } : {}),
        selection: {
          entryAt: sizedCase.historicalUsdSizing.conservativeEntryTimestampMs,
          notionalUsdE8: sizedCase.historicalUsdSizing.notionalUsdE8,
          chainlinkFeedAddress: sizedCase.historicalUsdSizing.chainlinkFeedAddress,
          chainlinkRoundId: sizedCase.historicalUsdSizing.chainlinkRoundId,
          chainlinkAnswerE8: sizedCase.historicalUsdSizing.chainlinkAnswerE8,
          chainlinkBlockNumber: sizedCase.historicalUsdSizing.chainlinkBlockNumber,
          chainlinkUpdatedAt: sizedCase.historicalUsdSizing.chainlinkUpdatedAt,
          chainlinkAgeSeconds: sizedCase.historicalUsdSizing.chainlinkAgeSeconds,
        },
      };
    }),
  };
  const oracleManifest = parseOracleManifest(oracleCandidate);
  const attributionSidecar: SearcherOracleAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: base.generatedAt,
    source: {
      baseManifestPath,
      baseManifestSha256: baseSource.sha256,
      baseManifestSchemaVersion: 1,
      enrichedManifestPath,
      enrichedManifestSha256: enrichedSource.sha256,
      sizedManifestPath,
      sizedManifestSha256: sizedSource.sha256,
      poolRegistryPath: enriched.source.poolRegistryPath,
      poolRegistrySha256: enriched.source.poolRegistrySha256,
      poolRegistrySchema: enriched.source.poolRegistrySchema,
      blockTimesDatabasePath: sized.source.blockTimesDatabasePath,
      blockTimesDatabaseSha256: sized.source.blockTimesDatabaseSha256,
      pricingDatabasePath: sized.source.pricingDatabasePath,
      pricingDatabaseSha256: sized.source.pricingDatabaseSha256,
    },
    cases: attribution,
  };

  for (const path of sourcePaths) {
    if (statIdentity(path) !== identitiesBefore.get(path)) {
      throw new Error(`Source artifact changed while building searcher oracle cases: ${path}`);
    }
  }
  if (input.oracleManifestOutputPath !== undefined) {
    writeJsonAtomic(resolve(input.oracleManifestOutputPath), oracleManifest);
  }
  if (input.attributionSidecarOutputPath !== undefined) {
    writeJsonAtomic(resolve(input.attributionSidecarOutputPath), attributionSidecar);
  }
  return { oracleManifest, attributionSidecar };
}

function validateManifestProvenance(input: {
  readonly base: MatchedEntryReplayManifest;
  readonly enriched: PoolMetadataEnrichedMatchedEntryReplayManifest;
  readonly sized: HistoricalUsdSizedMatchedEntryReplayManifest;
  readonly baseManifestPath: string;
  readonly baseManifestSha256: string;
}): void {
  const { base, enriched, sized } = input;
  if (enriched.generatedAt !== base.generatedAt || sized.generatedAt !== base.generatedAt
    || enriched.chainId !== base.chainId || sized.chainId !== base.chainId
    || enriched.fixedQuoteAmountRaw !== base.fixedQuoteAmountRaw
    || sized.source.templateFixedQuoteAmountRaw !== base.fixedQuoteAmountRaw
    || !sameAddress(enriched.quoteAddress, base.quoteAddress)
    || !sameAddress(sized.quoteAddress, base.quoteAddress)) {
    throw new Error("Manifest identity mismatch between base, enriched, and sized evidence");
  }
  for (const [label, source] of [
    ["pool-enriched", enriched.source],
    ["historical-USD-sized", sized.source],
  ] as const) {
    if (resolve(source.entryManifestPath) !== input.baseManifestPath
      || source.entryManifestSha256 !== input.baseManifestSha256
      || source.entryManifestSchemaVersion !== 1) {
      throw new Error(`${label} manifest base provenance mismatch`);
    }
  }
  if (!sameAddress(sized.source.chainlinkFeedAddress, sized.cases[0]!.historicalUsdSizing.chainlinkFeedAddress)) {
    throw new Error("Historical-USD-sized manifest feed provenance mismatch");
  }
}

function validateJoinedCase(
  base: MatchedEntryReplayCase,
  enriched: PoolMetadataEnrichedMatchedEntryReplayCase,
  sized: HistoricalUsdSizedMatchedEntryReplayCase,
  sizedManifest: HistoricalUsdSizedMatchedEntryReplayManifest,
): void {
  const fields: readonly (keyof MatchedEntryReplayCase)[] = [
    "caseId", "pairId", "role", "controlOrdinal", "chronologySplit", "actorAddress",
    "choiceEventId", "actorTransactionHash", "actorTransactionIndex", "ammVersion",
    "blockNumber", "poolAddress", "tokenAddress", "quoteAddress", "sourceSampleScore",
    "liquidityStatus", "executabilityStatus",
  ];
  for (const field of fields) {
    assertIdentityValue(base.caseId, field, base[field], enriched[field], "pool-enriched");
    assertIdentityValue(base.caseId, field, base[field], sized[field], "historical-USD-sized");
  }
  assertIdentityValue(base.caseId, "causalFeatures", base.causalFeatures, enriched.causalFeatures, "pool-enriched");
  assertIdentityValue(base.caseId, "causalFeatures", base.causalFeatures, sized.causalFeatures, "historical-USD-sized");
  if (enriched.amountInRaw !== base.amountInRaw
    || sized.feeTier !== base.feeTier
    || sized.feeTierStatus !== base.feeTierStatus
    || sized.oracleInputStatus !== base.oracleInputStatus) {
    throw new Error(`Transformed-field boundary mismatch for case ${base.caseId}`);
  }

  const metadata = enriched.poolMetadata;
  const expectedCreatedBlock = base.blockNumber - base.causalFeatures.poolAgeBlocks;
  if (metadata.createdBlock !== expectedCreatedBlock
    || metadata.validationStatus !== "validated_against_frozen_pool_registry") {
    throw new Error(`Registry metadata mismatch for case ${base.caseId}`);
  }
  if (base.ammVersion === "v3") {
    if (enriched.feeTierStatus !== "resolved_from_frozen_pool_registry"
      || enriched.oracleInputStatus !== "ready_for_v3_exact_probe"
      || enriched.feeTier !== metadata.feeBps * 100
      || !Number.isSafeInteger(enriched.feeTier) || enriched.feeTier <= 0 || enriched.feeTier > 1_000_000) {
      throw new Error(`Invalid enriched V3 fee tier for case ${base.caseId}`);
    }
  } else if (enriched.feeTier !== null || enriched.feeTierStatus !== "not_applicable_v2"
    || enriched.oracleInputStatus !== "ready_for_v2_exact_probe") {
    throw new Error(`Invalid enriched V2 fee metadata for case ${base.caseId}`);
  }

  const pricing = sized.historicalUsdSizing;
  if (pricing.notionalUsdE8 !== sizedManifest.fixedNotionalUsdE8
    || !sameAddress(pricing.chainlinkFeedAddress, sizedManifest.source.chainlinkFeedAddress)
    || pricing.causalSizingBlockNumber !== base.causalFeatures.cutoffBlock
    || pricing.chainlinkBlockNumber > base.causalFeatures.cutoffBlock
    || pricing.chainlinkUpdatedAt > pricing.conservativeEntryTimestampSeconds
    || pricing.chainlinkAgeSeconds !== pricing.conservativeEntryTimestampSeconds - pricing.chainlinkUpdatedAt
    || pricing.chainlinkAgeSeconds > sizedManifest.configuration.maximumPriceAgeSeconds
    || pricing.conservativeEntryTimestampSeconds !== Math.floor(pricing.conservativeEntryTimestampMs / 1_000)
    || pricing.blockTimeSampleBlockNumber - base.causalFeatures.cutoffBlock !== pricing.blockTimeSampleLagBlocks
    || pricing.blockTimeSampleLagBlocks > sizedManifest.configuration.maximumTimestampSampleLagBlocks) {
    throw new Error(`Historical pricing provenance mismatch for case ${base.caseId}`);
  }
  const expectedAmount = BigInt(pricing.notionalUsdE8) * 1_000_000_000_000_000_000n
    / BigInt(pricing.chainlinkAnswerE8);
  if (expectedAmount <= 0n || sized.amountInRaw !== expectedAmount.toString()) {
    throw new Error(`Historical amountInRaw conversion mismatch for case ${base.caseId}`);
  }
}

function assertIdentityValue(
  caseId: string,
  field: string,
  expected: unknown,
  actual: unknown,
  source: string,
): void {
  const addressField = field.endsWith("Address");
  const equal = addressField && typeof expected === "string" && typeof actual === "string"
    ? expected.toLowerCase() === actual.toLowerCase()
    : canonicalJson(expected) === canonicalJson(actual);
  if (!equal) throw new Error(`${source} immutable field mismatch for ${caseId}.${field}`);
}

function assertIdenticalCaseSets(
  baseCases: readonly MatchedEntryReplayCase[],
  enriched: ReadonlyMap<string, PoolMetadataEnrichedMatchedEntryReplayCase>,
  sized: ReadonlyMap<string, HistoricalUsdSizedMatchedEntryReplayCase>,
): void {
  const ids = new Set(baseCases.map((candidate) => candidate.caseId));
  if (ids.size !== baseCases.length || enriched.size !== ids.size || sized.size !== ids.size
    || [...ids].some((caseId) => !enriched.has(caseId) || !sized.has(caseId))) {
    throw new Error("Base, pool-enriched, and historical-USD-sized manifests must have identical case sets");
  }
}

function indexCases<T extends { readonly caseId: string }>(
  cases: readonly T[],
  label: string,
): ReadonlyMap<string, T> {
  const indexed = new Map<string, T>();
  for (const candidate of cases) {
    if (indexed.has(candidate.caseId)) throw new Error(`Duplicate caseId ${candidate.caseId} in ${label}`);
    indexed.set(candidate.caseId, candidate);
  }
  return indexed;
}

function parseBaseManifest(value: unknown): MatchedEntryReplayManifest {
  const root = record(value, "base matched replay manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error(`Base matched replay manifest must use schema version 1 and chain ${CHAIN_ID}`);
  }
  const generatedAt = safeInteger(root.generatedAt, "base.generatedAt", 1);
  const fixedQuoteAmountRaw = positiveDecimal(root.fixedQuoteAmountRaw, "base.fixedQuoteAmountRaw");
  const quoteAddress = address(root.quoteAddress, "base.quoteAddress");
  if (!sameAddress(quoteAddress, QUOTE_TOKENS.weth)) throw new Error("Base manifest quote must be canonical WETH");
  const rawCases = nonEmptyArray(root.cases, "base.cases");
  const seen = new Set<string>();
  const pairs = new Map<string, { selected: number; controls: number; ordinals: Set<number> }>();
  const cases = rawCases.map((raw, index): MatchedEntryReplayCase => {
    const candidate = record(raw, `base.cases[${index}]`);
    const parsed = parseCommonCase(candidate, `base.cases[${index}]`, fixedQuoteAmountRaw, "base");
    if (seen.has(parsed.caseId)) throw new Error(`Duplicate matched replay caseId ${parsed.caseId}`);
    if (!sameAddress(parsed.quoteAddress, quoteAddress)) throw new Error(`Quote mismatch for ${parsed.caseId}`);
    if (sameAddress(parsed.tokenAddress, parsed.quoteAddress)) throw new Error(`Token and quote are identical for ${parsed.caseId}`);
    seen.add(parsed.caseId);
    const pair = pairs.get(parsed.pairId) ?? { selected: 0, controls: 0, ordinals: new Set<number>() };
    if (parsed.role === "selected") pair.selected += 1;
    else {
      if (pair.ordinals.has(parsed.controlOrdinal!)) throw new Error(`Duplicate control ordinal in ${parsed.pairId}`);
      pair.ordinals.add(parsed.controlOrdinal!);
      pair.controls += 1;
    }
    pairs.set(parsed.pairId, pair);
    return parsed as MatchedEntryReplayCase;
  });
  for (const [pairId, pair] of pairs) {
    if (pair.selected !== 1 || pair.controls < 1) {
      throw new Error(`Matched replay pair ${pairId} must contain one selected case and at least one control`);
    }
  }
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, fixedQuoteAmountRaw, quoteAddress, cases };
}

function parseEnrichedManifest(value: unknown): PoolMetadataEnrichedMatchedEntryReplayManifest {
  const root = record(value, "pool-enriched manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) throw new Error("Pool-enriched manifest schema mismatch");
  const generatedAt = safeInteger(root.generatedAt, "enriched.generatedAt", 1);
  const fixedQuoteAmountRaw = positiveDecimal(root.fixedQuoteAmountRaw, "enriched.fixedQuoteAmountRaw");
  const quoteAddress = address(root.quoteAddress, "enriched.quoteAddress");
  const source = record(root.source, "enriched.source");
  const enrichment = record(root.enrichment, "enriched.enrichment");
  if (source.entryManifestSchemaVersion !== 1 || source.poolRegistrySchema !== "pool_record_array_v1"
    || enrichment.feeTierConversion !== "fee_bps_times_100"
    || enrichment.v2FeeRepresentation !== "fee_bps_with_null_fee_tier"
    || enrichment.poolIdentityValidation !== "address_version_token_pair_and_creation_block") {
    throw new Error("Pool-enriched manifest provenance schema mismatch");
  }
  const parsedSource = {
    entryManifestPath: absolutePath(source.entryManifestPath, "enriched.source.entryManifestPath"),
    entryManifestSha256: sha256(source.entryManifestSha256, "enriched.source.entryManifestSha256"),
    entryManifestSchemaVersion: 1 as const,
    poolRegistryPath: absolutePath(source.poolRegistryPath, "enriched.source.poolRegistryPath"),
    poolRegistrySha256: sha256(source.poolRegistrySha256, "enriched.source.poolRegistrySha256"),
    poolRegistrySchema: "pool_record_array_v1" as const,
  };
  const cases = nonEmptyArray(root.cases, "enriched.cases").map((raw, index) => {
    const row = record(raw, `enriched.cases[${index}]`);
    const common = parseCommonCase(row, `enriched.cases[${index}]`, fixedQuoteAmountRaw, "enriched");
    const metadata = record(row.poolMetadata, `${common.caseId}.poolMetadata`);
    const poolMetadata: EnrichedSearcherPoolMetadata = {
      feeBps: finiteFeeBps(metadata.feeBps, `${common.caseId}.poolMetadata.feeBps`),
      createdBlock: safeInteger(metadata.createdBlock, `${common.caseId}.poolMetadata.createdBlock`, 0),
      createdTxHash: transactionHash(metadata.createdTxHash, `${common.caseId}.poolMetadata.createdTxHash`),
      registrySource: enumValue(metadata.registrySource, ["factory_log", "research_seed"] as const, `${common.caseId}.poolMetadata.registrySource`),
      validationStatus: enumValue(metadata.validationStatus, ["validated_against_frozen_pool_registry"] as const, `${common.caseId}.poolMetadata.validationStatus`),
    };
    const feeTier = row.feeTier === null ? null : safeInteger(row.feeTier, `${common.caseId}.feeTier`, 1);
    return {
      ...common,
      feeTier,
      feeTierStatus: enumValue(row.feeTierStatus, ["resolved_from_frozen_pool_registry", "not_applicable_v2"] as const, `${common.caseId}.feeTierStatus`),
      oracleInputStatus: enumValue(row.oracleInputStatus, ["ready_for_v2_exact_probe", "ready_for_v3_exact_probe"] as const, `${common.caseId}.oracleInputStatus`),
      poolMetadata,
    } as PoolMetadataEnrichedMatchedEntryReplayCase;
  });
  indexCases(cases, "pool-enriched manifest");
  return {
    schemaVersion: 1, chainId: CHAIN_ID, generatedAt, fixedQuoteAmountRaw, quoteAddress,
    source: parsedSource,
    enrichment: {
      feeTierConversion: "fee_bps_times_100",
      v2FeeRepresentation: "fee_bps_with_null_fee_tier",
      poolIdentityValidation: "address_version_token_pair_and_creation_block",
    },
    cases,
  };
}

function parseSizedManifest(value: unknown): HistoricalUsdSizedMatchedEntryReplayManifest {
  const root = record(value, "historical-USD-sized manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.amountInRawUnit !== "weth_wei") {
    throw new Error("Historical-USD-sized manifest schema mismatch");
  }
  const generatedAt = safeInteger(root.generatedAt, "sized.generatedAt", 1);
  const quoteAddress = address(root.quoteAddress, "sized.quoteAddress");
  const fixedNotionalUsdE8 = positiveDecimal(root.fixedNotionalUsdE8, "sized.fixedNotionalUsdE8");
  const source = record(root.source, "sized.source");
  const configuration = record(root.configuration, "sized.configuration");
  if (source.entryManifestSchemaVersion !== 1
    || configuration.timestampLookup !== "first_indexed_block_at_or_after_causal_cutoff"
    || configuration.priceLookup !== "latest_round_by_block_and_log_not_after_causal_cutoff_or_timestamp"
    || configuration.conversion !== "floor_usd_e8_times_1e18_div_chainlink_answer_e8") {
    throw new Error("Historical-USD-sized manifest provenance schema mismatch");
  }
  const parsedSource = {
    entryManifestPath: absolutePath(source.entryManifestPath, "sized.source.entryManifestPath"),
    entryManifestSha256: sha256(source.entryManifestSha256, "sized.source.entryManifestSha256"),
    entryManifestSchemaVersion: 1 as const,
    templateFixedQuoteAmountRaw: positiveDecimal(source.templateFixedQuoteAmountRaw, "sized.source.templateFixedQuoteAmountRaw"),
    blockTimesDatabasePath: absolutePath(source.blockTimesDatabasePath, "sized.source.blockTimesDatabasePath"),
    blockTimesDatabaseSha256: sha256(source.blockTimesDatabaseSha256, "sized.source.blockTimesDatabaseSha256"),
    pricingDatabasePath: absolutePath(source.pricingDatabasePath, "sized.source.pricingDatabasePath"),
    pricingDatabaseSha256: sha256(source.pricingDatabaseSha256, "sized.source.pricingDatabaseSha256"),
    chainlinkFeedAddress: address(source.chainlinkFeedAddress, "sized.source.chainlinkFeedAddress"),
  };
  const parsedConfiguration = {
    maximumPriceAgeSeconds: safeInteger(configuration.maximumPriceAgeSeconds, "sized.configuration.maximumPriceAgeSeconds", 0),
    maximumTimestampSampleLagBlocks: safeInteger(configuration.maximumTimestampSampleLagBlocks, "sized.configuration.maximumTimestampSampleLagBlocks", 0),
    timestampLookup: "first_indexed_block_at_or_after_causal_cutoff" as const,
    priceLookup: "latest_round_by_block_and_log_not_after_causal_cutoff_or_timestamp" as const,
    conversion: "floor_usd_e8_times_1e18_div_chainlink_answer_e8" as const,
  };
  const cases = nonEmptyArray(root.cases, "sized.cases").map((raw, index) => {
    const row = record(raw, `sized.cases[${index}]`);
    const common = parseCommonCase(row, `sized.cases[${index}]`, null, "sized");
    const sizing = record(row.historicalUsdSizing, `${common.caseId}.historicalUsdSizing`);
    const historicalUsdSizing: SearcherReplayHistoricalUsdSizing = {
      notionalUsdE8: positiveDecimal(sizing.notionalUsdE8, `${common.caseId}.historicalUsdSizing.notionalUsdE8`),
      causalSizingBlockNumber: safeInteger(sizing.causalSizingBlockNumber, `${common.caseId}.historicalUsdSizing.causalSizingBlockNumber`, 0),
      chainlinkFeedAddress: address(sizing.chainlinkFeedAddress, `${common.caseId}.historicalUsdSizing.chainlinkFeedAddress`),
      chainlinkRoundId: positiveDecimal(sizing.chainlinkRoundId, `${common.caseId}.historicalUsdSizing.chainlinkRoundId`),
      chainlinkAnswerE8: positiveDecimal(sizing.chainlinkAnswerE8, `${common.caseId}.historicalUsdSizing.chainlinkAnswerE8`),
      chainlinkBlockNumber: safeInteger(sizing.chainlinkBlockNumber, `${common.caseId}.historicalUsdSizing.chainlinkBlockNumber`, 0),
      chainlinkUpdatedAt: safeInteger(sizing.chainlinkUpdatedAt, `${common.caseId}.historicalUsdSizing.chainlinkUpdatedAt`, 1),
      chainlinkAgeSeconds: safeInteger(sizing.chainlinkAgeSeconds, `${common.caseId}.historicalUsdSizing.chainlinkAgeSeconds`, 0),
      conservativeEntryTimestampMs: safeInteger(sizing.conservativeEntryTimestampMs, `${common.caseId}.historicalUsdSizing.conservativeEntryTimestampMs`, 1),
      conservativeEntryTimestampSeconds: safeInteger(sizing.conservativeEntryTimestampSeconds, `${common.caseId}.historicalUsdSizing.conservativeEntryTimestampSeconds`, 1),
      blockTimeSampleBlockNumber: safeInteger(sizing.blockTimeSampleBlockNumber, `${common.caseId}.historicalUsdSizing.blockTimeSampleBlockNumber`, 0),
      blockTimeSampleLagBlocks: safeInteger(sizing.blockTimeSampleLagBlocks, `${common.caseId}.historicalUsdSizing.blockTimeSampleLagBlocks`, 0),
    };
    return { ...common, historicalUsdSizing } as HistoricalUsdSizedMatchedEntryReplayCase;
  });
  indexCases(cases, "historical-USD-sized manifest");
  return {
    schemaVersion: 1, chainId: CHAIN_ID, generatedAt, quoteAddress, fixedNotionalUsdE8,
    amountInRawUnit: "weth_wei", source: parsedSource, configuration: parsedConfiguration, cases,
  };
}

function parseCommonCase(
  row: Readonly<Record<string, unknown>>,
  field: string,
  expectedAmount: string | null,
  stage: "base" | "enriched" | "sized",
): ParsedCommonCase {
  const caseId = nonEmptyString(row.caseId, `${field}.caseId`);
  const role = enumValue(row.role, ["selected", "skipped_control"] as const, `${caseId}.role`);
  const controlOrdinal = row.controlOrdinal;
  if ((role === "selected" && controlOrdinal !== null)
    || (role === "skipped_control" && (!Number.isSafeInteger(controlOrdinal) || (controlOrdinal as number) <= 0))) {
    throw new Error(`Invalid control ordinal for ${caseId}`);
  }
  const blockNumber = safeInteger(row.blockNumber, `${caseId}.blockNumber`, 1);
  const ammVersion = enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`);
  const amountInRaw = positiveDecimal(row.amountInRaw, `${caseId}.amountInRaw`);
  if (expectedAmount !== null && amountInRaw !== expectedAmount) throw new Error(`amountInRaw mismatch for ${caseId}`);
  const feeTier = row.feeTier === null ? null : safeInteger(row.feeTier, `${caseId}.feeTier`, 1);
  if (stage !== "enriched" && feeTier !== null) throw new Error(`Expected unresolved feeTier for ${caseId}`);
  const causalFeatures = parseCausalFeatures(row.causalFeatures, blockNumber, caseId);
  const sourceSampleScore = row.sourceSampleScore === null
    ? null
    : sha256(row.sourceSampleScore, `${caseId}.sourceSampleScore`, SAMPLE_SCORE);
  const feeTierStatus = enumValue(row.feeTierStatus, [
    "not_applicable_v2", "unresolved_activity_source_has_no_v3_fee_tier",
    "resolved_from_frozen_pool_registry",
  ] as const, `${caseId}.feeTierStatus`);
  const oracleInputStatus = enumValue(row.oracleInputStatus, [
    "ready_for_v2_exact_probe", "blocked_pending_v3_fee_tier_enrichment",
    "ready_for_v3_exact_probe",
  ] as const, `${caseId}.oracleInputStatus`);
  const expectedFeeStatus = stage === "enriched" && ammVersion === "v3"
    ? "resolved_from_frozen_pool_registry"
    : ammVersion === "v2" ? "not_applicable_v2" : "unresolved_activity_source_has_no_v3_fee_tier";
  const expectedOracleStatus = stage === "enriched" && ammVersion === "v3"
    ? "ready_for_v3_exact_probe"
    : ammVersion === "v2" ? "ready_for_v2_exact_probe" : "blocked_pending_v3_fee_tier_enrichment";
  if (feeTierStatus !== expectedFeeStatus || oracleInputStatus !== expectedOracleStatus) {
    throw new Error(`Fee state mismatch for ${caseId} in ${stage} manifest`);
  }
  return {
    caseId,
    pairId: nonEmptyString(row.pairId, `${caseId}.pairId`),
    role,
    controlOrdinal: controlOrdinal as number | null,
    chronologySplit: enumValue(row.chronologySplit, ["development", "evaluation"] as const, `${caseId}.chronologySplit`),
    actorAddress: address(row.actorAddress, `${caseId}.actorAddress`),
    choiceEventId: nonEmptyString(row.choiceEventId, `${caseId}.choiceEventId`),
    actorTransactionHash: transactionHash(row.actorTransactionHash, `${caseId}.actorTransactionHash`),
    actorTransactionIndex: safeInteger(row.actorTransactionIndex, `${caseId}.actorTransactionIndex`, 0),
    ammVersion,
    blockNumber,
    poolAddress: address(row.poolAddress, `${caseId}.poolAddress`),
    tokenAddress: address(row.tokenAddress, `${caseId}.tokenAddress`),
    quoteAddress: address(row.quoteAddress, `${caseId}.quoteAddress`),
    amountInRaw,
    feeTier,
    causalFeatures,
    sourceSampleScore,
    liquidityStatus: enumValue(row.liquidityStatus, ["unresolved_activity_source_has_no_as_of_depth"] as const, `${caseId}.liquidityStatus`),
    executabilityStatus: enumValue(row.executabilityStatus, ["unresolved_requires_exact_fixed_notional_replay"] as const, `${caseId}.executabilityStatus`),
    feeTierStatus,
    oracleInputStatus,
  };
}

function parseCausalFeatures(value: unknown, blockNumber: number, caseId: string): CausalActivityFeatures {
  const row = record(value, `${caseId}.causalFeatures`);
  const result: CausalActivityFeatures = {
    cutoffBlock: safeInteger(row.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`, 0),
    poolAgeBlocks: safeInteger(row.poolAgeBlocks, `${caseId}.causalFeatures.poolAgeBlocks`, 0),
    priorSwapsWindow: safeInteger(row.priorSwapsWindow, `${caseId}.causalFeatures.priorSwapsWindow`, 1),
    priorBuysWindow: safeInteger(row.priorBuysWindow, `${caseId}.causalFeatures.priorBuysWindow`, 0),
    priorSellsWindow: safeInteger(row.priorSellsWindow, `${caseId}.causalFeatures.priorSellsWindow`, 0),
    priorRoutingRecipientsWindow: safeInteger(row.priorRoutingRecipientsWindow, `${caseId}.causalFeatures.priorRoutingRecipientsWindow`, 1),
    buyShareBps: safeInteger(row.buyShareBps, `${caseId}.causalFeatures.buyShareBps`, 0),
    lastSwapBlock: safeInteger(row.lastSwapBlock, `${caseId}.causalFeatures.lastSwapBlock`, 0),
    lastSwapRecencyBlocks: safeInteger(row.lastSwapRecencyBlocks, `${caseId}.causalFeatures.lastSwapRecencyBlocks`, 1),
  };
  if (result.cutoffBlock !== blockNumber - 1 || result.priorBuysWindow + result.priorSellsWindow > result.priorSwapsWindow
    || result.buyShareBps !== Math.floor(result.priorBuysWindow * 10_000 / result.priorSwapsWindow)
    || result.lastSwapBlock >= blockNumber || result.lastSwapRecencyBlocks !== blockNumber - result.lastSwapBlock
    || result.poolAgeBlocks > blockNumber) {
    throw new Error(`Non-causal or inconsistent features for ${caseId}`);
  }
  return result;
}

function assertDistinctPaths(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) {
    if (sources.some((source) => pathsReferToSameFile(output, source))) {
      throw new Error("Searcher oracle output may not overwrite a source artifact");
    }
  }
  if (outputs.length === 2 && pathsReferToSameFile(outputs[0]!, outputs[1]!)) {
    throw new Error("Oracle manifest and attribution sidecar outputs must be distinct");
  }
}

function readFrozenJson(path: string, label: string): { readonly value: unknown; readonly sha256: string } {
  const bytes = readFileSync(path);
  try {
    return {
      value: JSON.parse(bytes.toString("utf8")) as unknown,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`);
  }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function nonEmptyArray(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${field} must be a non-empty array`);
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function positiveDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new TypeError(`${field} must be a positive decimal integer`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new TypeError(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}

function finiteFeeBps(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 10_000) {
    throw new TypeError(`${field} must be a finite fee strictly between 0 and 10000 bps`);
  }
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new TypeError(`${field} must be an address`); }
}

function transactionHash(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !TRANSACTION_HASH.test(value)) throw new TypeError(`${field} must be a transaction hash`);
  return value.toLowerCase() as Hex;
}

function sha256(value: unknown, field: string, pattern: RegExp = SHA256): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new TypeError(`${field} must be a lowercase SHA-256 digest`);
  return value;
}

function absolutePath(value: unknown, field: string): string {
  const path = nonEmptyString(value, field);
  if (!isAbsolute(path)) throw new TypeError(`${field} must be an absolute path`);
  return resolve(path);
}

function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) throw new TypeError(`${field} has an unsupported value`);
  return value as T[number];
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const row = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino)
    || realpathSync(left) === realpathSync(right);
}

export function main(): void {
  const baseManifestPath = process.argv[2] ?? "data/research/searcher-matched-entry-replay.json";
  const enrichedManifestPath = process.argv[3] ?? "data/research/searcher-matched-entry-replay-pools.json";
  const sizedManifestPath = process.argv[4] ?? "data/research/searcher-matched-entry-replay-usd.json";
  const oracleManifestOutputPath = process.argv[5] ?? "data/research/searcher-matched-oracle-cases.json";
  const attributionSidecarOutputPath = process.argv[6] ?? "data/research/searcher-matched-oracle-attribution.json";
  const result = buildSearcherOracleCases({
    baseManifestPath,
    enrichedManifestPath,
    sizedManifestPath,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
  });
  console.log(JSON.stringify({
    oracleManifestOutputPath: resolve(oracleManifestOutputPath),
    attributionSidecarOutputPath: resolve(attributionSidecarOutputPath),
    cases: result.oracleManifest.cases.length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
