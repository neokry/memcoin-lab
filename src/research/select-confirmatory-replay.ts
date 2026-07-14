import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getAddress } from "viem";
import { CHAIN_ID } from "../constants.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import { parseOracleManifest, type OracleManifest } from "../oracle/types.js";
import { parseRiskAssessmentManifest } from "../risk/report.js";
import {
  canonicalJson,
  canonicalJsonSha256,
  verifyConfirmatoryFreeze,
  type VerifiedConfirmatoryFreeze,
} from "./confirmatory-freeze.js";

type RiskStatus = "pass" | "veto" | "unknown";

interface RiskIdentity {
  readonly caseId: string;
  readonly ammVersion: "v2" | "v3";
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly decisionBlock: number;
}

interface RiskDisposition extends RiskIdentity {
  readonly holders: RiskStatus;
  readonly liquidity: RiskStatus;
}

export interface ConfirmatoryReplaySelection {
  readonly oracleManifest: OracleManifest;
  readonly report: {
    readonly schemaVersion: 1;
    readonly chainId: typeof CHAIN_ID;
    readonly generatedAt: number;
    readonly protocolSha256: string;
    readonly sourceOracleCasesSha256: string;
    readonly riskManifestSha256: string;
    readonly riskReportSha256: string;
    readonly selectedOracleCasesSha256: string;
    readonly totalCases: number;
    readonly selectedCases: number;
    readonly vetoedCases: number;
    readonly dispositions: readonly {
      readonly caseId: string;
      readonly holders: RiskStatus;
      readonly liquidity: RiskStatus;
      readonly selected: boolean;
    }[];
    readonly methodology: string;
  };
}

export function selectConfirmatoryReplay(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly oracleManifest: unknown;
  readonly riskManifest: unknown;
  readonly riskReport: unknown;
}): ConfirmatoryReplaySelection {
  const oracle = parseOracleManifest(input.oracleManifest);
  if (oracle.generatedAt !== input.freeze.protocol.frozenAt) {
    throw new Error("Oracle manifest generatedAt does not match frozenAt");
  }
  const riskRoot = record(input.riskManifest, "Risk manifest");
  validateRiskManifestRoot(riskRoot, input.freeze);
  const parsedRisk = parseRiskAssessmentManifest(input.riskManifest);
  const riskRows = array(riskRoot.cases, "Risk manifest.cases");
  if (parsedRisk.cases.length !== riskRows.length) throw new Error("Risk manifest parser coverage mismatch");

  const manifestById = uniqueMap(riskRows.map((value, index) => {
    const row = record(value, `Risk manifest.cases[${index}]`);
    const parsed = parsedRisk.cases[index]!;
    const candidateKey = string(row.candidateKey, `Risk manifest.cases[${index}].candidateKey`);
    if (candidateKey !== parsed.caseId) throw new Error(`${parsed.caseId}: candidateKey does not match caseId`);
    if (row.protocolSha256 !== input.freeze.protocolSha256) {
      throw new Error(`${parsed.caseId}: risk manifest protocol hash mismatch`);
    }
    return identity(parsed);
  }), "Risk manifest");

  const reportRoot = record(input.riskReport, "Risk report");
  if (reportRoot.schemaVersion !== 1) throw new TypeError("Risk report.schemaVersion must be 1");
  const reportRows = array(reportRoot.assessments, "Risk report.assessments");
  const reportById = uniqueMap(reportRows.map((value, index) => parseDisposition(value, index)), "Risk report");
  assertExactCoverage([...manifestById.keys()], [...reportById.keys()], "Risk manifest and report");
  assertExactCoverage(oracle.cases.map((row) => row.caseId), [...manifestById.keys()], "Oracle and risk manifests");

  const dispositions = oracle.cases.map((candidate) => {
    const manifest = manifestById.get(candidate.caseId)!;
    const report = reportById.get(candidate.caseId)!;
    validateIdentity(candidate.caseId, candidate, manifest, "risk manifest");
    validateIdentity(candidate.caseId, candidate, report, "risk report");
    return {
      caseId: candidate.caseId,
      holders: report.holders,
      liquidity: report.liquidity,
      selected: report.holders === "pass" && report.liquidity === "pass",
    } as const;
  });
  const cases = oracle.cases.filter((_candidate, index) => dispositions[index]!.selected);
  const selectedManifest: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.freeze.protocol.frozenAt,
    cases,
  };
  return {
    oracleManifest: selectedManifest,
    report: {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: input.freeze.protocol.frozenAt,
      protocolSha256: input.freeze.protocolSha256,
      sourceOracleCasesSha256: manifestCasesSha256(oracle.cases),
      riskManifestSha256: canonicalJsonSha256(input.riskManifest),
      riskReportSha256: canonicalJsonSha256(input.riskReport),
      selectedOracleCasesSha256: manifestCasesSha256(cases),
      totalCases: oracle.cases.length,
      selectedCases: cases.length,
      vetoedCases: oracle.cases.length - cases.length,
      dispositions,
      methodology: "exact identity and coverage join; replay only when holder and liquidity assessments both pass; veto and unknown rows remain in the confirmatory denominator",
    },
  };
}

export async function runSelectConfirmatoryReplayCli(args: readonly string[]): Promise<void> {
  if (args.length !== 6) {
    throw new Error(
      "Usage: select-confirmatory-replay <freeze.json> <oracle-manifest.json> <risk-manifest.json> " +
      "<risk-report.json> <selected-oracle-manifest.json> <selection-report.json>",
    );
  }
  const paths = args.map((value) => resolve(value));
  if (new Set(paths).size !== paths.length) throw new Error("Selector input and output paths must be distinct");
  const freeze = await verifyConfirmatoryFreeze(paths[0]!);
  const protectedPaths = new Set([
    paths[0]!,
    ...freeze.protocol.artifacts.map((artifact) => resolve(dirname(paths[0]!), artifact.path)),
    paths[1]!, paths[2]!, paths[3]!,
  ]);
  if (protectedPaths.has(paths[4]!) || protectedPaths.has(paths[5]!)) {
    throw new Error("Selector outputs may not overwrite frozen or source artifacts");
  }
  const [oracleManifest, riskManifest, riskReport] = await Promise.all([
    readJson(paths[1]!, "oracle manifest"),
    readJson(paths[2]!, "risk manifest"),
    readJson(paths[3]!, "risk report"),
  ]);
  const selected = selectConfirmatoryReplay({ freeze, oracleManifest, riskManifest, riskReport });
  await writeArtifactsAtomic([
    { path: paths[4]!, value: selected.oracleManifest },
    { path: paths[5]!, value: selected.report },
  ]);
  process.stdout.write(`${JSON.stringify({
    protocolSha256: freeze.protocolSha256,
    totalCases: selected.report.totalCases,
    selectedCases: selected.report.selectedCases,
    vetoedCases: selected.report.vetoedCases,
    oracleOutputPath: paths[4],
    reportOutputPath: paths[5],
  })}\n`);
}

function validateRiskManifestRoot(
  root: Readonly<Record<string, unknown>>,
  freeze: VerifiedConfirmatoryFreeze,
): void {
  if (root.schemaVersion !== 1) throw new TypeError("Risk manifest.schemaVersion must be 1");
  if (root.chainId !== CHAIN_ID) throw new TypeError(`Risk manifest.chainId must be ${CHAIN_ID}`);
  if (root.generatedAt !== freeze.protocol.frozenAt) throw new Error("Risk manifest generatedAt does not match frozenAt");
  if (root.protocolSha256 !== freeze.protocolSha256) throw new Error("Risk manifest protocol hash mismatch");
  if (canonicalJson(root.frozenRiskThresholds) !== canonicalJson(freeze.protocol.riskThresholds) ||
      canonicalJson(root.thresholds) !== canonicalJson(freeze.protocol.riskThresholds)) {
    throw new Error("Risk manifest thresholds do not exactly match the freeze");
  }
  if (canonicalJson(root.lockerAssumptions) !== canonicalJson(freeze.protocol.lockerAssumptions)) {
    throw new Error("Risk manifest locker assumptions do not exactly match the freeze");
  }
}

function parseDisposition(value: unknown, index: number): RiskDisposition {
  const field = `Risk report.assessments[${index}]`;
  const row = record(value, field);
  if (row.ammVersion !== "v2" && row.ammVersion !== "v3") throw new TypeError(`${field}.ammVersion is invalid`);
  return {
    caseId: string(row.caseId, `${field}.caseId`),
    ammVersion: row.ammVersion,
    tokenAddress: getAddress(string(row.tokenAddress, `${field}.tokenAddress`)),
    poolAddress: getAddress(string(row.poolAddress, `${field}.poolAddress`)),
    decisionBlock: integer(row.decisionBlock, `${field}.decisionBlock`),
    holders: status(record(row.holders, `${field}.holders`).status, `${field}.holders.status`),
    liquidity: status(record(row.liquidity, `${field}.liquidity`).status, `${field}.liquidity.status`),
  };
}

function identity(value: {
  readonly caseId: string;
  readonly ammVersion: "v2" | "v3";
  readonly tokenAddress: string;
  readonly poolAddress: string;
  readonly decisionBlock: number;
}): RiskIdentity {
  return { ...value };
}

function validateIdentity(
  caseId: string,
  oracle: OracleManifest["cases"][number],
  risk: RiskIdentity,
  source: string,
): void {
  if (risk.caseId !== caseId || risk.ammVersion !== oracle.ammVersion ||
      risk.tokenAddress.toLowerCase() !== oracle.tokenAddress.toLowerCase() ||
      risk.poolAddress.toLowerCase() !== oracle.poolAddress.toLowerCase() ||
      risk.decisionBlock !== oracle.blockNumber) {
    throw new Error(`${caseId}: ${source} identity mismatch`);
  }
}

function uniqueMap<T extends { readonly caseId: string }>(values: readonly T[], field: string): Map<string, T> {
  const output = new Map<string, T>();
  for (const value of values) {
    if (output.has(value.caseId)) throw new Error(`${field} contains duplicate caseId ${value.caseId}`);
    output.set(value.caseId, value);
  }
  return output;
}

function assertExactCoverage(left: readonly string[], right: readonly string[], field: string): void {
  const a = [...left].sort();
  const b = [...right].sort();
  if (a.length !== b.length || a.some((value, index) => value !== b[index])) {
    throw new Error(`${field} do not have exact case coverage`);
  }
}

function status(value: unknown, field: string): RiskStatus {
  if (value !== "pass" && value !== "veto" && value !== "unknown") {
    throw new TypeError(`${field} must be pass, veto, or unknown`);
  }
  return value;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  return value;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function integer(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a nonnegative safe integer`);
  }
  return value;
}

async function readJson(path: string, field: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to read ${field} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeArtifactsAtomic(
  artifacts: readonly { readonly path: string; readonly value: unknown }[],
): Promise<void> {
  const { mkdir, open, rename, rm } = await import("node:fs/promises");
  const staged: Array<{ readonly path: string; readonly temporaryPath: string }> = [];
  try {
    for (const artifact of artifacts) {
      await mkdir(dirname(artifact.path), { recursive: true });
      const temporaryPath = resolve(dirname(artifact.path), `.${randomUUID()}.confirmatory-selection.tmp`);
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(artifact.value, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      staged.push({ path: artifact.path, temporaryPath });
    }
    for (const artifact of staged) await rename(artifact.temporaryPath, artifact.path);
  } catch (error) {
    await Promise.all(staged.map((artifact) => rm(artifact.temporaryPath, { force: true }).catch(() => undefined)));
    throw error;
  }
}

if (process.argv[1]?.endsWith("/research/select-confirmatory-replay.js")) {
  await runSelectConfirmatoryReplayCli(process.argv.slice(2));
}
