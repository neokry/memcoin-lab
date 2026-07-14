import { mkdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import { CHAINLINK_ETH_USD_PROXY } from "../pricing/chainlink.js";
import { ChainlinkPriceStore } from "../pricing/store.js";
import { sizeOracleManifestUsd } from "./size-usd-cases.js";
import { parseOracleManifest, type OracleCase, type OracleManifest } from "./types.js";

export interface DelayedEntryAudit {
  readonly delayBlocks: number;
  readonly cases: number;
  readonly minimumTimestampSampleLagBlocks: number;
  readonly maximumTimestampSampleLagBlocks: number;
  readonly priceStaleCasesBeforeIntersection: number;
  readonly priceMissingCasesBeforeIntersection: number;
  readonly excludedByCommonPriceCoverage: number;
  readonly movedEarlierCases: number;
  readonly unchangedCases: number;
  readonly movedLaterCases: number;
  readonly outputPath: string;
  readonly splitCounts: Readonly<Record<"train" | "validation" | "test", number>>;
  readonly splitOutputPaths: Readonly<Record<"train" | "validation" | "test", string>>;
}

interface PoolRow {
  readonly first_swap_block: number | null;
  readonly token_address: string;
}

interface TimeRow {
  readonly block_number: number;
  readonly timestamp_ms: number;
}

const DEFAULT_DELAYS = [100, 250, 500] as const;
const DEFAULT_NOTIONAL_USD_E8 = 25n * 100_000_000n;

export function buildDelayedEntryTemplate(input: {
  readonly template: OracleManifest;
  readonly activityDatabase: DatabaseSync;
  readonly blockTimeDatabase: DatabaseSync;
  readonly delayBlocks: number;
  readonly maximumTimestampSampleLagBlocks?: number;
}): { readonly manifest: OracleManifest; readonly sampleLags: readonly number[] } {
  positiveInteger(input.delayBlocks, "delayBlocks");
  const maximumLag = input.maximumTimestampSampleLagBlocks ?? 25;
  positiveInteger(maximumLag, "maximumTimestampSampleLagBlocks");
  const pool = input.activityDatabase.prepare(`
    SELECT first_swap_block, token_address FROM pools WHERE pool_address = ?
  `);
  const time = input.blockTimeDatabase.prepare(`
    SELECT block_number, timestamp_ms FROM block_times
    WHERE block_number >= ? ORDER BY block_number LIMIT 1
  `);
  const sampleLags: number[] = [];
  const cases = input.template.cases.map((candidate): OracleCase => {
    const poolRow = pool.get(candidate.poolAddress.toLowerCase()) as PoolRow | undefined;
    if (poolRow === undefined || poolRow.first_swap_block === null) {
      throw new Error(`Missing first-swap anchor for ${candidate.caseId}`);
    }
    if (poolRow.token_address !== candidate.tokenAddress.toLowerCase()) {
      throw new Error(`Pool token identity mismatch for ${candidate.caseId}`);
    }
    const blockNumber = Number(poolRow.first_swap_block) + input.delayBlocks;
    const timeRow = time.get(blockNumber) as TimeRow | undefined;
    if (timeRow === undefined) throw new Error(`Missing timestamp sample at or after block ${blockNumber}`);
    const lag = Number(timeRow.block_number) - blockNumber;
    if (lag < 0 || lag > maximumLag) {
      throw new Error(`Timestamp sample lag ${lag} exceeds ${maximumLag} blocks for ${candidate.caseId}`);
    }
    sampleLags.push(lag);
    return {
      ...candidate,
      caseId: `${candidate.caseId}-delay-${input.delayBlocks}-template`,
      blockNumber,
      amountInRaw: "1",
      selection: {
        ...candidate.selection,
        stratum: `first-swap-delay-${input.delayBlocks}`,
        entryAt: Number(timeRow.timestamp_ms),
        h6FinalReturn: null,
        h6MaxReturn: null,
      },
    };
  });
  return {
    manifest: {
      schemaVersion: 1,
      chainId: input.template.chainId,
      generatedAt: Date.now(),
      cases,
    },
    sampleLags,
  };
}

export function generateDelayedEntryManifests(input: {
  readonly template: OracleManifest;
  readonly activityDatabasePath: string;
  readonly blockTimeDatabasePath: string;
  readonly pricingDatabasePath: string;
  readonly outputDirectory: string;
  readonly delays: readonly number[];
  readonly notionalUsdE8: bigint;
  readonly maximumPriceAgeSeconds: number;
}): readonly DelayedEntryAudit[] {
  if (input.notionalUsdE8 <= 0n) throw new RangeError("notionalUsdE8 must be positive");
  if (!Number.isSafeInteger(input.maximumPriceAgeSeconds) || input.maximumPriceAgeSeconds < 0) {
    throw new RangeError("maximumPriceAgeSeconds must be a non-negative safe integer");
  }
  const delays = [...new Set(input.delays)];
  if (delays.length === 0) throw new Error("At least one delayed-entry block value is required");
  delays.forEach((delay) => positiveInteger(delay, "delays"));
  const activity = new DatabaseSync(resolve(input.activityDatabasePath), { readOnly: true });
  const blockTimes = new DatabaseSync(resolve(input.blockTimeDatabasePath), { readOnly: true });
  const prices = new ChainlinkPriceStore(resolve(input.pricingDatabasePath));
  const outputDirectory = resolve(input.outputDirectory);
  mkdirSync(outputDirectory, { recursive: true });
  const audits: DelayedEntryAudit[] = [];
  try {
    const built = delays.sort((left, right) => left - right).map((delayBlocks) => {
      const delayed = buildDelayedEntryTemplate({
        template: input.template,
        activityDatabase: activity,
        blockTimeDatabase: blockTimes,
        delayBlocks,
      });
      const statuses = delayed.manifest.cases.map((candidate) => {
        const entryAt = candidate.selection?.entryAt;
        if (entryAt === undefined) throw new Error(`Delayed case ${candidate.caseId} is missing entryAt`);
        return prices.lookupAsOfBlock({
          feedAddress: CHAINLINK_ETH_USD_PROXY,
          blockNumber: candidate.blockNumber,
          asOfTimestamp: Math.floor(entryAt / 1_000),
          maximumAgeSeconds: input.maximumPriceAgeSeconds,
        }).status;
      });
      return { delayBlocks, delayed, statuses };
    });
    const commonIndexes = input.template.cases.map((_, index) => index)
      .filter((index) => built.every((row) => row.statuses[index] === "valid"));
    if (commonIndexes.length === 0) throw new Error("No cases have valid historical USD prices at every requested delay");
    for (const row of built) {
      const filteredTemplate: OracleManifest = {
        ...row.delayed.manifest,
        cases: commonIndexes.map((index) => row.delayed.manifest.cases[index]!),
      };
      const sized = sizeOracleManifestUsd({
        template: filteredTemplate,
        priceStore: prices,
        notionalsUsdE8: [input.notionalUsdE8],
        maximumPriceAgeSeconds: input.maximumPriceAgeSeconds,
      });
      const outputPath = resolve(outputDirectory, `delay-${row.delayBlocks}-usd-e8-${input.notionalUsdE8}.json`);
      writeJsonAtomic(outputPath, sized);
      const splitOutputPaths = Object.fromEntries((["train", "validation", "test"] as const).map((split) => {
        const path = resolve(outputDirectory, `delay-${row.delayBlocks}-${split}-usd-e8-${input.notionalUsdE8}.json`);
        writeJsonAtomic(path, { ...sized, cases: sized.cases.filter((candidate) => candidate.selection?.cohortSplit === split) });
        return [split, path];
      })) as Record<"train" | "validation" | "test", string>;
      const splitCounts = Object.fromEntries((["train", "validation", "test"] as const).map((split) => [
        split,
        sized.cases.filter((candidate) => candidate.selection?.cohortSplit === split).length,
      ])) as Record<"train" | "validation" | "test", number>;
      const blockMoves = sized.cases.map((candidate, index) =>
        candidate.blockNumber - input.template.cases[commonIndexes[index]!]!.blockNumber);
      audits.push({
        delayBlocks: row.delayBlocks,
        cases: sized.cases.length,
        minimumTimestampSampleLagBlocks: Math.min(...commonIndexes.map((index) => row.delayed.sampleLags[index]!)),
        maximumTimestampSampleLagBlocks: Math.max(...commonIndexes.map((index) => row.delayed.sampleLags[index]!)),
        priceStaleCasesBeforeIntersection: row.statuses.filter((status) => status === "stale").length,
        priceMissingCasesBeforeIntersection: row.statuses.filter((status) => status === "missing").length,
        excludedByCommonPriceCoverage: input.template.cases.length - commonIndexes.length,
        movedEarlierCases: blockMoves.filter((value) => value < 0).length,
        unchangedCases: blockMoves.filter((value) => value === 0).length,
        movedLaterCases: blockMoves.filter((value) => value > 0).length,
        outputPath,
        splitCounts,
        splitOutputPaths,
      });
    }
  } finally {
    activity.close();
    blockTimes.close();
    prices.close();
  }
  return audits;
}

function parsePositiveIntegers(raw: string | undefined): number[] {
  if (raw === undefined) return [...DEFAULT_DELAYS];
  const values = raw.split(",").map((part) => Number(part.trim()));
  if (values.length === 0) throw new Error("DELAYED_ENTRY_BLOCKS must not be empty");
  values.forEach((value) => positiveInteger(value, "DELAYED_ENTRY_BLOCKS"));
  return values;
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}

function main(): void {
  const templatePath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-template.json");
  const activityDatabasePath = resolve(process.argv[3] ?? "data/research/searcher-activity.sqlite");
  const blockTimeDatabasePath = resolve(process.argv[4] ?? "data/research/block-times.sqlite");
  const pricingDatabasePath = resolve(process.argv[5] ?? "data/research/pricing.sqlite");
  const outputDirectory = resolve(process.argv[6] ?? "data/oracle/delayed-entry-v1");
  const audits = generateDelayedEntryManifests({
    template: parseOracleManifest(JSON.parse(readFileSync(templatePath, "utf8")) as unknown),
    activityDatabasePath,
    blockTimeDatabasePath,
    pricingDatabasePath,
    outputDirectory,
    delays: parsePositiveIntegers(process.env.DELAYED_ENTRY_BLOCKS),
    notionalUsdE8: BigInt(process.env.DELAYED_ENTRY_NOTIONAL_USD_E8 ?? DEFAULT_NOTIONAL_USD_E8),
    maximumPriceAgeSeconds: Number(process.env.DELAYED_ENTRY_MAX_PRICE_AGE_SECONDS ?? "3600"),
  });
  const auditPath = resolve(outputDirectory, "audit.json");
  writeJsonAtomic(auditPath, { schemaVersion: 1, generatedAt: Date.now(), audits });
  console.log(JSON.stringify({ auditPath, audits }, null, 2));
}

if (process.argv[1]?.endsWith("/generate-delayed-entries.js")) main();
