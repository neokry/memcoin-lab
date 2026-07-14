import { FACTORIES, RESEARCH_REFERENCES } from "../constants.js";
import type { Config } from "../config.js";
import { ResearchDb } from "../db.js";
import type { InternalEvent } from "../engine/events.js";
import type { CollectorMetrics } from "../observability/metrics.js";
import { fetchPairsByAddress } from "../sources/dexscreener.js";
import { RpcClient } from "../sources/rpc.js";
import type { PoolRecord } from "../types.js";
import { discoverFactoryPools } from "./discovery.js";
import { applyCrossPairFilters, normalizePair } from "./normalize.js";
import { readPoolState } from "./pool-state.js";
import { hasPoolLiquidity, scheduleAfterObservation } from "./scheduler.js";

export interface CollectionSummary {
  runId: number;
  observedAt: number;
  latestBlock: number;
  discoveredPools: number;
  trackedPools: number;
  scheduledPools: number;
  marketPairs: number;
  eligiblePairs: number;
  stateSnapshots: number;
  stateErrors: string[];
}

export interface CollectionEventOutput {
  nextSequence(): number;
  publish(event: InternalEvent): void | Promise<void>;
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      const value = values[index];
      if (value !== undefined) results[index] = await mapper(value);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () => worker()),
  );
  return results;
}

function seedReferencePools(db: ResearchDb, observedAt: number): void {
  for (const reference of RESEARCH_REFERENCES) {
    const pool: PoolRecord = {
      address: reference.pool,
      factoryAddress: FACTORIES[reference.version],
      ammVersion: reference.version,
      token0: reference.token0,
      token1: reference.token1,
      feeBps: reference.feeBps,
      createdBlock: null,
      createdTxHash: null,
      source: "research_seed",
    };
    db.upsertPool(pool, observedAt);
  }
}

export async function collectOnce(input: {
  config: Config;
  db: ResearchDb;
  events?: CollectionEventOutput;
  metrics?: CollectorMetrics;
}): Promise<CollectionSummary> {
  const observedAt = Date.now();
  const cycleStartedAt = performance.now();
  const runId = input.db.beginRun(observedAt);
  const rpc = new RpcClient(input.config.publicRpcUrl, {
    onCall: (method) =>
      input.metrics?.rpcCalls.inc({ method, provider: "robinhood_public" }),
    onFailure: (method) =>
      input.metrics?.rpcFailures.inc({ method, provider: "robinhood_public" }),
  });

  try {
    seedReferencePools(input.db, observedAt);
    const discoveryBlock = await rpc.getBlockNumber();
    const latestBlockTimestamp = await rpc.getBlockTimestamp(discoveryBlock);
    const lagSeconds = Math.max(0, (observedAt - latestBlockTimestamp) / 1_000);
    input.metrics?.collectorLagSeconds.set(undefined, lagSeconds);
    input.metrics?.collectorLagDistributionSeconds.observe(undefined, lagSeconds);
    const discovered = await discoverFactoryPools({
      rpc,
      db: input.db,
      config: input.config,
      latestBlock: discoveryBlock,
      observedAt,
    });
    const pools = input.db.listPools();
    const duePools = input.db.listDuePools(observedAt, input.config.maxDuePoolsPerCycle);
    if (input.events) {
      for (const pool of discovered) {
        await input.events.publish({
          type: "pool.discovered",
          sequence: input.events.nextSequence(),
          observedAt,
          payload: pool,
        });
      }
    }

    let marketPairs = 0;
    let eligiblePairs = 0;
    const normalizedRows: Array<{
      rawId: number;
      row: ReturnType<typeof normalizePair>;
    }> = [];
    const dexBatches = await fetchPairsByAddress(
      duePools.map((pool) => pool.address),
    );
    // The signal is not observable until every DEX response has arrived. Sample
    // the decision block afterwards so replay cannot enter before its evidence.
    const decisionBlock = await rpc.getBlockNumber();
    const decisionObservedAt = Date.now();
    for (const batch of dexBatches) {
      const rawId = input.db.insertRaw({
        source: "dexscreener",
        observedAt: decisionObservedAt,
        subjectType: "pair_batch",
        subjectAddress: null,
        blockNumber: decisionBlock,
        payload: batch.payload,
      });
      for (const pair of batch.pairs) {
        normalizedRows.push({
          rawId,
          row: normalizePair(pair, decisionObservedAt, input.config),
        });
      }
    }

    const canonicalTokens = new Map(
      RESEARCH_REFERENCES.map((reference) => [
        reference.symbol.toUpperCase(),
        reference.token,
      ]),
    );
    const filteredRows = applyCrossPairFilters(
      normalizedRows.map(({ row }) => row),
      canonicalTokens,
    );
    const marketByPool = new Map<string, (typeof filteredRows)[number]>();
    for (const [index, normalized] of filteredRows.entries()) {
      const source = normalizedRows[index];
      if (!source) throw new Error("Lost normalized snapshot source mapping");
      input.db.insertMarketSnapshot(source.rawId, normalized);
      await input.events?.publish({
        type: "market.snapshot",
        sequence: input.events.nextSequence(),
        observedAt: decisionObservedAt,
        payload: normalized,
      });
      marketByPool.set(normalized.pairAddress.toLowerCase(), normalized);
      marketPairs++;
      if (normalized.eligible) eligiblePairs++;
    }

    const stateErrors: string[] = [];
    let stateSnapshots = 0;
    const referencePools = new Set(RESEARCH_REFERENCES.map((reference) => reference.pool.toLowerCase()));
    const statePools: PoolRecord[] = [];
    for (const pool of duePools) {
      const market = marketByPool.get(pool.address.toLowerCase()) ?? null;
      if (market === null || market.eligible || referencePools.has(pool.address.toLowerCase())) {
        statePools.push(pool);
        continue;
      }
      input.db.updatePoolSchedule(
        pool.address,
        scheduleAfterObservation(
          input.db.getPoolSchedule(pool.address),
          { observedAt, market, hasOnchainLiquidity: null, successful: true },
          input.config,
        ),
      );
    }

    await mapConcurrent(statePools, input.config.stateRpcConcurrency, async (pool) => {
      const previousSchedule = input.db.getPoolSchedule(pool.address);
      try {
        const result = await readPoolState({
          rpc,
          pool,
          observedAt: decisionObservedAt,
          blockNumber: decisionBlock,
        });
        const rawId = input.db.insertRaw({
          source: "robinhood_rpc",
          observedAt: decisionObservedAt,
          subjectType: `${pool.ammVersion}_pool_state`,
          subjectAddress: pool.address,
          blockNumber: decisionBlock,
          payload: result.payload,
        });
        input.db.insertPoolState(rawId, result.state);
        await input.events?.publish({
          type: "pool.state",
          sequence: input.events.nextSequence(),
          observedAt: decisionObservedAt,
          payload: result.state,
        });
        input.metrics?.stateSnapshots.inc({ amm_version: pool.ammVersion });
        stateSnapshots++;
        input.db.updatePoolSchedule(
          pool.address,
          scheduleAfterObservation(
            previousSchedule,
            {
              observedAt,
              market: marketByPool.get(pool.address.toLowerCase()) ?? null,
              hasOnchainLiquidity: hasPoolLiquidity(result.state),
              successful: true,
            },
            input.config,
          ),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stateErrors.push(`${pool.address}: ${message}`);
        input.metrics?.errors.inc({ code: "pool_state", component: "collector" });
        input.db.updatePoolSchedule(
          pool.address,
          scheduleAfterObservation(
            previousSchedule,
            {
              observedAt,
              market: marketByPool.get(pool.address.toLowerCase()) ?? null,
              hasOnchainLiquidity: null,
              successful: false,
            },
            input.config,
          ),
        );
      } finally {
        await new Promise((resolve) => setTimeout(resolve, input.config.statePoolDelayMs));
      }
    });

    const completedAt = Date.now();
    input.db.completeRun(runId, {
      completedAt,
      latestBlock: decisionBlock,
      discoveredPools: discovered.length,
      marketPairs,
      stateSnapshots,
    });

    input.metrics?.cycles.inc({ outcome: "complete" });
    input.metrics?.cycleDurationSeconds.observe(
      undefined,
      (performance.now() - cycleStartedAt) / 1_000,
    );
    input.metrics?.marketSnapshots.inc({ source: "dexscreener" }, marketPairs);
    const tierCounts = input.db.countPoolsByTier();
    for (const [tier, count] of Object.entries(tierCounts)) {
      input.metrics?.poolsByTier.set({ tier }, count);
    }

    await input.events?.publish({
      type: "scan.completed",
      sequence: input.events.nextSequence(),
      observedAt: completedAt,
      payload: {
        runId: String(runId),
        startedAt: observedAt,
        completedAt,
        discoveredPools: discovered.length,
        marketSnapshots: marketPairs,
        poolStateSnapshots: stateSnapshots,
        errors: stateErrors.length,
      },
    });

    return {
      runId,
      observedAt,
      latestBlock: decisionBlock,
      discoveredPools: discovered.length,
      trackedPools: pools.length,
      scheduledPools: duePools.length,
      marketPairs,
      eligiblePairs,
      stateSnapshots,
      stateErrors,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.db.failRun(runId, Date.now(), message);
    input.metrics?.cycles.inc({ outcome: "failed" });
    input.metrics?.errors.inc({ code: "cycle_failed", component: "collector" });
    input.metrics?.cycleDurationSeconds.observe(
      undefined,
      (performance.now() - cycleStartedAt) / 1_000,
    );
    throw error;
  }
}
