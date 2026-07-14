import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "./checkpoint.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitManifest,
  type OracleReport,
} from "./types.js";

export interface ExitHorizon {
  readonly key: string;
  readonly delayMs: number;
}

export interface BlockAtOrAfter {
  readonly blockNumber: number;
  readonly timestampMs: number;
}

export interface ExitBlockLookup {
  atOrAfter(timestampMs: number): BlockAtOrAfter | null;
}

export const DEFAULT_EXIT_HORIZONS: readonly ExitHorizon[] = [
  { key: "m5", delayMs: 5 * 60_000 },
  { key: "h1", delayMs: 60 * 60_000 },
  { key: "h6", delayMs: 6 * 60 * 60_000 },
];

function validateHorizons(horizons: readonly ExitHorizon[]): void {
  if (horizons.length === 0) throw new Error("At least one exit horizon is required");
  const keys = new Set<string>();
  let previous = 0;
  for (const horizon of horizons) {
    if (horizon.key.trim().length === 0 || keys.has(horizon.key)) throw new Error("Exit horizon keys must be non-empty and unique");
    if (!Number.isSafeInteger(horizon.delayMs) || horizon.delayMs <= previous) throw new Error("Exit horizons must have increasing positive delays");
    keys.add(horizon.key);
    previous = horizon.delayMs;
  }
}

export function generateExitCases(input: {
  readonly entries: readonly OracleCase[];
  readonly results: ReadonlyMap<string, OracleCaseResult>;
  readonly blockLookup: ExitBlockLookup;
  readonly horizons: readonly ExitHorizon[];
  readonly maximumTimestampDelayMs: number;
}): { readonly cases: readonly OracleExitCase[]; readonly skippedEntries: number; readonly missingExitBlocks: number } {
  validateHorizons(input.horizons);
  if (!Number.isSafeInteger(input.maximumTimestampDelayMs) || input.maximumTimestampDelayMs < 0) {
    throw new RangeError("maximumTimestampDelayMs must be a nonnegative safe integer");
  }
  const cases: OracleExitCase[] = [];
  let skippedEntries = 0;
  let missingExitBlocks = 0;
  for (const entry of input.entries) {
    const result = input.results.get(entry.caseId);
    const entryAt = entry.selection?.entryAt;
    if (result === undefined || entryAt === undefined || result.tokenReceivedRaw === null || BigInt(result.tokenReceivedRaw) <= 0n) {
      skippedEntries += 1;
      continue;
    }
    for (const horizon of input.horizons) {
      const targetAt = entryAt + horizon.delayMs;
      if (!Number.isSafeInteger(targetAt)) throw new RangeError(`Exit timestamp is unsafe for ${entry.caseId}`);
      const sample = input.blockLookup.atOrAfter(targetAt);
      if (sample === null || sample.blockNumber <= entry.blockNumber || sample.timestampMs - targetAt > input.maximumTimestampDelayMs) {
        missingExitBlocks += 1;
        continue;
      }
      cases.push({
        caseId: `${entry.caseId}-exit-${horizon.key}`,
        ammVersion: entry.ammVersion,
        entryBlockNumber: entry.blockNumber,
        exitBlockNumber: sample.blockNumber,
        poolAddress: entry.poolAddress,
        tokenAddress: entry.tokenAddress,
        quoteAddress: entry.quoteAddress,
        tokenAmountRaw: result.tokenReceivedRaw,
        ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }),
        horizonKey: horizon.key,
        exitAt: sample.timestampMs,
      });
    }
  }
  return { cases, skippedEntries, missingExitBlocks };
}

class SqliteBlockLookup implements ExitBlockLookup {
  readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path, { readOnly: true });
  }

  atOrAfter(timestampMs: number): BlockAtOrAfter | null {
    return this.database.prepare(`
      SELECT block_number AS blockNumber, timestamp_ms AS timestampMs
      FROM block_times
      WHERE timestamp_ms >= ?
      ORDER BY timestamp_ms, block_number
      LIMIT 1
    `).get(timestampMs) as BlockAtOrAfter | undefined ?? null;
  }

  close(): void {
    this.database.close();
  }
}

function maximumDelay(raw: string | undefined): number {
  const value = raw === undefined ? 60_000 : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("ORACLE_EXIT_BLOCK_MAX_DELAY_MS must be a nonnegative integer");
  return value;
}

function nonnegativeInteger(raw: string | undefined, fallback: number, name: string): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a nonnegative integer`);
  return value;
}

export function main(): void {
  const entryManifestPath = resolve(process.argv[2] ?? "data/oracle/usd-cases.json");
  const entryReportPath = resolve(process.argv[3] ?? "data/oracle/usd-entry-report.json");
  const blockTimeDatabasePath = resolve(process.argv[4] ?? "data/research/block-times.sqlite");
  const outputPath = resolve(process.argv[5] ?? "data/oracle/exit-cases.json");
  const manifest = parseOracleManifest(JSON.parse(readFileSync(entryManifestPath, "utf8")) as unknown);
  const sourceManifestSha256 = manifestCasesSha256(manifest.cases);
  const results = loadOracleCheckpoint<OracleCase, OracleCaseResult>({
    path: entryReportPath,
    cases: manifest.cases,
    sourceManifestSha256,
  });
  const blockLookup = new SqliteBlockLookup(blockTimeDatabasePath);
  try {
    const completedEntries = manifest.cases.filter((entry) => results.has(entry.caseId));
    const offset = nonnegativeInteger(process.env.ORACLE_EXIT_ENTRY_OFFSET, 0, "ORACLE_EXIT_ENTRY_OFFSET");
    const limit = nonnegativeInteger(process.env.ORACLE_EXIT_ENTRY_LIMIT, completedEntries.length, "ORACLE_EXIT_ENTRY_LIMIT");
    const selectedEntries = completedEntries.slice(offset, offset + limit);
    const generated = generateExitCases({
      entries: selectedEntries,
      results,
      blockLookup,
      horizons: DEFAULT_EXIT_HORIZONS,
      maximumTimestampDelayMs: maximumDelay(process.env.ORACLE_EXIT_BLOCK_MAX_DELAY_MS),
    });
    if (generated.cases.length === 0) throw new Error("No executable entry results have exit blocks available yet");
    const exitManifest: OracleExitManifest = {
      schemaVersion: 1,
      chainId: manifest.chainId,
      generatedAt: Date.now(),
      cases: generated.cases,
    };
    writeJsonAtomic(outputPath, exitManifest);
    console.log(JSON.stringify({ outputPath, offset, selectedEntries: selectedEntries.length, ...generated, cases: generated.cases.length }, null, 2));
  } finally {
    blockLookup.close();
  }
}

if (process.argv[1]?.endsWith("/oracle/generate-exits.js")) main();
