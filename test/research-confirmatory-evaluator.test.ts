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
import {
  evaluateConfirmatoryArtifact,
  evaluateConfirmatoryResults,
  type ConfirmatoryOutcomeArtifact,
  type ResolvedConfirmatoryOutcome,
} from "../src/research/evaluate-confirmatory.js";

const NOTIONAL = "10000000000";
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function verifiedFreeze(overrides: Partial<ConfirmatoryFreezeProtocol> = {}): VerifiedConfirmatoryFreeze {
  const protocol = parseConfirmatoryFreezeProtocol({
    schemaVersion: 1,
    freezeId: "confirmatory-evaluator-test-v1",
    frozenAt: 1_000,
    developmentWindow: null,
    testWindow: { start: 1_000, end: 10_000 },
    policyId: "frozen-policy-v1",
    policy: { id: "frozen-policy-v1" },
    fixedUsdNotionalE8: NOTIONAL,
    horizonMs: 300_000,
    maxExitSchedulingDelayMs: 60_000,
    maxOraclePriceAgeMs: 3_600_000,
    gasMultiplierBps: 20_000,
    riskThresholds: { unknownIsVeto: true },
    lockerAssumptions: { knownOnly: true },
    minimumSampleSize: 2,
    maximumUnresolvedRateBps: 0,
    unresolvedAsLossSensitivity: true,
    confidenceLevel: 0.9,
    bootstrapCount: 500,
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

function candidate(index: number, overrides: Partial<ConfirmatoryShadowCandidate> = {}): ConfirmatoryShadowCandidate {
  const tokenAddress = getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`);
  const pairAddress = getAddress(`0x${(index + 101).toString(16).padStart(40, "0")}`);
  return {
    protocolSha256: "aa".repeat(32),
    tokenAddress,
    pairAddress,
    candidateKey: `candidate-${index}`,
    firstObservedAt: 2_000 + index,
    firstObservedBlock: 100 + index,
    snapshot: null,
    ...overrides,
  };
}

function candidatesFor(freeze: VerifiedConfirmatoryFreeze, count: number): ConfirmatoryShadowCandidate[] {
  return Array.from({ length: count }, (_, index) => candidate(index, { protocolSha256: freeze.protocolSha256 }));
}

function resolved(
  candidateRow: ConfirmatoryShadowCandidate,
  netPnlUsdE8: string,
  netReturnBps: number,
): ResolvedConfirmatoryOutcome {
  return {
    candidateKey: candidateRow.candidateKey,
    decisionAt: candidateRow.firstObservedAt,
    decisionBlock: candidateRow.firstObservedBlock,
    status: "resolved",
    netPnlUsdE8,
    netReturnBps,
  };
}

function artifact(
  freeze: VerifiedConfirmatoryFreeze,
  outcomes: ConfirmatoryOutcomeArtifact["outcomes"],
): ConfirmatoryOutcomeArtifact {
  return { schemaVersion: 1, protocolSha256: freeze.protocolSha256, outcomes };
}

test("verifies paths, uses the database denominator, and returns a positive verdict", async () => {
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-evaluator-"));
  try {
    const inputText = "frozen input\n";
    const codeText = "frozen code\n";
    await writeFile(join(directory, "input.json"), inputText);
    await writeFile(join(directory, "policy.ts"), codeText);
    const manifest = {
      ...verifiedFreeze().protocol,
      artifacts: [
        { kind: "input", path: "input.json", sha256: sha256(inputText) },
        { kind: "code", path: "policy.ts", sha256: sha256(codeText) },
      ],
    };
    const parsed = parseConfirmatoryFreezeProtocol(manifest);
    const protocolSha256 = confirmatoryFreezeSha256(parsed);
    const manifestPath = join(directory, "freeze.json");
    const databasePath = join(directory, "research.sqlite");
    const outcomesPath = join(directory, "outcomes.json");
    await writeFile(manifestPath, JSON.stringify(manifest));

    const database = new ResearchDb(databasePath);
    const first = databaseShadowAction(protocolSha256, 0);
    const second = databaseShadowAction(protocolSha256, 1);
    database.insertEngineAction(first.action);
    database.insertEngineAction(second.action);
    database.close();
    const databaseBefore = sha256((await readFile(databasePath)).toString("base64"));
    await writeFile(outcomesPath, JSON.stringify({
      schemaVersion: 1,
      protocolSha256,
      outcomes: [
        resolved(first.candidate, "1000000000", 1_000),
        resolved(second.candidate, "2000000000", 2_000),
      ],
    }));

    const report = await evaluateConfirmatoryResults({ manifestPath, databasePath, outcomeArtifactPath: outcomesPath });
    assert.equal(report.coverage.denominatorCount, 2);
    assert.equal(report.coverage.allRowsAccountedFor, true);
    assert.equal(report.ordinaryResolved.totalNetPnlUsdE8, "3000000000");
    assert.ok((report.ordinaryResolved.meanNetReturnBootstrapCi?.lower ?? 0) > 0);
    assert.ok((report.pessimisticUnresolvedAsTotalLoss.meanNetReturnBootstrapCi?.lower ?? 0) > 0);
    assert.equal(report.verdict, "positive_after_cost_edge");
    assert.deepEqual(report.reasons, []);
    assert.equal(sha256((await readFile(databasePath)).toString("base64")), databaseBefore);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("returns no-positive when complete after-cost results are negative", () => {
  const freeze = verifiedFreeze();
  const rows = candidatesFor(freeze, 2);
  const report = evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "1000000000", 1_000),
      resolved(rows[1]!, "-3000000000", -3_000),
    ]),
  });

  assert.equal(report.verdict, "no_positive_after_cost_edge");
  assert.equal(report.ordinaryResolved.totalNetPnlUsdE8, "-2000000000");
  assert.match(report.reasons.join(" "), /lower confidence bound|Total resolved net PnL/u);
});

test("counts missing outcomes as unresolved and rejects extra or duplicate outcomes", () => {
  const freeze = verifiedFreeze({ maximumUnresolvedRateBps: 10_000 });
  const rows = candidatesFor(freeze, 2);
  const missing = evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [resolved(rows[0]!, "1000000000", 1_000)]),
  });
  assert.equal(missing.verdict, "insufficient_data");
  assert.equal(missing.coverage.unresolvedCount, 1);
  assert.equal(missing.coverage.missingOutcomeCount, 1);
  assert.equal(missing.coverage.allRowsAccountedFor, false);
  assert.equal(missing.pessimisticUnresolvedAsTotalLoss.unresolvedAsTotalLossCount, 1);

  const extra = candidate(99, { protocolSha256: freeze.protocolSha256 });
  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "1000000000", 1_000),
      resolved(rows[1]!, "1000000000", 1_000),
      resolved(extra, "1000000000", 1_000),
    ]),
  }), /extra candidateKey/u);

  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "1000000000", 1_000),
      resolved(rows[0]!, "1000000000", 1_000),
    ]),
  }), /duplicate candidateKey/u);
});

test("returns insufficient data when the frozen unresolved maximum is exceeded", () => {
  const freeze = verifiedFreeze({ minimumSampleSize: 4, maximumUnresolvedRateBps: 2_500 });
  const rows = candidatesFor(freeze, 4);
  const report = evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "2000000000", 2_000),
      resolved(rows[1]!, "2000000000", 2_000),
      unresolved(rows[2]!, "archive_gap"),
      unresolved(rows[3]!, "archive_gap"),
    ]),
  });

  assert.equal(report.coverage.unresolvedRateBps, 5_000);
  assert.equal(report.verdict, "insufficient_data");
  assert.match(report.reasons.join(" "), /exceeds frozen maximum/u);
});

test("rejects PnL mismatches, identity mismatches, and test-window leakage", () => {
  const freeze = verifiedFreeze();
  const rows = candidatesFor(freeze, 2);
  const validSecond = resolved(rows[1]!, "1000000000", 1_000);

  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "1000000000", 999),
      validSecond,
    ]),
  }), /inconsistent with netPnlUsdE8/u);

  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      { ...resolved(rows[0]!, "1000000000", 1_000), decisionBlock: 999 },
      validSecond,
    ]),
  }), /does not match candidate block/u);

  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      { ...resolved(rows[0]!, "1000000000", 1_000), decisionAt: 999 },
      validSecond,
    ]),
  }), /does not match candidate time/u);

  const leaked = [
    rows[0]!,
    { ...rows[1]!, firstObservedAt: freeze.protocol.testWindow.end },
  ];
  assert.throws(() => evaluateConfirmatoryArtifact({
    freeze,
    candidates: leaked,
    outcomeArtifact: artifact(freeze, []),
  }), /outside the frozen test window/u);
});

test("bootstrap confidence intervals are deterministic", () => {
  const freeze = verifiedFreeze({ minimumSampleSize: 4 });
  const rows = candidatesFor(freeze, 4);
  const input = {
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "1000000000", 1_000),
      resolved(rows[1]!, "2000000000", 2_000),
      resolved(rows[2]!, "3000000000", 3_000),
      resolved(rows[3]!, "4000000000", 4_000),
    ]),
  };
  const first = evaluateConfirmatoryArtifact(input);
  const second = evaluateConfirmatoryArtifact(input);

  assert.deepEqual(first.ordinaryResolved.meanNetReturnBootstrapCi, second.ordinaryResolved.meanNetReturnBootstrapCi);
  assert.deepEqual(
    first.pessimisticUnresolvedAsTotalLoss.meanNetReturnBootstrapCi,
    second.pessimisticUnresolvedAsTotalLoss.meanNetReturnBootstrapCi,
  );
});

test("preserves resolved returns below minus 100 percent", () => {
  const freeze = verifiedFreeze();
  const rows = candidatesFor(freeze, 2);
  const report = evaluateConfirmatoryArtifact({
    freeze,
    candidates: rows,
    outcomeArtifact: artifact(freeze, [
      resolved(rows[0]!, "-15000000000", -15_000),
      resolved(rows[1]!, "1000000000", 1_000),
    ]),
  });

  assert.equal(report.ordinaryResolved.minimumNetReturnBps, -15_000);
  assert.equal(report.pessimisticUnresolvedAsTotalLoss.minimumNetReturnBps, -15_000);
});

function unresolved(candidateRow: ConfirmatoryShadowCandidate, reason: string) {
  return {
    candidateKey: candidateRow.candidateKey,
    decisionAt: candidateRow.firstObservedAt,
    decisionBlock: candidateRow.firstObservedBlock,
    status: "unresolved" as const,
    unresolvedReason: reason,
  };
}

function databaseShadowAction(protocolSha256: string, index: number): {
  readonly action: Action;
  readonly candidate: ConfirmatoryShadowCandidate;
} {
  const tokenAddress = getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`);
  const pairAddress = getAddress(`0x${(index + 101).toString(16).padStart(40, "0")}`);
  const observedAt = 2_000 + index;
  const blockNumber = 100 + index;
  const candidateKey = [
    "shadow:v1",
    tokenAddress.toLowerCase(),
    pairAddress.toLowerCase(),
    blockNumber,
    observedAt,
  ].join(":");
  return {
    action: {
      type: "record",
      strategy: "shadow-observer",
      eventSequence: index + 1,
      createdAt: observedAt,
      payload: {
        key: candidateKey,
        value: {
          schemaVersion: 1,
          status: "pending_exact_replay",
          confirmatoryEligible: true,
          protocolSha256,
          candidateKey,
          tokenAddress,
          pairAddress,
          observedAt,
          blockNumber,
        },
      },
    },
    candidate: {
      protocolSha256,
      tokenAddress,
      pairAddress,
      candidateKey,
      firstObservedAt: observedAt,
      firstObservedBlock: blockNumber,
      snapshot: null,
    },
  };
}
