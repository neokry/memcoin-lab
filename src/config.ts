import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export interface Config {
  publicRpcUrl: string;
  archiveRpcUrl: string | null;
  dbPath: string;
  metricsPath: string;
  pollIntervalMs: number;
  hotPoolIntervalMs: number;
  warmPoolIntervalMs: number;
  coldPoolIntervalMs: number;
  archivedPoolIntervalMs: number;
  archiveAfterInactiveObservations: number;
  maxDuePoolsPerCycle: number;
  stateRpcConcurrency: number;
  statePoolDelayMs: number;
  discoveryLookbackBlocks: number;
  discoveryChunkBlocks: number;
  minLiquidityUsd: number;
  maxFdvLiquidityRatio: number;
  shadowFreezePath: string | null;
}

function loadExternalSecrets(): Record<string, string> {
  const path = resolve(homedir(), ".config/memecoin-lab/env");
  if (!existsSync(path)) return {};

  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

function positiveNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive number, received: ${value}`);
  }
  return parsed;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const parsed = positiveNumber(value, fallback);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be a positive safe integer`);
  return parsed;
}

export function loadConfig(): Config {
  const external = loadExternalSecrets();
  const env = { ...external, ...process.env };
  const alchemyKey = env.ALCHEMY_API_KEY?.trim();

  return {
    publicRpcUrl:
      env.RH_PUBLIC_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    archiveRpcUrl: alchemyKey
      ? `https://robinhood-mainnet.g.alchemy.com/v2/${alchemyKey}`
      : null,
    dbPath: resolve(env.MEMECOIN_DB_PATH ?? "data/memecoin-lab.sqlite"),
    metricsPath: resolve(env.METRICS_PATH ?? "data/metrics.prom"),
    pollIntervalMs: positiveNumber(env.POLL_INTERVAL_MS, 20_000),
    hotPoolIntervalMs: positiveNumber(env.HOT_POOL_INTERVAL_MS, 20_000),
    warmPoolIntervalMs: positiveNumber(env.WARM_POOL_INTERVAL_MS, 5 * 60_000),
    coldPoolIntervalMs: positiveNumber(env.COLD_POOL_INTERVAL_MS, 60 * 60_000),
    archivedPoolIntervalMs: positiveNumber(
      env.ARCHIVED_POOL_INTERVAL_MS,
      24 * 60 * 60_000,
    ),
    archiveAfterInactiveObservations: positiveNumber(
      env.ARCHIVE_AFTER_INACTIVE_OBSERVATIONS,
      6,
    ),
    maxDuePoolsPerCycle: positiveInteger(env.MAX_DUE_POOLS_PER_CYCLE, 500, "MAX_DUE_POOLS_PER_CYCLE"),
    stateRpcConcurrency: positiveInteger(env.STATE_RPC_CONCURRENCY, 2, "STATE_RPC_CONCURRENCY"),
    statePoolDelayMs: positiveInteger(env.STATE_POOL_DELAY_MS, 100, "STATE_POOL_DELAY_MS"),
    discoveryLookbackBlocks: positiveNumber(
      env.DISCOVERY_LOOKBACK_BLOCKS,
      20_000,
    ),
    discoveryChunkBlocks: positiveNumber(env.DISCOVERY_CHUNK_BLOCKS, 5_000),
    minLiquidityUsd: positiveNumber(env.MIN_LIQUIDITY_USD, 10_000),
    maxFdvLiquidityRatio: positiveNumber(
      env.MAX_FDV_LIQUIDITY_RATIO,
      100,
    ),
    shadowFreezePath: env.SHADOW_FREEZE_PATH?.trim()
      ? resolve(env.SHADOW_FREEZE_PATH.trim())
      : null,
  };
}
