import { getAddress, type Address } from "viem";
import { confirmed, unknown, unsupported, type LogPosition, type RiskEvidence, type V3LiquidityEvent } from "./types.js";

export interface V3Position {
  readonly owner: Address;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidity: bigint;
}

export interface V3PositionSnapshot {
  readonly sourceBlock: number;
  readonly positions: readonly V3Position[];
  readonly totalLiquidityAcrossRanges: bigint;
}

export interface V3PositionLedgerStorageMetrics {
  readonly journalEntries: number;
  readonly livePositionEntries: number;
  readonly fullStateCheckpoints: 0;
}

interface PositionJournalEntry {
  readonly blockNumber: number;
  readonly owner: Address;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidityDelta: bigint;
}

function comparePosition(left: LogPosition, right: LogPosition): number {
  return left.blockNumber - right.blockNumber || left.transactionIndex - right.transactionIndex || left.logIndex - right.logIndex;
}

function key(owner: Address, tickLower: number, tickUpper: number): string {
  return `${owner.toLowerCase()}:${tickLower}:${tickUpper}`;
}

export class V3PositionLedger {
  readonly poolAddress: Address;
  private readonly creationBlock: number;
  private readonly completeFromCreation: boolean;
  private readonly positions = new Map<string, V3Position>();
  private readonly journal: PositionJournalEntry[] = [];
  private lastPosition: LogPosition | null = null;
  private coverageThroughBlock: number;
  private failure: { state: "unknown" | "unsupported"; reason: string } | null = null;

  constructor(options: { readonly poolAddress: Address; readonly creationBlock: number; readonly completeFromCreation: boolean }) {
    if (!Number.isSafeInteger(options.creationBlock) || options.creationBlock < 0) throw new RangeError("creationBlock must be a non-negative safe integer");
    this.poolAddress = getAddress(options.poolAddress);
    this.creationBlock = options.creationBlock;
    this.completeFromCreation = options.completeFromCreation;
    this.coverageThroughBlock = options.creationBlock - 1;
  }

  apply(event: V3LiquidityEvent): void {
    this.assertUsable();
    for (const [name, value] of [["blockNumber", event.blockNumber], ["transactionIndex", event.transactionIndex], ["logIndex", event.logIndex]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) this.invalidate(`${name} must be a non-negative safe integer`);
    }
    if (event.poolAddress.toLowerCase() !== this.poolAddress.toLowerCase()) this.invalidate("Liquidity event pool does not match ledger pool");
    if (event.blockNumber < this.creationBlock) this.invalidate("Liquidity event predates pool creation");
    if (event.blockNumber <= this.coverageThroughBlock) this.invalidate("V3 event falls within coverage that was already sealed");
    if (this.lastPosition !== null && comparePosition(event, this.lastPosition) <= 0) this.invalidate("V3 events are duplicate or out of chronological order");
    if (event.tickLower >= event.tickUpper) this.invalidate("V3 tickLower must be below tickUpper");
    if ((event.eventName === "mint" && event.amount <= 0n) || event.amount < 0n ||
        (event.eventName === "mint" && event.liquidityDelta !== event.amount) ||
        (event.eventName === "burn" && event.liquidityDelta !== -event.amount)) {
      this.invalidate("V3 liquidity delta does not match event type and amount");
    }
    const positionKey = key(event.owner, event.tickLower, event.tickUpper);
    const existing = this.positions.get(positionKey);
    const current = existing?.liquidity ?? 0n;
    const next = current + event.liquidityDelta;
    if (next < 0n) this.invalidate(`V3 burn exceeds position liquidity for ${positionKey}`);
    if (next === 0n) this.positions.delete(positionKey);
    else this.positions.set(positionKey, {
      owner: event.owner,
      tickLower: event.tickLower,
      tickUpper: event.tickUpper,
      liquidity: next,
    });
    this.lastPosition = event;
    this.journal.push({
      blockNumber: event.blockNumber,
      owner: event.owner,
      tickLower: event.tickLower,
      tickUpper: event.tickUpper,
      liquidityDelta: event.liquidityDelta,
    });
  }

  sealCoverageThrough(blockNumber: number): void {
    this.assertUsable();
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new RangeError("coverageThroughBlock must be a non-negative safe integer");
    if (blockNumber < this.coverageThroughBlock || (this.lastPosition !== null && blockNumber < this.lastPosition.blockNumber)) {
      this.invalidate("V3 coverage cannot move backwards or precede an applied event");
    }
    this.coverageThroughBlock = blockNumber;
  }

  markIncomplete(reason: string): void {
    this.failure = { state: "unknown", reason: reason || "V3 liquidity history is incomplete" };
  }

  markUnsupported(reason: string): void {
    this.failure = { state: "unsupported", reason: reason || "V3 position reconstruction is unsupported" };
  }

  storageMetrics(): V3PositionLedgerStorageMetrics {
    return {
      journalEntries: this.journal.length,
      livePositionEntries: this.positions.size,
      fullStateCheckpoints: 0,
    };
  }

  snapshotAt(blockNumber: number): RiskEvidence<V3PositionSnapshot> {
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new RangeError("asOfBlock must be a non-negative safe integer");
    if (this.failure?.state === "unsupported") return unsupported(blockNumber, this.failure.reason);
    if (this.failure !== null) return unknown(blockNumber, this.failure.reason);
    if (!this.completeFromCreation) return unknown(blockNumber, "V3 liquidity history is not complete from pool creation");
    if (blockNumber < this.creationBlock) return unknown(blockNumber, "Requested block predates pool creation");
    if (blockNumber > this.coverageThroughBlock) return unknown(blockNumber, `V3 coverage ends at block ${this.coverageThroughBlock}`);
    const selected = new Map<string, V3Position>();
    for (const event of this.journal) {
      if (event.blockNumber > blockNumber) break;
      const positionKey = key(event.owner, event.tickLower, event.tickUpper);
      const next = (selected.get(positionKey)?.liquidity ?? 0n) + event.liquidityDelta;
      if (next === 0n) selected.delete(positionKey);
      else selected.set(positionKey, {
        owner: event.owner,
        tickLower: event.tickLower,
        tickUpper: event.tickUpper,
        liquidity: next,
      });
    }
    const positions = [...selected.values()].sort((left, right) =>
      left.owner.toLowerCase().localeCompare(right.owner.toLowerCase()) || left.tickLower - right.tickLower || left.tickUpper - right.tickUpper,
    );
    return confirmed(blockNumber, {
      sourceBlock: blockNumber,
      positions,
      totalLiquidityAcrossRanges: positions.reduce((sum, position) => sum + position.liquidity, 0n),
    });
  }

  private assertUsable(): void {
    if (this.failure !== null) throw new Error(`V3 position ledger is ${this.failure.state}: ${this.failure.reason}`);
  }

  private invalidate(reason: string): never {
    this.failure = { state: "unknown", reason };
    throw new Error(reason);
  }
}
