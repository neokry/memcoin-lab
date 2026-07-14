import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_ID } from "../constants.js";

const SHA256 = /^[0-9a-f]{64}$/u;
const ADDRESS = /^0x[0-9a-f]{40}$/u;

export interface GateProfile {
  readonly id: string;
  readonly minimumLeaderBuyFlowRaw: string;
  readonly minimumLeaderMarketBuyShareBps: number;
  readonly minimumLeaderToSecondBuyFlowBps: number;
  readonly minimumMarketBuyShareBps: number;
  readonly minimumLeaderPersistenceEpochs: number;
  readonly minimumShortBuyShareBps: number;
  readonly minimumShortSwaps: number;
  readonly minimumShortRecipients: number;
  readonly maximumRecencyBlocks: number;
  readonly minimumBuyRateAccelerationBps: number;
  readonly allowZeroBaselineBuyFlow: boolean;
}

export interface GateCandidatesConfig {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly featureFoundation: {
    readonly configurationPath: string;
    readonly configurationSha256: string;
    readonly builderSourcePath: string;
    readonly builderSourceSha256: string;
    readonly activityDatabaseSha256: string;
  };
  readonly chronology: {
    readonly developmentStartBlock: number;
    readonly developmentEndBlock: number;
    readonly heldOutEmbargoBlocks: number;
    readonly firstHeldOutDecisionBlock: number;
    readonly lastAvailableDecisionBlock: number;
    readonly forbidHeldOutFeatureFeasibilityInspection: true;
    readonly forbidAnyOutcomeOrReturnInput: true;
  };
  readonly casePolicy: {
    readonly signalMemberRank: 1;
    readonly sameEpochControlRank: 2;
    readonly minimumDecisionSpacingBlocks: number;
    readonly permanentTokenReuseBan: true;
    readonly maximumDevelopmentSignals: number;
    readonly minimumDevelopmentSignalsForEligibility: number;
    readonly maximumSignalsPerEpoch: 1;
    readonly forbidThresholdInterpolation: true;
    readonly forbidRankFallthrough: true;
  };
  readonly profiles: readonly GateProfile[];
}

export interface DirectionalDevelopmentSelectionFreeze {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly status: "frozen_before_any_directional_regime_entry_exit_or_return_query";
  readonly sources: {
    readonly regimeDatabaseSha256: string;
    readonly regimeReportSha256: string;
    readonly gateCandidatesSha256: string;
    readonly featureConfigurationSha256: string;
    readonly featureBuilderSourceSha256: string;
    readonly selectorSourceSha256: string;
  };
  readonly chosenProfileId: string;
  readonly expectedFeasibility: readonly {
    readonly id: string;
    readonly gatePassingEpochs: number;
    readonly emittedPairs: number;
  }[];
  readonly expectedDevelopmentPairs: number;
}

export interface DirectionalRegimeSelectionRow {
  readonly decision_block: number;
  readonly market_buy_share_bps: number;
  readonly leader_market_buy_share_bps: number | null;
  readonly leader_to_second_buy_flow_bps: number | null;
  readonly leader_persistence_epochs: number;
  readonly rank: number;
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: string;
  readonly created_block: number;
  readonly first_swap_block: number;
  readonly launch_age_blocks: number;
  readonly recency_blocks: number;
  readonly short_swaps: number;
  readonly short_buys: number;
  readonly short_sells: number;
  readonly short_recipients: number;
  readonly short_buy_quote_raw: string;
  readonly short_sell_quote_raw: string;
  readonly short_net_quote_raw: string;
  readonly short_buy_share_bps: number;
  readonly short_market_buy_share_bps: number;
  readonly baseline_swaps: number;
  readonly baseline_buys: number;
  readonly baseline_sells: number;
  readonly baseline_recipients: number;
  readonly baseline_buy_quote_raw: string;
  readonly baseline_sell_quote_raw: string;
  readonly buy_rate_acceleration_bps: number | null;
  readonly route_count: number;
}

export interface DirectionalDevelopmentMember {
  readonly caseId: string;
  readonly role: "signal" | "same_epoch_rank_two_control";
  readonly originalRank: 1 | 2;
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly firstSwapBlock: number;
  readonly launchAgeBlocks: number;
  readonly recencyBlocks: number;
  readonly shortSwaps: number;
  readonly shortBuys: number;
  readonly shortSells: number;
  readonly shortRecipients: number;
  readonly shortBuyQuoteRaw: string;
  readonly shortSellQuoteRaw: string;
  readonly shortNetQuoteRaw: string;
  readonly shortBuyShareBps: number;
  readonly shortMarketBuyShareBps: number;
  readonly baselineSwaps: number;
  readonly baselineBuys: number;
  readonly baselineSells: number;
  readonly baselineRecipients: number;
  readonly baselineBuyQuoteRaw: string;
  readonly baselineSellQuoteRaw: string;
  readonly buyRateAccelerationBps: number | null;
  readonly routeCount: number;
}

export interface DirectionalDevelopmentPair {
  readonly pairId: string;
  readonly decisionBlock: number;
  readonly featureCutoffBlock: number;
  readonly entryBlock: number;
  readonly marketBuyShareBps: number;
  readonly leaderMarketBuyShareBps: number;
  readonly leaderToSecondBuyFlowBps: number;
  readonly leaderPersistenceEpochs: number;
  readonly members: readonly [DirectionalDevelopmentMember, DirectionalDevelopmentMember];
}

export interface FeasibilityResult {
  readonly id: string;
  readonly developmentEpochs: number;
  readonly gatePassingEpochs: number;
  readonly missingControl: number;
  readonly spacingSkipped: number;
  readonly reuseSkipped: number;
  readonly emittedPairs: number;
  readonly earliestDecisionBlock: number | null;
  readonly latestDecisionBlock: number | null;
}

export interface DirectionalDevelopmentSelectionReport {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly developmentOnly: true;
  readonly containsOutcomeData: false;
  readonly sources: {
    readonly regimeDatabasePath: string;
    readonly regimeDatabaseSha256: string;
    readonly regimeReportPath: string;
    readonly regimeReportSha256: string;
    readonly gateCandidatesPath: string;
    readonly gateCandidatesSha256: string;
    readonly selectionFreezePath: string;
    readonly selectionFreezeSha256: string;
  };
  readonly chronology: GateCandidatesConfig["chronology"];
  readonly casePolicy: GateCandidatesConfig["casePolicy"];
  readonly feasibility: readonly FeasibilityResult[];
  readonly chosenProfile: GateProfile;
  readonly pairCount: number;
  readonly caseCount: number;
  readonly pairIdentitySha256: string;
  readonly pairs: readonly DirectionalDevelopmentPair[];
}

export interface SelectDirectionalRegimeDevelopmentInput {
  readonly regimeDatabasePath: string;
  readonly regimeReportPath: string;
  readonly gateCandidatesPath: string;
  readonly selectionFreezePath: string;
  readonly outputPath: string;
}

export function selectDirectionalRegimeDevelopment(
  input: SelectDirectionalRegimeDevelopmentInput,
): DirectionalDevelopmentSelectionReport {
  const paths = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value)])) as unknown as {
    [K in keyof SelectDirectionalRegimeDevelopmentInput]: string;
  };
  const sourcePaths = [
    paths.regimeDatabasePath,
    paths.regimeReportPath,
    paths.gateCandidatesPath,
    paths.selectionFreezePath,
  ];
  assertDistinctArtifacts(sourcePaths, [paths.outputPath]);
  const identities = new Map(sourcePaths.map((path) => [path, statIdentity(path)]));
  const hashes = new Map(sourcePaths.map((path) => [path, sha256File(path)]));
  const gate = parseGateConfig(JSON.parse(readFileSync(paths.gateCandidatesPath, "utf8")) as unknown);
  const freeze = parseSelectionFreeze(JSON.parse(readFileSync(paths.selectionFreezePath, "utf8")) as unknown);
  const regimeReport = parseObject(JSON.parse(readFileSync(paths.regimeReportPath, "utf8")) as unknown, "regime report");
  validateBindings({ paths, hashes, gate, freeze, regimeReport });

  const database = new DatabaseSync(paths.regimeDatabasePath, { readOnly: true });
  let report: DirectionalDevelopmentSelectionReport;
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;");
    const dataVersion = sqliteDataVersion(database);
    validateDatabaseReport(database, regimeReport);
    const rows = readDevelopmentRows(database, gate);
    const evaluations = gate.profiles.map((profile) => evaluateDirectionalGateProfile(rows, profile, gate));
    const chosen = evaluations.find((item) =>
      item.pairs.length >= gate.casePolicy.minimumDevelopmentSignalsForEligibility);
    if (chosen === undefined) throw new Error("No preregistered gate profile met development feasibility");
    if (chosen.profile.id !== freeze.chosenProfileId) throw new Error("Frozen chosen profile does not match recomputed feasibility order");
    validateExpectedFeasibility(evaluations, freeze);
    if (chosen.pairs.length !== freeze.expectedDevelopmentPairs) {
      throw new Error("Frozen development pair count does not match recomputed selection");
    }
    const pairIdentitySha256 = sha256Text(JSON.stringify(chosen.pairs));
    report = {
      schemaVersion: 1,
      chainId: CHAIN_ID,
      generatedAt: Date.now(),
      developmentOnly: true,
      containsOutcomeData: false,
      sources: {
        regimeDatabasePath: paths.regimeDatabasePath,
        regimeDatabaseSha256: hashes.get(paths.regimeDatabasePath)!,
        regimeReportPath: paths.regimeReportPath,
        regimeReportSha256: hashes.get(paths.regimeReportPath)!,
        gateCandidatesPath: paths.gateCandidatesPath,
        gateCandidatesSha256: hashes.get(paths.gateCandidatesPath)!,
        selectionFreezePath: paths.selectionFreezePath,
        selectionFreezeSha256: hashes.get(paths.selectionFreezePath)!,
      },
      chronology: gate.chronology,
      casePolicy: gate.casePolicy,
      feasibility: evaluations.map((item) => item.summary),
      chosenProfile: chosen.profile,
      pairCount: chosen.pairs.length,
      caseCount: chosen.pairs.length * 2,
      pairIdentitySha256,
      pairs: chosen.pairs,
    };
    if (sqliteDataVersion(database) !== dataVersion) throw new Error("Regime database changed during selection");
  } finally {
    database.close();
  }
  for (const path of sourcePaths) {
    if (statIdentity(path) !== identities.get(path)) throw new Error(`Source changed during selection: ${path}`);
  }
  writeJsonAtomic(paths.outputPath, report);
  return report;
}

function readDevelopmentRows(database: DatabaseSync, gate: GateCandidatesConfig): DirectionalRegimeSelectionRow[] {
  const rows = database.prepare(`
    SELECT e.decision_block, e.market_buy_share_bps,
      e.leader_market_buy_share_bps, e.leader_to_second_buy_flow_bps,
      e.leader_persistence_epochs, m.rank, m.pool_address, m.token_address,
      m.amm_version, m.created_block, m.first_swap_block, m.launch_age_blocks,
      m.recency_blocks, m.short_swaps, m.short_buys, m.short_sells,
      m.short_recipients, m.short_buy_quote_raw, m.short_sell_quote_raw,
      m.short_net_quote_raw, m.short_buy_share_bps,
      m.short_market_buy_share_bps, m.baseline_swaps, m.baseline_buys,
      m.baseline_sells, m.baseline_recipients, m.baseline_buy_quote_raw,
      m.baseline_sell_quote_raw, m.buy_rate_acceleration_bps, m.route_count
    FROM regime_epochs e JOIN regime_members m ON m.decision_block = e.decision_block
    WHERE e.decision_block BETWEEN ? AND ? AND m.rank IN (1, 2)
    ORDER BY e.decision_block, m.rank
  `).all(
    gate.chronology.developmentStartBlock,
    gate.chronology.developmentEndBlock,
  ) as unknown as DirectionalRegimeSelectionRow[];
  for (const row of rows) validateEpochRow(row);
  return rows;
}

export function evaluateDirectionalGateProfile(
  rows: readonly DirectionalRegimeSelectionRow[],
  profile: GateProfile,
  gate: GateCandidatesConfig,
): { readonly profile: GateProfile; readonly summary: FeasibilityResult; readonly pairs: readonly DirectionalDevelopmentPair[] } {
  const byBlock = new Map<number, DirectionalRegimeSelectionRow[]>();
  for (const row of rows) {
    const members = byBlock.get(row.decision_block) ?? [];
    members.push(row);
    byBlock.set(row.decision_block, members);
  }
  const usedTokens = new Set<string>();
  const pairs: DirectionalDevelopmentPair[] = [];
  let gatePassingEpochs = 0;
  let missingControl = 0;
  let spacingSkipped = 0;
  let reuseSkipped = 0;
  let lastDecisionBlock: number | null = null;
  for (const [decisionBlock, members] of byBlock) {
    const signal = members.find((row) => row.rank === gate.casePolicy.signalMemberRank);
    if (signal === undefined || !passesDirectionalGate(signal, profile)) continue;
    gatePassingEpochs += 1;
    const control = members.find((row) => row.rank === gate.casePolicy.sameEpochControlRank);
    if (control === undefined) {
      missingControl += 1;
      continue;
    }
    if (lastDecisionBlock !== null
      && decisionBlock - lastDecisionBlock < gate.casePolicy.minimumDecisionSpacingBlocks) {
      spacingSkipped += 1;
      continue;
    }
    if (usedTokens.has(signal.token_address) || usedTokens.has(control.token_address)) {
      reuseSkipped += 1;
      continue;
    }
    usedTokens.add(signal.token_address);
    usedTokens.add(control.token_address);
    lastDecisionBlock = decisionBlock;
    pairs.push(makePair(signal, control));
    if (pairs.length === gate.casePolicy.maximumDevelopmentSignals) break;
  }
  return {
    profile,
    summary: {
      id: profile.id,
      developmentEpochs: byBlock.size,
      gatePassingEpochs,
      missingControl,
      spacingSkipped,
      reuseSkipped,
      emittedPairs: pairs.length,
      earliestDecisionBlock: pairs[0]?.decisionBlock ?? null,
      latestDecisionBlock: pairs.at(-1)?.decisionBlock ?? null,
    },
    pairs,
  };
}

export function passesDirectionalGate(row: DirectionalRegimeSelectionRow, profile: GateProfile): boolean {
  return BigInt(row.short_buy_quote_raw) >= BigInt(profile.minimumLeaderBuyFlowRaw)
    && row.leader_market_buy_share_bps !== null
    && row.leader_market_buy_share_bps >= profile.minimumLeaderMarketBuyShareBps
    && row.leader_to_second_buy_flow_bps !== null
    && row.leader_to_second_buy_flow_bps >= profile.minimumLeaderToSecondBuyFlowBps
    && row.market_buy_share_bps >= profile.minimumMarketBuyShareBps
    && row.leader_persistence_epochs >= profile.minimumLeaderPersistenceEpochs
    && row.short_buy_share_bps >= profile.minimumShortBuyShareBps
    && row.short_swaps >= profile.minimumShortSwaps
    && row.short_recipients >= profile.minimumShortRecipients
    && row.recency_blocks <= profile.maximumRecencyBlocks
    && (BigInt(row.baseline_buy_quote_raw) === 0n
      ? profile.allowZeroBaselineBuyFlow
      : row.buy_rate_acceleration_bps !== null
        && row.buy_rate_acceleration_bps >= profile.minimumBuyRateAccelerationBps);
}

function makePair(signal: DirectionalRegimeSelectionRow, control: DirectionalRegimeSelectionRow): DirectionalDevelopmentPair {
  if (signal.decision_block !== control.decision_block || signal.rank !== 1 || control.rank !== 2) {
    throw new Error("Directional pair membership mismatch");
  }
  if (signal.leader_market_buy_share_bps === null || signal.leader_to_second_buy_flow_bps === null) {
    throw new Error("Directional signal is missing leader concentration evidence");
  }
  const pairId = `directional-development-${signal.decision_block}`;
  return {
    pairId,
    decisionBlock: signal.decision_block,
    featureCutoffBlock: signal.decision_block - 1,
    entryBlock: signal.decision_block,
    marketBuyShareBps: signal.market_buy_share_bps,
    leaderMarketBuyShareBps: signal.leader_market_buy_share_bps,
    leaderToSecondBuyFlowBps: signal.leader_to_second_buy_flow_bps,
    leaderPersistenceEpochs: signal.leader_persistence_epochs,
    members: [
      makeMember(signal, `${pairId}-signal`, "signal", 1),
      makeMember(control, `${pairId}-control`, "same_epoch_rank_two_control", 2),
    ],
  };
}

function makeMember(
  row: DirectionalRegimeSelectionRow,
  caseId: string,
  role: DirectionalDevelopmentMember["role"],
  originalRank: 1 | 2,
): DirectionalDevelopmentMember {
  return {
    caseId,
    role,
    originalRank,
    poolAddress: row.pool_address,
    tokenAddress: row.token_address,
    ammVersion: row.amm_version as "v2" | "v3",
    createdBlock: row.created_block,
    firstSwapBlock: row.first_swap_block,
    launchAgeBlocks: row.launch_age_blocks,
    recencyBlocks: row.recency_blocks,
    shortSwaps: row.short_swaps,
    shortBuys: row.short_buys,
    shortSells: row.short_sells,
    shortRecipients: row.short_recipients,
    shortBuyQuoteRaw: row.short_buy_quote_raw,
    shortSellQuoteRaw: row.short_sell_quote_raw,
    shortNetQuoteRaw: row.short_net_quote_raw,
    shortBuyShareBps: row.short_buy_share_bps,
    shortMarketBuyShareBps: row.short_market_buy_share_bps,
    baselineSwaps: row.baseline_swaps,
    baselineBuys: row.baseline_buys,
    baselineSells: row.baseline_sells,
    baselineRecipients: row.baseline_recipients,
    baselineBuyQuoteRaw: row.baseline_buy_quote_raw,
    baselineSellQuoteRaw: row.baseline_sell_quote_raw,
    buyRateAccelerationBps: row.buy_rate_acceleration_bps,
    routeCount: row.route_count,
  };
}

function validateBindings(input: {
  readonly paths: { [K in keyof SelectDirectionalRegimeDevelopmentInput]: string };
  readonly hashes: ReadonlyMap<string, string>;
  readonly gate: GateCandidatesConfig;
  readonly freeze: DirectionalDevelopmentSelectionFreeze;
  readonly regimeReport: Record<string, unknown>;
}): void {
  const { paths, hashes, gate, freeze, regimeReport } = input;
  const expected = freeze.sources;
  for (const [path, digest, label] of [
    [paths.regimeDatabasePath, expected.regimeDatabaseSha256, "regime database"],
    [paths.regimeReportPath, expected.regimeReportSha256, "regime report"],
    [paths.gateCandidatesPath, expected.gateCandidatesSha256, "gate candidates"],
  ] as const) {
    if (hashes.get(path) !== digest) throw new Error(`${label} hash does not match selection freeze`);
  }
  const featureConfigPath = resolve(dirname(paths.gateCandidatesPath), "..", gate.featureFoundation.configurationPath);
  const builderSourcePath = resolve(dirname(paths.gateCandidatesPath), "..", gate.featureFoundation.builderSourcePath);
  if (sha256File(featureConfigPath) !== gate.featureFoundation.configurationSha256
    || gate.featureFoundation.configurationSha256 !== expected.featureConfigurationSha256) {
    throw new Error("Feature configuration binding mismatch");
  }
  if (sha256File(builderSourcePath) !== gate.featureFoundation.builderSourceSha256
    || gate.featureFoundation.builderSourceSha256 !== expected.featureBuilderSourceSha256) {
    throw new Error("Feature builder source binding mismatch");
  }
  const selectorSourcePath = resolve(
    dirname(paths.selectionFreezePath),
    "..",
    "src/research/select-directional-regime-development.ts",
  );
  if (sha256File(selectorSourcePath) !== expected.selectorSourceSha256) {
    throw new Error("Development selector source binding mismatch");
  }
  const source = parseObject(regimeReport.sources, "regime report sources");
  const activity = parseObject(source.activityDatabase, "regime activity source");
  if (activity.sha256 !== gate.featureFoundation.activityDatabaseSha256) {
    throw new Error("Regime report activity source mismatch");
  }
}

function validateDatabaseReport(database: DatabaseSync, report: Record<string, unknown>): void {
  const row = database.prepare("SELECT value_json FROM build_metadata WHERE key = ?").get("report") as { value_json: string } | undefined;
  if (row === undefined || JSON.stringify(JSON.parse(row.value_json)) !== JSON.stringify(report)) {
    throw new Error("Regime database embedded report does not match report artifact");
  }
}

function validateExpectedFeasibility(
  evaluations: readonly { readonly summary: FeasibilityResult }[],
  freeze: DirectionalDevelopmentSelectionFreeze,
): void {
  if (evaluations.length !== freeze.expectedFeasibility.length) throw new Error("Frozen feasibility profile count mismatch");
  for (let index = 0; index < evaluations.length; index += 1) {
    const actual = evaluations[index]!.summary;
    const expected = freeze.expectedFeasibility[index]!;
    if (actual.id !== expected.id
      || actual.gatePassingEpochs !== expected.gatePassingEpochs
      || actual.emittedPairs !== expected.emittedPairs) {
      throw new Error(`Frozen feasibility mismatch for profile ${expected.id}`);
    }
  }
}

function parseGateConfig(value: unknown): GateCandidatesConfig {
  const config = parseObject(value, "gate candidates") as unknown as GateCandidatesConfig;
  if (config.schemaVersion !== 1 || config.chainId !== CHAIN_ID) throw new Error("Invalid gate candidates identity");
  if (config.chronology.forbidHeldOutFeatureFeasibilityInspection !== true
    || config.chronology.forbidAnyOutcomeOrReturnInput !== true
    || config.casePolicy.signalMemberRank !== 1
    || config.casePolicy.sameEpochControlRank !== 2
    || config.casePolicy.permanentTokenReuseBan !== true
    || config.casePolicy.maximumSignalsPerEpoch !== 1
    || config.casePolicy.forbidThresholdInterpolation !== true
    || config.casePolicy.forbidRankFallthrough !== true) {
    throw new Error("Gate candidates safety policy mismatch");
  }
  if (!Array.isArray(config.profiles) || config.profiles.length === 0) throw new Error("Gate candidates contain no profiles");
  for (const profile of config.profiles) {
    if (!/^[a-z][a-z0-9-]*$/u.test(profile.id) || !/^[0-9]+$/u.test(profile.minimumLeaderBuyFlowRaw)) {
      throw new Error("Malformed gate profile");
    }
  }
  return config;
}

function parseSelectionFreeze(value: unknown): DirectionalDevelopmentSelectionFreeze {
  const freeze = parseObject(value, "selection freeze") as unknown as DirectionalDevelopmentSelectionFreeze;
  if (freeze.schemaVersion !== 1 || freeze.chainId !== CHAIN_ID
    || freeze.status !== "frozen_before_any_directional_regime_entry_exit_or_return_query"
    || !Array.isArray(freeze.expectedFeasibility)) throw new Error("Invalid selection freeze identity");
  for (const digest of Object.values(freeze.sources)) {
    if (!SHA256.test(digest)) throw new Error("Selection freeze contains an invalid SHA-256");
  }
  return freeze;
}

function validateEpochRow(row: DirectionalRegimeSelectionRow): void {
  for (const address of [row.pool_address, row.token_address]) {
    if (!ADDRESS.test(address)) throw new Error("Regime row contains an invalid address");
  }
  if (row.amm_version !== "v2" && row.amm_version !== "v3") throw new Error("Regime row contains an invalid AMM version");
  if (row.rank !== 1 && row.rank !== 2) throw new Error("Regime row contains an unexpected rank");
  if (row.first_swap_block >= row.decision_block || row.launch_age_blocks !== row.decision_block - row.first_swap_block
    || row.recency_blocks <= 0 || row.short_swaps <= 0 || row.short_buys <= 0) {
    throw new Error("Regime row violates causal feature invariants");
  }
  for (const value of [row.short_buy_quote_raw, row.short_sell_quote_raw, row.baseline_buy_quote_raw, row.baseline_sell_quote_raw]) {
    if (!/^[0-9]+$/u.test(value)) throw new Error("Regime row contains malformed raw flow");
  }
}

function parseObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function statIdentity(path: string): string {
  if (!existsSync(path)) throw new Error(`Source artifact does not exist: ${path}`);
  const stat = statSync(realpathSync(path));
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  for (const output of outputs) {
    for (const source of sources) {
      if (sameFile(output, source)) throw new Error("Output may not overwrite or alias a source artifact");
    }
  }
}

function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(realpathSync(left));
  const rightStat = statSync(realpathSync(right));
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

async function main(): Promise<void> {
  const [regimeDatabasePath, regimeReportPath, gateCandidatesPath, selectionFreezePath, outputPath] = process.argv.slice(2);
  if ([regimeDatabasePath, regimeReportPath, gateCandidatesPath, selectionFreezePath, outputPath].some((value) => value === undefined)) {
    throw new Error("Usage: select-directional-regime-development <regime.sqlite> <regime-report.json> <gate-candidates.json> <selection-freeze.json> <output.json>");
  }
  const report = selectDirectionalRegimeDevelopment({
    regimeDatabasePath: regimeDatabasePath!,
    regimeReportPath: regimeReportPath!,
    gateCandidatesPath: gateCandidatesPath!,
    selectionFreezePath: selectionFreezePath!,
    outputPath: outputPath!,
  });
  console.log(JSON.stringify({ pairCount: report.pairCount, chosenProfile: report.chosenProfile.id, pairIdentitySha256: report.pairIdentitySha256 }, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
