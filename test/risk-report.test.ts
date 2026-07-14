import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import { assessRiskCase, parseRiskAssessmentManifest, type RiskAssessmentCase } from "../src/risk/report.js";
import type { StoredRiskSubject } from "../src/risk/store.js";

const TOKEN = "0x0000000000000000000000000000000000000011" as Address;
const POOL = "0x0000000000000000000000000000000000000022" as Address;
const CREATOR = "0x0000000000000000000000000000000000000033" as Address;
const thresholds = {
  maxHolderTop1Bps: 2_000n,
  maxHolderTop5Bps: 5_000n,
  minV2BurnedLpBps: 8_000n,
  maxV2CreatorLinkedLpBps: 1_000n,
};

function source() {
  const subject: StoredRiskSubject = {
    id: "test",
    kind: "token_transfer",
    address: TOKEN,
    fromBlock: 10,
    throughBlock: 20,
    nextBlock: 21,
    status: "complete",
  };
  return {
    getSubject: () => subject,
    getReplay: () => ({ subject, logs: [] }),
  };
}

function riskCase(ammVersion: "v2" | "v3"): RiskAssessmentCase {
  return {
    caseId: `${ammVersion}-case`,
    ammVersion,
    tokenAddress: TOKEN,
    tokenCreationBlock: 10,
    poolAddress: POOL,
    poolCreationBlock: 12,
    decisionBlock: 20,
    creatorAddresses: [CREATOR],
  };
}

test("parses explicit basis-point thresholds", () => {
  const parsed = parseRiskAssessmentManifest({
    thresholds: {
      maxHolderTop1Bps: "2000",
      maxHolderTop5Bps: "5000",
      minV2BurnedLpBps: "8000",
      maxV2CreatorLinkedLpBps: "1000",
    },
    cases: [{
      caseId: "v2-case",
      ammVersion: "v2",
      tokenAddress: TOKEN,
      tokenCreationBlock: 10,
      poolAddress: POOL,
      poolCreationBlock: 12,
      decisionBlock: 20,
      creatorAddresses: [CREATOR],
    }],
  });
  assert.deepEqual(parsed.thresholds, thresholds);
  assert.equal(parsed.cases.length, 1);
});

test("V3 assessment remains unknown without position-manager provenance", () => {
  const assessment = assessRiskCase(source(), riskCase("v3"), thresholds);
  assert.equal(assessment.holders.status, "pass");
  assert.equal(assessment.liquidity.status, "unknown");
  assert.match(assessment.liquidity.reasons[0] ?? "", /position-manager provenance/u);
});

test("V2 LP evidence vetoes an unburned reconstructed supply", () => {
  const assessment = assessRiskCase(source(), riskCase("v2"), thresholds);
  assert.equal(assessment.liquidity.status, "veto");
  assert.deepEqual(assessment.liquidity.reasons, ["v2_lp_burn_below_minimum"]);
});
