// Holidays — full port of the `mostlane-holidays` Worker.
//
// CHANGES vs the original standalone Worker:
//   • HOLIDAYS_KV `holiday:<id>`            -> D1 table `holidays`
//   • HOLIDAYS_KV `system:<...>`            -> D1 table `holiday_system_days`
//   • HOLIDAY_CONFIG_KV `allowance:<y>:<u>` -> D1 table `holiday_allowance`
//   • HOLIDAY_CONFIG_KV `config|bankholidays|shutdown:<year>` -> D1 `app_config`
//   • HOLIDAY_LOG_KV                        -> D1 table `holiday_log`
//   • USERS_KV `all_users`                  -> D1 `users` (status = 'Active')
//
// All allowance/accrual maths, validation and admin gating are preserved
// exactly. Identity comes ONLY from the verified session token (role derived
// from permissions). The legacy X-User / X-Role headers are ignored.
//
// NOTE: holiday-config.html is a dead/broken page (posts to a non-existent
// /holiday/config and sends the wrong role) — superseded by holiday-admin.html.
// Not reproduced here; flagged for removal.

import { corsHeaders } from "../lib/http.js";
import { requireSession, permissionsFor, canSeeMoney } from "../lib/auth.js";
import { tenantDB, resolveTenantId } from "../lib/tenantdb.js";
import { sendToUser, sendToPermission, resolveNotificationsByTag, remindPermission } from "./push.js";

// ── Shared: approved leave as per-day markers ────────────────────────────────
// Used by the engineer timesheet + the SLA scheduler so an approved holiday
// automatically appears on both. Expands each approved booking's start→end
// range into individual dates within [from,to]. `username` optional (one user).
// Returns { username: { "YYYY-MM-DD": { type, half } } }.
export async function approvedLeaveInRange(env, tid, from, to, username) {
  const out = {};
  try {
    const sql = "SELECT username, start_date, end_date, type, half FROM holidays " +
      "WHERE tenant_id=? AND status='Approved' AND start_date<=? AND end_date>=?" + (username ? " AND username=?" : "");
    const binds = username ? [tid, to, from, username] : [tid, to, from];
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    for (const r of results || []) {
      if (!r.start_date || !r.end_date) continue;
      let d = new Date(r.start_date + "T12:00:00Z");
      const end = new Date(r.end_date + "T12:00:00Z");
      let guard = 0;
      while (d <= end && guard++ < 400) {
        const ds = d.toISOString().slice(0, 10);
        if (ds >= from && ds <= to) (out[r.username] = out[r.username] || {})[ds] = { type: r.type || "Holiday", half: r.half || "" };
        d.setUTCDate(d.getUTCDate() + 1);
      }
    }
  } catch (e) { if (env.__labourStrict) throw e; /* fail soft → no leave overlay */ }
  return out;
}

// ── Jobs booked for a person within a leave range ────────────────────────────
// Used to WARN the admin before approving a holiday: if the person already has
// SLA jobs scheduled on any of those days, list them so the office can move /
// reassign them (or decide to approve anyway). Reads the live sla_jobs table via
// sla.js (dynamic import avoids any top-level import cycle). Includes hidden
// project drip-series days (a booked-but-unreleased job is exactly what the
// office needs warning about) — it does NOT go through the release filter.
// Returns [{ id, ref, date, status, site }], soonest first.
const _hNormId = s => (s || "").toLowerCase().replace(/\s+/g, ".").trim();
const _hFinished = new Set(["complete", "closed", "invoiced", "cancelled"]);
export async function jobsBookedInLeaveRange(env, tid, username, start, end) {
  if (!username || !start || !end) return [];
  try {
    const { listJobs } = await import("./sla.js");
    const eid = _hNormId(username);
    const all = await listJobs(env, tid);
    const out = [];
    for (const j of all) {
      const assigned = Array.isArray(j.assignedEngineers) ? j.assignedEngineers : [];
      if (!assigned.some(a => _hNormId(a) === eid)) continue;
      // this engineer's own scheduled slot, else the shared top-level slot
      const es = (j.engSchedule && j.engSchedule[eid]) || {};
      const sched = es.scheduledAt || j.scheduledAt;
      if (!sched) continue;
      let day;
      try { day = new Date(sched).toISOString().slice(0, 10); } catch { continue; }
      if (day < start || day > end) continue;
      // this engineer's own status on a multi-engineer job, else the shared one
      const engStatus = (j.engStatus && j.engStatus[eid] && j.engStatus[eid].status) || j.status || "";
      if (_hFinished.has(String(engStatus).toLowerCase())) continue;
      out.push({
        id: j.id,
        ref: j.helpdeskRef || j.ref || j.title || "Job",
        date: day,
        status: engStatus || "Scheduled",
        site: j.siteName || ""
      });
    }
    out.sort((a, b) => a.date.localeCompare(b.date));
    return out;
  } catch { return []; }
}

// Bank-holiday + company-shutdown dates within [from,to] as
// { "YYYY-MM-DD": { label, kind:"bank"|"shutdown" } }. Reads the per-year
// app_config the holiday admin maintains. Company-wide (not per user) — used to
// mark bank holidays on the timesheet (a 0-hour marker, not paid leave).
export async function bankHolidaysInRange(env, tid, from, to) {
  const out = {};
  try {
    const years = new Set();
    for (const d of [from, to]) if (d) years.add(String(d).slice(0, 4));
    for (const y of years) {
      for (const [key, kind] of [[`holiday:bankholidays:${y}`, "bank"], [`holiday:shutdown:${y}`, "shutdown"]]) {
        const row = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first();
        if (!row || !row.value) continue;
        let arr = []; try { arr = JSON.parse(row.value) || []; } catch {}
        for (const b of arr) {
          const date = b && b.date;
          if (date && date >= from && date <= to)
            out[date] = { label: b.label || (kind === "shutdown" ? "Company Shutdown" : "Bank Holiday"), kind };
        }
      }
    }
  } catch (e) { if (env.__labourStrict) throw e; /* fail soft → no markers */ }
  return out;
}

// Daily re-nudge to holiday admins about requests still Pending. Push-only (the
// outstanding bell alert already exists). Called once a day from the cron.
export async function remindPendingHolidays(env, tid = 1) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, username, start_date, end_date FROM holidays WHERE tenant_id=? AND status='Pending'"
    ).bind(tid).all();
    const rows = results || [];
    if (!rows.length) return;
    for (const r of rows) {
      await remindPermission(env, tid, ["FullAccess", "HolidayAdmin"], {
        title: "Holiday still awaiting approval",
        body: `${r.username}'s request (${r.start_date} → ${r.end_date}) hasn't been actioned yet.`,
        url: "/holiday-admin.html", tag: "holiday-admin:" + r.id
      }).catch(() => {});
    }
  } catch { /* best-effort */ }
}

export async function handle(request, env, ctx, url, sess) {
  const headers = corsHeaders(env, request);
  // Tenant is always server-derived (session, or request host for the
  // not-yet-reached public case) — NEVER from the X-User header or the body.
  const tenantId = sess ? sess.tenantId : await resolveTenantId(env, request);
  const db = tenantDB(env, tenantId);
  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
  const text = (msg, status = 200) => new Response(msg, { status, headers });

  const path = url.pathname;
  const method = request.method.toUpperCase();

  // ── Identity: ALWAYS the verified session — never a request header ─────────
  // (The old X-User / X-Role headers let any logged-in caller name themselves
  // an admin. They are ignored entirely now; role comes from permissions.)
  let user = null;
  let role = "Engineer";
  {
    const s = sess || await requireSession(env, request);
    if (s) {
      user = s.user.username;
      const perms = await permissionsFor(env, tenantId, user);
      role = (perms.FullAccess === "Yes" || perms.HolidayAdmin === "Yes") ? "Admin" : "Engineer";
    }
  }
  if (!user) return text("Unauthorised", 401);

  const year = getYear(url);
  const isAdmin = ["Admin", "Director"].includes(role);

  // ─── app_config helpers ──────────────────────────────────────────
  async function cfgGet(key) {
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = ?").bind(db.tenantId, key).first();
    return row ? JSON.parse(row.value) : null;
  }
  async function cfgPut(key, val) {
    await db.prepare(
      "INSERT INTO app_config (tenant_id, key, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(db.tenantId, key, JSON.stringify(val)).run();
  }

  async function getYearConfig() { return (await cfgGet(`holiday:config:${year}`)) || { defaultAllowance: 28 }; }
  async function getDefaultAllowance() { return Number((await getYearConfig()).defaultAllowance ?? 28); }
  async function getBankHolidays() { return (await cfgGet(`holiday:bankholidays:${year}`)) || []; }
  async function getShutdownDays() { return (await cfgGet(`holiday:shutdown:${year}`)) || []; }

  // Returns { allowance, exact }. `exact` = the stored figure is the final
  // entitlement for the year (a manual override) and must NOT be pro-rated;
  // otherwise `allowance` is the full annual figure (pro-rated on read).
  async function getUserAllowance(username) {
    const row = await db.prepare(
      "SELECT allowance, exact FROM holiday_allowance WHERE tenant_id = ? AND year = ? AND username = ?"
    ).bind(db.tenantId, year, username).first();
    if (row && Number.isFinite(Number(row.allowance))) return { allowance: Number(row.allowance), exact: !!row.exact };
    return { allowance: await getDefaultAllowance(), exact: false };
  }

  async function listAllowancesMap() {
    const { results } = await db.prepare(
      "SELECT username, allowance, exact FROM holiday_allowance WHERE tenant_id = ? AND year = ?"
    ).bind(db.tenantId, year).all();
    const out = {};
    for (const r of results || []) if (Number.isFinite(Number(r.allowance))) out[r.username] = { allowance: Number(r.allowance), exact: !!r.exact };
    return out;
  }

  // Employment start dates (users.profile.startDate, "YYYY-MM-DD"). No date = not
  // a new starter as far as entitlement goes, so existing staff + the
  // Timetastic-imported part-year figures are never touched by the pro-rata below.
  async function getUserStart(username) {
    const row = await db.prepare(
      "SELECT json_extract(profile,'$.startDate') AS sd FROM users WHERE tenant_id = ? AND username = ?"
    ).bind(db.tenantId, username).first();
    return (row && row.sd) || null;
  }
  async function listUserStarts() {
    const { results } = await db.prepare(
      "SELECT username, json_extract(profile,'$.startDate') AS sd FROM users WHERE tenant_id = ?"
    ).bind(db.tenantId).all();
    const out = {};
    for (const r of results || []) if (r.username && r.sd) out[r.username] = r.sd;
    return out;
  }

  // First-year PRO-RATA. The stored allowance is the FULL annual entitlement; a
  // new starter earns only the part of the holiday year (1 Jan–31 Dec) they are
  // employed for, "to the nearest half day… holiday accrues evenly from day to
  // day" (the employment contract). ONLY the join year is reduced — later years
  // get the full allowance, and no start date (or a start on/before 1 Jan) = no
  // change. Returns the entitlement for `yr`.
  function proRataAllowance(base, startISO, yr) {
    if (!Number.isFinite(base) || base <= 0 || base >= 365) return base;   // 0 / the 999 "unlimited" owner sentinel — never pro-rate
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(startISO || ""));
    if (!m) return base;
    if (Number(m[1]) !== yr) return base;                 // only the year they joined
    const DAY = 86400000;
    const startMs = Date.UTC(yr, Number(m[2]) - 1, Number(m[3]));
    if (startMs <= Date.UTC(yr, 0, 1)) return base;        // employed the whole year
    const yearEnd = Date.UTC(yr, 11, 31);
    const daysInYear = Math.round((yearEnd - Date.UTC(yr, 0, 1)) / DAY) + 1;   // 365 / 366
    const daysEmployed = Math.round((yearEnd - startMs) / DAY) + 1;            // start … 31 Dec
    return Math.round((base * daysEmployed / daysInYear) * 2) / 2;             // nearest half day
  }

  async function getActiveUsers() {
    const { results } = await db.prepare(
      "SELECT username FROM users WHERE tenant_id = ? AND status = 'Active'"
    ).bind(db.tenantId).all();
    return (results || []).map(r => r.username).filter(Boolean);
  }
  // Blocked / archived / disabled staff (anything that isn't Active/blank) — hidden
  // by default, shown in Holiday Admin behind the "Show archived staff" toggle so
  // a leaver's booked leave and balance can still be reviewed.
  async function getInactiveUsers() {
    const { results } = await db.prepare(
      "SELECT username, status FROM users WHERE tenant_id = ? AND COALESCE(status,'') NOT IN ('Active','')"
    ).bind(db.tenantId).all();
    return (results || []).map(r => ({ username: r.username, status: r.status || "Disabled" })).filter(x => x.username);
  }

  async function logAction(requestId, action, by) {
    await db.prepare(
      "INSERT INTO holiday_log (tenant_id, request_id, action, by_user, at) VALUES (?,?,?,?,?)"
    ).bind(db.tenantId, requestId, action, by, new Date().toISOString()).run();
  }

  // Other live (not Cancelled/Rejected) bookings for this person whose dates
  // overlap [start,end]. Used to WARN (never block — Jamie's rule) when a new or
  // approved booking clashes with one already on the calendar, so a duplicate
  // like the Timetastic-import-vs-manual-re-entry can't slip in unnoticed.
  async function overlappingBookings(username, start, end, excludeId) {
    const binds = [db.tenantId, username, end, start];
    let sql = "SELECT id, start_date, end_date, days, type, status FROM holidays " +
      "WHERE tenant_id=? AND username=? AND status NOT IN ('Cancelled','Rejected') " +
      "AND start_date<=? AND end_date>=?";
    if (excludeId) { sql += " AND id<>?"; binds.push(excludeId); }
    const { results } = await db.prepare(sql).bind(...binds).all();
    return (results || []).map(r => ({ id: r.id, start: r.start_date, end: r.end_date, days: r.days, type: r.type, status: r.status }));
  }
  const overlapWarning = (clashes) => clashes.length
    ? `⚠ Overlaps ${clashes.length} existing booking${clashes.length === 1 ? "" : "s"} on the calendar: ` +
      clashes.map(c => `${c.start}${c.end !== c.start ? "→" + c.end : ""} (${c.status})`).join(", ")
    : null;

  // Idempotently create per-user bank-holiday / shutdown rows (preserves worked
  // state). Bulk version: ONE select to find what's missing, ONE batch to insert
  // it — the old per-day-per-user awaited INSERTs made admin pages take ~30s.
  async function ensureSystemDaysBulk(usernames) {
    if (!usernames.length) return;
    const [bank, shut] = await Promise.all([getBankHolidays(), getShutdownDays()]);
    if (!bank.length && !shut.length) return;
    const { results } = await db.prepare(
      "SELECT kind, date, username FROM holiday_system_days WHERE tenant_id = ? AND year = ?"
    ).bind(db.tenantId, year).all();
    const have = new Set((results || []).map(r => `${r.kind}|${r.date}|${r.username}`));
    const now = new Date().toISOString();
    const stmts = [];
    const ins = db.prepare(`
      INSERT INTO holiday_system_days (tenant_id, kind, year, date, username, id, engineer, label, days, category, worked, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 'Deducted', ?)
      ON CONFLICT(kind, year, date, username) DO NOTHING
    `);
    for (const u of usernames) {
      for (const b of bank) {
        if (!b?.date || have.has(`bankholiday|${b.date}|${u}`)) continue;
        stmts.push(ins.bind(db.tenantId, "bankholiday", year, b.date, u, `BH-${year}-${b.date}-${u}`, u, b.label || "Bank Holiday", "BankHoliday", now));
      }
      for (const s of shut) {
        if (!s?.date || have.has(`shutdown|${s.date}|${u}`)) continue;
        stmts.push(ins.bind(db.tenantId, "shutdown", year, s.date, u, `SD-${year}-${s.date}-${u}`, u, s.label || "Company Shutdown", "Shutdown", now));
      }
    }
    if (stmts.length) await db.batch(stmts);
  }
  async function ensureSystemDaysForUser(username) { return ensureSystemDaysBulk([username]); }

  async function listHolidayRequestsForYear() {
    const { results } = await db.prepare("SELECT * FROM holidays WHERE tenant_id = ? AND year = ?").bind(db.tenantId, year).all();
    return (results || []).map(reqOut);
  }
  async function getHolidayById(id) {
    const row = await db.prepare("SELECT * FROM holidays WHERE tenant_id = ? AND id = ?").bind(db.tenantId, id).first();
    return row ? reqOut(row) : null;
  }
  async function listSystemRecordsForYear() {
    const { results } = await db.prepare("SELECT * FROM holiday_system_days WHERE tenant_id = ? AND year = ?").bind(db.tenantId, year).all();
    return (results || []).map(sysOut);
  }

  // The weekday dates a person's APPROVED paid Holiday already covers — used to
  // stop a bank-holiday / shutdown deducting a SECOND day for a day they've
  // already booked as leave (Jamie's "only ever one day's allowance" rule).
  function bookedHolidayDates(all, username) {
    const set = new Set();
    for (const h of all) {
      if (h.username !== username || h.status !== "Approved") continue;
      if (h.type === "Other" || h.type === "Unpaid") continue;   // only paid Holiday occupies the day
      if (!h.start) continue;
      const s = new Date(h.start + "T00:00:00Z"), e = new Date((h.end || h.start) + "T00:00:00Z");
      for (let d = new Date(s); d <= e; d.setUTCDate(d.getUTCDate() + 1)) {
        const wd = d.getUTCDay(); if (wd === 0 || wd === 6) continue;
        set.add(d.toISOString().slice(0, 10));
      }
    }
    return set;
  }
  // One person's usage for the year, with the duplicate-day safeguard + a
  // used-to-date figure + a booked/bank/shutdown breakdown for the wall chart.
  function computeUsage(all, sys, username, allowance, todayISO, startISO) {
    // Booked paid-holiday days, DEDUPED BY CALENDAR DATE. Summing each booking's
    // `days` used to double-count when two approved bookings covered the same day
    // (e.g. a Timetastic import + a manual re-entry). We instead expand every
    // approved paid booking to its weekday dates and charge each date at most
    // once: a full day = 1; a genuine AM+PM split = 1; a lone/duplicate half = ½.
    const dayMap = {};   // "YYYY-MM-DD" -> { full, am, pm, half }
    for (const h of all) {
      if (h.username !== username || h.status !== "Approved") continue;
      if (h.type === "Other" || h.type === "Unpaid") continue;   // only paid Holiday counts
      if (!h.start) continue;
      const isHalf = Number(h.days) === 0.5 && (h.end || h.start) === h.start;
      const s = new Date(h.start + "T00:00:00Z"), e = new Date((h.end || h.start) + "T00:00:00Z");
      for (let d = new Date(s); d <= e; d.setUTCDate(d.getUTCDate() + 1)) {
        const wd = d.getUTCDay(); if (wd === 0 || wd === 6) continue;   // weekdays only, matching `days`
        const di = d.toISOString().slice(0, 10);
        const m = dayMap[di] || (dayMap[di] = { full: false, am: false, pm: false, half: false });
        if (isHalf) { if (h.half === "AM") m.am = true; else if (h.half === "PM") m.pm = true; else m.half = true; }
        else m.full = true;
      }
    }
    let booked = 0, bookedTD = 0;
    for (const di of Object.keys(dayMap)) {
      const m = dayMap[di];
      const v = m.full ? 1 : Math.min(1, (m.am ? 0.5 : 0) + (m.pm ? 0.5 : 0) + (m.half && !m.am && !m.pm ? 0.5 : 0));
      booked += v;
      if (di <= todayISO) bookedTD += v;   // the day has passed → counts to date
    }
    const covered = bookedHolidayDates(all, username);
    let bank = 0, bankTD = 0, shut = 0, shutTD = 0, credited = 0;
    for (const s of sys) {
      if (s.username !== username) continue;
      if (!isWeekdayISO(s.date)) continue;
      if (startISO && (s.date || "") < startISO) continue;   // bank/shutdown day before they joined — not charged
      if (s.worked === true || s.status === "Credited") { credited += (s.days || 1); continue; }
      if (covered.has(s.date)) continue;                // SAFEGUARD: holiday already charged this day
      const passed = (s.date || "") <= todayISO;
      if (s.kind === "shutdown") { shut += (s.days || 1); if (passed) shutTD += (s.days || 1); }
      else { bank += (s.days || 1); if (passed) bankTD += (s.days || 1); }
    }
    const committed = booked + bank + shut - credited;         // full-year commitment (what remaining reflects)
    const usedToDate = bookedTD + bankTD + shutTD - credited;  // consumed so far
    return {
      allowance, booked, bank, shutdown: shut, credited,
      committed, used: committed, usedToDate,
      remaining: Math.round((allowance - committed) * 100) / 100
    };
  }

  // ─── Endpoints ────────────────────────────────────────────

  // POST /holiday/request
  if (path === "/holiday/request" && method === "POST") {
    const body = await request.json();
    const id = `H-${Date.now()}`;
    const start = body.start, end = body.end;
    if (!start || !end) return text("Missing start/end", 400);
    if (new Date(end) < new Date(start)) return text("End before start", 400);
    const note = String(body.notes || "").trim();
    if (!note) return text("Notes (reminder) required", 400);
    // Half days: AM or PM, only for a single-weekday booking; counts as 0.5.
    const half = ["AM", "PM"].includes(body.half) ? body.half : null;
    if (half && start !== end) return text("Half days are for a single day", 400);
    let days = countWeekdaysInclusive(start, end);
    if (days <= 0) return text("No weekdays in range", 400);
    if (half) days = 0.5;
    // Warn (don't block) if this clashes with a booking already on the calendar.
    const clashes = await overlappingBookings(user, start, end, null);
    // A self-employed person has no paid holiday: their time off is recorded as
    // Unpaid whatever was picked, so it shows on the calendar and the scheduler
    // without touching an allowance or pay. ("Other" is left as it is.)
    let reqType = body.type || null, selfEmp = false;
    try {
      const er = await env.DB.prepare("SELECT employment_type FROM users WHERE tenant_id=? AND username=?").bind(tenantId, user).first();
      selfEmp = /self/i.test(String((er && er.employment_type) || ""));
    } catch {}
    if (selfEmp && reqType !== "Other") reqType = "Unpaid";
    await db.prepare(`
      INSERT INTO holidays (tenant_id, id, engineer, username, year, start_date, end_date, days, half, type, notes, status, submitted_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'Pending',?)
    `).bind(db.tenantId, id, user.replace(".", " "), user, year, start, end, days, half, reqType, note, new Date().toISOString()).run();
    await logAction(id, "Submitted", user);
    ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "HolidayAdmin"], {
      title: "Holiday request",
      body: `${user.replace(".", " ")} requested ${days} day(s) off (${start} → ${end}).`,
      url: "/holiday-admin.html", tag: "holiday-admin:" + id, actionable: true
    }, user));
    return json({ success: true, id, warning: overlapWarning(clashes) || undefined,
      note: selfEmp && reqType === "Unpaid" ? "Sent. As you're self-employed this is recorded as unpaid time off." : undefined });
  }

  // POST /holiday/cancel  (engineer self-cancel — Pending or Approved).
  // Cancelling approved leave credits the days back automatically (summary
  // only counts Approved) and surfaces to admins via the Holiday Admin badge.
  if (path === "/holiday/cancel" && method === "POST") {
    const { id } = await request.json();
    if (!id) return text("Missing id", 400);
    const record = await getHolidayById(id);
    if (!record) return text("Not found", 404);
    if (record.username !== user) return text("Forbidden", 403);
    if (!["Pending", "Approved"].includes(record.status))
      return text("Only pending or approved requests can be cancelled", 409);
    const wasApproved = record.status === "Approved";
    // ANTI-CHEAT: an engineer may self-cancel an APPROVED holiday ONLY while it is
    // still wholly in the future. Once it has started (or passed), self-cancelling
    // would flip the whole booking to Cancelled and — because computeUsage counts
    // only Approved days — silently credit the already-taken days back to their
    // allowance (take the day, then cancel it for free). A started/past approved
    // booking must go through an admin (cancel-approved / admin-edit), which is
    // audited and can shorten rather than wipe it. Pending is unrestricted
    // (pending days aren't counted, so there is nothing to claw back).
    if (wasApproved) {
      const todayISO = new Date().toISOString().slice(0, 10);
      const startISO = String(record.start_date || "").slice(0, 10);
      if (startISO && startISO <= todayISO)
        return text("This holiday has already started — ask the office to change or cancel it.", 409);
    }
    await db.prepare(
      "UPDATE holidays SET status='Cancelled', cancelled_by=?, decision_at=?, cancel_note=? WHERE tenant_id=? AND id=?"
    ).bind(user, new Date().toISOString(), wasApproved ? "Approved holiday cancelled by staff member" : null, db.tenantId, id).run();
    await logAction(id, wasApproved ? "Approved holiday cancelled by engineer" : "Cancelled by engineer", user);
    ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "HolidayAdmin"], {
      title: "Holiday cancelled",
      body: `${user.replace(".", " ")} cancelled ${wasApproved ? "an approved" : "a pending"} holiday (${record.start_date} → ${record.end_date}).`,
      url: "/holiday-admin.html", tag: "holiday-admin"
    }, user));
    return json({ success: true, wasApproved });
  }

  // POST /holiday/delete-own  (engineer deletes own Cancelled/Rejected)
  if (path === "/holiday/delete-own" && method === "POST") {
    const { id } = await request.json();
    if (!id) return text("Missing id", 400);
    const record = await getHolidayById(id);
    if (!record) return text("Not found", 404);
    if (record.username !== user) return text("Forbidden", 403);
    if (!["Cancelled", "Rejected"].includes(record.status)) {
      return text("Can only delete cancelled or rejected requests", 409);
    }
    await db.prepare("DELETE FROM holidays WHERE tenant_id=? AND id=?").bind(db.tenantId, id).run();
    await logAction(id, "Deleted by engineer", user);
    return json({ success: true });
  }

  // POST /holiday/cancel-approved  (admin revoke of an approved holiday)
  if (path === "/holiday/cancel-approved" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const { id } = await request.json();
    if (!id) return text("Missing id", 400);
    const record = await getHolidayById(id);
    if (!record) return text("Not found", 404);
    if (record.status !== "Approved") return text("Only approved holidays can be cancelled here", 409);
    await db.prepare(
      "UPDATE holidays SET status='Cancelled', cancelled_by=?, decision_at=?, cancel_note=? WHERE tenant_id=? AND id=?"
    ).bind(user, new Date().toISOString(), "Cancelled by admin after approval", db.tenantId, id).run();
    await logAction(id, "Approval cancelled by admin", user);
    return json({ success: true });
  }

  // POST /holiday/admin-edit  (admin: edit or hard-delete a booking straight
  // from the calendar). Body: { id, action:"update"|"delete", type?, start?,
  // end?, days?, half? }. "update" changes only the fields supplied; "delete"
  // removes the row outright (used to tidy duplicates/mistakes).
  if (path === "/holiday/admin-edit" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const b = await request.json();
    const id = b.id;
    if (!id) return text("Missing id", 400);
    const record = await getHolidayById(id);
    if (!record) return text("Not found", 404);
    if (b.action === "delete") {
      await db.prepare("DELETE FROM holidays WHERE tenant_id=? AND id=?").bind(db.tenantId, id).run();
      await logAction(id, `Deleted by admin (${record.start} → ${record.end})`, user);
      return json({ success: true, deleted: true });
    }
    // update
    const sets = [], vals = [];
    if (b.type != null && ["Holiday", "Unpaid", "Other"].includes(b.type)) { sets.push("type=?"); vals.push(b.type); }
    if (b.start) { sets.push("start_date=?"); vals.push(b.start); sets.push("year=?"); vals.push(Number(String(b.start).slice(0, 4)) || record.year); }
    if (b.end) { sets.push("end_date=?"); vals.push(b.end); }
    if (b.days != null && !Number.isNaN(Number(b.days))) { sets.push("days=?"); vals.push(Number(b.days)); }
    if (b.half !== undefined) { sets.push("half=?"); vals.push(b.half || null); }
    if (!sets.length) return json({ success: true, unchanged: true });
    vals.push(db.tenantId, id);
    await db.prepare(`UPDATE holidays SET ${sets.join(", ")} WHERE tenant_id=? AND id=?`).bind(...vals).run();
    await logAction(id, `Edited by admin (${(b.type || record.type)} · ${(b.start || record.start)} → ${(b.end || record.end)})`, user);
    return json({ success: true });
  }

  // GET /holiday/my
  if (path === "/holiday/my" && method === "GET") {
    await ensureSystemDaysForUser(user);
    const reqs = (await listHolidayRequestsForYear()).filter(h => h.username === user);
    const sys = (await listSystemRecordsForYear()).filter(s => s.username === user);
    const results = [...reqs, ...sys];
    results.sort((a, b) => {
      const da = a.date || a.start || "9999-12-31";
      const db = b.date || b.start || "9999-12-31";
      return da.localeCompare(db);
    });
    return json(results);
  }

  // GET /holiday/summary
  if (path === "/holiday/summary" && method === "GET") {
    await ensureSystemDaysForUser(user);
    const { allowance: baseAllowance, exact } = await getUserAllowance(user);
    const startISO = await getUserStart(user);
    const allowance = exact ? baseAllowance : proRataAllowance(baseAllowance, startISO, year);   // pro-rated in the join year unless an exact override
    const [all, sys, cfg] = await Promise.all([listHolidayRequestsForYear(), listSystemRecordsForYear(), getYearConfig()]);
    const today = new Date().toISOString().slice(0, 10);
    const u = computeUsage(all, sys, user, allowance, today, startISO);
    return json({
      allowance,                          // the entitlement (pro-rated in the join year)
      baseAllowance,                      // the full annual figure
      proRated: allowance !== baseAllowance,
      startDate: startISO || null,
      used: u.usedToDate,                 // headline = used TO DATE
      committed: u.committed,             // full-year commitment
      remaining: u.remaining,
      accrualMode: !!cfg.accrualMode,
      breakdown: { booked: u.booked, bankHolidays: u.bank, shutdown: u.shutdown, usedToDate: u.usedToDate, committed: u.committed }
    });
  }

  // GET /holiday/all  (admin)
  if (path === "/holiday/all" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    return json(await listHolidayRequestsForYear());
  }

  // GET /holiday/calendar?from=&to=  — approved leave per user per day, for the
  // SLA scheduler to overlay who's off. Any logged-in office user may read it.
  // NB scoped to requests that carry from/to — the holiday-admin WALL CHART also
  // hits /holiday/calendar but with ?year=&month= and expects a different shape
  // ({daysInMonth, engineers}); that request falls through to the handler below.
  if (path === "/holiday/calendar" && method === "GET" && (url.searchParams.has("from") || url.searchParams.has("to"))) {
    if (!sess) return text("Not authenticated", 401);
    // Everyone's time off, with its type, is for the office (the scheduler) —
    // not for an engineer's or a client's login.
    if (!isAdmin && !(await canSeeMoney(env, tenantId, sess.user.username))) {
      const pm = await permissionsFor(env, tenantId, sess.user.username);
      let st = ""; try { const pr = sess.user.profile; st = String(((typeof pr === "string" ? JSON.parse(pr || "{}") : (pr || {})) || {}).staffType || "").toLowerCase(); } catch {}
      if (!(pm.SLAAdmin === "Yes" && st !== "field" && st !== "client")) return text("Forbidden", 403);
    }
    const q = url.searchParams;
    const iso = s => (/^\d{4}-\d{2}-\d{2}$/.test(s || "") ? s : "");
    const today = new Date().toISOString().slice(0, 10);
    const from = iso(q.get("from")) || today;
    const to = iso(q.get("to")) || from;
    const days = await approvedLeaveInRange(env, tenantId, from, to);
    // Overlay bank holidays + company shutdowns so EVERYONE who gets them shows as
    // off on the scheduler — not just people who happen to have a booking. Paid vs
    // unpaid is "by holiday allowance" (Jamie's rule): allowance > 0 → a paid
    // "🌴 Bank holiday"; allowance 0 → "Bank Holiday – Unpaid" (the self-employed /
    // subbies). A real booking always wins and is never overwritten.
    try {
      const marks = await bankHolidaysInRange(env, tenantId, from, to);   // { "YYYY-MM-DD": {label, kind} }
      const markDates = Object.keys(marks);
      if (markDates.length) {
        const active = await getActiveUsers();
        // Allowance per (year, user): explicit row else that year's default — the
        // same fallback getUserAllowance uses. A window can straddle a year boundary.
        const yrs = new Set(markDates.map(d => d.slice(0, 4)));
        const allowByYear = {};
        for (const y of yrs) {
          const [rowsRes, defRow] = await Promise.all([
            db.prepare("SELECT username, allowance FROM holiday_allowance WHERE tenant_id=? AND year=?").bind(db.tenantId, Number(y)).all(),
            db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(db.tenantId, `holiday:config:${y}`).first()
          ]);
          const m = {};
          for (const r of (rowsRes.results || [])) if (Number.isFinite(Number(r.allowance))) m[r.username] = Number(r.allowance);
          let def = 28; try { if (defRow && defRow.value) def = Number((JSON.parse(defRow.value) || {}).defaultAllowance ?? 28); } catch {}
          allowByYear[y] = { m, def };
        }
        const allowanceFor = (u, date) => { const a = allowByYear[date.slice(0, 4)] || { m: {}, def: 28 }; const v = a.m[u]; return Number.isFinite(v) ? v : a.def; };
        for (const u of active) {
          const ud = days[u] || (days[u] = {});
          for (const date of markDates) {
            if (ud[date]) continue;                                  // a real booking wins
            const mk = marks[date];
            const paid = allowanceFor(u, date) > 0;                  // owners (999) + staff → paid; allowance 0 → unpaid
            ud[date] = paid
              ? { type: "Bank", half: "", bank: true, label: mk.kind === "shutdown" ? "Company shutdown" : "Bank holiday" }
              : { type: "Unpaid", half: "", bank: true, label: (mk.kind === "shutdown" ? "Company Shutdown" : "Bank Holiday") + " – Unpaid" };
          }
        }
      }
    } catch { /* fail soft → no bank overlay */ }
    return json({ ok: true, from, to, days });
  }

  // POST /holiday/approve | /holiday/reject  (admin)
  // Approve accepts an optional {type} so an "Other" request can be
  // reclassified on approval: Other (not off allowance) / Holiday / Unpaid.
  if (["/holiday/approve", "/holiday/reject"].includes(path) && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const { id } = body;
    if (!id) return text("Missing id", 400);
    const record = await getHolidayById(id);
    if (!record) return text("Not found", 404);
    const status = path.endsWith("approve") ? "Approved" : "Rejected";
    // Before APPROVING: warn if this person already has jobs booked on any of
    // those days (incl. hidden project drip-series days). Don't block — return
    // the clashes so the admin can confirm; a re-post with force:true proceeds.
    if (status === "Approved" && !body.force) {
      const bookedJobs = await jobsBookedInLeaveRange(env, tenantId, record.username, record.start, record.end);
      if (bookedJobs.length) return json({ clash: true, jobs: bookedJobs });
    }
    let newType = ["Holiday", "Unpaid", "Other"].includes(body.type) ? body.type : null;
    // A self-employed person's time off is never paid holiday — approving it "as
    // Holiday" (or an old request still typed Holiday) records it as Unpaid.
    if (status === "Approved" && (newType === "Holiday" || (!newType && (record.type || "Holiday") === "Holiday"))) {
      try {
        const er = await env.DB.prepare("SELECT employment_type FROM users WHERE tenant_id=? AND username=?").bind(tenantId, record.username).first();
        if (/self/i.test(String((er && er.employment_type) || ""))) newType = "Unpaid";
      } catch {}
    }
    await db.prepare(
      "UPDATE holidays SET status=?, approved_by=?, decision_at=?, type=COALESCE(?, type) WHERE tenant_id=? AND id=?"
    ).bind(status, user, new Date().toISOString(), newType, db.tenantId, id).run();
    await logAction(id, status + (newType && newType !== record.type ? ` (as ${newType})` : ""), user);
    ctx?.waitUntil(sendToUser(env, tenantId, record.username, {
      title: `Holiday ${status.toLowerCase()}`,
      body: `Your holiday ${record.start} → ${record.end} was ${status.toLowerCase()}.`,
      url: "/holiday.html", tag: "holiday-decision"
    }));
    // Dealt with — flip the "holiday request" alert to the outcome for every admin.
    ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "holiday-admin:" + id, {
      title: `Holiday ${status.toLowerCase()}`,
      body: `${record.username}'s holiday ${record.start} → ${record.end} — ${status === "Approved" ? "✅ approved" : "❌ rejected"} by ${user}.`
    }));
    // On approval, warn (don't block) if this now overlaps another APPROVED
    // booking for the same person — the duplicate-day early-warning.
    let warning;
    if (status === "Approved") {
      const clashes = (await overlappingBookings(record.username, record.start, record.end, id))
        .filter(c => c.status === "Approved");
      warning = overlapWarning(clashes) || undefined;
    }
    return json({ success: true, warning });
  }

  // GET /holiday/config  (admin)
  if (path === "/holiday/config" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    const cfg = await getYearConfig();
    const [bank, shut, allowMap] = await Promise.all([getBankHolidays(), getShutdownDays(), listAllowancesMap()]);
    const allowances = {};
    for (const [u, r] of Object.entries(allowMap)) allowances[u] = r.allowance;   // plain numbers (back-compat)
    return json({ year, defaultAllowance: Number(cfg.defaultAllowance ?? 28), accrualMode: !!cfg.accrualMode, bankholidays: bank, shutdown: shut, allowances });
  }

  // POST /holiday/set-year-config  (admin)
  if (path === "/holiday/set-year-config" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const defaultAllowance = Number(body.defaultAllowance);
    if (!Number.isFinite(defaultAllowance)) return text("Bad payload", 400);
    const prev = await getYearConfig();
    await cfgPut(`holiday:config:${year}`, {
      defaultAllowance,
      accrualMode: "accrualMode" in body ? !!body.accrualMode : !!prev.accrualMode
    });
    return json({ success: true });
  }

  // POST /holiday/set-allowance  (admin)
  if (path === "/holiday/set-allowance" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const username = body.username;
    const allowance = Number(body.allowance);
    if (!username || !Number.isFinite(allowance)) return text("Bad payload", 400);
    // exact=1 → the figure is the FINAL entitlement for the year (a manual
    // override, never pro-rated). Default 0 → the full annual figure.
    const exact = body.exact ? 1 : 0;
    await db.prepare(
      "INSERT INTO holiday_allowance (tenant_id, year, username, allowance, exact) VALUES (?,?,?,?,?) ON CONFLICT(year, username) DO UPDATE SET allowance=excluded.allowance, exact=excluded.exact"
    ).bind(db.tenantId, year, username, allowance, exact).run();
    return json({ success: true });
  }

  // POST /holiday/set-bankholidays  (admin)
  if (path === "/holiday/set-bankholidays" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const days = Array.isArray(body.days) ? body.days : null;
    if (!days) return text("Bad payload", 400);
    const oldDays = await getBankHolidays();
    const newDates = new Set(days.map(d => d.date));
    const removed = oldDays.filter(b => !newDates.has(b.date)).map(b => b.date);
    if (removed.length) await deleteSystemDays(env, tenantId, "bankholiday", year, removed);
    await cfgPut(`holiday:bankholidays:${year}`, days);
    return json({ success: true });
  }

  // POST /holiday/set-shutdown  (admin)
  if (path === "/holiday/set-shutdown" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const days = Array.isArray(body.days) ? body.days : null;
    if (!days) return text("Bad payload", 400);
    const oldDays = await getShutdownDays();
    const newDates = new Set(days.map(d => d.date));
    const removed = oldDays.filter(s => !newDates.has(s.date)).map(s => s.date);
    if (removed.length) await deleteSystemDays(env, tenantId, "shutdown", year, removed);
    await cfgPut(`holiday:shutdown:${year}`, days);
    return json({ success: true });
  }

  // POST /holiday/toggle-worked  (admin)
  if (path === "/holiday/toggle-worked" && method === "POST") {
    if (!isAdmin) return text("Forbidden", 403);
    const body = await request.json();
    const kind = body.kind, username = body.username, date = body.date, worked = !!body.worked;
    if (!["bankholiday", "shutdown"].includes(kind) || !username || !date) return text("Bad payload", 400);
    await ensureSystemDaysForUser(username);
    const row = await db.prepare(
      "SELECT id FROM holiday_system_days WHERE tenant_id=? AND kind=? AND year=? AND date=? AND username=?"
    ).bind(db.tenantId, kind, year, date, username).first();
    if (!row) return text("Not found", 404);
    await db.prepare(
      "UPDATE holiday_system_days SET worked=?, status=?, updated_by=?, updated_at=? WHERE tenant_id=? AND kind=? AND year=? AND date=? AND username=?"
    ).bind(worked ? 1 : 0, worked ? "Credited" : "Deducted", user, new Date().toISOString(), db.tenantId, kind, year, date, username).run();
    await logAction(row.id, worked ? "Worked (Credited)" : "Reverted (Deducted)", user);
    return json({ success: true });
  }

  // GET /holiday/admin-summary  (admin)
  if (path === "/holiday/admin-summary" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    const includeInactive = url.searchParams.get("all") === "1";
    const activeUsers = await getActiveUsers();
    await ensureSystemDaysBulk(activeUsers);   // only active staff accrue new system days
    const inactiveMap = {};
    let usernames = activeUsers.slice();
    if (includeInactive) {
      for (const iu of await getInactiveUsers()) { usernames.push(iu.username); inactiveMap[iu.username] = iu.status; }
    }
    const [all, sys, allowMap, dflt, startsMap] = await Promise.all([
      listHolidayRequestsForYear(), listSystemRecordsForYear(), listAllowancesMap(), getDefaultAllowance(), listUserStarts()
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const list = [];
    for (const u of usernames.slice().sort((a, b) => a.localeCompare(b))) {
      const row = allowMap[u];
      const baseAllowance = row && Number.isFinite(row.allowance) ? row.allowance : dflt;
      const exact = !!(row && row.exact);
      const startISO = startsMap[u] || null;
      const allowance = exact ? baseAllowance : proRataAllowance(baseAllowance, startISO, year);   // pro-rated in the join year unless an exact override
      const c = computeUsage(all, sys, u, allowance, today, startISO);
      list.push({
        username: u, name: u.replace(".", " "), allowance,
        baseAllowance, proRated: allowance !== baseAllowance, exact, startDate: startISO,
        used: c.usedToDate,             // used TO DATE
        committed: c.committed,         // full-year commitment
        remaining: c.remaining,
        booked: c.booked, bankHolidays: c.bank, shutdown: c.shutdown,
        active: !inactiveMap[u], status: inactiveMap[u] || "Active"
      });
    }
    return json({ year, engineers: list });
  }

  // GET /holiday/calendar  (admin)
  if (path === "/holiday/calendar" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    const month = getMonth(url);
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month, 0));
    const daysInMonth = monthEnd.getUTCDate();
    const includeInactive = url.searchParams.get("all") === "1";
    const activeUsers = await getActiveUsers();
    await ensureSystemDaysBulk(activeUsers);   // only active staff accrue new system days
    const inactiveMap = {};
    let usernames = activeUsers.slice();
    if (includeInactive) {
      for (const iu of await getInactiveUsers()) { usernames.push(iu.username); inactiveMap[iu.username] = iu.status; }
    }
    const [all, sys] = await Promise.all([listHolidayRequestsForYear(), listSystemRecordsForYear()]);
    const engineers = [];

    for (const u of usernames.slice().sort((a, b) => a.localeCompare(b))) {
      const cells = {};
      for (const h of all) {
        if (h.username !== u || h.status !== "Approved") continue;
        const overlap = weekdayOverlapCount(h.start, h.end, monthStart, monthEnd);
        if (!overlap) continue;
        const s = new Date(h.start + "T00:00:00Z");
        const e = new Date(h.end + "T00:00:00Z");
        for (let d = new Date(s); d <= e; d.setUTCDate(d.getUTCDate() + 1)) {
          const day = d.getUTCDay();
          if (day === 0 || day === 6) continue;
          if (d < monthStart || d > monthEnd) continue;
          const di = isoDate(d);
          cells[di] = {
            kind: "holiday", type: h.type || "Annual Leave", note: h.notes || "",
            label: "Holiday", username: u, requestId: h.id,
            rangeStart: h.start, rangeEnd: h.end, days: h.days,
            half: h.half || (Number(h.days) === 0.5 && h.start === h.end ? "HALF" : null)
          };
        }
      }
      for (const s of sys) {
        if (s.username !== u) continue;
        const di = s.date;
        if (!di) continue;
        const d = new Date(di + "T00:00:00Z");
        if (d < monthStart || d > monthEnd) continue;
        if (!isWeekdayISO(di)) continue;
        if (!cells[di]) {
          cells[di] = {
            kind: s.category === "Shutdown" ? "shutdown" : "bankholiday",
            type: s.category, note: "", label: s.label || s.category,
            worked: !!s.worked, username: u
          };
        }
      }
      engineers.push({ username: u, name: u.replace(".", " "), cells, active: !inactiveMap[u], status: inactiveMap[u] || "Active" });
    }

    return json({ year, month, daysInMonth, monthStart: isoDate(monthStart), monthEnd: isoDate(monthEnd), engineers });
  }

  // GET /holiday/uk-bank-holidays  (admin) — official GOV.UK feed, proxied
  // server-side so the browser never depends on gov.uk CORS. Cached for a day.
  if (path === "/holiday/uk-bank-holidays" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    try {
      const resp = await fetch("https://www.gov.uk/bank-holidays.json", { cf: { cacheTtl: 86400, cacheEverything: true } });
      if (!resp.ok) return text("GOV.UK unavailable", 502);
      const data = await resp.json();
      const events = ((data["england-and-wales"] || {}).events || [])
        .filter(e => e.date && e.date.startsWith(String(year)))
        .map(e => ({ date: e.date, title: e.title }));
      return json({ year, events });
    } catch (e) {
      return text("GOV.UK unavailable", 502);
    }
  }

  // GET /holiday/debug-users  (admin)
  if (path === "/holiday/debug-users" && method === "GET") {
    if (!isAdmin) return text("Forbidden", 403);
    const activeUsers = await getActiveUsers();
    return json({ activeUsersCount: activeUsers.length, activeUsers: activeUsers.slice(0, 10) });
  }

  return text("Not Found", 404);
}

/* ================= ROW MAPPERS ================= */

function reqOut(r) {
  return {
    id: r.id, engineer: r.engineer, username: r.username, year: r.year,
    start: r.start_date, end: r.end_date, days: r.days, half: r.half || null, type: r.type,
    notes: r.notes, status: r.status, submittedAt: r.submitted_at,
    approvedBy: r.approved_by, decisionAt: r.decision_at,
    cancelledBy: r.cancelled_by, cancelNote: r.cancel_note
  };
}

function sysOut(r) {
  return {
    id: r.id, kind: r.kind, username: r.username, engineer: r.engineer, year: r.year,
    date: r.date, label: r.label, days: r.days, category: r.category,
    worked: !!r.worked, status: r.status, createdAt: r.created_at,
    updatedBy: r.updated_by, updatedAt: r.updated_at
  };
}

async function deleteSystemDays(env, tenantId, kind, year, dates) {
  const db = tenantDB(env, tenantId);
  const placeholders = dates.map(() => "?").join(",");
  await db.prepare(
    `DELETE FROM holiday_system_days WHERE tenant_id=? AND kind=? AND year=? AND date IN (${placeholders})`
  ).bind(db.tenantId, kind, year, ...dates).run();
}

/* ================= PURE HELPERS (unchanged from original) ================= */

function getYear(url) {
  const y = url.searchParams.get("year");
  const year = y ? parseInt(y, 10) : new Date().getFullYear();
  return Number.isFinite(year) ? year : new Date().getFullYear();
}

function getMonth(url) {
  const m = url.searchParams.get("month");
  const month = m ? parseInt(m, 10) : (new Date().getMonth() + 1);
  return Number.isFinite(month) && month >= 1 && month <= 12 ? month : (new Date().getMonth() + 1);
}

function isoDate(d) { return new Date(d).toISOString().split("T")[0]; }

function countWeekdaysInclusive(startISO, endISO) {
  const s = new Date(startISO + "T00:00:00");
  const e = new Date(endISO + "T00:00:00");
  if (isNaN(s) || isNaN(e)) return 0;
  if (e < s) return 0;
  let days = 0;
  for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) days++;
  }
  return days;
}

function isWeekdayISO(dateISO) {
  const [y, m, d] = dateISO.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day !== 0 && day !== 6;
}

function weekdayOverlapCount(startISO, endISO, monthStart, monthEnd) {
  const s = new Date(startISO + "T00:00:00");
  const e = new Date(endISO + "T00:00:00");
  const a = s < monthStart ? monthStart : s;
  const b = e > monthEnd ? monthEnd : e;
  if (b < a) return 0;
  let days = 0;
  for (let d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) days++;
  }
  return days;
}
