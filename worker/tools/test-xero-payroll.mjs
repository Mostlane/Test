// Xero payroll feed (28 Dec 2026) — approved hours → Xero Payroll timesheets.
//   · switched OFF by default: approving a week, previewing or pressing Send
//     reaches Xero with nothing at all;
//   · only people a director has linked are sent; self-employed never are;
//   · one timesheet per person per Xero pay week, a line per day per pay item;
//   · re-approved hours replace the timesheet; a paid one is never touched; a
//     timesheet the portal didn't make is never replaced without a say-so;
//   · a Xero pay week that runs across two portal weeks waits for both.
//
// Drives the REAL labour + xero-payroll handlers against one real SQLite
// (node:sqlite) behind a D1-shaped shim, with a stand-in Xero (env.__xeroFetch).
// Run:  node --no-warnings worker/tools/test-xero-payroll.mjs
// NB: every name, id and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";
import * as xp from "../src/routes/xeropayroll.js";
import { xeroReset } from "../src/lib/xero.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
// Two made-up January weeks. Fri 8 is a made-up bank holiday. GMT, so London = UTC.
const WK1 = "2027-01-04", WK2 = "2027-01-11";
const D = (wk, n) => { const x = new Date(wk + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const MON = WK1, TUE = D(WK1, 1), WED = D(WK1, 2), THU = D(WK1, 3), FRI = D(WK1, 4), SUN = D(WK1, 6);

const pushes = [];
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
  CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
  CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
  CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
  CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT, site_number TEXT);
  CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT);
  CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
  CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
  CREATE TABLE audit_log (tenant_id INTEGER, username TEXT, at TEXT);
  CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, tenant_id INTEGER, date TEXT, clock_in TEXT, clock_out TEXT, device_id TEXT, updated_at TEXT,
    edited_in TEXT, edited_out TEXT, edited_by TEXT, edited_at TEXT, edit_note TEXT, voided INTEGER DEFAULT 0);`);
const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,'Active',?,?)");
const person = (first, last, type, emp) => u.run(first + " " + last, first, last, first.toLowerCase() + "@x.test", emp || "Employed", JSON.stringify({ staffType: type }));
person("Dee", "Director", "office"); person("Olly", "Office", "office"); person("Sam", "Saturday", "office");
person("Eve", "Engineer", "field"); person("Sol", "Selfemp", "field", "Self Employed");
const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
perm.run("Dee Director", "FullAccess"); perm.run("Olly Office", "LabourLog"); perm.run("Olly Office", "OfficeClock"); perm.run("Sam Saturday", "OfficeClock");
db.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({
  defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8, company: "Test Co Ltd" },
  byUser: { "Eve Engineer": { rate: 20, rateType: "hour", overtimeMult: 1.5, overtimeThresholdH: 8 }, "Sol Selfemp": { rate: 25, rateType: "hour" } } }));
for (const y of ["2026", "2027"]) db.prepare("INSERT INTO app_config VALUES (1,?,?)").run("holiday:bankholidays:" + y, JSON.stringify(y === "2027" ? [{ date: FRI, label: "Made-up Bank Holiday" }] : []));
db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active) VALUES (1,'retail','0217','Bearwood Store','BH1 1AA',1)").run();
// The office clock: Olly Mon–Thu 09:00–17:00 both weeks; Sam (a Saturday–Friday pay week in Xero) Mon + Tue of each week.
const os = db.prepare("INSERT INTO office_shifts (username,tenant_id,date,clock_in,clock_out,edited_by,voided) VALUES (?,1,?,?,?,NULL,0)");
for (const wk of [WK1, WK2]) {
  for (let i = 0; i < 4; i++) os.run("Olly Office", D(wk, i), D(wk, i) + "T09:00:00Z", D(wk, i) + "T17:00:00Z");
  for (let i = 0; i < 2; i++) os.run("Sam Saturday", D(wk, i), D(wk, i) + "T10:00:00Z", D(wk, i) + "T14:30:00Z");
}

// ── a stand-in Xero ─────────────────────────────────────────────────────────
const E_EVE = "11111111-1111-4111-8111-111111111111", E_OLLY = "22222222-2222-4222-8222-222222222222", E_SAM = "33333333-3333-4333-8333-333333333333", E_GONE = "44444444-4444-4444-8444-444444444444";
const R_ORD = "aaaaaaaa-0000-4000-8000-000000000001", R_OT = "aaaaaaaa-0000-4000-8000-000000000002", R_HOL = "aaaaaaaa-0000-4000-8000-000000000003", R_BANK = "aaaaaaaa-0000-4000-8000-000000000004", R_TRAIN = "aaaaaaaa-0000-4000-8000-000000000005", R_OLD = "aaaaaaaa-0000-4000-8000-000000000009";
const C_MON = "cccccccc-0000-4000-8000-000000000001", C_SAT = "cccccccc-0000-4000-8000-000000000002";
const X = { calls: [], mints: 0, sheets: new Map(), seq: 0, failAuth: "", expireNext: false, busyNext: false, eveRate: 20, refuseCreate: "", token: "" };
const J = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: Object.assign({ "Content-Type": "application/json" }, headers) });
const sheetOut = (t, withLines) => { const o = { timesheetID: t.id, payrollCalendarID: t.cal, employeeID: t.emp, startDate: t.start + "T00:00:00", endDate: t.end + "T00:00:00", status: t.status, totalHours: t.lines.reduce((s, l) => s + l.numberOfUnits, 0) };
  if (withLines) o.timesheetLines = t.lines.map((l, i) => ({ timesheetLineID: t.id + "-" + i, date: l.date + "T00:00:00", earningsRateID: l.earningsRateID, trackingItemID: null, numberOfUnits: l.numberOfUnits })); return o; };
async function fakeXero(url, init = {}) {
  const U = new URL(url), method = (init.method || "GET").toUpperCase(), path = U.pathname;
  X.calls.push(method + " " + path + U.search);
  if (U.hostname === "identity.xero.com") {
    if (X.failAuth) return J({ error: X.failAuth }, 400);
    if (init.headers.Authorization !== "Basic " + btoa("made-up-id:made-up-secret")) return J({ error: "invalid_client" }, 400);
    X.mints++; X.token = "tok-" + X.mints;
    return J({ access_token: X.token, expires_in: 1800, token_type: "Bearer" });
  }
  if (X.expireNext) { X.expireNext = false; return J({ title: "Unauthorized" }, 401); }
  if (init.headers.Authorization !== "Bearer " + X.token) return J({ title: "Unauthorized" }, 401);
  if (X.busyNext) { X.busyNext = false; return J({ title: "Too many requests" }, 429, { "Retry-After": "1" }); }
  if (path === "/connections") return J([{ id: "conn-1", tenantId: "tenant-1", tenantType: "ORGANISATION", tenantName: "Test Co Ltd" }]);
  if (init.headers["Xero-Tenant-Id"] !== "tenant-1") return J({ title: "Forbidden", detail: "No tenant" }, 403);
  const p = path.replace("/payroll.xro/2.0", "");
  if (p === "/Employees") return J({ pagination: { page: 1, pageCount: 1 }, employees: [
    { employeeID: E_EVE, firstName: "Eve", lastName: "Engineer", dateOfBirth: "1990-01-01", nationalInsuranceNumber: "QQ123456C", address: { addressLine1: "1 Secret Street" }, payrollCalendarID: C_MON },
    { employeeID: E_OLLY, firstName: "Olly", lastName: "Office", dateOfBirth: "1991-01-01", nationalInsuranceNumber: "QQ654321C", payrollCalendarID: C_MON },
    { employeeID: E_SAM, firstName: "Sam", lastName: "Saturday", payrollCalendarID: C_SAT },
    { employeeID: E_GONE, firstName: "Gary", lastName: "Gone", payrollCalendarID: C_MON, endDate: "2026-06-30T00:00:00" }] });
  if (p === "/EarningsRates") return J({ pagination: { page: 1, pageCount: 1 }, earningsRates: [
    { earningsRateID: R_ORD, name: "Regular Hours", earningsType: "RegularEarnings", rateType: "RatePerUnit", typeOfUnits: "hours", currentRecord: true },
    { earningsRateID: R_OT, name: "Overtime x1.5", earningsType: "OvertimeEarnings", rateType: "MultipleOfOrdinaryEarningsRate", multipleOfOrdinaryEarningsRate: 1.5, typeOfUnits: "hours", currentRecord: true },
    { earningsRateID: R_HOL, name: "Holiday Pay", earningsType: "RegularEarnings", rateType: "RatePerUnit", typeOfUnits: "hours", currentRecord: true },
    { earningsRateID: R_BANK, name: "Bank Holiday", earningsType: "RegularEarnings", rateType: "RatePerUnit", typeOfUnits: "hours", currentRecord: true },
    { earningsRateID: R_TRAIN, name: "Training", earningsType: "RegularEarnings", rateType: "RatePerUnit", typeOfUnits: "hours", currentRecord: true },
    { earningsRateID: R_OLD, name: "Old rate", earningsType: "RegularEarnings", rateType: "RatePerUnit", typeOfUnits: "hours", currentRecord: false }] });
  if (p === "/PayRunCalendars") return J({ pagination: { page: 1, pageCount: 1 }, payRunCalendars: [
    { payrollCalendarID: C_MON, name: "Weekly", calendarType: "Weekly", periodStartDate: "2026-11-30T00:00:00", paymentDate: "2026-12-11T00:00:00" },   // a Monday
    { payrollCalendarID: C_SAT, name: "Weekly (Sat)", calendarType: "Weekly", periodStartDate: "2026-12-05T00:00:00", paymentDate: "2026-12-18T00:00:00" }] });   // a Saturday
  let m;
  if ((m = p.match(/^\/Employees\/([0-9a-f-]+)\/SalaryAndWages$/)) && method === "GET")
    return J({ salaryAndWages: [{ salaryAndWagesID: "sw", earningsRateID: R_ORD, numberOfUnitsPerWeek: 40, ratePerUnit: m[1] === E_EVE ? X.eveRate : 15, effectiveFrom: "2026-01-01", annualSalary: 0, status: "Active", paymentType: "Hourly" }] });
  if (p === "/Timesheets" && method === "GET") {
    const f = U.searchParams.get("filter") || "", emp = (f.match(/employeeId==([0-9a-f-]+)/) || [])[1], s = U.searchParams.get("startDate"), e = U.searchParams.get("endDate");
    return J({ pagination: { page: 1, pageCount: 1 }, timesheets: [...X.sheets.values()].filter(t => (!emp || t.emp === emp) && (!s || t.start >= s) && (!e || t.end <= e)).map(t => sheetOut(t, false)) });
  }
  if (p === "/Timesheets" && method === "POST") {
    const b = JSON.parse(init.body);
    if (X.refuseCreate) return J({ title: "BadRequest", detail: "Validation error occurred.", invalidFields: [{ name: "StartDate", reason: X.refuseCreate }] }, 400);
    if ([...X.sheets.values()].some(t => t.emp === b.employeeID && t.start === b.startDate)) return J({ title: "BadRequest", invalidFields: [{ name: "StartDate", reason: "A timesheet already exists for this period." }] }, 400);
    const id = "ts-" + (++X.seq);
    X.sheets.set(id, { id, emp: b.employeeID, cal: b.payrollCalendarID, start: b.startDate, end: b.endDate, status: "Draft", lines: b.timesheetLines.map(l => ({ ...l })), idem: init.headers["Idempotency-Key"] });
    return J({ timesheet: sheetOut(X.sheets.get(id), true) });
  }
  if ((m = p.match(/^\/Timesheets\/([^/]+)$/))) {
    const t = X.sheets.get(m[1]); if (!t) return J({ title: "NotFound" }, 404);
    if (method === "GET") return J({ timesheet: sheetOut(t, true) });
    if (method === "DELETE") { if (t.status !== "Draft") return J({ title: "BadRequest", detail: "Only a draft timesheet can be deleted." }, 400); X.sheets.delete(t.id); return J({ timesheet: null }); }
  }
  if ((m = p.match(/^\/Timesheets\/([^/]+)\/(Approve|RevertToDraft)$/)) && method === "POST") {
    const t = X.sheets.get(m[1]); if (!t) return J({ title: "NotFound" }, 404);
    if (t.status === "Completed") return J({ title: "BadRequest", detail: "This timesheet is in a posted pay run." }, 400);
    t.status = m[2] === "Approve" ? "Approved" : "Draft";
    return J({ timesheet: sheetOut(t, true) });
  }
  return J({ title: "NotFound", detail: method + " " + p }, 404);
}

const env = { DB: d1(db), __labourNoMiles: true, __labourNoMemo: true, __xeroNoMemo: true, __labourNow: new Date("2027-01-19T09:00:00Z"),
  __xeroFetch: fakeXero, __labourPush: async (who, p) => { pushes.push({ u: who, ...p }); }, __labourResolve: async () => {} };
const ctx = { pending: [], waitUntil(p) { this.pending.push(p); } };
let fail = 0, n = 0;
function ok(name, cond, detail) { n++; console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail !== undefined && !cond ? "  → " + JSON.stringify(detail) : "")); if (!cond) fail++; }
async function call(mod, user, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await mod.handle(req, env, ctx, url, { tenantId: 1, user: { username: user }, session: {} });
  await Promise.allSettled(ctx.pending.splice(0));
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j, note: decodeURIComponent(res.headers.get("X-Audit-Note") || "") };
}
const L = (user, method, path, body) => call(labour, user, method, "/labour" + path, body);
const XP = (user, method, path, body) => call(xp, user, method, "/xero-payroll" + path, body);
const DIR = "Dee Director", OFF = "Olly Office", EVE = "Eve Engineer", SOL = "Sol Selfemp", SAM = "Sam Saturday";
const stop = (a, l) => ({ kind: "site", name: "Bearwood Store", code: "0217", arrive: a, leave: l });
const dayOf = (left, home) => ({ stops: [stop("08:00", "16:00")], leftHome: left, gotHome: home, fuel: "company", noLunch: true });
const who = (pv, name) => (pv.people || []).find(p => p.username === name);
const line = (P, date, kind) => (P.lines || []).find(l => l.date === date && l.kind === kind);
const xs = emp => [...X.sheets.values()].filter(t => t.emp === emp).sort((a, b) => a.start.localeCompare(b.start));
const units = (t, date, rate) => { const l = t.lines.find(x => x.date === date && x.earningsRateID === rate); return l ? l.numberOfUnits : null; };

// ── set-up: two weeks of approved hours ─────────────────────────────────────
await L(DIR, "POST", "/config", { officeEntryFrom: WK1, mustAccount: false });
db.prepare("INSERT INTO holidays VALUES ('H1',1,'Eve Engineer',?,?,'Holiday','','Approved')").run(TUE, TUE);
async function enterWeek(wk, thuHome) {
  let r = await L(OFF, "POST", "/day", { date: D(wk, 0), username: EVE, mode: "confirm", day: dayOf("07:00", "17:30") });   // 10h 30m door to door → 8h + 2h 30m overtime
  if (!r.j.ok) return r;
  if (wk === WK1) {
    await L(OFF, "POST", "/leave", { date: TUE, username: EVE, hours: 8 });                                                   // booked holiday, 8 paid hours
    await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "none", day: {}, absence: { type: "training", hours: 7.5 } });   // college (a PAID reason)
    await L(OFF, "POST", "/leave", { date: FRI, username: EVE, hours: 8 });                                                   // the bank holiday
  }
  r = await L(OFF, "POST", "/day", { date: D(wk, 3), username: EVE, mode: "confirm", day: dayOf("08:00", thuHome || "15:50") });   // 7h 50m
  await L(OFF, "POST", "/day", { date: D(wk, 0), username: SOL, mode: "confirm", day: dayOf("08:00", "16:00") });
  return r;
}
let r = await enterWeek(WK1);
ok("the office enters week one", r.j && r.j.ok, r.j);
const callsBefore = X.calls.length;
r = await L(DIR, "POST", "/week/approve", { week: WK1 });
ok("a director approves week one", r.j.ok && r.j.status === "approved", r.j);
ok("…and nothing at all reaches Xero — the feed is switched off", X.calls.length === callsBefore && X.sheets.size === 0 && !pushes.some(p => /xero/i.test(p.title || "")), X.calls);

// ── off by default, directors only ──────────────────────────────────────────
r = await XP(OFF, "GET", "/status");
ok("the office can't see or change the Xero feed (directors only)", r.status === 403);
r = await XP(EVE, "POST", "/send", { week: WK1 });
ok("…nor can an engineer", r.status === 403);
r = await XP(DIR, "GET", "/status");
ok("it starts switched off, not connected, with nothing linked", r.j.ok && r.j.config.enabled === false && r.j.config.autoSend === false && r.j.configured === false && r.j.connected === false && r.j.missing.length >= 3, r.j);
ok("…asking only for the three permissions it needs (employees + settings read-only)", r.j.scopes.join(" ") === "payroll.employees.read payroll.settings.read payroll.timesheets", r.j.scopes);
r = await XP(DIR, "GET", "/week?week=" + WK1);
ok("the weekly strip says: off, nothing sent", r.j.enabled === false && r.j.sent === 0 && r.j.configured === false, r.j);

// ── the preview works with NO connection: what WOULD go ─────────────────────
r = await XP(DIR, "GET", "/preview?week=" + WK1);
let pv = r.j, eve = who(pv, EVE), olly = who(pv, OFF);
ok("the preview opens with no Xero connection", pv.ok && pv.weekStatus === "approved" && pv.connected === false && X.calls.length === callsBefore, pv);
ok("Eve and Olly are shown as 'not linked — nothing sent'", eve && olly && eve.periods[0].state === "unlinked" && olly.periods[0].state === "unlinked" && pv.unlinked.length === 3, pv.unlinked);
ok("the self-employed engineer is not on it at all — his invoice is his route", !who(pv, SOL));
let P = eve.periods[0];
ok("Eve's Monday: 8h normal + 2h 30m overtime", line(P, MON, "ordinary") && line(P, MON, "ordinary").hours === 8 && line(P, MON, "overtime") && line(P, MON, "overtime").hours === 2.5, P.lines);
ok("…Tuesday: 8h holiday from the holiday system", line(P, TUE, "holiday") && line(P, TUE, "holiday").hours === 8, P.lines);
ok("…Wednesday: 7h 30m college (a paid reason)", line(P, WED, "abs:training") && line(P, WED, "abs:training").hours === 7.5, P.lines);
ok("…Thursday: 7h 50m, sent as 7.83 hours", line(P, THU, "ordinary") && line(P, THU, "ordinary").hours === 7.83, P.lines);
ok("…Friday: the bank holiday, 8h", line(P, FRI, "bank") && line(P, FRI, "bank").hours === 8 && /Made-up Bank Holiday/.test(line(P, FRI, "bank").label), P.lines);
ok("Olly's office clock: four 8-hour days and the bank holiday", olly.periods[0].lines.filter(l => l.kind === "ordinary" && l.hours === 8).length === 4 && olly.periods[0].lines.length === 5, olly.periods[0].lines);
ok("…the bank holiday is its own paid 8-hour line, on the bank-holiday pay item", olly.periods[0].lines.some(l => l.kind === "bank" && l.hours === 8), olly.periods[0].lines);
r = await XP(DIR, "GET", "/preview?week=" + WK2);
ok("a week that isn't approved has nothing to send", r.j.ok && r.j.weekStatus === "open" && /approved/.test(r.j.reason || "") && r.j.people.length === 0, r.j);
r = await XP(DIR, "GET", "/preview?week=2026-12-07");
ok("…nor has a week from before the office entered the hours", /weren't entered by the office/.test(r.j.reason || ""), r.j);

// ── it can't be sent or switched on in this state ───────────────────────────
r = await XP(DIR, "POST", "/send", { week: WK1 });
ok("Send is refused while it is switched off", r.status === 409 && /switched off/.test(r.j.error) && X.calls.length === callsBefore, r.j);
r = await XP(DIR, "POST", "/config", { enabled: true });
ok("it can't be switched on with no connection, no links and no pay items", r.status === 400 && r.j.missing.length === 3 && (await XP(DIR, "GET", "/status")).j.config.enabled === false, r.j);

// ── connect ─────────────────────────────────────────────────────────────────
env.XERO_CLIENT_ID = "made-up-id"; env.XERO_CLIENT_SECRET = "wrong";
r = await XP(DIR, "GET", "/status");
ok("a wrong secret is reported in words", r.j.configured === true && r.j.connected === false && /client id or secret/.test(r.j.connectionError), r.j);
env.XERO_CLIENT_SECRET = "made-up-secret"; xeroReset();
r = await XP(DIR, "GET", "/setup");
ok("with the right secret it connects and names the organisation", r.j.connected === true && r.j.org === "Test Co Ltd", r.j);
ok("Xero's employee list is cut down to id, name and pay calendar — no dates of birth, addresses or NI numbers", r.j.xero.employees.length === 4 && r.j.xero.employees.every(e => Object.keys(e).sort().join() === "calendarId,id,left,name") && !/QQ123456C|Secret Street|1990-01-01/.test(JSON.stringify(r.j)), r.j.xero.employees);
ok("…and the secret never comes back to the browser", !/made-up-secret|made-up-id|tok-/.test(JSON.stringify(r.j)));
ok("portal people are matched to Xero by name as a suggestion only", r.j.people.find(p => p.username === EVE).suggest === E_EVE && r.j.people.find(p => p.username === EVE).employeeId === "" && !r.j.people.some(p => p.username === SOL), r.j.people);
ok("someone who has left isn't suggested, and retired pay items aren't offered", r.j.xero.employees.find(e => e.id === E_GONE).left === true && !r.j.xero.rates.some(x => x.id === R_OLD));
ok("the paid reasons from Daily Labour are offered as pay kinds", r.j.kinds.some(k => k.key === "abs:training") && !r.j.kinds.some(k => k.key === "abs:unpaid") && r.j.kinds[0].key === "ordinary", r.j.kinds);

// ── link people + pay items ─────────────────────────────────────────────────
r = await XP(DIR, "POST", "/config", { people: { [EVE]: { employeeId: E_EVE }, [OFF]: { employeeId: E_EVE } } });
ok("two people can't share one Xero employee", r.status === 400 && /same Xero employee/.test(r.j.error), r.j);
r = await XP(DIR, "POST", "/config", { people: { [EVE]: { employeeId: "not-an-id" } } });
ok("a made-up id is refused", r.status === 400);
r = await XP(DIR, "POST", "/config", { people: { [EVE]: { employeeId: E_EVE, name: "Eve Engineer" }, [OFF]: { employeeId: E_OLLY }, [SOL]: { employeeId: E_GONE }, "Nobody Here": { employeeId: E_SAM } },
  rates: { ordinary: R_ORD, overtime: R_OT, holiday: "", bank: R_BANK, leave: "", abs: { training: R_TRAIN } } });
ok("links and pay items save; a self-employed person and an unknown name are dropped", r.j.ok && Object.keys(r.j.config.people).sort().join() === "eve engineer,olly office" && r.j.config.rates.ordinary === R_ORD && r.j.config.rates.holiday === "", r.j.config);
ok("…and still nothing has been written to Xero", X.sheets.size === 0 && !X.calls.some(c => /^(POST|DELETE) \/payroll/.test(c)));

r = await XP(DIR, "GET", "/preview?week=" + WK1);
pv = r.j; eve = who(pv, EVE); olly = who(pv, OFF); P = eve.periods[0];
ok("connected preview: Eve's Xero pay week is Monday to Sunday, ready to send", P.state === "new" && P.start === MON && P.end === SUN && eve.employee.name === "Eve Engineer", P);
ok("…each line names its Xero pay item", line(P, MON, "ordinary").item === "Regular Hours" && line(P, MON, "overtime").item === "Overtime x1.5" && line(P, FRI, "bank").item === "Bank Holiday" && line(P, WED, "abs:training").item === "Training", P.lines);
ok("…holiday has no pay item chosen, so it is listed as 'add by hand', not sent", line(P, TUE, "holiday").send === false && /add it to the pay run/.test(line(P, TUE, "holiday").why) && P.byHand === 1 && pv.summary.byHand === 1, line(P, TUE, "holiday"));
ok("…total to send = 8 + 2.5 + 7.5 + 7.83 + 8 = 33.83 hours", P.hours === 33.83, P.hours);
ok("the rates agree, so there is no rate warning", !eve.warnings.some(w => /rate differs/i.test(w)), eve.warnings);
X.eveRate = 21;
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("a different pay rate in Xero is flagged (the portal never sends a rate)", who(r.j, EVE).warnings.some(w => /portal has £20\.00 an hour, Xero has £21\.00/.test(w)), who(r.j, EVE).warnings);
X.eveRate = 20;
ok("the preview only reads — it writes nothing to Xero", X.sheets.size === 0 && !X.calls.some(c => /^(POST|DELETE) \/payroll/.test(c)));
ok("one sign-in covers all of those calls", X.mints === 1, X.mints);

// ── switch on, send ─────────────────────────────────────────────────────────
r = await XP(DIR, "POST", "/send", { week: WK1 });
ok("still refused until the master switch is on", r.status === 409 && X.sheets.size === 0);
r = await XP(DIR, "POST", "/config", { enabled: true });
ok("now it can be switched on", r.j.ok && r.j.config.enabled === true && r.j.config.autoSend === false && /SWITCHED ON/.test(r.note), r.j);
r = await XP(DIR, "POST", "/send", { week: WK1 });
ok("Send: two timesheets go, none fail", r.j.ok && r.j.sent === 2 && r.j.problems === 0 && /sent 2 timesheets/.test(r.note), r.j);
let te = xs(E_EVE)[0], to = xs(E_OLLY)[0];
ok("Eve's timesheet is for her Xero pay week, on her pay calendar, approved", te && te.start === MON && te.end === SUN && te.cal === C_MON && te.status === "Approved", te);
ok("…Monday 8 normal + 2.5 overtime, Thursday 7.83", units(te, MON, R_ORD) === 8 && units(te, MON, R_OT) === 2.5 && units(te, THU, R_ORD) === 7.83, te && te.lines);
ok("…college and the bank holiday on their own pay items; the holiday (no pay item) is not in it", units(te, WED, R_TRAIN) === 7.5 && units(te, FRI, R_BANK) === 8 && !te.lines.some(l => l.date === TUE) && te.lines.length === 5, te && te.lines);
ok("Olly's has four 8-hour lines and the bank holiday", to && to.lines.length === 5 && to.lines.every(l => l.numberOfUnits === 8) && to.lines.filter(l => l.earningsRateID === R_ORD).length === 4 && to.status === "Approved", to);
ok("every create carried its own idempotency key", te.idem && to.idem && te.idem !== to.idem);
ok("the self-employed engineer has no timesheet", X.sheets.size === 2);
r = await XP(DIR, "GET", "/week?week=" + WK1);
ok("the weekly strip now says two sent", r.j.enabled === true && r.j.sent === 2 && r.j.failed === 0 && r.j.linked === 2, r.j);
const posts = () => X.calls.filter(c => c === "POST /payroll.xro/2.0/Timesheets").length;
let p0 = posts();
r = await XP(DIR, "POST", "/send", { week: WK1 });
ok("sending again does nothing — both are already in Xero", r.j.ok && r.j.sent === 0 && posts() === p0 && r.j.results.every(x => x.outcome === "nothing"), r.j);
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("…and the preview says so", who(r.j, EVE).periods[0].state === "same" && who(r.j, EVE).periods[0].xero.ours === true && r.j.summary.send === 0 && r.j.summary.same === 2, who(r.j, EVE).periods[0]);

// ── the hours change after sending ──────────────────────────────────────────
await L(DIR, "POST", "/day", { date: THU, username: EVE, mode: "confirm", day: dayOf("08:00", "16:30") });   // 8h 30m now
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("a director's edit doesn't reach Xero until the week is approved again (the source is the frozen sheet)", who(r.j, EVE).periods[0].state === "same");
r = await L(DIR, "POST", "/week/approve", { week: WK1 });
ok("re-approving with automatic sending off sends nothing by itself", r.j.ok && posts() === p0);
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("the preview now shows Eve's timesheet as changed", who(r.j, EVE).periods[0].state === "change" && who(r.j, OFF).periods[0].state === "same", who(r.j, EVE).periods[0]);
r = await XP(DIR, "POST", "/send", { week: WK1, usernames: [EVE] });
te = xs(E_EVE)[0];
ok("Send replaces it: one timesheet for Eve, with the new Thursday (8 + 0.5 overtime)", r.j.sent === 1 && xs(E_EVE).length === 1 && units(te, THU, R_ORD) === 8 && units(te, THU, R_OT) === 0.5 && te.status === "Approved", te && te.lines);
ok("…the approved one was re-opened before it was replaced", X.calls.some(c => /RevertToDraft$/.test(c)) && X.calls.some(c => /^DELETE /.test(c)));
ok("…and Olly's was left alone", xs(E_OLLY)[0].id === to.id);

// ── a timesheet already in a posted pay run is never touched ────────────────
te.status = "Completed";
await L(DIR, "POST", "/day", { date: THU, username: EVE, mode: "confirm", day: dayOf("08:00", "16:00") });
await L(DIR, "POST", "/week/approve", { week: WK1 });
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("paid in Xero + the hours changed again → flagged, to be corrected in the next pay run", who(r.j, EVE).periods[0].state === "blocked" && /already paid this week/.test(who(r.j, EVE).periods[0].stateText), who(r.j, EVE).periods[0]);
const before = JSON.stringify(te.lines);
r = await XP(DIR, "POST", "/send", { week: WK1 });
ok("…and Send leaves it exactly as it is", r.j.problems === 1 && r.j.sent === 0 && JSON.stringify(xs(E_EVE)[0].lines) === before && xs(E_EVE)[0].status === "Completed", r.j);

// ── a timesheet the portal didn't make ──────────────────────────────────────
X.sheets.delete(to.id);
X.sheets.set("hand-1", { id: "hand-1", emp: E_OLLY, cal: C_MON, start: MON, end: SUN, status: "Draft", lines: [{ date: MON, earningsRateID: R_ORD, numberOfUnits: 40 }] });
r = await XP(DIR, "GET", "/preview?week=" + WK1);
ok("a timesheet typed into Xero by hand is spotted", who(r.j, OFF).periods[0].state === "foreign" && who(r.j, OFF).periods[0].xero.ours === false && /portal didn't make/.test(who(r.j, OFF).periods[0].stateText), who(r.j, OFF).periods[0]);
r = await XP(DIR, "POST", "/send", { week: WK1, usernames: [OFF] });
ok("…Send won't replace it without being told to", r.j.ask === 1 && r.j.sent === 0 && X.sheets.has("hand-1"), r.j);
r = await XP(DIR, "POST", "/send", { week: WK1, usernames: [OFF], replace: true });
ok("…with a director's say-so it is replaced by the approved hours", r.j.sent === 1 && !X.sheets.has("hand-1") && xs(E_OLLY).length === 1 && xs(E_OLLY)[0].lines.length === 5, r.j);

// ── drafts, Xero refusing, a lapsed sign-in, "too many requests" ────────────
r = await XP(DIR, "POST", "/config", { approve: false });
r = await enterWeek(WK2, "16:00");
await L(DIR, "POST", "/week/approve", { week: WK2 });
X.refuseCreate = "The timesheet period does not match a pay period.";
r = await XP(DIR, "POST", "/send", { week: WK2, usernames: [EVE] });
ok("when Xero refuses a timesheet the reason comes back in Xero's own words", r.j.ok && r.j.problems === 1 && /does not match a pay period/.test(r.j.results[0].text), r.j);
ok("…and the week's strip shows a failure", (await XP(DIR, "GET", "/week?week=" + WK2)).j.failed === 1);
X.refuseCreate = ""; X.expireNext = true;
const m0 = X.mints;
r = await XP(DIR, "POST", "/send", { week: WK2, usernames: [EVE] });
ok("a sign-in that lapsed mid-way is renewed once and the send carries on", r.j.sent === 1 && X.mints === m0 + 1, { r: r.j, mints: X.mints });
ok("with 'send as drafts' the timesheet is left as a draft in Xero", xs(E_EVE)[1] && xs(E_EVE)[1].status === "Draft" && xs(E_EVE)[1].start === WK2 && /draft/.test(r.j.results[0].text), xs(E_EVE)[1]);
ok("…week two has no holiday, so no 'add by hand' line", (await XP(DIR, "GET", "/preview?week=" + WK2)).j.summary.byHand === 0);
X.busyNext = true;
r = await XP(DIR, "GET", "/preview?week=" + WK2);
ok("'too many requests' from Xero is waited out and retried", r.j.ok && r.j.connected === true && who(r.j, EVE).periods[0].state === "same", r.j.connectionError);
r = await XP(DIR, "POST", "/send", { week: WK2, usernames: [EVE] });
ok("a draft the portal sent stays a draft while 'send as drafts' is on", r.j.sent === 0 && xs(E_EVE)[1].status === "Draft", r.j);
ok("the failed attempt was overwritten by the successful one in the log", (await XP(DIR, "GET", "/week?week=" + WK2)).j.failed === 0 && (await XP(DIR, "GET", "/week?week=" + WK2)).j.drafts === 1);

// ── a Xero pay week that doesn't run Monday to Sunday ───────────────────────
r = await XP(DIR, "POST", "/config", { approve: true, people: { [EVE]: { employeeId: E_EVE }, [OFF]: { employeeId: E_OLLY }, [SAM]: { employeeId: E_SAM } } });
r = await XP(DIR, "GET", "/preview?week=" + WK1);
let sam = who(r.j, SAM);
ok("Sam's Xero pay week runs Saturday to Friday, so week one touches two pay weeks", sam.periods.length === 2 && sam.periods[0].start === "2027-01-02" && sam.periods[0].end === "2027-01-08" && sam.periods[1].start === "2027-01-09", sam.periods.map(p => [p.start, p.end, p.state]));
ok("…the first starts before the office began entering hours → done by hand in Xero", sam.periods[0].state === "blocked" && /starts before the office began/.test(sam.periods[0].stateText));
ok("…the second (9–15 Jan) is whole now that week two is approved: Mon 11 + Tue 12, 4.5h each", sam.periods[1].state === "new" && sam.periods[1].lines.length === 2 && sam.periods[1].lines.every(l => l.hours === 4.5) && sam.periods[1].lines[0].date === WK2, sam.periods[1]);
r = await XP(DIR, "GET", "/preview?week=" + WK2);
sam = who(r.j, SAM);
ok("from week two: the pay week 16–22 Jan waits for the week of 18 Jan to be approved", sam.periods.length === 2 && sam.periods[1].start === "2027-01-16" && sam.periods[1].state === "waiting" && /Waiting for the week of Mon 18 Jan/.test(sam.periods[1].stateText), sam.periods.map(p => [p.start, p.state, p.stateText]));
r = await XP(DIR, "POST", "/send", { week: WK2, usernames: [SAM] });
ok("Send sends the whole pay week and holds the one that is waiting", r.j.sent === 1 && r.j.waiting === 1 && xs(E_SAM).length === 1 && xs(E_SAM)[0].start === "2027-01-09" && xs(E_SAM)[0].end === "2027-01-15" && xs(E_SAM)[0].cal === C_SAT, r.j);

// ── automatic sending on approval ───────────────────────────────────────────
X.sheets.delete(xs(E_OLLY).find(t => t.start === WK2)?.id || "none");
r = await XP(DIR, "POST", "/config", { autoSend: true });
ok("automatic sending is its own switch", r.j.config.autoSend === true && r.j.config.enabled === true);
pushes.length = 0; p0 = posts();
r = await L(DIR, "POST", "/week/approve", { week: WK2 });
ok("approving a week now sends it: Olly's week two goes without anyone pressing Send", r.j.ok && posts() === p0 + 1 && xs(E_OLLY).some(t => t.start === WK2 && t.status === "Approved"), { posts: posts() - p0, sheets: xs(E_OLLY).map(t => [t.start, t.status]) });
ok("…and Eve's week two, sent earlier as a draft, is approved in Xero rather than sent twice", xs(E_EVE).filter(t => t.start === WK2).length === 1 && xs(E_EVE).find(t => t.start === WK2).status === "Approved", xs(E_EVE).map(t => [t.start, t.status]));
let note = pushes.find(p => /Xero/.test(p.title));
ok("…and the directors are told what was sent", note && note.u === DIR && /Hours sent to Xero/.test(note.title) && /2 timesheets sent/.test(note.body) && /#week=2027-01-11/.test(note.url), pushes);
ok("…the office and the engineers are not told", !pushes.some(p => /Xero/.test(p.title) && p.u !== DIR));
X.failAuth = "invalid_client"; xeroReset(); pushes.length = 0;
await L(DIR, "POST", "/day", { date: D(WK2, 3), username: EVE, mode: "confirm", day: dayOf("08:00", "15:00") });
r = await L(DIR, "POST", "/week/approve", { week: WK2 });
note = pushes.find(p => /Xero/.test(p.title));
ok("if Xero can't be reached the approval still goes through", r.j.ok && r.j.status === "approved");
ok("…and the directors get a 'needs a look' that says why", note && /needs a look/.test(note.title) && /client id or secret/.test(note.body) && note.actionable === true, pushes);
X.failAuth = ""; xeroReset();

// ── switching off ───────────────────────────────────────────────────────────
r = await XP(DIR, "POST", "/config", { enabled: false });
ok("switching off also switches automatic sending off", r.j.config.enabled === false && r.j.config.autoSend === false && /switched off/.test(r.note), r.j.config);
p0 = posts(); const c0 = X.calls.length;
r = await L(DIR, "POST", "/week/approve", { week: WK2 });
ok("…after that an approval reaches Xero with nothing", r.j.ok && X.calls.length === c0);
r = await XP(DIR, "POST", "/send", { week: WK2 });
ok("…and Send is refused again", r.status === 409 && posts() === p0);
r = await XP(DIR, "POST", "/config", { autoSend: true });
ok("automatic sending can be chosen while off, but nothing happens until the master switch is on", r.j.config.autoSend === true && r.j.config.enabled === false && (await L(DIR, "POST", "/week/approve", { week: WK2 })).j.ok && X.calls.length === c0);
r = await XP(DIR, "GET", "/log");
ok("the history lists what was sent, by whom", r.j.rows.length >= 4 && r.j.rows.some(x => x.username === EVE && x.sent_by === DIR) && r.j.rows.some(x => /on approval/.test(x.sent_by || "")), r.j.rows.map(x => [x.username, x.status, x.sent_by]));

// ── pay-period sums ─────────────────────────────────────────────────────────
const { periodsFor } = xp.__test;
ok("a Monday calendar: one pay week = the portal week", JSON.stringify(periodsFor({ type: "Weekly", start: "2026-11-30" }, WK1)) === JSON.stringify([{ start: MON, end: SUN }]));
ok("a calendar that starts in the future still lines up", JSON.stringify(periodsFor({ type: "Weekly", start: "2027-03-01" }, WK1)) === JSON.stringify([{ start: MON, end: SUN }]));
ok("a fortnightly calendar gives the fortnight", JSON.stringify(periodsFor({ type: "Fortnightly", start: "2026-12-28" }, WK1)) === JSON.stringify([{ start: "2026-12-28", end: "2027-01-10" }]));
ok("a monthly calendar is not supported (says so rather than guessing)", periodsFor({ type: "Monthly", start: "2027-01-01" }, WK1) === null);

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
