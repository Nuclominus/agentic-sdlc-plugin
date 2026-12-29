// A small-fix run promises a small, non-sensitive change; this measures the change it really made.
// Only `within` lets a run skip security, so everything unread or unmeasured must come out `unknown`.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { TREE_ID, capAction, readRunPolicyValues, runIdentity, snapshotTree } from "./loop.mjs";
import { loadCheckpoints } from "./reentry.mjs";

export const SCOPE_FILE = "_scope.json";
export const SCOPE_ANSWERS = ["continue", "stop"];
const LIMIT_KEYS = ["max_files", "max_loc"];
const PATHSPEC = ["--", ".", ":(exclude)docs/plans", ":(exclude).sdlc"];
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
  const none = { run, start_tree: null, checks: [] };
  let text;
  try { text = readFileSync(join(checkpointDir, SCOPE_FILE), "utf8"); }
  catch (e) { return { known: e.code !== "ENOENT", state: none }; }
  try {
    const doc = JSON.parse(text);
    if ((doc.run ?? null) !== run) return { known: false, state: none };
    return { known: true, state: { run, start_tree: doc.start_tree ?? null, checks: Array.isArray(doc.checks) ? doc.checks : [] } };
  } catch { return { known: true, state: none }; }
}

function writeState(checkpointDir, state) {
  mkdirSync(checkpointDir, { recursive: true });
  const file = join(checkpointDir, SCOPE_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

const git = (cwd, args) => execFileSync("git", args,
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });

// snapshotTree covers only the directory it is given, so both snapshots start at the top of the repository.
function repoRoot(cwd) {
  try { return git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "") || null; } catch { return null; }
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
  let warnings = [];
  if (units.size || unreadable.length) {
    warnings = missed("phases already ran");
  } else {
    const root = repoRoot(cwd);
    start_tree = root && snapshotTree(root);
    if (!start_tree) warnings = missed("git could not snapshot the working tree");
  }
  writeState(checkpointDir, { ...state, start_tree });
  return { start_tree, warnings };
}

function parseNumstat(out) {
  return out.split("\0").filter(Boolean).map((record) => {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!m) throw new Error("unreadable numstat record");
    const binary = m[1] === "-" || m[2] === "-";
    return { path: m[3], added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary };
  });
}

// What the line counts cannot show: moved submodules, and untracked files snapshotTree leaves out.
function unmeasured(root, before, after) {
  const raw = git(root, ["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", "--end-of-options", before, after, ...PATHSPEC]).split("\0");
  const links = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i].slice(1).split(" ", 2).includes(GITLINK)) links.push(raw[i + 1]);
  }
  const inTree = new Set(git(root, ["ls-tree", "-r", "-z", "--name-only", "--end-of-options", after]).split("\0"));
  const skipped = git(root, ["ls-files", "--others", "--exclude-standard", "-z", ...PATHSPEC]).split("\0")
    .filter((f) => f && !inTree.has(f.replace(/\/$/, "")));
  return [...links, ...skipped];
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
    return { files, uncounted: unmeasured(root, before, after) };
  } catch { return failed; }
}

export function checkScope({ checkpointDir, cwd = process.cwd(), headless = false, now = Date.now() }) {
  const { limits, sensitive, problem } = readRunScope(checkpointDir);
  const { state } = readState(checkpointDir);
  const { files, why, uncounted = [] } = measure(state.start_tree, cwd);
  const judged = judgeScope({ files, limits, sensitive });
  if (problem) Object.assign(judged, { verdict: "unknown", sensitive_files: [], reason: problem });
  else if (!files) judged.reason = why;
  else if (judged.verdict === "within" && uncounted.length) {
    Object.assign(judged, { verdict: "unknown", reason: `lines of ${uncounted[0]} cannot be counted` });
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
