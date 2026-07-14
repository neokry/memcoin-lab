# Searcher Edge Validation Status

Research date: 2026-07-14

## Scope

This sprint treats observed searcher addresses as mechanism hypothesis
generators, not copy-trading signals. All features use public state before the
entry. The primary controls stop at block `b-1`; opening-transaction logs and
future outcomes are excluded. No wallet, key, order, signature, broadcast, or
trade automation is involved.

Canonical artifacts are stored on the T7 under
`/mnt/t7/Code/robinhood-memecoin-lab/data/research/`:

- `searcher-edge-analysis.json` (schema 2)
- `searcher-edge-chronology.json` (schema 1)
- `searcher-controls.sqlite` and `searcher-controls-report.json`
- `searcher-selection-fingerprint.json`
- `searcher-calldata-manifest-v1.json`

## Corrected Episode Evidence

Exact opening transaction hashes resolved 23,770 positive-spend,
transfer-reconciled closed episodes. There were 12,270 zero-spend closures
excluded, zero unmatched episodes, and zero ambiguous opening joins.

Aggregate observed-wallet PnL was positive for `Fc789`, `8DC`, `5EB1`, and
`aaA7`, and negative for `AD388`. This is not a strategy return. It combines
selection, transaction construction, size, exits, inventory, and tail events.
The overall median episode return was -2.04%, despite positive aggregate PnL.

## Selection Fingerprints

The activity-control analysis contains 32,144 all-outcome choice events and up
to ten deterministic contemporaneous skipped-token controls per event. Token
clusters were resampled 10,000 times. The principal paired differences were:

| Actor | Prior swaps | Buy share | Last-swap recency | Interpretation |
| --- | ---: | ---: | ---: | --- |
| `5EB1` | +44.99 | +31.89 percentage points | -173.65 blocks | high-flow confirmation |
| `Fc789` | +14.24 | +41.82 percentage points | -170.65 blocks | recent flow confirmation |
| `8DC` | -12.06 | +49.11 percentage points | -96.63 blocks | low-count, buy-only entry |
| `aaA7` | -9.71 | +49.77 percentage points | -142.77 blocks | early, buy-only entry |
| `AD388` | -9.11 | +11.83 percentage points | -31.85 blocks | weak and chronologically unstable |

The token-cluster 95% intervals exclude zero for those overall paired
differences. These statistics establish persistent behavior, not alpha. The
controls do not yet establish historical depth or fixed-notional execution.

## Chronological Hypothesis Test

Rules were selected on each actor's earliest 50% of positive-spend episodes,
then evaluated after a 500-block embargo on later tokens not seen in prior
splits. Returns below are the actor's transfer-reconciled realized episode
returns, not equal-notional public replays.

| Actor | Development-selected rule | Validation delta | Test delta | Status |
| --- | --- | ---: | ---: | --- |
| `5EB1` | pool age `<=45` blocks | +12.27% | +17.24% | survived retrospective chronology |
| `aaA7` | prior swaps `<=1` | +4.59% | +2.29% | survived retrospective chronology |
| `Fc789` | same-block prior swaps `>=2` | +7.19% | +6.34% | statistically survived; not supported by `b-1` controls |
| `8DC` | pool age `<=37` blocks | -1.86% | +1.07% | failed validation |
| `AD388` | none | n/a | n/a | no development rule passed |

For `5EB1`, the test selected-minus-complement cluster-bootstrap 95% interval
was +2.51% to +33.92%. For `aaA7`, it was +0.81% to +3.65%. For `Fc789`, it
was +0.49% to +12.46%, but the feature requires a separate transaction-ordered
same-block opportunity set before it is publicly replicable. `8DC` is not
promoted after its negative validation delta.

This split is still retrospective because the candidate addresses were found
using the broader historical study. It is a hypothesis filter, not a clean
prospective result.

## Replay Boundary

The next exact replay candidates are the two conservative `b-1` mechanisms:

1. `5EB1`: pool age `<=45` blocks.
2. `aaA7`: prior swaps `<=1`.

Each must be compared with contemporaneous skipped pools at the same entry
block using:

- both composite-policy and age-conditioned control designs;
- fixed historical $25 sizing from causal Chainlink ETH/USD rounds;
- immutable V3 fee tiers from the frozen factory-log pool registry;
- exact entry and fixed-block exit execution at common horizons;
- historical gas and conservative failed-entry/failed-exit accounting;
- token-cluster uncertainty, leave-best-out results, and chronological slices.

`Fc789` remains a separate fast-feed research branch. It cannot enter the
primary replay until skipped-pool state earlier in the same block is rebuilt.

## First Exact Matched Replay

The first completed exact cohort is the `5EB1` composite-control evaluation
pilot: 50 frozen selected/control pairs, fixed historical $25 sizing, entries
at causal block `b-1`, exits at `b+100`, `b+250`, and `b+500`, a six-hour
maximum exit-price age, and gas charged at twice the historical block base
fee. All 100 entries and 300 exits completed; no pair was excluded. Confidence
intervals use 10,000 deterministic connected-token-cluster resamples.

| Horizon | Selected after gas | Control after gas | Matched delta | Cluster 95% interval |
| --- | ---: | ---: | ---: | ---: |
| `b100` | +22.10% | -12.05% | +34.16% | +17.26% to +51.89% |
| `b250` | -4.15% | -9.93% | +5.78% | -9.87% to +20.78% |
| `b500` | -17.22% | -9.98% | -7.24% | -26.96% to +12.40% |

The `b100` matched result is not explained by one extreme observation. Its
median delta is +14.11%, 30 of 50 deltas are positive, the leave-best-one-out
mean is +30.29%, and the leave-best-five-out mean is +18.78%. The selected
absolute after-gas return also has a positive cluster interval of +8.72% to
+37.01%. Longer holding periods do not survive, which narrows the candidate
mechanism to fast attention/liquidity continuation followed by an early exit.

The composite controls are materially older: every control exceeds its
selected pool's age by at least 136 blocks, and the median gap is 8,427 blocks.
The composite matched delta can therefore include a pool-age effect. The
selected absolute return remains informative, but only the separately frozen
age-conditioned cohort can establish whether the actor-specific selection
effect survives comparable pool age.

Repeated execution checks found two of six byte-equivalent overlapping exits
with identical status, recovered WETH, and transaction hash but a 3,876-unit
difference in measured sell gas. Each cohort retains its own measurement; only
missing equivalent cases are reused, and the divergence is recorded in the
seed report provenance. Return evaluation continues to charge the explicit
two-times-base-fee gas scenario.

The separately frozen age-conditioned cohort also completed with all 29 pairs
and 174 exits resolved. Its `b100` selected after-gas mean is +7.24%, versus
-21.58% for controls. The matched delta is +28.82%, with a +8.83% to +48.48%
cluster interval, a +11.07% median, 21 of 29 positive pairs, a +25.19%
leave-best-one-out mean, and a +11.86% leave-best-five-out mean. The `b250`
and `b500` matched intervals cross zero.

Age balance is much tighter but not exact: selected age has a 28-block median,
control age has a 56-block median, and the median signed gap is 38 blocks. A
post-hoc sensitivity restricted to the 13 pairs within 25 blocks retains a
+23.43% mean and +11.07% median delta, but it is not a new confirmatory test.
The selected absolute `b100` interval crosses zero (-3.56% to +19.98%), so the
current evidence supports relative pool selection and an early-exit horizon,
not standalone production profitability.

Post-hoc mechanism diagnostics are consistent with early high-flow
confirmation rather than age alone. In the age-conditioned cohort, selected
and control pools both have a median of three prior swaps, while selected pools
have 2.10 more swaps on average and more recent flow. The six selected pools
with one prior swap have a -3.40% mean matched delta; the 13 with two to five
swaps have +27.62%, and the ten with six or more have +49.73%. This interaction
was inspected after outcomes were known. It may be pre-registered for a new
prospective cohort, but it cannot strengthen the current confirmatory claim.

The `aaA7` age-conditioned cohort provides a useful negative replication. All
50 pairs completed without exclusions. At `b100`, selected pools returned
-17.30% after gas on average versus -13.40% for controls, for a -3.90% matched
delta with a -21.65% to +15.81% cluster interval. Although 29 of 50 pairwise
deltas were positive and the median delta was +2.21%, the leave-best-one-out
mean was -9.96% and the leave-best-five-out mean was -18.83%. At `b250` and
`b500`, matched deltas were +1.20% and +1.86%, respectively, with both
intervals crossing zero; absolute selected returns were materially negative.
The actor's retrospectively surviving prior-swaps rule therefore did not
replicate as fixed-notional after-cost selection alpha in this exact cohort.

## Transferability Gap

The exact matched replays establish an actor-conditioned selection effect.
They do not yet define a scanner rule: evaluation epochs originate from 5EB1
transactions, and the selected member is the pool 5EB1 actually bought. Using
that membership at inference would be copy trading, which is outside this
research objective.

The current controls database retains at most ten deterministic sampled skips
from each full opportunity set. It is sufficient for fingerprints and matched
comparisons, but not for calibrating a top-k public ranker. The next replication
test must rebuild every token-deduplicated development opportunity, use actor
choice only as a development label, and fit a small event-balanced score from
causal `b-1` age, flow, buy-share, recency, and routing-recipient features. The
frozen score must then run on exogenously scheduled evaluation epochs with all
actor fields removed. Absolute fixed-$25 after-gas return is primary; a
preselected same-epoch control is secondary.

This remains retrospective and actor-derived. The completed `aaA7`
age-conditioned replay failed, while `5EB1` survived two actor-conditioned
control designs. A wallet-independent full-choice-set ranker, exogenous
historical evaluation, and a genuinely prospective frozen run remain required
before promotion.

The full `5EB1` development choice universe is now materialized. It contains
8,845 epochs, 1,181,326 token-level members, and exactly one selected label per
epoch. The average epoch has 133.56 choices (minimum 83, maximum 208), so this
is materially harder and more representative than the prior ten-control cap.
All features stop at `b-1`; the 7.15 GB activity source and controls source were
opened read-only and passed file-identity, SQLite data-version, count, and
integrity checks. Actor and transaction provenance are isolated from the
inference table.

Simple label-only diagnostics confirm a strong, stable-looking selection
fingerprint worth attempting to replicate. Ranking only by most recent prior
swap places the actor-selected token first in 29.34% of epochs and in the top
ten in 94.74%; ranking only by youngest pool yields 10.39% top-one and 67.30%
top-ten. These are actor-choice metrics, not return metrics. No outcome or PnL
was used to build or inspect this dataset, and these diagnostics cannot support
a profitability claim.

The recency fingerprint is stable across the chronological development split:
top-one accuracy is 28.75% in the earliest 70% and 30.71% in the latest 30%,
while top-ten accuracy is 94.46% and 95.40%. Pool-age top-one accuracy falls
from 11.94% to 6.78% over the same split. This narrows the public mechanism
hypothesis toward immediate flow/attention state rather than pool youth alone.

A deterministic event-balanced conditional-choice ranker was then tuned using
development choice labels only. The latest 30% chronological validation slice
contains 2,654 epochs and was never used for coefficient fitting. The selected
five-feature model reaches 57.23% top-one accuracy and 0.723 MRR on that slice;
the final all-development refit reaches 62.18% and 0.759. The frozen model is
`data/research/searcher-public-ranker-5eb1-development-v1.json` (SHA-256
`3360f9046e3256776f8bbac0dc0890b56788c0bbf9668e3695e97524a5a7c5f7`).

Standardized coefficients clarify the reconstructed mechanism: very recent
flow is dominant (`logRecencyBlocks` -3.47), followed by buy share (+1.23),
younger pool age (-1.05), and broader routing-recipient participation (+0.82).
Conditional on those features, raw swap count is mildly negative (-0.39).
This is better described as fresh, buy-heavy, broad-participation attention
than as indiscriminate high-volume chasing. It remains an imitation of public
selection behavior until the exogenous return test completes.

The exogenous return-test protocol was preregistered before model fitting or
any exogenous replay under
`config/searcher-public-ranker-evaluation-v1.json` (SHA-256
`cce199373c4bea7b56a6e44f933f4620e2ed063332e5667e6028fe8df9e76264`).
It fixes a 100-block arithmetic schedule after a 500-block embargo, excludes
every development-member token, takes the first 200 chronological unique
top-ranked/rank-two pairs, replays fixed $25 entries and `b+100` exits, charges
two-times historical base fee, and treats market/execution failure as total
loss. Absolute after-gas return is primary; matched rank-one-minus-rank-two
return is secondary.

The preregistered exogenous universe is now materialized through block
7,354,492. All 11,053 scheduled epochs were emitted, containing 1,022,831
actor-free members after excluding 12,217 development tokens and 84,783
development-token routes. No epoch was omitted for insufficient choice depth.
The frozen model was then applied deterministically with permanent token
non-reuse. The first 200 valid pairs were found in 212 considered epochs from
block 6,249,292 through 6,270,392; 12 epochs lacked two unused tokens. Because
previously used tokens stay excluded, 182 pairs contain an available rank-one
or rank-two member whose original same-epoch rank is lower. This is the
preregistered live-like one-entry-per-token behavior, not a post-hoc change.

The complete cohort and implementation hashes are sealed before any exact
entry, exit, or return query in
`config/searcher-public-ranker-exogenous-freeze-v1.json` (SHA-256
`1cf48dee249b7f005c1d3825bafd0f8d53cb1df2229a4514127f219618a78f36`).
The actor-free base replay manifest SHA-256 is
`edb83a9a1cc26da6ba3635bf8715202d44627e7e7e1df0f40d344c53f798d412`.

## Exogenous Public-Ranker Result

The preregistered actor-free replay is complete and did not pass promotion.
All 400 fixed-$25 entries were measured: 397 completed and three deterministic
entry execution failures were charged as total losses. Of the 397 required
exits, 395 completed. Two tokens had unsupported balance-storage layouts; these
are measurement failures rather than market failures, so their entire matched
pairs were excluded as frozen. There were no RPC/setup failures, sell reverts,
or zero-output exits. The final evaluation therefore contains 198 measurable
matched pairs and 198 connected-token bootstrap clusters.

| Metric at `b100` | Frozen result | Promotion requirement | Pass |
| --- | ---: | ---: | ---: |
| Selected after-gas mean | -8.87% | greater than 0 | No |
| Selected clustered 95% interval | -13.25% to -4.61% | lower bound greater than 0 | No |
| Selected median | -5.41% | greater than 0 | No |
| Selected leave-best-five-out mean | -11.24% | greater than 0 | No |
| Matched after-gas delta | +6.64% | lower 95% bound greater than 0 | No |
| Matched-delta clustered 95% interval | -0.008% to +13.21% | lower bound greater than 0 | No |

Selected cases beat controls on average, but both sides lost money: controls
returned -15.51% after gas on average. The relative result is borderline under
the frozen bootstrap, while the absolute selected result is unambiguously
negative. This rejects the claim that the reconstructed public selection score
alone is a profitable strategy on exogenously scheduled unseen tokens.

The exact entry report SHA-256 is
`2e79b788cd6ace0116e7141174dce8ba3e97fa2b537a8dbf45a8db89bea91462`;
the exit report is
`aeb9e0af32ca790ebca869ba08001689634d053af7ffcd30295815e170cba934`;
the 400-block historical fee index is
`b00d4c42240ddafcfb33829da570e8ab4f31feef82f941e7c6c8cc3b4ef0e16f`;
and the final evaluation is
`cdf214deff09e4ffed6d4761a40598dd80dbdb29b026f2ec82762998a66df9c4`.

This failure narrows the mechanism. The actor-choice fingerprint transfers
partially as relative ranking, but actor-independent profitability still needs
an exogenous trigger/regime filter, a different execution-timing mechanism, or
both. Any such extension is now post-hoc relative to this cohort and must be
specified from causal data, frozen, and tested on a disjoint later cohort.

## Post-Hoc Failure Diagnosis

The failed cohort identifies a trigger and abstention gap more strongly than an
execution-speed gap. The conditional-choice model has no calibrated absolute
trade probability, but the frozen selector had no threshold and filled 200
pairs anyway. Development actor choices had a one-block median recency, 25
trailing swaps, 19 routing recipients, and a median model score of 11.77. The
failed selected cases had medians of ten blocks, three swaps, three recipients,
and a score of 8.26. Only 9% of failed selections had one-block recency, versus
73.16% of development actor choices.

Permanent token non-reuse compounded the clock mismatch. Only 61 of 200
selected cases retained original model rank one, and 182 pairs displaced at
least one member below the nominal same-epoch top two. This was the frozen
live-like policy and remains part of the valid negative result. A revised
policy must abstain when the original candidate is unavailable rather than
fall through to weaker names. Any cooldown or re-entry rule must be frozen from
position lifecycle, not selected after inspecting returns.

Execution diagnostics do not support a priority advantage. Across 242 sampled
5EB1 openings, all transactions were legacy type 0, paid base fee with no tip,
and had no max-priority field. Transaction position had near-zero association
with exact replay return (`r=0.037`), and 58 of 65 deduplicated positive-replay
cases had no prior same-block swap. The sampled opening calldata was also the
same exact-input-single, self-recipient V3 1% construction for winners and
losers. Gas changed the exogenous mean from -7.23% gross to -8.87% after gas,
so execution cost is material but cannot explain the negative gross result.

The positive actor-conditioned and failed actor-free cohorts are not cleanly
contemporaneous. Only one of 29 age-conditioned and three of 50 composite
cases occur by the failed cohort's final block, 6,270,392. This leaves actor
trigger timing and chain regime confounded with pool selection. The next test
therefore starts only after a new 500-block quarantine, excludes all prior
evaluation tokens, applies a public-state gate, and measures an explicit
additional-block latency sensitivity. These diagnostics are hypothesis
generation only and cannot rehabilitate the failed result.

## Frozen Strict-Gated V2 Cohort

The post-hoc trigger hypothesis is preregistered in
`config/searcher-public-gated-evaluation-v2.json` (SHA-256
`e77f2d788751115739d71a6f4c773b0a881ca0704a5979a6d1d6860e0a27cb56`).
It gates on pool age at most 45 blocks, last-swap recency at most three
blocks, at least two trailing swaps, and 100% trailing buy share. It forbids
threshold weakening and rank fallback. The selected member is the original
highest-score gated token; the matched control is the original highest-score
token failing at least one gate.

The formal actor-free selector is bound to that preregistration and to the
frozen model, exogenous database, and failed-v1 token quarantine. It emitted
150 pairs and 300 unique tokens from blocks 6,319,692 through 6,790,392. Of
5,195 considered scheduled epochs, 5,044 had no gated member and one reused
the original control; all 5,045 correctly abstained without fallback. The
remaining 5,640 epochs were not inspected after the fixed 150-pair stop rule.

Selected pools have median age 25 blocks, recency two blocks, four prior
swaps, three routing recipients, and frozen-model score 12.46. Controls have
median age 101, recency one, six prior swaps, five recipients, and score 12.06.
This is a feature-distribution check only. The cohort manifest SHA-256 is
`7596fb4b1ae8d6f29742d049142deab8ca270b748430b354e1a8c562f09bfa92`;
the selection report is
`f4725ad50d5f09c4ce07f49ccf8a5117a0836ab9592cfc160ba1dde2d4bcae5c`.
No v2 entry, exit, price, or return result has been queried yet.

That pre-result statement is retained as cohort provenance. The exact V2
results below supersede it operationally.

## Strict-Gated V2 Exact Result

Historical Chainlink coverage was causal and usable for 103 of the 150 frozen
pairs. The other 47 pairs form one contiguous later tail, from decision block
6,566,592 onward, and were excluded before execution without replacement under
the frozen measurement policy. This 31.3% right-censoring means V2 can test the
measurable early segment but cannot support a full-period production claim.

The promotion-eligible delayed replay entered at the original decision block,
one complete block after the `b-1` feature cutoff, and exited at decision plus
100. Of 206 entries, 205 completed and one control buy reverted; the latter was
charged as a total loss. All 205 required exits completed with no setup,
measurement, sell-revert, or zero-output failure. All 103 matched pairs were
therefore included.

| Delayed metric at `b100` | Frozen result | Requirement | Pass |
| --- | ---: | ---: | ---: |
| Selected after-gas mean | -4.15% | greater than 0 | No |
| Selected clustered 95% interval | -14.30% to +6.66% | lower bound greater than 0 | No |
| Selected median | -8.00% | greater than 0 | No |
| Selected leave-best-five-out mean | -13.04% | greater than 0 | No |
| Matched after-gas delta | +22.70% | lower 95% bound greater than 0 | Yes |
| Matched-delta clustered 95% interval | +10.74% to +35.92% | lower bound greater than 0 | Yes |

The controls lost 26.85% after gas on average. The public gate therefore has a
large, statistically robust relative pool-selection effect, but its selected
pools still have negative absolute expectancy under the frozen fixed-notional
and fixed-horizon rule. Only 22 of 103 selected cases were positive after gas.
The primary V2 mechanism fails promotion.

The non-promotion-eligible timing diagnostic entered one block earlier at the
causal cutoff while preserving the same tokens and decision-plus-100 exits. It
also produced 205 complete entries, the same one control buy revert, and 205
complete exits. Buying earlier improved selected mean return descriptively by
3.57 percentage points, from -4.15% to -0.58%, but did not repair the typical
or robust result: median was -7.54%, the clustered 95% interval was -12.42% to
+12.43%, and leave-best-five-out mean was -11.77%. Its matched delta remained
strong at +25.52%, with a +12.15% lower clustered bound. Speed affects some
right-tail cases but is not the missing standalone edge.

The exact audit chain is frozen in
`config/searcher-public-gated-exact-replay-freeze-v2.1.json` (SHA-256
`554ec4c86475aee4002221a960300865ff3ff4f591b6fc1f42b58e34a311fae3`),
the pre-exit delayed amendment (SHA-256
`42dca601e2318464d175bc5914d9a6f29e32ff279322fb0e6b08503f78bc40c6`),
and the pre-exit immediate diagnostic amendment (SHA-256
`db79e11f47d2982241774eea64ad7d13eab6ea8347e47e642fd17195cc2b0520`).
The delayed evaluation SHA-256 is
`b2b97cb918b449d0da67cf347bca92609124fc36c3e23de3d55c4874f95c3194`;
the immediate diagnostic evaluation is
`fadafd672ca29cf3ed5f6ef94a17d2121633bb0b2e65f0076e11720f4d9e44a8`.

## Promotion Status

Production profitability is not proven. The first actor-free exogenous
replication failed all four absolute-return requirements and narrowly failed
the matched-delta uncertainty requirement. V2 then passed the relative-ranking
requirement decisively but again failed every absolute-return requirement;
eliminating one block of latency did not change that conclusion. The remaining
mechanism gap is absolute abstention/regime and potentially state-dependent
exit policy, not transaction priority alone. Any extension derived from these
outcomes is exploratory and must be frozen and evaluated on later disjoint
tokens before a prospective read-only shadow run.

## Frozen Established-Attention V3 Protocol

V3 is preregistered before formal cohort materialization or any V3 execution
or return query in `config/searcher-established-attention-evaluation-v3.json`
(SHA-256
`4a44095b73e0b2e5d9bfc63d7007eeea59c210d0f4b2de9ee53bfb4eb2a5d56f`).
Every V1 and V2 outcome is development-only for this purpose.

The new hypothesis corrects a mismatch between the actor fingerprint and V2.
The actor-selected development pool had median age 199 blocks, 25 trailing
swaps, 19 routing recipients, and one-block recency. V2 instead capped age at
45 and produced medians of four swaps and three recipients. V3 tests an
established-pool attention burst: age at least 102 blocks, recency at most
three, at least ten trailing swaps, at least nine distinct routing recipients,
and buy share at least 67.03%.

Those values are frozen actor-choice quantiles, not V2-return thresholds. The
compound rule appears in 3,431 of 8,845 actor choices (38.79%) but only 9,432
of 1,172,481 skipped development alternatives (0.80%), for a descriptive odds
ratio of 78.14. Prevalence remains substantial in both chronological halves:
1,555 of 4,423 early choices and 1,876 of 4,422 late choices. This establishes
an actor-choice mechanism fingerprint, not profitability.

The disjoint test begins no earlier than block 6,790,893, excludes every
development, V1, and V2 selected/control token, forbids rank fallthrough and
threshold weakening, and takes the first 200 valid chronological pairs. A
count-only actor-free feasibility scan found 2,740 later scheduled epochs and
686 unique gate-passing tokens before prior-evaluation quarantine; no V3 price,
execution, exit, or return was queried.

V3 uses a fixed `0.014 WETH` entry and measures exact WETH return after twice
historical base-fee gas. This avoids inventing historical USD values after the
Robinhood-chain Chainlink feed became stale. It is a valid quote-denominated
expectancy and price-impact test, but a production USD-sizing claim still
requires a separately frozen historical ETH-USD sensitivity.

Full exits at decision plus 100 are primary. Decision plus 150 is frozen as a
non-promotion diagnostic because transfer-reconciled `5EB1` inventory closure
clusters near 157 blocks, while existing B250 results are negative. Only B100
can pass V3 promotion; B150 may generate a later disjoint hypothesis but cannot
rescue a failed primary result.

## Established-Attention V3 Exact Result

The formal cohort contains 200 pairs and 400 unique tokens from decision
blocks 6,791,092 through 7,007,392. Exact fixed-notional entry replay completed
396 of 400 entries; four control entries had market failures and were charged
as total losses without exits. Exact exit replay then completed 791 of 792
required exits. One selected B100 sell reverted and was charged as a total loss.
There were no infrastructure or measurement failures, so all 200 matched pairs
were included at both horizons.

| Primary metric at `b100` | Frozen result | Requirement | Pass |
| --- | ---: | ---: | ---: |
| Selected after-gas mean | -2.03% | greater than 0 | No |
| Selected clustered 95% interval | -6.87% to +3.78% | lower bound greater than 0 | No |
| Selected median | -2.40% | greater than 0 | No |
| Selected leave-best-five-out mean | -6.37% | greater than 0 | No |
| Matched after-gas delta | +3.99% | lower 95% bound greater than 0 | No |
| Matched-delta clustered 95% interval | -2.66% to +10.92% | lower bound greater than 0 | No |

Selected cases were positive in 76 of 200 B100 pairs. Controls averaged -6.02%
after gas, so the established-attention gate improved relative selection but
did not produce positive absolute expectancy. The primary V3 mechanism fails
every preregistered promotion requirement.

At the non-promotion B150 diagnostic, selected mean improved to -0.74%, median
was -2.37%, the clustered interval was -5.87% to +5.15%, and leave-best-five
mean was -5.14%. The matched delta increased to +10.98%, with a +3.04% lower
clustered bound. B150 therefore strengthens the evidence that the gate avoids
worse pools over this horizon, but selected absolute expectancy remains
negative. The within-selected B150-minus-B100 mean was +1.29 percentage points,
its median was effectively zero, its clustered interval crossed zero, and its
leave-best-five mean was negative. A universal longer hold is not supported.

The pre-execution freeze bound evaluator SHA-256
`05490bdf83018120682dd00f9f05bf6f688b0818253c8fd94d7105d701e7fcf2`.
The first evaluation attempt aborted before computing aggregate statistics
because that evaluator incorrectly required every case to be a V3 AMM pool,
while the frozen experiment intentionally contains 38 V2-pool and 362 V3-pool
cases. The compatibility correction only requires each exit AMM version to
match its entry; it did not alter arithmetic, data, policy, horizons, or
thresholds. The corrected source SHA-256 is
`e1b634174dc87c612079b08f07eb40be7df500229c3b3d679ce84fd8263b914a` and
its focused tests pass 8 of 8. This sequence is recorded after the result in
`config/searcher-established-attention-evaluator-correction-v3.2.json`.
Because the original freeze forbids implementation-hash changes, the corrected
run could not promote even if it had passed; in fact its frozen metrics fail.

The exact exit report SHA-256 is
`e634d1a9450e687a14f61c2cfe955674408d452ab404e8783fa90cfac72fe4d3`,
the 586-block historical fee index is
`0954c8f7ae4d43e8e3e756b350724dba0486fd68d6e45f4c047130ee6cc1e74c`,
and the evaluation is
`a156e98ffbfc0465050074fcf4eea8a2f6a9c200a6ddefb6fc81c927e96239e4`.

## Current Conclusion

Production profitability is not proven. Across three disjoint actor-free
tests, public-state selection repeatedly beats contemporaneous alternatives,
but fixed-horizon selected returns remain negative after exact execution and
gas. The unresolved mechanism is absolute abstention and conditional inventory
management, not simply copying actor choices, adding transaction speed, or
holding every selected pool longer. Any next strategy must be derived in a
development partition, frozen, and tested on later disjoint tokens before a
prospective read-only shadow run.

## Repeat-Selection Mechanism Research

Transfer-reconciled inventory episodes for the most active development actor
show a stable conditional-sizing fingerprint. Across 7,312 self-financed closed
episodes, one-buy episodes lost 4.27% in aggregate and had a -4.55% median.
Episodes with five or more buys returned 17.79% in aggregate, had a +7.95%
median, and remained +15.28% after removing the five best episodes. The usual
buy size was exactly 0.01 WETH. This is actor behavior evidence, not a public
wallet-following signal.

The actor-free public state around repeated actor choices also intensified
monotonically. The first eligible choice had median public-model rank two, 13
trailing swaps, and ten routing recipients. By the fifth choice, medians were
rank one, 60 swaps, 38 recipients, and 47 elapsed blocks. Episodes associated
with five or more eligible choices returned 18.51% in aggregate with a +8.08%
median, and the direction held in both chronological halves. Inventory closed
about 154 blocks after the last eligible choice regardless of the number of
earlier choices. These observations generated two actor-free hypotheses:
persistent public leader confirmation and a fixed expiry approximately 150
blocks after confirmation.

The frozen public replica observed the full public ranking every ten blocks,
used only swaps through the previous block, and required the same global rank
one token to pass the established-attention gate five times in a trailing
50-block window. Entry was fixed at the first five-confirmation threshold and
exit at `b150`. The contemporaneous control was the highest-ranked unused token
that failed at least one gate. Token reuse and rank fallthrough were forbidden.

An adapter audit caught that the first materialized cohort retried candidates
after an unavailable control and included one sixth-confirmation entry. That
violated the frozen one-shot timing rule. No exact result had been queried. The
selector was corrected to consume each token's first threshold before control
matching. The corrected scan produced 38 first threshold crossings, 31 matched
pairs, one previously used selected token, and six previously used controls;
the seven unmatched crossings permanently abstained. The corrected selection
manifest SHA-256 is
`f6693a5ad61a2bbd2fa0f717670e2fdb7184146cf0b1272e07200bc302460cbd`.

## Repeat-Confirmation Development Result

All 62 fixed 0.014 WETH buys acquired tokens. Sixty-one entry diagnostics
completed fully; one control's optional immediate diagnostic sell reverted
after its buy and token approval succeeded. A frozen measurement correction
preserved that exact acquisition for the separately specified delayed exit
instead of deleting its pair. At `b150`, 60 exits completed and two sells
reverted, one selected and the audited control. Both reverts were charged as
zero proceeds plus attempted gas. There were no infrastructure or measurement
failures, so all 31 pairs remained included.

| Development metric at `b150` | Exact result | Robust requirement | Pass |
| --- | ---: | ---: | ---: |
| Selected after-gas mean | +29.69% | greater than 0 | Yes |
| Selected clustered 95% interval | -8.27% to +86.86% | lower bound greater than 0 | No |
| Selected median | -0.79% | greater than 0 | No |
| Selected leave-best-five-out mean | -9.05% | greater than 0 | No |
| Matched after-gas delta | +37.61% | greater than 0 | Yes |
| Matched-delta clustered 95% interval | -2.78% to +94.44% | lower bound greater than 0 | No |
| Matched-delta median | -3.31% | directionally positive | No |
| Matched-delta leave-best-five-out mean | -5.74% | robust to best cases | No |

The selected mean is dominated by one +734.19% after-gas case. Fifteen of 31
selected cases were positive and 16 were negative. Removing only the best case
reduced selected mean from +29.69% to +6.21%; removing the best five made it
decisively negative. Controls averaged -7.92%, so the signal again identifies
better pools in relative terms, but the matched median and robust tail-removal
statistics remain negative.

Chronology does not repair the result. The earliest 15 pairs had selected mean
+12.08%, median +1.64%, leave-best-five mean -16.42%, and clustered lower bound
-12.26%. The latest 16 had mean +46.21%, median -2.13%, leave-best-five mean
-26.23%, and clustered lower bound -19.61%. Both halves therefore depend on
right-tail winners, and typical performance deteriorated in the later half.

The exact freeze chain is
`config/searcher-repeat-confirmation-exact-development-v1.json` (SHA-256
`10ecc91def59b4409a8442990ca35f425c9fc8ad8a6fff381b23d03d34045bc2`),
the post-buy diagnostic semantics correction (SHA-256
`540ffd82a6bd4d379c108d3d2fe524fad8d8813488eda43625e483b13e65c032`),
the pre-exit manifest freeze (SHA-256
`e27915aa3ef6d6918544a170e9c57a703ffbcb6dc540d0774c5ab72a366d4a68`),
and the chronology reporting amendment (SHA-256
`a705c9179c2c2956c5cb96c2db29ecd93026942d684ec6b81e96d84759e05445`).
The final evaluation SHA-256 is
`d59d96f8dbcc734dd9fa4191e0dbcf43f4674e04954bf7f663b94fbef575fdf6`.

Repeat public leader confirmation with a universal `b150` exit is rejected as
a standalone mechanism. It is not eligible for later disjoint replay or a
prospective shadow run. The later block runway remains unqueried and should be
reserved for a materially different mechanism frozen after development, most
likely one that separates conditional inventory continuation and exit state
instead of converting every fifth confirmation into a fixed hold.

## Conditional Public-State Exit Development Result

The next development-only experiment kept the same 31 repeat-confirmation
entries and contemporaneous controls, then replaced the universal `b150` exit
with four policies frozen before any dynamic exit query. Two policies exited
after two or three consecutive public-gate failures, capped at 150 blocks. Two
exited after 50 or 100 blocks without a gate-passing interval containing a new
swap, capped at 300 blocks. Unchanged polling could not reset an expiry.

For causal separation, each pair's exit offset was derived from the selected
pool's public state only and applied unchanged to its control. Exact isolated
fork replay produced 236 unique exits for 248 pair-policy assignments. Of
those, 228 completed and eight deterministic sells reverted; reverts were
charged as zero proceeds plus attempted gas. There were no infrastructure or
measurement failures, so all 31 pairs were included for every policy.

| Frozen policy | Selected mean | Selected median | Selected leave-five | Selected lower 95% | Matched mean | Matched leave-five | Matched lower 95% | Pass |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Gate break after 2 | +16.09% | +0.48% | -6.25% | -5.91% | +22.01% | -3.90% | -2.58% | No |
| Gate break after 3 | +19.10% | +0.44% | -7.83% | -5.72% | +25.43% | -4.87% | -2.00% | No |
| Activity expiry 50 | +30.41% | +0.22% | -9.13% | -6.92% | +37.72% | -6.34% | -3.51% | No |
| Activity expiry 100 | +28.64% | -2.13% | -15.27% | -11.76% | +38.35% | -11.22% | -7.21% | No |

Every policy failed both selected and matched leave-best-five robustness and
both clustered-bootstrap lower-bound requirements. The three shorter policies
had slightly positive pooled selected medians, but the two-event gate break and
50-block expiry had negative late-half medians. The three-event gate break was
the closest chronological result: early and late selected medians were both
about +0.4%, yet its selected and matched leave-five means were -7.83% and
-4.87%. This is still a right-tail lottery, not robust expectancy.

The exact pre-evaluation freeze is
`config/searcher-conditional-exit-exact-development-v1.2.json` (SHA-256
`e2186ffade95c22dd6eda2a9f4787e78af5b4e45e8a67d3256ec3e9cad8b71fb`).
It binds the evaluator source SHA-256
`64a4e942b09dabbbb009110256cc07169c96811c20b36cab3dab7f5e223d59fc`,
the 236-case exact exit report, and the 149-block historical fee index before
return computation. The final evaluation SHA-256 is
`867352caac2a28cac8a79e092e6e44933047482c3bcf9caccac159932d88b9c8`.

All four conditional-exit policies are rejected. None is eligible for later
disjoint replay or prospective shadowing, and the later token runway remains
untouched. The surviving research conclusion is narrower: observable public
state can rank pools relatively and identify rare large winners, but this
experiment still does not show a robust rule for absolute entry plus inventory
management after exact execution costs.

## Actor Execution And Inventory Reconstruction

The next consumed-development analysis reconstructed every actor-origin buy
and sell inside all 23,770 transfer-reconciled inventory episodes. It joined
only successful outgoing actor transactions from complete public transaction
caches, attributed swaps by exact transaction hash, and measured intervening
pool flow after excluding those actor-origin hashes. All 23,770 episodes were
reconstructed, with zero unmatched opening buys and zero quote-spend
mismatches. This is descriptive mechanism research, not an actor-following
strategy or an independently replayed return.

Transaction construction is not the primary separator. Four actors almost
always used one buy per episode. The fifth actor, `0x5eb1...421e`, produced the
only substantial staged-inventory sample: 3,668 multi-buy episodes and 9,512
add intervals. Its one-buy episodes returned -4.27% on capital with a -4.55%
median. Its 783 episodes with five or more buys returned +17.70%, had a +7.95%
median, remained +15.18% after removing the five best episodes, and were
positive in both chronological halves. This establishes an actor-specific
behavioral fingerprint, but buy count alone is post-entry and cannot be used as
a causal public signal.

The important separation is price direction and intervening public activity.
For this actor, 1,795 averaging-up episodes returned +17.19% on capital, had a
+5.29% median, and remained +15.56% after removing the five best. The 247
averaging-down episodes returned -11.82%, had a -14.60% median, and remained
-14.78% after tail removal. Mechanical multi-transaction episodes with no
external swap between any additions had a -3.56% median and -1.64% tail-removed
return. By contrast, the 601 averaging-up episodes with net external buying
before every add returned +13.65%, had a +2.87% median, remained +10.77% after
tail removal, and improved from the early to late chronological half. The
broader 1,792 non-mechanical averaging-up episodes returned +17.23%, had a
+5.30% median, remained +15.60% after removing the five best, and had +17.19%
and +17.28% capital returns in the early and late halves.

This isolates a plausible mechanism: pyramid into a pool only while public
order flow and the actor's realized fill path confirm rising price; do not
average down. It does not yet prove that the mechanism can be reproduced. Of
9,512 add intervals, 5,812 occurred within at most one block. The median
interval was one block, the 75th percentile was ten blocks, and the median
number of intervening external swaps was one. A 15-30 second poller therefore
cannot represent the observed decision cadence. The actor also usually closed
the candidate subset about 153 blocks after its final buy, but that timing is
again descriptive and includes a very long outlier.

The full report remains on T7 at
`data/research/searcher-execution-mechanisms-v1.json`; its SHA-256 is
`f4a2f8a6ce447a603373f209de91f60ff0180756c1be4c82025548945f8d7622`.
The analyzer source SHA-256 is
`2bcc273308fd5e6abfeb959bc00bcd3cac0f63412b2b437121e1960ea64f5923`,
and its focused tests pass 4 of 4.

No mechanism is promoted from this reconstruction. The next development-only
test must remove the actor entirely: define an initial public-state probe,
replay fixed-notional additions after causally observed non-actor flow and
rising pool price, impose an explicit tranche cap, and compare same-block or
one-block-delayed execution against matched skipped pools. Only a rule that
survives exact costs, chronological splits, and tail removal can be frozen for
the untouched later token runway.

## Actor-Free Public Pyramiding Development Result

The actor-free follow-up used the already consumed 31-pair repeat-confirmation
development cohort. It read no actor identity or return artifact. Public swap
deltas established a pre-entry price reference, and additions required strict
net buying, a final buy in the observation interval, at least one routing
recipient, price at least 5% above the entry reference, and price at least 1%
above the previous addition reference. Each decision used state only through
`b-1`, executed at `b+1`, allowed at most four additions, and reserved five
fixed 0.014 WETH tranches per case. Untriggered capital remained idle cash.

Two latency variants applied the identical rule. The one-block observation
variant added in 24 of 31 selected cases and 11 controls; the ten-block variant
added in 23 selected cases and nine controls. Across both policies there were
190 add assignments and 181 unique case/block executions. Exact isolated forks
completed all 181 acquisitions without a market, infrastructure, or
measurement failure. The 124 policy exits deduplicated to 96 exact exits: 94
completed and two deterministic sells reverted. Both reverts received zero
proceeds plus attempted gas. Historical gas used twice the exact block base fee.

| Policy | Selected mean | Selected median | Selected leave-five | Selected lower 95% | Matched mean | Matched median | Matched leave-five | Matched lower 95% | Pass |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| One-block public pyramid | +10.12% | -3.47% | -9.71% | -8.27% | +13.30% | -1.68% | -7.19% | -5.60% | No |
| Ten-block public pyramid | +3.40% | -7.15% | -14.26% | -13.47% | +5.84% | -6.96% | -12.96% | -11.87% | No |

The one-block policy had ten positive and 21 negative selected cases. Its early
half selected mean was +0.30% with a -9.69% median; its late-half mean was
+19.32% with a -3.09% median. The ten-block policy was worse: its early-half
selected mean was -11.15% with a -14.58% median, and its later +17.04% mean
still had a -1.57% median. Both policies therefore remain dominated by a small
right tail. Public pyramiding improves relative exposure to rare winners but
does not make the initial probe population robustly profitable.

The pre-result freeze is
`config/searcher-staged-entry-exact-development-v1.json` (SHA-256
`a71ba5efb2ad0ce4abf67eb7312346c9758e69c7856b0ff1c8dc6a1ef3e25aeb`).
It accidentally recorded chain ID 46630 instead of the chain ID 4663 already
bound by every source artifact. The fail-closed exit builder caught this before
exit-manifest construction or exit queries. The metadata-only amendment is
`config/searcher-staged-entry-exact-development-v1.1.json` (SHA-256
`8c77131e89e18c39caecd0c04c162e35143f5585c119494e1d3d400abacbe557`);
it preserves the original freeze hash and changes no source, cohort, feature,
threshold, timing, accounting, evaluation, or promotion rule.

The final add report SHA-256 is
`f6205d89f87221ac56987788efae311c4017f5c77d8884e37e6a1368ab0eb8a3`,
the exit report is
`9fd78da2d7209c7ed493a24e6d9b56a916a00e23e91738c6ba16687dcd979d48`,
the 272-block staged fee index is
`f24b05981591128800332530ad4f8895bb9a084eb205c76713906ce908b2acac`,
and the evaluation is
`73d92d2c7074d4b6307b709e486e7d8992ade23a311c2362f61c8ab4dc9b552f`.

Both public-pyramiding policies are rejected. The preregistered cumulative
own-impact stress was a prerequisite only for a policy that passed development,
so running it now would spend RPC without changing eligibility. No later token
or prospective data is queried. The remaining research target is earlier
absolute abstention: identify causal pre-entry state that separates the pools
in which successful searchers later pyramid from the much larger set of losing
one-buy or averaging-down episodes, then validate that selector independently
of post-entry wallet behavior.

## Pre-Entry Abstention Result

The actor-specific abstention follow-up was preregistered in
`config/searcher-preentry-abstention-development-v1.json`. It bound the source
and analyzer hashes, causal feature set, chronological 50/25/25 episode-time
split, 500-block embargo, unseen-token exclusions, validation-only model
selection, deterministic token-cluster bootstrap, and a frozen score threshold
of 500. Validation labels selected the model without reading any test label.

The final report contains 7,257 analyzed episodes: 3,656 train, 1,781
validation, and 1,820 test episodes spanning 2,479, 1,042, and 1,148 tokens.
Score AUC was 0.586 in train, 0.499 in validation, and 0.557 in test.
Validation selected 129 episodes and produced a +589 basis-point precision
lift, but its token-cluster bootstrap lower bound was -51 basis points. The
frozen test selected 156 episodes with 27 target hits and a +396 basis-point
precision lift, below the preregistered +500 basis-point gate; its bootstrap
lower bound was -178 basis points.

Selected test episodes had +19.56% capital return and +0.47% median return, but
the result was unstable: leave-best-five return was +6.06%, early-half median
was +1.425%, and late-half median reversed to -1.465%. The rule failed its
validation uncertainty, test lift, and late-period robustness gates. It is
rejected and will not be tuned on the consumed test set. No actor-free replay is
authorized from this selector.

The production report is
`data/research/searcher-preentry-abstention-v1.json` on T7 (SHA-256
`e1abf84e9b624061fed59adf87a028718b05248b47b36c557cca8e7c4befa3a6`).
The preregistration SHA-256 is
`c9b1b95a773612a9fffe7fe1c9326e53d8286176c6efc135c5b3fb66b968b31b`,
and the bound analyzer SHA-256 is
`2a9a9a433af8aa4171216300cd84fa4d885f900529e4e07e9112b61005090862`.
