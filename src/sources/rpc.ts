import type { Address, Hex } from "viem";

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export interface RpcLog {
  address: Address;
  blockNumber: Hex;
  transactionHash: Hex;
  transactionIndex?: Hex;
  logIndex: Hex;
  data: Hex;
  topics: Hex[];
  removed: boolean;
}

export interface RpcObserver {
  onCall(method: string): void;
  onFailure(method: string): void;
}

export interface RpcRetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly timeoutMs?: number;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

interface ResolvedRpcRetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly timeoutMs: number;
  readonly sleep: (delayMs: number) => Promise<void>;
}

class RetryableRpcTransportError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RetryableRpcTransportError";
  }
}

const DEFAULT_RETRY_OPTIONS: ResolvedRpcRetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 250,
  maxDelayMs: 4_000,
  timeoutMs: 20_000,
  sleep: async (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

function resolveRetryOptions(options?: RpcRetryOptions): ResolvedRpcRetryOptions {
  const resolved = { ...DEFAULT_RETRY_OPTIONS, ...options };
  if (!Number.isInteger(resolved.maxAttempts) || resolved.maxAttempts < 1) {
    throw new Error("RPC maxAttempts must be a positive integer");
  }
  for (const [name, value] of [
    ["baseDelayMs", resolved.baseDelayMs],
    ["maxDelayMs", resolved.maxDelayMs],
    ["timeoutMs", resolved.timeoutMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`RPC ${name} must be non-negative`);
  }
  return resolved;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - Date.now());
}

export class RpcClient {
  private id = 0;
  private readonly retry: ResolvedRpcRetryOptions;

  constructor(
    private readonly url: string,
    private readonly observer?: RpcObserver,
    retryOptions?: RpcRetryOptions,
  ) {
    this.retry = resolveRetryOptions(retryOptions);
  }

  private async post(body: string, errorPrefix: string): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt += 1) {
      try {
        let response: Response;
        try {
          response = await fetch(this.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal: AbortSignal.timeout(this.retry.timeoutMs),
          });
        } catch (error) {
          throw new RetryableRpcTransportError(`${errorPrefix} transport failed`, undefined, { cause: error });
        }

        if (response.ok) return response;
        const message = `${errorPrefix} HTTP ${response.status}: ${response.statusText}`;
        if (!isRetryableHttpStatus(response.status)) throw new Error(message);
        throw new RetryableRpcTransportError(
          message,
          parseRetryAfterMs(response.headers.get("retry-after")),
        );
      } catch (error) {
        lastError = error;
        if (!(error instanceof RetryableRpcTransportError) || attempt === this.retry.maxAttempts) {
          throw error;
        }
        const exponentialDelay = this.retry.baseDelayMs * (2 ** (attempt - 1));
        const requestedDelay = error.retryAfterMs ?? exponentialDelay;
        await this.retry.sleep(Math.min(requestedDelay, this.retry.maxDelayMs));
      }
    }
    throw lastError;
  }

  async request<T>(method: string, params: unknown[]): Promise<T> {
    this.observer?.onCall(method);
    try {
      const response = await this.post(
        JSON.stringify({
          jsonrpc: "2.0",
          id: ++this.id,
          method,
          params,
        }),
        "RPC",
      );

      const payload = (await response.json()) as JsonRpcResponse<T>;
      if (payload.error) {
        throw new Error(`RPC ${method} failed: ${payload.error.message}`);
      }
      if (payload.result === undefined) {
        throw new Error(`RPC ${method} returned no result`);
      }
      return payload.result;
    } catch (error) {
      this.observer?.onFailure(method);
      throw error;
    }
  }

  async batchRequest<T>(method: string, paramsList: readonly unknown[][]): Promise<T[]> {
    if (paramsList.length === 0) return [];
    const requests = paramsList.map((params) => ({
      jsonrpc: "2.0" as const,
      id: ++this.id,
      method,
      params,
    }));
    requests.forEach(() => this.observer?.onCall(method));
    try {
      const response = await this.post(JSON.stringify(requests), "RPC batch");
      const payload = await response.json() as JsonRpcResponse<T>[];
      if (!Array.isArray(payload)) throw new Error("RPC batch returned a non-array response");
      const byId = new Map(payload.map((item) => [item.id, item]));
      return requests.map((request) => {
        const item = byId.get(request.id);
        if (item?.error) throw new Error(`RPC ${method} failed: ${item.error.message}`);
        if (item?.result === undefined) throw new Error(`RPC ${method} returned no result`);
        return item.result;
      });
    } catch (error) {
      requests.forEach(() => this.observer?.onFailure(method));
      throw error;
    }
  }

  async getBlockNumber(): Promise<number> {
    return Number.parseInt(await this.request<Hex>("eth_blockNumber", []), 16);
  }

  async getBlockTimestamp(blockNumber: number): Promise<number> {
    const block = await this.request<{ timestamp: Hex }>("eth_getBlockByNumber", [
      `0x${blockNumber.toString(16)}`,
      false,
    ]);
    return Number.parseInt(block.timestamp, 16) * 1_000;
  }

  async getBlockTimestamps(blockNumbers: readonly number[]): Promise<number[]> {
    const blocks = await this.batchRequest<{ timestamp: Hex }>(
      "eth_getBlockByNumber",
      blockNumbers.map((blockNumber) => [
        `0x${blockNumber.toString(16)}`,
        false,
      ]),
    );
    return blocks.map((block) => Number.parseInt(block.timestamp, 16) * 1_000);
  }

  async getLogs(filter: {
    address: Address;
    topic0: Hex;
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]> {
    return this.request<RpcLog[]>("eth_getLogs", [
      {
        address: filter.address,
        topics: [filter.topic0],
        fromBlock: `0x${filter.fromBlock.toString(16)}`,
        toBlock: `0x${filter.toBlock.toString(16)}`,
      },
    ]);
  }

  async getGroupedLogs(filter: {
    addresses: readonly Address[];
    topic0s: readonly Hex[];
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]> {
    if (filter.addresses.length === 0 || filter.topic0s.length === 0) return [];
    return this.request<RpcLog[]>("eth_getLogs", [
      {
        address: filter.addresses,
        topics: [filter.topic0s],
        fromBlock: `0x${filter.fromBlock.toString(16)}`,
        toBlock: `0x${filter.toBlock.toString(16)}`,
      },
    ]);
  }

  async getTopicLogs(filter: {
    topic0: Hex;
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]> {
    return this.request<RpcLog[]>("eth_getLogs", [
      {
        topics: [filter.topic0],
        fromBlock: `0x${filter.fromBlock.toString(16)}`,
        toBlock: `0x${filter.toBlock.toString(16)}`,
      },
    ]);
  }

  async getTopicSetLogs(filter: {
    topic0s: readonly Hex[];
    fromBlock: number;
    toBlock: number;
  }): Promise<RpcLog[]> {
    if (filter.topic0s.length === 0) return [];
    return this.request<RpcLog[]>("eth_getLogs", [
      {
        topics: [filter.topic0s],
        fromBlock: `0x${filter.fromBlock.toString(16)}`,
        toBlock: `0x${filter.toBlock.toString(16)}`,
      },
    ]);
  }

  async getBlockReference(blockNumber: number): Promise<{ number: number; hash: Hex; timestamp: number }> {
    const block = await this.request<{ number: Hex; hash: Hex; timestamp: Hex }>("eth_getBlockByNumber", [
      `0x${blockNumber.toString(16)}`,
      false,
    ]);
    return {
      number: Number.parseInt(block.number, 16),
      hash: block.hash,
      timestamp: Number.parseInt(block.timestamp, 16) * 1_000,
    };
  }

  async call(to: Address, data: Hex, blockNumber: number): Promise<Hex> {
    return this.request<Hex>("eth_call", [
      { to, data },
      `0x${blockNumber.toString(16)}`,
    ]);
  }
}
