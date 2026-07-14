import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress } from "viem";
import { ResearchDb, type ConfirmatoryShadowCandidate } from "../src/db.js";
import type { Action } from "../src/engine/strategy.js";
import {
  confirmatoryFreezeSha256,
  parseConfirmatoryFreezeProtocol,
  type ConfirmatoryFreezeProtocol,
  type VerifiedConfirmatoryFreeze,
} from "../src/research/confirmatory-freeze.js";
import { evaluateConfirmatoryArtifact } from "../src/research/evaluate-confirmatory.js";
import {
  exactReplayEvidenceSha256,
  resolveConfirmatoryArtifact,
  resolveConfirmatoryResults,
  type ExactReplayEvidenceArtifact,
  type ExactReplayEvidencePayload,
  type ExactReplayEvidenceRecord,
  type ExactReplayEvidenceResult,
  type ExactAfterGasEvidence,
} from "../src/research/resolve-confirmatory.js";

const NOTIONAL = "10000000000";
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

function verifiedFreeze(overrides: Partial<ConfirmatoryFreezeProtocol> = {}): VerifiedConfirmatoryFreeze {
  const protocol = parseConfirmatoryFreezeProtocol({
    schemaVersion: 1,
    freezeId: "confirmatory-resolver-test-v1",
    frozenAt: 1_000,
    developmentWindow: null,
    testWindow: { start: 1_000, end: 100_000 },
    policyId: "policy-v1",
    policy: { id: "policy-v1" },
    fixedUsdNotionalE8: NOTIONAL,
    horizonMs: 300,
    maxExitSchedulingDelayMs: 60,
    maxOraclePriceAgeMs: 1_000,
    gasMultiplierBps: 20_000,
    riskThresholds: { unknownIsVeto: true },
    lockerAssumptions: { knownOnly: true },
    minimumSampleSize: 1,
    maximumUnresolvedRateBps: 10_000,
    unresolvedAsLossSensitivity: true,
    confidenceLevel: 0.9,
    bootstrapCount: 20,
    hypothesisFamily: "single frozen test",
    alphaSpending: "one read",
    artifacts: [
      { kind: "input", path: "input.json", sha256: "aa".repeat(32) },
      { kind: "code", path: "policy.ts", sha256: "bb".repeat(32) },
    ],
    ...overrides,
  });
  return { protocol, protocolSha256: confirmatoryFreezeSha256(protocol) };
}

function candidate(index: number, freeze: VerifiedConfirmatoryFreeze): ConfirmatoryShadowCandidate {
  const tokenAddress = getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`);
  const pairAddress = getAddress(`0x${(index + 101).toString(16).padStart(40, "0")}`);
  const firstObservedAt = 2_000 + index;
  const firstObservedBlock = 100 + index;
  const candidateKey = [
    "shadow:v1",
    tokenAddress.toLowerCase(),
    pairAddress.toLowerCase(),
    firstObservedBlock,
    firstObservedAt,
  ].join(":");
  return {
    protocolSha256: freeze.protocolSha256,
    tokenAddress,
    pairAddress,
    candidateKey,
    firstObservedAt,
    firstObservedBlock,
    snapshot: null,
  };
}

function evidenceFor(
  row: ConfirmatoryShadowCandidate,
  freeze: VerifiedConfirmatoryFreeze,
  result: ExactReplayEvidenceResult,
): ExactReplayEvidenceRecord {
  return {
    candidateKey: row.candidateKey,
    tokenAddress: row.tokenAddress,
    pairAddress: row.pairAddress,
    decisionAt: row.firstObservedAt,
    decisionBlock: row.firstObservedBlock,
    targetExitAt: row.firstObservedAt + freeze.protocol.horizonMs,
    result,
  };
}

function evidenceArtifact(
  freeze: VerifiedConfirmatoryFreeze,
  evidence: readonly ExactReplayEvidenceRecord[],
  overrides: Partial<Omit<ExactReplayEvidencePayload, "evidence" | "schemaVersion">> = {},
): ExactReplayEvidenceArtifact {
  const payload: ExactReplayEvidencePayload = {
    schemaVersion: 1,
    protocolSha256: freeze.protocolSha256,
    fixedUsdNotionalE8: freeze.protocol.fixedUsdNotionalE8,
    horizonMs: freeze.protocol.horizonMs,
    maxExitSchedulingDelayMs: freeze.protocol.maxExitSchedulingDelayMs,
    maxOraclePriceAgeMs: freeze.protocol.maxOraclePriceAgeMs,
    gasMultiplierBps: freeze.protocol.gasMultiplierBps,
    evidence,
    ...overrides,
  };
  return { ...payload, artifactSha256: exactReplayEvidenceSha256(payload) };
}

function noPosition(reason: "risk_veto" | "pre_position_market_rejection" | "no_position" = "no_position") {
  return { kind: "no_position" as const, reason };
}

test("orders every denominator candidate deterministically and makes missing evidence unresolved", () => {
  const freeze = verifiedFreeze();
  const first = candidate(0, freeze);
  const second = candidate(1, freeze);
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: [second, first],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(second, freeze, noPosition())]),
  });

  assert.equal(artifact.protocolSha256, freeze.protocolSha256);
  assert.deepEqual(artifact.outcomes.map((outcome) => outcome.candidateKey), [first.candidateKey, second.candidateKey]);
  assert.deepEqual(artifact.outcomes[0], {
    candidateKey: first.candidateKey,
    decisionAt: first.firstObservedAt,
    decisionBlock: first.firstObservedBlock,
    status: "unresolved",
    unresolvedReason: "missing_exact_replay_evidence",
  });
  assert.equal(artifact.outcomes[1]?.status, "resolved");
});

test("rejects extra, duplicate, and ambiguously duplicated evidence", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const extra = candidate(1, freeze);
  const valid = evidenceFor(row, freeze, noPosition());

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [valid, evidenceFor(extra, freeze, noPosition())]),
  }), /extra candidateKey/u);

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [valid, valid]),
  }), /duplicate candidateKey/u);

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [{ ...valid, candidateKey: "different-key" }, valid]),
  }), /ambiguous duplicate identity/u);
});

test("maps attempted-position market exit failure to total loss plus supplied exact gas", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const targetExitAt = row.firstObservedAt + freeze.protocol.horizonMs;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(row, freeze, {
      kind: "market_exit_failure",
      exitAttemptAt: targetExitAt + 10,
      exitBlock: row.firstObservedBlock + 5,
      totalGasCostUsdE8: "500000000",
    })]),
  });

  assert.deepEqual(artifact.outcomes[0], {
    candidateKey: row.candidateKey,
    decisionAt: row.firstObservedAt,
    decisionBlock: row.firstObservedBlock,
    status: "resolved",
    netPnlUsdE8: "-10500000000",
    netReturnBps: -10_500,
  });
});

test("keeps a market exit failure unresolved when after-cost gas evidence is missing", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const targetExitAt = row.firstObservedAt + freeze.protocol.horizonMs;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(row, freeze, {
      kind: "market_exit_failure",
      exitAttemptAt: targetExitAt,
      exitBlock: row.firstObservedBlock + 5,
      totalGasCostUsdE8: null,
    })]),
  });

  assert.deepEqual(artifact.outcomes[0], {
    candidateKey: row.candidateKey,
    decisionAt: row.firstObservedAt,
    decisionBlock: row.firstObservedBlock,
    status: "unresolved",
    unresolvedReason: "measurement:market_exit_failure_gas_missing",
  });
});

test("maps a missed exit scheduling window to total loss plus exact entry gas", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const schedulingDeadlineAt = row.firstObservedAt + freeze.protocol.horizonMs + freeze.protocol.maxExitSchedulingDelayMs;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(row, freeze, {
      kind: "missing_exit_window",
      schedulingDeadlineAt,
      totalGasCostUsdE8: "500000000",
    })]),
  });

  assert.deepEqual(artifact.outcomes[0], {
    candidateKey: row.candidateKey,
    decisionAt: row.firstObservedAt,
    decisionBlock: row.firstObservedBlock,
    status: "resolved",
    netPnlUsdE8: "-10500000000",
    netReturnBps: -10_500,
  });
  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(row, freeze, {
      kind: "missing_exit_window",
      schedulingDeadlineAt: schedulingDeadlineAt - 1,
      totalGasCostUsdE8: "500000000",
    })]),
  }), /deadline does not match/u);
});

test("maps all fail-closed no-position reasons to zero opportunity PnL", () => {
  const freeze = verifiedFreeze();
  const rows = [candidate(0, freeze), candidate(1, freeze), candidate(2, freeze)];
  const reasons = ["risk_veto", "pre_position_market_rejection", "no_position"] as const;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: rows,
    evidenceArtifact: evidenceArtifact(freeze, rows.map((row, index) =>
      evidenceFor(row, freeze, noPosition(reasons[index]!)))),
  });

  for (const outcome of artifact.outcomes) {
    assert.equal(outcome.status, "resolved");
    if (outcome.status === "resolved") {
      assert.equal(outcome.netPnlUsdE8, "0");
      assert.equal(outcome.netReturnBps, 0);
    }
  }
});

test("keeps infrastructure, measurement, and oracle gaps explicitly unresolved", () => {
  const freeze = verifiedFreeze();
  const rows = [candidate(0, freeze), candidate(1, freeze), candidate(2, freeze)];
  const gaps = ["infrastructure", "measurement", "oracle"] as const;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: rows,
    evidenceArtifact: evidenceArtifact(freeze, rows.map((row, index) => evidenceFor(row, freeze, {
      kind: "unresolved",
      gap: gaps[index]!,
      reason: "source_gap",
      observedAt: row.firstObservedAt + freeze.protocol.horizonMs,
      observedBlock: row.firstObservedBlock + 1,
    }))),
  });

  assert.deepEqual(artifact.outcomes.map((outcome) =>
    outcome.status === "unresolved" ? outcome.unresolvedReason : null), [
    "infrastructure:source_gap",
    "measurement:source_gap",
    "oracle:source_gap",
  ]);
});

test("preserves an exact gas-adjusted return below minus 100 percent", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const targetExitAt = row.firstObservedAt + freeze.protocol.horizonMs;
  const artifact = resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [evidenceFor(row, freeze, {
      kind: "exact_after_gas",
      exitAttemptAt: targetExitAt,
      exitBlock: row.firstObservedBlock + 10,
      oraclePriceUpdatedAt: targetExitAt - 20,
      grossPnlUsdE8: `-${NOTIONAL}`,
      totalGasCostUsdE8: "5000000000",
      netPnlUsdE8: "-15000000000",
      netReturnBps: -15_000,
    })]),
  });

  assert.equal(artifact.outcomes[0]?.status, "resolved");
  assert.equal(artifact.outcomes[0]?.status === "resolved" && artifact.outcomes[0].netReturnBps, -15_000);
});

test("rejects protocol drift, identity drift, leakage, invalid math, and open-schema fields", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const targetExitAt = row.firstObservedAt + freeze.protocol.horizonMs;
  const exactResult: ExactAfterGasEvidence = {
    kind: "exact_after_gas",
    exitAttemptAt: targetExitAt,
    exitBlock: row.firstObservedBlock + 1,
    oraclePriceUpdatedAt: targetExitAt,
    grossPnlUsdE8: "100",
    totalGasCostUsdE8: "10",
    netPnlUsdE8: "90",
    netReturnBps: 0,
  };
  const exact = evidenceFor(row, freeze, exactResult);

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [exact], { fixedUsdNotionalE8: "1" }),
  }), /does not match frozen value/u);

  const otherPair = candidate(1, freeze).pairAddress;
  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [{ ...exact, pairAddress: otherPair }]),
  }), /identity does not match/u);

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [{
      ...exact,
      result: { ...exactResult, exitAttemptAt: targetExitAt + freeze.protocol.maxExitSchedulingDelayMs + 1 },
    }]),
  }), /violates the frozen horizon/u);

  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: evidenceArtifact(freeze, [{
      ...exact,
      result: { ...exactResult, netPnlUsdE8: "91" },
    }]),
  }), /net PnL does not equal/u);

  const openSchema = evidenceArtifact(freeze, [exact]) as unknown as Record<string, unknown>;
  openSchema.unexpected = true;
  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: openSchema,
  }), /unknown field: unexpected/u);

  const tampered = evidenceArtifact(freeze, [exact]);
  (tampered.evidence[0] as { targetExitAt: number }).targetExitAt += 1;
  assert.throws(() => resolveConfirmatoryArtifact({
    freeze,
    candidates: [row],
    evidenceArtifact: tampered,
  }), /artifact SHA-256 mismatch/u);
});

test("path resolver leaves the source database byte-identical and writes the expected artifact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-resolver-"));
  try {
    const inputText = "frozen input\n";
    const codeText = "frozen code\n";
    await writeFile(join(directory, "input.json"), inputText);
    await writeFile(join(directory, "policy.ts"), codeText);
    const initial = verifiedFreeze().protocol;
    const protocol = parseConfirmatoryFreezeProtocol({
      ...initial,
      artifacts: [
        { kind: "input", path: "input.json", sha256: hash(inputText) },
        { kind: "code", path: "policy.ts", sha256: hash(codeText) },
      ],
    });
    const freeze = { protocol, protocolSha256: confirmatoryFreezeSha256(protocol) };
    const manifestPath = join(directory, "freeze.json");
    const databasePath = join(directory, "research.sqlite");
    const evidencePath = join(directory, "evidence.json");
    const outputPath = join(directory, "outcomes.json");
    await writeFile(manifestPath, JSON.stringify(protocol));

    const row = candidate(0, freeze);
    const database = new ResearchDb(databasePath);
    database.insertEngineAction(shadowAction(row));
    database.close();
    const databaseBefore = hash(await readFile(databasePath));
    await writeFile(evidencePath, JSON.stringify(evidenceArtifact(freeze, [evidenceFor(row, freeze, noPosition("risk_veto"))])));

    const result = await resolveConfirmatoryResults({ manifestPath, databasePath, evidenceArtifactPath: evidencePath, outputPath });

    assert.equal(hash(await readFile(databasePath)), databaseBefore);
    assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), result);
    assert.equal(result.outcomes.length, 1);
    assert.equal(result.outcomes[0]?.status, "resolved");
    assert.equal(evaluateConfirmatoryArtifact({
      freeze,
      candidates: [row],
      outcomeArtifact: result,
    }).coverage.allRowsAccountedFor, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function shadowAction(row: ConfirmatoryShadowCandidate): Action {
  return {
    type: "record",
    strategy: "shadow-observer",
    eventSequence: 1,
    createdAt: row.firstObservedAt,
    payload: {
      key: row.candidateKey,
      value: {
        schemaVersion: 1,
        status: "pending_exact_replay",
        confirmatoryEligible: true,
        protocolSha256: row.protocolSha256,
        candidateKey: row.candidateKey,
        tokenAddress: row.tokenAddress,
        pairAddress: row.pairAddress,
        observedAt: row.firstObservedAt,
        blockNumber: row.firstObservedBlock,
      },
    },
  };
}
