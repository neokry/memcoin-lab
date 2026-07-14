import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  ORACLE_STATUSES,
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitManifest,
  type OracleStatus,
} from "../oracle/types.js";

const EXPECTED_CASES = 192;
const MAXIMUM_ROUND_TRIP_LOSS_BPS = 300;
const EXIT_DELAY_BLOCKS = 150;
const SHA256 = /^[0-9a-f]{64}$/u;
const MEASUREMENT_FAILURES = new Set<OracleStatus>([
  "unsupported_quote_funding",
  "invalid_deployment",
  "setup_failed",
]);

type Role = "signal" | "same_epoch_rank_two_control";
type Eligibility = "eligible" | "causal_no_trade" | "measurement_failure";

interface Snapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface AttributionCase {
  readonly pairId: string;
  readonly role: Role;
  readonly decisionBlock: number;
  readonly entryBlock: number;
  readonly exitBlock: number;
}

interface ExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: number | null;
}

interface ImplementationFreeze {
  readonly builderSourcePath: string;
  readonly builderSourceSha256: string;
  readonly entryManifestSha256: string;
  readonly attributionSha256: string;
  readonly exitPlanSha256: string;
  readonly policySha256: string;
  readonly expectedCases: number;
}

export interface DirectionalEligibilityCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly entryStatus: OracleStatus;
  readonly eligibility: Eligibility;
  readonly reason: "complete_roundtrip_loss_lte_300_bps" | "roundtrip_loss_gt_300_bps" | "market_interaction_failed" | "measurement_or_infrastructure_failure";
  readonly roundTripLossBps: number | null;
  readonly tokenReceivedRaw: string | null;
  readonly exitCaseId: string | null;
}

export interface DirectionalEligibilityReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly sources: {
    readonly entryManifestPath: string;
    readonly entryManifestSha256: string;
    readonly entryResultPath: string;
    readonly entryResultSha256: string;
    readonly attributionPath: string;
    readonly attributionSha256: string;
    readonly exitPlanPath: string;
    readonly exitPlanSha256: string;
    readonly exactPolicyPath: string;
    readonly exactPolicySha256: string;
    readonly implementationFreezePath: string;
    readonly implementationFreezeSha256: string;
    readonly builderSourcePath: string;
    readonly builderSourceSha256: string;
  };
  readonly policy: {
    readonly maximumRoundTripLossBps: typeof MAXIMUM_ROUND_TRIP_LOSS_BPS;
    readonly independentMemberEligibility: true;
    readonly pairedInferenceRequiresBothEligible: true;
  };
  readonly summary: {
    readonly sourceCases: number;
    readonly eligibleCases: number;
    readonly eligibleSignals: number;
    readonly eligibleControls: number;
    readonly causalNoTradeCases: number;
    readonly measurementFailureCases: number;
    readonly fullyEligiblePairs: number;
    readonly partiallyEligiblePairs: number;
    readonly noEligibleMemberPairs: number;
  };
  readonly cases: readonly DirectionalEligibilityCase[];
}

export interface BuildDirectionalRegimeExitsInput {
  readonly entryManifestPath: string;
  readonly entryResultPath: string;
  readonly attributionPath: string;
  readonly exitPlanPath: string;
  readonly exactPolicyPath: string;
  readonly implementationFreezePath: string;
  readonly exitManifestOutputPath: string;
  readonly eligibilityReportOutputPath: string;
}

export function buildDirectionalRegimeExits(input: BuildDirectionalRegimeExitsInput): {
  readonly exitManifest: OracleExitManifest;
  readonly eligibilityReport: DirectionalEligibilityReport;
} {
  const paths = resolvePaths(input);
  const snapshots = {
    entryManifest: snapshot(paths.entryManifestPath, "entry manifest"),
    entryResult: snapshot(paths.entryResultPath, "entry result"),
    attribution: snapshot(paths.attributionPath, "entry attribution"),
    exitPlan: snapshot(paths.exitPlanPath, "exit plan"),
    policy: snapshot(paths.exactPolicyPath, "exact policy"),
    freeze: snapshot(paths.implementationFreezePath, "exit implementation freeze"),
  };
  const sourcePaths = Object.values(snapshots).map((row) => row.path);
  const outputPaths = [paths.exitManifestOutputPath, paths.eligibilityReportOutputPath];
  assertDistinctArtifacts(sourcePaths, outputPaths);
  const freeze = parseFreeze(snapshots.freeze.value);
  validateFreeze(freeze, snapshots, paths);
  validatePolicy(snapshots.policy.value);

  const entryManifest = parseOracleManifest(snapshots.entryManifest.value);
  if (entryManifest.cases.length !== EXPECTED_CASES) throw new Error(`Expected ${EXPECTED_CASES} directional entries`);
  const attributions = parseAttributions(snapshots.attribution.value, entryManifest);
  const plans = parseExitPlan(snapshots.exitPlan.value, entryManifest, attributions);
  const results = loadOracleCheckpoint<OracleCase, OracleCaseResult>({
    path: paths.entryResultPath,
    cases: entryManifest.cases,
    sourceManifestSha256: manifestCasesSha256(entryManifest.cases),
  });
  if (results.size !== entryManifest.cases.length) {
    throw new Error(`Directional entry replay is incomplete: ${results.size}/${entryManifest.cases.length}`);
  }

  const eligibilityCases: DirectionalEligibilityCase[] = [];
  const exitCases: OracleExitManifest["cases"][number][] = [];
  for (const entry of entryManifest.cases) {
    const result = results.get(entry.caseId)!;
    validateResult(result, entry);
    const attribution = attributions.get(entry.caseId)!;
    const plan = plans.get(entry.caseId)!;
    const eligibility = classify(result);
    const eligible = eligibility.eligibility === "eligible";
    if (eligible) {
      exitCases.push({
        caseId: plan.caseId,
        ammVersion: entry.ammVersion,
        entryBlockNumber: entry.blockNumber,
        exitBlockNumber: plan.exitBlockNumber,
        poolAddress: entry.poolAddress,
        tokenAddress: entry.tokenAddress,
        quoteAddress: entry.quoteAddress,
        tokenAmountRaw: result.tokenReceivedRaw!,
        ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }),
        horizonKey: "b150",
      });
    }
    eligibilityCases.push({
      caseId: entry.caseId,
      pairId: attribution.pairId,
      role: attribution.role,
      entryStatus: result.status,
      eligibility: eligibility.eligibility,
      reason: eligibility.reason,
      roundTripLossBps: result.roundTripLossBps,
      tokenReceivedRaw: result.tokenReceivedRaw,
      exitCaseId: eligible ? plan.caseId : null,
    });
  }
  if (exitCases.length === 0) throw new Error("No directional entry passed the frozen sellability gate");
  const exitManifest = parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    cases: exitCases,
  });
  const pairEligibility = new Map<string, number>();
  for (const row of eligibilityCases) pairEligibility.set(row.pairId, (pairEligibility.get(row.pairId) ?? 0) + Number(row.eligibility === "eligible"));
  const eligibilityReport: DirectionalEligibilityReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    developmentOnly: true,
    sources: {
      entryManifestPath: paths.entryManifestPath,
      entryManifestSha256: snapshots.entryManifest.sha256,
      entryResultPath: paths.entryResultPath,
      entryResultSha256: snapshots.entryResult.sha256,
      attributionPath: paths.attributionPath,
      attributionSha256: snapshots.attribution.sha256,
      exitPlanPath: paths.exitPlanPath,
      exitPlanSha256: snapshots.exitPlan.sha256,
      exactPolicyPath: paths.exactPolicyPath,
      exactPolicySha256: snapshots.policy.sha256,
      implementationFreezePath: paths.implementationFreezePath,
      implementationFreezeSha256: snapshots.freeze.sha256,
      builderSourcePath: resolve(freeze.builderSourcePath),
      builderSourceSha256: freeze.builderSourceSha256,
    },
    policy: {
      maximumRoundTripLossBps: MAXIMUM_ROUND_TRIP_LOSS_BPS,
      independentMemberEligibility: true,
      pairedInferenceRequiresBothEligible: true,
    },
    summary: {
      sourceCases: eligibilityCases.length,
      eligibleCases: exitCases.length,
      eligibleSignals: eligibilityCases.filter((row) => row.role === "signal" && row.eligibility === "eligible").length,
      eligibleControls: eligibilityCases.filter((row) => row.role === "same_epoch_rank_two_control" && row.eligibility === "eligible").length,
      causalNoTradeCases: eligibilityCases.filter((row) => row.eligibility === "causal_no_trade").length,
      measurementFailureCases: eligibilityCases.filter((row) => row.eligibility === "measurement_failure").length,
      fullyEligiblePairs: [...pairEligibility.values()].filter((count) => count === 2).length,
      partiallyEligiblePairs: [...pairEligibility.values()].filter((count) => count === 1).length,
      noEligibleMemberPairs: [...pairEligibility.values()].filter((count) => count === 0).length,
    },
    cases: eligibilityCases,
  };
  for (const row of Object.values(snapshots)) assertStable(row);
  writeOutputsAtomically([
    [paths.exitManifestOutputPath, exitManifest],
    [paths.eligibilityReportOutputPath, eligibilityReport],
  ]);
  return { exitManifest, eligibilityReport };
}

function classify(result: OracleCaseResult): Pick<DirectionalEligibilityCase, "eligibility" | "reason"> {
  if (MEASUREMENT_FAILURES.has(result.status)) {
    return { eligibility: "measurement_failure", reason: "measurement_or_infrastructure_failure" };
  }
  if (result.status !== "complete") return { eligibility: "causal_no_trade", reason: "market_interaction_failed" };
  if (result.roundTripLossBps! > MAXIMUM_ROUND_TRIP_LOSS_BPS) {
    return { eligibility: "causal_no_trade", reason: "roundtrip_loss_gt_300_bps" };
  }
  return { eligibility: "eligible", reason: "complete_roundtrip_loss_lte_300_bps" };
}

function validateResult(result: OracleCaseResult, entry: OracleCase): void {
  if (!ORACLE_STATUSES.includes(result.status)) throw new Error(`Invalid oracle status for ${entry.caseId}`);
  if (JSON.stringify(result.input) !== JSON.stringify(entry)) throw new Error(`Entry result input mismatch for ${entry.caseId}`);
  if (result.status === "complete") {
    if (!isPositiveRaw(result.tokenReceivedRaw) || !isPositiveRaw(result.quoteRecoveredRaw)
      || !Number.isSafeInteger(result.roundTripLossBps) || result.roundTripReturnBps !== 10_000 - result.roundTripLossBps!) {
      throw new Error(`Complete entry result is internally inconsistent for ${entry.caseId}`);
    }
  }
}

function parseAttributions(value: unknown, manifest: ReturnType<typeof parseOracleManifest>): ReadonlyMap<string, AttributionCase> {
  const root = record(value, "entry attribution");
  literal(root.schemaVersion, 1, "attribution.schemaVersion");
  literal(root.chainId, CHAIN_ID, "attribution.chainId");
  literal(root.developmentOnly, true, "attribution.developmentOnly");
  literal(root.actorIndependent, true, "attribution.actorIndependent");
  literal(root.containsOutcomeData, false, "attribution.containsOutcomeData");
  const cases = record(root.cases, "attribution.cases");
  if (Object.keys(cases).length !== manifest.cases.length) throw new Error("Attribution case set mismatch");
  const result = new Map<string, AttributionCase>();
  for (const entry of manifest.cases) {
    const row = record(cases[entry.caseId], `attribution.cases.${entry.caseId}`);
    const parsed: AttributionCase = {
      pairId: nonEmptyString(row.pairId, `${entry.caseId}.pairId`),
      role: role(row.role, `${entry.caseId}.role`),
      decisionBlock: positiveInteger(row.decisionBlock, `${entry.caseId}.decisionBlock`),
      entryBlock: positiveInteger(row.entryBlock, `${entry.caseId}.entryBlock`),
      exitBlock: positiveInteger(row.exitBlock, `${entry.caseId}.exitBlock`),
    };
    if (parsed.entryBlock !== entry.blockNumber || parsed.decisionBlock !== entry.blockNumber
      || parsed.exitBlock !== parsed.decisionBlock + EXIT_DELAY_BLOCKS) throw new Error(`Attribution block contract mismatch for ${entry.caseId}`);
    result.set(entry.caseId, parsed);
  }
  return result;
}

function parseExitPlan(
  value: unknown,
  manifest: ReturnType<typeof parseOracleManifest>,
  attributions: ReadonlyMap<string, AttributionCase>,
): ReadonlyMap<string, ExitPlanCase> {
  const root = record(value, "exit plan");
  literal(root.schemaVersion, 1, "exitPlan.schemaVersion");
  literal(root.chainId, CHAIN_ID, "exitPlan.chainId");
  literal(root.developmentOnly, true, "exitPlan.developmentOnly");
  if (!Array.isArray(root.cases) || root.cases.length !== manifest.cases.length) throw new Error("Exit plan case set mismatch");
  const entries = new Map(manifest.cases.map((row) => [row.caseId, row]));
  const result = new Map<string, ExitPlanCase>();
  for (const [index, candidate] of root.cases.entries()) {
    const row = record(candidate, `exitPlan.cases[${index}]`);
    const entryCaseId = nonEmptyString(row.entryCaseId, `exitPlan.cases[${index}].entryCaseId`);
    const entry = entries.get(entryCaseId);
    const attribution = attributions.get(entryCaseId);
    if (entry === undefined || attribution === undefined || result.has(entryCaseId)) throw new Error(`Invalid exit plan entry identity ${entryCaseId}`);
    const plan: ExitPlanCase = {
      caseId: nonEmptyString(row.caseId, `${entryCaseId}.caseId`),
      entryCaseId,
      pairId: nonEmptyString(row.pairId, `${entryCaseId}.pairId`),
      role: role(row.role, `${entryCaseId}.role`),
      ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${entryCaseId}.ammVersion`),
      entryBlockNumber: positiveInteger(row.entryBlockNumber, `${entryCaseId}.entryBlockNumber`),
      exitBlockNumber: positiveInteger(row.exitBlockNumber, `${entryCaseId}.exitBlockNumber`),
      poolAddress: address(row.poolAddress, `${entryCaseId}.poolAddress`),
      tokenAddress: address(row.tokenAddress, `${entryCaseId}.tokenAddress`),
      quoteAddress: address(row.quoteAddress, `${entryCaseId}.quoteAddress`),
      feeTier: row.feeTier === null ? null : positiveInteger(row.feeTier, `${entryCaseId}.feeTier`),
    };
    if (plan.caseId !== `${entryCaseId}-exit-b150` || row.horizonKey !== "b150"
      || row.tokenAmountRawSource !== "eligible_entry_replay_result.tokenReceivedRaw"
      || row.eligibilitySource !== "complete_roundtrip_loss_lte_300_bps"
      || plan.pairId !== attribution.pairId || plan.role !== attribution.role
      || plan.entryBlockNumber !== entry.blockNumber || plan.exitBlockNumber !== entry.blockNumber + EXIT_DELAY_BLOCKS
      || plan.ammVersion !== entry.ammVersion || !sameAddress(plan.poolAddress, entry.poolAddress)
      || !sameAddress(plan.tokenAddress, entry.tokenAddress) || !sameAddress(plan.quoteAddress, entry.quoteAddress)
      || plan.feeTier !== (entry.feeTier ?? null)) throw new Error(`Exit plan contract mismatch for ${entryCaseId}`);
    result.set(entryCaseId, plan);
  }
  return result;
}

function validatePolicy(value: unknown): void {
  const root = record(value, "exact policy");
  const entry = record(root.entry, "policy.entry");
  const exit = record(root.exit, "policy.exit");
  literal(root.schemaVersion, 1, "policy.schemaVersion");
  literal(root.chainId, CHAIN_ID, "policy.chainId");
  literal(entry.maximumImmediateRoundTripLossBps, MAXIMUM_ROUND_TRIP_LOSS_BPS, "policy.entry.maximumImmediateRoundTripLossBps");
  literal(entry.pairAccounting, "Signal and control eligibility are measured independently for absolute returns; paired-delta inference requires both members eligible.", "policy.entry.pairAccounting");
  literal(exit.primaryHorizonBlocks, EXIT_DELAY_BLOCKS, "policy.exit.primaryHorizonBlocks");
}

function parseFreeze(value: unknown): ImplementationFreeze {
  const root = record(value, "exit implementation freeze");
  literal(root.schemaVersion, 1, "freeze.schemaVersion");
  literal(root.chainId, CHAIN_ID, "freeze.chainId");
  literal(root.status, "frozen_after_two_case_infrastructure_smoke_before_full_entry_results", "freeze.status");
  return {
    builderSourcePath: nonEmptyString(root.builderSourcePath, "freeze.builderSourcePath"),
    builderSourceSha256: digest(root.builderSourceSha256, "freeze.builderSourceSha256"),
    entryManifestSha256: digest(root.entryManifestSha256, "freeze.entryManifestSha256"),
    attributionSha256: digest(root.attributionSha256, "freeze.attributionSha256"),
    exitPlanSha256: digest(root.exitPlanSha256, "freeze.exitPlanSha256"),
    policySha256: digest(root.policySha256, "freeze.policySha256"),
    expectedCases: positiveInteger(root.expectedCases, "freeze.expectedCases"),
  };
}

function validateFreeze(freeze: ImplementationFreeze, snapshots: Record<string, Snapshot>, paths: ResolvedPaths): void {
  if (freeze.expectedCases !== EXPECTED_CASES || freeze.entryManifestSha256 !== snapshots.entryManifest!.sha256
    || freeze.attributionSha256 !== snapshots.attribution!.sha256 || freeze.exitPlanSha256 !== snapshots.exitPlan!.sha256
    || freeze.policySha256 !== snapshots.policy!.sha256) throw new Error("Directional exit implementation freeze source mismatch");
  const builderPath = resolve(freeze.builderSourcePath);
  if (!existsSync(builderPath) || hashFile(builderPath) !== freeze.builderSourceSha256) throw new Error("Directional exit builder source drift");
  if (pathsReferToSameFile(builderPath, paths.entryResultPath)) throw new Error("Builder source cannot alias entry results");
}

interface ResolvedPaths extends Required<BuildDirectionalRegimeExitsInput> {}
function resolvePaths(input: BuildDirectionalRegimeExitsInput): ResolvedPaths {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as ResolvedPaths;
}

function snapshot(path: string, label: string): Snapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`);
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error(`${label} is not valid JSON`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}

function assertStable(snapshot: Snapshot): void {
  if (statIdentity(snapshot.path) !== snapshot.identity || hashFile(snapshot.path) !== snapshot.sha256) throw new Error(`Source changed during exit build: ${snapshot.path}`);
}

function writeOutputsAtomically(outputs: readonly (readonly [string, unknown])[]): void {
  const staged = outputs.map(([path, value], index) => {
    mkdirSync(dirname(path), { recursive: true });
    const temporaryPath = `${path}.tmp-${process.pid}-${index}`;
    rmSync(temporaryPath, { force: true });
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
    return { path, temporaryPath };
  });
  try { for (const row of staged) renameSync(row.temporaryPath, row.path); }
  catch (error) { for (const row of staged) rmSync(row.temporaryPath, { force: true }); throw error; }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) if (sources.some((source) => pathsReferToSameFile(source, output))) throw new Error("Directional exit outputs may not overwrite sources");
  if (pathsReferToSameFile(outputs[0]!, outputs[1]!)) throw new Error("Directional exit outputs must be distinct");
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  return existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right);
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T {
  if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`);
  return expected;
}
function role(value: unknown, field: string): Role { return enumValue(value, ["signal", "same_epoch_rank_two_control"] as const, field); }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} is invalid`);
  return value as T[number];
}
function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}
function digest(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be a SHA-256 digest`);
  return value;
}
function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}
function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive safe integer`);
  return value as number;
}
function isPositiveRaw(value: unknown): value is string { return typeof value === "string" && /^[1-9]\d*$/u.test(value); }
function sameAddress(left: string, right: string): boolean { return left.toLowerCase() === right.toLowerCase(); }
function statIdentity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); }
function hashBytes(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

export function main(): void {
  const [entryManifestPath, entryResultPath, attributionPath, exitPlanPath, exactPolicyPath,
    implementationFreezePath, exitManifestOutputPath, eligibilityReportOutputPath] = process.argv.slice(2);
  if ([entryManifestPath, entryResultPath, attributionPath, exitPlanPath, exactPolicyPath,
    implementationFreezePath, exitManifestOutputPath, eligibilityReportOutputPath].some((value) => value === undefined)) {
    throw new Error("Usage: build-directional-regime-exits <entries.json> <entry-results.json> <attribution.json> <exit-plan.json> <policy.json> <freeze.json> <exit-manifest.json> <eligibility.json>");
  }
  const built = buildDirectionalRegimeExits({
    entryManifestPath: entryManifestPath!, entryResultPath: entryResultPath!, attributionPath: attributionPath!,
    exitPlanPath: exitPlanPath!, exactPolicyPath: exactPolicyPath!, implementationFreezePath: implementationFreezePath!,
    exitManifestOutputPath: exitManifestOutputPath!, eligibilityReportOutputPath: eligibilityReportOutputPath!,
  });
  console.log(JSON.stringify(built.eligibilityReport.summary, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
