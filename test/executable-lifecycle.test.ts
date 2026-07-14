import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExecutableLifecycle,
  type DelayedExitObservation,
  type ExecutableEntryObservation,
  type ExecutableLifecycleOptions,
} from "../src/research/executable-lifecycle.js";

const ENTRY_AT = 1_000_000;
const ENTRY: ExecutableEntryObservation = {
  observedAt: ENTRY_AT,
  blockNumber: 100,
  requestedQuoteRaw: "1000",
  spentQuoteRaw: "1000",
  tokenReceivedRaw: "5000",
};

const OPTIONS: ExecutableLifecycleOptions = {
  minimumFillBps: 8_000,
  maximumHorizonDelayMs: 5_000,
  horizons: [
    { key: "m5", horizonMs: 300_000 },
    { key: "h1", horizonMs: 3_600_000 },
  ],
  targetReturnBps: 10_000,
  stopReturnBps: -5_000,
};

function exit(
  elapsedMs: number,
  quoteProceedsRaw: string | null,
  overrides: Partial<DelayedExitObservation> = {},
): DelayedExitObservation {
  return {
    observedAt: ENTRY_AT + elapsedMs,
    blockNumber: 100 + Math.floor(elapsedMs / 1_000) + 1,
    executable: quoteProceedsRaw !== null,
    quoteProceedsRaw,
    failureReason: quoteProceedsRaw === null ? "sell_reverted" : null,
    ...overrides,
  };
}

test("labels full-fill executable horizons with raw-unit capital returns", () => {
  const outcome = buildExecutableLifecycle(ENTRY, [
    exit(300_000, "1250"),
    exit(3_600_000, "900"),
  ], OPTIONS);

  assert.equal(outcome.entryAccepted, true);
  assert.equal(outcome.entryFillBps, 10_000);
  assert.equal(outcome.policyTrigger, null);
  assert.deepEqual(outcome.horizons.map((horizon) => ({
    status: horizon.status,
    returnBps: horizon.netCapitalReturnBps,
  })), [
    { status: "executable", returnBps: 2_500 },
    { status: "executable", returnBps: -1_000 },
  ]);
  assert.equal(outcome.maxObservableReturnBps, 2_500);
  assert.equal(outcome.minObservableReturnBps, -1_000);
  assert.equal(outcome.drawdownAfterEntryBps, -2_800);
  assert.equal(outcome.rug_or_dead, false);
});

test("keeps unspent capital in partial-fill return math", () => {
  const outcome = buildExecutableLifecycle({
    ...ENTRY,
    spentQuoteRaw: "500",
  }, [
    exit(300_000, "1000"),
    exit(3_600_000, "500"),
  ], { ...OPTIONS, minimumFillBps: 5_000, targetReturnBps: 6_000 });

  assert.equal(outcome.entryFillBps, 5_000);
  assert.equal(outcome.horizons[0]?.netCapitalReturnBps, 5_000);
  assert.equal(outcome.horizons[1]?.netCapitalReturnBps, 0);
  assert.equal(outcome.hit_2x_before_minus_50pct, false);
});

test("locks target before a later stop and records threshold ordering", () => {
  const outcome = buildExecutableLifecycle(ENTRY, [
    exit(60_000, "2000"),
    exit(120_000, "400"),
    exit(300_000, "1200"),
    exit(3_600_000, "100"),
  ], OPTIONS);

  assert.equal(outcome.policyTrigger?.kind, "target");
  assert.equal(outcome.policyTrigger?.netCapitalReturnBps, 10_000);
  assert.equal(outcome.horizons[0]?.status, "target_triggered");
  assert.equal(outcome.horizons[1]?.netCapitalReturnBps, 10_000);
  assert.equal(outcome.hit_2x_before_minus_50pct, true);
});

test("locks stop before a later target", () => {
  const outcome = buildExecutableLifecycle(ENTRY, [
    exit(60_000, "500"),
    exit(120_000, "2500"),
    exit(300_000, "1200"),
    exit(3_600_000, "1200"),
  ], OPTIONS);

  assert.equal(outcome.policyTrigger?.kind, "stop");
  assert.equal(outcome.policyTrigger?.netCapitalReturnBps, -5_000);
  assert.equal(outcome.horizons[0]?.status, "stop_triggered");
  assert.equal(outcome.horizons[1]?.netCapitalReturnBps, -5_000);
  assert.equal(outcome.hit_2x_before_minus_50pct, false);
});

test("rejects entries below the configured minimum fill", () => {
  const outcome = buildExecutableLifecycle({
    ...ENTRY,
    spentQuoteRaw: "799",
  }, [exit(300_000, "2000"), exit(3_600_000, "2000")], OPTIONS);

  assert.equal(outcome.entryAccepted, false);
  assert.equal(outcome.entryFillBps, 7_990);
  assert.equal(outcome.entryRejectionReason, "below_minimum_fill");
  assert.ok(outcome.horizons.every((horizon) => horizon.status === "entry_rejected"));
  assert.equal(outcome.maxObservableReturnBps, null);
  assert.equal(outcome.rug_or_dead, null);
});

test("values a missing or failed required exit as a total loss without forward-fill", () => {
  const outcome = buildExecutableLifecycle(ENTRY, [
    exit(299_999, "1100"),
    exit(3_600_000, null),
  ], OPTIONS);

  assert.deepEqual(outcome.horizons.map((horizon) => ({
    status: horizon.status,
    returnBps: horizon.netCapitalReturnBps,
    reason: horizon.failureReason,
  })), [
    {
      status: "no_exit",
      returnBps: -10_000,
      reason: "missing_scheduled_exit_observation",
    },
    { status: "exit_failed", returnBps: -10_000, reason: "sell_reverted" },
  ]);
  assert.equal(outcome.maxObservableReturnBps, 1_000);
  assert.equal(outcome.minObservableReturnBps, 1_000);
  assert.equal(outcome.drawdownAfterEntryBps, -10_000);
  assert.equal(outcome.rug_or_dead, true);
  assert.equal(outcome.hit_2x_before_minus_50pct, false);
});

test("uses the first post-horizon sample within the explicit delay bound", () => {
  const outcome = buildExecutableLifecycle(ENTRY, [
    exit(299_999, "3000"),
    exit(300_002, "1250"),
    exit(3_606_000, "2500"),
  ], { ...OPTIONS, targetReturnBps: 100_000 });

  assert.equal(outcome.horizons[0]?.status, "executable");
  assert.equal(outcome.horizons[0]?.observedAt, ENTRY_AT + 300_002);
  assert.equal(outcome.horizons[0]?.netCapitalReturnBps, 2_500);
  assert.equal(outcome.horizons[1]?.status, "no_exit");
  assert.equal(outcome.horizons[1]?.netCapitalReturnBps, -10_000);
});
