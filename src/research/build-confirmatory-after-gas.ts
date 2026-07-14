import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeJsonAtomic } from "../history/event-io.js";
import { applyGasCosts, type GasAdjustedReport } from "../oracle/apply-gas-costs.js";
import { buildCohortUsdReport } from "../oracle/build-cohort-results.js";
import { manifestCasesSha256 } from "../oracle/checkpoint.js";
import type { BlockFeeIndex } from "../oracle/index-block-fees.js";
import {
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleExitReport,
  type OracleReport,
} from "../oracle/types.js";
import { ChainlinkPriceStore } from "../pricing/store.js";
import { verifyConfirmatoryFreeze, type VerifiedConfirmatoryFreeze } from "./confirmatory-freeze.js";
import { assertConfirmatoryEvidenceReady } from "./confirmatory-timing.js";

export function buildConfirmatoryAfterGas(input: {
  readonly freeze: VerifiedConfirmatoryFreeze;
  readonly entryManifestValue: unknown;
  readonly entryReportValue: unknown;
  readonly exitManifestValue: unknown;
  readonly exitReportValue: unknown;
  readonly blockFeesValue: unknown;
  readonly priceStore: ChainlinkPriceStore;
}): GasAdjustedReport {
  const entries = parseOracleManifest(input.entryManifestValue, { allowEmpty: true });
  const exits = parseOracleExitManifest(input.exitManifestValue, { allowEmpty: true });
  const entryReport = input.entryReportValue as OracleReport;
  const exitReport = input.exitReportValue as OracleExitReport;
  assertCompleteReport(entries.cases, entryReport, "Entry");
  assertCompleteReport(exits.cases, exitReport, "Exit");
  const blockFees = parseExactBlockFees(input.blockFeesValue, [
    ...entryReport.results.map((result) => result.input.blockNumber),
    ...exitReport.results.map((result) => result.input.exitBlockNumber),
  ]);
  if (input.freeze.protocol.maxOraclePriceAgeMs % 1_000 !== 0) {
    throw new Error("Frozen oracle price age must be an exact number of seconds");
  }
  const cohort = buildCohortUsdReport({
    entryManifest: entries,
    entryReport,
    exitManifest: exits,
    exitReport,
    priceStore: input.priceStore,
    maximumPriceAgeSeconds: input.freeze.protocol.maxOraclePriceAgeMs / 1_000,
    horizons: [{ key: "confirmatory", delayMs: input.freeze.protocol.horizonMs }],
  });
  return applyGasCosts({
    cohort,
    entryReport,
    exitReport,
    blockFees,
    effectiveGasPriceMultiplierBps: input.freeze.protocol.gasMultiplierBps,
  });
}

export async function runBuildConfirmatoryAfterGasCli(args: readonly string[]): Promise<void> {
  if (args.length !== 8) {
    throw new Error(
      "Usage: build-confirmatory-after-gas <freeze.json> <entry-manifest.json> <entry-report.json> " +
      "<exit-manifest.json> <exit-report.json> <pricing.sqlite> <block-fees.json> <after-gas.json>",
    );
  }
  const paths = args.map((value) => resolve(value));
  if (new Set(paths).size !== paths.length) throw new Error("After-gas input and output paths must be distinct");
  const freeze = await verifyConfirmatoryFreeze(paths[0]!);
  assertConfirmatoryEvidenceReady(freeze);
  rejectFrozenOutput(paths[7]!, paths[0]!, freeze);
  const priceStore = new ChainlinkPriceStore(paths[5]!);
  let report: GasAdjustedReport;
  try {
    report = buildConfirmatoryAfterGas({
      freeze,
      entryManifestValue: readJson(paths[1]!),
      entryReportValue: readJson(paths[2]!),
      exitManifestValue: readJson(paths[3]!),
      exitReportValue: readJson(paths[4]!),
      priceStore,
      blockFeesValue: readJson(paths[6]!),
    });
  } finally {
    priceStore.close();
  }
  writeJsonAtomic(paths[7]!, report);
  process.stdout.write(`${JSON.stringify({
    protocolSha256: freeze.protocolSha256,
    outputPath: paths[7],
    outcomes: report.outcomes.length,
    summary: report.summaries.all,
  })}\n`);
}

function assertCompleteReport(
  cases: readonly { readonly caseId: string }[],
  report: OracleReport | OracleExitReport,
  field: string,
): void {
  if (report === null || typeof report !== "object" || !Array.isArray(report.results)) {
    throw new TypeError(`${field} report is invalid`);
  }
  if (report.sourceManifestSha256 !== manifestCasesSha256(cases)) throw new Error(`${field} report digest mismatch`);
  if (report.results.length !== cases.length) throw new Error(`${field} report is incomplete`);
  const expected = new Map(cases.map((candidate) => [candidate.caseId, candidate]));
  const seen = new Set<string>();
  for (const result of report.results) {
    const caseId = result.input?.caseId;
    if (typeof caseId !== "string" || !expected.has(caseId) || seen.has(caseId)) {
      throw new Error(`${field} report case coverage mismatch`);
    }
    seen.add(caseId);
  }
}

function parseExactBlockFees(value: unknown, requiredBlocks: readonly number[]): BlockFeeIndex {
  const root = value as Partial<BlockFeeIndex>;
  if (root === null || typeof root !== "object" || root.schemaVersion !== 1 || !Array.isArray(root.blocks)) {
    throw new TypeError("Block fee index is invalid");
  }
  const actual = new Map<number, string>();
  for (const [index, sample] of root.blocks.entries()) {
    if (!Number.isSafeInteger(sample.blockNumber) || sample.blockNumber < 0 ||
        typeof sample.baseFeePerGasWei !== "string" || !/^\d+$/u.test(sample.baseFeePerGasWei)) {
      throw new TypeError(`Block fee sample ${index} is invalid`);
    }
    if (actual.has(sample.blockNumber)) throw new Error(`Duplicate block fee ${sample.blockNumber}`);
    actual.set(sample.blockNumber, sample.baseFeePerGasWei);
  }
  const expected = [...new Set(requiredBlocks)].sort((left, right) => left - right);
  const found = [...actual.keys()].sort((left, right) => left - right);
  if (expected.length !== found.length || expected.some((block, index) => block !== found[index])) {
    throw new Error("Block fee index does not exactly cover replay blocks");
  }
  return value as BlockFeeIndex;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function rejectFrozenOutput(path: string, manifestPath: string, freeze: VerifiedConfirmatoryFreeze): void {
  const protectedPaths = new Set([
    manifestPath,
    ...freeze.protocol.artifacts.map((artifact) => resolve(dirname(manifestPath), artifact.path)),
  ]);
  if (protectedPaths.has(path)) throw new Error("After-gas output may not overwrite a frozen artifact");
}

if (process.argv[1]?.endsWith("/research/build-confirmatory-after-gas.js")) {
  await runBuildConfirmatoryAfterGasCli(process.argv.slice(2));
}
