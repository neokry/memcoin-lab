import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  CHAINLINK_ETH_USD_PROXY,
  usdE8ToWethWei,
} from "../pricing/chainlink.js";
import { ChainlinkPriceStore } from "../pricing/store.js";
import {
  parseOracleManifest,
  type OracleCase,
  type OracleManifest,
} from "./types.js";

const DEFAULT_NOTIONALS_USD_E8 = [
  25n * 100_000_000n,
  100n * 100_000_000n,
  250n * 100_000_000n,
] as const;
const DEFAULT_MAXIMUM_PRICE_AGE_SECONDS = 3_600;

export interface SizeOracleManifestUsdInput {
  readonly template: OracleManifest;
  readonly priceStore: ChainlinkPriceStore;
  readonly notionalsUsdE8: readonly bigint[];
  readonly maximumPriceAgeSeconds: number;
  readonly feedAddress?: Address;
}

function entryTimestampSeconds(entryAt: number, caseId: string): number {
  if (!Number.isSafeInteger(entryAt) || entryAt <= 0) {
    throw new Error(`Oracle case ${caseId} requires selection.entryAt as a positive millisecond timestamp`);
  }
  return Math.floor(entryAt / 1_000);
}

function marketEntryIdentity(value: OracleCase): string {
  const entryAt = value.selection?.entryAt;
  if (entryAt === undefined) {
    throw new Error(`Oracle case ${value.caseId} requires selection.entryAt`);
  }
  entryTimestampSeconds(entryAt, value.caseId);
  return [
    value.ammVersion,
    value.blockNumber,
    value.poolAddress.toLowerCase(),
    value.tokenAddress.toLowerCase(),
    value.quoteAddress.toLowerCase(),
    value.feeTier ?? "",
    entryAt,
  ].join(":");
}

function deduplicateTemplates(cases: readonly OracleCase[]): OracleCase[] {
  const unique = new Map<string, OracleCase>();
  for (const value of cases) {
    const identity = marketEntryIdentity(value);
    if (!unique.has(identity)) unique.set(identity, value);
  }
  return [...unique.values()];
}

function validatedNotionals(values: readonly bigint[]): bigint[] {
  if (values.length === 0) throw new Error("At least one USD-e8 notional is required");
  const unique = new Map<string, bigint>();
  for (const value of values) {
    if (value <= 0n) throw new RangeError("USD-e8 notionals must be positive integers");
    unique.set(value.toString(), value);
  }
  return [...unique.values()];
}

function validateMaximumAge(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Maximum Chainlink price age must be a nonnegative integer in seconds");
  }
}

function sizedCaseId(template: OracleCase, entryAt: number, notionalUsdE8: bigint): string {
  return [
    template.ammVersion,
    `p${template.poolAddress.slice(2).toLowerCase()}`,
    `tkn${template.tokenAddress.slice(2).toLowerCase()}`,
    `q${template.quoteAddress.slice(2).toLowerCase()}`,
    `f${template.feeTier ?? 0}`,
    `b${template.blockNumber}`,
    `t${entryAt}`,
    `usd-e8-${notionalUsdE8.toString()}`,
  ].join("-");
}

export function sizeOracleManifestUsd(input: SizeOracleManifestUsdInput): OracleManifest {
  validateMaximumAge(input.maximumPriceAgeSeconds);
  const notionals = validatedNotionals(input.notionalsUsdE8);
  const feedAddress = getAddress(input.feedAddress ?? CHAINLINK_ETH_USD_PROXY);
  const templates = deduplicateTemplates(input.template.cases);
  const cases: OracleCase[] = [];

  for (const template of templates) {
    if (template.quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) {
      throw new Error(`Oracle case ${template.caseId} is not quoted in canonical WETH`);
    }
    const entryAt = template.selection?.entryAt;
    if (entryAt === undefined) throw new Error(`Oracle case ${template.caseId} requires selection.entryAt`);
    const asOfTimestamp = entryTimestampSeconds(entryAt, template.caseId);
    const lookup = input.priceStore.lookupAsOfBlock({
      feedAddress,
      blockNumber: template.blockNumber,
      asOfTimestamp,
      maximumAgeSeconds: input.maximumPriceAgeSeconds,
    });
    if (lookup.status === "missing") {
      throw new Error(
        `Missing Chainlink price for oracle case ${template.caseId} at block ${template.blockNumber} and timestamp ${asOfTimestamp}`,
      );
    }
    if (lookup.status === "stale") {
      throw new Error(
        `Stale Chainlink price for oracle case ${template.caseId}: age ${lookup.ageSeconds}s exceeds ${input.maximumPriceAgeSeconds}s`,
      );
    }
    const { round } = lookup;
    if (round.blockNumber > template.blockNumber || round.updatedAt > asOfTimestamp) {
      throw new Error(`Chainlink lookup returned a future round for oracle case ${template.caseId}`);
    }

    for (const notionalUsdE8 of notionals) {
      cases.push({
        ...template,
        caseId: sizedCaseId(template, entryAt, notionalUsdE8),
        amountInRaw: usdE8ToWethWei(notionalUsdE8, round.answerE8).toString(),
        selection: {
          ...template.selection,
          notionalUsdE8: notionalUsdE8.toString(),
          chainlinkFeedAddress: feedAddress,
          chainlinkRoundId: round.roundId.toString(),
          chainlinkAnswerE8: round.answerE8.toString(),
          chainlinkBlockNumber: round.blockNumber,
          chainlinkUpdatedAt: round.updatedAt,
          chainlinkAgeSeconds: lookup.ageSeconds,
        },
      });
    }
  }

  return {
    schemaVersion: 1,
    chainId: input.template.chainId,
    generatedAt: input.template.generatedAt,
    cases,
  };
}

export function parseUsdE8Notionals(value: string | undefined): bigint[] {
  if (value === undefined) return [...DEFAULT_NOTIONALS_USD_E8];
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => !/^\d+$/u.test(part))) {
    throw new Error("ORACLE_USD_NOTIONALS_E8 must contain positive comma-separated integer values");
  }
  return validatedNotionals(parts.map((part) => BigInt(part)));
}

function maximumPriceAge(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MAXIMUM_PRICE_AGE_SECONDS;
  const parsed = Number(value);
  validateMaximumAge(parsed);
  return parsed;
}

export function main(): void {
  const templatePath = resolve(process.argv[2] ?? "data/oracle/cases.json");
  const pricingDatabasePath = resolve(process.argv[3] ?? "data/research/pricing.sqlite");
  const outputPath = resolve(process.argv[4] ?? "data/oracle/usd-cases.json");
  const template = parseOracleManifest(JSON.parse(readFileSync(templatePath, "utf8")) as unknown);
  const priceStore = new ChainlinkPriceStore(pricingDatabasePath);
  try {
    const manifest = sizeOracleManifestUsd({
      template,
      priceStore,
      notionalsUsdE8: parseUsdE8Notionals(process.env.ORACLE_USD_NOTIONALS_E8),
      maximumPriceAgeSeconds: maximumPriceAge(process.env.ORACLE_PRICE_MAX_AGE_SECONDS),
    });
    writeJsonAtomic(outputPath, manifest);
    console.log(JSON.stringify({ outputPath, cases: manifest.cases.length }, null, 2));
  } finally {
    priceStore.close();
  }
}

if (process.argv[1]?.endsWith("/oracle/size-usd-cases.js")) main();
