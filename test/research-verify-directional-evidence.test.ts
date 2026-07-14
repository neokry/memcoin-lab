import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { verifyDirectionalEvidence } from "../src/research/verify-directional-evidence.js";

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fixture(): { readonly root: string; readonly evidencePath: string } {
  const root = mkdtempSync(resolve(tmpdir(), "directional-evidence-"));
  mkdirSync(resolve(root, "data"));
  const evidencePath = resolve(root, "data/evaluation.json");
  writeFileSync(evidencePath, JSON.stringify({
    productionProfitabilityProven: false,
    verdict: "pass",
    missingness: { selectedPairs: 2, resolvedSignals: 2 },
    signal: {
      fixedNotionalCapitalReturnBps: 100,
      exactWethCapitalReturnBps: 101,
      bootstrap95FixedNotionalReturnBps: [1, 200],
      bootstrapProbabilityPositiveBps: 9000,
      chronologicalSegmentReturnBps: [100, 50, 25],
      leaveBestFiveOutReturnBps: 10,
      bankroll: { maximumPeakToTroughDrawdownBps: 200 },
    },
  }));
  const manifest = {
    schemaVersion: 1,
    chainId: 4663,
    files: [{ role: "heldout_evaluation", path: "data/evaluation.json", sha256: hash(evidencePath) }],
    expectedEvaluation: {
      verdict: "pass",
      selectedPairs: 2,
      resolvedSignals: 2,
      fixedNotionalCapitalReturnBps: 100,
      exactWethCapitalReturnBps: 101,
      bootstrap95FixedNotionalReturnBps: [1, 200],
      bootstrapProbabilityPositiveBps: 9000,
      chronologicalSegmentReturnBps: [100, 50, 25],
      leaveBestFiveOutReturnBps: 10,
      maximumPeakToTroughDrawdownBps: 200,
      productionProfitabilityProven: false,
    },
  };
  writeFileSync(resolve(root, "manifest.json"), JSON.stringify(manifest));
  return { root, evidencePath };
}

test("verifies bound evidence files and aggregate claims", () => {
  const input = fixture();
  const result = verifyDirectionalEvidence("manifest.json", input.root);
  assert.equal(result.verified, true);
  assert.equal(result.filesVerified, 1);
  assert.equal(result.fixedNotionalCapitalReturnBps, 100);
  assert.equal(result.productionProfitabilityProven, false);
});

test("rejects evidence changed after the manifest was written", () => {
  const input = fixture();
  writeFileSync(input.evidencePath, "{}\n");
  assert.throws(
    () => verifyDirectionalEvidence("manifest.json", input.root),
    /Evidence hash mismatch/u,
  );
});
