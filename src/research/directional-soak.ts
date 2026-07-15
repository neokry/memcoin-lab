import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { decodeAbiParameters, getAddress, type Address, type Hex } from "viem";
import { loadConfig } from "../config.js";
import { CHAIN_ID, FACTORIES, QUOTE_TOKENS } from "../constants.js";
import { ACTIVITY_TOPICS, FACTORY_TOPICS } from "../history/cryo.js";
import { decodeFactoryLog } from "../scanner/discovery.js";
import { RpcClient, type RpcLog } from "../sources/rpc.js";
import type { PoolRecord } from "../types.js";
import { buildDirectionalRegimeEpoch, type DirectionalRegimeEpoch } from "./build-directional-market-regimes.js";
import type { HistoricalSwapRow } from "./directional-prechain-stream.js";

const HISTORY_BLOCKS = 9_000;
const FEATURE_BLOCKS = 3_000;
const CONFIRMATIONS = 3;
const CADENCE = 100;
const EPOCH_OFFSET = 92;
const CHUNK_BLOCKS = 100;
const CHUNK_DELAY_MS = 250;
const POLL_MS = 1_000;
const FAILURE_BACKOFF_MS = 5_000;
const WITNESS_TIMEOUT_MS = 3_000;
const WITNESS_DEGRADED_LAG_BLOCKS = 25;
// A getLogs request may legitimately occupy most of the 15-second RPC timeout.
// Do not flap to the witness while the primary still has a normal request in
// flight; explicit failures and a full decision-epoch lag still fail over.
const SOURCE_STALE_MS = 30_000;
const FAILOVER_HEAD_LAG_BLOCKS = 100;
const DIGEST_RETENTION_BLOCKS = 500;
const PERSIST_BATCH_MS = 5_000;
const CHECKPOINT_TELEMETRY_ROWS = 100;
const CHECKPOINT_EPOCH_ROWS = 10;
const WETH = QUOTE_TOKENS.weth.toLowerCase();

export type SourceName = "primary" | "secondary";

interface SoakEvent { readonly id: string; readonly row: HistoricalSwapRow }
interface SoakCandidate {
  readonly decisionBlock: number;
  readonly detectedAt: number;
  readonly safeHead: number;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly detectionLagBlocks: number;
  readonly source?: SourceName;
  status: "pending_secondary_witness" | "pending_cross_rpc_witness" | "reconciled_not_executed" | "suppressed_secondary_timeout" | "recovered_late_not_executable";
  witnessedAt: number | null;
  witnessLatencyMs: number | null;
}
interface SoakEpochObservation {
  readonly decisionBlock: number;
  readonly primaryDetectedAt: number;
  readonly primarySafeHead: number;
  readonly source?: SourceName;
  witnessedAt: number | null;
}
interface SoakSuppression { readonly observedAt: number; readonly fromBlock: number; readonly toBlock: number; readonly reason: string }
interface SoakSourceTransition { readonly observedAt: number; readonly from: SourceName; readonly to: SourceName; readonly reason: string; readonly lastLogAgreedBlock: number | null }
interface SoakTelemetryCounts { epochs: number; candidates: number; suppressions: number; sourceTransitions: number }
interface SourceState {
  cursorBlock: number;
  observedHead: number | null;
  safeHead: number | null;
  updatedAt: number | null;
  lastError: string | null;
  readonly blockLogDigests: Record<string, string>;
  events: SoakEvent[];
  readonly firstSwapBlocks: Record<string, number>;
}
interface SoakStateV2 {
  readonly schemaVersion: 2;
  readonly chainId: typeof CHAIN_ID;
  readonly mode: "read_only_primary_with_continuous_secondary_witness_soak";
  readonly startedAt: number;
  observationStartedAt: number | null;
  updatedAt: number;
  bootstrapBlock: number;
  readonly sources: Record<SourceName, SourceState>;
  lastDecisionBlock: number | null;
  previousLeader: string | null;
  previousPersistence: number;
  lastCandidateBlock: number | null;
  readonly usedCandidateTokens: string[];
  readonly firstSwapBlocks: Record<string, number>;
  readonly dynamicPools: PoolRecord[];
  events: SoakEvent[];
  readonly epochs: DirectionalRegimeEpoch[];
  readonly epochObservations: SoakEpochObservation[];
  readonly candidates: SoakCandidate[];
  readonly suppressions: SoakSuppression[];
  activeSource: SourceName;
  sourceTransitions: SoakSourceTransition[];
  telemetryCounts: SoakTelemetryCounts;
  rpcCalls: number;
  rpcFailures: number;
  lastLogAgreedBlock: number | null;
  lastAgreedHead: number | null;
  lastAgreedHeadHash: string | null;
  logDisagreementBlock: number | null;
  headDisagreementBlock: number | null;
  status: "bootstrapping" | "observing" | "degraded" | "halted";
}

interface SoakStateV1 {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly startedAt: number;
  observationStartedAt?: number | null;
  updatedAt: number;
  bootstrapBlock: number;
  cursorBlock: number;
  lastDecisionBlock: number | null;
  previousLeader: string | null;
  previousPersistence: number;
  lastCandidateBlock: number | null;
  readonly usedCandidateTokens: string[];
  readonly firstSwapBlocks: Record<string, number>;
  readonly dynamicPools: PoolRecord[];
  events: SoakEvent[];
  readonly epochs: DirectionalRegimeEpoch[];
  readonly candidates: readonly (Omit<SoakCandidate, "status" | "witnessedAt" | "witnessLatencyMs"> & { readonly status: string })[];
  readonly suppressions: SoakSuppression[];
  rpcCalls: number;
  rpcFailures: number;
  lastAgreedHead: number | null;
  lastAgreedHeadHash: string | null;
}

interface CountingObserver { calls: number; failures: number; onCall(method: string): void; onFailure(method: string): void }
interface SourceLogs { readonly factories: RpcLog[]; readonly swaps: RpcLog[] }

export async function runDirectionalSoak(): Promise<void> {
  const config = loadConfig();
  if (config.archiveRpcUrl === null) throw new Error("Two-RPC soak requires the independently configured archive RPC");
  if (config.archiveRpcUrl === config.publicRpcUrl) throw new Error("Two-RPC soak endpoints must differ");
  const statePath = resolve(process.env.DIRECTIONAL_SOAK_STATE_PATH ?? "data/research/directional-soak-v1/state.json");
  const telemetryPath = resolve(process.env.DIRECTIONAL_SOAK_TELEMETRY_PATH ?? `${statePath.replace(/\.json$/u, "")}.sqlite`);
  const poolSeedPath = resolve(process.env.DIRECTIONAL_SOAK_POOL_SEED_PATH ?? "data/history/full/pools.json");
  const seed = JSON.parse(readFileSync(poolSeedPath, "utf8")) as PoolRecord[];
  const poolMap = new Map(seed.map((pool) => [pool.address.toLowerCase(), pool]));
  const state = loadDirectionalSoakState(statePath);
  for (const pool of state.dynamicPools) poolMap.set(pool.address.toLowerCase(), pool);
  const observer: CountingObserver = {
    calls: state.rpcCalls,
    failures: state.rpcFailures,
    onCall() { this.calls += 1; },
    onFailure() { this.failures += 1; },
  };
  // The paid Alchemy endpoint is the measured low-latency feed. Robinhood's
  // independent public endpoint remains the continuously tailed safety witness.
  const primary = new RpcClient(config.archiveRpcUrl, observer, { maxAttempts: 5, timeoutMs: 15_000 });
  const secondary = new RpcClient(config.publicRpcUrl, observer, { maxAttempts: 5, timeoutMs: 15_000 });
  installReadOnlyGuard(primary, "primary");
  installReadOnlyGuard(secondary, "secondary");
  const telemetry = new DirectionalSoakTelemetryStore(telemetryPath);
  telemetry.initialize(state);
  const persistence = batchedWriter(statePath, state, observer, telemetry);
  const persist = persistence.schedule;
  const shutdown = (): void => {
    persistence.flushNow();
    telemetry.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  persistence.flushNow();

  if (state.bootstrapBlock === 0) {
    const [primaryHead, secondaryHead] = await Promise.all([primary.getBlockNumber(), secondary.getBlockNumber()]);
    const commonSafeHead = Math.min(primaryHead, secondaryHead) - CONFIRMATIONS;
    if (commonSafeHead <= 0) throw new Error("RPC heads are not usable");
    state.bootstrapBlock = Math.max(0, commonSafeHead - HISTORY_BLOCKS);
    state.sources.primary.cursorBlock = state.bootstrapBlock;
    state.sources.secondary.cursorBlock = state.bootstrapBlock;
    persistence.flushNow();
  }

  await Promise.all([
    runSourceWorker("primary", primary, poolMap, state, persist),
    runSourceWorker("secondary", secondary, poolMap, state, persist),
    runWitnessWorker(primary, secondary, poolMap, state, persist),
  ]);
}

async function runSourceWorker(
  source: SourceName,
  rpc: RpcClient,
  poolMap: Map<string, PoolRecord>,
  state: SoakStateV2,
  persist: () => Promise<void>,
): Promise<never> {
  const sourceState = state.sources[source];
  while (true) {
    try {
      sourceState.observedHead = await rpc.getBlockNumber();
      sourceState.safeHead = sourceState.observedHead - CONFIRMATIONS;
      sourceState.lastError = null;
      sourceState.updatedAt = Date.now();
      while (sourceState.cursorBlock <= sourceState.safeHead) {
        const fromBlock = sourceState.cursorBlock;
        const toBlock = Math.min(sourceState.safeHead, fromBlock + CHUNK_BLOCKS - 1);
        const logs = await fetchSourceChunk(rpc, fromBlock, toBlock);
        recordBlockLogDigests(sourceState.blockLogDigests, logs, fromBlock, toBlock);
        ingestSourceLogs(state, source, poolMap, logs, toBlock);
        sourceState.cursorBlock = toBlock + 1;
        sourceState.updatedAt = Date.now();
        evaluateAvailableEpochs(state);
        updateStatus(state);
        await persist();
        await delay(CHUNK_DELAY_MS);
      }
      evaluateAvailableEpochs(state);
      updateStatus(state);
      await persist();
      await delay(POLL_MS);
    } catch (error) {
      sourceState.lastError = safeError(error);
      sourceState.updatedAt = Date.now();
      suppress(state, sourceState.cursorBlock, sourceState.cursorBlock, `${source}_poll_failure:${sourceState.lastError}`);
      evaluateAvailableEpochs(state);
      updateStatus(state);
      await persist();
      await delay(FAILURE_BACKOFF_MS);
    }
  }
}

async function runWitnessWorker(
  primary: RpcClient,
  secondary: RpcClient,
  poolMap: Map<string, PoolRecord>,
  state: SoakStateV2,
  persist: () => Promise<void>,
): Promise<never> {
  while (true) {
    try {
      if (state.logDisagreementBlock !== null) {
        const block = state.logDisagreementBlock;
        const [left, right] = await Promise.all([
          fetchSourceChunk(primary, block, block), fetchSourceChunk(secondary, block, block),
        ]);
        recordBlockLogDigests(state.sources.primary.blockLogDigests, left, block, block);
        recordBlockLogDigests(state.sources.secondary.blockLogDigests, right, block, block);
        replaceSourceBlockLogs(state, "primary", poolMap, left, block);
        replaceSourceBlockLogs(state, "secondary", poolMap, right, block);
        if (state.sources.primary.blockLogDigests[String(block)] === state.sources.secondary.blockLogDigests[String(block)]) {
          state.logDisagreementBlock = null;
        }
      }
      reconcileAvailableLogDigests(state);
      reconcileDecodedTapes(state);
      const commonProcessedHead = Math.min(
        state.sources.primary.safeHead ?? -1,
        state.sources.secondary.safeHead ?? -1,
        state.sources.primary.cursorBlock - 1,
        state.sources.secondary.cursorBlock - 1,
      );
      const pendingCheckpoint = state.epochObservations
        .filter((observation) => observation.witnessedAt === null
          && observation.decisionBlock + CONFIRMATIONS <= commonProcessedHead)
        .at(-1)?.decisionBlock;
      if (pendingCheckpoint !== undefined) {
        const checkpointBlock = pendingCheckpoint + CONFIRMATIONS;
        const [left, right] = await Promise.all([
          primary.getBlockReference(checkpointBlock), secondary.getBlockReference(checkpointBlock),
        ]);
        if (left.hash.toLowerCase() !== right.hash.toLowerCase()) {
          if (state.headDisagreementBlock !== checkpointBlock) {
            suppress(state, checkpointBlock, checkpointBlock, "rpc_block_hash_disagreement");
          }
          state.headDisagreementBlock = checkpointBlock;
        } else {
          state.lastAgreedHead = checkpointBlock;
          state.lastAgreedHeadHash = left.hash;
          state.headDisagreementBlock = null;
        }
      }
      reconcileEpochObservations(state);
      pruneLogDigests(state);
      updateStatus(state);
      await persist();
      await delay(POLL_MS);
    } catch (error) {
      suppress(state, state.lastLogAgreedBlock ?? state.bootstrapBlock, state.lastLogAgreedBlock ?? state.bootstrapBlock, `witness_poll_failure:${safeError(error)}`);
      updateStatus(state);
      await persist();
      await delay(FAILURE_BACKOFF_MS);
    }
  }
}

async function fetchSourceChunk(rpc: RpcClient, fromBlock: number, toBlock: number): Promise<SourceLogs> {
  const factories = await rpc.getGroupedLogs({
    addresses: [FACTORIES.v2, FACTORIES.v3],
    topic0s: [FACTORY_TOPICS.v2, FACTORY_TOPICS.v3],
    fromBlock,
    toBlock,
  });
  const swaps = await rpc.getTopicSetLogs({
    topic0s: [ACTIVITY_TOPICS.v2.swap, ACTIVITY_TOPICS.v3.swap],
    fromBlock,
    toBlock,
  });
  return { factories: normalizeLogs(factories), swaps: normalizeLogs(swaps) };
}

function ingestSourceLogs(state: SoakStateV2, source: SourceName, poolMap: Map<string, PoolRecord>, logs: SourceLogs, processedThroughBlock: number): void {
  const sourceState = state.sources[source];
  for (const factoryLog of logs.factories) {
    const version = factoryLog.address.toLowerCase() === FACTORIES.v2.toLowerCase() ? "v2" : "v3";
    const pool = decodeFactoryLog(factoryLog, version);
    if (!poolMap.has(pool.address.toLowerCase())) state.dynamicPools.push(pool);
    poolMap.set(pool.address.toLowerCase(), pool);
  }
  for (const log of logs.swaps) {
    const pool = poolMap.get(log.address.toLowerCase());
    if (pool === undefined || !isCanonicalWethPool(pool) || pool.createdBlock === null || pool.createdBlock < state.bootstrapBlock) continue;
    const event = decodeSwap(log, pool);
    const existingFirst = sourceState.firstSwapBlocks[pool.address.toLowerCase()];
    sourceState.firstSwapBlocks[pool.address.toLowerCase()] = existingFirst === undefined
      ? event.row.block_number : Math.min(existingFirst, event.row.block_number);
    sourceState.events.push(event);
  }
  sourceState.events = retainProcessedEventWindow(deduplicateEvents(sourceState.events), processedThroughBlock);
}

function replaceSourceBlockLogs(state: SoakStateV2, source: SourceName, poolMap: Map<string, PoolRecord>, logs: SourceLogs, block: number): void {
  state.sources[source].events = state.sources[source].events.filter((event) => event.row.block_number !== block);
  ingestSourceLogs(state, source, poolMap, logs, state.sources[source].cursorBlock - 1);
}

function evaluateAvailableEpochs(state: SoakStateV2): void {
  if (state.logDisagreementBlock !== null || state.headDisagreementBlock !== null) return;
  const source = selectEvaluationSource(state);
  if (source === null) return;
  const sourceState = state.sources[source];
  const safeHead = sourceState.safeHead!;
  const availableHead = Math.min(safeHead, sourceState.cursorBlock - 1);
  const decisions = pendingDecisionBlocks(state.lastDecisionBlock, availableHead);
  if (decisions.length === 0) return;
  if (state.activeSource !== source) {
    state.sourceTransitions.push({
      observedAt: Date.now(),
      from: state.activeSource,
      to: source,
      reason: source === "primary" ? "primary_recovered" : "primary_unhealthy_or_stale",
      lastLogAgreedBlock: state.lastLogAgreedBlock,
    });
    if (state.sourceTransitions.length > 10_000) state.sourceTransitions.splice(0, state.sourceTransitions.length - 10_000);
    state.activeSource = source;
  }
  for (const decisionBlock of decisions) evaluateEpoch(state, source, decisionBlock, safeHead);
}

function evaluateEpoch(state: SoakStateV2, source: SourceName, decisionBlock: number, safeHead: number): void {
  const sourceState = state.sources[source];
  const rows = sourceState.events.map((event) => ({
    ...event.row,
    first_swap_block: sourceState.firstSwapBlocks[event.row.pool_address] ?? event.row.first_swap_block,
  }));
  const epoch = buildDirectionalRegimeEpoch(rows, {
    decisionBlock,
    shortBlocks: 600,
    baselineBlocks: 2_400,
    maximumLaunchAgeBlocks: 9_000,
    topMembersPerEpoch: 10,
    previousLeader: state.previousLeader,
    previousDecisionBlock: state.lastDecisionBlock,
    previousPersistence: state.previousPersistence,
    cadenceBlocks: CADENCE,
  });
  const detectedAt = Date.now();
  state.epochs.push(epoch);
  state.epochObservations.push({ decisionBlock, primaryDetectedAt: detectedAt, primarySafeHead: safeHead, source, witnessedAt: null });
  if (state.epochs.length > 2_000) state.epochs.splice(0, state.epochs.length - 2_000);
  if (state.epochObservations.length > 2_000) state.epochObservations.splice(0, state.epochObservations.length - 2_000);
  state.lastDecisionBlock = decisionBlock;
  state.previousLeader = epoch.leaderTokenAddress;
  state.previousPersistence = epoch.leaderPersistenceEpochs;
  state.observationStartedAt ??= detectedAt;
  const leader = epoch.members[0];
  if (leader !== undefined && leader.ammVersion === "v3" && passesBroadGate(epoch, leader)
    && (state.lastCandidateBlock === null || decisionBlock - state.lastCandidateBlock >= 500)
    && !state.usedCandidateTokens.includes(leader.tokenAddress)) {
    state.candidates.push({
      decisionBlock,
      detectedAt,
      safeHead,
      tokenAddress: leader.tokenAddress,
      poolAddress: leader.poolAddress,
      detectionLagBlocks: safeHead - decisionBlock,
      source,
      status: decisionBlock < latestEpochAtOrBefore(safeHead) ? "recovered_late_not_executable" : "pending_cross_rpc_witness",
      witnessedAt: null,
      witnessLatencyMs: null,
    });
    if (decisionBlock < latestEpochAtOrBefore(safeHead)) {
      suppress(state, decisionBlock, decisionBlock, "candidate_recovered_after_execution_deadline");
    }
    state.lastCandidateBlock = decisionBlock;
    state.usedCandidateTokens.push(leader.tokenAddress);
  }
}

export function pendingDecisionBlocks(lastDecisionBlock: number | null, safeHead: number): number[] {
  const latest = latestEpochAtOrBefore(safeHead);
  if (lastDecisionBlock === null) return [latest];
  const decisions: number[] = [];
  for (let decisionBlock = lastDecisionBlock + CADENCE; decisionBlock <= latest; decisionBlock += CADENCE) {
    decisions.push(decisionBlock);
  }
  return decisions;
}

function selectEvaluationSource(state: SoakStateV2): SourceName | null {
  return chooseEvaluationSource({
    lastDecisionBlock: state.lastDecisionBlock,
    now: Date.now(),
    primary: sourceAvailability(state.sources.primary),
    secondary: sourceAvailability(state.sources.secondary),
  });
}

interface EvaluationSourceAvailability {
  readonly safeHead: number | null;
  readonly processedThrough: number;
  readonly updatedAt: number | null;
  readonly lastError: string | null;
}

function sourceAvailability(source: SourceState): EvaluationSourceAvailability {
  return { safeHead: source.safeHead, processedThrough: source.cursorBlock - 1, updatedAt: source.updatedAt, lastError: source.lastError };
}

export function chooseEvaluationSource(input: {
  readonly lastDecisionBlock: number | null;
  readonly now: number;
  readonly primary: EvaluationSourceAvailability;
  readonly secondary: EvaluationSourceAvailability;
}): SourceName | null {
  const healthy = (source: SourceName): boolean => {
    const candidate = input[source];
    return candidate.safeHead !== null
      && candidate.lastError === null
      && candidate.updatedAt !== null
      && input.now - candidate.updatedAt <= SOURCE_STALE_MS;
  };
  const processedThrough = (source: SourceName): number => Math.min(input[source].safeHead ?? -1, input[source].processedThrough);
  const ready = (source: SourceName): boolean => healthy(source)
    && pendingDecisionBlocks(input.lastDecisionBlock, processedThrough(source)).length > 0;

  if (ready("primary")) return "primary";
  if (!ready("secondary")) return null;
  if (!healthy("primary")) return "secondary";
  return processedThrough("secondary") - processedThrough("primary") > FAILOVER_HEAD_LAG_BLOCKS
    ? "secondary"
    : null;
}

function reconcileAvailableLogDigests(state: SoakStateV2): void {
  const maximumComparableBlock = Math.min(state.sources.primary.cursorBlock, state.sources.secondary.cursorBlock) - 1;
  let block = (state.lastLogAgreedBlock ?? state.bootstrapBlock - 1) + 1;
  while (block <= maximumComparableBlock) {
    const primaryDigest = state.sources.primary.blockLogDigests[String(block)];
    const secondaryDigest = state.sources.secondary.blockLogDigests[String(block)];
    if (primaryDigest === undefined || secondaryDigest === undefined) return;
    if (primaryDigest !== secondaryDigest) {
      if (state.logDisagreementBlock !== block) suppress(state, block, block, "canonical_log_set_disagreement");
      state.logDisagreementBlock = block;
      return;
    }
    state.lastLogAgreedBlock = block;
    if (state.logDisagreementBlock === block) state.logDisagreementBlock = null;
    block += 1;
  }
}

function reconcileDecodedTapes(state: SoakStateV2): void {
  if (state.lastLogAgreedBlock === null) return;
  const fromBlock = Math.max(state.bootstrapBlock, state.lastLogAgreedBlock - DIGEST_RETENTION_BLOCKS);
  const disagreement = findFirstEventTapeDisagreement(
    state.sources.primary.events,
    state.sources.secondary.events,
    fromBlock,
    state.lastLogAgreedBlock,
  );
  if (disagreement !== null) {
    if (state.logDisagreementBlock !== disagreement) suppress(state, disagreement, disagreement, "canonical_decoded_tape_disagreement");
    state.logDisagreementBlock = disagreement;
  }
}

export function findFirstEventTapeDisagreement<T extends { readonly id: string; readonly row: { readonly block_number: number } }>(
  primary: readonly T[],
  secondary: readonly T[],
  fromBlock: number,
  toBlock: number,
): number | null {
  const byBlock = (events: readonly T[]): Map<number, string> => {
    const ids = new Map<number, string[]>();
    for (const event of events) {
      if (event.row.block_number < fromBlock || event.row.block_number > toBlock) continue;
      const rows = ids.get(event.row.block_number) ?? [];
      rows.push(event.id);
      ids.set(event.row.block_number, rows);
    }
    return new Map([...ids].map(([block, rows]) => [block, rows.sort().join("\n")]));
  };
  const left = byBlock(primary);
  const right = byBlock(secondary);
  for (let block = fromBlock; block <= toBlock; block += 1) {
    if ((left.get(block) ?? "") !== (right.get(block) ?? "")) return block;
  }
  return null;
}

function reconcileEpochObservations(state: SoakStateV2): void {
  const now = Date.now();
  const witnessedDecisionBlock = Math.min(
    (state.lastLogAgreedBlock ?? -1) + 1,
    (state.lastAgreedHead ?? -1) - CONFIRMATIONS,
  );
  for (const observation of state.epochObservations) {
    if (observation.witnessedAt === null && observation.decisionBlock <= witnessedDecisionBlock) observation.witnessedAt = now;
  }
  for (const candidate of state.candidates) {
    if (candidate.status !== "pending_secondary_witness" && candidate.status !== "pending_cross_rpc_witness") continue;
    if (now - candidate.detectedAt > WITNESS_TIMEOUT_MS) {
      candidate.status = "suppressed_secondary_timeout";
      suppress(state, candidate.decisionBlock, candidate.decisionBlock, "secondary_witness_timeout");
    } else if (candidate.decisionBlock <= witnessedDecisionBlock) {
      candidate.status = "reconciled_not_executed";
      candidate.witnessedAt = now;
      candidate.witnessLatencyMs = now - candidate.detectedAt;
    }
  }
}

function recordBlockLogDigests(target: Record<string, string>, logs: SourceLogs, fromBlock: number, toBlock: number): void {
  const byBlock = new Map<number, RpcLog[]>();
  for (const log of [...logs.factories, ...logs.swaps]) {
    const block = Number.parseInt(log.blockNumber, 16);
    const rows = byBlock.get(block) ?? [];
    rows.push(log);
    byBlock.set(block, rows);
  }
  for (let block = fromBlock; block <= toBlock; block += 1) {
    target[String(block)] = hashText(logIdentity(normalizeLogs(byBlock.get(block) ?? [])));
  }
}

export function findFirstLogDigestDisagreement(
  primary: Readonly<Record<string, string>>,
  secondary: Readonly<Record<string, string>>,
  fromBlock: number,
  toBlock: number,
): number | null {
  for (let block = fromBlock; block <= toBlock; block += 1) {
    const left = primary[String(block)];
    const right = secondary[String(block)];
    if (left === undefined || right === undefined || left !== right) return block;
  }
  return null;
}

function pruneLogDigests(state: SoakStateV2): void {
  if (state.lastLogAgreedBlock === null) return;
  const minimumBlock = state.lastLogAgreedBlock - DIGEST_RETENTION_BLOCKS;
  for (const source of ["primary", "secondary"] as const) {
    for (const key of Object.keys(state.sources[source].blockLogDigests)) {
      if (Number(key) < minimumBlock) delete state.sources[source].blockLogDigests[key];
    }
  }
}

function passesBroadGate(epoch: DirectionalRegimeEpoch, leader: DirectionalRegimeEpoch["members"][number]): boolean {
  return BigInt(leader.shortBuyQuoteRaw) >= 25_000_000_000_000_000n
    && (epoch.leaderMarketBuyShareBps ?? -1) >= 2_000
    && (epoch.leaderToSecondBuyFlowBps ?? -1) >= 12_500
    && epoch.marketBuyShareBps >= 5_500
    && epoch.leaderPersistenceEpochs >= 2
    && leader.shortBuyShareBps >= 6_500
    && leader.shortSwaps >= 10
    && leader.shortRecipients >= 5
    && leader.recencyBlocks <= 3
    && (BigInt(leader.baselineBuyQuoteRaw) === 0n || (leader.buyRateAccelerationBps ?? -1) >= 11_000);
}

function decodeSwap(log: RpcLog, pool: PoolRecord): SoakEvent {
  const quoteIndex = pool.token0.toLowerCase() === WETH ? 0 : 1;
  let quoteDelta: bigint;
  if (pool.ammVersion === "v2") {
    const values = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], log.data);
    quoteDelta = BigInt(values[quoteIndex]!) - BigInt(values[quoteIndex + 2]!);
  } else {
    const values = decodeAbiParameters([{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }], log.data);
    quoteDelta = BigInt(values[quoteIndex]);
  }
  const blockNumber = Number.parseInt(log.blockNumber, 16);
  const transactionIndex = Number.parseInt(log.transactionIndex ?? "0x0", 16);
  const logIndex = Number.parseInt(log.logIndex, 16);
  const poolAddress = pool.address.toLowerCase();
  const tokenAddress = (quoteIndex === 0 ? pool.token1 : pool.token0).toLowerCase();
  const recipient = topicAddress(log.topics[2]);
  return {
    id: `${log.transactionHash.toLowerCase()}:${logIndex}:${poolAddress}`,
    row: {
      pool_address: poolAddress,
      token_address: tokenAddress,
      amm_version: pool.ammVersion,
      pool_created_block: pool.createdBlock ?? blockNumber,
      first_swap_block: blockNumber,
      block_number: blockNumber,
      transaction_index: transactionIndex,
      log_index: logIndex,
      side: quoteDelta > 0n ? "buy" : quoteDelta < 0n ? "sell" : "ambiguous",
      quote_delta_raw: quoteDelta.toString(),
      event_recipient: recipient,
    },
  };
}

export function loadDirectionalSoakState(path: string): SoakStateV2 {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SoakStateV1 | SoakStateV2;
    if (parsed.schemaVersion === 2) {
      parsed.logDisagreementBlock ??= null;
      parsed.headDisagreementBlock ??= null;
      const needsHotTapeMigration = !("events" in parsed.sources.primary) || !("events" in parsed.sources.secondary);
      const migrationCursor = Math.min(parsed.sources.primary.cursorBlock, parsed.sources.secondary.cursorBlock);
      for (const source of ["primary", "secondary"] as const) {
        const candidate = parsed.sources[source] as SourceState & { events?: SoakEvent[]; firstSwapBlocks?: Record<string, number> };
        candidate.events ??= parsed.events.map((event) => ({ ...event, row: { ...event.row } }));
        candidate.firstSwapBlocks ??= { ...parsed.firstSwapBlocks };
        if (needsHotTapeMigration) candidate.cursorBlock = migrationCursor;
      }
      parsed.activeSource ??= "primary";
      parsed.sourceTransitions ??= [];
      parsed.telemetryCounts ??= {
        epochs: parsed.epochs.length,
        candidates: parsed.candidates.length,
        suppressions: parsed.suppressions.length,
        sourceTransitions: parsed.sourceTransitions.length,
      };
      return parsed;
    }
    if (parsed.schemaVersion !== 1 || parsed.chainId !== CHAIN_ID) throw new Error("Unsupported directional soak state");
    const trustedThrough = parsed.cursorBlock - 1;
    return {
      schemaVersion: 2,
      chainId: CHAIN_ID,
      mode: "read_only_primary_with_continuous_secondary_witness_soak",
      startedAt: parsed.startedAt,
      observationStartedAt: parsed.observationStartedAt ?? null,
      updatedAt: parsed.updatedAt,
      bootstrapBlock: parsed.bootstrapBlock,
      sources: {
        primary: sourceState(parsed.cursorBlock, parsed.events, parsed.firstSwapBlocks),
        secondary: sourceState(parsed.cursorBlock, parsed.events, parsed.firstSwapBlocks),
      },
      lastDecisionBlock: parsed.lastDecisionBlock,
      previousLeader: parsed.previousLeader,
      previousPersistence: parsed.previousPersistence,
      lastCandidateBlock: parsed.lastCandidateBlock,
      usedCandidateTokens: parsed.usedCandidateTokens,
      firstSwapBlocks: parsed.firstSwapBlocks,
      dynamicPools: parsed.dynamicPools,
      events: parsed.events,
      epochs: parsed.epochs,
      epochObservations: parsed.epochs.map((epoch) => ({
        decisionBlock: epoch.decisionBlock,
        primaryDetectedAt: parsed.updatedAt,
        primarySafeHead: parsed.lastAgreedHead ?? epoch.decisionBlock,
        witnessedAt: parsed.updatedAt,
      })),
      candidates: parsed.candidates.map((candidate) => ({
        ...candidate,
        status: "reconciled_not_executed",
        witnessedAt: candidate.detectedAt,
        witnessLatencyMs: 0,
      })),
      suppressions: parsed.suppressions,
      activeSource: "primary",
      sourceTransitions: [],
      telemetryCounts: {
        epochs: parsed.epochs.length,
        candidates: parsed.candidates.length,
        suppressions: parsed.suppressions.length,
        sourceTransitions: 0,
      },
      rpcCalls: parsed.rpcCalls,
      rpcFailures: parsed.rpcFailures,
      lastLogAgreedBlock: trustedThrough,
      lastAgreedHead: parsed.lastAgreedHead,
      lastAgreedHeadHash: parsed.lastAgreedHeadHash,
      logDisagreementBlock: null,
      headDisagreementBlock: null,
      status: "bootstrapping",
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      schemaVersion: 2,
      chainId: CHAIN_ID,
      mode: "read_only_primary_with_continuous_secondary_witness_soak",
      startedAt: Date.now(),
      observationStartedAt: null,
      updatedAt: Date.now(),
      bootstrapBlock: 0,
      sources: { primary: sourceState(0), secondary: sourceState(0) },
      lastDecisionBlock: null,
      previousLeader: null,
      previousPersistence: 0,
      lastCandidateBlock: null,
      usedCandidateTokens: [],
      firstSwapBlocks: {},
      dynamicPools: [],
      events: [],
      epochs: [],
      epochObservations: [],
      candidates: [],
      suppressions: [],
      activeSource: "primary",
      sourceTransitions: [],
      telemetryCounts: { epochs: 0, candidates: 0, suppressions: 0, sourceTransitions: 0 },
      rpcCalls: 0,
      rpcFailures: 0,
      lastLogAgreedBlock: null,
      lastAgreedHead: null,
      lastAgreedHeadHash: null,
      logDisagreementBlock: null,
      headDisagreementBlock: null,
      status: "bootstrapping",
    };
  }
}

function sourceState(cursorBlock: number, events: readonly SoakEvent[] = [], firstSwapBlocks: Readonly<Record<string, number>> = {}): SourceState {
  return {
    cursorBlock,
    observedHead: null,
    safeHead: null,
    updatedAt: null,
    lastError: null,
    blockLogDigests: {},
    events: events.map((event) => ({ ...event, row: { ...event.row } })),
    firstSwapBlocks: { ...firstSwapBlocks },
  };
}

interface StoredDecisionState {
  readonly lastDecisionBlock: number | null;
  readonly previousLeader: string | null;
  readonly previousPersistence: number;
  readonly lastCandidateBlock: number | null;
  readonly usedCandidateTokens: readonly string[];
  readonly observationStartedAt: number | null;
}

interface JsonRow { readonly value_json: string }
interface StoredEpochRow { readonly decision_block: number; readonly epoch_json: string; readonly observation_json: string }
interface StoredCandidateRow { readonly candidate_json: string }
interface StoredSuppressionRow { readonly suppression_json: string }
interface StoredTransitionRow { readonly transition_json: string }

export class DirectionalSoakTelemetryStore {
  readonly #database: DatabaseSync;
  readonly #persistedEpochs = new Set<number>();
  readonly #persistedObservations = new Map<number, string>();

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#database = new DatabaseSync(path);
    this.#database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS epochs (
        decision_block INTEGER PRIMARY KEY,
        epoch_json TEXT NOT NULL,
        observation_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS candidates (
        decision_block INTEGER PRIMARY KEY,
        token_address TEXT NOT NULL,
        candidate_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS suppressions (
        observed_at INTEGER NOT NULL,
        from_block INTEGER NOT NULL,
        to_block INTEGER NOT NULL,
        reason TEXT NOT NULL,
        suppression_json TEXT NOT NULL,
        PRIMARY KEY (observed_at, from_block, to_block, reason)
      );
      CREATE TABLE IF NOT EXISTS source_transitions (
        observed_at INTEGER NOT NULL,
        from_source TEXT NOT NULL,
        to_source TEXT NOT NULL,
        transition_json TEXT NOT NULL,
        PRIMARY KEY (observed_at, from_source, to_source)
      );
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
    const rows = this.#database.prepare("SELECT decision_block, observation_json FROM epochs").all() as unknown as readonly Pick<StoredEpochRow, "decision_block" | "observation_json">[];
    for (const row of rows) {
      this.#persistedEpochs.add(row.decision_block);
      this.#persistedObservations.set(row.decision_block, row.observation_json);
    }
  }

  initialize(state: SoakStateV2): void {
    const storedDecision = this.#readDecisionState();
    if ((storedDecision?.lastDecisionBlock ?? -1) > (state.lastDecisionBlock ?? -1)) applyStoredDecisionState(state, storedDecision!);
    this.flush(state);
    this.#hydrateRecentTelemetry(state);
    compactRuntimeTelemetry(state);
  }

  flush(state: SoakStateV2): void {
    const observations = new Map(state.epochObservations.map((observation) => [observation.decisionBlock, observation]));
    const newEpochs: number[] = [];
    const changedObservations = new Map<number, string>();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const insertEpoch = this.#database.prepare("INSERT INTO epochs (decision_block, epoch_json, observation_json) VALUES (?, ?, ?)");
      const updateObservation = this.#database.prepare("UPDATE epochs SET observation_json = ? WHERE decision_block = ?");
      for (const epoch of state.epochs) {
        const observation = observations.get(epoch.decisionBlock);
        if (observation === undefined) continue;
        const observationJson = JSON.stringify(observation);
        if (!this.#persistedEpochs.has(epoch.decisionBlock)) {
          insertEpoch.run(epoch.decisionBlock, JSON.stringify(epoch), observationJson);
          newEpochs.push(epoch.decisionBlock);
          changedObservations.set(epoch.decisionBlock, observationJson);
        } else if (this.#persistedObservations.get(epoch.decisionBlock) !== observationJson) {
          updateObservation.run(observationJson, epoch.decisionBlock);
          changedObservations.set(epoch.decisionBlock, observationJson);
        }
      }

      const upsertCandidate = this.#database.prepare(`
        INSERT INTO candidates (decision_block, token_address, candidate_json) VALUES (?, ?, ?)
        ON CONFLICT(decision_block) DO UPDATE SET token_address = excluded.token_address, candidate_json = excluded.candidate_json
      `);
      for (const candidate of state.candidates) {
        upsertCandidate.run(candidate.decisionBlock, candidate.tokenAddress, JSON.stringify(candidate));
      }

      const insertSuppression = this.#database.prepare("INSERT OR IGNORE INTO suppressions (observed_at, from_block, to_block, reason, suppression_json) VALUES (?, ?, ?, ?, ?)");
      for (const suppression of state.suppressions) {
        insertSuppression.run(suppression.observedAt, suppression.fromBlock, suppression.toBlock, suppression.reason, JSON.stringify(suppression));
      }

      const insertTransition = this.#database.prepare("INSERT OR IGNORE INTO source_transitions (observed_at, from_source, to_source, transition_json) VALUES (?, ?, ?, ?)");
      for (const transition of state.sourceTransitions) {
        insertTransition.run(transition.observedAt, transition.from, transition.to, JSON.stringify(transition));
      }

      this.#database.prepare(`
        INSERT INTO metadata (key, value_json) VALUES ('decision_state', ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
      `).run(JSON.stringify(decisionState(state)));
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
    for (const block of newEpochs) this.#persistedEpochs.add(block);
    for (const [block, value] of changedObservations) this.#persistedObservations.set(block, value);
    state.telemetryCounts = this.counts();
    compactRuntimeTelemetry(state);
  }

  counts(): SoakTelemetryCounts {
    const count = (table: string): number => Number((this.#database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number | bigint }).count);
    return {
      epochs: count("epochs"),
      candidates: count("candidates"),
      suppressions: count("suppressions"),
      sourceTransitions: count("source_transitions"),
    };
  }

  close(): void { this.#database.close(); }

  #readDecisionState(): StoredDecisionState | null {
    const row = this.#database.prepare("SELECT value_json FROM metadata WHERE key = 'decision_state'").get() as JsonRow | undefined;
    return row === undefined ? null : JSON.parse(row.value_json) as StoredDecisionState;
  }

  #hydrateRecentTelemetry(state: SoakStateV2): void {
    const epochs = (this.#database.prepare("SELECT decision_block, epoch_json, observation_json FROM epochs ORDER BY decision_block DESC LIMIT ?").all(CHECKPOINT_TELEMETRY_ROWS) as unknown as StoredEpochRow[]).reverse();
    state.epochs.splice(0, state.epochs.length, ...epochs.map((row) => JSON.parse(row.epoch_json) as DirectionalRegimeEpoch));
    state.epochObservations.splice(0, state.epochObservations.length, ...epochs.map((row) => JSON.parse(row.observation_json) as SoakEpochObservation));
    const candidates = (this.#database.prepare("SELECT candidate_json FROM candidates ORDER BY decision_block DESC LIMIT ?").all(CHECKPOINT_TELEMETRY_ROWS) as unknown as StoredCandidateRow[]).reverse();
    state.candidates.splice(0, state.candidates.length, ...candidates.map((row) => JSON.parse(row.candidate_json) as SoakCandidate));
    const suppressions = (this.#database.prepare("SELECT suppression_json FROM suppressions ORDER BY observed_at DESC LIMIT ?").all(CHECKPOINT_TELEMETRY_ROWS) as unknown as StoredSuppressionRow[]).reverse();
    state.suppressions.splice(0, state.suppressions.length, ...suppressions.map((row) => JSON.parse(row.suppression_json) as SoakSuppression));
    const transitions = (this.#database.prepare("SELECT transition_json FROM source_transitions ORDER BY observed_at DESC LIMIT ?").all(CHECKPOINT_TELEMETRY_ROWS) as unknown as StoredTransitionRow[]).reverse();
    state.sourceTransitions.splice(0, state.sourceTransitions.length, ...transitions.map((row) => JSON.parse(row.transition_json) as SoakSourceTransition));
    const storedTokens = this.#database.prepare("SELECT token_address FROM candidates ORDER BY decision_block").all() as unknown as readonly { token_address: string }[];
    const tokens = new Set([...state.usedCandidateTokens, ...storedTokens.map((row) => row.token_address)]);
    state.usedCandidateTokens.splice(0, state.usedCandidateTokens.length, ...tokens);
    state.telemetryCounts = this.counts();
  }
}

function decisionState(state: SoakStateV2): StoredDecisionState {
  return {
    lastDecisionBlock: state.lastDecisionBlock,
    previousLeader: state.previousLeader,
    previousPersistence: state.previousPersistence,
    lastCandidateBlock: state.lastCandidateBlock,
    usedCandidateTokens: state.usedCandidateTokens,
    observationStartedAt: state.observationStartedAt,
  };
}

function applyStoredDecisionState(state: SoakStateV2, stored: StoredDecisionState): void {
  state.lastDecisionBlock = stored.lastDecisionBlock;
  state.previousLeader = stored.previousLeader;
  state.previousPersistence = stored.previousPersistence;
  state.lastCandidateBlock = stored.lastCandidateBlock;
  state.observationStartedAt = stored.observationStartedAt;
  state.usedCandidateTokens.splice(0, state.usedCandidateTokens.length, ...stored.usedCandidateTokens);
}

export function compactRuntimeTelemetry(state: SoakStateV2): void {
  const trim = <T>(rows: T[]): void => {
    if (rows.length > CHECKPOINT_TELEMETRY_ROWS) rows.splice(0, rows.length - CHECKPOINT_TELEMETRY_ROWS);
  };
  trim(state.epochs);
  trim(state.epochObservations);
  trim(state.candidates);
  trim(state.suppressions);
  trim(state.sourceTransitions);
  state.events = [];
  for (const key of Object.keys(state.firstSwapBlocks)) delete state.firstSwapBlocks[key];
}

export function directionalSoakCheckpointProjection(state: SoakStateV2): SoakStateV2 {
  return {
    ...state,
    firstSwapBlocks: {},
    events: [],
    epochs: state.epochs.slice(-CHECKPOINT_EPOCH_ROWS),
    epochObservations: state.epochObservations.slice(-CHECKPOINT_TELEMETRY_ROWS),
    candidates: state.candidates.slice(-CHECKPOINT_TELEMETRY_ROWS),
    suppressions: state.suppressions.slice(-CHECKPOINT_TELEMETRY_ROWS),
    sourceTransitions: state.sourceTransitions.slice(-CHECKPOINT_TELEMETRY_ROWS),
    telemetryCounts: { ...state.telemetryCounts },
  };
}

interface BatchedWriter {
  readonly schedule: () => Promise<void>;
  readonly flushNow: () => void;
}

function batchedWriter(
  path: string,
  state: SoakStateV2,
  observer: CountingObserver,
  telemetry: DirectionalSoakTelemetryStore,
): BatchedWriter {
  let timer: NodeJS.Timeout | null = null;
  const flushNow = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    state.rpcCalls = observer.calls;
    state.rpcFailures = observer.failures;
    state.updatedAt = Date.now();
    telemetry.flush(state);
    writeState(path, state);
  };
  const schedule = async (): Promise<void> => {
    if (timer === null) timer = setTimeout(flushNow, PERSIST_BATCH_MS);
  };
  return { schedule, flushNow };
}

function writeState(path: string, state: SoakStateV2): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(directionalSoakCheckpointProjection(state))}\n`, "utf8");
  renameSync(temporary, path);
}

function updateStatus(state: SoakStateV2): void {
  if (state.logDisagreementBlock !== null || state.headDisagreementBlock !== null) { state.status = "halted"; return; }
  if (state.sources.primary.lastError !== null || state.sources.secondary.lastError !== null) { state.status = "degraded"; return; }
  const primarySafeHead = state.sources.primary.safeHead;
  const secondaryThrough = state.sources.secondary.cursorBlock - 1;
  if (primarySafeHead !== null && primarySafeHead - secondaryThrough > WITNESS_DEGRADED_LAG_BLOCKS) { state.status = "degraded"; return; }
  state.status = state.observationStartedAt === null ? "bootstrapping" : "observing";
}

function suppress(state: SoakStateV2, fromBlock: number, toBlock: number, reason: string): void {
  const last = state.suppressions.at(-1);
  if (last?.fromBlock === fromBlock && last.toBlock === toBlock && last.reason === reason) return;
  state.suppressions.push({ observedAt: Date.now(), fromBlock, toBlock, reason });
  if (state.suppressions.length > 10_000) state.suppressions.splice(0, state.suppressions.length - 10_000);
}

function installReadOnlyGuard(rpc: RpcClient, label: string): void {
  const original = rpc.request.bind(rpc);
  rpc.request = async <T>(method: string, params: unknown[]): Promise<T> => {
    if (!new Set(["eth_blockNumber", "eth_getBlockByNumber", "eth_getLogs"]).has(method)) throw new Error(`${label} RPC method forbidden in soak: ${method}`);
    return original<T>(method, params);
  };
}

function normalizeLogs(logs: readonly RpcLog[]): RpcLog[] { return [...logs].sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.transactionIndex ?? "0x0") - BigInt(b.transactionIndex ?? "0x0")) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)) || a.address.localeCompare(b.address)); }
function logIdentity(logs: readonly RpcLog[]): string { return JSON.stringify(logs.map((log) => [log.address.toLowerCase(), log.blockNumber.toLowerCase(), log.transactionHash.toLowerCase(), (log.transactionIndex ?? "0x0").toLowerCase(), log.logIndex.toLowerCase(), log.data.toLowerCase(), log.topics.map((topic) => topic.toLowerCase()), log.removed])); }
function deduplicateEvents(events: readonly SoakEvent[]): SoakEvent[] { return [...new Map(events.map((event) => [event.id, event])).values()].sort((a, b) => a.row.block_number - b.row.block_number || a.row.transaction_index - b.row.transaction_index || a.row.log_index - b.row.log_index); }
export function retainProcessedEventWindow<T extends { readonly row: { readonly block_number: number } }>(events: readonly T[], processedThroughBlock: number): T[] {
  const minimumBlock = processedThroughBlock - FEATURE_BLOCKS - CADENCE;
  return events.filter((event) => event.row.block_number >= minimumBlock);
}
function isCanonicalWethPool(pool: PoolRecord): boolean { return pool.factoryAddress.toLowerCase() === FACTORIES[pool.ammVersion].toLowerCase() && (pool.token0.toLowerCase() === WETH) !== (pool.token1.toLowerCase() === WETH); }
function topicAddress(topic: Hex | undefined): string { if (topic === undefined || topic.length !== 66) throw new Error("Swap recipient topic missing"); return getAddress(`0x${topic.slice(-40)}`).toLowerCase(); }
function latestEpochAtOrBefore(block: number): number { const delta = ((block - EPOCH_OFFSET) % CADENCE + CADENCE) % CADENCE; return block - delta; }
function safeError(error: unknown): string { return (error instanceof Error ? error.message : String(error)).replaceAll(/https?:\/\/\S+/gu, "[rpc]").slice(0, 300); }
function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
async function delay(milliseconds: number): Promise<void> { await new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)); }

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runDirectionalSoak();
