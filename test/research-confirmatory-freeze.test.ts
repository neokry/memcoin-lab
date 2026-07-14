import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalJsonSha256,
  confirmatoryFreezeSha256,
  parseConfirmatoryFreezeProtocol,
  verifyConfirmatoryFreeze,
} from "../src/research/confirmatory-freeze.js";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function manifest(inputHash = sha256("input\n"), codeHash = sha256("code\n")): Record<string, unknown> {
  return {
    schemaVersion: 1,
    freezeId: "leader-risk-m5-confirmatory-v1",
    frozenAt: 1_700_000_000_000,
    developmentWindow: { start: 1_699_000_000_000, end: 1_699_999_640_000 },
    testWindow: { start: 1_700_000_000_000, end: 1_701_000_000_000 },
    policyId: "m5-risk-veto-v1",
    policy: {
      id: "m5-risk-veto-v1",
      lookbackKey: "m5",
      maximumQuoteFlowRank: 25,
      requireKnownLocker: true,
    },
    fixedUsdNotionalE8: "2500000000",
    horizonMs: 300_000,
    maxExitSchedulingDelayMs: 60_000,
    maxOraclePriceAgeMs: 21_600_000,
    gasMultiplierBps: 20_000,
    riskThresholds: { maximumTop10HolderShareBps: 8000, unknownIsVeto: true },
    lockerAssumptions: { v3WithdrawalControl: "unknown-is-veto", knownCodeHashesOnly: true },
    minimumSampleSize: 100,
    maximumUnresolvedRateBps: 500,
    unresolvedAsLossSensitivity: true,
    confidenceLevel: 0.95,
    bootstrapCount: 20_000,
    hypothesisFamily: "One primary mean after-gas return test for the frozen policy and horizon.",
    alphaSpending: "Two-sided 5% family alpha; no reuse after the single confirmatory read.",
    artifacts: [
      { kind: "input", path: "input.json", sha256: inputHash },
      { kind: "code", path: "policy.ts", sha256: codeHash },
    ],
  };
}

test("parses and verifies a valid confirmatory freeze without modifying it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-freeze-"));
  try {
    await writeFile(join(directory, "input.json"), "input\n");
    await writeFile(join(directory, "policy.ts"), "code\n");
    const manifestPath = join(directory, "freeze.json");
    const source = `${JSON.stringify(manifest(), null, 2)}\n`;
    await writeFile(manifestPath, source);

    const verified = await verifyConfirmatoryFreeze(manifestPath);

    assert.equal(verified.protocol.freezeId, "leader-risk-m5-confirmatory-v1");
    assert.match(verified.protocolSha256, /^[0-9a-f]{64}$/);
    assert.equal(await readFile(manifestPath, "utf8"), source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects an artifact changed after the freeze", async () => {
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-freeze-"));
  try {
    await writeFile(join(directory, "input.json"), "changed\n");
    await writeFile(join(directory, "policy.ts"), "code\n");
    const manifestPath = join(directory, "freeze.json");
    await writeFile(manifestPath, JSON.stringify(manifest()));

    await assert.rejects(verifyConfirmatoryFreeze(manifestPath), /SHA-256 mismatch for input\.json/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects missing protocol fields", () => {
  const candidate = manifest();
  delete candidate.policy;
  assert.throws(() => parseConfirmatoryFreezeProtocol(candidate), /missing required field: policy/u);
});

test("requires unresolved outcomes to be evaluated as total losses", () => {
  const candidate = manifest();
  candidate.unresolvedAsLossSensitivity = false;
  assert.throws(() => parseConfirmatoryFreezeProtocol(candidate), /unresolvedAsLossSensitivity must be true/u);
});

test("rejects malformed and uppercase artifact hashes", () => {
  const malformed = manifest();
  (malformed.artifacts as Array<Record<string, unknown>>)[0]!.sha256 = "abc";
  assert.throws(() => parseConfirmatoryFreezeProtocol(malformed), /lowercase SHA-256 hex digest/u);

  const uppercase = manifest();
  (uppercase.artifacts as Array<Record<string, unknown>>)[0]!.sha256 = sha256("input\n").toUpperCase();
  assert.throws(() => parseConfirmatoryFreezeProtocol(uppercase), /lowercase SHA-256 hex digest/u);
});

test("rejects artifact paths that escape the freeze directory", () => {
  const candidate = manifest();
  (candidate.artifacts as Array<Record<string, unknown>>)[0]!.path = "../input.json";
  assert.throws(() => parseConfirmatoryFreezeProtocol(candidate), /must not escape the freeze directory/u);
});

test("rejects a development embargo shorter than horizon plus exit delay", () => {
  const candidate = manifest();
  candidate.developmentWindow = { start: 1_699_000_000_000, end: 1_699_999_640_001 };
  assert.throws(() => parseConfirmatoryFreezeProtocol(candidate), /must end at least horizonMs/u);
});

test("rejects a test window that starts before the freeze time", () => {
  const candidate = manifest();
  candidate.developmentWindow = null;
  candidate.testWindow = { start: 1_699_999_999_999, end: 1_701_000_000_000 };
  assert.throws(() => parseConfirmatoryFreezeProtocol(candidate), /testWindow\.start must be at or after frozenAt/u);
});

test("canonical protocol hashes do not depend on object key insertion order", () => {
  const first = parseConfirmatoryFreezeProtocol(manifest());
  const reversed = Object.fromEntries(Object.entries(manifest()).reverse());
  const policy = reversed.policy as Record<string, unknown>;
  reversed.policy = Object.fromEntries(Object.entries(policy).reverse());
  const second = parseConfirmatoryFreezeProtocol(reversed);

  assert.equal(confirmatoryFreezeSha256(first), confirmatoryFreezeSha256(second));
  assert.equal(
    canonicalJsonSha256({ z: [3, { b: true, a: null }], a: "value" }),
    canonicalJsonSha256({ a: "value", z: [3, { a: null, b: true }] }),
  );
});
