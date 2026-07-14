import type {
  NormalizedMarketSnapshot,
  PoolRecord,
  PoolStateSnapshot,
} from "../types.js";
import type { Address, Hex } from "viem";

interface EventEnvelope<TType extends string, TPayload> {
  readonly type: TType;
  readonly sequence: number;
  readonly observedAt: number;
  readonly payload: TPayload;
}

export type PoolDiscoveredEvent = EventEnvelope<
  "pool.discovered",
  Readonly<PoolRecord>
>;

export type MarketSnapshotEvent = EventEnvelope<
  "market.snapshot",
  Readonly<NormalizedMarketSnapshot>
>;

export type PoolStateEvent = EventEnvelope<
  "pool.state",
  Readonly<PoolStateSnapshot>
>;

export interface AmmLogPayload {
  readonly chainId: number;
  readonly ammVersion: "v2" | "v3";
  readonly eventName: "initialize" | "swap" | "sync" | "mint" | "burn";
  readonly poolAddress: Address;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

export type AmmLogEvent = EventEnvelope<"amm.log", Readonly<AmmLogPayload>>;

export interface ScanCycleSummary {
  readonly runId: string;
  readonly startedAt: number;
  readonly completedAt: number;
  readonly discoveredPools: number;
  readonly marketSnapshots: number;
  readonly poolStateSnapshots: number;
  readonly errors: number;
}

export type ScanCompletedEvent = EventEnvelope<
  "scan.completed",
  Readonly<ScanCycleSummary>
>;

export type InternalEvent =
  | PoolDiscoveredEvent
  | MarketSnapshotEvent
  | PoolStateEvent
  | AmmLogEvent
  | ScanCompletedEvent;

export type InternalEventOf<TType extends InternalEvent["type"]> = Extract<
  InternalEvent,
  { type: TType }
>;
