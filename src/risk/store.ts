import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";
import {
  TRANSFER_TOPIC,
  V3_BURN_TOPIC,
  V3_DECREASE_LIQUIDITY_TOPIC,
  V3_INCREASE_LIQUIDITY_TOPIC,
  V3_MINT_TOPIC,
} from "./logs.js";
import type { OrderedLog } from "./types.js";

export type RiskSubjectKind = "token_transfer" | "v2_lp_transfer" | "v3_pool_liquidity" | "v3_position_manager";

export interface RiskSubject {
  readonly kind: RiskSubjectKind;
  readonly address: Address;
  readonly fromBlock: number;
  readonly throughBlock: number;
}

export interface StoredRiskSubject extends RiskSubject {
  readonly id: string;
  readonly nextBlock: number;
  readonly status: "pending" | "complete";
}

interface SubjectRow {
  subject_id: string;
  kind: RiskSubjectKind;
  address: string;
  from_block: number;
  through_block: number;
  next_block: number;
  status: "pending" | "complete";
}

interface LogRow {
  address: string;
  block_number: number;
  transaction_index: number;
  log_index: number;
  transaction_hash: string;
  topics_json: string;
  data: string;
  removed: number;
}

function blockNumber(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

function normalizeAddress(address: string): Address {
  return getAddress(address);
}

function normalizeHex(value: string, bytes: number | null, name: string): Hex {
  const pattern = bytes === null
    ? /^0x(?:[0-9a-fA-F]{2})*$/u
    : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`, "u");
  if (!pattern.test(value)) throw new TypeError(`${name} is not valid hex`);
  return value.toLowerCase() as Hex;
}

function mapSubject(row: SubjectRow): StoredRiskSubject {
  return {
    id: row.subject_id,
    kind: row.kind,
    address: normalizeAddress(row.address),
    fromBlock: row.from_block,
    throughBlock: row.through_block,
    nextBlock: row.next_block,
    status: row.status,
  };
}

function mapLog(row: LogRow): OrderedLog {
  const parsed = JSON.parse(row.topics_json) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Stored log topics are not an array");
  const topics = parsed.map((topic, index) => {
    if (typeof topic !== "string") throw new Error(`Stored log topic ${index} is not a string`);
    return normalizeHex(topic, 32, `Stored log topic ${index}`);
  });
  return {
    address: normalizeAddress(row.address),
    blockNumber: row.block_number,
    transactionIndex: row.transaction_index,
    logIndex: row.log_index,
    transactionHash: normalizeHex(row.transaction_hash, 32, "Stored transaction hash"),
    topics,
    data: normalizeHex(row.data, null, "Stored log data"),
    removed: row.removed === 1,
  };
}

function subjectTopics(kind: RiskSubjectKind): ReadonlySet<string> {
  return new Set(kind === "v3_pool_liquidity"
    ? [V3_MINT_TOPIC, V3_BURN_TOPIC]
    : kind === "v3_position_manager"
      ? [TRANSFER_TOPIC, V3_INCREASE_LIQUIDITY_TOPIC, V3_DECREASE_LIQUIDITY_TOPIC]
      : [TRANSFER_TOPIC]);
}

export function riskSubjectId(subject: RiskSubject): string {
  blockNumber(subject.fromBlock, "Subject fromBlock");
  if (blockNumber(subject.throughBlock, "Subject throughBlock") < subject.fromBlock) {
    throw new RangeError("Subject throughBlock must not precede fromBlock");
  }
  return `${subject.kind}:${normalizeAddress(subject.address).toLowerCase()}:${subject.fromBlock}`;
}

export class RiskLogStore {
  readonly database: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS risk_subjects (
        subject_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('token_transfer', 'v2_lp_transfer', 'v3_pool_liquidity', 'v3_position_manager')),
        address TEXT NOT NULL,
        from_block INTEGER NOT NULL CHECK(from_block >= 0),
        through_block INTEGER NOT NULL CHECK(through_block >= from_block),
        next_block INTEGER NOT NULL CHECK(next_block >= from_block),
        status TEXT NOT NULL CHECK(status IN ('pending', 'complete')),
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS risk_logs (
        address TEXT NOT NULL,
        block_number INTEGER NOT NULL CHECK(block_number >= 0),
        transaction_index INTEGER NOT NULL CHECK(transaction_index >= 0),
        log_index INTEGER NOT NULL CHECK(log_index >= 0),
        transaction_hash TEXT NOT NULL,
        topics_json TEXT NOT NULL,
        data TEXT NOT NULL,
        removed INTEGER NOT NULL CHECK(removed IN (0, 1)),
        PRIMARY KEY(address, transaction_hash, log_index)
      );

      CREATE INDEX IF NOT EXISTS risk_logs_replay
        ON risk_logs(address, block_number, transaction_index, log_index);
    `);
  }

  close(): void {
    this.database.close();
  }

  registerSubject(subject: RiskSubject, updatedAtMs = Date.now()): StoredRiskSubject {
    const id = riskSubjectId(subject);
    const address = normalizeAddress(subject.address).toLowerCase();
    this.database.prepare(`
      INSERT INTO risk_subjects(
        subject_id, kind, address, from_block, through_block, next_block, status, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(subject_id) DO UPDATE SET
        through_block = MAX(risk_subjects.through_block, excluded.through_block),
        status = CASE
          WHEN risk_subjects.next_block > MAX(risk_subjects.through_block, excluded.through_block)
          THEN 'complete' ELSE 'pending' END,
        updated_at_ms = excluded.updated_at_ms
    `).run(id, subject.kind, address, subject.fromBlock, subject.throughBlock, subject.fromBlock, updatedAtMs);
    return this.requireSubject(id);
  }

  getSubject(id: string): StoredRiskSubject | null {
    const row = this.database.prepare(`
      SELECT subject_id, kind, address, from_block, through_block, next_block, status
      FROM risk_subjects WHERE subject_id = ?
    `).get(id) as SubjectRow | undefined;
    return row === undefined ? null : mapSubject(row);
  }

  private requireSubject(id: string): StoredRiskSubject {
    const subject = this.getSubject(id);
    if (subject === null) throw new Error(`Unknown risk subject: ${id}`);
    return subject;
  }

  listSubjects(): StoredRiskSubject[] {
    const rows = this.database.prepare(`
      SELECT subject_id, kind, address, from_block, through_block, next_block, status
      FROM risk_subjects ORDER BY kind, address, from_block
    `).all() as unknown as SubjectRow[];
    return rows.map(mapSubject);
  }

  commitRange(input: {
    readonly subjectId: string;
    readonly fromBlock: number;
    readonly toBlock: number;
    readonly logs: readonly OrderedLog[];
    readonly updatedAtMs?: number;
  }): void {
    blockNumber(input.fromBlock, "Committed fromBlock");
    if (blockNumber(input.toBlock, "Committed toBlock") < input.fromBlock) {
      throw new RangeError("Committed toBlock must not precede fromBlock");
    }
    const subject = this.requireSubject(input.subjectId);
    const allowedTopics = subjectTopics(subject.kind);
    if (subject.nextBlock !== input.fromBlock) {
      throw new Error(`Noncontiguous risk range: expected block ${subject.nextBlock}, received ${input.fromBlock}`);
    }
    if (input.toBlock > subject.throughBlock) {
      throw new Error(`Committed range exceeds decision block ${subject.throughBlock}`);
    }

    const normalizedLogs = input.logs.map((log) => {
      if (normalizeAddress(log.address).toLowerCase() !== subject.address.toLowerCase()) {
        throw new Error(`Log address does not match risk subject ${subject.id}`);
      }
      if (log.blockNumber < input.fromBlock || log.blockNumber > input.toBlock) {
        throw new Error(`Log at block ${log.blockNumber} lies outside committed range`);
      }
      blockNumber(log.transactionIndex, "Log transactionIndex");
      blockNumber(log.logIndex, "Log logIndex");
      const topics = log.topics.map((topic, index) => normalizeHex(topic, 32, `Log topic ${index}`));
      if (topics.length === 0) throw new Error("Risk log must contain topic0");
      if (!allowedTopics.has(topics[0]!)) throw new Error(`Unexpected topic0 for ${subject.kind}`);
      return {
        address: subject.address.toLowerCase(),
        blockNumber: log.blockNumber,
        transactionIndex: log.transactionIndex,
        logIndex: log.logIndex,
        transactionHash: normalizeHex(log.transactionHash, 32, "Log transactionHash"),
        topicsJson: JSON.stringify(topics),
        data: normalizeHex(log.data, null, "Log data"),
        removed: log.removed === true ? 1 : 0,
      };
    });

    const existing = this.database.prepare(`
      SELECT block_number, transaction_index, topics_json, data, removed
      FROM risk_logs WHERE address = ? AND transaction_hash = ? AND log_index = ?
    `);
    const insert = this.database.prepare(`
      INSERT OR IGNORE INTO risk_logs(
        address, block_number, transaction_index, log_index,
        transaction_hash, topics_json, data, removed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const log of normalizedLogs) {
        const prior = existing.get(log.address, log.transactionHash, log.logIndex) as {
          block_number: number;
          transaction_index: number;
          topics_json: string;
          data: string;
          removed: number;
        } | undefined;
        if (prior !== undefined && (
          prior.block_number !== log.blockNumber ||
          prior.transaction_index !== log.transactionIndex ||
          prior.topics_json !== log.topicsJson ||
          prior.data !== log.data ||
          prior.removed !== log.removed
        )) {
          throw new Error("Conflicting duplicate risk log");
        }
        insert.run(
          log.address,
          log.blockNumber,
          log.transactionIndex,
          log.logIndex,
          log.transactionHash,
          log.topicsJson,
          log.data,
          log.removed,
        );
      }
      const nextBlock = input.toBlock + 1;
      this.database.prepare(`
        UPDATE risk_subjects
        SET next_block = ?,
            status = CASE WHEN ? > through_block THEN 'complete' ELSE 'pending' END,
            updated_at_ms = ?
        WHERE subject_id = ?
      `).run(nextBlock, nextBlock, input.updatedAtMs ?? Date.now(), subject.id);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  getReplay(subjectId: string): { readonly subject: StoredRiskSubject; readonly logs: OrderedLog[] } {
    const subject = this.requireSubject(subjectId);
    return this.getReplayThrough(subjectId, subject.throughBlock);
  }

  getReplayThrough(subjectId: string, throughBlock: number): { readonly subject: StoredRiskSubject; readonly logs: OrderedLog[] } {
    const subject = this.requireSubject(subjectId);
    const boundedThroughBlock = Math.min(blockNumber(throughBlock, "Replay throughBlock"), subject.throughBlock);
    const rows = this.database.prepare(`
      SELECT address, block_number, transaction_index, log_index,
             transaction_hash, topics_json, data, removed
      FROM risk_logs
      WHERE address = ? AND block_number BETWEEN ? AND ?
      ORDER BY block_number, transaction_index, log_index
    `).all(
      subject.address.toLowerCase(),
      subject.fromBlock,
      boundedThroughBlock,
    ) as unknown as LogRow[];
    const allowedTopics = subjectTopics(subject.kind);
    return {
      subject,
      logs: rows.map(mapLog).filter((log) => allowedTopics.has(log.topics[0]?.toLowerCase() ?? "")),
    };
  }

  countLogs(): number {
    const row = this.database.prepare("SELECT count(*) AS count FROM risk_logs").get() as { count: number };
    return Number(row.count);
  }
}
