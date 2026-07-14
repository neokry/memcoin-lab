export type MetricLabels = Readonly<Record<string, string>>;

export interface MetricSample {
  readonly labels: MetricLabels;
  readonly value: number;
}

export interface CounterSnapshot {
  readonly type: "counter";
  readonly name: string;
  readonly help: string;
  readonly samples: readonly MetricSample[];
}

export interface GaugeSnapshot {
  readonly type: "gauge";
  readonly name: string;
  readonly help: string;
  readonly samples: readonly MetricSample[];
}

export interface HistogramSampleSnapshot {
  readonly labels: MetricLabels;
  readonly buckets: readonly Readonly<{ upperBound: number; count: number }>[];
  readonly count: number;
  readonly sum: number;
}

export interface HistogramSnapshot {
  readonly type: "histogram";
  readonly name: string;
  readonly help: string;
  readonly bounds: readonly number[];
  readonly samples: readonly HistogramSampleSnapshot[];
}

export interface MetricsSnapshot {
  readonly counters: readonly CounterSnapshot[];
  readonly gauges: readonly GaugeSnapshot[];
  readonly histograms: readonly HistogramSnapshot[];
}

interface MetricDefinition {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
}

interface StoredSample {
  readonly labels: MetricLabels;
  value: number;
}

interface StoredHistogramSample {
  readonly labels: MetricLabels;
  readonly bucketCounts: number[];
  count: number;
  sum: number;
}

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateDefinition(name: string, help: string, labelNames: readonly string[]): void {
  if (!METRIC_NAME.test(name)) throw new Error(`Invalid metric name: ${name}`);
  if (help.length === 0) throw new Error(`Metric ${name} must have help text`);
  if (new Set(labelNames).size !== labelNames.length) {
    throw new Error(`Metric ${name} has duplicate label names`);
  }
  for (const label of labelNames) {
    if (!LABEL_NAME.test(label) || label === "le") {
      throw new Error(`Invalid label name for ${name}: ${label}`);
    }
  }
}

function normalizeLabels(definition: MetricDefinition, labels: MetricLabels = {}): {
  key: string;
  labels: MetricLabels;
} {
  const provided = Object.keys(labels).sort(compareStrings);
  const expected = [...definition.labelNames].sort(compareStrings);
  if (provided.length !== expected.length || provided.some((name, index) => name !== expected[index])) {
    throw new Error(
      `Metric ${definition.name} requires labels [${expected.join(", ")}], got [${provided.join(", ")}]`,
    );
  }

  const normalized: Record<string, string> = {};
  for (const name of expected) normalized[name] = labels[name] ?? "";
  return { key: JSON.stringify(normalized), labels: Object.freeze(normalized) };
}

function assertFinite(value: number, operation: string): void {
  if (!Number.isFinite(value)) throw new Error(`${operation} requires a finite value`);
}

function sortedSamples<T extends { readonly labels: MetricLabels }>(samples: Iterable<T>): T[] {
  return [...samples].sort((left, right) =>
    compareStrings(JSON.stringify(left.labels), JSON.stringify(right.labels)),
  );
}

abstract class NumberMetric {
  protected readonly samples = new Map<string, StoredSample>();

  protected constructor(protected readonly definition: MetricDefinition) {}

  protected sample(labels?: MetricLabels): StoredSample {
    const normalized = normalizeLabels(this.definition, labels);
    let sample = this.samples.get(normalized.key);
    if (sample === undefined) {
      sample = { labels: normalized.labels, value: 0 };
      this.samples.set(normalized.key, sample);
    }
    return sample;
  }

  protected snapshotSamples(): MetricSample[] {
    return sortedSamples(this.samples.values()).map(({ labels, value }) => ({ labels, value }));
  }
}

export class Counter extends NumberMetric {
  constructor(definition: MetricDefinition) {
    super(definition);
  }

  inc(labels?: MetricLabels, value = 1): void {
    assertFinite(value, `Counter ${this.definition.name} increment`);
    if (value < 0) throw new Error(`Counter ${this.definition.name} cannot decrease`);
    this.sample(labels).value += value;
  }

  snapshot(): CounterSnapshot {
    return {
      type: "counter",
      name: this.definition.name,
      help: this.definition.help,
      samples: this.snapshotSamples(),
    };
  }
}

export class Gauge extends NumberMetric {
  constructor(definition: MetricDefinition) {
    super(definition);
  }

  set(labels: MetricLabels | undefined, value: number): void {
    assertFinite(value, `Gauge ${this.definition.name} assignment`);
    this.sample(labels).value = value;
  }

  inc(labels?: MetricLabels, value = 1): void {
    assertFinite(value, `Gauge ${this.definition.name} increment`);
    this.sample(labels).value += value;
  }

  dec(labels?: MetricLabels, value = 1): void {
    assertFinite(value, `Gauge ${this.definition.name} decrement`);
    this.sample(labels).value -= value;
  }

  snapshot(): GaugeSnapshot {
    return {
      type: "gauge",
      name: this.definition.name,
      help: this.definition.help,
      samples: this.snapshotSamples(),
    };
  }
}

export class Histogram {
  private readonly samples = new Map<string, StoredHistogramSample>();

  constructor(
    private readonly definition: MetricDefinition,
    readonly bounds: readonly number[],
  ) {
    if (bounds.length === 0) throw new Error(`Histogram ${definition.name} requires bounds`);
    let previous = -Infinity;
    for (const bound of bounds) {
      if (!Number.isFinite(bound) || bound <= previous) {
        throw new Error(`Histogram ${definition.name} bounds must be finite and increasing`);
      }
      previous = bound;
    }
    this.bounds = Object.freeze([...bounds]);
  }

  observe(labels: MetricLabels | undefined, value: number): void {
    assertFinite(value, `Histogram ${this.definition.name} observation`);
    const normalized = normalizeLabels(this.definition, labels);
    let sample = this.samples.get(normalized.key);
    if (sample === undefined) {
      sample = {
        labels: normalized.labels,
        bucketCounts: Array.from({ length: this.bounds.length }, () => 0),
        count: 0,
        sum: 0,
      };
      this.samples.set(normalized.key, sample);
    }
    const bucketIndex = this.bounds.findIndex((bound) => value <= bound);
    if (bucketIndex >= 0) sample.bucketCounts[bucketIndex] = (sample.bucketCounts[bucketIndex] ?? 0) + 1;
    sample.count += 1;
    sample.sum += value;
  }

  snapshot(): HistogramSnapshot {
    return {
      type: "histogram",
      name: this.definition.name,
      help: this.definition.help,
      bounds: this.bounds,
      samples: sortedSamples(this.samples.values()).map((sample) => {
        let cumulative = 0;
        const buckets = this.bounds.map((upperBound, index) => {
          cumulative += sample.bucketCounts[index] ?? 0;
          return { upperBound, count: cumulative };
        });
        return { labels: sample.labels, buckets, count: sample.count, sum: sample.sum };
      }),
    };
  }
}

type RegisteredMetric = Counter | Gauge | Histogram;

export class MetricsRegistry {
  private readonly metrics = new Map<string, RegisteredMetric>();

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.register(name, help, labelNames, (definition) => new Counter(definition));
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return this.register(name, help, labelNames, (definition) => new Gauge(definition));
  }

  histogram(
    name: string,
    help: string,
    bounds: readonly number[],
    labelNames: readonly string[] = [],
  ): Histogram {
    return this.register(name, help, labelNames, (definition) => new Histogram(definition, bounds));
  }

  snapshot(): MetricsSnapshot {
    const metrics = [...this.metrics.values()].sort((left, right) =>
      compareStrings(left.snapshot().name, right.snapshot().name),
    );
    return {
      counters: metrics.filter((metric): metric is Counter => metric instanceof Counter).map((m) => m.snapshot()),
      gauges: metrics.filter((metric): metric is Gauge => metric instanceof Gauge).map((m) => m.snapshot()),
      histograms: metrics
        .filter((metric): metric is Histogram => metric instanceof Histogram)
        .map((m) => m.snapshot()),
    };
  }

  toPrometheus(): string {
    const snapshots = [
      ...this.snapshot().counters,
      ...this.snapshot().gauges,
      ...this.snapshot().histograms,
    ].sort((left, right) => compareStrings(left.name, right.name));
    const lines: string[] = [];

    for (const metric of snapshots) {
      lines.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      if (metric.type === "histogram") {
        for (const sample of metric.samples) {
          for (const bucket of sample.buckets) {
            lines.push(`${metric.name}_bucket${formatLabels(sample.labels, { le: String(bucket.upperBound) })} ${bucket.count}`);
          }
          lines.push(`${metric.name}_bucket${formatLabels(sample.labels, { le: "+Inf" })} ${sample.count}`);
          lines.push(`${metric.name}_sum${formatLabels(sample.labels)} ${formatNumber(sample.sum)}`);
          lines.push(`${metric.name}_count${formatLabels(sample.labels)} ${sample.count}`);
        }
      } else {
        for (const sample of metric.samples) {
          lines.push(`${metric.name}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`);
        }
      }
    }
    return `${lines.join("\n")}\n`;
  }

  private register<T extends RegisteredMetric>(
    name: string,
    help: string,
    labelNames: readonly string[],
    create: (definition: MetricDefinition) => T,
  ): T {
    validateDefinition(name, help, labelNames);
    if (this.metrics.has(name)) throw new Error(`Metric already registered: ${name}`);
    const metric = create({ name, help, labelNames: Object.freeze([...labelNames]) });
    this.metrics.set(name, metric);
    return metric;
  }
}

function escapeHelp(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function formatLabels(labels: MetricLabels, extra: MetricLabels = {}): string {
  const entries = Object.entries({ ...labels, ...extra }).sort(([left], [right]) => compareStrings(left, right));
  if (entries.length === 0) return "";
  return `{${entries.map(([name, value]) => `${name}="${escapeLabel(value)}"`).join(",")}}`;
}

function formatNumber(value: number): string {
  if (Object.is(value, -0)) return "0";
  return String(value);
}

export interface CollectorMetrics {
  readonly registry: MetricsRegistry;
  readonly cycles: Counter;
  readonly cycleDurationSeconds: Histogram;
  readonly collectorLagSeconds: Gauge;
  readonly collectorLagDistributionSeconds: Histogram;
  readonly rpcCalls: Counter;
  readonly rpcFailures: Counter;
  readonly queueDrops: Counter;
  readonly poolsByTier: Gauge;
  readonly marketSnapshots: Counter;
  readonly stateSnapshots: Counter;
  readonly errors: Counter;
}

export function createCollectorMetrics(registry = new MetricsRegistry()): CollectorMetrics {
  return {
    registry,
    cycles: registry.counter("memecoin_collector_cycles_total", "Collector cycles by outcome.", ["outcome"]),
    cycleDurationSeconds: registry.histogram(
      "memecoin_collector_cycle_duration_seconds",
      "Collector cycle duration in seconds.",
      [0.5, 1, 2.5, 5, 10, 20, 30, 60, 120, 300],
    ),
    collectorLagSeconds: registry.gauge(
      "memecoin_collector_lag_seconds",
      "Latest collector lag behind the observed chain head in seconds.",
    ),
    collectorLagDistributionSeconds: registry.histogram(
      "memecoin_collector_lag_distribution_seconds",
      "Distribution of collector lag behind the observed chain head in seconds.",
      [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300],
    ),
    rpcCalls: registry.counter("memecoin_rpc_calls_total", "RPC calls by provider and method.", ["method", "provider"]),
    rpcFailures: registry.counter("memecoin_rpc_failures_total", "RPC failures by provider and method.", ["method", "provider"]),
    queueDrops: registry.counter("memecoin_queue_drops_total", "Dropped queue items by queue and reason.", ["queue", "reason"]),
    poolsByTier: registry.gauge("memecoin_pools_by_tier", "Pools currently assigned to each scheduling tier.", ["tier"]),
    marketSnapshots: registry.counter("memecoin_market_snapshots_total", "Persisted market snapshots.", ["source"]),
    stateSnapshots: registry.counter("memecoin_state_snapshots_total", "Persisted onchain state snapshots.", ["amm_version"]),
    errors: registry.counter("memecoin_errors_total", "Operational errors by component and code.", ["code", "component"]),
  };
}
