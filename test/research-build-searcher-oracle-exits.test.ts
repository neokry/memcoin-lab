import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleExitManifest, parseOracleManifest, type OracleCase } from "../src/oracle/types.js";
import {
  buildSearcherOracleExits,
  type BuildSearcherOracleExitsInput,
} from "../src/research/build-searcher-oracle-exits.js";

test("builds deterministic whole-pair exits at original choice block plus horizon", () => {
  const fixture = createFixture();
  try {
    const first = buildSearcherOracleExits(fixture.input);
    assert.deepEqual(parseOracleExitManifest(first.exitManifest), first.exitManifest);
    assert.deepEqual(first.summary, {
      sourcePairs: 2,
      emittedPairs: 1,
      skippedPairs: 1,
      emittedCases: 4,
    });
    assert.deepEqual(first.exitManifest.cases.map((candidate) => ({
      caseId: candidate.caseId,
      entryBlockNumber: candidate.entryBlockNumber,
      exitBlockNumber: candidate.exitBlockNumber,
      tokenAmountRaw: candidate.tokenAmountRaw,
      feeTier: candidate.feeTier,
    })), [
      { caseId: "pair-a-selected-exit-b10", entryBlockNumber: 99, exitBlockNumber: 110, tokenAmountRaw: "1001", feeTier: 10_000 },
      { caseId: "pair-a-selected-exit-b50", entryBlockNumber: 99, exitBlockNumber: 150, tokenAmountRaw: "1001", feeTier: 10_000 },
      { caseId: "pair-a-control-1-exit-b10", entryBlockNumber: 99, exitBlockNumber: 110, tokenAmountRaw: "2002", feeTier: undefined },
      { caseId: "pair-a-control-1-exit-b50", entryBlockNumber: 99, exitBlockNumber: 150, tokenAmountRaw: "2002", feeTier: undefined },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputPath, "utf8")), first.exitManifest);

    reverseFixtureSources(fixture);
    const second = buildSearcherOracleExits(fixture.input);
    assert.deepEqual(second, first);
  } finally {
    fixture.cleanup();
  }
});

test("accepts delayed entries at causal cutoff plus one without shifting frozen exits", () => {
  const fixture = createFixture();
  try {
    shiftEntryManifest(fixture, 1);
    const built = buildSearcherOracleExits({
      ...fixture.input,
      entryBlockOffset: 1,
    });
    assert.deepEqual(built.exitManifest.cases.map((candidate) => ({
      entryBlockNumber: candidate.entryBlockNumber,
      exitBlockNumber: candidate.exitBlockNumber,
    })), [
      { entryBlockNumber: 100, exitBlockNumber: 110 },
      { entryBlockNumber: 100, exitBlockNumber: 150 },
      { entryBlockNumber: 100, exitBlockNumber: 110 },
      { entryBlockNumber: 100, exitBlockNumber: 150 },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("accepts immediate entries at causal cutoff with an explicit offset contract", () => {
  const fixture = createFixture();
  try {
    shiftPlanEntryBlocks(fixture, -1);
    const built = buildSearcherOracleExits({
      ...fixture.input,
      entryBlockOffset: 0,
    });
    assert.ok(built.exitManifest.cases.every((candidate) => candidate.entryBlockNumber === 99));
    assert.deepEqual(
      built.exitManifest.cases.map((candidate) => candidate.exitBlockNumber),
      [110, 150, 110, 150],
    );
  } finally {
    fixture.cleanup();
  }
});

test("rejects an entry manifest that does not match its explicit block offset", () => {
  const fixture = createFixture();
  try {
    assert.throws(
      () => buildSearcherOracleExits({ ...fixture.input, entryBlockOffset: 1 }),
      /frozen causal-cutoff offset/u,
    );
  } finally {
    fixture.cleanup();
  }
});

test("fails closed for a pair unless selected and every control have complete positive entries", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.reportPath);
    const selected = report.results.find((row: EntryResult) => row.input.caseId === "pair-a-selected");
    selected.status = "buy_reverted";
    selected.tokenReceivedRaw = null;
    writeJson(fixture.reportPath, report);
    assert.throws(
      () => buildSearcherOracleExits(fixture.input),
      /No whole selected\/control pair has complete positive entry results/u,
    );
  } finally {
    fixture.cleanup();
  }
});

test("optionally emits exits for successful entries from partial pairs", () => {
  const fixture = createFixture();
  try {
    const built = buildSearcherOracleExits({
      ...fixture.input,
      allowPartialEntryPairs: true,
    });
    assert.deepEqual(built.summary, {
      sourcePairs: 2,
      emittedPairs: 2,
      skippedPairs: 0,
      emittedCases: 6,
      sourceEntries: 4,
      emittedEntries: 3,
      fullyEmittedPairs: 1,
      partiallyEmittedPairs: 1,
    });
    assert.deepEqual(built.exitManifest.cases.map((candidate) => candidate.caseId), [
      "pair-a-selected-exit-b10",
      "pair-a-selected-exit-b50",
      "pair-a-control-1-exit-b10",
      "pair-a-control-1-exit-b50",
      "pair-b-selected-exit-b10",
      "pair-b-selected-exit-b50",
    ]);
    assert.ok(built.exitManifest.cases.every((candidate) => !candidate.caseId.includes("pair-b-control")));
  } finally {
    fixture.cleanup();
  }
});

test("preserves an exact token acquisition when only the immediate diagnostic sell failed", () => {
  const fixture = createFixture();
  try {
    const report = readJson(fixture.reportPath);
    const control = report.results.find((row: EntryResult) => row.input.caseId === "pair-b-control-1");
    control.tokenReceivedRaw = "4004";
    writeJson(fixture.reportPath, report);
    const built = buildSearcherOracleExits(fixture.input);
    assert.equal(built.summary.emittedPairs, 2);
    assert.equal(built.exitManifest.cases.find((row) => row.caseId === "pair-b-control-1-exit-b10")!.tokenAmountRaw, "4004");
  } finally {
    fixture.cleanup();
  }
});

test("validates entry case, pair, original-block, and horizon mappings", async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly mutate: (fixture: Fixture) => void;
    readonly expected: RegExp;
  }[] = [
    {
      name: "attribution case set",
      mutate(fixture) {
        const attribution = readJson(fixture.attributionPath);
        delete attribution.cases["pair-a-control-1"];
        writeJson(fixture.attributionPath, attribution);
      },
      expected: /identical case sets/u,
    },
    {
      name: "plan case id",
      mutate(fixture) {
        mutatePlan(fixture, "pair-a-selected", "b10", (row) => { row.caseId = "wrong"; });
      },
      expected: /caseId mismatch/u,
    },
    {
      name: "plan pair id",
      mutate(fixture) {
        mutatePlan(fixture, "pair-a-selected", "b10", (row) => { row.pairId = "other-pair"; });
      },
      expected: /identity mismatch/u,
    },
    {
      name: "original choice block",
      mutate(fixture) {
        mutatePlan(fixture, "pair-a-selected", "b10", (row) => {
          row.entryBlockNumber = 99;
          row.exitBlockNumber = 109;
        });
      },
      expected: /frozen entry-block contract/u,
    },
    {
      name: "global horizon delay",
      mutate(fixture) {
        mutatePlan(fixture, "pair-b-control-1", "b10", (row) => { row.exitBlockNumber = 211; });
      },
      expected: /inconsistent block delays/u,
    },
    {
      name: "per-entry horizon grid",
      mutate(fixture) {
        const plan = readJson(fixture.planPath);
        plan.cases = plan.cases.filter((row: PlanRow) => !(
          row.entryCaseId === "pair-a-control-1" && row.horizonKey === "b50"
        ));
        writeJson(fixture.planPath, plan);
      },
      expected: /horizon grid mismatch/u,
    },
  ];

  for (const candidate of cases) {
    await t.test(candidate.name, () => {
      const fixture = createFixture();
      try {
        candidate.mutate(fixture);
        assert.throws(() => buildSearcherOracleExits(fixture.input), candidate.expected);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

interface Fixture {
  readonly manifestPath: string;
  readonly reportPath: string;
  readonly attributionPath: string;
  readonly planPath: string;
  readonly outputPath: string;
  readonly input: BuildSearcherOracleExitsInput;
  cleanup(): void;
}

interface EntryResult {
  input: OracleCase;
  status: string;
  tokenReceivedRaw: string | null;
}

interface PlanRow {
  caseId: string;
  entryCaseId: string;
  pairId: string;
  role: "selected" | "skipped_control";
  chronologySplit: "evaluation";
  ammVersion: "v2" | "v3";
  entryBlockNumber: number;
  exitBlockNumber: number;
  poolAddress: string;
  tokenAddress: string;
  quoteAddress: string;
  feeTier: null;
  horizonKey: string;
  tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw";
  executabilityStatus: "unresolved_until_entry_and_exit_exact_replay";
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-oracle-exits-"));
  const manifestPath = join(root, "pilot-entry.json");
  const reportPath = join(root, "pilot-entry-report.json");
  const attributionPath = join(root, "pilot-attribution.json");
  const planPath = join(root, "selector-exit-plan.json");
  const outputPath = join(root, "oracle-exits.json");
  const definitions = [
    entryDefinition("pair-b", "skipped_control", 1, 199, "v2", 4),
    entryDefinition("pair-a", "skipped_control", 1, 99, "v2", 2),
    entryDefinition("pair-a", "selected", null, 99, "v3", 1),
    entryDefinition("pair-b", "selected", null, 199, "v2", 3),
  ];
  const manifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    cases: definitions.map((definition) => definition.entry),
  });
  writeJson(manifestPath, manifest);
  writeEntryReport(reportPath, manifest.cases, {
    "pair-a-selected": ["complete", "1001"],
    "pair-a-control-1": ["complete", "2002"],
    "pair-b-selected": ["complete", "3003"],
    "pair-b-control-1": ["sell_reverted", null],
  });
  writeJson(attributionPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    cases: Object.fromEntries(definitions.map((definition) => [definition.entry.caseId, definition.attribution])),
  });
  writeJson(planPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    cases: definitions.flatMap((definition) => [
      planCase(definition, "b50", 50),
      planCase(definition, "b10", 10),
    ]).reverse(),
  });
  return {
    manifestPath,
    reportPath,
    attributionPath,
    planPath,
    outputPath,
    input: {
      entryManifestPath: manifestPath,
      entryReportPath: reportPath,
      attributionSidecarPath: attributionPath,
      selectorExitPlanPath: planPath,
      exitManifestOutputPath: outputPath,
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function entryDefinition(
  pairId: string,
  role: "selected" | "skipped_control",
  controlOrdinal: number | null,
  cutoffBlock: number,
  ammVersion: "v2" | "v3",
  addressOrdinal: number,
) {
  const suffix = role === "selected" ? "selected" : `control-${controlOrdinal}`;
  const caseId = `${pairId}-${suffix}`;
  const poolAddress = address(addressOrdinal * 10 + 1);
  const tokenAddress = address(addressOrdinal * 10 + 2);
  const entry: OracleCase = {
    caseId,
    ammVersion,
    blockNumber: cutoffBlock,
    poolAddress,
    tokenAddress,
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "10000000000000000",
    ...(ammVersion === "v3" ? { feeTier: 10_000 } : {}),
  };
  return {
    entry,
    attribution: {
      pairId,
      choiceEventId: `${pairId}-choice`,
      role,
      controlOrdinal,
      chronologySplit: "evaluation",
      causalFeatures: { cutoffBlock },
    },
  } as const;
}

function planCase(
  definition: ReturnType<typeof entryDefinition>,
  horizonKey: string,
  delayBlocks: number,
): PlanRow {
  const originalChoiceBlock = definition.entry.blockNumber + 1;
  return {
    caseId: `${definition.entry.caseId}-exit-${horizonKey}`,
    entryCaseId: definition.entry.caseId,
    pairId: definition.attribution.pairId,
    role: definition.attribution.role,
    chronologySplit: "evaluation",
    ammVersion: definition.entry.ammVersion,
    entryBlockNumber: originalChoiceBlock,
    exitBlockNumber: originalChoiceBlock + delayBlocks,
    poolAddress: definition.entry.poolAddress,
    tokenAddress: definition.entry.tokenAddress,
    quoteAddress: definition.entry.quoteAddress,
    feeTier: null,
    horizonKey,
    tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw",
    executabilityStatus: "unresolved_until_entry_and_exit_exact_replay",
  };
}

function writeEntryReport(
  path: string,
  cases: readonly OracleCase[],
  outcomes: Readonly<Record<string, readonly [string, string | null]>>,
): void {
  writeJson(path, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 999_999,
    sourceManifestSha256: manifestCasesSha256(cases),
    methodology: "fixture",
    results: cases.slice().reverse().map((input) => ({
      input,
      status: outcomes[input.caseId]![0],
      tokenReceivedRaw: outcomes[input.caseId]![1],
    })),
    summary: {},
  });
}

function reverseFixtureSources(fixture: Fixture): void {
  const manifest = readJson(fixture.manifestPath);
  manifest.cases.reverse();
  writeJson(fixture.manifestPath, manifest);
  const attribution = readJson(fixture.attributionPath);
  attribution.cases = Object.fromEntries(Object.entries(attribution.cases).reverse());
  writeJson(fixture.attributionPath, attribution);
  const plan = readJson(fixture.planPath);
  plan.cases.reverse();
  writeJson(fixture.planPath, plan);
  const parsed = parseOracleManifest(manifest);
  const oldReport = readJson(fixture.reportPath);
  const outcomes = Object.fromEntries(oldReport.results.map((row: EntryResult) => [
    row.input.caseId,
    [row.status, row.tokenReceivedRaw],
  ]));
  writeEntryReport(fixture.reportPath, parsed.cases, outcomes);
}

function shiftEntryManifest(fixture: Fixture, offset: number): void {
  const manifest = readJson(fixture.manifestPath);
  for (const candidate of manifest.cases) candidate.blockNumber += offset;
  const parsed = parseOracleManifest(manifest);
  writeJson(fixture.manifestPath, parsed);

  const report = readJson(fixture.reportPath);
  for (const result of report.results) result.input.blockNumber += offset;
  report.sourceManifestSha256 = manifestCasesSha256(parsed.cases);
  writeJson(fixture.reportPath, report);
}

function shiftPlanEntryBlocks(fixture: Fixture, offset: number): void {
  const plan = readJson(fixture.planPath);
  for (const candidate of plan.cases) candidate.entryBlockNumber += offset;
  writeJson(fixture.planPath, plan);
}

function mutatePlan(
  fixture: Fixture,
  entryCaseId: string,
  horizonKey: string,
  mutate: (row: PlanRow) => void,
): void {
  const plan = readJson(fixture.planPath);
  const row = plan.cases.find((candidate: PlanRow) => (
    candidate.entryCaseId === entryCaseId && candidate.horizonKey === horizonKey
  ));
  assert.ok(row);
  mutate(row);
  writeJson(fixture.planPath, plan);
}

function address(ordinal: number): `0x${string}` {
  return `0x${ordinal.toString(16).padStart(40, "0")}`;
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}
