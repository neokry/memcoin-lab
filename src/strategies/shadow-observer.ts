import { getAddress, type Address } from "viem";
import type { Action, Strategy } from "../engine/strategy.js";
import type { InternalEvent } from "../engine/events.js";
import type { NormalizedMarketSnapshot } from "../types.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface FrozenShadowPolicy {
  readonly id: string;
  readonly lookbackKey: "m5";
  readonly minimumActivityCount: number;
  readonly minimumBuyFlowShareBps: number | null;
  readonly minimumLiquidityUsd: number;
  readonly maximumFdvLiquidityRatio: number;
  readonly requiredQuoteAddress: Address;
}

export interface FrozenShadowProtocol {
  readonly protocolSha256: string;
  readonly testWindow: { readonly start: number; readonly end: number };
  readonly policy: unknown;
}

export interface FrozenCollectorCompatibility {
  readonly minLiquidityUsd: number;
  readonly maxFdvLiquidityRatio: number;
}

function frozenProtocolSha256(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized !== undefined && SHA256_PATTERN.test(normalized)
    ? normalized
    : null;
}

export function parseFrozenShadowPolicy(value: unknown): FrozenShadowPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Frozen shadow policy must be an object");
  }
  const input = value as Record<string, unknown>;
  const expected = [
    "id",
    "lookbackKey",
    "minimumActivityCount",
    "minimumBuyFlowShareBps",
    "minimumLiquidityUsd",
    "maximumFdvLiquidityRatio",
    "requiredQuoteAddress",
  ];
  const unknown = Object.keys(input).filter((key) => !expected.includes(key));
  const missing = expected.filter((key) => !Object.hasOwn(input, key));
  if (unknown.length > 0) throw new TypeError(`Frozen shadow policy has unknown field: ${unknown[0]}`);
  if (missing.length > 0) throw new TypeError(`Frozen shadow policy is missing field: ${missing[0]}`);
  if (typeof input.id !== "string" || input.id.trim().length === 0) throw new TypeError("Frozen shadow policy.id is invalid");
  if (input.lookbackKey !== "m5") throw new TypeError("Frozen shadow policy.lookbackKey must be m5");
  const integer = (candidate: unknown, field: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number => {
    if (!Number.isSafeInteger(candidate) || (candidate as number) < minimum || (candidate as number) > maximum) {
      throw new TypeError(`Frozen shadow policy.${field} is invalid`);
    }
    return candidate as number;
  };
  const finite = (candidate: unknown, field: string, minimum: number): number => {
    if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < minimum) {
      throw new TypeError(`Frozen shadow policy.${field} is invalid`);
    }
    return candidate;
  };
  return {
    id: input.id,
    lookbackKey: "m5",
    minimumActivityCount: integer(input.minimumActivityCount, "minimumActivityCount", 0),
    minimumBuyFlowShareBps: input.minimumBuyFlowShareBps === null
      ? null
      : integer(input.minimumBuyFlowShareBps, "minimumBuyFlowShareBps", 0, 10_000),
    minimumLiquidityUsd: finite(input.minimumLiquidityUsd, "minimumLiquidityUsd", 0),
    maximumFdvLiquidityRatio: finite(input.maximumFdvLiquidityRatio, "maximumFdvLiquidityRatio", 0),
    requiredQuoteAddress: (() => {
      if (typeof input.requiredQuoteAddress !== "string") {
        throw new TypeError("Frozen shadow policy.requiredQuoteAddress is invalid");
      }
      try {
        return getAddress(input.requiredQuoteAddress);
      } catch {
        throw new TypeError("Frozen shadow policy.requiredQuoteAddress is invalid");
      }
    })(),
  };
}

export function validateFrozenCollectorCompatibility(
  policyValue: unknown,
  config: FrozenCollectorCompatibility,
): FrozenShadowPolicy {
  const policy = parseFrozenShadowPolicy(policyValue);
  if (config.minLiquidityUsd !== policy.minimumLiquidityUsd) {
    throw new Error(
      `Collector minLiquidityUsd ${config.minLiquidityUsd} does not match frozen policy ${policy.minimumLiquidityUsd}`,
    );
  }
  if (config.maxFdvLiquidityRatio !== policy.maximumFdvLiquidityRatio) {
    throw new Error(
      `Collector maxFdvLiquidityRatio ${config.maxFdvLiquidityRatio} does not match frozen policy ${policy.maximumFdvLiquidityRatio}`,
    );
  }
  return policy;
}

function policyMatches(snapshot: Readonly<NormalizedMarketSnapshot>, policy: FrozenShadowPolicy): boolean {
  if (snapshot.quoteToken.toLowerCase() !== policy.requiredQuoteAddress.toLowerCase()) return false;
  const activity = snapshot.buysM5 + snapshot.sellsM5;
  if (activity < policy.minimumActivityCount) return false;
  if (policy.minimumBuyFlowShareBps !== null) {
    if (activity === 0 || Math.trunc(snapshot.buysM5 * 10_000 / activity) < policy.minimumBuyFlowShareBps) return false;
  }
  if (snapshot.liquidityUsd === null || snapshot.liquidityUsd < policy.minimumLiquidityUsd) return false;
  if (snapshot.fdvLiquidityRatio === null || snapshot.fdvLiquidityRatio > policy.maximumFdvLiquidityRatio) return false;
  return true;
}

/**
 * Persists prospectively observed market and pool state as inert replay input.
 * It deliberately makes no profitability claim and emits no trade intent.
 */
export class ShadowObserverStrategy implements Strategy {
  readonly name = "shadow-observer";
  readonly #pendingByPool = new Map<string, Readonly<NormalizedMarketSnapshot>>();
  readonly #activeEligiblePools = new Set<string>();
  readonly #protocolSha256: string | null;
  readonly #testWindow: FrozenShadowProtocol["testWindow"] | null;
  readonly #policy: FrozenShadowPolicy | null;

  constructor(protocol?: string | null | FrozenShadowProtocol) {
    if (typeof protocol === "object" && protocol !== null) {
      this.#protocolSha256 = frozenProtocolSha256(protocol.protocolSha256);
      if (this.#protocolSha256 === null) throw new TypeError("Frozen shadow protocol SHA-256 is invalid");
      if (!Number.isSafeInteger(protocol.testWindow.start) || !Number.isSafeInteger(protocol.testWindow.end)
        || protocol.testWindow.start < 0 || protocol.testWindow.end <= protocol.testWindow.start) {
        throw new TypeError("Frozen shadow protocol test window is invalid");
      }
      this.#testWindow = protocol.testWindow;
      this.#policy = parseFrozenShadowPolicy(protocol.policy);
    } else {
      this.#protocolSha256 = frozenProtocolSha256(protocol);
      this.#testWindow = null;
      this.#policy = null;
    }
  }

  syncState(): void {
    this.#pendingByPool.clear();
    this.#activeEligiblePools.clear();
  }

  processEvent(event: InternalEvent): readonly Action[] {
    if (event.type === "market.snapshot") {
      if (event.observedAt !== event.payload.observedAt) {
        throw new Error("Market event and payload observation times do not match");
      }
      const pool = event.payload.pairAddress.toLowerCase();
      const insideWindow = this.#testWindow === null
        || (event.observedAt >= this.#testWindow.start && event.observedAt < this.#testWindow.end);
      const eligible = event.payload.eligible && insideWindow
        && (this.#policy === null || policyMatches(event.payload, this.#policy));
      if (!eligible) {
        this.#activeEligiblePools.delete(pool);
        this.#pendingByPool.delete(pool);
      } else if (!this.#activeEligiblePools.has(pool)) {
        this.#pendingByPool.set(pool, event.payload);
      }
      return [];
    }
    if (event.type !== "pool.state") return [];
    if (event.observedAt !== event.payload.observedAt) {
      throw new Error("Pool-state event and payload observation times do not match");
    }

    const pool = event.payload.pairAddress.toLowerCase();
    const market = this.#pendingByPool.get(pool);
    if (market === undefined || market.observedAt !== event.payload.observedAt) return [];
    this.#pendingByPool.delete(pool);
    this.#activeEligiblePools.add(pool);

    const candidateKey = [
      "shadow:v1",
      market.baseToken.toLowerCase(),
      market.pairAddress.toLowerCase(),
      event.payload.blockNumber,
      event.observedAt,
    ].join(":");
    const confirmatoryEligible = this.#protocolSha256 !== null;

    return [{
      type: "record",
      strategy: this.name,
      eventSequence: event.sequence,
      createdAt: event.observedAt,
      payload: {
        key: candidateKey,
        value: {
          schemaVersion: 1,
          status: confirmatoryEligible
            ? "pending_exact_replay"
            : "exploratory_unfrozen_protocol",
          confirmatoryEligible,
          protocolSha256: this.#protocolSha256,
          policyId: this.#policy?.id ?? null,
          candidateKey,
          observedAt: event.observedAt,
          blockNumber: event.payload.blockNumber,
          pairAddress: market.pairAddress,
          tokenAddress: market.baseToken,
          quoteAddress: market.quoteToken,
          ammVersion: event.payload.ammVersion,
          eligible: market.eligible,
          rejectReasons: market.rejectReasons,
          priceUsd: market.priceUsd,
          liquidityUsd: market.liquidityUsd,
          fdv: market.fdv,
          fdvLiquidityRatio: market.fdvLiquidityRatio,
          volumeM5: market.volumeM5,
          buysM5: market.buysM5,
          sellsM5: market.sellsM5,
          reserve0: event.payload.reserve0,
          reserve1: event.payload.reserve1,
          sqrtPriceX96: event.payload.sqrtPriceX96,
          tick: event.payload.tick,
          activeLiquidity: event.payload.activeLiquidity,
        },
      },
    }];
  }
}
