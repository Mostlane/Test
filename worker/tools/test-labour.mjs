// Daily Labour — drives the REAL labour handler against a real SQLite
// (node:sqlite) behind a D1-shaped shim, with a second database standing in for
// SiteLog. Covers the Dec 2026 review fixes: drafts never confirm, confirm
// validates, pay follows the engineer-timesheet settings (overtime / lunch /
// commute), night work, derived travel, overlaps, honest source labels, SiteLog
// holds, site-code linking for costing, "didn't work", the approval lock, the
// office (LabourLog) view, leave on the sheet, office-clock hours and alerts.
// Run:  node --no-warnings worker/tools/test-labour.mjs
// NB: every name and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
const MON = "2026-11-02", TUE = "2026-11-03", WED = "2026-11-04", THU = "2026-11-05", FRI = "2026-11-06";   // GMT week
const MON2 = "2026-11-09", TUE2 = "2026-11-10", SAT2 = "2026-11-14";                                          // the week after
const mails = [], pushes = [];
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
    CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
    CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
    CREATE TABLE job_time_segments (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER, username TEXT, job_id TEXT, job_ref TEXT, site TEXT, postcode TEXT, started_at TEXT, ended_at TEXT, kind TEXT, auto_closed INTEGER, sitelog_visit_id TEXT, source TEXT);
    CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
    CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT, site_number TEXT);
    CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
    CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
    CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT);
    CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER, username TEXT, date TEXT, clock_in TEXT, clock_out TEXT, edited_in TEXT, edited_out TEXT, voided INTEGER);`);
  const sl = new DatabaseSync(":memory:");
  sl.exec(`CREATE TABLE people (id TEXT, portal_username TEXT, first_name TEXT, last_name TEXT, company TEXT, is_transfer_pending INTEGER DEFAULT 0, hourly_rate REAL);
    CREATE TABLE visits (id TEXT, person_id TEXT, site_code TEXT, check_in_at TEXT, check_out_at TEXT, auto_checkout INTEGER, provided_site_name TEXT);`);
  const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,'Active',?,?)");
  const add = (first, last, type, emp) => u.run(first + " " + last, first, last, first.toLowerCase() + "@x.test", emp || "Employed", JSON.stringify({ staffType: type }));
  add("Dee", "Director", "office"); add("Olly", "Office", "office"); add("Tom", "Taps", "field"); add("Sam", "Sheet", "field", "Self Employed");
  add("Dana", "Dayrate", "field", "Self Employed"); add("Nia", "Norate", "field"); add("Sid", "Sitelog", "field"); add("Mo", "Mate", "field");
  add("Cara", "Commute", "field"); add("Hal", "Holiday", "field");
  const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
  perm.run("Dee Director", "FullAccess"); perm.run("Olly Office", "LabourLog"); perm.run("Olly Office", "OfficeClock");
  // The engineer-timesheet settings — the ONE store of rates and pay rules.
  db.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({ defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8 }, byUser: {
    "Tom Taps": { rate: 20, rateType: "hour", overtimeMult: 1.5, overtimeThresholdH: 10 },
    "Sam Sheet": { rate: 25, rateType: "hour", lunch: true },
    "Dana Dayrate": { rate: 250, rateType: "day" },
    "Sid Sitelog": { rate: 18, rateType: "hour" }, "Mo Mate": { rate: 12, rateType: "hour" },
    "Cara Commute": { rate: 16, rateType: "hour", commute: true, lunch: true }, "Hal Holiday": { rate: 15, rateType: "hour" } } }));
  db.prepare("INSERT INTO app_config VALUES (1,'holiday:bankholidays:2026',?)").run(JSON.stringify([{ date: FRI, label: "Test Bank Holiday" }]));
  const site = db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,?,?,?,?,1)");
  site.run("retail", "0217", "Bearwood Store", "BH1 1AA"); site.run("els", "0674", "Liss Funeralcare", "GU1 1AA");
  site.run("projects", "P0922", "Advice Centre, 21 Long Road", "PO9 1AA"); site.run("projects", "P0926", "Depot Works", "PO1 1AA");
  db.prepare("INSERT INTO projects (id,tenant_id,number,name,status) VALUES ('PRJ-a','1.0','P0922','Advice Centre','live')").run();
  db.prepare("INSERT INTO projects (id,tenant_id,number,name,status) VALUES ('PRJ-b','1.0','P0926','Ram Raid Repair','live')").run();
  db.prepare("INSERT INTO projects (id,tenant_id,number,name,status) VALUES ('PRJ-c','1.0','P0926','Funeral Home Dilaps','live')").run();
  // A project LINKED to an existing store (its own P-number, the store's site).
  db.prepare("INSERT INTO projects (id,tenant_id,number,name,status,site_number) VALUES ('PRJ-z','1.0','P0930','Shop Refit','live','0217')").run();
  const job = db.prepare("INSERT INTO sla_jobs VALUES (?,1,?,?,?,?,?,?,?,?)");
  const J = (id, ref, status, who, code, when, data) => job.run(id, ref, "", status, who, code, when, "2026-10-30T09:00:00Z", JSON.stringify(data || {}));
  J("J1", "00035202", "Complete", "Tom Taps", "0217", MON + "T08:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Tom Taps"], orderValue: 950 });
  J("J7", "00036777", "Pending", "", "0674", null, { siteName: "Liss Funeralcare" });
  J("J9", "00037001", "Scheduled", "Sid Sitelog", "0217", MON2 + "T08:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Sid Sitelog"] });
  J("J10", "00037002", "Scheduled", "Sid Sitelog", "0674", MON2 + "T13:00:00Z", { siteName: "Liss Funeralcare", assignedEngineers: ["Sid Sitelog"] });
  J("J2", "Advice Centre", "Scheduled", "Sam Sheet", "P0922", MON + "T08:00:00Z", { siteName: "Advice Centre", projectId: "PRJ-a", assignedEngineers: ["Sam Sheet"] });
  J("J3", "Liss Funeralcare", "Scheduled", "Dana Dayrate", "0674", MON + "T08:00:00Z", { siteName: "Liss Funeralcare", elecTest: true, assignedEngineers: ["Dana Dayrate"] });
  J("J4", "Liss Funeralcare", "Scheduled", "Nia Norate", "0674", MON + "T09:00:00Z", { siteName: "Liss Funeralcare", assignedEngineers: ["Nia Norate"] });   // same ref as J3 → ambiguous
  J("J5", "00035999", "Cancelled", "Mo Mate", "0217", MON + "T10:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Mo Mate"] });
  J("J6", "00036000", "Scheduled", "Cara Commute", "0217", TUE + "T08:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Cara Commute"] });
  const seg = db.prepare("INSERT INTO job_time_segments (tenant_id,username,job_id,job_ref,site,started_at,ended_at,kind,auto_closed,sitelog_visit_id,source) VALUES (1,?,?,?,?,?,?,?,?,?,?)");
  // Tom, Monday — real taps, a clean day (08:05–16:10 at one store).
  seg.run("Tom Taps", "J1", "00035202", "Bearwood Store", MON + "T08:05:00Z", MON + "T16:10:00Z", "onsite", null, null, null);
  // Tom, Tuesday — one-minute taps done in a burst (not real time on site).
  seg.run("Tom Taps", "J1", "00035202", "Bearwood Store", TUE + "T20:38:00Z", TUE + "T20:39:00Z", "onsite", null, null, null);
  // Tom, Wednesday — never finished on the app; the system auto-closed it at 18:00.
  seg.run("Tom Taps", "J1", "00035202", "Bearwood Store", WED + "T08:00:00Z", WED + "T18:00:00Z", "onsite", 1, null, null);
  // Sam, Monday — his own timesheet figure (7.5h), materialised at a synthetic 09:00.
  seg.run("Sam Sheet", "J2", "Advice Centre", "Advice Centre", MON + "T09:00:00Z", MON + "T16:30:00Z", "onsite", null, null, "timesheet");
  db.prepare("INSERT INTO shifts VALUES (1,'Tom Taps',?,?,?,NULL)").run(MON, MON + "T07:30:00Z", MON + "T16:45:00Z");
  db.prepare("INSERT INTO eng_timesheets VALUES (1,?,?,?)").run(MON, "Sam Sheet", JSON.stringify({ days: { [MON]: { start: "07:45", finish: "17:00", jobHours: { J2: 7.5 } } } }));
  // SiteLog: Sid scanned in Monday and was auto-signed-out (no real sign-out); Tuesday he signed out properly.
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company) VALUES ('p1','Sid Sitelog','Sid','Sitelog','Mostlane')").run();
  sl.prepare("INSERT INTO visits VALUES ('v1','p1','P0922',?,?,1,NULL)").run(MON + " 07:10:00", MON + " 16:00:00");
  sl.prepare("INSERT INTO visits VALUES ('v2','p1','Advice Centre, 21 Long Road',?,?,0,NULL)").run(TUE + " 07:15:00", TUE + " 15:50:00");   // SiteLog often keys a scan by site NAME
  // The week after: Sid scans in and out at the store he is booked at; and "Zed
  // Scanner" — a labourer SiteLog knows but the portal doesn't — scans at the project.
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company,hourly_rate) VALUES ('p2',NULL,'Zed','Scanner','Zed Labour Ltd',14)").run();
  sl.prepare("INSERT INTO visits VALUES ('v3','p1','0217',?,?,0,NULL)").run(MON2 + " 08:02:00", MON2 + " 12:00:00");
  sl.prepare("INSERT INTO visits VALUES ('v4','p2','P0922',?,?,0,NULL)").run(TUE2 + " 08:00:00", TUE2 + " 16:00:00");
  // SiteLog has him as "Samuel", the portal as "Sam" — never linked.
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company) VALUES ('p3',NULL,'Samuel','Sheet','Mostlane')").run();
  sl.prepare("INSERT INTO visits VALUES ('v5','p3','0217',?,?,0,NULL)").run("2026-11-11 08:00:00", "2026-11-11 15:00:00");
  // …and he ALSO put 6 hours on his own timesheet for a job at that store that day.
  J("J11", "00035300", "Scheduled", "Sam Sheet", "0217", "2026-11-11T08:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Sam Sheet"] });
  seg.run("Sam Sheet", "J11", "00035300", "Bearwood Store", "2026-11-11T09:00:00Z", "2026-11-11T15:00:00Z", "onsite", null, null, "timesheet");
  // "Which job is it?" — one store with several jobs, some of them weeks apart.
  // The day being entered is Wed 18 Nov.
  site.run("retail", "0300", "Harbour Store", "PO2 2AA");
  const K = (id, ref, desc, status, who, when, created) => job.run(id, ref, desc, status, who, "0300", when, created, JSON.stringify({ siteName: "Harbour Store", assignedEngineers: who ? [who] : [] }));
  K("K1", "00040001", "Blocked toilet in staff WC", "Complete", "Tom Taps", "2026-11-17T09:00:00Z", "2026-11-16T10:00:00Z");       // the day before
  K("K2", "00040002", "Replace shop floor light", "Scheduled", "Cara Commute", "2026-11-19T09:00:00Z", "2026-11-17T10:00:00Z");   // the day after
  K("K3", "00040003", "Door closer adjustment", "Scheduled", "Tom Taps", "2026-12-10T09:00:00Z", "2026-12-08T10:00:00Z");         // the NEWEST job — three weeks later
  K("K4", "00040004", "Old leak repair", "Closed Jobs", "", null, "2026-10-01T10:00:00Z");                                       // never booked, done in October
  K("K5", "00040005", "Fit new socket in the office", "In Progress", "", null, "2026-11-01T10:00:00Z");                          // never booked, worked ON the day
  K("KD", "00040010", "Repair the stockroom door", "Scheduled", "Cara Commute", "2026-11-18T09:00:00Z", "2026-11-17T12:00:00Z");  // booked FOR the day
  seg.run("Tom Taps", "K4", "00040004", "Harbour Store", "2026-10-02T09:00:00Z", "2026-10-02T11:00:00Z", "onsite", null, null, null);
  seg.run("Mo Mate", "K5", "00040005", "Harbour Store", "2026-11-18T10:00:00Z", "2026-11-18T12:00:00Z", "onsite", null, null, null);
  // The SiteLog-only labourer scans into that store on the day (no portal login, no booking).
  sl.prepare("INSERT INTO visits VALUES ('v6','p2','0300',?,?,0,NULL)").run("2026-11-18 08:00:00", "2026-11-18 15:30:00");
  // Loading old SiteLog scans (the week of 23 Nov). Mo is a van engineer who also
  // scans in: Monday in and out, Tuesday in but never out. Lee has since LEFT (his
  // login is disabled) — his scan from back then is still his. And a director
  // popped onto site and never signed out.
  db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,'Lee Leaver','Lee','Leaver','lee@x.test','Disabled','Employed',?)").run(JSON.stringify({ staffType: "field" }));
  { const row = db.prepare("SELECT value FROM app_config WHERE key='engts:cfg:1'").get(); const c = JSON.parse(row.value); c.byUser["Lee Leaver"] = { rate: 15, rateType: "hour" };
    db.prepare("UPDATE app_config SET value=? WHERE key='engts:cfg:1'").run(JSON.stringify(c)); }
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company) VALUES ('p5','Mo Mate','Mo','Mate','Mostlane')").run();
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company) VALUES ('p6','Lee Leaver','Lee','Leaver','Mostlane')").run();
  sl.prepare("INSERT INTO people (id,portal_username,first_name,last_name,company) VALUES ('p7','Dee Director','Dee','Director','Mostlane')").run();
  sl.prepare("INSERT INTO visits VALUES ('v7','p5','P0922',?,?,0,NULL)").run("2026-11-23 08:00:00", "2026-11-23 16:30:00");
  sl.prepare("INSERT INTO visits VALUES ('v8','p5','P0922',?,?,1,NULL)").run("2026-11-24 07:50:00", "2026-11-24 16:00:00");
  sl.prepare("INSERT INTO visits VALUES ('v9','p6','P0922',?,?,0,NULL)").run("2026-11-23 08:00:00", "2026-11-23 12:00:00");
  sl.prepare("INSERT INTO visits VALUES ('v10','p7','P0922',?,?,1,NULL)").run("2026-11-24 09:00:00", "2026-11-24 16:00:00");
  // Hal is on approved leave Tue–Wed.
  db.prepare("INSERT INTO holidays VALUES ('h1',1,'Hal Holiday',?,?,'Holiday','','Approved')").run(TUE, WED);
  // Olly's office clock, Monday.
  db.prepare("INSERT INTO office_shifts (tenant_id,username,date,clock_in,clock_out,voided) VALUES (1,'Olly Office',?,?,?,0)").run(MON, MON + "T09:00:00Z", MON + "T17:00:00Z");
  // The PO system's own database: two POs raised from job J1 (one not priced yet),
  // materials + a subcontractor against the project's site, and a van's own PO.
  const po = new DatabaseSync(":memory:");
  po.exec("CREATE TABLE po_log (po_number INTEGER, supplier TEXT, site TEXT, description TEXT, cost_ex_vat REAL, cost_category TEXT, job_id TEXT, job_ref TEXT, vehicle_reg TEXT, issued_at TEXT, deleted INTEGER)");
  const P = po.prepare("INSERT INTO po_log VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  P.run(10100, "Trade Counter", "Bearwood Store", "Cable and clips", 120, "materials", "J1", "00035202", null, MON + "T10:00:00Z", 0);
  P.run(10101, "Trade Counter", "Bearwood Store", "Light fitting", null, "materials", "J1", "00035202", null, TUE + "T10:00:00Z", 0);
  P.run(10102, "Timber Yard", "Advice Centre, 21 Long Road", "Studwork timber", 300, null, null, null, null, WED + "T10:00:00Z", 0);
  P.run(10103, "Ceiling Co", "Advice Centre, 21 Long Road", "Suspended ceiling", 900, "subcontractor", null, null, null, WED + "T11:00:00Z", 0);
  P.run(10104, "Fuel Stop", "AB12 CDE van", "AdBlue", 60, "materials", null, null, "AB12 CDE", THU + "T10:00:00Z", 0);
  P.run(10105, "Trade Counter", "Bearwood Store", "Raised in error", 999, "materials", "J1", "00035202", null, THU + "T10:00:00Z", 1);
  P.run(10106, "Shopfitters Supply", "Shop Refit", "Counter units", 50, "materials", null, null, null, MON2 + "T10:00:00Z", 0);   // raised against the linked project by NAME
  const env = { DB: d1(db), SITELOG_DB: d1(sl), PO_DB: d1(po), __labourNoMiles: true, __labourMail: async m => { mails.push(m); return { ok: true }; }, __labourPush: async (u, p) => { pushes.push({ u, ...p }); } };
  return { env, db };
}
const ctx = { waitUntil(p) { ctx.last = p; } };
let fail = 0, n = 0;
function ok(name, cond, detail) { n++; console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail !== undefined && !cond ? "  → " + JSON.stringify(detail) : "")); if (!cond) fail++; }
async function call(env, user, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await labour.handle(req, env, ctx, url, { tenantId: 1, user: { username: user } });
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j, note: decodeURIComponent(res.headers.get("X-Audit-Note") || "") };
}
const DIR = "Dee Director", OFF = "Olly Office";
const who = (r, name) => (r.j.days || []).find(d => d.username === name);
const stop = (a, l, x = {}) => ({ kind: "site", name: "Bearwood Store", code: "0217", arrive: a, leave: l, ...x });

const { env, db } = makeEnv();
const { computeDay, missingFor, allocateDay, buildJobCosts, everydaySet, prevWorkingDay, nearestJobDay, jobDesc, NO_EFF } = labour.__test;
const cfg0 = { capMins: 30, fuelCompanyPerMile: 0.5, fuelAllowancePerMile: 0.45, payRules: {} };

// ── pay maths ───────────────────────────────────────────────────────────────
const tom = { ...NO_EFF, rate: 20, overtimeMult: 1.5, overtimeThresholdH: 10 };
const cara = { ...NO_EFF, rate: 16, commute: true, lunch: true };
let c = computeDay({ stops: [stop("07:30", "17:30")], leftHome: "07:00", gotHome: "18:00" }, "door", tom, cfg0);
ok("overtime follows the timesheet settings (11h → 10h + 1h @1.5× = £230)", c.paid === 660 && c.otMins === 60 && c.pay === 230 && c.lunch === 0, c);
c = computeDay({ stops: [stop("08:10", "16:20")], leftHome: "07:30", gotHome: "16:30" }, "door", cara, cfg0);
ok("commute (each end capped at 30) + lunch come off a door-to-door day", c.commute === 40 && c.lunch === 30 && c.paid === 470, c);
c = computeDay({ stops: [stop("08:10", "16:20")], leftHome: "07:30", gotHome: "16:30", noLunch: true }, "door", cara, cfg0);
ok("'no lunch taken' stops the lunch deduction", c.lunch === 0 && c.paid === 500, c);
c = computeDay({ stops: [stop("22:00", "02:00")], leftHome: "21:00", gotHome: "03:00" }, "door", tom, cfg0);
ok("night work rolls past midnight (21:00→03:00 = 6h, never negative)", c.paid === 360 && c.pay === 120 && c.onSite === 240, c);
c = computeDay({ stops: [stop("07:45", "12:00"), stop("12:20", "16:00")], leftHome: "07:00", gotHome: "16:50" }, "capped", tom, cfg0);
ok("capped rule pays travel derived from the times (not on-site only)", c.paid === 555 && c.travelMin === 115, c);
c = computeDay({ stops: [stop("09:00", "11:00"), stop("09:00", "11:00")] }, "onsite", tom, cfg0);
ok("overlapping stops are counted once", c.paid === 120 && c.overlapMins === 120, c);
c = computeDay({ stops: [stop("08:00", "16:30")], leftHome: "", gotHome: "" }, "door", tom, cfg0);
ok("door-to-door with no home times has no paid hours…", c.paid === null && c.pay === null, c);
ok("…and can't be confirmed", missingFor({ stops: [stop("08:00", "16:30")], leftHome: "", gotHome: "" }, "door", tom).includes("left-home and got-home times"));
ok("a day-rate person on one site needs no times", missingFor({ stops: [stop("", "")] }, "door", { ...NO_EFF, rate: 250, rateType: "day" }).length === 0);
c = computeDay({ stops: [stop("08:00", "16:00")], leftHome: "17:29", gotHome: "17:29" }, "door", tom, cfg0);
ok("identical left/got home times are a mis-press, not a 24-hour day", c.paid === null && missingFor({ stops: [stop("08:00", "16:00")], leftHome: "17:29", gotHome: "17:29" }, "door", tom).length === 1, c);
ok("previous working day skips the weekend (Mon → Fri)", prevWorkingDay(MON) === "2026-10-30" && prevWorkingDay(TUE) === MON);

// ── the built day: sources labelled for what they are ───────────────────────
let r = await call(env, DIR, "GET", "/labour/day?date=" + MON);
const tomMon = who(r, "Tom Taps"), samMon = who(r, "Sam Sheet"), sidMon = who(r, "Sid Sitelog");
ok("taps + the Start/End-my-day clock make a ready day", tomMon && tomMon.ready === true && tomMon.leftHome === "07:30" && tomMon.gotHome === "16:45" && tomMon.homeSrc === "dayclock", tomMon && { ready: tomMon.ready, missing: tomMon.missing, warn: tomMon.warn });
ok("a tapped stop is linked to its job's site code", tomMon.stops[0].code === "0217" && tomMon.stops[0].jobId === "J1" && tomMon.stops[0].cat === "coopM", tomMon.stops[0]);
ok("timesheet hours arrive as a duration, labelled self-reported, never as clock times", samMon && samMon.stops[0].src === "timesheet" && samMon.stops[0].mins === 450 && samMon.stops[0].arrive === "" && samMon.warn.some(w => w.k === "self") && samMon.ready === false, samMon && samMon.stops[0]);
ok("the timesheet stop still costs to the project (code + project id)", samMon.stops[0].code === "P0922" && samMon.stops[0].projectId === "PRJ-a" && samMon.stops[0].cat === "project", samMon.stops[0]);
ok("a SiteLog auto sign-out is NOT a finish — the day is held", sidMon && sidMon.status === "held" && sidMon.stops[0].noSignOut === true && sidMon.stops[0].leave === "" && sidMon.stops[0].autoOut === "16:00" && sidMon.ev.in === "07:10", sidMon && sidMon.stops[0]);
ok("the SiteLog stop is linked to its site code", sidMon.stops[0].code === "P0922" && sidMon.stops[0].siteLog === true);
ok("a cancelled booking gives no stop — Mo is only there as an everyday engineer with a blank day", who(r, "Mo Mate") && who(r, "Mo Mate").stops.length === 0 && who(r, "Mo Mate").signal.kind === "pinned", who(r, "Mo Mate"));
const danaMon = who(r, "Dana Dayrate"), niaMon = who(r, "Nia Norate");
ok("booked people are listed to confirm, with the job linked", danaMon && danaMon.stops[0].jobId === "J3" && danaMon.stops[0].cat === "compliance" && danaMon.ready === false, danaMon && danaMon.stops[0]);
ok("someone with no pay rate is flagged — the day needs one before it can be signed off", niaMon && niaMon.needRate === true && niaMon.missing.some(m => /pay rate/.test(m)) && niaMon.computed.noRate === true && niaMon.ready === false, niaMon && niaMon.missing);
r = await call(env, DIR, "GET", "/labour/day?date=" + TUE);
ok("one-minute taps are flagged and never ready", who(r, "Tom Taps").warn.some(w => w.k === "short") && who(r, "Tom Taps").ready === false, who(r, "Tom Taps").warn);
ok("a real SiteLog sign-out gives verified times", who(r, "Sid Sitelog").status === "est" && who(r, "Sid Sitelog").stops[0].leave === "15:50" && who(r, "Sid Sitelog").ev.out === "15:50");
ok("a SiteLog scan keyed by site NAME still lands on the site's code", who(r, "Sid Sitelog").stops[0].code === "P0922" && who(r, "Sid Sitelog").stops[0].cat === "project", who(r, "Sid Sitelog").stops[0]);
ok("approved leave shows as off, not chased", who(r, "Hal Holiday") && who(r, "Hal Holiday").status === "off");
r = await call(env, DIR, "GET", "/labour/day?date=" + WED);
const tomWed = who(r, "Tom Taps");
ok("a system auto-closed finish is blanked, with the guess kept as a hint", tomWed.stops[0].leave === "" && tomWed.stops[0].autoOut === "18:00" && tomWed.warn.some(w => w.k === "auto") && tomWed.ready === false, tomWed.stops[0]);

// ── drafts never confirm; confirm validates ─────────────────────────────────
const danaDay = { stops: [{ ...danaMon.stops[0], leave: "" }], leftHome: "", gotHome: "", fuel: "company" };
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Dana Dayrate", mode: "save", day: danaDay });
ok("an autosave on a booked day stays a draft", r.status === 200 && r.j.status === "open", r.j);
ok("the save reply carries the recomputed day (no money for the office)", r.j.day && r.j.day.computed && r.j.day.computed.pay === undefined && r.j.day.rate === undefined, r.j.day && r.j.day.computed);
ok("the activity log gets a readable line", /Saved a draft for Dana Dayrate/.test(r.note), r.note);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Nia Norate", mode: "confirm", day: { stops: [{ kind: "site", name: "", code: "", arrive: "09:00", leave: "" }] } });
ok("confirm is refused while the day is incomplete, saying what's missing", r.status === 400 && r.j.missing.length >= 2, r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "confirm", day: tomMon });
ok("a complete day confirms", r.status === 200 && r.j.status === "ok" && /Confirmed Tom Taps/.test(r.note), r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "save", day: { ...tomMon, gotHome: "" } });
ok("editing a confirmed day into an incomplete one drops it back to a draft (edits kept)", r.j.status === "open" && r.j.demoted === true, r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "confirm", day: tomMon });
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "save", day: { ...tomMon, gotHome: "17:00" } });
ok("editing a confirmed day that stays complete keeps it confirmed", r.j.status === "ok" && !r.j.demoted, r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Nobody Here", mode: "save", day: {} });
ok("an unknown person is refused", r.status === 400);
r = await call(env, OFF, "POST", "/labour/day", { date: "junk", username: "Tom Taps", day: {} });
ok("a bad date is refused", r.status === 400);

// ── held → released by entering the finish; accept a timesheet claim ────────
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Sid Sitelog", mode: "confirm", day: sidMon });
ok("a held day can't be confirmed until the finish is entered", r.status === 400, r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Sid Sitelog", mode: "confirm", day: { ...sidMon, stops: [{ ...sidMon.stops[0], leave: "16:20" }], leftHome: "06:40", gotHome: "16:50" } });
ok("…then it confirms", r.status === 200 && r.j.status === "ok", r.j);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Sam Sheet", mode: "confirm", day: samMon });
ok("the office can accept a timesheet claim by confirming it", r.status === 200 && r.j.status === "ok", r.j);

// ── "didn't work", remove, match ────────────────────────────────────────────
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Nia Norate", mode: "none", day: {} });
ok("'didn't work' resolves a booked person", r.j.status === "none");
r = await call(env, DIR, "GET", "/labour/month?month=2026-11");
ok("the calendar counts 'didn't work' as resolved, drafts as to-do", r.j.days[MON].none === 1 && r.j.days[MON].confirmed === 3 && r.j.days[MON].outstanding === 1, r.j.days[MON]);
ok("an unresolved SiteLog hold would show as held (Tuesday has none)", r.j.days[TUE].held === 0 && r.j.days[TUE].off === 0, r.j.days[TUE]);
r = await call(env, OFF, "POST", "/labour/day/match", { date: MON, lead: "Dana Dayrate", mate: "Mo Mate" });
ok("a match needs a CONFIRMED lead", r.status === 400, r.j);
r = await call(env, OFF, "POST", "/labour/day/match", { date: MON, lead: "Tom Taps", mate: "Mo Mate" });
ok("a mate matches a confirmed lead", r.status === 200);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "save", day: { ...tomMon, gotHome: "17:15" } });
r = await call(env, DIR, "GET", "/labour/day?date=" + MON);
const moMon = who(r, "Mo Mate");
ok("the mate rides along: no second fuel, own rate, and follows the lead's edits", moMon.status === "matched" && moMon.fuel === "none" && moMon.gotHome === "17:15" && moMon.rate.rate === 12, moMon && { fuel: moMon.fuel, gotHome: moMon.gotHome });
r = await call(env, OFF, "POST", "/labour/day/remove", { date: MON, username: "Nia Norate" });
r = await call(env, DIR, "GET", "/labour/day?date=" + MON);
ok("removing a stored day puts the person back on the automatic list", who(r, "Nia Norate").status === "open" && !who(r, "Nia Norate").stored);

// ── roles: the office sees hours, not money, until a week is approved ───────
r = await call(env, OFF, "GET", "/labour/week?week=" + MON);
const liveTom = r.j.live.sheet.find(p => p.username === "Tom Taps");
ok("the office gets the live sheet without pay", r.status === 200 && liveTom && liveTom.pay === undefined && liveTom.paidMins > 0 && r.j.frozen === null, liveTom);
ok("office-clock hours are on the weekly sheet", r.j.office.some(o => o.username === "Olly Office" && o.clocked === 8 * 3600), r.j.office);
ok("reports are directors-only", (await call(env, OFF, "GET", "/labour/report")).status === 403);
ok("job costs are directors-only", (await call(env, OFF, "GET", "/labour/jobcosts")).status === 403);
ok("settings are directors-only", (await call(env, OFF, "POST", "/labour/config", { capMins: 10 })).status === 403);
ok("pinning is open to the office", (await call(env, OFF, "POST", "/labour/pins", { username: "Hal Holiday", on: true })).status === 200);
ok("no access at all without LabourLog", (await call(env, "Tom Taps", "GET", "/labour/day?date=" + MON)).status === 403);
r = await call(env, OFF, "GET", "/labour/people");
ok("People lists the whole workforce with their rules, no rates for the office", r.j.people.length >= 8 && r.j.people.find(p => p.username === "Tom Taps").rules.ot.mult === 1.5 && r.j.people.every(p => p.rate === undefined), r.j.people.length);

// ── the weekly sheet: overtime, leave, employment split, no-rate ────────────
await call(env, DIR, "POST", "/labour/config", { payRules: { "Cara Commute": "door" }, fuelDefault: { "Cara Commute": "allowance" } });
r = await call(env, DIR, "GET", "/labour/week?week=" + MON);
const sh = r.j.live;
const P = name => sh.sheet.find(p => p.username === name);
ok("the director's sheet has pay and the employed/self-employed split", P("Tom Taps").pay > 0 && P("Tom Taps").employment === "Employed" && P("Sam Sheet").employment === "Self-employed" && sh.sheet.findIndex(p => p.employment === "Self-employed") > sh.sheet.findIndex(p => p.employment === "Employed"));
ok("drafts count as pending, never as worked", P("Dana Dayrate").pending === 1 && P("Dana Dayrate").worked === 0 && P("Dana Dayrate").pay === 0, P("Dana Dayrate"));
ok("approved leave reaches the sheet and asks for paid hours", P("Hal Holiday") && P("Hal Holiday").leaveDays === 3 && P("Hal Holiday").leaveMissing === 3 && sh.totals.leaveMissing >= 3, P("Hal Holiday"));
ok("a bank holiday is paid leave for the employed, UNPAID for the self-employed",
  P("Tom Taps").perDay[FRI] && P("Tom Taps").perDay[FRI].status === "off" && !P("Tom Taps").perDay[FRI].unpaid &&
  P("Sam Sheet").perDay[FRI] && P("Sam Sheet").perDay[FRI].status === "off" && P("Sam Sheet").perDay[FRI].unpaid === true &&
  P("Sam Sheet").perDay[FRI].hours === 0 && /Unpaid/.test(P("Sam Sheet").perDay[FRI].leave),
  { tom: P("Tom Taps").perDay[FRI], sam: P("Sam Sheet").perDay[FRI] });
r = await call(env, OFF, "POST", "/labour/leave", { date: TUE, username: "Hal Holiday", hours: 8 });
ok("the office can enter paid leave hours", r.status === 200 && /Set 8h paid leave for Hal Holiday/.test(r.note), r.note);
r = await call(env, DIR, "GET", "/labour/week?week=" + MON);
const hal = r.j.live.sheet.find(p => p.username === "Hal Holiday");
ok("leave hours are paid at the person's rate", hal.leaveHours === 8 && hal.leavePay === 120 && hal.leaveMissing === 2 && hal.total === 120, hal);
r = await call(env, DIR, "GET", "/labour/report?from=" + MON + "&to=" + FRI);
ok("the range report carries the same figures", r.status === 200 && r.j.people.find(p => p.username === "Tom Taps").worked === 1);

// ── approval: rebuilt server-side, locks the week, tells the office ─────────
r = await call(env, OFF, "POST", "/labour/week/approve", { week: MON });
ok("only a director can approve", r.status === 403);
r = await call(env, OFF, "POST", "/labour/payroll/run", { week: MON });
ok("payroll can't be marked run before approval", r.status === 409);
pushes.length = 0;
r = await call(env, DIR, "POST", "/labour/week/approve", { week: MON, sheet: { sheet: [{ username: "Tom Taps", pay: 999999 }] } });
await ctx.last;
ok("approving freezes the sheet the SERVER built (a posted sheet is ignored)", r.status === 200 && /Approved the payroll sheet/.test(r.note));
ok("the office is told the sheet is ready", pushes.some(p => p.u === "Olly Office" && /approved/i.test(p.title)), pushes);
r = await call(env, OFF, "GET", "/labour/week?week=" + MON);
ok("once approved the office sees the frozen sheet with pay", r.j.status === "approved" && r.j.frozen && r.j.frozen.sheet.find(p => p.username === "Tom Taps").pay > 0 && r.j.frozen.sheet.find(p => p.username === "Tom Taps").pay < 999999 && r.j.drift === false);
r = await call(env, OFF, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "save", day: { ...tomMon, gotHome: "19:00" } });
ok("an approved week is locked to the office", r.status === 409, r.j);
ok("…including clearing a day", (await call(env, OFF, "POST", "/labour/day/remove", { date: MON, username: "Tom Taps" })).status === 409);
ok("…and leave hours", (await call(env, OFF, "POST", "/labour/leave", { date: WED, username: "Hal Holiday", hours: 8 })).status === 409);
r = await call(env, DIR, "POST", "/labour/day", { date: MON, username: "Tom Taps", mode: "save", day: { ...tomMon, gotHome: "19:00" } });
ok("a director can still correct a day", r.status === 200 && r.j.status === "ok");
r = await call(env, DIR, "GET", "/labour/week?week=" + MON);
ok("…and the sheet shows it has changed since approval", r.j.drift === true);
r = await call(env, OFF, "POST", "/labour/payroll/run", { week: MON });
ok("the office marks the approved week as run", r.status === 200 && r.j.status === "run");
ok("…once only", (await call(env, OFF, "POST", "/labour/payroll/run", { week: MON })).status === 409);

// ── charging a day to its jobs ───────────────────────────────────────────────
const row = (day, username, data, status = "ok") => ({ id: day + ":" + username, day, username, status, pay_rule: "door", data: JSON.stringify(data) });
const fakeP = { effOf: () => tom, person: u => ({ username: u, name: u }), all: [] };
const cfgOn = { ...cfg0, payRules: { "Tom Taps": "onsite" } };
const near = (a, b) => Math.abs(a - b) < 0.011;
// Tom (£20/h, door-to-door, no deductions): home 07:00 → A 07:30–11:30 (12 mi) → B 12:30–16:30 (40 mi) → home 17:30 (50 mi).
const twoJobs = { leftHome: "07:00", gotHome: "17:30", fuel: "company", homeLeg: { legMi: 50 }, stops: [
  { kind: "site", name: "Bearwood Store", code: "0217", jobId: "J1", ref: "00035202", arrive: "07:30", leave: "11:30", legMi: 12 },
  { kind: "site", name: "Liss Funeralcare", code: "0674", jobId: "J3", ref: "Liss", arrive: "12:30", leave: "16:30", legMi: 40 }] };
let cd = computeDay(twoJobs, "door", tom, cfg0);
let al = allocateDay(twoJobs, cd, tom, cfg0);
ok("the day is 10h30 paid, £215 with overtime, 102 miles = £51 fuel", cd.paid === 630 && cd.pay === 215 && cd.miles === 102 && cd.fuel === 51, cd);
ok("each journey is charged to the job it was driven TO; the drive home to the LAST job", al.length === 2 && al[0].driveMins === 30 && al[1].driveMins === 120 && al[0].miles === 12 && al[1].miles === 90, al.map(a => [a.driveMins, a.miles]));
ok("time on site stays with its own job", al[0].siteMins === 240 && al[1].siteMins === 240);
ok("the jobs add back up to the day's pay and fuel exactly", near(al.reduce((t, a) => t + a.wagesSite + a.wagesDrive, 0), 215) && near(al.reduce((t, a) => t + a.fuel, 0), 51), al);
ok("fuel follows the miles (12 mi → £6, 90 mi → £45)", near(al[0].fuel, 6) && near(al[1].fuel, 45));
ok("driving wages are split out from on-site wages", near(al[0].wagesDrive, 215 * 30 / 630) && near(al[1].wagesSite, 215 * 240 / 630), al.map(a => [a.wagesSite, a.wagesDrive]));
// The 30-minute rule: Cara's first 30 min each way is unpaid, so it costs the job nothing.
const caraDay = { leftHome: "07:00", gotHome: "16:30", stops: [{ kind: "site", name: "Bearwood Store", code: "0217", jobId: "J6", arrive: "07:40", leave: "16:00", legMi: 20 }], homeLeg: { legMi: 20 } };
cd = computeDay(caraDay, "door", cara, cfg0); al = allocateDay(caraDay, cd, cara, cfg0);
ok("the unpaid first 30 minutes each way is not charged to the job", cd.commute === 60 && near(al[0].wagesDrive, cd.pay * 10 / (10 + 470)) && al[0].driveMins === 70, [cd.commute, cd.paid, al[0]]);
// On-site-only (no vehicle): no driving wages at all.
const osDay = { stops: [{ kind: "site", name: "Advice Centre", code: "P0922", arrive: "08:00", leave: "16:00" }], fuel: "none" };
cd = computeDay(osDay, "onsite", tom, cfg0); al = allocateDay(osDay, cd, tom, cfg0);
ok("an on-site-only person costs the job their time on site and nothing for travel or fuel", al[0].wagesDrive === 0 && al[0].fuel === 0 && near(al[0].wagesSite, cd.pay), al[0]);
// A supplier stop belongs to the next job.
const supDay = { leftHome: "07:00", gotHome: "16:00", stops: [
  { kind: "supplier", name: "The Merchant", arrive: "07:20", leave: "07:40", legMi: 8 },
  { kind: "site", name: "Bearwood Store", code: "0217", jobId: "J1", arrive: "08:00", leave: "15:30", legMi: 6 }], homeLeg: { legMi: 14 } };
cd = computeDay(supDay, "door", tom, cfg0); al = allocateDay(supDay, cd, tom, cfg0);
ok("a supplier stop, and the drive to it, is charged to the next job", al.length === 1 && al[0].miles === 28 && al[0].driveMins === 20 + 20 + 20 + 30 && near(al[0].wagesSite + al[0].wagesDrive, cd.pay), al);
// A person's own fuel rate beats the standard one; an own-vehicle allowance is paid to them, a van's fuel is not.
cd = computeDay({ ...twoJobs, username: "Tom Taps" }, "door", tom, { ...cfg0, fuelRate: { "Tom Taps": 0.3 } });
ok("a person's own £/mile is used when set", near(cd.fuel, 30.6) && cd.fuelPaid === 0, [cd.fuel, cd.fuelPaid]);
cd = computeDay({ ...twoJobs, fuel: "allowance" }, "door", tom, cfg0);
ok("an own-vehicle allowance is PAID to the person; a company van's fuel is only a job cost", near(cd.fuel, 45.9) && near(cd.fuelPaid, 45.9));
// Grouping: project by number, reactive by job, otherwise by site.
const pick = { stops: [{ kind: "site", name: "Advice Centre", code: "P0922", projectId: "PRJ-a", arrive: "08:00", leave: "12:00", cat: "project" }] };
const viaSl = { stops: [{ kind: "site", name: "Advice Centre, 21 Long Road", code: "P0922", arrive: "08:00", leave: "12:00", cat: "project" }] };
let jc = buildJobCosts([row(MON, "Tom Taps", pick), row(TUE, "Tom Taps", viaSl), row(WED, "Tom Taps", samMon), row(THU, "Tom Taps", twoJobs), row(FRI, "Tom Taps", twoJobs, "open")], cfgOn, fakeP);
let keys = [...jc.map.keys()].sort();
ok("a project reached three ways (picked, SiteLog name, timesheet) is ONE row; each reactive job is its own row", keys.join() === "c:p0922,j:J1,j:J3" && Math.round(jc.map.get("c:p0922").siteMins) === 240 + 240 + 450, keys);
ok("an unconfirmed day costs nothing and is counted as pending", jc.pending === 1 && jc.map.get("j:J1").visits === 1);
const dupA = { stops: [{ kind: "site", name: "Ram Raid Repair", code: "P0926", projectId: "PRJ-b", arrive: "08:00", leave: "10:00" }] };
const dupB = { stops: [{ kind: "site", name: "Funeral Home Dilaps", code: "P0926", projectId: "PRJ-c", arrive: "08:00", leave: "11:00" }] };
jc = buildJobCosts([row(MON, "Tom Taps", dupA), row(TUE, "Tom Taps", dupB)], cfgOn, fakeP);
ok("two projects sharing one number are kept apart", jc.map.size === 2, [...jc.map.keys()]);
const refit = { stops: [{ kind: "site", name: "Bearwood Store", code: "0217", projectId: "PRJ-z", arrive: "08:00", leave: "12:00" }] };
const plain = { stops: [{ kind: "site", name: "Bearwood Store", code: "0217", arrive: "13:00", leave: "15:00" }] };
jc = buildJobCosts([row(MON, "Tom Taps", refit), row(TUE, "Tom Taps", plain)], cfgOn, fakeP);
ok("a project linked to an existing store is costed on its own — not merged with other work at that store", [...jc.map.keys()].sort().join() === "c:0217,p:PRJ-z" && jc.map.get("p:PRJ-z").type === "project", [...jc.map.keys()]);

// ── the job costs report: labour + purchase orders, by project / job ────────
r = await call(env, DIR, "GET", "/labour/jobcosts?from=" + MON + "&to=" + FRI);
const jrow = k => r.j.rows.find(x => x.key === k);
ok("the report lists the tapped job and the project", !!jrow("j:J1") && !!jrow("c:p0922"), r.j.rows.map(x => x.key));
ok("a PO raised from the job lands on that job as materials", jrow("j:J1").materials === 120 && jrow("j:J1").poCount === 2 && jrow("j:J1").unpriced === 1, jrow("j:J1"));
ok("a PO against a project's site name lands on the project; a subcontractor PO is kept apart from materials", jrow("c:p0922").materials === 300 && jrow("c:p0922").subcon === 900, jrow("c:p0922"));
ok("a van's own PO is not a job cost", !r.j.rows.some(x => /van/i.test(x.name)) && r.j.totals.materials === 420, r.j.totals);
ok("each row totals wages + fuel + POs", near(jrow("j:J1").total, jrow("j:J1").wagesSite + jrow("j:J1").wagesDrive + jrow("j:J1").fuel + 120), jrow("j:J1"));
ok("the job row carries its reference, site and order value", jrow("j:J1").ref === "00035202" && jrow("j:J1").code === "0217" && jrow("j:J1").value === 950, jrow("j:J1"));
r = await call(env, DIR, "GET", "/labour/jobcosts?job=J1");
ok("one job's breakdown: who, which days, which POs", r.j.row && r.j.row.people.length >= 1 && r.j.row.byDay.length >= 1 && r.j.row.pos.length === 2 && r.j.row.pos.some(p => p.cost == null), r.j.row && [r.j.row.people.length, r.j.row.byDay.length, r.j.row.pos]);
r = await call(env, DIR, "GET", "/labour/jobcosts?job=J2");
ok("a project's job opens the PROJECT's costs", r.j.row && r.j.row.key === "c:p0922" && r.j.row.type === "project", r.j.row && r.j.row.key);
r = await call(env, DIR, "GET", "/labour/jobcosts?job=J7");
ok("a job with nothing against it yet still opens, at £0", r.j.row && r.j.row.total === 0 && r.j.row.ref === "00036777", r.j.row);
r = await call(env, DIR, "GET", "/labour/jobcosts?code=P0922");
ok("a project opens by its number", r.j.row && r.j.row.key === "c:p0922");
r = await call(env, DIR, "GET", "/labour/sites?q=liss");
ok("the picker finds an incident by its SITE NAME", r.j.results.some(x => x.type === "incident" && x.code === "0674"), r.j.results.map(x => x.type));

// ── everyday engineers, additional people, per-person rules ─────────────────
const cfgNow = () => JSON.parse(db.prepare("SELECT value FROM app_config WHERE key='labour:cfg:1'").get().value);
const engNow = () => JSON.parse(db.prepare("SELECT value FROM app_config WHERE key='engts:cfg:1'").get().value);
r = await call(env, OFF, "GET", "/labour/day?date=" + MON2);
ok("every field engineer is on the list by default — the office isn't", ["Tom Taps", "Sam Sheet", "Dana Dayrate", "Nia Norate", "Sid Sitelog", "Mo Mate", "Cara Commute", "Hal Holiday"].every(nm => who(r, nm)) && !who(r, "Olly Office"), r.j.days.map(d => d.username));
const sid2 = who(r, "Sid Sitelog");
ok("a job the person is booked on is tied to the SiteLog stop at that site, so the time costs to the JOB", sid2.stops[0].src === "sitelog" && sid2.stops[0].jobId === "J9" && sid2.stops[0].leave === "12:00", sid2.stops);
ok("…and a booked job with no time recorded is added to the card to be timed or removed", sid2.stops.length === 2 && sid2.stops[1].src === "booked" && sid2.stops[1].jobId === "J10" && sid2.ready === false, sid2.stops.map(s => [s.src, s.jobId]));
r = await call(env, OFF, "GET", "/labour/day?date=" + SAT2);
ok("on a weekend nobody is listed unless something was recorded", r.j.days.length === 0, r.j.days.map(d => d.username));
r = await call(env, OFF, "GET", "/labour/day?date=" + TUE2);
ok("someone SiteLog knows and Daily Labour doesn't is offered as a one-tap add", r.j.suggestions.some(x => x.sitelogId === "p2" && x.name === "Zed Scanner" && /08:00–16:00/.test(x.reason)) && !r.j.days.some(d => /Zed/.test(d.name)), r.j.suggestions);
r = await call(env, OFF, "GET", "/labour/day?date=2026-11-11");
const samD = r.j.days.find(d => d.username === "Sam Sheet");
ok("a SiteLog name that is the long form of a portal user's (Samuel / Sam, same surname) fills THAT person's day — no duplicate offered",
  samD && samD.stops.length === 1 && samD.stops[0].src === "sitelog" && samD.stops[0].leave === "15:00" && !r.j.suggestions.some(x => x.sitelogId === "p3"), [samD && samD.stops, r.j.suggestions]);
ok("his SiteLog scan and his own timesheet hours for the same store are ONE stop: the scan's times, the job's link, the claim kept only as a note",
  samD && samD.stops[0].jobId === "J11" && samD.stops[0].arrive === "08:00" && samD.stops[0].mins === undefined && samD.stops[0].claimMins === 360, samD && samD.stops);
r = await call(env, OFF, "POST", "/labour/person", { name: "Zed Scanner", company: "Zed Labour Ltd", sitelogId: "p2" });
const zed = r.j.person && r.j.person.username;
ok("the office can add them — no pay shown to the office", r.status === 200 && /^x:/.test(zed) && r.j.person.extra === true && r.j.person.rate === undefined && /Added Zed Scanner/.test(r.note), r.j);
ok("adding the same person twice gives the same record", (await call(env, OFF, "POST", "/labour/person", { name: "Zed Scanner", company: "Zed Labour Ltd", sitelogId: "p2" })).j.person.username === zed);
r = await call(env, OFF, "GET", "/labour/day?date=" + TUE2);
const zd = r.j.days.find(d => d.username === zed);
ok("their day fills from their SiteLog scans: on site only, no vehicle, ready to confirm", zd && zd.stops.length === 1 && zd.stops[0].src === "sitelog" && zd.stops[0].code === "P0922" && zd.payRule === "onsite" && zd.fuel === "none" && zd.ready === true && zd.missing.length === 0, zd);
r = await call(env, OFF, "POST", "/labour/day", { date: TUE2, username: zed, mode: "confirm", day: zd });
ok("…and confirms without any travel times", r.status === 200 && r.j.status === "ok", r.j);
ok("the office cannot set anyone's rate", (await call(env, OFF, "POST", "/labour/person", { username: zed, rate: 30 })).status === 403);
r = await call(env, DIR, "GET", "/labour/people");
const zp = r.j.people.find(x => x.username === zed);
ok("a director sees them with the rate SiteLog held, under Additional", zp && zp.extra && zp.rate === 14 && zp.employment === "Additional" && zp.everyday === false, zp);
r = await call(env, DIR, "POST", "/labour/person", { username: zed, rate: 16, lunch: true, otMult: 1.5, otAfterH: 9 });
const zrow = db.prepare("SELECT rate, rules FROM labour_people WHERE id=?").get(zed);
ok("an additional person's rate and rules are their own", r.j.person.rate === 16 && zrow.rate === 16 && JSON.parse(zrow.rules).lunch === true && JSON.parse(zrow.rules).overtimeMult === 1.5 && r.j.person.set.otAfterH === 9, [r.j.person, zrow]);
r = await call(env, DIR, "POST", "/labour/person", { username: "Tom Taps", rate: 22, travel: true, travelMins: 30, otMult: 2, otAfterH: 9, lunch: true, vehicle: "allowance", fuelRate: 0.4, payRule: "door" });
const tomEng = engNow().byUser["Tom Taps"];
ok("a portal engineer's rate, overtime, travel rule and lunch are written to the Engineer Timesheets record — one rule set", tomEng.rate === 22 && tomEng.commute === true && tomEng.overtimeMult === 2 && tomEng.overtimeThresholdH === 9 && tomEng.lunch === true, tomEng);
ok("…their vehicle and own fuel rate are kept with Daily Labour", cfgNow().fuelDefault["Tom Taps"] === "allowance" && cfgNow().fuelRate["Tom Taps"] === 0.4 && r.j.person.set.travel === true && r.j.person.fuel === "allowance" && /pay rules/.test(r.note), [cfgNow().fuelDefault, r.note]);
// Tom, the week after: home 07:00 → store 07:40–16:00 (10 mi) → home 16:40 (10 mi). First 30 min each way unpaid, lunch off.
const tom2 = { leftHome: "07:00", gotHome: "16:40", fuel: "allowance", homeLeg: { legMi: 10 }, stops: [{ kind: "site", name: "Bearwood Store", code: "0217", jobId: "J1", arrive: "07:40", leave: "16:00", legMi: 10 }] };
r = await call(env, DIR, "POST", "/labour/day", { date: MON2, username: "Tom Taps", mode: "confirm", day: tom2 });
ok("the new rules price the day: 9h40 door-to-door − 1h unpaid travel − 30m lunch = 8h10 at £22", r.j.day.computed.paid === 490 && r.j.day.computed.commute === 60 && r.j.day.computed.lunch === 30 && Math.abs(r.j.day.computed.pay - 179.67) < 0.01 && r.j.day.computed.fuel === 8, r.j.day.computed);
r = await call(env, DIR, "POST", "/labour/person", { username: "Mo Mate", everyday: false });
ok("taking someone off the everyday list keeps everyone else on it", r.j.person.everyday === false && cfgNow().pinsSet === true && cfgNow().pins.includes("Tom Taps") && !cfgNow().pins.includes("Mo Mate"), cfgNow().pins);
r = await call(env, OFF, "GET", "/labour/day?date=" + MON2);
ok("…and they drop off the daily list", !who(r, "Mo Mate") && !!who(r, "Cara Commute"));
r = await call(env, DIR, "GET", "/labour/week?week=" + MON2);
const sh2 = r.j.live.sheet;
ok("the weekly sheet lists additional labour last, as its own group", sh2[sh2.length - 1].username === zed && sh2[sh2.length - 1].employment === "Additional" && sh2[sh2.length - 1].pay === 16 * 7.5, sh2.map(p => [p.name, p.employment, p.pay]));
ok("the sheet's fuel is the allowance PAID to the person (20 mi at their own 40p)", sh2.find(p => p.username === "Tom Taps").fuel === 8, sh2.find(p => p.username === "Tom Taps"));
r = await call(env, DIR, "GET", "/labour/jobcosts?code=P0922&from=" + MON2 + "&to=" + SAT2);
ok("the additional person's time is charged to the project they scanned at", r.j.row && r.j.row.people.some(p => p.name === "Zed Scanner" && p.wages === 120 && p.siteMins === 480), r.j.row && r.j.row.people);
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-z&code=P0930&from=" + MON2 + "&to=" + SAT2);
ok("a PO raised against a linked project's NAME lands on that project, shown by its own name and number", r.j.row && r.j.row.key === "p:PRJ-z" && r.j.row.materials === 50 && r.j.row.name === "Shop Refit" && r.j.row.code === "P0930", r.j.row);
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-a&code=P0922");
ok("a project on its own site opens from the project hub, named as the project", r.j.row && r.j.row.key === "c:p0922" && r.j.row.name === "Advice Centre" && r.j.row.projectId === "PRJ-a", r.j.row && [r.j.row.key, r.j.row.name]);
r = await call(env, DIR, "GET", "/labour/jobcosts?job=J1&from=" + MON2 + "&to=" + SAT2);
ok("Tom's job gets his on-site wages, his paid driving and his fuel", r.j.row && r.j.row.fuel === 8 && r.j.row.miles === 20 && r.j.row.driveMins === 80 && Math.abs(r.j.row.wagesSite + r.j.row.wagesDrive - 179.67) < 0.011 && r.j.row.wagesDrive > 0, r.j.row && [r.j.row.fuel, r.j.row.miles, r.j.row.driveMins, r.j.row.wagesSite, r.j.row.wagesDrive]);

// ── which job is it? the picker knows the person and the day ────────────────
const D = "2026-11-18";
const pickFor = (u, extra) => call(env, OFF, "GET", "/labour/sites?date=" + D + "&user=" + encodeURIComponent(u) + (extra || ""));
const grp = (res, g) => res.j.results.filter(x => x.group === g);
r = await pickFor("Cara Commute");
ok("the picker opens on that engineer's own jobs for that day", r.j.results[0].group === "day" && r.j.results[0].jobId === "KD" && /Booked on it/.test(r.j.results[0].why), r.j.results.slice(0, 3));
ok("…each row says when, who and what", r.j.results[0].when.day === D && r.j.results[0].who === "Cara Commute" && r.j.results[0].desc === "Repair the stockroom door", r.j.results[0]);
ok("…with the live projects underneath, and no other store's jobs", grp(r, "project").length >= 3 && grp(r, "near").length === 0 && grp(r, "day").length === 1, r.j.results.map(x => x.group));
r = await pickFor("Mo Mate");
ok("a job they worked on the app that day leads the list, though it was never booked", r.j.results[0].jobId === "K5" && /Worked on it/.test(r.j.results[0].why), r.j.results[0]);
r = await pickFor(zed);
ok("a SiteLog-only person is offered the jobs at the site they scanned into", grp(r, "day").map(x => x.jobId).join() === "K5,KD" && grp(r, "day").every(x => /scanned into 08:00–15:30/.test(x.why)), grp(r, "day"));
ok("…and can still choose the site with no job", r.j.results.some(x => x.type === "site" && x.code === "0300" && /No job/.test(x.sub)), r.j.results.filter(x => x.type === "site"));
r = await pickFor(zed.replace("x:", "x:nobody-"));
ok("an unknown person just gets the projects — nothing breaks", r.status === 200 && grp(r, "day").length === 0);
r = await pickFor("Tom Taps", "&q=harbour");
const nearIds = grp(r, "near").map(x => x.jobId);
ok("typing a site lists its jobs NEAREST the day first — not the newest", nearIds.length === 4 && nearIds.slice(0, 2).sort().join() === "K5,KD" && nearIds.slice(2).join() === "K1,K2", nearIds);
ok("…a job worked that day shows who worked it", grp(r, "near").find(x => x.jobId === "K5").who === "Mo Mate" && grp(r, "near").find(x => x.jobId === "K5").when.kind === "worked", grp(r, "near").find(x => x.jobId === "K5"));
ok("jobs weeks away are held back", r.j.olderCount === 2 && !r.j.results.some(x => x.jobId === "K3" || x.jobId === "K4"), [r.j.olderCount, nearIds]);
ok("the bare site is still offered beside its jobs", r.j.results.some(x => x.type === "site" && x.code === "0300"), r.j.results.map(x => x.type));
r = await pickFor("Tom Taps", "&q=harbour&older=1");
ok("…and shown on request, most recent first", grp(r, "older").map(x => x.jobId).join() === "K3,K4" && grp(r, "older")[0].when.kind === "booked" && grp(r, "older")[1].when.kind === "raised", grp(r, "older").map(x => [x.jobId, x.when]));
r = await pickFor("Tom Taps", "&q=00040003");
ok("typing the incident number finds the job whatever its date", grp(r, "near").length === 1 && grp(r, "near")[0].jobId === "K3" && grp(r, "near")[0].when.gap === 22, r.j.results.map(x => [x.jobId, x.group]));
r = await pickFor("Tom Taps", "&q=liss&older=1");
ok("a job with no number (its reference is the site name) is still ordered by date", grp(r, "near").map(x => x.jobId).join() === "J10" && grp(r, "older").map(x => x.jobId).sort().join() === "J3,J4,J7", r.j.results.map(x => [x.jobId, x.group, x.when && x.when.gap]));
r = await pickFor("Tom Taps", "&q=advice&older=1");
ok("a project is offered once — never its day-jobs one by one", r.j.results.filter(x => x.type === "project" && x.code === "P0922").length === 1 && !r.j.results.some(x => x.type === "incident"), r.j.results.map(x => [x.type, x.code, x.jobId]));
r = await call(env, OFF, "GET", "/labour/sites?date=" + MON + "&user=" + encodeURIComponent("Sam Sheet"));
ok("an engineer booked on a project that day gets the project first", r.j.results[0].type === "project" && r.j.results[0].projectId === "PRJ-a" && r.j.results[0].group === "day" && r.j.results.filter(x => x.projectId === "PRJ-a").length === 1, r.j.results.slice(0, 3));
r = await pickFor("Tom Taps", "&code=300");
ok("a stop that already has a site opens on that site's jobs (store 300 is 0300)", grp(r, "day").map(x => x.jobId).join() === "K5,KD" && grp(r, "near").map(x => x.jobId).join() === "K1,K2" && r.j.focus.name === "Harbour Store" && r.j.olderCount === 2, r.j.results.map(x => [x.jobId, x.group]));
ok("the picker carries no money", !/orderValue|"rate"|"pay"/.test(JSON.stringify(r.j)));
ok("the nearest date is the day it was worked, before the day it was booked", nearestJobDay({ sched: ["2026-11-10"], created: "2026-11-01" }, [{ day: D }], D).kind === "worked" && nearestJobDay({ sched: ["2026-11-10"], created: "2026-11-01" }, [], D).gap === 8);
ok("a long description is cut to one line", jobDesc("Line one\n\nline   two " + "x".repeat(200)).length <= 110 && !/\n|  /.test(jobDesc("Line one\n\nline   two")), jobDesc("Line one\n\nline   two"));

// ── the day card: a scan with no job, and a job from the wrong week ─────────
r = await call(env, OFF, "GET", "/labour/day?date=" + D);
const zD = who(r, zed);
ok("a SiteLog scan with no job is offered the jobs on at that site that day", zD && zD.stops.length === 1 && !zD.stops[0].jobId && (zD.stops[0].sugg || []).map(x => x.jobId).join() === "K5,KD" && zD.stops[0].sugg[0].who === "Mo Mate", zD && zD.stops);
ok("…and the day is flagged until someone decides", zD.warn.some(w => w.k === "nojob" && /2 jobs were booked or worked there/.test(w.msg)) && zD.ready === false, zD.warn);
ok("the engineer booked there has the job on their own card already", who(r, "Cara Commute").stops.some(s => s.jobId === "KD" && s.jobDesc === "Repair the stockroom door"), who(r, "Cara Commute").stops);
zD.stops[0].jobId = "K5"; zD.stops[0].ref = "00040005"; zD.stops[0].siteType = "incident";
r = await call(env, OFF, "POST", "/labour/day", { date: D, username: zed, mode: "confirm", day: zD });
ok("picking the job clears the flag and shows what the job is", r.j.ok && !r.j.day.warn.some(w => w.k === "nojob" || w.k === "jobdate") && r.j.day.stops[0].jobDesc === "Fit new socket in the office" && !r.j.day.stops[0].sugg, r.j.day && [r.j.day.warn, r.j.day.stops[0]]);
const storedZ = JSON.parse(db.prepare("SELECT data FROM labour_days WHERE id=?").get(D + ":" + zed.toLowerCase()).data);
ok("none of the card-only hints are stored with the day", storedZ.stops[0].jobId === "K5" && !("jobDesc" in storedZ.stops[0]) && !("sugg" in storedZ.stops[0]) && !("jobFar" in storedZ.stops[0]), storedZ.stops[0]);
r = await call(env, DIR, "GET", "/labour/jobcosts?job=K5&from=" + D + "&to=" + D);
ok("the scan's time is now costed to that job", r.j.row && r.j.row.people.some(p => p.name === "Zed Scanner" && p.siteMins === 450 && p.wages === 112), r.j.row && r.j.row.people);
const tomD = { stops: [stop("08:00", "12:00", { name: "Harbour Store", code: "0300", jobId: "K3", ref: "00040003" })], leftHome: "07:30", gotHome: "12:30", fuel: "company" };
const flag = async () => (await call(env, OFF, "POST", "/labour/day", { date: D, username: "Tom Taps", mode: "save", day: tomD })).j.day;
let fd = await flag();
ok("a job booked for a different week is flagged on the card", fd.warn.some(w => w.k === "jobdate" && /00040003\) was booked for Thu 10 Dec/.test(w.msg)) && fd.ready === false, fd.warn);
tomD.stops[0].jobId = "K4"; tomD.stops[0].ref = "00040004"; fd = await flag();
ok("…so is an old job that was never booked", fd.warn.some(w => w.k === "jobdate" && /raised on Thu 1 Oct and never booked/.test(w.msg)), fd.warn);
tomD.stops[0].jobId = "K5"; tomD.stops[0].ref = "00040005"; fd = await flag();
ok("an old job someone worked on that very day is not flagged", !fd.warn.some(w => w.k === "jobdate"), fd.warn);
tomD.stops[0].jobId = "K1"; tomD.stops[0].ref = "00040001"; fd = await flag();
ok("a job booked the day before is not flagged", !fd.warn.some(w => w.k === "jobdate") && fd.stops[0].jobDesc === "Blocked toilet in staff WC", fd.warn);
tomD.stops[0] = stop("08:00", "12:00", { name: "Advice Centre", code: "P0922", jobId: "J2" }); fd = await flag();
ok("a project is never flagged — it runs for months", !fd.warn.some(w => w.k === "jobdate" || w.k === "nojob"), fd.warn);
tomD.stops[0] = stop("08:00", "12:00", { name: "Harbour Store", code: "0300" }); fd = await flag();
ok("a typed stop at a site with jobs on that day gets the same prompt after saving", fd.warn.some(w => w.k === "nojob") && (fd.stops[0].sugg || []).map(x => x.jobId).join() === "K5,KD", [fd.warn, fd.stops[0]]);
await call(env, OFF, "POST", "/labour/day/remove", { date: D, username: "Tom Taps" });

// ── old SiteLog scans loaded as labour: site time only, leavers, no sign-out ─
const M4 = "2026-11-23", T4 = "2026-11-24";
r = await call(env, DIR, "GET", "/labour/day?date=" + M4);
let moD = who(r, "Mo Mate");
ok("a van engineer's SiteLog-only day can't be confirmed on its own — his rule wants home times", moD && moD.payRule === "door" && moD.missing.some(m => /home/.test(m)) && moD.ready === false, moD && [moD.payRule, moD.missing]);
const bodyOf = (d, basis) => ({ stops: d.stops, leftHome: d.leftHome || "", gotHome: d.gotHome || "", homeLeg: {}, fuel: d.fuel, signal: d.signal, basis });
r = await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Mo Mate", mode: "save", day: bodyOf(moD, "site") });
ok("marked site-time-only, the same day needs nothing more and counts just the time on site", r.j.ok && r.j.day.payRule === "onsite" && r.j.day.basis === "site" && !r.j.day.missing.length && r.j.day.ready === true && r.j.day.computed.paid === 510 && r.j.day.computed.pay === 102, r.j.day && [r.j.day.payRule, r.j.day.missing, r.j.day.computed.paid, r.j.day.computed.pay]);
r = await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Mo Mate", mode: "confirm", day: bodyOf(moD, "site") });
const moRow = db.prepare("SELECT status, pay_rule, data FROM labour_days WHERE id=?").get(M4 + ":mo mate");
ok("…it confirms, and the mark is stored with the day", r.j.ok && moRow.status === "ok" && moRow.pay_rule === "onsite" && JSON.parse(moRow.data).basis === "site", moRow);
r = await call(env, DIR, "GET", "/labour/day?date=" + M4);
ok("the confirmed day reads back complete (not 'confirmed but incomplete')", who(r, "Mo Mate").status === "ok" && !who(r, "Mo Mate").missing.length && who(r, "Mo Mate").basis === "site", who(r, "Mo Mate"));
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-a&from=" + M4 + "&to=" + M4);
const moP = r.j.row && r.j.row.people.find(p => p.name === "Mo Mate");
ok("job costs say which days are site time only", !!moP && moP.siteOnly === 1 && moP.wages === 102 && r.j.row.siteOnly === 1 && r.j.row.byDay.some(d => d.name === "Mo Mate" && d.siteOnly === true && d.wagesDrive === 0), r.j.row && [r.j.row.people, r.j.row.siteOnly]);
r = await call(env, DIR, "GET", "/labour/week?week=" + M4);
ok("the weekly sheet pays it on site time only too", (r.j.live.sheet || r.j.live.rows || []).some(p => p.username === "Mo Mate" && p.paidMins === 510 && p.pay === 102), (r.j.live.sheet || r.j.live.rows || []).filter(p => p.username === "Mo Mate"));
r = await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Mo Mate", mode: "save", day: bodyOf(moD, null) });
ok("taking the mark off puts the day back on his own rule (and back to a draft)", r.j.ok && r.j.demoted === true && r.j.status === "open" && r.j.day.payRule === "door" && r.j.day.missing.some(m => /home/.test(m)), [r.j.status, r.j.day && r.j.day.payRule]);
r = await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Mo Mate", mode: "confirm", day: bodyOf(moD, "anything-else") });
ok("only the one mark is recognised", r.status === 400 && r.j.missing.some(m => /home/.test(m)), [r.status, r.j]);
await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Mo Mate", mode: "confirm", day: bodyOf(moD, "site") });
// someone who has since left
r = await call(env, DIR, "GET", "/labour/day?date=" + M4);
const leeD = who(r, "Lee Leaver");
ok("a scan by someone who has since left lands on their own record, not as an unknown name", !!leeD && leeD.name === "Lee Leaver" && leeD.stops.length === 1 && leeD.stops[0].code === "P0922" && !r.j.suggestions.some(x => x.sitelogId === "p6"), [leeD && leeD.stops, r.j.suggestions]);
r = await call(env, DIR, "POST", "/labour/day", { date: M4, username: "Lee Leaver", mode: "confirm", day: bodyOf(leeD, "site") });
ok("…and is costed on the rate they had", r.j.ok && r.j.day.computed.paid === 240 && r.j.day.computed.pay === 60, r.j.day && r.j.day.computed);
// no sign-out: flagged until the finish is typed in
r = await call(env, DIR, "GET", "/labour/day?date=" + T4);
moD = who(r, "Mo Mate");
ok("a sign-in with no sign-out is held, with no finish assumed", moD.status === "held" && moD.noSign === true && moD.stops[0].leave === "" && moD.stops[0].autoOut === "16:00", moD && [moD.status, moD.stops]);
r = await call(env, DIR, "POST", "/labour/day", { date: T4, username: "Mo Mate", mode: "save", day: bodyOf(moD, "site") });
ok("saved as a site-time-only draft it is still flagged, and says what to do", r.j.ok && r.j.status === "open" && r.j.day.noSign === true && r.j.day.ready === false && r.j.day.warn.some(w => w.k === "nosign" && /type in the time they left/.test(w.msg)) && r.j.day.missing.join() === "in and out times for every stop", r.j.day && [r.j.day.warn, r.j.day.missing]);
r = await call(env, DIR, "POST", "/labour/day", { date: T4, username: "Mo Mate", mode: "confirm", day: bodyOf(moD, "site") });
ok("…and it cannot be confirmed without the finish", r.status === 400, r.status);
r = await call(env, OFF, "GET", "/labour/nosign?from=2026-11-01");
ok("the no-sign-out list shows it to the office, newest first, with where and when they signed in", r.j.ok && r.j.days.some(x => x.day === T4 && x.username === "Mo Mate" && x.in === "07:50" && x.sites.join() === "P0922") && r.j.days[0].day >= r.j.days[r.j.days.length - 1].day, r.j.days);
ok("…a director popping onto site is not on it", !r.j.days.some(x => x.username === "Dee Director"), r.j.days.map(x => x.username));
ok("…and nor is a day whose sign-out was real", !r.j.days.some(x => x.day === M4), r.j.days.map(x => x.day));
r = await call(env, OFF, "GET", "/labour/month?month=2026-11");
ok("the calendar keeps that day as held, even though a draft is saved", r.j.days[T4] && r.j.days[T4].held >= 1, r.j.days[T4]);
moD.stops[0].leave = "16:10";
r = await call(env, OFF, "POST", "/labour/day", { date: T4, username: "Mo Mate", mode: "confirm", day: bodyOf(moD, "site") });
ok("typing the finish in lets the office confirm it", r.j.ok && r.j.status === "ok" && r.j.day.noSign === false, [r.status, r.j]);
r = await call(env, OFF, "GET", "/labour/nosign?from=2026-11-01");
ok("…and it drops off the list", !r.j.days.some(x => x.day === T4 && x.username === "Mo Mate"), r.j.days);

// ── no pay rate: asked for at sign-off — or "not paid by us, on a subcontractor's PO" ──
const niaDay = { stops: [stop("08:00", "12:00", { name: "Advice Centre", code: "P0922" })], fuel: "none", basis: "site" };
r = await call(env, DIR, "POST", "/labour/day", { date: T4, username: "Nia Norate", mode: "confirm", day: niaDay });
ok("a day can't be signed off for someone with no pay rate — the reply asks for it", r.status === 400 && r.j.needRate === true && r.j.missing.some(m => /pay rate/.test(m)), [r.status, r.j]);
r = await call(env, DIR, "POST", "/labour/day", { date: T4, username: "Nia Norate", mode: "save", day: niaDay });
ok("…the draft says so on its card and is never 'ready'", r.j.ok && r.j.status === "open" && r.j.day.needRate === true && r.j.day.ready === false && r.j.day.missing.join() === "a pay rate for this person (or mark them as not paid by us)", r.j.day && r.j.day.missing);
r = await call(env, OFF, "POST", "/labour/person", { username: "Nia Norate", rate: 18, rateType: "hour" });
ok("the office can't set a pay rate", r.status === 403, r.status);
r = await call(env, OFF, "POST", "/labour/person", { username: "Nia Norate", noCost: true });
ok("…nor mark someone on the portal as not paid by us", r.status === 403, r.status);
r = await call(env, DIR, "POST", "/labour/day/match", { date: T4, lead: "Mo Mate", mate: "Nia Norate" });
ok("someone with no rate can't be matched onto a confirmed day either", r.status === 400 && r.j.needRate === true, [r.status, r.j]);
r = await call(env, DIR, "POST", "/labour/person", { username: "Nia Norate", rate: 18, rateType: "hour", noCost: false });
ok("a director sets the rate from the prompt", r.j.ok && r.j.person.rate === 18 && r.j.person.noRate === false, r.j);
r = await call(env, DIR, "POST", "/labour/day", { date: T4, username: "Nia Norate", mode: "confirm", day: niaDay });
ok("…and the day then confirms at that rate (4h × £18)", r.j.ok && r.j.status === "ok" && r.j.day.computed.pay === 72 && r.j.day.needRate === false, r.j.day && r.j.day.computed);
// a labourer added by the office who is on a subcontractor's PO
r = await call(env, OFF, "POST", "/labour/person", { name: "Pia Subbie", company: "Ceiling Co" });
const pia = r.j.person.username;
const piaDay = { stops: [stop("08:00", "16:00", { name: "Advice Centre", code: "P0922" })], fuel: "company" };
r = await call(env, OFF, "POST", "/labour/day", { date: T4, username: pia, mode: "confirm", day: piaDay });
ok("an added labourer with no rate can't be signed off either", r.status === 400 && r.j.needRate === true, [r.status, r.j]);
r = await call(env, OFF, "POST", "/labour/person", { username: pia, noCost: true });
ok("the office can mark an additional person as not paid by us — on a subcontractor's PO", r.j.ok && r.j.person.noCost === true && r.j.person.noRate === false && /not paid by us/.test(r.note), [r.j, r.note]);
r = await call(env, OFF, "POST", "/labour/day", { date: T4, username: pia, mode: "confirm", day: piaDay });
ok("…and their day then confirms, hours counted", r.j.ok && r.j.status === "ok" && r.j.day.noCost === true && r.j.day.needRate === false && r.j.day.computed.paid === 480, r.j.day && [r.j.day.missing, r.j.day.computed]);
r = await call(env, DIR, "GET", "/labour/day?date=" + T4);
ok("…at no labour or fuel cost", who(r, pia).computed.pay === 0 && who(r, pia).computed.fuel === 0 && who(r, pia).computed.noCost === true && who(r, pia).computed.noRate === false, who(r, pia).computed);
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-a&from=" + T4 + "&to=" + T4);
ok("job costs show their hours tagged as on a PO — not as a missing rate", r.j.row && r.j.row.noCost === 1 && r.j.row.noRate === 0 && r.j.row.people.some(p => p.name === "Pia Subbie" && p.noCost === true && !p.noRate && p.wages === 0 && p.siteMins === 480), r.j.row && r.j.row.people);
r = await call(env, DIR, "GET", "/labour/week?week=" + M4);
const piaW = r.j.live.sheet.find(p => p.username === pia);
ok("the weekly sheet lists them as on a PO, not as 'no pay rate'", piaW && piaW.noCost === true && piaW.noRate === false && piaW.pay === 0 && r.j.live.totals.noRate === 0, [piaW, r.j.live.totals]);
r = await call(env, DIR, "GET", "/labour/people");
ok("People shows the mark", r.j.people.some(p => p.username === pia && p.noCost === true && p.noRate === false));
r = await call(env, OFF, "POST", "/labour/person", { username: pia, noCost: false });
ok("taking the mark off puts them back to needing a rate", r.j.ok && r.j.person.noCost === false && r.j.person.noRate === true, r.j.person);
// a day confirmed BEFORE this rule (the loaded SiteLog days) still shows as £0, flagged
await call(env, DIR, "POST", "/labour/person", { username: "Nia Norate", rate: "" });
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-a&from=" + T4 + "&to=" + T4);
ok("job costs say when someone's hours are at £0 because they have no rate", r.j.row && r.j.row.noRate === 2 && r.j.row.people.some(p => p.name === "Nia Norate" && p.noRate === true && p.wages === 0 && p.siteMins === 240), r.j.row && r.j.row.people);
r = await call(env, DIR, "GET", "/labour/day?date=" + T4);
ok("…and the confirmed card says it still needs the rate", who(r, "Nia Norate").status === "ok" && who(r, "Nia Norate").needRate === true && who(r, "Nia Norate").missing.some(m => /pay rate/.test(m)), who(r, "Nia Norate").missing);
await call(env, DIR, "POST", "/labour/day/remove", { date: T4, username: pia });
await call(env, DIR, "POST", "/labour/person", { username: pia, active: false });

// ── directors' own site time: visits and hours on the project, never a cost ──
await env.SITELOG_DB.prepare("INSERT INTO visits VALUES ('v12','p7','P0922',?,?,0,NULL)").bind("2026-11-23 10:00:00", "2026-11-23 11:30:00").run();
r = await call(env, DIR, "GET", "/labour/jobcosts?project=PRJ-a");
const dvs = (r.j.row && r.j.row.directors) || [], dv = dvs.find(x => x.name === "Dee Director");
ok("a director's own visits show on the project — how many and how long", dv && dv.visits === 2 && dv.mins === 90 && dv.noOut === 1 && dv.first === M4 && dv.last === T4, dvs);
ok("…only directors are listed there", dvs.length === 1, dvs.map(x => x.name));
ok("…and they add nothing to the project's cost", !r.j.row.people.some(p => p.name === "Dee Director"));
r = await call(env, DIR, "GET", "/labour/jobcosts?all=1");
ok("the list of every job doesn't carry them", r.j.ok && !r.j.rows.some(x => x.directors));

// ── start date: older days are left alone ──
const TH4 = "2026-11-26";
await env.SITELOG_DB.prepare("INSERT INTO visits VALUES ('v11','p5','P0922',?,NULL,0,NULL)").bind(TH4 + " 07:45:00").run();
r = await call(env, DIR, "GET", "/labour/day?date=" + TH4);
await call(env, DIR, "POST", "/labour/day", { date: TH4, username: "Mo Mate", mode: "save", day: bodyOf(who(r, "Mo Mate"), "site") });
r = await call(env, OFF, "GET", "/labour/nosign?from=2026-11-01");
ok("a new sign-in with no sign-out is on the list", r.j.days.some(x => x.day === TH4 && x.username === "Mo Mate"), r.j.days);
r = await call(env, DIR, "GET", "/labour/jobcosts?from=2026-11-23&to=2026-11-30");
const pendBefore = r.j.pending;
r = await call(env, OFF, "POST", "/labour/config", { startDate: "2026-11-27" });
ok("only a director can set the start date", r.status === 403, r.status);
r = await call(env, DIR, "POST", "/labour/config", { startDate: "2026-11-27" });
ok("a director sets it", r.j.ok && r.j.config.startDate === "2026-11-27", r.j.config && r.j.config.startDate);
r = await call(env, OFF, "GET", "/labour/nosign?from=2026-11-01");
ok("no-sign-out days before the start date are no longer listed", r.j.ok && r.j.days.length === 0 && r.j.startDate === "2026-11-27", r.j.days);
r = await call(env, OFF, "GET", "/labour/month?month=2026-11");
ok("…the calendar chases nothing before it, but still counts what was confirmed", Object.values(r.j.days).every(c => c.held === 0 && c.outstanding === 0) && r.j.days[T4].confirmed >= 1 && r.j.startDate === "2026-11-27", r.j.days);
r = await call(env, DIR, "GET", "/labour/jobcosts?from=2026-11-23&to=2026-11-30");
ok("…and job costs stop counting those drafts as 'still to confirm'", pendBefore >= 1 && r.j.pending === 0, [pendBefore, r.j.pending]);
r = await call(env, DIR, "GET", "/labour/day?date=" + TH4);
ok("the day itself can still be opened and finished", who(r, "Mo Mate") && who(r, "Mo Mate").noSign === true);
await call(env, DIR, "POST", "/labour/config", { startDate: "" });
r = await call(env, OFF, "GET", "/labour/nosign?from=2026-11-01");
ok("clearing the start date chases everything again", r.j.days.some(x => x.day === TH4), r.j.days);
for (const [d, u] of [[M4, "Mo Mate"], [T4, "Mo Mate"], [TH4, "Mo Mate"], [M4, "Lee Leaver"], [T4, "Nia Norate"]]) await call(env, DIR, "POST", "/labour/day/remove", { date: d, username: u });

// ── booked off, but signed in: a holiday must never hide a real scan ─────────
{
  const L1 = "2026-12-01", L2 = "2026-12-02", L3 = "2026-12-03";
  await env.DB.prepare("INSERT INTO holidays VALUES ('h2',1,'Mo Mate',?,?,'Holiday','','Approved')").bind(L1, L1).run();        // a full day off…
  await env.SITELOG_DB.prepare("INSERT INTO visits VALUES ('v13','p5','P0922',?,?,1,NULL)").bind(L1 + " 07:05:00", L1 + " 16:00:00").run();   // …yet he signed in (never out)
  await env.DB.prepare("INSERT INTO holidays VALUES ('h3',1,'Mo Mate',?,?,'Holiday','AM','Approved')").bind(L2, L2).run();      // a half day off, worked the afternoon
  await env.SITELOG_DB.prepare("INSERT INTO visits VALUES ('v14','p5','P0922',?,?,0,NULL)").bind(L2 + " 12:30:00", L2 + " 16:30:00").run();
  await env.DB.prepare("INSERT INTO holidays VALUES ('h4',1,'Mo Mate',?,?,'Holiday','','Approved')").bind(L3, L3).run();        // a full day off, nothing recorded
  r = await call(env, DIR, "GET", "/labour/day?date=" + L1);
  let m = who(r, "Mo Mate");
  ok("booked off but signed in on SiteLog → shown as worked, not hidden as off", m && m.status !== "off" && m.stops.length === 1 && m.stops[0].code === "P0922", m && { status: m.status, stops: m.stops });
  ok("…still held for the missing sign-out", m && m.noSign === true && m.ready === false);
  ok("…and flagged: booked off that day but time was recorded", m && m.warn.some(w => w.k === "leave" && /holiday/.test(w.msg)), m && m.warn);
  let sv = await call(env, DIR, "POST", "/labour/day", { date: L1, username: "Mo Mate", mode: "save", day: { stops: m.stops.map(s => Object.assign({}, s, { leave: "15:30" })), leftHome: "06:30", gotHome: "16:15", fuel: "company" } });
  ok("…the flag survives a save", sv.j.ok && sv.j.day.warn.some(w => w.k === "leave"), sv.j);
  r = await call(env, DIR, "GET", "/labour/day?date=" + L1);
  ok("…and a reload", who(r, "Mo Mate").warn.some(w => w.k === "leave") && who(r, "Mo Mate").ready === false);
  sv = await call(env, DIR, "POST", "/labour/day", { date: L1, username: "Mo Mate", mode: "confirm", day: { stops: m.stops.map(s => Object.assign({}, s, { leave: "15:30" })), leftHome: "06:30", gotHome: "16:15", fuel: "company" } });
  ok("…a person can still confirm it", sv.j.ok && sv.j.status === "ok", sv.j);
  r = await call(env, DIR, "GET", "/labour/day?date=" + L2);
  m = who(r, "Mo Mate");
  ok("a half-day's leave with the other half worked is a normal day, not flagged", m && m.status === "est" && m.leave && m.leave.half === "AM" && !m.warn.some(w => w.k === "leave"), m && { status: m.status, leave: m.leave, warn: m.warn });
  r = await call(env, DIR, "GET", "/labour/day?date=" + L3);
  ok("booked off with nothing recorded is still just off", who(r, "Mo Mate") && who(r, "Mo Mate").status === "off");
  await call(env, DIR, "POST", "/labour/day/remove", { date: L1, username: "Mo Mate" });
}

// ── van drivers: a van allocated in Vehicles marks the person — the daily list puts them first ──
{
  const V = "2026-12-01";
  db.prepare("UPDATE users SET vehicle_assigned=' ab12 cde ' WHERE username='Tom Taps'").run();
  let r = await call(env, OFF, "GET", "/labour/day?date=" + MON);
  ok("someone with a van allocated in Vehicles carries its registration on their day card", who(r, "Tom Taps") && who(r, "Tom Taps").van === "AB12 CDE", who(r, "Tom Taps") && who(r, "Tom Taps").van);
  ok("…and someone with no van doesn't", who(r, "Sam Sheet") && who(r, "Sam Sheet").van === "", who(r, "Sam Sheet") && who(r, "Sam Sheet").van);
  const au = n => (r.j.allUsers || []).find(u => u.username === n) || {};
  ok("the add-someone list carries it too", au("Tom Taps").van === "AB12 CDE" && au("Sam Sheet").van === "", [au("Tom Taps").van, au("Sam Sheet").van]);
  r = await call(env, OFF, "GET", "/labour/people");
  const pp = n => (r.j.people || []).find(u => u.username === n) || {};
  ok("People shows who has a van", pp("Tom Taps").van === "AB12 CDE" && pp("Sam Sheet").van === "", [pp("Tom Taps").van, pp("Sam Sheet").van]);
  r = await call(env, OFF, "POST", "/labour/day", { date: V, username: "Tom Taps", mode: "save", day: { stops: [stop("08:00", "12:00")], leftHome: "07:30", gotHome: "12:30", van: "ZZ99 ZZZ" } });
  const raw = db.prepare("SELECT data FROM labour_days WHERE day=? AND username='Tom Taps'").get(V);
  ok("a saved day answers with the van, and never stores it", r.j && r.j.ok && r.j.day && r.j.day.van === "AB12 CDE" && raw && !/"van"/.test(raw.data), { day: r.j && r.j.day && r.j.day.van, raw: raw && raw.data });
  db.prepare("UPDATE users SET vehicle_assigned=NULL WHERE username='Tom Taps'").run();
  r = await call(env, OFF, "GET", "/labour/day?date=" + V);
  ok("take the van away in Vehicles and the mark goes with it", who(r, "Tom Taps") && who(r, "Tom Taps").van === "", who(r, "Tom Taps") && who(r, "Tom Taps").van);
  await call(env, DIR, "POST", "/labour/day/remove", { date: V, username: "Tom Taps" });
}

// ── alerts: nothing sends until switched on, then once a day ────────────────
mails.length = 0;
let s = await labour.sweepLabourAlerts(env, 1, new Date(TUE + "T10:05:00Z"));
ok("alerts are OFF by default — nothing is sent", s.skipped === "off" && mails.length === 0, s);
await call(env, DIR, "POST", "/labour/config", { alerts: { approved: true, exceptions: true, exceptionsTime: "10:00", weekly: true }, emailDow: 1, emailTime: "08:00" });
s = await labour.sweepLabourAlerts(env, 1, new Date(TUE + "T09:55:00Z"));
ok("not before the set time", s.skipped === "not due" && mails.length === 0, s);
s = await labour.sweepLabourAlerts(env, 1, new Date(TUE + "T10:05:00Z"));
ok("the morning exceptions email goes to the directors for the previous working day", mails.length === 1 && mails[0].to.includes("dee@x.test") && /still to confirm for Mon 2 Nov/.test(mails[0].subject) && /Dana Dayrate/.test(mails[0].html), mails[0] && mails[0].subject);
ok("…with no pay figures in it", !/£/.test(mails[0].html));
s = await labour.sweepLabourAlerts(env, 1, new Date(TUE + "T10:10:00Z"));
ok("…and only once that day", mails.length === 1, s);
mails.length = 0;
s = await labour.sweepLabourAlerts(env, 1, new Date("2026-11-09T08:05:00Z"));
ok("the weekly director summary sends on its day, hours only", mails.length === 1 && /week of Mon 2 Nov/.test(mails[0].subject) && !/£/.test(mails[0].html), mails.map(m => m.subject));

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
