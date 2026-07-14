import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
import { parseOracleManifest, type OracleCase, type OracleManifest } from "../oracle/types.js";
import {
  STAGED_ENTRY_MAX_ADDS,
  STAGED_ENTRY_TRANCHE_RAW,
  type StagedEntryAddDecision,
} from "./build-searcher-staged-entry-development.js";

const EXPECTED_BASE_CASES = 62;
const EXPECTED_PLANS = 124;
const POLICY_IDS = ["public-pyramid-1b", "public-pyramid-10b"] as const;
type PolicyId = typeof POLICY_IDS[number];
type Role = "selected" | "control";

interface ParsedPlan {
  readonly planId: string;
  readonly policyId: PolicyId;
  readonly caseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly initialEntryBlock: number;
  readonly adds: readonly StagedEntryAddDecision[];
}

export interface StagedAddAssignment {
  readonly planId: string;
  readonly policyId: PolicyId;
  readonly addOrdinal: number;
  readonly decisionBlock: number;
  readonly observedThroughBlock: number;
  readonly priceBpsVsEntry: string;
  readonly priceBpsVsPreviousAdd: string;
}

export interface StagedAddOracleAttribution {
  readonly addCaseId: string;
  readonly baseCaseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly executionBlock: number;
  readonly fixedQuoteNotionalRaw: typeof STAGED_ENTRY_TRANCHE_RAW;
  readonly assignments: readonly StagedAddAssignment[];
}

export interface StagedAddOracleSidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly actorFree: true;
  readonly source: {
    readonly stagedPlanPath: string;
    readonly stagedPlanSha256: string;
    readonly baseEntryManifestPath: string;
    readonly baseEntryManifestSha256: string;
    readonly stabilityCheck: "json_digest_and_file_identity_before_after";
  };
  readonly methodology: {
    readonly deduplication: "one_exact_add_case_per_base_case_and_execution_block";
    readonly policyMapping: "all_policy_assignments_preserved_in_sidecar";
    readonly amount: "fixed_0.014_WETH_per_add";
    readonly resultArtifactsRead: false;
  };
  readonly summary: {
    readonly baseCases: typeof EXPECTED_BASE_CASES;
    readonly plans: typeof EXPECTED_PLANS;
    readonly addAssignments: number;
    readonly uniqueAddCases: number;
    readonly deduplicatedAssignments: number;
  };
  readonly cases: Readonly<Record<string, StagedAddOracleAttribution>>;
}

export interface BuildStagedEntryOracleCasesInput {
  readonly stagedPlanPath: string;
  readonly baseEntryManifestPath: string;
  readonly oracleManifestOutputPath: string;
  readonly attributionOutputPath: string;
  readonly generatedAt?: number;
}

export function buildSearcherStagedEntryOracleCases(
  input: BuildStagedEntryOracleCasesInput,
): { readonly oracleManifest: OracleManifest; readonly attribution: StagedAddOracleSidecar } {
  const paths = Object.fromEntries(Object.entries(input)
    .filter(([key]) => key !== "generatedAt").map(([key, value]) => [key, resolve(value as string)])) as unknown as {
      stagedPlanPath: string;
      baseEntryManifestPath: string;
      oracleManifestOutputPath: string;
      attributionOutputPath: string;
    };
  assertDistinctArtifacts(
    [paths.stagedPlanPath, paths.baseEntryManifestPath],
    [paths.oracleManifestOutputPath, paths.attributionOutputPath],
  );
  const planSnapshot = snapshotJson(paths.stagedPlanPath, "staged plan");
  const baseSnapshot = snapshotJson(paths.baseEntryManifestPath, "base entry manifest");
  assertNoLeakage(planSnapshot.value);
  const plans = parsePlans(planSnapshot.value);
  const baseManifest = parseOracleManifest(baseSnapshot.value);
  const baseCases = validateBaseCases(baseManifest);
  const generatedAt = input.generatedAt ?? Date.now();
  positiveInteger(generatedAt, "generatedAt");

  const grouped = new Map<string, { base: OracleCase; executionBlock: number; assignments: StagedAddAssignment[]; plan: ParsedPlan }>();
  let addAssignments = 0;
  for (const plan of plans) {
    const base = baseCases.get(plan.caseId);
    if (base === undefined) throw new Error(`Staged plan references unknown base case ${plan.caseId}`);
    validatePlanAgainstBase(plan, base);
    for (const add of plan.adds) {
      addAssignments += 1;
      const key = `${plan.caseId}:${add.executionBlock}`;
      const assignment: StagedAddAssignment = {
        planId: plan.planId,
        policyId: plan.policyId,
        addOrdinal: add.addOrdinal,
        decisionBlock: add.decisionBlock,
        observedThroughBlock: add.observedThroughBlock,
        priceBpsVsEntry: add.priceBpsVsEntry,
        priceBpsVsPreviousAdd: add.priceBpsVsPreviousAdd,
      };
      const existing = grouped.get(key);
      if (existing === undefined) grouped.set(key, { base, executionBlock: add.executionBlock, assignments: [assignment], plan });
      else {
        if (existing.base.caseId !== base.caseId || existing.executionBlock !== add.executionBlock
          || existing.plan.pairId !== plan.pairId || existing.plan.role !== plan.role) {
          throw new Error(`Divergent duplicate add execution ${key}`);
        }
        existing.assignments.push(assignment);
      }
    }
  }

  const sorted = [...grouped.values()].sort((left, right) => left.executionBlock - right.executionBlock
    || left.base.caseId.localeCompare(right.base.caseId));
  const oracleCases: OracleCase[] = [];
  const attributions: Record<string, StagedAddOracleAttribution> = {};
  for (const row of sorted) {
    const caseId = `${row.base.caseId}-staged-add-b${row.executionBlock}`;
    const oracleCase: OracleCase = {
      ...row.base,
      caseId,
      blockNumber: row.executionBlock,
      amountInRaw: STAGED_ENTRY_TRANCHE_RAW,
    };
    oracleCases.push(oracleCase);
    attributions[caseId] = {
      addCaseId: caseId,
      baseCaseId: row.base.caseId,
      pairId: row.plan.pairId,
      role: row.plan.role,
      executionBlock: row.executionBlock,
      fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
      assignments: row.assignments.sort((left, right) => left.policyId.localeCompare(right.policyId)
        || left.addOrdinal - right.addOrdinal),
    };
  }
  const oracleManifest: OracleManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    cases: oracleCases,
  };
  parseOracleManifest(oracleManifest);
  const attribution: StagedAddOracleSidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    actorFree: true,
    source: {
      stagedPlanPath: paths.stagedPlanPath,
      stagedPlanSha256: planSnapshot.sha256,
      baseEntryManifestPath: paths.baseEntryManifestPath,
      baseEntryManifestSha256: baseSnapshot.sha256,
      stabilityCheck: "json_digest_and_file_identity_before_after",
    },
    methodology: {
      deduplication: "one_exact_add_case_per_base_case_and_execution_block",
      policyMapping: "all_policy_assignments_preserved_in_sidecar",
      amount: "fixed_0.014_WETH_per_add",
      resultArtifactsRead: false,
    },
    summary: {
      baseCases: EXPECTED_BASE_CASES,
      plans: EXPECTED_PLANS,
      addAssignments,
      uniqueAddCases: oracleCases.length,
      deduplicatedAssignments: addAssignments - oracleCases.length,
    },
    cases: attributions,
  };
  assertNoLeakage(attribution);
  assertSnapshotStable(planSnapshot);
  assertSnapshotStable(baseSnapshot);
  writeArtifactsAtomically([
    [paths.oracleManifestOutputPath, oracleManifest],
    [paths.attributionOutputPath, attribution],
  ]);
  return { oracleManifest, attribution };
}

function parsePlans(value: unknown): readonly ParsedPlan[] {
  const root = record(value, "staged plan");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.developmentOnly !== true
    || root.promotionEligible !== false || root.actorFree !== true
    || !Array.isArray(root.plans) || root.plans.length !== EXPECTED_PLANS) {
    throw new Error("Staged plan does not match the actor-free development contract");
  }
  const configuration = record(root.configuration, "staged plan.configuration");
  if (configuration.maximumAdds !== STAGED_ENTRY_MAX_ADDS
    || configuration.fixedQuoteNotionalRaw !== STAGED_ENTRY_TRANCHE_RAW
    || configuration.featureCutoff !== "decision_block_minus_1"
    || configuration.executionTiming !== "decision_block_plus_1") {
    throw new Error("Staged plan execution policy mismatch");
  }
  const ids = new Set<string>();
  const perCasePolicies = new Map<string, Set<PolicyId>>();
  const plans = root.plans.map((value, index): ParsedPlan => {
    const field = `staged plan.plans[${index}]`;
    const row = record(value, field);
    const planId = string(row.planId, `${field}.planId`);
    const caseId = string(row.caseId, `${field}.caseId`);
    const pairId = string(row.pairId, `${field}.pairId`);
    const role = row.role === "selected" || row.role === "control" ? row.role : invalid(`${field}.role`);
    const policyId = POLICY_IDS.find((policy) => policy === row.policyId) ?? invalid(`${field}.policyId`);
    if (planId !== `${caseId}-${policyId}` || ids.has(planId)) throw new Error(`Invalid or duplicate plan identity at ${field}`);
    ids.add(planId);
    const policies = perCasePolicies.get(caseId) ?? new Set<PolicyId>();
    if (policies.has(policyId)) throw new Error(`Duplicate policy for ${caseId}`);
    policies.add(policyId);
    perCasePolicies.set(caseId, policies);
    if (!Array.isArray(row.adds) || row.adds.length > STAGED_ENTRY_MAX_ADDS) throw new Error(`Invalid adds at ${field}`);
    const initialEntryBlock = positiveInteger(row.initialEntryBlock, `${field}.initialEntryBlock`);
    const adds = row.adds.map((value, addIndex) => parseAdd(value, `${field}.adds[${addIndex}]`, addIndex + 1, initialEntryBlock));
    return {
      planId,
      policyId,
      caseId,
      pairId,
      role,
      ammVersion: row.ammVersion === "v2" || row.ammVersion === "v3" ? row.ammVersion : invalid(`${field}.ammVersion`),
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      tokenAddress: address(row.tokenAddress, `${field}.tokenAddress`),
      quoteAddress: address(row.quoteAddress, `${field}.quoteAddress`),
      initialEntryBlock,
      adds,
    };
  });
  if (perCasePolicies.size !== EXPECTED_BASE_CASES || [...perCasePolicies.values()].some((policies) => policies.size !== 2)) {
    throw new Error("Staged plan must contain both policies for exactly 62 base cases");
  }
  return plans;
}

function parseAdd(value: unknown, field: string, expectedOrdinal: number, entryBlock: number): StagedEntryAddDecision {
  const row = record(value, field);
  const decisionBlock = positiveInteger(row.decisionBlock, `${field}.decisionBlock`);
  const executionBlock = positiveInteger(row.executionBlock, `${field}.executionBlock`);
  if (row.addOrdinal !== expectedOrdinal || row.observedThroughBlock !== decisionBlock - 1
    || executionBlock !== decisionBlock + 1 || decisionBlock <= entryBlock
    || row.fixedQuoteNotionalRaw !== STAGED_ENTRY_TRANCHE_RAW) {
    throw new Error(`Noncausal or malformed add at ${field}`);
  }
  const priceBpsVsEntry = raw(row.priceBpsVsEntry, `${field}.priceBpsVsEntry`);
  const priceBpsVsPreviousAdd = raw(row.priceBpsVsPreviousAdd, `${field}.priceBpsVsPreviousAdd`);
  return {
    ...(row as unknown as StagedEntryAddDecision),
    addOrdinal: expectedOrdinal,
    decisionBlock,
    observedThroughBlock: decisionBlock - 1,
    executionBlock,
    priceBpsVsEntry,
    priceBpsVsPreviousAdd,
    fixedQuoteNotionalRaw: STAGED_ENTRY_TRANCHE_RAW,
  };
}

function validateBaseCases(manifest: OracleManifest): ReadonlyMap<string, OracleCase> {
  if (manifest.cases.length !== EXPECTED_BASE_CASES) throw new Error("Base entry manifest must contain 62 cases");
  const output = new Map<string, OracleCase>();
  for (const candidate of manifest.cases) {
    if (candidate.amountInRaw !== STAGED_ENTRY_TRANCHE_RAW || output.has(candidate.caseId)) {
      throw new Error(`Invalid base entry case ${candidate.caseId}`);
    }
    output.set(candidate.caseId, candidate);
  }
  return output;
}

function validatePlanAgainstBase(plan: ParsedPlan, base: OracleCase): void {
  if (plan.ammVersion !== base.ammVersion || plan.initialEntryBlock !== base.blockNumber
    || plan.poolAddress.toLowerCase() !== base.poolAddress.toLowerCase()
    || plan.tokenAddress.toLowerCase() !== base.tokenAddress.toLowerCase()
    || plan.quoteAddress.toLowerCase() !== base.quoteAddress.toLowerCase()) {
    throw new Error(`Staged/base identity mismatch for ${plan.planId}`);
  }
}

interface JsonSnapshot { readonly path: string; readonly bytes: Buffer; readonly value: unknown; readonly sha256: string; readonly identity: string; }
function snapshotJson(path: string, label: string): JsonSnapshot {
  const bytes = readFileSync(path);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`${label} is not valid JSON`); }
  return { path, bytes, value, sha256: sha256(bytes), identity: fileIdentity(path) };
}
function assertSnapshotStable(snapshot: JsonSnapshot): void {
  if (fileIdentity(snapshot.path) !== snapshot.identity || sha256(readFileSync(snapshot.path)) !== snapshot.sha256) {
    throw new Error(`Source changed during staged oracle construction: ${snapshot.path}`);
  }
}
function writeArtifactsAtomically(outputs: readonly (readonly [string, unknown])[]): void {
  const staged = outputs.map(([path, value], index) => {
    const temporary = `${path}.tmp-${process.pid}-${index}`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
    return { path, temporary };
  });
  try { for (const item of staged) renameSync(item.temporary, item.path); }
  catch (error) { staged.forEach((item) => rmSync(item.temporary, { force: true })); throw error; }
}
function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const canonical = (path: string): string => existsSync(path) ? realpathSync(path) : resolve(dirname(path), path.split("/").at(-1)!);
  const sourceSet = new Set(sources.map(canonical));
  const outputSet = new Set(outputs.map(canonical));
  if (sourceSet.size !== sources.length || outputSet.size !== outputs.length
    || [...outputSet].some((path) => sourceSet.has(path))) throw new Error("Staged oracle sources and outputs must be distinct");
}
function assertNoLeakage(value: unknown): void {
  const visit = (candidate: unknown, path = "artifact"): void => {
    if (Array.isArray(candidate)) { candidate.forEach((nested, index) => visit(nested, `${path}[${index}]`)); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (normalized !== "actorfree" && ["actor", "wallet", "outcome", "return", "pnl", "profit", "future"]
        .some((term) => normalized.includes(term))) throw new Error(`${path}.${key} is forbidden in staged oracle evidence`);
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value);
}
function fileIdentity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}
function string(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function raw(value: unknown, field: string): string { if (typeof value !== "string" || !/^\d+$/u.test(value)) throw new Error(`${field} must be raw integer text`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`); return value as number; }
function address(value: unknown, field: string): Address { if (typeof value !== "string") throw new Error(`${field} must be an address`); try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); } }
function invalid(field: string): never { throw new Error(`${field} is invalid`); }

export function main(): void {
  const stagedPlanPath = process.argv[2] ?? "data/research/searcher-staged-entry-development-v1.json";
  const baseEntryManifestPath = process.argv[3] ?? "data/oracle/searcher-repeat-confirmation-development-v1-entry.json";
  const oracleManifestOutputPath = process.argv[4] ?? "data/oracle/searcher-staged-entry-development-v1-adds.json";
  const attributionOutputPath = process.argv[5] ?? "data/oracle/searcher-staged-entry-development-v1-add-attribution.json";
  const built = buildSearcherStagedEntryOracleCases({
    stagedPlanPath, baseEntryManifestPath, oracleManifestOutputPath, attributionOutputPath,
  });
  process.stdout.write(`${JSON.stringify({
    oracleManifestOutputPath: resolve(oracleManifestOutputPath),
    attributionOutputPath: resolve(attributionOutputPath),
    summary: built.attribution.summary,
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
