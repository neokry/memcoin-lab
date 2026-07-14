import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address } from "viem";
import { CHAIN_ID } from "./constants.js";
import type { Action, JsonValue } from "./engine/strategy.js";
import type { PaperExecutionRecord } from "./paper/types.js";
import type {
  NormalizedMarketSnapshot,
  PoolRecord,
  PoolStateSnapshot,
} from "./types.js";
import type {
  PoolScheduleState,
  PoolScheduleUpdate,
  PoolTier,
} from "./scanner/scheduler.js";

export interface RawSnapshotInput {
  source: string;
  observedAt: number;
  subjectType: string;
  subjectAddress: string | null;
  payload: unknown;
  blockNumber?: number | null;
}

interface PoolRow {
  address: string;
  factory_address: string;
  amm_version: "v2" | "v3";
  token0: string;
  token1: string;
  fee_bps: number | null;
  created_block: number | null;
  created_tx_hash: string | null;
  source: "factory_log" | "research_seed";
}

function stringifyWithBigInts(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

interface PoolScheduleRow {
  tier: PoolTier;
  last_attempt_at: number | null;
  last_success_at: number | null;
  next_due_at: number;
  consecutive_inactive: number;
}

interface ShadowCandidateRow {
  protocol_hash: string;
  token_address: string;
  pair_address: string;
  candidate_key: string;
  first_observed_at: number;
  first_observed_block: number;
  snapshot_json: string;
}

export interface ConfirmatoryShadowCandidate {
  readonly protocolSha256: string;
  readonly tokenAddress: Address;
  readonly pairAddress: Address;
  readonly candidateKey: string;
  readonly firstObservedAt: number;
  readonly firstObservedBlock: number;
  readonly snapshot: JsonValue;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function shadowCandidateFromAction(action: Action): ShadowCandidateRow | null {
  if (action.type !== "record" || action.strategy !== "shadow-observer") return null;
  const value = action.payload.value;
  if (value === null || Array.isArray(value) || typeof value !== "object") return null;
  const snapshot = value as { readonly [key: string]: JsonValue };

  const protocolSha256 = snapshot.protocolSha256;
  const candidateKey = snapshot.candidateKey;
  const tokenAddress = snapshot.tokenAddress;
  const pairAddress = snapshot.pairAddress;
  const observedAt = snapshot.observedAt;
  const blockNumber = snapshot.blockNumber;
  if (
    snapshot.confirmatoryEligible !== true ||
    snapshot.status !== "pending_exact_replay" ||
    typeof protocolSha256 !== "string" ||
    !SHA256_PATTERN.test(protocolSha256) ||
    typeof candidateKey !== "string" ||
    candidateKey !== action.payload.key ||
    typeof tokenAddress !== "string" ||
    typeof pairAddress !== "string" ||
    typeof observedAt !== "number" ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < 0 ||
    typeof blockNumber !== "number" ||
    !Number.isSafeInteger(blockNumber) ||
    blockNumber < 0
  ) {
    return null;
  }

  try {
    const normalizedToken = getAddress(tokenAddress).toLowerCase();
    const normalizedPair = getAddress(pairAddress).toLowerCase();
    const expectedKey = [
      "shadow:v1",
      normalizedToken,
      normalizedPair,
      blockNumber,
      observedAt,
    ].join(":");
    if (candidateKey !== expectedKey) return null;
    return {
      protocol_hash: protocolSha256,
      token_address: normalizedToken,
      pair_address: normalizedPair,
      candidate_key: candidateKey,
      first_observed_at: observedAt,
      first_observed_block: blockNumber,
      snapshot_json: JSON.stringify(snapshot),
    };
  } catch {
    return null;
  }
}

export class ResearchDb {
  readonly database: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode = WAL;");
    this.database.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.database.close();
  }

  private migrate(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS scanner_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS raw_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        chain_id INTEGER NOT NULL,
        subject_type TEXT NOT NULL,
        subject_address TEXT,
        block_number INTEGER,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS raw_snapshots_subject_time
        ON raw_snapshots(subject_address, observed_at);

      CREATE TABLE IF NOT EXISTS pools (
        address TEXT PRIMARY KEY,
        factory_address TEXT NOT NULL,
        amm_version TEXT NOT NULL CHECK (amm_version IN ('v2', 'v3')),
        token0 TEXT NOT NULL,
        token1 TEXT NOT NULL,
        fee_bps INTEGER,
        created_block INTEGER,
        created_tx_hash TEXT,
        source TEXT NOT NULL,
        discovered_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS market_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        observed_at INTEGER NOT NULL,
        pair_address TEXT NOT NULL,
        base_token TEXT NOT NULL,
        quote_token TEXT NOT NULL,
        base_symbol TEXT NOT NULL,
        quote_symbol TEXT NOT NULL,
        price_usd REAL,
        liquidity_usd REAL,
        fdv REAL,
        market_cap REAL,
        volume_m5 REAL NOT NULL,
        volume_h1 REAL NOT NULL,
        volume_h6 REAL NOT NULL,
        volume_h24 REAL NOT NULL,
        buys_m5 INTEGER NOT NULL,
        sells_m5 INTEGER NOT NULL,
        buys_h1 INTEGER NOT NULL,
        sells_h1 INTEGER NOT NULL,
        buys_h6 INTEGER NOT NULL,
        sells_h6 INTEGER NOT NULL,
        buys_h24 INTEGER NOT NULL,
        sells_h24 INTEGER NOT NULL,
        pair_created_at INTEGER,
        fdv_liquidity_ratio REAL,
        eligible INTEGER NOT NULL,
        reject_reasons_json TEXT NOT NULL,
        raw_snapshot_id INTEGER NOT NULL REFERENCES raw_snapshots(id)
      );

      CREATE INDEX IF NOT EXISTS market_snapshots_pair_time
        ON market_snapshots(pair_address, observed_at);

      CREATE TABLE IF NOT EXISTS pool_state_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        observed_at INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        pair_address TEXT NOT NULL,
        amm_version TEXT NOT NULL,
        reserve0 TEXT,
        reserve1 TEXT,
        sqrt_price_x96 TEXT,
        tick INTEGER,
        active_liquidity TEXT,
        raw_snapshot_id INTEGER NOT NULL REFERENCES raw_snapshots(id)
      );

      CREATE INDEX IF NOT EXISTS pool_state_pair_block
        ON pool_state_snapshots(pair_address, block_number);

      CREATE TABLE IF NOT EXISTS scan_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        latest_block INTEGER,
        discovered_pools INTEGER NOT NULL DEFAULT 0,
        market_pairs INTEGER NOT NULL DEFAULT 0,
        state_snapshots INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS pool_schedule (
        pair_address TEXT PRIMARY KEY REFERENCES pools(address) ON DELETE CASCADE,
        tier TEXT NOT NULL CHECK (tier IN ('hot', 'warm', 'cold', 'archived')),
        last_attempt_at INTEGER,
        last_success_at INTEGER,
        last_market_activity_at INTEGER,
        next_due_at INTEGER NOT NULL,
        consecutive_inactive INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS pool_schedule_due
        ON pool_schedule(next_due_at, tier);

      CREATE TABLE IF NOT EXISTS engine_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action_type TEXT NOT NULL,
        strategy TEXT NOT NULL,
        event_sequence INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS engine_actions_sequence
        ON engine_actions(event_sequence, strategy);

      CREATE TABLE IF NOT EXISTS shadow_candidates (
        protocol_hash TEXT NOT NULL
          CHECK (length(protocol_hash) = 64 AND protocol_hash NOT GLOB '*[^0-9a-f]*'),
        token_address TEXT NOT NULL,
        pair_address TEXT NOT NULL,
        candidate_key TEXT NOT NULL,
        first_observed_at INTEGER NOT NULL,
        first_observed_block INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        PRIMARY KEY(protocol_hash, token_address, pair_address),
        UNIQUE(protocol_hash, candidate_key)
      );

      CREATE INDEX IF NOT EXISTS shadow_candidates_protocol_order
        ON shadow_candidates(
          protocol_hash, first_observed_block, first_observed_at,
          pair_address, token_address, candidate_key
        );

      CREATE TRIGGER IF NOT EXISTS shadow_candidates_no_update
        BEFORE UPDATE ON shadow_candidates
        BEGIN
          SELECT RAISE(ABORT, 'shadow candidates are immutable');
        END;

      CREATE TRIGGER IF NOT EXISTS shadow_candidates_no_delete
        BEFORE DELETE ON shadow_candidates
        BEGIN
          SELECT RAISE(ABORT, 'shadow candidates are immutable');
        END;

      CREATE TABLE IF NOT EXISTS paper_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proposal_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
        record_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS paper_executions_proposal
        ON paper_executions(proposal_id, recorded_at);

      INSERT OR IGNORE INTO pool_schedule(pair_address, tier, next_due_at)
        SELECT address, 'hot', 0 FROM pools;
    `);
  }

  beginRun(startedAt: number): number {
    const result = this.database
      .prepare("INSERT INTO scan_runs(started_at, status) VALUES (?, 'running')")
      .run(startedAt);
    return Number(result.lastInsertRowid);
  }

  completeRun(
    id: number,
    values: {
      completedAt: number;
      latestBlock: number;
      discoveredPools: number;
      marketPairs: number;
      stateSnapshots: number;
    },
  ): void {
    this.database
      .prepare(`
        UPDATE scan_runs
        SET completed_at = ?, status = 'complete', latest_block = ?,
            discovered_pools = ?, market_pairs = ?, state_snapshots = ?
        WHERE id = ?
      `)
      .run(
        values.completedAt,
        values.latestBlock,
        values.discoveredPools,
        values.marketPairs,
        values.stateSnapshots,
        id,
      );
  }

  failRun(id: number, completedAt: number, error: string): void {
    this.database
      .prepare(
        "UPDATE scan_runs SET completed_at = ?, status = 'failed', error = ? WHERE id = ?",
      )
      .run(completedAt, error, id);
  }

  insertRaw(input: RawSnapshotInput): number {
    const result = this.database
      .prepare(`
        INSERT INTO raw_snapshots(
          source, observed_at, chain_id, subject_type, subject_address,
          block_number, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.source,
        input.observedAt,
        CHAIN_ID,
        input.subjectType,
        input.subjectAddress?.toLowerCase() ?? null,
        input.blockNumber ?? null,
        JSON.stringify(input.payload),
      );
    return Number(result.lastInsertRowid);
  }

  getState(key: string): string | null {
    const row = this.database
      .prepare("SELECT value FROM scanner_state WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string, updatedAt: number): void {
    this.database
      .prepare(`
        INSERT INTO scanner_state(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value,
          updated_at = excluded.updated_at
      `)
      .run(key, value, updatedAt);
  }

  upsertPool(pool: PoolRecord, discoveredAt: number): void {
    this.database
      .prepare(`
        INSERT INTO pools(
          address, factory_address, amm_version, token0, token1, fee_bps,
          created_block, created_tx_hash, source, discovered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(address) DO UPDATE SET
          factory_address = excluded.factory_address,
          amm_version = excluded.amm_version,
          token0 = excluded.token0,
          token1 = excluded.token1,
          fee_bps = COALESCE(excluded.fee_bps, pools.fee_bps),
          created_block = COALESCE(excluded.created_block, pools.created_block),
          created_tx_hash = COALESCE(excluded.created_tx_hash, pools.created_tx_hash)
      `)
      .run(
        pool.address.toLowerCase(),
        pool.factoryAddress.toLowerCase(),
        pool.ammVersion,
        pool.token0.toLowerCase(),
        pool.token1.toLowerCase(),
        pool.feeBps,
        pool.createdBlock,
        pool.createdTxHash,
        pool.source,
        discoveredAt,
      );
    this.database
      .prepare(`
        INSERT OR IGNORE INTO pool_schedule(pair_address, tier, next_due_at)
        VALUES (?, 'hot', 0)
      `)
      .run(pool.address.toLowerCase());
  }

  listPools(): PoolRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM pools ORDER BY address")
      .all() as unknown as PoolRow[];
    return this.mapPools(rows ?? []);
  }

  private mapPools(rows: PoolRow[]): PoolRecord[] {
    return rows.map((row) => ({
      address: getAddress(row.address),
      factoryAddress: getAddress(row.factory_address),
      ammVersion: row.amm_version,
      token0: getAddress(row.token0),
      token1: getAddress(row.token1),
      feeBps: row.fee_bps,
      createdBlock: row.created_block,
      createdTxHash: row.created_tx_hash as `0x${string}` | null,
      source: row.source,
    }));
  }

  listDuePools(now: number, limit = Number.MAX_SAFE_INTEGER): PoolRecord[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Due-pool limit must be a positive safe integer");
    const rows = this.database
      .prepare(`
        SELECT pools.*
        FROM pools
        JOIN pool_schedule ON pool_schedule.pair_address = pools.address
        WHERE pool_schedule.next_due_at <= ?
        ORDER BY pool_schedule.next_due_at, pools.address
        LIMIT ?
      `)
      .all(now, limit) as unknown as PoolRow[];
    return this.mapPools(rows ?? []);
  }

  getPoolSchedule(address: Address): PoolScheduleState {
    const row = this.database
      .prepare(`
        SELECT tier, last_attempt_at, last_success_at, next_due_at,
               consecutive_inactive
        FROM pool_schedule WHERE pair_address = ?
      `)
      .get(address.toLowerCase()) as PoolScheduleRow | undefined;
    if (!row) throw new Error(`Missing schedule for pool ${address}`);
    return {
      tier: row.tier,
      lastAttemptAt: row.last_attempt_at,
      lastSuccessAt: row.last_success_at,
      nextDueAt: row.next_due_at,
      consecutiveInactive: row.consecutive_inactive,
    };
  }

  updatePoolSchedule(address: Address, update: PoolScheduleUpdate): void {
    this.database
      .prepare(`
        UPDATE pool_schedule
        SET tier = ?, last_attempt_at = ?, last_success_at = ?,
            last_market_activity_at = COALESCE(?, last_market_activity_at),
            next_due_at = ?, consecutive_inactive = ?
        WHERE pair_address = ?
      `)
      .run(
        update.tier,
        update.lastAttemptAt,
        update.lastSuccessAt,
        update.lastMarketActivityAt,
        update.nextDueAt,
        update.consecutiveInactive,
        address.toLowerCase(),
      );
  }

  countPoolsByTier(): Record<PoolScheduleRow["tier"], number> {
    const counts: Record<PoolScheduleRow["tier"], number> = {
      hot: 0,
      warm: 0,
      cold: 0,
      archived: 0,
    };
    const rows = this.database
      .prepare("SELECT tier, count(*) AS count FROM pool_schedule GROUP BY tier")
      .all() as unknown as Array<{ tier: PoolScheduleRow["tier"]; count: number }>;
    for (const row of rows) counts[row.tier] = Number(row.count);
    return counts;
  }

  insertEngineAction(action: Action): void {
    const shadowCandidate = shadowCandidateFromAction(action);
    this.database.exec("SAVEPOINT persist_engine_action");
    try {
      this.database
        .prepare(`
        INSERT INTO engine_actions(
          action_type, strategy, event_sequence, created_at, payload_json
        ) VALUES (?, ?, ?, ?, ?)
      `)
        .run(
          action.type,
          action.strategy,
          action.eventSequence,
          action.createdAt,
          JSON.stringify(action.payload),
        );

      if (shadowCandidate !== null) {
        this.database
          .prepare(`
            INSERT OR IGNORE INTO shadow_candidates(
              protocol_hash, token_address, pair_address, candidate_key,
              first_observed_at, first_observed_block, snapshot_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            shadowCandidate.protocol_hash,
            shadowCandidate.token_address,
            shadowCandidate.pair_address,
            shadowCandidate.candidate_key,
            shadowCandidate.first_observed_at,
            shadowCandidate.first_observed_block,
            shadowCandidate.snapshot_json,
          );
      }
      this.database.exec("RELEASE persist_engine_action");
    } catch (error) {
      this.database.exec("ROLLBACK TO persist_engine_action");
      this.database.exec("RELEASE persist_engine_action");
      throw error;
    }
  }

  listConfirmatoryCandidates(protocolSha256: string): ConfirmatoryShadowCandidate[] {
    if (!SHA256_PATTERN.test(protocolSha256)) return [];
    const rows = this.database
      .prepare(`
        SELECT protocol_hash, token_address, pair_address, candidate_key,
               first_observed_at, first_observed_block, snapshot_json
        FROM shadow_candidates
        WHERE protocol_hash = ?
        ORDER BY first_observed_block, first_observed_at, pair_address,
                 token_address, candidate_key
      `)
      .all(protocolSha256) as unknown as ShadowCandidateRow[];

    return rows.map((row) => ({
      protocolSha256: row.protocol_hash,
      tokenAddress: getAddress(row.token_address),
      pairAddress: getAddress(row.pair_address),
      candidateKey: row.candidate_key,
      firstObservedAt: row.first_observed_at,
      firstObservedBlock: row.first_observed_block,
      snapshot: JSON.parse(row.snapshot_json) as JsonValue,
    }));
  }

  insertPaperExecution(record: PaperExecutionRecord, recordedAt = Date.now()): void {
    this.database
      .prepare(`
        INSERT INTO paper_executions(
          proposal_id, recorded_at, status, record_json
        ) VALUES (?, ?, ?, ?)
      `)
      .run(
        record.proposal.id,
        recordedAt,
        record.status,
        stringifyWithBigInts(record),
      );
  }

  insertMarketSnapshot(rawSnapshotId: number, row: NormalizedMarketSnapshot): void {
    this.database
      .prepare(`
        INSERT INTO market_snapshots(
          observed_at, pair_address, base_token, quote_token, base_symbol,
          quote_symbol, price_usd, liquidity_usd, fdv, market_cap,
          volume_m5, volume_h1, volume_h6, volume_h24,
          buys_m5, sells_m5, buys_h1, sells_h1, buys_h6, sells_h6,
          buys_h24, sells_h24, pair_created_at, fdv_liquidity_ratio,
          eligible, reject_reasons_json, raw_snapshot_id
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
        )
      `)
      .run(
        row.observedAt,
        row.pairAddress.toLowerCase(),
        row.baseToken.toLowerCase(),
        row.quoteToken.toLowerCase(),
        row.baseSymbol,
        row.quoteSymbol,
        row.priceUsd,
        row.liquidityUsd,
        row.fdv,
        row.marketCap,
        row.volumeM5,
        row.volumeH1,
        row.volumeH6,
        row.volumeH24,
        row.buysM5,
        row.sellsM5,
        row.buysH1,
        row.sellsH1,
        row.buysH6,
        row.sellsH6,
        row.buysH24,
        row.sellsH24,
        row.pairCreatedAt,
        row.fdvLiquidityRatio,
        row.eligible ? 1 : 0,
        JSON.stringify(row.rejectReasons),
        rawSnapshotId,
      );
  }

  insertPoolState(rawSnapshotId: number, row: PoolStateSnapshot): void {
    this.database
      .prepare(`
        INSERT INTO pool_state_snapshots(
          observed_at, block_number, pair_address, amm_version, reserve0,
          reserve1, sqrt_price_x96, tick, active_liquidity, raw_snapshot_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.observedAt,
        row.blockNumber,
        row.pairAddress.toLowerCase(),
        row.ammVersion,
        row.reserve0,
        row.reserve1,
        row.sqrtPriceX96,
        row.tick,
        row.activeLiquidity,
        rawSnapshotId,
      );
  }
}
