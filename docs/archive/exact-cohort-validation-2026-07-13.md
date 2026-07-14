# Exact Cohort Replay Validation

Research date: 2026-07-13

## Scope And Status

The deterministic profitability cohort contains 300 token-deduplicated WETH
pools across three chronological 100-case periods. Membership was selected by
a seeded pre-decision identity hash. A separate outcome-selected stress cohort
is diagnostic-only and is never included in profitability statistics.

The historical `train`, `validation`, and `test` labels in this cohort are now
**development-only**. Cases from all three periods were exposed while replay
and accounting rules were being corrected, so none is an untouched
confirmatory holdout. They remain useful for regime stability and outlier
diagnostics. Production evidence must come from a newly frozen prospective
window.

Each entry requested exactly $25 in USD-e8, sized using the last Chainlink
ETH/USD round available by entry block and timestamp. Entry replay produced:

- 298 completed positions.
- 1 pre-position `zero_buy_output`, accounted as a resolved zero-return
  no-trade at every horizon.
- 1 reproducible provider setup failure, retained as unresolved at every
  horizon rather than selected away.

## Exact Timing And Execution

Sparse 25-block timestamps are used only to bracket an exit. The corrected
resolver binary-searches archive blocks and verifies that the chosen block is
the first block at or after the target. Genuine chain pauses are preserved:
the observed maximum scheduling delay is 210 seconds. A future protocol must
freeze a delay tolerance at least this large or explicitly assign longer pauses
the frozen missing-exit outcome.

The 298 completed entries generated 894 exact exit cases:

- 887 completed sales.
- 7 genuine sell reverts, assigned zero exit proceeds.
- 0 provider, setup, balance-layout, approval, or measurement failures.

Together with the two entry failures, the accounting report contains the full
300 x 3 = 900 opportunity outcomes. Failed market exits are losses; provider
and measurement gaps remain unresolved. Unsold tokens are valued at zero.

## USD Pricing Coverage

The strict one-hour oracle-age rule resolves 678 of 900 outcomes and leaves 219
exit valuations stale, plus the three outcomes from the failed entry setup. A
separately labeled six-hour price-age sensitivity resolves 893 outcomes:

- 883 completed priced exits.
- 7 market-exit total losses.
- 3 zero-return entry rejections.
- 3 unresolved entry infrastructure outcomes.
- 4 stale exit prices.

The six-hour view is used for development diagnostics because the chain-local
feed frequently updates less often than hourly. It is not evidence that oracle
freshness can be changed after a confirmatory result is seen.

## Full-Cohort Results

Gas uses exact replay receipt units and twice each historical block's EIP-1559
base fee. The 1,156-block fee index spans 20,000,000 to 387,510,000 wei per gas.
Across 900 counterfactual paths, modeled gas is $109.72.

Using the six-hour oracle-age sensitivity, 893 outcomes resolve. The pooled
after-cost mean is -10.05%, the median is -81.03%, and total net PnL is
-$2,246.05. Returns range from -101.42% to +21,008.25%; values below -100% are
retained because gas remains payable after principal loss.

| Development period | Exit | Resolved | Mean after gas | Median after gas | Net PnL |
| --- | ---: | ---: | ---: | ---: | ---: |
| Early | 5m | 99 | -25.54% | -4.43% | -$632.39 |
| Early | 1h | 99 | -5.64% | -32.66% | -$139.90 |
| Early | 6h | 99 | +17.34% | -85.43% | +$429.19 |
| Middle | 5m | 100 | -35.42% | -11.85% | -$885.76 |
| Middle | 1h | 100 | -57.47% | -90.47% | -$1,437.03 |
| Middle | 6h | 98 | -47.39% | -91.69% | -$1,161.26 |
| Late | 5m | 100 | -7.06% | -74.13% | -$176.80 |
| Late | 1h | 100 | +147.34% | -86.67% | +$3,683.63 |
| Late | 6h | 98 | -78.59% | -88.35% | -$1,925.71 |

Extreme states are part of the market and are not clipped. They also make the
means fragile. The late-period one-hour mean is positive only because one case
returned +21,008.25% after cost; removing that winner changes the remaining
99-case mean to -63.37% and PnL to -$1,568.44. Removing the largest early
six-hour winner changes that period's remaining mean from positive to -25.30%.

## Development Policy Diagnostics

The predeclared five-minute active, positive-flow, top-50, top-25, top-10, and
15-minute flow policies are negative after cost. The broad active policy's
mean returns across the early, middle, and late periods are -20.58%, -26.83%,
and -46.98%. The current provisional holder and liquidity controls jointly
pass only 9 of 300 cases; those nine average -45.49%, -48.42%, and -3.91% at
5 minutes, 1 hour, and 6 hours respectively.

These diagnostics reject unconditional early-pool entry and do not establish a
profitable filtered policy. They are not confirmatory tests because the cohort
has been used during development.

## Current Decision

Production profitability is not demonstrated. Exact fixed-USD execution,
genuine outliers, failed exits, historical gas, and denominator failures are
now represented. The remaining valid path is a single hashed policy evaluated
on candidates first observed after the freeze, with an embargo, immutable
candidate denominator, exact after-cost replay, unresolved-as-total-loss
sensitivity, and one precommitted statistical read.

No wallet, private key, signing, transaction construction, order placement, or
trade automation is part of this work.
