import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { ResearchDb, type ConfirmatoryShadowCandidate } from "../db.js";
import {
  canonicalJsonSha256,
  verifyConfirmatoryFreeze,
  type VerifiedConfirmatoryFreeze,
} from "./confirmatory-freeze.js";
import { assertConfirmatoryEvidenceReady } from "./confirmatory-timing.js";
import type {
  ConfirmatoryOutcome,
  ConfirmatoryOutcomeArtifact,
} from "./evaluate-confirmatory.js";

export type NoPositionReason =
  | "risk_veto"
  | "pre_position_market_rejection"
  | "no_position";

export type UnresolvedGap = "infrastructure" | "measurement" | "oracle";

interface EvidenceIdentity {
  readonly candidateKey: string;
  readonly tokenAddress: Address;
  readonly pairAddress: Address;
  readonly decisionAt: number;
  readonly decisionBlock: number;
  readonly targetExitAt: number;
}

export interface ExactAfterGasEvidence {
  readonly kind: "exact_after_gas";
  readonly exitAttemptAt: number;
  readonly exitBlock: number;
  readonly oraclePriceUpdatedAt: number;
  readonly grossPnlUsdE8: string;
  readonly totalGasCostUsdE8: string;
  readonly netPnlUsdE8: string;
  readonly netReturnBps: number;
}

export interface NoPositionEvidence {
  readonly kind: "no_position";
  readonly reason: NoPositionReason;
}

export interface MarketExitFailureEvidence {
  readonly kind: "market_exit_failure";
  readonly exitAttemptAt: number;
  readonly exitBlock: number;
  /** Null means exact gas evidence was unavailable, so after-cost PnL remains unresolved. */
  readonly totalGasCostUsdE8: string | null;
}

export interface MissingExitWindowEvidence {
  readonly kind: "missing_exit_window";
  readonly schedulingDeadlineAt: number;
  readonly totalGasCostUsdE8: string;
}

export interface UnresolvedEvidence {
  readonly kind: "unresolved";
  readonly gap: UnresolvedGap;
  readonly reason: string;
  readonly observedAt: number;
  readonly observedBlock: number | null;
}

export type ExactReplayEvidenceResult =
  | ExactAfterGasEvidence
  | NoPositionEvidence
  | MarketExitFailureEvidence
  | MissingExitWindowEvidence
  | UnresolvedEvidence;

export interface ExactReplayEvidenceRecord extends EvidenceIdentity {
  readonly result: ExactReplayEvidenceResult;
}

export interface ExactReplayEvidencePayload {
  readonly schemaVersion: 1;
  readonly protocolSha256: string;
  readonly fixedUsdNotionalE8: string;
  readonly horizonMs: number;
  readonly maxExitSchedulingDelayMs: number;
  readonly maxOraclePriceAgeMs: number;
  readonly gasMultiplierBps: number;
  readonly evidence: readonly ExactReplayEvidenceRecord[];
}

export interface ExactReplayEvidenceArtifact extends ExactReplayEvidencePayload {
  /** Canonical SHA-256 of the complete payload excluding this field. */
  readonly artifactSha256: string;
}

const ARTIFACT_KEYS = [
  "schemaVersion",
  "protocolSha256",
  "fixedUsdNotionalE8",
  "horizonMs",
  "maxExitSchedulingDelayMs",
  "maxOraclePriceAgeMs",
  "gasMultiplierBps",
  "evidence",
  "artifactSha256",
] as const;
const EVIDENCE_KEYS = [
  "candidateKey",
  "tokenAddress",
  "pairAddress",
  "decisionAt",
  "decisionBlock",
  "targetExitAt",
  "result",
] as const;
const EXACT_RESULT_KEYS = [
  "kind",
  "exitAttemptAt",
  "exitBlock",
  "oraclePriceUpdatedAt",
  "grossPnlUsdE8",
  "totalGasCostUsdE8",
  "netPnlUsdE8",
  "netReturnBps",
] as const;
const NO_POSITION_RESULT_KEYS = ["kind", "reason"] as const;
const EXIT_FAILURE_RESULT_KEYS = ["kind", "exitAttemptAt", "exitBlock", "totalGasCostUsdE8"] as const;
const MISSING_EXIT_WINDOW_RESULT_KEYS = ["kind", "schedulingDeadlineAt", "totalGasCostUsdE8"] as const;
const UNRESOLVED_RESULT_KEYS = ["kind", "gap", "reason", "observedAt", "observedBlock"] as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const INTEGER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/u;
const NONNEGATIVE_INTEGER_STRING_PATTERN = /^(?:0|[1-9]\d*)$/u;
const NO_POSITION_REASONS = new Set<NoPositionReason>([
  "risk_veto",
  "pre_position_market_rejection",
  "no_position",
]);
const UNRESOLVED_GAPS = new Set<UnresolvedGap>(["infrastructure", "measurement", "oracle"]);

export function exactReplayEvidenceSha256(input: ExactReplayEvidencePayload): string {
  return canonicalJsonSha256(input);
}

/** Parses an untrusted, content-addressed exact-replay artifact using a closed schema. */
export function parseExactReplayEvidenceArtifact(value: unknown): ExactReplayEvidenceArtifact {
  const input = record(value, "Exact replay evidence artifact");
  exactKeys(input, ARTIFACT_KEYS, "Exact replay evidence artifact");
  if (input.schemaVersion !== 1) throw new TypeError("Exact replay evidence artifact.schemaVersion must be 1");
  const protocolSha256 = sha256(input.protocolSha256, "protocolSha256");
  const fixedUsdNotionalE8 = positiveIntegerString(input.fixedUsdNotionalE8, "fixedUsdNotionalE8");
  const horizonMs = positiveSafeInteger(input.horizonMs, "horizonMs");
  const maxExitSchedulingDelayMs = nonNegativeSafeInteger(
    input.maxExitSchedulingDelayMs,
    "maxExitSchedulingDelayMs",
  );
  const maxOraclePriceAgeMs = positiveSafeInteger(input.maxOraclePriceAgeMs, "maxOraclePriceAgeMs");
  const gasMultiplierBps = positiveSafeInteger(input.gasMultiplierBps, "gasMultiplierBps");
  if (!Array.isArray(input.evidence)) throw new TypeError("evidence must be an array");
  const artifactSha256 = sha256(input.artifactSha256, "artifactSha256");
  const payload: ExactReplayEvidencePayload = {
    schemaVersion: 1,
    protocolSha256,
    fixedUsdNotionalE8,
    horizonMs,
    maxExitSchedulingDelayMs,
    maxOraclePriceAgeMs,
    gasMultiplierBps,
    evidence: input.evidence.map(parseEvidenceRecord),
  };
  const actualSha256 = exactReplayEvidenceSha256(payload);
  if (artifactSha256 !== actualSha256) {
    throw new Error(`Exact replay evidence artifact SHA-256 mismatch: expected ${artifactSha256}, got ${actualSha256}`);
  }
  return { ...payload, artifactSha256 };
}

/** Resolves every denominator row, synthesizing an explicit unresolved row when evidence is absent. */
export function resolveConfirmatoryArtifact(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly candidates: readonly ConfirmatoryShadowCandidate[];
  readonly evidenceArtifact: unknown;
}): ConfirmatoryOutcomeArtifact {
  const artifact = parseExactReplayEvidenceArtifact(input.evidenceArtifact);
  validateProtocolBinding(artifact, input.freeze);
  const candidates = validateAndSortCandidates(input.candidates, input.freeze);
  const candidatesByKey = new Map(candidates.map((candidate) => [candidate.candidateKey, candidate]));
  const evidenceByKey = uniqueEvidence(artifact.evidence);

  for (const evidence of artifact.evidence) {
    const candidate = candidatesByKey.get(evidence.candidateKey);
    if (candidate === undefined) throw new Error(`Evidence artifact contains extra candidateKey ${evidence.candidateKey}`);
    validateEvidenceIdentity(evidence, candidate, input.freeze);
  }

  const outcomes = candidates.map((candidate): ConfirmatoryOutcome => {
    const evidence = evidenceByKey.get(candidate.candidateKey);
    const identity = {
      candidateKey: candidate.candidateKey,
      decisionAt: candidate.firstObservedAt,
      decisionBlock: candidate.firstObservedBlock,
    } as const;
    if (evidence === undefined) {
      return { ...identity, status: "unresolved", unresolvedReason: "missing_exact_replay_evidence" };
    }
    return mapEvidence(identity, evidence.result, input.freeze);
  });

  return { schemaVersion: 1, protocolSha256: input.freeze.protocolSha256, outcomes };
}

/** Reads all sources read-only and writes exactly one outcome artifact by atomic rename. */
export async function resolveConfirmatoryResults(input: {
  readonly manifestPath: string;
  readonly databasePath: string;
  readonly evidenceArtifactPath: string;
  readonly outputPath: string;
}): Promise<ConfirmatoryOutcomeArtifact> {
  const manifestPath = resolve(input.manifestPath);
  const databasePath = resolve(input.databasePath);
  const evidenceArtifactPath = resolve(input.evidenceArtifactPath);
  const outputPath = resolve(input.outputPath);
  rejectInputOverwrite(outputPath, [manifestPath, databasePath, evidenceArtifactPath]);

  const freeze = await verifyConfirmatoryFreeze(manifestPath);
  assertConfirmatoryEvidenceReady(freeze);
  const frozenPaths = freeze.protocol.artifacts.map((artifact) => resolve(dirname(manifestPath), artifact.path));
  rejectInputOverwrite(outputPath, frozenPaths);
  const evidenceArtifact = await readJson(evidenceArtifactPath, "exact replay evidence artifact");
  const database = openResearchDbReadOnly(databasePath);
  let outcomeArtifact: ConfirmatoryOutcomeArtifact;
  try {
    const candidates = database.listConfirmatoryCandidates(freeze.protocolSha256);
    outcomeArtifact = resolveConfirmatoryArtifact({ freeze, candidates, evidenceArtifact });
  } finally {
    database.close();
  }
  await writeOutcomeAtomic(outputPath, outcomeArtifact);
  return outcomeArtifact;
}

export async function runConfirmatoryResolverCli(args: readonly string[]): Promise<void> {
  if (args.length !== 4 || args.some((argument) => argument === undefined)) {
    throw new Error("Usage: resolve-confirmatory <freeze.json> <research.sqlite> <exact-replay-evidence.json> <outcomes.json>");
  }
  const artifact = await resolveConfirmatoryResults({
    manifestPath: args[0]!,
    databasePath: args[1]!,
    evidenceArtifactPath: args[2]!,
    outputPath: args[3]!,
  });
  process.stdout.write(`${JSON.stringify({ outputPath: resolve(args[3]!), outcomeCount: artifact.outcomes.length })}\n`);
}

function mapEvidence(
  identity: { readonly candidateKey: string; readonly decisionAt: number; readonly decisionBlock: number },
  result: ExactReplayEvidenceResult,
  freeze: VerifiedConfirmatoryFreeze,
): ConfirmatoryOutcome {
  const notional = BigInt(freeze.protocol.fixedUsdNotionalE8);
  if (result.kind === "no_position") {
    return { ...identity, status: "resolved", netPnlUsdE8: "0", netReturnBps: 0 };
  }
  if (result.kind === "unresolved") {
    return { ...identity, status: "unresolved", unresolvedReason: `${result.gap}:${result.reason}` };
  }
  if (result.kind === "market_exit_failure") {
    if (result.totalGasCostUsdE8 === null) {
      return {
        ...identity,
        status: "unresolved",
        unresolvedReason: "measurement:market_exit_failure_gas_missing",
      };
    }
    const gas = BigInt(result.totalGasCostUsdE8);
    const netPnl = -notional - gas;
    return {
      ...identity,
      status: "resolved",
      netPnlUsdE8: netPnl.toString(),
      netReturnBps: returnBps(netPnl, notional, identity.candidateKey),
    };
  }
  if (result.kind === "missing_exit_window") {
    const netPnl = -notional - BigInt(result.totalGasCostUsdE8);
    return {
      ...identity,
      status: "resolved",
      netPnlUsdE8: netPnl.toString(),
      netReturnBps: returnBps(netPnl, notional, identity.candidateKey),
    };
  }
  return {
    ...identity,
    status: "resolved",
    netPnlUsdE8: result.netPnlUsdE8,
    netReturnBps: result.netReturnBps,
  };
}

function validateProtocolBinding(
  artifact: ExactReplayEvidenceArtifact,
  freeze: VerifiedConfirmatoryFreeze,
): void {
  const comparisons: ReadonlyArray<readonly [string, string | number, string | number]> = [
    ["protocolSha256", artifact.protocolSha256, freeze.protocolSha256],
    ["fixedUsdNotionalE8", artifact.fixedUsdNotionalE8, freeze.protocol.fixedUsdNotionalE8],
    ["horizonMs", artifact.horizonMs, freeze.protocol.horizonMs],
    ["maxExitSchedulingDelayMs", artifact.maxExitSchedulingDelayMs, freeze.protocol.maxExitSchedulingDelayMs],
    ["maxOraclePriceAgeMs", artifact.maxOraclePriceAgeMs, freeze.protocol.maxOraclePriceAgeMs],
    ["gasMultiplierBps", artifact.gasMultiplierBps, freeze.protocol.gasMultiplierBps],
  ];
  for (const [field, actual, expected] of comparisons) {
    if (actual !== expected) throw new Error(`Evidence ${field} ${actual} does not match frozen value ${expected}`);
  }
}

function validateAndSortCandidates(
  candidates: readonly ConfirmatoryShadowCandidate[],
  freeze: VerifiedConfirmatoryFreeze,
): ConfirmatoryShadowCandidate[] {
  const keys = new Set<string>();
  const markets = new Set<string>();
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.firstObservedAt) || candidate.firstObservedAt < 0) {
      throw new TypeError(`${candidate.candidateKey}: candidate decision time must be a non-negative safe integer`);
    }
    if (!Number.isSafeInteger(candidate.firstObservedBlock) || candidate.firstObservedBlock < 0) {
      throw new TypeError(`${candidate.candidateKey}: candidate decision block must be a non-negative safe integer`);
    }
    if (candidate.protocolSha256 !== freeze.protocolSha256) {
      throw new Error(`${candidate.candidateKey}: candidate protocol does not match the frozen protocol`);
    }
    if (candidate.firstObservedAt < freeze.protocol.testWindow.start ||
        candidate.firstObservedAt >= freeze.protocol.testWindow.end) {
      throw new Error(`${candidate.candidateKey}: candidate decision time is outside the frozen test window`);
    }
    const tokenAddress = normalizeAddress(candidate.tokenAddress, `${candidate.candidateKey}.tokenAddress`);
    const pairAddress = normalizeAddress(candidate.pairAddress, `${candidate.candidateKey}.pairAddress`);
    const expectedKey = [
      "shadow:v1",
      tokenAddress.toLowerCase(),
      pairAddress.toLowerCase(),
      candidate.firstObservedBlock,
      candidate.firstObservedAt,
    ].join(":");
    if (candidate.candidateKey !== expectedKey) throw new Error(`${candidate.candidateKey}: candidate identity is inconsistent`);
    if (keys.has(candidate.candidateKey)) throw new Error(`Candidate denominator contains duplicate candidateKey ${candidate.candidateKey}`);
    keys.add(candidate.candidateKey);
    const market = `${tokenAddress.toLowerCase()}:${pairAddress.toLowerCase()}`;
    if (markets.has(market)) throw new Error(`Candidate denominator contains ambiguous duplicate market ${market}`);
    markets.add(market);
  }
  return [...candidates].sort((left, right) =>
    left.firstObservedBlock - right.firstObservedBlock ||
    left.firstObservedAt - right.firstObservedAt ||
    left.pairAddress.toLowerCase().localeCompare(right.pairAddress.toLowerCase()) ||
    left.tokenAddress.toLowerCase().localeCompare(right.tokenAddress.toLowerCase()) ||
    left.candidateKey.localeCompare(right.candidateKey));
}

function uniqueEvidence(
  evidence: readonly ExactReplayEvidenceRecord[],
): ReadonlyMap<string, ExactReplayEvidenceRecord> {
  const byKey = new Map<string, ExactReplayEvidenceRecord>();
  const identities = new Set<string>();
  for (const row of evidence) {
    if (byKey.has(row.candidateKey)) throw new Error(`Evidence artifact contains duplicate candidateKey ${row.candidateKey}`);
    byKey.set(row.candidateKey, row);
    const identity = [
      row.tokenAddress.toLowerCase(),
      row.pairAddress.toLowerCase(),
      row.decisionBlock,
      row.decisionAt,
    ].join(":");
    if (identities.has(identity)) throw new Error(`Evidence artifact contains ambiguous duplicate identity ${identity}`);
    identities.add(identity);
  }
  return byKey;
}

function validateEvidenceIdentity(
  evidence: ExactReplayEvidenceRecord,
  candidate: ConfirmatoryShadowCandidate,
  freeze: VerifiedConfirmatoryFreeze,
): void {
  if (evidence.tokenAddress !== getAddress(candidate.tokenAddress) || evidence.pairAddress !== getAddress(candidate.pairAddress)) {
    throw new Error(`${evidence.candidateKey}: evidence token or pair identity does not match the denominator`);
  }
  if (evidence.decisionAt !== candidate.firstObservedAt || evidence.decisionBlock !== candidate.firstObservedBlock) {
    throw new Error(`${evidence.candidateKey}: evidence decision identity does not match the denominator`);
  }
  const targetExitAt = safeAdd(candidate.firstObservedAt, freeze.protocol.horizonMs, `${evidence.candidateKey}: targetExitAt`);
  if (evidence.targetExitAt !== targetExitAt) {
    throw new Error(`${evidence.candidateKey}: targetExitAt does not match the frozen horizon`);
  }
  const latestAllowedAt = safeAdd(targetExitAt, freeze.protocol.maxExitSchedulingDelayMs, `${evidence.candidateKey}: latest exit`);
  const result = evidence.result;
  if (result.kind === "exact_after_gas" || result.kind === "market_exit_failure") {
    if (result.exitAttemptAt < targetExitAt || result.exitAttemptAt > latestAllowedAt) {
      throw new Error(`${evidence.candidateKey}: exitAttemptAt violates the frozen horizon or scheduling delay`);
    }
    if (result.exitBlock < candidate.firstObservedBlock) {
      throw new Error(`${evidence.candidateKey}: exitBlock precedes the decision block`);
    }
  }
  if (result.kind === "missing_exit_window" && result.schedulingDeadlineAt !== latestAllowedAt) {
    throw new Error(`${evidence.candidateKey}: missing-exit deadline does not match the frozen scheduling window`);
  }
  if (result.kind === "unresolved") {
    if (result.observedAt < candidate.firstObservedAt || result.observedAt > latestAllowedAt) {
      throw new Error(`${evidence.candidateKey}: unresolved observation leaks outside the allowed outcome window`);
    }
    if (result.observedBlock !== null && result.observedBlock < candidate.firstObservedBlock) {
      throw new Error(`${evidence.candidateKey}: unresolved observation block precedes the decision block`);
    }
  }
  if (result.kind === "exact_after_gas") validateExactResult(result, freeze, evidence.candidateKey);
}

function validateExactResult(
  result: ExactAfterGasEvidence,
  freeze: VerifiedConfirmatoryFreeze,
  candidateKey: string,
): void {
  const notional = BigInt(freeze.protocol.fixedUsdNotionalE8);
  const grossPnl = BigInt(result.grossPnlUsdE8);
  const gas = BigInt(result.totalGasCostUsdE8);
  const netPnl = BigInt(result.netPnlUsdE8);
  if (grossPnl < -notional) throw new Error(`${candidateKey}: gross PnL cannot be below total principal loss`);
  if (netPnl !== grossPnl - gas) throw new Error(`${candidateKey}: net PnL does not equal gross PnL minus exact gas`);
  const expectedReturn = returnBps(netPnl, notional, candidateKey);
  if (result.netReturnBps !== expectedReturn) {
    throw new Error(`${candidateKey}: netReturnBps ${result.netReturnBps} is inconsistent; expected ${expectedReturn}`);
  }
  if (result.oraclePriceUpdatedAt > result.exitAttemptAt) {
    throw new Error(`${candidateKey}: oracle price update is after the exit attempt`);
  }
  if (result.exitAttemptAt - result.oraclePriceUpdatedAt > freeze.protocol.maxOraclePriceAgeMs) {
    throw new Error(`${candidateKey}: oracle price exceeds the frozen maximum age`);
  }
}

function parseEvidenceRecord(value: unknown, index: number): ExactReplayEvidenceRecord {
  const field = `evidence[${index}]`;
  const input = record(value, field);
  exactKeys(input, EVIDENCE_KEYS, field);
  return {
    candidateKey: nonEmptyString(input.candidateKey, `${field}.candidateKey`),
    tokenAddress: normalizeAddress(input.tokenAddress, `${field}.tokenAddress`),
    pairAddress: normalizeAddress(input.pairAddress, `${field}.pairAddress`),
    decisionAt: nonNegativeSafeInteger(input.decisionAt, `${field}.decisionAt`),
    decisionBlock: nonNegativeSafeInteger(input.decisionBlock, `${field}.decisionBlock`),
    targetExitAt: nonNegativeSafeInteger(input.targetExitAt, `${field}.targetExitAt`),
    result: parseEvidenceResult(input.result, `${field}.result`),
  };
}

function parseEvidenceResult(value: unknown, field: string): ExactReplayEvidenceResult {
  const input = record(value, field);
  if (input.kind === "exact_after_gas") {
    exactKeys(input, EXACT_RESULT_KEYS, field);
    return {
      kind: "exact_after_gas",
      exitAttemptAt: nonNegativeSafeInteger(input.exitAttemptAt, `${field}.exitAttemptAt`),
      exitBlock: nonNegativeSafeInteger(input.exitBlock, `${field}.exitBlock`),
      oraclePriceUpdatedAt: nonNegativeSafeInteger(input.oraclePriceUpdatedAt, `${field}.oraclePriceUpdatedAt`),
      grossPnlUsdE8: integerString(input.grossPnlUsdE8, `${field}.grossPnlUsdE8`),
      totalGasCostUsdE8: nonNegativeIntegerString(input.totalGasCostUsdE8, `${field}.totalGasCostUsdE8`),
      netPnlUsdE8: integerString(input.netPnlUsdE8, `${field}.netPnlUsdE8`),
      netReturnBps: safeInteger(input.netReturnBps, `${field}.netReturnBps`),
    };
  }
  if (input.kind === "no_position") {
    exactKeys(input, NO_POSITION_RESULT_KEYS, field);
    if (typeof input.reason !== "string" || !NO_POSITION_REASONS.has(input.reason as NoPositionReason)) {
      throw new TypeError(`${field}.reason is not an allowed no-position reason`);
    }
    return { kind: "no_position", reason: input.reason as NoPositionReason };
  }
  if (input.kind === "market_exit_failure") {
    exactKeys(input, EXIT_FAILURE_RESULT_KEYS, field);
    return {
      kind: "market_exit_failure",
      exitAttemptAt: nonNegativeSafeInteger(input.exitAttemptAt, `${field}.exitAttemptAt`),
      exitBlock: nonNegativeSafeInteger(input.exitBlock, `${field}.exitBlock`),
      totalGasCostUsdE8: input.totalGasCostUsdE8 === null
        ? null
        : nonNegativeIntegerString(input.totalGasCostUsdE8, `${field}.totalGasCostUsdE8`),
    };
  }
  if (input.kind === "missing_exit_window") {
    exactKeys(input, MISSING_EXIT_WINDOW_RESULT_KEYS, field);
    return {
      kind: "missing_exit_window",
      schedulingDeadlineAt: nonNegativeSafeInteger(input.schedulingDeadlineAt, `${field}.schedulingDeadlineAt`),
      totalGasCostUsdE8: nonNegativeIntegerString(input.totalGasCostUsdE8, `${field}.totalGasCostUsdE8`),
    };
  }
  if (input.kind === "unresolved") {
    exactKeys(input, UNRESOLVED_RESULT_KEYS, field);
    if (typeof input.gap !== "string" || !UNRESOLVED_GAPS.has(input.gap as UnresolvedGap)) {
      throw new TypeError(`${field}.gap must be infrastructure, measurement, or oracle`);
    }
    return {
      kind: "unresolved",
      gap: input.gap as UnresolvedGap,
      reason: nonEmptyString(input.reason, `${field}.reason`),
      observedAt: nonNegativeSafeInteger(input.observedAt, `${field}.observedAt`),
      observedBlock: input.observedBlock === null
        ? null
        : nonNegativeSafeInteger(input.observedBlock, `${field}.observedBlock`),
    };
  }
  throw new TypeError(`${field}.kind is not an allowed exact-replay result kind`);
}

function openResearchDbReadOnly(path: string): ResearchDb {
  const database = new DatabaseSync(path, { readOnly: true });
  const researchDb = Object.create(ResearchDb.prototype) as ResearchDb;
  Object.defineProperty(researchDb, "database", { value: database });
  return researchDb;
}

function rejectInputOverwrite(outputPath: string, inputPaths: readonly string[]): void {
  for (const inputPath of inputPaths) {
    if (outputPath === inputPath) {
      throw new Error(`Outcome output path would overwrite immutable input ${inputPath}`);
    }
  }
}

async function writeOutcomeAtomic(path: string, artifact: ConfirmatoryOutcomeArtifact): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporaryPath = resolve(directory, `.${randomUUID()}.confirmatory-outcome.tmp`);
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

function returnBps(pnl: bigint, notional: bigint, field: string): number {
  const value = pnl * 10_000n / notional;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${field}: calculated return exceeds the safe integer range`);
  }
  return Number(value);
}

function safeAdd(left: number, right: number, field: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} exceeds the safe integer range`);
  return value;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Readonly<Record<string, unknown>>, expected: readonly string[], field: string): void {
  const expectedSet = new Set(expected);
  for (const key of Object.keys(value)) {
    if (!expectedSet.has(key)) throw new TypeError(`${field} has unknown field: ${key}`);
  }
  for (const key of expected) {
    if (!(key in value)) throw new TypeError(`${field} is missing required field: ${key}`);
  }
}

function normalizeAddress(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try {
    return getAddress(value);
  } catch {
    throw new TypeError(`${field} must be a valid EVM address`);
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function sha256(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function positiveIntegerString(value: unknown, field: string): string {
  const parsed = nonNegativeIntegerString(value, field);
  if (parsed === "0") throw new RangeError(`${field} must be positive`);
  return parsed;
}

function integerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !INTEGER_STRING_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a canonical signed integer string`);
  }
  return value;
}

function nonNegativeIntegerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !NONNEGATIVE_INTEGER_STRING_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a canonical non-negative integer string`);
  }
  return value;
}

function positiveSafeInteger(value: unknown, field: string): number {
  const parsed = safeInteger(value, field);
  if (parsed <= 0) throw new RangeError(`${field} must be positive`);
  return parsed;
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

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to read ${label} ${path}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1]?.endsWith("/research/resolve-confirmatory.js")) {
  runConfirmatoryResolverCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
