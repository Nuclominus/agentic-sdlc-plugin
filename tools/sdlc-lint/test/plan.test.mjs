// The composition, end to end, over a synthetic consumer built on disk: a config dir with an
// installed+enabled plugin, a project with its own overrides and recipe, and a real git repo so
// the diff signals resolve. This is the test that would have caught the two `[object Object]`
// defects the unit fixtures missed, because it runs the same path a consumer does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, appendFileSync, cpSync, symlinkSync, statSync, chmodSync, utimesSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlan, resolveExpertise, resolveResume, resolveDeps, resolveSkillScope } from "../../../plugins/sdlc/tools/resolve/plan.mjs";
import { detectWorktreeGuard, renderWorktreeGuardPrint } from "../../../plugins/sdlc/tools/resolve/guard.mjs";
import { makeFixture } from "./helpers/git-fixture.mjs";
import { writeState } from "../../../plugins/sdlc/tools/land/state.mjs";
import { digestEnvelope, digestFrom, planFileDir, blocksFrom, BLOCK_MARKERS, INLINE_LIMIT } from "../../../plugins/sdlc/tools/resolve/digest.mjs";
import { SCOPE_SENSITIVE_PATHS } from "../../../plugins/sdlc/tools/resolve/skiprules.mjs";

function write(file, content) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

/** A consumer machine: config dir + one installed plugin + a git project. */
function world({ localYaml = null, modelJson = null, recipe = null, roleExpertise = false, frameworks = false, expertisePad = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-plan-"));
  const cfg = join(dir, "cfg");
  const plug = join(dir, "cache", "demo", "1.0.0");
  const core = join(dir, "cache", "sdlc", "1.0.0");
  const proj = join(dir, "project");

  write(join(plug, "manifest.yaml"), [
    "kind: foundation",
    "stack: demo",
    "priority: 300",
    "aspects: [demo]",
    "workflow: demo-flow",
    "detect:",
    "  file_exists: marker.txt",
    "hosts_aspects: all",
    // ADR-0026: two providers contesting one aspect, both coordinates present — the mid-migration
    // shape `frameworks.disable` exists for (issue #197).
    ...(frameworks ? [
      "framework_detection: [\"deps.txt\"]",
      "frameworks:",
      "  - stack: alpha",
      "    enriches_aspect: network",
      "    dependency: com.example:alpha",
      "    phase_injections: { development: \"ALPHA RULES\" }",
      "  - stack: beta",
      "    enriches_aspect: network",
      "    dependency: com.example:beta",
      "    phase_injections: { development: \"BETA RULES\" }",
    ] : []),
    ...(roleExpertise ? [
      // ADR-0021 shape: the foundation binds NO agents; it declares expertise per core role.
      "role_expertise:",
      "  developer:",
      "    invariants: |",
      "      Demo house rule: never block main.",
      ...Array.from({ length: expertisePad }, (_, i) => `      Padding rule ${i}: ${"x".repeat(80)}`),
      "    rules:",
      "      - { path: rules/house.md, note: \"house rules\" }",
      "    skills:",
      "      - { skill: superpowers:test-driven-development, when: \"before the first edit\" }",
      "      - { skill: demo:zed, policy: recommended }",
      "  debugger:",
      "    invariants: |",
      "      Demo debugging rule.",
    ] : [
      "agents_per_phase:",
      "  business_analysis: demo-ba",
      "  development: demo-dev",
      "  qa: demo-qa",
      "  documentation: demo-docs",
    ]),
    "post_pipeline_checks:",
    '  - "echo plugin-check"',
    "",
  ].join("\n"));
  if (roleExpertise) write(join(plug, "rules", "house.md"), "# house rules\n");
  write(join(plug, "agents", "demo-ba.md"), "---\nname: demo-ba\nmodel: opus\n---\n");
  write(join(plug, "agents", "demo-dev.md"), "---\nname: demo-dev\nmodel: sonnet\n---\n");
  write(join(plug, "workflows", "demo-flow.yaml"), recipe ?? [
    "name: demo-flow",
    "phases:",
    "  - business_analysis",
    "  - development",
    "  - parallel:",
    "      - qa",
    "      - documentation",
    "caps:",
    "  max_total_cost_usd: 20",
    "",
  ].join("\n"));
  write(join(core, "config", "models", "claude.yaml"), [
    "provider: anthropic",
    "pipeline_tiers: [opus, sonnet, haiku, fable]",
    "cache_write_multipliers:",
    "  ephemeral_5m: 1.25",
    "estimation_baselines:",
    "  opus:   { input: 30,  cache_read: 670000, cache_write: 93000, output: 1125 }",
    "  sonnet: { input: 25,  cache_read: 725000, cache_write: 73000, output: 1230 }",
    "  haiku:  { input: 195, cache_read: 820000, cache_write: 51000, output: 30 }",
    "models:",
    "  - tag: opus",
    "    model_id: m-opus",
    "    pricing: { input: 5, cached_input: 0.5, output: 25 }",
    "  - tag: sonnet",
    "    model_id: m-sonnet",
    "    pricing: { input: 3, cached_input: 0.3, output: 15 }",
    "  - tag: haiku",
    "    model_id: m-haiku",
    "    pricing: { input: 1, cached_input: 0.1, output: 5 }",
    "",
  ].join("\n"));
  write(join(plug, "runtime-dependencies.json"), { dependencies: [] });

  // The core plugin is a real participant, not scaffolding: it owns the model registry, and it
  // is the `vanilla` foundation every stack profile falls back to for an unclaimed phase.
  write(join(core, "manifest.yaml"), [
    "kind: foundation", "stack: vanilla", "priority: 0", "aspects: [vanilla]",
    "detect:", '  any: ["*"]', "hosts_aspects: all",
    "agents_per_phase:",
    "  documentation: core-docs",
    "  business_analysis: business-analyst",
    "  development: developer",
    "  qa: qa-engineer",
    "on_demand_agents: [debugger, project-researcher]",
    "",
  ].join("\n"));
  write(join(core, "agents", "developer.md"), "---\nname: developer\nmodel: sonnet\n---\n");
  write(join(core, "runtime-dependencies.json"), { dependencies: [] });

  write(join(cfg, "settings.json"), { enabledPlugins: { "demo@m": true, "sdlc@m": true } });
  write(join(cfg, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "demo@m": [{ scope: "user", installPath: plug, version: "1.0.0" }],
      "sdlc@m": [{ scope: "user", installPath: core, version: "1.0.0" }],
    },
  });

  write(join(proj, "marker.txt"), "detect me\n");
  if (frameworks) write(join(proj, "deps.txt"), "com.example:alpha:1.0\ncom.example:beta:1.0\n");
  if (localYaml) write(join(proj, ".sdlc", "sdlc.local.yaml"), localYaml);
  if (modelJson) write(join(proj, ".sdlc", "model.local.json"), modelJson);

  const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("add", "-A"); g("commit", "-qm", "seed");
  g("update-ref", "refs/remotes/origin/main", "HEAD");

  // Two ordinary source changes, so no skip-rule fires and the plan stays full.
  write(join(proj, "src.txt"), Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
  g("add", "-A"); g("commit", "-qm", "work");

  return { dir, cfg, proj, plug, core, env: { HOME: dir, CLAUDE_CONFIG_DIR: cfg } };
}

/**
 * A consumer that has installed NOTHING: a fresh config dir, no registry, no cache — and a host
 * that loaded this plugin without exporting `CLAUDE_PLUGIN_ROOT`. That is `claude plugin eval`
 * (issue #173), and it is also a bare `node tools/resolve/cli.mjs` against a checkout.
 */
function bareWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-bare-"));
  const proj = join(dir, "project");
  write(join(proj, "README.md"), "# demo\n");

  const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("add", "-A"); g("commit", "-qm", "seed");
  g("update-ref", "refs/remotes/origin/main", "HEAD");

  // A diff big enough that no skip-rule trims the recipe — the preview must be the full six.
  write(join(proj, "src.txt"), Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
  g("add", "-A"); g("commit", "-qm", "work");

  return { dir, proj, env: { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, "cfg") } };
}

test("a registered install is never displaced by the checkout, however partial it is", () => {
  // Two definitions of "the consumer has an install" must not disagree. `resolveSdlcRoot`'s
  // registry branch additionally requires config/models.json; gating the self root on that alone
  // let a PARTIAL sdlc entry keep its place in discovery while self-referential reads moved to
  // whatever checkout was executing — two trees, one run, and a checkout announced to a consumer
  // that never loaded it. The registry either lists this plugin or it does not.
  const w = bareWorld();
  try {
    const partial = join(w.dir, "partial-install");
    write(join(partial, "README.md"), "an install that lost its config/\n");
    write(join(w.dir, "cfg", "plugins", "installed_plugins.json"), {
      version: 2,
      plugins: { "sdlc@m": [{ scope: "user", installPath: partial, version: "2.4.1" }] },
    });
    const { warnings } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.deepEqual(
      warnings.filter((x) => /loaded from a path/.test(x)), [],
      "the consumer's own entry stands; repairing it is /sdlc:doctor's job, not a silent swap",
    );
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("issue #173: with nothing installed and nothing exported, the checkout resolves its own plan", () => {
  // The regression this guards: every registry-keyed discovery was blind to the tree the code
  // was running from, so the run halted with "Workflow 'default' not found. Available: (none)"
  // while default.yaml sat next to the code printing it. Under `claude plugin eval` that halt
  // hit every should-fire case of plugins/sdlc/evals/.
  const w = bareWorld();
  try {
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.equal(halt, null, "the recipe is found in the tree the code is executing from");
    assert.equal(plan.stack.primary_profile, "vanilla");
    assert.equal(plan.workflow.name, "default");
    assert.equal(plan.workflow.resolved_phases.length, 6);
    assert.ok(plan.dry_run.expected_total > 0, "config/models.json resolves from that same tree");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("issue #176: the recipe the request names is the recipe the plan prices", () => {
  // The defect: "would the docs-only workflow fit under its cost cap?" resolved `default` — six
  // phases and a $16.00 cap — and answered the cap question for a pipeline nobody asked about.
  // `docs-only` carries `match.config_only`, a condition on the DIFF, so auto-selection can never
  // reach it from prose; naming it is the explicit request, and tier 1b is where that lands.
  const w = bareWorld();
  try {
    const { plan, halt, prints } = resolvePlan({
      cwd: w.proj,
      args: "Would the docs-only SDLC workflow for 'Document the growth log screen' fit under its cost cap? --dry-run",
      env: w.env,
    });
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "docs-only");
    assert.equal(plan.workflow.tier, "named_in_prose");
    assert.deepEqual(plan.workflow.resolved_phases.map((p) => p.name), ["documentation"]);
    assert.ok(
      prints.some((p) => p.includes("🧭 Recipe 'docs-only' named in the request")),
      "the substitution the old behaviour made silently is now announced",
    );
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the plan carries the recipe names a consumer could name", () => {
  const w = bareWorld();
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    for (const name of ["default", "docs-only", "hotfix", "bugfix", "refactor", "analysis", "testing", "debug"]) {
      assert.ok(plan.workflow.available.includes(name), `'${name}' is discoverable and must be listed`);
    }
    assert.deepEqual(plan.workflow.available, [...plan.workflow.available].sort(), "sorted, so it is stable to diff");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("end to end: detection, profile, workflow and cap resolve into one plan", () => {
  const w = world();
  try {
    const { plan, halt, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.stack.primary_profile, "demo");
    assert.equal(plan.workflow.name, "demo-flow");
    assert.equal(plan.workflow.tier, "profile_default", "the manifest's own workflow: is the fallback tier");
    assert.deepEqual(plan.workflow.resolved_phases.map((p) => p.name ?? "parallel"), ["business_analysis", "development", "parallel"]);
    assert.equal(plan.cost_cap, 20);
    assert.equal(plan.cost_cap_source, "recipe");
    assert.deepEqual(plan.profile.post_pipeline_checks, ["echo plugin-check"]);
    assert.ok(prints.some((p) => p.includes("workflow: demo-flow")));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("project overrides reach the plan, and the cap override is announced", () => {
  const w = world({
    localYaml: [
      "post_pipeline_checks:",
      '  - "echo project-check"',
      "cost_caps:",
      "  demo-flow: 3.5",
      "extra_phase_prompts:",
      "  development: |",
      "    Project rule: use the local runner.",
      "",
    ].join("\n"),
    modelJson: { default: "haiku" },
  });
  try {
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.deepEqual(plan.profile.post_pipeline_checks, ["echo project-check"], "REPLACE, not append");
    assert.equal(plan.cost_cap, 3.5);
    assert.equal(plan.cost_cap_source, "project:demo-flow");
    assert.match(plan.profile.phase_prompts_injection.development, /Project rule: use the local runner\./);
    assert.equal(plan.models.default, "haiku");
    assert.ok(prints.some((p) => p.includes("Cost cap overridden")));
    assert.ok(prints.some((p) => p.includes("Model tier overrides")));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Issue #238 / ADR-0039: an override that keeps a foundation-shipped gate binds the token to the
// foundation the override replaces — the plan must carry the path the orchestrator will run.
test("${CLAUDE_PLUGIN_ROOT} in a project check override binds to the winning foundation", () => {
  const w = world({ localYaml: 'heal_checks:\n  - sh "${CLAUDE_PLUGIN_ROOT}/scripts/gate.sh" compile\n' });
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.deepEqual(plan.profile.heal_checks, [`sh "${w.plug}/scripts/gate.sh" compile`]);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--workflow beats the profile default, and an unknown name halts with the available list", () => {
  const w = world();
  try {
    const missing = resolvePlan({ cwd: w.proj, args: "--workflow=nope", env: w.env });
    assert.equal(missing.plan, null);
    assert.match(missing.halt, /Workflow 'nope' not found/);
    assert.match(missing.halt, /demo-flow/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a schema-invalid recipe halts with the violations, not a stack trace", () => {
  const w = world({ recipe: "name: demo-flow\nphases: []\n" });
  try {
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan, null);
    assert.match(halt, /failed schema validation/);
    assert.match(halt, /'phases' must be a non-empty array/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--dry-run prices every dispatch row, including parallel members", () => {
  const w = world();
  try {
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.equal(plan.dry_run.rows.length, 4, "3 slots, 4 dispatches — the parallel group expands");
    assert.ok(plan.dry_run.expected_total > 0);
    const block = prints.find((p) => p.startsWith("🔎 DRY RUN"));
    assert.ok(block, "the human preview is printed");
    assert.ok(!/\[object Object\]/.test(block), "an agent is never rendered as its mapping object");
    assert.match(block, /Cap: \$20\.00 {2}→ WITHIN/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("headless --dry-run emits the machine line instead of the block", () => {
  const w = world();
  try {
    const { prints } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: { ...w.env, SDLC_NONINTERACTIVE: "true" } });
    const line = prints.find((p) => p.startsWith("{"));
    assert.ok(line, "CI gets one machine-readable line");
    const parsed = JSON.parse(line);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.cap_estimate, "within");
    assert.ok(!prints.some((p) => p.startsWith("🔎 DRY RUN")), "and not the human block as well");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("issue #239: a fresh branch (empty diff) keeps security, and the plan says why", () => {
  const w = world({
    recipe: "name: demo-flow\nphases:\n  - business_analysis\n  - development\n  - security\n",
  });
  try {
    // `git switch -c feat origin/main` seconds before the run: the branch has no commits yet.
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: w.proj, stdio: "ignore" });

    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "Add the purchase screens", env: w.env });
    assert.equal(plan.skip_rules.signals.empty_diff, true);
    assert.deepEqual(plan.skip_rules.applied, []);
    assert.deepEqual(plan.skip_rules.withheld.map((x) => x.phase_kept), ["security"]);
    assert.ok(plan.workflow.resolved_phases.some((p) => p.name === "security"), "security stays in the plan");
    assert.ok(!plan.profile.phase_prompts_injection?.development?.includes("SECURITY-LITE"), "no lite check stands in for it");
    assert.ok(prints.some((p) => p.startsWith("🛡️ Skip-rules withheld:") && p.includes("diff against origin/main is empty")));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("issue #239: a 'fix' request on a fresh branch is not routed to a size-bounded recipe", () => {
  const w = bareWorld();
  try {
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: w.proj, stdio: "ignore" });
    // "crash" also matches `debug`, which runs no security: the held-back bugfix must not hand it the tie.
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "Fix crash in the purchase flow --dry-run", env: w.env });
    assert.equal(plan.workflow.name, "default", "the run falls back to the full pipeline");
    assert.ok(plan.workflow.resolved_phases.some((p) => p.name === "security"), "security runs, as it did under bugfix");
    assert.ok(prints.some((p) => /Auto-select withheld 'bugfix'/.test(p)), "and the plan names what it held back");
    assert.ok(prints.some((p) => /Skip-rules withheld: lightweight-no-db/.test(p)), "the dry run carries it too");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a skip-rule removes a phase and says so, once", () => {
  const w = world({
    recipe: "name: demo-flow\nphases:\n  - business_analysis\n  - development\n  - security\n",
  });
  try {
    // A tiny diff with no migrations and no sensitive paths fires lightweight-no-db.
    execFileSync("git", ["rm", "-q", "src.txt"], { cwd: w.proj, stdio: "ignore" });
    execFileSync("git", ["commit", "-qm", "shrink"], { cwd: w.proj, stdio: "ignore" });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: w.proj, stdio: "ignore" });
    writeFileSync(join(w.proj, "tiny.txt"), "one line\n");
    execFileSync("git", ["add", "-A"], { cwd: w.proj, stdio: "ignore" });
    execFileSync("git", ["commit", "-qm", "tiny"], { cwd: w.proj, stdio: "ignore" });

    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok(plan.skip_rules.applied.some((a) => a.phase_skipped === "security"));
    assert.ok(!plan.workflow.resolved_phases.some((p) => p.name === "security"), "the skipped phase leaves the plan");
    assert.equal(prints.filter((p) => p.startsWith("✂️")).length, 1);
    assert.match(plan.profile.phase_prompts_injection.development, /SECURITY-LITE MODE/, "skipping security owes the developer a check");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a disabled plugin drops out of detection entirely", () => {
  const w = world();
  try {
    write(join(w.cfg, "settings.json"), { enabledPlugins: { "demo@m": false, "sdlc@m": true } });
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    // vanilla still detects (its rule is `*`), but the demo recipe went with the plugin, so the
    // run cannot be planned — a disabled foundation must not quietly keep supplying its workflow.
    assert.equal(plan, null);
    assert.match(halt, /not found/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("every warning reaches prints[], because prints[] is the orchestrator's only obligation", () => {
  // Review finding 3 on #121: `warnings[]` was a sibling channel the caller wrote to stderr in
  // non-JSON mode only — and the orchestrator always invokes with --json. A project whose
  // sdlc.local.yaml failed to parse therefore ran on plugin defaults with nothing said.
  const w = world({ localYaml: "post_pipeline_checks:\n\t- broken tab\n" });
  try {
    const { plan, prints, warnings } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    const parseWarning = warnings.find((x) => x.includes("Failed to parse .sdlc/sdlc.local.yaml"));
    assert.ok(parseWarning, "the unparseable override file is reported");
    assert.ok(prints.includes(parseWarning), "and it is in the channel that actually reaches the user");
    assert.deepEqual(plan.profile.post_pipeline_checks, ["echo plugin-check"], "the run continues on plugin defaults");
    for (const x of warnings) assert.ok(prints.includes(x), `warning not echoed: ${x}`);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the stack banner is printed on an ordinary run", () => {
  const w = world();
  try {
    const { prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    const banner = prints.find((p) => p.startsWith("🎯 Active stack profiles:"));
    assert.ok(banner, "without it the user cannot tell a wrong detection from a right one");
    assert.match(banner, /primary: {2}demo \(priority 300, from demo\/manifest\.yaml\)/);
    assert.match(banner, /forced via --stack: no/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("profile_source is the winning foundation's manifest, not the workflow recipe's origin", () => {
  const w = world();
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan.stack.profile_source, "demo/manifest.yaml");
    assert.equal(plan.stack.priority, 300, "the key map promises priority, so the plan must carry it");
    assert.equal(plan.workflow.origin, "plugin", "recipe provenance keeps its own field");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--stack forces the profile, and an unknown one halts instead of falling back to vanilla", () => {
  const w = world();
  try {
    const forced = resolvePlan({ cwd: w.proj, args: "--stack=vanilla --workflow=demo-flow", env: w.env });
    assert.equal(forced.halt, null);
    assert.equal(forced.plan.stack.primary_profile, "vanilla", "demo detects at priority 300 and is overridden anyway");
    assert.equal(forced.plan.stack.forced, true);

    const bogus = resolvePlan({ cwd: w.proj, args: "--stack=cobol", env: w.env });
    assert.equal(bogus.plan, null);
    assert.match(bogus.halt, /--stack=cobol: no installed foundation declares that stack/);
    assert.match(bogus.halt, /demo, vanilla/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- ADR-0021: agents live in the core; foundations carry expertise -------------------------

test("role_expertise reaches the plan as absolute rule paths and pre-rendered prompt blocks", () => {
  const w = world({ roleExpertise: true });
  try {
    const { plan, halt, warnings } = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.equal(halt, null);
    assert.deepEqual(warnings.filter((x) => /agents_per_phase/.test(x)), [], "an expertise-only foundation earns no deprecation warning");
    assert.equal(plan.stack.profile_dir, w.plug, "the directory the rule paths were resolved against");
    assert.deepEqual(plan.profile.agents_per_phase.development, { demo: "developer" }, "the core agent, fanned out over the foundation's aspect");

    // The merged `role_expertise` map is NOT emitted. It is the unrendered input to the blocks
    // below, and measuring one real run showed nothing reads it: 17,910 of the plan JSON's 54,746
    // characters — a third of everything the orchestrator carries at start — for a key whose only
    // documented consumer was a telemetry field Step 5 never wrote. What was in force is already
    // recorded by `primary_profile`, `additive_profiles` and `plugin_version`.
    assert.ok(!("role_expertise" in plan.profile),
      "the rendered blocks are the contract; the map they were rendered from is not carried");

    const dev = plan.profile.prompt_blocks.developer;
    assert.match(dev.expertise, /^Stack expertise for developer \(demo\):\nDemo house rule: never block main\./);
    assert.ok(dev.expertise.includes(`- ${join(w.plug, "rules", "house.md")} — house rules`));
    assert.match(dev.skills, /^Skills for this role/);
    assert.match(dev.skills, /\n- MANDATORY — invoke `superpowers:test-driven-development` — before the first edit\./);
    assert.ok(dev.skills.indexOf("MANDATORY") < dev.skills.indexOf("RECOMMENDED"), "mandatory rows first");

    // The development phase runs two passes (3b-special) and only the second one implements, so
    // the resolver renders both framings and the orchestrator picks per pass. Same rows, same
    // order; the planning text carries no live mandate for a pass that cannot meet one.
    assert.match(dev.skills_planning, /^Skills mandated for the implementation pass/);
    assert.match(dev.skills_planning, /\n- `superpowers:test-driven-development` \(mandatory\) — before the first edit$/m);
    assert.ok(!/MANDATORY — invoke `/.test(dev.skills_planning),
      "3b-1a-mandatory-skill counts this token; the planning pass must owe nothing by it");

    assert.ok("debugger" in plan.profile.prompt_blocks, "on-demand agents get a block too — the expertise command serves them");
    assert.equal(plan.profile.prompt_blocks["qa-engineer"].skills_planning,
      plan.profile.prompt_blocks["qa-engineer"].skills,
      "a role with nothing to mandate has nothing to plan for either — both null");
    assert.equal(plan.profile.prompt_blocks["qa-engineer"].expertise, null, "a role the stack says nothing about gets no header");
    assert.ok(plan.dry_run.rows.every((r) => !/^demo-/.test(r.agent)), "every dispatch row names a core agent");

    // PR-4: the compliance denominator. The orchestrator must not re-derive which agents got a
    // block (ADR-0015) — the resolver states it, and only for roles that actually got one.
    const scoped = plan.profile.expertise_block_agents;
    assert.ok(Array.isArray(scoped), "the plan states the scope rather than leaving it to be counted");
    assert.ok(scoped.includes("developer"), "developer has an expertise block");
    assert.ok(!scoped.includes("qa-engineer"), "a role with a null block is out of scope, not a silent failure");
    assert.deepEqual(scoped, [...scoped].sort(), "stable order — it lands in telemetry and in diffs");
    // Review finding 1 on #146. On-demand agents get a block in `prompt_blocks` so the
    // `expertise --role` command can serve them, but the orchestrator pastes nothing for them —
    // they fetch it themselves. Counting them would make `/sdlc:aar` in the same session an
    // expected dispatch that can never match, failing a fully compliant run.
    for (const onDemand of ["debugger", "devops", "cicd", "aar-analyst", "project-researcher"]) {
      assert.ok(!scoped.includes(onDemand),
        `${onDemand} runs on demand and is never handed a pasted block — it cannot be in the denominator`);
    }
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a foundation still binding its own roster is ignored, and said so where the user can see it", () => {
  const w = world();
  try {
    const { prints, plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok(prints.some((p) => /WARN: foundation 'demo' declares agents_per_phase — ignored \(ADR-0021\)/.test(p)),
      prints.join("\n"));
    assert.equal(plan.profile.agents_per_phase.business_analysis, "business-analyst",
      "the core roster wins; the foundation's binding contributes nothing");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a recipe phase that resolves to no agent is warned about, not crashed on", () => {
  const w = world({ recipe: "name: demo-flow\nphases:\n  - business_analysis\n  - review\n  - development\n" });
  try {
    const { plan, warnings } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok(plan, "the run still plans — the orchestrator's 3a skips the phase");
    assert.ok(warnings.some((x) => /WARN: phase 'review' in workflow 'demo-flow' has no agent bound/.test(x)), warnings.join("\n"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("resolveExpertise serves an on-demand agent one block, refuses an unknown role, and is empty on vanilla", () => {
  const w = world({ roleExpertise: true });
  try {
    const dbg = resolveExpertise({ cwd: w.proj, args: "", env: w.env, role: "debugger" });
    assert.equal(dbg.ok, true);
    assert.equal(dbg.stack, "demo");
    assert.match(dbg.block, /^Stack expertise for debugger \(demo\):\nDemo debugging rule\./);
    assert.equal(dbg.skills_block, null);

    const dev = resolveExpertise({ cwd: w.proj, args: "", env: w.env, role: "developer" });
    assert.ok(dev.block.includes(join(w.plug, "rules", "house.md")));
    assert.match(dev.skills_block, /MANDATORY — invoke `superpowers:test-driven-development`/);

    const bogus = resolveExpertise({ cwd: w.proj, args: "", env: w.env, role: "bogus" });
    assert.equal(bogus.ok, false);
    assert.match(bogus.error, /unknown role 'bogus'/);
    assert.match(bogus.error, /known: .*debugger.*developer/);

    const vanilla = resolveExpertise({ cwd: w.proj, args: "--stack=vanilla", env: w.env, role: "developer" });
    assert.equal(vanilla.ok, true);
    assert.equal(vanilla.block, null, "nothing to say — the caller prints the 'no stack expertise' line");
    assert.equal(vanilla.stack, "vanilla");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("every core role resolves, and a name only the ignored foundation roster mentioned does not", () => {
  // The valid set is exactly what carries a prompt block: dispatched ∪ core. Now that a
  // foundation's roster is ignored (ADR-0021 PR-3), nothing it names is dispatched, so
  // `demo-dev` is not a role — and saying so is the point: the project has to be migrated, and a
  // silent success here would hide that from the person running the command.
  const w = world();   // the demo foundation still binds demo-ba / demo-dev / demo-qa / demo-docs
  try {
    const core = resolveExpertise({ cwd: w.proj, args: "", env: w.env, role: "developer" });
    assert.equal(core.ok, true, core.error);
    const stale = resolveExpertise({ cwd: w.proj, args: "", env: w.env, role: "demo-dev" });
    assert.equal(stale.ok, false, "a name no longer dispatched is not a role");
    assert.match(stale.error, /unknown role 'demo-dev'/);

    const { plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok("developer" in plan.profile.prompt_blocks, "every core role carries a block");
    assert.ok(!("demo-dev" in plan.profile.prompt_blocks), "and nothing else does");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a config naming an agent that does not exist is reported in prints, and the run continues", () => {
  const w = world({
    localYaml: [
      "extensions:", "  skills:",
      '    - skill: "acme:x"', "      agents: [android-developer]",
      '    - skill: "acme:y"', "      agents: [developer]",
      "",
    ].join("\n"),
    modelJson: { agents: { "android-ba": "opus" } },
  });
  try {
    const { plan, prints, warnings } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok(plan, "an un-migrated config degrades, it never stops the run");
    assert.deepEqual(plan.profile.extension_skills.map((r) => r.skill), ["acme:y"]);
    assert.deepEqual(plan.models.agents, {}, "the unknown key is dropped, the rest of the file survives");
    for (const w2 of warnings) assert.ok(prints.includes(w2), `warning not echoed: ${w2}`);
    assert.ok(prints.some((p) => /extensions\.skills\[0\] targets unknown agent 'android-developer'/.test(p)), prints.join("\n"));
    assert.ok(prints.some((p) => /model\.local\.json names unknown agent 'android-ba'/.test(p)), prints.join("\n"));
    assert.ok(prints.some((p) => /run \/sdlc:doctor/.test(p)), "the report names the command that fixes it");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("cli.mjs expertise --role prints the block, exits 2 on an unknown role, and says so on vanilla", () => {
  const w = world({ roleExpertise: true });
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc", "tools", "resolve", "cli.mjs");
  const run = (argv) => {
    try {
      return { code: 0, out: execFileSync("node", [cli, ...argv], { cwd: w.proj, env: { ...process.env, ...w.env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) { return { code: e.status, out: String(e.stdout ?? ""), err: String(e.stderr ?? "") }; }
  };
  try {
    const dev = run(["expertise", "--role", "developer"]);
    assert.equal(dev.code, 0);
    assert.match(dev.out, /^Stack expertise for developer \(demo\):/m);
    assert.match(dev.out, /Skills for this role/);

    const json = run(["expertise", "--role", "debugger", "--json"]);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.out);
    assert.equal(parsed.ok, true);
    assert.match(parsed.block, /^Stack expertise for debugger/);

    const bogus = run(["expertise", "--role", "bogus"]);
    assert.equal(bogus.code, 2);
    assert.match(bogus.err, /unknown role 'bogus'/);

    const vanilla = run(["expertise", "--role", "developer", "--stack=vanilla"]);
    assert.equal(vanilla.code, 0);
    assert.match(vanilla.out, /^no stack expertise for developer \(stack: vanilla\)$/m);

    const researcher = run(["expertise", "--role", "project-researcher", "--stack=vanilla"]);
    assert.equal(researcher.code, 0);
    assert.match(researcher.out, /^no stack expertise for project-researcher \(stack: vanilla\)$/m);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- 0-blocks: `plan --json --digest` keeps the start window at one resolve call ---------------

const RESOLVE_CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc", "tools", "resolve", "cli.mjs");
const runPlan = (w, argv) => JSON.parse(execFileSync("node", [RESOLVE_CLI, "plan", ...argv], {
  cwd: w.proj, env: { ...process.env, ...w.env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}));

const OWED = ["roots", "deps_preflight", "availability_flags", "stack", "skip_rules", "workflow", "models",
              "cost_cap", "cost_cap_source", "headless", "plugin_version", "brief", "worktree_guard", "docs_repo", "run_id"];

test("--digest prints a small plan whole, so blocks need no extra call per dispatch", () => {
  const w = world({ roleExpertise: true });
  try {
    const full = runPlan(w, ["--json", "add a thing"]);
    const digest = runPlan(w, ["--json", "--digest", "add a thing"]);
    assert.equal(full.plan_file, undefined, "--json alone keeps its envelope unchanged");
    assert.ok(JSON.stringify(full).length <= INLINE_LIMIT, "the fixture plan must be small, or this test measures the other branch");
    assert.equal(digest.plan_file, null);
    const { run_id: digestRun, ...digestRest } = digest.plan;
    const { run_id: fullRun, ...fullRest } = full.plan;
    assert.deepEqual(digestRest, fullRest);
    assert.ok(digestRun && fullRun && digestRun !== fullRun, "each fresh invocation mints its own run_id");
    assert.ok(digest.plan.profile.prompt_blocks.developer?.expertise, "the fixture must render a block, or this test proves nothing");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a large plan goes to plan_file; the digest carries every CONTEXT key and no blocks or file lists", () => {
  const w = world({ roleExpertise: true });
  const dir = mkdtempSync(join(tmpdir(), "sdlc-planfile-"));
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    envelope.plan.skip_rules.signals.changed_files = Array.from({ length: 500 }, (_, i) => `src/file-${i}.kt`);
    const out = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });

    for (const owed of OWED) assert.ok(owed in out.plan, `the key map owes CONTEXT.${owed}; the digest does not carry it`);
    assert.ok(!("prompt_blocks" in out.plan.profile), "the blocks are read one agent at a time, never inline");
    assert.ok(!("changed_files" in out.plan.skip_rules.signals), "an unbounded file list would overflow the inline limit again");
    assert.deepEqual(out.plan.skip_rules.applied, envelope.plan.skip_rules.applied);
    assert.match(out.prints.at(-1), /^WARN: the plan digest is \d+ characters, over the 0-character inline budget/);

    assert.equal(dirname(out.plan_file), planFileDir(dir));
    assert.deepEqual(JSON.parse(readFileSync(out.plan_file, "utf8")), envelope);

    const second = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    assert.notEqual(second.plan_file, out.plan_file, "a second run in the same checkout never overwrites the first run's blocks");
    assert.ok(existsSync(out.plan_file) && existsSync(second.plan_file));
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan files older than a week are pruned on the next write", () => {
  const w = world({ roleExpertise: true });
  const dir = mkdtempSync(join(tmpdir(), "sdlc-planfile-"));
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    const first = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    utimesSync(first.plan_file, old, old);
    const second = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    assert.ok(!existsSync(first.plan_file), "an abandoned run's file does not accumulate");
    assert.ok(existsSync(second.plan_file));
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed prune after a successful write is not reported as a failed write", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const w = world({ roleExpertise: true });
  const dir = mkdtempSync(join(tmpdir(), "sdlc-planfile-"));
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    const first = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    chmodSync(planFileDir(dir), 0o300);
    const second = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    chmodSync(planFileDir(dir), 0o700);
    assert.ok(second.plan_file && existsSync(second.plan_file), "the write succeeded, so the run gets its file");
    assert.ok(!second.prints.some((p) => /could not write the plan file/.test(p)));
    assert.ok(existsSync(first.plan_file));
  } finally {
    try { chmodSync(planFileDir(dir), 0o700); } catch { /* never created */ }
    rmSync(w.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end to end: a plan over the inline budget prints a digest and a plan_file the block command reads", () => {
  const w = world({ roleExpertise: true, expertisePad: 300 });
  const tmp = join(w.dir, "tmp");
  mkdirSync(tmp);
  // An isolated tmpdir: this run must neither touch nor prune the developer's real plan files.
  const isolated = { ...w, env: { ...w.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } };
  let file = null;
  try {
    const full = runPlan(w, ["--json", "add a thing"]);
    assert.ok(JSON.stringify(full).length > INLINE_LIMIT, "the padded fixture must exceed the budget, or this test measures the other branch");
    const digest = runPlan(isolated, ["--json", "--digest", "add a thing"]);
    file = digest.plan_file;
    assert.ok(file && existsSync(file));
    assert.ok(realpathSync(file).startsWith(realpathSync(tmp)), "the plan file lands in the tmpdir the run was given");
    assert.ok(JSON.stringify(digest).length <= INLINE_LIMIT, "the digest itself fits");
    assert.ok(!("prompt_blocks" in digest.plan.profile));
    const out = execFileSync("node", [RESOLVE_CLI, "block", "--from", file, "--agent", "developer", "--part", "expertise"], { encoding: "utf8" });
    assert.equal(out, `${full.plan.profile.prompt_blocks.developer.expertise}\n`);
  } finally {
    if (file) rmSync(file, { force: true });
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("a halt or a deps abort never writes a plan file and never prints blocks", () => {
  const w = world({ roleExpertise: true });
  const dir = mkdtempSync(join(tmpdir(), "sdlc-planfile-"));
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    const halted = digestEnvelope({ ...envelope, ok: false, halt: "❌ blocked" }, { cwd: w.proj, limit: 0, dir });
    assert.equal(halted.plan_file, null);
    assert.ok(!("prompt_blocks" in halted.plan.profile));
    assert.equal(halted.halt, "❌ blocked");
    const nothing = digestEnvelope({ ...envelope, plan: null, ok: false, halt: "❌ no recipe" }, { cwd: w.proj, limit: 0, dir });
    assert.equal(nothing.plan, null);
    assert.equal(nothing.plan_file, null);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("digest --from recovers CONTEXT from a spilled output file and points block at it", () => {
  const w = world({ roleExpertise: true });
  const spilled = join(w.dir, "tool-results.txt");
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    writeFileSync(spilled, JSON.stringify(envelope));
    const r = JSON.parse(execFileSync("node", [RESOLVE_CLI, "digest", "--from", spilled], { encoding: "utf8" }));
    assert.deepEqual(r.prints, envelope.prints);
    for (const owed of OWED) assert.ok(owed in r.plan, `digest --from drops CONTEXT.${owed}`);
    assert.ok(!("prompt_blocks" in r.plan.profile));
    assert.equal(r.plan_file, spilled, "the spilled file still holds the blocks");
    assert.deepEqual(digestFrom(join(w.dir, "missing.txt")).code, 1);

    const digestOnly = join(w.dir, "digest-spill.txt");
    writeFileSync(digestOnly, JSON.stringify({ ...r, plan_file: "/run/plan.json" }));
    assert.equal(digestFrom(digestOnly).envelope.plan_file, "/run/plan.json", "a spilled digest keeps pointing at its run's plan_file");

    const run = (...a) => JSON.parse(execFileSync("node", [RESOLVE_CLI, "digest", "--from", digestOnly, ...a], { encoding: "utf8" }));
    const printsHalf = run("--section", "prints");
    const contextHalf = run("--section=context");
    assert.deepEqual(printsHalf.prints, envelope.prints);
    assert.ok(!("plan" in printsHalf));
    assert.ok(!("warnings" in printsHalf), "warnings is a subset of prints[]; repeating it only grows the half");
    for (const owed of OWED) assert.ok(owed in contextHalf.plan, `--section context drops CONTEXT.${owed}`);
    assert.equal(contextHalf.plan_file, "/run/plan.json");
    assert.ok(!("prints" in contextHalf));
    assert.ok(JSON.stringify(printsHalf).length + JSON.stringify(contextHalf).length <= JSON.stringify(r).length + 200,
      "the halves recover an oversized digest only if each is smaller than the whole");
    assert.equal(digestFrom(digestOnly, { section: "bogus" }).code, 2);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("plan_file lives in a private 0700 directory, is 0600, and refuses a directory someone else can write", { skip: process.platform === "win32" }, () => {
  const w = world({ roleExpertise: true });
  const dir = mkdtempSync(join(tmpdir(), "sdlc-planfile-"));
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    const out = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    assert.equal(statSync(dirname(out.plan_file)).mode & 0o777, 0o700);
    assert.equal(statSync(out.plan_file).mode & 0o777, 0o600);

    rmSync(dirname(out.plan_file), { recursive: true, force: true });
    mkdirSync(dirname(out.plan_file), { mode: 0o777 });
    chmodSync(dirname(out.plan_file), 0o777);
    const unsafe = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir });
    assert.equal(unsafe.plan_file, null, "a shared-writable directory is never trusted with the plan");
    assert.match(unsafe.prints.at(-1), /not private to this user/);
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plan_file write failure keeps the plan whole and inline, and says so in prints[]", () => {
  const w = world({ roleExpertise: true });
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    const out = digestEnvelope(envelope, { cwd: w.proj, limit: 0, dir: join(w.dir, "does", "not", "exist") });
    assert.equal(out.plan_file, null);
    assert.deepEqual(out.plan, envelope.plan, "the blocks must still reach the orchestrator");
    assert.match(out.prints.at(-1), /^WARN: could not write the plan file/);
    assert.ok(out.warnings.includes(out.prints.at(-1)));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--digest on --dry-run writes nothing and prints no blocks", () => {
  const w = world({ roleExpertise: true });
  try {
    const r = runPlan(w, ["--json", "--digest", "--dry-run", "add a thing"]);
    assert.equal(r.ok, true);
    assert.equal(r.plan_file, null);
    assert.ok(!("prompt_blocks" in r.plan.profile));
    assert.ok(r.plan.dry_run, "the preview still renders");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("cli.mjs block prints each block in its own marked section, or one raw with --part", () => {
  const w = world({ roleExpertise: true });
  const file = join(w.dir, "plan.json");
  const runBlock = (argv) => {
    try {
      return { code: 0, out: execFileSync("node", [RESOLVE_CLI, "block", ...argv], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) { return { code: e.status, out: String(e.stdout ?? ""), err: String(e.stderr ?? "") }; }
  };
  try {
    const envelope = runPlan(w, ["--json", "add a thing"]);
    writeFileSync(file, JSON.stringify(envelope));
    const blocks = envelope.plan.profile.prompt_blocks;
    const b = blocks.developer;
    const marked = (e, k) => `${BLOCK_MARKERS.expertise}\n${e ?? ""}\n${BLOCK_MARKERS.skills}\n${k ?? ""}\n`;

    const dev = runBlock(["--from", file, "--agent", "developer"]);
    assert.equal(dev.code, 0);
    assert.equal(dev.out, marked(b.expertise, b.skills));
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--planning"]).out, marked(b.expertise, b.skills_planning));
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--part", "skills"]).out, `${b.skills}\n`);
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--part", "bogus"]).code, 2);
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--part=skills"]).out, `${b.skills}\n`, "--part=VALUE is the CLI's other flag form");
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--part"]).code, 2, "a bare --part is an error, never the full marked output");
    assert.equal(runBlock(["--from", file, "--agent", "developer", "--part="]).code, 2);

    const bare = Object.keys(blocks).find((a) => !blocks[a]?.expertise);
    assert.ok(bare, "the fixture must bind an agent with no expertise, or the empty-section case goes untested");
    const empty = runBlock(["--from", file, "--agent", bare]);
    assert.equal(empty.code, 0);
    assert.equal(empty.out, marked(null, blocks[bare]?.skills));

    const unknown = runBlock(["--from", file, "--agent", "bogus"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /unknown agent 'bogus'/);
    assert.equal(runBlock(["--from", join(w.dir, "missing.json"), "--agent", "developer"]).code, 1);
    assert.equal(blocksFrom(file, "developer").text, dev.out.replace(/\n$/, ""));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the orchestrator's Step 0 asks for the digest and reads blocks with the block command", () => {
  const skill = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)),
    "..", "..", "..", "plugins", "sdlc", "skills", "pipeline-orchestrator", "SKILL.md"), "utf8");
  assert.match(skill, /resolve\/cli\.mjs" plan --json --digest "\$ARGUMENTS"/);
  assert.match(skill, /resolve\/cli\.mjs" block --from "<plan_file>" --agent "\{agent\}"/);
  assert.match(skill, /resolve\/cli\.mjs" digest --from "<the tool-results path>"/);
  for (const marker of Object.values(BLOCK_MARKERS)) assert.ok(skill.includes(marker), `0-blocks must show the ${marker} marker`);
  assert.ok(!/realpath docs\/plans/.test(skill), "Step 2a no longer runs its own detection commands");
  assert.ok(!/prompt_blocks\["\{agent\}"\]/.test(skill), "no jq read of the blocks remains");
});

// ---- worktree guard: Step 2a's rule, computed by the resolver ------------------------------------

test("worktree_guard is active only in a harness worktree whose docs/plans points outside it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-guard-"));
  try {
    const main = join(dir, "main");
    mkdirSync(join(main, "docs", "plans"), { recursive: true });
    const wt = join(dir, "main-wt", ".claude", "worktrees", "feat");
    mkdirSync(join(wt, "docs"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: wt });
    symlinkSync(join(main, "docs", "plans"), join(wt, "docs", "plans"));

    const guarded = detectWorktreeGuard(wt);
    assert.equal(guarded.active, true, JSON.stringify(guarded));
    assert.match(renderWorktreeGuardPrint(guarded), /^⚠️ Worktree guard: docs\/plans resolves outside this worktree/);

    rmSync(join(wt, "docs", "plans"));
    assert.equal(detectWorktreeGuard(wt).active, false, "no docs/plans yet: Step 2 creates a plain one");
    mkdirSync(join(wt, "docs", "plans"));
    assert.equal(detectWorktreeGuard(wt).active, false, "docs/plans inside the worktree is not guarded");
    assert.equal(renderWorktreeGuardPrint(detectWorktreeGuard(wt)), null);

    execFileSync("git", ["init", "-q"], { cwd: main });
    assert.equal(detectWorktreeGuard(main).active, false, "outside .claude/worktrees/ nothing is guarded");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the plan carries worktree_guard for the key map", () => {
  const w = world();
  try {
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.worktree_guard.active, false);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- docs_repo: the plan states the docs-repo worktree facts and hands the guard over ------------

function docsFixture() {
  const w = world();
  const fx = makeFixture({ docsPath: "docs-site" });
  mkdirSync(join(fx.clone, ".sdlc"), { recursive: true });
  writeFileSync(join(fx.clone, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs-site\n");
  writeFileSync(join(fx.clone, "marker.txt"), "detect me\n");
  fx.git(fx.clone, "add", "marker.txt");
  fx.git(fx.clone, "commit", "-q", "-m", "chore: marker");
  const wt = join(fx.clone, ".worktrees", "feat-x");
  fx.git(fx.clone, "worktree", "add", "--no-track", wt, "-b", "feat-x", "main");
  const common = join(fx.clone, ".git");
  const state = (over = {}) => writeState(common, "feat-x", { branch: "feat-x", stage: "in-progress", worktree: wt, docs_path: "docs-site", runs: [], history: [], ...over });
  const plan = (cwd, args = "") => resolvePlan({ cwd, args, env: w.env });
  const done = () => { fx.cleanup(); rmSync(w.dir, { recursive: true, force: true }); };
  return { fx, wt, w, state, plan, done };
}

test("a managed worktree reports docs_repo.managed and keeps the guard (inactive with a plain docs/plans)", () => {
  const d = docsFixture();
  try {
    d.state();
    const { plan, halt, prints } = d.plan(d.wt);
    assert.equal(halt, null);
    const dr = plan.docs_repo;
    assert.equal(dr.enabled, true);
    assert.equal(dr.path, "docs-site");
    assert.equal(dr.branch, "feat-x");
    assert.equal(dr.stage, "in-progress");
    assert.equal(dr.worktree, realpathSync(d.wt));
    assert.equal(dr.managed, true);
    assert.equal(dr.in_main_checkout, false);
    assert.equal(dr.worktrees_dir, ".worktrees");
    assert.deepEqual(dr.can_start_run, { ok: true });
    assert.ok(dr.rules.includes(`${realpathSync(d.wt)}/docs-site`) && dr.rules.includes(`git -C "${realpathSync(d.wt)}" add -A -- . ':(exclude)docs-site'`) && dr.rules.includes("docs: <slug>"), dr.rules);
    assert.match(dr.rules, /never push the docs branch/);
    assert.match(dr.rules, /origin\/main/);
    assert.match(dr.rules, /code base branch: origin\/main/);
    assert.equal(dr.plans_ignored, true);
    assert.equal(dr.plans_tracked, false);
    assert.equal(dr.state_worktree, null);
    assert.equal(plan.worktree_guard.active, false);
    assert.ok(prints.some((l) => /^📚 Docs repo: docs-site · branch feat-x · stage in-progress · managed worktree$/.test(l)), prints.join("\n"));
  } finally { d.done(); }
});

test("docs_repo is null and the guard unchanged when docs_repo is not configured", () => {
  const w = world();
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan.docs_repo, null);
    assert.equal(plan.worktree_guard.active, false);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a project without docs_repo sees no docs_repo lines, even with a malformed sdlc.local.yaml (R71 M7)", () => {
  const w = world();
  try {
    const clean = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(clean.plan.docs_repo, null);
    assert.ok(!clean.prints.some((l) => l.startsWith("📚") || l.includes("docs_repo")), clean.prints.join("\n"));
    mkdirSync(join(w.proj, ".sdlc"), { recursive: true });
    writeFileSync(join(w.proj, ".sdlc", "sdlc.local.yaml"), "cost_cap: [oops\n");
    const bad = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.ok(bad.prints.some((l) => l.startsWith("⚠️ Failed to parse .sdlc/sdlc.local.yaml")), bad.prints.join("\n"));
    assert.ok(!bad.prints.some((l) => l.startsWith("📚") || l.includes("WARN: docs_repo")), bad.prints.join("\n"));
    assert.equal(bad.plan.docs_repo, null);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a docs_repo project with a yaml typo keeps exactly one docs_repo parse warning (R72 N2)", () => {
  const w = world();
  try {
    mkdirSync(join(w.proj, ".sdlc"), { recursive: true });
    writeFileSync(join(w.proj, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs-site\ncost_cap: [oops\n");
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan.docs_repo, null);
    assert.ok(prints.some((l) => l.startsWith("⚠️ Failed to parse .sdlc/sdlc.local.yaml")), prints.join("\n"));
    assert.equal(prints.filter((l) => /^WARN: docs_repo: .*could not be parsed.*docs_repo disabled/.test(l)).length, 1, prints.join("\n"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a disabled docs_repo config surfaces its warnings as plan WARN lines", () => {
  const w = world();
  try {
    mkdirSync(join(w.proj, ".sdlc"), { recursive: true });
    writeFileSync(join(w.proj, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs/plans\n");
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan.docs_repo, null);
    assert.ok(prints.some((l) => /^WARN: docs_repo: .*overlaps docs\/plans/.test(l)), prints.join("\n"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a past-the-point-of-no-return stage reports can_start_run.ok false", () => {
  const d = docsFixture();
  try {
    d.state({ stage: "docs-pushed" });
    const dr = d.plan(d.wt, "--dry-run").plan.docs_repo;
    assert.equal(dr.stage, "docs-pushed");
    assert.equal(dr.can_start_run.ok, false);
    assert.match(dr.can_start_run.reason, /point of no return/);
    assert.equal(dr.managed, true);
  } finally { d.done(); }
});

test("an unmanaged non-main worktree is reported unmanaged so the orchestrator can adopt it", () => {
  const d = docsFixture();
  try {
    const dr = d.plan(d.wt).plan.docs_repo;
    assert.equal(dr.managed, false);
    assert.equal(dr.stage, null);
    assert.equal(dr.in_main_checkout, false);
    assert.deepEqual(dr.can_start_run, { ok: true });
    d.state({ worktree: join(d.fx.clone, ".worktrees", "elsewhere") });
    assert.equal(d.plan(d.wt, "--dry-run").plan.docs_repo.managed, false, "state pointing at another worktree is not ours");
    d.state({ stage: "cleaned" });
    const cleaned = d.plan(d.wt).plan.docs_repo;
    assert.equal(cleaned.managed, false, "a cleaned state is not live");
    assert.equal(cleaned.state_worktree, null, "a cleaned state records no competing worktree");
  } finally { d.done(); }
});

test("docs_repo.worktrees_dir carries the configured directory", () => {
  const d = docsFixture();
  try {
    writeFileSync(join(d.fx.clone, ".sdlc", "sdlc.local.yaml"), "docs_repo:\n  path: docs-site\nworktrees_dir: wt/tasks\n");
    assert.equal(d.plan(d.fx.clone, "--dry-run").plan.docs_repo.worktrees_dir, "wt/tasks");
  } finally { d.done(); }
});

test("the main checkout reports in_main_checkout and is never managed; detached HEAD has no branch", () => {
  const d = docsFixture();
  try {
    const main = d.plan(d.fx.clone, "--dry-run").plan.docs_repo;
    assert.equal(main.in_main_checkout, true);
    assert.equal(main.managed, false);
    d.fx.git(d.wt, "checkout", "-q", "--detach");
    const det = d.plan(d.wt, "--dry-run").plan.docs_repo;
    assert.equal(det.branch, null);
    assert.equal(det.managed, false);
  } finally { d.done(); }
});

test("an unreadable land state degrades to a refusal, never a throw", () => {
  const d = docsFixture();
  try {
    d.state();
    writeFileSync(join(d.fx.clone, ".git", "sdlc", "land", "feat-x.json"), "{not json");
    const { plan, prints } = d.plan(d.wt, "--dry-run");
    assert.equal(plan.docs_repo.enabled, true);
    assert.equal(plan.docs_repo.managed, false);
    assert.equal(plan.docs_repo.can_start_run.ok, false);
    assert.match(plan.docs_repo.can_start_run.reason, /land state/);
    assert.ok(prints.some((l) => /^WARN: docs_repo: .*land state/.test(l)));
  } finally { d.done(); }
});

// ---- docs_repo start HALTs: pure plan checks in the resolver's halt channel (R69 M2, I2) -------------

test("docs_repo in the main checkout halts with the setup command and the real path to continue in", () => {
  const d = docsFixture();
  try {
    const { plan, halt } = d.plan(d.fx.clone, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: runs happen in a task worktree, not the main checkout\./);
    assert.ok(halt.includes("/sdlc:land setup feat/add-dark-mode"), halt);
    assert.ok(halt.includes(join(realpathSync(d.fx.clone), ".worktrees", "feat-add-dark-mode")), halt);
  } finally { d.done(); }
});

test("docs_repo on a detached HEAD halts", () => {
  const d = docsFixture();
  try {
    d.fx.git(d.wt, "checkout", "-q", "--detach");
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: detached HEAD — check out a branch, then re-run\.$/);
  } finally { d.done(); }
});

test("docs_repo halts when the land state refuses a new run, naming the status command", () => {
  const d = docsFixture();
  try {
    d.state({ stage: "docs-pushed" });
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: cannot start a run on feat-x: .*point of no return/);
    assert.ok(halt.includes("Check: /sdlc:land status feat-x"), halt);
  } finally { d.done(); }
});

test("docs_repo halts on an active worktree guard (D31) and never hands the guard over", () => {
  const d = docsFixture();
  try {
    const hw = join(d.fx.clone, ".claude", "worktrees", "feat-y");
    d.fx.git(d.fx.clone, "worktree", "add", "--no-track", hw, "-b", "feat-y", "main");
    mkdirSync(join(d.fx.clone, "docs", "plans"), { recursive: true });
    mkdirSync(join(hw, "docs"), { recursive: true });
    symlinkSync(join(d.fx.clone, "docs", "plans"), join(hw, "docs", "plans"));
    writeState(join(d.fx.clone, ".git"), "feat-y", { branch: "feat-y", stage: "in-progress", worktree: hw, docs_path: "docs-site", runs: [], history: [] });
    const { plan, halt } = d.plan(hw, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: docs\/plans must be a plain git-ignored directory in the task worktree \(D31\)/);
    const dry = d.plan(hw, "--dry-run");
    assert.equal(dry.halt, null);
    assert.equal(dry.plan.worktree_guard.active, true);
    assert.equal(dry.plan.docs_repo.managed, true);
  } finally { d.done(); }
});

test("docs_repo halts on a symlinked docs/plans in any task worktree, not only a harness one (D31)", () => {
  const d = docsFixture();
  try {
    d.state();
    mkdirSync(join(d.fx.clone, "docs", "plans"), { recursive: true });
    mkdirSync(join(d.wt, "docs"), { recursive: true });
    symlinkSync(join(d.fx.clone, "docs", "plans"), join(d.wt, "docs", "plans"));
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: docs\/plans must be a plain git-ignored directory in the task worktree \(D31\)/);
    assert.ok(halt.includes(realpathSync(join(d.fx.clone, "docs", "plans"))), halt);
    assert.match(halt, /Replace the docs\/plans link with a plain directory/);
    assert.doesNotMatch(halt, /sdlc:doctor/);
    const dry = d.plan(d.wt, "--dry-run");
    assert.equal(dry.halt, null);
    assert.equal(dry.plan.worktree_guard.active, false, "the harness guard is untouched outside .claude/worktrees/");
    assert.equal(dry.plan.docs_repo.plans_outside, realpathSync(join(d.fx.clone, "docs", "plans")));
    rmSync(join(d.wt, "docs", "plans"));
    symlinkSync(join(d.wt, "plans-real"), join(d.wt, "docs", "plans"));
    mkdirSync(join(d.wt, "plans-real"));
    assert.match(d.plan(d.wt, "Add dark mode").halt ?? "", /\(D31\)/, "a symlink is refused even when it points inside the worktree");
    rmSync(join(d.wt, "docs", "plans"));
    mkdirSync(join(d.wt, "docs", "plans"));
    const plain = d.plan(d.wt, "Add dark mode");
    assert.equal(plain.halt, null);
    assert.equal(plain.plan.docs_repo.plans_outside, null);
  } finally { d.done(); }
});

test("a git-tracked docs/plans (the legacy committed symlink, D36) halts pointing to /sdlc:doctor", () => {
  const d = docsFixture();
  try {
    d.state();
    mkdirSync(join(d.fx.clone, "docs", "plans"), { recursive: true });
    writeFileSync(join(d.fx.clone, "docs", "plans", "legacy.md"), "legacy\n");
    d.fx.git(d.fx.clone, "add", "-f", "docs/plans/legacy.md");
    d.fx.git(d.fx.clone, "commit", "-q", "-m", "legacy: run records tracked in the main checkout");
    mkdirSync(join(d.wt, "docs"), { recursive: true });
    symlinkSync(join(d.fx.clone, "docs", "plans"), join(d.wt, "docs", "plans"));
    d.fx.git(d.wt, "add", "docs/plans");
    d.fx.git(d.wt, "commit", "-q", "-m", "legacy: committed docs/plans symlink");
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /\(D31\)/);
    assert.match(halt, /tracked by git/);
    assert.match(halt, /\/sdlc:doctor/);
    assert.match(halt, /migrate-runs/);
  } finally { d.done(); }
});

test("docs_repo halts when docs/plans is not git-ignored on the worktree's branch (R71 I1)", () => {
  const d = docsFixture();
  try {
    d.state();
    writeFileSync(join(d.wt, ".gitignore"), ".worktrees/\n");
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: add \/docs\/plans\/ to \.gitignore on feat-x \(D31\)/);
    const dry = d.plan(d.wt, "--dry-run");
    assert.equal(dry.halt, null);
    assert.equal(dry.plan.docs_repo.plans_ignored, false);
  } finally { d.done(); }
});

test("docs_repo halts when run records under docs/plans are tracked on the branch, even if ignored (R72)", () => {
  const d = docsFixture();
  try {
    d.state();
    mkdirSync(join(d.wt, "docs", "plans", "old-run"), { recursive: true });
    writeFileSync(join(d.wt, "docs", "plans", "old-run", "_brief.md"), "old\n");
    d.fx.git(d.wt, "add", "-f", "docs/plans/old-run/_brief.md");
    d.fx.git(d.wt, "commit", "-q", "-m", "legacy: tracked run record");
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /^⛔ docs_repo: docs\/plans is tracked by git on feat-x \(D31\)/);
    assert.ok(halt.includes("git rm -r --cached docs/plans") && halt.includes("/sdlc:doctor"), halt);
    const dry = d.plan(d.wt, "--dry-run");
    assert.equal(dry.halt, null);
    assert.equal(dry.plan.docs_repo.plans_tracked, true);
    assert.equal(dry.plan.docs_repo.plans_ignored, true);
  } finally { d.done(); }
});

test("a feature worktree still carrying the committed docs/plans symlink after the main checkout migrated is told to merge the base branch", () => {
  const d = docsFixture();
  try {
    d.state();
    const target = join(d.fx.root, "legacy-plans");
    mkdirSync(target, { recursive: true });
    mkdirSync(join(d.wt, "docs"), { recursive: true });
    symlinkSync(target, join(d.wt, "docs", "plans"));
    d.fx.git(d.wt, "add", "-f", "docs/plans");
    d.fx.git(d.wt, "commit", "-q", "-m", "legacy: committed docs/plans symlink");
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.match(halt, /merge/i);
    assert.match(halt, /origin\/main/);
    assert.doesNotMatch(halt, /\/sdlc:doctor/);
  } finally { d.done(); }
});

test("docs_repo halts when the branch's live state records another worktree (R71 M4)", () => {
  const d = docsFixture();
  try {
    const elsewhere = join(d.fx.clone, ".worktrees", "elsewhere");
    d.state({ worktree: elsewhere });
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(plan, null);
    assert.equal(halt, `⛔ docs_repo: state for feat-x records worktree ${elsewhere}; /sdlc:land status feat-x`);
    assert.equal(d.plan(d.wt, "--dry-run").plan.docs_repo.state_worktree, elsewhere);
  } finally { d.done(); }
});

test("a block-policy dependency is reported before a docs_repo start halt", () => {
  const d = docsFixture();
  try {
    write(join(d.w.plug, "runtime-dependencies.json"), { dependencies: [
      { name: "missing-plugin", policy: "block", skills_used: ["missing-plugin:skill"], install_command: ["/plugin install missing-plugin"] },
    ] });
    const r = d.plan(d.fx.clone, "Add dark mode");
    assert.equal(r.deps_abort, true);
    assert.ok(r.halt && !r.halt.includes("⛔ docs_repo"), r.halt);
  } finally { d.done(); }
});

test("--dry-run skips every docs_repo start halt", () => {
  const d = docsFixture();
  try {
    const { plan, halt } = d.plan(d.fx.clone, "--dry-run Add dark mode");
    assert.equal(halt, null);
    assert.equal(plan.docs_repo.in_main_checkout, true);
  } finally { d.done(); }
});

test("a fresh unmanaged worktree on a branch does not halt: the orchestrator adopts it", () => {
  const d = docsFixture();
  try {
    const { plan, halt } = d.plan(d.wt, "Add dark mode");
    assert.equal(halt, null);
    assert.equal(plan.docs_repo.managed, false);
  } finally { d.done(); }
});

test("config left in the pre-rename location is reported, not read", () => {
  // The rename to <project>/.sdlc/ ships with no fallback read, on purpose —
  // an alias layer is the shape ADR-0021 §5 deleted after six defects. But a
  // silent rename is its own defect: this cap would simply stop applying and
  // the run would look normal. So the old location is NOTICED and named, and
  // the value is still not read from it.
  const w = world();
  try {
    write(join(w.proj, ".claude", "sdlc.local.yaml"), "cost_caps:\n  '*': 0.5\n");
    const { plan, warnings, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });

    const hit = warnings.filter((x) => /still in the old location/.test(x));
    assert.equal(hit.length, 1, `the stale file was not reported: ${JSON.stringify(warnings)}`);
    assert.match(hit[0], /\.claude\/sdlc\.local\.yaml/);
    assert.match(hit[0], /sdlc:doctor/);
    assert.ok(prints.some((x) => /still in the old location/.test(x)), "prints[] is the orchestrator's only obligation");

    assert.equal(plan.cost_cap, 20, "the override was read from a location nothing reads any more");
    assert.equal(plan.cost_cap_source, "recipe");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a project with no legacy files says nothing about them", () => {
  const w = world({ localYaml: "cost_caps:\n  '*': 2\n" });
  try {
    const { plan, warnings } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(warnings.filter((x) => /old location/.test(x)).length, 0);
    assert.equal(plan.cost_cap, 2, "the new location IS read");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// Issue #164, end to end and against the REAL plugin — the repro from the report, reduced to a
// test. An empty config dir plus `CLAUDE_PLUGIN_ROOT=<checkout>/plugins/sdlc` is what
// `--plugin-dir`, `claude plugin eval` and every development checkout look like from in here.
// Before the fix this halted at "Workflow 'default' not found. Available: (none)" while
// default.yaml sat next to the code printing the halt.
test("a path-loaded plugin resolves its own manifest, recipes and dependencies", () => {
  const SDLC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc");
  const dir = mkdtempSync(join(tmpdir(), "sdlc-pathload-"));
  try {
    const proj = join(dir, "project");
    write(join(proj, "src.txt"), "seed\n");
    const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "t");
    g("add", "-A"); g("commit", "-qm", "seed");
    g("update-ref", "refs/remotes/origin/main", "HEAD");

    // No installed_plugins.json, no cache: the registry every discovery keys off is empty.
    const env = { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, "cfg"), CLAUDE_PLUGIN_ROOT: SDLC };
    const { plan, halt } = resolvePlan({ cwd: proj, args: '"Add dark mode" --dry-run', env });

    assert.equal(halt, null, "the plugin that ships `vanilla` and default.yaml must not report neither");
    assert.equal(plan.stack.primary_profile, "vanilla");
    assert.equal(plan.workflow.name, "default");
    assert.ok(plan.workflow.resolved_phases.length > 0);
    assert.deepEqual(Object.keys(plan.deps_preflight), ["superpowers"],
      "runtime-dependencies.json is read through the same registry, so it went missing with the rest");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an explicit --stack=vanilla resolves under a path load", () => {
  // The other face of the same defect: "no installed foundation declares that stack" for a stack
  // that ships in the plugin doing the reporting.
  const SDLC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc");
  const dir = mkdtempSync(join(tmpdir(), "sdlc-pathload-"));
  try {
    const proj = join(dir, "project");
    mkdirSync(proj, { recursive: true });
    const env = { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, "cfg"), CLAUDE_PLUGIN_ROOT: SDLC };
    const { plan, halt } = resolvePlan({ cwd: proj, args: '"Add dark mode" --stack=vanilla --dry-run', env });
    assert.equal(halt, null);
    assert.equal(plan.stack.primary_profile, "vanilla");
    assert.equal(plan.stack.forced, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Review of #166, finding 1 — and the half of it that the manifest layer alone does not cover.
//
// Disabling the installed copy in settings.json before running the checkout is the natural setup,
// and the replacement inherits the registered key, so the `false` followed it. Fixing only
// loadInstalledManifests still left discoverRecipes and the dependency preflight vetoing, which
// halts the run just as dead: "Workflow 'default' not found. Available: (none)", the original bug.
test("an enabledPlugins veto does not disable a path load — recipes and deps included", () => {
  const SDLC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc");
  const dir = mkdtempSync(join(tmpdir(), "sdlc-pathload-"));
  try {
    const cfg = join(dir, "cfg");
    const cached = join(cfg, "plugins", "cache", "agentic-sdlc", "sdlc", "2.4.0");
    write(join(cached, "manifest.yaml"), "kind: foundation\nstack: vanilla\npriority: 0\ndetect:\n  any: [\"*\"]\n");
    write(join(cfg, "settings.json"), { enabledPlugins: { "sdlc@agentic-sdlc": false } });
    write(join(cfg, "plugins", "installed_plugins.json"), {
      version: 2,
      plugins: { "sdlc@agentic-sdlc": [{ scope: "user", installPath: cached, version: "2.4.0" }] },
    });

    const proj = join(dir, "project");
    mkdirSync(proj, { recursive: true });
    const env = { HOME: dir, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PLUGIN_ROOT: SDLC };
    const { plan, halt, warnings } = resolvePlan({ cwd: proj, args: '"Add dark mode" --dry-run', env });

    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "default", "the recipe lives in the path-loaded tree, past the veto");
    assert.deepEqual(Object.keys(plan.deps_preflight), ["superpowers"]);
    assert.ok(warnings.some((w) => w.includes("is loaded from a path")), "and the displaced copy is named");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Issue #168 — `commands/start.md` promises "Combine with --dry-run to preview what would be
// skipped without dispatching anything". It previewed a full run instead: caps.mjs had every
// resumed branch (⏩ rows, $0 pricing, exclusion from the loop/heal/gate arithmetic) and plan.mjs
// never passed `resumedDone`, so none of it was reachable from the CLI.

/** A resumable run: a real workspace under docs/plans/<slug>/.checkpoint with the given statuses. */
function withCheckpoints(slug, statuses) {
  const SDLC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc");
  const dir = mkdtempSync(join(tmpdir(), "sdlc-resume-"));
  const proj = join(dir, "project");
  const cp = join(proj, "docs", "plans", slug, ".checkpoint");
  mkdirSync(cp, { recursive: true });
  for (const [unit, status] of Object.entries(statuses)) write(join(cp, `${unit}.json`), { status });
  const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  write(join(proj, "f.txt"), "seed\n");
  g("add", "-A"); g("commit", "-qm", "seed");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  return { dir, proj, cp, env: { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, "cfg"), CLAUDE_PLUGIN_ROOT: SDLC } };
}

test("--resume --dry-run prices only the phases that would actually be dispatched", () => {
  const w = withCheckpoints("add-dark-mode", {
    business_analysis: "completed", "development-vanilla": "completed", qa: "completed", security: "skipped",
  });
  try {
    const args = '"Add dark mode" --resume --dry-run --no-skip-rules';
    const { plan, halt } = resolvePlan({ cwd: w.proj, args, env: w.env });
    assert.equal(halt, null);

    const resumed = plan.dry_run.rows.filter((r) => r.resumed);
    assert.deepEqual(resumed.map((r) => r.phase), ["business_analysis", "development", "qa", "security"],
      "a `skipped` checkpoint is as terminal as a `completed` one");
    assert.equal(resumed[1].aspect, "vanilla", "the aspect row matched its on-disk `development-vanilla` id");
    assert.ok(resumed.every((r) => r.est === 0), "a resumed row costs nothing to redo");
    assert.equal(plan.dry_run.reenter_at, "remediation");
    assert.equal(plan.dry_run.resume_slug, "add-dark-mode");

    // The number that matters: the estimate is the cost to FINISH.
    const full = resolvePlan({ cwd: w.proj, args: '"Add dark mode" --dry-run --no-skip-rules', env: w.env });
    assert.ok(plan.dry_run.expected_total < full.plan.dry_run.expected_total / 4,
      `resumed ${plan.dry_run.expected_total} must be far below the full ${full.plan.dry_run.expected_total}`);
    assert.equal(full.plan.dry_run.resumed, undefined, "a run that is not resuming grows no resume keys");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the human preview marks resumed phases and names the re-entry point", () => {
  const w = withCheckpoints("add-dark-mode", { business_analysis: "completed" });
  try {
    const { prints } = resolvePlan({ cwd: w.proj, args: '"Add dark mode" --resume --dry-run --no-skip-rules', env: w.env });
    const preview = prints.join("\n");
    assert.match(preview, /⏭ Resume: add-dark-mode/);
    assert.match(preview, /Re-entering at: development/);
    assert.match(preview, /⏩ business_analysis {3}→ skipped \(resumed from checkpoint\) {3}\$0\.00/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the headless dry-run line carries resumed and reenter_at", () => {
  const w = withCheckpoints("add-dark-mode", { business_analysis: "completed", "development-vanilla": "completed" });
  try {
    const env = { ...w.env, SDLC_NONINTERACTIVE: "true" };
    const { prints } = resolvePlan({ cwd: w.proj, args: '"Add dark mode" --resume --dry-run --no-skip-rules', env });
    const line = JSON.parse(prints[prints.length - 1]);
    assert.equal(line.resumed, true);
    assert.equal(line.reenter_at, "qa");
    assert.equal(line.dry_run, true);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a --resume whose workspace does not exist says so instead of showing a full run as a resume", () => {
  // Step 2 generates the slug from $ARGUMENTS in prose, so a model's slug and this function's can
  // differ. Silently previewing a full run is the failure this issue is about; a WARN is not.
  const w = withCheckpoints("add-dark-mode", { business_analysis: "completed" });
  try {
    const { plan, warnings } = resolvePlan({ cwd: w.proj, args: '"Something else entirely" --resume --dry-run --no-skip-rules', env: w.env });
    assert.ok(warnings.some((x) => /--resume: no checkpoints at docs\/plans\/something-else-entirely/.test(x)));
    assert.ok(plan.dry_run.rows.every((r) => !r.resumed));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--resume=<slug> is exact and beats the derived slug", () => {
  const w = withCheckpoints("explicit-slug", { business_analysis: "completed" });
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: '"Totally different words" --resume=explicit-slug --dry-run --no-skip-rules', env: w.env });
    assert.equal(plan.dry_run.resume_slug, "explicit-slug");
    assert.equal(plan.dry_run.rows[0].resumed, true);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("resolveResume is inert without --resume, and slugifies by Step 2's rule", () => {
  assert.equal(resolveResume({ args: '"Add dark mode" --dry-run' }).requested, false);
  const r = resolveResume({ cwd: "/nonexistent", args: '"Add Dark Mode, now!" --resume --dry-run' });
  assert.equal(r.slug, "add-dark-mode-now");
  assert.equal(r.done.size, 0);
});

// Findings from the review of #171.

test("a --resume that resumed nothing is not reported as a resume", () => {
  // Gating the output on the FLAG rather than on what was resumed dressed an unchanged full-run
  // preview up as a resumed one: `⏭ Resume: … 0 of 6 complete` beside the full estimate, and
  // `{"resumed":true}` in the headless line for a CI consumer to misread.
  const w = withCheckpoints("add-dark-mode", { business_analysis: "completed" });
  try {
    const args = '"Something else entirely" --resume --dry-run --no-skip-rules';
    const { plan, prints, warnings } = resolvePlan({ cwd: w.proj, args, env: w.env });
    assert.ok(warnings.some((x) => /no checkpoints at/.test(x)), "the warning is still owed");
    assert.equal(plan.dry_run.resumed, undefined);
    assert.equal(plan.dry_run.reenter_at, undefined);
    assert.ok(!prints.join("\n").includes("⏭ Resume:"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a space-separated flag value stays out of the derived slug", () => {
  // `cli.mjs` reads `--mode tree` as two tokens, so a value-stripping rule keyed only on
  // `--flag=value` left "tree" in the description: `--mode tree "Add dark mode"` derived
  // `tree-add-dark-mode` and matched no workspace.
  assert.equal(resolveResume({ cwd: "/nonexistent", args: "--mode tree Add dark mode --resume" }).slug, "add-dark-mode");
  assert.equal(resolveResume({ cwd: "/nonexistent", args: "Add dark mode --skills a,b --resume" }).slug, "add-dark-mode");
});

test("--resume= with an empty slug warns instead of silently doing nothing", () => {
  const r = resolveResume({ cwd: "/nonexistent", args: "Add dark mode --resume= --dry-run" });
  assert.equal(r.requested, true, "a consuming (\\s|$) could not match the trailing '=' and read this as no resume at all");
  assert.equal(r.slug, null);
  assert.ok(r.warnings.some((w) => /empty slug/.test(w)));
});

test("a slug that is a path, not a run name, is refused", () => {
  const r = resolveResume({ cwd: "/nonexistent", args: "--resume=../../elsewhere --dry-run" });
  assert.equal(r.slug, null);
  assert.equal(r.done.size, 0);
  assert.ok(r.warnings.some((w) => /not a run slug/.test(w)));
});

// ---- issue #197: `frameworks.disable` reaches detection, and an unknown key is not silent ----

test("frameworks.disable suppresses a detected framework end to end, injection and all", () => {
  const w = world({ frameworks: true, localYaml: "frameworks:\n  disable: [beta]\n" });
  try {
    const r = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.equal(r.halt, null, r.halt ?? "");
    assert.deepEqual(r.plan.stack.additive_profiles, ["alpha"]);
    assert.deepEqual(r.plan.stack.suppressed_profiles, ["beta"], "telemetry must be able to tell a suppression from a non-detection");
    // The point of suppressing at attachment: the framework's guidance never reaches a prompt.
    const dev = r.plan.profile.phase_prompts_injection.development ?? "";
    assert.match(dev, /ALPHA RULES/);
    assert.doesNotMatch(dev, /BETA RULES/, "a suppressed framework must not enrich any phase");
    assert.ok(r.prints.some((x) => /suppressed: beta \(frameworks\.disable\)/.test(x)), "the banner has to say detection was overridden");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("without the override both contesting frameworks still attach", () => {
  const w = world({ frameworks: true });
  try {
    const r = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.deepEqual(r.plan.stack.additive_profiles, ["alpha", "beta"], "detection-only behaviour is unchanged");
    assert.deepEqual(r.plan.stack.suppressed_profiles, []);
    assert.ok(!r.prints.some((x) => /suppressed/.test(x)));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a disable naming nothing installed warns instead of failing quietly", () => {
  const w = world({ frameworks: true, localYaml: "frameworks:\n  disable: [gamma]\n" });
  try {
    const r = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.deepEqual(r.plan.stack.additive_profiles, ["alpha", "beta"]);
    assert.ok(r.warnings.some((x) => /frameworks\.disable 'gamma'/.test(x)), `got ${JSON.stringify(r.warnings)}`);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a stale frameworks.enable block is reported rather than read as honoured", () => {
  const w = world({ frameworks: true, localYaml: "frameworks:\n  enable: [gamma]\n  disable: [beta]\n" });
  try {
    const r = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.deepEqual(r.plan.stack.additive_profiles, ["alpha"], "the supported half still applies");
    assert.ok(r.warnings.some((x) => /frameworks\.enable is not supported/.test(x)));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("an unknown top-level key in a real sdlc.local.yaml warns on every run", () => {
  const w = world({ localYaml: "skip_phase:\n  - security\n" });
  try {
    const r = resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.ok(r.warnings.some((x) => /unknown key 'skip_phase'/.test(x)), `got ${JSON.stringify(r.warnings)}`);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- ADR-0036: the doctor's read-only dependency view ----------------------------------------

test("resolveDeps: the run's own preflight, read-only — no stamp — with the catalog report and its role impact", () => {
  const w = world({ roleExpertise: true });
  try {
    appendFileSync(join(w.plug, "manifest.yaml"), "skill_sets:\n  - file: skill-sets/cat.yaml\n");
    write(join(w.plug, "skill-sets", "cat.yaml"), [
      "set: cat",
      "source: { homepage: h, synced_at: '2026-09-28' }",
      "categories: {}",
      "skills:",
      "  - { id: sec, upstream_path: s/sec, category: c, summary: s, roles: { developer: { policy: mandatory, when: before editing } } }",
      "",
    ].join("\n"));
    write(join(w.plug, "runtime-dependencies.json"), { dependencies: [
      { name: "cat", kind: "skill-catalog", policy: "warn", skill_set: "skill-sets/cat.yaml", install_command: ["cat add sec"] },
    ] });

    const r = resolveDeps({ cwd: w.proj, env: w.env });
    assert.equal(r.ok, true);
    assert.equal(existsSync(join(w.cfg, ".sdlc-deps-preflight.json")), false, "diagnosing never writes the fast-path stamp");
    assert.equal(r.would_abort_pipeline, false);
    assert.equal(r.hook_tools, null, "without --probe nothing is spawned");
    write(join(w.plug, "hooks", "guard.sh"), "jq -r .a\n");
    const [jq] = resolveDeps({ cwd: w.proj, env: { ...w.env, PATH: "" }, probe: true }).hook_tools;
    assert.equal(jq.status, "missing");
    assert.deepEqual(jq.hooks, ["demo/guard.sh"]);
    assert.equal(r.deps_preflight.cat.policy, "warn");
    const [cat] = r.skill_catalogs;
    assert.deepEqual(cat.assigned_missing, [{ skill: "sec", roles: [{ role: "developer", policy: "mandatory" }] }]);
    assert.deepEqual(cat.remediation.install, ["cat add sec"]);

    resolvePlan({ cwd: w.proj, args: "--dry-run", env: w.env });
    assert.equal(existsSync(join(w.cfg, ".sdlc-deps-preflight.json")), true, "a run still writes it — the control");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("resolveSkillScope audits against the stack the RUN used, not today's detection (ADR-0037)", () => {
  const w = world({ roleExpertise: true });
  try {
    appendFileSync(join(w.plug, "manifest.yaml"), "skill_sets:\n  - file: skill-sets/cat.yaml\n");
    write(join(w.plug, "skill-sets", "cat.yaml"), [
      "set: cat",
      "source: { homepage: h, synced_at: '2026-09-28' }",
      "categories: {}",
      "skills:",
      "  - { id: sec, upstream_path: s/sec, category: c, summary: s, roles: { developer: { when: w } } }",
      "",
    ].join("\n"));
    // The run was forced onto `demo`; detection alone would not pick it (no marker any more).
    rmSync(join(w.proj, "marker.txt"));

    assert.equal(resolveSkillScope({ cwd: w.proj, env: w.env }), null, "detection resolves vanilla, which carries no set");
    assert.deepEqual(resolveSkillScope({ cwd: w.proj, env: w.env, stack: "demo" }), { sec: { set: "cat", roles: ["developer"] } });
    assert.equal(resolveSkillScope({ cwd: w.proj, env: w.env, stack: "gone" }), null, "an unresolvable stack is no audit, never another stack's");
    assert.equal(resolveSkillScope({ cwd: w.proj, env: w.env, stack: "demo --force-preflight" }), null, "a malformed name is not spliced into args");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// --brief: the title feeds recipe auto-selection, the frontmatter supplies slug and language.

function withBrief(title, { slug = "empty-list-crash", extra = [] } = {}) {
  const w = withCheckpoints("unused", {});
  write(join(w.proj, "docs", "briefs", "b.md"), `---\ntitle: ${JSON.stringify(title)}\nslug: ${slug}\nnarrative_language: uk\n---\nBody.\n`);
  const run = (args) => resolvePlan({ cwd: w.proj, args, env: w.env });
  return { w, run };
}

test("--brief: the title drives recipe auto-selection and the frontmatter supplies the slug", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  try {
    const { plan, halt, prints } = run("--brief=docs/briefs/b.md --dry-run");
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "hotfix");
    assert.deepEqual(plan.brief, { path: "docs/briefs/b.md", title: "Hotfix crash on empty list", slug: "empty-list-crash", narrative_language: "uk" });
    assert.ok(prints.includes("📄 Brief: docs/briefs/b.md → slug empty-list-crash, narrative_language uk"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: an explicit --workflow still wins over the title match", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  try {
    const { plan, halt } = run("--brief=docs/briefs/b.md --workflow=docs-only --dry-run");
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "docs-only");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: a title with quotes and parentheses does not break the match", () => {
  const { w, run } = withBrief('Urgent: "empty" list (crash)');
  try {
    const { plan, halt } = run("--brief=docs/briefs/b.md --dry-run");
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "hotfix");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: combining it with a description or --resume halts with the exact copy", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  try {
    const both = run('"Add dark mode" --brief=docs/briefs/b.md --dry-run');
    assert.equal(both.plan, null);
    assert.equal(both.halt, "❌ --brief: use either --brief=<path> or a description, not both");
    const resume = run("--brief=docs/briefs/b.md --resume --dry-run");
    assert.equal(resume.halt, "❌ --brief cannot be combined with --resume (a resumed run already has its _brief.md; use --resume=<slug>)");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: a bad brief halts with its reason", () => {
  const { w, run } = withBrief("x");
  try {
    const r = run("--brief=docs/briefs/missing.md --dry-run");
    assert.equal(r.halt, "❌ --brief=docs/briefs/missing.md: file not found: docs/briefs/missing.md");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: an existing docs/plans/<slug>/ without checkpoints is warned about, not blocked", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  try {
    mkdirSync(join(w.proj, "docs", "plans", "empty-list-crash", ".checkpoint"), { recursive: true });
    writeFileSync(join(w.proj, "docs", "plans", "empty-list-crash", ".checkpoint", "_started_at"), "1\n");
    const { halt, warnings } = run("--brief=docs/briefs/b.md --dry-run");
    assert.equal(halt, null);
    assert.ok(warnings.includes("WARN: --brief: docs/plans/empty-list-crash/ already exists — this run will overwrite its _brief.md"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief: a docs/plans/<slug>/ holding checkpoints halts instead of inheriting them", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  const cp = join(w.proj, "docs", "plans", "empty-list-crash", ".checkpoint");
  try {
    mkdirSync(cp, { recursive: true });
    writeFileSync(join(cp, "development.json"), "{}\n");
    const r = run("--brief=docs/briefs/b.md --dry-run");
    assert.equal(r.plan, null);
    assert.equal(r.halt, "❌ --brief: docs/plans/empty-list-crash/ already holds a run — resume it with --resume=empty-list-crash, or remove that directory to start over");
    assert.ok(existsSync(join(cp, "development.json")), "nothing is deleted automatically");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("--brief with a space or a quoted path resolves the same plan as --brief=<path>", () => {
  const { w, run } = withBrief("Hotfix crash on empty list");
  try {
    const want = run("--brief=docs/briefs/b.md --dry-run");
    assert.equal(want.halt, null);
    for (const args of ["--brief docs/briefs/b.md --dry-run", "--brief='docs/briefs/b.md' --dry-run"]) {
      const r = run(args);
      assert.equal(r.halt, null, args);
      assert.deepEqual(r.plan.brief, want.plan.brief, args);
      assert.equal(r.plan.workflow.name, want.plan.workflow.name, `${args}: the path never reaches recipe matching as description text`);
    }
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("no --brief leaves plan.brief null", () => {
  const w = withCheckpoints("unused", {});
  try {
    const { plan } = resolvePlan({ cwd: w.proj, args: '"Add dark mode" --dry-run', env: w.env });
    assert.equal(plan.brief, null);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the shipped android foundation serves project-researcher a block that points at the vault and :feature: modules", () => {
  const w = world();
  try {
    const android = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "android-foundation");
    cpSync(android, w.plug, { recursive: true });
    const r = resolveExpertise({ cwd: w.proj, args: "--stack=android", env: w.env, role: "project-researcher" });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.stack, "android");
    assert.ok(r.block.includes(".obsidian-vault/"), r.block);
    assert.ok(r.block.includes(":feature:"), r.block);
    assert.equal(r.skills_block, null, "a read-only researcher is handed no mandatory skills");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- orchestration policies (ADR-0045)

const REVIEWED_RECIPE = [
  "name: demo-flow",
  "phases:",
  "  - development",
  "  - name: review",
  "    loop: { return_to: development, max_rounds: 3 }",
  "  - parallel: [security, test]",
  "  - name: remediation",
  "    gate: { after: [security], min_severity: high }",
  "  - qa",
  "caps:",
  "  max_total_cost_usd: 20",
  "",
].join("\n");
const GOAL_YAML = [
  "name: goal",
  "requires_phases: [review, test]",
  "review: { max_rounds: 5, min_severity: low }",
  "test: { max_rounds: 3, require: { failing: 0, uncovered: 0, skipped: 0 }, allow_waived: true }",
  "security: { mode: loop, max_rounds: 3, min_severity: low }",
  "qa: { on_findings: ask }",
  "global: { on_cap: ask, stall_detection: true, cost_cap_multiplier: 2 }",
  "",
].join("\n");

test("policy: no --policy resolves standard, prints nothing new and leaves the phases as the recipe has them", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    const { plan, halt, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.policy.name, "standard");
    assert.equal(plan.policy.tier, "default");
    assert.equal(plan.policy.origin, "builtin", "the fixture core ships no policies/ directory");
    assert.equal(plan.policy.review.max_rounds, 3);
    assert.equal(plan.policy.sources["review.max_rounds"], "recipe");
    assert.equal(plan.workflow.resolved_phases.find((p) => p.name === "review").loop.max_rounds, 3);
    assert.equal(plan.cost_cap, 20);
    assert.ok(!prints.some((p) => /policy:/.test(p)));
    assert.ok(!prints.some((p) => /scaled/.test(p)));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: --policy=goal from the project overrides the recipe, scales the cap and says both", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const { plan, halt, prints } = resolvePlan({ cwd: w.proj, args: "add billing --policy=goal --dry-run", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.policy.name, "goal");
    assert.equal(plan.policy.tier, "--policy");
    assert.equal(plan.policy.origin, "project");
    assert.deepEqual(plan.policy.requires_phases, ["review", "test"]);
    assert.equal(plan.policy.qa.on_findings, "ask");
    assert.equal(plan.workflow.resolved_phases.find((p) => p.name === "review").loop.max_rounds, 5);
    assert.equal(plan.workflow.resolved_phases.find((p) => p.name === "remediation").gate.min_severity, "low");
    assert.equal(plan.cost_cap, 40);
    assert.equal(plan.cost_cap_source, "recipe");
    assert.ok(prints.some((p) => p.startsWith("   policy: goal (project) — review ≤5× blocks ≥low")));
    assert.ok(prints.some((p) => p === "🔧 Cost cap scaled ×2 by policy 'goal': 40 (was 20)"));
    const block = prints.find((p) => p.startsWith("🔎 DRY RUN"));
    assert.match(block, /\| Policy: goal/);
    assert.match(block, /loops ⇄ development, ≤5×/, "the preview prices the policy's rounds, not the recipe's");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: active_policy selects it, and --policy still wins", () => {
  const w = world({ recipe: REVIEWED_RECIPE, localYaml: "active_policy: goal\n" });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const fromConfig = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(fromConfig.plan.policy.name, "goal");
    assert.equal(fromConfig.plan.policy.tier, "active_policy");
    assert.ok(!fromConfig.prints.some((p) => /unknown key 'active_policy'/.test(p)));

    const flag = resolvePlan({ cwd: w.proj, args: "--policy=standard", env: w.env });
    assert.equal(flag.plan.policy.name, "standard");
    assert.equal(flag.plan.cost_cap, 20);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: a recipe without the required phases halts, naming one that qualifies", () => {
  const w = world();
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    write(join(w.proj, ".sdlc", "sdlc-workflows", "reviewed.yaml"), REVIEWED_RECIPE.replace("name: demo-flow", "name: reviewed"));
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "--policy=goal", env: w.env });
    assert.equal(plan, null);
    assert.match(halt, /Policy 'goal' requires phase\(s\) review, test, which workflow 'demo-flow' does not run/);
    assert.match(halt, /Workflows that run them: reviewed/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: an unknown, malformed or valueless policy halts before anything is priced", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    assert.match(resolvePlan({ cwd: w.proj, args: "--policy=nope", env: w.env }).halt, /Policy 'nope' not found/);
    assert.match(resolvePlan({ cwd: w.proj, args: "--policy nope", env: w.env }).halt, /--policy=NAME/);
    write(join(w.proj, ".sdlc", "sdlc-policies", "bad.yaml"), "name: bad\nreview: { max_rounds: 99 }\n");
    const bad = resolvePlan({ cwd: w.proj, args: "--policy=bad", env: w.env });
    assert.match(bad.halt, /Policy 'bad' failed schema validation/);
    assert.match(bad.halt, /review\.max_rounds must be an integer 1–10/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: a non-string active_policy is reported and ignored", () => {
  const w = world({ recipe: REVIEWED_RECIPE, localYaml: "active_policy: [goal]\n" });
  try {
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(plan.policy.name, "standard");
    assert.ok(prints.some((p) => /active_policy must be a policy name/.test(p)));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: --policy with a quoted brief path still resolves both", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    write(join(w.proj, "docs", "briefs", "my brief.md"), "---\ntitle: Add billing\nslug: add-billing\nnarrative_language: en\n---\n\nDo it.\n");
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: '--brief="docs/briefs/my brief.md" --policy=goal', env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.policy.name, "goal");
    assert.ok(plan.brief, "the brief resolved too");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: headless --dry-run names a non-standard policy in the machine line, and omits standard", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const env = { ...w.env, SDLC_NONINTERACTIVE: "true" };
    const goal = JSON.parse(resolvePlan({ cwd: w.proj, args: "--dry-run --policy=goal", env }).prints.find((p) => p.startsWith("{")));
    assert.equal(goal.policy, "goal");
    assert.equal(goal.cap_usd, 40);
    const std = JSON.parse(resolvePlan({ cwd: w.proj, args: "--dry-run", env }).prints.find((p) => p.startsWith("{")));
    assert.equal("policy" in std, false);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: --resume restores the policy the run started with, and refuses a different one", () => {
  const w = world({ recipe: REVIEWED_RECIPE, localYaml: "active_policy: standard\n" });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    write(join(w.proj, "docs", "plans", "add-billing", ".checkpoint", "_run.json"),
      { task_slug: "add-billing", workflow: "demo-flow", policy: "goal", resolved_phases: [{ name: "development", kind: "plain" }] });
    const resumed = resolvePlan({ cwd: w.proj, args: "--resume=add-billing", env: w.env });
    assert.equal(resumed.halt, null);
    assert.equal(resumed.plan.policy.name, "goal");
    assert.equal(resumed.plan.policy.tier, "resume");
    assert.equal(resumed.plan.cost_cap, 40, "the cap keeps the multiplier the run started with");
    assert.match(resolvePlan({ cwd: w.proj, args: "--resume=add-billing --policy=standard", env: w.env }).halt, /started with policy 'goal'/);
    rmSync(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"));
    const gone = resolvePlan({ cwd: w.proj, args: "--resume=add-billing", env: w.env }).halt;
    assert.match(gone, /This run started with policy 'goal'/);
    assert.doesNotMatch(gone, /Omit --policy/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: a required phase removed by skip_phases halts naming the skip", () => {
  const w = world({ recipe: REVIEWED_RECIPE, localYaml: "skip_phases: [review]\n" });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "--policy=goal", env: w.env });
    assert.equal(plan, null);
    assert.match(halt, /Skipped this run: review \(skip_phases\)/);
    assert.doesNotMatch(halt, /Workflows that run them: demo-flow/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: a file whose name: differs from its file name halts", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "strict.yaml"), GOAL_YAML);
    assert.match(resolvePlan({ cwd: w.proj, args: "--policy=strict", env: w.env }).halt, /declares name 'goal'; it must match the file name \('strict'\)/);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("policy: every knob is enforced, so a strict policy resolves without a not-enforced warning", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    write(join(w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const { plan, prints } = resolvePlan({ cwd: w.proj, args: "--policy=goal", env: w.env });
    assert.equal(plan.policy.qa.on_findings, "ask");
    assert.ok(!prints.some((p) => /not act on|not enforced/.test(p)), prints.join("\n"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("run_id: a fresh run gets a new one, a --resume gets the one its _run.json carries", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    const a = resolvePlan({ cwd: w.proj, args: "add billing", env: w.env }).plan.run_id;
    const b = resolvePlan({ cwd: w.proj, args: "add billing", env: w.env }).plan.run_id;
    assert.match(a, /^[0-9a-f-]{36}$/);
    assert.notEqual(a, b, "two fresh runs never share an id, even with the same slug");
    write(join(w.proj, "docs", "plans", "add-billing", ".checkpoint", "_run.json"),
      { task_slug: "add-billing", workflow: "demo-flow", run_id: "11111111-2222-3333-4444-555555555555", resolved_phases: [{ name: "development", kind: "plain" }] });
    assert.equal(resolvePlan({ cwd: w.proj, args: "--resume=add-billing", env: w.env }).plan.run_id, "11111111-2222-3333-4444-555555555555");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("run_id: a dry run mints none, so two previews are identical", () => {
  const w = world({ recipe: REVIEWED_RECIPE });
  try {
    const a = resolvePlan({ cwd: w.proj, args: "add billing --dry-run", env: w.env }).plan;
    const b = resolvePlan({ cwd: w.proj, args: "add billing --dry-run", env: w.env }).plan;
    assert.equal(a.run_id, null);
    assert.deepEqual(a, b);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the shipped goal policy (ADR-0045 PR-3)

/** The real core and android-foundation trees, registered as installs, over an empty or an Android project. */
function shippedWorld({ android }) {
  const dir = mkdtempSync(join(tmpdir(), "sdlc-goal-"));
  const cfg = join(dir, "cfg");
  const proj = join(dir, "project");
  const plugins = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins");
  write(join(cfg, "settings.json"), { enabledPlugins: { "sdlc@m": true, "android-foundation@m": true } });
  write(join(cfg, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "sdlc@m": [{ scope: "user", installPath: join(plugins, "sdlc"), version: "1.0.0" }],
      "android-foundation@m": [{ scope: "user", installPath: join(plugins, "android-foundation"), version: "1.0.0" }],
    },
  });
  write(join(proj, "README.md"), "# demo\n");
  if (android) {
    write(join(proj, "settings.gradle.kts"), 'rootProject.name = "demo"\n');
    write(join(proj, "app", "src", "main", "kotlin", "A.kt"), "package demo\nclass A\n");
  }
  const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("add", "-A"); g("commit", "-qm", "seed");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  write(join(proj, "src.txt"), Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
  g("add", "-A"); g("commit", "-qm", "work");
  return { dir, proj, env: { HOME: dir, CLAUDE_CONFIG_DIR: cfg } };
}

test("goal: on an android-foundation recipe the shipped policy resolves with its decided values and a doubled cap", () => {
  const w = shippedWorld({ android: true });
  try {
    const { plan, halt, prints } = resolvePlan({ cwd: w.proj, args: "add billing --policy=goal --dry-run", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "android-feature");
    assert.equal(plan.policy.name, "goal");
    assert.equal(plan.policy.origin, "plugin");
    assert.deepEqual(plan.policy.requires_phases, ["review", "test"]);
    assert.deepEqual(plan.policy.review, { max_rounds: 5, min_severity: "low" });
    assert.deepEqual(plan.policy.test, { max_rounds: 3, require: { failing: 0, uncovered: 0, skipped: 0 }, allow_waived: true });
    assert.deepEqual(plan.policy.security, { mode: "loop", max_rounds: 3, min_severity: "low" });
    assert.deepEqual(plan.policy.qa, { on_findings: "ask" });
    assert.deepEqual(plan.policy.global, { on_cap: "ask", stall_detection: true, cost_cap_multiplier: 2 });
    assert.equal(plan.workflow.resolved_phases.find((p) => p.name === "review").loop.max_rounds, 5);
    assert.equal(plan.workflow.resolved_phases.find((p) => p.name === "remediation").gate.min_severity, "low");
    const unscaled = resolvePlan({ cwd: w.proj, args: "add billing --dry-run", env: w.env }).plan.cost_cap;
    assert.equal(typeof unscaled, "number");
    assert.equal(plan.cost_cap, 2 * unscaled);
    assert.ok(prints.includes(`🔧 Cost cap scaled ×2 by policy 'goal': ${2 * unscaled} (was ${unscaled})`), prints.join("\n"));
    assert.ok(prints.some((p) => p.startsWith("   policy: goal — review ≤5× blocks ≥low · test ≤3× (failing≤0, uncovered≤0, skipped≤0) · security loop ≤3× ≥low · qa ask")));
    assert.ok(!prints.some((p) => /^WARN: policy 'goal'/.test(p)), "android-feature carries every phase goal tunes");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("goal: on core default the shipped policy refuses with the requires_phases halt, naming the recipes that qualify", () => {
  const w = shippedWorld({ android: false });
  try {
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "add billing --policy=goal --dry-run", env: w.env });
    assert.equal(plan, null);
    assert.match(halt, /^❌ Policy 'goal' requires phase\(s\) review, test, which workflow 'default' does not run\.$/m);
    const listed = /^   Workflows that run them: (.+)$/m.exec(halt)?.[1].split(", ") ?? [];
    assert.ok(listed.includes("android-feature"), halt);
    assert.match(halt, /Pass --workflow=NAME to pick one, or choose another --policy\./);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the triage tier

const TRIAGE_PRINT = "🧭 Triage: 1 fix, cause known, one area → 'quick-fix'. Override with --workflow=NAME.";
const fixBrief = (count = 1) => ["---", "title: Tray thumbnail fades in from empty", "slug: tray-thumb", "narrative_language: en",
  "triage:", "  kind: fix", "  surface: one-area", "  risk: none", "  proof: host", "  fixes:",
  ...Array.from({ length: count }, (_, i) => `    - { id: F-${i + 1}, title: "fix ${i + 1}", cause: known }`),
  "---", "Body.", ""].join("\n");

function triageWorld({ brief = fixBrief(), ...opts } = {}) {
  const w = world(opts);
  const shipped = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc", "workflows", "quick-fix.yaml");
  mkdirSync(join(w.core, "workflows"), { recursive: true });
  cpSync(shipped, join(w.core, "workflows", "quick-fix.yaml"));
  const manifest = join(w.core, "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("  qa: qa-engineer\n",
    "  qa: qa-engineer\n  review: reviewer\n  security: security-analyst\n  remediation: developer\n"));
  write(join(w.proj, "docs", "briefs", "b.md"), brief);
  const run = (args = "") => resolvePlan({ cwd: w.proj, args: `--brief=docs/briefs/b.md ${args}`, env: w.env });
  const saved = (runJson, text = brief) => {
    write(join(w.proj, "docs", "plans", "tray-thumb", "_brief.md"), text);
    if (runJson) write(join(w.proj, "docs", "plans", "tray-thumb", ".checkpoint", "_run.json"), runJson);
    return (args = "") => resolvePlan({ cwd: w.proj, args: `--resume=tray-thumb ${args}`, env: w.env });
  };
  return { w, run, saved, done: () => rmSync(w.dir, { recursive: true, force: true }) };
}

test("triage: a one-fix brief resolves quick-fix, reads the brief as its spec and says so once", () => {
  const t = triageWorld();
  try {
    const { plan, halt, prints } = t.run();
    assert.equal(halt, null);
    assert.equal(plan.workflow.tier, "triage");
    assert.equal(plan.workflow.name, "quick-fix");
    assert.equal(plan.workflow.spec_file, "_brief.md");
    assert.deepEqual(plan.triage, {
      values: { kind: "fix", surface: "one-area", risk: "none", proof: "host", fixes: [{ id: "F-1", title: "fix 1", cause: "known" }] },
      row: 4, recipe: "quick-fix", overridden: false,
    });
    assert.equal(prints.filter((p) => p === TRIAGE_PRINT).length, 1);
  } finally { t.done(); }
});

test("triage: an override keeps the table's choice in the plan, marked, and prints no triage line", () => {
  const t = triageWorld();
  try {
    for (const args of ["--workflow=demo-flow", "--no-auto-workflow"]) {
      const { plan, halt, prints } = t.run(args);
      assert.equal(halt, null, args);
      assert.equal(plan.workflow.name, "demo-flow", args);
      assert.equal(plan.workflow.spec_file, "01-business-analysis.md", args);
      assert.equal(plan.triage.recipe, "quick-fix", args);
      assert.equal(plan.triage.overridden, true, args);
      assert.ok(!prints.some((p) => p.startsWith("🧭 Triage")), args);
    }
    assert.equal(t.run("--workflow=quick-fix").plan.triage.overridden, false, "asking for the same recipe changes nothing");
  } finally { t.done(); }
});

test("triage: too many fixes halt unless the user picked the recipe", () => {
  const t = triageWorld({ brief: fixBrief(6) });
  try {
    const halted = t.run();
    assert.equal(halted.plan, null);
    assert.match(halted.halt, /^❌ --brief: 6 fixes in one brief — the limit is 5\./);
    const { plan, halt } = t.run("--workflow=demo-flow");
    assert.equal(halt, null);
    assert.deepEqual([plan.triage.row, plan.triage.recipe, plan.triage.overridden], [2, null, true]);
  } finally { t.done(); }
});

test("triage: --policy=goal resolves the profile default, which halts when it does not qualify either", () => {
  const good = triageWorld({ recipe: REVIEWED_RECIPE });
  const bad = triageWorld();
  try {
    for (const t of [good, bad]) write(join(t.w.proj, ".sdlc", "sdlc-policies", "goal.yaml"), GOAL_YAML);
    const { plan, halt, prints } = good.run("--policy=goal");
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "demo-flow");
    assert.equal(plan.workflow.tier, "triage");
    assert.deepEqual([plan.triage.row, plan.triage.recipe, plan.triage.overridden], [4, "demo-flow", false]);
    assert.ok(prints.some((p) => p.includes("(policy 'goal' requires test, which 'quick-fix' does not run)")));

    const refused = bad.run("--policy=goal");
    assert.equal(refused.plan, null);
    assert.match(refused.halt, /Policy 'goal' requires phase\(s\) review, test, which workflow 'demo-flow' does not run/);
  } finally { good.done(); bad.done(); }
});

test("triage: --resume restores the recipe the run started with", () => {
  const t = triageWorld();
  try {
    const { plan, halt } = t.saved({ workflow: "demo-flow" })();
    assert.equal(halt, null);
    assert.equal(plan.workflow.name, "demo-flow");
    assert.equal(plan.workflow.tier, "resume");
    assert.deepEqual([plan.triage.row, plan.triage.recipe, plan.triage.overridden], [4, "quick-fix", true]);
  } finally { t.done(); }
});

test("triage: --resume without a usable saved recipe falls through to the table", () => {
  const t = triageWorld();
  try {
    const { plan } = t.saved({ task_slug: "tray-thumb" })();
    assert.equal(plan.workflow.tier, "triage");
    assert.equal(plan.workflow.name, "quick-fix");
  } finally { t.done(); }
});

test("triage: --resume of a run without triage ignores the saved recipe, as before", () => {
  const t = triageWorld();
  try {
    for (const text of ["Plain description.\n", "---\ntitle: x\n---\nBody.\n"]) {
      const { plan, warnings } = t.saved({ workflow: "quick-fix" }, text)();
      assert.equal(plan.workflow.name, "demo-flow");
      assert.equal(plan.workflow.tier, "profile_default");
      assert.equal(plan.triage, null);
      assert.ok(!warnings.some((x) => x.includes("_brief.md")));
    }
  } finally { t.done(); }
});

test("triage: a damaged saved triage is warned about on --resume, in prints too", () => {
  const t = triageWorld();
  try {
    const { plan, prints, warnings } = t.saved({ workflow: "quick-fix" }, fixBrief().replace("risk: none", "risk: low"))();
    assert.equal(plan.triage, null);
    const want = "WARN: --resume: _brief.md: frontmatter `triage.risk` must be one of none, sensitive";
    assert.ok(warnings.includes(want), warnings.join("\n"));
    assert.equal(prints.filter((p) => p === want).length, 1);
  } finally { t.done(); }
});

test("triage: a brief without it, or of another kind, selects as before", () => {
  const plain = fixBrief().replace(/triage:[\s\S]*?\n---/, "---");
  for (const brief of [plain, plain.replace("\n---\nBody", "\ntriage: { kind: other }\n---\nBody")]) {
    const t = triageWorld({ brief });
    try {
      const { plan, halt } = t.run();
      assert.equal(halt, null);
      assert.equal(plan.triage, null);
      assert.equal(plan.workflow.name, "demo-flow");
      assert.equal(plan.workflow.tier, "profile_default");
    } finally { t.done(); }
  }
});

// ---------------------------------------------------------------- scope limits and sensitive paths

const SCOPE_LINE = "   scope: up to 5 files, 200 lines; security runs only if a change is larger, touches a sensitive path, adds a line with a secret word or cannot be measured";
const scopePrints = (prints) => prints.filter((p) => p.startsWith("   scope:") || p.startsWith("🔧 Scope limits"));

/** Makes the branch's starting diff one safe line, so lightweight-no-db wants to fire. */
function shrinkDiff(proj, file = "tiny.txt") {
  const g = (...a) => execFileSync("git", a, { cwd: proj, stdio: "ignore" });
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  write(join(proj, file), "one line\n");
  g("add", file); g("commit", "-qm", "tiny");
}

test("scope: the shipped quick-fix resolves its limits, on a real run and a dry one", () => {
  const t = triageWorld();
  try {
    for (const args of ["", "--dry-run"]) {
      const { plan, prints } = t.run(args);
      assert.deepEqual(plan.scope, { max_files: 5, max_loc: 200, sensitive_paths: SCOPE_SENSITIVE_PATHS }, args);
      assert.deepEqual(scopePrints(prints), [SCOPE_LINE], args);
    }
  } finally { t.done(); }
});

test("scope: security of the shipped quick-fix survives a small, safe starting diff", () => {
  const t = triageWorld();
  try {
    execFileSync("git", ["add", "docs"], { cwd: t.w.proj });
    execFileSync("git", ["commit", "-qm", "brief"], { cwd: t.w.proj });
    shrinkDiff(t.w.proj);
    const { plan, prints } = t.run();
    assert.ok(plan.skip_rules.signals.loc_touched < 50, "the premise: lightweight-no-db would fire here");
    assert.deepEqual(plan.workflow.resolved_phases.find((p) => p.name === "security")?.gate, { scope: true });
    assert.deepEqual([plan.skip_rules.applied, plan.skip_rules.withheld], [[], []]);
    assert.ok(!prints.some((p) => p.includes("lightweight-no-db")));
    assert.match(plan.profile.phase_prompts_injection.development, /this run may skip the dedicated security phase\./);
  } finally { t.done(); }
});

test("scope: a project override replaces one limit, null removes one, and both are announced", () => {
  const cases = [
    ["{ max_loc: 300 }", 5, 300, "5 files, 300 lines", "up to 5 files, 300 lines; security runs only if a change is larger, touches a sensitive path, adds a line with a secret word or cannot be measured"],
    ["{ max_files: null }", null, 200, "no file limit, 200 lines", "no file limit, up to 200 lines; security runs only if a change is larger, touches a sensitive path, adds a line with a secret word or cannot be measured"],
    ["{ max_loc: null }", 5, null, "5 files, no line limit", "up to 5 files, no line limit; security runs only if a change is larger, touches a sensitive path, adds a line with a secret word or cannot be measured"],
    ["{ max_files: null, max_loc: null }", null, null, "no file limit, no line limit", "no file limit, no line limit; security runs only if a change touches a sensitive path, adds a line with a secret word or cannot be measured"],
  ];
  for (const [entry, files, loc, now, line] of cases) {
    const t = triageWorld({ localYaml: `scope_limits:\n  quick-fix: ${entry}\n  some-other: { max_loc: 9 }\n` });
    try {
      const { plan, prints, warnings } = t.run("--dry-run");
      assert.deepEqual([plan.scope.max_files, plan.scope.max_loc], [files, loc], entry);
      assert.deepEqual(scopePrints(prints), [
        `   scope: ${line}`,
        `🔧 Scope limits overridden by .sdlc/sdlc.local.yaml: ${now} (was 5 files, 200 lines)`,
      ]);
      assert.ok(!warnings.some((x) => x.includes("scope_limits")), "an entry for another recipe is silent");
    } finally { t.done(); }
  }
});

test("scope: an invalid override warns and announces nothing", () => {
  const t = triageWorld({ localYaml: "scope_limits:\n  quick-fix: { max_loc: \"big\" }\n" });
  try {
    const { plan, prints } = t.run();
    assert.equal(plan.scope.max_loc, 200);
    assert.ok(prints.includes("WARN: scope_limits.quick-fix.max_loc must be an integer >= 1 or null — ignored, using the recipe's own limit"));
    assert.deepEqual(scopePrints(prints), [SCOPE_LINE]);
  } finally { t.done(); }
});

test("scope: a recipe without a scope gate has none, and an override for it is reported", () => {
  const w = world({ localYaml: "scope_limits:\n  demo-flow: { max_loc: 300 }\n" });
  try {
    const { plan, halt, prints } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.equal(halt, null);
    assert.equal(plan.scope, null);
    assert.ok(prints.includes("WARN: scope_limits.demo-flow: this recipe has no scope check — ignored"), prints.join("\n"));
    assert.deepEqual(scopePrints(prints), []);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("scope: a gate without a scope block has no limits; skipping the gated phase leaves no scope", () => {
  const recipe = "name: demo-flow\nphases:\n  - development\n  - { name: security, gate: { scope: true } }\n";
  const run = (localYaml) => {
    const w = world({ recipe, localYaml });
    try { return resolvePlan({ cwd: w.proj, args: "", env: w.env }); } finally { rmSync(w.dir, { recursive: true, force: true }); }
  };
  assert.deepEqual(run(null).plan.scope, { max_files: null, max_loc: null, sensitive_paths: SCOPE_SENSITIVE_PATHS });
  const skipped = run("skip_phases: [security]\nscope_limits:\n  demo-flow: { max_loc: 300 }\n");
  assert.equal(skipped.plan.scope, null);
  assert.deepEqual(scopePrints(skipped.prints), []);
  assert.ok(!skipped.prints.some((p) => p.includes("no scope check")), "the recipe does have one");
  assert.match(skipped.plan.profile.phase_prompts_injection.development, /SECURITY-LITE MODE/);
});

test("scope: sensitive paths join core, foundation and project in order, and a bad pattern never halts", () => {
  const t = triageWorld({ localYaml: 'sensitive_paths: ["([", "legacy/pay", "auth", "vault"]\n' });
  try {
    appendFileSync(join(t.w.plug, "manifest.yaml"), 'sensitive_paths: ["vault", "*bad"]\n');
    const { plan, halt, prints } = t.run();
    assert.equal(halt, null);
    assert.deepEqual(plan.scope.sensitive_paths, [...SCOPE_SENSITIVE_PATHS, "vault", "legacy/pay"]);
    assert.ok(prints.includes("WARN: sensitive_paths[0] is not a valid pattern — ignored"));
    assert.ok(prints.includes("WARN: demo/manifest.yaml sensitive_paths[1] is not a valid pattern — ignored"), prints.join("\n"));
  } finally { t.done(); }
});

test("scope: the shipped android foundation adds its manifest, network and shrinker files", () => {
  const w = shippedWorld({ android: true });
  try {
    const { plan, halt } = resolvePlan({ cwd: w.proj, args: "fix the tray --workflow=quick-fix --dry-run", env: w.env });
    assert.equal(halt, null);
    assert.deepEqual(plan.scope.sensitive_paths,
      [...SCOPE_SENSITIVE_PATHS, "AndroidManifest\\.xml$", "network_security_config", "proguard", "consumer-rules", "\\.keystore$"]);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("scope: --resume of a started run prints neither line, but still computes the scope", () => {
  const t = triageWorld({ localYaml: "scope_limits:\n  quick-fix: { max_loc: 300 }\n" });
  try {
    const before = t.saved(null)();
    assert.equal(scopePrints(before.prints).length, 2, "nothing is saved yet, so these limits are the run's");
    const { plan, prints } = t.saved({ workflow: "quick-fix" })();
    assert.equal(plan.workflow.name, "quick-fix");
    assert.equal(plan.scope.max_loc, 300);
    assert.deepEqual(scopePrints(prints), []);
  } finally { t.done(); }
});

const SAVED_SCOPE = { max_files: 3, max_loc: 90, sensitive_paths: ["auth"] };

test("scope: --resume without triage restores the recipe and the scope of a run that saved one", () => {
  const t = triageWorld();
  try {
    const { plan, halt, prints } = t.saved({ workflow: "quick-fix", scope: SAVED_SCOPE }, "Plain description.\n")();
    assert.equal(halt, null);
    assert.deepEqual([plan.workflow.name, plan.workflow.tier], ["quick-fix", "resume"]);
    assert.deepEqual(plan.scope, SAVED_SCOPE);
    assert.deepEqual(scopePrints(prints), []);
  } finally { t.done(); }
});

test("scope: an explicit --workflow on --resume picks the recipe but keeps the saved scope", () => {
  for (const text of ["Plain description.\n", fixBrief()]) {
    const t = triageWorld();
    try {
      const { plan, halt } = t.saved({ workflow: "quick-fix", scope: SAVED_SCOPE }, text)("--workflow=demo-flow");
      assert.equal(halt, null);
      assert.deepEqual([plan.workflow.name, plan.workflow.tier], ["demo-flow", "--workflow"]);
      assert.deepEqual(plan.scope, SAVED_SCOPE, "the push checks read plan.scope");
    } finally { t.done(); }
  }
});

test("scope: --resume of a run that saved none selects as before and gets none", () => {
  const t = triageWorld();
  try {
    for (const scope of [undefined, null]) {
      const { plan } = t.saved({ workflow: "quick-fix", scope }, "Plain description.\n")();
      assert.deepEqual([plan.workflow.name, plan.workflow.tier, plan.scope], ["demo-flow", "profile_default", null]);
    }
  } finally { t.done(); }
});

test("both push checks follow the scope a resumed run saved", () => {
  const text = orchestratorText();
  assert.match(between(text, "#### 0-context.", "#### 0-boundaries."), /\n\| `scope` \|[^\n]*on `--resume`[^\n]*saved in `_run\.json`[^\n]*whatever recipe/);
  assert.match(between(text, "**3-gate-push.", "**3-loop. Loop phase"), /`CONTEXT\.scope` is not null[^]*resume[^]*even when `--workflow` picked another recipe/);
});

test("a resumed run judges a scope skip again before documentation", () => {
  const resume = between(orchestratorText(), "**Resume mode.**", "5. **MUST PRINT VERBATIM:**");
  const at = resume.indexOf('scope "docs/plans/{task_slug}" --resume --json');
  assert.ok(at > resume.indexOf("\n3b. ") && at < resume.indexOf("\n4. "), "before the checkpoints are read");
  assert.match(resume.slice(resume.indexOf("\n3c. "), resume.indexOf("\n4. ")), /`CONTEXT\.scope` is not null[^]*fails[^]*HALT/);
});

test("a skip-rule or scope-gate injection is appended to the framework's text, never replaces it", () => {
  const check = (plan, own) => {
    const text = plan.profile.phase_prompts_injection.development;
    assert.ok(text.startsWith("ALPHA RULES\n\nBETA RULES\n\nSECURITY-LITE MODE: "), text);
    assert.match(text, own);
  };
  const t = triageWorld({ frameworks: true });
  const w = world({ frameworks: true, recipe: "name: demo-flow\nphases:\n  - development\n  - security\n" });
  try {
    check(t.run().plan, /this run may skip the dedicated security phase/);
    shrinkDiff(w.proj);
    const { plan } = resolvePlan({ cwd: w.proj, args: "", env: w.env });
    assert.deepEqual(plan.skip_rules.applied.map((a) => a.rule), ["lightweight-no-db"]);
    check(plan, /this run skipped the dedicated security phase/);
  } finally { t.done(); rmSync(w.dir, { recursive: true, force: true }); }
});

// ---- the orchestrator and agent prose that uses spec_file, `plan: false` and the scope gate ------

const SDLC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "sdlc");
const orchestratorText = () => readFileSync(join(SDLC_DIR, "skills", "pipeline-orchestrator", "SKILL.md"), "utf8");
const agentText = (name) => readFileSync(join(SDLC_DIR, "agents", `${name}.md`), "utf8");
const between = (text, from, to) => {
  const start = text.indexOf(from);
  assert.ok(start >= 0, `missing: ${from}`);
  const end = text.indexOf(to, start + from.length);
  assert.ok(end > start, `missing after '${from}': ${to}`);
  return text.slice(start, end);
};

test("base prompts after business_analysis read the plan's spec_file", () => {
  const base = between(orchestratorText(), "## Base prompts per phase", "## Hard rules for the orchestrator");
  const later = base.slice(base.indexOf("### development_plan"));
  assert.ok(!later.includes("docs/plans/{task_slug}/01-business-analysis.md"));
  const sections = Object.fromEntries(later.split(/^### /m).slice(1).map((s) => [s.slice(0, s.indexOf("\n")).trim(), s]));
  for (const name of ["development_plan", "development_direct", "review", "test", "qa"]) {
    assert.ok(sections[name]?.includes("docs/plans/{task_slug}/{spec_file}"), `${name} names {spec_file}`);
  }
  const trailer = between(orchestratorText(), "=== PER-CALL CONTEXT ===\n\ntask_slug", "handoff_write_workaround");
  assert.match(trailer, /^spec_file: \{CONTEXT\.spec_file\}$/m);
  assert.match(trailer, /^sensitive_files: /m);
});

test("the key map carries scope, triage and spec_file", () => {
  const map = between(orchestratorText(), "#### 0-context.", "#### 0-boundaries.");
  for (const field of ["scope", "triage", "workflow.spec_file"]) assert.ok(map.includes(`\n| \`${field}\` | `), field);
});

test("plan: false runs one development pass, and two passes stay the default", () => {
  const text = orchestratorText();
  const special = between(text, "**3b-special.", "**3b-0.");
  const direct = between(special, "**One pass", "**Pass 1 — Planning:**");
  for (const re of [/`plan: false`/, /`development_direct`/, /`\.skills`/, /no approval gate/, /no `-plan` checkpoint/, /headless run does not stop/]) assert.match(direct, re);
  assert.match(direct, /`plan` absent or `true`/);
  const prompt = between(text, "### development_direct", "### review");
  for (const re of [/\*\*Expected\*\*/, /\*\*Must not change\*\*/, /failing test first/, /one commit per fix/, /blocker/]) assert.match(prompt, re);
  assert.ok(!/Deviations from plan/.test(prompt));
  assert.match(between(text, "**3e-heal.", "**3d-3."), /CONTEXT\.pre_phase_head/, "a pass that commits still has a touched set");
});

test("the run start saves the scope and takes one baseline before any phase", () => {
  const text = orchestratorText();
  const init = between(text, "**3-checkpoint-init.**", "**3-shapes.");
  assert.ok(init.includes('scope "docs/plans/{task_slug}" --start'));
  assert.match(init, /`CONTEXT\.scope` is not null/);
  assert.match(init, /never stops the run/);
  assert.match(init, /resumed run does neither/);
  const fresh = between(text, "**start fresh** → **first**", "**abort** → stop");
  assert.ok(fresh.includes("! -name '_scope.json' -delete"), "start fresh keeps the first baseline: the tree still holds the old attempt's code");
  assert.ok(!fresh.includes("rm -f docs/plans/{task_slug}/.checkpoint/*.json"));
});

test("the scope gate skips security only on an explicit run_security: false", () => {
  const gate = between(orchestratorText(), "**3-gate.", "**3-loop.");
  assert.match(gate, /`gate\.after` is a non-empty list/);
  assert.match(gate, /Any other shape[^]{0,80}dispatch/);
  assert.match(gate, /gate without `after` never means "no findings"/);

  const scope = between(gate, "**3-gate-scope.", "**Under `plan.policy.security.mode: loop`**");
  assert.ok(scope.includes('scope "docs/plans/{task_slug}" --json'));
  assert.ok(scope.includes('scope "docs/plans/{task_slug}" --answer continue|stop'));
  assert.match(scope, /\*\*Default: dispatch the phase\.\*\*/);
  assert.match(scope, /only when[^]*exits 0[^]*parses as JSON[^]*`run_security` is exactly `false`/);
  for (const failure of [/non-zero exit/, /missing or unparseable output/, /no `run_security` field/]) assert.match(scope, failure);
  assert.ok(scope.includes("⏭️ Phase {N}/{total}: {phase} → skipped (scope check — {files} files, {loc} lines, no sensitive path)"));
  assert.match(scope, /`aborted_at_phase`/);
  assert.match(scope, /same\s+directory/);
  const loop = gate.slice(gate.indexOf("**Under `plan.policy.security.mode: loop`**"));
  assert.match(loop, /scope check skipped `security`[^]*nothing is judged/);
  assert.match(loop, /does not repeat the scope check/);
});

test("agents read the spec their dispatch names", () => {
  for (const name of ["developer", "reviewer", "tester", "qa-engineer"]) {
    const step1 = between(agentText(name), "\n1. **Read the spec**", "\n2. ");
    assert.match(step1, /your\s+dispatch\s+names\s+\(`spec_file`;\s+`01-business-analysis\.md`\s+when\s+it\s+names\s+none\)/, name);
  }
  const writer = agentText("document-writer");
  assert.match(writer, /Read only the files that exist/);
  assert.match(writer, /no security report[^]{0,220}did not run/i, "a skipped review is never reported as a clean one");
});

test("the scope command alone decides the skip: no self-reported secret check is left", () => {
  const text = orchestratorText();
  assert.doesNotMatch(text, /SECRET-LEAK|3b-secret|saved secret check/);
  const scope = between(text, "**3-gate-scope.", "**Under `plan.policy.security.mode: loop`**");
  assert.match(scope, /`run_security` is exactly `false`\. Nothing else is consulted/);
  assert.match(between(scope, "1. **`run_security: false`**", "2. **`action: \"ask\"`**"), /do NOT dispatch/);
});

test("security receives the places and commits of secret words, capped, never a value", () => {
  const text = orchestratorText();
  const scope = between(text, "**3-gate-scope.", "**Under `plan.policy.security.mode: loop`**");
  assert.doesNotMatch(text, /secret_commits|git log --full-history/);
  assert.match(scope, /never\s+quote a matched value/i);
  assert.match(scope, /`sensitive_files`\s+can be empty/);
  assert.match(scope, /at most the first 20 entries/);
  const trailer = between(text, "=== PER-CALL CONTEXT ===\n\ntask_slug", "handoff_write_workaround");
  for (const key of ["sensitive_files", "secret_matches", "secret_off_disk", "secret_history"]) {
    assert.match(trailer, new RegExp(`^${key}: .*total`, "m"));
  }
  assert.match(trailer, /^scope_record: docs\/plans\/\{task_slug\}\/\.checkpoint\/_scope\.json/m);
});

test("security reports every secret left in an undone commit, and nobody rewrites history", () => {
  const text = orchestratorText();
  const prompt = between(text, "### security\n", "### remediation");
  assert.match(prompt, /EVERY secret_history\s+entry/);
  assert.match(prompt, /one High finding/);
  assert.match(prompt, /do not search the file/i);
  assert.match(prompt, /path, line and commit/);
  assert.match(prompt, /rotated/);
  assert.match(prompt, /user's\s+decision/);
  assert.match(prompt, /secret_off_disk[^]*cannot clear it[^]*one High finding/);
  assert.match(prompt, /never\s+write\s+the\s+value/i);
  assert.match(prompt, /scope_record/);
  const fix = between(text, "### remediation\n", "### documentation");
  assert.match(fix, /git show \{commit\}/);
  assert.match(fix, /never rewrite history/i);
  assert.match(fix, /never\s+write\s+the\s+value/i);
});

test("the developer classifies each history entry once, and later security rounds do not raise it again", () => {
  const text = orchestratorText();
  const fix = between(text, "### remediation\n", "### documentation");
  assert.ok(fix.includes('tools/run/cli.mjs" scope "docs/plans/{task_slug}" --history'));
  assert.ok(fix.includes("SECRET-HISTORY {path:line} {commit}: harmless"));
  assert.ok(fix.includes("SECRET-HISTORY {path:line} {commit}: real"));
  assert.match(fix, /keep the SECRET-HISTORY lines/i);
  const security = between(text, "### security\n", "### remediation");
  assert.match(security, /SECRET-HISTORY[^]*do not raise or count it[^]*Classified secret history/);
});

test("prompts mention the scope record only when the recipe has a scope", () => {
  const text = orchestratorText();
  const prompts = text.slice(text.indexOf("### security\n"), text.indexOf("### documentation"));
  const scoped = prompts.split("\n\n").filter((block) => block.startsWith("{IF CONTEXT.scope is not null:}\n"));
  assert.equal(scoped.length, 2);
  const rest = scoped.reduce((all, block) => all.replace(block, ""), prompts);
  assert.doesNotMatch(rest, /--history|SECRET-HISTORY|secret_|sensitive_files|scope_record|git show/);
  for (const name of ["developer", "security-analyst", "document-writer", "qa-engineer", "reviewer", "tester"]) {
    assert.doesNotMatch(agentText(name), /--history|SECRET-HISTORY|secret_history|secret_matches|scope_record|_scope\.json/);
  }
});

test("push anyway is offered only for a question the push check asked", () => {
  const push = between(orchestratorText(), "**3-gate-push.", "**3-loop. Loop phase");
  assert.match(push, /exits 0[^]*`push` is `"ask"`[^]*AskUserQuestion/);
  assert.match(push, /the command failed[^]*Never offer to push/);
  assert.match(push, /`--answer` fails[^]*for this run only[^]*resume asks again/);
  assert.match(push, /`problems_total`[^]*`record`/);
});

test("nothing is pushed until the push check is clear", () => {
  const text = orchestratorText();
  assert.match(between(text, "- **Plain phase**", "- **Gated phase**"), /`documentation`[^]*3-gate-push/);
  const push = between(text, "**3-gate-push.", "**3-loop. Loop phase");
  assert.match(push, /`CONTEXT\.scope` is not null/);
  assert.ok(push.includes('scope "docs/plans/{task_slug}" --push --json'));
  assert.ok(push.includes('scope "docs/plans/{task_slug}" --push --answer push|stop'));
  assert.match(push, /only when[^]*exits 0[^]*`push` is exactly `"clear"`/);
  assert.match(push, /every commit up to now/);
  assert.match(push, /`problems` entry[^]*could not be read/);
  assert.match(push, /record as `push` in `\.checkpoint\/_scope\.json`/);
  assert.ok(push.indexOf("**Stop here**") > 0 && push.indexOf("**Stop here**") < push.indexOf("**Push anyway**"));
  assert.match(push, /rotated/);
  assert.match(push, /Headless[^]*never ask/);
  assert.match(push, /`aborted_at_phase`/);
  assert.match(push, /no checkpoint/);
  assert.match(push, /never\s+a value/i);
});

test("development_direct commits its own edits in every dispatch, by path", () => {
  const prompt = between(orchestratorText(), "### development_direct", "### review");
  assert.match(prompt, /every dispatch[^]*first pass, loop round[^]*heal attempt/);
  assert.match(prompt, /by specific path/);
  assert.match(prompt, /detailed_output_path/);
});

test("a gate on a scope-skipped phase says so", () => {
  const gate = between(orchestratorText(), "3. **Gate closed**", "4. **Gate open**");
  assert.ok(gate.includes("⏭️ Phase {N}/{total}: {phase} → skipped ({after_phase} was skipped by the scope check)"));
  assert.match(agentText("document-writer"), /`\.checkpoint\/security\.json`[^]*`skipped`[^]*even if[^]*04-security\.md/);
});

const writerSteps = () => between(agentText("document-writer"), "## Steps", "## Docs repo mode");
const documentationPrompt = () => between(orchestratorText(), "### documentation\n", "**After the documentation phase returns");
const pushCheckBlock = () => documentationPrompt().split("\n\n").find((block) => block.startsWith("{IF CONTEXT.scope is not null:}\n"));
const runCli = (rest) => `node "\${CLAUDE_PLUGIN_ROOT}/tools/run/cli.mjs" ${rest}`;

test("the writer finds the pull request without a selector and stops on any other lookup failure", () => {
  const steps = writerSteps();
  assert.match(steps, /gh pr view --json state,url,body\S* > "docs\/plans\/\{task_slug\}\/05-pr\.json"/);
  assert.match(steps, /"no pull requests found"[^]*means there is no PR[^]*any other failure[^]*stop/i);
  assert.ok(steps.indexOf("gh pr view --json state,url,body") < steps.indexOf("push-branch"));
  assert.doesNotMatch(steps, /gh pr (view|edit|comment) <branch>/);
});

test("git and text mechanics are commands: the writer only passes files and reads the answer", () => {
  const steps = writerSteps();
  const calls = ["leftovers \"docs/plans/{task_slug}\" --start", "leftovers \"docs/plans/{task_slug}\" --commit --json", "push-branch \"docs/plans/{task_slug}\" --json", "pr-body \"docs/plans/{task_slug}\" --json"];
  const at = calls.map((c) => { assert.ok(steps.includes(runCli(c)), c); return steps.indexOf(c); });
  assert.deepEqual([...at].sort((x, y) => x - y), at);
  assert.ok(at[0] < steps.indexOf("\n1. **"), "the first call precedes every edit");
  assert.doesNotMatch(steps, /git (add|commit|push|status|-c|--literal)|\bawk\b/);
  for (const file of ["05-paths.txt", "05-message.txt", "05-section.md"]) assert.ok(steps.includes(file), file);
  assert.match(steps, /names as created, changed, renamed or deleted/);
  assert.match(steps, /not in docs repo mode/i);
  assert.match(steps, /copy[^]*`lines`[^]*whatever happens later/i);
});

test("an open pull request is updated outside docs repo mode, never opened twice", () => {
  const steps = writerSteps();
  const open = between(steps, "**`state` is `OPEN`**", "**Otherwise");
  assert.match(open, /gh pr edit <url> --body-file/);
  assert.match(open, /gh pr comment <url> --body-file/);
  assert.match(open, /Unless a comment headed `## Run <slug>` already exists/);
  assert.match(open, /fails[^]*`FAILURE_REASON: PR text not updated: <reason>`[^]*go on/);
  assert.match(steps, /exits non-zero, edit, comment on or create nothing[^]*`PUSH_REJECTED: <error>`/);
  assert.match(steps.slice(steps.indexOf("**Otherwise")), /gh pr create/);
  assert.match(documentationPrompt(), /update[^]{0,60}open/i);
  assert.match(documentationPrompt(), /05-pr\.md\nWhen a PR is already open[^]*never replace it\s+with the summary alone/);
});

test("the documentation phase repeats the push check after its last commit, only with a scope", () => {
  const block = pushCheckBlock();
  assert.ok(block, "a scoped block exists");
  assert.ok(block.includes(runCli('scope "docs/plans/{task_slug}" --push --json')));
  assert.match(block, /docs repo mode too/);
  assert.match(block, /after your last commit and immediately before any push/i);
  assert.match(block, /only when it exits 0 and `push` is exactly `"clear"`/);
  assert.match(block, /push nothing[^]*edit no PR/);
  assert.match(block, /^PUSH_BLOCKED: /m);
  assert.match(block, /^PUSH_BLOCKED_AT: \{path:line\} \{commit\}/m);
  assert.match(block, /never write the value/i);
  assert.match(block, /still return[^]*`lines`/i, "a blocked return keeps the file lists");
  const unscoped = /PUSH_BLOCKED|--push\b|_scope\.json|push check/i;
  assert.doesNotMatch(documentationPrompt().replace(block, ""), unscoped);
  assert.doesNotMatch(agentText("document-writer"), unscoped);
  assert.doesNotMatch(documentationPrompt(), /git diff/);
  assert.match(agentText("document-writer"), /^tools: \[.*\bBash\b/m);
});

test("a push blocked inside the documentation phase is asked once, then ends the run", () => {
  const push = between(orchestratorText(), "**3-gate-push.", "**3-loop. Loop phase");
  const blocked = push.slice(push.indexOf("returned `PUSH_BLOCKED:"));
  assert.ok(blocked.length < push.length, "the gate handles PUSH_BLOCKED");
  assert.match(blocked, /no checkpoint/);
  assert.match(blocked, /Interactive[^]*first[^]*run this step again/);
  assert.match(blocked, /Headless, or a second `PUSH_BLOCKED`[^]*Stop here/);
  assert.match(blocked, /never dispatch `documentation` a third time/i);
  assert.match(push, /`--answer` fails[^]*do not dispatch/, "an unsaved approval cannot clear the phase's own check");
});

test("the orchestrator reports a rejected push outside docs repo mode", () => {
  const after = between(orchestratorText(), "**After the documentation phase returns, in every mode**", "**After the documentation phase returns, in docs repo mode**");
  for (const line of ["PUSH_REJECTED", "COMMITTED", "LEFT_UNCOMMITTED", "MIXED_FILES", "LEFTOVERS_WARNING"]) assert.ok(after.includes(`\`${line}`), line);
  assert.match(after, /also after a `PUSH_BLOCKED` return/);
  assert.match(after, /final summary/);
});

test("a push a hook blocks is returned as rejected, never worked around", () => {
  const steps = writerSteps();
  const push = steps.slice(steps.indexOf("push-branch \"docs/plans"), steps.indexOf("**`state` is `OPEN`**"));
  assert.match(push, /hook blocks this command[^]*`a hook blocked push-branch`[^]*Never work around/);
});

test("a project gh cannot serve still gets its commit and push, and the description for a manual pull request", () => {
  const steps = writerSteps();
  const lookup = between(steps, "gh pr view --json state,url,body", "2. Write two files");
  const flat = lookup.replace(/\s+/g, " ");
  assert.match(flat, /Go on as if there is no PR also when `gh` is not installed[^]*logged out \(exit code 4[^]*`gh auth login`/);
  assert.match(flat, /no git remote points to a known GitHub host: in step 3 neither `gh` nor the GitHub MCP/);
  assert.match(lookup, /any other failure[^]*stop here/i);
  assert.ok(lookup.indexOf("not installed") < lookup.search(/any other failure/i));
  const create = steps.slice(steps.indexOf("**Otherwise**"));
  assert.match(create, /neither is available: return the "PR creation failed" form[^]*the branch is pushed/);
  assert.match(create, /refuses because an open PR for the branch exists, do not retry[^]*`PR_URL`[^]*the "PR creation failed" form/);
  assert.ok(steps.indexOf("push-branch") < steps.indexOf("**Otherwise**"), "the push, and the check before it, come first either way");
  assert.match(agentText("document-writer"), /^tools: \[.*mcp__github__create_pull_request/m);
});

test("docs repo mode copies only git's own push reasons", () => {
  const docs = between(agentText("document-writer"), "## Docs repo mode", "## PR description template");
  for (const reason of ["non-fast-forward", "fetch first", "hook declined", "pre-receive hook declined"]) assert.ok(docs.includes(`\`(${reason})\``), reason);
  assert.match(docs, /only when it is exactly[^]*otherwise leave it out/);
});

test("the writer lists the files it edits itself, and the lookup tells a fork's pull request", () => {
  const steps = writerSteps();
  const first = steps.slice(0, steps.indexOf("\n1. **"));
  assert.match(first, /each file you create or edit[^]*`docs\/plans\/\{task_slug\}\/05-own\.txt`/);
  assert.match(first, /keep the lines it already has/);
  assert.match(steps, /files in `05-paths\.txt` and `05-own\.txt`/);
  assert.match(steps, /gh pr view --json state,url,body,headRefName,baseRefName,isCrossRepository/);
});
