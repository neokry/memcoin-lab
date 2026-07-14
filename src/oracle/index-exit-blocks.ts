import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "./checkpoint.js";
import { DEFAULT_EXIT_HORIZONS } from "./generate-exits.js";
import { parseOracleManifest, type OracleCaseResult, type OracleReport } from "./types.js";

export interface TimestampBlock {
  readonly blockNumber: number;
  readonly timestampMs: number;
}

export interface TimestampSource {
  getBlockTimestamp(blockNumber: number): Promise<number>;
}

export async function firstBlockAtOrAfter(input: {
  readonly targetTimestampMs: number;
  readonly lower: TimestampBlock;
  readonly upper: TimestampBlock;
  readonly source: TimestampSource;
}): Promise<TimestampBlock> {
  if (input.lower.blockNumber >= input.upper.blockNumber || input.lower.timestampMs >= input.targetTimestampMs ||
      input.upper.timestampMs < input.targetTimestampMs) {
    throw new Error("Block-time bracket does not contain the target boundary");
  }
  let low = input.lower.blockNumber + 1;
  let high = input.upper.blockNumber;
  const timestamps = new Map<number, number>([
    [input.lower.blockNumber, input.lower.timestampMs],
    [input.upper.blockNumber, input.upper.timestampMs],
  ]);
  const timestamp = async (blockNumber: number): Promise<number> => {
    const cached = timestamps.get(blockNumber);
    if (cached !== undefined) return cached;
    const value = await input.source.getBlockTimestamp(blockNumber);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid timestamp for block ${blockNumber}`);
    timestamps.set(blockNumber, value);
    return value;
  };
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await timestamp(middle) >= input.targetTimestampMs) high = middle;
    else low = middle + 1;
  }
  const foundTimestamp = await timestamp(low);
  const previousTimestamp = await timestamp(low - 1);
  if (foundTimestamp < input.targetTimestampMs || previousTimestamp >= input.targetTimestampMs) {
    throw new Error(`RPC timestamps failed exact boundary verification around block ${low}`);
  }
  return { blockNumber: low, timestampMs: foundTimestamp };
}

class BlockTimeIndex {
  readonly database: DatabaseSync;
  private readonly insert;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.insert = this.database.prepare("INSERT OR REPLACE INTO block_times(block_number, timestamp_ms) VALUES (?, ?)");
  }

  bracket(timestampMs: number): { readonly lower: TimestampBlock; readonly upper: TimestampBlock } {
    const lower = this.database.prepare(`
      SELECT block_number AS blockNumber, timestamp_ms AS timestampMs
      FROM block_times WHERE timestamp_ms < ?
      ORDER BY timestamp_ms DESC, block_number DESC LIMIT 1
    `).get(timestampMs) as TimestampBlock | undefined;
    const upper = this.database.prepare(`
      SELECT block_number AS blockNumber, timestamp_ms AS timestampMs
      FROM block_times WHERE timestamp_ms >= ?
      ORDER BY timestamp_ms, block_number LIMIT 1
    `).get(timestampMs) as TimestampBlock | undefined;
    if (lower === undefined || upper === undefined) throw new Error(`No block-time bracket for ${timestampMs}`);
    return { lower, upper };
  }

  insertSample(sample: TimestampBlock): void {
    this.insert.run(sample.blockNumber, sample.timestampMs);
  }

  close(): void {
    this.database.close();
  }
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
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
  const entryManifestPath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-usd25.json");
  const entryReportPath = resolve(process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-entry-report.json");
  const blockTimeDatabasePath = resolve(process.argv[4] ?? "data/research/block-times.sqlite");
  const outputPath = resolve(process.argv[5] ?? "data/oracle/cohort-v1/profitability-usd25-exact-blocks.json");
  const manifest = parseOracleManifest(JSON.parse(readFileSync(entryManifestPath, "utf8")) as unknown);
  const report = JSON.parse(readFileSync(entryReportPath, "utf8")) as OracleReport;
  const results = loadOracleCheckpoint<typeof manifest.cases[number], OracleCaseResult>({
    path: entryReportPath,
    cases: manifest.cases,
    sourceManifestSha256: manifestCasesSha256(manifest.cases),
  });
  if (report.sourceManifestSha256 !== manifestCasesSha256(manifest.cases)) throw new Error("Entry report digest mismatch");
  const config = loadConfig();
  const rpc = new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl);
  const index = new BlockTimeIndex(blockTimeDatabasePath);
  const requestsPerSecond = positiveInteger(process.env.ORACLE_BLOCK_LOOKUP_REQUESTS_PER_SECOND, 3, "ORACLE_BLOCK_LOOKUP_REQUESTS_PER_SECOND");
  const completedEntries = manifest.cases.filter((entry) => results.has(entry.caseId));
  const offset = Number(process.env.ORACLE_EXIT_ENTRY_OFFSET ?? "0");
  const limit = Number(process.env.ORACLE_EXIT_ENTRY_LIMIT ?? String(completedEntries.length));
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new Error("ORACLE_EXIT_ENTRY_OFFSET and ORACLE_EXIT_ENTRY_LIMIT must be nonnegative integers");
  }
  const delayMs = Math.ceil(1_000 / requestsPerSecond);
  const source: TimestampSource = {
    async getBlockTimestamp(blockNumber) {
      const value = await retry(() => rpc.getBlockTimestamp(blockNumber));
      await new Promise((done) => setTimeout(done, delayMs));
      return value;
    },
  };
  const targets: Array<{ entryCaseId: string; horizonKey: string; targetTimestampMs: number; blockNumber: number; timestampMs: number; delayMs: number }> = [];
  try {
    for (const entry of completedEntries.slice(offset, offset + limit)) {
      const entryResult = results.get(entry.caseId);
      const entryAt = entry.selection?.entryAt;
      if (entryResult?.status !== "complete" || entryResult.tokenReceivedRaw === null || entryAt === undefined) continue;
      for (const horizon of DEFAULT_EXIT_HORIZONS) {
        const targetTimestampMs = entryAt + horizon.delayMs;
        const bracket = index.bracket(targetTimestampMs);
        const found = await firstBlockAtOrAfter({ targetTimestampMs, ...bracket, source });
        index.insertSample(found);
        targets.push({
          entryCaseId: entry.caseId,
          horizonKey: horizon.key,
          targetTimestampMs,
          blockNumber: found.blockNumber,
          timestampMs: found.timestampMs,
          delayMs: found.timestampMs - targetTimestampMs,
        });
        process.stdout.write(`[${targets.length}] ${entry.caseId} ${horizon.key} block=${found.blockNumber} delay=${found.timestampMs - targetTimestampMs}ms\n`);
      }
    }
    writeJsonAtomic(outputPath, {
      schemaVersion: 1,
      generatedAt: Date.now(),
      methodology: "RPC binary search between sparse block-time samples; result verified against the immediately preceding block",
      entrySlice: { offset, limit, selectedEntries: completedEntries.slice(offset, offset + limit).length },
      targets,
      summary: {
        targets: targets.length,
        within60Seconds: targets.filter((target) => target.delayMs <= 60_000).length,
        beyond60Seconds: targets.filter((target) => target.delayMs > 60_000).length,
        maximumDelayMs: Math.max(0, ...targets.map((target) => target.delayMs)),
      },
    });
  } finally {
    index.close();
  }
}

if (process.argv[1]?.endsWith("/oracle/index-exit-blocks.js")) await main();
