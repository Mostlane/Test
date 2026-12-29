// Office reminders: the weekly van driving scores and the monthly licence checks.
//   node --no-warnings worker/tools/test-office-reminders.mjs
// The real sweep on in-memory SQLite, the clock set by the test. Made-up people only.
import { DatabaseSync } from "node:sqlite";
function shim(sq) {
  const fix = a => a.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v));
  const prep = sql => { const mk = args => ({ bind: (...a) => mk(a),
    first: async () => { const r = sq.prepare(sql).get(...fix(args)); return r === undefined ? null : r; },
    all: async () => ({ results: sq.prepare(sql).all(...fix(args)) }),
    run: async () => { const r = sq.prepare(sql).run(...fix(args)); return { meta: { changes: Number(r.changes) } }; } }); return mk([]); };
  return { prepare: prep, batch: async l => { for (const s of l) await s.run(); return []; } };
}
const sq = new DatabaseSync(":memory:");
sq.exec(`
CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, status TEXT, profile TEXT, vehicle_assigned TEXT);
CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE driver_scores (tenant_id INTEGER, username TEXT, week_start TEXT, week_end TEXT, reg TEXT, score INTEGER, sent_at TEXT);
CREATE TABLE staff_records (tenant_id INTEGER, id TEXT, username TEXT, kind TEXT, issued TEXT, expires TEXT);
INSERT INTO users VALUES (1,'Dan Driver','Dan','Driver','Active','{}','AB12 CDE'),(1,'Dot Driver','Dot','Driver','','{}','FG34 HIJ'),(1,'Les Left','Les','Left','Disabled','{}','KL56 MNO'),(1,'Olive Office','Olive','Office','Active','{}',NULL);
`);
const sent = [];
const env = { DB: shim(sq), __officePush: async (e, t, u, p) => { sent.push({ u, ...p }); } };
const R = await import("../src/routes/officereminders.js");
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log("PASS  " + n); } else { fail++; console.log("FAIL  " + n + (x !== undefined ? "  → " + JSON.stringify(x) : "")); } };
const RealDate = Date; let NOW;
const setNow = iso => { NOW = iso; globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return RealDate.parse(NOW); } }; };
const at = (day, hm) => day + "T" + hm + ":00.000Z";                    // winter dates: London = UTC
const run = async () => { sent.length = 0; return R.sweepOfficeReminders(env, 1); };
const setCfg = c => sq.prepare("INSERT INTO app_config VALUES (1,'office:reminders:1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(c));

// the week a reminder is about
{ const w = R.vanScoreWeek("2027-01-15", 5, 5);
  ok("Friday 15 Jan is about the week of Mon 4 – Sun 10 Jan", w.weekStart === "2027-01-04" && w.weekEnd === "2027-01-10" && w.dueDay === "2027-01-15", w);
  const m = R.vanScoreWeek("2027-01-18", 1, 5);
  ok("the Monday after is still about that same week", m.weekStart === "2027-01-04" && m.dueDay === "2027-01-15", m);
  const t = R.vanScoreWeek("2027-01-21", 4, 5);
  ok("…until the next Friday comes round", t.weekStart === "2027-01-04" && R.vanScoreWeek("2027-01-22", 5, 5).weekStart === "2027-01-11", t); }

setNow(at("2027-01-15", "09:02"));
let r = await run();
ok("nobody named → nothing is sent", r.off === true && sent.length === 0, r);

setCfg({ vanScores: { to: ["Olive Office"] }, licence: { to: ["Olive Office"] } });
sq.prepare("INSERT INTO app_config VALUES (1,'office:reminders:state:1',?)").run(JSON.stringify({ licence: { month: "2027-01", n: 1 } }));   // January's first licence reminder already gone
setNow(at("2027-01-15", "08:40"));
r = await run();
ok("before 9am: not yet", sent.length === 0, sent);
setNow(at("2027-01-15", "09:02"));
r = await run();
{ const v = sent.find(s => /Van driving scores/.test(s.title));
  ok("Friday 9am, no scores sent for last week → the reminder goes", !!v && v.u === "Olive Office" && /4 Jan/.test(v.body) && /10 Jan/.test(v.body) && v.url === "/fleet-report.html", sent); }
r = await run();
ok("…once, not every five minutes", !sent.some(s => /Van driving/.test(s.title)), sent);
setNow(at("2027-01-18", "09:02"));
r = await run();
ok("…and not again on Monday for the same week", !sent.some(s => /Van driving/.test(s.title)), sent);

sq.prepare("INSERT INTO driver_scores VALUES (1,'Dan Driver','2027-01-11','2027-01-17','AB12 CDE',88,?)").run(at("2027-01-21", "10:00"));
setNow(at("2027-01-22", "09:02"));
r = await run();
ok("next Friday: the scores have already gone out → no reminder", r.vanScores === "done" && !sent.some(s => /Van driving/.test(s.title)), { r, sent });

// a due day that is a bank holiday goes on the next working day
sq.prepare("INSERT INTO app_config VALUES (1,'holiday:bankholidays:2027',?)").run(JSON.stringify([{ date: "2027-01-29", name: "Made-up holiday" }]));
setNow(at("2027-01-29", "09:02"));
r = await run();
ok("a bank holiday: nothing that day", r.skipped === "holiday" && sent.length === 0, r);
setNow(at("2027-01-30", "09:02"));
r = await run();
ok("nor at the weekend", r.skipped === "hours" && sent.length === 0, r);
setNow(at("2027-02-01", "09:02"));
r = await run();
{ const v = sent.find(s => /Van driving/.test(s.title));
  ok("Monday after: the held-over reminder goes, for the right week", !!v && /18 Jan/.test(v.body) && /24 Jan/.test(v.body), sent);
  const l = sent.find(s => /licence checks for February/i.test(s.title));
  ok("first working day of the month: the licence reminder, with the count", !!l && /All 2 drivers/.test(l.body) && l.url === "/employees.html#drivers", sent);
  ok("someone who has left is not counted", !!l && !/3/.test(l.body)); }
setNow(at("2027-02-02", "09:02"));
r = await run();
ok("not again the next day", sent.length === 0, sent);

sq.prepare("INSERT INTO staff_records VALUES (1,'r1','Dan Driver','licence_check','2027-02-03','2027-03-03')").run();
setNow(at("2027-02-15", "09:02"));
r = await run();
{ const l = sent.find(s => /still to do/.test(s.title));
  ok("mid-month: one more, only for who is left", !!l && /1 of 2 drivers/.test(l.body), sent); }
setNow(at("2027-02-16", "09:02"));
r = await run();
ok("…and then no more that month", !sent.some(s => /licence/i.test(s.title)), sent);

sq.prepare("INSERT INTO staff_records VALUES (1,'r2','Dan Driver','licence_check','2027-03-01','2027-04-01'),(1,'r3','Dot Driver','licence_check','2027-03-01','2027-04-01')").run();
setNow(at("2027-03-01", "09:02"));
r = await run();
ok("a month where every check is already logged: silence", r.licence === "done" && !sent.some(s => /licence/i.test(s.title)), { r, sent });
setNow(at("2027-03-15", "09:02"));
r = await run();
ok("…including mid-month", !sent.some(s => /licence/i.test(s.title)), sent);

setCfg({ vanScores: { to: [] }, licence: { to: ["Olive Office"] } });
setNow(at("2027-03-05", "09:02"));
r = await run();
ok("van scores can be off while licence checks stay on", r.vanScores === null && sent.length === 0, { r, sent });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
