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
import { parseOracleManifest, type OracleCase, type OracleManifest } from "../oracle/types.js";
import {
  REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
  REPEAT_CONFIRMATION_CADENCE_BLOCKS,
  REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS,
  REPEAT_CONFIRMATION_FIRST_BLOCK,
  REPEAT_CONFIRMATION_LAST_BLOCK,
  REPEAT_CONFIRMATION_REQUIRED,
  REPEAT_CONFIRMATION_TRAILING_BLOCKS,
  REPEAT_CONFIRMATION_WINDOW_BLOCKS,
  type RepeatConfirmationFeatures,
  type RepeatConfirmationGatePredicates,
  type RepeatConfirmationReplayCase,
} from "./select-searcher-repeat-confirmation-development.js";

export const REPEAT_CONFIRMATION_EXPECTED_PAIRS = 31;
export const REPEAT_CONFIRMATION_CONFIGURATION_SHA256 =
  "b87274befd3b4b77710714971e0b2a249c96c29a0f21ce21f815d6dc705d4a52";

const MODEL_SHA256 = "3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7";
const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const SHA256 = /^[0-9a-f]{64}$/u;

type EvaluatorRole = "selected" | "skipped_control";

interface SelectionManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly fixedQuoteNotionalRaw: typeof REPEAT_CONFIRMATION_AMOUNT_IN_RAW;
  readonly quoteAddress: Address;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly sources: Readonly<Record<string, unknown>>;
  readonly cases: readonly RepeatConfirmationReplayCase[];
}

interface JsonSnapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface PoolRecord {
  readonly address: Address;
  readonly ammVersion: "v2" | "v3";
  readonly token0: Address;
  readonly token1: Address;
  readonly feeBps: number;
  readonly createdBlock: number;
  readonly source: "factory_log" | "research_seed";
}

export interface RepeatConfirmationOracleAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: EvaluatorRole;
  readonly controlOrdinal: null | 1;
  readonly chronologySplit: "development";
  readonly causalFeatures: RepeatConfirmationFeatures;
  readonly confirmationEvidence: {
    readonly blocks: readonly number[];
    readonly count: number;
    readonly required: typeof REPEAT_CONFIRMATION_REQUIRED;
    readonly windowBlocks: typeof REPEAT_CONFIRMATION_WINDOW_BLOCKS;
  };
  readonly modelProvenance: {
    readonly evaluationKind: "repeat_confirmation_development_replay";
    readonly modelRank: number;
    readonly modelScore: number;
    readonly frozenModelSha256: typeof MODEL_SHA256;
    readonly modelKind: typeof MODEL_KIND;
    readonly gatePredicates: RepeatConfirmationGatePredicates;
  };
  readonly registryMetadata: {
    readonly poolAddress: Address;
    readonly ammVersion: "v2" | "v3";
    readonly token0: Address;
    readonly token1: Address;
    readonly feeBps: number;
    readonly createdBlock: number;
    readonly registrySource: "factory_log" | "research_seed";
    readonly validationStatus: "validated_against_frozen_pool_registry";
  };
}

export interface RepeatConfirmationAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly pairCount: typeof REPEAT_CONFIRMATION_EXPECTED_PAIRS;
  readonly source: {
    readonly selectionManifestPath: string;
    readonly selectionManifestSha256: string;
    readonly selectionManifestSchemaVersion: 1;
    readonly selectionSources: Readonly<Record<string, unknown>>;
    readonly configurationPath: string;
    readonly configurationSha256: typeof REPEAT_CONFIRMATION_CONFIGURATION_SHA256;
    readonly configurationSchemaVersion: 1;
    readonly poolRegistryPath: string;
    readonly poolRegistrySha256: string;
    readonly poolRegistrySchema: "pool_record_array_v1";
    readonly frozenModelSha256: typeof MODEL_SHA256;
    readonly stabilityCheck: "file_identity_digest_before_after";
    readonly executionPolicy: {
      readonly fixedQuoteNotionalRaw: typeof REPEAT_CONFIRMATION_AMOUNT_IN_RAW;
      readonly quoteAsset: "canonical_WETH";
      readonly featureCutoff: "decision_block_minus_1";
      readonly entryForkBlock: "fifth_confirmation_observation_block";
      readonly exitForkBlock: "entry_block_plus_150";
      readonly historicalBaseFeeMultiplierBps: 20_000;
    };
  };
  readonly cases: Readonly<Record<string, RepeatConfirmationOracleAttribution>>;
}

export interface RepeatConfirmationExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: EvaluatorRole;
  readonly chronologySplit: "development";
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: null;
  readonly horizonKey: "b150";
  readonly tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw";
  readonly executabilityStatus: "unresolved_until_entry_and_exit_exact_replay";
}

export interface RepeatConfirmationExitPlan {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly cases: readonly RepeatConfirmationExitPlanCase[];
}

export interface BuildRepeatConfirmationOracleCasesInput {
  readonly selectionManifestPath: string;
  readonly configurationPath: string;
  readonly poolRegistryPath: string;
  readonly oracleManifestOutputPath: string;
  readonly attributionSidecarOutputPath: string;
  readonly exitPlanOutputPath: string;
}

export interface BuiltRepeatConfirmationOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: RepeatConfirmationAttributionSidecar;
  readonly exitPlan: RepeatConfirmationExitPlan;
}

/** Converts the frozen actor-free development cohort into exact mixed-AMM replay inputs. */
export function buildSearcherRepeatConfirmationOracleCases(
  input: BuildRepeatConfirmationOracleCasesInput,
): BuiltRepeatConfirmationOracleCases {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as {
    [K in keyof BuildRepeatConfirmationOracleCasesInput]: string;
  };
  const sources = [paths.selectionManifestPath, paths.configurationPath, paths.poolRegistryPath];
  const outputs = [paths.oracleManifestOutputPath, paths.attributionSidecarOutputPath, paths.exitPlanOutputPath];
  assertDistinctArtifacts(sources, outputs);
  const selectionSnapshot = snapshotJson(paths.selectionManifestPath, "repeat-confirmation selection manifest");
  const configurationSnapshot = snapshotJson(paths.configurationPath, "repeat-confirmation configuration");
  const registrySnapshot = snapshotJson(paths.poolRegistryPath, "pool registry");
  const configurationGeneratedAt = parseConfiguration(configurationSnapshot);
  const selection = parseSelectionManifest(selectionSnapshot.value, configurationSnapshot, configurationGeneratedAt);
  const registry = parsePoolRegistry(registrySnapshot.value);

  const oracleCases: OracleCase[] = [];
  const attributions: Record<string, RepeatConfirmationOracleAttribution> = {};
  const exitCases: RepeatConfirmationExitPlanCase[] = [];
  for (const candidate of selection.cases) {
    const pool = validatePool(candidate, registry);
    const feeTier = candidate.ammVersion === "v3" ? feeTierFromBps(pool.feeBps, candidate.caseId) : undefined;
    const role: EvaluatorRole = candidate.role === "selected" ? "selected" : "skipped_control";
    oracleCases.push({
      caseId: candidate.caseId,
      ammVersion: candidate.ammVersion,
      blockNumber: candidate.entryBlockNumber,
      poolAddress: candidate.poolAddress,
      tokenAddress: candidate.tokenAddress,
      quoteAddress: candidate.quoteAddress,
      amountInRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
      ...(feeTier === undefined ? {} : { feeTier }),
    });
    attributions[candidate.caseId] = {
      pairId: candidate.pairId,
      choiceEventId: `repeat-confirmation-${candidate.decisionBlock}`,
      role,
      controlOrdinal: role === "selected" ? null : 1,
      chronologySplit: "development",
      causalFeatures: candidate.causalFeatures,
      confirmationEvidence: {
        blocks: candidate.confirmationBlocks,
        count: candidate.confirmationCount,
        required: REPEAT_CONFIRMATION_REQUIRED,
        windowBlocks: REPEAT_CONFIRMATION_WINDOW_BLOCKS,
      },
      modelProvenance: {
        evaluationKind: candidate.evaluationKind,
        modelRank: candidate.modelRank,
        modelScore: candidate.modelScore,
        frozenModelSha256: MODEL_SHA256,
        modelKind: MODEL_KIND,
        gatePredicates: candidate.gatePredicates,
      },
      registryMetadata: {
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
    exitCases.push({
      caseId: `${candidate.caseId}-exit-b150`,
      entryCaseId: candidate.caseId,
      pairId: candidate.pairId,
      role,
      chronologySplit: "development",
      ammVersion: candidate.ammVersion,
      entryBlockNumber: candidate.entryBlockNumber,
      exitBlockNumber: candidate.exitBlockNumber,
      poolAddress: candidate.poolAddress,
      tokenAddress: candidate.tokenAddress,
      quoteAddress: candidate.quoteAddress,
      feeTier: null,
      horizonKey: "b150",
      tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw",
      executabilityStatus: "unresolved_until_entry_and_exit_exact_replay",
    });
  }

  const oracleManifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: selection.generatedAt,
    cases: oracleCases,
  });
  const attributionSidecar: RepeatConfirmationAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: selection.generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    pairCount: REPEAT_CONFIRMATION_EXPECTED_PAIRS,
    source: {
      selectionManifestPath: paths.selectionManifestPath,
      selectionManifestSha256: selectionSnapshot.sha256,
      selectionManifestSchemaVersion: 1,
      selectionSources: selection.sources,
      configurationPath: paths.configurationPath,
      configurationSha256: REPEAT_CONFIRMATION_CONFIGURATION_SHA256,
      configurationSchemaVersion: 1,
      poolRegistryPath: paths.poolRegistryPath,
      poolRegistrySha256: registrySnapshot.sha256,
      poolRegistrySchema: "pool_record_array_v1",
      frozenModelSha256: MODEL_SHA256,
      stabilityCheck: "file_identity_digest_before_after",
      executionPolicy: {
        fixedQuoteNotionalRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
        quoteAsset: "canonical_WETH",
        featureCutoff: "decision_block_minus_1",
        entryForkBlock: "fifth_confirmation_observation_block",
        exitForkBlock: "entry_block_plus_150",
        historicalBaseFeeMultiplierBps: 20_000,
      },
    },
    cases: attributions,
  };
  const exitPlan: RepeatConfirmationExitPlan = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: selection.generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    cases: exitCases,
  };
  assertNoForbiddenFields(attributionSidecar, "repeat-confirmation attribution sidecar");
  for (const snapshot of [selectionSnapshot, configurationSnapshot, registrySnapshot]) assertJsonStable(snapshot);
  writeOutputsAtomically([
    [paths.oracleManifestOutputPath, oracleManifest],
    [paths.attributionSidecarOutputPath, attributionSidecar],
    [paths.exitPlanOutputPath, exitPlan],
  ]);
  return { oracleManifest, attributionSidecar, exitPlan };
}

function parseConfiguration(snapshot: JsonSnapshot): number {
  if (snapshot.sha256 !== REPEAT_CONFIRMATION_CONFIGURATION_SHA256) {
    throw new Error("Configuration is not the exact frozen repeat-confirmation development artifact");
  }
  const root = record(snapshot.value, "repeat-confirmation configuration");
  literal(root.schemaVersion, 1, "configuration.schemaVersion");
  literal(root.status, "frozen_before_repeat_confirmation_cohort_materialization_or_exact_replay", "configuration.status");
  literal(root.researchOnly, true, "configuration.researchOnly");
  literal(root.promotionEligible, false, "configuration.promotionEligible");
  const generatedAt = positiveInteger(root.generatedAt, "configuration.generatedAt");
  const period = record(root.developmentPeriod, "configuration.developmentPeriod");
  literal(period.firstObservationBlock, REPEAT_CONFIRMATION_FIRST_BLOCK, "developmentPeriod.firstObservationBlock");
  literal(period.lastObservationBlock, REPEAT_CONFIRMATION_LAST_BLOCK, "developmentPeriod.lastObservationBlock");
  const signal = record(root.signal, "configuration.signal");
  literal(signal.observationCadenceBlocks, REPEAT_CONFIRMATION_CADENCE_BLOCKS, "signal.observationCadenceBlocks");
  literal(signal.trailingFeatureWindowBlocks, REPEAT_CONFIRMATION_TRAILING_BLOCKS, "signal.trailingFeatureWindowBlocks");
  literal(signal.confirmationWindowBlocks, REPEAT_CONFIRMATION_WINDOW_BLOCKS, "signal.confirmationWindowBlocks");
  literal(signal.requiredConfirmations, REPEAT_CONFIRMATION_REQUIRED, "signal.requiredConfirmations");
  const execution = record(root.executionReplay, "configuration.executionReplay");
  literal(execution.fixedQuoteNotionalRaw, REPEAT_CONFIRMATION_AMOUNT_IN_RAW, "executionReplay.fixedQuoteNotionalRaw");
  literal(execution.historicalBaseFeeMultiplierBps, 20_000, "executionReplay.historicalBaseFeeMultiplierBps");
  return generatedAt;
}

function parseSelectionManifest(
  value: unknown,
  configurationSnapshot: JsonSnapshot,
  configurationGeneratedAt: number,
): SelectionManifest {
  assertNoForbiddenFields(value, "repeat-confirmation selection manifest");
  const root = exactRecord(value, "repeat-confirmation selection manifest", [
    "schemaVersion", "chainId", "generatedAt", "developmentOnly", "promotionEligible",
    "fixedQuoteNotionalRaw", "quoteAddress", "configuration", "sources", "cases",
  ]);
  literal(root.schemaVersion, 1, "selection.schemaVersion");
  literal(root.chainId, CHAIN_ID, "selection.chainId");
  literal(root.developmentOnly, true, "selection.developmentOnly");
  literal(root.promotionEligible, false, "selection.promotionEligible");
  literal(root.fixedQuoteNotionalRaw, REPEAT_CONFIRMATION_AMOUNT_IN_RAW, "selection.fixedQuoteNotionalRaw");
  const generatedAt = positiveInteger(root.generatedAt, "selection.generatedAt");
  const quoteAddress = address(root.quoteAddress, "selection.quoteAddress");
  if (!sameAddress(quoteAddress, QUOTE_TOKENS.weth)) throw new Error("Selection must use canonical WETH");
  const configuration = exactRecord(root.configuration, "selection.configuration", [
    "firstObservationBlock", "lastObservationBlock", "cadenceBlocks", "trailingFeatureWindowBlocks",
    "confirmationWindowBlocks", "requiredConfirmations", "exitDelayBlocks",
  ]);
  literal(configuration.firstObservationBlock, REPEAT_CONFIRMATION_FIRST_BLOCK, "selection.configuration.firstObservationBlock");
  literal(configuration.lastObservationBlock, REPEAT_CONFIRMATION_LAST_BLOCK, "selection.configuration.lastObservationBlock");
  literal(configuration.cadenceBlocks, REPEAT_CONFIRMATION_CADENCE_BLOCKS, "selection.configuration.cadenceBlocks");
  literal(configuration.trailingFeatureWindowBlocks, REPEAT_CONFIRMATION_TRAILING_BLOCKS, "selection.configuration.trailingFeatureWindowBlocks");
  literal(configuration.confirmationWindowBlocks, REPEAT_CONFIRMATION_WINDOW_BLOCKS, "selection.configuration.confirmationWindowBlocks");
  literal(configuration.requiredConfirmations, REPEAT_CONFIRMATION_REQUIRED, "selection.configuration.requiredConfirmations");
  literal(configuration.exitDelayBlocks, REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS, "selection.configuration.exitDelayBlocks");
  const source = record(root.sources, "selection.sources");
  literal(source.configurationSha256, configurationSnapshot.sha256, "selection.sources.configurationSha256");
  literal(source.configurationGeneratedAt, configurationGeneratedAt, "selection.sources.configurationGeneratedAt");
  literal(source.modelSha256, MODEL_SHA256, "selection.sources.modelSha256");
  literal(source.modelKind, MODEL_KIND, "selection.sources.modelKind");
  digest(source.activityDatabaseSha256, "selection.sources.activityDatabaseSha256");
  literal(source.sourceStability, "file_identity_before_after", "selection.sources.sourceStability");
  if (!Array.isArray(root.cases) || root.cases.length !== REPEAT_CONFIRMATION_EXPECTED_PAIRS * 2) {
    throw new Error(`Selection must contain exactly ${REPEAT_CONFIRMATION_EXPECTED_PAIRS} matched pairs`);
  }
  const cases = root.cases.map((candidate, index) => parseSelectionCase(candidate, index, quoteAddress));
  validatePairs(cases);
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    fixedQuoteNotionalRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    quoteAddress,
    configuration,
    sources: source,
    cases,
  };
}

function parseSelectionCase(value: unknown, index: number, quoteAddress: Address): RepeatConfirmationReplayCase {
  const field = `selection.cases[${index}]`;
  const row = exactRecord(value, field, [
    "caseId", "pairId", "evaluationKind", "decisionBlock", "entryBlockNumber", "exitBlockNumber",
    "quoteAddress", "amountInRaw", "role", "modelRank", "modelScore", "confirmationBlocks",
    "confirmationCount", "ammVersion", "poolAddress", "tokenAddress", "causalFeatures", "gatePredicates",
  ]);
  const role = enumValue(row.role, ["selected", "control"] as const, `${field}.role`);
  const pairId = nonEmptyString(row.pairId, `${field}.pairId`);
  literal(row.caseId, `${pairId}-${role}`, `${field}.caseId`);
  literal(row.evaluationKind, "repeat_confirmation_development_replay", `${field}.evaluationKind`);
  const decisionBlock = positiveInteger(row.decisionBlock, `${field}.decisionBlock`);
  if (decisionBlock < REPEAT_CONFIRMATION_FIRST_BLOCK || decisionBlock > REPEAT_CONFIRMATION_LAST_BLOCK) {
    throw new Error(`${field}.decisionBlock is outside the frozen development period`);
  }
  literal(row.entryBlockNumber, decisionBlock, `${field}.entryBlockNumber`);
  literal(row.exitBlockNumber, decisionBlock + REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS, `${field}.exitBlockNumber`);
  literal(row.amountInRaw, REPEAT_CONFIRMATION_AMOUNT_IN_RAW, `${field}.amountInRaw`);
  const candidateQuote = address(row.quoteAddress, `${field}.quoteAddress`);
  if (!sameAddress(candidateQuote, quoteAddress)) throw new Error(`${field}.quoteAddress mismatch`);
  const modelRank = positiveInteger(row.modelRank, `${field}.modelRank`);
  const modelScore = finiteNumber(row.modelScore, `${field}.modelScore`);
  const ammVersion = enumValue(row.ammVersion, ["v2", "v3"] as const, `${field}.ammVersion`);
  const poolAddress = address(row.poolAddress, `${field}.poolAddress`);
  const tokenAddress = address(row.tokenAddress, `${field}.tokenAddress`);
  if (sameAddress(tokenAddress, quoteAddress)) throw new Error(`${field}.tokenAddress cannot be WETH`);
  const features = parseFeatures(row.causalFeatures, field, decisionBlock);
  const gatePredicates = parseGate(row.gatePredicates, field, features);
  const confirmationBlocks = parseConfirmationBlocks(row.confirmationBlocks, field, decisionBlock, role);
  const confirmationCount = nonNegativeInteger(row.confirmationCount, `${field}.confirmationCount`);
  literal(confirmationCount, confirmationBlocks.length, `${field}.confirmationCount`);
  if (role === "selected") {
    literal(modelRank, 1, `${field}.modelRank`);
    literal(gatePredicates.passesAll, true, `${field}.gatePredicates.passesAll`);
    literal(confirmationCount, REPEAT_CONFIRMATION_REQUIRED, `${field}.confirmationCount`);
    literal(confirmationBlocks.at(-1), decisionBlock, `${field}.confirmationBlocks[last]`);
  } else {
    if (modelRank <= 1) throw new Error(`${field}.modelRank must be greater than one for the control`);
    literal(gatePredicates.passesAll, false, `${field}.gatePredicates.passesAll`);
  }
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    role,
    evaluationKind: "repeat_confirmation_development_replay",
    decisionBlock,
    entryBlockNumber: decisionBlock,
    exitBlockNumber: decisionBlock + REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS,
    modelRank,
    modelScore,
    confirmationBlocks,
    confirmationCount,
    ammVersion,
    poolAddress,
    tokenAddress,
    quoteAddress: candidateQuote,
    amountInRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    causalFeatures: features,
    gatePredicates,
  };
}

function parseFeatures(value: unknown, field: string, decisionBlock: number): RepeatConfirmationFeatures {
  const row = exactRecord(value, `${field}.causalFeatures`, [
    "cutoffBlock", "poolAgeBlocks", "priorSwaps", "priorBuys", "priorSells",
    "distinctPriorRecipients", "lastSwapBlock", "buyShareBps", "recencyBlocks",
  ]);
  const features: RepeatConfirmationFeatures = {
    cutoffBlock: positiveInteger(row.cutoffBlock, `${field}.causalFeatures.cutoffBlock`),
    poolAgeBlocks: positiveInteger(row.poolAgeBlocks, `${field}.causalFeatures.poolAgeBlocks`),
    priorSwaps: positiveInteger(row.priorSwaps, `${field}.causalFeatures.priorSwaps`),
    priorBuys: nonNegativeInteger(row.priorBuys, `${field}.causalFeatures.priorBuys`),
    priorSells: nonNegativeInteger(row.priorSells, `${field}.causalFeatures.priorSells`),
    distinctPriorRecipients: positiveInteger(row.distinctPriorRecipients, `${field}.causalFeatures.distinctPriorRecipients`),
    lastSwapBlock: positiveInteger(row.lastSwapBlock, `${field}.causalFeatures.lastSwapBlock`),
    buyShareBps: nonNegativeInteger(row.buyShareBps, `${field}.causalFeatures.buyShareBps`),
    recencyBlocks: positiveInteger(row.recencyBlocks, `${field}.causalFeatures.recencyBlocks`),
  };
  literal(features.cutoffBlock, decisionBlock - 1, `${field}.causalFeatures.cutoffBlock`);
  if (features.priorBuys + features.priorSells > features.priorSwaps) {
    throw new Error(`${field}.causalFeatures directional swaps exceed priorSwaps`);
  }
  literal(features.buyShareBps, Math.trunc(features.priorBuys * 10_000 / features.priorSwaps), `${field}.causalFeatures.buyShareBps`);
  literal(features.recencyBlocks, decisionBlock - features.lastSwapBlock, `${field}.causalFeatures.recencyBlocks`);
  if (features.lastSwapBlock > features.cutoffBlock) throw new Error(`${field}.causalFeatures includes same-block state`);
  return features;
}

function parseGate(value: unknown, field: string, features: RepeatConfirmationFeatures): RepeatConfirmationGatePredicates {
  const row = exactRecord(value, `${field}.gatePredicates`, [
    "poolAgeBlocksAtLeast102", "recencyBlocksAtMost3", "priorSwapsAtLeast10",
    "distinctPriorRecipientsAtLeast9", "buyShareBpsAtLeast6703", "passesAll",
  ]);
  const expected: RepeatConfirmationGatePredicates = {
    poolAgeBlocksAtLeast102: features.poolAgeBlocks >= 102,
    recencyBlocksAtMost3: features.recencyBlocks <= 3,
    priorSwapsAtLeast10: features.priorSwaps >= 10,
    distinctPriorRecipientsAtLeast9: features.distinctPriorRecipients >= 9,
    buyShareBpsAtLeast6703: features.buyShareBps >= 6_703,
    passesAll: features.poolAgeBlocks >= 102 && features.recencyBlocks <= 3
      && features.priorSwaps >= 10 && features.distinctPriorRecipients >= 9 && features.buyShareBps >= 6_703,
  };
  for (const [key, expectedValue] of Object.entries(expected)) literal(row[key], expectedValue, `${field}.gatePredicates.${key}`);
  return expected;
}

function parseConfirmationBlocks(value: unknown, field: string, decisionBlock: number, role: "selected" | "control"): number[] {
  if (!Array.isArray(value)) throw new Error(`${field}.confirmationBlocks must be an array`);
  const blocks = value.map((block, index) => positiveInteger(block, `${field}.confirmationBlocks[${index}]`));
  let previous = -1;
  for (const block of blocks) {
    if (block <= previous) throw new Error(`${field}.confirmationBlocks must be strictly ascending`);
    if (block < decisionBlock - REPEAT_CONFIRMATION_WINDOW_BLOCKS || block > decisionBlock) {
      throw new Error(`${field}.confirmationBlocks is outside the frozen confirmation window`);
    }
    if ((block - REPEAT_CONFIRMATION_FIRST_BLOCK) % REPEAT_CONFIRMATION_CADENCE_BLOCKS !== 0) {
      throw new Error(`${field}.confirmationBlocks is off the frozen observation cadence`);
    }
    previous = block;
  }
  if (role === "control" && blocks.at(-1) === decisionBlock) {
    throw new Error(`${field}.control cannot be rank one at the current observation`);
  }
  return blocks;
}

function validatePairs(cases: readonly RepeatConfirmationReplayCase[]): void {
  const pairIds = new Set<string>();
  const caseIds = new Set<string>();
  const tokens = new Set<string>();
  let previousBlock = -1;
  for (let index = 0; index < cases.length; index += 2) {
    const selected = cases[index]!;
    const control = cases[index + 1]!;
    if (selected.role !== "selected" || control.role !== "control" || selected.pairId !== control.pairId
      || selected.decisionBlock !== control.decisionBlock) {
      throw new Error(`Cases at index ${index} do not form one selected/control pair`);
    }
    if (selected.decisionBlock <= previousBlock) throw new Error("Pairs must be in strictly ascending chronological order");
    previousBlock = selected.decisionBlock;
    const expectedPairId = `repeat-confirmation-${createHash("sha256").update(
      `${selected.decisionBlock}:${selected.tokenAddress.toLowerCase()}:${control.tokenAddress.toLowerCase()}`,
    ).digest("hex").slice(0, 20)}`;
    literal(selected.pairId, expectedPairId, `pair at block ${selected.decisionBlock}`);
    if (pairIds.has(selected.pairId)) throw new Error(`Duplicate pair ${selected.pairId}`);
    pairIds.add(selected.pairId);
    for (const candidate of [selected, control]) {
      if (caseIds.has(candidate.caseId)) throw new Error(`Duplicate case ${candidate.caseId}`);
      caseIds.add(candidate.caseId);
      const token = candidate.tokenAddress.toLowerCase();
      if (tokens.has(token)) throw new Error(`Token reuse is forbidden: ${candidate.tokenAddress}`);
      tokens.add(token);
    }
  }
}

function parsePoolRegistry(value: unknown): ReadonlyMap<string, PoolRecord> {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Pool registry must be a non-empty array");
  const pools = new Map<string, PoolRecord>();
  for (let index = 0; index < value.length; index += 1) {
    const field = `pool registry[${index}]`;
    const row = record(value[index], field);
    const pool: PoolRecord = {
      address: address(row.address, `${field}.address`),
      ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${field}.ammVersion`),
      token0: address(row.token0, `${field}.token0`),
      token1: address(row.token1, `${field}.token1`),
      feeBps: positiveInteger(row.feeBps, `${field}.feeBps`),
      createdBlock: positiveInteger(row.createdBlock, `${field}.createdBlock`),
      source: enumValue(row.source, ["factory_log", "research_seed"] as const, `${field}.source`),
    };
    const key = pool.address.toLowerCase();
    if (pools.has(key)) throw new Error(`Duplicate pool registry address ${pool.address}`);
    pools.set(key, pool);
  }
  return pools;
}

function validatePool(candidate: RepeatConfirmationReplayCase, pools: ReadonlyMap<string, PoolRecord>): PoolRecord {
  const pool = pools.get(candidate.poolAddress.toLowerCase());
  if (pool === undefined) throw new Error(`Pool registry is missing ${candidate.poolAddress}`);
  if (pool.ammVersion !== candidate.ammVersion) throw new Error(`Frozen pool AMM mismatch for ${candidate.caseId}`);
  const correctPair = (sameAddress(pool.token0, candidate.tokenAddress) && sameAddress(pool.token1, candidate.quoteAddress))
    || (sameAddress(pool.token1, candidate.tokenAddress) && sameAddress(pool.token0, candidate.quoteAddress));
  if (!correctPair) throw new Error(`Frozen pool token pair mismatch for ${candidate.caseId}`);
  if (pool.createdBlock !== candidate.decisionBlock - candidate.causalFeatures.poolAgeBlocks) {
    throw new Error(`Frozen pool creation block mismatch for ${candidate.caseId}`);
  }
  if (pool.ammVersion === "v3") feeTierFromBps(pool.feeBps, candidate.caseId);
  return pool;
}

function feeTierFromBps(feeBps: number, field: string): number {
  const feeTier = feeBps * 100;
  if (!Number.isSafeInteger(feeTier) || feeTier <= 0 || feeTier > 1_000_000) {
    throw new Error(`Invalid V3 fee tier for ${field}`);
  }
  return feeTier;
}

function snapshotJson(path: string, label: string): JsonSnapshot {
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`${label} is not valid JSON`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}

function assertJsonStable(snapshot: JsonSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || hashBytes(readFileSync(snapshot.path)) !== snapshot.sha256) {
    throw new Error(`JSON source changed while building repeat-confirmation oracle cases: ${snapshot.path}`);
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
      if (index < sources.length && other < sources.length) throw new Error("Repeat-confirmation source artifacts may not alias each other");
      if (index < sources.length) throw new Error("Repeat-confirmation outputs may not overwrite or alias source artifacts");
      throw new Error("Repeat-confirmation outputs must be distinct artifacts");
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (left === right) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  return realpathSync(left) === realpathSync(right);
}

function assertNoForbiddenFields(value: unknown, field: string): void {
  const visit = (candidate: unknown, path: string): void => {
    if (Array.isArray(candidate)) { candidate.forEach((nested, index) => visit(nested, `${path}[${index}]`)); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (["actor", "wallet", "outcome", "return", "pnl", "future", "selectedlabel"].some((term) => normalized.includes(term))) {
        throw new Error(`${path}.${key} is forbidden in a causal replay artifact`);
      }
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value, field);
}

function exactRecord(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  const row = record(value, field);
  const actual = Object.keys(row).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${field} fields do not match the frozen schema`);
  }
  return row;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function literal<T>(value: unknown, expected: T, field: string): asserts value is T {
  if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`);
}

function enumValue<T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== "string" || !values.includes(value as T)) throw new Error(`${field} is invalid`);
  return value as T;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be a non-empty string`);
  return value;
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be finite`);
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be a non-negative safe integer`);
  return value as number;
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive safe integer`);
  return value as number;
}

function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a lowercase SHA-256 digest`);
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hashBytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function main(): void {
  const selectionManifestPath = process.argv[2] ?? "data/research/searcher-repeat-confirmation-development-v1.json";
  const configurationPath = process.argv[3] ?? "config/searcher-repeat-confirmation-development-v1.json";
  const poolRegistryPath = process.argv[4] ?? "data/history/full/pools.json";
  const oracleManifestOutputPath = process.argv[5] ?? "data/oracle/searcher-repeat-confirmation-development-v1-entry.json";
  const attributionSidecarOutputPath = process.argv[6] ?? "data/oracle/searcher-repeat-confirmation-development-v1-attribution.json";
  const exitPlanOutputPath = process.argv[7] ?? "data/research/searcher-repeat-confirmation-development-v1-exit-plan.json";
  const built = buildSearcherRepeatConfirmationOracleCases({
    selectionManifestPath,
    configurationPath,
    poolRegistryPath,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    exitPlanOutputPath,
  });
  console.log(JSON.stringify({
    oracleManifestOutputPath: resolve(oracleManifestOutputPath),
    attributionSidecarOutputPath: resolve(attributionSidecarOutputPath),
    exitPlanOutputPath: resolve(exitPlanOutputPath),
    pairs: built.attributionSidecar.pairCount,
    entryCases: built.oracleManifest.cases.length,
    exitPlanCases: built.exitPlan.cases.length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
