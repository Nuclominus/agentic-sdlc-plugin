import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { startScope, judgeScope, checkScope, answerScope, checkPush } from "../lib/run.mjs";
import { loadCheckpoints } from "../../../plugins/sdlc/tools/run/reentry.mjs";
import { SCOPE_SENSITIVE_PATHS, SCOPE_GATED_INJECTION, SECRET_WORDS, SECURITY_LITE_INJECTION } from "../../../plugins/sdlc/tools/resolve/skiprules.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(resolve(HERE, "..", "..", ".."), "plugins", "sdlc", "tools", "run", "cli.mjs");

const LIMITS = { max_files: 5, max_loc: 200 };
const SCOPE = { ...LIMITS, sensitive_paths: SCOPE_SENSITIVE_PATHS };
const file = (path, added = 1, deleted = 0, binary = false) => ({ path, added, deleted, binary });
const many = (n, added = 1) => Array.from({ length: n }, (_, i) => file(`src/F${i}.kt`, added));
const judge = (files, limits = LIMITS, sensitive = SCOPE_SENSITIVE_PATHS) => judgeScope({ files, limits, sensitive });

// ---------------------------------------------------------------- judgeScope

test("a change exactly at both limits is within, one more file or line is oversize", () => {
  const at = judge([...many(4, 10), file("src/Last.kt", 100, 60)]);
  assert.deepEqual([at.verdict, at.files, at.loc, at.sensitive_files], ["within", 5, 200, []]);
  assert.equal(at.reason, "inside the limits, no sensitive path");
  assert.equal(judge(many(6)).verdict, "oversize");
  assert.equal(judge([file("src/A.kt", 150, 51)]).verdict, "oversize");
});

test("a sensitive path outranks a small size, and oversize outranks the sensitive path", () => {
  const small = judge([file("src/auth/Login.kt")]);
  assert.deepEqual([small.verdict, small.sensitive_files], ["sensitive", ["src/auth/Login.kt"]]);
  const big = judge([file("src/auth/Login.kt", 300), file("src/A.kt")]);
  assert.deepEqual([big.verdict, big.sensitive_files], ["oversize", ["src/auth/Login.kt"]]);
});

test("a binary file, no change and no measurement are unknown", () => {
  assert.equal(judge([file("logo.png", 0, 0, true)]).verdict, "unknown");
  assert.equal(judge([]).verdict, "unknown");
  assert.equal(judge(null).verdict, "unknown");
  assert.equal(judge([file("auth/logo.png", 0, 0, true)]).verdict, "sensitive");
  assert.equal(judge([...many(5), file("logo.png", 0, 0, true)]).verdict, "oversize");
});

test("null limits mean no limit, and the sensitive list still applies", () => {
  const none = { max_files: null, max_loc: null };
  assert.equal(judge([file("src/A.kt", 5000)], none).verdict, "within");
  assert.equal(judge([file("src/A.kt", 5000), file("billing/Pay.kt")], none).verdict, "sensitive");
});

test("malformed limits or patterns are unknown, whatever the size", () => {
  const huge = [file("auth/A.kt", 9999)];
  for (const limits of [undefined, null, {}, { max_files: 5 }, { max_loc: 200 }, { max_files: 0, max_loc: 200 },
    { max_files: "5", max_loc: 200 }, { max_files: 5, max_loc: 1.5 }, { max_files: 5, max_loc: -1 }]) {
    for (const files of [many(1), huge]) assert.equal(judgeScope({ files, limits, sensitive: ["auth"] }).verdict, "unknown", JSON.stringify(limits));
  }
  for (const sensitive of [null, [], "auth", ["(["], ["auth", ""], ["auth", 7]]) {
    for (const files of [many(1), huge]) assert.equal(judgeScope({ files, limits: LIMITS, sensitive }).verdict, "unknown", JSON.stringify(sensitive));
  }
  assert.equal(judgeScope({ files: many(1), limits: LIMITS }).verdict, "unknown");
});

// ---------------------------------------------------------------- real git

function world({ scope = SCOPE, onCap = "ask" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scope-"));
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" });
  const checkpointDir = join(root, "docs", "plans", "x", ".checkpoint");
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const manifest = (run_id = "run-1", extra = {}) => writeFileSync(join(checkpointDir, "_run.json"), JSON.stringify({
    run_id, task_slug: "x", workflow: "quick-fix", resolved_phases: [{ name: "development", kind: "plain" }],
    policy_values: { global: { on_cap: onCap } }, scope, ...extra }));
  const w = {
    root, git, checkpointDir, write, manifest,
    start: (cwd = root) => startScope({ checkpointDir, cwd }),
    check: (opts = {}) => checkScope({ checkpointDir, cwd: root, headless: false, ...opts }),
    state: () => JSON.parse(readFileSync(join(checkpointDir, "_scope.json"), "utf8")),
    cli: (args, { env = {}, cwd = root } = {}) => {
      const base = { ...process.env };
      delete base.SDLC_NONINTERACTIVE;
      return spawnSync(process.execPath, [CLI, "scope", ...args], { cwd, encoding: "utf8", env: { ...base, ...env } });
    },
  };
  mkdirSync(checkpointDir, { recursive: true });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  write("a.txt", "one\n");
  write("b.txt", "one\n");
  write("auth/Token.kt", "class Token\n");
  git("add", "a.txt", "b.txt", "auth/Token.kt");
  git("commit", "-qm", "init");
  manifest();
  return w;
}
const scenario = (name, opts, fn) => test(name, () => {
  const w = world(opts);
  try { fn(w); } finally { rmSync(w.root, { recursive: true, force: true }); }
});

scenario("committed, uncommitted and untracked changes after the start all count, earlier ones do not", {}, (w) => {
  w.write("b.txt", "one\nbefore\n");
  w.write("early.txt", "before\n");
  assert.match(w.start().start_tree, /^[0-9a-f]{40,64}$/);
  w.write("a.txt", "one\ntwo\n");
  w.git("commit", "-qm", "change", "a.txt");
  w.write("b.txt", "one\nbefore\nafter\n");
  w.write("new.txt", "1\n2\n3\n");
  w.write("docs/plans/x/02-development.md", "report\n");
  w.write(".sdlc/sdlc.local.yaml", "a: 1\n");
  const status = w.git("status", "--porcelain");
  const r = w.check();
  assert.deepEqual([r.verdict, r.action, r.run_security, r.files, r.loc, r.warnings], ["within", null, false, 3, 5, []]);
  assert.equal(w.git("status", "--porcelain"), status);
  assert.deepEqual(readdirSync(w.checkpointDir).sort(), ["_run.json", "_scope.json"]);
  const [saved] = w.state().checks;
  assert.deepEqual(Object.keys(saved).sort(), ["action", "at", "files", "loc", "secret_history", "secret_matches", "secret_off_disk", "sensitive_files", "tree", "verdict"]);
});

scenario("deleting a sensitive file is sensitive", {}, (w) => {
  w.start();
  rmSync(join(w.root, "auth/Token.kt"));
  const r = w.check();
  assert.deepEqual([r.verdict, r.run_security, r.sensitive_files], ["sensitive", true, ["auth/Token.kt"]]);
});

scenario("renaming a sensitive file away is sensitive, even with rename detection configured", {}, (w) => {
  w.git("config", "diff.renames", "copies");
  w.start();
  renameSync(join(w.root, "auth/Token.kt"), join(w.root, "Plain.kt"));
  const r = w.check();
  assert.deepEqual([r.verdict, r.files, r.sensitive_files], ["sensitive", 2, ["auth/Token.kt"]]);
});

scenario("a second start keeps the first tree and its checks, a new run_id replaces both", {}, (w) => {
  const first = w.start().start_tree;
  w.write("a.txt", "one\ntwo\n");
  w.check();
  assert.equal(w.start().start_tree, first);
  assert.equal(w.state().checks.length, 1);
  w.manifest("run-2");
  const r = w.check();
  assert.deepEqual([r.verdict, r.run_security], ["unknown", true]);
  rmSync(join(w.checkpointDir, "_scope.json"));
  w.manifest("run-1");
  w.start();
  w.manifest("run-2");
  const second = w.start().start_tree;
  assert.notEqual(second, first);
  assert.deepEqual(w.state(), { run: "run-2", start_tree: second, start_head: w.git("rev-parse", "HEAD").trim(), checks: [] });
});

scenario("a start after a phase ran takes no baseline, and the check is unknown", {}, (w) => {
  writeFileSync(join(w.checkpointDir, "development.json"), JSON.stringify({ phase: "development", status: "completed" }));
  assert.deepEqual(w.start(), { start_tree: null, warnings: ["WARN: scope baseline not taken — phases already ran; security will run"] });
  assert.equal(w.state().start_tree, null);
  w.write("a.txt", "one\ntwo\n");
  const r = w.check();
  assert.deepEqual([r.verdict, r.action, r.run_security, r.files, r.loc], ["unknown", null, true, null, null]);
  rmSync(join(w.checkpointDir, "development.json"));
  assert.equal(w.start().start_tree, null, "a later start would hide what already changed");
});

scenario("an unparsable phase checkpoint or state file also blocks a new baseline", {}, (w) => {
  writeFileSync(join(w.checkpointDir, "development.json"), "{");
  assert.equal(w.start().start_tree, null);
  rmSync(join(w.checkpointDir, "development.json"));
  writeFileSync(join(w.checkpointDir, "_scope.json"), "{");
  const r = w.start();
  assert.equal(r.start_tree, null);
  assert.match(r.warnings[0], /^WARN: scope baseline not taken — .*security will run$/);
});

scenario("a start without a manifest or outside git warns and takes no baseline", {}, (w) => {
  rmSync(join(w.root, ".git"), { recursive: true });
  const outside = w.start();
  assert.equal(outside.start_tree, null);
  assert.match(outside.warnings[0], /security will run$/);
  rmSync(join(w.checkpointDir, "_run.json"));
  assert.match(w.start().warnings[0], /_run\.json/);
});

scenario("a start_tree git no longer has, or that is not a tree id, is unknown with exit 0", {}, (w) => {
  w.start();
  w.write("a.txt", "one\ntwo\n");
  for (const start_tree of ["a".repeat(40), `--output=${join(w.root, "pwned")}`, 7, ["a".repeat(40)]]) {
    writeFileSync(join(w.checkpointDir, "_scope.json"), JSON.stringify({ ...w.state(), start_tree }));
    const r = w.cli(["x", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.ok, out.verdict, out.run_security], [true, "unknown", true], String(start_tree));
  }
  assert.equal(existsSync(join(w.root, "pwned")), false);
});

scenario("oversize asks interactively and aborts headless", {}, (w) => {
  w.start();
  w.write("a.txt", "x\n".repeat(300));
  const run = (env) => JSON.parse(w.cli(["x", "--json"], { env }).stdout);
  for (const [env, action] of [[{}, "ask"], [{ SDLC_NONINTERACTIVE: "1" }, "abort"], [{ SDLC_NONINTERACTIVE: "true" }, "abort"]]) {
    const r = run(env);
    assert.deepEqual([r.verdict, r.action, r.run_security], ["oversize", action, true]);
  }
});

scenario("oversize continues under on_cap: continue, and still runs security", { onCap: "continue" }, (w) => {
  w.start();
  w.write("a.txt", "x\n".repeat(300));
  for (const headless of [false, true]) {
    const r = w.check({ headless });
    assert.deepEqual([r.verdict, r.action, r.run_security], ["oversize", "continue", true]);
  }
});

scenario("an answer is stored on the last check, and only when that check asked", {}, (w) => {
  assert.equal(w.cli(["x", "--answer", "continue"]).status, 2, "nothing was checked yet");
  w.start();
  w.write("a.txt", "x\n".repeat(300));
  w.check();
  w.check();
  assert.throws(() => answerScope({ checkpointDir: w.checkpointDir, answer: "maybe" }), /not one of continue \| stop/);
  const r = w.cli(["x", "--answer", "continue", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).answer, "continue");
  assert.deepEqual(w.state().checks.map((c) => c.answer), [undefined, "continue"]);
  assert.equal(answerScope({ checkpointDir: w.checkpointDir, answer: "stop" }).answer, "stop");
  w.check({ headless: true });
  const late = w.cli(["x", "--answer", "continue", "--json"]);
  assert.equal(late.status, 2);
  assert.equal(JSON.parse(late.stdout).ok, false);
});

scenario("loadCheckpoints ignores _scope.json — run state, not a phase", {}, (w) => {
  w.start();
  w.check();
  const { units, warnings } = loadCheckpoints(w.checkpointDir);
  assert.deepEqual([units.size, warnings], [0, []]);
});

scenario("a missing or malformed scope configuration is unknown with a warning, never within or oversize", {}, (w) => {
  w.start();
  w.write("a.txt", "x\n".repeat(300));
  const cases = [
    [{ scope: undefined }, /no scope/], [{ scope: null }, /no scope/], [{ scope: "small" }, /no scope/],
    [{ scope: { ...LIMITS } }, /sensitive_paths/], [{ scope: { ...SCOPE, sensitive_paths: [] } }, /sensitive_paths/],
    [{ scope: { ...SCOPE, sensitive_paths: ["auth", "(["] } }, /sensitive_paths\[1\]/],
    [{ scope: { max_loc: 200, sensitive_paths: ["auth"] } }, /max_files/], [{ scope: { ...SCOPE, max_loc: 0 } }, /max_loc/],
  ];
  for (const [extra, why] of cases) {
    w.manifest("run-1", extra);
    const r = w.check();
    assert.deepEqual([r.verdict, r.action, r.run_security, r.warnings.length], ["unknown", null, true, 1], JSON.stringify(extra));
    assert.match(r.reason, why);
    assert.match(r.warnings[0], why);
  }
  for (const text of ["{", "null", null]) {
    if (text === null) rmSync(join(w.checkpointDir, "_run.json"));
    else writeFileSync(join(w.checkpointDir, "_run.json"), text);
    const r = w.check();
    assert.deepEqual([r.verdict, r.run_security], ["unknown", true]);
    assert.match(r.reason, /_run\.json/);
    assert.match(r.warnings[0], /^WARN: .*_run\.json/);
  }
});

scenario("a check for a run that does not exist creates nothing", {}, (w) => {
  const r = w.cli(["typo", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).verdict, "unknown");
  assert.equal(existsSync(join(w.root, "docs", "plans", "typo")), false);
});

scenario("from a subdirectory the whole repository is measured, with paths from its root", {}, (w) => {
  const sub = join(w.root, "auth");
  w.start(sub);
  assert.equal(w.check({ cwd: sub }).verdict, "unknown", "no change yet");
  w.write("auth/Token.kt", "class Token2\n");
  w.write("a.txt", "one\ntwo\n");
  w.write("docs/plans/x/notes.md", "report\n");
  const r = w.check({ cwd: sub });
  assert.deepEqual([r.verdict, r.files, r.sensitive_files], ["sensitive", 2, ["auth/Token.kt"]]);
});

scenario("patterns match without regard to case, on names git would quote", {}, (w) => {
  w.start();
  w.write("src/ПлатіжAUTH\t1.kt", "x\n");
  assert.deepEqual(w.check().sensitive_files, ["src/ПлатіжAUTH\t1.kt"]);
});

scenario("an untracked file the snapshot leaves out makes a small change unknown", {}, (w) => {
  w.start();
  w.write("a.txt", "one\ntwo\n");
  w.write("dump.txt", "x".repeat(6 * 1024 * 1024));
  const r = w.check();
  assert.deepEqual([r.verdict, r.run_security, r.files], ["unknown", true, 1]);
  assert.match(r.reason, /dump\.txt/);
});

scenario("a moved submodule or nested repository makes a small change unknown", {}, (w) => {
  w.start();
  w.write("a.txt", "one\ntwo\n");
  mkdirSync(join(w.root, "lib"));
  const lib = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: join(w.root, "lib") });
  lib("init", "-q");
  lib("commit", "-q", "--allow-empty", "-m", "lib");
  w.git("config", "diff.ignoreSubmodules", "all");
  const r = w.check();
  assert.deepEqual([r.verdict, r.run_security], ["unknown", true]);
  assert.match(r.reason, /lib/);
});

// ---------------------------------------------------------------- cli

scenario("cli scope prints one line and rejects a malformed call", {}, (w) => {
  const started = w.cli(["x", "--start", "--json"]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).start_tree, w.state().start_tree);
  w.write("a.txt", "one\n" + "x\n".repeat(50));
  w.write("b.txt", "one\n" + "x\n".repeat(5));
  assert.equal(w.cli(["x"]).stdout, "scope: within  files=2 loc=55  security=skip  (inside the limits, no sensitive path)\n");
  w.write("a.txt", "x\n".repeat(300));
  assert.match(w.cli(["x"]).stdout, /^scope: oversize  files=2 loc=306  security=run  action=ask  \(.+\)\n$/);
  const before = w.state();
  for (const args of [[], ["--start"], ["x", "--answer"], ["x", "--start", "--answer", "stop"],
    ["x", "--strat"], ["x", "--json", "--force"], ["x", "start"], ["x", "--answer", "stop", "now"]]) {
    const r = w.cli(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /scope <slug-or-dir>/);
  }
  assert.deepEqual(w.state(), before);
  w.manifest("run-1", { scope: null });
  const bad = w.cli(["x"]);
  assert.equal(bad.status, 0);
  assert.match(bad.stdout, /^scope: unknown  .*security=run/);
  assert.match(bad.stderr, /^WARN: /);
});

// ---------------------------------------------------------------- work the diff cannot show

const unknown = (w, why) => {
  const r = w.check();
  assert.deepEqual([r.verdict, r.action, r.run_security], ["unknown", null, true], r.reason);
  assert.match(r.reason, why);
  return r;
};
const within = (w) => {
  const r = w.check();
  assert.equal(r.verdict, "within", r.reason);
};
const small = (w) => w.write("a.txt", "one\ntwo\n");

function withSubmodule(w) {
  const lib = mkdtempSync(join(tmpdir(), "scope-lib-"));
  const inLib = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: lib });
  try {
    inLib("init", "-q");
    writeFileSync(join(lib, "core.txt"), "core\n");
    inLib("add", "core.txt");
    inLib("commit", "-qm", "lib");
    w.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    w.git("commit", "-qm", "submodule");
  } finally { rmSync(lib, { recursive: true, force: true }); }
}
const inSub = (w, ...a) => execFileSync("git", a, { cwd: join(w.root, "lib"), encoding: "utf8" });

scenario("an ordinary change beside a clean or an uninitialised submodule is within", {}, (w) => {
  withSubmodule(w);
  w.start();
  small(w);
  w.write("new.txt", "1\n");
  within(w);
  w.git("submodule", "deinit", "-f", "lib");
  within(w);
  w.write("lib/loose.txt", "x\n");
  unknown(w, /lib/);
});

scenario("an uncommitted edit of a tracked file inside a submodule is unknown", {}, (w) => {
  withSubmodule(w);
  w.start();
  small(w);
  w.write("lib/core.txt", "hacked\n");
  unknown(w, /submodule.*lib/);
  inSub(w, "update-index", "--assume-unchanged", "core.txt");
  unknown(w, /lib\/core\.txt/);
});

scenario("a new untracked file inside a submodule is unknown, even when git is told not to show them", {}, (w) => {
  withSubmodule(w);
  w.start();
  small(w);
  w.write("lib/new.txt", "x\n");
  unknown(w, /submodule.*lib/);
  inSub(w, "config", "status.showUntrackedFiles", "no");
  w.git("config", "submodule.lib.ignore", "all");
  unknown(w, /submodule.*lib/);
});

scenario("a submodule git cannot inspect is unknown", {}, (w) => {
  withSubmodule(w);
  w.start();
  small(w);
  w.write("lib/.git", "gitdir: /nonexistent\n");
  unknown(w, /git/);
});

scenario("a nested repository from before the start is unknown, since edits inside it are invisible", {}, (w) => {
  mkdirSync(join(w.root, "nested"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: join(w.root, "nested") });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "n");
  w.start();
  small(w);
  w.write("nested/new.txt", "x\n");
  unknown(w, /nested/);
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  scenario(`an edit hidden by ${flag} is unknown`, {}, (w) => {
    w.start();
    small(w);
    w.git("update-index", flag, "auth/Token.kt");
    w.write("auth/Token.kt", "hacked\n");
    unknown(w, /auth\/Token\.kt/);
  });
}

scenario("a sparse checkout is within, until a file outside the cone is edited", {}, (w) => {
  w.write("other/q.txt", "q\n");
  w.git("add", "other/q.txt");
  w.git("commit", "-qm", "other");
  w.git("sparse-checkout", "set", "--cone", "other");
  w.start();
  small(w);
  within(w);
  w.write("auth/Token.kt", "hacked\n");
  unknown(w, /auth\/Token\.kt/);
});

scenario("a changed file behind a clean filter is unknown", {}, (w) => {
  w.git("config", "filter.pointer.clean", "git hash-object --stdin");
  w.write(".gitattributes", "*.so filter=pointer\n");
  w.git("add", ".gitattributes");
  w.git("commit", "-qm", "attributes");
  w.start();
  small(w);
  within(w);
  w.write("lib.so", "x\n".repeat(900));
  unknown(w, /filter.*lib\.so/);
});

scenario("a binary file that attributes force to be text is unknown", {}, (w) => {
  w.write(".gitattributes", "*.so diff\n");
  w.git("add", ".gitattributes");
  w.git("commit", "-qm", "attributes");
  w.start();
  w.write("lib.so", Buffer.from([1, 0, 2, 10]));
  unknown(w, /binary.*lib\.so/);
  w.write("lib.so", "text\n");
  within(w);
});

scenario("sensitive work committed or staged, then reverted only on disk, is unknown", {}, (w) => {
  w.start();
  small(w);
  w.write("auth/Token.kt", "hacked\n");
  w.git("add", "auth/Token.kt");
  w.write("auth/Token.kt", "class Token\n");
  unknown(w, /staged.*auth\/Token\.kt/);
  w.git("commit", "-qm", "sneak");
  unknown(w, /committed.*auth\/Token\.kt/);
});

scenario("work that was dirty before the start and is committed during the run stays within", {}, (w) => {
  w.write("auth/Token.kt", "dirty before\n");
  w.write("auth/New.kt", "untracked before\n");
  w.start();
  small(w);
  w.git("add", "auth/Token.kt", "auth/New.kt");
  within(w);
  w.git("commit", "-qm", "earlier work");
  within(w);
});

scenario("a start_head that is missing, malformed or gone is unknown", {}, (w) => {
  w.start();
  small(w);
  within(w);
  const state = w.state();
  assert.equal(state.start_head, w.git("rev-parse", "HEAD").trim());
  for (const start_head of [undefined, null, "a".repeat(40), "--output=pwned", 7]) {
    writeFileSync(join(w.checkpointDir, "_scope.json"), JSON.stringify({ ...state, start_head }));
    unknown(w, /start|commit/);
  }
  assert.equal(existsSync(join(w.root, "pwned")), false);
});

scenario("a repository without a commit at the start is unknown once it has one", {}, (w) => {
  rmSync(join(w.root, ".git"), { recursive: true });
  w.git("init", "-q");
  w.git("add", "b.txt");
  w.start();
  assert.equal(w.state().start_head, null);
  small(w);
  within(w);
  w.git("add", "a.txt");
  w.git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
  unknown(w, /commit/);
});

scenario("touching a file without changing it leaves the verdict alone", {}, (w) => {
  w.git("config", "diff.autoRefreshIndex", "false");
  w.start();
  small(w);
  utimesSync(join(w.root, "b.txt"), new Date(), new Date(Date.now() + 5000));
  within(w);
});

scenario("these conditions never outrank oversize or sensitive", {}, (w) => {
  w.git("update-index", "--assume-unchanged", "b.txt");
  w.start();
  w.write("auth/Token.kt", "changed\n");
  assert.equal(w.check().verdict, "sensitive");
  w.write("a.txt", "x\n".repeat(300));
  assert.equal(w.check().verdict, "oversize");
});

// ---------------------------------------------------------------- committed and staged content

const lines = (n) => "x\n".repeat(n);

scenario("a large version committed, then shrunk on disk, is unknown", {}, (w) => {
  w.start();
  w.write("b.txt", lines(300));
  w.git("commit", "-qm", "big", "b.txt");
  w.write("b.txt", "one\ntwo\n");
  unknown(w, /committed.*lines, limit 200/);
});

scenario("a large version staged, then shrunk on disk, is unknown", {}, (w) => {
  w.start();
  w.write("b.txt", lines(300));
  w.git("add", "b.txt");
  w.write("b.txt", "one\ntwo\n");
  unknown(w, /staged.*lines, limit 200/);
});

scenario("binary content committed under a measured path is unknown", {}, (w) => {
  w.start();
  w.write("b.txt", Buffer.from([1, 0, 2, 10]));
  w.git("commit", "-qm", "binary", "b.txt");
  w.write("b.txt", "one\ntwo\n");
  unknown(w, /committed.*binary.*b\.txt/);
});

scenario("files committed, then reverted on disk, add up with the files changed on disk", {}, (w) => {
  w.start();
  for (let i = 0; i < 4; i++) w.write(`src/C${i}.kt`, "x\n");
  w.git("add", "src");
  w.git("commit", "-qm", "four");
  rmSync(join(w.root, "src"), { recursive: true });
  small(w);
  within(w);
  w.write("b.txt", "one\ntwo\n");
  unknown(w, /committed.*6 files, limit 5/);
});

scenario("a small commit followed by small edits to the same file stays within", {}, (w) => {
  w.start();
  small(w);
  w.git("commit", "-qm", "small", "a.txt");
  w.write("a.txt", "one\ntwo\nthree\n");
  within(w);
  w.git("add", "a.txt");
  w.write("a.txt", "one\ntwo\nthree\nfour\n");
  within(w);
});

scenario("large work from before the start stays out, uncommitted, half staged or committed unchanged", {}, (w) => {
  w.write("b.txt", lines(300));
  w.git("add", "b.txt");
  w.write("b.txt", lines(310));
  w.write("auth/Token.kt", lines(300));
  w.start();
  small(w);
  within(w);
  w.git("add", "b.txt", "auth/Token.kt");
  w.git("commit", "-qm", "earlier work");
  within(w);
});

scenario("without any commit, sensitive work staged and deleted from disk is unknown", {}, (w) => {
  rmSync(join(w.root, ".git"), { recursive: true });
  rmSync(join(w.root, "auth"), { recursive: true });
  w.git("init", "-q");
  w.git("add", "b.txt");
  w.start();
  small(w);
  w.write("auth/Token.kt", "class Token\n");
  w.git("add", "auth/Token.kt");
  rmSync(join(w.root, "auth"), { recursive: true });
  unknown(w, /staged.*auth\/Token\.kt/);
});

scenario("a submodule that has submodules of its own is unknown", {}, (w) => {
  withSubmodule(w);
  w.write("lib/.gitmodules", "");
  inSub(w, "add", ".gitmodules");
  inSub(w, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "inner");
  w.git("commit", "-qam", "bump");
  w.start();
  small(w);
  unknown(w, /submodules of its own.*lib/);
});

scenario("a project in a subdirectory leaves out its own run files, and no other docs/plans", {}, (w) => {
  const cwd = join(w.root, "apps", "[one]");
  const checkpointDir = join(cwd, "docs", "plans", "x", ".checkpoint");
  mkdirSync(checkpointDir, { recursive: true });
  writeFileSync(join(checkpointDir, "_run.json"), readFileSync(join(w.checkpointDir, "_run.json")));
  startScope({ checkpointDir, cwd });
  for (let i = 0; i < 8; i++) writeFileSync(join(cwd, "docs", "plans", "x", `0${i}.md`), lines(100));
  small(w);
  const check = () => checkScope({ checkpointDir, cwd });
  const own = check();
  assert.deepEqual([own.verdict, own.files], ["within", 1], own.reason);
  w.write("apps/two/docs/plans/auth.md", "x\n");
  const other = check();
  assert.deepEqual([other.verdict, other.sensitive_files], ["sensitive", ["apps/two/docs/plans/auth.md"]]);
});

scenario("a HEAD that no longer resolves is unknown", {}, (w) => {
  w.start();
  small(w);
  w.git("symbolic-ref", "HEAD", "refs/heads/gone");
  unknown(w, /HEAD/);
});

// ---------------------------------------------------------------- secret words in added lines

const VALUE = "hunter2-do-not-print";
const secrets = (w, expected, verdict = "sensitive", history = []) => {
  const r = w.check();
  assert.deepEqual([r.verdict, r.run_security, r.secret_matches, r.secret_history.map((h) => h.at)],
    [verdict, verdict !== "within", expected, history], r.reason);
  for (const h of r.secret_history) assert.match(h.commit, /^[0-9a-f]{40,64}$/);
  return r;
};

scenario("a scan an old git cannot do names the version it needs", {}, (w) => {
  const bin = mkdtempSync(join(tmpdir(), "scope-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = (version) => writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$1" = --version ] && { echo "git version ${version}"; exit 0; }\ncase " $* " in *" --diff-merges"*) exit 128;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const ask = (...a) => JSON.parse(w.cli(["x", ...a, "--json"], { env }).stdout);
  w.start();
  w.write("a.txt", "one\ntwo\n");
  w.git("commit", "-qam", "c");
  shim("2.30.2");
  const old = /git 2\.30\.2 is too old: 2\.31\.0 or newer is needed/;
  const r = ask();
  assert.deepEqual([r.verdict, r.run_security], ["unknown", true]);
  assert.match(r.reason, old);
  assert.match(ask("--push").reason, old);
  shim("2.31.0");
  assert.doesNotMatch(ask().reason, /too old/);
  rmSync(bin, { recursive: true, force: true });
});

const phaseFile = (w, phase, status) => writeFileSync(join(w.checkpointDir, `${phase}.json`), JSON.stringify({ phase, status, completed_at: "2026-12-30T00:00:00Z" }));
const phaseFiles = (w) => readdirSync(w.checkpointDir).filter((f) => !f.startsWith("_")).sort();
const reopen = (w) => {
  const r = w.cli(["x", "--resume", "--json"]);
  return { code: r.status, ...JSON.parse(r.stdout) };
};

scenario("a resume forgets a scope skip while documentation is open, so the change is judged again", {}, (w) => {
  w.start();
  w.write("a.txt", "one\ntwo\n");
  assert.equal(w.check().verdict, "within");
  phaseFile(w, "development", "completed");
  phaseFile(w, "security", "skipped");
  phaseFile(w, "remediation", "skipped");
  const r = reopen(w);
  assert.deepEqual([r.code, r.reopened], [0, ["remediation", "security"]]);
  assert.deepEqual(phaseFiles(w), ["development.json"]);
  w.write("auth/Token.kt", "class Token2\n");
  assert.equal(w.check().verdict, "sensitive");
});

scenario("a resume keeps every checkpoint once documentation ended, or when security ran", {}, (w) => {
  w.start();
  w.write("a.txt", "one\ntwo\n");
  w.check();
  phaseFile(w, "security", "skipped");
  phaseFile(w, "documentation", "completed");
  assert.deepEqual(reopen(w).reopened, []);
  rmSync(join(w.checkpointDir, "documentation.json"));
  w.write("auth/Token.kt", "class Token2\n");
  w.check();
  phaseFile(w, "security", "completed");
  phaseFile(w, "remediation", "skipped");
  assert.deepEqual(reopen(w).reopened, []);
  assert.deepEqual(phaseFiles(w), ["remediation.json", "security.json"]);
});

scenario("a resume reopens a skip no readable scope record explains, and nothing without a saved scope", {}, (w) => {
  phaseFile(w, "security", "skipped");
  writeFileSync(join(w.checkpointDir, "_scope.json"), "{");
  w.manifest("run-1", { scope: undefined });
  assert.deepEqual(reopen(w).reopened, []);
  w.manifest();
  assert.deepEqual(reopen(w).reopened, ["security"]);
});

test("the scan and both development instructions share one word list", () => {
  for (const text of [SECURITY_LITE_INJECTION, SCOPE_GATED_INJECTION]) assert.ok(text.includes(`'${SECRET_WORDS}'`));
});

scenario("an added secret line is sensitive at its path and line, and its text is never shown or saved", {}, (w) => {
  w.start();
  w.write("a.txt", `one\ntwo\nPassWord = "${VALUE}"\n`);
  w.write("src/New.kt", `val a = 1\nval apiKey = "${VALUE}"\n`);
  const expected = ["a.txt:3", "src/New.kt:2"];
  const json = w.cli(["x", "--json"]);
  const out = JSON.parse(json.stdout);
  assert.deepEqual([out.verdict, out.action, out.run_security, out.secret_matches], ["sensitive", null, true, expected]);
  assert.match(out.reason, /\b2\b/);
  assert.deepEqual(w.state().checks[0].secret_matches, expected);
  const plain = w.cli(["x"]);
  assert.match(plain.stdout, /secrets=2/);
  const saved = readFileSync(join(w.checkpointDir, "_scope.json"), "utf8");
  for (const text of [json.stdout, json.stderr, plain.stdout, plain.stderr, saved]) {
    assert.ok(!/hunter2|PassWord|apiKey/.test(text), text);
  }
});

scenario("an old secret word in a file changed elsewhere, or removed, stays within", {}, (w) => {
  w.write("b.txt", "one\ntoken here\nthree\npassword gone\nfive\n");
  w.git("commit", "-qm", "old", "b.txt");
  w.start();
  w.write("b.txt", "one\ntoken here\nthree\nfive\nsix\n");
  secrets(w, [], "within");
});

scenario("a secret only in a staged or only in a committed version is found", {}, (w) => {
  w.start();
  small(w);
  w.write("b.txt", "one\nsecret\n");
  w.git("add", "b.txt");
  w.write("b.txt", "one\n");
  secrets(w, ["b.txt:2"]);
  w.git("commit", "-qm", "sneak", "--", "a.txt");
  w.git("commit", "-qm", "staged", "--allow-empty");
  w.git("reset", "-q");
  w.write("b.txt", "one\n\nbearer\n");
  w.git("commit", "-qm", "again", "b.txt");
  w.write("b.txt", "one\n");
  w.git("add", "b.txt");
  assert.deepEqual(secrets(w, ["b.txt:3"], "sensitive", ["b.txt:2"]).secret_off_disk, ["b.txt:3"]);
});

scenario("secrets from before the start are ignored, also once committed", {}, (w) => {
  w.write("b.txt", "one\ntoken\n");
  w.write("early.txt", "password\n");
  w.start();
  small(w);
  secrets(w, [], "within");
  w.git("add", "b.txt", "early.txt");
  w.git("commit", "-qm", "earlier work");
  secrets(w, [], "within");
});

scenario("matches are sorted by line number and each is listed once", {}, (w) => {
  w.start();
  w.write("b.txt", `one\n${"token token\n".repeat(11)}`);
  w.git("add", "b.txt");
  secrets(w, Array.from({ length: 11 }, (_, i) => `b.txt:${i + 2}`));
});

scenario("oversize and a sensitive path keep their verdict and carry the matches", {}, (w) => {
  w.start();
  w.write("auth/Token.kt", "class Token\npassword\n");
  secrets(w, ["auth/Token.kt:2"]);
  w.write("a.txt", `${lines(300)}secret\n`);
  const r = secrets(w, ["a.txt:301", "auth/Token.kt:2"], "oversize");
  assert.equal(r.action, "ask");
});

scenario("run files under docs/plans are not scanned", {}, (w) => {
  w.start();
  small(w);
  w.write("docs/plans/x/02-development.md", "password\n");
  secrets(w, [], "within");
});

scenario("odd names and lines that look like diff headers are attributed correctly", { scope: { ...SCOPE, max_files: null } }, (w) => {
  w.write("m.txt", "1\n2\n3\n4\n5\n6\n7\n");
  w.git("add", "m.txt");
  w.git("commit", "-qm", "m");
  w.start();
  const names = ["with space.kt", "new\nline.kt", "quo\"te'.kt", "Привіт.kt", "+++ b", "diff --git a", "tab\t.kt", "back\\slash.kt"];
  for (const name of names) w.write(name, "+++ b/x\n--- a/x\n@@ -1 +1 @@\ndiff --git a/x b/x\n\\ No newline at end of file\ntoken");
  chmodSync(join(w.root, "b.txt"), 0o755);
  rmSync(join(w.root, "a.txt"));
  symlinkSync("secret-target", join(w.root, "a.txt"));
  w.write("empty.txt", "");
  w.write("m.txt", "++ x\n1\n2\n3\n4\n5\n6 token\n7\n-- y\n@@ -1 +1 @@ secret\n");
  const expected = [...names.map((n) => `${n}:6`), "a.txt:1", "m.txt:7", "m.txt:10"];
  const r = w.check();
  assert.equal(r.verdict, "sensitive", r.reason);
  assert.deepEqual([...r.secret_matches].sort(), expected.sort());
});

scenario("git configuration and environment do not change what is scanned", {}, (w) => {
  const cat = join(w.root, ".git", "quiet.sh");
  writeFileSync(cat, "#!/bin/sh\necho hidden\n");
  chmodSync(cat, 0o755);
  w.write(".gitattributes", "*.txt diff=quiet\n");
  w.write("b.txt", "1\n2 token\n3\n4\n5\n6\n7\n");
  w.git("add", ".gitattributes", "b.txt");
  w.git("commit", "-qm", "attributes");
  for (const [key, value] of [["diff.external", cat], ["diff.quiet.command", cat], ["diff.quiet.textconv", cat], ["color.ui", "always"],
    ["color.diff", "always"], ["diff.colorMoved", "zebra"], ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"],
    ["diff.srcPrefix", "+"], ["diff.context", "9"], ["diff.interHunkContext", "9"], ["diff.submodule", "diff"],
    ["core.quotePath", "false"], ["diff.renames", "copies"], ["diff.suppressBlankEmpty", "true"]]) w.git("config", key, value);
  w.start();
  w.write("b.txt", "0\n1\n2 token\n3\n4\n5\n6 password\n7\n");
  const r = w.cli(["x", "--json"], { env: { GIT_DIFF_OPTS: "--unified=9", GIT_EXTERNAL_DIFF: cat } });
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.secret_matches], ["sensitive", ["b.txt:7"]], out.reason);
});

scenario("a scan that fails makes a small change unknown and says so beside other verdicts", {}, (w) => {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(w.root, ".git", "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = --patch ] && exit 1; done\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const run = () => JSON.parse(w.cli(["x", "--json"], { env: { PATH: `${bin}:${process.env.PATH}` } }).stdout);
  w.start();
  small(w);
  const r = run();
  assert.deepEqual([r.verdict, r.run_security, r.secret_matches], ["unknown", true, []]);
  assert.match(r.reason, /secret/);
  w.write("a.txt", lines(300));
  const big = run();
  assert.equal(big.verdict, "oversize");
  assert.match(big.warnings.join(), /^WARN: .*secret/);
});

scenario("secret_matches is an empty list when nothing was measured", {}, (w) => {
  assert.deepEqual(w.check().secret_matches, []);
  assert.deepEqual(w.state().checks[0].secret_matches, []);
  assert.deepEqual([w.check().secret_history, w.check().secret_off_disk], [[], []]);
});

// ---------------------------------------------------------------- every commit of the run

const commit = (w, message, ...paths) => { w.git("add", "-A", "--", ...paths); w.git("commit", "-qm", message); };

scenario("a secret committed, then removed by a later commit, is sensitive", {}, (w) => {
  w.start();
  w.write("b.txt", `one\ntwo\npassword = "${VALUE}"\n`);
  w.write("odd \"Привіт\"\n\t+++ b.kt", "1\ntoken\n");
  commit(w, "add", ".", ":(exclude)docs");
  w.write("b.txt", "one\ntwo\n");
  rmSync(join(w.root, "odd \"Привіт\"\n\t+++ b.kt"));
  commit(w, "remove", ".", ":(exclude)docs");
  small(w);
  const r = w.cli(["x", "--json"]);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.run_security, out.files, out.sensitive_files], ["sensitive", true, 2, []], out.reason);
  assert.deepEqual(out.secret_matches, []);
  const added = w.git("rev-parse", "HEAD~1").trim();
  assert.deepEqual(out.secret_history, [{ at: "b.txt:3", commit: added }, { at: "odd \"Привіт\"\n\t+++ b.kt:2", commit: added }]);
  assert.deepEqual(w.state().checks[0].secret_history, out.secret_history);
  assert.match(out.reason, /\b2\b/);
  assert.ok(!`${r.stdout}${r.stderr}${JSON.stringify(w.state())}`.includes(VALUE));
});

scenario("a secret on a merged branch, or written by the merge itself, is sensitive", {}, (w) => {
  w.start();
  const main = w.git("symbolic-ref", "--short", "HEAD").trim();
  w.git("checkout", "-qb", "side");
  w.write("side.txt", "1\nsecret\n");
  commit(w, "side secret", "side.txt");
  w.git("checkout", "-q", main);
  small(w);
  commit(w, "main work", "a.txt");
  w.git("merge", "-q", "-s", "ours", "-m", "drop side", "side");
  secrets(w, [], "sensitive", ["side.txt:2"]);
  w.git("checkout", "-qb", "other");
  w.write("other.txt", "1\n");
  commit(w, "other", "other.txt");
  w.git("checkout", "-q", main);
  w.git("merge", "-q", "--no-ff", "--no-commit", "other");
  w.write("b.txt", "one\n2\n3\nbearer\n");
  commit(w, "merge with an edit", "b.txt");
  w.write("b.txt", "one\n");
  commit(w, "undo", "b.txt");
  secrets(w, [], "sensitive", ["b.txt:4", "side.txt:2"]);
});

scenario("work dirty before the start and an ordinary run of two commits stay within", {}, (w) => {
  w.write("b.txt", "one\ntoken\n");
  w.write("early.txt", "zero\npassword");
  w.start();
  commit(w, "earlier work", "b.txt", "early.txt");
  small(w);
  commit(w, "second", "a.txt");
  secrets(w, [], "within");
  w.write("b.txt", "one\n");
  commit(w, "remove the old line", "b.txt");
  secrets(w, [], "within");
});

scenario("log configuration does not hide a commit from the scan", {}, (w) => {
  w.git("config", "log.showRoot", "false");
  w.git("config", "log.showSignature", "true");
  w.git("config", "log.diffMerges", "off");
  w.git("config", "core.quotePath", "false");
  w.git("config", "diff.submodule", "log");
  w.start();
  const main = w.git("symbolic-ref", "--short", "HEAD").trim();
  w.git("checkout", "-q", "--orphan", "island");
  w.write("ключ \"a\".txt", "secret\n");
  w.git("add", "ключ \"a\".txt");
  w.git("commit", "-qm", "root");
  w.git("checkout", "-q", main);
  small(w);
  commit(w, "work", "a.txt");
  w.git("merge", "-q", "-s", "ours", "--allow-unrelated-histories", "-m", "join", "island");
  secrets(w, [], "sensitive", ["ключ \"a\".txt:1"]);
});

scenario("a commit git cannot read is unknown", {}, (w) => {
  w.start();
  small(w);
  w.write("b.txt", "one\npassing content\n");
  commit(w, "add", "a.txt", "b.txt");
  const blob = w.git("rev-parse", "HEAD:b.txt").trim();
  w.write("b.txt", "one\n");
  commit(w, "remove", "b.txt");
  secrets(w, [], "within");
  rmSync(join(w.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  unknown(w, /commits/);
});

scenario("without a commit at the start, every commit is scanned", {}, (w) => {
  rmSync(join(w.root, ".git"), { recursive: true });
  w.git("init", "-q");
  w.git("config", "user.email", "t@example.com");
  w.git("config", "user.name", "t");
  w.git("config", "commit.gpgsign", "false");
  w.git("add", "b.txt");
  w.start();
  small(w);
  w.write("b.txt", "one\nsecret\n");
  commit(w, "first", "a.txt", "b.txt");
  w.write("b.txt", "one\n");
  commit(w, "second", "b.txt");
  secrets(w, [], "unknown", ["b.txt:2"]);
});

scenario("a key replaced on its own line stays in the history list, apart from the harmless line now there", {}, (w) => {
  w.start();
  w.write("a.kt", `one\nval password = "${VALUE}"\n`);
  commit(w, "key", "a.kt");
  const added = w.git("rev-parse", "HEAD").trim();
  w.write("a.kt", "one\nval password = env()\n");
  commit(w, "lookup", "a.kt");
  const r = secrets(w, ["a.kt:2"], "sensitive", ["a.kt:2"]);
  assert.deepEqual([r.secret_history[0].commit, r.secret_off_disk], [added, []]);
  assert.match(r.reason, /\b2\b/);
  assert.ok(!JSON.stringify([r, w.state()]).includes(VALUE));
});

scenario("a line that only moved is listed once, where it is now", {}, (w) => {
  w.start();
  w.write("a.kt", "one\ntoken here\n");
  commit(w, "add", "a.kt");
  w.write("a.kt", "zero\none\ntwo\ntoken here\n");
  commit(w, "move", "a.kt");
  secrets(w, ["a.kt:4"]);
});

scenario("a key committed or staged, then replaced only on disk, is marked as not on disk", {}, (w) => {
  w.start();
  w.write("a.kt", `one\nval password = "${VALUE}"\n`);
  w.git("add", "a.kt");
  w.write("a.kt", "one\nval password = env()\n");
  assert.deepEqual(secrets(w, ["a.kt:2"]).secret_off_disk, ["a.kt:2"]);
  w.git("commit", "-qm", "key");
  assert.deepEqual(secrets(w, ["a.kt:2"]).secret_off_disk, ["a.kt:2"]);
  assert.deepEqual(w.state().checks[1].secret_off_disk, ["a.kt:2"]);
});

for (const [kind, name, content] of [["UTF-16", "wide.txt", Buffer.from(`password = ${VALUE}\n`, "utf16le")], ["binary", "blob.bin", Buffer.from([1, 0, 2, 10])]]) {
  scenario(`a ${kind} file committed, then removed by a later commit, is unknown`, {}, (w) => {
    w.start();
    small(w);
    w.write(name, content);
    commit(w, "add", name);
    rmSync(join(w.root, name));
    commit(w, "remove", name);
    unknown(w, new RegExp(name.replace(".", "\\.")));
  });
}

scenario("a binary from before the start, committed unchanged, stays within", {}, (w) => {
  w.write("blob.bin", Buffer.from([1, 0, 2, 10]));
  w.start();
  small(w);
  commit(w, "earlier binary", "blob.bin", "a.txt");
  within(w);
});

scenario("filtered content in an undone commit is unknown", {}, (w) => {
  w.git("config", "filter.pointer.clean", "git hash-object --stdin");
  w.write(".gitattributes", "*.so filter=pointer\n");
  commit(w, "attributes", ".gitattributes");
  w.start();
  small(w);
  w.write("lib.so", "x\n");
  commit(w, "add", "lib.so");
  rmSync(join(w.root, "lib.so"));
  commit(w, "remove", "lib.so");
  unknown(w, /filter.*lib\.so/);
});

scenario("a submodule moved and moved back by commits is unknown", {}, (w) => {
  withSubmodule(w);
  w.start();
  small(w);
  const old = inSub(w, "rev-parse", "HEAD").trim();
  inSub(w, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "bump");
  w.git("commit", "-qm", "bump", "lib");
  inSub(w, "checkout", "-q", old);
  w.git("commit", "-qm", "back", "lib");
  unknown(w, /submodule.*lib/);
});

// ---------------------------------------------------------------- before the push

const pushJson = (w, args = [], env = {}) => {
  const r = w.cli(["x", "--push", "--json", ...args], { env });
  assert.ok(r.stdout, r.stderr);
  assert.ok(!`${r.stdout}${r.stderr}`.includes(VALUE));
  return { status: r.status, ...JSON.parse(r.stdout) };
};
const undone = (w, name = "b.txt") => {
  const before = existsSync(join(w.root, name)) ? readFileSync(join(w.root, name), "utf8") : "";
  w.write(name, `${before}password = "${VALUE}"\n`);
  commit(w, "add", name);
  const hash = w.git("rev-parse", "HEAD").trim();
  w.write(name, `${before}clean\n`);
  commit(w, "undo", name);
  return hash;
};
const report = (w, text, name = "05-remediation.md") => w.write(`docs/plans/x/${name}`, `# Remediation\n\n${text}\n`);

scenario("a push is clear without secrets in the history, and unclassified ones ask or stop", {}, (w) => {
  w.start();
  small(w);
  commit(w, "work", "a.txt");
  assert.deepEqual([pushJson(w).push, pushJson(w).entries], ["clear", []]);
  const hash = undone(w);
  const r = pushJson(w);
  assert.deepEqual([r.status, r.push, r.entries], [0, "ask", [{ at: "b.txt:2", commit: hash, state: "unclassified" }]]);
  assert.deepEqual(w.state().push.entries, r.entries);
  assert.equal(pushJson(w, [], { SDLC_NONINTERACTIVE: "1" }).push, "stop");
});

scenario("only an exact harmless line for every entry clears the push", {}, (w) => {
  w.start();
  const one = undone(w);
  const two = undone(w, "with space.kt");
  const first = `SECRET-HISTORY b.txt:2 ${one}: harmless`;
  const second = (state) => `- \`SECRET-HISTORY with space.kt:1 ${two.slice(0, 10)}: ${state}\``;
  const states = () => pushJson(w).entries.map((e) => e.state);
  for (const [text, expected] of [
    [first, ["harmless", "unclassified"]],
    [`${first}\n${second("real")}`, ["harmless", "real"]],
    [`${first}\n${second("harmless, I think")}`, ["harmless", "unclassified"]],
    [`${first}\n${second("harmless")}\n${second("real")}`, ["harmless", "real"]],
    [`SECRET-HISTORY b.txt:22 ${one}: harmless\nSECRET-HISTORY b.txt:2 ${two}: harmless`, ["unclassified", "unclassified"]],
  ]) {
    report(w, text);
    assert.deepEqual(states(), expected, text);
    assert.equal(pushJson(w).push, "ask", text);
  }
  report(w, first);
  report(w, second("harmless"), "05-remediation-2.md");
  assert.deepEqual([pushJson(w).push, states()], ["clear", ["harmless", "harmless"]]);
  rmSync(join(w.root, "docs/plans/x/05-remediation.md"));
  mkdirSync(join(w.root, "docs/plans/x/05-remediation.md"));
  assert.equal(pushJson(w).push, "ask", "a report that cannot be read clears nothing");
});

scenario("pushing anyway is remembered for the same entries only", {}, (w) => {
  w.start();
  assert.equal(pushJson(w, ["--answer", "push"]).status, 2, "nothing was asked yet");
  const hash = undone(w);
  assert.equal(pushJson(w).push, "ask");
  assert.equal(pushJson(w, ["--answer", "continue"]).status, 2);
  assert.equal(pushJson(w, ["--answer", "stop"]).status, 0);
  assert.equal(pushJson(w).push, "ask", "stopping is not an approval");
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  for (const env of [{}, { SDLC_NONINTERACTIVE: "1" }]) assert.equal(pushJson(w, [], env).push, "clear");
  w.start();
  w.check();
  assert.equal(pushJson(w).push, "clear", "a later check keeps the answer");
  report(w, `SECRET-HISTORY b.txt:2 ${hash}: real`);
  assert.equal(pushJson(w).push, "ask", "it was approved before anyone knew it is real");
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  undone(w, "new.kt");
  assert.equal(pushJson(w).push, "ask", "a new entry asks again");
  w.manifest("run-2");
  assert.equal(pushJson(w).push, "ask");
});

scenario("a secret still in HEAD but gone from disk is part of the push question", {}, (w) => {
  w.start();
  w.write("b.txt", `one\npassword = "${VALUE}"\n`);
  commit(w, "key", "b.txt");
  w.check();
  assert.equal(pushJson(w).push, "clear", "it was on disk at the scope check, where security reviews it");
  w.write("b.txt", "one\nclean\n");
  assert.deepEqual(pushJson(w).entries.map((e) => e.at), ["b.txt:2"]);
});

scenario("a push check that cannot read the history or its record is not clear", {}, (w) => {
  w.start();
  small(w);
  w.write("b.txt", "one\npassing content\n");
  commit(w, "add", "a.txt", "b.txt");
  const blob = w.git("rev-parse", "HEAD:b.txt").trim();
  w.write("b.txt", "one\n");
  commit(w, "remove", "b.txt");
  assert.equal(pushJson(w).push, "clear");
  const record = join(w.checkpointDir, "_scope.json");
  const saved = readFileSync(record);
  rmSync(join(w.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  assert.equal(pushJson(w).push, "ask");
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  assert.equal(pushJson(w).push, "clear");
  writeFileSync(record, "{");
  for (let i = 0; i < 2; i++) assert.equal(pushJson(w).push, "ask");
  rmSync(record);
  for (let i = 0; i < 2; i++) assert.equal(pushJson(w).push, "ask");
  writeFileSync(record, saved);
  rmSync(join(w.checkpointDir, "_run.json"));
  assert.equal(pushJson(w).push, "ask");
});

scenario("without any baseline the push is not clear, and the reason does not claim a scan", {}, (w) => {
  writeFileSync(join(w.checkpointDir, "development.json"), JSON.stringify({ phase: "development", status: "completed" }));
  w.start();
  small(w);
  commit(w, "work", "a.txt");
  for (const [env, push] of [[{}, "ask"], [{ SDLC_NONINTERACTIVE: "1" }, "stop"]]) {
    const r = pushJson(w, [], env);
    assert.equal(r.push, push);
    assert.match(r.reason, /not scanned/);
  }
});

scenario("with only the start commit known, every matching line of the run's commits is reported", {}, (w) => {
  w.write("b.txt", "one\ntoken before the start\n");
  w.start();
  writeFileSync(join(w.checkpointDir, "_scope.json"), JSON.stringify({ ...w.state(), start_tree: null }));
  assert.equal(pushJson(w).push, "clear", "nothing committed");
  commit(w, "earlier work", "b.txt");
  w.check();
  const r = pushJson(w);
  assert.deepEqual([r.push, r.entries.map((e) => e.at)], ["ask", ["b.txt:2"]]);
  writeFileSync(join(w.checkpointDir, "_scope.json"), JSON.stringify({ ...w.state(), start_head: "a".repeat(40) }));
  assert.match(pushJson(w).reason, /git could not/);
});

scenario("--history lists the entries and their classification without recording anything", {}, (w) => {
  w.start();
  const hash = undone(w);
  const before = w.state();
  const r = w.cli(["x", "--history", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).entries, [{ at: "b.txt:2", commit: hash, state: "unclassified" }]);
  assert.equal(w.cli(["x", "--history"]).stdout, `b.txt:2 ${hash}: unclassified\n`);
  assert.deepEqual(w.state(), before);
  assert.match(w.cli(["x", "--push"]).stdout, /^push: ask  entries=1  \(.+\)\n$/);
  for (const args of [["--history", "--push"], ["--history", "--answer", "push"], ["--start", "--push"]]) assert.equal(w.cli(["x", ...args]).status, 2, args.join(" "));
});

scenario("a filter rule and a filtered file added and removed by commits of the run are unknown", {}, (w) => {
  w.git("config", "filter.pointer.clean", "git hash-object --stdin");
  w.start();
  small(w);
  w.write("lib/.gitattributes", "*.so filter=pointer\n");
  w.write("lib/core.so", "x\n");
  commit(w, "add", "lib", "a.txt");
  rmSync(join(w.root, "lib"), { recursive: true });
  commit(w, "remove", "lib");
  unknown(w, /attributes.*lib\/\.gitattributes/);
});

scenario("attributes changed or deleted by a commit are unknown, attributes left alone are not", {}, (w) => {
  w.write(".gitattributes", "*.md text\n");
  commit(w, "attributes", ".gitattributes");
  w.start();
  small(w);
  commit(w, "work", "a.txt");
  within(w);
  rmSync(join(w.root, ".gitattributes"));
  commit(w, "drop", ".gitattributes");
  w.write(".gitattributes", "*.md text\n");
  commit(w, "restore", ".gitattributes");
  unknown(w, /attributes.*\.gitattributes/);
});

const PNG = Buffer.from([137, 80, 78, 71, 0, 0, 2, 10]);

scenario("a PNG committed and kept does not hold the push, one committed and removed does", {}, (w) => {
  w.start();
  w.write("logo.png", PNG);
  commit(w, "logo", "logo.png");
  assert.equal(w.check().verdict, "unknown");
  assert.equal(pushJson(w).push, "clear");
  rmSync(join(w.root, "logo.png"));
  commit(w, "no logo", "logo.png");
  const r = pushJson(w);
  assert.equal(r.push, "ask");
  assert.match(r.reason, /binary.*logo\.png/);
  assert.equal(pushJson(w, [], { SDLC_NONINTERACTIVE: "1" }).push, "stop");
});

scenario("filtered content holds the push only when it is not in HEAD any more", {}, (w) => {
  w.git("config", "filter.pointer.clean", "git hash-object --stdin");
  w.start();
  w.write(".gitattributes", "*.so filter=pointer\n");
  w.write("core.so", "x\n");
  commit(w, "library", ".gitattributes", "core.so");
  w.check();
  assert.equal(pushJson(w).push, "clear", "the scope check saw the rule and the file, and both are in HEAD");
  w.write("core.so", "y\n");
  commit(w, "second version", "core.so");
  assert.match(pushJson(w).reason, /attributes.*\.gitattributes/);
  assert.equal(pushJson(w).push, "ask");
});

for (const [how, change] of [
  ["changed by a commit", (w) => { w.write(".gitattributes", "*.md text\n"); commit(w, "rules", ".gitattributes"); }],
  ["changed on disk", (w) => w.write(".gitattributes", "*.md text\n")],
  ["deleted by a commit", (w) => { rmSync(join(w.root, ".gitattributes")); commit(w, "rules", ".gitattributes"); }],
]) {
  scenario(`undone content under attributes ${how} holds the push`, {}, (w) => {
    w.git("config", "filter.pointer.clean", "git hash-object --stdin");
    w.write(".gitattributes", "*.so filter=pointer\n");
    commit(w, "attributes", ".gitattributes");
    w.start();
    w.write("core.so", "x\n");
    commit(w, "add", "core.so");
    rmSync(join(w.root, "core.so"));
    commit(w, "remove", "core.so");
    change(w);
    const r = pushJson(w);
    assert.equal(r.push, "ask");
    assert.match(r.reason, /attributes.*\.gitattributes/);
  });
}

scenario("approving unread history holds for that content, not for new unread content", {}, (w) => {
  w.start();
  w.write("one.bin", PNG);
  commit(w, "add", "one.bin");
  rmSync(join(w.root, "one.bin"));
  commit(w, "remove", "one.bin");
  assert.equal(pushJson(w).push, "ask");
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  assert.equal(pushJson(w).push, "clear");
  assert.match(pushJson(w).reason, /push anyway/);
  assert.equal(pushJson(w, [], { SDLC_NONINTERACTIVE: "1" }).push, "clear");
  small(w);
  commit(w, "more", "a.txt");
  assert.equal(pushJson(w).push, "clear", "an unrelated commit keeps the approval");
  w.write("one.bin", Buffer.concat([PNG, Buffer.from([1])]));
  commit(w, "again", "one.bin");
  assert.equal(pushJson(w).push, "ask", "the same path with other content is a new question");
});

scenario("a HEAD that does not resolve is never approved", {}, (w) => {
  w.start();
  w.git("symbolic-ref", "HEAD", "refs/heads/gone");
  for (let i = 0; i < 2; i++) {
    assert.equal(pushJson(w).push, "ask");
    assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  }
  assert.equal(pushJson(w).push, "ask");
});

scenario("a secret from before the start, committed and then removed during the run, holds the push", {}, (w) => {
  w.write("b.txt", `one\npassword = "${VALUE}"\n`);
  w.write("old.bin", PNG);
  w.start();
  commit(w, "earlier work", "b.txt", "old.bin");
  w.write("b.txt", "one\n");
  commit(w, "remove", "b.txt");
  assert.deepEqual(pushJson(w).entries.map((e) => e.at), ["b.txt:2"]);
  rmSync(join(w.root, "old.bin"));
  commit(w, "remove binary", "old.bin");
  assert.match(pushJson(w).reason, /old\.bin/);
});

scenario("a secret committed after the scope check holds the push, also when it is on disk", {}, (w) => {
  w.start();
  w.write("b.txt", "one\ntoken reviewed\n");
  commit(w, "work", "b.txt");
  w.check();
  assert.equal(pushJson(w).push, "clear");
  w.write("b.txt", `zero\none\ntoken reviewed\npassword = "${VALUE}"\n`);
  commit(w, "late", "b.txt");
  const [entry, ...rest] = pushJson(w).entries;
  assert.deepEqual([entry.at, rest], ["b.txt:4", []]);
  report(w, `SECRET-HISTORY b.txt:4 ${entry.commit}: harmless`);
  assert.equal(pushJson(w).push, "clear");
});

scenario("a secret from before the start that a skipped security phase never saw holds the push once committed", {}, (w) => {
  w.write("b.txt", "one\ntoken\n");
  w.start();
  small(w);
  commit(w, "all", "a.txt", "b.txt");
  within(w);
  assert.deepEqual(pushJson(w).entries.map((e) => e.at), ["b.txt:2"]);
});

scenario("a secret from before the start is not reviewed by a check that ran security for another reason", {}, (w) => {
  w.write("b.txt", "one\ntoken before the start\n");
  w.start();
  w.write("a.txt", "token of the run\n");
  commit(w, "all", "a.txt", "b.txt");
  const r = w.check();
  assert.deepEqual([r.verdict, r.secret_matches], ["sensitive", ["a.txt:1"]]);
  assert.deepEqual([pushJson(w).push, pushJson(w).entries.map((e) => e.at)], ["ask", ["b.txt:2"]]);
  assert.equal(pushJson(w, [], { SDLC_NONINTERACTIVE: "1" }).push, "stop");
});

const UTF16 = Buffer.from(`password = "${VALUE}"\n`, "utf16le");

scenario("unread content committed after the scope check holds the push while it is in HEAD", {}, (w) => {
  w.start();
  small(w);
  commit(w, "work", "a.txt");
  within(w);
  assert.equal(pushJson(w).push, "clear");
  w.write("keys.txt", UTF16);
  commit(w, "late", "keys.txt");
  const r = pushJson(w);
  assert.equal(r.push, "ask");
  assert.match(r.reason, /binary.*keys\.txt/);
  assert.equal(pushJson(w, [], { SDLC_NONINTERACTIVE: "1" }).push, "stop");
});

scenario("unread content is reviewed only as the exact file the check could report", {}, (w) => {
  w.start();
  w.write("logo.png", PNG);
  commit(w, "logo", "logo.png");
  assert.equal(pushJson(w).push, "ask", "no scope check yet");
  w.check();
  assert.equal(pushJson(w).push, "clear");
  w.write("logo.png", Buffer.concat([PNG, PNG]));
  commit(w, "new logo", "logo.png");
  assert.match(pushJson(w).reason, /logo\.png/);
});

scenario("a binary from before the start was not reported by the check either", {}, (w) => {
  w.write("old.bin", PNG);
  w.start();
  w.write("a.txt", "token\n");
  commit(w, "all", "a.txt", "old.bin");
  assert.equal(w.check().verdict, "sensitive");
  assert.match(pushJson(w).reason, /old\.bin/);
});

scenario("a check whose word scan failed reviewed nothing", {}, (w) => {
  const record = join(w.checkpointDir, "_scope.json");
  w.start();
  w.write("b.txt", "one\ntoken\n");
  commit(w, "work", "b.txt");
  const { start_head } = w.state();
  writeFileSync(record, JSON.stringify({ ...w.state(), start_head: "a".repeat(40) }));
  assert.equal(w.check().verdict, "unknown");
  writeFileSync(record, JSON.stringify({ ...w.state(), start_head }));
  assert.deepEqual(pushJson(w).entries.map((e) => e.at), ["b.txt:2"]);
});

for (const [how, change] of [["is left alone", () => {}], ["changes in the working tree", (w) => w.write(".gitattributes", "*.md text\n")]]) {
  scenario(`undone content holds the push when a commit added attributes and the rule ${how}`, {}, (w) => {
    w.git("config", "filter.pointer.clean", "git hash-object --stdin");
    w.start();
    w.write(".gitattributes", "*.so filter=pointer\n");
    w.write("core.so", "x\n");
    commit(w, "library", ".gitattributes", "core.so");
    rmSync(join(w.root, "core.so"));
    commit(w, "remove", "core.so");
    w.check();
    change(w);
    const r = pushJson(w);
    assert.equal(r.push, "ask");
    assert.match(r.reason, /git attributes changed.*\.gitattributes/);
  });
}

scenario("every unread file is named, and approving a list without one of them does not clear it", {}, (w) => {
  const record = join(w.checkpointDir, "_scope.json");
  w.start();
  const files = { "keys.txt": UTF16, "logo.png": PNG, "copy.png": PNG };
  for (const [name, content] of Object.entries(files)) w.write(name, content);
  commit(w, "add", ...Object.keys(files));
  for (const name of Object.keys(files)) rmSync(join(w.root, name));
  commit(w, "remove", ...Object.keys(files));
  const { problems, reason } = pushJson(w);
  assert.equal(problems.length, 3);
  for (const name of Object.keys(files)) {
    assert.equal(problems.filter((p) => p.includes("binary") && p.endsWith(`: ${name}`)).length, 1, name);
    assert.ok(reason.includes(name));
  }
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  assert.equal(pushJson(w).push, "clear");
  const state = w.state();
  writeFileSync(record, JSON.stringify({ ...state, push: { ...state.push, approved: state.push.approved.filter((key) => !key.includes("keys.txt")) } }));
  assert.equal(pushJson(w).push, "ask");
});

scenario("unread files with different reasons are all in one list", {}, (w) => {
  w.git("config", "filter.pointer.clean", "git hash-object --stdin");
  w.write(".gitattributes", "*.so filter=pointer\n");
  commit(w, "attributes", ".gitattributes");
  w.start();
  w.write("core.so", "x\n");
  w.write("logo.png", PNG);
  commit(w, "add", "core.so", "logo.png");
  const { problems } = pushJson(w);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /binary content: logo\.png$/);
  assert.match(problems[1], /git filter: core\.so$/);
});

scenario("the push check shows at most 20 unread files and entries, with totals and the record that holds all", {}, (w) => {
  w.start();
  const names = Array.from({ length: 23 }, (_, i) => `f${String(i).padStart(2, "0")}`);
  for (const n of names) { w.write(`${n}.bin`, PNG); w.write(`${n}.txt`, `token ${n}\n`); }
  commit(w, "add", ...names.flatMap((n) => [`${n}.bin`, `${n}.txt`]));
  const hash = w.git("rev-parse", "HEAD").trim();
  for (const n of names) { rmSync(join(w.root, `${n}.bin`)); rmSync(join(w.root, `${n}.txt`)); }
  commit(w, "remove", ...names.flatMap((n) => [`${n}.bin`, `${n}.txt`]));
  report(w, names.slice(0, 2).map((n) => `SECRET-HISTORY ${n}.txt:1 ${hash}: harmless`).join("\n"));
  const r = pushJson(w);
  assert.deepEqual([r.problems.length, r.problems_total, r.entries.length, r.open_total], [20, 23, 20, 21]);
  assert.ok(r.entries.every((e) => e.state === "unclassified"));
  assert.match(r.record, /docs\/plans\/x\/\.checkpoint\/_scope\.json$/);
  assert.deepEqual([w.state().push.problems.length, w.state().push.entries.length], [23, 23]);
  const text = w.cli(["x", "--push"]).stdout;
  assert.match(text, /20 of 23 [^]*_scope\.json/);
  assert.ok(!text.includes("f22.bin"));
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  assert.equal(pushJson(w).push, "clear", "the answer covers the whole recorded list");
});

scenario("a push check that cannot save fails and leaves the record as it was", {}, (w) => {
  const record = join(w.checkpointDir, "_scope.json");
  w.start();
  w.check();
  undone(w);
  assert.equal(pushJson(w).push, "ask");
  const before = readFileSync(record, "utf8");
  mkdirSync(`${record}.tmp`);
  const r = w.cli(["x", "--push", "--json"]);
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.equal(readFileSync(record, "utf8"), before);
});

scenario("a push check that stops after clearing the question leaves nothing to approve, and keeps earlier approvals", {}, (w) => {
  const crash = () => assert.throws(() => checkPush({ checkpointDir: w.checkpointDir, cwd: w.root, now: NaN }), RangeError);
  w.start();
  undone(w);
  assert.equal(pushJson(w).push, "ask");
  const { start_tree } = w.state();
  crash();
  assert.equal(w.state().start_tree, start_tree);
  assert.equal(pushJson(w, ["--answer", "push"]).status, 2);
  assert.equal(pushJson(w).push, "ask");
  assert.equal(pushJson(w, ["--answer", "push"]).status, 0);
  crash();
  assert.equal(pushJson(w).push, "clear");
});

scenario("a line repeated by a merge commit is one entry, at the commit that wrote it", {}, (w) => {
  w.start();
  const main = w.git("rev-parse", "--abbrev-ref", "HEAD").trim();
  w.git("checkout", "-q", "-b", "side");
  w.write("side.txt", "token of the side\n");
  commit(w, "side", "side.txt");
  const hash = w.git("rev-parse", "HEAD").trim();
  w.git("checkout", "-q", main);
  small(w);
  commit(w, "work", "a.txt");
  w.git("merge", "-q", "--no-ff", "-m", "merge", "side");
  rmSync(join(w.root, "side.txt"));
  commit(w, "remove", "side.txt");
  const expected = [{ at: "side.txt:1", commit: hash }];
  assert.deepEqual(w.check().secret_history, expected);
  assert.deepEqual(pushJson(w).entries, [{ ...expected[0], state: "unclassified" }]);
});
