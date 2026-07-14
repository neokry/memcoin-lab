import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { RpcClient } from "../sources/rpc.js";
import { ChainlinkRoundIndexer } from "./indexer.js";
import { ChainlinkPriceStore } from "./store.js";

function integerEnv(name: string, fallback: number, allowZero = false): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}`);
  }
  return parsed;
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const databasePath = resolve(process.env.PRICING_DB_PATH ?? "data/research/pricing.sqlite");
  const store = new ChainlinkPriceStore(databasePath);
  try {
    const indexer = new ChainlinkRoundIndexer(store, new RpcClient(config.publicRpcUrl), {
      chunkSize: integerEnv("PRICING_CHUNK_SIZE", 50_000),
      confirmationBlocks: integerEnv("PRICING_CONFIRMATION_BLOCKS", 20, true),
      retryAttempts: integerEnv("PRICING_RETRY_ATTEMPTS", 5),
      retryBaseDelayMs: integerEnv("PRICING_RETRY_BASE_DELAY_MS", 500, true),
    });
    const toBlockRaw = process.env.PRICING_TO_BLOCK;
    const maximumChunksRaw = process.env.PRICING_MAXIMUM_CHUNKS;
    const result = await indexer.scan({
      ...(toBlockRaw === undefined ? {} : { toBlock: integerEnv("PRICING_TO_BLOCK", 0, true) }),
      ...(maximumChunksRaw === undefined ? {} : { maximumChunks: integerEnv("PRICING_MAXIMUM_CHUNKS", 1) }),
    });
    console.log(JSON.stringify({ ...result, storedRounds: store.countRounds("0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9") }, null, 2));
  } finally {
    store.close();
  }
}

if (process.argv[1]?.endsWith("/pricing/main.js")) await main();
