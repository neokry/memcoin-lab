import type {
  NormalizedAmmPoint,
  PoolLifecycleLabel,
  ReturnHorizonLabel,
} from "./types.js";

const HORIZONS = {
  m5: 5 * 60_000,
  h1: 60 * 60_000,
  h6: 6 * 60 * 60_000,
} as const;

export interface LifecycleLabelOptions {
  readonly minimumEntryDelayMs: number;
  readonly datasetEnd: number;
}

function chronological(left: NormalizedAmmPoint, right: NormalizedAmmPoint): number {
  return left.observedAt - right.observedAt
    || left.blockNumber - right.blockNumber
    || left.transactionIndex - right.transactionIndex
    || left.logIndex - right.logIndex;
}

function validPrice(point: NormalizedAmmPoint): point is NormalizedAmmPoint & { priceQuoteRaw: number } {
  return point.priceQuoteRaw !== null
    && Number.isFinite(point.priceQuoteRaw)
    && point.priceQuoteRaw > 0;
}

function outcomePrice(point: NormalizedAmmPoint): number | null {
  if (validPrice(point)) return point.priceQuoteRaw;
  if (point.ammVersion === "v2"
    && (point.reserveTokenRaw !== null || point.reserveQuoteRaw !== null)
    && (missingOrZero(point.reserveTokenRaw) || missingOrZero(point.reserveQuoteRaw))) return 0;
  if (point.ammVersion === "v3"
    && point.activeLiquidityRaw !== null
    && missingOrZero(point.activeLiquidityRaw)) return 0;
  return null;
}

function incompleteHorizon(horizonMs: number): ReturnHorizonLabel {
  return {
    horizonMs,
    complete: false,
    finalReturn: null,
    maxReturn: null,
    minReturn: null,
    maxDrawdown: null,
    hit2xBeforeMinus50: null,
  };
}

function labelHorizon(
  points: readonly NormalizedAmmPoint[],
  entry: NormalizedAmmPoint & { priceQuoteRaw: number },
  horizonMs: number,
  datasetEnd: number,
): ReturnHorizonLabel {
  const horizonEnd = entry.observedAt + horizonMs;
  if (datasetEnd < horizonEnd) return incompleteHorizon(horizonMs);

  const prices = points
    .filter((point) => point.observedAt >= entry.observedAt && point.observedAt <= horizonEnd)
    .map(outcomePrice)
    .filter((price): price is number => price !== null);
  const returns = prices.map((price) => price / entry.priceQuoteRaw - 1);

  let peak = entry.priceQuoteRaw;
  let maxDrawdown = 0;
  let hit2xBeforeMinus50 = false;
  let thresholdResolved = false;
  for (const price of prices) {
    peak = Math.max(peak, price);
    maxDrawdown = Math.min(maxDrawdown, price / peak - 1);
    if (!thresholdResolved && price <= entry.priceQuoteRaw * 0.5) {
      thresholdResolved = true;
      hit2xBeforeMinus50 = false;
    } else if (!thresholdResolved && price >= entry.priceQuoteRaw * 2) {
      thresholdResolved = true;
      hit2xBeforeMinus50 = true;
    }
  }

  return {
    horizonMs,
    complete: true,
    finalReturn: returns.at(-1) ?? 0,
    maxReturn: returns.length === 0 ? 0 : Math.max(...returns),
    minReturn: returns.length === 0 ? 0 : Math.min(...returns),
    maxDrawdown,
    hit2xBeforeMinus50,
  };
}

function missingOrZero(value: string | null): boolean {
  if (value === null) return true;
  try {
    return BigInt(value) <= 0n;
  } catch {
    return true;
  }
}

function isDeadAtEnd(points: readonly NormalizedAmmPoint[]): boolean {
  let latestLiquidityPoint: NormalizedAmmPoint | undefined;
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point !== undefined && (point.ammVersion === "v2"
      ? point.reserveTokenRaw !== null || point.reserveQuoteRaw !== null
      : point.activeLiquidityRaw !== null)) {
      latestLiquidityPoint = point;
      break;
    }
  }
  if (latestLiquidityPoint === undefined) return true;
  if (latestLiquidityPoint.ammVersion === "v2") {
    return missingOrZero(latestLiquidityPoint.reserveTokenRaw)
      || missingOrZero(latestLiquidityPoint.reserveQuoteRaw);
  }
  return missingOrZero(latestLiquidityPoint.activeLiquidityRaw);
}

/** Returns null when the series has no executable positive-price observation. */
export function buildLifecycleLabel(
  series: readonly NormalizedAmmPoint[],
  options: LifecycleLabelOptions,
): PoolLifecycleLabel | null {
  if (!Number.isFinite(options.minimumEntryDelayMs) || options.minimumEntryDelayMs < 0) {
    throw new Error("minimumEntryDelayMs must be a finite non-negative number");
  }
  if (!Number.isFinite(options.datasetEnd)) throw new Error("datasetEnd must be finite");
  if (series.length === 0) return null;

  const points = [...series].sort(chronological);
  const first = points[0];
  if (first === undefined) return null;
  const poolAddress = first.poolAddress.toLowerCase();
  if (points.some((point) => point.poolAddress.toLowerCase() !== poolAddress)) {
    throw new Error("Lifecycle series must contain exactly one pool");
  }

  const entryEligibleAt = first.observedAt + options.minimumEntryDelayMs;
  const entry = points.find((point) =>
    point.observedAt >= entryEligibleAt
    && point.observedAt <= options.datasetEnd
    && validPrice(point),
  );
  if (entry === undefined || !validPrice(entry)) return null;

  const observed = points.filter((point) =>
    point.observedAt >= entry.observedAt && point.observedAt <= options.datasetEnd,
  );

  return {
    poolAddress: entry.poolAddress,
    entryAt: entry.observedAt,
    entryBlock: entry.blockNumber,
    entryPriceQuoteRaw: entry.priceQuoteRaw,
    observationCount: observed.length,
    horizons: {
      m5: labelHorizon(points, entry, HORIZONS.m5, options.datasetEnd),
      h1: labelHorizon(points, entry, HORIZONS.h1, options.datasetEnd),
      h6: labelHorizon(points, entry, HORIZONS.h6, options.datasetEnd),
    },
    deadAtEnd: isDeadAtEnd(observed),
  };
}
