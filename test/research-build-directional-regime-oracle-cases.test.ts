import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import {
  buildDirectionalRegimeOracleCases,
  type BuildDirectionalRegimeOracleCasesInput,
} from "../src/research/build-directional-regime-oracle-cases.js";

const GENERATED_AT = 1_784_042_750_000;
const PAIRS = 96;

test("builds the frozen 96-pair actor-independent $25 replay and b150 plan", () => {
  const fixture = createFixture();
  try {
    const first = buildDirectionalRegimeOracleCases(fixture.input);
    assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);
    assert.equal(first.oracleManifest.cases.length, 192);
    assert.equal(first.attribution.pairCount, 96);
    assert.equal(first.attribution.caseCount, 192);
    assert.equal(first.attribution.executionPolicy.resultArtifactsRead, false);
    assert.equal(first.attribution.executionPolicy.maximumImmediateRoundTripLossBps, 300);
    const [signal, control] = first.oracleManifest.cases;
    assert.equal(signal!.blockNumber, 10_000);
    assert.equal(signal!.amountInRaw, "10000000000000000");
    assert.equal(signal!.feeTier, undefined);
    assert.equal(control!.feeTier, 3_000);
    assert.equal(signal!.selection!.chainlinkAgeSeconds, 30);
    assert.equal(first.exitPlan.cases[0]!.entryBlockNumber, 10_000);
    assert.equal(first.exitPlan.cases[0]!.exitBlockNumber, 10_150);
    assert.equal(first.exitPlan.cases[0]!.eligibilitySource, "complete_roundtrip_loss_lte_300_bps");
    assert.equal(first.attribution.cases[signal!.caseId]!.featureCutoffBlock, 9_999);
    assert.equal(first.attribution.cases[signal!.caseId]!.role, "signal");
    assert.equal(JSON.stringify(first).includes("actorAddress"), false);
    const outputBytes = fixture.outputs.map((path) => readFileSync(path, "utf8"));
    assert.deepEqual(buildDirectionalRegimeOracleCases(fixture.input), first);
    assert.deepEqual(fixture.outputs.map((path) => readFileSync(path, "utf8")), outputBytes);
  } finally {
    fixture.cleanup();
  }
});

test("rejects actor/outcome leakage, token reuse, and causal entry drift", async (t) => {
  const cases: readonly { name: string; mutate(selection: any): void; expected: RegExp }[] = [
    {
      name: "actor field",
      mutate(selection) { selection.pairs[0].members[0].actorAddress = address(999_001); },
      expected: /forbidden in directional actor-independent input/u,
    },
    {
      name: "outcome field",
      mutate(selection) { selection.pairs[0].members[0].futureReturnBps = 10_000; },
      expected: /forbidden in directional actor-independent input/u,
    },
    {
      name: "token reuse",
      mutate(selection) { selection.pairs[1].members[0].tokenAddress = selection.pairs[0].members[0].tokenAddress; },
      expected: /Token reuse is forbidden/u,
    },
    {
      name: "entry drift",
      mutate(selection) { selection.pairs[0].entryBlock += 1; },
      expected: /b-1\/entry causality mismatch/u,
    },
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        const selection = readJson(fixture.selectionPath);
        candidate.mutate(selection);
        rebindSelection(fixture, selection);
        assert.throws(() => buildDirectionalRegimeOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("fails closed on stale pricing, timestamp lag, and frozen pool identity drift", async (t) => {
  await t.test("stale pricing", () => {
    const fixture = createFixture();
    try {
      const database = new DatabaseSync(fixture.pricingPath);
      database.prepare("UPDATE chainlink_rounds SET updated_at = updated_at - 4000 WHERE block_number = 9999").run();
      database.close();
      rebindDatabase(fixture, "pricingDatabaseSha256", fixture.pricingPath);
      assert.throws(() => buildDirectionalRegimeOracleCases(fixture.input), /Stale Chainlink price/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("timestamp lag", () => {
    const fixture = createFixture();
    try {
      const database = new DatabaseSync(fixture.blockTimesPath);
      database.prepare("UPDATE block_times SET block_number = block_number + 30 WHERE block_number = 10004").run();
      database.close();
      rebindDatabase(fixture, "blockTimesDatabaseSha256", fixture.blockTimesPath);
      assert.throws(() => buildDirectionalRegimeOracleCases(fixture.input), /timestamp lag 35 exceeds 25/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("pool identity", () => {
    const fixture = createFixture();
    try {
      const registry = readJson(fixture.registryPath);
      registry[0].createdBlock -= 1;
      writeJson(fixture.registryPath, registry);
      rebindDatabase(fixture, "poolRegistrySha256", fixture.registryPath);
      assert.throws(() => buildDirectionalRegimeOracleCases(fixture.input), /Frozen pool identity mismatch/u);
    } finally { fixture.cleanup(); }
  });
});

test("rejects implementation drift and source/output aliases", () => {
  const fixture = createFixture();
  try {
    writeFileSync(fixture.builderPath, "changed\n");
    assert.throws(() => buildDirectionalRegimeOracleCases(fixture.input), /builder source does not match/u);
    writeFileSync(fixture.builderPath, "fixture directional builder\n");
    assert.throws(() => buildDirectionalRegimeOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.selectionPath,
    }), /may not overwrite source artifacts/u);
  } finally {
    fixture.cleanup();
  }
});

interface Fixture {
  readonly root: string;
  readonly selectionPath: string;
  readonly policyPath: string;
  readonly freezePath: string;
  readonly registryPath: string;
  readonly blockTimesPath: string;
  readonly pricingPath: string;
  readonly builderPath: string;
  readonly outputs: readonly string[];
  readonly input: BuildDirectionalRegimeOracleCasesInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "directional-oracle-"));
  const selectionPath = join(root, "selection.json");
  const policyPath = join(root, "policy.json");
  const freezePath = join(root, "implementation-freeze.json");
  const registryPath = join(root, "registry.json");
  const blockTimesPath = join(root, "block-times.sqlite");
  const pricingPath = join(root, "pricing.sqlite");
  const builderPath = join(root, "builder.ts");
  const outputs = [join(root, "oracle.json"), join(root, "attribution.json"), join(root, "exit-plan.json")] as const;
  writeFileSync(builderPath, "fixture directional builder\n");
  const pairs = Array.from({ length: PAIRS }, (_, index) => makePair(index));
  writeJson(selectionPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: GENERATED_AT - 1,
    developmentOnly: true,
    containsOutcomeData: false,
    pairCount: PAIRS,
    caseCount: PAIRS * 2,
    pairIdentitySha256: sha256Text(JSON.stringify(pairs)),
    pairs,
  });
  const registry = pairs.flatMap((pair: any) => pair.members.map((member: any) => ({
    address: member.poolAddress,
    factoryAddress: address(800_000 + Number(member.originalRank)),
    ammVersion: member.ammVersion,
    token0: QUOTE_TOKENS.weth,
    token1: member.tokenAddress,
    feeBps: member.ammVersion === "v2" ? 30 : 30,
    createdBlock: member.createdBlock,
    createdTxHash: `0x${"1".repeat(64)}`,
    source: "factory_log",
  })));
  writeJson(registryPath, registry);
  createDatabases(blockTimesPath, pricingPath);
  writeJson(policyPath, makePolicy({ selectionPath, registryPath, blockTimesPath, pricingPath }));
  writeJson(freezePath, makeFreeze({ selectionPath, policyPath, builderPath }));
  return {
    root, selectionPath, policyPath, freezePath, registryPath, blockTimesPath, pricingPath, builderPath, outputs,
    input: {
      selectionPath,
      exactPolicyPath: policyPath,
      implementationFreezePath: freezePath,
      poolRegistryPath: registryPath,
      blockTimesDatabasePath: blockTimesPath,
      pricingDatabasePath: pricingPath,
      oracleManifestOutputPath: outputs[0],
      attributionOutputPath: outputs[1],
      exitPlanOutputPath: outputs[2],
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makePair(index: number): any {
  const decisionBlock = 10_000 + index * 500;
  const pairId = `directional-development-${decisionBlock}`;
  return {
    pairId,
    decisionBlock,
    featureCutoffBlock: decisionBlock - 1,
    entryBlock: decisionBlock,
    marketBuyShareBps: 6_500,
    leaderMarketBuyShareBps: 3_000,
    leaderToSecondBuyFlowBps: 20_000,
    leaderPersistenceEpochs: 3,
    members: [0, 1].map((memberIndex) => {
      const signal = memberIndex === 0;
      return {
        caseId: `${pairId}-${signal ? "signal" : "control"}`,
        role: signal ? "signal" : "same_epoch_rank_two_control",
        originalRank: memberIndex + 1,
        poolAddress: address(100_000 + index * 2 + memberIndex),
        tokenAddress: address(300_000 + index * 2 + memberIndex),
        ammVersion: signal ? "v2" : "v3",
        createdBlock: decisionBlock - 1_000,
        firstSwapBlock: decisionBlock - 900,
        launchAgeBlocks: 900,
        recencyBlocks: 1,
        shortSwaps: 10,
        shortBuys: 7,
        shortSells: 3,
        shortRecipients: 8,
        shortBuyQuoteRaw: "700",
        shortSellQuoteRaw: "300",
        shortNetQuoteRaw: "400",
        shortBuyShareBps: 7_000,
        shortMarketBuyShareBps: signal ? 3_000 : 1_500,
        baselineSwaps: 20,
        baselineBuys: 10,
        baselineSells: 10,
        baselineRecipients: 12,
        baselineBuyQuoteRaw: "500",
        baselineSellQuoteRaw: "500",
        buyRateAccelerationBps: 28_000,
        routeCount: 1,
      };
    }),
  };
}

function createDatabases(blockTimesPath: string, pricingPath: string): void {
  const blockTimes = new DatabaseSync(blockTimesPath);
  blockTimes.exec("CREATE TABLE block_times (block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  const insertTime = blockTimes.prepare("INSERT INTO block_times VALUES (?, ?)");
  const pricing = new DatabaseSync(pricingPath);
  pricing.exec("CREATE TABLE chainlink_rounds (feed_address TEXT NOT NULL, round_id TEXT NOT NULL, answer_e8 TEXT NOT NULL, updated_at INTEGER NOT NULL, block_number INTEGER NOT NULL, transaction_hash TEXT NOT NULL, log_index INTEGER NOT NULL)");
  const insertPrice = pricing.prepare("INSERT INTO chainlink_rounds VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (let index = 0; index < PAIRS; index += 1) {
    const cutoff = 9_999 + index * 500;
    const timestampSeconds = 1_700_000_000 + index * 60;
    insertTime.run(cutoff + 5, timestampSeconds * 1_000);
    insertPrice.run(CHAINLINK_ETH_USD_PROXY.toLowerCase(), String(index + 1), "250000000000", timestampSeconds - 30, cutoff, `0x${String(index + 1).padStart(64, "0")}`, 0);
  }
  pricing.close();
  blockTimes.close();
}

function makePolicy(paths: { selectionPath: string; registryPath: string; blockTimesPath: string; pricingPath: string }): any {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: GENERATED_AT,
    status: "preregistered_before_any_directional_regime_entry_exit_or_return_query",
    researchOnly: true,
    sources: {
      developmentSelectionSha256: sha256File(paths.selectionPath),
      poolRegistrySha256: sha256File(paths.registryPath),
      blockTimesDatabaseSha256: sha256File(paths.blockTimesPath),
      pricingDatabaseSha256: sha256File(paths.pricingPath),
    },
    sizing: {
      quoteAsset: "canonical_WETH",
      fixedNotionalUsdE8: "2500000000",
      maximumPriceAgeSeconds: 3600,
      maximumTimestampSampleLagBlocks: 25,
    },
    entry: {
      featureCutoff: "decision_block_minus_1",
      forkBlock: "decision_block",
      maximumImmediateRoundTripLossBps: 300,
    },
    exit: { primaryHorizonBlocks: 150 },
    costs: {
      historicalBaseFeeMultiplierBps: 20000,
      includeEntryGas: true,
      includeExitGas: true,
      includeApprovalGas: true,
    },
  };
}

function makeFreeze(paths: { selectionPath: string; policyPath: string; builderPath: string }): any {
  const selection = readJson(paths.selectionPath);
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    status: "frozen_before_directional_exact_replay",
    builderSourcePath: paths.builderPath,
    builderSourceSha256: sha256File(paths.builderPath),
    policyPath: paths.policyPath,
    policySha256: sha256File(paths.policyPath),
    expectedPairIdentitySha256: selection.pairIdentitySha256,
    expectedPairs: PAIRS,
    expectedCases: PAIRS * 2,
  };
}

function rebindSelection(fixture: Fixture, selection: any): void {
  selection.pairIdentitySha256 = sha256Text(JSON.stringify(selection.pairs));
  writeJson(fixture.selectionPath, selection);
  const policy = readJson(fixture.policyPath);
  policy.sources.developmentSelectionSha256 = sha256File(fixture.selectionPath);
  writeJson(fixture.policyPath, policy);
  writeJson(fixture.freezePath, makeFreeze({ selectionPath: fixture.selectionPath, policyPath: fixture.policyPath, builderPath: fixture.builderPath }));
}

function rebindDatabase(fixture: Fixture, policyField: string, path: string): void {
  const policy = readJson(fixture.policyPath);
  policy.sources[policyField] = sha256File(path);
  writeJson(fixture.policyPath, policy);
  writeJson(fixture.freezePath, makeFreeze({ selectionPath: fixture.selectionPath, policyPath: fixture.policyPath, builderPath: fixture.builderPath }));
}

function address(value: number): string { return `0x${value.toString(16).padStart(40, "0")}`; }
function readJson(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function sha256File(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function sha256Text(value: string): string { return createHash("sha256").update(value).digest("hex"); }
