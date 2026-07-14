import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import {
  parseCohortConfig,
  selectCohorts,
  type CohortConfig,
  type PricedCohortCandidate,
} from "../src/oracle/build-cohort.js";
import { QUOTE_TOKENS } from "../src/constants.js";

const config: CohortConfig = {
  schemaVersion: 1,
  cohortId: "test-v1",
  seed: "frozen-seed",
  maximumPriceAgeSeconds: 3_600,
  stressCasesPerClass: 1,
  windows: [
    { split: "train", startAt: 1, endAt: 100, targetCount: 2 },
    { split: "validation", startAt: 200, endAt: 300, targetCount: 2 },
    { split: "test", startAt: 400, endAt: 500, targetCount: 2 },
  ],
};

function address(value: number): Address {
  return `0x${value.toString(16).padStart(40, "0")}` as Address;
}

function candidate(index: number, entryAt: number, outcome: number, deadAtEnd = false): PricedCohortCandidate {
  const tokenAddress = address(index + 100);
  const poolAddress = address(index + 1);
  return {
    identity: `v2:${tokenAddress}:${poolAddress}:${index + 1}:${entryAt}`,
    ammVersion: "v2",
    blockNumber: index + 1,
    entryAt,
    poolAddress,
    tokenAddress,
    quoteAddress: QUOTE_TOKENS.weth,
    feeTier: null,
    createdBlock: index,
    reserveQuoteRaw: "1000000000000000000",
    activeLiquidityRaw: null,
    h6Complete: true,
    h6FinalReturn: outcome,
    h6MaxReturn: Math.max(0, outcome),
    deadAtEnd,
    price: {
      status: "valid",
      ageSeconds: 30,
      round: {
        roundId: 1n,
        answerE8: 2000n * 100_000_000n,
        updatedAt: 1,
        blockNumber: 1,
        transactionHash: `0x${"11".repeat(32)}` as Hex,
        logIndex: 0,
      },
    },
  };
}

test("parses fixed non-overlapping chronological windows", () => {
  assert.deepEqual(parseCohortConfig(config), config);
  assert.throws(() => parseCohortConfig({
    ...config,
    windows: [config.windows[0], { ...config.windows[1], startAt: 99 }, config.windows[2]],
  }), /must not overlap/u);
});

test("profitability membership is invariant to future outcomes", () => {
  const values = [
    candidate(1, 10, 1e20), candidate(2, 20, -1), candidate(3, 30, 0.1),
    candidate(4, 210, 10), candidate(5, 220, -0.9), candidate(6, 230, 0),
    candidate(7, 410, 5), candidate(8, 420, -1, true), candidate(9, 430, 0.2),
  ];
  const selected = selectCohorts(values, config);
  const changedOutcomes = values.map((value, index) => ({
    ...value,
    h6FinalReturn: index % 2 === 0 ? -1 : 1e30,
    h6MaxReturn: index % 2 === 0 ? 0 : 1e30,
    deadAtEnd: !value.deadAtEnd,
  }));
  const selectedAfter = selectCohorts(changedOutcomes, config);
  assert.deepEqual(
    selected.profitability.map((value) => [value.split, value.identity]),
    selectedAfter.profitability.map((value) => [value.split, value.identity]),
  );
  assert.deepEqual(selected.populationBySplit, { train: 3, validation: 3, test: 3 });
  assert.equal(selected.profitability.length, 6);
});

test("outcome-selected stress cases are explicitly separate from profitability", () => {
  const values = [
    candidate(1, 10, 1e20),
    candidate(2, 20, -1),
    candidate(3, 30, 0, true),
    candidate(4, 210, 2),
  ];
  const selected = selectCohorts(values, config);
  assert.deepEqual(selected.stress.map((value) => value.stressClass), [
    "extreme_upside",
    "extreme_loss",
    "dead_pool",
  ]);
  assert.equal(selected.stress[0]?.h6FinalReturn, 1e20);
  assert.equal(selected.stress[1]?.h6FinalReturn, -1);
  assert.equal(selected.stress[2]?.deadAtEnd, true);
});
