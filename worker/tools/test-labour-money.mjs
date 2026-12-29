// THE MONEY ADDS UP (29 Dec 2026). Checks that what the office confirms is what gets
// paid, invoiced, costed to jobs and offered to Xero — to the penny — and that a week
// can't be approved while anybody would be paid wrongly.
//
// Drives the REAL labour, timesheets, office and costing handlers against one real
// SQLite. Run:  node --no-warnings worker/tools/test-labour-money.mjs
// NB: every name and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";
import * as ts from "../src/routes/timesheets.js";
import * as office from "../src/routes/office.js";
import * as costing from "../src/routes/costing.js";
import * as xero from "../src/routes/xeropayroll.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
// Dates follow the real clock (the reminder endpoint always looks at LAST week):
// WK = last week's Monday (the first office-entered week), PRE = the week before.
const london = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const add = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = s => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TODAY = london(), WK = add(mondayOf(TODAY), -7), PRE = add(WK, -7);
const MON = WK, TUE = add(WK, 1), WED = add(WK, 2), SAT = add(WK, 5), FUTURE = add(TODAY, 3);

const pushes = [], files = new Map();
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
  CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
  CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
  CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
  CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT, site_number TEXT);
  CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
  CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
  CREATE TABLE audit_log (tenant_id INTEGER, username TEXT, at TEXT);
  CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, tenant_id INTEGER, date TEXT, clock_in TEXT, clock_out TEXT, device_id TEXT, updated_at TEXT,
    edited_in TEXT, edited_out TEXT, edited_by TEXT, edited_at TEXT, edit_note TEXT, voided INTEGER DEFAULT 0);`);
const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,'Active',?,?)");
const person = (first, last, type, emp) => u.run(first + " " + last, first, last, first.toLowerCase() + "@x.test", emp || "Employed", JSON.stringify({ staffType: type }));
person("Dee", "Director", "office"); person("Olly", "Office", "office"); person("Tia", "Tsadmin", "office");
person("Eve", "Engineer", "field"); person("Sol", "Selfemp", "field", "Self Employed");
const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
perm.run("Dee Director", "FullAccess"); perm.run("Olly Office", "LabourLog"); perm.run("Olly Office", "OfficeClock"); perm.run("Tia Tsadmin", "TimesheetAdmin");
perm.run("Eve Engineer", "EngTimesheet"); perm.run("Sol Selfemp", "EngTimesheet");
db.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({
  defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8, remindersOn: true, dueDow: 2, dueTime: "16:00", company: "Test Co Ltd" },
  byUser: { "Eve Engineer": { rate: 20, rateType: "hour", reminder: "timesheet" },
    "Sol Selfemp": { rate: 25, rateType: "hour", overtimeMult: 1.5, overtimeThresholdH: 8, reminder: "invoice", details: ["Sol Selfemp", "1 Made Up Road"] } } }));
db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,'retail','0217','Bearwood Store','BH1 1AA',1)").run();
// Olly's office clock last week: a normal Monday, and a Tuesday she never
// clocked out of — auto-stopped, finish still waiting for her to confirm.
const os = db.prepare("INSERT INTO office_shifts (username,tenant_id,date,clock_in,clock_out,edited_by,voided) VALUES ('Olly Office',1,?,?,?,?,0)");
os.run(MON, MON + "T09:00:00Z", MON + "T17:00:00Z", null);
os.run(TUE, TUE + "T09:00:00Z", TUE + "T16:00:00Z", "auto-stop");

const env = { DB: d1(db), __labourNoMiles: true, JOB_FILES: { async put(k, v) { files.set(k, v); }, async get(k) { return files.has(k) ? { body: files.get(k) } : null; } },
  __labourPush: async (who, p) => { pushes.push({ u: who, ...p }); } };
const ctx = { pending: [], waitUntil(p) { this.pending.push(p); } };   // background work is awaited before each assertion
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
const O = (user, method, path, body) => call(office, user, method, "/office" + path, body);
const DIR = "Dee Director", OFF = "Olly Office", EVE = "Eve Engineer", SOL = "Sol Selfemp", TIA = "Tia Tsadmin";
const stop = (a, l, x = {}) => ({ kind: "site", name: "Bearwood Store", code: "0217", arrive: a, leave: l, ...x });
const dayOf = (r, date) => (r.j.days || []).find(d => d.date === date);


const C = (user, path) => call(costing, user, "GET", "/costing" + path);
const near = (a, b, t = 0.011) => Math.abs((a || 0) - (b || 0)) <= t;
const cfgSet = (k, v) => db.prepare("INSERT INTO app_config VALUES (1,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));
person("Dan", "Dayrate", "field", "Self Employed"); person("Pip", "Pricework", "field", "Self Employed"); person("Mo", "Mate", "field");
cfgSet("engts:cfg:1", { defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8, company: "Test Co Ltd" }, byUser: {
  "Eve Engineer": { rate: 17.35, rateType: "hour", overtimeMult: 1.5, overtimeThresholdH: 10, lunch: true },
  "Sol Selfemp": { rate: 23.75, rateType: "hour", commute: true, lunch: true, mileage: true },
  "Dan Dayrate": { rate: 211, rateType: "day" }, "Pip Pricework": { rate: 19.9, rateType: "hour" }, "Mo Mate": { rate: 9.15, rateType: "hour" } } });
db.prepare("DELETE FROM office_shifts").run();
for (let i = 1; i <= 6; i++) {
  db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,'retail',?,?,?,1)").run("030" + i, "Made Up Store " + i, "BH" + i + " 1AA");
  db.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,status,site_code,created_at,data) VALUES (?,1,?,?,?,?,?,?)").run("job" + i, "9000" + i, "Test", "Complete", "030" + i, PRE + "T09:00:00Z", JSON.stringify({ siteName: "Made Up Store " + i, siteCode: "030" + i }));
}
await T(TIA, "GET", "/me"); await L(DIR, "GET", "/config");   // let the modules create their tables
const DAN = "Dan Dayrate", PIP = "Pip Pricework", MO = "Mo Mate", WEEK = [0, 1, 2, 3, 4].map(i => add(WK, i));
let r = await L(DIR, "POST", "/config", { officeEntryFrom: WK, mustAccount: false });
for (const u of [PIP]) await L(DIR, "POST", "/person", { username: u, priceWork: true });

// ── a week of made-up days, 60 times over: every total must agree ──
let seed = 20261229; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const hmOf = m => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const bad = []; let daysDone = 0;
for (let round = 0; round < 60; round++) {
  db.prepare("DELETE FROM labour_days").run(); db.prepare("DELETE FROM labour_week").run(); db.prepare("DELETE FROM eng_invoices").run();
  for (const u of [EVE, SOL, DAN, PIP, MO]) for (const day of WEEK) {
    if (rnd(6) === 0) continue;
    let t = 300 + rnd(240); const left = t, stops = [], k = 1 + rnd(3), used = new Set();
    for (let i = 0; i < k; i++) {
      let j = 1 + rnd(6); while (used.has(j)) j = 1 + (j % 6); used.add(j);
      t += 5 + rnd(60); const a = t; t += 20 + rnd(200);
      const s = { kind: "site", name: "Made Up Store " + j, code: "030" + j, jobId: rnd(4) ? "job" + j : "", ref: "9000" + j, arrive: hmOf(a), leave: hmOf(t), legMi: rnd(400) / 10, legSrc: "typed" };
      if (u === PIP && rnd(2)) { s.price = true; s.priceAmt = 50 + rnd(40000) / 100; }
      stops.push(s);
    }
    t += 5 + rnd(60);
    const q = await L(DIR, "POST", "/day", { date: day, username: u, mode: "confirm", day: { stops, leftHome: hmOf(left), gotHome: hmOf(t), homeLeg: { legMi: rnd(300) / 10, legSrc: "typed" }, fuel: u === SOL ? "allowance" : "company", noLunch: rnd(5) === 0 } });
    if (!q.j.ok) { bad.push(["confirm", u, day, q.j]); continue; }
    daysDone++;
  }
  const w = await L(DIR, "GET", "/week?week=" + WK), live = w.j.live;
  const ap = await L(DIR, "POST", "/week/approve", { week: WK });
  if (!ap.j.ok) { bad.push(["approve", ap.j]); continue; }
  const fz = JSON.parse(db.prepare("SELECT data FROM labour_week WHERE id=?").get(WK).data);
  for (const p of fz.sheet) {
    const lp = live.sheet.find(x => x.username === p.username);
    if (!near(lp.toPay, p.toPay, 0)) bad.push(["shown ≠ frozen", p.username]);
    // the week is the sum of its days
    const ds = Object.values(p.perDay).reduce((t, x) => t + (x.pay || 0), 0);
    if (!near(ds, p.pay)) bad.push(["days ≠ week", p.username, ds, p.pay]);
    // what the person sees
    const m = (await L(p.username, "GET", "/my?week=" + WK)).j;
    if (m.totals.paidMins !== p.paidMins || m.totals.otMins !== p.otMins) bad.push(["my hours ≠ sheet", p.username, m.totals.paidMins, p.paidMins]);
    if (p.employment === "Self-employed") {
      if (!near(m.money.total, p.toPay)) bad.push(["my money ≠ sheet", p.username]);
      const iv = await T(p.username, "POST", "/invoice", { week: WK }), row = db.prepare("SELECT * FROM eng_invoices WHERE username=? AND week=?").get(p.username, WK);
      if (!iv.j.ok || !near(row.total, p.toPay, 0.001)) bad.push(["invoice ≠ sheet", p.username, row && row.total, p.toPay]);
    }
  }
  // charged to jobs = paid
  const jc = (await L(DIR, "GET", "/jobcosts?from=" + WK + "&to=" + add(WK, 6))).j;
  const wages = jc.totals.wagesSite + jc.totals.wagesDrive, pay = fz.sheet.reduce((t, p) => t + p.pay, 0);
  if (!near(wages, pay, 0.15)) bad.push(["job costs ≠ wages", wages, pay]);
  // …and the older costing page shows the same labour + fuel
  const cs = (await C(DIR, "/summary?from=" + WK + "&to=" + add(WK, 6))).j;
  const lab = cs.sites.reduce((t, s) => t + s.laborCost, 0);
  if (!near(lab, wages + jc.totals.fuel, 0.6)) bad.push(["Job Costing page ≠ Job costs", lab, wages + jc.totals.fuel]);
  // …and so does each job card
  for (let i = 1; i <= 6; i++) {
    const one = jc.rows.find(x => x.jobId === "job" + i), card = (await C(DIR, "/job-full-cost?jobId=job" + i)).j;
    if (!near(card.labour.cost + card.fuel.cost, one ? one.wagesSite + one.wagesDrive + one.fuel : 0, 0.03)) bad.push(["job card ≠ job costs", i, card.labour.cost + card.fuel.cost, one && one.total]);
  }
}
ok(`${daysDone} random days over 60 weeks: sheet = its days = what they see = their invoice = job costs = Job Costing page = job card`, !bad.length && daysDone > 1000, bad.slice(0, 6));

// ── guards ──
const clear = () => { for (const t of ["labour_days", "labour_week", "eng_invoices", "holidays", "office_shifts"]) db.prepare("DELETE FROM " + t).run(); };
const day8 = { stops: [{ kind: "site", name: "Made Up Store 1", code: "0301", jobId: "job1", ref: "90001", arrive: "08:00", leave: "12:00", legMi: 5, legSrc: "typed" }], leftHome: "07:30", gotHome: "12:30", homeLeg: { legMi: 5, legSrc: "typed" }, fuel: "company", noLunch: true };
clear();
const hol = (u, day, type = "Holiday", half = "") => db.prepare("INSERT INTO holidays (id,tenant_id,username,start_date,end_date,type,half,status) VALUES (?,1,?,?,?,?,?,'Approved')").run(u + day, u, day, day, type, half);
hol(EVE, MON, "Holiday", "PM");
await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: day8 });
r = await L(DIR, "GET", "/week?week=" + WK);
let eve = r.j.live.sheet.find(p => p.username === EVE);
ok("half a day worked + half a day's holiday: the holiday half is asked for, not dropped", eve.worked === 1 && eve.leaveDays === 0.5 && eve.leaveMissing === 1 && eve.perDay[MON].halfLeave === "Holiday", eve);
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("…and the week can't be approved until its hours are in", r.status === 409 && /Eve Engineer/.test(r.j.payStops[0]), r.j);
await L(OFF, "POST", "/leave", { date: MON, username: EVE, hours: 4 });
r = await L(DIR, "GET", "/week?week=" + WK); eve = r.j.live.sheet.find(p => p.username === EVE);
ok("…then both halves are paid (5h worked + 4h leave × £17.35)", near(eve.total, 9 * 17.35) && eve.perDay[MON].status === "ok" && eve.perDay[MON].halfHours === 4, eve);
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("…and it approves", r.j.ok === true, r.j);
cfgSet("xero:payroll:1", { enabled: false, people: {}, rates: {} });
r = await call(xero, DIR, "GET", "/xero-payroll/preview?week=" + WK);
const xt = JSON.stringify(r.j);
ok("…and Xero would be given both halves (5h normal, 4h holiday)", /"hours":5[,}]/.test(xt) && /"hours":4[,}]/.test(xt), xt.slice(0, 900));

// a standard paid day off
clear();
db.prepare("INSERT INTO app_config VALUES (1,?,?)").run("holiday:bankholidays:" + WED.slice(0, 4), JSON.stringify([{ date: WED, label: "Test Bank Holiday" }]));
hol(EVE, MON); hol(EVE, TUE, "Unpaid"); hol(EVE, add(WK, 3), "Holiday", "AM"); hol(SOL, MON);
await L(OFF, "POST", "/day", { date: add(WK, 3), username: EVE, mode: "confirm", day: day8 });
r = await L(OFF, "POST", "/config", { leaveDayHours: 8 });
ok("only a director sets what a paid day off is worth", r.status === 403);
await L(DIR, "POST", "/config", { leaveDayHours: 8 });
r = await L(DIR, "GET", "/week?week=" + WK); eve = r.j.live.sheet.find(p => p.username === EVE); let sol = r.j.live.sheet.find(p => p.username === SOL);
ok("holiday 8h + bank holiday 8h + a half day 4h fill themselves in; unpaid leave and self-employed stay at nothing", eve.leaveHours === 20 && eve.leaveMissing === 0 && near(eve.leavePay, 20 * 17.35) && eve.perDay[TUE].hours === 0 && eve.perDay[add(WK, 3)].status === "ok" && eve.paidMins === 300 && (!sol || sol.leavePay === 0) && !(r.j.payStops || []).length, { eve, sol, s: r.j.payStops });
let mine = (await L(EVE, "GET", "/my?week=" + WK)).j;
ok("…she sees the same 20 hours", mine.totals.leaveHours === 20, mine.totals);
await L(OFF, "POST", "/leave", { date: MON, username: EVE, hours: 10 });
r = await L(DIR, "GET", "/week?week=" + WK); eve = r.j.live.sheet.find(p => p.username === EVE);
ok("…hours the office types still win", eve.leaveHours === 22, eve.leaveHours);
await L(DIR, "POST", "/config", { leaveDayHours: null });
db.prepare("DELETE FROM app_config WHERE key LIKE 'holiday:%'").run();

// payroll run, then changed
clear(); hol(EVE, MON, "Holiday", "PM");
await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: day8 });
await L(OFF, "POST", "/leave", { date: MON, username: EVE, hours: 4 });
await L(DIR, "POST", "/week/approve", { week: WK });
await L(OFF, "POST", "/payroll/run", { week: WK });
await L(DIR, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: Object.assign({}, day8, { gotHome: "13:30" }) });
await L(DIR, "POST", "/leave", { date: MON, username: EVE, hours: 4 });
r = await L(DIR, "POST", "/week/approve", { week: WK });
let fz = JSON.parse(db.prepare("SELECT data FROM labour_week WHERE id=?").get(WK).data);
ok("re-approving a week whose payroll was already run keeps what was paid, so only the difference is owed", r.j.ok && near(fz.ranBefore.people["eve engineer"].toPay, 9 * 17.35) && near(fz.sheet.find(p => p.username === EVE).toPay, 10 * 17.35), fz.ranBefore);
r = await L(DIR, "POST", "/week/approve", { week: WK });
fz = JSON.parse(db.prepare("SELECT data FROM labour_week WHERE id=?").get(WK).data);
ok("…and still does after another re-approve", near(fz.ranBefore.people["eve engineer"].toPay, 9 * 17.35), fz.ranBefore);

// a week still running
r = await L(DIR, "POST", "/week/approve", { week: TODAY });
ok("a week that hasn't finished can't be approved", r.status === 409 && r.j.notEnded === true, r.j);

// someone who isn't on the everyday list
clear();
await L(OFF, "POST", "/day", { date: TUE, username: DAN, mode: "save", day: day8 });
await L(DIR, "POST", "/config", { mustAccount: true });
db.prepare("UPDATE app_config SET value=json_set(value,'$.pins',json('[]'),'$.pinsSet',json('true')) WHERE key='labour:cfg:1'").run();
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("a started day for somebody NOT on the everyday list stops the approval too", r.status === 409 && r.j.unaccounted.some(x => x.username === DAN), r.j);
await L(DIR, "POST", "/config", { mustAccount: false });

// day rate
clear();
r = await L(OFF, "POST", "/day", { date: MON, username: DAN, mode: "save", day: Object.assign({}, day8, { gotHome: "11:30", stops: [Object.assign({}, day8.stops[0], { leave: "11:00" })] }) });
ok("a short day on a day rate is flagged (4h — the full day would be paid) — with no money shown to the office", r.j.day.warn.some(w => w.k === "dayrate") && r.j.day.ready === false && !/£/.test(JSON.stringify(r.j.day.warn)), r.j.day.warn);

// …and what it bought (directors only)
r = await L(DIR, "GET", "/day?date=" + MON); let dd = r.j.days.find(x => x.username === DAN), dv = dd.computed.dayVal;
ok("a director sees what the day rate came to per hour, and the pro-rata figure", dv && dv.mins > 0 && dv.short && near(dv.hourly, 211 / (dv.mins / 60), 0.01) && near(dv.pro, 211 * dv.mins / 480, 0.01) && dd.computed.pay === 211, dv);
r = await L(OFF, "GET", "/day?date=" + MON);
ok("…the office never does", !/dayVal/.test(JSON.stringify(r.j)));
const short = Object.assign({}, day8, { gotHome: "11:30", stops: [Object.assign({}, day8.stops[0], { leave: "11:00" })] });
await L(OFF, "POST", "/day", { date: MON, username: DAN, mode: "confirm", day: Object.assign({ proRata: true }, short) });
let dan = async () => (await L(DIR, "GET", "/week?week=" + WK)).j.live.sheet.find(p => p.username === DAN);
ok("the office can't switch a day to pro rata", (await dan()).pay === 211);
await L(DIR, "POST", "/day", { date: MON, username: DAN, mode: "save", day: Object.assign({ proRata: true }, short) });
ok("a director can — and the sheet pays the pro-rata figure", near((await dan()).pay, dv.pro) && (await dan()).perDay[MON].dayVal.paidPro);
await L(OFF, "POST", "/day", { date: MON, username: DAN, mode: "save", day: short });
ok("…it survives an office save", near((await dan()).pay, dv.pro));
await L(OFF, "POST", "/day", { date: TUE, username: DAN, mode: "confirm", day: Object.assign({}, day8, { gotHome: "17:00", stops: [Object.assign({}, day8.stops[0], { leave: "16:30" })] }) });
{ const p = await dan(); ok("an 8-hour day is not marked short, and the pro-rata figure never goes over the day rate", !p.perDay[TUE].dayVal.short && p.perDay[TUE].dayVal.pro === 211, p.perDay[TUE].dayVal);
  const jc = (await L(DIR, "GET", `/jobcosts?from=${WK}&to=${add(WK, 6)}`)).j.rows; const w = jc.reduce((t, x) => t + (x.wagesSite || 0) + (x.wagesDrive || 0), 0);
  ok("…and the jobs carry what is actually paid", near(w, p.pay, 0.03), { w, pay: p.pay }); }
r = await L(OFF, "GET", "/week?week=" + WK); ok("the office's weekly sheet carries none of it", !/dayVal|hourly"/.test(JSON.stringify(r.j)));

// a contractor who invoices per job
clear();
db.prepare("UPDATE sla_jobs SET assigned_to=?, status='Scheduled', scheduled_at=? WHERE id='job1'").run(SOL, WED + "T09:00:00Z");
hol(SOL, TUE);
await L(DIR, "POST", "/config", { mustAccount: true });
let miss = async () => ((await L(DIR, "GET", "/week?week=" + WK)).j.account.missing || []).filter(m => m.username === SOL).length;
const before = await miss();
r = await L(OFF, "POST", "/person", { username: SOL, noHours: true }); ok("only a director marks somebody as invoicing per job", r.status === 403);
r = await L(DIR, "POST", "/person", { username: SOL, noHours: true });
ok("somebody who invoices per job is never chased for hours, even when booked on a job", before > 0 && r.j.person.noHours && (await miss()) === 0, { before });
r = await L(DIR, "GET", "/day?date=" + WED);
ok("…isn't on the daily list, or offered on it", !r.j.days.some(x => x.username === SOL) && !r.j.allUsers.some(x => x.username === SOL) && !(r.j.suggestions || []).some(x => x.username === SOL));
r = await L(DIR, "GET", "/week?week=" + WK); ok("…or on the weekly sheet", !r.j.live.sheet.some(x => x.username === SOL));
await L(DIR, "POST", "/person", { username: SOL, noHours: false }); await L(DIR, "POST", "/config", { mustAccount: false });
db.prepare("UPDATE sla_jobs SET assigned_to=NULL, status='Complete', scheduled_at=NULL WHERE id='job1'").run();

// office staff: bank holidays, weekends inside a booking
clear(); db.prepare("DELETE FROM office_shifts").run();
{ const TIAc = TIA; perm.run(TIAc, "OfficeClock");
  const clk = (u2, d, a = "09:00", b = "17:00") => db.prepare("INSERT INTO office_shifts (username,tenant_id,date,clock_in,clock_out,voided) VALUES (?,1,?,?,?,0)").run(u2, d, d + `T${a}:00Z`, d + `T${b}:00Z`);
  for (let w = 1; w <= 5; w++) for (let i = 0; i < 5; i++) { clk(OFF, add(WK, -7 * w + i)); if (i === 1 || i === 4) clk(TIAc, add(WK, -7 * w + i)); }   // Tia: Tuesdays and Fridays only
  db.prepare("INSERT INTO app_config VALUES (1,?,?)").run("holiday:bankholidays:" + MON.slice(0, 4), JSON.stringify([{ date: MON, label: "Test Bank Holiday" }]));
  const row = async n => (await L(DIR, "GET", "/week?week=" + WK)).j.office.find(o => o.username === n);
  ok("office: a bank holiday is a paid 8-hour day", (await row(OFF)).paid === 8 * 3600, await row(OFF));
  ok("…for a part-timer too, whichever days they work", (await row(TIAc)).paid === 8 * 3600, await row(TIAc));
  clk(OFF, MON, "09:00", "12:00"); ok("…somebody who came in for 3h still gets 8, not 11", (await row(OFF)).paid === 8 * 3600);
  ok("…My Hours says the same", (await O(OFF, "GET", "/my?week=" + WK)).j.paidTotal === 8 * 3600);
  db.exec("CREATE TABLE holiday_system_days (tenant_id INTEGER, username TEXT, date TEXT, worked INTEGER, status TEXT)");
  db.prepare("INSERT INTO holiday_system_days VALUES (1,?,?,1,'Credited')").run(OFF, MON);
  ok("…and with the day given back to her as worked, only the 3h", (await row(OFF)).paid === 3 * 3600);
  db.prepare("DELETE FROM app_config WHERE key LIKE 'holiday:%'").run(); db.prepare("DELETE FROM office_shifts").run();
  db.prepare("INSERT INTO holidays (id,tenant_id,username,start_date,end_date,type,half,status) VALUES ('wkend',1,?,?,?,'Holiday','','Approved')").run(OFF, add(WK, 4), add(WK, 7));
  ok("office: a Friday-to-Monday holiday pays the Friday only that week (not the weekend)", (await row(OFF)).paid === 8 * 3600, await row(OFF));
  db.prepare("DELETE FROM holidays WHERE id='wkend'").run(); db.prepare("DELETE FROM user_permissions WHERE username=? AND permission='OfficeClock'").run(TIAc); }

// a mate follows the lead both ways
clear();
await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: day8 });
await L(OFF, "POST", "/day/match", { date: MON, lead: EVE, mate: MO });
const mate = () => db.prepare("SELECT status, data FROM labour_days WHERE username=? AND day=?").get(MO, MON);
await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "reopen", day: day8 });
ok("the lead's day is reopened → the matched mate isn't left signed off on the old times", mate().status === "open", mate());
await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: Object.assign({}, day8, { gotHome: "14:00" }) });
ok("…and is signed off again with the lead, on the new times", mate().status === "matched" && JSON.parse(mate().data).gotHome === "14:00", mate());
await L(OFF, "POST", "/day/remove", { date: MON, username: EVE });
ok("…and goes back to a draft if the lead's day is removed", mate().status === "open", mate());

// rates
r = await T(SOL, "POST", "/me", { rate: 99, rateType: "day", details: ["Sol Selfemp"] });
const sc = JSON.parse(db.prepare("SELECT value FROM app_config WHERE key='engts:cfg:1'").get().value).byUser[SOL];
ok("an engineer can't set their own pay rate", sc.rate === 23.75 && sc.rateType === "hour" && sc.details[0] === "Sol Selfemp", sc);

// engineers are never sent a pay rate, or their hours turned into pounds
r = await T(SOL, "GET", "/me");
ok("a self-employed engineer's own page is not sent their rate, pence a mile or overtime multiplier", r.j.ok && r.j.rate === undefined && r.j.pencePerMile === undefined && r.j.overtimeMult === undefined && r.j.hasRate === true && typeof r.j.overtime === "boolean" && r.j.rateType === "hour" && !/"(rate|pencePerMile|overtimeMult)":/.test(JSON.stringify(r.j)), r.j);
r = await T(EVE, "GET", "/me");
ok("…nor is an employee's", r.j.ok && r.j.rate === undefined && r.j.pencePerMile === undefined && r.j.overtimeMult === undefined && r.j.hasRate === true && typeof r.j.overtime === "boolean", r.j);
const OLD = add(PRE, -7);   // a week from before the office entered the hours — the engineer's own timesheet
r = await T(SOL, "POST", "/my", { week: OLD, days: { [OLD]: { start: "08:00", finish: "16:30", jobs: "Bearwood Store" } } });
const hoursOnlyT = t => t && t.paidMins > 0 && ["labour", "total", "normalPay", "otPay", "otRate", "leavePay", "mileagePay"].every(k => t[k] === undefined);
ok("saving an old-style week answers with hours only — no labour, overtime rate or total", r.j.ok && hoursOnlyT(r.j.totals), r.j.totals);
r = await T(SOL, "GET", "/my?week=" + OLD);
ok("…and so does opening it", r.j.ok && hoursOnlyT(r.j.totals) && !/"(rate|labour|otRate|mileagePay)":/.test(JSON.stringify(r.j)), r.j.totals);
r = await T(SOL, "POST", "/invoice", { week: OLD, rate: 99, rateType: "day" });
const sc2 = JSON.parse(db.prepare("SELECT value FROM app_config WHERE key='engts:cfg:1'").get().value).byUser[SOL];
ok("a pay rate sent along with an invoice is ignored — the invoice is made at the rate a director set", r.j.ok && sc2.rate === 23.75 && sc2.rateType === "hour" && r.j.total !== 99 && r.j.total > 150, { inv: r.j, rate: sc2.rate });

// a failed read never becomes a wrong payslip
clear(); hol(EVE, MON);
await L(OFF, "POST", "/leave", { date: MON, username: EVE, hours: 8 });
const real = env.DB;
env.DB = { batch: real.batch, prepare(sql) { if (/FROM holidays WHERE/.test(sql)) throw new Error("D1 hiccup"); return real.prepare(sql); } };
let threw = false; try { r = await L(DIR, "POST", "/week/approve", { week: WK }); } catch { threw = true; }
env.DB = real;
ok("if the holidays can't be read, the week is NOT approved without them", (threw || !r.j.ok) && !db.prepare("SELECT 1 FROM labour_week WHERE id=?").get(WK), { threw });

// an office timer nobody stopped
clear();
db.prepare("INSERT INTO office_shifts (username,tenant_id,date,clock_in,voided) VALUES (?,1,?,?,0)").run(OFF, MON, MON + "T09:00:00Z");
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("an office clock left running for days is stopped and has to be confirmed — it is not approved as nothing", r.status === 409 && /not confirmed \(Olly Office\)/.test(r.j.payStops[0]), r.j);

// invoices
clear();
db.prepare("INSERT INTO eng_invoices (tenant_id,username,number,week,total,r2_key,at,emailed_at) VALUES (1,?,7,?,100,'x',?,?)").run(SOL, PRE, PRE, PRE);
const inv = db.prepare("SELECT id FROM eng_invoices").get();
r = await T(SOL, "POST", "/invoice/delete", { id: inv.id });
ok("an engineer can't delete an invoice accounts already have (a second one could be paid twice)", r.status === 409, r.j);
r = await T(TIA, "POST", "/invoice/delete", { id: inv.id });
ok("…the office still can", r.j.ok === true, r.j);

// a contractor booked on a job with no PO
{ const pdb = new DatabaseSync(":memory:");
  pdb.exec("CREATE TABLE po_log (po_number INTEGER, supplier TEXT, site TEXT, incident_no TEXT, job_id TEXT, cost_category TEXT, issued_at TEXT, deleted INTEGER)");
  const po = pdb.prepare("INSERT INTO po_log VALUES (?,?,?,?,?,'subcontractor',?,?)");
  cfgSet("sla:subcontractors:1", { solco: { name: "Solco Plumbing", active: true, to: "SOL@x.test" } });
  const book = (id, st, when, eng) => db.prepare("UPDATE sla_jobs SET status=?, scheduled_at=?, assigned_to=?, data=json_set(data,'$.assignedEngineers',json(?)) WHERE id=?").run(st, when ? when + "T09:00:00Z" : null, eng[0], JSON.stringify(eng), id);
  book("job1", "Complete", MON, [SOL]); book("job2", "Scheduled", FUTURE, [SOL, EVE]); book("job3", "Cancelled", MON, [SOL]); book("job4", "Complete", MON, [EVE]); book("job5", "Complete", MON, [SOL]);
  po.run(501, "Solco Plumbing", "Made Up Store 5", "", "job5", MON, 0); po.run(502, "Somebody Else", "Made Up Store 1", "", "job1", MON, 0); po.run(503, "Solco Plumbing", "Made Up Store 2", "", "", MON, 0);
  await L(DIR, "POST", "/person", { username: SOL, noHours: true });
  env.PO_DB = d1(pdb);
  r = await L(DIR, "GET", "/nopo"); const ids = r.j.jobs.map(x => x.jobId).sort().join();
  ok("no PO: lists the contractor's jobs with none — not cancelled ones, others' jobs, or one with their PO; another firm's PO doesn't count", ids === "job1,job2", r.j);
  const j1 = r.j.jobs.find(x => x.jobId === "job1"), j2 = r.j.jobs.find(x => x.jobId === "job2");
  ok("…it goes to the subcontractor with the same email as their login", j1.to === "solco" && j1.email === "SOL@x.test" && j1.who === "Solco Plumbing", j1);
  ok("…done / still to come, and a PO to them at that site not tied to the job is pointed out", j1.done && !j2.done && !j1.near && j2.near && j2.near.po === 503, { j1, j2 });
  r = await L(OFF, "GET", "/nopo"); ok("…directors only", r.status === 403);
  await L(DIR, "POST", "/nopo/dismiss", { jobId: "job1" }); r = await L(DIR, "GET", "/nopo");
  ok("…'no PO needed' takes it off, and it can be put back", r.j.jobs.length === 1 && r.j.dismissed.length === 1 && (await L(DIR, "POST", "/nopo/dismiss", { jobId: "job1", undo: true })).j.ok && (await L(DIR, "GET", "/nopo")).j.jobs.length === 2);
  env.PO_DB = { prepare() { throw new Error("down"); } }; r = await L(DIR, "GET", "/nopo");
  ok("…if the POs can't be read it warns about nothing", r.j.ok && !r.j.jobs.length && r.j.poLinked === false);
  delete env.PO_DB; }

console.log(`\n${n - fail}/${n} passed`); process.exit(fail ? 1 : 0);
