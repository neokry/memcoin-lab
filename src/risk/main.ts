import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { RpcClient } from "../sources/rpc.js";
import { RiskLogIndexer, parseRiskManifest } from "./indexer.js";
import { RiskLogStore } from "./store.js";

function integerSetting(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function nonnegativeIntegerSetting(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a nonnegative integer`);
  return value;
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function rpcSource(raw: string | undefined): "auto" | "archive" | "public" {
  const value = raw ?? "auto";
  if (value !== "auto" && value !== "archive" && value !== "public") {
    throw new Error("RISK_RPC_SOURCE must be auto, archive, or public");
  }
  return value;
}

export async function main(): Promise<void> {
  const manifestPath = resolve(argument("--manifest") ?? process.env.RISK_MANIFEST_PATH ?? "data/research/risk-manifest.json");
  const databasePath = resolve(argument("--db") ?? process.env.RISK_DB_PATH ?? "data/research/risk.sqlite");
  const manifest = parseRiskManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown);
  const store = new RiskLogStore(databasePath);
  try {
    const config = loadConfig();
    const source = rpcSource(process.env.RISK_RPC_SOURCE);
    if (source === "archive" && config.archiveRpcUrl === null) throw new Error("RISK_RPC_SOURCE=archive requires ALCHEMY_API_KEY");
    const useArchive = source === "archive" || (source === "auto" && config.archiveRpcUrl !== null);
    const rpcUrl = useArchive ? config.archiveRpcUrl! : config.publicRpcUrl;
    const indexer = new RiskLogIndexer(store, new RpcClient(rpcUrl), {
      chunkSize: integerSetting("RISK_CHUNK_SIZE", process.env.RISK_CHUNK_SIZE, 10_000),
      retryAttempts: integerSetting("RISK_RETRY_ATTEMPTS", process.env.RISK_RETRY_ATTEMPTS, 5),
      retryBaseDelayMs: integerSetting("RISK_RETRY_BASE_DELAY_MS", process.env.RISK_RETRY_BASE_DELAY_MS, 500),
      requestDelayMs: nonnegativeIntegerSetting("RISK_REQUEST_DELAY_MS", process.env.RISK_REQUEST_DELAY_MS, 0),
    });
    const results = await indexer.scanManifest(manifest, {
      maximumChunksPerSubject: integerSetting(
        "RISK_MAXIMUM_CHUNKS_PER_SUBJECT",
        process.env.RISK_MAXIMUM_CHUNKS_PER_SUBJECT,
        Number.MAX_SAFE_INTEGER,
      ),
      maximumSubjects: integerSetting(
        "RISK_MAXIMUM_SUBJECTS",
        process.env.RISK_MAXIMUM_SUBJECTS,
        Number.MAX_SAFE_INTEGER,
      ),
    });
    console.log(JSON.stringify({
      manifestPath,
      databasePath,
      rpcClass: useArchive ? "archive" : "public",
      storedLogs: store.countLogs(),
      subjects: results,
    }, null, 2));
  } finally {
    store.close();
  }
}

if (process.argv[1]?.endsWith("/risk/main.js")) await main();
