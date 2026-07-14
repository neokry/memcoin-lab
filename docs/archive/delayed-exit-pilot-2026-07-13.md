# Delayed Exit Oracle Pilot

Run date: 2026-07-13

## Method

The pilot reused the eight entry cases from the immediate round-trip oracle at
the 0.01 WETH requested notional. Each acquired token balance was replayed at
the first indexed block at or after 5 minutes, 1 hour, and 6 hours, for 24
isolated historical-fork exits.

For each exit, the runner verified the canonical deployment and factory pool,
located a conventional ERC20 balance mapping with two snapshot-reverted probe
values, seeded the exact entry token amount, approved the canonical router, and
measured the actual sale from token and WETH balance deltas. Unsupported storage
layouts fail closed. No private key or live-chain transaction was used.

Storage seeding is a replay aid, not proof that a real historical holder could
transfer or sell. The router transaction remains the behavioral sell test at
the selected exit state.

## Results

- 15 of 24 delayed exits completed.
- 8 router sales reverted.
- 1 sale completed with zero output.
- All eight sampled tokens exposed a validated conventional balance mapping.
- The 29.55% filled V3 extreme entry was rejected by the 80% minimum-fill rule.
- Of seven accepted entries, three reached the configured +100% target at a
  sampled exit and three crossed the -50% stop. One could not exit at any
  tested horizon and received conservative total-loss labels.

The spot lifecycle strata were not reliable execution labels:

- A V2 `extreme` case recovered about 0.025 WETH at 5 minutes but only about
  0.0001 WETH at 1 hour and 6 hours. Its sampled target rule would have exited
  at 5 minutes.
- A V2 `ordinary` case reverted at all three exits.
- A V3 `high` case recovered about 0.028 WETH at 5 minutes, then reverted at
  both later horizons.
- A V3 case labeled `loss` by spot price recovered about 0.039 WETH at 5
  minutes and 0.056 WETH at 1 hour, then produced zero at 6 hours.

These inversions are evidence that the prior spot-price labels are descriptive
only. They cannot be used as profitability outcomes.

## Interpretation

Delayed exact execution materially changes both labels and strategy ordering.
A target or stop must be evaluated at the first state the system could observe,
and a later failed exit cannot be omitted. Entry fill ratio is also a strategy
gate: an extreme displayed return is irrelevant when the fixed notional cannot
enter.

This sample is an integration pilot, not evidence of positive expected value.
It contains one pool per AMM/stratum cell, one requested notional, and only
three exit times. Target and stop crossing between sampled states remains
unknown.

## Next Gates

1. Generate delayed exits for a larger chronological cohort and multiple fixed
   dollar notionals using historical WETH/USD.
2. Add more frequent executable observations around target and stop regions.
3. Preserve revert diagnostics and distinguish token, pool-liquidity, router,
   and infrastructure failures.
4. Join as-of-time deployer, holder, and removable-liquidity evidence before
   evaluating a risk-aware strategy.
5. Run chronological train/validation/test comparisons and a prospective
   shadow alert period before considering any live execution work.
