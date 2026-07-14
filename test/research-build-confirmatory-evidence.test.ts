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
  assembleConfirmatoryEvidence,
  buildConfirmatoryEvidence,
} from "../src/research/build-confirmatory-evidence.js";
import {
  confirmatoryFreezeSha256,
  parseConfirmatoryFreezeProtocol,
  type ConfirmatoryFreezeProtocol,
  type VerifiedConfirmatoryFreeze,
} from "../src/research/confirmatory-freeze.js";
import {
  exactReplayEvidenceSha256,
  parseExactReplayEvidenceArtifact,
} from "../src/research/resolve-confirmatory.js";

const NOTIONAL = "10000";
const RISK_THRESHOLDS = { maxHolderTop1Bps: "2000", unknownIsVeto: true };
const LOCKER_ASSUMPTIONS = { knownCodeHashesOnly: true, withdrawalControl: "unknown-is-veto" };
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

function verifiedFreeze(overrides: Partial<ConfirmatoryFreezeProtocol> = {}): VerifiedConfirmatoryFreeze {
  const protocol = parseConfirmatoryFreezeProtocol({
    schemaVersion: 1,
    freezeId: "confirmatory-evidence-test-v1",
    frozenAt: 1_000,
    developmentWindow: null,
    testWindow: { start: 1_000_000, end: 9_000_000 },
    policyId: "policy-v1",
    policy: { id: "policy-v1" },
    fixedUsdNotionalE8: NOTIONAL,
    horizonMs: 300_000,
    maxExitSchedulingDelayMs: 60_000,
    maxOraclePriceAgeMs: 5_000,
    gasMultiplierBps: 20_000,
    riskThresholds: RISK_THRESHOLDS,
    lockerAssumptions: LOCKER_ASSUMPTIONS,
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
  const firstObservedAt = 2_000_000 + index * 10_000;
  const firstObservedBlock = 1_000 + index;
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

function riskManifest(rows: readonly ConfirmatoryShadowCandidate[]) {
  return {
    thresholds: RISK_THRESHOLDS,
    lockerAssumptions: LOCKER_ASSUMPTIONS,
    cases: rows.map((row) => ({
      caseId: row.candidateKey,
      ammVersion: "v2",
      tokenAddress: row.tokenAddress,
      tokenCreationBlock: row.firstObservedBlock - 10,
      poolAddress: row.pairAddress,
      poolCreationBlock: row.firstObservedBlock - 5,
      decisionBlock: row.firstObservedBlock,
      creatorAddresses: [],
    })),
  };
}

function riskReport(
  rows: readonly ConfirmatoryShadowCandidate[],
  statuses: readonly ({ holders: "pass" | "veto" | "unknown"; liquidity: "pass" | "veto" | "unknown"; })[] = [],
) {
  return {
    schemaVersion: 1,
    generatedAt: 99_000_000,
    manifestPath: "/immutable/risk-manifest.json",
    databasePath: "/immutable/risk.sqlite",
    assessments: rows.map((row, index) => ({
      caseId: row.candidateKey,
      ammVersion: "v2",
      tokenAddress: row.tokenAddress,
      poolAddress: row.pairAddress,
      decisionBlock: row.firstObservedBlock,
      holders: { status: statuses[index]?.holders ?? "pass", reasons: [] },
      liquidity: { status: statuses[index]?.liquidity ?? "pass", reasons: [] },
      holderSnapshot: { state: "confirmed", sourceBlock: row.firstObservedBlock, value: {} },
      liquiditySnapshot: { state: "confirmed", sourceBlock: row.firstObservedBlock, value: {} },
      directV3PositionSnapshot: null,
    })),
  };
}

function gasOutcome(row: ConfirmatoryShadowCandidate, overrides: Record<string, unknown> = {}) {
  const targetExitAt = row.firstObservedAt + 300_000;
  const observedExitAt = targetExitAt + 2_000;
  const gross = 2_000n;
  const entryGas = 100n;
  const exitGas = 200n;
  const totalGas = entryGas + exitGas;
  const net = gross - totalGas;
  return {
    entryCaseId: row.candidateKey,
    exitCaseId: `${row.candidateKey}-exit-confirmatory`,
    split: "test",
    horizonKey: "confirmatory",
    targetExitAt,
    observedExitAt,
    exitBlockNumber: row.firstObservedBlock + 5,
    status: "complete",
    entryExecutionStatus: "complete",
    exitExecutionStatus: "complete",
    requestedUsdE8: NOTIONAL,
    entryCostUsdE8: NOTIONAL,
    unspentUsdE8: "0",
    exitProceedsUsdE8: "12000",
    portfolioValueUsdE8: "12000",
    pnlUsdE8: gross.toString(),
    returnBps: 2_000,
    wethRecoveredRaw: "1",
    unsoldTokenRaw: "0",
    chainlinkRoundId: "1",
    chainlinkAnswerE8: "200000000000",
    chainlinkUpdatedAt: Math.floor(observedExitAt / 1_000) - 1,
    chainlinkAgeSeconds: 1,
    entryGasUsed: "1",
    exitGasUsed: "1",
    entryEffectiveGasPriceWei: "1",
    exitEffectiveGasPriceWei: "1",
    entryGasCostUsdE8: entryGas.toString(),
    exitGasCostUsdE8: exitGas.toString(),
    totalGasCostUsdE8: totalGas.toString(),
    netPnlUsdE8: net.toString(),
    netReturnBps: Number(net * 10_000n / BigInt(NOTIONAL)),
    ...overrides,
  };
}

function afterGasReport(rows: readonly ConfirmatoryShadowCandidate[], overrides: readonly Record<string, unknown>[] = []) {
  return {
    schemaVersion: 1,
    generatedAt: 99_000_000,
    effectiveGasPriceMultiplierBps: 20_000,
    methodology: "exact test fixture",
    outcomes: rows.map((row, index) => gasOutcome(row, overrides[index])),
    summaries: {},
  };
}

function assemble(input: {
  readonly freeze?: VerifiedConfirmatoryFreeze;
  readonly candidates: readonly ConfirmatoryShadowCandidate[];
  readonly afterGasReport?: unknown;
  readonly riskAssessmentManifest?: unknown;
  readonly riskAssessmentReport?: unknown;
}) {
  const freeze = input.freeze ?? verifiedFreeze();
  return assembleConfirmatoryEvidence({
    freeze,
    candidates: input.candidates,
    afterGasReport: input.afterGasReport ?? afterGasReport(input.candidates),
    riskAssessmentManifest: input.riskAssessmentManifest ?? riskManifest(input.candidates),
    riskAssessmentReport: input.riskAssessmentReport ?? riskReport(input.candidates),
  });
}

test("maps every prospective risk and execution disposition", () => {
  const freeze = verifiedFreeze();
  const rows = Array.from({ length: 11 }, (_, index) => candidate(index, freeze));
  const report = riskReport(rows, [
    { holders: "veto", liquidity: "pass" },
    { holders: "pass", liquidity: "unknown" },
    ...Array.from({ length: 9 }, () => ({ holders: "pass" as const, liquidity: "pass" as const })),
  ]);
  const gas = afterGasReport(rows, [
    {},
    {},
    { status: "entry_rejected_no_trade", entryExecutionStatus: "zero_buy_output", observedExitAt: null, exitBlockNumber: null, chainlinkUpdatedAt: null, chainlinkAgeSeconds: null },
    { status: "entry_infrastructure_failure", entryExecutionStatus: "setup_failed", observedExitAt: null, exitBlockNumber: null, chainlinkUpdatedAt: null, chainlinkAgeSeconds: null },
    { status: "entry_measurement_failure", entryExecutionStatus: "balance_seed_failed", observedExitAt: null, exitBlockNumber: null, chainlinkUpdatedAt: null, chainlinkAgeSeconds: null },
    { status: "not_run", exitExecutionStatus: null, observedExitAt: null, exitBlockNumber: null, chainlinkUpdatedAt: null, chainlinkAgeSeconds: null },
    { status: "infrastructure_failure", exitExecutionStatus: "setup_failed" },
    { status: "measurement_failure", exitExecutionStatus: "balance_layout_unsupported" },
    { status: "pricing_missing", exitExecutionStatus: "complete" },
    { status: "pricing_stale", exitExecutionStatus: "complete" },
    {
      status: "market_exit_failure_total_loss",
      exitExecutionStatus: "sell_reverted",
      entryCostUsdE8: "9999",
      unspentUsdE8: "1",
      exitProceedsUsdE8: "0",
      portfolioValueUsdE8: "1",
      pnlUsdE8: "-9999",
      returnBps: -9_999,
      totalGasCostUsdE8: "300",
      netPnlUsdE8: "-10299",
      netReturnBps: -10_299,
    },
  ]);
  const artifact = assemble({
    freeze,
    candidates: rows,
    afterGasReport: gas,
    riskAssessmentReport: report,
  });

  assert.deepEqual(artifact.evidence.map((row) => row.result), [
    { kind: "no_position", reason: "risk_veto" },
    { kind: "no_position", reason: "risk_veto" },
    { kind: "no_position", reason: "pre_position_market_rejection" },
    { kind: "unresolved", gap: "infrastructure", reason: "entry:setup_failed", observedAt: rows[3]!.firstObservedAt, observedBlock: rows[3]!.firstObservedBlock },
    { kind: "unresolved", gap: "measurement", reason: "entry:balance_seed_failed", observedAt: rows[4]!.firstObservedAt, observedBlock: rows[4]!.firstObservedBlock },
    { kind: "unresolved", gap: "infrastructure", reason: "exit:not_run", observedAt: rows[5]!.firstObservedAt + 300_000, observedBlock: null },
    { kind: "unresolved", gap: "infrastructure", reason: "exit:setup_failed", observedAt: rows[6]!.firstObservedAt + 302_000, observedBlock: rows[6]!.firstObservedBlock + 5 },
    { kind: "unresolved", gap: "measurement", reason: "exit:balance_layout_unsupported", observedAt: rows[7]!.firstObservedAt + 302_000, observedBlock: rows[7]!.firstObservedBlock + 5 },
    { kind: "unresolved", gap: "oracle", reason: "exit:pricing_missing", observedAt: rows[8]!.firstObservedAt + 302_000, observedBlock: rows[8]!.firstObservedBlock + 5 },
    { kind: "unresolved", gap: "oracle", reason: "exit:pricing_stale", observedAt: rows[9]!.firstObservedAt + 302_000, observedBlock: rows[9]!.firstObservedBlock + 5 },
    {
      kind: "market_exit_failure",
      exitAttemptAt: rows[10]!.firstObservedAt + 302_000,
      exitBlock: rows[10]!.firstObservedBlock + 5,
      totalGasCostUsdE8: "300",
    },
  ]);
});

test("binds exact frozen risk thresholds and locker assumptions", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    riskAssessmentManifest: { ...riskManifest([row]), thresholds: { ...RISK_THRESHOLDS, unknownIsVeto: false } },
  }), /thresholds do not exactly match/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    riskAssessmentManifest: { ...riskManifest([row]), lockerAssumptions: { knownCodeHashesOnly: false } },
  }), /lockerAssumptions do not exactly match/u);
});

test("does not require exact replay for a risk-vetoed candidate", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const artifact = assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([]),
    riskAssessmentReport: riskReport([row], [{ holders: "veto", liquidity: "pass" }]),
  });

  assert.deepEqual(artifact.evidence[0]?.result, { kind: "no_position", reason: "risk_veto" });
});

test("maps a missing exit block to frozen-window total loss plus exact gas", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const artifact = assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{
      status: "missing_exit_block_total_loss",
      observedExitAt: null,
      exitBlockNumber: null,
      exitExecutionStatus: null,
      exitProceedsUsdE8: "0",
      portfolioValueUsdE8: "0",
      pnlUsdE8: `-${NOTIONAL}`,
      returnBps: -10_000,
      chainlinkUpdatedAt: null,
      chainlinkAgeSeconds: null,
      exitGasCostUsdE8: "0",
      totalGasCostUsdE8: "100",
      netPnlUsdE8: "-10100",
      netReturnBps: -10_100,
    }]),
  });

  assert.deepEqual(artifact.evidence[0]?.result, {
    kind: "missing_exit_window",
    schedulingDeadlineAt: row.firstObservedAt + freeze.protocol.horizonMs + freeze.protocol.maxExitSchedulingDelayMs,
    totalGasCostUsdE8: "100",
  });
});

test("rejects future risk evidence and post-window outcome leakage", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  const future = riskReport([row]);
  future.assessments[0]!.holderSnapshot.sourceBlock = row.firstObservedBlock + 1;
  assert.throws(() => assemble({ freeze, candidates: [row], riskAssessmentReport: future }), /post-decision risk evidence/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{
      observedExitAt: row.firstObservedAt + freeze.protocol.horizonMs + freeze.protocol.maxExitSchedulingDelayMs + 1,
    }]),
  }), /outside the frozen outcome window/u);
  const observedExitAt = row.firstObservedAt + freeze.protocol.horizonMs + 2_500;
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{
      observedExitAt,
      chainlinkUpdatedAt: Math.floor(observedExitAt / 1_000) + 1,
      chainlinkAgeSeconds: 0,
    }]),
  }), /oracle evidence is from the future/u);
});

test("rejects missing, extra, duplicate, and identity-mismatched join rows", () => {
  const freeze = verifiedFreeze();
  const first = candidate(0, freeze);
  const second = candidate(1, freeze);
  assert.throws(() => assemble({
    freeze,
    candidates: [first, second],
    afterGasReport: afterGasReport([first]),
  }), /missing case ID/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [first],
    afterGasReport: afterGasReport([first, second]),
  }), /extra case ID/u);
  const duplicated = afterGasReport([first]);
  duplicated.outcomes.push(duplicated.outcomes[0]!);
  assert.throws(() => assemble({ freeze, candidates: [first], afterGasReport: duplicated }), /duplicate case ID/u);
  assert.throws(() => assemble({ freeze, candidates: [first, first] }), /duplicate case ID/u);
  const manifest = riskManifest([first]);
  manifest.cases[0]!.decisionBlock += 1;
  assert.throws(() => assemble({ freeze, candidates: [first], riskAssessmentManifest: manifest }), /decision block mismatch/u);
});

test("rejects bad gas, net PnL, return, and oracle-age arithmetic", () => {
  const freeze = verifiedFreeze();
  const row = candidate(0, freeze);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{ totalGasCostUsdE8: "301" }]),
  }), /total gas does not equal/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{ netPnlUsdE8: "1701" }]),
  }), /net PnL does not equal/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{ portfolioValueUsdE8: "12001" }]),
  }), /portfolio value does not equal/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{ netReturnBps: 1_701 }]),
  }), /does not match exact arithmetic/u);
  assert.throws(() => assemble({
    freeze,
    candidates: [row],
    afterGasReport: afterGasReport([row], [{ chainlinkAgeSeconds: 2 }]),
  }), /oracle age is inconsistent/u);
});

test("preserves returns below minus 100 percent and genuine positive outliers", () => {
  const freeze = verifiedFreeze();
  const loss = candidate(0, freeze);
  const outlier = candidate(1, freeze);
  const artifact = assemble({
    freeze,
    candidates: [outlier, loss],
    afterGasReport: afterGasReport([outlier, loss], [
      {
        exitProceedsUsdE8: "2010000",
        portfolioValueUsdE8: "2010000",
        pnlUsdE8: "2000000",
        returnBps: 2_000_000,
        entryGasCostUsdE8: "0",
        exitGasCostUsdE8: "0",
        totalGasCostUsdE8: "0",
        netPnlUsdE8: "2000000",
        netReturnBps: 2_000_000,
      },
      {
        exitProceedsUsdE8: "0",
        portfolioValueUsdE8: "0",
        pnlUsdE8: `-${NOTIONAL}`,
        returnBps: -10_000,
        entryGasCostUsdE8: "5000",
        exitGasCostUsdE8: "0",
        totalGasCostUsdE8: "5000",
        netPnlUsdE8: "-15000",
        netReturnBps: -15_000,
      },
    ]),
  });
  assert.deepEqual(artifact.evidence.map((row) => row.candidateKey), [loss.candidateKey, outlier.candidateKey]);
  assert.deepEqual(artifact.evidence.map((row) => row.result.kind === "exact_after_gas" ? row.result.netReturnBps : null), [
    -15_000,
    2_000_000,
  ]);
});

test("produces deterministic order and content hash independent of input ordering", () => {
  const freeze = verifiedFreeze();
  const first = candidate(0, freeze);
  const second = candidate(1, freeze);
  const forward = assemble({ freeze, candidates: [first, second] });
  const reverse = assemble({
    freeze,
    candidates: [second, first],
    afterGasReport: afterGasReport([second, first]),
    riskAssessmentManifest: riskManifest([second, first]),
    riskAssessmentReport: riskReport([second, first]),
  });
  assert.deepEqual(reverse, forward);
  assert.equal(forward.artifactSha256, exactReplayEvidenceSha256({
    schemaVersion: forward.schemaVersion,
    protocolSha256: forward.protocolSha256,
    fixedUsdNotionalE8: forward.fixedUsdNotionalE8,
    horizonMs: forward.horizonMs,
    maxExitSchedulingDelayMs: forward.maxExitSchedulingDelayMs,
    maxOraclePriceAgeMs: forward.maxOraclePriceAgeMs,
    gasMultiplierBps: forward.gasMultiplierBps,
    evidence: forward.evidence,
  }));
  assert.deepEqual(parseExactReplayEvidenceArtifact(forward), forward);
});

test("path assembler verifies the freeze and leaves denominator DB bytes immutable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "confirmatory-evidence-"));
  try {
    const inputText = "frozen input\n";
    const codeText = "frozen code\n";
    await writeFile(join(directory, "input.json"), inputText);
    await writeFile(join(directory, "policy.ts"), codeText);
    const base = verifiedFreeze().protocol;
    const protocol = parseConfirmatoryFreezeProtocol({
      ...base,
      artifacts: [
        { kind: "input", path: "input.json", sha256: hash(inputText) },
        { kind: "code", path: "policy.ts", sha256: hash(codeText) },
      ],
    });
    const freeze = { protocol, protocolSha256: confirmatoryFreezeSha256(protocol) };
    const row = candidate(0, freeze);
    const manifestPath = join(directory, "freeze.json");
    const databasePath = join(directory, "research.sqlite");
    const gasPath = join(directory, "after-gas.json");
    const riskManifestPath = join(directory, "risk-manifest.json");
    const riskReportPath = join(directory, "risk-report.json");
    const outputPath = join(directory, "evidence.json");
    await Promise.all([
      writeFile(manifestPath, JSON.stringify(protocol)),
      writeFile(gasPath, JSON.stringify(afterGasReport([row]))),
      writeFile(riskManifestPath, JSON.stringify(riskManifest([row]))),
      writeFile(riskReportPath, JSON.stringify(riskReport([row]))),
    ]);
    const database = new ResearchDb(databasePath);
    database.insertEngineAction(shadowAction(row));
    database.close();
    const before = hash(await readFile(databasePath));

    const artifact = await buildConfirmatoryEvidence({
      manifestPath,
      databasePath,
      afterGasReportPath: gasPath,
      riskAssessmentManifestPath: riskManifestPath,
      riskAssessmentReportPath: riskReportPath,
      outputPath,
    });

    assert.equal(hash(await readFile(databasePath)), before);
    assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), artifact);
    assert.equal(artifact.evidence.length, 1);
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
