import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

interface IdentifiedCase {
  readonly caseId: string;
}

interface CaseResult<C extends IdentifiedCase> {
  readonly input: C;
}

export function manifestCasesSha256(cases: readonly IdentifiedCase[]): string {
  return createHash("sha256").update(JSON.stringify(cases)).digest("hex");
}

export function loadOracleCheckpoint<C extends IdentifiedCase, R extends CaseResult<C>>(input: {
  readonly path: string;
  readonly cases: readonly C[];
  readonly sourceManifestSha256: string;
}): Map<string, R> {
  if (!existsSync(input.path)) return new Map();
  const value = JSON.parse(readFileSync(input.path, "utf8")) as {
    readonly sourceManifestSha256?: unknown;
    readonly results?: unknown;
  };
  if (value.sourceManifestSha256 !== input.sourceManifestSha256) {
    throw new Error(`Oracle checkpoint ${input.path} belongs to a different manifest`);
  }
  if (!Array.isArray(value.results)) throw new Error(`Oracle checkpoint ${input.path} has no results array`);
  const cases = new Map(input.cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, R>();
  for (const [index, raw] of value.results.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Checkpoint result ${index} must be an object`);
    const result = raw as R;
    const expected = cases.get(result.input?.caseId);
    if (expected === undefined) throw new Error(`Checkpoint result ${index} has an unknown caseId`);
    if (JSON.stringify(result.input) !== JSON.stringify(expected)) {
      throw new Error(`Checkpoint result ${result.input.caseId} input differs from the manifest`);
    }
    if (results.has(result.input.caseId)) throw new Error(`Checkpoint contains duplicate result ${result.input.caseId}`);
    results.set(result.input.caseId, result);
  }
  return results;
}

export function resultsInManifestOrder<C extends IdentifiedCase, R extends CaseResult<C>>(
  cases: readonly C[],
  results: ReadonlyMap<string, R>,
): R[] {
  return cases.flatMap((candidate) => {
    const result = results.get(candidate.caseId);
    return result === undefined ? [] : [result];
  });
}
