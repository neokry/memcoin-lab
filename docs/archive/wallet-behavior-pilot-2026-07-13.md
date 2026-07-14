# Historical Wallet Behavior Pilot

Research date: 2026-07-13

## Question

Can historical Robinhood Chain swaps identify profitable wallets and reveal
behavior that is testable before a future memecoin entry?

Yes, with an important distinction. Pool-level transaction hashes can be
resolved to initiating addresses, and closed round trips can be reconstructed.
That supports descriptive wallet research. A wallet becomes a predictive
feature only when its score uses positions closed before the later candidate's
decision time and beats activity-matched controls.

## Pilot Scope

The pilot analyzes the V2/WETH pool responsible for the largest positive
one-hour observation in the 300-case cohort:

- Pool: `0x6feC28E10C30A4dd7d8aB0B12FAA17F7D99dde36`
- Token: `0x5A9C209359DbC9E70e81724A23c8FfF777ADFefd`
- Blocks: 6,113,591 through 6,265,146
- Swap transactions: 5,625
- Distinct initiating addresses: 2,313
- Transaction attribution coverage: 5,625 of 5,625
- Receipt coverage for potentially closed wallets: 1,778 of 1,778

The reusable analyzer is `src/research/analyze-wallet-behavior.ts`. It decodes
V2 swap amounts, resolves `eth_getTransactionByHash`, and fetches receipts only
for wallets whose swap-attributed token inventory approximately closes. The
public RPC supplied the initial sample; the bounded full-pool enrichment used
the configured archive provider after the public endpoint rate-limited.

The report and resumable RPC cache are stored on the Pi/T7 at:

```text
/mnt/t7/Code/robinhood-memecoin-lab/data/research/wallet-behavior/
  outlier-v2-6fec28.json
  outlier-v2-6fec28.json.rpc-cache.json
```

No wallet connection, key, signing, transaction construction, or trading is
involved.

## Classification

The actor is the transaction `from` address. A wallet is called approximately
closed only when it has at least one buy and one sell and its swap-attributed
token amount sold is between 95% and 105% of the amount bought.

For closed WETH positions:

```text
net cash PnL = WETH received - WETH spent - full transaction gas
```

No future mark price is used. Buy-only, sell-only, externally sourced token
inventory, and open inventory remain separate classes. This prevents a
deployer allocation or an unsold bag from being mislabeled as trading skill.

## Results

| Classification | Wallets |
|---|---:|
| Closed winner | 429 |
| Closed loser | 79 |
| Open inventory | 1,002 |
| Buy only | 799 |
| Sell only | 3 |
| External inventory | 1 |

The apparent 429/508 closed-position win rate must not be generalized. Another
1,801 addresses bought or retained inventory without a comparable closed cash
outcome. They need an executable terminal mark or conservative total-loss
treatment before estimating wallet-strategy profitability.

### Closed winners versus closed losers

Robinhood Chain produced approximately 600 blocks per minute during this pool's
observed interval. Approximate medians are:

| Behavior | Closed winners | Closed losers |
|---|---:|---:|
| Entry after first swap | 44 minutes | 26 minutes |
| First exit after first buy | 19 minutes | 6 minutes |
| WETH spent | 0.190 | 0.200 |
| Buy transactions | 1 | 1 |
| Sell transactions | 2 | 2 |
| Net cash return | +67.56% | -21.81% |

The useful descriptive difference is persistence, not simply earliest entry.
Closed winners entered later on median and held longer into the pool's sustained
advance. Both groups commonly bought once and exited in multiple transactions.
About 99.8% of winning buy events delivered tokens directly to the initiating
address, so router attribution is clean for this pool.

Winning PnL was broad inside the closed-winner subset:

- Total net positive cash PnL: about 81.69 WETH.
- Largest winner: 3.96% of positive PnL.
- Top ten: 15.64% of positive PnL.
- Positive-gain effective breadth: about 161.6 wallets.

This is different from the strategy backtest's one-outlier concentration. It
shows that many actual wallets harvested parts of the move, but not that a
public strategy could identify them beforehand.

## Largest Wallet Case

The largest approximately closed winner:

- Entered 558 blocks after the first pool swap, in block 6,114,213.
- That is the exact decision block of the cohort's extreme backtest case.
- Bought twice, then sold in 12 transactions.
- Spent about 0.2181 WETH and received about 3.4566 WETH.
- Net cash PnL after gas was about 3.2381 WETH, or +1,482%.
- Retained less than 1% of its swap-attributed token purchases.
- A token-transfer check found two transfers from the pair and 12 back to the
  pair, with no unrelated transfer counterparty in the position window.

The wallet's visible pre-launch history is not a usable smart-money signal. The
first Blockscout page contains only three transactions before this pool: an
approval, a router sell, and a native transfer. It contains no prior router buy.
This is consistent with fresh or externally supplied inventory and means the
wallet could not have been ranked as a proven winner before its extreme trade.

Of the top ten closed winners, nine show earlier router buys and sells on their
first Blockscout history page. The largest winner is the exception. Prior
activity alone is still insufficient; the earlier positions must be valued and
closed before the later decision time.

## Interpretation

The pilot supports five conclusions:

1. Historical wallet attribution is technically feasible with the existing raw
   transaction hashes. The public RPC can resolve transactions; archive capacity
   is useful for bounded receipt enrichment.
2. Profitable wallets frequently scale out instead of using one terminal sell.
   Dynamic exit research should model partial exits and depth deterioration.
3. The biggest pool winner was present at the trigger block. Copying it after
   observation would introduce latency and a materially different entry state.
4. Ex-post profitable-wallet labels leak future information. The extreme wallet
   had no demonstrated prior buy-side record available at the decision.
5. Open inventory is the dominant unresolved population. Ignoring it creates
   survivorship bias and an inflated apparent wallet win rate.

## Next Validation

The production research feature should be `ex_ante_wallet_reputation`, not
`wallet_won_this_token`.

1. Reconcile ERC20 transfers for every candidate wallet so transfers, taxes,
   smart accounts, and externally supplied inventory are explicit.
2. Value open inventory at a fixed terminal decision using exact executable
   pool output; retain failed or absent exits as total losses.
3. Build wallet histories chronologically across earlier cohort pools. At time
   `t`, use only trades with closed exits before `t`.
4. Require a minimum history, positive net PnL after gas, multiple profitable
   tokens, and winner-concentration limits. One prior jackpot is not skill.
5. Cluster common funders, beneficiaries, synchronized wallets, and initial
   allocation links before counting unique winning wallets.
6. Match each reputed wallet to controls with similar transaction frequency,
   wallet age, capital deployed, and launch participation rate.
7. Test whether ex-ante reputed-wallet participation adds forward executable
   return, sell success, or drawdown information after controlling for depth,
   prior return, pool age, and entity-adjusted buyer breadth.

Until that activity-matched chronological test succeeds, winning-wallet data is
a behavioral research input and manipulation diagnostic, not a copy-trading
rule.
