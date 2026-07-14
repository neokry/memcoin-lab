# Directional Strategy Validation

Research date: 2026-07-14

## Evidence Summary

This is the canonical strategy record. The frozen one-shot held-out evaluation
passed on 43 unseen-token signals with +4.08% fixed-$25 after-cost return, a
95% bootstrap interval of +0.47% to +7.84%, 98.49% bootstrap probability of
positive expectancy, three positive chronological terciles, +1.14% after
removing the five best trades, and 1.99% maximum drawdown for a 20-notional
bankroll.

The post-evaluation evidence manifest
`config/directional-regime-evidence-v1.json` binds 18 supporting policy, replay,
fee, evaluator, and aggregate-result files by SHA-256. Verify it on a research
host containing the ignored `data/research` artifacts with:

```bash
npm run research:verify-directional-evidence
```

The manifest documents the already-frozen evidence; it is not a retroactive
preregistration. The claim remains limited to historical directional edge under
the stated model. Production profitability and live execution are not proven.

## Scope

This branch tests actor-independent directional strategies for Robinhood Chain
memecoins. Observed wallets may motivate questions, but wallet identity,
transactions, and later behavior are forbidden signal inputs. All work remains
read-only: historical data, isolated fork simulation, and paper observation
only.

No production profitability has been established. Earlier actor-free pool
selection showed relative lift but negative or tail-dependent absolute returns.
Public pyramiding and actor-derived pre-entry abstention were rejected. The new
branch therefore starts with market-wide state and absolute abstention rather
than another wallet-behavior replica.

## Chronological Boundary

The canonical T7 activity index contains 8,673,631 WETH-quoted swaps through
block 7,354,623. Previous actor-free exact-return evaluation reaches block
7,007,392. The interval after a 500-block embargo, beginning at block
7,007,893, is reserved as the next untouched directional-return runway.

Feature construction may materialize causal public state throughout the index
because it reads no price outcome, return, PnL, future state, or wallet field.
Rule development and feasibility calibration must stop at block 7,007,392.
The later interval cannot be used to choose thresholds, exits, or sizing.

## Market Regime Foundation

The first market-wide artifact is frozen by
`config/directional-market-regime-features-v1.json`. It uses:

- a fixed 100-block arithmetic schedule from block 6,249,292 through 7,354,492;
- swaps strictly before each decision block;
- 600 blocks of short-window state and the immediately preceding 2,400-block
  baseline;
- canonical WETH raw deltas accumulated with exact bigint arithmetic;
- WETH buy flow, sell flow, net flow, buy-side share, recipient breadth,
  short-versus-baseline acceleration, market concentration, and leader
  persistence;
- deterministic duplicate-route removal before market share and rank are
  computed;
- at most the first 9,000 blocks after a pool's first swap.

The 9,000-block age cap is an evidence boundary. Historical activity was
collected for a finite follow-up after each pool launched, so the index can
support a complete fresh-launch attention universe but not a complete
established-sector leader. CASHCAT or any other mature benchmark requires a
separate continuous market-tape index before it can be used as a causal regime
filter.

The builder writes only `regime_epochs`, `regime_members`, and source metadata.
It has no actor, transaction, selected-label, outcome, return, PnL, or future
columns. Source database and WAL hashes are bound before the build, source file
identity and SQLite data version are checked afterward, and output aliases are
rejected.

The production build completed all 11,053 scheduled epochs and stored 106,023
top-ten members. Every epoch had a positive-buy-flow leader, with 776 unique
leader tokens. Median active-token breadth was 37, median leader share of
launch-market WETH buy flow was 28.60%, median persistence was four fixed
observations, and median finite buy-rate acceleration was 1.427x. The database
SHA-256 is
`78e9cf1f6b2f82e149c7c74eb8bbe0cdc95495239acf7e083ae859430d994c5d`;
the report SHA-256 is
`c6be46d73ed927a167f3e9936a978f9ed374892b523e66e23000ea5a414f1511`.

## First Hypothesis Class

The first eligible directional rule will be a **fresh-launch attention
transition**, not a generic momentum rule. At a fixed decision epoch it may
enter only the current WETH buy-flow leader when all frozen conditions hold:

- meaningful leader share of contemporaneous launch-market buy flow;
- buy-side dominance rather than two-sided churn;
- multiple swaps and routing recipients;
- recent activity;
- acceleration versus the immediately prior window;
- persistence across more than one fixed observation;
- no prior use of that token in a labeled split or exact replay;
- exact fixed-notional entry, immediate round-trip, later sellability, and risk
  checks passing at their causal blocks.

Thresholds will be selected from feature-only development distributions and
frozen before any return from the post-7,007,392 interval is read. The test must
include no-trade, same-epoch runner-up, and deterministic random-eligible
baselines. Absolute after-cost return is primary; relative lift cannot promote
a strategy whose absolute expectancy fails.

Before the feature build completed, three strict-to-broad gate profiles were
frozen in `config/directional-regime-gate-candidates-v1.json` (SHA-256
`3eb78d27f818c4c0469acdf90ef8a08ac7e40d9a0866f65bcf5d60fbf8641df1`).
The preregistered choice rule selected the first profile producing at least 75
unique development signals after 500-block spacing and permanent signal/control
token reuse bans. Feature-only feasibility through block 7,007,392 produced:

| Profile | Gate-passing epochs | Emitted pairs | Eligible |
| --- | ---: | ---: | --- |
| Strict | 26 | 20 | No |
| Balanced | 109 | 58 | No |
| Broad | 215 | 96 | Yes |

The broad profile was therefore frozen without interpolation. The formal
development manifest contains 96 signal/rank-two-control pairs from blocks
6,252,892 through 7,006,392. Its pair-identity SHA-256 is
`cfb7c98702f08459c3b37ef413b1a62c35d176ffeac0a05c190f2e7f51078432`;
the artifact SHA-256 is
`d4f20572c324174b1aa28e8bd0fab4e97136dd7ea11c52ec3ccff5b797cab5bf`.
No entry, exit, price outcome, return, PnL, wallet field, or held-out feature
count was read during feasibility or selection.

## Exact Development Replay

The frozen 96-pair development selection was converted into 192 exact Anvil
entry cases at each decision block and fixed $25 sizing. The original one-hour
maximum age for causal Chainlink ETH/USD sizing was infeasible for 86 of 96
pairs. Before any entry or return result was read, policy v1.1 extended the
fixed age bound to one day. The longest observed causal price age was 67,047
seconds and the corresponding feed answer moved only 52 basis points across
that gap. This amendment changed sizing feasibility only; it did not change a
strategy threshold, exit, or promotion criterion.

Entry replay completed 192 cases: 189 complete, one buy revert, and two sell
reverts. The causal sellability rule left 188 eligible cases. Exact exits at
block `b + 150` completed for 186 cases; one market sell reverted and one token
balance layout was unsupported. Returns include exact entry and exit gas at
twice each historical block's base fee. Market failures receive zero proceeds
plus attempted gas; measurement failures are excluded and counted.

The first frozen leader rule returned +4.04% over 95 resolved signals with a
+2.61% median. Its 95% cluster-bootstrap interval was -0.66% to +8.72%. The
same-epoch rank-two comparison favored the signal by 6.81 percentage points,
with a +0.59% to +13.32% interval. The rule therefore showed credible relative
ranking information but failed its preregistered absolute-confidence gate and
was not promoted. The exact evaluation SHA-256 is
`b1815a2e64a0b10e6229d6523bdf9ecf5cb284228e807b3df92dd5fbe8372a44`.

## Risk-Veto Internal Validation

Before joining any per-case feature and outcome, the next study froze a
60-pair discovery / 36-pair internal-validation split and 15 single-feature
causal vetoes. Its protocol SHA-256 is
`969256d6ec371fa379001541f8ce598571445fecd8c292c976ec80ab8fd51b61`.
The discovery selector chose `amm_v3_only`: it retained 57 resolved signals
and improved discovery return from +3.82% to +4.31%, although its interval
still crossed zero. The selection artifact SHA-256 is
`35af5dde1582bb751f5dfd05ddbb9f51093ade884db8d8d1f73f39cb6f94e2b5`.

The one-shot final-36 evaluation retained 35 V3 signals, all resolved, and
passed the power-law-aware internal gate:

- fixed-notional and exact-WETH return: +4.23%;
- median: +0.97%, with 21 positive and 14 negative cases;
- bootstrap probability of positive expectancy: 83.12%;
- chronological-half returns: +6.87% and +1.73%;
- 20-notional bankroll maximum drawdown: 4.45%;
- largest winner: 16.83% of total positive PnL;
- leave-best-five return: -2.89%, retained as a tail-dependence diagnostic;
- paired signal-minus-control mean: +5.06%, with an inconclusive interval.

The aggregate-only validation SHA-256 is
`5d3b475617af5be41e8e523e8a9645a610b04d87bb4baeb73dd2027da5d34be2`.
This is an internal-validation pass, not production-profitability proof. V3
excluded only one of the 36 validation signals, so the result primarily
confirms persistence of the leader signal rather than a strong AMM-version
effect.

## One-Shot Held-Out Evaluation

Before any held-out feature count was queried, policy v1 froze the unchanged
broad leader gate, V3-only signals, rank-two controls, a permanent ban on all
development and earlier held-out tokens, 500-block spacing, a maximum of 50
pairs, and a minimum of 30 pairs for a valid test. The policy SHA-256 is
`5dfd5a51d8559ea35b7ffbdacb924d0dd101e36bbb76aa928e87190c0455582f`.

Feature-only selection found 43 pairs in the embargoed interval. Of 119 epochs
passing the gate and V3 veto, 66 were rejected for development or held-out
token reuse and ten for spacing. The frozen selection SHA-256 is
`e273aa311a5b90545d40de350f5a0708b02406f26e77043dd65a5e51ef0de004`.
All 43 signals and 42 controls passed the exact immediate-roundtrip gate. Exact
`b + 150` exit replay completed for 84 cases; one control sell reverted and was
valued at zero proceeds. No signal or control remained unresolved because of
infrastructure or measurement failure.

The one-shot aggregate held-out result passed every preregistered gate across
43 unseen-token signals:

- fixed-$25 normalized return: +4.08%;
- exact-WETH capital return: +4.09%;
- median: +3.34%, with 28 positive and 15 negative cases;
- 95% fixed-notional bootstrap interval: +0.47% to +7.84%;
- bootstrap probability of positive expectancy: 98.49%;
- chronological-tercile returns: +9.77%, +1.32%, and +1.36%;
- leave-best-one and leave-best-five returns: +3.14% and +1.14%;
- largest winner: 14.67% of total positive PnL;
- maximum consecutive losses: four;
- 20-notional bankroll maximum drawdown: 1.99%;
- paired signal-minus-control mean: +3.22%, but with an inconclusive interval.

The aggregate-only evaluation SHA-256 is
`7e7b7984f59e6ee8e50a37d0d967097506d921ed7477d5bba69487355671f601`.
This result is evidence of an absolute directional edge under the frozen
historical execution model. It promotes the rule to prospective paper
observation only. It does not prove production profitability because live
observation latency, candidate completeness, concurrent exposure, routing,
and future-regime persistence remain unvalidated.

## Required Gates

A directional rule can advance to prospective paper observation only if the
embargoed unseen-token test has all of the following:

1. Positive fixed-notional and exact-WETH after-cost return.
2. A preregistered minimum bootstrap probability of positive expectancy.
3. Positive recurrence across preregistered chronological segments.
4. A fixed-notional bankroll that finishes above its initial value without
   breaching the preregistered drawdown limit.
5. No dependence on failed or missing exits being discarded.
6. Complete reporting of hit rate, payoff asymmetry, winner concentration,
   losing streaks, and leave-best-one/five/top-decile diagnostics.
7. Acceptable turnover, exposure, concurrent-position behavior, observation
   latency, and higher-gas stress before prospective activation.

Median and leave-best-out returns are diagnostics rather than automatic
rejection criteria. A memecoin strategy may have a legitimate power-law payoff;
the relevant questions are whether expectancy is positive, winners recur in
chronological cohorts, executions are sellable, and conservative sizing
survives the observed loss sequence.

The held-out test is read once. A failure retires that frozen rule; it cannot be
rescued by tuning thresholds or exits on the consumed interval.

## Remaining Data Work

Two additions are still required for the broader objective:

1. A continuous topic-indexed market tape for all known WETH pools, including
   swaps and liquidity Mint/Burn events after lifecycle follow-up ends. This is
   necessary for a complete mature leader and liquidity-transition regime.
2. Prospective fixed-schedule observation using the same canonical swap rule,
   with exact candidate-state, latency, risk, depth, and sellability snapshots.
   The old DEX Screener shadow observer is not an acceptable substitute.

A persistent read-only snapshot collector is now enabled on T7 as
`memecoin-lab-collector.service`. Its first two cycles discovered 182 recent
pools, retained 12 eligible markets, wrote 133 pool-state snapshots with zero
state errors, and had no event-queue drops. It stores under `data/live/` and
explicitly clears `SHADOW_FREEZE_PATH`; no directional policy is active. This
snapshot stream does not replace the still-required canonical Swap/Mint/Burn
tape.
