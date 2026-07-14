import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { PublicRankerScoringModel } from "../src/research/train-searcher-public-ranker.js";
import {
  ESTABLISHED_ATTENTION_CONFIGURATION_SHA256,
  FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
  MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
  buildEstablishedAttentionExitPlan,
  collectEstablishedAttentionPriorCohortTokens,
  evaluateEstablishedAttentionGates,
  selectEstablishedAttentionPairs,
  selectSearcherEstablishedAttentionReplay,
  type EstablishedAttentionEpochInput,
  type EstablishedAttentionMemberInput,
} from "../src/research/select-searcher-established-attention-replay.js";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");

test("applies every established-attention gate at its exact inclusive boundary", () => {
  const boundary = {
    poolAgeBlocks: 102,
    recencyBlocks: 3,
    priorSwaps: 10,
    distinctPriorRecipients: 9,
    buyShareBps: 6_703,
  };
  assert.deepEqual(evaluateEstablishedAttentionGates(boundary), {
    poolAgeBlocksAtLeast102: true,
    recencyBlocksAtMost3: true,
    priorSwapsAtLeast10: true,
    distinctPriorRecipientsAtLeast9: true,
    buyShareBpsAtLeast6703: true,
    passesAll: true,
  });

  const failures = [
    { ...boundary, poolAgeBlocks: 101 },
    { ...boundary, recencyBlocks: 4 },
    { ...boundary, priorSwaps: 9 },
    { ...boundary, distinctPriorRecipients: 8 },
    { ...boundary, buyShareBps: 6_702 },
  ];
  for (const candidate of failures) {
    const predicates = evaluateEstablishedAttentionGates(candidate);
    assert.equal(predicates.passesAll, false);
    assert.equal(Object.values(predicates).filter((value) => value === false).length, 2);
  }
});

test("enforces embargo, prior-token exclusion, permanent reuse, and no rank fallthrough", () => {
  const quarantinedPass = address(1);
  const quarantinedFail = address(2);
  const selectedA = address(3);
  const controlA = address(4);
  const alternateSelected = address(5);
  const alternateControl = address(8);
  const first = FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
  const selection = selectEstablishedAttentionPairs({
    model: tiedModel(),
    quarantinedTokens: new Set([quarantinedPass, quarantinedFail]),
    epochs: [
      epoch(first - 1, [member(address(20), first - 1), member(address(21), first - 1, { poolAgeBlocks: 101 })]),
      epoch(first, [
        member(quarantinedPass, first),
        member(quarantinedFail, first, { poolAgeBlocks: 101 }),
        member(selectedA, first),
        member(controlA, first, { poolAgeBlocks: 101 }),
      ]),
      epoch(first + 1, [
        member(selectedA, first + 1),
        member(alternateSelected, first + 1),
        member(address(6), first + 1, { poolAgeBlocks: 101 }),
      ]),
      epoch(first + 2, [
        member(address(7), first + 2),
        member(controlA, first + 2, { poolAgeBlocks: 101 }),
        member(alternateControl, first + 2, { poolAgeBlocks: 101 }),
      ]),
      epoch(first + 3, [
        member(selectedA, first + 3),
        member(controlA, first + 3, { poolAgeBlocks: 101 }),
      ]),
      epoch(first + 4, [
        member(address(9), first + 4),
        member(address(10), first + 4, { poolAgeBlocks: 101 }),
      ]),
    ],
  });

  assert.deepEqual(selection.decisions.map((decision) => decision.skipReason), [
    "full_v2_embargo",
    null,
    "original_selected_previously_used",
    "original_control_previously_used",
    "both_original_tokens_previously_used",
    null,
  ]);
  assert.deepEqual(selection.cases.map((entry) => ({
    block: entry.decisionBlock,
    role: entry.role,
    token: entry.tokenAddress.toLowerCase(),
  })), [
    { block: first, role: "selected", token: selectedA },
    { block: first, role: "control", token: controlA },
    { block: first + 4, role: "selected", token: address(9) },
    { block: first + 4, role: "control", token: address(10) },
  ]);
  assert.equal(selection.priorCohortMembersExcluded, 2);
  assert.equal(selection.cases.some((entry) => entry.tokenAddress.toLowerCase() === alternateSelected), false);
  assert.equal(selection.cases.some((entry) => entry.tokenAddress.toLowerCase() === alternateControl), false);
  assert.equal(selection.decisions[1]!.originalSelected!.originalModelRank, 3);
  assert.equal(selection.decisions[1]!.originalControl!.originalModelRank, 4);
});

test("requires complete V1 and all 150 V2 pairs in the prior-cohort quarantine", () => {
  const v1 = cohortManifest(200, 1, "skipped_control", 6_270_392);
  const v2 = cohortManifest(150, 1_000, "control", 6_790_392);
  const quarantine = collectEstablishedAttentionPriorCohortTokens(v1, v2);
  assert.equal(quarantine.v1TokenCount, 400);
  assert.equal(quarantine.v2TokenCount, 300);
  assert.equal(quarantine.tokens.size, 700);
  assert.equal(quarantine.tokens.has(address(1)), true);
  assert.equal(quarantine.tokens.has(address(1_299)), true);

  const incompleteV2 = cohortManifest(149, 2_000, "control", 6_790_392);
  assert.throws(
    () => collectEstablishedAttentionPriorCohortTokens(v1, incompleteV2),
    /must contain exactly 300 cases/u,
  );

  const forbiddenV2 = cohortManifest(150, 3_000, "control", 6_790_392) as Record<string, unknown>;
  forbiddenV2.outcomeLabel = "not permitted";
  assert.throws(
    () => collectEstablishedAttentionPriorCohortTokens(v1, forbiddenV2),
    /forbidden inference field: outcomeLabel/u,
  );
});

test("orders tied epochs and addresses deterministically and stops at the first 200 pairs", () => {
  const epochs = Array.from({ length: 201 }, (_, index) => {
    const block = FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK + index;
    return epoch(block, [
      member(address(10_000 + index * 2), block),
      member(address(10_001 + index * 2), block, { poolAgeBlocks: 101 }),
    ]);
  }).reverse();
  const input = {
    epochs,
    model: tiedModel(),
    quarantinedTokens: new Set<string>(),
  };
  const first = selectEstablishedAttentionPairs(input);
  const second = selectEstablishedAttentionPairs(input);

  assert.deepEqual(second, first);
  assert.equal(first.cases.length, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS * 2);
  assert.equal(first.decisions.length, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS);
  assert.equal(first.decisions[0]!.decisionBlock, FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK);
  assert.equal(
    first.decisions.at(-1)!.decisionBlock,
    FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK + MAXIMUM_ESTABLISHED_ATTENTION_PAIRS - 1,
  );
  assert.equal(first.exactScoreTies, MAXIMUM_ESTABLISHED_ATTENTION_PAIRS);
  assert.deepEqual(first.cases.slice(0, 2).map((entry) => entry.tokenAddress.toLowerCase()), [
    address(10_000),
    address(10_001),
  ]);
});

test("builds deterministic B100 and B150 plans for every frozen case", () => {
  const block = FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK;
  const selection = selectEstablishedAttentionPairs({
    epochs: [epoch(block, [member(address(50), block), member(address(51), block, { poolAgeBlocks: 101 })])],
    model: tiedModel(),
    quarantinedTokens: new Set<string>(),
  });
  const first = buildEstablishedAttentionExitPlan(selection.cases);
  const second = buildEstablishedAttentionExitPlan(selection.cases);

  assert.deepEqual(second, first);
  assert.deepEqual(first.horizons, [
    { key: "b100", delayBlocks: 100, promotionEligible: true },
    { key: "b150", delayBlocks: 150, promotionEligible: false },
  ]);
  assert.deepEqual(first.cases.map((entry) => ({
    role: entry.role,
    horizon: entry.horizon,
    entry: entry.entryBlockNumber,
    exit: entry.exitBlockNumber,
  })), [
    { role: "selected", horizon: "b100", entry: block, exit: block + 100 },
    { role: "selected", horizon: "b150", entry: block, exit: block + 150 },
    { role: "control", horizon: "b100", entry: block, exit: block + 100 },
    { role: "control", horizon: "b150", entry: block, exit: block + 150 },
  ]);
  assertNoForbiddenKeys({ cases: selection.cases, exitPlan: first });
});

test("binds the frozen configuration and never mutates or aliases source artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "established-attention-integrity-"));
  const databasePath = join(root, "wrong-digest.sqlite");
  new DatabaseSync(databasePath).close();
  const paths = {
    configurationPath: join(REPOSITORY_ROOT, "config/searcher-established-attention-evaluation-v3.json"),
    exogenousReportPath: join(REPOSITORY_ROOT, "data/research/searcher-exogenous-epochs-v1-report.json"),
    modelPath: join(REPOSITORY_ROOT, "data/research/searcher-public-ranker-5eb1-development-v1.json"),
    v1ReplayManifestPath: join(REPOSITORY_ROOT, "data/research/searcher-public-ranker-exogenous-replay-v1.json"),
    v2ReplayManifestPath: join(REPOSITORY_ROOT, "data/research/searcher-public-gated-replay-v2.json"),
    exogenousDatabasePath: databasePath,
  };
  const before = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, sha256(path)]));
  assert.equal(sha256(paths.configurationPath), ESTABLISHED_ATTENTION_CONFIGURATION_SHA256);

  const replayOutputPath = join(root, "replay.json");
  const reportOutputPath = join(root, "report.json");
  const exitPlanOutputPath = join(root, "exit-plan.json");
  assert.throws(() => selectSearcherEstablishedAttentionReplay({
    ...paths,
    replayOutputPath,
    reportOutputPath,
    exitPlanOutputPath,
  }), /Exogenous database digest does not match/u);
  assert.deepEqual(
    Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, sha256(path)])),
    before,
  );
  assert.equal(existsSync(replayOutputPath), false);
  assert.equal(existsSync(reportOutputPath), false);
  assert.equal(existsSync(exitPlanOutputPath), false);

  assert.throws(() => selectSearcherEstablishedAttentionReplay({
    ...paths,
    replayOutputPath: paths.configurationPath,
    reportOutputPath,
    exitPlanOutputPath,
  }), /may not overwrite or alias source artifacts/u);
  assert.deepEqual(
    Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, sha256(path)])),
    before,
  );
});

function cohortManifest(
  pairCount: number,
  firstToken: number,
  controlRole: "control" | "skipped_control",
  decisionBlock: number,
): unknown {
  return {
    schemaVersion: 1,
    cases: Array.from({ length: pairCount }, (_, index) => {
      const pairId = `pair-${index}`;
      return [
        { pairId, role: "selected", tokenAddress: address(firstToken + index * 2), decisionBlock },
        { pairId, role: controlRole, tokenAddress: address(firstToken + index * 2 + 1), decisionBlock },
      ];
    }).flat(),
  };
}

function epoch(decisionBlock: number, members: readonly EstablishedAttentionMemberInput[]): EstablishedAttentionEpochInput {
  return { epochId: `exogenous-${decisionBlock}`, decisionBlock, members };
}

function member(
  tokenAddress: string,
  decisionBlock: number,
  overrides: Partial<Omit<EstablishedAttentionMemberInput, "tokenAddress">> = {},
): EstablishedAttentionMemberInput {
  const priorSwaps = overrides.priorSwaps ?? 10_000;
  const buyShareBps = overrides.buyShareBps ?? 6_703;
  const priorBuys = overrides.priorBuys ?? Math.ceil(buyShareBps * priorSwaps / 10_000);
  assert.equal(Math.floor(priorBuys * 10_000 / priorSwaps), buyShareBps);
  const poolAgeBlocks = overrides.poolAgeBlocks ?? 102;
  const recencyBlocks = overrides.recencyBlocks ?? 3;
  return {
    poolAddress: overrides.poolAddress ?? address(500_000 + Number.parseInt(tokenAddress.slice(-6), 16)),
    tokenAddress,
    ammVersion: overrides.ammVersion ?? "v3",
    createdBlock: overrides.createdBlock ?? decisionBlock - poolAgeBlocks,
    priorSwaps,
    priorBuys,
    priorSells: overrides.priorSells ?? priorSwaps - priorBuys,
    distinctPriorRecipients: overrides.distinctPriorRecipients ?? 9,
    lastSwapBlock: overrides.lastSwapBlock ?? decisionBlock - recencyBlocks,
    poolAgeBlocks,
    buyShareBps,
    recencyBlocks,
  };
}

function tiedModel(): PublicRankerScoringModel {
  return {
    features: ["logPriorSwaps"],
    means: {
      logPoolAgeBlocks: 0,
      logPriorSwaps: 0,
      buyShare: 0,
      logRecencyBlocks: 0,
      logDistinctPriorRecipients: 0,
    },
    scales: {
      logPoolAgeBlocks: 1,
      logPriorSwaps: 1,
      buyShare: 1,
      logRecencyBlocks: 1,
      logDistinctPriorRecipients: 1,
    },
    coefficients: {
      logPoolAgeBlocks: 0,
      logPriorSwaps: 0,
      buyShare: 0,
      logRecencyBlocks: 0,
      logDistinctPriorRecipients: 0,
    },
    intercept: 0,
  };
}

function assertNoForbiddenKeys(value: unknown): void {
  const forbidden = /actor|outcome|transaction|return/iu;
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      current.forEach(visit);
      return;
    }
    if (typeof current !== "object" || current === null) return;
    for (const [key, entry] of Object.entries(current)) {
      assert.equal(forbidden.test(key), false, `forbidden inference key: ${key}`);
      visit(entry);
    }
  };
  visit(value);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function address(value: number): string {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
