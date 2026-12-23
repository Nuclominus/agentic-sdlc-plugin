---
adr: 54
status: accepted
date: 2026-12-23
supersedes: null
---

# ADR-0054 — Runs are priced at the currently published rates

## Context

Accounting priced every run from the registry shipped with the plugin. A new model stayed unpriced until someone noticed, edited the registry and released: its phases read as `null`, which the in-run cap gate counts as `$0`. A phase that mixed a known and an unknown model was worse: the unknown share vanished from a total that looked complete. A price change on a known model was silent.

Anthropic publishes the pricing page as markdown (about 10 KB compressed, about 0.3 s to fetch). A script can read it, so current prices cost no model tokens.

## Decision

1. `tools/usage/prices.mjs` reads the published page on every run. Rates resolve in this order: **the page → the last good copy → the shipped registry**. The copy lives in `<config-dir>/sdlc/model-prices.json`.
2. The final accounting (`run finish`, `usage enrich`, the `Stop`-hook seal) always reads the page again. The per-phase gate (`phase-cost`) reuses a read less than an hour old, so a run does not refetch after each phase, and does not repeat a failed read for five minutes. One `seal-stale` call reads once for all the runs it seals. When a proxy variable is set the read goes through `curl`, because Node's `fetch` ignores it.
3. Fetching only at the end was rejected: the cap gate runs between phases and would still be blind to an unknown model.
4. A page that does not parse as the expected table is rejected whole and never overwrites the copy. A model repeated for a reason the parser does not know is dropped. No rate is guessed.
5. Telemetry records `price_source`: where the rates came from, when they were read, and the rates used. A model with no price anywhere is named in a `WARN`, and a phase that used one is `cap_gate_blind` even when the rest of it was priced.
6. A model may carry a `long_prompt` rate, applied per call. Haiku 5.5 is priced this way.
7. An explicit `--registry` prices strictly from that file. `SDLC_LIVE_PRICES=0` turns fetching off. Library callers are offline unless they pass `livePrices`.

The request is an anonymous GET of a public page; nothing about the project or the run is sent. It times out after 5 s, and no failure can fail a run.

## Consequences

- A newly released model is priced without a plugin release, as soon as the page lists it.
- The registry still owns `tier -> model id`, dry-run previews and the last-resort price, so `/models-sync` remains the way to move a tier. A stale registry no longer distorts real cost.
- Re-enriching an old run prices it at today's rates. `price_source` shows which rates a recorded total used.
- The page is a document, not an API. If its table changes shape, runs fall back to the copy with a warning until the parser is updated.

## Related
- Relates to: [[decisions/ADR-0005-transcript-derived-cost]], [[decisions/ADR-0011-in-run-transcript-pricing-for-the-cost-cap]], [[decisions/ADR-0029-one-ssot-emitted-host-packages]], [[decisions/ADR-0053-tiers-move-to-opus-5-6-sonnet-5-6-fable-5-2]]
