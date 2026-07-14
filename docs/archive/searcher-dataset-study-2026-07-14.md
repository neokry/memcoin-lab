# Historical Searcher Dataset Study

Research date: 2026-07-14

## Question

Does the full Robinhood Chain memecoin history contain recurring automated
participants, are any of them profitable, and can their activity support a
causal public strategy?

Recurring automated participants are clearly present, and four of the first
five deeply inspected direct EOA candidates have positive observed cash PnL
after swap-transaction gas. Their activity does **not** validate delayed
copying. In the exact fixed-$25 cohort, searcher-presence rules remain negative
without the largest outlier, and entries following the five inspected entities
lose heavily at the existing decision latency.

This study is read-only. It does not connect a wallet, handle keys, construct or
broadcast transactions, or automate trading.

## Full Dataset Coverage

The resumable index scans the complete existing first-300,000-block activity
window for canonical-WETH pools:

| Coverage | Count |
| --- | ---: |
| Factory WETH pools | 69,499 |
| WETH pools with swaps | 66,647 |
| Indexed swaps | 8,673,631 |
| Buy swaps | 4,837,137 |
| Sell swaps | 3,834,078 |
| Ambiguous swaps | 2,416 |
| Distinct swap transactions | 8,624,022 |
| Distinct indexed recipients | 333,705 |

Early activity is anchored to each pool's first observed swap, not its factory
creation block. This avoids calling a pre-created but inactive V3 pool a late
launch entry. The materialized early-buy table contains 2,226,462 buys in the
first 9,000 blocks of 66,614 pools.

Median sampled chain cadence from block 500,000 through 7,000,000 is about 120
milliseconds per block. The mean is about 155 milliseconds because genuine
chain pauses are retained. Therefore the 600, 3,000, and 9,000 block windows
are roughly 1.2, 6, and 18 minutes at the median cadence, but all research
artifacts preserve block units.

## Recurring Early Recipients

| First-swap window | Recipients | At least 3 pools | At least 10 pools |
| --- | ---: | ---: | ---: |
| 600 blocks | 78,946 | 24,002 | 9,723 |
| 3,000 blocks | 121,292 | 43,431 | 17,985 |
| 9,000 blocks | 160,455 | 62,932 | 27,636 |

Recurrence alone is common and is not evidence of skill. It can represent a
router, contract, relayer, spammer, allocation recipient, or systematic trader.

The top 100 recipients in the 3,000-block window received targeted historical
bytecode checks and 1,993 sampled transaction-origin checks:

- 81 recurrent direct-EOA candidates.
- 18 contract recipients.
- 1 EOA recipient whose sampled transaction origin consistently differed.

Several direct EOAs interact through standard Uniswap V3 selectors and enter
thousands of pools. Their median early buy is generally about 0.01-0.05 WETH,
so the leading candidates are not one-wei dust artifacts. The largest direct
candidate entered 13,238 pools with a median 0.0293 WETH buy and median
77-block launch delay.

## Searcher Presence Is Not An Entry Edge

Two simple causal features were evaluated on all 300 exact fixed-$25 cases:

- `any_prior3`: a pre-decision buyer had early buys in at least three other
  pools strictly before the decision block.
- `any_prior10`: the same rule with at least ten prior pools.

Both features use only information mined before each decision. Returns use the
existing exact entry and exit replays, historical gas, failed exits as losses,
and genuine outliers without clipping.

| Rule | Cases | 5m mean | 1h mean | 1h median | 1h mean without best | 6h mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `any_prior3` | 258 | -18.66% | +40.48% | -83.02% | -41.10% | -38.24% |
| `any_prior10` | 215 | -19.30% | +53.59% | -84.42% | -44.32% | -37.68% |

The positive one-hour means are not robust. For `any_prior10`, one winner is
84.55% of all positive PnL. The middle chronological period loses about $959
across 77 entries, while the late period appears positive only because it
contains the known +21,008% outlier. Recurrence is too broad and does not solve
the lottery-like return distribution.

## Do The Searchers Themselves Win?

The first five direct EOA candidates by recurrence received complete paginated
Blockscout normal-transaction histories. Successful outgoing transactions were
joined to exact indexed swaps by block and transaction hash. Full gas was
deducted once per indexed swap transaction.

Open inventory is valued at zero. Tokens sold materially in excess of indexed
purchases are classified as externally sourced, and all proceeds from those
tokens are excluded from conservative PnL. The index covers each pool's first
300,000 blocks, so exits after that window remain open and receive no terminal
value.

| Candidate | Early pools | Conservative PnL | Return | Closed W/L | Profit factor |
| --- | ---: | ---: | ---: | ---: | ---: |
| `0xAD38...9664` | 13,238 | -1.98 WETH | -4.00% | 105 / 1,545 | 0.62 |
| `0xFc78...E4A3` | 5,285 | +26.71 WETH | +9.53% | 1,881 / 3,636 | 1.86 |
| `0x8DC5...5562` | 4,598 | +1.35 WETH | +2.43% | 2,037 / 2,559 | 2.08 |
| `0x5EB1...421e` | 4,500 | +9.96 WETH | +5.90% | 1,609 / 3,058 | 1.79 |
| `0xaaA7...1e38` | 4,340 | +1.37 WETH | +1.93% | 1,776 / 2,566 | 1.68 |

The most recurrent address is not a valid profitable-searcher example: 11,587
tokens have externally sourced inventory under the swap-only reconciliation,
and the self-financed subset is negative. The other four are positive despite
low closed-position win rates. Including gas from every successful outgoing
transaction, an intentionally excessive upper bound that includes unrelated
activity, changes their returns only to approximately +9.52%, +2.41%, +5.81%,
and +1.92%.

Their gains are broad rather than one-jackpot artifacts. For the four positive
candidates, the largest closed winner contributes about 1.0%-4.4% of total
closed-winner gains and the top ten contribute about 7.3%-14.1%.

## ERC20 Transfer Reconciliation

The swap-only screen was followed by complete paginated public Blockscout
ERC20 transfer histories for the same five addresses. The source endpoint is
the documented [Blockscout address token-transfer API](https://docs.blockscout.com/api-reference/get-address-token-transfers).
The local cache contains 141,338 transfer rows and retains duplicate events.
Inclusive 10,000-row pagination boundaries are replaced atomically by an
exact single-block query instead of deduplicating rows without a log index.

Transfers are replayed chronologically. External inventory is consumed first
on sells, self-financed inventory is consumed first on unrelated outflows,
open inventory is worth zero, and unresolved sell proceeds receive no credit.

| Candidate | ERC20 transfers | Reconciled PnL | Return | Excluded external proceeds | Unresolved proceeds |
| --- | ---: | ---: | ---: | ---: | ---: |
| `0xAD38...9664` | 27,616 | -1.60 WETH | -3.24% | 346.61 WETH | 0.081 WETH |
| `0xFc78...E4A3` | 11,830 | +26.63 WETH | +9.50% | 0 | 0.080 WETH |
| `0x8DC5...5562` | 18,528 | +1.34 WETH | +2.41% | 0 | 0.013 WETH |
| `0x5EB1...421e` | 74,645 | +10.16 WETH | +6.02% | 0 | 0.109 WETH |
| `0xaaA7...1e38` | 8,719 | +1.34 WETH | +1.89% | 0 | 0.030 WETH |

All indexed swap tokens have transfer evidence. Four candidates remain
positive after transfer-tax receipts, external inventory, gas, and unresolved
proceeds are handled conservatively. This strengthens the descriptive claim
that profitable public searchers existed. It still does not show that a public
follower could reproduce their latency or execution.

## Entity Independence

The complete normal-transaction histories were also checked for pre-activity
funders, significant inbound counterparties, outgoing targets, pool overlap,
and synchronized timing.

- The four candidates with an observable pre-activity inbound transaction have
  four different funders. The fifth has no pre-activity inbound normal
  transaction. No pair shares a first funder.
- All five primarily call the same router,
  `0xCaf681a66D020601342297493863E78C959E5cb2`. A common public router is not
  evidence of common control.
- Nine of ten pairs share at least 100 early pools with median entry gaps of
  1-17 blocks. This confirms a synchronized launch-searcher archetype.
- `0xFc78...E4A3` and `0x5EB1...421e` are the strongest strategy-similarity
  pair: 1,969 shared early pools, 25.19% Jaccard overlap, and a median 10-block
  gap. They still have different observed funders.

The five addresses are therefore not collapsed into one entity. Independence
is not proven: internal transfers, funding hops, and off-chain coordination
remain outside normal-transaction topology.

## What They Do

The profitable candidates are high-frequency, small-notional, highly
asymmetric systems:

- They enter tens to low hundreds of blocks after first swap.
- Typical initial capital is about 0.01-0.05 WETH per token.
- Three candidates normally buy once and sell once. One commonly splits both
  entry and exit across about five swaps.
- Closed win rates are only about 34%-44%; profit factors are positive because
  winners are larger than losers.
- Holding periods are extremely short. At the 120 ms median cadence, median
  first exits range from about 1.2 to 21 seconds for four candidates. The
  slower candidate exits winners around 93 seconds on median.
- Behavior differs by entity. One cuts losing positions faster than winners;
  another takes winning exits in roughly 10 blocks and holds losers longer.
  A single universal holding rule would erase those distinctions.

This resembles systematic launch participation with rapid inventory recycling,
not manual one-token conviction trading.

## Why Copying Fails

The five candidates appear in 70 entity-case observations in the 300-case
cohort. Every entity's exact fixed-$25 one-hour follower result is deeply
negative:

| Candidate | Cases | Mean 1h return | Median 1h return |
| --- | ---: | ---: | ---: |
| `0xAD38...9664` | 33 | -83.07% | -91.29% |
| `0xFc78...E4A3` | 5 | -67.30% | -73.25% |
| `0x8DC5...5562` | 12 | -82.33% | -87.97% |
| `0x5EB1...421e` | 6 | -49.17% | -36.70% |
| `0xaaA7...1e38` | 14 | -83.72% | -86.98% |

The cohort decision occurs materially after their launch entries, and its
fixed one-hour exit does not reproduce their seconds-scale inventory policy.
Their own profitability and a follower's profitability are different
questions. Observing a searcher after it buys introduces latency and a changed
pool state.

## Chronological Reputation Also Fails

Transfer-reconciled positions were split into causal episodes. An episode
enters an entity's reputation only after self-financed inventory returns to
zero, and only if that close block is strictly before the simulated decision.
Open positions, later closes, and current-pool episodes are excluded.

| Predeclared follower rule | Cases | 5m mean | 1h mean | 1h median | 1h 95% bootstrap CI | 6h mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Any reconciled candidate present | 54 | -55.0% | -77.84% | -87.68% | -84.10% to -71.22% | -80.4% |
| Positive after at least 100 closed episodes | 49 | -55.28% | -76.26% | -86.98% | -82.82% to -69.03% | -80.03% |
| At least 500 episodes and 2% prior return | 35 | -58.53% | -72.94% | -84.42% | -80.97% to -63.89% | -76.47% |
| At least two candidates present | 14 | -56.21% | -82.28% | -86.63% | -89.38% to -73.33% | -82.86% |

The positive-100 rule has a zero bootstrap frequency of positive one-hour mean
in 2,000 deterministic whole-case resamples. Its 48 matched pairs trail
controls by 23.16 percentage points of mean one-hour return. Two-candidate
crowding trails 14 matched controls by 44.77 points.

All reputation-treatment cases occur in the exposed test period; none occur in
train or validation because these five addresses became active later. Global
selection of the five addresses therefore remains future-exposed. That limits
causal promotion, but it cannot rescue the strongly negative follower result.

The complementary positive-100 veto appears to average +48.06% at one hour
only because it retains the known +21,008% winner. Its median is -83.11%, its
leave-best-out mean is -35.77%, validation mean is -57.47%, and its six-hour
mean is -28.71%. Searcher crowding remains a useful risk hypothesis, not a
validated profitable veto.

## Current Strategy Verdict

Validated so far:

1. Recurring direct automated participants exist in large numbers.
2. Four public EOAs have broad positive transfer-reconciled cash PnL after gas.
3. Their transferable mechanics are small sizing, very early entry, rapid
   failure recognition, and asymmetric payoff capture.

Rejected so far:

1. Enter because any recurring wallet is present.
2. Enter because a globally top searcher bought the pool.
3. Use a fixed one-hour follower exit.
4. Treat high recurrence as prior skill.
5. Follow an address after it has 100 or 500 profitable closed episodes.
6. Treat multiple profitable searchers in one pool as confirmation.

Production profitability remains unproven. The evidence supports searcher
activity as a regime, crowding, and manipulation feature, not a copy-trading
instruction.

## Next Validation Gates

1. Expand entity discovery from the future-selected top five into a
   point-in-time universe selected only from prior activity.
2. Add native-value and internal-transfer funding hops before making stronger
   independence claims.
3. Test searcher crowding as a veto after controlling for total buyer breadth,
   flow, depth, pool age, and prior return. Current matching covers buyer
   breadth, recurrence, block era, split, and AMM only.
4. Replay fixed-USD entries at 100-500 block delays with exact sellability,
   historical risk evidence, gas, and failed exits. A 15-30 second poller cannot
   claim to reproduce a 1-20 second searcher edge.
5. Freeze one resulting policy before a new prospective window. The current
   300-case dataset remains development-only.

## Artifacts

- `src/research/index-searcher-activity.ts`
- `src/research/analyze-searcher-activity.ts`
- `src/research/profile-searcher-entities.ts`
- `src/research/evaluate-searcher-strategies.ts`
- `src/research/analyze-searcher-pnl.ts`
- `src/research/searcher-transfers.ts`
- `src/research/reconcile-searcher-transfers.ts`
- `src/research/cluster-searcher-entities.ts`
- `src/research/evaluate-chronological-searchers.ts`
- `data/research/searcher-activity.sqlite` on the Pi/T7
- `data/research/searcher-activity-analysis.json` on the Pi/T7
- `data/research/searcher-entity-profiles.json` on the Pi/T7
- `data/research/searcher-strategy-evaluation.json` on the Pi/T7
- `data/research/searcher-pnl.json` on the Pi/T7
- `data/research/searcher-transfer-cache.sqlite` on the Pi/T7
- `data/research/searcher-transfer-reconciliation.json` on the Pi/T7
- `data/research/searcher-entity-clusters.json` on the Pi/T7
- `data/research/searcher-chronological-evaluation.json` on the Pi/T7
