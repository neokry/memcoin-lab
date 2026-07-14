import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import {
  buildSearcherStagedEntryOracleCases,
  type BuildStagedEntryOracleCasesInput,
} from "../src/research/build-searcher-staged-entry-oracle-cases.js";
import { STAGED_ENTRY_TRANCHE_RAW } from "../src/research/build-searcher-staged-entry-development.js";

test("deduplicates exact add executions while preserving every policy assignment", () => {
  const fixture = createFixture();
  try {
    const planBefore = readFileSync(fixture.planPath);
    const baseBefore = readFileSync(fixture.basePath);
    const built = buildSearcherStagedEntryOracleCases(fixture.input);
    assert.equal(built.oracleManifest.cases.length, 62);
    assert.equal(built.attribution.summary.addAssignments, 124);
    assert.equal(built.attribution.summary.uniqueAddCases, 62);
    assert.equal(built.attribution.summary.deduplicatedAssignments, 62);
    const first = built.oracleManifest.cases[0]!;
    assert.equal(first.blockNumber, 10_002);
    assert.equal(first.amountInRaw, STAGED_ENTRY_TRANCHE_RAW);
    assert.equal(first.feeTier, 10_000);
    const attribution = built.attribution.cases[first.caseId]!;
    assert.equal(attribution.assignments.length, 2);
    assert.deepEqual(attribution.assignments.map((row) => row.policyId), ["public-pyramid-10b", "public-pyramid-1b"]);
    assert.deepEqual(readFileSync(fixture.planPath), planBefore);
    assert.deepEqual(readFileSync(fixture.basePath), baseBefore);
    assert.deepEqual(JSON.parse(readFileSync(fixture.oracleOutputPath, "utf8")), built.oracleManifest);
    assert.deepEqual(JSON.parse(readFileSync(fixture.attributionOutputPath, "utf8")), built.attribution);
    assertNoSensitiveEvidence(built.attribution);
  } finally { fixture.cleanup(); }
});

test("rejects leakage, unknown cases, identity drift, noncausal adds, and aliases", async (t) => {
  await t.test("future result leakage", () => {
    const fixture = createFixture();
    try {
      mutatePlan(fixture, (value) => { value.plans[0].futureReturn = 1; });
      assert.throws(() => buildSearcherStagedEntryOracleCases(fixture.input), /futureReturn is forbidden/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("unknown base case", () => {
    const fixture = createFixture();
    try {
      mutatePlan(fixture, (value) => {
        for (const plan of value.plans.filter((row: any) => row.caseId === "pair-0-selected")) {
          plan.caseId = "unknown-selected";
          plan.planId = `unknown-selected-${plan.policyId}`;
        }
      });
      assert.throws(() => buildSearcherStagedEntryOracleCases(fixture.input), /unknown base case/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("pool identity drift", () => {
    const fixture = createFixture();
    try {
      mutatePlan(fixture, (value) => { value.plans[0].poolAddress = address(99_999); });
      assert.throws(() => buildSearcherStagedEntryOracleCases(fixture.input), /identity mismatch/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("noncausal execution block", () => {
    const fixture = createFixture();
    try {
      mutatePlan(fixture, (value) => { value.plans[0].adds[0].executionBlock += 1; });
      assert.throws(() => buildSearcherStagedEntryOracleCases(fixture.input), /Noncausal or malformed add/u);
    } finally { fixture.cleanup(); }
  });
  await t.test("output aliases source", () => {
    const fixture = createFixture();
    try {
      assert.throws(() => buildSearcherStagedEntryOracleCases({
        ...fixture.input,
        oracleManifestOutputPath: fixture.planPath,
      }), /must be distinct/u);
    } finally { fixture.cleanup(); }
  });
});

interface Fixture {
  readonly root: string;
  readonly planPath: string;
  readonly basePath: string;
  readonly oracleOutputPath: string;
  readonly attributionOutputPath: string;
  readonly input: BuildStagedEntryOracleCasesInput;
  cleanup(): void;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "staged-entry-oracle-"));
  const planPath = join(root, "plan.json");
  const basePath = join(root, "base.json");
  const oracleOutputPath = join(root, "adds.json");
  const attributionOutputPath = join(root, "attribution.json");
  const baseCases: Array<Record<string, unknown>> = [];
  const plans: Array<Record<string, unknown>> = [];
  for (let index = 0; index < 62; index += 1) {
    const pairId = `pair-${Math.floor(index / 2)}`;
    const role = index % 2 === 0 ? "selected" : "control";
    const caseId = `${pairId}-${role}`;
    const entry = 10_000 + index * 100;
    const ammVersion = index % 3 === 0 ? "v3" : "v2";
    const poolAddress = address(1_000 + index);
    const tokenAddress = address(2_000 + index);
    baseCases.push({
      caseId,
      ammVersion,
      blockNumber: entry,
      poolAddress,
      tokenAddress,
      quoteAddress: QUOTE_TOKENS.weth,
      amountInRaw: STAGED_ENTRY_TRANCHE_RAW,
      ...(ammVersion === "v3" ? { feeTier: 10_000 } : {}),
    });
    for (const policyId of ["public-pyramid-1b", "public-pyramid-10b"] as const) {
      plans.push({
        planId: `${caseId}-${policyId}`,
        policyId,
        caseId,
        pairId,
        role,
        ammVersion,
        poolAddress,
        tokenAddress,
        quoteAddress: QUOTE_TOKENS.weth,
        initialEntryBlock: entry,
        adds: [{
          addOrdinal: 1,
          decisionBlock: entry + 1,
          observedThroughBlock: entry,
          executionBlock: entry + 2,
          intervalStartBlockInclusive: entry,
          intervalEndBlockExclusive: entry + 1,
          intervalSwaps: 1,
          intervalBuys: 1,
          intervalSells: 0,
          intervalAmbiguous: 0,
          intervalDistinctRecipients: 1,
          lastSwapSide: "buy",
          lastSwapBlock: entry,
          priceBpsVsEntry: "10500",
          priceBpsVsPreviousAdd: "10500",
          fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
        }],
      });
    }
  }
  writeJson(planPath, {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: 1,
    developmentOnly: true,
    promotionEligible: false,
    actorFree: true,
    configuration: {
      maximumAdds: 4,
      fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
      featureCutoff: "decision_block_minus_1",
      executionTiming: "decision_block_plus_1",
    },
    plans,
  });
  writeJson(basePath, { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 1, cases: baseCases });
  return {
    root,
    planPath,
    basePath,
    oracleOutputPath,
    attributionOutputPath,
    input: { stagedPlanPath: planPath, baseEntryManifestPath: basePath, oracleManifestOutputPath: oracleOutputPath,
      attributionOutputPath, generatedAt: 999 },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function mutatePlan(fixture: Fixture, mutate: (value: any) => void): void {
  const value = JSON.parse(readFileSync(fixture.planPath, "utf8"));
  mutate(value);
  writeJson(fixture.planPath, value);
}

function assertNoSensitiveEvidence(value: unknown): void {
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) { candidate.forEach(visit); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (normalized !== "actorfree") assert.ok(!["actor", "wallet", "outcome", "return", "pnl", "profit", "future"]
        .some((term) => normalized.includes(term)), `sensitive key ${key}`);
      visit(nested);
    }
  };
  visit(value);
}

function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function address(value: number): `0x${string}` { return `0x${value.toString(16).padStart(40, "0")}`; }
