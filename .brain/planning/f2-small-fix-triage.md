---
status: approved
---

# F2 — Small-fix triage: classify a fix in the brief, pick the recipe from it

> Design note for roadmap items F2 (fast-track bugfix) and the open half of E8 (micro-task
> batching). Board row: [[planning/roadmap]]. Decision record:
> [[decisions/ADR-0056-a-fix-brief-carries-its-triage]].
>
> **State, 2026-12-30.** PR-1 is implemented, and §3, §4, §6 and §8 describe the code. Parts marked
> _(PR-2)_ or _(PR-3)_ are design only.

## Intent

A small fix should run a pipeline sized for a small fix, and the choice should be made from facts
about the task, before the run starts, by a rule the user can read and override.

## Why now — what was measured

Two follow-up runs on the same pull request of a client Android project, 2026-12-28, plugin 3.9.1:

| | 3 fixes in one run | 1 fix, 7 production lines |
|---|---|---|
| Phases | $7.62 | $5.33 |
| Coordination (main loop) | $3.58 | $2.53 |
| Total | $11.20 (~$3.7 per fix) | $7.86 |
| Wall clock | 82 min | 123 min |
| Diff, tests included | 7 files, 392 lines | 2 files, 55 lines |

What the single-fix run shows:

- **Size was not the difficulty.** The cause was unproven and the proof needed a device. Planning,
  implementation and QA took 112 of the 123 minutes, mostly on an emulator.
- **Work was repeated.** The analyst wrote a hypothesis without running anything ($1.26). The
  developer then proved it. After the developer's 48 passing device runs, QA ran 48 checks.
- **The `test` phase added no test** ($0.16); the developer had written it test-first.
- **Review earned its place.** It found nothing here, but two Important findings in the 3-fix run.

Recipe selection does not help today. Seven typical fix requests, dry-run on an Android project:

| Branch state | `android-feature` | Other |
|---|---|---|
| Fresh branch | 6 of 7 | `android-debug` 1 |
| Open pull request, 900 changed lines | 6 of 7 | `android-debug` 1 |
| Small diff already present | 3 of 7 | `bugfix` 2, `hotfix` 1, `android-debug` 1 |

The cause is structural. `loc_touched_*` measures the branch before the work exists
([[decisions/ADR-0040-an-empty-diff-is-size-unknown]]), so F2's original trigger,
`LOC_TOUCHED < 20`, can never be known at the start. `android-bugfix` has no `match:` block, and
every shipped pattern is English only.

These are two runs, not a trend. They justify the shape of the change, not a savings promise.

## Goals

1. A brief for a fix carries a short, checkable triage.
2. The resolver maps that triage to a recipe with a fixed table, prints the reason, and can be
   overridden with `--workflow=NAME`.
3. Two core recipes: `quick-fix` (one fix, cause known) and `fix-batch` (2–5 fixes, or one fix with
   an unproven cause).
4. After the code is written, the real diff is checked against what the triage promised.
5. A proof made once is not made again by the next phase.

## Non-goals

- Repairing `/sdlc:batch` (backlog K3-c). It dispatches parallel runs; `fix-batch` is one run.
- Classifying a request that has no brief. Such a run resolves exactly as it does today.
- Changing `bugfix`, `hotfix`, `debug`, `android-bugfix` or `android-debug`.
- Changing recipe or phases in the middle of a run.

## Anti-goals

- A risky change slipping through without a security review because it was labelled small.
- A model deciding the recipe in prose. The model fills in facts; the resolver decides.
- Triage that costs a long interview. For a fix it is one round of questions.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| **Triage in the brief**, resolver table, diff check after the code | Needs a brief; the user can see and correct every input | **Chosen by the user, 2026-12-29** |
| Recipes only, picked by hand with `--workflow` | Fastest to ship; nobody is told when they pick wrong | Not chosen |
| Wider `match:` text patterns | Cheap; text does not say whether the cause is known or the area is risky | Not chosen |
| A triage phase inside the run | Most informed, but the phase list would change mid-run, against [[decisions/ADR-0019-the-run-start-is-one-command]], and runs could not be compared | Rejected |

## Design

### 1. Triage fields in the brief

An optional `triage` block in the frontmatter of `docs/briefs/<slug>.md`:

```yaml
triage:
  kind: fix              # fix | other
  surface: one-area      # one-area | several
  risk: none             # none | sensitive
  proof: device          # host | device | manual
  fixes:
    - id: F-1
      title: "Tray thumbnail fades in from empty"
      cause: unproven    # known | unproven
```

| Field | Meaning |
|---|---|
| `kind` | `fix` restores intended behaviour. Anything that adds or changes behaviour is `other` |
| `surface` | `one-area` when all fixes sit in one module or one screen and its direct helpers |
| `risk` | `sensitive` when a fix touches authentication, payments, stored data formats or migrations, cryptography, permissions, or a published API |
| `proof` | `host` when a unit test or static check can show the fix works; `device` when it needs an emulator, device or browser **and the user allows this run to use one**; `manual` when it needs one and the run may not use it |
| `cause` | `known` only when the brief names `file:line` and how it was confirmed: a run, a log, a failing test, or a direct contradiction in the code. A likely cause is `unproven` |

`kind: other` needs no further field. With `kind: fix` every field is required, `fixes` has at least
one entry, and ids are `F-1`, `F-2`, … without repeats. A malformed block halts with the field
name, like every other brief error. An absent block is valid.

The body of a fix brief gains one section, with one entry per fix:

```markdown
## Fixes
### F-1 — Tray thumbnail fades in from empty
- **Now:** …
- **Expected:** …            <- this line is the acceptance criterion AC-F-1
- **Cause:** … (known: file:line and how confirmed; unproven: best guess, marked as such)
- **Must not change:** …
```

In PR-1 `proof` is validated and carried, and changes nothing. Its meaning in the run comes with §7.

### 2. How `/sdlc:brief` fills it _(PR-3)_

- The skill decides from the idea whether this is a fix. If so, it takes a **fix path**: direct reads
  of the named area instead of the broad `Explore` sweep, then **one** round of at most five
  questions covering only what the files did not answer.
- It proposes every triage value with a one-line reason and shows them in the final draft. The user
  confirms or corrects them there, as with the rest of the brief.
- When unsure it takes the more careful value: `unproven`, `several`, `sensitive`. It never assumes `device`:
  that value is a permission, so it asks.
- With more than five fixes, or fixes in unrelated areas, it proposes splitting into several briefs.
- It prints the recipe the table will give, so the user sees it before starting. The table lives in
  the resolver; the skill quotes the result of the rules below and the run's own print is binding.
- A brief for `kind: other` follows today's interview unchanged.

A brief written by hand or by another session may carry the same block. That is supported.

### 3. The selection table

A new tier in recipe selection. The first matching row wins:

| # | Condition | Recipe |
|---|---|---|
| 1 | No `triage`, or `kind: other` | this tier abstains; selection continues as today |
| 2 | More than 5 fixes | halt: split the brief |
| 3 | `risk: sensitive` or `surface: several` | the profile's default recipe |
| 4 | One fix, cause `known` | `quick-fix` |
| 5 | Anything else | `fix-batch` _(PR-2)_; until then the profile's default recipe |

- **Row 3 uses the full pipeline on purpose.** On Android that is `android-feature`: it always runs
  security and tests and ends in a pull request. `android-bugfix` has no `documentation` phase, so
  the riskiest fixes would end without one. The price is an analyst phase on a known cause.
- **Strict policies.** When the active policy requires phases that row 4 or 5's recipe lacks (`goal`
  requires `review` and `test`), triage takes the profile's default recipe instead and says so. If
  that one does not qualify either, today's halt applies. Policy is therefore resolved before the
  recipe.
- **Order of tiers:** `--workflow=NAME`, recipe named in prose, the saved recipe of a resumed run,
  **triage**, `active_workflow`,
  `match:` auto-selection, profile default, `default`. Triage outranks `active_workflow` because it
  describes this task while the setting describes the project.
- `--no-auto-workflow` switches this tier off as well.
- `workflow.tier` reports `triage`. The print names the facts, for example:
  `🧭 Triage: 1 fix, cause known, one area → 'quick-fix'. Override with --workflow=NAME.`
- **Resume.** `--resume` takes no `--brief`, and today resolves the recipe again. When the saved
  `_brief.md` carries `triage` (`kind: other` included), the resolver restores the recipe recorded in `_run.json` and
  re-reads the triage from `_brief.md`. Runs without triage resume as today.
- **Hint without a brief.** _(PR-3)_ When a request without triage reads as a fix, in English or Ukrainian,
  and nobody named a recipe, the resolver adds one line suggesting `/sdlc:brief`. It changes nothing.

### 4. The two recipes

Both live in the core, so every stack gets them. Neither has a `match:` block: they are reached by
triage, by `--workflow` or by name.

```yaml
name: quick-fix
scope: { max_files: 5, max_loc: 200 }
caps: { max_total_cost_usd: 13.25 }
phases:
  - { name: development, plan: false, heal: { max_attempts: 2 } }
  - { name: review, loop: { return_to: development, max_rounds: 2 } }
  - { name: qa, heal: { max_attempts: 2 } }
  - { name: security, gate: { scope: true } }
  - { name: remediation, gate: { after: [security], min_severity: high }, heal: { max_attempts: 2 } }
  - documentation
```

`fix-batch` _(PR-2)_ is the same list with `debugging` first, `scope: {max_files: 12, max_loc: 500}` and a cap
of $14.00.

- **`debugging` is dropped at resolve time when every cause is `known`.** _(PR-2)_ This is a new skip-rule,
  `causes-known`, printed and recorded like the others. It follows from the brief and is not a guess
  about size, so `--no-skip-rules` does not switch it off.
- **Without triage** (picked by hand), either recipe treats the whole request as one fix, `F-1`. In
  `fix-batch` its cause counts as `unproven`.
- **Security comes after QA,** as in `bugfix` today, so its gate sees every line written before it,
  including rounds QA sent back. Remediation after it is not re-tested, also as in `bugfix`.
- **`plan: false`** runs development as one pass with no plan-approval pause. The approved brief, or
  the debugger's prescription, is the plan. This is a new optional phase field; without it
  development keeps its two passes.
- **No `test` phase.** The developer writes the failing test first; QA adds what is missing.
- **Limits** count all changed files and lines, tests included. The measured runs were 55 lines for
  one fix and 392 for three, so the numbers in the recipes are only starting defaults.
- **A project sets its own limits** in `.sdlc/sdlc.local.yaml`, by recipe name, next to `cost_caps`:

  ```yaml
  scope_limits:
    quick-fix: { max_files: 8, max_loc: 300 }
    fix-batch: { max_loc: 800 }        # max_files stays at the recipe's 12
  ```

  - Each field replaces the recipe's value; a field left out keeps it. `null` removes that limit.
  - An invalid value, or a recipe that has no scope gate, is warned about and ignored. A name that is
    not the running recipe is ignored silently, and `"*"` is not supported.
  - The resolver prints an override with the old value, as it does for a cost cap, and the dry run
    shows the limits in force.
  - The resolved limits are saved in `_run.json`, so a resumed run is judged by the ones it started
    with.
  - Limits never affect the sensitive-path check or the secret check: raising or removing them cannot skip `security`.
- **Caps** follow the existing method: per-phase p90, gated phases at half, times 1.2. They stop a
  runaway and are not a budget. Backlog N1-c re-derives all of them later.

### 5. How a batch runs _(PR-2)_

PR-1 already has two of these rules for `quick-fix`: one commit per fix, with the id only in the report,
and fix ids in review findings.

These rules belong to `quick-fix` and `fix-batch` only. Any other recipe gets the triage as context
and keeps its own behaviour.

- **Debugging** makes one pass over all fixes with an `unproven` cause and checks nothing that is
  already `known`. It returns one machine-read line with a verdict for each:
  `FIXES: F-1=diagnosed F-2=inconclusive F-3=split`. `split` means the fix is larger or riskier than
  the triage said.
- Only `known` and `diagnosed` fixes go on. The others are left out of this run, listed in the pull
  request under "Not fixed in this run", and named in the final summary with a suggested brief.
- If nothing is left to fix, the run stops there and says so. That is a result, not a failure.
- A missing or unreadable `FIXES:` line repeats the phase once, then stops the run.
- **Development** makes one commit per fix, with the fix id in its report and not in the commit
  message.
- **Review, QA and the pull request** cover the whole batch once. Review findings and QA results
  carry the fix id.

### 6. The check after the code

The triage is a promise; the diff is the fact. The check happens at the `security` phase's
`gate: {scope: true}`, the last point before remediation and the pull request.

- **Baseline.** `run/cli.mjs scope <slug> --start` saves the working tree and the HEAD commit in the
  run's `.checkpoint/_scope.json`. The orchestrator runs it when it writes `_run.json`, after the
  right worktree has been settled. `--resume` keeps the saved one, and so does "start fresh". The
  check therefore measures this run's change, not the whole branch, which matters on an open pull
  request.
- **One command**, `run/cli.mjs scope <slug>`, measures the disk, HEAD and the index against that
  tree, takes each path at its largest version, and gives one verdict:

| Verdict | When | What happens |
|---|---|---|
| `within` | Inside the limits, no sensitive path, no secret word in an added line, everything readable | `security` is skipped at no cost |
| `sensitive` | A changed path matches the sensitive list, or an added line holds a secret word | `security` runs, then gated `remediation` as today |
| `oversize` | Over the resolved `max_files` or `max_loc` | The policy's `on_cap` decides: `ask` offers continue or stop, and becomes a stop in a headless run; `continue` goes on; `abort` stops. Going on always runs `security` |
| `unknown` | Anything that could not be measured: no baseline, no change found, a binary file, a moved, nested or edited submodule, an untracked file over 5 MB, changed git attributes, content behind a git filter | `security` runs |

- `oversize` together with a sensitive path is treated as `oversize`.
- **The skip needs proof.** `security` is skipped only when the command exits 0 and its output says
  `run_security: false`. A failed command or unreadable output runs it.
- **Secret scan.** The command looks for secret words (`password`, `secret`, `token`, `bearer`, API
  and AWS key names) in the lines the run added and in every commit it made. It reports path, line and
  commit, never the value. Development still gets the older secret-scan instruction, but its report
  decides nothing.
- **Push check.** A push also publishes lines that a later commit removed. For a recipe with a scope,
  `run/cli.mjs scope <slug> --push` runs before `documentation`, and the phase repeats it after its last
  commit. It answers `clear`, `ask`, or, headless, `stop`. An entry is resolved when the developer
  classified it as `harmless` in the remediation report or the user chose to push anyway. The approval
  covers exactly the entries shown. History that could not be read is asked about too. Agents never
  rewrite history.
- **Sensitive list.** The core list extends today's `SENSITIVE_PATH` with payments, billing,
  subscriptions, permissions, consent and migrations. A foundation manifest and `sdlc.local.yaml` may
  add patterns under `sensitive_paths`; they cannot remove any. Android adds the manifest, network
  security configuration, shrinker rules and keystores.
- The `lightweight-no-db` skip-rule never removes a phase that has a scope gate. The gate decides on
  the real diff.
- What the check cannot see is listed in [[decisions/ADR-0056-a-fix-brief-carries-its-triage]].

### 7. Proof is made once _(PR-2)_

| Phase | Owns |
|---|---|
| Debugging | Reproduces the defect and records the steps and the "before" result |
| Development | Runs the same steps after the change and records the "after" result with the commit |
| QA | Does not repeat that proof when the code is unchanged since. Checks **Must not change**, the final build, and one confirming pass per fix. Repeats the proof in full only if production code changed after it |

- For a `known` cause there is no debugging phase, so development records "before" as well.
- `proof: device` lifts, for this run, the shipped rule that QA leaves device checks to CI. Which
  device, and what is forbidden on it, still comes from the brief's constraints.
- `proof: manual` runs host checks only. The missing device proof is listed in the pull request as
  "to check by hand" and is never reported as passed. Debugging may still return `diagnosed` from
  code, logs or a host reproduction; otherwise the fix is `inconclusive`.

### 8. Phases without a business analyst

Today's prompts point development, review and QA at `01-business-analysis.md`. When the recipe has
no such phase, they are pointed at `_brief.md`, and the **Expected** lines are the acceptance
criteria. If the branch already has an open pull request, the documentation phase updates it instead
of trying to create a second one. This holds in every recipe.

Outside docs repo mode, the same phase now does its git work through tested commands, because the edge cases failed where only
prose described them:

- `run/cli.mjs leftovers` commits the files the run left uncommitted, but only those a phase report or
  the phase's own list names. Every committed path is printed, and the rest is listed.
- `run/cli.mjs push-branch` pushes without force and never to a base branch.
- `run/cli.mjs pr-body` replaces this run's section of the description and keeps every other byte.
- Output of hooks and remotes is never shown: only the step, the exit code and git's push status.

Docs repo mode keeps its own steps: `git add -A` in the docs worktree, a plain `git push`, and a pull
request text regenerated from all runs. It follows the output rule by instruction only.

### 9. Telemetry _(PR-3)_

Until then the verdict and the numbers are only in the run's `.checkpoint/_scope.json`.

`_telemetry.json` gains a `triage` block: the brief's values, the row that matched, the `scope`
verdict with files and lines, and the fixes left out. A run where the user overrode the table is
marked. This is what shows later whether the labels were right.

## Constraints

- Selection stays inside the one start command, deterministic and without a model.
- The plugin ships no dependencies; the schema and the hand-written validator change together, and
  the existing differential test covers both.
- A brief without `triage` and every existing recipe keep their phases and selection. They do see §8
  and a development secret scan that prints words, not lines. The changelog lists every change.
- New recipe names are reserved in `RESOLVER.md`.

## Delivery

| PR | Scope |
|---|---|
| PR-1 _(implemented)_ | Triage parsing and validation, the selection tier with resume and policy handling, `quick-fix`, `plan: false`, the scope gate and command, the secret scan and push check, `scope_limits`, `sensitive_paths`, prompts without a business analyst, updating an open pull request, the commit and push commands, the ADR and user docs for all of it. Until PR-2, row 5 resolves to the profile's default recipe |
| PR-2 | `fix-batch`, `causes-known`, the `FIXES:` line, left-out fixes, proof ownership and the `proof` values, row 5 as designed |
| PR-3 | The `/sdlc:brief` fix path, the hint, the `triage` block in telemetry and `/sdlc:report`, dry-run evals, user docs for these |

Each PR can be released alone. `quick-fix` never ships without its scope gate, and `fix-batch` never
ships without the rules for a fix that could not be diagnosed. Until PR-3 the triage block is
written by hand or by the session that writes the brief.

## How we will know it works

- Each table row, scope verdict, `scope_limits` rule and malformed field has a test; dry-run evals
  cover a one-fix brief, a batch brief and a sensitive brief.
- The seven requests above, written as briefs with triage, resolve to the expected recipe on a
  fresh branch and on an open pull request alike.
- After five real runs of each recipe, compare cost and time per fix with the two measured runs and
  the earlier `bugfix` runs, and count `oversize`, `sensitive` and overridden runs. Limits and caps
  are revisited then.

## Decisions made in this note, open to correction

1. Triage outranks `active_workflow`.
2. Small-fix recipes skip plan approval.
3. The default limits: 5 files and 200 lines, 12 files and 500 lines. A project overrides them with
   `scope_limits` (requested by the user, 2026-12-29).
4. Sensitive or wide fixes take the full default recipe, even when the cause is known.
5. A fix that cannot be diagnosed is left out, and the rest of the batch continues.
6. More than five fixes in one brief halts.
7. Security runs after QA in both recipes, so an oversize change is noticed only then.

## Left to the builder

Module layout, exact wording of prints and errors, the full sensitive-path patterns, and how the
orchestrator document is edited.
