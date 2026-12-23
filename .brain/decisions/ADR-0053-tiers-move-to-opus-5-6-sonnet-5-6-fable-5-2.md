---
adr: 53
status: accepted
date: 2026-12-23
supersedes: null
---

# ADR-0053 — The `opus`, `sonnet` and `fable` tiers move to Opus 5.6, Sonnet 5.6 and Fable 5.2

## Context

The registry resolved `opus`, `sonnet` and `fable` to Claude Opus 5.5, Sonnet 5.5 and Fable 5.1. Their successors are out. Rates per MTok (input / cached / output), read from the Anthropic pricing page on 2026-12-23:

| Tier | Old | New |
|---|---|---|
| `opus` | `claude-opus-5-5`, $4 / $0.20 / $20 | `claude-opus-5-6`, same price |
| `sonnet` | `claude-sonnet-5-5`, $2 / $0.10 / $10 | `claude-sonnet-5-6`, same price |
| `fable` | `claude-fable-5-1`, $10 / $0.25 / $50 | `claude-fable-5-2`, $8 / $0.20 / $40 |

## Decision

Repoint the three dispatched tags and keep the old ids as pin-only entries (`opus-5-5`, `sonnet-5-5`, `fable-5-1`), as in [[decisions/ADR-0035-the-opus-tier-moves-to-opus-5-5]] and [[decisions/ADR-0038-the-sonnet-tier-moves-to-sonnet-5-5]]. The reference `mythos` tag moves to `claude-mythos-5-2`, with `mythos-5-1` kept.

`haiku` stays on Haiku 4.5: Haiku 5.5 is priced by prompt length, and the dry-run baselines are phase totals that cannot say which calls were long. Moving it needs a measured baseline first.

Dispatch goes through the `Agent` tool by tier name, so the host decides which model a tier alias runs. The registry id drives previews and the declared model; enriched cost prices the model the transcript recorded.

## Consequences

- `opus` and `sonnet` previews are unchanged. A `fable` preview drops from about $1.39 to about $1.11 per dispatch.
- `estimation_baselines` for `opus` and `sonnet` stay **provisional**: measured on Opus 5 and Sonnet 5, never on 5.5 or 5.6. `fable` inherits the opus shape.
- Sonnet 5.6 defaults to `medium` effort where Sonnet 5.5 defaulted to `high`. Every agent declares `effort` explicitly, so nothing shifts silently.
- Opus 5.6 requires 30-day data retention. A zero-data-retention organization without an exemption must have its host resolve `opus` to Opus 5.5.

## Related
- Relates to: [[decisions/ADR-0035-the-opus-tier-moves-to-opus-5-5]], [[decisions/ADR-0038-the-sonnet-tier-moves-to-sonnet-5-5]], [[decisions/ADR-0029-one-ssot-emitted-host-packages]]
