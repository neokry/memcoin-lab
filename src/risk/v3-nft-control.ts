import { getAddress, zeroAddress, type Address } from "viem";
import type { V3LiquidityEvent, V3PositionManagerEvent } from "./types.js";
import type { V3PositionSnapshot } from "./v3-position-ledger.js";

export interface V3LiquidityController {
  readonly mechanism: "direct_pool_position" | "position_nft";
  readonly tokenId: bigint | null;
  readonly controller: Address;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidity: bigint;
}

export interface V3NftControlSnapshot {
  readonly sourceBlock: number;
  readonly positionManagerAddress: Address;
  readonly controllers: readonly V3LiquidityController[];
  readonly totalLiquidityAcrossRanges: bigint;
}

export class V3PositionManagerEventIndex {
  private readonly byTransaction = new Map<string, V3PositionManagerEvent[]>();
  private readonly byTokenId = new Map<bigint, V3PositionManagerEvent[]>();

  constructor(events: readonly V3PositionManagerEvent[]) {
    for (const event of [...events].sort(compareEvents)) {
      const transactionKey = event.transactionHash.toLowerCase();
      this.byTransaction.set(transactionKey, [...(this.byTransaction.get(transactionKey) ?? []), event]);
      this.byTokenId.set(event.tokenId, [...(this.byTokenId.get(event.tokenId) ?? []), event]);
    }
  }

  eventsForPool(poolEvents: readonly V3LiquidityEvent[], throughBlock: number): V3PositionManagerEvent[] {
    const tokenIds = new Set<bigint>();
    for (const poolEvent of poolEvents) {
      for (const event of this.byTransaction.get(poolEvent.transactionHash.toLowerCase()) ?? []) {
        if (event.eventName === (poolEvent.eventName === "mint" ? "increase" : "decrease") &&
          event.logIndex > poolEvent.logIndex && event.amount === poolEvent.amount) {
          tokenIds.add(event.tokenId);
        }
      }
    }
    return [...tokenIds]
      .flatMap((tokenId) => this.byTokenId.get(tokenId) ?? [])
      .filter((event) => event.blockNumber <= throughBlock)
      .sort(compareEvents);
  }
}

interface ManagedPosition {
  owner: Address;
  liquidity: bigint;
}

function key(tickLower: number, tickUpper: number): string {
  return `${tickLower}:${tickUpper}`;
}

function compareEvents(
  left: Pick<V3PositionManagerEvent, "blockNumber" | "transactionIndex" | "logIndex">,
  right: Pick<V3PositionManagerEvent, "blockNumber" | "transactionIndex" | "logIndex">,
): number {
  return left.blockNumber - right.blockNumber || left.transactionIndex - right.transactionIndex || left.logIndex - right.logIndex;
}

export function reconstructV3LiquidityControllers(input: {
  readonly sourceBlock: number;
  readonly positionManagerAddress: Address;
  readonly poolEvents: readonly V3LiquidityEvent[];
  readonly managerEvents: readonly V3PositionManagerEvent[];
  readonly poolSnapshot: V3PositionSnapshot;
}): V3NftControlSnapshot {
  const managerAddress = getAddress(input.positionManagerAddress);
  const managerEvents = [...input.managerEvents].sort(compareEvents);
  const usedManagerEvents = new Set<V3PositionManagerEvent>();
  const rangeByTokenId = new Map<bigint, { readonly tickLower: number; readonly tickUpper: number }>();
  for (const poolEvent of input.poolEvents) {
    if (poolEvent.owner.toLowerCase() !== managerAddress.toLowerCase() || poolEvent.amount === 0n) continue;
    const managerEventName = poolEvent.eventName === "mint" ? "increase" : "decrease";
    const candidates = managerEvents.filter((event) =>
      event.eventName === managerEventName &&
      event.transactionHash.toLowerCase() === poolEvent.transactionHash.toLowerCase() &&
      event.logIndex > poolEvent.logIndex &&
      event.amount === poolEvent.amount &&
      !usedManagerEvents.has(event));
    if (candidates.length !== 1) {
      throw new Error(`Cannot uniquely correlate ${poolEvent.eventName} at ${poolEvent.transactionHash}:${poolEvent.logIndex}`);
    }
    const managerEvent = candidates[0]!;
    usedManagerEvents.add(managerEvent);
    const range = rangeByTokenId.get(managerEvent.tokenId);
    if (range !== undefined && (range.tickLower !== poolEvent.tickLower || range.tickUpper !== poolEvent.tickUpper)) {
      throw new Error(`Position NFT ${managerEvent.tokenId} maps to conflicting pool ranges`);
    }
    rangeByTokenId.set(managerEvent.tokenId, { tickLower: poolEvent.tickLower, tickUpper: poolEvent.tickUpper });
  }

  const managed = new Map<bigint, ManagedPosition>();
  for (const event of managerEvents) {
    if (event.blockNumber > input.sourceBlock) throw new Error("Position-manager evidence is from after the decision block");
    if (!rangeByTokenId.has(event.tokenId)) continue;
    if (event.eventName === "transfer") {
      const prior = managed.get(event.tokenId);
      if (event.from.toLowerCase() === zeroAddress) {
        if (prior !== undefined) throw new Error(`Position NFT ${event.tokenId} was minted more than once`);
        managed.set(event.tokenId, { owner: event.to, liquidity: 0n });
      } else {
        if (prior === undefined || prior.owner.toLowerCase() !== event.from.toLowerCase()) {
          throw new Error(`Position NFT ${event.tokenId} transfer ownership is inconsistent`);
        }
        prior.owner = event.to;
      }
      continue;
    }
    const position = managed.get(event.tokenId);
    if (position === undefined) throw new Error(`Position NFT ${event.tokenId} liquidity changed before mint`);
    const next = position.liquidity + event.liquidityDelta;
    if (next < 0n) throw new Error(`Position NFT ${event.tokenId} decrease exceeds liquidity`);
    position.liquidity = next;
  }

  const controllers: V3LiquidityController[] = [];
  for (const position of input.poolSnapshot.positions) {
    if (position.owner.toLowerCase() !== managerAddress.toLowerCase()) {
      controllers.push({
        mechanism: "direct_pool_position",
        tokenId: null,
        controller: position.owner,
        tickLower: position.tickLower,
        tickUpper: position.tickUpper,
        liquidity: position.liquidity,
      });
    }
  }
  for (const [tokenId, position] of managed) {
    if (position.liquidity === 0n) continue;
    const range = rangeByTokenId.get(tokenId);
    if (range === undefined) throw new Error(`Position NFT ${tokenId} has no correlated pool range`);
    controllers.push({
      mechanism: "position_nft",
      tokenId,
      controller: position.owner,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
      liquidity: position.liquidity,
    });
  }

  const expectedByRange = new Map<string, bigint>();
  for (const position of input.poolSnapshot.positions) {
    if (position.owner.toLowerCase() !== managerAddress.toLowerCase()) continue;
    expectedByRange.set(key(position.tickLower, position.tickUpper), position.liquidity);
  }
  const actualByRange = new Map<string, bigint>();
  for (const controller of controllers) {
    if (controller.mechanism !== "position_nft") continue;
    const range = key(controller.tickLower, controller.tickUpper);
    actualByRange.set(range, (actualByRange.get(range) ?? 0n) + controller.liquidity);
  }
  if (expectedByRange.size !== actualByRange.size || [...expectedByRange].some(([range, amount]) => actualByRange.get(range) !== amount)) {
    throw new Error("Position NFT liquidity does not reconcile to pool Mint/Burn history");
  }
  const totalLiquidityAcrossRanges = controllers.reduce((sum, controller) => sum + controller.liquidity, 0n);
  if (totalLiquidityAcrossRanges !== input.poolSnapshot.totalLiquidityAcrossRanges) {
    throw new Error("Controller liquidity does not reconcile to the pool snapshot");
  }
  return {
    sourceBlock: input.sourceBlock,
    positionManagerAddress: managerAddress,
    controllers: controllers.sort((left, right) => {
      const addressOrder = left.controller.toLowerCase().localeCompare(right.controller.toLowerCase());
      if (addressOrder !== 0) return addressOrder;
      const leftTokenId = left.tokenId ?? -1n;
      const rightTokenId = right.tokenId ?? -1n;
      return leftTokenId === rightTokenId ? 0 : leftTokenId < rightTokenId ? -1 : 1;
    }),
    totalLiquidityAcrossRanges,
  };
}
