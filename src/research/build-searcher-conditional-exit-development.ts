import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  ORACLE_STATUSES,
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitManifest,
} from "../oracle/types.js";
import type {
  RepeatConfirmationTrajectoryCase,
  RepeatConfirmationTrajectoryManifest,
  RepeatConfirmationTrajectoryObservation,
} from "./build-searcher-repeat-confirmation-trajectories.js";

export const CONDITIONAL_EXIT_CONFIGURATION_SHA256 =
  "03fb41c50052e8ecf63d9f54c3af581d99ae5c733cf7823f76e713ef9d14dd5c";

const EXPECTED_PAIRS = 31;
const EXPECTED_CASES = EXPECTED_PAIRS * 2;
const POST_BUY_STATUSES = new Set(["complete", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const POLICY_KEYS = [
  "gate_break_2_min20_cap150",
  "gate_break_3_min30_cap150",
  "activity_expiry_50_cap300",
  "activity_expiry_100_cap300",
] as const;

export type ConditionalExitPolicyKey = typeof POLICY_KEYS[number];

interface ConfigurationPolicy {
  readonly key: ConditionalExitPolicyKey;
  readonly kind: "consecutive_gate_failure" | "state_changing_activity_expiry";
  readonly minimumHoldBlocks?: number;
  readonly requiredConsecutiveFailures?: number;
  readonly expiryBlocks?: number;
  readonly maximumHoldBlocks: number;
}

interface EntryAcquisition {
  readonly input: OracleCase;
  readonly tokenReceivedRaw: string;
}

export interface ConditionalExitPolicyAssignment {
  readonly policyKey: ConditionalExitPolicyKey;
  readonly exitOffsetBlocks: number;
  readonly exitBlockNumber: number;
  readonly selectedExitCaseId: string;
  readonly controlExitCaseId: string;
  readonly trigger: "consecutive_gate_failure" | "activity_expiry" | "maximum_hold_cap";
}

export interface ConditionalExitPairAssignment {
  readonly pairId: string;
  readonly entryBlockNumber: number;
  readonly selectedEntryCaseId: string;
  readonly controlEntryCaseId: string;
  readonly assignments: readonly ConditionalExitPolicyAssignment[];
}

export interface ConditionalExitPolicySidecar {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly source: {
    readonly configurationPath: string;
    readonly configurationSha256: typeof CONDITIONAL_EXIT_CONFIGURATION_SHA256;
    readonly trajectoryPath: string;
    readonly trajectorySha256: string;
    readonly entryManifestPath: string;
    readonly entryManifestSha256: string;
    readonly entryReportPath: string;
    readonly entryReportSha256: string;
    readonly stabilityCheck: "file_identity_digest_before_after";
  };
  readonly policies: readonly ConfigurationPolicy[];
  readonly pairs: readonly ConditionalExitPairAssignment[];
}

export interface BuildConditionalExitDevelopmentInput {
  readonly configurationPath: string;
  readonly trajectoryPath: string;
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly exitManifestOutputPath: string;
  readonly policySidecarOutputPath: string;
}

export interface BuiltConditionalExitDevelopment {
  readonly exitManifest: OracleExitManifest;
  readonly policySidecar: ConditionalExitPolicySidecar;
}

/** Builds frozen dynamic exit inputs from public trajectories without RPC or return inspection. */
export function buildSearcherConditionalExitDevelopment(
  input: BuildConditionalExitDevelopmentInput,
): BuiltConditionalExitDevelopment {
  const paths = Object.fromEntries(Object.entries(input).map(([key, path]) => [key, resolve(path)])) as unknown as {
    [K in keyof BuildConditionalExitDevelopmentInput]: string;
  };
  const sources = [paths.configurationPath, paths.trajectoryPath, paths.entryManifestPath, paths.entryReportPath];
  const outputs = [paths.exitManifestOutputPath, paths.policySidecarOutputPath];
  assertDistinctArtifacts(sources, outputs);
  const snapshots = sources.map(snapshot);
  const [configurationSnapshot, trajectorySnapshot, entryManifestSnapshot, entryReportSnapshot] = snapshots;
  const policies = parseConfiguration(configurationSnapshot!);
  const trajectory = parseTrajectory(trajectorySnapshot!.value);
  const entryManifest = parseOracleManifest(entryManifestSnapshot!.value);
  const acquisitions = parseEntryReport(entryReportSnapshot!.value, entryManifest.cases);
  validateSourceBindings(configurationSnapshot!, trajectorySnapshot!, entryManifestSnapshot!, entryReportSnapshot!);
  validateTrajectoryAgainstEntries(trajectory.cases, entryManifest.cases);

  const trajectoryPairs = pairTrajectories(trajectory.cases);
  const entries = new Map(entryManifest.cases.map((candidate) => [candidate.caseId, candidate]));
  const exitCases = new Map<string, OracleExitCase>();
  const pairAssignments: ConditionalExitPairAssignment[] = [];
  for (const pair of trajectoryPairs) {
    const selectedEntry = entries.get(pair.selected.caseId)!;
    const controlEntry = entries.get(pair.control.caseId)!;
    const assignments: ConditionalExitPolicyAssignment[] = [];
    for (const policy of policies) {
      const derived = deriveExit(pair.selected.observations, policy);
      const selectedExit = addExitCase(exitCases, selectedEntry, acquisitions.get(selectedEntry.caseId)!, derived.offset);
      const controlExit = addExitCase(exitCases, controlEntry, acquisitions.get(controlEntry.caseId)!, derived.offset);
      assignments.push({
        policyKey: policy.key,
        exitOffsetBlocks: derived.offset,
        exitBlockNumber: pair.selected.entryBlockNumber + derived.offset,
        selectedExitCaseId: selectedExit.caseId,
        controlExitCaseId: controlExit.caseId,
        trigger: derived.trigger,
      });
    }
    pairAssignments.push({
      pairId: pair.pairId,
      entryBlockNumber: pair.selected.entryBlockNumber,
      selectedEntryCaseId: pair.selected.caseId,
      controlEntryCaseId: pair.control.caseId,
      assignments,
    });
  }
  const exitManifest = parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    cases: [...exitCases.values()].sort((left, right) => left.exitBlockNumber - right.exitBlockNumber
      || left.caseId.localeCompare(right.caseId)),
  });
  const policySidecar: ConditionalExitPolicySidecar = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    source: {
      configurationPath: paths.configurationPath,
      configurationSha256: CONDITIONAL_EXIT_CONFIGURATION_SHA256,
      trajectoryPath: paths.trajectoryPath,
      trajectorySha256: trajectorySnapshot!.sha256,
      entryManifestPath: paths.entryManifestPath,
      entryManifestSha256: entryManifestSnapshot!.sha256,
      entryReportPath: paths.entryReportPath,
      entryReportSha256: entryReportSnapshot!.sha256,
      stabilityCheck: "file_identity_digest_before_after",
    },
    policies,
    pairs: pairAssignments,
  };
  assertNoLeakage(policySidecar);
  snapshots.forEach(assertStable);
  writeOutputsAtomically([
    [paths.exitManifestOutputPath, exitManifest],
    [paths.policySidecarOutputPath, policySidecar],
  ]);
  return { exitManifest, policySidecar };
}

function deriveExit(
  observations: readonly RepeatConfirmationTrajectoryObservation[],
  policy: ConfigurationPolicy,
): { readonly offset: number; readonly trigger: ConditionalExitPolicyAssignment["trigger"] } {
  if (policy.kind === "consecutive_gate_failure") {
    let consecutive = 0;
    for (const observation of observations) {
      if (observation.offsetBlocks === 0) continue;
      consecutive = observation.gatePredicates?.passesAll === true ? 0 : consecutive + 1;
      if (observation.offsetBlocks >= policy.minimumHoldBlocks!
        && consecutive >= policy.requiredConsecutiveFailures!) {
        return { offset: observation.offsetBlocks, trigger: "consecutive_gate_failure" };
      }
      if (observation.offsetBlocks >= policy.maximumHoldBlocks) {
        return { offset: policy.maximumHoldBlocks, trigger: "maximum_hold_cap" };
      }
    }
  } else {
    let lastImpulseOffset = 0;
    for (const observation of observations) {
      if (observation.offsetBlocks === 0) continue;
      if (observation.gatePredicates?.passesAll === true && observation.intervalActivity.swaps > 0) {
        lastImpulseOffset = observation.offsetBlocks;
      }
      if (observation.offsetBlocks - lastImpulseOffset >= policy.expiryBlocks!) {
        return { offset: observation.offsetBlocks, trigger: "activity_expiry" };
      }
      if (observation.offsetBlocks >= policy.maximumHoldBlocks) {
        return { offset: policy.maximumHoldBlocks, trigger: "maximum_hold_cap" };
      }
    }
  }
  throw new Error(`Trajectory does not cover policy ${policy.key}`);
}

function addExitCase(
  cases: Map<string, OracleExitCase>,
  entry: OracleCase,
  acquisition: EntryAcquisition,
  offset: number,
): OracleExitCase {
  const caseId = `${entry.caseId}-exit-b${offset}`;
  const candidate: OracleExitCase = {
    caseId,
    ammVersion: entry.ammVersion,
    entryBlockNumber: entry.blockNumber,
    exitBlockNumber: entry.blockNumber + offset,
    poolAddress: entry.poolAddress,
    tokenAddress: entry.tokenAddress,
    quoteAddress: entry.quoteAddress,
    tokenAmountRaw: acquisition.tokenReceivedRaw,
    ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }),
    horizonKey: `b${offset}`,
  };
  const old = cases.get(caseId);
  if (old !== undefined && JSON.stringify(old) !== JSON.stringify(candidate)) {
    throw new Error(`Conflicting deduplicated exit identity ${caseId}`);
  }
  cases.set(caseId, candidate);
  return candidate;
}

function parseConfiguration(snapshot: Snapshot): ConfigurationPolicy[] {
  if (snapshot.sha256 !== CONDITIONAL_EXIT_CONFIGURATION_SHA256) {
    throw new Error("Configuration is not the exact frozen conditional-exit development artifact");
  }
  const root = record(snapshot.value, "conditional-exit configuration");
  if (root.schemaVersion !== 1
    || root.status !== "frozen_before_any_conditional_exit_manifest_materialization_or_dynamic_exit_query"
    || root.developmentOnly !== true || root.promotionEligible !== false || !Array.isArray(root.policies)) {
    throw new Error("Conditional-exit configuration contract mismatch");
  }
  const policies = root.policies.map((value, index): ConfigurationPolicy => {
    const row = record(value, `configuration.policies[${index}]`);
    const key = POLICY_KEYS.includes(row.key as ConditionalExitPolicyKey)
      ? row.key as ConditionalExitPolicyKey : invalid(`configuration.policies[${index}].key`);
    if (key === "gate_break_2_min20_cap150") return exactPolicy(row, {
      key, kind: "consecutive_gate_failure", minimumHoldBlocks: 20,
      requiredConsecutiveFailures: 2, maximumHoldBlocks: 150,
    });
    if (key === "gate_break_3_min30_cap150") return exactPolicy(row, {
      key, kind: "consecutive_gate_failure", minimumHoldBlocks: 30,
      requiredConsecutiveFailures: 3, maximumHoldBlocks: 150,
    });
    if (key === "activity_expiry_50_cap300") return exactPolicy(row, {
      key, kind: "state_changing_activity_expiry", expiryBlocks: 50, maximumHoldBlocks: 300,
    });
    return exactPolicy(row, {
      key, kind: "state_changing_activity_expiry", expiryBlocks: 100, maximumHoldBlocks: 300,
    });
  });
  if (policies.length !== POLICY_KEYS.length || new Set(policies.map((policy) => policy.key)).size !== POLICY_KEYS.length
    || POLICY_KEYS.some((key) => !policies.some((policy) => policy.key === key))) {
    throw new Error("Conditional-exit configuration must contain the exact four-policy grid");
  }
  const counterfactual = record(root.counterfactualContract, "configuration.counterfactualContract");
  if (counterfactual.controlExitTiming
    !== "apply the selected token's exact pair-relative exit offset to its contemporaneous control") {
    throw new Error("Conditional-exit matched-control timing contract mismatch");
  }
  return policies;
}

function exactPolicy(row: Record<string, unknown>, expected: ConfigurationPolicy): ConfigurationPolicy {
  if (Object.keys(row).length !== Object.keys(expected).length
    || Object.entries(expected).some(([key, value]) => row[key] !== value)) {
    throw new Error(`Frozen policy ${expected.key} mismatch`);
  }
  return expected;
}

function parseTrajectory(value: unknown): RepeatConfirmationTrajectoryManifest {
  assertNoLeakage(value);
  const root = record(value, "trajectory manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || root.developmentOnly !== true
    || root.promotionEligible !== false || !Array.isArray(root.cases) || root.cases.length !== EXPECTED_CASES) {
    throw new Error("Trajectory manifest contract mismatch");
  }
  return value as RepeatConfirmationTrajectoryManifest;
}

function parseEntryReport(value: unknown, entries: readonly OracleCase[]): ReadonlyMap<string, EntryAcquisition> {
  const root = record(value, "entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID
    || root.sourceManifestSha256 !== manifestCasesSha256(entries) || !Array.isArray(root.results)) {
    throw new Error("Entry report envelope mismatch");
  }
  const entryById = new Map(entries.map((entry) => [entry.caseId, entry]));
  const results = new Map<string, EntryAcquisition>();
  for (let index = 0; index < root.results.length; index += 1) {
    const row = record(root.results[index], `entryReport.results[${index}]`) as unknown as OracleCaseResult;
    if (!ORACLE_STATUSES.includes(row.status)) throw new Error(`Invalid entry status at result ${index}`);
    const expected = entryById.get(row.input.caseId);
    if (expected === undefined || JSON.stringify(row.input) !== JSON.stringify(expected) || results.has(row.input.caseId)) {
      throw new Error(`Entry result identity mismatch at result ${index}`);
    }
    if (!POST_BUY_STATUSES.has(row.status) || !positiveRaw(row.tokenReceivedRaw)) {
      throw new Error(`Entry ${row.input.caseId} has no exact positive token acquisition`);
    }
    results.set(row.input.caseId, { input: expected, tokenReceivedRaw: row.tokenReceivedRaw });
  }
  if (results.size !== entries.length) throw new Error("Entry report is incomplete");
  return results;
}

function validateSourceBindings(
  configuration: Snapshot,
  trajectory: Snapshot,
  entryManifest: Snapshot,
  entryReport: Snapshot,
): void {
  const root = record(configuration.value, "configuration");
  const sources = record(root.sources, "configuration.sources");
  const expected = [
    ["publicTrajectories", trajectory.sha256],
    ["entryManifest", entryManifest.sha256],
    ["entryReport", entryReport.sha256],
  ] as const;
  for (const [key, sha256] of expected) {
    const row = record(sources[key], `configuration.sources.${key}`);
    if (row.sha256 !== sha256) throw new Error(`Configuration source binding mismatch for ${key}`);
  }
}

function validateTrajectoryAgainstEntries(
  trajectories: readonly RepeatConfirmationTrajectoryCase[],
  entries: readonly OracleCase[],
): void {
  const byId = new Map(entries.map((entry) => [entry.caseId, entry]));
  const seen = new Set<string>();
  for (const trajectory of trajectories) {
    const entry = byId.get(trajectory.caseId);
    if (entry === undefined || seen.has(trajectory.caseId)
      || trajectory.entryBlockNumber !== entry.blockNumber || trajectory.ammVersion !== entry.ammVersion
      || !sameAddress(trajectory.poolAddress, entry.poolAddress)
      || !sameAddress(trajectory.tokenAddress, entry.tokenAddress)) {
      throw new Error(`Trajectory/entry identity mismatch for ${trajectory.caseId}`);
    }
    validateObservations(trajectory);
    seen.add(trajectory.caseId);
  }
  if (seen.size !== entries.length) throw new Error("Trajectory/entry case sets differ");
}

function validateObservations(trajectory: RepeatConfirmationTrajectoryCase): void {
  if (trajectory.observations.length !== 31) throw new Error(`Trajectory length mismatch for ${trajectory.caseId}`);
  for (let index = 0; index < trajectory.observations.length; index += 1) {
    const observation = trajectory.observations[index]!;
    const expectedOffset = index * 10;
    if (observation.offsetBlocks !== expectedOffset
      || observation.blockNumber !== trajectory.entryBlockNumber + expectedOffset) {
      throw new Error(`Trajectory cadence mismatch for ${trajectory.caseId}`);
    }
  }
}

function pairTrajectories(cases: readonly RepeatConfirmationTrajectoryCase[]): readonly {
  readonly pairId: string;
  readonly selected: RepeatConfirmationTrajectoryCase;
  readonly control: RepeatConfirmationTrajectoryCase;
}[] {
  const groups = new Map<string, RepeatConfirmationTrajectoryCase[]>();
  for (const candidate of cases) groups.set(candidate.pairId, [...(groups.get(candidate.pairId) ?? []), candidate]);
  if (groups.size !== EXPECTED_PAIRS) throw new Error("Trajectory pair count mismatch");
  return [...groups.entries()].map(([pairId, group]) => {
    const selected = group.filter((candidate) => candidate.role === "selected");
    const controls = group.filter((candidate) => candidate.role === "control");
    if (selected.length !== 1 || controls.length !== 1
      || selected[0]!.entryBlockNumber !== controls[0]!.entryBlockNumber) {
      throw new Error(`Malformed trajectory pair ${pairId}`);
    }
    return { pairId, selected: selected[0]!, control: controls[0]! };
  }).sort((left, right) => left.selected.entryBlockNumber - right.selected.entryBlockNumber
    || left.pairId.localeCompare(right.pairId));
}

interface Snapshot {
  readonly path: string;
  readonly value: unknown;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly identity: string;
}

function snapshot(path: string): Snapshot {
  const bytes = readFileSync(path);
  return {
    path,
    value: JSON.parse(bytes.toString("utf8")) as unknown,
    bytes,
    sha256: hash(bytes),
    identity: fileIdentity(path),
  };
}

function assertStable(snapshot: Snapshot): void {
  if (snapshot.identity !== fileIdentity(snapshot.path) || snapshot.sha256 !== hash(readFileSync(snapshot.path))) {
    throw new Error(`Conditional-exit source changed during build: ${snapshot.path}`);
  }
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  const all = [...sources, ...outputs];
  for (let index = 0; index < all.length; index += 1) {
    for (let other = index + 1; other < all.length; other += 1) {
      if (!samePath(all[index]!, all[other]!)) continue;
      if (index < sources.length && other < sources.length) throw new Error("Conditional-exit sources may not alias");
      if (index < sources.length) throw new Error("Conditional-exit output may not overwrite a source");
      throw new Error("Conditional-exit outputs must be distinct");
    }
  }
}

function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  return existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right);
}

function writeOutputsAtomically(outputs: readonly (readonly [string, unknown])[]): void {
  const staged = outputs.map(([path, value], index) => {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${process.pid}-${index}`;
    rmSync(temporary, { force: true });
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    return { path, temporary };
  });
  try { for (const item of staged) renameSync(item.temporary, item.path); }
  catch (error) { staged.forEach((item) => rmSync(item.temporary, { force: true })); throw error; }
}

function assertNoLeakage(value: unknown): void {
  const visit = (candidate: unknown, path = "artifact"): void => {
    if (Array.isArray(candidate)) { candidate.forEach((nested, index) => visit(nested, `${path}[${index}]`)); return; }
    if (candidate === null || typeof candidate !== "object") return;
    for (const [key, nested] of Object.entries(candidate)) {
      const normalized = key.toLowerCase().replaceAll("_", "");
      if (["actor", "wallet", "outcome", "return", "pnl", "future"].some((term) => normalized.includes(term))) {
        throw new Error(`${path}.${key} is forbidden in conditional-exit policy artifacts`);
      }
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function positiveRaw(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/u.test(value) && BigInt(value) > 0n;
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function fileIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function hash(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function invalid(field: string): never {
  throw new Error(`${field} is invalid`);
}

export function main(): void {
  const configurationPath = process.argv[2] ?? "config/searcher-conditional-exit-development-v1.json";
  const trajectoryPath = process.argv[3] ?? "data/research/searcher-repeat-confirmation-trajectories-development-v1.json";
  const entryManifestPath = process.argv[4] ?? "data/oracle/searcher-repeat-confirmation-development-v1-entry.json";
  const entryReportPath = process.argv[5] ?? "data/oracle/searcher-repeat-confirmation-development-v1-entry-report.json";
  const exitManifestOutputPath = process.argv[6] ?? "data/oracle/searcher-conditional-exit-development-v1.json";
  const policySidecarOutputPath = process.argv[7] ?? "data/research/searcher-conditional-exit-development-v1-sidecar.json";
  const built = buildSearcherConditionalExitDevelopment({
    configurationPath,
    trajectoryPath,
    entryManifestPath,
    entryReportPath,
    exitManifestOutputPath,
    policySidecarOutputPath,
  });
  process.stdout.write(`${JSON.stringify({
    exitManifestOutputPath: resolve(exitManifestOutputPath),
    policySidecarOutputPath: resolve(policySidecarOutputPath),
    uniqueExitCases: built.exitManifest.cases.length,
    policyAssignments: built.policySidecar.pairs.length * built.policySidecar.policies.length * 2,
  }, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
