import assert from "node:assert/strict";
import test from "node:test";
import { classifyEntity } from "../src/research/profile-searcher-entities.js";

test("requires recurrence, historical EOA code, and sampled origin agreement", () => {
  assert.equal(classifyEntity({
    code: "0x", resolvedTransactionCount: 20, sampledTransactionCount: 20,
    sameOriginShareBps: 10_000, uniqueOriginCount: 1, distinctPools: 20,
  }), "recurrent_direct_eoa_candidate");
  assert.equal(classifyEntity({
    code: "0x1234", resolvedTransactionCount: 20, sampledTransactionCount: 20,
    sameOriginShareBps: 0, uniqueOriginCount: 20, distinctPools: 20,
  }), "contract_recipient");
  assert.equal(classifyEntity({
    code: "0x", resolvedTransactionCount: 19, sampledTransactionCount: 20,
    sameOriginShareBps: 10_000, uniqueOriginCount: 1, distinctPools: 20,
  }), "unresolved");
  assert.equal(classifyEntity({
    code: "0x", resolvedTransactionCount: 20, sampledTransactionCount: 20,
    sameOriginShareBps: 5_000, uniqueOriginCount: 2, distinctPools: 20,
  }), "delegated_or_shared_recipient");
});
