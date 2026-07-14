import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import { buildSearcherOracleCases } from "../src/research/build-searcher-oracle-cases.js";

test("builds valid deterministic oracle cases and case-keyed attribution from frozen evidence", () => {
  const fixture = createFixture();
  try {
    const first = buildSearcherOracleCases(fixture.input);
    const second = buildSearcherOracleCases(fixture.input);
    assert.deepEqual(first, second);
    assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);
    assert.deepEqual(first.oracleManifest.cases.map((row) => [row.caseId, row.amountInRaw, row.feeTier]), [
      ["v2-selected", "12500000000000000", undefined],
      ["v2-control", "12500000000000000", undefined],
      ["v3-selected", "12500000000000000", 10_000],
      ["v3-control", "12500000000000000", 10_000],
    ]);
    assert.ok(first.oracleManifest.cases.every((row) => row.blockNumber === 99));
    assert.deepEqual(first.oracleManifest.cases[0]!.selection, {
      entryAt: 1_200_000,
      notionalUsdE8: "2500000000",
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
      chainlinkRoundId: "42",
      chainlinkAnswerE8: "200000000000",
      chainlinkBlockNumber: 95,
      chainlinkUpdatedAt: 1_190,
      chainlinkAgeSeconds: 10,
    });
    assert.deepEqual(Object.keys(first.attributionSidecar.cases), [
      "v2-selected", "v2-control", "v3-selected", "v3-control",
    ]);
    const selected = first.attributionSidecar.cases["v3-selected"]!;
    assert.equal(selected.pairId, "pair-v3");
    assert.equal(selected.choiceEventId, "event-v3");
    assert.equal(selected.actor.address, address(900));
    assert.equal(selected.role, "selected");
    assert.equal(selected.chronologySplit, "evaluation");
    assert.equal(selected.causalFeatures.cutoffBlock, 99);
    assert.equal(selected.registryMetadata.feeBps, 100);
    assert.equal(selected.pricingProvenance.chainlinkRoundId, "42");
    assert.equal(first.attributionSidecar.source.baseManifestSha256, sha256(readFileSync(fixture.basePath)));
    assert.equal(first.attributionSidecar.source.enrichedManifestSha256, sha256(readFileSync(fixture.enrichedPath)));
    assert.equal(first.attributionSidecar.source.sizedManifestSha256, sha256(readFileSync(fixture.sizedPath)));
    assert.deepEqual(JSON.parse(readFileSync(fixture.oraclePath, "utf8")), first.oracleManifest);
    assert.deepEqual(JSON.parse(readFileSync(fixture.sidecarPath, "utf8")), first.attributionSidecar);
  } finally {
    fixture.cleanup();
  }
});

test("rejects immutable identity mismatches and non-identical case sets", () => {
  const mismatch = createFixture();
  try {
    const enriched = readJson(mismatch.enrichedPath);
    enriched.cases[0]!.pairId = "wrong-pair";
    writeJson(mismatch.enrichedPath, enriched);
    assert.throws(() => buildSearcherOracleCases(mismatch.input), /immutable field mismatch.*pairId/u);
  } finally {
    mismatch.cleanup();
  }

  const missing = createFixture();
  try {
    const sized = readJson(missing.sizedPath);
    sized.cases.pop();
    writeJson(missing.sizedPath, sized);
    assert.throws(() => buildSearcherOracleCases(missing.input), /identical case sets/u);
  } finally {
    missing.cleanup();
  }

  const duplicate = createFixture();
  try {
    const enriched = readJson(duplicate.enrichedPath);
    enriched.cases.push(structuredClone(enriched.cases[0]!));
    writeJson(duplicate.enrichedPath, enriched);
    assert.throws(() => buildSearcherOracleCases(duplicate.input), /Duplicate caseId/u);
  } finally {
    duplicate.cleanup();
  }
});

test("rejects malformed base provenance, fee metadata, and historical pricing evidence", () => {
  const provenance = createFixture();
  try {
    const sized = readJson(provenance.sizedPath);
    sized.source.entryManifestSha256 = "0".repeat(64);
    writeJson(provenance.sizedPath, sized);
    assert.throws(() => buildSearcherOracleCases(provenance.input), /base provenance mismatch/u);
  } finally {
    provenance.cleanup();
  }

  const fee = createFixture();
  try {
    const enriched = readJson(fee.enrichedPath);
    const v3 = enriched.cases.find((row) => row.caseId === "v3-selected")!;
    v3.feeTier = 3_000;
    writeJson(fee.enrichedPath, enriched);
    assert.throws(() => buildSearcherOracleCases(fee.input), /Invalid enriched V3 fee tier/u);
  } finally {
    fee.cleanup();
  }

  const pricing = createFixture();
  try {
    const sized = readJson(pricing.sizedPath);
    sized.cases[0]!.amountInRaw = "1";
    writeJson(pricing.sizedPath, sized);
    assert.throws(() => buildSearcherOracleCases(pricing.input), /amountInRaw conversion mismatch/u);
  } finally {
    pricing.cleanup();
  }
});

test("does not mutate sources and rejects source or colliding output paths", () => {
  const fixture = createFixture();
  try {
    const before = [fixture.basePath, fixture.enrichedPath, fixture.sizedPath]
      .map((path) => readFileSync(path));
    buildSearcherOracleCases(fixture.input);
    assert.deepEqual([fixture.basePath, fixture.enrichedPath, fixture.sizedPath]
      .map((path) => readFileSync(path)), before);
    assert.throws(() => buildSearcherOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.basePath,
    }), /may not overwrite a source artifact/u);
    assert.throws(() => buildSearcherOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.oraclePath,
      attributionSidecarOutputPath: fixture.oraclePath,
    }), /outputs must be distinct/u);
  } finally {
    fixture.cleanup();
  }
});

interface Fixture {
  readonly basePath: string;
  readonly enrichedPath: string;
  readonly sizedPath: string;
  readonly oraclePath: string;
  readonly sidecarPath: string;
  readonly input: {
    readonly baseManifestPath: string;
    readonly enrichedManifestPath: string;
    readonly sizedManifestPath: string;
    readonly oracleManifestOutputPath: string;
    readonly attributionSidecarOutputPath: string;
  };
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-oracle-adapter-"));
  const basePath = join(root, "base.json");
  const enrichedPath = join(root, "enriched.json");
  const sizedPath = join(root, "sized.json");
  const oraclePath = join(root, "oracle.json");
  const sidecarPath = join(root, "attribution.json");
  const base = baseManifest();
  writeJson(basePath, base);
  const baseSha256 = sha256(readFileSync(basePath));
  writeJson(enrichedPath, enrichedManifest(base, basePath, baseSha256, root));
  writeJson(sizedPath, sizedManifest(base, basePath, baseSha256, root));
  return {
    basePath,
    enrichedPath,
    sizedPath,
    oraclePath,
    sidecarPath,
    input: {
      baseManifestPath: basePath,
      enrichedManifestPath: enrichedPath,
      sizedManifestPath: sizedPath,
      oracleManifestOutputPath: oraclePath,
      attributionSidecarOutputPath: sidecarPath,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function baseManifest() {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    fixedQuoteAmountRaw: "1000000000000000",
    quoteAddress: QUOTE_TOKENS.weth,
    cases: [
      replayCase("v2-selected", "pair-v2", "selected", null, "v2", 1, 11, "development"),
      replayCase("v2-control", "pair-v2", "skipped_control", 1, "v2", 2, 12, "development"),
      replayCase("v3-selected", "pair-v3", "selected", null, "v3", 3, 13, "evaluation"),
      replayCase("v3-control", "pair-v3", "skipped_control", 1, "v3", 4, 14, "evaluation"),
    ],
  };
}

function replayCase(
  caseId: string,
  pairId: string,
  role: "selected" | "skipped_control",
  controlOrdinal: number | null,
  ammVersion: "v2" | "v3",
  token: number,
  pool: number,
  chronologySplit: "development" | "evaluation",
) {
  return {
    caseId,
    pairId,
    role,
    controlOrdinal,
    chronologySplit,
    actorAddress: address(900),
    choiceEventId: pairId.replace("pair", "event"),
    actorTransactionHash: hash(900),
    actorTransactionIndex: 2,
    ammVersion,
    blockNumber: 100,
    poolAddress: address(pool),
    tokenAddress: address(token),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "1000000000000000",
    feeTier: null,
    causalFeatures: {
      cutoffBlock: 99,
      poolAgeBlocks: 10,
      priorSwapsWindow: 10,
      priorBuysWindow: 8,
      priorSellsWindow: 1,
      priorRoutingRecipientsWindow: 5,
      buyShareBps: 8_000,
      lastSwapBlock: 98,
      lastSwapRecencyBlocks: 2,
    },
    sourceSampleScore: role === "selected" ? null : "a".repeat(64),
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: ammVersion === "v2" ? "not_applicable_v2" : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: ammVersion === "v2" ? "ready_for_v2_exact_probe" : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function enrichedManifest(base: ReturnType<typeof baseManifest>, basePath: string, baseSha256: string, root: string) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: base.generatedAt,
    fixedQuoteAmountRaw: base.fixedQuoteAmountRaw,
    quoteAddress: base.quoteAddress,
    source: {
      entryManifestPath: basePath,
      entryManifestSha256: baseSha256,
      entryManifestSchemaVersion: 1,
      poolRegistryPath: join(root, "pools.json"),
      poolRegistrySha256: "b".repeat(64),
      poolRegistrySchema: "pool_record_array_v1",
    },
    enrichment: {
      feeTierConversion: "fee_bps_times_100",
      v2FeeRepresentation: "fee_bps_with_null_fee_tier",
      poolIdentityValidation: "address_version_token_pair_and_creation_block",
    },
    cases: base.cases.map((row, index) => ({
      ...structuredClone(row),
      feeTier: row.ammVersion === "v3" ? 10_000 : null,
      feeTierStatus: row.ammVersion === "v3" ? "resolved_from_frozen_pool_registry" : "not_applicable_v2",
      oracleInputStatus: row.ammVersion === "v3" ? "ready_for_v3_exact_probe" : "ready_for_v2_exact_probe",
      poolMetadata: {
        feeBps: row.ammVersion === "v3" ? 100 : 30,
        createdBlock: 90,
        createdTxHash: hash(index + 1),
        registrySource: "factory_log",
        validationStatus: "validated_against_frozen_pool_registry",
      },
    })),
  };
}

function sizedManifest(base: ReturnType<typeof baseManifest>, basePath: string, baseSha256: string, root: string) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: base.generatedAt,
    quoteAddress: base.quoteAddress,
    fixedNotionalUsdE8: "2500000000",
    amountInRawUnit: "weth_wei",
    source: {
      entryManifestPath: basePath,
      entryManifestSha256: baseSha256,
      entryManifestSchemaVersion: 1,
      templateFixedQuoteAmountRaw: base.fixedQuoteAmountRaw,
      blockTimesDatabasePath: join(root, "block-times.sqlite"),
      blockTimesDatabaseSha256: "c".repeat(64),
      pricingDatabasePath: join(root, "pricing.sqlite"),
      pricingDatabaseSha256: "d".repeat(64),
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
    },
    configuration: {
      maximumPriceAgeSeconds: 3_600,
      maximumTimestampSampleLagBlocks: 25,
      timestampLookup: "first_indexed_block_at_or_after_causal_cutoff",
      priceLookup: "latest_round_by_block_and_log_not_after_causal_cutoff_or_timestamp",
      conversion: "floor_usd_e8_times_1e18_div_chainlink_answer_e8",
    },
    cases: base.cases.map((row) => ({
      ...structuredClone(row),
      amountInRaw: "12500000000000000",
      historicalUsdSizing: {
        notionalUsdE8: "2500000000",
        causalSizingBlockNumber: 99,
        chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
        chainlinkRoundId: "42",
        chainlinkAnswerE8: "200000000000",
        chainlinkBlockNumber: 95,
        chainlinkUpdatedAt: 1_190,
        chainlinkAgeSeconds: 10,
        conservativeEntryTimestampMs: 1_200_000,
        conservativeEntryTimestampSeconds: 1_200,
        blockTimeSampleBlockNumber: 104,
        blockTimeSampleLagBlocks: 5,
      },
    })),
  };
}

type MutableJson = {
  source: Record<string, unknown>;
  cases: Array<Record<string, unknown>>;
};

function readJson(path: string): MutableJson {
  return JSON.parse(readFileSync(path, "utf8")) as MutableJson;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
