// /sdlc:doctor's jq check (resolve/hooktools.mjs): a jq that exists but cannot run disables hooks silently.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { findOnPath, jqFailure, hooksUsingJq, jqReport, renderHookTools } from "../../../plugins/sdlc/tools/resolve/hooktools.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKS = "#!/bin/sh\ncat >/dev/null\necho yes\n";

function scratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-hooktools-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function bin(dir, name, body) {
  mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, name, "jq");
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}
const pathOf = (dir, ...names) => ({ PATH: names.map((n) => join(dir, n)).join(delimiter) });

test("a working jq is ok and needs no fix", () => scratch((dir) => {
  const jq = bin(dir, "a", WORKS);
  const r = jqReport({ env: pathOf(dir, "a") });
  assert.deepEqual([r.status, r.path, r.error, r.fix], ["ok", jq, null, null]);
  assert.equal(renderHookTools([r]), `Hook tools:\n  ✅ jq: ${jq}`);
}));

test("no jq on PATH is missing; a directory or a non-executable file named jq is not one", () => scratch((dir) => {
  mkdirSync(join(dir, "a", "jq"), { recursive: true });
  chmodSync(bin(dir, "b", WORKS), 0o644);
  const r = jqReport({ env: pathOf(dir, "a", "b") });
  assert.deepEqual([r.status, r.path], ["missing", null]);
  assert.match(renderHookTools([r]), /jq: not on PATH\n {5}fix: Install jq/);
  assert.equal(jqReport({ env: {} }).status, "missing", "an unset PATH does not throw");
}));

test("a jq the system cannot execute is broken, and a working one behind it is named", () => scratch((dir) => {
  const bad = bin(dir, "a", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]));
  const good = bin(dir, "b", WORKS);
  const r = jqReport({ env: pathOf(dir, "a", "b") });
  assert.deepEqual([r.status, r.path, r.working_path], ["broken", bad, good]);
  assert.ok(r.error);
  assert.equal(r.fix, `Remove ${bad} or put ${good} earlier on PATH.`);
  const alone = jqReport({ env: pathOf(dir, "a") });
  assert.equal(alone.working_path, null);
  assert.match(alone.fix, /Reinstall jq/);
}));

test("a jq that starts but fails or answers wrongly is broken, with the reason", () => scratch((dir) => {
  assert.equal(jqFailure(bin(dir, "a", "#!/bin/sh\necho 'boom' >&2\nexit 3\n")), "boom");
  assert.equal(jqFailure(bin(dir, "b", "#!/bin/sh\nexit 4\n")), "exit code 4");
  assert.match(jqFailure(bin(dir, "c", "#!/bin/sh\necho no\n")), /wrong answer/);
}));

test("a jq that exits without reading its input is judged by its exit code, not by the broken pipe", () => scratch((dir) => {
  const input = `{"ok":"yes"}${" ".repeat(5e6)}`;
  assert.equal(jqFailure(bin(dir, "a", "#!/bin/sh\nexit 4\n"), input), "exit code 4");
  assert.equal(jqFailure(bin(dir, "b", "#!/bin/sh\necho 'boom' >&2\nexit 3\n"), input), "boom");
}));

test("affected hooks come from the enabled plugins' scripts; comments and disabled plugins do not count", () => scratch((dir) => {
  const plugin = (name, files) => {
    mkdirSync(join(dir, name, "hooks"), { recursive: true });
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, name, "hooks", f), body);
    return { installPath: join(dir, name) };
  };
  const installs = new Map([
    ["one@m", plugin("one", { "uses.sh": "x=$(echo | jq -r .a)\n", "comment.sh": "# needs jq -r\n", "flag.sh": "gh --jq .a\n", "hooks.json": "jq -r" })],
    ["off@m", plugin("off", { "uses.sh": "jq -n 1\n" })],
    ["nohooks@m", { installPath: join(dir, "none") }],
  ]);
  assert.deepEqual(hooksUsingJq(installs, { "off@m": false }), ["one/uses.sh"]);
  const r = jqReport({ installs, enabled: { "off@m": false }, env: {} });
  assert.match(renderHookTools([r]), /may skip their check without a message, or refuse to run: one\/uses\.sh/);
}));

test("every shipped hook that tests for jq is listed", () => {
  const installs = new Map(["sdlc", "android-foundation"].map((n) => [`${n}@agentic-sdlc`, { installPath: join(REPO, "plugins", n) }]));
  const expected = ["android-foundation", "sdlc"].flatMap((n) => readdirSync(join(REPO, "plugins", n, "hooks"))
    .filter((f) => f.endsWith(".sh") && readFileSync(join(REPO, "plugins", n, "hooks", f), "utf8").includes("command -v jq"))
    .map((f) => `${n}/${f}`)).sort();
  assert.ok(expected.includes("sdlc/pre-commit-guard.sh"));
  assert.deepEqual(hooksUsingJq(installs), expected);
});

test("findOnPath keeps lookup order and drops repeated entries", () => scratch((dir) => {
  const a = bin(dir, "a", WORKS), b = bin(dir, "b", WORKS);
  assert.deepEqual(findOnPath("jq", pathOf(dir, "b", "a", "b")), [b, a]);
}));
