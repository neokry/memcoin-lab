import { getAddress, zeroAddress, type Address } from "viem";
import { confirmed, unknown, unsupported, type LogPosition, type RiskEvidence, type TransferEvent } from "./types.js";

export interface TransferState {
  readonly sourceBlock: number;
  readonly totalSupply: bigint;
  readonly balances: ReadonlyMap<string, bigint>;
}

export interface TransferLedgerOptions {
  readonly tokenAddress: Address;
  readonly creationBlock: number;
  readonly completeFromCreation: boolean;
}

export interface TransferLedgerStorageMetrics {
  readonly journalEntries: number;
  readonly liveBalanceEntries: number;
  readonly fullStateCheckpoints: 0;
}

interface TransferJournalEntry {
  readonly blockNumber: number;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
}

function comparePosition(left: LogPosition, right: LogPosition): number {
  return left.blockNumber - right.blockNumber ||
    left.transactionIndex - right.transactionIndex ||
    left.logIndex - right.logIndex;
}

function validateBlock(block: number, name: string): void {
  if (!Number.isSafeInteger(block) || block < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
}

export class TransferLedger {
  readonly tokenAddress: Address;
  readonly creationBlock: number;
  private readonly completeFromCreation: boolean;
  private readonly balances = new Map<string, bigint>();
  private readonly journal: TransferJournalEntry[] = [];
  private totalSupply = 0n;
  private lastPosition: LogPosition | null = null;
  private coverageThroughBlock: number;
  private failure: { state: "unknown" | "unsupported"; reason: string } | null = null;

  constructor(options: TransferLedgerOptions) {
    validateBlock(options.creationBlock, "creationBlock");
    this.tokenAddress = getAddress(options.tokenAddress);
    this.creationBlock = options.creationBlock;
    this.completeFromCreation = options.completeFromCreation;
    this.coverageThroughBlock = options.creationBlock - 1;
  }

  apply(event: TransferEvent): void {
    this.assertUsable();
    validateBlock(event.blockNumber, "event blockNumber");
    validateBlock(event.transactionIndex, "event transactionIndex");
    validateBlock(event.logIndex, "event logIndex");
    if (event.tokenAddress.toLowerCase() !== this.tokenAddress.toLowerCase()) {
      this.invalidate("Transfer token does not match ledger token");
    }
    if (event.blockNumber < this.creationBlock) this.invalidate("Transfer predates token creation block");
    if (event.blockNumber <= this.coverageThroughBlock) {
      this.invalidate("Transfer falls within coverage that was already sealed");
    }
    if (this.lastPosition !== null && comparePosition(event, this.lastPosition) <= 0) {
      this.invalidate("Transfer logs are duplicate or out of chronological order");
    }
    if (event.amount < 0n) this.invalidate("Transfer amount cannot be negative");

    const from = event.from.toLowerCase();
    const to = event.to.toLowerCase();
    const zero = zeroAddress.toLowerCase();
    if (from === zero && to === zero) {
      // Uniswap V2 permanently locks MINIMUM_LIQUIDITY this way.
      this.totalSupply += event.amount;
      this.credit(to, event.amount);
    } else if (from === zero) {
      this.totalSupply += event.amount;
      this.credit(to, event.amount);
    } else if (to === zero) {
      this.debit(from, event.amount);
      if (this.totalSupply < event.amount) this.invalidate("Burn exceeds reconstructed total supply");
      this.totalSupply -= event.amount;
    } else {
      this.debit(from, event.amount);
      this.credit(to, event.amount);
    }

    this.lastPosition = {
      blockNumber: event.blockNumber,
      transactionIndex: event.transactionIndex,
      logIndex: event.logIndex,
    };
    this.journal.push({ blockNumber: event.blockNumber, from, to, amount: event.amount });
  }

  sealCoverageThrough(blockNumber: number): void {
    this.assertUsable();
    validateBlock(blockNumber, "coverageThroughBlock");
    if (blockNumber < this.coverageThroughBlock) this.invalidate("Coverage cannot move backwards");
    if (this.lastPosition !== null && blockNumber < this.lastPosition.blockNumber) {
      this.invalidate("Coverage cannot end before an applied event");
    }
    this.coverageThroughBlock = blockNumber;
  }

  markIncomplete(reason: string): void {
    this.failure = { state: "unknown", reason: reason || "Transfer history is incomplete" };
  }

  markNonTransferBalanceChange(reason = "Token balances can change without Transfer events"): void {
    this.failure = { state: "unsupported", reason };
  }

  storageMetrics(): TransferLedgerStorageMetrics {
    return {
      journalEntries: this.journal.length,
      liveBalanceEntries: this.balances.size,
      fullStateCheckpoints: 0,
    };
  }

  stateAt(blockNumber: number): RiskEvidence<TransferState> {
    validateBlock(blockNumber, "asOfBlock");
    if (this.failure?.state === "unsupported") return unsupported(blockNumber, this.failure.reason);
    if (this.failure !== null) return unknown(blockNumber, this.failure.reason);
    if (!this.completeFromCreation) return unknown(blockNumber, "Transfer history is not complete from token creation");
    if (blockNumber < this.creationBlock) return unknown(blockNumber, "Requested block predates token creation");
    if (blockNumber > this.coverageThroughBlock) {
      return unknown(blockNumber, `Transfer coverage ends at block ${this.coverageThroughBlock}`);
    }

    const balances = new Map<string, bigint>();
    let totalSupply = 0n;
    const zero = zeroAddress.toLowerCase();
    for (const event of this.journal) {
      if (event.blockNumber > blockNumber) break;
      if (event.from === zero && event.to === zero) {
        totalSupply += event.amount;
        adjustReplayBalance(balances, event.to, event.amount);
      } else if (event.from === zero) {
        totalSupply += event.amount;
        adjustReplayBalance(balances, event.to, event.amount);
      } else if (event.to === zero) {
        adjustReplayBalance(balances, event.from, -event.amount);
        totalSupply -= event.amount;
      } else {
        adjustReplayBalance(balances, event.from, -event.amount);
        adjustReplayBalance(balances, event.to, event.amount);
      }
    }
    return confirmed(blockNumber, {
      sourceBlock: blockNumber,
      totalSupply,
      balances,
    });
  }

  private debit(address: string, amount: bigint): void {
    const current = this.balances.get(address) ?? 0n;
    if (current < amount) this.invalidate(`Transfer would make ${address} balance negative`);
    this.setBalance(address, current - amount);
  }

  private credit(address: string, amount: bigint): void {
    this.setBalance(address, (this.balances.get(address) ?? 0n) + amount);
  }

  private setBalance(address: string, amount: bigint): void {
    if (amount === 0n) this.balances.delete(address);
    else this.balances.set(address, amount);
  }

  private assertUsable(): void {
    if (this.failure !== null) throw new Error(`Risk ledger is ${this.failure.state}: ${this.failure.reason}`);
  }

  private invalidate(reason: string): never {
    this.failure = { state: "unknown", reason };
    throw new Error(reason);
  }
}

function adjustReplayBalance(balances: Map<string, bigint>, address: string, delta: bigint): void {
  const next = (balances.get(address) ?? 0n) + delta;
  if (next === 0n) balances.delete(address);
  else balances.set(address, next);
}
