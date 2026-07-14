import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "./config.js";
import { ResearchDb } from "./db.js";
import {
  BoundedAsyncQueue,
  EventEngine,
  type InternalEvent,
} from "./engine/index.js";
import { createCollectorMetrics } from "./observability/index.js";
import { collectOnce } from "./scanner/collect.js";
import {
  ShadowObserverStrategy,
  validateFrozenCollectorCompatibility,
} from "./strategies/shadow-observer.js";
import { verifyConfirmatoryFreeze } from "./research/confirmatory-freeze.js";

const mode = process.argv[2] ?? "once";
if (mode !== "once" && mode !== "watch") {
  throw new Error("Usage: node dist/src/cli.js [once|watch]");
}

const config = loadConfig();
const db = new ResearchDb(config.dbPath);
const metrics = createCollectorMetrics();
const frozenShadow = config.shadowFreezePath === null
  ? null
  : await verifyConfirmatoryFreeze(config.shadowFreezePath);
if (frozenShadow !== null) {
  validateFrozenCollectorCompatibility(frozenShadow.protocol.policy, config);
}
const engine = new EventEngine([
  new ShadowObserverStrategy(frozenShadow === null ? null : {
    protocolSha256: frozenShadow.protocolSha256,
    testWindow: frozenShadow.protocol.testWindow,
    policy: frozenShadow.protocol.policy,
  }),
]);
let stopping = false;
let eventSequence = 0;

function stop(): void {
  stopping = true;
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const queue = new BoundedAsyncQueue<InternalEvent>(512, "backpressure");
const engineRun = engine.run(queue, {
  mode: "live",
  onAction: (action) => db.insertEngineAction(action),
});

function writeMetrics(): void {
  mkdirSync(dirname(config.metricsPath), { recursive: true });
  const temporaryPath = `${config.metricsPath}.tmp`;
  writeFileSync(temporaryPath, metrics.registry.toPrometheus(), "utf8");
  renameSync(temporaryPath, config.metricsPath);
}

try {
  do {
    const summary = await collectOnce({
      config,
      db,
      metrics,
      events: {
        nextSequence: () => ++eventSequence,
        publish: async (event) => {
          const accepted = await queue.enqueue(event);
          if (!accepted) {
            metrics.queueDrops.inc({ queue: "live_events", reason: "closed" });
          }
        },
      },
    });
    writeMetrics();
    console.log(
      JSON.stringify(
        { ...summary, eventQueue: queue.stats() },
        null,
        2,
      ),
    );
    if (mode === "once" || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
  } while (!stopping);
} finally {
  queue.close();
  await engineRun;
  db.close();
}
