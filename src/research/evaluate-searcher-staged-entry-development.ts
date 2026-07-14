import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import type { BlockFeeIndex } from "../oracle/index-block-fees.js";
import type { OracleCaseResult, OracleExitResult, OracleTransactionResult } from "../oracle/types.js";
import type { StagedExitAttributionSidecar, StagedExitPlanAttribution } from "./build-searcher-staged-entry-exits.js";

const RESERVED = 70_000_000_000_000_000n;
const GAS_MULTIPLIER_BPS = 20_000n;
const ITERATIONS = 10_000;
const POLICIES = ["public-pyramid-1b", "public-pyramid-10b"] as const;
type Policy = typeof POLICIES[number];

interface CaseOutcome {
  readonly planId: string;
  readonly policyId: Policy;
  readonly pairId: string;
  readonly role: "selected" | "control";
  readonly entryBlock: number;
  readonly exitBlock: number;
  readonly exitStatus: string;
  readonly reservedCapitalRaw: string;
  readonly deployedCapitalRaw: string;
  readonly idleCapitalRaw: string;
  readonly unspentAcquisitionCapitalRaw: string;
  readonly exitProceedsRaw: string;
  readonly acquisitionGasRaw: string;
  readonly exitGasRaw: string;
  readonly totalGasRaw: string;
  readonly afterGasPnlRaw: string;
  readonly afterGasReturnBps: number;
}

interface Metric {
  readonly meanBps: number;
  readonly medianBps: number;
  readonly leaveBestFiveMeanBps: number;
  readonly minimumBps: number;
  readonly maximumBps: number;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly bootstrap95: { readonly lowerBps: number; readonly upperBps: number; readonly iterations: 10_000 };
}

interface Summary {
  readonly pairs: number;
  readonly selected: Metric;
  readonly control: Metric;
  readonly matchedDelta: Metric;
}

export interface StagedEntryDevelopmentEvaluation {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly promotionEligible: false;
  readonly source: Readonly<Record<string, { readonly path: string; readonly sha256: string }>>;
  readonly configuration: {
    readonly reservedCapitalRawPerCase: "70000000000000000";
    readonly gasMultiplierBps: 20_000;
    readonly bootstrapIterations: 10_000;
    readonly deterministicSellFailureAccounting: "zero_proceeds_plus_attempted_gas";
    readonly ownImpactStressStillRequired: true;
  };
  readonly caseOutcomes: readonly CaseOutcome[];
  readonly summaries: Readonly<Record<string, Summary>>;
  readonly verdicts: readonly { readonly policyId: Policy; readonly passed: boolean; readonly failedRequirements: readonly string[] }[];
  readonly passingPolicies: readonly Policy[];
}

export function evaluateSearcherStagedEntryDevelopment(input: {
  readonly exitAttributionPath: string;
  readonly baseEntryReportPath: string;
  readonly addEntryReportPath: string;
  readonly exitReportPath: string;
  readonly baseBlockFeePath: string;
  readonly stagedBlockFeePath: string;
  readonly outputPath: string;
  readonly generatedAt?: number;
}): StagedEntryDevelopmentEvaluation {
  const paths = {
    exitAttributionPath: resolve(input.exitAttributionPath),
    baseEntryReportPath: resolve(input.baseEntryReportPath),
    addEntryReportPath: resolve(input.addEntryReportPath),
    exitReportPath: resolve(input.exitReportPath),
    baseBlockFeePath: resolve(input.baseBlockFeePath),
    stagedBlockFeePath: resolve(input.stagedBlockFeePath),
    outputPath: resolve(input.outputPath),
  };
  const values = new Map(Object.values(paths).filter((path) => path !== paths.outputPath).map((path) => {
    const bytes = readFileSync(path); return [path, { bytes, value: JSON.parse(bytes.toString("utf8")), sha256: digest(bytes) }];
  }));
  const sidecar = parseSidecar(values.get(paths.exitAttributionPath)!.value);
  validateSidecarSources(sidecar, paths as Record<string, string>, values);
  const baseResults = parseEntryResults(values.get(paths.baseEntryReportPath)!.value, "base report");
  const addResults = parseEntryResults(values.get(paths.addEntryReportPath)!.value, "add report");
  const exitResults = parseExitResults(values.get(paths.exitReportPath)!.value);
  const fees = mergeFees(values.get(paths.baseBlockFeePath)!.value, values.get(paths.stagedBlockFeePath)!.value);
  const outcomes = sidecar.plans.map((plan) => evaluatePlan(plan, baseResults, addResults, exitResults, fees));
  const pairOrder = [...new Map(outcomes.map((row) => [row.pairId, row.entryBlock])).entries()]
    .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0])).map(([pairId]) => pairId);
  if (pairOrder.length !== 31) throw new Error("Evaluation must contain 31 chronological pairs");
  const early = new Set(pairOrder.slice(0, 15));
  const late = new Set(pairOrder.slice(15));
  const summaries: Record<string, Summary> = {};
  for (const policy of POLICIES) {
    const rows = outcomes.filter((row) => row.policyId === policy);
    summaries[`${policy}:all`] = summarizePairs(rows, `${policy}:all`);
    summaries[`${policy}:early`] = summarizePairs(rows.filter((row) => early.has(row.pairId)), `${policy}:early`);
    summaries[`${policy}:late`] = summarizePairs(rows.filter((row) => late.has(row.pairId)), `${policy}:late`);
  }
  const verdicts = POLICIES.map((policy) => verdict(policy, summaries));
  const generatedAt = input.generatedAt ?? Date.now();
  const report: StagedEntryDevelopmentEvaluation = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt,
    developmentOnly: true,
    promotionEligible: false,
    source: Object.fromEntries(Object.entries(paths).filter(([key]) => key !== "outputPath").map(([key, path]) => [key, { path, sha256: values.get(path)!.sha256 }])),
    configuration: {
      reservedCapitalRawPerCase: "70000000000000000",
      gasMultiplierBps: 20_000,
      bootstrapIterations: ITERATIONS,
      deterministicSellFailureAccounting: "zero_proceeds_plus_attempted_gas",
      ownImpactStressStillRequired: true,
    },
    caseOutcomes: outcomes,
    summaries,
    verdicts,
    passingPolicies: verdicts.filter((row) => row.passed).map((row) => row.policyId),
  };
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function evaluatePlan(
  plan: StagedExitPlanAttribution,
  baseResults: ReadonlyMap<string, OracleCaseResult>,
  addResults: ReadonlyMap<string, OracleCaseResult>,
  exitResults: ReadonlyMap<string, OracleExitResult>,
  fees: ReadonlyMap<number, bigint>,
): CaseOutcome {
  const acquisitions = plan.acquisitionCaseIds.map((caseId) => baseResults.get(caseId) ?? addResults.get(caseId));
  if (acquisitions.some((row) => row === undefined)) throw new Error(`Missing acquisition result for ${plan.planId}`);
  let acquisitionGas = 0n;
  let unspent = 0n;
  for (const result of acquisitions as OracleCaseResult[]) {
    const gas = gasUsed(result.transactions, new Set(["approve_quote", "buy"]));
    const fee = fees.get(result.input.blockNumber);
    if (fee === undefined) throw new Error(`Missing fee for acquisition block ${result.input.blockNumber}`);
    acquisitionGas += gasCost(gas, fee);
    const spent = result.quoteSpentRaw === null ? 0n : BigInt(result.quoteSpentRaw);
    unspent += BigInt(result.amountInRaw) - spent;
  }
  const exit = exitResults.get(plan.exitCaseId);
  if (exit === undefined || exit.input.exitBlockNumber !== plan.exitBlock || exit.input.tokenAmountRaw !== plan.totalTokenAmountRaw) {
    throw new Error(`Exit identity mismatch for ${plan.planId}`);
  }
  if (exit.status === "setup_failed" || ["unsupported_quote_asset", "balance_layout_unsupported", "balance_seed_failed"].includes(exit.status)) {
    throw new Error(`Unresolved exit ${exit.input.caseId}: ${exit.status}`);
  }
  const exitGasUnits = gasUsed(exit.transactions, new Set(["approve_token", "sell"]), exit.status === "invalid_deployment");
  const exitFee = fees.get(exit.input.exitBlockNumber);
  if (exitFee === undefined) throw new Error(`Missing fee for exit block ${exit.input.exitBlockNumber}`);
  const exitGas = gasCost(exitGasUnits, exitFee);
  const proceeds = exit.status === "complete" && exit.wethRecoveredRaw !== null ? BigInt(exit.wethRecoveredRaw) : 0n;
  const idle = BigInt(plan.idleCapitalRaw);
  const totalGas = acquisitionGas + exitGas;
  const pnl = idle + unspent + proceeds - RESERVED - totalGas;
  const entryBlock = (acquisitions[0] as OracleCaseResult).input.blockNumber;
  return {
    planId: plan.planId, policyId: plan.policyId, pairId: plan.pairId, role: plan.role,
    entryBlock, exitBlock: plan.exitBlock, exitStatus: exit.status,
    reservedCapitalRaw: RESERVED.toString(), deployedCapitalRaw: plan.deployedCapitalRaw, idleCapitalRaw: plan.idleCapitalRaw,
    unspentAcquisitionCapitalRaw: unspent.toString(), exitProceedsRaw: proceeds.toString(),
    acquisitionGasRaw: acquisitionGas.toString(), exitGasRaw: exitGas.toString(), totalGasRaw: totalGas.toString(),
    afterGasPnlRaw: pnl.toString(), afterGasReturnBps: bps(pnl, RESERVED),
  };
}

function summarizePairs(rows: readonly CaseOutcome[], seed: string): Summary {
  const grouped = new Map<string, CaseOutcome[]>();
  rows.forEach((row) => grouped.set(row.pairId, [...(grouped.get(row.pairId) ?? []), row]));
  const pairs = [...grouped.entries()].map(([pairId, values]) => {
    const selected = values.find((row) => row.role === "selected");
    const control = values.find((row) => row.role === "control");
    if (values.length !== 2 || selected === undefined || control === undefined) throw new Error(`Incomplete matched pair ${pairId}`);
    return { pairId, selected: selected.afterGasReturnBps, control: control.afterGasReturnBps,
      delta: selected.afterGasReturnBps - control.afterGasReturnBps };
  });
  return {
    pairs: pairs.length,
    selected: metric(pairs.map((row) => row.selected), `${seed}:selected`),
    control: metric(pairs.map((row) => row.control), `${seed}:control`),
    matchedDelta: metric(pairs.map((row) => row.delta), `${seed}:delta`),
  };
}

function metric(values: readonly number[], seed: string): Metric {
  if (values.length <= 5) throw new Error("Metric requires more than five cases");
  const sorted = [...values].sort((a, b) => a - b);
  const random = seededRandom(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw += 1) sum += values[Math.floor(random() * values.length)]!;
    samples.push(sum / values.length);
  }
  samples.sort((a, b) => a - b);
  return {
    meanBps: mean(sorted), medianBps: median(sorted), leaveBestFiveMeanBps: mean(sorted.slice(0, -5)),
    minimumBps: sorted[0]!, maximumBps: sorted.at(-1)!, positiveCount: sorted.filter((value) => value > 0).length,
    negativeCount: sorted.filter((value) => value < 0).length,
    bootstrap95: { lowerBps: percentile(samples, 0.025), upperBps: percentile(samples, 0.975), iterations: ITERATIONS },
  };
}

function verdict(policyId: Policy, summaries: Readonly<Record<string, Summary>>): { policyId: Policy; passed: boolean; failedRequirements: string[] } {
  const all = summaries[`${policyId}:all`]!; const early = summaries[`${policyId}:early`]!; const late = summaries[`${policyId}:late`]!;
  const failed: string[] = [];
  const check = (name: string, value: number): void => { if (!(value > 0)) failed.push(name); };
  for (const [name, row] of [["selected", all.selected], ["matched", all.matchedDelta]] as const) {
    check(`${name}.mean`, row.meanBps); check(`${name}.median`, row.medianBps);
    check(`${name}.leaveBestFive`, row.leaveBestFiveMeanBps); check(`${name}.bootstrapLower`, row.bootstrap95.lowerBps);
  }
  for (const [name, summary] of [["early", early], ["late", late]] as const) {
    check(`${name}.selected.mean`, summary.selected.meanBps); check(`${name}.selected.median`, summary.selected.medianBps);
  }
  return { policyId, passed: failed.length === 0, failedRequirements: failed };
}

function parseSidecar(value: unknown): StagedExitAttributionSidecar {
  const root = value as StagedExitAttributionSidecar;
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || !Array.isArray(root.plans) || root.plans.length !== 124) throw new Error("Exit attribution mismatch");
  return root;
}
function validateSidecarSources(sidecar: StagedExitAttributionSidecar, paths: Record<string, string>, values: Map<string, { sha256: string }>): void {
  const mapping = [["baseEntryReportPath", "baseEntryReportPath"], ["addEntryReportPath", "addEntryReportPath"]] as const;
  for (const [sidecarKey, pathKey] of mapping) {
    const source = sidecar.source[sidecarKey]; const path = paths[pathKey]!;
    if (source === undefined || source.sha256 !== values.get(path)!.sha256) throw new Error(`Sidecar source mismatch for ${sidecarKey}`);
  }
}
function parseEntryResults(value: unknown, field: string): ReadonlyMap<string, OracleCaseResult> {
  const root = value as { schemaVersion: number; chainId: number; results: OracleCaseResult[] };
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || !Array.isArray(root.results)) throw new Error(`${field} mismatch`);
  return new Map(root.results.map((row) => [row.input.caseId, row]));
}
function parseExitResults(value: unknown): ReadonlyMap<string, OracleExitResult> {
  const root = value as { schemaVersion: number; chainId: number; results: OracleExitResult[] };
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID || !Array.isArray(root.results)) throw new Error("Exit report mismatch");
  return new Map(root.results.map((row) => [row.input.caseId, row]));
}
function mergeFees(...values: unknown[]): ReadonlyMap<number, bigint> {
  const output = new Map<number, bigint>();
  for (const value of values) for (const row of (value as BlockFeeIndex).blocks) {
    const fee = BigInt(row.baseFeePerGasWei); const current = output.get(row.blockNumber);
    if (current !== undefined && current !== fee) throw new Error(`Conflicting fee for block ${row.blockNumber}`);
    output.set(row.blockNumber, fee);
  }
  return output;
}
function gasUsed(transactions: readonly OracleTransactionResult[], stages: ReadonlySet<string>, allowMissing = false): bigint {
  let total = 0n; const seen = new Set<string>();
  for (const row of transactions) if (stages.has(row.stage) && row.submitted) {
    if (row.gasUsed === null) throw new Error(`Missing gas for ${row.stage}`); total += BigInt(row.gasUsed); seen.add(row.stage);
  }
  if (!allowMissing && [...stages].some((stage) => !seen.has(stage))) throw new Error("Required gas stage is absent");
  return total;
}
function gasCost(gas: bigint, fee: bigint): bigint { return gas * fee * GAS_MULTIPLIER_BPS / 10_000n; }
function bps(value: bigint, denominator: bigint): number { return Number(value * 10_000n / denominator); }
function mean(values: readonly number[]): number { return values.reduce((sum, value) => sum + value, 0) / values.length; }
function median(values: readonly number[]): number { const sorted = [...values].sort((a, b) => a - b); const middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2; }
function percentile(values: readonly number[], probability: number): number { return values[Math.min(values.length - 1, Math.max(0, Math.ceil(probability * values.length) - 1))]!; }
function seededRandom(seed: string): () => number { let state = createHash("sha256").update(seed).digest().readUInt32LE(0) || 1; return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; }; }
function digest(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }

export function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 7) throw new Error("Usage: evaluate-searcher-staged-entry-development <exit-attribution> <base-report> <add-report> <exit-report> <base-fees> <staged-fees> <output>");
  const report = evaluateSearcherStagedEntryDevelopment({ exitAttributionPath: args[0]!, baseEntryReportPath: args[1]!, addEntryReportPath: args[2]!, exitReportPath: args[3]!, baseBlockFeePath: args[4]!, stagedBlockFeePath: args[5]!, outputPath: args[6]! });
  process.stdout.write(`${JSON.stringify({ verdicts: report.verdicts, summaries: report.summaries }, null, 2)}\n`);
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
