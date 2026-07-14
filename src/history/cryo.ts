import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAddress,
  isAddress,
  isHex,
  type Address,
  type Hex,
} from "viem";
import { CHAIN_ID } from "../constants.js";
import { decodeFactoryLog } from "../scanner/discovery.js";
import type { RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";

export const FACTORY_TOPICS = {
  v2: "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9",
  v3: "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118",
} as const satisfies Record<AmmVersion, Hex>;

export const ACTIVITY_TOPICS = {
  v2: {
    swap: "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
    sync: "0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1",
    mint: "0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f",
    burn: "0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496",
  },
  v3: {
    initialize: "0x98636036cb66a9c19a37435efc1e90142190214e8abeb821bdba3f2990dd4c95",
    swap: "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",
    mint: "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde",
    burn: "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c",
  },
} as const;

export interface CryoLogRow {
  readonly block_number: number;
  readonly transaction_index: number;
  readonly log_index: number;
  readonly transaction_hash: Hex;
  readonly address: Address;
  readonly topic0: Hex;
  readonly topic1: Hex | null;
  readonly topic2: Hex | null;
  readonly topic3: Hex | null;
  readonly data: Hex;
  readonly chain_id: number;
}

export interface CryoLogOptions {
  readonly executable: string;
  readonly rpcUrl: string;
  readonly startBlock: number;
  readonly endBlock: number;
  readonly addresses: readonly Address[];
  readonly topics: readonly Hex[];
  readonly outputDir: string;
  readonly requestsPerSecond: number;
  readonly maxConcurrentRequests: number;
}

function safeInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new TypeError(`Cryo ${name} must be a non-negative safe integer`);
  }
  return Number(value);
}

function hex(value: unknown, name: string): Hex {
  if (typeof value !== "string" || !isHex(value)) {
    throw new TypeError(`Cryo ${name} must be hex`);
  }
  return value;
}

function optionalHex(value: unknown, name: string): Hex | null {
  return value === null ? null : hex(value, name);
}

export function parseCryoLogRows(value: unknown): CryoLogRow[] {
  if (!Array.isArray(value)) throw new TypeError("Cryo log file must contain an array");
  return value.map((item, index) => {
    if (item === null || typeof item !== "object") {
      throw new TypeError(`Cryo row ${index} must be an object`);
    }
    const row = item as Record<string, unknown>;
    const address = row.address;
    if (typeof address !== "string" || !isAddress(address)) {
      throw new TypeError(`Cryo row ${index} has an invalid address`);
    }
    const chainId = safeInteger(row.chain_id, "chain_id");
    if (chainId !== CHAIN_ID) {
      throw new Error(`Unexpected Cryo chain id ${chainId}; expected ${CHAIN_ID}`);
    }
    return {
      block_number: safeInteger(row.block_number, "block_number"),
      transaction_index: safeInteger(row.transaction_index, "transaction_index"),
      log_index: safeInteger(row.log_index, "log_index"),
      transaction_hash: hex(row.transaction_hash, "transaction_hash"),
      address: getAddress(address),
      topic0: hex(row.topic0, "topic0"),
      topic1: optionalHex(row.topic1, "topic1"),
      topic2: optionalHex(row.topic2, "topic2"),
      topic3: optionalHex(row.topic3, "topic3"),
      data: hex(row.data, "data"),
      chain_id: chainId,
    };
  });
}

function findLogJsonFiles(directory: string): string[] {
  const files: string[] = [];
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".cryo") visit(child);
      } else if (entry.name.includes("__logs__") && entry.name.endsWith(".json")) {
        files.push(child);
      }
    }
  };
  visit(directory);
  return files.sort();
}

export function readCryoLogDirectory(directory: string): CryoLogRow[] {
  return findLogJsonFiles(directory).flatMap((path) =>
    parseCryoLogRows(JSON.parse(readFileSync(path, "utf8")) as unknown),
  );
}

export function cryoRowToRpcLog(row: CryoLogRow): RpcLog {
  return {
    address: row.address,
    blockNumber: `0x${row.block_number.toString(16)}`,
    transactionHash: row.transaction_hash,
    transactionIndex: `0x${row.transaction_index.toString(16)}`,
    logIndex: `0x${row.log_index.toString(16)}`,
    data: row.data,
    topics: [row.topic0, row.topic1, row.topic2, row.topic3].filter(
      (value): value is Hex => value !== null,
    ),
    removed: false,
  };
}

export function decodeCryoFactoryRows(
  rows: readonly CryoLogRow[],
  version: AmmVersion,
): PoolRecord[] {
  return rows.map((row) => {
    if (row.topic0.toLowerCase() !== FACTORY_TOPICS[version]) {
      throw new Error(`Unexpected ${version} factory topic ${row.topic0}`);
    }
    return decodeFactoryLog(cryoRowToRpcLog(row), version);
  });
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

export function buildCryoLogArgs(options: Omit<CryoLogOptions, "executable">): string[] {
  positiveInteger(options.startBlock, "startBlock");
  positiveInteger(options.endBlock, "endBlock");
  positiveInteger(options.requestsPerSecond, "requestsPerSecond");
  positiveInteger(options.maxConcurrentRequests, "maxConcurrentRequests");
  if (options.endBlock <= options.startBlock) {
    throw new RangeError("endBlock must be greater than startBlock");
  }
  if (options.topics.length === 0) {
    throw new RangeError("Cryo log extraction requires topics");
  }

  const args = [
    "logs",
    "--blocks",
    `${options.startBlock}:${options.endBlock}`,
    "--rpc",
    options.rpcUrl,
    "--network-name",
    "robinhood",
  ];
  if (options.addresses.length > 0) {
    args.push("--contract", ...options.addresses);
  }
  args.push(
    "--topic0",
    ...options.topics,
    "--requests-per-second",
    String(options.requestsPerSecond),
    "--max-concurrent-requests",
    String(options.maxConcurrentRequests),
    "--max-concurrent-chunks",
    "1",
    "--inner-request-size",
    "1000",
    "--chunk-size",
    String(options.endBlock - options.startBlock),
    "--output-dir",
    options.outputDir,
    "--json",
    "--no-verbose",
  );
  return args;
}

export async function runCryoLogs(options: CryoLogOptions): Promise<void> {
  const args = buildCryoLogArgs(options);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(options.executable, args, {
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Cryo exited with code ${code ?? "null"} signal ${signal ?? "none"}`));
    });
  });
}

export function activityName(
  version: AmmVersion,
  topic0: Hex,
): "initialize" | "swap" | "sync" | "mint" | "burn" {
  const match = Object.entries(ACTIVITY_TOPICS[version]).find(
    ([, topic]) => topic === topic0.toLowerCase(),
  );
  if (!match) throw new Error(`Unknown ${version} activity topic ${topic0}`);
  return match[0] as "initialize" | "swap" | "sync" | "mint" | "burn";
}
