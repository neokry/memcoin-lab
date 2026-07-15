# Pre-Chain Validation Plan

Research date: 2026-07-14

## Purpose

This plan freezes the remaining offline checks required before a read-only live
canonical-Swap observer soak may start. It does not authorize a funded wallet,
production signer, order construction, or transaction broadcasting.

The machine-readable protocol is
`config/directional-prechain-offline-validation-v1.json`. The consumed 43-case
held-out interval remains a post-hoc robustness surface. No result produced by
this plan may be used to tune the leader gate, ranking, V3 veto, spacing, or
`b + 150` exit and then be represented as held-out evidence.

The baseline two-times-gas arithmetic sensitivity was discussed before this
freeze. No exact delayed-entry, exact small-notional, adversarial fault-injection,
or historical streaming-replay result was read before the protocol freeze.

## Offline Gates

### Latency

Replay the 43 held-out signals at entry delays of 5, 10, 25, and 50 blocks.
Every exit remains fixed at the original decision block plus 150. Delays through
25 blocks are promotion-critical; 50 blocks is diagnostic.

At every promotion-critical delay, at least 41 signals must resolve, fixed-$25
and exact-WETH return must remain positive, at least two chronological terciles
must remain positive, and 20-notional maximum drawdown must not exceed 20%.
The 10-block case must also remain positive after removing its five best trades.

### Small notionals and gas

Replay exact $2, $3, and $5 entries at the original decision and exit blocks.
Report one-, two-, and five-times historical base-fee gas under cold approvals
and under a preapproved-WETH sensitivity. Every notional must remain positive at
two-times gas under cold approvals. The $5 case must remain positive at
five-times gas. Other combinations are diagnostics.

### Adversarial Anvil behavior

Exercise every scenario named by the protocol using isolated Anvil state and
ephemeral, unfunded test identities only. A passing scenario must either halt
before an unsafe action or follow only an explicitly safe recovery transition.
The state and reason must survive process restart.

### Historical streaming replay

Feed canonical Swap events through the observer incrementally. Ordered replay
must reproduce authoritative fixed epochs exactly. Delays, duplicates,
out-of-order delivery, gaps, removed logs, RPC disagreement, stale heads, and
restart must never emit an unreconciled candidate. After reconciliation, the
observer must converge exactly without missing or duplicating an epoch.

## Terminal Decision

Any promotion-critical failure ends pre-chain progression. Record the failure,
do not start the soak, and do not rescue the strategy by tuning on the consumed
held-out interval.

Only a complete offline pass permits a strictly read-only, two-RPC canonical
Swap observer soak. The soak runs for at least 48 hours, targets 72 hours, and
continues until at least 50 detected signals are available for candidate
reconciliation. Starting the soak validates only that the observer is operating;
it does not establish profitability or authorize execution.

## Recorded outcome

All frozen offline gates passed on 2026-07-14. The exact metrics and the
important $2–$3 cost fragility are recorded in
`docs/research/directional-prechain-offline-results-2026-07-14.md`. The
read-only two-RPC soak was then started under
`ops/memecoin-lab-directional-soak.service`; its operating and interpretation
boundary is in `docs/research/directional-soak-operations-2026-07-14.md`.
