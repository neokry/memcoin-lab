import type { Address } from "viem";
import { DEX_SCREENER_CHAIN_ID } from "../constants.js";
import type { DexPair } from "../types.js";

export interface DexBatch {
  addresses: Address[];
  payload: unknown;
  pairs: DexPair[];
}

const MAX_ADDRESSES_PER_REQUEST = 30;

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

export async function fetchPairsByAddress(addresses: Address[]): Promise<DexBatch[]> {
  const unique = [...new Set(addresses.map((address) => address.toLowerCase()))] as Address[];
  const batches: DexBatch[] = [];

  for (const batch of chunks(unique, MAX_ADDRESSES_PER_REQUEST)) {
    const url = `https://api.dexscreener.com/latest/dex/pairs/${DEX_SCREENER_CHAIN_ID}/${batch.join(",")}`;
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`DEX Screener HTTP ${response.status}: ${response.statusText}`);
    }
    const payload = (await response.json()) as { pairs?: DexPair[] | null };
    batches.push({ addresses: batch, payload, pairs: payload.pairs ?? [] });
  }

  return batches;
}
