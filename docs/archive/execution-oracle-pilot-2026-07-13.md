# Historical Execution Oracle Pilot

Run date: 2026-07-13

## Method

The selector streamed the complete normalized dataset on the research Pi and
selected one unique WETH-quoted token from each `extreme`, `high`, `ordinary`,
and `loss` six-hour lifecycle stratum for both V2 and V3. Each of the eight
pools was tested at 0.01 and 0.05 WETH, producing 16 isolated historical-fork
cases.

Each case:

1. Forked the Alchemy archive endpoint at the exact delayed-entry block.
2. Verified chain ID, router/factory/pool/token bytecode, and factory mapping.
3. Funded an impersonated local actor by wrapping fork-only ETH.
4. Executed an exact router buy and immediate full-token sell.
5. Measured actual token and quote balance deltas and transaction receipts.
6. Compared actual output with V2 30-basis-point reserve math or V3 QuoterV2.

No private key was loaded and no live-chain transaction was submitted.

## Results

- All 16 cases completed the buy, approval, and sell path.
- All 16 buy and sell outputs matched their fast-model or Quoter output exactly.
- No sampled token exhibited a transfer tax, approval failure, or honeypot sale
  failure at the tested entry state and actor.
- V2 immediate round-trip loss ranged from 1 to 60 basis points.
- V3 immediate round-trip loss ranged from 2 to 199 basis points after correctly
  including unspent quote in final recovery.
- Two notionals in the selected extreme V3 pool were partial fills. The pool
  consumed only 29.55% of the 0.01 WETH request and 5.91% of the 0.05 WETH
  request before reaching the end of available liquidity.

The initial report incorrectly counted unspent V3 input as a loss. The oracle
now records requested input, quote spent, entry fill ratio, sell proceeds, and
total quote recovered separately.

## Interpretation

The execution runner is behaving correctly against this sample. It also proves
that a nonzero V3 quote is not enough: a candidate must meet a minimum fill ratio
for the fixed notional. The extreme pool offered the same token output at both
notionals because additional input could not cross a no-liquidity region.

This pilot does not validate the astronomical spot-price lifecycle returns.
Immediate round-trip sellability at entry says nothing about whether the
strategy could exit at a later target, stop, or horizon state. Those later
states require separate exact exit simulation.

The unusually low V2 round-trip losses in some shallow pools are not model
mismatches. The reserve formula and router agreed exactly. Round-trip loss is
not a substitute for entry price impact because reversing the position restores
most of the trader-induced reserve movement. Entry execution must still be
compared with the pretrade marginal price and constrained by reserve share.

## Limitations

- Eight pools are an integration pilot, not a representative profitability
  sample.
- Only canonical WETH funding is supported.
- The immediate sale uses the same actor as the buy.
- Mutable controls can change after the entry block.
- The pilot does not simulate target, stop, or horizon exits.
- The fixed WETH ladder is not yet converted to historical USD notionals.
- Gas is recorded but not yet converted to quote value.

## Next gates

1. Add a minimum entry-fill veto and persist quote spent separately from
   requested notional.
2. Add historical exit-state simulation with explicit, validated token-balance
   seeding and label any nonstandard storage case unsupported.
3. Test multiple unprivileged actor identities and amount ladders.
4. Add historical WETH/USD valuation before calling the ladder fixed-dollar.
5. Expand the stratified sample only after the delayed-exit accounting is
   correct, then measure failure rates and confidence intervals.
