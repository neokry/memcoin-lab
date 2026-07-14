import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { writeJsonAtomic } from "../history/event-io.js";
import { RpcClient } from "../sources/rpc.js";
import type { OracleExitReport, OracleReport } from "./types.js";

interface RpcBlock {
  readonly number: string;
  readonly baseFeePerGas?: string;
}

export interface BlockFeeSample {
  readonly blockNumber: number;
  readonly baseFeePerGasWei: string;
}

export interface BlockFeeIndex {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly methodology: string;
  readonly blocks: readonly BlockFeeSample[];
}

export function parseBlockFee(block: RpcBlock, expectedBlockNumber: number): BlockFeeSample {
  if (Number.parseInt(block.number, 16) !== expectedBlockNumber) throw new Error(`RPC returned the wrong block for ${expectedBlockNumber}`);
  if (block.baseFeePerGas === undefined) throw new Error(`Block ${expectedBlockNumber} has no EIP-1559 base fee`);
  const baseFee = BigInt(block.baseFeePerGas);
  if (baseFee < 0n) throw new Error(`Block ${expectedBlockNumber} has a negative base fee`);
  return { blockNumber: expectedBlockNumber, baseFeePerGasWei: baseFee.toString() };
}

export async function fetchBlockFees(input: {
  readonly rpc: RpcClient;
  readonly blockNumbers: readonly number[];
  readonly batchSize: number;
  readonly delayMs: number;
}): Promise<BlockFeeSample[]> {
  if (!Number.isSafeInteger(input.batchSize) || input.batchSize <= 0 || input.batchSize > 100) throw new RangeError("batchSize must be from 1 to 100");
  if (!Number.isSafeInteger(input.delayMs) || input.delayMs < 0) throw new RangeError("delayMs must be nonnegative");
  const unique = [...new Set(input.blockNumbers)].sort((left, right) => left - right);
  const output: BlockFeeSample[] = [];
  for (let offset = 0; offset < unique.length; offset += input.batchSize) {
    const batch = unique.slice(offset, offset + input.batchSize);
    const blocks = await input.rpc.batchRequest<RpcBlock>("eth_getBlockByNumber", batch.map((blockNumber) => [
      `0x${blockNumber.toString(16)}`,
      false,
    ]));
    output.push(...blocks.map((block, index) => parseBlockFee(block, batch[index]!)));
    if (offset + input.batchSize < unique.length && input.delayMs > 0) await new Promise((done) => setTimeout(done, input.delayMs));
  }
  return output;
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

export async function main(): Promise<void> {
  const entryReportPath = resolve(process.argv[2] ?? "data/oracle/cohort-v1/profitability-usd25-entry-report.json");
  const exitReportPath = resolve(process.argv[3] ?? "data/oracle/cohort-v1/profitability-usd25-exit-report-exact-merged-60.json");
  const outputPath = resolve(process.argv[4] ?? "data/oracle/cohort-v1/profitability-usd25-block-fees-60.json");
  const entryReport = JSON.parse(readFileSync(entryReportPath, "utf8")) as OracleReport;
  const exitReport = JSON.parse(readFileSync(exitReportPath, "utf8")) as OracleExitReport;
  const blocks = [
    ...entryReport.results.map((result) => result.input.blockNumber),
    ...exitReport.results.map((result) => result.input.exitBlockNumber),
  ];
  const config = loadConfig();
  const rpc = new RpcClient(config.archiveRpcUrl ?? config.publicRpcUrl);
  const samples = await fetchBlockFees({
    rpc,
    blockNumbers: blocks,
    batchSize: positiveInteger(process.env.ORACLE_BLOCK_FEE_BATCH_SIZE, 25, "ORACLE_BLOCK_FEE_BATCH_SIZE"),
    delayMs: positiveInteger(process.env.ORACLE_BLOCK_FEE_DELAY_MS, 1_000, "ORACLE_BLOCK_FEE_DELAY_MS"),
  });
  const index: BlockFeeIndex = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    methodology: "Historical EIP-1559 baseFeePerGas fetched by exact replay block; transaction-cost scenarios apply explicit multipliers separately",
    blocks: samples,
  };
  writeJsonAtomic(outputPath, index);
  console.log(JSON.stringify({ outputPath, blocks: samples.length, minimumBaseFeeWei: samples[0] === undefined ? null : Math.min(...samples.map((sample) => Number(sample.baseFeePerGasWei))), maximumBaseFeeWei: samples[0] === undefined ? null : Math.max(...samples.map((sample) => Number(sample.baseFeePerGasWei))) }, null, 2));
}

if (process.argv[1]?.endsWith("/oracle/index-block-fees.js")) await main();
