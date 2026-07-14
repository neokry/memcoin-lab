import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import type {
  OracleCase,
  OracleCaseResult,
  OracleExitCase,
  OracleExitResult,
  OracleManifest,
  OracleExitManifest,
  OracleTransactionResult,
} from "../src/oracle/types.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import {
  evaluateSearcherOracleReplay,
  main,
} from "../src/research/evaluate-searcher-oracle-replay.js";

test("computes fixed-notional selected/control deltas, gas, total loss, and connected-cluster intervals", () => {
  const fixture = createFixture();
  try {
    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      generatedAt: 999,
      bootstrapIterations: 200,
      bootstrapSeed: "fixed-test-seed",
    });
    assert.equal(evaluation.configuration.fixedNotionalUsdE8, "2500000000");
    assert.equal(evaluation.configuration.entryBlockOffset, 0);
    assert.equal(evaluation.configuration.entryMarketFailureAccounting, "unresolved");
    assert.deepEqual(evaluation.horizons, [{ key: "b10", delayBlocks: 10 }]);
    assert.equal(evaluation.caseOutcomes.length, 4);
    assert.equal(evaluation.pairOutcomes.length, 2);

    const selected = evaluation.caseOutcomes.find((row) => row.caseId === "p1-selected")!;
    assert.equal(selected.grossReturnBps, 7_600);
    assert.equal(selected.entryGasUsed, "150000");
    assert.equal(selected.exitGasUsed, "120000");
    assert.equal(selected.entryGasCostUsdE8, "60000000");
    assert.equal(selected.exitGasCostUsdE8, "52800000");
    assert.equal(selected.afterGasReturnBps, 7_148);

    const failedExit = evaluation.caseOutcomes.find((row) => row.caseId === "p2-selected")!;
    assert.equal(failedExit.status, "resolved");
    assert.equal(failedExit.exitExecutionStatus, "sell_reverted");
    assert.equal(failedExit.exitProceedsUsdE8, "0");
    assert.equal(failedExit.grossReturnBps, -10_000);
    assert.equal(failedExit.exitGasUsed, "90000");

    const pair1 = evaluation.pairOutcomes.find((row) => row.pairId === "pair-1")!;
    assert.equal(pair1.selectedMinusControlGrossReturnBps, 8_800);
    assert.equal(pair1.selectedMinusControlAfterGasReturnBps, 8_800);
    const pair2 = evaluation.pairOutcomes.find((row) => row.pairId === "pair-2")!;
    assert.equal(pair2.selectedMinusControlGrossReturnBps, -4_400);
    assert.equal(pair1.clusterId, pair2.clusterId, "shared token connects both matched pairs");

    const summary = evaluation.summaries["all:b10"]!;
    assert.equal(summary.includedPairCount, 2);
    assert.equal(summary.connectedClusterCount, 1);
    assert.equal(summary.selectedMinusControlGrossReturn.meanBps, 2_200);
    assert.equal(summary.selectedMinusControlGrossReturn.minimumBps, -4_400);
    assert.equal(summary.selectedMinusControlGrossReturn.maximumBps, 8_800);
    assert.equal(summary.selectedMinusControlGrossReturn.positiveCount, 1);
    assert.equal(summary.selectedMinusControlGrossReturn.negativeCount, 1);
    assert.equal(summary.selectedMinusControlGrossReturn.leaveBestOneOutMeanBps, -4_400);
    assert.equal(summary.selectedMinusControlGrossReturn.leaveBestFiveOutMeanBps, null);
    assert.deepEqual(summary.selectedMinusControlGrossReturn.bootstrap95, {
      lowerBps: 2_200,
      upperBps: 2_200,
      iterations: 200,
      resamplingUnit: "connected_token_cluster",
    });
    assert.ok(!evaluation.methodology.interpretation.toLowerCase().includes("profitable"));
    assert.equal(JSON.parse(readFileSync(fixture.outputPath, "utf8")).schemaVersion, 1);
  } finally {
    fixture.cleanup();
  }
});

test("accounts preregistered market entry failures as total loss without an exit case", () => {
  const fixture = createFixture();
  try {
    setEntryFailure(fixture, "p1-selected", "buy_reverted", [
      transaction("approve_quote", "50000"),
      transaction("buy", "100000", false),
    ]);
    removeExitCase(fixture, "p1-selected-exit-b10");

    const defaultEvaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      bootstrapIterations: 10,
    });
    const defaultFailedEntry = defaultEvaluation.caseOutcomes.find((row) => row.caseId === "p1-selected")!;
    assert.equal(defaultFailedEntry.status, "unresolved");
    assert.equal(defaultFailedEntry.unresolvedReason, "entry_measurement:buy_reverted");
    assert.equal(
      defaultEvaluation.pairOutcomes.find((row) => row.pairId === "pair-1")!.status,
      "excluded",
    );

    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      entryMarketFailureAccounting: "total_loss",
      bootstrapIterations: 10,
    });
    assert.equal(evaluation.configuration.entryMarketFailureAccounting, "total_loss");
    assert.match(evaluation.methodology.failurePolicy, /full-notional loss plus available measured entry gas/u);

    const failedEntry = evaluation.caseOutcomes.find((row) => row.caseId === "p1-selected")!;
    assert.equal(failedEntry.status, "resolved");
    assert.equal(failedEntry.unresolvedReason, null);
    assert.equal(failedEntry.entryExecutionStatus, "buy_reverted");
    assert.equal(failedEntry.exitExecutionStatus, "not_required_entry_market_failure");
    assert.equal(failedEntry.exitCaseId, null);
    assert.equal(failedEntry.entryCostUsdE8, "2500000000");
    assert.equal(failedEntry.unspentUsdE8, "0");
    assert.equal(failedEntry.exitProceedsUsdE8, "0");
    assert.equal(failedEntry.grossPnlUsdE8, "-2500000000");
    assert.equal(failedEntry.grossReturnBps, -10_000);
    assert.equal(failedEntry.entryGasUsed, "150000");
    assert.equal(failedEntry.entryGasCostUsdE8, "60000000");
    assert.equal(failedEntry.exitGasUsed, "0");
    assert.equal(failedEntry.exitGasCostUsdE8, "0");
    assert.equal(failedEntry.afterGasReturnBps, -10_240);
    assert.equal(failedEntry.exitPrice, null);

    const pair = evaluation.pairOutcomes.find((row) => row.pairId === "pair-1")!;
    assert.equal(pair.status, "included");
    assert.equal(pair.selectedGrossReturnBps, -10_000);
    assert.equal(evaluation.summaries["all:b10"]!.includedPairCount, 2);
  } finally {
    fixture.cleanup();
  }
});

test("keeps setup failures unresolved in total-loss mode", () => {
  const fixture = createFixture();
  try {
    setEntryFailure(fixture, "p1-selected", "setup_failed", []);
    removeExitCase(fixture, "p1-selected-exit-b10");
    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      entryMarketFailureAccounting: "total_loss",
      bootstrapIterations: 10,
    });
    const failedEntry = evaluation.caseOutcomes.find((row) => row.caseId === "p1-selected")!;
    assert.equal(failedEntry.status, "unresolved");
    assert.equal(failedEntry.unresolvedReason, "entry_infrastructure:setup_failed");
    const pair = evaluation.pairOutcomes.find((row) => row.pairId === "pair-1")!;
    assert.equal(pair.status, "excluded");
    assert.deepEqual(pair.exclusionReasons, ["selected:entry_infrastructure:setup_failed"]);
  } finally {
    fixture.cleanup();
  }
});

test("keeps stale pricing unresolved and excludes the entire matched pair for that horizon", () => {
  const fixture = createFixture();
  try {
    const originalExitManifest = readJson<OracleExitManifest>(fixture.exitManifestPath);
    const exitManifest: OracleExitManifest = {
      ...originalExitManifest,
      cases: originalExitManifest.cases.map((row) => row.caseId === "p1-control-exit-b10"
        ? { ...row, exitAt: 2_000_000 }
        : row),
    };
    writeJson(fixture.exitManifestPath, exitManifest);
    const exitReport = readJson<Record<string, unknown>>(fixture.exitReportPath);
    exitReport.sourceManifestSha256 = manifestCasesSha256(exitManifest.cases);
    exitReport.results = (exitReport.results as OracleExitResult[]).map((row) => ({
      ...row,
      input: exitManifest.cases.find((candidate) => candidate.caseId === row.input.caseId)!,
    }));
    writeJson(fixture.exitReportPath, exitReport);
    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      maximumExitPriceAgeSeconds: 100,
      bootstrapIterations: 10,
    });
    const control = evaluation.caseOutcomes.find((row) => row.caseId === "p1-control")!;
    assert.equal(control.status, "unresolved");
    assert.equal(control.unresolvedReason, "pricing_stale");
    const pair = evaluation.pairOutcomes.find((row) => row.pairId === "pair-1")!;
    assert.equal(pair.status, "excluded");
    assert.deepEqual(pair.exclusionReasons, ["skipped_control:pricing_stale"]);
    assert.equal(evaluation.summaries["all:b10"]!.includedPairCount, 1);
  } finally {
    fixture.cleanup();
  }
});

test("separates frozen entry-pricing provenance from the current evaluation database", () => {
  const fixture = createFixture();
  try {
    const attribution = readJson<Record<string, unknown>>(fixture.attributionPath);
    const source = attribution.source as Record<string, unknown>;
    source.pricingDatabasePath = "/frozen/research/entry-sizing-pricing.sqlite";
    source.pricingDatabaseSha256 = "f".repeat(64);
    writeJson(fixture.attributionPath, attribution);

    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      bootstrapIterations: 10,
    });
    assert.equal(
      evaluation.source.frozenEntryPricingDatabasePath,
      "/frozen/research/entry-sizing-pricing.sqlite",
    );
    assert.equal(evaluation.source.frozenEntryPricingDatabaseSha256, "f".repeat(64));
    assert.equal(evaluation.source.evaluationPricingDatabasePath, fixture.pricingPath);
    assert.equal(
      evaluation.source.evaluationPricingDatabaseSha256,
      sha256(readFileSync(fixture.pricingPath)),
    );
    assert.equal(evaluation.summaries["all:b10"]!.includedPairCount, 2);
  } finally {
    fixture.cleanup();
  }
});

test("fails closed on report digests, case identity, frozen round mismatch, and b-1/b+horizon violations", () => {
  const digestFixture = createFixture();
  try {
    const report = readJson<Record<string, unknown>>(digestFixture.entryReportPath);
    report.sourceManifestSha256 = "0".repeat(64);
    writeJson(digestFixture.entryReportPath, report);
    assert.throws(() => evaluateSearcherOracleReplay({ ...digestFixture.paths, bootstrapIterations: 1 }), /Entry report source digest/u);
  } finally {
    digestFixture.cleanup();
  }

  const identityFixture = createFixture();
  try {
    const report = readJson<Record<string, unknown>>(identityFixture.exitReportPath);
    const results = report.results as OracleExitResult[];
    results[0] = { ...results[0]!, input: { ...results[0]!.input, tokenAmountRaw: "999" } };
    writeJson(identityFixture.exitReportPath, report);
    assert.throws(() => evaluateSearcherOracleReplay({ ...identityFixture.paths, bootstrapIterations: 1 }), /Exit report case identity mismatch/u);
  } finally {
    identityFixture.cleanup();
  }

  const pricingFixture = createFixture();
  try {
    const database = new DatabaseSync(pricingFixture.pricingPath);
    database.prepare("UPDATE chainlink_rounds SET answer_e8 = ? WHERE round_id = ?")
      .run("199000000000", "1");
    database.close();
    assert.throws(
      () => evaluateSearcherOracleReplay({ ...pricingFixture.paths, bootstrapIterations: 1 }),
      /Frozen Chainlink entry round mismatch/u,
    );
  } finally {
    pricingFixture.cleanup();
  }

  const temporalFixture = createFixture();
  try {
    const originalManifest = readJson<OracleExitManifest>(temporalFixture.exitManifestPath);
    const manifest: OracleExitManifest = {
      ...originalManifest,
      cases: originalManifest.cases.map((row) => row.caseId === "p1-selected-exit-b10"
        ? { ...row, entryBlockNumber: 98 }
        : row),
    };
    writeJson(temporalFixture.exitManifestPath, manifest);
    const report = readJson<Record<string, unknown>>(temporalFixture.exitReportPath);
    report.sourceManifestSha256 = manifestCasesSha256(manifest.cases);
    report.results = (report.results as OracleExitResult[]).map((row) => ({
      ...row,
      input: manifest.cases.find((candidate) => candidate.caseId === row.input.caseId)!,
    }));
    writeJson(temporalFixture.exitReportPath, report);
    assert.throws(() => evaluateSearcherOracleReplay({ ...temporalFixture.paths, bootstrapIterations: 1 }), /frozen entry-fork offset contract/u);
  } finally {
    temporalFixture.cleanup();
  }
});

test("accepts a one-block entry offset while preserving causal pricing and decision-based horizons", () => {
  const fixture = createFixture();
  try {
    setEntryManifestBlock(fixture, 100);
    setExitPlanEntryBlock(fixture, 100);
    addBlockFee(fixture, 100, "3000000000");

    const database = new DatabaseSync(fixture.pricingPath);
    database.prepare("INSERT INTO chainlink_rounds VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(CHAINLINK_ETH_USD_PROXY.toLowerCase(), "3", "400000000000", 1_010, 100, `0x${"6".repeat(64)}`, 0);
    database.close();

    const evaluation = evaluateSearcherOracleReplay({
      ...fixture.paths,
      entryBlockOffset: 1,
      bootstrapIterations: 10,
    });
    assert.equal(evaluation.configuration.entryBlockOffset, 1);
    assert.match(evaluation.methodology.temporalContract, /frozen 1-block entry offset/u);
    assert.deepEqual(evaluation.horizons, [{ key: "b10", delayBlocks: 10 }]);

    const selected = evaluation.caseOutcomes.find((row) => row.caseId === "p1-selected")!;
    assert.equal(selected.entryPrice.roundId, "1");
    assert.equal(selected.entryPrice.answerE8, "200000000000");
    assert.equal(selected.entryPrice.blockNumber, 95);
    assert.equal(selected.entryCostUsdE8, "2500000000");
    assert.equal(selected.entryGasCostUsdE8, "180000000");
  } finally {
    fixture.cleanup();
  }
});

test("rejects entry manifests and exit plans that do not match the frozen entry offset", () => {
  const entryFixture = createFixture();
  try {
    assert.throws(
      () => evaluateSearcherOracleReplay({
        ...entryFixture.paths,
        entryBlockOffset: 1,
        bootstrapIterations: 1,
      }),
      /Entry p1-selected violates frozen entry-fork offset contract/u,
    );
  } finally {
    entryFixture.cleanup();
  }

  const exitFixture = createFixture();
  try {
    setEntryManifestBlock(exitFixture, 100);
    addBlockFee(exitFixture, 100, "1000000000");
    assert.throws(
      () => evaluateSearcherOracleReplay({
        ...exitFixture.paths,
        entryBlockOffset: 1,
        bootstrapIterations: 1,
      }),
      /p1-selected-exit-b10 violates frozen entry-fork offset contract/u,
    );
  } finally {
    exitFixture.cleanup();
  }
});

test("rejects an invalid SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET", () => {
  const originalArgv = process.argv;
  const originalOffset = process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET;
  try {
    process.argv = ["node", "evaluate-searcher-oracle-replay", ...Array<string>(8).fill("unused")];
    process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET = "-1";
    assert.throws(() => main(), /SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET must be a safe integer >= 0/u);
  } finally {
    process.argv = originalArgv;
    if (originalOffset === undefined) delete process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET;
    else process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET = originalOffset;
  }
});

interface Fixture {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestPath: string;
  readonly exitReportPath: string;
  readonly attributionPath: string;
  readonly pricingPath: string;
  readonly feesPath: string;
  readonly outputPath: string;
  readonly paths: {
    readonly entryManifestPath: string;
    readonly entryReportPath: string;
    readonly exitManifestPath: string;
    readonly exitReportPath: string;
    readonly attributionSidecarPath: string;
    readonly pricingDatabasePath: string;
    readonly blockFeeIndexPath: string;
    readonly outputPath: string;
  };
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-oracle-evaluator-"));
  const entryManifestPath = join(root, "entries.json");
  const entryReportPath = join(root, "entry-report.json");
  const exitManifestPath = join(root, "exits.json");
  const exitReportPath = join(root, "exit-report.json");
  const attributionPath = join(root, "attribution.json");
  const pricingPath = join(root, "pricing.sqlite");
  const feesPath = join(root, "fees.json");
  const outputPath = join(root, "evaluation.json");
  createPricingDatabase(pricingPath);

  const definitions = [
    { caseId: "p1-selected", pairId: "pair-1", role: "selected" as const, ordinal: null, split: "development" as const, token: 1, pool: 101 },
    { caseId: "p1-control", pairId: "pair-1", role: "skipped_control" as const, ordinal: 1, split: "development" as const, token: 2, pool: 102 },
    { caseId: "p2-selected", pairId: "pair-2", role: "selected" as const, ordinal: null, split: "evaluation" as const, token: 2, pool: 103 },
    { caseId: "p2-control", pairId: "pair-2", role: "skipped_control" as const, ordinal: 1, split: "evaluation" as const, token: 3, pool: 104 },
  ];
  const entries: OracleCase[] = definitions.map((row) => entryCase(row.caseId, row.token, row.pool));
  const entryManifest: OracleManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123, cases: entries };
  writeJson(entryManifestPath, entryManifest);
  const entryResults = entries.map((entry) => entryResult(entry));
  writeJson(entryReportPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 124,
    sourceManifestSha256: manifestCasesSha256(entries),
    methodology: "fixture",
    results: entryResults,
    summary: {},
  });

  const exits: OracleExitCase[] = entries.map((entry) => ({
    caseId: `${entry.caseId}-exit-b10`,
    ammVersion: "v2",
    entryBlockNumber: 99,
    exitBlockNumber: 110,
    poolAddress: entry.poolAddress,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    tokenAmountRaw: "1000",
    horizonKey: "b10",
    exitAt: 1_100_000,
  }));
  const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123, cases: exits };
  writeJson(exitManifestPath, exitManifest);
  const recovered: Record<string, string> = {
    "p1-selected-exit-b10": "20000000000000000",
    "p1-control-exit-b10": "10000000000000000",
    "p2-control-exit-b10": "5000000000000000",
  };
  const exitResults = exits.map((exit) => exitResult(
    exit,
    exit.caseId === "p2-selected-exit-b10" ? "sell_reverted" : "complete",
    recovered[exit.caseId] ?? null,
  ));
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
    source: {
      baseManifestPath: join(root, "base.json"),
      baseManifestSha256: "a".repeat(64),
      baseManifestSchemaVersion: 1,
      enrichedManifestPath: join(root, "enriched.json"),
      enrichedManifestSha256: "b".repeat(64),
      sizedManifestPath: join(root, "sized.json"),
      sizedManifestSha256: "c".repeat(64),
      poolRegistryPath: join(root, "pools.json"),
      poolRegistrySha256: "d".repeat(64),
      poolRegistrySchema: "pool_record_array_v1",
      blockTimesDatabasePath: join(root, "blocks.sqlite"),
      blockTimesDatabaseSha256: "e".repeat(64),
      pricingDatabasePath: pricingPath,
      pricingDatabaseSha256: sha256(readFileSync(pricingPath)),
    },
    cases: Object.fromEntries(definitions.map((row) => [row.caseId, attribution(row)])),
  });
  writeJson(feesPath, {
    schemaVersion: 1,
    generatedAt: 126,
    methodology: "fixture exact historical base fees",
    blocks: [
      { blockNumber: 99, baseFeePerGasWei: "1000000000" },
      { blockNumber: 110, baseFeePerGasWei: "1000000000" },
    ],
  });
  return {
    entryManifestPath,
    entryReportPath,
    exitManifestPath,
    exitReportPath,
    attributionPath,
    pricingPath,
    feesPath,
    outputPath,
    paths: {
      entryManifestPath,
      entryReportPath,
      exitManifestPath,
      exitReportPath,
      attributionSidecarPath: attributionPath,
      pricingDatabasePath: pricingPath,
      blockFeeIndexPath: feesPath,
      outputPath,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function entryCase(caseId: string, token: number, pool: number): OracleCase {
  return {
    caseId,
    ammVersion: "v2",
    blockNumber: 99,
    poolAddress: address(pool),
    tokenAddress: address(token),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "12500000000000000",
    selection: {
      entryAt: 1_010_000,
      notionalUsdE8: "2500000000",
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
      chainlinkRoundId: "1",
      chainlinkAnswerE8: "200000000000",
      chainlinkBlockNumber: 95,
      chainlinkUpdatedAt: 1_000,
      chainlinkAgeSeconds: 10,
    },
  };
}

function entryResult(input: OracleCase): OracleCaseResult {
  return {
    input,
    status: "complete",
    actorAddress: address(900),
    amountInRaw: input.amountInRaw,
    quoteSpentRaw: input.amountInRaw,
    entryFillBps: 10_000,
    expectedBuyAmountRaw: "1000",
    tokenReceivedRaw: "1000",
    buyOutputVsExpectedBps: 10_000,
    expectedSellAmountRaw: "1",
    sellProceedsRaw: "1",
    sellOutputVsExpectedBps: 10_000,
    quoteRecoveredRaw: "1",
    roundTripReturnBps: 0,
    roundTripLossBps: 0,
    transactions: [transaction("approve_quote", "50000"), transaction("buy", "100000")],
    error: null,
  };
}

function exitResult(
  input: OracleExitCase,
  status: OracleExitResult["status"],
  recovered: string | null,
): OracleExitResult {
  const transactions = status === "complete"
    ? [transaction("approve_token", "40000"), transaction("sell", "80000")]
    : [transaction("approve_token", "40000"), transaction("sell", "50000", false)];
  return {
    input,
    status,
    actorAddress: address(900),
    forkBlockNumber: input.exitBlockNumber,
    deployment: null,
    balanceSeed: null,
    tokenAmountAttemptedRaw: input.tokenAmountRaw,
    tokenBalanceBeforeSellRaw: input.tokenAmountRaw,
    tokenAmountSoldRaw: status === "complete" ? input.tokenAmountRaw : null,
    tokenAmountRemainingRaw: status === "complete" ? "0" : input.tokenAmountRaw,
    expectedWethRaw: recovered,
    wethRecoveredRaw: recovered,
    sellOutputVsExpectedBps: status === "complete" ? 10_000 : null,
    quoteError: null,
    transactions,
    transferabilityCaveat: "fixture",
    error: status === "complete" ? null : "fixture failure",
  };
}

function transaction(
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

function attribution(row: {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "skipped_control";
  readonly ordinal: number | null;
  readonly split: "development" | "evaluation";
}) {
  return {
    pairId: row.pairId,
    choiceEventId: row.pairId.replace("pair", "event"),
    actor: { address: address(900), transactionHash: `0x${"2".repeat(64)}`, transactionIndex: 1 },
    role: row.role,
    controlOrdinal: row.ordinal,
    chronologySplit: row.split,
    causalFeatures: {
      cutoffBlock: 99,
      poolAgeBlocks: 10,
      priorSwapsWindow: 2,
      priorBuysWindow: 2,
      priorSellsWindow: 0,
      priorRoutingRecipientsWindow: 2,
      buyShareBps: 10_000,
      lastSwapBlock: 98,
      lastSwapRecencyBlocks: 1,
    },
    sourceSampleScore: null,
    registryMetadata: {
      feeBps: 30,
      createdBlock: 90,
      createdTxHash: `0x${"3".repeat(64)}`,
      registrySource: "factory_log",
      validationStatus: "validated_against_frozen_pool_registry",
    },
    pricingProvenance: {
      notionalUsdE8: "2500000000",
      causalSizingBlockNumber: 99,
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
      chainlinkRoundId: "1",
      chainlinkAnswerE8: "200000000000",
      chainlinkBlockNumber: 95,
      chainlinkUpdatedAt: 1_000,
      chainlinkAgeSeconds: 10,
      conservativeEntryTimestampMs: 1_010_000,
      conservativeEntryTimestampSeconds: 1_010,
      blockTimeSampleBlockNumber: 100,
      blockTimeSampleLagBlocks: 1,
    },
  };
}

function createPricingDatabase(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE chainlink_rounds (
      feed_address TEXT NOT NULL,
      round_id TEXT NOT NULL,
      answer_e8 TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      PRIMARY KEY(feed_address, round_id)
    );
  `);
  const insert = database.prepare("INSERT INTO chainlink_rounds VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run(CHAINLINK_ETH_USD_PROXY.toLowerCase(), "1", "200000000000", 1_000, 95, `0x${"4".repeat(64)}`, 0);
  insert.run(CHAINLINK_ETH_USD_PROXY.toLowerCase(), "2", "220000000000", 1_090, 109, `0x${"5".repeat(64)}`, 0);
  database.close();
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function setEntryManifestBlock(fixture: Fixture, blockNumber: number): void {
  const manifest = readJson<OracleManifest>(fixture.entryManifestPath);
  const cases = manifest.cases.map((row) => ({ ...row, blockNumber }));
  writeJson(fixture.entryManifestPath, { ...manifest, cases });
  const report = readJson<Record<string, unknown>>(fixture.entryReportPath);
  report.sourceManifestSha256 = manifestCasesSha256(cases);
  report.results = (report.results as OracleCaseResult[]).map((row) => ({
    ...row,
    input: cases.find((candidate) => candidate.caseId === row.input.caseId)!,
  }));
  writeJson(fixture.entryReportPath, report);
}

function setExitPlanEntryBlock(fixture: Fixture, entryBlockNumber: number): void {
  const manifest = readJson<OracleExitManifest>(fixture.exitManifestPath);
  const cases = manifest.cases.map((row) => ({ ...row, entryBlockNumber }));
  writeJson(fixture.exitManifestPath, { ...manifest, cases });
  const report = readJson<Record<string, unknown>>(fixture.exitReportPath);
  report.sourceManifestSha256 = manifestCasesSha256(cases);
  report.results = (report.results as OracleExitResult[]).map((row) => ({
    ...row,
    input: cases.find((candidate) => candidate.caseId === row.input.caseId)!,
  }));
  writeJson(fixture.exitReportPath, report);
}

function addBlockFee(fixture: Fixture, blockNumber: number, baseFeePerGasWei: string): void {
  const index = readJson<{ readonly blocks: readonly Record<string, unknown>[] } & Record<string, unknown>>(fixture.feesPath);
  writeJson(fixture.feesPath, {
    ...index,
    blocks: [...index.blocks, { blockNumber, baseFeePerGasWei }],
  });
}

function setEntryFailure(
  fixture: Fixture,
  caseId: string,
  status: OracleCaseResult["status"],
  transactions: readonly OracleTransactionResult[],
): void {
  const report = readJson<Record<string, unknown>>(fixture.entryReportPath);
  report.results = (report.results as OracleCaseResult[]).map((row) => row.input.caseId === caseId
    ? {
        ...row,
        status,
        quoteSpentRaw: null,
        tokenReceivedRaw: null,
        transactions,
        error: "fixture entry failure",
      }
    : row);
  writeJson(fixture.entryReportPath, report);
}

function removeExitCase(fixture: Fixture, caseId: string): void {
  const manifest = readJson<OracleExitManifest>(fixture.exitManifestPath);
  const cases = manifest.cases.filter((row) => row.caseId !== caseId);
  writeJson(fixture.exitManifestPath, { ...manifest, cases });
  const report = readJson<Record<string, unknown>>(fixture.exitReportPath);
  report.sourceManifestSha256 = manifestCasesSha256(cases);
  report.results = (report.results as OracleExitResult[]).filter((row) => row.input.caseId !== caseId);
  writeJson(fixture.exitReportPath, report);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
