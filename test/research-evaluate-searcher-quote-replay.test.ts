import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleExitManifest } from "../src/oracle/types.js";
import type {
  OracleCase,
  OracleCaseResult,
  OracleExitCase,
  OracleExitResult,
  OracleTransactionResult,
} from "../src/oracle/types.js";
import { evaluateSearcherQuoteReplay } from "../src/research/evaluate-searcher-quote-replay.js";

const FIXED = "14000000000000000";

interface Fixture {
  readonly root: string;
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly attributionPath: string;
  readonly feesPath: string;
  readonly outputPath: string;
  readonly paths: {
    readonly entryManifestPath: string;
    readonly entryReportPath: string;
    readonly exitManifestPath: string;
    readonly exitReportPath: string;
    readonly attributionSidecarPath: string;
    readonly blockFeeIndexPath: string;
    readonly outputPath: string;
    readonly generatedAt: number;
  };
  readonly cleanup: () => void;
}

test("uses exact canonical-WETH arithmetic and emits both horizon summaries and selected timing diagnostics", () => {
  const fixture = createFixture();
  try {
    const evaluation = evaluateSearcherQuoteReplay(fixture.paths);
    assert.deepEqual(evaluation.horizons, [
      { key: "b100", delayBlocks: 100 },
      { key: "b150", delayBlocks: 150 },
    ]);
    assert.equal(evaluation.configuration.fixedAmountInRaw, FIXED);
    assert.equal(evaluation.configuration.gasMultiplierBps, 20_000);
    assert.equal(evaluation.configuration.bootstrapIterations, 10_000);
    assert.equal(evaluation.caseOutcomes.length, 10);
    assert.equal(evaluation.pairOutcomes.length, 4);
    assert.equal(Object.keys(evaluation.summaries).length, 10);
    assert.equal(evaluation.summaries["development_early_half:b100"]!.sourcePairCount, 0);
    assert.equal(evaluation.summaries["development_late_half:b100"]!.sourcePairCount, 1);

    const selected = caseOutcome(evaluation, "p1-selected", "b100");
    assert.equal(selected.entryCostWethRaw, "12000000000000000");
    assert.equal(selected.unspentWethRaw, "2000000000000000");
    assert.equal(selected.exitProceedsWethRaw, "16000000000000000");
    assert.equal(selected.grossPnlWethRaw, "4000000000000000");
    assert.equal(selected.grossReturnBps, 2_857);
    assert.equal(selected.entryGasUsed, "150000");
    assert.equal(selected.exitGasUsed, "120000");
    assert.equal(selected.entryGasCostWethRaw, "300000000000000");
    assert.equal(selected.exitGasCostWethRaw, "480000000000000");
    assert.equal(selected.totalGasCostWethRaw, "780000000000000");
    assert.equal(selected.afterGasPnlWethRaw, "3220000000000000");
    assert.equal(selected.afterGasReturnBps, 2_300);
    assert.equal(pairOutcome(evaluation, "pair-1", "b100").controlCaseIds.length, 2);
    assert.equal(pairOutcome(evaluation, "pair-1", "b100").causalCutoffBlock, 99);

    const timing = evaluation.timingDiagnostics.find((row) => row.pairId === "pair-1")!;
    assert.equal(timing.status, "included");
    assert.equal(timing.b100AfterGasPnlWethRaw, "3220000000000000");
    assert.equal(timing.b150AfterGasPnlWethRaw, "4980000000000000");
    assert.equal(timing.b150MinusB100AfterGasPnlWethRaw, "1760000000000000");
    assert.equal(timing.b150MinusB100AfterGasReturnBps, 1_257.1428);
    assert.equal(evaluation.timingSummaries.all!.includedSelectedCount, 2);
    assert.match(evaluation.methodology.interpretation, /no promotion/u);
    assert.equal(JSON.parse(readFileSync(fixture.outputPath, "utf8")).schemaVersion, 1);
  } finally {
    fixture.cleanup();
  }
});

test("evaluates V2 and V3 pools while requiring entry and exit AMM identity", () => {
  const fixture = createFixture();
  try {
    mutateCaseAmmVersion(fixture, "p1-selected", "v2");
    const evaluation = evaluateSearcherQuoteReplay(fixture.paths);
    assert.equal(caseOutcome(evaluation, "p1-selected", "b100").status, "resolved");

    mutateExitManifest(fixture, (rows) => rows.map((row) => row.caseId === "p1-selected-exit-b100"
      ? { ...row, ammVersion: "v3", feeTier: 10_000 }
      : row));
    assert.throws(() => evaluateSearcherQuoteReplay(fixture.paths), /Exit market identity mismatch/u);
  } finally {
    fixture.cleanup();
  }
});

test("accounts market entry and exit failures as total losses plus attempted gas", () => {
  const entryFailure = createFixture();
  try {
    mutateEntryResult(entryFailure, "p1-selected", (row) => ({
      ...row,
      status: "buy_reverted",
      quoteSpentRaw: null,
      tokenReceivedRaw: null,
      transactions: [tx("approve_quote", "50000"), tx("buy", "100000", false)],
    }));
    removeExitCases(entryFailure, (row) => row.caseId.startsWith("p1-selected-exit-"));
    const evaluation = evaluateSearcherQuoteReplay(entryFailure.paths);
    const failed = caseOutcome(evaluation, "p1-selected", "b100");
    assert.equal(failed.status, "resolved");
    assert.equal(failed.exitCaseId, null);
    assert.equal(failed.entryExecutionStatus, "buy_reverted");
    assert.equal(failed.exitExecutionStatus, "not_required_entry_market_failure");
    assert.equal(failed.grossPnlWethRaw, `-${FIXED}`);
    assert.equal(failed.entryGasCostWethRaw, "300000000000000");
    assert.equal(failed.afterGasPnlWethRaw, "-14300000000000000");
    assert.equal(failed.afterGasReturnBps, -10_214);
    assert.equal(pairOutcome(evaluation, "pair-1", "b100").status, "included");
  } finally {
    entryFailure.cleanup();
  }

  const exitFailure = createFixture();
  try {
    mutateExitResult(exitFailure, "p1-selected-exit-b100", (row) => ({
      ...row,
      status: "sell_reverted",
      wethRecoveredRaw: null,
      transactions: [tx("approve_token", "40000"), tx("sell", "50000", false)],
    }));
    const evaluation = evaluateSearcherQuoteReplay(exitFailure.paths);
    const failed = caseOutcome(evaluation, "p1-selected", "b100");
    assert.equal(failed.status, "resolved");
    assert.equal(failed.exitProceedsWethRaw, "0");
    assert.equal(failed.exitGasUsed, "90000");
    assert.equal(failed.exitGasCostWethRaw, "360000000000000");
    assert.equal(failed.grossPnlWethRaw, "-12000000000000000");
    assert.equal(failed.afterGasPnlWethRaw, "-12660000000000000");
  } finally {
    exitFailure.cleanup();
  }
});

test("uses the delayed exit when the buy succeeded but the immediate diagnostic sell reverted", () => {
  const fixture = createFixture();
  try {
    mutateEntryResult(fixture, "p1-selected", (row) => ({
      ...row,
      status: "sell_reverted",
      transactions: [
        tx("approve_quote", "50000"),
        tx("buy", "100000"),
        tx("approve_token", "40000"),
        tx("sell", "50000", false),
      ],
    }));
    const evaluation = evaluateSearcherQuoteReplay(fixture.paths);
    const outcome = caseOutcome(evaluation, "p1-selected", "b100");
    assert.equal(outcome.status, "resolved");
    assert.equal(outcome.entryExecutionStatus, "sell_reverted");
    assert.equal(outcome.exitExecutionStatus, "complete");
    assert.equal(outcome.exitProceedsWethRaw, "16000000000000000");
    assert.equal(outcome.afterGasReturnBps, 2_300);
  } finally {
    fixture.cleanup();
  }
});

test("excludes the entire matched pair only at the unresolved horizon", () => {
  const fixture = createFixture();
  try {
    mutateExitResult(fixture, "p1-control-exit-b100", (row) => ({
      ...row,
      status: "setup_failed",
      wethRecoveredRaw: null,
      transactions: [],
    }));
    const evaluation = evaluateSearcherQuoteReplay(fixture.paths);
    const b100 = pairOutcome(evaluation, "pair-1", "b100");
    const b150 = pairOutcome(evaluation, "pair-1", "b150");
    assert.equal(b100.status, "excluded");
    assert.deepEqual(b100.exclusionReasons, ["skipped_control:exit_infrastructure:setup_failed"]);
    assert.equal(b150.status, "included");
    assert.equal(evaluation.summaries["all:b100"]!.includedPairCount, 1);
    assert.equal(evaluation.summaries["all:b150"]!.includedPairCount, 2);
    assert.equal(evaluation.timingDiagnostics.find((row) => row.pairId === "pair-1")!.status, "included");
  } finally {
    fixture.cleanup();
  }
});

test("supports b100 or b150 independently and emits timing diagnostics only for a joint grid", () => {
  for (const horizon of ["b100", "b150"] as const) {
    const fixture = createFixture();
    try {
      removeExitCases(fixture, (row) => row.horizonKey !== horizon);
      const evaluation = evaluateSearcherQuoteReplay(fixture.paths);
      assert.deepEqual(evaluation.horizons.map((row) => row.key), [horizon]);
      assert.equal(evaluation.caseOutcomes.length, 5);
      assert.equal(evaluation.pairOutcomes.length, 2);
      assert.equal(evaluation.timingDiagnostics.length, 0);
      assert.deepEqual(evaluation.timingSummaries, {});
      assert.ok(evaluation.summaries[`all:${horizon}`]);
    } finally {
      fixture.cleanup();
    }
  }
});

test("uses deterministic connected-token-cluster bootstrap samples", () => {
  const firstFixture = createFixture();
  const secondFixture = createFixture();
  try {
    const first = evaluateSearcherQuoteReplay(firstFixture.paths);
    const second = evaluateSearcherQuoteReplay(secondFixture.paths);
    const firstPairs = first.pairOutcomes.filter((row) => row.horizonKey === "b100");
    assert.equal(firstPairs[0]!.clusterId, firstPairs[1]!.clusterId);
    assert.deepEqual(
      first.summaries["all:b100"]!.selectedAfterGasReturn.bootstrap95,
      second.summaries["all:b100"]!.selectedAfterGasReturn.bootstrap95,
    );
    const interval = first.summaries["all:b100"]!.selectedAfterGasReturn.bootstrap95!;
    assert.equal(interval.iterations, 10_000);
    assert.equal(interval.resamplingUnit, "connected_token_cluster");
    assert.equal(interval.lowerBps, first.summaries["all:b100"]!.selectedAfterGasReturn.meanBps);
    assert.equal(interval.upperBps, first.summaries["all:b100"]!.selectedAfterGasReturn.meanBps);
  } finally {
    firstFixture.cleanup();
    secondFixture.cleanup();
  }
});

test("rejects leakage, block/horizon drift, malformed gas math, and missing identities", () => {
  const leakage = createFixture();
  try {
    const sidecar = readJson<Record<string, unknown>>(leakage.attributionPath);
    const cases = sidecar.cases as Record<string, Record<string, unknown>>;
    cases["p1-selected"]!.actor = { address: address(900) };
    writeJson(leakage.attributionPath, sidecar);
    assert.throws(() => evaluateSearcherQuoteReplay(leakage.paths), /actor\/outcome leakage/u);
  } finally {
    leakage.cleanup();
  }

  const horizon = createFixture();
  try {
    mutateExitManifest(horizon, (rows) => rows.map((row) => row.caseId === "p1-selected-exit-b150"
      ? { ...row, exitBlockNumber: row.exitBlockNumber + 1 }
      : row));
    assert.throws(() => evaluateSearcherQuoteReplay(horizon.paths), /does not match horizon b150/u);
  } finally {
    horizon.cleanup();
  }

  const gas = createFixture();
  try {
    mutateEntryResult(gas, "p1-selected", (row) => ({
      ...row,
      transactions: [tx("approve_quote", "01"), tx("buy", "100000")],
    }));
    assert.throws(() => evaluateSearcherQuoteReplay(gas.paths), /malformed gas math/u);
  } finally {
    gas.cleanup();
  }

  const identity = createFixture();
  try {
    const sidecar = readJson<Record<string, unknown>>(identity.attributionPath);
    delete (sidecar.cases as Record<string, unknown>)["p1-control"];
    writeJson(identity.attributionPath, sidecar);
    assert.throws(() => evaluateSearcherQuoteReplay(identity.paths), /identical case identities/u);
  } finally {
    identity.cleanup();
  }
});

test("preserves source bytes and rejects source and output aliases", () => {
  const fixture = createFixture();
  try {
    const before = Object.values({
      entry: fixture.entryManifestPath,
      entryReport: fixture.entryReportPath,
      exit: fixture.exitManifestPath,
      exitReport: fixture.exitReportPath,
      attribution: fixture.attributionPath,
      fees: fixture.feesPath,
    }).map((path) => [path, sha256(readFileSync(path))] as const);
    evaluateSearcherQuoteReplay(fixture.paths);
    assert.deepEqual(before.map(([path]) => sha256(readFileSync(path))), before.map(([, digest]) => digest));
    assert.throws(() => evaluateSearcherQuoteReplay({
      ...fixture.paths,
      outputPath: fixture.entryManifestPath,
    }), /may not overwrite or alias/u);

    const aliasPath = join(fixture.root, "fees-alias.json");
    linkSync(fixture.feesPath, aliasPath);
    assert.throws(() => evaluateSearcherQuoteReplay({
      ...fixture.paths,
      blockFeeIndexPath: aliasPath,
      attributionSidecarPath: fixture.feesPath,
    }), /Source artifacts may not alias/u);
  } finally {
    fixture.cleanup();
  }
});

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "quote-replay-"));
  const entryManifestPath = join(root, "entry-manifest.json");
  const entryReportPath = join(root, "entry-report.json");
  const exitManifestPath = join(root, "exit-manifest.json");
  const exitReportPath = join(root, "exit-report.json");
  const attributionPath = join(root, "attribution.json");
  const feesPath = join(root, "fees.json");
  const outputPath = join(root, "evaluation.json");
  const definitions = [
    definition("p1-selected", "pair-1", "selected", null, "development", 100, 1, 11, "12000000000000000"),
    definition("p1-control", "pair-1", "skipped_control", 1, "development", 100, 2, 12, FIXED),
    definition("p1-control-2", "pair-1", "skipped_control", 2, "development", 100, 5, 15, FIXED),
    definition("p2-selected", "pair-2", "selected", null, "evaluation", 200, 2, 13, FIXED),
    definition("p2-control", "pair-2", "skipped_control", 1, "evaluation", 200, 4, 14, FIXED),
  ];
  const entries = definitions.map((row) => entryCase(row.caseId, row.decisionBlock, row.token, row.pool));
  const entryResults = entries.map((entry) => entryResult(
    entry,
    definitions.find((row) => row.caseId === entry.caseId)!.quoteSpent,
  ));
  const exits = entries.flatMap((entry) => (["b100", "b150"] as const).map((horizon) => exitCase(entry, horizon)));
  const recovered: Record<string, string> = {
    "p1-selected:b100": "16000000000000000",
    "p1-selected:b150": "18000000000000000",
    "p1-control:b100": "12600000000000000",
    "p1-control:b150": "13000000000000000",
    "p1-control-2:b100": "14000000000000000",
    "p1-control-2:b150": "14600000000000000",
    "p2-selected:b100": "15400000000000000",
    "p2-selected:b150": "16000000000000000",
    "p2-control:b100": "14000000000000000",
    "p2-control:b150": "14200000000000000",
  };
  const exitResults = exits.map((exit) => exitResult(
    exit,
    recovered[`${entryId(exit)}:${exit.horizonKey!}`]!,
  ));
  writeJson(entryManifestPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123, cases: entries });
  writeJson(entryReportPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 124,
    sourceManifestSha256: manifestCasesSha256(entries),
    methodology: "fixture",
    results: entryResults,
    summary: {},
  });
  writeJson(exitManifestPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123, cases: exits });
  writeJson(exitReportPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 125,
    sourceManifestSha256: manifestCasesSha256(exits),
    methodology: "fixture",
    results: exitResults,
    summary: {},
  });
  writeJson(attributionPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123,
    source: { cohortManifestPath: join(root, "cohort.json"), cohortManifestSha256: "a".repeat(64) },
    cases: Object.fromEntries(definitions.map((row) => [row.caseId, {
      pairId: row.pairId,
      choiceEventId: row.pairId.replace("pair", "event"),
      role: row.role,
      controlOrdinal: row.ordinal,
      chronologySplit: row.split,
      causalFeatures: { cutoffBlock: row.decisionBlock - 1 },
      registryMetadata: { createdBlock: row.decisionBlock - 50 },
    }])),
  });
  writeJson(feesPath, {
    schemaVersion: 1,
    generatedAt: 126,
    methodology: "fixture exact historical base fees",
    blocks: [
      { blockNumber: 100, baseFeePerGasWei: "1000000000" },
      { blockNumber: 200, baseFeePerGasWei: "2000000000" },
      { blockNumber: 250, baseFeePerGasWei: "3000000000" },
      { blockNumber: 300, baseFeePerGasWei: "2000000000" },
      { blockNumber: 350, baseFeePerGasWei: "3000000000" },
    ],
  });
  return {
    root,
    entryManifestPath,
    entryReportPath,
    exitManifestPath,
    exitReportPath,
    attributionPath,
    feesPath,
    outputPath,
    paths: {
      entryManifestPath,
      entryReportPath,
      exitManifestPath,
      exitReportPath,
      attributionSidecarPath: attributionPath,
      blockFeeIndexPath: feesPath,
      outputPath,
      generatedAt: 999,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function definition(
  caseId: string,
  pairId: string,
  role: "selected" | "skipped_control",
  ordinal: number | null,
  split: "development" | "evaluation",
  decisionBlock: number,
  token: number,
  pool: number,
  quoteSpent: string,
) {
  return { caseId, pairId, role, ordinal, split, decisionBlock, token, pool, quoteSpent };
}

function entryCase(caseId: string, blockNumber: number, token: number, pool: number): OracleCase {
  return {
    caseId,
    ammVersion: "v3",
    blockNumber,
    poolAddress: address(pool),
    tokenAddress: address(token),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: FIXED,
    feeTier: 10_000,
  };
}

function entryResult(input: OracleCase, quoteSpentRaw: string): OracleCaseResult {
  return {
    input,
    status: "complete",
    actorAddress: address(900),
    amountInRaw: input.amountInRaw,
    quoteSpentRaw,
    entryFillBps: Number(BigInt(quoteSpentRaw) * 10_000n / BigInt(FIXED)),
    expectedBuyAmountRaw: "1000",
    tokenReceivedRaw: "1000",
    buyOutputVsExpectedBps: 10_000,
    expectedSellAmountRaw: "1",
    sellProceedsRaw: "1",
    sellOutputVsExpectedBps: 10_000,
    quoteRecoveredRaw: "1",
    roundTripReturnBps: 0,
    roundTripLossBps: 0,
    transactions: [tx("approve_quote", "50000"), tx("buy", "100000")],
    error: null,
  };
}

function exitCase(entry: OracleCase, horizon: "b100" | "b150"): OracleExitCase {
  return {
    caseId: `${entry.caseId}-exit-${horizon}`,
    ammVersion: "v3",
    entryBlockNumber: entry.blockNumber,
    exitBlockNumber: entry.blockNumber + (horizon === "b100" ? 100 : 150),
    poolAddress: entry.poolAddress,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    tokenAmountRaw: "1000",
    feeTier: entry.feeTier!,
    horizonKey: horizon,
  };
}

function exitResult(input: OracleExitCase, recovered: string): OracleExitResult {
  return {
    input,
    status: "complete",
    actorAddress: address(900),
    forkBlockNumber: input.exitBlockNumber,
    deployment: null,
    balanceSeed: null,
    tokenAmountAttemptedRaw: input.tokenAmountRaw,
    tokenBalanceBeforeSellRaw: input.tokenAmountRaw,
    tokenAmountSoldRaw: input.tokenAmountRaw,
    tokenAmountRemainingRaw: "0",
    expectedWethRaw: recovered,
    wethRecoveredRaw: recovered,
    sellOutputVsExpectedBps: 10_000,
    quoteError: null,
    transactions: [tx("approve_token", "40000"), tx("sell", "80000")],
    transferabilityCaveat: "fixture",
    error: null,
  };
}

function tx(
  stage: OracleTransactionResult["stage"],
  gasUsed: string,
  succeeded = true,
): OracleTransactionResult {
  return {
    stage,
    submitted: true,
    succeeded,
    transactionHash: `0x${"1".repeat(64)}`,
    gasUsed,
    error: succeeded ? null : "fixture failure",
  };
}

function mutateEntryResult(
  fixture: Fixture,
  caseId: string,
  mutate: (row: OracleCaseResult) => OracleCaseResult,
): void {
  const report = readJson<Record<string, unknown>>(fixture.entryReportPath);
  report.results = (report.results as OracleCaseResult[]).map((row) => row.input.caseId === caseId ? mutate(row) : row);
  writeJson(fixture.entryReportPath, report);
}

function mutateExitResult(
  fixture: Fixture,
  caseId: string,
  mutate: (row: OracleExitResult) => OracleExitResult,
): void {
  const report = readJson<Record<string, unknown>>(fixture.exitReportPath);
  report.results = (report.results as OracleExitResult[]).map((row) => row.input.caseId === caseId ? mutate(row) : row);
  writeJson(fixture.exitReportPath, report);
}

function mutateCaseAmmVersion(
  fixture: Fixture,
  caseId: string,
  ammVersion: "v2" | "v3",
): void {
  const manifest = readJson<Record<string, unknown>>(fixture.entryManifestPath);
  const cases = (manifest.cases as OracleCase[]).map((row) => {
    if (row.caseId !== caseId) return row;
    const { feeTier: _feeTier, ...withoutFeeTier } = row;
    return ammVersion === "v3"
      ? { ...withoutFeeTier, ammVersion, feeTier: 10_000 }
      : { ...withoutFeeTier, ammVersion };
  });
  manifest.cases = cases;
  writeJson(fixture.entryManifestPath, manifest);

  const report = readJson<Record<string, unknown>>(fixture.entryReportPath);
  report.sourceManifestSha256 = manifestCasesSha256(cases);
  report.results = (report.results as OracleCaseResult[]).map((row) => ({
    ...row,
    input: cases.find((candidate) => candidate.caseId === row.input.caseId)!,
  }));
  writeJson(fixture.entryReportPath, report);

  mutateExitManifest(fixture, (rows) => rows.map((row) => {
    if (entryId(row) !== caseId) return row;
    const { feeTier: _feeTier, ...withoutFeeTier } = row;
    return ammVersion === "v3"
      ? { ...withoutFeeTier, ammVersion, feeTier: 10_000 }
      : { ...withoutFeeTier, ammVersion };
  }));
}

function removeExitCases(fixture: Fixture, remove: (row: OracleExitCase) => boolean): void {
  mutateExitManifest(fixture, (rows) => rows.filter((row) => !remove(row)));
}

function mutateExitManifest(
  fixture: Fixture,
  mutate: (rows: readonly OracleExitCase[]) => readonly OracleExitCase[],
): void {
  const manifest = readJson<Record<string, unknown>>(fixture.exitManifestPath);
  const cases = parseOracleExitManifest({
    ...manifest,
    cases: mutate(manifest.cases as OracleExitCase[]),
  }).cases;
  manifest.cases = cases;
  writeJson(fixture.exitManifestPath, manifest);
  const report = readJson<Record<string, unknown>>(fixture.exitReportPath);
  report.sourceManifestSha256 = manifestCasesSha256(cases);
  report.results = (report.results as OracleExitResult[])
    .filter((row) => cases.some((candidate) => candidate.caseId === row.input.caseId))
    .map((row) => ({
      ...row,
      input: cases.find((candidate) => candidate.caseId === row.input.caseId)!,
    }));
  writeJson(fixture.exitReportPath, report);
}

function caseOutcome(
  evaluation: ReturnType<typeof evaluateSearcherQuoteReplay>,
  caseId: string,
  horizon: "b100" | "b150",
) {
  return evaluation.caseOutcomes.find((row) => row.caseId === caseId && row.horizonKey === horizon)!;
}

function pairOutcome(
  evaluation: ReturnType<typeof evaluateSearcherQuoteReplay>,
  pairId: string,
  horizon: "b100" | "b150",
) {
  return evaluation.pairOutcomes.find((row) => row.pairId === pairId && row.horizonKey === horizon)!;
}

function entryId(exit: OracleExitCase): string {
  return exit.caseId.slice(0, -`-exit-${exit.horizonKey!}`.length);
}

function address(value: number) {
  return getAddress(`0x${value.toString(16).padStart(40, "0")}`);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
