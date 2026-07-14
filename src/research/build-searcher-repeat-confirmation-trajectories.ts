import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  REPEAT_CONFIRMATION_CADENCE_BLOCKS,
  REPEAT_CONFIRMATION_TRAILING_BLOCKS,
  type RepeatConfirmationFeatures,
  type RepeatConfirmationGatePredicates,
} from "./select-searcher-repeat-confirmation-development.js";
import {
  scorePublicRankerInput,
  validatePublicRankerModel,
  type PublicRankerScoringModel,
} from "./train-searcher-public-ranker.js";

export const REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS = 300;

const EXPECTED_CASES = 62;
const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const READ_BUFFER_BYTES = 1024 * 1024;

interface SelectionCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly decisionBlock: number;
  readonly entryBlockNumber: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly causalFeatures: RepeatConfirmationFeatures;
  readonly gatePredicates: RepeatConfirmationGatePredicates;
  readonly modelScore: number;
}

interface SwapRow {
  readonly token_address: string;
  readonly amm_version: "v2" | "v3";
  readonly pool_created_block: number;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly event_recipient: string;
  readonly side: "buy" | "sell" | "ambiguous";
}

interface WindowSwap {
  readonly blockNumber: number;
  readonly side: SwapRow["side"];
  readonly recipient: string;
}

export interface RepeatConfirmationTrajectoryObservation {
  readonly blockNumber: number;
  readonly offsetBlocks: number;
  readonly intervalActivity: {
    readonly priorObservationExclusive: number;
    readonly currentObservationExclusive: number;
    readonly swaps: number;
    readonly buys: number;
    readonly sells: number;
    readonly ambiguous: number;
    readonly distinctRecipients: number;
    readonly lastSwapBlock: number | null;
  };
  readonly causalFeatures: RepeatConfirmationFeatures | null;
  readonly gatePredicates: RepeatConfirmationGatePredicates | null;
  readonly modelScore: number | null;
}

export interface RepeatConfirmationTrajectoryCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly entryBlockNumber: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly observations: readonly RepeatConfirmationTrajectoryObservation[];
}

export interface RepeatConfirmationTrajectoryManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly configuration: {
    readonly observationCadenceBlocks: typeof REPEAT_CONFIRMATION_CADENCE_BLOCKS;
    readonly trailingFeatureWindowBlocks: typeof REPEAT_CONFIRMATION_TRAILING_BLOCKS;
    readonly maximumOffsetBlocks: typeof REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS;
    readonly causalCutoff: "observation_block_minus_1";
  };
  readonly source: {
    readonly selectionManifestPath: string;
    readonly selectionManifestSha256: string;
    readonly activityDatabasePath: string;
    readonly activityDatabaseSha256: string;
    readonly modelPath: string;
    readonly modelSha256: string;
    readonly modelKind: typeof MODEL_KIND;
    readonly stabilityCheck: "file_identity_digest_before_after";
  };
  readonly cases: readonly RepeatConfirmationTrajectoryCase[];
}

export interface BuildRepeatConfirmationTrajectoriesInput {
  readonly selectionManifestPath: string;
  readonly activityDatabasePath: string;
  readonly modelPath: string;
  readonly outputPath: string;
  readonly generatedAt?: number;
}

/** Reconstructs public pool state only; it never reads prices, outcomes, actor identities, or RPC. */
export function buildSearcherRepeatConfirmationTrajectories(
  input: BuildRepeatConfirmationTrajectoriesInput,
): RepeatConfirmationTrajectoryManifest {
  const paths = {
    selection: resolve(input.selectionManifestPath),
    activity: resolve(input.activityDatabasePath),
    model: resolve(input.modelPath),
    output: resolve(input.outputPath),
  };
  if (new Set([paths.selection, paths.activity, paths.model]).size !== 3) {
    throw new Error("Trajectory source artifacts must be distinct");
  }
  if ([paths.selection, paths.activity, paths.model].includes(paths.output)) {
    throw new Error("Trajectory output may not overwrite a source artifact");
  }
  const identities = new Map([paths.selection, paths.activity, paths.model].map((path) => [path, fileIdentity(path)]));
  const selectionBytes = readFileSync(paths.selection);
  const modelBytes = readFileSync(paths.model);
  const selection = parseSelection(JSON.parse(selectionBytes.toString("utf8")));
  const modelRoot = record(JSON.parse(modelBytes.toString("utf8")), "model artifact");
  if (modelRoot.modelKind !== MODEL_KIND) throw new Error("Public ranker model kind mismatch");
  const model = modelRoot.model as PublicRankerScoringModel;
  validatePublicRankerModel(model);
  const modelSha256 = sha256(modelBytes);
  if (modelSha256 !== selection.modelSha256) throw new Error("Selection/model SHA-256 binding mismatch");
  const activitySha256 = sha256File(paths.activity);
  if (activitySha256 !== selection.activitySha256) throw new Error("Selection/activity SHA-256 binding mismatch");

  const database = new DatabaseSync(paths.activity, { readOnly: true });
  let cases: RepeatConfirmationTrajectoryCase[];
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    cases = selection.cases.map((candidate) => buildCaseTrajectory(database, candidate, model));
  } finally {
    database.close();
  }
  for (const [path, identity] of identities) {
    if (fileIdentity(path) !== identity) throw new Error(`Trajectory source changed during reconstruction: ${path}`);
  }
  if (sha256(readFileSync(paths.selection)) !== sha256(selectionBytes)
    || sha256(readFileSync(paths.model)) !== modelSha256
    || sha256File(paths.activity) !== activitySha256) {
    throw new Error("Trajectory source digest changed during reconstruction");
  }
  const generatedAt = input.generatedAt ?? Date.now();
  positiveInteger(generatedAt, "generatedAt");
  const manifest: RepeatConfirmationTrajectoryManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    configuration: {
      observationCadenceBlocks: REPEAT_CONFIRMATION_CADENCE_BLOCKS,
      trailingFeatureWindowBlocks: REPEAT_CONFIRMATION_TRAILING_BLOCKS,
      maximumOffsetBlocks: REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS,
      causalCutoff: "observation_block_minus_1",
    },
    source: {
      selectionManifestPath: paths.selection,
      selectionManifestSha256: sha256(selectionBytes),
      activityDatabasePath: paths.activity,
      activityDatabaseSha256: activitySha256,
      modelPath: paths.model,
      modelSha256,
      modelKind: MODEL_KIND,
      stabilityCheck: "file_identity_digest_before_after",
    },
    cases,
  };
  assertNoLeakage(manifest);
  writeJsonAtomic(paths.output, manifest);
  return manifest;
}

function buildCaseTrajectory(
  database: DatabaseSync,
  candidate: SelectionCase,
  model: PublicRankerScoringModel,
): RepeatConfirmationTrajectoryCase {
  const start = candidate.entryBlockNumber - REPEAT_CONFIRMATION_TRAILING_BLOCKS;
  const endExclusive = candidate.entryBlockNumber + REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS;
  const rows = database.prepare(`
    SELECT token_address, amm_version, pool_created_block, block_number,
      transaction_index, log_index, event_recipient, side
    FROM swaps
    WHERE pool_address = ? AND block_number >= ? AND block_number < ?
    ORDER BY block_number, transaction_index, log_index
  `).all(candidate.poolAddress.toLowerCase(), start, endExclusive) as unknown as SwapRow[];
  const swaps = rows.map((row, index): WindowSwap => {
    if (!ADDRESS.test(row.token_address) || !ADDRESS.test(row.event_recipient)
      || (row.side !== "buy" && row.side !== "sell" && row.side !== "ambiguous")) {
      throw new Error(`Malformed activity row for ${candidate.caseId} at index ${index}`);
    }
    if (row.token_address.toLowerCase() !== candidate.tokenAddress.toLowerCase()
      || row.amm_version !== candidate.ammVersion
      || row.pool_created_block !== candidate.entryBlockNumber - candidate.causalFeatures.poolAgeBlocks) {
      throw new Error(`Activity pool identity mismatch for ${candidate.caseId}`);
    }
    return {
      blockNumber: row.block_number,
      side: row.side,
      recipient: row.event_recipient.toLowerCase(),
    };
  });
  const observations: RepeatConfirmationTrajectoryObservation[] = [];
  for (let offset = 0; offset <= REPEAT_CONFIRMATION_TRAJECTORY_MAX_OFFSET_BLOCKS;
    offset += REPEAT_CONFIRMATION_CADENCE_BLOCKS) {
    const blockNumber = candidate.entryBlockNumber + offset;
    const minimum = blockNumber - REPEAT_CONFIRMATION_TRAILING_BLOCKS;
    const window = swaps.filter((swap) => swap.blockNumber >= minimum && swap.blockNumber < blockNumber);
    const intervalStart = blockNumber - REPEAT_CONFIRMATION_CADENCE_BLOCKS;
    const interval = swaps.filter((swap) => swap.blockNumber >= intervalStart && swap.blockNumber < blockNumber);
    const intervalRecipients = new Set(interval.map((swap) => swap.recipient));
    const intervalLastSwap = interval.at(-1)?.blockNumber ?? null;
    let features: RepeatConfirmationFeatures | null = null;
    let gate: RepeatConfirmationGatePredicates | null = null;
    let modelScore: number | null = null;
    if (window.length > 0) {
      const priorBuys = window.filter((swap) => swap.side === "buy").length;
      const priorSells = window.filter((swap) => swap.side === "sell").length;
      const lastSwapBlock = window.at(-1)!.blockNumber;
      features = {
        cutoffBlock: blockNumber - 1,
        poolAgeBlocks: blockNumber - (candidate.entryBlockNumber - candidate.causalFeatures.poolAgeBlocks),
        priorSwaps: window.length,
        priorBuys,
        priorSells,
        distinctPriorRecipients: new Set(window.map((swap) => swap.recipient)).size,
        lastSwapBlock,
        buyShareBps: Math.trunc(priorBuys * 10_000 / window.length),
        recencyBlocks: blockNumber - lastSwapBlock,
      };
      gate = gatePredicates(features);
      modelScore = scorePublicRankerInput({
        poolAgeBlocks: features.poolAgeBlocks,
        priorSwaps: features.priorSwaps,
        buyShareBps: features.buyShareBps,
        recencyBlocks: features.recencyBlocks,
        distinctPriorRecipients: features.distinctPriorRecipients,
      }, model);
    }
    observations.push({
      blockNumber,
      offsetBlocks: offset,
      intervalActivity: {
        priorObservationExclusive: intervalStart,
        currentObservationExclusive: blockNumber,
        swaps: interval.length,
        buys: interval.filter((swap) => swap.side === "buy").length,
        sells: interval.filter((swap) => swap.side === "sell").length,
        ambiguous: interval.filter((swap) => swap.side === "ambiguous").length,
        distinctRecipients: intervalRecipients.size,
        lastSwapBlock: intervalLastSwap,
      },
      causalFeatures: features,
      gatePredicates: gate,
      modelScore,
    });
  }
  validateEntryObservation(candidate, observations[0]!);
  return {
    caseId: candidate.caseId,
    pairId: candidate.pairId,
    role: candidate.role,
    entryBlockNumber: candidate.entryBlockNumber,
    ammVersion: candidate.ammVersion,
    poolAddress: candidate.poolAddress,
    tokenAddress: candidate.tokenAddress,
    observations,
  };
}

function validateEntryObservation(candidate: SelectionCase, observation: RepeatConfirmationTrajectoryObservation): void {
  if (observation.causalFeatures === null || observation.gatePredicates === null || observation.modelScore === null) {
    throw new Error(`Entry state is unavailable for ${candidate.caseId}`);
  }
  if (JSON.stringify(observation.causalFeatures) !== JSON.stringify(candidate.causalFeatures)
    || JSON.stringify(observation.gatePredicates) !== JSON.stringify(candidate.gatePredicates)
    || Math.abs(observation.modelScore - candidate.modelScore) > 1e-12) {
    throw new Error(`Reconstructed entry state mismatch for ${candidate.caseId}`);
  }
}

function parseSelection(value: unknown): {
  readonly cases: readonly SelectionCase[];
  readonly activitySha256: string;
  readonly modelSha256: string;
} {
  assertNoLeakage(value);
  const root = record(value, "selection manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.developmentOnly !== true
    || root.promotionEligible !== false || !Array.isArray(root.cases) || root.cases.length !== EXPECTED_CASES) {
    throw new Error("Selection manifest does not match the corrected development cohort");
  }
  const source = record(root.sources, "selection.sources");
  const activitySha256 = digest(source.activityDatabaseSha256, "selection.sources.activityDatabaseSha256");
  const modelSha256 = digest(source.modelSha256, "selection.sources.modelSha256");
  const ids = new Set<string>();
  const tokens = new Set<string>();
  const cases = root.cases.map((value, index): SelectionCase => {
    const field = `selection.cases[${index}]`;
    const row = record(value, field);
    const caseId = string(row.caseId, `${field}.caseId`);
    const pairId = string(row.pairId, `${field}.pairId`);
    const role = row.role === "selected" || row.role === "control" ? row.role : invalid(`${field}.role`);
    if (caseId !== `${pairId}-${role}` || ids.has(caseId)) throw new Error(`Invalid or duplicate case identity at ${field}`);
    ids.add(caseId);
    const tokenAddress = address(row.tokenAddress, `${field}.tokenAddress`);
    if (tokens.has(tokenAddress.toLowerCase())) throw new Error(`Token reuse at ${field}`);
    tokens.add(tokenAddress.toLowerCase());
    const entryBlockNumber = positiveInteger(row.entryBlockNumber, `${field}.entryBlockNumber`);
    if (row.decisionBlock !== entryBlockNumber) throw new Error(`Decision/entry block mismatch at ${field}`);
    const features = parseFeatures(row.causalFeatures, field);
    if (features.cutoffBlock !== entryBlockNumber - 1) throw new Error(`Noncausal entry cutoff at ${field}`);
    return {
      caseId,
      pairId,
      role,
      decisionBlock: entryBlockNumber,
      entryBlockNumber,
      ammVersion: row.ammVersion === "v2" || row.ammVersion === "v3" ? row.ammVersion : invalid(`${field}.ammVersion`),
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      tokenAddress,
      causalFeatures: features,
      gatePredicates: parseGate(row.gatePredicates, features, field),
      modelScore: finiteNumber(row.modelScore, `${field}.modelScore`),
    };
  });
  return { cases, activitySha256, modelSha256 };
}

function parseFeatures(value: unknown, field: string): RepeatConfirmationFeatures {
  const row = record(value, `${field}.causalFeatures`);
  return {
    cutoffBlock: positiveInteger(row.cutoffBlock, `${field}.causalFeatures.cutoffBlock`),
    poolAgeBlocks: positiveInteger(row.poolAgeBlocks, `${field}.causalFeatures.poolAgeBlocks`),
    priorSwaps: positiveInteger(row.priorSwaps, `${field}.causalFeatures.priorSwaps`),
    priorBuys: nonnegativeInteger(row.priorBuys, `${field}.causalFeatures.priorBuys`),
    priorSells: nonnegativeInteger(row.priorSells, `${field}.causalFeatures.priorSells`),
    distinctPriorRecipients: positiveInteger(row.distinctPriorRecipients, `${field}.causalFeatures.distinctPriorRecipients`),
    lastSwapBlock: positiveInteger(row.lastSwapBlock, `${field}.causalFeatures.lastSwapBlock`),
    buyShareBps: nonnegativeInteger(row.buyShareBps, `${field}.causalFeatures.buyShareBps`),
    recencyBlocks: positiveInteger(row.recencyBlocks, `${field}.causalFeatures.recencyBlocks`),
  };
}

function parseGate(value: unknown, features: RepeatConfirmationFeatures, field: string): RepeatConfirmationGatePredicates {
  const row = record(value, `${field}.gatePredicates`);
  const expected = gatePredicates(features);
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (row[key] !== expectedValue) throw new Error(`Gate mismatch at ${field}.${key}`);
  }
  return expected;
}

function gatePredicates(features: RepeatConfirmationFeatures): RepeatConfirmationGatePredicates {
  const values = {
    poolAgeBlocksAtLeast102: features.poolAgeBlocks >= 102,
    recencyBlocksAtMost3: features.recencyBlocks <= 3,
    priorSwapsAtLeast10: features.priorSwaps >= 10,
    distinctPriorRecipientsAtLeast9: features.distinctPriorRecipients >= 9,
    buyShareBpsAtLeast6703: features.buyShareBps >= 6_703,
  };
  return { ...values, passesAll: Object.values(values).every(Boolean) };
}

function assertNoLeakage(value: unknown): void {
  const visit = (candidate: unknown, path = "artifact"): void => {
    if (Array.isArray(candidate)) { candidate.forEach((nested, index) => visit(nested, `${path}[${index}]`)); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (["actor", "wallet", "outcome", "return", "pnl", "future"].some((term) => normalized.includes(term))) {
        throw new Error(`${path}.${key} is forbidden in public-state trajectories`);
      }
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be finite`);
  return value;
}

function nonnegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be a nonnegative integer`);
  return value as number;
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`);
  return value as number;
}

function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}

function invalid(field: string): never {
  throw new Error(`${field} is invalid`);
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally { closeSync(descriptor); }
  return hash.digest("hex");
}

function fileIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function main(): void {
  const selectionManifestPath = process.argv[2] ?? "data/research/searcher-repeat-confirmation-development-v1.json";
  const activityDatabasePath = process.argv[3] ?? "data/research/searcher-activity.sqlite";
  const modelPath = process.argv[4] ?? "data/research/searcher-public-ranker-5eb1-development-v1.json";
  const outputPath = process.argv[5] ?? "data/research/searcher-repeat-confirmation-trajectories-development-v1.json";
  const manifest = buildSearcherRepeatConfirmationTrajectories({
    selectionManifestPath,
    activityDatabasePath,
    modelPath,
    outputPath,
  });
  process.stdout.write(`${JSON.stringify({
    outputPath: resolve(outputPath),
    cases: manifest.cases.length,
    observations: manifest.cases.reduce((sum, candidate) => sum + candidate.observations.length, 0),
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
