import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getAddress, type Address } from "viem";
import {
  FACTORIES,
  QUOTE_TOKENS,
  UNISWAP_DEPLOYMENTS,
} from "../src/constants.js";
import { parseOracleManifest } from "../src/oracle/types.js";
import {
  CHAINLINK_ETH_USD_PROXY,
} from "../src/pricing/chainlink.js";
import {
  prepareConfirmatoryReplay,
  type PrepareConfirmatoryReplayInput,
} from "../src/research/prepare-confirmatory-replay.js";
import { parseRiskManifest } from "../src/risk/indexer.js";
import { parseRiskAssessmentManifest } from "../src/risk/report.js";
import { confirmatoryCreationEvidenceSourceSha256 } from "../src/risk/generate-cohort-manifest.js";

const FROZEN_AT = 1_700_000_000_000;
const DECISION_AT = FROZEN_AT + 100_000;
const PROTOCOL_ARTIFACT = "frozen-policy\n";
const SOURCE_SHA256 = "ab".repeat(32);
const V2_TOKEN = getAddress("0x0000000000000000000000000000000000000011");
const V2_POOL = getAddress("0x0000000000000000000000000000000000000021");
const V3_TOKEN = getAddress("0x0000000000000000000000000000000000000012");
const V3_POOL = getAddress("0x0000000000000000000000000000000000000022");
const CREATOR = getAddress("0x0000000000000000000000000000000000000031");

interface CandidateFixture {
  readonly tokenAddress: Address;
  readonly poolAddress: Address;
  readonly ammVersion: "v2" | "v3";
  readonly decisionBlock: number;
  readonly decisionAt: number;
  readonly feeTier: number | null;
}

interface Fixture {
  readonly directory: string;
  readonly input: PrepareConfirmatoryReplayInput;
  readonly protocolSha256: string;
  readonly candidates: readonly CandidateFixture[];
  cleanup(): Promise<void>;
}

function candidateKey(candidate: CandidateFixture): string {
  return [
    "shadow:v1",
    candidate.tokenAddress.toLowerCase(),
    candidate.poolAddress.toLowerCase(),
    candidate.decisionBlock,
    candidate.decisionAt,
  ].join(":");
}

function transactionHash(number: number): string {
  return `0x${number.toString(16).padStart(64, "0")}`;
}

async function createFixture(options: {
  readonly candidates?: readonly CandidateFixture[];
  readonly priceUpdatedAt?: number;
  readonly poolQuoteMismatch?: boolean;
} = {}): Promise<Fixture> {
  const candidates = options.candidates ?? [{
    tokenAddress: V2_TOKEN,
    poolAddress: V2_POOL,
    ammVersion: "v2",
    decisionBlock: 200,
    decisionAt: DECISION_AT,
    feeTier: 30,
  }];
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-preparer-"));
  const frozenArtifactPath = join(directory, "policy.txt");
  const frozenCodePath = join(directory, "policy.ts");
  const freezeManifestPath = join(directory, "freeze.json");
  const researchDatabasePath = join(directory, "research.sqlite");
  const pricingDatabasePath = join(directory, "pricing.sqlite");
  const creationEvidencePath = join(directory, "creation-evidence.json");
  const oracleOutputPath = join(directory, "oracle.json");
  const riskOutputPath = join(directory, "risk.json");
  await writeFile(frozenArtifactPath, PROTOCOL_ARTIFACT);
  await writeFile(frozenCodePath, PROTOCOL_ARTIFACT);
  const { createHash } = await import("node:crypto");
  const artifactSha256 = createHash("sha256").update(PROTOCOL_ARTIFACT).digest("hex");
  const freeze = {
    schemaVersion: 1,
    freezeId: "prospective-replay-test-v1",
    frozenAt: FROZEN_AT,
    developmentWindow: null,
    testWindow: { start: FROZEN_AT, end: FROZEN_AT + 1_000_000 },
    policyId: "test-policy-v1",
    policy: { id: "test-policy-v1" },
    fixedUsdNotionalE8: "2500000000",
    horizonMs: 1_000,
    maxExitSchedulingDelayMs: 500,
    maxOraclePriceAgeMs: 20_000,
    gasMultiplierBps: 20_000,
    riskThresholds: {
      maxHolderTop1Bps: 2_000,
      maxHolderTop5Bps: "5000",
      minV2BurnedLpBps: 8_000,
      maxV2CreatorLinkedLpBps: "1000",
      unknownIsVeto: true,
    },
    lockerAssumptions: { knownCodeHashesOnly: true, unknownIsVeto: true },
    minimumSampleSize: 1,
    maximumUnresolvedRateBps: 500,
    unresolvedAsLossSensitivity: true,
    confidenceLevel: 0.95,
    bootstrapCount: 100,
    hypothesisFamily: "test",
    alphaSpending: "single read",
    artifacts: [
      { kind: "input", path: "policy.txt", sha256: artifactSha256 },
      { kind: "code", path: "policy.ts", sha256: artifactSha256 },
    ],
  };
  await writeFile(freezeManifestPath, `${JSON.stringify(freeze, null, 2)}\n`);
  const { confirmatoryFreezeSha256, parseConfirmatoryFreezeProtocol } =
    await import("../src/research/confirmatory-freeze.js");
  const protocolSha256 = confirmatoryFreezeSha256(parseConfirmatoryFreezeProtocol(freeze));

  const research = new DatabaseSync(researchDatabasePath);
  research.exec(`
    CREATE TABLE shadow_candidates (
      protocol_hash TEXT NOT NULL,
      token_address TEXT NOT NULL,
      pair_address TEXT NOT NULL,
      candidate_key TEXT NOT NULL,
      first_observed_at INTEGER NOT NULL,
      first_observed_block INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE TABLE pools (
      address TEXT NOT NULL,
      factory_address TEXT NOT NULL,
      amm_version TEXT NOT NULL,
      token0 TEXT NOT NULL,
      token1 TEXT NOT NULL,
      fee_bps INTEGER,
      created_block INTEGER,
      created_tx_hash TEXT,
      source TEXT NOT NULL
    );
  `);
  const insertCandidate = research.prepare(`
    INSERT INTO shadow_candidates VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertPool = research.prepare(`INSERT INTO pools VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [index, candidate] of candidates.entries()) {
    const key = candidateKey(candidate);
    insertCandidate.run(
      protocolSha256,
      candidate.tokenAddress.toLowerCase(),
      candidate.poolAddress.toLowerCase(),
      key,
      candidate.decisionAt,
      candidate.decisionBlock,
      JSON.stringify({
        schemaVersion: 1,
        status: "pending_exact_replay",
        confirmatoryEligible: true,
        protocolSha256,
        policyId: "test-policy-v1",
        candidateKey: key,
        observedAt: candidate.decisionAt,
        blockNumber: candidate.decisionBlock,
        pairAddress: candidate.poolAddress,
        tokenAddress: candidate.tokenAddress,
        quoteAddress: QUOTE_TOKENS.weth,
        ammVersion: candidate.ammVersion,
      }),
    );
    insertPool.run(
      candidate.poolAddress.toLowerCase(),
      FACTORIES[candidate.ammVersion].toLowerCase(),
      candidate.ammVersion,
      candidate.tokenAddress.toLowerCase(),
      options.poolQuoteMismatch && index === 0
        ? V3_TOKEN.toLowerCase()
        : QUOTE_TOKENS.weth.toLowerCase(),
      candidate.feeTier,
      100 + index,
      null,
      "factory_log",
    );
  }
  research.close();

  const pricing = new DatabaseSync(pricingDatabasePath);
  pricing.exec(`
    CREATE TABLE chainlink_rounds (
      feed_address TEXT NOT NULL,
      round_id TEXT NOT NULL,
      answer_e8 TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL
    );
  `);
  pricing.prepare("INSERT INTO chainlink_rounds VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    CHAINLINK_ETH_USD_PROXY.toLowerCase(),
    "42",
    "200000000000",
    options.priceUpdatedAt ?? Math.floor(DECISION_AT / 1_000) - 10,
    190,
    transactionHash(42),
    0,
  );
  pricing.close();

  const creationAddresses = [...new Map(candidates.flatMap((candidate) => [
    candidate.tokenAddress,
    candidate.poolAddress,
  ]).concat(candidates.some((candidate) => candidate.ammVersion === "v3")
    ? [UNISWAP_DEPLOYMENTS.v3NonfungiblePositionManager]
    : []).map((address) => [address.toLowerCase(), address])).values()];
  const poolByAddress = new Map(candidates.map((candidate, index) =>
    [candidate.poolAddress.toLowerCase(), 100 + index]));
  const result = creationAddresses.map((address, index) => ({
    contractAddress: address,
    contractCreator: CREATOR,
    contractFactory: "",
    txHash: transactionHash(index + 1),
    blockNumber: String(poolByAddress.get(address.toLowerCase()) ?? 50),
    timestamp: String(Math.floor(FROZEN_AT / 1_000)),
  }));
  await writeFile(creationEvidencePath, `${JSON.stringify({
    schemaVersion: 1,
    generatedAt: FROZEN_AT + 10,
    apiUrl: "https://blockscout.invalid/api",
    sourceManifestSha256: SOURCE_SHA256,
    requestedAddresses: creationAddresses,
    batches: [{
      requestedAddresses: creationAddresses,
      response: { status: "1", message: "OK", result },
    }],
  }, null, 2)}\n`);

  return {
    directory,
    protocolSha256,
    candidates,
    input: {
      freezeManifestPath,
      researchDatabasePath,
      pricingDatabasePath,
      creationEvidencePath,
      oracleOutputPath,
      riskOutputPath,
      now: FROZEN_AT + 900_000,
    },
    cleanup: async () => rm(directory, { recursive: true, force: true }),
  };
}

test("binds exact candidate identity, fixed notional, bounded price, fee tier, and risk inputs", async () => {
  const fixture = await createFixture({ candidates: [
    {
      tokenAddress: V3_TOKEN,
      poolAddress: V3_POOL,
      ammVersion: "v3",
      decisionBlock: 210,
      decisionAt: DECISION_AT + 1_000,
      feeTier: 10_000,
    },
    {
      tokenAddress: V2_TOKEN,
      poolAddress: V2_POOL,
      ammVersion: "v2",
      decisionBlock: 200,
      decisionAt: DECISION_AT,
      feeTier: 30,
    },
  ] });
  try {
    const result = await prepareConfirmatoryReplay(fixture.input);
    assert.equal(result.emittedCandidates, 2);
    const oracle = parseOracleManifest(JSON.parse(
      await readFile(fixture.input.oracleOutputPath, "utf8"),
    ) as unknown);
    assert.deepEqual(oracle.cases.map((candidate) => candidate.caseId), [
      candidateKey(fixture.candidates[1]!),
      candidateKey(fixture.candidates[0]!),
    ]);
    assert.deepEqual(oracle.cases.map((candidate) => candidate.amountInRaw), [
      "12500000000000000",
      "12500000000000000",
    ]);
    assert.equal(oracle.cases[1]?.feeTier, 10_000);
    assert.deepEqual(oracle.cases[0]?.selection, {
      entryAt: DECISION_AT,
      notionalUsdE8: "2500000000",
      cohortRole: "profitability",
      cohortSplit: "test",
      chainlinkFeedAddress: getAddress(CHAINLINK_ETH_USD_PROXY),
      chainlinkRoundId: "42",
      chainlinkAnswerE8: "200000000000",
      chainlinkBlockNumber: 190,
      chainlinkUpdatedAt: Math.floor(DECISION_AT / 1_000) - 10,
      chainlinkAgeSeconds: 10,
    });

    const riskValue = JSON.parse(await readFile(fixture.input.riskOutputPath, "utf8")) as Record<string, unknown>;
    assert.equal(parseRiskManifest(riskValue).subjects.length, 5);
    const assessment = parseRiskAssessmentManifest(riskValue);
    assert.deepEqual(assessment.cases.map((candidate) => candidate.caseId), oracle.cases.map((candidate) => candidate.caseId));
    assert.deepEqual(riskValue.lockerAssumptions, { knownCodeHashesOnly: true, unknownIsVeto: true });
    assert.equal((riskValue.cases as Array<Record<string, unknown>>)[0]?.candidateKey, oracle.cases[0]?.caseId);
  } finally {
    await fixture.cleanup();
  }
});

test("fails preparation explicitly for stale pricing and leaves existing outputs intact", async () => {
  const fixture = await createFixture({ priceUpdatedAt: Math.floor(DECISION_AT / 1_000) - 21 });
  try {
    await writeFile(fixture.input.oracleOutputPath, "old oracle\n");
    await writeFile(fixture.input.riskOutputPath, "old risk\n");
    await assert.rejects(
      prepareConfirmatoryReplay(fixture.input),
      /stale Chainlink price age 21000ms exceeds frozen maximum 20000ms/u,
    );
    assert.equal(await readFile(fixture.input.oracleOutputPath, "utf8"), "old oracle\n");
    assert.equal(await readFile(fixture.input.riskOutputPath, "utf8"), "old risk\n");
    const entries = (await import("node:fs/promises")).readdir(fixture.directory);
    assert.deepEqual((await entries).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    await fixture.cleanup();
  }
});

test("keeps explicitly unsupported creation provenance in the risk-veto denominator", async () => {
  const fixture = await createFixture();
  try {
    const v1 = JSON.parse(await readFile(fixture.input.creationEvidencePath, "utf8")) as {
      apiUrl: string;
      requestedAddresses: Address[];
      batches: Array<{ requestedAddresses: Address[]; response: { status: string; message: string; result: Array<Record<string, unknown>> } }>;
    };
    const confirmed = v1.batches[0]!.response.result.filter((row) =>
      String(row.contractAddress).toLowerCase() !== V2_TOKEN.toLowerCase());
    await writeFile(fixture.input.creationEvidencePath, `${JSON.stringify({
      schemaVersion: 2,
      generatedAt: FROZEN_AT + 10,
      apiUrl: v1.apiUrl,
      rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
      sourceManifestSha256: confirmatoryCreationEvidenceSourceSha256(
        fixture.protocolSha256,
        v1.requestedAddresses,
      ),
      requestedAddresses: v1.requestedAddresses,
      blockscoutBatches: [{
        requestedAddresses: confirmed.map((row) => row.contractAddress as Address),
        response: { status: "1", message: "OK", result: confirmed },
      }],
      rpcCreations: [],
      unsupportedCreations: [{
        requestedAddress: V2_TOKEN,
        reason: "unsupported_internal_creation_proof",
        blockscoutResponse: { status: "1", message: "OK", result: [] },
      }],
    }, null, 2)}\n`);

    const result = await prepareConfirmatoryReplay(fixture.input);
    assert.equal(result.emittedCandidates, 1);
    const risk = JSON.parse(await readFile(fixture.input.riskOutputPath, "utf8")) as {
      subjects: Array<{ kind: string }>;
      cases: Array<{ unsupportedCreationRoles?: string[]; creatorAddresses: string[] }>;
    };
    assert.deepEqual(risk.cases[0]?.unsupportedCreationRoles, ["token"]);
    assert.deepEqual(risk.cases[0]?.creatorAddresses, []);
    assert.deepEqual(risk.subjects.map((subject) => subject.kind), ["v2_lp_transfer"]);
  } finally {
    await fixture.cleanup();
  }
});

test("fails closed for pending candidates unless includePending reports without emission", async () => {
  const fixture = await createFixture();
  try {
    const pendingInput = { ...fixture.input, now: DECISION_AT + 1_499 };
    await assert.rejects(
      prepareConfirmatoryReplay(pendingInput),
      /have not reached the frozen horizon plus maximum scheduling delay/u,
    );
    const result = await prepareConfirmatoryReplay({ ...pendingInput, includePending: true });
    assert.equal(result.totalCandidates, 1);
    assert.equal(result.pendingCandidates, 1);
    assert.equal(result.emittedCandidates, 0);
    assert.equal(result.oracleManifest, null);
    assert.equal(result.riskManifest, null);
    await assert.rejects(readFile(fixture.input.oracleOutputPath), /ENOENT/u);
    await assert.rejects(readFile(fixture.input.riskOutputPath), /ENOENT/u);
  } finally {
    await fixture.cleanup();
  }
});

test("rejects ambiguous candidates and pool metadata mismatches", async () => {
  const duplicate = await createFixture({ candidates: [
    {
      tokenAddress: V2_TOKEN,
      poolAddress: V2_POOL,
      ammVersion: "v2",
      decisionBlock: 200,
      decisionAt: DECISION_AT,
      feeTier: 30,
    },
    {
      tokenAddress: V2_TOKEN,
      poolAddress: V2_POOL,
      ammVersion: "v2",
      decisionBlock: 201,
      decisionAt: DECISION_AT + 1,
      feeTier: 30,
    },
  ] });
  try {
    await assert.rejects(
      prepareConfirmatoryReplay(duplicate.input),
      /ambiguous duplicate (?:market|address)/u,
    );
  } finally {
    await duplicate.cleanup();
  }

  const mismatch = await createFixture({ poolQuoteMismatch: true });
  try {
    await assert.rejects(
      prepareConfirmatoryReplay(mismatch.input),
      /pool token metadata does not match candidate token and quote/u,
    );
  } finally {
    await mismatch.cleanup();
  }
});

test("orders deterministically, replaces outputs atomically, and never changes source DB bytes", async () => {
  const fixture = await createFixture({ candidates: [
    {
      tokenAddress: V3_TOKEN,
      poolAddress: V3_POOL,
      ammVersion: "v3",
      decisionBlock: 210,
      decisionAt: DECISION_AT + 1_000,
      feeTier: 500,
    },
    {
      tokenAddress: V2_TOKEN,
      poolAddress: V2_POOL,
      ammVersion: "v2",
      decisionBlock: 200,
      decisionAt: DECISION_AT,
      feeTier: 30,
    },
  ] });
  try {
    const researchBefore = await readFile(fixture.input.researchDatabasePath);
    const pricingBefore = await readFile(fixture.input.pricingDatabasePath);
    await writeFile(fixture.input.oracleOutputPath, "not json\n");
    await writeFile(fixture.input.riskOutputPath, "not json\n");
    await prepareConfirmatoryReplay(fixture.input);
    const firstOracle = await readFile(fixture.input.oracleOutputPath);
    const firstRisk = await readFile(fixture.input.riskOutputPath);
    await prepareConfirmatoryReplay(fixture.input);
    assert.deepEqual(await readFile(fixture.input.oracleOutputPath), firstOracle);
    assert.deepEqual(await readFile(fixture.input.riskOutputPath), firstRisk);
    assert.deepEqual(await readFile(fixture.input.researchDatabasePath), researchBefore);
    assert.deepEqual(await readFile(fixture.input.pricingDatabasePath), pricingBefore);
    assert.deepEqual(
      parseOracleManifest(JSON.parse(firstOracle.toString()) as unknown).cases.map((candidate) => candidate.blockNumber),
      [200, 210],
    );
  } finally {
    await fixture.cleanup();
  }
});
