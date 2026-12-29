// Daily Labour — reminders, "every working day accounted for", auto-invoice and
// the week's spend (28 Dec 2026).
//   · the office is asked (hourly) for a working day whose hours aren't all in;
//   · the directors are asked to approve last week from Monday 07:00;
//   · everyone on an approved sheet is told their hours are locked in;
//   · someone who works every day can't be left with a blank day: a confirmed
//     day, a holiday from the holiday system, or a reason picked from the list;
//   · a self-employed person can have their invoice made by itself at approval.
//
// Drives the REAL labour + timesheets handlers against one real SQLite
// (node:sqlite) behind a D1-shaped shim, with the clock set by the test.
// Run:  node --no-warnings worker/tools/test-labour-notify.mjs
// NB: every name and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";
import * as ts from "../src/routes/timesheets.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
// The first office-entered week (a made-up January): Mon 4 – Sun 10. Fri 8 is a
// made-up bank holiday. All times are GMT, so London time = UTC.
const WK = "2027-01-04", MON = WK, TUE = "2027-01-05", WED = "2027-01-06", THU = "2027-01-07", FRI = "2027-01-08", NEXT = "2027-01-11";
const at = (day, hm) => new Date(day + "T" + hm + ":00Z");

const pushes = [], resolved = [], files = new Map();
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
  CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
  CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
  CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
  CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT, site_number TEXT);
  CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT, approved_at TEXT, approved_by TEXT, at TEXT, admin_note TEXT);
  CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
  CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
  CREATE TABLE audit_log (tenant_id INTEGER, username TEXT, at TEXT);
  CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, tenant_id INTEGER, date TEXT, clock_in TEXT, clock_out TEXT, device_id TEXT, updated_at TEXT,
    edited_in TEXT, edited_out TEXT, edited_by TEXT, edited_at TEXT, edit_note TEXT, voided INTEGER DEFAULT 0);`);
const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,'Active',?,?)");
const person = (first, last, type, emp) => u.run(first + " " + last, first, last, first.toLowerCase() + "@x.test", emp || "Employed", JSON.stringify({ staffType: type }));
person("Dee", "Director", "office"); person("Olly", "Office", "office");
person("Eve", "Engineer", "field"); person("Sol", "Selfemp", "field", "Self Employed"); person("Abe", "Adhoc", "field", "Self Employed");
const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
perm.run("Dee Director", "FullAccess"); perm.run("Olly Office", "LabourLog");
db.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({
  defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8, remindersOn: true, dueDow: 2, dueTime: "16:00", company: "Test Co Ltd" },
  byUser: { "Eve Engineer": { rate: 20, rateType: "hour" }, "Sol Selfemp": { rate: 25, rateType: "hour", details: ["Sol Selfemp", "1 Made Up Road"] }, "Abe Adhoc": { rate: 22, rateType: "hour" } } }));
db.prepare("INSERT INTO app_config VALUES (1,'holiday:bankholidays:2027',?)").run(JSON.stringify([{ date: FRI, label: "Made-up Bank Holiday" }]));
db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,'retail','0217','Bearwood Store','BH1 1AA',1)").run();
db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,'projects','P0900','Harbour Fit-out','PO1 1AA',1)").run();
db.prepare("INSERT INTO projects (id,tenant_id,number,name,status,site_number) VALUES ('PRJ-1','1','P0900','Harbour Fit-out','live','P0900')").run();

const env = { DB: d1(db), __labourNoMiles: true, JOB_FILES: { async put(k, v) { files.set(k, v); }, async get(k) { return files.has(k) ? { body: files.get(k) } : null; } },
  __labourNoMemo: true, __labourNow: at(TUE, "09:00"),
  __labourPush: async (who, p, o) => { pushes.push({ u: who, remind: !!(o && o.remind), ...p }); },
  __labourResolve: async (tag, outcome) => { resolved.push({ tag, body: outcome && outcome.body }); } };
const ctx = { pending: [], waitUntil(p) { this.pending.push(p); } };
let fail = 0, n = 0;
function ok(name, cond, detail) { n++; console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail !== undefined && !cond ? "  → " + JSON.stringify(detail) : "")); if (!cond) fail++; }
async function call(mod, user, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await mod.handle(req, env, ctx, url, { tenantId: 1, user: { username: user }, session: {} });
  await Promise.allSettled(ctx.pending.splice(0));
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j };
}
const L = (user, method, path, body) => call(labour, user, method, "/labour" + path, body);
const T = (user, method, path, body) => call(ts, user, method, "/ts" + path, body);
const DIR = "Dee Director", OFF = "Olly Office", EVE = "Eve Engineer", SOL = "Sol Selfemp", ABE = "Abe Adhoc";
const stop = (a, l, x = {}) => ({ kind: "site", name: "Bearwood Store", code: "0217", arrive: a, leave: l, ...x });
const proj = (a, l, x = {}) => ({ kind: "site", name: "Harbour Fit-out", code: "P0900", arrive: a, leave: l, ...x });
const day8 = (s) => ({ stops: [s || stop("08:00", "16:00")], leftHome: "07:30", gotHome: "16:30", fuel: "company" });
const notes = async (who) => ((await L(who, "GET", "/attention")).j || {}).notes || [];
const setNow = (d, hm) => { env.__labourNow = at(d, hm); };

// ── set-up: the switch date, and who works every day ──
let r = await L(DIR, "POST", "/config", { officeEntryFrom: WK });
ok("the switch-over week is set", r.j.ok && r.j.config.officeEntryFrom === WK);
ok("the every-day rule is ON by default, with a list of reasons that has no 'Holiday' on it", r.j.config.mustAccount === true && r.j.config.absenceTypes.length >= 5 && !r.j.config.absenceTypes.some(a => /holiday/i.test(a.label)), r.j.config.absenceTypes);
await L(DIR, "POST", "/person", { username: EVE, everyday: true });
await L(DIR, "POST", "/person", { username: SOL, everyday: true });
r = await L(DIR, "POST", "/person", { username: ABE, everyday: false });
ok("Eve and Sol work every day; Abe is ad-hoc", r.j.ok === true);

// ── Tuesday 09:00: Monday's hours aren't in ──
let ns = await notes(OFF);
let en = ns.find(x => x.kind === "enter");
ok("the office is asked for yesterday: both everyday people are still to enter", en && en.day === MON && en.count === 2 && en.names.includes("Eve Engineer") && en.names.includes("Sol Selfemp") && !en.nobody, ns);
ok("…a director isn't (someone in the office has the Labour Log tick)", !(await notes(DIR)).some(x => x.kind === "enter"));
ok("…and an engineer is shown nothing", (await notes(EVE)).length === 0);
setNow(TUE, "07:30");
ok("…not before 8 in the morning", !(await notes(OFF)).some(x => x.kind === "enter"));
setNow(TUE, "09:00");
r = await L(OFF, "GET", "/month?month=2027-01");
ok("the calendar counts them as 'to do' for Monday", r.j.days[MON] && r.j.days[MON].outstanding === 2, r.j.days[MON]);
ok("…and expects nobody yet for today", !r.j.days[TUE] || r.j.days[TUE].outstanding === 0, r.j.days[TUE]);

// ── the reason someone wasn't in ──
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: day8() });
ok("the office enters Eve's Monday", r.j.ok && r.j.status === "ok");
r = await L(OFF, "POST", "/day", { date: MON, username: SOL, mode: "none", day: {} });
ok("someone who works every day can't just be marked 'didn't work' — a reason is asked for", r.status === 400 && r.j.needReason === true, r.j);
r = await L(OFF, "POST", "/day", { date: MON, username: SOL, mode: "none", day: {}, absence: { type: "holiday" } });
ok("…and 'Holiday' can't be typed in — it comes from the holiday system", r.status === 400 && r.j.needReason === true, r.j);
r = await L(OFF, "POST", "/day", { date: MON, username: SOL, mode: "none", day: {}, absence: { type: "unpaid", note: "Asked for the day" } });
ok("…with a reason from the list it saves", r.j.ok && r.j.status === "none" && r.j.day.absence.label === "Unpaid leave" && r.j.day.needReason === false, r.j);
r = await L(OFF, "POST", "/day", { date: MON, username: ABE, mode: "none", day: {} });
ok("an ad-hoc person can still be marked 'didn't work' with no reason", r.j.ok && r.j.status === "none", r.j);
ok("Monday is all in → the office isn't asked any more", !(await notes(OFF)).some(x => x.kind === "enter"), await notes(OFF));

// ── Wednesday: Eve was on booked holiday on Tuesday; Sol was at college (paid) ──
db.prepare("INSERT INTO holidays VALUES ('H1',1,'Eve Engineer',?,?,'Holiday','','Approved')").run(TUE, TUE);
setNow(WED, "09:00");
en = (await notes(OFF)).find(x => x.kind === "enter");
ok("a holiday booked in the holiday system accounts for the day — only Sol is asked for", en && en.day === TUE && en.count === 1 && en.names[0] === "Sol Selfemp", en);

// ── the hourly reminder to the office ──
pushes.length = 0; resolved.length = 0;
r = await labour.sweepLabourReminders(env, 1, at(WED, "09:02"));
let p = pushes.find(x => x.u === OFF);
ok("the office gets a notification for the day still to enter", (r.sent || []).includes("enter") && p && /still to enter/.test(p.title) && /Sol Selfemp/.test(p.body) && p.url === "/labour-log.html#day=" + TUE && p.actionable === true && p.remind === false, { r, p });
ok("…not the directors, not the engineers", !pushes.some(x => x.u !== OFF), pushes.map(x => x.u));
pushes.length = 0;
r = await labour.sweepLabourReminders(env, 1, at(WED, "09:07"));
ok("…once an hour, not every five minutes", pushes.length === 0, r);
r = await labour.sweepLabourReminders(env, 1, at(WED, "10:01"));
ok("…the next hour it comes again, to the phone only", pushes.length === 1 && pushes[0].u === OFF && pushes[0].remind === true, pushes);
r = await L(OFF, "POST", "/day", { date: TUE, username: SOL, mode: "none", day: {}, absence: { type: "training", hours: 8 } });
ok("a paid reason carries its hours", r.j.ok && r.j.day.absence.paid === true && r.j.day.leaveHours === 8, r.j && r.j.day);
pushes.length = 0;
r = await labour.sweepLabourReminders(env, 1, at(WED, "11:01"));
ok("once the day is in the reminders stop, and the notification is cleared", pushes.length === 0 && resolved.some(x => x.tag === "labour-enter:" + TUE), { pushes, resolved });
r = await labour.sweepLabourReminders(env, 1, at("2027-01-09", "10:01"));
ok("nothing is sent at a weekend", r.skipped === "not due", r);
r = await labour.sweepLabourReminders(env, 1, at(FRI, "10:01"));
ok("…or on a bank holiday", r.skipped === "bank holiday", r);

// ── nobody in the office has the tick → the directors are told instead ──
db.prepare("UPDATE user_permissions SET value=0 WHERE username='Olly Office' AND permission='LabourLog'").run();
setNow(THU, "09:00");
en = (await notes(DIR)).find(x => x.kind === "enter");
ok("with nobody in the office able to enter hours, the director is told so", en && en.nobody === true && en.day === WED && en.count === 2, en);
pushes.length = 0;
r = await labour.sweepLabourReminders(env, 1, at(THU, "09:01"));
ok("…and gets the reminder", pushes.some(x => x.u === DIR && /Nobody in the office/.test(x.body)), pushes);
db.prepare("UPDATE user_permissions SET value=1 WHERE username='Olly Office' AND permission='LabourLog'").run();

// ── the following Monday: approve last week ──
setNow(NEXT, "06:30");
ok("before 7 on Monday the directors aren't asked yet", !(await notes(DIR)).some(x => x.kind === "approve"));
setNow(NEXT, "07:30");
let ap = (await notes(DIR)).find(x => x.kind === "approve");
ok("from Monday morning a director is asked to approve last week — told it isn't ready (Wed + Thu × 2 people; Friday was a bank holiday)", ap && ap.week === WK && ap.ready === false && ap.pending === 4, ap);
ok("…the office isn't asked to approve", !(await notes(OFF)).some(x => x.kind === "approve"));
r = await L(DIR, "GET", "/week?week=" + WK);
ok("the weekly sheet lists the days not accounted for", r.j.account.on === true && r.j.account.missing.length === 4 && r.j.account.missing.every(m => [WED, THU].includes(m.day)), r.j.account);
r = await L(DIR, "POST", "/week/approve", { week: WK, force: true });
ok("the week can't be approved with blank days — even with 'approve anyway'", r.status === 409 && r.j.unaccounted.length === 4, r.j);
// Fill the week: Eve on the project Wed + Thu; Sol on the project Wed, not needed Thu.
await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "confirm", day: day8(proj("08:00", "16:00")) });
await L(OFF, "POST", "/day", { date: THU, username: EVE, mode: "confirm", day: day8(proj("08:00", "16:00")) });
await L(OFF, "POST", "/day", { date: WED, username: SOL, mode: "confirm", day: Object.assign(day8(proj("08:00", "16:00", { legMi: 10 })), { fuel: "allowance", homeLeg: { legMi: 10 } }) });
r = await L(OFF, "POST", "/day", { date: THU, username: SOL, mode: "none", day: {}, absence: { type: "notneeded" } });
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("time off with no paid hours stops the approval — nobody is paid nothing for a holiday", r.status === 409 && r.j.payStops.length === 1 && /Eve Engineer ×2/.test(r.j.payStops[0]), r.j);
ap = (await notes(DIR)).find(x => x.kind === "approve");
ok("…and the director isn't told that week is ready", ap && ap.ready === false && ap.pending === 2, ap);
for (const d of [TUE, FRI]) await L(OFF, "POST", "/leave", { date: d, username: EVE, hours: 8 });
ap = (await notes(DIR)).find(x => x.kind === "approve");
ok("once every day is accounted for, the director is told it is ready", ap && ap.ready === true && ap.pending === 0, ap);
pushes.length = 0;
r = await labour.sweepLabourReminders(env, 1, at(NEXT, "07:31"));
p = pushes.find(x => x.u === DIR);
ok("the directors get the 'ready to approve' notification", (r.sent || []).includes("approve") && p && /ready to approve/.test(p.title) && p.url === "/labour-log.html#week=" + WK && p.remind === false, { r, p });
pushes.length = 0;
await labour.sweepLabourReminders(env, 1, at(NEXT, "08:01"));
ok("…repeated every two hours, not every hour", !pushes.some(x => /approve/.test(x.title)), pushes);
await labour.sweepLabourReminders(env, 1, at(NEXT, "09:01"));
ok("…then again, to the phone only", pushes.some(x => x.u === DIR && /ready to approve/.test(x.title) && x.remind === true), pushes);

// ── the sheet: named absences ──
r = await L(DIR, "GET", "/week?week=" + WK);
let sol = r.j.live.sheet.find(x => x.username === SOL), eve = r.j.live.sheet.find(x => x.username === EVE);
ok("the sheet shows Sol's absences by name, and his paid college day (8h × £25)", sol && sol.absDays === 3 && sol.absences["Unpaid leave"] === 1 && sol.absences["College / training"] === 1 && sol.absences["Not needed that day"] === 1 && sol.leaveHours === 8 && sol.leavePay === 200, sol);
ok("…Eve: three days worked, her holiday, and the bank holiday", eve && eve.worked === 3 && eve.leaveDays === 2, eve);
r = await L(SOL, "GET", "/my?week=" + WK);
const dOf = (rr, date) => (rr.j.days || []).find(x => x.date === date);
ok("Sol sees the reason on his own hours — unpaid day, and the paid college day with its hours", dOf(r, MON).state === "none" && dOf(r, MON).absence === "Unpaid leave" && dOf(r, TUE).state === "leave" && dOf(r, TUE).leave.type === "College / training" && dOf(r, TUE).leave.hours === 8, [dOf(r, MON), dOf(r, TUE)]);

// ── auto-invoice ──
r = await T(EVE, "POST", "/auto-invoice", { on: true });
ok("an employee can't switch auto-invoice on", r.status === 403);
r = await T(SOL, "POST", "/auto-invoice", { on: true });
ok("a self-employed person switches auto-invoice on for themselves", r.j.ok && r.j.autoInvoice === true, r.j);
r = await T(SOL, "GET", "/me");
ok("…and it shows as on", r.j.autoInvoice === true, r.j && r.j.autoInvoice);
r = await L(DIR, "GET", "/week?week=" + WK);
ok("the weekly sheet shows the director who is on auto-invoice", r.j.invoices.some(x => x.username === SOL && x.auto === true && x.number === null), r.j.invoices);

// ── approve ──
pushes.length = 0; resolved.length = 0;
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("the director approves the week", r.j.ok && r.j.status === "approved", r.j);
// Sol: Wed 07:30–16:30 = 9h → 8h @ £25 + (no overtime set) 1h @ £25 = £225; college 8h = £200; 20 miles @ 45p = £9 → £434.
const inv = db.prepare("SELECT * FROM eng_invoices WHERE username='Sol Selfemp' AND week=?").get(WK);
ok("…Sol's invoice is made by itself from the approved figures: £225 worked + £200 college + £9 mileage", r.j.autoInvoices.length === 1 && r.j.autoInvoices[0].number === inv.number && inv.labour === 425 && inv.mileage === 9 && inv.total === 434, { a: r.j.autoInvoices, inv });
ok("…with its PDF stored", !!files.get(inv.r2_key));
p = pushes.find(x => x.u === SOL);
ok("…and he is told his hours are locked in and the invoice has gone", p && /locked in/.test(p.title) && new RegExp("Invoice " + inv.number + " has been sent").test(p.body), p);
p = pushes.find(x => x.u === EVE);
ok("the employee is told her hours are locked in (3 days, 07:30–16:30 door to door = 27h)", p && /locked in/.test(p.title) && /27h 00m/.test(p.body) && !/invoice/i.test(p.body), p);
ok("the ad-hoc person, with nothing on the sheet, is told nothing", !pushes.some(x => x.u === ABE));
ok("the directors' reminder is cleared", resolved.some(x => x.tag === "labour-approve:" + WK), resolved);
ok("…and they are no longer asked", !(await notes(DIR)).some(x => x.kind === "approve"));
r = await T(SOL, "GET", "/outstanding");
ok("with the invoice already made, Sol is not chased for one", r.j.due === false, r.j);

// ── "your hours are locked in" in the app ──
ns = await notes(EVE);
let lk = ns.find(x => x.kind === "locked");
ok("the engineer is shown her locked-in hours when she next opens the app — no money for an employee", lk && lk.week === WK && lk.paidMins === 1620 && lk.days === 3 && lk.approvedBy === "Dee Director" && lk.total === undefined && lk.updated === false, ns);
const seen = (who, id) => { const row = db.prepare("SELECT profile FROM users WHERE username=?").get(who); const pr = JSON.parse(row.profile); pr.prefs = Object.assign({}, pr.prefs, { labourLockSeen: id }); db.prepare("UPDATE users SET profile=? WHERE username=?").run(JSON.stringify(pr), who); };
seen(EVE, lk.id);
ok("…once she has seen it, it doesn't come back", !(await notes(EVE)).some(x => x.kind === "locked"));
lk = (await notes(SOL)).find(x => x.kind === "locked");
ok("the self-employed person sees his total and that the invoice has gone", lk && lk.total === 434 && lk.invoice && lk.invoice.number === inv.number && lk.canInvoice === false, lk);
seen(SOL, lk.id);

// ── a director changes a day afterwards and re-approves ──
r = await L(DIR, "POST", "/day", { date: THU, username: EVE, mode: "confirm", day: Object.assign(day8(proj("08:00", "17:00")), { gotHome: "17:30" }) });
pushes.length = 0;
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("after a re-approve only the person whose hours changed is told", r.j.ok && pushes.some(x => x.u === EVE && /updated/.test(x.title)) && !pushes.some(x => x.u === SOL), pushes.map(x => [x.u, x.title]));
lk = (await notes(EVE)).find(x => x.kind === "locked");
ok("…and she is shown the new figure in the app", lk && lk.updated === true && lk.paidMins === 1680, lk);
ok("…Sol's invoice is untouched — no second one", r.j.autoInvoices.length === 0 && r.j.staleInvoices.length === 0 && db.prepare("SELECT COUNT(*) AS n FROM eng_invoices WHERE username='Sol Selfemp'").get().n === 1, r.j);
r = await L(DIR, "POST", "/day", { date: WED, username: SOL, mode: "confirm", day: Object.assign(day8(proj("08:00", "17:00", { legMi: 10 })), { fuel: "allowance", homeLeg: { legMi: 10 }, gotHome: "17:30" }) });
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("if an invoiced person's figures change, the director is told the invoice no longer matches (it is never replaced by itself)", r.j.staleInvoices.length === 1 && r.j.staleInvoices[0].number === inv.number && r.j.autoInvoices.length === 0, r.j);
r = await L(DIR, "GET", "/week?week=" + WK);
ok("…and the sheet keeps saying so", r.j.invoices.some(x => x.username === SOL && x.number === inv.number && x.stale === true), r.j.invoices);

// ── the week's spend, by project / job, with who ──
r = await L(DIR, "GET", `/jobcosts?from=${WK}&to=2027-01-10&detail=1`);
const hb = (r.j.rows || []).find(x => x.code === "P0900"), bw = (r.j.rows || []).find(x => x.code === "0217");
// Harbour: Eve Wed 9h + Thu 10h @ £20 = £380; Sol Wed 10h @ £25 = £250. Bearwood: Eve Mon 9h @ £20 = £180.
ok("the week's labour is split by project and job", hb && hb.type === "project" && Math.round(hb.wagesSite + hb.wagesDrive) === 630 && bw && Math.round(bw.wagesSite + bw.wagesDrive) === 180, { hb: hb && [hb.wagesSite, hb.wagesDrive], bw: bw && [bw.wagesSite, bw.wagesDrive] });
ok("…with each person's hours and cost on it", hb && hb.people.length === 2 && hb.people.some(x => x.name === "Eve Engineer" && x.wages === 380 && x.days === 2) && hb.people.some(x => x.name === "Sol Selfemp" && x.wages === 250), hb && hb.people);
ok("…and Sol's fuel (20 miles) on the project", hb && hb.fuel === 9, hb && hb.fuel);
r = await L(OFF, "GET", `/jobcosts?from=${WK}&to=2027-01-10&detail=1`);
ok("the office can't see the spend", r.status === 403);

// ── settings ──
r = await L(OFF, "POST", "/config", { mustAccount: false });
ok("only a director can change the rule", r.status === 403);
r = await L(DIR, "POST", "/config", { absenceTypes: [{ label: "Jury service", paid: true }, { label: "Sick" }, { label: "" }] });
ok("a director can change the list of reasons", r.j.ok && r.j.config.absenceTypes.length === 2 && r.j.config.absenceTypes[0].label === "Jury service" && r.j.config.absenceTypes[0].paid === true && r.j.config.absenceTypes[0].id === "juryservice", r.j.config && r.j.config.absenceTypes);
r = await L(DIR, "POST", "/config", { absenceTypes: [] });
ok("…but not empty it", r.status === 400);
r = await L(DIR, "GET", "/week?week=" + WK);
ok("a reason already used keeps its name after the list changes", r.j.live.sheet.find(x => x.username === SOL).absences["Unpaid leave"] === 1);
r = await L(DIR, "POST", "/config", { alerts: { approved: true, enter: false } });
ok("the reminders can be switched off one by one", r.j.config.alerts.enter === false && r.j.config.alerts.approve === true && r.j.config.alerts.locked === true, r.j.config.alerts);
// A second week, nothing entered, the rule switched off.
r = await L(DIR, "POST", "/config", { mustAccount: false, alerts: { approved: true, enter: true } });
setNow("2027-01-18", "09:00");
r = await L(DIR, "GET", "/week?week=" + NEXT);
ok("with the rule off, blank days are not listed", r.j.account.on === false && r.j.account.missing.length === 0, r.j.account);
ok("…and the office is not chased for people with nothing recorded", !(await notes(OFF)).some(x => x.kind === "enter"), await notes(OFF));
r = await L(DIR, "POST", "/week/approve", { week: NEXT });
ok("…and the week can be approved", r.j.ok === true, r.j);

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
