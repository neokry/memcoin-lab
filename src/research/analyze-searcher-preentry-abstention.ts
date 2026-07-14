import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeJsonAtomic } from "../history/event-io.js";

export const PREENTRY_HYPOTHESIS_ADDRESS = "0x5eb1f5fac5de83e11437ef1ae49baf5586e8421e";
const EXPECTED_PRODUCTION_EPISODES = 7_312;
const DEFAULT_EMBARGO_BLOCKS = 500;
const DEFAULT_BOOTSTRAP_ITERATIONS = 10_000;
const BOOTSTRAP_SEED = "searcher-preentry-abstention-token-bootstrap-v1";
const FEATURES = ["logPoolAge", "logPriorSwaps", "buyShare", "logRecipients", "logSameBlockPriorSwaps"] as const;
const CANDIDATE_FRACTIONS = [0.05, 0.1, 0.2, 0.3, 0.4] as const;
const TARGET_LABEL = "profitable episode with nonmechanical averaging-up continuation";
const MODEL_SPECIFICATION = "train-AUC-directed weighted standardized public-feature score; validation selects a top-score fraction";
const GATE_REQUIREMENTS = {
  validationPrecisionLiftBpsExclusiveMinimum: 0,
  validationClusterBootstrap95LowerBpsExclusiveMinimum: 0,
  testScoreAucMinimum: 0.55,
  testSelectedEpisodesMinimum: 100,
  testTargetHitsMinimum: 20,
  testPrecisionLiftBpsMinimum: 500,
  testClusterBootstrap95LowerBpsExclusiveMinimum: 0,
  requirePositiveTestSelectedCapitalMedianLeaveBestFiveAndChronologicalHalves: true,
} as const;
type Feature = typeof FEATURES[number];
type Split = "train" | "validation" | "test";

interface EdgeEpisode {
  readonly episodeId: string;
  readonly address: string;
  readonly tokenAddress: string;
  readonly openedBlock: number;
  readonly blocksSincePoolCreation: number;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly priorUniqueRecipients: number;
  readonly sameBlockPriorSwaps: number;
  readonly profitable: boolean;
  readonly netPnlRaw: string;
  readonly netReturnBps: number;
}

interface ExecutionEpisode {
  readonly episodeId: string;
  readonly address: string;
  readonly tokenAddress: string;
  readonly openedBlock: number;
  readonly continuationClass: "one_buy" | "mechanical_no_external_flow" | "externally_confirmed_every_add" | "mixed_external_flow";
  readonly pricePathClass: "one_buy" | "averaging_up" | "approximately_flat" | "averaging_down";
  readonly profitable: boolean;
  readonly capitalRaw: string;
  readonly netPnlRaw: string;
  readonly netReturnBps: number;
}

interface Row extends EdgeEpisode {
  readonly execution: ExecutionEpisode;
  readonly features: Readonly<Record<Feature, number>>;
  readonly target: boolean;
  readonly split: Split;
}

export interface ChronologicalSplitInput {
  readonly episodeId: string;
  readonly tokenAddress: string;
  readonly openedBlock: number;
}

export interface ChronologicalSplitResult {
  readonly developmentCutoffBlock: number;
  readonly validationCutoffBlock: number;
  readonly trainEpisodeIds: readonly string[];
  readonly validationEpisodeIds: readonly string[];
  readonly testEpisodeIds: readonly string[];
  readonly excludedByEmbargo: number;
  readonly excludedSeenToken: number;
}

export interface Classification {
  readonly episodes: number;
  readonly selected: number;
  readonly targets: number;
  readonly hits: number;
  readonly baseRateBps: number;
  readonly precisionBps: number;
  readonly precisionLiftBps: number;
  readonly recallBps: number;
}

export interface SearcherPreentryAbstentionInput {
  readonly edgeReportPath: string;
  readonly executionReportPath: string;
  readonly outputPath?: string;
  readonly generatedAt?: number;
  readonly targetAddress?: string;
  readonly expectedEpisodeCount?: number;
  readonly embargoBlocks?: number;
  readonly bootstrapIterations?: number;
  readonly preregistrationPath?: string;
}

/** Exploratory actor-outcome analysis. The resulting score is not a trading or wallet-following signal. */
export function analyzeSearcherPreentryAbstention(input: SearcherPreentryAbstentionInput): Record<string, unknown> {
  const edgePath = resolve(input.edgeReportPath);
  const executionPath = resolve(input.executionReportPath);
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  const preregistrationPath = input.preregistrationPath === undefined ? undefined : resolve(input.preregistrationPath);
  const sourcePaths = preregistrationPath === undefined ? [edgePath, executionPath] : [edgePath, executionPath, preregistrationPath];
  for (const path of sourcePaths) if (!existsSync(path)) throw new Error(`Missing source artifact ${path}`);
  rejectAliases(sourcePaths, "Pre-entry abstention sources must be distinct artifacts");
  if (outputPath !== undefined && sourcePaths.some((path) => sameFile(path, outputPath))) {
    throw new Error("Pre-entry abstention output may not overwrite a source artifact");
  }
  const targetAddress = address(input.targetAddress ?? PREENTRY_HYPOTHESIS_ADDRESS, "targetAddress").toLowerCase();
  const expectedEpisodeCount = input.expectedEpisodeCount
    ?? (targetAddress === PREENTRY_HYPOTHESIS_ADDRESS ? EXPECTED_PRODUCTION_EPISODES : undefined);
  if (expectedEpisodeCount !== undefined) safeInteger(expectedEpisodeCount, "expectedEpisodeCount", 1);
  const embargoBlocks = safeInteger(input.embargoBlocks ?? DEFAULT_EMBARGO_BLOCKS, "embargoBlocks", 0);
  const bootstrapIterations = safeInteger(input.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS, "bootstrapIterations", 1);
  const generatedAt = safeInteger(input.generatedAt ?? Date.now(), "generatedAt", 0);
  const sourceBytes = new Map(sourcePaths.map((path) => [path, readFileSync(path)]));
  const sourceIdentities = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const sourceDigests = new Map(sourcePaths.map((path) => [path, digest(sourceBytes.get(path)!)]));
  const edge = parseEdgeEpisodes(sourceBytes.get(edgePath)!, edgePath, targetAddress);
  const execution = parseExecutionEpisodes(sourceBytes.get(executionPath)!, executionPath, targetAddress);
  const preregistration = preregistrationPath === undefined ? null : validatePreregistration(
    sourceBytes.get(preregistrationPath)!, preregistrationPath, {
      targetAddress, expectedEpisodeCount, embargoBlocks, bootstrapIterations,
      edgePath, executionPath,
      edgeSha256: sourceDigests.get(edgePath)!, executionSha256: sourceDigests.get(executionPath)!,
    },
  );
  if (preregistration !== null) {
    rejectAliases([...sourcePaths, preregistration.analyzerSourcePath], "Pre-entry abstention sources must be distinct artifacts");
    if (outputPath !== undefined && sameFile(outputPath, preregistration.analyzerSourcePath)) {
      throw new Error("Pre-entry abstention output may not overwrite a source artifact");
    }
  }
  if (expectedEpisodeCount !== undefined && edge.length !== expectedEpisodeCount) {
    throw new Error(`Expected ${expectedEpisodeCount} target episodes, found ${edge.length}`);
  }
  const executionById = uniqueById(execution, "execution");
  const edgeById = uniqueById(edge, "edge");
  const missing = [...edgeById.keys()].filter((episodeId) => !executionById.has(episodeId));
  const extra = [...executionById.keys()].filter((episodeId) => !edgeById.has(episodeId));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`Target episode join mismatch: ${missing.length} missing execution and ${extra.length} extra execution episodes`);
  }
  for (const source of edge) assertEpisodeIdentity(source, executionById.get(source.episodeId)!);

  const split = splitChronologicalUnseenTokens(edge, embargoBlocks);
  const splitById = new Map<string, Split>([
    ...split.trainEpisodeIds.map((episodeId): [string, Split] => [episodeId, "train"]),
    ...split.validationEpisodeIds.map((episodeId): [string, Split] => [episodeId, "validation"]),
    ...split.testEpisodeIds.map((episodeId): [string, Split] => [episodeId, "test"]),
  ]);
  const rows: Row[] = edge.flatMap((source) => {
    const rowSplit = splitById.get(source.episodeId);
    if (rowSplit === undefined) return [];
    const result = executionById.get(source.episodeId)!;
    return [{
      ...source,
      execution: result,
      features: {
        logPoolAge: Math.log1p(source.blocksSincePoolCreation),
        logPriorSwaps: Math.log1p(source.priorSwaps),
        buyShare: source.priorSwaps === 0 ? 0 : source.priorBuys / source.priorSwaps,
        logRecipients: Math.log1p(source.priorUniqueRecipients),
        logSameBlockPriorSwaps: Math.log1p(source.sameBlockPriorSwaps),
      },
      target: result.profitable && result.pricePathClass === "averaging_up"
        && result.continuationClass !== "mechanical_no_external_flow",
      split: rowSplit,
    }];
  }).sort(orderRows);
  const train = rows.filter((row) => row.split === "train");
  const validation = rows.filter((row) => row.split === "validation");
  const test = rows.filter((row) => row.split === "test");
  for (const [name, values] of [["train", train], ["validation", validation], ["test", test]] as const) {
    if (values.length === 0) throw new Error(`${name} split is empty after embargo and unseen-token filtering`);
    const targets = values.filter((row) => row.target).length;
    if (targets === 0 || targets === values.length) throw new Error(`${name} split requires both target and non-target episodes`);
  }

  const scaling = Object.fromEntries(FEATURES.map((feature) => {
    const values = train.map((row) => row.features[feature]);
    const mean = average(values);
    const scale = Math.sqrt(average(values.map((item) => (item - mean) ** 2))) || 1;
    const auc = auroc(train.map((row) => ({ score: row.features[feature], target: row.target })));
    return [feature, { mean, scale, trainAuc: auc, direction: auc >= 0.5 ? 1 : -1, weight: Math.abs(auc - 0.5) }];
  })) as Record<Feature, { mean: number; scale: number; trainAuc: number; direction: number; weight: number }>;
  const totalWeight = FEATURES.reduce((sum, feature) => sum + scaling[feature].weight, 0) || 1;
  const score = (row: Row): number => FEATURES.reduce((sum, feature) => {
    const spec = scaling[feature];
    return sum + (row.features[feature] - spec.mean) / spec.scale * spec.direction * spec.weight / totalWeight;
  }, 0);
  const candidates = CANDIDATE_FRACTIONS.map((fraction) => {
    const threshold = quantile(train.map(score), 1 - fraction);
    return { fraction, threshold, validation: classification(validation, score, threshold) };
  });
  const chosen = [...candidates].sort((left, right) =>
    right.validation.precisionLiftBps - left.validation.precisionLiftBps
    || right.validation.recallBps - left.validation.recallBps
    || left.fraction - right.fraction)[0]!;
  const chosenClassifications = {
    train: classification(train, score, chosen.threshold),
    validation: chosen.validation,
    test: classification(test, score, chosen.threshold),
  };
  const uncertainty = {
    validation: clusteredPrecisionLiftBootstrap(validation, score, chosen.threshold, bootstrapIterations, `${BOOTSTRAP_SEED}:validation`),
    test: clusteredPrecisionLiftBootstrap(test, score, chosen.threshold, bootstrapIterations, `${BOOTSTRAP_SEED}:test`),
  };
  const selectedRows = {
    train: train.filter((row) => score(row) >= chosen.threshold),
    validation: validation.filter((row) => score(row) >= chosen.threshold),
    test: test.filter((row) => score(row) >= chosen.threshold),
  };
  const outcomeEvidence = {
    baseline: { train: outcomeSummary(train), validation: outcomeSummary(validation), test: outcomeSummary(test) },
    selected: {
      train: chronologicalOutcomeSummary(selectedRows.train),
      validation: chronologicalOutcomeSummary(selectedRows.validation),
      test: chronologicalOutcomeSummary(selectedRows.test),
    },
  };
  const testOutcome = outcomeEvidence.selected.test;
  const gateChecks = {
    validationPrecisionLiftPositive: chosenClassifications.validation.precisionLiftBps > GATE_REQUIREMENTS.validationPrecisionLiftBpsExclusiveMinimum,
    validationClusterBootstrapLowerPositive: (uncertainty.validation.lowerBps ?? Number.NEGATIVE_INFINITY) > GATE_REQUIREMENTS.validationClusterBootstrap95LowerBpsExclusiveMinimum,
    testScoreAucAtLeast055: auroc(test.map((row) => ({ score: score(row), target: row.target }))) >= GATE_REQUIREMENTS.testScoreAucMinimum,
    testSelectedAtLeast100: chosenClassifications.test.selected >= GATE_REQUIREMENTS.testSelectedEpisodesMinimum,
    testHitsAtLeast20: chosenClassifications.test.hits >= GATE_REQUIREMENTS.testTargetHitsMinimum,
    testPrecisionLiftAtLeast500Bps: chosenClassifications.test.precisionLiftBps >= GATE_REQUIREMENTS.testPrecisionLiftBpsMinimum,
    testClusterBootstrapLowerPositive: (uncertainty.test.lowerBps ?? Number.NEGATIVE_INFINITY) > GATE_REQUIREMENTS.testClusterBootstrap95LowerBpsExclusiveMinimum,
    testSelectedCapitalReturnPositive: positive(testOutcome.all.capitalReturnBps),
    testSelectedMedianReturnPositive: positive(testOutcome.all.medianReturnBps),
    testSelectedLeaveBestFivePositive: positive(testOutcome.all.leaveBestFiveCapitalReturnBps),
    testSelectedEarlyAndLateCapitalReturnPositive: positive(testOutcome.early.capitalReturnBps) && positive(testOutcome.late.capitalReturnBps),
    testSelectedEarlyAndLateMedianReturnPositive: positive(testOutcome.early.medianReturnBps) && positive(testOutcome.late.medianReturnBps),
  };
  const eligibleForActorFreeControlValidation = preregistration !== null && Object.values(gateChecks).every(Boolean);

  const report = {
    schemaVersion: 2,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    eligibleForActorFreeControlValidation,
    source: {
      edgeReportPath: edgePath,
      edgeReportSha256: sourceDigests.get(edgePath),
      executionReportPath: executionPath,
      executionReportSha256: sourceDigests.get(executionPath),
      hypothesisAddress: targetAddress,
      preregistrationPath: preregistrationPath ?? null,
      preregistrationSha256: preregistrationPath === undefined ? null : sourceDigests.get(preregistrationPath),
      analyzerSourcePath: preregistration?.analyzerSourcePath ?? null,
      analyzerSourceSha256: preregistration?.analyzerSourceSha256 ?? null,
    },
    methodology: {
      purpose: "Use one observed actor's inventory outcomes only to generate an actor-free pre-entry abstention hypothesis; never emit a wallet-following signal.",
      target: TARGET_LABEL,
      causalFeatures: FEATURES,
      forbiddenLiveInputs: ["actor identity", "actor transaction priority", "later actor transactions", "episode return", "future pool state"],
      split: `Episode-time 50/25/25 cutoffs, ${embargoBlocks}-block gaps, and exclusion of every token seen in an earlier split. Later repeats of earlier tokens are discarded rather than moved backward in time.`,
      model: `${MODEL_SPECIFICATION}. Test is read once.`,
      uncertainty: `Deterministic ${bootstrapIterations}-iteration percentile bootstrap resampling whole token clusters with replacement.`,
      interpretation: "Passing this exploratory gate only permits actor-free skipped-pool control construction and exact fixed-notional replay. It is not evidence of tradable profitability.",
    },
    summary: {
      sourceEpisodes: edge.length,
      analyzedEpisodes: rows.length,
      excludedByEmbargo: split.excludedByEmbargo,
      excludedSeenToken: split.excludedSeenToken,
      splitEpisodes: { train: train.length, validation: validation.length, test: test.length },
      splitTokens: { train: tokenCount(train), validation: tokenCount(validation), test: tokenCount(test) },
      developmentCutoffBlock: split.developmentCutoffBlock,
      validationCutoffBlock: split.validationCutoffBlock,
      targetEpisodes: rows.filter((row) => row.target).length,
      laterPublicPyramids: rows.filter((row) => row.execution.pricePathClass === "averaging_up"
        && row.execution.continuationClass !== "mechanical_no_external_flow").length,
      oneBuyEpisodes: rows.filter((row) => row.execution.continuationClass === "one_buy").length,
      averagingDownEpisodes: rows.filter((row) => row.execution.pricePathClass === "averaging_down").length,
    },
    splitAudit: {
      trainEpisodeIdsSha256: digestStrings(split.trainEpisodeIds),
      validationEpisodeIdsSha256: digestStrings(split.validationEpisodeIds),
      testEpisodeIdsSha256: digestStrings(split.testEpisodeIds),
    },
    featureEvidence: Object.fromEntries(FEATURES.map((feature) => [feature, {
      trainAuc: directionalAuc(train, feature, scaling[feature].direction),
      validationAuc: directionalAuc(validation, feature, scaling[feature].direction),
      testAuc: directionalAuc(test, feature, scaling[feature].direction),
      direction: scaling[feature].direction,
      weight: scaling[feature].weight,
    }])),
    scoreAuc: {
      train: auroc(train.map((row) => ({ score: score(row), target: row.target }))),
      validation: auroc(validation.map((row) => ({ score: score(row), target: row.target }))),
      test: auroc(test.map((row) => ({ score: score(row), target: row.target }))),
    },
    thresholdCandidates: candidates,
    chosen: {
      fraction: chosen.fraction,
      threshold: chosen.threshold,
      classification: chosenClassifications,
      clusteredPrecisionLiftBootstrap95: uncertainty,
      actorOutcomeEvidence: outcomeEvidence,
    },
    actorFreeControlValidationGate: {
      preregisteredBeforeProductionTestRead: preregistration !== null,
      requirements: {
        validationPrecisionLiftBps: "> 0",
        validationClusterBootstrap95LowerBps: "> 0",
        testScoreAuc: ">= 0.55",
        testSelectedEpisodes: ">= 100",
        testTargetHits: ">= 20",
        testPrecisionLiftBps: ">= 500",
        testClusterBootstrap95LowerBps: "> 0",
        testSelectedActorReturns: "capital, median, leave-best-five, and early/late capital and median returns all > 0",
      },
      checks: gateChecks,
      passed: eligibleForActorFreeControlValidation,
    },
  };
  assertSourcesStable(sourcePaths, sourceIdentities, sourceDigests);
  if (preregistration !== null && (statIdentity(preregistration.analyzerSourcePath) !== preregistration.analyzerSourceIdentity
    || digest(readFileSync(preregistration.analyzerSourcePath)) !== preregistration.analyzerSourceSha256)) {
    throw new Error(`Analyzer source changed during pre-entry abstention analysis: ${preregistration.analyzerSourcePath}`);
  }
  if (outputPath !== undefined) writeJsonAtomic(outputPath, report);
  return report;
}

/** Creates chronological splits without allowing a token to occur in more than one split. */
export function splitChronologicalUnseenTokens(
  source: readonly ChronologicalSplitInput[], embargoBlocks = DEFAULT_EMBARGO_BLOCKS,
): ChronologicalSplitResult {
  safeInteger(embargoBlocks, "embargoBlocks", 0);
  const rows = [...source].sort((left, right) => left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId));
  if (rows.length < 4) throw new RangeError("At least four episodes are required for chronological splitting");
  rows.forEach((row, index) => {
    nonemptyString(row.episodeId, `episodes[${index}].episodeId`);
    address(row.tokenAddress, `episodes[${index}].tokenAddress`);
    safeInteger(row.openedBlock, `episodes[${index}].openedBlock`, 0);
  });
  const developmentCutoffBlock = rows[Math.max(0, Math.floor(rows.length * 0.5) - 1)]!.openedBlock;
  const validationCutoffBlock = rows[Math.max(0, Math.floor(rows.length * 0.75) - 1)]!.openedBlock;
  const train = rows.filter((row) => row.openedBlock <= developmentCutoffBlock);
  const trainTokens = new Set(train.map((row) => row.tokenAddress.toLowerCase()));
  const validationCandidates = rows.filter((row) => row.openedBlock > developmentCutoffBlock && row.openedBlock <= validationCutoffBlock);
  const validation = validationCandidates.filter((row) =>
    row.openedBlock > developmentCutoffBlock + embargoBlocks && !trainTokens.has(row.tokenAddress.toLowerCase()));
  const priorTokens = new Set([...trainTokens, ...validation.map((row) => row.tokenAddress.toLowerCase())]);
  const testCandidates = rows.filter((row) => row.openedBlock > validationCutoffBlock);
  const test = testCandidates.filter((row) =>
    row.openedBlock > validationCutoffBlock + embargoBlocks && !priorTokens.has(row.tokenAddress.toLowerCase()));
  const excludedByEmbargo = validationCandidates.filter((row) => row.openedBlock <= developmentCutoffBlock + embargoBlocks).length
    + testCandidates.filter((row) => row.openedBlock <= validationCutoffBlock + embargoBlocks).length;
  const excludedSeenToken = validationCandidates.filter((row) =>
    row.openedBlock > developmentCutoffBlock + embargoBlocks && trainTokens.has(row.tokenAddress.toLowerCase())).length
    + testCandidates.filter((row) =>
      row.openedBlock > validationCutoffBlock + embargoBlocks && priorTokens.has(row.tokenAddress.toLowerCase())).length;
  return {
    developmentCutoffBlock,
    validationCutoffBlock,
    trainEpisodeIds: train.map((row) => row.episodeId),
    validationEpisodeIds: validation.map((row) => row.episodeId),
    testEpisodeIds: test.map((row) => row.episodeId),
    excludedByEmbargo,
    excludedSeenToken,
  };
}

function parseEdgeEpisodes(bytes: Buffer, path: string, targetAddress: string): EdgeEpisode[] {
  const root = record(parseJson(bytes, path), path);
  if (root.schemaVersion !== 2 || !Array.isArray(root.episodes)) throw new Error(`Edge source schema mismatch: ${path}`);
  return root.episodes.flatMap((value, index) => {
    const row = record(value, `edge.episodes[${index}]`);
    const rowAddress = address(row.address, `edge.episodes[${index}].address`);
    if (rowAddress.toLowerCase() !== targetAddress) return [];
    const priorSwaps = safeInteger(row.priorSwaps, `edge.episodes[${index}].priorSwaps`, 0);
    const priorBuys = safeInteger(row.priorBuys, `edge.episodes[${index}].priorBuys`, 0);
    const priorSells = safeInteger(row.priorSells, `edge.episodes[${index}].priorSells`, 0);
    if (priorBuys + priorSells > priorSwaps) throw new Error(`edge.episodes[${index}] buy/sell counts exceed prior swaps`);
    return [{
      episodeId: nonemptyString(row.episodeId, `edge.episodes[${index}].episodeId`),
      address: rowAddress,
      tokenAddress: address(row.tokenAddress, `edge.episodes[${index}].tokenAddress`),
      openedBlock: safeInteger(row.openedBlock, `edge.episodes[${index}].openedBlock`, 0),
      blocksSincePoolCreation: safeInteger(row.blocksSincePoolCreation, `edge.episodes[${index}].blocksSincePoolCreation`, 0),
      priorSwaps,
      priorBuys,
      priorSells,
      priorUniqueRecipients: safeInteger(row.priorUniqueRecipients, `edge.episodes[${index}].priorUniqueRecipients`, 0),
      sameBlockPriorSwaps: safeInteger(row.sameBlockPriorSwaps, `edge.episodes[${index}].sameBlockPriorSwaps`, 0),
      profitable: booleanValue(row.profitable, `edge.episodes[${index}].profitable`),
      netPnlRaw: integerString(row.netPnlRaw, `edge.episodes[${index}].netPnlRaw`),
      netReturnBps: safeInteger(row.netReturnBps, `edge.episodes[${index}].netReturnBps`, Number.MIN_SAFE_INTEGER),
    }];
  });
}

function parseExecutionEpisodes(bytes: Buffer, path: string, targetAddress: string): ExecutionEpisode[] {
  const root = record(parseJson(bytes, path), path);
  if (root.schemaVersion !== 1 || !Array.isArray(root.episodes)) throw new Error(`Execution source schema mismatch: ${path}`);
  const continuations = new Set(["one_buy", "mechanical_no_external_flow", "externally_confirmed_every_add", "mixed_external_flow"]);
  const paths = new Set(["one_buy", "averaging_up", "approximately_flat", "averaging_down"]);
  return root.episodes.flatMap((value, index) => {
    const row = record(value, `execution.episodes[${index}]`);
    const rowAddress = address(row.address, `execution.episodes[${index}].address`);
    if (rowAddress.toLowerCase() !== targetAddress) return [];
    const continuationClass = nonemptyString(row.continuationClass, `execution.episodes[${index}].continuationClass`);
    const pricePathClass = nonemptyString(row.pricePathClass, `execution.episodes[${index}].pricePathClass`);
    if (!continuations.has(continuationClass) || !paths.has(pricePathClass)) throw new Error(`execution.episodes[${index}] has an invalid class`);
    const capitalRaw = integerString(row.capitalRaw, `execution.episodes[${index}].capitalRaw`);
    if (BigInt(capitalRaw) <= 0n) throw new Error(`execution.episodes[${index}].capitalRaw must be positive`);
    return [{
      episodeId: nonemptyString(row.episodeId, `execution.episodes[${index}].episodeId`),
      address: rowAddress,
      tokenAddress: address(row.tokenAddress, `execution.episodes[${index}].tokenAddress`),
      openedBlock: safeInteger(row.openedBlock, `execution.episodes[${index}].openedBlock`, 0),
      continuationClass: continuationClass as ExecutionEpisode["continuationClass"],
      pricePathClass: pricePathClass as ExecutionEpisode["pricePathClass"],
      profitable: booleanValue(row.profitable, `execution.episodes[${index}].profitable`),
      capitalRaw,
      netPnlRaw: integerString(row.netPnlRaw, `execution.episodes[${index}].netPnlRaw`),
      netReturnBps: safeInteger(row.netReturnBps, `execution.episodes[${index}].netReturnBps`, Number.MIN_SAFE_INTEGER),
    }];
  });
}

interface ValidatedPreregistration {
  readonly analyzerSourcePath: string;
  readonly analyzerSourceSha256: string;
  readonly analyzerSourceIdentity: string;
}

function validatePreregistration(
  bytes: Buffer,
  path: string,
  expected: {
    readonly targetAddress: string;
    readonly expectedEpisodeCount: number | undefined;
    readonly embargoBlocks: number;
    readonly bootstrapIterations: number;
    readonly edgePath: string;
    readonly executionPath: string;
    readonly edgeSha256: string;
    readonly executionSha256: string;
  },
): ValidatedPreregistration {
  const root = record(parseJson(bytes, path), path);
  if (root.schemaVersion !== 1 || root.developmentOnly !== true) throw new Error(`Invalid pre-entry abstention preregistration: ${path}`);
  const edge = record(root.edgeReport, `${path}.edgeReport`);
  const execution = record(root.executionReport, `${path}.executionReport`);
  const analyzer = record(root.analyzerSource, `${path}.analyzerSource`);
  const configuredFeatures = Array.isArray(root.features) ? root.features : [];
  const configuredFractions = Array.isArray(root.candidateFractions) ? root.candidateFractions : [];
  const configuredGate = record(root.actorFreeControlValidationGate, `${path}.actorFreeControlValidationGate`);
  const analyzerSourcePath = resolve(nonemptyString(analyzer.path, `${path}.analyzerSource.path`));
  const analyzerSourceSha256 = sha256Digest(analyzer.sha256, `${path}.analyzerSource.sha256`);
  const matches = address(root.targetAddress, `${path}.targetAddress`).toLowerCase() === expected.targetAddress
    && root.expectedEpisodeCount === expected.expectedEpisodeCount
    && root.embargoBlocks === expected.embargoBlocks
    && root.bootstrapIterations === expected.bootstrapIterations
    && root.bootstrapSeed === BOOTSTRAP_SEED
    && root.targetLabel === TARGET_LABEL
    && root.modelSpecification === MODEL_SPECIFICATION
    && JSON.stringify(configuredFeatures) === JSON.stringify(FEATURES)
    && JSON.stringify(configuredFractions) === JSON.stringify(CANDIDATE_FRACTIONS)
    && JSON.stringify(configuredGate) === JSON.stringify(GATE_REQUIREMENTS)
    && resolve(nonemptyString(edge.path, `${path}.edgeReport.path`)) === expected.edgePath
    && resolve(nonemptyString(execution.path, `${path}.executionReport.path`)) === expected.executionPath
    && edge.sha256 === expected.edgeSha256
    && execution.sha256 === expected.executionSha256;
  if (!matches) throw new Error(`Pre-entry abstention preregistration does not match runtime inputs: ${path}`);
  if (!existsSync(analyzerSourcePath)) throw new Error(`Missing preregistered analyzer source ${analyzerSourcePath}`);
  const analyzerBytes = readFileSync(analyzerSourcePath);
  if (digest(analyzerBytes) !== analyzerSourceSha256) throw new Error(`Preregistered analyzer source digest mismatch: ${analyzerSourcePath}`);
  return { analyzerSourcePath, analyzerSourceSha256, analyzerSourceIdentity: statIdentity(analyzerSourcePath) };
}

function uniqueById<T extends { readonly episodeId: string }>(rows: readonly T[], source: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const row of rows) {
    if (result.has(row.episodeId)) throw new Error(`Duplicate ${source} episode ${row.episodeId}`);
    result.set(row.episodeId, row);
  }
  return result;
}

function assertEpisodeIdentity(edge: EdgeEpisode, execution: ExecutionEpisode): void {
  if (edge.address.toLowerCase() !== execution.address.toLowerCase()
    || edge.tokenAddress.toLowerCase() !== execution.tokenAddress.toLowerCase()
    || edge.openedBlock !== execution.openedBlock
    || edge.profitable !== execution.profitable
    || edge.netPnlRaw !== execution.netPnlRaw
    || edge.netReturnBps !== execution.netReturnBps) {
    throw new Error(`Joined episode identity or outcome mismatch: ${edge.episodeId}`);
  }
}

function classification(rows: readonly Row[], score: (row: Row) => number, threshold: number): Classification {
  const selected = rows.filter((row) => score(row) >= threshold);
  const targets = rows.filter((row) => row.target).length;
  const hits = selected.filter((row) => row.target).length;
  const base = rows.length === 0 ? 0 : targets / rows.length;
  const precision = selected.length === 0 ? 0 : hits / selected.length;
  return {
    episodes: rows.length,
    selected: selected.length,
    targets,
    hits,
    baseRateBps: Math.round(base * 10_000),
    precisionBps: Math.round(precision * 10_000),
    precisionLiftBps: Math.round((precision - base) * 10_000),
    recallBps: targets === 0 ? 0 : Math.round(hits / targets * 10_000),
  };
}

function clusteredPrecisionLiftBootstrap(
  rows: readonly Row[], score: (row: Row) => number, threshold: number, iterations: number, seed: string,
): { readonly iterations: number; readonly lowerBps: number | null; readonly medianBps: number | null; readonly upperBps: number | null } {
  const byToken = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row.tokenAddress.toLowerCase();
    const group = byToken.get(key) ?? [];
    group.push(row);
    byToken.set(key, group);
  }
  const groups = [...byToken.values()];
  const random = makeRandom(hashSeed(seed));
  const lifts: number[] = [];
  for (let iteration = 0; iteration < iterations && groups.length > 0; iteration += 1) {
    const sample: Row[] = [];
    for (let index = 0; index < groups.length; index += 1) sample.push(...groups[Math.floor(random() * groups.length)]!);
    const result = classification(sample, score, threshold);
    if (result.selected > 0) lifts.push(result.precisionLiftBps);
  }
  return {
    iterations,
    lowerBps: percentile(lifts, 0.025),
    medianBps: percentile(lifts, 0.5),
    upperBps: percentile(lifts, 0.975),
  };
}

function chronologicalOutcomeSummary(rows: readonly Row[]): {
  readonly all: ReturnSummary; readonly early: ReturnSummary; readonly late: ReturnSummary;
} {
  const sorted = [...rows].sort(orderRows);
  const midpoint = Math.floor(sorted.length / 2);
  return { all: outcomeSummary(sorted), early: outcomeSummary(sorted.slice(0, midpoint)), late: outcomeSummary(sorted.slice(midpoint)) };
}

interface ReturnSummary {
  readonly episodes: number;
  readonly capitalReturnBps: number | null;
  readonly medianReturnBps: number | null;
  readonly leaveBestFiveCapitalReturnBps: number | null;
}

function outcomeSummary(rows: readonly Row[]): ReturnSummary {
  if (rows.length === 0) return { episodes: 0, capitalReturnBps: null, medianReturnBps: null, leaveBestFiveCapitalReturnBps: null };
  const capital = rows.reduce((sum, row) => sum + BigInt(row.execution.capitalRaw), 0n);
  const pnl = rows.reduce((sum, row) => sum + BigInt(row.execution.netPnlRaw), 0n);
  const sorted = [...rows].sort((left, right) => {
    const difference = BigInt(left.execution.netPnlRaw) - BigInt(right.execution.netPnlRaw);
    return difference === 0n ? left.episodeId.localeCompare(right.episodeId) : difference < 0n ? -1 : 1;
  });
  const trimmed = sorted.length > 5 ? sorted.slice(0, -5) : [];
  const trimmedCapital = trimmed.reduce((sum, row) => sum + BigInt(row.execution.capitalRaw), 0n);
  const trimmedPnl = trimmed.reduce((sum, row) => sum + BigInt(row.execution.netPnlRaw), 0n);
  return {
    episodes: rows.length,
    capitalReturnBps: capital === 0n ? null : Number(pnl * 10_000n / capital),
    medianReturnBps: median(rows.map((row) => row.execution.netReturnBps)),
    leaveBestFiveCapitalReturnBps: trimmedCapital === 0n ? null : Number(trimmedPnl * 10_000n / trimmedCapital),
  };
}

function directionalAuc(rows: readonly Row[], feature: Feature, direction: number): number {
  return auroc(rows.map((row) => ({ score: row.features[feature] * direction, target: row.target })));
}

function auroc(rows: readonly { readonly score: number; readonly target: boolean }[]): number {
  const positives = rows.filter((row) => row.target).length;
  const negatives = rows.length - positives;
  if (positives === 0 || negatives === 0) return 0.5;
  const sorted = [...rows].sort((left, right) => left.score - right.score);
  let rankSum = 0;
  let index = 0;
  while (index < sorted.length) {
    let end = index + 1;
    while (end < sorted.length && sorted[end]!.score === sorted[index]!.score) end += 1;
    const averageRank = (index + 1 + end) / 2;
    for (let cursor = index; cursor < end; cursor += 1) if (sorted[cursor]!.target) rankSum += averageRank;
    index = end;
  }
  return (rankSum - positives * (positives + 1) / 2) / (positives * negatives);
}

function quantile(values: readonly number[], probability: number): number {
  if (values.length === 0) throw new RangeError("Cannot take a quantile of an empty array");
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(probability * (sorted.length - 1))))]!;
}

function percentile(values: readonly number[], probability: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(probability * (sorted.length - 1))))]!;
}

function average(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("Cannot average an empty array");
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function tokenCount(rows: readonly Row[]): number { return new Set(rows.map((row) => row.tokenAddress.toLowerCase())).size; }
function orderRows(left: Row, right: Row): number { return left.openedBlock - right.openedBlock || left.episodeId.localeCompare(right.episodeId); }
function positive(value: number | null): boolean { return value !== null && value > 0; }

function makeRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

function hashSeed(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function parseJson(bytes: Buffer, field: string): unknown {
  try { return JSON.parse(bytes.toString("utf8")) as unknown; }
  catch (error) { throw new Error(`Cannot parse ${field}: ${String(error)}`); }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be nonempty`);
  return value;
}

function address(value: unknown, field: string): string {
  const result = nonemptyString(value, field);
  if (!/^0x[0-9a-f]{40}$/iu.test(result)) throw new Error(`${field} must be a 20-byte hex address`);
  return result;
}

function integerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^-?\d+$/u.test(value)) throw new Error(`${field} must be an integer string`);
  return value;
}

function sha256Digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be boolean`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}

function digest(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function digestStrings(values: readonly string[]): string { return digest(Buffer.from([...values].sort().join("\n"))); }
function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const a = statSync(left); const b = statSync(right);
  return (a.dev === b.dev && a.ino === b.ino) || realpathSync(left) === realpathSync(right);
}

function rejectAliases(paths: readonly string[], message: string): void {
  for (let left = 0; left < paths.length; left += 1) {
    for (let right = left + 1; right < paths.length; right += 1) if (sameFile(paths[left]!, paths[right]!)) throw new Error(message);
  }
}

function assertSourcesStable(
  paths: readonly string[], identities: ReadonlyMap<string, string>, digests: ReadonlyMap<string, string>,
): void {
  for (const path of paths) {
    if (statIdentity(path) !== identities.get(path) || digest(readFileSync(path)) !== digests.get(path)) {
      throw new Error(`Source artifact changed during pre-entry abstention analysis: ${path}`);
    }
  }
}

export function main(): void {
  const edgeReportPath = process.argv[2] ?? "data/research/searcher-edge-analysis.json";
  const executionReportPath = process.argv[3] ?? "data/research/searcher-execution-mechanisms-v1.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-preentry-abstention-v1.json";
  const preregistrationPath = process.argv[5] ?? "config/searcher-preentry-abstention-development-v1.json";
  const report = analyzeSearcherPreentryAbstention({ edgeReportPath, executionReportPath, outputPath, preregistrationPath });
  process.stdout.write(`${JSON.stringify({
    summary: report.summary,
    scoreAuc: report.scoreAuc,
    chosen: report.chosen,
    actorFreeControlValidationGate: report.actorFreeControlValidationGate,
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
