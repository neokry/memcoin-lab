# Searcher Edge Reverse-Engineering Protocol

Research date: 2026-07-14

## Objective

Infer observable mechanisms used by successful Robinhood Chain memecoin
searchers, reproduce those mechanisms independently, and determine whether any
survive realistic public execution and later data. The searcher addresses are
hypothesis generators. Their transactions are not copy signals.

This work is read-only. It does not connect wallets, handle private keys,
construct or broadcast orders, or automate trading.

## Separate Questions

1. **Selection:** At the instant an actor entered, how did the chosen pool
   differ from contemporaneous pools it could have skipped?
2. **Execution:** Did routing, funding mode, slippage protection, transaction
   position, or failed-attempt behavior differ between winners and losers?
3. **Sizing:** Did fixed or state-dependent position size improve the payoff
   distribution, or merely change risk?
4. **Exit and inventory:** Holding the actual entry fixed, did the actor's exit
   sequence outperform fixed block exits and simple state-based exits?
5. **Replicability:** Does a rule based only on public pre-entry state work at a
   feasible latency, fixed notional, and historical cost on later unseen pools?

Actual wallet PnL mixes all five questions and is not itself a transferable
strategy estimate.

## Causal Cutoff

The conservative primary feature set uses chain state through block `b-1` for
an entry in block `b`. A secondary fast-feed model may use transactions earlier
in block `b`, but it must exclude every log from the actor's own transaction.

The following are never pre-entry features:

- Any log in the opening transaction.
- Eventual pool death, later liquidity, or later duplicate pairs.
- The actor's realized holding period or exit behavior.
- Later candidate-searcher entries.
- Outcomes used to discover the candidate address.

Same-block pool creation and first-swap state are unsupported until creation
and initialization transaction ordering is reconstructed.

## Opportunity Sets

One choice event is one successful candidate-origin buy transaction. Choice
events include open, dead, losing, winning, and unresolved positions; closed
profitable episodes alone would create survivorship bias.

The first flow-confirmation control set includes canonical-WETH pools that were
created before the entry block, had observable swaps before the cutoff, and
were active in a frozen trailing block window. Alternatives are deduplicated at
token level. The current activity-only set is exploratory because it does not
yet prove historical liquidity, fixed-notional executability, fee tier, or
creation-transaction order.

Production-grade controls must additionally match or veto on:

- Historical fixed-notional price impact and executable depth.
- Pool age, last-swap recency, AMM version, and fee tier.
- As-of duplicate routes and known execution/risk state.
- Existing actor inventory in the token.
- Exact chain era and leader regime.

Flow velocity, buy/sell imbalance, participant breadth, concentration,
momentum, relative strength, and liquidity growth are candidate edge variables;
they are not nuisance variables to match away.

## Current Mechanism Hypotheses

These are exploratory and must be regenerated after leakage-free feature
indexing:

- **Early/priority launch entry:** earliest observable pool state and high
  transaction priority may matter for `0xaaA7...1e38`.
- **Flow confirmation:** prior flow and broader event-recipient participation
  may distinguish entries by `0xFc78...E4A3` and `0x5EB1...421e`.
- **Low-notional broad participation:** `0x8DC5...5562` may combine fixed small
  size with direct pre-wrapped-WETH execution.
- **Execution construction:** calldata samples show materially different
  exact-input/output, multicall, funding, deadline, and minimum-output policies
  across actors. These differences are not yet causal explanations of profit.

No pooled universal rule should be fit across these mechanism families without
first demonstrating common behavior.

## Validation Sequence

1. Correct exact opening-transaction attribution and all pre-entry cutoffs.
2. Describe each actor using all self-financed episodes, retaining outliers and
   reporting leave-best-out results.
3. Build contemporaneous skipped-pool choice sets from all candidate-origin
   entries.
4. Fit small actor-specific conditional-choice models. Start rule-based and add
   features in predeclared groups.
5. Learn thresholds only on the earliest history. Apply an embargo and exclude
   tokens seen in earlier splits.
6. Replay selected and matched skipped pools with identical fixed notional,
   entry timing, exit policy, historical gas, and conservative failed-exit
   accounting.
7. Attribute residual differences to entry selection versus execution and exit
   policy with counterfactual replays.
8. Freeze one mechanism only if it remains positive without its best case,
   across chronological subperiods, and under clustered uncertainty bounds.
9. Validate the frozen rule on a genuinely new prospective shadow window.

## Promotion Gate

A mechanism is not production evidence unless all of the following hold:

- Positive fixed-notional net PnL after historical costs and failed exits.
- Positive leave-best-out PnL and positive chronological subperiods.
- Positive lower uncertainty bound under token/pool clustered resampling.
- Positive selected-minus-matched-control return under common support.
- No use of future state, successful-inclusion-only labels, or address identity
  as an entry signal.
- Operational latency achievable from public infrastructure.
- Confirmation in a prospective shadow period after parameters are frozen.

Until then, production profitability remains unproven.
