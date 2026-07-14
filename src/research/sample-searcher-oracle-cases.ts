import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddress } from "viem";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { parseOracleManifest, type OracleCase, type OracleManifest } from "../oracle/types.js";
import type {
  SearcherOracleAttributionSidecar,
  SearcherOracleCaseAttribution,
} from "./build-searcher-oracle-cases.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/u;

export type SearcherOracleRole = "selected" | "skipped_control";
export type SearcherOracleChronologySplit = "development" | "evaluation";

export interface SearcherOracleRoleEligibility {
  readonly selected?: readonly string[];
  readonly skipped_control?: readonly string[];
}

export interface SampleSearcherOracleCasesInput {
  readonly oracleManifestPath: string;
  readonly attributionSidecarPath: string;
  readonly maximumPairs: number;
  readonly seed: string;
  readonly chronologySplit?: SearcherOracleChronologySplit;
  readonly maximumChainlinkAgeSeconds?: number;
  readonly eligiblePairIds?: readonly string[];
  readonly eligibleCaseIdsByRole?: SearcherOracleRoleEligibility;
  readonly oracleManifestOutputPath?: string;
  readonly attributionSidecarOutputPath?: string;
  readonly reportOutputPath?: string;
}

export interface SampledSearcherOracleAttributionSidecar
  extends SearcherOracleAttributionSidecar {
  readonly samplingSource: {
    readonly oracleManifestPath: string;
    readonly oracleManifestSha256: string;
    readonly attributionSidecarPath: string;
    readonly attributionSidecarSha256: string;
  };
  readonly sampling: {
    readonly unit: "complete_selected_control_pair";
    readonly score: "sha256_seed_nul_pair_id";
    readonly seed: string;
    readonly chronologySplit: SearcherOracleChronologySplit;
    readonly maximumChainlinkAgeSeconds: number;
    readonly maximumPairs: number;
  };
}

export interface SearcherOraclePilotSampleReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly source: {
    readonly oracleManifestPath: string;
    readonly oracleManifestSha256: string;
    readonly attributionSidecarPath: string;
    readonly attributionSidecarSha256: string;
  };
  readonly configuration: {
    readonly seed: string;
    readonly chronologySplit: SearcherOracleChronologySplit;
    readonly maximumChainlinkAgeSeconds: number;
    readonly maximumPairs: number;
    readonly eligiblePairIds: readonly string[] | null;
    readonly eligibleCaseIdsByRole: {
      readonly selected: readonly string[] | null;
      readonly skipped_control: readonly string[] | null;
    };
  };
  readonly counts: {
    readonly sourcePairs: number;
    readonly sourceCases: number;
    readonly eligiblePairs: number;
    readonly eligibleCases: number;
    readonly sampledPairs: number;
    readonly sampledCases: number;
    readonly sampledSelectedCases: number;
    readonly sampledControlCases: number;
    readonly excludedPairs: {
      readonly chronologySplit: number;
      readonly chainlinkPriceAge: number;
      readonly pairEligibility: number;
      readonly roleEligibility: number;
      readonly sampleLimit: number;
    };
  };
  readonly sampledPairs: readonly {
    readonly pairId: string;
    readonly samplingScore: string;
    readonly selectedCases: number;
    readonly controlCases: number;
  }[];
  readonly methodology: "outcome_free_complete_pair_sha256_pilot_sampling";
}

export interface SampledSearcherOracleCases {
  readonly oracleManifest: OracleManifest;
  readonly attributionSidecar: SampledSearcherOracleAttributionSidecar;
  readonly report: SearcherOraclePilotSampleReport;
}

interface ValidatedPair {
  readonly pairId: string;
  readonly cases: readonly OracleCase[];
  readonly attributions: readonly SearcherOracleCaseAttribution[];
  readonly split: SearcherOracleChronologySplit;
}

export function sampleSearcherOracleCases(
  input: SampleSearcherOracleCasesInput,
): SampledSearcherOracleCases {
  const oracleManifestPath = resolve(input.oracleManifestPath);
  const attributionSidecarPath = resolve(input.attributionSidecarPath);
  const sourcePaths = [oracleManifestPath, attributionSidecarPath];
  const outputPaths = [
    input.oracleManifestOutputPath,
    input.attributionSidecarOutputPath,
    input.reportOutputPath,
  ].filter((value): value is string => value !== undefined).map((value) => resolve(value));
  assertDistinctPaths(sourcePaths, outputPaths);

  const maximumPairs = safeInteger(input.maximumPairs, "maximumPairs", 1);
  const maximumChainlinkAgeSeconds = safeInteger(
    input.maximumChainlinkAgeSeconds ?? 21_600,
    "maximumChainlinkAgeSeconds",
    0,
  );
  const chronologySplit = input.chronologySplit ?? "evaluation";
  if (chronologySplit !== "development" && chronologySplit !== "evaluation") {
    throw new TypeError("chronologySplit must be development or evaluation");
  }
  if (typeof input.seed !== "string" || input.seed.length === 0) {
    throw new TypeError("seed must be a non-empty string");
  }

  const sourceIdentities = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const oracleSource = readFrozenJson(oracleManifestPath, "oracle manifest");
  const sidecarSource = readFrozenJson(attributionSidecarPath, "searcher oracle attribution sidecar");
  const oracleManifest = parseOracleManifest(oracleSource.value);
  const sidecar = parseAttributionSidecar(sidecarSource.value);
  if (oracleManifest.generatedAt !== sidecar.generatedAt) {
    throw new Error("Oracle manifest and attribution sidecar generatedAt mismatch");
  }

  const pairs = validateAndGroupPairs(oracleManifest, sidecar);
  const eligiblePairIds = parseEligibilitySet(input.eligiblePairIds, "eligiblePairIds", pairs.keys());
  const caseRoles = new Map<string, SearcherOracleRole>();
  for (const pair of pairs.values()) {
    pair.cases.forEach((candidate, index) => caseRoles.set(candidate.caseId, pair.attributions[index]!.role));
  }
  const eligibleCasesByRole = {
    selected: parseRoleEligibility(input.eligibleCaseIdsByRole?.selected, "selected", caseRoles),
    skipped_control: parseRoleEligibility(
      input.eligibleCaseIdsByRole?.skipped_control,
      "skipped_control",
      caseRoles,
    ),
  };

  const excluded = {
    chronologySplit: 0,
    chainlinkPriceAge: 0,
    pairEligibility: 0,
    roleEligibility: 0,
    sampleLimit: 0,
  };
  const eligible: ValidatedPair[] = [];
  for (const pair of pairs.values()) {
    if (pair.split !== chronologySplit) {
      excluded.chronologySplit += 1;
      continue;
    }
    if (pair.attributions.some((row) => row.pricingProvenance.chainlinkAgeSeconds > maximumChainlinkAgeSeconds)) {
      excluded.chainlinkPriceAge += 1;
      continue;
    }
    if (eligiblePairIds !== null && !eligiblePairIds.has(pair.pairId)) {
      excluded.pairEligibility += 1;
      continue;
    }
    if (pair.attributions.some((row, index) => {
      const roleSet = eligibleCasesByRole[row.role];
      return roleSet !== null && !roleSet.has(pair.cases[index]!.caseId);
    })) {
      excluded.roleEligibility += 1;
      continue;
    }
    eligible.push(pair);
  }
  if (eligible.length === 0) throw new Error("No complete oracle pairs satisfy the pilot filters");

  const ranked = eligible.map((pair) => ({
    pair,
    score: createHash("sha256").update(input.seed).update("\0").update(pair.pairId).digest("hex"),
  })).sort((left, right) => left.score.localeCompare(right.score)
    || left.pair.pairId.localeCompare(right.pair.pairId));
  const sampled = ranked.slice(0, maximumPairs);
  excluded.sampleLimit = ranked.length - sampled.length;
  const sampledPairIds = new Set(sampled.map((candidate) => candidate.pair.pairId));
  const sampledCases = oracleManifest.cases.filter((candidate) => {
    const attribution = sidecar.cases[candidate.caseId]!;
    return sampledPairIds.has(attribution.pairId);
  });
  const subsetManifest = parseOracleManifest({
    ...oracleManifest,
    cases: sampledCases,
  });
  const subsetAttributions: Record<string, SearcherOracleCaseAttribution> = {};
  for (const candidate of sampledCases) subsetAttributions[candidate.caseId] = sidecar.cases[candidate.caseId]!;

  const source = {
    oracleManifestPath,
    oracleManifestSha256: oracleSource.sha256,
    attributionSidecarPath,
    attributionSidecarSha256: sidecarSource.sha256,
  };
  const attributionSidecar: SampledSearcherOracleAttributionSidecar = {
    ...sidecar,
    samplingSource: source,
    sampling: {
      unit: "complete_selected_control_pair",
      score: "sha256_seed_nul_pair_id",
      seed: input.seed,
      chronologySplit,
      maximumChainlinkAgeSeconds,
      maximumPairs,
    },
    cases: subsetAttributions,
  };
  const sampledSelectedCases = sampled.reduce((sum, candidate) => sum
    + candidate.pair.attributions.filter((row) => row.role === "selected").length, 0);
  const sampledControlCases = sampledCases.length - sampledSelectedCases;
  const report: SearcherOraclePilotSampleReport = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: oracleManifest.generatedAt,
    source,
    configuration: {
      seed: input.seed,
      chronologySplit,
      maximumChainlinkAgeSeconds,
      maximumPairs,
      eligiblePairIds: eligiblePairIds === null ? null : [...eligiblePairIds].sort(),
      eligibleCaseIdsByRole: {
        selected: eligibleCasesByRole.selected === null ? null : [...eligibleCasesByRole.selected].sort(),
        skipped_control: eligibleCasesByRole.skipped_control === null
          ? null : [...eligibleCasesByRole.skipped_control].sort(),
      },
    },
    counts: {
      sourcePairs: pairs.size,
      sourceCases: oracleManifest.cases.length,
      eligiblePairs: eligible.length,
      eligibleCases: eligible.reduce((sum, pair) => sum + pair.cases.length, 0),
      sampledPairs: sampled.length,
      sampledCases: sampledCases.length,
      sampledSelectedCases,
      sampledControlCases,
      excludedPairs: excluded,
    },
    sampledPairs: sampled.map(({ pair, score }) => ({
      pairId: pair.pairId,
      samplingScore: score,
      selectedCases: 1,
      controlCases: pair.cases.length - 1,
    })),
    methodology: "outcome_free_complete_pair_sha256_pilot_sampling",
  };

  for (const path of sourcePaths) {
    if (statIdentity(path) !== sourceIdentities.get(path)) {
      throw new Error(`Source artifact changed while sampling searcher oracle cases: ${path}`);
    }
  }
  if (input.oracleManifestOutputPath !== undefined) {
    writeJsonAtomic(resolve(input.oracleManifestOutputPath), subsetManifest);
  }
  if (input.attributionSidecarOutputPath !== undefined) {
    writeJsonAtomic(resolve(input.attributionSidecarOutputPath), attributionSidecar);
  }
  if (input.reportOutputPath !== undefined) writeJsonAtomic(resolve(input.reportOutputPath), report);
  return { oracleManifest: subsetManifest, attributionSidecar, report };
}

function validateAndGroupPairs(
  manifest: OracleManifest,
  sidecar: SearcherOracleAttributionSidecar,
): ReadonlyMap<string, ValidatedPair> {
  const manifestIds = new Set(manifest.cases.map((candidate) => candidate.caseId));
  const attributionIds = Object.keys(sidecar.cases);
  if (manifestIds.size !== manifest.cases.length || attributionIds.length !== manifestIds.size
    || attributionIds.some((caseId) => !manifestIds.has(caseId))) {
    throw new Error("Oracle manifest and attribution sidecar must have identical case sets");
  }
  const grouped = new Map<string, { cases: OracleCase[]; attributions: SearcherOracleCaseAttribution[] }>();
  for (const candidate of manifest.cases) {
    const attribution = sidecar.cases[candidate.caseId];
    if (attribution === undefined) throw new Error("Oracle manifest and attribution sidecar must have identical case sets");
    const selectionAge = candidate.selection?.chainlinkAgeSeconds;
    if (!Number.isSafeInteger(selectionAge) || (selectionAge ?? -1) < 0
      || selectionAge !== attribution.pricingProvenance.chainlinkAgeSeconds) {
      throw new Error(`Chainlink pricing attribution mismatch for ${candidate.caseId}`);
    }
    const pair = grouped.get(attribution.pairId) ?? { cases: [], attributions: [] };
    pair.cases.push(candidate);
    pair.attributions.push(attribution);
    grouped.set(attribution.pairId, pair);
  }
  const validated = new Map<string, ValidatedPair>();
  for (const [pairId, pair] of grouped) {
    const selected = pair.attributions.filter((candidate) => candidate.role === "selected");
    const controls = pair.attributions.filter((candidate) => candidate.role === "skipped_control");
    const ordinals = new Set(controls.map((candidate) => candidate.controlOrdinal));
    const first = pair.attributions[0]!;
    if (selected.length !== 1 || controls.length < 1 || ordinals.size !== controls.length
      || controls.some((candidate) => candidate.controlOrdinal === null)
      || selected[0]!.controlOrdinal !== null) {
      throw new Error(`Oracle pair ${pairId} must contain one selected case and complete unique controls`);
    }
    if (pair.attributions.some((candidate) => candidate.chronologySplit !== first.chronologySplit
      || candidate.choiceEventId !== first.choiceEventId
      || candidate.actor.address.toLowerCase() !== first.actor.address.toLowerCase()
      || candidate.actor.transactionHash.toLowerCase() !== first.actor.transactionHash.toLowerCase()
      || candidate.actor.transactionIndex !== first.actor.transactionIndex)) {
      throw new Error(`Oracle pair ${pairId} has inconsistent pair attribution`);
    }
    validated.set(pairId, {
      pairId,
      cases: pair.cases,
      attributions: pair.attributions,
      split: first.chronologySplit,
    });
  }
  return validated;
}

function parseAttributionSidecar(value: unknown): SearcherOracleAttributionSidecar {
  const root = record(value, "attribution sidecar");
  if (root.schemaVersion !== 1 || root.chainId !== CHAIN_ID) throw new Error("Attribution sidecar schema mismatch");
  safeInteger(root.generatedAt, "attributionSidecar.generatedAt", 1);
  const source = record(root.source, "attributionSidecar.source");
  for (const field of [
    "baseManifestSha256", "enrichedManifestSha256", "sizedManifestSha256",
    "poolRegistrySha256", "blockTimesDatabaseSha256", "pricingDatabaseSha256",
  ]) {
    if (typeof source[field] !== "string" || !SHA256.test(source[field])) {
      throw new TypeError(`attributionSidecar.source.${field} must be a lowercase SHA-256 digest`);
    }
  }
  const rawCases = record(root.cases, "attributionSidecar.cases");
  const cases: Record<string, SearcherOracleCaseAttribution> = {};
  for (const [caseId, raw] of Object.entries(rawCases)) {
    if (caseId.trim().length === 0) throw new TypeError("Attribution caseId must be non-empty");
    const row = record(raw, `attributionSidecar.cases.${caseId}`);
    const actor = record(row.actor, `${caseId}.actor`);
    const pricing = record(row.pricingProvenance, `${caseId}.pricingProvenance`);
    const role = roleValue(row.role, `${caseId}.role`);
    if (typeof row.pairId !== "string" || row.pairId.trim().length === 0
      || typeof row.choiceEventId !== "string" || row.choiceEventId.trim().length === 0) {
      throw new TypeError(`Invalid pair identity for attribution case ${caseId}`);
    }
    try { getAddress(actor.address as string); } catch { throw new TypeError(`${caseId}.actor.address is invalid`); }
    if (typeof actor.transactionHash !== "string" || !TRANSACTION_HASH.test(actor.transactionHash)) {
      throw new TypeError(`${caseId}.actor.transactionHash is invalid`);
    }
    safeInteger(actor.transactionIndex, `${caseId}.actor.transactionIndex`, 0);
    if ((role === "selected" && row.controlOrdinal !== null)
      || (role === "skipped_control" && (!Number.isSafeInteger(row.controlOrdinal) || (row.controlOrdinal as number) <= 0))) {
      throw new TypeError(`Invalid control ordinal for attribution case ${caseId}`);
    }
    if (row.chronologySplit !== "development" && row.chronologySplit !== "evaluation") {
      throw new TypeError(`Invalid chronology split for attribution case ${caseId}`);
    }
    safeInteger(pricing.chainlinkAgeSeconds, `${caseId}.pricingProvenance.chainlinkAgeSeconds`, 0);
    record(row.causalFeatures, `${caseId}.causalFeatures`);
    record(row.registryMetadata, `${caseId}.registryMetadata`);
    cases[caseId] = raw as SearcherOracleCaseAttribution;
  }
  if (Object.keys(cases).length === 0) throw new TypeError("Attribution sidecar cases must be non-empty");
  return { ...(value as SearcherOracleAttributionSidecar), cases };
}

function parseEligibilitySet(
  values: readonly string[] | undefined,
  field: string,
  knownValues: Iterable<string>,
): ReadonlySet<string> | null {
  if (values === undefined) return null;
  if (!Array.isArray(values)) throw new TypeError(`${field} must be an array`);
  const known = new Set(knownValues);
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || !known.has(value)) {
      throw new Error(`${field} contains an unknown or invalid identifier`);
    }
    if (result.has(value)) throw new Error(`${field} contains a duplicate identifier`);
    result.add(value);
  }
  return result;
}

function parseRoleEligibility(
  values: readonly string[] | undefined,
  role: SearcherOracleRole,
  knownRoles: ReadonlyMap<string, SearcherOracleRole>,
): ReadonlySet<string> | null {
  if (values === undefined) return null;
  const parsed = parseEligibilitySet(values, `eligibleCaseIdsByRole.${role}`, knownRoles.keys());
  for (const caseId of parsed!) {
    if (knownRoles.get(caseId) !== role) throw new Error(`Eligibility role mismatch for case ${caseId}`);
  }
  return parsed;
}

function roleValue(value: unknown, field: string): SearcherOracleRole {
  if (value !== "selected" && value !== "skipped_control") throw new TypeError(`${field} is invalid`);
  return value;
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function safeInteger(value: unknown, field: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new TypeError(`${field} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function readFrozenJson(path: string, label: string): { readonly value: unknown; readonly sha256: string } {
  const bytes = readFileSync(path);
  try {
    return {
      value: JSON.parse(bytes.toString("utf8")) as unknown,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`);
  }
}

function assertDistinctPaths(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) {
    if (sources.some((source) => pathsReferToSameFile(output, source))) {
      throw new Error("Pilot sampler output may not overwrite a source artifact");
    }
  }
  for (let index = 0; index < outputs.length; index += 1) {
    for (let other = index + 1; other < outputs.length; other += 1) {
      if (pathsReferToSameFile(outputs[index]!, outputs[other]!)) {
        throw new Error("Pilot sampler outputs must be distinct");
      }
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
  const oracleManifestPath = process.argv[2] ?? "data/oracle/searcher-replay-entry-usd25-v1.json";
  const attributionSidecarPath = process.argv[3] ?? "data/oracle/searcher-replay-attribution-v1.json";
  const maximumPairs = Number(process.argv[4] ?? "50");
  const seed = process.argv[5] ?? "searcher-oracle-pilot-v1";
  const oracleManifestOutputPath = process.argv[6] ?? "data/oracle/searcher-replay-pilot-entry-v1.json";
  const attributionSidecarOutputPath = process.argv[7] ?? "data/oracle/searcher-replay-pilot-attribution-v1.json";
  const reportOutputPath = process.argv[8] ?? "data/oracle/searcher-replay-pilot-sample-v1.json";
  const chronologySplit = (process.env.SEARCHER_PILOT_SPLIT ?? "evaluation") as SearcherOracleChronologySplit;
  const maximumChainlinkAgeSeconds = Number(process.env.SEARCHER_PILOT_MAX_PRICE_AGE_SECONDS ?? "21600");
  const result = sampleSearcherOracleCases({
    oracleManifestPath,
    attributionSidecarPath,
    maximumPairs,
    seed,
    chronologySplit,
    maximumChainlinkAgeSeconds,
    oracleManifestOutputPath,
    attributionSidecarOutputPath,
    reportOutputPath,
  });
  console.log(JSON.stringify({
    oracleManifestOutputPath: resolve(oracleManifestOutputPath),
    sampledPairs: result.report.counts.sampledPairs,
    sampledCases: result.report.counts.sampledCases,
    excludedPairs: result.report.counts.excludedPairs,
  }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
