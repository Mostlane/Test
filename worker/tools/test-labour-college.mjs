// Daily Labour: "not in for the rest of the week" + college days.
//   node --no-warnings worker/tools/test-labour-college.mjs
// The real labour + sla handlers on an in-memory SQLite. Made-up people only —
// this repository is public. The clock is the test's (env.__labourNow).
import { DatabaseSync } from "node:sqlite";

const sq = new DatabaseSync(":memory:");
function prep(sql) {
  const mk = (args) => ({
    bind: (...a) => mk(a),
    first: async () => { const r = sq.prepare(sql).get(...args.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v))); return r === undefined ? null : r; },
    all: async () => ({ results: sq.prepare(sql).all(...args.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v))) }),
    run: async () => { const r = sq.prepare(sql).run(...args.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v))); return { meta: { changes: Number(r.changes) } }; },
  });
  return mk([]);
}
const DB = { prepare: prep, batch: async (list) => { for (const s of list) await s.run(); return []; }, exec: async (sql) => { sq.exec(sql); } };
sq.exec(`
CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, priority TEXT, status TEXT, assigned_to TEXT, site_code TEXT, raised_at TEXT, target_at TEXT, scheduled_at TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT, data TEXT);
CREATE TABLE job_time_segments (id TEXT PRIMARY KEY, tenant_id INTEGER, username TEXT, job_id TEXT, job_ref TEXT, site TEXT, started_at TEXT, ended_at TEXT, kind TEXT, source TEXT, auto_closed INTEGER, sitelog_visit_id TEXT);
CREATE TABLE sites (tenant_id INTEGER, site_number TEXT, site_name TEXT, client TEXT, postcode TEXT, active INTEGER, data TEXT);
CREATE TABLE projects (id TEXT, tenant_id INTEGER, number TEXT, name TEXT, site_number TEXT, status TEXT, data TEXT);
CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, type TEXT, start_date TEXT, end_date TEXT, days REAL, half TEXT, status TEXT, data TEXT);
CREATE TABLE shifts (tenant_id INTEGER, username TEXT, day TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT);
CREATE TABLE eng_invoices (tenant_id INTEGER, username TEXT, number INTEGER, week TEXT, total REAL, data TEXT, emailed_at TEXT);
`);
const env = { DB, __labourNoMiles: true, __labourNoMemo: true, __labourPush: async () => {}, __labourResolve: async () => {}, __labourMail: async () => {} };

const labour = await import("../src/routes/labour.js");
const sla = await import("../src/routes/sla.js");

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); } };

// ── people (made up) ──
const addUser = (u, f, l, emp, staff) => sq.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,?,?,?)").run(u, f, l, f.toLowerCase() + "@example.test", "Active", emp, JSON.stringify({ staffType: staff }));
addUser("Dee Director", "Dee", "Director", "Employed", "office");
addUser("Olive Office", "Olive", "Office", "Employed", "office");
addUser("Pat Price", "Pat", "Price", "Self Employed", "field");      // works some days — snoozed for the week
addUser("Abe Apprentice", "Abe", "Apprentice", "Employed", "field"); // goes to college
addUser("Lee Lead", "Lee", "Lead", "Employed", "field");
sq.prepare("INSERT INTO user_permissions VALUES (1,'Dee Director','FullAccess',1)").run();
sq.prepare("INSERT INTO user_permissions VALUES (1,'Olive Office','LabourLog',1)").run();

// The clock: Wednesday 6 January 2027, 09:00. The office enters hours from Mon 4 Jan.
const NOW = "2027-01-06T09:00:00.000Z";
env.__labourNow = NOW;
const realNow = Date.now; Date.now = () => Date.parse(NOW);
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return RealDate.parse(NOW); } };

sq.prepare("INSERT INTO app_config VALUES (1,'labour:cfg:1',?)").run(JSON.stringify({
  officeEntryFrom: "2027-01-04", startDate: "2027-01-04", pinsSet: true, pins: ["Pat Price", "Abe Apprentice", "Lee Lead"], mustAccount: true }));
sq.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({ defaults: {}, byUser: { "Abe Apprentice": { rate: 10 }, "Lee Lead": { rate: 20 }, "Pat Price": { rate: 25 } } }));

const sess = u => ({ tenantId: 1, user: { username: u } });
async function call(user, method, path, body) {
  const url = new URL("https://x.test/labour" + path);
  const req = new Request(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await labour.handle(req, env, { waitUntil: p => p }, url, sess(user));
  let j = null; try { j = await res.json(); } catch {}
  return { status: res.status, j };
}
const rowOf = (day, u) => { const r = sq.prepare("SELECT * FROM labour_days WHERE id=?").get(day + ":" + u.toLowerCase()); return r ? Object.assign({}, r, { d: JSON.parse(r.data) }) : null; };
const dayOf = async (user, date, who) => { const r = await call(user, "GET", "/day?date=" + date); return (r.j.days || []).find(d => d.username === who) || null; };

/* ═════════════ 1. "And the rest of this week" ═════════════ */
// Olive, on Wednesday morning, is entering TUESDAY 5 Jan. Pat wasn't needed — nor for the rest of the week.
let r = await call("Olive Office", "POST", "/day", { date: "2027-01-05", username: "Pat Price", mode: "none", absence: { type: "notneeded" }, throughWeek: true, day: {} });
ok("week snooze: the day itself is saved as not in", r.status === 200 && r.j.status === "none", r.j);
ok("…and the rest of the week is entered ahead (Wed, Thu, Fri)", JSON.stringify(r.j.also) === JSON.stringify(["2027-01-06", "2027-01-07", "2027-01-08"]), r.j.also);
ok("the day itself is NOT marked as entered ahead", rowOf("2027-01-05", "Pat Price") && !rowOf("2027-01-05", "Pat Price").d.pre);
{ const w = rowOf("2027-01-07", "Pat Price");
  ok("a later day carries the same reason and the 'for the week' mark", w && w.status === "none" && w.d.absence && w.d.absence.type === "notneeded" && w.d.pre && w.d.pre.kind === "week" && w.d.pre.by === "Olive Office", w && w.d); }
ok("Monday is untouched (only days after the one entered)", !rowOf("2027-01-04", "Pat Price"));
ok("the weekend is never entered", !rowOf("2027-01-09", "Pat Price") && !rowOf("2027-01-10", "Pat Price"));
{ const d = await dayOf("Olive Office", "2027-01-07", "Pat Price");
  ok("Thursday's list shows Pat as not in, marked for the week", d && d.status === "none" && d.pre && d.pre.kind === "week" && d.absence.label === "Not needed that day", d && { s: d.status, pre: d.pre }); }

// A day somebody has already entered is left alone.
await call("Olive Office", "POST", "/day/remove", { date: "2027-01-05", username: "Lee Lead" });
r = await call("Olive Office", "POST", "/day", { date: "2027-01-07", username: "Lee Lead", mode: "save", day: { stops: [{ kind: "site", name: "Yard", arrive: "08:00", leave: "12:00" }], leftHome: "07:30", gotHome: "12:30" } });
r = await call("Olive Office", "POST", "/day", { date: "2027-01-05", username: "Lee Lead", mode: "none", absence: { type: "sick" }, throughWeek: true, day: {} });
ok("a day already entered is not overwritten by the week snooze", JSON.stringify(r.j.also) === JSON.stringify(["2027-01-06", "2027-01-08"]) && rowOf("2027-01-07", "Lee Lead").status === "open", r.j.also);

// Thursday: Pat DID work — a SiteLog-free check using job-app time.
sq.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,priority,status,assigned_to,site_code,scheduled_at,created_at,data) VALUES ('J1',1,'12345/1','Test a board','Priority 3','Complete','Pat Price','0101','2027-01-07T09:00:00.000Z','2027-01-06T10:00:00.000Z',?)")
  .run(JSON.stringify({ id: "J1", helpdeskRef: "12345/1", siteName: "Sample Store", siteCode: "0101", assignedEngineers: ["Pat Price"], status: "Complete", scheduledAt: "2027-01-07T09:00:00.000Z" }));
sq.prepare("INSERT INTO job_time_segments VALUES ('S1',1,'Pat Price','J1','12345/1','Sample Store','2027-01-07T09:05:00.000Z','2027-01-07T12:10:00.000Z','onsite','status',0,NULL)").run();
{ const d = await dayOf("Olive Office", "2027-01-07", "Pat Price");
  ok("time recorded on a snoozed day brings the card back", d && d.status !== "none" && (d.stops || []).length === 1, d && { s: d.status, n: (d.stops || []).length });
  ok("…flagged: marked not in for the week, but time was recorded", d && (d.warn || []).some(w => w.k === "pre" && /for the week/.test(w.msg)) && d.ready === false, d && d.warn);
  ok("…and the card says so (card-only mark)", d && d.preAbsent && d.preAbsent.kind === "week"); }
// (moving the clock on to the next Monday so the week is "gone" for the tally)
const setNow = iso => { env.__labourNow = iso; globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(iso); } static now() { return RealDate.parse(iso); } }; };
setNow("2027-01-11T09:00:00.000Z");
{ const m = await call("Dee Director", "GET", "/month?month=2027-01");
  const thu = m.j.days["2027-01-07"], fri = m.j.days["2027-01-08"];
  ok("the tally counts that Thursday as still to do", thu && thu.outstanding >= 1, thu);
  const wk = await call("Dee Director", "GET", "/week?week=2027-01-04");
  const miss = ((wk.j.account || {}).missing || []).filter(x => x.username === "Pat Price").map(x => x.day + ":" + x.why);
  ok("…named on the week's accounted-for check, with the reason", miss.some(x => /^2027-01-07:marked as not in ahead of time/.test(x)), miss);
  ok("the days Pat really was not in are accounted for", !miss.some(x => /^2027-01-0[68]/.test(x)), miss); }
// The office confirms the worked day → it is theirs; the mark has gone.
r = await call("Olive Office", "POST", "/day", { date: "2027-01-07", username: "Pat Price", mode: "confirm", day: { stops: [{ kind: "site", name: "Sample Store", code: "0101", jobId: "J1", arrive: "09:05", leave: "12:10" }], leftHome: "08:30", gotHome: "12:50" } });
ok("confirming the worked day replaces the entered-ahead row", r.status === 200 && rowOf("2027-01-07", "Pat Price").status === "ok" && !rowOf("2027-01-07", "Pat Price").d.pre, r.j);
ok("a browser can never set the entered-ahead mark itself", (await call("Olive Office", "POST", "/day", { date: "2027-01-04", username: "Pat Price", mode: "none", absence: { type: "notneeded" }, day: { pre: { kind: "week" }, preAbsent: { kind: "week" } } })).status === 200 && !rowOf("2027-01-04", "Pat Price").d.pre && !rowOf("2027-01-04", "Pat Price").d.preAbsent);

// Undo for the rest of the week (only days entered ahead — never one somebody entered).
setNow("2027-01-13T09:00:00.000Z");
r = await call("Olive Office", "POST", "/day", { date: "2027-01-12", username: "Pat Price", mode: "none", absence: { type: "notneeded" }, throughWeek: true, day: {} });
ok("second week: snoozed Tue → Fri", (r.j.also || []).length === 3, r.j.also);
r = await call("Olive Office", "POST", "/day/remove", { date: "2027-01-12", username: "Pat Price", throughWeek: true });
ok("undo to Friday clears the day and the three entered ahead", r.status === 200 && r.j.also === 3 && !rowOf("2027-01-12", "Pat Price") && !rowOf("2027-01-15", "Pat Price"), r.j);
r = await call("Olive Office", "POST", "/day", { date: "2027-01-12", username: "Pat Price", mode: "none", absence: { type: "notneeded" }, throughWeek: true, day: {} });
r = await call("Olive Office", "POST", "/day/remove", { date: "2027-01-13", username: "Pat Price" });
ok("a plain undo clears just that one day", !rowOf("2027-01-13", "Pat Price") && !!rowOf("2027-01-14", "Pat Price"));

// A paid reason carries its hours to each day.
r = await call("Olive Office", "POST", "/day", { date: "2027-01-12", username: "Lee Lead", mode: "none", absence: { type: "training", hours: 7.5 }, throughWeek: true, day: {} });
ok("a paid reason carries its hours onto each day entered ahead", rowOf("2027-01-14", "Lee Lead").d.leaveHours === 7.5 && rowOf("2027-01-14", "Lee Lead").d.absence.paid === true);
// A holiday booked in the holiday system is left alone / wins.
sq.prepare("INSERT INTO holidays (id,tenant_id,username,type,start_date,end_date,days,status) VALUES ('H1',1,'Pat Price','Holiday','2027-01-21','2027-01-21',1,'Approved')").run();
setNow("2027-01-20T09:00:00.000Z");
r = await call("Olive Office", "POST", "/day", { date: "2027-01-19", username: "Pat Price", mode: "none", absence: { type: "notneeded" }, throughWeek: true, day: {} });
ok("a booked holiday is skipped by the week snooze", JSON.stringify(r.j.also) === JSON.stringify(["2027-01-20", "2027-01-22"]), r.j.also);
// An approved week can't be snoozed into by the office.
sq.exec("CREATE TABLE IF NOT EXISTS labour_week (id TEXT, tenant_id INTEGER, status TEXT, data TEXT, approved_by TEXT, approved_at TEXT, run_by TEXT, run_at TEXT, PRIMARY KEY (tenant_id,id))");

/* ═════════════ 2. College days ═════════════ */
setNow("2027-01-27T09:00:00.000Z");   // Wednesday 27 Jan
const COLLEGE = { on: true, hours: 8, start: "08:00", finish: "16:00", place: "Sample Training Centre", postcode: "AB1 2CD", course: "Sample course",
  datesText: "02/02/2027 — Review day\n26/01/2027\n09/02/2027\n2027-02-23\n" };
r = await call("Olive Office", "POST", "/person", { username: "Abe Apprentice", college: COLLEGE });
ok("college days: only a director can set them up", r.status === 403, r.status);
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: Object.assign({}, COLLEGE, { datesText: "31/02/2027\nnot a date" }) });
ok("a date that can't be read is refused, and named", r.status === 400 && /31\/02\/2027/.test(r.j.error), r.j);
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: COLLEGE });
ok("saved: four dates, in date order, with the note kept", r.status === 200 && r.j.person.college.total === 4 && r.j.person.college.dates[0].d === "2027-01-26" && r.j.person.college.dates[1].note === "Review day", r.j.person && r.j.person.college);
ok("…all four set up straight away", r.j.person.college.setUp === 4 && r.j.person.college.waiting === 0, r.j.person.college);
{ const row = rowOf("2027-02-02", "Abe Apprentice");
  ok("each college day is entered as College / training with the paid hours", row && row.status === "none" && row.d.absence.type === "training" && row.d.absence.paid === true && row.d.leaveHours === 8 && row.d.pre.kind === "college", row && row.d);
  ok("…with the place and the note on it", /Sample Training Centre/.test(row.d.absence.note) && /Review day/.test(row.d.absence.note), row.d.absence.note); }
ok("a college day already gone, in an open week, is entered too", !!rowOf("2027-01-26", "Abe Apprentice"));
{ const j = await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-02-02"));
  ok("a job is on the scheduler for the day", j && j.college === true && j.assignedEngineers[0] === "Abe Apprentice" && j.status === "Scheduled" && /College/.test(j.helpdeskRef), j && { ref: j.helpdeskRef, st: j.status });
  ok("…at the college times (London)", j.scheduledAt === "2027-02-02T08:00:00.000Z" && j.scheduledEnd === "2027-02-02T16:00:00.000Z", j && [j.scheduledAt, j.scheduledEnd]);
  ok("…with no priority and no SLA clock", j.priority === "" && j.targetAt === null);
  ok("…nothing to fill in (all four requirements off)", j.requiresRA === false && j.requiresSignature === false && j.requiresPhoto === false && j.requiresNote === false);
  ok("…hidden from Abe until 5pm on the Sunday before", j.release && j.release.mode === "at" && j.release.at === "2027-01-31T17:00:00.000Z", j.release);
  ok("…the review-day note is in the description", /Review day/.test(j.description) && /Sample Training Centre/.test(j.description), j.description);
  ok("no job is made for a day already gone", !(await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-01-26")))); }
ok("summer time: 08:00 London is 07:00 UTC, and the Sunday reveal is 16:00 UTC", sla.collegeReleaseAt("2027-06-08") === "2027-06-06T16:00:00.000Z");
ok("a Monday college day is revealed the evening before; a Sunday one a week before", sla.collegeReleaseAt("2027-02-01") === "2027-01-31T17:00:00.000Z" && sla.collegeReleaseAt("2027-02-07") === "2027-01-31T17:00:00.000Z");

// What Abe and the office each see.
async function slaCall(user, path) {
  const url = new URL("https://x.test/sla" + path);
  const res = await sla.handle(new Request(url, { method: "GET" }), env, { waitUntil: p => p }, url, sess(user));
  let j = null; try { j = await res.json(); } catch {}
  return { status: res.status, j };
}
let canSla = true;
try {
  const mine = await slaCall("Abe Apprentice", "/jobs/for-engineer?engineer=" + encodeURIComponent("Abe Apprentice"));
  const list = Array.isArray(mine.j) ? mine.j : (mine.j && mine.j.jobs) || [];
  ok("Abe's own job list does not show the college day yet (Wed 27 Jan)", mine.status === 200 && !list.some(j => j.college), { st: mine.status, n: list.length });
  setNow("2027-01-31T17:05:00.000Z");
  const mine2 = await slaCall("Abe Apprentice", "/jobs/for-engineer?engineer=" + encodeURIComponent("Abe Apprentice"));
  const list2 = Array.isArray(mine2.j) ? mine2.j : (mine2.j && mine2.j.jobs) || [];
  ok("…from Sunday 5pm it does (that week's day only)", list2.filter(j => j.college).length === 1 && list2.find(j => j.college).id === sla.collegeJobId("Abe Apprentice", "2027-02-02"), list2.filter(j => j.college).map(j => j.id));
  setNow("2027-01-27T09:00:00.000Z");
  const board = await slaCall("Dee Director", "/jobs?board=1");
  ok("the job board never lists college days", board.status === 200 && Array.isArray(board.j) && !board.j.some(j => j.college), board.status);
  const sched = await slaCall("Dee Director", "/jobs?college=1");
  ok("the scheduler always does — every day still to come, marked hidden from Abe", sched.j.filter(j => j.college).length === 3 && sched.j.filter(j => j.college).every(j => j.releaseView && j.releaseView.hidden === true), sched.j.filter(j => j.college).map(j => j.releaseView));
  const na = await slaCall("Dee Director", "/not-attended?days=60");
  ok("a college day is never a 'job not attended'", na.status === 200 && !JSON.stringify(na.j).includes("college:"), na.status);
} catch (e) { canSla = false; ok("scheduler endpoints answered", false, String(e && e.message || e)); }

// Daily Labour treats the college job as neither a booking nor work.
setNow("2027-02-03T09:00:00.000Z");   // Wednesday — entering Tuesday 2 Feb
{ const d = await dayOf("Olive Office", "2027-02-02", "Abe Apprentice");
  ok("the college day shows as not in — College / training, 8h paid — not as a booked job", d && d.status === "none" && d.absence.label === "College / training" && d.leaveHours === 8 && d.pre.kind === "college", d && { s: d.status, st: (d.stops || []).length });
  const all = await call("Olive Office", "GET", "/day?date=2027-02-02");
  ok("…and nobody is 'suggested' because of it", !(all.j.suggestions || []).some(s => s.username === "Abe Apprentice")); }
{ const wk = await call("Dee Director", "GET", "/week?week=2027-02-01");
  const row = (wk.j.live.sheet || []).find(p => p.username === "Abe Apprentice");
  ok("the weekly sheet pays the college day: 8 hours at the hourly rate", row && row.leaveHours === 8 && row.leavePay === 80 && row.absDays === 1, row && { h: row.leaveHours, p: row.leavePay });
  ok("…and the day is accounted for", !((wk.j.account || {}).missing || []).some(x => x.username === "Abe Apprentice" && x.day === "2027-02-02"), (wk.j.account || {}).missing); }
{ const my = await call("Abe Apprentice", "GET", "/my?week=2027-02-01");
  const tue = (my.j.days || []).find(x => x.date === "2027-02-02");
  ok("Abe sees it in his hours as College / training, 8 hours", tue && tue.state === "leave" && tue.leave.type === "College / training" && tue.leave.hours === 8, tue);
  const my2 = await call("Abe Apprentice", "GET", "/my?week=2027-02-08");
  const tue2 = (my2.j.days || []).find(x => x.date === "2027-02-09");
  ok("…and nothing for a college day that hasn't happened yet", tue2 && tue2.state === "future" && !tue2.absence && !tue2.leave, tue2); }

// The job closes itself once the day is over.
r = await sla.sweepCollegeJobs(env, 1, new RealDate("2027-02-02T15:00:00.000Z"));
ok("before the finish time nothing closes", r.closed === 0, r);
r = await sla.sweepCollegeJobs(env, 1, new RealDate("2027-02-02T16:05:00.000Z"));
{ const j = await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-02-02"));
  ok("after it, the college job closes itself", r.closed === 1 && j.status === "Complete" && j.statusHistory.some(h => h.by === "college days"), { r, st: j.status }); }
ok("…once only", (await sla.sweepCollegeJobs(env, 1, new RealDate("2027-02-02T17:00:00.000Z"))).closed === 0);

// He was on site that day after all (a job-app tap on a real job) → the day comes back, flagged.
sq.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,priority,status,assigned_to,site_code,scheduled_at,created_at,data) VALUES ('J2',1,'22222/1','Help on site','Priority 3','Complete','Lee Lead','0101','2027-02-09T09:00:00.000Z','2027-02-08T10:00:00.000Z',?)")
  .run(JSON.stringify({ id: "J2", helpdeskRef: "22222/1", siteName: "Sample Store", siteCode: "0101", assignedEngineers: ["Lee Lead", "Abe Apprentice"], status: "Complete", scheduledAt: "2027-02-09T09:00:00.000Z" }));
setNow("2027-02-10T09:00:00.000Z");
{ const d = await dayOf("Olive Office", "2027-02-09", "Abe Apprentice");
  ok("booked on a real job on a college day → the card comes back, flagged as a college day", d && d.status !== "none" && (d.warn || []).some(w => w.k === "pre" && /college day/.test(w.msg)), d && { s: d.status, w: d.warn }); }
// A tap on the college job itself is never "work".
sq.prepare("INSERT INTO job_time_segments VALUES ('S2',1,'Abe Apprentice',?,'College','College','2027-02-23T08:01:00.000Z','2027-02-23T15:59:00.000Z','onsite','status',0,NULL)").run(sla.collegeJobId("Abe Apprentice", "2027-02-23"));
setNow("2027-02-24T09:00:00.000Z");
{ const d = await dayOf("Olive Office", "2027-02-23", "Abe Apprentice");
  ok("a tap on the college job itself never counts as time worked", d && d.status === "none" && !(d.stops || []).length, d && { s: d.status, n: (d.stops || []).length }); }

// The office undoes one college day (he worked instead) — it is never put back.
setNow("2027-02-10T09:00:00.000Z");
await call("Olive Office", "POST", "/day/remove", { date: "2027-02-09", username: "Abe Apprentice" });
// …and deletes a college job from the scheduler.
sq.prepare("DELETE FROM sla_jobs WHERE id=?").run(sla.collegeJobId("Abe Apprentice", "2027-02-23"));
// A director changes the paid hours and adds a date.
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: Object.assign({}, COLLEGE, { hours: 7.5, datesText: COLLEGE.datesText + "02/03/2027\n" }) });
ok("changing the hours re-works the days still open", r.status === 200 && r.j.person.college.total === 5 && r.j.person.college.waiting === 0, r.j.person && r.j.person.college);
ok("…a day not yet approved takes the new hours", rowOf("2027-02-23", "Abe Apprentice").d.leaveHours === 7.5 && rowOf("2027-02-02", "Abe Apprentice").d.leaveHours === 7.5);
ok("…the day the office undid stays undone", !rowOf("2027-02-09", "Abe Apprentice"));
ok("…the job the office deleted is not put back", !(await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-02-23"))));
ok("…the new date gets its day and its job", !!rowOf("2027-03-02", "Abe Apprentice") && !!(await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-03-02"))));
ok("…a job that has already closed is left as it was", (await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-02-02"))).status === "Complete");

// An approved week is never touched.
sq.prepare("INSERT INTO labour_week (id,tenant_id,status,data,approved_by,approved_at) VALUES ('2027-02-01',1,'approved','{}','Dee Director','2027-02-08T08:00:00.000Z')").run();
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: Object.assign({}, COLLEGE, { hours: 6, datesText: COLLEGE.datesText + "02/03/2027\n" }) });
ok("an approved week keeps the hours it was approved with", rowOf("2027-02-02", "Abe Apprentice").d.leaveHours === 7.5 && rowOf("2027-03-02", "Abe Apprentice").d.leaveHours === 6, [rowOf("2027-02-02", "Abe Apprentice").d.leaveHours, rowOf("2027-03-02", "Abe Apprentice").d.leaveHours]);

// A holiday booked on a college day wins on the day list and the sheet.
sq.prepare("INSERT INTO holidays (id,tenant_id,username,type,start_date,end_date,days,status) VALUES ('H2',1,'Abe Apprentice','Holiday','2027-03-02','2027-03-02',1,'Approved')").run();
setNow("2027-03-03T09:00:00.000Z");
{ const d = await dayOf("Olive Office", "2027-03-02", "Abe Apprentice");
  ok("a holiday booked on a college day shows as the holiday", d && d.status === "off", d && d.status);
  const wk = await call("Dee Director", "GET", "/week?week=2027-03-01");
  const row = (wk.j.live.sheet || []).find(p => p.username === "Abe Apprentice");
  ok("…and the sheet shows leave, not a paid college day", row && row.absDays === 0 && row.leaveDays === 1, row && { a: row.absDays, l: row.leaveDays, h: row.leaveHours }); }

// Taking a date off the list removes what was set up for it (still to come, not approved).
setNow("2027-02-10T09:00:00.000Z");
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: Object.assign({}, COLLEGE, { hours: 6, datesText: "26/01/2027\n02/02/2027\n09/02/2027\n23/02/2027\n" }) });
ok("a date taken off the list loses its day and its job", !rowOf("2027-03-02", "Abe Apprentice") && !(await sla.getJob(env, 1, sla.collegeJobId("Abe Apprentice", "2027-03-02"))));
// Switching college off removes everything still to come; history stays.
r = await call("Dee Director", "POST", "/person", { username: "Abe Apprentice", college: Object.assign({}, COLLEGE, { on: false, hours: 6, datesText: "26/01/2027\n02/02/2027\n09/02/2027\n23/02/2027\n" }) });
ok("switched off: days still to come are cleared", !rowOf("2027-02-23", "Abe Apprentice") && r.j.person.college.on === false, r.j.person.college);
ok("…the approved week's college day is kept", !!rowOf("2027-02-02", "Abe Apprentice"));
ok("…the dates are remembered for switching back on", r.j.person.college.total === 4);

// The cron picks up settings written straight to the database (a few dates a run).
{ const cfg = JSON.parse(sq.prepare("SELECT value FROM app_config WHERE key='labour:cfg:1'").get().value);
  const dates = []; for (let i = 0; i < 20; i++) { const d = new RealDate(RealDate.UTC(2027, 2, 9 + i * 7)); dates.push({ d: d.toISOString().slice(0, 10) }); }
  cfg.college = { "Lee Lead": { on: true, hours: 8, start: "08:00", finish: "16:00", place: "Sample Training Centre", postcode: "AB1 2CD", dates } };
  sq.prepare("UPDATE app_config SET value=? WHERE key='labour:cfg:1'").run(JSON.stringify(cfg));
  const a = await labour.sweepLabourCollege(env, 1);
  ok("the cron sets up a few at a time", a.did === 8 && a.waiting >= 12, a);
  const b = await labour.sweepLabourCollege(env, 1), c = await labour.sweepLabourCollege(env, 1);
  ok("…and finishes over the next runs", b.did === 8 && c.did >= 4 && c.waiting === 0, [b, c]);
  const n = sq.prepare("SELECT COUNT(*) n FROM sla_jobs WHERE id LIKE 'college:lee.lead:%'").get().n;
  ok("twenty jobs, no duplicates", Number(n) === 20, n);
  const idle = await labour.sweepLabourCollege(env, 1);
  ok("with nothing waiting the cron does nothing", idle.idle === true, idle); }

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
