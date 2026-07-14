import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import { firstBlockAtOrAfter, type TimestampSource } from "../oracle/index-exit-blocks.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitManifest,
} from "../oracle/types.js";
import { RpcClient } from "../sources/rpc.js";
import { verifyConfirmatoryFreeze, type VerifiedConfirmatoryFreeze } from "./confirmatory-freeze.js";
import { assertConfirmatoryEvidenceReady } from "./confirmatory-timing.js";

export async function buildConfirmatoryExitManifest(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly entryManifestValue: unknown;
  readonly entryReportValue: unknown;
  readonly source: TimestampSource & { getBlockNumber(): Promise<number> };
}): Promise<{ readonly manifest: OracleExitManifest; readonly executableEntries: number; readonly delayedBeyondLimit: number }> {
  const entries = parseOracleManifest(input.entryManifestValue, { allowEmpty: true });
  if (entries.generatedAt !== input.freeze.protocol.frozenAt) {
    throw new Error("Selected entry manifest generatedAt does not match frozenAt");
  }
  const report = record(input.entryReportValue, "Entry report");
  if (report.sourceManifestSha256 !== manifestCasesSha256(entries.cases)) {
    throw new Error("Entry report does not match the selected entry manifest");
  }
  const results = checkpointFromValue(entries.cases, input.entryReportValue);
  if (results.size !== entries.cases.length) throw new Error("Entry report is incomplete");
  if (entries.cases.length === 0) {
    return {
      manifest: { schemaVersion: 1, chainId: entries.chainId, generatedAt: input.freeze.protocol.frozenAt, cases: [] },
      executableEntries: 0,
      delayedBeyondLimit: 0,
    };
  }

  const latestBlock = await input.source.getBlockNumber();
  const latestTimestamp = await input.source.getBlockTimestamp(latestBlock);
  const cases: OracleExitCase[] = [];
  let executableEntries = 0;
  let delayedBeyondLimit = 0;
  for (const entry of entries.cases) {
    const result = results.get(entry.caseId)!;
    if (result.status !== "complete" || result.tokenReceivedRaw === null || BigInt(result.tokenReceivedRaw) <= 0n) continue;
    executableEntries += 1;
    const entryAt = entry.selection?.entryAt;
    if (entryAt === undefined) throw new Error(`${entry.caseId}: entryAt is missing`);
    const targetTimestampMs = safeAdd(entryAt, input.freeze.protocol.horizonMs, `${entry.caseId}: target exit`);
    const lowerTimestamp = await input.source.getBlockTimestamp(entry.blockNumber);
    if (lowerTimestamp >= targetTimestampMs || latestTimestamp < targetTimestampMs || latestBlock <= entry.blockNumber) {
      throw new Error(`${entry.caseId}: RPC block range does not bracket the frozen exit target`);
    }
    const found = await firstBlockAtOrAfter({
      targetTimestampMs,
      lower: { blockNumber: entry.blockNumber, timestampMs: lowerTimestamp },
      upper: { blockNumber: latestBlock, timestampMs: latestTimestamp },
      source: input.source,
    });
    if (found.timestampMs - targetTimestampMs > input.freeze.protocol.maxExitSchedulingDelayMs) {
      delayedBeyondLimit += 1;
      continue;
    }
    cases.push({
      caseId: `${entry.caseId}-exit-confirmatory`,
      ammVersion: entry.ammVersion,
      entryBlockNumber: entry.blockNumber,
      exitBlockNumber: found.blockNumber,
      poolAddress: entry.poolAddress,
      tokenAddress: entry.tokenAddress,
      quoteAddress: entry.quoteAddress,
      tokenAmountRaw: result.tokenReceivedRaw,
      ...(entry.feeTier === undefined ? {} : { feeTier: entry.feeTier }),
      horizonKey: "confirmatory",
      exitAt: found.timestampMs,
    });
  }
  return {
    manifest: {
      schemaVersion: 1,
      chainId: entries.chainId,
      generatedAt: input.freeze.protocol.frozenAt,
      cases,
    },
    executableEntries,
    delayedBeyondLimit,
  };
}

export async function runIndexConfirmatoryExitsCli(args: readonly string[]): Promise<void> {
  if (args.length !== 4) {
    throw new Error(
      "Usage: index-confirmatory-exits <freeze.json> <selected-entry-manifest.json> " +
      "<entry-report.json> <exit-manifest.json>",
    );
  }
  const paths = args.map((value) => resolve(value));
  if (new Set(paths).size !== paths.length) throw new Error("Confirmatory exit input and output paths must be distinct");
  const freeze = await verifyConfirmatoryFreeze(paths[0]!);
  assertConfirmatoryEvidenceReady(freeze);
  rejectFrozenOutput(paths[3]!, paths[0]!, freeze);
  const config = loadConfig();
  const rpc = new RpcClient(config.publicRpcUrl);
  const timestamps = new Map<number, number>();
  const source = {
    getBlockNumber: () => retry(() => rpc.getBlockNumber()),
    async getBlockTimestamp(blockNumber: number): Promise<number> {
      const prior = timestamps.get(blockNumber);
      if (prior !== undefined) return prior;
      const value = await retry(() => rpc.getBlockTimestamp(blockNumber));
      timestamps.set(blockNumber, value);
      await new Promise((done) => setTimeout(done, 250));
      return value;
    },
  };
  const generated = await buildConfirmatoryExitManifest({
    freeze,
    entryManifestValue: JSON.parse(readFileSync(paths[1]!, "utf8")) as unknown,
    entryReportValue: JSON.parse(readFileSync(paths[2]!, "utf8")) as unknown,
    source,
  });
  writeJsonAtomic(paths[3]!, generated.manifest);
  process.stdout.write(`${JSON.stringify({
    protocolSha256: freeze.protocolSha256,
    outputPath: paths[3],
    selectedEntries: parseOracleManifest(JSON.parse(readFileSync(paths[1]!, "utf8")), { allowEmpty: true }).cases.length,
    executableEntries: generated.executableEntries,
    exitCases: generated.manifest.cases.length,
    delayedBeyondLimit: generated.delayedBeyondLimit,
  })}\n`);
}

function checkpointFromValue(
  cases: readonly OracleCase[],
  value: unknown,
): Map<string, OracleCaseResult> {
  const root = record(value, "Entry report");
  if (!Array.isArray(root.results)) throw new TypeError("Entry report.results must be an array");
  const expected = new Map(cases.map((candidate) => [candidate.caseId, candidate]));
  const results = new Map<string, OracleCaseResult>();
  for (const [index, raw] of root.results.entries()) {
    const row = record(raw, `Entry report.results[${index}]`) as unknown as OracleCaseResult;
    const candidate = expected.get(row.input?.caseId);
    if (candidate === undefined) throw new Error(`Entry report contains unknown case at index ${index}`);
    if (JSON.stringify(row.input) !== JSON.stringify(candidate)) throw new Error(`${candidate.caseId}: entry report input mismatch`);
    if (results.has(candidate.caseId)) throw new Error(`Entry report contains duplicate case ${candidate.caseId}`);
    results.set(candidate.caseId, row);
  }
  return results;
}

function rejectFrozenOutput(path: string, manifestPath: string, freeze: VerifiedConfirmatoryFreeze): void {
  const protectedPaths = new Set([
    manifestPath,
    ...freeze.protocol.artifacts.map((artifact) => resolve(dirname(manifestPath), artifact.path)),
  ]);
  if (protectedPaths.has(path)) throw new Error("Exit manifest output may not overwrite a frozen artifact");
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

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function safeAdd(left: number, right: number, field: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} exceeds the safe integer range`);
  return value;
}

if (process.argv[1]?.endsWith("/research/index-confirmatory-exits.js")) {
  await runIndexConfirmatoryExitsCli(process.argv.slice(2));
}
