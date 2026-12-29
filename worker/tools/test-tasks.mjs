// Admin task list — the SHARED / office-wide intake tasks (a Concerto note to
// action, an unknown site to link) drive the real tasks.js handler against a REAL
// SQLite (node:sqlite) through a tiny D1-shaped shim. Covers:
//   • inbound `@office` → assigned to every office user + the owner, field excluded
//   • `shared` completion: one office person's Done clears it for EVERYONE
//   • undo on a shared task reopens it for everyone
//   • a normal (per-assignee) task is unaffected — one Done ≠ all done
// Run:  node --no-warnings worker/tools/test-tasks.mjs
import { DatabaseSync } from "node:sqlite";
import * as tasks from "../src/routes/tasks.js";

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
db.exec(`
  CREATE TABLE users (tenant_id, username, first_name, last_name, profile, status);
  CREATE TABLE user_permissions (tenant_id, username, permission, value);
  CREATE TABLE admin_tasks (id TEXT PRIMARY KEY, tenant_id TEXT, title, detail, assignees, recurrence,
    due_time, due_dow INTEGER, due_dom INTEGER, due_month INTEGER, due_date, area, auto_match,
    active INTEGER DEFAULT 1, created_by, created_at, updated_at, source, ext_key, category, ref_date, link, shared INTEGER DEFAULT 0);
  CREATE TABLE admin_task_done (tenant_id, task_id, username, period_key, done_at, done_by, PRIMARY KEY (task_id, username, period_key));
  CREATE TABLE audit_log (tenant_id, username, path, at, status);
  CREATE TABLE push_subscriptions (tenant_id, username, endpoint, p256dh, auth, ua);
`);
const uins = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,profile,status) VALUES (?,?,?,?,?,?)");
uins.run(1, "Jamie Line", "Jamie", "Line", '{"staffType":""}', "");            // owner (no staffType) — always included
uins.run(1, "Tanya", "Tanya", "Jones", '{"staffType":"office"}', "Active");
uins.run(1, "Megan", "Megan", "Hart", '{"staffType":"office"}', "");            // blank status = active
uins.run(1, "Ryan Diggens", "Ryan", "Diggens", '{"staffType":"field"}', "Active"); // field — excluded
uins.run(1, "Old Office", "Old", "Office", '{"staffType":"office"}', "Disabled"); // disabled office — excluded
db.prepare("INSERT INTO user_permissions (tenant_id,username,permission,value) VALUES (?,?,?,?)").run(1, "Jamie Line", "FullAccess", 1);

const env = { DB: d1(db), JOBS_INBOUND_TOKEN: "tok", OWNER_USERNAME: "Jamie Line" };
const ctx = { waitUntil() {} };
const sessFor = (who) => ({ user: { username: who, tenant_id: 1 }, tenantId: 1, session: { token: "T" } });

async function inbound(body) {
  const url = new URL("https://api.test/tasks/inbound");
  const req = new Request(url, { method: "POST", headers: { "Content-Type": "application/json", "authorization": "Bearer tok" }, body: JSON.stringify(body) });
  const res = await tasks.handle(req, env, ctx, url, null);
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, body: j };
}
async function call(who, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await tasks.handle(req, env, ctx, url, sessFor(who));
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, body: j };
}
const mineTask = async (who, id) => (await call(who, "GET", "/mine")).body.tasks.find(t => t.id === id);
const outstanding = async (who) => (await call(who, "GET", "/attention")).body.outstanding;

let fail = 0; const ok = (name, cond, extra = "") => { console.log((cond ? "PASS" : "FAIL") + "  " + name + (extra ? "  → " + extra : "")); if (!cond) fail++; };

// ── 1. @office + shared intake task ──────────────────────────────────────────
const r = await inbound({ externalId: "note:abc", title: "📝 Concerto note — review it", detail: "please re-attend", link: "https://x/job-view.html?jobId=J1", category: "Concerto notes", assignee: "@office", shared: true });
ok("inbound @office created", r.status === 200 && r.body.ok && r.body.created, JSON.stringify(r.body));
const taskId = r.body.id;
const whoGot = (r.body.assignees || []).slice().sort();
ok("assigned to every office user + owner, field + disabled excluded",
  whoGot.includes("Jamie Line") && whoGot.includes("Tanya") && whoGot.includes("Megan")
  && !whoGot.includes("Ryan Diggens") && !whoGot.includes("Old Office"), JSON.stringify(whoGot));
const row = db.prepare("SELECT shared FROM admin_tasks WHERE id=?").get(taskId);
ok("stored shared=1", row && row.shared === 1, JSON.stringify(row));

// ── 2. shows for every office user, outstanding ──────────────────────────────
const mt = await mineTask("Tanya", taskId);
ok("shows on an office user's My Tasks, shared flag set", mt && mt.shared === true && mt.status.shared === true && mt.status.done === false, JSON.stringify(mt && mt.status));
ok("outstanding for Megan + Jamie before anyone acts", (await outstanding("Megan")) === 1 && (await outstanding("Jamie Line")) === 1);
ok("NOT on a field user's My Tasks", !(await mineTask("Ryan Diggens", taskId)));

// ── 3. one office person resolves → clears for ALL ───────────────────────────
const c = await call("Tanya", "POST", "/complete", { id: taskId });
ok("Tanya completes", c.status === 200 && c.body.ok, JSON.stringify(c.body));
const mt2 = await mineTask("Megan", taskId);
ok("cleared for Megan too (done, by Tanya)", mt2 && mt2.status.done === true && mt2.status.doneBy === "Tanya", JSON.stringify(mt2 && mt2.status));
ok("outstanding now 0 for Jamie + Megan", (await outstanding("Jamie Line")) === 0 && (await outstanding("Megan")) === 0);

// ── 4. undo reopens for everyone ─────────────────────────────────────────────
await call("Megan", "POST", "/complete", { id: taskId, undo: true });
ok("undo reopens for all", (await outstanding("Tanya")) === 1 && (await outstanding("Jamie Line")) === 1,
  "Tanya=" + (await outstanding("Tanya")) + " Jamie=" + (await outstanding("Jamie Line")));

// ── 5. the bot can close it by externalId (shared → done for all) ────────────
const dn = await inbound({ externalId: "note:abc", action: "done" });
ok("inbound action:done closes it", dn.status === 200 && dn.body.done, JSON.stringify(dn.body));
ok("closed for every office user", (await outstanding("Tanya")) === 0 && (await outstanding("Megan")) === 0 && (await outstanding("Jamie Line")) === 0);

// ── 6. a NORMAL (per-assignee) task is unaffected — one Done ≠ all done ───────
const r2 = await inbound({ externalId: "plain:1", title: "Two-person chore", assignees: ["Tanya", "Megan"] });
const pid = r2.body.id;
ok("plain task not shared", db.prepare("SELECT shared FROM admin_tasks WHERE id=?").get(pid).shared === 0);
await call("Tanya", "POST", "/complete", { id: pid });
const tm = await mineTask("Tanya", pid), mm = await mineTask("Megan", pid);
ok("Tanya done but Megan still outstanding (per-assignee)", tm.status.done === true && mm.status.done === false,
  "Tanya=" + tm.status.done + " Megan=" + mm.status.done);

// ── The morning reminder goes only when something is NEW or DUE (29 Dec 2026) ──
{
  db.exec("DELETE FROM admin_tasks; DELETE FROM admin_task_done; CREATE TABLE IF NOT EXISTS app_config (tenant_id, key TEXT PRIMARY KEY, value)");
  const at8 = new Date(); at8.setUTCHours(8, 20, 0, 0);                       // 08:20 (London = UTC in winter; the test only needs "hour 8")
  const lonHour = Number(at8.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).replace(/\D/g, ""));
  if (lonHour !== 8) at8.setUTCHours(7, 20, 0, 0);                            // summer time
  const ymd = d => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  const days = n => new Date(at8.getTime() + n * 86400000);
  const ins = db.prepare("INSERT INTO admin_tasks (id,tenant_id,title,assignees,recurrence,due_time,due_date,active,created_at,category,shared) VALUES (?,?,?,?,?,?,?,1,?,?,?)");
  const mk = (id, who, due, created, cat = "", shared = 0) => ins.run(id, 1, "Task " + id, JSON.stringify(who), "once", "17:00", ymd(due), created.toISOString(), cat, shared);
  mk("old", ["Tanya"], days(-40), days(-45));                                  // long overdue — said once already, long ago
  mk("today", ["Megan"], days(0), days(-10));                                  // due today
  mk("fresh", ["Jamie Line"], days(5), new Date(at8.getTime() - 3600000));     // added an hour ago
  mk("late", ["Old Hand"], days(-1), days(-9));                                // went overdue yesterday evening
  mk("mail", ["Jamie Line", "Tanya"], days(0), new Date(at8.getTime() - 3600000), "Emails");   // email tasks have their own alert
  mk("sharedold", ["Tanya", "Megan"], days(-35), days(-36), "Sites to link", 1);
  const sent = [];
  db.exec("CREATE TABLE IF NOT EXISTS user_notifications (id TEXT, tenant_id, username, title, body, url, tag, created_at, read_at, seen_at, actionable, resolved_at)");
  const r = await tasks.sweepTaskReminders(env, at8);
  for (const x of db.prepare("SELECT username, body FROM user_notifications WHERE tag='tasks-daily'").all()) sent.push(x);
  const to = sent.map(x => x.username).sort().join(",");
  ok("reminder ran once for the morning", r.ran === true, JSON.stringify(r));
  ok("sent to the people with something due today, newly overdue or new", to === "Jamie Line,Megan,Old Hand", to);
  ok("…not to someone whose only tasks are old ones (own or shared)", !sent.some(x => x.username === "Tanya"), to);
  ok("the words say which", /due today/.test((sent.find(x => x.username === "Megan") || {}).body || "") && /overdue/.test((sent.find(x => x.username === "Old Hand") || {}).body || "") && /new/.test((sent.find(x => x.username === "Jamie Line") || {}).body || ""), JSON.stringify(sent));
  // the count on the home page still shows everything outstanding, read in one go
  const att = await (await tasks.handle(new Request("https://x/tasks/attention"), env, ctx, new URL("https://x/tasks/attention"), sessFor("Tanya"))).json();
  ok("the home-page count still includes the old ones", att.outstanding === 3 && att.overdue >= 2, JSON.stringify(att));
  db.prepare("INSERT INTO admin_task_done (tenant_id, task_id, username, period_key, done_at, done_by) VALUES (1,'sharedold','Megan','once',?,?)").run(new Date().toISOString(), "Megan");
  const att2 = await (await tasks.handle(new Request("https://x/tasks/attention"), env, ctx, new URL("https://x/tasks/attention"), sessFor("Tanya"))).json();
  ok("a shared task done by one person is done for the other", att2.outstanding === 2, JSON.stringify(att2));
}

// ── Old "reply to email" tasks: cleared on a reply, dropped at 30 days ──
{
  const et = await import("../src/routes/emailtasks.js");
  db.exec("DELETE FROM admin_tasks; DELETE FROM admin_task_done");
  const now = Date.now(), day = n => new Date(now - n * 86400000).toISOString().slice(0, 10);
  const ins = db.prepare("INSERT INTO admin_tasks (id,tenant_id,title,assignees,recurrence,due_time,due_date,active,created_at,category,ref_date,ext_key,shared) VALUES (?,?,?,?,?,?,?,1,?,?,?,?,0)");
  const mk = (id, age, key) => ins.run(id, 1, "Reply " + id, '["Jamie Line"]', "once", "17:00", day(age), new Date(now - age * 86400000).toISOString(), "Emails", day(age), key);
  mk("inwin", 3, "outlook:c-inwin");        // still in the inbox window — the sweep's own job
  mk("answered", 20, "outlook:c-answered"); // out of the window, replied to since
  mk("waiting", 20, "outlook:c-waiting");   // out of the window, no reply, under 30 days
  mk("ancient", 45, "outlook:c-ancient");   // no reply, 45 days old
  ins.run("other", 1, "Call the bank", '["Jamie Line"]', "once", "17:00", day(60), new Date(now - 60 * 86400000).toISOString(), "", "", "", );
  const sentLatest = new Map([["c-answered", now - 2 * 86400000], ["c-inwin", now - 86400000]]);
  const r = await et.clearOldEmailTasks(env, 1, new Set(["outlook:c-inwin"]), sentLatest, now);
  const open = db.prepare("SELECT id FROM admin_tasks t WHERE NOT EXISTS (SELECT 1 FROM admin_task_done x WHERE x.task_id=t.id) ORDER BY id").all().map(x => x.id).join(",");
  ok("an old task is cleared once it has been replied to", r.replied === 1, JSON.stringify(r));
  ok("an unanswered one is dropped after 30 days", r.dropped === 1, JSON.stringify(r));
  ok("a recent unanswered one, one still in the inbox window and a non-email task are left alone", open === "inwin,other,waiting", open);
}

console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
