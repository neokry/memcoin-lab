# Directional read-only soak operations — 2026-07-14

## Scope

This service observes only. It calls `eth_blockNumber`, `eth_getBlockByNumber`, and `eth_getLogs` against two different RPC endpoints. A runtime guard rejects every other RPC method. It has no signer, key loader, calldata builder, transaction submission, router invocation, or funded-wallet dependency.

The endpoints are not queried as a synchronous voting pair. Independent,
persisted primary and secondary cursors continuously tail canonical V2/V3
factory and Swap logs. The primary feed drives the same fixed
600-block/2,400-block regime computation used by the validated strategy as soon
as it is caught up. The secondary feed computes per-block canonical-log
digests, while a separate witness loop compares those already-collected digests
and a common canonical block hash. This keeps secondary RPC latency off the
primary collection and detection path.

The measured endpoint assignment is Alchemy PAYG as primary and Robinhood's
public RPC as the secondary witness. Endpoint roles may be benchmarked again,
but changing them does not change the canonical signal rule.

Both endpoints retain independent decoded event tapes as hot standbys. The
evaluator prefers Alchemy while it is healthy and sufficiently current, and
uses the Robinhood tape when the primary reports an error, has not completed a
poll for 30 seconds, or is more than 100 processed blocks behind the ready
secondary. If Robinhood merely crosses the next epoch a few blocks first, the
evaluator waits for the healthy primary instead of flapping sources. The persisted
decision cursor is drained in exact 100-block increments after any delay, so
recovery cannot jump directly to the newest epoch. Recovered late candidates
remain audit observations and are never treated as executable. A candidate
becomes reconciled only after the other RPC subsequently witnesses the
necessary logs and canonical block hash.

Epochs remain on the original 100-block schedule. Candidate telemetry applies
the frozen broad thresholds, V3 veto, 500-block spacing, and within-soak token
reuse ban. Each detection starts as `pending_cross_rpc_witness` and records its
active-source detection time. Agreement records a separate witness time and latency.
If the witness is more than three seconds late, the hypothetical action is
suppressed rather than waiting indefinitely. A log or block-hash disagreement
halts witness finalization and is persisted for audit; no transaction is ever
constructed or submitted.

The startup history is intentionally fail-closed: only pools created within the 9,000-block bootstrap range are eligible. This avoids falsely labeling an old active pool as a fresh launch, but can miss an old dormant pool whose first-ever swap is recent. That is an observer-coverage limitation, not a profitability result.

## Service and state

- Unit: `memecoin-lab-directional-soak.service`
- Working directory: `/mnt/t7/Code/robinhood-memecoin-lab`
- Restart checkpoint: `data/research/directional-soak-v1/state.json`
- Telemetry audit: `data/research/directional-soak-v1/state.sqlite`
- Pool identity seed: `data/history/full/pools.json`

The SQLite audit uses WAL mode and records the retained legacy telemetry at
migration plus every subsequent epoch, candidate, suppression, and source
transition. The in-memory telemetry views are bounded
to the latest 100 rows, while the JSON restart checkpoint retains only ten full
epochs plus recent reconciliation records. Cursor and hot calculation state are
minified and checkpointed in five-second batches. On restart, SQLite restores
the latest decision state and recent audit views before polling resumes; any
few-block cursor overlap is safely deduplicated.

Useful read-only checks:

```bash
ssh rpi 'systemctl --user status memecoin-lab-directional-soak.service --no-pager'
ssh rpi 'journalctl --user -u memecoin-lab-directional-soak.service -n 100 --no-pager'
ssh rpi 'cd /mnt/t7/Code/robinhood-memecoin-lab && jq "{status,startedAt,updatedAt,bootstrapBlock,activeSource,telemetryCounts,primary:{cursor:.sources.primary.cursorBlock,head:.sources.primary.observedHead,safeHead:.sources.primary.safeHead,lastError:.sources.primary.lastError},secondary:{cursor:.sources.secondary.cursorBlock,head:.sources.secondary.observedHead,safeHead:.sources.secondary.safeHead,lastError:.sources.secondary.lastError},lastLogAgreedBlock,lastAgreedHead,rpcCalls,rpcFailures,pendingCandidates:([.candidates[]|select(.status==\"pending_cross_rpc_witness\")]|length)}" data/research/directional-soak-v1/state.json'
```

## Completion and interpretation

The original 48-to-72-hour and 50-detection targets are no longer blocking
gates. The observer proved fixed-schedule continuity, automatic catch-up,
failover and recovery, cross-RPC reconciliation, and fail-closed witness
timeouts during an unattended run. Continued runtime is background operational
evidence only. Primary detection lag, secondary witness lag, RPC agreement,
catch-up behavior, restart continuity, and candidate reconciliation remain
infrastructure/fill-path evidence, not profitability evidence. No observed
token price outcome from this service may be turned into a profitability claim
without a separately frozen prospective evaluation protocol.

Six historical epochs skipped before the hot-standby recovery repair remain a
known completeness failure in the earlier soak interval. They are not silently
reconstructed from pruned data. Completeness claims for the repaired observer
must use only the post-repair interval.
