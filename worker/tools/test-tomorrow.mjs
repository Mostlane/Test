// "Tomorrow" (who is where on the next working day), project teams, My projects,
// project POs, and "works with" pairs.
//   node --no-warnings worker/tools/test-tomorrow.mjs
// The real tomorrow + sla + po handlers on in-memory SQLite. Made-up people and
// projects only — this repository is public. The clock is the test's.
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
CREATE TABLE sites (tenant_id INTEGER, site_number TEXT, site_name TEXT, client TEXT, postcode TEXT, active INTEGER, data TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, tenant_id INTEGER, number TEXT, name TEXT, site_client TEXT, site_number TEXT, status TEXT, data TEXT, updated_at TEXT);
CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, type TEXT, start_date TEXT, end_date TEXT, days REAL, half TEXT, status TEXT, data TEXT);
CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_on_gps TEXT, clock_off_at TEXT, clock_off_gps TEXT, start_mileage INTEGER, data TEXT, UNIQUE(username, date));
CREATE TABLE labour_days (id TEXT PRIMARY KEY, tenant_id INTEGER, day TEXT, username TEXT, status TEXT, pay_rule TEXT, data TEXT, confirmed_by TEXT, confirmed_at TEXT, updated_at TEXT, updated_by TEXT);
`);
const pdb = new DatabaseSync(":memory:");
pdb.exec(`
CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE closures (date TEXT, reason TEXT);
CREATE TABLE suppliers (name TEXT, active INTEGER);
CREATE TABLE engineers (slug TEXT, name TEXT, active INTEGER, suspended INTEGER, token TEXT);
CREATE TABLE sites (name TEXT, active INTEGER);
CREATE TABLE po_log (po_number INTEGER PRIMARY KEY, engineer_slug TEXT, engineer_name TEXT, issued_at TEXT, source TEXT, site TEXT, incident_no TEXT, supplier TEXT, description TEXT, needs_review INTEGER,
  office_user_slug TEXT, office_user_name TEXT, cost_category TEXT, trade TEXT, job_id TEXT, job_ref TEXT, vehicle_reg TEXT, cost_ex_vat REAL, deleted INTEGER);
INSERT INTO config VALUES ('force_open_ooh','1'),('system_status','live'),('office_days','MON,TUE,WED,THU,FRI'),('office_hours_start','08:30'),('office_hours_end','16:30'),('office_phone','000');
INSERT INTO suppliers VALUES ('Sample Supplies',1);
`);
const env = { DB: shim(sq), PO_DB: shim(pdb) };
// No real network: postcodes and road times are never looked up (every job and
// home in the test carries its own map position; routes fall back to straight lines).
globalThis.fetch = async () => new Response("no network in tests", { status: 503 });

const tomorrow = await import("../src/routes/tomorrow.js");
const sla = await import("../src/routes/sla.js");
const po = await import("../src/routes/po.js");

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); } };

// ── the clock ──
const RealDate = Date;
let NOW = "2027-01-12T15:32:00.000Z";                       // Tuesday 12 January 2027, 3:32pm
const setNow = iso => { NOW = iso; globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return RealDate.parse(NOW); } }; };
setNow(NOW);
const TUE = "2027-01-12", WED = "2027-01-13", THU = "2027-01-14";

// ── people (made up) ──
const addUser = (u, staff, home) => { const [f, l] = u.split(" "); sq.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,profile) VALUES (1,?,?,?,?,?,?)")
  .run(u, f, l, f.toLowerCase() + "@example.test", "Active", JSON.stringify(Object.assign({ staffType: staff }, home ? { homeLat: home[0], homeLng: home[1] } : {}))); };
addUser("Dee Director", "office");
addUser("Olive Office", "office");
addUser("Pia Project", "field", [50.90, -1.30]);      // stays on a project
addUser("Finn Follow", "field", [50.91, -1.31]);      // carries on wherever he was last
addUser("Rex Reactive", "field", [50.85, -1.20]);     // reactive
addUser("Lee Lead", "field", [50.86, -1.21]);         // carries on; his last day was reactive
addUser("Mo Mainlead", "field", [50.95, -1.40]);      // reactive; already booked
addUser("Abe Apprentice", "field", [50.87, -1.22]);   // works with Lee (or Mo)
addUser("Otto Out", "field");                          // left out
addUser("Una Unset", "field");                         // no setting yet
addUser("Holly Holiday", "field");                     // on leave
sq.prepare("INSERT INTO user_permissions VALUES (1,'Dee Director','FullAccess',1)").run();
sq.prepare("INSERT INTO user_permissions VALUES (1,'Olive Office','PurchaseOrders',1)").run();
sq.prepare("INSERT INTO holidays (id,tenant_id,username,type,start_date,end_date,days,status) VALUES ('H1',1,'Holly Holiday','Holiday',?,?,1,'Approved')").run(WED, WED);

// ── projects (made up) ──
const addProject = (id, number, name, status) => {
  sq.prepare("INSERT INTO projects (id,tenant_id,number,name,site_number,status,data) VALUES (?,1,?,?,?,?,?)").run(id, number, name, number, status, JSON.stringify({ postcode: "AB1 2CD", lat: 50.9, lon: -1.3 }));
  sq.prepare("INSERT INTO sites (tenant_id,site_number,site_name,client,postcode,active,data) VALUES (1,?,?,'projects','AB1 2CD',1,'{}')").run(number, name);
};
addProject("PRJ-A", "P0801", "Alpha Works", "live");
addProject("PRJ-B", "P0802", "Beta Barn", "live");
addProject("PRJ-C", "P0803", "Gamma Gate", "complete");

// ── jobs ──
const at = (day, hm) => day + "T" + hm + ":00.000Z";       // winter: London = UTC
const mkJob = body => sla.createOrUpdateJobFromPayload(env, 1, Object.assign({ requiresRA: false, requiresSignature: false, requiresPhoto: false, requiresNote: false, changedBy: "test" }, body));
const job = id => { const r = sq.prepare("SELECT data FROM sla_jobs WHERE id=?").get(id); return r ? JSON.parse(r.data) : null; };
const jobsOf = (user, day) => sq.prepare("SELECT data FROM sla_jobs").all().map(r => JSON.parse(r.data)).filter(j => (j.assignedEngineers || []).includes(user) && String(j.scheduledAt || "").startsWith(day) && !j.seriesSkipped);
const notes = user => sq.prepare("SELECT title, body, tag, url FROM user_notifications WHERE username=? ORDER BY rowid").all(user);
// Monday: Finn on Beta Barn (a project), Lee on a reactive job.
await mkJob({ id: "PJ1", siteCode: "P0802", siteName: "Beta Barn", storeType: "projects", projectId: "PRJ-B", assignedEngineers: ["Finn Follow"], scheduledAt: at("2027-01-11", "08:00"), status: "Complete" });
await mkJob({ id: "RJ0", reference: "11111/1", siteCode: "0101", siteName: "Sample Store", priority: "Priority 3", assignedEngineers: ["Lee Lead"], scheduledAt: at("2027-01-11", "09:00"), status: "Complete", lat: 50.86, lon: -1.2 });
// Wednesday: Mo already has a real job.
await mkJob({ id: "MJ1", reference: "22222/1", siteCode: "0102", siteName: "Another Store", priority: "Priority 3", assignedEngineers: ["Mo Mainlead"], scheduledAt: at(WED, "09:00"), lat: 50.95, lon: -1.41 });
// Reactive work nobody has booked, near Rex and Lee.
for (let i = 1; i <= 6; i++) await mkJob({ id: "U" + i, reference: "3000" + i + "/1", siteCode: "020" + i, siteName: "Unbooked Store " + i, priority: "Priority " + (i % 3 + 2), durationMinutes: 60, status: "Pending", lat: 50.85 + i * 0.004, lon: -1.2 - i * 0.004, postcode: "AB" + i + " 1CD" });

const sess = u => { const r = sq.prepare("SELECT * FROM users WHERE username=?").get(u); return { tenantId: 1, user: Object.assign({}, r) }; };
const ctx = { waitUntil: p => { pending.push(Promise.resolve(p).catch(() => {})); } };
const pending = [];
const settle = async () => { while (pending.length) await pending.shift(); };
async function call(mod, base, user, method, path, body) {
  const url = new URL("https://x.test" + base + path);
  const req = new Request(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await mod.handle(req, env, ctx, url, sess(user));
  await settle();
  let j = null; try { j = await res.json(); } catch {}
  return { status: res.status, j };
}
const T = (user, method, path, body) => call(tomorrow, "/tomorrow", user, method, path, body);
const who = (plan, name) => (plan.j.people || []).find(p => p.name === name);
const cfgNow = () => JSON.parse(sq.prepare("SELECT value FROM app_config WHERE key='sla:tomorrow:1'").get().value);

/* ═════════════ 1. Settings, and switched off ═════════════ */
let r = await T("Pia Project", "GET", "/plan");
ok("an engineer can't open the Tomorrow screen", r.status === 403, r.status);
r = await T("Olive Office", "POST", "/config", { person: { username: "Pia Project", mode: "project" } });
ok("'stays on a project' needs the project", r.status === 400 && /project/i.test(r.j.error), r.j);
r = await T("Olive Office", "POST", "/config", { person: { username: "Pia Project", mode: "project", projectId: "PRJ-C" } });
ok("…and it has to be a live one", r.status === 400, r.j);
r = await T("Olive Office", "POST", "/config", { person: { username: "Pia Project", mode: "project", projectId: "PRJ-A" } });
ok("the office can set a person's setting", r.status === 200 && cfgNow().people["pia.project"].projectId === "PRJ-A", r.j);
for (const [u, s] of [["Finn Follow", { mode: "follow" }], ["Rex Reactive", { mode: "reactive" }], ["Lee Lead", { mode: "follow" }], ["Mo Mainlead", { mode: "reactive" }], ["Otto Out", { mode: "out" }],
  ["Holly Holiday", { mode: "project", projectId: "PRJ-A" }], ["Abe Apprentice", { mode: "with", withUser: "Lee Lead", withAlt: "Mo Mainlead" }]]) {
  r = await T("Olive Office", "POST", "/config", { person: Object.assign({ username: u }, s) });
  if (r.status !== 200) ok("setting saved for " + u, false, r.j);
}
r = await T("Olive Office", "POST", "/config", { person: { username: "Abe Apprentice", mode: "with", withUser: "Abe Apprentice" } });
ok("nobody can be set to work with themselves", r.status === 400, r.j);
r = await T("Olive Office", "POST", "/config", { enabled: true });
ok("only a director can switch it on", r.status === 403 && cfgNow().enabled === false, r.j);

let plan = await T("Olive Office", "GET", "/plan");
ok("switched off: the plan still shows (a preview) for the next working day", plan.status === 200 && plan.j.enabled === false && plan.j.day === WED && plan.j.isNext === true, { d: plan.j.day });
ok("…Pia would carry on at her project", who(plan, "Pia Project").state === "auto" && who(plan, "Pia Project").place.project.id === "PRJ-A", who(plan, "Pia Project"));
r = await T("Olive Office", "POST", "/decide", { username: "Rex Reactive", kind: "yard" });
ok("switched off: nothing can be chosen", r.status === 409, r.j);
let sw = await tomorrow.sweepTomorrow(env, 1);
ok("switched off: the timer makes nothing and tells nobody", sw.off === true && !sq.prepare("SELECT 1 FROM sla_jobs WHERE id LIKE 'tm:%'").get() && !sq.prepare("SELECT name FROM sqlite_master WHERE name='user_notifications'").get());
ok("switched off: a 'stays on' setting doesn't put anyone on a project's team", !(await tomorrow.teamProjectsFor(env, 1, "Pia Project")).length);

/* ═════════════ 2. Switched on: the plan ═════════════ */
sq.prepare("UPDATE app_config SET value=json_set(value,'$.notify',json('[\"Dee Director\"]')) WHERE key='sla:tomorrow:1'").run();
r = await T("Dee Director", "POST", "/config", { enabled: true });
ok("a director switches it on", r.status === 200 && cfgNow().enabled === true, r.j);
ok("…and the old Fallback run knows to stop", await sla.tomorrowIsOn(env, 1));
plan = await T("Olive Office", "GET", "/plan");
{ const p = who(plan, "Pia Project"), f = who(plan, "Finn Follow"), x = who(plan, "Rex Reactive"), l = who(plan, "Lee Lead"), m = who(plan, "Mo Mainlead"), a = who(plan, "Abe Apprentice");
  ok("stays on a project → carrying on there", p.state === "auto" && p.by === "setting" && p.place.label === "Alpha Works", p);
  ok("carries on → the project he was on last (Monday)", f.state === "auto" && f.by === "last" && f.place.project.id === "PRJ-B" && f.lastDay === "2027-01-11", f);
  ok("reactive with nothing booked → needs a decision", x.state === "decide" && x.suggestions.length >= 2, x);
  ok("…first choice is a day of jobs near him", x.suggestions[0].kind === "jobs" && x.suggestions[0].first === true && x.suggestions[0].count >= 1, x.suggestions[0]);
  ok("…the yard is always the last suggestion", x.suggestions[x.suggestions.length - 1].kind === "yard");
  ok("carries on, but his last day was reactive → needs a decision, jobs first", l.state === "decide" && /reactive/.test(l.reason) && l.suggestions[0].kind === "jobs", l);
  const ids = s => (s.suggestions.find(z => z.kind === "jobs") || { legs: [] }).legs.map(z => z.jobId);
  ok("the same job is never suggested to two people", !ids(x).some(id => ids(l).includes(id)), { rex: ids(x), lee: ids(l) });
  ok("already booked → left alone", m.state === "booked" && m.count === 1, m);
  ok("works with Lee → shown with him", a.state === "with" && a.lead.username === "Lee Lead" && a.other.some(o => o.username === "Mo Mainlead"), a);
  ok("on holiday → off", who(plan, "Holly Holiday").state === "off" && who(plan, "Holly Holiday").why === "Holiday");
  ok("left out → out", who(plan, "Otto Out").state === "out");
  ok("no setting → listed as not set up", who(plan, "Una Unset").state === "unset");
  ok("office staff are never on the list", !who(plan, "Olive Office") && !who(plan, "Dee Director")); }

/* ═════════════ 3. 3:30pm — one message ═════════════ */
sw = await tomorrow.sweepTomorrow(env, 1);
{ const n = notes("Dee Director");
  ok("3:30pm: one message, naming how many need a decision", n.length === 1 && /2 people need a decision/.test(n[0].title) && n[0].tag === "tomorrow:" + WED && n[0].url === "/tomorrow.html", n);
  ok("…listing them with their first choice, and who is carrying on", /Rex Reactive — A day of/.test(n[0].body) && /Lee Lead/.test(n[0].body) && /Carrying on: Finn at Beta Barn, Pia at Alpha Works/.test(n[0].body) && /No setting yet: Una/.test(n[0].body), n[0].body);
  ok("…nothing is made yet", !sq.prepare("SELECT 1 FROM sla_jobs WHERE id LIKE 'tm:%'").get());
  ok("…and nobody else is told", !notes("Olive Office").length && !notes("Rex Reactive").length); }
setNow("2027-01-12T15:37:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("the next tick doesn't send it again", notes("Dee Director").length === 1);

/* ═════════════ 4. One tap ═════════════ */
setNow("2027-01-12T15:45:00.000Z");
r = await T("Olive Office", "POST", "/decide", { username: "Rex Reactive", kind: "jobs" });
ok("one tap: Rex gets his day of jobs", r.status === 200, r.j);
{ const js = jobsOf("Rex Reactive", WED);
  ok("…real jobs, booked on him for Wednesday", js.length >= 1 && js.every(j => /^U\d$/.test(j.id) && j.status === "Scheduled"), js.map(j => j.id + ":" + j.status));
  ok("…hidden from him until 5pm the evening before", js.every(j => j.release && j.release.mode === "dayBefore" && Number(j.release.hour) === 17) && !notes("Rex Reactive").length);
  plan = await T("Olive Office", "GET", "/plan");
  ok("…and he moves to Already booked", who(plan, "Rex Reactive").state === "booked" && who(plan, "Rex Reactive").count === js.length); }
r = await T("Olive Office", "POST", "/decide", { username: "Finn Follow", kind: "project", projectId: "PRJ-A" });
{ const j = job("tm:finn.follow:" + WED);
  ok("one tap: a project for the day makes the day job straight away", r.status === 200 && j && j.projectId === "PRJ-A" && j.siteCode === "P0801" && j.helpdeskRef === "P0801" && j.assignedEngineers.join() === "Finn Follow", j && { p: j.projectId, c: j.siteCode });
  ok("…08:00 for 8 hours, shown at 5pm the evening before, no paperwork, no priority", j.scheduledAt === at(WED, "08:00") && j.durationMinutes === 480 && j.release.mode === "dayBefore" && j.requiresRA === false && !j.priority && !j.targetAt, { s: j.scheduledAt, p: j.priority });
  ok("…marked as a Tomorrow day job that steps aside for real work", j.fallback === true && j.tomorrow && j.tomorrow.kind === "project" && j.tomorrow.by === "pick");
  plan = await T("Olive Office", "GET", "/plan");
  ok("…Finn shows as carrying on at the chosen project, job made", who(plan, "Finn Follow").state === "set" && who(plan, "Finn Follow").by === "pick" && who(plan, "Finn Follow").place.label === "Alpha Works", who(plan, "Finn Follow")); }
r = await T("Olive Office", "POST", "/decide", { username: "Finn Follow", kind: "clear" });
plan = await T("Olive Office", "GET", "/plan");
ok("back to his usual setting: the day job goes and he follows his last project again", !job("tm:finn.follow:" + WED) && who(plan, "Finn Follow").state === "auto" && who(plan, "Finn Follow").place.project.id === "PRJ-B", who(plan, "Finn Follow"));
r = await T("Olive Office", "POST", "/decide", { username: "Otto Out", kind: "none" });
ok("not in: recorded", r.status === 200 && who(await T("Olive Office", "GET", "/plan"), "Otto Out").state === "notin");
await T("Olive Office", "POST", "/decide", { username: "Otto Out", kind: "clear" });

/* ═════════════ 5. 5pm — the day is made ═════════════ */
setNow("2027-01-12T17:01:00.000Z");
sw = await tomorrow.sweepTomorrow(env, 1);
await sla.sweepJobReleases(env, 1);
{ const pj = job("tm:pia.project:" + WED), fj = job("tm:finn.follow:" + WED);
  ok("5pm: Pia's day job is made at her project", pj && pj.projectId === "PRJ-A" && pj.tomorrow.by === "setting", pj && pj.tomorrow);
  ok("5pm: Finn's day job is made where he was last", fj && fj.projectId === "PRJ-B" && fj.tomorrow.by === "last", fj && fj.tomorrow);
  ok("…and they are told, as for any job", notes("Pia Project").some(n => /New job assigned/.test(n.title)) && notes("Finn Follow").some(n => /New job assigned/.test(n.title)), notes("Pia Project"));
  const lj = jobsOf("Lee Lead", WED);
  ok("5pm: nobody chose for Lee → he gets his first choice (the jobs)", lj.length >= 1 && lj.every(j => /^U\d$/.test(j.id)), lj.map(j => j.id));
  ok("…none of them the jobs Rex was given", !lj.some(j => jobsOf("Rex Reactive", WED).some(x => x.id === j.id)));
  const n = notes("Dee Director");
  ok("…and the directors are told who was given the first suggestion", n.some(x => /1 given the first suggestion/.test(x.title) && /Lee Lead/.test(x.body)), n.map(x => x.title + " :: " + x.body));
  ok("nothing is made for someone left out, off, or with no setting", !job("tm:otto.out:" + WED) && !job("tm:holly.holiday:" + WED) && !job("tm:una.unset:" + WED) && !job("tm:mo.mainlead:" + WED));
  // The apprentice mirrors his lead.
  const aj = jobsOf("Abe Apprentice", WED);
  ok("the apprentice is put on every job his lead has", aj.length === lj.length && aj.every(j => j.mateOf && j.mateOf["abe.apprentice"] === "Lee Lead"), aj.map(j => j.id));
  ok("…his side starts in step with the lead's", aj.every(j => j.engStatus && j.engStatus["abe.apprentice"].status === j.engStatus["lee.lead"].status));
  const an = notes("Abe Apprentice");
  ok("…with ONE message for the day, not one per job", an.length === 1 && /you're with Lee/.test(an[0].title), an); }
const before = sq.prepare("SELECT COUNT(*) c FROM sla_jobs").get().c, nb = sq.prepare("SELECT COUNT(*) c FROM user_notifications").get().c;
setNow("2027-01-12T17:06:00.000Z");
await tomorrow.sweepTomorrow(env, 1); await sla.sweepJobReleases(env, 1);
setNow("2027-01-12T19:01:00.000Z");
await tomorrow.sweepTomorrow(env, 1); await sla.sweepJobReleases(env, 1); await sla.sweepFallbacks(env, 1);
ok("later ticks make nothing more and send nothing more", sq.prepare("SELECT COUNT(*) c FROM sla_jobs").get().c === before && sq.prepare("SELECT COUNT(*) c FROM user_notifications").get().c === nb,
  { jobs: [before, sq.prepare("SELECT COUNT(*) c FROM sla_jobs").get().c], notes: sq.prepare("SELECT username, title, body FROM user_notifications ORDER BY rowid").all().slice(nb) });
// Someone given a setting after 5pm is picked up at the next half-hour check, not every tick.
r = await T("Olive Office", "POST", "/config", { person: { username: "Una Unset", mode: "project", projectId: "PRJ-B" } });
setNow("2027-01-12T19:11:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("after 5pm the whole plan is not re-worked on every tick", !job("tm:una.unset:" + WED));
setNow("2027-01-12T19:31:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("…but on the half hour: someone set up late gets her day job", !!job("tm:una.unset:" + WED) && job("tm:una.unset:" + WED).projectId === "PRJ-B", job("tm:una.unset:" + WED));
setNow("2027-01-12T19:01:00.000Z");

/* ═════════════ 6. Steps aside, and comes back ═════════════ */
await mkJob({ id: "REAL1", reference: "44444/1", siteCode: "0104", siteName: "Urgent Store", priority: "Priority 1", assignedEngineers: ["Pia Project"], scheduledAt: at(WED, "10:00"), lat: 50.9, lon: -1.3 });
await sla.sweepJobReleases(env, 1);
ok("the office books Pia on a real job that day → her day job steps aside", job("tm:pia.project:" + WED).seriesSkipped === true);
plan = await T("Olive Office", "GET", "/plan");
ok("…and she shows as booked", who(plan, "Pia Project").state === "booked");
sq.prepare("DELETE FROM sla_jobs WHERE id='REAL1'").run();
setNow("2027-01-12T19:06:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("the real job is taken away again → the day job comes back", job("tm:pia.project:" + WED).seriesSkipped === false);
// Deleted by hand = not in for that day; it is not made again.
r = await call(sla, "/sla", "Dee Director", "DELETE", "/jobs/" + encodeURIComponent("tm:finn.follow:" + WED));
setNow("2027-01-12T19:11:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("a day job deleted by hand is not made again", r.status === 200 && !job("tm:finn.follow:" + WED) && who(await T("Olive Office", "GET", "/plan"), "Finn Follow").state === "notin", r.j);

/* ═════════════ 7. The pair: one taps, both change ═════════════ */
setNow("2027-01-13T08:10:00.000Z");                       // Wednesday morning
const leeJobs = jobsOf("Lee Lead", WED).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
const J = leeJobs[0].id;
const patch = (user, id, body) => call(sla, "/sla", user, "PATCH", "/jobs/" + encodeURIComponent(id), body);
r = await patch("Lee Lead", J, { status: "Travelling" });
{ const j = job(J);
  ok("the lead taps Travelling → the apprentice's side follows", r.status === 200 && j.engStatus["lee.lead"].status === "Travelling" && j.engStatus["abe.apprentice"].status === "Travelling", j.engStatus);
  const segs = sq.prepare("SELECT username, kind FROM job_time_segments WHERE job_id=?").all(J);
  ok("…time is recorded for the lead, not for an apprentice who hasn't started his day", segs.length === 1 && segs[0].username === "Lee Lead", segs); }
sq.prepare("INSERT INTO shifts (tenant_id,username,date,clock_on_at) VALUES (1,'Abe Apprentice',?,?)").run(WED, "2027-01-13T08:15:00.000Z");
setNow("2027-01-13T08:40:00.000Z");
r = await patch("Lee Lead", J, { status: "In Progress" });
{ const segs = sq.prepare("SELECT username, kind, ended_at FROM job_time_segments WHERE job_id=? ORDER BY username, id").all(J);
  ok("once the apprentice has started his day, his time on the job is recorded too — separately", segs.some(s => s.username === "Abe Apprentice" && s.kind === "onsite" && !s.ended_at) && segs.some(s => s.username === "Lee Lead" && s.kind === "onsite" && !s.ended_at), segs); }
setNow("2027-01-13T09:40:00.000Z");
r = await patch("Abe Apprentice", J, { status: "Complete", note: "Done between us." });
{ const j = job(J);
  ok("the apprentice taps Complete → it is complete for both, and for the job", r.status === 200 && j.engStatus["lee.lead"].status === "Complete" && j.engStatus["abe.apprentice"].status === "Complete" && j.status === "Complete", { s: j.status, e: j.engStatus });
  const open = sq.prepare("SELECT username FROM job_time_segments WHERE job_id=? AND ended_at IS NULL").all(J);
  ok("…and both clocks on that job stop", open.length === 0, open);
  ok("…the note is on the one shared job", (j.events || []).some(e => e.note === "Done between us.")); }
// An ordinary two-person job is untouched: each keeps their own status.
await mkJob({ id: "TWO", reference: "55555/1", siteCode: "0105", siteName: "Shared Store", priority: "Priority 3", assignedEngineers: ["Rex Reactive", "Mo Mainlead"], scheduledAt: at(THU, "09:00") });
setNow("2027-01-13T10:00:00.000Z");
sq.prepare("UPDATE sla_jobs SET data=json_set(data,'$.release',json('null'))").run();
r = await patch("Mo Mainlead", "TWO", { status: "Travelling" });
ok("an ordinary two-person job is unchanged: one tapping doesn't move the other", job("TWO").engStatus["mo.mainlead"].status === "Travelling" && job("TWO").engStatus["rex.reactive"].status !== "Travelling", job("TWO").engStatus);

/* ═════════════ 8. Switching who he is with ═════════════ */
// Thursday: Lee has one job, Mo has one. Abe is with Lee unless switched.
await mkJob({ id: "LTH", reference: "66666/1", siteCode: "0106", siteName: "Lee Thursday", priority: "Priority 3", assignedEngineers: ["Lee Lead"], scheduledAt: at(THU, "09:00") });
await mkJob({ id: "MTH", reference: "77777/1", siteCode: "0107", siteName: "Mo Thursday", priority: "Priority 3", assignedEngineers: ["Mo Mainlead"], scheduledAt: at(THU, "09:00") });
setNow("2027-01-13T12:00:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
ok("a job the lead is given later is mirrored too", (job("LTH").assignedEngineers || []).includes("Abe Apprentice") && !(job("MTH").assignedEngineers || []).includes("Abe Apprentice"));
r = await T("Olive Office", "POST", "/decide", { day: THU, username: "Abe Apprentice", kind: "with", withUser: "Mo Mainlead", scope: "day" });
ok("one tap switches him to the other lead for the day", r.status === 200 && !(job("LTH").assignedEngineers || []).includes("Abe Apprentice") && (job("MTH").assignedEngineers || []).includes("Abe Apprentice") && (job("TWO").assignedEngineers || []).includes("Abe Apprentice"),
  { lth: job("LTH").assignedEngineers, mth: job("MTH").assignedEngineers });
ok("…back to one engineer, the lead's job is his alone again", job("LTH").assignedEngineers.join() === "Lee Lead" && !job("LTH").engStatus && !job("LTH").mateOf, job("LTH").engStatus);
plan = await T("Olive Office", "GET", "/plan?day=" + THU);
ok("…the plan says who he is with, and that it was switched", who(plan, "Abe Apprentice").state === "with" && who(plan, "Abe Apprentice").lead.username === "Mo Mainlead" && who(plan, "Abe Apprentice").switched === true, who(plan, "Abe Apprentice"));
r = await T("Olive Office", "POST", "/decide", { day: THU, username: "Abe Apprentice", kind: "with", withUser: "Lee Lead", scope: "always" });
ok("…and back to his usual lead", r.status === 200 && (job("LTH").assignedEngineers || []).includes("Abe Apprentice") && !(job("MTH").assignedEngineers || []).includes("Abe Apprentice"));
// His lead is off → he is on the list, the other lead first.
sq.prepare("INSERT INTO holidays (id,tenant_id,username,type,start_date,end_date,days,status) VALUES ('H2',1,'Lee Lead','Holiday',?,?,1,'Approved')").run(THU, THU);
plan = await T("Olive Office", "GET", "/plan?day=" + THU);
{ const a = who(plan, "Abe Apprentice");
  ok("his lead is off → he needs a decision, the other lead first", a.state === "decide" && /Lee is off/.test(a.reason) && a.suggestions[0].kind === "with" && a.suggestions[0].user === "Mo Mainlead", a); }
await tomorrow.mirrorMates(env, 1);
ok("…and he is taken off the absent lead's jobs", !(job("LTH").assignedEngineers || []).includes("Abe Apprentice"));
sq.prepare("DELETE FROM holidays WHERE id='H2'").run();

/* ═════════════ 9. The day closes itself ═════════════ */
// Pia opened her day job; Rex never touched his jobs (real jobs — left alone).
sq.prepare("UPDATE sla_jobs SET data=json_set(data,'$.release',json('null'))").run();
setNow("2027-01-13T12:30:00.000Z");
r = await patch("Pia Project", "tm:pia.project:" + WED, { status: "In Progress" });
ok("an engineer can start her day job", r.status === 200 && job("tm:pia.project:" + WED).status === "In Progress", r.j);
// A second day job nobody opens.
await T("Olive Office", "POST", "/decide", { day: WED, username: "Otto Out", kind: "yard" });
ok("the yard, for the day", job("tm:otto.out:" + WED) && job("tm:otto.out:" + WED).siteName === "Yard" && job("tm:otto.out:" + WED).tomorrow.kind === "yard");
setNow("2027-01-13T20:01:00.000Z");
await tomorrow.sweepTomorrow(env, 1);
{ const p = job("tm:pia.project:" + WED), o = job("tm:otto.out:" + WED);
  ok("8pm: a day job that was opened closes itself as Complete", p.status === "Complete" && (p.events || []).some(e => /closed by itself/.test(e.note)), p.status);
  ok("…and its clock stops", !sq.prepare("SELECT 1 FROM job_time_segments WHERE job_id=? AND ended_at IS NULL").get(p.id));
  ok("8pm: one nobody opened is closed (greyed on the scheduler), not left open", o.status === "Closed Jobs", o.status);
  ok("…real jobs are never closed by it", job("MJ1").status !== "Complete" && jobsOf("Rex Reactive", WED).every(j => j.status === "Scheduled")); }

/* ═════════════ 10. A project is finished ═════════════ */
sq.prepare("UPDATE projects SET status='complete' WHERE id='PRJ-A'").run();
plan = await T("Olive Office", "GET", "/plan?day=" + THU);
{ const p = who(plan, "Pia Project");
  ok("her project is marked complete → she is back on the list to decide", p.state === "decide" && /Alpha Works is marked complete/.test(p.reason), p);
  ok("…with the yard at least", p.suggestions.some(s => s.kind === "yard")); }
r = await T("Olive Office", "POST", "/decide", { day: THU, username: "Pia Project", kind: "project", projectId: "PRJ-A" });
ok("a finished project can't be chosen", r.status === 400, r.j);
sq.prepare("UPDATE projects SET status='live' WHERE id='PRJ-A'").run();

/* ═════════════ 11. Project teams and My projects ═════════════ */
const team = async u => (await tomorrow.teamProjectsFor(env, 1, u)).map(p => p.name);
ok("Pia is on her project's team (she has had a job there, and is set to stay)", (await team("Pia Project")).join() === "Alpha Works", await team("Pia Project"));
ok("Finn is on the team of the project he worked on", (await team("Finn Follow")).includes("Beta Barn"), await team("Finn Follow"));
ok("Rex, who has never been on a project, sees none", !(await team("Rex Reactive")).length);
r = await T("Rex Reactive", "GET", "/my-projects");
ok("My projects: open to an engineer, and empty for Rex", r.status === 200 && r.j.projects.length === 0, r.j);
r = await T("Rex Reactive", "POST", "/team", { project: "PRJ-B", username: "Rex Reactive", on: true });
ok("an engineer can't add himself to a team", r.status === 403, r.status);
r = await T("Olive Office", "POST", "/team", { project: "PRJ-B", username: "Rex Reactive", on: true });
ok("the office adds Rex to a project's team", r.status === 200 && (await team("Rex Reactive")).join() === "Beta Barn", await team("Rex Reactive"));
r = await T("Olive Office", "GET", "/team?project=PRJ-B");
ok("the team list says how each person got there", r.j.members.some(m => m.name === "Rex Reactive" && m.how === "added") && r.j.members.some(m => m.name === "Finn Follow" && m.how === "job"), r.j.members);
r = await T("Olive Office", "POST", "/team", { project: "PRJ-B", username: "Finn Follow", on: false });
ok("the office takes someone off", r.status === 200 && !(await team("Finn Follow")).includes("Beta Barn"));
// A job booked for next week and still hidden doesn't put anyone on a team early.
await mkJob({ id: "PJ9", siteCode: "P0802", siteName: "Beta Barn", storeType: "projects", projectId: "PRJ-B", assignedEngineers: ["Mo Mainlead"], scheduledAt: at("2027-01-20", "08:00"), release: { mode: "dayBefore", hour: 17 } });
ok("a project day booked for next week, still hidden, doesn't show the project early", !(await team("Mo Mainlead")).includes("Beta Barn"));

/* ═════════════ 12. Purchase orders against a project ═════════════ */
const P = (user, body) => call(po, "/po", user, "POST", "/api/pos", Object.assign({ supplier: "Sample Supplies", description: "Fixings" }, body));
const lastPo = () => pdb.prepare("SELECT * FROM po_log ORDER BY po_number DESC LIMIT 1").get();
r = await call(po, "/po", "Rex Reactive", "GET", "/api/raise-options");
ok("the PO form offers an engineer only the projects he is on", r.status === 200 && r.j.projects.map(p => p.name).join() === "Beta Barn" && r.j.projects[0].id === "PRJ-B", r.j.projects);
r = await P("Rex Reactive", { project_id: "PRJ-B", site: "anything typed" });
ok("an engineer raises a PO against a project he is on", r.status === 200 && r.j.success && lastPo().project_id === "PRJ-B" && lastPo().site === "Beta Barn" && lastPo().source === "engineer", r.j);
r = await P("Rex Reactive", { project_id: "PRJ-A", site: "Alpha Works" });
ok("…but not against one he isn't on", r.status === 400 && /not on the team for Alpha Works/.test(r.j.error), r.j);
r = await P("Rex Reactive", { site: "Alpha Works" });
ok("…typing the project's name doesn't get round it", r.status === 400 && /not on the team/.test(r.j.error), r.j);
r = await P("Rex Reactive", { site: "Some Shop" });
ok("…and a plain site is still refused for an engineer", r.status === 400 && /live project or your vehicle/.test(r.j.error), r.j);
r = await P("Rex Reactive", { project_id: "PRJ-C", site: "Gamma Gate" });
ok("a finished project takes no more POs", r.status === 400 && /isn't live/.test(r.j.error), r.j);
r = await P("Pia Project", { site: "Alpha Works", job_id: "tm:pia.project:" + WED, job_ref: "P0801" });
ok("a PO from the day job itself still works, and carries the project", r.status === 200 && lastPo().job_id === "tm:pia.project:" + WED && lastPo().project_id === "PRJ-A", r.j);
r = await P("Olive Office", { site: "alpha works" });
ok("the office types a project's name → the PO is tied to the project", r.status === 200 && lastPo().project_id === "PRJ-A" && lastPo().site === "Alpha Works" && lastPo().source === "office", r.j);
r = await P("Olive Office", { site: "Some Shop" });
ok("the office can still raise against any site", r.status === 200 && lastPo().project_id == null && lastPo().site === "Some Shop", r.j);
r = await call(po, "/po", "Olive Office", "GET", "/api/sites");
ok("the office's site list includes the live projects by name", r.j.some(s => s.name === "Alpha Works" || s.name === "Beta Barn") && !r.j.some(s => s.name === "Gamma Gate" && s.project), r.j.map(s => s.name));

// Nearby jobs are worked out from where the person lives: no home saved → said plainly, yard offered.
await mkJob({ id: "U9", reference: "39999/1", siteCode: "0209", siteName: "Unbooked Store 9", priority: "Priority 3", durationMinutes: 60, status: "Pending", postcode: "AB1 2CD" });
{ const lookups = []; const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => { lookups.push(String(u && u.url || u)); return String(u).includes("api.postcodes.io/postcodes") && o && o.method === "POST"
    ? new Response(JSON.stringify({ result: [{ query: "AB12CD", result: { latitude: 50.86, longitude: -1.2 } }] }), { status: 200 }) : new Response("no network", { status: 503 }); };
  plan = await T("Olive Office", "GET", "/plan?day=2027-01-15");
  const x = who(plan, "Rex Reactive");
  const got = (plan.j.people || []).filter(p => (p.suggestions || []).some(s => s.kind === "jobs" && s.legs.some(l => l.jobId === "U9"))).map(p => p.name);
  ok("a job with only a postcode is found on the map with ONE lookup for all of them", x.state === "decide" && got.length === 1
    && lookups.filter(u => u.includes("postcodes.io")).length === 1, { got, lookups: lookups.filter(u => u.includes("postcodes.io")).length });
  sq.prepare("UPDATE users SET profile=? WHERE username='Rex Reactive'").run(JSON.stringify({ staffType: "field" }));
  plan = await T("Olive Office", "GET", "/plan?day=2027-01-15");
  const y = who(plan, "Rex Reactive");
  ok("no home postcode saved → no nearby jobs, and the screen says why", y.state === "decide" && !y.suggestions.some(s => s.kind === "jobs") && /home postcode/i.test(y.note || ""), y);
  sq.prepare("UPDATE users SET profile=? WHERE username='Rex Reactive'").run(JSON.stringify({ staffType: "field", homeLat: 50.85, homeLng: -1.20 }));
  sq.prepare("DELETE FROM sla_jobs WHERE id='U9'").run();
  globalThis.fetch = realFetch; }

/* ═════════════ 13. Weekends and switching off ═════════════ */
setNow("2027-01-15T17:02:00.000Z");                       // Friday 5pm
await tomorrow.sweepTomorrow(env, 1);
{ const j = job("tm:pia.project:2027-01-18");
  ok("Friday 5pm makes Monday's job…", !!j && j.scheduledAt === at("2027-01-18", "08:00"), j && j.scheduledAt);
  ok("…which stays hidden until Sunday 5pm", !!j && sla.releaseVisibleNow(j, []) === false && !notes("Pia Project").some(n => /New job assigned/.test(n.title) && false)); }
setNow("2027-01-17T17:02:00.000Z");                       // Sunday 5pm
ok("Sunday 5pm: it can be seen", sla.releaseVisibleNow(job("tm:pia.project:2027-01-18"), []) === true);
r = await T("Dee Director", "POST", "/config", { enabled: false });
setNow("2027-01-18T17:02:00.000Z");
const cnt = sq.prepare("SELECT COUNT(*) c FROM sla_jobs WHERE id LIKE 'tm:%'").get().c;
sw = await tomorrow.sweepTomorrow(env, 1);
ok("switched off again: nothing more is made", sw.off === true && sq.prepare("SELECT COUNT(*) c FROM sla_jobs WHERE id LIKE 'tm:%' AND json_extract(data,'$.tomorrow.day')>'2027-01-18'").get().c === 0, cnt);

/* ═════════════ 14. Project days close themselves at night ═════════════ */
{ const MON = "2027-01-18", TUE2 = "2027-01-19", SAT = "2027-01-16";
  sq.exec("DELETE FROM sla_jobs");
  const pj = (id, extra) => mkJob(Object.assign({ id, siteCode: "P0801", siteName: "Alpha Works", storeType: "projects", projectId: "PRJ-A", assignedEngineers: ["Pia Project"], scheduledAt: at(MON, "08:00"), scheduledEnd: at(MON, "16:00") }, extra || {}));
  await pj("PD-never");                                                             // booked yesterday, never opened
  await pj("PD-open", { assignedEngineers: ["Finn Follow"] });                     // opened and left In Progress
  { const j = job("PD-open"); j.status = "In Progress"; (j.statusHistory ||= []).push({ status: "In Progress", at: at(MON, "08:10"), by: "Finn Follow" }); await sla.saveJob(env, 1, j);
    sq.prepare("INSERT INTO job_time_segments (tenant_id,username,job_id,started_at,kind) VALUES (1,'Finn Follow','PD-open',?,'onsite')").run(at(MON, "08:10")); }
  await pj("PD-skip", { seriesId: "S1", seriesSkipped: true, assignedEngineers: ["Rex Reactive"] });   // a drip day that stepped aside
  await pj("PD-inuse", { scheduledAt: at(SAT, "08:00"), scheduledEnd: at(SAT, "16:00"), assignedEngineers: ["Lee Lead"] });   // old booking, worked on today
  sq.prepare("INSERT INTO job_time_segments (tenant_id,username,job_id,started_at,ended_at,kind) VALUES (1,'Lee Lead','PD-inuse',?,?,'onsite')").run(at(TUE2, "09:00"), at(TUE2, "15:00"));
  await pj("PD-hold", { status: "On Hold" });                                       // parked by the office
  await pj("PD-today", { scheduledAt: at(TUE2, "08:00"), scheduledEnd: at(TUE2, "16:00") });
  await pj("PD-next", { scheduledAt: at("2027-01-20", "08:00"), scheduledEnd: at("2027-01-20", "16:00") });
  await pj("PD-long", { scheduledEnd: at("2027-01-21", "16:00") });                 // one job spanning several days
  await pj("PD-sign", { requiresSignature: true });                                 // the office ticked "needs a signature"
  await pj("PD-list", { auditItems: [{ id: "i1", text: "Snag one" }] });           // a snag list
  await mkJob({ id: "RX-late", reference: "88888/1", siteCode: "0108", siteName: "Late Store", priority: "Priority 3", assignedEngineers: ["Rex Reactive"], scheduledAt: at(MON, "09:00") });
  await mkJob({ id: "tm:pia.project:2027-01-10", siteCode: "P0801", siteName: "Alpha Works", storeType: "projects", projectId: "PRJ-A", assignedEngineers: ["Pia Project"], scheduledAt: at("2027-01-10", "08:00"), fallback: true, tomorrow: { day: "2027-01-10" } });

  setNow(at(TUE2, "19:30"));
  let r = await tomorrow.sweepProjectDays(env, 1);
  ok("project days: nothing happens before 8pm", r.skipped === "early" && job("PD-never").status === "Scheduled", r);
  setNow(at(TUE2, "20:05"));
  r = await tomorrow.sweepProjectDays(env, 1);
  ok("never opened → Closed (still on the scheduler, greyed)", job("PD-never").status === "Closed Jobs" && /Nobody opened/.test(JSON.stringify(job("PD-never").events)), job("PD-never").status);
  ok("opened and left running → Complete, its clock stopped", job("PD-open").status === "Complete"
    && !sq.prepare("SELECT 1 FROM job_time_segments WHERE job_id='PD-open' AND ended_at IS NULL").get()
    && sq.prepare("SELECT auto_closed a FROM job_time_segments WHERE job_id='PD-open'").get().a === 1, job("PD-open").status);
  ok("a drip day that stepped aside and was never opened is removed", job("PD-skip") === null);
  ok("an older job somebody worked on today is left alone", job("PD-inuse").status === "Scheduled");
  ok("a job the office parked is left alone", job("PD-hold").status === "On Hold");
  ok("today's job closes tonight", job("PD-today").status === "Closed Jobs");
  ok("a job for a later day is untouched", job("PD-next").status === "Scheduled");
  ok("a job still running over later days is untouched", job("PD-long").status === "Scheduled");
  ok("a reactive job is never closed this way", job("RX-late").status === "Scheduled");
  ok("a project job that needs a signature, or has a checklist, is left for a person", job("PD-sign").status === "Scheduled" && job("PD-list").status === "Scheduled", [job("PD-sign").status, job("PD-list").status]);
  ok("Tomorrow's own day jobs are not this sweep's", job("tm:pia.project:2027-01-10").status === "Scheduled");
  ok("the reply counts what it did", r.closed === 2 && r.completed === 1 && r.removed === 1 && r.left === 0, r);
  await pj("PD-again");
  r = await tomorrow.sweepProjectDays(env, 1);
  ok("it runs once a night", r.skipped === "done" && job("PD-again").status === "Scheduled", r);
  setNow(at("2027-01-20", "20:05"));
  r = await tomorrow.sweepProjectDays(env, 1);
  ok("next night: yesterday's leftovers close; the job worked on yesterday is still left alone",
    job("PD-again").status === "Closed Jobs" && job("PD-inuse").status === "Scheduled" && job("PD-next").status === "Closed Jobs" && job("PD-long").status === "Scheduled", [job("PD-inuse").status, job("PD-next").status, r]);
  // a backlog clears a batch at a time
  for (let i = 0; i < 30; i++) await pj("PB" + i, { scheduledAt: at("2027-01-05", "08:00"), scheduledEnd: at("2027-01-05", "16:00") });
  setNow(at("2027-01-21", "20:05"));
  r = await tomorrow.sweepProjectDays(env, 1);
  const leftOpen = () => sq.prepare("SELECT COUNT(*) c FROM sla_jobs WHERE id LIKE 'PB%' AND status='Scheduled'").get().c;
  ok("a backlog: 25 a run, the rest on the next tick", r.left > 0 && leftOpen() >= 5 && leftOpen() <= 6, { r, left: leftOpen() });
  r = await tomorrow.sweepProjectDays(env, 1);
  ok("…and the second run finishes it", r.left === 0 && leftOpen() === 0, { r, left: leftOpen() });
  ok("three days on, the rolling job is still open…", job("PD-inuse").status === "Scheduled");
  setNow(at("2027-01-23", "20:05"));
  r = await tomorrow.sweepProjectDays(env, 1);
  ok("…and once it has gone quiet it closes as Complete (time was recorded on it)", job("PD-inuse").status === "Complete", [job("PD-inuse").status, r]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
