// Admin task list — recurring jobs a Full-Access user sets for staff, with a
// deadline day/time, that show as a home-page stat and (optionally) auto-tick
// when the person actually does the linked portal action.
//
//   GET  /tasks/mine                 my current tasks + status (any session)
//   GET  /tasks/attention            { outstanding, overdue, total } for me
//   POST /tasks/complete { id, undo } tick / untick my current occurrence
//   GET  /tasks/admin                all task defs + per-assignee status (FullAccess)
//   POST /tasks/save                 create / update a task def (FullAccess)
//   POST /tasks/delete { id }        remove a task def (FullAccess)
//   POST /tasks/grant { username, permission }  grant an area permission (FullAccess)
//   GET  /tasks/meta                 areas + auto-complete triggers (FullAccess)
//
// Tables (self-migrating):
//   admin_tasks       — the definitions (title, assignees JSON, recurrence, due…)
//   admin_task_done   — manual completions, keyed (task_id, username, period_key)
// Auto-completion is computed LIVE from audit_log (no stored state): if the
// assignee has a successful audit entry whose path matches the task's
// auto_match within the current period, the task counts as done.

import { json, error } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { sendToUser } from "./push.js";
import { resolveTenantId } from "../lib/tenantdb.js";
import { onceMigration } from "../lib/once.js";

// Areas a task can be linked to = a permission the assignee needs, plus the
// audit path fragment that means "they did the job" (for auto-completion).
// label is what the Full-Access user picks from the dropdown.
// key = the permission the assignee needs; auto = the audit path fragment that
// means "they did the job" (auto-complete); page = where clicking the task takes
// them to actually do it.
export const TASK_AREAS = [
  { key: "",              label: "— none (manual only) —",           auto: "",                page: "" },
  { key: "Vehicles",      label: "Vehicles / van checks",           auto: "/vancheck/submit", page: "vehicles.html" },
  { key: "HolidayAdmin",  label: "Holiday approvals",               auto: "/holiday/approve", page: "holiday-admin.html" },
  { key: "SLA",           label: "SLA jobs",                        auto: "/sla/jobs",        page: "sla-main.html" },
  { key: "SLAAdmin",      label: "SLA jobs (admin)",                auto: "/sla/jobs",        page: "sla-main.html" },
  { key: "PurchaseOrders",label: "Purchase orders",                 auto: "/po/api/pos",      page: "po-office.html" },
  { key: "Compliance",    label: "Compliance certificates",         auto: "/compliance/",     page: "compliance.html" },
  { key: "Assets",        label: "Plant & equipment",               auto: "/asset/",          page: "my-assets.html" },
  { key: "AssetAdmin",    label: "Plant & equipment (admin)",       auto: "/asset/",          page: "assets-admin.html" },
  { key: "Sites",         label: "Sites",                           auto: "/update-site",     page: "sites.html" },
  { key: "TimesheetAdmin",label: "Timesheets (admin)",              auto: "/ts/admin/save",   page: "timesheets-admin.html" },
  { key: "Users",         label: "Users admin",                     auto: "/users",           page: "users-admin.html" },
];
const AREA_BY_KEY = {}; for (const a of TASK_AREAS) AREA_BY_KEY[a.key] = a;

const RECURRENCE = ["daily", "weekly", "monthly", "quarterly", "yearly", "once"];

async function ensureTables__raw(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT, title TEXT, detail TEXT, assignees TEXT,
    recurrence TEXT, due_time TEXT, due_dow INTEGER, due_dom INTEGER, due_month INTEGER, due_date TEXT,
    area TEXT, auto_match TEXT, active INTEGER DEFAULT 1,
    created_by TEXT, created_at TEXT, updated_at TEXT)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_task_done (
    tenant_id TEXT, task_id TEXT, username TEXT, period_key TEXT, done_at TEXT, done_by TEXT,
    PRIMARY KEY (task_id, username, period_key))`).run();
  // Machine-to-machine intake bookkeeping: which external system created a task and
  // its stable external id (dedupe key, e.g. an Outlook message-id). `category`
  // groups tasks by type (Emails / Compliance / …) for filtering; `ref_date` is the
  // task's "as of" date (e.g. an email's received date) so age + the >7-day warning
  // are accurate and self-updating rather than frozen in the title.
  // `shared` = a collective/office task: done is judged across ALL assignees (any
  // one person's completion clears it for everyone), rather than per-assignee.
  for (const col of ["source TEXT", "ext_key TEXT", "category TEXT", "ref_date TEXT", "link TEXT", "shared INTEGER DEFAULT 0"]) {
    try { await env.DB.prepare(`ALTER TABLE admin_tasks ADD COLUMN ${col}`).run(); } catch {}
  }
}
const ensureTables = onceMigration(ensureTables__raw); // once per isolate — see lib/once.js

// ── London-time helpers (deadlines are UK wall-clock) ────────────────────────
function lonYMD(d) { return d.toLocaleDateString("en-CA", { timeZone: "Europe/London" }); }
function lonHM(d) { return d.toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour12: false, hour: "2-digit", minute: "2-digit" }); }
function lonToISO(ymd, hm) {
  for (const off of ["+01:00", "+00:00"]) {
    const dt = new Date(`${ymd}T${hm}:00${off}`);
    if (!isNaN(dt) && lonYMD(dt) === ymd && lonHM(dt) === hm) return dt.toISOString();
  }
  return new Date(`${ymd}T${hm}:00Z`).toISOString();
}
function addDaysYMD(ymd, n) { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function mondayOf(ymd) { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); }
const clampDom = dom => Math.min(28, Math.max(1, Number(dom) || 1));   // cap at 28 → always valid in any month

// Current occurrence for a task: its period key, deadline instant + period start.
function occurrence(task, now) {
  const today = lonYMD(now);
  const [Y, M] = today.split("-").map(Number);
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/.test(task.due_time || "") ? task.due_time : "17:00";
  let periodKey, startYMD, dueYMD;
  const pad = n => String(n).padStart(2, "0");
  switch (task.recurrence) {
    case "weekly": {
      const mon = mondayOf(today); periodKey = "W:" + mon; startYMD = mon;
      const dow = Math.min(7, Math.max(1, Number(task.due_dow) || 5));
      dueYMD = addDaysYMD(mon, dow - 1); break;
    }
    case "monthly": {
      const ym = today.slice(0, 7); periodKey = "M:" + ym; startYMD = ym + "-01";
      dueYMD = ym + "-" + pad(clampDom(task.due_dom)); break;
    }
    case "quarterly": {
      const q = Math.floor((M - 1) / 3), qMonth = q * 3 + 1;
      periodKey = "Q:" + Y + "-" + (q + 1); startYMD = `${Y}-${pad(qMonth)}-01`;
      dueYMD = `${Y}-${pad(qMonth)}-${pad(clampDom(task.due_dom))}`; break;
    }
    case "yearly": {
      periodKey = "Y:" + Y; startYMD = `${Y}-01-01`;
      const mm = Math.min(12, Math.max(1, Number(task.due_month) || 1));
      dueYMD = `${Y}-${pad(mm)}-${pad(clampDom(task.due_dom))}`; break;
    }
    case "once": {
      const dd = task.due_date || today; periodKey = "once"; startYMD = (task.created_at || dd).slice(0, 10); dueYMD = dd; break;
    }
    default: { periodKey = today; startYMD = today; dueYMD = today; }   // daily
  }
  return { periodKey, dueAt: lonToISO(dueYMD, hm), startAt: lonToISO(startYMD, "00:00") };
}

function parseAssignees(t) { try { const a = JSON.parse(t.assignees || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } }

// Everyone in the office = active users whose profile.staffType is "office", plus
// the owner (so they keep visibility). Used by the `@office` inbound assignee so a
// shared chore (a Concerto note, an unknown site to link) lands on the whole office.
async function officeUsernames(env, tid) {
  const out = new Set();
  const owner = String(env.OWNER_USERNAME || "Jamie Line").trim();
  if (owner) out.add(owner);
  try {
    const { results } = await env.DB.prepare("SELECT username, profile, status FROM users WHERE tenant_id=?").bind(tid).all();
    for (const u of results || []) {
      const st = (u.status || "").trim().toLowerCase();
      if (st && st !== "active") continue;           // isActiveStatus: blank or "Active"
      let staffType = "";
      try { staffType = String((JSON.parse(u.profile || "{}") || {}).staffType || "").toLowerCase(); } catch {}
      if (staffType === "office") out.add(u.username);
    }
  } catch {}
  return [...out];
}

async function autoDone(env, tid, task, user, startAt) {
  if (!task.auto_match) return false;
  try {
    const row = await env.DB.prepare(
      "SELECT 1 FROM audit_log WHERE tenant_id=? AND username=? AND path LIKE ? AND at>=? AND status<400 LIMIT 1"
    ).bind(tid, user, "%" + task.auto_match + "%", startAt).first();
    return !!row;
  } catch { return false; }
}

// Every completion for the tenant in ONE read. statusFor used to ask the database
// once per task — a person with a couple of hundred tasks waited seconds for the
// home page's task count. Keys: "<task>|<user>|<period>" and, for shared tasks,
// "s|<task>|<period>" (the earliest completion by anyone).
async function loadDoneMap(env, tid) {
  const map = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT task_id, username, period_key, done_at, done_by FROM admin_task_done WHERE tenant_id=? AND done_at IS NOT NULL ORDER BY done_at"
    ).bind(tid).all();
    for (const r of results || []) {
      map[r.task_id + "|" + r.username + "|" + r.period_key] = r.done_at;
      const sk = "s|" + r.task_id + "|" + r.period_key;
      if (!map[sk]) map[sk] = { done_at: r.done_at, done_by: r.done_by };
    }
  } catch { return null; }
  return map;
}

// Status of one task for one user in its current occurrence.
async function statusFor(env, tid, task, user, now, doneMap) {
  const occ = occurrence(task, now);
  let manual = null, doneBy = null;
  if (task.shared && doneMap) {
    const r = doneMap["s|" + task.id + "|" + occ.periodKey];
    manual = r && r.done_at; doneBy = r && r.done_by;
  } else if (task.shared) {
    // Collective task: done if ANY assignee has completed it this period. One
    // person pressing Done clears it for the whole office.
    const r = await env.DB.prepare(
      "SELECT done_at, done_by FROM admin_task_done WHERE tenant_id=? AND task_id=? AND period_key=? AND done_at IS NOT NULL ORDER BY done_at LIMIT 1"
    ).bind(tid, task.id, occ.periodKey).first();
    manual = r && r.done_at; doneBy = r && r.done_by;
  } else {
    manual = doneMap ? doneMap[task.id + "|" + user + "|" + occ.periodKey] : await env.DB.prepare(
      "SELECT done_at FROM admin_task_done WHERE tenant_id=? AND task_id=? AND username=? AND period_key=?"
    ).bind(tid, task.id, user, occ.periodKey).first().then(r => r && r.done_at);
  }
  let doneAt = manual || null, auto = false;
  if (!doneAt && await autoDone(env, tid, task, user, occ.startAt)) { doneAt = "auto"; auto = true; }
  const done = !!doneAt;
  return { periodKey: occ.periodKey, dueAt: occ.dueAt, done, auto, doneAt: auto ? null : doneAt, doneBy: auto ? null : doneBy, shared: !!task.shared, overdue: !done && Date.now() > Date.parse(occ.dueAt) };
}

function shapeTask(t) {
  return {
    id: t.id, title: t.title, detail: t.detail || "", assignees: parseAssignees(t),
    recurrence: t.recurrence, dueTime: t.due_time || "17:00", dueDow: t.due_dow || null,
    dueDom: t.due_dom || null, dueMonth: t.due_month || null, dueDate: t.due_date || "",
    area: t.area || "", autoMatch: t.auto_match || "", active: t.active !== 0,
    areaLabel: (AREA_BY_KEY[t.area || ""] || {}).label || "",
    areaPage: (AREA_BY_KEY[t.area || ""] || {}).page || "",
    createdBy: t.created_by || "",
    category: t.category || "", refDate: t.ref_date || "", createdAt: t.created_at || "", link: t.link || "",
    shared: !!t.shared,
  };
}

// ── Shared machine-to-machine intake helpers (used by the HTTP /tasks/inbound
// route AND the in-process Outlook sweep in routes/emailtasks.js). Keeping ONE
// implementation means the sweep gets the exact same dedupe/assignee/field rules
// as an external caller, with no self-HTTP and no token handling. ──────────────

// Close (mark done) or delete a task matched by its externalId. Idempotent — a
// no-match is a success. Reopen note: "done" lives in admin_task_done, so a later
// upsert of the same externalId leaves a completed task done (the sweep clears the
// done rows itself only when genuinely newer mail arrives).
export async function closeInboundTask(env, tid, extKey, { del = false } = {}) {
  await ensureTables(env);
  extKey = String(extKey || "").slice(0, 200);
  if (!extKey) return { ok: false, error: "externalId is required to mark done / delete a task" };
  const row = await env.DB.prepare("SELECT id, assignees FROM admin_tasks WHERE tenant_id=? AND ext_key=? LIMIT 1").bind(tid, extKey).first().catch(() => null);
  if (!row) return { ok: true, found: false, note: "No task with that externalId (already removed, or never created)." };
  if (del) {
    await env.DB.prepare("DELETE FROM admin_tasks WHERE tenant_id=? AND id=?").bind(tid, row.id).run();
    await env.DB.prepare("DELETE FROM admin_task_done WHERE tenant_id=? AND task_id=?").bind(tid, row.id).run();
    return { ok: true, found: true, removed: true, id: row.id };
  }
  let who = []; try { who = JSON.parse(row.assignees || "[]"); } catch {}
  const nowD = new Date().toISOString();
  for (const u of who) {
    await env.DB.prepare("INSERT INTO admin_task_done (tenant_id, task_id, username, period_key, done_at, done_by) VALUES (?,?,?,?,?,?) ON CONFLICT(task_id, username, period_key) DO UPDATE SET done_at=excluded.done_at")
      .bind(tid, row.id, u, "once", nowD, "inbound").run();
  }
  return { ok: true, found: true, done: true, id: row.id };
}

// Create or update a one-off task (dedupe by externalId). Returns
// {ok,id,created,assignees,dueDate} or {ok:false,error,status}.
export async function upsertInboundTask(env, ctx, tid, b) {
  await ensureTables(env);
  const title = String(b.title || "").trim().slice(0, 300);
  if (!title) return { ok: false, error: "title is required", status: 400 };
  const owner = String(env.OWNER_USERNAME || "Jamie Line");
  // `@office` (or `office:true`) = assign to everyone in the office. `shared` =
  // collective completion (any one person's Done clears it for all).
  let want = Array.isArray(b.assignees) ? b.assignees : (b.assignee ? [b.assignee] : []);
  want = want.map(s => String(s || "").trim()).filter(Boolean);
  const wantsOffice = b.office === true || want.some(w => w.toLowerCase() === "@office");
  const shared = b.shared === true || wantsOffice;
  want = want.filter(w => w.toLowerCase() !== "@office");
  const assignees = [];
  for (const w of want) {
    let u = null;
    try { const r = await env.DB.prepare("SELECT username FROM users WHERE tenant_id=? AND (lower(username)=lower(?) OR lower(first_name)=lower(?) OR lower(first_name||' '||last_name)=lower(?)) LIMIT 1").bind(tid, w, w, w).first(); u = r && r.username; } catch {}
    assignees.push(u || w);
  }
  if (wantsOffice) for (const u of await officeUsernames(env, tid)) if (!assignees.includes(u)) assignees.push(u);
  if (!assignees.length) assignees.push(owner);
  let detail = String(b.detail || "").replace(/https?:\/\/\S+/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim().slice(0, 1800);
  const urlInDetail = (String(b.detail || "").match(/https?:\/\/\S+/) || [])[0] || "";
  const link = String(b.link || urlInDetail || "").slice(0, 800);
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(b.dueDate || "") ? b.dueDate : lonYMD(new Date());
  const dueTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.dueTime || "") ? b.dueTime : "17:00";
  const extKey = String(b.externalId || b.externalKey || b.messageId || "").slice(0, 200);
  const category = String(b.category || "Emails").trim().slice(0, 40) || "Emails";
  const refRaw = String(b.date || b.receivedAt || b.emailDate || "").slice(0, 25);
  const refDate = /^\d{4}-\d{2}-\d{2}/.test(refRaw) ? refRaw.slice(0, 10) : null;
  const now = new Date().toISOString();
  let id = null, created = true;
  if (extKey) {
    try { const ex = await env.DB.prepare("SELECT id FROM admin_tasks WHERE tenant_id=? AND ext_key=? LIMIT 1").bind(tid, extKey).first(); if (ex) { id = ex.id; created = false; } } catch {}
  }
  if (!id) id = "email-" + crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO admin_tasks
    (id, tenant_id, title, detail, assignees, recurrence, due_time, due_dow, due_dom, due_month, due_date, area, auto_match, active, created_by, created_at, updated_at, source, ext_key, category, ref_date, link, shared)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, detail=excluded.detail, assignees=excluded.assignees,
      due_date=excluded.due_date, due_time=excluded.due_time, active=1, updated_at=excluded.updated_at,
      category=excluded.category, ref_date=COALESCE(excluded.ref_date, admin_tasks.ref_date), link=excluded.link, shared=excluded.shared`)
    .bind(id, tid, title, detail, JSON.stringify(assignees), "once", dueTime, null, null, null, dueDate, "", "", 1,
      "inbound", now, now, String(b.source || "outlook").slice(0, 40), extKey || null, category, refDate, link || null, shared ? 1 : 0).run();
  if (created && ctx && ctx.waitUntil) ctx.waitUntil(Promise.all(assignees.map(u =>
    sendToUser(env, tid, u, { title: "New task", body: title, url: "/my-tasks.html", tag: "task" }).catch(() => {}))));
  return { ok: true, id, created, assignees, dueDate };
}

export async function handle(request, env, ctx, url, sess) {
  const methodTop = request.method.toUpperCase();
  const subTop = url.pathname.replace(/^\/tasks(?=\/|$)/, "") || "/";

  // ── Machine-to-machine INBOUND (PUBLIC_ROUTES; token verified in-handler) ────
  // An external scanner (e.g. an Outlook "emails I need to reply to" bot) POSTs a
  // one-off task into someone's portal task list. Token = TASKS_INBOUND_TOKEN if
  // set, else the shared JOBS_INBOUND_TOKEN. GET = a no-secret connection check.
  if (subTop === "/inbound") {
    const secret = (env.TASKS_INBOUND_TOKEN || env.JOBS_INBOUND_TOKEN || "").trim().replace(/^Bearer\s+/i, "").trim();
    if (methodTop === "GET") {
      let fp = null;
      if (secret) { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)); fp = [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 8); }
      return json({ ok: true, configured: !!secret, tokenFingerprint: fp, tokenVar: env.TASKS_INBOUND_TOKEN ? "TASKS_INBOUND_TOKEN" : (env.JOBS_INBOUND_TOKEN ? "JOBS_INBOUND_TOKEN" : null), use: "POST JSON (Authorization: Bearer <token>). Create: {title, externalId, ...}. Close: {externalId, action:'done'} or {externalId, action:'delete'}." }, {}, env, request);
    }
    if (methodTop === "POST") {
      if (!secret) return json({ ok: false, error: "Task intake isn't configured (set TASKS_INBOUND_TOKEN or JOBS_INBOUND_TOKEN)" }, { status: 503 }, env, request);
      const tok = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      let diff = tok.length === secret.length ? 0 : 1;
      for (let i = 0; i < Math.min(tok.length, secret.length); i++) diff |= tok.charCodeAt(i) ^ secret.charCodeAt(i);
      if (diff !== 0) return json({ ok: false, error: "Bad token" }, { status: 401 }, env, request);

      const tid = await resolveTenantId(env, request);
      await ensureTables(env);
      const b = await request.json().catch(() => ({}));
      const action = String(b.action || "").toLowerCase();
      const extKey0 = String(b.externalId || b.externalKey || b.messageId || "").slice(0, 200);

      // ── Close the loop: mark DONE or DELETE an existing task (matched by the
      // email's externalId) once I've replied. Idempotent — a no-match is a
      // success (already gone / never created). ──────────────────────────────
      const isDone = action === "done" || action === "complete" || b.done === true || b.resolve === true;
      const isDelete = action === "delete" || action === "remove" || b.delete === true;
      if (isDone || isDelete) {
        if (!extKey0) return json({ ok: false, error: "externalId is required to mark done / delete a task" }, { status: 400 }, env, request);
        const r = await closeInboundTask(env, tid, extKey0, { del: isDelete });
        return json(r, {}, env, request);
      }

      const r = await upsertInboundTask(env, ctx, tid, b);
      if (!r.ok && r.status) return json({ ok: false, error: r.error }, { status: r.status }, env, request);
      return json(r, {}, env, request);
    }
  }

  if (!sess) return error("Not authenticated", 401, env, request);
  const tid = sess.tenantId;
  const me = sess.user.username;
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/tasks(?=\/|$)/, "") || "/";
  await ensureTables(env);

  const isFull = async () => (await permissionsFor(env, tid, me)).FullAccess === "Yes";
  const activeTasks = async () => (await env.DB.prepare("SELECT * FROM admin_tasks WHERE tenant_id=? AND active=1").bind(tid).all()).results || [];

  // ── My tasks (any session) ────────────────────────────────────────────────
  if (sub === "/mine" && method === "GET") {
    const now = new Date();
    const mine = (await activeTasks()).filter(t => parseAssignees(t).includes(me));
    const doneMap = await loadDoneMap(env, tid);
    const out = [];
    for (const t of mine) {
      const st = await statusFor(env, tid, t, me, now, doneMap || undefined);
      out.push({ ...shapeTask(t), status: st });
    }
    out.sort((a, b) => (a.status.done - b.status.done) || (new Date(a.status.dueAt) - new Date(b.status.dueAt)));
    return json({ ok: true, tasks: out }, {}, env, request);
  }

  // ── Attention counts for me (drives the hub stat + badge) ─────────────────
  if (sub === "/attention" && method === "GET") {
    const now = new Date();
    const mine = (await activeTasks()).filter(t => parseAssignees(t).includes(me));
    let outstanding = 0, overdue = 0;
    const doneMap = await loadDoneMap(env, tid);
    for (const t of mine) { const st = await statusFor(env, tid, t, me, now, doneMap || undefined); if (!st.done) { outstanding++; if (st.overdue) overdue++; } }
    return json({ ok: true, outstanding, overdue, total: mine.length }, {}, env, request);
  }

  // ── Tick / untick my current occurrence ───────────────────────────────────
  if (sub === "/complete" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    const t = await env.DB.prepare("SELECT * FROM admin_tasks WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (!t) return error("Task not found", 404, env, request);
    if (!parseAssignees(t).includes(me)) return error("This task isn't assigned to you.", 403, env, request);
    const occ = occurrence(t, new Date());
    if (b.undo) {
      // A shared task is collective — reopening it clears every assignee's row for
      // the period (not just mine), so it comes back for the whole office.
      if (t.shared) await env.DB.prepare("DELETE FROM admin_task_done WHERE tenant_id=? AND task_id=? AND period_key=?").bind(tid, id, occ.periodKey).run();
      else await env.DB.prepare("DELETE FROM admin_task_done WHERE tenant_id=? AND task_id=? AND username=? AND period_key=?").bind(tid, id, me, occ.periodKey).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO admin_task_done (tenant_id, task_id, username, period_key, done_at, done_by) VALUES (?,?,?,?,?,?) " +
        "ON CONFLICT(task_id, username, period_key) DO UPDATE SET done_at=excluded.done_at"
      ).bind(tid, id, me, occ.periodKey, new Date().toISOString(), me).run();
    }
    return json({ ok: true }, {}, env, request);
  }

  // ── Meta: areas + recurrence options (FullAccess, for the admin page) ──────
  if (sub === "/meta" && method === "GET") {
    if (!(await isFull())) return error("Forbidden", 403, env, request);
    return json({ ok: true, areas: TASK_AREAS, recurrence: RECURRENCE }, {}, env, request);
  }

  // ── Admin: every task + per-assignee status + access flags ────────────────
  if (sub === "/admin" && method === "GET") {
    if (!(await isFull())) return error("Forbidden", 403, env, request);
    const now = new Date();
    const { results: rows } = await env.DB.prepare("SELECT * FROM admin_tasks WHERE tenant_id=? ORDER BY created_at DESC").bind(tid).all();
    // Preload permissions for every assignee once.
    const users = new Set(); for (const t of rows || []) parseAssignees(t).forEach(u => users.add(u));
    const permCache = {};
    for (const u of users) permCache[u] = await permissionsFor(env, tid, u);
    const out = [];
    for (const t of rows || []) {
      const assignees = parseAssignees(t);
      const area = t.area || "";
      const people = [];
      for (const u of assignees) {
        const st = t.active ? await statusFor(env, tid, t, u, now) : null;
        const p = permCache[u] || {};
        const hasAccess = !area || p.FullAccess === "Yes" || p[area] === "Yes";
        people.push({ username: u, status: st, hasAccess });
      }
      out.push({ ...shapeTask(t), people, areaLabel: (AREA_BY_KEY[area] || {}).label || area });
    }
    return json({ ok: true, tasks: out, areas: TASK_AREAS }, {}, env, request);
  }

  // ── Admin: create / update a task ─────────────────────────────────────────
  if (sub === "/save" && method === "POST") {
    if (!(await isFull())) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const title = String(b.title || "").trim();
    if (!title) return error("A title is required.", 400, env, request);
    const recurrence = RECURRENCE.includes(b.recurrence) ? b.recurrence : "daily";
    const assignees = (Array.isArray(b.assignees) ? b.assignees : []).map(u => String(u || "").trim()).filter(Boolean);
    if (!assignees.length) return error("Pick at least one person.", 400, env, request);
    const area = AREA_BY_KEY[String(b.area || "")] ? String(b.area) : "";
    // auto_match: use the area's default trigger unless the caller overrides,
    // and only when auto-complete is on (default on when an area is linked).
    const autoMatch = b.autoComplete === false ? "" : (b.autoMatch != null ? String(b.autoMatch) : ((AREA_BY_KEY[area] || {}).auto || ""));
    const now = new Date().toISOString();
    const dueTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.dueTime || "") ? b.dueTime : "17:00";
    const id = String(b.id || "") || crypto.randomUUID();
    const existing = b.id ? await env.DB.prepare("SELECT created_at, created_by FROM admin_tasks WHERE tenant_id=? AND id=?").bind(tid, id).first() : null;
    const category = b.category != null ? String(b.category).trim().slice(0, 40) : "";
    await env.DB.prepare(`INSERT INTO admin_tasks
      (id, tenant_id, title, detail, assignees, recurrence, due_time, due_dow, due_dom, due_month, due_date, area, auto_match, active, created_by, created_at, updated_at, category)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, detail=excluded.detail, assignees=excluded.assignees,
        recurrence=excluded.recurrence, due_time=excluded.due_time, due_dow=excluded.due_dow, due_dom=excluded.due_dom,
        due_month=excluded.due_month, due_date=excluded.due_date, area=excluded.area, auto_match=excluded.auto_match,
        active=excluded.active, updated_at=excluded.updated_at, category=excluded.category`)
      .bind(id, tid, title, String(b.detail || "").slice(0, 2000), JSON.stringify(assignees), recurrence, dueTime,
        b.dueDow != null ? Number(b.dueDow) : null, b.dueDom != null ? Number(b.dueDom) : null,
        b.dueMonth != null ? Number(b.dueMonth) : null, b.dueDate ? String(b.dueDate).slice(0, 10) : null,
        area, autoMatch, b.active === false ? 0 : 1,
        (existing && existing.created_by) || me, (existing && existing.created_at) || now, now, category).run();
    // Notify newly-assigned people (best effort).
    if (ctx && ctx.waitUntil) ctx.waitUntil(Promise.all(assignees.map(u =>
      sendToUser(env, tid, u, { title: "New task assigned", body: title, url: "/my-tasks.html", tag: "task" }).catch(() => {}))));
    return json({ ok: true, id }, {}, env, request);
  }

  // ── Admin: delete a task (+ its completion rows) ──────────────────────────
  if (sub === "/delete" && method === "POST") {
    if (!(await isFull())) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    await env.DB.prepare("DELETE FROM admin_tasks WHERE tenant_id=? AND id=?").bind(tid, id).run();
    await env.DB.prepare("DELETE FROM admin_task_done WHERE tenant_id=? AND task_id=?").bind(tid, id).run();
    return json({ ok: true }, {}, env, request);
  }

  // ── Admin: grant an area permission to a user (careful — full "Yes") ──────
  if (sub === "/grant" && method === "POST") {
    if (!(await isFull())) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const username = String(b.username || "").trim();
    const permission = String(b.permission || "").trim();
    if (!username || !AREA_BY_KEY[permission] || !permission) return error("username and a valid area permission are required.", 400, env, request);
    await env.DB.prepare(
      "INSERT INTO user_permissions (username, permission, value, tenant_id) VALUES (?,?,?,?) " +
      "ON CONFLICT(username, permission) DO UPDATE SET value=excluded.value"
    ).bind(username, permission, 1, tid).run();
    return json({ ok: true, note: "Granted. The user must log out and back in for it to take effect." }, {}, env, request);
  }

  return error("Unknown tasks route", 404, env, request);
}

// ── Daily reminder push (called from the cron) ───────────────────────────────
// Once a day (~08:00 London), push each user who still has outstanding tasks.
export async function sweepTaskReminders(env, now = new Date()) {
  const lonHour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).replace(/\D/g, "")) || 0;
  if (lonHour !== 8) return { ran: false, reason: "not-8am" };
  const today = lonYMD(now);
  let tenants = [];
  try { tenants = ((await env.DB.prepare("SELECT DISTINCT tenant_id FROM admin_tasks WHERE active=1").all()).results || []).map(r => r.tenant_id); }
  catch { return { ran: false, reason: "no-table" }; }
  const out = [];
  for (const tid of tenants) {
    const key = `tasks:reminded:${tid}`;
    let slots = [];
    try { const row = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first(); if (row && row.value) slots = JSON.parse(row.value) || []; } catch {}
    if (slots.includes(today)) { out.push({ tid, skipped: true }); continue; }
    const { results: rows } = await env.DB.prepare("SELECT * FROM admin_tasks WHERE tenant_id=? AND active=1").bind(tid).all();
    // Sent only when something is NEW or DUE for that person (29 Dec 2026) — it used
    // to go every morning to anyone with anything outstanding, however old. A task
    // counts when it was added since yesterday morning, is due today, or went
    // overdue since yesterday morning (one nudge, not one a day). "Reply to email"
    // tasks are left out: the email sync tells their owner itself.
    const perUser = {};
    const doneMap = await loadDoneMap(env, tid);
    const since = now.getTime() - 24 * 3600 * 1000;
    for (const t of rows || []) {
      if ((t.category || "") === "Emails") continue;
      for (const u of parseAssignees(t)) {
        const st = await statusFor(env, tid, t, u, now, doneMap || undefined);
        if (st.done) continue;
        const due = Date.parse(st.dueAt) || 0;
        const isNew = (Date.parse(t.created_at || "") || 0) >= since;
        const dueToday = !!due && lonYMD(new Date(due)) === today;
        const justLate = !!due && due < now.getTime() && due >= since;
        if (!isNew && !dueToday && !justLate) continue;
        const c = perUser[u] = perUser[u] || { fresh: 0, today: 0, late: 0 };
        if (dueToday) c.today++; else if (justLate) c.late++; else c.fresh++;
      }
    }
    const say = (n, word) => n ? `${n} ${word}` : "";
    for (const [u, c] of Object.entries(perUser)) {
      const body = [say(c.today, "due today"), say(c.late, "now overdue"), say(c.fresh, "new")].filter(Boolean).join(" · ");
      await sendToUser(env, tid, u, { title: "Your tasks", body, url: "/my-tasks.html", tag: "tasks-daily" }).catch(() => {});
    }
    slots.push(today); slots = slots.slice(-14);
    await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, key, JSON.stringify(slots)).run();
    out.push({ tid, reminded: Object.keys(perUser).length });
  }
  return { ran: true, tenants: out };
}
