# Research Status

## Canonical Evidence

[`directional-strategy-validation-2026-07-14.md`](directional-strategy-validation-2026-07-14.md)
is the current strategy record. It documents the causal feature boundary,
development selection, internal risk-veto validation, one-shot embargoed
held-out evaluation, exact fixed-$25 execution model, robustness diagnostics,
and remaining production gaps.

Machine-verifiable evidence is bound by
`config/directional-regime-evidence-v1.json` and checked with:

```bash
npm run research:verify-directional-evidence
```

Current verdict: historical edge supported; production profitability and live
execution not proven.

## Archived Research

Earlier research is under [`../archive/`](../archive/README.md). It includes
execution-oracle foundations, risk and pricing pilots, wallet/searcher studies,
failed follower and actor-free variants, and the superseded DEX Screener
confirmatory protocol.

Those documents remain available for provenance and negative-control evidence.
They are not active strategy specifications and should not be used to override
the frozen directional policy.
