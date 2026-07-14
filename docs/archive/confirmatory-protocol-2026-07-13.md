# Confirmatory Protocol Freeze - 2026-07-13

## Status

The active read-only prospective protocol is SHA-256
`195e33a4448be4c760bbffa1532e66dc1c6e55f078c83938f5d3be38a204cdbc`.
Its immutable candidate window is 2026-07-13 22:15 UTC through 2026-07-20
22:15 UTC. Profitability has not been evaluated or demonstrated.

The protocol keeps one token/pair observation, fixed $25 notional, a five-minute
exit horizon, twice historical gas, frozen holder/liquidity thresholds, and the
required unresolved-as-total-loss sensitivity. The single statistical read is
allowed only after the window, horizon, and exit-scheduling delay close.

## Invalidated Setup Protocols

Protocol `25b572930ae899e00611c6039ad4c6f7a94a4af3d56879487a63f026b0faad18`
opened at 20:20 UTC and recorded four rows. It is invalidated and must never be
used as confirmatory evidence.

The market and pool-state payloads used a post-DEX-response timestamp, but the
emitted `pool.state` event retained the earlier scan-start timestamp. Candidate
keys were therefore backdated by several seconds. The rows remain in the
append-only database under the invalidated hash as audit evidence; they were
not deleted or rewritten.

Protocol `6519c6fcefc78c946e4580d21d08bd76e1644046c6601024110f88274da27763`
opened at 20:30 UTC and recorded valid-time rows using the corrected evidence
joins. It is nevertheless invalidated because its frozen policy allowed every
approved quote token while the exact fixed-USD replay supports only canonical
WETH. Its observed rows happened to use WETH, but relying on that accidental
sample would leave the prospective denominator underspecified. The rows remain
immutable under the invalidated hash and are excluded from confirmatory
evidence.

Protocol `3e65333237c52230d13eff2ab6571915ddb99dae6a4c7ab0398050abe4e378e3`
opened at 20:45 UTC and recorded 56 rows. It is invalidated because its frozen
creation-evidence schema required complete Blockscout responses. Blockscout
omitted the internally created EIP-1167 token
`0x44b35f061b613d6031f205af09458ee37d0c7777`, even though the public RPC
proved adjacent-block code birth and the exact successful initialization
transaction. The frozen preparer could not represent that genuine candidate
without inventing a Blockscout row, so the entire protocol was rejected before
any performance read. Its rows remain immutable and excluded.

Protocol `5bc019bf481478fc1f900226814ebbf8c2a7401a65c40b4ab5d831e302775417`
was scheduled to open at 21:45 UTC and recorded no candidates. It was replaced
before its window opened because the evidence assembler correctly retained
risk-vetoed rows in the denominator, but no frozen orchestration step prevented
those rows from reaching Anvil. The replacement adds an exact-coverage,
identity-bound pass-only replay selector and an explicit zero-case replay path.

## Correction Evidence

The collector now:

1. Fetches all DEX responses.
2. Samples a decision block after those responses.
3. Assigns the same post-response timestamp and decision block to normalized
   market evidence, raw market evidence, pool-state evidence, and raw RPC
   evidence.
4. Fails closed if an event timestamp differs from its payload timestamp.
5. Refuses startup if runtime liquidity or FDV/liquidity thresholds differ from
   the frozen policy.
6. Requires the canonical WETH quote token used by the exact fixed-USD replay.
7. Uses raw Blockscout creation evidence when complete and a narrowly validated
   public-RPC proof for omitted internal launchpad clones. The fallback requires
   adjacent code state, one initialization transaction, matching transaction,
   receipt, and block identities, token ownership and mint initialization to
   the factory, and a factory event that references the created token.
8. Recomputes the creation artifact's protocol-and-address-set digest. An
   explicit Blockscout omission that does not satisfy the portal-clone proof
   remains in the denominator as unknown creation provenance and is vetoed by
   the frozen unknown-risk rule; it is never dropped or guessed.
9. Joins the full oracle manifest, risk manifest, and risk report by exact token,
   pool, decision block, AMM version, and case ID. Only candidates whose holder
   and liquidity statuses both pass enter exact replay. All other candidates
   remain frozen denominator rows, while an all-veto sample triggers zero Anvil
   forks.

For the narrow portal-clone fallback, the normalized `contractCreator` is the
signed launch transaction sender and `contractFactory` is the portal transaction
target. Those are the addresses used by Blockscout for other indexed portal
clones and are the relevant deployer-linkage semantics here; the evidence does
not claim that the portal target was necessarily the direct EVM `CREATE` or
`CREATE2` caller. Exact chain ID, linked adjacent block headers, block-hash code
queries, EIP-1167 runtime, transaction inclusion, receipt identity, ownership
and mint initialization, and the typed portal creation event are all required.

All 241 tests passed before the replacement freeze and service restart. The
first `6519c6fc` candidate was observed at `1783974649562`, 6,358 ms
after scan 3188 started. Its candidate, normalized market, raw DEX, pool state,
and raw RPC rows all bind block `8956243` and the same observation timestamp.
The block timestamp was `1783974648000`, 1,562 ms before the decision timestamp.
This evidence verifies the timestamp correction, but the row is not part of the
active confirmatory sample because its protocol was invalidated as described
above.

## Invalidated 20:45 Evidence

The first `3e653332` scan admitted two candidates at `1783975536016`
(2026-07-13 20:45:36.016 UTC), after the frozen window opened. Both use the
required canonical WETH quote and bind normalized market, raw DEX, pool state,
and raw RPC evidence to block `8965090` and the exact decision timestamp. The
block timestamp was `1783975535000`, 1,016 ms before the decision timestamp.
The health monitor reported no market/state violations and no other protocol
hash inside that window. This verifies the observation path, but these rows are
not active evidence because later denominator growth exposed the creation
schema limitation described above.

`data/confirmatory-health.json` re-verifies the frozen artifacts and these exact
joins every 15 minutes. Daily integrity-checked SQLite backups are promoted
atomically to the Raspberry Pi T7.
