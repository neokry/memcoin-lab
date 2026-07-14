import type { HolderConcentrationSnapshot, V2LpOwnershipSnapshot } from "./snapshots.js";
import type { RiskEvidence } from "./types.js";
import type { V3PositionSnapshot } from "./v3-position-ledger.js";

export interface RiskVetoReason {
  readonly code: string;
  readonly sourceBlock: number;
  readonly detail: string;
}

export interface RiskVetoOutput {
  readonly accepted: boolean;
  readonly sourceBlock: number;
  readonly reasons: readonly RiskVetoReason[];
}

export interface RiskVetoInput {
  readonly sourceBlock: number;
  readonly holderEvidence: RiskEvidence<HolderConcentrationSnapshot>;
  readonly liquidityEvidence: RiskEvidence<V2LpOwnershipSnapshot | V3PositionSnapshot>;
  readonly maxTop1Bps: bigint;
  readonly maxTop5Bps: bigint;
  readonly minBurnedV2LpBps?: bigint;
}

function evidenceReasons(name: string, sourceBlock: number, evidence: RiskEvidence<unknown>): RiskVetoReason[] {
  if (evidence.sourceBlock !== sourceBlock) {
    return [{ code: `${name}_wrong_source_block`, sourceBlock: evidence.sourceBlock, detail: `Expected block ${sourceBlock}` }];
  }
  if (evidence.state === "confirmed") {
    if (typeof evidence.value === "object" && evidence.value !== null && "sourceBlock" in evidence.value &&
        evidence.value.sourceBlock !== sourceBlock) {
      return [{ code: `${name}_value_wrong_source_block`, sourceBlock: evidence.sourceBlock, detail: `Snapshot value is not from block ${sourceBlock}` }];
    }
    return [];
  }
  return [{
    code: `${name}_${evidence.state}`,
    sourceBlock: evidence.sourceBlock,
    detail: evidence.reasons.join("; ") || `${name} evidence is ${evidence.state}`,
  }];
}

function isV2(snapshot: V2LpOwnershipSnapshot | V3PositionSnapshot): snapshot is V2LpOwnershipSnapshot {
  return "burnedShareBps" in snapshot;
}

export function evaluateRiskVeto(input: RiskVetoInput): RiskVetoOutput {
  if (!Number.isSafeInteger(input.sourceBlock) || input.sourceBlock < 0) {
    throw new RangeError("sourceBlock must be a non-negative safe integer");
  }
  for (const [name, value] of [["maxTop1Bps", input.maxTop1Bps], ["maxTop5Bps", input.maxTop5Bps]] as const) {
    if (value < 0n || value > 10_000n) throw new RangeError(`${name} must be from 0 to 10000`);
  }
  if (input.minBurnedV2LpBps !== undefined && (input.minBurnedV2LpBps < 0n || input.minBurnedV2LpBps > 10_000n)) {
    throw new RangeError("minBurnedV2LpBps must be from 0 to 10000");
  }
  const reasons = [
    ...evidenceReasons("holder_evidence", input.sourceBlock, input.holderEvidence),
    ...evidenceReasons("liquidity_evidence", input.sourceBlock, input.liquidityEvidence),
  ];
  if (input.holderEvidence.state === "confirmed") {
    if (input.holderEvidence.value.top1.shareBps > input.maxTop1Bps) reasons.push({
      code: "holder_top1_concentration",
      sourceBlock: input.sourceBlock,
      detail: `${input.holderEvidence.value.top1.shareBps} bps exceeds ${input.maxTop1Bps} bps`,
    });
    if (input.holderEvidence.value.top5.shareBps > input.maxTop5Bps) reasons.push({
      code: "holder_top5_concentration",
      sourceBlock: input.sourceBlock,
      detail: `${input.holderEvidence.value.top5.shareBps} bps exceeds ${input.maxTop5Bps} bps`,
    });
  }
  if (input.liquidityEvidence.state === "confirmed" && input.minBurnedV2LpBps !== undefined && isV2(input.liquidityEvidence.value) &&
      input.liquidityEvidence.value.burnedShareBps < input.minBurnedV2LpBps) {
    reasons.push({
      code: "v2_lp_burn_below_minimum",
      sourceBlock: input.sourceBlock,
      detail: `${input.liquidityEvidence.value.burnedShareBps} bps is below ${input.minBurnedV2LpBps} bps`,
    });
  }
  return { accepted: reasons.length === 0, sourceBlock: input.sourceBlock, reasons };
}
