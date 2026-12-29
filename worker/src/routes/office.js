// Office clock in/out — a desktop-only daily timer for office staff.
//   GET  /office/config?device=<id>  -> { enabled, open, todayClosedSeconds }
//   POST /office/clock-in  { deviceId }   -> opens a segment (one open at a time)
//   POST /office/clock-out { deviceId }   -> closes the open segment
//   GET  /office/my?week=<Mon>            -> the caller's own week (detailed)
//   GET  /office/user-week?u=&week=       -> a user's week (admin, for editing)
//   POST /office/segment                  -> edit/void/reset a segment (admin)
//   GET  /office/timesheet?week=<Mon>     -> weekly master timesheet (admin)
//
// Each clock-in→clock-out pair is one row in office_shifts, so a person can
// break for lunch and back without losing the day's total (sum of segments).
//
// Admin edits never overwrite the captured times: clock_in/clock_out stay as
// the auto-recorded originals, and edited_in/edited_out hold the admin's
// override. The "effective" time is the edit if present, else the original —
// and ALL totals use effective times. A voided segment counts as zero.

import { json, error } from "../lib/http.js";
import { requireSession, permissionsFor } from "../lib/auth.js";
import { tenantDB, resolveTenantId } from "../lib/tenantdb.js";
import { approvedLeaveInRange, bankHolidaysInRange } from "./holidays.js";

// Local calendar day in the UK, regardless of the server's UTC clock.
function londonDate(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "Europe/London" }); // yyyy-mm-dd
}
function secondsBetween(a, b) {
  return Math.max(0, Math.floor((Date.parse(b) - Date.parse(a)) / 1000));
}
const isDateStr = s => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
function toIso(v) { if (!v) return null; const t = Date.parse(v); return isNaN(t) ? null : new Date(t).toISOString(); }

// ── Effective (edit-aware) helpers ──────────────────────────────────────────
function effIn(r) { return r.edited_in || r.clock_in; }
function effOut(r) { return r.edited_out || r.clock_out || null; }
function isVoided(r) { return Number(r.voided) === 1; }
function isOpenRow(r) { return !isVoided(r) && !effOut(r); }
function segSeconds(r) { if (isVoided(r)) return 0; const o = effOut(r); return o ? secondsBetween(effIn(r), o) : 0; }
function shapeSeg(r) {
  return {
    id: r.id,
    in: effIn(r), out: effOut(r),
    originalIn: r.clock_in, originalOut: r.clock_out || null,
    editedIn: r.edited_in || null, editedOut: r.edited_out || null,
    edited: !!(r.edited_in || r.edited_out),
    voided: isVoided(r),
    editedBy: r.edited_by || null, editedAt: r.edited_at || null, note: r.edit_note || null,
    seconds: segSeconds(r),
    open: isOpenRow(r),
  };
}

async function hasOfficePerm(env, tenantId, username) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare(
    "SELECT value FROM user_permissions WHERE tenant_id=? AND username=? AND permission='OfficeClock'"
  ).bind(tenantId, username).first();
  return !!(row && Number(row.value) === 1);
}
// NOTE: the clock used to ALSO require the device to be flagged office_clock=1
// in Device Management. That second gate made enabling it unreliable (no row
// for the owner, wrong/missing device ids for staff), so the OfficeClock
// permission is now the single switch — tick it in Users Admin and the clock
// gate appears on any desktop that person uses. deviceId is still recorded on
// each segment for the audit trail.
// The office-wide timesheet (everyone's clocked hours) is FULL ACCESS ONLY.
// Office users see only their own hours via /office/my ("My Hours").
async function isTimesheetAdmin(env, tenantId, username) {
  const p = await permissionsFor(env, tenantId, username);
  return p.FullAccess === "Yes";
}
// Staff kept OFF the office timesheet (owners / non-clocking) — never listed.
const TIMESHEET_EXCLUDE = new Set(["jamie line", "greg line", "joe line"]);

// ── 19:00 auto-stop ──────────────────────────────────────────────────────────
// Anyone still clocked in past 19:00 UK time is stopped automatically, the
// segment is marked (edited_by='auto-stop' + note, visible on the timesheet),
// and it stays "awaiting confirmation" until the user tells us their real
// finish time (POST /office/confirm-finish), which lands in edited_out.
// Applied lazily on every read/write below — no cron needed: the moment
// anything (their own portal poll, the admin timesheet, tomorrow's login)
// touches the data after 19:00, the stop is applied and backdated to 19:00.
const AUTO_BY = "auto-stop";
const CUTOFF_HM = "19:00";
function londonHM(d) {
  return new Date(d).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour12: false, hour: "2-digit", minute: "2-digit" });
}
// The real instant of "HH:MM London time on date D" (handles GMT/BST).
function londonToISO(dateStr, hm) {
  for (const off of ["+01:00", "+00:00"]) {
    const d = new Date(`${dateStr}T${hm}:00${off}`);
    if (!isNaN(d) && londonDate(d) === dateStr && londonHM(d) === hm) return d.toISOString();
  }
  return new Date(`${dateStr}T${hm}:00Z`).toISOString();
}
// A segment's auto-stop instant: 19:00 of its day — or 23:59 if it only
// STARTED after 19:00 (late work must not be closed before it began).
function cutoffISOFor(row) {
  const cut = londonToISO(row.date, CUTOFF_HM);
  return Date.parse(row.clock_in) >= Date.parse(cut) ? londonToISO(row.date, "23:59") : cut;
}
// The user's LAST genuine activity in the portal within (afterISO, untilISO].
// audit_log holds both page views (POST /audit/pageview, method 'VIEW') and
// every state-changing action, each stamped at = new Date().toISOString(), so
// MAX(at) is a reliable "when were they last active" for that window. Chatty
// housekeeping (device check, /prefs, token refresh…) is already excluded by the
// audit middleware, so a background poll from a tab left open does NOT count —
// only real page opens and actions do. Returns an ISO string or null.
async function lastActivityISO(env, tenantId, username, afterISO, untilISO) {
  const db = tenantDB(env, tenantId);
  try {
    const r = await db.prepare(
      "SELECT MAX(at) AS last FROM audit_log WHERE tenant_id=? AND username=? AND at > ? AND at <= ?"
    ).bind(tenantId, username, afterISO, untilISO).first();
    return r && r.last ? r.last : null;
  } catch { return null; }
}

// Close every overdue open segment (one user's, or the whole tenant's).
// The finish is SUGGESTED from the person's last activity in the portal that day
// (close to when they actually left) rather than the blunt cutoff — but the
// segment is left AWAITING CONFIRMATION (edited_out stays NULL) so they confirm
// or adjust it next time they open the clock. The suggestion is never later than
// the cutoff, and falls back to the cutoff itself when we can't find any activity
// after they clocked in (then it's flagged as "please set your finish").
async function autoCloseOverdue(env, tenantId, username) {
  const db = tenantDB(env, tenantId);
  const stmt = username
    ? db.prepare("SELECT * FROM office_shifts WHERE tenant_id=? AND username=? AND clock_out IS NULL AND edited_out IS NULL AND (voided IS NULL OR voided=0)").bind(tenantId, username)
    : db.prepare("SELECT * FROM office_shifts WHERE tenant_id=? AND clock_out IS NULL AND edited_out IS NULL AND (voided IS NULL OR voided=0)").bind(tenantId);
  const { results } = await stmt.all();
  const now = Date.now(), iso = new Date().toISOString();
  for (const r of results || []) {
    const cut = cutoffISOFor(r);
    if (now <= Date.parse(cut)) continue;
    const startISO = effIn(r);
    // Prefer the last genuine activity (a page view or action) after clock-in,
    // capped at the cutoff. Must be at least a minute after clock-in or it isn't
    // a usable finish — then fall back to the cutoff.
    const act = await lastActivityISO(env, tenantId, r.username, startISO, cut);
    const fromActivity = !!(act && Date.parse(act) >= Date.parse(startISO) + 60000);
    const finish = fromActivity ? act : cut;
    const note = fromActivity
      ? "Auto-stopped — you didn't clock out. Finish suggested from your last activity in the portal (" + londonHM(finish) + "). Please confirm or adjust it."
      : "Auto-stopped at " + londonHM(cut) + " (didn't clock out) — please set your real finish time.";
    await db.prepare(
      "UPDATE office_shifts SET clock_out=?, edited_by=?, edited_at=?, edit_note=?, updated_at=? WHERE id=? AND tenant_id=?"
    ).bind(finish, AUTO_BY, iso, note, iso, r.id, tenantId).run();
  }
}
// Everybody's overdue timers (Daily Labour runs this before it reads a week's hours).
export const closeOverdue = (env, tenantId) => autoCloseOverdue(env, tenantId, null);
// The most recent auto-stopped segment the user hasn't confirmed yet — with the
// suggested finish (from their last activity, or the cutoff as a fallback) so the
// clock can pre-fill it for a one-tap confirm.
async function pendingAutoStop(env, tenantId, username) {
  const db = tenantDB(env, tenantId);
  const r = await db.prepare(
    "SELECT * FROM office_shifts WHERE tenant_id=? AND username=? AND edited_by=? AND edited_out IS NULL AND (voided IS NULL OR voided=0) ORDER BY date DESC LIMIT 1"
  ).bind(tenantId, username, AUTO_BY).first();
  if (!r) return null;
  const cut = cutoffISOFor(r);
  // The suggestion came from activity when the recorded stop is before the cutoff.
  const fromActivity = Date.parse(r.clock_out) < Date.parse(cut) - 60000;
  return {
    id: r.id, date: r.date,
    clockIn: effIn(r), clockInHM: londonHM(effIn(r)),
    stoppedAt: r.clock_out, stoppedAtHM: londonHM(r.clock_out),
    suggestHM: londonHM(r.clock_out),
    source: fromActivity ? "activity" : "cutoff",
  };
}
// Most recent segment with no effective clock-out and not voided.
async function openSegmentRow(env, tenantId, username) {
  const db = tenantDB(env, tenantId);
  return db.prepare(
    "SELECT * FROM office_shifts WHERE tenant_id=? AND username=? AND clock_out IS NULL AND edited_out IS NULL AND (voided IS NULL OR voided=0) ORDER BY clock_in DESC LIMIT 1"
  ).bind(tenantId, username).first();
}

function mondayOf(dateStr) {
  const d = new Date(dateStr + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
function weekDays(monday) {
  const base = new Date(monday + "T12:00:00Z");
  const out = [];
  for (let i = 0; i < 7; i++) { const x = new Date(base); x.setUTCDate(base.getUTCDate() + i); out.push(x.toISOString().slice(0, 10)); }
  return out;
}

// An approved day of leave is worth a standard office day. Without this a
// holiday reads as a blank day on "My Hours" — as if the person simply never
// clocked in — and their week total comes up short.
const LEAVE_DAY_SECONDS = 8 * 3600;
const LEAVE_HALF_SECONDS = 4 * 3600;
// Unpaid leave still MARKS the day (so it isn't a mystery blank) but is worth
// no hours. Everything else approved (Holiday, Compassionate, Other…) is paid.
const isPaidLeave = (type) => String(type || "").trim().toLowerCase() !== "unpaid";
const leaveSeconds = (h) => {
  if (!h || !isPaidLeave(h.type)) return 0;
  return (h.half === "AM" || h.half === "PM") ? LEAVE_HALF_SECONDS : LEAVE_DAY_SECONDS;
};

// The leave that counts on the office sheet, per person per day. Two rules on top
// of the bookings themselves:
//   · a booking that runs over a WEEKEND is worth nothing on the Saturday/Sunday
//     (a Friday-to-Monday holiday is two days, not four);
//   · a BANK HOLIDAY (or shutdown day) is a paid day taken from their holiday
//     allowance — so it is paid here as a standard day, on a weekday they normally
//     work. Somebody who came in is paid what they clocked, topped up to the
//     standard day; if the holiday system has it marked as WORKED (the day given
//     back to them) only the clocked time is paid.
const isWeekendDate = d => { const w = new Date(d + "T12:00:00Z").getUTCDay(); return w === 0 || w === 6; };
async function bankContext(env, tenantId, from, to) {
  const all = await bankHolidaysInRange(env, tenantId, from, to), bank = {};
  for (const d of Object.keys(all || {})) if (!isWeekendDate(d)) bank[d] = all[d];
  const out = { bank, worked: new Set(), usual: () => true };
  const dates = Object.keys(bank); if (!dates.length) return out;
  const soft = e => { if (env.__labourStrict && !/no such table/i.test(String((e && e.message) || e))) throw e; };
  try {
    const { results } = await env.DB.prepare("SELECT username, date FROM holiday_system_days WHERE tenant_id=? AND date>=? AND date<=? AND (worked=1 OR status='Credited')").bind(tenantId, from, to).all();
    for (const r of results || []) out.worked.add(r.username + "|" + r.date);
  } catch (e) { soft(e); }
  // Which weekdays each person works, from the 12 weeks before. (Too little to go
  // on — a new starter — counts as a normal working day.)
  const back = new Date(dates.sort()[0] + "T12:00:00Z"); back.setUTCDate(back.getUTCDate() - 84);
  const seen = {};
  try {
    const { results } = await env.DB.prepare("SELECT DISTINCT username, date FROM office_shifts WHERE tenant_id=? AND date>=? AND date<? AND COALESCE(voided,0)=0").bind(tenantId, back.toISOString().slice(0, 10), dates[0]).all();
    for (const r of results || []) { const s = seen[r.username] || (seen[r.username] = { n: 0, dow: {} }); s.n++; const w = new Date(r.date + "T12:00:00Z").getUTCDay(); s.dow[w] = (s.dow[w] || 0) + 1; }
  } catch (e) { soft(e); }
  out.usual = (u, d) => { const s = seen[u]; return !s || s.n < 6 || (s.dow[new Date(d + "T12:00:00Z").getUTCDay()] || 0) >= 2; };
  return out;
}
function leaveMark(ctx, username, d, booked, clockedSecs) {
  const b = ctx.bank[d];
  if (b) {
    if (ctx.worked.has(username + "|" + d)) return null;
    const usual = ctx.usual(username, d);
    return { type: b.label || "Bank holiday", half: "", bank: true, paid: usual, notUsual: !usual, seconds: usual ? Math.max(0, LEAVE_DAY_SECONDS - (clockedSecs || 0)) : 0 };
  }
  if (!booked || isWeekendDate(d)) return null;
  return { type: booked.type || "Holiday", half: booked.half || "", seconds: leaveSeconds(booked), paid: isPaidLeave(booked.type) };
}

// Has a director approved that week? Office hours are approved with the weekly
// labour sheet (Daily Labour → Weekly sheet) and are locked from then on.
// Returns { status, by, at } or null. (labour_week is Daily Labour's table — read
// directly; if it isn't there yet, nothing has been approved.)
async function weekApproval(env, tenantId, dateStr) {
  try {
    const db = tenantDB(env, tenantId);
    const wk = await db.prepare("SELECT status, approved_by, approved_at FROM labour_week WHERE tenant_id=? AND id=?").bind(db.tenantId, mondayOf(dateStr)).first();
    if (!wk || !wk.status || wk.status === "open") return null;
    return { status: wk.status, by: wk.approved_by || "", at: wk.approved_at || "" };
  } catch { return null; }
}
const LOCKED_MSG = "That week's hours have been approved by a director and are locked — ask a director if something needs changing.";

// One user's week: per-day segments (with original + effective + edit flags).
async function weekDetail(env, tenantId, username, week) {
  const db = tenantDB(env, tenantId);
  const monday = mondayOf(isDateStr(week) ? week : londonDate());
  const days = weekDays(monday);
  const sunday = days[6];
  const { results } = await db.prepare(
    "SELECT * FROM office_shifts WHERE tenant_id=? AND username=? AND date>=? AND date<=? ORDER BY clock_in"
  ).bind(tenantId, username, monday, sunday).all();
  const byDay = {};
  for (const d of days) byDay[d] = { date: d, seconds: 0, open: false, segments: [] };
  let weekTotal = 0;
  for (const r of results || []) {
    const day = byDay[r.date] || (byDay[r.date] = { date: r.date, seconds: 0, open: false, segments: [] });
    const seg = shapeSeg(r);
    day.segments.push(seg);
    day.seconds += seg.seconds; weekTotal += seg.seconds;
    if (seg.open) day.open = true;
  }
  // Overlay approved leave. `weekTotal` stays CLOCKED time only so nothing that
  // already reads it changes meaning; `paidTotal` is what a person is owed for
  // the week (clocked + leave) and is what "My Hours" shows.
  let holidayTotal = 0;
  const leave = (await approvedLeaveInRange(env, tenantId, monday, sunday, username))[username] || {};
  const bctx = await bankContext(env, tenantId, monday, sunday);
  for (const d of days) {
    const m = leaveMark(bctx, username, d, leave[d], byDay[d].seconds);
    if (!m) continue;
    byDay[d].holiday = m;
    holidayTotal += m.seconds;
  }
  return { monday, sunday, days, byDay, weekTotal, holidayTotal, paidTotal: weekTotal + holidayTotal, approval: await weekApproval(env, tenantId, monday) };
}

// The weekly office master sheet (clocked + approved leave per office-clock
// holder). Shared by GET /office/timesheet and the Daily Labour weekly sheet.
export async function officeWeekSummary(env, tenantId, monday) {
  const db = tenantDB(env, tenantId);
  const days = weekDays(monday);
  const sunday = days[6];

  const { results } = await db.prepare(
    "SELECT * FROM office_shifts WHERE tenant_id=? AND date >= ? AND date <= ? ORDER BY username, clock_in"
  ).bind(db.tenantId, monday, sunday).all();
  const { results: permUsers } = await db.prepare(
    "SELECT username FROM user_permissions WHERE tenant_id=? AND permission='OfficeClock' AND value=1"
  ).bind(db.tenantId).all();
  const { results: userRows } = await db.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(db.tenantId).all();
  const nameOf = {};
  for (const u of userRows || []) nameOf[u.username] = `${u.first_name || ""} ${u.last_name || ""}`.trim() || u.username;

  const map = {};
  const excluded = u => TIMESHEET_EXCLUDE.has(String(u || "").trim().toLowerCase())
    || TIMESHEET_EXCLUDE.has(String(nameOf[u] || "").trim().toLowerCase());
  const ensure = u => (map[u] || (map[u] = { username: u, name: nameOf[u] || u, days: {}, openDays: {}, total: 0, open: false, awaiting: 0 }));
  for (const u of permUsers || []) { if (!excluded(u.username)) ensure(u.username); }
  for (const r of results || []) {
    if (excluded(r.username)) continue;
    const e = ensure(r.username);
    if (isOpenRow(r)) { e.open = true; e.openDays[r.date] = true; continue; }   // running — flagged per day, not counted
    if (!isVoided(r) && r.edited_by === AUTO_BY && !r.edited_out) e.awaiting++;   // auto-stopped; the finish is a suggestion until they confirm it
    const sec = segSeconds(r);
    e.days[r.date] = (e.days[r.date] || 0) + sec;
    e.total += sec;
  }
  // Overlay approved leave, exactly as "My Hours" does — a holiday must not
  // read as a blank day here either. `total` stays CLOCKED-only so existing
  // consumers keep their meaning; `holidayTotal`/`paidTotal` carry the leave.
  const leaveAll = await approvedLeaveInRange(env, tenantId, monday, sunday);
  // Only office-clock staff belong on this sheet — a field engineer's holiday
  // must not appear here just because it overlaps the week.
  const officeUsers = new Set((permUsers || []).map(u => u.username));
  const bctx = await bankContext(env, tenantId, monday, sunday);
  for (const uname of new Set([...Object.keys(leaveAll || {}), ...officeUsers])) {
    const byDate = (leaveAll || {})[uname] || {};
    if (excluded(uname)) continue;
    if (!officeUsers.has(uname) && !map[uname]) continue;
    // Someone signed off all week has no clock rows at all — make sure they
    // still get a line rather than vanishing from the sheet.
    const e = ensure(uname);
    for (const d of days) {
      const m = leaveMark(bctx, uname, d, byDate[d], e.days[d]);
      if (!m) continue;
      e.holidays = e.holidays || {};
      e.holidays[d] = m;
      e.holidayTotal = (e.holidayTotal || 0) + m.seconds;
    }
  }
  for (const e of Object.values(map)) {
    e.holidays = e.holidays || {};
    e.holidayTotal = e.holidayTotal || 0;
    e.paidTotal = e.total + e.holidayTotal;
  }
  const users = Object.values(map).sort((a, b) => a.name.localeCompare(b.name));
  return { monday, sunday, days, users };
}

export async function handle(request, env, ctx, url, sess) {
  const path = url.pathname;
  if (!sess) return error("Not authenticated", 401, env, request);
  const tenantId = sess ? sess.tenantId : await resolveTenantId(env, request);
  const db = tenantDB(env, tenantId);
  const me = sess.user.username;

  // ── GET /office/config ────────────────────────────────────────────────────
  if (path === "/office/config" && request.method === "GET") {
    const perm = await hasOfficePerm(env, tenantId, me);
    const enabled = perm;
    if (enabled) await autoCloseOverdue(env, tenantId, me);
    const today = londonDate();
    const open = await openSegmentRow(env, tenantId, me);
    let pending = enabled ? await pendingAutoStop(env, tenantId, me) : null;
    // A week a director has already approved is locked — don't ask for a finish it can no longer take.
    if (pending && await weekApproval(env, tenantId, pending.date)) pending = null;
    const { results } = await db.prepare(
      "SELECT * FROM office_shifts WHERE tenant_id=? AND username=? AND date=?"
    ).bind(db.tenantId, me, today).all();
    let todayClosedSeconds = 0;
    for (const r of results || []) if (!isOpenRow(r)) todayClosedSeconds += segSeconds(r);
    return json({
      ok: true, enabled: !!enabled, hasPermission: perm, today,
      open: open ? { id: open.id, date: open.date, clockIn: effIn(open), stale: open.date !== today } : null,
      pendingAutoStop: pending,
      todayClosedSeconds,
    }, {}, env, request);
  }

  // ── POST /office/confirm-finish — user confirms when they really finished ──
  // Completes an auto-stopped segment: their answer becomes edited_out (the
  // effective end used by every total) and the note records the whole story.
  if (path === "/office/confirm-finish" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = Number(b.id), hm = String(b.time || "");
    if (!id || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hm)) return error("Send id and time (HH:MM)", 400, env, request);
    const row = await db.prepare("SELECT * FROM office_shifts WHERE id=? AND tenant_id=?").bind(id, db.tenantId).first();
    if (!row || row.username !== me) return error("Segment not found", 404, env, request);
    if (row.edited_by !== AUTO_BY || row.edited_out) return error("This segment isn't awaiting confirmation.", 409, env, request);
    if (await weekApproval(env, tenantId, row.date)) return error(LOCKED_MSG, 409, env, request);
    const finish = londonToISO(row.date, hm);
    if (Date.parse(finish) <= Date.parse(effIn(row)))
      return error("Finish time must be after your clock-in (" + londonHM(effIn(row)) + ").", 400, env, request);
    const iso = new Date().toISOString();
    await db.prepare(
      "UPDATE office_shifts SET edited_out=?, edited_at=?, edit_note=?, updated_at=? WHERE id=? AND tenant_id=?"
    ).bind(finish, iso,
      "Auto-stopped (didn't clock out); finish time confirmed by " + me + " as " + hm,
      iso, id, db.tenantId).run();
    return json({ ok: true }, {}, env, request);
  }

  // ── POST /office/clock-in ─────────────────────────────────────────────────
  if (path === "/office/clock-in" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    const deviceId = b.deviceId || sess.session.device_id || "";
    if (!(await hasOfficePerm(env, tenantId, me)))
      return error("Office clock isn't enabled for your account.", 403, env, request);
    await autoCloseOverdue(env, tenantId, me);
    const open = await openSegmentRow(env, tenantId, me);
    if (open) return json({ ok: true, already: true, open: { id: open.id, date: open.date, clockIn: effIn(open) } }, {}, env, request);
    const now = new Date();
    const iso = now.toISOString();
    const date = londonDate(now);
    const res = await db.prepare(
      "INSERT INTO office_shifts (username, tenant_id, date, clock_in, device_id, updated_at) VALUES (?,?,?,?,?,?)"
    ).bind(me, db.tenantId, date, iso, deviceId, iso).run();
    return json({ ok: true, open: { id: res.meta ? res.meta.last_row_id : undefined, date, clockIn: iso } }, {}, env, request);
  }

  // ── POST /office/clock-out ────────────────────────────────────────────────
  if (path === "/office/clock-out" && request.method === "POST") {
    const open = await openSegmentRow(env, tenantId, me);
    if (!open) return json({ ok: true, closed: false }, {}, env, request);
    const iso = new Date().toISOString();
    await db.prepare("UPDATE office_shifts SET clock_out=?, updated_at=? WHERE id=? AND tenant_id=?")
      .bind(iso, iso, open.id, db.tenantId).run();
    return json({ ok: true, closed: true, seconds: secondsBetween(effIn(open), iso), date: open.date }, {}, env, request);
  }

  // ── GET /office/my — the caller's OWN week ────────────────────────────────
  if (path === "/office/my" && request.method === "GET") {
    await autoCloseOverdue(env, tenantId, me);
    const detail = await weekDetail(env, tenantId, me, url.searchParams.get("week") || "");
    return json({ ok: true, ...detail }, {}, env, request);
  }

  // ── GET /office/user-week?u= — a user's week (admin, for editing) ─────────
  if (path === "/office/user-week" && request.method === "GET") {
    if (!(await isTimesheetAdmin(env, tenantId, me))) return error("Forbidden", 403, env, request);
    const u = url.searchParams.get("u");
    if (!u) return error("Missing ?u=", 400, env, request);
    await autoCloseOverdue(env, tenantId, u);
    const detail = await weekDetail(env, tenantId, u, url.searchParams.get("week") || "");
    const row = await db.prepare("SELECT first_name, last_name FROM users WHERE tenant_id=? AND username=?").bind(db.tenantId, u).first();
    const name = row ? (`${row.first_name || ""} ${row.last_name || ""}`.trim() || u) : u;
    return json({ ok: true, username: u, name, ...detail }, {}, env, request);
  }

  // ── POST /office/segment — edit / void / reset a segment (admin) ──────────
  if (path === "/office/segment" && request.method === "POST") {
    if (!(await isTimesheetAdmin(env, tenantId, me))) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    if (!b.id) return error("Segment id required", 400, env, request);
    const row = await db.prepare("SELECT * FROM office_shifts WHERE id=? AND tenant_id=?").bind(b.id, db.tenantId).first();
    if (!row) return error("Segment not found", 404, env, request);
    const nowIso = new Date().toISOString();

    // Reset back to the auto-captured times.
    if (b.clear) {
      const date = londonDate(new Date(row.clock_in));
      await db.prepare(
        "UPDATE office_shifts SET edited_in=NULL, edited_out=NULL, edit_note=NULL, voided=0, edited_by=?, edited_at=?, date=?, updated_at=? WHERE id=? AND tenant_id=?"
      ).bind(me, nowIso, date, nowIso, b.id, db.tenantId).run();
      const fresh = await db.prepare("SELECT * FROM office_shifts WHERE id=? AND tenant_id=?").bind(b.id, db.tenantId).first();
      return json({ ok: true, segment: shapeSeg(fresh) }, {}, env, request);
    }

    let editedIn = row.edited_in, editedOut = row.edited_out, voided = isVoided(row) ? 1 : 0;
    if ("editedIn" in b) { editedIn = b.editedIn ? toIso(b.editedIn) : null; if (b.editedIn && !editedIn) return error("Invalid start time.", 400, env, request); }
    if ("editedOut" in b) { editedOut = b.editedOut ? toIso(b.editedOut) : null; if (b.editedOut && !editedOut) return error("Invalid end time.", 400, env, request); }
    if ("void" in b) voided = b.void ? 1 : 0;

    const fIn = editedIn || row.clock_in;
    const fOut = editedOut || row.clock_out;
    if (fOut && Date.parse(fOut) < Date.parse(fIn))
      return error("End time can't be before the start time.", 400, env, request);

    const date = londonDate(new Date(fIn));   // regroup by the effective start day
    await db.prepare(
      "UPDATE office_shifts SET edited_in=?, edited_out=?, edit_note=?, voided=?, edited_by=?, edited_at=?, date=?, updated_at=? WHERE id=? AND tenant_id=?"
    ).bind(editedIn, editedOut, b.note || null, voided, me, nowIso, date, nowIso, b.id, db.tenantId).run();
    const fresh = await db.prepare("SELECT * FROM office_shifts WHERE id=? AND tenant_id=?").bind(b.id, db.tenantId).first();
    return json({ ok: true, segment: shapeSeg(fresh) }, {}, env, request);
  }

  // ── GET /office/timesheet?week= — weekly master timesheet (admin) ─────────
  if (path === "/office/timesheet" && request.method === "GET") {
    if (!(await isTimesheetAdmin(env, tenantId, me))) return error("Forbidden", 403, env, request);
    await autoCloseOverdue(env, tenantId, null);   // whole tenant — the admin view applies any due 19:00 stops
    const monday = mondayOf(isDateStr(url.searchParams.get("week") || "") ? url.searchParams.get("week") : londonDate());
    const sheet = await officeWeekSummary(env, tenantId, monday);
    return json({ ok: true, ...sheet }, {}, env, request);
  }

  return error("Unknown office route", 404, env, request);
}
