import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import type {
  MatchedEntryReplayCase,
  MatchedEntryReplayManifest,
} from "./select-searcher-matched-replay.js";

const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;
const SAMPLE_SCORE = /^[0-9a-f]{64}$/u;

interface FrozenPoolRecord {
  readonly address: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly createdTxHash: Hex;
  readonly source: "factory_log" | "research_seed";
}

export interface EnrichedSearcherPoolMetadata {
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly createdTxHash: Hex;
  readonly registrySource: "factory_log" | "research_seed";
  readonly validationStatus: "validated_against_frozen_pool_registry";
}

export interface PoolMetadataEnrichedMatchedEntryReplayCase
  extends Omit<MatchedEntryReplayCase, "feeTier" | "feeTierStatus" | "oracleInputStatus"> {
  readonly feeTier: number | null;
  readonly feeTierStatus: "resolved_from_frozen_pool_registry" | "not_applicable_v2";
  readonly oracleInputStatus: "ready_for_v2_exact_probe" | "ready_for_v3_exact_probe";
  readonly poolMetadata: EnrichedSearcherPoolMetadata;
}

export interface PoolMetadataEnrichedMatchedEntryReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly fixedQuoteAmountRaw: string;
  readonly quoteAddress: Address;
  readonly source: {
    readonly entryManifestPath: string;
    readonly entryManifestSha256: string;
    readonly entryManifestSchemaVersion: 1;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly poolRegistrySchema: "pool_record_array_v1";
  };
  readonly enrichment: {
    readonly feeTierConversion: "fee_bps_times_100";
    readonly v2FeeRepresentation: "fee_bps_with_null_fee_tier";
    readonly poolIdentityValidation: "address_version_token_pair_and_creation_block";
  };
  readonly cases: readonly PoolMetadataEnrichedMatchedEntryReplayCase[];
}

export interface EnrichSearcherMatchedReplayInput {
  readonly entryManifestPath: string;
  readonly poolRegistryPath?: string;
  readonly outputPath?: string;
}

/**
 * Adds frozen pool-registry metadata to matched replay cases. Both inputs are
 * read as immutable artifacts and the exact bytes consumed are hash-bound in
 * the output. This function performs no network or execution operations.
 */
export function enrichSearcherMatchedReplay(
  input: EnrichSearcherMatchedReplayInput,
): PoolMetadataEnrichedMatchedEntryReplayManifest {
  const entryManifestPath = resolve(input.entryManifestPath);
  const poolRegistryPath = resolve(input.poolRegistryPath ?? "data/history/full/pools.json");
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  const sourcePaths = [entryManifestPath, poolRegistryPath];
  if (outputPath !== undefined && sourcePaths.some((path) => pathsReferToSameFile(outputPath, path))) {
    throw new Error("Pool-metadata output may not overwrite a source artifact");
  }

  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const entrySource = readFrozenJson(entryManifestPath, "matched entry replay manifest");
  const registrySource = readFrozenJson(poolRegistryPath, "pool registry");
  const template = parseMatchedEntryReplayManifest(entrySource.value);
  const pools = parsePoolRegistry(registrySource.value);
  const cases = enrichCases(template, pools);

  for (const path of sourcePaths) {
    if (statIdentity(path) !== identitiesBefore.get(path)) {
      throw new Error(`Source artifact changed while pool-metadata enrichment was reading it: ${path}`);
    }
  }

  const manifest: PoolMetadataEnrichedMatchedEntryReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: template.generatedAt,
    fixedQuoteAmountRaw: template.fixedQuoteAmountRaw,
    quoteAddress: template.quoteAddress,
    source: {
      entryManifestPath,
      entryManifestSha256: entrySource.sha256,
      entryManifestSchemaVersion: 1,
      poolRegistryPath,
      poolRegistrySha256: registrySource.sha256,
      poolRegistrySchema: "pool_record_array_v1",
    },
    enrichment: {
      feeTierConversion: "fee_bps_times_100",
      v2FeeRepresentation: "fee_bps_with_null_fee_tier",
      poolIdentityValidation: "address_version_token_pair_and_creation_block",
    },
    cases,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, manifest);
  return manifest;
}

function enrichCases(
  template: MatchedEntryReplayManifest,
  pools: ReadonlyMap<string, FrozenPoolRecord>,
): PoolMetadataEnrichedMatchedEntryReplayCase[] {
  return template.cases.map((candidate) => {
    const pool = pools.get(candidate.poolAddress.toLowerCase());
    if (pool === undefined) {
      throw new Error(`Missing pool registry address ${candidate.poolAddress} for case ${candidate.caseId}`);
    }
    if (pool.ammVersion !== candidate.ammVersion) {
      throw new Error(
        `Pool version mismatch for ${candidate.caseId}: manifest=${candidate.ammVersion}, registry=${pool.ammVersion}`,
      );
    }
    const expectedTokens = new Set([
      candidate.tokenAddress.toLowerCase(),
      candidate.quoteAddress.toLowerCase(),
    ]);
    const registryTokens = new Set([pool.token0.toLowerCase(), pool.token1.toLowerCase()]);
    if (expectedTokens.size !== 2 || registryTokens.size !== 2
      || [...expectedTokens].some((token) => !registryTokens.has(token))) {
      throw new Error(`Pool token mismatch for ${candidate.caseId}`);
    }
    if (pool.createdBlock > candidate.blockNumber) {
      throw new Error(
        `Pool registry creation block ${pool.createdBlock} is after entry block ${candidate.blockNumber} for ${candidate.caseId}`,
      );
    }
    const causalCreatedBlock = candidate.blockNumber - candidate.causalFeatures.poolAgeBlocks;
    if (pool.createdBlock !== causalCreatedBlock) {
      throw new Error(
        `Pool creation mismatch for ${candidate.caseId}: causal=${causalCreatedBlock}, registry=${pool.createdBlock}`,
      );
    }

    const feeTier = pool.ammVersion === "v3" ? feeTierFromBps(pool.feeBps, candidate.caseId) : null;
    return {
      ...candidate,
      feeTier,
      feeTierStatus: pool.ammVersion === "v3"
        ? "resolved_from_frozen_pool_registry"
        : "not_applicable_v2",
      oracleInputStatus: pool.ammVersion === "v3"
        ? "ready_for_v3_exact_probe"
        : "ready_for_v2_exact_probe",
      poolMetadata: {
        feeBps: pool.feeBps,
        createdBlock: pool.createdBlock,
        createdTxHash: pool.createdTxHash,
        registrySource: pool.source,
        validationStatus: "validated_against_frozen_pool_registry",
      },
    };
  });
}

function parsePoolRegistry(value: unknown): ReadonlyMap<string, FrozenPoolRecord> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("Pool registry schema mismatch: expected a non-empty PoolRecord array");
  }
  const pools = new Map<string, FrozenPoolRecord>();
  value.forEach((raw, index) => {
    const row = record(raw, `poolRegistry[${index}]`);
    const addressValue = address(row.address, `poolRegistry[${index}].address`);
    const key = addressValue.toLowerCase();
    if (pools.has(key)) throw new Error(`Duplicate pool registry address ${addressValue}`);
    if (row.ammVersion !== "v2" && row.ammVersion !== "v3") {
      throw new TypeError(`poolRegistry[${index}].ammVersion must be v2 or v3`);
    }
    const token0 = address(row.token0, `poolRegistry[${index}].token0`);
    const token1 = address(row.token1, `poolRegistry[${index}].token1`);
    if (token0.toLowerCase() === token1.toLowerCase()) {
      throw new Error(`Pool registry token pair is degenerate for ${addressValue}`);
    }
    const feeBps = validFeeBps(row.feeBps, row.ammVersion, `poolRegistry[${index}].feeBps`);
    const createdBlock = safeInteger(row.createdBlock, `poolRegistry[${index}].createdBlock`, 0);
    const createdTxHash = transactionHash(row.createdTxHash, `poolRegistry[${index}].createdTxHash`);
    if (row.source !== "factory_log" && row.source !== "research_seed") {
      throw new TypeError(`poolRegistry[${index}].source has an unsupported value`);
    }
    pools.set(key, {
      address: addressValue,
      ammVersion: row.ammVersion,
      token0,
      token1,
      feeBps,
      createdBlock,
      createdTxHash,
      source: row.source,
    });
  });
  return pools;
}

function parseMatchedEntryReplayManifest(value: unknown): MatchedEntryReplayManifest {
  const root = record(value, "matched entry replay manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error(`Matched entry replay manifest schema mismatch: expected version 1 on chain ${CHAIN_ID}`);
  }
  const generatedAt = safeInteger(root.generatedAt, "manifest.generatedAt", 1);
  const fixedQuoteAmountRaw = positiveDecimal(root.fixedQuoteAmountRaw, "manifest.fixedQuoteAmountRaw");
  const quoteAddress = address(root.quoteAddress, "manifest.quoteAddress");
  if (quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) {
    throw new Error("Matched entry replay manifest must use canonical WETH as its quote token");
  }
  if (!Array.isArray(root.cases) || root.cases.length === 0) {
    throw new Error("Matched entry replay manifest must contain at least one case");
  }

  const caseIds = new Set<string>();
  const pairs = new Map<string, { selected: number; controls: number; ordinals: Set<number> }>();
  const cases = root.cases.map((raw, index): MatchedEntryReplayCase => {
    const candidate = record(raw, `manifest.cases[${index}]`);
    const caseId = nonEmptyString(candidate.caseId, `manifest.cases[${index}].caseId`);
    const pairId = nonEmptyString(candidate.pairId, `${caseId}.pairId`);
    if (caseIds.has(caseId)) throw new Error(`Duplicate matched replay caseId ${caseId}`);
    caseIds.add(caseId);
    if (candidate.role !== "selected" && candidate.role !== "skipped_control") {
      throw new TypeError(`Invalid matched replay role for ${caseId}`);
    }
    if (candidate.chronologySplit !== "development" && candidate.chronologySplit !== "evaluation") {
      throw new TypeError(`Invalid chronology split for ${caseId}`);
    }
    const ordinal = candidate.controlOrdinal;
    if ((candidate.role === "selected" && ordinal !== null)
      || (candidate.role === "skipped_control" && (!Number.isSafeInteger(ordinal) || (ordinal as number) <= 0))) {
      throw new Error(`Invalid control ordinal for ${caseId}`);
    }
    nonEmptyString(candidate.choiceEventId, `${caseId}.choiceEventId`);
    address(candidate.actorAddress, `${caseId}.actorAddress`);
    transactionHash(candidate.actorTransactionHash, `${caseId}.actorTransactionHash`);
    safeInteger(candidate.actorTransactionIndex, `${caseId}.actorTransactionIndex`, 0);
    if (candidate.ammVersion !== "v2" && candidate.ammVersion !== "v3") {
      throw new TypeError(`Invalid AMM version for ${caseId}`);
    }
    const blockNumber = safeInteger(candidate.blockNumber, `${caseId}.blockNumber`, 1);
    address(candidate.poolAddress, `${caseId}.poolAddress`);
    const tokenAddress = address(candidate.tokenAddress, `${caseId}.tokenAddress`);
    const caseQuote = address(candidate.quoteAddress, `${caseId}.quoteAddress`);
    if (caseQuote.toLowerCase() !== quoteAddress.toLowerCase()) throw new Error(`Quote mismatch for ${caseId}`);
    if (tokenAddress.toLowerCase() === caseQuote.toLowerCase()) throw new Error(`Token and quote are identical for ${caseId}`);
    if (positiveDecimal(candidate.amountInRaw, `${caseId}.amountInRaw`) !== fixedQuoteAmountRaw) {
      throw new Error(`Template amountInRaw mismatch for ${caseId}`);
    }
    if (candidate.feeTier !== null) throw new Error(`Expected unresolved null feeTier for ${caseId}`);
    validateCausalFeatures(candidate.causalFeatures, blockNumber, caseId);
    if (candidate.sourceSampleScore !== null
      && (typeof candidate.sourceSampleScore !== "string" || !SAMPLE_SCORE.test(candidate.sourceSampleScore))) {
      throw new TypeError(`Invalid source sample score for ${caseId}`);
    }
    if (candidate.liquidityStatus !== "unresolved_activity_source_has_no_as_of_depth"
      || candidate.executabilityStatus !== "unresolved_requires_exact_fixed_notional_replay") {
      throw new Error(`Matched replay status schema mismatch for ${caseId}`);
    }
    const expectedFeeStatus = candidate.ammVersion === "v2"
      ? "not_applicable_v2"
      : "unresolved_activity_source_has_no_v3_fee_tier";
    const expectedOracleStatus = candidate.ammVersion === "v2"
      ? "ready_for_v2_exact_probe"
      : "blocked_pending_v3_fee_tier_enrichment";
    if (candidate.feeTierStatus !== expectedFeeStatus || candidate.oracleInputStatus !== expectedOracleStatus) {
      throw new Error(`Matched replay fee status schema mismatch for ${caseId}`);
    }

    const pair = pairs.get(pairId) ?? { selected: 0, controls: 0, ordinals: new Set<number>() };
    if (candidate.role === "selected") pair.selected += 1;
    else {
      const controlOrdinal = ordinal as number;
      if (pair.ordinals.has(controlOrdinal)) throw new Error(`Duplicate control ordinal in pair ${pairId}`);
      pair.ordinals.add(controlOrdinal);
      pair.controls += 1;
    }
    pairs.set(pairId, pair);
    return candidate as unknown as MatchedEntryReplayCase;
  });
  for (const [pairId, pair] of pairs) {
    if (pair.selected !== 1 || pair.controls < 1) {
      throw new Error(`Matched replay pair ${pairId} must contain one selected case and at least one control`);
    }
  }
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, fixedQuoteAmountRaw, quoteAddress, cases };
}

function validateCausalFeatures(value: unknown, blockNumber: number, caseId: string): void {
  const features = record(value, `${caseId}.causalFeatures`);
  const cutoffBlock = safeInteger(features.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`, 0);
  const poolAgeBlocks = safeInteger(features.poolAgeBlocks, `${caseId}.causalFeatures.poolAgeBlocks`, 0);
  const swaps = safeInteger(features.priorSwapsWindow, `${caseId}.causalFeatures.priorSwapsWindow`, 1);
  const buys = safeInteger(features.priorBuysWindow, `${caseId}.causalFeatures.priorBuysWindow`, 0);
  const sells = safeInteger(features.priorSellsWindow, `${caseId}.causalFeatures.priorSellsWindow`, 0);
  safeInteger(features.priorRoutingRecipientsWindow, `${caseId}.causalFeatures.priorRoutingRecipientsWindow`, 1);
  const buyShareBps = safeInteger(features.buyShareBps, `${caseId}.causalFeatures.buyShareBps`, 0);
  const lastSwapBlock = safeInteger(features.lastSwapBlock, `${caseId}.causalFeatures.lastSwapBlock`, 0);
  const recency = safeInteger(features.lastSwapRecencyBlocks, `${caseId}.causalFeatures.lastSwapRecencyBlocks`, 1);
  if (cutoffBlock !== blockNumber - 1 || poolAgeBlocks > blockNumber || buys + sells > swaps
    || buyShareBps !== Math.floor(buys * 10_000 / swaps)
    || lastSwapBlock >= blockNumber || recency !== blockNumber - lastSwapBlock) {
    throw new Error(`Non-causal or internally inconsistent activity features for ${caseId}`);
  }
}

function validFeeBps(value: unknown, ammVersion: "v2" | "v3", field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 10_000) {
    throw new TypeError(`${field} must be a finite fee strictly between 0 and 10000 bps`);
  }
  if (ammVersion === "v3") feeTierFromBps(value, field);
  return value;
}

function feeTierFromBps(feeBps: number, field: string): number {
  const feeTier = feeBps * 100;
  if (!Number.isSafeInteger(feeTier) || feeTier <= 0 || feeTier >= 1_000_000) {
    throw new TypeError(`${field} does not convert to a valid integer V3 fee tier`);
  }
  return feeTier;
}

function readFrozenJson(path: string, label: string): { readonly value: unknown; readonly sha256: string } {
  const bytes = readFileSync(path);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`);
  }
  return { value, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try {
    return getAddress(value);
  } catch {
    throw new TypeError(`${field} must be an address`);
  }
}

function transactionHash(value: unknown, field: string): Hex {
  if (typeof value !== "string" || !TRANSACTION_HASH.test(value)) {
    throw new TypeError(`${field} must be a transaction hash`);
  }
  return value.toLowerCase() as Hex;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function positiveDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) {
    throw new TypeError(`${field} must be a positive decimal integer`);
  }
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new TypeError(`${field} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (left === right) return true;
  return existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right);
}

export function runEnrichSearcherMatchedReplayCli(args: readonly string[]): void {
  if (args.length > 3) {
    throw new Error("Usage: enrich-searcher-matched-replay [entry-manifest.json] [pools.json] [output.json]");
  }
  const manifest = enrichSearcherMatchedReplay({
    entryManifestPath: args[0] ?? "data/research/searcher-matched-entry-replay.json",
    poolRegistryPath: args[1] ?? "data/history/full/pools.json",
    outputPath: args[2] ?? "data/research/searcher-matched-entry-replay-pools.json",
  });
  process.stdout.write(`${JSON.stringify({ cases: manifest.cases.length, poolRegistrySha256: manifest.source.poolRegistrySha256 })}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runEnrichSearcherMatchedReplayCli(process.argv.slice(2));
}
