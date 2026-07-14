import type { Address } from "viem";
import { confirmed, type RiskEvidence } from "./types.js";
import type { TransferLedger } from "./transfer-ledger.js";

export interface ConcentrationBand {
  readonly amount: bigint;
  readonly shareBps: bigint;
}

export interface HolderConcentrationSnapshot {
  readonly sourceBlock: number;
  readonly totalSupply: bigint;
  readonly includedSupply: bigint;
  readonly excludedSupply: bigint;
  readonly holderCount: number;
  readonly top1: ConcentrationBand;
  readonly top5: ConcentrationBand;
  readonly top10: ConcentrationBand;
}

export interface V2LpOwnershipSnapshot {
  readonly sourceBlock: number;
  readonly totalSupply: bigint;
  readonly burnedAmount: bigint;
  readonly burnedShareBps: bigint;
  readonly circulatingSupply: bigint;
  readonly linkedAmount: bigint;
  readonly linkedShareBps: bigint;
  readonly holderCount: number;
}

function normalizedSet(addresses: readonly Address[]): Set<string> {
  return new Set(addresses.map((address) => address.toLowerCase()));
}

function shareBps(amount: bigint, denominator: bigint): bigint {
  return denominator === 0n ? 0n : amount * 10_000n / denominator;
}

function passThroughFailure<T>(evidence: RiskEvidence<unknown>): RiskEvidence<T> {
  return { state: evidence.state as "absent" | "unknown" | "unsupported", sourceBlock: evidence.sourceBlock, value: null, reasons: evidence.reasons };
}

export function holderConcentrationAt(input: {
  readonly ledger: TransferLedger;
  readonly asOfBlock: number;
  readonly excludedAddresses: readonly Address[];
}): RiskEvidence<HolderConcentrationSnapshot> {
  const state = input.ledger.stateAt(input.asOfBlock);
  if (state.state !== "confirmed") return passThroughFailure(state);
  const excluded = normalizedSet(input.excludedAddresses);
  const includedBalances: bigint[] = [];
  let excludedSupply = 0n;
  for (const [address, balance] of state.value.balances) {
    if (excluded.has(address)) excludedSupply += balance;
    else if (balance > 0n) includedBalances.push(balance);
  }
  includedBalances.sort((left, right) => left === right ? 0 : left > right ? -1 : 1);
  const includedSupply = includedBalances.reduce((sum, balance) => sum + balance, 0n);
  const band = (count: number): ConcentrationBand => {
    const amount = includedBalances.slice(0, count).reduce((sum, balance) => sum + balance, 0n);
    return { amount, shareBps: shareBps(amount, includedSupply) };
  };
  return confirmed(input.asOfBlock, {
    sourceBlock: input.asOfBlock,
    totalSupply: state.value.totalSupply,
    includedSupply,
    excludedSupply,
    holderCount: includedBalances.length,
    top1: band(1),
    top5: band(5),
    top10: band(10),
  });
}

export function v2LpOwnershipAt(input: {
  readonly ledger: TransferLedger;
  readonly asOfBlock: number;
  readonly burnAddresses: readonly Address[];
  readonly linkedAddresses: readonly Address[];
}): RiskEvidence<V2LpOwnershipSnapshot> {
  const state = input.ledger.stateAt(input.asOfBlock);
  if (state.state !== "confirmed") return passThroughFailure(state);
  const burns = normalizedSet(input.burnAddresses);
  const linked = normalizedSet(input.linkedAddresses);
  let burnedAmount = 0n;
  let linkedAmount = 0n;
  let holderCount = 0;
  for (const [address, balance] of state.value.balances) {
    if (burns.has(address)) burnedAmount += balance;
    else {
      holderCount += 1;
      if (linked.has(address)) linkedAmount += balance;
    }
  }
  const circulatingSupply = state.value.totalSupply - burnedAmount;
  return confirmed(input.asOfBlock, {
    sourceBlock: input.asOfBlock,
    totalSupply: state.value.totalSupply,
    burnedAmount,
    burnedShareBps: shareBps(burnedAmount, state.value.totalSupply),
    circulatingSupply,
    linkedAmount,
    linkedShareBps: shareBps(linkedAmount, circulatingSupply),
    holderCount,
  });
}
