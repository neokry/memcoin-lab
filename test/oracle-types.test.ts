import assert from "node:assert/strict";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import {
  parseOracleManifest,
  parseOracleExitManifest,
  roundTripBps,
  supportsLocalQuoteFunding,
} from "../src/oracle/types.js";
import { outputRatioBps } from "../src/oracle/roundtrip.js";

const validManifest = {
  schemaVersion: 1,
  chainId: CHAIN_ID,
  generatedAt: 1_000,
  cases: [{
    caseId: "v2-example",
    ammVersion: "v2",
    blockNumber: 7_000_000,
    poolAddress: "0x0000000000000000000000000000000000000001",
    tokenAddress: "0x0000000000000000000000000000000000000002",
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw: "10000000000000000",
  }],
};

test("parses a bounded chain-specific oracle manifest", () => {
  const parsed = parseOracleManifest(validManifest);
  assert.equal(parsed.chainId, CHAIN_ID);
  assert.equal(parsed.cases.length, 1);
  assert.equal(parsed.cases[0]?.amountInRaw, "10000000000000000");
});

test("requires V3 fee tiers and unique case identifiers", () => {
  assert.throws(() => parseOracleManifest({
    ...validManifest,
    cases: [{ ...validManifest.cases[0], ammVersion: "v3" }],
  }), /feeTier is required/u);
  assert.throws(() => parseOracleManifest({
    ...validManifest,
    cases: [validManifest.cases[0], validManifest.cases[0]],
  }), /Duplicate oracle caseId/u);
});

test("parses delayed-exit manifests and enforces chronological fork blocks", () => {
  const exitManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1_000,
    cases: [{
      caseId: "v2-example-h1",
      ammVersion: "v2",
      entryBlockNumber: 7_000_000,
      exitBlockNumber: 7_030_000,
      poolAddress: "0x0000000000000000000000000000000000000001",
      tokenAddress: "0x0000000000000000000000000000000000000002",
      quoteAddress: QUOTE_TOKENS.weth,
      tokenAmountRaw: "1234",
    }],
  };
  const parsed = parseOracleExitManifest(exitManifest);
  assert.equal(parsed.cases[0]?.exitBlockNumber, 7_030_000);
  assert.throws(() => parseOracleExitManifest({
    ...exitManifest,
    cases: [{ ...exitManifest.cases[0], exitBlockNumber: 7_000_000 }],
  }), /must be after/u);
});

test("restricts mutation-free local funding to canonical WETH", () => {
  assert.equal(supportsLocalQuoteFunding(QUOTE_TOKENS.weth), true);
  assert.equal(supportsLocalQuoteFunding(QUOTE_TOKENS.usdg), false);
});

test("computes deterministic raw-unit round-trip return and loss", () => {
  assert.deepEqual(roundTripBps(10_000n, 9_400n), {
    returnBps: 9_400,
    lossBps: 600,
  });
  assert.deepEqual(roundTripBps(10_000n, 10_500n), {
    returnBps: 10_500,
    lossBps: -500,
  });
  assert.throws(() => roundTripBps(0n, 1n), /invalid/u);
  assert.equal(outputRatioBps(750n, 1_000n), 7_500);
  assert.equal(outputRatioBps(1n, 0n), null);
});
