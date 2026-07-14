const BPS = 10_000n;

export type SplitName = "train" | "validation" | "test";
export type SplitAssignment = SplitName | "embargo" | "outside";
export type RiskEvidenceStatus = "pass" | "veto" | "unknown";
export type ExitObservationKind = "valuation" | "horizon";
export type ExitKind = "target" | "stop" | "horizon" | "failed_exit";
export type PolicyMode = "eligible" | "no-trade" | "leader-only" | "random-eligible";

export interface TimeBlock {
  readonly at: number;
  readonly blockNumber: number;
}

export interface LeaderRegimeEvidence extends TimeBlock {
  readonly active: boolean;
  readonly isLeader: boolean;
}

export interface RiskEvidence extends TimeBlock {
  readonly key: string;
  readonly status: RiskEvidenceStatus;
}

export interface ExecutableEntry extends TimeBlock {
  readonly accepted: boolean;
  readonly fillBps: number;
  readonly costUsdE8: string;
  readonly failureReason: string | null;
}

export interface ExecutableExitObservation extends TimeBlock {
  readonly kind: ExitObservationKind;
  readonly executable: boolean;
  readonly proceedsUsdE8: string | null;
  readonly failureReason: string | null;
}

export interface ProductionCandidate {
  readonly id: string;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly signalAt: number;
  readonly signalBlock: number;
  readonly decisionAt: number;
  readonly decisionBlock: number;
  readonly observationLatencyMs: number;
  readonly leaderRegime: LeaderRegimeEvidence;
  readonly requestedUsdE8: string;
  readonly entry: ExecutableEntry;
  readonly exitObservations: readonly ExecutableExitObservation[];
  readonly riskEvidence: readonly RiskEvidence[];
}

export interface SplitWindow {
  readonly startAt: number;
  readonly endAt: number;
}

export interface ChronologicalSplits {
  readonly train: SplitWindow;
  readonly validation: SplitWindow;
  readonly test: SplitWindow;
  readonly embargoMs: number;
}

export interface BacktestPolicy {
  readonly label: string;
  readonly mode: PolicyMode;
  readonly randomSampleBps?: number;
  readonly randomSeed?: number;
}

export interface ProductionBacktestConfig {
  readonly initialCashUsdE8: string;
  readonly maxExposureUsdE8: string;
  readonly maxConcurrentPositions: number;
  readonly minimumEntryFillBps: number;
  readonly maximumObservationLatencyMs: number;
  readonly targetReturnBps: number;
  readonly stopReturnBps: number;
  readonly requiredRiskKeys: readonly string[];
  readonly vetoUnknownRisk: boolean;
  readonly splits: ChronologicalSplits;
  readonly policy: BacktestPolicy;
  readonly bootstrapIterations?: number;
  readonly bootstrapConfidenceBps?: number;
  readonly bootstrapSeed?: number;
}

export type RejectionReason =
  | "policy_no_trade"
  | "policy_not_leader"
  | "policy_random_not_selected"
  | "leader_regime_inactive"
  | "observation_latency"
  | "risk_veto"
  | "risk_unknown"
  | "duplicate_token"
  | "max_concurrent_positions"
  | "cash_constraint"
  | "exposure_constraint"
  | "entry_rejected"
  | "entry_below_minimum_fill"
  | "entry_zero_cost";

export interface CandidateDecision {
  readonly candidateId: string;
  readonly split: SplitName;
  readonly status: "entered" | "rejected";
  readonly reason: RejectionReason | null;
  readonly riskKeys: readonly string[];
}

export interface BacktestTrade {
  readonly candidateId: string;
  readonly split: SplitName;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly entryAt: number;
  readonly entryBlock: number;
  readonly exitAt: number;
  readonly exitBlock: number;
  readonly exitKind: ExitKind;
  readonly requestedUsdE8: string;
  readonly costUsdE8: string;
  readonly proceedsUsdE8: string;
  readonly pnlUsdE8: string;
  readonly returnBps: number;
  readonly entryFillBps: number;
  readonly exitFailureReason: string | null;
}

export interface BootstrapInterval {
  readonly confidenceBps: number;
  readonly lowerMeanReturnBps: number;
  readonly upperMeanReturnBps: number;
  readonly iterations: number;
}

export interface SplitStatistics {
  readonly candidateCount: number;
  readonly attemptedEntryCount: number;
  readonly tradeCount: number;
  readonly rejectionCount: number;
  readonly rejectionRateBps: number | null;
  readonly entryFailureCount: number;
  readonly entryFailureRateBps: number | null;
  readonly exitFailureCount: number;
  readonly exitFailureRateBps: number | null;
  readonly profitableCount: number;
  readonly hitRateBps: number | null;
  readonly targetHitCount: number;
  readonly meanReturnBps: number | null;
  readonly medianReturnBps: number | null;
  readonly returnQuantilesBps: {
    readonly p05: number | null;
    readonly p25: number | null;
    readonly p50: number | null;
    readonly p75: number | null;
    readonly p95: number | null;
  };
  readonly totalPnlUsdE8: string;
  readonly totalReturnBps: number;
  readonly maxDrawdownBps: number;
  readonly turnoverBps: number;
  readonly exposureTimeMs: number;
  readonly capitalWeightedExposureBps: number;
  readonly meanReturnBootstrap: BootstrapInterval | null;
}

export interface SplitBacktestReport {
  readonly window: SplitWindow;
  readonly decisions: readonly CandidateDecision[];
  readonly trades: readonly BacktestTrade[];
  readonly statistics: SplitStatistics;
}

export interface ProductionBacktestReport {
  readonly policyLabel: string;
  readonly policyMode: PolicyMode;
  readonly assignments: Readonly<Record<string, SplitAssignment>>;
  readonly embargoedCandidateCount: number;
  readonly outsideCandidateCount: number;
  readonly splits: Readonly<Record<SplitName, SplitBacktestReport>>;
}

export const NO_TRADE_BASELINE: BacktestPolicy = { label: "no-trade", mode: "no-trade" };
export const LEADER_ONLY_BASELINE: BacktestPolicy = { label: "leader-only", mode: "leader-only" };

export function randomEligibleBaseline(randomSeed: number, randomSampleBps: number): BacktestPolicy {
  return { label: `random-eligible-${randomSampleBps}bps-seed-${randomSeed}`, mode: "random-eligible", randomSeed, randomSampleBps };
}

interface TerminalOutcome extends TimeBlock {
  readonly kind: ExitKind;
  readonly proceeds: bigint;
  readonly failureReason: string | null;
}

interface PendingPosition {
  readonly candidate: ProductionCandidate;
  readonly requested: bigint;
  readonly terminal: TerminalOutcome;
}

interface OpenPosition extends PendingPosition {
  readonly cost: bigint;
}

interface SimulationState {
  cash: bigint;
  committed: bigint;
  readonly selectedTokens: Set<string>;
  readonly pending: Map<string, PendingPosition>;
  readonly open: Map<string, OpenPosition>;
  readonly decisions: CandidateDecision[];
  readonly trades: BacktestTrade[];
  attemptedEntries: number;
}

interface SimulationEvent {
  readonly at: number;
  readonly blockNumber: number;
  readonly priority: 0 | 1 | 2;
  readonly candidate: ProductionCandidate;
  readonly terminal: TerminalOutcome;
}

function rawAmount(value: string, field: string, allowZero = true): bigint {
  if (!/^\d+$/.test(value)) throw new TypeError(`${field} must be an unsigned integer string`);
  const parsed = BigInt(value);
  if (allowZero ? parsed < 0n : parsed <= 0n) throw new RangeError(`${field} must be ${allowZero ? "non-negative" : "positive"}`);
  return parsed;
}

function assertSafeInteger(value: number, field: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`${field} must be a safe integer >= ${minimum}`);
}

function assertBps(value: number, field: string, minimum = 0, maximum = 10_000): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new RangeError(`${field} must be an integer from ${minimum} to ${maximum}`);
}

function assertTimeBlock(value: TimeBlock, field: string): void {
  assertSafeInteger(value.at, `${field}.at`);
  assertSafeInteger(value.blockNumber, `${field}.blockNumber`, 1);
}

function compareTimeBlock(left: TimeBlock, right: TimeBlock): number {
  return left.at - right.at || left.blockNumber - right.blockNumber;
}

function ratioBps(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) return 0;
  const result = numerator * BPS / denominator;
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("basis-point result exceeds safe integer range");
  }
  return Number(result);
}

function validateWindow(window: SplitWindow, field: string): void {
  assertSafeInteger(window.startAt, `${field}.startAt`);
  assertSafeInteger(window.endAt, `${field}.endAt`, 1);
  if (window.endAt <= window.startAt) throw new RangeError(`${field} must have positive duration`);
}

function validateConfig(config: ProductionBacktestConfig): { initialCash: bigint; maxExposure: bigint; iterations: number; confidence: number; seed: number } {
  const initialCash = rawAmount(config.initialCashUsdE8, "initialCashUsdE8", false);
  const maxExposure = rawAmount(config.maxExposureUsdE8, "maxExposureUsdE8", false);
  if (maxExposure > initialCash) throw new RangeError("maxExposureUsdE8 cannot exceed initialCashUsdE8");
  assertSafeInteger(config.maxConcurrentPositions, "maxConcurrentPositions", 1);
  assertBps(config.minimumEntryFillBps, "minimumEntryFillBps");
  assertSafeInteger(config.maximumObservationLatencyMs, "maximumObservationLatencyMs");
  assertSafeInteger(config.targetReturnBps, "targetReturnBps");
  if (!Number.isSafeInteger(config.stopReturnBps) || config.stopReturnBps > 0 || config.stopReturnBps < -10_000) {
    throw new RangeError("stopReturnBps must be an integer from -10000 to 0");
  }
  if (config.targetReturnBps <= config.stopReturnBps) throw new RangeError("targetReturnBps must exceed stopReturnBps");
  validateWindow(config.splits.train, "splits.train");
  validateWindow(config.splits.validation, "splits.validation");
  validateWindow(config.splits.test, "splits.test");
  assertSafeInteger(config.splits.embargoMs, "splits.embargoMs");
  if (config.splits.train.endAt + config.splits.embargoMs > config.splits.validation.startAt
    || config.splits.validation.endAt + config.splits.embargoMs > config.splits.test.startAt) {
    throw new RangeError("split windows must be chronological and separated by the configured embargo");
  }
  if (new Set(config.requiredRiskKeys).size !== config.requiredRiskKeys.length || config.requiredRiskKeys.some((key) => key.length === 0)) {
    throw new RangeError("requiredRiskKeys must be non-empty and unique");
  }
  if (config.policy.label.length === 0) throw new RangeError("policy.label must be non-empty");
  if (config.policy.mode === "random-eligible") {
    assertBps(config.policy.randomSampleBps ?? -1, "policy.randomSampleBps");
    assertSafeInteger(config.policy.randomSeed ?? -1, "policy.randomSeed");
  }
  const iterations = config.bootstrapIterations ?? 1_000;
  const confidence = config.bootstrapConfidenceBps ?? 9_500;
  const seed = config.bootstrapSeed ?? 1;
  assertSafeInteger(iterations, "bootstrapIterations", 1);
  assertBps(confidence, "bootstrapConfidenceBps", 1, 9_999);
  assertSafeInteger(seed, "bootstrapSeed");
  return { initialCash, maxExposure, iterations, confidence, seed };
}

export function assignChronologicalSplit(decisionAt: number, splits: ChronologicalSplits): SplitAssignment {
  if (decisionAt >= splits.train.startAt && decisionAt < splits.train.endAt) return "train";
  if (decisionAt >= splits.validation.startAt && decisionAt < splits.validation.endAt) return "validation";
  if (decisionAt >= splits.test.startAt && decisionAt < splits.test.endAt) return "test";
  if (decisionAt >= splits.train.endAt && decisionAt < splits.validation.startAt) return "embargo";
  if (decisionAt >= splits.validation.endAt && decisionAt < splits.test.startAt) return "embargo";
  return "outside";
}

function validateCandidate(candidate: ProductionCandidate, config: ProductionBacktestConfig): TerminalOutcome {
  if (candidate.id.length === 0 || candidate.tokenAddress.length === 0 || candidate.poolAddress.length === 0) {
    throw new RangeError("candidate id, tokenAddress, and poolAddress must be non-empty");
  }
  assertSafeInteger(candidate.signalAt, `${candidate.id}.signalAt`);
  assertSafeInteger(candidate.signalBlock, `${candidate.id}.signalBlock`, 1);
  assertSafeInteger(candidate.decisionAt, `${candidate.id}.decisionAt`);
  assertSafeInteger(candidate.decisionBlock, `${candidate.id}.decisionBlock`, 1);
  assertSafeInteger(candidate.observationLatencyMs, `${candidate.id}.observationLatencyMs`);
  if (candidate.decisionAt - candidate.signalAt !== candidate.observationLatencyMs) {
    throw new RangeError(`${candidate.id} observationLatencyMs must equal decisionAt - signalAt`);
  }
  if (compareTimeBlock({ at: candidate.signalAt, blockNumber: candidate.signalBlock }, { at: candidate.decisionAt, blockNumber: candidate.decisionBlock }) > 0) {
    throw new RangeError(`${candidate.id} signal cannot occur after its decision`);
  }
  assertTimeBlock(candidate.leaderRegime, `${candidate.id}.leaderRegime`);
  if (compareTimeBlock(candidate.leaderRegime, { at: candidate.decisionAt, blockNumber: candidate.decisionBlock }) > 0) {
    throw new RangeError(`${candidate.id} leader regime contains lookahead`);
  }
  rawAmount(candidate.requestedUsdE8, `${candidate.id}.requestedUsdE8`, false);
  assertTimeBlock(candidate.entry, `${candidate.id}.entry`);
  assertBps(candidate.entry.fillBps, `${candidate.id}.entry.fillBps`);
  const cost = rawAmount(candidate.entry.costUsdE8, `${candidate.id}.entry.costUsdE8`);
  if (cost > BigInt(candidate.requestedUsdE8)) throw new RangeError(`${candidate.id} entry cost exceeds requested capital`);
  if (compareTimeBlock(candidate.entry, { at: candidate.decisionAt, blockNumber: candidate.decisionBlock }) < 0) {
    throw new RangeError(`${candidate.id} entry cannot precede its decision`);
  }
  if (!candidate.entry.accepted && cost !== 0n) throw new RangeError(`${candidate.id} rejected entry must have zero cost`);

  const evidenceKeys = new Set<string>();
  for (const evidence of candidate.riskEvidence) {
    if (evidence.key.length === 0 || evidenceKeys.has(evidence.key)) throw new RangeError(`${candidate.id} risk evidence keys must be non-empty and unique`);
    evidenceKeys.add(evidence.key);
    assertTimeBlock(evidence, `${candidate.id}.riskEvidence.${evidence.key}`);
    if (compareTimeBlock(evidence, { at: candidate.decisionAt, blockNumber: candidate.decisionBlock }) > 0) {
      throw new RangeError(`${candidate.id} risk evidence contains lookahead`);
    }
  }
  if (candidate.exitObservations.length === 0) throw new RangeError(`${candidate.id} requires a terminal exit observation`);
  let previous: TimeBlock = candidate.entry;
  let terminal: TerminalOutcome | null = null;
  for (const [index, observation] of candidate.exitObservations.entries()) {
    assertTimeBlock(observation, `${candidate.id}.exitObservations[${index}]`);
    if (compareTimeBlock(observation, previous) <= 0) throw new RangeError(`${candidate.id} exit observations must be strictly chronological after entry`);
    previous = observation;
    const proceeds = observation.proceedsUsdE8 === null ? null : rawAmount(observation.proceedsUsdE8, `${candidate.id}.exitObservations[${index}].proceedsUsdE8`);
    if (observation.executable !== (proceeds !== null)) throw new TypeError(`${candidate.id} executable exit must have proceeds and failed exit must not`);
    if (!observation.executable) {
      terminal = { ...observation, kind: "failed_exit", proceeds: 0n, failureReason: observation.failureReason ?? "non_executable_exit" };
      break;
    }
    const returnBps = ratioBps((proceeds ?? 0n) - cost, BigInt(candidate.requestedUsdE8));
    if (returnBps <= config.stopReturnBps) {
      terminal = { ...observation, kind: "stop", proceeds: proceeds ?? 0n, failureReason: null };
      break;
    }
    if (returnBps >= config.targetReturnBps) {
      terminal = { ...observation, kind: "target", proceeds: proceeds ?? 0n, failureReason: null };
      break;
    }
    if (observation.kind === "horizon") {
      terminal = { ...observation, kind: "horizon", proceeds: proceeds ?? 0n, failureReason: null };
      break;
    }
  }
  if (terminal === null) throw new RangeError(`${candidate.id} has no target, stop, failed exit, or horizon terminal outcome`);
  return terminal;
}

function stableBucket(value: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 10_000;
}

function policyRejection(candidate: ProductionCandidate, policy: BacktestPolicy): RejectionReason | null {
  if (policy.mode === "no-trade") return "policy_no_trade";
  if (policy.mode === "leader-only" && (!candidate.leaderRegime.active || !candidate.leaderRegime.isLeader)) return "policy_not_leader";
  if (policy.mode === "random-eligible"
    && stableBucket(candidate.id, policy.randomSeed ?? 0) >= (policy.randomSampleBps ?? 0)) return "policy_random_not_selected";
  return null;
}

function riskRejection(candidate: ProductionCandidate, config: ProductionBacktestConfig): { reason: RejectionReason; keys: string[] } | null {
  const vetoes = candidate.riskEvidence.filter((item) => item.status === "veto").map((item) => item.key).sort();
  if (vetoes.length > 0) return { reason: "risk_veto", keys: vetoes };
  if (!config.vetoUnknownRisk) return null;
  const evidence = new Map(candidate.riskEvidence.map((item) => [item.key, item.status]));
  const unknown = config.requiredRiskKeys.filter((key) => evidence.get(key) !== "pass").sort();
  return unknown.length > 0 ? { reason: "risk_unknown", keys: unknown } : null;
}

function makeDecision(candidate: ProductionCandidate, split: SplitName, state: SimulationState, config: ProductionBacktestConfig, maxExposure: bigint, terminal: TerminalOutcome): void {
  let reason = policyRejection(candidate, config.policy);
  let riskKeys: string[] = [];
  if (reason === null && !candidate.leaderRegime.active) reason = "leader_regime_inactive";
  if (reason === null && candidate.observationLatencyMs > config.maximumObservationLatencyMs) reason = "observation_latency";
  const risk = reason === null ? riskRejection(candidate, config) : null;
  if (risk !== null) { reason = risk.reason; riskKeys = risk.keys; }
  const token = candidate.tokenAddress.toLowerCase();
  if (reason === null && state.selectedTokens.has(token)) reason = "duplicate_token";
  if (reason === null && state.pending.size + state.open.size >= config.maxConcurrentPositions) reason = "max_concurrent_positions";
  const requested = BigInt(candidate.requestedUsdE8);
  if (reason === null && state.cash < requested) reason = "cash_constraint";
  if (reason === null && state.committed + requested > maxExposure) reason = "exposure_constraint";
  if (reason !== null) {
    state.decisions.push({ candidateId: candidate.id, split, status: "rejected", reason, riskKeys });
    return;
  }
  state.selectedTokens.add(token);
  state.cash -= requested;
  state.committed += requested;
  state.pending.set(candidate.id, { candidate, requested, terminal });
  state.attemptedEntries += 1;
}

function resolveEntry(candidate: ProductionCandidate, split: SplitName, state: SimulationState, config: ProductionBacktestConfig): void {
  const pending = state.pending.get(candidate.id);
  if (pending === undefined) return;
  state.pending.delete(candidate.id);
  const cost = BigInt(candidate.entry.costUsdE8);
  let reason: RejectionReason | null = null;
  if (!candidate.entry.accepted) reason = "entry_rejected";
  else if (candidate.entry.fillBps < config.minimumEntryFillBps) reason = "entry_below_minimum_fill";
  else if (cost === 0n) reason = "entry_zero_cost";
  if (reason !== null) {
    state.cash += pending.requested;
    state.committed -= pending.requested;
    state.decisions.push({ candidateId: candidate.id, split, status: "rejected", reason, riskKeys: [] });
    return;
  }
  state.cash += pending.requested - cost;
  state.committed -= pending.requested - cost;
  state.open.set(candidate.id, { ...pending, cost });
}

function resolveExit(candidate: ProductionCandidate, split: SplitName, state: SimulationState): void {
  const position = state.open.get(candidate.id);
  if (position === undefined) return;
  state.open.delete(candidate.id);
  state.cash += position.terminal.proceeds;
  state.committed -= position.cost;
  const pnl = position.terminal.proceeds - position.cost;
  state.trades.push({
    candidateId: candidate.id,
    split,
    tokenAddress: candidate.tokenAddress,
    poolAddress: candidate.poolAddress,
    entryAt: candidate.entry.at,
    entryBlock: candidate.entry.blockNumber,
    exitAt: position.terminal.at,
    exitBlock: position.terminal.blockNumber,
    exitKind: position.terminal.kind,
    requestedUsdE8: candidate.requestedUsdE8,
    costUsdE8: position.cost.toString(),
    proceedsUsdE8: position.terminal.proceeds.toString(),
    pnlUsdE8: pnl.toString(),
    returnBps: ratioBps(pnl, position.requested),
    entryFillBps: candidate.entry.fillBps,
    exitFailureReason: position.terminal.failureReason,
  });
  state.decisions.push({ candidateId: candidate.id, split, status: "entered", reason: null, riskKeys: [] });
}

function percentile(values: readonly number[], bps: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.floor((sorted.length - 1) * bps / 10_000);
  return sorted[index] ?? null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] ?? null : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function deterministicBootstrap(values: readonly number[], iterations: number, confidenceBps: number, seed: number): BootstrapInterval | null {
  if (values.length === 0) return null;
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4_294_967_296;
  };
  const means: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let total = 0;
    for (let draw = 0; draw < values.length; draw += 1) total += values[Math.floor(next() * values.length)] ?? 0;
    means.push(total / values.length);
  }
  means.sort((left, right) => left - right);
  const tailBps = Math.floor((10_000 - confidenceBps) / 2);
  return {
    confidenceBps,
    lowerMeanReturnBps: percentile(means, tailBps) ?? 0,
    upperMeanReturnBps: percentile(means, 10_000 - tailBps) ?? 0,
    iterations,
  };
}

function statistics(window: SplitWindow, candidateCount: number, attemptedEntries: number, decisions: readonly CandidateDecision[], trades: readonly BacktestTrade[], initialCash: bigint, iterations: number, confidence: number, seed: number): SplitStatistics {
  const returns = trades.map((trade) => trade.returnBps);
  const totalPnl = trades.reduce((total, trade) => total + BigInt(trade.pnlUsdE8), 0n);
  const turnover = trades.reduce((total, trade) => total + BigInt(trade.costUsdE8), 0n);
  const realized = [...trades].sort((left, right) => left.exitAt - right.exitAt || left.exitBlock - right.exitBlock || left.candidateId.localeCompare(right.candidateId));
  let equity = initialCash;
  let peak = initialCash;
  let maxDrawdownBps = 0;
  for (const trade of realized) {
    equity += BigInt(trade.pnlUsdE8);
    if (equity > peak) peak = equity;
    maxDrawdownBps = Math.min(maxDrawdownBps, ratioBps(equity - peak, peak));
  }
  let exposureMs = 0;
  let capitalTime = 0n;
  let evaluationEnd = window.endAt;
  for (const trade of trades) {
    const duration = trade.exitAt - trade.entryAt;
    exposureMs += duration;
    capitalTime += BigInt(trade.costUsdE8) * BigInt(duration);
    evaluationEnd = Math.max(evaluationEnd, trade.exitAt);
  }
  const evaluationDuration = Math.max(1, evaluationEnd - window.startAt);
  const rejected = decisions.filter((decision) => decision.status === "rejected").length;
  const entryFailures = attemptedEntries - trades.length;
  const exitFailures = trades.filter((trade) => trade.exitKind === "failed_exit").length;
  const profitable = trades.filter((trade) => trade.returnBps > 0).length;
  return {
    candidateCount,
    attemptedEntryCount: attemptedEntries,
    tradeCount: trades.length,
    rejectionCount: rejected,
    rejectionRateBps: candidateCount === 0 ? null : Math.trunc(rejected * 10_000 / candidateCount),
    entryFailureCount: entryFailures,
    entryFailureRateBps: attemptedEntries === 0 ? null : Math.trunc(entryFailures * 10_000 / attemptedEntries),
    exitFailureCount: exitFailures,
    exitFailureRateBps: trades.length === 0 ? null : Math.trunc(exitFailures * 10_000 / trades.length),
    profitableCount: profitable,
    hitRateBps: trades.length === 0 ? null : Math.trunc(profitable * 10_000 / trades.length),
    targetHitCount: trades.filter((trade) => trade.exitKind === "target").length,
    meanReturnBps: returns.length === 0 ? null : returns.reduce((total, value) => total + value, 0) / returns.length,
    medianReturnBps: median(returns),
    returnQuantilesBps: {
      p05: percentile(returns, 500), p25: percentile(returns, 2_500), p50: percentile(returns, 5_000), p75: percentile(returns, 7_500), p95: percentile(returns, 9_500),
    },
    totalPnlUsdE8: totalPnl.toString(),
    totalReturnBps: ratioBps(totalPnl, initialCash),
    maxDrawdownBps,
    turnoverBps: ratioBps(turnover, initialCash),
    exposureTimeMs: exposureMs,
    capitalWeightedExposureBps: ratioBps(capitalTime, initialCash * BigInt(evaluationDuration)),
    meanReturnBootstrap: deterministicBootstrap(returns, iterations, confidence, seed),
  };
}

function simulateSplit(split: SplitName, window: SplitWindow, candidates: readonly ProductionCandidate[], terminals: ReadonlyMap<string, TerminalOutcome>, config: ProductionBacktestConfig, validated: ReturnType<typeof validateConfig>): SplitBacktestReport {
  const state: SimulationState = {
    cash: validated.initialCash,
    committed: 0n,
    selectedTokens: new Set(), pending: new Map(), open: new Map(), decisions: [], trades: [], attemptedEntries: 0,
  };
  const events: SimulationEvent[] = candidates.flatMap((candidate) => {
    const terminal = terminals.get(candidate.id);
    if (terminal === undefined) throw new Error(`missing validated terminal for ${candidate.id}`);
    return [
      { at: candidate.decisionAt, blockNumber: candidate.decisionBlock, priority: 0 as const, candidate, terminal },
      { at: candidate.entry.at, blockNumber: candidate.entry.blockNumber, priority: 1 as const, candidate, terminal },
      { at: terminal.at, blockNumber: terminal.blockNumber, priority: 2 as const, candidate, terminal },
    ];
  }).sort((left, right) => left.at - right.at || left.blockNumber - right.blockNumber || left.priority - right.priority || left.candidate.id.localeCompare(right.candidate.id));
  for (const event of events) {
    if (event.priority === 0) makeDecision(event.candidate, split, state, config, validated.maxExposure, event.terminal);
    else if (event.priority === 1) resolveEntry(event.candidate, split, state, config);
    else resolveExit(event.candidate, split, state);
  }
  state.decisions.sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  state.trades.sort((left, right) => left.entryAt - right.entryAt || left.entryBlock - right.entryBlock || left.candidateId.localeCompare(right.candidateId));
  return {
    window,
    decisions: state.decisions,
    trades: state.trades,
    statistics: statistics(window, candidates.length, state.attemptedEntries, state.decisions, state.trades, validated.initialCash, validated.iterations, validated.confidence, validated.seed ^ stableBucket(split, 0)),
  };
}

export function runProductionBacktest(candidates: readonly ProductionCandidate[], config: ProductionBacktestConfig): ProductionBacktestReport {
  const validated = validateConfig(config);
  const ids = new Set<string>();
  const terminals = new Map<string, TerminalOutcome>();
  const assignments: Record<string, SplitAssignment> = {};
  const grouped: Record<SplitName, ProductionCandidate[]> = { train: [], validation: [], test: [] };
  for (const candidate of candidates) {
    if (ids.has(candidate.id)) throw new RangeError(`duplicate candidate id ${candidate.id}`);
    ids.add(candidate.id);
    terminals.set(candidate.id, validateCandidate(candidate, config));
    const assignment = assignChronologicalSplit(candidate.decisionAt, config.splits);
    assignments[candidate.id] = assignment;
    if (assignment === "train" || assignment === "validation" || assignment === "test") grouped[assignment].push(candidate);
  }
  return {
    policyLabel: config.policy.label,
    policyMode: config.policy.mode,
    assignments,
    embargoedCandidateCount: Object.values(assignments).filter((value) => value === "embargo").length,
    outsideCandidateCount: Object.values(assignments).filter((value) => value === "outside").length,
    splits: {
      train: simulateSplit("train", config.splits.train, grouped.train, terminals, config, validated),
      validation: simulateSplit("validation", config.splits.validation, grouped.validation, terminals, config, validated),
      test: simulateSplit("test", config.splits.test, grouped.test, terminals, config, validated),
    },
  };
}

export function runBacktestComparisons(candidates: readonly ProductionCandidate[], config: Omit<ProductionBacktestConfig, "policy">, policies: readonly BacktestPolicy[]): Readonly<Record<string, ProductionBacktestReport>> {
  const labels = new Set<string>();
  return Object.fromEntries(policies.map((policy) => {
    if (labels.has(policy.label)) throw new RangeError(`duplicate policy label ${policy.label}`);
    labels.add(policy.label);
    return [policy.label, runProductionBacktest(candidates, { ...config, policy })];
  }));
}
