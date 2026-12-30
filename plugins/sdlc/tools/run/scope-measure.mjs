// What a run changed, read from git for scope.mjs, and why a change that looks small was not fully measured.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { TREE_ID, snapshotTree } from "./loop.mjs";

const DIFF = ["diff", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
// Every option a user's git configuration could change is set here. The raw list names the files of the patch.
const PATCH = ["--raw", "--no-abbrev", "--patch", "--text", "--unified=0", "--inter-hunk-context=0", "--no-renames", "--no-ext-diff", "--no-textconv",
  "--no-color", "--no-color-moved", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=none"];
const QUOTED = ["-c", "core.quotePath=true"];
// Full history: git otherwise skips a merged branch whose content the merge dropped.
const LOG = ["--no-replace-objects", ...QUOTED, "-c", "log.showRoot=true", "log", "--no-show-signature", "--format=commit %H %P",
  "--full-history", "--diff-merges=first-parent", ...PATCH];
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

/** The tree and commit a run starts from; each is null when git cannot give it. */
export function takeBaseline(cwd) {
  try {
    const { root } = openRepo(cwd);
    return { tree: snapshotTree(root), head: headCommit(root) };
  } catch { return { tree: null, head: null }; }
}

/** The repository as it is now, for checkPush. Throws when git cannot snapshot it. */
export function currentState(cwd) {
  const repo = openRepo(cwd);
  const after = snapshotTree(repo.root);
  if (!after) throw new Error("no snapshot");
  return { repo, after, head: headCommit(repo.root) };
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

function filteredPaths(root, paths) {
  if (!paths.length) return [];
  const found = [];
  const fields = git(root, ["check-attr", "-z", "--stdin", "filter"], { input: paths.join("\0") + "\0" }).split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (!["unspecified", "unset"].includes(fields[i + 2])) found.push(fields[i]);
  }
  return found;
}

function readBlobs(root, oids) {
  const blobs = new Map();
  if (!oids.length) return blobs;
  const out = git(root, ["cat-file", "--batch"], { input: Buffer.from(oids.join("\n") + "\n"), encoding: "buffer" });
  let at = 0;
  for (const oid of oids) {
    const eol = out.indexOf(10, at);
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(out.toString("latin1", at, eol));
    if (!m || m[1] !== oid) throw new Error("unreadable blob");
    const end = eol + 1 + Number(m[2]);
    blobs.set(oid, out.subarray(eol + 1, end));
    at = end + 1;
  }
  return blobs;
}

function pathsWithNul(root, entries) {
  const oids = [...new Set(entries.flatMap((e) => e.oids))].filter((oid) => !/^0+$/.test(oid));
  const blobs = readBlobs(root, oids);
  return entries.filter((e) => e.oids.some((oid) => blobs.get(oid)?.includes(0))).map((e) => e.path);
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
  const [filtered] = filteredPaths(root, entries.map((e) => e.path));
  if (filtered) return `a git filter replaces the content of ${filtered}`;
  const [nul] = pathsWithNul(root, entries);
  return !nul ? null : `binary content counted as text: ${nul}`;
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

const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
function unquote(name) {
  if (!name.startsWith('"')) return name;
  const bytes = name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e) =>
    String.fromCharCode(e.length === 3 ? parseInt(e, 8) : ESCAPES[e] ?? e.charCodeAt(0)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

// Reads `--raw --patch` output: the added lines that match, and the raw entries. Hunk counts, not prefixes,
// tell content from headers.
function readPatch(out, pattern) {
  const found = [];
  const entries = [];
  let commit = null;
  let merge = false;
  let pending = [];
  let path = null;
  let line = 0;
  let removed = 0;
  let added = 0;
  const expect = (ok) => { if (!ok) throw new Error("unreadable patch"); };
  for (const row of out.split("\n")) {
    if (removed > 0 || added > 0) {
      const mark = row[0];
      if (mark === "\\") continue;
      if (mark !== "+") removed -= 1;
      if (mark !== "-") {
        const text = row.slice(1);
        if (mark === "+" && pattern.test(text)) found.push({ path, line, text, commit, merge });
        line += 1;
        added -= 1;
      }
      expect(removed >= 0 && added >= 0);
    } else if (row.startsWith("commit ")) {
      expect(!pending.length);
      const [, id, ...parents] = row.split(" ");
      commit = id;
      merge = parents.length > 1;
    } else if (row.startsWith(":")) {
      const m = /^:\d+ (\d+) \S+ (\S+) ([A-Z])\d*\t(.+)$/.exec(row);
      expect(m);
      const name = unquote(m[4]);
      entries.push({ path: name, mode: m[1], oid: m[2] });
      // A type change is written as a deletion and a creation.
      pending.push(...(m[3] === "T" ? [name, name] : [name]));
    } else if (row.startsWith("diff --git ")) {
      expect(pending.length);
      path = pending.shift();
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (!hunk) continue;
      removed = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    }
  }
  expect(!removed && !added && !pending.length);
  return { found, entries };
}

function treeFiles(root, tree) {
  const files = new Map();
  for (const entry of list(git(root, ["ls-tree", "-r", "-z", "--end-of-options", tree]))) {
    const [, oid, path] = /^\d+ \S+ ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    files.set(path, oid);
  }
  return files;
}

function indexFiles(root) {
  return new Map(list(git(root, ["ls-files", "-s", "-z"])).map((entry) => {
    const [, oid, path] = /^\d+ ([0-9a-f]+) \d\t([\s\S]+)$/.exec(entry);
    return [path, oid];
  }));
}

// Tells whether a version of the repository holds a match's exact line in the same file.
function lineLookup(root, files, matches) {
  const paths = [...new Set(matches.map((m) => m.path))].filter((path) => files.has(path));
  const blobs = readBlobs(root, [...new Set(paths.map((path) => files.get(path)))]);
  const lines = new Map(paths.map((path) => [path, new Set(blobs.get(files.get(path)).toString("utf8").split("\n"))]));
  return ({ path, text }) => Boolean(lines.get(path)?.has(text));
}

/** Added lines that match, over all versions. The `text` of a match is for comparison only and must never be shown. */
export function scanVersions({ repo, before, after }, versions, pattern) {
  const { root, pathspec } = repo;
  const matches = versions.filter((v) => v.entries.length).flatMap(({ revs, ours }) =>
    readPatch(git(root, [...QUOTED, "diff", ...PATCH, ...revs(before), ...pathspec]), pattern).found.filter(ours));
  if (!matches.length) return { matches, offDisk: [] };
  const onDiskNow = lineLookup(root, treeFiles(root, after), matches);
  return { matches, offDisk: matches.filter((m) => !onDiskNow(m)) };
}

// Every path whose content, as a commit of the run wrote it, the word scan cannot read, each with its reason
// and a `key` that also names the content.
// `rule` is a git attributes file that changed: today's rules may not be the ones this content was written under.
function unreadInCommits(root, entries, rule = null) {
  const files = entries.filter((e) => e.mode !== GITLINK);
  const filtered = new Set(filteredPaths(root, [...new Set(files.map((e) => e.path))]));
  const nul = new Set(pathsWithNul(root, files.map((e) => ({ path: e.path, oids: [e.oid] }))));
  const why = ({ path, mode }) => {
    if (mode === GITLINK) return "a commit of this run changed a submodule";
    if (rule && isAttributes(path)) return "a commit of this run changed git attributes";
    if (rule) return `git attributes changed (${rule}), so this content cannot be checked for filters`;
    if (filtered.has(path)) return "a commit of this run holds content behind a git filter";
    return nul.has(path) ? "a commit of this run holds binary content" : null;
  };
  const oids = new Map();
  for (const e of entries.filter(why)) {
    const text = `${why(e)}: ${e.path}`;
    oids.set(text, new Set([...oids.get(text) ?? [], e.oid]));
  }
  return [...oids].map(([text, ids]) => ({ why: text, key: `${text} ${[...ids].sort().join(" ")}` })).sort((a, b) => (a.why < b.why ? -1 : 1));
}

function readCommits({ root, pathspec }, startHead, pattern) {
  if (startHead !== null && !isId(startHead)) throw new Error("the commit at the start of the run is not recorded");
  const range = startHead === null ? "HEAD" : `${startHead}..HEAD`;
  return readPatch(git(root, [...LOG, "--end-of-options", range, ...pathspec]), pattern);
}

const wrote = (e) => !/^0+$/.test(e.oid);
const isAttributes = (path) => /(^|\/)\.gitattributes$/i.test(path);

/**
 * The same over every commit of the run, since a push publishes what a later commit removed.
 * `history` is what no judged version holds any more; `reported` is what scanVersions found.
 */
export function scanCommits({ repo, before, after }, startHead, pattern, reported) {
  const { root } = repo;
  const none = { matches: [], offDisk: [], history: [], unread: null };
  if (startHead === null && headCommit(root) === null) return none;
  const { found, entries } = readCommits(repo, startHead, pattern);
  if (!entries.length) return none;

  // Work from before the start may be committed during the run, so its content is not this run's.
  const old = treeFiles(root, before);
  const written = entries.filter((e) => wrote(e) && old.get(e.path) !== e.oid);
  // Filters are looked up with today's attributes, which say nothing about content written under other ones.
  const attributes = entries.find((e) => isAttributes(e.path));
  const unread = attributes ? `a commit of this run changed git attributes: ${attributes.path}` : unreadInCommits(root, written)[0]?.why ?? null;
  const wasThere = lineLookup(root, old, found);
  const ours = found.filter((m) => !wasThere(m));
  if (!ours.length) return { ...none, unread };

  const [disk, ...others] = [treeFiles(root, after), treeFiles(root, "HEAD"), indexFiles(root)].map((files) => lineLookup(root, files, ours));
  const kept = (m) => disk(m) || others.some((holds) => holds(m));
  // A line that moved is already listed where it is now.
  const listed = (m) => reported.some((r) => r.path === m.path && r.text === m.text);
  const matches = ours.filter((m) => kept(m) && !listed(m));
  return { matches, offDisk: matches.filter((m) => !disk(m)), history: ours.filter((m) => !kept(m)), unread };
}

// Content the word scan cannot read, unless it is in HEAD exactly as the scope check could report it.
function unreadUnreviewed(root, entries, { known, start, seen, head, disk }) {
  const reviewed = ({ path, oid }) => head.get(path) === oid && seen.get(path) === oid && start.get(path) !== oid;
  const open = entries.filter((e) => wrote(e) && known.get(e.path) !== e.oid && !reviewed(e));
  const rule = entries.find((e) => isAttributes(e.path))?.path
    ?? [...head.keys(), ...disk.keys()].find((path) => isAttributes(path) && head.get(path) !== disk.get(path));
  return unreadInCommits(root, open, rule);
}

/**
 * What a push would publish without a review: matching lines and unread content the commits of the run added,
 * except what is still there and the scope check could report: in its tree (`seen`) and not in the start tree.
 * What counts as added is compared with the start commit, since a push publishes work from before the start too.
 */
export function scanPush({ repo, after, head }, { startHead, startTree, seen }, pattern) {
  const { root } = repo;
  if (head === null) throw new Error("HEAD does not resolve");
  const { found, entries } = readCommits(repo, startHead, pattern);
  if (!entries.length) return { matches: [], unread: [] };
  const known = startHead === null ? new Map() : treeFiles(root, startHead);
  const disk = treeFiles(root, after);
  const start = isId(startTree) ? treeFiles(root, startTree) : new Map();
  const checked = isId(seen) ? treeFiles(root, seen) : new Map();
  const published = lineLookup(root, known, found);
  const onDiskNow = lineLookup(root, disk, found);
  const inCheck = lineLookup(root, checked, found);
  const beforeStart = lineLookup(root, start, found);
  const reviewed = (m) => onDiskNow(m) && inCheck(m) && !beforeStart(m);
  return {
    matches: found.filter((m) => !published(m) && !reviewed(m)),
    unread: unreadUnreviewed(root, entries, { known, start, seen: checked, head: treeFiles(root, "HEAD"), disk }),
  };
}

const byPlace = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);

/** Sorted, distinct `path:line` of the matches, without their text. */
export function matchPlaces(matches) {
  return [...new Set([...matches].sort(byPlace).map(({ path, line }) => `${path}:${line}`))];
}

/** One entry per path and text, at the oldest commit that added it; a merge only when no other commit did. */
export function matchCommits(matches) {
  const entries = new Map();
  for (const m of matches) {
    const key = `${m.path}\0${m.text}`;
    if (!entries.has(key) || !m.merge || entries.get(key).merge) entries.set(key, m);
  }
  return [...entries.values()].sort(byPlace).map(({ path, line, commit }) => ({ at: `${path}:${line}`, commit }));
}
