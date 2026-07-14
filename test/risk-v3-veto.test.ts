import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, padHex, type Address, type Hex } from "viem";
import {
  V3_BURN_TOPIC,
  V3_MINT_TOPIC,
  V3PositionLedger,
  absent,
  confirmed,
  decodeV3LiquidityLog,
  evaluateRiskVeto,
  unknown,
  unsupported,
  type HolderConcentrationSnapshot,
  type OrderedLog,
  type V2LpOwnershipSnapshot,
} from "../src/risk/index.js";

const POOL = "0x1000000000000000000000000000000000000001" as Address;
const OWNER = "0x2000000000000000000000000000000000000002" as Address;
const SENDER = "0x3000000000000000000000000000000000000003" as Address;
const TX = `0x${"cd".repeat(32)}` as Hex;

function signedTopic(value: number): Hex {
  const encoded = BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");
  return `0x${encoded}`;
}

function log(input: { readonly burn?: boolean; readonly blockNumber: number; readonly logIndex: number; readonly amount: bigint }): OrderedLog {
  const burn = input.burn === true;
  return {
    address: POOL,
    blockNumber: input.blockNumber,
    transactionIndex: 0,
    logIndex: input.logIndex,
    transactionHash: TX,
    topics: [burn ? V3_BURN_TOPIC : V3_MINT_TOPIC, padHex(OWNER, { size: 32 }), signedTopic(-120), signedTopic(240)],
    data: burn
      ? encodeAbiParameters([{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [input.amount, 7n, 8n])
      : encodeAbiParameters([{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [SENDER, input.amount, 5n, 6n]),
  };
}

test("decodes V3 owners, senders, signed ranges, and liquidity deltas", () => {
  const mint = decodeV3LiquidityLog(log({ blockNumber: 10, logIndex: 0, amount: 100n }));
  assert.equal(mint.eventName, "mint");
  assert.equal(mint.owner, OWNER);
  assert.equal(mint.sender, SENDER);
  assert.equal(mint.tickLower, -120);
  assert.equal(mint.tickUpper, 240);
  assert.equal(mint.liquidityDelta, 100n);

  const burn = decodeV3LiquidityLog(log({ burn: true, blockNumber: 11, logIndex: 0, amount: 40n }));
  assert.equal(burn.eventName, "burn");
  assert.equal(burn.sender, null);
  assert.equal(burn.owner, OWNER);
  assert.equal(burn.liquidityDelta, -40n);
});

test("reconstructs direct V3 range positions at historical blocks", () => {
  const ledger = new V3PositionLedger({ poolAddress: POOL, creationBlock: 10, completeFromCreation: true });
  ledger.apply(decodeV3LiquidityLog(log({ blockNumber: 10, logIndex: 0, amount: 100n })));
  ledger.apply(decodeV3LiquidityLog(log({ burn: true, blockNumber: 12, logIndex: 0, amount: 40n })));
  ledger.sealCoverageThrough(20);

  const before = ledger.snapshotAt(11);
  assert.equal(before.state, "confirmed");
  if (before.state !== "confirmed") assert.fail("expected confirmed V3 snapshot");
  assert.equal(before.value.positions[0]?.liquidity, 100n);

  const after = ledger.snapshotAt(20);
  assert.equal(after.state, "confirmed");
  if (after.state !== "confirmed") assert.fail("expected confirmed V3 snapshot");
  assert.deepEqual(after.value.positions, [{ owner: OWNER, tickLower: -120, tickUpper: 240, liquidity: 60n }]);
  assert.equal(after.value.totalLiquidityAcrossRanges, 60n);
});

test("accepts a zero-liquidity V3 burn as a fee-accounting poke", () => {
  const ledger = new V3PositionLedger({ poolAddress: POOL, creationBlock: 10, completeFromCreation: true });
  ledger.apply(decodeV3LiquidityLog(log({ blockNumber: 10, logIndex: 0, amount: 100n })));
  const poke = decodeV3LiquidityLog(log({ burn: true, blockNumber: 11, logIndex: 0, amount: 0n }));
  assert.equal(poke.liquidityDelta, 0n);
  ledger.apply(poke);
  ledger.sealCoverageThrough(11);
  const snapshot = ledger.snapshotAt(11);
  assert.equal(snapshot.state, "confirmed");
  if (snapshot.state !== "confirmed") assert.fail("expected confirmed V3 snapshot");
  assert.equal(snapshot.value.positions[0]?.liquidity, 100n);
});

test("fails closed when a V3 burn exceeds reconstructed range liquidity", () => {
  const ledger = new V3PositionLedger({ poolAddress: POOL, creationBlock: 10, completeFromCreation: true });
  ledger.apply(decodeV3LiquidityLog(log({ blockNumber: 10, logIndex: 0, amount: 10n })));
  assert.throws(() => ledger.apply(decodeV3LiquidityLog(log({ burn: true, blockNumber: 11, logIndex: 0, amount: 11n }))), /exceeds position/);
  assert.equal(ledger.snapshotAt(11).state, "unknown");
});

test("stores many V3 liquidity changes as a linear journal without full-state checkpoints", () => {
  const ledger = new V3PositionLedger({ poolAddress: POOL, creationBlock: 1, completeFromCreation: true });
  ledger.apply(decodeV3LiquidityLog(log({ blockNumber: 1, logIndex: 0, amount: 10_000n })));
  for (let index = 0; index < 2_000; index += 1) {
    ledger.apply(decodeV3LiquidityLog(log({
      burn: index % 2 === 0,
      blockNumber: index + 2,
      logIndex: 0,
      amount: 1n,
    })));
  }
  ledger.sealCoverageThrough(2_001);

  assert.deepEqual(ledger.storageMetrics(), {
    journalEntries: 2_001,
    livePositionEntries: 1,
    fullStateCheckpoints: 0,
  });
  const middle = ledger.snapshotAt(1_001);
  const end = ledger.snapshotAt(2_001);
  assert.equal(middle.state, "confirmed");
  assert.equal(end.state, "confirmed");
  if (middle.state !== "confirmed" || end.state !== "confirmed") assert.fail("expected confirmed journal replays");
  assert.equal(middle.value.positions[0]?.liquidity, 10_000n);
  assert.equal(end.value.positions[0]?.liquidity, 10_000n);
});

const HOLDERS: HolderConcentrationSnapshot = {
  sourceBlock: 20,
  totalSupply: 1_000n,
  includedSupply: 800n,
  excludedSupply: 200n,
  holderCount: 3,
  top1: { amount: 300n, shareBps: 3_750n },
  top5: { amount: 800n, shareBps: 10_000n },
  top10: { amount: 800n, shareBps: 10_000n },
};

const LP: V2LpOwnershipSnapshot = {
  sourceBlock: 20,
  totalSupply: 1_000n,
  burnedAmount: 400n,
  burnedShareBps: 4_000n,
  circulatingSupply: 600n,
  linkedAmount: 300n,
  linkedShareBps: 5_000n,
  holderCount: 2,
};

test("risk veto reports deterministic threshold reasons with their source block", () => {
  const result = evaluateRiskVeto({
    sourceBlock: 20,
    holderEvidence: confirmed(20, HOLDERS),
    liquidityEvidence: confirmed(20, LP),
    maxTop1Bps: 3_000n,
    maxTop5Bps: 9_000n,
    minBurnedV2LpBps: 5_000n,
  });
  assert.equal(result.accepted, false);
  assert.deepEqual(result.reasons.map((reason) => reason.code), [
    "holder_top1_concentration",
    "holder_top5_concentration",
    "v2_lp_burn_below_minimum",
  ]);
  assert.ok(result.reasons.every((reason) => reason.sourceBlock === 20));
});

test("unknown, unsupported, and absent evidence all fail closed", () => {
  for (const [state, holderEvidence] of [
    ["unknown", unknown<HolderConcentrationSnapshot>(20, "holder log gap")],
    ["unsupported", unsupported<HolderConcentrationSnapshot>(20, "reflection token")],
    ["absent", absent<HolderConcentrationSnapshot>(20, "no holder evidence")],
  ] as const) {
    const result = evaluateRiskVeto({
      sourceBlock: 20,
      holderEvidence,
      liquidityEvidence: confirmed(20, LP),
      maxTop1Bps: 10_000n,
      maxTop5Bps: 10_000n,
    });
    assert.equal(result.accepted, false);
    assert.equal(result.reasons[0]?.code, `holder_evidence_${state}`);
  }

  const unsupportedLiquidity = evaluateRiskVeto({
    sourceBlock: 20,
    holderEvidence: confirmed(20, HOLDERS),
    liquidityEvidence: unsupported(20, "NFT position manager history unavailable"),
    maxTop1Bps: 10_000n,
    maxTop5Bps: 10_000n,
  });
  assert.equal(unsupportedLiquidity.reasons[0]?.code, "liquidity_evidence_unsupported");
});
