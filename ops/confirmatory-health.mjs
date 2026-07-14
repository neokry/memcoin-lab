import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyConfirmatoryFreeze } from "../dist/src/research/confirmatory-freeze.js";

const ROOT = "/home/openclaw/Code/memecoin-lab";
const FREEZE_PATH = resolve(ROOT, "confirmatory-freeze-v1.json");
const DATABASE_PATH = resolve(ROOT, "data/memecoin-lab.sqlite");
const OUTPUT_PATH = resolve(ROOT, "data/confirmatory-health.json");
const EXPECTED_PROTOCOL_SHA256 = "195e33a4448be4c760bbffa1532e66dc1c6e55f078c83938f5d3be38a204cdbc";
const MAXIMUM_SCAN_GAP_MS = 10 * 60 * 1_000;

const freeze = await verifyConfirmatoryFreeze(FREEZE_PATH);
if (freeze.protocolSha256 !== EXPECTED_PROTOCOL_SHA256) {
  throw new Error(`Unexpected confirmatory protocol hash ${freeze.protocolSha256}`);
}

const now = Date.now();
const database = new DatabaseSync(DATABASE_PATH, { readOnly: true });
let report;
try {
  const latestScan = database.prepare(`
    SELECT id, started_at, completed_at, status, latest_block, discovered_pools,
           market_pairs, state_snapshots, error
    FROM scan_runs
    ORDER BY id DESC
    LIMIT 1
  `).get();
  const latestCompletedScan = database.prepare(`
    SELECT id, started_at, completed_at, status, latest_block, discovered_pools,
           market_pairs, state_snapshots, error
    FROM scan_runs
    WHERE status = 'complete' AND completed_at IS NOT NULL
    ORDER BY id DESC
    LIMIT 1
  `).get();
  if (latestScan === undefined || latestCompletedScan === undefined) {
    throw new Error("No completed collection run is available");
  }

  const candidates = database.prepare(`
    SELECT token_address, pair_address, candidate_key, first_observed_at,
           first_observed_block, snapshot_json
    FROM shadow_candidates
    WHERE protocol_hash = ?
    ORDER BY first_observed_block, first_observed_at, pair_address,
             token_address, candidate_key
  `).all(EXPECTED_PROTOCOL_SHA256);
  const protocolCounts = database.prepare(`
    SELECT protocol_hash, COUNT(*) AS candidate_count
    FROM shadow_candidates
    WHERE first_observed_at >= ? AND first_observed_at < ?
    GROUP BY protocol_hash
    ORDER BY protocol_hash
  `).all(freeze.protocol.testWindow.start, freeze.protocol.testWindow.end);
  const failedScans = database.prepare(`
    SELECT COUNT(*) AS count
    FROM scan_runs
    WHERE started_at >= ? AND status = 'failed'
  `).get(freeze.protocol.testWindow.start).count;

  const violations = [];
  const scanGapMs = now - latestCompletedScan.completed_at;
  if (scanGapMs > MAXIMUM_SCAN_GAP_MS) violations.push(`latest completed scan is ${scanGapMs} ms old`);
  const marketEvidence = database.prepare(`
    SELECT m.observed_at, r.observed_at AS raw_observed_at,
           r.block_number AS raw_block_number
    FROM market_snapshots m
    JOIN raw_snapshots r ON r.id = m.raw_snapshot_id
    WHERE m.pair_address = ? AND m.observed_at = ?
    ORDER BY m.id DESC
    LIMIT 1
  `);
  const stateEvidence = database.prepare(`
    SELECT p.observed_at, p.block_number, r.observed_at AS raw_observed_at,
           r.block_number AS raw_block_number
    FROM pool_state_snapshots p
    JOIN raw_snapshots r ON r.id = p.raw_snapshot_id
    WHERE p.pair_address = ? AND p.observed_at = ? AND p.block_number = ?
    ORDER BY p.id DESC
    LIMIT 1
  `);
  for (const row of candidates) {
    if (row.first_observed_at < freeze.protocol.testWindow.start || row.first_observed_at >= freeze.protocol.testWindow.end) {
      violations.push(`${row.candidate_key}: observation is outside the frozen test window`);
    }
    const expectedKey = [
      "shadow:v1",
      row.token_address.toLowerCase(),
      row.pair_address.toLowerCase(),
      row.first_observed_block,
      row.first_observed_at,
    ].join(":");
    if (row.candidate_key !== expectedKey) violations.push(`${row.candidate_key}: candidate identity is inconsistent`);
    let snapshot;
    try {
      snapshot = JSON.parse(row.snapshot_json);
    } catch {
      violations.push(`${row.candidate_key}: snapshot JSON is invalid`);
      continue;
    }
    if (snapshot.observedAt !== row.first_observed_at || snapshot.blockNumber !== row.first_observed_block) {
      violations.push(`${row.candidate_key}: snapshot decision identity is inconsistent`);
    }
    if (snapshot.policyId !== freeze.protocol.policyId || snapshot.eligible !== true) {
      violations.push(`${row.candidate_key}: snapshot does not bind the frozen eligible policy`);
    }
    if (snapshot.quoteAddress?.toLowerCase() !== freeze.protocol.policy.requiredQuoteAddress.toLowerCase()) {
      violations.push(`${row.candidate_key}: snapshot quote token violates the frozen policy`);
    }
    const activity = snapshot.buysM5 + snapshot.sellsM5;
    if (!Number.isSafeInteger(activity) || activity < freeze.protocol.policy.minimumActivityCount) {
      violations.push(`${row.candidate_key}: snapshot activity violates the frozen policy`);
    }
    if (typeof snapshot.liquidityUsd !== "number" || snapshot.liquidityUsd < freeze.protocol.policy.minimumLiquidityUsd) {
      violations.push(`${row.candidate_key}: snapshot liquidity violates the frozen policy`);
    }
    if (typeof snapshot.fdvLiquidityRatio !== "number" ||
        snapshot.fdvLiquidityRatio > freeze.protocol.policy.maximumFdvLiquidityRatio) {
      violations.push(`${row.candidate_key}: snapshot FDV/liquidity violates the frozen policy`);
    }
    const market = marketEvidence.get(row.pair_address, row.first_observed_at);
    if (market === undefined || market.observed_at !== row.first_observed_at ||
        market.raw_observed_at !== row.first_observed_at || market.raw_block_number !== row.first_observed_block) {
      violations.push(`${row.candidate_key}: exact market/raw evidence join is missing or inconsistent`);
    }
    const state = stateEvidence.get(row.pair_address, row.first_observed_at, row.first_observed_block);
    if (state === undefined || state.observed_at !== row.first_observed_at ||
        state.raw_observed_at !== row.first_observed_at || state.raw_block_number !== row.first_observed_block) {
      violations.push(`${row.candidate_key}: exact pool-state/raw evidence join is missing or inconsistent`);
    }
  }
  for (const row of protocolCounts) {
    if (row.protocol_hash !== EXPECTED_PROTOCOL_SHA256) {
      violations.push(`unexpected protocol ${row.protocol_hash} recorded inside the frozen test window`);
    }
  }

  const disk = statfsSync(resolve(ROOT, "data"), { bigint: true });
  const freeDiskBytes = disk.bavail * disk.bsize;
  if (freeDiskBytes < 5_000_000_000n) violations.push(`free disk is below 5 GB: ${freeDiskBytes}`);
  const phase = now < freeze.protocol.testWindow.start
    ? "pre_window"
    : now < freeze.protocol.testWindow.end
      ? "collecting"
      : now < freeze.protocol.testWindow.end + freeze.protocol.horizonMs + freeze.protocol.maxExitSchedulingDelayMs
        ? "outcome_embargo"
        : "ready_for_evidence";

  report = {
    schemaVersion: 1,
    generatedAt: now,
    status: violations.length === 0 ? "healthy" : "unhealthy",
    phase,
    protocolSha256: freeze.protocolSha256,
    testWindow: freeze.protocol.testWindow,
    candidateCount: candidates.length,
    firstCandidateAt: candidates[0]?.first_observed_at ?? null,
    lastCandidateAt: candidates.at(-1)?.first_observed_at ?? null,
    latestScan,
    latestCompletedScan,
    scanGapMs,
    failedScansDuringWindow: failedScans,
    protocolCounts,
    freeDiskBytes: freeDiskBytes.toString(),
    violations,
  };
} finally {
  database.close();
}

mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
const temporaryPath = resolve(dirname(OUTPUT_PATH), `.${randomUUID()}.confirmatory-health.tmp`);
writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
renameSync(temporaryPath, OUTPUT_PATH);
process.stdout.write(`${JSON.stringify(report)}\n`);
if (report.status !== "healthy") process.exitCode = 1;
