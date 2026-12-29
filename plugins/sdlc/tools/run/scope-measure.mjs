// What a run changed, read from git for scope.mjs, and why a change that looks small was not fully measured.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { TREE_ID, snapshotTree } from "./loop.mjs";

const DIFF = ["diff", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
// Every option a user's git configuration could change is set here, and git quotes odd names onto one line.
const PATCH = ["diff", "--patch", "--text", "--unified=0", "--inter-hunk-context=0", "--no-renames", "--no-ext-diff", "--no-textconv",
  "--no-color", "--no-color-moved", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=none"];
const GITLINK = "160000";
const isId = (v) => typeof v === "string" && TREE_ID.test(v);

const git = (cwd, args, { input, encoding = "utf8" } = {}) => execFileSync("git", args,
  { cwd, encoding, input, stdio: [input == null ? "ignore" : "pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
const list = (out) => out.split("\0").filter(Boolean);

// snapshotTree covers only the directory it is given, so every query runs from the top of the repository.
function openRepo(cwd) {
  const line = (flag) => git(cwd, ["rev-parse", flag]).replace(/\r?\n$/, "");
  const root = line("--show-toplevel");
  if (!root) throw new Error("no working tree");
  const project = line("--show-prefix");
  const pathspec = ["--", ".", ":(exclude)docs/plans", ":(exclude).sdlc"];
  if (project) pathspec.push(`:(exclude,literal)${project}docs/plans`);
  return { root, pathspec };
}

function headCommit(root) {
  try { return git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).trim() || null; } catch { return null; }
}

/** The tree and commit a run starts from, or null when git cannot give the tree. */
export function takeBaseline(cwd) {
  try {
    const { root } = openRepo(cwd);
    const tree = snapshotTree(root);
    return tree && { tree, head: headCommit(root) };
  } catch { return null; }
}

function parseNumstat(out) {
  return list(out).map((record) => {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!m) throw new Error("unreadable numstat record");
    const binary = m[1] === "-" || m[2] === "-";
    return { path: m[3], added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary };
  });
}

function parseRaw(out) {
  const fields = out.split("\0");
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(fields[i]);
    if (!m) throw new Error("unreadable raw diff record");
    entries.push({ modes: [m[1], m[2]], oids: [m[3], m[4]], status: m[5], path: fields[i + 1] });
  }
  return entries;
}

const numstat = ({ root, pathspec }, revs) => parseNumstat(git(root, [...DIFF, "--numstat", ...revs, ...pathspec]));
const rawDiff = ({ root, pathspec }, revs, config = []) => parseRaw(git(root, [...config, ...DIFF, "--raw", ...revs, ...pathspec]));
const between = (from, to) => ["--end-of-options", from, to];

/** The change on disk since `tree`: `{ files, change }`, or `{ files: null, why }` when it cannot be read. */
export function measureChange(tree, cwd) {
  // _scope.json is an editable file, so only a tree id may reach git as a revision.
  if (!isId(tree)) return { files: null, why: "no scope baseline for this run" };
  try {
    const repo = openRepo(cwd);
    const after = snapshotTree(repo.root);
    if (after) return { files: numstat(repo, between(tree, after)), change: { repo, before: tree, after } };
  } catch { /* reported below */ }
  return { files: null, why: "git could not compare the baseline with the working tree" };
}

const onDisk = (path) => { try { lstatSync(path); return true; } catch { return false; } };

// A tracked file git is told to skip: a lowercase tag is assume-unchanged, `S` is skip-worktree.
function hiddenFile(root) {
  for (const entry of list(git(root, ["ls-files", "-v", "-z", "--recurse-submodules"]))) {
    const path = entry.slice(2);
    if (/[a-z]/.test(entry[0]) || (entry[0] === "S" && onDisk(join(root, path)))) return path;
  }
  return null;
}

function submoduleProblem(root, after) {
  for (const entry of list(git(root, ["ls-tree", "-r", "-z", "--end-of-options", after]))) {
    if (!entry.startsWith(GITLINK)) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    const dir = join(root, path);
    if (!onDisk(dir)) continue;
    if (existsSync(join(dir, ".git"))) {
      // The inner submodule's settings can hide work in a deeper one.
      if (onDisk(join(dir, ".gitmodules"))) return `submodule has submodules of its own: ${path}`;
    } else if (readdirSync(dir).length) return `submodule without a checkout holds files: ${path}`;
  }
  return null;
}

function filteredPath(root, paths) {
  const fields = git(root, ["check-attr", "-z", "--stdin", "filter"], { input: paths.join("\0") + "\0" }).split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (!["unspecified", "unset"].includes(fields[i + 2])) return fields[i];
  }
  return null;
}

function pathWithNul(root, entries) {
  const pathOf = new Map();
  for (const { oids, path } of entries) for (const oid of oids) if (!/^0+$/.test(oid)) pathOf.set(oid, path);
  if (!pathOf.size) return null;
  const out = git(root, ["cat-file", "--batch"], { input: Buffer.from([...pathOf.keys()].join("\n") + "\n"), encoding: "buffer" });
  let at = 0;
  for (const [oid, path] of pathOf) {
    const eol = out.indexOf(10, at);
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(out.toString("latin1", at, eol));
    if (!m || m[1] !== oid) throw new Error("unreadable blob");
    const end = eol + 1 + Number(m[2]);
    if (out.subarray(eol + 1, end).includes(0)) return path;
    at = end + 1;
  }
  return null;
}

// Work on disk that the snapshot does not hold.
function unseenOnDisk(repo, after) {
  const { root, pathspec } = repo;
  const untracked = list(git(root, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec]));
  const nested = untracked.find((path) => path.endsWith("/"));
  if (nested) return `nested repository is not measured: ${nested}`;
  const inTree = new Set(list(git(root, ["ls-tree", "-r", "-z", "--name-only", "--end-of-options", after])));
  const skipped = untracked.find((path) => !inTree.has(path));
  if (skipped) return `untracked file is too large to measure: ${skipped}`;

  // The real index does not know untracked files, so the ones the snapshot holds read as deleted here.
  const known = new Set(untracked);
  const missed = rawDiff(repo, ["--end-of-options", after], ["-c", "status.showUntrackedFiles=normal", "-c", "diff.autoRefreshIndex=true"])
    .find((e) => !(e.status === "D" && known.has(e.path)));
  if (missed) return `${missed.modes.includes(GITLINK) ? "submodule has uncommitted work" : "file differs from its snapshot"}: ${missed.path}`;
  const problem = submoduleProblem(root, after);
  if (problem) return problem;
  const hidden = hiddenFile(root);
  return hidden && `git is told to skip a tracked file: ${hidden}`;
}

// Content the line counts do not show.
function uncountable(root, entries) {
  const link = entries.find((e) => e.modes.includes(GITLINK));
  if (link) return `submodule changed: ${link.path}`;
  const unmerged = entries.find((e) => e.status === "U");
  if (unmerged) return `unmerged file: ${unmerged.path}`;
  if (!entries.length) return null;
  const filtered = filteredPath(root, entries.map((e) => e.path));
  if (filtered) return `a git filter replaces the content of ${filtered}`;
  const nul = pathWithNul(root, entries);
  return nul && `binary content counted as text: ${nul}`;
}

// What this run put in HEAD or the index. Work from before the start is there too, but equals the baseline.
function publishable(repo, before, startHead, revs) {
  const touched = new Set(rawDiff(repo, revs(startHead)).map((e) => e.path));
  const ours = (entry) => touched.has(entry.path);
  if (!touched.size) return { files: [], entries: [], ours };
  return { files: numstat(repo, revs(before)).filter(ours), entries: rawDiff(repo, revs(before)).filter(ours), ours };
}

/** Each version of the change a push could publish: on disk, committed, staged. Throws when one cannot be read. */
export function readVersions({ repo, before, after }, { files, startHead }) {
  const { root } = repo;
  const disk = (rev) => between(rev, after);
  const committed = (rev) => between(rev, "HEAD");
  const staged = (rev) => ["--cached", "--end-of-options", rev];
  const versions = [{ side: "on disk", revs: disk, files, entries: rawDiff(repo, disk(before)), ours: () => true }];
  const head = headCommit(root);
  if (head === null && startHead !== null) throw new Error("HEAD no longer resolves to a commit");
  const base = head === null ? git(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).trim() : startHead;
  if (!isId(base)) throw new Error("the commit at the start of the run is not recorded");
  if (head !== null) versions.push({ side: "committed", revs: committed, ...publishable(repo, before, base, committed) });
  versions.push({ side: "staged", revs: staged, ...publishable(repo, before, base, staged) });
  return versions;
}

// One entry per path, holding its largest version.
function largest(...versions) {
  const size = (f) => f.added + f.deleted;
  const byPath = new Map();
  for (const f of versions.flat()) {
    const seen = byPath.get(f.path);
    const bigger = !seen || size(f) > size(seen) ? f : seen;
    byPath.set(f.path, { ...bigger, binary: f.binary || Boolean(seen?.binary) });
  }
  return [...byPath.values()];
}

/** Why a change that looks small may be more than that, or null. `judge` gives the verdict on a list of files. */
export function blindSpot({ repo, after }, versions, judge) {
  const unseen = unseenOnDisk(repo, after);
  if (unseen) return unseen;
  let all = [];
  for (const { side, files, entries } of versions) {
    const problem = uncountable(repo.root, entries);
    if (problem) return `${side} work: ${problem}`;
    all = largest(all, files);
    const { verdict, reason, sensitive_files } = judge(all);
    if (verdict !== "within") return `${side} work counted: ${sensitive_files.length ? `sensitive path ${sensitive_files[0]}` : reason}`;
  }
  return null;
}

// The added lines of a patch that match, as [path, line]. Hunk counts, not prefixes, tell content from headers.
function addedMatches(patch, paths, pattern) {
  const found = [];
  let file = -1;
  let line = 0;
  let removed = 0;
  let added = 0;
  for (const text of patch.split("\n")) {
    if (removed > 0 || added > 0) {
      const mark = text[0];
      if (mark === "\\") continue;
      if (mark === "+") {
        if (pattern.test(text.slice(1))) found.push([paths[file], line]);
        line += 1;
        added -= 1;
      } else if (mark === "-") {
        removed -= 1;
      } else {
        line += 1;
        added -= 1;
        removed -= 1;
      }
      if (removed < 0 || added < 0) throw new Error("unreadable patch");
      continue;
    }
    if (text.startsWith("diff --git ")) { file += 1; continue; }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      removed = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    }
  }
  if (removed || added || file + 1 !== paths.length) throw new Error("the patch does not match its file list");
  return found;
}

/** `path:line` of every added line that matches, over all versions. Never carries the matched text. */
export function scanAdded({ repo, before }, versions, pattern) {
  const found = new Map();
  for (const { revs, entries, ours } of versions) {
    if (!entries.length) continue;
    // Patches come in the order of the raw list; a type change is written as a deletion and a creation.
    const paths = rawDiff(repo, revs(before)).flatMap((e) => (e.status === "T" ? [e.path, e.path] : [e.path]));
    const patch = git(repo.root, [...PATCH, ...revs(before), ...repo.pathspec]);
    for (const [path, line] of addedMatches(patch, paths, pattern)) if (ours({ path })) found.set(`${path}:${line}`, [path, line]);
  }
  return [...found].sort(([, [a, m]], [, [b, n]]) => (a < b ? -1 : a > b ? 1 : m - n)).map(([place]) => place);
}
