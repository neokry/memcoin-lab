import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { Address } from "viem";
import {
  aggregateDatasetRows,
  auditDataset,
  mergeDatasetAggregates,
  type ResearchDatasetRow,
} from "../src/research/audit-dataset.js";
import type { ExecutionDecision, ReturnHorizonLabel, VetoReason } from "../src/research/types.js";

const POOL = "0x0000000000000000000000000000000000000010";

test("pure aggregation counts complete returns and execution vetoes", () => {
  const strict = decision(false, ["unknown_token_tax", "unknown_sellability"]);
  const rows = [
    row("v2", [1, 3], strict, decision(true, [])),
    row("v2", null, null, decision(false, ["missing_liquidity"])),
  ];

  const audit = aggregateDatasetRows(rows);
  assert.equal(audit.poolCount, 2);
  assert.equal(audit.pointCount, 3);
  assert.equal(audit.labelCount, 1);
  assert.equal(audit.horizons.m5.completeCount, 1);
  assert.equal(audit.horizons.m5.incompleteCount, 0);
  assert.deepEqual(audit.horizons.m5.finalReturn, { count: 1, min: 1, max: 1, mean: 1 });
  assert.equal(audit.horizons.h1.completeCount, 0);
  assert.equal(audit.horizons.h1.finalReturn.mean, null);
  assert.equal(audit.execution.strict.acceptedCount, 0);
  assert.equal(audit.execution.strict.unavailableCount, 1);
  assert.equal(audit.execution.strict.vetoCounts.unknown_token_tax, 1);
  assert.equal(audit.execution.sensitivity.acceptedCount, 1);
  assert.equal(audit.execution.sensitivity.vetoCounts.missing_liquidity, 1);
});

test("streams gzip partitions and writes an atomic JSON report", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "dataset-audit-"));
  try {
    await mkdir(resolve(root, "v2"));
    await mkdir(resolve(root, "v3"));
    await writeBatch(resolve(root, "v2", "batch-00000.jsonl.gz"), [row("v2", [0.5, 1], null, decision(true, []))]);
    await writeBatch(resolve(root, "v3", "batch-00000.jsonl.gz"), [row("v3", [2, 4], decision(false, ["unsupported_v3_quote"]), null)]);
    const output = resolve(root, "audit.json");

    const report = await auditDataset(root, output);
    assert.deepEqual(report.files, { total: 2, v2: 1, v3: 1 });
    assert.equal(report.total.poolCount, 2);
    assert.equal(report.total.pointCount, 5);
    assert.equal(report.byVersion.v2.poolCount, 1);
    assert.equal(report.byVersion.v3.execution.strict.vetoCounts.unsupported_v3_quote, 1);
    const persisted = JSON.parse(await readFile(output, "utf8")) as typeof report;
    assert.deepEqual(persisted.total, report.total);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("merges partition aggregates with weighted return statistics", () => {
  const left = aggregateDatasetRows([row("v2", [1, 1], decision(true, []), null)]);
  const right = aggregateDatasetRows([
    row("v2", [3, 1], decision(false, ["excessive_price_impact"]), null),
    row("v3", null, null, null),
  ]);

  const merged = mergeDatasetAggregates(left, right);

  assert.equal(merged.poolCount, 3);
  assert.equal(merged.horizons.m5.finalReturn.mean, 2);
  assert.equal(merged.execution.strict.evaluatedCount, 2);
  assert.equal(merged.execution.strict.vetoCounts.excessive_price_impact, 1);
});

async function writeBatch(path: string, rows: readonly ResearchDatasetRow[]): Promise<void> {
  const jsonl = `${rows.map((value) => JSON.stringify(value)).join("\n")}\n`;
  await writeFile(path, gzipSync(jsonl));
}

function row(
  ammVersion: "v2" | "v3",
  returns: readonly [m5: number, h1: number] | null,
  strict: ExecutionDecision | null,
  sensitivity: ExecutionDecision | null,
): ResearchDatasetRow {
  const poolAddress = POOL as Address;
  const complete = returns === null ? null : lifecycle(poolAddress, returns);
  return {
    schemaVersion: 1,
    pool: {
      address: poolAddress,
      factoryAddress: "0x0000000000000000000000000000000000000020",
      ammVersion,
      token0: "0x0000000000000000000000000000000000000030",
      token1: "0x0000000000000000000000000000000000000040",
      feeBps: 30,
      createdBlock: 1,
      createdTxHash: null,
      source: "factory_log",
    },
    collectionEndAt: 10,
    points: Array.from({ length: returns === null ? 0 : Math.ceil(returns[1]) }, (_, index) => ({
      poolAddress,
      tokenAddress: "0x0000000000000000000000000000000000000030",
      quoteAddress: "0x0000000000000000000000000000000000000040",
      ammVersion,
      observedAt: index,
      blockNumber: index,
      transactionIndex: 0,
      logIndex: 0,
      eventName: "swap" as const,
      tokenIs0: true,
      priceQuoteRaw: 1,
      reserveTokenRaw: null,
      reserveQuoteRaw: null,
      activeLiquidityRaw: null,
      sqrtPriceX96: null,
      swapTokenDeltaRaw: null,
      swapQuoteDeltaRaw: null,
    })),
    lifecycle: complete,
    execution: { referenceReserveShareBps: 10, strict, sensitivity },
  };
}

function lifecycle(poolAddress: Address, returns: readonly [number, number]) {
  return {
    poolAddress,
    entryAt: 0,
    entryBlock: 0,
    entryPriceQuoteRaw: 1,
    observationCount: 1,
    horizons: {
      m5: horizon(true, returns[0]),
      h1: horizon(false, returns[1]),
      h6: horizon(true, returns[1]),
    },
    deadAtEnd: false,
  };
}

function horizon(complete: boolean, value: number): ReturnHorizonLabel {
  return {
    horizonMs: 1,
    complete,
    finalReturn: value,
    maxReturn: value + 1,
    minReturn: value - 1,
    maxDrawdown: -0.25,
    hit2xBeforeMinus50: value >= 1,
  };
}

function decision(accepted: boolean, vetoes: readonly VetoReason[]): ExecutionDecision {
  return {
    accepted,
    vetoes,
    expectedAmountOutRaw: accepted ? "1" : null,
    minimumAmountOutRaw: accepted ? "1" : null,
    priceImpactBps: accepted ? 10 : null,
  };
}
