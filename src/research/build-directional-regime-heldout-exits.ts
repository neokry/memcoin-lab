import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import { ORACLE_STATUSES, parseOracleExitManifest, parseOracleManifest, type OracleCase, type OracleCaseResult, type OracleExitCase } from "../oracle/types.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const MAX_LOSS_BPS = 300;
const MEASUREMENT_FAILURES = new Set(["unsupported_quote_funding", "setup_failed"]);
type Role = "signal" | "same_epoch_rank_two_control";
interface Snapshot { readonly path: string; readonly value: unknown; readonly sha256: string; readonly identity: string }
interface Attribution { readonly pairId: string; readonly role: Role; readonly decisionBlock: number }
interface ExitPlan { readonly caseId: string; readonly entryCaseId: string; readonly pairId: string; readonly role: Role; readonly ammVersion: "v2" | "v3"; readonly entryBlockNumber: number; readonly exitBlockNumber: number; readonly poolAddress: string; readonly tokenAddress: string; readonly quoteAddress: string; readonly feeTier: number | null }
interface Freeze { readonly generatedAt: number; readonly builderSourcePath: string; readonly builderSourceSha256: string; readonly hashes: Readonly<Record<string, string>>; readonly expectedCases: number }

export interface HeldoutEligibilityCase {
  readonly caseId: string; readonly pairId: string; readonly role: Role;
  readonly eligibility: "eligible" | "causal_no_trade" | "measurement_failure";
  readonly reason: string; readonly entryStatus: string; readonly roundTripLossBps: number | null; readonly exitCaseId: string | null;
}
export interface HeldoutEligibilityReport {
  readonly schemaVersion: 1; readonly chainId: typeof CHAIN_ID; readonly generatedAt: number; readonly heldOut: true;
  readonly sources: Readonly<Record<string, string>>; readonly maximumImmediateRoundTripLossBps: typeof MAX_LOSS_BPS;
  readonly counts: { readonly total: number; readonly eligible: number; readonly eligibleSignals: number; readonly eligibleControls: number; readonly causalNoTrade: number; readonly measurementFailure: number };
  readonly cases: readonly HeldoutEligibilityCase[];
}
export interface BuildHeldoutExitsInput { readonly entryManifestPath: string; readonly entryResultPath: string; readonly attributionPath: string; readonly exitPlanPath: string; readonly implementationFreezePath: string; readonly eligibilityOutputPath: string; readonly exitManifestOutputPath: string }

export function buildDirectionalRegimeHeldoutExits(input: BuildHeldoutExitsInput): { readonly eligibility: HeldoutEligibilityReport; readonly exitManifest: ReturnType<typeof parseOracleExitManifest> } {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<BuildHeldoutExitsInput>;
  const sourcePaths = Object.entries(paths).filter(([key]) => !key.endsWith("OutputPath")).map(([, path]) => path);
  const outputs = [paths.eligibilityOutputPath, paths.exitManifestOutputPath]; assertDistinct(sourcePaths, outputs);
  const snapshots = Object.fromEntries(sourcePaths.map((path) => [path, snapshot(path)])) as Readonly<Record<string, Snapshot>>;
  const freeze = parseFreeze(snapshots[paths.implementationFreezePath]!.value); validateBindings(paths, snapshots, freeze);
  const manifest = parseOracleManifest(snapshots[paths.entryManifestPath]!.value); if (manifest.cases.length !== freeze.expectedCases) throw new Error("Held-out entry case count mismatch");
  const results = loadOracleCheckpoint<OracleCase, OracleCaseResult>({ path: paths.entryResultPath, cases: manifest.cases, sourceManifestSha256: manifestCasesSha256(manifest.cases) });
  if (results.size !== manifest.cases.length) throw new Error("Held-out entry results are incomplete");
  const attributions = parseAttributions(snapshots[paths.attributionPath]!.value, manifest.cases);
  const plans = parsePlans(snapshots[paths.exitPlanPath]!.value, manifest.cases, attributions);
  const eligibilityCases: HeldoutEligibilityCase[] = []; const exitCases: OracleExitCase[] = [];
  for (const entry of manifest.cases) {
    const result = results.get(entry.caseId)!; const attribution = attributions.get(entry.caseId)!; const plan = plans.get(entry.caseId)!;
    const classified = classify(entry, result);
    if (classified.eligibility === "eligible") {
      exitCases.push({ caseId: plan.caseId, ammVersion: plan.ammVersion, entryBlockNumber: plan.entryBlockNumber, exitBlockNumber: plan.exitBlockNumber, poolAddress: plan.poolAddress as `0x${string}`, tokenAddress: plan.tokenAddress as `0x${string}`, quoteAddress: plan.quoteAddress as `0x${string}`, tokenAmountRaw: result.tokenReceivedRaw!, horizonKey: "b150", ...(plan.feeTier === null ? {} : { feeTier: plan.feeTier }) });
    }
    eligibilityCases.push({ caseId: entry.caseId, pairId: attribution.pairId, role: attribution.role, eligibility: classified.eligibility, reason: classified.reason, entryStatus: result.status, roundTripLossBps: result.roundTripLossBps, exitCaseId: classified.eligibility === "eligible" ? plan.caseId : null });
  }
  const exitManifest = parseOracleExitManifest({ schemaVersion: 1, chainId: CHAIN_ID, generatedAt: freeze.generatedAt, cases: exitCases });
  const eligibility: HeldoutEligibilityReport = {
    schemaVersion: 1, chainId: CHAIN_ID, generatedAt: freeze.generatedAt, heldOut: true,
    sources: { entryManifestSha256: snapshots[paths.entryManifestPath]!.sha256, entryResultSha256: snapshots[paths.entryResultPath]!.sha256, attributionSha256: snapshots[paths.attributionPath]!.sha256, exitPlanSha256: snapshots[paths.exitPlanPath]!.sha256, implementationFreezeSha256: snapshots[paths.implementationFreezePath]!.sha256, builderSourceSha256: freeze.builderSourceSha256 },
    maximumImmediateRoundTripLossBps: MAX_LOSS_BPS,
    counts: { total: eligibilityCases.length, eligible: eligibilityCases.filter((row) => row.eligibility === "eligible").length, eligibleSignals: eligibilityCases.filter((row) => row.eligibility === "eligible" && row.role === "signal").length, eligibleControls: eligibilityCases.filter((row) => row.eligibility === "eligible" && row.role === "same_epoch_rank_two_control").length, causalNoTrade: eligibilityCases.filter((row) => row.eligibility === "causal_no_trade").length, measurementFailure: eligibilityCases.filter((row) => row.eligibility === "measurement_failure").length },
    cases: eligibilityCases,
  };
  for (const row of Object.values(snapshots)) assertStable(row); writeJsonAtomic(paths.eligibilityOutputPath, eligibility); writeJsonAtomic(paths.exitManifestOutputPath, exitManifest);
  return { eligibility, exitManifest };
}

function classify(entry: OracleCase, result: OracleCaseResult): { readonly eligibility: HeldoutEligibilityCase["eligibility"]; readonly reason: string } {
  if (!ORACLE_STATUSES.includes(result.status)) throw new Error(`Invalid entry status ${entry.caseId}`);
  if (MEASUREMENT_FAILURES.has(result.status)) return { eligibility: "measurement_failure", reason: result.status };
  if (result.status !== "complete") return { eligibility: "causal_no_trade", reason: "market_interaction_failed" };
  if (result.tokenReceivedRaw === null || !/^[1-9]\d*$/u.test(result.tokenReceivedRaw) || result.roundTripLossBps === null || !Number.isSafeInteger(result.roundTripLossBps)) throw new Error(`Complete entry evidence malformed ${entry.caseId}`);
  return result.roundTripLossBps <= MAX_LOSS_BPS ? { eligibility: "eligible", reason: "complete_roundtrip_loss_lte_300_bps" } : { eligibility: "causal_no_trade", reason: "immediate_roundtrip_loss_gt_300_bps" };
}

function parseAttributions(value: unknown, cases: readonly OracleCase[]): ReadonlyMap<string, Attribution> {
  const root = record(value, "attribution"); literal(root.heldOut, true, "attribution.heldOut"); literal(root.containsOutcomeData, false, "attribution.containsOutcomeData"); const rows = record(root.cases, "attribution.cases");
  if (Object.keys(rows).length !== cases.length) throw new Error("Held-out attribution case count mismatch");
  return new Map(cases.map((entry) => { const row = record(rows[entry.caseId], `attribution.${entry.caseId}`); const attribution = { pairId: nonEmptyString(row.pairId, `${entry.caseId}.pairId`), role: role(row.role, `${entry.caseId}.role`), decisionBlock: positiveInteger(row.decisionBlock, `${entry.caseId}.decisionBlock`) }; if (attribution.decisionBlock !== entry.blockNumber) throw new Error(`Held-out attribution block mismatch ${entry.caseId}`); return [entry.caseId, attribution]; }));
}
function parsePlans(value: unknown, cases: readonly OracleCase[], attributions: ReadonlyMap<string, Attribution>): ReadonlyMap<string, ExitPlan> {
  const root = record(value, "exit plan"); literal(root.heldOut, true, "exitPlan.heldOut"); if (!Array.isArray(root.cases) || root.cases.length !== cases.length) throw new Error("Held-out exit plan count mismatch"); const byEntry = new Map<string, ExitPlan>();
  for (const [index, candidate] of root.cases.entries()) { const row = record(candidate, `exitPlan.cases[${index}]`); const entryCaseId = nonEmptyString(row.entryCaseId, `exitPlan[${index}].entryCaseId`); const attribution = attributions.get(entryCaseId); if (attribution === undefined || byEntry.has(entryCaseId)) throw new Error(`Invalid held-out exit plan entry ${entryCaseId}`); const plan: ExitPlan = { caseId: nonEmptyString(row.caseId, `${entryCaseId}.caseId`), entryCaseId, pairId: nonEmptyString(row.pairId, `${entryCaseId}.pairId`), role: role(row.role, `${entryCaseId}.role`), ammVersion: enumValue(row.ammVersion, ["v2", "v3"] as const, `${entryCaseId}.ammVersion`), entryBlockNumber: positiveInteger(row.entryBlockNumber, `${entryCaseId}.entryBlockNumber`), exitBlockNumber: positiveInteger(row.exitBlockNumber, `${entryCaseId}.exitBlockNumber`), poolAddress: nonEmptyString(row.poolAddress, `${entryCaseId}.poolAddress`), tokenAddress: nonEmptyString(row.tokenAddress, `${entryCaseId}.tokenAddress`), quoteAddress: nonEmptyString(row.quoteAddress, `${entryCaseId}.quoteAddress`), feeTier: row.feeTier === null ? null : positiveInteger(row.feeTier, `${entryCaseId}.feeTier`) }; if (plan.pairId !== attribution.pairId || plan.role !== attribution.role || plan.entryBlockNumber !== attribution.decisionBlock || plan.exitBlockNumber !== attribution.decisionBlock + 150) throw new Error(`Held-out exit plan identity mismatch ${entryCaseId}`); byEntry.set(entryCaseId, plan); }
  return byEntry;
}
function parseFreeze(value: unknown): Freeze { const root = record(value, "freeze"); literal(root.chainId, CHAIN_ID, "freeze.chainId"); literal(root.status, "frozen_after_complete_heldout_entries_before_exit_manifest", "freeze.status"); const hashes = record(root.hashes, "freeze.hashes"); return { generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"), builderSourcePath: nonEmptyString(root.builderSourcePath, "freeze.builderSourcePath"), builderSourceSha256: digest(root.builderSourceSha256, "freeze.builderSourceSha256"), hashes: Object.fromEntries(Object.entries(hashes).map(([key, candidate]) => [key, digest(candidate, `freeze.hashes.${key}`)])), expectedCases: positiveInteger(root.expectedCases, "freeze.expectedCases") }; }
function validateBindings(paths: Required<BuildHeldoutExitsInput>, snapshots: Readonly<Record<string, Snapshot>>, freeze: Freeze): void { for (const [path, key] of [[paths.entryManifestPath, "entryManifestSha256"], [paths.entryResultPath, "entryResultSha256"], [paths.attributionPath, "attributionSha256"], [paths.exitPlanPath, "exitPlanSha256"]] as const) if (snapshots[path]!.sha256 !== freeze.hashes[key]) throw new Error(`Held-out exit source hash mismatch ${key}`); const builder = resolve(freeze.builderSourcePath); if (!existsSync(builder) || hashFile(builder) !== freeze.builderSourceSha256) throw new Error("Held-out exit builder source drift"); }
function snapshot(path: string): Snapshot { if (!existsSync(path)) throw new Error(`Missing source ${path}`); const bytes = readFileSync(path); let value: unknown; try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`Invalid JSON ${path}`); } return { path, value, sha256: hashBytes(bytes), identity: identity(path) }; }
function assertDistinct(sources: readonly string[], outputs: readonly string[]): void { for (const output of outputs) if (sources.some((source) => sameFile(source, output)) || outputs.filter((other) => sameFile(other, output)).length > 1) throw new Error("Held-out exit outputs must be distinct from sources and outputs"); }
function sameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function assertStable(row: Snapshot): void { if (row.identity !== identity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Held-out exit source changed ${row.path}`); }
function identity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); } function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be object`); return value as Readonly<Record<string, unknown>>; }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] { if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} invalid`); return value as T[number]; }
function role(value: unknown, field: string): Role { return enumValue(value, ["signal", "same_epoch_rank_two_control"] as const, field); }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be positive integer`); return value as number; }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }

export function main(): void { const [entryManifestPath, entryResultPath, attributionPath, exitPlanPath, implementationFreezePath, eligibilityOutputPath, exitManifestOutputPath] = process.argv.slice(2); if ([entryManifestPath, entryResultPath, attributionPath, exitPlanPath, implementationFreezePath, eligibilityOutputPath, exitManifestOutputPath].some((value) => value === undefined)) throw new Error("Usage: build-directional-regime-heldout-exits <manifest> <results> <attribution> <exit-plan> <freeze> <eligibility> <exit-manifest>"); const built = buildDirectionalRegimeHeldoutExits({ entryManifestPath: entryManifestPath!, entryResultPath: entryResultPath!, attributionPath: attributionPath!, exitPlanPath: exitPlanPath!, implementationFreezePath: implementationFreezePath!, eligibilityOutputPath: eligibilityOutputPath!, exitManifestOutputPath: exitManifestOutputPath! }); console.log(JSON.stringify({ counts: built.eligibility.counts, exitCases: built.exitManifest.cases.length }, null, 2)); }
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
