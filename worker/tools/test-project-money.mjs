// Project money is for Full Access and office staff only. An engineer with the
// Projects permission (or even Projects admin) is never sent a project's contract
// value or its manual costs, and can't change the value.
// The real projects-api handler on an in-memory SQLite; made-up people and projects.
// Run:  node --no-warnings worker/tools/test-project-money.mjs
import { DatabaseSync } from "node:sqlite";
import * as projects from "../src/routes/projects-api.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
  CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
  CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, priority TEXT, status TEXT, assigned_to TEXT, site_code TEXT, raised_at TEXT, target_at TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT, data TEXT);
  CREATE TABLE sites (tenant_id INTEGER, site_number TEXT, site_name TEXT, client TEXT, postcode TEXT, active INTEGER, data TEXT);
  CREATE TABLE projects (id TEXT PRIMARY KEY, tenant_id INTEGER, number TEXT, name TEXT, site_client TEXT, site_number TEXT, status TEXT, data TEXT, created_by TEXT, created_at TEXT, updated_at TEXT);`);
const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,status,employment_type,profile) VALUES (1,?,?,?,'Active','Employed',?)");
const person = (name, type) => u.run(name, name.split(" ")[0], name.split(" ")[1], JSON.stringify({ staffType: type }));
const DIR = "Dee Director", OFF = "Olly Office", ENG = "Eve Engineer", MGR = "Max Manager";
person(DIR, "office"); person(OFF, "office"); person(ENG, "field"); person(MGR, "field");
const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
perm.run(DIR, "FullAccess"); perm.run(OFF, "Projects"); perm.run(ENG, "Projects");
perm.run(MGR, "Projects"); perm.run(MGR, "ProjectsAdmin");   // an engineer who manages projects, but is not office staff
db.prepare("INSERT INTO projects VALUES ('PRJ-1',1,'P0900','Made Up Mill','projects','P0900','live',?,?,?,?)")
  .run(JSON.stringify({ contractValue: 48000, required: { valuations: true }, links: {} }), DIR, "2026-12-01T09:00:00Z", "2026-12-01T09:00:00Z");

const env = { DB: d1(db) };
const ctx = { pending: [], waitUntil(p) { this.pending.push(Promise.resolve(p).catch(() => {})); } };
let fail = 0, n = 0;
function ok(name, cond, detail) { n++; console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail !== undefined && !cond ? "  → " + JSON.stringify(detail) : "")); if (!cond) fail++; }
async function call(user, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await projects.handle(req, env, ctx, url, { tenantId: 1, user: { username: user }, session: {} });
  await Promise.allSettled(ctx.pending.splice(0));
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j };
}
const stored = () => JSON.parse(db.prepare("SELECT data FROM projects WHERE id='PRJ-1'").get().data).contractValue;

let r = await call(ENG, "GET", "/projects/list");
ok("an engineer's project list carries no contract value", r.j.ok && r.j.projects.length === 1 && r.j.projects[0].contractValue === null && !/48000/.test(JSON.stringify(r.j)), r.j);
ok("…and the valuations to-do still knows a value is set", r.j.projects[0].todo.some(t => t.key === "valuations" && t.done === true), r.j.projects[0].todo);
r = await call(ENG, "GET", "/project/get?id=PRJ-1");
ok("…nor does the project page", r.j.ok && r.j.project.contractValue === null && r.j.canMoney === false && !/48000/.test(JSON.stringify(r.j)), r.j);
r = await call(OFF, "GET", "/projects/list");
ok("office staff still see it", r.j.projects[0].contractValue === 48000);
r = await call(OFF, "GET", "/project/get?id=PRJ-1");
ok("…on the project page too", r.j.project.contractValue === 48000 && r.j.canMoney === true);
r = await call(DIR, "GET", "/project/get?id=PRJ-1");
ok("a director sees it", r.j.project.contractValue === 48000 && r.j.canMoney === true && r.j.canManage === true);

// An engineer who manages projects (Projects admin) but is not office staff
r = await call(MGR, "GET", "/project/get?id=PRJ-1");
ok("a field projects manager is not sent the value either", r.j.ok && r.j.canManage === true && r.j.canMoney === false && r.j.project.contractValue === null, r.j);
r = await call(MGR, "POST", "/project/update", { id: "PRJ-1", contractValue: null, required: { valuations: true } });
ok("…and can't wipe it by saving the blank they were sent", r.status === 200 && stored() === 48000 && r.j.project.contractValue === null, { s: r.status, v: stored() });
r = await call(MGR, "POST", "/project/update", { id: "PRJ-1", contractValue: 1 });
ok("…or change it", stored() === 48000, stored());
r = await call(MGR, "GET", "/project/costs?id=PRJ-1");
ok("…sees no manual costs", r.j.ok && r.j.costs.length === 0 && r.j.canManage === false, r.j);
r = await call(MGR, "POST", "/project/cost", { id: "PRJ-1", kind: "labour", username: ENG, hours: 8, date: "2026-12-02" });
ok("…and can't log a labour shift to read someone's rate back as a cost", r.status === 403, r.j);
r = await call(DIR, "POST", "/project/update", { id: "PRJ-1", contractValue: 50000 });
ok("a director can still change the value", r.j.ok && stored() === 50000 && r.j.project.contractValue === 50000, r.j);

console.log(fail ? `\n${fail} of ${n} FAILED` : `\n${n}/${n} passed`);
process.exit(fail ? 1 : 0);
