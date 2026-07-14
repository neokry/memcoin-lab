# Cohort Risk Validation - 2026-07-13

## Scope

Decision-time holder and liquidity-control evidence is complete for all 300
fixed-$25 development cases, including the entry rejection and infrastructure
failure. The index is read-only and does not connect a wallet, sign, submit, or
construct an order.

Artifacts:

- `data/research/cohort-risk-creation-evidence-300.json`
- `data/research/cohort-risk-manifest-300.json`
- `data/research/cohort-risk-assessment-manifest-300.json`
- `data/research/risk-cohort-300-v3.sqlite`
- `data/research/risk-cohort-300-v3-report-locker-aware.json`

The report contains 300 assessments covering 293 V3 and 7 V2 pools. Contract
creation provenance is retained from Blockscout's contract-creation endpoint,
and historical logs are bounded at each decision block
([Blockscout API](https://docs.blockscout.com/api-reference/contract/get-contract-creator-and-creation-transaction-hash)).

## Holder Evidence

The ERC-20 holder ledger replays `Transfer` events through the decision block
and excludes the zero address, dead address, and selected pool. At provisional
top-one <=20% and top-five <=50% thresholds:

- 11 assessments pass.
- 289 assessments veto.
- 274 breach top-one concentration.
- 289 breach top-five concentration.

These thresholds are mechanically consistent but reject nearly the entire
launch-stage market. That is a security result, not a profitability result, and
the threshold must not be relaxed merely to retain a historical winner.

## Liquidity Evidence

Liquidity control resolves as:

- 288 pass.
- 9 veto.
- 3 unknown.
- 9 pass both holder and liquidity controls.

The veto reasons are four V2 burned-LP failures, four V2 creator-linked-LP
failures, and five V3 creator-linked positions; cases may have more than one
reason. Three V3 positions remain unknown because their controller could not be
verified at the decision block. Unknown evidence fails closed in a production
policy.

## Locker Audit

Historical NFT ownership identifies 285 positions controlled by the exact NOXA
Fun Launch Locker on Robinhood Chain. The allowlist is restricted to chain
4663, controller `0x7F03effbd7ceB22A3f80Dd468f67eF27826acD85`, canonical
position manager `0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3`, and runtime
hash `0x1cb00fd9946bc7db326a141b737c2e42262091c00025913c0ab58208381a2f1f`.

Opcode and historical-flow inspection found no delegatecall, contract creation,
self-destruction, NFT transfer/approval, or principal-decrease path in the
locker. External paths support factory reads, position reads, fee collection,
and fee-token transfers. This supports **permanent principal lock,
admin-controlled fees**, not zero-admin or a generic NOXA-like allowlist.
NOXA's registry and Uniswap's chain deployment independently identify the
chain-specific contracts ([NOXA registry](https://docs.noxa.fi/contracts/noxa-fun/),
[Uniswap deployment](https://github.com/Uniswap/contracts/blob/main/deployments/4663.md)).

## Current Decision

Risk observability is no longer a historical data blocker, but strict risk
controls leave too few historical trades and the surviving outcomes are not
profitable: the nine joint-pass cases average -45.49% at 5 minutes, -48.42% at
1 hour, and -3.91% at 6 hours. The prospective protocol therefore records all
policy candidates in an immutable denominator, maps decision-time risk vetoes
to explicit zero-return no-trades, and treats unknown or missing evidence as
unresolved.

Historical split labels are development-only because all periods were exposed
during tool correction. No production profitability claim may use this risk
report as an untouched holdout.
