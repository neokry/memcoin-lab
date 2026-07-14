import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";

export interface SearcherTokenTransfer {
  readonly sequence: number;
  readonly blockNumber: number;
  readonly transactionIndex: number;
  readonly transactionHash: Hex;
  readonly tokenAddress: Address;
  readonly from: Address;
  readonly to: Address;
  readonly valueRaw: string;
}

export interface TokenTransferFetchState {
  readonly address: Address;
  readonly startBlock: number;
  readonly nextPage: number;
  readonly completed: boolean;
  readonly transferCount: number;
}

interface BlockscoutTokenTransferRow {
  readonly blockNumber: string;
  readonly transactionIndex: string;
  readonly hash: string;
  readonly contractAddress: string;
  readonly from: string;
  readonly to: string;
  readonly value: string;
}

interface BlockscoutResponse {
  readonly status: string;
  readonly message: string;
  readonly result: readonly BlockscoutTokenTransferRow[] | string;
}

export type TokenTransferPageFetcher = (input: {
  readonly address: Address;
  readonly startBlock: number;
  readonly endBlock: number;
  readonly page: number;
  readonly offset: number;
}) => Promise<readonly BlockscoutTokenTransferRow[]>;

const BLOCKSCOUT_BASE = "https://robinhoodchain.blockscout.com/api";
const MAX_PAGE_WINDOW = 10_000;

export function initializeSearcherTransferCache(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS transfer_fetch_state (
      address TEXT PRIMARY KEY,
      start_block INTEGER NOT NULL,
      next_page INTEGER NOT NULL,
      completed INTEGER NOT NULL CHECK(completed IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS token_transfers (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      address TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      token_address TEXT NOT NULL,
      from_address TEXT NOT NULL,
      to_address TEXT NOT NULL,
      value_raw TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS token_transfers_address_order_idx
      ON token_transfers(address, block_number, transaction_index, sequence);
    CREATE INDEX IF NOT EXISTS token_transfers_address_tx_idx
      ON token_transfers(address, transaction_hash);
  `);
}

export async function fetchSearcherTokenTransfers(input: {
  readonly database: DatabaseSync;
  readonly address: Address;
  readonly pageSize?: number;
  readonly requestDelayMs?: number;
  readonly fetchPage?: TokenTransferPageFetcher;
  readonly progress?: (message: string) => void;
}): Promise<TokenTransferFetchState> {
  const pageSize = input.pageSize ?? 1_000;
  const requestDelayMs = input.requestDelayMs ?? 300;
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize > MAX_PAGE_WINDOW) {
    throw new RangeError(`pageSize must be between 1 and ${MAX_PAGE_WINDOW}`);
  }
  if (!Number.isSafeInteger(requestDelayMs) || requestDelayMs < 0) {
    throw new RangeError("requestDelayMs must be a non-negative integer");
  }
  initializeSearcherTransferCache(input.database);
  const address = getAddress(input.address);
  const key = address.toLowerCase();
  input.database.prepare(`
    INSERT OR IGNORE INTO transfer_fetch_state(address, start_block, next_page, completed)
    VALUES (?, 0, 1, 0)
  `).run(key);
  const fetchPage = input.fetchPage ?? fetchBlockscoutTokenTransferPage;

  while (true) {
    const state = readState(input.database, address);
    if (state.completed) return state;
    if (state.nextPage * pageSize > MAX_PAGE_WINDOW) {
      throw new Error(`Invalid transfer pagination state for ${address}`);
    }
    const rows = await fetchPage({
      address,
      startBlock: state.startBlock,
      endBlock: 99_999_999,
      page: state.nextPage,
      offset: pageSize,
    });
    const normalized = rows.map(parseTokenTransfer);
    appendPage(input.database, key, normalized, {
      startBlock: state.startBlock,
      nextPage: state.nextPage,
      completed: rows.length < pageSize,
    });

    if (rows.length === pageSize && state.nextPage * pageSize === MAX_PAGE_WINDOW) {
      const lastBlock = normalized.at(-1)?.blockNumber;
      if (lastBlock === undefined) throw new Error("Full transfer page unexpectedly contained no rows");
      const boundaryRows = await fetchPage({
        address,
        startBlock: lastBlock,
        endBlock: lastBlock,
        page: 1,
        offset: MAX_PAGE_WINDOW,
      });
      if (boundaryRows.length === MAX_PAGE_WINDOW) {
        throw new Error(`Transfer boundary block ${lastBlock} reached the ${MAX_PAGE_WINDOW}-row safety limit`);
      }
      replaceBoundaryBlock(input.database, key, lastBlock, boundaryRows.map(parseTokenTransfer));
      input.database.prepare(`
        UPDATE transfer_fetch_state SET start_block = ?, next_page = 1, completed = 0 WHERE address = ?
      `).run(lastBlock + 1, key);
    }

    const updated = readState(input.database, address);
    input.progress?.(`${address}: cached ${updated.transferCount} ERC20 transfers`);
    if (!updated.completed && requestDelayMs > 0) await delay(requestDelayMs);
  }
}

export function loadSearcherTokenTransfers(database: DatabaseSync, address: Address): SearcherTokenTransfer[] {
  const rows = database.prepare(`
    SELECT sequence, block_number, transaction_index, transaction_hash, token_address,
      from_address, to_address, value_raw
    FROM token_transfers WHERE address = ?
    ORDER BY block_number, transaction_index, sequence
  `).all(address.toLowerCase()) as unknown as Array<{
    sequence: number;
    block_number: number;
    transaction_index: number;
    transaction_hash: string;
    token_address: string;
    from_address: string;
    to_address: string;
    value_raw: string;
  }>;
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    blockNumber: Number(row.block_number),
    transactionIndex: Number(row.transaction_index),
    transactionHash: row.transaction_hash as Hex,
    tokenAddress: getAddress(row.token_address),
    from: getAddress(row.from_address),
    to: getAddress(row.to_address),
    valueRaw: row.value_raw,
  }));
}

export async function fetchBlockscoutTokenTransferPage(input: {
  readonly address: Address;
  readonly startBlock: number;
  readonly endBlock: number;
  readonly page: number;
  readonly offset: number;
}): Promise<readonly BlockscoutTokenTransferRow[]> {
  const url = new URL(BLOCKSCOUT_BASE);
  url.search = new URLSearchParams({
    module: "account",
    action: "tokentx",
    address: input.address,
    startblock: String(input.startBlock),
    endblock: String(input.endBlock),
    page: String(input.page),
    offset: String(input.offset),
    sort: "asc",
  }).toString();
  const response = await retryFetch(url);
  if (response.status === "1" && Array.isArray(response.result)) return response.result;
  if (String(response.result).toLowerCase().includes("no transactions")) return [];
  throw new Error(`Blockscout tokentx failed for ${input.address}: ${response.message}`);
}

function readState(database: DatabaseSync, address: Address): TokenTransferFetchState {
  const row = database.prepare(`
    SELECT start_block, next_page, completed,
      (SELECT COUNT(*) FROM token_transfers WHERE address = ?) AS transfer_count
    FROM transfer_fetch_state WHERE address = ?
  `).get(address.toLowerCase(), address.toLowerCase()) as {
    start_block: number;
    next_page: number;
    completed: number;
    transfer_count: number;
  } | undefined;
  if (row === undefined) throw new Error(`Missing transfer fetch state for ${address}`);
  return {
    address,
    startBlock: Number(row.start_block),
    nextPage: Number(row.next_page),
    completed: Number(row.completed) === 1,
    transferCount: Number(row.transfer_count),
  };
}

function appendPage(
  database: DatabaseSync,
  address: string,
  rows: readonly Omit<SearcherTokenTransfer, "sequence">[],
  next: { readonly startBlock: number; readonly nextPage: number; readonly completed: boolean },
): void {
  const insert = database.prepare(`
    INSERT INTO token_transfers(
      address, block_number, transaction_index, transaction_hash, token_address,
      from_address, to_address, value_raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) insertTransfer(insert, address, row);
    database.prepare(`
      UPDATE transfer_fetch_state SET start_block = ?, next_page = ?, completed = ? WHERE address = ?
    `).run(next.startBlock, next.nextPage + 1, next.completed ? 1 : 0, address);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function replaceBoundaryBlock(
  database: DatabaseSync,
  address: string,
  blockNumber: number,
  rows: readonly Omit<SearcherTokenTransfer, "sequence">[],
): void {
  const insert = database.prepare(`
    INSERT INTO token_transfers(
      address, block_number, transaction_index, transaction_hash, token_address,
      from_address, to_address, value_raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM token_transfers WHERE address = ? AND block_number = ?").run(address, blockNumber);
    for (const row of rows) insertTransfer(insert, address, row);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function insertTransfer(
  statement: ReturnType<DatabaseSync["prepare"]>,
  address: string,
  row: Omit<SearcherTokenTransfer, "sequence">,
): void {
  statement.run(
    address,
    row.blockNumber,
    row.transactionIndex,
    row.transactionHash.toLowerCase(),
    row.tokenAddress.toLowerCase(),
    row.from.toLowerCase(),
    row.to.toLowerCase(),
    row.valueRaw,
  );
}

function parseTokenTransfer(row: BlockscoutTokenTransferRow): Omit<SearcherTokenTransfer, "sequence"> {
  const blockNumber = Number(row.blockNumber);
  const transactionIndex = Number(row.transactionIndex);
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new TypeError("Invalid token transfer block number");
  if (!Number.isSafeInteger(transactionIndex) || transactionIndex < 0) throw new TypeError("Invalid token transfer transaction index");
  if (!/^0x[0-9a-fA-F]{64}$/u.test(row.hash)) throw new TypeError("Invalid token transfer transaction hash");
  if (!/^(0|[1-9][0-9]*)$/u.test(row.value)) throw new TypeError("Invalid token transfer value");
  return {
    blockNumber,
    transactionIndex,
    transactionHash: row.hash as Hex,
    tokenAddress: getAddress(row.contractAddress),
    from: getAddress(row.from),
    to: getAddress(row.to),
    valueRaw: row.value,
  };
}

async function retryFetch(url: URL): Promise<BlockscoutResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Blockscout HTTP ${response.status}`);
      return await response.json() as BlockscoutResponse;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await delay(1_000 * 2 ** attempt);
    }
  }
  throw lastError;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
