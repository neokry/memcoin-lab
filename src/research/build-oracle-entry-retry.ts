import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  ORACLE_STATUSES,
  parseOracleManifest,
  type OracleCase,
  type OracleManifest,
  type OracleStatus,
} from "../oracle/types.js";

type MatchedRole = "selected" | "skipped_control";

interface MatchedAttribution {
  readonly pairId: string;
  readonly role: MatchedRole;
  readonly controlOrdinal: number | null;
}

export interface BuildOracleEntryRetryInput {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly matchedAttributionPath: string;
  readonly outputPath?: string;
}

export interface BuiltOracleEntryRetry {
  readonly manifest: OracleManifest;
  readonly retryPairIds: readonly string[];
}

/**
 * Builds a deterministic, pair-preserving retry subset. This only reads and
 * validates existing artifacts; it performs no RPC or transaction operation.
 */
export function buildOracleEntryRetry(
  input: BuildOracleEntryRetryInput,
): BuiltOracleEntryRetry {
  const entryManifestPath = resolve(input.entryManifestPath);
  const entryReportPath = resolve(input.entryReportPath);
  const matchedAttributionPath = resolve(input.matchedAttributionPath);
  const sourcePaths = [entryManifestPath, entryReportPath, matchedAttributionPath];
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  if (outputPath !== undefined && sourcePaths.some((source) => pathsReferToSameFile(source, outputPath))) {
    throw new Error("Oracle entry retry output may not overwrite a source artifact");
  }

  const sourceIdentities = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const manifest = parseOracleManifest(readJson(entryManifestPath, "entry manifest"));
  const report = parseEntryReport(readJson(entryReportPath, "entry report"), manifest);
  const attribution = parseMatchedAttribution(
    readJson(matchedAttributionPath, "matched attribution"),
    manifest,
  );

  const statusByCaseId = new Map(report.map((result) => [result.caseId, result.status]));
  const pairNeedsRetry = new Map<string, boolean>();
  for (const candidate of manifest.cases) {
    const pairId = attribution.get(candidate.caseId)!.pairId;
    const incomplete = statusByCaseId.get(candidate.caseId) !== "complete";
    pairNeedsRetry.set(pairId, (pairNeedsRetry.get(pairId) ?? false) || incomplete);
  }
  const retryPairIds = [...pairNeedsRetry]
    .filter(([, retry]) => retry)
    .map(([pairId]) => pairId)
    .sort((left, right) => left.localeCompare(right));
  const retryPairSet = new Set(retryPairIds);
  const retryManifest = parseOracleManifest({
    ...manifest,
    cases: manifest.cases.filter((candidate) => retryPairSet.has(attribution.get(candidate.caseId)!.pairId)),
  }, { allowEmpty: true });

  for (const source of sourcePaths) {
    if (statIdentity(source) !== sourceIdentities.get(source)) {
      throw new Error(`Source artifact changed while building oracle entry retry: ${source}`);
    }
  }
  if (outputPath !== undefined) writeJsonAtomic(outputPath, retryManifest);
  return { manifest: retryManifest, retryPairIds };
}

function parseEntryReport(
  value: unknown,
  manifest: OracleManifest,
): readonly { readonly caseId: string; readonly status: OracleStatus }[] {
  const root = record(value, "entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error("Entry report schema mismatch");
  }
  safePositiveInteger(root.generatedAt, "entryReport.generatedAt");
  const expectedDigest = manifestCasesSha256(manifest.cases);
  if (root.sourceManifestSha256 !== expectedDigest) {
    throw new Error("Entry report does not exactly match the entry manifest digest");
  }
  if (!Array.isArray(root.results)) throw new TypeError("entryReport.results must be an array");
  const expectedCases = new Map(manifest.cases.map((candidate) => [candidate.caseId, candidate]));
  const seen = new Set<string>();
  return root.results.map((raw, index) => {
    const result = record(raw, `entryReport.results[${index}]`);
    const resultInput = record(result.input, `entryReport.results[${index}].input`);
    const caseId = nonEmptyString(resultInput.caseId, `entryReport.results[${index}].input.caseId`);
    if (seen.has(caseId)) throw new Error(`Duplicate entry report caseId: ${caseId}`);
    seen.add(caseId);
    const expected = expectedCases.get(caseId);
    if (expected === undefined) throw new Error(`Entry report contains unknown caseId: ${caseId}`);
    if (JSON.stringify(result.input) !== JSON.stringify(expected)) {
      throw new Error(`Entry report input differs from the entry manifest for ${caseId}`);
    }
    if (typeof result.status !== "string" || !ORACLE_STATUSES.includes(result.status as OracleStatus)) {
      throw new TypeError(`entryReport.results[${index}].status is invalid`);
    }
    return { caseId, status: result.status as OracleStatus };
  });
}

function parseMatchedAttribution(
  value: unknown,
  manifest: OracleManifest,
): ReadonlyMap<string, MatchedAttribution> {
  const root = record(value, "matched attribution");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error("Matched attribution schema mismatch");
  }
  if (root.generatedAt !== manifest.generatedAt) {
    throw new Error("Entry manifest and matched attribution generatedAt mismatch");
  }
  const rawCases = record(root.cases, "matchedAttribution.cases");
  const manifestIds = new Set(manifest.cases.map((candidate) => candidate.caseId));
  const attributionIds = Object.keys(rawCases);
  if (attributionIds.length !== manifestIds.size || attributionIds.some((caseId) => !manifestIds.has(caseId))) {
    throw new Error("Entry manifest and matched attribution must have identical case sets");
  }

  const parsed = new Map<string, MatchedAttribution>();
  const pairs = new Map<string, Array<{ readonly caseId: string; readonly attribution: MatchedAttribution }>>();
  for (const candidate of manifest.cases) {
    const row = record(rawCases[candidate.caseId], `matchedAttribution.cases.${candidate.caseId}`);
    const pairId = nonEmptyString(row.pairId, `${candidate.caseId}.pairId`);
    if (row.role !== "selected" && row.role !== "skipped_control") {
      throw new TypeError(`${candidate.caseId}.role is invalid`);
    }
    const role = row.role;
    if ((role === "selected" && row.controlOrdinal !== null)
      || (role === "skipped_control"
        && (!Number.isSafeInteger(row.controlOrdinal) || (row.controlOrdinal as number) <= 0))) {
      throw new TypeError(`${candidate.caseId}.controlOrdinal is invalid for role ${role}`);
    }
    const attribution: MatchedAttribution = {
      pairId,
      role,
      controlOrdinal: row.controlOrdinal as number | null,
    };
    parsed.set(candidate.caseId, attribution);
    const members = pairs.get(pairId) ?? [];
    members.push({ caseId: candidate.caseId, attribution });
    pairs.set(pairId, members);
  }

  for (const [pairId, members] of pairs) {
    const selected = members.filter((member) => member.attribution.role === "selected");
    const controls = members.filter((member) => member.attribution.role === "skipped_control");
    if (members.length !== 2 || selected.length !== 1 || controls.length !== 1) {
      throw new Error(`Matched pair ${pairId} must contain exactly one selected case and one control case`);
    }
  }
  return parsed;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function safePositiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value as number;
}

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`);
  }
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino)
    || realpathSync(left) === realpathSync(right);
}

export function main(): void {
  const [entryManifestPath, entryReportPath, matchedAttributionPath, outputPath] = process.argv.slice(2);
  if (entryManifestPath === undefined || entryReportPath === undefined
    || matchedAttributionPath === undefined || outputPath === undefined) {
    throw new Error("Usage: build-oracle-entry-retry <entry-manifest> <entry-report> <matched-attribution> <output-manifest>");
  }
  const result = buildOracleEntryRetry({
    entryManifestPath,
    entryReportPath,
    matchedAttributionPath,
    outputPath,
  });
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    retryPairs: result.retryPairIds.length,
    retryCases: result.manifest.cases.length,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
