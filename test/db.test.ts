import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress } from "viem";
import { FACTORIES, RESEARCH_REFERENCES } from "../src/constants.js";
import { ResearchDb } from "../src/db.js";
import type { Action } from "../src/engine/strategy.js";
import type { PaperExecutionRecord } from "../src/paper/types.js";

const SHADOW_PAIR = getAddress("0x0000000000000000000000000000000000000010");
const SHADOW_TOKEN = getAddress("0x0000000000000000000000000000000000000020");
const PROTOCOL_A = "aa".repeat(32);
const PROTOCOL_B = "bb".repeat(32);

function shadowAction(input: {
  protocolSha256: string | null;
  observedAt?: number;
  blockNumber?: number;
  candidateKey?: string;
  marker?: string;
  pairAddress?: typeof SHADOW_PAIR;
  tokenAddress?: typeof SHADOW_TOKEN;
}): Action {
  const observedAt = input.observedAt ?? 1_000;
  const blockNumber = input.blockNumber ?? 100;
  const pairAddress = input.pairAddress ?? SHADOW_PAIR;
  const tokenAddress = input.tokenAddress ?? SHADOW_TOKEN;
  const candidateKey = input.candidateKey ?? [
    "shadow:v1",
    tokenAddress.toLowerCase(),
    pairAddress.toLowerCase(),
    blockNumber,
    observedAt,
  ].join(":");
  const confirmatoryEligible =
    input.protocolSha256 !== null && /^[0-9a-f]{64}$/u.test(input.protocolSha256);
  return {
    type: "record",
    strategy: "shadow-observer",
    eventSequence: observedAt,
    createdAt: observedAt,
    payload: {
      key: candidateKey,
      value: {
        schemaVersion: 1,
        status: confirmatoryEligible
          ? "pending_exact_replay"
          : "exploratory_unfrozen_protocol",
        confirmatoryEligible,
        protocolSha256: input.protocolSha256,
        candidateKey,
        observedAt,
        blockNumber,
        pairAddress,
        tokenAddress,
        marker: input.marker ?? "first",
      },
    },
  };
}

test("persists scanner state, raw snapshots, and pools", () => {
  const db = new ResearchDb(":memory:");
  const reference = RESEARCH_REFERENCES[0];

  try {
    db.setState("cursor", "123", 1000);
    assert.equal(db.getState("cursor"), "123");

    const rawId = db.insertRaw({
      source: "test",
      observedAt: 1000,
      subjectType: "fixture",
      subjectAddress: reference.pool,
      payload: { ok: true },
    });
    assert.equal(rawId, 1);

    db.upsertPool(
      {
        address: reference.pool,
        factoryAddress: FACTORIES[reference.version],
        ammVersion: reference.version,
        token0: reference.token0,
        token1: reference.token1,
        feeBps: reference.feeBps,
        createdBlock: null,
        createdTxHash: null,
        source: "research_seed",
      },
      1000,
    );

    const pools = db.listPools();
    assert.equal(pools.length, 1);
    assert.equal(pools[0]?.address, reference.pool);
  } finally {
    db.close();
  }
});

test("suppresses duplicate confirmatory candidates without changing engine actions", () => {
  const db = new ResearchDb(":memory:");
  try {
    db.insertEngineAction(shadowAction({ protocolSha256: PROTOCOL_A }));
    db.insertEngineAction(shadowAction({ protocolSha256: PROTOCOL_A, marker: "duplicate" }));

    const candidates = db.listConfirmatoryCandidates(PROTOCOL_A);
    const actionCount = db.database
      .prepare("SELECT count(*) AS count FROM engine_actions")
      .get() as { count: number };
    assert.equal(candidates.length, 1);
    assert.equal((candidates[0]?.snapshot as { marker?: string }).marker, "first");
    assert.equal(Number(actionCount.count), 2);
    assert.throws(
      () => db.database.prepare("UPDATE shadow_candidates SET first_observed_at = 0").run(),
      /shadow candidates are immutable/u,
    );
  } finally {
    db.close();
  }
});

test("suppresses a later observation of the same pool after a database restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "memecoin-shadow-"));
  const path = join(directory, "research.sqlite");
  try {
    const first = new ResearchDb(path);
    first.insertEngineAction(shadowAction({ protocolSha256: PROTOCOL_A }));
    first.close();

    const restarted = new ResearchDb(path);
    try {
      restarted.insertEngineAction(shadowAction({
        protocolSha256: PROTOCOL_A,
        observedAt: 2_000,
        blockNumber: 200,
      }));
      const candidates = restarted.listConfirmatoryCandidates(PROTOCOL_A);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0]?.firstObservedAt, 1_000);
    } finally {
      restarted.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("separates protocols and returns each protocol in deterministic order", () => {
  const db = new ResearchDb(":memory:");
  const secondPair = getAddress("0x0000000000000000000000000000000000000011");
  const secondToken = getAddress("0x0000000000000000000000000000000000000021");
  try {
    db.insertEngineAction(shadowAction({ protocolSha256: PROTOCOL_A, observedAt: 3_000, blockNumber: 30 }));
    db.insertEngineAction(shadowAction({ protocolSha256: PROTOCOL_B, observedAt: 2_000, blockNumber: 20 }));
    db.insertEngineAction(shadowAction({
      protocolSha256: PROTOCOL_A,
      observedAt: 2_000,
      blockNumber: 20,
      pairAddress: secondPair,
      tokenAddress: secondToken,
    }));

    assert.deepEqual(
      db.listConfirmatoryCandidates(PROTOCOL_A).map((candidate) => candidate.firstObservedBlock),
      [20, 30],
    );
    assert.deepEqual(
      db.listConfirmatoryCandidates(PROTOCOL_B).map((candidate) => candidate.firstObservedBlock),
      [20],
    );
  } finally {
    db.close();
  }
});

test("keeps missing and invalid protocol hashes exploratory only", () => {
  const db = new ResearchDb(":memory:");
  try {
    db.insertEngineAction(shadowAction({ protocolSha256: null }));
    db.insertEngineAction(shadowAction({ protocolSha256: "invalid" }));

    const candidateCount = db.database
      .prepare("SELECT count(*) AS count FROM shadow_candidates")
      .get() as { count: number };
    const actionCount = db.database
      .prepare("SELECT count(*) AS count FROM engine_actions")
      .get() as { count: number };
    assert.equal(Number(candidateCount.count), 0);
    assert.equal(Number(actionCount.count), 2);
    assert.deepEqual(db.listConfirmatoryCandidates("invalid"), []);
  } finally {
    db.close();
  }
});

test("persists inert engine actions and bigint paper records", () => {
  const db = new ResearchDb(":memory:");
  const reference = RESEARCH_REFERENCES[0];
  try {
    const action: Action = {
      type: "record",
      strategy: "fixture",
      eventSequence: 1,
      createdAt: 1_000,
      payload: { key: "fixture", value: { ok: true } },
    };
    db.insertEngineAction(action);

    const record: PaperExecutionRecord = {
      proposal: {
        id: "proposal-1",
        action: "enter_long",
        signalAt: 1_000,
        observedBlock: 42,
        poolAddress: reference.pool,
        tokenIn: reference.token1,
        tokenOut: reference.token,
        amountIn: 100n,
        liquidityUsd: 100_000,
        assumptions: {
          detectionDelayMs: 20_000,
          ammFeeBps: 30,
          inputTaxBps: 0,
          outputTaxBps: 0,
          slippageBps: 50,
        },
        execution: { ammVersion: "v2", reserveIn: 1_000n, reserveOut: 2_000n },
      },
      status: "rejected",
      vetoes: [{ reason: "strategy_risk" }],
      fill: null,
    };
    db.insertPaperExecution(record, 2_000);

    const actionCount = db.database
      .prepare("SELECT count(*) AS count FROM engine_actions")
      .get() as { count: number };
    const paper = db.database
      .prepare("SELECT record_json FROM paper_executions")
      .get() as { record_json: string };
    assert.equal(Number(actionCount.count), 1);
    assert.equal(JSON.parse(paper.record_json).proposal.amountIn, "100");
  } finally {
    db.close();
  }
});
