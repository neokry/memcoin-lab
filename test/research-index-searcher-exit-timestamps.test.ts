import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { parseOracleExitManifest, type OracleExitManifest } from "../src/oracle/types.js";
import {
  annotateSearcherExitTimestamps,
  indexSearcherExitTimestamps,
  type ExitTimestampSource,
} from "../src/research/index-searcher-exit-timestamps.js";

const TOKEN = "0x1111111111111111111111111111111111111111";
const POOL_A = "0x2222222222222222222222222222222222222222";
const POOL_B = "0x3333333333333333333333333333333333333333";

test("annotates unique exit blocks in bounded batches while preserving case content and order", async () => {
  const manifest = fixtureManifest();
  const calls: number[][] = [];
  const sleeps: number[] = [];
  const result = await annotateSearcherExitTimestamps(manifest, {
    async getBlockTimestamps(blocks) {
      calls.push([...blocks]);
      return blocks.map((block) => block * 1_000);
    },
  }, {
    batchSize: 2,
    batchDelayMs: 7,
    sleep: async (milliseconds) => { sleeps.push(milliseconds); },
  });

  assert.deepEqual(calls, [[110, 120], [130]]);
  assert.deepEqual(sleeps, [7]);
  assert.equal(result.generatedAt, manifest.generatedAt);
  assert.deepEqual(result.cases.map((candidate) => candidate.caseId), manifest.cases.map((candidate) => candidate.caseId));
  assert.deepEqual(result.cases.map((candidate) => candidate.exitAt), [130_000, 110_000, 130_000, 120_000]);
  result.cases.forEach((candidate, index) => {
    const { exitAt: _exitAt, ...withoutTimestamp } = candidate;
    assert.deepEqual(withoutTimestamp, manifest.cases[index]);
  });
  assert.deepEqual(parseOracleExitManifest(result), result);
});

test("retries invalid and failed batches with exponential backoff", async () => {
  let attempt = 0;
  const sleeps: number[] = [];
  const result = await annotateSearcherExitTimestamps(fixtureManifest(), {
    async getBlockTimestamps(blocks) {
      attempt += 1;
      if (attempt === 1) throw new Error("temporary failure");
      if (attempt === 2) return [];
      return blocks.map((block) => block * 1_000);
    },
  }, {
    batchSize: 10,
    batchDelayMs: 0,
    maxAttempts: 3,
    retryBaseDelayMs: 5,
    sleep: async (milliseconds) => { sleeps.push(milliseconds); },
  });

  assert.equal(attempt, 3);
  assert.deepEqual(sleeps, [5, 10]);
  assert.equal(result.cases[0]?.exitAt, 130_000);
});

test("fails closed for incomplete, non-positive, and unsafe timestamp responses", async (t) => {
  const invalidResponses: readonly [string, readonly number[], RegExp][] = [
    ["incomplete", [110_000], /returned 1 results for 3 requested blocks/u],
    ["non-positive", [110_000, 0, 130_000], /positive safe integer/u],
    ["unsafe", [110_000, Number.MAX_SAFE_INTEGER + 1, 130_000], /positive safe integer/u],
  ];
  for (const [name, response, expected] of invalidResponses) {
    await t.test(name, async () => {
      await assert.rejects(
        annotateSearcherExitTimestamps(fixtureManifest(), {
          async getBlockTimestamps() { return [...response]; },
        }, { batchSize: 10, maxAttempts: 1, batchDelayMs: 0 }),
        expected,
      );
    });
  }
});

test("rejects unbounded options before querying the timestamp source", async () => {
  let called = false;
  await assert.rejects(
    annotateSearcherExitTimestamps(fixtureManifest(), {
      async getBlockTimestamps() { called = true; return []; },
    }, { batchSize: 101 }),
    /batchSize.*no greater than 100/u,
  );
  assert.equal(called, false);
});

test("writes a validated artifact without changing the source", async () => {
  const directory = mkdtempSync(join(tmpdir(), "searcher-exit-timestamps-"));
  const sourcePath = join(directory, "source.json");
  const outputPath = join(directory, "output.json");
  try {
    writeJson(sourcePath, fixtureManifest());
    const before = readFileSync(sourcePath);
    const result = await indexSearcherExitTimestamps({
      sourcePath,
      outputPath,
      timestampSource: exactSource(),
      options: { batchDelayMs: 0 },
    });
    assert.deepEqual(readFileSync(sourcePath), before);
    assert.deepEqual(JSON.parse(readFileSync(outputPath, "utf8")), result);
    assert.ok(readFileSync(outputPath, "utf8").endsWith("\n"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects direct and hard-link output aliases, including the atomic temp path", async (t) => {
  for (const aliasKind of ["direct", "hard-link", "temporary"] as const) {
    await t.test(aliasKind, async () => {
      const directory = mkdtempSync(join(tmpdir(), "searcher-exit-alias-"));
      const sourcePath = join(directory, "source.json");
      const outputPath = aliasKind === "direct" ? sourcePath : join(directory, "output.json");
      try {
        writeJson(sourcePath, fixtureManifest());
        if (aliasKind === "hard-link") linkSync(sourcePath, outputPath);
        if (aliasKind === "temporary") linkSync(sourcePath, `${outputPath}.tmp`);
        await assert.rejects(
          indexSearcherExitTimestamps({ sourcePath, outputPath, timestampSource: exactSource() }),
          /must not overwrite or alias/u,
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("does not write output when the source changes during RPC collection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "searcher-exit-mutated-"));
  const sourcePath = join(directory, "source.json");
  const outputPath = join(directory, "output.json");
  try {
    writeJson(sourcePath, fixtureManifest());
    await assert.rejects(
      indexSearcherExitTimestamps({
        sourcePath,
        outputPath,
        timestampSource: {
          async getBlockTimestamps(blocks) {
            writeFileSync(sourcePath, `${readFileSync(sourcePath, "utf8")} `, "utf8");
            return blocks.map((block) => block * 1_000);
          },
        },
        options: { batchSize: 10, batchDelayMs: 0 },
      }),
      /changed while indexing timestamps/u,
    );
    assert.throws(() => readFileSync(outputPath), /ENOENT/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixtureManifest(): OracleExitManifest {
  return parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_784_004_792_436,
    cases: [
      exitCase("case-c", POOL_A, 130, "b30", 10_000),
      exitCase("case-a", POOL_B, 110, "b10"),
      exitCase("case-c-control", POOL_B, 130, "b30"),
      exitCase("case-b", POOL_A, 120, "b20", 10_000),
    ],
  });
}

function exitCase(caseId: string, poolAddress: string, exitBlockNumber: number, horizonKey: string, feeTier?: number) {
  return {
    caseId,
    ammVersion: feeTier === undefined ? "v2" : "v3",
    entryBlockNumber: 99,
    exitBlockNumber,
    poolAddress,
    tokenAddress: TOKEN,
    quoteAddress: QUOTE_TOKENS.weth,
    tokenAmountRaw: "123456",
    ...(feeTier === undefined ? {} : { feeTier }),
    horizonKey,
  };
}

function exactSource(): ExitTimestampSource {
  return {
    async getBlockTimestamps(blocks) {
      return blocks.map((block) => block * 1_000);
    },
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
