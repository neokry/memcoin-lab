import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { manifestCasesSha256 } from "./checkpoint.js";
import {
  ORACLE_EXIT_STATUSES,
  parseOracleExitManifest,
  type OracleExitCase,
  type OracleExitManifest,
  type OracleExitReport,
  type OracleExitResult,
  type OracleExitStatus,
} from "./types.js";

export function mergeExitArtifacts(parts: readonly {
  readonly manifest: OracleExitManifest;
  readonly report: OracleExitReport;
}[]): { readonly manifest: OracleExitManifest; readonly report: OracleExitReport } {
  if (parts.length === 0) throw new Error("At least one exit artifact pair is required");
  const cases: OracleExitCase[] = [];
  const results: OracleExitResult[] = [];
  const caseIds = new Set<string>();
  for (const [index, part] of parts.entries()) {
    const digest = manifestCasesSha256(part.manifest.cases);
    if (part.report.sourceManifestSha256 !== digest) throw new Error(`Exit report ${index} does not match its manifest`);
    const expected = new Map(part.manifest.cases.map((candidate) => [candidate.caseId, candidate]));
    for (const candidate of part.manifest.cases) {
      if (caseIds.has(candidate.caseId)) throw new Error(`Duplicate merged exit case ${candidate.caseId}`);
      caseIds.add(candidate.caseId);
      cases.push(candidate);
    }
    for (const result of part.report.results) {
      const candidate = expected.get(result.input.caseId);
      if (candidate === undefined || JSON.stringify(candidate) !== JSON.stringify(result.input)) {
        throw new Error(`Exit report ${index} contains an unknown or changed result ${result.input.caseId}`);
      }
      results.push(result);
    }
  }
  const manifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: Date.now(), cases };
  const summary = Object.fromEntries(ORACLE_EXIT_STATUSES.map((status) => [status, 0])) as Record<OracleExitStatus, number>;
  for (const result of results) summary[result.status] += 1;
  return {
    manifest,
    report: {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: manifest.generatedAt,
      sourceManifestSha256: manifestCasesSha256(cases),
      methodology: "Lossless merge of independently digest-verified exact exit replay tranches",
      results,
      summary,
    },
  };
}

export function main(): void {
  const outputManifestPath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-usd25-exits-exact-merged.json");
  const outputReportPath = resolve(process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-exit-report-exact-merged.json");
  const inputs = process.argv.slice(4);
  if (inputs.length < 2 || inputs.length % 2 !== 0) throw new Error("Provide one or more manifest/report path pairs");
  const parts = [];
  for (let index = 0; index < inputs.length; index += 2) {
    const manifest = parseOracleExitManifest(JSON.parse(readFileSync(resolve(inputs[index]!), "utf8")) as unknown);
    const report = JSON.parse(readFileSync(resolve(inputs[index + 1]!), "utf8")) as OracleExitReport;
    parts.push({ manifest, report });
  }
  const merged = mergeExitArtifacts(parts);
  writeJsonAtomic(outputManifestPath, merged.manifest);
  writeJsonAtomic(outputReportPath, merged.report);
  console.log(JSON.stringify({ outputManifestPath, outputReportPath, cases: merged.manifest.cases.length, summary: merged.report.summary }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/merge-exit-artifacts.js")) main();
