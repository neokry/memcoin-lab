import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

interface Row { readonly [key: string]: string | number | null }

export function extractHistoricalStreamFixture(input: {
  readonly activityDatabasePath: string;
  readonly regimeDatabasePath: string;
  readonly outputPath: string;
  readonly activityDatabaseSha256: string;
  readonly regimeDatabaseSha256: string;
  readonly decisionBlocks: readonly number[];
}): void {
  const activity = new DatabaseSync(resolve(input.activityDatabasePath), { readOnly: true });
  const regimes = new DatabaseSync(resolve(input.regimeDatabasePath), { readOnly: true });
  activity.exec("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY");
  regimes.exec("PRAGMA query_only=ON");
  const swaps = activity.prepare(`
    SELECT s.pool_address, s.token_address, s.amm_version, s.pool_created_block,
      p.first_swap_block, s.block_number, s.transaction_index, s.log_index,
      s.transaction_hash, s.side, s.quote_delta_raw, s.event_recipient
    FROM swaps s JOIN pools p ON p.pool_address=s.pool_address
    WHERE s.block_number>=? AND s.block_number<? AND p.first_swap_block IS NOT NULL
    ORDER BY s.block_number,s.transaction_index,s.log_index,s.pool_address
  `);
  const epoch = regimes.prepare("SELECT * FROM regime_epochs WHERE decision_block=?");
  const members = regimes.prepare("SELECT * FROM regime_members WHERE decision_block=? ORDER BY rank");
  const slices = input.decisionBlocks.map((decisionBlock) => {
    const expected = epoch.get(decisionBlock) as Row | undefined;
    if (expected === undefined) throw new Error(`Missing authoritative epoch ${decisionBlock}`);
    const previous = epoch.get(decisionBlock - 100) as Row | undefined;
    const events = (swaps.all(decisionBlock - 3_000, decisionBlock) as Row[]).map((row) => ({
      id: `${row.transaction_hash}:${row.log_index}:${row.pool_address}`,
      blockHash: `indexed-block-${row.block_number}`,
      row: {
        pool_address: row.pool_address,
        token_address: row.token_address,
        amm_version: row.amm_version,
        pool_created_block: row.pool_created_block,
        first_swap_block: row.first_swap_block,
        block_number: row.block_number,
        transaction_index: row.transaction_index,
        log_index: row.log_index,
        side: row.side,
        quote_delta_raw: row.quote_delta_raw,
        event_recipient: row.event_recipient,
      },
    }));
    return {
      decisionBlock,
      events,
      previous: {
        leaderTokenAddress: previous?.leader_token_address ?? null,
        decisionBlock: previous === undefined ? null : Number(previous.decision_block),
        persistence: previous === undefined ? 0 : Number(previous.leader_persistence_epochs),
      },
      expectedEpoch: transformEpoch(expected, members.all(decisionBlock) as Row[]),
    };
  });
  activity.close();
  regimes.close();
  const fixture = {
    schemaVersion: 1,
    chainId: 4663,
    source: {
      databaseSha256: input.activityDatabaseSha256,
      regimeDatabaseSha256: input.regimeDatabaseSha256,
      description: "Frozen T7 searcher-activity.sqlite canonical decoded WETH swap rows joined to frozen directional-market-regimes-v1.sqlite authoritative epochs.",
    },
    featureParameters: { shortBlocks: 600, baselineBlocks: 2_400, maximumLaunchAgeBlocks: 9_000, topMembersPerEpoch: 10, cadenceBlocks: 100, confirmationBlocks: 3 },
    slices,
  };
  writeFileSync(resolve(input.outputPath), `${JSON.stringify(fixture)}\n`, "utf8");
}

function transformEpoch(row: Row, members: readonly Row[]): Record<string, unknown> {
  return {
    decisionBlock: number(row.decision_block), activeTokens: number(row.active_tokens), shortSwaps: number(row.short_swaps),
    shortBuyQuoteRaw: string(row.short_buy_quote_raw), shortSellQuoteRaw: string(row.short_sell_quote_raw), marketBuyShareBps: number(row.market_buy_share_bps),
    leaderTokenAddress: nullableString(row.leader_token_address), leaderPoolAddress: nullableString(row.leader_pool_address), leaderMarketBuyShareBps: nullableNumber(row.leader_market_buy_share_bps),
    leaderToSecondBuyFlowBps: nullableNumber(row.leader_to_second_buy_flow_bps), leaderPersistenceEpochs: number(row.leader_persistence_epochs),
    members: members.map((member) => ({
      rank: number(member.rank), poolAddress: string(member.pool_address), tokenAddress: string(member.token_address), ammVersion: string(member.amm_version),
      createdBlock: number(member.created_block), firstSwapBlock: number(member.first_swap_block), launchAgeBlocks: number(member.launch_age_blocks), recencyBlocks: number(member.recency_blocks),
      shortSwaps: number(member.short_swaps), shortBuys: number(member.short_buys), shortSells: number(member.short_sells), shortRecipients: number(member.short_recipients),
      shortBuyQuoteRaw: string(member.short_buy_quote_raw), shortSellQuoteRaw: string(member.short_sell_quote_raw), shortNetQuoteRaw: string(member.short_net_quote_raw),
      shortBuyShareBps: number(member.short_buy_share_bps), shortMarketBuyShareBps: number(member.short_market_buy_share_bps), baselineSwaps: number(member.baseline_swaps),
      baselineBuys: number(member.baseline_buys), baselineSells: number(member.baseline_sells), baselineRecipients: number(member.baseline_recipients), baselineBuyQuoteRaw: string(member.baseline_buy_quote_raw),
      baselineSellQuoteRaw: string(member.baseline_sell_quote_raw), buyRateAccelerationBps: nullableNumber(member.buy_rate_acceleration_bps), routeCount: number(member.route_count),
    })),
  };
}

function number(value: string | number | null | undefined): number { if (value === null || value === undefined) throw new Error("Expected number"); return Number(value); }
function string(value: string | number | null | undefined): string { if (value === null || value === undefined) throw new Error("Expected string"); return String(value); }
function nullableNumber(value: string | number | null | undefined): number | null { return value === null || value === undefined ? null : Number(value); }
function nullableString(value: string | number | null | undefined): string | null { return value === null || value === undefined ? null : String(value); }

async function main(): Promise<void> {
  const [activityDatabasePath, regimeDatabasePath, outputPath, activityDatabaseSha256, regimeDatabaseSha256, blocks] = process.argv.slice(2);
  if ([activityDatabasePath, regimeDatabasePath, outputPath, activityDatabaseSha256, regimeDatabaseSha256, blocks].some((value) => value === undefined)) {
    throw new Error("Usage: extract-directional-stream-fixture <activity.sqlite> <regimes.sqlite> <output.json> <activity-sha256> <regime-sha256> <comma-blocks>");
  }
  extractHistoricalStreamFixture({ activityDatabasePath: activityDatabasePath!, regimeDatabasePath: regimeDatabasePath!, outputPath: outputPath!, activityDatabaseSha256: activityDatabaseSha256!, regimeDatabaseSha256: regimeDatabaseSha256!, decisionBlocks: blocks!.split(",").map(Number) });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
