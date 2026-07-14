import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CHAINLINK_ETH_USD_PROXY } from "../src/pricing/chainlink.js";
import { QUOTE_TOKENS } from "../src/constants.js";
import { buildDirectionalRegimeHeldoutOracleCases } from "../src/research/build-directional-regime-heldout-oracle-cases.js";

const SOURCE_PATH = resolve("src/research/build-directional-regime-heldout-oracle-cases.ts");

test("builds causal held-out $25 entries, attribution, and b150 exits", () => {
  const fixture = buildFixture();
  const built = buildDirectionalRegimeHeldoutOracleCases(fixture.input);
  assert.equal(built.oracleManifest.cases.length, 4);
  assert.equal(built.attribution.heldOut, true);
  assert.equal(built.attribution.containsOutcomeData, false);
  assert.equal(built.attribution.pairCount, 2);
  assert.equal(built.exitPlan.heldOut, true);
  assert.ok(built.exitPlan.cases.every((row) => row.exitBlockNumber - row.entryBlockNumber === 150));
  assert.ok(built.oracleManifest.cases.every((row) => row.amountInRaw === "12500000000000000"));
  assert.ok(Object.values(built.attribution.cases).every((row) => row.pricing.causalSizingBlockNumber === row.decisionBlock - 1));
});

test("fails closed on stale causal pricing", () => {
  const fixture = buildFixture();
  const db = new DatabaseSync(fixture.input.pricingDatabasePath);
  db.prepare("UPDATE chainlink_rounds SET updated_at = 1").run();
  db.close();
  rewritePolicyAndFreeze(fixture);
  assert.throws(() => buildDirectionalRegimeHeldoutOracleCases(fixture.input), /stale or noncausal price/);
});

test("rejects token reuse and implementation source drift", () => {
  const fixture = buildFixture();
  const selection = JSON.parse(readFileSync(fixture.input.selectionPath, "utf8")) as { pairs: Array<{ members: Array<Record<string, unknown>> }>; pairIdentitySha256: string };
  selection.pairs[1]!.members[0]!.tokenAddress = selection.pairs[0]!.members[0]!.tokenAddress;
  selection.pairIdentitySha256 = hashText(JSON.stringify(selection.pairs));
  writeFileSync(fixture.input.selectionPath, `${JSON.stringify(selection, null, 2)}\n`);
  rewritePolicyAndFreeze(fixture);
  assert.throws(() => buildDirectionalRegimeHeldoutOracleCases(fixture.input), /token reuse/);

  const clean = buildFixture();
  const freeze = JSON.parse(readFileSync(clean.input.implementationFreezePath, "utf8")) as Record<string, unknown>;
  freeze.builderSourceSha256 = "0".repeat(64);
  writeFileSync(clean.input.implementationFreezePath, `${JSON.stringify(freeze, null, 2)}\n`);
  assert.throws(() => buildDirectionalRegimeHeldoutOracleCases(clean.input), /builder source drift/);
});

test("rejects source and output aliases", () => {
  const fixture = buildFixture();
  assert.throws(() => buildDirectionalRegimeHeldoutOracleCases({ ...fixture.input, attributionOutputPath: fixture.input.selectionPath }), /outputs must be distinct/);
});

interface Fixture {
  readonly input: {
    readonly selectionPath: string; readonly exactPolicyPath: string; readonly implementationFreezePath: string;
    readonly poolRegistryPath: string; readonly blockTimesDatabasePath: string; readonly pricingDatabasePath: string;
    readonly oracleManifestOutputPath: string; readonly attributionOutputPath: string; readonly exitPlanOutputPath: string;
  };
}

function buildFixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "heldout-oracle-"));
  const input = {
    selectionPath: join(directory, "selection.json"), exactPolicyPath: join(directory, "policy.json"), implementationFreezePath: join(directory, "freeze.json"),
    poolRegistryPath: join(directory, "registry.json"), blockTimesDatabasePath: join(directory, "blocks.sqlite"), pricingDatabasePath: join(directory, "prices.sqlite"),
    oracleManifestOutputPath: join(directory, "manifest.json"), attributionOutputPath: join(directory, "attribution.json"), exitPlanOutputPath: join(directory, "exit-plan.json"),
  };
  const pairs = [makePair(100, 1), makePair(600, 10)];
  writeFileSync(input.selectionPath, `${JSON.stringify({ schemaVersion: 1, chainId: 4663, generatedAt: 1, heldOut: true, containsOutcomeData: false, verdict: "heldout_selection_ready", pairIdentitySha256: hashText(JSON.stringify(pairs)), pairs }, null, 2)}\n`);
  const registry = pairs.flatMap((pair) => pair.members.map((member) => ({ address: member.poolAddress, ammVersion: member.ammVersion, token0: member.tokenAddress, token1: QUOTE_TOKENS.weth, feeBps: member.ammVersion === "v3" ? 100 : 30, createdBlock: member.createdBlock, source: "factory_log" })));
  writeFileSync(input.poolRegistryPath, `${JSON.stringify(registry, null, 2)}\n`);
  const blocks = new DatabaseSync(input.blockTimesDatabasePath);
  blocks.exec("CREATE TABLE block_times (block_number INTEGER PRIMARY KEY, timestamp_ms INTEGER NOT NULL)");
  blocks.prepare("INSERT INTO block_times VALUES (?, ?)").run(99, 100_000_000);
  blocks.prepare("INSERT INTO block_times VALUES (?, ?)").run(599, 100_000_000);
  blocks.close();
  const prices = new DatabaseSync(input.pricingDatabasePath);
  prices.exec("CREATE TABLE chainlink_rounds (feed_address TEXT NOT NULL, round_id TEXT NOT NULL, answer_e8 TEXT NOT NULL, updated_at INTEGER NOT NULL, block_number INTEGER NOT NULL, transaction_hash TEXT NOT NULL, log_index INTEGER NOT NULL)");
  prices.prepare("INSERT INTO chainlink_rounds VALUES (?, '1', '200000000000', 99900, 90, ?, 0)").run(CHAINLINK_ETH_USD_PROXY.toLowerCase(), `0x${"1".repeat(64)}`);
  prices.close();
  writePolicy(input, pairs);
  writeFreeze(input);
  return { input };
}

function makePair(block: number, seed: number) {
  const pairId = `directional-heldout-${block}`;
  return {
    pairId, decisionBlock: block, featureCutoffBlock: block - 1, entryBlock: block,
    marketBuyShareBps: 7000, leaderMarketBuyShareBps: 3000, leaderToSecondBuyFlowBps: 20_000, leaderPersistenceEpochs: 4,
    members: [
      makeMember(pairId, "signal", 1, "v3", seed, block),
      makeMember(pairId, "same_epoch_rank_two_control", 2, "v2", seed + 1, block),
    ],
  };
}

function makeMember(pairId: string, role: string, rank: number, ammVersion: string, seed: number, block: number) {
  return {
    caseId: `${pairId}-${rank === 1 ? "signal" : "control"}`, role, originalRank: rank,
    poolAddress: address(seed + 100), tokenAddress: address(seed + 200), ammVersion,
    createdBlock: block - 80, firstSwapBlock: block - 50, launchAgeBlocks: 50,
    recencyBlocks: 2, shortSwaps: 20, shortBuys: 15, shortSells: 5, shortRecipients: 10,
    shortBuyQuoteRaw: "50000000000000000", shortSellQuoteRaw: "10000000000000000", shortNetQuoteRaw: "40000000000000000",
    shortBuyShareBps: 8333, shortMarketBuyShareBps: 2000, baselineSwaps: 100, baselineBuys: 50,
    baselineSells: 50, baselineRecipients: 30, baselineBuyQuoteRaw: "100000000000000000",
    baselineSellQuoteRaw: "80000000000000000", buyRateAccelerationBps: 12000, routeCount: 1,
  };
}

function writePolicy(input: Fixture["input"], pairs: ReturnType<typeof makePair>[]): void {
  const policy = JSON.parse(readFileSync(resolve("config/directional-regime-heldout-exact-policy-v1.json"), "utf8")) as { sources: Record<string, unknown>; selection: Record<string, unknown> };
  policy.sources.heldoutSelectionPath = input.selectionPath;
  policy.sources.heldoutSelectionSha256 = hashFile(input.selectionPath);
  policy.sources.poolRegistryPath = input.poolRegistryPath;
  policy.sources.poolRegistrySha256 = hashFile(input.poolRegistryPath);
  policy.sources.blockTimesDatabasePath = input.blockTimesDatabasePath;
  policy.sources.blockTimesDatabaseSha256 = hashFile(input.blockTimesDatabasePath);
  policy.sources.pricingDatabasePath = input.pricingDatabasePath;
  policy.sources.pricingDatabaseSha256 = hashFile(input.pricingDatabasePath);
  policy.selection.expectedPairs = pairs.length;
  policy.selection.expectedCases = pairs.length * 2;
  policy.selection.expectedPairIdentitySha256 = hashText(JSON.stringify(pairs));
  writeFileSync(input.exactPolicyPath, `${JSON.stringify(policy, null, 2)}\n`);
}

function writeFreeze(input: Fixture["input"]): void {
  writeFileSync(input.implementationFreezePath, `${JSON.stringify({ schemaVersion: 1, chainId: 4663, generatedAt: 1, status: "frozen_before_heldout_oracle_manifest_build", policyPath: input.exactPolicyPath, policySha256: hashFile(input.exactPolicyPath), builderSourcePath: SOURCE_PATH, builderSourceSha256: hashFile(SOURCE_PATH) }, null, 2)}\n`);
}
function rewritePolicyAndFreeze(fixture: Fixture): void {
  const selection = JSON.parse(readFileSync(fixture.input.selectionPath, "utf8")) as { pairs: ReturnType<typeof makePair>[] };
  writePolicy(fixture.input, selection.pairs); writeFreeze(fixture.input);
}
function address(value: number): `0x${string}` { return `0x${value.toString(16).padStart(40, "0")}`; }
function hashFile(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
