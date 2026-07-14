# Historical Pricing And Risk Evidence Plan

Research date: 2026-07-13

## Historical WETH/USD

The lowest-cost defensible source is the Robinhood Chain Chainlink ETH/USD
feed. Index `AnswerUpdated` logs once, store every round locally, and join the
last round whose oracle block and `updatedAt` were available before the simulated
decision. Do not interpolate or forward-fill beyond an explicit maximum age.

Confirmed contracts and sources:

- Canonical WETH: [`0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73`](https://robinhoodchain.blockscout.com/address/0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73)
- ETH/USD proxy: [`0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9`](https://robinhoodchain.blockscout.com/address/0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9)
- Current phase-1 aggregator: [`0x6091e64eb7138eef066a80fd3a0d7427b91f2721`](https://robinhoodchain.blockscout.com/address/0x6091e64eb7138eef066a80fd3a0d7427b91f2721)
- [Chainlink feed directory](https://data.chain.link/feeds/robinhood-mainnet/eth-usd)
- [Chainlink Data Feeds API](https://docs.chain.link/data-feeds/api-reference)

The feed has 8 decimals. For an integer USD notional at the same 8-decimal
scale:

```text
weth_raw = floor(usd_notional_raw * 10^18 / eth_usd_answer_raw)
```

The public RPC can serve logs but is not a dependable archive endpoint. Live
probes returned missing historical trie state for older blocks. The configured
Alchemy endpoint returned historical feed calls across the tested range.
Accordingly, use public `eth_getLogs` plus a local round table for dataset joins,
and use Alchemy for validation and Anvil forks. Robinhood's own connection
guidance recommends an archive provider for historical state:
[connection documentation](https://docs.robinhood.com/chain/connecting/).

Uniswap WETH/USDG pools are useful only as deviation checks, not the primary
oracle. USDG may deviate from one dollar and spot pools are manipulable. The
canonical deployment source is Uniswap's
[chain-4663 manifest](https://github.com/Uniswap/contracts/blob/main/deployments/4663.md).

Required tables or equivalent persisted artifacts:

- `oracle_feeds` and `oracle_phases`
- `oracle_rounds` with answer, round ID, block, transaction, and `updatedAt`
- `quote_valuations` with feed age and explicit valid/stale/unsupported status
- fixed `notional_usd_raw` and computed `notional_quote_raw`

## Historical Risk Evidence

### Deployer And Code

Persist token creator, creation transaction, pool creator, first liquidity
provider, prior launches, runtime code hash, proxy implementation, and code
cluster. Blockscout's free
[contract creator endpoint](https://docs.blockscout.com/api-reference/contract/get-contract-creator-and-creation-transaction-hash)
can seed creator evidence, but raw responses must be retained and transaction
or trace evidence should remain the source record.

### Holder Concentration

Replay token `Transfer` logs from creation through each decision block and
checkpoint balances. Compute top-1/5/10 and creator-linked shares after
excluding pools, burn addresses, and known system contracts. Rebase, reflection,
or stealth balance mutation must be marked unsupported rather than treated as
standard ERC20 history.

### Removable Liquidity

For V2, collect pair-token `Transfer` events in addition to `Mint`, `Burn`, and
`Sync`, then reconstruct LP balances, burned share, linked share, and removal
events.

For V3, retain owner, sender, tick bounds, and liquidity delta from pool events.
For position-manager liquidity, collect ERC721 transfers plus increase/decrease
events from `0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3` and reconstruct position ownership
as of each decision.

An address label is not proof of a lock. Verify lock code, amount, beneficiary,
withdrawal authority, and unlock time.

### Token Controls

Persist ownership, role, pause, fee, limit, blacklist, mint/burn, proxy upgrade,
and implementation-change evidence. Join that evidence as of the decision
block and keep archive-fork buy/sell behavior as a separate observation. Replace
binary risk booleans with `confirmed`, `absent`, `unknown`, and `unsupported`
states plus source block and evidence reference.

## Collection Impact

The existing raw AMM backfill can be re-decoded for richer V2/V3 mint and burn
fields. Token transfers, V2 LP transfers, position-manager events, and control
events require new bounded log passes. Native-token funder graphs require
Blockscout transactions/internal transactions, traces, or a full transaction
index; they cannot be reconstructed from address-filtered event logs alone.
