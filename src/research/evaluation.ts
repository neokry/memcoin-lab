import type { Address } from "viem";
import type {
  ChronologicalSplit,
  NormalizedAmmPoint,
  PoolLifecycleLabel,
  ReturnHorizonLabel,
} from "./types.js";

export interface ChronologicalSplitOptions {
  readonly start: number;
  readonly end: number;
  readonly trainDurationMs: number;
  readonly testDurationMs: number;
  readonly gapMs?: number;
  readonly stepMs?: number;
  readonly expandingTrain?: boolean;
}

export interface HorizonSummary {
  readonly completeCount: number;
  readonly incompleteCount: number;
  readonly meanFinalReturn: number | null;
  readonly meanMaxReturn: number | null;
  readonly meanMinReturn: number | null;
  readonly meanMaxDrawdown: number | null;
  readonly hit2xBeforeMinus50Count: number;
  readonly hit2xBeforeMinus50Rate: number | null;
}

export interface LifecycleSummary {
  readonly poolCount: number;
  readonly deadAtEndCount: number;
  readonly horizons: Readonly<Record<"m5" | "h1" | "h6", HorizonSummary>>;
}

export type LeaderMetric = "quote_flow" | "activity";

export interface LeaderSelectionOptions {
  readonly lookbackMs: number;
  readonly metric?: LeaderMetric;
}

export interface LeaderCandidate {
  readonly poolAddress: Address;
  readonly quoteFlowRaw: string;
  readonly activityCount: number;
  readonly latestObservedAt: number;
}

export interface LeaderSelection {
  readonly decisionAt: number;
  readonly lookbackStart: number;
  readonly metric: LeaderMetric;
  readonly leader: LeaderCandidate | null;
  readonly candidates: readonly LeaderCandidate[];
}

/**
 * Builds half-open train/test windows. A gap can embargo observations around
 * the decision boundary; testStart is always greater than or equal to trainEnd.
 */
export function buildChronologicalSplits(options: ChronologicalSplitOptions): ChronologicalSplit[] {
  assertSafeTimestamp(options.start, "start");
  assertSafeTimestamp(options.end, "end");
  assertPositiveDuration(options.trainDurationMs, "trainDurationMs");
  assertPositiveDuration(options.testDurationMs, "testDurationMs");
  if (options.end <= options.start) throw new RangeError("end must be after start");

  const gapMs = options.gapMs ?? 0;
  if (!Number.isSafeInteger(gapMs) || gapMs < 0) throw new RangeError("gapMs must be a non-negative safe integer");
  const stepMs = options.stepMs ?? options.testDurationMs;
  assertPositiveDuration(stepMs, "stepMs");

  const splits: ChronologicalSplit[] = [];
  for (let offset = 0; ; offset += stepMs) {
    const trainStart = options.expandingTrain === true ? options.start : options.start + offset;
    const trainEnd = options.start + offset + options.trainDurationMs;
    const testStart = trainEnd + gapMs;
    const testEnd = testStart + options.testDurationMs;
    if (testEnd > options.end) break;
    splits.push({ trainStart, trainEnd, testStart, testEnd });
  }
  return splits;
}

export function summarizeLifecycleLabels(labels: readonly PoolLifecycleLabel[]): LifecycleSummary {
  return {
    poolCount: labels.length,
    deadAtEndCount: labels.reduce((count, label) => count + Number(label.deadAtEnd), 0),
    horizons: {
      m5: summarizeHorizon(labels.map((label) => label.horizons.m5)),
      h1: summarizeHorizon(labels.map((label) => label.horizons.h1)),
      h6: summarizeHorizon(labels.map((label) => label.horizons.h6)),
    },
  };
}

/** Selects a pool using observations in [decisionAt - lookbackMs, decisionAt). */
export function selectLeader(
  points: readonly NormalizedAmmPoint[],
  decisionAt: number,
  options: LeaderSelectionOptions,
): LeaderSelection {
  assertSafeTimestamp(decisionAt, "decisionAt");
  assertPositiveDuration(options.lookbackMs, "lookbackMs");
  const metric = options.metric ?? "quote_flow";
  const lookbackStart = decisionAt - options.lookbackMs;
  const aggregates = new Map<Address, { quoteFlowRaw: bigint; activityCount: number; latestObservedAt: number }>();

  for (const point of points) {
    if (point.observedAt < lookbackStart || point.observedAt >= decisionAt) continue;
    const current = aggregates.get(point.poolAddress) ?? {
      quoteFlowRaw: 0n,
      activityCount: 0,
      latestObservedAt: point.observedAt,
    };
    current.activityCount += 1;
    current.latestObservedAt = Math.max(current.latestObservedAt, point.observedAt);
    if (point.swapQuoteDeltaRaw !== null) current.quoteFlowRaw += absoluteBigInt(point.swapQuoteDeltaRaw);
    aggregates.set(point.poolAddress, current);
  }

  const candidates: LeaderCandidate[] = [...aggregates.entries()].map(([poolAddress, value]) => ({
    poolAddress,
    quoteFlowRaw: value.quoteFlowRaw.toString(),
    activityCount: value.activityCount,
    latestObservedAt: value.latestObservedAt,
  }));
  candidates.sort((left, right) => compareCandidates(left, right, metric));

  return {
    decisionAt,
    lookbackStart,
    metric,
    leader: candidates[0] ?? null,
    candidates,
  };
}

function summarizeHorizon(horizons: readonly ReturnHorizonLabel[]): HorizonSummary {
  const complete = horizons.filter((horizon) => horizon.complete);
  const hitResults = complete.flatMap((horizon) =>
    horizon.hit2xBeforeMinus50 === null ? [] : [horizon.hit2xBeforeMinus50]);
  return {
    completeCount: complete.length,
    incompleteCount: horizons.length - complete.length,
    meanFinalReturn: mean(complete.map((horizon) => horizon.finalReturn)),
    meanMaxReturn: mean(complete.map((horizon) => horizon.maxReturn)),
    meanMinReturn: mean(complete.map((horizon) => horizon.minReturn)),
    meanMaxDrawdown: mean(complete.map((horizon) => horizon.maxDrawdown)),
    hit2xBeforeMinus50Count: hitResults.filter(Boolean).length,
    hit2xBeforeMinus50Rate: hitResults.length === 0
      ? null
      : hitResults.filter(Boolean).length / hitResults.length,
  };
}

function mean(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0) / present.length;
}

function compareCandidates(left: LeaderCandidate, right: LeaderCandidate, metric: LeaderMetric): number {
  if (metric === "quote_flow") {
    const flowDifference = BigInt(right.quoteFlowRaw) - BigInt(left.quoteFlowRaw);
    if (flowDifference !== 0n) return flowDifference > 0n ? 1 : -1;
  }
  if (right.activityCount !== left.activityCount) return right.activityCount - left.activityCount;
  if (right.latestObservedAt !== left.latestObservedAt) return right.latestObservedAt - left.latestObservedAt;
  return left.poolAddress.toLowerCase().localeCompare(right.poolAddress.toLowerCase());
}

function absoluteBigInt(value: string): bigint {
  const parsed = BigInt(value);
  return parsed < 0n ? -parsed : parsed;
}

function assertSafeTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
}

function assertPositiveDuration(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}
