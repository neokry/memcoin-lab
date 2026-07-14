# Production Backtest Foundation

Research date: 2026-07-13

## What Is Implemented

- A resumable Chainlink ETH/USD event index with no-lookahead joins and explicit
  valid, stale, and missing states.
- Fixed-USD conversion for WETH entry cases with feed round, block, timestamp,
  age, and answer provenance.
- Candidate-scoped token Transfer, V2 LP Transfer, and V3 Mint/Burn indexing.
- Linear-memory transfer and V3 position ledgers with source-block snapshots.
- Holder concentration and V2 burned/creator-linked LP evidence.
- A chronological portfolio simulator with embargoes, risk vetoes, fill and
  latency limits, capital constraints, executable exits, baselines, and seeded
  bootstrap intervals.
- A transition-based shadow observer for prospective candidate collection.

All paths are read-only. No wallet, private key, transaction signing, order
construction, or broadcasting is present.

## Fixed-USD Pilot

The one-hour Chainlink freshness policy covered four of eight older selected
pools. Four stale cases were retained in `data/oracle/usd-pricing-coverage.json`
instead of being silently forward-filled. The covered cohort produced eight
entry cases at $25 and $100 notionals. All eight entries executed on isolated
historical Anvil forks. Of 24 delayed exits, 22 executed and two produced zero
sell output.

Before risk logs were attached, a sensitivity run that relaxed unknown evidence
had one negative test trade at each notional: about -80% at $25 and -95% at
$100. After the risk pass, the V2 candidate was vetoed for concentrated holders
and fully creator-linked, unburned LP; two V3 candidates were holder vetoes; and
the remaining V3 candidate retained unknown NFT liquidity control. The final
strict and unknown-risk sensitivity reports therefore make no trades. This is
the intended fail-closed result, not profitability evidence.

## Risk Interpretation

Token Transfer replay can reconstruct standard ERC20 balances, but rebasing,
reflection, proxy upgrades, or balance mutation outside Transfer events must be
marked unsupported when detected. V2 LP Transfer replay supports burned and
creator-linked share checks.

V3 pool Mint/Burn events identify pool position keys, not the current owner or
withdrawal controller of a position-manager NFT. The report therefore retains
direct V3 state for diagnostics and keeps production liquidity evidence
unknown. Passing V3 requires position-manager ERC721 ownership, increase and
decrease events, and lock/withdrawal-authority validation.

The pilot uses explicit research thresholds of 20% top-1 holder share, 50%
top-5 holder share, 80% minimum burned V2 LP share, and 10% maximum
creator-linked circulating V2 LP share. These are conservative starting rules,
not fitted optimal parameters; changing them after inspecting test outcomes
would invalidate the held-out result.

## Validation Gate

A result is research-grade only after all of the following hold:

1. Candidate selection is prospective or fully reproducible from data available
   before each decision.
2. USD pricing is fresh and joined without lookahead.
3. Entry and exit quotes execute against exact historical state at fixed USD
   notionals, including failed and zero-output exits.
4. Required risk evidence is confirmed or the candidate is vetoed.
5. Parameters are frozen before the embargoed test window.
6. Results are compared with no-trade, leader-only, and random-eligible
   baselines and include costs, failures, drawdown, and uncertainty intervals.
7. The out-of-sample cohort is large enough to include launch failures and
   extreme states; the current four-pool pilot does not meet this gate.

Prospective shadow collection and a larger exact-replay cohort are elapsed-data
requirements, not software defects. They cannot be replaced by repeatedly
tuning on the current sample.
