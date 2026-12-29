import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTriage, selectByTriage } from "../../../plugins/sdlc/tools/resolve/triage.mjs";

const FIX = { kind: "fix", surface: "one-area", risk: "none", proof: "host",
  fixes: [{ id: "F-1", title: "Thumb fades in", cause: "known" }] };
const err = (patch) => parseTriage({ ...FIX, ...patch }).error;

test("absent is valid and other needs nothing else", () => {
  assert.deepEqual(parseTriage(undefined), { triage: null, error: null });
  assert.deepEqual(parseTriage({ kind: "other" }), { triage: { kind: "other" }, error: null });
  assert.deepEqual(parseTriage(FIX), { triage: FIX, error: null });
});

test("other drops the remaining known keys", () => {
  assert.deepEqual(parseTriage({ ...FIX, kind: "other" }), { triage: { kind: "other" }, error: null });
});

test("every malformed field is named", () => {
  assert.equal(parseTriage(null).error, "`triage` must be a mapping");
  assert.equal(parseTriage([]).error, "`triage` must be a mapping");
  assert.equal(err({ kind: "bug" }), "`triage.kind` must be one of fix, other");
  assert.equal(err({ surface: undefined }), "`triage.surface` must be one of one-area, several");
  assert.equal(err({ risk: "low" }), "`triage.risk` must be one of none, sensitive");
  assert.equal(err({ proof: "ci" }), "`triage.proof` must be one of host, device, manual");
  assert.equal(err({ fixes: [] }), "`triage.fixes` must list at least one fix");
  assert.equal(err({ fixes: ["F-1"] }), "`triage.fixes[0]` must be a mapping");
  assert.equal(err({ fixes: [{ id: "1", title: "a", cause: "known" }] }), "`triage.fixes[0].id` must look like F-1");
  assert.equal(err({ fixes: [FIX.fixes[0], FIX.fixes[0]] }), "`triage.fixes[1].id` repeats F-1");
  assert.equal(err({ fixes: [{ id: "F-1", title: " ", cause: "known" }] }), "`triage.fixes[0].title` is required");
  assert.equal(err({ fixes: [{ id: "F-1", title: "a", cause: "maybe" }] }), "`triage.fixes[0].cause` must be one of known, unproven");
  assert.equal(err({ size: "small" }), "unknown key `triage.size`");
  assert.equal(parseTriage({ kind: "other", size: "small" }).error, "unknown key `triage.size`");
});

test("an error yields no triage", () => {
  assert.equal(parseTriage({ ...FIX, risk: "low" }).triage, null);
});

const QUICK = { name: "quick-fix", origin: "plugin", file: "quick-fix.yaml",
  doc: { name: "quick-fix", phases: ["development", { name: "review", loop: { return_to: "development", max_rounds: 2 } }, "qa", "documentation"] } };
const select = (patch = {}, opts = {}) =>
  selectByTriage({ triage: { ...FIX, ...patch }, recipes: [QUICK], profileDefault: "android-feature", ...opts });
const fixes = (...causes) => causes.map((cause, i) => ({ id: `F-${i + 1}`, title: "t", cause }));

test("selection abstains without a fix triage", () => {
  for (const triage of [null, { kind: "other" }]) {
    assert.equal(selectByTriage({ triage, recipes: [QUICK], profileDefault: "android-feature" }), null);
  }
});

test("more than five fixes halt, five do not", () => {
  const six = Array(6).fill("known");
  const halt = { halt: "❌ --brief: 6 fixes in one brief — the limit is 5. Split it into several briefs, or pass --workflow=NAME." };
  assert.deepEqual(select({ fixes: fixes(...six) }), halt);
  assert.deepEqual(select({ fixes: fixes(...six), risk: "sensitive" }), halt, "row 2 is checked before row 3");
  assert.equal(select({ fixes: fixes(...six.slice(1)) }).row, 5);
});

test("each table row names its recipe and its facts", () => {
  const cases = [
    [{ risk: "sensitive" }, "android-feature", 3, "1 fix, cause known, one area, sensitive"],
    [{ fixes: fixes("known", "known"), surface: "several" }, "android-feature", 3, "2 fixes, causes known, several areas"],
    [{}, "quick-fix", 4, "1 fix, cause known, one area"],
    [{ fixes: fixes("unproven") }, "android-feature", 5, "1 fix, cause unproven, one area"],
    [{ fixes: fixes("known", "unproven") }, "android-feature", 5, "2 fixes, cause unproven, one area"],
    [{ fixes: fixes("known", "known") }, "android-feature", 5, "2 fixes, causes known, one area"],
  ];
  for (const [patch, name, row, facts] of cases) {
    assert.deepEqual(select(patch), { name, row, print: `🧭 Triage: ${facts} → '${name}'. Override with --workflow=NAME.` });
  }
});

test("without a profile default the full pipeline is 'default'", () => {
  assert.equal(select({ risk: "sensitive" }, { profileDefault: null }).name, "default");
});

test("a policy quick-fix cannot satisfy takes the profile default and says why", () => {
  assert.deepEqual(select({}, { requiredPhases: ["review", "test"], policyName: "goal" }), {
    name: "android-feature", row: 4,
    print: "🧭 Triage: 1 fix, cause known, one area → 'android-feature' (policy 'goal' requires test, which 'quick-fix' does not run). Override with --workflow=NAME.",
  });
  assert.equal(select({}, { requiredPhases: ["review"], policyName: "careful" }).name, "quick-fix");
});

test("the policy is judged on the project's own quick-fix when it shadows the plugin's", () => {
  const own = { ...QUICK, origin: "project", doc: { name: "quick-fix", phases: ["development", { parallel: ["review", "test"] }] } };
  assert.equal(select({}, { recipes: [QUICK, own], requiredPhases: ["review", "test"], policyName: "goal" }).name, "quick-fix");
});

test("a broken quick-fix recipe is still chosen, so its own error is reported", () => {
  const broken = { ...QUICK, doc: { name: "quick-fix", phases: [null] } };
  assert.equal(select({}, { recipes: [broken], requiredPhases: ["test"], policyName: "goal" }).name, "quick-fix");
});
