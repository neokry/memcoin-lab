import assert from "node:assert/strict";
import test from "node:test";
import { FACTORIES } from "../src/constants.js";
import {
  FACTORY_TOPICS,
  buildCryoLogArgs,
  decodeCryoFactoryRows,
  parseCryoLogRows,
} from "../src/history/cryo.js";

const TOKEN0 = "0x0000000000000000000000000000000000000011";
const TOKEN1 = "0x0000000000000000000000000000000000000022";
const POOL = "0x0000000000000000000000000000000000000033";

function word(value: string): string {
  return value.toLowerCase().replace(/^0x/u, "").padStart(64, "0");
}

test("validates Cryo rows and decodes a V2 factory event", () => {
  const rows = parseCryoLogRows([{
    block_number: 123,
    transaction_index: 4,
    log_index: 5,
    transaction_hash: `0x${"aa".repeat(32)}`,
    address: FACTORIES.v2,
    topic0: FACTORY_TOPICS.v2,
    topic1: `0x${word(TOKEN0)}`,
    topic2: `0x${word(TOKEN1)}`,
    topic3: null,
    data: `0x${word(POOL)}${word("0x01")}`,
    chain_id: 4663,
  }]);
  const [pool] = decodeCryoFactoryRows(rows, "v2");
  assert.equal(pool?.address.toLowerCase(), POOL);
  assert.equal(pool?.createdBlock, 123);
});

test("rejects data from another chain", () => {
  assert.throws(() => parseCryoLogRows([{
    block_number: 1,
    transaction_index: 0,
    log_index: 0,
    transaction_hash: "0x00",
    address: FACTORIES.v2,
    topic0: FACTORY_TOPICS.v2,
    topic1: null,
    topic2: null,
    topic3: null,
    data: "0x",
    chain_id: 1,
  }]), /Unexpected Cryo chain id/u);
});

test("builds an explicitly bounded and throttled Cryo command", () => {
  const args = buildCryoLogArgs({
    rpcUrl: "https://example.invalid",
    startBlock: 100,
    endBlock: 200,
    addresses: [FACTORIES.v3],
    topics: [FACTORY_TOPICS.v3],
    outputDir: "/tmp/history",
    requestsPerSecond: 2,
    maxConcurrentRequests: 2,
  });
  assert.deepEqual(args.slice(0, 3), ["logs", "--blocks", "100:200"]);
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--no-verbose"));
  assert.equal(args[args.indexOf("--inner-request-size") + 1], "1000");
});
