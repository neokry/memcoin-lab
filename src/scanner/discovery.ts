import { getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import type { Config } from "../config.js";
import { FACTORIES } from "../constants.js";
import { ResearchDb } from "../db.js";
import { RpcClient, type RpcLog } from "../sources/rpc.js";
import type { AmmVersion, PoolRecord } from "../types.js";

const EVENT_TOPICS = {
  v2: keccak256(toBytes("PairCreated(address,address,address,uint256)")),
  v3: keccak256(toBytes("PoolCreated(address,address,uint24,int24,address)")),
} as const;

function addressFromWord(value: Hex): Address {
  return getAddress(`0x${value.slice(-40)}`);
}

function dataWord(data: Hex, index: number): Hex {
  const start = 2 + index * 64;
  const value = data.slice(start, start + 64);
  if (value.length !== 64) throw new Error(`Missing ABI word ${index}`);
  return `0x${value}`;
}

export function decodeFactoryLog(log: RpcLog, version: AmmVersion): PoolRecord {
  const token0 = log.topics[1];
  const token1 = log.topics[2];
  if (!token0 || !token1) throw new Error("Factory log is missing token topics");

  if (version === "v2") {
    return {
      address: addressFromWord(dataWord(log.data, 0)),
      factoryAddress: getAddress(log.address),
      ammVersion: version,
      token0: addressFromWord(token0),
      token1: addressFromWord(token1),
      feeBps: 30,
      createdBlock: Number.parseInt(log.blockNumber, 16),
      createdTxHash: log.transactionHash,
      source: "factory_log",
    };
  }

  const fee = log.topics[3];
  if (!fee) throw new Error("V3 factory log is missing its fee topic");
  return {
    address: addressFromWord(dataWord(log.data, 1)),
    factoryAddress: getAddress(log.address),
    ammVersion: version,
    token0: addressFromWord(token0),
    token1: addressFromWord(token1),
    feeBps: Number(BigInt(fee)) / 100,
    createdBlock: Number.parseInt(log.blockNumber, 16),
    createdTxHash: log.transactionHash,
    source: "factory_log",
  };
}

export async function discoverFactoryPools(input: {
  rpc: RpcClient;
  db: ResearchDb;
  config: Config;
  latestBlock: number;
  observedAt: number;
}): Promise<PoolRecord[]> {
  const discovered: PoolRecord[] = [];

  for (const version of ["v2", "v3"] as const) {
    const cursorKey = `factory_cursor_${version}`;
    const savedCursor = input.db.getState(cursorKey);
    let fromBlock = savedCursor
      ? Number.parseInt(savedCursor, 10)
      : Math.max(0, input.latestBlock - input.config.discoveryLookbackBlocks + 1);

    while (fromBlock <= input.latestBlock) {
      const toBlock = Math.min(
        input.latestBlock,
        fromBlock + input.config.discoveryChunkBlocks - 1,
      );
      const logs = await input.rpc.getLogs({
        address: FACTORIES[version],
        topic0: EVENT_TOPICS[version],
        fromBlock,
        toBlock,
      });

      input.db.insertRaw({
        source: "robinhood_rpc",
        observedAt: input.observedAt,
        subjectType: `${version}_factory_logs`,
        subjectAddress: FACTORIES[version],
        blockNumber: toBlock,
        payload: { fromBlock, toBlock, logs },
      });

      for (const log of logs) {
        const pool = decodeFactoryLog(log, version);
        input.db.upsertPool(pool, input.observedAt);
        discovered.push(pool);
      }

      fromBlock = toBlock + 1;
      input.db.setState(cursorKey, String(fromBlock), input.observedAt);
    }
  }

  return discovered;
}
