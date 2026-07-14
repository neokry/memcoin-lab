import assert from "node:assert/strict";
import test from "node:test";
import type { Address, Hex } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import {
  CHAINLINK_ETH_USD_PROXY,
  type ChainlinkRound,
} from "../src/pricing/chainlink.js";
import { ChainlinkPriceStore } from "../src/pricing/store.js";
import {
  parseUsdE8Notionals,
  sizeOracleManifestUsd,
} from "../src/oracle/size-usd-cases.js";
import type { OracleCase, OracleManifest } from "../src/oracle/types.js";

const POOL = "0x1111111111111111111111111111111111111111" as Address;
const TOKEN = "0x2222222222222222222222222222222222222222" as Address;
const ENTRY_BLOCK = 150;
const ENTRY_AT_MS = 1_200_000;

function chainlinkRound(input: {
  roundId: bigint;
  answerE8?: bigint;
  blockNumber: number;
  updatedAt: number;
  logIndex?: number;
}): ChainlinkRound {
  return {
    roundId: input.roundId,
    answerE8: input.answerE8 ?? 2_000n * 100_000_000n,
    blockNumber: input.blockNumber,
    updatedAt: input.updatedAt,
    transactionHash: `0x${input.roundId.toString(16).padStart(64, "0")}` as Hex,
    logIndex: input.logIndex ?? 0,
  };
}

function oracleCase(caseId: string, amountInRaw: string): OracleCase {
  return {
    caseId,
    ammVersion: "v2",
    blockNumber: ENTRY_BLOCK,
    poolAddress: POOL,
    tokenAddress: TOKEN,
    quoteAddress: QUOTE_TOKENS.weth,
    amountInRaw,
    selection: {
      stratum: "ordinary",
      entryAt: ENTRY_AT_MS,
      h6FinalReturn: 0.25,
      h6MaxReturn: 0.5,
    },
  };
}

function manifest(cases: readonly OracleCase[]): OracleManifest {
  return { schemaVersion: 1, chainId: CHAIN_ID, generatedAt: 123_456, cases };
}

function storeWith(rounds: readonly ChainlinkRound[]): ChainlinkPriceStore {
  const store = new ChainlinkPriceStore(":memory:");
  store.commitRange({
    feedAddress: CHAINLINK_ETH_USD_PROXY,
    fromBlock: 1,
    toBlock: 300,
    rounds,
  });
  return store;
}

test("deduplicates template WETH sizes and creates exact fixed-USD cases", () => {
  const store = storeWith([chainlinkRound({ roundId: 7n, blockNumber: 140, updatedAt: 1_190 })]);
  try {
    const sized = sizeOracleManifestUsd({
      template: manifest([
        oracleCase("ordinary-small", "10000000000000000"),
        oracleCase("ordinary-large", "50000000000000000"),
      ]),
      priceStore: store,
      notionalsUsdE8: [25n * 100_000_000n, 100n * 100_000_000n],
      maximumPriceAgeSeconds: 60,
    });

    assert.equal(sized.generatedAt, 123_456, "the transformation must be repeatable");
    assert.equal(sized.cases.length, 2);
    assert.deepEqual(sized.cases.map((value) => value.amountInRaw), [
      "12500000000000000",
      "50000000000000000",
    ]);
    assert.match(sized.cases[0]?.caseId ?? "", /usd-e8-2500000000$/u);
    assert.match(sized.cases[1]?.caseId ?? "", /usd-e8-10000000000$/u);
  } finally {
    store.close();
  }
});

test("persists complete Chainlink pricing provenance", () => {
  const store = storeWith([chainlinkRound({
    roundId: 42n,
    answerE8: 2_500n * 100_000_000n,
    blockNumber: 149,
    updatedAt: 1_175,
    logIndex: 3,
  })]);
  try {
    const sized = sizeOracleManifestUsd({
      template: manifest([oracleCase("provenance", "1")]),
      priceStore: store,
      notionalsUsdE8: [25n * 100_000_000n],
      maximumPriceAgeSeconds: 60,
    });
    assert.deepEqual(sized.cases[0]?.selection, {
      stratum: "ordinary",
      entryAt: ENTRY_AT_MS,
      h6FinalReturn: 0.25,
      h6MaxReturn: 0.5,
      notionalUsdE8: "2500000000",
      chainlinkFeedAddress: CHAINLINK_ETH_USD_PROXY,
      chainlinkRoundId: "42",
      chainlinkAnswerE8: "250000000000",
      chainlinkBlockNumber: 149,
      chainlinkUpdatedAt: 1_175,
      chainlinkAgeSeconds: 25,
    });
  } finally {
    store.close();
  }
});

test("fails explicitly for stale and missing prices", () => {
  const staleStore = storeWith([chainlinkRound({ roundId: 1n, blockNumber: 100, updatedAt: 1_000 })]);
  try {
    assert.throws(() => sizeOracleManifestUsd({
      template: manifest([oracleCase("stale", "1")]),
      priceStore: staleStore,
      notionalsUsdE8: [1n],
      maximumPriceAgeSeconds: 199,
    }), /Stale Chainlink price.*age 200s/u);
  } finally {
    staleStore.close();
  }

  const missingStore = storeWith([]);
  try {
    assert.throws(() => sizeOracleManifestUsd({
      template: manifest([oracleCase("missing", "1")]),
      priceStore: missingStore,
      notionalsUsdE8: [1n],
      maximumPriceAgeSeconds: 1_000,
    }), /Missing Chainlink price/u);
  } finally {
    missingStore.close();
  }
});

test("never uses a round beyond either the entry block or timestamp", () => {
  const store = storeWith([
    chainlinkRound({ roundId: 1n, blockNumber: 140, updatedAt: 1_100 }),
    chainlinkRound({ roundId: 2n, blockNumber: 151, updatedAt: 1_150 }),
    chainlinkRound({ roundId: 3n, blockNumber: 145, updatedAt: 1_201 }),
  ]);
  try {
    const sized = sizeOracleManifestUsd({
      template: manifest([oracleCase("no-lookahead", "1")]),
      priceStore: store,
      notionalsUsdE8: [10n * 100_000_000n],
      maximumPriceAgeSeconds: 200,
    });
    assert.equal(sized.cases[0]?.selection?.chainlinkRoundId, "1");
  } finally {
    store.close();
  }
});

test("requires entry timestamps and parses integer USD-e8 environment values", () => {
  const store = storeWith([chainlinkRound({ roundId: 1n, blockNumber: 140, updatedAt: 1_100 })]);
  try {
    const withoutEntryAt: OracleCase = { ...oracleCase("missing-entry", "1"), selection: { stratum: "ordinary" } };
    assert.throws(() => sizeOracleManifestUsd({
      template: manifest([withoutEntryAt]),
      priceStore: store,
      notionalsUsdE8: [1n],
      maximumPriceAgeSeconds: 100,
    }), /requires selection\.entryAt/u);
  } finally {
    store.close();
  }
  assert.deepEqual(parseUsdE8Notionals("2500000000, 10000000000,2500000000"), [
    2_500_000_000n,
    10_000_000_000n,
  ]);
  assert.throws(() => parseUsdE8Notionals("25.0"), /integer values/u);
});
