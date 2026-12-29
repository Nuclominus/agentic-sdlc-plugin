const VALUES = {
  kind: ["fix", "other"],
  surface: ["one-area", "several"],
  risk: ["none", "sensitive"],
  proof: ["host", "device", "manual"],
  cause: ["known", "unproven"],
};
const KEYS = ["kind", "surface", "risk", "proof", "fixes"];
const ID_RE = /^F-[1-9]\d*$/;

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const oneOf = (field, key) => `\`${field}\` must be one of ${VALUES[key].join(", ")}`;

export function parseTriage(raw) {
  if (raw === undefined) return { triage: null, error: null };
  const fail = (error) => ({ triage: null, error });
  if (!isMap(raw)) return fail("`triage` must be a mapping");
  if (!VALUES.kind.includes(raw.kind)) return fail(oneOf("triage.kind", "kind"));
  const unknown = Object.keys(raw).find((k) => !KEYS.includes(k));
  if (unknown !== undefined) return fail(`unknown key \`triage.${unknown}\``);
  if (raw.kind === "other") return { triage: { kind: "other" }, error: null };

  for (const key of ["surface", "risk", "proof"]) {
    if (!VALUES[key].includes(raw[key])) return fail(oneOf(`triage.${key}`, key));
  }
  if (!Array.isArray(raw.fixes) || raw.fixes.length === 0) return fail("`triage.fixes` must list at least one fix");

  const fixes = [];
  for (const [i, fix] of raw.fixes.entries()) {
    const at = `triage.fixes[${i}]`;
    if (!isMap(fix)) return fail(`\`${at}\` must be a mapping`);
    const { id, cause } = fix;
    if (typeof id !== "string" || !ID_RE.test(id)) return fail(`\`${at}.id\` must look like F-1`);
    if (fixes.some((f) => f.id === id)) return fail(`\`${at}.id\` repeats ${id}`);
    const title = typeof fix.title === "string" ? fix.title.trim() : "";
    if (!title) return fail(`\`${at}.title\` is required`);
    if (!VALUES.cause.includes(cause)) return fail(oneOf(`${at}.cause`, "cause"));
    fixes.push({ id, title, cause });
  }
  return { triage: { kind: "fix", surface: raw.surface, risk: raw.risk, proof: raw.proof, fixes }, error: null };
}
