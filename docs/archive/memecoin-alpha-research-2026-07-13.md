# Memecoin Alpha Research Sprint

Research date: 2026-07-13

## Decision

Do not tune another strategy on the current quote-flow features. The existing
300-case cohort is sufficient to reject simple volume, buy-share, and leader
rules as production candidates, but it does not contain the transaction-level
features needed to test the best remaining hypotheses.

The next research family is deliberately narrow:

1. Residual momentum relative to the current Robinhood memecoin leader.
2. Growth in fixed-notional executable depth, not spot price or reported TVL.
3. Entity-adjusted buyer breadth and capital inflow.
4. Exit when those organic participation and depth signals deteriorate.

Holder, deployer, liquidity-control, sellability, wash-flow, and low-participant
price-inflation signals remain risk controls. Published work supports them more
strongly as loss-avoidance filters than as positive-return alpha.

No reviewed source demonstrates implementable, net-of-cost EVM memecoin alpha.
The purpose of the next experiments is to test a plausible mechanism, not to
encode a profitability claim from the literature.

## Local Evidence

The repository currently ranks pools using 60-second, 5-minute, and 15-minute
absolute quote flow, buy/sell flow, event count, buy share, and relative flow
rank. It does not attribute swaps to transactions, traders, funders, or wallet
clusters. This makes raw flow easy to manufacture and makes `buyFlowShareBps`
uninformative in sparse windows.

The 300-case historical cohort has the market shape expected from a lottery:

- The production-style pooled, two-times-gas report loses about $2,246 on fixed
  $25 entries, with mean return around -10% and median around -81%.
- In the broader price-age sensitivity artifact, the one-hour mean is +28.19%
  while the median is -85.03%. One +21,008% observation contributes 78.6% of
  all positive gains; deleting it changes the mean to -42.22%.
- Five-minute and six-hour means are negative. Sample excess kurtosis is roughly
  183 to 280 across the three horizons.
- Strict holder and liquidity rules pass only 9 of 300 cases. Holder
  concentration vetoes 289 cases, so a binary strict-pass optimization would
  be an underpowered nine-trade exercise.
- Twelve prior policy/horizon development configurations produced no robust
  candidate.

These extreme states are real research observations and must remain in the
data. They are not evidence of executable profit. The correct response is to
model whether independent capital and exit depth existed before the move, not
to delete the observations or let one dominate the conclusion.

## Evidence Review

### Signals with useful support

**Liquidity velocity.** A study of 655,770 Pump.fun launches finds that, at the
same bonding-curve capital level, tokens that reach the state in fewer trades
have substantially higher graduation probability. Non-bot participation also
helps. Graduation is not return and the bonding curve is Solana-specific, but
the transferable mechanism is state-normalized capital accumulation rather
than absolute volume. [Primary paper](https://arxiv.org/abs/2602.14860)

**Entity-adjusted activity.** MELT constructs 122 pre-migration features across
more than 40,000 Solana migrations. Activity features contribute most to its
forward high-risk classification, followed by bundle and concentration
features. Grouping linked accounts materially changes measured concentration.
This supports trader attribution and clustering, but its labels and launchpad
mechanics do not establish EVM return alpha. [Paper](https://arxiv.org/abs/2602.13480),
[data and code](https://github.com/git-disl/MELT)

**Attention and relative strength.** Broader crypto research finds predictive
relationships for abnormal user attention and lagged relative returns, mostly
at daily horizons in established assets. These are weak priors for launch-minute
microcaps. Any local test must residualize against the leader and market regime,
and must control for flow and return that preceded the attention measurement.
[Attention working paper](https://www.cfr-cologne.de/download/workingpaper/cfr-25-02.pdf)

**Exit deterioration.** Evidence from pump-and-dump natural experiments shows
post-pump price and liquidity deterioration and rapid reversal after coordinated
attention. It is mainly centralized-exchange evidence, but it supports testing
depth and participation decay as an exit trigger rather than assuming a fixed
holding period is optimal. [Primary article](https://doi.org/10.1017/S0022109025000201)

### Manipulation and loss avoidance

A cross-chain study of 34,988 tokens reports that 82.8% of high-return tokens
meet at least one artificial-growth heuristic. Its transaction-level checks are
directly useful as candidate penalties:

- A wallet buys and sells nearly the same token quantity within a completed
  window, allowing 2% for fees and slippage.
- At least 99% of volume comes from wallets appearing on both sides.
- Price rises more than 100% while volume grows no more than 20%, or absolute
  volume remains below $1,000.
- Buy flow is at least 90% of volume but involves no more than ten entities.

The numerical thresholds were chosen for that dataset and are starting points,
not Robinhood constants. [USENIX paper](https://www.usenix.org/system/files/conference/usenixsecurity26/sec26_prepub_mongardini.pdf),
[dataset and code](https://doi.org/10.5281/zenodo.17830943)

Deployer/funder and contract-reuse research finds serial campaigns connected by
common funding, terminal beneficiaries, transfers, and cloned contracts. Use
only history whose terminal outcomes precede the decision time. A fresh address
does not imply an independent deployer. [Serial scammers paper](https://arxiv.org/abs/2412.10993)

Raw early-wallet presence is not validated alpha. In a study of persistent
first-buyer cohorts, cohort-touched launches appeared to have much stronger
subsequent flow, but activity-matched placebo wallets had an even larger lift.
Wallet reputation therefore needs chronological construction and an
activity-matched placebo. [Primary paper](https://arxiv.org/abs/2607.02795)

### Searcher infrastructure

Paradigm's Artemis provides a useful collector -> strategy -> executor shape,
but it is infrastructure, not an alpha source. Its public strategies do not
validate memecoin selection. [Artemis](https://github.com/paradigmxyz/artemis)

Robinhood Chain documents first-come, first-served ordering. The sequencer feed
contains transactions after acceptance and ordering, so it can accelerate state
observation but does not expose an Ethereum-style public pre-ordering mempool.
An observed transaction can inform a later response, but public infrastructure
does not guarantee prepending or atomic adjacency. [Robinhood overview](https://docs.robinhood.com/chain/),
[connection endpoints](https://docs.robinhood.com/chain/connecting/),
[Nitro transaction flow](https://docs.arbitrum.io/how-arbitrum-works/inside-arbitrum-nitro)

The practical public edge is therefore better detection, state reconstruction,
routing, simulation, and abstention. Rust is not required for the research
ranker. A native feed parser or latency-critical simulator may justify Rust only
after a strategy survives historical and prospective tests.

## Hypothesis Ledger

All features are evaluated at decision time `t` using finalized observations
strictly before `t`. Entry occurs only at the first executable state after the
declared detection and processing delay.

| ID | Hypothesis and mechanism | Required features | Primary falsifier |
|---|---|---|---|
| H1 | Independent capital arriving faster than peers predicts continuation | Change in $25/$100/$250 executable depth per minute and per unique entity; net quote inflow; trades and entities required to reach each depth level | Effect disappears after fixed depth, age, and prior return controls, or fails net of costs |
| H2 | Broad organic participation is stronger than concentrated flow | Unique buyers/sellers; first-time funded buyers; net buyer count; buyer-volume HHI; median ticket; same-funder and repeat-wallet shares | Raw breadth disappears after entity clustering or an activity-matched placebo performs as well |
| H3 | Relative leader transitions contain more information than absolute momentum | Candidate residual 1m/5m/15m return, depth share, and organic-flow share versus the as-of-time leader | No stable lift versus leader-only, simple momentum, and random-eligible baselines |
| H4 | Manipulation-adjusted flow dominates raw buy share | Raw imbalance minus zero-risk, circular, repeated-amount, creator-linked, funder-linked, and router/arbitrage flow | Adjusted flow does not improve rank stability, sell success, or net return out of sample |
| H5 | Deteriorating breadth and depth provide an executable exit signal | Slopes of executable depth, net entity count, sell concentration, linked-holder selling, LP removal, and adverse markout | Dynamic exit does not beat frozen 5m/1h/6h exits after added turnover and latency |
| H6 | Ex-ante wallet/deployer reputation is useful only after confound control | Prior closed PnL, prior dead launches, prior rugs, funder graph, code cluster, activity frequency | Chronological reputation fails creator-group holdout or activity-matched placebo |

H1 through H4 are entry-ranking candidates. H5 is an exit experiment. H6 is a
secondary ranking or veto layer and must not be used until enough strictly prior
wallet history exists.

## Risk Ledger

Risk features must be evaluated separately from return features. The first pass
should estimate an acceptance frontier instead of fitting one binary threshold.

| ID | Risk control | Treatment |
|---|---|---|
| R1 | Exact historical buy-transfer-sell fails, returns near zero, or changes by caller/amount | Hard veto |
| R2 | Creator/linked party can remove most executable liquidity | Hard veto when confirmed; unknown remains a separate no-trade state |
| R3 | Mutable tax, blacklist, max-wallet, mint, pause, or proxy controls | Hard veto or explicitly isolated high-risk stratum |
| R4 | Entity-adjusted holder concentration | Continuous penalty plus a small set of predeclared veto thresholds |
| R5 | Zero-risk round trips, circular volume, repeated amounts, few-entity LPI | Continuous flow deduction; hard veto only at predeclared extreme levels |
| R6 | Prior linked dead launches, rugs, beneficiary extraction, or cloned contracts | Continuous penalty; hard veto for repeated confirmed history |

This avoids the current failure mode where conservative concentration limits
leave nine accepted cases and no statistical power. Relaxation is not free:
every threshold belongs to the recorded trial family and must be chosen on
development data only.

## Predeclared Experiment Matrix

The first implementation should expose continuous features, then run only these
four strategy families:

| Experiment | Entry score | Exit | Purpose |
|---|---|---|---|
| E0 | No trade, random eligible, leader only, and simple residual momentum | Frozen horizons | Baselines |
| E1 | H1 depth velocity | Frozen 5m, 1h, 6h | Test capital-accumulation mechanism |
| E2 | H1 + H2 entity-adjusted breadth | Frozen 5m, 1h, 6h | Test organic-participation increment |
| E3 | H1 + H2 + H3/H4 relative and adjusted flow | Frozen 5m, 1h, 6h | Test full entry ranker |
| E4 | Best development entry rule, frozen | H5 deterioration versus its fixed-horizon control | Test exit contribution |

Use monotonic ranks or a small transparent linear score. Do not grid-search
dozens of cutoffs. Record every score weight, threshold, horizon, notional,
risk frontier, cost model, and oracle variant in the trial ledger. ML is allowed
later only as a ranker or veto after these mechanisms show stable lift.

## Data Required Before E1-E4

The existing raw history preserves transaction hashes but normalized points do
not retain enough attribution. Add these as-of-time data products:

1. Transaction hash, sender, router/callee, recipient when recoverable, block,
   transaction index, log index, and canonical arrival time for every swap.
2. Per-transaction token and quote balance changes so multi-hop routes and
   same-transaction buy/sell flow are not double counted.
3. Unique trader/entity windows, ticket distribution, HHI, repeat rate, and
   net-new funded-wallet count.
4. Creator, initial holder, LP owner, V3 position controller, funder, and prior
   launch graph, built only from relationships visible before each decision.
5. Fixed-notional executable depth and immediate round-trip loss at each state,
   including V3 tick crossings, token taxes, failed calls, and fragmented routes.
6. Liquidity mint/burn and ownership-control changes aligned to the same event
   clock as swaps.
7. A dynamic as-of-time leader table based on executable depth and adjusted
   flow, with CASHCAT retained as a benchmark rather than hard-coded truth.

This is primarily an attribution backfill. More OHLCV or DEX Screener snapshots
will not answer the remaining hypotheses.

## Validation Contract

### Development

- Enumerate the full canonical pool universe, including dead and delisted pools.
- Deduplicate at token-decision level while preserving route choice.
- Use chronological walk-forward splits with feature/outcome purging and an
  embargo. Also hold out creator, funder, and code clusters.
- Compare incremental feature families E1 through E4, not only the final score.
- Use block or stationary bootstrap in chronological order. IID row bootstrap
  is not adequate for launch clusters and market regimes.
- Apply Hansen's Superior Predictive Ability or a White Reality Check to the
  full strategy family. Record all failed trials. [SPA](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=264569),
  [Reality Check](https://doi.org/10.1111/1468-0262.00152)
- Use combinatorial purged cross-validation and probability of backtest
  overfitting as development diagnostics, not as substitutes for new data.

### Promotion gate

A production-profitability claim requires all of the following:

1. One frozen policy, horizon or exit rule, notional, cost model, and primary
   mean net PnL test on an untouched denominator.
2. At least 300 token-deduplicated opportunities, at least 95% resolved, and at
   least 50 executed trades. No-trades remain zero-return denominator rows;
   unresolved exits are also reported under a conservative total-loss case.
3. Positive total net PnL and a one-sided 95% lower confidence bound above zero
   under chronological block bootstrap and block-length sensitivity.
4. Positive mean after deleting the largest winner. The largest winner supplies
   no more than 20% of gross positive PnL, the top five no more than 50%, and
   positive-gain effective breadth is at least 20.
5. At least four of six chronological group means are positive, every
   leave-one-group-out pooled mean is positive, and no group supplies more than
   half of gross positive PnL.
6. Tail-index diagnostics do not invalidate variance-based inference. Deflated
   Sharpe is secondary and must include the complete trial count and observed
   skew/kurtosis. [Deflated Sharpe](https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf)
7. The candidate beats no-trade, leader-only, simple momentum, and random
   eligible baselines after all costs, failures, taxes, and executable routing.
8. A later prospective shadow sample confirms quote accuracy, admission rate,
   exit availability, and net outcome without changing the frozen policy.

The numerical breadth and concentration limits are conservative engineering
gates, not universal results from the cited papers. They intentionally reject
lottery-like strategies that cannot be distinguished from one lucky launch.

## Rejected or Deferred Ideas

- **Raw volume, headline liquidity, buy percentage, or FDV:** manipulable and
  already unsupported by local results.
- **Category rank or screenshots:** metadata and attention hints, not execution
  evidence.
- **Copy a smart wallet:** confounded by wallet activity, funding clusters,
  allocation advantages, and response latency.
- **Copy a successful creator:** small samples and adverse creator incentives;
  only strictly prior, cluster-held-out history is testable.
- **Launch hour:** the reviewed 190-trade paper selected hours in sample and
  reported `p=0.22`; retain only as a predeclared regime interaction.
- **Solana bonding-curve thresholds or bundle IDs:** mechanisms do not transfer
  directly to Robinhood's EVM AMMs.
- **Flashbots-style frontrunning:** no documented Robinhood public builder
  market or pre-ordering public mempool. Sequencer-feed observation is already
  ordered.
- **Rust rewrite:** premature until signal quality, not JS throughput, is the
  measured bottleneck.
- **End-to-end price predictor:** unnecessary. Start with deterministic ranks,
  risk vetoes, and explicit no-trade output.

## Concrete Next Step

Freeze this document as the research specification. Then implement the smallest
attribution pipeline needed for H1 and H2: transaction/trader recovery,
entity-adjusted flow windows, and fixed-notional depth velocity. Rebuild the 300
historical cases with those features, measure coverage, and run E0-E2 only.

Proceed to H3-H6 only if E1 or E2 shows incremental development lift that
survives costs, creator/entity holdouts, tail concentration checks, and
reasonable parameter perturbations. Otherwise the evidence-driven conclusion
is that the public data does not support a production memecoin strategy.
