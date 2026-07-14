import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { FACTORIES } from "../src/constants.js";
import { decodeFactoryLog } from "../src/scanner/discovery.js";
import type { RpcLog } from "../src/sources/rpc.js";

const TOKEN0 = "0x0000000000000000000000000000000000000011" as Address;
const TOKEN1 = "0x0000000000000000000000000000000000000022" as Address;
const PAIR = "0x0000000000000000000000000000000000000033" as Address;

function topicAddress(address: Address): Hex {
  return `0x${address.slice(2).padStart(64, "0")}`;
}

function wordAddress(address: Address): string {
  return address.slice(2).padStart(64, "0");
}

function baseLog(address: Address, topics: Hex[], data: Hex): RpcLog {
  return {
    address,
    blockNumber: "0x2a",
    transactionHash: `0x${"44".repeat(32)}`,
    logIndex: "0x0",
    data,
    topics,
    removed: false,
  };
}

test("decodes V2 PairCreated logs", () => {
  const log = baseLog(
    FACTORIES.v2,
    ["0x00", topicAddress(TOKEN0), topicAddress(TOKEN1)],
    `0x${wordAddress(PAIR)}${"1".padStart(64, "0")}`,
  );
  const result = decodeFactoryLog(log, "v2");

  assert.equal(result.address, PAIR);
  assert.equal(result.createdBlock, 42);
  assert.equal(result.feeBps, 30);
});

test("decodes V3 PoolCreated fee and pool address", () => {
  const fee = `0x${(10_000).toString(16).padStart(64, "0")}` as Hex;
  const log = baseLog(
    FACTORIES.v3,
    ["0x00", topicAddress(TOKEN0), topicAddress(TOKEN1), fee],
    `0x${"c8".padStart(64, "f")}${wordAddress(PAIR)}`,
  );
  const result = decodeFactoryLog(log, "v3");

  assert.equal(result.address, PAIR);
  assert.equal(result.feeBps, 100);
});
