import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import {
  ORACLE_STATUSES,
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitManifest,
} from "../oracle/types.js";

const HORIZON_KEY = /^[a-z0-9][a-z0-9_-]*$/u;
const POST_BUY_DIAGNOSTIC_FAILURES = new Set([
  "token_approval_failed",
  "sell_reverted",
  "zero_sell_output",
]);

type SearcherRole = "selected" | "skipped_control";
type ChronologySplit = "development" | "evaluation";

interface ParsedAttribution {
  readonly pairId: string;
  readonly choiceEventId: string;
  readonly role: SearcherRole;
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly causalCutoffBlock: number;
}

interface ParsedAttributionSidecar {
  readonly generatedAt: number;
  readonly cases: Readonly<Record<string, ParsedAttribution>>;
}

interface ParsedExitPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: SearcherRole;
  readonly chronologySplit: ChronologySplit;
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly horizonKey: string;
}

interface ParsedExitPlanManifest {
  readonly generatedAt: number;
  readonly cases: readonly ParsedExitPlanCase[];
}

export interface BuildSearcherOracleExitsInput {
  readonly entryManifestPath: string;
  readonly entryReportPath: string;
  readonly attributionSidecarPath: string;
  readonly selectorExitPlanPath: string;
  readonly exitManifestOutputPath?: string;
  readonly allowPartialEntryPairs?: boolean;
  readonly entryBlockOffset?: number;
}

export interface BuiltSearcherOracleExits {
  readonly exitManifest: OracleExitManifest;
  readonly summary: {
    readonly sourcePairs: number;
    readonly emittedPairs: number;
    readonly skippedPairs: number;
    readonly emittedCases: number;
    readonly sourceEntries?: number;
    readonly emittedEntries?: number;
    readonly fullyEmittedPairs?: number;
    readonly partiallyEmittedPairs?: number;
  };
}

interface JoinedEntry {
  readonly entry: OracleCase;
  readonly attribution: ParsedAttribution;
  readonly result: OracleCaseResult | undefined;
  readonly plans: readonly ParsedExitPlanCase[];
}

/**
 * Resolves the frozen matched-searcher exit plan after exact entry replay.
 * This only transforms local evidence; it performs no RPC or transaction work.
 */
export function buildSearcherOracleExits(
  input: BuildSearcherOracleExitsInput,
): BuiltSearcherOracleExits {
  const entryManifestPath = resolve(input.entryManifestPath);
  const entryReportPath = resolve(input.entryReportPath);
  const attributionSidecarPath = resolve(input.attributionSidecarPath);
  const selectorExitPlanPath = resolve(input.selectorExitPlanPath);
  const sourcePaths = [
    entryManifestPath,
    entryReportPath,
    attributionSidecarPath,
    selectorExitPlanPath,
  ];
  const outputPaths = input.exitManifestOutputPath === undefined
    ? []
    : [resolve(input.exitManifestOutputPath)];
  assertDistinctPaths(sourcePaths, outputPaths);
  const identitiesBefore = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));

  const entryManifest = parseOracleManifest(readJson(entryManifestPath, "pilot entry manifest"));
  validateEntryReportEnvelope(readJson(entryReportPath, "pilot entry report"));
  const attribution = parseAttributionSidecar(readJson(attributionSidecarPath, "matched replay attribution"));
  const exitPlan = parseExitPlanManifest(readJson(selectorExitPlanPath, "selector exit plan"));
  if (entryManifest.generatedAt !== attribution.generatedAt
    || entryManifest.generatedAt !== exitPlan.generatedAt) {
    throw new Error("Entry manifest, attribution, and selector exit plan generatedAt mismatch");
  }
  validateIdenticalCaseSets(entryManifest.cases, attribution.cases);

  const results = loadOracleCheckpoint<OracleCase, OracleCaseResult>({
    path: entryReportPath,
    cases: entryManifest.cases,
    sourceManifestSha256: manifestCasesSha256(entryManifest.cases),
  });
  validateEntryResults(results);

  const plansByEntry = indexAndValidatePlan(exitPlan.cases);
  const entryBlockOffset = input.entryBlockOffset === undefined
    ? undefined
    : safeInteger(input.entryBlockOffset, "entryBlockOffset", 0);
  const pairs = joinPairs(entryManifest.cases, attribution.cases, results, plansByEntry, entryBlockOffset);
  const allowPartialEntryPairs = input.allowPartialEntryPairs ?? false;
  const emittedPairs = [...pairs.entries()]
    .map(([pairId, entries]) => [
      pairId,
      allowPartialEntryPairs
        ? entries.filter((candidate) => hasCompletePositiveEntry(candidate.result))
        : entries.every((candidate) => hasCompletePositiveEntry(candidate.result)) ? entries : [],
    ] as const)
    .filter(([, entries]) => entries.length > 0)
    .sort(([left], [right]) => left.localeCompare(right));

  if (emittedPairs.length === 0) {
    throw new Error(allowPartialEntryPairs
      ? "No individual entry has a complete positive entry result"
      : "No whole selected/control pair has complete positive entry results");
  }

  const exitManifest = parseOracleExitManifest({
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: entryManifest.generatedAt,
    cases: emittedPairs.flatMap(([, entries]) => entries
      .slice()
      .sort(compareJoinedEntries)
      .flatMap((candidate) => candidate.plans
        .slice()
        .sort(comparePlans)
        .map((plan) => ({
          caseId: plan.caseId,
          ammVersion: candidate.entry.ammVersion,
          // The actual replayed buy block is preserved. The frozen exit plan
          // remains authoritative for the sell fork at original choice b+h.
          entryBlockNumber: candidate.entry.blockNumber,
          exitBlockNumber: plan.exitBlockNumber,
          poolAddress: candidate.entry.poolAddress,
          tokenAddress: candidate.entry.tokenAddress,
          quoteAddress: candidate.entry.quoteAddress,
          tokenAmountRaw: candidate.result!.tokenReceivedRaw!,
          ...(candidate.entry.feeTier === undefined ? {} : { feeTier: candidate.entry.feeTier }),
          horizonKey: plan.horizonKey,
        })))),
  });

  for (const path of sourcePaths) {
    if (statIdentity(path) !== identitiesBefore.get(path)) {
      throw new Error(`Source artifact changed while building searcher oracle exits: ${path}`);
    }
  }
  if (input.exitManifestOutputPath !== undefined) {
    writeJsonAtomic(resolve(input.exitManifestOutputPath), exitManifest);
  }
  const emittedEntries = emittedPairs.reduce((count, [, entries]) => count + entries.length, 0);
  const fullyEmittedPairs = emittedPairs.filter(([pairId, entries]) => (
    entries.length === pairs.get(pairId)!.length
  )).length;
  return {
    exitManifest,
    summary: {
      sourcePairs: pairs.size,
      emittedPairs: emittedPairs.length,
      skippedPairs: pairs.size - emittedPairs.length,
      emittedCases: exitManifest.cases.length,
      ...(allowPartialEntryPairs ? {
        sourceEntries: entryManifest.cases.length,
        emittedEntries,
        fullyEmittedPairs,
        partiallyEmittedPairs: emittedPairs.length - fullyEmittedPairs,
      } : {}),
    },
  };
}

function joinPairs(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
  results: ReadonlyMap<string, OracleCaseResult>,
  plansByEntry: ReadonlyMap<string, readonly ParsedExitPlanCase[]>,
  entryBlockOffset: number | undefined,
): ReadonlyMap<string, readonly JoinedEntry[]> {
  const pairs = new Map<string, JoinedEntry[]>();
  let expectedHorizonGrid: readonly [string, number][] | null = null;
  for (const entry of entries) {
    const attribution = attributions[entry.caseId]!;
    const expectedEntryBlock = attribution.causalCutoffBlock + (entryBlockOffset ?? 0);
    if (!Number.isSafeInteger(expectedEntryBlock) || entry.blockNumber !== expectedEntryBlock) {
      throw new Error(`Entry ${entry.caseId} block does not match its frozen causal-cutoff offset`);
    }
    const plans = plansByEntry.get(entry.caseId);
    if (plans === undefined || plans.length === 0) {
      throw new Error(`Selector exit plan has no cases for pilot entry ${entry.caseId}`);
    }
    validatePlanJoin(entry, attribution, plans, entryBlockOffset);
    const grid = plans.slice().sort(comparePlans).map((plan): [string, number] => [
      plan.horizonKey,
      plan.exitBlockNumber - plan.entryBlockNumber,
    ]);
    if (expectedHorizonGrid === null) expectedHorizonGrid = grid;
    else if (JSON.stringify(grid) !== JSON.stringify(expectedHorizonGrid)) {
      throw new Error(`Selector exit horizon grid mismatch for ${entry.caseId}`);
    }
    const pair = pairs.get(attribution.pairId) ?? [];
    pair.push({ entry, attribution, result: results.get(entry.caseId), plans });
    pairs.set(attribution.pairId, pair);
  }
  for (const [pairId, pair] of pairs) validatePair(pairId, pair);
  return pairs;
}

function validatePlanJoin(
  entry: OracleCase,
  attribution: ParsedAttribution,
  plans: readonly ParsedExitPlanCase[],
  entryBlockOffset: number | undefined,
): void {
  const originalChoiceBlock = attribution.causalCutoffBlock + 1;
  if (!Number.isSafeInteger(originalChoiceBlock)) {
    throw new RangeError(`Original choice block is unsafe for ${entry.caseId}`);
  }
  for (const plan of plans) {
    if (plan.entryCaseId !== entry.caseId
      || plan.pairId !== attribution.pairId
      || plan.role !== attribution.role
      || plan.chronologySplit !== attribution.chronologySplit) {
      throw new Error(`Selector exit identity mismatch for ${entry.caseId}/${plan.horizonKey}`);
    }
    const expectedPlanEntryBlock = entryBlockOffset === undefined ? originalChoiceBlock : entry.blockNumber;
    if (plan.entryBlockNumber !== expectedPlanEntryBlock) {
      throw new Error(`Selector exit plan for ${entry.caseId} violates its frozen entry-block contract`);
    }
    if (plan.ammVersion !== entry.ammVersion
      || !sameAddress(plan.poolAddress, entry.poolAddress)
      || !sameAddress(plan.tokenAddress, entry.tokenAddress)
      || !sameAddress(plan.quoteAddress, entry.quoteAddress)) {
      throw new Error(`Selector exit market mismatch for ${entry.caseId}/${plan.horizonKey}`);
    }
    if (plan.caseId !== `${entry.caseId}-exit-${plan.horizonKey}`) {
      throw new Error(`Selector exit caseId mismatch for ${entry.caseId}/${plan.horizonKey}`);
    }
  }
}

function validatePair(pairId: string, entries: readonly JoinedEntry[]): void {
  const selected = entries.filter((candidate) => candidate.attribution.role === "selected");
  const controls = entries.filter((candidate) => candidate.attribution.role === "skipped_control");
  const controlOrdinals = new Set(controls.map((candidate) => candidate.attribution.controlOrdinal));
  const first = entries[0]!;
  if (selected.length !== 1 || controls.length < 1 || selected[0]!.attribution.controlOrdinal !== null
    || controls.some((candidate) => candidate.attribution.controlOrdinal === null)
    || controlOrdinals.size !== controls.length) {
    throw new Error(`Pair ${pairId} must contain one selected case and complete unique controls`);
  }
  if (entries.some((candidate) => candidate.attribution.choiceEventId !== first.attribution.choiceEventId
    || candidate.attribution.chronologySplit !== first.attribution.chronologySplit
    || candidate.attribution.causalCutoffBlock !== first.attribution.causalCutoffBlock)) {
    throw new Error(`Pair ${pairId} has inconsistent choice-event attribution`);
  }
}

function indexAndValidatePlan(
  cases: readonly ParsedExitPlanCase[],
): ReadonlyMap<string, readonly ParsedExitPlanCase[]> {
  const caseIds = new Set<string>();
  const delayByHorizon = new Map<string, number>();
  const grouped = new Map<string, ParsedExitPlanCase[]>();
  for (const candidate of cases) {
    if (caseIds.has(candidate.caseId)) throw new Error(`Duplicate selector exit caseId ${candidate.caseId}`);
    caseIds.add(candidate.caseId);
    const delay = candidate.exitBlockNumber - candidate.entryBlockNumber;
    const knownDelay = delayByHorizon.get(candidate.horizonKey);
    if (knownDelay !== undefined && knownDelay !== delay) {
      throw new Error(`Selector exit horizon ${candidate.horizonKey} maps to inconsistent block delays`);
    }
    delayByHorizon.set(candidate.horizonKey, delay);
    const group = grouped.get(candidate.entryCaseId) ?? [];
    if (group.some((row) => row.horizonKey === candidate.horizonKey)) {
      throw new Error(`Duplicate selector exit horizon ${candidate.horizonKey} for ${candidate.entryCaseId}`);
    }
    group.push(candidate);
    grouped.set(candidate.entryCaseId, group);
  }
  return grouped;
}

function validateIdenticalCaseSets(
  entries: readonly OracleCase[],
  attributions: Readonly<Record<string, ParsedAttribution>>,
): void {
  const entryIds = new Set(entries.map((candidate) => candidate.caseId));
  const attributionIds = Object.keys(attributions);
  if (entryIds.size !== entries.length || entryIds.size !== attributionIds.length
    || attributionIds.some((caseId) => !entryIds.has(caseId))) {
    throw new Error("Pilot entry manifest and attribution must have identical case sets");
  }
}

function validateEntryResults(results: ReadonlyMap<string, OracleCaseResult>): void {
  for (const [caseId, result] of results) {
    if (!ORACLE_STATUSES.includes(result.status)) throw new Error(`Invalid entry status for ${caseId}`);
    if (result.status === "complete" && !isPositiveRaw(result.tokenReceivedRaw)) {
      throw new Error(`Complete entry ${caseId} must have a positive tokenReceivedRaw`);
    }
  }
}

function validateEntryReportEnvelope(value: unknown): void {
  const root = record(value, "pilot entry report");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error("Pilot entry report schema mismatch");
  }
  safeInteger(root.generatedAt, "pilotEntryReport.generatedAt", 1);
  if (!Array.isArray(root.results)) throw new Error("Pilot entry report results must be an array");
}

function hasCompletePositiveEntry(result: OracleCaseResult | undefined): boolean {
  return result !== undefined
    && (result.status === "complete" || POST_BUY_DIAGNOSTIC_FAILURES.has(result.status))
    && isPositiveRaw(result.tokenReceivedRaw);
}

function isPositiveRaw(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/u.test(value) && BigInt(value) > 0n;
}

function compareJoinedEntries(left: JoinedEntry, right: JoinedEntry): number {
  const role = roleOrdinal(left.attribution) - roleOrdinal(right.attribution);
  return role || left.entry.caseId.localeCompare(right.entry.caseId);
}

function roleOrdinal(attribution: ParsedAttribution): number {
  return attribution.role === "selected" ? 0 : attribution.controlOrdinal!;
}

function comparePlans(left: ParsedExitPlanCase, right: ParsedExitPlanCase): number {
  return (left.exitBlockNumber - left.entryBlockNumber) - (right.exitBlockNumber - right.entryBlockNumber)
    || left.horizonKey.localeCompare(right.horizonKey)
    || left.caseId.localeCompare(right.caseId);
}

function parseAttributionSidecar(value: unknown): ParsedAttributionSidecar {
  const root = record(value, "attribution sidecar");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error("Attribution sidecar schema mismatch");
  }
  const generatedAt = safeInteger(root.generatedAt, "attribution.generatedAt", 1);
  const rawCases = record(root.cases, "attribution.cases");
  const cases: Record<string, ParsedAttribution> = {};
  for (const [caseId, value] of Object.entries(rawCases)) {
    const row = record(value, `attribution.cases.${caseId}`);
    const causal = record(row.causalFeatures, `${caseId}.causalFeatures`);
    const role = parseRole(row.role, `${caseId}.role`);
    const controlOrdinal = row.controlOrdinal === null
      ? null
      : safeInteger(row.controlOrdinal, `${caseId}.controlOrdinal`, 1);
    if ((role === "selected") !== (controlOrdinal === null)) {
      throw new Error(`Attribution control ordinal mismatch for ${caseId}`);
    }
    cases[caseId] = {
      pairId: nonemptyString(row.pairId, `${caseId}.pairId`),
      choiceEventId: nonemptyString(row.choiceEventId, `${caseId}.choiceEventId`),
      role,
      controlOrdinal,
      chronologySplit: parseSplit(row.chronologySplit, `${caseId}.chronologySplit`),
      causalCutoffBlock: safeInteger(causal.cutoffBlock, `${caseId}.causalFeatures.cutoffBlock`, 1),
    };
  }
  if (Object.keys(cases).length === 0) throw new Error("Attribution sidecar cases must be non-empty");
  return { generatedAt, cases };
}

function parseExitPlanManifest(value: unknown): ParsedExitPlanManifest {
  const root = record(value, "selector exit plan");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) {
    throw new Error("Selector exit plan schema mismatch");
  }
  const generatedAt = safeInteger(root.generatedAt, "selectorExitPlan.generatedAt", 1);
  if (!Array.isArray(root.cases) || root.cases.length === 0) {
    throw new Error("Selector exit plan cases must be a non-empty array");
  }
  const cases = root.cases.map((value, index): ParsedExitPlanCase => {
    const field = `selectorExitPlan.cases[${index}]`;
    const row = record(value, field);
    const ammVersion = row.ammVersion;
    if (ammVersion !== "v2" && ammVersion !== "v3") throw new Error(`${field}.ammVersion is invalid`);
    if (row.feeTier !== null
      || row.tokenAmountRawSource !== "entry_replay_result.tokenReceivedRaw"
      || row.executabilityStatus !== "unresolved_until_entry_and_exit_exact_replay") {
      throw new Error(`${field} is not a frozen matched-replay exit-plan case`);
    }
    const entryBlockNumber = safeInteger(row.entryBlockNumber, `${field}.entryBlockNumber`, 1);
    const exitBlockNumber = safeInteger(row.exitBlockNumber, `${field}.exitBlockNumber`, entryBlockNumber + 1);
    const horizonKey = nonemptyString(row.horizonKey, `${field}.horizonKey`);
    if (!HORIZON_KEY.test(horizonKey)) throw new Error(`${field}.horizonKey is invalid`);
    return {
      caseId: nonemptyString(row.caseId, `${field}.caseId`),
      entryCaseId: nonemptyString(row.entryCaseId, `${field}.entryCaseId`),
      pairId: nonemptyString(row.pairId, `${field}.pairId`),
      role: parseRole(row.role, `${field}.role`),
      chronologySplit: parseSplit(row.chronologySplit, `${field}.chronologySplit`),
      ammVersion,
      entryBlockNumber,
      exitBlockNumber,
      poolAddress: address(row.poolAddress, `${field}.poolAddress`),
      tokenAddress: address(row.tokenAddress, `${field}.tokenAddress`),
      quoteAddress: address(row.quoteAddress, `${field}.quoteAddress`),
      horizonKey,
    };
  });
  return { generatedAt, cases };
}

function parseRole(value: unknown, field: string): SearcherRole {
  if (value !== "selected" && value !== "skipped_control") throw new Error(`${field} is invalid`);
  return value;
}

function parseSplit(value: unknown, field: string): ChronologySplit {
  if (value !== "development" && value !== "evaluation") throw new Error(`${field} is invalid`);
  return value;
}

function address(value: unknown, field: string): Address {
  if (typeof value !== "string") throw new Error(`${field} must be an address`);
  try { return getAddress(value); } catch { throw new Error(`${field} must be an address`); }
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
  return value;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${field} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function readJson(path: string, label: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`); }
}

function assertDistinctPaths(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) {
    if (sources.some((source) => pathsReferToSameFile(output, source))) {
      throw new Error("Searcher oracle exit output may not overwrite a source artifact");
    }
  }
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(left);
  const rightStat = statSync(right);
  return (leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino)
    || realpathSync(left) === realpathSync(right);
}

export function main(): void {
  const entryManifestPath = process.argv[2]
    ?? "data/oracle/searcher-replay-pilot-entry-v1.json";
  const entryReportPath = process.argv[3]
    ?? "data/oracle/searcher-replay-pilot-entry-report-v1.json";
  const attributionSidecarPath = process.argv[4]
    ?? "data/oracle/searcher-replay-pilot-attribution-v1.json";
  const selectorExitPlanPath = process.argv[5]
    ?? "data/research/searcher-replay-exit-plan-v1.json";
  const exitManifestOutputPath = process.argv[6]
    ?? "data/oracle/searcher-replay-pilot-exits-v1.json";
  const allowPartialEntryPairs = optionalBooleanEnv(
    process.env.SEARCHER_REPLAY_ALLOW_PARTIAL_ENTRY_PAIRS,
    "SEARCHER_REPLAY_ALLOW_PARTIAL_ENTRY_PAIRS",
  );
  const entryBlockOffset = process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET === undefined
    ? undefined
    : safeInteger(Number(process.env.SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET), "SEARCHER_REPLAY_ENTRY_BLOCK_OFFSET", 0);
  const built = buildSearcherOracleExits({
    entryManifestPath,
    entryReportPath,
    attributionSidecarPath,
    selectorExitPlanPath,
    exitManifestOutputPath,
    ...(allowPartialEntryPairs === undefined ? {} : { allowPartialEntryPairs }),
    ...(entryBlockOffset === undefined ? {} : { entryBlockOffset }),
  });
  console.log(JSON.stringify({
    exitManifestOutputPath: resolve(exitManifestOutputPath),
    ...built.summary,
  }, null, 2));
}

function optionalBooleanEnv(raw: string | undefined, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${field} must be true or false`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
