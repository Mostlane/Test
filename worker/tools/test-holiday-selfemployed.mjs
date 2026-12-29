// Time off for a self-employed person is recorded as unpaid; and the "stuck jobs"
// count behind the directors' Today screen.
//   node --no-warnings worker/tools/test-holiday-selfemployed.mjs
// The real holidays + sla handlers on in-memory SQLite. Made-up people only.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
function shim(sq) {
  const fix = a => a.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v));
  const prep = sql => { const mk = args => ({ bind: (...a) => mk(a),
    first: async () => { const r = sq.prepare(sql).get(...fix(args)); return r === undefined ? null : r; },
    all: async () => ({ results: sq.prepare(sql).all(...fix(args)) }),
    run: async () => { const r = sq.prepare(sql).run(...fix(args)); return { meta: { changes: Number(r.changes) } }; } }); return mk([]); };
  return { prepare: prep, batch: async l => { for (const s of l) await s.run(); return []; }, exec: async sql => { sq.exec(sql); } };
}
const sq = new DatabaseSync(":memory:");
// the holiday tables exactly as the schema file has them
const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
for (const name of ["holidays", "holiday_system_days", "holiday_allowance", "holiday_log"]) {
  const m = schema.match(new RegExp("CREATE TABLE IF NOT EXISTS " + name + " \\(([\\s\\S]*?)\\n\\);"));
  sq.exec(m[0]);
}
sq.exec(`
CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, priority TEXT, status TEXT, assigned_to TEXT, site_code TEXT, raised_at TEXT, target_at TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT, data TEXT);
`);
const env = { DB: shim(sq) };
globalThis.fetch = async () => new Response("no network in tests", { status: 503 });
const sla = await import("../src/routes/sla.js");
const holidays = await import("../src/routes/holidays.js");
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log("PASS  " + n); } else { fail++; console.log("FAIL  " + n + (x !== undefined ? "  → " + JSON.stringify(x) : "")); } };
const addUser = (u, staff, emp, perms = []) => { const [f, l] = u.split(" ");
  sq.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,?,?,?)").run(u, f, l || "", f.toLowerCase() + "@example.test", "Active", emp, JSON.stringify({ staffType: staff }));
  for (const p of perms) sq.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)").run(u, p); };
addUser("Dee Director", "office", "Employed", ["FullAccess", "HolidayAdmin"]);
addUser("Sam Selfemployed", "field", "Self Employed", ["Holiday"]);
addUser("Emma Employed", "field", "Employed", ["Holiday"]);
addUser("Olive Office", "office", "Employed", ["SLAAdmin"]);
const sess = u => { const r = sq.prepare("SELECT * FROM users WHERE username=?").get(u); return { tenantId: 1, user: Object.assign({}, r) }; };
const ctx = { waitUntil() {} };
const call = async (mod, u, method, path, body) => {
  const url = new URL("https://api.test" + path);
  const res = await mod.handle(new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), env, ctx, url, sess(u));
  let out = null; try { out = await res.clone().json(); } catch { try { out = await res.text(); } catch {} }
  return { status: res.status, body: out };
};
const Y = new Date().getFullYear() + 1, d = n => `${Y}-03-${String(n).padStart(2, "0")}`;
const rec = id => sq.prepare("SELECT * FROM holidays WHERE id=?").get(id);
const wait = () => new Promise(r => setTimeout(r, 3));       // request ids are time-based

{ let r = await call(holidays, "Sam Selfemployed", "POST", "/holiday/request?year=" + Y, { start: d(1), end: d(3), type: "Holiday", notes: "Away" });
  ok("self-employed: a holiday request is recorded as unpaid time off", r.status === 200 && rec(r.body.id).type === "Unpaid", r);
  ok("…and they are told so", /unpaid time off/i.test(r.body.note || ""), r.body);
  const samId = r.body.id; await wait();
  r = await call(holidays, "Sam Selfemployed", "POST", "/holiday/request?year=" + Y, { start: d(8), end: d(8), type: "Other", notes: "Appointment" });
  ok("…an 'Other' request is left as Other", rec(r.body.id).type === "Other" && !r.body.note, r); await wait();
  r = await call(holidays, "Emma Employed", "POST", "/holiday/request?year=" + Y, { start: d(1), end: d(3), type: "Holiday", notes: "Away" });
  ok("employed: a holiday request stays a holiday", rec(r.body.id).type === "Holiday" && !r.body.note, r);
  const emmaId = r.body.id;
  r = await call(holidays, "Dee Director", "POST", "/holiday/approve?year=" + Y, { id: samId, type: "Holiday", force: true });
  ok("approving a self-employed request 'as Holiday' still records it unpaid", r.status === 200 && rec(samId).status === "Approved" && rec(samId).type === "Unpaid", [r.status, rec(samId).type]);
  r = await call(holidays, "Dee Director", "POST", "/holiday/approve?year=" + Y, { id: emmaId, force: true });
  ok("approving an employed person's holiday keeps it a holiday", rec(emmaId).status === "Approved" && rec(emmaId).type === "Holiday", rec(emmaId).type);
  // a request made before this rule, still typed Holiday
  sq.prepare("INSERT INTO holidays (tenant_id,id,engineer,username,year,start_date,end_date,days,type,notes,status,submitted_at) VALUES (1,'H-old','Sam Selfemployed','Sam Selfemployed',?,?,?,1,'Holiday','Old','Pending',?)").run(Y, d(15), d(15), new Date().toISOString());
  r = await call(holidays, "Dee Director", "POST", "/holiday/approve?year=" + Y, { id: "H-old", force: true });
  ok("an older self-employed request typed Holiday becomes unpaid when approved", rec("H-old").type === "Unpaid", rec("H-old").type);
}

{ // ── stuck jobs ──
  const mk = body => sla.createOrUpdateJobFromPayload(env, 1, Object.assign({ requiresRA: false, requiresSignature: false, requiresPhoto: false, requiresNote: false, changedBy: "test", siteName: "Sample Store", description: "Sample" }, body));
  const ago = n => new Date(Date.now() - n * 864e5).toISOString();
  const back = (id, raisedDays) => { const r = sq.prepare("SELECT data FROM sla_jobs WHERE id=?").get(id); const j = JSON.parse(r.data); j.raisedAt = ago(raisedDays); j.createdAt = ago(raisedDays);
    sq.prepare("UPDATE sla_jobs SET data=?, raised_at=?, created_at=? WHERE id=?").run(JSON.stringify(j), j.raisedAt, j.createdAt, id); };
  await mk({ id: "W20", reference: "20001" }); back("W20", 20);                       // waiting 20 days, never booked
  await mk({ id: "W45", reference: "20002" }); back("W45", 45);                       // waiting 45 days
  await mk({ id: "W05", reference: "20003" }); back("W05", 5);                        // only 5 days — not stuck
  await mk({ id: "B16", reference: "20004", assignedEngineers: ["Emma Employed"], scheduledAt: ago(16) }); back("B16", 18);   // booked 16 days ago, still open
  await mk({ id: "B40", reference: "20005", assignedEngineers: ["Emma Employed"], scheduledAt: ago(40) }); back("B40", 41);
  await mk({ id: "DONE", reference: "20006", assignedEngineers: ["Emma Employed"], scheduledAt: ago(40), status: "Complete" }); back("DONE", 41);
  await mk({ id: "FUT", reference: "20007", assignedEngineers: ["Emma Employed"], scheduledAt: new Date(Date.now() + 5 * 864e5).toISOString() }); back("FUT", 60);   // old, but booked ahead
  let r = await call(sla, "Dee Director", "GET", "/sla/stuck");
  ok("stuck jobs: waiting and booked, from 14 and from 30 days", r.status === 200 && r.body.waiting14 === 1 && r.body.waiting30 === 1 && r.body.booked14 === 1 && r.body.booked30 === 1 && r.body.total === 4, r.body);
  ok("…oldest first, with what each is", r.body.top[0].id === "W45" && r.body.top[0].kind === "waiting" && r.body.top[1].id === "B40" && r.body.top[1].kind === "booked", r.body.top.map(x => x.id));
  ok("…a finished job, a fresh one and one booked ahead are not counted", !r.body.top.some(x => ["DONE", "W05", "FUT"].includes(x.id)));
  r = await call(sla, "Olive Office", "GET", "/sla/stuck");
  ok("office staff can read it", r.status === 200 && r.body.total === 4, r.status);
  r = await call(sla, "Emma Employed", "GET", "/sla/stuck");
  ok("an engineer cannot", r.status === 403, r.status);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
