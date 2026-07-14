import type { Address, Hex } from "viem";

export type EvidenceState = "confirmed" | "absent" | "unknown" | "unsupported";

export type RiskEvidence<T> =
  | { readonly state: "confirmed"; readonly sourceBlock: number; readonly value: T; readonly reasons: readonly string[] }
  | { readonly state: "absent" | "unknown" | "unsupported"; readonly sourceBlock: number; readonly value: null; readonly reasons: readonly string[] };

export interface OrderedLog {
  readonly address: Address;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly removed?: boolean;
}

export interface LogPosition {
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly logIndex: number;
}

export interface TransferEvent extends LogPosition {
  readonly tokenAddress: Address;
  readonly transactionHash: Hex;
  readonly from: Address;
  readonly to: Address;
  readonly amount: bigint;
}

interface V3LiquidityBase extends LogPosition {
  readonly poolAddress: Address;
  readonly transactionHash: Hex;
  readonly owner: Address;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly amount: bigint;
  readonly amount0: bigint;
  readonly amount1: bigint;
}

export type V3LiquidityEvent =
  | (V3LiquidityBase & { readonly eventName: "mint"; readonly sender: Address; readonly liquidityDelta: bigint })
  | (V3LiquidityBase & { readonly eventName: "burn"; readonly sender: null; readonly liquidityDelta: bigint });

export type V3PositionManagerEvent =
  | (LogPosition & {
      readonly eventName: "transfer";
      readonly transactionHash: Hex;
      readonly from: Address;
      readonly to: Address;
      readonly tokenId: bigint;
    })
  | (LogPosition & {
      readonly eventName: "increase" | "decrease";
      readonly transactionHash: Hex;
      readonly tokenId: bigint;
      readonly amount: bigint;
      readonly amount0: bigint;
      readonly amount1: bigint;
      readonly liquidityDelta: bigint;
    });

export function confirmed<T>(sourceBlock: number, value: T): RiskEvidence<T> {
  return { state: "confirmed", sourceBlock, value, reasons: [] };
}

export function absent<T>(sourceBlock: number, reason: string): RiskEvidence<T> {
  return { state: "absent", sourceBlock, value: null, reasons: [reason] };
}

export function unknown<T>(sourceBlock: number, ...reasons: readonly string[]): RiskEvidence<T> {
  return { state: "unknown", sourceBlock, value: null, reasons };
}

export function unsupported<T>(sourceBlock: number, ...reasons: readonly string[]): RiskEvidence<T> {
  return { state: "unsupported", sourceBlock, value: null, reasons };
}
