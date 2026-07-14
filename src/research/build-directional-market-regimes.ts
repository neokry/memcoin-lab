import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { CHAIN_ID } from "../constants.js";

const ADDRESS = /^0x[0-9a-f]{40}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const FORBIDDEN_COLUMN_FRAGMENTS = [
  "actor", "transaction", "selected", "label", "outcome", "return", "pnl", "future",
] as const;

export interface DirectionalMarketRegimeConfig {
  readonly schemaVersion: 1;
  readonly chainId: typeof CHAIN_ID;
  readonly source: {
    readonly activityDatabaseSha256: string;
    readonly activityWalSha256: string | null;
  };
  readonly schedule: {
    readonly startBlock: number;
    readonly endBlock: number;
    readonly cadenceBlocks: number;
  };
  readonly windows: {
    readonly shortBlocks: number;
    readonly baselineBlocks: number;
  };
  readonly universe: {
    readonly maximumLaunchAgeBlocks: number;
    readonly topMembersPerEpoch: number;
  };
}

interface SourceSnapshot {
  readonly path: string;
  readonly sha256: string;
  readonly walSha256: string | null;
  readonly identity: string;
  readonly walIdentity: string | null;
}

interface SwapRow {
  readonly pool_address: string;
  readonly token_address: string;
  readonly amm_version: string;
  readonly pool_created_block: number;
  readonly first_swap_block: number;
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly side: string;
  readonly quote_delta_raw: string;
  readonly event_recipient: string;
}

interface MutableWindow {
  swaps: number;
  buys: number;
  sells: number;
  buyQuote: bigint;
  sellQuote: bigint;
  lastSwapBlock: number;
  readonly recipients: Set<string>;
}

interface MutableRoute {
  readonly poolAddress: string;
  readonly tokenAddress: string;
  readonly ammVersion: "v2" | "v3";
  readonly createdBlock: number;
  readonly firstSwapBlock: number;
  readonly short: MutableWindow;
  readonly baseline: MutableWindow;
}

export interface DirectionalRegimeMember {
  readonly rank: number;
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

export interface DirectionalRegimeEpoch {
  readonly decisionBlock: number;
  readonly activeTokens: number;
  readonly shortSwaps: number;
  readonly shortBuyQuoteRaw: string;
  readonly shortSellQuoteRaw: string;
  readonly marketBuyShareBps: number;
  readonly leaderTokenAddress: string | null;
  readonly leaderPoolAddress: string | null;
  readonly leaderMarketBuyShareBps: number | null;
  readonly leaderToSecondBuyFlowBps: number | null;
  readonly leaderPersistenceEpochs: number;
  readonly members: readonly DirectionalRegimeMember[];
}

export interface DirectionalMarketRegimeReport {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly chainId: typeof CHAIN_ID;
  readonly configuration: DirectionalMarketRegimeConfig;
  readonly methodology: {
    readonly schedule: string;
    readonly causalCutoff: string;
    readonly universe: string;
    readonly flow: string;
    readonly routeDeduplication: string;
    readonly ranking: string;
    readonly acceleration: string;
    readonly persistence: string;
  };
  readonly sources: {
    readonly activityDatabase: {
      readonly path: string;
      readonly sha256: string;
      readonly walSha256: string | null;
    };
    readonly stabilityCheck: "expected_hash_file_identity_and_sqlite_data_version_before_after";
  };
  readonly outputDatabasePath: string;
  readonly summary: {
    readonly scheduledEpochs: number;
    readonly epochsWithLeader: number;
    readonly epochsWithoutLeader: number;
    readonly storedMembers: number;
    readonly uniqueLeaderTokens: number;
    readonly earliestDecisionBlock: number;
    readonly latestDecisionBlock: number;
    readonly activeTokens: DistributionSummary;
    readonly leaderMarketBuyShareBps: DistributionSummary;
    readonly leaderPersistenceEpochs: DistributionSummary;
    readonly leaderBuyRateAccelerationBps: DistributionSummary;
  };
  readonly limitations: readonly string[];
}

interface DistributionSummary {
  readonly count: number;
  readonly minimum: number | null;
  readonly p25: number | null;
  readonly median: number | null;
  readonly p75: number | null;
  readonly maximum: number | null;
}

export interface BuildDirectionalMarketRegimesInput {
  readonly activityDatabasePath: string;
  readonly config: DirectionalMarketRegimeConfig;
  readonly outputDatabasePath: string;
  readonly outputReportPath: string;
  readonly progress?: (message: string) => void;
}

export function buildDirectionalMarketRegimes(
  input: BuildDirectionalMarketRegimesInput,
): DirectionalMarketRegimeReport {
  validateConfig(input.config);
  const sourcePath = resolve(input.activityDatabasePath);
  const outputPath = resolve(input.outputDatabasePath);
  const reportPath = resolve(input.outputReportPath);
  const temporaryOutputPath = `${outputPath}.tmp-${process.pid}`;
  const temporaryReportPath = `${reportPath}.tmp-${process.pid}`;
  assertDistinctArtifacts(
    [sourcePath],
    [outputPath, reportPath, temporaryOutputPath, temporaryReportPath],
  );
  const sourceSnapshot = snapshotSource(sourcePath);
  if (sourceSnapshot.sha256 !== input.config.source.activityDatabaseSha256
    || sourceSnapshot.walSha256 !== input.config.source.activityWalSha256) {
    throw new Error("Activity database hash does not match the frozen configuration");
  }

  mkdirSync(dirname(outputPath), { recursive: true });
  mkdirSync(dirname(reportPath), { recursive: true });
  rmSync(temporaryOutputPath, { force: true });
  rmSync(temporaryReportPath, { force: true });

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const output = new DatabaseSync(temporaryOutputPath);
  let report: DirectionalMarketRegimeReport;
  try {
    source.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -262144;");
    validateSourceSchema(source);
    const dataVersion = sqliteDataVersion(source);
    initializeOutput(output);
    report = materialize(source, output, input.config, sourceSnapshot, outputPath, input.progress);
    validateOutput(output, input.config);
    if (sqliteDataVersion(source) !== dataVersion) {
      throw new Error("Activity database changed while market regimes were being built");
    }
  } catch (error) {
    output.close();
    source.close();
    rmSync(temporaryOutputPath, { force: true });
    rmSync(temporaryReportPath, { force: true });
    throw error;
  }
  output.close();
  source.close();

  try {
    assertSourceStable(sourceSnapshot);
    writeFileSync(temporaryReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    renameSync(temporaryOutputPath, outputPath);
    renameSync(temporaryReportPath, reportPath);
  } catch (error) {
    rmSync(temporaryOutputPath, { force: true });
    rmSync(temporaryReportPath, { force: true });
    throw error;
  }
  return report;
}

function materialize(
  source: DatabaseSync,
  output: DatabaseSync,
  config: DirectionalMarketRegimeConfig,
  sourceSnapshot: SourceSnapshot,
  outputPath: string,
  progress: ((message: string) => void) | undefined,
): DirectionalMarketRegimeReport {
  const query = source.prepare(`
    SELECT s.pool_address, s.token_address, s.amm_version, s.pool_created_block,
      p.first_swap_block, s.block_number, s.transaction_index, s.log_index,
      s.side, s.quote_delta_raw, s.event_recipient
    FROM swaps s JOIN pools p ON p.pool_address = s.pool_address
    WHERE s.block_number >= ? AND s.block_number < ?
      AND p.first_swap_block IS NOT NULL
    ORDER BY s.block_number, s.transaction_index, s.log_index, s.pool_address
  `);
  const insertEpoch = output.prepare(`
    INSERT INTO regime_epochs (
      decision_block, active_tokens, short_swaps, short_buy_quote_raw,
      short_sell_quote_raw, market_buy_share_bps, leader_token_address,
      leader_pool_address, leader_market_buy_share_bps,
      leader_to_second_buy_flow_bps, leader_persistence_epochs
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMember = output.prepare(`
    INSERT INTO regime_members (
      decision_block, rank, pool_address, token_address, amm_version,
      created_block, first_swap_block, launch_age_blocks, recency_blocks,
      short_swaps, short_buys, short_sells, short_recipients,
      short_buy_quote_raw, short_sell_quote_raw, short_net_quote_raw,
      short_buy_share_bps, short_market_buy_share_bps,
      baseline_swaps, baseline_buys, baseline_sells, baseline_recipients,
      baseline_buy_quote_raw, baseline_sell_quote_raw,
      buy_rate_acceleration_bps, route_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const activeTokenValues: number[] = [];
  const leaderShareValues: number[] = [];
  const persistenceValues: number[] = [];
  const accelerationValues: number[] = [];
  const leaderTokens = new Set<string>();
  let epochsWithLeader = 0;
  let epochsWithoutLeader = 0;
  let storedMembers = 0;
  let scheduledEpochs = 0;
  let previousLeader: string | null = null;
  let previousDecisionBlock: number | null = null;
  let persistence = 0;

  output.exec("BEGIN");
  try {
    for (let decisionBlock = config.schedule.startBlock;
      decisionBlock <= config.schedule.endBlock;) {
      const rows = query.all(
        Math.max(0, decisionBlock - config.windows.baselineBlocks - config.windows.shortBlocks),
        decisionBlock,
      ) as unknown as SwapRow[];
      const epoch = buildDirectionalRegimeEpoch(rows, {
        decisionBlock,
        shortBlocks: config.windows.shortBlocks,
        baselineBlocks: config.windows.baselineBlocks,
        maximumLaunchAgeBlocks: config.universe.maximumLaunchAgeBlocks,
        topMembersPerEpoch: config.universe.topMembersPerEpoch,
        previousLeader,
        previousDecisionBlock,
        previousPersistence: persistence,
        cadenceBlocks: config.schedule.cadenceBlocks,
      });
      scheduledEpochs += 1;
      if (epoch.leaderTokenAddress === null) {
        epochsWithoutLeader += 1;
        previousLeader = null;
        persistence = 0;
      } else {
        epochsWithLeader += 1;
        leaderTokens.add(epoch.leaderTokenAddress);
        previousLeader = epoch.leaderTokenAddress;
        persistence = epoch.leaderPersistenceEpochs;
        leaderShareValues.push(epoch.leaderMarketBuyShareBps ?? 0);
        persistenceValues.push(epoch.leaderPersistenceEpochs);
        const acceleration = epoch.members[0]?.buyRateAccelerationBps;
        if (acceleration !== null && acceleration !== undefined) accelerationValues.push(acceleration);
      }
      previousDecisionBlock = decisionBlock;
      activeTokenValues.push(epoch.activeTokens);
      insertEpoch.run(
        epoch.decisionBlock,
        epoch.activeTokens,
        epoch.shortSwaps,
        epoch.shortBuyQuoteRaw,
        epoch.shortSellQuoteRaw,
        epoch.marketBuyShareBps,
        epoch.leaderTokenAddress,
        epoch.leaderPoolAddress,
        epoch.leaderMarketBuyShareBps,
        epoch.leaderToSecondBuyFlowBps,
        epoch.leaderPersistenceEpochs,
      );
      for (const member of epoch.members) {
        insertMember.run(
          epoch.decisionBlock,
          member.rank,
          member.poolAddress,
          member.tokenAddress,
          member.ammVersion,
          member.createdBlock,
          member.firstSwapBlock,
          member.launchAgeBlocks,
          member.recencyBlocks,
          member.shortSwaps,
          member.shortBuys,
          member.shortSells,
          member.shortRecipients,
          member.shortBuyQuoteRaw,
          member.shortSellQuoteRaw,
          member.shortNetQuoteRaw,
          member.shortBuyShareBps,
          member.shortMarketBuyShareBps,
          member.baselineSwaps,
          member.baselineBuys,
          member.baselineSells,
          member.baselineRecipients,
          member.baselineBuyQuoteRaw,
          member.baselineSellQuoteRaw,
          member.buyRateAccelerationBps,
          member.routeCount,
        );
        storedMembers += 1;
      }
      if (scheduledEpochs % 250 === 0) progress?.(`built ${scheduledEpochs} regime epochs through block ${decisionBlock}`);
      if (config.schedule.endBlock - decisionBlock < config.schedule.cadenceBlocks) break;
      decisionBlock += config.schedule.cadenceBlocks;
    }

    const latestDecisionBlock = config.schedule.startBlock
      + (scheduledEpochs - 1) * config.schedule.cadenceBlocks;
    const report: DirectionalMarketRegimeReport = {
      schemaVersion: 1,
      generatedAt: Date.now(),
      chainId: CHAIN_ID,
      configuration: config,
      methodology: {
        schedule: "Decision blocks follow the frozen arithmetic schedule; no activity, wallet, token, or outcome triggers an epoch.",
        causalCutoff: "Every feature uses swaps strictly before decision block b. Swaps in b and later are excluded.",
        universe: `WETH-quoted pools whose first indexed swap is before b and no more than ${config.universe.maximumLaunchAgeBlocks} blocks old.`,
        flow: "Canonical WETH deltas are accumulated exactly as bigint raw units; positive quote entering a pool is buy flow and negative quote is sell flow.",
        routeDeduplication: "Each token keeps the route with greatest short-window absolute quote flow, then buy flow, swaps, recency, and lowercase pool address.",
        ranking: "Deduplicated tokens rank by short-window WETH buy flow, net flow, recipient breadth, then lowercase token address.",
        acceleration: "Short buy-flow rate divided by the immediately preceding baseline-window buy-flow rate, expressed in basis points; null when prior buy flow is zero.",
        persistence: "Consecutive fixed-schedule epochs with the same leader token; a leaderless or nonconsecutive epoch resets persistence.",
      },
      sources: {
        activityDatabase: {
          path: sourceSnapshot.path,
          sha256: sourceSnapshot.sha256,
          walSha256: sourceSnapshot.walSha256,
        },
        stabilityCheck: "expected_hash_file_identity_and_sqlite_data_version_before_after",
      },
      outputDatabasePath: outputPath,
      summary: {
        scheduledEpochs,
        epochsWithLeader,
        epochsWithoutLeader,
        storedMembers,
        uniqueLeaderTokens: leaderTokens.size,
        earliestDecisionBlock: config.schedule.startBlock,
        latestDecisionBlock,
        activeTokens: distribution(activeTokenValues),
        leaderMarketBuyShareBps: distribution(leaderShareValues),
        leaderPersistenceEpochs: distribution(persistenceValues),
        leaderBuyRateAccelerationBps: distribution(accelerationValues),
      },
      limitations: [
        "This is a fresh-launch attention regime, not a complete sector regime: lifecycle backfill omits continuing activity after each pool's finite follow-up window.",
        "Flow and routing-recipient breadth can include wash flow, router aggregation, self-trading, or atomic round trips and are not verified independent demand.",
        "The index contains no as-of depth, liquidity-control, holder, token-control, route-quality, or fixed-notional executability evidence.",
        "This artifact contains no wallet identities, outcomes, returns, PnL, future state, transaction construction, or execution instructions.",
      ],
    };
    output.prepare("INSERT INTO build_metadata(key, value_json) VALUES (?, ?)")
      .run("report", JSON.stringify(report));
    output.exec("COMMIT");
    return report;
  } catch (error) {
    output.exec("ROLLBACK");
    throw error;
  }
}

export function buildDirectionalRegimeEpoch(
  rows: readonly SwapRow[],
  options: {
    readonly decisionBlock: number;
    readonly shortBlocks: number;
    readonly baselineBlocks: number;
    readonly maximumLaunchAgeBlocks: number;
    readonly topMembersPerEpoch: number;
    readonly previousLeader: string | null;
    readonly previousDecisionBlock: number | null;
    readonly previousPersistence: number;
    readonly cadenceBlocks: number;
  },
): DirectionalRegimeEpoch {
  const shortStart = Math.max(0, options.decisionBlock - options.shortBlocks);
  const baselineStart = Math.max(0, shortStart - options.baselineBlocks);
  const routes = new Map<string, MutableRoute>();
  for (const raw of rows) {
    const row = parseSwapRow(raw);
    if (row.block_number < baselineStart || row.block_number >= options.decisionBlock) continue;
    if (row.first_swap_block >= options.decisionBlock) {
      throw new Error(`Noncausal first swap for ${row.pool_address} at block ${options.decisionBlock}`);
    }
    const launchAge = options.decisionBlock - row.first_swap_block;
    if (launchAge <= 0 || launchAge > options.maximumLaunchAgeBlocks) continue;
    let route = routes.get(row.pool_address);
    if (route === undefined) {
      route = {
        poolAddress: row.pool_address,
        tokenAddress: row.token_address,
        ammVersion: row.amm_version,
        createdBlock: row.pool_created_block,
        firstSwapBlock: row.first_swap_block,
        short: emptyWindow(),
        baseline: emptyWindow(),
      };
      routes.set(row.pool_address, route);
    } else if (route.tokenAddress !== row.token_address
      || route.ammVersion !== row.amm_version
      || route.createdBlock !== row.pool_created_block
      || route.firstSwapBlock !== row.first_swap_block) {
      throw new Error(`Inconsistent pool identity for ${row.pool_address}`);
    }
    addSwap(row, row.block_number >= shortStart ? route.short : route.baseline);
  }

  const routeCounts = new Map<string, number>();
  for (const route of routes.values()) {
    if (route.short.swaps > 0) {
      routeCounts.set(route.tokenAddress, (routeCounts.get(route.tokenAddress) ?? 0) + 1);
    }
  }
  const deduplicated = deduplicateRoutes([...routes.values()].filter((route) => route.short.swaps > 0));
  const ranked = deduplicated
    .filter((route) => route.short.buyQuote > 0n)
    .sort(compareLeaderRoutes);
  const totalBuy = deduplicated.reduce((sum, route) => sum + route.short.buyQuote, 0n);
  const totalSell = deduplicated.reduce((sum, route) => sum + route.short.sellQuote, 0n);
  const totalSwaps = deduplicated.reduce((sum, route) => sum + route.short.swaps, 0);
  const leader = ranked[0];
  const second = ranked[1];
  const consecutive = leader !== undefined
    && options.previousLeader === leader.tokenAddress
    && options.previousDecisionBlock !== null
    && options.decisionBlock - options.previousDecisionBlock === options.cadenceBlocks;
  const leaderPersistenceEpochs = leader === undefined ? 0
    : consecutive ? options.previousPersistence + 1 : 1;
  const members = ranked.slice(0, options.topMembersPerEpoch).map((route, index) =>
    finalizeMember(route, index + 1, options, totalBuy, routeCounts.get(route.tokenAddress) ?? 1));
  return {
    decisionBlock: options.decisionBlock,
    activeTokens: deduplicated.length,
    shortSwaps: totalSwaps,
    shortBuyQuoteRaw: totalBuy.toString(),
    shortSellQuoteRaw: totalSell.toString(),
    marketBuyShareBps: ratioBps(totalBuy, totalBuy + totalSell, 10_000),
    leaderTokenAddress: leader?.tokenAddress ?? null,
    leaderPoolAddress: leader?.poolAddress ?? null,
    leaderMarketBuyShareBps: leader === undefined ? null : ratioBps(leader.short.buyQuote, totalBuy, 10_000),
    leaderToSecondBuyFlowBps: leader === undefined || second === undefined
      ? null : ratioBps(leader.short.buyQuote, second.short.buyQuote),
    leaderPersistenceEpochs,
    members,
  };
}

function finalizeMember(
  route: MutableRoute,
  rank: number,
  options: {
    readonly decisionBlock: number;
    readonly shortBlocks: number;
    readonly baselineBlocks: number;
  },
  totalBuy: bigint,
  routeCount: number,
): DirectionalRegimeMember {
  const shortTotal = route.short.buyQuote + route.short.sellQuote;
  const shortNet = route.short.buyQuote - route.short.sellQuote;
  const acceleration = route.baseline.buyQuote === 0n ? null : ratioBps(
    route.short.buyQuote * BigInt(options.baselineBlocks),
    route.baseline.buyQuote * BigInt(options.shortBlocks),
  );
  return {
    rank,
    poolAddress: route.poolAddress,
    tokenAddress: route.tokenAddress,
    ammVersion: route.ammVersion,
    createdBlock: route.createdBlock,
    firstSwapBlock: route.firstSwapBlock,
    launchAgeBlocks: options.decisionBlock - route.firstSwapBlock,
    recencyBlocks: options.decisionBlock - route.short.lastSwapBlock,
    shortSwaps: route.short.swaps,
    shortBuys: route.short.buys,
    shortSells: route.short.sells,
    shortRecipients: route.short.recipients.size,
    shortBuyQuoteRaw: route.short.buyQuote.toString(),
    shortSellQuoteRaw: route.short.sellQuote.toString(),
    shortNetQuoteRaw: shortNet.toString(),
    shortBuyShareBps: ratioBps(route.short.buyQuote, shortTotal, 10_000),
    shortMarketBuyShareBps: ratioBps(route.short.buyQuote, totalBuy, 10_000),
    baselineSwaps: route.baseline.swaps,
    baselineBuys: route.baseline.buys,
    baselineSells: route.baseline.sells,
    baselineRecipients: route.baseline.recipients.size,
    baselineBuyQuoteRaw: route.baseline.buyQuote.toString(),
    baselineSellQuoteRaw: route.baseline.sellQuote.toString(),
    buyRateAccelerationBps: acceleration,
    routeCount,
  };
}

function deduplicateRoutes(routes: readonly MutableRoute[]): MutableRoute[] {
  const ordered = [...routes].sort((left, right) =>
    left.tokenAddress.localeCompare(right.tokenAddress)
    || compareRoutePreference(left, right));
  const output: MutableRoute[] = [];
  let previousToken: string | null = null;
  for (const route of ordered) {
    if (route.tokenAddress === previousToken) continue;
    output.push(route);
    previousToken = route.tokenAddress;
  }
  return output;
}

function compareRoutePreference(left: MutableRoute, right: MutableRoute): number {
  const leftAbsolute = left.short.buyQuote + left.short.sellQuote;
  const rightAbsolute = right.short.buyQuote + right.short.sellQuote;
  return compareBigIntDescending(leftAbsolute, rightAbsolute)
    || compareBigIntDescending(left.short.buyQuote, right.short.buyQuote)
    || right.short.swaps - left.short.swaps
    || right.short.lastSwapBlock - left.short.lastSwapBlock
    || left.poolAddress.localeCompare(right.poolAddress);
}

function compareLeaderRoutes(left: MutableRoute, right: MutableRoute): number {
  return compareBigIntDescending(left.short.buyQuote, right.short.buyQuote)
    || compareBigIntDescending(
      left.short.buyQuote - left.short.sellQuote,
      right.short.buyQuote - right.short.sellQuote,
    )
    || right.short.recipients.size - left.short.recipients.size
    || left.tokenAddress.localeCompare(right.tokenAddress);
}

function compareBigIntDescending(left: bigint, right: bigint): number {
  return left === right ? 0 : left > right ? -1 : 1;
}

function emptyWindow(): MutableWindow {
  return {
    swaps: 0,
    buys: 0,
    sells: 0,
    buyQuote: 0n,
    sellQuote: 0n,
    lastSwapBlock: -1,
    recipients: new Set<string>(),
  };
}

function addSwap(row: ReturnType<typeof parseSwapRow>, window: MutableWindow): void {
  const quoteDelta = signedRaw(row.quote_delta_raw, "quote_delta_raw");
  window.swaps += 1;
  window.lastSwapBlock = Math.max(window.lastSwapBlock, row.block_number);
  window.recipients.add(row.event_recipient);
  if (row.side === "buy") {
    if (quoteDelta <= 0n) throw new Error(`Buy has nonpositive quote delta for ${row.pool_address}`);
    window.buys += 1;
    window.buyQuote += quoteDelta;
  } else if (row.side === "sell") {
    if (quoteDelta >= 0n) throw new Error(`Sell has nonnegative quote delta for ${row.pool_address}`);
    window.sells += 1;
    window.sellQuote += -quoteDelta;
  }
}

function parseSwapRow(row: SwapRow): SwapRow & { readonly amm_version: "v2" | "v3" } {
  const pool = normalizeAddress(row.pool_address, "pool_address");
  const token = normalizeAddress(row.token_address, "token_address");
  const recipient = normalizeAddress(row.event_recipient, "event_recipient");
  if (row.amm_version !== "v2" && row.amm_version !== "v3") {
    throw new Error(`Invalid AMM version for ${pool}`);
  }
  if (row.side !== "buy" && row.side !== "sell" && row.side !== "ambiguous") {
    throw new Error(`Invalid swap side for ${pool}`);
  }
  for (const [name, value] of Object.entries({
    pool_created_block: row.pool_created_block,
    first_swap_block: row.first_swap_block,
    block_number: row.block_number,
    transaction_index: row.transaction_index,
    log_index: row.log_index,
  })) assertNonNegativeSafeInteger(Number(value), name);
  signedRaw(row.quote_delta_raw, "quote_delta_raw");
  return {
    ...row,
    pool_address: pool,
    token_address: token,
    event_recipient: recipient,
    amm_version: row.amm_version,
  };
}

function initializeOutput(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE regime_epochs (
      decision_block INTEGER PRIMARY KEY,
      active_tokens INTEGER NOT NULL,
      short_swaps INTEGER NOT NULL,
      short_buy_quote_raw TEXT NOT NULL,
      short_sell_quote_raw TEXT NOT NULL,
      market_buy_share_bps INTEGER NOT NULL CHECK (market_buy_share_bps BETWEEN 0 AND 10000),
      leader_token_address TEXT,
      leader_pool_address TEXT,
      leader_market_buy_share_bps INTEGER CHECK (leader_market_buy_share_bps BETWEEN 0 AND 10000),
      leader_to_second_buy_flow_bps INTEGER,
      leader_persistence_epochs INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE regime_members (
      decision_block INTEGER NOT NULL,
      rank INTEGER NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
      created_block INTEGER NOT NULL,
      first_swap_block INTEGER NOT NULL,
      launch_age_blocks INTEGER NOT NULL,
      recency_blocks INTEGER NOT NULL,
      short_swaps INTEGER NOT NULL,
      short_buys INTEGER NOT NULL,
      short_sells INTEGER NOT NULL,
      short_recipients INTEGER NOT NULL,
      short_buy_quote_raw TEXT NOT NULL,
      short_sell_quote_raw TEXT NOT NULL,
      short_net_quote_raw TEXT NOT NULL,
      short_buy_share_bps INTEGER NOT NULL CHECK (short_buy_share_bps BETWEEN 0 AND 10000),
      short_market_buy_share_bps INTEGER NOT NULL CHECK (short_market_buy_share_bps BETWEEN 0 AND 10000),
      baseline_swaps INTEGER NOT NULL,
      baseline_buys INTEGER NOT NULL,
      baseline_sells INTEGER NOT NULL,
      baseline_recipients INTEGER NOT NULL,
      baseline_buy_quote_raw TEXT NOT NULL,
      baseline_sell_quote_raw TEXT NOT NULL,
      buy_rate_acceleration_bps INTEGER,
      route_count INTEGER NOT NULL,
      PRIMARY KEY (decision_block, token_address),
      UNIQUE (decision_block, rank),
      FOREIGN KEY (decision_block) REFERENCES regime_epochs(decision_block)
    ) STRICT;
    CREATE INDEX regime_members_token_block_idx ON regime_members(token_address, decision_block);
    CREATE INDEX regime_members_pool_block_idx ON regime_members(pool_address, decision_block);
  `);
}

function validateSourceSchema(database: DatabaseSync): void {
  requireColumns(database, "pools", ["pool_address", "first_swap_block"]);
  requireColumns(database, "swaps", [
    "pool_address", "token_address", "amm_version", "pool_created_block",
    "block_number", "transaction_index", "log_index", "side",
    "quote_delta_raw", "event_recipient",
  ]);
}

function validateOutput(database: DatabaseSync, config: DirectionalMarketRegimeConfig): void {
  const integrity = database.prepare("PRAGMA integrity_check").get() as { readonly integrity_check: string };
  if (integrity.integrity_check !== "ok") throw new Error(`Output integrity check failed: ${integrity.integrity_check}`);
  for (const table of ["regime_epochs", "regime_members"]) {
    const columns = (database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { readonly name: string }[])
      .map((row) => row.name);
    for (const column of columns) {
      if (FORBIDDEN_COLUMN_FRAGMENTS.some((fragment) => column.includes(fragment))) {
        throw new Error(`Forbidden output column: ${table}.${column}`);
      }
    }
  }
  const invalidEpoch = database.prepare(`
    SELECT decision_block FROM regime_epochs
    WHERE decision_block < ? OR decision_block > ?
      OR (decision_block - ?) % ? != 0
      OR active_tokens < 0 OR short_swaps < 0
      OR leader_persistence_epochs < 0
      OR (leader_token_address IS NULL) != (leader_pool_address IS NULL)
    LIMIT 1
  `).get(
    config.schedule.startBlock,
    config.schedule.endBlock,
    config.schedule.startBlock,
    config.schedule.cadenceBlocks,
  ) as { readonly decision_block: number } | undefined;
  if (invalidEpoch !== undefined) throw new Error(`Invalid regime epoch ${invalidEpoch.decision_block}`);
  const invalidMember = database.prepare(`
    SELECT decision_block, token_address FROM regime_members
    WHERE first_swap_block >= decision_block
      OR launch_age_blocks != decision_block - first_swap_block
      OR launch_age_blocks <= 0 OR launch_age_blocks > ?
      OR recency_blocks <= 0 OR recency_blocks > ?
      OR short_swaps <= 0 OR short_buys <= 0
      OR short_buys + short_sells > short_swaps
      OR baseline_buys + baseline_sells > baseline_swaps
      OR rank <= 0 OR rank > ? OR route_count <= 0
    LIMIT 1
  `).get(
    config.universe.maximumLaunchAgeBlocks,
    config.windows.shortBlocks,
    config.universe.topMembersPerEpoch,
  ) as { readonly decision_block: number; readonly token_address: string } | undefined;
  if (invalidMember !== undefined) {
    throw new Error(`Invalid regime member ${invalidMember.decision_block}/${invalidMember.token_address}`);
  }
}

export function parseDirectionalMarketRegimeConfig(value: unknown): DirectionalMarketRegimeConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Directional market regime config must be an object");
  }
  const config = value as DirectionalMarketRegimeConfig;
  validateConfig(config);
  return config;
}

function validateConfig(config: DirectionalMarketRegimeConfig): void {
  if (config.schemaVersion !== 1) throw new Error("Unsupported directional market regime schemaVersion");
  if (config.chainId !== CHAIN_ID) throw new Error(`Expected chainId ${CHAIN_ID}`);
  if (!SHA256.test(config.source?.activityDatabaseSha256)) throw new Error("Invalid activity database SHA-256");
  if (config.source.activityWalSha256 !== null && !SHA256.test(config.source.activityWalSha256)) {
    throw new Error("Invalid activity WAL SHA-256");
  }
  assertNonNegativeSafeInteger(config.schedule?.startBlock, "startBlock");
  assertNonNegativeSafeInteger(config.schedule?.endBlock, "endBlock");
  assertPositiveSafeInteger(config.schedule?.cadenceBlocks, "cadenceBlocks");
  assertPositiveSafeInteger(config.windows?.shortBlocks, "shortBlocks");
  assertPositiveSafeInteger(config.windows?.baselineBlocks, "baselineBlocks");
  assertPositiveSafeInteger(config.universe?.maximumLaunchAgeBlocks, "maximumLaunchAgeBlocks");
  assertPositiveSafeInteger(config.universe?.topMembersPerEpoch, "topMembersPerEpoch");
  if (config.schedule.endBlock < config.schedule.startBlock) throw new Error("endBlock must be at or after startBlock");
  if (config.universe.topMembersPerEpoch > 100) throw new Error("topMembersPerEpoch may not exceed 100");
}

function requireColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const columns = new Set((database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { readonly name: string }[])
    .map((row) => row.name));
  for (const column of required) {
    if (!columns.has(column)) throw new Error(`Source schema mismatch: ${table}.${column} is missing`);
  }
}

function distribution(values: readonly number[]): DistributionSummary {
  if (values.length === 0) {
    return { count: 0, minimum: null, p25: null, median: null, p75: null, maximum: null };
  }
  const sorted = [...values].sort((left, right) => left - right);
  return {
    count: sorted.length,
    minimum: sorted[0] ?? null,
    p25: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    maximum: sorted.at(-1) ?? null,
  };
}

function quantile(sorted: readonly number[], probability: number): number {
  return sorted[Math.floor((sorted.length - 1) * probability)] ?? 0;
}

function ratioBps(numerator: bigint, denominator: bigint, cap = Number.MAX_SAFE_INTEGER): number {
  if (numerator < 0n || denominator < 0n) throw new Error("Basis-point ratio inputs must be nonnegative");
  if (denominator === 0n) return 0;
  const value = numerator * 10_000n / denominator;
  const maximum = BigInt(cap);
  return Number(value > maximum ? maximum : value);
}

function signedRaw(value: string, name: string): bigint {
  if (!/^-?[0-9]+$/u.test(value)) throw new TypeError(`${name} must be a signed integer string`);
  return BigInt(value);
}

function normalizeAddress(value: string, name: string): string {
  const normalized = value.toLowerCase();
  if (!ADDRESS.test(normalized)) throw new TypeError(`Invalid ${name}`);
  return normalized;
}

function assertNonNegativeSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
}

function assertPositiveSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}

function snapshotSource(path: string): SourceSnapshot {
  if (!existsSync(path)) throw new Error(`Source database does not exist: ${path}`);
  const walPath = `${path}-wal`;
  return {
    path,
    sha256: sha256FileSync(path),
    walSha256: existsSync(walPath) ? sha256FileSync(walPath) : null,
    identity: statIdentity(path),
    walIdentity: existsSync(walPath) ? statIdentity(walPath) : null,
  };
}

function assertSourceStable(snapshot: SourceSnapshot): void {
  const walPath = `${snapshot.path}-wal`;
  const walIdentity = existsSync(walPath) ? statIdentity(walPath) : null;
  if (statIdentity(snapshot.path) !== snapshot.identity || walIdentity !== snapshot.walIdentity) {
    throw new Error(`Source database changed while market regimes were being built: ${snapshot.path}`);
  }
}

function sqliteDataVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA data_version").get() as { readonly data_version: number }).data_version);
}

function assertDistinctArtifacts(sources: readonly string[], outputs: readonly string[]): void {
  for (let leftIndex = 0; leftIndex < outputs.length; leftIndex += 1) {
    const left = outputs[leftIndex];
    if (left === undefined) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < outputs.length; rightIndex += 1) {
      const right = outputs[rightIndex];
      if (right !== undefined && pathsReferToSameFile(left, right)) {
        throw new Error("Output database and report paths must be distinct artifacts");
      }
    }
  }
  for (const output of outputs) {
    for (const source of sources) {
      if (pathsReferToSameFile(source, output)) throw new Error("Outputs may not overwrite or alias source databases");
    }
  }
}

function pathsReferToSameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  const leftStat = statSync(realpathSync(left));
  const rightStat = statSync(realpathSync(right));
  return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
}

function statIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function sha256FileSync(path: string): string {
  const descriptor = openSync(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

async function main(): Promise<void> {
  const configPath = resolve(process.argv[2] ?? "");
  const activityDatabasePath = process.argv[3] ?? "data/research/searcher-activity.sqlite";
  const outputDatabasePath = process.argv[4] ?? "data/research/directional-market-regimes-v1.sqlite";
  const outputReportPath = process.argv[5] ?? "data/research/directional-market-regimes-v1-report.json";
  if (!existsSync(configPath)) throw new Error("Usage: build-directional-market-regimes <config.json> [activity.sqlite] [output.sqlite] [report.json]");
  const config = parseDirectionalMarketRegimeConfig(JSON.parse(readFileSync(configPath, "utf8")) as unknown);
  const report = buildDirectionalMarketRegimes({
    activityDatabasePath,
    config,
    outputDatabasePath,
    outputReportPath,
    progress: (message) => process.stderr.write(`${message}\n`),
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
