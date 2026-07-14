import assert from "node:assert/strict";
import test from "node:test";
import { createCollectorMetrics, MetricsRegistry } from "../src/observability/metrics.js";

test("produces deterministic snapshots with bounded cumulative histogram buckets", () => {
  const registry = new MetricsRegistry();
  const requests = registry.counter("requests_total", "Request count.", ["route"]);
  const latency = registry.histogram("request_seconds", "Request latency.", [1, 5], ["route"]);

  requests.inc({ route: "z" });
  requests.inc({ route: "a" }, 2);
  latency.observe({ route: "a" }, 0.5);
  latency.observe({ route: "a" }, 3);
  latency.observe({ route: "a" }, 9);

  const first = registry.snapshot();
  const second = registry.snapshot();
  assert.deepEqual(first, second);
  assert.deepEqual(first.counters[0]?.samples.map((sample) => sample.labels.route), ["a", "z"]);
  assert.deepEqual(first.histograms[0]?.samples[0], {
    labels: { route: "a" },
    buckets: [
      { upperBound: 1, count: 1 },
      { upperBound: 5, count: 2 },
    ],
    count: 3,
    sum: 12.5,
  });
});

test("exports valid, escaped Prometheus text in stable order", () => {
  const registry = new MetricsRegistry();
  const gauge = registry.gauge("z_value", "A line\\break\nand more.", ["source"]);
  const counter = registry.counter("a_total", "First metric.");
  const histogram = registry.histogram("middle_seconds", "Middle metric.", [1, 2], ["kind"]);

  gauge.set({ source: 'rpc"one\\two\nthree' }, 4);
  counter.inc(undefined, 2);
  histogram.observe({ kind: "scan" }, 1.5);

  assert.equal(
    registry.toPrometheus(),
    [
      "# HELP a_total First metric.",
      "# TYPE a_total counter",
      "a_total 2",
      "# HELP middle_seconds Middle metric.",
      "# TYPE middle_seconds histogram",
      'middle_seconds_bucket{kind="scan",le="1"} 0',
      'middle_seconds_bucket{kind="scan",le="2"} 1',
      'middle_seconds_bucket{kind="scan",le="+Inf"} 1',
      'middle_seconds_sum{kind="scan"} 1.5',
      'middle_seconds_count{kind="scan"} 1',
      "# HELP z_value A line\\\\break\\nand more.",
      "# TYPE z_value gauge",
      'z_value{source="rpc\\"one\\\\two\\nthree"} 4',
      "",
    ].join("\n"),
  );
});

test("validates labels, monotonic counters, and histogram bounds", () => {
  const registry = new MetricsRegistry();
  const counter = registry.counter("events_total", "Events.", ["source"]);

  assert.throws(() => counter.inc(), /requires labels/);
  assert.throws(() => counter.inc({ source: "rpc" }, -1), /cannot decrease/);
  assert.throws(() => counter.inc({ source: "rpc", extra: "x" }), /requires labels/);
  assert.throws(() => registry.histogram("bad", "Bad.", [2, 1]), /finite and increasing/);
  assert.throws(() => registry.counter("events_total", "Duplicate."), /already registered/);
});

test("provides the complete collector operational metric set", () => {
  const metrics = createCollectorMetrics();
  metrics.cycles.inc({ outcome: "success" });
  metrics.cycleDurationSeconds.observe(undefined, 12);
  metrics.collectorLagSeconds.set(undefined, 2.5);
  metrics.collectorLagDistributionSeconds.observe(undefined, 2.5);
  metrics.rpcCalls.inc({ method: "eth_call", provider: "public" }, 3);
  metrics.rpcFailures.inc({ method: "eth_call", provider: "public" });
  metrics.queueDrops.inc({ queue: "snapshots", reason: "full" });
  metrics.poolsByTier.set({ tier: "hot" }, 42);
  metrics.marketSnapshots.inc({ source: "dexscreener" }, 10);
  metrics.stateSnapshots.inc({ amm_version: "v3" }, 8);
  metrics.errors.inc({ code: "timeout", component: "rpc" });

  const output = metrics.registry.toPrometheus();
  for (const name of [
    "memecoin_collector_cycle_duration_seconds",
    "memecoin_collector_lag_seconds",
    "memecoin_rpc_calls_total",
    "memecoin_rpc_failures_total",
    "memecoin_queue_drops_total",
    "memecoin_pools_by_tier",
    "memecoin_market_snapshots_total",
    "memecoin_state_snapshots_total",
    "memecoin_errors_total",
  ]) {
    assert.match(output, new RegExp(`# TYPE ${name} `));
  }
});
