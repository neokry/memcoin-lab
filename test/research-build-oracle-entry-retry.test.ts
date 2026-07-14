import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { parseOracleManifest, type OracleCase } from "../src/oracle/types.js";
import { buildOracleEntryRetry } from "../src/research/build-oracle-entry-retry.js";

test("retries both pair members when either result is failed or missing", () => {
  const fixture = createFixture();
  try {
    const report = reportFor(fixture.cases, new Map([
      ["complete-selected", "complete"],
      ["complete-control", "complete"],
      ["failed-selected", "buy_reverted"],
      ["failed-control", "complete"],
      ["missing-selected", "complete"],
    ]));
    writeJson(fixture.reportPath, report);

    const first = buildOracleEntryRetry(fixture.input);
    const { outputPath: _outputPath, ...inputWithoutOutput } = fixture.input;
    const second = buildOracleEntryRetry(inputWithoutOutput);
    assert.deepEqual(first, second);
    assert.deepEqual(first.retryPairIds, ["pair-failed", "pair-missing"]);
    assert.deepEqual(first.manifest.cases.map((candidate) => candidate.caseId), [
      "failed-control",
      "missing-selected",
      "failed-selected",
      "missing-control",
    ]);
    assert.equal(first.manifest.generatedAt, fixture.manifest.generatedAt);
    assert.deepEqual(parseOracleManifest(readJson(fixture.outputPath), { allowEmpty: true }), first.manifest);
  } finally {
    fixture.cleanup();
  }
});

test("emits a valid empty manifest when every pair is complete", () => {
  const fixture = createFixture();
  try {
    writeJson(fixture.reportPath, reportFor(
      fixture.cases,
      new Map(fixture.cases.map((candidate) => [candidate.caseId, "complete"])),
    ));
    const result = buildOracleEntryRetry(fixture.input);
    assert.deepEqual(result.retryPairIds, []);
    assert.deepEqual(result.manifest.cases, []);
    assert.deepEqual(parseOracleManifest(readJson(fixture.outputPath), { allowEmpty: true }), result.manifest);
  } finally {
    fixture.cleanup();
  }
});

test("rejects report digest, embedded input, and duplicate result identity mismatches", () => {
  for (const mutation of [
    (report: any) => { report.sourceManifestSha256 = "0".repeat(64); },
    (report: any) => { report.results[0].input.amountInRaw = "2"; },
    (report: any) => { report.results.push(structuredClone(report.results[0])); },
  ]) {
    const fixture = createFixture();
    try {
      const report = reportFor(
        fixture.cases,
        new Map(fixture.cases.map((candidate) => [candidate.caseId, "complete"])),
      );
      mutation(report);
      writeJson(fixture.reportPath, report);
      assert.throws(
        () => buildOracleEntryRetry(fixture.input),
        /exactly match|differs from|Duplicate entry report caseId/u,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("rejects duplicate manifest IDs and non-binary or incomplete attribution", () => {
  const duplicate = createFixture();
  try {
    const manifest = readJson(duplicate.manifestPath);
    manifest.cases.push(structuredClone(manifest.cases[0]));
    writeJson(duplicate.manifestPath, manifest);
    assert.throws(() => buildOracleEntryRetry(duplicate.input), /Duplicate oracle caseId/u);
  } finally {
    duplicate.cleanup();
  }

  const missing = createFixture();
  try {
    const attribution = readJson(missing.attributionPath);
    delete attribution.cases[missing.cases[0]!.caseId];
    writeJson(missing.attributionPath, attribution);
    assert.throws(() => buildOracleEntryRetry(missing.input), /identical case sets/u);
  } finally {
    missing.cleanup();
  }

  const extraControl = createFixture();
  try {
    const attribution = readJson(extraControl.attributionPath);
    attribution.cases["missing-selected"].pairId = "pair-failed";
    writeJson(extraControl.attributionPath, attribution);
    assert.throws(() => buildOracleEntryRetry(extraControl.input), /exactly one selected case and one control case/u);
  } finally {
    extraControl.cleanup();
  }
});

test("refuses to overwrite any source artifact", () => {
  const fixture = createFixture();
  try {
    assert.throws(() => buildOracleEntryRetry({
      ...fixture.input,
      outputPath: fixture.reportPath,
    }), /may not overwrite a source artifact/u);
  } finally {
    fixture.cleanup();
  }
});

interface Fixture {
  readonly manifestPath: string;
  readonly reportPath: string;
  readonly attributionPath: string;
  readonly outputPath: string;
  readonly manifest: ReturnType<typeof parseOracleManifest>;
  readonly cases: readonly OracleCase[];
  readonly input: {
    readonly entryManifestPath: string;
    readonly entryReportPath: string;
    readonly matchedAttributionPath: string;
    readonly outputPath: string;
  };
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "oracle-entry-retry-"));
  const manifestPath = join(root, "entry.json");
  const reportPath = join(root, "report.json");
  const attributionPath = join(root, "attribution.json");
  const outputPath = join(root, "retry.json");
  const cases = [
    oracleCase("complete-selected", 1),
    oracleCase("failed-control", 2),
    oracleCase("missing-selected", 3),
    oracleCase("complete-control", 4),
    oracleCase("failed-selected", 5),
    oracleCase("missing-control", 6),
  ];
  const manifest = parseOracleManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 123_456,
    cases,
  });
  writeJson(manifestPath, manifest);
  writeJson(reportPath, reportFor(manifest.cases, new Map()));
  writeJson(attributionPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: manifest.generatedAt,
    cases: {
      "complete-selected": attribution("pair-complete", "selected", null),
      "complete-control": attribution("pair-complete", "skipped_control", 1),
      "failed-selected": attribution("pair-failed", "selected", null),
      "failed-control": attribution("pair-failed", "skipped_control", 1),
      "missing-selected": attribution("pair-missing", "selected", null),
      "missing-control": attribution("pair-missing", "skipped_control", 1),
    },
  });
  return {
    manifestPath,
    reportPath,
    attributionPath,
    outputPath,
    manifest,
    cases: manifest.cases,
    input: { entryManifestPath: manifestPath, entryReportPath: reportPath, matchedAttributionPath: attributionPath, outputPath },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function oracleCase(caseId: string, ordinal: number) {
  return {
    caseId,
    ammVersion: "v2",
    blockNumber: 1_000 + ordinal,
    poolAddress: address(100 + ordinal),
    tokenAddress: address(200 + ordinal),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "1",
  };
}

function attribution(pairId: string, role: "selected" | "skipped_control", controlOrdinal: number | null) {
  return { pairId, role, controlOrdinal };
}

function reportFor(cases: readonly OracleCase[], statuses: ReadonlyMap<string, string>) {
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 999_999,
    sourceManifestSha256: manifestCasesSha256(cases),
    methodology: "test",
    results: cases.flatMap((candidate) => {
      const status = statuses.get(candidate.caseId);
      return status === undefined ? [] : [{ input: candidate, status }];
    }),
    summary: {},
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}`;
}
