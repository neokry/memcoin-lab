import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { loadOracleCheckpoint, manifestCasesSha256, resultsInManifestOrder } from "../src/oracle/checkpoint.js";

const cases = [
  { caseId: "a", amount: "1" },
  { caseId: "b", amount: "2" },
] as const;

test("loads verified checkpoints and restores manifest order", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "oracle-checkpoint-"));
  try {
    const path = resolve(directory, "report.json");
    const digest = manifestCasesSha256(cases);
    writeFileSync(path, JSON.stringify({
      sourceManifestSha256: digest,
      results: [{ input: cases[1], status: "complete" }, { input: cases[0], status: "failed" }],
    }));
    const loaded = loadOracleCheckpoint({ path, cases, sourceManifestSha256: digest });
    assert.deepEqual(resultsInManifestOrder(cases, loaded).map((result) => result.input.caseId), ["a", "b"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects checkpoints from changed or internally inconsistent manifests", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "oracle-checkpoint-"));
  try {
    const path = resolve(directory, "report.json");
    const digest = manifestCasesSha256(cases);
    writeFileSync(path, JSON.stringify({ sourceManifestSha256: "wrong", results: [] }));
    assert.throws(() => loadOracleCheckpoint({ path, cases, sourceManifestSha256: digest }), /different manifest/u);

    writeFileSync(path, JSON.stringify({
      sourceManifestSha256: digest,
      results: [{ input: { ...cases[0], amount: "changed" } }],
    }));
    assert.throws(() => loadOracleCheckpoint({ path, cases, sourceManifestSha256: digest }), /differs from the manifest/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
