import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  analyzeSearcherSelection,
  clusterBootstrapMean,
  selectedRank,
  splitChronologicalQuartiles,
  summarizeSelectionSlice,
  type SelectionChoiceEvent,
  type SelectionMember,
} from "../src/research/analyze-searcher-selection.js";

test("pair summaries use event-balanced controls and retain exact rational sums", () => {
  const events = [
    event("a", 10, "token-a", member(10), [member(4), member(6)]),
    event("b", 20, "token-b", member(20), [member(10)]),
  ];
  const feature = summarizeSelectionSlice(events, "math").features.find((row) => row.feature === "priorSwapsWindow")!;
  assert.deepEqual(feature.selected.exactSum, { numerator: "30", denominator: "1" });
  assert.equal(feature.selected.mean, 15);
  assert.equal(feature.eventBalancedControl.mean, 7.5);
  assert.deepEqual(feature.pairedDifference.exactSum, { numerator: "15", denominator: "1" });
  assert.equal(feature.pairedDifference.mean, 7.5);
  assert.equal(feature.pairedDifference.median, 7.5);
});

test("selected ranks use descending midranks and half-credit tie percentiles", () => {
  assert.deepEqual(selectedRank({ selected: 5, controls: [7, 5, 3] }), {
    rank: 2.5,
    choiceSize: 4,
    percentileBps: 5_000,
    aboveAll: false,
  });
  assert.deepEqual(selectedRank({ selected: 8, controls: [7, 5, 3] }), {
    rank: 1,
    choiceSize: 4,
    percentileBps: 10_000,
    aboveAll: true,
  });
});

test("chronological quartiles are contiguous, balanced, and deterministic on ties", () => {
  const events = [
    event("e5", 50, "t5", member(1), [member(1)]),
    event("e2", 20, "t2", member(1), [member(1)], 2),
    event("e1", 20, "t1", member(1), [member(1)], 1),
    event("e4", 40, "t4", member(1), [member(1)]),
    event("e3", 30, "t3", member(1), [member(1)]),
  ];
  const quartiles = splitChronologicalQuartiles(events);
  assert.deepEqual(quartiles.map((rows) => rows.map((row) => row.eventId)), [["e1", "e2"], ["e3"], ["e4"], ["e5"]]);
});

test("selected-token clustered bootstrap is deterministic and moves repeated tokens together", () => {
  const observations = [
    { cluster: "a", value: 1 },
    { cluster: "a", value: 3 },
    { cluster: "b", value: 10 },
  ];
  const first = clusterBootstrapMean(observations, "fixed");
  const second = clusterBootstrapMean([...observations].reverse(), "fixed");
  assert.deepEqual(first, second);
  assert.equal(first.clusters, 2);
  assert.equal(first.iterations, 10_000);
  assert.equal(first.lower95, 2);
  assert.equal(first.upper95, 10);
});

test("analyzer validates provenance and fails closed on a mismatched source report", () => {
  const fixture = sourceFixture();
  const report = analyzeSearcherSelection({
    databasePath: fixture.databasePath,
    sourceReportPath: fixture.reportPath,
    outputPath: fixture.outputPath,
  });
  assert.equal(report.summary.analyzedEvents, 1);
  assert.equal(report.byAddress[0]!.overall.eventCount, 1);
  assert.match(report.source.controlsDatabaseSha256, /^[0-9a-f]{64}$/u);
  assert.match(report.source.controlsReportSha256, /^[0-9a-f]{64}$/u);
  assert.match(report.caveats.join(" "), /without liquidity/i);
  assert.equal(JSON.parse(readFileSync(fixture.outputPath, "utf8")).schemaVersion, 1);

  const mismatched = { ...fixture.report, generatedAt: fixture.report.generatedAt + 1 };
  writeFileSync(fixture.reportPath, JSON.stringify(mismatched));
  assert.throws(() => analyzeSearcherSelection({
    databasePath: fixture.databasePath,
    sourceReportPath: fixture.reportPath,
  }), /Source mismatch/);
});

function member(swaps: number): SelectionMember {
  return {
    tokenAddress: `token-${swaps}`,
    priorSwapsWindow: swaps,
    priorRoutingRecipientBreadth: swaps,
    buyShareBps: 6_000,
    sellShareBps: 4_000,
    lastSwapRecencyBlocks: 2,
  };
}

function event(
  eventId: string,
  entryBlock: number,
  selectedTokenAddress: string,
  selected: SelectionMember,
  controls: readonly SelectionMember[],
  entryTransactionIndex = 0,
): SelectionChoiceEvent {
  return {
    eventId,
    candidateAddress: address(1),
    transactionHash: `hash-${eventId}`,
    entryBlock,
    entryTransactionIndex,
    selectedTokenAddress,
    selected,
    controls,
  };
}

function sourceFixture(): {
  readonly databasePath: string;
  readonly reportPath: string;
  readonly outputPath: string;
  readonly report: Record<string, unknown> & { readonly generatedAt: number };
} {
  const root = mkdtempSync(join(tmpdir(), "searcher-selection-"));
  const databasePath = join(root, "controls.sqlite");
  const reportPath = join(root, "controls.json");
  const outputPath = join(root, "selection.json");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE build_metadata (key TEXT PRIMARY KEY, value_json TEXT NOT NULL) STRICT;
    CREATE TABLE choice_events (
      event_id TEXT PRIMARY KEY, candidate_address TEXT NOT NULL, transaction_hash TEXT NOT NULL,
      entry_block INTEGER NOT NULL, entry_transaction_index INTEGER NOT NULL, token_address TEXT NOT NULL,
      status TEXT NOT NULL, trailing_window_blocks INTEGER NOT NULL, sampled_control_count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE choice_members (
      event_id TEXT NOT NULL, role TEXT NOT NULL, ordinal INTEGER NOT NULL, token_address TEXT NOT NULL,
      prior_swaps_window INTEGER NOT NULL, prior_buys_window INTEGER NOT NULL, prior_sells_window INTEGER NOT NULL,
      prior_event_recipients_window INTEGER NOT NULL, last_swap_block INTEGER,
      PRIMARY KEY(event_id, role, ordinal)
    ) STRICT;
  `);
  const actor = address(1);
  database.prepare("INSERT INTO choice_events VALUES ('event-1', ?, 'hash-1', 100, 3, ?, 'flow_confirmation', 20, 2)")
    .run(actor, address(2));
  database.prepare("INSERT INTO choice_members VALUES ('event-1', 'selected', 0, ?, 10, 7, 3, 8, 98)").run(address(2));
  database.prepare("INSERT INTO choice_members VALUES ('event-1', 'skipped_control', 1, ?, 4, 2, 2, 3, 95)").run(address(3));
  database.prepare("INSERT INTO choice_members VALUES ('event-1', 'skipped_control', 2, ?, 6, 2, 4, 4, 99)").run(address(4));
  const report = {
    schemaVersion: 1,
    generatedAt: 123,
    configuration: { trailingWindowBlocks: 20, maxControls: 2, deterministicSeed: "test" },
    methodology: {},
    limitations: ["activity only"],
    source: { candidateAddresses: [actor] },
    outputDatabasePath: databasePath,
    summary: {
      choiceEvents: 1,
      flowConfirmationEvents: 1,
      unsupportedLaunchEvents: 0,
      unsupportedInactiveEvents: 0,
      ambiguousSelectedRouteEvents: 0,
      eventsWithControls: 1,
      sampledControls: 2,
      eligiblePoolsAcrossEvents: 3,
      eligibleTokensAcrossEvents: 2,
      excludedDuplicateRoutes: 0,
      excludedSelectedTokenRoutes: 1,
      excludedBySampleCap: 0,
    },
    byCandidate: [{ address: actor, choiceEvents: 1, flowConfirmationEvents: 1, unsupportedEvents: 0, sampledControls: 2 }],
  } as const;
  database.prepare("INSERT INTO build_metadata VALUES ('report', ?)").run(JSON.stringify(report));
  database.close();
  writeFileSync(reportPath, JSON.stringify(report));
  return { databasePath, reportPath, outputPath, report };
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
