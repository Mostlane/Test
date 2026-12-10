// Daily Labour → Job costing → Weekly payroll.  Mounted at /labour.
//
// WHAT THIS IS (see the design brief + the mock-up):
//   Each morning the office confirms the PREVIOUS day's labour per engineer,
//   cross-checked against data we already hold (SiteLog sign-ins, job-app status
//   taps, the van tracker, a home-postcode route estimate) — never self-reported.
//   The confirmed day (`labour_days`) is the source of truth for job costing and
//   for the weekly payroll sheet the DIRECTORS approve. On approval the locked
//   sheet is handed to the office (Joanna) to run payroll.
//
// ROLES (gated server-side):
//   - capture  (perms.LabourLog or FullAccess): log + confirm days, calendar,
//     people — but NO money shown.
//   - director (perms.FullAccess = Jamie/Greg/Joe): everything incl. costs,
//     the weekly review/approve, reports, and the approved payroll.
//   Money is DIRECTORS-ONLY here (FullAccess), deliberately stricter than the
//   portal-wide canSeeMoney() which also lets office staff see money.
//
// INTEGRITY:
//   - Field: a day with coverage (SiteLog site OR tracked van) and no sign-out is
//     HELD (unpaid) until accounted for; no coverage falls to an ESTIMATED day
//     (job taps + route estimate), paid+flagged, never held.
//   - Office clock: a shift not stopped that day auto-stops at the assumed finish
//     (flagged); a next-morning clock-out is flagged retrospective (see office.js
//     integration — Phase 5).
//
// Storage: tables `labour_days` + `labour_week` (self-migrating), config in
// app_config `labour:cfg:<tid>`. Rates are READ from the existing engineer
// timesheet config (engts:cfg) — this module never becomes a second rate store.
import { json, error, corsHeaders } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { tenantDB } from "../lib/tenantdb.js";
import { onceMigration } from "../lib/once.js";
import { ratesMap } from "./costing.js";             // read-only rate lookup (engts:cfg + profile) — never a 2nd rate store
import { approvedLeaveInRange } from "./holidays.js"; // overlay approved leave so a day off isn't chased

const CFG_KEY = tid => `labour:cfg:${tid}`;

const DEFAULT_CFG = {
  fuelCompanyPerMile: 0.50,   // 🚐 company van — cost to us
  fuelAllowancePerMile: 0.45, // 💷 own vehicle — allowance paid to them
  lunchMins: 30,
  lunchAfterMins: 360,        // deduct lunch on days >= 6h
  capMins: 30,                // "capped 30m each way" rule — per-leg cap
  hq: "PO15 5RQ",
  categories: [               // job-costing split (office-editable)
    { id: "project",    name: "Projects" },
    { id: "coopM",      name: "Co-op Monthly" },
    { id: "elsM",       name: "ELS Monthly" },
    { id: "compliance", name: "Compliance" },
    { id: "reactive",   name: "Reactive" },
  ],
  pins: [],                   // usernames pinned to always appear on the log
  payRules: {},               // { username: "door" | "capped" | "onsite" } (default "door")
  officeAutoStopHour: 18,     // London hour an un-stopped office shift auto-stops at
  emailDow: 1,                // Monday
  emailTime: "08:00",         // London — director weekly email
};

const PAY_RULES = ["door", "capped", "onsite"];

async function ensureTables__raw(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_days (
    id TEXT PRIMARY KEY, tenant_id INTEGER, day TEXT, username TEXT,
    status TEXT, pay_rule TEXT, data TEXT,
    confirmed_by TEXT, confirmed_at TEXT, updated_at TEXT )`).run();
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_labour_days_day ON labour_days (tenant_id, day)").run(); } catch {}
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_week (
    id TEXT PRIMARY KEY, tenant_id INTEGER, week_start TEXT,
    status TEXT, data TEXT,
    approved_by TEXT, approved_at TEXT, run_by TEXT, run_at TEXT, updated_at TEXT )`).run();
}
const ensureTables = onceMigration(ensureTables__raw);

function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }

async function getCfg(env, tid) {
  const db = tenantDB(env, tid);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, CFG_KEY(tid)).first();
  const stored = row && row.value ? safeParse(row.value) : null;
  const cfg = Object.assign({}, DEFAULT_CFG, stored || {});
  cfg.categories = (stored && Array.isArray(stored.categories)) ? stored.categories : DEFAULT_CFG.categories;
  cfg.pins = Array.isArray(cfg.pins) ? cfg.pins : [];
  cfg.payRules = cfg.payRules && typeof cfg.payRules === "object" ? cfg.payRules : {};
  return cfg;
}
async function saveCfg(env, tid, cfg) {
  const db = tenantDB(env, tid);
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, CFG_KEY(tid), JSON.stringify(cfg)).run();
  return cfg;
}

// London yyyy-mm-dd for a Date (default now).
function londonDay(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = t => p.find(x => x.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
// Monday (yyyy-mm-dd) of the week containing a yyyy-mm-dd string.
function mondayOf(dayStr) {
  const d = new Date(dayStr + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // 0 = Monday
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

// ── Pay calculation from a confirmed day (used by costing + payroll later). ──
// `day` = { stops:[{kind,site,code,cat,arrive,leave,legMi,legMin,siteLog}],
//           leftHome, gotHome, homeLeg:{legMi,legMin}, fuel:"company"|"allowance" }
// rate = { rate:Number, rateType:"hour"|"day" }  (read from engts:cfg)
function toMin(t) { if (!t || !/^\d\d:\d\d$/.test(t)) return null; const [h, m] = t.split(":").map(Number); return h * 60 + m; }
function computeDay(day, payRule, rate, cfg) {
  let onSite = 0, other = 0, travelMin = 0, miles = 0;
  const stops = Array.isArray(day.stops) ? day.stops : [];
  stops.forEach(s => {
    travelMin += s.legMin || 0; miles += s.legMi || 0;
    const a = toMin(s.arrive), l = toMin(s.leave);
    if (a != null && l != null) { if (s.kind === "site") onSite += Math.max(0, l - a); else other += Math.max(0, l - a); }
  });
  const homeLeg = day.homeLeg || {}; travelMin += homeLeg.legMin || 0; miles += homeLeg.legMi || 0;
  const lh = toMin(day.leftHome), gh = toMin(day.gotHome);
  const dd = (lh != null && gh != null) ? gh - lh : null;
  const firstLeg = (stops[0] && stops[0].legMin) || 0, lastLeg = homeLeg.legMin || 0;
  const internal = Math.max(0, travelMin - firstLeg - lastLeg);
  const rule = PAY_RULES.includes(payRule) ? payRule : "door";
  let base = null;
  if (rule === "onsite") base = onSite + other;
  else if (rule === "capped") base = onSite + other + internal + Math.min(cfg.capMins, firstLeg) + Math.min(cfg.capMins, lastLeg);
  else base = dd; // door-to-door
  const lunch = (base != null && base >= cfg.lunchAfterMins) ? cfg.lunchMins : 0;
  const paid = base != null ? base - lunch : null;
  const fuelRate = day.fuel === "allowance" ? cfg.fuelAllowancePerMile : cfg.fuelCompanyPerMile;
  const fuel = miles * fuelRate;
  let pay = null;
  if (rate && rate.rateType === "day") pay = rate.rate || 0;
  else if (rate) pay = paid != null ? (paid / 60) * (rate.rate || 0) : null;
  return { onSite, other, travelMin, miles, dd, paid, lunch, fuel, pay, rule };
}

// Strip money fields from a day for the capture (non-director) role.
function stripMoney(dayOut) {
  if (!dayOut) return dayOut;
  const c = dayOut.computed;
  if (c) { delete c.fuel; delete c.pay; }
  if (dayOut.rate) delete dayOut.rate;
  return dayOut;
}

function dayId(dayStr, username) { return `${dayStr}:${String(username).toLowerCase()}`; }

async function getStoredDays(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day=?").bind(tid, dayStr).all()).results || [];
  return rows.map(shapeDay);
}
function shapeDay(row) {
  return {
    id: row.id, day: row.day, username: row.username, status: row.status,
    payRule: row.pay_rule, confirmedBy: row.confirmed_by, confirmedAt: row.confirmed_at,
    updatedAt: row.updated_at, ...(safeParse(row.data) || {}),
  };
}

// Active field engineers (+ anyone pinned) — the roster the day is built for.
async function listEngineers(env, tid, cfg) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT username, first_name, last_name, status, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  const pins = new Set((cfg.pins || []).map(x => String(x).toLowerCase()));
  const out = [];
  for (const r of rows) {
    if (String(r.status || "Active").toLowerCase() === "disabled") continue;
    let prof = {}; try { prof = JSON.parse(r.profile || "{}") || {}; } catch {}
    const staffType = prof.staffType || "field";
    const isField = staffType !== "office" && staffType !== "client";
    if (!isField && !pins.has(String(r.username).toLowerCase())) continue;
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ") || r.username;
    out.push({ username: r.username, name, role: staffType === "office" ? "Office" : (staffType === "client" ? "Client" : "Field"), staffType });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/* ────────────────────────────────────────────────────────────────────────────
   Build the day's roster (active field engineers + pinned) as blank days ready
   to capture, with approved leave overlaid. A stored (already confirmed) day
   always wins over this auto build (merged in the /day handler).
   PHASE 1b will PREFILL stops/times from the data we already hold:
     • SiteLog visits for the day  → on-site stops (🛰)
     • job_time_segments taps      → on-site stops where no SiteLog (📍)
     • van tracker (VelocityFleet) → home-to-home for van drivers (🚐)
     • home-postcode route estimate (GOOGLE_MAPS_KEY / postcodes.io) → travel (🗺)
──────────────────────────────────────────────────────────────────────────── */
async function buildDaysFromSources(env, tid, dayStr, cfg) {
  const engineers = await listEngineers(env, tid, cfg);
  let leave = {};
  try { leave = await approvedLeaveInRange(env, tid, dayStr, dayStr); } catch {}
  const pinned = new Set((cfg.pins || []).map(x => String(x).toLowerCase()));
  return engineers.map(e => {
    const off = leave[e.username] && leave[e.username][dayStr];
    return {
      day: dayStr, username: e.username, name: e.name, role: e.role,
      status: off ? "off" : "open",
      payRule: cfg.payRules[e.username] || "door",
      pinned: pinned.has(String(e.username).toLowerCase()),
      stops: [], leftHome: "", gotHome: "", homeLeg: {}, fuel: "company",
      sources: {}, leave: off || null, ev: {}, auto: true,
    };
  });
}

export async function handle(request, env, ctx, url, sess) {
  if (!sess) return error("Not authenticated", 401, env, request);
  const tid = sess.tenantId, me = sess.user.username;
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/labour(?=\/|$)/, "") || "/";
  const q = url.searchParams;
  await ensureTables(env);

  const perms = await permissionsFor(env, tid, me);
  const isDirector = perms.FullAccess === "Yes";
  const canCapture = isDirector || perms.LabourLog === "Yes";
  const canMoney = isDirector; // directors only — stricter than portal canSeeMoney
  if (!canCapture) return error("Labour log access required", 403, env, request);

  const reply = (o, code = 200) => json(o, { status: code }, env, request);

  // ── config (read: capture; write: director) ──
  if (sub === "/config") {
    if (method === "GET") {
      const cfg = await getCfg(env, tid);
      if (!canMoney) { const c = Object.assign({}, cfg); delete c.fuelCompanyPerMile; delete c.fuelAllowancePerMile; return reply({ ok: true, config: c, canMoney }); }
      return reply({ ok: true, config: cfg, canMoney });
    }
    if (method === "POST") {
      if (!isDirector) return error("Directors only", 403, env, request);
      const b = await request.json().catch(() => ({}));
      const next = Object.assign(await getCfg(env, tid), b || {});
      await saveCfg(env, tid, next);
      return reply({ ok: true, config: next });
    }
  }

  // ── a day's labour (built from sources, overlaid with stored/confirmed) ──
  if (sub === "/day" && method === "GET") {
    const dayStr = q.get("date") || londonDay();
    const cfg = await getCfg(env, tid);
    const stored = await getStoredDays(env, tid, dayStr);
    const storedBy = new Map(stored.map(d => [String(d.username).toLowerCase(), d]));
    const built = await buildDaysFromSources(env, tid, dayStr, cfg);
    const days = [];
    for (const b of built) { const s = storedBy.get(String(b.username).toLowerCase()); days.push(s || b); storedBy.delete(String(b.username).toLowerCase()); }
    for (const s of storedBy.values()) days.push(s); // confirmed days with no auto-build row
    let rates = {}; try { rates = await ratesMap(env, tid); } catch {}
    for (const d of days) {
      const rule = d.payRule || cfg.payRules[d.username] || "door";
      d.payRule = rule;
      d.name = d.name || d.username;
      d.computed = computeDay(d, rule, rates[d.username], cfg);
      d.rate = rates[d.username] || null;
    }
    const out = days.map(d => canMoney ? d : stripMoney(d));
    return reply({ ok: true, date: dayStr, days: out, canMoney });
  }

  // ── confirm / edit one person's day ──
  if (sub === "/day" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const dayStr = b.date, username = b.username;
    if (!dayStr || !username) return error("date and username required", 400, env, request);
    const cfg = await getCfg(env, tid);
    const payRule = PAY_RULES.includes(b.payRule) ? b.payRule : (cfg.payRules[username] || "door");
    const dayData = b.day || {};
    const now = new Date().toISOString();
    const id = dayId(dayStr, username);
    const db = tenantDB(env, tid);
    // Non-directors may not post money fields — recompute server-side from rate anyway.
    const payload = { stops: dayData.stops || [], leftHome: dayData.leftHome || "", gotHome: dayData.gotHome || "",
      homeLeg: dayData.homeLeg || {}, fuel: dayData.fuel || "company", sources: dayData.sources || {},
      matchTo: dayData.matchTo || null, ev: dayData.ev || {} };
    await db.prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`)
      .bind(id, tid, dayStr, username, b.status || "ok", payRule, JSON.stringify(payload), me, now, now).run();
    return reply({ ok: true, id });
  }

  // ── apprentice / mate match: copy a lead engineer's day onto someone else ──
  if (sub === "/day/match" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const dayStr = b.date, lead = b.lead, mate = b.mate;
    if (!dayStr || !lead || !mate) return error("date, lead and mate required", 400, env, request);
    const db = tenantDB(env, tid);
    const leadRow = await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, dayId(dayStr, lead)).first();
    if (!leadRow) return error("Lead engineer's day isn't confirmed yet", 400, env, request);
    const cfg = await getCfg(env, tid);
    const leadDay = shapeDay(leadRow);
    const payRule = cfg.payRules[mate] || "door";
    const now = new Date().toISOString();
    const payload = { stops: (leadDay.stops || []).map(s => Object.assign({}, s)), leftHome: leadDay.leftHome || "",
      gotHome: leadDay.gotHome || "", homeLeg: Object.assign({}, leadDay.homeLeg || {}), fuel: "company",
      sources: {}, matchTo: lead, ev: { matched: true } };
    await db.prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`)
      .bind(dayId(dayStr, mate), tid, dayStr, mate, "matched", payRule, JSON.stringify(payload), me, now, now).run();
    return reply({ ok: true, matched: mate, to: lead });
  }
  if (sub === "/day/unmatch" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!b.date || !b.username) return error("date and username required", 400, env, request);
    const db = tenantDB(env, tid);
    await db.prepare("DELETE FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, dayId(b.date, b.username)).run();
    return reply({ ok: true });
  }

  // ── weekly sheet (director review + approve) ──
  if (sub === "/week" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const weekStart = mondayOf(q.get("week") || londonDay());
    const db = tenantDB(env, tid);
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    // Aggregation of field + office figures is Phase 5 — return stored state for now.
    return reply({ ok: true, weekStart, week: wk ? Object.assign({ status: wk.status }, safeParse(wk.data) || {}) : { status: "open" } });
  }
  if (sub === "/week/approve" && method === "POST") {
    if (!isDirector) return error("Directors only", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const weekStart = mondayOf(b.week || londonDay());
    const now = new Date().toISOString();
    const db = tenantDB(env, tid);
    await db.prepare(`INSERT INTO labour_week (id,tenant_id,week_start,status,data,approved_by,approved_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status='approved', data=excluded.data, approved_by=excluded.approved_by, approved_at=excluded.approved_at, updated_at=excluded.updated_at`)
      .bind(weekStart, tid, weekStart, "approved", JSON.stringify(b.sheet || {}), me, now, now).run();
    // TODO Phase 5: notify the office (sendToUser) that the locked sheet is ready.
    return reply({ ok: true, weekStart, status: "approved" });
  }

  // ── approved payroll (capture CAN see — but only once approved) ──
  if (sub === "/payroll" && method === "GET") {
    const weekStart = mondayOf(q.get("week") || londonDay());
    const db = tenantDB(env, tid);
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    if (!wk || wk.status === "open") return reply({ ok: true, weekStart, status: "open", sheet: null });
    return reply({ ok: true, weekStart, status: wk.status, sheet: safeParse(wk.data) || {}, approvedBy: wk.approved_by, approvedAt: wk.approved_at, runBy: wk.run_by, runAt: wk.run_at });
  }
  if (sub === "/payroll/run" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const weekStart = mondayOf(b.week || londonDay());
    const now = new Date().toISOString();
    const db = tenantDB(env, tid);
    await db.prepare("UPDATE labour_week SET status='run', run_by=?, run_at=?, updated_at=? WHERE tenant_id=? AND id=? AND status='approved'")
      .bind(me, now, now, tid, weekStart).run();
    return reply({ ok: true, weekStart, status: "run" });
  }

  return error("Not found: " + sub, 404, env, request);
}
