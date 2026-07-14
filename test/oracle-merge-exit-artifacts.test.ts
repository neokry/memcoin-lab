import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import { manifestCasesSha256 } from "../src/oracle/checkpoint.js";
import { mergeExitArtifacts } from "../src/oracle/merge-exit-artifacts.js";
import type { OracleExitCase, OracleExitManifest, OracleExitReport, OracleExitResult } from "../src/oracle/types.js";

const address = (suffix: string): Address => `0x${suffix.padStart(40, "0")}` as Address;

function part(id: string, status: OracleExitResult["status"]): { manifest: OracleExitManifest; report: OracleExitReport } {
  const candidate: OracleExitCase = {
    caseId: id,
    ammVersion: "v2",
    entryBlockNumber: 10,
    exitBlockNumber: 20,
    poolAddress: address(id === "a" ? "1" : "2"),
    tokenAddress: address(id === "a" ? "3" : "4"),
    quoteAddress: QUOTE_TOKENS.weth,
    tokenAmountRaw: "100",
  };
  const manifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: [candidate] };
  return {
    manifest,
    report: {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: 1,
      sourceManifestSha256: manifestCasesSha256(manifest.cases),
      methodology: "test",
      results: [{
        input: candidate,
        status,
        actorAddress: address("a11c"),
        forkBlockNumber: 20,
        deployment: null,
        balanceSeed: null,
        tokenAmountAttemptedRaw: "100",
        tokenBalanceBeforeSellRaw: null,
        tokenAmountSoldRaw: null,
        tokenAmountRemainingRaw: null,
        expectedWethRaw: null,
        wethRecoveredRaw: null,
        sellOutputVsExpectedBps: null,
        quoteError: null,
        transactions: [],
        transferabilityCaveat: "test",
        error: null,
      }],
      summary: {} as OracleExitReport["summary"],
    },
  };
}

test("losslessly merges independently verified exit tranches", () => {
  const merged = mergeExitArtifacts([part("a", "complete"), part("b", "sell_reverted")]);
  assert.deepEqual(merged.manifest.cases.map((candidate) => candidate.caseId), ["a", "b"]);
  assert.equal(merged.report.sourceManifestSha256, manifestCasesSha256(merged.manifest.cases));
  assert.equal(merged.report.summary.complete, 1);
  assert.equal(merged.report.summary.sell_reverted, 1);
});

test("rejects duplicate cases and mismatched report provenance", () => {
  assert.throws(() => mergeExitArtifacts([part("a", "complete"), part("a", "complete")]), /Duplicate/u);
  const changed = part("a", "complete");
  assert.throws(() => mergeExitArtifacts([{ ...changed, report: { ...changed.report, sourceManifestSha256: "bad" } }]), /does not match/u);
});
