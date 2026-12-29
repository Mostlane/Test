// Who is sent what (29 Dec 2026):
//   • the whole job board is for the office — an engineer's login is sent only
//     its own jobs that have been released to it, however the list is asked for;
//   • everyone's time off is for the office;
//   • an outside client's login is served only its own pages' routes.
//   node --no-warnings worker/tools/test-job-list-wall.mjs
// The real sla + holidays handlers on in-memory SQLite. Made-up people only —
// this repository is public.
import { DatabaseSync } from "node:sqlite";

function shim(sq) {
  const fix = a => a.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v));
  const prep = sql => {
    const mk = args => ({
      bind: (...a) => mk(a),
      first: async () => { const r = sq.prepare(sql).get(...fix(args)); return r === undefined ? null : r; },
      all: async () => ({ results: sq.prepare(sql).all(...fix(args)) }),
      run: async () => { const r = sq.prepare(sql).run(...fix(args)); return { meta: { changes: Number(r.changes) } }; },
    });
    return mk([]);
  };
  return { prepare: prep, batch: async list => { for (const s of list) await s.run(); return []; }, exec: async sql => { sq.exec(sql); } };
}
const sq = new DatabaseSync(":memory:");
sq.exec(`
CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, priority TEXT, status TEXT, assigned_to TEXT, site_code TEXT, raised_at TEXT, target_at TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT, data TEXT);
CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, type TEXT, start_date TEXT, end_date TEXT, days REAL, half TEXT, status TEXT, data TEXT);
`);
const env = { DB: shim(sq) };
globalThis.fetch = async () => new Response("no network in tests", { status: 503 });

const sla = await import("../src/routes/sla.js");
const holidays = await import("../src/routes/holidays.js");
const index = await import("../src/index.js");

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); } };

const addUser = (u, staff, perms = []) => {
  const [f, l] = u.split(" ");
  sq.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,profile) VALUES (1,?,?,?,?,?,?)").run(u, f, l || "", f.toLowerCase() + "@example.test", "Active", JSON.stringify({ staffType: staff }));
  for (const p of perms) sq.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)").run(u, p);
};
addUser("Dee Director", "office", ["FullAccess"]);
addUser("Olive Office", "office", ["SLAAdmin"]);
addUser("Eve Engineer", "field", ["SLA"]);
addUser("Finn Field", "field", ["SLA", "SLAAdmin"]);      // an engineer who also holds the admin tick
addUser("Cara Client", "client");

const sess = u => { const r = sq.prepare("SELECT * FROM users WHERE username=?").get(u); return { tenantId: 1, user: Object.assign({}, r) }; };
const ctx = { waitUntil() {} };
const get = async (mod, u, path) => {
  const url = new URL("https://api.test" + path);
  const res = await mod.handle(new Request(url, { method: "GET" }), env, ctx, url, sess(u));
  let body = null; try { body = await res.clone().json(); } catch {}
  return { status: res.status, body };
};
const mkJob = body => sla.createOrUpdateJobFromPayload(env, 1, Object.assign({ requiresRA: false, requiresSignature: false, requiresPhoto: false, requiresNote: false, changedBy: "test", siteName: "Sample Store", description: "Sample job" }, body));

const soon = new Date(Date.now() + 3 * 86400000).toISOString();
await mkJob({ id: "J-eve-now", reference: "10001", assignedEngineers: ["Eve Engineer"], scheduledAt: new Date().toISOString() });
await mkJob({ id: "J-eve-held", reference: "10002", assignedEngineers: ["Eve Engineer"], scheduledAt: soon, release: { mode: "at", at: soon } });   // held back from her
await mkJob({ id: "J-finn", reference: "10003", assignedEngineers: ["Finn Field"], scheduledAt: new Date().toISOString(), orderValue: 500 });
await mkJob({ id: "J-loose", reference: "10004" });

const ids = r => (Array.isArray(r.body) ? r.body : (r.body && (r.body.jobs || r.body.results)) || []).map(j => j.id).sort();

{ // ── the job list ──
  const dee = await get(sla, "Dee Director", "/sla/jobs");
  ok("a director is sent the whole board", ids(dee).length === 4, ids(dee));
  const olive = await get(sla, "Olive Office", "/sla/jobs");
  ok("office staff are sent the whole board", ids(olive).length === 4, ids(olive));
  const eve = await get(sla, "Eve Engineer", "/sla/jobs");
  ok("an engineer is sent only her own released job", ids(eve).join() === "J-eve-now", ids(eve));
  ok("…not the one held back from her until later", !ids(eve).includes("J-eve-held"));
  ok("…and nobody else's, or the unallocated ones", !ids(eve).includes("J-finn") && !ids(eve).includes("J-loose"));
  const eveBoard = await get(sla, "Eve Engineer", "/sla/jobs?board=1");
  ok("the slim board view is filtered the same way", ids(eveBoard).join() === "J-eve-now", ids(eveBoard));
  const finn = await get(sla, "Finn Field", "/sla/jobs");
  ok("an engineer holding the SLA admin tick still only gets his own", ids(finn).join() === "J-finn", ids(finn));
  const finnJob = (Array.isArray(finn.body) ? finn.body : finn.body.jobs || [])[0] || {};
  ok("…with no order value on it", finnJob.orderValue === undefined, finnJob.orderValue);
}

{ // ── everyone's time off ──
  sq.prepare("INSERT INTO holidays (id,tenant_id,username,type,start_date,end_date,days,status) VALUES ('H1',1,'Finn Field','Unpaid','2027-02-01','2027-02-02',2,'Approved')").run();
  const q = "/holiday/calendar?from=2027-02-01&to=2027-02-03";
  ok("the office can read the leave calendar", (await get(holidays, "Olive Office", q)).status === 200);
  ok("a director can", (await get(holidays, "Dee Director", q)).status === 200);
  const e = await get(holidays, "Eve Engineer", q);
  ok("an engineer can't read everyone's time off", e.status === 403, e.status);
  ok("…nor an engineer holding the SLA admin tick", (await get(holidays, "Finn Field", q)).status === 403);
  ok("…nor a client", (await get(holidays, "Cara Client", q)).status === 403);
}

{ // ── the client wall ──
  const may = index.clientMayCall;
  ok("a client login may use its own pages' routes", ["/auth/me", "/auth/logout", "/client/jobs", "/compliance/stores", "/compliance/file-url", "/device/check-device", "/theme", "/prefs", "/audit/pageview", "/notify/feed/count", "/push/public-key"].every(may));
  ok("…and nothing else", !["/sla/jobs", "/sla/jobs/J-finn", "/users", "/user", "/get-sites", "/holiday/calendar", "/batch", "/labour/my", "/po/api/pos", "/fleet/vehicles", "/costing/summary", "/audit/log", "/project/get", "/clientele", "/compliancex", "/certs/orders", "/messages/threads", "/sla/live", "/hr/records"].some(may));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
