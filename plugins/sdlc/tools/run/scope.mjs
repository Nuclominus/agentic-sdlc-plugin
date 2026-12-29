// A small-fix run promises a small, non-sensitive change; this measures the change it really made.
// Only `within` lets a run skip security, so everything unread or unmeasured must come out `unknown`.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { TREE_ID, capAction, readRunPolicyValues, runIdentity, snapshotTree } from "./loop.mjs";
import { loadCheckpoints } from "./reentry.mjs";

export const SCOPE_FILE = "_scope.json";
export const SCOPE_ANSWERS = ["continue", "stop"];
const LIMIT_KEYS = ["max_files", "max_loc"];
const PATHSPEC = ["--", ".", ":(exclude)docs/plans", ":(exclude).sdlc"];
const RAW_DIFF = ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
const GITLINK = "160000";

const isLimit = (v) => v === null || (Number.isInteger(v) && v >= 1);

function patternProblem(pattern) {
  if (typeof pattern !== "string" || !pattern.trim()) return "is not a pattern";
  try { new RegExp(pattern, "i"); return null; } catch { return "does not compile"; }
}

function configProblem(limits, sensitive) {
  for (const key of LIMIT_KEYS) {
    if (!isLimit(limits?.[key])) return `scope.${key} is missing or is neither null nor an integer >= 1`;
  }
  if (!Array.isArray(sensitive) || !sensitive.length) return "scope.sensitive_paths is missing or empty";
  for (const [i, pattern] of sensitive.entries()) {
    const why = patternProblem(pattern);
    if (why) return `scope.sensitive_paths[${i}] ${why}`;
  }
  return null;
}

/** `files` is null when the change could not be measured at all. */
export function judgeScope({ files, limits, sensitive }) {
  const measured = Array.isArray(files);
  const count = measured ? files.length : null;
  const loc = measured ? files.reduce((n, f) => n + f.added + f.deleted, 0) : null;
  const result = (verdict, reason, sensitive_files = []) => ({ verdict, files: count, loc, sensitive_files, reason });

  const problem = configProblem(limits, sensitive);
  if (problem) return result("unknown", problem);
  if (!measured) return result("unknown", "the change could not be measured");

  const patterns = sensitive.map((p) => new RegExp(p, "i"));
  const hits = files.map((f) => f.path).filter((path) => patterns.some((p) => p.test(path)));
  const over = [
    limits.max_files !== null && count > limits.max_files && `${count} files, limit ${limits.max_files}`,
    limits.max_loc !== null && loc > limits.max_loc && `${loc} lines, limit ${limits.max_loc}`,
  ].filter(Boolean);
  if (over.length) return result("oversize", `over the limits: ${over.join("; ")}`, hits);
  if (hits.length) return result("sensitive", `${hits.length} sensitive path(s) changed`, hits);
  const binary = files.find((f) => f.binary);
  if (binary) return result("unknown", `binary file changed: ${binary.path}`);
  if (!count) return result("unknown", "no change found since the baseline");
  return result("within", "inside the limits, no sensitive path");
}

function readRunScope(checkpointDir) {
  let run;
  try { run = JSON.parse(readFileSync(join(checkpointDir, "_run.json"), "utf8")); } catch { run = null; }
  if (!run || typeof run !== "object") return { problem: ".checkpoint/_run.json is missing or unreadable" };
  const scope = run.scope;
  if (!scope || typeof scope !== "object") return { problem: ".checkpoint/_run.json carries no scope" };
  const problem = configProblem(scope, scope.sensitive_paths);
  return { limits: scope, sensitive: scope.sensitive_paths, problem: problem && `.checkpoint/_run.json ${problem}` };
}

// `known` is true when this run already has a state file, or has one that cannot be read.
function readState(checkpointDir) {
  const run = runIdentity(checkpointDir);
  const none = { run, start_tree: null, start_head: null, checks: [] };
  let text;
  try { text = readFileSync(join(checkpointDir, SCOPE_FILE), "utf8"); }
  catch (e) { return { known: e.code !== "ENOENT", state: none }; }
  try {
    const doc = JSON.parse(text);
    if ((doc.run ?? null) !== run) return { known: false, state: none };
    return { known: true, state: { run, start_tree: doc.start_tree ?? null, start_head: doc.start_head ?? null, checks: Array.isArray(doc.checks) ? doc.checks : [] } };
  } catch { return { known: true, state: none }; }
}

function writeState(checkpointDir, state) {
  mkdirSync(checkpointDir, { recursive: true });
  const file = join(checkpointDir, SCOPE_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

const git = (cwd, args, { input, encoding = "utf8" } = {}) => execFileSync("git", args,
  { cwd, encoding, input, stdio: [input == null ? "ignore" : "pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
const list = (out) => out.split("\0").filter(Boolean);

// snapshotTree covers only the directory it is given, so both snapshots start at the top of the repository.
function repoRoot(cwd) {
  try { return git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "") || null; } catch { return null; }
}

function headCommit(root) {
  try { return git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).trim() || null; } catch { return null; }
}

export function startScope({ checkpointDir, cwd = process.cwd() }) {
  const missed = (why) => [`WARN: scope baseline not taken — ${why}; security will run`];
  const { known, state } = readState(checkpointDir);
  if (state.run === null) return { start_tree: null, warnings: missed(".checkpoint/_run.json is missing") };
  // A run's first answer stands, null included: a later tree would already hold part of the change.
  if (known) {
    return { start_tree: state.start_tree, warnings: state.start_tree ? [] : missed("this run's first start recorded none") };
  }
  const { units, warnings: unreadable } = loadCheckpoints(checkpointDir);
  let start_tree = null;
  let start_head = null;
  let warnings = [];
  if (units.size || unreadable.length) {
    warnings = missed("phases already ran");
  } else {
    const root = repoRoot(cwd);
    start_tree = root && snapshotTree(root);
    if (start_tree) start_head = headCommit(root);
    else warnings = missed("git could not snapshot the working tree");
  }
  writeState(checkpointDir, { ...state, start_tree, start_head });
  return { start_tree, warnings };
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

const onDisk = (path) => { try { lstatSync(path); return true; } catch { return false; } };

// A tracked file git is told to skip: a lowercase tag is assume-unchanged, `S` is skip-worktree.
function hiddenFile(root) {
  for (const entry of list(git(root, ["ls-files", "-v", "-z", "--recurse-submodules"]))) {
    const path = entry.slice(2);
    if (/[a-z]/.test(entry[0]) || (entry[0] === "S" && onDisk(join(root, path)))) return path;
  }
  return null;
}

// Files in a submodule directory without a checkout are invisible to every git command.
function strayInSubmodule(root, after) {
  for (const entry of list(git(root, ["ls-tree", "-r", "-z", "--end-of-options", after]))) {
    if (!entry.startsWith(GITLINK)) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    const dir = join(root, path);
    if (onDisk(dir) && !existsSync(join(dir, ".git")) && readdirSync(dir).length) return path;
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

// HEAD or the index can hold work the working tree no longer shows, and a push would still publish it.
function unpublishedPath(root, side, startHead, after, measured) {
  const names = (rev) => list(git(root, ["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", ...side(rev), ...PATHSPEC]));
  const changed = names(startHead).filter((path) => !measured.has(path));
  if (!changed.length) return null;
  const differs = new Set(names(after));
  return changed.find((path) => differs.has(path)) ?? null;
}

// Why a change that looks small was not fully measured, or null when it was.
function blindSpot({ root, before, after, startHead, files }) {
  const untracked = list(git(root, ["ls-files", "--others", "--exclude-standard", "-z", ...PATHSPEC]));
  const nested = untracked.find((path) => path.endsWith("/"));
  if (nested) return `nested repository is not measured: ${nested}`;
  const inTree = new Set(list(git(root, ["ls-tree", "-r", "-z", "--name-only", "--end-of-options", after])));
  const skipped = untracked.find((path) => !inTree.has(path));
  if (skipped) return `untracked file is too large to measure: ${skipped}`;

  const entries = parseRaw(git(root, [...RAW_DIFF, "--end-of-options", before, after, ...PATHSPEC]));
  const link = entries.find((e) => e.modes.includes(GITLINK));
  if (link) return `submodule changed: ${link.path}`;

  // The real index does not know untracked files, so the ones the snapshot holds read as deleted here.
  const known = new Set(untracked);
  const missed = parseRaw(git(root, ["-c", "status.showUntrackedFiles=normal", "-c", "diff.autoRefreshIndex=true",
    ...RAW_DIFF, "--end-of-options", after, ...PATHSPEC])).find((e) => !(e.status === "D" && known.has(e.path)));
  if (missed) return `${missed.modes.includes(GITLINK) ? "submodule has uncommitted work" : "file differs from its snapshot"}: ${missed.path}`;
  const stray = strayInSubmodule(root, after);
  if (stray) return `submodule without a checkout holds files: ${stray}`;
  const hidden = hiddenFile(root);
  if (hidden) return `git is told to skip a tracked file: ${hidden}`;

  const filtered = filteredPath(root, files.map((f) => f.path));
  if (filtered) return `a git filter replaces the content of ${filtered}`;
  const nul = pathWithNul(root, entries);
  if (nul) return `binary content counted as text: ${nul}`;

  const head = headCommit(root);
  if (startHead === null && head === null) return null;
  if (typeof startHead !== "string" || !TREE_ID.test(startHead)) return "the commit at the start of the run is not recorded";
  const measured = new Set(files.map((f) => f.path));
  const committed = unpublishedPath(root, (rev) => ["--end-of-options", rev, "HEAD"], startHead, after, measured);
  if (committed) return `committed work differs from the working tree: ${committed}`;
  const staged = unpublishedPath(root, (rev) => ["--cached", "--end-of-options", rev], startHead, after, measured);
  if (staged) return `staged work differs from the working tree: ${staged}`;
  return null;
}

function measure(before, cwd) {
  // _scope.json is an editable file, so only a tree id may reach git as a revision.
  if (typeof before !== "string" || !TREE_ID.test(before)) return { files: null, why: "no scope baseline for this run" };
  const failed = { files: null, why: "git could not compare the baseline with the working tree" };
  const root = repoRoot(cwd);
  const after = root && snapshotTree(root);
  if (!after) return failed;
  try {
    const files = parseNumstat(git(root, ["diff", "--numstat", "-z", "--no-renames", "--end-of-options", before, after, ...PATHSPEC]));
    return { files, root, after };
  } catch { return failed; }
}

export function checkScope({ checkpointDir, cwd = process.cwd(), headless = false, now = Date.now() }) {
  const { limits, sensitive, problem } = readRunScope(checkpointDir);
  const { state } = readState(checkpointDir);
  const { files, why, root, after } = measure(state.start_tree, cwd);
  const judged = judgeScope({ files, limits, sensitive });
  if (problem) Object.assign(judged, { verdict: "unknown", sensitive_files: [], reason: problem });
  else if (!files) judged.reason = why;
  else if (judged.verdict === "within") {
    let blind;
    try { blind = blindSpot({ root, before: state.start_tree, after, startHead: state.start_head, files }); }
    catch { blind = "git could not confirm that the whole change was measured (a submodule, or the commit at the start, may be unreadable)"; }
    if (blind) Object.assign(judged, { verdict: "unknown", reason: blind });
  }
  const { verdict, loc, sensitive_files, reason } = judged;
  const action = verdict === "oversize" ? capAction(readRunPolicyValues(checkpointDir).values.global.on_cap, headless) : null;
  const entry = { at: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"), verdict, action, files: judged.files, loc, sensitive_files };
  if (state.run !== null) writeState(checkpointDir, { ...state, checks: [...state.checks, entry] });
  const warnings = problem ? [`WARN: scope not judged — ${problem}; security will run`] : [];
  return { verdict, action, run_security: verdict !== "within", files: judged.files, loc, sensitive_files, reason, warnings };
}

export function answerScope({ checkpointDir, answer }) {
  if (!SCOPE_ANSWERS.includes(answer)) throw new Error(`answer '${answer}' is not one of ${SCOPE_ANSWERS.join(" | ")}`);
  const { state } = readState(checkpointDir);
  const last = state.checks.at(-1);
  if (!last) throw new Error("no recorded scope check for this run");
  if (last.action !== "ask") throw new Error(`the last scope check gave '${last.verdict}' with action '${last.action ?? "none"}' — nothing to answer`);
  const answered = { ...last, answer };
  writeState(checkpointDir, { ...state, checks: [...state.checks.slice(0, -1), answered] });
  return answered;
}
