import assert from "node:assert/strict";
import test from "node:test";
import { RpcClient, type RpcObserver } from "../src/sources/rpc.js";

function jsonResponse(payload: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function observerCounts(): { observer: RpcObserver; calls: () => number; failures: () => number } {
  let calls = 0;
  let failures = 0;
  return {
    observer: {
      onCall: () => { calls += 1; },
      onFailure: () => { failures += 1; },
    },
    calls: () => calls,
    failures: () => failures,
  };
}

test("retries an HTTP 429 while counting one logical RPC call", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) return new Response(null, { status: 429, headers: { "retry-after": "0" } });
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: "0x2a" });
  };
  const counts = observerCounts();
  const client = new RpcClient("http://rpc.invalid", counts.observer, { baseDelayMs: 0 });

  assert.equal(await client.request("eth_blockNumber", []), "0x2a");
  assert.equal(attempts, 2);
  assert.equal(counts.calls(), 1);
  assert.equal(counts.failures(), 0);
});

test("bounds HTTP 500 retries and reports one final logical failure", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(null, { status: 500, statusText: "upstream unavailable" });
  };
  const counts = observerCounts();
  const client = new RpcClient("http://rpc.invalid", counts.observer, {
    maxAttempts: 3,
    baseDelayMs: 0,
  });

  await assert.rejects(client.request("eth_blockNumber", []), /RPC HTTP 500/);
  assert.equal(attempts, 3);
  assert.equal(counts.calls(), 1);
  assert.equal(counts.failures(), 1);
});

test("does not retry deterministic JSON-RPC application errors", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return jsonResponse({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "invalid params" },
    });
  };
  const counts = observerCounts();
  const client = new RpcClient("http://rpc.invalid", counts.observer, { baseDelayMs: 0 });

  await assert.rejects(client.request("eth_getLogs", []), /invalid params/);
  assert.equal(attempts, 1);
  assert.equal(counts.calls(), 1);
  assert.equal(counts.failures(), 1);
});

test("retries batches and restores results to request order", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) return new Response(null, { status: 503 });
    return jsonResponse([
      { jsonrpc: "2.0", id: 2, result: "second" },
      { jsonrpc: "2.0", id: 1, result: "first" },
    ]);
  };
  const counts = observerCounts();
  const client = new RpcClient("http://rpc.invalid", counts.observer, { baseDelayMs: 0 });

  assert.deepEqual(await client.batchRequest("eth_call", [["first"], ["second"]]), ["first", "second"]);
  assert.equal(attempts, 2);
  assert.equal(counts.calls(), 2);
  assert.equal(counts.failures(), 0);
});
