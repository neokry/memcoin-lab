import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { enrichSearcherMatchedReplay } from "../src/research/enrich-searcher-matched-replay.js";

test("enriches V3 cases with deterministic fee tiers and frozen registry provenance", () => {
  const fixture = createFixture("v3", 100);
  const first = enrichSearcherMatchedReplay(paths(fixture));
  const second = enrichSearcherMatchedReplay(paths(fixture));

  assert.deepEqual(first, second);
  assert.equal(first.cases.length, 2);
  assert.ok(first.cases.every((candidate) => candidate.feeTier === 10_000));
  assert.ok(first.cases.every((candidate) => candidate.feeTierStatus === "resolved_from_frozen_pool_registry"));
  assert.ok(first.cases.every((candidate) => candidate.oracleInputStatus === "ready_for_v3_exact_probe"));
  assert.ok(first.cases.every((candidate) => candidate.poolMetadata.feeBps === 100));
  assert.ok(first.cases.every((candidate) => candidate.poolMetadata.createdBlock === 90));
  assert.ok(first.cases.every((candidate) => candidate.poolMetadata.validationStatus
    === "validated_against_frozen_pool_registry"));
  assert.equal(first.cases[0]!.caseId, fixture.manifest.cases[0]!.caseId);
  assert.equal(first.cases[0]!.pairId, fixture.manifest.cases[0]!.pairId);
  assert.deepEqual(first.cases[0]!.causalFeatures, fixture.manifest.cases[0]!.causalFeatures);
  assert.equal(first.source.poolRegistrySha256, sha256(readFileSync(fixture.registryPath)));
  assert.equal(first.source.entryManifestSha256, sha256(readFileSync(fixture.manifestPath)));
});

test("keeps V2 fee tier null while attaching validated V2 fee metadata", () => {
  const fixture = createFixture("v2", 30);
  const enriched = enrichSearcherMatchedReplay(paths(fixture));

  assert.ok(enriched.cases.every((candidate) => candidate.feeTier === null));
  assert.ok(enriched.cases.every((candidate) => candidate.feeTierStatus === "not_applicable_v2"));
  assert.ok(enriched.cases.every((candidate) => candidate.oracleInputStatus === "ready_for_v2_exact_probe"));
  assert.ok(enriched.cases.every((candidate) => candidate.poolMetadata.feeBps === 30));
  assert.equal(enriched.enrichment.v2FeeRepresentation, "fee_bps_with_null_fee_tier");
});

test("fails closed on pool version, token, creation, and fee mismatches", () => {
  const version = createFixture("v3", 100);
  mutateRegistry(version, (rows) => rows.map((row) => ({ ...row, ammVersion: "v2" })));
  assert.throws(() => enrichSearcherMatchedReplay(paths(version)), /version mismatch/u);

  const tokens = createFixture("v3", 100);
  mutateRegistry(tokens, (rows) => rows.map((row) => ({ ...row, token1: address(99) })));
  assert.throws(() => enrichSearcherMatchedReplay(paths(tokens)), /token mismatch/u);

  const creation = createFixture("v3", 100);
  mutateRegistry(creation, (rows) => rows.map((row) => ({ ...row, createdBlock: 101 })));
  assert.throws(() => enrichSearcherMatchedReplay(paths(creation)), /after entry block/u);

  const fee = createFixture("v3", 100);
  mutateRegistry(fee, (rows) => rows.map((row) => ({ ...row, feeBps: 0.001 })));
  assert.throws(() => enrichSearcherMatchedReplay(paths(fee)), /valid integer V3 fee tier/u);
});

test("fails closed on duplicate and missing pool addresses and registry schema mismatch", () => {
  const duplicate = createFixture("v2", 30);
  mutateRegistry(duplicate, (rows) => [...rows, { ...rows[0]!, token0: address(77) }]);
  assert.throws(() => enrichSearcherMatchedReplay(paths(duplicate)), /Duplicate pool registry address/u);

  const missing = createFixture("v2", 30);
  mutateRegistry(missing, (rows) => rows.slice(0, 1));
  assert.throws(() => enrichSearcherMatchedReplay(paths(missing)), /Missing pool registry address/u);

  const schema = createFixture("v2", 30);
  writeFileSync(schema.registryPath, JSON.stringify({ pools: schema.registry }));
  assert.throws(() => enrichSearcherMatchedReplay(paths(schema)), /schema mismatch/u);
});

test("does not mutate source artifacts and refuses source overwrite", () => {
  const fixture = createFixture("v3", 100);
  const manifestBefore = readFileSync(fixture.manifestPath);
  const registryBefore = readFileSync(fixture.registryPath);

  enrichSearcherMatchedReplay({ ...paths(fixture), outputPath: fixture.outputPath });

  assert.deepEqual(readFileSync(fixture.manifestPath), manifestBefore);
  assert.deepEqual(readFileSync(fixture.registryPath), registryBefore);
  assert.ok(readFileSync(fixture.outputPath, "utf8").endsWith("\n"));
  assert.throws(() => enrichSearcherMatchedReplay({
    ...paths(fixture),
    outputPath: fixture.registryPath,
  }), /may not overwrite a source artifact/u);
});

interface Fixture {
  readonly manifestPath: string;
  readonly registryPath: string;
  readonly outputPath: string;
  readonly manifest: ReturnType<typeof matchedManifest>;
  registry: ReturnType<typeof poolRecord>[];
}

function createFixture(ammVersion: "v2" | "v3", feeBps: number): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-pool-enrichment-"));
  const manifestPath = join(root, "matched.json");
  const registryPath = join(root, "pools.json");
  const outputPath = join(root, "enriched.json");
  const manifest = matchedManifest(ammVersion);
  const registry = [
    poolRecord(101, 2, ammVersion, feeBps, 1),
    poolRecord(102, 3, ammVersion, feeBps, 2),
  ];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(registryPath, JSON.stringify(registry));
  return { manifestPath, registryPath, outputPath, manifest, registry };
}

function matchedManifest(ammVersion: "v2" | "v3") {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_750_000_000_000,
    fixedQuoteAmountRaw: "25000000000000000",
    quoteAddress: QUOTE_TOKENS.weth,
    cases: [
      replayCase("pair-1-selected", "selected" as const, null, 101, 2, ammVersion),
      replayCase("pair-1-control-1", "skipped_control" as const, 1, 102, 3, ammVersion),
    ],
  };
}

function replayCase(
  caseId: string,
  role: "selected" | "skipped_control",
  controlOrdinal: number | null,
  pool: number,
  token: number,
  ammVersion: "v2" | "v3",
) {
  return {
    caseId,
    pairId: "pair-1",
    role,
    controlOrdinal,
    chronologySplit: "development",
    actorAddress: address(1),
    choiceEventId: "event-1",
    actorTransactionHash: hash(10),
    actorTransactionIndex: 2,
    ammVersion,
    blockNumber: 100,
    poolAddress: address(pool),
    tokenAddress: address(token),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "25000000000000000",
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
    sourceSampleScore: "a".repeat(64),
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: ammVersion === "v2"
      ? "not_applicable_v2"
      : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: ammVersion === "v2"
      ? "ready_for_v2_exact_probe"
      : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function poolRecord(
  pool: number,
  token: number,
  ammVersion: "v2" | "v3",
  feeBps: number,
  tx: number,
) {
  return {
    address: address(pool),
    factoryAddress: address(200),
    ammVersion,
    token0: QUOTE_TOKENS.weth,
    token1: address(token),
    feeBps,
    createdBlock: 90,
    createdTxHash: hash(tx),
    source: "factory_log",
  };
}

function mutateRegistry(
  fixture: Fixture,
  mutate: (rows: Fixture["registry"]) => Fixture["registry"],
): void {
  fixture.registry = mutate(fixture.registry);
  writeFileSync(fixture.registryPath, JSON.stringify(fixture.registry));
}

function paths(fixture: Fixture) {
  return {
    entryManifestPath: fixture.manifestPath,
    poolRegistryPath: fixture.registryPath,
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function address(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, "0")}`;
}
