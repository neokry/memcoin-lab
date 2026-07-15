# Robinhood Memecoin Lab

Read-only research and exact historical-replay tooling for Robinhood Chain
memecoins. The current validated hypothesis is an actor-independent directional
leader rule. Wallet following, searcher imitation, and the old DEX Screener
shadow protocol are retained only as historical research.

No module connects a wallet, reads a private key, signs an order, broadcasts a
transaction, or automates trading.

## Current Result

The frozen directional strategy passed a one-shot embargoed held-out evaluation
on 43 unseen-token signals:

| Measure | Held-out result |
| --- | ---: |
| Fixed-$25 after-cost return | +4.08% |
| Exact-WETH capital return | +4.09% |
| Median return | +3.34% |
| Positive / negative cases | 28 / 15 |
| Bootstrap 95% interval | +0.47% to +7.84% |
| Probability of positive expectancy | 98.49% |
| Chronological terciles | +9.77%, +1.32%, +1.36% |
| Return after removing best five trades | +1.14% |
| Maximum 20-notional bankroll drawdown | 1.99% |

This is evidence of a historical directional edge under the frozen execution
model. It is not proof of production profitability. Live observation latency,
candidate completeness, routing, concurrent exposure, operational failures, and
future-regime persistence remain unvalidated.

The pre-chain robustness gates subsequently passed: exact entries delayed by 5,
10, and 25 blocks remained positive; the frozen small-notional/cost gates
passed; all 22 adversarial Anvil scenarios passed; and all 9 historical
streaming fault scenarios passed. A strictly read-only two-RPC canonical-Swap
observer soak started on 2026-07-14. These are infrastructure and robustness
results, not a new profitability test. See
[`docs/research/directional-prechain-offline-results-2026-07-14.md`](docs/research/directional-prechain-offline-results-2026-07-14.md).

The canonical narrative and methodology are in
[`docs/research/directional-strategy-validation-2026-07-14.md`](docs/research/directional-strategy-validation-2026-07-14.md).
The research index distinguishes current evidence from archived experiments:
[`docs/research/README.md`](docs/research/README.md).

On the research host, verify all 18 files supporting the held-out claim:

```bash
npm run research:verify-directional-evidence
```

The post-evaluation documentation manifest is
`config/directional-regime-evidence-v1.json`. It binds the frozen feature, gate,
risk-veto, held-out, entry, exit, fee, evaluator, and aggregate artifacts by
SHA-256. It documents existing evidence and is not itself a preregistration.

## Validated Rule

At fixed 100-block epochs, the strategy ranks fresh WETH-quoted tokens using
only canonical swaps strictly before decision block `b`:

- 600-block short window and the immediately preceding 2,400-block baseline;
- exact WETH buy/sell flow, net flow, buy share, recipient breadth, recency,
  acceleration, market concentration, and leader persistence;
- deterministic route deduplication before ranking;
- maximum launch age of 9,000 blocks;
- the frozen broad absolute gate with no rank fallthrough;
- V3-only rank-one signals, selected on internal development data;
- 500-block spacing and permanent signal/control token reuse exclusion;
- fixed $25 sizing, exact entry and `b + 150` exit on isolated Anvil forks;
- immediate round-trip loss no greater than 300 basis points;
- approval and swap gas charged at twice each historical block's base fee;
- market sell failures valued as zero proceeds plus attempted gas.

The strategy does not use wallet identity, searcher identity, future activity,
token outcomes, returns, or discretionary token selection.

## Repository Map

```text
config/directional-*       frozen directional protocols and implementation binds
src/research/              causal feature, selection, replay, and evaluation code
src/oracle/                isolated historical Anvil entry/exit execution
src/history/               resumable factory and activity-log backfill
src/pricing/               causal Chainlink ETH/USD indexing
src/risk/                  holder and liquidity-control evidence
src/scanner/               live read-only DEX/RPC snapshot collection
docs/research/             current directional evidence and index
docs/archive/              superseded, rejected, and foundation research notes
ops/                       T7/VPS read-only collection services
data/                      ignored raw and derived research artifacts
```

Historical research code remains in the repository because it establishes the
negative controls, rejected hypotheses, and anti-data-snooping chronology behind
the promoted rule. It is not the current strategy surface.

## Setup

Requires Node.js 22.5 or newer and Foundry for exact fork replay.

```bash
npm install
npm test
npm run research:verify-directional-evidence
```

The Alchemy archive key is loaded from `~/.config/memecoin-lab/env`. Never add
the key or a complete credential-bearing RPC URL to this repository or logs.
Configuration defaults are documented in `.env.example`.

## Primary Research Commands

Build the causal market-regime features and perform the frozen selection stages:

```bash
npm run research:build-directional-market-regimes
npm run research:select-directional-regime-development
npm run research:select-directional-regime-risk-veto
npm run research:evaluate-directional-regime-risk-veto
npm run research:select-directional-regime-heldout
```

Build and evaluate exact held-out replay artifacts:

```bash
npm run research:build-directional-regime-heldout-oracle-cases
npm run research:build-directional-regime-heldout-exits
npm run research:evaluate-directional-regime-heldout
```

These commands are not a license to rerun the one-shot test after changing the
rule. The held-out interval has been consumed. New changes require a later,
untouched chronological interval or prospective evidence.

## Data Collection

The T7 research copy lives at:

```text
/mnt/t7/Code/robinhood-memecoin-lab
```

Its persistent services collect public data only:

```bash
systemctl --user status memecoin-lab-collector.service
systemctl --user status memecoin-lab-backfill.service
systemctl --user status memecoin-lab-directional-soak.service
journalctl --user -u memecoin-lab-collector.service -f
```

The collector stores live DEX Screener and pool-state snapshots under
`data/live/`. That stream is useful for market observability but does not
reproduce the validated swap-based directional rule. `SHADOW_FREEZE_PATH` is
therefore intentionally blank in the service definition.

The separate directional soak service continuously tails canonical factory and
Swap logs from two independent RPCs. The primary feed drives fixed-schedule
evaluation as soon as it is caught up; an independently persisted secondary
cursor checks per-block log digests and canonical block hashes in parallel.
The current measured assignment uses Alchemy PAYG as primary and Robinhood's
public RPC as the secondary witness.
Both feeds retain complete decoded event tapes. If the preferred source is
failed, has not completed a poll for 30 seconds, or falls more than one
100-block decision epoch behind, the caught-up standby can drive observation
while the failed endpoint recovers. A secondary that merely crosses an epoch a
few blocks first does not displace a healthy primary. The scheduler persists
its last decision block and
drains every missing 100-block epoch in chronological order; a recovered late
candidate is recorded but never treated as executable.
Candidate telemetry records primary detection time separately from secondary
witness time, and a witness more than three seconds late suppresses the
hypothetical action rather than delaying it indefinitely. The service writes
only observer telemetry under
`data/research/directional-soak-v1/`. Historical epochs, candidates,
suppressions, and source transitions are appended to a WAL-mode SQLite audit
store. The minified restart checkpoint is written in five-second batches, so
persistence does not sit on every detection poll. Its operating boundary is
documented in
[`docs/research/directional-soak-operations-2026-07-14.md`](docs/research/directional-soak-operations-2026-07-14.md).

The separately authorized execution smoke constructs production-shaped router
calls only against a pinned, ephemeral Anvil fork. The transaction transport
must be credential-free loopback HTTP, identify itself as Anvil, and report
Robinhood Chain ID `4663`. The runner uses a disposable impersonated address,
exact approvals, nonzero minimum outputs, fixed router and quote-token
allowlists, and frozen value, slippage, gas-unit, gas-price, and deadline caps.
It contains no private-key input or public-RPC transaction transport.

Run the explicit local integration smoke with:

```bash
DIRECTIONAL_ANVIL_SMOKE_ACK=patrick_local_anvil_only_2026-07-15 \
  npm run research:anvil-execution-smoke
```

The scope and interpretation are documented in
[`docs/research/directional-anvil-execution-smoke-scope-2026-07-15.md`](docs/research/directional-anvil-execution-smoke-scope-2026-07-15.md).

The resumable historical backfill writes canonical factory and activity logs to
`data/history/full/`. Derived datasets, pricing, exact replay, and evaluation
artifacts live under ignored `data/research/` and `data/oracle/` paths.

Refresh source on T7 without copying credentials, dependencies, builds, or live
data:

```bash
rsync -az \
  --exclude .git --exclude node_modules --exclude dist --exclude data \
  ./ rpi:/mnt/t7/Code/robinhood-memecoin-lab/
```

## Evidence Boundary

The held-out pass supports continuing validation. It does not establish that a
live system can observe and execute the rule at the simulated block. The next
valid experiment must preserve the exact canonical swap rule and measure:

1. Complete fixed-schedule candidate detection.
2. Observation, decision, submission, and inclusion latency.
3. Decision-time depth, quote quality, and sellability.
4. Realistic gas, reverts, routing, and failed exits.
5. Concurrent exposure and bankroll behavior.
6. Performance in a genuinely later market regime.

The old five-minute DEX Screener shadow protocol is not an acceptable proxy for
these requirements.

## Safety Boundary

The checked-in live-facing services are read-only. They may query public APIs
and persist market data. The one narrow mutation exception is the explicit
Anvil execution smoke described above: it may construct and submit capped
transactions only to a verified loopback Anvil process using a disposable
impersonated identity. The repository must not accept seed phrases, user or
production private keys, signer callbacks, wallet connections, public-RPC
transaction submission, or automated live execution.

Any future live micro-execution experiment would be a deliberate scope change
requiring separate controls, review, and documentation. It is not implemented
by this repository today.
