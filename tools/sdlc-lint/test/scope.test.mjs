import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync, rmSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { startScope, judgeScope, checkScope, answerScope } from "../lib/run.mjs";
import { loadCheckpoints } from "../../../plugins/sdlc/tools/run/reentry.mjs";
import { SCOPE_SENSITIVE_PATHS } from "../../../plugins/sdlc/tools/resolve/skiprules.mjs";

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
  assert.deepEqual(Object.keys(saved).sort(), ["action", "at", "files", "loc", "sensitive_files", "verdict"]);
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
