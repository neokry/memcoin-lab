import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, zeroAddress, type Address } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import { decodeTransferLog, decodeV3LiquidityLog, decodeV3PositionManagerLog } from "./logs.js";
import { holderConcentrationAt, v2LpOwnershipAt } from "./snapshots.js";
import { auditedPermanentV3Locker } from "./known-lockers.js";
import { RiskLogStore, riskSubjectId, type RiskSubjectKind } from "./store.js";
import { TransferLedger } from "./transfer-ledger.js";
import type { OrderedLog, RiskEvidence } from "./types.js";
import { V3PositionLedger, type V3PositionSnapshot } from "./v3-position-ledger.js";
import {
  reconstructV3LiquidityControllers,
  V3PositionManagerEventIndex,
  type V3NftControlSnapshot,
} from "./v3-nft-control.js";

const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD" as Address;

export interface RiskAssessmentCase {
  readonly caseId: string;
  readonly ammVersion: "v2" | "v3";
  readonly tokenAddress: Address;
  readonly tokenCreationBlock: number;
  readonly poolAddress: Address;
  readonly poolCreationBlock: number;
  readonly decisionBlock: number;
  readonly creatorAddresses: readonly Address[];
  readonly unsupportedCreationRoles?: readonly ("token" | "pool" | "position_manager")[];
  readonly positionManagerAddress?: Address;
  readonly positionManagerCreationBlock?: number;
}

export interface RiskAssessmentThresholds {
  readonly maxHolderTop1Bps: bigint;
  readonly maxHolderTop5Bps: bigint;
  readonly minV2BurnedLpBps: bigint;
  readonly maxV2CreatorLinkedLpBps: bigint;
}

export interface RiskAssessmentStatus {
  readonly status: "pass" | "veto" | "unknown";
  readonly reasons: readonly string[];
}

export interface RiskAssessment {
  readonly caseId: string;
  readonly ammVersion: "v2" | "v3";
  readonly tokenAddress: Address;
  readonly poolAddress: Address;
  readonly decisionBlock: number;
  readonly holders: RiskAssessmentStatus;
  readonly liquidity: RiskAssessmentStatus;
  readonly holderSnapshot: unknown;
  readonly liquiditySnapshot: unknown;
  readonly directV3PositionSnapshot: unknown;
  readonly v3NftControlSnapshot?: unknown;
  readonly liquidityAssumptions?: readonly string[];
}

interface ReplaySource {
  getSubject(id: string): ReturnType<RiskLogStore["getSubject"]>;
  getReplay(id: string): ReturnType<RiskLogStore["getReplay"]>;
  getReplayThrough?(id: string, throughBlock: number): ReturnType<RiskLogStore["getReplay"]>;
}

function integer(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

function bps(value: unknown, name: string): bigint {
  const parsed = typeof value === "string" && /^\d+$/u.test(value) ? BigInt(value) : null;
  if (parsed === null || parsed < 0n || parsed > 10_000n) throw new TypeError(`${name} must be a basis-point string`);
  return parsed;
}

function parseCase(value: unknown, index: number): RiskAssessmentCase {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`Case ${index} must be an object`);
  const row = value as Record<string, unknown>;
  if (typeof row.caseId !== "string" || row.caseId.length === 0) throw new TypeError(`Case ${index} requires caseId`);
  if (row.ammVersion !== "v2" && row.ammVersion !== "v3") throw new TypeError(`Case ${index} has invalid ammVersion`);
  if (typeof row.tokenAddress !== "string" || typeof row.poolAddress !== "string") throw new TypeError(`Case ${index} requires addresses`);
  if (!Array.isArray(row.creatorAddresses) || row.creatorAddresses.some((address) => typeof address !== "string")) {
    throw new TypeError(`Case ${index} creatorAddresses must be an array`);
  }
  const unsupportedCreationRoles = row.unsupportedCreationRoles === undefined ? undefined : (() => {
    if (!Array.isArray(row.unsupportedCreationRoles) || row.unsupportedCreationRoles.length === 0 ||
        row.unsupportedCreationRoles.some((role) =>
          role !== "token" && role !== "pool" && role !== "position_manager") ||
        new Set(row.unsupportedCreationRoles).size !== row.unsupportedCreationRoles.length) {
      throw new TypeError(`Case ${index} has invalid unsupportedCreationRoles`);
    }
    return row.unsupportedCreationRoles as Array<"token" | "pool" | "position_manager">;
  })();
  const v3Fields = row.ammVersion === "v3" ? (() => {
    if (typeof row.positionManagerAddress !== "string") throw new TypeError(`Case ${index} requires positionManagerAddress for V3`);
    return {
      positionManagerAddress: getAddress(row.positionManagerAddress),
      positionManagerCreationBlock: integer(row.positionManagerCreationBlock, `Case ${index} positionManagerCreationBlock`),
    };
  })() : {};
  return {
    caseId: row.caseId,
    ammVersion: row.ammVersion,
    tokenAddress: getAddress(row.tokenAddress),
    tokenCreationBlock: integer(row.tokenCreationBlock, `Case ${index} tokenCreationBlock`),
    poolAddress: getAddress(row.poolAddress),
    poolCreationBlock: integer(row.poolCreationBlock, `Case ${index} poolCreationBlock`),
    decisionBlock: integer(row.decisionBlock, `Case ${index} decisionBlock`),
    creatorAddresses: (row.creatorAddresses as string[]).map(getAddress),
    ...(unsupportedCreationRoles === undefined ? {} : { unsupportedCreationRoles }),
    ...v3Fields,
  };
}

export function parseRiskAssessmentManifest(value: unknown): {
  readonly cases: readonly RiskAssessmentCase[];
  readonly thresholds: RiskAssessmentThresholds;
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Risk assessment manifest must be an object");
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.cases) || row.cases.length === 0) throw new TypeError("Risk assessment manifest requires cases");
  if (row.thresholds === null || typeof row.thresholds !== "object" || Array.isArray(row.thresholds)) {
    throw new TypeError("Risk assessment manifest requires thresholds");
  }
  const thresholds = row.thresholds as Record<string, unknown>;
  return {
    cases: row.cases.map(parseCase),
    thresholds: {
      maxHolderTop1Bps: bps(thresholds.maxHolderTop1Bps, "maxHolderTop1Bps"),
      maxHolderTop5Bps: bps(thresholds.maxHolderTop5Bps, "maxHolderTop5Bps"),
      minV2BurnedLpBps: bps(thresholds.minV2BurnedLpBps, "minV2BurnedLpBps"),
      maxV2CreatorLinkedLpBps: bps(thresholds.maxV2CreatorLinkedLpBps, "maxV2CreatorLinkedLpBps"),
    },
  };
}

function replay(source: ReplaySource, kind: RiskSubjectKind, address: Address, fromBlock: number, throughBlock: number): {
  readonly complete: boolean;
  readonly logs: readonly OrderedLog[];
  readonly reason: string | null;
} {
  const id = riskSubjectId({ kind, address, fromBlock, throughBlock });
  const subject = source.getSubject(id);
  if (subject === null) return { complete: false, logs: [], reason: `Missing indexed subject ${id}` };
  if (subject.status !== "complete" || subject.throughBlock < throughBlock) {
    return { complete: false, logs: [], reason: `Indexed coverage ends before block ${throughBlock}` };
  }
  const logs = source.getReplayThrough === undefined
    ? source.getReplay(id).logs.filter((log) => log.blockNumber <= throughBlock)
    : source.getReplayThrough(id, throughBlock).logs;
  return { complete: true, logs, reason: null };
}

function failureStatus(reason: string): RiskAssessmentStatus {
  return { status: "unknown", reasons: [reason] };
}

function compactEvidence<T>(evidence: RiskEvidence<T>): unknown {
  if (evidence.state !== "confirmed") return evidence;
  return JSON.parse(JSON.stringify(evidence, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)) as unknown;
}

export function assessRiskCase(
  source: ReplaySource,
  input: RiskAssessmentCase,
  thresholds: RiskAssessmentThresholds,
  managerEventIndex?: V3PositionManagerEventIndex,
): RiskAssessment {
  const identity = {
    caseId: input.caseId,
    ammVersion: input.ammVersion,
    tokenAddress: input.tokenAddress,
    poolAddress: input.poolAddress,
    decisionBlock: input.decisionBlock,
  } as const;
  if (input.unsupportedCreationRoles !== undefined) {
    const reason = `Unsupported creation provenance: ${input.unsupportedCreationRoles.join(",")}`;
    return {
      ...identity,
      holders: failureStatus(reason),
      liquidity: failureStatus(reason),
      holderSnapshot: null,
      liquiditySnapshot: null,
      directV3PositionSnapshot: null,
      ...(input.ammVersion === "v3" ? { v3NftControlSnapshot: null } : {}),
    };
  }
  const tokenReplay = replay(source, "token_transfer", input.tokenAddress, input.tokenCreationBlock, input.decisionBlock);
  if (!tokenReplay.complete) {
    const holders = failureStatus(tokenReplay.reason ?? "Token history is incomplete");
    return { ...identity, holders, liquidity: failureStatus("Holder evidence is incomplete"), holderSnapshot: null, liquiditySnapshot: null, directV3PositionSnapshot: null };
  }

  let holderEvidence;
  try {
    const ledger = new TransferLedger({ tokenAddress: input.tokenAddress, creationBlock: input.tokenCreationBlock, completeFromCreation: true });
    for (const log of tokenReplay.logs) ledger.apply(decodeTransferLog(log));
    ledger.sealCoverageThrough(input.decisionBlock);
    holderEvidence = holderConcentrationAt({
      ledger,
      asOfBlock: input.decisionBlock,
      excludedAddresses: [zeroAddress, DEAD_ADDRESS, input.poolAddress],
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const holders = failureStatus(`Holder reconstruction failed: ${reason}`);
    return { ...identity, holders, liquidity: failureStatus("Holder reconstruction failed"), holderSnapshot: null, liquiditySnapshot: null, directV3PositionSnapshot: null };
  }

  const holderReasons: string[] = [];
  if (holderEvidence.state !== "confirmed") holderReasons.push(...holderEvidence.reasons);
  else {
    if (holderEvidence.value.top1.shareBps > thresholds.maxHolderTop1Bps) holderReasons.push("holder_top1_concentration");
    if (holderEvidence.value.top5.shareBps > thresholds.maxHolderTop5Bps) holderReasons.push("holder_top5_concentration");
  }
  const holders: RiskAssessmentStatus = {
    status: holderEvidence.state !== "confirmed" ? "unknown" : holderReasons.length > 0 ? "veto" : "pass",
    reasons: holderReasons,
  };

  if (input.ammVersion === "v3") {
    const poolReplay = replay(source, "v3_pool_liquidity", input.poolAddress, input.poolCreationBlock, input.decisionBlock);
    if (!poolReplay.complete) return {
      ...identity,
      holders,
      liquidity: failureStatus(poolReplay.reason ?? "V3 pool history is incomplete"),
      holderSnapshot: compactEvidence(holderEvidence),
      liquiditySnapshot: null,
      directV3PositionSnapshot: null,
      v3NftControlSnapshot: null,
    };
    if (input.positionManagerAddress === undefined || input.positionManagerCreationBlock === undefined) return {
      ...identity,
      holders,
      liquidity: failureStatus("V3 position-manager provenance is missing"),
      holderSnapshot: compactEvidence(holderEvidence),
      liquiditySnapshot: null,
      directV3PositionSnapshot: null,
      v3NftControlSnapshot: null,
    };
    try {
      const poolEvents = poolReplay.logs.map(decodeV3LiquidityLog);
      let managerEvents;
      if (managerEventIndex === undefined) {
        const managerReplay = replay(
          source,
          "v3_position_manager",
          input.positionManagerAddress,
          input.positionManagerCreationBlock,
          input.decisionBlock,
        );
        if (!managerReplay.complete) throw new Error(managerReplay.reason ?? "V3 position-manager history is incomplete");
        managerEvents = managerReplay.logs.map(decodeV3PositionManagerLog);
      } else {
        const managerSubject = source.getSubject(riskSubjectId({
          kind: "v3_position_manager",
          address: input.positionManagerAddress,
          fromBlock: input.positionManagerCreationBlock,
          throughBlock: input.decisionBlock,
        }));
        if (managerSubject === null || managerSubject.status !== "complete" || managerSubject.throughBlock < input.decisionBlock) {
          throw new Error("V3 position-manager history is incomplete");
        }
        managerEvents = managerEventIndex.eventsForPool(poolEvents, input.decisionBlock);
      }
      const ledger = new V3PositionLedger({ poolAddress: input.poolAddress, creationBlock: input.poolCreationBlock, completeFromCreation: true });
      for (const event of poolEvents) ledger.apply(event);
      ledger.sealCoverageThrough(input.decisionBlock);
      const directEvidence = ledger.snapshotAt(input.decisionBlock);
      if (directEvidence.state !== "confirmed") throw new Error(directEvidence.reasons.join("; "));
      const nftSnapshot = reconstructV3LiquidityControllers({
        sourceBlock: input.decisionBlock,
        positionManagerAddress: input.positionManagerAddress,
        poolEvents,
        managerEvents,
        poolSnapshot: directEvidence.value,
      });
      const burns = new Set([zeroAddress.toLowerCase(), DEAD_ADDRESS.toLowerCase()]);
      const linked = new Set(input.creatorAddresses.map((address) => address.toLowerCase()));
      const linkedLiquidity = nftSnapshot.controllers.some((controller) => linked.has(controller.controller.toLowerCase()));
      const auditedLockers = nftSnapshot.controllers
        .map((controller) => auditedPermanentV3Locker(controller.controller, input.positionManagerAddress!))
        .filter((locker) => locker !== null);
      const allPrincipalLocked = nftSnapshot.controllers.length > 0 && nftSnapshot.controllers.every((controller) =>
        burns.has(controller.controller.toLowerCase()) ||
        auditedPermanentV3Locker(controller.controller, input.positionManagerAddress!) !== null);
      const reasons = linkedLiquidity
        ? ["v3_creator_linked_liquidity"]
        : allPrincipalLocked ? [] : ["v3_position_controller_unverified"];
      return {
        ...identity,
        holders,
        liquidity: { status: linkedLiquidity ? "veto" : allPrincipalLocked ? "pass" : "unknown", reasons },
        holderSnapshot: compactEvidence(holderEvidence),
        liquiditySnapshot: compactEvidence<V3NftControlSnapshot>({ state: "confirmed", sourceBlock: input.decisionBlock, value: nftSnapshot, reasons: [] }),
        directV3PositionSnapshot: compactEvidence<V3PositionSnapshot>(directEvidence),
        v3NftControlSnapshot: compactEvidence<V3NftControlSnapshot>({ state: "confirmed", sourceBlock: input.decisionBlock, value: nftSnapshot, reasons: [] }),
        ...(auditedLockers.length === 0 ? {} : {
          liquidityAssumptions: [...new Set(auditedLockers.map((locker) => locker.administrativeCaveat))],
        }),
      };
    } catch (error) {
      return {
        ...identity,
        holders,
        liquidity: failureStatus(`V3 controller reconstruction failed: ${error instanceof Error ? error.message : String(error)}`),
        holderSnapshot: compactEvidence(holderEvidence),
        liquiditySnapshot: null,
        directV3PositionSnapshot: null,
        v3NftControlSnapshot: null,
      };
    }
  }

  const lpReplay = replay(source, "v2_lp_transfer", input.poolAddress, input.poolCreationBlock, input.decisionBlock);
  if (!lpReplay.complete) return {
    ...identity,
    holders,
    liquidity: failureStatus(lpReplay.reason ?? "V2 LP history is incomplete"),
    holderSnapshot: compactEvidence(holderEvidence),
    liquiditySnapshot: null,
    directV3PositionSnapshot: null,
  };
  try {
    const ledger = new TransferLedger({ tokenAddress: input.poolAddress, creationBlock: input.poolCreationBlock, completeFromCreation: true });
    for (const log of lpReplay.logs) ledger.apply(decodeTransferLog(log));
    ledger.sealCoverageThrough(input.decisionBlock);
    const evidence = v2LpOwnershipAt({
      ledger,
      asOfBlock: input.decisionBlock,
      burnAddresses: [zeroAddress, DEAD_ADDRESS],
      linkedAddresses: input.creatorAddresses,
    });
    const reasons: string[] = [];
    if (evidence.state !== "confirmed") reasons.push(...evidence.reasons);
    else {
      if (evidence.value.burnedShareBps < thresholds.minV2BurnedLpBps) reasons.push("v2_lp_burn_below_minimum");
      if (evidence.value.linkedShareBps > thresholds.maxV2CreatorLinkedLpBps) reasons.push("v2_creator_linked_lp_above_maximum");
    }
    return {
      ...identity,
      holders,
      liquidity: { status: evidence.state !== "confirmed" ? "unknown" : reasons.length > 0 ? "veto" : "pass", reasons },
      holderSnapshot: compactEvidence(holderEvidence),
      liquiditySnapshot: compactEvidence(evidence),
      directV3PositionSnapshot: null,
    };
  } catch (error) {
    return {
      ...identity,
      holders,
      liquidity: failureStatus(`V2 LP reconstruction failed: ${error instanceof Error ? error.message : String(error)}`),
      holderSnapshot: compactEvidence(holderEvidence),
      liquiditySnapshot: null,
      directV3PositionSnapshot: null,
    };
  }
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

export function main(): void {
  const manifestPath = resolve(argument("--manifest") ?? "data/research/risk-assessment-manifest.json");
  const databasePath = resolve(argument("--db") ?? process.env.RISK_DB_PATH ?? "data/research/risk.sqlite");
  const outputPath = resolve(argument("--output") ?? "data/research/risk-report.json");
  const manifest = parseRiskAssessmentManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown);
  const store = new RiskLogStore(databasePath);
  try {
    const managerCase = manifest.cases.find((riskCase) =>
      riskCase.ammVersion === "v3" && riskCase.unsupportedCreationRoles === undefined);
    const managerEventIndex = managerCase?.positionManagerAddress === undefined || managerCase.positionManagerCreationBlock === undefined
      ? undefined
      : new V3PositionManagerEventIndex(store.getReplay(riskSubjectId({
        kind: "v3_position_manager",
        address: managerCase.positionManagerAddress,
        fromBlock: managerCase.positionManagerCreationBlock,
        throughBlock: Math.max(...manifest.cases.map((riskCase) => riskCase.decisionBlock)),
      })).logs.map(decodeV3PositionManagerLog));
    const assessments = manifest.cases.map((riskCase) => assessRiskCase(store, riskCase, manifest.thresholds, managerEventIndex));
    writeJsonAtomic(outputPath, { schemaVersion: 1, generatedAt: Date.now(), manifestPath, databasePath, assessments });
    console.log(JSON.stringify({ outputPath, assessments: assessments.length }, null, 2));
  } finally {
    store.close();
  }
}

if (process.argv[1]?.endsWith("/risk/report.js")) main();
