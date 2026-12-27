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
const mails = [], pushes = [];
function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT);
    CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
    CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
    CREATE TABLE job_time_segments (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER, username TEXT, job_id TEXT, job_ref TEXT, site TEXT, postcode TEXT, started_at TEXT, ended_at TEXT, kind TEXT, auto_closed INTEGER, sitelog_visit_id TEXT, source TEXT);
    CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
    CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT);
    CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
    CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
    CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT);
    CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER, username TEXT, date TEXT, clock_in TEXT, clock_out TEXT, edited_in TEXT, edited_out TEXT, voided INTEGER);`);
  const sl = new DatabaseSync(":memory:");
  sl.exec(`CREATE TABLE people (id TEXT, portal_username TEXT);
    CREATE TABLE visits (id TEXT, person_id TEXT, site_code TEXT, check_in_at TEXT, check_out_at TEXT, auto_checkout INTEGER, provided_site_name TEXT);`);
  const u = db.prepare("INSERT INTO users VALUES (1,?,?,?,?,'Active',?,?)");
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
  db.prepare("INSERT INTO projects VALUES ('PRJ-a','1.0','P0922','Advice Centre','live')").run();
  db.prepare("INSERT INTO projects VALUES ('PRJ-b','1.0','P0926','Ram Raid Repair','live')").run();
  db.prepare("INSERT INTO projects VALUES ('PRJ-c','1.0','P0926','Funeral Home Dilaps','live')").run();
  const job = db.prepare("INSERT INTO sla_jobs VALUES (?,1,?,?,?,?,?,?,?,?)");
  const J = (id, ref, status, who, code, when, data) => job.run(id, ref, "", status, who, code, when, "2026-10-30T09:00:00Z", JSON.stringify(data || {}));
  J("J1", "00035202", "Complete", "Tom Taps", "0217", MON + "T08:00:00Z", { siteName: "Bearwood Store", assignedEngineers: ["Tom Taps"] });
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
  sl.prepare("INSERT INTO people VALUES ('p1','Sid Sitelog')").run();
  sl.prepare("INSERT INTO visits VALUES ('v1','p1','P0922',?,?,1,NULL)").run(MON + " 07:10:00", MON + " 16:00:00");
  sl.prepare("INSERT INTO visits VALUES ('v2','p1','Advice Centre, 21 Long Road',?,?,0,NULL)").run(TUE + " 07:15:00", TUE + " 15:50:00");   // SiteLog often keys a scan by site NAME
  // Hal is on approved leave Tue–Wed.
  db.prepare("INSERT INTO holidays VALUES ('h1',1,'Hal Holiday',?,?,'Holiday','','Approved')").run(TUE, WED);
  // Olly's office clock, Monday.
  db.prepare("INSERT INTO office_shifts (tenant_id,username,date,clock_in,clock_out,voided) VALUES (1,'Olly Office',?,?,?,0)").run(MON, MON + "T09:00:00Z", MON + "T17:00:00Z");
  const env = { DB: d1(db), SITELOG_DB: d1(sl), __labourMail: async m => { mails.push(m); return { ok: true }; }, __labourPush: async (u, p) => { pushes.push({ u, ...p }); } };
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
const { computeDay, missingFor, buildCosting, prevWorkingDay, NO_EFF } = labour.__test;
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
ok("a cancelled booking doesn't put someone on the list", !who(r, "Mo Mate"));
const danaMon = who(r, "Dana Dayrate"), niaMon = who(r, "Nia Norate");
ok("booked people are listed to confirm, with the job linked", danaMon && danaMon.stops[0].jobId === "J3" && danaMon.stops[0].cat === "compliance" && danaMon.ready === false, danaMon && danaMon.stops[0]);
ok("someone with no pay rate is flagged", niaMon && niaMon.warn.some(w => w.k === "norate") && niaMon.computed.noRate === true, niaMon && niaMon.warn);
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
ok("costing is directors-only", (await call(env, OFF, "GET", "/labour/costing")).status === 403);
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
ok("a bank holiday is leave for the employed only", P("Tom Taps").perDay[FRI] && P("Tom Taps").perDay[FRI].status === "off" && !P("Sam Sheet").perDay[FRI], P("Tom Taps").perDay);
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

// ── job costing: one site = one row, however the stop arrived ───────────────
const row = (day, username, data) => ({ id: day + ":" + username, day, username, status: "ok", pay_rule: "onsite", data: JSON.stringify(data) });
const pick = { stops: [{ kind: "site", name: "Advice Centre", code: "P0922", projectId: "PRJ-a", arrive: "08:00", leave: "12:00", cat: "project" }] };
const viaSl = { stops: [{ kind: "site", name: "Advice Centre, 21 Long Road", code: "P0922", arrive: "08:00", leave: "12:00", cat: "project" }] };
const fakeP = { effOf: () => tom, person: u => ({ username: u, name: u }) };
let cost = buildCosting([row(MON, "Tom Taps", pick), row(TUE, "Tom Taps", viaSl), row(WED, "Tom Taps", samMon)], cfg0, fakeP);
ok("a project reached three ways (picked, SiteLog name, timesheet) is ONE costing row", cost.sites.length === 1 && cost.sites[0].code === "P0922" && Math.round(cost.sites[0].mins) === 240 + 240 + 450, cost.sites.map(s => [s.site, s.code, s.mins]));
const dupA = { stops: [{ kind: "site", name: "Ram Raid Repair", code: "P0926", projectId: "PRJ-b", arrive: "08:00", leave: "10:00" }] };
const dupB = { stops: [{ kind: "site", name: "Funeral Home Dilaps", code: "P0926", projectId: "PRJ-c", arrive: "08:00", leave: "11:00" }] };
cost = buildCosting([row(MON, "Tom Taps", dupA), row(TUE, "Tom Taps", dupB)], cfg0, fakeP);
ok("two projects sharing one number are kept apart", cost.sites.length === 2, cost.sites.map(s => s.site));
r = await call(env, DIR, "GET", "/labour/costing?from=" + MON + "&to=" + FRI);
ok("live costing keys the tapped store by its code", r.j.sites.some(s => s.code === "0217") && r.j.sites.some(s => s.code === "P0922"), r.j.sites.map(s => [s.site, s.code]));
r = await call(env, DIR, "GET", "/labour/sites?q=liss");
ok("the picker finds an incident by its SITE NAME", r.j.results.some(x => x.type === "incident" && x.code === "0674"), r.j.results.map(x => x.type));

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
