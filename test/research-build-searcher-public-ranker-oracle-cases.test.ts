import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import {
  buildSearcherPublicRankerOracleCases,
  type BuildSearcherPublicRankerOracleCasesInput,
} from "../src/research/build-searcher-public-ranker-oracle-cases.js";

const GENERATED_AT = 1_784_011_860_134;

test("builds deterministic actor-free V2/V3 exact-oracle inputs with causal USD sizing", () => {
  const fixture = createFixture();
  try {
    const first = buildSearcherPublicRankerOracleCases(fixture.input);
    assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);
    assert.equal(first.oracleManifest.generatedAt, GENERATED_AT);
    assert.equal(first.attributionSidecar.generatedAt, GENERATED_AT);
    assert.equal(first.selectorExitPlan.generatedAt, GENERATED_AT);
    assert.equal(first.oracleManifest.cases.length, 4);

    const [v3, v2, laterSelected] = first.oracleManifest.cases;
    assert.equal(v3!.ammVersion, "v3");
    assert.equal(v3!.feeTier, 10_000);
    assert.equal(v2!.ammVersion, "v2");
    assert.equal(v2!.feeTier, undefined);
    assert.equal(v3!.blockNumber, 99);
    assert.equal(v3!.amountInRaw, "10000000000000000");
    assert.equal(v3!.selection!.chainlinkRoundId, "2");
    assert.equal(v3!.selection!.chainlinkBlockNumber, 98);
    assert.equal(v3!.selection!.chainlinkUpdatedAt, 99_950);
    assert.equal(v3!.selection!.chainlinkAgeSeconds, 50);
    assert.equal(laterSelected!.blockNumber, 199);
    assert.equal(laterSelected!.amountInRaw, "25000000000000000");
    assert.equal(laterSelected!.selection!.chainlinkRoundId, "5");

    const firstAttribution = first.attributionSidecar.cases[v3!.caseId]!;
    assert.equal(firstAttribution.choiceEventId, "exogenous-100");
    assert.equal(firstAttribution.chronologySplit, "evaluation");
    assert.deepEqual(firstAttribution.modelProvenance, {
      evaluationKind: "exogenous_public_ranker",
      originalModelRank: 1,
      availableRank: 1,
      modelScore: 10,
      frozenModelSha256: "b".repeat(64),
      modelKind: "event_balanced_linear_conditional_choice_softmax",
    });
    assert.equal(firstAttribution.registryMetadata.createdBlock, 80);
    assert.equal(firstAttribution.pricingProvenance.blockTimeSampleBlockNumber, 104);
    assert.equal(firstAttribution.pricingProvenance.blockTimeSampleLagBlocks, 5);
    assert.equal(first.attributionSidecar.source.pricingDatabasePath, fixture.pricingPath);
    assert.match(first.attributionSidecar.source.pricingDatabaseSha256, /^[0-9a-f]{64}$/u);
    assert.equal(first.attributionSidecar.source.executionPolicy.historicalBaseFeeMultiplier, 2);
    assert.equal(first.attributionSidecar.source.executionPolicy.maximumHistoricalUsdPriceAgeSeconds, 21_600);

    assert.deepEqual(first.selectorExitPlan.cases.map((row) => ({
      entryCaseId: row.entryCaseId,
      entryBlockNumber: row.entryBlockNumber,
      exitBlockNumber: row.exitBlockNumber,
      horizonKey: row.horizonKey,
      feeTier: row.feeTier,
    })), first.oracleManifest.cases.map((row) => ({
      entryCaseId: row.caseId,
      entryBlockNumber: row.blockNumber + 1,
      exitBlockNumber: row.blockNumber + 101,
      horizonKey: "b100",
      feeTier: null,
    })));

    assertActorFree(first);
    assert.deepEqual(readJson(fixture.oraclePath), first.oracleManifest);
    assert.deepEqual(readJson(fixture.attributionPath), first.attributionSidecar);
    assert.deepEqual(readJson(fixture.exitPlanPath), first.selectorExitPlan);
    const bytes = outputBytes(fixture);
    assert.equal(existsSync(`${fixture.blockTimesPath}-wal`), false);
    assert.equal(existsSync(`${fixture.pricingPath}-wal`), false);
    const second = buildSearcherPublicRankerOracleCases(fixture.input);
    assert.deepEqual(second, first);
    assert.deepEqual(outputBytes(fixture), bytes);
  } finally {
    fixture.cleanup();
  }
});

test("rejects actor, outcome, malformed pair, token reuse, and nonchronological source data", async (t) => {
  const cases: readonly MutationCase[] = [
    {
      name: "actor field",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.actorAddress = address(999); });
      },
      expected: /actor-free replay input/u,
    },
    {
      name: "outcome field",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.returnBps = 100; });
      },
      expected: /actor-free replay input/u,
    },
    {
      name: "pair missing selected",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.role = "skipped_control"; });
      },
      expected: /Control ordinal mismatch|selected\/control pair/u,
    },
    {
      name: "token reuse",
      mutate(fixture) {
        mutateBase(fixture, (base) => {
          base.cases[2]!.tokenAddress = base.cases[0]!.tokenAddress;
        });
      },
      expected: /Token reuse is forbidden/u,
    },
    {
      name: "nonchronological pairs",
      mutate(fixture) {
        mutateBase(fixture, (base) => {
          base.cases = [...base.cases.slice(2), ...base.cases.slice(0, 2)];
        });
      },
      expected: /chronological first pairs/u,
    },
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherPublicRankerOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("fails closed on stale, missing, future-only, or lagging historical pricing evidence", async (t) => {
  const cases: readonly MutationCase[] = [
    {
      name: "stale price",
      mutate(fixture) {
        const database = new DatabaseSync(fixture.pricingPath);
        database.prepare("UPDATE chainlink_rounds SET updated_at = ? WHERE round_id IN ('1', '2')").run(100_000 - 21_601);
        database.close();
      },
      expected: /Stale Chainlink price/u,
    },
    {
      name: "missing price",
      mutate(fixture) {
        const database = new DatabaseSync(fixture.pricingPath);
        database.prepare("DELETE FROM chainlink_rounds WHERE block_number <= 99").run();
        database.close();
      },
      expected: /Missing causal Chainlink/u,
    },
    {
      name: "future timestamp only",
      mutate(fixture) {
        const database = new DatabaseSync(fixture.pricingPath);
        database.prepare("DELETE FROM chainlink_rounds WHERE round_id IN ('1', '2')").run();
        database.close();
      },
      expected: /Missing causal Chainlink/u,
    },
    {
      name: "timestamp sample lag",
      mutate(fixture) {
        const database = new DatabaseSync(fixture.blockTimesPath);
        database.prepare("UPDATE block_times SET block_number = 125 WHERE block_number = 104").run();
        database.close();
      },
      expected: /timestamp lag 26 exceeds 25/u,
    },
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherPublicRankerOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("validates preregistration hash and the exact frozen execution policy", async (t) => {
  await t.test("hash mismatch", () => {
    const fixture = createFixture();
    try {
      const preregistration = readJson(fixture.preregistrationPath);
      preregistration.executionReplay.historicalBaseFeeMultiplier = 3;
      writeJson(fixture.preregistrationPath, preregistration);
      assert.throws(
        () => buildSearcherPublicRankerOracleCases(fixture.input),
        /Preregistration hash does not match/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("execution policy mismatch after valid rebinding", () => {
    const fixture = createFixture();
    try {
      const preregistration = readJson(fixture.preregistrationPath);
      preregistration.executionReplay.exitBlock = "decision_block_plus_250";
      writeJson(fixture.preregistrationPath, preregistration);
      rebindPreregistration(fixture);
      assert.throws(
        () => buildSearcherPublicRankerOracleCases(fixture.input),
        /executionReplay.exitBlock must equal decision_block_plus_100/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("malformed source digest", () => {
    const fixture = createFixture();
    try {
      mutateBase(fixture, (base) => { base.sources.frozenModel.sha256 = "not-a-digest"; });
      assert.throws(
        () => buildSearcherPublicRankerOracleCases(fixture.input),
        /must be a SHA-256 digest/u,
      );
    } finally {
      fixture.cleanup();
    }
  });
});

test("validates b-1 causality, frozen pool identity, and exact b100 output contract", async (t) => {
  const cases: readonly MutationCase[] = [
    {
      name: "b-1 cutoff",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.causalFeatures.cutoffBlock = 98; });
      },
      expected: /Noncausal or inconsistent b-1/u,
    },
    {
      name: "creation block",
      mutate(fixture) {
        const registry = readJson(fixture.registryPath);
        registry[0].createdBlock = 79;
        writeJson(fixture.registryPath, registry);
      },
      expected: /creation block mismatch/u,
    },
    {
      name: "token pair",
      mutate(fixture) {
        const registry = readJson(fixture.registryPath);
        registry[0].token1 = address(999);
        writeJson(fixture.registryPath, registry);
      },
      expected: /token pair mismatch/u,
    },
    {
      name: "v3 fee conversion",
      mutate(fixture) {
        const registry = readJson(fixture.registryPath);
        registry[0].feeBps = 10_000;
        writeJson(fixture.registryPath, registry);
      },
      expected: /Invalid feeBps/u,
    },
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherPublicRankerOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("rejects source/output and output/output aliases without mutating sources", () => {
  const fixture = createFixture();
  try {
    const sourceBytes = [
      fixture.basePath,
      fixture.preregistrationPath,
      fixture.registryPath,
      fixture.blockTimesPath,
      fixture.pricingPath,
    ].map((path) => readFileSync(path));
    assert.throws(() => buildSearcherPublicRankerOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.basePath,
    }), /may not overwrite a source artifact/u);
    assert.throws(() => buildSearcherPublicRankerOracleCases({
      ...fixture.input,
      attributionSidecarOutputPath: fixture.oraclePath,
    }), /outputs must be distinct/u);
    const aliasPath = join(fixture.root, "base-alias.json");
    symlinkSync(fixture.basePath, aliasPath);
    assert.throws(() => buildSearcherPublicRankerOracleCases({
      ...fixture.input,
      selectorExitPlanOutputPath: aliasPath,
    }), /may not overwrite a source artifact/u);
    assert.deepEqual([
      fixture.basePath,
      fixture.preregistrationPath,
      fixture.registryPath,
      fixture.blockTimesPath,
      fixture.pricingPath,
    ].map((path) => readFileSync(path)), sourceBytes);
  } finally {
    fixture.cleanup();
  }
});

interface MutationCase {
  readonly name: string;
  readonly mutate: (fixture: Fixture) => void;
  readonly expected: RegExp;
}

interface Fixture {
  readonly root: string;
  readonly basePath: string;
  readonly preregistrationPath: string;
  readonly registryPath: string;
  readonly blockTimesPath: string;
  readonly pricingPath: string;
  readonly oraclePath: string;
  readonly attributionPath: string;
  readonly exitPlanPath: string;
  readonly input: BuildSearcherPublicRankerOracleCasesInput;
  cleanup(): void;
}

interface MutableBase {
  sources: {
    frozenModel: { sha256: string };
    preregistration: { sha256: string };
  };
  cases: Array<Record<string, any>>;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "public-ranker-oracle-adapter-"));
  const basePath = join(root, "base.json");
  const preregistrationPath = join(root, "preregistration.json");
  const registryPath = join(root, "pools.json");
  const blockTimesPath = join(root, "block-times.sqlite");
  const pricingPath = join(root, "pricing.sqlite");
  const oraclePath = join(root, "oracle.json");
  const attributionPath = join(root, "attribution.json");
  const exitPlanPath = join(root, "exit-plan.json");
  writeJson(preregistrationPath, preregistration());
  writeJson(basePath, baseManifest(sha256(readFileSync(preregistrationPath))));
  writeJson(registryPath, poolRegistry());
  createBlockTimes(blockTimesPath);
  createPricing(pricingPath);
  return {
    root,
    basePath,
    preregistrationPath,
    registryPath,
    blockTimesPath,
    pricingPath,
    oraclePath,
    attributionPath,
    exitPlanPath,
    input: {
      baseManifestPath: basePath,
      preregistrationPath,
      poolRegistryPath: registryPath,
      blockTimesDatabasePath: blockTimesPath,
      pricingDatabasePath: pricingPath,
      oracleManifestOutputPath: oraclePath,
      attributionSidecarOutputPath: attributionPath,
      selectorExitPlanOutputPath: exitPlanPath,
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function preregistration() {
  return {
    schemaVersion: 1,
    generatedAt: GENERATED_AT,
    status: "preregistered_before_model_fit_or_exogenous_return_replay",
    researchOnly: true,
    safetyBoundary: "read_only_no_wallet_keys_orders_signatures_broadcasts_or_trades",
    executionReplay: {
      quoteAsset: "canonical_weth",
      fixedNotionalUsdE8: "2500000000",
      entryBlock: "decision_block_minus_1",
      exitBlock: "decision_block_plus_100",
      historicalBaseFeeMultiplier: 2,
      maximumHistoricalUsdPriceAgeSeconds: 21_600,
      marketOrExecutionFailureAccounting: "total_loss",
      infrastructureOrMeasurementFailureAccounting: "exclude_entire_pair_with_reason",
    },
  };
}

function baseManifest(preregistrationSha256: string) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: GENERATED_AT,
    quoteAddress: QUOTE_TOKENS.weth,
    fixedQuoteAmountRaw: "1",
    sources: {
      exogenousEpochs: {
        sqliteSha256: "a".repeat(64),
        walSha256: null,
        fullSnapshotSha256: "c".repeat(64),
        buildMetadataSha256: "d".repeat(64),
        buildSchemaVersion: 1,
      },
      frozenModel: {
        sha256: "b".repeat(64),
        schemaVersion: 1,
        modelKind: "event_balanced_linear_conditional_choice_softmax",
      },
      preregistration: {
        sha256: preregistrationSha256,
        schemaVersion: 1,
      },
    },
    cases: [
      replayCase(100, "selected", null, "v3", 1, 11, 10, 1),
      replayCase(100, "skipped_control", 1, "v2", 2, 12, 9, 2),
      replayCase(200, "selected", null, "v2", 3, 13, 8, 1),
      replayCase(200, "skipped_control", 1, "v3", 4, 14, 7, 2),
    ],
  };
}

function replayCase(
  decisionBlock: number,
  role: "selected" | "skipped_control",
  controlOrdinal: null | 1,
  ammVersion: "v2" | "v3",
  tokenOrdinal: number,
  poolOrdinal: number,
  modelScore: number,
  availableRank: 1 | 2,
) {
  const epochId = `exogenous-${decisionBlock}`;
  const pairId = `public-ranker-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  return {
    caseId: `${pairId}-${role === "selected" ? "selected" : "control-1"}`,
    pairId,
    role,
    controlOrdinal,
    evaluationKind: "exogenous_public_ranker",
    epochId,
    decisionBlock,
    originalModelRank: availableRank,
    availableRank,
    modelScore,
    ammVersion,
    blockNumber: decisionBlock,
    poolAddress: address(poolOrdinal),
    tokenAddress: address(tokenOrdinal),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "1",
    feeTier: null,
    causalFeatures: {
      cutoffBlock: decisionBlock - 1,
      poolAgeBlocks: 20,
      priorSwapsWindow: 10,
      priorBuysWindow: 6,
      priorSellsWindow: 4,
      priorRoutingRecipientsWindow: 3,
      buyShareBps: 6_000,
      lastSwapBlock: decisionBlock - 2,
      lastSwapRecencyBlocks: 2,
    },
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: ammVersion === "v2"
      ? "not_applicable_v2"
      : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: ammVersion === "v2"
      ? "ready_for_v2_exact_probe"
      : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function poolRegistry() {
  const definitions = [
    [11, 1, "v3", 100, 80],
    [12, 2, "v2", 30, 80],
    [13, 3, "v2", 30, 180],
    [14, 4, "v3", 100, 180],
  ] as const;
  return definitions.map(([pool, token, ammVersion, feeBps, createdBlock], index) => ({
    address: address(pool),
    ammVersion,
    token0: index % 2 === 0 ? address(token) : QUOTE_TOKENS.weth,
    token1: index % 2 === 0 ? QUOTE_TOKENS.weth : address(token),
    feeBps,
    createdBlock,
    createdTxHash: hash(index + 1),
    source: "factory_log",
  }));
}

function createBlockTimes(path: string): void {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE block_times(block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  const insert = database.prepare("INSERT INTO block_times(block_number, timestamp_ms) VALUES (?, ?)");
  insert.run(104, 100_000_000);
  insert.run(204, 200_000_000);
  database.close();
}

function createPricing(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE chainlink_rounds(
      feed_address TEXT NOT NULL,
      round_id TEXT NOT NULL,
      answer_e8 TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      PRIMARY KEY(feed_address, round_id)
    )
  `);
  const insert = database.prepare(`
    INSERT INTO chainlink_rounds(
      feed_address, round_id, answer_e8, updated_at, block_number, transaction_hash, log_index
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const feed = CHAINLINK_ETH_USD_PROXY.toLowerCase();
  insert.run(feed, "1", "200000000000", 99_900, 98, hash(101), 1);
  insert.run(feed, "2", "250000000000", 99_950, 98, hash(102), 2);
  insert.run(feed, "3", "100000000000", 100_001, 99, hash(103), 3);
  insert.run(feed, "4", "50000000000", 99_990, 100, hash(104), 0);
  insert.run(feed, "5", "100000000000", 199_900, 198, hash(105), 0);
  database.close();
}

function mutateBase(fixture: Fixture, mutate: (base: MutableBase) => void): void {
  const base = readJson(fixture.basePath) as MutableBase;
  mutate(base);
  writeJson(fixture.basePath, base);
}

function rebindPreregistration(fixture: Fixture): void {
  mutateBase(fixture, (base) => {
    base.sources.preregistration.sha256 = sha256(readFileSync(fixture.preregistrationPath));
  });
}

function assertActorFree(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      candidate.forEach(visit);
      return;
    }
    if (typeof candidate !== "object" || candidate === null) return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase();
      assert.equal(normalized.includes("actor"), false, `forbidden actor key ${key}`);
      assert.equal(normalized.includes("transaction"), false, `forbidden transaction key ${key}`);
      assert.equal(normalized.includes("label"), false, `forbidden label key ${key}`);
      assert.equal(normalized.includes("outcome"), false, `forbidden outcome key ${key}`);
      assert.equal(normalized.includes("return"), false, `forbidden return key ${key}`);
      assert.equal(normalized.includes("pnl"), false, `forbidden pnl key ${key}`);
      visit(nested);
    }
  };
  visit(value);
}

function outputBytes(fixture: Fixture): readonly Buffer[] {
  return [fixture.oraclePath, fixture.attributionPath, fixture.exitPlanPath].map((path) => readFileSync(path));
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function address(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
