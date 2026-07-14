import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { writeJsonAtomic } from "../history/event-io.js";
import type { CalldataOpeningSample, SearcherCalldataManifest } from "./index-searcher-calldata.js";

const EXPECTED_MANIFEST_SCHEMA = 1;
const EXPECTED_MANIFEST_SEED = "searcher-calldata-v1";
const SWAP_CLASSES = new Set(["exact_input_single", "exact_output_single"]);

type OutcomeStratum = "winner" | "loser" | "open" | "failed";

interface ManifestRow {
  readonly transaction_hash: string;
  readonly address: string;
  readonly block_number: number;
  readonly roles_json: string;
  readonly episode_ids_json: string;
}

interface TransactionRow {
  readonly transaction_hash: string;
  readonly address: string;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly target: string | null;
  readonly selector: string;
  readonly funding_mode: string;
  readonly swap_mode: string;
  readonly value_raw: string;
  readonly receipt_status: number;
  readonly block_timestamp: number;
  readonly normalized_json: string;
}

interface CallRow {
  readonly transaction_hash: string;
  readonly call_path: string;
  readonly parent_path: string | null;
  readonly depth: number;
  readonly selector: string;
  readonly classification: string;
  readonly provenance: string;
  readonly deadline_raw: string | null;
  readonly token_in: string | null;
  readonly token_out: string | null;
  readonly fee_tier: number | null;
  readonly recipient: string | null;
  readonly amount_out_minimum_raw: string | null;
}

interface Sample {
  readonly address: string;
  readonly outcome: OutcomeStratum;
  readonly chronologicalQuartile: 1 | 2 | 3 | 4 | null;
  readonly opening: CalldataOpeningSample | null;
  readonly transactionHash: string;
}

export interface CountValue {
  readonly value: string;
  readonly count: number;
  readonly shareBps: number;
}

export interface TransactionFingerprint {
  readonly transactions: number;
  readonly revertedTransactions: number;
  readonly blockRange: { readonly first: number | null; readonly last: number | null };
  readonly routerTargets: readonly CountValue[];
  readonly rootSelectors: readonly CountValue[];
  readonly targetSelectorPairs: readonly CountValue[];
  readonly routeShapes: readonly CountValue[];
  readonly swapModes: readonly CountValue[];
  readonly indexedFundingModes: readonly CountValue[];
  readonly inferredFundingModes: readonly CountValue[];
  readonly feeTiers: readonly CountValue[];
  readonly recipientRelationships: readonly CountValue[];
  readonly amountOutMinimumBehavior: {
    readonly exactInputCalls: number;
    readonly zero: number;
    readonly nonzero: number;
    readonly unavailable: number;
  };
  readonly deadlines: {
    readonly multicallCalls: number;
    readonly withDeadline: number;
    readonly expiredAtInclusion: number;
    readonly slackSecondsRaw: {
      readonly minimum: string | null;
      readonly p25: string | null;
      readonly median: string | null;
      readonly p75: string | null;
      readonly maximum: string | null;
    };
  };
  readonly multicalls: {
    readonly transactions: number;
    readonly compositions: readonly CountValue[];
  };
}

export interface SearcherCalldataGroup {
  readonly address: string;
  readonly outcome: OutcomeStratum;
  readonly chronologicalQuartile: 1 | 2 | 3 | 4 | null;
  readonly sampleCount: number;
  readonly transactionFingerprint: TransactionFingerprint;
  readonly failedAttempts: {
    readonly sampledTransactions: number;
    readonly revertedReceipts: number;
    readonly successfulReceipts: number;
  };
  readonly closingMethods: {
    readonly openingSamples: number;
    readonly pairingStatuses: readonly CountValue[];
    readonly exactClosingTransactions: number;
    readonly rootSelectors: readonly CountValue[];
    readonly routeShapes: readonly CountValue[];
    readonly swapModes: readonly CountValue[];
    readonly fundingModes: readonly CountValue[];
    readonly multicallCompositions: readonly CountValue[];
  };
}

export interface SearcherCalldataReport {
  readonly schemaVersion: 1;
  readonly source: {
    readonly calldataDatabasePath: string;
    readonly embeddedManifestSchemaVersion: 1;
    readonly embeddedManifestSeed: string;
    readonly embeddedManifestSha256: string;
    readonly routerAddress: string;
    readonly edgeAnalysisPath: string;
    readonly edgeAnalysisSha256: string;
    readonly activityDatabasePath: string;
  };
  readonly configuration: {
    readonly sourceMode: "sqlite_read_only";
    readonly grouping: "address_outcome_chronological_quartile";
    readonly chronologySource: "frozen_manifest_opening_quartile";
    readonly deterministicOutput: true;
  };
  readonly methodology: {
    readonly unit: string;
    readonly routeShape: string;
    readonly fundingInference: string;
    readonly recipientRelationship: string;
    readonly deadlineSlack: string;
    readonly closingMethod: string;
  };
  readonly caveats: readonly string[];
  readonly summary: {
    readonly manifestTransactions: number;
    readonly openingSamples: number;
    readonly winnerSamples: number;
    readonly loserSamples: number;
    readonly openSamples: number;
    readonly failedAttemptSamples: number;
    readonly exactClosingPairs: number;
    readonly missingClosingPairs: number;
    readonly ambiguousClosingPairs: number;
    readonly inferredWrappedNativeTokenCandidates: readonly string[];
    readonly groups: number;
  };
  readonly groups: readonly SearcherCalldataGroup[];
}

export function analyzeSearcherCalldata(input: {
  readonly databasePath: string;
  readonly outputPath?: string;
}): SearcherCalldataReport {
  const databasePath = resolve(input.databasePath);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  let manifest: SearcherCalldataManifest;
  let manifestRaw: string;
  let transactions: Map<string, TransactionRow>;
  let calls: Map<string, CallRow[]>;
  try {
    validateDatabaseSchema(database);
    manifestRaw = readManifestRaw(database);
    manifest = parseManifest(manifestRaw);
    ({ transactions, calls } = validateAndReadIndexedData(database, manifest));
  } finally {
    database.close();
  }

  const wrappedNativeCandidates = inferWrappedNativeCandidates(transactions, calls);
  const samples = buildSamples(manifest);
  const grouped = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = `${sample.address}:${sample.outcome}:q${sample.chronologicalQuartile ?? "na"}`;
    const current = grouped.get(key) ?? [];
    current.push(sample);
    grouped.set(key, current);
  }
  const groups = [...grouped.values()].map((rows) => summarizeGroup(rows, transactions, calls, wrappedNativeCandidates))
    .sort(groupOrder);
  const pairingCounts = countValues(manifest.openings.map((opening) => opening.closingSellPairing.status));
  const report: SearcherCalldataReport = {
    schemaVersion: 1,
    source: {
      calldataDatabasePath: databasePath,
      embeddedManifestSchemaVersion: 1,
      embeddedManifestSeed: manifest.seed,
      embeddedManifestSha256: sha256(manifestRaw),
      routerAddress: manifest.routerAddress.toLowerCase(),
      edgeAnalysisPath: manifest.sources.edgeAnalysisPath,
      edgeAnalysisSha256: manifest.sources.edgeAnalysisSha256,
      activityDatabasePath: manifest.sources.activityDatabasePath,
    },
    configuration: {
      sourceMode: "sqlite_read_only",
      grouping: "address_outcome_chronological_quartile",
      chronologySource: "frozen_manifest_opening_quartile",
      deterministicOutput: true,
    },
    methodology: {
      unit: "Winner and loser groups are sampled opening episodes; failed groups are sampled failed-router transactions. Exact closing transactions are summarized separately and remain opening-sample weighted.",
      routeShape: "A deterministic recursive shape is reconstructed from decoded_calls call_path and classification, preserving multicall child order.",
      fundingInference: "native_value is observed from transaction value. A zero-value swap is labeled inferred_prewrapped_wrapped_native_allowance only when its tokenIn also appears as tokenIn on a native-value swap in this frozen index; otherwise it remains erc20_allowance_unclassified.",
      recipientRelationship: "Swap-call recipients are compared with the indexed sender and transaction target as self, transaction_target, other, or unavailable.",
      deadlineSlack: "For each decoded multicall, exact signed slack is deadline minus inclusion block timestamp and is emitted as decimal strings to avoid precision loss.",
      closingMethod: "Closing behavior is reported as exact, missing, or ambiguous from the frozen manifest. Calldata is fingerprinted only for exact paired closing transactions.",
    },
    caveats: [
      "amountOutMinimum is a submitted calldata constraint. Its zero/nonzero state is not true slippage tolerance, realized slippage, price impact, or execution quality; those require a contemporaneous pre-transaction quote and state replay.",
      "Zero transaction value proves allowance-funded ERC-20 input, not prewrapped native funding by itself. The prewrapped label is an explicit within-index token-route inference.",
      "Manifest schema version 1 contains closed winner/loser opening samples and failed-router samples. It does not provide unresolved open-position samples, so no open group is emitted.",
      "Explorer-selected failed-router transactions are a bounded sample and may not represent all failed attempts or private routing attempts.",
      "Recipients are router call recipients, not necessarily beneficial owners or independent economic actors.",
      "This is descriptive reverse engineering of observed calldata and does not establish causal alpha or profitability.",
    ],
    summary: {
      manifestTransactions: manifest.transactions.length,
      openingSamples: manifest.openings.length,
      winnerSamples: manifest.openings.filter((row) => row.profitable).length,
      loserSamples: manifest.openings.filter((row) => !row.profitable).length,
      openSamples: 0,
      failedAttemptSamples: manifest.failedRouterTransactions.length,
      exactClosingPairs: countOf(pairingCounts, "exact"),
      missingClosingPairs: countOf(pairingCounts, "missing"),
      ambiguousClosingPairs: countOf(pairingCounts, "ambiguous"),
      inferredWrappedNativeTokenCandidates: [...wrappedNativeCandidates].sort(),
      groups: groups.length,
    },
    groups,
  };
  if (input.outputPath !== undefined) writeJsonAtomic(resolve(input.outputPath), report);
  return report;
}

function summarizeGroup(
  samples: readonly Sample[],
  transactions: ReadonlyMap<string, TransactionRow>,
  calls: ReadonlyMap<string, readonly CallRow[]>,
  wrappedNativeCandidates: ReadonlySet<string>,
): SearcherCalldataGroup {
  const first = samples[0]!;
  const rows = samples.map((sample) => required(transactions.get(sample.transactionHash), `Missing sampled transaction ${sample.transactionHash}`));
  const openings = samples.flatMap((sample) => sample.opening === null ? [] : [sample.opening]);
  const exactClosings = openings.flatMap((opening) => opening.closingSellPairing.status === "exact"
    ? [required(transactions.get(opening.closingSellPairing.transactionHash.toLowerCase()), `Missing closing transaction for ${opening.episodeId}`)]
    : []);
  const reverted = rows.filter((row) => row.receipt_status === 0).length;
  return {
    address: first.address,
    outcome: first.outcome,
    chronologicalQuartile: first.chronologicalQuartile,
    sampleCount: samples.length,
    transactionFingerprint: summarizeTransactions(rows, calls, wrappedNativeCandidates),
    failedAttempts: {
      sampledTransactions: first.outcome === "failed" ? rows.length : 0,
      revertedReceipts: first.outcome === "failed" ? reverted : 0,
      successfulReceipts: first.outcome === "failed" ? rows.length - reverted : 0,
    },
    closingMethods: {
      openingSamples: openings.length,
      pairingStatuses: countValues(openings.map((row) => row.closingSellPairing.status)),
      exactClosingTransactions: exactClosings.length,
      rootSelectors: countValues(exactClosings.map((row) => row.selector)),
      routeShapes: countValues(exactClosings.map((row) => routeShape(required(calls.get(row.transaction_hash), `Missing calls for ${row.transaction_hash}`)))),
      swapModes: countValues(exactClosings.map((row) => row.swap_mode)),
      fundingModes: countValues(exactClosings.map((row) => inferFundingMode(row, required(calls.get(row.transaction_hash), `Missing calls for ${row.transaction_hash}`), wrappedNativeCandidates))),
      multicallCompositions: countValues(exactClosings.flatMap((row) => multicallCompositions(required(calls.get(row.transaction_hash), `Missing calls for ${row.transaction_hash}`)))),
    },
  };
}

function summarizeTransactions(
  transactions: readonly TransactionRow[],
  callsByHash: ReadonlyMap<string, readonly CallRow[]>,
  wrappedNativeCandidates: ReadonlySet<string>,
): TransactionFingerprint {
  const callSets = transactions.map((row) => required(callsByHash.get(row.transaction_hash), `Missing calls for ${row.transaction_hash}`));
  const swapCalls = callSets.flat().filter((call) => SWAP_CLASSES.has(call.classification));
  const exactInputs = swapCalls.filter((call) => call.classification === "exact_input_single");
  const multicalls = callSets.flat().filter((call) => call.classification === "multicall");
  const slacks = multicalls.map((call) => {
    if (call.deadline_raw === null) return null;
    const transaction = required(transactions.find((row) => row.transaction_hash === call.transaction_hash), `Missing deadline transaction ${call.transaction_hash}`);
    return decimalBigInt(call.deadline_raw, "deadline_raw") - BigInt(transaction.block_timestamp);
  }).filter((value): value is bigint => value !== null).sort(compareBigInt);
  const blocks = transactions.map((row) => row.block_number).sort((left, right) => left - right);
  return {
    transactions: transactions.length,
    revertedTransactions: transactions.filter((row) => row.receipt_status === 0).length,
    blockRange: { first: blocks[0] ?? null, last: blocks.at(-1) ?? null },
    routerTargets: countValues(transactions.map((row) => row.target ?? "contract_creation")),
    rootSelectors: countValues(transactions.map((row) => row.selector)),
    targetSelectorPairs: countValues(transactions.map((row) => `${row.target ?? "contract_creation"}:${row.selector}`)),
    routeShapes: countValues(callSets.map(routeShape)),
    swapModes: countValues(transactions.map((row) => row.swap_mode)),
    indexedFundingModes: countValues(transactions.map((row) => row.funding_mode)),
    inferredFundingModes: countValues(transactions.map((row, index) => inferFundingMode(row, callSets[index]!, wrappedNativeCandidates))),
    feeTiers: countValues(swapCalls.map((call) => call.fee_tier === null ? "unavailable" : String(call.fee_tier))),
    recipientRelationships: countValues(swapCalls.map((call) => recipientRelationship(call, required(transactions.find((row) => row.transaction_hash === call.transaction_hash), `Missing recipient transaction`)))),
    amountOutMinimumBehavior: {
      exactInputCalls: exactInputs.length,
      zero: exactInputs.filter((call) => call.amount_out_minimum_raw !== null && decimalBigInt(call.amount_out_minimum_raw, "amount_out_minimum_raw") === 0n).length,
      nonzero: exactInputs.filter((call) => call.amount_out_minimum_raw !== null && decimalBigInt(call.amount_out_minimum_raw, "amount_out_minimum_raw") > 0n).length,
      unavailable: exactInputs.filter((call) => call.amount_out_minimum_raw === null).length,
    },
    deadlines: {
      multicallCalls: multicalls.length,
      withDeadline: slacks.length,
      expiredAtInclusion: slacks.filter((slack) => slack < 0n).length,
      slackSecondsRaw: bigintQuantiles(slacks),
    },
    multicalls: {
      transactions: callSets.filter((rows) => rows.some((call) => call.classification === "multicall")).length,
      compositions: countValues(callSets.flatMap(multicallCompositions)),
    },
  };
}

function inferWrappedNativeCandidates(
  transactions: ReadonlyMap<string, TransactionRow>,
  calls: ReadonlyMap<string, readonly CallRow[]>,
): Set<string> {
  const candidates = new Set<string>();
  for (const transaction of transactions.values()) {
    if (transaction.funding_mode !== "native_value") continue;
    for (const call of required(calls.get(transaction.transaction_hash), `Missing calls for ${transaction.transaction_hash}`)) {
      if (SWAP_CLASSES.has(call.classification) && call.token_in !== null) candidates.add(call.token_in);
    }
  }
  return candidates;
}

function inferFundingMode(row: TransactionRow, calls: readonly CallRow[], wrappedNativeCandidates: ReadonlySet<string>): string {
  if (row.funding_mode === "native_value") return "native_value";
  if (row.funding_mode === "none") return "none";
  const tokenInputs = calls.filter((call) => SWAP_CLASSES.has(call.classification) && call.token_in !== null).map((call) => call.token_in!);
  return tokenInputs.some((token) => wrappedNativeCandidates.has(token))
    ? "inferred_prewrapped_wrapped_native_allowance"
    : "erc20_allowance_unclassified";
}

function recipientRelationship(call: CallRow, transaction: TransactionRow): string {
  if (call.recipient === null) return "unavailable";
  if (call.recipient === transaction.address) return "self";
  if (call.recipient === transaction.target) return "transaction_target";
  return "other";
}

function routeShape(calls: readonly CallRow[]): string {
  const byPath = new Map(calls.map((call) => [call.call_path, call]));
  const roots = calls.filter((call) => call.parent_path === null).sort(callOrder);
  if (roots.length !== 1 || roots[0]!.call_path !== "0") throw new Error("Decoded call tree must contain exactly one root at path 0");
  const render = (call: CallRow): string => {
    const children = calls.filter((candidate) => candidate.parent_path === call.call_path).sort(callOrder);
    return children.length === 0 ? call.classification : `${call.classification}(${children.map(render).join(",")})`;
  };
  for (const call of calls) {
    if (call.parent_path !== null && !byPath.has(call.parent_path)) throw new Error(`Decoded call ${call.call_path} has a missing parent`);
  }
  return render(roots[0]!);
}

function multicallCompositions(calls: readonly CallRow[]): string[] {
  return calls.filter((call) => call.classification === "multicall").sort(callOrder).map((call) => {
    const children = calls.filter((candidate) => candidate.parent_path === call.call_path).sort(callOrder);
    return children.map((child) => child.classification).join("+") || "empty";
  });
}

function buildSamples(manifest: SearcherCalldataManifest): Sample[] {
  const samples: Sample[] = manifest.openings.map((opening) => ({
    address: opening.address.toLowerCase(),
    outcome: opening.profitable ? "winner" : "loser",
    chronologicalQuartile: opening.chronologicalQuartile,
    opening,
    transactionHash: opening.transactionHash.toLowerCase(),
  }));
  samples.push(...manifest.failedRouterTransactions.map((failed) => ({
    address: failed.address.toLowerCase(),
    outcome: "failed" as const,
    chronologicalQuartile: null,
    opening: null,
    transactionHash: failed.transactionHash.toLowerCase(),
  })));
  return samples.sort((left, right) => left.address.localeCompare(right.address)
    || outcomeOrder(left.outcome) - outcomeOrder(right.outcome)
    || (left.chronologicalQuartile ?? 5) - (right.chronologicalQuartile ?? 5)
    || left.transactionHash.localeCompare(right.transactionHash));
}

function validateAndReadIndexedData(database: DatabaseSync, manifest: SearcherCalldataManifest): {
  transactions: Map<string, TransactionRow>;
  calls: Map<string, CallRow[]>;
} {
  validateManifestAttribution(manifest);
  const manifestRows = database.prepare("SELECT * FROM manifest_transactions ORDER BY transaction_hash").all() as unknown as ManifestRow[];
  const expectedRows = manifest.transactions.map((row) => ({
    transaction_hash: row.transactionHash.toLowerCase(), address: row.address.toLowerCase(), block_number: row.blockNumber,
    roles_json: JSON.stringify([...row.roles]), episode_ids_json: JSON.stringify([...row.episodeIds]),
  })).sort((left, right) => left.transaction_hash.localeCompare(right.transaction_hash));
  if (canonicalJson(manifestRows) !== canonicalJson(expectedRows)) throw new Error("Manifest mismatch: manifest_transactions does not equal the embedded frozen manifest");

  const transactionRows = database.prepare(`
    SELECT transaction_hash, address, block_number, transaction_index, target, selector, funding_mode, swap_mode,
      value_raw, receipt_status, block_timestamp, normalized_json
    FROM normalized_transactions ORDER BY transaction_hash
  `).all() as unknown as TransactionRow[];
  if (transactionRows.length !== manifest.transactions.length) throw new Error("Manifest mismatch: normalized transaction count differs from frozen manifest");
  const transactions = new Map(transactionRows.map((row) => [row.transaction_hash, row]));
  const callRows = database.prepare(`
    SELECT transaction_hash, call_path, parent_path, depth, selector, classification, provenance, deadline_raw,
      token_in, token_out, fee_tier, recipient, amount_out_minimum_raw
    FROM decoded_calls ORDER BY transaction_hash, call_path
  `).all() as unknown as CallRow[];
  const calls = new Map<string, CallRow[]>();
  for (const call of callRows) {
    if (!transactions.has(call.transaction_hash)) throw new Error(`Schema mismatch: orphan decoded call for ${call.transaction_hash}`);
    const current = calls.get(call.transaction_hash) ?? [];
    current.push(call);
    calls.set(call.transaction_hash, current);
  }
  for (const expected of manifest.transactions) {
    const hash = expected.transactionHash.toLowerCase();
    const transaction = transactions.get(hash);
    if (transaction === undefined || transaction.address !== expected.address.toLowerCase() || transaction.block_number !== expected.blockNumber) {
      throw new Error(`Manifest mismatch: normalized attribution differs for ${hash}`);
    }
    if (![0, 1].includes(transaction.receipt_status) || !Number.isSafeInteger(transaction.block_timestamp)) throw new Error(`Schema mismatch: invalid normalized transaction values for ${hash}`);
    const transactionCalls = calls.get(hash);
    if (transactionCalls === undefined) throw new Error(`Schema mismatch: no decoded calls for ${hash}`);
    const root = transactionCalls.find((call) => call.call_path === "0");
    if (root === undefined || root.selector !== transaction.selector) throw new Error(`Schema mismatch: root selector differs for ${hash}`);
    const swapClasses = new Set(transactionCalls.flatMap((call) => call.classification === "exact_input_single" ? ["exact_in"] : call.classification === "exact_output_single" ? ["exact_out"] : []));
    const derivedSwap = swapClasses.size === 0 ? "none" : swapClasses.size === 2 ? "mixed" : [...swapClasses][0]!;
    const derivedFunding = decimalBigInt(transaction.value_raw, "value_raw") > 0n ? "native_value" : swapClasses.size > 0 ? "token_allowance" : "none";
    if (transaction.swap_mode !== derivedSwap || transaction.funding_mode !== derivedFunding) throw new Error(`Schema mismatch: normalized swap or funding mode differs for ${hash}`);
    validateNormalizedJson(transaction, expected);
    routeShape(transactionCalls);
  }
  return { transactions, calls };
}

function validateNormalizedJson(transaction: TransactionRow, expected: SearcherCalldataManifest["transactions"][number]): void {
  let parsed: unknown;
  try { parsed = JSON.parse(transaction.normalized_json); } catch { throw new Error(`Schema mismatch: invalid normalized_json for ${transaction.transaction_hash}`); }
  if (!isRecord(parsed) || canonicalJson(parsed.roles) !== canonicalJson(expected.roles)
    || canonicalJson(parsed.episodeIds) !== canonicalJson(expected.episodeIds)
    || parsed.fundingMode !== transaction.funding_mode || parsed.swapMode !== transaction.swap_mode) {
    throw new Error(`Manifest mismatch: normalized_json attribution differs for ${transaction.transaction_hash}`);
  }
}

function validateManifestAttribution(manifest: SearcherCalldataManifest): void {
  const reconstructed = new Map<string, { address: string; blockNumber: number; roles: Set<string>; episodeIds: Set<string> }>();
  const add = (hash: string, address: string, blockNumber: number, role: string, episodeId?: string): void => {
    const key = hash.toLowerCase();
    const existing = reconstructed.get(key) ?? { address: address.toLowerCase(), blockNumber, roles: new Set(), episodeIds: new Set() };
    if (existing.address !== address.toLowerCase() || existing.blockNumber !== blockNumber) throw new Error(`Manifest mismatch: conflicting attribution for ${key}`);
    existing.roles.add(role);
    if (episodeId !== undefined) existing.episodeIds.add(episodeId);
    reconstructed.set(key, existing);
  };
  for (const opening of manifest.openings) {
    add(opening.transactionHash, opening.address, opening.openedBlock, "opening", opening.episodeId);
    if (opening.closingSellPairing.status === "exact") add(opening.closingSellPairing.transactionHash, opening.address, opening.closedBlock, "closing_sell", opening.episodeId);
  }
  for (const failed of manifest.failedRouterTransactions) add(failed.transactionHash, failed.address, failed.blockNumber, "failed_router");
  const rebuilt = [...reconstructed.entries()].map(([transactionHash, row]) => ({
    transactionHash, address: row.address, blockNumber: row.blockNumber, roles: [...row.roles].sort(), episodeIds: [...row.episodeIds].sort(),
  })).sort((left, right) => left.blockNumber - right.blockNumber || left.transactionHash.localeCompare(right.transactionHash));
  const declared = manifest.transactions.map((row) => ({
    transactionHash: row.transactionHash.toLowerCase(), address: row.address.toLowerCase(), blockNumber: row.blockNumber,
    roles: [...row.roles], episodeIds: [...row.episodeIds],
  }));
  if (canonicalJson(rebuilt) !== canonicalJson(declared)) throw new Error("Manifest mismatch: transaction roles do not reconcile to openings, closings, and failed attempts");
}

function readManifestRaw(database: DatabaseSync): string {
  const rows = database.prepare("SELECT key, value FROM metadata ORDER BY key").all() as unknown as { key: string; value: string }[];
  const manifest = rows.find((row) => row.key === "manifest");
  if (manifest === undefined) throw new Error("Manifest mismatch: metadata has no frozen manifest");
  return manifest.value;
}

function parseManifest(raw: string): SearcherCalldataManifest {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Manifest mismatch: embedded manifest is invalid JSON"); }
  if (!isRecord(parsed) || parsed.schemaVersion !== EXPECTED_MANIFEST_SCHEMA || parsed.seed !== EXPECTED_MANIFEST_SEED
    || typeof parsed.routerAddress !== "string" || !isRecord(parsed.methodology) || !isRecord(parsed.sources)
    || typeof parsed.sources.edgeAnalysisPath !== "string" || typeof parsed.sources.edgeAnalysisSha256 !== "string"
    || typeof parsed.sources.activityDatabasePath !== "string" || typeof parsed.sources.transactionCacheDirectory !== "string"
    || !positiveSafeInteger(parsed.requestedOpeningCount) || !nonnegativeSafeInteger(parsed.requestedFailedRouterCount)
    || !Array.isArray(parsed.openings) || !Array.isArray(parsed.failedRouterTransactions) || !Array.isArray(parsed.transactions)) {
    throw new Error("Manifest mismatch: embedded manifest is not supported schema version 1");
  }
  if (!parsed.openings.every(validOpening) || !parsed.failedRouterTransactions.every(validFailed) || !parsed.transactions.every(validManifestTransaction)) {
    throw new Error("Manifest mismatch: embedded manifest rows are malformed");
  }
  return parsed as unknown as SearcherCalldataManifest;
}

function validOpening(value: unknown): boolean {
  if (!isRecord(value) || typeof value.episodeId !== "string" || typeof value.address !== "string"
    || typeof value.tokenAddress !== "string" || typeof value.poolAddress !== "string" || typeof value.transactionHash !== "string"
    || !nonnegativeSafeInteger(value.openedBlock) || !nonnegativeSafeInteger(value.closedBlock) || typeof value.profitable !== "boolean"
    || ![1, 2, 3, 4].includes(value.chronologicalQuartile as number) || typeof value.entryStateTimingBin !== "string"
    || typeof value.stratum !== "string" || !isRecord(value.closingSellPairing)) return false;
  const pairing = value.closingSellPairing;
  return pairing.status === "exact"
    ? pairing.candidateCount === 1 && typeof pairing.transactionHash === "string"
    : ["missing", "ambiguous"].includes(String(pairing.status)) && nonnegativeSafeInteger(pairing.candidateCount);
}

function validFailed(value: unknown): boolean {
  return isRecord(value) && typeof value.address === "string" && typeof value.transactionHash === "string" && nonnegativeSafeInteger(value.blockNumber);
}

function validManifestTransaction(value: unknown): boolean {
  return isRecord(value) && typeof value.transactionHash === "string" && typeof value.address === "string" && nonnegativeSafeInteger(value.blockNumber)
    && Array.isArray(value.roles) && value.roles.length > 0 && value.roles.every((role) => ["opening", "closing_sell", "failed_router"].includes(String(role)))
    && Array.isArray(value.episodeIds) && value.episodeIds.every((id) => typeof id === "string");
}

function validateDatabaseSchema(database: DatabaseSync): void {
  const expected: Readonly<Record<string, readonly [string, string, number, number][]>> = {
    metadata: [["key", "TEXT", 1, 1], ["value", "TEXT", 1, 0]],
    manifest_transactions: [["transaction_hash", "TEXT", 1, 1], ["address", "TEXT", 1, 0], ["block_number", "INTEGER", 1, 0], ["roles_json", "TEXT", 1, 0], ["episode_ids_json", "TEXT", 1, 0]],
    rpc_objects: [["kind", "TEXT", 1, 1], ["object_key", "TEXT", 1, 2], ["raw_json", "TEXT", 1, 0]],
    normalized_transactions: [
      ["transaction_hash", "TEXT", 1, 1], ["address", "TEXT", 1, 0], ["block_number", "INTEGER", 1, 0], ["transaction_index", "INTEGER", 1, 0], ["target", "TEXT", 0, 0], ["selector", "TEXT", 1, 0],
      ["funding_mode", "TEXT", 1, 0], ["swap_mode", "TEXT", 1, 0], ["value_raw", "TEXT", 1, 0], ["nonce_raw", "TEXT", 1, 0], ["type_raw", "TEXT", 0, 0], ["gas_limit_raw", "TEXT", 1, 0],
      ["gas_price_raw", "TEXT", 0, 0], ["max_fee_per_gas_raw", "TEXT", 0, 0], ["max_priority_fee_per_gas_raw", "TEXT", 0, 0], ["receipt_status", "INTEGER", 1, 0], ["gas_used_raw", "TEXT", 1, 0],
      ["effective_gas_price_raw", "TEXT", 0, 0], ["block_timestamp", "INTEGER", 1, 0], ["block_base_fee_raw", "TEXT", 0, 0], ["normalized_json", "TEXT", 1, 0],
    ],
    decoded_calls: [
      ["transaction_hash", "TEXT", 1, 1], ["call_path", "TEXT", 1, 2], ["parent_path", "TEXT", 0, 0], ["depth", "INTEGER", 1, 0], ["selector", "TEXT", 1, 0], ["classification", "TEXT", 1, 0],
      ["function_name", "TEXT", 0, 0], ["provenance", "TEXT", 1, 0], ["raw_input", "TEXT", 1, 0], ["deadline_raw", "TEXT", 0, 0], ["token_in", "TEXT", 0, 0], ["token_out", "TEXT", 0, 0],
      ["fee_tier", "INTEGER", 0, 0], ["recipient", "TEXT", 0, 0], ["amount_in_raw", "TEXT", 0, 0], ["amount_out_minimum_raw", "TEXT", 0, 0], ["amount_out_raw", "TEXT", 0, 0],
      ["amount_in_maximum_raw", "TEXT", 0, 0], ["sqrt_price_limit_x96_raw", "TEXT", 0, 0],
    ],
  };
  const tables = database.prepare("PRAGMA table_list").all() as unknown as { name: string; type: string; strict: number }[];
  for (const [table, columns] of Object.entries(expected)) {
    const tableRow = tables.find((row) => row.name === table && row.type === "table");
    if (tableRow === undefined || tableRow.strict !== 1) throw new Error(`Schema mismatch: missing or non-STRICT table ${table}`);
    const actual = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string; type: string; notnull: number; pk: number }[];
    const compact = actual.map((row) => [row.name, row.type, row.notnull, row.pk]);
    if (canonicalJson(compact) !== canonicalJson(columns)) throw new Error(`Schema mismatch: columns differ for ${table}`);
  }
}

export function countValues(values: readonly string[]): CountValue[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([value, count]) => ({
    value, count, shareBps: values.length === 0 ? 0 : Math.floor(count * 10_000 / values.length),
  }));
}

function bigintQuantiles(values: readonly bigint[]): TransactionFingerprint["deadlines"]["slackSecondsRaw"] {
  if (values.length === 0) return { minimum: null, p25: null, median: null, p75: null, maximum: null };
  const at = (fraction: number): string => values[Math.floor((values.length - 1) * fraction)]!.toString();
  return { minimum: values[0]!.toString(), p25: at(0.25), median: at(0.5), p75: at(0.75), maximum: values.at(-1)!.toString() };
}

function countOf(values: readonly CountValue[], value: string): number {
  return values.find((row) => row.value === value)?.count ?? 0;
}

function callOrder(left: CallRow, right: CallRow): number {
  return left.call_path.localeCompare(right.call_path, undefined, { numeric: true });
}

function groupOrder(left: SearcherCalldataGroup, right: SearcherCalldataGroup): number {
  return left.address.localeCompare(right.address) || outcomeOrder(left.outcome) - outcomeOrder(right.outcome)
    || (left.chronologicalQuartile ?? 5) - (right.chronologicalQuartile ?? 5);
}

function outcomeOrder(outcome: OutcomeStratum): number {
  return ({ winner: 0, loser: 1, open: 2, failed: 3 })[outcome];
}

function decimalBigInt(value: string, field: string): bigint {
  if (!/^[0-9]+$/.test(value)) throw new Error(`Schema mismatch: ${field} is not an unsigned decimal integer`);
  return BigInt(value);
}

function compareBigInt(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function main(): void {
  const databasePath = resolve(process.argv[2] ?? "data/research/searcher-calldata-v1.sqlite");
  const outputPath = resolve(process.argv[3] ?? "data/research/searcher-calldata-analysis-v1.json");
  const report = analyzeSearcherCalldata({ databasePath, outputPath });
  console.log(JSON.stringify({ outputPath, ...report.summary }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
