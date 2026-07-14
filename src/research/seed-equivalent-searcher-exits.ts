import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  ORACLE_EXIT_STATUSES,
  parseOracleExitManifest,
  type OracleExitCase,
  type OracleExitManifest,
  type OracleExitReport,
  type OracleExitResult,
  type OracleExitStatus,
} from "../oracle/types.js";

export interface EquivalentExitSourceValue {
  readonly manifestValue: unknown;
  readonly reportValue: unknown;
  readonly reportSha256: string;
}

export interface SeedEquivalentSearcherExitValuesInput {
  readonly targetManifestValue: unknown;
  readonly existingTargetReportValue?: unknown;
  readonly existingTargetReportSha256?: string;
  readonly sources: readonly EquivalentExitSourceValue[];
  readonly generatedAt?: number;
}

export interface EquivalentExitMapping {
  readonly sourceReportSha256: string;
  readonly sourceCaseId: string;
  readonly targetCaseId: string;
}

export interface ExistingEquivalentDivergence {
  readonly targetCaseId: string;
  readonly sourceCaseId: string;
  readonly sourceReportSha256: string;
  readonly differingTopLevelFields: readonly string[];
}

export interface SeedEquivalentSearcherExitValuesResult {
  readonly report: OracleExitReport;
  readonly mappings: readonly EquivalentExitMapping[];
  readonly existingEquivalentDivergences: readonly ExistingEquivalentDivergence[];
}

export interface SeedEquivalentSearcherExitsInput {
  readonly targetManifestPath: string;
  readonly existingTargetReportPath?: string;
  readonly sources: readonly {
    readonly manifestPath: string;
    readonly reportPath: string;
  }[];
  readonly outputPath: string;
}

interface ParsedReport {
  readonly results: ReadonlyMap<string, OracleExitResult>;
}

interface SourceCompleteResult {
  readonly result: OracleExitResult;
  readonly reportSha256: string;
}

interface SourceSnapshot {
  readonly path: string;
  readonly identity: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

/**
 * Seeds missing target results from strictly equivalent, already-complete exit
 * cases. This is a pure local transformation and performs no RPC work.
 */
export function seedEquivalentSearcherExitValues(
  input: SeedEquivalentSearcherExitValuesInput,
): SeedEquivalentSearcherExitValuesResult {
  if (input.sources.length === 0) throw new Error("At least one source manifest/report pair is required");
  const targetManifest = parseOracleExitManifest(input.targetManifestValue, { allowEmpty: true });
  const targetDigest = manifestCasesSha256(targetManifest.cases);
  const existing = input.existingTargetReportValue === undefined
    ? { results: new Map<string, OracleExitResult>() }
    : parseExitReport(input.existingTargetReportValue, targetManifest, "existing target report");
  if (input.existingTargetReportSha256 !== undefined) assertSha256(input.existingTargetReportSha256, "existingTargetReportSha256");

  const completeByEquivalence = new Map<string, SourceCompleteResult[]>();
  for (const [sourceIndex, source] of input.sources.entries()) {
    assertSha256(source.reportSha256, `sources[${sourceIndex}].reportSha256`);
    const manifest = parseOracleExitManifest(source.manifestValue, { allowEmpty: true });
    const report = parseExitReport(source.reportValue, manifest, `source report ${sourceIndex}`);
    for (const candidate of manifest.cases) {
      const result = report.results.get(candidate.caseId);
      if (result?.status !== "complete") continue;
      const key = equivalentCaseKey(candidate);
      const candidates = completeByEquivalence.get(key) ?? [];
      candidates.push({ result, reportSha256: source.reportSha256.toLowerCase() });
      completeByEquivalence.set(key, candidates);
    }
  }

  const results = new Map(existing.results);
  const mappings: EquivalentExitMapping[] = [];
  const existingEquivalentDivergences: ExistingEquivalentDivergence[] = [];
  for (const targetCase of targetManifest.cases) {
    const candidates = completeByEquivalence.get(equivalentCaseKey(targetCase)) ?? [];
    if (candidates.length === 0) continue;
    const transformed = candidates.map((candidate) => ({
      result: { ...candidate.result, input: targetCase },
      reportSha256: candidate.reportSha256,
      sourceCaseId: candidate.result.input.caseId,
    }));
    const existingResult = results.get(targetCase.caseId);
    if (existingResult !== undefined) {
      for (const candidate of transformed) {
        if (isDeepStrictEqual(existingResult, candidate.result)) continue;
        existingEquivalentDivergences.push({
          targetCaseId: targetCase.caseId,
          sourceCaseId: candidate.sourceCaseId,
          sourceReportSha256: candidate.reportSha256,
          differingTopLevelFields: differingTopLevelFields(existingResult, candidate.result),
        });
      }
      continue;
    }
    const first = transformed[0]!;
    for (const candidate of transformed.slice(1)) {
      if (!isDeepStrictEqual(candidate.result, first.result)) {
        throw new Error(`Conflicting complete equivalent results for target case ${targetCase.caseId}`);
      }
    }
    results.set(targetCase.caseId, first.result);
    mappings.push({
      sourceReportSha256: first.reportSha256,
      sourceCaseId: first.sourceCaseId,
      targetCaseId: targetCase.caseId,
    });
  }

  const ordered = targetManifest.cases.flatMap((candidate) => {
    const result = results.get(candidate.caseId);
    return result === undefined ? [] : [result];
  });
  const generatedAt = input.generatedAt ?? Date.now();
  if (!Number.isSafeInteger(generatedAt) || generatedAt <= 0) {
    throw new TypeError("generatedAt must be a positive safe integer");
  }
  const provenance = {
    transform: "pure_local_strict_oracle_exit_case_equivalence_v1",
    equivalence: "all OracleExitCase fields must be identical except caseId",
    reuse: "only source status=complete results; existing target results preserved",
    ...(input.existingTargetReportSha256 === undefined ? {} : {
      existingTargetReportSha256: input.existingTargetReportSha256.toLowerCase(),
    }),
    sourceReports: [...new Set(input.sources.map((source) => source.reportSha256.toLowerCase()))]
      .sort(),
    mappings,
    existingEquivalentDivergences,
    safety: "read-only local artifact transform; no RPC, transaction, wallet, key, signing, or broadcast operations",
  };
  return {
    report: {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt,
      sourceManifestSha256: targetDigest,
      methodology: JSON.stringify(provenance),
      results: ordered,
      summary: summarize(ordered),
    },
    mappings,
    existingEquivalentDivergences,
  };
}

/** Reads stable artifacts, checks aliases, seeds equivalent results, and writes atomically. */
export function seedEquivalentSearcherExits(
  input: SeedEquivalentSearcherExitsInput,
): SeedEquivalentSearcherExitValuesResult {
  if (input.sources.length === 0) throw new Error("At least one source manifest/report pair is required");
  const targetManifestPath = resolve(input.targetManifestPath);
  const outputPath = resolve(input.outputPath);
  const sourcePaths = [
    targetManifestPath,
    ...(input.existingTargetReportPath === undefined ? [] : [resolve(input.existingTargetReportPath)]),
    ...input.sources.flatMap((source) => [resolve(source.manifestPath), resolve(source.reportPath)]),
  ];
  assertOutputDoesNotAliasSources(sourcePaths, outputPath);
  const snapshots = new Map(sourcePaths.map((path) => [path, readStableSnapshot(path)]));
  const targetManifest = parseJson(snapshots.get(targetManifestPath)!.bytes, "target manifest");
  const existingPath = input.existingTargetReportPath === undefined
    ? undefined
    : resolve(input.existingTargetReportPath);
  const result = seedEquivalentSearcherExitValues({
    targetManifestValue: targetManifest,
    ...(existingPath === undefined ? {} : {
      existingTargetReportValue: parseJson(snapshots.get(existingPath)!.bytes, "existing target report"),
      existingTargetReportSha256: snapshots.get(existingPath)!.sha256,
    }),
    sources: input.sources.map((source) => {
      const manifestPath = resolve(source.manifestPath);
      const reportPath = resolve(source.reportPath);
      return {
        manifestValue: parseJson(snapshots.get(manifestPath)!.bytes, `source manifest ${manifestPath}`),
        reportValue: parseJson(snapshots.get(reportPath)!.bytes, `source report ${reportPath}`),
        reportSha256: snapshots.get(reportPath)!.sha256,
      };
    }),
  });
  for (const snapshot of snapshots.values()) assertSnapshotUnchanged(snapshot);
  assertOutputDoesNotAliasSources(sourcePaths, outputPath);
  writeJsonAtomic(outputPath, result.report);
  return result;
}

function parseExitReport(value: unknown, manifest: OracleExitManifest, label: string): ParsedReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const report = value as Partial<OracleExitReport>;
  const expectedDigest = manifestCasesSha256(manifest.cases);
  if (report.schemaVersion !== 1 || report.chainId !== CHAIN_ID
    || report.sourceManifestSha256 !== expectedDigest) {
    throw new Error(`${label} digest, schema, or chain does not match its manifest`);
  }
  if (!Number.isSafeInteger(report.generatedAt) || (report.generatedAt ?? 0) <= 0
    || typeof report.methodology !== "string" || report.methodology.length === 0
    || !Array.isArray(report.results)) {
    throw new TypeError(`${label} has an invalid report envelope`);
  }
  const expected = new Map(manifest.cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleExitResult>();
  for (const [index, value] of report.results.entries()) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError(`${label} result ${index} must be an object`);
    }
    const result = value as OracleExitResult;
    const caseId = result.input?.caseId;
    const candidate = caseId === undefined ? undefined : expected.get(caseId);
    if (candidate === undefined || JSON.stringify(result.input) !== JSON.stringify(candidate)) {
      throw new Error(`${label} result ${index} embedded input does not exactly match its manifest case`);
    }
    if (!ORACLE_EXIT_STATUSES.includes(result.status)) {
      throw new Error(`${label} result ${caseId} has invalid status`);
    }
    if (results.has(caseId)) throw new Error(`${label} contains duplicate result ${caseId}`);
    results.set(caseId, result);
  }
  return { results };
}

function equivalentCaseKey(candidate: OracleExitCase): string {
  const { caseId: _caseId, ...identity } = candidate;
  return JSON.stringify(identity);
}

function differingTopLevelFields(
  left: OracleExitResult,
  right: OracleExitResult,
): string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((field) => !isDeepStrictEqual(
      (left as unknown as Record<string, unknown>)[field],
      (right as unknown as Record<string, unknown>)[field],
    ))
    .sort();
}

function summarize(results: readonly OracleExitResult[]): Record<OracleExitStatus, number> {
  const summary = Object.fromEntries(
    ORACLE_EXIT_STATUSES.map((status) => [status, 0]),
  ) as Record<OracleExitStatus, number>;
  for (const result of results) summary[result.status] += 1;
  return summary;
}

function assertSha256(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/iu.test(value)) throw new TypeError(`${field} must be a SHA-256 hex digest`);
}

function readStableSnapshot(path: string): SourceSnapshot {
  const before = statIdentity(path);
  const bytes = readFileSync(path);
  const after = statIdentity(path);
  if (before !== after) throw new Error(`Source artifact changed while reading: ${path}`);
  return {
    path,
    identity: after,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function assertSnapshotUnchanged(snapshot: SourceSnapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity
    || !readFileSync(snapshot.path).equals(snapshot.bytes)) {
    throw new Error(`Source artifact changed while seeding equivalent exits: ${snapshot.path}`);
  }
}

function assertOutputDoesNotAliasSources(sourcePaths: readonly string[], outputPath: string): void {
  for (const sourcePath of sourcePaths) {
    for (const candidate of [outputPath, `${outputPath}.tmp`]) {
      if (sameFile(sourcePath, candidate)) {
        throw new Error("Output target report may not overwrite or alias a source artifact");
      }
    }
  }
}

function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return realpathSync(left) === realpathSync(right)
    || (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function parseJson(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function main(): void {
  const [targetManifestPath, sourceManifestPath, sourceReportPath, outputPath, existingTargetReportPath, ...extra] = process.argv.slice(2);
  if (targetManifestPath === undefined || sourceManifestPath === undefined
    || sourceReportPath === undefined || outputPath === undefined || extra.length > 0) {
    throw new Error("Usage: seed-equivalent-searcher-exits <target-manifest> <source-manifest> <source-report> <output-report> [existing-target-report]");
  }
  const result = seedEquivalentSearcherExits({
    targetManifestPath,
    ...(existingTargetReportPath === undefined ? {} : { existingTargetReportPath }),
    sources: [{ manifestPath: sourceManifestPath, reportPath: sourceReportPath }],
    outputPath,
  });
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    results: result.report.results.length,
    seeded: result.mappings.length,
    existingEquivalentDivergences: result.existingEquivalentDivergences.length,
    summary: result.report.summary,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
