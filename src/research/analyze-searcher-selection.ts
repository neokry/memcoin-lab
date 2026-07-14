import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";

export const SELECTION_FEATURES = [
  "priorSwapsWindow",
  "priorRoutingRecipientBreadth",
  "buyShareBps",
  "sellShareBps",
  "lastSwapRecencyBlocks",
] as const;

export type SelectionFeature = typeof SELECTION_FEATURES[number];

interface SourceControlsReport {
  readonly schemaVersion: number;
  readonly generatedAt: number;
  readonly configuration: {
    readonly trailingWindowBlocks: number;
    readonly maxControls: number;
    readonly deterministicSeed: string;
  };
  readonly limitations: readonly string[];
  readonly source: {
    readonly candidateAddresses: readonly string[];
  };
  readonly summary: {
    readonly choiceEvents: number;
    readonly flowConfirmationEvents: number;
    readonly eventsWithControls: number;
    readonly sampledControls: number;
  };
  readonly byCandidate: readonly {
    readonly address: string;
    readonly flowConfirmationEvents: number;
  }[];
}

interface ChoiceMemberRow {
  readonly event_id: string;
  readonly candidate_address: string;
  readonly transaction_hash: string;
  readonly entry_block: number;
  readonly entry_transaction_index: number;
  readonly selected_token_address: string;
  readonly trailing_window_blocks: number;
  readonly role: "selected" | "skipped_control";
  readonly ordinal: number;
  readonly token_address: string;
  readonly prior_swaps_window: number;
  readonly prior_buys_window: number;
  readonly prior_sells_window: number;
  readonly prior_event_recipients_window: number;
  readonly last_swap_block: number;
}

export interface SelectionMember {
  readonly tokenAddress: string;
  readonly priorSwapsWindow: number;
  readonly priorRoutingRecipientBreadth: number;
  readonly buyShareBps: number;
  readonly sellShareBps: number;
  readonly lastSwapRecencyBlocks: number;
}

export interface SelectionChoiceEvent {
  readonly eventId: string;
  readonly candidateAddress: string;
  readonly transactionHash: string;
  readonly entryBlock: number;
  readonly entryTransactionIndex: number;
  readonly selectedTokenAddress: string;
  readonly selected: SelectionMember;
  readonly controls: readonly SelectionMember[];
}

export interface ExactRational {
  readonly numerator: string;
  readonly denominator: string;
}

export interface DistributionSummary {
  readonly count: number;
  readonly exactSum: ExactRational;
  readonly mean: number;
  readonly median: number;
}

export interface BootstrapInterval {
  readonly iterations: 10_000;
  readonly clusterUnit: "selected_token_address";
  readonly clusters: number;
  readonly lower95: number;
  readonly upper95: number;
}

export interface FeatureFingerprint {
  readonly feature: SelectionFeature;
  readonly selected: DistributionSummary;
  readonly eventBalancedControl: DistributionSummary;
  readonly pairedDifference: DistributionSummary;
  readonly selectedWithinChoice: {
    readonly rankDirection: "rank_1_is_highest";
    readonly tieMethod: "midrank";
    readonly meanRank: number;
    readonly medianRank: number;
    readonly meanChoiceSize: number;
    readonly meanPercentileBps: number;
    readonly medianPercentileBps: number;
    readonly aboveAllControlsEvents: number;
    readonly aboveAllControlsFractionBps: number;
  };
  readonly selectedTokenClusterBootstrap95: BootstrapInterval;
}

export interface SelectionSlice {
  readonly eventCount: number;
  readonly selectedTokenClusters: number;
  readonly features: readonly FeatureFingerprint[];
}

export interface AddressSelectionFingerprint {
  readonly address: string;
  readonly flowConfirmationEvents: number;
  readonly excludedEventsWithoutControls: number;
  readonly overall: SelectionSlice;
  readonly chronologicalQuartiles: readonly {
    readonly quartile: 1 | 2 | 3 | 4;
    readonly firstEntryBlock: number | null;
    readonly lastEntryBlock: number | null;
    readonly analysis: SelectionSlice;
  }[];
}

export interface SearcherSelectionReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly source: {
      readonly controlsDatabasePath: string;
      readonly controlsDatabaseSha256: string;
      readonly controlsReportPath: string;
      readonly controlsReportSha256: string;
    readonly controlsReportGeneratedAt: number;
    readonly controlsReportSchemaVersion: number;
    readonly trailingWindowBlocks: number;
    readonly maxControls: number;
    readonly deterministicControlSeed: string;
  };
  readonly methodology: {
    readonly scope: string;
    readonly eventWeighting: string;
    readonly featureDefinitions: Readonly<Record<SelectionFeature, string>>;
    readonly rankAndPercentile: string;
    readonly chronology: string;
    readonly bootstrap: string;
  };
  readonly caveats: readonly string[];
  readonly summary: {
    readonly flowConfirmationEvents: number;
    readonly analyzedEvents: number;
    readonly excludedEventsWithoutControls: number;
    readonly candidateAddresses: number;
  };
  readonly byAddress: readonly AddressSelectionFingerprint[];
}

interface Rational {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

interface RankedDifference {
  readonly cluster: string;
  readonly selected: Rational;
  readonly control: Rational;
  readonly difference: Rational;
  readonly rank: number;
  readonly choiceSize: number;
  readonly percentileBps: number;
  readonly aboveAll: boolean;
}

const BOOTSTRAP_ITERATIONS = 10_000 as const;
const BOOTSTRAP_SEED = "searcher-selection-fingerprint-v1";

export function analyzeSearcherSelection(input: {
  readonly databasePath: string;
  readonly sourceReportPath: string;
  readonly outputPath?: string;
}): SearcherSelectionReport {
  const databasePath = resolve(input.databasePath);
  const sourceReportPath = resolve(input.sourceReportPath);
  const databaseBefore = statIdentity(databasePath);
  const controlsDatabaseSha256 = sha256FileSync(databasePath);
  const controlsReportSha256 = sha256FileSync(sourceReportPath);
  const sourceReport = parseSourceReport(sourceReportPath);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  let events: readonly SelectionChoiceEvent[];
  let counts: { flow: number; withoutControls: number };
  try {
    validateSource(database, sourceReport);
    ({ events, ...counts } = readFlowConfirmationEvents(database));
  } finally {
    database.close();
  }
  if (statIdentity(databasePath) !== databaseBefore) {
    throw new Error("Source mismatch: controls database changed while the analyzer was reading it");
  }

  const byAddressEvents = new Map<string, SelectionChoiceEvent[]>();
  for (const event of events) {
    const address = event.candidateAddress.toLowerCase();
    const current = byAddressEvents.get(address) ?? [];
    current.push(event);
    byAddressEvents.set(address, current);
  }

  const byAddress = [...byAddressEvents.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([address, addressEvents]): AddressSelectionFingerprint => {
      const ordered = orderEvents(addressEvents);
      const quartiles = splitChronologicalQuartiles(ordered);
      const flowForAddress = flowCountForAddress(sourceReport, address);
      return {
        address,
        flowConfirmationEvents: flowForAddress,
        excludedEventsWithoutControls: flowForAddress - ordered.length,
        overall: summarizeSelectionSlice(ordered, `${address}:overall`),
        chronologicalQuartiles: quartiles.map((quartileEvents, index) => ({
          quartile: (index + 1) as 1 | 2 | 3 | 4,
          firstEntryBlock: quartileEvents[0]?.entryBlock ?? null,
          lastEntryBlock: quartileEvents.at(-1)?.entryBlock ?? null,
          analysis: summarizeSelectionSlice(quartileEvents, `${address}:q${index + 1}`),
        })),
      };
    });

  // Preserve addresses whose flow-confirmation events all lacked controls.
  for (const candidate of sourceReport.byCandidate.map((value) => value.address.toLowerCase()).sort()) {
    if (byAddress.some((row) => row.address === candidate)) continue;
    const flow = flowCountForAddress(sourceReport, candidate);
    if (flow === 0) continue;
    byAddress.push({
      address: candidate,
      flowConfirmationEvents: flow,
      excludedEventsWithoutControls: flow,
      overall: summarizeSelectionSlice([], `${candidate}:overall`),
      chronologicalQuartiles: ([1, 2, 3, 4] as const).map((quartile) => ({
        quartile,
        firstEntryBlock: null,
        lastEntryBlock: null,
        analysis: summarizeSelectionSlice([], `${candidate}:q${quartile}`),
      })),
    });
  }
  byAddress.sort((left, right) => left.address.localeCompare(right.address));

  const report: SearcherSelectionReport = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    source: {
      controlsDatabasePath: databasePath,
      controlsDatabaseSha256,
      controlsReportPath: sourceReportPath,
      controlsReportSha256,
      controlsReportGeneratedAt: sourceReport.generatedAt,
      controlsReportSchemaVersion: sourceReport.schemaVersion,
      trailingWindowBlocks: sourceReport.configuration.trailingWindowBlocks,
      maxControls: sourceReport.configuration.maxControls,
      deterministicControlSeed: sourceReport.configuration.deterministicSeed,
    },
    methodology: {
      scope: "Flow-confirmation choice events only. No outcomes, future state, chain calls, or trading actions are used.",
      eventWeighting: "Each event has equal weight. Its control comparator is the arithmetic mean of that event's deterministic skipped controls, preventing events with more controls from dominating.",
      featureDefinitions: {
        priorSwapsWindow: "Integer swap count in the configured trailing window through entry block b-1.",
        priorRoutingRecipientBreadth: "Integer distinct event_recipient count in the trailing window. This is routing-recipient breadth, not economic-actor breadth.",
        buyShareBps: "floor(10,000 * prior buys / prior swaps) using only trailing pre-entry activity.",
        sellShareBps: "floor(10,000 * prior sells / prior swaps) using only trailing pre-entry activity.",
        lastSwapRecencyBlocks: "entry block minus the last observed swap block; larger values are less recent.",
      },
      rankAndPercentile: "Rank 1 is the highest feature value and ties use midranks. Percentile bps equals controls below plus half of tied controls, divided by control count. Above-all is strict.",
      chronology: "Events are ordered by block, transaction index, and event id, then split into four contiguous near-equal groups with earlier groups receiving any remainder.",
      bootstrap: "Deterministic 10,000-iteration percentile bootstrap resampling selected-token clusters with replacement inside each address and chronological slice; all events in a sampled cluster move together.",
    },
    caveats: [
      "These are exploratory activity controls without liquidity or executability matching.",
      "The source lacks as-of liquidity, fixed-notional executability, fee-tier matching, and pool-creation transaction ordering.",
      "No outcome matching is performed, so this report fingerprints observable selection behavior and does not estimate profitability or causal alpha.",
      "Deterministically sampled controls are a subset of the activity opportunity set and may not represent every skipped token.",
      "event_recipient is a routing recipient and must not be interpreted as a unique trader or wallet owner.",
      "Addresses were selected from prior research and are analyzed separately; cross-address pooling would confound different mechanisms.",
    ],
    summary: {
      flowConfirmationEvents: counts.flow,
      analyzedEvents: events.length,
      excludedEventsWithoutControls: counts.withoutControls,
      candidateAddresses: byAddress.length,
    },
    byAddress,
  };
  if (input.outputPath !== undefined) writeJsonAtomic(resolve(input.outputPath), report);
  return report;
}

function parseSourceReport(path: string): SourceControlsReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Unable to parse controls source report ${path}: ${String(error)}`);
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Number.isSafeInteger(parsed.generatedAt)
    || !isRecord(parsed.configuration) || typeof parsed.configuration.trailingWindowBlocks !== "number"
    || !Number.isSafeInteger(parsed.configuration.trailingWindowBlocks)
    || parsed.configuration.trailingWindowBlocks <= 0 || !Number.isSafeInteger(parsed.configuration.maxControls)
    || typeof parsed.configuration.maxControls !== "number" || parsed.configuration.maxControls < 0
    || typeof parsed.configuration.deterministicSeed !== "string"
    || !Array.isArray(parsed.limitations) || !parsed.limitations.every((value) => typeof value === "string")
    || !isRecord(parsed.source) || !Array.isArray(parsed.source.candidateAddresses)
    || !isRecord(parsed.summary) || !Number.isSafeInteger(parsed.summary.choiceEvents)
    || !Number.isSafeInteger(parsed.summary.flowConfirmationEvents)
    || !Number.isSafeInteger(parsed.summary.eventsWithControls)
    || !Number.isSafeInteger(parsed.summary.sampledControls) || !Array.isArray(parsed.byCandidate)) {
    throw new Error(`Controls source report is not schema version 1 or is malformed: ${path}`);
  }
  if (!parsed.source.candidateAddresses.every((value) => typeof value === "string")) {
    throw new Error(`Controls source report candidate addresses are malformed: ${path}`);
  }
  if (!parsed.byCandidate.every((value) => isRecord(value) && typeof value.address === "string"
    && typeof value.flowConfirmationEvents === "number" && Number.isSafeInteger(value.flowConfirmationEvents)
    && value.flowConfirmationEvents >= 0)) {
    throw new Error(`Controls source report candidate summaries are malformed: ${path}`);
  }
  return parsed as unknown as SourceControlsReport;
}

function validateSource(database: DatabaseSync, report: SourceControlsReport): void {
  const metadata = database.prepare("SELECT value_json FROM build_metadata WHERE key = 'report'").get() as { value_json: string } | undefined;
  if (metadata === undefined) throw new Error("Source mismatch: controls database has no embedded report metadata");
  let embedded: unknown;
  try {
    embedded = JSON.parse(metadata.value_json);
  } catch {
    throw new Error("Source mismatch: controls database embedded report metadata is invalid JSON");
  }
  if (canonicalJson(embedded) !== canonicalJson(report)) {
    throw new Error("Source mismatch: controls JSON report does not match the report embedded in the controls database");
  }

  const aggregate = database.prepare(`
    SELECT
      COUNT(*) AS choice_events,
      SUM(CASE WHEN status = 'flow_confirmation' THEN 1 ELSE 0 END) AS flow_events,
      SUM(CASE WHEN sampled_control_count > 0 THEN 1 ELSE 0 END) AS events_with_controls,
      SUM(sampled_control_count) AS sampled_controls,
      MIN(trailing_window_blocks) AS minimum_window,
      MAX(trailing_window_blocks) AS maximum_window,
      MAX(sampled_control_count) AS maximum_controls
    FROM choice_events
  `).get() as {
    choice_events: number;
    flow_events: number;
    events_with_controls: number;
    sampled_controls: number;
    minimum_window: number | null;
    maximum_window: number | null;
    maximum_controls: number | null;
  };
  const actualMembers = (database.prepare("SELECT COUNT(*) AS count FROM choice_members WHERE role = 'skipped_control'").get() as { count: number }).count;
  const configurationMatches = aggregate.choice_events === report.summary.choiceEvents
    && aggregate.flow_events === report.summary.flowConfirmationEvents
    && aggregate.events_with_controls === report.summary.eventsWithControls
    && aggregate.sampled_controls === report.summary.sampledControls
    && actualMembers === report.summary.sampledControls
    && (aggregate.choice_events === 0 || (aggregate.minimum_window === report.configuration.trailingWindowBlocks
      && aggregate.maximum_window === report.configuration.trailingWindowBlocks))
    && (aggregate.maximum_controls ?? 0) <= report.configuration.maxControls;
  if (!configurationMatches) {
    throw new Error("Source mismatch: controls database counts or configuration do not match its source report");
  }

  const actualByCandidate = database.prepare(`
    SELECT candidate_address AS address,
      SUM(CASE WHEN status = 'flow_confirmation' THEN 1 ELSE 0 END) AS flow_events
    FROM choice_events GROUP BY candidate_address ORDER BY candidate_address
  `).all() as unknown as { address: string; flow_events: number }[];
  const expectedByCandidate = [...report.byCandidate]
    .sort((left, right) => left.address.localeCompare(right.address))
    .map((row) => ({ address: row.address.toLowerCase(), flow_events: row.flowConfirmationEvents }));
  if (canonicalJson(actualByCandidate.map((row) => ({ address: row.address.toLowerCase(), flow_events: Number(row.flow_events) })))
    !== canonicalJson(expectedByCandidate)) {
    throw new Error("Source mismatch: controls database per-address flow counts do not match its source report");
  }

  const badMembership = (database.prepare(`
    SELECT COUNT(*) AS count FROM (
      SELECT e.event_id,
        SUM(CASE WHEN m.role = 'selected' THEN 1 ELSE 0 END) AS selected_count,
        SUM(CASE WHEN m.role = 'skipped_control' THEN 1 ELSE 0 END) AS control_count,
        e.sampled_control_count
      FROM choice_events e LEFT JOIN choice_members m ON m.event_id = e.event_id
      GROUP BY e.event_id
      HAVING selected_count != 1 OR control_count != e.sampled_control_count
    )
  `).get() as { count: number }).count;
  if (badMembership !== 0) throw new Error("Source mismatch: controls database choice membership is inconsistent");
}

function readFlowConfirmationEvents(database: DatabaseSync): {
  readonly events: readonly SelectionChoiceEvent[];
  readonly flow: number;
  readonly withoutControls: number;
} {
  const totals = database.prepare(`
    SELECT COUNT(*) AS flow,
      SUM(CASE WHEN sampled_control_count = 0 THEN 1 ELSE 0 END) AS without_controls
    FROM choice_events WHERE status = 'flow_confirmation'
  `).get() as { flow: number; without_controls: number };
  const rows = database.prepare(`
    SELECT e.event_id, e.candidate_address, e.transaction_hash, e.entry_block,
      e.entry_transaction_index, e.token_address AS selected_token_address,
      e.trailing_window_blocks, m.role, m.ordinal, m.token_address,
      m.prior_swaps_window, m.prior_buys_window, m.prior_sells_window,
      m.prior_event_recipients_window, m.last_swap_block
    FROM choice_events e JOIN choice_members m ON m.event_id = e.event_id
    WHERE e.status = 'flow_confirmation' AND e.sampled_control_count > 0
    ORDER BY e.candidate_address, e.entry_block, e.entry_transaction_index, e.event_id,
      CASE m.role WHEN 'selected' THEN 0 ELSE 1 END, m.ordinal
  `).all() as unknown as ChoiceMemberRow[];
  const grouped = new Map<string, { base: ChoiceMemberRow; selected?: SelectionMember; controls: SelectionMember[] }>();
  for (const row of rows) {
    validateMemberRow(row);
    const state = grouped.get(row.event_id) ?? { base: row, controls: [] };
    const member = toSelectionMember(row);
    if (row.role === "selected") {
      if (state.selected !== undefined) throw new Error(`Duplicate selected member for ${row.event_id}`);
      state.selected = member;
    } else {
      state.controls.push(member);
    }
    grouped.set(row.event_id, state);
  }
  const events = [...grouped.entries()].map(([eventId, state]): SelectionChoiceEvent => {
    if (state.selected === undefined || state.controls.length === 0) {
      throw new Error(`Source mismatch: incomplete analyzable choice event ${eventId}`);
    }
    return {
      eventId,
      candidateAddress: state.base.candidate_address.toLowerCase(),
      transactionHash: state.base.transaction_hash.toLowerCase(),
      entryBlock: state.base.entry_block,
      entryTransactionIndex: state.base.entry_transaction_index,
      selectedTokenAddress: state.base.selected_token_address.toLowerCase(),
      selected: state.selected,
      controls: state.controls,
    };
  });
  return { events, flow: Number(totals.flow), withoutControls: Number(totals.without_controls ?? 0) };
}

function validateMemberRow(row: ChoiceMemberRow): void {
  const integers = [row.entry_block, row.entry_transaction_index, row.trailing_window_blocks, row.ordinal,
    row.prior_swaps_window, row.prior_buys_window, row.prior_sells_window,
    row.prior_event_recipients_window, row.last_swap_block];
  if (!integers.every((value) => Number.isSafeInteger(value)) || row.prior_swaps_window <= 0
    || row.prior_buys_window < 0 || row.prior_sells_window < 0
    || row.prior_buys_window + row.prior_sells_window > row.prior_swaps_window
    || row.prior_event_recipients_window < 0 || row.last_swap_block >= row.entry_block) {
    throw new Error(`Source mismatch: invalid strictly pre-entry activity for ${row.event_id}/${row.role}/${row.ordinal}`);
  }
}

function toSelectionMember(row: ChoiceMemberRow): SelectionMember {
  return {
    tokenAddress: row.token_address.toLowerCase(),
    priorSwapsWindow: row.prior_swaps_window,
    priorRoutingRecipientBreadth: row.prior_event_recipients_window,
    buyShareBps: Math.floor(row.prior_buys_window * 10_000 / row.prior_swaps_window),
    sellShareBps: Math.floor(row.prior_sells_window * 10_000 / row.prior_swaps_window),
    lastSwapRecencyBlocks: row.entry_block - row.last_swap_block,
  };
}

function flowCountForAddress(report: SourceControlsReport, address: string): number {
  const candidate = report.byCandidate.find((row) => row.address.toLowerCase() === address.toLowerCase());
  if (candidate === undefined) throw new Error(`Source mismatch: controls report lacks byCandidate flow count for ${address}`);
  return candidate.flowConfirmationEvents;
}

export function orderEvents(events: readonly SelectionChoiceEvent[]): readonly SelectionChoiceEvent[] {
  return [...events].sort((left, right) => left.entryBlock - right.entryBlock
    || left.entryTransactionIndex - right.entryTransactionIndex
    || left.eventId.localeCompare(right.eventId));
}

export function splitChronologicalQuartiles(events: readonly SelectionChoiceEvent[]): readonly (readonly SelectionChoiceEvent[])[] {
  const ordered = orderEvents(events);
  const base = Math.floor(ordered.length / 4);
  const remainder = ordered.length % 4;
  const result: SelectionChoiceEvent[][] = [];
  let offset = 0;
  for (let quartile = 0; quartile < 4; quartile += 1) {
    const size = base + (quartile < remainder ? 1 : 0);
    result.push(ordered.slice(offset, offset + size));
    offset += size;
  }
  return result;
}

export function selectedRank(input: { readonly selected: number; readonly controls: readonly number[] }): {
  readonly rank: number;
  readonly choiceSize: number;
  readonly percentileBps: number;
  readonly aboveAll: boolean;
} {
  if (input.controls.length === 0) throw new RangeError("At least one control is required for a selected rank");
  const greater = input.controls.filter((value) => value > input.selected).length;
  const tied = input.controls.filter((value) => value === input.selected).length;
  const below = input.controls.length - greater - tied;
  return {
    rank: 1 + greater + tied / 2,
    choiceSize: input.controls.length + 1,
    percentileBps: (below + tied / 2) * 10_000 / input.controls.length,
    aboveAll: greater === 0 && tied === 0,
  };
}

export function summarizeSelectionSlice(events: readonly SelectionChoiceEvent[], seedScope: string): SelectionSlice {
  const features = SELECTION_FEATURES.map((feature) => summarizeFeature(events, feature, seedScope));
  return {
    eventCount: events.length,
    selectedTokenClusters: new Set(events.map((event) => event.selectedTokenAddress.toLowerCase())).size,
    features,
  };
}

function summarizeFeature(events: readonly SelectionChoiceEvent[], feature: SelectionFeature, seedScope: string): FeatureFingerprint {
  const differences = events.map((event): RankedDifference => {
    const selected = rational(BigInt(event.selected[feature]));
    const controls = event.controls.map((control) => control[feature]);
    const control = rational(controls.reduce((sum, value) => sum + BigInt(value), 0n), BigInt(controls.length));
    const rank = selectedRank({ selected: event.selected[feature], controls });
    return {
      cluster: event.selectedTokenAddress.toLowerCase(),
      selected,
      control,
      difference: subtractRational(selected, control),
      ...rank,
    };
  });
  const ranks = differences.map((row) => row.rank);
  const percentiles = differences.map((row) => row.percentileBps);
  const choiceSizes = differences.map((row) => row.choiceSize);
  const aboveAll = differences.filter((row) => row.aboveAll).length;
  return {
    feature,
    selected: summarizeRationals(differences.map((row) => row.selected)),
    eventBalancedControl: summarizeRationals(differences.map((row) => row.control)),
    pairedDifference: summarizeRationals(differences.map((row) => row.difference)),
    selectedWithinChoice: {
      rankDirection: "rank_1_is_highest",
      tieMethod: "midrank",
      meanRank: mean(ranks),
      medianRank: median(ranks),
      meanChoiceSize: mean(choiceSizes),
      meanPercentileBps: mean(percentiles),
      medianPercentileBps: median(percentiles),
      aboveAllControlsEvents: aboveAll,
      aboveAllControlsFractionBps: events.length === 0 ? 0 : aboveAll * 10_000 / events.length,
    },
    selectedTokenClusterBootstrap95: clusterBootstrapMean(
      differences.map((row) => ({ cluster: row.cluster, value: rationalNumber(row.difference) })),
      `${BOOTSTRAP_SEED}:${seedScope}:${feature}`,
    ),
  };
}

export function clusterBootstrapMean(
  observations: readonly { readonly cluster: string; readonly value: number }[],
  seed: string,
): BootstrapInterval {
  const grouped = new Map<string, number[]>();
  for (const observation of observations) {
    if (!Number.isFinite(observation.value)) throw new RangeError("Bootstrap values must be finite");
    const values = grouped.get(observation.cluster) ?? [];
    values.push(observation.value);
    grouped.set(observation.cluster, values);
  }
  const clusters = [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right));
  if (clusters.length === 0) {
    return { iterations: BOOTSTRAP_ITERATIONS, clusterUnit: "selected_token_address", clusters: 0, lower95: 0, upper95: 0 };
  }
  const random = deterministicRandom(seed);
  const draws = new Array<number>(BOOTSTRAP_ITERATIONS);
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration += 1) {
    let sum = 0;
    let count = 0;
    for (let draw = 0; draw < clusters.length; draw += 1) {
      const values = clusters[Math.floor(random() * clusters.length)]![1];
      for (const value of values) sum += value;
      count += values.length;
    }
    draws[iteration] = sum / count;
  }
  draws.sort((left, right) => left - right);
  return {
    iterations: BOOTSTRAP_ITERATIONS,
    clusterUnit: "selected_token_address",
    clusters: clusters.length,
    lower95: draws[Math.floor(0.025 * (BOOTSTRAP_ITERATIONS - 1))]!,
    upper95: draws[Math.ceil(0.975 * (BOOTSTRAP_ITERATIONS - 1))]!,
  };
}

function summarizeRationals(values: readonly Rational[]): DistributionSummary {
  const sum = values.reduce(addRational, rational(0n));
  return {
    count: values.length,
    exactSum: { numerator: sum.numerator.toString(), denominator: sum.denominator.toString() },
    mean: values.length === 0 ? 0 : rationalNumber(sum) / values.length,
    median: median(values.map(rationalNumber)),
  };
}

function rational(numerator: bigint, denominator = 1n): Rational {
  if (denominator === 0n) throw new RangeError("Rational denominator cannot be zero");
  const sign = denominator < 0n ? -1n : 1n;
  const divisor = greatestCommonDivisor(numerator, denominator);
  return { numerator: numerator / divisor * sign, denominator: denominator / divisor * sign };
}

function addRational(left: Rational, right: Rational): Rational {
  return rational(left.numerator * right.denominator + right.numerator * left.denominator, left.denominator * right.denominator);
}

function subtractRational(left: Rational, right: Rational): Rational {
  return rational(left.numerator * right.denominator - right.numerator * left.denominator, left.denominator * right.denominator);
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a === 0n ? 1n : a;
}

function rationalNumber(value: Rational): number {
  return Number(value.numerator) / Number(value.denominator);
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function deterministicRandom(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4_294_967_296;
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function sha256FileSync(path: string): string {
  const descriptor = openSync(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function main(): void {
  const databasePath = process.argv[2] ?? "data/research/searcher-controls.sqlite";
  const sourceReportPath = process.argv[3] ?? "data/research/searcher-controls-report.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-selection-fingerprint.json";
  const report = analyzeSearcherSelection({ databasePath, sourceReportPath, outputPath });
  console.log(JSON.stringify({ outputPath: resolve(outputPath), summary: report.summary }, null, 2));
}

if (process.argv[1]?.endsWith("/research/analyze-searcher-selection.js")) main();
