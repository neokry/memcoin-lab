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
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { parseOracleExitManifest, parseOracleManifest, type OracleManifest } from "../oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY, usdE8ToWethWei } from "../pricing/chainlink.js";

const FIXED_NOTIONAL_USD_E8 = "2500000000";
const MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS = 25;
const MAXIMUM_ROUND_TRIP_LOSS_BPS = 300;
const EXIT_DELAY_BLOCKS = 150;
const EXPECTED_DEVELOPMENT_PAIRS = 96;
const SHA256 = /^[0-9a-f]{64}$/u;

type Role = "signal" | "same_epoch_rank_two_control";

interface JsonSnapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface DatabaseSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly identity: string;
}

interface DirectionalMember {
  readonly caseId: string;
  readonly role: Role;
  readonly originalRank: 1 | 2;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly firstSwapBlock: number;
  readonly features: Readonly<Record<string, unknown>>;
}

interface DirectionalPair {
  readonly pairId: string;
  readonly decisionBlock: number;
  readonly featureCutoffBlock: number;
  readonly entryBlock: number;
  readonly marketFeatures: Readonly<Record<string, unknown>>;
  readonly members: readonly [DirectionalMember, DirectionalMember];
}

interface DirectionalSelection {
  readonly generatedAt: number;
  readonly pairIdentitySha256: string;
  readonly pairs: readonly DirectionalPair[];
}

interface FrozenPool {
  readonly address: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly source: string;
}

interface ExactPolicy {
  readonly generatedAt: number;
  readonly maximumPriceAgeSeconds: number;
  readonly sourceDigests: {
    readonly selection: string;
    readonly registry: string;
    readonly blockTimes: string;
    readonly pricing: string;
  };
}

interface ImplementationFreeze {
  readonly builderSourcePath: string;
  readonly builderSourceSha256: string;
  readonly policyPath: string;
  readonly policySha256: string;
  readonly expectedPairIdentitySha256: string;
  readonly expectedPairs: number;
  readonly expectedCases: number;
}

export interface DirectionalPricingProvenance {
  readonly notionalUsdE8: typeof FIXED_NOTIONAL_USD_E8;
  readonly causalSizingBlockNumber: number;
  readonly chainlinkFeedAddress: Address;
  readonly chainlinkRoundId: string;
  readonly chainlinkAnswerE8: string;
  readonly chainlinkBlockNumber: number;
  readonly chainlinkUpdatedAt: number;
  readonly chainlinkAgeSeconds: number;
  readonly conservativeEntryTimestampMs: number;
  readonly blockTimeSampleBlockNumber: number;
  readonly blockTimeSampleLagBlocks: number;
}

export interface DirectionalOracleAttribution {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly originalRank: 1 | 2;
  readonly decisionBlock: number;
  readonly featureCutoffBlock: number;
  readonly entryBlock: number;
  readonly exitBlock: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly registrySource: string;
  readonly marketFeatures: Readonly<Record<string, unknown>>;
  readonly memberFeatures: Readonly<Record<string, unknown>>;
  readonly pricing: DirectionalPricingProvenance;
}

export interface DirectionalOracleAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly actorIndependent: true;
  readonly containsOutcomeData: false;
  readonly sources: {
    readonly selectionPath: string;
    readonly selectionSha256: string;
    readonly exactPolicyPath: string;
    readonly exactPolicySha256: string;
    readonly implementationFreezePath: string;
    readonly implementationFreezeSha256: string;
    readonly builderSourcePath: string;
    readonly builderSourceSha256: string;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly blockTimesDatabasePath: string;
    readonly blockTimesDatabaseSha256: string;
    readonly pricingDatabasePath: string;
    readonly pricingDatabaseSha256: string;
    readonly stabilityCheck: "digest_identity_and_sqlite_data_version_before_after";
  };
  readonly executionPolicy: {
    readonly fixedNotionalUsdE8: typeof FIXED_NOTIONAL_USD_E8;
    readonly featureCutoff: "decision_block_minus_1";
    readonly entryForkBlock: "decision_block";
    readonly exitForkBlock: "decision_block_plus_150";
    readonly maximumImmediateRoundTripLossBps: typeof MAXIMUM_ROUND_TRIP_LOSS_BPS;
    readonly maximumPriceAgeSeconds: number;
    readonly maximumTimestampSampleLagBlocks: typeof MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS;
    readonly resultArtifactsRead: false;
  };
  readonly pairCount: number;
  readonly caseCount: number;
  readonly pairIdentitySha256: string;
  readonly cases: Readonly<Record<string, DirectionalOracleAttribution>>;
}

export interface DirectionalExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: number | null;
  readonly horizonKey: "b150";
  readonly tokenAmountRawSource: "eligible_entry_replay_result.tokenReceivedRaw";
  readonly eligibilitySource: "complete_roundtrip_loss_lte_300_bps";
}

export interface DirectionalExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly cases: readonly DirectionalExitPlanCase[];
}

export interface BuildDirectionalRegimeOracleCasesInput {
  readonly selectionPath: string;
  readonly exactPolicyPath: string;
  readonly implementationFreezePath: string;
  readonly poolRegistryPath: string;
  readonly blockTimesDatabasePath: string;
  readonly pricingDatabasePath: string;
  readonly oracleManifestOutputPath: string;
  readonly attributionOutputPath: string;
  readonly exitPlanOutputPath: string;
}

export interface BuiltDirectionalRegimeOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attribution: DirectionalOracleAttributionSidecar;
  readonly exitPlan: DirectionalExitPlan;
}

export function buildDirectionalRegimeOracleCases(
  input: BuildDirectionalRegimeOracleCasesInput,
): BuiltDirectionalRegimeOracleCases {
  const paths = resolvePaths(input);
  const selectionSnapshot = snapshotJson(paths.selectionPath, "directional selection");
  const policySnapshot = snapshotJson(paths.exactPolicyPath, "exact policy");
  const freezeSnapshot = snapshotJson(paths.implementationFreezePath, "implementation freeze");
  const registrySnapshot = snapshotJson(paths.poolRegistryPath, "pool registry");
  const blockTimesSnapshot = snapshotDatabase(paths.blockTimesDatabasePath, "block-times database");
  const pricingSnapshot = snapshotDatabase(paths.pricingDatabasePath, "pricing database");
  const sourcePaths = [
    paths.selectionPath,
    paths.exactPolicyPath,
    paths.implementationFreezePath,
    paths.poolRegistryPath,
    paths.blockTimesDatabasePath,
    paths.pricingDatabasePath,
  ];
  const outputPaths = [paths.oracleManifestOutputPath, paths.attributionOutputPath, paths.exitPlanOutputPath];
  assertDistinctArtifacts(sourcePaths, outputPaths);

  const policy = parseExactPolicy(policySnapshot.value);
  const freeze = parseImplementationFreeze(freezeSnapshot.value);
  validateBindings({ paths, selectionSnapshot, policySnapshot, registrySnapshot, blockTimesSnapshot, pricingSnapshot, policy, freeze });
  const selection = parseSelection(selectionSnapshot.value, freeze);
  const pools = parsePoolRegistry(registrySnapshot.value);
  const blockTimes = new DatabaseSync(paths.blockTimesDatabasePath, { readOnly: true });
  const pricing = new DatabaseSync(paths.pricingDatabasePath, { readOnly: true });
  let built: BuiltDirectionalRegimeOracleCases;
  try {
    blockTimes.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    pricing.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateDatabaseSchemas(blockTimes, pricing);
    const blockTimesVersion = sqliteDataVersion(blockTimes);
    const pricingVersion = sqliteDataVersion(pricing);
    built = materialize({ paths, selection, policy, freeze, pools, blockTimes, pricing, selectionSnapshot, policySnapshot, freezeSnapshot, registrySnapshot, blockTimesSnapshot, pricingSnapshot });
    if (sqliteDataVersion(blockTimes) !== blockTimesVersion || sqliteDataVersion(pricing) !== pricingVersion) {
      throw new Error("Frozen SQLite source changed while directional oracle inputs were built");
    }
  } finally {
    pricing.close();
    blockTimes.close();
  }
  for (const snapshot of [selectionSnapshot, policySnapshot, freezeSnapshot, registrySnapshot]) assertJsonStable(snapshot);
  for (const snapshot of [blockTimesSnapshot, pricingSnapshot]) assertDatabaseStable(snapshot);
  writeOutputsAtomically([
    [paths.oracleManifestOutputPath, built.oracleManifest],
    [paths.attributionOutputPath, built.attribution],
    [paths.exitPlanOutputPath, built.exitPlan],
  ]);
  return built;
}

function materialize(input: {
  readonly paths: ResolvedPaths;
  readonly selection: DirectionalSelection;
  readonly policy: ExactPolicy;
  readonly freeze: ImplementationFreeze;
  readonly pools: ReadonlyMap<string, FrozenPool>;
  readonly blockTimes: DatabaseSync;
  readonly pricing: DatabaseSync;
  readonly selectionSnapshot: JsonSnapshot;
  readonly policySnapshot: JsonSnapshot;
  readonly freezeSnapshot: JsonSnapshot;
  readonly registrySnapshot: JsonSnapshot;
  readonly blockTimesSnapshot: DatabaseSnapshot;
  readonly pricingSnapshot: DatabaseSnapshot;
}): BuiltDirectionalRegimeOracleCases {
  const pricingByCutoff = new Map<number, { amountInRaw: string; provenance: DirectionalPricingProvenance }>();
  const oracleCases: OracleManifest["cases"][number][] = [];
  const attributionCases: Record<string, DirectionalOracleAttribution> = {};
  const exitCases: DirectionalExitPlanCase[] = [];
  for (const pair of input.selection.pairs) {
    let sized = pricingByCutoff.get(pair.featureCutoffBlock);
    if (sized === undefined) {
      sized = priceAtCutoff(
        pair.featureCutoffBlock,
        input.blockTimes,
        input.pricing,
        input.policy.maximumPriceAgeSeconds,
      );
      pricingByCutoff.set(pair.featureCutoffBlock, sized);
    }
    for (const member of pair.members) {
      const pool = input.pools.get(member.poolAddress.toLowerCase());
      if (pool === undefined) throw new Error(`Pool ${member.poolAddress} is absent from frozen registry`);
      validatePoolIdentity(member, pool);
      const feeTier = member.ammVersion === "v3" ? feeTierFromBps(pool.feeBps, member.caseId) : null;
      oracleCases.push({
        caseId: member.caseId,
        ammVersion: member.ammVersion,
        blockNumber: pair.entryBlock,
        poolAddress: member.poolAddress,
        tokenAddress: member.tokenAddress,
        quoteAddress: getAddress(QUOTE_TOKENS.weth),
        amountInRaw: sized.amountInRaw,
        ...(feeTier === null ? {} : { feeTier }),
        selection: {
          entryAt: sized.provenance.conservativeEntryTimestampMs,
          notionalUsdE8: FIXED_NOTIONAL_USD_E8,
          chainlinkFeedAddress: sized.provenance.chainlinkFeedAddress,
          chainlinkRoundId: sized.provenance.chainlinkRoundId,
          chainlinkAnswerE8: sized.provenance.chainlinkAnswerE8,
          chainlinkBlockNumber: sized.provenance.chainlinkBlockNumber,
          chainlinkUpdatedAt: sized.provenance.chainlinkUpdatedAt,
          chainlinkAgeSeconds: sized.provenance.chainlinkAgeSeconds,
        },
      });
      attributionCases[member.caseId] = {
        caseId: member.caseId,
        pairId: pair.pairId,
        role: member.role,
        originalRank: member.originalRank,
        decisionBlock: pair.decisionBlock,
        featureCutoffBlock: pair.featureCutoffBlock,
        entryBlock: pair.entryBlock,
        exitBlock: safeAdd(pair.decisionBlock, EXIT_DELAY_BLOCKS, `${member.caseId}.exitBlock`),
        poolAddress: member.poolAddress,
        tokenAddress: member.tokenAddress,
        quoteAddress: getAddress(QUOTE_TOKENS.weth),
        ammVersion: member.ammVersion,
        feeBps: pool.feeBps,
        createdBlock: member.createdBlock,
        registrySource: pool.source,
        marketFeatures: pair.marketFeatures,
        memberFeatures: member.features,
        pricing: sized.provenance,
      };
      exitCases.push({
        caseId: `${member.caseId}-exit-b150`,
        entryCaseId: member.caseId,
        pairId: pair.pairId,
        role: member.role,
        ammVersion: member.ammVersion,
        entryBlockNumber: pair.entryBlock,
        exitBlockNumber: safeAdd(pair.decisionBlock, EXIT_DELAY_BLOCKS, `${member.caseId}.exitBlockNumber`),
        poolAddress: member.poolAddress,
        tokenAddress: member.tokenAddress,
        quoteAddress: getAddress(QUOTE_TOKENS.weth),
        feeTier,
        horizonKey: "b150",
        tokenAmountRawSource: "eligible_entry_replay_result.tokenReceivedRaw",
        eligibilitySource: "complete_roundtrip_loss_lte_300_bps",
      });
    }
  }
  const oracleManifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.policy.generatedAt,
    cases: oracleCases,
  });
  const exitPlan: DirectionalExitPlan = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.policy.generatedAt,
    developmentOnly: true,
    cases: exitCases,
  };
  parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: exitPlan.generatedAt,
    cases: exitCases.map((row) => ({
      ...row,
      tokenAmountRaw: "1",
      ...(row.feeTier === null ? {} : { feeTier: row.feeTier }),
    })),
  });
  const attribution: DirectionalOracleAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.policy.generatedAt,
    developmentOnly: true,
    actorIndependent: true,
    containsOutcomeData: false,
    sources: {
      selectionPath: input.paths.selectionPath,
      selectionSha256: input.selectionSnapshot.sha256,
      exactPolicyPath: input.paths.exactPolicyPath,
      exactPolicySha256: input.policySnapshot.sha256,
      implementationFreezePath: input.paths.implementationFreezePath,
      implementationFreezeSha256: input.freezeSnapshot.sha256,
      builderSourcePath: resolve(input.freeze.builderSourcePath),
      builderSourceSha256: input.freeze.builderSourceSha256,
      poolRegistryPath: input.paths.poolRegistryPath,
      poolRegistrySha256: input.registrySnapshot.sha256,
      blockTimesDatabasePath: input.paths.blockTimesDatabasePath,
      blockTimesDatabaseSha256: input.blockTimesSnapshot.sha256,
      pricingDatabasePath: input.paths.pricingDatabasePath,
      pricingDatabaseSha256: input.pricingSnapshot.sha256,
      stabilityCheck: "digest_identity_and_sqlite_data_version_before_after",
    },
    executionPolicy: {
      fixedNotionalUsdE8: FIXED_NOTIONAL_USD_E8,
      featureCutoff: "decision_block_minus_1",
      entryForkBlock: "decision_block",
      exitForkBlock: "decision_block_plus_150",
      maximumImmediateRoundTripLossBps: MAXIMUM_ROUND_TRIP_LOSS_BPS,
      maximumPriceAgeSeconds: input.policy.maximumPriceAgeSeconds,
      maximumTimestampSampleLagBlocks: MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS,
      resultArtifactsRead: false,
    },
    pairCount: input.selection.pairs.length,
    caseCount: oracleCases.length,
    pairIdentitySha256: input.selection.pairIdentitySha256,
    cases: attributionCases,
  };
  return { oracleManifest, attribution, exitPlan };
}

function parseSelection(value: unknown, freeze: ImplementationFreeze): DirectionalSelection {
  const root = record(value, "directional selection");
  literal(root.schemaVersion, 1, "selection.schemaVersion");
  literal(root.chainId, CHAIN_ID, "selection.chainId");
  literal(root.developmentOnly, true, "selection.developmentOnly");
  literal(root.containsOutcomeData, false, "selection.containsOutcomeData");
  const generatedAt = positiveInteger(root.generatedAt, "selection.generatedAt");
  const pairCount = positiveInteger(root.pairCount, "selection.pairCount");
  const caseCount = positiveInteger(root.caseCount, "selection.caseCount");
  const pairIdentitySha256 = digest(root.pairIdentitySha256, "selection.pairIdentitySha256");
  if (!Array.isArray(root.pairs) || root.pairs.length !== pairCount || caseCount !== pairCount * 2) {
    throw new Error("Directional selection pair/case count mismatch");
  }
  if (pairCount !== freeze.expectedPairs || caseCount !== freeze.expectedCases
    || pairIdentitySha256 !== freeze.expectedPairIdentitySha256) {
    throw new Error("Directional selection does not match implementation freeze");
  }
  assertNoLeakage(root.pairs, "selection.pairs");
  if (sha256Text(JSON.stringify(root.pairs)) !== pairIdentitySha256) throw new Error("Directional pair identity digest mismatch");
  const tokens = new Set<string>();
  const caseIds = new Set<string>();
  let previousBlock = -1;
  const pairs = root.pairs.map((candidate, index): DirectionalPair => {
    const row = record(candidate, `selection.pairs[${index}]`);
    const decisionBlock = positiveInteger(row.decisionBlock, `pairs[${index}].decisionBlock`);
    const pairId = nonEmptyString(row.pairId, `pairs[${index}].pairId`);
    if (pairId !== `directional-development-${decisionBlock}`) throw new Error(`Directional pair identity mismatch at ${index}`);
    if (decisionBlock <= previousBlock || (previousBlock >= 0 && decisionBlock - previousBlock < 500)) {
      throw new Error("Directional pairs must be chronological and spaced by at least 500 blocks");
    }
    previousBlock = decisionBlock;
    const featureCutoffBlock = positiveInteger(row.featureCutoffBlock, `${pairId}.featureCutoffBlock`);
    const entryBlock = positiveInteger(row.entryBlock, `${pairId}.entryBlock`);
    if (featureCutoffBlock !== decisionBlock - 1 || entryBlock !== decisionBlock) {
      throw new Error(`Directional b-1/entry causality mismatch for ${pairId}`);
    }
    if (!Array.isArray(row.members) || row.members.length !== 2) throw new Error(`${pairId} must contain signal and control`);
    const members = row.members.map((member, memberIndex) => parseMember(member, pairId, decisionBlock, memberIndex)) as [DirectionalMember, DirectionalMember];
    if (members[0].role !== "signal" || members[1].role !== "same_epoch_rank_two_control") {
      throw new Error(`${pairId} member ordering mismatch`);
    }
    for (const member of members) {
      if (caseIds.has(member.caseId)) throw new Error(`Duplicate directional case ${member.caseId}`);
      caseIds.add(member.caseId);
      const token = member.tokenAddress.toLowerCase();
      if (tokens.has(token)) throw new Error(`Token reuse is forbidden: ${member.tokenAddress}`);
      tokens.add(token);
    }
    const marketFeatures = omit(row, ["pairId", "decisionBlock", "featureCutoffBlock", "entryBlock", "members"]);
    return { pairId, decisionBlock, featureCutoffBlock, entryBlock, marketFeatures, members };
  });
  return { generatedAt, pairIdentitySha256, pairs };
}

function parseMember(value: unknown, pairId: string, decisionBlock: number, index: number): DirectionalMember {
  const row = record(value, `${pairId}.members[${index}]`);
  const role: Role = index === 0
    ? literal(row.role, "signal", `${pairId}.members[0].role`)
    : literal(row.role, "same_epoch_rank_two_control", `${pairId}.members[1].role`);
  const originalRank = literal(row.originalRank, index + 1 as 1 | 2, `${pairId}.members[${index}].originalRank`);
  const expectedSuffix = role === "signal" ? "signal" : "control";
  const caseId = nonEmptyString(row.caseId, `${pairId}.members[${index}].caseId`);
  if (caseId !== `${pairId}-${expectedSuffix}`) throw new Error(`Case identity mismatch for ${caseId}`);
  const createdBlock = positiveInteger(row.createdBlock, `${caseId}.createdBlock`);
  const firstSwapBlock = positiveInteger(row.firstSwapBlock, `${caseId}.firstSwapBlock`);
  if (createdBlock > firstSwapBlock || firstSwapBlock >= decisionBlock
    || row.launchAgeBlocks !== decisionBlock - firstSwapBlock) throw new Error(`Launch chronology mismatch for ${caseId}`);
  const shortSwaps = positiveInteger(row.shortSwaps, `${caseId}.shortSwaps`);
  const shortBuys = nonNegativeInteger(row.shortBuys, `${caseId}.shortBuys`);
  const shortSells = nonNegativeInteger(row.shortSells, `${caseId}.shortSells`);
  const shortBuyQuoteRaw = nonNegativeDecimal(row.shortBuyQuoteRaw, `${caseId}.shortBuyQuoteRaw`);
  const shortSellQuoteRaw = nonNegativeDecimal(row.shortSellQuoteRaw, `${caseId}.shortSellQuoteRaw`);
  const shortNetQuoteRaw = signedDecimal(row.shortNetQuoteRaw, `${caseId}.shortNetQuoteRaw`);
  const shortTotalQuoteRaw = shortBuyQuoteRaw + shortSellQuoteRaw;
  const expectedBuyShareBps = shortTotalQuoteRaw === 0n
    ? 0
    : Number(shortBuyQuoteRaw * 10_000n / shortTotalQuoteRaw);
  if (shortBuys + shortSells !== shortSwaps
    || shortNetQuoteRaw !== shortBuyQuoteRaw - shortSellQuoteRaw
    || row.shortBuyShareBps !== expectedBuyShareBps) {
    throw new Error(`Short-window arithmetic mismatch for ${caseId}`);
  }
  const ammVersion = enumValue(row.ammVersion, ["v2", "v3"] as const, `${caseId}.ammVersion`);
  const poolAddress = address(row.poolAddress, `${caseId}.poolAddress`);
  const tokenAddress = address(row.tokenAddress, `${caseId}.tokenAddress`);
  if (sameAddress(tokenAddress, QUOTE_TOKENS.weth)) throw new Error(`Directional token cannot be WETH: ${caseId}`);
  return {
    caseId,
    role,
    originalRank,
    poolAddress,
    tokenAddress,
    ammVersion,
    createdBlock,
    firstSwapBlock,
    features: omit(row, ["caseId", "role", "originalRank", "poolAddress", "tokenAddress", "ammVersion", "createdBlock", "firstSwapBlock"]),
  };
}

function parseExactPolicy(value: unknown): ExactPolicy {
  const root = record(value, "exact policy");
  literal(root.schemaVersion, 1, "policy.schemaVersion");
  literal(root.chainId, CHAIN_ID, "policy.chainId");
  literal(root.status, "preregistered_before_any_directional_regime_entry_exit_or_return_query", "policy.status");
  literal(root.researchOnly, true, "policy.researchOnly");
  const sources = record(root.sources, "policy.sources");
  const sizing = record(root.sizing, "policy.sizing");
  const entry = record(root.entry, "policy.entry");
  const exit = record(root.exit, "policy.exit");
  const costs = record(root.costs, "policy.costs");
  literal(sizing.quoteAsset, "canonical_WETH", "policy.sizing.quoteAsset");
  literal(sizing.fixedNotionalUsdE8, FIXED_NOTIONAL_USD_E8, "policy.sizing.fixedNotionalUsdE8");
  const maximumPriceAgeSeconds = positiveInteger(sizing.maximumPriceAgeSeconds, "policy.sizing.maximumPriceAgeSeconds");
  literal(sizing.maximumTimestampSampleLagBlocks, MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS, "policy.sizing.maximumTimestampSampleLagBlocks");
  literal(entry.featureCutoff, "decision_block_minus_1", "policy.entry.featureCutoff");
  literal(entry.forkBlock, "decision_block", "policy.entry.forkBlock");
  literal(entry.maximumImmediateRoundTripLossBps, MAXIMUM_ROUND_TRIP_LOSS_BPS, "policy.entry.maximumImmediateRoundTripLossBps");
  literal(exit.primaryHorizonBlocks, EXIT_DELAY_BLOCKS, "policy.exit.primaryHorizonBlocks");
  literal(costs.historicalBaseFeeMultiplierBps, 20_000, "policy.costs.historicalBaseFeeMultiplierBps");
  literal(costs.includeEntryGas, true, "policy.costs.includeEntryGas");
  literal(costs.includeExitGas, true, "policy.costs.includeExitGas");
  literal(costs.includeApprovalGas, true, "policy.costs.includeApprovalGas");
  return {
    generatedAt: positiveInteger(root.generatedAt, "policy.generatedAt"),
    maximumPriceAgeSeconds,
    sourceDigests: {
      selection: digest(sources.developmentSelectionSha256, "policy.sources.developmentSelectionSha256"),
      registry: digest(sources.poolRegistrySha256, "policy.sources.poolRegistrySha256"),
      blockTimes: digest(sources.blockTimesDatabaseSha256, "policy.sources.blockTimesDatabaseSha256"),
      pricing: digest(sources.pricingDatabaseSha256, "policy.sources.pricingDatabaseSha256"),
    },
  };
}

function parseImplementationFreeze(value: unknown): ImplementationFreeze {
  const root = record(value, "implementation freeze");
  literal(root.schemaVersion, 1, "implementationFreeze.schemaVersion");
  literal(root.chainId, CHAIN_ID, "implementationFreeze.chainId");
  literal(root.status, "frozen_before_directional_exact_replay", "implementationFreeze.status");
  return {
    builderSourcePath: nonEmptyString(root.builderSourcePath, "implementationFreeze.builderSourcePath"),
    builderSourceSha256: digest(root.builderSourceSha256, "implementationFreeze.builderSourceSha256"),
    policyPath: nonEmptyString(root.policyPath, "implementationFreeze.policyPath"),
    policySha256: digest(root.policySha256, "implementationFreeze.policySha256"),
    expectedPairIdentitySha256: digest(root.expectedPairIdentitySha256, "implementationFreeze.expectedPairIdentitySha256"),
    expectedPairs: positiveInteger(root.expectedPairs, "implementationFreeze.expectedPairs"),
    expectedCases: positiveInteger(root.expectedCases, "implementationFreeze.expectedCases"),
  };
}

function validateBindings(input: {
  readonly paths: ResolvedPaths;
  readonly selectionSnapshot: JsonSnapshot;
  readonly policySnapshot: JsonSnapshot;
  readonly registrySnapshot: JsonSnapshot;
  readonly blockTimesSnapshot: DatabaseSnapshot;
  readonly pricingSnapshot: DatabaseSnapshot;
  readonly policy: ExactPolicy;
  readonly freeze: ImplementationFreeze;
}): void {
  if (input.selectionSnapshot.sha256 !== input.policy.sourceDigests.selection
    || input.registrySnapshot.sha256 !== input.policy.sourceDigests.registry
    || input.blockTimesSnapshot.sha256 !== input.policy.sourceDigests.blockTimes
    || input.pricingSnapshot.sha256 !== input.policy.sourceDigests.pricing) {
    throw new Error("Directional exact-policy source digest mismatch");
  }
  if (input.policySnapshot.sha256 !== input.freeze.policySha256
    || !pathsReferToSameFile(input.paths.exactPolicyPath, resolve(input.freeze.policyPath))) {
    throw new Error("Directional implementation freeze policy binding mismatch");
  }
  const builderPath = resolve(input.freeze.builderSourcePath);
  if (!existsSync(builderPath) || hashFile(builderPath) !== input.freeze.builderSourceSha256) {
    throw new Error("Directional builder source does not match implementation freeze");
  }
  if (input.freeze.expectedPairs !== EXPECTED_DEVELOPMENT_PAIRS || input.freeze.expectedCases !== EXPECTED_DEVELOPMENT_PAIRS * 2) {
    throw new Error("Directional implementation freeze must bind the full 96-pair development cohort");
  }
}

function parsePoolRegistry(value: unknown): ReadonlyMap<string, FrozenPool> {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Pool registry must be a non-empty array");
  const pools = new Map<string, FrozenPool>();
  value.forEach((candidate, index) => {
    const row = record(candidate, `poolRegistry[${index}]`);
    const pool: FrozenPool = {
      address: address(row.address, `poolRegistry[${index}].address`),
      ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `poolRegistry[${index}].ammVersion`),
      token0: address(row.token0, `poolRegistry[${index}].token0`),
      token1: address(row.token1, `poolRegistry[${index}].token1`),
      feeBps: positiveInteger(row.feeBps, `poolRegistry[${index}].feeBps`),
      createdBlock: nonNegativeInteger(row.createdBlock, `poolRegistry[${index}].createdBlock`),
      source: nonEmptyString(row.source, `poolRegistry[${index}].source`),
    };
    const key = pool.address.toLowerCase();
    if (pools.has(key)) throw new Error(`Duplicate pool registry address ${pool.address}`);
    if (sameAddress(pool.token0, pool.token1) || pool.feeBps >= 10_000) throw new Error(`Invalid pool registry row ${pool.address}`);
    if (pool.ammVersion === "v3") feeTierFromBps(pool.feeBps, pool.address);
    pools.set(key, pool);
  });
  return pools;
}

function validatePoolIdentity(member: DirectionalMember, pool: FrozenPool): void {
  if (pool.ammVersion !== member.ammVersion || pool.createdBlock !== member.createdBlock) {
    throw new Error(`Frozen pool identity mismatch for ${member.caseId}`);
  }
  const tokens = new Set([pool.token0.toLowerCase(), pool.token1.toLowerCase()]);
  if (!tokens.has(member.tokenAddress.toLowerCase()) || !tokens.has(QUOTE_TOKENS.weth.toLowerCase())) {
    throw new Error(`Frozen pool token pair mismatch for ${member.caseId}`);
  }
}

function priceAtCutoff(
  cutoffBlock: number,
  blockTimes: DatabaseSync,
  pricing: DatabaseSync,
  maximumPriceAgeSeconds: number,
): {
  readonly amountInRaw: string;
  readonly provenance: DirectionalPricingProvenance;
} {
  const timeRow = blockTimes.prepare(`
    SELECT block_number, timestamp_ms FROM block_times
    WHERE block_number >= ? ORDER BY block_number ASC LIMIT 1
  `).get(cutoffBlock) as { block_number: unknown; timestamp_ms: unknown } | undefined;
  if (timeRow === undefined) throw new Error(`Missing conservative block timestamp for cutoff ${cutoffBlock}`);
  const sampleBlock = nonNegativeInteger(timeRow.block_number, "block_times.block_number");
  const timestampMs = positiveInteger(timeRow.timestamp_ms, "block_times.timestamp_ms");
  const sampleLag = sampleBlock - cutoffBlock;
  if (sampleLag < 0 || sampleLag > MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS) {
    throw new Error(`Block timestamp lag ${sampleLag} exceeds ${MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS} for cutoff ${cutoffBlock}`);
  }
  const timestampSeconds = Math.floor(timestampMs / 1_000);
  const row = pricing.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number, log_index
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC LIMIT 1
  `).get(CHAINLINK_ETH_USD_PROXY.toLowerCase(), cutoffBlock, timestampSeconds) as {
    round_id: unknown; answer_e8: unknown; updated_at: unknown; block_number: unknown; log_index: unknown;
  } | undefined;
  if (row === undefined) throw new Error(`Missing causal Chainlink ETH/USD price for cutoff ${cutoffBlock}`);
  const roundId = positiveDecimal(row.round_id, "chainlink_rounds.round_id");
  const answerE8 = positiveDecimal(row.answer_e8, "chainlink_rounds.answer_e8");
  const updatedAt = positiveInteger(row.updated_at, "chainlink_rounds.updated_at");
  const chainlinkBlockNumber = nonNegativeInteger(row.block_number, "chainlink_rounds.block_number");
  nonNegativeInteger(row.log_index, "chainlink_rounds.log_index");
  const ageSeconds = timestampSeconds - updatedAt;
  if (chainlinkBlockNumber > cutoffBlock || ageSeconds < 0) throw new Error(`Noncausal Chainlink round for cutoff ${cutoffBlock}`);
  if (ageSeconds > maximumPriceAgeSeconds) {
    throw new Error(`Stale Chainlink price for cutoff ${cutoffBlock}: ${ageSeconds}s exceeds ${maximumPriceAgeSeconds}s`);
  }
  return {
    amountInRaw: usdE8ToWethWei(BigInt(FIXED_NOTIONAL_USD_E8), BigInt(answerE8)).toString(),
    provenance: {
      notionalUsdE8: FIXED_NOTIONAL_USD_E8,
      causalSizingBlockNumber: cutoffBlock,
      chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
      chainlinkRoundId: roundId,
      chainlinkAnswerE8: answerE8,
      chainlinkBlockNumber,
      chainlinkUpdatedAt: updatedAt,
      chainlinkAgeSeconds: ageSeconds,
      conservativeEntryTimestampMs: timestampMs,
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
  const actual = (database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name);
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new Error(`Source schema mismatch for ${table}`);
  }
}

interface ResolvedPaths extends Required<BuildDirectionalRegimeOracleCasesInput> {}

function resolvePaths(input: BuildDirectionalRegimeOracleCasesInput): ResolvedPaths {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as ResolvedPaths;
}

function snapshotJson(path: string, label: string): JsonSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error(`${label} is not valid JSON`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}

function snapshotDatabase(path: string, label: string): DatabaseSnapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  if (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0) {
    throw new Error(`${label} must be a checkpointed immutable file without a nonempty WAL`);
  }
  return { path, sha256: hashFile(path), identity: statIdentity(path) };
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256) {
    throw new Error(`JSON source changed while building directional oracle inputs: ${snapshot.path}`);
  }
}

function assertDatabaseStable(snapshot: DatabaseSnapshot): void {
  if ((existsSync(`${snapshot.path}-wal`) && statSync(`${snapshot.path}-wal`).size > 0)
    || statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256) {
    throw new Error(`Database source changed while building directional oracle inputs: ${snapshot.path}`);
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
  try { for (const row of staged) renameSync(row.temporaryPath, row.path); }
  catch (error) { for (const row of staged) rmSync(row.temporaryPath, { force: true }); throw error; }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) {
    if (sources.some((source) => pathsReferToSameFile(source, output))) throw new Error("Directional outputs may not overwrite source artifacts");
  }
  for (let index = 0; index < outputs.length; index += 1) {
    for (let other = index + 1; other < outputs.length; other += 1) {
      if (pathsReferToSameFile(outputs[index]!, outputs[other]!)) throw new Error("Directional outputs must be distinct");
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  return existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right);
}

function assertNoLeakage(value: unknown, field: string): void {
  if (Array.isArray(value)) { value.forEach((row, index) => assertNoLeakage(row, `${field}[${index}]`)); return; }
  if (typeof value !== "object" || value === null) return;
  for (const [key, candidate] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
    if (normalized.includes("actor") || normalized.includes("wallet") || normalized.includes("transaction")
      || normalized.includes("outcome") || normalized.includes("return") || normalized.includes("pnl")
      || normalized.includes("profit") || normalized.includes("label")) {
      throw new Error(`${field}.${key} is forbidden in directional actor-independent input`);
    }
    assertNoLeakage(candidate, `${field}.${key}`);
  }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function omit(row: Readonly<Record<string, unknown>>, keys: readonly string[]): Readonly<Record<string, unknown>> {
  const excluded = new Set(keys);
  return Object.fromEntries(Object.entries(row).filter(([key]) => !excluded.has(key)));
}

function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T {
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

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function positiveDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new Error(`${field} must be a positive decimal string`);
  return value;
}

function nonNegativeDecimal(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new Error(`${field} must be a nonnegative decimal string`);
  return BigInt(value);
}

function signedDecimal(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^-?\d+$/u.test(value)) throw new Error(`${field} must be a signed decimal string`);
  return BigInt(value);
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive safe integer`);
  return value as number;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be a nonnegative safe integer`);
  return value as number;
}

function feeTierFromBps(feeBps: number, field: string): number {
  const feeTier = feeBps * 100;
  if (!Number.isSafeInteger(feeTier) || feeTier <= 0 || feeTier > 1_000_000) throw new Error(`${field} has invalid V3 feeBps`);
  return feeTier;
}

function safeAdd(value: number, increment: number, field: string): number {
  const result = value + increment;
  if (!Number.isSafeInteger(result)) throw new Error(`${field} exceeds safe integer range`);
  return result;
}

function sameAddress(left: string, right: string): boolean { return left.toLowerCase() === right.toLowerCase(); }

function sqliteDataVersion(database: DatabaseSync): number {
  return nonNegativeInteger((database.prepare("PRAGMA data_version").get() as { data_version: unknown }).data_version, "sqlite data_version");
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashFile(path: string): string { return hashBytes(readFileSync(path)); }
function hashBytes(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function sha256Text(value: string): string { return createHash("sha256").update(value).digest("hex"); }

export function main(): void {
  const [selectionPath, exactPolicyPath, implementationFreezePath, poolRegistryPath, blockTimesDatabasePath,
    pricingDatabasePath, oracleManifestOutputPath, attributionOutputPath, exitPlanOutputPath] = process.argv.slice(2);
  if ([selectionPath, exactPolicyPath, implementationFreezePath, poolRegistryPath, blockTimesDatabasePath,
    pricingDatabasePath, oracleManifestOutputPath, attributionOutputPath, exitPlanOutputPath].some((value) => value === undefined)) {
    throw new Error("Usage: build-directional-regime-oracle-cases <selection.json> <policy.json> <implementation-freeze.json> <pools.json> <block-times.sqlite> <pricing.sqlite> <oracle.json> <attribution.json> <exit-plan.json>");
  }
  const built = buildDirectionalRegimeOracleCases({
    selectionPath: selectionPath!, exactPolicyPath: exactPolicyPath!, implementationFreezePath: implementationFreezePath!,
    poolRegistryPath: poolRegistryPath!, blockTimesDatabasePath: blockTimesDatabasePath!, pricingDatabasePath: pricingDatabasePath!,
    oracleManifestOutputPath: oracleManifestOutputPath!, attributionOutputPath: attributionOutputPath!, exitPlanOutputPath: exitPlanOutputPath!,
  });
  console.log(JSON.stringify({ pairs: built.attribution.pairCount, cases: built.attribution.caseCount }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
