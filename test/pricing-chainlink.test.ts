import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import {
  ANSWER_UPDATED_TOPIC,
  CHAINLINK_ETH_USD_AGGREGATOR,
  decodeAnswerUpdatedLog,
  usdE8ToWethWei,
  wethWeiToUsdE8,
} from "../src/pricing/chainlink.js";
import type { RpcLog } from "../src/sources/rpc.js";

function word(value: bigint): Hex {
  const unsigned = value < 0n ? (1n << 256n) + value : value;
  return `0x${unsigned.toString(16).padStart(64, "0")}` as Hex;
}

function fixture(answer = 350_012_345_678n): RpcLog {
  return {
    address: CHAINLINK_ETH_USD_AGGREGATOR,
    blockNumber: "0x12345",
    transactionHash: `0x${"ab".repeat(32)}`,
    logIndex: "0x2",
    data: word(1_750_000_123n),
    topics: [ANSWER_UPDATED_TOPIC, word(answer), word((1n << 80n) + 1_051n)],
    removed: false,
  };
}

test("decodes AnswerUpdated values without number precision loss", () => {
  const decoded = decodeAnswerUpdatedLog(fixture());
  assert.equal(decoded.answerE8, 350_012_345_678n);
  assert.equal(decoded.roundId, (1n << 80n) + 1_051n);
  assert.equal(decoded.updatedAt, 1_750_000_123);
  assert.equal(decoded.blockNumber, 0x12345);
  assert.equal(decoded.logIndex, 2);
});

test("rejects nonpositive answers, removed logs, and malformed events", () => {
  assert.throws(() => decodeAnswerUpdatedLog(fixture(0n)), /positive/u);
  assert.throws(() => decodeAnswerUpdatedLog(fixture(-1n)), /positive/u);
  assert.throws(() => decodeAnswerUpdatedLog({ ...fixture(), removed: true }), /Removed/u);
  assert.throws(
    () => decodeAnswerUpdatedLog({ ...fixture(), address: "0x0000000000000000000000000000000000000001" }),
    /aggregator address/u,
  );
  assert.throws(() => decodeAnswerUpdatedLog({ ...fixture(), topics: [ANSWER_UPDATED_TOPIC] }), /three topics/u);
});

test("converts fixed USD-e8 notionals to WETH wei with bigint floor division", () => {
  assert.equal(usdE8ToWethWei(25n * 100_000_000n, 2_000n * 100_000_000n), 12_500_000_000_000_000n);
  assert.equal(usdE8ToWethWei(1n, 3n), 333_333_333_333_333_333n);
  assert.throws(() => usdE8ToWethWei(0n, 1n), /USD notional/u);
  assert.throws(() => usdE8ToWethWei(1n, 0n), /answer/u);
});

test("values WETH wei in USD-e8 without floating point", () => {
  assert.equal(wethWeiToUsdE8(12_500_000_000_000_000n, 2_000n * 100_000_000n), 25n * 100_000_000n);
  assert.equal(wethWeiToUsdE8(0n, 2_000n * 100_000_000n), 0n);
  assert.throws(() => wethWeiToUsdE8(-1n, 1n), /WETH amount/u);
});
