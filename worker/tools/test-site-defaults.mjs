// Per-site job defaults: a "supplier" site (or explicit per-requirement defaults
// set on the Sites screen) seed the four requires* flags when a job is created
// without them — e.g. via the email/Zapier intake. An explicit value still wins.
// Mock D1 (jobs + a sites table). Run: node worker/tools/test-site-defaults.mjs
import * as sla from "../src/routes/sla.js";

const SITES = {           // keyed by numeric site number (leading zeros stripped)
  "900": { siteName: "Mostlane Yard",  jobDefaults: { supplier: true } },
  "901": { siteName: "Trade Counter",  jobDefaults: { requiresSignature: false } },
  "125": { siteName: "Lee-On Solent" },                               // normal, no defaults
  "902": { siteName: "Audit Depot",    jobDefaults: { supplier: true, requiresRA: true } }, // supplier but RA forced on
};
function makeEnv() {
  const saved = {};
  const db = { prepare(sql) { let binds = []; const st = {
    bind(...a) { binds = a; return st; },
    async first() {
      if (/SELECT data FROM sla_jobs WHERE tenant_id = \? AND id = \?/.test(sql)) return null;
      if (/SELECT data FROM sites WHERE/.test(sql)) {
        for (const f of binds.slice(1).map(x => String(x))) {
          const s = SITES[String(Number(f) || f)] || SITES[f];
          if (s) return { data: JSON.stringify({ siteNumber: f, ...s }) };
        }
        return null;
      }
      if (/FROM app_config/.test(sql) && binds.includes("sla_categories")) return { value: JSON.stringify([]) };
      return null; },
    async all() {
      if (/^SELECT data FROM sla_jobs WHERE tenant_id\s*=\s*\?\s*$/.test(sql.trim())) return { results: Object.values(saved).map(j => ({ data: JSON.stringify(j) })) };
      return { results: [] }; },
    async run() { if (/INSERT INTO sla_jobs/.test(sql)) { const j = JSON.parse(binds[binds.length - 1]); saved[j.id] = j; } return { meta: {} }; },
  }; return st; }, batch(s) { return Promise.all(s.map(x => x.run())); } };
  const r2 = { async list() { return { objects: [] }; }, async get() { return null; }, async put() {}, async delete() {} };
  return { env: { DB: db, JOB_FILES: r2, ASSET_BUCKET: r2, JOBS_INBOUND_TOKEN: "tok" }, saved };
}
async function create(body) {
  const { env, saved } = makeEnv();
  const url = new URL("https://api.test/sla/inbound");
  const req = new Request(url, { method: "POST", headers: { Authorization: "Bearer tok", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await sla.handle(req, env, { waitUntil() {} }, url, null);
  const j = await res.clone().json().catch(() => null);
  return saved[j && j.id] || null;
}
let fail = 0; const ok = (n, c, x = "") => { console.log((c ? "PASS" : "FAIL") + "  " + n + (x ? "  → " + x : "")); if (!c) fail++; };
const R = j => j ? `RA=${j.requiresRA} Sig=${j.requiresSignature} Photo=${j.requiresPhoto} Note=${j.requiresNote}` : "no job";

{ const j = await create({ reference: "S-NORMAL", siteCode: "125" });
  ok("normal site → all four required", j && j.requiresRA && j.requiresSignature && j.requiresPhoto && j.requiresNote, R(j)); }

{ const j = await create({ reference: "S-SUP", siteCode: "900" });
  ok("supplier site → all four OFF", j && !j.requiresRA && !j.requiresSignature && !j.requiresPhoto && !j.requiresNote, R(j)); }

{ const j = await create({ reference: "S-SUP-PAD", siteCode: "0900" });
  ok("supplier site via padded code 0900 → all OFF", j && !j.requiresRA && !j.requiresSignature && !j.requiresPhoto && !j.requiresNote, R(j)); }

{ const j = await create({ reference: "S-MIX", siteCode: "901" });
  ok("explicit sig-off site → sig OFF, others ON", j && j.requiresRA && !j.requiresSignature && j.requiresPhoto && j.requiresNote, R(j)); }

{ const j = await create({ reference: "S-SUP-RA", siteCode: "902" });
  ok("supplier but RA forced on → RA ON, rest OFF", j && j.requiresRA && !j.requiresSignature && !j.requiresPhoto && !j.requiresNote, R(j)); }

// "Explicit value wins" is a property of the create builder itself (the path the
// Add Job form + direct POST /sla/jobs use — they DO send the tick values).
{ const { env } = makeEnv();
  const j = await sla.createOrUpdateJobFromPayload(env, 1, { id: "S-BODYWINS", siteCode: "900", requiresSignature: true });
  ok("supplier site + explicit requiresSignature:true → sig ON (body wins), rest still OFF",
     j && j.requiresSignature === true && !j.requiresRA && !j.requiresPhoto && !j.requiresNote, R(j)); }

{ const j = await create({ reference: "S-PROJ", siteCode: "P0007" });
  ok("project site → all OFF (built-in, no sites row)", j && !j.requiresRA && !j.requiresSignature && !j.requiresPhoto && !j.requiresNote, R(j)); }

console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
