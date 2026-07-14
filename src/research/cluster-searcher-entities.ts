import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { writeJsonAtomic } from "../history/event-io.js";
import type { ExplorerTransaction, SearcherPnlReport } from "./analyze-searcher-pnl.js";

export interface SearcherEntityClusterProfile {
  readonly address: Address;
  readonly firstObservedTransactionBlock: number | null;
  readonly firstSuccessfulOutgoingBlock: number | null;
  readonly preActivityInboundTransactions: number;
  readonly preActivityFunders: readonly Frequency[];
  readonly allInboundCounterparties: readonly Frequency[];
  readonly outgoingTargets: readonly NullableFrequency[];
}

export interface Frequency {
  readonly address: Address;
  readonly transactionCount: number;
}

export interface NullableFrequency {
  readonly address: Address | null;
  readonly transactionCount: number;
}

export interface SearcherEntityPairEvidence {
  readonly left: Address;
  readonly right: Address;
  readonly leftEarlyPools: number;
  readonly rightEarlyPools: number;
  readonly sharedEarlyPools: number;
  readonly earlyPoolJaccardBps: number;
  readonly medianSharedPoolEntryGapBlocks: number | null;
  readonly sharedPoolsWithin10Blocks: number;
  readonly sharedPoolsWithin100Blocks: number;
  readonly commonPreActivityFunders: readonly Address[];
  readonly commonInboundCounterparties: readonly Address[];
  readonly commonOutgoingTargets: readonly Address[];
  readonly relatednessFlags: readonly string[];
}

export interface SearcherEntityClusterReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: {
    readonly entities: string;
    readonly funding: string;
    readonly overlap: string;
    readonly flags: string;
    readonly caveat: string;
  };
  readonly sourceDatabasePath: string;
  readonly sourcePnlPath: string;
  readonly earlyWindowBlocks: number;
  readonly profiles: readonly SearcherEntityClusterProfile[];
  readonly pairs: readonly SearcherEntityPairEvidence[];
}

const COUNTERPARTY_LIMIT = 25;

interface TransactionCache {
  readonly address: Address;
  readonly completed: boolean;
  readonly transactions: readonly ExplorerTransaction[];
}

interface EarlyPoolRow {
  readonly event_recipient: string;
  readonly pool_address: string;
  readonly entry_block: number;
}

export function clusterSearcherEntities(input: {
  readonly databasePath: string;
  readonly pnl: SearcherPnlReport;
  readonly pnlPath: string;
  readonly transactionCacheDirectory: string;
  readonly earlyWindowBlocks?: number;
  readonly entityLimit?: number;
}): SearcherEntityClusterReport {
  const databasePath = resolve(input.databasePath);
  const earlyWindowBlocks = input.earlyWindowBlocks ?? 3_000;
  const selected = input.pnl.profiles.slice(0, input.entityLimit ?? input.pnl.profiles.length);
  const transactions = new Map<string, readonly ExplorerTransaction[]>();
  const profiles = selected.map((profile): SearcherEntityClusterProfile => {
    const rows = readTransactionCache(input.transactionCacheDirectory, profile.address);
    transactions.set(profile.address.toLowerCase(), rows);
    return profileFromTransactions(profile.address, rows);
  });
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const earlyPools = loadEarlyPools(database, selected.map((profile) => profile.address), earlyWindowBlocks);
  database.close();
  const pairs: SearcherEntityPairEvidence[] = [];
  for (let leftIndex = 0; leftIndex < profiles.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < profiles.length; rightIndex += 1) {
      const left = profiles[leftIndex]!;
      const right = profiles[rightIndex]!;
      pairs.push(pairEvidence(left, right, earlyPools));
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: {
      entities: `The first ${profiles.length} direct-address candidates in the observed-PnL report.`,
      funding: "A pre-activity funder is a successful normal transaction sent directly to the candidate no later than its first successful outgoing transaction.",
      overlap: `First candidate buys in shared pools within ${earlyWindowBlocks} blocks of each pool's first swap. Entry gaps remain in block units.`,
      flags: "Flags are deterministic similarity labels for exact common pre-activity funders, at least 20% early-pool Jaccard overlap, or at least 100 shared pools with median entry gap no greater than 20 blocks.",
      caveat: `Only the ${COUNTERPARTY_LIMIT} most frequent inbound and outgoing counterparties are compared. Common routers and popular pools are not common control. Native value, internal transfers, off-chain coordination, and funding hops are not resolved by normal-transaction topology alone.`,
    },
    sourceDatabasePath: databasePath,
    sourcePnlPath: resolve(input.pnlPath),
    earlyWindowBlocks,
    profiles,
    pairs,
  };
}

export function profileFromTransactions(
  address: Address,
  transactions: readonly ExplorerTransaction[],
): SearcherEntityClusterProfile {
  const actor = address.toLowerCase();
  const successful = transactions.filter((row) => row.successful);
  const outgoing = successful.filter((row) => row.from.toLowerCase() === actor);
  const inbound = successful.filter((row) => row.to?.toLowerCase() === actor && row.from.toLowerCase() !== actor);
  const firstOutgoing = minimumNumber(outgoing.map((row) => row.blockNumber));
  const preActivity = firstOutgoing === null ? [] : inbound.filter((row) => row.blockNumber <= firstOutgoing);
  return {
    address,
    firstObservedTransactionBlock: minimumNumber(successful.map((row) => row.blockNumber)),
    firstSuccessfulOutgoingBlock: firstOutgoing,
    preActivityInboundTransactions: preActivity.length,
    preActivityFunders: frequencies(preActivity.map((row) => row.from)),
    allInboundCounterparties: frequencies(inbound.map((row) => row.from)).slice(0, COUNTERPARTY_LIMIT),
    outgoingTargets: nullableFrequencies(outgoing.map((row) => row.to)).slice(0, COUNTERPARTY_LIMIT),
  };
}

function pairEvidence(
  left: SearcherEntityClusterProfile,
  right: SearcherEntityClusterProfile,
  earlyPools: ReadonlyMap<string, ReadonlyMap<string, number>>,
): SearcherEntityPairEvidence {
  const leftPools = earlyPools.get(left.address.toLowerCase()) ?? new Map();
  const rightPools = earlyPools.get(right.address.toLowerCase()) ?? new Map();
  const shared = [...leftPools.keys()].filter((pool) => rightPools.has(pool));
  const gaps = shared.map((pool) => Math.abs(leftPools.get(pool)! - rightPools.get(pool)!));
  const commonFunders = intersection(left.preActivityFunders.map((row) => row.address), right.preActivityFunders.map((row) => row.address));
  const commonInbound = intersection(left.allInboundCounterparties.map((row) => row.address), right.allInboundCounterparties.map((row) => row.address));
  const commonTargets = intersection(
    left.outgoingTargets.flatMap((row) => row.address === null ? [] : [row.address]),
    right.outgoingTargets.flatMap((row) => row.address === null ? [] : [row.address]),
  );
  const union = leftPools.size + rightPools.size - shared.length;
  const jaccard = union === 0 ? 0 : Math.floor(shared.length * 10_000 / union);
  const medianGap = median(gaps);
  const flags: string[] = [];
  if (commonFunders.length > 0) flags.push("common_pre_activity_funder");
  if (jaccard >= 2_000) flags.push("high_early_pool_overlap");
  if (shared.length >= 100 && medianGap !== null && medianGap <= 20) flags.push("synchronized_shared_pool_entries");
  return {
    left: left.address,
    right: right.address,
    leftEarlyPools: leftPools.size,
    rightEarlyPools: rightPools.size,
    sharedEarlyPools: shared.length,
    earlyPoolJaccardBps: jaccard,
    medianSharedPoolEntryGapBlocks: medianGap,
    sharedPoolsWithin10Blocks: gaps.filter((gap) => gap <= 10).length,
    sharedPoolsWithin100Blocks: gaps.filter((gap) => gap <= 100).length,
    commonPreActivityFunders: commonFunders,
    commonInboundCounterparties: commonInbound,
    commonOutgoingTargets: commonTargets,
    relatednessFlags: flags,
  };
}

function loadEarlyPools(
  database: DatabaseSync,
  addresses: readonly Address[],
  earlyWindowBlocks: number,
): Map<string, Map<string, number>> {
  if (addresses.length === 0) return new Map();
  const placeholders = addresses.map(() => "?").join(", ");
  const rows = database.prepare(`
    SELECT event_recipient, pool_address, MIN(block_number) AS entry_block
    FROM early_buys
    WHERE launch_delay_blocks <= ? AND event_recipient IN (${placeholders})
    GROUP BY event_recipient, pool_address
    ORDER BY event_recipient, pool_address
  `).all(earlyWindowBlocks, ...addresses.map((address) => address.toLowerCase())) as unknown as EarlyPoolRow[];
  const result = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const pools = result.get(row.event_recipient) ?? new Map<string, number>();
    pools.set(row.pool_address, Number(row.entry_block));
    result.set(row.event_recipient, pools);
  }
  return result;
}

function readTransactionCache(directory: string, address: Address): readonly ExplorerTransaction[] {
  const path = resolve(directory, `${address.toLowerCase()}.json`);
  if (!existsSync(path)) throw new Error(`Missing transaction cache: ${path}`);
  const cache = JSON.parse(readFileSync(path, "utf8")) as TransactionCache;
  if (cache.address.toLowerCase() !== address.toLowerCase()) throw new Error(`Transaction cache address mismatch: ${path}`);
  if (!cache.completed) throw new Error(`Transaction cache is incomplete: ${path}`);
  return cache.transactions;
}

function frequencies(addresses: readonly Address[]): Frequency[] {
  return [...countAddresses(addresses)].map(([address, transactionCount]) => ({ address: getAddress(address), transactionCount }))
    .sort((left, right) => right.transactionCount - left.transactionCount || left.address.localeCompare(right.address));
}

function nullableFrequencies(addresses: readonly (Address | null)[]): NullableFrequency[] {
  const counts = new Map<string, number>();
  for (const address of addresses) {
    const key = address?.toLowerCase() ?? "null";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([address, transactionCount]) => ({
    address: address === "null" ? null : getAddress(address),
    transactionCount,
  })).sort((left, right) => right.transactionCount - left.transactionCount || String(left.address).localeCompare(String(right.address)));
}

function countAddresses(addresses: readonly Address[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const address of addresses) {
    const key = address.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function intersection(left: readonly Address[], right: readonly Address[]): Address[] {
  const rightSet = new Set(right.map((address) => address.toLowerCase()));
  return [...new Set(left.map((address) => address.toLowerCase()))]
    .filter((address) => rightSet.has(address))
    .map((address) => getAddress(address))
    .sort((a, b) => a.localeCompare(b));
}

function minimumNumber(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.min(...values);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function main(): Promise<void> {
  const databasePath = process.argv[2] ?? "data/research/searcher-activity.sqlite";
  const pnlPath = process.argv[3] ?? "data/research/searcher-pnl.json";
  const transactionCacheDirectory = process.argv[4] ?? "data/research/searcher-pnl-cache";
  const outputPath = process.argv[5] ?? "data/research/searcher-entity-clusters.json";
  const pnl = JSON.parse(readFileSync(resolve(pnlPath), "utf8")) as SearcherPnlReport;
  const report = clusterSearcherEntities({
    databasePath,
    pnl,
    pnlPath,
    transactionCacheDirectory,
    earlyWindowBlocks: Number(process.env.SEARCHER_CLUSTER_EARLY_WINDOW_BLOCKS ?? "3000"),
    entityLimit: Number(process.env.SEARCHER_CLUSTER_ENTITY_LIMIT ?? String(pnl.profiles.length)),
  });
  writeJsonAtomic(resolve(outputPath), report);
  console.log(JSON.stringify({
    outputPath: resolve(outputPath),
    profiles: report.profiles.length,
    pairs: report.pairs.map((row) => ({
      left: row.left,
      right: row.right,
      sharedEarlyPools: row.sharedEarlyPools,
      earlyPoolJaccardBps: row.earlyPoolJaccardBps,
      medianSharedPoolEntryGapBlocks: row.medianSharedPoolEntryGapBlocks,
      flags: row.relatednessFlags,
    })),
  }, null, 2));
}

if (process.argv[1]?.endsWith("/cluster-searcher-entities.js")) await main();
