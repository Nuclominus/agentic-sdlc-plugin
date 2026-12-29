import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { mergeBody } from "../lib/run.mjs";

const CLI = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "plugins", "sdlc", "tools", "run", "cli.mjs");
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** A repository on branch `fix` with a bare `origin` whose default branch is `main`. */
function world({ project = "", files = {}, branch = "fix", remote = true, scope = null } = {}) {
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
    const r = spawnSync("node", [CLI, ...a, "--json"], { cwd, encoding: "utf8", env: ENV });
    return { code: r.status, err: r.stderr, ...(r.stdout ? JSON.parse(r.stdout) : {}) };
  };
  const start = () => cli("leftovers", "docs/plans/x", "--start");
  const commit = (named = [], message = "fix: leftovers\n", sep = "\n") => {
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

test("commits named dirty files and files clean at the first call; the rest stays, with a reason", () => {
  const w = world({ files: { "named.txt": "1\n", "user.txt": "1\n", "staged.txt": "1\n", "note.md": "1\n" } });
  w.write("named.txt", "2\n");
  w.write("user.txt", "2\n");
  w.write("staged.txt", "2\n");
  w.git("add", "staged.txt");
  assert.equal(w.start().code, 0);
  w.write("note.md", "2\n");
  w.write("new-note.md", "n\n");
  w.write("user.txt", "2\nand the writer\n");
  const r = w.commit(["named.txt", "seed.txt", "gone.txt", ""]);
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.committed, ["named.txt", "new-note.md", "note.md"]);
  assert.deepEqual(w.inHead(), r.committed);
  assert.deepEqual(leftPaths(r), ["staged.txt", "user.txt"]);
  for (const e of r.left_uncommitted) assert.match(e.reason, /before this phase/);
  assert.equal(w.git("diff", "--cached", "--name-only").trim(), "staged.txt", "the user's staged file stays staged");
  assert.equal(w.git("log", "-1", "--format=%B").trim(), "fix: leftovers");
  assert.ok(r.lines.some((l) => /^COMMITTED: named\.txt, new-note\.md, note\.md \(total 3\)$/.test(l)));
  assert.ok(r.lines.some((l) => /^LEFT_UNCOMMITTED: staged\.txt, user\.txt \(total 2\): /.test(l)));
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
  const r = w.commit([...names.slice(0, 3), ...names.slice(3).map((n) => `app/${n}`), "root file.txt"]);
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
  const r = w.commit(["x.txt", "a\nb.txt"], "m\n", "\0");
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

test("the base branch is read from the remote when no local record names it, and an unknown one is said", () => {
  const w = world({ branch: "main" });
  w.git("remote", "set-head", "origin", "-d");
  w.start();
  w.write("seed.txt", "2\n");
  assert.match(w.commit(["seed.txt"]).error, /base branch/);
  const lone = world({ remote: false });
  lone.start();
  lone.write("seed.txt", "2\n");
  const r = lone.commit(["seed.txt"]);
  assert.deepEqual([r.code, r.committed], [0, ["seed.txt"]]);
  assert.match(r.warnings.join(), /base branch is unknown/);
  assert.ok(r.lines.some((l) => /^LEFTOVERS_WARNING: .*base branch is unknown/.test(l)));
});

test("a failing hook leaves the index as it was, returns the reason and hides a secret", () => {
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
  const r = w.commit([]);
  assert.equal(r.code, 2);
  assert.match(r.error, /lint broke/);
  assert.doesNotMatch(JSON.stringify(r), /abc123/);
  assert.equal(w.head(), before);
  assert.ok(index.equals(readFileSync(join(w.root, ".git", "index"))));
  assert.deepEqual([r.committed, leftPaths(r)], [[], ["new.txt", "s.txt", "seed.txt"]]);
});

test("an empty commit message fails and commits nothing", () => {
  const w = world();
  w.start();
  w.write("seed.txt", "2\n");
  const r = w.commit([], "\n");
  assert.equal(r.code, 2);
  assert.match(r.error, /message/i);
});

test("a repeated phase keeps the first record and both lists; a new run starts its own", () => {
  const w = world({ files: { "user.txt": "1\n" } });
  w.write("user.txt", "2\n");
  assert.equal(w.start().kept, false);
  w.write("note.md", "written before a crash\n");
  assert.equal(w.start().kept, true);
  assert.deepEqual(w.commit().committed, ["note.md"]);
  w.write("second.md", "2\n");
  w.start();
  const again = w.commit();
  assert.deepEqual([again.committed, leftPaths(again)], [["note.md", "second.md"], ["user.txt"]]);
  assert.deepEqual(w.inHead(), ["second.md"]);
  w.runId("r2");
  w.write("third.md", "3\n");
  assert.equal(w.start().kept, false);
  const fresh = w.commit();
  assert.deepEqual([fresh.committed, leftPaths(fresh)], [[], ["third.md", "user.txt"]]);
});

test("without a first record only named files are committed", () => {
  const w = world();
  w.write("seed.txt", "2\n");
  w.write("other.txt", "2\n");
  const r = w.commit(["seed.txt"]);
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

test("the configured push target is used: pushRemote, pushDefault, push.default=upstream, a fork's URL", () => {
  const bare = (w, name) => { const p = join(w.top, name); execFileSync("git", ["init", "-q", "--bare", p], { env: ENV }); return p; };
  const tip = (p, ref) => execFileSync("git", ["rev-parse", ref], { cwd: p, encoding: "utf8" }).trim();
  const a = world();
  const fork = bare(a, "fork.git");
  a.git("remote", "add", "fork", fork);
  a.git("config", "remote.pushDefault", "fork");
  assert.deepEqual([a.push().remote, tip(fork, "fix")], ["fork", a.head()]);
  const b = world();
  const url = bare(b, "fork.git");
  for (const [k, v] of [["remote", url], ["pushRemote", url], ["merge", "refs/heads/main"]]) b.git("config", `branch.fix.${k}`, v);
  b.pr({ state: "OPEN", headRefName: "main", baseRefName: "main" });
  const r = b.push();
  assert.deepEqual([r.code, r.target], [0, "main"], JSON.stringify(r));
  assert.equal(tip(url, "main"), b.head(), "a fork's own main is not the base branch");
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
