# Searcher Behavior and Literature Map

Research date: 2026-07-14

## Scope

This note maps behavior observed in the Robinhood Chain wallet cohort to public
searcher/operator descriptions. A source match is not evidence that an observed
wallet uses the same private strategy, and it is never evidence that copying the
wallet is profitable. The purpose is to identify mechanisms that can be tested
from public pre-entry state without using wallet identity as a signal.

Evidence labels:

- **Direct:** the public description predicts a distinctive observed execution
  property.
- **Partial:** the behavior is compatible with the description, but other common
  bot behavior could produce it.
- **Unsupported:** no credible source was found for treating the behavior as a
  portable edge.

## Behavior Map

| Observed behavior | Literature match | Strength | Interpretation | Falsification test |
| --- | --- | --- | --- | --- |
| The research stack separates collection, strategy, and execution concerns. | Paradigm's [Artemis](https://www.paradigm.xyz/2023/05/artemis) defines collectors, strategies, and executors as separate components. | Direct architecture match | This validates the software boundary, not a trading rule. Artemis explicitly leaves opportunity logic to the strategy. | Keep execution latency and strategy quality as separate measurements. |
| `5EB1`, `8DC`, `aaA7`, and most `Fc789` samples send a route-committed Uniswap V3 `exactInputSingle` transaction. | [To Wait or To Probe](https://arxiv.org/abs/2606.00720) defines targeted search as off-chain discovery followed by a route-committed transaction, versus probabilistic search that resolves discovery on-chain. Robert Miller's [Synthetix searcher writeup](https://bertcmiller.com/anatomy_of_mev.html) similarly moves selection off-chain, refreshes it each block, and triggers a precomputed action. | Partial-to-strong architecture match | These transactions are compatible with targeted off-chain selection. Direct router calldata does not by itself prove arbitrage, a profit guard, or private information. | Trace matched successes and failures. A direct pool call with no broad pre-swap reads supports targeted selection; a custom executor scanning state before choosing a route supports probabilistic search. |
| `8DC` and `aaA7` have failed attempts tightly clustered on the same token and route, often only a few blocks apart. | [First-Spammed, First-Served](https://arxiv.org/abs/2506.01462) finds duplicate, reverted swap attempts on fast-finality chains, while [Timing Games](https://collective.flashbots.net/t/timing-games-probabilistic-backrunning-and-spam/5614) models repeated probes that execute only when a live profit condition is satisfied. | Partial | The cadence resembles retry/probe behavior, but a direct router call can also fail because of stale slippage, depleted balances, allowance, deadline, or token restrictions. It is not enough to label the wallet a probabilistic searcher. | Decode revert selectors, nonce cadence, route identity, state reads, and any custom profit condition. Compare with successful attempts immediately before and after each burst. |
| `5EB1` failed buys cover unique tokens at a fixed small notional rather than repeatedly targeting one route. | Public probabilistic-search descriptions emphasize repeated attempts against an opportunity domain; they do not predict one failed direct-router attempt across many unique directional tokens. | Weak/contradictory | This looks more like a broad off-chain candidate scanner submitting small directional probes than an on-chain route-discovery searcher. | Test whether failures share token-level safety/revert causes and whether pre-entry pool state predicts which candidates were attempted. |
| `Fc789` failures include repeated token-to-WETH exits. | Searcher operations literature stresses simulation and state-dependent execution, but repeated exits are also ordinary inventory-management behavior. | Weak | These attempts are more plausibly exit retries than opportunity discovery. They must not be pooled with failed entries when inferring alpha. | Separate entry and exit direction, trace revert causes, and reconstruct inventory before each attempt. |
| Sampled `5EB1` openings use legacy transactions with no priority tip; position is nearly unrelated to replay return. | Robinhood Chain documents [strict first-come, first-served ordering](https://docs.robinhood.com/chain/), where higher fees cannot bypass earlier arrivals. | Direct chain-mechanism match | Provider/feed latency can matter; a priority-gas strategy is not the public edge on this chain. This agrees with the observed lack of a priority-fee signature. | Measure feed/provider observation delay and sequencer arrival proxies independently of gas fields. |
| `5EB1` and most `aaA7` samples set `amountOutMinimum` to zero. | Uniswap V3's official [SwapRouter source](https://github.com/Uniswap/v3-periphery/blob/main/contracts/SwapRouter.sol) only requires actual output to be at least `amountOutMinimum`. | Direct execution match | Zero disables the router's minimum-output floor. It is a risk-tolerance/execution fingerprint, not alpha, and can worsen adverse execution. | Compare realized impact and failure rate with actors using nonzero output floors while controlling for pool state and notional. |
| `5EB1` frequently adds after price and public buy flow rise; actor-specific averaging-up episodes were profitable, but actor-free pyramiding failed robustly. | No credible operator writeup located treats public-flow pyramiding in thin memecoins as a generally portable searcher edge. Event-driven searcher articles explain trigger plumbing, not directional inventory alpha. | Unsupported | The visible adds likely combine hidden initial selection, inventory, sizing, and exit conditions. Copying the post-entry behavior follows the actor after its informational advantage and preserves the downside. | Keep the pyramiding rule rejected. Only reconsider it behind an independently validated pre-entry selector on a fresh cohort. |
| Actor-conditioned selection has positive relative lift, while exact actor-free fixed-notional replays remain negative or tail-dependent. | In [Timing Games](https://collective.flashbots.net/t/timing-games-probabilistic-backrunning-and-spam/5614), an on-chain probe proceeds only when estimated profit exceeds transaction cost plus margin. Atomic MEV searchers also close a cycle rather than hold directional inventory. | Strong conceptual mismatch | Our replicas select relatively better pools but still accept negative absolute expectancy and inventory risk. That is fundamentally different from a guarded atomic arbitrage mechanism. | Look for an observable profit guard or closed-cycle execution in traces. If none exists, classify these actors as directional trading bots and test market-regime abstention rather than MEV replication. |
| Exact historical forks, failed-transaction preservation, and token-specific simulation are required. | [Searching in TDX](https://collective.flashbots.net/t/searching-in-tdx/3902) describes modified-node state access and simulation for long-tail token behavior; First-Spammed reconstructs reverted activity from traces because logs are absent. | Direct operational match | Successful and reverted transactions need the same trace-level treatment. Receipt logs alone systematically omit the failed search process. | Add a trace corpus with deterministic raw retention, classification, and matched success controls. |

## Actor Architecture Hypotheses

These labels are development hypotheses, not promotions:

| Actor | Current best hypothesis | Main evidence against overclaiming |
| --- | --- | --- |
| `5EB1` | Event-driven, targeted off-chain directional scanner with route-committed direct execution and later inventory additions. | No atomic cycle or visible profit guard; unique-token failures do not resemble repeated route probing; public pyramiding failed actor-free. |
| `8DC` | Targeted small-notional bot with aggressive same-route retry behavior. | Direct router transactions do not perform broad on-chain route discovery; failures may be ordinary slippage or token errors. |
| `aaA7` | Early targeted entrant with clustered retries and permissive output protection. | Retry cadence alone does not identify MEV; zero minimum output increases execution risk. |
| `Fc789` | Targeted flow-sensitive directional bot with distinct inventory/exit retry behavior. | Returns are strongly right-tailed, and many sampled failures are exits rather than searches for entry opportunities. |
| `AD388` | Router automation using multicall and exact-output construction. | Aggregate replay evidence is negative; automation sophistication is not evidence of edge. |

## Main Conclusion

The source match changes the next question. We should not ask which visible
wallet action to copy. We should first determine which execution architecture
each actor actually uses:

1. **Targeted search:** opportunity chosen off-chain and route committed in
   calldata.
2. **Probabilistic search:** a transaction reads live state and proceeds only
   when an on-chain condition is profitable.
3. **Directional automation:** a scanner chooses a token, accepts inventory
   risk, and manages the position over time.
4. **Ordinary router retry:** a failed transaction is resubmitted without a
   distinct search mechanism.

The existing evidence leans toward targeted directional automation for the
largest observed actor, not atomic MEV search. That would explain why copying
public pool-selection and pyramiding behavior produced relative lift but did
not produce robust absolute profitability.

## Next Falsification Sprint

Build a read-only trace corpus for the sampled failed attempts and matched
successful transactions. For each transaction, record:

- entry or exit direction, nonce, block position, route, notional, and calldata;
- call tree and contracts read before the first swap;
- direct-router versus custom-executor path;
- revert selector/reason and last successful internal call;
- explicit state, profit, balance, or minimum-output guards;
- duplicate route/nonce cadence and success immediately before or after;
- token, pool, and quote-asset state at the prior canonical block.

The classifier must be structural and actor-blind. Only after that classifier
is frozen should we test whether a discovered public state condition predicts
successful execution and positive exact fixed-notional after-cost returns on
unseen tokens. If traces show no guarded search mechanism, the next independent
strategy branch should be market-regime and flow-quality abstention for a
directional scanner, not a searcher retry strategy.

## Source Limitations

Public searcher material disproportionately documents infrastructure,
arbitrage, and execution mechanics. Credible writeups of profitable directional
memecoin selection are scarce, and public bot repositories usually expose
transport and transaction-construction code rather than validated alpha. They
therefore cannot substitute for chronological, fixed-notional, after-cost
validation on this chain.
