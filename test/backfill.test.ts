import assert from "node:assert/strict";
import test from "node:test";
import type { PoolRecord } from "../src/types.js";
import { lifecycleBatches } from "../src/history/backfill.js";

function pool(index: number, version: "v2" | "v3", createdBlock: number | null): PoolRecord {
  return {
    address: `0x${index.toString(16).padStart(40, "0")}`,
    factoryAddress: "0x0000000000000000000000000000000000000001",
    ammVersion: version,
    token0: "0x0000000000000000000000000000000000000002",
    token1: "0x0000000000000000000000000000000000000003",
    feeBps: version === "v2" ? 30 : 100,
    createdBlock,
    createdTxHash: null,
    source: "factory_log",
  };
}

test("groups lifecycle pools by version, creation order, and bounded address batches", () => {
  const pools = [
    ...Array.from({ length: 41 }, (_, index) => pool(index + 10, "v3", 1_000 - index)),
    pool(100, "v2", 10),
    pool(101, "v3", null),
  ];
  const groups = lifecycleBatches(pools, "v3");
  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.length, 40);
  assert.equal(groups[1]?.length, 1);
  assert.equal(groups[0]?.[0]?.createdBlock, 960);
  assert.ok(groups.flat().every((value) => value.ammVersion === "v3" && value.createdBlock !== null));
});
