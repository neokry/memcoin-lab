import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../constants.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { canonicalJson, sha256File } from "./confirmatory-freeze.js";

const UNAVAILABLE = "unavailable_in_searcher_activity_index";
const SHA256 = /^[0-9a-f]{64}$/u;

export interface SearcherMatchCalipers {
  readonly requireSameAmmVersion: boolean;
  readonly maxPoolAgeBlocksDifference: number | null;
}

export interface ReplayHorizon {
  readonly key: string;
  readonly delayBlocks: number;
}

export type SearcherMechanismFeature =
  | "poolAgeBlocks"
  | "priorSwapsWindow"
  | "priorBuysWindow"
  | "priorSellsWindow"
  | "priorRoutingRecipientsWindow"
  | "buyShareBps"
  | "lastSwapRecencyBlocks";

export interface SearcherMechanismRule {
  readonly candidateAddress: string;
  readonly feature: SearcherMechanismFeature;
  readonly direction: "lte" | "gte";
  readonly threshold: number;
  readonly hypothesisProvenance: string;
  readonly tunedThroughBlock: number;
}

export interface SearcherMatchedReplayConfiguration {
  readonly generatedAt: number;
  readonly fixedQuoteAmountRaw: string;
  readonly maxControlsPerEvent: number;
  readonly deterministicSeed: string;
  readonly developmentEndBlock: number;
  readonly embargoBlocks: number;
  readonly calipersTunedThroughBlock: number;
  readonly mechanismRule: SearcherMechanismRule;
  readonly calipers: SearcherMatchCalipers;
  readonly horizons: readonly ReplayHorizon[];
}

type ChronologySplit = "development" | "evaluation";

export interface CausalActivityFeatures {
  readonly cutoffBlock: number;
  readonly poolAgeBlocks: number;
  readonly priorSwapsWindow: number;
  readonly priorBuysWindow: number;
  readonly priorSellsWindow: number;
  readonly priorRoutingRecipientsWindow: number;
  readonly buyShareBps: number;
  readonly lastSwapBlock: number;
  readonly lastSwapRecencyBlocks: number;
}

export interface MatchedEntryReplayCase {
  readonly caseId: string;
  readonly pairId: string;
  readonly role: "selected" | "skipped_control";
  readonly controlOrdinal: number | null;
  readonly chronologySplit: ChronologySplit;
  readonly actorAddress: Address;
  readonly choiceEventId: string;
  readonly actorTransactionHash: string;
  readonly actorTransactionIndex: number;
  readonly ammVersion: "v2" | "v3";
  readonly blockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly amountInRaw: string;
  readonly feeTier: null;
  readonly causalFeatures: CausalActivityFeatures;
  readonly sourceSampleScore: string | null;
  readonly liquidityStatus: "unresolved_activity_source_has_no_as_of_depth";
  readonly executabilityStatus: "unresolved_requires_exact_fixed_notional_replay";
  readonly feeTierStatus: "not_applicable_v2" | "unresolved_activity_source_has_no_v3_fee_tier";
  readonly oracleInputStatus: "ready_for_v2_exact_probe" | "blocked_pending_v3_fee_tier_enrichment";
}

export interface MatchedEntryReplayManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly fixedQuoteAmountRaw: string;
  readonly quoteAddress: Address;
  readonly cases: readonly MatchedEntryReplayCase[];
}

export interface MatchedExitReplayPlanCase {
  readonly caseId: string;
  readonly entryCaseId: string;
  readonly pairId: string;
  readonly role: "selected" | "skipped_control";
  readonly chronologySplit: ChronologySplit;
  readonly ammVersion: "v2" | "v3";
  readonly entryBlockNumber: number;
  readonly exitBlockNumber: number;
  readonly poolAddress: Address;
  readonly tokenAddress: Address;
  readonly quoteAddress: Address;
  readonly feeTier: null;
  readonly horizonKey: string;
  readonly tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw";
  readonly executabilityStatus: "unresolved_until_entry_and_exit_exact_replay";
}

export interface MatchedExitReplayPlanManifest {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly generatedAt: number;
  readonly cases: readonly MatchedExitReplayPlanCase[];
}

export interface SearcherMatchedReplaySelection {
  readonly entryManifest: MatchedEntryReplayManifest;
  readonly exitPlanManifest: MatchedExitReplayPlanManifest;
  readonly report: {
    readonly schemaVersion: 1;
    readonly chainId: typeof CHAIN_ID;
    readonly generatedAt: number;
    readonly source: {
      readonly controlsDatabasePath: string;
      readonly controlsDatabaseSha256: string;
      readonly controlsReportPath: string;
      readonly controlsReportSha256: string;
      readonly controlsReportGeneratedAt: number;
      readonly correctedEdgeReportPath: string;
      readonly correctedEdgeReportSha256: string;
      readonly correctedEdgeReportGeneratedAt: number;
      readonly correctedEdgeReportSchemaVersion: 2;
    };
    readonly configuration: SearcherMatchedReplayConfiguration;
    readonly methodology: {
      readonly causalCutoff: string;
      readonly mechanismEligibility: string;
      readonly matching: string;
      readonly tokenDeduplication: string;
      readonly chronology: string;
      readonly edgeReportUse: string;
      readonly replayBoundary: string;
    };
    readonly unresolved: readonly string[];
    readonly summary: {
      readonly sourceFlowEvents: number;
      readonly eligibleUnambiguousEvents: number;
      readonly emittedMatchedEvents: number;
      readonly emittedPairs: number;
      readonly entryCases: number;
      readonly exitPlanCases: number;
      readonly excludedAmbiguousRoutes: number;
      readonly excludedOtherActor: number;
      readonly excludedRuleMiss: number;
      readonly excludedEmbargoEvents: number;
      readonly excludedDuplicateSelectedTokens: number;
      readonly excludedWithoutCaliperControls: number;
      readonly excludedControlsOutsideCalipers: number;
      readonly excludedPreviouslyUsedControlTokens: number;
      readonly developmentPairs: number;
      readonly evaluationPairs: number;
    };
    readonly pairs: readonly {
      readonly pairId: string;
      readonly choiceEventId: string;
      readonly actorAddress: Address;
      readonly chronologySplit: ChronologySplit;
      readonly entryBlock: number;
      readonly selectedCaseId: string;
      readonly controlCaseIds: readonly string[];
    }[];
  };
}

interface ControlsReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly configuration: {
    readonly trailingWindowBlocks: number;
    readonly maxControls: number;
    readonly deterministicSeed: string;
  };
  readonly source: {
    readonly databasePath: string;
    readonly candidateAddresses: readonly string[];
  };
  readonly summary: {
    readonly choiceEvents: number;
    readonly flowConfirmationEvents: number;
    readonly eventsWithControls: number;
    readonly sampledControls: number;
  };
  readonly byCandidate: readonly { readonly address: string; readonly flowConfirmationEvents: number }[];
}

interface ChoiceRow {
  readonly event_id: string;
  readonly candidate_address: string;
  readonly transaction_hash: string;
  readonly entry_block: number;
  readonly entry_transaction_index: number;
  readonly token_address: string;
  readonly selected_pool_address: string;
  readonly selected_amm_version: "v2" | "v3";
  readonly selected_route_resolution: string;
  readonly selected_pool_count: number;
  readonly status: string;
  readonly trailing_window_blocks: number;
  readonly sampled_control_count: number;
  readonly liquidity_status: string;
  readonly executability_status: string;
  readonly fee_tier_status: string;
  readonly creation_transaction_ordering_status: string;
}

interface MemberRow {
  readonly event_id: string;
  readonly role: "selected" | "skipped_control";
  readonly ordinal: number;
  readonly token_address: string;
  readonly pool_address: string;
  readonly amm_version: "v2" | "v3";
  readonly created_block: number;
  readonly prior_swaps_window: number;
  readonly prior_buys_window: number;
  readonly prior_sells_window: number;
  readonly prior_event_recipients_window: number;
  readonly last_swap_block: number | null;
  readonly inclusion_status: string;
  readonly sample_score: string | null;
  readonly liquidity_status: string;
  readonly executability_status: string;
  readonly fee_tier_status: string;
  readonly creation_transaction_ordering_status: string;
}

interface ChoiceEvent {
  readonly row: ChoiceRow;
  readonly selected: MemberRow;
  readonly controls: readonly MemberRow[];
}

interface EdgeReport {
  readonly schemaVersion: 2;
  readonly generatedAt: number;
  readonly sourceDatabasePath: string;
  readonly candidateAddresses: readonly string[];
  readonly episodes: readonly unknown[];
}

export async function selectSearcherMatchedReplay(input: {
  readonly controlsDatabasePath: string;
  readonly controlsReportPath: string;
  readonly correctedEdgeReportPath: string;
  readonly configuration: SearcherMatchedReplayConfiguration;
  readonly entryManifestOutputPath?: string;
  readonly exitPlanOutputPath?: string;
  readonly reportOutputPath?: string;
}): Promise<SearcherMatchedReplaySelection> {
  validateConfiguration(input.configuration);
  const controlsDatabasePath = resolve(input.controlsDatabasePath);
  const controlsReportPath = resolve(input.controlsReportPath);
  const edgeReportPath = resolve(input.correctedEdgeReportPath);
  const outputPaths = [input.entryManifestOutputPath, input.exitPlanOutputPath, input.reportOutputPath]
    .filter((value): value is string => value !== undefined).map((value) => resolve(value));
  const sourcePaths = [controlsDatabasePath, controlsReportPath, edgeReportPath];
  if (new Set(outputPaths).size !== outputPaths.length || outputPaths.some((path) => sourcePaths.includes(path))) {
    throw new Error("Matched replay outputs must be distinct and may not overwrite source artifacts");
  }

  const databaseBefore = statIdentity(controlsDatabasePath);
  const [databaseSha256, controlsReportSha256, edgeReportSha256] = await Promise.all([
    sha256File(controlsDatabasePath), sha256File(controlsReportPath), sha256File(edgeReportPath),
  ]);
  const controlsReport = parseControlsReport(readJson(controlsReportPath, "controls report"));
  const edgeReport = parseEdgeReport(readJson(edgeReportPath, "corrected edge report"));
  validateCrossSourceProvenance(controlsReport, edgeReport, input.configuration);

  const database = new DatabaseSync(controlsDatabasePath, { readOnly: true });
  let events: readonly ChoiceEvent[];
  try {
    database.exec("PRAGMA query_only = ON");
    validateControlsDatabase(database, controlsReport);
    events = readChoiceEvents(database);
  } finally {
    database.close();
  }
  if (statIdentity(controlsDatabasePath) !== databaseBefore) {
    throw new Error("Source mismatch: controls database changed while the selector was reading it");
  }

  const selected = matchEvents(events, input.configuration);
  const entryCases = selected.pairs.flatMap((pair) => [pair.selected, ...pair.controls]);
  const entryManifest: MatchedEntryReplayManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.configuration.generatedAt,
    fixedQuoteAmountRaw: input.configuration.fixedQuoteAmountRaw,
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    cases: entryCases,
  };
  const exitCases = entryCases.flatMap((entry): MatchedExitReplayPlanCase[] =>
    input.configuration.horizons.map((horizon) => ({
      caseId: `${entry.caseId}-exit-${horizon.key}`,
      entryCaseId: entry.caseId,
      pairId: entry.pairId,
      role: entry.role,
      chronologySplit: entry.chronologySplit,
      ammVersion: entry.ammVersion,
      entryBlockNumber: entry.blockNumber,
      exitBlockNumber: safeAdd(entry.blockNumber, horizon.delayBlocks, `${entry.caseId}/${horizon.key}`),
      poolAddress: entry.poolAddress,
      tokenAddress: entry.tokenAddress,
      quoteAddress: entry.quoteAddress,
      feeTier: null,
      horizonKey: horizon.key,
      tokenAmountRawSource: "entry_replay_result.tokenReceivedRaw",
      executabilityStatus: "unresolved_until_entry_and_exit_exact_replay",
    })));
  const exitPlanManifest: MatchedExitReplayPlanManifest = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.configuration.generatedAt,
    cases: exitCases,
  };
  const report: SearcherMatchedReplaySelection["report"] = {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    generatedAt: input.configuration.generatedAt,
    source: {
      controlsDatabasePath,
      controlsDatabaseSha256: databaseSha256,
      controlsReportPath,
      controlsReportSha256,
      controlsReportGeneratedAt: controlsReport.generatedAt,
      correctedEdgeReportPath: edgeReportPath,
      correctedEdgeReportSha256: edgeReportSha256,
      correctedEdgeReportGeneratedAt: edgeReport.generatedAt,
      correctedEdgeReportSchemaVersion: 2,
    },
    configuration: input.configuration,
    methodology: {
      causalCutoff: "Every matching feature is read from the activity-control state through block b-1. Member last-swap and creation blocks must be strictly earlier than entry block b.",
      mechanismEligibility: `Only choice events for ${getAddress(input.configuration.mechanismRule.candidateAddress)} whose selected member satisfies the frozen b-1 rule ${input.configuration.mechanismRule.feature} ${input.configuration.mechanismRule.direction} ${input.configuration.mechanismRule.threshold} are eligible. The rule was frozen through block ${input.configuration.mechanismRule.tunedThroughBlock} with provenance ${JSON.stringify(input.configuration.mechanismRule.hypothesisProvenance)}. Skipped controls are not required to satisfy, approximate, or rank on the mechanism rule.`,
      matching: input.configuration.calipers.maxPoolAgeBlocksDifference === null
        ? "After selected-member rule eligibility, greedy contemporaneous nuisance matching requires configured AMM-version common support, then uses deterministic SHA-256 tie-breaking and source ordinal. Controls need not satisfy the mechanism rule. Outcomes are never read."
        : "After selected-member rule eligibility, greedy contemporaneous nuisance matching uses AMM version and pool-age calipers, then normalized pool-age distance, deterministic SHA-256 tie-breaking, and source ordinal. Controls need not satisfy the mechanism rule. Outcomes are never read.",
      tokenDeduplication: "Events are processed chronologically. A token may appear at most once across all emitted selected and control cases; later selected-token events and already-used control tokens are excluded.",
      chronology: `Calipers may be tuned only through block ${input.configuration.calipersTunedThroughBlock}. Blocks after ${input.configuration.developmentEndBlock} through ${input.configuration.developmentEndBlock + input.configuration.embargoBlocks} are excluded; later cases are evaluation cases.`,
      edgeReportUse: "The corrected schema-v2 edge report is validated and hashed for provenance only. Its episodes, profitability labels, returns, holding periods, and exits do not affect eligibility, matching, ranking, or replay horizons.",
      replayBoundary: "The entry artifact freezes equal WETH raw notional and entry block. The exit plan freezes block horizons and obtains tokenAmountRaw only from the corresponding entry replay result.",
    },
    unresolved: [
      "Historical as-of liquidity and fixed-notional price impact are absent from the activity controls and remain unresolved until exact replay.",
      "Activity membership is not proof that a skipped pool was executable at the requested notional.",
      "V3 fee tiers are absent from the controls artifact; V3 cases are blocked until fee-tier enrichment from causal chain state.",
      "Pool creation transaction ordering, as-of duplicate routes, actor inventory, and risk state are not resolved by this first-stage selector.",
    ],
    summary: {
      sourceFlowEvents: controlsReport.summary.flowConfirmationEvents,
      eligibleUnambiguousEvents: events.filter((event) => event.row.selected_route_resolution === "single_pool" && event.row.selected_pool_count === 1).length,
      emittedMatchedEvents: selected.pairs.length,
      emittedPairs: selected.pairs.reduce((sum, pair) => sum + pair.controls.length, 0),
      entryCases: entryCases.length,
      exitPlanCases: exitCases.length,
      ...selected.exclusions,
      developmentPairs: selected.pairs.filter((pair) => pair.split === "development").reduce((sum, pair) => sum + pair.controls.length, 0),
      evaluationPairs: selected.pairs.filter((pair) => pair.split === "evaluation").reduce((sum, pair) => sum + pair.controls.length, 0),
    },
    pairs: selected.pairs.map((pair) => ({
      pairId: pair.pairId,
      choiceEventId: pair.event.row.event_id,
      actorAddress: getAddress(pair.event.row.candidate_address),
      chronologySplit: pair.split,
      entryBlock: pair.event.row.entry_block,
      selectedCaseId: pair.selected.caseId,
      controlCaseIds: pair.controls.map((control) => control.caseId),
    })),
  };

  if (input.entryManifestOutputPath !== undefined) writeJsonAtomic(resolve(input.entryManifestOutputPath), entryManifest);
  if (input.exitPlanOutputPath !== undefined) writeJsonAtomic(resolve(input.exitPlanOutputPath), exitPlanManifest);
  if (input.reportOutputPath !== undefined) writeJsonAtomic(resolve(input.reportOutputPath), report);
  return { entryManifest, exitPlanManifest, report };
}

function matchEvents(events: readonly ChoiceEvent[], configuration: SearcherMatchedReplayConfiguration): {
  readonly pairs: readonly {
    readonly pairId: string;
    readonly event: ChoiceEvent;
    readonly split: ChronologySplit;
    readonly selected: MatchedEntryReplayCase;
    readonly controls: readonly MatchedEntryReplayCase[];
  }[];
  readonly exclusions: {
    readonly excludedAmbiguousRoutes: number;
    readonly excludedOtherActor: number;
    readonly excludedRuleMiss: number;
    readonly excludedEmbargoEvents: number;
    readonly excludedDuplicateSelectedTokens: number;
    readonly excludedWithoutCaliperControls: number;
    readonly excludedControlsOutsideCalipers: number;
    readonly excludedPreviouslyUsedControlTokens: number;
  };
} {
  const usedTokens = new Set<string>();
  const observedSelectedTokens = new Set<string>();
  const pairs: Array<{
    pairId: string; event: ChoiceEvent; split: ChronologySplit;
    selected: MatchedEntryReplayCase; controls: MatchedEntryReplayCase[];
  }> = [];
  let excludedAmbiguousRoutes = 0;
  let excludedOtherActor = 0;
  let excludedRuleMiss = 0;
  let excludedEmbargoEvents = 0;
  let excludedDuplicateSelectedTokens = 0;
  let excludedWithoutCaliperControls = 0;
  let excludedControlsOutsideCalipers = 0;
  let excludedPreviouslyUsedControlTokens = 0;
  const ordered = [...events].sort((left, right) => left.row.entry_block - right.row.entry_block
    || left.row.entry_transaction_index - right.row.entry_transaction_index
    || left.row.event_id.localeCompare(right.row.event_id));

  for (const event of ordered) {
    if (event.row.candidate_address.toLowerCase() !== configuration.mechanismRule.candidateAddress.toLowerCase()) {
      excludedOtherActor += 1;
      continue;
    }
    const selectedFeatures = features(event.selected, event.row.entry_block);
    if (!satisfiesMechanismRule(selectedFeatures, configuration.mechanismRule)) {
      excludedRuleMiss += 1;
      continue;
    }
    const selectedToken = event.selected.token_address.toLowerCase();
    if (observedSelectedTokens.has(selectedToken)) {
      excludedDuplicateSelectedTokens += 1;
      continue;
    }
    observedSelectedTokens.add(selectedToken);
    if (event.row.selected_route_resolution !== "single_pool" || event.row.selected_pool_count !== 1) {
      excludedAmbiguousRoutes += 1;
      continue;
    }
    const split = chronologySplit(event.row.entry_block, configuration);
    if (split === null) {
      excludedEmbargoEvents += 1;
      continue;
    }
    if (usedTokens.has(selectedToken)) {
      excludedDuplicateSelectedTokens += 1;
      continue;
    }
    const ranked = event.controls.flatMap((control) => {
      if (usedTokens.has(control.token_address.toLowerCase())) {
        excludedPreviouslyUsedControlTokens += 1;
        return [];
      }
      const controlFeatures = features(control, event.row.entry_block);
      const distance = caliperDistance(selectedFeatures, event.selected.amm_version, controlFeatures, control.amm_version, configuration.calipers);
      if (distance === null) {
        excludedControlsOutsideCalipers += 1;
        return [];
      }
      return [{ control, features: controlFeatures, distance, tie: tieScore(configuration.deterministicSeed, event.row.event_id, control) }];
    }).sort((left, right) => left.distance - right.distance || left.tie.localeCompare(right.tie)
      || left.control.ordinal - right.control.ordinal || left.control.token_address.localeCompare(right.control.token_address));
    const matched: typeof ranked = [];
    const eventTokens = new Set<string>();
    for (const candidate of ranked) {
      const token = candidate.control.token_address.toLowerCase();
      if (eventTokens.has(token)) continue;
      eventTokens.add(token);
      matched.push(candidate);
      if (matched.length >= configuration.maxControlsPerEvent) break;
    }
    if (matched.length === 0) {
      excludedWithoutCaliperControls += 1;
      continue;
    }
    const pairId = `searcher-match-${createHash("sha256").update(`${configuration.deterministicSeed}\0${event.row.event_id}`).digest("hex").slice(0, 20)}`;
    const selectedCase = replayCase({ event, member: event.selected, role: "selected", controlOrdinal: null,
      pairId, split, features: selectedFeatures, configuration });
    const controls = matched.map((candidate, index) => replayCase({
      event, member: candidate.control, role: "skipped_control", controlOrdinal: index + 1,
      pairId, split, features: candidate.features, configuration,
    }));
    usedTokens.add(selectedToken);
    for (const control of matched) usedTokens.add(control.control.token_address.toLowerCase());
    pairs.push({ pairId, event, split, selected: selectedCase, controls });
  }
  return {
    pairs,
    exclusions: {
      excludedAmbiguousRoutes,
      excludedOtherActor,
      excludedRuleMiss,
      excludedEmbargoEvents,
      excludedDuplicateSelectedTokens,
      excludedWithoutCaliperControls,
      excludedControlsOutsideCalipers,
      excludedPreviouslyUsedControlTokens,
    },
  };
}

function satisfiesMechanismRule(features: CausalActivityFeatures, rule: SearcherMechanismRule): boolean {
  const value = features[rule.feature];
  return rule.direction === "lte" ? value <= rule.threshold : value >= rule.threshold;
}

function replayCase(input: {
  readonly event: ChoiceEvent;
  readonly member: MemberRow;
  readonly role: "selected" | "skipped_control";
  readonly controlOrdinal: number | null;
  readonly pairId: string;
  readonly split: ChronologySplit;
  readonly features: CausalActivityFeatures;
  readonly configuration: SearcherMatchedReplayConfiguration;
}): MatchedEntryReplayCase {
  const suffix = input.role === "selected" ? "selected" : `control-${input.controlOrdinal}`;
  const caseId = `${input.pairId}-${suffix}`;
  return {
    caseId,
    pairId: input.pairId,
    role: input.role,
    controlOrdinal: input.controlOrdinal,
    chronologySplit: input.split,
    actorAddress: getAddress(input.event.row.candidate_address),
    choiceEventId: input.event.row.event_id,
    actorTransactionHash: input.event.row.transaction_hash.toLowerCase(),
    actorTransactionIndex: input.event.row.entry_transaction_index,
    ammVersion: input.member.amm_version,
    blockNumber: input.event.row.entry_block,
    poolAddress: getAddress(input.member.pool_address),
    tokenAddress: getAddress(input.member.token_address),
    quoteAddress: getAddress(QUOTE_TOKENS.weth),
    amountInRaw: input.configuration.fixedQuoteAmountRaw,
    feeTier: null,
    causalFeatures: input.features,
    sourceSampleScore: input.member.sample_score,
    liquidityStatus: "unresolved_activity_source_has_no_as_of_depth",
    executabilityStatus: "unresolved_requires_exact_fixed_notional_replay",
    feeTierStatus: input.member.amm_version === "v2" ? "not_applicable_v2" : "unresolved_activity_source_has_no_v3_fee_tier",
    oracleInputStatus: input.member.amm_version === "v2" ? "ready_for_v2_exact_probe" : "blocked_pending_v3_fee_tier_enrichment",
  };
}

function features(member: MemberRow, entryBlock: number): CausalActivityFeatures {
  if (member.last_swap_block === null) throw new Error(`Source mismatch: flow member ${member.event_id}/${member.role}/${member.ordinal} lacks last_swap_block`);
  return {
    cutoffBlock: entryBlock - 1,
    poolAgeBlocks: entryBlock - member.created_block,
    priorSwapsWindow: member.prior_swaps_window,
    priorBuysWindow: member.prior_buys_window,
    priorSellsWindow: member.prior_sells_window,
    priorRoutingRecipientsWindow: member.prior_event_recipients_window,
    buyShareBps: Math.floor(member.prior_buys_window * 10_000 / member.prior_swaps_window),
    lastSwapBlock: member.last_swap_block,
    lastSwapRecencyBlocks: entryBlock - member.last_swap_block,
  };
}

function caliperDistance(
  selected: CausalActivityFeatures,
  selectedAmm: "v2" | "v3",
  control: CausalActivityFeatures,
  controlAmm: "v2" | "v3",
  calipers: SearcherMatchCalipers,
): number | null {
  if (calipers.requireSameAmmVersion && selectedAmm !== controlAmm) return null;
  if (calipers.maxPoolAgeBlocksDifference === null) return 0;
  const poolAgeDifference = Math.abs(selected.poolAgeBlocks - control.poolAgeBlocks);
  if (poolAgeDifference > calipers.maxPoolAgeBlocksDifference) return null;
  return calipers.maxPoolAgeBlocksDifference === 0 ? 0 : poolAgeDifference / calipers.maxPoolAgeBlocksDifference;
}

function chronologySplit(block: number, configuration: SearcherMatchedReplayConfiguration): ChronologySplit | null {
  if (block <= configuration.developmentEndBlock) return "development";
  return block <= configuration.developmentEndBlock + configuration.embargoBlocks ? null : "evaluation";
}

function readChoiceEvents(database: DatabaseSync): readonly ChoiceEvent[] {
  const rows = database.prepare(`
    SELECT event_id, candidate_address, transaction_hash, entry_block, entry_transaction_index,
      token_address, selected_pool_address, selected_amm_version, selected_route_resolution,
      selected_pool_count, status, trailing_window_blocks, sampled_control_count,
      liquidity_status, executability_status, fee_tier_status, creation_transaction_ordering_status
    FROM choice_events WHERE status = 'flow_confirmation' AND sampled_control_count > 0
    ORDER BY entry_block, entry_transaction_index, event_id
  `).all() as unknown as ChoiceRow[];
  const members = database.prepare(`
    SELECT event_id, role, ordinal, token_address, pool_address, amm_version, created_block,
      prior_swaps_window, prior_buys_window, prior_sells_window, prior_event_recipients_window,
      last_swap_block, inclusion_status, sample_score, liquidity_status, executability_status,
      fee_tier_status, creation_transaction_ordering_status
    FROM choice_members WHERE event_id = ?
    ORDER BY CASE role WHEN 'selected' THEN 0 ELSE 1 END, ordinal
  `);
  return rows.map((row) => {
    validateChoiceRow(row);
    const eventMembers = members.all(row.event_id) as unknown as MemberRow[];
    const selected = eventMembers.filter((member) => member.role === "selected");
    const controls = eventMembers.filter((member) => member.role === "skipped_control");
    if (selected.length !== 1 || controls.length !== row.sampled_control_count) {
      throw new Error(`Source mismatch: incomplete choice membership for ${row.event_id}`);
    }
    for (const member of eventMembers) validateMember(member, row);
    if (selected[0]!.token_address.toLowerCase() !== row.token_address.toLowerCase()
      || selected[0]!.pool_address.toLowerCase() !== row.selected_pool_address.toLowerCase()
      || selected[0]!.amm_version !== row.selected_amm_version) {
      throw new Error(`Source mismatch: selected member identity differs from choice event ${row.event_id}`);
    }
    if (new Set(controls.map((control) => control.token_address.toLowerCase())).size !== controls.length) {
      throw new Error(`Source mismatch: controls are not token-deduplicated for ${row.event_id}`);
    }
    return { row, selected: selected[0]!, controls };
  });
}

function validateChoiceRow(row: ChoiceRow): void {
  if (!Number.isSafeInteger(row.entry_block) || row.entry_block <= 0
    || !Number.isSafeInteger(row.entry_transaction_index) || row.entry_transaction_index < 0
    || !Number.isSafeInteger(row.sampled_control_count) || row.sampled_control_count <= 0
    || !Number.isSafeInteger(row.selected_pool_count) || row.selected_pool_count <= 0
    || !Number.isSafeInteger(row.trailing_window_blocks) || row.trailing_window_blocks <= 0
    || row.status !== "flow_confirmation") {
    throw new Error(`Source mismatch: malformed flow choice event ${row.event_id}`);
  }
  getAddress(row.candidate_address);
  getAddress(row.token_address);
  getAddress(row.selected_pool_address);
  if (!/^0x[0-9a-fA-F]{64}$/u.test(row.transaction_hash)) throw new Error(`Source mismatch: invalid transaction hash for ${row.event_id}`);
  if ([row.liquidity_status, row.executability_status, row.fee_tier_status,
    row.creation_transaction_ordering_status].some((status) => status !== UNAVAILABLE)) {
    throw new Error(`Source mismatch: ${row.event_id} is not an activity-only unresolved choice event`);
  }
}

function validateMember(member: MemberRow, event: ChoiceRow): void {
  const integers = [member.ordinal, member.created_block, member.prior_swaps_window,
    member.prior_buys_window, member.prior_sells_window, member.prior_event_recipients_window];
  if (!integers.every((value) => Number.isSafeInteger(value)) || member.ordinal < 0
    || member.created_block >= event.entry_block || member.prior_swaps_window <= 0
    || member.prior_buys_window < 0 || member.prior_sells_window < 0
    || member.prior_buys_window + member.prior_sells_window > member.prior_swaps_window
    || member.prior_event_recipients_window < 0 || member.last_swap_block === null
    || !Number.isSafeInteger(member.last_swap_block) || member.last_swap_block >= event.entry_block) {
    throw new Error(`Source mismatch: invalid strictly pre-entry activity for ${event.event_id}/${member.role}/${member.ordinal}`);
  }
  getAddress(member.token_address);
  getAddress(member.pool_address);
  if (member.role === "selected" && (member.ordinal !== 0 || member.inclusion_status !== "flow_confirmation" || member.sample_score !== null)) {
    throw new Error(`Source mismatch: invalid selected member provenance for ${event.event_id}`);
  }
  if (member.role === "skipped_control" && (member.ordinal <= 0 || member.inclusion_status !== "sampled_activity_control"
    || member.sample_score === null || !SHA256.test(member.sample_score))) {
    throw new Error(`Source mismatch: invalid skipped-control provenance for ${event.event_id}/${member.ordinal}`);
  }
  if ([member.liquidity_status, member.executability_status, member.fee_tier_status,
    member.creation_transaction_ordering_status].some((status) => status !== UNAVAILABLE)) {
    throw new Error(`Source mismatch: ${event.event_id}/${member.role}/${member.ordinal} is not unresolved activity state`);
  }
}

function validateControlsDatabase(database: DatabaseSync, report: ControlsReport): void {
  requireColumns(database, "build_metadata", ["key", "value_json"]);
  requireColumns(database, "choice_events", ["event_id", "candidate_address", "transaction_hash", "entry_block",
    "entry_transaction_index", "token_address", "selected_pool_address", "selected_amm_version",
    "selected_route_resolution", "selected_pool_count", "status", "trailing_window_blocks", "sampled_control_count",
    "liquidity_status", "executability_status", "fee_tier_status", "creation_transaction_ordering_status"]);
  requireColumns(database, "choice_members", ["event_id", "role", "ordinal", "token_address", "pool_address",
    "amm_version", "created_block", "prior_swaps_window", "prior_buys_window", "prior_sells_window",
    "prior_event_recipients_window", "last_swap_block", "inclusion_status", "sample_score", "liquidity_status",
    "executability_status", "fee_tier_status", "creation_transaction_ordering_status"]);
  const metadata = database.prepare("SELECT value_json FROM build_metadata WHERE key = 'report'").get() as { value_json: string } | undefined;
  if (metadata === undefined) throw new Error("Source mismatch: controls database lacks embedded report metadata");
  let embedded: unknown;
  try { embedded = JSON.parse(metadata.value_json); } catch { throw new Error("Source mismatch: embedded controls report is invalid JSON"); }
  if (canonicalJson(embedded) !== canonicalJson(report)) {
    throw new Error("Source mismatch: controls report does not match embedded database metadata");
  }
  const counts = database.prepare(`
    SELECT COUNT(*) AS choices,
      SUM(CASE WHEN status = 'flow_confirmation' THEN 1 ELSE 0 END) AS flow,
      SUM(CASE WHEN sampled_control_count > 0 THEN 1 ELSE 0 END) AS with_controls,
      SUM(sampled_control_count) AS sampled
    FROM choice_events
  `).get() as { choices: number; flow: number; with_controls: number; sampled: number };
  const members = (database.prepare("SELECT COUNT(*) AS count FROM choice_members WHERE role = 'skipped_control'").get() as { count: number }).count;
  if (Number(counts.choices) !== report.summary.choiceEvents || Number(counts.flow) !== report.summary.flowConfirmationEvents
    || Number(counts.with_controls) !== report.summary.eventsWithControls || Number(counts.sampled) !== report.summary.sampledControls
    || Number(members) !== report.summary.sampledControls) {
    throw new Error("Source mismatch: controls database counts differ from its report");
  }
}

function requireColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  const columns = new Set(rows.map((row) => row.name));
  if (rows.length === 0 || required.some((column) => !columns.has(column))) {
    throw new Error(`Controls database schema mismatch: ${table} lacks required columns`);
  }
}

function parseControlsReport(value: unknown): ControlsReport {
  const row = record(value, "Controls report");
  const configuration = record(row.configuration, "Controls report.configuration");
  const source = record(row.source, "Controls report.source");
  const summary = record(row.summary, "Controls report.summary");
  if (row.schemaVersion !== 1 || !positiveInteger(row.generatedAt)
    || !positiveInteger(configuration.trailingWindowBlocks) || !nonNegativeInteger(configuration.maxControls)
    || typeof configuration.deterministicSeed !== "string" || configuration.deterministicSeed.length === 0
    || typeof source.databasePath !== "string" || !Array.isArray(source.candidateAddresses)
    || !source.candidateAddresses.every((address) => typeof address === "string")
    || !nonNegativeInteger(summary.choiceEvents) || !nonNegativeInteger(summary.flowConfirmationEvents)
    || !nonNegativeInteger(summary.eventsWithControls) || !nonNegativeInteger(summary.sampledControls)
    || !Array.isArray(row.byCandidate)) {
    throw new Error("Controls report must be a well-formed schema-version-1 artifact");
  }
  return value as ControlsReport;
}

function parseEdgeReport(value: unknown): EdgeReport {
  const row = record(value, "Corrected edge report");
  if (row.schemaVersion !== 2 || !positiveInteger(row.generatedAt) || typeof row.sourceDatabasePath !== "string"
    || !Array.isArray(row.candidateAddresses) || !row.candidateAddresses.every((address) => typeof address === "string")
    || !Array.isArray(row.episodes)) {
    throw new Error("Corrected edge report must be a well-formed schema-version-2 artifact");
  }
  for (const [index, value] of row.episodes.entries()) {
    const episode = record(value, `Corrected edge report.episodes[${index}]`);
    if (typeof episode.transactionHash !== "string" || !/^0x[0-9a-fA-F]{64}$/u.test(episode.transactionHash)
      || !positiveInteger(episode.openedBlock) || !nonNegativeInteger(episode.transactionIndex)) {
      throw new Error(`Corrected edge report episode ${index} lacks exact opening-transaction attribution`);
    }
  }
  return value as EdgeReport;
}

function validateCrossSourceProvenance(
  controls: ControlsReport,
  edge: EdgeReport,
  configuration: SearcherMatchedReplayConfiguration,
): void {
  if (resolve(controls.source.databasePath) !== resolve(edge.sourceDatabasePath)) {
    throw new Error("Source mismatch: controls and corrected edge reports name different activity databases");
  }
  const controlsActors = controls.source.candidateAddresses.map((address) => getAddress(address).toLowerCase()).sort();
  const edgeActors = edge.candidateAddresses.map((address) => getAddress(address).toLowerCase()).sort();
  if (canonicalJson(controlsActors) !== canonicalJson(edgeActors)) {
    throw new Error("Source mismatch: controls and corrected edge reports cover different candidate addresses");
  }
  const configuredActor = getAddress(configuration.mechanismRule.candidateAddress).toLowerCase();
  if (!controlsActors.includes(configuredActor) || !edgeActors.includes(configuredActor)) {
    throw new Error("Mechanism rule candidate address mismatch: actor is absent from the frozen source artifacts");
  }
}

function validateConfiguration(configuration: SearcherMatchedReplayConfiguration): void {
  if (!positiveInteger(configuration.generatedAt) || !/^[1-9]\d*$/u.test(configuration.fixedQuoteAmountRaw)
    || !positiveInteger(configuration.maxControlsPerEvent) || configuration.deterministicSeed.trim().length === 0
    || !positiveInteger(configuration.developmentEndBlock) || !nonNegativeInteger(configuration.embargoBlocks)
    || !positiveInteger(configuration.calipersTunedThroughBlock)
    || configuration.calipersTunedThroughBlock > configuration.developmentEndBlock) {
    throw new Error("Invalid replay configuration or development-only tuning boundary");
  }
  const rule = configuration.mechanismRule as SearcherMechanismRule | undefined;
  if (rule === undefined || typeof rule !== "object" || rule === null) {
    throw new Error("A frozen actor-specific mechanism rule is required");
  }
  const supportedFeatures = new Set<string>([
    "poolAgeBlocks", "priorSwapsWindow", "priorBuysWindow", "priorSellsWindow",
    "priorRoutingRecipientsWindow", "buyShareBps", "lastSwapRecencyBlocks",
  ]);
  if (typeof rule.candidateAddress !== "string") throw new Error("Mechanism rule candidate address is malformed");
  try { getAddress(rule.candidateAddress); } catch { throw new Error("Mechanism rule candidate address is malformed"); }
  if (!supportedFeatures.has(rule.feature)) {
    throw new Error(`Unsupported or non-causal mechanism feature: ${String(rule.feature)}`);
  }
  if ((rule.direction !== "lte" && rule.direction !== "gte") || !nonNegativeInteger(rule.threshold)
    || (rule.feature === "buyShareBps" && rule.threshold > 10_000)
    || typeof rule.hypothesisProvenance !== "string" || rule.hypothesisProvenance.trim().length === 0
    || !positiveInteger(rule.tunedThroughBlock)) {
    throw new Error("Mechanism rule is malformed");
  }
  if (rule.tunedThroughBlock > configuration.calipersTunedThroughBlock
    || rule.tunedThroughBlock > configuration.developmentEndBlock) {
    throw new Error("Mechanism rule threshold was not frozen by the calipersTunedThroughBlock/development boundary");
  }
  const poolAgeCaliper = configuration.calipers.maxPoolAgeBlocksDifference;
  if ((poolAgeCaliper !== null && !nonNegativeInteger(poolAgeCaliper))
    || typeof configuration.calipers.requireSameAmmVersion !== "boolean") {
    throw new Error("Matching calipers must be null or non-negative integers");
  }
  if (configuration.horizons.length === 0) throw new Error("At least one replay horizon is required");
  const keys = new Set<string>();
  for (const horizon of configuration.horizons) {
    if (!/^[A-Za-z0-9_-]+$/u.test(horizon.key) || keys.has(horizon.key) || !positiveInteger(horizon.delayBlocks)) {
      throw new Error("Replay horizons require unique safe keys and positive block delays");
    }
    keys.add(horizon.key);
  }
}

function tieScore(seed: string, eventId: string, member: MemberRow): string {
  return createHash("sha256").update(`${seed}\0${eventId}\0${member.token_address.toLowerCase()}\0${member.pool_address.toLowerCase()}`).digest("hex");
}

function readJson(path: string, label: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error(`Unable to parse ${label} ${path}: ${String(error)}`); }
}

function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${field} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safeAdd(left: number, right: number, field: string): number {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} exit block exceeds safe integer range`);
  return value;
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function main(): Promise<void> {
  if (process.argv.length !== 9) {
    throw new Error("Usage: select-searcher-matched-replay <controls.sqlite> <controls-report.json> <corrected-edge-report.json> <configuration.json> <entry-manifest.json> <exit-plan.json> <selection-report.json>");
  }
  const configurationPath = resolve(process.argv[5]!);
  const configuration = readJson(configurationPath, "matched replay configuration") as SearcherMatchedReplayConfiguration;
  const selected = await selectSearcherMatchedReplay({
    controlsDatabasePath: process.argv[2]!,
    controlsReportPath: process.argv[3]!,
    correctedEdgeReportPath: process.argv[4]!,
    configuration,
    entryManifestOutputPath: process.argv[6]!,
    exitPlanOutputPath: process.argv[7]!,
    reportOutputPath: process.argv[8]!,
  });
  process.stdout.write(`${JSON.stringify(selected.report.summary)}\n`);
}

if (process.argv[1]?.endsWith("/research/select-searcher-matched-replay.js")) await main();
