import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  selectSearcherMatchedReplay,
  type SearcherMatchedReplayConfiguration,
} from "../src/research/select-searcher-matched-replay.js";

const ACTOR = address(1);
const OTHER_ACTOR = address(999);
const ACTIVITY_SOURCE = "/frozen/source/searcher-activity.sqlite";

test("selects deterministic causal matches and freezes equal-notional entry and exit plans", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "event-100", block: 100, selectedToken: address(2), selectedPool: address(102),
    ammVersion: "v3",
    selected: activity(10, 8, 5, 98, 80),
    controls: [
      { token: address(3), pool: address(103), state: activity(50, 45, 20, 97, 78) },
      { token: address(4), pool: address(104), state: activity(50, 45, 20, 99, 10) },
    ],
  });
  finishFixture(fixture);

  const first = await selectSearcherMatchedReplay(paths(fixture, configuration()));
  const second = await selectSearcherMatchedReplay(paths(fixture, configuration()));
  assert.deepEqual(first.entryManifest.cases, second.entryManifest.cases);
  assert.equal(first.report.summary.emittedPairs, 1);
  assert.equal(first.report.summary.excludedControlsOutsideCalipers, 1);
  assert.deepEqual(first.entryManifest.cases.map((row) => row.role), ["selected", "skipped_control"]);
  assert.ok(first.entryManifest.cases.every((row) => row.amountInRaw === "25000000000000000"));
  assert.ok(first.entryManifest.cases.every((row) => row.causalFeatures.cutoffBlock === 99));
  assert.equal(first.entryManifest.cases[1]!.causalFeatures.priorSwapsWindow, 50);
  assert.ok(first.entryManifest.cases.every((row) => row.causalFeatures.lastSwapBlock < row.blockNumber));
  assert.ok(first.entryManifest.cases.every((row) => row.liquidityStatus.startsWith("unresolved")));
  assert.ok(first.entryManifest.cases.every((row) => row.executabilityStatus.startsWith("unresolved")));
  assert.ok(first.entryManifest.cases.every((row) => row.feeTierStatus === "unresolved_activity_source_has_no_v3_fee_tier"));
  assert.ok(first.entryManifest.cases.every((row) => row.oracleInputStatus === "blocked_pending_v3_fee_tier_enrichment"));
  assert.deepEqual(first.exitPlanManifest.cases.map((row) => row.exitBlockNumber), [150, 600, 150, 600]);
  assert.ok(first.exitPlanManifest.cases.every((row) => row.tokenAmountRawSource === "entry_replay_result.tokenReceivedRaw"));
  assert.match(first.report.methodology.edgeReportUse, /do not affect eligibility/u);
  assert.match(first.report.source.controlsDatabaseSha256, /^[0-9a-f]{64}$/u);
});

test("deduplicates tokens chronologically and enforces development, embargo, and unseen evaluation boundaries", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "development", block: 100, selectedToken: address(10), selectedPool: address(110),
    selected: activity(10, 8, 5, 98, 80),
    controls: [{ token: address(11), pool: address(111), state: activity(11, 8, 5, 97, 79) }],
  });
  addEvent(fixture, {
    id: "duplicate-selected", block: 120, selectedToken: address(10), selectedPool: address(112),
    selected: activity(10, 8, 5, 118, 90),
    controls: [{ token: address(12), pool: address(113), state: activity(11, 8, 5, 117, 89) }],
  });
  addEvent(fixture, {
    id: "embargo", block: 160, selectedToken: address(13), selectedPool: address(114),
    selected: activity(10, 8, 5, 158, 130),
    controls: [{ token: address(14), pool: address(115), state: activity(11, 8, 5, 157, 129) }],
  });
  addEvent(fixture, {
    id: "evaluation", block: 170, selectedToken: address(15), selectedPool: address(116),
    selected: activity(10, 8, 5, 168, 140),
    controls: [
      { token: address(11), pool: address(117), state: activity(10, 8, 5, 168, 140) },
      { token: address(16), pool: address(118), state: activity(11, 8, 5, 167, 139) },
    ],
  });
  finishFixture(fixture);

  const selected = await selectSearcherMatchedReplay(paths(fixture, configuration()));
  assert.deepEqual(selected.report.pairs.map((row) => [row.choiceEventId, row.chronologySplit]), [
    ["development", "development"],
    ["evaluation", "evaluation"],
  ]);
  assert.equal(selected.report.summary.excludedDuplicateSelectedTokens, 1);
  assert.equal(selected.report.summary.excludedEmbargoEvents, 1);
  assert.equal(selected.report.summary.excludedPreviouslyUsedControlTokens, 1);
  const tokens = selected.entryManifest.cases.map((row) => row.tokenAddress.toLowerCase());
  assert.equal(new Set(tokens).size, tokens.length);
  assert.equal(selected.report.summary.developmentPairs, 1);
  assert.equal(selected.report.summary.evaluationPairs, 1);
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, {
    ...configuration(),
    calipersTunedThroughBlock: 151,
  })), /development-only tuning boundary/u);
});

test("supports a composite-policy design without matching away pool age", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "composite", block: 100, selectedToken: address(17), selectedPool: address(117),
    selected: activity(1, 1, 1, 99, 99),
    controls: [{ token: address(18), pool: address(118), state: activity(40, 30, 15, 95, 10) }],
  });
  finishFixture(fixture);
  const selected = await selectSearcherMatchedReplay(paths(fixture, {
    ...configuration(),
    mechanismRule: { ...configuration().mechanismRule, threshold: 1 },
    calipers: { requireSameAmmVersion: true, maxPoolAgeBlocksDifference: null },
  }));
  assert.equal(selected.report.summary.emittedPairs, 1);
  assert.equal(selected.report.summary.excludedControlsOutsideCalipers, 0);
  assert.match(selected.report.methodology.matching, /nuisance matching/u);
});

test("freezes one actor-specific b-1 rule while controls may differ on the mechanism feature", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "other-actor", actor: OTHER_ACTOR, block: 90, selectedToken: address(40), selectedPool: address(140),
    selected: activity(20, 18, 6, 88, 70),
    controls: [{ token: address(41), pool: address(141), state: activity(2, 2, 1, 87, 70) }],
  });
  addEvent(fixture, {
    id: "rule-miss", block: 95, selectedToken: address(42), selectedPool: address(142),
    selected: activity(9, 8, 5, 93, 75),
    controls: [{ token: address(43), pool: address(143), state: activity(20, 18, 6, 92, 75) }],
  });
  addEvent(fixture, {
    id: "rule-pass", block: 100, selectedToken: address(44), selectedPool: address(144),
    selected: activity(10, 8, 5, 98, 80),
    controls: [{ token: address(45), pool: address(145), state: activity(2, 2, 1, 97, 80) }],
  });
  finishFixture(fixture);

  const result = await selectSearcherMatchedReplay(paths(fixture, configuration()));
  assert.deepEqual(result.report.pairs.map((pair) => pair.choiceEventId), ["rule-pass"]);
  assert.equal(result.report.summary.excludedOtherActor, 1);
  assert.equal(result.report.summary.excludedRuleMiss, 1);
  assert.equal(result.entryManifest.cases[0]!.causalFeatures.priorSwapsWindow, 10);
  assert.equal(result.entryManifest.cases[1]!.causalFeatures.priorSwapsWindow, 2);
  assert.match(result.report.methodology.mechanismEligibility, /Skipped controls are not required/u);
  assert.match(result.report.methodology.matching, /nuisance matching/u);
});

test("corrected-edge outcomes cannot affect actor-rule eligibility or matching", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "outcome-independent", block: 100, selectedToken: address(50), selectedPool: address(150),
    selected: activity(10, 8, 5, 98, 80),
    controls: [{ token: address(51), pool: address(151), state: activity(2, 2, 1, 97, 80) }],
  });
  finishFixture(fixture);
  const withoutOutcomes = await selectSearcherMatchedReplay(paths(fixture, configuration()));

  writeFileSync(fixture.edgePath, JSON.stringify({
    schemaVersion: 2,
    generatedAt: 789,
    sourceDatabasePath: ACTIVITY_SOURCE,
    candidateAddresses: [ACTOR],
    episodes: [{
      transactionHash: hash(777), openedBlock: 90, transactionIndex: 1,
      netReturnPct: 1_000_000, winner: true, rugOrDead: false,
    }],
  }));
  const withOutcomes = await selectSearcherMatchedReplay(paths(fixture, configuration()));
  assert.deepEqual(withOutcomes.entryManifest.cases, withoutOutcomes.entryManifest.cases);
  assert.deepEqual(withOutcomes.exitPlanManifest.cases, withoutOutcomes.exitPlanManifest.cases);
  assert.deepEqual(withOutcomes.report.pairs, withoutOutcomes.report.pairs);
});

test("rejects unsupported same-block rules, actor mismatches, and rules frozen after tuning", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "event", block: 100, selectedToken: address(60), selectedPool: address(160),
    selected: activity(10, 8, 5, 98, 80),
    controls: [{ token: address(61), pool: address(161), state: activity(2, 2, 1, 97, 80) }],
  });
  finishFixture(fixture);

  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, {
    ...configuration(),
    mechanismRule: { ...configuration().mechanismRule, feature: "sameBlockPriorSwaps" as never },
  })), /Unsupported or non-causal mechanism feature: sameBlockPriorSwaps/u);
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, {
    ...configuration(),
    mechanismRule: { ...configuration().mechanismRule, candidateAddress: OTHER_ACTOR },
  })), /candidate address mismatch/u);
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, {
    ...configuration(),
    mechanismRule: { ...configuration().mechanismRule, tunedThroughBlock: 141 },
  })), /not frozen by the calipersTunedThroughBlock\/development boundary/u);
});

test("fails closed on non-causal member state", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "leaky", block: 100, selectedToken: address(20), selectedPool: address(120),
    selected: activity(10, 8, 5, 100, 80),
    controls: [{ token: address(21), pool: address(121), state: activity(10, 8, 5, 98, 80) }],
  });
  finishFixture(fixture);
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, configuration())), /strictly pre-entry activity/u);
});

test("fails closed on source-report and corrected-edge schema/provenance mismatches", async () => {
  const fixture = createFixture();
  addEvent(fixture, {
    id: "event", block: 100, selectedToken: address(30), selectedPool: address(130),
    selected: activity(10, 8, 5, 98, 80),
    controls: [{ token: address(31), pool: address(131), state: activity(10, 8, 5, 98, 80) }],
  });
  const report = finishFixture(fixture);
  writeFileSync(fixture.reportPath, JSON.stringify({ ...report, generatedAt: report.generatedAt + 1 }));
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, configuration())), /does not match embedded/u);

  writeFileSync(fixture.reportPath, JSON.stringify(report));
  writeFileSync(fixture.edgePath, JSON.stringify({
    schemaVersion: 1,
    generatedAt: 456,
    sourceDatabasePath: ACTIVITY_SOURCE,
    candidateAddresses: [ACTOR],
    episodes: [],
  }));
  await assert.rejects(selectSearcherMatchedReplay(paths(fixture, configuration())), /schema-version-2/u);
});

interface ActivityState {
  readonly swaps: number;
  readonly buys: number;
  readonly recipients: number;
  readonly lastSwap: number;
  readonly created: number;
}

interface Fixture {
  readonly root: string;
  readonly databasePath: string;
  readonly reportPath: string;
  readonly edgePath: string;
  readonly database: DatabaseSync;
  events: number;
  controls: number;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-matched-replay-"));
  const databasePath = join(root, "controls.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE build_metadata (key TEXT PRIMARY KEY, value_json TEXT NOT NULL) STRICT;
    CREATE TABLE choice_events (
      event_id TEXT PRIMARY KEY, candidate_address TEXT NOT NULL, transaction_hash TEXT NOT NULL,
      entry_block INTEGER NOT NULL, entry_transaction_index INTEGER NOT NULL, token_address TEXT NOT NULL,
      selected_pool_address TEXT NOT NULL, selected_amm_version TEXT NOT NULL,
      selected_route_resolution TEXT NOT NULL, selected_pool_count INTEGER NOT NULL, status TEXT NOT NULL,
      trailing_window_blocks INTEGER NOT NULL, sampled_control_count INTEGER NOT NULL,
      liquidity_status TEXT NOT NULL, executability_status TEXT NOT NULL, fee_tier_status TEXT NOT NULL,
      creation_transaction_ordering_status TEXT NOT NULL
    ) STRICT;
    CREATE TABLE choice_members (
      event_id TEXT NOT NULL, role TEXT NOT NULL, ordinal INTEGER NOT NULL, token_address TEXT NOT NULL,
      pool_address TEXT NOT NULL, amm_version TEXT NOT NULL, created_block INTEGER NOT NULL,
      prior_swaps_window INTEGER NOT NULL, prior_buys_window INTEGER NOT NULL, prior_sells_window INTEGER NOT NULL,
      prior_event_recipients_window INTEGER NOT NULL, last_swap_block INTEGER, inclusion_status TEXT NOT NULL,
      sample_score TEXT, liquidity_status TEXT NOT NULL, executability_status TEXT NOT NULL,
      fee_tier_status TEXT NOT NULL, creation_transaction_ordering_status TEXT NOT NULL,
      PRIMARY KEY(event_id, role, ordinal)
    ) STRICT;
  `);
  return {
    root,
    databasePath,
    reportPath: join(root, "controls.json"),
    edgePath: join(root, "edge.json"),
    database,
    events: 0,
    controls: 0,
  };
}

function addEvent(fixture: Fixture, input: {
  readonly id: string;
  readonly actor?: string;
  readonly block: number;
  readonly selectedToken: string;
  readonly selectedPool: string;
  readonly ammVersion?: "v2" | "v3";
  readonly selected: ActivityState;
  readonly controls: readonly { readonly token: string; readonly pool: string; readonly state: ActivityState }[];
  readonly routeResolution?: "single_pool" | "ambiguous_first_log_pool";
}): void {
  const unavailable = "unavailable_in_searcher_activity_index";
  const ammVersion = input.ammVersion ?? "v2";
  fixture.database.prepare("INSERT INTO choice_events VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'flow_confirmation', 600, ?, ?, ?, ?, ?)").run(
    input.id,
    input.actor ?? ACTOR,
    hash(fixture.events + 1),
    input.block,
    input.selectedToken,
    input.selectedPool,
    ammVersion,
    input.routeResolution ?? "single_pool",
    input.routeResolution === "ambiguous_first_log_pool" ? 2 : 1,
    input.controls.length,
    unavailable, unavailable, unavailable, unavailable,
  );
  insertMember(fixture.database, input.id, "selected", 0, input.selectedToken, input.selectedPool, ammVersion, input.selected, null, "flow_confirmation");
  input.controls.forEach((control, index) => insertMember(
    fixture.database, input.id, "skipped_control", index + 1, control.token, control.pool, ammVersion, control.state,
    sampleScore(input.id, index), "sampled_activity_control",
  ));
  fixture.events += 1;
  fixture.controls += input.controls.length;
}

function insertMember(
  database: DatabaseSync,
  eventId: string,
  role: "selected" | "skipped_control",
  ordinal: number,
  token: string,
  pool: string,
  ammVersion: "v2" | "v3",
  state: ActivityState,
  score: string | null,
  inclusion: string,
): void {
  const unavailable = "unavailable_in_searcher_activity_index";
  database.prepare("INSERT INTO choice_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    eventId, role, ordinal, token, pool, ammVersion, state.created, state.swaps, state.buys, state.swaps - state.buys,
    state.recipients, state.lastSwap, inclusion, score, unavailable, unavailable, unavailable, unavailable,
  );
}

function finishFixture(fixture: Fixture): Record<string, unknown> & { readonly generatedAt: number } {
  const candidateRows = fixture.database.prepare("SELECT DISTINCT candidate_address FROM choice_events ORDER BY candidate_address").all() as unknown as Array<{ candidate_address: string }>;
  const candidates = candidateRows.map((row) => row.candidate_address);
  const report = {
    schemaVersion: 1,
    generatedAt: 123,
    configuration: { trailingWindowBlocks: 600, maxControls: 10, deterministicSeed: "source-seed" },
    methodology: {},
    limitations: ["activity only"],
    source: { databasePath: ACTIVITY_SOURCE, candidateAddresses: candidates },
    outputDatabasePath: fixture.databasePath,
    summary: {
      choiceEvents: fixture.events,
      flowConfirmationEvents: fixture.events,
      unsupportedLaunchEvents: 0,
      unsupportedInactiveEvents: 0,
      ambiguousSelectedRouteEvents: 0,
      eventsWithControls: fixture.events,
      sampledControls: fixture.controls,
      eligiblePoolsAcrossEvents: fixture.events + fixture.controls,
      eligibleTokensAcrossEvents: fixture.controls,
      excludedDuplicateRoutes: 0,
      excludedSelectedTokenRoutes: fixture.events,
      excludedBySampleCap: 0,
    },
    byCandidate: candidates.map((candidate) => ({
      address: candidate,
      choiceEvents: 0,
      flowConfirmationEvents: 0,
      unsupportedEvents: 0,
      sampledControls: 0,
    })),
  };
  fixture.database.prepare("INSERT INTO build_metadata VALUES ('report', ?)").run(JSON.stringify(report));
  fixture.database.close();
  writeFileSync(fixture.reportPath, JSON.stringify(report));
  writeFileSync(fixture.edgePath, JSON.stringify({
    schemaVersion: 2,
    generatedAt: 456,
    sourceDatabasePath: ACTIVITY_SOURCE,
    candidateAddresses: candidates,
    episodes: [],
  }));
  return report;
}

function paths(fixture: Fixture, config: SearcherMatchedReplayConfiguration) {
  return {
    controlsDatabasePath: fixture.databasePath,
    controlsReportPath: fixture.reportPath,
    correctedEdgeReportPath: fixture.edgePath,
    configuration: config,
  };
}

function configuration(): SearcherMatchedReplayConfiguration {
  return {
    generatedAt: 1_000,
    fixedQuoteAmountRaw: "25000000000000000",
    maxControlsPerEvent: 1,
    deterministicSeed: "matched-test-v1",
    developmentEndBlock: 150,
    embargoBlocks: 10,
    calipersTunedThroughBlock: 140,
    mechanismRule: {
      candidateAddress: ACTOR,
      feature: "priorSwapsWindow",
      direction: "gte",
      threshold: 10,
      hypothesisProvenance: "development-only actor fingerprint fixture",
      tunedThroughBlock: 140,
    },
    calipers: {
      requireSameAmmVersion: true,
      maxPoolAgeBlocksDifference: 5,
    },
    horizons: [{ key: "b50", delayBlocks: 50 }, { key: "b500", delayBlocks: 500 }],
  };
}

function activity(swaps: number, buys: number, recipients: number, lastSwap: number, created: number): ActivityState {
  return { swaps, buys, recipients, lastSwap, created };
}

function sampleScore(eventId: string, index: number): string {
  return Buffer.from(`${eventId}-${index}`).toString("hex").padEnd(64, "0").slice(0, 64);
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
