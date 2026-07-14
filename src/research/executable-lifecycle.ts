const BPS = 10_000n;
const TOTAL_LOSS_BPS = -10_000;

export interface ExecutableEntryObservation {
  readonly observedAt: number;
  readonly blockNumber: number;
  readonly requestedQuoteRaw: string;
  readonly spentQuoteRaw: string;
  readonly tokenReceivedRaw: string;
}

export interface DelayedExitObservation {
  readonly observedAt: number;
  readonly blockNumber: number;
  readonly executable: boolean;
  readonly quoteProceedsRaw: string | null;
  readonly failureReason: string | null;
}

export interface ExecutableHorizon {
  readonly key: string;
  readonly horizonMs: number;
}

export interface ExecutableLifecycleOptions {
  readonly minimumFillBps: number;
  readonly maximumHorizonDelayMs: number;
  readonly horizons: readonly ExecutableHorizon[];
  readonly targetReturnBps?: number;
  readonly stopReturnBps?: number;
}

export type EntryRejectionReason = "below_minimum_fill" | "zero_token_output";
export type PolicyTriggerKind = "target" | "stop";
export type HorizonOutcomeStatus =
  | "executable"
  | "target_triggered"
  | "stop_triggered"
  | "no_exit"
  | "exit_failed"
  | "entry_rejected";

export interface PolicyTrigger {
  readonly kind: PolicyTriggerKind;
  readonly observedAt: number;
  readonly blockNumber: number;
  readonly netCapitalReturnBps: number;
}

export interface ExecutableHorizonOutcome {
  readonly key: string;
  readonly horizonMs: number;
  readonly status: HorizonOutcomeStatus;
  readonly netCapitalReturnBps: number | null;
  readonly observedAt: number | null;
  readonly blockNumber: number | null;
  readonly failureReason: string | null;
}

export interface ExecutableLifecycleOutcome {
  readonly entryAccepted: boolean;
  readonly entryFillBps: number;
  readonly entryRejectionReason: EntryRejectionReason | null;
  readonly policyTrigger: PolicyTrigger | null;
  readonly horizons: readonly ExecutableHorizonOutcome[];
  readonly maxObservableReturnBps: number | null;
  readonly minObservableReturnBps: number | null;
  readonly drawdownAfterEntryBps: number | null;
  readonly rug_or_dead: boolean | null;
  readonly hit_2x_before_minus_50pct: boolean | null;
}

interface Valuation {
  readonly observedAt: number;
  readonly blockNumber: number;
  readonly returnBps: number;
}

function rawInteger(value: string, field: string, allowZero: boolean): bigint {
  if (!/^\d+$/.test(value)) {
    throw new TypeError(`${field} must be a raw-unit integer string`);
  }
  const parsed = BigInt(value);
  if (allowZero ? parsed < 0n : parsed <= 0n) {
    throw new RangeError(`${field} must be ${allowZero ? "non-negative" : "positive"}`);
  }
  return parsed;
}

function safeBps(numerator: bigint, denominator: bigint, field: string): number {
  const result = numerator * BPS / denominator;
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${field} exceeds the safe integer basis-point range`);
  }
  return Number(result);
}

function assertTimestamp(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
}

function assertBlock(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
}

function validateOptions(options: ExecutableLifecycleOptions): {
  readonly targetReturnBps: number;
  readonly stopReturnBps: number;
} {
  if (!Number.isInteger(options.minimumFillBps)
    || options.minimumFillBps < 0
    || options.minimumFillBps > 10_000) {
    throw new RangeError("minimumFillBps must be an integer from 0 to 10000");
  }
  if (!Number.isSafeInteger(options.maximumHorizonDelayMs)
    || options.maximumHorizonDelayMs < 0) {
    throw new RangeError("maximumHorizonDelayMs must be a non-negative safe integer");
  }
  if (options.horizons.length === 0) {
    throw new RangeError("At least one horizon is required");
  }
  let previousMs = 0;
  const keys = new Set<string>();
  for (const [index, horizon] of options.horizons.entries()) {
    if (horizon.key.trim().length === 0 || keys.has(horizon.key)) {
      throw new RangeError(`horizons[${index}].key must be non-empty and unique`);
    }
    keys.add(horizon.key);
    if (!Number.isSafeInteger(horizon.horizonMs) || horizon.horizonMs <= previousMs) {
      throw new RangeError("Horizons must have positive, strictly increasing horizonMs values");
    }
    previousMs = horizon.horizonMs;
  }

  const targetReturnBps = options.targetReturnBps ?? 10_000;
  const stopReturnBps = options.stopReturnBps ?? -5_000;
  if (!Number.isSafeInteger(targetReturnBps) || targetReturnBps < 0) {
    throw new RangeError("targetReturnBps must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(stopReturnBps) || stopReturnBps > 0) {
    throw new RangeError("stopReturnBps must be a non-positive safe integer");
  }
  if (targetReturnBps <= stopReturnBps) {
    throw new RangeError("targetReturnBps must exceed stopReturnBps");
  }
  return { targetReturnBps, stopReturnBps };
}

function validateExits(entry: ExecutableEntryObservation, exits: readonly DelayedExitObservation[]): void {
  let previousAt = entry.observedAt;
  let previousBlock = entry.blockNumber;
  for (const [index, exit] of exits.entries()) {
    assertTimestamp(exit.observedAt, `exits[${index}].observedAt`);
    assertBlock(exit.blockNumber, `exits[${index}].blockNumber`);
    if (exit.observedAt < previousAt
      || (exit.observedAt === previousAt && exit.blockNumber <= previousBlock)) {
      throw new RangeError("Exit observations must be strictly chronological");
    }
    previousAt = exit.observedAt;
    previousBlock = exit.blockNumber;

    if (exit.executable) {
      if (exit.quoteProceedsRaw === null) {
        throw new TypeError(`exits[${index}].quoteProceedsRaw is required when executable`);
      }
      rawInteger(exit.quoteProceedsRaw, `exits[${index}].quoteProceedsRaw`, true);
    } else if (exit.quoteProceedsRaw !== null) {
      throw new TypeError(`exits[${index}].quoteProceedsRaw must be null when non-executable`);
    }
  }
}

function returnAtExit(requested: bigint, spent: bigint, quoteProceedsRaw: string): number {
  const proceeds = rawInteger(quoteProceedsRaw, "quoteProceedsRaw", true);
  // Unspent quote stays in cash, so net PnL is exit proceeds minus actual spend,
  // measured against the entire requested capital allocation.
  return safeBps(proceeds - spent, requested, "net capital return");
}

function conservativeDrawdownBps(valuations: readonly Valuation[]): number {
  let peakValueBps = 10_000;
  let worstDrawdownBps = 0;
  for (const valuation of valuations) {
    const valueBps = Math.max(0, 10_000 + valuation.returnBps);
    if (valueBps > peakValueBps) peakValueBps = valueBps;
    const numerator = BigInt(valueBps - peakValueBps) * BPS;
    let drawdown = Number(numerator / BigInt(peakValueBps));
    if (numerator < 0n && numerator % BigInt(peakValueBps) !== 0n) drawdown -= 1;
    worstDrawdownBps = Math.min(worstDrawdownBps, drawdown);
  }
  return worstDrawdownBps;
}

/**
 * Builds execution-aware labels without accessing chain state.
 *
 * Returns are integer basis points of requested capital. A horizon only uses an
 * the first exit sampled at or after its scheduled timestamp, bounded by
 * maximumHorizonDelayMs. If that sample is missing or non-executable, the
 * horizon is explicitly assigned a total loss; an older successful quote is
 * never forward-filled. A target or stop observed before a horizon closes the
 * hypothetical position and locks that trigger return.
 */
export function buildExecutableLifecycle(
  entry: ExecutableEntryObservation,
  exits: readonly DelayedExitObservation[],
  options: ExecutableLifecycleOptions,
): ExecutableLifecycleOutcome {
  assertTimestamp(entry.observedAt, "entry.observedAt");
  assertBlock(entry.blockNumber, "entry.blockNumber");
  const requested = rawInteger(entry.requestedQuoteRaw, "entry.requestedQuoteRaw", false);
  const spent = rawInteger(entry.spentQuoteRaw, "entry.spentQuoteRaw", true);
  const tokenReceived = rawInteger(entry.tokenReceivedRaw, "entry.tokenReceivedRaw", true);
  if (spent > requested) throw new RangeError("entry.spentQuoteRaw cannot exceed requested capital");
  const { targetReturnBps, stopReturnBps } = validateOptions(options);
  validateExits(entry, exits);

  const entryFillBps = safeBps(spent, requested, "entry fill");
  const rejectionReason: EntryRejectionReason | null = tokenReceived === 0n
    ? "zero_token_output"
    : entryFillBps < options.minimumFillBps
      ? "below_minimum_fill"
      : null;
  if (rejectionReason !== null) {
    return {
      entryAccepted: false,
      entryFillBps,
      entryRejectionReason: rejectionReason,
      policyTrigger: null,
      horizons: options.horizons.map((horizon) => ({
        ...horizon,
        status: "entry_rejected",
        netCapitalReturnBps: null,
        observedAt: null,
        blockNumber: null,
        failureReason: rejectionReason,
      })),
      maxObservableReturnBps: null,
      minObservableReturnBps: null,
      drawdownAfterEntryBps: null,
      rug_or_dead: null,
      hit_2x_before_minus_50pct: null,
    };
  }

  const longestAt = entry.observedAt + (options.horizons.at(-1)?.horizonMs ?? 0);
  if (!Number.isSafeInteger(longestAt)) throw new RangeError("Latest horizon timestamp is unsafe");
  const exitValuations = exits
    .filter((exit): exit is DelayedExitObservation & { quoteProceedsRaw: string } =>
      exit.executable && exit.quoteProceedsRaw !== null && exit.observedAt <= longestAt)
    .map((exit): Valuation => ({
      observedAt: exit.observedAt,
      blockNumber: exit.blockNumber,
      returnBps: returnAtExit(requested, spent, exit.quoteProceedsRaw),
    }));

  let policyTrigger: PolicyTrigger | null = null;
  for (const valuation of exitValuations) {
    const kind: PolicyTriggerKind | null = valuation.returnBps >= targetReturnBps
      ? "target"
      : valuation.returnBps <= stopReturnBps
        ? "stop"
        : null;
    if (kind !== null) {
      policyTrigger = {
        kind,
        observedAt: valuation.observedAt,
        blockNumber: valuation.blockNumber,
        netCapitalReturnBps: valuation.returnBps,
      };
      break;
    }
  }

  const horizonValuations: Valuation[] = [];
  const horizons = options.horizons.map((horizon): ExecutableHorizonOutcome => {
    const scheduledAt = entry.observedAt + horizon.horizonMs;
    if (!Number.isSafeInteger(scheduledAt)) throw new RangeError(`Horizon ${horizon.key} timestamp is unsafe`);
    if (policyTrigger !== null && policyTrigger.observedAt <= scheduledAt) {
      return {
        ...horizon,
        status: policyTrigger.kind === "target" ? "target_triggered" : "stop_triggered",
        netCapitalReturnBps: policyTrigger.netCapitalReturnBps,
        observedAt: policyTrigger.observedAt,
        blockNumber: policyTrigger.blockNumber,
        failureReason: null,
      };
    }

    const latestAllowedAt = scheduledAt + options.maximumHorizonDelayMs;
    if (!Number.isSafeInteger(latestAllowedAt)) {
      throw new RangeError(`Horizon ${horizon.key} delay bound is unsafe`);
    }
    const sampled = exits.find((exit) =>
      exit.observedAt >= scheduledAt && exit.observedAt <= latestAllowedAt,
    );
    if (sampled === undefined) {
      horizonValuations.push({ observedAt: scheduledAt, blockNumber: Number.MAX_SAFE_INTEGER, returnBps: TOTAL_LOSS_BPS });
      return {
        ...horizon,
        status: "no_exit",
        netCapitalReturnBps: TOTAL_LOSS_BPS,
        observedAt: scheduledAt,
        blockNumber: null,
        failureReason: "missing_scheduled_exit_observation",
      };
    }
    if (!sampled.executable || sampled.quoteProceedsRaw === null) {
      horizonValuations.push({ observedAt: scheduledAt, blockNumber: sampled.blockNumber, returnBps: TOTAL_LOSS_BPS });
      return {
        ...horizon,
        status: "exit_failed",
        netCapitalReturnBps: TOTAL_LOSS_BPS,
        observedAt: sampled.observedAt,
        blockNumber: sampled.blockNumber,
        failureReason: sampled.failureReason ?? "non_executable_exit",
      };
    }
    const netCapitalReturnBps = returnAtExit(requested, spent, sampled.quoteProceedsRaw);
    return {
      ...horizon,
      status: "executable",
      netCapitalReturnBps,
      observedAt: sampled.observedAt,
      blockNumber: sampled.blockNumber,
      failureReason: null,
    };
  });

  const observableReturns = exitValuations.map((valuation) => valuation.returnBps);
  const path = [...exitValuations, ...horizonValuations]
    .sort((left, right) => left.observedAt - right.observedAt || left.blockNumber - right.blockNumber);
  let hit2xBeforeMinus50 = false;
  for (const valuation of path) {
    if (valuation.returnBps <= -5_000) break;
    if (valuation.returnBps >= 10_000) {
      hit2xBeforeMinus50 = true;
      break;
    }
  }

  const lastHorizon = options.horizons.at(-1);
  const lastScheduledAt = entry.observedAt + (lastHorizon?.horizonMs ?? 0);
  const lastAllowedAt = lastScheduledAt + options.maximumHorizonDelayMs;
  const lastSample = exits.find((exit) =>
    exit.observedAt >= lastScheduledAt && exit.observedAt <= lastAllowedAt,
  );
  const rugOrDead = lastSample === undefined
    || !lastSample.executable
    || lastSample.quoteProceedsRaw === null
    || BigInt(lastSample.quoteProceedsRaw) === 0n;

  return {
    entryAccepted: true,
    entryFillBps,
    entryRejectionReason: null,
    policyTrigger,
    horizons,
    maxObservableReturnBps: observableReturns.length === 0 ? null : Math.max(...observableReturns),
    minObservableReturnBps: observableReturns.length === 0 ? null : Math.min(...observableReturns),
    drawdownAfterEntryBps: conservativeDrawdownBps(path),
    rug_or_dead: rugOrDead,
    hit_2x_before_minus_50pct: hit2xBeforeMinus50,
  };
}
