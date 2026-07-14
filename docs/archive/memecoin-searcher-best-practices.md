# Memecoin Searcher Best Practices

Research date: 2026-07-13

## Scope

This note defines a read-only research and paper-trading architecture for
Robinhood Chain memecoins. It does not connect wallets, handle keys, submit
transactions, or automate trading.

The objective is not to predict every token. It is to detect the small number
of pools that acquire real, executable quote-side liquidity and attention while
rejecting pools whose apparent returns cannot be bought and sold by an outside
wallet.

## Main conclusion

A useful memecoin searcher is four systems with separate evidence:

1. A low-latency pool and state observer.
2. An adversarial token, deployer, holder, and liquidity-risk screener.
3. An executable fixed-notional simulator.
4. A chronologically valid ranking and alert system.

Pool price alone is not a strategy. A pool can display an extreme price before
it has usable liquidity, and a token can produce a valid buy quote while making
the later sale impossible. Raw extreme states should remain in the research
dataset; they become eligible entries only when the hypothetical order can be
executed under the state and information available at that time.

## Chain-specific market structure

Robinhood Chain is an Arbitrum Nitro L2 with first-come, first-served ordering.
Robinhood states that transaction arrival time, not a higher fee, determines
ordering. This removes the classic public-mempool priority-gas-auction playbook
as the starting public edge.

The documented public sequencer feed is useful for low-latency observability,
but it is not an Ethereum `eth_subscribe` log feed. A direct read-only test on
2026-07-13 returned Nitro JSON broadcast messages with sequence numbers and
base64 `l2Msg` payloads, including multi-megabyte frames. Nitro's maintained Go
client also implements requested sequence offsets, version and chain checks,
reconnect backoff, deduplication, and primary/secondary feed handling.

Implications:

- Treat the feed as the earliest ordered transaction signal, not a public
  pending-transaction auction.
- The feed does not directly provide executed receipts and logs. Deriving logs
  requires decoding and executing Nitro messages, which a full Nitro node
  already does.
- For the lean stack, use provider WebSocket heads/logs or rapid canonical RPC
  reads for executed state. Journal feed sequence and timing separately to
  measure whether a maintained Nitro relay or node would materially improve
  alerts.
- Do not hand-roll a partial Nitro decoder as a core dependency. If feed-level
  transaction decoding becomes valuable, run the version-matched Nitro relay or
  client as a small sidecar and reconcile every observation against canonical
  RPC blocks.
- Gas tuning does not buy ordering priority. The relevant latency metrics are
  provider delay, feed-to-block delay, decode time, risk-evaluation time, and
  alert delivery time.

Robinhood's public RPC is rate-limited and not recommended for production. Use
the existing Alchemy endpoint for WebSocket and archive reads, while keeping
the public RPC as a bounded fallback and cross-check. A full node is not the
next step: Robinhood documents 64 GB RAM, 128 GB recommended, and several TB of
local NVMe for a full node, with substantially more storage for archive mode.

## Search pipeline

### 1. Canonical discovery and identity

Discover pools from canonical V2 `PairCreated` and V3 `PoolCreated` factory
events. A token is its contract address; a market is its factory, pool address,
fee tier, token ordering, and creation block. Symbols, names, websites, category
screenshots, and DEX Screener labels are untrusted metadata.

Required checks:

- Recompute or query the canonical factory mapping for the pair and fee.
- Verify pool runtime bytecode and factory identity.
- Group all pools for the same token. Select routes by executable output, not
  by whichever pair has the largest reported headline volume.
- Treat same-symbol and same-name contracts as separate tokens.
- Allow only known quote assets, but value them independently. Do not assume a
  noncanonical asset named WETH or USDG is the canonical contract.
- Preserve duplicate and fake pools in raw data with explicit reject reasons.

### 2. Executable liquidity and depth

Every candidate must be evaluated at fixed economic notionals, for example
$25, $100, and $250, rather than a percentage of reserves alone. Report:

- Entry output and price impact.
- Immediate round-trip quote and round-trip loss.
- Exit output at each later strategy decision.
- Quote-side depth, reserve share, route, fee, token tax, and estimated gas.
- Liquidity added or removed since discovery and over short rolling windows.

V2 reserve math is a fast first pass, not final evidence. Uniswap V2 provides
router methods specifically for fee-on-transfer tokens; these determine output
from recipient balance changes because nominal transfer amounts can differ from
what reaches the pool. Historical V2 validation therefore needs a router-level
buy and sell simulation with balance deltas, not only `x*y=k` math.

V3 cannot be modeled from `sqrtPriceX96` and current active liquidity alone.
Liquidity is distributed over initialized tick ranges. A valid quote must cross
ticks exactly using either:

- A local tick-state implementation validated against the pool, or
- A historical fork and the deployed router/quoter behavior at the exact block.

Uniswap's QuoterV2 obtains quote results through pool swap execution and reports
the post-swap square-root price, initialized ticks crossed, and a gas estimate.
That is the behavioral standard for the V3 model. An `Initialize` event without
subsequent in-range liquidity is a price declaration, not an executable market.

### 3. Sellability and mutable token controls

Static source flags are supporting evidence. The primary test is an exact
buy-transfer-sell simulation at the historical decision block. Simulate more
than one amount and more than one ordinary caller identity because hostile
contracts may vary behavior by wallet, amount, block, or whitelist status.

Record both observed behavior and control surface:

- Buy, sell, and transfer taxes from balance deltas.
- Buy succeeds but sell reverts or returns near zero.
- Maximum transaction and maximum wallet limits.
- Trading enable/pause gates, cooldowns, and per-address restrictions.
- Blacklist, whitelist, fee-exemption, or bot-list setters.
- Owner/admin ability to change taxes or limits.
- Mint/burn authority and arbitrary balance modification.
- Proxy implementation and admin slots, delegate calls, and upgrade authority.
- External calls whose target or behavior can be changed.

One successful tiny sale is not proof of general sellability. Conversely, a
failed simulation is not automatically malicious: classify allowance, balance,
route, quoter, and infrastructure failures separately from token reverts.

Third-party honeypot APIs can be optional corroboration only. Chain support for
new networks can lag, their simulation identity may be treated specially, and
their labels cannot reconstruct historical state. Canonical archive calls and
local fork simulations remain the source of truth.

### 4. Liquidity-removal authority

Pool liquidity and removable liquidity are different quantities.

For V2, track LP-token `Transfer`, `Mint`, and `Burn` history. Attribute LP
balances to the deployer, funder-linked wallets, burn addresses, known lockers,
and unknown holders. A lock is evidence only after verifying the lock contract,
beneficiary, amount, and unlock time.

For V3, pool `liquidity()` is only currently active in-range liquidity. Track
every `Mint` and `Burn` with owner, lower tick, upper tick, and amount. Where the
position manager is used, track position NFT ownership and transfers. Compute:

- Active quote-side depth at each fixed notional.
- Share of active and nearby liquidity controlled by linked parties.
- Distance to large tick gaps and position range boundaries.
- Liquidity-addition and removal velocity.
- The result if the largest removable linked position disappears.

### 5. Deployer, funder, and holder graph

The graph should be built before ML. Useful deterministic relationships are:

- Token creator and pool creator.
- First liquidity provider and current LP or position owner.
- Native-token funder of each creator.
- Prior tokens and pools created by those addresses.
- Direct transfers among creators, initial holders, LP owners, and traders.
- Runtime-bytecode and verified-source similarity to prior launches.
- Top token holders after excluding pools, burn addresses, canonical routers,
  bridges, and other known system contracts.

Published research supports this emphasis. Large-scale studies find serial rug
pull campaigns using many addresses, recognizable funding-flow patterns, and
high contract similarity inside linked clusters. Therefore a fresh deployer
address is weak evidence of independence.

Graph outputs should remain explainable: `same_funder`, `prior_dead_launches`,
`linked_holder_share`, `linked_lp_share`, and `code_cluster_risk` are preferable
to one opaque scam score.

### 6. Flow quality and attention

Raw volume can be manufactured. Build quote-denominated flow from canonical
swap logs and retain wallet or transaction attribution where the event permits.
Useful rolling features include:

- Unique buyers, sellers, and net-new wallets.
- Quote bought, quote sold, buy/sell imbalance, and median order size.
- Repeat-amount rate and trade-size entropy.
- Same-funder, creator-linked, initial-holder-linked, and LP-owner-linked flow.
- Rapid buy/sell round trips and cyclic wallet flows.
- Volume/liquidity and volume/executable-depth ratios.
- Share of flow from routers, arbitrageurs, and repeated wallet clusters.
- Liquidity growth that accompanies buyer growth, rather than volume alone.

These are suspicion features, not ground-truth accusations. Wallet clustering
can produce false positives, and arbitrage can be healthy market activity. The
ranker should expose both raw and adjusted flow.

### 7. Leader regime

Treat Robinhood Chain memecoins as a leader-driven attention market. CASHCAT is
a research benchmark, not a permanent hard-coded leader or recommendation.
Determine the leader at each decision time using only prior observations.

Candidate features should include:

- Relative return and drawdown versus the current leader.
- Candidate share of category quote flow and executable depth.
- Migration of unique buyers and liquidity from leader to candidate.
- Whether the leader is above its own liquidity and trend regime thresholds.
- Breadth: number of other executable candidates participating.

The strategy should be allowed to emit no candidate. A no-trade regime is a
first-class baseline, not a failure of the ranker.

## Backtest contract

A profitability claim is invalid until the test satisfies all of these rules:

1. Candidate discovery, features, and leader selection use only data available
   before the simulated decision.
2. Detection latency, RPC delay, evaluation time, and alert delay are explicit.
   Entry occurs at the first achievable state after those delays, never at the
   event that triggered discovery.
3. Entry and exit use fixed economic notionals and exact route simulation.
4. V2 fees, transfer taxes, price impact, and balance deltas are applied. V3
   quotes cross historical initialized ticks.
5. Failed entries, failed exits, and routes that disappear are retained. A
   position with no executable exit receives a conservative total-loss outcome.
6. The strategy can react only to sampled or event states it would have seen.
   Intrablock highs and lows are not assumed fills.
7. Multiple pools for one token are deduplicated at the token-decision level,
   while route selection remains part of the simulation.
8. Train, validation, and test are chronological, with an embargo around split
   boundaries and launch cohorts to reduce leakage.
9. Report gross and net results, failure rates, median, quantiles, worst cases,
   maximum drawdown, exposure time, turnover, and confidence intervals. Preserve
   the raw tails; do not winsorize away extreme states.
10. Compare against random eligible entry, leader-only, simple liquidity and
    momentum rules, and no-trade baselines.

Use four explicit evidence levels:

- Level A, descriptive: spot-price lifecycle labels. Useful for market shape;
  invalid for profitability.
- Level B, executable: fixed-notional historical entry and exit quotes.
- Level C, risk-aware: Level B plus as-of-time token, holder, deployer, and
  liquidity-control vetoes.
- Level D, shadow live: alerts and hypothetical fills recorded prospectively
  without wallet or trade execution.

Only Levels C and D can support a decision about whether further trading-system
work is justified.

## Recommended architecture

```text
canonical factory logs + provider WS heads/logs + bounded RPC fallback
  -> immutable raw journal
  -> canonical pool/token/route registry
  -> ordered V2 reserve state + V3 tick/liquidity state
  -> hot-candidate enrichment
       contract/proxy controls
       creator/funder/holder/LP graph
       fixed-notional buy/sell simulation
  -> transparent feature snapshots
  -> deterministic vetoes
  -> leader-regime ranker
  -> alerts + shadow decisions
  -> delayed lifecycle and executable outcome labels
```

Operational requirements:

- Separate event ingestion from enrichment so one slow token cannot stall pool
  discovery.
- Use bounded queues, idempotent event keys, persisted cursors, and atomic
  checkpoints.
- Reconnect WebSockets with backfill from the last canonical block.
- Detect gaps and duplicates by block, transaction, log, and feed sequence.
- Keep arrival time, source time, canonical block time, and processing time.
- Query expensive archive state only for hot candidates and sampled controls.
- Store every veto with its evidence and version the feature/rule schema.
- Replay the same ordered internal events through research and live-shadow code.

## Gap analysis for this repository

Already present:

- Canonical V2/V3 factory discovery and checkpointed backfill.
- Raw and normalized AMM history with chronological event ordering.
- Lifecycle labels, V2 reserve-based impact, strict and sensitivity vetoes.
- Bounded collector/strategy/action queues and dormant paper execution.
- A large historical pool universe suitable for prevalence and lifecycle work.

Blocking a valid profitability backtest:

1. Fixed economic quote notionals with token decimals and historical quote-asset
   valuation.
2. Exact historical V2 buy and sell balance-delta simulation, including taxes.
3. V3 tick reconstruction or exact historical fork quotes for entry and exit.
4. Historical token control, creator/funder, holder, and LP/position ownership.
5. Wallet-attributed flow and token-level route deduplication.
6. A strategy evaluator that models latency, failed exits, costs, and
   chronological train/validation/test splits.

The current very large spot-price returns are expected research observations,
not evidence of achievable profit and not rows to delete. They should remain in
Level A while Levels B and C determine whether any fixed notional could enter
and later exit those states.

## Concrete validation plan

### Phase 1: execution oracle

- Select a stratified sample of V2 and V3 pools: extreme return, ordinary
  return, dead, rugged, deep, and shallow.
- Fork the archive RPC at exact historical blocks with Anvil/Foundry.
- Simulate fixed-notional router buy and immediate sell using disposable local
  fork accounts only. Record balance deltas, gas, revert data, and route state.
- Compare V2 fast math to fork results and classify every mismatch.
- Establish V3 quoter/router addresses from verified deployed contracts before
  using them; do not assume an address from another chain.

Exit criterion: reproducible historical round-trip results with explicit
failure classes for the sample.

### Phase 2: fast historical models

- Implement the V2 balance-delta/tax model and validate it against the oracle.
- Reconstruct V3 ticks from `Initialize`, `Mint`, `Burn`, and `Swap`, then
  validate sampled quotes against the oracle.
- Add token decimals, quote valuation, and fixed-notional ladders.

Exit criterion: model error distributions are measured and conservative bounds
are defined; unsupported cases stay vetoed.

### Phase 3: risk graph

- Add creator, funder, holder, LP, V3 position, proxy, and code-hash tables.
- Build explainable linked-party and prior-launch features as of each decision.
- Add token-control checks and multi-identity sellability simulations.

Exit criterion: every accepted historical entry has timestamped evidence for
sellability, mutable controls, concentration, and removable liquidity.

### Phase 4: strategy research

- Define deterministic candidate gates and a leader-regime score.
- Run chronological baselines with latency and conservative exits.
- Perform ablations by feature family and launch-time cohorts.
- Freeze rules before evaluating the final holdout period.

Exit criterion: performance survives costs, failures, holdout testing, and
reasonable parameter perturbations without depending on a few impossible
extreme-price observations.

### Phase 5: prospective shadow run

- Run alerts and hypothetical fills continuously with no wallet integration.
- Compare predicted quotes with subsequent canonical state and third-party
  market data.
- Measure feed/RPC gaps, alert latency, quote drift, and veto stability.

Exit criterion: a sufficiently long prospective sample confirms that historical
results were not caused by data leakage or historical-state reconstruction.

## Primary sources

- [Robinhood Chain overview and first-come, first-served ordering](https://docs.robinhood.com/chain/?lang=en)
- [Robinhood Chain endpoints, sequencer feed, and archive guidance](https://docs.robinhood.com/chain/connecting/)
- [Robinhood Chain full-node requirements](https://docs.robinhood.com/chain/run-a-full-node/)
- [Arbitrum Nitro whitepaper](https://docs.arbitrum.io/nitro-whitepaper.pdf)
- [Nitro broadcast client](https://github.com/OffchainLabs/nitro/blob/master/broadcastclient/broadcastclient.go)
- [Nitro feed message schema](https://github.com/OffchainLabs/nitro/blob/master/broadcaster/message/message.go)
- [Paradigm Artemis collector/strategy/executor framework](https://github.com/paradigmxyz/artemis)
- [Uniswap V2 whitepaper](https://docs.uniswap.org/whitepaper.pdf)
- [Uniswap V2 fee-on-transfer router implementation](https://github.com/Uniswap/v2-periphery/blob/master/contracts/UniswapV2Router02.sol)
- [Uniswap V3 pool event interface](https://github.com/Uniswap/v3-core/blob/main/contracts/interfaces/pool/IUniswapV3PoolEvents.sol)
- [Uniswap V3 QuoterV2 implementation](https://github.com/Uniswap/v3-periphery/blob/main/contracts/lens/QuoterV2.sol)
- [Foundry historical fork creation](https://getfoundry.sh/reference/cheatcodes/create-fork)
- [Trade or Trick? Detecting and Characterizing Scam Tokens on Uniswap](https://arxiv.org/abs/2109.00229)
- [Token Spammers, Rug Pulls, and Sniper Bots](https://www.usenix.org/conference/usenixsecurity23/presentation/cernera)
- [Serial Scammers and Attack of the Clones](https://doi.org/10.1145/3696410.3714919)
- [The Art of the Scam: Demystifying Honeypots](https://arxiv.org/abs/1902.06976)
- [Detecting rug pulls in decentralized exchanges: The rise of meme coins](https://www.sciencedirect.com/science/article/pii/S2096720925000636)

## Research cautions

- Findings from Ethereum, BSC, TON, and older Uniswap periods are priors, not
  Robinhood Chain ground truth. Validate feature distributions locally.
- Published scam percentages depend heavily on labeling definitions and sample
  selection. They justify conservative screening, not a copied base rate.
- A model trained on historical scam labels can learn chain era, router, or
  liquidity conventions instead of malicious behavior.
- Contract verification and external safety APIs reduce uncertainty but do not
  guarantee future behavior under mutable controls.
- No research result establishes that a profitable strategy exists. The stack
  is designed to reject that hypothesis cleanly if executable evidence does not
  support it.
