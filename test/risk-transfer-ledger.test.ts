import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, padHex, zeroAddress, type Address, type Hex } from "viem";
import {
  TRANSFER_TOPIC,
  TransferLedger,
  decodeTransferLog,
  holderConcentrationAt,
  v2LpOwnershipAt,
  type OrderedLog,
  type TransferEvent,
} from "../src/risk/index.js";

const TOKEN = "0x1000000000000000000000000000000000000001" as Address;
const ALICE = "0x2000000000000000000000000000000000000002" as Address;
const BOB = "0x3000000000000000000000000000000000000003" as Address;
const CAROL = "0x4000000000000000000000000000000000000004" as Address;
const POOL = "0x5000000000000000000000000000000000000005" as Address;
const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;
const TX = `0x${"ab".repeat(32)}` as Hex;

function transfer(input: {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly from: Address;
  readonly to: Address;
  readonly amount: bigint;
}): TransferEvent {
  return {
    tokenAddress: TOKEN,
    transactionHash: TX,
    transactionIndex: 0,
    ...input,
  };
}

test("decodes ERC20 mint and burn Transfer logs without precision loss", () => {
  const raw: OrderedLog = {
    address: TOKEN,
    blockNumber: 10,
    transactionIndex: 2,
    logIndex: 3,
    transactionHash: TX,
    topics: [TRANSFER_TOPIC, padHex(zeroAddress, { size: 32 }), padHex(ALICE, { size: 32 })],
    data: encodeAbiParameters([{ type: "uint256" }], [2n ** 200n]),
  };
  const mint = decodeTransferLog(raw);
  assert.equal(mint.from, zeroAddress);
  assert.equal(mint.to, ALICE);
  assert.equal(mint.amount, 2n ** 200n);

  const burn = decodeTransferLog({
    ...raw,
    logIndex: 4,
    topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(zeroAddress, { size: 32 })],
  });
  assert.equal(burn.from, ALICE);
  assert.equal(burn.to, zeroAddress);
});

test("enforces chronology and permanently fails closed after an invalid transfer", () => {
  const ledger = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: true });
  ledger.apply(transfer({ blockNumber: 10, logIndex: 1, from: zeroAddress, to: ALICE, amount: 10n }));
  assert.throws(() => ledger.apply(transfer({
    blockNumber: 10,
    logIndex: 1,
    from: ALICE,
    to: BOB,
    amount: 1n,
  })), /duplicate or out of chronological order/);
  assert.equal(ledger.stateAt(10).state, "unknown");
  assert.throws(() => ledger.apply(transfer({
    blockNumber: 11,
    logIndex: 0,
    from: ALICE,
    to: BOB,
    amount: 1n,
  })), /ledger is unknown/);
});

test("fails closed on negative balances and non-Transfer balance mechanics", () => {
  const negative = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: true });
  negative.apply(transfer({ blockNumber: 10, logIndex: 0, from: zeroAddress, to: ALICE, amount: 5n }));
  assert.throws(() => negative.apply(transfer({
    blockNumber: 11,
    logIndex: 0,
    from: ALICE,
    to: BOB,
    amount: 6n,
  })), /balance negative/);
  assert.equal(negative.stateAt(11).state, "unknown");

  const rebase = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: true });
  rebase.markNonTransferBalanceChange("archive balance diverged from Transfer replay");
  const evidence = rebase.stateAt(10);
  assert.equal(evidence.state, "unsupported");
  assert.match(evidence.reasons[0] ?? "", /diverged/);

  const incomplete = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: false });
  incomplete.sealCoverageThrough(20);
  assert.equal(incomplete.stateAt(20).state, "unknown");
  incomplete.markIncomplete("collector skipped blocks 15-16");
  assert.match(incomplete.stateAt(20).reasons[0] ?? "", /skipped blocks/);
});

test("rejects a late event inside a range already declared complete", () => {
  const ledger = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: true });
  ledger.sealCoverageThrough(20);
  assert.throws(() => ledger.apply(transfer({
    blockNumber: 15,
    logIndex: 0,
    from: zeroAddress,
    to: ALICE,
    amount: 1n,
  })), /already sealed/);
  assert.equal(ledger.stateAt(20).state, "unknown");
});

test("builds deterministic as-of holder concentration with configured exclusions", () => {
  const ledger = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 10, completeFromCreation: true });
  ledger.apply(transfer({ blockNumber: 10, logIndex: 0, from: zeroAddress, to: ALICE, amount: 1_000n }));
  ledger.apply(transfer({ blockNumber: 11, logIndex: 0, from: ALICE, to: BOB, amount: 300n }));
  ledger.apply(transfer({ blockNumber: 12, logIndex: 0, from: ALICE, to: CAROL, amount: 200n }));
  ledger.apply(transfer({ blockNumber: 13, logIndex: 0, from: ALICE, to: POOL, amount: 100n }));
  ledger.apply(transfer({ blockNumber: 14, logIndex: 0, from: ALICE, to: DEAD, amount: 100n }));
  ledger.sealCoverageThrough(20);

  const at11 = holderConcentrationAt({ ledger, asOfBlock: 11, excludedAddresses: [POOL, DEAD] });
  assert.equal(at11.state, "confirmed");
  if (at11.state !== "confirmed") assert.fail("expected confirmed concentration");
  assert.equal(at11.value.top1.amount, 700n);
  assert.equal(at11.value.top1.shareBps, 7_000n);

  const at20 = holderConcentrationAt({ ledger, asOfBlock: 20, excludedAddresses: [POOL, DEAD] });
  assert.equal(at20.state, "confirmed");
  if (at20.state !== "confirmed") assert.fail("expected confirmed concentration");
  assert.deepEqual(at20.value, {
    sourceBlock: 20,
    totalSupply: 1_000n,
    includedSupply: 800n,
    excludedSupply: 200n,
    holderCount: 3,
    top1: { amount: 300n, shareBps: 3_750n },
    top5: { amount: 800n, shareBps: 10_000n },
    top10: { amount: 800n, shareBps: 10_000n },
  });
});

test("uses the transfer ledger for V2 burned and deployer-linked LP shares", () => {
  const ledger = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 1, completeFromCreation: true });
  ledger.apply(transfer({ blockNumber: 1, logIndex: 0, from: zeroAddress, to: zeroAddress, amount: 10n }));
  ledger.apply(transfer({ blockNumber: 1, logIndex: 1, from: zeroAddress, to: ALICE, amount: 990n }));
  ledger.apply(transfer({ blockNumber: 2, logIndex: 0, from: ALICE, to: DEAD, amount: 390n }));
  ledger.apply(transfer({ blockNumber: 3, logIndex: 0, from: ALICE, to: BOB, amount: 300n }));
  ledger.sealCoverageThrough(3);
  const evidence = v2LpOwnershipAt({
    ledger,
    asOfBlock: 3,
    burnAddresses: [zeroAddress, DEAD],
    linkedAddresses: [ALICE, BOB, DEAD],
  });
  assert.equal(evidence.state, "confirmed");
  if (evidence.state !== "confirmed") assert.fail("expected confirmed LP ownership");
  assert.deepEqual(evidence.value, {
    sourceBlock: 3,
    totalSupply: 1_000n,
    burnedAmount: 400n,
    burnedShareBps: 4_000n,
    circulatingSupply: 600n,
    linkedAmount: 600n,
    linkedShareBps: 10_000n,
    holderCount: 2,
  });
});

test("stores many transfers as a linear journal without full-state checkpoints", () => {
  const ledger = new TransferLedger({ tokenAddress: TOKEN, creationBlock: 1, completeFromCreation: true });
  ledger.apply(transfer({ blockNumber: 1, logIndex: 0, from: zeroAddress, to: ALICE, amount: 2_001n }));
  for (let index = 0; index < 2_000; index += 1) {
    ledger.apply(transfer({
      blockNumber: index + 2,
      logIndex: 0,
      from: index % 2 === 0 ? ALICE : BOB,
      to: index % 2 === 0 ? BOB : ALICE,
      amount: 1n,
    }));
  }
  ledger.sealCoverageThrough(2_001);

  assert.deepEqual(ledger.storageMetrics(), {
    journalEntries: 2_001,
    liveBalanceEntries: 1,
    fullStateCheckpoints: 0,
  });
  const middle = ledger.stateAt(1_001);
  const end = ledger.stateAt(2_001);
  assert.equal(middle.state, "confirmed");
  assert.equal(end.state, "confirmed");
  if (middle.state !== "confirmed" || end.state !== "confirmed") assert.fail("expected confirmed journal replays");
  assert.equal(middle.value.balances.get(ALICE.toLowerCase()), 2_001n);
  assert.equal(end.value.balances.get(ALICE.toLowerCase()), 2_001n);
});
