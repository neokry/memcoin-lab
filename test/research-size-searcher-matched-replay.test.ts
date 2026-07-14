import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import {
  sizeSearcherMatchedReplay,
  type SizeSearcherMatchedReplayInput,
} from "../src/research/size-searcher-matched-replay.js";
import type {
  MatchedEntryReplayCase,
  MatchedEntryReplayManifest,
} from "../src/research/select-searcher-matched-replay.js";

test("sizes every matched role at a fixed historical USD notional with causal round provenance", async () => {
  const fixture = createFixture();
  try {
    addBlockTime(fixture, 104, 1_200_000);
    addBlockTime(fixture, 204, 1_300_000);
    addRound(fixture, { roundId: 1, answerE8: "200000000000", updatedAt: 1_190, blockNumber: 90 });
    addRound(fixture, { roundId: 2, answerE8: "250000000000", updatedAt: 1_290, blockNumber: 190 });
    finishFixture(fixture, manifest([
      matchedCase("pair-a-selected", "pair-a", "selected", null, 100, 1),
      matchedCase("pair-a-control", "pair-a", "skipped_control", 1, 100, 2),
      matchedCase("pair-b-selected", "pair-b", "selected", null, 200, 3),
      matchedCase("pair-b-control", "pair-b", "skipped_control", 1, 200, 4),
    ]));

    const first = await sizeSearcherMatchedReplay(paths(fixture));
    const second = await sizeSearcherMatchedReplay(paths(fixture));
    assert.deepEqual(first, second, "sizing must be deterministic for frozen inputs");
    assert.equal(first.generatedAt, 123_456);
    assert.equal(first.fixedNotionalUsdE8, "2500000000");
    assert.equal(first.amountInRawUnit, "weth_wei");
    assert.deepEqual(first.cases.map((row) => [row.caseId, row.pairId, row.role]), [
      ["pair-a-selected", "pair-a", "selected"],
      ["pair-a-control", "pair-a", "skipped_control"],
      ["pair-b-selected", "pair-b", "selected"],
      ["pair-b-control", "pair-b", "skipped_control"],
    ]);
    assert.deepEqual(first.cases.map((row) => row.amountInRaw), [
      "12500000000000000",
      "12500000000000000",
      "10000000000000000",
      "10000000000000000",
    ]);
    assert.deepEqual(first.cases[0]!.historicalUsdSizing, {
      notionalUsdE8: "2500000000",
      causalSizingBlockNumber: 99,
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
      chainlinkRoundId: "1",
      chainlinkAnswerE8: "200000000000",
      chainlinkBlockNumber: 90,
      chainlinkUpdatedAt: 1_190,
      chainlinkAgeSeconds: 10,
      conservativeEntryTimestampMs: 1_200_000,
      conservativeEntryTimestampSeconds: 1_200,
      blockTimeSampleBlockNumber: 104,
      blockTimeSampleLagBlocks: 5,
    });
    assert.match(first.source.entryManifestSha256, /^[0-9a-f]{64}$/u);
    assert.match(first.source.blockTimesDatabaseSha256, /^[0-9a-f]{64}$/u);
    assert.match(first.source.pricingDatabaseSha256, /^[0-9a-f]{64}$/u);
    assert.equal(first.source.templateFixedQuoteAmountRaw, "25000000000000000");

    const persisted = JSON.parse(readFileSync(fixture.outputPath, "utf8")) as unknown;
    assert.deepEqual(persisted, first);
  } finally {
    fixture.cleanup();
  }
});

test("uses the latest round satisfying both block and timestamp cutoffs", async () => {
  const fixture = createFixture();
  try {
    addBlockTime(fixture, 100, 1_200_999);
    addRound(fixture, { roundId: 1, answerE8: "200000000000", updatedAt: 1_100, blockNumber: 80 });
    addRound(fixture, { roundId: 2, answerE8: "210000000000", updatedAt: 1_150, blockNumber: 90, logIndex: 1 });
    addRound(fixture, { roundId: 3, answerE8: "220000000000", updatedAt: 1_201, blockNumber: 95 });
    addRound(fixture, { roundId: 4, answerE8: "230000000000", updatedAt: 1_190, blockNumber: 101 });
    finishFixture(fixture, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));

    const result = await sizeSearcherMatchedReplay({
      ...paths(fixture),
      fixedNotionalUsdE8: 10n * 100_000_000n,
    });
    assert.ok(result.cases.every((row) => row.historicalUsdSizing.chainlinkRoundId === "2"));
    assert.ok(result.cases.every((row) => row.historicalUsdSizing.conservativeEntryTimestampSeconds === 1_200));
    assert.ok(result.cases.every((row) => row.amountInRaw === "4761904761904761"));
  } finally {
    fixture.cleanup();
  }
});

test("fails closed on stale, missing, and excessively lagged source data without mutating inputs", async () => {
  const stale = createFixture();
  try {
    addBlockTime(stale, 100, 1_200_000);
    addRound(stale, { roundId: 1, answerE8: "200000000000", updatedAt: 1_000, blockNumber: 90 });
    finishFixture(stale, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));
    const before = sourceDigests(stale);
    writeFileSync(stale.outputPath, "existing output\n");
    await assert.rejects(sizeSearcherMatchedReplay({
      ...paths(stale),
      maximumPriceAgeSeconds: 199,
    }), /Stale Chainlink price.*age 200s/u);
    assert.deepEqual(sourceDigests(stale), before);
    assert.equal(readFileSync(stale.outputPath, "utf8"), "existing output\n");
  } finally {
    stale.cleanup();
  }

  const missing = createFixture();
  try {
    addBlockTime(missing, 100, 1_200_000);
    addRound(missing, { roundId: 1, answerE8: "200000000000", updatedAt: 1_201, blockNumber: 90 });
    finishFixture(missing, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));
    await assert.rejects(sizeSearcherMatchedReplay(paths(missing)), /Missing causal Chainlink/u);
  } finally {
    missing.cleanup();
  }

  const lagged = createFixture();
  try {
    addBlockTime(lagged, 126, 1_200_000);
    addRound(lagged, { roundId: 1, answerE8: "200000000000", updatedAt: 1_190, blockNumber: 90 });
    finishFixture(lagged, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));
    await assert.rejects(sizeSearcherMatchedReplay(paths(lagged)), /sample lag 27 exceeds 25 blocks/u);
  } finally {
    lagged.cleanup();
  }
});

test("fails closed on source schema and matched-pair gaps and protects source paths", async () => {
  const fixture = createFixture();
  try {
    addBlockTime(fixture, 100, 1_200_000);
    addRound(fixture, { roundId: 1, answerE8: "200000000000", updatedAt: 1_190, blockNumber: 90 });
    finishFixture(fixture, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));
    await assert.rejects(sizeSearcherMatchedReplay({
      ...paths(fixture),
      outputPath: fixture.pricingPath,
    }), /may not overwrite a source artifact/u);

    const broken = manifest([matchedCase("selected-only", "pair", "selected", null, 100, 1)]);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(broken)}\n`);
    await assert.rejects(sizeSearcherMatchedReplay(paths(fixture)), /one selected case and at least one control/u);
  } finally {
    fixture.cleanup();
  }

  const badSchema = createFixture();
  try {
    addBlockTime(badSchema, 100, 1_200_000);
    badSchema.pricing.exec("DROP TABLE chainlink_rounds; CREATE TABLE chainlink_rounds(feed_address TEXT)");
    finishFixture(badSchema, manifest([
      matchedCase("selected", "pair", "selected", null, 100, 1),
      matchedCase("control", "pair", "skipped_control", 1, 100, 2),
    ]));
    await assert.rejects(sizeSearcherMatchedReplay(paths(badSchema)), /schema is missing required columns/u);
  } finally {
    badSchema.cleanup();
  }
});

interface Fixture {
  readonly root: string;
  readonly manifestPath: string;
  readonly blockTimesPath: string;
  readonly pricingPath: string;
  readonly outputPath: string;
  readonly blockTimes: DatabaseSync;
  readonly pricing: DatabaseSync;
  finish(): void;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-replay-usd-"));
  const blockTimesPath = join(root, "block-times.sqlite");
  const pricingPath = join(root, "pricing.sqlite");
  const blockTimes = new DatabaseSync(blockTimesPath);
  blockTimes.exec("CREATE TABLE block_times(block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  const pricing = new DatabaseSync(pricingPath);
  pricing.exec(`
    CREATE TABLE chainlink_rounds(
      feed_address TEXT NOT NULL,
      round_id TEXT NOT NULL,
      answer_e8 TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL
    )
  `);
  let finished = false;
  return {
    root,
    manifestPath: join(root, "matched-entry.json"),
    blockTimesPath,
    pricingPath,
    outputPath: join(root, "sized-entry.json"),
    blockTimes,
    pricing,
    finish() {
      if (!finished) {
        pricing.close();
        blockTimes.close();
        finished = true;
      }
    },
    cleanup() {
      this.finish();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function addBlockTime(fixture: Fixture, blockNumber: number, timestampMs: number): void {
  fixture.blockTimes.prepare("INSERT INTO block_times VALUES (?, ?)").run(blockNumber, timestampMs);
}

function addRound(fixture: Fixture, input: {
  readonly roundId: number;
  readonly answerE8: string;
  readonly updatedAt: number;
  readonly blockNumber: number;
  readonly logIndex?: number;
}): void {
  fixture.pricing.prepare("INSERT INTO chainlink_rounds VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    CHAINLINK_ETH_USD_PROXY.toLowerCase(),
    String(input.roundId),
    input.answerE8,
    input.updatedAt,
    input.blockNumber,
    hash(input.roundId),
    input.logIndex ?? 0,
  );
}

function finishFixture(fixture: Fixture, value: MatchedEntryReplayManifest): void {
  writeFileSync(fixture.manifestPath, `${JSON.stringify(value)}\n`);
  fixture.finish();
}

function paths(fixture: Fixture): SizeSearcherMatchedReplayInput {
  return {
    entryManifestPath: fixture.manifestPath,
    blockTimesDatabasePath: fixture.blockTimesPath,
    pricingDatabasePath: fixture.pricingPath,
    outputPath: fixture.outputPath,
  };
}

function manifest(cases: readonly MatchedEntryReplayCase[]): MatchedEntryReplayManifest {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    fixedQuoteAmountRaw: "25000000000000000",
    quoteAddress: QUOTE_TOKENS.weth,
    cases,
  };
}

function matchedCase(
  caseId: string,
  pairId: string,
  role: "selected" | "skipped_control",
  controlOrdinal: number | null,
  blockNumber: number,
  index: number,
): MatchedEntryReplayCase {
  return {
    caseId,
    pairId,
    role,
    controlOrdinal,
    chronologySplit: "development",
    actorAddress: address(900),
    choiceEventId: `event-${pairId}`,
    actorTransactionHash: hash(900 + index),
    actorTransactionIndex: index,
    ammVersion: "v2",
    blockNumber,
    poolAddress: address(100 + index),
    tokenAddress: address(200 + index),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "25000000000000000",
    feeTier: null,
    causalFeatures: {
      cutoffBlock: blockNumber - 1,
      poolAgeBlocks: 10,
      priorSwapsWindow: 5,
      priorBuysWindow: 4,
      priorSellsWindow: 1,
      priorRoutingRecipientsWindow: 3,
      buyShareBps: 8_000,
      lastSwapBlock: blockNumber - 1,
      lastSwapRecencyBlocks: 1,
    },
    sourceSampleScore: role === "selected" ? null : "a".repeat(64),
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: "not_applicable_v2",
    oracleInputStatus: "ready_for_v2_exact_probe",
  };
}

function sourceDigests(fixture: Fixture): readonly string[] {
  return [fixture.manifestPath, fixture.blockTimesPath, fixture.pricingPath].map((path) =>
    createHash("sha256").update(readFileSync(path)).digest("hex"));
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
