// Daily Labour REPLACES the engineers' own timesheets (28 Dec 2026).
// From the switch-over week the OFFICE enters every engineer's hours, engineers
// only view them (and can query a day), office staff's clock hours are approved
// with the same sheet, a director approves and it locks, and a self-employed
// invoice is made from the APPROVED hours.
//
// Drives the REAL labour, timesheets and office handlers against one real SQLite
// (node:sqlite) behind a D1-shaped shim.
// Run:  node --no-warnings worker/tools/test-labour-switch.mjs
// NB: every name and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";
import * as ts from "../src/routes/timesheets.js";
import * as office from "../src/routes/office.js";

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

// ── before the switch: the engineer's own timesheet works as it always has ──
let r = await T(EVE, "GET", "/my?week=" + WK);
ok("no switch date set → the engineer's timesheet is their own", r.j.ok && r.j.officeEntered === false && r.j.officeEntryFrom === "", r.j && { oe: r.j.officeEntered, from: r.j.officeEntryFrom });
r = await T(EVE, "GET", "/outstanding");
ok("…and she is chased for last week's timesheet", r.j.ok && r.j.mode === "timesheet" && r.j.due === true, r.j);

// ── the switch date ──
r = await L(OFF, "POST", "/config", { officeEntryFrom: WK });
ok("only a director can set the switch-over date", r.status === 403);
r = await L(DIR, "POST", "/config", { officeEntryFrom: add(WK, 2) });   // a Wednesday
ok("a director sets it — it always lands on that week's Monday", r.j.ok && r.j.config.officeEntryFrom === WK, r.j && r.j.config && r.j.config.officeEntryFrom);

// (The "every working day accounted for" rule has its own test — test-labour-notify.mjs.)
await L(DIR, "POST", "/config", { mustAccount: false });

r = await T(EVE, "GET", "/my?week=" + PRE);
ok("a week BEFORE the switch is still the engineer's own…", r.j.ok && r.j.officeEntered === false && r.j.officeEntryFrom === WK, r.j && { oe: r.j.officeEntered, from: r.j.officeEntryFrom });
r = await T(EVE, "POST", "/my", { week: PRE, days: { [PRE]: { start: "08:00", finish: "16:00", jobs: "Bearwood Store" } } });
ok("…and still saves", r.status === 200 && r.j.ok === true, { s: r.status, j: r.j && r.j.error });

r = await T(EVE, "GET", "/my?week=" + WK);
ok("from the switch-over week the timesheet says: entered by the office", r.j.ok && r.j.officeEntered === true && r.j.locked === true);
r = await T(EVE, "POST", "/my", { week: WK, days: { [MON]: { start: "06:00", finish: "20:00" } } });
ok("…the engineer can no longer save hours for it", r.status === 409 && r.j.officeEntered === true, { s: r.status, j: r.j });
r = await T(EVE, "POST", "/confirm-day", { date: MON, start: "06:00", finish: "20:00" });
ok("…nor through the end-of-day sheet", r.status === 409 && r.j.officeEntered === true, { s: r.status });
r = await T(EVE, "GET", "/day?date=" + MON);
ok("…and the end-of-day sheet is told there is nothing to ask", r.j.ok && r.j.officeEntered === true && r.j.officeEntryFrom === WK && !!r.j.confirmed);
r = await T(EVE, "GET", "/outstanding");
ok("…and she is no longer chased for a timesheet", r.j.ok && r.j.due === false, r.j);
r = await T(TIA, "GET", "/admin/overview?week=" + WK);
ok("the office's Engineer Timesheets page is told the week is entered in Daily Labour", r.j.ok && r.j.officeEntered === true && r.j.officeEntryFrom === WK, r.j && { oe: r.j.officeEntered });
r = await T(TIA, "POST", "/admin/save", { username: EVE, week: WK, days: { [MON]: { start: "06:00", finish: "20:00" } } });
ok("…and the office can't type an engineer timesheet for that week either (one sign-off, in Daily Labour)", r.status === 409 && r.j.officeEntered === true, { s: r.status, j: r.j });
r = await T(TIA, "POST", "/admin/approve", { username: EVE, week: WK });
ok("…or approve one", r.status === 409 && r.j.officeEntered === true, { s: r.status });
r = await T(TIA, "POST", "/admin/reopen", { username: EVE, week: WK });
ok("…or re-open one", r.status === 409 && r.j.officeEntered === true, { s: r.status });
r = await T(TIA, "POST", "/admin/save", { username: EVE, week: PRE, days: { [PRE]: { start: "08:00", finish: "16:00" } } });
ok("…an earlier week is still edited the old way", r.status === 200 && r.j.ok === true, { s: r.status, j: r.j });

// ── the office enters the hours ──
const eveDay = { stops: [stop("08:00", "16:30")], leftHome: "07:15", gotHome: "17:15", fuel: "company" };
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: eveDay });
ok("the office enters and confirms Eve's Monday", r.j.ok && r.j.status === "ok", r.j);
// Sol: a long Monday (overtime) in his own vehicle, 40 miles; and a normal Tuesday.
r = await L(OFF, "POST", "/day", { date: MON, username: SOL, mode: "confirm", day: { stops: [stop("07:30", "17:30", { legMi: 20 })], leftHome: "07:00", gotHome: "18:00", homeLeg: { legMi: 20 }, fuel: "allowance" } });
ok("…and Sol's Monday (own vehicle, 40 miles)", r.j.ok && r.j.status === "ok", r.j);
r = await L(OFF, "POST", "/day", { date: TUE, username: SOL, mode: "confirm", day: { stops: [stop("08:00", "15:30")], leftHome: "07:30", gotHome: "16:00", fuel: "allowance" } });
ok("…and Sol's Tuesday", r.j.ok && r.j.status === "ok", r.j);

// ── what the engineer sees ──
r = await L(EVE, "GET", "/my?week=" + WK);
let d = dayOf(r, MON);
ok("an engineer with no Labour Log tick can open their own week", r.status === 200 && r.j.ok && r.j.officeEntered === true && r.j.username === EVE, { s: r.status });
ok("…the day the office entered: times, the site and the paid hours (07:15–17:15 = 10h)", d && d.state === "entered" && d.leftHome === "07:15" && d.gotHome === "17:15" && d.paidMins === 600 && d.stops.length === 1 && d.stops[0].name === "Bearwood Store" && d.stops[0].arrive === "08:00", d);
ok("…a day not entered yet says so", dayOf(r, TUE).state === "notyet", dayOf(r, TUE));
ok("…week totals in hours", r.j.totals.worked === 1 && r.j.totals.paidMins === 600, r.j.totals);
ok("…no money, and it can be queried while the week is open", r.j.money === null && d.pay === undefined && r.j.canQuery === true && r.j.locked === false);
r = await L(EVE, "GET", "/my?week=" + WK + "&user=" + encodeURIComponent(SOL));
ok("an engineer asking for someone else's week gets their own", r.j.username === EVE && r.j.viewingUser === null, r.j && r.j.username);
r = await L(TIA, "GET", "/my?week=" + WK + "&user=" + encodeURIComponent(SOL));
ok("a timesheet admin can view an engineer's week (read-only)", r.j.ok && r.j.username === SOL && r.j.viewingUser === SOL && r.j.canQuery === false, r.j && { u: r.j.username, q: r.j.canQuery });
r = await L(EVE, "GET", "/day?date=" + MON);
ok("…but the day-entry screens stay shut to an engineer", r.status === 403);
r = await L(SOL, "GET", "/my?week=" + WK);
d = dayOf(r, MON);
ok("a self-employed person sees hours and overtime, but no pay until it is approved", d.paidMins === 660 && d.otMins === 180 && d.miles === 40 && d.pay === undefined && r.j.money === null && r.j.selfEmployed === true, { d, m: r.j.money });

// ── queries ──
pushes.length = 0;
r = await L(EVE, "POST", "/my/query", { date: MON, text: "I left home at 6:45, not 7:15 — I went to the yard first." });
ok("an engineer can query a day", r.j.ok && r.j.query.status === "open", r.j);
ok("…it goes to the people who enter the hours and the directors — not back to her", pushes.some(p => p.u === OFF && /Eve Engineer/.test(p.body)) && pushes.some(p => p.u === DIR) && !pushes.some(p => p.u === EVE), pushes.map(p => p.u));
r = await L(EVE, "POST", "/my/query", { date: MON, text: "x" });
ok("a query has to say something", r.status === 400);
r = await L(EVE, "POST", "/my/query", { date: FUTURE, text: "Not happened yet" });
ok("a day that hasn't happened can't be queried", r.status === 400, r.j);
r = await L(EVE, "POST", "/my/query", { date: PRE, text: "An older week" });
ok("nor a week from before the office took over", r.status === 400, r.j);
r = await L(OFF, "GET", "/day?date=" + MON);
let card = (r.j.days || []).find(x => x.username === EVE);
ok("the office sees the query on her card", card && card.query && card.query.status === "open" && /yard/.test(card.query.text), card && card.query);
ok("…and a day with an open query is never 'ready'", card && card.ready === false && card.warn.some(w => w.k === "query"), card && card.warn);
r = await L(EVE, "POST", "/my/query", { date: SAT, text: "You've missed my Saturday — I was at Bearwood 8 till 12." });
ok("she can query a day nothing was entered for", r.j.ok === true, r.j);
r = await L(OFF, "GET", "/day?date=" + SAT);
card = (r.j.days || []).find(x => x.username === EVE);
ok("…and gets a card on that day (a Saturday) so it can be answered", card && card.query && /Saturday/.test(card.query.text), (r.j.days || []).map(x => x.username));
r = await L(SOL, "POST", "/my/query", { date: TUE, text: "Should be 16:30 home" });
r = await L(SOL, "POST", "/my/query/withdraw", { date: TUE });
r = await L(SOL, "GET", "/my?week=" + WK);
ok("a query can be withdrawn", dayOf(r, TUE).query === null, dayOf(r, TUE));
r = await L(DIR, "GET", "/week?week=" + WK);
ok("the weekly sheet shows the director the open queries", r.j.queries.length === 2 && r.j.queries.every(q => q.name === "Eve Engineer"), r.j.queries);
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("approving with a query unanswered is refused first — the director is shown them", r.status === 409 && r.j.openQueries.length === 2 && /yard|Saturday/.test(r.j.openQueries[0].text), { s: r.status, j: r.j });
r = await L(DIR, "GET", "/week?week=" + WK);
ok("…and nothing was approved", r.j.status === "open");
// The office corrects Monday and answers; and answers the Saturday one.
pushes.length = 0;
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: Object.assign({}, eveDay, { leftHome: "06:45" }) });
ok("the office corrects the day", r.j.ok && r.j.day.query && r.j.day.query.status === "open", r.j && r.j.day && r.j.day.query);
r = await L(OFF, "POST", "/query/resolve", { id: MON + ":eve engineer", reply: "Changed to 6:45." });
ok("…and answers the query", r.j.ok && r.j.query.status === "resolved", r.j);
ok("…she is told, with the reply", pushes.some(p => p.u === EVE && /Changed to 6:45/.test(p.body) && /engineer-timesheet/.test(p.url)), pushes);
r = await L(OFF, "POST", "/query/resolve", { id: SAT + ":eve engineer", reply: "You weren't booked — speak to the office." });
r = await L(EVE, "GET", "/my?week=" + WK);
d = dayOf(r, MON);
ok("she sees the corrected day and the office's reply", d.leftHome === "06:45" && d.paidMins === 630 && d.query.status === "resolved" && d.query.reply === "Changed to 6:45.", d);
r = await L(OFF, "GET", "/day?date=" + MON);
card = (r.j.days || []).find(x => x.username === EVE);
ok("an answered query no longer flags the card", card && !card.warn.some(w => w.k === "query"), card && card.warn);

// ── self-employed invoice: only from APPROVED hours ──
r = await T(SOL, "GET", "/outstanding");
ok("a self-employed person isn't chased for an invoice before the week is approved", r.j.ok && r.j.mode === "invoice" && r.j.due === false, r.j);
r = await T(SOL, "POST", "/invoice", { week: WK });
ok("…and can't send one yet", r.status === 409 && /approved/.test(r.j.error), r.j);

// ── office hours + approval ──
r = await L(DIR, "GET", "/week?week=" + WK);
let olly = (r.j.office || []).find(o => o.username === OFF);
ok("office staff's clock hours are on the sheet (8h + 7h), with the unconfirmed finish flagged", olly && olly.clocked === 15 * 3600 && olly.awaiting === 1, olly);
ok("…and no open queries are left", r.j.queries.length === 0);
pushes.length = 0;
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("an office finish nobody has confirmed stops the approval", r.status === 409 && /not confirmed \(Olly Office\)/.test(r.j.payStops[0]), r.j);
{ const seg = db.prepare("SELECT id FROM office_shifts WHERE date=? AND username='Olly Office'").get(TUE);
  r = await O(OFF, "POST", "/confirm-finish", { id: seg.id, time: "16:00" }); }
pushes.length = 0;
r = await L(DIR, "POST", "/week/approve", { week: WK });
ok("the director approves the week", r.j.ok && r.j.status === "approved", r.j);
ok("…everyone on the sheet is told their hours are locked in; the self-employed person is asked for the invoice", pushes.some(p => p.u === SOL && /locked in/.test(p.title) && /send your invoice/.test(p.body)) && pushes.some(p => p.u === EVE && /locked in/.test(p.title) && !/invoice/.test(p.body)), pushes.map(p => [p.u, p.title, p.body]));
r = await L(DIR, "GET", "/week?week=" + WK);
ok("…the office hours are frozen with it", r.j.status === "approved" && Array.isArray(r.j.frozen.office) && r.j.frozen.office.find(o => o.username === OFF).clocked === 15 * 3600 && r.j.drift === false, { office: r.j.frozen && r.j.frozen.office, drift: r.j.drift });
r = await L(OFF, "GET", "/week?week=" + WK);
ok("…the office sees the approved sheet", r.j.status === "approved" && !!r.j.frozen);

// ── locked ──
r = await L(EVE, "POST", "/my/query", { date: MON, text: "One more thing about Monday" });
ok("once approved, a day can no longer be queried", r.status === 409, r.j);
r = await L(EVE, "GET", "/my?week=" + WK);
ok("the engineer sees it approved and locked — still no money for an employee", r.j.locked === true && r.j.approvedBy === DIR && r.j.canQuery === false && r.j.money === null, { l: r.j.locked, by: r.j.approvedBy, m: r.j.money });
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: eveDay });
ok("the office can't change an approved day", r.status === 409);
os.run(WED, WED + "T09:00:00Z", WED + "T16:00:00Z", "auto-stop");
const seg = db.prepare("SELECT id FROM office_shifts WHERE date=? AND username='Olly Office'").get(TUE), segW = db.prepare("SELECT id FROM office_shifts WHERE date=? AND username='Olly Office'").get(WED);
r = await O(OFF, "POST", "/confirm-finish", { id: segW.id, time: "18:30" });
ok("office staff can't change their hours in an approved week", r.status === 409 && /approved/.test(r.j.error), r.j);
db.prepare("DELETE FROM office_shifts WHERE id=?").run(segW.id);
r = await O(OFF, "GET", "/config");
ok("…and their clock stops asking them to confirm that finish", r.j.ok && r.j.pendingAutoStop === null, r.j && r.j.pendingAutoStop);
r = await O(OFF, "GET", "/my?week=" + WK);
ok("office staff see their week is approved", r.j.ok && r.j.approval && r.j.approval.by === DIR, r.j && r.j.approval);
r = await O(OFF, "GET", "/my?week=" + PRE);
ok("…and an earlier week is not", r.j.ok && r.j.approval === null);

// ── the invoice ──
r = await L(SOL, "GET", "/my?week=" + WK);
const m = r.j.money;
// Mon: 07:00–18:00 = 11h → 8h @ £25 + 3h @ £37.50 = £312.50. Tue: 07:30–16:00 = 8.5h → 8h @ £25 + ½h @ £37.50 = £218.75.
// Labour £531.25 (of which overtime £131.25). 40 miles @ 45p = £18.
ok("once approved the self-employed person sees what their invoice will come to: £531.25 labour + £18 mileage = £549.25", m && m.total === 549.25, m);
ok("…and nothing else: no rate, no overtime multiplier, no pay for the week or for a day", m && m.rate === undefined && m.otMult === undefined && m.pay === undefined && m.otPay === undefined && m.fuel === undefined
  && dayOf(r, MON).pay === undefined && dayOf(r, MON).fuel === undefined && !/"(rate|pay|otPay|otMult)":/.test(JSON.stringify(r.j)), { m, d: dayOf(r, MON) });
{ const rd = await L(DIR, "GET", "/my?week=" + WK + "&user=" + encodeURIComponent(SOL));
  ok("…the same page opened by a director for that person carries no rate either (rates live in Daily Labour → People)", rd.j.ok && rd.j.money && rd.j.money.total === 549.25 && rd.j.money.rate === undefined, rd.j.money); }
r = await T(SOL, "GET", "/outstanding");
ok("…is now asked for the invoice, with a clear day from the approval before it is late", r.j.due === true && r.j.overdue === false && Date.parse(r.j.dueAt) > Date.now(), r.j);
r = await T(EVE, "POST", "/invoice", { week: WK });
ok("an employee can't raise an invoice", r.status === 403);
r = await T(SOL, "POST", "/invoice", { week: WK });
ok("the invoice is made from the approved hours — to the penny", r.j.ok && r.j.total === 549.25 && r.j.number >= 1, r.j);
const inv = db.prepare("SELECT * FROM eng_invoices WHERE username='Sol Selfemp' AND week=?").get(WK);
ok("…recorded with its labour, mileage and hours", inv && inv.labour === 531.25 && inv.mileage === 18 && inv.total === 549.25 && inv.hours === 19.5 && inv.miles === 40, inv);
const pdf = files.get(inv.r2_key);
ok("…and a PDF is stored", pdf && new TextDecoder("latin1").decode(pdf.slice(0, 5)) === "%PDF-", pdf && pdf.length);
r = await T(SOL, "POST", "/invoice", { week: WK });
ok("…once only", r.status === 409);
r = await T(SOL, "GET", "/outstanding");
ok("…and he isn't chased again", r.j.due === false, r.j);
r = await T(SOL, "GET", "/my?week=" + WK);
ok("his timesheet page shows the invoice", r.j.officeEntered === true && r.j.invoice && r.j.invoice.total === 549.25, r.j && r.j.invoice);

// ── a director's later change shows as "changed since approval" ──
r = await O(DIR, "POST", "/segment", { id: seg.id, editedOut: TUE + "T18:00:00Z", note: "Stayed late" });
ok("a director can still correct office hours…", r.j.ok === true, r.j);
r = await L(DIR, "GET", "/week?week=" + WK);
ok("…and the sheet says it has changed since it was approved", r.j.drift === true);

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
