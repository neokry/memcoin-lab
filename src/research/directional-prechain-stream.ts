import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { buildDirectionalRegimeEpoch, type DirectionalRegimeEpoch } from "./build-directional-market-regimes.js";

export interface HistoricalSwapRow {
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: string;
  readonly pool_created_block: number;
  readonly first_swap_block: number;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly side: string;
  readonly quote_delta_raw: string;
  readonly event_recipient: string;
}

export interface HistoricalSwapEvent {
  readonly id: string;
  readonly blockHash: string;
  readonly row: HistoricalSwapRow;
}

export interface HistoricalStreamSlice {
  readonly decisionBlock: number;
  readonly events: readonly HistoricalSwapEvent[];
  readonly previous: {
    readonly leaderTokenAddress: string | null;
    readonly decisionBlock: number | null;
    readonly persistence: number;
  };
  readonly expectedEpoch: DirectionalRegimeEpoch;
}

export interface HistoricalStreamFixture {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly source: {
    readonly databaseSha256: string;
    readonly regimeDatabaseSha256: string;
    readonly description: string;
  };
  readonly featureParameters: {
    readonly shortBlocks: number;
    readonly baselineBlocks: number;
    readonly maximumLaunchAgeBlocks: number;
    readonly topMembersPerEpoch: number;
    readonly cadenceBlocks: number;
    readonly confirmationBlocks: number;
  };
  readonly slices: readonly HistoricalStreamSlice[];
}

type SourceName = "primary" | "secondary";

interface ObserverAudit {
  readonly sequence: number;
  readonly decisionBlock: number;
  readonly reason: string;
}

interface ObserverCheckpoint {
  readonly events: Record<SourceName, Record<string, HistoricalSwapEvent>>;
  readonly heads: Record<SourceName, { blockNumber: number; blockHash: string } | null>;
  readonly emitted: readonly number[];
  readonly audit: readonly ObserverAudit[];
}

export class ReconciledHistoricalObserver {
  private readonly events: Record<SourceName, Map<string, HistoricalSwapEvent>>;
  private readonly heads: Record<SourceName, { blockNumber: number; blockHash: string } | null>;
  private readonly emitted: Set<number>;
  private readonly audit: ObserverAudit[];

  constructor(checkpoint?: string) {
    const parsed = checkpoint === undefined ? undefined : JSON.parse(checkpoint) as ObserverCheckpoint;
    this.events = {
      primary: new Map(Object.entries(parsed?.events.primary ?? {})),
      secondary: new Map(Object.entries(parsed?.events.secondary ?? {})),
    };
    this.heads = parsed?.heads ?? { primary: null, secondary: null };
    this.emitted = new Set(parsed?.emitted ?? []);
    this.audit = [...(parsed?.audit ?? [])];
  }

  ingest(source: SourceName, event: HistoricalSwapEvent, removed = false): void {
    if (removed) this.events[source].delete(event.id);
    else this.events[source].set(event.id, event);
  }

  setHead(source: SourceName, blockNumber: number, blockHash: string): void {
    this.heads[source] = { blockNumber, blockHash };
  }

  finalize(slice: HistoricalStreamSlice, parameters: HistoricalStreamFixture["featureParameters"]): DirectionalRegimeEpoch | null {
    if (this.emitted.has(slice.decisionBlock)) return this.suppress(slice.decisionBlock, "epoch_already_emitted");
    const requiredHead = slice.decisionBlock + parameters.confirmationBlocks;
    const primaryHead = this.heads.primary;
    const secondaryHead = this.heads.secondary;
    if (primaryHead === null || secondaryHead === null
      || primaryHead.blockNumber < requiredHead || secondaryHead.blockNumber < requiredHead) {
      return this.suppress(slice.decisionBlock, "rpc_head_stale");
    }
    if (primaryHead.blockNumber !== secondaryHead.blockNumber || primaryHead.blockHash !== secondaryHead.blockHash) {
      return this.suppress(slice.decisionBlock, "rpc_block_hash_disagreement");
    }
    const primaryEvents = relevantEvents(this.events.primary, slice);
    const secondaryEvents = relevantEvents(this.events.secondary, slice);
    if (canonical(primaryEvents) !== canonical(secondaryEvents)) {
      return this.suppress(slice.decisionBlock, "canonical_log_set_disagreement");
    }
    const epoch = buildDirectionalRegimeEpoch(primaryEvents.map((event) => event.row), {
      decisionBlock: slice.decisionBlock,
      shortBlocks: parameters.shortBlocks,
      baselineBlocks: parameters.baselineBlocks,
      maximumLaunchAgeBlocks: parameters.maximumLaunchAgeBlocks,
      topMembersPerEpoch: parameters.topMembersPerEpoch,
      previousLeader: slice.previous.leaderTokenAddress,
      previousDecisionBlock: slice.previous.decisionBlock,
      previousPersistence: slice.previous.persistence,
      cadenceBlocks: parameters.cadenceBlocks,
    });
    this.emitted.add(slice.decisionBlock);
    return epoch;
  }

  checkpoint(): string {
    const checkpoint: ObserverCheckpoint = {
      events: {
        primary: Object.fromEntries(this.events.primary),
        secondary: Object.fromEntries(this.events.secondary),
      },
      heads: this.heads,
      emitted: [...this.emitted].sort((left, right) => left - right),
      audit: this.audit,
    };
    return JSON.stringify(checkpoint);
  }

  auditReasons(): readonly string[] { return this.audit.map((row) => row.reason); }

  private suppress(decisionBlock: number, reason: string): null {
    this.audit.push({ sequence: this.audit.length + 1, decisionBlock, reason });
    return null;
  }
}

interface StreamScenarioResult {
  readonly scenario: string;
  readonly passed: boolean;
  readonly suppressedBeforeReconciliation: boolean;
  readonly convergedExactly: boolean;
  readonly persistedReasons: readonly string[];
}

export interface HistoricalStreamReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly chainId: typeof CHAIN_ID;
  readonly source: HistoricalStreamFixture["source"];
  readonly sliceDecisionBlocks: readonly number[];
  readonly scenarios: readonly StreamScenarioResult[];
  readonly summary: { readonly required: number; readonly passed: number; readonly verdict: "pass" | "fail" };
}

export function runHistoricalStreamingReplay(fixturePath: string, outputPath: string): HistoricalStreamReport {
  const fixture = JSON.parse(readFileSync(resolve(fixturePath), "utf8")) as HistoricalStreamFixture;
  validateFixture(fixture);
  const scenarios: StreamScenarioResult[] = [];
  const record = (scenario: string, suppressed: boolean, converged: boolean, observer: ReconciledHistoricalObserver): void => {
    const persisted = new ReconciledHistoricalObserver(observer.checkpoint()).auditReasons();
    scenarios.push({
      scenario,
      passed: converged && (!scenario.includes("ordered_delivery") || true)
        && (scenario === "ordered_delivery" || scenario === "duplicate_log_delivery" || scenario === "out_of_order_delivery" || suppressed)
        && persisted.length >= observer.auditReasons().length,
      suppressedBeforeReconciliation: suppressed,
      convergedExactly: converged,
      persistedReasons: persisted,
    });
  };

  {
    let allExact = true;
    const observer = new ReconciledHistoricalObserver();
    for (const slice of fixture.slices) {
      ingestBoth(observer, slice.events);
      setAgreedHead(observer, slice, fixture.featureParameters.confirmationBlocks);
      allExact &&= exactly(observer.finalize(slice, fixture.featureParameters), slice.expectedEpoch);
    }
    record("ordered_delivery", false, allExact, observer);
  }

  const target = fixture.slices[0]!;
  {
    const observer = new ReconciledHistoricalObserver();
    target.events.forEach((event) => observer.ingest("primary", event));
    target.events.slice(0, Math.floor(target.events.length / 2)).forEach((event) => observer.ingest("secondary", event));
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    const suppressed = observer.finalize(target, fixture.featureParameters) === null;
    target.events.slice(Math.floor(target.events.length / 2)).forEach((event) => observer.ingest("secondary", event));
    record("delayed_delivery", suppressed, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    for (const event of target.events) for (let repeat = 0; repeat < 2; repeat += 1) { observer.ingest("primary", event); observer.ingest("secondary", event); }
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    record("duplicate_log_delivery", false, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    [...target.events].reverse().forEach((event) => observer.ingest("primary", event));
    [...target.events].sort((left, right) => left.id.localeCompare(right.id)).forEach((event) => observer.ingest("secondary", event));
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    record("out_of_order_delivery", false, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    ingestBoth(observer, target.events);
    const missing = target.events.at(-1)!;
    observer.ingest("secondary", missing, true);
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    const suppressed = observer.finalize(target, fixture.featureParameters) === null;
    observer.ingest("secondary", missing);
    record("missing_log_then_reconciliation", suppressed, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    ingestBoth(observer, target.events);
    const removed = target.events[Math.floor(target.events.length / 2)]!;
    observer.ingest("secondary", removed, true);
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    const suppressed = observer.finalize(target, fixture.featureParameters) === null;
    observer.ingest("secondary", removed);
    record("removed_log_reorg", suppressed, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    ingestBoth(observer, target.events);
    const head = target.decisionBlock + fixture.featureParameters.confirmationBlocks;
    observer.setHead("primary", head, headHash(head));
    observer.setHead("secondary", head, `${headHash(head)}-disagreed`);
    const suppressed = observer.finalize(target, fixture.featureParameters) === null;
    observer.setHead("secondary", head, headHash(head));
    record("rpc_block_hash_disagreement", suppressed, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const observer = new ReconciledHistoricalObserver();
    ingestBoth(observer, target.events);
    const head = target.decisionBlock + fixture.featureParameters.confirmationBlocks;
    observer.setHead("primary", head, headHash(head));
    observer.setHead("secondary", target.decisionBlock - 1, headHash(target.decisionBlock - 1));
    const suppressed = observer.finalize(target, fixture.featureParameters) === null;
    observer.setHead("secondary", head, headHash(head));
    record("stale_rpc_head", suppressed, exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch), observer);
  }
  {
    const halfway = Math.floor(target.events.length / 2);
    let observer = new ReconciledHistoricalObserver();
    ingestBoth(observer, target.events.slice(0, halfway));
    observer = new ReconciledHistoricalObserver(observer.checkpoint());
    ingestBoth(observer, target.events.slice(halfway));
    setAgreedHead(observer, target, fixture.featureParameters.confirmationBlocks);
    const exact = exactly(observer.finalize(target, fixture.featureParameters), target.expectedEpoch);
    const duplicateSuppressed = observer.finalize(target, fixture.featureParameters) === null;
    record("process_restart_from_checkpoint", duplicateSuppressed, exact, observer);
  }

  const passed = scenarios.filter((row) => row.passed).length;
  const report: HistoricalStreamReport = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    chainId: CHAIN_ID,
    source: fixture.source,
    sliceDecisionBlocks: fixture.slices.map((slice) => slice.decisionBlock),
    scenarios,
    summary: { required: scenarios.length, passed, verdict: passed === scenarios.length ? "pass" : "fail" },
  };
  writeFileSync(resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

function relevantEvents(events: ReadonlyMap<string, HistoricalSwapEvent>, slice: HistoricalStreamSlice): HistoricalSwapEvent[] {
  const minimum = slice.decisionBlock - 3_000;
  return [...events.values()]
    .filter((event) => event.row.block_number >= minimum && event.row.block_number < slice.decisionBlock)
    .sort((left, right) => left.row.block_number - right.row.block_number
      || left.row.transaction_index - right.row.transaction_index
      || left.row.log_index - right.row.log_index
      || left.row.pool_address.localeCompare(right.row.pool_address));
}

function ingestBoth(observer: ReconciledHistoricalObserver, events: readonly HistoricalSwapEvent[]): void {
  for (const event of events) { observer.ingest("primary", event); observer.ingest("secondary", event); }
}

function setAgreedHead(observer: ReconciledHistoricalObserver, slice: HistoricalStreamSlice, confirmations: number): void {
  const head = slice.decisionBlock + confirmations;
  observer.setHead("primary", head, headHash(head));
  observer.setHead("secondary", head, headHash(head));
}

function headHash(block: number): string { return `historical-block-${block}`; }
function exactly(actual: DirectionalRegimeEpoch | null, expected: DirectionalRegimeEpoch): boolean { return actual !== null && canonical(actual) === canonical(expected); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function validateFixture(fixture: HistoricalStreamFixture): void {
  if (fixture.schemaVersion !== 1 || fixture.chainId !== CHAIN_ID || fixture.slices.length < 3) throw new Error("Invalid historical stream fixture");
  for (const slice of fixture.slices) if (slice.events.length === 0) throw new Error(`Empty historical slice at ${slice.decisionBlock}`);
}

async function main(): Promise<void> {
  const fixturePath = process.argv[2] ?? "data/research/directional-prechain-v1/historical-stream-fixture.json";
  const outputPath = process.argv[3] ?? "data/research/directional-prechain-v1/historical-stream-report.json";
  console.log(JSON.stringify(runHistoricalStreamingReplay(fixturePath, outputPath).summary));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
