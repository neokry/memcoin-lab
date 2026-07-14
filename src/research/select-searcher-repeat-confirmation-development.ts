import { createHash } from "node:crypto";
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  scorePublicRankerInput,
  validatePublicRankerModel,
  type PublicRankerScoringModel,
} from "./train-searcher-public-ranker.js";

export const REPEAT_CONFIRMATION_AMOUNT_IN_RAW = "14000000000000000";
export const REPEAT_CONFIRMATION_FIRST_BLOCK = 6_790_902;
export const REPEAT_CONFIRMATION_LAST_BLOCK = 7_007_392;
export const REPEAT_CONFIRMATION_CADENCE_BLOCKS = 10;
export const REPEAT_CONFIRMATION_TRAILING_BLOCKS = 600;
export const REPEAT_CONFIRMATION_WINDOW_BLOCKS = 50;
export const REPEAT_CONFIRMATION_REQUIRED = 5;
export const REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS = 150;

const MODEL_KIND = "event_balanced_linear_conditional_choice_softmax";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/u;
const READ_BUFFER_BYTES = 1024 * 1024;

interface FrozenConfiguration {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly status: "frozen_before_repeat_confirmation_cohort_materialization_or_exact_replay";
  readonly researchOnly: true;
  readonly promotionEligible: false;
  readonly developmentPeriod: {
    readonly firstObservationBlock: typeof REPEAT_CONFIRMATION_FIRST_BLOCK;
    readonly lastObservationBlock: typeof REPEAT_CONFIRMATION_LAST_BLOCK;
  };
  readonly signal: {
    readonly observationCadenceBlocks: typeof REPEAT_CONFIRMATION_CADENCE_BLOCKS;
    readonly trailingFeatureWindowBlocks: typeof REPEAT_CONFIRMATION_TRAILING_BLOCKS;
    readonly confirmationWindowBlocks: typeof REPEAT_CONFIRMATION_WINDOW_BLOCKS;
    readonly requiredConfirmations: typeof REPEAT_CONFIRMATION_REQUIRED;
  };
  readonly executionReplay: {
    readonly fixedQuoteNotionalRaw: typeof REPEAT_CONFIRMATION_AMOUNT_IN_RAW;
  };
}

interface SwapRow {
  readonly pool_address: string;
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
  readonly side: "buy" | "sell" | "ambiguous";
  readonly recipient: string;
}

interface PoolState {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  swaps: WindowSwap[];
  head: number;
  priorBuys: number;
  priorSells: number;
  priorAmbiguous: number;
  readonly recipients: Map<string, number>;
}

export interface RepeatConfirmationGatePredicates {
  readonly poolAgeBlocksAtLeast102: boolean;
  readonly recencyBlocksAtMost3: boolean;
  readonly priorSwapsAtLeast10: boolean;
  readonly distinctPriorRecipientsAtLeast9: boolean;
  readonly buyShareBpsAtLeast6703: boolean;
  readonly passesAll: boolean;
}

export interface RepeatConfirmationFeatures {
  readonly cutoffBlock: number;
  readonly poolAgeBlocks: number;
  readonly priorSwaps: number;
  readonly priorBuys: number;
  readonly priorSells: number;
  readonly distinctPriorRecipients: number;
  readonly lastSwapBlock: number;
  readonly buyShareBps: number;
  readonly recencyBlocks: number;
}

interface RankedCandidate {
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly modelRank: number;
  readonly modelScore: number;
  readonly causalFeatures: RepeatConfirmationFeatures;
  readonly gatePredicates: RepeatConfirmationGatePredicates;
}

export interface RepeatConfirmationReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly evaluationKind: "repeat_confirmation_development_replay";
  readonly decisionBlock: number;
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly modelRank: number;
  readonly modelScore: number;
  readonly confirmationBlocks: readonly number[];
  readonly confirmationCount: number;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly amountInRaw: typeof REPEAT_CONFIRMATION_AMOUNT_IN_RAW;
  readonly causalFeatures: RepeatConfirmationFeatures;
  readonly gatePredicates: RepeatConfirmationGatePredicates;
}

export interface RepeatConfirmationReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly fixedQuoteNotionalRaw: typeof REPEAT_CONFIRMATION_AMOUNT_IN_RAW;
  readonly quoteAddress: Address;
  readonly configuration: {
    readonly firstObservationBlock: typeof REPEAT_CONFIRMATION_FIRST_BLOCK;
    readonly lastObservationBlock: typeof REPEAT_CONFIRMATION_LAST_BLOCK;
    readonly cadenceBlocks: typeof REPEAT_CONFIRMATION_CADENCE_BLOCKS;
    readonly trailingFeatureWindowBlocks: typeof REPEAT_CONFIRMATION_TRAILING_BLOCKS;
    readonly confirmationWindowBlocks: typeof REPEAT_CONFIRMATION_WINDOW_BLOCKS;
    readonly requiredConfirmations: typeof REPEAT_CONFIRMATION_REQUIRED;
    readonly exitDelayBlocks: typeof REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS;
  };
  readonly sources: Readonly<Record<string, unknown>>;
  readonly cases: readonly RepeatConfirmationReplayCase[];
}

export interface RepeatConfirmationSelectionReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly sources: RepeatConfirmationReplayManifest["sources"];
  readonly summary: {
    readonly observationBlocks: number;
    readonly globalRankOneGatePasses: number;
    readonly confirmationThresholdCrossings: number;
    readonly emittedPairs: number;
    readonly skippedNoControl: number;
    readonly skippedUsedSelected: number;
    readonly skippedUsedControl: number;
    readonly quarantinedTokens: number;
    readonly firstEmittedBlock: number | null;
    readonly lastEmittedBlock: number | null;
  };
  readonly methodology: Readonly<Record<string, string>>;
}

export interface SelectRepeatConfirmationInput {
  readonly activityDatabasePath: string;
  readonly modelPath: string;
  readonly configurationPath: string;
  readonly quarantineManifestPaths: readonly string[];
  readonly outputManifestPath: string;
  readonly outputReportPath: string;
  readonly generatedAt?: number;
}

export function selectSearcherRepeatConfirmationDevelopment(
  input: SelectRepeatConfirmationInput,
): { readonly manifest: RepeatConfirmationReplayManifest; readonly report: RepeatConfirmationSelectionReport } {
  const paths = {
    activity: resolve(input.activityDatabasePath),
    model: resolve(input.modelPath),
    configuration: resolve(input.configurationPath),
    quarantines: input.quarantineManifestPaths.map((path) => resolve(path)),
    manifest: resolve(input.outputManifestPath),
    report: resolve(input.outputReportPath),
  };
  assertDistinctArtifacts(
    [paths.activity, paths.model, paths.configuration, ...paths.quarantines],
    [paths.manifest, paths.report],
  );
  const configurationBytes = readFileSync(paths.configuration);
  const modelBytes = readFileSync(paths.model);
  const configuration = parseConfiguration(JSON.parse(configurationBytes.toString("utf8")));
  const modelRoot = record(JSON.parse(modelBytes.toString("utf8")), "model artifact");
  if (modelRoot.modelKind !== MODEL_KIND) throw new Error("Frozen model kind mismatch");
  const model = modelRoot.model as PublicRankerScoringModel;
  validatePublicRankerModel(model);
  const quarantineSnapshots = paths.quarantines.map((path) => {
    const bytes = readFileSync(path);
    return { path, sha256: sha256(bytes), value: JSON.parse(bytes.toString("utf8")) };
  });
  const quarantine = readQuarantine(quarantineSnapshots.map((snapshot) => snapshot.value));
  const activityIdentity = fileIdentity(paths.activity);
  const activitySha256 = sha256File(paths.activity);
  const database = new DatabaseSync(paths.activity, { readOnly: true });
  let selected: ReturnType<typeof scanDatabase>;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    selected = scanDatabase(database, model, quarantine);
  } finally {
    database.close();
  }
  if (fileIdentity(paths.activity) !== activityIdentity) {
    throw new Error("Activity database changed while repeat-confirmation signals were selected");
  }
  const generatedAt = input.generatedAt ?? Date.now();
  assertPositiveInteger(generatedAt, "generatedAt");
  const sources = {
    configurationPath: paths.configuration,
    configurationSha256: sha256(configurationBytes),
    configurationGeneratedAt: configuration.generatedAt,
    modelPath: paths.model,
    modelSha256: sha256(modelBytes),
    modelKind: MODEL_KIND,
    activityDatabasePath: paths.activity,
    activityDatabaseSha256: activitySha256,
    activityDatabaseIdentity: activityIdentity,
    quarantineManifests: quarantineSnapshots.map(({ path, sha256 }) => ({ path, sha256 })),
    sourceStability: "file_identity_before_after",
  } as const;
  const manifest: RepeatConfirmationReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    fixedQuoteNotionalRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    quoteAddress: QUOTE_TOKENS.weth,
    configuration: {
      firstObservationBlock: REPEAT_CONFIRMATION_FIRST_BLOCK,
      lastObservationBlock: REPEAT_CONFIRMATION_LAST_BLOCK,
      cadenceBlocks: REPEAT_CONFIRMATION_CADENCE_BLOCKS,
      trailingFeatureWindowBlocks: REPEAT_CONFIRMATION_TRAILING_BLOCKS,
      confirmationWindowBlocks: REPEAT_CONFIRMATION_WINDOW_BLOCKS,
      requiredConfirmations: REPEAT_CONFIRMATION_REQUIRED,
      exitDelayBlocks: REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS,
    },
    sources,
    cases: selected.cases,
  };
  const blocks = selected.cases.filter((candidate) => candidate.role === "selected")
    .map((candidate) => candidate.decisionBlock);
  const report: RepeatConfirmationSelectionReport = {
    schemaVersion: 1,
    generatedAt,
    developmentOnly: true,
    sources,
    summary: {
      ...selected.summary,
      quarantinedTokens: quarantine.size,
      firstEmittedBlock: blocks[0] ?? null,
      lastEmittedBlock: blocks.at(-1) ?? null,
    },
    methodology: {
      schedule: "Deterministic 10-block observations independent of wallets, transactions, outcomes, and future state.",
      causalCutoff: "Every observation at b uses indexed swaps through b-1 only.",
      confirmation: "The same global rank-one gate-passing token must qualify five times in the inclusive trailing 50 blocks.",
      selected: "No rank fallthrough: only the global frozen-model rank one token may trigger.",
      control: "Highest-ranked unused contemporaneous token failing at least one gate; no replacement when unavailable or already used.",
      execution: "Development-only fixed 0.014 WETH entry at confirmation and full exit 150 blocks later.",
      interpretation: "No actor identifiers or returns enter selection. Exact replay results from this consumed period cannot promote a strategy.",
    },
  };
  writeJsonAtomic(paths.manifest, manifest);
  writeJsonAtomic(paths.report, report);
  return { manifest, report };
}

function scanDatabase(
  database: DatabaseSync,
  model: PublicRankerScoringModel,
  quarantine: ReadonlySet<string>,
): {
  readonly cases: readonly RepeatConfirmationReplayCase[];
  readonly summary: Omit<RepeatConfirmationSelectionReport["summary"], "quarantinedTokens" | "firstEmittedBlock" | "lastEmittedBlock">;
} {
  const rows = database.prepare(`
    SELECT pool_address, token_address, amm_version, pool_created_block,
      block_number, transaction_index, log_index, event_recipient, side
    FROM swaps INDEXED BY swaps_block_tx_idx
    WHERE block_number >= ? AND block_number < ?
    ORDER BY block_number, transaction_index, log_index, pool_address
  `).iterate(
    REPEAT_CONFIRMATION_FIRST_BLOCK - REPEAT_CONFIRMATION_TRAILING_BLOCKS,
    REPEAT_CONFIRMATION_LAST_BLOCK,
  ) as IterableIterator<SwapRow>;
  const iterator = rows[Symbol.iterator]();
  let next = iterator.next();
  const states = new Map<string, PoolState>();
  const active = new Set<PoolState>();
  const histories = new Map<string, number[]>();
  const crossedThreshold = new Set<string>();
  const usedTokens = new Set<string>();
  const cases: RepeatConfirmationReplayCase[] = [];
  let observationBlocks = 0;
  let globalRankOneGatePasses = 0;
  let confirmationThresholdCrossings = 0;
  let skippedNoControl = 0;
  let skippedUsedSelected = 0;
  let skippedUsedControl = 0;
  for (
    let observationBlock = REPEAT_CONFIRMATION_FIRST_BLOCK;
    observationBlock <= REPEAT_CONFIRMATION_LAST_BLOCK;
    observationBlock += REPEAT_CONFIRMATION_CADENCE_BLOCKS
  ) {
    while (!next.done && next.value.block_number < observationBlock) {
      applySwap(states, active, next.value);
      next = iterator.next();
    }
    for (const state of [...active]) {
      expirePoolState(state, active, observationBlock - REPEAT_CONFIRMATION_TRAILING_BLOCKS);
    }
    observationBlocks += 1;
    const ranked = rankCandidates(active, observationBlock, model, quarantine);
    const top = ranked[0];
    if (top === undefined || !top.gatePredicates.passesAll) continue;
    globalRankOneGatePasses += 1;
    const key = top.tokenAddress.toLowerCase();
    const confirmationBlocks = (histories.get(key) ?? [])
      .filter((block) => block >= observationBlock - REPEAT_CONFIRMATION_WINDOW_BLOCKS);
    confirmationBlocks.push(observationBlock);
    histories.set(key, confirmationBlocks);
    if (confirmationBlocks.length < REPEAT_CONFIRMATION_REQUIRED) continue;
    if (crossedThreshold.has(key)) continue;
    crossedThreshold.add(key);
    confirmationThresholdCrossings += 1;
    if (usedTokens.has(key)) {
      skippedUsedSelected += 1;
      continue;
    }
    const control = ranked.slice(1).find((candidate) => !candidate.gatePredicates.passesAll);
    if (control === undefined) {
      skippedNoControl += 1;
      continue;
    }
    if (usedTokens.has(control.tokenAddress.toLowerCase())) {
      skippedUsedControl += 1;
      continue;
    }
    const pairId = `repeat-confirmation-${createHash("sha256").update(
      `${observationBlock}:${key}:${control.tokenAddress.toLowerCase()}`,
    ).digest("hex").slice(0, 20)}`;
    const common = {
      pairId,
      evaluationKind: "repeat_confirmation_development_replay" as const,
      decisionBlock: observationBlock,
      entryBlockNumber: observationBlock,
      exitBlockNumber: observationBlock + REPEAT_CONFIRMATION_EXIT_DELAY_BLOCKS,
      quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    } as const;
    cases.push(
      toReplayCase(top, "selected", `${pairId}-selected`, common, confirmationBlocks),
      toReplayCase(
        control,
        "control",
        `${pairId}-control`,
        common,
        (histories.get(control.tokenAddress.toLowerCase()) ?? [])
          .filter((block) => block >= observationBlock - REPEAT_CONFIRMATION_WINDOW_BLOCKS),
      ),
    );
    usedTokens.add(key);
    usedTokens.add(control.tokenAddress.toLowerCase());
  }
  return {
    cases,
    summary: {
      observationBlocks,
      globalRankOneGatePasses,
      confirmationThresholdCrossings,
      emittedPairs: cases.length / 2,
      skippedNoControl,
      skippedUsedSelected,
      skippedUsedControl,
    },
  };
}

function rankCandidates(
  active: ReadonlySet<PoolState>,
  observationBlock: number,
  model: PublicRankerScoringModel,
  quarantine: ReadonlySet<string>,
): RankedCandidate[] {
  const routes = new Map<string, RankedCandidate>();
  for (const state of active) {
    if (quarantine.has(state.tokenAddress) || state.createdBlock >= observationBlock) continue;
    const priorSwaps = state.priorBuys + state.priorSells + state.priorAmbiguous;
    if (priorSwaps <= 0) continue;
    const lastSwapBlock = state.swaps.at(-1)!.blockNumber;
    const causalFeatures: RepeatConfirmationFeatures = {
      cutoffBlock: observationBlock - 1,
      poolAgeBlocks: observationBlock - state.createdBlock,
      priorSwaps,
      priorBuys: state.priorBuys,
      priorSells: state.priorSells,
      distinctPriorRecipients: state.recipients.size,
      lastSwapBlock,
      buyShareBps: Math.trunc(state.priorBuys * 10_000 / priorSwaps),
      recencyBlocks: observationBlock - lastSwapBlock,
    };
    const candidate: RankedCandidate = {
      poolAddress: getAddress(state.poolAddress),
      tokenAddress: getAddress(state.tokenAddress),
      ammVersion: state.ammVersion,
      modelRank: 0,
      modelScore: scorePublicRankerInput({
        poolAgeBlocks: causalFeatures.poolAgeBlocks,
        priorSwaps: causalFeatures.priorSwaps,
        buyShareBps: causalFeatures.buyShareBps,
        recencyBlocks: causalFeatures.recencyBlocks,
        distinctPriorRecipients: causalFeatures.distinctPriorRecipients,
      }, model),
      causalFeatures,
      gatePredicates: gatePredicates(causalFeatures),
    };
    const old = routes.get(state.tokenAddress);
    if (old === undefined || compareRoutes(candidate, old) < 0) routes.set(state.tokenAddress, candidate);
  }
  return [...routes.values()]
    .sort((left, right) => right.modelScore - left.modelScore
      || left.tokenAddress.toLowerCase().localeCompare(right.tokenAddress.toLowerCase()))
    .map((candidate, index) => ({ ...candidate, modelRank: index + 1 }));
}

function compareRoutes(left: RankedCandidate, right: RankedCandidate): number {
  return left.causalFeatures.recencyBlocks - right.causalFeatures.recencyBlocks
    || right.causalFeatures.priorSwaps - left.causalFeatures.priorSwaps
    || left.poolAddress.toLowerCase().localeCompare(right.poolAddress.toLowerCase());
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

function toReplayCase(
  candidate: RankedCandidate,
  role: "selected" | "control",
  caseId: string,
  common: Pick<RepeatConfirmationReplayCase,
    "pairId" | "evaluationKind" | "decisionBlock" | "entryBlockNumber" | "exitBlockNumber" | "quoteAddress" | "amountInRaw">,
  confirmationBlocks: readonly number[],
): RepeatConfirmationReplayCase {
  return {
    caseId,
    ...common,
    role,
    modelRank: candidate.modelRank,
    modelScore: candidate.modelScore,
    confirmationBlocks: [...confirmationBlocks],
    confirmationCount: confirmationBlocks.length,
    ammVersion: candidate.ammVersion,
    poolAddress: candidate.poolAddress,
    tokenAddress: candidate.tokenAddress,
    causalFeatures: candidate.causalFeatures,
    gatePredicates: candidate.gatePredicates,
  };
}

function applySwap(
  states: Map<string, PoolState>,
  active: Set<PoolState>,
  row: SwapRow,
): void {
  if (!ADDRESS.test(row.pool_address) || !ADDRESS.test(row.token_address) || !ADDRESS.test(row.event_recipient)) {
    throw new Error("Activity database contains a malformed address");
  }
  let state = states.get(row.pool_address.toLowerCase());
  if (state === undefined) {
    state = {
      poolAddress: row.pool_address.toLowerCase(),
      tokenAddress: row.token_address.toLowerCase(),
      ammVersion: row.amm_version,
      createdBlock: row.pool_created_block,
      swaps: [],
      head: 0,
      priorBuys: 0,
      priorSells: 0,
      priorAmbiguous: 0,
      recipients: new Map(),
    };
    states.set(state.poolAddress, state);
  } else if (state.tokenAddress !== row.token_address.toLowerCase()
    || state.ammVersion !== row.amm_version
    || state.createdBlock !== row.pool_created_block) {
    throw new Error(`Pool metadata changed for ${row.pool_address}`);
  }
  const recipient = row.event_recipient.toLowerCase();
  state.swaps.push({ blockNumber: row.block_number, side: row.side, recipient });
  if (row.side === "buy") state.priorBuys += 1;
  else if (row.side === "sell") state.priorSells += 1;
  else if (row.side === "ambiguous") state.priorAmbiguous += 1;
  else throw new Error(`Invalid swap side ${String(row.side)}`);
  state.recipients.set(recipient, (state.recipients.get(recipient) ?? 0) + 1);
  active.add(state);
}

function expirePoolState(state: PoolState, active: Set<PoolState>, minimumBlock: number): void {
  while (state.head < state.swaps.length && state.swaps[state.head]!.blockNumber < minimumBlock) {
    const expired = state.swaps[state.head++]!;
    if (expired.side === "buy") state.priorBuys -= 1;
    else if (expired.side === "sell") state.priorSells -= 1;
    else state.priorAmbiguous -= 1;
    const count = state.recipients.get(expired.recipient)! - 1;
    if (count === 0) state.recipients.delete(expired.recipient);
    else state.recipients.set(expired.recipient, count);
  }
  if (state.head === state.swaps.length) {
    state.swaps = [];
    state.head = 0;
    active.delete(state);
  } else if (state.head >= 256 && state.head * 2 >= state.swaps.length) {
    state.swaps = state.swaps.slice(state.head);
    state.head = 0;
  }
}

function readQuarantine(values: readonly unknown[]): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const [artifactIndex, value] of values.entries()) {
    const root = record(value, `quarantine[${artifactIndex}]`);
    if (root.schemaVersion !== 1 || !Array.isArray(root.cases)) {
      throw new Error(`Quarantine artifact ${artifactIndex} schema mismatch`);
    }
    for (const [caseIndex, candidate] of root.cases.entries()) {
      const row = record(candidate, `quarantine[${artifactIndex}].cases[${caseIndex}]`);
      if (typeof row.tokenAddress !== "string" || !ADDRESS.test(row.tokenAddress)) {
        throw new Error(`Quarantine token ${artifactIndex}:${caseIndex} is invalid`);
      }
      tokens.add(row.tokenAddress.toLowerCase());
    }
  }
  return tokens;
}

function parseConfiguration(value: unknown): FrozenConfiguration {
  const root = record(value, "configuration");
  const period = record(root.developmentPeriod, "configuration.developmentPeriod");
  const signal = record(root.signal, "configuration.signal");
  const execution = record(root.executionReplay, "configuration.executionReplay");
  if (root.schemaVersion !== 1
    || root.status !== "frozen_before_repeat_confirmation_cohort_materialization_or_exact_replay"
    || root.researchOnly !== true
    || root.promotionEligible !== false
    || period.firstObservationBlock !== REPEAT_CONFIRMATION_FIRST_BLOCK
    || period.lastObservationBlock !== REPEAT_CONFIRMATION_LAST_BLOCK
    || signal.observationCadenceBlocks !== REPEAT_CONFIRMATION_CADENCE_BLOCKS
    || signal.trailingFeatureWindowBlocks !== REPEAT_CONFIRMATION_TRAILING_BLOCKS
    || signal.confirmationWindowBlocks !== REPEAT_CONFIRMATION_WINDOW_BLOCKS
    || signal.requiredConfirmations !== REPEAT_CONFIRMATION_REQUIRED
    || execution.fixedQuoteNotionalRaw !== REPEAT_CONFIRMATION_AMOUNT_IN_RAW) {
    throw new Error("Repeat-confirmation configuration does not match the frozen development protocol");
  }
  assertPositiveInteger(root.generatedAt, "configuration.generatedAt");
  return value as FrozenConfiguration;
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const sourceReal = sources.map((path) => realpathSync(path));
  if (new Set(sourceReal).size !== sourceReal.length) throw new Error("Repeat-confirmation sources may not alias");
  for (const output of outputs) {
    if (sources.includes(output)) throw new Error("Repeat-confirmation output may not overwrite a source");
  }
  if (new Set(outputs).size !== outputs.length) throw new Error("Repeat-confirmation outputs must be distinct");
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertPositiveInteger(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new TypeError(`${field} must be a positive integer`);
}

function fileIdentity(path: string): string {
  const stat = statSync(path);
  return `${realpathSync(path)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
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
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

function main(): void {
  const activityDatabasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const modelPath = process.argv[3] ?? "data/research/searcher-public-ranker-5eb1-development-v1.json";
  const configurationPath = process.argv[4] ?? "config/searcher-repeat-confirmation-development-v1.json";
  const firstQuarantinePath = process.argv[5] ?? "data/research/searcher-public-ranker-exogenous-replay-v1.json";
  const secondQuarantinePath = process.argv[6] ?? "data/research/searcher-public-gated-replay-v2.json";
  const outputManifestPath = process.argv[7] ?? "data/research/searcher-repeat-confirmation-development-v1.json";
  const outputReportPath = process.argv[8] ?? "data/research/searcher-repeat-confirmation-development-v1-report.json";
  const result = selectSearcherRepeatConfirmationDevelopment({
    activityDatabasePath,
    modelPath,
    configurationPath,
    quarantineManifestPaths: [firstQuarantinePath, secondQuarantinePath],
    outputManifestPath,
    outputReportPath,
  });
  process.stdout.write(`${JSON.stringify({
    outputManifestPath: resolve(outputManifestPath),
    outputReportPath: resolve(outputReportPath),
    pairs: result.report.summary.emittedPairs,
    summary: result.report.summary,
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
