import type { Address, Hex } from "viem";
import type { RpcLog } from "../sources/rpc.js";
import {
  ANSWER_UPDATED_TOPIC,
  CHAINLINK_ETH_USD_AGGREGATOR,
  CHAINLINK_ETH_USD_PROXY,
  CHAINLINK_ETH_USD_START_BLOCK,
  decodeAnswerUpdatedLog,
} from "./chainlink.js";
import type { ChainlinkPriceStore } from "./store.js";

export interface PricingLogRpc {
  getBlockNumber(): Promise<number>;
  getLogs(filter: {
    address: Address;
    topic0: Hex;
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]>;
}

export interface ChainlinkIndexerOptions {
  readonly feedAddress?: Address;
  readonly aggregatorAddress?: Address;
  readonly startBlock?: number;
  readonly chunkSize?: number;
  readonly confirmationBlocks?: number;
  readonly retryAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export interface IndexScanResult {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly nextBlock: number;
  readonly chunks: number;
  readonly rounds: number;
  readonly complete: boolean;
}

function nonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a nonnegative integer`);
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

export class ChainlinkRoundIndexer {
  private readonly feedAddress: Address;
  private readonly aggregatorAddress: Address;
  private readonly startBlock: number;
  private readonly chunkSize: number;
  private readonly confirmationBlocks: number;
  private readonly retryAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(
    private readonly store: ChainlinkPriceStore,
    private readonly rpc: PricingLogRpc,
    options: ChainlinkIndexerOptions = {},
  ) {
    this.feedAddress = options.feedAddress ?? CHAINLINK_ETH_USD_PROXY;
    this.aggregatorAddress = options.aggregatorAddress ?? CHAINLINK_ETH_USD_AGGREGATOR;
    this.startBlock = nonnegativeInteger(options.startBlock ?? CHAINLINK_ETH_USD_START_BLOCK, "Start block");
    this.chunkSize = positiveInteger(options.chunkSize ?? 50_000, "Chunk size");
    this.confirmationBlocks = nonnegativeInteger(options.confirmationBlocks ?? 20, "Confirmation blocks");
    this.retryAttempts = positiveInteger(options.retryAttempts ?? 5, "Retry attempts");
    this.retryBaseDelayMs = nonnegativeInteger(options.retryBaseDelayMs ?? 500, "Retry base delay");
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  private async getLogs(fromBlock: number, toBlock: number): Promise<RpcLog[]> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.retryAttempts; attempt += 1) {
      try {
        return await this.rpc.getLogs({
          address: this.aggregatorAddress,
          topic0: ANSWER_UPDATED_TOPIC,
          fromBlock,
          toBlock,
        });
      } catch (error) {
        lastError = error;
        if (attempt + 1 < this.retryAttempts) {
          await this.sleep(this.retryBaseDelayMs * 2 ** attempt);
        }
      }
    }
    throw lastError;
  }

  async scan(input: { readonly toBlock?: number; readonly maximumChunks?: number } = {}): Promise<IndexScanResult> {
    const latestBlock = input.toBlock ?? await this.rpc.getBlockNumber() - this.confirmationBlocks;
    nonnegativeInteger(latestBlock, "Target block");
    const maximumChunks = input.maximumChunks ?? Number.MAX_SAFE_INTEGER;
    positiveInteger(maximumChunks, "Maximum chunks");
    const initialBlock = this.store.getNextBlock(this.feedAddress, this.startBlock);
    let nextBlock = initialBlock;
    let chunks = 0;
    let rounds = 0;

    while (nextBlock <= latestBlock && chunks < maximumChunks) {
      const toBlock = Math.min(latestBlock, nextBlock + this.chunkSize - 1);
      const logs = await this.getLogs(nextBlock, toBlock);
      const decoded = logs
        .map((log) => decodeAnswerUpdatedLog(log, this.aggregatorAddress))
        .sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex);
      this.store.commitRange({
        feedAddress: this.feedAddress,
        fromBlock: nextBlock,
        toBlock,
        rounds: decoded,
      });
      nextBlock = toBlock + 1;
      chunks += 1;
      rounds += decoded.length;
    }

    return {
      fromBlock: initialBlock,
      toBlock: latestBlock,
      nextBlock,
      chunks,
      rounds,
      complete: nextBlock > latestBlock,
    };
  }
}
