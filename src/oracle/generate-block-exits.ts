import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "./checkpoint.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitManifest,
} from "./types.js";

export interface BlockExitHorizon {
  readonly key: string;
  readonly delayBlocks: number;
}

export const DEFAULT_BLOCK_EXIT_HORIZONS: readonly BlockExitHorizon[] = [
  { key: "b50", delayBlocks: 50 },
  { key: "b150", delayBlocks: 150 },
  { key: "b500", delayBlocks: 500 },
];

export interface BlockTimestampSource {
  getBlockTimestamps(blockNumbers: readonly number[]): Promise<readonly number[]>;
}

function validateHorizons(horizons: readonly BlockExitHorizon[]): void {
  if (horizons.length === 0) throw new Error("At least one block exit horizon is required");
  const keys = new Set<string>();
  let previous = 0;
  for (const horizon of horizons) {
    if (horizon.key.trim().length === 0 || keys.has(horizon.key)) {
      throw new Error("Block exit horizon keys must be non-empty and unique");
    }
    if (!Number.isSafeInteger(horizon.delayBlocks) || horizon.delayBlocks <= previous) {
      throw new Error("Block exit horizons must have increasing positive delays");
    }
    keys.add(horizon.key);
    previous = horizon.delayBlocks;
  }
}

export async function generateBlockExitCases(input: {
  readonly entries: readonly OracleCase[];
  readonly results: ReadonlyMap<string, OracleCaseResult>;
  readonly horizons: readonly BlockExitHorizon[];
  readonly timestampSource: BlockTimestampSource;
}): Promise<{ readonly cases: readonly OracleExitCase[]; readonly skippedEntries: number; readonly uniqueExitBlocks: number }> {
  validateHorizons(input.horizons);
  const executable: Array<{ readonly entry: OracleCase; readonly result: OracleCaseResult }> = [];
  let skippedEntries = 0;
  for (const entry of input.entries) {
    const result = input.results.get(entry.caseId);
    if (result?.status !== "complete" || result.tokenReceivedRaw === null || BigInt(result.tokenReceivedRaw) <= 0n) {
      skippedEntries += 1;
      continue;
    }
    executable.push({ entry, result });
  }
  const exitBlocks = executable.flatMap(({ entry }) => input.horizons.map((horizon) => {
    const exitBlock = entry.blockNumber + horizon.delayBlocks;
    if (!Number.isSafeInteger(exitBlock)) throw new RangeError(`Exit block is unsafe for ${entry.caseId}`);
    return exitBlock;
  }));
  const uniqueExitBlocks = [...new Set(exitBlocks)].sort((left, right) => left - right);
  const timestamps = await input.timestampSource.getBlockTimestamps(uniqueExitBlocks);
  if (timestamps.length !== uniqueExitBlocks.length) throw new Error("Timestamp source returned the wrong number of blocks");
  const timestampByBlock = new Map<number, number>();
  uniqueExitBlocks.forEach((blockNumber, index) => {
    const timestamp = timestamps[index];
    if (!Number.isSafeInteger(timestamp) || (timestamp ?? 0) <= 0) {
      throw new Error(`Invalid timestamp for exit block ${blockNumber}`);
    }
    timestampByBlock.set(blockNumber, timestamp as number);
  });
  const cases = executable.flatMap(({ entry, result }): OracleExitCase[] => input.horizons.map((horizon) => {
    const exitBlockNumber = entry.blockNumber + horizon.delayBlocks;
    const exitAt = timestampByBlock.get(exitBlockNumber);
    if (exitAt === undefined) throw new Error(`Missing timestamp for exit block ${exitBlockNumber}`);
    return {
      caseId: `${entry.caseId}-exit-${horizon.key}`,
      ammVersion: entry.ammVersion,
      entryBlockNumber: entry.blockNumber,
      exitBlockNumber,
      poolAddress: entry.poolAddress,
      tokenAddress: entry.tokenAddress,
      quoteAddress: entry.quoteAddress,
      tokenAmountRaw: result.tokenReceivedRaw as string,
      ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }),
      horizonKey: horizon.key,
      exitAt,
    };
  }));
  return { cases, skippedEntries, uniqueExitBlocks: uniqueExitBlocks.length };
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function parseHorizons(raw: string | undefined): BlockExitHorizon[] {
  if (raw === undefined) return [...DEFAULT_BLOCK_EXIT_HORIZONS];
  const delays = raw.split(",").map((part) => Number(part.trim()));
  return delays.map((delayBlocks) => ({ key: `b${delayBlocks}`, delayBlocks }));
}

async function retry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((done) => setTimeout(done, 1_000 * 2 ** attempt));
    }
  }
  throw lastError;
}

export async function main(): Promise<void> {
  const entryManifestPath = resolve(process.argv[2] ?? "data/oracle/usd-cases.json");
  const entryReportPath = resolve(process.argv[3] ?? "data/oracle/usd-entry-report.json");
  const outputPath = resolve(process.argv[4] ?? "data/oracle/block-exit-cases.json");
  const manifest = parseOracleManifest(JSON.parse(readFileSync(entryManifestPath, "utf8")) as unknown);
  const results = loadOracleCheckpoint<OracleCase, OracleCaseResult>({
    path: entryReportPath,
    cases: manifest.cases,
    sourceManifestSha256: manifestCasesSha256(manifest.cases),
  });
  const config = loadConfig();
  const rpc = new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl);
  const batchSize = positiveInteger(process.env.ORACLE_BLOCK_EXIT_BATCH_SIZE, 25, "ORACLE_BLOCK_EXIT_BATCH_SIZE");
  const delayMs = positiveInteger(process.env.ORACLE_BLOCK_EXIT_DELAY_MS, 1_000, "ORACLE_BLOCK_EXIT_DELAY_MS");
  const generated = await generateBlockExitCases({
    entries: manifest.cases,
    results,
    horizons: parseHorizons(process.env.ORACLE_BLOCK_EXIT_HORIZONS),
    timestampSource: {
      async getBlockTimestamps(blockNumbers) {
        const timestamps: number[] = [];
        for (let offset = 0; offset < blockNumbers.length; offset += batchSize) {
          const batch = blockNumbers.slice(offset, offset + batchSize);
          timestamps.push(...await retry(() => rpc.getBlockTimestamps(batch)));
          if (offset + batchSize < blockNumbers.length) await new Promise((done) => setTimeout(done, delayMs));
        }
        return timestamps;
      },
    },
  });
  if (generated.cases.length === 0) throw new Error("No executable entries are available for block exits");
  const exitManifest: OracleExitManifest = {
    schemaVersion: 1,
    chainId: manifest.chainId,
    generatedAt: Date.now(),
    cases: generated.cases,
  };
  writeJsonAtomic(outputPath, exitManifest);
  console.log(JSON.stringify({ outputPath, ...generated, cases: generated.cases.length }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/generate-block-exits.js")) await main();
