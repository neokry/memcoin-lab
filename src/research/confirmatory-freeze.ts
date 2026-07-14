import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export interface ResearchWindow {
  readonly start: number;
  readonly end: number;
}

export interface FrozenArtifact {
  readonly kind: "input" | "code";
  readonly path: string;
  readonly sha256: string;
}

export interface ConfirmatoryFreezeProtocol {
  readonly schemaVersion: 1;
  readonly freezeId: string;
  readonly frozenAt: number;
  readonly developmentWindow: ResearchWindow | null;
  readonly testWindow: ResearchWindow;
  readonly policyId: string;
  readonly policy: JsonObject;
  /** Fixed notional in 10^-8 USD units, encoded as an integer string. */
  readonly fixedUsdNotionalE8: string;
  readonly horizonMs: number;
  readonly maxExitSchedulingDelayMs: number;
  readonly maxOraclePriceAgeMs: number;
  readonly gasMultiplierBps: number;
  readonly riskThresholds: JsonObject;
  readonly lockerAssumptions: JsonObject;
  readonly minimumSampleSize: number;
  readonly maximumUnresolvedRateBps: number;
  readonly unresolvedAsLossSensitivity: boolean;
  readonly confidenceLevel: number;
  readonly bootstrapCount: number;
  readonly hypothesisFamily: string;
  readonly alphaSpending: string;
  readonly artifacts: readonly FrozenArtifact[];
}

export interface VerifiedConfirmatoryFreeze {
  readonly protocol: ConfirmatoryFreezeProtocol;
  readonly protocolSha256: string;
}

const PROTOCOL_KEYS = [
  "schemaVersion",
  "freezeId",
  "frozenAt",
  "developmentWindow",
  "testWindow",
  "policyId",
  "policy",
  "fixedUsdNotionalE8",
  "horizonMs",
  "maxExitSchedulingDelayMs",
  "maxOraclePriceAgeMs",
  "gasMultiplierBps",
  "riskThresholds",
  "lockerAssumptions",
  "minimumSampleSize",
  "maximumUnresolvedRateBps",
  "unresolvedAsLossSensitivity",
  "confidenceLevel",
  "bootstrapCount",
  "hypothesisFamily",
  "alphaSpending",
  "artifacts",
] as const;

const WINDOW_KEYS = ["start", "end"] as const;
const ARTIFACT_KEYS = ["kind", "path", "sha256"] as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const POSITIVE_INTEGER_STRING = /^[1-9]\d*$/;

/** Parses an untrusted JSON value and returns a normalized, closed-schema protocol. */
export function parseConfirmatoryFreezeProtocol(value: unknown): ConfirmatoryFreezeProtocol {
  const input = record(value, "Confirmatory freeze protocol");
  exactKeys(input, PROTOCOL_KEYS, "Confirmatory freeze protocol");

  if (input.schemaVersion !== 1) {
    throw new TypeError("Confirmatory freeze protocol.schemaVersion must be 1");
  }

  const freezeId = nonEmptyString(input.freezeId, "freezeId");
  const frozenAt = positiveSafeInteger(input.frozenAt, "frozenAt");
  const developmentWindow = input.developmentWindow === null
    ? null
    : parseWindow(input.developmentWindow, "developmentWindow");
  const testWindow = parseWindow(input.testWindow, "testWindow");
  const policyId = nonEmptyString(input.policyId, "policyId");
  const policy = jsonObject(input.policy, "policy", true);
  if (policy.id !== policyId) throw new TypeError("policy.id must exactly match policyId");

  const fixedUsdNotionalE8 = input.fixedUsdNotionalE8;
  if (typeof fixedUsdNotionalE8 !== "string" || !POSITIVE_INTEGER_STRING.test(fixedUsdNotionalE8)) {
    throw new TypeError("fixedUsdNotionalE8 must be a positive integer string");
  }

  const horizonMs = positiveSafeInteger(input.horizonMs, "horizonMs");
  const maxExitSchedulingDelayMs = nonNegativeSafeInteger(
    input.maxExitSchedulingDelayMs,
    "maxExitSchedulingDelayMs",
  );
  const maxOraclePriceAgeMs = positiveSafeInteger(input.maxOraclePriceAgeMs, "maxOraclePriceAgeMs");
  const gasMultiplierBps = positiveSafeInteger(input.gasMultiplierBps, "gasMultiplierBps");
  const riskThresholds = jsonObject(input.riskThresholds, "riskThresholds", true);
  const lockerAssumptions = jsonObject(input.lockerAssumptions, "lockerAssumptions", true);
  const minimumSampleSize = positiveSafeInteger(input.minimumSampleSize, "minimumSampleSize");
  const maximumUnresolvedRateBps = basisPoints(input.maximumUnresolvedRateBps, "maximumUnresolvedRateBps");
  if (input.unresolvedAsLossSensitivity !== true) {
    throw new TypeError("unresolvedAsLossSensitivity must be true");
  }
  const confidenceLevel = input.confidenceLevel;
  if (typeof confidenceLevel !== "number" || !Number.isFinite(confidenceLevel) ||
    confidenceLevel <= 0 || confidenceLevel >= 1) {
    throw new TypeError("confidenceLevel must be a finite number greater than 0 and less than 1");
  }
  const bootstrapCount = positiveSafeInteger(input.bootstrapCount, "bootstrapCount");
  const hypothesisFamily = nonEmptyString(input.hypothesisFamily, "hypothesisFamily");
  const alphaSpending = nonEmptyString(input.alphaSpending, "alphaSpending");
  const artifacts = parseArtifacts(input.artifacts);

  if (testWindow.start < frozenAt) {
    throw new RangeError("testWindow.start must be at or after frozenAt");
  }
  if (developmentWindow !== null) {
    const requiredEmbargoMs = horizonMs + maxExitSchedulingDelayMs;
    if (!Number.isSafeInteger(requiredEmbargoMs)) {
      throw new RangeError("horizonMs plus maxExitSchedulingDelayMs exceeds the safe integer range");
    }
    if (developmentWindow.end > testWindow.start - requiredEmbargoMs) {
      throw new RangeError(
        "developmentWindow must end at least horizonMs plus maxExitSchedulingDelayMs before testWindow.start",
      );
    }
  }

  return {
    schemaVersion: 1,
    freezeId,
    frozenAt,
    developmentWindow,
    testWindow,
    policyId,
    policy,
    fixedUsdNotionalE8,
    horizonMs,
    maxExitSchedulingDelayMs,
    maxOraclePriceAgeMs,
    gasMultiplierBps,
    riskThresholds,
    lockerAssumptions,
    minimumSampleSize,
    maximumUnresolvedRateBps,
    unresolvedAsLossSensitivity: true,
    confidenceLevel,
    bootstrapCount,
    hypothesisFamily,
    alphaSpending,
    artifacts,
  };
}

/** Serializes JSON with recursively sorted object keys and no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  return canonicalize(jsonValue(value, "$"));
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

/** Hashes a parsed protocol. Re-parsing prevents non-protocol fields from entering the digest. */
export function confirmatoryFreezeSha256(protocol: ConfirmatoryFreezeProtocol): string {
  return canonicalJsonSha256(parseConfirmatoryFreezeProtocol(protocol));
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Verifies all artifact digests, resolving listed relative paths from baseDirectory. */
export async function verifyFrozenArtifacts(
  protocol: ConfirmatoryFreezeProtocol,
  baseDirectory: string,
): Promise<void> {
  const base = resolve(baseDirectory);
  for (const artifact of protocol.artifacts) {
    const artifactPath = resolve(base, artifact.path);
    const fromBase = relative(base, artifactPath);
    if (fromBase.startsWith("..") || isAbsolute(fromBase)) {
      throw new Error(`Artifact path escapes the freeze directory: ${artifact.path}`);
    }
    const actual = await sha256File(artifactPath);
    if (actual !== artifact.sha256) {
      throw new Error(`Artifact SHA-256 mismatch for ${artifact.path}: expected ${artifact.sha256}, got ${actual}`);
    }
  }
}

/** Reads and verifies a manifest without writing to the manifest or artifact paths. */
export async function verifyConfirmatoryFreeze(manifestPath: string): Promise<VerifiedConfirmatoryFreeze> {
  const absoluteManifestPath = resolve(manifestPath);
  let input: unknown;
  try {
    input = JSON.parse(await readFile(absoluteManifestPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to read confirmatory freeze manifest ${absoluteManifestPath}: ${errorMessage(error)}`);
  }
  const protocol = parseConfirmatoryFreezeProtocol(input);
  await verifyFrozenArtifacts(protocol, dirname(absoluteManifestPath));
  return { protocol, protocolSha256: confirmatoryFreezeSha256(protocol) };
}

export async function runConfirmatoryFreezeCli(args: readonly string[]): Promise<void> {
  if (args.length !== 1 || args[0] === undefined) {
    throw new Error("Usage: confirmatory-freeze <manifest.json>");
  }
  const verified = await verifyConfirmatoryFreeze(args[0]);
  process.stdout.write(`${verified.protocolSha256}\n`);
}

function parseWindow(value: unknown, field: string): ResearchWindow {
  const input = record(value, field);
  exactKeys(input, WINDOW_KEYS, field);
  const start = positiveSafeInteger(input.start, `${field}.start`);
  const end = positiveSafeInteger(input.end, `${field}.end`);
  if (end <= start) throw new RangeError(`${field}.end must be after ${field}.start`);
  return { start, end };
}

function parseArtifacts(value: unknown): FrozenArtifact[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("artifacts must contain at least one input or code artifact");
  }
  const seen = new Set<string>();
  let inputCount = 0;
  let codeCount = 0;
  const artifacts = value.map((candidate, index): FrozenArtifact => {
    const field = `artifacts[${index}]`;
    const input = record(candidate, field);
    exactKeys(input, ARTIFACT_KEYS, field);
    if (input.kind !== "input" && input.kind !== "code") {
      throw new TypeError(`${field}.kind must be input or code`);
    }
    const path = nonEmptyString(input.path, `${field}.path`);
    if (isAbsolute(path)) throw new TypeError(`${field}.path must be relative`);
    const normalizedPath = path.replaceAll("\\", "/");
    if (normalizedPath.split("/").includes("..")) {
      throw new TypeError(`${field}.path must not escape the freeze directory`);
    }
    const sha256 = input.sha256;
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw new TypeError(`${field}.sha256 must be a lowercase SHA-256 hex digest`);
    }
    if (seen.has(path)) throw new TypeError(`Duplicate artifact path: ${path}`);
    seen.add(path);
    if (input.kind === "input") inputCount += 1;
    else codeCount += 1;
    return { kind: input.kind, path, sha256 };
  });
  if (inputCount === 0 || codeCount === 0) {
    throw new TypeError("artifacts must include at least one input artifact and one code artifact");
  }
  return artifacts;
}

function exactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  field: string,
): void {
  const allowed = new Set(expected);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw new TypeError(`${field} has unknown field: ${unknown[0]}`);
  const missing = expected.filter((key) => !Object.hasOwn(value, key));
  if (missing.length > 0) throw new TypeError(`${field} is missing required field: ${missing[0]}`);
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${field} must be a plain object`);
  return value as Readonly<Record<string, unknown>>;
}

function jsonObject(value: unknown, field: string, requireNonEmpty: boolean): JsonObject {
  const parsed = jsonValue(value, field);
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new TypeError(`${field} must be a JSON object`);
  }
  if (requireNonEmpty && Object.keys(parsed).length === 0) throw new TypeError(`${field} must not be empty`);
  return parsed;
}

function jsonValue(value: unknown, field: string): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${field} must contain only finite JSON numbers`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => jsonValue(item, `${field}[${index}]`));
  const input = record(value, field);
  return Object.fromEntries(Object.keys(input).map((key) => [key, jsonValue(input[key], `${field}.${key}`)]));
}

function canonicalize(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalize(value[key] as JsonValue)}`).join(",")}}`;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function positiveSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value as number;
}

function nonNegativeSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value as number;
}

function basisPoints(value: unknown, field: string): number {
  const parsed = nonNegativeSafeInteger(value, field);
  if (parsed > 10_000) throw new TypeError(`${field} must be at most 10000 basis points`);
  return parsed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (process.argv[1]?.endsWith("/research/confirmatory-freeze.js")) {
  runConfirmatoryFreezeCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
