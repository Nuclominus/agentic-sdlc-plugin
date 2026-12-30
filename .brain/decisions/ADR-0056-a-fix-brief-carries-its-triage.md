---
adr: 56
status: accepted
date: 2026-12-30
supersedes: null
---

# ADR-0056 — A fix brief carries its triage, and the real diff is checked against it

## Context

A one-fix run with 7 changed production lines cost $7.86 and took 123 minutes. The recipe that fits
such a fix was never picked. Selection before a run cannot use the size of the change, because the
code does not exist yet ([[decisions/ADR-0040-an-empty-diff-is-size-unknown]]), and the text of a
request does not say whether the cause is known or the area is risky.

Labelling a task "small" is also a way to lose the security review. A label is a promise, so
something has to check it before the change is published. The measurements and the full design are
in [[planning/f2-small-fix-triage]].

## Decision

**Facts before the run.**

1. A brief may carry a `triage` block. People or a brief-writing session fill in the facts; the
   resolver picks the recipe from them with a fixed table (`resolve/triage.mjs`). No model decides.
2. Triage ranks above `active_workflow`: it describes this task, the setting describes the project.
   `--workflow=NAME` and a recipe named in the request still win, and `--no-auto-workflow` turns
   triage off. A resumed run whose saved brief carries triage, or whose `_run.json` carries a `scope`,
   keeps the recipe it started with. The saved scope outlives an explicit `--workflow` on resume, so
   the push check cannot be switched off.
3. A sensitive or wide fix takes the profile's full recipe, even when the cause is known. A policy
   that requires a phase `quick-fix` lacks also falls back to the full recipe.
4. The core recipe `quick-fix` runs development in one pass (`plan: false`): the brief is the plan.

**A check after the code.**

5. `security` in `quick-fix` carries `gate: {scope: true}`. `run/cli.mjs scope` compares the working
   tree with the one saved before the first phase. **Security is skipped only when the command exits
   0 with `run_security: false`.** Anything unreadable, unmeasurable or unknown runs security.
6. The check measures the disk, HEAD and the index together and takes each path at its largest
   version, so a change cannot hide in one of them.
7. The command itself scans the added lines and every commit of the run for secret words. It
   reports path, line and commit, never a value. The developer's own report plays no part.
8. Projects set their limits with `scope_limits` and add patterns with `sensitive_paths`. Limits
   never affect the sensitive-path or secret check, and patterns can only be added.
   A skip holds only for the change that was judged: a resume before documentation finished removes it
   (`scope --resume`) and the check runs again.
9. An oversize change follows the policy's `on_cap`; going on always runs security.

**Before the push.**

10. A push publishes every commit, including lines a later commit removed. For a recipe with a scope,
    `scope --push` runs before `documentation`, and the phase repeats it after its last commit. An
    unresolved entry, or history that could not be read, asks the user; a headless run stops.
11. Agents never rewrite history. The developer may classify an entry as `harmless` or `real`; only
    `harmless` or the user's approval clears it. An approval of unreadable content holds for exactly
    that content, so the phase's own later commit does not ask again.
12. Outside docs repo mode, the git work of the documentation phase is code, not prose (`run/publish.mjs`: `leftovers`,
    `push-branch`, `pr-body`). It commits only files that a phase report or the phase's own list
    names, refuses base branches (the default of
    the remote, the configured `base_branch`, the open pull request's base and the usual names), and updates an open pull request instead of creating a second one.
13. Output of hooks and remotes is never printed. A failure shows the step, the exit code and git's
    own recognised push status.
14. `push-branch` runs the secret guard itself, right before `git push`: `pre-commit-guard.sh --push`
    reads every file version added or changed by the commits the target does not have yet, renames
    included. The target itself says what it has: `git ls-remote` for every push address, never local
    tracking refs or remote names. The branch is resolved to a commit id once, and that id is scanned
    and pushed. Tied `pushInsteadOf` rules or a `vcs` setting stop the push. An empty target gets the whole history scanned. It fails closed: a
    target that cannot be asked, a match, a missing script or any unexpected exit stops the push. The
    patterns stay in the script. A hook sees only the command text, and the text does not tell which
    repository, commits or base are published.
15. The Android `git-guard.sh` treats `push-branch` as a push in the hook's own directory, so the phase
    runs it unchained. A command a hook blocks is returned as `PUSH_REJECTED`; the phase never works
    around it.

## Rejected

- **Finding the pushed content from the hook's command text.** A failing or dynamic `cd`, a scan of
  another repository, a commit chained before the push, a wrong comparison base, and renamed or quoted
  paths each got past it.
- **Recipes picked only by hand, or wider `match:` patterns.** Nobody is told about a wrong pick, and
  text does not carry the facts.
- **A triage phase inside the run.** The phase list would change mid-run, against
  [[decisions/ADR-0019-the-run-start-is-one-command]].
- **Trusting the developer's own secret-check line.** The skip would depend on a model's wording, and
  files written by later phases would be missed.
- **Scanning whole changed files for secret words.** It fired on 74% of small commits in this
  repository, against 20% for added lines only.
- **Filtering secrets out of hook and server output.** Four versions each left a gap, so nothing
  from them is printed.

## Consequences

`quick-fix` has six phases. When the diff kept the promise, security is skipped at no cost, and
remediation with it, so four run: development, review, QA and documentation. The doubtful cases cost an extra security run, by design.

Existing recipes keep their phases and selection. Outside docs repo mode, their documentation phase now
commits leftover files, guards the base branch and updates an open pull request.

Known limits:

- **Not measured:** work committed and reverted by a later commit does not count for size or
  sensitive paths. Secrets in it are found.
- **Not scanned:** commit messages; unpushed commits from before the run; new ignored files; the
  run's own `docs/plans` and `.sdlc`; a value whose line holds none of the listed words.
- **Always `unknown`, so security runs:** uncommitted edits in a docs submodule, moved or nested
  submodules, untracked files over 5 MB, `.gitattributes` changes, binary files.
- A harmless word such as `token` in an added line runs security. In a commit that was undone it can
  also stop a headless run. Nobody verifies the developer's `harmless`.
- The push check covers only recipes with a scope, and only the phase named `documentation`.
- A rerun without `--resume`, after an attempt that finished no phase, takes a new baseline, so
  leftover code counts as already there.
- A user's edit in a file that a phase report names is committed with it. Every committed path is
  printed.
- Docs repo mode does not use the commands of decision 12. It commits the docs worktree with
  `git add -A`, runs a plain `git push` and regenerates the whole pull request text. There the output
  rule and the base-branch rule are instructions only. The push check of decision 10 still applies.
- Without a working `gh`, an existing pull request is not updated.
- A `receivepack` setting that wraps another repository is not noticed: the asked repository then
  differs from the one written to.
- The scope check needs git 2.31. With an older git security always runs and the push check asks.
- A misspelt recipe name in `scope_limits` is ignored silently, and `"*"` is not supported.
- The secret guard of `push-branch` also stops on a key that a later commit of the branch removed. Only
  the user can resolve that, by rewriting the branch or pushing it. The hook for a plain `git push` keeps
  its older gaps (backlog F2-b).
- Commits the target has but this clone lacks exclude nothing. If its branches moved on, an old key it
  already holds can stop the push until a `git fetch`; the message says so.
- No pipeline run by a model has exercised the new instructions yet. The paid evaluation is owed.

Still to come: `fix-batch`, dropping `debugging` for known causes, left-out fixes and proof ownership
(PR-2); the `/sdlc:brief` fix path, the hint, telemetry and dry-run evals (PR-3).

## Related
- Implemented by: #344 (PR-1 of F2)
- Relates to: [[planning/f2-small-fix-triage]], [[decisions/ADR-0040-an-empty-diff-is-size-unknown]], [[decisions/ADR-0042-brief-intake-is-a-standalone-skill-not-an-agent]], [[decisions/ADR-0045-orchestration-policies]], [[decisions/ADR-0018-reviewers-do-not-write-code]]
