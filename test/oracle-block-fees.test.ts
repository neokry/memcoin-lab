import assert from "node:assert/strict";
import test from "node:test";
import { parseBlockFee } from "../src/oracle/index-block-fees.js";

test("parses exact EIP-1559 block fees without floating point", () => {
  assert.deepEqual(parseBlockFee({ number: "0x64", baseFeePerGas: "0x5f5e100" }, 100), {
    blockNumber: 100,
    baseFeePerGasWei: "100000000",
  });
  assert.throws(() => parseBlockFee({ number: "0x65", baseFeePerGas: "0x1" }, 100), /wrong block/u);
  assert.throws(() => parseBlockFee({ number: "0x64" }, 100), /no EIP-1559/u);
});
