import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDirectionalRegimeEpoch } from "../src/research/build-directional-market-regimes.js";
import { chooseEvaluationSource, DirectionalSoakTelemetryStore, directionalSoakCheckpointProjection, findFirstEventTapeDisagreement, findFirstLogDigestDisagreement, loadDirectionalSoakState, pendingDecisionBlocks, retainProcessedEventWindow } from "../src/research/directional-soak.js";
import { RpcClient } from "../src/sources/rpc.js";

test("RPC block reference parses the canonical hash and timestamp", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0x10", hash: `0x${"ab".repeat(32)}`, timestamp: "0x20" } }), { status: 200 });
  try {
    const reference = await new RpcClient("http://example.invalid").getBlockReference(16);
    assert.deepEqual(reference, { number: 16, hash: `0x${"ab".repeat(32)}`, timestamp: 32_000 });
  } finally { globalThis.fetch = original; }
});

test("soak pruning follows the processed cursor rather than a distant live head", () => {
  const events = [
    { id: "expired", row: { block_number: 899 } },
    { id: "boundary", row: { block_number: 900 } },
    { id: "latest", row: { block_number: 4_000 } },
  ];
  assert.deepEqual(
    retainProcessedEventWindow(events, 4_000).map((event) => event.id),
    ["boundary", "latest"],
  );
});

test("continuous witnesses compare already-collected block digests without a fresh range scan", () => {
  const primary = { "100": "same-a", "101": "same-b", "102": "primary-c" };
  const secondaryCaughtUp = { "100": "same-a", "101": "same-b", "102": "secondary-c" };
  const secondaryStillTailing = { "100": "same-a", "101": "same-b" };

  assert.equal(findFirstLogDigestDisagreement(primary, secondaryCaughtUp, 100, 102), 102);
  assert.equal(findFirstLogDigestDisagreement(primary, secondaryStillTailing, 100, 102), 102);
  assert.equal(findFirstLogDigestDisagreement(primary, secondaryCaughtUp, 100, 101), null);
});

test("recovery drains every fixed epoch instead of jumping to the latest", () => {
  assert.deepEqual(pendingDecisionBlocks(10_092, 10_495), [10_192, 10_292, 10_392, 10_492]);
  assert.deepEqual(pendingDecisionBlocks(10_492, 10_495), []);
  assert.deepEqual(pendingDecisionBlocks(null, 10_495), [10_492]);
});

test("a caught-up hot standby takes over when the primary fails or becomes stale", () => {
  const healthy = { safeHead: 10_200, processedThrough: 10_200, updatedAt: 1_000, lastError: null };
  assert.equal(chooseEvaluationSource({
    lastDecisionBlock: 10_092,
    now: 1_100,
    primary: { ...healthy, lastError: "rpc failed" },
    secondary: healthy,
  }), "secondary");
  assert.equal(chooseEvaluationSource({
    lastDecisionBlock: 10_092,
    now: 32_000,
    primary: healthy,
    secondary: { ...healthy, updatedAt: 11_900 },
  }), "secondary");
  assert.equal(chooseEvaluationSource({
    lastDecisionBlock: 10_092,
    now: 1_100,
    primary: healthy,
    secondary: healthy,
  }), "primary");
  assert.equal(chooseEvaluationSource({
    lastDecisionBlock: 10_092,
    now: 1_100,
    primary: { ...healthy, safeHead: 10_190, processedThrough: 10_190 },
    secondary: healthy,
  }), null);
  assert.equal(chooseEvaluationSource({
    lastDecisionBlock: 10_092,
    now: 1_100,
    primary: { ...healthy, safeHead: 10_099, processedThrough: 10_099 },
    secondary: healthy,
  }), "secondary");
});

test("decoded hot tapes detect a provider that transiently omitted one event", () => {
  const common = { id: "common", row: { block_number: 100 } };
  const omitted = { id: "omitted", row: { block_number: 101 } };
  assert.equal(findFirstEventTapeDisagreement([common, omitted], [common], 100, 102), 101);
  assert.equal(findFirstEventTapeDisagreement([common], [common], 100, 102), null);
});

test("SQLite telemetry preserves full history while the hot checkpoint stays bounded", () => {
  const directory = mkdtempSync(join(tmpdir(), "directional-soak-telemetry-"));
  const databasePath = join(directory, "telemetry.sqlite");
  try {
    const state = loadDirectionalSoakState(join(directory, "missing-state.json"));
    for (let index = 0; index < 150; index += 1) {
      const decisionBlock = 10_092 + index * 100;
      state.epochs.push(buildDirectionalRegimeEpoch([], {
        decisionBlock,
        shortBlocks: 600,
        baselineBlocks: 2_400,
        maximumLaunchAgeBlocks: 9_000,
        topMembersPerEpoch: 10,
        previousLeader: null,
        previousDecisionBlock: index === 0 ? null : decisionBlock - 100,
        previousPersistence: 0,
        cadenceBlocks: 100,
      }));
      state.epochObservations.push({
        decisionBlock,
        primaryDetectedAt: 1_000 + index,
        primarySafeHead: decisionBlock + 3,
        source: "primary",
        witnessedAt: 2_000 + index,
      });
      state.lastDecisionBlock = decisionBlock;
    }
    state.candidates.push({
      decisionBlock: 20_092,
      detectedAt: 2_000,
      safeHead: 20_095,
      tokenAddress: "0x0000000000000000000000000000000000000001",
      poolAddress: "0x0000000000000000000000000000000000000002",
      detectionLagBlocks: 3,
      source: "primary",
      status: "reconciled_not_executed",
      witnessedAt: 2_500,
      witnessLatencyMs: 500,
    });
    state.usedCandidateTokens.push("0x0000000000000000000000000000000000000001");
    state.suppressions.push({ observedAt: 3_000, fromBlock: 20_092, toBlock: 20_092, reason: "test" });
    state.sourceTransitions.push({ observedAt: 4_000, from: "primary", to: "secondary", reason: "test", lastLogAgreedBlock: 20_091 });

    const store = new DirectionalSoakTelemetryStore(databasePath);
    store.initialize(state);
    assert.deepEqual(store.counts(), { epochs: 150, candidates: 1, suppressions: 1, sourceTransitions: 1 });
    assert.equal(state.epochs.length, 100);
    assert.equal(state.epochs[0]?.decisionBlock, 15_092);
    const projected = directionalSoakCheckpointProjection(state);
    assert.equal(projected.epochs.length, 10);
    assert.deepEqual(projected.events, []);
    assert.deepEqual(projected.firstSwapBlocks, {});
    store.close();

    const recovered = loadDirectionalSoakState(join(directory, "another-missing-state.json"));
    const reopened = new DirectionalSoakTelemetryStore(databasePath);
    reopened.initialize(recovered);
    assert.equal(recovered.lastDecisionBlock, 24_992);
    assert.equal(recovered.epochs.length, 100);
    assert.equal(recovered.candidates[0]?.tokenAddress, "0x0000000000000000000000000000000000000001");
    assert.deepEqual(recovered.telemetryCounts, { epochs: 150, candidates: 1, suppressions: 1, sourceTransitions: 1 });
    reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
