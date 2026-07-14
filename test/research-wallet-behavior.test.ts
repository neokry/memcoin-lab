import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import {
  aggregateWalletBehavior,
  decodeV2Swap,
  type DecodedV2Swap,
  type WalletReceipt,
  type WalletTransaction,
} from "../src/research/analyze-wallet-behavior.js";

const POOL = address("10");
const ALICE = address("20");
const ROUTER = address("30");

test("decodes V2 swap words and indexed addresses", () => {
  const decoded = decodeV2Swap({
    address: POOL,
    topics: [
      "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
      topic(ROUTER),
      topic(ALICE),
    ],
    data: dataWords(100n, 0n, 0n, 25n),
    blockNumber: "0x64",
    transactionHash: hash("1"),
    transactionIndex: "0x2",
    logIndex: "0x3",
  });
  assert.equal(decoded.amount0In, 100n);
  assert.equal(decoded.amount1Out, 25n);
  assert.equal(decoded.recipient, ALICE);
  assert.equal(decoded.blockNumber, 100);
});

test("classifies a gas-adjusted closed round trip without future mark prices", () => {
  const buy = swap({ hash: hash("1"), block: 100, amount0In: 100n, amount1Out: 50n });
  const sell = swap({ hash: hash("2"), block: 110, amount1In: 50n, amount0Out: 130n });
  const transactions = new Map<string, WalletTransaction | null>([
    [buy.transactionHash.toLowerCase(), transaction(buy.transactionHash)],
    [sell.transactionHash.toLowerCase(), transaction(sell.transactionHash)],
  ]);
  const receipts = new Map<string, WalletReceipt | null>([
    [buy.transactionHash.toLowerCase(), receipt(buy.transactionHash, 5n)],
    [sell.transactionHash.toLowerCase(), receipt(sell.transactionHash, 5n)],
  ]);
  const [row] = aggregateWalletBehavior({
    swaps: [buy, sell], transactions, receipts, quoteTokenIndex: 0, gasComparableToQuote: true,
  });
  assert.equal(row?.classification, "closed_winner");
  assert.equal(row?.netCashPnlRaw, "20");
  assert.equal(row?.netCashReturnBps, 1818);
  assert.equal(row?.entryDelayBlocks, 0);
  assert.equal(row?.firstExitHoldingBlocks, 10);
  assert.equal(row?.directBuyRecipientCount, 1);
});

test("does not call externally sourced or unsold inventory a winner", () => {
  const buyOnly = swap({ hash: hash("1"), block: 100, amount0In: 100n, amount1Out: 50n });
  const externalSell = swap({ hash: hash("2"), block: 101, amount1In: 100n, amount0Out: 300n });
  const transactions = new Map<string, WalletTransaction | null>([
    [buyOnly.transactionHash.toLowerCase(), transaction(buyOnly.transactionHash)],
    [externalSell.transactionHash.toLowerCase(), transaction(externalSell.transactionHash)],
  ]);
  const rows = aggregateWalletBehavior({
    swaps: [buyOnly, externalSell], transactions, receipts: new Map(), quoteTokenIndex: 0,
    gasComparableToQuote: true,
  });
  assert.equal(rows[0]?.classification, "external_inventory");
  assert.equal(rows[0]?.netCashPnlRaw, null);
});

function swap(input: {
  hash: Hex;
  block: number;
  amount0In?: bigint;
  amount1In?: bigint;
  amount0Out?: bigint;
  amount1Out?: bigint;
}): DecodedV2Swap {
  return {
    poolAddress: POOL,
    transactionHash: input.hash,
    blockNumber: input.block,
    transactionIndex: 0,
    logIndex: 0,
    pairSender: ROUTER,
    recipient: ALICE,
    amount0In: input.amount0In ?? 0n,
    amount1In: input.amount1In ?? 0n,
    amount0Out: input.amount0Out ?? 0n,
    amount1Out: input.amount1Out ?? 0n,
  };
}

function transaction(transactionHash: Hex): WalletTransaction {
  return { hash: transactionHash, from: ALICE, to: ROUTER, input: "0x" };
}

function receipt(transactionHash: Hex, gasCost: bigint): WalletReceipt {
  return { transactionHash, gasUsed: `0x${gasCost.toString(16)}` as Hex, effectiveGasPrice: "0x1", status: "0x1" };
}

function dataWords(...values: readonly bigint[]): Hex {
  return `0x${values.map((value) => value.toString(16).padStart(64, "0")).join("")}` as Hex;
}

function topic(value: Address): Hex {
  return `0x${value.slice(2).padStart(64, "0")}` as Hex;
}

function address(value: string): Address {
  return `0x${value.padStart(40, "0")}` as Address;
}

function hash(value: string): Hex {
  return `0x${value.padStart(64, "0")}` as Hex;
}
