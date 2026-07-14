import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitManifest,
  type OracleReport,
} from "../oracle/types.js";
import { STAGED_ENTRY_TRANCHE_RAW } from "./build-searcher-staged-entry-development.js";

const EXPECTED_BASE_CASES = 62;
const EXPECTED_ADD_CASES = 181;
const EXPECTED_PLANS = 124;

interface PlanRow {
  readonly planId: string;
  readonly policyId: "public-pyramid-1b" | "public-pyramid-10b";
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly initialEntryBlock: number;
  readonly exitBlock: number;
  readonly reservedCapitalRaw: string;
  readonly deployedCapitalRaw: string;
  readonly idleCapitalRaw: string;
  readonly adds: readonly { readonly executionBlock: number }[];
}

export interface StagedExitPlanAttribution {
  readonly planId: string;
  readonly policyId: PlanRow["policyId"];
  readonly baseCaseId: string;
  readonly pairId: string;
  readonly role: PlanRow["role"];
  readonly exitCaseId: string;
  readonly exitBlock: number;
  readonly acquisitionCaseIds: readonly string[];
  readonly acquisitionTokenAmountsRaw: readonly string[];
  readonly totalTokenAmountRaw: string;
  readonly reservedCapitalRaw: string;
  readonly deployedCapitalRaw: string;
  readonly idleCapitalRaw: string;
}

export interface StagedExitAttributionSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly source: Readonly<Record<string, { readonly path: string; readonly sha256: string }>>;
  readonly methodology: {
    readonly aggregation: "sum_positive_successful_buy_acquisitions_by_plan";
    readonly timing: "frozen_plan_exit_block_even_if_an_add_failed";
    readonly deduplication: "identical_base_case_exit_block_and_token_amount_share_one_exact_exit";
  };
  readonly summary: {
    readonly plans: typeof EXPECTED_PLANS;
    readonly uniqueExitCases: number;
    readonly deduplicatedPlanExits: number;
  };
  readonly plans: readonly StagedExitPlanAttribution[];
}

export interface BuildStagedEntryExitsInput {
  readonly freezePath: string;
  readonly stagedPlanPath: string;
  readonly baseEntryManifestPath: string;
  readonly baseEntryReportPath: string;
  readonly addEntryManifestPath: string;
  readonly addEntryReportPath: string;
  readonly addAttributionPath: string;
  readonly exitManifestOutputPath: string;
  readonly exitAttributionOutputPath: string;
  readonly generatedAt?: number;
}

export function buildSearcherStagedEntryExits(
  input: BuildStagedEntryExitsInput,
): { readonly exitManifest: OracleExitManifest; readonly attribution: StagedExitAttributionSidecar } {
  const paths = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "generatedAt")
    .map(([key, value]) => [key, resolve(value as string)])) as unknown as Record<Exclude<keyof BuildStagedEntryExitsInput, "generatedAt">, string>;
  const sourcePaths = [paths.freezePath, paths.stagedPlanPath, paths.baseEntryManifestPath, paths.baseEntryReportPath,
    paths.addEntryManifestPath, paths.addEntryReportPath, paths.addAttributionPath];
  assertDistinctArtifacts(sourcePaths, [paths.exitManifestOutputPath, paths.exitAttributionOutputPath]);
  const snapshots = new Map(sourcePaths.map((path) => [path, snapshot(path)]));
  const freeze = record(snapshots.get(paths.freezePath)!.value, "freeze");
  validateFreezeBindings(freeze, paths, snapshots);
  const plans = parsePlans(snapshots.get(paths.stagedPlanPath)!.value);
  const baseManifest = parseOracleManifest(snapshots.get(paths.baseEntryManifestPath)!.value);
  const addManifest = parseOracleManifest(snapshots.get(paths.addEntryManifestPath)!.value);
  if (baseManifest.cases.length !== EXPECTED_BASE_CASES || addManifest.cases.length !== EXPECTED_ADD_CASES) {
    throw new Error("Entry manifest case count mismatch");
  }
  const baseResults = parseReport(snapshots.get(paths.baseEntryReportPath)!.value, baseManifest, "base entry report");
  const addResults = parseReport(snapshots.get(paths.addEntryReportPath)!.value, addManifest, "add entry report");
  validateAddAttribution(snapshots.get(paths.addAttributionPath)!.value, addManifest);
  const baseCases = new Map(baseManifest.cases.map((row) => [row.caseId, row]));
  const generatedAt = input.generatedAt ?? Date.now();
  positiveInteger(generatedAt, "generatedAt");

  const exits = new Map<string, OracleExitCase>();
  const planAttributions: StagedExitPlanAttribution[] = [];
  for (const plan of plans) {
    const base = baseCases.get(plan.caseId);
    const initial = baseResults.get(plan.caseId);
    if (base === undefined || initial === undefined || base.blockNumber !== plan.initialEntryBlock) {
      throw new Error(`Missing or mismatched base acquisition for ${plan.planId}`);
    }
    const acquisitionCaseIds = [plan.caseId, ...plan.adds.map((add) => `${plan.caseId}-staged-add-b${add.executionBlock}`)];
    const results = acquisitionCaseIds.map((caseId) => baseResults.get(caseId) ?? addResults.get(caseId));
    if (results.some((row) => row === undefined)) throw new Error(`Missing add acquisition for ${plan.planId}`);
    const amounts = results.map((row) => acquiredTokenAmount(row!));
    const total = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n);
    if (total <= 0n) throw new Error(`Plan ${plan.planId} has no acquired token inventory`);
    const dedupKey = `${plan.caseId}:${plan.exitBlock}:${total}`;
    let exit = exits.get(dedupKey);
    if (exit === undefined) {
      const caseId = `${plan.caseId}-staged-exit-b${plan.exitBlock}-${shortDigest(total.toString())}`;
      exit = {
        caseId,
        ammVersion: base.ammVersion,
        entryBlockNumber: base.blockNumber,
        exitBlockNumber: plan.exitBlock,
        poolAddress: base.poolAddress,
        tokenAddress: base.tokenAddress,
        quoteAddress: base.quoteAddress,
        tokenAmountRaw: total.toString(),
        ...(base.feeTier === undefined ? {} : { feeTier: base.feeTier }),
        horizonKey: "staged-b150-after-last-planned-add",
      };
      exits.set(dedupKey, exit);
    }
    planAttributions.push({
      planId: plan.planId,
      policyId: plan.policyId,
      baseCaseId: plan.caseId,
      pairId: plan.pairId,
      role: plan.role,
      exitCaseId: exit.caseId,
      exitBlock: plan.exitBlock,
      acquisitionCaseIds,
      acquisitionTokenAmountsRaw: amounts,
      totalTokenAmountRaw: total.toString(),
      reservedCapitalRaw: plan.reservedCapitalRaw,
      deployedCapitalRaw: plan.deployedCapitalRaw,
      idleCapitalRaw: plan.idleCapitalRaw,
    });
  }
  const exitCases = [...exits.values()].sort((left, right) => left.exitBlockNumber - right.exitBlockNumber
    || left.caseId.localeCompare(right.caseId));
  const exitManifest: OracleExitManifest = { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, cases: exitCases };
  const source = Object.fromEntries(sourcePaths.map((path) => {
    const key = Object.entries(paths).find(([, value]) => value === path)![0];
    return [key, { path, sha256: snapshots.get(path)!.sha256 }];
  }));
  const attribution: StagedExitAttributionSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    source,
    methodology: {
      aggregation: "sum_positive_successful_buy_acquisitions_by_plan",
      timing: "frozen_plan_exit_block_even_if_an_add_failed",
      deduplication: "identical_base_case_exit_block_and_token_amount_share_one_exact_exit",
    },
    summary: {
      plans: EXPECTED_PLANS,
      uniqueExitCases: exitCases.length,
      deduplicatedPlanExits: EXPECTED_PLANS - exitCases.length,
    },
    plans: planAttributions,
  };
  for (const value of snapshots.values()) assertStable(value);
  writeArtifactsAtomically([[paths.exitManifestOutputPath, exitManifest], [paths.exitAttributionOutputPath, attribution]]);
  return { exitManifest, attribution };
}

function acquiredTokenAmount(result: OracleCaseResult): string {
  if (result.status === "setup_failed") throw new Error(`Unresolved setup failure for ${result.input.caseId}`);
  const buy = result.transactions.find((row) => row.stage === "buy");
  if (buy?.succeeded === true && result.tokenReceivedRaw !== null && /^\d+$/u.test(result.tokenReceivedRaw)
    && BigInt(result.tokenReceivedRaw) > 0n) return result.tokenReceivedRaw;
  if (["invalid_deployment", "unsupported_quote_funding", "quote_approval_failed", "buy_reverted", "zero_buy_output"]
    .includes(result.status)) return "0";
  throw new Error(`Ambiguous acquisition result for ${result.input.caseId}: ${result.status}`);
}

function parseReport(value: unknown, manifest: { readonly cases: readonly OracleCase[] }, field: string): Map<string, OracleCaseResult> {
  const root = record(value, field) as unknown as OracleReport;
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.sourceManifestSha256 !== manifestCasesSha256(manifest.cases)
    || !Array.isArray(root.results) || root.results.length !== manifest.cases.length) throw new Error(`${field} provenance mismatch`);
  const output = new Map<string, OracleCaseResult>();
  root.results.forEach((result, index) => {
    const expected = manifest.cases[index]!;
    if (JSON.stringify(result.input) !== JSON.stringify(expected) || output.has(expected.caseId)) throw new Error(`${field} case mismatch at ${index}`);
    output.set(expected.caseId, result);
  });
  return output;
}

function parsePlans(value: unknown): readonly PlanRow[] {
  const root = record(value, "staged plan");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || !Array.isArray(root.plans) || root.plans.length !== EXPECTED_PLANS) {
    throw new Error("Staged plan mismatch");
  }
  return root.plans.map((value, index): PlanRow => {
    const row = record(value, `plans[${index}]`);
    if (!Array.isArray(row.adds) || row.adds.length > 4) throw new Error(`Invalid plan adds at ${index}`);
    const policyId = row.policyId === "public-pyramid-1b" || row.policyId === "public-pyramid-10b" ? row.policyId : invalid(`plans[${index}].policyId`);
    const role = row.role === "selected" || row.role === "control" ? row.role : invalid(`plans[${index}].role`);
    return {
      planId: text(row.planId, `plans[${index}].planId`), policyId,
      caseId: text(row.caseId, `plans[${index}].caseId`), pairId: text(row.pairId, `plans[${index}].pairId`), role,
      initialEntryBlock: positiveInteger(row.initialEntryBlock, `plans[${index}].initialEntryBlock`),
      exitBlock: positiveInteger(row.exitBlock, `plans[${index}].exitBlock`),
      reservedCapitalRaw: raw(row.reservedCapitalRaw, `plans[${index}].reservedCapitalRaw`),
      deployedCapitalRaw: raw(row.deployedCapitalRaw, `plans[${index}].deployedCapitalRaw`),
      idleCapitalRaw: raw(row.idleCapitalRaw, `plans[${index}].idleCapitalRaw`),
      adds: row.adds.map((add, addIndex) => ({ executionBlock: positiveInteger(record(add, "add").executionBlock, `plans[${index}].adds[${addIndex}]`) })),
    };
  });
}

function validateFreezeBindings(freeze: Record<string, unknown>, paths: Record<string, string>, snapshots: Map<string, Snapshot>): void {
  if (freeze.schemaVersion !== 1 || freeze.chainId !== CHAIN_ID || freeze.developmentOnly !== true) throw new Error("Freeze mismatch");
  const sources = record(freeze.sources, "freeze.sources");
  const bindings = [
    ["stagedPlan", "stagedPlanPath"], ["baseEntryManifest", "baseEntryManifestPath"],
    ["baseEntryReport", "baseEntryReportPath"], ["addEntryManifest", "addEntryManifestPath"],
    ["addAttribution", "addAttributionPath"],
  ] as const;
  for (const [freezeKey, pathKey] of bindings) {
    const binding = record(sources[freezeKey], `freeze.sources.${freezeKey}`);
    const path = paths[pathKey]!;
    if (binding.path !== path || binding.sha256 !== snapshots.get(path)!.sha256) throw new Error(`Freeze binding mismatch for ${freezeKey}`);
  }
}

function validateAddAttribution(value: unknown, manifest: { readonly cases: readonly OracleCase[] }): void {
  const root = record(value, "add attribution");
  const summary = record(root.summary, "add attribution.summary");
  const cases = record(root.cases, "add attribution.cases");
  if (summary.uniqueAddCases !== EXPECTED_ADD_CASES || Object.keys(cases).length !== manifest.cases.length
    || manifest.cases.some((row) => cases[row.caseId] === undefined)) throw new Error("Add attribution case mismatch");
}

interface Snapshot { readonly path: string; readonly value: unknown; readonly sha256: string; readonly bytes: Buffer; }
function snapshot(path: string): Snapshot { const bytes = readFileSync(path); return { path, bytes, value: JSON.parse(bytes.toString("utf8")), sha256: digest(bytes) }; }
function assertStable(value: Snapshot): void { if (digest(readFileSync(value.path)) !== value.sha256) throw new Error(`Source changed: ${value.path}`); }
function writeArtifactsAtomically(outputs: readonly (readonly [string, unknown])[]): void {
  const staged = outputs.map(([path, value], index) => { const temporary = `${path}.tmp-${process.pid}-${index}`; writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" }); return { path, temporary }; });
  try { staged.forEach((row) => renameSync(row.temporary, row.path)); } catch (error) { staged.forEach((row) => rmSync(row.temporary, { force: true })); throw error; }
}
function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const canonical = (path: string): string => existsSync(path) ? realpathSync(path) : resolve(dirname(path), path.split("/").at(-1)!);
  const sourceSet = new Set(sources.map(canonical)); const outputSet = new Set(outputs.map(canonical));
  if (sourceSet.size !== sources.length || outputSet.size !== outputs.length || [...outputSet].some((path) => sourceSet.has(path))) throw new Error("Exit sources and outputs must be distinct");
}
function shortDigest(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 12); }
function digest(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Record<string, unknown> { if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Record<string, unknown>; }
function text(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be text`); return value; }
function raw(value: unknown, field: string): string { if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new Error(`${field} must be raw integer text`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`); return value as number; }
function invalid(field: string): never { throw new Error(`${field} is invalid`); }

export function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 9) throw new Error("Usage: build-searcher-staged-entry-exits <freeze> <plan> <base-manifest> <base-report> <add-manifest> <add-report> <add-attribution> <exit-manifest> <exit-attribution>");
  const built = buildSearcherStagedEntryExits({ freezePath: args[0]!, stagedPlanPath: args[1]!, baseEntryManifestPath: args[2]!, baseEntryReportPath: args[3]!, addEntryManifestPath: args[4]!, addEntryReportPath: args[5]!, addAttributionPath: args[6]!, exitManifestOutputPath: args[7]!, exitAttributionOutputPath: args[8]! });
  process.stdout.write(`${JSON.stringify({ exitCases: built.exitManifest.cases.length, summary: built.attribution.summary }, null, 2)}\n`);
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
