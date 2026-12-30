<h1 align="center">
  <img src="assets/headers/recipes.svg" alt="Workflow recipes" width="100%">
</h1>

<p align="center">
  <a href="../README.md">Overview</a> ·
  <a href="WORKFLOW.md">How it works</a> ·
  <a href="WALKTHROUGH.md">Walkthrough</a> ·
  <b>Recipes</b> ·
  <a href="COST-AND-MODELS.md">Cost &amp; models</a> ·
  <a href="CONFIGURATION.md">Configuration</a> ·
  <a href="INSTALLATION.md">Installation</a>
</p>

---

A **workflow recipe** is a YAML file declaring which phases to run and in what shape. Recipes are
discovered across **all** plugins (`**/workflows/*.yaml`), validated against
[`schemas/workflow.schema.json`](../schemas/workflow.schema.json) on load.

> See also: [How the system works](WORKFLOW.md) for the orchestration flow, and
> [Cost & Models](COST-AND-MODELS.md) for the `caps.max_total_cost_usd` gate referenced below.

## Built-in recipes

| Recipe          | Owner          | Phases                                                            |
| --------------- | -------------- | ----------------------------------------------------------------- |
| `default`       | sdlc (core)    | BA → Dev → QA → Security → Remediation? → Docs                    |
| `bugfix`        | sdlc (core)    | Dev → QA → Security → Remediation? → Docs                         |
| `hotfix`        | sdlc (core)    | Dev → QA → Security → Remediation? → Docs                         |
| `quick-fix`     | sdlc (core)    | Dev (one pass) → Review(⇄Dev ×2) → QA → Security? → Remediation? → Docs |
| `refactor`      | sdlc (core)    | Dev → QA → Security → Remediation? → Docs                         |
| `docs-only`     | sdlc (core)    | Docs                                                              |
| `analysis`      | sdlc (core)    | BA → Security (reports only — no code, no PR)                     |
| `testing`       | sdlc (core)    | QA (backfill / verify tests)                                      |
| `debug`         | sdlc (core)    | Debugger → Dev → QA (read-only root cause, then the fix)         |
| `android-feature` | android-foundation | BA → Dev → Review(⇄Dev ×3) → [Security ‖ Test] → Remediation? → QA → Docs |
| `android-bugfix`  | android-foundation | Dev → Review(⇄Dev ×3) → [Security ‖ Test] → Remediation? → QA |
| `android-debug`   | android-foundation | Debugger → Dev → Review(⇄Dev ×2) → Test                     |

`Security?` in `quick-fix` runs only when the finished change calls for it; see
[Small fixes](#small-fixes-triage-in-the-brief).

`Remediation?` is **gated**: the security agent is read-only and only reports. The `remediation`
phase dispatches the *development* agent to apply the fixes, and only when security reported a
Critical or High finding — otherwise it is skipped at zero cost. `analysis` is the deliberate
exception: it ships no code, so there is nothing to remediate.

**Built-in intents.** `analysis`, `testing`, and `debug` (core) plus `android-debug` (android) each carry
a `match:` block so `/sdlc:start` can auto-select them from the task text — e.g. "analyze/audit/assess …"
→ `analysis`, "add tests / coverage" → `testing`, "debug/crash/regression/root-cause" → `debug` (or
`android-debug` on an Android project, which wins the tie via `match.priority: 10`). `android-debug` wires the
otherwise on-demand `debugger` into a real pipeline phase (`debugging` → `debugger`).

## Control-flow shapes (generic)

| Shape | Syntax | Meaning |
| ----- | ------ | ------- |
| plain | `- development` or `- {name, when}` | run the phase |
| loop  | `- {name: review, loop: {return_to: development, max_rounds: 3}}` | re-run `return_to` while the policy finds a blocking count, capped, then the policy's `on_cap` |
| gate  | `- {name: remediation, gate: {after: [security], min_severity: high}}` | dispatch ONLY if a listed phase reported a finding at that severity; else skip at zero cost |
| scope gate | `- {name: security, gate: {scope: true}}` | judge this run's real diff against the recipe's `scope: {max_files, max_loc}`; skip the phase only if the change is within it and touches nothing sensitive |
| one pass | `- {name: development, plan: false}` | no separate plan and no plan approval |
| parallel | `- {parallel: [security, test]}` | dispatch listed phases concurrently |

`gate` is a one-way hand-off, not a loop: it never re-runs the phases in `after`. It exists because
a parallel member is a bare string and cannot carry control flow — `security` runs inside
`[security ‖ test]`, so its hand-off to the developer has to be a separate phase after the group.

## Workflow selection precedence

`--workflow=NAME` > a recipe named in the request > the brief's **triage** > `.sdlc/sdlc.local.yaml active_workflow` > **match-based auto-selection** > the PRIMARY profile's declared `workflow:` > `default`.

```bash
/sdlc:start "Add dark mode"                            # android profile → android-feature (auto)
/sdlc:start --workflow=docs-only "Update README"       # explicit override
```

A resumed run whose brief carries a triage keeps the recipe it started with, unless you name another one.

## Small fixes: triage in the brief

Add a `triage` block to the frontmatter of a brief, and the resolver picks the recipe from it. For now
you write the block by hand; `/sdlc:brief` does not add it yet.

```markdown
---
title: "Fix the tray thumbnail fading in from empty"
slug: fix-tray-thumbnail
narrative_language: en
triage:
  kind: fix              # fix | other (new or changed behaviour)
  surface: one-area      # one-area | several
  risk: none             # none | sensitive
  proof: host            # host | device | manual
  fixes:
    - id: F-1
      title: "Tray thumbnail fades in from empty"
      cause: known       # known | unproven
---

## Fixes
### F-1 — Tray thumbnail fades in from empty
- **Now:** the thumbnail starts transparent every time the tray opens.
- **Expected:** a cached thumbnail is visible at once.
- **Cause:** known: `TrayItem.kt:42` starts the animation at 0; confirmed by a failing test.
- **Must not change:** the fade for thumbnails that are still loading.
```

```bash
/sdlc:start --dry-run --brief=docs/briefs/fix-tray-thumbnail.md   # shows the choice, runs nothing
```

- Say `known` only when you can name the line and how you confirmed it. A likely cause is `unproven`.
- Say `sensitive` for sign-in, payments, stored data, cryptography, permissions or a published API.
- With `kind: fix` every field is required. With `kind: other` nothing else is.
- `proof` is checked but does not change the run yet.

| Triage | Recipe |
| ------ | ------ |
| none, or `kind: other` | chosen as without triage |
| more than 5 fixes | the run stops: split the brief |
| `risk: sensitive` or `surface: several` | the profile's full recipe (Android: `android-feature`) |
| one fix, cause `known` | `quick-fix` |
| several fixes, or an `unproven` cause | the full recipe for now; `fix-batch` is reserved for this and is not available yet |

`--workflow=NAME` overrides the table; `--no-auto-workflow` ignores the triage. If the policy requires
a phase that `quick-fix` lacks (`goal` requires `test`), the full recipe runs instead; if that recipe
lacks the phase too, the run halts.

**When security is skipped.** After QA the run measures what it really changed since it started. It
skips security only when the change is at most 5 files and 200 lines (tests included), touches no
sensitive path, and adds no line with a word such as `password`, `secret`, `token` or `api_key`.
If the change cannot be fully measured, for example because of a binary file or a changed submodule,
security runs. If you resume a run whose documentation phase did not finish, the change is measured
again. To change the limits, see
[Configuration](CONFIGURATION.md#small-fix-limits-scope_limits-sensitive_paths).

**When the run stops.**

- **The change is over the limits.** The policy's `on_cap` decides. `ask` (the default) lets you
  continue or stop, and a headless run stops. `abort` always stops. `continue` goes on. Going on
  always runs security.
- **Before the push,** a commit of the run added a line with a secret word that the security review did
  not see, or a part of the history could not be read. Such a line may have been removed by a later
  commit, committed after the check, or lay uncommitted in your tree before the run and was committed
  by it. A push would publish it, so you are asked; a headless run stops and pushes nothing. A
  harmless word can cause this too. If the key is real and was already pushed,
  rotate it. Removing it from the branch history is up to you: agents never rewrite history.

**What the check does not see.**

- A key on a line without one of the secret words: the scan finds words, not values.
- Commit messages, commits you had not pushed before the run, new files that git ignores, and the run's
  own `docs/plans` and `.sdlc`.
- Work that a later commit of the run reverted does not count for size or sensitive paths. Secret words
  in it are still found.
- If an attempt finished no phase and you start again without `--resume`, the code it left counts as
  already there. Use `--resume` to keep the original starting point.

## What the documentation phase commits and pushes

In every recipe with a `documentation` phase, that phase commits files the run left uncommitted, pushes
the branch and creates or updates the pull request. It commits only files that a phase report names or
that it edited itself. If you changed one of those files too, your edit is committed with it. The
`COMMITTED` and `LEFT_UNCOMMITTED` lines, printed after the phase and in the final summary, list what
was committed and what was left. It never pushes to a base branch: the
remote's default, your `base_branch`, the open pull request's base, or `main`, `master`, `develop` and
`trunk`. Docs repo mode has
[its own steps](CONFIGURATION.md#docs-repository-and-worktrees).

## Automatic workflow selection

When no explicit workflow is chosen (no `--workflow=`, no `active_workflow`) and no triage applies, the orchestrator inspects the change and picks the most fitting recipe by evaluating each recipe's optional `match:` block. This tier sits **between** `active_workflow` and the profile default: explicit choices always win, but intent detection beats the generic default.

A recipe is a **candidate** only if it carries a non-empty `match:` block (a recipe with no `match:` can only be chosen explicitly). Available signals: `$ARGUMENTS`, `LOC_TOUCHED`, `HAS_MIGRATIONS`, `CONFIG_ONLY`. A candidate **matches iff ALL conditions present in its `match:` block are satisfied** (absent conditions are ignored):

- `arguments_pattern` — ECMAScript regex, tested **case-insensitively** against `$ARGUMENTS`.
- `loc_touched_max` / `loc_touched_min` — `LOC_TOUCHED <= max` / `LOC_TOUCHED >= min`.
- `has_migrations: true` — matches only when a migration is present.
- `config_only: true` — matches only when the change touches config-only files.

**Tie-break** when several recipes match, applied in order: (1) highest `match.priority` (integer, default `0`) — the explicit author override; (2) most specific — highest count of satisfied conditions; (3) most conservative — lowest `caps.max_total_cost_usd` (no cap = +∞); (4) alphabetical by `name`, a final deterministic backstop. If exactly one survives it is selected; if none match, selection falls through to the profile default unchanged.

When auto-selection fires it announces:

```text
🧭 Auto-selected workflow 'bugfix' — matched: arguments_pattern,loc_touched_max. Override with --workflow=NAME or --no-auto-workflow.
```

**Override** by naming a workflow (`/sdlc:start --workflow=NAME "…"`) or by disabling the tier entirely (`/sdlc:start --no-auto-workflow "…"`, which jumps straight to the profile default).

## Custom recipes

Place a YAML file under any plugin's `workflows/`. Names must be unique across the marketplace; core recipe names, and `fix-batch`, are reserved (a plugin must not reuse them).

## Project-local workflows

A project may ship its own recipes without editing any plugin. Drop a YAML file at:

```text
<project>/.sdlc/sdlc-workflows/<name>.yaml
```

These are discovered with **highest precedence**: a project recipe **shadows** any plugin recipe of the same name (intentional per-project override — not an ambiguity halt; only two *plugins* colliding on a name halts). They validate against the same [`schemas/workflow.schema.json`](../schemas/workflow.schema.json). Author one interactively:

```bash
/sdlc:workflow-config                # step-by-step: name, phases, match, caps → writes .sdlc/sdlc-workflows/<name>.yaml
/sdlc:workflow-config --list         # list project recipes + which plugin recipes they shadow
```

Selection precedence with a project recipe: `--workflow=NAME` resolves the name, then the resolver prefers `<project>/.sdlc/sdlc-workflows/NAME.yaml` over any plugin's `workflows/NAME.yaml`.

---

<p align="center">
  <a href="WALKTHROUGH.md">← Walkthrough</a> · <a href="README.md">All docs</a> · <a href="COST-AND-MODELS.md">Cost &amp; models →</a>
</p>
