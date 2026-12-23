import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePricingPage, loadPrices, applyPrices, fetchPage, SOURCE_URL } from "../../../plugins/sdlc/tools/usage/prices.mjs";
import { loadRegistry, lookupPricing, extractUsage, priceUsage, enrichTelemetry, phaseCost } from "../lib/usage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REGISTRY = join(HERE, "..", "..", "..", "plugins", "sdlc", "config", "models", "claude.yaml");
const PAGE = readFileSync(join(HERE, "..", "fixtures", "pricing", "page.md"), "utf8");
const T0 = Date.parse("2026-12-23T10:00:00Z");
const HOUR = 3600_000;
const tmp = () => mkdtempSync(join(tmpdir(), "prices-"));
const offline = () => { throw new Error("offline"); };

test("the pricing page parses to one entry per model, from the model table only", () => {
  const m = parsePricingPage(PAGE);
  assert.deepEqual(m["claude-opus-5-6"], { input: 4, cached_input: 0.2, output: 20 });
  assert.deepEqual(m["claude-fable-5-2"], { input: 8, cached_input: 0.2, output: 40 });
  assert.deepEqual(m["claude-sonnet-5"], { input: 2, cached_input: 0.2, output: 10 });
  assert.deepEqual(m["claude-mythos-5-2"], { input: 8, cached_input: 0.2, output: 40 });
});

test("a model priced by prompt length keeps both rates", () => {
  assert.deepEqual(parsePricingPage(PAGE)["claude-haiku-5-5"], {
    input: 0.1, cached_input: 0.01, output: 0.5,
    long_prompt: { above_tokens: 100000, input: 0.5, cached_input: 0.05, output: 2.5 },
  });
});

test("the committed registry agrees with the captured page", () => {
  const page = parsePricingPage(PAGE);
  const reg = loadRegistry(REGISTRY);
  for (const [id, p] of reg.byId) assert.deepEqual(p, page[id.replace(/-\d{8}$/, "")], id);
});

test("a page that is not the pricing table is rejected, never half-read", () => {
  assert.throws(() => parsePricingPage("<html>sign in</html>"), /table/);
  assert.throws(() => parsePricingPage(PAGE.replace("Cache hits and refreshes", "Reads")), /table/);
  assert.throws(() => parsePricingPage(PAGE.split("\n").slice(0, 6).join("\n")), /only \d+ model/);
});

test("rows that repeat a model for an unknown reason are dropped, not guessed", () => {
  const twice = PAGE.replace(/^\| Claude Opus 5\.6 .*$/m, (l) => `${l}\n${l.replace("Opus 5.6", "Opus 5.6 (through January 31)").replace("$4 ", "$3 ")}`);
  const m = parsePricingPage(twice);
  assert.equal(m["claude-opus-5-6"], undefined);
  assert.ok(m["claude-opus-5-5"]);
});

test("a live read is cached, and a failed read falls back to that cache", () => {
  const cachePath = join(tmp(), "nested", "model-prices.json");
  const live = loadPrices({ cachePath, now: T0, fetchText: () => PAGE });
  assert.equal(live.source, "live");
  assert.ok(existsSync(cachePath));
  const later = loadPrices({ cachePath, now: T0 + 72 * HOUR, fetchText: offline });
  assert.equal(later.source, "cache");
  assert.equal(later.fetched_at, "2026-12-23T10:00:00.000Z", "the cache keeps the date it was read, not today's");
  assert.deepEqual(later.models, live.models);
  assert.match(later.error, /offline/);
});

test("a broken page does not overwrite a good cache", () => {
  const cachePath = join(tmp(), "model-prices.json");
  loadPrices({ cachePath, now: T0, fetchText: () => PAGE });
  const before = readFileSync(cachePath, "utf8");
  assert.equal(loadPrices({ cachePath, now: T0 + HOUR, fetchText: () => "<html>" }).source, "cache");
  assert.equal(readFileSync(cachePath, "utf8"), before);
});

test("no network and no usable cache leaves the registry in charge", () => {
  const dir = tmp();
  assert.equal(loadPrices({ cachePath: join(dir, "none.json"), now: T0, fetchText: offline }).source, "registry");
  const bad = join(dir, "bad.json");
  for (const body of ["{", "null", '{"models":{"claude-opus-5-6":{"input":"4"}}}']) {
    writeFileSync(bad, body);
    assert.equal(loadPrices({ cachePath: bad, now: T0, fetchText: offline }).source, "registry", body);
  }
});

test("maxAgeMs reuses a recent read; a cache from the future is not trusted as recent", () => {
  const cachePath = join(tmp(), "p.json");
  let calls = 0;
  const fetchText = () => { calls += 1; return PAGE; };
  loadPrices({ cachePath, now: T0, fetchText });
  assert.equal(loadPrices({ cachePath, now: T0 + HOUR / 2, maxAgeMs: HOUR, fetchText }).source, "live");
  assert.equal(calls, 1);
  loadPrices({ cachePath, now: T0 + 2 * HOUR, maxAgeMs: HOUR, fetchText });
  loadPrices({ cachePath, now: T0, maxAgeMs: HOUR, fetchText });
  assert.equal(calls, 3);
});

test("an unwritable cache still returns the live prices", () => {
  const file = join(tmp(), "file");
  writeFileSync(file, "");
  assert.equal(loadPrices({ cachePath: join(file, "p.json"), now: T0, fetchText: () => PAGE }).source, "live");
});

test("fetched prices win over the registry, dated registry ids included; absent models keep theirs", () => {
  const reg = loadRegistry(REGISTRY);
  applyPrices(reg, { source: "live", fetched_at: "x", models: {
    "claude-haiku-4-5": { input: 9, cached_input: 0.9, output: 45 },
    "claude-opus-7": { input: 3, cached_input: 0.1, output: 15 },
  } });
  assert.equal(lookupPricing("claude-haiku-4-5-20251001", reg).input, 9);
  assert.equal(lookupPricing("us.anthropic.claude-opus-7", reg).input, 3);
  assert.equal(lookupPricing("claude-opus-5-6", reg).input, 4);
});

const turn = (id, model, usage) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", model, usage } });

test("the long-prompt rate applies per call, never to the phase total", () => {
  const reg = loadRegistry(REGISTRY);
  const f = join(tmp(), "t.jsonl");
  writeFileSync(f, [
    turn("a", "claude-haiku-5-5", { input_tokens: 0, cache_read_input_tokens: 90000, output_tokens: 1000 }),
    turn("b", "claude-haiku-5-5", { input_tokens: 0, cache_read_input_tokens: 100000, output_tokens: 1000 }),
    turn("c", "claude-haiku-5-5", { input_tokens: 1, cache_read_input_tokens: 100000, output_tokens: 1000 }),
  ].join("\n"));
  const u = extractUsage(f, { registry: reg }).byModel["claude-haiku-5-5"];
  const want = (190000 * 0.01 + 2000 * 0.5 + 1 * 0.5 + 100000 * 0.05 + 1000 * 2.5) / 1e6;
  assert.ok(Math.abs(priceUsage(u, "claude-haiku-5-5", reg) - want) < 1e-12);
});

function run(model, usage = { input_tokens: 0, output_tokens: 1_000_000 }) {
  const root = tmp(), id = "abc123def456789", runDir = join(root, "run");
  const subs = join(root, "projects", "p", "s", "subagents");
  for (const d of [runDir, subs]) mkdirSync(d, { recursive: true });
  writeFileSync(join(subs, `agent-${id}.jsonl`), [].concat(model).map((m, i) => turn(`m${i}`, m, usage)).join("\n"));
  writeFileSync(join(runDir, "_telemetry.json"), JSON.stringify({ phases: [{ phase: "development", agent_id: id }] }));
  return { id, runDir, projectsRoot: join(root, "projects"), cachePath: join(root, "cache.json") };
}
import { mkdirSync } from "node:fs";

test("a model the registry has never heard of is priced, for the cap gate and the final total", () => {
  const r = run("claude-opus-7");
  const page = PAGE.replaceAll("Claude Opus 5.6 ", "Claude Opus 7 ");
  const opts = { registryPath: REGISTRY, projectsRoot: r.projectsRoot, livePrices: { cachePath: r.cachePath, fetchText: () => page } };
  assert.equal(phaseCost(r.id, { registryPath: REGISTRY, projectsRoot: r.projectsRoot }).reason, "unpriced-model");
  assert.equal(phaseCost(r.id, opts).cost_usd, 20);
  assert.equal(enrichTelemetry(r.runDir, opts).total_cost_usd, 20);
  const tel = JSON.parse(readFileSync(join(r.runDir, "_telemetry.json"), "utf8"));
  assert.equal(tel.price_source.source, "live");
  assert.equal(tel.price_source.url, SOURCE_URL);
  assert.deepEqual(tel.price_source.rates, { "claude-opus-7": { input: 4, cached_input: 0.2, output: 20 } });
});

test("a run that mixes a priced and an unknown model names the unknown one", () => {
  const r = run(["claude-opus-5-6", "claude-nova-9"]);
  const out = enrichTelemetry(r.runDir, { registryPath: REGISTRY, projectsRoot: r.projectsRoot });
  assert.deepEqual(out.unpriced_models, ["claude-nova-9"]);
  const phase = phaseCost(r.id, { registryPath: REGISTRY, projectsRoot: r.projectsRoot });
  assert.equal(phase.resolved, true);
  assert.deepEqual(phase.unpriced_models, ["claude-nova-9"], "the cap gate must see that the cost is partial");
  assert.equal(out.price_source.source, "registry");
});

test("a failed read is not repeated within retryAfterMs, and a good read clears it", () => {
  const cachePath = join(tmp(), "p.json");
  let calls = 0;
  const down = () => { calls += 1; throw new Error("offline"); };
  loadPrices({ cachePath, now: T0, fetchText: down });
  const again = loadPrices({ cachePath, now: T0 + 60_000, retryAfterMs: 300_000, fetchText: down });
  assert.equal(calls, 1);
  assert.equal(again.source, "registry");
  assert.match(again.error, /offline/);
  loadPrices({ cachePath, now: T0 + 60_000, fetchText: down });
  loadPrices({ cachePath, now: T0 + 400_000, retryAfterMs: 300_000, fetchText: down });
  assert.equal(calls, 3, "the final accounting and an expired mark both try again");
  loadPrices({ cachePath, now: T0 + 410_000, fetchText: () => PAGE });
  assert.equal(existsSync(`${cachePath}.failed`), false);
});

test("behind a proxy the page is read with curl, and without curl it falls back to fetch", () => {
  const bin = tmp();
  writeFileSync(join(bin, "curl"), '#!/bin/sh\necho "$HTTPS_PROXY $*"\n');
  chmodSync(join(bin, "curl"), 0o755);
  assert.match(fetchPage("https://x.test/p", { PATH: bin, HTTPS_PROXY: "http://proxy:1" }), /^http:\/\/proxy:1 .*https:\/\/x\.test\/p/);
  assert.throws(() => fetchPage("http://127.0.0.1:9", { PATH: tmp(), HTTPS_PROXY: "http://proxy:1" }), /fetch failed|bad port/);
  writeFileSync(join(bin, "curl"), '#!/bin/sh\necho "curl: (5) bad proxy $HTTPS_PROXY" >&2\nexit 5\n');
  assert.throws(() => fetchPage("https://x.test/p", { PATH: bin, HTTPS_PROXY: "http://u:secret@proxy:1" }),
    (e) => e.message === "curl exited 5");
});
