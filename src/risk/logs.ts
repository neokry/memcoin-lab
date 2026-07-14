import { decodeAbiParameters, getAddress, type Address, type Hex } from "viem";
import type { OrderedLog, TransferEvent, V3LiquidityEvent, V3PositionManagerEvent } from "./types.js";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;
export const V3_MINT_TOPIC = "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde" as Hex;
export const V3_BURN_TOPIC = "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c" as Hex;
export const V3_INCREASE_LIQUIDITY_TOPIC = "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f" as Hex;
export const V3_DECREASE_LIQUIDITY_TOPIC = "0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4" as Hex;

function requireTopic(log: OrderedLog, index: number): Hex {
  const topic = log.topics[index];
  if (topic === undefined || !/^0x[0-9a-fA-F]{64}$/.test(topic)) {
    throw new TypeError(`Log topic ${index} must be a 32-byte hex value`);
  }
  return topic;
}

function topicAddress(topic: Hex): Address {
  if (!/^0{24}$/i.test(topic.slice(2, 26))) {
    throw new TypeError("Indexed address topic has non-zero padding");
  }
  return getAddress(`0x${topic.slice(-40)}`);
}

function topicInt24(topic: Hex): number {
  const mask = (1n << 24n) - 1n;
  const sign = 1n << 23n;
  const raw = BigInt(topic) & mask;
  const padding = topic.slice(2, -6);
  const expectedNibble = raw >= sign ? "f" : "0";
  if (![...padding.toLowerCase()].every((nibble) => nibble === expectedNibble)) {
    throw new TypeError("Indexed int24 topic is not correctly sign extended");
  }
  return Number(raw >= sign ? raw - (1n << 24n) : raw);
}

function topicUint256(topic: Hex): bigint {
  return BigInt(topic);
}

function assertActive(log: OrderedLog): void {
  if (log.removed === true) throw new Error("Removed logs cannot be used as historical risk evidence");
}

export function decodeTransferLog(log: OrderedLog): TransferEvent {
  assertActive(log);
  if (requireTopic(log, 0).toLowerCase() !== TRANSFER_TOPIC) {
    throw new Error("Log is not an ERC20 Transfer event");
  }
  if (log.topics.length !== 3) throw new TypeError("ERC20 Transfer must have exactly three topics");
  const [amount] = decodeAbiParameters([{ type: "uint256" }], log.data);
  return {
    tokenAddress: getAddress(log.address),
    transactionHash: log.transactionHash,
    blockNumber: log.blockNumber,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    from: topicAddress(requireTopic(log, 1)),
    to: topicAddress(requireTopic(log, 2)),
    amount,
  };
}

export function decodeV3LiquidityLog(log: OrderedLog): V3LiquidityEvent {
  assertActive(log);
  if (log.topics.length !== 4) throw new TypeError("V3 Mint/Burn must have exactly four topics");
  const topic0 = requireTopic(log, 0).toLowerCase();
  const owner = topicAddress(requireTopic(log, 1));
  const tickLower = topicInt24(requireTopic(log, 2));
  const tickUpper = topicInt24(requireTopic(log, 3));
  if (tickLower >= tickUpper) throw new RangeError("V3 tickLower must be below tickUpper");

  const base = {
    poolAddress: getAddress(log.address),
    transactionHash: log.transactionHash,
    blockNumber: log.blockNumber,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    owner,
    tickLower,
    tickUpper,
  } as const;

  if (topic0 === V3_MINT_TOPIC) {
    const [sender, amount, amount0, amount1] = decodeAbiParameters(
      [{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
      log.data,
    );
    if (amount === 0n) throw new RangeError("V3 mint liquidity must be positive");
    return { ...base, eventName: "mint", sender, amount, amount0, amount1, liquidityDelta: amount };
  }
  if (topic0 === V3_BURN_TOPIC) {
    const [amount, amount0, amount1] = decodeAbiParameters(
      [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
      log.data,
    );
    // Uniswap V3 allows burn(0) as a fee-accounting poke. It emits a valid
    // event but does not change position liquidity.
    return { ...base, eventName: "burn", sender: null, amount, amount0, amount1, liquidityDelta: -amount };
  }
  throw new Error("Log is not a supported V3 Mint or Burn event");
}

export function decodeV3PositionManagerLog(log: OrderedLog): V3PositionManagerEvent {
  assertActive(log);
  const topic0 = requireTopic(log, 0).toLowerCase();
  const base = {
    transactionHash: log.transactionHash,
    blockNumber: log.blockNumber,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
  } as const;
  if (topic0 === TRANSFER_TOPIC) {
    if (log.topics.length !== 4 || log.data !== "0x") throw new TypeError("ERC721 Transfer must have four topics and empty data");
    return {
      ...base,
      eventName: "transfer",
      from: topicAddress(requireTopic(log, 1)),
      to: topicAddress(requireTopic(log, 2)),
      tokenId: topicUint256(requireTopic(log, 3)),
    };
  }
  if (topic0 !== V3_INCREASE_LIQUIDITY_TOPIC && topic0 !== V3_DECREASE_LIQUIDITY_TOPIC) {
    throw new Error("Log is not a supported V3 position-manager event");
  }
  if (log.topics.length !== 2) throw new TypeError("V3 position liquidity event must have two topics");
  const [amount, amount0, amount1] = decodeAbiParameters(
    [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
    log.data,
  );
  if (amount === 0n) throw new RangeError("V3 position liquidity change must be positive");
  const increase = topic0 === V3_INCREASE_LIQUIDITY_TOPIC;
  return {
    ...base,
    eventName: increase ? "increase" : "decrease",
    tokenId: topicUint256(requireTopic(log, 1)),
    amount,
    amount0,
    amount1,
    liquidityDelta: increase ? amount : -amount,
  };
}
