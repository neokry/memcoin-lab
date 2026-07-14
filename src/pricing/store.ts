import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import type { ChainlinkRound } from "./chainlink.js";

interface RoundRow {
  round_id: string;
  answer_e8: string;
  updated_at: number;
  block_number: number;
  transaction_hash: string;
  log_index: number;
}

export type PriceLookup =
  | { readonly status: "missing"; readonly round: null; readonly ageSeconds: null }
  | { readonly status: "valid" | "stale"; readonly round: ChainlinkRound; readonly ageSeconds: number };

function normalizeFeedAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/u.test(address)) throw new Error(`Invalid feed address: ${address}`);
  return address.toLowerCase();
}

function validateLookupInput(asOfTimestamp: number, maximumAgeSeconds: number): void {
  if (!Number.isSafeInteger(asOfTimestamp) || asOfTimestamp < 0) {
    throw new RangeError("As-of timestamp must be a nonnegative integer in seconds");
  }
  if (!Number.isSafeInteger(maximumAgeSeconds) || maximumAgeSeconds < 0) {
    throw new RangeError("Maximum age must be a nonnegative integer in seconds");
  }
}

function mapRound(row: RoundRow): ChainlinkRound {
  return {
    roundId: BigInt(row.round_id),
    answerE8: BigInt(row.answer_e8),
    updatedAt: row.updated_at,
    blockNumber: row.block_number,
    transactionHash: row.transaction_hash as Hex,
    logIndex: row.log_index,
  };
}

function classify(row: RoundRow | undefined, asOfTimestamp: number, maximumAgeSeconds: number): PriceLookup {
  if (row === undefined) return { status: "missing", round: null, ageSeconds: null };
  const round = mapRound(row);
  const ageSeconds = asOfTimestamp - round.updatedAt;
  if (ageSeconds < 0) throw new Error("Price lookup attempted to use a future Chainlink round");
  return {
    status: ageSeconds <= maximumAgeSeconds ? "valid" : "stale",
    round,
    ageSeconds,
  };
}

export class ChainlinkPriceStore {
  readonly database: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS chainlink_rounds (
        feed_address TEXT NOT NULL,
        round_id TEXT NOT NULL,
        answer_e8 TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        transaction_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        PRIMARY KEY(feed_address, round_id),
        UNIQUE(feed_address, block_number, log_index),
        CHECK(CAST(answer_e8 AS REAL) > 0),
        CHECK(updated_at > 0),
        CHECK(block_number >= 0),
        CHECK(log_index >= 0)
      );

      CREATE INDEX IF NOT EXISTS chainlink_rounds_feed_block
        ON chainlink_rounds(feed_address, block_number DESC, log_index DESC);
      CREATE INDEX IF NOT EXISTS chainlink_rounds_feed_time
        ON chainlink_rounds(feed_address, updated_at DESC, block_number DESC, log_index DESC);

      CREATE TABLE IF NOT EXISTS chainlink_scan_progress (
        feed_address TEXT PRIMARY KEY,
        next_block INTEGER NOT NULL CHECK(next_block >= 0),
        updated_at_ms INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.database.close();
  }

  getNextBlock(feedAddress: string, startBlock: number): number {
    if (!Number.isSafeInteger(startBlock) || startBlock < 0) throw new RangeError("Start block must be nonnegative");
    const row = this.database
      .prepare("SELECT next_block FROM chainlink_scan_progress WHERE feed_address = ?")
      .get(normalizeFeedAddress(feedAddress)) as { next_block: number } | undefined;
    return row?.next_block ?? startBlock;
  }

  commitRange(input: {
    readonly feedAddress: string;
    readonly fromBlock: number;
    readonly toBlock: number;
    readonly rounds: readonly ChainlinkRound[];
    readonly updatedAtMs?: number;
  }): void {
    if (!Number.isSafeInteger(input.fromBlock) || !Number.isSafeInteger(input.toBlock) ||
        input.fromBlock < 0 || input.toBlock < input.fromBlock) {
      throw new RangeError("Invalid committed block range");
    }
    const feedAddress = normalizeFeedAddress(input.feedAddress);
    const current = this.database
      .prepare("SELECT next_block FROM chainlink_scan_progress WHERE feed_address = ?")
      .get(feedAddress) as { next_block: number } | undefined;
    if (current !== undefined && current.next_block !== input.fromBlock) {
      throw new Error(`Noncontiguous scan range: expected block ${current.next_block}, received ${input.fromBlock}`);
    }
    for (const round of input.rounds) {
      if (round.blockNumber < input.fromBlock || round.blockNumber > input.toBlock) {
        throw new Error(`Round ${round.roundId} lies outside the committed block range`);
      }
      if (round.answerE8 <= 0n) throw new Error("Chainlink answer must be positive");
    }

    const insert = this.database.prepare(`
      INSERT INTO chainlink_rounds(
        feed_address, round_id, answer_e8, updated_at, block_number,
        transaction_hash, log_index
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(feed_address, round_id) DO UPDATE SET
        answer_e8 = excluded.answer_e8,
        updated_at = excluded.updated_at,
        block_number = excluded.block_number,
        transaction_hash = excluded.transaction_hash,
        log_index = excluded.log_index
    `);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const round of input.rounds) {
        insert.run(
          feedAddress,
          round.roundId.toString(),
          round.answerE8.toString(),
          round.updatedAt,
          round.blockNumber,
          round.transactionHash.toLowerCase(),
          round.logIndex,
        );
      }
      this.database.prepare(`
        INSERT INTO chainlink_scan_progress(feed_address, next_block, updated_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(feed_address) DO UPDATE SET
          next_block = excluded.next_block,
          updated_at_ms = excluded.updated_at_ms
      `).run(feedAddress, input.toBlock + 1, input.updatedAtMs ?? Date.now());
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  lookupAsOfBlock(input: {
    readonly feedAddress: string;
    readonly blockNumber: number;
    readonly asOfTimestamp: number;
    readonly maximumAgeSeconds: number;
  }): PriceLookup {
    if (!Number.isSafeInteger(input.blockNumber) || input.blockNumber < 0) {
      throw new RangeError("As-of block must be a nonnegative integer");
    }
    validateLookupInput(input.asOfTimestamp, input.maximumAgeSeconds);
    const row = this.database.prepare(`
      SELECT round_id, answer_e8, updated_at, block_number, transaction_hash, log_index
      FROM chainlink_rounds
      WHERE feed_address = ? AND block_number <= ? AND updated_at <= ?
      ORDER BY block_number DESC, log_index DESC
      LIMIT 1
    `).get(
      normalizeFeedAddress(input.feedAddress),
      input.blockNumber,
      input.asOfTimestamp,
    ) as RoundRow | undefined;
    return classify(row, input.asOfTimestamp, input.maximumAgeSeconds);
  }

  lookupAsOfTimestamp(input: {
    readonly feedAddress: string;
    readonly asOfTimestamp: number;
    readonly maximumAgeSeconds: number;
  }): PriceLookup {
    validateLookupInput(input.asOfTimestamp, input.maximumAgeSeconds);
    const row = this.database.prepare(`
      SELECT round_id, answer_e8, updated_at, block_number, transaction_hash, log_index
      FROM chainlink_rounds
      WHERE feed_address = ? AND updated_at <= ?
      ORDER BY updated_at DESC, block_number DESC, log_index DESC
      LIMIT 1
    `).get(normalizeFeedAddress(input.feedAddress), input.asOfTimestamp) as RoundRow | undefined;
    return classify(row, input.asOfTimestamp, input.maximumAgeSeconds);
  }

  countRounds(feedAddress: string): number {
    const row = this.database.prepare(
      "SELECT count(*) AS count FROM chainlink_rounds WHERE feed_address = ?",
    ).get(normalizeFeedAddress(feedAddress)) as { count: number };
    return Number(row.count);
  }
}
