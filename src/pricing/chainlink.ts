import type { Hex } from "viem";
import type { RpcLog } from "../sources/rpc.js";

export const CHAINLINK_ETH_USD_PROXY =
  "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9" as const;
export const CHAINLINK_ETH_USD_AGGREGATOR =
  "0x6091e64eb7138eef066a80fd3a0d7427b91f2721" as const;
export const CHAINLINK_ETH_USD_DECIMALS = 8;
export const CHAINLINK_ETH_USD_START_BLOCK = 34_860;
export const ANSWER_UPDATED_TOPIC =
  "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f" as const;

const UINT256_MODULUS = 1n << 256n;
const INT256_SIGN_BIT = 1n << 255n;
const WETH_WEI_PER_ETH = 10n ** 18n;

export interface ChainlinkRound {
  readonly roundId: bigint;
  readonly answerE8: bigint;
  readonly updatedAt: number;
  readonly blockNumber: number;
  readonly transactionHash: Hex;
  readonly logIndex: number;
}

function decodeUint256(value: Hex, name: string): bigint {
  if (!/^0x[0-9a-fA-F]{64}$/u.test(value)) {
    throw new Error(`${name} must be one ABI-encoded uint256 word`);
  }
  return BigInt(value);
}

function decodeInt256(value: Hex, name: string): bigint {
  const unsigned = decodeUint256(value, name);
  return unsigned >= INT256_SIGN_BIT ? unsigned - UINT256_MODULUS : unsigned;
}

function decodeQuantity(value: Hex, name: string): number {
  const decoded = BigInt(value);
  if (decoded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${name} exceeds JavaScript's safe integer range`);
  }
  return Number(decoded);
}

export function decodeAnswerUpdatedLog(
  log: RpcLog,
  expectedEmitter: string = CHAINLINK_ETH_USD_AGGREGATOR,
): ChainlinkRound {
  if (log.removed) throw new Error("Removed AnswerUpdated logs cannot be indexed");
  if (log.address.toLowerCase() !== expectedEmitter.toLowerCase()) {
    throw new Error(`Unexpected Chainlink aggregator address: ${log.address}`);
  }
  if (log.topics[0]?.toLowerCase() !== ANSWER_UPDATED_TOPIC) {
    throw new Error("Log is not a Chainlink AnswerUpdated event");
  }
  const answerTopic = log.topics[1];
  const roundTopic = log.topics[2];
  if (answerTopic === undefined || roundTopic === undefined || log.topics.length !== 3) {
    throw new Error("AnswerUpdated must contain exactly three topics");
  }
  const answerE8 = decodeInt256(answerTopic, "AnswerUpdated.current");
  const roundId = decodeUint256(roundTopic, "AnswerUpdated.roundId");
  const updatedAtRaw = decodeUint256(log.data, "AnswerUpdated.updatedAt");
  if (answerE8 <= 0n) throw new Error("Chainlink answer must be positive");
  if (roundId <= 0n) throw new Error("Chainlink round ID must be positive");
  if (updatedAtRaw <= 0n || updatedAtRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Chainlink updatedAt must be a positive safe integer");
  }
  return {
    roundId,
    answerE8,
    updatedAt: Number(updatedAtRaw),
    blockNumber: decodeQuantity(log.blockNumber, "block number"),
    transactionHash: log.transactionHash,
    logIndex: decodeQuantity(log.logIndex, "log index"),
  };
}

export function usdE8ToWethWei(usdE8: bigint, ethUsdAnswerE8: bigint): bigint {
  if (usdE8 <= 0n) throw new RangeError("USD notional must be positive");
  if (ethUsdAnswerE8 <= 0n) throw new RangeError("ETH/USD answer must be positive");
  const result = (usdE8 * WETH_WEI_PER_ETH) / ethUsdAnswerE8;
  if (result <= 0n) throw new RangeError("USD notional is too small to represent in wei");
  return result;
}

export function wethWeiToUsdE8(wethWei: bigint, ethUsdAnswerE8: bigint): bigint {
  if (wethWei < 0n) throw new RangeError("WETH amount must be non-negative");
  if (ethUsdAnswerE8 <= 0n) throw new RangeError("ETH/USD answer must be positive");
  return wethWei * ethUsdAnswerE8 / WETH_WEI_PER_ETH;
}
