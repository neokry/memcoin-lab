import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { ChainlinkPriceStore } from "../src/pricing/store.js";
import { buildConfirmatoryAfterGas } from "../src/research/build-confirmatory-after-gas.js";
import {
  confirmatoryFreezeSha256,
  parseConfirmatoryFreezeProtocol,
  type VerifiedConfirmatoryFreeze,
} from "../src/research/confirmatory-freeze.js";
import {
  assertConfirmatoryEvidenceReady,
  confirmatoryEvidenceReadyAt,
} from "../src/research/confirmatory-timing.js";
import { buildConfirmatoryExitManifest } from "../src/research/index-confirmatory-exits.js";

function freeze(): VerifiedConfirmatoryFreeze {
  const protocol = parseConfirmatoryFreezeProtocol({
    schemaVersion: 1,
    freezeId: "confirmatory-execution-test-v1",
    frozenAt: 1_000,
    developmentWindow: null,
    testWindow: { start: 2_000, end: 10_000 },
    policyId: "policy-v1",
    policy: { id: "policy-v1" },
    fixedUsdNotionalE8: "2500000000",
    horizonMs: 300_000,
    maxExitSchedulingDelayMs: 300_000,
    maxOraclePriceAgeMs: 21_600_000,
    gasMultiplierBps: 20_000,
    riskThresholds: { maxHolderTop1Bps: "2000" },
    lockerAssumptions: { unknownIsVeto: true },
    minimumSampleSize: 1,
    maximumUnresolvedRateBps: 10_000,
    unresolvedAsLossSensitivity: true,
    confidenceLevel: 0.95,
    bootstrapCount: 20,
    hypothesisFamily: "one test",
    alphaSpending: "one read",
    artifacts: [
      { kind: "input", path: "input.json", sha256: "aa".repeat(32) },
      { kind: "code", path: "code.ts", sha256: "bb".repeat(32) },
    ],
  });
  return { protocol, protocolSha256: confirmatoryFreezeSha256(protocol) };
}

test("hard-gates confirmatory evidence until window, horizon, and scheduling delay close", () => {
  const verified = freeze();
  const readyAt = 610_000;
  assert.equal(confirmatoryEvidenceReadyAt(verified), readyAt);
  assert.throws(() => assertConfirmatoryEvidenceReady(verified, readyAt - 1), /embargoed/u);
  assert.equal(assertConfirmatoryEvidenceReady(verified, readyAt), readyAt);
});

test("builds exactly one frozen-horizon exit at the first qualifying block", async () => {
  const verified = freeze();
  const entry = {
    caseId: "case-1",
    ammVersion: "v2" as const,
    blockNumber: 10,
    poolAddress: getAddress("0x0000000000000000000000000000000000000065"),
    tokenAddress: getAddress("0x0000000000000000000000000000000000000001"),
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "1000",
    selection: { entryAt: 100_000, cohortRole: "profitability" as const, cohortSplit: "test" as const },
  };
  const manifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: verified.protocol.frozenAt, cases: [entry] };
  const report = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 700_000,
    sourceManifestSha256: manifestCasesSha256(manifest.cases),
    methodology: "fixture",
    results: [{ input: entry, status: "complete", tokenReceivedRaw: "500" }],
    summary: {},
  };
  const generated = await buildConfirmatoryExitManifest({
    freeze: verified,
    entryManifestValue: manifest,
    entryReportValue: report,
    source: {
      async getBlockNumber() { return 100; },
      async getBlockTimestamp(blockNumber: number) { return blockNumber * 10_000; },
    },
  });
  assert.equal(generated.executableEntries, 1);
  assert.equal(generated.delayedBeyondLimit, 0);
  assert.deepEqual(generated.manifest.cases.map((row) => ({
    caseId: row.caseId,
    block: row.exitBlockNumber,
    exitAt: row.exitAt,
    horizon: row.horizonKey,
  })), [{ caseId: "case-1-exit-confirmatory", block: 40, exitAt: 400_000, horizon: "confirmatory" }]);
});

test("all-veto empty execution produces an empty after-gas report", () => {
  const verified = freeze();
  const directory = mkdtempSync(resolve(tmpdir(), "confirmatory-after-gas-"));
  const priceStore = new ChainlinkPriceStore(resolve(directory, "pricing.sqlite"));
  try {
    const emptyDigest = manifestCasesSha256([]);
    const report = buildConfirmatoryAfterGas({
      freeze: verified,
      entryManifestValue: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: verified.protocol.frozenAt, cases: [] },
      entryReportValue: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, sourceManifestSha256: emptyDigest, methodology: "fixture", results: [], summary: {} },
      exitManifestValue: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: verified.protocol.frozenAt, cases: [] },
      exitReportValue: { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, sourceManifestSha256: emptyDigest, methodology: "fixture", results: [], summary: {} },
      blockFeesValue: { schemaVersion: 1, generatedAt: 1, methodology: "fixture", blocks: [] },
      priceStore,
    });
    assert.deepEqual(report.outcomes, []);
    assert.equal(report.effectiveGasPriceMultiplierBps, verified.protocol.gasMultiplierBps);
    assert.equal(report.summaries.all?.outcomeCount, 0);
  } finally {
    priceStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
