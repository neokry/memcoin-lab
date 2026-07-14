import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";
import type { RecurringRecipient, SearcherActivityAnalysis } from "./analyze-searcher-activity.js";

export type SearcherEntityClassification =
  | "recurrent_direct_eoa_candidate"
  | "direct_eoa_insufficient_recurrence"
  | "contract_recipient"
  | "delegated_or_shared_recipient"
  | "origin_mismatch"
  | "unresolved";

export interface SearcherEntityProfile {
  readonly address: Address;
  readonly recurrence: RecurringRecipient;
  readonly classification: SearcherEntityClassification;
  readonly codeAtFirstActivity: Hex | null;
  readonly sampledTransactionCount: number;
  readonly resolvedTransactionCount: number;
  readonly sameOriginCount: number;
  readonly sameOriginShareBps: number | null;
  readonly origins: readonly { readonly address: Address; readonly transactionCount: number }[];
  readonly targets: readonly { readonly address: Address | null; readonly transactionCount: number }[];
  readonly selectors: readonly { readonly selector: Hex; readonly transactionCount: number }[];
  readonly eventSenders: readonly { readonly address: Address; readonly transactionCount: number }[];
}

export interface SearcherEntityReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly selection: string;
    readonly transactions: string;
    readonly code: string;
    readonly classification: string;
    readonly caveat: string;
  };
  readonly sourceAnalysisPath: string;
  readonly sourceDatabasePath: string;
  readonly earlyWindowBlocks: number;
  readonly selectedEntityCount: number;
  readonly profiles: readonly SearcherEntityProfile[];
}

interface SampleRow {
  readonly transaction_hash: string;
  readonly block_number: number;
  readonly pool_address: string;
  readonly event_sender: string;
}

interface RpcTransaction {
  readonly hash: Hex;
  readonly from: Address;
  readonly to: Address | null;
  readonly input: Hex;
}

interface EntityCache {
  readonly transactions: Readonly<Record<string, RpcTransaction | null>>;
  readonly historicalCode: Readonly<Record<string, Hex | null>>;
}

interface MutableCache {
  transactions: Record<string, RpcTransaction | null>;
  historicalCode: Record<string, Hex | null>;
}

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_BATCH_DELAY_MS = 1_000;

export async function profileSearcherEntities(input: {
  readonly databasePath: string;
  readonly analysis: SearcherActivityAnalysis;
  readonly analysisPath: string;
  readonly outputPath: string;
  readonly rpc: RpcClient;
  readonly entityLimit?: number;
  readonly transactionSampleLimit?: number;
  readonly batchSize?: number;
  readonly batchDelayMs?: number;
  readonly progress?: (message: string) => void;
}): Promise<SearcherEntityReport> {
  const databasePath = resolve(input.databasePath);
  const entityLimit = input.entityLimit ?? 100;
  const sampleLimit = input.transactionSampleLimit ?? 20;
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const batchDelayMs = input.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  for (const [name, value] of [["entityLimit", entityLimit], ["transactionSampleLimit", sampleLimit], ["batchSize", batchSize]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  }
  if (!Number.isSafeInteger(batchDelayMs) || batchDelayMs < 0) throw new RangeError("batchDelayMs must be a non-negative integer");
  const recurrence = input.analysis.recurrence.find((row) => row.windowBlocks === input.analysis.primaryEarlyWindowBlocks);
  if (recurrence === undefined) throw new Error("Analysis does not contain its primary recurrence window");
  const selected = recurrence.topRecipients.slice(0, entityLimit);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const sampleStatement = database.prepare(`
    SELECT transaction_hash, block_number, pool_address, event_sender FROM (
      SELECT s.transaction_hash AS transaction_hash, s.block_number AS block_number,
        s.pool_address AS pool_address, s.event_sender AS event_sender,
        ROW_NUMBER() OVER (
          PARTITION BY s.pool_address
          ORDER BY s.block_number ASC, s.transaction_index ASC, s.log_index ASC
        ) AS pool_rank
      FROM early_buys s
      WHERE s.event_recipient = ? AND s.launch_delay_blocks <= ?
    ) WHERE pool_rank = 1
    ORDER BY block_number ASC, transaction_hash ASC
    LIMIT ?
  `);
  const samples = new Map<string, SampleRow[]>();
  for (const entity of selected) {
    samples.set(entity.address.toLowerCase(), sampleStatement.all(
      entity.address.toLowerCase(),
      input.analysis.primaryEarlyWindowBlocks,
      sampleLimit,
    ) as unknown as SampleRow[]);
  }
  database.close();

  const cachePath = `${resolve(input.outputPath)}.rpc-cache.json`;
  const cache = readCache(cachePath);
  const hashes = [...new Set([...samples.values()].flatMap((rows) => rows.map((row) => row.transaction_hash.toLowerCase())))].sort();
  await enrichTransactions(cache, hashes, input.rpc, cachePath, batchSize, batchDelayMs, input.progress);
  await enrichCode(cache, selected, input.rpc, cachePath, batchSize, batchDelayMs, input.progress);

  const profiles = selected.map((entity): SearcherEntityProfile => {
    const rows = samples.get(entity.address.toLowerCase()) ?? [];
    const transactions = rows.flatMap((row) => {
      const transaction = cache.transactions[row.transaction_hash.toLowerCase()];
      return transaction === null || transaction === undefined ? [] : [{ row, transaction }];
    });
    const sameOriginCount = transactions.filter(({ transaction }) => transaction.from.toLowerCase() === entity.address.toLowerCase()).length;
    const sameOriginShareBps = transactions.length === 0 ? null : Math.floor(sameOriginCount * 10_000 / transactions.length);
    const code = cache.historicalCode[entity.address.toLowerCase()] ?? null;
    const origins = frequencies(transactions.map(({ transaction }) => getAddress(transaction.from)), addressCompare);
    const targets = frequencies(transactions.map(({ transaction }) => transaction.to === null ? null : getAddress(transaction.to)), nullableAddressCompare);
    const selectors = frequencies(transactions.map(({ transaction }) => selector(transaction.input)), stringCompare);
    const eventSenders = frequencies(rows.map((row) => getAddress(row.event_sender)), addressCompare);
    return {
      address: entity.address,
      recurrence: entity,
      classification: classifyEntity({
        code,
        resolvedTransactionCount: transactions.length,
        sampledTransactionCount: rows.length,
        sameOriginShareBps,
        uniqueOriginCount: origins.length,
        distinctPools: entity.distinctPools,
      }),
      codeAtFirstActivity: code,
      sampledTransactionCount: rows.length,
      resolvedTransactionCount: transactions.length,
      sameOriginCount,
      sameOriginShareBps,
      origins: origins.map((row) => ({ address: row.value, transactionCount: row.count })),
      targets: targets.map((row) => ({ address: row.value, transactionCount: row.count })),
      selectors: selectors.map((row) => ({ selector: row.value, transactionCount: row.count })),
      eventSenders: eventSenders.map((row) => ({ address: row.value, transactionCount: row.count })),
    };
  });
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      selection: `Top ${selected.length} indexed recipients by distinct early pools in the ${input.analysis.primaryEarlyWindowBlocks}-block window.`,
      transactions: `At most ${sampleLimit} first-buy transactions, one per pool, sampled chronologically per recipient.`,
      code: "eth_getCode at the recipient's first observed activity block; no current code state is substituted.",
      classification: "A recurrent direct EOA candidate requires empty historical code, at least 80% sampled origin agreement, one origin, and at least ten distinct early pools.",
      caveat: "This classifies transaction topology, not profitability or intent. Funding, beneficiaries, deployer links, and synchronized entities require separate checks.",
    },
    sourceAnalysisPath: resolve(input.analysisPath),
    sourceDatabasePath: databasePath,
    earlyWindowBlocks: input.analysis.primaryEarlyWindowBlocks,
    selectedEntityCount: selected.length,
    profiles,
  };
}

export function classifyEntity(input: {
  readonly code: Hex | null;
  readonly resolvedTransactionCount: number;
  readonly sampledTransactionCount: number;
  readonly sameOriginShareBps: number | null;
  readonly uniqueOriginCount: number;
  readonly distinctPools: number;
}): SearcherEntityClassification {
  if (input.code === null || input.resolvedTransactionCount === 0 || input.resolvedTransactionCount < input.sampledTransactionCount) return "unresolved";
  if (input.code !== "0x") return "contract_recipient";
  if ((input.sameOriginShareBps ?? 0) >= 8_000 && input.uniqueOriginCount === 1) {
    return input.distinctPools >= 10 ? "recurrent_direct_eoa_candidate" : "direct_eoa_insufficient_recurrence";
  }
  if (input.uniqueOriginCount > 1) return "delegated_or_shared_recipient";
  return "origin_mismatch";
}

async function enrichTransactions(
  cache: MutableCache,
  hashes: readonly string[],
  rpc: RpcClient,
  cachePath: string,
  batchSize: number,
  delayMs: number,
  progress?: (message: string) => void,
): Promise<void> {
  const missing = hashes.filter((hash) => !(hash in cache.transactions));
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const batch = missing.slice(offset, offset + batchSize);
    const values = await rpc.batchRequest<RpcTransaction | null>("eth_getTransactionByHash", batch.map((hash) => [hash]));
    batch.forEach((hash, index) => { cache.transactions[hash] = values[index] ?? null; });
    writeJsonAtomic(cachePath, cache);
    progress?.(`resolved transactions ${Math.min(offset + batch.length, missing.length)}/${missing.length}`);
    if (offset + batch.length < missing.length) await delay(delayMs);
  }
}

async function enrichCode(
  cache: MutableCache,
  entities: readonly RecurringRecipient[],
  rpc: RpcClient,
  cachePath: string,
  batchSize: number,
  delayMs: number,
  progress?: (message: string) => void,
): Promise<void> {
  const missing = entities.filter((entity) => !(entity.address.toLowerCase() in cache.historicalCode));
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const batch = missing.slice(offset, offset + batchSize);
    const values = await rpc.batchRequest<Hex>("eth_getCode", batch.map((entity) => [
      entity.address,
      `0x${entity.firstBlock.toString(16)}`,
    ]));
    batch.forEach((entity, index) => { cache.historicalCode[entity.address.toLowerCase()] = values[index] ?? null; });
    writeJsonAtomic(cachePath, cache);
    progress?.(`resolved historical code ${Math.min(offset + batch.length, missing.length)}/${missing.length}`);
    if (offset + batch.length < missing.length) await delay(delayMs);
  }
}

function readCache(path: string): MutableCache {
  if (!existsSync(path)) return { transactions: {}, historicalCode: {} };
  const value = JSON.parse(readFileSync(path, "utf8")) as EntityCache;
  return { transactions: { ...value.transactions }, historicalCode: { ...value.historicalCode } };
}

function selector(input: Hex): Hex {
  return input.length >= 10 ? input.slice(0, 10) as Hex : "0x";
}

function frequencies<T>(values: readonly T[], compare: (left: T, right: T) => number): { value: T; count: number }[] {
  const rows: { value: T; count: number }[] = [];
  for (const value of values) {
    const existing = rows.find((row) => compare(row.value, value) === 0);
    if (existing === undefined) rows.push({ value, count: 1 });
    else existing.count += 1;
  }
  return rows.sort((left, right) => right.count - left.count || compare(left.value, right.value));
}

function stringCompare(left: string, right: string): number { return left.localeCompare(right); }
function addressCompare(left: Address, right: Address): number { return left.toLowerCase().localeCompare(right.toLowerCase()); }
function nullableAddressCompare(left: Address | null, right: Address | null): number {
  return (left?.toLowerCase() ?? "").localeCompare(right?.toLowerCase() ?? "");
}
function delay(milliseconds: number): Promise<void> { return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)); }

function environmentInteger(name: string, fallback: number, allowZero = false): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) throw new RangeError(`${name} is invalid`);
  return parsed;
}

async function main(): Promise<void> {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const analysisPath = process.argv[3] ?? "data/research/searcher-activity-analysis.json";
  const outputPath = process.argv[4] ?? "data/research/searcher-entity-profiles.json";
  const config = loadConfig();
  const source = process.env.SEARCHER_RPC_SOURCE ?? "public";
  if (source !== "public" && source !== "archive") throw new TypeError("SEARCHER_RPC_SOURCE must be public or archive");
  const url = source === "archive" ? config.archiveRpcUrl : config.publicRpcUrl;
  if (url === null) throw new Error("SEARCHER_RPC_SOURCE=archive requires the configured Alchemy key");
  const analysis = JSON.parse(readFileSync(resolve(analysisPath), "utf8")) as SearcherActivityAnalysis;
  const report = await profileSearcherEntities({
    databasePath,
    analysis,
    analysisPath,
    outputPath,
    rpc: new RpcClient(url),
    entityLimit: environmentInteger("SEARCHER_ENTITY_LIMIT", 100),
    transactionSampleLimit: environmentInteger("SEARCHER_ENTITY_TX_SAMPLE", 20),
    batchSize: environmentInteger("SEARCHER_RPC_BATCH_SIZE", DEFAULT_BATCH_SIZE),
    batchDelayMs: environmentInteger("SEARCHER_RPC_BATCH_DELAY_MS", DEFAULT_BATCH_DELAY_MS, true),
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  writeJsonAtomic(resolve(outputPath), report);
  const classifications = Object.fromEntries([...new Set(report.profiles.map((row) => row.classification))]
    .sort().map((classification) => [classification, report.profiles.filter((row) => row.classification === classification).length]));
  console.log(JSON.stringify({ outputPath: resolve(outputPath), selected: report.selectedEntityCount, classifications }, null, 2));
}

if (process.argv[1]?.endsWith("/profile-searcher-entities.js")) await main();
