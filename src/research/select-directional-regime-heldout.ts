import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_ID } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import {
  passesDirectionalGate,
  type DirectionalDevelopmentMember,
  type DirectionalDevelopmentPair,
  type DirectionalRegimeSelectionRow,
  type GateProfile,
} from "./select-directional-regime-development.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const ADDRESS = /^0x[0-9a-f]{40}$/u;

interface Snapshot { readonly path: string; readonly value: unknown; readonly sha256: string; readonly identity: string }
interface Policy {
  readonly generatedAt: number;
  readonly sourceHashes: Readonly<Record<string, string>>;
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly gateProfileId: string;
  readonly signalAmmVersion: "v3";
  readonly spacingBlocks: number;
  readonly maximumSignals: number;
  readonly minimumSignals: number;
}
interface Freeze { readonly generatedAt: number; readonly policySha256: string; readonly selectorSourcePath: string; readonly selectorSourceSha256: string }

export interface DirectionalHeldoutSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly heldOut: true;
  readonly containsOutcomeData: false;
  readonly actorIndependent: true;
  readonly sources: Readonly<Record<string, string>>;
  readonly policy: {
    readonly gateProfileId: string;
    readonly signalAmmVersion: "v3";
    readonly firstDecisionBlock: number;
    readonly lastDecisionBlock: number;
    readonly minimumDecisionSpacingBlocks: number;
    readonly maximumSignals: number;
    readonly minimumSignalsForValidTest: number;
    readonly developmentTokensBanned: number;
  };
  readonly feasibility: {
    readonly heldoutEpochs: number;
    readonly gateAndVetoPassingEpochs: number;
    readonly missingControl: number;
    readonly spacingSkipped: number;
    readonly reuseSkipped: number;
    readonly emittedPairs: number;
  };
  readonly verdict: "heldout_selection_ready" | "heldout_insufficient_sample";
  readonly pairIdentitySha256: string;
  readonly pairs: readonly DirectionalDevelopmentPair[];
}

export interface SelectDirectionalHeldoutInput {
  readonly regimeDatabasePath: string;
  readonly regimeReportPath: string;
  readonly gateCandidatesPath: string;
  readonly developmentAttributionPath: string;
  readonly riskVetoSelectionPath: string;
  readonly riskVetoValidationPath: string;
  readonly heldoutPolicyPath: string;
  readonly implementationFreezePath: string;
  readonly outputPath: string;
}

export function selectDirectionalRegimeHeldout(input: SelectDirectionalHeldoutInput): DirectionalHeldoutSelectionReport {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as Required<SelectDirectionalHeldoutInput>;
  const sourcePaths = Object.entries(paths).filter(([key]) => key !== "outputPath").map(([, path]) => path);
  assertDistinct(sourcePaths, paths.outputPath);
  const snapshots = Object.fromEntries(sourcePaths.map((path) => [path, snapshot(path)])) as Readonly<Record<string, Snapshot>>;
  const policy = parsePolicy(snapshots[paths.heldoutPolicyPath]!.value);
  const freeze = parseFreeze(snapshots[paths.implementationFreezePath]!.value);
  validateBindings(paths, snapshots, policy, freeze);
  validateRiskEvidence(snapshots[paths.riskVetoSelectionPath]!.value, snapshots[paths.riskVetoValidationPath]!.value);
  const gateProfile = parseGateProfile(snapshots[paths.gateCandidatesPath]!.value, policy.gateProfileId);
  const developmentTokens = parseDevelopmentTokens(snapshots[paths.developmentAttributionPath]!.value);
  const regimeReport = record(snapshots[paths.regimeReportPath]!.value, "regime report");

  const database = new DatabaseSync(paths.regimeDatabasePath, { readOnly: true });
  let report: DirectionalHeldoutSelectionReport;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    const dataVersion = sqliteDataVersion(database);
    validateDatabaseReport(database, regimeReport);
    const rows = readRows(database, policy);
    const selected = selectPairs(rows, policy, gateProfile, developmentTokens);
    report = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: freeze.generatedAt,
      heldOut: true,
      containsOutcomeData: false,
      actorIndependent: true,
      sources: {
        regimeDatabaseSha256: snapshots[paths.regimeDatabasePath]!.sha256,
        regimeReportSha256: snapshots[paths.regimeReportPath]!.sha256,
        gateCandidatesSha256: snapshots[paths.gateCandidatesPath]!.sha256,
        developmentAttributionSha256: snapshots[paths.developmentAttributionPath]!.sha256,
        riskVetoSelectionSha256: snapshots[paths.riskVetoSelectionPath]!.sha256,
        riskVetoValidationSha256: snapshots[paths.riskVetoValidationPath]!.sha256,
        heldoutPolicySha256: snapshots[paths.heldoutPolicyPath]!.sha256,
        implementationFreezeSha256: snapshots[paths.implementationFreezePath]!.sha256,
        selectorSourceSha256: freeze.selectorSourceSha256,
      },
      policy: {
        gateProfileId: gateProfile.id,
        signalAmmVersion: policy.signalAmmVersion,
        firstDecisionBlock: policy.firstBlock,
        lastDecisionBlock: policy.lastBlock,
        minimumDecisionSpacingBlocks: policy.spacingBlocks,
        maximumSignals: policy.maximumSignals,
        minimumSignalsForValidTest: policy.minimumSignals,
        developmentTokensBanned: developmentTokens.size,
      },
      feasibility: selected.feasibility,
      verdict: selected.pairs.length >= policy.minimumSignals ? "heldout_selection_ready" : "heldout_insufficient_sample",
      pairIdentitySha256: hashText(JSON.stringify(selected.pairs)),
      pairs: selected.pairs,
    };
    if (sqliteDataVersion(database) !== dataVersion) throw new Error("Regime database changed during held-out selection");
  } finally {
    database.close();
  }
  for (const row of Object.values(snapshots)) assertStable(row);
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function selectPairs(
  rows: readonly DirectionalRegimeSelectionRow[],
  policy: Policy,
  profile: GateProfile,
  developmentTokens: ReadonlySet<string>,
): { readonly pairs: readonly DirectionalDevelopmentPair[]; readonly feasibility: DirectionalHeldoutSelectionReport["feasibility"] } {
  const byBlock = new Map<number, DirectionalRegimeSelectionRow[]>();
  for (const row of rows) { const members = byBlock.get(row.decision_block) ?? []; members.push(row); byBlock.set(row.decision_block, members); }
  const used = new Set(developmentTokens);
  const pairs: DirectionalDevelopmentPair[] = [];
  let gateAndVetoPassingEpochs = 0;
  let missingControl = 0;
  let spacingSkipped = 0;
  let reuseSkipped = 0;
  let lastBlock: number | null = null;
  for (const [decisionBlock, members] of byBlock) {
    const signal = members.find((row) => row.rank === 1);
    if (signal === undefined || signal.amm_version !== policy.signalAmmVersion || !passesDirectionalGate(signal, profile)) continue;
    gateAndVetoPassingEpochs += 1;
    const control = members.find((row) => row.rank === 2);
    if (control === undefined) { missingControl += 1; continue; }
    if (lastBlock !== null && decisionBlock - lastBlock < policy.spacingBlocks) { spacingSkipped += 1; continue; }
    const signalToken = signal.token_address.toLowerCase();
    const controlToken = control.token_address.toLowerCase();
    if (signalToken === controlToken || used.has(signalToken) || used.has(controlToken)) { reuseSkipped += 1; continue; }
    used.add(signalToken); used.add(controlToken); lastBlock = decisionBlock;
    pairs.push(makePair(signal, control));
    if (pairs.length === policy.maximumSignals) break;
  }
  return { pairs, feasibility: { heldoutEpochs: byBlock.size, gateAndVetoPassingEpochs, missingControl, spacingSkipped, reuseSkipped, emittedPairs: pairs.length } };
}

function makePair(signal: DirectionalRegimeSelectionRow, control: DirectionalRegimeSelectionRow): DirectionalDevelopmentPair {
  if (signal.decision_block !== control.decision_block || signal.leader_market_buy_share_bps === null || signal.leader_to_second_buy_flow_bps === null) throw new Error("Held-out pair membership mismatch");
  const pairId = `directional-heldout-${signal.decision_block}`;
  return {
    pairId,
    decisionBlock: signal.decision_block,
    featureCutoffBlock: signal.decision_block - 1,
    entryBlock: signal.decision_block,
    marketBuyShareBps: signal.market_buy_share_bps,
    leaderMarketBuyShareBps: signal.leader_market_buy_share_bps,
    leaderToSecondBuyFlowBps: signal.leader_to_second_buy_flow_bps,
    leaderPersistenceEpochs: signal.leader_persistence_epochs,
    members: [makeMember(signal, `${pairId}-signal`, "signal", 1), makeMember(control, `${pairId}-control`, "same_epoch_rank_two_control", 2)],
  };
}

function makeMember(row: DirectionalRegimeSelectionRow, caseId: string, role: DirectionalDevelopmentMember["role"], originalRank: 1 | 2): DirectionalDevelopmentMember {
  return { caseId, role, originalRank, poolAddress: row.pool_address, tokenAddress: row.token_address, ammVersion: row.amm_version as "v2" | "v3", createdBlock: row.created_block, firstSwapBlock: row.first_swap_block, launchAgeBlocks: row.launch_age_blocks, recencyBlocks: row.recency_blocks, shortSwaps: row.short_swaps, shortBuys: row.short_buys, shortSells: row.short_sells, shortRecipients: row.short_recipients, shortBuyQuoteRaw: row.short_buy_quote_raw, shortSellQuoteRaw: row.short_sell_quote_raw, shortNetQuoteRaw: row.short_net_quote_raw, shortBuyShareBps: row.short_buy_share_bps, shortMarketBuyShareBps: row.short_market_buy_share_bps, baselineSwaps: row.baseline_swaps, baselineBuys: row.baseline_buys, baselineSells: row.baseline_sells, baselineRecipients: row.baseline_recipients, baselineBuyQuoteRaw: row.baseline_buy_quote_raw, baselineSellQuoteRaw: row.baseline_sell_quote_raw, buyRateAccelerationBps: row.buy_rate_acceleration_bps, routeCount: row.route_count };
}

function readRows(database: DatabaseSync, policy: Policy): DirectionalRegimeSelectionRow[] {
  const rows = database.prepare(`
    SELECT e.decision_block, e.market_buy_share_bps, e.leader_market_buy_share_bps,
      e.leader_to_second_buy_flow_bps, e.leader_persistence_epochs, m.rank,
      m.pool_address, m.token_address, m.amm_version, m.created_block,
      m.first_swap_block, m.launch_age_blocks, m.recency_blocks, m.short_swaps,
      m.short_buys, m.short_sells, m.short_recipients, m.short_buy_quote_raw,
      m.short_sell_quote_raw, m.short_net_quote_raw, m.short_buy_share_bps,
      m.short_market_buy_share_bps, m.baseline_swaps, m.baseline_buys,
      m.baseline_sells, m.baseline_recipients, m.baseline_buy_quote_raw,
      m.baseline_sell_quote_raw, m.buy_rate_acceleration_bps, m.route_count
    FROM regime_epochs e JOIN regime_members m ON m.decision_block = e.decision_block
    WHERE e.decision_block BETWEEN ? AND ? AND m.rank IN (1, 2)
    ORDER BY e.decision_block, m.rank
  `).all(policy.firstBlock, policy.lastBlock) as unknown as DirectionalRegimeSelectionRow[];
  for (const row of rows) validateRow(row);
  return rows;
}

function parsePolicy(value: unknown): Policy {
  const root = record(value, "policy"); literal(root.schemaVersion, 1, "policy.schemaVersion"); literal(root.chainId, CHAIN_ID, "policy.chainId");
  literal(root.status, "frozen_before_any_heldout_feature_feasibility_or_outcome_read", "policy.status");
  const sources = record(root.sources, "policy.sources"); const chronology = record(root.chronology, "policy.chronology"); const selection = record(root.selection, "policy.selection");
  literal(chronology.heldOutFeaturesInspectedBeforeFreeze, false, "policy.chronology.heldOutFeaturesInspectedBeforeFreeze");
  literal(chronology.heldOutOutcomesInspectedBeforeFreeze, false, "policy.chronology.heldOutOutcomesInspectedBeforeFreeze");
  literal(selection.permanentDevelopmentAndHeldOutTokenReuseBan, true, "policy.selection.permanentDevelopmentAndHeldOutTokenReuseBan");
  literal(selection.forbidRankFallthrough, true, "policy.selection.forbidRankFallthrough"); literal(selection.forbidThresholdInterpolation, true, "policy.selection.forbidThresholdInterpolation");
  const sourceHashes: Record<string, string> = {}; for (const [key, entry] of Object.entries(sources)) if (key.endsWith("Sha256")) sourceHashes[key] = digest(entry, `policy.sources.${key}`);
  return { generatedAt: positiveInteger(root.generatedAt, "policy.generatedAt"), sourceHashes, firstBlock: positiveInteger(chronology.firstHeldOutDecisionBlock, "policy.chronology.firstHeldOutDecisionBlock"), lastBlock: positiveInteger(chronology.lastHeldOutDecisionBlock, "policy.chronology.lastHeldOutDecisionBlock"), gateProfileId: nonEmptyString(selection.gateProfileId, "policy.selection.gateProfileId"), signalAmmVersion: literal(selection.signalAmmVersion, "v3", "policy.selection.signalAmmVersion"), spacingBlocks: positiveInteger(selection.minimumDecisionSpacingBlocks, "policy.selection.minimumDecisionSpacingBlocks"), maximumSignals: positiveInteger(selection.maximumSignals, "policy.selection.maximumSignals"), minimumSignals: positiveInteger(selection.minimumSignalsForValidHeldOutTest, "policy.selection.minimumSignalsForValidHeldOutTest") };
}

function parseFreeze(value: unknown): Freeze {
  const root = record(value, "freeze"); literal(root.schemaVersion, 1, "freeze.schemaVersion"); literal(root.chainId, CHAIN_ID, "freeze.chainId"); literal(root.status, "frozen_before_heldout_feature_selection", "freeze.status");
  return { generatedAt: positiveInteger(root.generatedAt, "freeze.generatedAt"), policySha256: digest(root.policySha256, "freeze.policySha256"), selectorSourcePath: nonEmptyString(root.selectorSourcePath, "freeze.selectorSourcePath"), selectorSourceSha256: digest(root.selectorSourceSha256, "freeze.selectorSourceSha256") };
}

function parseGateProfile(value: unknown, id: string): GateProfile {
  const root = record(value, "gate candidates"); literal(root.chainId, CHAIN_ID, "gate candidates.chainId");
  if (!Array.isArray(root.profiles)) throw new Error("Gate candidates profiles must be an array");
  const candidate = root.profiles.find((row) => typeof row === "object" && row !== null && !Array.isArray(row) && (row as Record<string, unknown>).id === id);
  if (candidate === undefined) throw new Error(`Missing gate profile ${id}`);
  return candidate as GateProfile;
}

function parseDevelopmentTokens(value: unknown): ReadonlySet<string> {
  const root = record(value, "development attribution"); literal(root.containsOutcomeData, false, "development attribution.containsOutcomeData");
  const cases = record(root.cases, "development attribution.cases"); const tokens = new Set<string>();
  for (const [id, candidate] of Object.entries(cases)) { const row = record(candidate, `development attribution.${id}`); const token = nonEmptyString(row.tokenAddress, `${id}.tokenAddress`).toLowerCase(); if (!ADDRESS.test(token)) throw new Error(`Invalid development token ${id}`); tokens.add(token); }
  return tokens;
}

function validateRiskEvidence(selectionValue: unknown, validationValue: unknown): void {
  const selection = record(selectionValue, "risk selection"); const candidate = record(selection.selectedCandidate, "risk selection candidate");
  literal(selection.verdict, "candidate_selected_for_internal_validation", "risk selection.verdict"); literal(candidate.id, "amm_v3_only", "risk selection candidate.id"); literal(candidate.value, "v3", "risk selection candidate.value");
  const validation = record(validationValue, "risk validation"); literal(validation.verdict, "internal_validation_pass", "risk validation.verdict"); literal(validation.heldOutDataRead, false, "risk validation.heldOutDataRead");
}

function validateBindings(paths: Required<SelectDirectionalHeldoutInput>, snapshots: Readonly<Record<string, Snapshot>>, policy: Policy, freeze: Freeze): void {
  if (freeze.policySha256 !== snapshots[paths.heldoutPolicyPath]!.sha256) throw new Error("Held-out policy freeze hash mismatch");
  const bindings: Array<[string, string]> = [
    [paths.regimeDatabasePath, "regimeDatabaseSha256"], [paths.regimeReportPath, "regimeReportSha256"], [paths.gateCandidatesPath, "gateCandidatesSha256"],
    [paths.developmentAttributionPath, "developmentAttributionSha256"], [paths.riskVetoSelectionPath, "riskVetoSelectionSha256"], [paths.riskVetoValidationPath, "riskVetoValidationSha256"],
  ];
  for (const [path, key] of bindings) if (snapshots[path]!.sha256 !== policy.sourceHashes[key]) throw new Error(`Held-out source hash mismatch: ${key}`);
  const selector = resolve(freeze.selectorSourcePath); if (!existsSync(selector) || hashFile(selector) !== freeze.selectorSourceSha256) throw new Error("Held-out selector source drift");
}

function validateDatabaseReport(database: DatabaseSync, report: Readonly<Record<string, unknown>>): void { const row = database.prepare("SELECT value_json FROM build_metadata WHERE key = ?").get("report") as { value_json: string } | undefined; if (row === undefined || JSON.stringify(JSON.parse(row.value_json)) !== JSON.stringify(report)) throw new Error("Regime database report binding mismatch"); }
function validateRow(row: DirectionalRegimeSelectionRow): void { if (!ADDRESS.test(row.pool_address) || !ADDRESS.test(row.token_address) || (row.amm_version !== "v2" && row.amm_version !== "v3") || (row.rank !== 1 && row.rank !== 2) || row.first_swap_block >= row.decision_block || row.launch_age_blocks !== row.decision_block - row.first_swap_block || row.recency_blocks <= 0 || row.short_swaps <= 0 || row.short_buys <= 0) throw new Error("Invalid causal regime row"); }
function sqliteDataVersion(database: DatabaseSync): number { return Number((database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version); }
function snapshot(path: string): Snapshot { if (!existsSync(path)) throw new Error(`Source does not exist: ${path}`); const bytes = readFileSync(path); let value: unknown; try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { if (path.endsWith(".sqlite")) value = null; else throw new Error(`Source is not JSON: ${path}`); } return { path, value, sha256: hashBytes(bytes), identity: statIdentity(path) }; }
function assertDistinct(sources: readonly string[], output: string): void { if (new Set(sources.map((path) => resolve(path))).size !== sources.length) throw new Error("Held-out sources must be distinct"); if (sources.some((path) => sameFile(path, output))) throw new Error("Held-out output may not overwrite a source"); }
function sameFile(left: string, right: string): boolean { if (resolve(left) === resolve(right)) return true; if (!existsSync(left) || !existsSync(right)) return false; return realpathSync(left) === realpathSync(right); }
function assertStable(row: Snapshot): void { if (row.identity !== statIdentity(row.path) || row.sha256 !== hashFile(row.path)) throw new Error(`Source changed during held-out selection: ${row.path}`); }
function statIdentity(path: string): string { const stat = statSync(path); return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function hashFile(path: string): string { return hashBytes(readFileSync(path)); }
function hashBytes(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function hashText(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown, field: string): Readonly<Record<string, unknown>> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`); return value as Readonly<Record<string, unknown>>; }
function literal<T extends string | number | boolean>(value: unknown, expected: T, field: string): T { if (value !== expected) throw new Error(`${field} must equal ${String(expected)}`); return expected; }
function nonEmptyString(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${field} must be non-empty`); return value; }
function positiveInteger(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be positive`); return value as number; }
function digest(value: unknown, field: string): string { if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`${field} must be SHA-256`); return value; }

export function main(): void {
  const [regimeDatabasePath, regimeReportPath, gateCandidatesPath, developmentAttributionPath, riskVetoSelectionPath, riskVetoValidationPath, heldoutPolicyPath, implementationFreezePath, outputPath] = process.argv.slice(2);
  if ([regimeDatabasePath, regimeReportPath, gateCandidatesPath, developmentAttributionPath, riskVetoSelectionPath, riskVetoValidationPath, heldoutPolicyPath, implementationFreezePath, outputPath].some((value) => value === undefined)) throw new Error("Usage: select-directional-regime-heldout <regime-db> <regime-report> <gate-candidates> <development-attribution> <risk-selection> <risk-validation> <policy> <freeze> <output>");
  const report = selectDirectionalRegimeHeldout({ regimeDatabasePath: regimeDatabasePath!, regimeReportPath: regimeReportPath!, gateCandidatesPath: gateCandidatesPath!, developmentAttributionPath: developmentAttributionPath!, riskVetoSelectionPath: riskVetoSelectionPath!, riskVetoValidationPath: riskVetoValidationPath!, heldoutPolicyPath: heldoutPolicyPath!, implementationFreezePath: implementationFreezePath!, outputPath: outputPath! });
  console.log(JSON.stringify({ verdict: report.verdict, feasibility: report.feasibility, pairIdentitySha256: report.pairIdentitySha256 }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
