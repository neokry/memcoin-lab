import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getAddress } from "viem";
import { CHAIN_ID, QUOTE_TOKENS } from "../src/constants.js";
import {
  REPEAT_CONFIRMATION_AMOUNT_IN_RAW,
  REPEAT_CONFIRMATION_FIRST_BLOCK,
  selectSearcherRepeatConfirmationDevelopment,
} from "../src/research/select-searcher-repeat-confirmation-development.js";

test("emits the fifth causal confirmation with a gate-failing matched control", () => {
  const fixture = createFixture();
  try {
    const before = readFileSync(fixture.databasePath);
    const result = selectSearcherRepeatConfirmationDevelopment(fixture.input);
    assert.equal(result.report.summary.emittedPairs, 1);
    assert.equal(result.manifest.cases.length, 2);
    const selected = result.manifest.cases.find((row) => row.role === "selected")!;
    const control = result.manifest.cases.find((row) => row.role === "control")!;
    assert.equal(selected.tokenAddress, address(1));
    assert.equal(selected.modelRank, 1);
    assert.equal(selected.decisionBlock, REPEAT_CONFIRMATION_FIRST_BLOCK + 40);
    assert.equal(selected.entryBlockNumber, selected.decisionBlock);
    assert.equal(selected.exitBlockNumber, selected.decisionBlock + 150);
    assert.equal(selected.amountInRaw, REPEAT_CONFIRMATION_AMOUNT_IN_RAW);
    assert.equal(selected.quoteAddress, QUOTE_TOKENS.weth);
    assert.deepEqual(selected.confirmationBlocks, [0, 10, 20, 30, 40]
      .map((offset) => REPEAT_CONFIRMATION_FIRST_BLOCK + offset));
    assert.equal(selected.confirmationCount, 5);
    assert.equal(selected.causalFeatures.cutoffBlock, selected.decisionBlock - 1);
    assert.equal(selected.causalFeatures.priorSells, 0, "decision-block sell must not leak into features");
    assert.equal(selected.gatePredicates.passesAll, true);
    assert.equal(control.tokenAddress, address(2));
    assert.equal(control.modelRank, 2);
    assert.equal(control.gatePredicates.passesAll, false);
    assert.equal(control.confirmationCount, 0);
    assert.equal(result.manifest.developmentOnly, true);
    assert.equal(result.manifest.promotionEligible, false);
    assert.deepEqual(readFileSync(fixture.databasePath), before);
    assert.equal(JSON.parse(readFileSync(fixture.outputManifestPath, "utf8")).chainId, CHAIN_ID);
  } finally {
    fixture.cleanup();
  }
});

test("quarantines the prior token and abstains without selected-rank fallback", () => {
  const fixture = createFixture([address(1)]);
  try {
    const result = selectSearcherRepeatConfirmationDevelopment(fixture.input);
    assert.equal(result.report.summary.emittedPairs, 0);
    assert.equal(result.report.summary.globalRankOneGatePasses, 0);
    assert.deepEqual(result.manifest.cases, []);
  } finally {
    fixture.cleanup();
  }
});

test("does not retry a token after its fifth confirmation lacks a control", () => {
  const fixture = createFixture([], buildLateControlDatabase);
  try {
    const result = selectSearcherRepeatConfirmationDevelopment(fixture.input);
    assert.equal(result.report.summary.confirmationThresholdCrossings, 1);
    assert.equal(result.report.summary.skippedNoControl, 1);
    assert.equal(result.report.summary.emittedPairs, 0);
    assert.deepEqual(result.manifest.cases, []);
  } finally {
    fixture.cleanup();
  }
});

function createFixture(
  quarantined: readonly string[] = [],
  databaseBuilder: (path: string) => void = buildDatabase,
) {
  const root = mkdtempSync(join(tmpdir(), "repeat-confirmation-"));
  const databasePath = join(root, "activity.sqlite");
  const modelPath = join(root, "model.json");
  const configurationPath = join(root, "configuration.json");
  const quarantineOnePath = join(root, "quarantine-one.json");
  const quarantineTwoPath = join(root, "quarantine-two.json");
  const outputManifestPath = join(root, "manifest.json");
  const outputReportPath = join(root, "report.json");
  databaseBuilder(databasePath);
  writeJson(modelPath, modelArtifact());
  writeJson(configurationPath, configuration());
  writeJson(quarantineOnePath, {
    schemaVersion: 1,
    cases: quarantined.map((tokenAddress, index) => ({ caseId: `q-${index}`, tokenAddress })),
  });
  writeJson(quarantineTwoPath, { schemaVersion: 1, cases: [] });
  return {
    root,
    databasePath,
    outputManifestPath,
    input: {
      activityDatabasePath: databasePath,
      modelPath,
      configurationPath,
      quarantineManifestPaths: [quarantineOnePath, quarantineTwoPath],
      outputManifestPath,
      outputReportPath,
      generatedAt: 999,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function buildLateControlDatabase(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE swaps (
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL,
      pool_created_block INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_recipient TEXT NOT NULL,
      side TEXT NOT NULL
    );
    CREATE INDEX swaps_block_tx_idx ON swaps(block_number, transaction_hash);
  `);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let sequence = 0;
  const add = (pool: string, token: string, block: number, recipient: string, side: "buy" | "sell") => {
    sequence += 1;
    insert.run(pool, token, "v3", REPEAT_CONFIRMATION_FIRST_BLOCK - 1_000, block, sequence, sequence,
      `0x${sequence.toString(16).padStart(64, "0")}`, recipient, side);
  };
  for (let index = 0; index < 9; index += 1) {
    add(address(101), address(1), REPEAT_CONFIRMATION_FIRST_BLOCK - 100 + index, address(200 + index), "buy");
  }
  for (const offset of [-2, 8, 18, 28, 38, 48]) {
    add(address(101), address(1), REPEAT_CONFIRMATION_FIRST_BLOCK + offset, address(400 + offset), "buy");
  }
  add(address(102), address(2), REPEAT_CONFIRMATION_FIRST_BLOCK + 45, address(500), "sell");
  database.close();
}

function buildDatabase(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE swaps (
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amm_version TEXT NOT NULL,
      pool_created_block INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      transaction_index INTEGER NOT NULL,
      log_index INTEGER NOT NULL,
      transaction_hash TEXT NOT NULL,
      event_recipient TEXT NOT NULL,
      side TEXT NOT NULL
    );
    CREATE INDEX swaps_block_tx_idx ON swaps(block_number, transaction_hash);
  `);
  const insert = database.prepare("INSERT INTO swaps VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let sequence = 0;
  const add = (
    pool: string,
    token: string,
    block: number,
    recipient: string,
    side: "buy" | "sell" | "ambiguous",
  ) => {
    const hash = `0x${(++sequence).toString(16).padStart(64, "0")}`;
    insert.run(pool, token, "v3", REPEAT_CONFIRMATION_FIRST_BLOCK - 1_000,
      block, sequence, sequence, hash, recipient, side);
  };
  const selectedPool = address(101);
  const controlPool = address(102);
  for (let index = 0; index < 9; index += 1) {
    add(selectedPool, address(1), REPEAT_CONFIRMATION_FIRST_BLOCK - 100 + index, address(200 + index), "buy");
    add(controlPool, address(2), REPEAT_CONFIRMATION_FIRST_BLOCK - 100 + index, address(300 + index),
      index < 4 ? "buy" : "sell");
  }
  for (const offset of [-2, 8, 18, 28, 38]) {
    add(selectedPool, address(1), REPEAT_CONFIRMATION_FIRST_BLOCK + offset, address(400 + offset), "buy");
    add(controlPool, address(2), REPEAT_CONFIRMATION_FIRST_BLOCK + offset, address(500 + offset), "sell");
  }
  add(controlPool, address(2), REPEAT_CONFIRMATION_FIRST_BLOCK - 50, address(998), "ambiguous");
  add(selectedPool, address(1), REPEAT_CONFIRMATION_FIRST_BLOCK + 40, address(999), "sell");
  database.close();
}

function modelArtifact() {
  return {
    schemaVersion: 1,
    modelKind: "event_balanced_linear_conditional_choice_softmax",
    model: {
      features: [
        "logPoolAgeBlocks",
        "logPriorSwaps",
        "buyShare",
        "logRecencyBlocks",
        "logDistinctPriorRecipients",
      ],
      means: {
        logPoolAgeBlocks: 0,
        logPriorSwaps: 0,
        buyShare: 0,
        logRecencyBlocks: 0,
        logDistinctPriorRecipients: 0,
      },
      scales: {
        logPoolAgeBlocks: 1,
        logPriorSwaps: 1,
        buyShare: 1,
        logRecencyBlocks: 1,
        logDistinctPriorRecipients: 1,
      },
      coefficients: {
        logPoolAgeBlocks: 0,
        logPriorSwaps: 0,
        buyShare: 10,
        logRecencyBlocks: -1,
        logDistinctPriorRecipients: 0,
      },
      intercept: 0,
    },
  };
}

function configuration() {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    status: "frozen_before_repeat_confirmation_cohort_materialization_or_exact_replay",
    researchOnly: true,
    promotionEligible: false,
    developmentPeriod: {
      firstObservationBlock: 6_790_902,
      lastObservationBlock: 7_007_392,
    },
    signal: {
      observationCadenceBlocks: 10,
      trailingFeatureWindowBlocks: 600,
      confirmationWindowBlocks: 50,
      requiredConfirmations: 5,
    },
    executionReplay: { fixedQuoteNotionalRaw: REPEAT_CONFIRMATION_AMOUNT_IN_RAW },
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function address(value: number) {
  return getAddress(`0x${value.toString(16).padStart(40, "0")}`);
}
