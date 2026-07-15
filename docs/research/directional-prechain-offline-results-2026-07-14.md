# Directional pre-chain offline validation results — 2026-07-14

Status: all pre-frozen offline gates passed; a read-only observer soak may start. This does not authorize a funded wallet, signer, order construction, or transaction broadcast.

## Exact delayed-entry and cost sensitivity

The implementation and gates were frozen before these runs. All 43 held-out signals resolved in every scenario. Entry remained fixed to the scenario block and exit remained the original decision block plus 150.

| Scenario | Fixed-$ return | Exact-WETH return | Positive terciles | Leave-best-five | Max drawdown |
| --- | ---: | ---: | ---: | ---: | ---: |
| +5 blocks, $25, cold approvals, 2× gas | +4.27% | +4.27% | 3/3 | +1.44% | 1.99% |
| +10 blocks, $25, cold approvals, 2× gas | +4.43% | +4.43% | 3/3 | +1.60% | 1.98% |
| +25 blocks, $25, cold approvals, 2× gas | +4.04% | +4.04% | 3/3 | +1.29% | 1.55% |
| +50 blocks, diagnostic only | +2.66% | +2.67% | 3/3 | +0.89% | 0.88% |

Small-notional cold-approval results:

| Notional | 1× gas | 2× gas | 5× gas |
| --- | ---: | ---: | ---: |
| $2 | +2.62% | +0.71% | -5.01% |
| $3 | +3.25% | +1.97% | -1.85% |
| $5 | +3.74% | +2.98% | +0.68% |

The frozen small-notional gates passed, but the result is not uniformly comfortable. At 2× gas, $2 and $3 have negative second and third chronological terciles and negative leave-best-five returns. At 5× gas, both lose money. The practical implication for any later micro-live scope is that $5 is the evidence-supported default; $2–$3 should not be presented as robust simply because their aggregate 2× means were positive.

## Adversarial and streaming fault gates

- Anvil/state-machine suite: 22 of 22 required scenarios passed. The two mined-revert cases were evidenced on a bare local Anvil chain using an ephemeral Anvil-funded test identity and generic always-revert bytecode. No router calldata or live RPC transaction path was implemented.
- Historical streaming suite: 9 of 9 required scenarios passed over 11,651 canonical decoded WETH swap rows at three fixed held-out epochs. Ordered replay exactly matched the frozen authoritative epochs. Delayed, missing, removed, disagreeing, stale, and restart cases suppressed output until reconciliation and persisted their reasons.

## Evidence boundary

These are post-hoc robustness checks on a consumed held-out period. They strengthen the case that the historical result is not a simple timing or accounting artifact, and that the observer can fail closed under modeled faults. They do not estimate live fill quality or prove production profitability.

The next phase is strictly infrastructure validation: 48–72 hours and at least 50 reconciled detections from a read-only, two-RPC, canonical-Swap observer. The observer sends no transactions. A funded micro-live scope remains a separate decision requiring explicit confirmation of controls.
