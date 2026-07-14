import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters } from "viem";
import type { AmmLogEvent } from "../src/engine/index.js";
import { decodeAmmEvent } from "../src/history/decode.js";

function event(input: Partial<AmmLogEvent["payload"]> & Pick<AmmLogEvent["payload"], "ammVersion" | "eventName" | "data">): AmmLogEvent {
  return {
    type: "amm.log", sequence: 1, observedAt: 1_000,
    payload: {
      chainId: 4663, poolAddress: "0x0000000000000000000000000000000000000011",
      blockNumber: 10, transactionIndex: 1, logIndex: 2,
      transactionHash: `0x${"aa".repeat(32)}`, topics: [], ...input,
    },
  };
}

test("decodes V2 sync reserves without precision loss", () => {
  const decoded = decodeAmmEvent(event({
    ammVersion: "v2", eventName: "sync",
    data: encodeAbiParameters([{ type: "uint112" }, { type: "uint112" }], [12345678901234567890n, 42n]),
  }));
  assert.equal(decoded.eventName, "sync");
  if (decoded.ammVersion !== "v2" || decoded.eventName !== "sync") assert.fail("wrong variant");
  assert.equal(decoded.reserve0, "12345678901234567890");
  assert.equal(decoded.reserve1, "42");
});

test("decodes signed V3 swap state", () => {
  const decoded = decodeAmmEvent(event({
    ammVersion: "v3", eventName: "swap",
    data: encodeAbiParameters(
      [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }],
      [-10n, 20n, 2n ** 96n, 99n, -123],
    ),
  }));
  if (decoded.ammVersion !== "v3" || decoded.eventName !== "swap") assert.fail("wrong variant");
  assert.equal(decoded.amount0, "-10");
  assert.equal(decoded.sqrtPriceX96, (2n ** 96n).toString());
  assert.equal(decoded.tick, -123);
});
