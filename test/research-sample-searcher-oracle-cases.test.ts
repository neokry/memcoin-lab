import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import {
  sampleSearcherOracleCases,
  type SampleSearcherOracleCasesInput,
} from "../src/research/sample-searcher-oracle-cases.js";

test("samples complete pairs deterministically by seeded SHA-256 score", () => {
  const fixture = createFixture();
  try {
    const input = { ...fixture.input, maximumPairs: 2, seed: "pilot-seed" };
    const first = sampleSearcherOracleCases(input);
    const second = sampleSearcherOracleCases(input);
    assert.deepEqual(first, second);
    assert.deepEqual(parseOracleManifest(first.oracleManifest), first.oracleManifest);

    const expectedPairs = ["pair-eval-a", "pair-eval-b", "pair-eval-c"]
      .map((pairId) => ({ pairId, score: score("pilot-seed", pairId) }))
      .sort((left, right) => left.score.localeCompare(right.score) || left.pairId.localeCompare(right.pairId))
      .slice(0, 2);
    assert.deepEqual(first.report.sampledPairs.map((row) => ({ pairId: row.pairId, score: row.samplingScore })), expectedPairs);
    assert.equal(first.report.counts.sampledPairs, 2);
    assert.equal(first.report.counts.sampledSelectedCases, 2);
    assert.equal(first.report.counts.sampledControlCases, 3);
    assert.equal(first.report.counts.excludedPairs.sampleLimit, 1);

    const emittedPairIds = new Set(Object.values(first.attributionSidecar.cases).map((row) => row.pairId));
    assert.deepEqual([...emittedPairIds].sort(), expectedPairs.map((row) => row.pairId).sort());
    for (const pairId of emittedPairIds) {
      const rows = Object.values(first.attributionSidecar.cases).filter((row) => row.pairId === pairId);
      assert.equal(rows.filter((row) => row.role === "selected").length, 1);
      assert.ok(rows.some((row) => row.role === "skipped_control"));
    }
    assert.equal(first.attributionSidecar.samplingSource.oracleManifestSha256, sha256(readFileSync(fixture.manifestPath)));
    assert.equal(first.report.source.attributionSidecarSha256, sha256(readFileSync(fixture.sidecarPath)));
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputManifestPath, "utf8")), first.oracleManifest);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputSidecarPath, "utf8")), first.attributionSidecar);
    assert.deepEqual(JSON.parse(readFileSync(fixture.outputReportPath, "utf8")), first.report);
  } finally {
    fixture.cleanup();
  }
});

test("filters whole pairs by split, price age, pair eligibility, and role eligibility", () => {
  const fixture = createFixture();
  try {
    const result = sampleSearcherOracleCases({
      ...fixture.input,
      maximumPairs: 10,
      seed: "filters",
      maximumChainlinkAgeSeconds: 100,
      eligiblePairIds: ["pair-eval-a", "pair-eval-b", "pair-eval-c"],
      eligibleCaseIdsByRole: {
        selected: ["pair-eval-a-selected", "pair-eval-b-selected", "pair-eval-c-selected"],
        skipped_control: ["pair-eval-a-control-1", "pair-eval-a-control-2"],
      },
    });
    assert.deepEqual(result.report.sampledPairs.map((row) => row.pairId), ["pair-eval-a"]);
    assert.equal(result.report.counts.excludedPairs.chronologySplit, 1);
    assert.equal(result.report.counts.excludedPairs.chainlinkPriceAge, 1);
    assert.equal(result.report.counts.excludedPairs.roleEligibility, 1);
    assert.equal(result.report.counts.sampledCases, 3);
  } finally {
    fixture.cleanup();
  }
});

test("rejects incomplete pairs, duplicate cases, and manifest-sidecar mismatches", () => {
  const incomplete = createFixture();
  try {
    const sidecar = readJson(incomplete.sidecarPath);
    delete sidecar.cases["pair-eval-a-control-1"];
    delete sidecar.cases["pair-eval-a-control-2"];
    const manifest = readJson(incomplete.manifestPath);
    manifest.cases = manifest.cases.filter((row: { caseId: string }) => row.caseId !== "pair-eval-a-control-1"
      && row.caseId !== "pair-eval-a-control-2");
    writeJson(incomplete.sidecarPath, sidecar);
    writeJson(incomplete.manifestPath, manifest);
    assert.throws(() => sampleSearcherOracleCases(incomplete.input), /must contain one selected case and complete unique controls/u);
  } finally {
    incomplete.cleanup();
  }

  const duplicate = createFixture();
  try {
    const manifest = readJson(duplicate.manifestPath);
    manifest.cases.push(structuredClone(manifest.cases[0]));
    writeJson(duplicate.manifestPath, manifest);
    assert.throws(() => sampleSearcherOracleCases(duplicate.input), /Duplicate oracle caseId/u);
  } finally {
    duplicate.cleanup();
  }

  const mismatch = createFixture();
  try {
    const sidecar = readJson(mismatch.sidecarPath);
    delete sidecar.cases[Object.keys(sidecar.cases)[0]!];
    writeJson(mismatch.sidecarPath, sidecar);
    assert.throws(() => sampleSearcherOracleCases(mismatch.input), /identical case sets/u);
  } finally {
    mismatch.cleanup();
  }

  const pricing = createFixture();
  try {
    const sidecar = readJson(pricing.sidecarPath);
    sidecar.cases["pair-eval-a-selected"].pricingProvenance.chainlinkAgeSeconds = 999;
    writeJson(pricing.sidecarPath, sidecar);
    assert.throws(() => sampleSearcherOracleCases(pricing.input), /pricing attribution mismatch/u);
  } finally {
    pricing.cleanup();
  }
});

test("refuses source overwrite and invalid eligibility without modifying sources", () => {
  const fixture = createFixture();
  try {
    const before = [readFileSync(fixture.manifestPath), readFileSync(fixture.sidecarPath)];
    assert.throws(() => sampleSearcherOracleCases({
      ...fixture.input,
      oracleManifestOutputPath: fixture.manifestPath,
    }), /may not overwrite a source artifact/u);
    assert.throws(() => sampleSearcherOracleCases({
      ...fixture.input,
      eligiblePairIds: ["unknown-pair"],
    }), /unknown or invalid identifier/u);
    assert.throws(() => sampleSearcherOracleCases({
      ...fixture.input,
      eligibleCaseIdsByRole: { selected: ["pair-eval-a-control-1"] },
    }), /Eligibility role mismatch/u);
    assert.deepEqual([readFileSync(fixture.manifestPath), readFileSync(fixture.sidecarPath)], before);
  } finally {
    fixture.cleanup();
  }
});

interface Fixture {
  readonly manifestPath: string;
  readonly sidecarPath: string;
  readonly outputManifestPath: string;
  readonly outputSidecarPath: string;
  readonly outputReportPath: string;
  readonly input: SampleSearcherOracleCasesInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "searcher-oracle-sampler-"));
  const manifestPath = join(root, "oracle.json");
  const sidecarPath = join(root, "attribution.json");
  const outputManifestPath = join(root, "pilot-oracle.json");
  const outputSidecarPath = join(root, "pilot-attribution.json");
  const outputReportPath = join(root, "pilot-report.json");
  const definitions = [
    { pairId: "pair-dev", split: "development" as const, age: 10, controls: 1 },
    { pairId: "pair-eval-a", split: "evaluation" as const, age: 10, controls: 2 },
    { pairId: "pair-eval-b", split: "evaluation" as const, age: 10, controls: 1 },
    { pairId: "pair-eval-c", split: "evaluation" as const, age: 200, controls: 1 },
  ];
  const cases: Record<string, unknown>[] = [];
  const attributions: Record<string, unknown> = {};
  let ordinal = 1;
  for (const definition of definitions) {
    const roles: Array<{ role: "selected" | "skipped_control"; controlOrdinal: number | null }> = [
      { role: "selected", controlOrdinal: null },
      ...Array.from({ length: definition.controls }, (_, index) => ({
        role: "skipped_control" as const,
        controlOrdinal: index + 1,
      })),
    ];
    for (const role of roles) {
      const suffix = role.role === "selected" ? "selected" : `control-${role.controlOrdinal}`;
      const caseId = `${definition.pairId}-${suffix}`;
      cases.push(oracleCase(caseId, ordinal, definition.age));
      attributions[caseId] = attribution(definition.pairId, role, definition.split, definition.age, ordinal);
      ordinal += 1;
    }
  }
  writeJson(manifestPath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123_456, cases });
  writeJson(sidecarPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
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
      pricingDatabasePath: join(root, "pricing.sqlite"),
      pricingDatabaseSha256: "f".repeat(64),
    },
    cases: attributions,
  });
  return {
    manifestPath,
    sidecarPath,
    outputManifestPath,
    outputSidecarPath,
    outputReportPath,
    input: {
      oracleManifestPath: manifestPath,
      attributionSidecarPath: sidecarPath,
      maximumPairs: 10,
      seed: "default-seed",
      oracleManifestOutputPath: outputManifestPath,
      attributionSidecarOutputPath: outputSidecarPath,
      reportOutputPath: outputReportPath,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function oracleCase(caseId: string, ordinal: number, age: number) {
  return {
    caseId,
    ammVersion: ordinal % 2 === 0 ? "v3" : "v2",
    blockNumber: 1_000 + ordinal,
    poolAddress: address(ordinal + 100),
    tokenAddress: address(ordinal + 200),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "10000000000000000",
    ...(ordinal % 2 === 0 ? { feeTier: 10_000 } : {}),
    selection: {
      entryAt: 1_000_000,
      notionalUsdE8: "2500000000",
      chainlinkAgeSeconds: age,
    },
  };
}

function attribution(
  pairId: string,
  role: { role: "selected" | "skipped_control"; controlOrdinal: number | null },
  split: "development" | "evaluation",
  age: number,
  ordinal: number,
) {
  return {
    pairId,
    choiceEventId: `event-${pairId}`,
    actor: { address: address(900), transactionHash: hash(900), transactionIndex: 2 },
    role: role.role,
    controlOrdinal: role.controlOrdinal,
    chronologySplit: split,
    causalFeatures: { cutoffBlock: 999 },
    sourceSampleScore: role.role === "selected" ? null : "1".repeat(64),
    registryMetadata: { feeBps: 30, createdBlock: 900, createdTxHash: hash(ordinal) },
    pricingProvenance: { chainlinkAgeSeconds: age },
  };
}

function score(seed: string, pairId: string): string {
  return createHash("sha256").update(seed).update("\0").update(pairId).digest("hex");
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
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
