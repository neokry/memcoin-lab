import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { Address } from "viem";
import { CHAIN_ID } from "../src/constants.js";
import type { OracleCase, OracleManifest } from "../src/oracle/types.js";
import type { ResearchDatasetRow } from "../src/research/audit-dataset.js";
import {
  aggregateCaseFeatures,
  aggregatePoolQuoteFlows,
  writeCohortFeatures,
} from "../src/research/build-cohort-features.js";
import type { NormalizedAmmPoint } from "../src/research/types.js";

const POOL_A = "0x000000000000000000000000000000000000000a" as Address;
const POOL_B = "0x000000000000000000000000000000000000000b" as Address;
const POOL_C = "0x000000000000000000000000000000000000000c" as Address;
const TOKEN = "0x0000000000000000000000000000000000000010" as Address;
const QUOTE = "0x0000000000000000000000000000000000000020" as Address;
const OTHER_QUOTE = "0x0000000000000000000000000000000000000021" as Address;
const DECISION_AT = 1_000_000;

test("aggregates signed raw quote flow without reading current or future observations", () => {
  const features = aggregateCaseFeatures(oracleCase(), [
    point(POOL_A, DECISION_AT - 50_000, "100"),
    point(POOL_A, DECISION_AT - 40_000, "-40"),
    point(POOL_A, DECISION_AT - 30_000, null),
    point(POOL_B, DECISION_AT - 20_000, "140"),
    point(POOL_A, DECISION_AT - 60_001, "10"),
    point(POOL_B, DECISION_AT - 60_001, "-100"),
    point(POOL_C, DECISION_AT - 600_000, "1000"),
    point(POOL_B, DECISION_AT, "999999"),
    point(POOL_B, DECISION_AT + 1, "999999"),
    point(POOL_B, DECISION_AT - 1, "999999", OTHER_QUOTE),
  ]);

  assert.equal(features.caseId, "profitability-a");
  assert.equal(features.decisionAt, DECISION_AT);
  assert.equal(features.decisionBlockNumber, 500);
  assert.deepEqual(features.lookbacks.s60.candidate, {
    poolAddress: POOL_A,
    absoluteQuoteFlowRaw: "140",
    positiveQuoteFlowRaw: "100",
    negativeAbsoluteQuoteFlowRaw: "40",
    activityCount: 3,
    buyFlowShareBps: 7142,
  });
  assert.equal(features.lookbacks.s60.candidateRankByQuoteFlow, 1);
  assert.equal(features.lookbacks.s60.leaderPool, POOL_A);
  assert.equal(features.lookbacks.s60.candidateIsLeader, true);

  assert.equal(features.lookbacks.m5.candidate.absoluteQuoteFlowRaw, "150");
  assert.equal(features.lookbacks.m5.candidateRankByQuoteFlow, 2);
  assert.equal(features.lookbacks.m5.leaderPool, POOL_B);
  assert.equal(features.lookbacks.m15.leaderPool, POOL_C);
});

test("pool aggregation uses address ordering for flow ties and null share for no flow", () => {
  const pools = aggregatePoolQuoteFlows([
    point(POOL_B, DECISION_AT - 1, null),
    point(POOL_A, DECISION_AT - 1, "0"),
  ], { decisionAt: DECISION_AT, lookbackMs: 60_000, quoteAddress: QUOTE });

  assert.deepEqual(pools.map((pool) => pool.poolAddress), [POOL_A, POOL_B]);
  assert.equal(pools[0]?.buyFlowShareBps, null);
  assert.equal(pools[1]?.activityCount, 1);

  const absentCandidate = aggregateCaseFeatures(oracleCase(), [point(POOL_B, DECISION_AT - 1, "1")]);
  assert.equal(absentCandidate.lookbacks.s60.candidate.absoluteQuoteFlowRaw, "0");
  assert.equal(absentCandidate.lookbacks.s60.candidateRankByQuoteFlow, null);
  assert.equal(absentCandidate.lookbacks.s60.candidateIsLeader, false);
});

test("streams gzip partitions and writes the cohort feature JSON atomically", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "cohort-features-"));
  try {
    const datasetRoot = resolve(root, "dataset");
    await mkdir(resolve(datasetRoot, "v2"), { recursive: true });
    await mkdir(resolve(datasetRoot, "v3"), { recursive: true });
    await writeBatch(resolve(datasetRoot, "v2", "batch-00000.jsonl.gz"), [
      datasetRow("v2", POOL_A, [point(POOL_A, DECISION_AT - 10, "7")]),
    ]);
    await writeBatch(resolve(datasetRoot, "v3", "batch-00000.jsonl.gz"), [
      datasetRow("v3", POOL_B, [point(POOL_B, DECISION_AT - 10, "9", QUOTE, "v3")]),
    ]);
    const cohortPath = resolve(root, "cohort.json");
    const outputPath = resolve(root, "features", "cohort-features.json");
    await writeFile(cohortPath, JSON.stringify(manifest()), "utf8");

    const report = await writeCohortFeatures({ cohortPath, datasetRoot, outputPath });
    const persisted = JSON.parse(await readFile(outputPath, "utf8")) as typeof report;

    assert.deepEqual(persisted, report);
    assert.equal(report.cases[0]?.lookbacks.s60.leaderPool, POOL_B);
    await assert.rejects(readFile(`${outputPath}.tmp`, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function oracleCase(): OracleCase {
  return {
    caseId: "profitability-a",
    ammVersion: "v2",
    blockNumber: 500,
    poolAddress: POOL_A,
    tokenAddress: TOKEN,
    quoteAddress: QUOTE,
    amountInRaw: "1",
    selection: { entryAt: DECISION_AT, cohortRole: "profitability" },
  };
}

function manifest(): OracleManifest {
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123, cases: [oracleCase()] };
}

function point(
  poolAddress: Address,
  observedAt: number,
  quoteDelta: string | null,
  quoteAddress: Address = QUOTE,
  ammVersion: "v2" | "v3" = "v2",
): NormalizedAmmPoint {
  return {
    poolAddress,
    tokenAddress: TOKEN,
    quoteAddress,
    ammVersion,
    observedAt,
    blockNumber: observedAt,
    transactionIndex: 0,
    logIndex: 0,
    eventName: quoteDelta === null ? "sync" : "swap",
    tokenIs0: true,
    priceQuoteRaw: null,
    reserveTokenRaw: null,
    reserveQuoteRaw: null,
    activeLiquidityRaw: null,
    sqrtPriceX96: null,
    swapTokenDeltaRaw: null,
    swapQuoteDeltaRaw: quoteDelta,
  };
}

function datasetRow(
  ammVersion: "v2" | "v3",
  poolAddress: Address,
  points: readonly NormalizedAmmPoint[],
): ResearchDatasetRow {
  return {
    schemaVersion: 1,
    pool: {
      address: poolAddress,
      factoryAddress: "0x0000000000000000000000000000000000000030",
      ammVersion,
      token0: TOKEN,
      token1: QUOTE,
      feeBps: 30,
      createdBlock: 1,
      createdTxHash: null,
      source: "research_seed",
    },
    collectionEndAt: DECISION_AT,
    points,
    lifecycle: null,
    execution: { referenceReserveShareBps: 100, strict: null, sensitivity: null },
  };
}

async function writeBatch(path: string, rows: readonly ResearchDatasetRow[]): Promise<void> {
  await writeFile(path, gzipSync(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`));
}
