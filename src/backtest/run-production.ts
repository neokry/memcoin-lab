import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  runBacktestComparisons,
  runProductionBacktest,
  type BacktestPolicy,
  type ProductionBacktestConfig,
  type ProductionCandidate,
} from "./production.js";

interface ProductionBacktestInput {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly candidates: readonly ProductionCandidate[];
  readonly config: ProductionBacktestConfig;
  readonly comparisonPolicies?: readonly BacktestPolicy[];
}

function parseInput(value: unknown): ProductionBacktestInput {
  if (typeof value !== "object" || value === null) throw new TypeError("Production backtest input must be an object");
  const input = value as Partial<ProductionBacktestInput>;
  if (input.schemaVersion !== 1) throw new TypeError("Production backtest schemaVersion must be 1");
  if (!Number.isSafeInteger(input.generatedAt) || (input.generatedAt ?? 0) <= 0) {
    throw new TypeError("Production backtest generatedAt must be a positive integer");
  }
  if (!Array.isArray(input.candidates)) throw new TypeError("Production backtest candidates must be an array");
  if (typeof input.config !== "object" || input.config === null) throw new TypeError("Production backtest config is required");
  if (input.comparisonPolicies !== undefined && !Array.isArray(input.comparisonPolicies)) {
    throw new TypeError("comparisonPolicies must be an array");
  }
  return input as ProductionBacktestInput;
}

export function runProductionBacktestFile(inputPath: string, outputPath: string): void {
  const input = parseInput(JSON.parse(readFileSync(inputPath, "utf8")) as unknown);
  const report = input.comparisonPolicies === undefined
    ? runProductionBacktest(input.candidates, input.config)
    : runBacktestComparisons(
      input.candidates,
      (({ policy: _policy, ...config }) => config)(input.config),
      input.comparisonPolicies,
    );
  writeJsonAtomic(outputPath, {
    schemaVersion: 1,
    generatedAt: Date.now(),
    sourceGeneratedAt: input.generatedAt,
    candidateCount: input.candidates.length,
    report,
  });
}

function main(): void {
  const inputPath = resolve(process.argv[2] ?? "data/backtests/production-input.json");
  const outputPath = resolve(process.argv[3] ?? "data/backtests/production-report.json");
  runProductionBacktestFile(inputPath, outputPath);
  console.log(JSON.stringify({ inputPath, outputPath }, null, 2));
}

if (process.argv[1]?.endsWith("/backtest/run-production.js")) main();
