import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import type { GasAdjustedOutcome, GasAdjustedReport } from "./apply-gas-costs.js";

export interface DevelopmentGridFreeze {
  readonly schemaVersion: 1;
  readonly frozenAt: number;
  readonly status: "development_only";
  readonly notionalUsdE8: string;
  readonly expectedTrainCasesPerPolicy: number;
  readonly entryDelayBlocks: readonly number[];
  readonly holdingPeriodBlocks: readonly number[];
  readonly splitUsedForSelection: "train";
  readonly sealedSplits: readonly ["validation", "test"];
  readonly bootstrap: { readonly replicates: number; readonly unit: "whole_case"; readonly seed: string };
  readonly gasScenarios: { readonly historicalBaseFeeMultipliersBps: readonly number[] };
}

export interface DevelopmentGridScenario {
  readonly entryDelayBlocks: number;
  readonly gasMultiplierBps: number;
  readonly report: GasAdjustedReport;
}

interface PolicyMetrics {
  readonly cases: number;
  readonly resolvedCases: number;
  readonly unresolvedCases: number;
  readonly totalNetPnlUsdE8: string;
  readonly meanNetReturnBps: number;
  readonly medianNetReturnBps: number;
  readonly bestNetPnlUsdE8: string;
  readonly leaveBestOutTotalNetPnlUsdE8: string;
  readonly chronologicalTercileMeanNetReturnBps: readonly [number, number, number];
  readonly bootstrapMeanNetReturnBpsCi95: readonly [number, number];
}

export interface DevelopmentGridPolicyEvaluation {
  readonly entryDelayBlocks: number;
  readonly holdingPeriodBlocks: number;
  readonly horizonKey: string;
  readonly metricsByGasMultiplierBps: Readonly<Record<string, PolicyMetrics>>;
  readonly criteria: {
    readonly everyCaseResolved: boolean;
    readonly positiveTotalAtAllGasScenarios: boolean;
    readonly positiveMedianAtAllGasScenarios: boolean;
    readonly positiveThreeXLeaveBestOutTotal: boolean;
    readonly positiveThreeXBootstrapLowerMean: boolean;
    readonly positiveThreeXChronologicalTerciles: boolean;
  };
  readonly passes: boolean;
}

export interface DevelopmentGridEvaluation {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: string;
  readonly policies: readonly DevelopmentGridPolicyEvaluation[];
  readonly selectedPolicy: { readonly entryDelayBlocks: number; readonly holdingPeriodBlocks: number; readonly horizonKey: string } | null;
  readonly verdict: "training_policy_selected" | "no_training_policy_passed";
}

function positiveIntegers(values: readonly number[], field: string): void {
  if (values.length === 0 || values.some((value) => !Number.isSafeInteger(value) || value <= 0) || new Set(values).size !== values.length) {
    throw new Error(`${field} must contain unique positive integers`);
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function xorshift32(seed: number): () => number {
  let state = seed || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function bootstrapMeanCi95(values: readonly number[], replicates: number, seed: string): readonly [number, number] {
  if (!Number.isSafeInteger(replicates) || replicates < 100 || replicates > 100_000) {
    throw new Error("bootstrap.replicates must be from 100 to 100000");
  }
  const random = xorshift32(fnv1a(seed));
  const means: number[] = [];
  for (let sample = 0; sample < replicates; sample += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) total += values[Math.floor(random() * values.length)]!;
    means.push(Math.trunc(total / values.length));
  }
  means.sort((left, right) => left - right);
  return [means[Math.floor(replicates * 0.025)]!, means[Math.min(replicates - 1, Math.ceil(replicates * 0.975) - 1)]!];
}

function metrics(rows: readonly GasAdjustedOutcome[], freeze: DevelopmentGridFreeze, context: string): PolicyMetrics {
  if (rows.length < 3) throw new Error(`${context}: at least three whole cases are required`);
  const resolved = rows.filter((row) => row.netPnlUsdE8 !== null && row.netReturnBps !== null);
  if (resolved.length < 3) throw new Error(`${context}: fewer than three resolved outcomes`);
  const ordered = [...resolved].sort((left, right) => left.targetExitAt - right.targetExitAt || left.entryCaseId.localeCompare(right.entryCaseId));
  const pnls = ordered.map((row) => BigInt(row.netPnlUsdE8 as string));
  const returns = ordered.map((row) => row.netReturnBps as number);
  const best = pnls.reduce((highest, value) => value > highest ? value : highest);
  const total = pnls.reduce((sum, value) => sum + value, 0n);
  const terciles = [0, 1, 2].map((tercile) => {
    const from = Math.floor(ordered.length * tercile / 3);
    const to = Math.floor(ordered.length * (tercile + 1) / 3);
    const values = returns.slice(from, to);
    return Math.trunc(values.reduce((sum, value) => sum + value, 0) / values.length);
  }) as unknown as readonly [number, number, number];
  return {
    cases: rows.length,
    resolvedCases: resolved.length,
    unresolvedCases: rows.length - resolved.length,
    totalNetPnlUsdE8: total.toString(),
    meanNetReturnBps: Math.trunc(returns.reduce((sum, value) => sum + value, 0) / returns.length),
    medianNetReturnBps: median(returns),
    bestNetPnlUsdE8: best.toString(),
    leaveBestOutTotalNetPnlUsdE8: (total - best).toString(),
    chronologicalTercileMeanNetReturnBps: terciles,
    bootstrapMeanNetReturnBpsCi95: bootstrapMeanCi95(returns, freeze.bootstrap.replicates, `${freeze.bootstrap.seed}:${context}`),
  };
}

export function evaluateDevelopmentGrid(input: {
  readonly freeze: DevelopmentGridFreeze;
  readonly scenarios: readonly DevelopmentGridScenario[];
}): DevelopmentGridEvaluation {
  positiveIntegers(input.freeze.entryDelayBlocks, "entryDelayBlocks");
  positiveIntegers(input.freeze.holdingPeriodBlocks, "holdingPeriodBlocks");
  positiveIntegers(input.freeze.gasScenarios.historicalBaseFeeMultipliersBps, "gas multipliers");
  if (!Number.isSafeInteger(input.freeze.expectedTrainCasesPerPolicy) || input.freeze.expectedTrainCasesPerPolicy < 3) {
    throw new Error("expectedTrainCasesPerPolicy must be an integer of at least three");
  }
  const scenarioByKey = new Map(input.scenarios.map((scenario) => [`${scenario.entryDelayBlocks}:${scenario.gasMultiplierBps}`, scenario]));
  if (scenarioByKey.size !== input.scenarios.length) throw new Error("Duplicate development-grid scenario");
  const policies = input.freeze.entryDelayBlocks.flatMap((entryDelayBlocks) => input.freeze.holdingPeriodBlocks.map((holdingPeriodBlocks): DevelopmentGridPolicyEvaluation => {
    const horizonKey = `b${holdingPeriodBlocks}`;
    const metricsByGasMultiplierBps: Record<string, PolicyMetrics> = {};
    let expectedIds: readonly string[] | null = null;
    for (const multiplier of input.freeze.gasScenarios.historicalBaseFeeMultipliersBps) {
      const scenario = scenarioByKey.get(`${entryDelayBlocks}:${multiplier}`);
      if (scenario === undefined || scenario.report.effectiveGasPriceMultiplierBps !== multiplier) {
        throw new Error(`Missing or mislabeled scenario ${entryDelayBlocks}:${multiplier}`);
      }
      const rows = scenario.report.outcomes.filter((row) => row.split === "train" && row.horizonKey === horizonKey);
      const ids = rows.map((row) => row.entryCaseId).sort();
      if (new Set(ids).size !== ids.length) throw new Error(`${entryDelayBlocks}:${horizonKey}:${multiplier}: duplicate cases`);
      if (expectedIds !== null && JSON.stringify(ids) !== JSON.stringify(expectedIds)) throw new Error(`${entryDelayBlocks}:${horizonKey}: gas scenarios have different cases`);
      expectedIds = ids;
      metricsByGasMultiplierBps[String(multiplier)] = metrics(rows, input.freeze, `${entryDelayBlocks}:${horizonKey}:${multiplier}`);
    }
    const allMetrics = input.freeze.gasScenarios.historicalBaseFeeMultipliersBps.map((value) => metricsByGasMultiplierBps[String(value)]!);
    const threeX = metricsByGasMultiplierBps["30000"];
    if (threeX === undefined) throw new Error("Frozen grid requires the 30000 bps gas scenario");
    const criteria = {
      everyCaseResolved: allMetrics.every((value) => value.cases === input.freeze.expectedTrainCasesPerPolicy && value.unresolvedCases === 0),
      positiveTotalAtAllGasScenarios: allMetrics.every((value) => BigInt(value.totalNetPnlUsdE8) > 0n),
      positiveMedianAtAllGasScenarios: allMetrics.every((value) => value.medianNetReturnBps > 0),
      positiveThreeXLeaveBestOutTotal: BigInt(threeX.leaveBestOutTotalNetPnlUsdE8) > 0n,
      positiveThreeXBootstrapLowerMean: threeX.bootstrapMeanNetReturnBpsCi95[0] > 0,
      positiveThreeXChronologicalTerciles: threeX.chronologicalTercileMeanNetReturnBps.every((value) => value > 0),
    };
    return { entryDelayBlocks, holdingPeriodBlocks, horizonKey, metricsByGasMultiplierBps, criteria, passes: Object.values(criteria).every(Boolean) };
  }));
  const passing = policies.filter((policy) => policy.passes).sort((left, right) => {
    const pnlDifference = BigInt(right.metricsByGasMultiplierBps["30000"]!.leaveBestOutTotalNetPnlUsdE8) - BigInt(left.metricsByGasMultiplierBps["30000"]!.leaveBestOutTotalNetPnlUsdE8);
    if (pnlDifference !== 0n) return pnlDifference > 0n ? 1 : -1;
    return left.entryDelayBlocks - right.entryDelayBlocks || left.holdingPeriodBlocks - right.holdingPeriodBlocks;
  });
  const selected = passing[0];
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: "Frozen nine-policy training grid; exact after-gas whole-case outcomes; deterministic percentile bootstrap; no validation or test inputs",
    policies,
    selectedPolicy: selected === undefined ? null : {
      entryDelayBlocks: selected.entryDelayBlocks,
      holdingPeriodBlocks: selected.holdingPeriodBlocks,
      horizonKey: selected.horizonKey,
    },
    verdict: selected === undefined ? "no_training_policy_passed" : "training_policy_selected",
  };
}

function parseFreeze(value: unknown): DevelopmentGridFreeze {
  const freeze = value as DevelopmentGridFreeze;
  if (freeze?.schemaVersion !== 1 || freeze.status !== "development_only" || freeze.splitUsedForSelection !== "train") {
    throw new Error("Invalid development-grid freeze");
  }
  return freeze;
}

export function main(): void {
  const directory = resolve(process.argv[2] ?? "data/oracle/delayed-entry-v1");
  const freezePath = resolve(directory, "development-grid-v1.json");
  const expectedHash = readFileSync(resolve(directory, "development-grid-v1.sha256"), "utf8").trim().split(/\s+/u)[0];
  const bytes = readFileSync(freezePath);
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedHash) throw new Error("Development-grid freeze hash mismatch");
  const freeze = parseFreeze(JSON.parse(bytes.toString("utf8")) as unknown);
  const scenarios = freeze.entryDelayBlocks.flatMap((entryDelayBlocks) => freeze.gasScenarios.historicalBaseFeeMultipliersBps.map((gasMultiplierBps) => ({
    entryDelayBlocks,
    gasMultiplierBps,
    report: JSON.parse(readFileSync(resolve(directory, `delay-${entryDelayBlocks}-train-after-gas-${gasMultiplierBps}.json`), "utf8")) as GasAdjustedReport,
  })));
  const report = evaluateDevelopmentGrid({ freeze, scenarios });
  const outputPath = resolve(directory, "development-grid-v1-evaluation.json");
  writeJsonAtomic(outputPath, report);
  console.log(JSON.stringify({ outputPath, verdict: report.verdict, selectedPolicy: report.selectedPolicy }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/evaluate-development-grid.js")) main();
