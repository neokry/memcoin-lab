import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, padHex, type Address, type Hex } from "viem";
import {
  TRANSFER_TOPIC,
  V3_DECREASE_LIQUIDITY_TOPIC,
  V3_INCREASE_LIQUIDITY_TOPIC,
  decodeV3PositionManagerLog,
  type OrderedLog,
} from "../src/risk/index.js";

const MANAGER = "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3" as Address;
const FROM = "0x1000000000000000000000000000000000000001" as Address;
const TO = "0x2000000000000000000000000000000000000002" as Address;
const TX = `0x${"ab".repeat(32)}` as Hex;

function base(topics: readonly Hex[], data: Hex): OrderedLog {
  return { address: MANAGER, blockNumber: 10, transactionIndex: 1, logIndex: 2, transactionHash: TX, topics, data };
}

test("decodes ERC721 position ownership transfers", () => {
  const event = decodeV3PositionManagerLog(base(
    [TRANSFER_TOPIC, padHex(FROM, { size: 32 }), padHex(TO, { size: 32 }), padHex("0x2a", { size: 32 })],
    "0x",
  ));
  assert.deepEqual(event, {
    eventName: "transfer",
    transactionHash: TX,
    blockNumber: 10,
    transactionIndex: 1,
    logIndex: 2,
    from: FROM,
    to: TO,
    tokenId: 42n,
  });
});

test("decodes exact position-manager liquidity deltas", () => {
  const data = encodeAbiParameters(
    [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
    [50n, 7n, 8n],
  );
  const increase = decodeV3PositionManagerLog(base(
    [V3_INCREASE_LIQUIDITY_TOPIC, padHex("0x2a", { size: 32 })],
    data,
  ));
  const decrease = decodeV3PositionManagerLog(base(
    [V3_DECREASE_LIQUIDITY_TOPIC, padHex("0x2a", { size: 32 })],
    data,
  ));
  assert.equal(increase.eventName, "increase");
  assert.equal(increase.liquidityDelta, 50n);
  assert.equal(decrease.eventName, "decrease");
  assert.equal(decrease.liquidityDelta, -50n);
});
