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
import {
  buildSearcherRepeatConfirmationOracleCases,
  REPEAT_CONFIRMATION_CONFIGURATION_SHA256,
  REPEAT_CONFIRMATION_EXPECTED_PAIRS,
  type BuildRepeatConfirmationOracleCasesInput,
} from "../src/research/build-searcher-repeat-confirmation-oracle-cases.js";
import { buildSearcherOracleExits } from "../src/research/build-searcher-oracle-exits.js";
import {
  REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
  REPEAT_CONFIRMATION_FIRST_BLOCK,
} from "../src/research/select-searcher-repeat-confirmation-development.js";

const GENERATED_AT = 1_784_027_979_168;
const CONFIGURATION_GENERATED_AT = 1_784_027_600_000;
const MODEL_SHA256 = "3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7";

test("builds the frozen 31-pair mixed-AMM development replay and downstream B150 exits", () => {
  const fixture = createFixture();
  try {
    const before = sourcePaths(fixture).map((path) => readFileSync(path));
    const built = buildSearcherRepeatConfirmationOracleCases(fixture.input);
    assert.equal(built.oracleManifest.cases.length, REPEAT_CONFIRMATION_EXPECTED_PAIRS * 2);
    assert.equal(built.attributionSidecar.pairCount, REPEAT_CONFIRMATION_EXPECTED_PAIRS);
    assert.equal(built.exitPlan.cases.length, REPEAT_CONFIRMATION_EXPECTED_PAIRS * 2);
    assert.equal(built.attributionSidecar.developmentOnly, true);
    assert.equal(built.attributionSidecar.promotionEligible, false);
    assert.equal(built.attributionSidecar.source.configurationSha256, REPEAT_CONFIRMATION_CONFIGURATION_SHA256);

    const selected = built.oracleManifest.cases[0]!;
    const control = built.oracleManifest.cases[1]!;
    assert.equal(selected.ammVersion, "v3");
    assert.equal(selected.feeTier, 10_000);
    assert.equal(selected.amountInRaw, REPEAT_CONFIRMATION_AMOUNT_IN_RAW);
    assert.equal(control.ammVersion, "v2");
    assert.equal(control.feeTier, undefined);
    assert.equal(built.attributionSidecar.cases[selected.caseId]!.role, "selected");
    assert.equal(built.attributionSidecar.cases[control.caseId]!.role, "skipped_control");
    assert.deepEqual(built.attributionSidecar.cases[selected.caseId]!.confirmationEvidence.blocks.at(-1), selected.blockNumber);
    assert.equal(built.exitPlan.cases[0]!.exitBlockNumber, selected.blockNumber + 150);
    assert.equal(built.exitPlan.cases[0]!.feeTier, null);
    assertOutcomeFree(built.attributionSidecar);

    const entryReportPath = join(fixture.root, "entry-report.json");
    writeJson(entryReportPath, {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: GENERATED_AT,
      sourceManifestSha256: manifestCasesSha256(built.oracleManifest.cases),
      results: built.oracleManifest.cases.map((input, index) => ({
        input,
        status: "complete",
        tokenReceivedRaw: String(10_000 + index),
      })),
    });
    const exits = buildSearcherOracleExits({
      entryManifestPath: fixture.oraclePath,
      entryReportPath,
      attributionSidecarPath: fixture.attributionPath,
      selectorExitPlanPath: fixture.exitPlanPath,
      entryBlockOffset: 1,
    });
    assert.equal(exits.summary.sourcePairs, REPEAT_CONFIRMATION_EXPECTED_PAIRS);
    assert.equal(exits.exitManifest.cases.length, REPEAT_CONFIRMATION_EXPECTED_PAIRS * 2);
    assert.equal(exits.exitManifest.cases[0]!.horizonKey, "b150");
    assert.equal(exits.exitManifest.cases.find((candidate) => candidate.caseId === `${selected.caseId}-exit-b150`)!.feeTier, 10_000);

    const outputBytes = outputPaths(fixture).map((path) => readFileSync(path));
    assert.deepEqual(buildSearcherRepeatConfirmationOracleCases(fixture.input), built);
    assert.deepEqual(outputPaths(fixture).map((path) => readFileSync(path)), outputBytes);
    assert.deepEqual(sourcePaths(fixture).map((path) => readFileSync(path)), before);
  } finally {
    fixture.cleanup();
  }
});

test("rejects noncausal or altered frozen cohort content", async (t) => {
  const mutations: readonly Mutation[] = [
    {
      name: "same-block feature cutoff",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[0]!.causalFeatures.cutoffBlock += 1; }); },
      expected: /causalFeatures\.cutoffBlock must equal/u,
    },
    {
      name: "confirmation does not end at entry",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[0]!.confirmationBlocks[4] -= 10; }); },
      expected: /strictly ascending|confirmationBlocks\[last\]/u,
    },
    {
      name: "selected gate arithmetic mismatch",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[0]!.gatePredicates.passesAll = false; }); },
      expected: /gatePredicates\.passesAll must equal/u,
    },
    {
      name: "control passes gate",
      mutate(fixture) {
        mutateSelection(fixture, (selection) => {
          selection.cases[1]!.causalFeatures.distinctPriorRecipients = 9;
          selection.cases[1]!.gatePredicates.distinctPriorRecipientsAtLeast9 = true;
          selection.cases[1]!.gatePredicates.passesAll = true;
        });
      },
      expected: /gatePredicates\.passesAll must equal false/u,
    },
    {
      name: "token reuse",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[2]!.tokenAddress = selection.cases[0]!.tokenAddress; }); },
      expected: /pair at block|Token reuse is forbidden/u,
    },
    {
      name: "outcome leakage field",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[0]!.outcomeReturnBps = 1; }); },
      expected: /outcomeReturnBps is forbidden/u,
    },
    {
      name: "actor leakage field",
      mutate(fixture) { mutateSelection(fixture, (selection) => { selection.cases[0]!.actorAddress = address(999_999); }); },
      expected: /actorAddress is forbidden/u,
    },
  ];
  for (const candidate of mutations) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherRepeatConfirmationOracleCases(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

test("rejects registry mismatches and source/output aliases without modifying sources", async (t) => {
  await t.test("missing registry pool", () => {
    const fixture = createFixture();
    try {
      const registry = readJson<any[]>(fixture.registryPath);
      registry.shift();
      writeJson(fixture.registryPath, registry);
      assert.throws(() => buildSearcherRepeatConfirmationOracleCases(fixture.input), /Pool registry is missing/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("wrong registry creation block", () => {
    const fixture = createFixture();
    try {
      const registry = readJson<any[]>(fixture.registryPath);
      registry[0]!.createdBlock += 1;
      writeJson(fixture.registryPath, registry);
      assert.throws(() => buildSearcherRepeatConfirmationOracleCases(fixture.input), /creation block mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("source and output aliases", () => {
    const fixture = createFixture();
    try {
      const before = sourcePaths(fixture).map((path) => readFileSync(path));
      assert.throws(() => buildSearcherRepeatConfirmationOracleCases({
        ...fixture.input,
        oracleManifestOutputPath: fixture.selectionPath,
      }), /may not overwrite or alias source artifacts/u);
      const alias = join(fixture.root, "selection-alias.json");
      symlinkSync(fixture.selectionPath, alias);
      assert.throws(() => buildSearcherRepeatConfirmationOracleCases({
        ...fixture.input,
        configurationPath: alias,
      }), /source artifacts may not alias/u);
      assert.deepEqual(sourcePaths(fixture).map((path) => readFileSync(path)), before);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly selectionPath: string;
  readonly configurationPath: string;
  readonly registryPath: string;
  readonly oraclePath: string;
  readonly attributionPath: string;
  readonly exitPlanPath: string;
  readonly input: BuildRepeatConfirmationOracleCasesInput;
  cleanup(): void;
}

interface MutableSelection {
  cases: Array<Record<string, any>>;
}

interface Mutation {
  readonly name: string;
  readonly mutate: (fixture: Fixture) => void;
  readonly expected: RegExp;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "repeat-confirmation-oracle-adapter-"));
  const selectionPath = join(root, "selection.json");
  const configurationPath = join(root, "configuration.json");
  const registryPath = join(root, "pools.json");
  const oraclePath = join(root, "entry.json");
  const attributionPath = join(root, "attribution.json");
  const exitPlanPath = join(root, "exit-plan.json");
  copyFileSync(resolve("config/searcher-repeat-confirmation-development-v1.json"), configurationPath);
  assert.equal(sha256(readFileSync(configurationPath)), REPEAT_CONFIRMATION_CONFIGURATION_SHA256);
  const cases = replayCases();
  writeJson(selectionPath, selectionManifest(cases));
  writeJson(registryPath, poolRegistry(cases));
  return {
    root,
    selectionPath,
    configurationPath,
    registryPath,
    oraclePath,
    attributionPath,
    exitPlanPath,
    input: {
      selectionManifestPath: selectionPath,
      configurationPath,
      poolRegistryPath: registryPath,
      oracleManifestOutputPath: oraclePath,
      attributionSidecarOutputPath: attributionPath,
      exitPlanOutputPath: exitPlanPath,
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function replayCases(): Array<Record<string, any>> {
  const cases: Array<Record<string, any>> = [];
  for (let pairIndex = 0; pairIndex < REPEAT_CONFIRMATION_EXPECTED_PAIRS; pairIndex += 1) {
    const decisionBlock = REPEAT_CONFIRMATION_FIRST_BLOCK + 2_480 + pairIndex * 100;
    const selectedToken = address(pairIndex * 2 + 1);
    const controlToken = address(pairIndex * 2 + 2);
    const pairId = `repeat-confirmation-${createHash("sha256").update(
      `${decisionBlock}:${selectedToken.toLowerCase()}:${controlToken.toLowerCase()}`,
    ).digest("hex").slice(0, 20)}`;
    cases.push(
      replayCase(pairId, decisionBlock, "selected", selectedToken, address(10_000 + pairIndex * 2), pairIndex % 2 === 0 ? "v3" : "v2"),
      replayCase(pairId, decisionBlock, "control", controlToken, address(10_001 + pairIndex * 2), pairIndex % 2 === 0 ? "v2" : "v3"),
    );
  }
  return cases;
}

function replayCase(
  pairId: string,
  decisionBlock: number,
  role: "selected" | "control",
  tokenAddress: string,
  poolAddress: string,
  ammVersion: "v2" | "v3",
) {
  const selected = role === "selected";
  return {
    caseId: `${pairId}-${role}`,
    pairId,
    evaluationKind: "repeat_confirmation_development_replay",
    decisionBlock,
    entryBlockNumber: decisionBlock,
    exitBlockNumber: decisionBlock + 150,
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    role,
    modelRank: selected ? 1 : 2,
    modelScore: selected ? 10 : 9,
    confirmationBlocks: selected ? [decisionBlock - 40, decisionBlock - 30, decisionBlock - 20, decisionBlock - 10, decisionBlock] : [],
    confirmationCount: selected ? 5 : 0,
    ammVersion,
    poolAddress,
    tokenAddress,
    causalFeatures: {
      cutoffBlock: decisionBlock - 1,
      poolAgeBlocks: 150,
      priorSwaps: 10,
      priorBuys: 7,
      priorSells: 3,
      distinctPriorRecipients: selected ? 9 : 8,
      lastSwapBlock: decisionBlock - 2,
      buyShareBps: 7_000,
      recencyBlocks: 2,
    },
    gatePredicates: {
      poolAgeBlocksAtLeast102: true,
      recencyBlocksAtMost3: true,
      priorSwapsAtLeast10: true,
      distinctPriorRecipientsAtLeast9: selected,
      buyShareBpsAtLeast6703: true,
      passesAll: selected,
    },
  };
}

function selectionManifest(cases: Array<Record<string, any>>) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: GENERATED_AT,
    developmentOnly: true,
    promotionEligible: false,
    fixedQuoteNotionalRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
    quoteAddress: QUOTE_TOKENS.weth,
    configuration: {
      firstObservationBlock: 6_790_902,
      lastObservationBlock: 7_007_392,
      cadenceBlocks: 10,
      trailingFeatureWindowBlocks: 600,
      confirmationWindowBlocks: 50,
      requiredConfirmations: 5,
      exitDelayBlocks: 150,
    },
    sources: {
      configurationPath: "/frozen/config.json",
      configurationSha256: REPEAT_CONFIRMATION_CONFIGURATION_SHA256,
      configurationGeneratedAt: CONFIGURATION_GENERATED_AT,
      modelPath: "/frozen/model.json",
      modelSha256: MODEL_SHA256,
      modelKind: "event_balanced_linear_conditional_choice_softmax",
      activityDatabasePath: "/frozen/activity.sqlite",
      activityDatabaseSha256: "a".repeat(64),
      activityDatabaseIdentity: "stable",
      quarantineManifests: [],
      sourceStability: "file_identity_before_after",
    },
    cases,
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
    createdTxHash: `0x${String(index + 1).padStart(64, "0")}`,
    source: "factory_log",
  }));
}

function mutateSelection(fixture: Fixture, mutate: (selection: MutableSelection) => void): void {
  const selection = readJson<MutableSelection>(fixture.selectionPath);
  mutate(selection);
  writeJson(fixture.selectionPath, selection);
}

function sourcePaths(fixture: Fixture): readonly string[] {
  return [fixture.selectionPath, fixture.configurationPath, fixture.registryPath];
}

function outputPaths(fixture: Fixture): readonly string[] {
  return [fixture.oraclePath, fixture.attributionPath, fixture.exitPlanPath];
}

function assertOutcomeFree(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) { candidate.forEach(visit); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase();
      assert.equal(normalized.includes("actor"), false, `forbidden actor key ${key}`);
      assert.equal(normalized.includes("wallet"), false, `forbidden wallet key ${key}`);
      assert.equal(normalized.includes("outcome"), false, `forbidden outcome key ${key}`);
      assert.equal(normalized.includes("return"), false, `forbidden return key ${key}`);
      assert.equal(normalized.includes("pnl"), false, `forbidden pnl key ${key}`);
      visit(nested);
    }
  };
  visit(value);
}

function readJson<T>(path: string): T {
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
