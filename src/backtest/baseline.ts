import { resolve } from "node:path";
import { QUOTE_TOKENS } from "../constants.js";
import type { AmmLogEvent, PoolDiscoveredEvent } from "../engine/index.js";
import { decodeAmmEvent } from "../history/decode.js";
import { readEventsJsonl, writeJsonAtomic } from "../history/event-io.js";
import type { PoolRecord } from "../types.js";

interface PricePoint { readonly at: number; readonly price: number }
interface HorizonResult {
  readonly complete: boolean;
  readonly finalReturn: number | null;
  readonly maxReturn: number | null;
  readonly minReturn: number | null;
  readonly hit2xBeforeMinus50: boolean | null;
}

interface BaselinePoolResult {
  readonly poolAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly discoveredAt: number;
  readonly entryAt: number;
  readonly entryDelayMs: number;
  readonly pricePoints: number;
  readonly horizons: Record<string, HorizonResult>;
}

const HORIZONS = { m5: 5 * 60_000, h1: 60 * 60_000, h6: 6 * 60 * 60_000 } as const;
const ENTRY_DELAY_MS = 60_000;
const QUOTES = new Set(Object.values(QUOTE_TOKENS).map((address) => address.toLowerCase()));

function poolPrice(pool: PoolRecord, event: AmmLogEvent): PricePoint | null {
  const decoded = decodeAmmEvent(event);
  let token1PerToken0: number | null = null;
  if (decoded.ammVersion === "v2" && decoded.eventName === "sync") {
    const reserve0 = Number(decoded.reserve0);
    const reserve1 = Number(decoded.reserve1);
    if (reserve0 > 0 && reserve1 > 0) token1PerToken0 = reserve1 / reserve0;
  }
  if (decoded.ammVersion === "v3" &&
    (decoded.eventName === "initialize" || decoded.eventName === "swap")) {
    const sqrtPrice = Number(decoded.sqrtPriceX96);
    token1PerToken0 = (sqrtPrice * sqrtPrice) / 2 ** 192;
  }
  if (token1PerToken0 === null || !Number.isFinite(token1PerToken0) || token1PerToken0 <= 0) return null;
  const token0Quote = QUOTES.has(pool.token0.toLowerCase());
  const token1Quote = QUOTES.has(pool.token1.toLowerCase());
  if (token0Quote === token1Quote) return null;
  const price = token1Quote ? token1PerToken0 : 1 / token1PerToken0;
  return Number.isFinite(price) && price > 0 ? { at: event.observedAt, price } : null;
}

function horizon(points: readonly PricePoint[], entry: PricePoint, duration: number, dataEnd: number): HorizonResult {
  const end = entry.at + duration;
  if (dataEnd < end) return { complete: false, finalReturn: null, maxReturn: null, minReturn: null, hit2xBeforeMinus50: null };
  const window = points.filter((point) => point.at >= entry.at && point.at <= end);
  if (window.length === 0) return { complete: true, finalReturn: null, maxReturn: null, minReturn: null, hit2xBeforeMinus50: null };
  const returns = window.map((point) => point.price / entry.price - 1);
  let hit: boolean | null = false;
  for (const value of returns) {
    if (value <= -0.5) { hit = false; break; }
    if (value >= 1) { hit = true; break; }
  }
  return {
    complete: true,
    finalReturn: returns.at(-1) ?? null,
    maxReturn: Math.max(...returns),
    minReturn: Math.min(...returns),
    hit2xBeforeMinus50: hit,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle] ?? null
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function runBaseline(eventsPath: string): unknown {
  const events = readEventsJsonl(eventsPath);
  const discoveries = new Map<string, PoolDiscoveredEvent>();
  const activity = new Map<string, AmmLogEvent[]>();
  for (const event of events) {
    if (event.type === "pool.discovered") discoveries.set(event.payload.address.toLowerCase(), event);
    if (event.type === "amm.log") {
      const key = event.payload.poolAddress.toLowerCase();
      const rows = activity.get(key) ?? [];
      rows.push(event);
      activity.set(key, rows);
    }
  }
  const dataEnd = Math.max(...events.map((event) => event.observedAt));
  const pools: BaselinePoolResult[] = [];
  for (const [key, discovery] of discoveries) {
    const points = (activity.get(key) ?? [])
      .map((event) => poolPrice(discovery.payload, event))
      .filter((point): point is PricePoint => point !== null)
      .sort((left, right) => left.at - right.at);
    const entry = points.find((point) => point.at >= discovery.observedAt + ENTRY_DELAY_MS);
    if (entry === undefined) continue;
    pools.push({
      poolAddress: discovery.payload.address,
      ammVersion: discovery.payload.ammVersion,
      discoveredAt: discovery.observedAt,
      entryAt: entry.at,
      entryDelayMs: entry.at - discovery.observedAt,
      pricePoints: points.length,
      horizons: Object.fromEntries(
        Object.entries(HORIZONS).map(([name, duration]) => [name, horizon(points, entry, duration, dataEnd)]),
      ),
    });
  }
  const aggregate = Object.fromEntries(Object.keys(HORIZONS).map((name) => {
    const complete = pools.map((pool) => pool.horizons[name] as HorizonResult).filter((result) => result.complete);
    return [name, {
      completePools: complete.length,
      medianFinalReturn: median(complete.flatMap((result) => result.finalReturn === null ? [] : [result.finalReturn])),
      hit2xBeforeMinus50: complete.filter((result) => result.hit2xBeforeMinus50 === true).length,
    }];
  }));
  return {
    methodology: "gross first-observable-price baseline; 60s minimum detection delay; no fees, taxes, slippage, or risk vetoes",
    researchValidForProfitability: false,
    warnings: [
      "Gross reserve-implied returns are not executable returns.",
      "No historical USD liquidity, position sizing, price impact, taxes, or sellability vetoes are applied.",
      "Incomplete horizons are excluded rather than treated as wins or losses.",
    ],
    eventsPath,
    dataStart: Math.min(...events.map((event) => event.observedAt)),
    dataEnd,
    discoveredPools: discoveries.size,
    enteredPools: pools.length,
    aggregate,
    pools,
  };
}

if (process.argv[1]?.endsWith("/baseline.js")) {
  const eventsPath = resolve(process.argv[2] ?? "");
  const outputPath = resolve(process.argv[3] ?? "data/backtests/baseline.json");
  const report = runBaseline(eventsPath) as {
    methodology: string;
    researchValidForProfitability: boolean;
    discoveredPools: number;
    enteredPools: number;
    aggregate: unknown;
  };
  writeJsonAtomic(outputPath, report);
  console.log(JSON.stringify({
    outputPath,
    methodology: report.methodology,
    researchValidForProfitability: report.researchValidForProfitability,
    discoveredPools: report.discoveredPools,
    enteredPools: report.enteredPools,
    aggregate: report.aggregate,
  }, null, 2));
}
