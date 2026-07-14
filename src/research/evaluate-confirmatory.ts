import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ResearchDb, type ConfirmatoryShadowCandidate } from "../db.js";
import {
  verifyConfirmatoryFreeze,
  type VerifiedConfirmatoryFreeze,
} from "./confirmatory-freeze.js";
import { assertConfirmatoryEvidenceReady } from "./confirmatory-timing.js";

export type ConfirmatoryOutcome = ResolvedConfirmatoryOutcome | UnresolvedConfirmatoryOutcome;

interface ConfirmatoryOutcomeIdentity {
  readonly candidateKey: string;
  readonly decisionAt: number;
  readonly decisionBlock: number;
}

export interface ResolvedConfirmatoryOutcome extends ConfirmatoryOutcomeIdentity {
  readonly status: "resolved";
  /** Signed PnL in 10^-8 USD units. */
  readonly netPnlUsdE8: string;
  readonly netReturnBps: number;
}

export interface UnresolvedConfirmatoryOutcome extends ConfirmatoryOutcomeIdentity {
  readonly status: "unresolved";
  readonly unresolvedReason: string;
}

export interface ConfirmatoryOutcomeArtifact {
  readonly schemaVersion: 1;
  readonly protocolSha256: string;
  readonly outcomes: readonly ConfirmatoryOutcome[];
}

export interface BootstrapMeanInterval {
  readonly confidenceLevel: number;
  readonly lower: number;
  readonly upper: number;
  readonly samples: number;
}

export interface ConfirmatoryStatistics {
  readonly sampleCount: number;
  readonly winCount: number;
  readonly winRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly medianNetReturnBps: number | null;
  readonly minimumNetReturnBps: number | null;
  readonly maximumNetReturnBps: number | null;
  readonly totalNetPnlUsdE8: string;
  readonly meanNetReturnBootstrapCi: BootstrapMeanInterval | null;
}

export type ConfirmatoryVerdict =
  | "positive_after_cost_edge"
  | "no_positive_after_cost_edge"
  | "insufficient_data";

export interface ConfirmatoryEvaluationReport {
  readonly schemaVersion: 1;
  readonly protocolSha256: string;
  readonly freezeId: string;
  readonly coverage: {
    readonly denominatorCount: number;
    readonly artifactOutcomeCount: number;
    readonly resolvedCount: number;
    /** Includes candidates with no artifact row. */
    readonly unresolvedCount: number;
    readonly reportedUnresolvedCount: number;
    readonly missingOutcomeCount: number;
    readonly missingCandidateKeys: readonly string[];
    readonly allRowsAccountedFor: boolean;
    readonly unresolvedRateBps: number;
    readonly maximumUnresolvedRateBps: number;
  };
  readonly ordinaryResolved: ConfirmatoryStatistics;
  readonly pessimisticUnresolvedAsTotalLoss: ConfirmatoryStatistics & {
    readonly unresolvedAsTotalLossCount: number;
    readonly assumedLossPerUnresolvedUsdE8: string;
    readonly assumedReturnPerUnresolvedBps: -10_000;
  };
  readonly verdict: ConfirmatoryVerdict;
  readonly reasons: readonly string[];
}

const ARTIFACT_KEYS = ["schemaVersion", "protocolSha256", "outcomes"] as const;
const IDENTITY_KEYS = ["candidateKey", "decisionAt", "decisionBlock", "status"] as const;
const RESOLVED_KEYS = [...IDENTITY_KEYS, "netPnlUsdE8", "netReturnBps"] as const;
const UNRESOLVED_KEYS = [...IDENTITY_KEYS, "unresolvedReason"] as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const INTEGER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/u;
const TOTAL_LOSS_RETURN_BPS = -10_000 as const;

/**
 * Strictly validates and evaluates an outcome artifact against an already
 * verified freeze and the immutable candidate denominator.
 */
export function evaluateConfirmatoryArtifact(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly candidates: readonly ConfirmatoryShadowCandidate[];
  readonly outcomeArtifact: unknown;
}): ConfirmatoryEvaluationReport {
  const { freeze, candidates } = input;
  const artifact = parseOutcomeArtifact(input.outcomeArtifact);
  if (artifact.protocolSha256 !== freeze.protocolSha256) {
    throw new Error(
      `Outcome artifact protocolSha256 ${artifact.protocolSha256} does not match frozen protocol ${freeze.protocolSha256}`,
    );
  }

  validateCandidateDenominator(candidates, freeze);
  const candidatesByKey = uniqueCandidates(candidates);
  const outcomesByKey = uniqueOutcomes(artifact.outcomes);

  for (const outcome of artifact.outcomes) {
    const candidate = candidatesByKey.get(outcome.candidateKey);
    if (candidate === undefined) {
      throw new Error(`Outcome artifact contains extra candidateKey ${outcome.candidateKey}`);
    }
    if (outcome.decisionAt !== candidate.firstObservedAt) {
      throw new Error(
        `${outcome.candidateKey}: decisionAt ${outcome.decisionAt} does not match candidate time ${candidate.firstObservedAt}`,
      );
    }
    if (outcome.decisionBlock !== candidate.firstObservedBlock) {
      throw new Error(
        `${outcome.candidateKey}: decisionBlock ${outcome.decisionBlock} does not match candidate block ${candidate.firstObservedBlock}`,
      );
    }
    if (outcome.status === "resolved") {
      enforceReturnConsistency(outcome, freeze.protocol.fixedUsdNotionalE8);
    }
  }

  const missingCandidates = candidates.filter((candidate) => !outcomesByKey.has(candidate.candidateKey));
  const resolved = candidates.flatMap((candidate): ResolvedConfirmatoryOutcome[] => {
    const outcome = outcomesByKey.get(candidate.candidateKey);
    return outcome?.status === "resolved" ? [outcome] : [];
  });
  const reportedUnresolvedCount = artifact.outcomes.length - resolved.length;
  const unresolvedCount = candidates.length - resolved.length;
  const unresolvedRateBps = candidates.length === 0
    ? 0
    : roundDecimal(unresolvedCount * 10_000 / candidates.length, 6);
  const fixedNotional = BigInt(freeze.protocol.fixedUsdNotionalE8);
  const ordinary = statistics(
    resolved.map((outcome) => ({ pnl: BigInt(outcome.netPnlUsdE8), returnBps: outcome.netReturnBps })),
    freeze,
    "ordinary-resolved",
  );
  const pessimisticRows = candidates.map((candidate) => {
    const outcome = outcomesByKey.get(candidate.candidateKey);
    return outcome?.status === "resolved"
      ? { pnl: BigInt(outcome.netPnlUsdE8), returnBps: outcome.netReturnBps }
      : { pnl: -fixedNotional, returnBps: TOTAL_LOSS_RETURN_BPS };
  });
  const pessimistic = statistics(pessimisticRows, freeze, "pessimistic-total-loss");

  const dataReasons: string[] = [];
  if (candidates.length < freeze.protocol.minimumSampleSize) {
    dataReasons.push(
      `Denominator count ${candidates.length} is below frozen minimum ${freeze.protocol.minimumSampleSize}.`,
    );
  }
  if (missingCandidates.length > 0) {
    dataReasons.push(`${missingCandidates.length} denominator candidates have no outcome artifact row.`);
  }
  if (unresolvedCount * 10_000 > candidates.length * freeze.protocol.maximumUnresolvedRateBps) {
    dataReasons.push(
      `Unresolved rate ${unresolvedRateBps} bps exceeds frozen maximum ${freeze.protocol.maximumUnresolvedRateBps} bps.`,
    );
  }

  const edgeReasons: string[] = [];
  if (ordinary.meanNetReturnBootstrapCi === null || ordinary.meanNetReturnBootstrapCi.lower <= 0) {
    edgeReasons.push("Ordinary resolved mean-return bootstrap lower confidence bound is not above zero.");
  }
  if (pessimistic.meanNetReturnBootstrapCi === null || pessimistic.meanNetReturnBootstrapCi.lower <= 0) {
    edgeReasons.push("Pessimistic unresolved-as-total-loss mean-return bootstrap lower confidence bound is not above zero.");
  }
  if (BigInt(ordinary.totalNetPnlUsdE8) <= 0n) {
    edgeReasons.push("Total resolved net PnL is not positive.");
  }

  const verdict: ConfirmatoryVerdict = dataReasons.length > 0
    ? "insufficient_data"
    : edgeReasons.length > 0
      ? "no_positive_after_cost_edge"
      : "positive_after_cost_edge";

  return {
    schemaVersion: 1,
    protocolSha256: freeze.protocolSha256,
    freezeId: freeze.protocol.freezeId,
    coverage: {
      denominatorCount: candidates.length,
      artifactOutcomeCount: artifact.outcomes.length,
      resolvedCount: resolved.length,
      unresolvedCount,
      reportedUnresolvedCount,
      missingOutcomeCount: missingCandidates.length,
      missingCandidateKeys: missingCandidates.map((candidate) => candidate.candidateKey),
      allRowsAccountedFor: missingCandidates.length === 0,
      unresolvedRateBps,
      maximumUnresolvedRateBps: freeze.protocol.maximumUnresolvedRateBps,
    },
    ordinaryResolved: ordinary,
    pessimisticUnresolvedAsTotalLoss: {
      ...pessimistic,
      unresolvedAsTotalLossCount: unresolvedCount,
      assumedLossPerUnresolvedUsdE8: (-fixedNotional).toString(),
      assumedReturnPerUnresolvedBps: TOTAL_LOSS_RETURN_BPS,
    },
    verdict,
    reasons: [...dataReasons, ...edgeReasons],
  };
}

/** Verifies and reads all three path inputs, then closes the research database. */
export async function evaluateConfirmatoryResults(input: {
  readonly manifestPath: string;
  readonly databasePath: string;
  readonly outcomeArtifactPath: string;
}): Promise<ConfirmatoryEvaluationReport> {
  const freeze = await verifyConfirmatoryFreeze(input.manifestPath);
  assertConfirmatoryEvidenceReady(freeze);
  const outcomeArtifact = await readJson(input.outcomeArtifactPath, "confirmatory outcome artifact");
  const database = openResearchDbReadOnly(input.databasePath);
  try {
    const candidates = database.listConfirmatoryCandidates(freeze.protocolSha256);
    return evaluateConfirmatoryArtifact({ freeze, candidates, outcomeArtifact });
  } finally {
    database.close();
  }
}

function openResearchDbReadOnly(path: string): ResearchDb {
  const database = new DatabaseSync(resolve(path), { readOnly: true });
  // ResearchDb's normal constructor migrates; bind its query API to a strictly
  // read-only connection so evaluation cannot alter or create the source DB.
  const researchDb = Object.create(ResearchDb.prototype) as ResearchDb;
  Object.defineProperty(researchDb, "database", { value: database });
  return researchDb;
}

export async function runConfirmatoryEvaluatorCli(args: readonly string[]): Promise<void> {
  if (args.length !== 3 || args.some((argument) => argument === undefined)) {
    throw new Error("Usage: evaluate-confirmatory <freeze.json> <research.sqlite> <outcomes.json>");
  }
  const report = await evaluateConfirmatoryResults({
    manifestPath: args[0]!,
    databasePath: args[1]!,
    outcomeArtifactPath: args[2]!,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

function parseOutcomeArtifact(value: unknown): ConfirmatoryOutcomeArtifact {
  const input = record(value, "Confirmatory outcome artifact");
  exactKeys(input, ARTIFACT_KEYS, "Confirmatory outcome artifact");
  if (input.schemaVersion !== 1) {
    throw new TypeError("Confirmatory outcome artifact.schemaVersion must be 1");
  }
  if (typeof input.protocolSha256 !== "string" || !SHA256_PATTERN.test(input.protocolSha256)) {
    throw new TypeError("Confirmatory outcome artifact.protocolSha256 must be a lowercase SHA-256 digest");
  }
  if (!Array.isArray(input.outcomes)) {
    throw new TypeError("Confirmatory outcome artifact.outcomes must be an array");
  }
  return {
    schemaVersion: 1,
    protocolSha256: input.protocolSha256,
    outcomes: input.outcomes.map(parseOutcome),
  };
}

function parseOutcome(value: unknown, index: number): ConfirmatoryOutcome {
  const field = `outcomes[${index}]`;
  const input = record(value, field);
  const candidateKey = nonEmptyString(input.candidateKey, `${field}.candidateKey`);
  const decisionAt = nonNegativeSafeInteger(input.decisionAt, `${field}.decisionAt`);
  const decisionBlock = nonNegativeSafeInteger(input.decisionBlock, `${field}.decisionBlock`);
  if (input.status === "resolved") {
    exactKeys(input, RESOLVED_KEYS, field);
    const netPnlUsdE8 = integerString(input.netPnlUsdE8, `${field}.netPnlUsdE8`);
    const netReturnBps = safeInteger(input.netReturnBps, `${field}.netReturnBps`);
    return { candidateKey, decisionAt, decisionBlock, status: "resolved", netPnlUsdE8, netReturnBps };
  }
  if (input.status === "unresolved") {
    exactKeys(input, UNRESOLVED_KEYS, field);
    const unresolvedReason = nonEmptyString(input.unresolvedReason, `${field}.unresolvedReason`);
    return { candidateKey, decisionAt, decisionBlock, status: "unresolved", unresolvedReason };
  }
  throw new TypeError(`${field}.status must be resolved or unresolved`);
}

function validateCandidateDenominator(
  candidates: readonly ConfirmatoryShadowCandidate[],
  freeze: VerifiedConfirmatoryFreeze,
): void {
  for (const candidate of candidates) {
    if (candidate.protocolSha256 !== freeze.protocolSha256) {
      throw new Error(`${candidate.candidateKey}: candidate protocol does not match the frozen protocol`);
    }
    if (
      candidate.firstObservedAt < freeze.protocol.testWindow.start ||
      candidate.firstObservedAt >= freeze.protocol.testWindow.end
    ) {
      throw new Error(
        `${candidate.candidateKey}: candidate decisionAt ${candidate.firstObservedAt} is outside the frozen test window`,
      );
    }
  }
}

function uniqueCandidates(
  candidates: readonly ConfirmatoryShadowCandidate[],
): ReadonlyMap<string, ConfirmatoryShadowCandidate> {
  const result = new Map<string, ConfirmatoryShadowCandidate>();
  for (const candidate of candidates) {
    if (result.has(candidate.candidateKey)) {
      throw new Error(`Candidate denominator contains duplicate candidateKey ${candidate.candidateKey}`);
    }
    result.set(candidate.candidateKey, candidate);
  }
  return result;
}

function uniqueOutcomes(outcomes: readonly ConfirmatoryOutcome[]): ReadonlyMap<string, ConfirmatoryOutcome> {
  const result = new Map<string, ConfirmatoryOutcome>();
  for (const outcome of outcomes) {
    if (result.has(outcome.candidateKey)) {
      throw new Error(`Outcome artifact contains duplicate candidateKey ${outcome.candidateKey}`);
    }
    result.set(outcome.candidateKey, outcome);
  }
  return result;
}

function enforceReturnConsistency(outcome: ResolvedConfirmatoryOutcome, fixedUsdNotionalE8: string): void {
  const expected = BigInt(outcome.netPnlUsdE8) * 10_000n / BigInt(fixedUsdNotionalE8);
  if (expected < BigInt(Number.MIN_SAFE_INTEGER) || expected > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${outcome.candidateKey}: calculated net return exceeds the safe integer range`);
  }
  if (outcome.netReturnBps !== Number(expected)) {
    throw new Error(
      `${outcome.candidateKey}: netReturnBps ${outcome.netReturnBps} is inconsistent with netPnlUsdE8; expected ${expected}`,
    );
  }
}

function statistics(
  rows: readonly { readonly pnl: bigint; readonly returnBps: number }[],
  freeze: VerifiedConfirmatoryFreeze,
  context: string,
): ConfirmatoryStatistics {
  const returns = rows.map((row) => row.returnBps).sort((left, right) => left - right);
  const totalPnl = rows.reduce((total, row) => total + row.pnl, 0n);
  const winCount = rows.filter((row) => row.pnl > 0n).length;
  return {
    sampleCount: rows.length,
    winCount,
    winRate: rows.length === 0 ? null : winCount / rows.length,
    meanNetReturnBps: mean(returns),
    medianNetReturnBps: median(returns),
    minimumNetReturnBps: returns[0] ?? null,
    maximumNetReturnBps: returns.at(-1) ?? null,
    totalNetPnlUsdE8: totalPnl.toString(),
    meanNetReturnBootstrapCi: returns.length === 0
      ? null
      : bootstrapMeanInterval(
        returns,
        freeze.protocol.bootstrapCount,
        freeze.protocol.confidenceLevel,
        `${freeze.protocolSha256}:${context}`,
      ),
  };
}

function bootstrapMeanInterval(
  values: readonly number[],
  samples: number,
  confidenceLevel: number,
  seed: string,
): BootstrapMeanInterval {
  const random = xorshift32(fnv1a(seed));
  const means: number[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) {
      total += values[Math.floor(random() * values.length)]!;
    }
    means.push(total / values.length);
  }
  means.sort((left, right) => left - right);
  const alpha = (1 - confidenceLevel) / 2;
  return {
    confidenceLevel,
    lower: roundDecimal(percentile(means, alpha), 6),
    upper: roundDecimal(percentile(means, 1 - alpha), 6),
    samples,
  };
}

function percentile(sorted: readonly number[], probability: number): number {
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const weight = position - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length;
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function roundDecimal(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0 || 0x9e3779b9;
}

function xorshift32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  field: string,
): void {
  const expectedSet = new Set(expected);
  for (const key of Object.keys(value)) {
    if (!expectedSet.has(key)) throw new TypeError(`${field} has unknown field: ${key}`);
  }
  for (const key of expected) {
    if (!(key in value)) throw new TypeError(`${field} is missing required field: ${key}`);
  }
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function nonNegativeSafeInteger(value: unknown, field: string): number {
  const parsed = safeInteger(value, field);
  if (parsed < 0) throw new RangeError(`${field} must be non-negative`);
  return parsed;
}

function safeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${field} must be a safe integer`);
  }
  return value;
}

function integerString(value: unknown, field: string): string {
  if (typeof value !== "string" || !INTEGER_STRING_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a canonical signed integer string`);
  }
  return value;
}

async function readJson(path: string, label: string): Promise<unknown> {
  const absolutePath = resolve(path);
  try {
    return JSON.parse(await readFile(absolutePath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to read ${label} ${absolutePath}: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1]?.endsWith("/research/evaluate-confirmatory.js")) {
  runConfirmatoryEvaluatorCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
