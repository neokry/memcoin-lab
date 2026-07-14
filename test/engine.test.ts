import assert from "node:assert/strict";
import test from "node:test";
import type { Address } from "viem";
import {
  BoundedAsyncQueue,
  EventEngine,
  assertPaperSafeAction,
  type Action,
  type InternalEvent,
  type Strategy,
} from "../src/engine/index.js";

const PAIR = "0x1111111111111111111111111111111111111111" as Address;

function scanEvent(sequence: number): InternalEvent {
  return {
    type: "scan.completed",
    sequence,
    observedAt: 1_000 + sequence,
    payload: {
      runId: `run-${sequence}`,
      startedAt: 900,
      completedAt: 1_000,
      discoveredPools: 1,
      marketSnapshots: 2,
      poolStateSnapshots: 3,
      errors: 0,
    },
  };
}

test("drop-newest queue accounts for overflow and preserves order", async () => {
  const queue = new BoundedAsyncQueue<number>(2, "drop-newest");
  assert.equal(await queue.enqueue(1), true);
  assert.equal(await queue.enqueue(2), true);
  assert.equal(await queue.enqueue(3), false);
  queue.close();

  const values: number[] = [];
  for await (const value of queue) values.push(value);

  assert.deepEqual(values, [1, 2]);
  assert.deepEqual(queue.stats(), {
    capacity: 2,
    size: 0,
    enqueued: 2,
    dequeued: 2,
    overflowed: 1,
    blockedEnqueues: 0,
    closed: true,
  });
});

test("backpressure blocks an enqueue until capacity is available", async () => {
  const queue = new BoundedAsyncQueue<number>(1);
  await queue.enqueue(1);
  let settled = false;
  const pending = queue.enqueue(2).then((accepted) => {
    settled = true;
    return accepted;
  });
  await Promise.resolve();
  assert.equal(settled, false);

  const iterator = queue[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: 1, done: false });
  assert.equal(await pending, true);
  assert.deepEqual(await iterator.next(), { value: 2, done: false });
  queue.close();

  assert.equal(queue.stats().overflowed, 1);
  assert.equal(queue.stats().blockedEnqueues, 1);
});

test("engine syncs once and dispatches deterministically in strategy order", async () => {
  const calls: string[] = [];
  const actions: Action[] = [];
  const makeStrategy = (name: string): Strategy => ({
    name,
    syncState: ({ mode }) => {
      calls.push(`sync:${name}:${mode}`);
    },
    processEvent: (event) => {
      calls.push(`event:${name}:${event.sequence}`);
      return [{
        type: "record",
        strategy: name,
        eventSequence: event.sequence,
        createdAt: event.observedAt,
        payload: { key: `${name}:${event.sequence}`, value: PAIR },
      }];
    },
  });

  const engine = new EventEngine([makeStrategy("alpha"), makeStrategy("beta")]);
  const result = await engine.run([scanEvent(1), scanEvent(2)], {
    mode: "replay",
    onAction: (action) => {
      actions.push(action);
    },
  });

  assert.deepEqual(calls, [
    "sync:alpha:replay",
    "sync:beta:replay",
    "event:alpha:1",
    "event:beta:1",
    "event:alpha:2",
    "event:beta:2",
  ]);
  assert.deepEqual(result, { eventsProcessed: 2, actionsProduced: 4 });
  assert.deepEqual(actions.map((action) => action.strategy), [
    "alpha", "beta", "alpha", "beta",
  ]);
});

test("paper action validation rejects callbacks and signing capabilities", () => {
  const unsafe = {
    type: "record",
    strategy: "unsafe",
    eventSequence: 1,
    createdAt: 1,
    payload: { key: "x", value: "x", signer: () => "signed" },
  } as unknown as Action;

  assert.throws(() => assertPaperSafeAction(unsafe), /forbidden capability|non-serializable/);
});

test("engine rejects non-monotonic replay streams", async () => {
  const engine = new EventEngine([]);
  await assert.rejects(
    engine.run([scanEvent(2), scanEvent(1)], { mode: "replay" }),
    /increase monotonically/,
  );
});
