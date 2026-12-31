import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { mergeBody, repoId } from "../lib/run.mjs";

const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "plugins", "sdlc", "tools", "run", "cli.mjs");
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** A repository on branch `fix` with a bare `origin` whose default branch is `main`. */
function world({ project = "", files = {}, branch = "fix", remote = true, scope = null, env = {} } = {}) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "publish-")));
  const root = join(top, "repo");
  const cwd = join(root, project);
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  mkdirSync(cwd, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  for (const [path, text] of Object.entries({ "seed.txt": "seed\n", ...files })) write(path, text);
  git("add", "-A");
  git("commit", "-qm", "init");
  if (remote) {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(top, "origin.git")], { env: ENV });
    git("remote", "add", "origin", join(top, "origin.git"));
    git("push", "-q", "origin", "main");
    git("remote", "set-head", "origin", "main");
  }
  if (branch !== "main") git("checkout", "-qb", branch);
  const dir = join(cwd, "docs", "plans", "x");
  mkdirSync(join(dir, ".checkpoint"), { recursive: true });
  const runId = (run_id) => writeFileSync(join(dir, ".checkpoint", "_run.json"), JSON.stringify({ run_id, ...(scope ? { scope } : {}) }));
  runId("r1");
  const cli = (...a) => {
    const r = spawnSync("node", [CLI, ...a, "--json"], { cwd, encoding: "utf8", env: { ...ENV, ...env } });
    return { code: r.status, err: r.stderr, ...(r.stdout ? JSON.parse(r.stdout) : {}) };
  };
  const start = () => cli("leftovers", "docs/plans/x", "--start");
  const commit = (named = [], { own = [], message = "fix: leftovers\n", sep = "\n" } = {}) => {
    writeFileSync(join(dir, "05-own.txt"), own.join(sep));
    writeFileSync(join(dir, "05-paths.txt"), named.join(sep));
    writeFileSync(join(dir, "05-message.txt"), message);
    return cli("leftovers", "docs/plans/x", "--commit");
  };
  const pr = (doc) => writeFileSync(join(dir, "05-pr.json"), JSON.stringify(doc));
  const inHead = () => git("show", "--format=", "--name-only", "--no-renames", "-z", "HEAD").split("\0").filter(Boolean).sort();
  const onOrigin = (ref) => spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${ref}`], { cwd: join(top, "origin.git"), encoding: "utf8" }).stdout.trim();
  return { top, root, cwd, dir, git, write, runId, cli, start, commit, pr, inHead, onOrigin, head: () => git("rev-parse", "HEAD").trim(), push: () => cli("push-branch", "docs/plans/x") };
}
const leftPaths = (r) => r.left_uncommitted.map((e) => e.path).sort();

// ---------------------------------------------------------------- leftovers

test("commits the files the reports name and those the writer lists; the rest stays, with a reason", () => {
  const w = world({ files: { "named.txt": "1\n", "user.txt": "1\n", "staged.txt": "1\n", "note.md": "1\n" } });
  w.write("named.txt", "2\n");
  w.write("user.txt", "2\n");
  w.write("staged.txt", "2\n");
  w.git("add", "staged.txt");
  assert.equal(w.start().code, 0);
  w.write("note.md", "2\n");
  w.write("new-note.md", "n\n");
  w.write("user.txt", "2\nand the writer\n");
  w.write("tool-output.txt", "a tool wrote this\n");
  const r = w.commit(["named.txt", "seed.txt", "gone.txt", ""], { own: ["note.md", "new-note.md", "user.txt"] });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.committed, ["named.txt", "new-note.md", "note.md"]);
  assert.deepEqual(w.inHead(), r.committed);
  assert.deepEqual(leftPaths(r), ["staged.txt", "tool-output.txt", "user.txt"]);
  const why = Object.fromEntries(r.left_uncommitted.map((e) => [e.path, e.reason]));
  assert.match(why["user.txt"], /before this phase/);
  for (const p of ["staged.txt", "tool-output.txt"]) assert.equal(why[p], "no phase report and no note of this phase names it");
  assert.equal(w.git("diff", "--cached", "--name-only").trim(), "staged.txt", "the user's staged file stays staged");
  assert.equal(w.git("log", "-1", "--format=%B").trim(), "fix: leftovers");
  assert.ok(r.lines.some((l) => /^COMMITTED: named\.txt, new-note\.md, note\.md \(total 3\)$/.test(l)));
  assert.ok(r.lines.some((l) => /^LEFT_UNCOMMITTED: staged\.txt, tool-output\.txt \(total 2\): no phase report/.test(l)));
});

test("nothing of the run's to commit makes no commit", () => {
  const w = world();
  w.start();
  const before = w.head();
  const r = w.commit(["seed.txt"]);
  assert.deepEqual([r.code, r.committed, r.left_uncommitted, w.head()], [0, [], [], before]);
});

test("deletions, git mv, mode changes and an untracked generated file are committed whole", () => {
  const w = world({ files: { "a.txt": "a\n", "b.txt": "b\n", "old.txt": "one\ntwo\nthree\nfour\n", "run.sh": "x\n", "gen.txt": "g\n", "both.txt": "1\n" } });
  w.git("rm", "-q", "a.txt");
  rmSync(join(w.root, "b.txt"));
  w.git("mv", "old.txt", "new.txt");
  chmodSync(join(w.root, "run.sh"), 0o755);
  w.git("rm", "-q", "--cached", "gen.txt");
  w.write(".gitignore", "gen.txt\n");
  w.write("both.txt", "2\n");
  w.git("add", "both.txt");
  w.write("both.txt", "3\n");
  w.start();
  const r = w.commit(["a.txt", "b.txt", "new.txt", "run.sh", "gen.txt", ".gitignore", "both.txt"]);
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(w.inHead(), [".gitignore", "a.txt", "b.txt", "both.txt", "gen.txt", "new.txt", "old.txt", "run.sh"]);
  assert.deepEqual(w.git("ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"), [".gitignore", "both.txt", "new.txt", "run.sh", "seed.txt"]);
  assert.match(w.git("ls-tree", "HEAD", "run.sh"), /^100755/);
  assert.equal(w.git("show", "HEAD:both.txt"), "3\n");
  assert.equal(w.git("status", "--porcelain").trim(), "?? docs/", "only run files are left");
  assert.ok(existsSync(join(w.root, "gen.txt")));
});

test("unusual names, and names in a project subdirectory, given either way", () => {
  const names = ["with space.txt", "quo\"te's.txt", "$HOME.txt", "[id].tsx", "нотатка.md", "*.txt", "-dash.txt"];
  const w = world({ project: "app", files: { "app/keep.txt": "1\n", "i.tsx": "1\n", "app/i.tsx": "1\n" } });
  for (const n of names) w.write(`app/${n}`, "x\n");
  w.write("app/i.tsx", "user\n");
  w.write("root file.txt", "x\n");
  w.start();
  w.write("app/new\nline.md", "x\n");
  const r = w.commit([...names.slice(0, 3), ...names.slice(3).map((n) => `app/${n}`), "root file.txt"], { own: ["new\nline.md", ""], sep: "\0" });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.committed, [...names.map((n) => `app/${n}`), "app/new\nline.md", "root file.txt"].sort());
  assert.deepEqual(w.inHead(), r.committed);
  assert.deepEqual(leftPaths(r), ["app/i.tsx"], "a bracket name is no glob");
  assert.ok(r.lines.every((l) => !l.includes("\n")));
});

test("a NUL-separated list can name a path with a newline, and a project path beats a root path", () => {
  const w = world({ project: "app", files: { "x.txt": "1\n", "app/x.txt": "1\n" } });
  w.write("x.txt", "user\n");
  w.write("a\nb.txt", "1\n");
  w.start();
  const r = w.commit(["x.txt", "a\nb.txt"], { sep: "\0" });
  assert.deepEqual(r.committed, ["a\nb.txt"], "x.txt names the clean project file, not the user's root file");
  assert.deepEqual(leftPaths(r), ["x.txt"]);
});

test("docs/plans and .sdlc are never committed, even when named", () => {
  const w = world({ project: "app", files: { "app/.sdlc/a.yaml": "1\n" } });
  w.start();
  w.write("app/.sdlc/a.yaml", "2\n");
  w.write(".sdlc/b.yaml", "2\n");
  w.write("docs/plans/y/n.md", "2\n");
  const r = w.commit(["app/.sdlc/a.yaml", "docs/plans/x/05-paths.txt"]);
  assert.deepEqual([r.code, r.committed], [0, []]);
  assert.deepEqual(leftPaths(r), ["app/.sdlc/a.yaml", "app/docs/plans/x/05-paths.txt"]);
});

test("refuses on a detached HEAD, the base branch or a merge, changing nothing", () => {
  const cases = [
    [world(), (w) => w.git("checkout", "-q", "--detach"), /detached/],
    [world({ branch: "main" }), () => {}, /base branch/],
    [world({ branch: "develop" }), (w) => w.pr({ state: "OPEN", baseRefName: "develop" }), /base branch/],
    [world(), (w) => writeFileSync(join(w.root, ".git", "MERGE_HEAD"), `${w.head()}\n`), /merge/],
  ];
  for (const [w, setup, why] of cases) {
    setup(w);
    w.start();
    w.write("seed.txt", "2\n");
    const before = [w.head(), w.git("status", "--porcelain")];
    const r = w.commit(["seed.txt"]);
    assert.equal(r.code, 2);
    assert.equal(r.ok, false);
    assert.match(r.error, why);
    assert.deepEqual([w.head(), w.git("status", "--porcelain")], before);
    assert.deepEqual(leftPaths(r), ["seed.txt"]);
  }
});

test("the remote's default branch is asked for when no local ref names it", () => {
  const w = world({ branch: "main" });
  w.git("remote", "set-head", "origin", "-d");
  w.start();
  w.write("seed.txt", "2\n");
  assert.match(w.commit(["seed.txt"]).error, /base branch/);
  assert.match(w.push().error, /base branch/);
});

test("an unknown default branch refuses the usual base names and warns for the others", () => {
  for (const branch of ["main", "master", "develop", "trunk", "fix"]) {
    const w = world({ remote: false, branch });
    w.start();
    w.write("seed.txt", "2\n");
    const r = w.commit(["seed.txt"]);
    if (branch !== "fix") { assert.match(r.error ?? "", /default branch[^]*unknown/, branch); continue; }
    assert.deepEqual([r.code, r.committed], [0, ["seed.txt"]]);
    assert.ok(r.lines.some((l) => /^LEFTOVERS_WARNING: .*default branch[^]*unknown/.test(l)));
  }
});

test("the configured base branch and the usual base names are protected beside the default branch", () => {
  const cases = [["release", "base_branch: release\n", /'release' is the base branch/], ["develop", null, /'develop' is a usual name/], ["fix", "base_branch: [\n", /base_branch is unknown/], ["fix", "base_branch: 7\n", /not a branch name/]];
  for (const [branch, yaml, why] of cases) {
    const w = world({ branch });
    if (yaml) w.write(".sdlc/sdlc.local.yaml", yaml);
    w.start();
    w.write("seed.txt", "2\n");
    const before = w.head();
    assert.match(w.commit(["seed.txt"]).error ?? "", why, branch);
    assert.match(w.push().error ?? "", why, branch);
    assert.deepEqual([w.head(), w.onOrigin(branch)], [before, ""]);
  }
  const sub = world({ branch: "release", project: "app" });
  sub.write("app/.sdlc/sdlc.local.yaml", "base_branch: release\n");
  assert.match(sub.push().error ?? "", /'release' is the base branch/);
  const folder = world();
  mkdirSync(join(folder.root, ".sdlc", "sdlc.local.yaml"), { recursive: true });
  assert.match(folder.push().error ?? "", /base_branch is unknown/);
});

test("a linked worktree without its own settings file uses the one of the main checkout", () => {
  for (const project of ["", "app"]) {
    const w = world({ project, files: { [join(project, "kept.txt")]: "x\n" } });
    w.write(join(project, ".sdlc/sdlc.local.yaml"), "base_branch: release\n");
    w.git("worktree", "add", "-q", "-b", "release", join(w.top, "linked"));
    const cwd = join(w.top, "linked", project);
    mkdirSync(join(cwd, "docs", "plans", "x", ".checkpoint"), { recursive: true });
    const r = spawnSync("node", [CLI, "push-branch", "docs/plans/x", "--json"], { cwd, encoding: "utf8", env: ENV });
    assert.match(JSON.parse(r.stdout).error ?? "", /'release' is the base branch/, project);
    assert.equal(w.onOrigin("release"), "");
  }
});

test("a failing hook leaves the index as it was, and none of its output is shown", () => {
  const w = world({ files: { "s.txt": "1\n" } });
  w.write("s.txt", "2\n");
  w.git("add", "s.txt");
  w.start();
  w.write("new.txt", "1\n");
  w.write("seed.txt", "2\n");
  const hook = join(w.root, ".git", "hooks", "pre-commit");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\necho 'lint broke' >&2\necho 'api_key=abc123' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const index = readFileSync(join(w.root, ".git", "index"));
  const before = w.head();
  const r = w.commit(["new.txt", "seed.txt"]);
  assert.equal(r.code, 2);
  assert.doesNotMatch(JSON.stringify(r), /abc123|lint broke/);
  assert.equal(w.head(), before);
  assert.ok(index.equals(readFileSync(join(w.root, ".git", "index"))));
  assert.deepEqual([r.committed, leftPaths(r)], [[], ["new.txt", "s.txt", "seed.txt"]]);
});

test("an empty commit message fails and commits nothing", () => {
  const w = world();
  w.start();
  w.write("seed.txt", "2\n");
  const r = w.commit(["seed.txt"], { message: "\n" });
  assert.equal(r.code, 2);
  assert.match(r.error, /message/i);
});

test("a repeated phase keeps the first record and both lists; a new run starts its own", () => {
  const w = world({ files: { "user.txt": "1\n" } });
  w.write("user.txt", "2\n");
  assert.equal(w.start().kept, false);
  w.write("note.md", "written before a crash\n");
  assert.equal(w.start().kept, true);
  w.write("seed.txt", "the user, between the crash and the resume\n");
  const resumed = w.commit([], { own: ["note.md"] });
  assert.deepEqual([resumed.committed, leftPaths(resumed)], [["note.md"], ["seed.txt", "user.txt"]]);
  w.write("second.md", "2\n");
  w.start();
  const again = w.commit([], { own: ["note.md", "second.md"] });
  assert.deepEqual([again.committed, leftPaths(again)], [["note.md", "second.md"], ["seed.txt", "user.txt"]]);
  assert.deepEqual(w.inHead(), ["second.md"]);
  w.runId("r2");
  w.write("third.md", "3\n");
  assert.equal(w.start().kept, false);
  assert.ok(!existsSync(join(w.dir, "05-own.txt")), "an earlier run's list is dropped");
  const fresh = w.commit([], { own: ["third.md"] });
  assert.deepEqual([fresh.committed, leftPaths(fresh)], [[], ["seed.txt", "third.md", "user.txt"]]);
});

test("without a first record only named files are committed", () => {
  const w = world();
  w.write("seed.txt", "2\n");
  w.write("other.txt", "2\n");
  const r = w.commit(["seed.txt"], { own: ["other.txt"] });
  assert.deepEqual([r.committed, leftPaths(r)], [["seed.txt"], ["other.txt"]]);
  assert.match(r.left_uncommitted[0].reason, /not recorded/);
});

test("mixed files are the committed ones that were dirty before the run, only with a scope", () => {
  const scope = { max_files: 5, max_loc: 200, sensitive_paths: ["auth"] };
  for (const s of [scope, null]) {
    const w = world({ scope: s, files: { "a.txt": "1\n", "b.txt": "1\n" } });
    w.write("a.txt", "user\n");
    if (s) w.cli("scope", "docs/plans/x", "--start");
    w.write("a.txt", "user\nrun\n");
    w.write("b.txt", "run\n");
    w.start();
    const r = w.commit(["a.txt", "b.txt"]);
    assert.deepEqual(r.mixed, s ? ["a.txt"] : []);
    assert.equal(r.lines.some((l) => l.startsWith("MIXED_FILES: a.txt")), Boolean(s));
    assert.deepEqual(w.commit().mixed, r.mixed, "a second dispatch keeps it");
  }
});

test("a nested repository or a submodule the writer touched is never committed unasked", () => {
  const w = world();
  w.start();
  mkdirSync(join(w.root, "inner"));
  execFileSync("git", ["init", "-q"], { cwd: join(w.root, "inner"), env: ENV });
  w.write("inner/f.txt", "1\n");
  const r = w.commit(["inner/", "inner"]);
  assert.deepEqual([r.committed, leftPaths(r)], [[], ["inner/"]]);
  assert.match(r.left_uncommitted[0].reason, /repository/);
});

const hookFile = (w, name, body) => {
  const file = join(w.root, ".git", "hooks", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

test("a staged copy keeps its source under copy detection, and other user settings change nothing", () => {
  const text = "one\ntwo\nthree\nfour\nfive\n";
  const settings = [["diff.renames", "copies"], ["status.renames", "copies"], ["status.renames", "false"], ["status.renameLimit", "1"], ["commit.cleanup", "strip"],
    ["core.fsmonitor", "/bin/false"], ["status.showUntrackedFiles", "no"], ["color.ui", "always"], ["diff.ignoreSubmodules", "all"], ["diff.relative", "true"], ["core.quotePath", "true"]];
  for (const [key, value] of settings) {
    const w = world({ files: { "src.txt": text, "old.txt": "alpha\nbeta\ngamma\ndelta\n", "old2.txt": "1a\n2b\n3c\n4d\n" } });
    w.git("config", key, value);
    w.write("src.txt", `${text}six\n`);
    w.write("copy.txt", text);
    w.git("mv", "old.txt", "new.txt");
    w.git("mv", "old2.txt", "new2.txt");
    w.git("add", "src.txt", "copy.txt");
    w.start();
    const r = w.commit(["src.txt", "copy.txt", "new.txt", "new2.txt"], { message: "fix: x\n\n# kept\n" });
    const label = `${key}=${value}`;
    assert.equal(r.code, 0, `${label} ${JSON.stringify(r)}`);
    assert.deepEqual(w.git("ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"), ["copy.txt", "new.txt", "new2.txt", "seed.txt", "src.txt"], label);
    assert.equal(w.git("show", "HEAD:src.txt"), `${text}six\n`, label);
    assert.match(w.git("log", "-1", "--format=%B"), /# kept/, label);
  }
});

test("a commit that would change a path nobody selected is refused before it is made", () => {
  const w = world({ files: { "a/b.txt": "1\n" } });
  w.start();
  rmSync(join(w.root, "a"), { recursive: true });
  w.write("a", "a file where the directory was\n");
  const before = [w.head(), w.git("status", "--porcelain", "--", "a")];
  const r = w.commit(["a"]);
  assert.equal(r.code, 2);
  assert.match(r.error, /a\/b\.txt/);
  assert.deepEqual([w.head(), w.git("status", "--porcelain", "--", "a")], before);
  assert.equal(w.commit(["a", "a/b.txt"]).code, 0);
});

test("a same-size edit in the second of the last index write is committed, not silently dropped", () => {
  const w = world();
  const [file, index] = [join(w.root, "seed.txt"), join(w.root, ".git", "index")];
  const past = new Date("2020-01-01T00:00:00Z");
  w.git("config", "core.trustctime", "false");
  utimesSync(file, past, past);
  w.git("update-index", "--refresh");
  w.start();
  w.write("seed.txt", "SEED\n");
  utimesSync(file, past, past);
  utimesSync(index, past, past);
  const r = w.commit(["seed.txt"]);
  assert.deepEqual([r.code, r.committed], [0, ["seed.txt"]], JSON.stringify(r));
});

test("a staged change that the disk no longer holds is no commit and stays staged", () => {
  const w = world();
  w.write("seed.txt", "staged\n");
  w.git("add", "seed.txt");
  w.write("seed.txt", "seed\n");
  w.start();
  w.write("note.md", "1\n");
  const r = w.commit(["seed.txt", "note.md"]);
  assert.deepEqual([r.code, r.committed, leftPaths(r)], [0, ["note.md"], ["seed.txt"]], JSON.stringify(r));
  assert.equal(w.git("show", ":seed.txt"), "staged\n");
});

test("a selected file with no change to commit is left with a reason and blocks nothing", () => {
  const cases = {
    "autocrlf=true": (w) => { w.git("config", "core.autocrlf", "true"); w.write("seed.txt", "seed\r\n"); },
    "autocrlf=input": (w) => { w.git("config", "core.autocrlf", "input"); w.write("seed.txt", "seed\r\n"); },
    "text=auto": (w) => { writeFileSync(join(w.root, ".git", "info", "attributes"), "* text=auto\n"); w.write("seed.txt", "seed\r\n"); },
    "clean filter": (w) => {
      writeFileSync(join(w.root, ".git", "info", "attributes"), "seed.txt filter=f\n");
      w.git("config", "filter.f.clean", "grep -v local");
      w.write("seed.txt", "seed\nlocal\n");
    },
  };
  for (const [label, setup] of Object.entries(cases)) {
    const w = world();
    mkdirSync(join(w.root, ".git", "info"), { recursive: true });
    setup(w);
    w.start();
    w.write("note.md", "1\n");
    const r = w.commit(["seed.txt", "note.md"]);
    assert.deepEqual([r.code, r.committed, leftPaths(r)], [0, ["note.md"], ["seed.txt"]], `${label} ${JSON.stringify(r)}`);
    assert.equal(r.left_uncommitted[0].reason, "no change to commit, for example only line endings", label);
  }
  const w = world();
  w.write("planned.txt", "1\n");
  w.git("add", "-N", "planned.txt");
  rmSync(join(w.root, "planned.txt"));
  w.write("note.md", "1\n");
  w.start();
  const r = w.commit(["planned.txt", "note.md"]);
  assert.deepEqual([r.code, r.committed, leftPaths(r)], [0, ["note.md"], ["planned.txt"]], JSON.stringify(r));
  assert.match(r.left_uncommitted[0].reason, /no change to commit/);
});

test("a selected file whose prepared entry is not what git computes for the disk is refused", () => {
  const w = world();
  mkdirSync(join(w.root, ".git", "info"), { recursive: true });
  writeFileSync(join(w.root, ".git", "info", "attributes"), "seed.txt filter=f\n");
  // Gives the committed text to the commit's own index only, as a stale entry would.
  w.git("config", "filter.f.clean", 'case "$GIT_INDEX_FILE" in */index) cat >/dev/null; echo seed;; *) cat;; esac');
  w.write("seed.txt", "a real change\n");
  w.start();
  w.write("note.md", "1\n");
  const before = w.head();
  const r = w.commit(["seed.txt", "note.md"]);
  assert.equal(r.code, 2, JSON.stringify(r));
  assert.match(r.error, /would miss selected files: seed\.txt/);
  assert.equal(w.head(), before);
});

test("committed and mixed lines name every path; left files are cut with the total", () => {
  const names = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);
  const w = world({ scope: { max_files: 5, max_loc: 200, sensitive_paths: ["auth"] }, files: Object.fromEntries(names.map((n) => [n, "1\n"])) });
  for (const n of names) w.write(n, "user\n");
  w.cli("scope", "docs/plans/x", "--start");
  for (const n of names) { w.write(n, "run\n"); w.write(`left-${n}`, "1\n"); }
  w.start();
  const { lines } = w.commit(names);
  for (const label of ["COMMITTED", "MIXED_FILES"]) {
    const found = lines.find((l) => l.startsWith(`${label}: `));
    for (const n of names) assert.ok(found.includes(n), `${label} ${n}`);
    assert.match(found, /\(total 25\)/);
  }
  const left = lines.find((l) => l.startsWith("LEFT_UNCOMMITTED: "));
  assert.equal(left.match(/left-/g).length, 20);
  assert.match(left, /\(total 25\)/);
});

test("a file with an unresolved conflict stays, with that reason, and the rest is committed", () => {
  const w = world();
  w.write("seed.txt", "stashed\n");
  w.git("stash", "push", "-q", "-m", "t");
  w.write("seed.txt", "committed\n");
  w.git("commit", "-qam", "c");
  spawnSync("git", ["stash", "pop"], { cwd: w.root, env: ENV });
  assert.match(w.git("status", "--porcelain", "--", "seed.txt"), /^UU/);
  w.start();
  w.write("note.md", "1\n");
  const r = w.commit(["seed.txt", "note.md"]);
  assert.deepEqual([r.code, r.committed, leftPaths(r)], [0, ["note.md"], ["seed.txt"]], JSON.stringify(r));
  assert.match(r.left_uncommitted[0].reason, /conflict/);
  assert.match(w.git("status", "--porcelain", "--", "seed.txt"), /^UU/);
});

test("a hook that fails silently is named with its exit code", () => {
  const w = world();
  hookFile(w, "pre-commit", "exit 3");
  w.start();
  w.write("seed.txt", "2\n");
  assert.match(w.commit(["seed.txt"]).error, /exit code \d+[^]*hook may have refused/);
});

test("a failed index refresh after the commit is a warning", () => {
  const w = world();
  hookFile(w, "post-commit", ": > .git/index.lock");
  w.start();
  w.write("seed.txt", "2\n");
  const r = w.commit(["seed.txt"]);
  assert.deepEqual([r.code, r.committed], [0, ["seed.txt"]]);
  assert.match(r.warnings.join(), /could not refresh the index \(git reset failed \(exit code \d+\); \d+ lines? of output not shown\)/);
  assert.doesNotMatch(JSON.stringify(r), /index\.lock|`git/);
  assert.ok(r.lines.some((l) => l.startsWith("LEFTOVERS_WARNING: ")));
});

// ---------------------------------------------------------------- push-branch

test("a new branch goes to origin, and one tracking the base branch never reaches it", () => {
  for (const track of [false, true]) {
    const w = world();
    if (track) w.git("branch", "-q", "--set-upstream-to=origin/main");
    w.write("seed.txt", "2\n");
    w.git("commit", "-qam", "c");
    const main = w.onOrigin("main");
    const r = w.push();
    assert.deepEqual([r.code, r.remote, r.target], [0, "origin", "fix"], JSON.stringify(r));
    assert.equal(w.onOrigin("fix"), w.head());
    assert.equal(w.onOrigin("main"), main);
  }
});

/** A `git` that reports `version` and refuses any call holding one of `unknown`, as an older one does. */
function oldGit(version, unknown, code) {
  const bin = mkdtempSync(join(tmpdir(), "publish-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n[ "$1" = --version ] && { echo "git version ${version}"; exit 0; }\ncase " $* " in *" ${unknown}"*) exit ${code};; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

test("an option this git does not know is named as an old git, any other failure is not", () => {
  const w = world({ env: oldGit("2.24.1", "--pathspec-from-file", 129) });
  w.start();
  w.write("seed.txt", "2\n");
  const r = w.commit(["seed.txt"]);
  assert.match(r.warnings.join(), /exit code 129[^]*git 2\.24\.1 is too old: 2\.25\.0 or newer is needed/);
  const other = world({ env: oldGit("2.24.1", "--pathspec-from-file", 1) });
  other.start();
  other.write("seed.txt", "2\n");
  assert.doesNotMatch(other.commit(["seed.txt"]).warnings.join(), /too old/);
});

test("a git that stops before it read its whole input is judged by its exit code", () => {
  const env = oldGit("2.24.1", "--pathspec-from-file", 129);
  const w = world({ env });
  w.start();
  const paths = Array.from({ length: 2500 }, (_, i) => `${"d".repeat(200)}/${i}${"f".repeat(200)}`);
  for (const p of paths) w.write(p, "");
  writeFileSync(join(w.dir, "05-own.txt"), "");
  writeFileSync(join(w.dir, "05-paths.txt"), paths.join("\n"));
  writeFileSync(join(w.dir, "05-message.txt"), "fix: many\n");
  const out = join(w.top, "out.json");
  spawnSync("sh", ["-c", `node "$1" leftovers docs/plans/x --commit --json >"$2"`, "sh", CLI, out], { cwd: w.cwd, env: { ...ENV, ...env } });
  const r = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(r.committed.length, paths.length);
  assert.match(r.warnings.join(), /exit code 129[^]*git 2\.24\.1 is too old/);
});

test("no call needs an option newer than the documented git", () => {
  const w = world({ env: oldGit("2.25.0", "--no-relative", 129) });
  w.start();
  w.write("seed.txt", "2\n");
  assert.equal(w.commit(["seed.txt"]).code, 0);
});

const KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const keyed = (path, opts) => {
  const w = world(opts);
  w.write(path, `x ${KEY}\n`);
  w.git("add", "-A", "--", ":!docs/plans");
  w.git("commit", "-qm", "c");
  return w;
};
function refusedFor(w, r, path) {
  assert.equal(r.code, 2);
  assert.ok(r.error.includes(path), r.error);
  assert.match(r.error, /likely secret/);
  assert.doesNotMatch(JSON.stringify(r) + r.err, /AKIA/);
  assert.equal(w.onOrigin("fix"), "", "nothing reached the remote");
}

test("a secret in a pushed commit stops the push before anything reaches the remote", () => {
  for (const path of ["a.txt", "dir with space/clé ñ.txt"]) {
    const w = keyed(path);
    refusedFor(w, w.push(), path);
  }
  const undone = keyed("a.txt");
  undone.git("rm", "-q", "a.txt");
  undone.git("commit", "-qm", "undo");
  refusedFor(undone, undone.push(), "a.txt");
  const renamed = world({ files: { "old.txt": `${KEY}\n` } });
  renamed.git("mv", "old.txt", "new name.txt");
  renamed.git("commit", "-qm", "rename");
  refusedFor(renamed, renamed.push(), "new name.txt");
});

test("the secret check compares with the remote, not with a local upstream", () => {
  const w = keyed("a.txt");
  w.git("branch", "-q", "base");
  w.git("branch", "-q", "--set-upstream-to=base");
  refusedFor(w, w.push(), "a.txt");
});

test("the secret check reads the repository that is pushed, however the command was entered", () => {
  const leaky = keyed("a.txt");
  const clean = world();
  const run = (script, cwd) => {
    const r = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...ENV, CLI, REPO: leaky.root } });
    return { code: r.status, err: r.stderr, ...JSON.parse(r.stdout.trim().split("\n").at(-1)) };
  };
  const push = 'node "$CLI" push-branch docs/plans/x --json';
  refusedFor(leaky, run(`cd /nonexistent || cd "$REPO"; ${push}`, clean.root), "a.txt");
  const chained = world();
  const cmd = `echo ${KEY} > late.txt && git add late.txt && git commit -qm late && ${push}`;
  refusedFor(chained, run(cmd, chained.root), "late.txt");
});

const bareRepo = (w, name) => { const p = join(w.top, name); execFileSync("git", ["init", "-q", "--bare", "-b", "main", p], { env: ENV }); return p; };
const refsOf = (p) => execFileSync("git", ["for-each-ref", "--format=%(refname)"], { cwd: p, encoding: "utf8" }).trim();
const undo = (w, path) => { w.git("rm", "-q", path); w.git("commit", "-qm", "undo"); };

test("a first push scans every new commit: no tracking refs at all", () => {
  const w = world({ remote: false });
  const origin = bareRepo(w, "origin.git");
  w.git("remote", "add", "origin", origin);
  assert.equal(w.push().code, 0, "a clean first push goes out");
  assert.equal(w.onOrigin("fix"), w.head());
  const leaky = world({ remote: false });
  leaky.git("remote", "add", "origin", bareRepo(leaky, "origin.git"));
  leaky.write("gone.txt", `${KEY}\n`);
  leaky.git("add", "gone.txt");
  leaky.git("commit", "-qm", "c");
  undo(leaky, "gone.txt");
  refusedFor(leaky, leaky.push(), "gone.txt");
});

const add = (w, path, text) => { w.write(path, text); w.git("add", path); w.git("commit", "-qm", "c"); };
const setRef = (repo, ref, id) => execFileSync("git", ["update-ref", ref, id], { cwd: repo, env: ENV });

/** Each: a key the origin has, or had, and a target that lacks it. Returns the target. */
const UNSCANNED = {
  "a second, empty remote": (w) => { const t = bareRepo(w, "t.git"); w.git("remote", "add", "public", t); w.git("config", "remote.pushDefault", "public"); return t; },
  "an address as the push target": (w) => { const t = bareRepo(w, "t.git"); w.git("config", "remote.pushDefault", t); return t; },
  "a separate push address": (w) => { const t = bareRepo(w, "t.git"); w.git("remote", "set-url", "--push", "origin", t); return t; },
  "two push addresses, the second behind": (w) => {
    const t = bareRepo(w, "t.git");
    for (const url of [join(w.top, "origin.git"), t]) w.git("remote", "set-url", "--add", "--push", "origin", url);
    return t;
  },
  "two push addresses, the first behind": (w) => {
    const t = bareRepo(w, "t.git");
    for (const url of [t, join(w.top, "origin.git")]) w.git("remote", "set-url", "--add", "--push", "origin", url);
    return t;
  },
  "a changed remote address with stale refs": (w) => { const t = bareRepo(w, "t.git"); w.git("remote", "set-url", "origin", t); return t; },
  "a remote named like a ref of origin": (w) => {
    const t = bareRepo(w, "t.git");
    w.git("config", "remote.origin/fork.url", t);
    w.git("config", "remote.origin/fork.fetch", "+refs/heads/*:refs/remotes/origin/fork/*");
    w.git("update-ref", "refs/remotes/origin/fork/main", "main");
    w.git("config", "remote.pushDefault", "origin/fork");
    return t;
  },
  "a target that was reset": (w) => { const t = join(w.top, "origin.git"); setRef(t, "refs/heads/main", w.git("rev-parse", "main~2").trim()); return t; },
  "an address that is rewritten only for a push": (w) => {
    const t = bareRepo(w, "t.git");
    w.git("config", `url.${t}.pushInsteadOf`, join(w.top, "origin.git"));
    w.git("config", "remote.pushDefault", join(w.top, "origin.git"));
    return t;
  },
  "a push address that another rule would rewrite again": (w) => {
    const t = bareRepo(w, "t.git");
    w.git("config", `url.${t}.pushInsteadOf`, "alias:x");
    w.git("config", `url.${join(w.top, "origin.")}.insteadOf`, join(w.top, "t."));
    w.git("remote", "set-url", "origin", "alias:x");
    return t;
  },
};
for (const [name, setup] of Object.entries(UNSCANNED)) {
  test(`the push target says which commits it has: ${name}`, () => {
    const w = world({ branch: "main" });
    add(w, "private.txt", `${KEY}\n`);
    undo(w, "private.txt");
    w.git("push", "-q", "origin", "main");
    w.git("checkout", "-qb", "fix");
    const target = setup(w);
    const before = refsOf(target);
    const r = w.push();
    refusedFor(w, r, "private.txt");
    assert.equal(refsOf(target), before);
    assert.ok(!JSON.stringify(r).includes(w.top), "no address is shown");
  });
}

test("a fork that has the upstream history with an old example key gets the new commits", () => {
  const w = world({ files: { "example.txt": `${KEY}\n` } });
  const fork = bareRepo(w, "fork.git");
  w.git("push", "-q", fork, "main");
  w.git("remote", "add", "fork", fork);
  w.git("config", "remote.pushDefault", "fork");
  add(w, "a.txt", "fine\n");
  assert.equal(w.push().code, 0);
  assert.equal(refsOf(fork), "refs/heads/fix\nrefs/heads/main");
  add(w, "b.txt", `${KEY}\n`);
  const r = w.push();
  refusedForOnly(r, "b.txt");
});

function refusedForOnly(r, path) {
  assert.equal(r.code, 2);
  assert.match(r.error, new RegExp(`nothing was pushed: ${path.replace(".", "\\.")} \\(total 1\\)`));
}

test("commits behind an annotated tag of the target count as there", () => {
  const w = world({ files: { "example.txt": `${KEY}\n` } });
  const t = bareRepo(w, "t.git");
  w.git("tag", "-a", "v1", "-m", "v1", "main");
  w.git("push", "-q", t, "v1");
  w.git("config", "remote.pushDefault", t);
  assert.equal(w.push().code, 0);
});

test("a match says that the target has commits this clone lacks", () => {
  const w = world({ files: { "example.txt": `${KEY}\n` } });
  const origin = join(w.top, "origin.git");
  const id = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", "-p", "main", "-m", "newer", "main^{tree}"], { cwd: origin, encoding: "utf8", env: ENV }).trim();
  setRef(origin, "refs/heads/main", id);
  const r = w.push();
  refusedFor(w, r, "example.txt");
  assert.match(r.error, /commits this clone does not have[^]*fetch/);
  w.git("fetch", "-q");
  assert.equal(w.push().code, 0);
});

/** A `git` whose `ls-remote <address>`, not the question for the default branch, does `body`. */
function askedGit(body) {
  const bin = mkdtempSync(join(tmpdir(), "publish-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --symref "*|*" --get-url "*) ;; *" ls-remote "*) ${body};; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

test("a target that cannot be asked stops the push, and none of its text is shown", () => {
  const text = "echo 'token=walrus1 https://bob:badger4@example.com/x' >&2; echo 'remote: walrus1'";
  for (const body of [`${text}; exit 128`, `${text}; exit 0`, "kill -TERM $$", "echo 1234; exit 0"]) {
    const w = world({ env: askedGit(body) });
    const r = w.push();
    assert.equal(r.code, 2, body);
    assert.match(r.error, /'origin'\) could not be asked[^]*nothing was pushed; [^]*`git push --dry-run origin`$/);
    assert.doesNotMatch(JSON.stringify(r) + r.err, /walrus1|badger4|example\.com|1234/);
    assert.equal(w.onOrigin("fix"), "");
  }
  const gone = world();
  gone.git("remote", "set-url", "--add", "--push", "origin", join(gone.top, "origin.git"));
  gone.git("remote", "set-url", "--add", "--push", "origin", join(gone.top, "gone.git"));
  const r = gone.push();
  assert.match(r.error, /could not be asked/);
  assert.ok(!JSON.stringify(r).includes(gone.top));
  assert.equal(gone.onOrigin("fix"), "", "the reachable address gets nothing either");
});

test("the settings of the remote apply when its target is asked", () => {
  const w = world();
  const serve = join(w.top, "serve.sh");
  const asked = join(w.top, "asked");
  writeFileSync(serve, `#!/bin/sh\necho x >>"${asked}"\nexec git-upload-pack "$@"\n`);
  chmodSync(serve, 0o755);
  w.git("config", "remote.origin.uploadpack", serve);
  assert.equal(w.push().code, 0);
  assert.equal(readFileSync(asked, "utf8"), "x\nx\n", "for the default branch and for the commits");
  const log = join(w.top, "args");
  const p = world({ env: askedGit(`printf '%s ' "$@" >"${log}"; exit 1`) });
  p.git("config", "remote.origin.proxy", "http://127.0.0.1:9");
  p.push();
  assert.match(readFileSync(log, "utf8"), /remote\.sdlc-push-target\.proxy=http:\/\/127\.0\.0\.1:9 /);
});

test("a push whose repository cannot be told is stopped", () => {
  const tied = world();
  for (const name of ["a.git", "b.git"]) tied.git("config", `url.${bareRepo(tied, name)}.pushInsteadOf`, "alias:x");
  tied.git("config", "remote.pushDefault", "alias:x");
  const helper = world();
  helper.git("config", "remote.origin.vcs", "other");
  for (const [w, why] of [[tied, /two `pushInsteadOf` rules/], [helper, /remote helper/]]) {
    const r = w.push();
    assert.equal(r.code, 2);
    assert.match(r.error, why);
    assert.ok(!JSON.stringify(r).includes(w.top), "no address is shown");
  }
  for (const name of ["a.git", "b.git"]) assert.equal(refsOf(join(tied.top, name)), "");
});

test("a commit made while the scan runs is not pushed", () => {
  const bin = mkdtempSync(join(tmpdir(), "publish-bash-"));
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const w = world({ env });
  const real = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "bash"), `#!/bin/sh\n"${real}" "$@"; code=$?\ncd "${w.root}" && echo ${KEY} >late.txt && git add late.txt && git commit -qm late >&2\nexit $code\n`);
  chmodSync(join(bin, "bash"), 0o755);
  const scanned = w.head();
  assert.equal(w.push().code, 0);
  assert.notEqual(w.head(), scanned);
  assert.equal(w.onOrigin("fix"), scanned);
});

test("the target is asked without a prompt, and with a time limit", () => {
  const log = join(mkdtempSync(join(tmpdir(), "publish-log-")), "env");
  const w = world({ env: askedGit(`printf '%s %s %s' "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE" "$GIT_SSH_COMMAND" >"${log}"`) });
  assert.equal(w.push().code, 0);
  assert.match(readFileSync(log, "utf8"), /^0 never ssh .*BatchMode=yes/);
  const slow = world({ env: askedGit("exec sleep 60") });
  assert.match(slow.push().error, /could not be asked/);
  assert.equal(slow.onOrigin("fix"), "");
});

test("the secret check needs no jq, and a check that cannot run stops the push", () => {
  const bin = mkdtempSync(join(tmpdir(), "publish-bin-"));
  const tool = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
  const env = { PATH: `${bin}:${process.env.PATH}` };
  tool("jq", "#!/bin/sh\nexit 126\n");
  const w = keyed("a.txt", { env });
  refusedFor(w, w.push(), "a.txt");
  const broken = (r, u) => {
    assert.equal(r.code, 2);
    assert.match(r.error, /secret check did not run/);
    assert.equal(u.onOrigin("fix"), "");
  };
  const clean = world({ env });
  clean.git("commit", "-q", "--allow-empty", "-m", "c");
  clean.write("b.txt", "nothing here\n");
  clean.git("add", "b.txt");
  clean.git("commit", "-qm", "c");
  tool("grep", "#!/bin/sh\nexit 2\n");
  broken(clean.push(), clean);
  rmSync(join(bin, "grep"));
  for (const code of [0, 1, 127]) {
    tool("bash", `#!/bin/sh\nexit ${code}\n`);
    broken(clean.push(), clean);
  }
  rmSync(join(bin, "bash"));
  assert.equal(clean.push().code, 0, "a clean branch still goes out");
  assert.equal(clean.onOrigin("fix"), clean.head());
});

test("a missing guard script stops the push", () => {
  const w = world();
  const plugin = join(w.top, "plugin");
  cpSync(resolve(dirname(CLI), ".."), join(plugin, "tools"), { recursive: true });
  const r = spawnSync("node", [join(plugin, "tools", "run", "cli.mjs"), "push-branch", "docs/plans/x", "--json"], { cwd: w.cwd, encoding: "utf8", env: ENV });
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /secret check did not run/);
  assert.equal(w.onOrigin("fix"), "");
});

test("the configured push target is used: pushDefault, or the branch that tracks the open PR's head", () => {
  const bare = (w, name) => { const p = join(w.top, name); execFileSync("git", ["init", "-q", "--bare", p], { env: ENV }); return p; };
  const tip = (p, ref) => execFileSync("git", ["rev-parse", ref], { cwd: p, encoding: "utf8" }).trim();
  const a = world();
  const fork = bare(a, "fork.git");
  a.git("remote", "add", "fork", fork);
  a.git("config", "remote.pushDefault", "fork");
  assert.deepEqual([a.push().remote, tip(fork, "fix")], ["fork", a.head()]);
  const c = world();
  c.git("push", "-q", "origin", "fix:shared");
  c.git("branch", "-q", "--set-upstream-to=origin/shared");
  c.pr({ state: "OPEN", headRefName: "shared", baseRefName: "main" });
  assert.equal(c.push().target, "shared", "the branch tracks the open PR's head");
});

test("push refuses the base branch, a detached HEAD, a missing remote and a PR with another head", () => {
  const up = world();
  up.git("config", "push.default", "upstream");
  up.git("branch", "-q", "--set-upstream-to=origin/main");
  const other = world();
  other.pr({ state: "OPEN", headRefName: "other", baseRefName: "main" });
  const detached = world();
  detached.git("checkout", "-q", "--detach");
  const cases = [[world({ branch: "main" }), /base branch/], [up, /base branch/], [detached, /detached/], [world({ remote: false }), /remote/], [other, /other/]];
  for (const [w, why] of cases) {
    if (!/detached/.test(why.source)) w.git("commit", "-q", "--allow-empty", "-m", "c");
    const refs = () => (existsSync(join(w.top, "origin.git")) ? execFileSync("git", ["for-each-ref"], { cwd: join(w.top, "origin.git"), encoding: "utf8" }) : "");
    const before = refs();
    const r = w.push();
    assert.equal(r.code, 2);
    assert.match(r.error, why);
    assert.equal(refs(), before);
  }
});

test("a rejected or failed push returns the reason and is never forced", () => {
  const w = world();
  w.git("commit", "-q", "--allow-empty", "-m", "theirs");
  w.git("push", "-q", "origin", "fix");
  const theirs = w.head();
  w.git("reset", "-q", "--hard", "main");
  w.git("commit", "-q", "--allow-empty", "-m", "ours");
  w.git("config", "remote.origin.push", "+refs/heads/*:refs/heads/*");
  const r = w.push();
  assert.equal(r.code, 2);
  assert.match(r.error, /rejected/);
  assert.equal(w.onOrigin("fix"), theirs);
  const gone = world();
  gone.git("remote", "set-url", "--push", "origin", "https://user:hunter2@localhost:1/x.git");
  const g = gone.push();
  assert.equal(g.code, 2);
  assert.doesNotMatch(JSON.stringify(g), /hunter2/);
});

test("the default branch is protected whatever the pull request says, and a closed one protects nothing", () => {
  const a = world({ branch: "main" });
  a.pr({ state: "OPEN", baseRefName: "release", headRefName: "main" });
  a.start();
  a.write("seed.txt", "2\n");
  assert.match(a.commit(["seed.txt"]).error, /base branch/);
  assert.match(a.push().error, /base branch/);
  const b = world({ branch: "release" });
  b.pr({ state: "OPEN", baseRefName: "release" });
  assert.match(b.push().error, /base branch/);
  b.pr({ state: "CLOSED", baseRefName: "release" });
  assert.equal(b.push().code, 0);
});

test("the default branch is the one of the remote pushed to", () => {
  const w = world({ branch: "stable" });
  const other = join(w.top, "other.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "stable", other], { env: ENV });
  w.git("push", "-q", other, "main:stable");
  w.git("remote", "add", "other", other);
  w.git("config", "remote.pushDefault", "other");
  assert.match(w.push().error, /base branch/);
  w.start();
  w.write("seed.txt", "2\n");
  assert.match(w.commit(["seed.txt"]).error, /base branch/);
});

test("repository addresses normalise to host, owner and name; anything else proves nothing", () => {
  for (const url of ["https://github.com/Own/Repo.git", "https://user:pw@GitHub.com:443/own/repo/", "git@github.com:own/repo.git", "ssh://git@github.com:22/own/repo.git/", "github.com:/own/repo", "git://github.com/own/repo"]) {
    assert.equal(repoId(url), "github.com/own/repo", url);
  }
  for (const url of ["/srv/git/repo.git", "../repo", "file:///srv/own/repo", "C:\\git\\repo", "https://github.com/repo", "", null]) assert.equal(repoId(url), null, String(url));
});

// A stand-in for ssh that serves <top>/hub/<owner>/<repo>.git, so real addresses need no network.
function hub({ remoteUrl, prUrl, cross = true }) {
  const env = { GIT_SSH_VARIANT: "ssh" };
  const w = world({ branch: "owner/main", env });
  const ssh = join(w.top, "ssh.sh");
  writeFileSync(ssh, `#!/bin/sh\ncd "${w.top}/hub" || exit 1\nfor last; do :; done\neval "$last"\n`);
  chmodSync(ssh, 0o755);
  env.GIT_SSH_COMMAND = ssh;
  for (const r of ["me/repo.git", "own/repo.git"]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(w.top, "hub", r)], { env: ENV });
  for (const r of ["me/repo.git", "own/repo.git"]) w.git("push", "-q", join(w.top, "hub", r), "main:main");
  for (const [k, v] of [["remote", remoteUrl], ["pushRemote", remoteUrl], ["merge", "refs/heads/main"]]) w.git("config", `branch.owner/main.${k}`, v);
  w.git("commit", "-q", "--allow-empty", "-m", "c");
  w.pr({ state: "OPEN", headRefName: "main", baseRefName: "main", url: prUrl, isCrossRepository: cross });
  return { ...w, tip: (r) => execFileSync("git", ["rev-parse", "main"], { cwd: join(w.top, "hub", r), encoding: "utf8" }).trim() };
}

test("a real fork's own main may be pushed; the same repository under another address may not", () => {
  const pr = "https://github.com/Own/Repo/pull/7";
  const fork = hub({ remoteUrl: "git@github.com:me/repo.git", prUrl: pr });
  const r = fork.push();
  assert.deepEqual([r.code, r.target], [0, "main"], JSON.stringify(r));
  assert.equal(fork.tip("me/repo.git"), fork.head());
  for (const w of [hub({ remoteUrl: "git@github.com:own/repo.git", prUrl: pr }), hub({ remoteUrl: "ssh://git@github-alias/own/repo.git", prUrl: pr }),
    hub({ remoteUrl: "git@github.com:me/repo.git", prUrl: pr, cross: false }), hub({ remoteUrl: "git@github.com:me/repo.git", prUrl: undefined })]) {
    const before = [w.tip("own/repo.git"), w.tip("me/repo.git")];
    assert.match(w.push().error ?? "", /base branch/);
    assert.deepEqual([w.tip("own/repo.git"), w.tip("me/repo.git")], before);
  }
});

test("the default branch is read from every push address, not from the fetch address", () => {
  const w = world({ branch: "stable" });
  const other = join(w.top, "other.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "stable", other], { env: ENV });
  w.git("push", "-q", other, "main:stable");
  w.git("remote", "set-url", "--push", "origin", other);
  assert.match(w.push().error, /'stable' is the base branch/);
  const u = world({ branch: "develop" });
  u.git("remote", "set-url", "--add", "--push", "origin", join(u.top, "origin.git"));
  u.git("remote", "set-url", "--add", "--push", "origin", join(u.top, "gone.git"));
  assert.match(u.push().error, /default branch[^]*unknown/, "one silent address makes it unknown");
  assert.equal(u.onOrigin("develop"), "");
});

test("a tag with the branch's name does not hide a base branch", () => {
  const w = world({ branch: "main" });
  w.git("tag", "main");
  assert.match(w.push().error, /base branch/);
});

test("a push sends this branch only, whatever the user's push settings add", () => {
  const w = world();
  w.git("config", "push.followTags", "true");
  w.git("tag", "-a", "v1", "-m", "v1");
  assert.equal(w.push().code, 0);
  assert.doesNotMatch(execFileSync("git", ["for-each-ref"], { cwd: join(w.top, "origin.git"), encoding: "utf8" }), /refs\/tags/);
});

const PRINTED = ["token=walrus1", "ghp_ostrich2", `${"-".repeat(5)}BEGIN PRIVATE KEY-----`, "MIIEgiraffe3", "-----END PRIVATE KEY-----", "see https://bob:badger4@example.com/x end",
  "Password:", "panda5", "! [rejected] zebra6 -> fix (fetch first)", "! [remote rejected] fix -> fix (lion7)", "lint broke"];
const PRINTS = `cat >&2 <<'EOF'\n${PRINTED.join("\n")}\nEOF\ncat <<'EOF'\n${PRINTED.join("\n")}\nEOF\nexit 1`;
const FOREIGN = /walrus1|ostrich2|PRIVATE KEY|giraffe3|badger4|bob|example\.com|Password|panda5|zebra6|lion7|lint broke/;
const originHook = (w, name, body) => {
  const file = join(w.top, "origin.git", "hooks", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};
const saved = (w) => readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), "utf8")).join("\n");
const plain = (w, ...a) => { const r = spawnSync("node", [CLI, ...a], { cwd: w.cwd, encoding: "utf8", env: ENV }); return r.stdout + r.stderr; };

for (const name of ["pre-commit", "commit-msg"]) {
  test(`nothing a ${name} hook prints is shown or saved when the commit fails`, () => {
    const w = world();
    hookFile(w, name, PRINTS);
    w.start();
    w.write("seed.txt", "2\n");
    const r = w.commit(["seed.txt"]);
    assert.equal(r.error, `git commit failed (exit code 1): a hook may have refused it; ${PRINTED.length * 2} lines of output not shown`
      + "; the user can look for the cause in a terminal, for example with `git hook run pre-commit`");
    for (const text of [JSON.stringify(r), plain(w, "leftovers", "docs/plans/x", "--commit"), saved(w)]) assert.doesNotMatch(text, FOREIGN);
  });
}

test("nothing a hook or the remote prints is shown or saved when the push fails", () => {
  const local = world();
  hookFile(local, "pre-push", PRINTS);
  const far = world();
  originHook(far, "pre-receive", PRINTS);
  for (const [w, why] of [[local, "a hook may have refused it, or the remote could not be reached"], [far, "! [remote rejected] fix -> fix (pre-receive hook declined)"]]) {
    const r = w.push();
    assert.equal(r.code, 2);
    assert.ok(r.error.startsWith(`git push failed (exit code 1): ${why}; `), r.error);
    assert.match(r.error, /; \d+ lines of output not shown; the user .* `git push --dry-run origin fix`$/);
    for (const text of [JSON.stringify(r), plain(w, "push-branch", "docs/plans/x"), saved(w)]) assert.doesNotMatch(text, FOREIGN);
  }
});

test("a rejected push shows git's status and reason, whatever the branch is called", () => {
  const w = world({ branch: "add-token" });
  w.git("commit", "-q", "--allow-empty", "-m", "theirs");
  w.git("push", "-q", "origin", "add-token");
  w.git("reset", "-q", "--hard", "main");
  w.git("commit", "-q", "--allow-empty", "-m", "ours");
  assert.match(w.push().error, /^git push failed \(exit code 1\): ! \[rejected\] add-token -> add-token \((fetch first|non-fast-forward)\); /);
});

test("the suggested push names the target when it differs, and is safe to paste into a shell", () => {
  const w = world({ branch: "fix;touch$IFS'x" });
  w.git("config", "remote.origin.push", "refs/heads/*:refs/heads/theirs/*");
  hookFile(w, "pre-push", "exit 1");
  const command = /`(git push .*)`$/.exec(w.push().error)[1];
  const args = execFileSync("sh", ["-c", `git() { printf '%s\\n' "$@"; }; ${command}`], { cwd: w.top, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(args, ["push", "--dry-run", "origin", "fix;touch$IFS'x:refs/heads/theirs/fix;touch$IFS'x"]);
  assert.ok(!existsSync(join(w.top, "x")));
});

test("an address in place of a remote's name is never shown", () => {
  for (const key of ["remote.pushDefault", "branch.fix.pushRemote"]) {
    for (const make of [(w) => `file://bob:badger4@${join(w.top, "origin.git")}`, () => "https://bob:badger4@localhost:1/x.git", () => "-x://bob:badger4@h"]) {
      const w = world();
      const url = make(w);
      w.git("config", key, url);
      const r = w.push();
      assert.doesNotMatch(JSON.stringify(r) + plain(w, "push-branch", "docs/plans/x"), /bob|badger4|:\/\//, url);
      assert.match(r.error ?? r.remote, r.error?.startsWith("git push") ? /`git push --dry-run`$/ : /the configured push address/, url);
    }
  }
  const named = world();
  named.git("config", "remote.https://bob:badger4@h/x.fetch", "+refs/heads/*:refs/remotes/x/*");
  named.git("config", "remote.pushDefault", "https://bob:badger4@h/x");
  assert.doesNotMatch(JSON.stringify(named.push()), /bob|badger4/);
});

test("a remote that looks like an option is refused", () => {
  const w = world();
  w.git("config", "branch.fix.pushRemote", "--receive-pack=/bin/false");
  assert.match(w.push().error, /no usable remote/);
});

// ---------------------------------------------------------------- pr-body

const START = (s) => `<!-- sdlc:update:${s}:start -->`;
const END = (s) => `<!-- sdlc:update:${s}:end -->`;

test("the section is appended, then replaced in place, and every other byte stays", () => {
  const body = "Intro\n\n```md\n## not a heading\n```\n";
  const once = mergeBody({ body, slug: "add-x", section: "one\n" });
  assert.ok(once.startsWith(body));
  assert.ok(once.includes(`${START("add-x")}\n## Update: add-x\n\none\n${END("add-x")}`));
  const edited = `${once}\n\nReviewer text\n\nCloses #12\n`;
  assert.equal(mergeBody({ body: edited, slug: "add-x", section: "one\n" }), edited);
  assert.equal(mergeBody({ body: edited, slug: "add-x", section: "two $& $1\n" }), edited.replace("one", () => "two $& $1"));
});

test("CRLF, empty and prefix-slug descriptions", () => {
  const crlf = mergeBody({ body: "Intro\r\nx  \r\n", slug: "a", section: "one\ntwo\n" });
  assert.ok(crlf.startsWith("Intro\r\nx  \r\n"));
  assert.doesNotMatch(crlf, /[^\r]\n/);
  for (const body of ["", null]) assert.ok(mergeBody({ body, slug: "a", section: "one" }).startsWith(START("a")));
  let both = mergeBody({ body: "I", slug: "add-x-2", section: "long" });
  both = mergeBody({ body: both, slug: "add-x", section: "short" });
  const next = mergeBody({ body: both, slug: "add-x", section: "new" });
  assert.equal(next, both.replace("short", "new"));
  assert.ok(next.includes("long"));
});

test("damaged markers change nothing", () => {
  const [s, e] = [START("a"), END("a")];
  for (const body of [s, e, `${e}\n${s}`, `${s}\n${s}\n${e}`, `${s}\n${e}\n${e}`]) {
    assert.throws(() => mergeBody({ body, slug: "a", section: "x" }), /PR text not updated/);
  }
  assert.throws(() => mergeBody({ body: "", slug: "a", section: `x ${e}` }), /PR text not updated/);
  assert.throws(() => mergeBody({ body: "", slug: "a", section: " \n" }), /PR text not updated/);
});

test("pr-body reads the saved PR and the section, and writes the merged description", () => {
  const w = world();
  const out = join(w.dir, "05-pr.md");
  writeFileSync(join(w.dir, "05-section.md"), "## Update: x\n\n### Summary\ntext\n");
  assert.equal(w.cli("pr-body", "docs/plans/x").code, 2, "no saved PR");
  w.pr({ state: "OPEN", body: "Intro\r\n" });
  const r = w.cli("pr-body", "docs/plans/x");
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.file, out);
  const text = readFileSync(out, "utf8");
  assert.equal(text.match(/## Update: x/g).length, 1, "a heading the writer added is not doubled");
  w.pr({ state: "OPEN", body: START("x") });
  const bad = w.cli("pr-body", "docs/plans/x");
  assert.equal(bad.code, 2);
  assert.match(bad.error, /PR text not updated/);
  assert.equal(readFileSync(out, "utf8"), text);
});
