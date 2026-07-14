import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";

export const PUBLIC_RANKER_FEATURES = [
  "logPoolAgeBlocks",
  "logPriorSwaps",
  "buyShare",
  "logRecencyBlocks",
  "logDistinctPriorRecipients",
] as const;

export type PublicRankerFeature = typeof PUBLIC_RANKER_FEATURES[number];

const FEATURE_SUBSETS = [
  {
    id: "all_public",
    features: PUBLIC_RANKER_FEATURES,
  },
  {
    id: "age_flow",
    features: ["logPoolAgeBlocks", "logPriorSwaps", "buyShare", "logRecencyBlocks"],
  },
  {
    id: "flow_attention",
    features: ["logPriorSwaps", "buyShare", "logDistinctPriorRecipients"],
  },
  {
    id: "timing_activity",
    features: ["logPoolAgeBlocks", "logPriorSwaps", "logRecencyBlocks"],
  },
] as const satisfies readonly FeatureSubset[];

const L2_GRID = [0.01, 0.1, 1, 10] as const;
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
  "selected_label",
] as const;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;

export interface PublicRankerFeatureInput {
  readonly poolAgeBlocks: number;
  readonly priorSwaps: number;
  readonly buyShareBps: number;
  readonly recencyBlocks: number;
  readonly distinctPriorRecipients: number;
}

export interface PublicRankerScoringModel {
  readonly features: readonly PublicRankerFeature[];
  readonly means: Readonly<Record<PublicRankerFeature, number>>;
  readonly scales: Readonly<Record<PublicRankerFeature, number>>;
  readonly coefficients: Readonly<Record<PublicRankerFeature, number>>;
  readonly intercept: 0;
}

export interface RankerMetrics {
  readonly epochs: number;
  readonly top1Accuracy: number;
  readonly meanReciprocalRank: number;
}

export interface RankerCandidateSummary {
  readonly subsetId: string;
  readonly features: readonly PublicRankerFeature[];
  readonly l2: number;
  readonly validation: RankerMetrics;
}

export interface SearcherPublicRankerReport {
  readonly schemaVersion: 1;
  readonly modelKind: "event_balanced_linear_conditional_choice_softmax";
  readonly source: {
    readonly sqliteSha256: string;
    readonly walSha256: string | null;
    readonly fullSnapshotSha256: string;
    readonly buildSchemaVersion: 1;
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
    readonly stabilityCheck: "file_identity_and_sqlite_data_version_before_after";
  };
  readonly methodology: {
    readonly objective: string;
    readonly features: string;
    readonly split: string;
    readonly standardization: string;
    readonly tuning: string;
    readonly refit: string;
    readonly tieBreak: string;
  };
  readonly counts: {
    readonly developmentEpochs: number;
    readonly choiceSetMembers: number;
    readonly selectedMembers: number;
    readonly trainEpochs: number;
    readonly validationEpochs: number;
  };
  readonly split: {
    readonly trainFraction: 0.7;
    readonly trainFirstBlock: number;
    readonly trainLastBlock: number;
    readonly validationFirstBlock: number;
    readonly validationLastBlock: number;
    readonly ordering: "decision_block_then_epoch_id";
  };
  readonly tuning: {
    readonly l2Grid: readonly number[];
    readonly featureSubsets: readonly FeatureSubset[];
    readonly candidateCount: number;
    readonly selected: {
      readonly subsetId: string;
      readonly features: readonly PublicRankerFeature[];
      readonly l2: number;
    };
  };
  readonly metrics: {
    readonly train: RankerMetrics;
    readonly validation: RankerMetrics;
    readonly refitDevelopment: RankerMetrics;
  };
  readonly model: PublicRankerScoringModel;
  readonly limitations: readonly string[];
}

export interface TrainSearcherPublicRankerInput {
  readonly sourceDatabasePath: string;
  readonly outputPath: string;
}

interface FeatureSubset {
  readonly id: string;
  readonly features: readonly PublicRankerFeature[];
}

interface MemberRow {
  readonly epoch_id: string;
  readonly decision_block: number;
  readonly pool_address: string;
  readonly token_address: string;
  readonly pool_age_blocks: number;
  readonly prior_swaps: number;
  readonly buy_share_bps: number;
  readonly recency_blocks: number;
  readonly distinct_prior_recipients: number;
  readonly selected_label: number;
}

interface ChoiceMember {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly selected: boolean;
  readonly values: Readonly<Record<PublicRankerFeature, number>>;
}

interface ChoiceEpoch {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly members: readonly ChoiceMember[];
}

interface SourceSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
  readonly identity: string;
  readonly walIdentity: string | null;
}

interface Standardization {
  readonly means: Readonly<Record<PublicRankerFeature, number>>;
  readonly scales: Readonly<Record<PublicRankerFeature, number>>;
}

interface FittedCandidate extends RankerCandidateSummary {
  readonly coefficients: readonly number[];
  readonly train: RankerMetrics;
}

/** Trains and atomically freezes a public-feature-only development ranker. */
export function trainSearcherPublicRanker(
  input: TrainSearcherPublicRankerInput,
): SearcherPublicRankerReport {
  const sourcePath = resolve(input.sourceDatabasePath);
  const outputPath = resolve(input.outputPath);
  assertOutputDoesNotAliasSource(sourcePath, outputPath);
  const snapshot = snapshotSource(sourcePath);
  const database = new DatabaseSync(sourcePath, { readOnly: true });
  let report: SearcherPublicRankerReport;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    validateSourceSchema(database);
    const dataVersion = sqliteDataVersion(database);
    const metadata = readAndValidateBuildMetadata(database);
    const epochs = loadEpochs(database);
    validateMetadataCounts(metadata, epochs);
    const split = splitDevelopmentEpochs(epochs);
    const standardization = computeEventBalancedStandardization(split.train);
    const fitted = tuneCandidates(split.train, split.validation, standardization);
    const selected = selectBestRankerCandidate(fitted);
    const finalCoefficients = fitConditionalChoiceModel(
      epochs,
      standardization,
      selected.features,
      selected.l2,
    );
    const model = buildScoringModel(selected.features, finalCoefficients, standardization);
    validatePublicRankerModel(model);
    report = buildReport({
      snapshot,
      metadata,
      epochs,
      split,
      standardization,
      selected,
      finalCoefficients,
      model,
    });
    if (sqliteDataVersion(database) !== dataVersion) {
      throw new Error("Source SQLite database changed while the public ranker was being trained");
    }
  } finally {
    database.close();
  }
  assertSourceStable(snapshot);
  writeJsonAtomic(outputPath, report);
  return report;
}

/** Converts raw causal fields into the exact public model feature space. */
export function transformPublicRankerFeatures(
  input: PublicRankerFeatureInput,
): Readonly<Record<PublicRankerFeature, number>> {
  assertPositiveSafeInteger(input.poolAgeBlocks, "poolAgeBlocks");
  assertPositiveSafeInteger(input.priorSwaps, "priorSwaps");
  assertIntegerInRange(input.buyShareBps, 0, 10_000, "buyShareBps");
  assertPositiveSafeInteger(input.recencyBlocks, "recencyBlocks");
  assertNonNegativeSafeInteger(input.distinctPriorRecipients, "distinctPriorRecipients");
  const values = {
    logPoolAgeBlocks: Math.log1p(input.poolAgeBlocks),
    logPriorSwaps: Math.log1p(input.priorSwaps),
    buyShare: input.buyShareBps / 10_000,
    logRecencyBlocks: Math.log1p(input.recencyBlocks),
    logDistinctPriorRecipients: Math.log1p(input.distinctPriorRecipients),
  };
  assertFiniteRecord(values, "transformed public feature");
  return values;
}

/** Scores one opportunity from public causal input only. */
export function scorePublicRankerInput(
  input: PublicRankerFeatureInput,
  model: PublicRankerScoringModel,
): number {
  validatePublicRankerModel(model);
  const values = transformPublicRankerFeatures(input);
  let score = model.intercept;
  for (const feature of model.features) {
    score += model.coefficients[feature]
      * (values[feature] - model.means[feature]) / model.scales[feature];
  }
  if (!Number.isFinite(score)) throw new RangeError("Public ranker produced a nonfinite score");
  return score;
}

/** Validates a scoring artifact before later inference uses it. */
export function validatePublicRankerModel(model: PublicRankerScoringModel): void {
  if (model.intercept !== 0) {
    throw new TypeError("Conditional-choice intercept must be zero because it cancels within every epoch");
  }
  if (!Array.isArray(model.features) || model.features.length === 0) {
    throw new TypeError("Public ranker must contain at least one feature");
  }
  const seen = new Set<string>();
  for (const feature of model.features) {
    if (!isPublicFeature(feature) || seen.has(feature)) {
      throw new TypeError(`Invalid or duplicate public ranker feature: ${String(feature)}`);
    }
    seen.add(feature);
  }
  for (const feature of PUBLIC_RANKER_FEATURES) {
    const mean = model.means[feature];
    const scale = model.scales[feature];
    const coefficient = model.coefficients[feature];
    if (!Number.isFinite(mean) || !Number.isFinite(scale) || scale <= 0
      || !Number.isFinite(coefficient)) {
      throw new TypeError(`Invalid public ranker parameter for ${feature}`);
    }
    if (!seen.has(feature) && coefficient !== 0) {
      throw new TypeError(`Excluded feature ${feature} must have a zero coefficient`);
    }
  }
}

/** Applies the frozen deterministic candidate tie break. */
export function selectBestRankerCandidate<T extends RankerCandidateSummary>(
  candidates: readonly T[],
): T {
  if (candidates.length === 0) throw new RangeError("At least one ranker candidate is required");
  return [...candidates].sort(compareRankerCandidates)[0]!;
}

/** Chronologically assigns the earliest 70% of epochs to training. */
export function splitDevelopmentEpochs<T extends { readonly epochId: string; readonly decisionBlock: number }>(
  epochs: readonly T[],
): { readonly train: readonly T[]; readonly validation: readonly T[] } {
  if (epochs.length < 2) throw new RangeError("At least two development epochs are required");
  const ordered = [...epochs].sort((left, right) =>
    left.decisionBlock - right.decisionBlock || left.epochId.localeCompare(right.epochId));
  for (const epoch of ordered) {
    assertNonNegativeSafeInteger(epoch.decisionBlock, `${epoch.epochId}.decisionBlock`);
    if (epoch.epochId.length === 0) throw new TypeError("Epoch id must not be empty");
  }
  const trainCount = Math.min(ordered.length - 1, Math.max(1, Math.floor(ordered.length * 0.7)));
  return {
    train: ordered.slice(0, trainCount),
    validation: ordered.slice(trainCount),
  };
}

function tuneCandidates(
  train: readonly ChoiceEpoch[],
  validation: readonly ChoiceEpoch[],
  standardization: Standardization,
): readonly FittedCandidate[] {
  const candidates: FittedCandidate[] = [];
  for (const subset of FEATURE_SUBSETS) {
    for (const l2 of L2_GRID) {
      const coefficients = fitConditionalChoiceModel(
        train,
        standardization,
        subset.features,
        l2,
      );
      candidates.push({
        subsetId: subset.id,
        features: subset.features,
        l2,
        coefficients,
        train: evaluateRanker(train, standardization, subset.features, coefficients),
        validation: evaluateRanker(validation, standardization, subset.features, coefficients),
      });
    }
  }
  return candidates;
}

function fitConditionalChoiceModel(
  epochs: readonly ChoiceEpoch[],
  standardization: Standardization,
  features: readonly PublicRankerFeature[],
  l2: number,
): readonly number[] {
  if (epochs.length === 0) throw new RangeError("Cannot fit a ranker without epochs");
  if (!Number.isFinite(l2) || l2 <= 0) throw new RangeError("L2 must be finite and positive");
  let coefficients = features.map(() => 0);
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const state = objectiveDerivatives(epochs, standardization, features, coefficients, l2);
    const gradientNorm = Math.sqrt(state.gradient.reduce((sum, value) => sum + value * value, 0));
    if (gradientNorm <= 1e-10) break;
    const direction = solveLinearSystem(state.hessian, state.gradient);
    const directionalDerivative = state.gradient.reduce(
      (sum, value, index) => sum + value * direction[index]!,
      0,
    );
    if (!Number.isFinite(directionalDerivative) || directionalDerivative <= 0) {
      throw new Error("Conditional-choice optimizer produced an invalid Newton direction");
    }
    let step = 1;
    let accepted: readonly number[] | null = null;
    while (step >= 2 ** -30) {
      const candidate = coefficients.map((value, index) => value - step * direction[index]!);
      const objective = conditionalChoiceObjective(
        epochs,
        standardization,
        features,
        candidate,
        l2,
      );
      if (objective <= state.objective - 1e-4 * step * directionalDerivative) {
        accepted = candidate;
        break;
      }
      step /= 2;
    }
    if (accepted === null) throw new Error("Conditional-choice optimizer line search failed");
    const maximumChange = Math.max(...accepted.map((value, index) =>
      Math.abs(value - coefficients[index]!)));
    coefficients = [...accepted];
    if (maximumChange <= 1e-11) break;
  }
  if (coefficients.some((value) => !Number.isFinite(value))) {
    throw new Error("Conditional-choice optimizer produced nonfinite coefficients");
  }
  return coefficients;
}

function objectiveDerivatives(
  epochs: readonly ChoiceEpoch[],
  standardization: Standardization,
  features: readonly PublicRankerFeature[],
  coefficients: readonly number[],
  l2: number,
): {
  readonly objective: number;
  readonly gradient: readonly number[];
  readonly hessian: readonly (readonly number[])[];
} {
  const dimension = features.length;
  const gradient = Array.from({ length: dimension }, () => 0);
  const hessian = Array.from({ length: dimension }, () =>
    Array.from({ length: dimension }, () => 0));
  let objective = 0;
  for (const epoch of epochs) {
    const vectors = epoch.members.map((member) =>
      standardizeMember(member, standardization, features));
    const scores = vectors.map((vector) => dot(coefficients, vector));
    const maximum = Math.max(...scores);
    const weights = scores.map((score) => Math.exp(score - maximum));
    const denominator = weights.reduce((sum, value) => sum + value, 0);
    const selectedIndex = epoch.members.findIndex((member) => member.selected);
    objective += maximum + Math.log(denominator) - scores[selectedIndex]!;
    const expected = Array.from({ length: dimension }, () => 0);
    for (const [memberIndex, vector] of vectors.entries()) {
      const probability = weights[memberIndex]! / denominator;
      for (let row = 0; row < dimension; row += 1) {
        expected[row]! += probability * vector[row]!;
        gradient[row]! += probability * vector[row]!;
        for (let column = 0; column < dimension; column += 1) {
          hessian[row]![column]! += probability * vector[row]! * vector[column]!;
        }
      }
    }
    const selectedVector = vectors[selectedIndex]!;
    for (let row = 0; row < dimension; row += 1) {
      gradient[row]! -= selectedVector[row]!;
      for (let column = 0; column < dimension; column += 1) {
        hessian[row]![column]! -= expected[row]! * expected[column]!;
      }
    }
  }
  const inverseEpochs = 1 / epochs.length;
  objective *= inverseEpochs;
  for (let row = 0; row < dimension; row += 1) {
    gradient[row]! *= inverseEpochs;
    for (let column = 0; column < dimension; column += 1) {
      hessian[row]![column]! *= inverseEpochs;
    }
    objective += 0.5 * l2 * coefficients[row]! * coefficients[row]!;
    gradient[row]! += l2 * coefficients[row]!;
    hessian[row]![row]! += l2;
  }
  if (!Number.isFinite(objective)) throw new Error("Conditional-choice objective is nonfinite");
  return { objective, gradient, hessian };
}

function conditionalChoiceObjective(
  epochs: readonly ChoiceEpoch[],
  standardization: Standardization,
  features: readonly PublicRankerFeature[],
  coefficients: readonly number[],
  l2: number,
): number {
  let objective = 0;
  for (const epoch of epochs) {
    const scores = epoch.members.map((member) =>
      dot(coefficients, standardizeMember(member, standardization, features)));
    const maximum = Math.max(...scores);
    const denominator = scores.reduce((sum, score) => sum + Math.exp(score - maximum), 0);
    const selectedIndex = epoch.members.findIndex((member) => member.selected);
    objective += maximum + Math.log(denominator) - scores[selectedIndex]!;
  }
  objective /= epochs.length;
  objective += 0.5 * l2 * coefficients.reduce((sum, value) => sum + value * value, 0);
  return objective;
}

function solveLinearSystem(
  matrix: readonly (readonly number[])[],
  rightHandSide: readonly number[],
): readonly number[] {
  const size = rightHandSide.length;
  const augmented = matrix.map((row, index) => [...row, rightHandSide[index]!]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(augmented[row]![column]!) > Math.abs(augmented[pivot]![column]!)) pivot = row;
    }
    if (Math.abs(augmented[pivot]![column]!) <= 1e-15) {
      throw new Error("Conditional-choice Hessian is singular");
    }
    [augmented[column], augmented[pivot]] = [augmented[pivot]!, augmented[column]!];
    const divisor = augmented[column]![column]!;
    for (let index = column; index <= size; index += 1) augmented[column]![index]! /= divisor;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = augmented[row]![column]!;
      for (let index = column; index <= size; index += 1) {
        augmented[row]![index]! -= factor * augmented[column]![index]!;
      }
    }
  }
  return augmented.map((row) => row[size]!);
}

function evaluateRanker(
  epochs: readonly ChoiceEpoch[],
  standardization: Standardization,
  features: readonly PublicRankerFeature[],
  coefficients: readonly number[],
): RankerMetrics {
  let top1 = 0;
  let reciprocalRank = 0;
  for (const epoch of epochs) {
    const ranked = epoch.members.map((member) => ({
      member,
      score: dot(coefficients, standardizeMember(member, standardization, features)),
    })).sort((left, right) =>
      right.score - left.score
      || left.member.tokenAddress.localeCompare(right.member.tokenAddress)
      || left.member.poolAddress.localeCompare(right.member.poolAddress));
    const selectedRank = ranked.findIndex((row) => row.member.selected) + 1;
    if (selectedRank === 1) top1 += 1;
    reciprocalRank += 1 / selectedRank;
  }
  return {
    epochs: epochs.length,
    top1Accuracy: top1 / epochs.length,
    meanReciprocalRank: reciprocalRank / epochs.length,
  };
}

function computeEventBalancedStandardization(
  epochs: readonly ChoiceEpoch[],
): Standardization {
  const means = emptyFeatureRecord();
  const secondMoments = emptyFeatureRecord();
  for (const epoch of epochs) {
    for (const feature of PUBLIC_RANKER_FEATURES) {
      let epochMean = 0;
      let epochSecondMoment = 0;
      for (const member of epoch.members) {
        const value = member.values[feature];
        epochMean += value / epoch.members.length;
        epochSecondMoment += value * value / epoch.members.length;
      }
      means[feature] += epochMean / epochs.length;
      secondMoments[feature] += epochSecondMoment / epochs.length;
    }
  }
  const scales = emptyFeatureRecord();
  for (const feature of PUBLIC_RANKER_FEATURES) {
    const variance = Math.max(0, secondMoments[feature] - means[feature] * means[feature]);
    const scale = Math.sqrt(variance);
    scales[feature] = scale > 1e-12 ? scale : 1;
  }
  assertFiniteRecord(means, "feature mean");
  assertFiniteRecord(scales, "feature scale");
  return { means, scales };
}

function standardizeMember(
  member: ChoiceMember,
  standardization: Standardization,
  features: readonly PublicRankerFeature[],
): readonly number[] {
  return features.map((feature) =>
    (member.values[feature] - standardization.means[feature]) / standardization.scales[feature]);
}

function buildScoringModel(
  features: readonly PublicRankerFeature[],
  coefficients: readonly number[],
  standardization: Standardization,
): PublicRankerScoringModel {
  const coefficientRecord = emptyFeatureRecord();
  for (const [index, feature] of features.entries()) coefficientRecord[feature] = coefficients[index]!;
  return {
    features: [...features],
    means: { ...standardization.means },
    scales: { ...standardization.scales },
    coefficients: coefficientRecord,
    intercept: 0,
  };
}

function buildReport(input: {
  readonly snapshot: SourceSnapshot;
  readonly metadata: BuildMetadata;
  readonly epochs: readonly ChoiceEpoch[];
  readonly split: { readonly train: readonly ChoiceEpoch[]; readonly validation: readonly ChoiceEpoch[] };
  readonly standardization: Standardization;
  readonly selected: FittedCandidate;
  readonly finalCoefficients: readonly number[];
  readonly model: PublicRankerScoringModel;
}): SearcherPublicRankerReport {
  const firstTrain = input.split.train[0]!;
  const lastTrain = input.split.train.at(-1)!;
  const firstValidation = input.split.validation[0]!;
  const lastValidation = input.split.validation.at(-1)!;
  return {
    schemaVersion: 1,
    modelKind: "event_balanced_linear_conditional_choice_softmax",
    source: {
      sqliteSha256: input.snapshot.sha256,
      walSha256: input.snapshot.walSha256,
      fullSnapshotSha256: combinedSnapshotHash(input.snapshot),
      buildSchemaVersion: input.metadata.schemaVersion,
      developmentEndBlock: input.metadata.configuration.developmentEndBlock,
      trailingWindowBlocks: input.metadata.configuration.trailingWindowBlocks,
      stabilityCheck: "file_identity_and_sqlite_data_version_before_after",
    },
    methodology: {
      objective: "Each epoch contributes one equally weighted negative conditional-choice log likelihood; L2 penalizes coefficients.",
      features: "Five causal public fields are transformed as log1p(age), log1p(swaps), buy-share fraction, log1p(recency), and log1p(distinct prior recipients).",
      split: "Epochs are ordered by decision block then epoch id; the earliest floor(70%) train and the latest remainder validate.",
      standardization: "Event-balanced means and scales are fit on the training split only and remain frozen during validation and final development refit.",
      tuning: "Feature subset and L2 are selected only by validation top-1 choice accuracy, then mean reciprocal rank.",
      refit: "After specification selection, coefficients are refit on all development epochs with the frozen training-split standardization.",
      tieBreak: "Metric ties prefer fewer features, then stronger L2, then lexicographic subset id and feature list.",
    },
    counts: {
      developmentEpochs: input.epochs.length,
      choiceSetMembers: input.epochs.reduce((sum, epoch) => sum + epoch.members.length, 0),
      selectedMembers: input.epochs.length,
      trainEpochs: input.split.train.length,
      validationEpochs: input.split.validation.length,
    },
    split: {
      trainFraction: 0.7,
      trainFirstBlock: firstTrain.decisionBlock,
      trainLastBlock: lastTrain.decisionBlock,
      validationFirstBlock: firstValidation.decisionBlock,
      validationLastBlock: lastValidation.decisionBlock,
      ordering: "decision_block_then_epoch_id",
    },
    tuning: {
      l2Grid: [...L2_GRID],
      featureSubsets: FEATURE_SUBSETS.map((subset) => ({
        id: subset.id,
        features: [...subset.features],
      })),
      candidateCount: FEATURE_SUBSETS.length * L2_GRID.length,
      selected: {
        subsetId: input.selected.subsetId,
        features: [...input.selected.features],
        l2: input.selected.l2,
      },
    },
    metrics: {
      train: input.selected.train,
      validation: input.selected.validation,
      refitDevelopment: evaluateRanker(
        input.epochs,
        input.standardization,
        input.selected.features,
        input.finalCoefficients,
      ),
    },
    model: input.model,
    limitations: [
      "This is an imitation ranker fit only to labeled development choices; it does not establish transferable profitability.",
      "Validation tunes choice reconstruction, not economic performance, execution quality, or risk.",
      "The source index lacks as-of liquidity, price impact, route quality, fee tier, and token-risk state.",
      "A separate exogenous unseen-token evaluation and fixed-notional after-cost replay remain required.",
    ],
  };
}

interface BuildMetadata {
  readonly schemaVersion: 1;
  readonly configuration: {
    readonly developmentEndBlock: number;
    readonly trailingWindowBlocks: number;
    readonly actorFilterApplied: true;
  };
  readonly summary: {
    readonly epochs: number;
    readonly choiceSetMembers: number;
    readonly selectedMembers: number;
  };
}

function readAndValidateBuildMetadata(database: DatabaseSync): BuildMetadata {
  const row = database.prepare("SELECT value_json FROM build_metadata WHERE key = 'report'").get() as
    | { readonly value_json: string }
    | undefined;
  if (row === undefined) throw new Error("Source provenance is missing build_metadata report");
  let value: unknown;
  try {
    value = JSON.parse(row.value_json);
  } catch {
    throw new Error("Source provenance build_metadata report is invalid JSON");
  }
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.configuration)
    || !isRecord(value.methodology) || !isRecord(value.summary)) {
    throw new Error("Source provenance build_metadata report has an unsupported schema");
  }
  const developmentEndBlock = numericMetadataCount(
    value.configuration.developmentEndBlock,
    "configuration.developmentEndBlock",
  );
  const trailingWindowBlocks = numericMetadataCount(
    value.configuration.trailingWindowBlocks,
    "configuration.trailingWindowBlocks",
  );
  if (trailingWindowBlocks === 0 || value.configuration.actorFilterApplied !== true) {
    throw new Error("Source provenance is not a development actor-labeled full-choice-set build");
  }
  for (const field of ["causalCutoff", "opportunitySet", "selectedLabel"] as const) {
    if (typeof value.methodology[field] !== "string" || value.methodology[field].length === 0) {
      throw new Error(`Source provenance methodology.${field} is missing`);
    }
  }
  const epochs = numericMetadataCount(value.summary.epochs, "summary.epochs");
  const choiceSetMembers = numericMetadataCount(
    value.summary.choiceSetMembers,
    "summary.choiceSetMembers",
  );
  const selectedMembers = numericMetadataCount(
    value.summary.selectedMembers,
    "summary.selectedMembers",
  );
  return {
    schemaVersion: 1,
    configuration: { developmentEndBlock, trailingWindowBlocks, actorFilterApplied: true },
    summary: { epochs, choiceSetMembers, selectedMembers },
  };
}

function loadEpochs(database: DatabaseSync): readonly ChoiceEpoch[] {
  const rows = database.prepare(`
    SELECT epoch_id, decision_block, pool_address, token_address,
      pool_age_blocks, prior_swaps, buy_share_bps, recency_blocks,
      distinct_prior_recipients, selected_label
    FROM choice_set_members
    ORDER BY epoch_id, token_address, pool_address
  `).all() as unknown as MemberRow[];
  if (rows.length === 0) throw new Error("Source choice_set_members is empty");
  const epochs: ChoiceEpoch[] = [];
  let current: { epochId: string; decisionBlock: number; members: ChoiceMember[] } | null = null;
  let seenTokens = new Set<string>();
  for (const row of rows) {
    if (typeof row.epoch_id !== "string" || row.epoch_id.length === 0) {
      throw new TypeError("choice_set_members.epoch_id must be a nonempty string");
    }
    assertNonNegativeSafeInteger(row.decision_block, `${row.epoch_id}.decision_block`);
    if (current === null || current.epochId !== row.epoch_id) {
      if (current !== null) epochs.push(finalizeEpoch(current));
      current = { epochId: row.epoch_id, decisionBlock: row.decision_block, members: [] };
      seenTokens = new Set<string>();
    } else if (current.decisionBlock !== row.decision_block) {
      throw new Error(`Epoch ${row.epoch_id} has multiple decision blocks`);
    }
    const tokenAddress = normalizeAddress(row.token_address, `${row.epoch_id}.token_address`);
    const poolAddress = normalizeAddress(row.pool_address, `${row.epoch_id}.pool_address`);
    if (seenTokens.has(tokenAddress)) throw new Error(`Epoch ${row.epoch_id} has a duplicate token`);
    seenTokens.add(tokenAddress);
    assertIntegerInRange(row.selected_label, 0, 1, `${row.epoch_id}.selected_label`);
    current.members.push({
      poolAddress,
      tokenAddress,
      selected: row.selected_label === 1,
      values: transformPublicRankerFeatures({
        poolAgeBlocks: row.pool_age_blocks,
        priorSwaps: row.prior_swaps,
        buyShareBps: row.buy_share_bps,
        recencyBlocks: row.recency_blocks,
        distinctPriorRecipients: row.distinct_prior_recipients,
      }),
    });
  }
  if (current !== null) epochs.push(finalizeEpoch(current));
  return epochs;
}

function finalizeEpoch(epoch: {
  readonly epochId: string;
  readonly decisionBlock: number;
  readonly members: readonly ChoiceMember[];
}): ChoiceEpoch {
  const labels = epoch.members.filter((member) => member.selected).length;
  if (labels !== 1) throw new Error(`Epoch ${epoch.epochId} must have exactly one selected label`);
  return { epochId: epoch.epochId, decisionBlock: epoch.decisionBlock, members: epoch.members };
}

function validateMetadataCounts(metadata: BuildMetadata, epochs: readonly ChoiceEpoch[]): void {
  const members = epochs.reduce((sum, epoch) => sum + epoch.members.length, 0);
  if (metadata.summary.epochs !== epochs.length
    || metadata.summary.choiceSetMembers !== members
    || metadata.summary.selectedMembers !== epochs.length
    || epochs.some((epoch) => epoch.decisionBlock > metadata.configuration.developmentEndBlock)) {
    throw new Error("Source provenance counts do not match choice_set_members");
  }
}

function validateSourceSchema(database: DatabaseSync): void {
  const memberColumns = tableColumns(database, "choice_set_members");
  if (memberColumns.length !== EXPECTED_MEMBER_COLUMNS.length
    || EXPECTED_MEMBER_COLUMNS.some((column) => !memberColumns.includes(column))) {
    throw new Error("Source schema mismatch: choice_set_members must match full-choice-set schema v1");
  }
  const metadataColumns = tableColumns(database, "build_metadata");
  if (metadataColumns.length !== 2
    || !metadataColumns.includes("key")
    || !metadataColumns.includes("value_json")) {
    throw new Error("Source schema mismatch: build_metadata must match full-choice-set schema v1");
  }
}

function tableColumns(database: DatabaseSync, table: string): readonly string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as unknown as
    { readonly name: string }[]).map((row) => row.name);
}

function compareRankerCandidates(
  left: RankerCandidateSummary,
  right: RankerCandidateSummary,
): number {
  return right.validation.top1Accuracy - left.validation.top1Accuracy
    || right.validation.meanReciprocalRank - left.validation.meanReciprocalRank
    || left.features.length - right.features.length
    || right.l2 - left.l2
    || left.subsetId.localeCompare(right.subsetId)
    || left.features.join(",").localeCompare(right.features.join(","));
}

function dot(left: readonly number[], right: readonly number[]): number {
  return left.reduce((sum, value, index) => sum + value * right[index]!, 0);
}

function emptyFeatureRecord(): Record<PublicRankerFeature, number> {
  return {
    logPoolAgeBlocks: 0,
    logPriorSwaps: 0,
    buyShare: 0,
    logRecencyBlocks: 0,
    logDistinctPriorRecipients: 0,
  };
}

function isPublicFeature(value: unknown): value is PublicRankerFeature {
  return typeof value === "string"
    && (PUBLIC_RANKER_FEATURES as readonly string[]).includes(value);
}

function assertFiniteRecord(
  record: Readonly<Record<PublicRankerFeature, number>>,
  label: string,
): void {
  for (const feature of PUBLIC_RANKER_FEATURES) {
    if (!Number.isFinite(record[feature])) throw new RangeError(`${label} ${feature} is nonfinite`);
  }
}

function normalizeAddress(value: string, field: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new TypeError(`${field} must be a 20-byte hex address`);
  }
  return value.toLowerCase();
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
}

function assertNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
}

function assertIntegerInRange(value: number, minimum: number, maximum: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${field} must be an integer from ${minimum} through ${maximum}`);
  }
}

function numericMetadataCount(value: unknown, field: string): number {
  if (typeof value !== "number") throw new TypeError(`Source provenance ${field} must be numeric`);
  assertNonNegativeSafeInteger(value, `Source provenance ${field}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotSource(path: string): SourceSnapshot {
  if (!existsSync(path)) throw new Error(`Source database does not exist: ${path}`);
  const walPath = `${path}-wal`;
  return {
    path,
    sha256: sha256FileSync(path),
    walSha256: existsSync(walPath) ? sha256FileSync(walPath) : null,
    identity: statIdentity(path),
    walIdentity: existsSync(walPath) ? statIdentity(walPath) : null,
  };
}

function assertSourceStable(snapshot: SourceSnapshot): void {
  const walPath = `${snapshot.path}-wal`;
  const currentWalIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity || currentWalIdentity !== snapshot.walIdentity) {
    throw new Error(`Source database changed while the public ranker was being trained: ${snapshot.path}`);
  }
}

function combinedSnapshotHash(snapshot: SourceSnapshot): string {
  return createHash("sha256")
    .update(`sqlite:${snapshot.sha256}\nwal:${snapshot.walSha256 ?? "none"}\n`)
    .digest("hex");
}

function sha256FileSync(path: string): string {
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

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
}

function assertOutputDoesNotAliasSource(source: string, output: string): void {
  for (const candidate of [output, `${output}.tmp`]) {
    if (resolve(source) === resolve(candidate) || pathsReferToSameFile(source, candidate)) {
      throw new Error("Output may not overwrite or alias the source database");
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(realpathSync(left));
  const rightStat = statSync(realpathSync(right));
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
}

export function main(): void {
  const [sourceDatabasePath, outputPath] = process.argv.slice(2);
  if (sourceDatabasePath === undefined || outputPath === undefined) {
    throw new Error("Usage: train-searcher-public-ranker <full-choice-sets.sqlite> <frozen-model.json>");
  }
  const report = trainSearcherPublicRanker({ sourceDatabasePath, outputPath });
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    selected: report.tuning.selected,
    metrics: report.metrics,
  }, null, 2));
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
