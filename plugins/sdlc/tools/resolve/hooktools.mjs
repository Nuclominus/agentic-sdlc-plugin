// Does the `jq` the plugins' hooks call actually run? The hooks only ask `command -v jq`, so a jq
// that exists but cannot execute (an Intel build on Apple Silicon without Rosetta) turns most of
// them into silent no-ops. Only /sdlc:doctor asks, because answering means spawning.

import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pluginNameOf } from "./manifests.mjs";

const EBADARCH = -86;   // macOS "Bad CPU type in executable"; Node has no name for it

/** Every executable file called `name` on PATH, in lookup order. */
export function findOnPath(name, env = process.env) {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  const out = [];
  for (const dir of String(env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = join(dir, name + ext);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile() && !out.includes(file)) out.push(file);
      } catch { /* keep looking */ }
    }
  }
  return out;
}

/** Null when `path` parses JSON like a jq; otherwise the reason it does not. */
export function jqFailure(path, input = '{"ok":"yes"}') {
  const r = spawnSync(path, ["-r", ".ok"], { input, encoding: "utf8", timeout: 5000 });
  // EPIPE only says that it exited before reading the input; its exit code is still there.
  if (r.error && r.error.code !== "EPIPE") {
    if (r.error.errno === EBADARCH) return "built for another CPU architecture";
    if (r.error.code === "ENOEXEC") return "not an executable for this system";
    if (r.error.code === "ETIMEDOUT") return "did not answer within 5 seconds";
    return r.error.message;
  }
  if (r.signal) return `killed by ${r.signal}`;
  if (r.status !== 0) return String(r.stderr ?? "").trim().split("\n")[0] || `exit code ${r.status}`;
  return String(r.stdout).trim() === "yes" ? null : "gave a wrong answer to a one-line test";
}

/** Hook scripts of the enabled plugins that call jq, as `<plugin>/<script>`. Read from disk, never listed here. */
export function hooksUsingJq(installs = new Map(), enabled = {}) {
  const out = new Set();
  for (const [key, info] of installs) {
    if (enabled[key] === false || !info?.installPath) continue;
    const dir = join(info.installPath, "hooks");
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".sh")) continue;
      let text;
      try { text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
      if (text.split("\n").some((l) => !/^\s*#/.test(l) && /(^|[\s|;&(])jq\s+-/.test(l))) out.add(`${pluginNameOf(key)}/${f}`);
    }
  }
  return [...out].sort();
}

/** `{ name, status: ok|missing|broken, path, error, working_path, hooks, fix }` for jq. */
export function jqReport({ installs, enabled, env = process.env, failure = jqFailure } = {}) {
  const hooks = hooksUsingJq(installs, enabled);
  const [path = null, ...rest] = findOnPath("jq", env);
  const error = path ? failure(path) : null;
  const status = !path ? "missing" : error ? "broken" : "ok";
  const workingPath = status === "broken" ? rest.find((p) => failure(p) === null) ?? null : null;
  const fix = status === "ok" ? null
    : status === "missing" ? "Install jq (https://jqlang.org/download/) and make sure it is on PATH."
    : workingPath ? `Remove ${path} or put ${workingPath} earlier on PATH.`
    : `Reinstall jq for this machine (https://jqlang.org/download/); ${path} does not run.`;
  return { name: "jq", status, path, error, working_path: workingPath, hooks, fix };
}

export function renderHookTools(tools) {
  const lines = ["Hook tools:"];
  for (const t of tools) {
    if (t.status === "ok") { lines.push(`  ✅ ${t.name}: ${t.path}`); continue; }
    lines.push(t.status === "missing" ? `  ⚠️ ${t.name}: not on PATH` : `  ⚠️ ${t.name}: ${t.path} does not run — ${t.error}`);
    if (t.hooks.length) lines.push(`     these hooks may skip their check without a message, or refuse to run: ${t.hooks.join(", ")}`);
    lines.push(`     fix: ${t.fix}`);
  }
  return lines.join("\n");
}
