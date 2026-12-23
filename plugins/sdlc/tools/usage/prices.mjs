// Current model prices for cost accounting (ADR-0054): the published pricing page, else the
// last good copy of it, else the shipped registry. Never throws and never guesses a rate.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const SOURCE_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md";
const TIMEOUT_MS = 5000;
const MIN_MODELS = 5;

const FETCH = `const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(${TIMEOUT_MS}) });
if (!r.ok) throw new Error("HTTP " + r.status);
process.stdout.write(await r.text());`;

// A child process, so the callers (and the Stop hook behind them) stay synchronous.
export function fetchPage(url, env = process.env) {
  // Node's fetch ignores the proxy variables; curl honours them, NO_PROXY included.
  if (["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].some((k) => env[k])) {
    const c = spawnSync("curl", ["-fsSL", "--max-time", String(TIMEOUT_MS / 1000), url],
      { encoding: "utf8", timeout: TIMEOUT_MS + 1000, maxBuffer: 8 * 1024 * 1024, env });
    if (c.status === 0) return c.stdout;
    // curl's stderr can echo the proxy URL with its password, and this text ends up in telemetry.
    if (c.error?.code !== "ENOENT") throw new Error(c.error ? `curl failed: ${c.error.code}` : `curl exited ${c.status}`);
  }
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", FETCH, url],
    { encoding: "utf8", timeout: TIMEOUT_MS + 1000, maxBuffer: 8 * 1024 * 1024, env });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(/^\w*Error.*$/m.exec(r.stderr)?.[0] || `fetch exited ${r.status}`);
  return r.stdout;
}

const cells = (line) => line.split("|").slice(1, -1).map((c) => c.trim());
const usd = (cell) => {
  const m = /^\$(\d+(?:\.\d+)?) \/ MTok/.exec(cell || "");
  return m ? Number(m[1]) : NaN;
};
const validRate = (r) => !!r && [r.input, r.cached_input, r.output].every((n) => Number.isFinite(n) && n > 0) &&
  r.cached_input <= r.input && r.input <= r.output;
const validPrice = (p) => validRate(p) &&
  (p.long_prompt === undefined || (validRate(p.long_prompt) && p.long_prompt.above_tokens > 0));

/** The page's model table as `{ model_id: pricing }`. Throws when the page is not that table. */
export function parsePricingPage(text) {
  const lines = String(text).split("\n");
  const at = lines.findIndex((l) => l.startsWith("|") && l.includes("Base input tokens") && l.includes("Cache hits and refreshes"));
  if (at < 0) throw new Error("model pricing table not found");
  const head = cells(lines[at]);
  const col = { input: head.indexOf("Base input tokens"), cached: head.indexOf("Cache hits and refreshes"), output: head.indexOf("Output tokens") };
  if (Object.values(col).includes(-1)) throw new Error("model pricing table has unknown columns");

  const rows = new Map();
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith("|")) break;
    const c = cells(line);
    const name = /^Claude ([A-Za-z]+) (\d+(?:\.\d+)*)(?: |$)/.exec(c[0] || "");
    if (!name) continue;
    const id = `claude-${name[1]}-${name[2].replaceAll(".", "-")}`.toLowerCase();
    const length = /\(for prompts (up to|over) ([\d,]+) tokens\)/.exec(c[0]);
    if (!rows.has(id)) rows.set(id, []);
    rows.get(id).push({
      rate: { input: usd(c[col.input]), cached_input: usd(c[col.cached]), output: usd(c[col.output]) },
      bound: length?.[1], tokens: length && Number(length[2].replaceAll(",", "")),
    });
  }

  const models = {};
  for (const [id, r] of rows) {
    const base = r.find((x) => x.bound === "up to"), long = r.find((x) => x.bound === "over");
    let price = null;
    if (r.length === 1 && !r[0].bound) price = r[0].rate;
    else if (r.length === 2 && base && long && base.tokens === long.tokens) {
      price = { ...base.rate, long_prompt: { above_tokens: long.tokens, ...long.rate } };
    }
    if (validPrice(price)) models[id] = price;
  }
  const n = Object.keys(models).length;
  if (n < MIN_MODELS) throw new Error(`only ${n} model(s) read from the pricing table`);
  return models;
}

function readCache(path) {
  try {
    const c = JSON.parse(readFileSync(path, "utf8"));
    const ok = Number.isFinite(Date.parse(c.fetched_at)) && Object.keys(c.models).length > 0 &&
      Object.values(c.models).every(validPrice);
    return ok ? c : null;
  } catch { return null; }
}

const failureMark = (cachePath) => `${cachePath}.failed`;

function recentFailure(cachePath, now, withinMs) {
  try {
    const f = JSON.parse(readFileSync(failureMark(cachePath), "utf8"));
    const age = now - Date.parse(f.at);
    return age >= 0 && age < withinMs ? String(f.error) : null;
  } catch { return null; }
}

function writeCache(path, data) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const part = `${path}.${process.pid}.tmp`;
    writeFileSync(part, JSON.stringify(data, null, 2) + "\n");
    renameSync(part, path);
  } catch { /* the prices in hand are still good */ }
}

/**
 * `source`: "live" (read now, or within maxAgeMs), "cache" (the read failed; last good copy),
 * "registry" (neither; `models` is empty).
 */
export function loadPrices({ cachePath, maxAgeMs = 0, retryAfterMs = 0, now = Date.now(), fetchText = fetchPage } = {}) {
  const cached = readCache(cachePath);
  const age = cached ? now - Date.parse(cached.fetched_at) : NaN;
  if (age >= 0 && age < maxAgeMs) return { source: "live", fetched_at: cached.fetched_at, models: cached.models };
  const fallback = (error) => (cached
    ? { source: "cache", fetched_at: cached.fetched_at, models: cached.models, error }
    : { source: "registry", fetched_at: null, models: {}, error });
  const failed = recentFailure(cachePath, now, retryAfterMs);
  if (failed) return fallback(failed);
  try {
    const fresh = { url: SOURCE_URL, fetched_at: new Date(now).toISOString(), models: parsePricingPage(fetchText(SOURCE_URL)) };
    writeCache(cachePath, fresh);
    try { rmSync(failureMark(cachePath), { force: true }); } catch { /* it expires on its own */ }
    return { source: "live", fetched_at: fresh.fetched_at, models: fresh.models };
  } catch (e) {
    writeCache(failureMark(cachePath), { at: new Date(now).toISOString(), error: e.message });
    return fallback(e.message);
  }
}

/** Overlay fetched prices on a loaded registry. A model the page does not list keeps its registry rate. */
export function applyPrices(registry, prices) {
  for (const [id, price] of Object.entries(prices.models)) registry.byId.set(id, price);
  for (const id of registry.byId.keys()) {
    const current = prices.models[id.replace(/-\d{8}$/, "")];
    if (current) registry.byId.set(id, current);
  }
  const { source, fetched_at, error } = prices;
  registry.price_source = { source, ...(source === "registry" ? {} : { url: SOURCE_URL, fetched_at }), ...(error ? { error } : {}) };
  return registry;
}
