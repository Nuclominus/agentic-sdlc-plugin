// A small-fix run promises a small, non-sensitive change; this measures the change it really made.
// Only `within` lets a run skip security, so everything unread or unmeasured must come out `unknown`.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { capAction, readRunPolicyValues, runIdentity } from "./loop.mjs";
import { doneUnitIds, loadCheckpoints } from "./reentry.mjs";
import {
  blindSpot, currentState, matchCommits, matchPlaces, measureChange, readVersions, scanCommits, scanPush, scanVersions, takeBaseline,
} from "./scope-measure.mjs";
import { tooOld } from "../land/git.mjs";
import { SECRET_WORDS } from "../resolve/skiprules.mjs";

export const SCOPE_FILE = "_scope.json";
export const SCOPE_ANSWERS = ["continue", "stop"];
export const PUSH_ANSWERS = ["push", "stop"];
const SHOWN = 20;
// `log --diff-merges=first-parent`; documented in docs/INSTALLATION.md.
const MIN_GIT = [2, 31, 0];
const LIMIT_KEYS = ["max_files", "max_loc"];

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

// `known` is true when this run already has a state file, or has one that cannot be read (`broken`).
function readState(checkpointDir) {
  const run = runIdentity(checkpointDir);
  const none = { run, start_tree: null, start_head: null, checks: [] };
  let text;
  try { text = readFileSync(join(checkpointDir, SCOPE_FILE), "utf8"); }
  catch (e) { return { known: e.code !== "ENOENT", broken: e.code !== "ENOENT", state: none }; }
  try {
    const doc = JSON.parse(text);
    if ((doc.run ?? null) !== run) return { known: false, state: none };
    return {
      known: true,
      state: {
        run, start_tree: doc.start_tree ?? null, start_head: doc.start_head ?? null,
        checks: Array.isArray(doc.checks) ? doc.checks : [], ...(doc.push ? { push: doc.push } : {}),
      },
    };
  } catch { return { known: true, broken: true, state: none }; }
}

function writeState(checkpointDir, state) {
  mkdirSync(checkpointDir, { recursive: true });
  const file = join(checkpointDir, SCOPE_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

/** The tree and commit recorded when this run started; both are null without a usable record. */
export function scopeBaseline(checkpointDir) {
  const { known, broken, state } = readState(checkpointDir);
  const { start_tree, start_head } = known && !broken ? state : { start_tree: null, start_head: null };
  return { start_tree, start_head };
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
    ({ tree: start_tree, head: start_head } = takeBaseline(cwd));
    if (!start_tree) warnings = missed(`git could not snapshot the working tree${tooOld(MIN_GIT)}`);
  }
  writeState(checkpointDir, { ...state, start_tree, start_head });
  return { start_tree, warnings };
}

/**
 * On a resume: forgets the skipped phases when the scope check skipped security, so it judges the change as it is
 * now. A skip without a readable check counts as one. A finished documentation phase, or a security phase that ran, stays.
 */
export function reopenScope({ checkpointDir }) {
  const { problem } = readRunScope(checkpointDir);
  const last = readState(checkpointDir).state.checks.at(-1);
  const { units } = loadCheckpoints(checkpointDir);
  if (problem?.endsWith("carries no scope") || (last && last.verdict !== "within") || doneUnitIds(units).has("documentation")) return { reopened: [] };
  const reopened = [...units].filter(([, u]) => u.status === "skipped").map(([id]) => id).sort();
  for (const id of reopened) rmSync(join(checkpointDir, `${id}.json`));
  return { reopened };
}

const stamp = (now) => new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");

// git's own error text is dropped: a scan error must not carry file content.
function attempt(what, fn) {
  try { return { value: fn() }; } catch { return { failed: `git could not ${what}${tooOld(MIN_GIT)}` }; }
}

export function checkScope({ checkpointDir, cwd = process.cwd(), headless = false, now = Date.now() }) {
  const { limits, sensitive, problem } = readRunScope(checkpointDir);
  const { state } = readState(checkpointDir);
  const { files, why, change } = measureChange(state.start_tree, cwd);
  const judge = (list) => judgeScope({ files: list, limits, sensitive });
  const judged = judge(files);
  const warnings = problem ? [`WARN: scope not judged — ${problem}; security will run`] : [];
  let tree = null;
  let secrets = { secret_matches: [], secret_off_disk: [], secret_history: [] };

  if (!files) judged.reason = `${why}${tooOld(MIN_GIT)}`;
  else {
    const versions = attempt("read the committed and staged work since the commit at the start (HEAD or that commit may be gone)",
      () => readVersions(change, { files, startHead: state.start_head }));
    const words = new RegExp(SECRET_WORDS, "i");
    const inVersions = versions.failed ? versions : attempt("scan the added lines for secret words", () => scanVersions(change, versions.value, words));
    const inCommits = attempt("scan the commits of this run for secret words",
      () => scanCommits(change, state.start_head, words, inVersions.value?.matches ?? []));
    const scanFailed = inVersions.failed ?? inCommits.failed ?? inCommits.value.unread;
    secrets = {
      secret_matches: matchPlaces([...inVersions.value?.matches ?? [], ...inCommits.value?.matches ?? []]),
      secret_off_disk: matchPlaces([...inVersions.value?.offDisk ?? [], ...inCommits.value?.offDisk ?? []]),
      secret_history: matchCommits(inCommits.value?.history ?? []),
    };
    // A check that could not scan reported nothing, so the push check must not count its tree as reviewed.
    if (!inVersions.failed && !inCommits.failed) tree = change.after;
    const found = secrets.secret_matches.length + secrets.secret_history.length;
    if (judged.verdict === "within") {
      const blind = versions.failed ? versions : attempt("confirm that the whole change was measured (a submodule may be unreadable)",
        () => blindSpot(change, versions.value, judge));
      const doubt = blind.failed ?? blind.value ?? scanFailed;
      if (doubt) Object.assign(judged, { verdict: "unknown", reason: doubt });
      else if (found) Object.assign(judged, { verdict: "sensitive", reason: `${found} added line(s) with a secret word` });
    } else if (scanFailed) {
      warnings.push(`WARN: added lines not scanned for secret words — ${scanFailed}; security will run`);
    }
  }
  if (problem) Object.assign(judged, { verdict: "unknown", sensitive_files: [], reason: problem });

  const { verdict, loc, sensitive_files, reason } = judged;
  const action = verdict === "oversize" ? capAction(readRunPolicyValues(checkpointDir).values.global.on_cap, headless) : null;
  const result = { verdict, action, files: judged.files, loc, sensitive_files, ...secrets };
  const at = stamp(now);
  if (state.run !== null) writeState(checkpointDir, { ...state, checks: [...state.checks, { at, tree, ...result }] });
  return { ...result, run_security: verdict !== "within", reason, warnings };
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

// `real` wins over `harmless`, and anything but an exact line classifies nothing.
function classify(entries, runDir) {
  const lines = [];
  let names = [];
  try { names = readdirSync(runDir).filter((name) => /remediation.*\.md$/.test(name)); } catch { /* no reports */ }
  for (const name of names) {
    try { lines.push(...readFileSync(join(runDir, name), "utf8").split("\n")); } catch { /* an unreadable report classifies nothing */ }
  }
  const verdicts = lines.map((line) => /^[\s>*`-]*SECRET-HISTORY (.+) ([0-9a-f]{7,64}): (harmless|real)[\s`*.]*$/.exec(line)).filter(Boolean);
  return entries.map(({ at, commit }) => {
    const said = verdicts.filter((v) => v[1] === at && commit.startsWith(v[2])).map((v) => v[3]);
    return { at, commit, state: said.includes("real") ? "real" : said[0] ?? "unclassified" };
  });
}

/**
 * Secret words a push of this run would publish without a review. Always read from git, so commits made after the
 * scope check count too. `problems` names history that could not be read; without one, all of it was.
 */
export function secretHistory({ checkpointDir, cwd = process.cwd() }) {
  const failed = (why, head = null) => ({ entries: [], problems: [why], problem_keys: [head && `${head} ${why}`], head });
  const { known, broken, state } = readState(checkpointDir);
  if (!known || broken) return failed("commits not scanned — the scope record of this run is missing or unreadable");
  const now = attempt("snapshot the working tree", () => currentState(cwd));
  if (now.failed) return failed(`commits not scanned — ${now.failed}`);
  const { head } = now.value;
  if (head === null) return failed("commits not scanned — HEAD does not resolve to a commit");
  if (state.start_tree === null && state.start_head === null) {
    return failed("commits not scanned — neither a baseline nor a start commit was recorded for this run", head);
  }
  // After `within` security did not run, so nobody has reviewed what that check saw.
  const last = state.checks.at(-1);
  const seen = last && last.verdict !== "within" ? last.tree : null;
  const scan = attempt("scan the commits of this run for secret words",
    () => scanPush(now.value, { startHead: state.start_head, startTree: state.start_tree, seen }, new RegExp(SECRET_WORDS, "i")));
  if (scan.failed) return failed(scan.failed, head);
  const { matches, unread } = scan.value;
  return { entries: classify(matchCommits(matches), dirname(checkpointDir)), problems: unread.map((u) => u.why), problem_keys: unread.map((u) => u.key), head };
}

/**
 * May this run be pushed? `clear`, or `ask` (headless: `stop`) while an entry or a problem is unresolved.
 * The record holds every entry and problem; the result shows at most SHOWN of each, unresolved entries first.
 */
export function checkPush({ checkpointDir, cwd = process.cwd(), headless = false, now = Date.now() }) {
  const { known, broken, state } = readState(checkpointDir);
  const saved = known && !broken;
  const file = join(checkpointDir, SCOPE_FILE);
  // An earlier question must not stay answerable when this check stops before saving its own.
  if (saved && state.push) writeState(checkpointDir, { ...state, push: { approved: state.push.approved } });
  const { entries, problems, problem_keys } = secretHistory({ checkpointDir, cwd });
  const open = entries.filter((e) => e.state !== "harmless");
  // An approval covers one exact entry in one state, or one unread content; a failed scan only at its HEAD.
  const pending = [...open.map((e) => `${e.state} ${e.commit} ${e.at}`), ...problem_keys];
  const approved = Array.isArray(state.push?.approved) ? state.push.approved : [];
  const agreed = pending.every((key) => key !== null && approved.includes(key));
  const push = agreed ? "clear" : headless ? "stop" : "ask";
  const real = open.filter((e) => e.state === "real").length;
  const found = open.length ? [`${open.length} unreviewed line(s) with a secret word in the commits of this run: ${real} real, ${open.length - real} unclassified`] : [];
  const cut = problems.length > SHOWN ? [`${SHOWN} of ${problems.length} unread files shown, all of them in ${file}`] : [];
  let reason = [...found, ...problems.slice(0, SHOWN), ...cut].join("; ") || "no secret word is left to resolve in the commits of this run; docs/plans, .sdlc and binary or filtered files the scope check already saw were not read";
  if (agreed && pending.length) reason += " — the user chose to push anyway";
  if (saved) writeState(checkpointDir, { ...state, push: { at: stamp(now), push, entries, problems, reason, pending, approved } });
  const shown = new Set([...open, ...entries.filter((e) => e.state === "harmless")].slice(0, SHOWN));
  return {
    push, entries: entries.filter((e) => shown.has(e)), open_total: open.length,
    problems: problems.slice(0, SHOWN), problems_total: problems.length, reason, record: saved ? file : null,
  };
}

export function answerPush({ checkpointDir, answer }) {
  if (!PUSH_ANSWERS.includes(answer)) throw new Error(`answer '${answer}' is not one of ${PUSH_ANSWERS.join(" | ")}`);
  const { state } = readState(checkpointDir);
  if (state.push?.push !== "ask") throw new Error("the last push check of this run asked nothing — nothing to answer");
  writeState(checkpointDir, { ...state, push: { ...state.push, answer, approved: answer === "push" ? state.push.pending.filter(Boolean) : [] } });
  return { answer, entries: state.push.entries };
}
