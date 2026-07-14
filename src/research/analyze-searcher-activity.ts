import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import { parseOracleManifest, type OracleManifest } from "../oracle/types.js";

export const SEARCHER_EARLY_WINDOWS = [600, 3_000, 9_000] as const;

export interface RecurringRecipient {
  readonly address: Address;
  readonly distinctPools: number;
  readonly distinctTransactions: number;
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly minimumEntryDelayBlocks: number;
  readonly medianEntryDelayBlocks: number;
  readonly v2Pools: number;
  readonly v3Pools: number;
}

export interface RecurrenceWindowReport {
  readonly windowBlocks: number;
  readonly recipientCount: number;
  readonly recurringRecipientCount2: number;
  readonly recurringRecipientCount3: number;
  readonly recurringRecipientCount10: number;
  readonly topRecipients: readonly RecurringRecipient[];
}

export interface CohortRecipientFeature {
  readonly address: Address;
  readonly firstBuyBlock: number;
  readonly buyTransactionsBeforeDecision: number;
  readonly priorEarlyPools: number;
  readonly priorEarlyTransactions: number;
}

export interface CohortSearcherFeatures {
  readonly caseId: string;
  readonly split: "train" | "validation" | "test";
  readonly ammVersion: "v2" | "v3";
  readonly poolAddress: Address;
  readonly decisionBlock: number;
  readonly uniqueBuyerRecipientsBeforeDecision: number;
  readonly recurringRecipientCount3: number;
  readonly recurringRecipientCount10: number;
  readonly maximumPriorEarlyPools: number;
  readonly topRecipients: readonly CohortRecipientFeature[];
}

export interface SearcherActivityAnalysis {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly identity: string;
    readonly earlyWindow: string;
    readonly chronology: string;
    readonly caveat: string;
  };
  readonly databasePath: string;
  readonly cohortPath: string;
  readonly primaryEarlyWindowBlocks: number;
  readonly recurrence: readonly RecurrenceWindowReport[];
  readonly cohort: readonly CohortSearcherFeatures[];
}

interface RecipientAggregateRow {
  readonly event_recipient: string;
  readonly [key: string]: string | number;
}

interface RecipientPoolDelayRow {
  readonly event_recipient: string;
  readonly delay: number;
}

interface CountRow {
  readonly count: number;
}

interface CohortBuyerRow {
  readonly event_recipient: string;
  readonly first_buy_block: number;
  readonly transactions: number;
}

interface PriorRow {
  readonly pools: number;
  readonly transactions: number;
}

export function analyzeSearcherActivity(input: {
  readonly databasePath: string;
  readonly cohort: OracleManifest;
  readonly cohortPath: string;
  readonly primaryEarlyWindowBlocks?: number;
  readonly topRecipientLimit?: number;
  readonly progress?: (message: string) => void;
}): SearcherActivityAnalysis {
  const databasePath = resolve(input.databasePath);
  const primaryWindow = input.primaryEarlyWindowBlocks ?? 3_000;
  const topLimit = input.topRecipientLimit ?? 100;
  positiveInteger(primaryWindow, "primaryEarlyWindowBlocks");
  positiveInteger(topLimit, "topRecipientLimit");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const recurrence = recurrenceWindows(database, topLimit);
  const cohort = cohortFeatures(database, input.cohort, primaryWindow, input.progress);
  database.close();
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      identity: "Indexed Swap recipient topic. This is a direct-recipient proxy, not a transaction-origin or searcher label.",
      earlyWindow: "A buy is early when its block delay from that pool's first observed swap is non-negative and no greater than the stated block window.",
      chronology: "For each cohort decision, prior recurrence uses only other-pool buys mined strictly before the decision block.",
      caveat: "Routers, aggregators, smart accounts, relayers, insiders, and automated searchers are not separated until targeted transaction-origin, bytecode, and funding checks complete.",
    },
    databasePath,
    cohortPath: resolve(input.cohortPath),
    primaryEarlyWindowBlocks: primaryWindow,
    recurrence,
    cohort,
  };
}

function recurrenceWindows(database: DatabaseSync, topLimit: number): RecurrenceWindowReport[] {
  const aggregates = database.prepare(`
    SELECT event_recipient,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 600 THEN pool_address END) AS pools_600,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 3000 THEN pool_address END) AS pools_3000,
      COUNT(DISTINCT pool_address) AS pools_9000,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 600 THEN transaction_hash END) AS transactions_600,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 3000 THEN transaction_hash END) AS transactions_3000,
      COUNT(DISTINCT transaction_hash) AS transactions_9000,
      MIN(CASE WHEN launch_delay_blocks <= 600 THEN block_number END) AS first_block_600,
      MIN(CASE WHEN launch_delay_blocks <= 3000 THEN block_number END) AS first_block_3000,
      MIN(block_number) AS first_block_9000,
      MAX(CASE WHEN launch_delay_blocks <= 600 THEN block_number END) AS last_block_600,
      MAX(CASE WHEN launch_delay_blocks <= 3000 THEN block_number END) AS last_block_3000,
      MAX(block_number) AS last_block_9000,
      MIN(CASE WHEN launch_delay_blocks <= 600 THEN launch_delay_blocks END) AS minimum_delay_600,
      MIN(CASE WHEN launch_delay_blocks <= 3000 THEN launch_delay_blocks END) AS minimum_delay_3000,
      MIN(launch_delay_blocks) AS minimum_delay_9000,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 600 AND amm_version = 'v2' THEN pool_address END) AS v2_pools_600,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 3000 AND amm_version = 'v2' THEN pool_address END) AS v2_pools_3000,
      COUNT(DISTINCT CASE WHEN amm_version = 'v2' THEN pool_address END) AS v2_pools_9000,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 600 AND amm_version = 'v3' THEN pool_address END) AS v3_pools_600,
      COUNT(DISTINCT CASE WHEN launch_delay_blocks <= 3000 AND amm_version = 'v3' THEN pool_address END) AS v3_pools_3000,
      COUNT(DISTINCT CASE WHEN amm_version = 'v3' THEN pool_address END) AS v3_pools_9000
    FROM early_buys GROUP BY event_recipient
  `).all() as unknown as RecipientAggregateRow[];
  const topByWindow = new Map<number, RecipientAggregateRow[]>();
  for (const window of SEARCHER_EARLY_WINDOWS) {
    const key = String(window);
    topByWindow.set(window, aggregates.filter((row) => Number(row[`pools_${key}`]) > 0)
      .sort((left, right) => Number(right[`pools_${key}`]) - Number(left[`pools_${key}`]) ||
        Number(right[`transactions_${key}`]) - Number(left[`transactions_${key}`]) ||
        String(left.event_recipient).localeCompare(String(right.event_recipient)))
      .slice(0, topLimit));
  }
  const topAddresses = [...new Set([...topByWindow.values()].flatMap((rows) => rows.map((row) => String(row.event_recipient))))];
  const delays = new Map<string, number[]>();
  if (topAddresses.length > 0) {
    const placeholders = topAddresses.map(() => "?").join(",");
    const rows = database.prepare(`
      SELECT event_recipient, MIN(launch_delay_blocks) AS delay FROM early_buys
      WHERE event_recipient IN (${placeholders})
      GROUP BY event_recipient, pool_address
    `).all(...topAddresses) as unknown as RecipientPoolDelayRow[];
    for (const row of rows) {
      const values = delays.get(row.event_recipient) ?? [];
      values.push(Number(row.delay));
      delays.set(row.event_recipient, values);
    }
  }
  return SEARCHER_EARLY_WINDOWS.map((window): RecurrenceWindowReport => {
    const key = String(window);
    const matching = aggregates.filter((row) => Number(row[`pools_${key}`]) > 0);
    const topRecipients = (topByWindow.get(window) ?? []).map((row): RecurringRecipient => {
      const address = String(row.event_recipient);
      const matchingDelays = (delays.get(address) ?? []).filter((delay) => delay <= window).sort((left, right) => left - right);
      return {
        address: getAddress(address),
        distinctPools: Number(row[`pools_${key}`]),
        distinctTransactions: Number(row[`transactions_${key}`]),
        firstBlock: Number(row[`first_block_${key}`]),
        lastBlock: Number(row[`last_block_${key}`]),
        minimumEntryDelayBlocks: Number(row[`minimum_delay_${key}`]),
        medianEntryDelayBlocks: median(matchingDelays),
        v2Pools: Number(row[`v2_pools_${key}`]),
        v3Pools: Number(row[`v3_pools_${key}`]),
      };
    });
    return {
      windowBlocks: window,
      recipientCount: matching.length,
      recurringRecipientCount2: matching.filter((row) => Number(row[`pools_${key}`]) >= 2).length,
      recurringRecipientCount3: matching.filter((row) => Number(row[`pools_${key}`]) >= 3).length,
      recurringRecipientCount10: matching.filter((row) => Number(row[`pools_${key}`]) >= 10).length,
      topRecipients,
    };
  });
}

function cohortFeatures(
  database: DatabaseSync,
  manifest: OracleManifest,
  window: number,
  progress?: (message: string) => void,
): CohortSearcherFeatures[] {
  const buyers = database.prepare(`
    SELECT event_recipient, MIN(block_number) AS first_buy_block,
      COUNT(DISTINCT transaction_hash) AS transactions
    FROM swaps
    WHERE pool_address = ? AND side = 'buy' AND block_number <= ?
    GROUP BY event_recipient
  `);
  const prior = database.prepare(`
    SELECT COUNT(DISTINCT pool_address) AS pools,
      COUNT(DISTINCT transaction_hash) AS transactions
    FROM early_buys
    WHERE event_recipient = ? AND block_number < ?
      AND pool_address <> ? AND launch_delay_blocks <= ?
  `);
  const result: CohortSearcherFeatures[] = [];
  for (const [index, entry] of manifest.cases.entries()) {
    const decisionBlock = entry.blockNumber;
    const rows = buyers.all(entry.poolAddress.toLowerCase(), decisionBlock) as unknown as CohortBuyerRow[];
    const recipients = rows.map((row): CohortRecipientFeature => {
      const history = prior.get(row.event_recipient, decisionBlock, entry.poolAddress.toLowerCase(), window) as unknown as PriorRow;
      return {
        address: getAddress(row.event_recipient),
        firstBuyBlock: Number(row.first_buy_block),
        buyTransactionsBeforeDecision: Number(row.transactions),
        priorEarlyPools: Number(history.pools),
        priorEarlyTransactions: Number(history.transactions),
      };
    }).sort((left, right) => right.priorEarlyPools - left.priorEarlyPools ||
      right.priorEarlyTransactions - left.priorEarlyTransactions || left.address.localeCompare(right.address));
    result.push({
      caseId: entry.caseId,
      split: entry.selection?.cohortSplit ?? missingSplit(entry.caseId),
      ammVersion: entry.ammVersion,
      poolAddress: entry.poolAddress,
      decisionBlock,
      uniqueBuyerRecipientsBeforeDecision: recipients.length,
      recurringRecipientCount3: recipients.filter((row) => row.priorEarlyPools >= 3).length,
      recurringRecipientCount10: recipients.filter((row) => row.priorEarlyPools >= 10).length,
      maximumPriorEarlyPools: recipients[0]?.priorEarlyPools ?? 0,
      topRecipients: recipients.slice(0, 25),
    });
    if ((index + 1) % 25 === 0 || index + 1 === manifest.cases.length) {
      progress?.(`analyzed ${index + 1}/${manifest.cases.length} cohort cases`);
    }
  }
  return result;
}

function count(database: DatabaseSync, sql: string, ...params: (number | string)[]): number {
  return Number((database.prepare(sql).get(...params) as unknown as CountRow).count);
}

function median(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
}

function missingSplit(caseId: string): never {
  throw new Error(`Cohort case ${caseId} is missing cohortSplit`);
}

async function main(): Promise<void> {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const cohortPath = process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-activity-analysis.json";
  const manifest = parseOracleManifest(JSON.parse(readFileSync(resolve(cohortPath), "utf8")) as unknown);
  const report = analyzeSearcherActivity({
    databasePath,
    cohort: manifest,
    cohortPath,
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    recurrence: report.recurrence.map((row) => ({
      windowBlocks: row.windowBlocks,
      recipientCount: row.recipientCount,
      recurringRecipientCount3: row.recurringRecipientCount3,
      recurringRecipientCount10: row.recurringRecipientCount10,
    })),
    cohortCases: report.cohort.length,
  }, null, 2));
}

if (process.argv[1]?.endsWith("/analyze-searcher-activity.js")) await main();
