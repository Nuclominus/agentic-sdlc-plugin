// What the documentation phase does with git and with the pull request's text: commit the files the run
// left uncommitted, push the branch, merge one section into the description. It never calls `gh`.
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { TREE_ID, runIdentity } from "./loop.mjs";
import { scopeBaseline } from "./scope.mjs";
import { mainWorktreeRoot, tooOld, unattendedEnv } from "../land/git.mjs";
import { parseYaml } from "../resolve/yaml.mjs";

export const LEFTOVERS_FILE = "_leftovers.json";
const OWN_FILE = "05-own.txt";
const SHOWN = 20;
// `--pathspec-from-file`; documented in docs/INSTALLATION.md.
const MIN_GIT = [2, 25, 0];

// Settings of the user that would change what a call reads or prints; the ones for one command stand at its call.
const PINNED = ["-c", "core.fsmonitor=false", "-c", "color.ui=false"];

// A command that fails before it read its whole input also breaks the pipe; its exit code says why it failed.
const crashed = (r) => Boolean(r.error) && !(r.error.code === "EPIPE" && r.status);

function run(cwd, args, { input, env, timeout } = {}) {
  const r = spawnSync("git", [...PINNED, ...args], { cwd, input, timeout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env });
  return { code: crashed(r) ? -1 : r.status ?? -1, out: r.stdout ?? "", printed: `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) };
}
const list = (out) => out.split("\0").filter(Boolean);
const nul = (paths) => paths.map((p) => `${p}\0`).join("");

// A hook, a remote or git itself can print a credential, and this text reaches reports: none of it is ever shown.
const PUSH_STATUS = /^! \[(rejected|remote rejected|remote failure)\]\s+(\S+) -> (\S+) \((.*)\)$/;
const PUSH_REASONS = new Set(["non-fast-forward", "fetch first", "needs force", "already exists", "stale info", "remote ref updated since checkout",
  "new shallow roots not allowed", "shallow update not allowed", "atomic push failed", "remote failed to report status", "hook declined", "pre-receive hook declined",
  "proc-receive failed to report status", "failed to update ref", "failed to update refs", "transaction failed to start", "unpacker error", "bad pack",
  "missing necessary objects", "branch is currently checked out", "deny updating a hidden ref", "funny refname"]);

function pushStatus(printed, id, branch, target) {
  const [, word, , , reason] = printed.map((l) => PUSH_STATUS.exec(l)).findLast((m) => m?.[2] === id && m[3] === target) ?? [];
  return word && `! [${word}] ${branch} -> ${target} (${PUSH_REASONS.has(reason) ? reason : "reason not shown"})`;
}
function failure(step, r, { cause, status, command } = {}) {
  const unseen = r.printed.length - (status ? 1 : 0);
  return new Error([`git ${step} failed (${r.code < 0 ? "it did not run to its end" : `exit code ${r.code}`})${status || cause ? `: ${status || cause}` : ""}${r.code === 129 ? tooOld(MIN_GIT) : ""}`,
    unseen && `${unseen} line${unseen === 1 ? "" : "s"} of output not shown`,
    command && `the user can look for the cause in a terminal, for example with \`${command}\``].filter(Boolean).join("; "));
}
const quoted = (word) => (/^[\w./:@+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
function must(cwd, args, opts) {
  const r = run(cwd, args, opts);
  if (r.code !== 0) throw failure(args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c"), r);
  return r.out;
}
const line = (cwd, args) => { const r = run(cwd, args); return r.code === 0 ? r.out.replace(/\r?\n$/, "") || null : null; };

function openRepo(cwd) {
  const root = line(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error("not a git working tree");
  return { root, prefix: line(cwd, ["rev-parse", "--show-prefix"]) ?? "" };
}
const onDisk = (path) => { try { lstatSync(path); return true; } catch { return false; } };

// ---------------------------------------------------------------- what is dirty

/** Map of path → { sub, nested, untracked, removed, unmerged, pair }; `pair` is the other side of a staged rename. */
function dirtyFiles(root) {
  const files = new Map();
  const fields = must(root, ["--no-optional-locks", "-c", "status.renames=true", "-c", "diff.renames=true",
    "-c", "status.renameLimit=1000", "-c", "diff.renameLimit=1000",
    "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none", "--find-renames"]).split("\0");
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.startsWith("? ")) {
      const path = f.slice(2);
      files.set(path, { ...files.get(path), untracked: true, nested: path.endsWith("/") });
      continue;
    }
    // 1 XY sub mH mI mW hH hI path | 2 … Xscore path NUL origPath | u …
    const skip = { 1: 8, 2: 9, u: 10 }[f[0]];
    if (!skip || f[1] !== " ") continue;
    const parts = f.split(" ");
    const path = parts.slice(skip).join(" ");
    const sub = parts[2][0] === "S" ? (parts[2][1] === "C" || parts[1][0] !== "." ? "moved" : "inside") : null;
    const entry = { sub, removed: parts[1][0] === "D", unmerged: f[0] === "u" };
    if (f[0] === "2") {
      const from = fields[++i];
      // A copy (`C`) leaves its source as it is; only a rename removes it.
      if (parts[8][0] === "R") {
        entry.pair = from;
        files.set(from, { ...files.get(from), removed: true, pair: path });
      }
    }
    files.set(path, { ...files.get(path), ...entry });
  }
  return files;
}

// The push check reads neither directory, so nothing in them may be committed here.
function neverCommitted(prefix) {
  const dirs = ["docs/plans", ".sdlc", `${prefix}docs/plans`, `${prefix}.sdlc`];
  return (path) => dirs.some((d) => path === d || path.startsWith(`${d}/`));
}

function named(text, { root, prefix, cwd }, dirty) {
  const byName = new Map([...dirty.keys()].map((p) => [p.normalize("NFC"), p]));
  const lookup = (p) => byName.get(p.normalize("NFC"));
  const found = new Set();
  for (const raw of text.includes("\0") ? text.split("\0") : text.split(/\r?\n/)) {
    if (!raw) continue;
    const local = isAbsolute(raw) ? relative(raw.startsWith(`${root}/`) ? root : cwd, raw) : raw;
    const inProject = posix.normalize(isAbsolute(raw) && raw.startsWith(`${root}/`) ? local : prefix + local);
    const inRoot = posix.normalize(local);
    // The project's own file wins: a clean one must not make the root's file of the same name the run's.
    const hit = lookup(inProject) ?? (onDisk(join(root, inProject)) ? null : lookup(inRoot));
    if (hit) found.add(hit);
  }
  return found;
}

// ---------------------------------------------------------------- the record of the first call

const recordFile = (runDir) => join(runDir, ".checkpoint", LEFTOVERS_FILE);
function readRecord(runDir) {
  const id = runIdentity(join(runDir, ".checkpoint"));
  try {
    const doc = JSON.parse(readFileSync(recordFile(runDir), "utf8"));
    if ((doc.run ?? null) === id && Array.isArray(doc.dirty)) return doc;
  } catch { /* no record of this run */ }
  return null;
}
function writeRecord(runDir, doc) {
  mkdirSync(join(runDir, ".checkpoint"), { recursive: true });
  writeFileSync(`${recordFile(runDir)}.tmp`, JSON.stringify(doc, null, 2) + "\n");
  renameSync(`${recordFile(runDir)}.tmp`, recordFile(runDir));
}

/** The state before the writer's first edit. A repeated phase of the same run keeps the first record. */
export function startLeftovers({ runDir, cwd = process.cwd() }) {
  const id = runIdentity(join(runDir, ".checkpoint"));
  const saved = readRecord(runDir);
  if (id !== null && saved) return { kept: true, dirty: saved.dirty.length };
  const { root, prefix } = openRepo(cwd);
  const skip = neverCommitted(prefix);
  const dirty = [...dirtyFiles(root).keys()].filter((p) => !skip(p));
  writeRecord(runDir, { run: id, dirty, committed: [], mixed: [] });
  rmSync(join(runDir, OWN_FILE), { force: true });
  return { kept: false, dirty: dirty.length };
}

// ---------------------------------------------------------------- the base branch

function readPr(runDir) {
  try {
    const pr = JSON.parse(readFileSync(join(runDir, "05-pr.json"), "utf8"));
    return pr && typeof pr === "object" ? pr : null;
  } catch { return null; }
}

const USUAL_BASES = /^(main|master|develop|trunk)$/i;

/** Every address a push to `remote` writes to. */
const pushUrls = (root, remote) => (line(root, ["remote", "get-url", "--push", "--all", remote]) ?? remote).split(/\r?\n/);

/** Default branches of where a push goes. `known` only when every address answers; the local record can be stale. */
function defaultBranches(root, remote) {
  const prefix = `refs/remotes/${remote}/`;
  const local = line(root, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
  const asked = pushAddresses(root, remote).map((address) => {
    const r = lsRemote(root, remote, address, ["--symref"], ["HEAD"]);
    return r?.code === 0 ? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.out)?.[1] ?? null : null;
  });
  return { names: [local?.startsWith(prefix) ? local.slice(prefix.length) : null, ...asked].filter(Boolean), known: asked.length > 0 && asked.every(Boolean) };
}

/** `host/owner/name` in lower case, or null for an address that proves nothing, such as a local path. */
export function repoId(url) {
  const text = String(url ?? "").trim();
  const m = /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^:/]+)(?::\d+)?\/(.+)$/i.exec(text) ??
    (text.includes("://") ? null : /^(?:[^@/\\]+@)?([^:/\\]{2,}):(.+)$/.exec(text));
  const path = m?.[2].replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return path && /^[^/\s]+(\/[^/\s]+)+$/.test(path) ? `${m[1]}/${path}`.toLowerCase() : null;
}

// Another host can be an alias of the same one, so only a different owner/name proves a different repository.
function onAFork(root, remote, target, pr) {
  if (pr?.state !== "OPEN" || pr.isCrossRepository !== true || pr.headRefName !== target) return false;
  const base = repoId(String(pr.url ?? "").replace(/\/pull\/\d+.*$/, ""));
  const urls = pushUrls(root, remote).map(repoId);
  const name = (id) => id.slice(id.indexOf("/") + 1);
  return Boolean(base) && urls.every((id) => id && name(id) !== name(base));
}

function configuredBase(cwd) {
  const unknown = () => new Error(".sdlc/sdlc.local.yaml could not be read, so its base_branch is unknown");
  // The file is often git-ignored, and then a linked worktree has no copy of it.
  for (const dir of [cwd, join(mainWorktreeRoot(cwd), openRepo(cwd).prefix)]) {
    let text;
    try { text = readFileSync(join(dir, ".sdlc", "sdlc.local.yaml"), "utf8"); } catch (e) {
      if (e.code === "ENOENT") continue;
      throw unknown();
    }
    let base;
    try { base = parseYaml(text)?.base_branch ?? null; } catch { throw unknown(); }
    if (base !== null && (typeof base !== "string" || !base.trim())) throw new Error("base_branch in .sdlc/sdlc.local.yaml is not a branch name");
    return base;
  }
  return null;
}

/** Throws when the branch or its push target is a base branch; returns the warnings when that cannot be told. */
function guardBase(root, { branch, remote, target }, pr, cwd) {
  if (remote && onAFork(root, remote, target, pr)) return [];
  const defaults = remote ? defaultBranches(root, remote) : { names: [], known: false };
  const protectedNames = new Set([configuredBase(cwd), ...defaults.names, ...(pr?.state === "OPEN" && pr.baseRefName ? [pr.baseRefName] : [])]);
  const hit = [branch, target].find((name) => protectedNames.has(name));
  if (hit) throw new Error(`'${hit}' is the base branch, and this run may not commit or push to it`);
  const usual = [branch, target].find((name) => USUAL_BASES.test(name));
  if (usual) throw new Error(defaults.known ? `'${usual}' is a usual name for a base branch, and this run may not commit or push to it` : `the default branch of the remote is unknown, and '${usual}' may be it`);
  if (defaults.known) return [];
  return [`the default branch of the remote is unknown, so '${target}' was not checked against it`];
}

// Not `--short`: it prints `heads/x` when a tag is also named x.
const currentBranch = (root) => line(root, ["symbolic-ref", "--quiet", "HEAD"])?.replace(/^refs\/heads\//, "") ?? null;

function unfinished(root) {
  const at = (name) => existsSync(resolve(root, line(root, ["rev-parse", "--git-path", name]) ?? name));
  if (at("MERGE_HEAD")) return "a merge";
  if (at("CHERRY_PICK_HEAD")) return "a cherry-pick";
  if (at("REVERT_HEAD")) return "a revert";
  return at("rebase-merge") || at("rebase-apply") ? "a rebase" : null;
}

// ---------------------------------------------------------------- the commit

const COMMITTED_BY_RULE = "docs/plans and .sdlc are never committed";
const show = (path) => (/[\x00-\x1f\x7f",]/.test(path) ? JSON.stringify(path) : path);
const all = (paths, shown = paths.length) => `${paths.slice(0, shown).map(show).join(", ")} (total ${paths.length})`;

function linesOf({ committed, left_uncommitted, mixed, warnings }) {
  const reasons = new Map();
  for (const { path, reason } of left_uncommitted) reasons.set(reason, [...reasons.get(reason) ?? [], path]);
  return [
    ...(committed.length ? [`COMMITTED: ${all(committed)}`] : []),
    ...[...reasons].map(([reason, paths]) => `LEFT_UNCOMMITTED: ${all(paths, SHOWN)}: ${reason}`),
    ...(mixed.length ? [`MIXED_FILES: ${all(mixed)}: committed, but may also hold changes from before the run`] : []),
    ...warnings.map((w) => `LEFTOVERS_WARNING: ${w}`),
  ];
}

const NAMES = ["-z", "--name-only", "--no-renames", "--ignore-submodules=none"];

/** The paths whose entry in the prepared index is not what git computes from the disk without any cached file times. */
function staleEntries(root, paths, env, file) {
  const fresh = { GIT_INDEX_FILE: file };
  must(root, ["read-tree", "--no-recurse-submodules", "HEAD"], { env: fresh });
  must(root, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { env: fresh, input: nul(paths) });
  const entries = (from) => new Map(list(must(root, ["ls-files", "-s", "-z"], { env: from })).map((e) => [e.slice(e.indexOf("\t") + 1), e]));
  const [prepared, computed] = [entries(env), entries(fresh)];
  return paths.filter((p) => prepared.get(p) !== computed.get(p));
}

// The commit is built in a copy of the index, so a failure leaves the real one untouched and other staged files stay out.
function commitPaths(root, paths, files, messageFile) {
  const tmp = mkdtempSync(join(tmpdir(), "sdlc-commit-"));
  let unchanged;
  try {
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    const real = resolve(root, must(root, ["rev-parse", "--git-path", "index"]).replace(/\r?\n$/, ""));
    if (existsSync(real)) {
      copyFileSync(real, env.GIT_INDEX_FILE);
      // Without the index's own time git takes a same-size edit from that second for unchanged.
      const { atime, mtime } = statSync(real);
      utimesSync(env.GIT_INDEX_FILE, atime, mtime);
    }
    must(root, ["read-tree", "--no-recurse-submodules", "--reset", "HEAD"], { env });
    // Staged as removed yet on disk and not listed as untracked: `git rm --cached` of a file that is now ignored.
    const untrack = paths.filter((p) => files.get(p).removed && !files.get(p).untracked);
    const rest = paths.filter((p) => !untrack.includes(p));
    if (untrack.length) must(root, ["update-index", "--force-remove", "-z", "--stdin"], { env, input: nul(untrack) });
    if (rest.length) must(root, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { env, input: nul(rest) });
    const changed = list(must(root, ["diff-index", "--cached", "-r", ...NAMES, "HEAD"], { env }));
    const extra = changed.filter((p) => !paths.includes(p));
    if (extra.length) throw new Error(`the commit would also change files that were not selected: ${all(extra, SHOWN)}`);
    unchanged = paths.filter((p) => !changed.includes(p));
    const lost = unchanged.length ? staleEntries(root, unchanged, env, join(tmp, "check")) : [];
    if (lost.length) throw new Error(`the commit would miss selected files: ${all(lost, SHOWN)}`);
    if (!changed.length) return { committed: [], unchanged };
    const r = run(root, ["commit", "-q", "--cleanup=whitespace", "-F", messageFile], { env });
    if (r.code !== 0) throw failure("commit", r, { cause: "a hook may have refused it", command: "git hook run pre-commit" });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const committed = list(must(root, ["diff-tree", "-r", "--no-commit-id", ...NAMES, "HEAD"]));
  const refresh = run(root, ["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(committed.map((p) => `:(top,literal)${p}`)) });
  return {
    committed, unchanged,
    warning: refresh.code === 0 ? null : `the commit was made, but git could not refresh the index (${failure("reset", refresh).message}), so the committed files may show as changed`,
  };
}

function dirtyBeforeRun(runDir, root) {
  const { start_tree, start_head } = scopeBaseline(join(runDir, ".checkpoint"));
  if (![start_tree, start_head].every((id) => typeof id === "string" && TREE_ID.test(id))) return new Set();
  const r = run(root, ["diff", ...NAMES, "--end-of-options", start_head, start_tree]);
  return new Set(r.code === 0 ? list(r.out) : []);
}

/**
 * Commits the paths the phase reports name (05-paths.txt) and those the writer lists as its own (05-own.txt) that
 * were clean at the first call, and says why each other dirty file stayed. `committed` and `mixed` add up over every call of the run.
 */
export function commitLeftovers({ runDir, cwd = process.cwd() }) {
  const repo = { ...openRepo(cwd), cwd };
  const { root } = repo;
  const read = (name) => {
    try { return readFileSync(join(runDir, name), "utf8"); } catch { throw new Error(`${name} is missing in the run directory`); }
  };
  const record = readRecord(runDir);
  const first = record && new Set(record.dirty);
  const skip = neverCommitted(repo.prefix);
  const warnings = [];
  const files = dirtyFiles(root);
  const reported = named(read("05-paths.txt"), repo, files);
  const own = named(existsSync(join(runDir, OWN_FILE)) ? read(OWN_FILE) : "", repo, files);
  const wanted = new Set([...reported, ...own]);

  const reasonFor = (path, entry) => {
    if (skip(path)) return COMMITTED_BY_RULE;
    if (entry.unmerged) return "it has an unresolved merge conflict";
    if (entry.nested) return "it is a separate git repository";
    if (entry.sub === "inside") return "it is a submodule with uncommitted work inside";
    if (reported.has(path)) return null;
    if (!own.has(path)) return "no phase report and no note of this phase names it";
    if (entry.sub) return "it is a submodule and no phase report names it";
    if (!first) return "no phase report names it, and the state before this phase was not recorded";
    return first.has(path) ? "it already had uncommitted changes before this phase, and no phase report names it" : null;
  };
  let unchanged = [];
  const chosen = new Set([...files].filter(([path, entry]) => reasonFor(path, entry) === null).map(([path]) => path));
  for (const path of [...chosen]) {
    const { pair } = files.get(path);
    if (pair && !skip(pair) && !files.get(pair).unmerged) chosen.add(pair);
  }

  const finish = (added, failed = false) => {
    const before = added.length ? dirtyBeforeRun(runDir, root) : new Set();
    const union = (a, b) => [...new Set([...a ?? [], ...b])].sort();
    const committed = union(record?.committed, added);
    const mixed = union(record?.mixed, added.filter((p) => before.has(p)));
    if (added.length) writeRecord(runDir, { run: runIdentity(join(runDir, ".checkpoint")), dirty: [...files.keys()].filter((p) => !chosen.has(p) && !skip(p)), ...record, committed, mixed });
    const left_uncommitted = [...added.length ? dirtyFiles(root) : files]
      .filter(([path]) => !skip(path) || wanted.has(path))
      .map(([path, entry]) => ({
        path,
        reason: unchanged.includes(path) ? "no change to commit, for example only line endings"
          : chosen.has(path) ? (failed ? "the commit was not made" : "it still differs from the last commit")
            : reasonFor(path, entry) ?? "it changed during the commit",
      }));
    const result = { committed, left_uncommitted, mixed, warnings };
    return { ...result, lines: linesOf(result) };
  };

  try {
    if (!chosen.size) return finish([]);
    const branch = currentBranch(root);
    if (!branch) throw new Error("HEAD is detached, so there is no branch to commit to");
    const doing = unfinished(root);
    if (doing) throw new Error(`${doing} is in progress`);
    const pr = readPr(runDir);
    let to;
    try { to = pushTarget(root, branch, pr); } catch { to = { remote: null, target: branch }; }
    warnings.push(...guardBase(root, { branch, ...to }, pr, cwd));
    if (!read("05-message.txt").trim()) throw new Error("the commit message in 05-message.txt is empty");
    const made = commitPaths(root, [...chosen], files, join(runDir, "05-message.txt"));
    unchanged = made.unchanged;
    if (made.warning) warnings.push(made.warning);
    return finish(made.committed);
  } catch (e) {
    e.result = finish([], true);
    throw e;
  }
}

// ---------------------------------------------------------------- the push

const ADDRESS = "the configured push address";

function pushTarget(root, branch, pr) {
  const cfg = (key) => line(root, ["config", "--get", key]);
  const tracked = cfg(`branch.${branch}.remote`);
  const upstream = tracked && tracked !== "." ? tracked : null;
  const own = cfg(`branch.${branch}.pushRemote`);
  const remote = own ?? cfg("remote.pushDefault") ?? upstream ?? "origin";
  const known = (line(root, ["remote"]) ?? "").split(/\r?\n/).includes(remote);
  const name = /[:@]/.test(remote) || (!known && /[/\\]/.test(remote)) ? null : remote;
  if (!known && (remote.startsWith("-") || !/[:/\\]/.test(remote))) throw new Error(`no usable remote: ${name ? `'${name}' is not configured` : `${ADDRESS} cannot be used`}`);
  const refspec = known ? line(root, ["for-each-ref", "--format=%(push:remoteref)", `refs/heads/${branch}`]) : null;
  const to = (ref) => ({ remote, name, ref, target: ref.replace(/^refs\/heads\//, "") });
  if (refspec) return to(refspec);
  const merge = remote === upstream ? cfg(`branch.${branch}.merge`)?.replace(/^refs\/heads\//, "") : null;
  // A branch made with `git checkout -b x origin/main` tracks its start point: that is no push target.
  const follows = merge && (own || ["upstream", "tracking"].includes(cfg("push.default")) || (pr?.state === "OPEN" && pr.headRefName === merge));
  return to(`refs/heads/${follows ? merge : branch}`);
}

const SECRET_GUARD = fileURLToPath(new URL("../../hooks/pre-commit-guard.sh", import.meta.url));

/** The addresses `git push <remote>` writes to, after the user's rewrite rules; none when git's choice cannot be told. */
function pushAddresses(root, remote) {
  const named = run(root, ["remote", "get-url", "--push", "--all", "--", remote]);
  if (named.code === 0) return named.out.split(/\r?\n/).filter(Boolean);
  // `remote get-url` refuses a bare address, and `ls-remote --get-url` ignores pushInsteadOf.
  const rules = list(run(root, ["config", "-z", "--get-regexp", "^url\\..*\\.pushinsteadof$"]).out)
    .map((entry) => { const at = entry.indexOf("\n"); return { base: entry.slice("url.".length, at - ".pushinsteadof".length), prefix: entry.slice(at + 1) }; })
    .filter(({ prefix }) => remote.startsWith(prefix));
  if (!rules.length) return [line(root, ["ls-remote", "--get-url", "--", remote])];
  const best = rules.reduce((a, b) => (b.prefix.length > a.prefix.length ? b : a));
  if (rules.some((r) => r.prefix === best.prefix && r.base !== best.base)) return [];
  return [best.base + remote.slice(best.prefix.length)];
}

const ASKED = "sdlc-push-target";

/** `git ls-remote` of exactly `address` with the settings of `remote`, or null when git would ask another one. */
function lsRemote(root, remote, address, flags = [], refs = []) {
  if (!address) return null;
  const settings = ["uploadpack", "proxy", "proxyAuthMethod"].flatMap((key) => {
    const value = line(root, ["config", "--get", `remote.${remote}.${key}`]);
    return value === null ? [] : ["-c", `remote.${ASKED}.${key}=${value}`];
  });
  const as = ["-c", `remote.${ASKED}.url=${address}`, ...settings];
  // git would rewrite the address once more; without a way to ask exactly this one, nothing is asked.
  const exact = [as, [...as, "-c", `url.${address}.insteadOf=${address}`]].find((c) => line(root, [...c, "ls-remote", "--get-url", ASKED]) === address);
  return exact ? run(root, [...exact, "ls-remote", ...flags, ASKED, ...refs], { env: unattendedEnv(root), timeout: 20000 }) : null;
}

/** The commits of this clone that the repository at `address` says it has, or null when it could not be asked. */
function askTarget(root, remote, address) {
  const r = lsRemote(root, remote, address);
  if (!r) return null;
  const rows = r.out.split("\n").filter(Boolean).map((l) => /^([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(l)?.[1]);
  if (r.code !== 0 || !rows.every(Boolean)) return null;
  const ids = [...new Set(rows)];
  const local = run(root, ["--no-replace-objects", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
    { input: ids.map((id) => `${id}^{commit}\n`).join(""), env: { ...unattendedEnv(root), GIT_NO_LAZY_FETCH: "1" } });
  const known = [...new Set([...local.out.matchAll(/^([0-9a-f]+) commit$/gm)].map((m) => m[1]))].sort();
  return { known, unseen: / missing$/m.test(local.out) };
}

/** Throws unless the plugin's secret guard passed every commit this push would publish at any of its addresses. */
function checkSecrets(root, { id, remote, name }) {
  if (line(root, ["config", "--get", `remote.${remote}.vcs`])) throw new Error(`the push target (${name ? `'${name}'` : ADDRESS}) uses a remote helper (its \`vcs\` setting), so it cannot be checked which commits it has, and nothing was pushed`);
  const addresses = pushAddresses(root, remote);
  if (!addresses.length) throw new Error("two `pushInsteadOf` rules fit the push address equally well, so it is unknown where git would push, and nothing was pushed");
  const asked = addresses.map((address) => askTarget(root, remote, address));
  if (asked.includes(null)) {
    throw new Error(`the push target (${name ? `'${name}'` : ADDRESS}) could not be asked which commits it already has, so nothing was pushed; the user can look for the cause in a terminal, for example with \`${["git push --dry-run", ...(name ? [quoted(name)] : [])].join(" ")}\``);
  }
  for (const [known, { unseen }] of new Map(asked.map((a) => [a.known.join("\n"), a]))) runGuard(root, id, known, unseen);
}

function runGuard(root, id, known, unseen) {
  const r = spawnSync("bash", [SECRET_GUARD, "--push", id],
    { cwd: root, encoding: "utf8", input: known, maxBuffer: 64 * 1024 * 1024 });
  if (!r.error && r.status === 0 && r.stdout === "clean") return;
  const paths = !crashed(r) && r.status === 2 ? [...new Set(list(r.stdout))].sort() : [];
  if (paths.length) throw new Error(`likely secret in the commits to push, so nothing was pushed: ${all(paths, SHOWN)}; a file that a later commit removed counts too${unseen ? "; the target has commits this clone does not have, so if these files are not new, a `git fetch` from it can clear them" : ""}`);
  throw new Error(`the secret check did not run (${crashed(r) || r.status === null ? "it could not start or was stopped" : `exit code ${r.status}`}), so nothing was pushed`);
}

/** Pushes the current branch to its push target, never with force, never to a base branch and never unscanned. */
export function pushBranch({ runDir, cwd = process.cwd() }) {
  const { root } = openRepo(cwd);
  const branch = currentBranch(root);
  if (!branch) throw new Error("HEAD is detached, so there is no branch to push");
  const pr = readPr(runDir);
  const { remote, name, ref, target } = pushTarget(root, branch, pr);
  const warnings = guardBase(root, { branch, remote, target }, pr, cwd);
  if (pr?.state === "OPEN" && pr.headRefName && pr.headRefName !== target) {
    throw new Error(`the open pull request is for '${pr.headRefName}', but this branch pushes to '${target}'`);
  }
  const cfg = (...a) => line(root, ["config", "--get", ...a]);
  const subs = cfg("push.recurseSubmodules") ?? (cfg("--type=bool", "submodule.recurse") === "true" ? "on-demand" : "no");
  // Scanned and pushed by id: a commit made in between must not go out unscanned.
  const id = line(root, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]);
  if (!id) throw new Error(`'${branch}' has no commit to push`);
  checkSecrets(root, { id, remote, name });
  const r = run(root, ["-c", "color.push=false", "push", "--no-follow-tags", `--recurse-submodules=${["check", "on-demand"].includes(subs) ? "check" : "no"}`, "--", remote, `${id}:${ref}`], { env: unattendedEnv(root) });
  if (r.code !== 0) {
    throw failure("push", r, {
      cause: "a hook may have refused it, or the remote could not be reached", status: pushStatus(r.printed, id, branch, target),
      command: ["git push --dry-run", ...(name ? [name, target === branch ? branch : `${branch}:${ref}`].map(quoted) : [])].join(" "),
    });
  }
  return { remote: name ?? ADDRESS, branch, target, warnings };
}

// ---------------------------------------------------------------- the pull request's text

const count = (text, part) => text.split(part).length - 1;

/** `body` with this run's section between its two markers. Every other byte stays as it was. */
export function mergeBody({ body, slug, section }) {
  const refuse = (reason) => { throw new Error(`PR text not updated: ${reason}`); };
  const text = body ?? "";
  const start = `<!-- sdlc:update:${slug}:start -->`;
  const end = `<!-- sdlc:update:${slug}:end -->`;
  const heading = `## Update: ${slug}`;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let own = section.replace(/\r\n/g, "\n").trim();
  if (own === heading || own.startsWith(`${heading}\n`)) own = own.slice(heading.length).trim();
  if (!own) refuse("the new section is empty");
  if (own.includes(start) || own.includes(end)) refuse("the new section holds this run's marker comments");
  const block = [start, heading, "", ...own.split("\n"), end].join(eol);
  const [starts, ends] = [count(text, start), count(text, end)];
  if (!starts && !ends) {
    if (!text) return block;
    return text + (text.endsWith(eol + eol) ? "" : text.endsWith("\n") ? eol : eol + eol) + block;
  }
  const [from, to] = [text.indexOf(start), text.indexOf(end)];
  if (starts !== 1 || ends !== 1 || to < from) refuse("this run's marker comments in the description are missing, repeated or out of order");
  return text.slice(0, from) + block + text.slice(to + end.length);
}

/** 05-pr.json (the lookup) + 05-section.md → 05-pr.md, the whole new description. */
export function writePrBody({ runDir }) {
  const pr = readPr(runDir);
  if (!pr || !(pr.body === null || typeof pr.body === "string")) throw new Error("PR text not updated: 05-pr.json holds no pull request body");
  let section;
  try { section = readFileSync(join(runDir, "05-section.md"), "utf8"); } catch { throw new Error("PR text not updated: 05-section.md is missing"); }
  const merged = mergeBody({ body: pr.body, slug: posix.basename(runDir.replaceAll("\\", "/")), section });
  const file = join(runDir, "05-pr.md");
  writeFileSync(file, merged);
  return { file, changed: merged !== (pr.body ?? "") };
}
