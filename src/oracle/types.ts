import { getAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";

export type OracleAmmVersion = "v2" | "v3";
export type OracleStatus =
  | "complete"
  | "unsupported_quote_funding"
  | "invalid_deployment"
  | "setup_failed"
  | "quote_approval_failed"
  | "buy_reverted"
  | "zero_buy_output"
  | "token_approval_failed"
  | "sell_reverted"
  | "zero_sell_output";

export const ORACLE_STATUSES: readonly OracleStatus[] = [
  "complete",
  "unsupported_quote_funding",
  "invalid_deployment",
  "setup_failed",
  "quote_approval_failed",
  "buy_reverted",
  "zero_buy_output",
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
];

export interface OracleSelectionMetadata {
  readonly stratum?: string;
  readonly entryAt?: number;
  readonly h6FinalReturn?: number | null;
  readonly h6MaxReturn?: number | null;
  readonly notionalUsdE8?: string;
  readonly chainlinkFeedAddress?: Address;
  readonly chainlinkRoundId?: string;
  readonly chainlinkAnswerE8?: string;
  readonly chainlinkBlockNumber?: number;
  readonly chainlinkUpdatedAt?: number;
  readonly chainlinkAgeSeconds?: number;
  readonly cohortRole?: "profitability" | "diagnostic_only";
  readonly cohortSplit?: "train" | "validation" | "test";
  readonly cohortSeed?: string;
  readonly samplingScore?: string;
  readonly samplingWeight?: number;
  readonly stressClass?: "extreme_upside" | "extreme_loss" | "dead_pool";
  readonly originalCaseId?: string;
  readonly originalDecisionBlock?: number;
  readonly prechainScenarioId?: string;
}

export interface OracleCase {
  readonly caseId: string;
  readonly ammVersion: OracleAmmVersion;
  readonly blockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly amountInRaw: string;
  readonly feeTier?: number;
  readonly selection?: OracleSelectionMetadata;
}

export interface OracleExitCase {
  readonly caseId: string;
  readonly ammVersion: OracleAmmVersion;
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly tokenAmountRaw: string;
  readonly feeTier?: number;
  readonly horizonKey?: string;
  readonly exitAt?: number;
}

export type OracleExitStatus =
  | "complete"
  | "unsupported_quote_asset"
  | "invalid_deployment"
  | "setup_failed"
  | "balance_layout_unsupported"
  | "balance_seed_failed"
  | "token_approval_failed"
  | "sell_reverted"
  | "zero_sell_output";

export const ORACLE_EXIT_STATUSES: readonly OracleExitStatus[] = [
  "complete",
  "unsupported_quote_asset",
  "invalid_deployment",
  "setup_failed",
  "balance_layout_unsupported",
  "balance_seed_failed",
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
];

export interface OracleCodeCheck {
  readonly name: "router" | "factory" | "pool" | "token" | "quote" | "quoter";
  readonly address: Address;
  readonly hasCode: boolean;
}

export interface OracleDeploymentEvidence {
  readonly forkBlockNumber: number;
  readonly routerAddress: Address;
  readonly factoryAddress: Address;
  readonly codeChecks: readonly OracleCodeCheck[];
  readonly factoryPoolAddress: Address | null;
  readonly poolMatchesFactory: boolean;
  readonly error: string | null;
}

export interface OracleBalanceSeedEvidence {
  readonly method: "validated_standard_balance_mapping";
  readonly mutationScope: "isolated_anvil_fork";
  readonly maxSlotsProbed: number;
  readonly probesAttempted: number;
  readonly mappingSlotIndex: number;
  readonly storageKey: Hex;
  readonly originalBalanceRaw: string;
  readonly seededBalanceRaw: string;
  readonly validatedByBalanceOf: true;
  readonly caveat: string;
}

export interface OracleExitResult {
  readonly input: OracleExitCase;
  readonly status: OracleExitStatus;
  readonly actorAddress: Address;
  readonly forkBlockNumber: number | null;
  readonly deployment: OracleDeploymentEvidence | null;
  readonly balanceSeed: OracleBalanceSeedEvidence | null;
  readonly tokenAmountAttemptedRaw: string;
  readonly tokenBalanceBeforeSellRaw: string | null;
  readonly tokenAmountSoldRaw: string | null;
  readonly tokenAmountRemainingRaw: string | null;
  readonly expectedWethRaw: string | null;
  readonly wethRecoveredRaw: string | null;
  readonly sellOutputVsExpectedBps: number | null;
  readonly quoteError: string | null;
  readonly transactions: readonly OracleTransactionResult[];
  readonly transferabilityCaveat: string;
  readonly error: string | null;
}

export interface OracleExitManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly cases: readonly OracleExitCase[];
}

export interface OracleExitReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly sourceManifestSha256: string;
  readonly methodology: string;
  readonly results: readonly OracleExitResult[];
  readonly summary: Readonly<Record<OracleExitStatus, number>>;
}

export interface OracleManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly cases: readonly OracleCase[];
}

export interface OracleTransactionResult {
  readonly stage: "fund_quote" | "approve_quote" | "buy" | "approve_token" | "sell";
  readonly submitted: boolean;
  readonly succeeded: boolean;
  readonly transactionHash: string | null;
  readonly gasUsed: string | null;
  readonly error: string | null;
}

export interface OracleCaseResult {
  readonly input: OracleCase;
  readonly status: OracleStatus;
  readonly actorAddress: Address;
  readonly amountInRaw: string;
  readonly quoteSpentRaw: string | null;
  readonly entryFillBps: number | null;
  readonly expectedBuyAmountRaw: string | null;
  readonly tokenReceivedRaw: string | null;
  readonly buyOutputVsExpectedBps: number | null;
  readonly expectedSellAmountRaw: string | null;
  readonly sellProceedsRaw: string | null;
  readonly sellOutputVsExpectedBps: number | null;
  readonly quoteRecoveredRaw: string | null;
  readonly roundTripReturnBps: number | null;
  readonly roundTripLossBps: number | null;
  readonly transactions: readonly OracleTransactionResult[];
  readonly error: string | null;
}

export interface OracleReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly sourceManifestSha256: string;
  readonly methodology: string;
  readonly results: readonly OracleCaseResult[];
  readonly summary: Readonly<Record<OracleStatus, number>>;
}

function positiveRaw(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new TypeError(`${field} must be a positive raw-unit integer string`);
  }
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try {
    return getAddress(value);
  } catch {
    throw new TypeError(`${field} must be an address`);
  }
}

export function parseOracleManifest(
  value: unknown,
  options: { readonly allowEmpty?: boolean } = {},
): OracleManifest {
  if (typeof value !== "object" || value === null) throw new TypeError("Oracle manifest must be an object");
  const manifest = value as Partial<OracleManifest>;
  if (manifest.schemaVersion !== 1) throw new TypeError("Oracle manifest schemaVersion must be 1");
  if (manifest.chainId !== CHAIN_ID) throw new TypeError(`Oracle manifest chainId must be ${CHAIN_ID}`);
  if (!Number.isSafeInteger(manifest.generatedAt) || (manifest.generatedAt ?? 0) <= 0) {
    throw new TypeError("Oracle manifest generatedAt must be a positive integer");
  }
  if (!Array.isArray(manifest.cases) || (manifest.cases.length === 0 && options.allowEmpty !== true)) {
    throw new TypeError("Oracle manifest must contain at least one case");
  }
  const seen = new Set<string>();
  const cases = manifest.cases.map((candidate, index): OracleCase => {
    if (typeof candidate !== "object" || candidate === null) throw new TypeError(`cases[${index}] must be an object`);
    const row = candidate as Partial<OracleCase>;
    if (typeof row.caseId !== "string" || row.caseId.trim().length === 0) throw new TypeError(`cases[${index}].caseId is required`);
    if (seen.has(row.caseId)) throw new TypeError(`Duplicate oracle caseId: ${row.caseId}`);
    seen.add(row.caseId);
    if (row.ammVersion !== "v2" && row.ammVersion !== "v3") throw new TypeError(`cases[${index}].ammVersion is invalid`);
    if (!Number.isSafeInteger(row.blockNumber) || (row.blockNumber ?? 0) <= 0) throw new TypeError(`cases[${index}].blockNumber is invalid`);
    const feeTier = row.feeTier;
    if (row.ammVersion === "v3" && (!Number.isSafeInteger(feeTier) || (feeTier ?? 0) <= 0 || (feeTier ?? 0) > 1_000_000)) {
      throw new TypeError(`cases[${index}].feeTier is required for V3`);
    }
    const parsed: OracleCase = {
      caseId: row.caseId,
      ammVersion: row.ammVersion,
      blockNumber: row.blockNumber as number,
      poolAddress: address(row.poolAddress, `cases[${index}].poolAddress`),
      tokenAddress: address(row.tokenAddress, `cases[${index}].tokenAddress`),
      quoteAddress: address(row.quoteAddress, `cases[${index}].quoteAddress`),
      amountInRaw: positiveRaw(row.amountInRaw, `cases[${index}].amountInRaw`),
      ...(row.ammVersion === "v3" ? { feeTier: feeTier as number } : {}),
      ...(row.selection === undefined ? {} : { selection: row.selection }),
    };
    if (parsed.tokenAddress.toLowerCase() === parsed.quoteAddress.toLowerCase()) {
      throw new TypeError(`cases[${index}] token and quote must differ`);
    }
    return parsed;
  });
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: manifest.generatedAt as number,
    cases,
  };
}

export function parseOracleExitManifest(
  value: unknown,
  options: { readonly allowEmpty?: boolean } = {},
): OracleExitManifest {
  if (typeof value !== "object" || value === null) throw new TypeError("Oracle exit manifest must be an object");
  const manifest = value as Partial<OracleExitManifest>;
  if (manifest.schemaVersion !== 1) throw new TypeError("Oracle exit manifest schemaVersion must be 1");
  if (manifest.chainId !== CHAIN_ID) throw new TypeError(`Oracle exit manifest chainId must be ${CHAIN_ID}`);
  if (!Number.isSafeInteger(manifest.generatedAt) || (manifest.generatedAt ?? 0) <= 0) {
    throw new TypeError("Oracle exit manifest generatedAt must be a positive integer");
  }
  if (!Array.isArray(manifest.cases) || (manifest.cases.length === 0 && options.allowEmpty !== true)) {
    throw new TypeError("Oracle exit manifest must contain at least one case");
  }
  const seen = new Set<string>();
  const cases = manifest.cases.map((candidate, index): OracleExitCase => {
    if (typeof candidate !== "object" || candidate === null) throw new TypeError(`cases[${index}] must be an object`);
    const row = candidate as Partial<OracleExitCase>;
    if (typeof row.caseId !== "string" || row.caseId.trim().length === 0) {
      throw new TypeError(`cases[${index}].caseId is required`);
    }
    if (seen.has(row.caseId)) throw new TypeError(`Duplicate oracle exit caseId: ${row.caseId}`);
    seen.add(row.caseId);
    if (row.ammVersion !== "v2" && row.ammVersion !== "v3") throw new TypeError(`cases[${index}].ammVersion is invalid`);
    if (!Number.isSafeInteger(row.entryBlockNumber) || (row.entryBlockNumber ?? 0) <= 0) {
      throw new TypeError(`cases[${index}].entryBlockNumber is invalid`);
    }
    if (!Number.isSafeInteger(row.exitBlockNumber) || (row.exitBlockNumber ?? 0) <= (row.entryBlockNumber ?? 0)) {
      throw new TypeError(`cases[${index}].exitBlockNumber must be after entryBlockNumber`);
    }
    const feeTier = row.feeTier;
    if (row.ammVersion === "v3" && (!Number.isSafeInteger(feeTier) || (feeTier ?? 0) <= 0 || (feeTier ?? 0) > 1_000_000)) {
      throw new TypeError(`cases[${index}].feeTier is required for V3`);
    }
    const parsed: OracleExitCase = {
      caseId: row.caseId,
      ammVersion: row.ammVersion,
      entryBlockNumber: row.entryBlockNumber as number,
      exitBlockNumber: row.exitBlockNumber as number,
      poolAddress: address(row.poolAddress, `cases[${index}].poolAddress`),
      tokenAddress: address(row.tokenAddress, `cases[${index}].tokenAddress`),
      quoteAddress: address(row.quoteAddress, `cases[${index}].quoteAddress`),
      tokenAmountRaw: positiveRaw(row.tokenAmountRaw, `cases[${index}].tokenAmountRaw`),
      ...(row.ammVersion === "v3" ? { feeTier: feeTier as number } : {}),
      ...(row.horizonKey === undefined ? {} : { horizonKey: row.horizonKey }),
      ...(row.exitAt === undefined ? {} : { exitAt: row.exitAt }),
    };
    if (parsed.horizonKey !== undefined && parsed.horizonKey.trim().length === 0) {
      throw new TypeError(`cases[${index}].horizonKey must be non-empty`);
    }
    if (parsed.exitAt !== undefined && (!Number.isSafeInteger(parsed.exitAt) || parsed.exitAt <= 0)) {
      throw new TypeError(`cases[${index}].exitAt must be a positive integer`);
    }
    if (parsed.tokenAddress.toLowerCase() === parsed.quoteAddress.toLowerCase()) {
      throw new TypeError(`cases[${index}] token and quote must differ`);
    }
    return parsed;
  });
  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: manifest.generatedAt as number,
    cases,
  };
}

export function supportsLocalQuoteFunding(quoteAddress: Address): boolean {
  return quoteAddress.toLowerCase() === QUOTE_TOKENS.weth.toLowerCase();
}

export function roundTripBps(amountIn: bigint, amountReturned: bigint): {
  returnBps: number;
  lossBps: number;
} {
  if (amountIn <= 0n || amountReturned < 0n) throw new RangeError("Round-trip amounts are invalid");
  const returnBps = Number(amountReturned * 10_000n / amountIn);
  return { returnBps, lossBps: 10_000 - returnBps };
}
