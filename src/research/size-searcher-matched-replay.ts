import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  CHAINLINK_ETH_USD_PROXY,
  usdE8ToWethWei,
} from "../pricing/chainlink.js";
import { sha256File } from "./confirmatory-freeze.js";
import type {
  MatchedEntryReplayCase,
  MatchedEntryReplayManifest,
} from "./select-searcher-matched-replay.js";

const DEFAULT_FIXED_NOTIONAL_USD_E8 = 25n * 100_000_000n;
const DEFAULT_MAXIMUM_PRICE_AGE_SECONDS = 3_600;
const DEFAULT_MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS = 25;

interface BlockTimeRow {
  readonly block_number: number;
  readonly timestamp_ms: number;
}

interface ChainlinkRoundRow {
  readonly round_id: string;
  readonly answer_e8: string;
  readonly updated_at: number;
  readonly block_number: number;
  readonly transaction_hash: string;
  readonly log_index: number;
}

export interface SearcherReplayHistoricalUsdSizing {
  readonly notionalUsdE8: string;
  readonly causalSizingBlockNumber: number;
  readonly chainlinkFeedAddress: Address;
  readonly chainlinkRoundId: string;
  readonly chainlinkAnswerE8: string;
  readonly chainlinkBlockNumber: number;
  readonly chainlinkUpdatedAt: number;
  readonly chainlinkAgeSeconds: number;
  readonly conservativeEntryTimestampMs: number;
  readonly conservativeEntryTimestampSeconds: number;
  readonly blockTimeSampleBlockNumber: number;
  readonly blockTimeSampleLagBlocks: number;
}

export interface HistoricalUsdSizedMatchedEntryReplayCase
  extends Omit<MatchedEntryReplayCase, "amountInRaw"> {
  readonly amountInRaw: string;
  readonly historicalUsdSizing: SearcherReplayHistoricalUsdSizing;
}

export interface HistoricalUsdSizedMatchedEntryReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly quoteAddress: Address;
  readonly fixedNotionalUsdE8: string;
  readonly amountInRawUnit: "weth_wei";
  readonly source: {
    readonly entryManifestPath: string;
    readonly entryManifestSha256: string;
    readonly entryManifestSchemaVersion: 1;
    readonly templateFixedQuoteAmountRaw: string;
    readonly blockTimesDatabasePath: string;
    readonly blockTimesDatabaseSha256: string;
    readonly pricingDatabasePath: string;
    readonly pricingDatabaseSha256: string;
    readonly chainlinkFeedAddress: Address;
  };
  readonly configuration: {
    readonly maximumPriceAgeSeconds: number;
    readonly maximumTimestampSampleLagBlocks: number;
    readonly timestampLookup: "first_indexed_block_at_or_after_causal_cutoff";
    readonly priceLookup: "latest_round_by_block_and_log_not_after_causal_cutoff_or_timestamp";
    readonly conversion: "floor_usd_e8_times_1e18_div_chainlink_answer_e8";
  };
  readonly cases: readonly HistoricalUsdSizedMatchedEntryReplayCase[];
}

export interface SizeSearcherMatchedReplayInput {
  readonly entryManifestPath: string;
  readonly blockTimesDatabasePath?: string;
  readonly pricingDatabasePath?: string;
  readonly outputPath?: string;
  readonly fixedNotionalUsdE8?: bigint;
  readonly maximumPriceAgeSeconds?: number;
  readonly maximumTimestampSampleLagBlocks?: number;
  readonly feedAddress?: Address;
}

/**
 * Replaces template WETH sizing with a fixed historical USD notional. All
 * source artifacts are opened read-only and bound into the output by digest.
 */
export async function sizeSearcherMatchedReplay(
  input: SizeSearcherMatchedReplayInput,
): Promise<HistoricalUsdSizedMatchedEntryReplayManifest> {
  const entryManifestPath = resolve(input.entryManifestPath);
  const blockTimesDatabasePath = resolve(input.blockTimesDatabasePath ?? "data/research/block-times.sqlite");
  const pricingDatabasePath = resolve(input.pricingDatabasePath ?? "data/research/pricing.sqlite");
  const outputPath = input.outputPath === undefined ? undefined : resolve(input.outputPath);
  const sourcePaths = [entryManifestPath, blockTimesDatabasePath, pricingDatabasePath];
  if (outputPath !== undefined && sourcePaths.some((path) => pathsReferToSameFile(outputPath, path))) {
    throw new Error("Historical-USD output may not overwrite a source artifact");
  }

  const fixedNotionalUsdE8 = input.fixedNotionalUsdE8 ?? DEFAULT_FIXED_NOTIONAL_USD_E8;
  if (fixedNotionalUsdE8 <= 0n) throw new RangeError("Fixed USD-e8 notional must be positive");
  const maximumPriceAgeSeconds = nonNegativeInteger(
    input.maximumPriceAgeSeconds ?? DEFAULT_MAXIMUM_PRICE_AGE_SECONDS,
    "maximumPriceAgeSeconds",
  );
  const maximumTimestampSampleLagBlocks = nonNegativeInteger(
    input.maximumTimestampSampleLagBlocks ?? DEFAULT_MAXIMUM_TIMESTAMP_SAMPLE_LAG_BLOCKS,
    "maximumTimestampSampleLagBlocks",
  );
  const feedAddress = getAddress(input.feedAddress ?? CHAINLINK_ETH_USD_PROXY);

  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const [entryManifestSha256, blockTimesDatabaseSha256, pricingDatabaseSha256] = await Promise.all([
    sha256File(entryManifestPath),
    sha256File(blockTimesDatabasePath),
    sha256File(pricingDatabasePath),
  ]);
  const template = parseMatchedEntryReplayManifest(readJson(entryManifestPath));

  const blockTimes = new DatabaseSync(blockTimesDatabasePath, { readOnly: true });
  const pricing = new DatabaseSync(pricingDatabasePath, { readOnly: true });
  let cases: HistoricalUsdSizedMatchedEntryReplayCase[];
  try {
    blockTimes.exec("PRAGMA query_only = ON");
    pricing.exec("PRAGMA query_only = ON");
    requireColumns(blockTimes, "block_times", ["block_number", "timestamp_ms"]);
    requireColumns(pricing, "chainlink_rounds", [
      "feed_address", "round_id", "answer_e8", "updated_at", "block_number",
      "transaction_hash", "log_index",
    ]);
    cases = sizeCases({
      template,
      blockTimes,
      pricing,
      fixedNotionalUsdE8,
      maximumPriceAgeSeconds,
      maximumTimestampSampleLagBlocks,
      feedAddress,
    });
  } finally {
    pricing.close();
    blockTimes.close();
  }

  for (const path of sourcePaths) {
    if (statIdentity(path) !== identitiesBefore.get(path)) {
      throw new Error(`Source artifact changed while historical-USD sizing was reading it: ${path}`);
    }
  }

  const manifest: HistoricalUsdSizedMatchedEntryReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: template.generatedAt,
    quoteAddress: template.quoteAddress,
    fixedNotionalUsdE8: fixedNotionalUsdE8.toString(),
    amountInRawUnit: "weth_wei",
    source: {
      entryManifestPath,
      entryManifestSha256,
      entryManifestSchemaVersion: 1,
      templateFixedQuoteAmountRaw: template.fixedQuoteAmountRaw,
      blockTimesDatabasePath,
      blockTimesDatabaseSha256,
      pricingDatabasePath,
      pricingDatabaseSha256,
      chainlinkFeedAddress: feedAddress,
    },
    configuration: {
      maximumPriceAgeSeconds,
      maximumTimestampSampleLagBlocks,
      timestampLookup: "first_indexed_block_at_or_after_causal_cutoff",
      priceLookup: "latest_round_by_block_and_log_not_after_causal_cutoff_or_timestamp",
      conversion: "floor_usd_e8_times_1e18_div_chainlink_answer_e8",
    },
    cases,
  };
  if (outputPath !== undefined) writeJsonAtomic(outputPath, manifest);
  return manifest;
}

function sizeCases(input: {
  readonly template: MatchedEntryReplayManifest;
  readonly blockTimes: DatabaseSync;
  readonly pricing: DatabaseSync;
  readonly fixedNotionalUsdE8: bigint;
  readonly maximumPriceAgeSeconds: number;
  readonly maximumTimestampSampleLagBlocks: number;
  readonly feedAddress: Address;
}): HistoricalUsdSizedMatchedEntryReplayCase[] {
  const findTime = input.blockTimes.prepare(`
    SELECT block_number, timestamp_ms
    FROM block_times
    WHERE block_number >= ?
    ORDER BY block_number
    LIMIT 1
  `);
  const findRound = input.pricing.prepare(`
    SELECT round_id, answer_e8, updated_at, block_number, transaction_hash, log_index
    FROM chainlink_rounds
    WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT 1
  `);
  const byBlock = new Map<number, {
    readonly amountInRaw: string;
    readonly sizing: SearcherReplayHistoricalUsdSizing;
  }>();

  return input.template.cases.map((candidate) => {
    const causalBlock = candidate.causalFeatures.cutoffBlock;
    if (causalBlock !== candidate.blockNumber - 1) {
      throw new Error(`Case ${candidate.caseId} does not use the required b-1 causal cutoff`);
    }
    let sized = byBlock.get(causalBlock);
    if (sized === undefined) {
      const timeRow = findTime.get(causalBlock) as BlockTimeRow | undefined;
      if (timeRow === undefined) {
        throw new Error(`Missing conservative block-time sample at or after causal cutoff block ${causalBlock}`);
      }
      const sampleBlock = safeInteger(timeRow.block_number, "block_times.block_number", 0);
      const timestampMs = safeInteger(timeRow.timestamp_ms, "block_times.timestamp_ms", 1);
      const sampleLag = sampleBlock - causalBlock;
      if (sampleLag < 0 || sampleLag > input.maximumTimestampSampleLagBlocks) {
        throw new Error(
          `Block-time sample lag ${sampleLag} exceeds ${input.maximumTimestampSampleLagBlocks} blocks ` +
          `for causal cutoff block ${causalBlock}`,
        );
      }
      const timestampSeconds = Math.floor(timestampMs / 1_000);
      if (timestampSeconds <= 0) throw new Error(`Invalid conservative timestamp for causal cutoff block ${causalBlock}`);
      const roundRow = findRound.get(
        input.feedAddress.toLowerCase(),
        causalBlock,
        timestampSeconds,
      ) as ChainlinkRoundRow | undefined;
      if (roundRow === undefined) {
        throw new Error(
          `Missing causal Chainlink ETH/USD price at cutoff block ${causalBlock} ` +
          `and timestamp ${timestampSeconds}`,
        );
      }
      const round = parseRound(roundRow, causalBlock, timestampSeconds);
      const ageSeconds = timestampSeconds - round.updatedAt;
      if (ageSeconds > input.maximumPriceAgeSeconds) {
        throw new Error(
          `Stale Chainlink price at cutoff block ${causalBlock}: age ${ageSeconds}s exceeds ` +
          `${input.maximumPriceAgeSeconds}s`,
        );
      }
      const amountInRaw = usdE8ToWethWei(input.fixedNotionalUsdE8, round.answerE8).toString();
      sized = {
        amountInRaw,
        sizing: {
          notionalUsdE8: input.fixedNotionalUsdE8.toString(),
          causalSizingBlockNumber: causalBlock,
          chainlinkFeedAddress: input.feedAddress,
          chainlinkRoundId: round.roundId.toString(),
          chainlinkAnswerE8: round.answerE8.toString(),
          chainlinkBlockNumber: round.blockNumber,
          chainlinkUpdatedAt: round.updatedAt,
          chainlinkAgeSeconds: ageSeconds,
          conservativeEntryTimestampMs: timestampMs,
          conservativeEntryTimestampSeconds: timestampSeconds,
          blockTimeSampleBlockNumber: sampleBlock,
          blockTimeSampleLagBlocks: sampleLag,
        },
      };
      byBlock.set(causalBlock, sized);
    }
    return {
      ...candidate,
      amountInRaw: sized.amountInRaw,
      historicalUsdSizing: sized.sizing,
    };
  });
}

function parseRound(
  row: ChainlinkRoundRow,
  entryBlock: number,
  entryTimestamp: number,
): { readonly roundId: bigint; readonly answerE8: bigint; readonly blockNumber: number; readonly updatedAt: number } {
  const roundId = positiveBigInt(row.round_id, "chainlink_rounds.round_id");
  const answerE8 = positiveBigInt(row.answer_e8, "chainlink_rounds.answer_e8");
  const blockNumber = safeInteger(row.block_number, "chainlink_rounds.block_number", 0);
  const updatedAt = safeInteger(row.updated_at, "chainlink_rounds.updated_at", 1);
  if (!/^0x[0-9a-fA-F]{64}$/u.test(row.transaction_hash) || safeInteger(row.log_index, "chainlink_rounds.log_index", 0) < 0) {
    throw new Error("Malformed Chainlink round provenance");
  }
  if (blockNumber > entryBlock || updatedAt > entryTimestamp) {
    throw new Error(`Future Chainlink round selected for entry block ${entryBlock}`);
  }
  return { roundId, answerE8, blockNumber, updatedAt };
}

function parseMatchedEntryReplayManifest(value: unknown): MatchedEntryReplayManifest {
  const root = record(value, "matched entry replay manifest");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error(`Matched entry replay manifest must use schema version 1 and chain ${CHAIN_ID}`);
  }
  const generatedAt = safeInteger(root.generatedAt, "manifest.generatedAt", 1);
  const fixedQuoteAmountRaw = positiveDecimal(root.fixedQuoteAmountRaw, "manifest.fixedQuoteAmountRaw");
  const quoteAddress = address(root.quoteAddress, "manifest.quoteAddress");
  if (quoteAddress.toLowerCase() !== QUOTE_TOKENS.weth.toLowerCase()) {
    throw new Error("Matched replay manifest must use canonical WETH as its quote token");
  }
  if (!Array.isArray(root.cases) || root.cases.length === 0) {
    throw new Error("Matched entry replay manifest must contain at least one case");
  }
  const caseIds = new Set<string>();
  const pairs = new Map<string, { selected: number; controls: number }>();
  const cases = root.cases.map((raw, index): MatchedEntryReplayCase => {
    const candidate = record(raw, `manifest.cases[${index}]`);
    const caseId = nonEmptyString(candidate.caseId, `manifest.cases[${index}].caseId`);
    const pairId = nonEmptyString(candidate.pairId, `manifest.cases[${index}].pairId`);
    if (caseIds.has(caseId)) throw new Error(`Duplicate matched replay caseId ${caseId}`);
    caseIds.add(caseId);
    if (candidate.role !== "selected" && candidate.role !== "skipped_control") {
      throw new Error(`Invalid matched replay role for ${caseId}`);
    }
    const controlOrdinal = candidate.controlOrdinal;
    if ((candidate.role === "selected" && controlOrdinal !== null)
      || (candidate.role === "skipped_control" && (!Number.isSafeInteger(controlOrdinal) || (controlOrdinal as number) <= 0))) {
      throw new Error(`Invalid control ordinal for ${caseId}`);
    }
    const blockNumber = safeInteger(candidate.blockNumber, `${caseId}.blockNumber`, 0);
    address(candidate.actorAddress, `${caseId}.actorAddress`);
    address(candidate.poolAddress, `${caseId}.poolAddress`);
    address(candidate.tokenAddress, `${caseId}.tokenAddress`);
    const caseQuote = address(candidate.quoteAddress, `${caseId}.quoteAddress`);
    if (caseQuote.toLowerCase() !== quoteAddress.toLowerCase()) throw new Error(`Quote mismatch for ${caseId}`);
    if (positiveDecimal(candidate.amountInRaw, `${caseId}.amountInRaw`) !== fixedQuoteAmountRaw) {
      throw new Error(`Template amountInRaw mismatch for ${caseId}`);
    }
    if (!/^0x[0-9a-fA-F]{64}$/u.test(String(candidate.actorTransactionHash))) {
      throw new Error(`Invalid actor transaction hash for ${caseId}`);
    }
    safeInteger(candidate.actorTransactionIndex, `${caseId}.actorTransactionIndex`, 0);
    if (candidate.ammVersion !== "v2" && candidate.ammVersion !== "v3") {
      throw new Error(`Invalid AMM version for ${caseId}`);
    }
    const pair = pairs.get(pairId) ?? { selected: 0, controls: 0 };
    if (candidate.role === "selected") pair.selected += 1;
    else pair.controls += 1;
    pairs.set(pairId, pair);
    return { ...candidate, blockNumber } as unknown as MatchedEntryReplayCase;
  });
  for (const [pairId, counts] of pairs) {
    if (counts.selected !== 1 || counts.controls < 1) {
      throw new Error(`Matched replay pair ${pairId} must contain one selected case and at least one control`);
    }
  }
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt, fixedQuoteAmountRaw, quoteAddress, cases };
}

function requireColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ readonly name: string }>;
  const columns = new Set(rows.map((row) => row.name));
  if (rows.length === 0 || required.some((column) => !columns.has(column))) {
    throw new Error(`${table} schema is missing required columns`);
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Unable to parse matched entry replay manifest ${path}: ${String(error)}`);
  }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string`);
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new TypeError(`${field} must be an address`);
  try { return getAddress(value); }
  catch { throw new TypeError(`${field} must be an address`); }
}

function positiveDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new TypeError(`${field} must be a positive decimal integer`);
  return value;
}

function positiveBigInt(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) throw new TypeError(`${field} must be a positive decimal integer`);
  return BigInt(value);
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new TypeError(`${field} must be a safe integer >= ${minimum}`);
  return value as number;
}

function nonNegativeInteger(value: number, field: string): number {
  return safeInteger(value, field, 0);
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (left === right) return true;
  return existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right);
}

function environmentBigInt(value: string | undefined): bigint | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value)) throw new Error("SEARCHER_REPLAY_NOTIONAL_USD_E8 must be a positive integer");
  return BigInt(value);
}

function environmentInteger(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  return nonNegativeInteger(Number(value), field);
}

export async function runSizeSearcherMatchedReplayCli(args: readonly string[]): Promise<void> {
  if (args.length > 4) {
    throw new Error("Usage: size-searcher-matched-replay [entry-manifest.json] [block-times.sqlite] [pricing.sqlite] [output.json]");
  }
  const blockTimesDatabasePath = args[1];
  const pricingDatabasePath = args[2];
  const fixedNotionalUsdE8 = environmentBigInt(process.env.SEARCHER_REPLAY_NOTIONAL_USD_E8);
  const maximumPriceAgeSeconds = environmentInteger(
    process.env.SEARCHER_REPLAY_PRICE_MAX_AGE_SECONDS,
    "SEARCHER_REPLAY_PRICE_MAX_AGE_SECONDS",
  );
  const maximumTimestampSampleLagBlocks = environmentInteger(
    process.env.SEARCHER_REPLAY_TIMESTAMP_MAX_LAG_BLOCKS,
    "SEARCHER_REPLAY_TIMESTAMP_MAX_LAG_BLOCKS",
  );
  const result = await sizeSearcherMatchedReplay({
    entryManifestPath: args[0] ?? "data/research/searcher-matched-entry-replay.json",
    ...(blockTimesDatabasePath === undefined ? {} : { blockTimesDatabasePath }),
    ...(pricingDatabasePath === undefined ? {} : { pricingDatabasePath }),
    outputPath: args[3] ?? "data/research/searcher-matched-entry-replay-usd.json",
    ...(fixedNotionalUsdE8 === undefined ? {} : { fixedNotionalUsdE8 }),
    ...(maximumPriceAgeSeconds === undefined ? {} : { maximumPriceAgeSeconds }),
    ...(maximumTimestampSampleLagBlocks === undefined ? {} : { maximumTimestampSampleLagBlocks }),
  });
  process.stdout.write(`${JSON.stringify({ cases: result.cases.length, fixedNotionalUsdE8: result.fixedNotionalUsdE8 })}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runSizeSearcherMatchedReplayCli(process.argv.slice(2));
}
