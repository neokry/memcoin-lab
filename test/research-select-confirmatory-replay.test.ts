import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import {
  confirmatoryFreezeSha256,
  parseConfirmatoryFreezeProtocol,
  type VerifiedConfirmatoryFreeze,
} from "../src/research/confirmatory-freeze.js";
import { selectConfirmatoryReplay } from "../src/research/select-confirmatory-replay.js";

const THRESHOLDS = {
  maxHolderTop1Bps: "2000",
  maxHolderTop5Bps: "5000",
  minV2BurnedLpBps: "8000",
  maxV2CreatorLinkedLpBps: "1000",
};
const LOCKERS = { unknownIsVeto: true };

function freeze(): VerifiedConfirmatoryFreeze {
  const protocol = parseConfirmatoryFreezeProtocol({
    schemaVersion: 1,
    freezeId: "selector-test-v1",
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
    riskThresholds: THRESHOLDS,
    lockerAssumptions: LOCKERS,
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

function fixtures(statuses: readonly ["pass" | "veto" | "unknown", "pass" | "veto" | "unknown"][]) {
  const verified = freeze();
  const identities = statuses.map((_status, index) => ({
    caseId: `case-${index}`,
    ammVersion: "v2" as const,
    tokenAddress: getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`),
    poolAddress: getAddress(`0x${(index + 101).toString(16).padStart(40, "0")}`),
    decisionBlock: 100 + index,
  }));
  const oracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: verified.protocol.frozenAt,
    cases: identities.map((row) => ({
      caseId: row.caseId,
      ammVersion: row.ammVersion,
      blockNumber: row.decisionBlock,
      tokenAddress: row.tokenAddress,
      poolAddress: row.poolAddress,
      quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: "10000000000000000",
    })),
  };
  const riskManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: verified.protocol.frozenAt,
    protocolSha256: verified.protocolSha256,
    thresholds: THRESHOLDS,
    frozenRiskThresholds: THRESHOLDS,
    lockerAssumptions: LOCKERS,
    subjects: [],
    cases: identities.map((row) => ({
      ...row,
      candidateKey: row.caseId,
      protocolSha256: verified.protocolSha256,
      decisionAt: 2_000,
      tokenCreationBlock: 1,
      poolCreationBlock: 1,
      creatorAddresses: [],
    })),
  };
  const riskReport = {
    schemaVersion: 1,
    generatedAt: 9_000,
    assessments: identities.map((row, index) => ({
      ...row,
      holders: { status: statuses[index]![0], reasons: [] },
      liquidity: { status: statuses[index]![1], reasons: [] },
    })),
  };
  return { verified, oracleManifest, riskManifest, riskReport };
}

test("selects only exact holder-and-liquidity pass rows", () => {
  const input = fixtures([["pass", "pass"], ["veto", "pass"], ["pass", "unknown"]]);
  const selected = selectConfirmatoryReplay({
    freeze: input.verified,
    oracleManifest: input.oracleManifest,
    riskManifest: input.riskManifest,
    riskReport: input.riskReport,
  });
  assert.deepEqual(selected.oracleManifest.cases.map((row) => row.caseId), ["case-0"]);
  assert.equal(selected.report.totalCases, 3);
  assert.equal(selected.report.selectedCases, 1);
  assert.equal(selected.report.vetoedCases, 2);
  assert.deepEqual(selected.report.dispositions.map((row) => row.selected), [true, false, false]);
});

test("emits a valid empty selection when every row is risk-vetoed", () => {
  const input = fixtures([["veto", "pass"], ["unknown", "pass"]]);
  const selected = selectConfirmatoryReplay({
    freeze: input.verified,
    oracleManifest: input.oracleManifest,
    riskManifest: input.riskManifest,
    riskReport: input.riskReport,
  });
  assert.deepEqual(selected.oracleManifest.cases, []);
  assert.equal(selected.report.selectedCases, 0);
  assert.equal(selected.report.vetoedCases, 2);
});

test("fails closed on missing rows and identity mismatches", () => {
  const input = fixtures([["pass", "pass"], ["pass", "pass"]]);
  assert.throws(() => selectConfirmatoryReplay({
    freeze: input.verified,
    oracleManifest: input.oracleManifest,
    riskManifest: input.riskManifest,
    riskReport: { ...input.riskReport, assessments: input.riskReport.assessments.slice(0, 1) },
  }), /exact case coverage/u);
  assert.throws(() => selectConfirmatoryReplay({
    freeze: input.verified,
    oracleManifest: input.oracleManifest,
    riskManifest: input.riskManifest,
    riskReport: {
      ...input.riskReport,
      assessments: input.riskReport.assessments.map((row, index) =>
        index === 0 ? { ...row, decisionBlock: row.decisionBlock + 1 } : row),
    },
  }), /identity mismatch/u);
});
