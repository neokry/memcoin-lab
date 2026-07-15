# Directional Anvil execution smoke scope — 2026-07-15

## Authorization and boundary

Patrick explicitly authorized local-only Anvil transaction construction and
execution on 2026-07-15. This is a narrow expansion beyond the read-only soak.
It does not authorize a production signer, funded wallet, private-key loading,
public-RPC transaction submission, automated trading, or live execution.

The smoke runner may use an archive RPC only as Anvil's read-only fork source.
Every transaction RPC must be an HTTP loopback URL and must identify itself as
Anvil before any account impersonation or transaction call is permitted. The
runner uses a fixed disposable impersonated address and contains no private-key
input. A separate literal acknowledgement is required for every invocation.

## Frozen controls

- Robinhood Chain ID must equal `4663`.
- The fork must begin at the configured pinned block.
- Only canonical WETH may fund an entry.
- The selected pool must resolve from the canonical V2 or V3 factory.
- Only the configured canonical V2 Router02 and V3 SwapRouter02 are allowed.
- Input and transaction value are capped at `0.003 WETH`.
- Slippage tolerance cannot exceed `300 bps`.
- Each transaction is rejected above `500,000` estimated gas units.
- The observed gas price is rejected above `100 gwei`.
- Deadlines are limited to 60 seconds from the local fork block timestamp.
- Approvals use exact amounts rather than unlimited allowances.
- Prepared transactions are immutable, executor-bound, and single-use; caller-forged or replayed payloads are rejected.
- Receipt failure never opens or closes a position in the smoke result.

## Required evidence

The integration smoke must fund canonical WETH, approve the exact input, quote
and execute a router buy with a nonzero minimum output, verify token and WETH
balance deltas, approve the exact received token balance, quote and execute the
exit, and verify the final receipt and accounting. Negative tests must reject
non-loopback and non-Anvil RPCs, wrong chains, unapproved assets or routers, and
all configured cap violations. A mined router revert must be represented as a
failed receipt rather than a successful position transition.

## Interpretation

Passing proves only that the guarded local transaction path works against the
contracts and state present at the pinned fork. Anvil controls mining and has no
real competing order flow. This does not establish live inclusion latency,
sequencer behavior, MEV exposure, realized live slippage, exit reliability, or
profitability. A funded micro-live experiment remains a separate scope change
requiring local-only real-key custody and the previously discussed bankroll and
circuit-breaker controls.
