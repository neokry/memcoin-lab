import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface EvidenceFile {
  readonly role: string;
  readonly path: string;
  readonly sha256: string;
}

interface ExpectedEvaluation {
  readonly verdict: string;
  readonly selectedPairs: number;
  readonly resolvedSignals: number;
  readonly fixedNotionalCapitalReturnBps: number;
  readonly exactWethCapitalReturnBps: number;
  readonly bootstrap95FixedNotionalReturnBps: readonly number[];
  readonly bootstrapProbabilityPositiveBps: number;
  readonly chronologicalSegmentReturnBps: readonly number[];
  readonly leaveBestFiveOutReturnBps: number;
  readonly maximumPeakToTroughDrawdownBps: number;
  readonly productionProfitabilityProven: false;
}

interface EvidenceManifest {
  readonly schemaVersion: 1;
  readonly chainId: 4663;
  readonly files: readonly EvidenceFile[];
  readonly expectedEvaluation: ExpectedEvaluation;
}

interface HeldoutEvaluation {
  readonly productionProfitabilityProven: boolean;
  readonly verdict: string;
  readonly missingness: {
    readonly selectedPairs: number;
    readonly resolvedSignals: number;
  };
  readonly signal: {
    readonly fixedNotionalCapitalReturnBps: number;
    readonly exactWethCapitalReturnBps: number;
    readonly bootstrap95FixedNotionalReturnBps: readonly number[];
    readonly bootstrapProbabilityPositiveBps: number;
    readonly chronologicalSegmentReturnBps: readonly number[];
    readonly leaveBestFiveOutReturnBps: number;
    readonly bankroll: { readonly maximumPeakToTroughDrawdownBps: number };
  };
}

export interface DirectionalEvidenceVerification {
  readonly verified: true;
  readonly filesVerified: number;
  readonly verdict: string;
  readonly selectedPairs: number;
  readonly resolvedSignals: number;
  readonly fixedNotionalCapitalReturnBps: number;
  readonly bootstrapProbabilityPositiveBps: number;
  readonly productionProfitabilityProven: false;
}

const SHA256 = /^[0-9a-f]{64}$/u;

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function sameNumbers(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertExpectedEvaluation(actual: HeldoutEvaluation, expected: ExpectedEvaluation): void {
  const mismatches = [
    actual.verdict !== expected.verdict && "verdict",
    actual.missingness.selectedPairs !== expected.selectedPairs && "selectedPairs",
    actual.missingness.resolvedSignals !== expected.resolvedSignals && "resolvedSignals",
    actual.signal.fixedNotionalCapitalReturnBps !== expected.fixedNotionalCapitalReturnBps && "fixedNotionalCapitalReturnBps",
    actual.signal.exactWethCapitalReturnBps !== expected.exactWethCapitalReturnBps && "exactWethCapitalReturnBps",
    !sameNumbers(actual.signal.bootstrap95FixedNotionalReturnBps, expected.bootstrap95FixedNotionalReturnBps) && "bootstrap95FixedNotionalReturnBps",
    actual.signal.bootstrapProbabilityPositiveBps !== expected.bootstrapProbabilityPositiveBps && "bootstrapProbabilityPositiveBps",
    !sameNumbers(actual.signal.chronologicalSegmentReturnBps, expected.chronologicalSegmentReturnBps) && "chronologicalSegmentReturnBps",
    actual.signal.leaveBestFiveOutReturnBps !== expected.leaveBestFiveOutReturnBps && "leaveBestFiveOutReturnBps",
    actual.signal.bankroll.maximumPeakToTroughDrawdownBps !== expected.maximumPeakToTroughDrawdownBps && "maximumPeakToTroughDrawdownBps",
    actual.productionProfitabilityProven !== expected.productionProfitabilityProven && "productionProfitabilityProven",
  ].filter((value): value is string => typeof value === "string");
  if (mismatches.length > 0) throw new Error(`Held-out evaluation mismatch: ${mismatches.join(", ")}`);
}

export function verifyDirectionalEvidence(
  manifestPath = "config/directional-regime-evidence-v1.json",
  rootPath = ".",
): DirectionalEvidenceVerification {
  const root = resolve(rootPath);
  const manifest = parseJson<EvidenceManifest>(resolve(root, manifestPath));
  if (manifest.schemaVersion !== 1 || manifest.chainId !== 4663 || !Array.isArray(manifest.files)) {
    throw new Error("Invalid directional evidence manifest");
  }
  const roles = new Set<string>();
  for (const file of manifest.files) {
    if (typeof file.role !== "string" || file.role.length === 0 || roles.has(file.role)) {
      throw new Error(`Invalid or duplicate evidence role: ${String(file.role)}`);
    }
    if (typeof file.path !== "string" || file.path.length === 0 || !SHA256.test(file.sha256)) {
      throw new Error(`Invalid evidence file declaration: ${file.role}`);
    }
    roles.add(file.role);
    const actual = digest(resolve(root, file.path));
    if (actual !== file.sha256) throw new Error(`Evidence hash mismatch for ${file.role}: ${file.path}`);
  }

  const evaluationFile = manifest.files.find((file) => file.role === "heldout_evaluation");
  if (evaluationFile === undefined) throw new Error("Evidence manifest is missing heldout_evaluation");
  const evaluation = parseJson<HeldoutEvaluation>(resolve(root, evaluationFile.path));
  assertExpectedEvaluation(evaluation, manifest.expectedEvaluation);
  return {
    verified: true,
    filesVerified: manifest.files.length,
    verdict: evaluation.verdict,
    selectedPairs: evaluation.missingness.selectedPairs,
    resolvedSignals: evaluation.missingness.resolvedSignals,
    fixedNotionalCapitalReturnBps: evaluation.signal.fixedNotionalCapitalReturnBps,
    bootstrapProbabilityPositiveBps: evaluation.signal.bootstrapProbabilityPositiveBps,
    productionProfitabilityProven: false,
  };
}

async function main(): Promise<void> {
  const manifestPath = process.argv[2] ?? "config/directional-regime-evidence-v1.json";
  const rootPath = process.argv[3] ?? ".";
  console.log(JSON.stringify(verifyDirectionalEvidence(manifestPath, rootPath), null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
