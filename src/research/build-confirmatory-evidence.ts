import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress } from "viem";
import { ResearchDb, type ConfirmatoryShadowCandidate } from "../db.js";
import {
  canonicalJson,
  verifyConfirmatoryFreeze,
  type JsonValue,
  type VerifiedConfirmatoryFreeze,
} from "./confirmatory-freeze.js";
import {
  exactReplayEvidenceSha256,
  resolveConfirmatoryArtifact,
  type ExactReplayEvidenceArtifact,
  type ExactReplayEvidencePayload,
  type ExactReplayEvidenceRecord,
  type ExactReplayEvidenceResult,
  type UnresolvedGap,
} from "./resolve-confirmatory.js";
import { assertConfirmatoryEvidenceReady } from "./confirmatory-timing.js";

type RiskStatus = "pass" | "veto" | "unknown";

interface RiskManifestCase {
  readonly caseId: string;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly decisionBlock: number;
  readonly value: Readonly<Record<string, unknown>>;
}

interface RiskAssessmentRow {
  readonly caseId: string;
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly decisionBlock: number;
  readonly holders: RiskStatus;
  readonly liquidity: RiskStatus;
  readonly value: Readonly<Record<string, unknown>>;
}

interface GasOutcomeRow {
  readonly entryCaseId: string;
  readonly targetExitAt: number;
  readonly observedExitAt: number | null;
  readonly exitBlockNumber: number | null;
  readonly status: string;
  readonly entryExecutionStatus: string | null;
  readonly exitExecutionStatus: string | null;
  readonly requestedUsdE8: string;
  readonly entryCostUsdE8: string;
  readonly unspentUsdE8: string;
  readonly exitProceedsUsdE8: string | null;
  readonly portfolioValueUsdE8: string | null;
  readonly grossPnlUsdE8: string | null;
  readonly grossReturnBps: number | null;
  readonly oracleUpdatedAtSeconds: number | null;
  readonly oracleAgeSeconds: number | null;
  readonly entryGasCostUsdE8: string;
  readonly exitGasCostUsdE8: string;
  readonly totalGasCostUsdE8: string;
  readonly netPnlUsdE8: string | null;
  readonly netReturnBps: number | null;
}

const COHORT_STATUSES = new Set([
  "complete",
  "entry_rejected_no_trade",
  "entry_infrastructure_failure",
  "entry_measurement_failure",
  "missing_exit_block_total_loss",
  "market_exit_failure_total_loss",
  "not_run",
  "infrastructure_failure",
  "measurement_failure",
  "pricing_missing",
  "pricing_stale",
]);
const INTEGER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/u;
const NONNEGATIVE_INTEGER_STRING_PATTERN = /^(?:0|[1-9]\d*)$/u;

/**
 * Strictly joins already-loaded prospective inputs into the resolver's closed,
 * content-addressed exact replay evidence schema.
 */
export function assembleConfirmatoryEvidence(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly candidates: readonly ConfirmatoryShadowCandidate[];
  readonly afterGasReport: unknown;
  readonly riskAssessmentManifest: unknown;
  readonly riskAssessmentReport: unknown;
}): ExactReplayEvidenceArtifact {
  const riskManifest = parseRiskManifest(input.riskAssessmentManifest, input.freeze);
  const riskAssessments = parseRiskReport(input.riskAssessmentReport);
  const gasOutcomes = parseAfterGasReport(input.afterGasReport, input.freeze);

  const candidatesByKey = uniqueByKey(input.candidates, (row) => row.candidateKey, "Candidate denominator");
  const manifestByKey = uniqueByKey(riskManifest.cases, (row) => row.caseId, "Risk assessment manifest");
  const assessmentsByKey = uniqueByKey(riskAssessments, (row) => row.caseId, "Risk assessment report");
  const gasByKey = uniqueByKey(gasOutcomes, (row) => row.entryCaseId, "After-gas report");
  requireExactKeys(candidatesByKey, manifestByKey, "Risk assessment manifest");
  requireExactKeys(candidatesByKey, assessmentsByKey, "Risk assessment report");
  requireNoExtraKeys(candidatesByKey, gasByKey, "After-gas report");

  const evidence = [...input.candidates]
    .sort(compareCandidates)
    .map((candidate): ExactReplayEvidenceRecord => {
      const manifestCase = manifestByKey.get(candidate.candidateKey)!;
      const assessment = assessmentsByKey.get(candidate.candidateKey)!;
      validateRiskIdentity(candidate, manifestCase, assessment);
      validateNoFutureRiskEvidence(manifestCase.value, candidate.firstObservedBlock, `${candidate.candidateKey}: risk manifest`);
      validateNoFutureRiskEvidence(assessment.value, candidate.firstObservedBlock, `${candidate.candidateKey}: risk report`);

      const riskVetoed = assessment.holders !== "pass" || assessment.liquidity !== "pass";
      const gas = gasByKey.get(candidate.candidateKey);
      if (!riskVetoed && gas === undefined) {
        throw new Error(`After-gas report is missing case ID ${candidate.candidateKey}`);
      }
      if (!riskVetoed) validateGasIdentity(candidate, gas!, input.freeze);

      const result = riskVetoed
        ? { kind: "no_position", reason: "risk_veto" } as const
        : mapGasOutcome(candidate, gas!, input.freeze);
      return {
        candidateKey: candidate.candidateKey,
        tokenAddress: getAddress(candidate.tokenAddress),
        pairAddress: getAddress(candidate.pairAddress),
        decisionAt: candidate.firstObservedAt,
        decisionBlock: candidate.firstObservedBlock,
        targetExitAt: safeAdd(candidate.firstObservedAt, input.freeze.protocol.horizonMs, `${candidate.candidateKey}: targetExitAt`),
        result,
      };
    });

  const payload: ExactReplayEvidencePayload = {
    schemaVersion: 1,
    protocolSha256: input.freeze.protocolSha256,
    fixedUsdNotionalE8: input.freeze.protocol.fixedUsdNotionalE8,
    horizonMs: input.freeze.protocol.horizonMs,
    maxExitSchedulingDelayMs: input.freeze.protocol.maxExitSchedulingDelayMs,
    maxOraclePriceAgeMs: input.freeze.protocol.maxOraclePriceAgeMs,
    gasMultiplierBps: input.freeze.protocol.gasMultiplierBps,
    evidence,
  };
  const artifact: ExactReplayEvidenceArtifact = {
    ...payload,
    artifactSha256: exactReplayEvidenceSha256(payload),
  };
  // Reuse the consumer's closed-schema, denominator, timing, and arithmetic checks.
  resolveConfirmatoryArtifact({ freeze: input.freeze, candidates: input.candidates, evidenceArtifact: artifact });
  return artifact;
}

export const buildConfirmatoryEvidenceArtifact = assembleConfirmatoryEvidence;
export const assembleConfirmatoryEvidenceArtifact = assembleConfirmatoryEvidence;

/** Verifies and reads every input without writes, then atomically replaces only outputPath. */
export async function buildConfirmatoryEvidence(input: {
  readonly manifestPath: string;
  readonly databasePath: string;
  readonly afterGasReportPath: string;
  readonly riskAssessmentManifestPath: string;
  readonly riskAssessmentReportPath: string;
  readonly outputPath: string;
}): Promise<ExactReplayEvidenceArtifact> {
  const paths = {
    manifestPath: resolve(input.manifestPath),
    databasePath: resolve(input.databasePath),
    afterGasReportPath: resolve(input.afterGasReportPath),
    riskAssessmentManifestPath: resolve(input.riskAssessmentManifestPath),
    riskAssessmentReportPath: resolve(input.riskAssessmentReportPath),
    outputPath: resolve(input.outputPath),
  };
  rejectInputOverwrite(paths.outputPath, [
    paths.manifestPath,
    paths.databasePath,
    paths.afterGasReportPath,
    paths.riskAssessmentManifestPath,
    paths.riskAssessmentReportPath,
  ]);
  const freeze = await verifyConfirmatoryFreeze(paths.manifestPath);
  assertConfirmatoryEvidenceReady(freeze);
  rejectInputOverwrite(paths.outputPath, freeze.protocol.artifacts.map((artifact) =>
    resolve(dirname(paths.manifestPath), artifact.path)));

  const [afterGasReport, riskAssessmentManifest, riskAssessmentReport] = await Promise.all([
    readJson(paths.afterGasReportPath, "after-gas cohort report"),
    readJson(paths.riskAssessmentManifestPath, "risk assessment manifest"),
    readJson(paths.riskAssessmentReportPath, "risk assessment report"),
  ]);
  const database = openResearchDbReadOnly(paths.databasePath);
  let artifact: ExactReplayEvidenceArtifact;
  try {
    artifact = assembleConfirmatoryEvidence({
      freeze,
      candidates: database.listConfirmatoryCandidates(freeze.protocolSha256),
      afterGasReport,
      riskAssessmentManifest,
      riskAssessmentReport,
    });
  } finally {
    database.close();
  }
  await writeArtifactAtomic(paths.outputPath, artifact);
  return artifact;
}

export async function runConfirmatoryEvidenceCli(args: readonly string[]): Promise<void> {
  if (args.length !== 6 || args.some((argument) => argument === undefined)) {
    throw new Error(
      "Usage: build-confirmatory-evidence <freeze.json> <research.sqlite> <after-gas.json> " +
      "<risk-manifest.json> <risk-report.json> <evidence.json>",
    );
  }
  const artifact = await buildConfirmatoryEvidence({
    manifestPath: args[0]!,
    databasePath: args[1]!,
    afterGasReportPath: args[2]!,
    riskAssessmentManifestPath: args[3]!,
    riskAssessmentReportPath: args[4]!,
    outputPath: args[5]!,
  });
  process.stdout.write(`${JSON.stringify({
    outputPath: resolve(args[5]!),
    evidenceCount: artifact.evidence.length,
    artifactSha256: artifact.artifactSha256,
  })}\n`);
}

export const runConfirmatoryEvidenceAssemblerCli = runConfirmatoryEvidenceCli;

function parseRiskManifest(value: unknown, freeze: VerifiedConfirmatoryFreeze): {
  readonly cases: readonly RiskManifestCase[];
} {
  const input = record(value, "Risk assessment manifest");
  if (!("thresholds" in input)) throw new TypeError("Risk assessment manifest is missing thresholds");
  if (!("lockerAssumptions" in input)) throw new TypeError("Risk assessment manifest is missing lockerAssumptions");
  if (canonicalJson(input.thresholds) !== canonicalJson(freeze.protocol.riskThresholds)) {
    throw new Error("Risk assessment manifest thresholds do not exactly match frozen riskThresholds");
  }
  if (canonicalJson(input.lockerAssumptions) !== canonicalJson(freeze.protocol.lockerAssumptions)) {
    throw new Error("Risk assessment manifest lockerAssumptions do not exactly match frozen lockerAssumptions");
  }
  if (!Array.isArray(input.cases)) throw new TypeError("Risk assessment manifest.cases must be an array");
  return {
    cases: input.cases.map((value, index): RiskManifestCase => {
      const row = record(value, `Risk assessment manifest.cases[${index}]`);
      return {
        caseId: nonEmptyString(row.caseId, `Risk assessment manifest.cases[${index}].caseId`),
        tokenAddress: address(row.tokenAddress, `Risk assessment manifest.cases[${index}].tokenAddress`),
        poolAddress: address(row.poolAddress, `Risk assessment manifest.cases[${index}].poolAddress`),
        decisionBlock: nonNegativeSafeInteger(row.decisionBlock, `Risk assessment manifest.cases[${index}].decisionBlock`),
        value: row,
      };
    }),
  };
}

function parseRiskReport(value: unknown): readonly RiskAssessmentRow[] {
  const input = record(value, "Risk assessment report");
  if (input.schemaVersion !== 1) throw new TypeError("Risk assessment report.schemaVersion must be 1");
  if (!Array.isArray(input.assessments)) throw new TypeError("Risk assessment report.assessments must be an array");
  return input.assessments.map((value, index): RiskAssessmentRow => {
    const field = `Risk assessment report.assessments[${index}]`;
    const row = record(value, field);
    const holders = riskDecision(row.holders, `${field}.holders`);
    const liquidity = riskDecision(row.liquidity, `${field}.liquidity`);
    return {
      caseId: nonEmptyString(row.caseId, `${field}.caseId`),
      tokenAddress: address(row.tokenAddress, `${field}.tokenAddress`),
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      decisionBlock: nonNegativeSafeInteger(row.decisionBlock, `${field}.decisionBlock`),
      holders,
      liquidity,
      value: row,
    };
  });
}

function parseAfterGasReport(value: unknown, freeze: VerifiedConfirmatoryFreeze): readonly GasOutcomeRow[] {
  const input = record(value, "After-gas report");
  if (input.schemaVersion !== 1) throw new TypeError("After-gas report.schemaVersion must be 1");
  const multiplier = nonNegativeSafeInteger(
    input.effectiveGasPriceMultiplierBps,
    "After-gas report.effectiveGasPriceMultiplierBps",
  );
  if (multiplier !== freeze.protocol.gasMultiplierBps) {
    throw new Error(`After-gas report gas multiplier ${multiplier} does not match frozen value ${freeze.protocol.gasMultiplierBps}`);
  }
  if (!Array.isArray(input.outcomes)) throw new TypeError("After-gas report.outcomes must be an array");
  return input.outcomes.map((value, index): GasOutcomeRow => {
    const field = `After-gas report.outcomes[${index}]`;
    const row = record(value, field);
    const status = nonEmptyString(row.status, `${field}.status`);
    if (!COHORT_STATUSES.has(status)) throw new TypeError(`${field}.status is not a supported cohort status`);
    return {
      entryCaseId: nonEmptyString(row.entryCaseId, `${field}.entryCaseId`),
      targetExitAt: nonNegativeSafeInteger(row.targetExitAt, `${field}.targetExitAt`),
      observedExitAt: nullableSafeInteger(row.observedExitAt, `${field}.observedExitAt`),
      exitBlockNumber: nullableSafeInteger(row.exitBlockNumber, `${field}.exitBlockNumber`),
      status,
      entryExecutionStatus: nullableString(row.entryExecutionStatus, `${field}.entryExecutionStatus`),
      exitExecutionStatus: nullableString(row.exitExecutionStatus, `${field}.exitExecutionStatus`),
      requestedUsdE8: positiveIntegerString(row.requestedUsdE8, `${field}.requestedUsdE8`),
      entryCostUsdE8: nonNegativeIntegerString(row.entryCostUsdE8, `${field}.entryCostUsdE8`),
      unspentUsdE8: nonNegativeIntegerString(row.unspentUsdE8, `${field}.unspentUsdE8`),
      exitProceedsUsdE8: nullableIntegerString(row.exitProceedsUsdE8, `${field}.exitProceedsUsdE8`),
      portfolioValueUsdE8: nullableIntegerString(row.portfolioValueUsdE8, `${field}.portfolioValueUsdE8`),
      grossPnlUsdE8: nullableIntegerString(row.pnlUsdE8, `${field}.pnlUsdE8`),
      grossReturnBps: row.returnBps === null ? null : safeInteger(row.returnBps, `${field}.returnBps`),
      oracleUpdatedAtSeconds: nullableSafeInteger(row.chainlinkUpdatedAt, `${field}.chainlinkUpdatedAt`),
      oracleAgeSeconds: nullableSafeInteger(row.chainlinkAgeSeconds, `${field}.chainlinkAgeSeconds`),
      entryGasCostUsdE8: nonNegativeIntegerString(row.entryGasCostUsdE8, `${field}.entryGasCostUsdE8`),
      exitGasCostUsdE8: nonNegativeIntegerString(row.exitGasCostUsdE8, `${field}.exitGasCostUsdE8`),
      totalGasCostUsdE8: nonNegativeIntegerString(row.totalGasCostUsdE8, `${field}.totalGasCostUsdE8`),
      netPnlUsdE8: nullableIntegerString(row.netPnlUsdE8, `${field}.netPnlUsdE8`),
      netReturnBps: row.netReturnBps === null ? null : safeInteger(row.netReturnBps, `${field}.netReturnBps`),
    };
  });
}

function validateRiskIdentity(
  candidate: ConfirmatoryShadowCandidate,
  manifest: RiskManifestCase,
  assessment: RiskAssessmentRow,
): void {
  const expectedToken = getAddress(candidate.tokenAddress);
  const expectedPair = getAddress(candidate.pairAddress);
  for (const [label, row] of [["manifest", manifest], ["report", assessment]] as const) {
    if (row.caseId !== candidate.candidateKey) throw new Error(`${candidate.candidateKey}: risk ${label} case ID mismatch`);
    if (row.tokenAddress !== expectedToken || row.poolAddress !== expectedPair) {
      throw new Error(`${candidate.candidateKey}: risk ${label} token or pair identity mismatch`);
    }
    if (row.decisionBlock !== candidate.firstObservedBlock) {
      throw new Error(`${candidate.candidateKey}: risk ${label} decision block mismatch`);
    }
  }
}

function validateGasIdentity(
  candidate: ConfirmatoryShadowCandidate,
  row: GasOutcomeRow,
  freeze: VerifiedConfirmatoryFreeze,
): void {
  if (row.entryCaseId !== candidate.candidateKey) throw new Error(`${candidate.candidateKey}: after-gas case ID mismatch`);
  if (row.requestedUsdE8 !== freeze.protocol.fixedUsdNotionalE8) {
    throw new Error(`${candidate.candidateKey}: after-gas notional does not match frozen value`);
  }
  const targetExitAt = safeAdd(candidate.firstObservedAt, freeze.protocol.horizonMs, `${candidate.candidateKey}: targetExitAt`);
  if (row.targetExitAt !== targetExitAt) throw new Error(`${candidate.candidateKey}: after-gas horizon does not match frozen value`);
  const latest = safeAdd(targetExitAt, freeze.protocol.maxExitSchedulingDelayMs, `${candidate.candidateKey}: latest exit`);
  if (row.observedExitAt !== null && (row.observedExitAt < targetExitAt || row.observedExitAt > latest)) {
    throw new Error(`${candidate.candidateKey}: after-gas row leaks outside the frozen outcome window`);
  }
  if (row.exitBlockNumber !== null && row.exitBlockNumber < candidate.firstObservedBlock) {
    throw new Error(`${candidate.candidateKey}: after-gas exit block precedes the decision block`);
  }
  if (BigInt(row.entryGasCostUsdE8) + BigInt(row.exitGasCostUsdE8) !== BigInt(row.totalGasCostUsdE8)) {
    throw new Error(`${candidate.candidateKey}: total gas does not equal entry gas plus exit gas`);
  }
  validateReportedOracleTiming(candidate.candidateKey, row);
}

function mapGasOutcome(
  candidate: ConfirmatoryShadowCandidate,
  row: GasOutcomeRow,
  freeze: VerifiedConfirmatoryFreeze,
): ExactReplayEvidenceResult {
  if (row.status === "entry_rejected_no_trade") {
    return { kind: "no_position", reason: "pre_position_market_rejection" };
  }
  const entryGap = row.status === "entry_infrastructure_failure"
    ? unresolved("infrastructure", `entry:${row.entryExecutionStatus ?? row.status}`, candidate.firstObservedAt, candidate.firstObservedBlock)
    : row.status === "entry_measurement_failure"
      ? unresolved("measurement", `entry:${row.entryExecutionStatus ?? row.status}`, candidate.firstObservedAt, candidate.firstObservedBlock)
      : null;
  if (entryGap !== null) return entryGap;

  const observedAt = row.observedExitAt ?? row.targetExitAt;
  const observedBlock = row.exitBlockNumber;
  if (row.status === "missing_exit_block_total_loss") {
    validateAfterGasMath(candidate.candidateKey, row, freeze.protocol.fixedUsdNotionalE8);
    return {
      kind: "missing_exit_window",
      schedulingDeadlineAt: safeAdd(
        row.targetExitAt,
        freeze.protocol.maxExitSchedulingDelayMs,
        `${candidate.candidateKey}: schedulingDeadlineAt`,
      ),
      totalGasCostUsdE8: row.totalGasCostUsdE8,
    };
  }
  if (row.status === "not_run") return unresolved("infrastructure", "exit:not_run", observedAt, observedBlock);
  if (row.status === "infrastructure_failure") {
    return unresolved("infrastructure", `exit:${row.exitExecutionStatus ?? row.status}`, observedAt, observedBlock);
  }
  if (row.status === "measurement_failure") {
    return unresolved("measurement", `exit:${row.exitExecutionStatus ?? row.status}`, observedAt, observedBlock);
  }
  if (row.status === "pricing_missing" || row.status === "pricing_stale") {
    return unresolved("oracle", `exit:${row.status}`, observedAt, observedBlock);
  }

  requireAttemptIdentity(candidate.candidateKey, row);
  validateAfterGasMath(candidate.candidateKey, row, freeze.protocol.fixedUsdNotionalE8);
  if (row.status === "market_exit_failure_total_loss") {
    return {
      kind: "market_exit_failure",
      exitAttemptAt: row.observedExitAt!,
      exitBlock: row.exitBlockNumber!,
      totalGasCostUsdE8: row.totalGasCostUsdE8,
    };
  }
  if (row.status !== "complete") throw new Error(`${candidate.candidateKey}: unsupported after-gas mapping ${row.status}`);
  const oraclePriceUpdatedAt = validateOracle(candidate.candidateKey, row, freeze);
  return {
    kind: "exact_after_gas",
    exitAttemptAt: row.observedExitAt!,
    exitBlock: row.exitBlockNumber!,
    oraclePriceUpdatedAt,
    grossPnlUsdE8: row.grossPnlUsdE8!,
    totalGasCostUsdE8: row.totalGasCostUsdE8,
    netPnlUsdE8: row.netPnlUsdE8!,
    netReturnBps: row.netReturnBps!,
  };
}

function requireAttemptIdentity(candidateKey: string, row: GasOutcomeRow): void {
  if (row.observedExitAt === null || row.exitBlockNumber === null) {
    throw new Error(`${candidateKey}: completed or attempted-position outcome lacks exact exit time or block`);
  }
}

function validateAfterGasMath(candidateKey: string, row: GasOutcomeRow, notionalString: string): void {
  if (row.exitProceedsUsdE8 === null || row.portfolioValueUsdE8 === null || row.grossPnlUsdE8 === null ||
      row.grossReturnBps === null || row.netPnlUsdE8 === null || row.netReturnBps === null) {
    throw new Error(`${candidateKey}: after-gas result is incomplete`);
  }
  const notional = BigInt(notionalString);
  const entryCost = BigInt(row.entryCostUsdE8);
  const unspent = BigInt(row.unspentUsdE8);
  const proceeds = BigInt(row.exitProceedsUsdE8);
  const portfolio = BigInt(row.portfolioValueUsdE8);
  const gross = BigInt(row.grossPnlUsdE8);
  const gas = BigInt(row.totalGasCostUsdE8);
  const net = BigInt(row.netPnlUsdE8);
  if (entryCost + unspent !== notional) {
    throw new Error(`${candidateKey}: entry cost plus unspent notional does not equal requested notional`);
  }
  if (portfolio !== unspent + proceeds) {
    throw new Error(`${candidateKey}: portfolio value does not equal unspent notional plus exit proceeds`);
  }
  if (gross !== portfolio - notional) {
    throw new Error(`${candidateKey}: gross PnL does not equal portfolio value minus requested notional`);
  }
  const expectedGrossReturn = returnBps(gross, notional, candidateKey);
  if (row.grossReturnBps !== expectedGrossReturn) {
    throw new Error(`${candidateKey}: gross return does not match exact arithmetic ${expectedGrossReturn}`);
  }
  if (net !== gross - gas) throw new Error(`${candidateKey}: net PnL does not equal gross PnL minus total gas`);
  const expectedReturn = returnBps(net, notional, candidateKey);
  if (row.netReturnBps !== expectedReturn) {
    throw new Error(`${candidateKey}: net return ${row.netReturnBps} does not match exact arithmetic ${expectedReturn}`);
  }
}

function validateOracle(candidateKey: string, row: GasOutcomeRow, freeze: VerifiedConfirmatoryFreeze): number {
  if (row.oracleUpdatedAtSeconds === null || row.oracleAgeSeconds === null || row.observedExitAt === null) {
    throw new Error(`${candidateKey}: complete outcome lacks exact oracle time and age`);
  }
  const oracleMs = validateReportedOracleTiming(candidateKey, row)!;
  if (row.observedExitAt - oracleMs > freeze.protocol.maxOraclePriceAgeMs) {
    throw new Error(`${candidateKey}: oracle evidence exceeds the frozen maximum age`);
  }
  return oracleMs;
}

function validateReportedOracleTiming(candidateKey: string, row: GasOutcomeRow): number | null {
  if (row.oracleUpdatedAtSeconds === null && row.oracleAgeSeconds === null) return null;
  if (row.oracleUpdatedAtSeconds === null || row.oracleAgeSeconds === null || row.observedExitAt === null) {
    throw new Error(`${candidateKey}: oracle timestamp, age, and observed exit must be present together`);
  }
  const oracleMs = safeMultiply(row.oracleUpdatedAtSeconds, 1_000, `${candidateKey}: oraclePriceUpdatedAt`);
  if (oracleMs > row.observedExitAt) throw new Error(`${candidateKey}: oracle evidence is from the future`);
  const expectedAgeSeconds = Math.floor(row.observedExitAt / 1_000) - row.oracleUpdatedAtSeconds;
  if (row.oracleAgeSeconds !== expectedAgeSeconds) throw new Error(`${candidateKey}: oracle age is inconsistent`);
  return oracleMs;
}

function unresolved(
  gap: UnresolvedGap,
  reason: string,
  observedAt: number,
  observedBlock: number | null,
): ExactReplayEvidenceResult {
  return { kind: "unresolved", gap, reason, observedAt, observedBlock };
}

function validateNoFutureRiskEvidence(value: unknown, decisionBlock: number, field: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateNoFutureRiskEvidence(item, decisionBlock, `${field}[${index}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    if (/(?:Block|BlockNumber)$/u.test(key)) {
      if (typeof nested !== "number" || !Number.isSafeInteger(nested) || nested < 0) {
        throw new TypeError(`${field}.${key} must be a non-negative safe-integer risk evidence block`);
      }
      if (nested > decisionBlock) throw new Error(`${field}.${key} contains post-decision risk evidence`);
    }
    validateNoFutureRiskEvidence(nested, decisionBlock, `${field}.${key}`);
  }
}

function riskDecision(value: unknown, field: string): RiskStatus {
  const input = record(value, field);
  if (input.status !== "pass" && input.status !== "veto" && input.status !== "unknown") {
    throw new TypeError(`${field}.status must be pass, veto, or unknown`);
  }
  if (!Array.isArray(input.reasons) || input.reasons.some((reason) => typeof reason !== "string")) {
    throw new TypeError(`${field}.reasons must be an array of strings`);
  }
  return input.status;
}

function uniqueByKey<T>(rows: readonly T[], key: (row: T) => string, label: string): ReadonlyMap<string, T> {
  const result = new Map<string, T>();
  for (const row of rows) {
    const value = key(row);
    if (result.has(value)) throw new Error(`${label} contains duplicate case ID ${value}`);
    result.set(value, row);
  }
  return result;
}

function requireExactKeys<T, U>(
  denominator: ReadonlyMap<string, T>,
  rows: ReadonlyMap<string, U>,
  label: string,
): void {
  for (const key of rows.keys()) if (!denominator.has(key)) throw new Error(`${label} contains extra case ID ${key}`);
  for (const key of denominator.keys()) if (!rows.has(key)) throw new Error(`${label} is missing case ID ${key}`);
}

function requireNoExtraKeys<T, U>(
  denominator: ReadonlyMap<string, T>,
  rows: ReadonlyMap<string, U>,
  label: string,
): void {
  for (const key of rows.keys()) if (!denominator.has(key)) throw new Error(`${label} contains extra case ID ${key}`);
}

function compareCandidates(left: ConfirmatoryShadowCandidate, right: ConfirmatoryShadowCandidate): number {
  return left.firstObservedBlock - right.firstObservedBlock ||
    left.firstObservedAt - right.firstObservedAt ||
    left.pairAddress.toLowerCase().localeCompare(right.pairAddress.toLowerCase()) ||
    left.tokenAddress.toLowerCase().localeCompare(right.tokenAddress.toLowerCase()) ||
    left.candidateKey.localeCompare(right.candidateKey);
}

function openResearchDbReadOnly(path: string): ResearchDb {
  const database = new DatabaseSync(path, { readOnly: true });
  const researchDb = Object.create(ResearchDb.prototype) as ResearchDb;
  Object.defineProperty(researchDb, "database", { value: database });
  return researchDb;
}

function rejectInputOverwrite(outputPath: string, inputPaths: readonly string[]): void {
  for (const inputPath of inputPaths) {
    if (outputPath === inputPath) throw new Error(`Evidence output path would overwrite immutable input ${inputPath}`);
  }
}

async function writeArtifactAtomic(path: string, artifact: ExactReplayEvidenceArtifact): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporaryPath = resolve(directory, `.${randomUUID()}.confirmatory-evidence.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function address(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be an EVM address`);
  try {
    return getAddress(value);
  } catch {
    throw new TypeError(`${field} must be an EVM address`);
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  return value === null ? null : nonEmptyString(value, field);
}

function integerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !INTEGER_STRING_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a canonical integer string`);
  }
  return value;
}

function nullableIntegerString(value: unknown, field: string): string | null {
  return value === null ? null : integerString(value, field);
}

function nonNegativeIntegerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !NONNEGATIVE_INTEGER_STRING_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a canonical non-negative integer string`);
  }
  return value;
}

function positiveIntegerString(value: unknown, field: string): string {
  const parsed = nonNegativeIntegerString(value, field);
  if (parsed === "0") throw new RangeError(`${field} must be positive`);
  return parsed;
}

function nullableSafeInteger(value: unknown, field: string): number | null {
  return value === null ? null : nonNegativeSafeInteger(value, field);
}

function nonNegativeSafeInteger(value: unknown, field: string): number {
  const parsed = safeInteger(value, field);
  if (parsed < 0) throw new RangeError(`${field} must be non-negative`);
  return parsed;
}

function safeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new TypeError(`${field} must be a safe integer`);
  return value;
}

function safeAdd(left: number, right: number, field: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} exceeds the safe integer range`);
  return value;
}

function safeMultiply(left: number, right: number, field: string): number {
  const value = left * right;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} exceeds the safe integer range`);
  return value;
}

function returnBps(pnl: bigint, notional: bigint, field: string): number {
  const value = pnl * 10_000n / notional;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${field}: calculated return exceeds the safe integer range`);
  }
  return Number(value);
}

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as JsonValue;
  } catch (error) {
    throw new Error(`Unable to read ${label} ${path}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1]?.endsWith("/research/build-confirmatory-evidence.js")) {
  runConfirmatoryEvidenceCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
