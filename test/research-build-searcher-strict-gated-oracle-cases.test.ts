import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import {
  buildSearcherStrictGatedOracleCases,
  type BuildSearcherStrictGatedOracleCasesInput,
} from "../src/research/build-searcher-strict-gated-oracle-cases.js";
import {
  FIRST_STRICT_GATED_DECISION_BLOCK,
  LAST_STRICT_GATED_DECISION_BLOCK,
  MAXIMUM_STRICT_GATED_PAIRS,
} from "../src/research/select-searcher-strict-gated-replay.js";

const GENERATED_AT = 1_784_016_505_000;
const FROZEN_MODEL_SHA256 = "3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7";
const EXOGENOUS_SHA256 = "f5d5f95e092a06b7b16feba1f225f63b43a20d45c6b8093ddb9147474fc87451";
const FAILED_REPLAY_SHA256 = "edb83a9a1cc26da6ba3635bf8715202d44627e7e7e1df0f40d344c53f798d412";

test("builds deterministic exact-$25 manifests for entry offsets 0 and 1", async (t) => {
  for (const offset of [0, 1] as const) {
    await t.test(`offset ${offset}`, () => {
      const fixture = createFixture(offset);
      try {
        const first = buildSearcherStrictGatedOracleCases(fixture.input);
        assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);
        assert.equal(first.oracleManifest.cases.length, 300);
        assert.equal(first.oracleManifest.generatedAt, GENERATED_AT);
        assert.equal(first.attributionSidecar.basePairCount, 150);
        assert.equal(first.attributionSidecar.emittedPairCount, 150);
        assert.equal(first.attributionSidecar.excludedPairCount, 0);
        assert.deepEqual(first.attributionSidecar.preExecutionExclusions, []);
        assert.equal(first.attributionSidecar.source.executionPolicy.entryBlockOffset, offset);
        assert.equal(first.selectorExitPlan.entryBlockOffset, offset);

        const selected = first.oracleManifest.cases[0]!;
        const control = first.oracleManifest.cases[1]!;
        const decisionBlock = FIRST_STRICT_GATED_DECISION_BLOCK;
        const cutoff = decisionBlock - 1;
        assert.equal(selected.blockNumber, cutoff + offset);
        assert.equal(selected.amountInRaw, "10000000000000000");
        assert.equal(selected.selection!.chainlinkRoundId, "1");
        assert.equal(selected.selection!.chainlinkBlockNumber, cutoff - 1);
        assert.equal(control.blockNumber, cutoff + offset);
        assert.equal(selected.ammVersion, "v3");
        assert.equal(selected.feeTier, 10_000);
        assert.equal(control.ammVersion, "v2");
        assert.equal(control.feeTier, undefined);

        const selectedAttribution = first.attributionSidecar.cases[selected.caseId]!;
        const controlAttribution = first.attributionSidecar.cases[control.caseId]!;
        assert.equal(selectedAttribution.role, "selected");
        assert.equal(selectedAttribution.controlOrdinal, null);
        assert.equal(controlAttribution.role, "skipped_control");
        assert.equal(controlAttribution.controlOrdinal, 1);
        assert.deepEqual(selectedAttribution.causalFeatures, {
          cutoffBlock: cutoff,
          poolAgeBlocks: 20,
          priorSwapsWindow: 2,
          priorBuysWindow: 2,
          priorSellsWindow: 0,
          priorRoutingRecipientsWindow: 1,
          buyShareBps: 10_000,
          lastSwapBlock: decisionBlock - 2,
          lastSwapRecencyBlocks: 2,
        });
        assert.equal(selectedAttribution.pricingProvenance.causalSizingBlockNumber, cutoff);
        assert.equal(first.attributionSidecar.source.baseManifestSources.frozenModel.sha256, FROZEN_MODEL_SHA256);
        assert.match(first.attributionSidecar.source.baseManifestSha256, /^[0-9a-f]{64}$/u);
        assert.match(first.attributionSidecar.source.poolRegistrySha256, /^[0-9a-f]{64}$/u);
        assert.match(first.attributionSidecar.source.blockTimesDatabaseFullSnapshotSha256, /^[0-9a-f]{64}$/u);
        assert.match(first.attributionSidecar.source.pricingDatabaseFullSnapshotSha256, /^[0-9a-f]{64}$/u);

        const firstExit = first.selectorExitPlan.cases[0]!;
        assert.equal(firstExit.entryBlockNumber, cutoff + offset);
        assert.equal(firstExit.exitBlockNumber, decisionBlock + 100);
        assert.equal(firstExit.horizonKey, "b100");
        assertActorFree(first.attributionSidecar);
        const outputBytes = outputs(fixture);
        assert.deepEqual(buildSearcherStrictGatedOracleCases(fixture.input), first);
        assert.deepEqual(outputs(fixture), outputBytes);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("uses decision-1 pricing even when a better future round exists", () => {
  const fixture = createFixture(1);
  try {
    const built = buildSearcherStrictGatedOracleCases(fixture.input);
    const first = built.oracleManifest.cases[0]!;
    assert.equal(first.blockNumber, FIRST_STRICT_GATED_DECISION_BLOCK);
    assert.equal(first.selection!.chainlinkRoundId, "1");
    assert.equal(first.selection!.chainlinkAnswerE8, "250000000000");
    assert.equal(first.amountInRaw, "10000000000000000");
  } finally {
    fixture.cleanup();
  }
});

test("excludes one stale measurement as a whole pair identically for both offsets", () => {
  const built = [];
  for (const offset of [0, 1] as const) {
    const fixture = createFixture(offset);
    try {
      makeFirstPriceStale(fixture);
      built.push(buildSearcherStrictGatedOracleCases(fixture.input));
    } finally {
      fixture.cleanup();
    }
  }
  for (const result of built) {
    assert.equal(result.attributionSidecar.basePairCount, 150);
    assert.equal(result.attributionSidecar.emittedPairCount, 149);
    assert.equal(result.attributionSidecar.excludedPairCount, 1);
    assert.equal(result.oracleManifest.cases.length, 298);
    assert.equal(Object.keys(result.attributionSidecar.cases).length, 298);
    assert.equal(result.selectorExitPlan.cases.length, 298);
    const decisionBlock = FIRST_STRICT_GATED_DECISION_BLOCK;
    const epochId = `exogenous-${decisionBlock}`;
    const pairId = `strict-gated-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
    assert.deepEqual(result.attributionSidecar.preExecutionExclusions, [{
      pairId,
      caseIds: [`${pairId}-selected`, `${pairId}-control`],
      causalCutoffBlock: decisionBlock - 1,
      category: "pricing_measurement",
      reason: "stale_causal_chainlink_price",
    }]);
    assert.equal(result.attributionSidecar.cases[`${pairId}-selected`], undefined);
    assert.equal(result.attributionSidecar.cases[`${pairId}-control`], undefined);
    assert.equal(result.oracleManifest.cases.some((candidate) =>
      candidate.selection?.chainlinkRoundId === "10000"), false);
  }
  assert.deepEqual(
    built[0]!.attributionSidecar.preExecutionExclusions,
    built[1]!.attributionSidecar.preExecutionExclusions,
  );
});

test("records missing price and missing or lagging block-time measurements", async (t) => {
  const cases = [
    {
      name: "missing causal price",
      reason: "missing_causal_chainlink_price",
      mutate(fixture: Fixture) {
        const database = new DatabaseSync(fixture.pricingPath);
        database.prepare("DELETE FROM chainlink_rounds WHERE round_id = '1'").run();
        database.close();
      },
    },
    {
      name: "lagging block time",
      reason: "lagging_block_time_timestamp",
      mutate(fixture: Fixture) {
        const database = new DatabaseSync(fixture.blockTimesPath);
        database.prepare("DELETE FROM block_times WHERE block_number = ?")
          .run(FIRST_STRICT_GATED_DECISION_BLOCK - 1);
        database.close();
      },
    },
    {
      name: "missing block time",
      reason: "missing_block_time_timestamp",
      mutate(fixture: Fixture) {
        const database = new DatabaseSync(fixture.blockTimesPath);
        database.prepare("DELETE FROM block_times WHERE block_number = ?")
          .run(FIRST_STRICT_GATED_DECISION_BLOCK + (MAXIMUM_STRICT_GATED_PAIRS - 1) * 100 - 1);
        database.close();
      },
    },
  ] as const;
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture(0);
      try {
        candidate.mutate(fixture);
        const built = buildSearcherStrictGatedOracleCases(fixture.input);
        assert.equal(built.attributionSidecar.excludedPairCount, 1);
        assert.equal(built.attributionSidecar.preExecutionExclusions[0]!.reason, candidate.reason);
        assert.equal(built.oracleManifest.cases.length, 298);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("rejects entry offsets outside the frozen 0/1 variants", () => {
  const fixture = createFixture(0);
  try {
    assert.throws(() => buildSearcherStrictGatedOracleCases({
      ...fixture.input,
      entryBlockOffset: 2,
    }), /entryBlockOffset must be exactly 0 or 1/u);
  } finally {
    fixture.cleanup();
  }
});

test("rejects config hash and exact-v2 policy mismatches", async (t) => {
  await t.test("manifest binding mismatch", () => {
    const fixture = createFixture(0);
    try {
      mutateBase(fixture, (base) => { base.sources.formalPreregistration.sha256 = "a".repeat(64); });
      assert.throws(() => buildSearcherStrictGatedOracleCases(fixture.input), /Preregistration hash does not match/u);
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("non-exact config after rebinding", () => {
    const fixture = createFixture(0);
    try {
      writeFileSync(fixture.preregistrationPath, `${readFileSync(fixture.preregistrationPath, "utf8")}\n`, "utf8");
      mutateBase(fixture, (base) => {
        base.sources.formalPreregistration.sha256 = sha256(readFileSync(fixture.preregistrationPath));
      });
      assert.throws(() => buildSearcherStrictGatedOracleCases(fixture.input), /not the exact frozen/u);
    } finally {
      fixture.cleanup();
    }
  });
});

test("rejects gate, pair, token reuse, and malformed source violations", async (t) => {
  const cases: readonly Mutation[] = [
    {
      name: "gate mismatch",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.gatePredicates.passesAll = false; });
      },
      expected: /gatePredicates\.passesAll/u,
    },
    {
      name: "pair identity",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.pairId = "strict-gated-invalid"; });
      },
      expected: /Pair identity mismatch/u,
    },
    {
      name: "token reuse",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[2]!.tokenAddress = base.cases[0]!.tokenAddress; });
      },
      expected: /Token reuse is forbidden/u,
    },
    {
      name: "pricing schema",
      mutate(fixture) {
        const database = new DatabaseSync(fixture.pricingPath);
        database.exec("ALTER TABLE chainlink_rounds ADD COLUMN unexpected TEXT");
        database.close();
      },
      expected: /Source schema mismatch for chainlink_rounds/u,
    },
    {
      name: "stale measurement does not mask registry mismatch",
      mutate(fixture) {
        makeFirstPriceStale(fixture);
        const registry = JSON.parse(readFileSync(fixture.registryPath, "utf8"));
        registry[0].token1 = address(999_999);
        writeJson(fixture.registryPath, registry);
      },
      expected: /Frozen pool token pair mismatch/u,
    },
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture(0);
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherStrictGatedOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("preserves source bytes and rejects source or output aliases", () => {
  const fixture = createFixture(0);
  try {
    const sourcePaths = [
      fixture.basePath,
      fixture.preregistrationPath,
      fixture.registryPath,
      fixture.blockTimesPath,
      fixture.pricingPath,
    ];
    const before = sourcePaths.map((path) => readFileSync(path));
    buildSearcherStrictGatedOracleCases(fixture.input);
    assert.deepEqual(sourcePaths.map((path) => readFileSync(path)), before);
    assert.throws(() => buildSearcherStrictGatedOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.basePath,
    }), /may not overwrite a source artifact/u);
    assert.throws(() => buildSearcherStrictGatedOracleCases({
      ...fixture.input,
      attributionSidecarOutputPath: fixture.oraclePath,
    }), /outputs must be distinct/u);
    const aliasPath = join(fixture.root, "base-alias.json");
    symlinkSync(fixture.basePath, aliasPath);
    assert.throws(() => buildSearcherStrictGatedOracleCases({
      ...fixture.input,
      selectorExitPlanOutputPath: aliasPath,
    }), /may not overwrite a source artifact/u);
    assert.deepEqual(sourcePaths.map((path) => readFileSync(path)), before);
  } finally {
    fixture.cleanup();
  }
});

interface Mutation {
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
  readonly input: BuildSearcherStrictGatedOracleCasesInput;
  cleanup(): void;
}

interface MutableBase {
  sources: {
    formalPreregistration: { sha256: string };
  };
  cases: Array<Record<string, any>>;
}

function createFixture(entryBlockOffset: 0 | 1): Fixture {
  const root = mkdtempSync(join(tmpdir(), "strict-gated-oracle-adapter-"));
  const basePath = join(root, "strict.json");
  const preregistrationPath = join(root, "preregistration.json");
  const registryPath = join(root, "pools.json");
  const blockTimesPath = join(root, "block-times.sqlite");
  const pricingPath = join(root, "pricing.sqlite");
  const oraclePath = join(root, "oracle.json");
  const attributionPath = join(root, "attribution.json");
  const exitPlanPath = join(root, "exit-plan.json");
  copyFileSync(resolve("config/searcher-public-gated-evaluation-v2.json"), preregistrationPath);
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
      entryBlockOffset,
      oracleManifestOutputPath: oraclePath,
      attributionSidecarOutputPath: attributionPath,
      selectorExitPlanOutputPath: exitPlanPath,
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function baseManifest(preregistrationSha256: string) {
  const cases = [];
  for (let pairIndex = 0; pairIndex < MAXIMUM_STRICT_GATED_PAIRS; pairIndex += 1) {
    const decisionBlock = FIRST_STRICT_GATED_DECISION_BLOCK + pairIndex * 100;
    cases.push(
      replayCase(decisionBlock, "selected", pairIndex * 2 + 1, pairIndex * 2 + 1, "v3", true),
      replayCase(decisionBlock, "control", pairIndex * 2 + 2, pairIndex * 2 + 2, "v2", false),
    );
  }
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      startBlock: FIRST_STRICT_GATED_DECISION_BLOCK,
      endBlock: LAST_STRICT_GATED_DECISION_BLOCK,
      maximumPairs: MAXIMUM_STRICT_GATED_PAIRS,
    },
    quoteAddress: QUOTE_TOKENS.weth,
    sources: {
      exogenousEpochs: {
        sqliteSha256: EXOGENOUS_SHA256,
        walSha256: null,
        fullSnapshotSha256: "a".repeat(64),
        buildMetadataSha256: "b".repeat(64),
        buildSchemaVersion: 1,
      },
      frozenModel: {
        sha256: FROZEN_MODEL_SHA256,
        schemaVersion: 1,
        modelKind: "event_balanced_linear_conditional_choice_softmax",
      },
      failedReplayQuarantine: {
        sha256: FAILED_REPLAY_SHA256,
        schemaVersion: 1,
        tokenCount: 400,
        latestDecisionBlock: 6_270_392,
      },
      formalPreregistration: {
        sha256: preregistrationSha256,
        schemaVersion: 1,
      },
    },
    cases,
  };
}

function replayCase(
  decisionBlock: number,
  role: "selected" | "control",
  tokenOrdinal: number,
  poolOrdinal: number,
  ammVersion: "v2" | "v3",
  passes: boolean,
) {
  const epochId = `exogenous-${decisionBlock}`;
  const pairId = `strict-gated-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  const priorBuys = passes ? 2 : 1;
  const priorSells = passes ? 0 : 1;
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    role,
    evaluationKind: "strict_gated_exogenous_replay",
    epochId,
    decisionBlock,
    originalModelRank: role === "selected" ? 2 : 1,
    modelScore: role === "selected" ? 9 : 10,
    ammVersion,
    poolAddress: address(10_000 + poolOrdinal),
    tokenAddress: address(tokenOrdinal),
    quoteAddress: QUOTE_TOKENS.weth,
    causalFeatures: {
      cutoffBlock: decisionBlock - 1,
      poolAgeBlocks: 20,
      priorSwaps: 2,
      priorBuys,
      priorSells,
      distinctPriorRecipients: 1,
      buyShareBps: passes ? 10_000 : 5_000,
      lastSwapBlock: decisionBlock - 2,
      recencyBlocks: 2,
    },
    gatePredicates: {
      poolAgeBlocksAtMost45: true,
      recencyBlocksAtMost3: true,
      priorSwapsAtLeast2: true,
      buyShareBpsExactly10000: passes,
      passesAll: passes,
    },
  };
}

function poolRegistry() {
  const pools = [];
  for (let pairIndex = 0; pairIndex < MAXIMUM_STRICT_GATED_PAIRS; pairIndex += 1) {
    const decisionBlock = FIRST_STRICT_GATED_DECISION_BLOCK + pairIndex * 100;
    for (let member = 0; member < 2; member += 1) {
      const ordinal = pairIndex * 2 + member + 1;
      const ammVersion = member === 0 ? "v3" : "v2";
      pools.push({
        address: address(10_000 + ordinal),
        ammVersion,
        token0: member === 0 ? address(ordinal) : QUOTE_TOKENS.weth,
        token1: member === 0 ? QUOTE_TOKENS.weth : address(ordinal),
        feeBps: member === 0 ? 100 : 30,
        createdBlock: decisionBlock - 20,
        createdTxHash: hash(ordinal),
        source: "factory_log",
      });
    }
  }
  return pools;
}

function createBlockTimes(path: string): void {
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE block_times(block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  const insert = database.prepare("INSERT INTO block_times(block_number, timestamp_ms) VALUES (?, ?)");
  for (let index = 0; index < MAXIMUM_STRICT_GATED_PAIRS; index += 1) {
    insert.run(FIRST_STRICT_GATED_DECISION_BLOCK + index * 100 - 1, (1_800_000_000 + index * 100) * 1_000);
  }
  database.close();
}

function createPricing(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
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
  for (let index = 0; index < MAXIMUM_STRICT_GATED_PAIRS; index += 1) {
    const cutoff = FIRST_STRICT_GATED_DECISION_BLOCK + index * 100 - 1;
    const timestamp = 1_800_000_000 + index * 100;
    insert.run(feed, String(index + 1), "250000000000", timestamp - 50, cutoff - 1, hash(1_000 + index), 0);
  }
  const firstCutoff = FIRST_STRICT_GATED_DECISION_BLOCK - 1;
  insert.run(feed, "10000", "100000000000", 1_800_000_000, firstCutoff + 1, hash(9_999), 1);
  database.close();
}

function mutateBase(fixture: Fixture, mutate: (base: MutableBase) => void): void {
  const base = JSON.parse(readFileSync(fixture.basePath, "utf8")) as MutableBase;
  mutate(base);
  writeJson(fixture.basePath, base);
}

function makeFirstPriceStale(fixture: Fixture): void {
  const database = new DatabaseSync(fixture.pricingPath);
  database.prepare("UPDATE chainlink_rounds SET updated_at = ? WHERE round_id = '1'")
    .run(1_800_000_000 - 21_601);
  database.close();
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
      assert.equal(normalized.includes("outcome"), false, `forbidden outcome key ${key}`);
      assert.equal(normalized.includes("return"), false, `forbidden return key ${key}`);
      visit(nested);
    }
  };
  visit(value);
}

function outputs(fixture: Fixture): readonly Buffer[] {
  return [fixture.oraclePath, fixture.attributionPath, fixture.exitPlanPath].map((path) => readFileSync(path));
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
