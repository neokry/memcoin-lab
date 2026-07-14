import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { reconstructV3LiquidityControllers, V3PositionManagerEventIndex } from "../src/risk/v3-nft-control.js";
import type { V3LiquidityEvent, V3PositionManagerEvent } from "../src/risk/types.js";

const address = (suffix: string): Address => `0x${suffix.padStart(40, "0")}` as Address;
const hash = (suffix: string): Hex => `0x${suffix.padStart(64, "0")}` as Hex;
const MANAGER = address("7399");
const USER = address("11");
const LOCKER = address("22");

function poolMint(amount = 100n): V3LiquidityEvent {
  return {
    eventName: "mint",
    poolAddress: address("33"),
    transactionHash: hash("1"),
    blockNumber: 10,
    transactionIndex: 0,
    logIndex: 1,
    owner: MANAGER,
    sender: USER,
    tickLower: -100,
    tickUpper: 100,
    amount,
    amount0: 1n,
    amount1: 2n,
    liquidityDelta: amount,
  };
}

test("reconciles a managed pool position to its historical NFT controller", () => {
  const managerEvents: V3PositionManagerEvent[] = [
    { eventName: "transfer", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex: 2, from: address("0"), to: USER, tokenId: 7n },
    { eventName: "increase", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex: 3, tokenId: 7n, amount: 100n, amount0: 1n, amount1: 2n, liquidityDelta: 100n },
    { eventName: "transfer", transactionHash: hash("2"), blockNumber: 11, transactionIndex: 0, logIndex: 1, from: USER, to: LOCKER, tokenId: 7n },
  ];
  const snapshot = reconstructV3LiquidityControllers({
    sourceBlock: 12,
    positionManagerAddress: MANAGER,
    poolEvents: [poolMint()],
    managerEvents,
    poolSnapshot: {
      sourceBlock: 12,
      positions: [{ owner: MANAGER, tickLower: -100, tickUpper: 100, liquidity: 100n }],
      totalLiquidityAcrossRanges: 100n,
    },
  });
  assert.deepEqual(snapshot.controllers, [{
    mechanism: "position_nft",
    tokenId: 7n,
    controller: LOCKER,
    tickLower: -100,
    tickUpper: 100,
    liquidity: 100n,
  }]);
});

test("fails closed when pool and manager events cannot be uniquely reconciled", () => {
  const transfer: V3PositionManagerEvent = {
    eventName: "transfer", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex: 2,
    from: address("0"), to: USER, tokenId: 7n,
  };
  const increase = (tokenId: bigint, logIndex: number): V3PositionManagerEvent => ({
    eventName: "increase", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex,
    tokenId, amount: 100n, amount0: 1n, amount1: 2n, liquidityDelta: 100n,
  });
  assert.throws(() => reconstructV3LiquidityControllers({
    sourceBlock: 12,
    positionManagerAddress: MANAGER,
    poolEvents: [poolMint()],
    managerEvents: [transfer, increase(7n, 3), {
      ...transfer, tokenId: 8n, logIndex: 4,
    }, increase(8n, 5)],
    poolSnapshot: {
      sourceBlock: 12,
      positions: [{ owner: MANAGER, tickLower: -100, tickUpper: 100, liquidity: 100n }],
      totalLiquidityAcrossRanges: 100n,
    },
  }), /Cannot uniquely correlate/u);
});

test("indexes only pool-relevant token histories through the decision block", () => {
  const events: V3PositionManagerEvent[] = [
    { eventName: "transfer", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex: 2, from: address("0"), to: USER, tokenId: 7n },
    { eventName: "increase", transactionHash: hash("1"), blockNumber: 10, transactionIndex: 0, logIndex: 3, tokenId: 7n, amount: 100n, amount0: 1n, amount1: 2n, liquidityDelta: 100n },
    { eventName: "transfer", transactionHash: hash("2"), blockNumber: 11, transactionIndex: 0, logIndex: 1, from: USER, to: LOCKER, tokenId: 7n },
    { eventName: "transfer", transactionHash: hash("9"), blockNumber: 9, transactionIndex: 0, logIndex: 1, from: address("0"), to: USER, tokenId: 99n },
    { eventName: "transfer", transactionHash: hash("3"), blockNumber: 13, transactionIndex: 0, logIndex: 1, from: LOCKER, to: USER, tokenId: 7n },
  ];
  const selected = new V3PositionManagerEventIndex(events).eventsForPool([poolMint()], 12);
  assert.deepEqual(selected.map((event) => [event.eventName, event.tokenId, event.blockNumber]), [
    ["transfer", 7n, 10],
    ["increase", 7n, 10],
    ["transfer", 7n, 11],
  ]);
});
