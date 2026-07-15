import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { startAnvilFork } from "./anvil.js";
import { loadOracleCheckpoint, manifestCasesSha256, resultsInManifestOrder } from "./checkpoint.js";
import { runRoundTrip } from "./roundtrip.js";
import {
  ORACLE_STATUSES,
  parseOracleManifest,
  type OracleCaseResult,
  type OracleReport,
  type OracleStatus,
} from "./types.js";

function summary(results: readonly OracleCaseResult[]): Record<OracleStatus, number> {
  return Object.fromEntries(ORACLE_STATUSES.map((status) => [
    status,
    results.filter((result) => result.status === status).length,
  ])) as Record<OracleStatus, number>;
}

export async function runOracleManifest(input: {
  manifestPath: string;
  outputPath: string;
  archiveRpcUrl: string;
  anvilBin?: string;
  maximumNewCases?: number;
  caseDelayMs?: number;
  retrySetupFailures?: boolean;
}): Promise<OracleReport> {
  const manifest = parseOracleManifest(
    JSON.parse(readFileSync(input.manifestPath, "utf8")) as unknown,
    { allowEmpty: true },
  );
  const sourceManifestSha256 = manifestCasesSha256(manifest.cases);
  const results = loadOracleCheckpoint<typeof manifest.cases[number], OracleCaseResult>({
    path: input.outputPath,
    cases: manifest.cases,
    sourceManifestSha256,
  });
  if (input.retrySetupFailures === true) {
    for (const [caseId, result] of results) {
      const transientDeploymentFailure = result.status === "invalid_deployment"
        && /(?:429|Max retries|transport failed|timed out)/iu.test(result.error ?? "");
      if (result.status === "setup_failed" || transientDeploymentFailure) results.delete(caseId);
    }
  }
  const caseDelayMs = input.caseDelayMs ?? 0;
  if (!Number.isSafeInteger(caseDelayMs) || caseDelayMs < 0) throw new RangeError("caseDelayMs must be a nonnegative safe integer");
  const checkpoint = (): OracleReport => {
    const ordered = resultsInManifestOrder(manifest.cases, results);
    const report: OracleReport = {
      schemaVersion: 1,
      chainId: manifest.chainId,
      generatedAt: Date.now(),
      sourceManifestSha256,
      methodology: "isolated historical Anvil fork; impersonated local account; canonical WETH funding; exact router buy and immediate sell; balance-delta accounting includes unspent partial-fill input; one result checkpointed per fork; no private keys or live transactions",
      results: ordered,
      summary: summary(ordered),
    };
    writeJsonAtomic(input.outputPath, report);
    return report;
  };
  const maximumNewCases = input.maximumNewCases ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maximumNewCases) || maximumNewCases <= 0) throw new RangeError("maximumNewCases must be a positive safe integer");
  let newCases = 0;
  for (const [index, candidate] of manifest.cases.entries()) {
    if (results.has(candidate.caseId)) {
      process.stdout.write(`[${index + 1}/${manifest.cases.length}] ${candidate.caseId} resumed\n`);
      continue;
    }
    if (newCases >= maximumNewCases) break;
    newCases += 1;
    process.stdout.write(`[${index + 1}/${manifest.cases.length}] ${candidate.caseId} block=${candidate.blockNumber}\n`);
    let fork;
    try {
      fork = await startAnvilFork({
        archiveRpcUrl: input.archiveRpcUrl,
        blockNumber: candidate.blockNumber,
        ...(input.anvilBin === undefined ? {} : { anvilBin: input.anvilBin }),
      });
      const candidateResult = await runRoundTrip(fork.rpc, candidate);
      results.set(candidate.caseId, candidateResult);
      process.stdout.write(`  ${candidateResult.status} recovered=${candidateResult.quoteRecoveredRaw ?? "n/a"}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.set(candidate.caseId, {
        input: candidate,
        status: "setup_failed",
        actorAddress: "0x000000000000000000000000000000000000a11c",
        amountInRaw: candidate.amountInRaw,
        quoteSpentRaw: null,
        entryFillBps: null,
        expectedBuyAmountRaw: null,
        tokenReceivedRaw: null,
        buyOutputVsExpectedBps: null,
        expectedSellAmountRaw: null,
        sellProceedsRaw: null,
        sellOutputVsExpectedBps: null,
        quoteRecoveredRaw: null,
        roundTripReturnBps: null,
        roundTripLossBps: null,
        transactions: [],
        error: message.replace(/https?:\/\/[^\s]+/gu, "<rpc-url>").slice(0, 2_000),
      });
      process.stdout.write(`  setup_failed ${message.replace(/https?:\/\/[^\s]+/gu, "<rpc-url>").slice(0, 300)}\n`);
    } finally {
      await fork?.stop();
    }
    checkpoint();
    if (caseDelayMs > 0 && newCases < maximumNewCases) await new Promise((resolve) => setTimeout(resolve, caseDelayMs));
  }
  return checkpoint();
}

async function main(): Promise<void> {
  const manifestPath = resolve(process.argv[2] ?? "data/oracle/cases.json");
  const outputPath = resolve(process.argv[3] ?? "data/oracle/report.json");
  const config = loadConfig();
  if (config.archiveRpcUrl === null) throw new Error("ALCHEMY_API_KEY is required for historical forks");
  const report = await runOracleManifest({
    manifestPath,
    outputPath,
    archiveRpcUrl: config.archiveRpcUrl,
    ...(process.env.ORACLE_ANVIL_BIN === undefined ? {} : { anvilBin: process.env.ORACLE_ANVIL_BIN }),
    ...(process.env.ORACLE_MAXIMUM_NEW_CASES === undefined ? {} : {
      maximumNewCases: Number(process.env.ORACLE_MAXIMUM_NEW_CASES),
    }),
    ...(process.env.ORACLE_CASE_DELAY_MS === undefined ? {} : { caseDelayMs: Number(process.env.ORACLE_CASE_DELAY_MS) }),
    retrySetupFailures: process.env.ORACLE_RETRY_SETUP_FAILURES === "true",
  });
  console.log(JSON.stringify({ outputPath, summary: report.summary }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/run.js")) await main();
