import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { loadOracleCheckpoint, manifestCasesSha256 } from "../oracle/checkpoint.js";
import type { BlockFeeIndex } from "../oracle/index-block-fees.js";
import {
  ORACLE_EXIT_STATUSES,
  ORACLE_STATUSES,
  parseOracleExitManifest,
  parseOracleManifest,
  type OracleCase,
  type OracleCaseResult,
  type OracleExitCase,
  type OracleExitResult,
  type OracleTransactionResult,
} from "../oracle/types.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const GAS_MULTIPLIER_BPS = 20_000;
const BOOTSTRAP_ITERATIONS = 10_000;
const MAXIMUM_ROUND_TRIP_LOSS_BPS = 300;
const ENTRY_GAS_STAGES = new Set(["approve_quote", "buy"]);
const EXIT_GAS_STAGES = new Set(["approve_token", "sell"]);
const MARKET_EXIT_FAILURES = new Set(["invalid_deployment", "token_approval_failed", "sell_reverted", "zero_sell_output"]);
const MEASUREMENT_EXIT_FAILURES = new Set(["unsupported_quote_asset", "setup_failed", "balance_layout_unsupported", "balance_seed_failed"]);

type Role = "signal" | "same_epoch_rank_two_control";
type OutcomeStatus = "resolved" | "measurement_failure";

interface Snapshot {
  readonly path: string;
  readonly value: unknown;
  readonly sha256: string;
  readonly identity: string;
}

interface Attribution {
  readonly pairId: string;
  readonly role: Role;
  readonly decisionBlock: number;
}

interface Eligibility {
  readonly pairId: string;
  readonly role: Role;
  readonly eligibility: "eligible" | "causal_no_trade" | "measurement_failure";
  readonly exitCaseId: string | null;
}

interface EvaluationFreeze {
  readonly generatedAt: number;
  readonly builderSourcePath: string;
  readonly builderSourceSha256: string;
  readonly policySha256: string;
  readonly entryManifestSha256: string;
  readonly attributionSha256: string;
  readonly eligibilitySha256: string;
  readonly exitManifestSha256: string;
  readonly expectedEligibleSignals: number;
  readonly expectedEligibleControls: number;
  readonly bootstrapSeed: string;
}

export interface DirectionalDevelopmentOutcome {
  readonly caseId: string;
  readonly exitCaseId: string;
  readonly pairId: string;
  readonly role: Role;
  readonly decisionBlock: number;
  readonly status: OutcomeStatus;
  readonly exclusionReason: string | null;
  readonly entryStatus: string;
  readonly exitStatus: string;
  readonly capitalRaw: string;
  readonly quoteSpentRaw: string;
  readonly unspentCapitalRaw: string;
  readonly exitProceedsRaw: string | null;
  readonly entryGasUsed: string;
  readonly exitGasUsed: string;
  readonly entryBaseFeePerGasWei: string;
  readonly exitBaseFeePerGasWei: string;
  readonly entryGasCostRaw: string;
  readonly exitGasCostRaw: string;
  readonly netPnlRaw: string | null;
  readonly netReturnBps: number | null;
}

export interface ReturnSummary {
  readonly cases: number;
  readonly totalCapitalRaw: string;
  readonly totalPnlRaw: string;
  readonly capitalReturnBps: number;
  readonly meanReturnBps: number;
  readonly medianReturnBps: number;
  readonly minimumReturnBps: number;
  readonly maximumReturnBps: number;
  readonly positiveCases: number;
  readonly negativeCases: number;
  readonly zeroCases: number;
  readonly clusterBootstrap95CapitalReturnBps: readonly [number, number];
  readonly leaveBestOneOutCapitalReturnBps: number | null;
  readonly leaveBestFiveOutCapitalReturnBps: number | null;
  readonly leaveBestTenOutCapitalReturnBps: number | null;
  readonly earlyHalfMedianReturnBps: number;
  readonly lateHalfMedianReturnBps: number;
}

export interface PairedDeltaSummary {
  readonly pairs: number;
  readonly meanDeltaBps: number;
  readonly medianDeltaBps: number;
  readonly minimumDeltaBps: number;
  readonly maximumDeltaBps: number;
  readonly clusterBootstrap95MeanDeltaBps: readonly [number, number];
}

export interface DirectionalDevelopmentEvaluation {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly heldOutDataRead: false;
  readonly sources: Readonly<Record<string, string>>;
  readonly configuration: {
    readonly gasMultiplierBps: typeof GAS_MULTIPLIER_BPS;
    readonly bootstrapIterations: typeof BOOTSTRAP_ITERATIONS;
    readonly bootstrapSeed: string;
    readonly clusterUnit: "pair_with_permanent_token_reuse_ban";
    readonly failureAccounting: "market_failure_zero_proceeds_measurement_failure_excluded";
  };
  readonly missingness: {
    readonly eligibleCases: number;
    readonly resolvedCases: number;
    readonly measurementFailureCases: number;
    readonly resolvedSignals: number;
    readonly resolvedControls: number;
    readonly pairedResolvedCases: number;
  };
  readonly signal: ReturnSummary;
  readonly control: ReturnSummary;
  readonly pairedDelta: PairedDeltaSummary;
  readonly promotionCriteria: Readonly<Record<string, boolean>>;
  readonly verdict: "development_pass" | "retire_frozen_rule";
  readonly outcomes: readonly DirectionalDevelopmentOutcome[];
}

export interface EvaluateDirectionalRegimeDevelopmentInput {
  readonly entryManifestPath: string;
  readonly entryResultPath: string;
  readonly attributionPath: string;
  readonly eligibilityPath: string;
  readonly exitManifestPath: string;
  readonly exitResultPath: string;
  readonly blockFeeIndexPath: string;
  readonly exactPolicyPath: string;
  readonly implementationFreezePath: string;
  readonly outputPath: string;
}

export function evaluateDirectionalRegimeDevelopment(
  input: EvaluateDirectionalRegimeDevelopmentInput,
): DirectionalDevelopmentEvaluation {
  const paths = resolvePaths(input);
  const snapshots = Object.fromEntries(Object.entries(paths)
    .filter(([key]) => key !== "outputPath")
    .map(([key, path]) => [key, snapshot(path as string, key)])) as Readonly<Record<string, Snapshot>>;
  const sourcePaths = Object.values(snapshots).map((row) => row.path);
  if (sourcePaths.some((path) => pathsReferToSameFile(path, paths.outputPath))) throw new Error("Directional evaluation output may not overwrite a source");
  const freeze = parseFreeze(snapshots.implementationFreezePath!.value);
  validateFreeze(freeze, snapshots);
  const policy = validatePolicy(snapshots.exactPolicyPath!.value);

  const entryManifest = parseOracleManifest(snapshots.entryManifestPath!.value);
  const exitManifest = parseOracleExitManifest(snapshots.exitManifestPath!.value);
  const attribution = parseAttribution(snapshots.attributionPath!.value, entryManifest.cases);
  const eligibility = parseEligibility(snapshots.eligibilityPath!.value, entryManifest.cases, freeze);
  const entryResults = loadOracleCheckpoint<OracleCase, OracleCaseResult>({
    path: paths.entryResultPath,
    cases: entryManifest.cases,
    sourceManifestSha256: manifestCasesSha256(entryManifest.cases),
  });
  const exitResults = loadOracleCheckpoint<OracleExitCase, OracleExitResult>({
    path: paths.exitResultPath,
    cases: exitManifest.cases,
    sourceManifestSha256: manifestCasesSha256(exitManifest.cases),
  });
  if (entryResults.size !== entryManifest.cases.length) throw new Error("Entry result set is incomplete");
  if (exitResults.size !== exitManifest.cases.length) throw new Error("Exit result set is incomplete");
  const fees = parseFees(snapshots.blockFeeIndexPath!.value);
  const entryById = new Map(entryManifest.cases.map((row) => [row.caseId, row]));
  const exitById = new Map(exitManifest.cases.map((row) => [row.caseId, row]));

  const outcomes: DirectionalDevelopmentOutcome[] = [];
  for (const [caseId, eligible] of eligibility) {
    if (eligible.eligibility !== "eligible") continue;
    const entry = entryById.get(caseId)!;
    const entryResult = entryResults.get(caseId)!;
    const exit = exitById.get(eligible.exitCaseId!);
    const exitResult = exit === undefined ? undefined : exitResults.get(exit.caseId);
    if (exit === undefined || exitResult === undefined) throw new Error(`Eligible case ${caseId} has no exact exit`);
    outcomes.push(buildOutcome({
      entry,
      entryResult,
      exit,
      exitResult,
      attribution: attribution.get(caseId)!,
      fees,
    }));
  }
  outcomes.sort((left, right) => left.decisionBlock - right.decisionBlock || left.role.localeCompare(right.role));
  const resolved = outcomes.filter((row) => row.status === "resolved");
  const signals = resolved.filter((row) => row.role === "signal");
  const controls = resolved.filter((row) => row.role === "same_epoch_rank_two_control");
  if (signals.length === 0 || controls.length === 0) throw new Error("Directional evaluation has no resolved signal or control outcomes");
  const signalSummary = summarizeReturns(signals, freeze.bootstrapSeed, "signal");
  const controlSummary = summarizeReturns(controls, freeze.bootstrapSeed, "control");
  const paired = buildPairedDeltas(signals, controls, freeze.bootstrapSeed);
  const criteria: Record<string, boolean> = {
    minimumEligibleSignalCases: signals.length >= policy.minimumEligibleSignalCases,
    signalCapitalReturnPositive: signalSummary.capitalReturnBps > 0,
    signalMedianReturnPositive: signalSummary.medianReturnBps > 0,
    signalClusterBootstrapLower95Positive: signalSummary.clusterBootstrap95CapitalReturnBps[0] > 0,
    signalLeaveBestFiveOutReturnPositive: (signalSummary.leaveBestFiveOutCapitalReturnBps ?? Number.NEGATIVE_INFINITY) > 0,
    signalEarlyHalfMedianNonnegative: signalSummary.earlyHalfMedianReturnBps >= 0,
    signalLateHalfMedianNonnegative: signalSummary.lateHalfMedianReturnBps >= 0,
    pairedDeltaClusterBootstrapLower95Positive: paired.clusterBootstrap95MeanDeltaBps[0] > 0,
  };
  const report: DirectionalDevelopmentEvaluation = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: freeze.generatedAt,
    developmentOnly: true,
    heldOutDataRead: false,
    sources: Object.fromEntries(Object.entries(snapshots).map(([key, row]) => [`${key}Sha256`, row.sha256])),
    configuration: {
      gasMultiplierBps: GAS_MULTIPLIER_BPS,
      bootstrapIterations: BOOTSTRAP_ITERATIONS,
      bootstrapSeed: freeze.bootstrapSeed,
      clusterUnit: "pair_with_permanent_token_reuse_ban",
      failureAccounting: "market_failure_zero_proceeds_measurement_failure_excluded",
    },
    missingness: {
      eligibleCases: outcomes.length,
      resolvedCases: resolved.length,
      measurementFailureCases: outcomes.length - resolved.length,
      resolvedSignals: signals.length,
      resolvedControls: controls.length,
      pairedResolvedCases: paired.pairs,
    },
    signal: signalSummary,
    control: controlSummary,
    pairedDelta: paired,
    promotionCriteria: criteria,
    verdict: Object.values(criteria).every(Boolean) ? "development_pass" : "retire_frozen_rule",
    outcomes,
  };
  for (const row of Object.values(snapshots)) assertStable(row);
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function buildOutcome(input: {
  readonly entry: OracleCase;
  readonly entryResult: OracleCaseResult;
  readonly exit: OracleExitCase;
  readonly exitResult: OracleExitResult;
  readonly attribution: Attribution;
  readonly fees: ReadonlyMap<number, bigint>;
}): DirectionalDevelopmentOutcome {
  if (!ORACLE_STATUSES.includes(input.entryResult.status) || input.entryResult.status !== "complete"
    || !isPositiveRaw(input.entryResult.quoteSpentRaw) || !isPositiveRaw(input.entryResult.tokenReceivedRaw)
    || !Number.isSafeInteger(input.entryResult.roundTripLossBps)
    || input.entryResult.roundTripLossBps! > MAXIMUM_ROUND_TRIP_LOSS_BPS) {
    throw new Error(`Eligible entry evidence is inconsistent for ${input.entry.caseId}`);
  }
  if (!ORACLE_EXIT_STATUSES.includes(input.exitResult.status)) throw new Error(`Invalid exit status for ${input.exit.caseId}`);
  const capital = BigInt(input.entry.amountInRaw);
  const spent = BigInt(input.entryResult.quoteSpentRaw);
  if (spent > capital) throw new Error(`Entry spent more than capital for ${input.entry.caseId}`);
  const unspent = capital - spent;
  const entryBaseFee = requiredFee(input.fees, input.entry.blockNumber);
  const exitBaseFee = requiredFee(input.fees, input.exit.exitBlockNumber);
  const entryGasUsed = gasUsed(input.entryResult.transactions, ENTRY_GAS_STAGES);
  const exitGasUsed = gasUsed(input.exitResult.transactions, EXIT_GAS_STAGES);
  const entryGasCost = entryGasUsed * adjustedGasPrice(entryBaseFee);
  const exitGasCost = exitGasUsed * adjustedGasPrice(exitBaseFee);
  let status: OutcomeStatus = "resolved";
  let exclusionReason: string | null = null;
  let proceeds: bigint | null;
  if (input.exitResult.status === "complete") {
    if (!isPositiveRaw(input.exitResult.wethRecoveredRaw)) throw new Error(`Complete exit has no proceeds for ${input.exit.caseId}`);
    proceeds = BigInt(input.exitResult.wethRecoveredRaw);
  } else if (MARKET_EXIT_FAILURES.has(input.exitResult.status)) {
    proceeds = 0n;
  } else if (MEASUREMENT_EXIT_FAILURES.has(input.exitResult.status)) {
    status = "measurement_failure";
    exclusionReason = input.exitResult.status;
    proceeds = null;
  } else {
    throw new Error(`Unclassified exit status ${input.exitResult.status}`);
  }
  const pnl = proceeds === null ? null : unspent + proceeds - entryGasCost - exitGasCost - capital;
  return {
    caseId: input.entry.caseId,
    exitCaseId: input.exit.caseId,
    pairId: input.attribution.pairId,
    role: input.attribution.role,
    decisionBlock: input.attribution.decisionBlock,
    status,
    exclusionReason,
    entryStatus: input.entryResult.status,
    exitStatus: input.exitResult.status,
    capitalRaw: capital.toString(),
    quoteSpentRaw: spent.toString(),
    unspentCapitalRaw: unspent.toString(),
    exitProceedsRaw: proceeds?.toString() ?? null,
    entryGasUsed: entryGasUsed.toString(),
    exitGasUsed: exitGasUsed.toString(),
    entryBaseFeePerGasWei: entryBaseFee.toString(),
    exitBaseFeePerGasWei: exitBaseFee.toString(),
    entryGasCostRaw: entryGasCost.toString(),
    exitGasCostRaw: exitGasCost.toString(),
    netPnlRaw: pnl?.toString() ?? null,
    netReturnBps: pnl === null ? null : signedBps(pnl, capital),
  };
}

function summarizeReturns(rows: readonly DirectionalDevelopmentOutcome[], seed: string, label: string): ReturnSummary {
  const ordered = [...rows].sort((left, right) => left.decisionBlock - right.decisionBlock || left.caseId.localeCompare(right.caseId));
  const returns = ordered.map((row) => row.netReturnBps!);
  const capital = ordered.reduce((sum, row) => sum + BigInt(row.capitalRaw), 0n);
  const pnl = ordered.reduce((sum, row) => sum + BigInt(row.netPnlRaw!), 0n);
  const half = Math.floor(ordered.length / 2);
  return {
    cases: ordered.length,
    totalCapitalRaw: capital.toString(),
    totalPnlRaw: pnl.toString(),
    capitalReturnBps: signedBps(pnl, capital),
    meanReturnBps: Math.trunc(returns.reduce((sum, value) => sum + value, 0) / returns.length),
    medianReturnBps: median(returns),
    minimumReturnBps: Math.min(...returns),
    maximumReturnBps: Math.max(...returns),
    positiveCases: returns.filter((value) => value > 0).length,
    negativeCases: returns.filter((value) => value < 0).length,
    zeroCases: returns.filter((value) => value === 0).length,
    clusterBootstrap95CapitalReturnBps: bootstrapCapitalReturn(ordered, `${seed}:${label}`),
    leaveBestOneOutCapitalReturnBps: leaveBestOut(ordered, 1),
    leaveBestFiveOutCapitalReturnBps: leaveBestOut(ordered, 5),
    leaveBestTenOutCapitalReturnBps: leaveBestOut(ordered, 10),
    earlyHalfMedianReturnBps: median(returns.slice(0, half)),
    lateHalfMedianReturnBps: median(returns.slice(half)),
  };
}

function buildPairedDeltas(
  signals: readonly DirectionalDevelopmentOutcome[],
  controls: readonly DirectionalDevelopmentOutcome[],
  seed: string,
): PairedDeltaSummary {
  const controlsByPair = new Map(controls.map((row) => [row.pairId, row]));
  const deltas = signals.flatMap((signal) => {
    const control = controlsByPair.get(signal.pairId);
    return control === undefined ? [] : [signal.netReturnBps! - control.netReturnBps!];
  });
  if (deltas.length === 0) throw new Error("No resolved signal/control pairs");
  return {
    pairs: deltas.length,
    meanDeltaBps: Math.trunc(deltas.reduce((sum, value) => sum + value, 0) / deltas.length),
    medianDeltaBps: median(deltas),
    minimumDeltaBps: Math.min(...deltas),
    maximumDeltaBps: Math.max(...deltas),
    clusterBootstrap95MeanDeltaBps: bootstrapMean(deltas, `${seed}:paired-delta`),
  };
}

function bootstrapCapitalReturn(rows: readonly DirectionalDevelopmentOutcome[], seed: string): readonly [number, number] {
  const random = xorshift32(fnv1a(seed));
  const samples: number[] = [];
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration += 1) {
    let capital = 0n;
    let pnl = 0n;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[Math.floor(random() * rows.length)]!;
      capital += BigInt(row.capitalRaw);
      pnl += BigInt(row.netPnlRaw!);
    }
    samples.push(signedBps(pnl, capital));
  }
  return percentile95(samples);
}

function bootstrapMean(values: readonly number[], seed: string): readonly [number, number] {
  const random = xorshift32(fnv1a(seed));
  const samples: number[] = [];
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration += 1) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) total += values[Math.floor(random() * values.length)]!;
    samples.push(Math.trunc(total / values.length));
  }
  return percentile95(samples);
}

function percentile95(values: number[]): readonly [number, number] {
  values.sort((left, right) => left - right);
  return [values[Math.floor(values.length * 0.025)]!, values[Math.min(values.length - 1, Math.ceil(values.length * 0.975) - 1)]!];
}

function leaveBestOut(rows: readonly DirectionalDevelopmentOutcome[], count: number): number | null {
  if (rows.length <= count) return null;
  const retained = [...rows].sort((left, right) => {
    const pnl = BigInt(right.netPnlRaw!) - BigInt(left.netPnlRaw!);
    return pnl === 0n ? left.caseId.localeCompare(right.caseId) : pnl > 0n ? 1 : -1;
  }).slice(count);
  const capital = retained.reduce((sum, row) => sum + BigInt(row.capitalRaw), 0n);
  const pnl = retained.reduce((sum, row) => sum + BigInt(row.netPnlRaw!), 0n);
  return signedBps(pnl, capital);
}

function parseAttribution(value: unknown, cases: readonly OracleCase[]): ReadonlyMap<string, Attribution> {
  const root = record(value, "attribution");
  const rows = record(root.cases, "attribution.cases");
  if (Object.keys(rows).length !== cases.length) throw new Error("Attribution case set mismatch");
  return new Map(cases.map((entry) => {
    const row = record(rows[entry.caseId], `attribution.${entry.caseId}`);
    const attribution: Attribution = {
      pairId: nonEmptyString(row.pairId, `${entry.caseId}.pairId`),
      role: role(row.role, `${entry.caseId}.role`),
      decisionBlock: positiveInteger(row.decisionBlock, `${entry.caseId}.decisionBlock`),
    };
    if (attribution.decisionBlock !== entry.blockNumber) throw new Error(`Attribution block mismatch for ${entry.caseId}`);
    return [entry.caseId, attribution];
  }));
}

function parseEligibility(value: unknown, cases: readonly OracleCase[], freeze: EvaluationFreeze): ReadonlyMap<string, Eligibility> {
  const root = record(value, "eligibility");
  if (!Array.isArray(root.cases) || root.cases.length !== cases.length) throw new Error("Eligibility case set mismatch");
  const ids = new Set(cases.map((row) => row.caseId));
  const rows = new Map<string, Eligibility>();
  for (const [index, candidate] of root.cases.entries()) {
    const row = record(candidate, `eligibility.cases[${index}]`);
    const caseId = nonEmptyString(row.caseId, `eligibility.cases[${index}].caseId`);
    if (!ids.has(caseId) || rows.has(caseId)) throw new Error(`Invalid eligibility case ${caseId}`);
    const eligibility = enumValue(row.eligibility, ["eligible", "causal_no_trade", "measurement_failure"] as const, `${caseId}.eligibility`);
    rows.set(caseId, {
      pairId: nonEmptyString(row.pairId, `${caseId}.pairId`),
      role: role(row.role, `${caseId}.role`),
      eligibility,
      exitCaseId: row.exitCaseId === null ? null : nonEmptyString(row.exitCaseId, `${caseId}.exitCaseId`),
    });
  }
  const signals = [...rows.values()].filter((row) => row.role === "signal" && row.eligibility === "eligible").length;
  const controls = [...rows.values()].filter((row) => row.role === "same_epoch_rank_two_control" && row.eligibility === "eligible").length;
  if (signals !== freeze.expectedEligibleSignals || controls !== freeze.expectedEligibleControls) throw new Error("Eligibility counts do not match evaluation freeze");
  return rows;
}

function parseFees(value: unknown): ReadonlyMap<number, bigint> {
  const root = value as Partial<BlockFeeIndex>;
  if (root.schemaVersion !== 1 || !Array.isArray(root.blocks)) throw new Error("Invalid block fee index");
  const fees = new Map<number, bigint>();
  for (const row of root.blocks) {
    if (!Number.isSafeInteger(row.blockNumber) || row.blockNumber <= 0 || !/^\d+$/u.test(row.baseFeePerGasWei)) throw new Error("Invalid block fee row");
    if (fees.has(row.blockNumber)) throw new Error(`Duplicate block fee ${row.blockNumber}`);
    fees.set(row.blockNumber, BigInt(row.baseFeePerGasWei));
  }
  return fees;
}

function validatePolicy(value: unknown): { readonly minimumEligibleSignalCases: number } {
  const root = record(value, "policy");
  const entry = record(root.entry, "policy.entry");
  const costs = record(root.costs, "policy.costs");
  const evaluation = record(root.developmentEvaluation, "policy.developmentEvaluation");
  literal(entry.maximumImmediateRoundTripLossBps, MAXIMUM_ROUND_TRIP_LOSS_BPS, "policy.entry.maximumImmediateRoundTripLossBps");
  literal(costs.historicalBaseFeeMultiplierBps, GAS_MULTIPLIER_BPS, "policy.costs.historicalBaseFeeMultiplierBps");
  literal(evaluation.bootstrapIterations, BOOTSTRAP_ITERATIONS, "policy.developmentEvaluation.bootstrapIterations");
  return { minimumEligibleSignalCases: positiveInteger(evaluation.minimumEligibleSignalCases, "policy.developmentEvaluation.minimumEligibleSignalCases") };
}

function parseFreeze(value: unknown): EvaluationFreeze {
  const root = record(value, "evaluation freeze");
  literal(root.schemaVersion, 1, "freeze.schemaVersion");
  literal(root.chainId, CHAIN_ID, "freeze.chainId");
  literal(root.status, "frozen_after_entry_eligibility_before_exit_results", "freeze.status");
  literal(root.bootstrapIterations, BOOTSTRAP_ITERATIONS, "freeze.bootstrapIterations");
  return {
    generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"),
    builderSourcePath: nonEmptyString(root.builderSourcePath, "freeze.builderSourcePath"),
    builderSourceSha256: digest(root.builderSourceSha256, "freeze.builderSourceSha256"),
    policySha256: digest(root.policySha256, "freeze.policySha256"),
    entryManifestSha256: digest(root.entryManifestSha256, "freeze.entryManifestSha256"),
    attributionSha256: digest(root.attributionSha256, "freeze.attributionSha256"),
    eligibilitySha256: digest(root.eligibilitySha256, "freeze.eligibilitySha256"),
    exitManifestSha256: digest(root.exitManifestSha256, "freeze.exitManifestSha256"),
    expectedEligibleSignals: positiveInteger(root.expectedEligibleSignals, "freeze.expectedEligibleSignals"),
    expectedEligibleControls: positiveInteger(root.expectedEligibleControls, "freeze.expectedEligibleControls"),
    bootstrapSeed: nonEmptyString(root.bootstrapSeed, "freeze.bootstrapSeed"),
  };
}

function validateFreeze(freeze: EvaluationFreeze, snapshots: Readonly<Record<string, Snapshot>>): void {
  if (snapshots.exactPolicyPath!.sha256 !== freeze.policySha256 || snapshots.entryManifestPath!.sha256 !== freeze.entryManifestSha256
    || snapshots.attributionPath!.sha256 !== freeze.attributionSha256 || snapshots.eligibilityPath!.sha256 !== freeze.eligibilitySha256
    || snapshots.exitManifestPath!.sha256 !== freeze.exitManifestSha256) throw new Error("Directional evaluation freeze source mismatch");
  const builderPath = resolve(freeze.builderSourcePath);
  if (!existsSync(builderPath) || hashFile(builderPath) !== freeze.builderSourceSha256) throw new Error("Directional evaluator source drift");
}

function gasUsed(transactions: readonly OracleTransactionResult[], stages: ReadonlySet<string>): bigint {
  return transactions.reduce((sum, row) => sum + (row.submitted && stages.has(row.stage) && row.gasUsed !== null ? BigInt(row.gasUsed) : 0n), 0n);
}
function adjustedGasPrice(baseFee: bigint): bigint { return (baseFee * BigInt(GAS_MULTIPLIER_BPS) + 9_999n) / 10_000n; }
function requiredFee(fees: ReadonlyMap<number, bigint>, block: number): bigint { const fee = fees.get(block); if (fee === undefined) throw new Error(`Missing block fee ${block}`); return fee; }
function signedBps(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) throw new Error("Return denominator must be positive");
  const value = numerator * 10_000n / denominator;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Return exceeds safe integer range");
  return Number(value);
}
function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("Median requires values");
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.trunc((sorted[middle - 1]! + sorted[middle]!) / 2);
}
function fnv1a(value: string): number { let hash = 0x811c9dc5; for (let index = 0; index < value.length; index += 1) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 0x01000193); } return hash >>> 0; }
function xorshift32(seed: number): () => number { let state = seed || 0x9e3779b9; return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x1_0000_0000; }; }

interface ResolvedPaths extends Required<EvaluateDirectionalRegimeDevelopmentInput> {}
function resolvePaths(input: EvaluateDirectionalRegimeDevelopmentInput): ResolvedPaths {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as ResolvedPaths;
}
function snapshot(path: string, label: string): Snapshot {
  if (!existsSync(path)) throw new Error(`${label} does not exist`);
  const bytes = readFileSync(path); let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error(`${label} is not valid JSON`); }
  return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) };
}
function assertStable(row: Snapshot): void { if (row.identity !== statIdentity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Source changed during evaluation: ${row.path}`); }
function pathsReferToSameFile(left: string, right: string): boolean { return resolve(left) === resolve(right) || (existsSync(left) && existsSync(right) && realpathSync(left) === realpathSync(right)); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Readonly<Record<string, unknown>>; }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function enumValue<const T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] { if (typeof value !== "string" || !allowed.includes(value)) throw new Error(`${field} is invalid`); return value as T[number]; }
function role(value: unknown, field: string): Role { return enumValue(value, ["signal", "same_epoch_rank_two_control"] as const, field); }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be positive`); return value as number; }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }
function isPositiveRaw(value: unknown): value is string { return typeof value === "string" && /^[1-9]\d*$/u.test(value); }
function statIdentity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); }
function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }

export function main(): void {
  const [entryManifestPath, entryResultPath, attributionPath, eligibilityPath, exitManifestPath, exitResultPath,
    blockFeeIndexPath, exactPolicyPath, implementationFreezePath, outputPath] = process.argv.slice(2);
  if ([entryManifestPath, entryResultPath, attributionPath, eligibilityPath, exitManifestPath, exitResultPath,
    blockFeeIndexPath, exactPolicyPath, implementationFreezePath, outputPath].some((value) => value === undefined)) {
    throw new Error("Usage: evaluate-directional-regime-development <entries> <entry-results> <attribution> <eligibility> <exits> <exit-results> <fees> <policy> <freeze> <output>");
  }
  const report = evaluateDirectionalRegimeDevelopment({
    entryManifestPath: entryManifestPath!, entryResultPath: entryResultPath!, attributionPath: attributionPath!,
    eligibilityPath: eligibilityPath!, exitManifestPath: exitManifestPath!, exitResultPath: exitResultPath!,
    blockFeeIndexPath: blockFeeIndexPath!, exactPolicyPath: exactPolicyPath!, implementationFreezePath: implementationFreezePath!, outputPath: outputPath!,
  });
  console.log(JSON.stringify({ verdict: report.verdict, signal: report.signal, pairedDelta: report.pairedDelta, missingness: report.missingness }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
