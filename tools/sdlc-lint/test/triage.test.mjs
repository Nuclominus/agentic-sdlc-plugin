import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTriage } from "../../../plugins/sdlc/tools/resolve/triage.mjs";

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
