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
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import {
  buildSearcherEstablishedAttentionOracleCases,
  ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
  FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
  LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
  MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
  type BuildSearcherEstablishedAttentionOracleCasesInput,
} from "../src/research/build-searcher-established-attention-oracle-cases.js";
import { buildSearcherOracleExits } from "../src/research/build-searcher-oracle-exits.js";

const GENERATED_AT = 1_784_021_395_431;
const PREREGISTRATION_SHA256 = "4a44095b73e0b2e5d9bfc63d7007eeea59c210d0f4b2de9ee53bfb4eb2a5d56f";
const FROZEN_MODEL_SHA256 = "3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7";
const EXOGENOUS_SHA256 = "f5d5f95e092a06b7b16feba1f225f63b43a20d45c6b8093ddb9147474fc87451";

test("builds deterministic fixed-WETH entries and preserves the frozen B100/B150 plan", () => {
  const fixture = createFixture();
  try {
    const sourceBytes = sourcePaths(fixture).map((path) => readFileSync(path));
    const first = buildSearcherEstablishedAttentionOracleCases(fixture.input);
    assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);
    assert.equal(first.oracleManifest.generatedAt, GENERATED_AT);
    assert.equal(first.oracleManifest.cases.length, 4);
    assert.equal(first.attributionSidecar.pairCount, 2);
    assert.equal(first.selectorExitPlan.cases.length, 8);

    const selected = first.oracleManifest.cases[0]!;
    const control = first.oracleManifest.cases[1]!;
    assert.equal(selected.blockNumber, FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK);
    assert.equal(selected.amountInRaw, ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW);
    assert.equal(selected.selection, undefined);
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
    assert.equal(selectedAttribution.modelProvenance.frozenModelSha256, FROZEN_MODEL_SHA256);
    assert.equal(selectedAttribution.registryMetadata.validationStatus, "validated_against_frozen_pool_registry");
    assert.equal(first.attributionSidecar.source.preregistrationSha256, PREREGISTRATION_SHA256);
    assert.equal(first.attributionSidecar.source.executionPolicy.fixedQuoteNotionalRaw, ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW);
    assert.equal(first.attributionSidecar.source.executionPolicy.entryBlockOffset, 1);
    assert.equal("pricingDatabasePath" in first.attributionSidecar.source, false);
    assert.equal("preExecutionExclusions" in first.attributionSidecar, false);

    assert.deepEqual(first.selectorExitPlan.cases.slice(0, 2).map((candidate) => ({
      horizon: candidate.horizonKey,
      entry: candidate.entryBlockNumber,
      exit: candidate.exitBlockNumber,
    })), [
      { horizon: "b100", entry: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK, exit: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK + 100 },
      { horizon: "b150", entry: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK, exit: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK + 150 },
    ]);
    assertOutcomeFree(first.attributionSidecar);

    const outputBytes = outputPaths(fixture).map((path) => readFileSync(path));
    assert.deepEqual(buildSearcherEstablishedAttentionOracleCases(fixture.input), first);
    assert.deepEqual(outputPaths(fixture).map((path) => readFileSync(path)), outputBytes);
    assert.deepEqual(sourcePaths(fixture).map((path) => readFileSync(path)), sourceBytes);
  } finally {
    fixture.cleanup();
  }
});

test("validated output feeds build-searcher-oracle-exits after exact entry replay", () => {
  const fixture = createFixture();
  try {
    const built = buildSearcherEstablishedAttentionOracleCases(fixture.input);
    const entryReportPath = join(fixture.root, "entry-report.json");
    writeJson(entryReportPath, {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: GENERATED_AT,
      sourceManifestSha256: manifestCasesSha256(built.oracleManifest.cases),
      results: built.oracleManifest.cases.map((input, index) => ({
        input,
        status: "complete",
        tokenReceivedRaw: String(1_000 + index),
      })),
    });
    const exits = buildSearcherOracleExits({
      entryManifestPath: fixture.oraclePath,
      entryReportPath,
      attributionSidecarPath: fixture.attributionPath,
      selectorExitPlanPath: fixture.outputPlanPath,
      entryBlockOffset: 1,
    });
    assert.equal(exits.summary.sourcePairs, 2);
    assert.equal(exits.summary.emittedPairs, 2);
    assert.equal(exits.exitManifest.cases.length, 8);
    const firstEntryExits = exits.exitManifest.cases.filter((candidate) =>
      candidate.caseId.startsWith(`${built.oracleManifest.cases[0]!.caseId}-exit-`));
    assert.deepEqual(firstEntryExits.map((candidate) => candidate.horizonKey), ["b100", "b150"]);
    assert.equal(firstEntryExits[0]!.tokenAmountRaw, "1000");
    assert.equal(firstEntryExits[0]!.feeTier, 10_000);
  } finally {
    fixture.cleanup();
  }
});

test("rejects non-exact preregistration and immutable source binding mismatches", async (t) => {
  await t.test("non-exact preregistration bytes", () => {
    const fixture = createFixture();
    try {
      writeFileSync(fixture.preregistrationPath, `${readFileSync(fixture.preregistrationPath, "utf8")}\n`, "utf8");
      mutateBase(fixture, (base) => {
        sourceGroup(base, "formalConfiguration").sha256 = sha256(readFileSync(fixture.preregistrationPath));
      });
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /not the exact frozen searcher-established-attention/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("preregistration binding", () => {
    const fixture = createFixture();
    try {
      mutateBase(fixture, (base) => { sourceGroup(base, "formalConfiguration").sha256 = "a".repeat(64); });
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /sources\.formalConfiguration\.sha256 must equal/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("frozen model binding", () => {
    const fixture = createFixture();
    try {
      mutateBase(fixture, (base) => { sourceGroup(base, "frozenModel").sha256 = "b".repeat(64); });
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /sources\.frozenModel\.sha256 must equal/u,
      );
    } finally {
      fixture.cleanup();
    }
  });
});

test("rejects gate, chronology, token reuse, and forbidden inference fields", async (t) => {
  const mutations: readonly Mutation[] = [
    {
      name: "gate predicate mismatch",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.gatePredicates.passesAll = false; });
      },
      expected: /gatePredicates\.passesAll/u,
    },
    {
      name: "control passes every gate",
      mutate(fixture) {
        mutateBase(fixture, (base) => {
          base.cases[1]!.causalFeatures.distinctPriorRecipients = 9;
          base.cases[1]!.gatePredicates.distinctPriorRecipientsAtLeast9 = true;
          base.cases[1]!.gatePredicates.passesAll = true;
        });
      },
      expected: /Role\/gate mismatch/u,
    },
    {
      name: "token reuse",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[2]!.tokenAddress = base.cases[0]!.tokenAddress; });
      },
      expected: /Token reuse is forbidden/u,
    },
    {
      name: "non-ascending chronology",
      mutate(fixture) {
        mutateBase(fixture, (base) => {
          const first = base.cases.splice(0, 2);
          base.cases.push(...first);
        });
      },
      expected: /strictly ascending chronological order/u,
    },
    {
      name: "outcome field",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.outcomeReturnBps = 1; });
      },
      expected: /outcomeReturnBps is forbidden/u,
    },
    {
      name: "actor field",
      mutate(fixture) {
        mutateBase(fixture, (base) => { base.cases[0]!.actorAddress = address(99); });
      },
      expected: /actorAddress is forbidden/u,
    },
  ];
  for (const candidate of mutations) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherEstablishedAttentionOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("rejects pool-registry and frozen exit-plan mismatches", async (t) => {
  await t.test("pool creation identity", () => {
    const fixture = createFixture();
    try {
      const registry = readJson<any[]>(fixture.registryPath);
      registry[0]!.createdBlock += 1;
      writeJson(fixture.registryPath, registry);
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /Frozen pool creation block mismatch/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("pool token identity", () => {
    const fixture = createFixture();
    try {
      const registry = readJson<any[]>(fixture.registryPath);
      registry[0]!.token1 = address(999);
      writeJson(fixture.registryPath, registry);
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /Frozen pool token pair mismatch/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("missing B150", () => {
    const fixture = createFixture();
    try {
      const plan = readJson<MutablePlan>(fixture.planPath);
      plan.cases.splice(1, 1);
      writeJson(fixture.planPath, plan);
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /exactly B100 and B150/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  await t.test("shifted B150", () => {
    const fixture = createFixture();
    try {
      const plan = readJson<MutablePlan>(fixture.planPath);
      plan.cases[1]!.exitBlockNumber += 1;
      writeJson(fixture.planPath, plan);
      assert.throws(
        () => buildSearcherEstablishedAttentionOracleCases(fixture.input),
        /identity or horizon mismatch/u,
      );
    } finally {
      fixture.cleanup();
    }
  });
});

test("preserves source bytes and rejects source/output path aliases", () => {
  const fixture = createFixture();
  try {
    const sources = sourcePaths(fixture);
    const before = sources.map((path) => readFileSync(path));
    buildSearcherEstablishedAttentionOracleCases(fixture.input);
    assert.deepEqual(sources.map((path) => readFileSync(path)), before);

    assert.throws(() => buildSearcherEstablishedAttentionOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.basePath,
    }), /may not overwrite or alias source artifacts/u);
    assert.throws(() => buildSearcherEstablishedAttentionOracleCases({
      ...fixture.input,
      attributionSidecarOutputPath: fixture.oraclePath,
    }), /outputs must be distinct artifacts/u);

    const sourceAlias = join(fixture.root, "base-alias.json");
    symlinkSync(fixture.basePath, sourceAlias);
    assert.throws(() => buildSearcherEstablishedAttentionOracleCases({
      ...fixture.input,
      selectorExitPlanPath: sourceAlias,
    }), /source artifacts may not alias/u);
    assert.deepEqual(sources.map((path) => readFileSync(path)), before);
  } finally {
    fixture.cleanup();
  }
});

interface Fixture {
  readonly root: string;
  readonly basePath: string;
  readonly planPath: string;
  readonly preregistrationPath: string;
  readonly registryPath: string;
  readonly oraclePath: string;
  readonly attributionPath: string;
  readonly outputPlanPath: string;
  readonly input: BuildSearcherEstablishedAttentionOracleCasesInput;
  cleanup(): void;
}

interface MutableBase {
  sources: Record<string, Record<string, any>>;
  cases: Array<Record<string, any>>;
}

interface MutablePlan {
  cases: Array<Record<string, any>>;
}

interface Mutation {
  readonly name: string;
  readonly mutate: (fixture: Fixture) => void;
  readonly expected: RegExp;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "established-attention-oracle-adapter-"));
  const basePath = join(root, "selection.json");
  const planPath = join(root, "selector-exit-plan.json");
  const preregistrationPath = join(root, "preregistration.json");
  const registryPath = join(root, "pools.json");
  const oraclePath = join(root, "oracle.json");
  const attributionPath = join(root, "attribution.json");
  const outputPlanPath = join(root, "validated-exit-plan.json");
  copyFileSync(resolve("config/searcher-established-attention-evaluation-v3.json"), preregistrationPath);
  assert.equal(sha256(readFileSync(preregistrationPath)), PREREGISTRATION_SHA256);
  const cases = baseCases();
  writeJson(registryPath, poolRegistry(cases));
  writeJson(basePath, baseManifest(cases));
  writeJson(planPath, selectorExitPlan(cases));
  return {
    root,
    basePath,
    planPath,
    preregistrationPath,
    registryPath,
    oraclePath,
    attributionPath,
    outputPlanPath,
    input: {
      baseManifestPath: basePath,
      selectorExitPlanPath: planPath,
      preregistrationPath,
      poolRegistryPath: registryPath,
      oracleManifestOutputPath: oraclePath,
      attributionSidecarOutputPath: attributionPath,
      selectorExitPlanOutputPath: outputPlanPath,
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function baseCases(): Array<Record<string, any>> {
  const cases: Array<Record<string, any>> = [];
  for (let pairIndex = 0; pairIndex < 2; pairIndex += 1) {
    const decisionBlock = FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK + pairIndex * 100;
    cases.push(
      replayCase(decisionBlock, "selected", pairIndex * 2 + 1, pairIndex * 2 + 1, pairIndex % 2 === 0 ? "v3" : "v2", true),
      replayCase(decisionBlock, "control", pairIndex * 2 + 2, pairIndex * 2 + 2, pairIndex % 2 === 0 ? "v2" : "v3", false),
    );
  }
  return cases;
}

function baseManifest(cases: Array<Record<string, any>>) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    evaluation: {
      firstPermittedDecisionBlock: FIRST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
      lastAvailableDecisionBlock: LAST_ESTABLISHED_ATTENTION_DECISION_BLOCK,
      maximumPairs: MAXIMUM_ESTABLISHED_ATTENTION_PAIRS,
    },
    fixedQuoteNotionalRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
    quoteAddress: QUOTE_TOKENS.weth,
    sources: {
      formalConfiguration: {
        sha256: PREREGISTRATION_SHA256,
        schemaVersion: 1,
      },
      exogenousEpochs: {
        sqliteSha256: EXOGENOUS_SHA256,
        walSha256: null,
        fullSnapshotSha256: "a".repeat(64),
        buildMetadataSha256: "b".repeat(64),
        reportSha256: "c".repeat(64),
        buildSchemaVersion: 1,
      },
      frozenModel: {
        sha256: FROZEN_MODEL_SHA256,
        schemaVersion: 1,
        modelKind: "event_balanced_linear_conditional_choice_softmax",
      },
      v1CohortQuarantine: {
        sha256: "d".repeat(64),
        schemaVersion: 1,
        pairCount: 200,
        tokenCount: 400,
      },
      v2CohortQuarantine: {
        sha256: "e".repeat(64),
        schemaVersion: 1,
        pairCount: 150,
        tokenCount: 300,
        latestDecisionBlock: 6_790_392,
      },
      combinedPriorCohortTokenCount: 700,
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
  const pairId = `established-attention-${createHash("sha256").update(epochId).digest("hex").slice(0, 20)}`;
  const priorBuys = 7;
  const priorSells = 3;
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    role,
    evaluationKind: "established_attention_exogenous_replay",
    epochId,
    decisionBlock,
    entryBlockNumber: decisionBlock,
    originalModelRank: role === "selected" ? 2 : 1,
    modelScore: role === "selected" ? 9 : 10,
    ammVersion,
    poolAddress: address(10_000 + poolOrdinal),
    tokenAddress: address(tokenOrdinal),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: ESTABLISHED_ATTENTION_FIXED_AMOUNT_IN_RAW,
    causalFeatures: {
      cutoffBlock: decisionBlock - 1,
      poolAgeBlocks: 150,
      priorSwaps: 10,
      priorBuys,
      priorSells,
      distinctPriorRecipients: passes ? 9 : 8,
      buyShareBps: 7_000,
      lastSwapBlock: decisionBlock - 2,
      recencyBlocks: 2,
    },
    gatePredicates: {
      poolAgeBlocksAtLeast102: true,
      recencyBlocksAtMost3: true,
      priorSwapsAtLeast10: true,
      distinctPriorRecipientsAtLeast9: passes,
      buyShareBpsAtLeast6703: true,
      passesAll: passes,
    },
  };
}

function poolRegistry(cases: Array<Record<string, any>>) {
  return cases.map((candidate, index) => ({
    address: candidate.poolAddress,
    ammVersion: candidate.ammVersion,
    token0: index % 2 === 0 ? candidate.tokenAddress : candidate.quoteAddress,
    token1: index % 2 === 0 ? candidate.quoteAddress : candidate.tokenAddress,
    feeBps: candidate.ammVersion === "v3" ? 100 : 30,
    createdBlock: candidate.decisionBlock - candidate.causalFeatures.poolAgeBlocks,
    createdTxHash: hash(index + 1),
    source: "factory_log",
  }));
}

function selectorExitPlan(cases: Array<Record<string, any>>) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    horizons: [
      { key: "b100", delayBlocks: 100, promotionEligible: true },
      { key: "b150", delayBlocks: 150, promotionEligible: false },
    ],
    cases: cases.flatMap((candidate) => ([100, 150] as const).map((delay) => {
      const horizonKey = `b${delay}`;
      return {
        planCaseId: `${candidate.caseId}-${horizonKey}`,
        entryCaseId: candidate.caseId,
        pairId: candidate.pairId,
        role: candidate.role,
        horizon: horizonKey,
        delayBlocks: delay,
        entryBlockNumber: candidate.decisionBlock,
        exitBlockNumber: candidate.decisionBlock + delay,
        ammVersion: candidate.ammVersion,
        poolAddress: candidate.poolAddress,
        tokenAddress: candidate.tokenAddress,
        quoteAddress: candidate.quoteAddress,
        tokenAmountRawSource: "corresponding_entry_replay.tokenReceivedRaw",
      };
    })),
  };
}

function mutateBase(fixture: Fixture, mutate: (base: MutableBase) => void): void {
  const base = readJson<MutableBase>(fixture.basePath);
  mutate(base);
  writeJson(fixture.basePath, base);
}

function sourceGroup(base: MutableBase, key: string): Record<string, any> {
  return base.sources[key]!;
}

function sourcePaths(fixture: Fixture): readonly string[] {
  return [fixture.basePath, fixture.planPath, fixture.preregistrationPath, fixture.registryPath];
}

function outputPaths(fixture: Fixture): readonly string[] {
  return [fixture.oraclePath, fixture.attributionPath, fixture.outputPlanPath];
}

function assertOutcomeFree(value: unknown): void {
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

function readJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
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
