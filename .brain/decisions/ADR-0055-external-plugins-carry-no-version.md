---
adr: 55
status: accepted
date: 2026-12-29
supersedes: null
---

# ADR-0055 — External plugins carry no version

## Context

The marketplace named versions of software it does not ship:

- The Android skill matrix recorded the catalog version it was triaged against
  (`source.catalog_version`), and `/sdlc:doctor` reported any other installed version as drift.
- Both `runtime-dependencies.json` files gave superpowers a version range. Nothing enforced it; the
  preflight only printed it, in place of the version actually installed.
- Docs repeated these numbers in examples, where they went stale.

The install commands already fetch the latest release, so the numbers constrained nothing. They only
made a user on a newer catalog look out of step.

## Decision

1. **No version of an external plugin, skill catalog or CLI is written** in manifests, skill sets or
   docs. They are named only. Example output uses `<installed version>`.
2. **Installs follow the latest.** The doctor prints the installed version and the declared
   `update_command`.
3. **The matrix is compared by content.** The sync script and the doctor look at which skills exist
   and whether they changed, never at a version number. `source.synced_at` stays as the triage date.
4. Versions read from the machine at run time stay: the preflight stamp needs them to notice that a
   dependency changed.

Out of scope: our own plugin versions, minimum host tools (git), and history (released changelog
sections, change notes, review records).

## Consequences

- A new catalog release with the same skills needs no sync.
- An upstream change can reach users before the matrix is re-triaged. New skills stay unassigned
  until then, and the doctor lists them.
- The preflight cannot reject an old superpowers. It never could; missing skills are what it checks.

## Related
- Relates to: [[decisions/ADR-0036-a-skill-catalog-is-a-runtime-dependency-a-skill-set-is-its-matrix]],
  [[decisions/ADR-0028-an-external-dependency-is-never-a-marketplace-entry]],
  [[components/android-foundation]]
