import { getAddress, type Address, type Hex } from "viem";
import type { RpcLog } from "../sources/rpc.js";
import {
  TRANSFER_TOPIC,
  V3_BURN_TOPIC,
  V3_DECREASE_LIQUIDITY_TOPIC,
  V3_INCREASE_LIQUIDITY_TOPIC,
  V3_MINT_TOPIC,
} from "./logs.js";
import {
  RiskLogStore,
  riskSubjectId,
  type RiskSubject,
  type RiskSubjectKind,
  type StoredRiskSubject,
} from "./store.js";
import type { OrderedLog } from "./types.js";

export interface RiskManifest {
  readonly subjects: readonly RiskSubject[];
}

export interface RiskLogRpc {
  getLogs(filter: {
    address: Address;
    topic0: Hex;
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]>;
  getGroupedLogs?(filter: {
    addresses: readonly Address[];
    topic0s: readonly Hex[];
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]>;
}

export interface RiskIndexerOptions {
  readonly chunkSize?: number;
  readonly retryAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly requestDelayMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface SubjectScanResult {
  readonly subjectId: string;
  readonly fromBlock: number;
  readonly throughBlock: number;
  readonly nextBlock: number;
  readonly chunks: number;
  readonly logs: number;
  readonly complete: boolean;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function nonnegativeInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

function parseKind(value: unknown): RiskSubjectKind {
  if (value === "token_transfer" || value === "v2_lp_transfer" || value === "v3_pool_liquidity" || value === "v3_position_manager") return value;
  throw new TypeError(`Unsupported risk subject kind: ${String(value)}`);
}

function parseSubject(value: unknown, index: number): RiskSubject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Manifest subject ${index} must be an object`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.address !== "string") throw new TypeError(`Manifest subject ${index} requires an address`);
  const fromValue = record.fromBlock ?? record.creationBlock;
  const throughValue = record.throughBlock ?? record.throughDecisionBlock;
  const fromBlock = nonnegativeInteger(fromValue, `Manifest subject ${index} fromBlock`);
  const throughBlock = nonnegativeInteger(throughValue, `Manifest subject ${index} throughBlock`);
  if (throughBlock < fromBlock) throw new RangeError(`Manifest subject ${index} ends before it starts`);
  return {
    kind: parseKind(record.kind),
    address: getAddress(record.address),
    fromBlock,
    throughBlock,
  };
}

export function parseRiskManifest(value: unknown): RiskManifest {
  const values = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object" && Array.isArray((value as { subjects?: unknown }).subjects)
      ? (value as { subjects: unknown[] }).subjects
      : null;
  if (values === null) throw new TypeError("Risk manifest must be an array or an object with a subjects array");
  const subjects = values.map(parseSubject);
  const ids = new Set<string>();
  for (const subject of subjects) {
    const id = riskSubjectId(subject);
    if (ids.has(id)) throw new Error(`Risk manifest contains duplicate subject ${id}`);
    ids.add(id);
  }
  return { subjects };
}

function orderedLog(log: RpcLog): OrderedLog {
  if (log.transactionIndex === undefined) throw new Error("RPC log is missing transactionIndex");
  const blockNumber = Number.parseInt(log.blockNumber, 16);
  const transactionIndex = Number.parseInt(log.transactionIndex, 16);
  const logIndex = Number.parseInt(log.logIndex, 16);
  nonnegativeInteger(blockNumber, "RPC log blockNumber");
  nonnegativeInteger(transactionIndex, "RPC log transactionIndex");
  nonnegativeInteger(logIndex, "RPC log logIndex");
  return {
    address: getAddress(log.address),
    blockNumber,
    transactionIndex,
    logIndex,
    transactionHash: log.transactionHash,
    topics: log.topics,
    data: log.data,
    removed: log.removed,
  };
}

function topicsFor(subject: StoredRiskSubject): readonly Hex[] {
  return subject.kind === "v3_pool_liquidity"
    ? [V3_MINT_TOPIC, V3_BURN_TOPIC]
    : subject.kind === "v3_position_manager"
      ? [TRANSFER_TOPIC, V3_INCREASE_LIQUIDITY_TOPIC, V3_DECREASE_LIQUIDITY_TOPIC]
      : [TRANSFER_TOPIC];
}

export class RiskLogIndexer {
  private readonly chunkSize: number;
  private readonly retryAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly requestDelayMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(
    private readonly store: RiskLogStore,
    private readonly rpc: RiskLogRpc,
    options: RiskIndexerOptions = {},
  ) {
    this.chunkSize = positiveInteger(options.chunkSize ?? 25_000, "Chunk size");
    this.retryAttempts = positiveInteger(options.retryAttempts ?? 5, "Retry attempts");
    this.retryBaseDelayMs = nonnegativeInteger(options.retryBaseDelayMs ?? 500, "Retry base delay");
    this.requestDelayMs = nonnegativeInteger(options.requestDelayMs ?? 0, "Request delay");
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  private async retry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.retryAttempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (attempt + 1 < this.retryAttempts) await this.sleep(this.retryBaseDelayMs * 2 ** attempt);
      }
    }
    throw lastError;
  }

  private async fetch(subject: StoredRiskSubject, fromBlock: number, toBlock: number): Promise<OrderedLog[]> {
    const topics = topicsFor(subject);
    let logs: RpcLog[];
    if (topics.length > 1 && this.rpc.getGroupedLogs !== undefined) {
      logs = await this.retry(() => this.rpc.getGroupedLogs!({
        addresses: [subject.address],
        topic0s: topics,
        fromBlock,
        toBlock,
      }));
    } else {
      const groups: RpcLog[][] = [];
      for (const topic0 of topics) {
        groups.push(await this.retry(() => this.rpc.getLogs({
          address: subject.address,
          topic0,
          fromBlock,
          toBlock,
        })));
      }
      logs = groups.flat();
    }
    const allowedTopics = new Set(topics.map((topic) => topic.toLowerCase()));
    return logs
      .map(orderedLog)
      .map((log) => {
        if (log.address.toLowerCase() !== subject.address.toLowerCase()) {
          throw new Error(`RPC returned a log for an unrequested address: ${log.address}`);
        }
        if (!allowedTopics.has(log.topics[0]?.toLowerCase() ?? "")) {
          throw new Error(`RPC returned an unexpected topic for ${subject.kind}`);
        }
        return log;
      })
      .sort((left, right) => left.blockNumber - right.blockNumber ||
        left.transactionIndex - right.transactionIndex || left.logIndex - right.logIndex);
  }

  async scanSubject(subjectInput: RiskSubject, maximumChunks = Number.MAX_SAFE_INTEGER): Promise<SubjectScanResult> {
    positiveInteger(maximumChunks, "Maximum chunks");
    let subject = this.store.registerSubject(subjectInput);
    const initialBlock = subject.nextBlock;
    let chunks = 0;
    let logs = 0;
    while (subject.nextBlock <= subject.throughBlock && chunks < maximumChunks) {
      const toBlock = Math.min(subject.throughBlock, subject.nextBlock + this.chunkSize - 1);
      const chunkLogs = await this.fetch(subject, subject.nextBlock, toBlock);
      this.store.commitRange({
        subjectId: subject.id,
        fromBlock: subject.nextBlock,
        toBlock,
        logs: chunkLogs,
      });
      chunks += 1;
      logs += chunkLogs.length;
      subject = this.store.getSubject(subject.id)!;
      if (this.requestDelayMs > 0) await this.sleep(this.requestDelayMs);
    }
    return {
      subjectId: subject.id,
      fromBlock: initialBlock,
      throughBlock: subject.throughBlock,
      nextBlock: subject.nextBlock,
      chunks,
      logs,
      complete: subject.status === "complete",
    };
  }

  async scanManifest(
    manifest: RiskManifest,
    options: { readonly maximumChunksPerSubject?: number; readonly maximumSubjects?: number } = {},
  ): Promise<SubjectScanResult[]> {
    const maximumChunks = options.maximumChunksPerSubject ?? Number.MAX_SAFE_INTEGER;
    const maximumSubjects = options.maximumSubjects ?? Number.MAX_SAFE_INTEGER;
    positiveInteger(maximumChunks, "Maximum chunks per subject");
    positiveInteger(maximumSubjects, "Maximum subjects");
    for (const subject of manifest.subjects) this.store.registerSubject(subject);
    const results: SubjectScanResult[] = [];
    for (const subject of manifest.subjects.slice(0, maximumSubjects)) {
      results.push(await this.scanSubject(subject, maximumChunks));
    }
    return results;
  }
}
