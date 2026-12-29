// Engineer timesheets (+ self-employed invoicing and mileage) — /ts/*
//
// Engineers enter start/finish times per day and which job(s) they were on.
// Employed staff stop there. Self-employed staff can additionally claim
// mileage (site postcode → estimated road miles) and generate a sequential,
// numbered invoice PDF which is stored in R2 and retrievable by admin.
//
//   Any session (own data):
//     GET  /ts/me                      effective settings for the caller
//     POST /ts/me                      self-service bits: homePostcode, details,
//                                      rate/rateType (admin can override later)
//     GET  /ts/my?week=<Mon>           own week (days + computed pay + invoice)
//     POST /ts/my { week, days }       save own week (blocked once invoiced)
//     GET  /ts/sites?q=                site suggestions (name + postcode)
//     GET  /ts/mileage?from=&to=       postcode → postcode estimated road miles
//     GET  /ts/invoices                own invoices (signed URLs)
//     POST /ts/invoice { week, rate? } generate + store this week's invoice PDF
//     POST /ts/invoice/next { next }   set own next invoice number
//   Admin (FullAccess | TimesheetAdmin):
//     GET  /ts/admin/overview?week=    every user's week, totals, invoice state
//     POST /ts/admin/save              edit a user's week
//     GET  /ts/admin/config            defaults + per-user settings
//     POST /ts/admin/config            save settings
//     GET  /ts/invoices?u=<user|all>   anyone's invoices
//     POST /ts/invoice/delete { id }   remove a wrong invoice (frees its number)
//   Public (signature-verified in-handler — see index.js PUBLIC_ROUTES):
//     GET  /ts/invoice-file?key=&exp=&sig=   stream an invoice PDF
//
// Pay maths per day: span = finish − start (finish ≤ start rolls past midnight),
// minus commuteMins × 2 (if that user has the commute deduction), minus
// lunchMins (if that user has the lunch deduction and span ≥ lunchThresholdH).
// All the switches live in app_config engts:cfg:<tid> — no schema changes.
//
// Mileage estimate: postcodes.io lat/lng (custom domain — worker-fetchable),
// haversine × 1.25 road factor, × 2 for the round trip. Always editable by
// the engineer before saving — it's an estimate, not gospel.

import { json, error, corsHeaders } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { signedFileUrl, verifyFileSig } from "../lib/filesign.js";
import { PdfDoc, textWidth } from "../lib/pdf.js";
import { approvedLeaveInRange, bankHolidaysInRange } from "./holidays.js";
import { sendToUser } from "./push.js";
import { sendEmail } from "../lib/email.js";

// Approved leave for a Mon–Sun week as { "YYYY-MM-DD": {type, half} } for one
// user — an approved holiday auto-shows on the timesheet without any entry.
async function holidayDaysFor(env, tid, username, monday) {
  const end = weekDays(monday)[6];
  const map = await approvedLeaveInRange(env, tid, monday, end, username);
  return map[username] || {};
}

const CFG_KEY = tid => `engts:cfg:${tid}`;
const INV_PREFIX = tid => `invoices/${tid}/`;

const isDateStr = s => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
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
const toMin = t => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(t || "").trim()); return m ? (+m[1]) * 60 + (+m[2]) : null; };
const normPc = pc => String(pc || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const round1 = n => Math.round(n * 10) / 10;
const money = n => "£" + (Math.round(n * 100) / 100).toFixed(2);

let TABLES_ENSURED = false;   // once per isolate — the tables persist in D1
async function ensureTables(env) {
  if (TABLES_ENSURED) return;
  TABLES_ENSURED = true;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS eng_timesheets (
    tenant_id INTEGER NOT NULL DEFAULT 1, week TEXT NOT NULL, username TEXT NOT NULL,
    data TEXT, at TEXT, PRIMARY KEY (tenant_id, week, username))`).run();
  // Office approval: a locked, engineer-read-only week + an office note.
  try { await env.DB.prepare("ALTER TABLE eng_timesheets ADD COLUMN approved_at TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE eng_timesheets ADD COLUMN approved_by TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE eng_timesheets ADD COLUMN admin_note TEXT").run(); } catch {}
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS eng_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER NOT NULL DEFAULT 1,
    username TEXT NOT NULL, number INTEGER NOT NULL, week TEXT NOT NULL,
    hours REAL, miles REAL, labour REAL, mileage REAL, total REAL,
    r2_key TEXT, at TEXT,
    UNIQUE (tenant_id, username, number), UNIQUE (tenant_id, username, week))`).run();
  // Stamped once the invoice PDF has been auto-emailed to the accounts inbox
  // (so the weekly email sweep never sends the same invoice twice).
  try { await env.DB.prepare("ALTER TABLE eng_invoices ADD COLUMN emailed_at TEXT").run(); } catch {}
  // Known round-trip mileage per site (from the base postcode) — the register
  // the admin edits; engineer mileage rows auto-fill from it.
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS site_miles (
    tenant_id INTEGER NOT NULL DEFAULT 1, key TEXT NOT NULL,
    name TEXT, postcode TEXT, miles REAL, updated_at TEXT,
    PRIMARY KEY (tenant_id, key))`).run();
  // Job-status time capture: Travelling/In Progress opens a segment for the
  // acting engineer, any other status closes it — the timesheet auto-fills
  // from these (see trackJobTime / jobTimeAuto).
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS job_time_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER NOT NULL DEFAULT 1,
    username TEXT NOT NULL, job_id TEXT NOT NULL, job_ref TEXT, site TEXT, postcode TEXT,
    started_at TEXT NOT NULL, ended_at TEXT)`).run();
  // Ledger columns (costing.js): travel-vs-onsite split + auto-close tag.
  try { await env.DB.prepare("ALTER TABLE job_time_segments ADD COLUMN kind TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE job_time_segments ADD COLUMN auto_closed INTEGER").run(); } catch {}
  // 'timesheet' marks a segment materialised from an engineer's submitted per-job
  // hours (it replaces the status-tap capture for that engineer/job/day).
  try { await env.DB.prepare("ALTER TABLE job_time_segments ADD COLUMN source TEXT").run(); } catch {}
  // Site register archived flag (costing.js) — read by /ts/sites suggestions.
  try { await env.DB.prepare("ALTER TABLE sites ADD COLUMN archived INTEGER DEFAULT 0").run(); } catch {}
  // Google-computed drive-home minutes for the day (overwritten on each job
  // completion); used as the timesheet finish when the engineer doesn't End Day.
  try { await env.DB.prepare("ALTER TABLE shifts ADD COLUMN home_drive_mins INTEGER").run(); } catch {}
}

// ── Job-status time capture (called from sla.js on every status change) ─────
// "Travelling"/"In Progress" start the clock on that job for the ACTING
// engineer (closing their clock on any other job); every other status stops
// it. Only counts when the actor is actually assigned to the job, so office
// edits never start anyone's clock. Best-effort: never breaks the job save.
const TS_ACTIVE = new Set(["travelling", "in progress"]);
export async function trackJobTime(env, tid, actor, before, after) {
  try {
    if (!actor || !after) return;
    if (after.college) return;   // a college day is a scheduler place-holder — a tap on it is never time on a job
    const bs = String((before && before.status) || "").toLowerCase().trim();
    const as = String((after && after.status) || "").toLowerCase().trim();
    if (bs === as) return;
    const engs = (Array.isArray(after.assignedEngineers) && after.assignedEngineers.length)
      ? after.assignedEngineers : (after.assignedTo ? [after.assignedTo] : []);
    const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
    let mine = engs.some(e => normId(e) === normId(actor));
    if (!mine) {
      try {
        const { results } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
        const map = {};
        for (const u of results || []) {
          map[normId(u.username)] = u.username;
          const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
          if (full) map[normId(full)] = u.username;
        }
        mine = engs.some(e => map[normId(e)] === actor);
      } catch {}
    }
    if (!mine) return;
    await ensureTables(env);
    const now = new Date().toISOString();
    const DONE = new Set(["complete", "closed", "invoiced"]);   // finished statuses
    if (TS_ACTIVE.has(as)) {
      // one clock at a time: starting this job ends any other open segment
      await env.DB.prepare(
        "UPDATE job_time_segments SET ended_at=? WHERE tenant_id=? AND username=? AND ended_at IS NULL AND job_id!=?"
      ).bind(now, tid, actor, String(after.id)).run();
      // Travelling and In Progress are separate segments (travel vs on-site
      // costing) — a status flip on the SAME job closes the old kind first.
      const kind = as === "travelling" ? "travel" : "onsite";
      const open = await env.DB.prepare(
        "SELECT id, kind FROM job_time_segments WHERE tenant_id=? AND username=? AND job_id=? AND ended_at IS NULL"
      ).bind(tid, actor, String(after.id)).first();
      if (open && (open.kind || "onsite") !== kind) {
        await env.DB.prepare("UPDATE job_time_segments SET ended_at=? WHERE id=? AND tenant_id=?")
          .bind(now, open.id, tid).run();
      }
      if (!open || (open.kind || "onsite") !== kind) await env.DB.prepare(
        "INSERT INTO job_time_segments (tenant_id, username, job_id, job_ref, site, postcode, started_at, kind) VALUES (?,?,?,?,?,?,?,?)"
      ).bind(tid, actor, String(after.id), after.helpdeskRef || String(after.id),
        after.siteName || "", String(after.postcode || "").toUpperCase(), now, kind).run();
    } else {
      const res = await env.DB.prepare(
        "UPDATE job_time_segments SET ended_at=? WHERE tenant_id=? AND username=? AND job_id=? AND ended_at IS NULL"
      ).bind(now, tid, actor, String(after.id)).run();
      const closed = !!(res && res.meta && res.meta.changes > 0);
      // COMPLETION-ONLY engineers: they "Start Day" then just mark each job
      // Complete (never tap Travelling/In Progress), so there's no open segment
      // to close. Infer this job's time as the gap since their last activity —
      // the previous job's finish, else today's shift clock-on — so their hours
      // and per-job costing still fill in. Only for genuinely finished statuses.
      if (!closed && DONE.has(as)) {
        const dayStart = now.slice(0, 10) + "T00:00:00.000Z", dayEnd = now.slice(0, 10) + "T23:59:59.999Z";
        const exists = await env.DB.prepare(
          "SELECT 1 FROM job_time_segments WHERE tenant_id=? AND username=? AND job_id=? AND started_at>=? AND started_at<=? LIMIT 1"
        ).bind(tid, actor, String(after.id), dayStart, dayEnd).first();
        if (!exists) {
          const last = await env.DB.prepare(
            "SELECT MAX(ended_at) AS e FROM job_time_segments WHERE tenant_id=? AND username=? AND ended_at IS NOT NULL AND started_at>=? AND started_at<=?"
          ).bind(tid, actor, dayStart, dayEnd).first();
          let anchor = last && last.e ? last.e : null;
          if (!anchor) {
            const sh = await env.DB.prepare("SELECT clock_on_at FROM shifts WHERE tenant_id=? AND username=? AND date=?")
              .bind(tid, actor, now.slice(0, 10)).first().catch(() => null);
            if (sh && sh.clock_on_at) anchor = sh.clock_on_at;
          }
          if (anchor) {
            const span = Date.parse(now) - Date.parse(anchor);
            if (span > 60000 && span <= MAX_SEG_MS) await env.DB.prepare(
              "INSERT INTO job_time_segments (tenant_id, username, job_id, job_ref, site, postcode, started_at, ended_at, kind, source) VALUES (?,?,?,?,?,?,?,?,?,?)"
            ).bind(tid, actor, String(after.id), after.helpdeskRef || String(after.id),
              after.siteName || "", String(after.postcode || "").toUpperCase(), anchor, now, "onsite", "shift").run();
          }
        }
      }
    }
    // On EVERY completion, (re)compute the Google drive time from this job home
    // and store it on today's shift — overwritten each job, since any completion
    // could be their last. Used as the timesheet finish when they don't End Day.
    if (DONE.has(as)) {
      const sh = await env.DB.prepare("SELECT clock_on_at, clock_off_at FROM shifts WHERE tenant_id=? AND username=? AND date=?")
        .bind(tid, actor, now.slice(0, 10)).first().catch(() => null);
      if (sh && sh.clock_on_at && !sh.clock_off_at && after.postcode) {
        const homePc = await homePostcodeFor(env, tid, actor);
        if (homePc) {
          let mins = await driveMinutesGoogle(env, after.postcode, homePc);
          if (mins == null) { try { const [a, b] = await Promise.all([lookupPostcode(after.postcode), lookupPostcode(homePc)]); if (a && b) mins = Math.round(haversineMiles(a, b) * ROAD_FACTOR / 30 * 60); } catch {} }
          if (mins != null && mins >= 0 && mins < 300)
            await env.DB.prepare("UPDATE shifts SET home_drive_mins=? WHERE tenant_id=? AND username=? AND date=?").bind(mins, tid, actor, now.slice(0, 10)).run();
        }
      }
    }
  } catch { /* time capture must never break a job update */ }
}

// The captured week for one user, folded to per-London-day windows:
// { "YYYY-MM-DD": { start, finish|null, open, jobs:[{ref,site,postcode}] } }.
// A segment left open on an earlier day is lazily closed at 19:00 that day
// (or an hour after it started, if it started later than that).
const MAX_SEG_MS = 14 * 3600e3; // a session longer than a long shift = forgotten status change → clamp
export async function jobTimeAuto(env, tid, username, monday, opts = {}) {
  const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 7);
  const end = endD.toISOString().slice(0, 10);
  const lDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso).slice(0, 10); } };
  const lTime = iso => { try { return new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
  const out = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT * FROM job_time_segments WHERE tenant_id=? AND username=? AND started_at>=? AND started_at<? AND (source IS NULL OR source!='timesheet') ORDER BY started_at"
    ).bind(tid, username, monday, end).all();
    const today = lDate(new Date().toISOString());
    for (const seg of results || []) {
      const date = lDate(seg.started_at);
      let endedAt = seg.ended_at, open = false;
      const forgotClose = () => {   // close at ~19:00 that day (or start+1h)
        const cut = new Date(seg.started_at); cut.setHours(cut.getHours() + 1);
        const sevenPm = new Date(date + "T18:00:00Z");   // ≈19:00 London summer / 18:00 winter — a fallback
        return (cut > sevenPm ? cut : sevenPm).toISOString();
      };
      if (!endedAt) {
        if (date < today) {
          endedAt = forgotClose();
          // auto_closed marks it for the exceptions list ("never finished the job")
          try { await env.DB.prepare("UPDATE job_time_segments SET ended_at=?, auto_closed=1 WHERE id=? AND tenant_id=?").bind(endedAt, seg.id, tid).run(); } catch {}
        } else { open = true; }
      } else if (Date.parse(endedAt) - Date.parse(seg.started_at) > MAX_SEG_MS) {
        // Closed only when the NEXT job was tapped days later → a forgotten
        // status change. Clamp so one stale session can't span days (would
        // otherwise show a wild finish time and inflate pay/costing).
        endedAt = forgotClose();
        try { await env.DB.prepare("UPDATE job_time_segments SET ended_at=?, auto_closed=1 WHERE id=? AND tenant_id=?").bind(endedAt, seg.id, tid).run(); } catch {}
      }
      const o = out[date] = out[date] || { s: Infinity, e: 0, open: false, jobs: [], lastPc: "" };
      o.s = Math.min(o.s, Date.parse(seg.started_at));
      if (open) { o.open = true; }
      else { const em = Date.parse(endedAt); if (em >= o.e) { o.e = em; o.lastPc = seg.postcode || ""; } }
      const ref = seg.job_ref || seg.job_id;
      if (!o.jobs.some(j => j.ref.toLowerCase() === String(ref).toLowerCase()))
        o.jobs.push({ ref, site: seg.site || "", postcode: seg.postcode || "" });
    }
  } catch {}
  // "Start Day" / "End Day" shifts are the authoritative day boundaries when set.
  const shifts = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT date, clock_on_at, clock_off_at, home_drive_mins, data FROM shifts WHERE tenant_id=? AND username=? AND date>=? AND date<?"
    ).bind(tid, username, monday, end).all();
    for (const s of results || []) { const dt = s.clock_on_at ? lDate(s.clock_on_at) : s.date; if (dt) shifts[dt] = s; }
  } catch {}
  // Real home (profile) first; the timesheet-settings postcode is mostly the office.
  const homePc = normPc(await profileHomePostcode(env, tid, username)) || normPc(opts.homePostcode || "");
  let homeCoord;   // resolved lazily, once — the dropped home PIN first, else the postcode
  const getHome = async () => {
    if (homeCoord !== undefined) return homeCoord;
    homeCoord = null;
    try {
      const u = await env.DB.prepare("SELECT profile FROM users WHERE username=?").bind(username).first();
      const pr = u && u.profile ? JSON.parse(u.profile) : {};
      const lat = Number(pr.homeLat), lng = Number(pr.homeLng ?? pr.homeLon);
      if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) homeCoord = { lat, lng };
    } catch {}
    if (!homeCoord) { const pp = normPc(await profileHomePostcode(env, tid, username)); if (pp) homeCoord = await lookupPostcode(pp).catch(() => null); }
    if (!homeCoord && homePc) homeCoord = await lookupPostcode(homePc).catch(() => null);
    return homeCoord;
  };
  // Where a Start / End press happened, relative to home: {miles, home}.
  const whereOf = async gps => {
    const p = parseGps(gps); if (!p) return null;
    const h = await getHome(); if (!h) return { miles: null, home: null, unknownHome: true };
    const miles = Math.round(haversineMiles(p, h) * 10) / 10;
    return { miles, home: miles <= AT_HOME_MILES, at: p };
  };

  const shaped = {};
  for (const date of new Set([...Object.keys(out), ...Object.keys(shifts)])) {
    const o = out[date], sh = shifts[date];
    let start = o ? lTime(new Date(o.s).toISOString()) : "";
    if (sh && sh.clock_on_at) { const cs = lTime(sh.clock_on_at); if (cs && (!start || cs < start)) start = cs; }   // Start Day = real start
    let finish = null, open = false, travelHome = false;
    let endAttempt = null;
    try { endAttempt = sh && sh.data ? (JSON.parse(sh.data) || {}).endAttempt : null; } catch {}
    const startWhere = sh && sh.clock_on_gps ? await whereOf(sh.clock_on_gps) : null;
    let endWhere = null, homeMins = null;
    // The End press (a real clock-off, or one refused by an open job) is the
    // finish. Pressed AT HOME → that's it. Pressed AWAY from home (on site) →
    // they still had to drive back, so the drive home is added on top.
    let pressAt = null, pressGps = null, endManual = null;
    try { endManual = sh && sh.data ? (JSON.parse(sh.data) || {}).endManual : null; } catch {}
    if (endManual && endManual.at) {
      // An office correction of the day's end (shifts.data.endManual {at, note, home, by}) beats everything.
      finish = lTime(endManual.at);
      endWhere = { miles: null, home: endManual.home !== false, note: endManual.note || "", by: endManual.by || "" };
    } else if (sh && sh.clock_off_at) { pressAt = sh.clock_off_at; pressGps = sh.clock_off_gps; }
    else if (endAttempt && endAttempt.at && (!o || !o.e || Date.parse(endAttempt.at) >= o.e - 5 * 60000)) { pressAt = endAttempt.at; pressGps = endAttempt.gps; }
    if (pressAt) {
      finish = lTime(pressAt);
      endWhere = pressGps ? await whereOf(pressGps) : null;
      if (endWhere && endWhere.home === false && endWhere.at) {
        let mins = await driveMinutesCoords(env, endWhere.at, await getHome());
        if (mins == null) mins = Math.round(endWhere.miles * ROAD_FACTOR / 30 * 60);
        if (mins != null && mins > 0 && mins < 300) { finish = lTime(new Date(Date.parse(pressAt) + mins * 60000).toISOString()); travelHome = true; homeMins = mins; }
      }
    } else if (o) {
      if (o.open || !o.e) open = true;
      else {
        finish = lTime(new Date(o.e).toISOString());
        // No End Day → add drive home. Prefer the Google minutes captured at the
        // last job completion (shift.home_drive_mins); else compute via Google
        // now; last resort only, a straight-line estimate.
        let mins = (sh && sh.home_drive_mins != null) ? Number(sh.home_drive_mins) : null;
        if (mins == null && o.lastPc && homePc) mins = await driveMinutesGoogle(env, o.lastPc, homePc, { cached: true });
        if (mins == null && o.lastPc && homePc) {
          try { const [a, b] = await Promise.all([lookupPostcode(o.lastPc), getHome()]); if (a && b) mins = Math.round(haversineMiles(a, b) * ROAD_FACTOR / 30 * 60); } catch {}
        }
        if (mins != null && mins > 0 && mins < 300) { finish = lTime(new Date(o.e + mins * 60000).toISOString()); travelHome = true; homeMins = mins; }
      }
    }
    const strip = w => w ? { miles: w.miles, home: w.home, ...(w.note ? { note: w.note, by: w.by } : {}) } : null;
    shaped[date] = { start, finish, open, jobs: o ? o.jobs : [], travelHome, homeMins,
      where: { start: strip(startWhere), end: strip(endWhere), endPressed: !!(pressAt || (endManual && endManual.at)), endRefused: !!(pressAt && !(sh && sh.clock_off_at)), manual: !!(endManual && endManual.at) } };
  }
  return shaped;
}
const normKey = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

// Minutes captured (status-tap, closed segments — NOT timesheet ones) per
// job_id + London-day for one user, over the week. Pre-fills the hours boxes.
async function capturedMinsWeek(env, tid, username, monday) {
  const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 8);
  const end = endD.toISOString().slice(0, 10);
  const lDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso || "").slice(0, 10); } };
  const cap = {};
  try {
    const { results } = await env.DB.prepare(
      "SELECT job_id, started_at, ended_at FROM job_time_segments WHERE tenant_id=? AND username=? AND started_at>=? AND started_at<? AND ended_at IS NOT NULL AND (source IS NULL OR source!='timesheet')"
    ).bind(tid, username, monday, end).all();
    for (const s of results || []) {
      const mins = Math.min(MAX_SEG_MS, Math.max(0, Date.parse(s.ended_at) - Date.parse(s.started_at))) / 60000;
      const k = s.job_id + "|" + lDate(s.started_at);
      cap[k] = (cap[k] || 0) + mins;
    }
  } catch {}
  return cap;
}

// ref/site labels for every job id referenced by a week's jobHours — so a job
// the engineer ADDED (not one they were booked on) still renders on reload.
async function jobMetaFor(env, tid, days) {
  const ids = new Set();
  for (const d of Object.values(days || {})) for (const jid of Object.keys((d && d.jobHours) || {})) ids.add(jid);
  const meta = {};
  const arr = [...ids].slice(0, 200);
  if (!arr.length) return meta;
  try {
    const ph = arr.map(() => "?").join(",");
    const { results } = await env.DB.prepare(`SELECT id, helpdesk_ref, site_code, data FROM sla_jobs WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...arr).all();
    for (const r of results || []) {
      let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {}
      const ref = r.helpdesk_ref || d.helpdeskRef || r.id;
      const site = d.siteName || r.site_code || "";
      const postcode = d.postcode || d.sitePostcode || "";
      let place = d.address || "";
      // address is often just the postcode repeated — don't duplicate it
      if (place && postcode && place.trim().toUpperCase() === postcode.trim().toUpperCase()) place = "";
      meta[r.id] = { ref, site, postcode, place, label: ref + (site ? " — " + site : "") };
    }
  } catch {}
  return meta;
}

// Per-job rows for ONE London-day — the day-end sheet's job list. Unions:
//   (1) jobs with captured status-tap minutes that day,
//   (2) jobs booked (scheduled) on the day (so an untapped visit still shows),
//   (3) jobs the engineer already entered hours against (savedJobHours).
// Each row = { jobId, ref, site, label, capturedMins, hours } — hours defaults
// to the saved figure, else the captured minutes rounded to ¼h.
async function dayJobRows(env, tid, who, date, savedJobHours = {}) {
  const monday = mondayOf(date);
  const r2q = n => Math.round(n * 4) / 4;   // nearest quarter hour
  const cap = {};   // jobId -> minutes that day
  try {
    const capWeek = await capturedMinsWeek(env, tid, who, monday);
    for (const [k, mins] of Object.entries(capWeek)) {
      const i = k.lastIndexOf("|");
      if (i > 0 && k.slice(i + 1) === date) cap[k.slice(0, i)] = (cap[k.slice(0, i)] || 0) + mins;
    }
  } catch {}
  // Booked jobs on the date, matched to the engineer the same forgiving way the
  // assignment pushes resolve names.
  const booked = new Set();
  const bookMeta = {};
  try {
    const nextD = new Date(date + "T12:00:00Z"); nextD.setUTCDate(nextD.getUTCDate() + 1);
    const next = nextD.toISOString().slice(0, 10);
    const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
    const norm = s => String(s || "").toLowerCase().replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
    const map = {};
    try {
      const { results: users } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
      for (const u of users || []) { map[normId(u.username)] = u.username; const f = ((u.first_name || "") + " " + (u.last_name || "")).trim(); if (f) map[normId(f)] = u.username; }
    } catch {}
    const meN = norm(who);
    const isMe = e => { const r = map[normId(e)]; if (r != null) return r === who; const n = norm(e); return !!n && (n === meN || n.includes(meN) || meN.includes(n)); };
    const londonDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso).slice(0, 10); } };
    const { results } = await env.DB.prepare(
      "SELECT id, helpdesk_ref, site_code, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<? LIMIT 500"
    ).bind(tid, date, next + "T23:59:59Z").all();
    for (const r of results || []) {
      if (londonDate(r.scheduled_at) !== date) continue;
      let d = {}; try { d = JSON.parse(r.data || "{}"); } catch { continue; }
      const engs = (Array.isArray(d.assignedEngineers) && d.assignedEngineers.length) ? d.assignedEngineers : (d.assignedTo ? [d.assignedTo] : []);
      if (!engs.some(isMe)) continue;
      booked.add(r.id);
      bookMeta[r.id] = { ref: r.helpdesk_ref || d.helpdeskRef || r.id, site: d.siteName || r.site_code || "" };
    }
  } catch {}
  const ids = new Set([...Object.keys(cap), ...booked, ...Object.keys(savedJobHours || {})]);
  if (!ids.size) return { jobs: [], notAttended: [] };
  const normIdSelf = String(who || "").toLowerCase().replace(/\s+/g, ".").trim();
  const meta = {};
  try {
    const arr = [...ids].slice(0, 200);
    const ph = arr.map(() => "?").join(",");
    const { results } = await env.DB.prepare(`SELECT id, helpdesk_ref, site_code, data FROM sla_jobs WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...arr).all();
    for (const r of results || []) {
      let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {}
      // The engineer's OWN status (multi-engineer jobs carry a slice each) else
      // the shared/top-level status.
      const es = d.engStatus && d.engStatus[normIdSelf];
      const status = String((es && es.status) || d.status || "");
      meta[r.id] = { ref: r.helpdesk_ref || d.helpdeskRef || r.id, site: d.siteName || r.site_code || "", status };
    }
  } catch {}
  // A job counts as ATTENDED (gets a time box) if the engineer tapped it (captured
  // minutes), already logged hours, or its status shows they went — INCLUDING the
  // parked outcomes On Hold / Quote / Order. Only Scheduled/Pending/Cancelled with
  // no time is "not reached today" — no time box, just a note, so they never have
  // to put hours against a job they didn't get to.
  const NOT_ATTENDED = new Set(["scheduled", "pending", "cancelled", "new", ""]);
  const jobs = [], notAttended = [];
  for (const id of ids) {
    const m = meta[id] || bookMeta[id] || { ref: id, site: "", status: "" };
    const capturedMins = Math.round(cap[id] || 0);
    const saved = savedJobHours && savedJobHours[id] != null ? Number(savedJobHours[id]) : null;
    const attended = saved != null || capturedMins > 0 || !NOT_ATTENDED.has(String(m.status || "").toLowerCase());
    if (!attended) { notAttended.push({ jobId: id, ref: m.ref, site: m.site, status: m.status }); continue; }
    // Captured status-tap time ALWAYS wins; a saved/typed figure is only used
    // when nothing was captured for the job that day.
    const hours = capturedMins > 0 ? r2q(capturedMins / 60) : (saved != null ? saved : 0);
    jobs.push({ jobId: id, ref: m.ref, site: m.site, label: m.ref + (m.site ? " — " + m.site : ""), capturedMins, hours, status: m.status });
  }
  jobs.sort((a, b) => (b.capturedMins - a.capturedMins) || String(a.ref).localeCompare(String(b.ref)));
  notAttended.sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
  return { jobs, notAttended };
}

// Materialise submitted per-job hours into the labour ledger. Each (day, job)
// with hours becomes a `source='timesheet'` segment; it REPLACES the status-tap
// segments for that engineer/job/day, so costing reads the engineer's figure and
// never double-counts. Idempotent: the week's timesheet segments are rebuilt.
async function materialiseTimesheet(env, tid, username, monday, days) {
  const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 7);
  const end = endD.toISOString().slice(0, 10);
  // Clear this user's timesheet segments for the week, then rebuild from `days`.
  try { await env.DB.prepare("DELETE FROM job_time_segments WHERE tenant_id=? AND username=? AND source='timesheet' AND started_at>=? AND started_at<?").bind(tid, username, monday, end).run(); } catch {}
  for (const [date, d] of Object.entries(days || {})) {
    const jh = (d && d.jobHours && typeof d.jobHours === "object") ? d.jobHours : {};
    for (const [jobId, hrs] of Object.entries(jh)) {
      const h = Math.max(0, Math.min(24, parseFloat(hrs) || 0));
      if (!(h > 0) || !jobId) continue;
      let ref = jobId, site = "";
      try {
        const row = await env.DB.prepare("SELECT helpdesk_ref, site_code, data FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, jobId).first();
        if (row) { ref = row.helpdesk_ref || jobId; let dd = {}; try { dd = JSON.parse(row.data || "{}"); } catch {} site = dd.siteName || row.site_code || ""; }
      } catch {}
      const startISO = date + "T09:00:00.000Z";
      const endISO = new Date(Date.parse(startISO) + Math.round(h * 60) * 60000).toISOString();
      // Replace the status-tap capture for this engineer/job/day.
      try { await env.DB.prepare("DELETE FROM job_time_segments WHERE tenant_id=? AND username=? AND job_id=? AND (source IS NULL OR source!='timesheet') AND started_at>=? AND started_at<?").bind(tid, username, jobId, date + "T00:00:00Z", date + "T23:59:59Z").run(); } catch {}
      try { await env.DB.prepare("INSERT INTO job_time_segments (tenant_id, username, job_id, job_ref, site, postcode, started_at, ended_at, kind, source) VALUES (?,?,?,?,?,?,?,?,?,?)").bind(tid, username, jobId, ref, site, "", startISO, endISO, "onsite", "timesheet").run(); } catch {}
    }
  }
}

// ── Settings (app_config JSON, per-user overrides on shared defaults) ────────
const DEFAULTS = { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, pencePerMile: 45,
  radiusMiles: 10, overtimeThresholdH: 8, dueDow: 3, dueTime: "12:00", remindersOn: true,
  basePostcode: "PO15 5RQ", company: "Mostlane",
  // Weekly auto-email of submitted self-employed invoices to the accounts inbox.
  emailInvoices: true, emailDow: 3, emailTime: "13:00", invoiceEmail: "accounts@mostlane.com" };
const VERIFY_KEY = (tid, week) => `ts:verify:${tid}:${week}`;
const normReg = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// Timesheet reminders are ON unless explicitly turned off in Settings.
const remindersEnabled = cfg => !(cfg && cfg.defaults && cfg.defaults.remindersOn === false);
// Minimal forced-tool Anthropic call (mirrors sla.js anthropicTool).
async function anthropicToolLocal(env, { system, user, toolName, schema, maxTokens }) {
  const key = env.ANTHROPIC_API_KEY;
  if (!key) return { ok: false, error: "AI isn't configured (no API key)." };
  const model = env.ANTHROPIC_MODEL || "claude-sonnet-5";
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: maxTokens || 1500, system, tools: [{ name: toolName, description: "Return the result.", input_schema: schema }], tool_choice: { type: "tool", name: toolName }, messages: [{ role: "user", content: user }] }),
    });
    if (!resp.ok) { let d = ""; try { d = (await resp.json())?.error?.message || ""; } catch {} return { ok: false, error: "AI error" + (d ? " (" + d + ")" : "") }; }
    const payload = await resp.json();
    const block = Array.isArray(payload.content) ? payload.content.find(c => c.type === "tool_use" && c.name === toolName) : null;
    if (!block?.input) return { ok: false, error: "AI returned nothing usable." };
    return { ok: true, input: block.input };
  } catch { return { ok: false, error: "Couldn't reach the AI service." }; }
}
// AI reconstruction of ONE engineer's week: attribute each van trip to the job
// they booked (travel to a site = that job's time; drive home → the last job),
// ignore fuel/quick stops, and suggest per-job hours where the entry looks off.
const DOW3 = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
async function tsVerifyEngineerAI(env, e, monday, poolVans) {
  const dlab = dt => { const d = new Date(dt + "T12:00:00Z"); return DOW3[d.getUTCDay()] + " " + dt.slice(8); };
  const blocks = e.dayLog.filter(d => d.entered > 0 || d.moved).map(d => {
    const jobs = (d.jobs || []).length ? d.jobs.map(j => `[${j.ref}] ${j.site || "?"}${j.postcode ? " (" + j.postcode + (j.place ? ", " + j.place : "") + ")" : (j.place ? " (" + j.place + ")" : "")} — entered ${j.entered}h`).join("; ") : "(none booked)";
    const trips = (d.trips || []).length ? d.trips.map(t => `${t.s}–${t.e} → ${t.to || "?"} (drive ${t.drive}m, stop ${t.stop}m)`).join("\n      ")
      : (d.moved ? `van out ${d.vanStart}–${d.vanEnd}` : "van did not move");
    return `  ${dlab(d.date)} (${d.date}) — booked: ${jobs}\n      Trips: ${trips}`;
  }).join("\n");
  const pool = (poolVans || []).length ? "\n\nPool/unassigned vans that moved (they may have collected one — use to explain a day their own van didn't move):\n" +
    poolVans.map(v => `  ${v.reg} "${v.driver || "?"}": ` + Object.entries(v.days || {}).map(([dt, x]) => `${dlab(dt)} ${x.s}–${x.e}${(x.locs || []).length ? " [" + x.locs.join("; ") + "]" : ""}`).join("; ")).join("\n") : "";
  const schema = { type: "object", properties: {
    verdict: { type: "string", enum: ["ok", "check", "flag"] },
    summary: { type: "string", description: "One short sentence overall." },
    days: { type: "array", items: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD" },
      jobs: { type: "array", items: { type: "object", properties: {
        ref: { type: "string", description: "the booked job ref exactly as given" },
        suggested: { type: "number", description: "hours you think this job actually took, 0.25 steps" },
        note: { type: "string", description: "short reason, only if it differs from entered" }
      }, required: ["ref", "suggested"] } }
    }, required: ["date"] } },
    flags: { type: "array", items: { type: "object", properties: { date: { type: "string" }, severity: { type: "string", enum: ["low", "medium", "high"] }, reason: { type: "string" } }, required: ["reason"] } }
  }, required: ["verdict"] };
  const system = "You reconstruct a UK field engineer's working day from van tracker trips and suggest, PER JOB, roughly how the day's hours split across their booked jobs. Rules: "
    + "(1) A job's time = travel TO that site + time ON site. Count the drive to a site as part of that site's job. The final drive HOME from the last job counts toward that last job. "
    + "(2) IGNORE incidental stops — petrol/fuel stations, shops, supermarkets, cafes, builders' merchants/suppliers, and any brief stop (under ~15 min) that isn't a booked job — these are NOT jobs; don't create jobs for them or add their time to a job. "
    + "(3) MATCH BY LOCATION, NOT BY NAME. The tracker labels are nearby roads/shops/POIs (e.g. 'Newtown Rd', a supermarket) — they will almost NEVER contain the job's actual site name. Match a booked job to the tracker using its POSTCODE and TOWN: if the van was in that postcode district or town, treat the job as attended. Do NOT say a job has 'no matching location' just because its name isn't in the labels — that is expected. "
    + "(4) On-site work often does not move the van, and the engineer may be dropped off or work a gang/subcontract job while the van sits at a yard or a different spot — a van parked somewhere for hours, or barely moving, is NORMAL and is not evidence the hours are wrong. "
    + "(5) For each booked job estimate the hours it actually took to the nearest 0.25h. Only add a `note` when you are genuinely confident the entered hours are wrong (e.g. the van was demonstrably in a completely different area all day AND nowhere near the job's postcode/town), differing by more than ~1.5h. When the van was in the right town/postcode, or you cannot tell, set `suggested` equal to `entered` and leave `note` empty. "
    + "(6) Be conservative — telematics is approximate. Do not penalise the engineer for gaps you cannot explain. Use the booked job refs EXACTLY as given. (An overall verdict is computed separately from the hours totals — focus only on the per-job split and only genuinely confident notes.)";
  const user = `Engineer ${e.name} (${e.username}), week beginning ${monday}, assigned van ${e.reg || "none"}. They entered ${e.total}h total; van door-to-door ${e.weekSpanH}h.\n\nDays:\n${blocks}${pool}\n\nReturn your per-job suggested hours and any flags.`;
  const r = await anthropicToolLocal(env, { system, user, toolName: "verify_engineer", schema, maxTokens: 2000 });
  if (!r.ok) return { error: r.error };
  return r.input || {};
}
// Deterministic day-level verdict — this drives the red/amber flags, NOT the
// AI's location matching. Only two things are a real problem the fleet data can
// prove: (a) the van worked a real day but NOTHING was booked, and (b) the
// engineer booked clearly MORE hours than the van was even out (door-to-door).
// A site-name that doesn't appear in the tracker labels is NOT a discrepancy
// (labels are nearby roads, never the site's name), so it never flags here.
function tsDeterministicVerdict(e) {
  const r1 = n => Math.round(n * 10) / 10;
  const rank = { ok: 0, check: 1, flag: 2 };
  const flags = []; const byDate = {}; let worst = "ok"; let flagN = 0, checkN = 0;
  for (const d of e.dayLog || []) {
    const entered = +d.entered || 0;
    const span = (d.spanH == null ? null : +d.spanH);
    const moved = !!d.moved;
    let v = "ok", reason = "", sev = "low";
    if (entered === 0 && moved && span != null && span >= 3) {
      v = "flag"; sev = "high"; reason = `Van was out about ${r1(span)}h but no hours were booked.`;
    } else if (entered > 0 && moved && span != null) {
      const over = entered - span;
      if (over > Math.max(2, span * 0.35)) { v = "flag"; sev = "high"; reason = `Booked ${r1(entered)}h but the van was only out ${r1(span)}h.`; }
      else if (over > 1) { v = "check"; sev = "medium"; reason = `Booked a bit more than the van was out (${r1(entered)}h vs ${r1(span)}h).`; }
    }
    byDate[d.date] = v;
    if (v !== "ok") { flags.push({ date: d.date, severity: sev, reason }); if (v === "flag") flagN++; else checkN++; }
    if (rank[v] > rank[worst]) worst = v;
  }
  let summary;
  if (worst === "flag") summary = (flagN === 1 ? "One day needs a look" : `${flagN} days need a look`) + " against the van data" + (checkN ? `, plus ${checkN} minor` : "") + ".";
  else if (worst === "check") summary = (checkN === 1 ? "One day is" : `${checkN} days are`) + " a little over the van time — worth a glance.";
  else summary = "Booked hours line up with the van's door-to-door time.";
  return { verdict: worst, flags, summary, byDate };
}
async function hasEngTimesheet(env, tid, username) {
  try { const p = await permissionsFor(env, tid, username); return p.EngTimesheet === "Yes"; } catch { return false; }
}
const DOW_NAME = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export async function getCfg(env, tid) {
  let cfg = { defaults: { ...DEFAULTS }, byUser: {} };
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(CFG_KEY(tid)).first();
    if (row && row.value) { const v = JSON.parse(row.value); cfg.defaults = Object.assign(cfg.defaults, v.defaults || {}); cfg.byUser = v.byUser || {}; }
  } catch {}
  return cfg;
}
async function saveCfg(env, tid, cfg) {
  await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, CFG_KEY(tid), JSON.stringify(cfg)).run();
}
// One person's pay settings changed from ANOTHER screen (Daily Labour → People).
// It writes the SAME record the Engineer Timesheets settings edit, so there is
// only ever one rate / overtime / travel / lunch rule per person.
export async function patchUserCfg(env, tid, username, v) {
  const cfg = await getCfg(env, tid);
  const mine = cfg.byUser[username] || (cfg.byUser[username] = {});
  for (const k of ["commute", "lunch"]) if (k in v) mine[k] = v[k] === true;
  for (const k of ["commuteMins", "lunchMins", "lunchThresholdH", "rate", "overtimeMult", "overtimeThresholdH"]) {
    if (k in v) { const n = parseFloat(v[k]); if (isFinite(n) && n >= 0) mine[k] = n; else delete mine[k]; }
  }
  if ("rateType" in v && (v.rateType === "hour" || v.rateType === "day")) mine.rateType = v.rateType;
  await saveCfg(env, tid, cfg);
  return mine;
}
async function userRow(env, tid, username) {
  return env.DB.prepare("SELECT username, first_name, last_name, employment_type, status, profile FROM users WHERE tenant_id=? AND username=?")
    .bind(tid, username).first();
}
function displayName(u) { return u ? ((`${u.first_name || ""} ${u.last_name || ""}`).trim() || u.username) : ""; }
function isSelfEmployed(u) { return /self/i.test(String((u && u.employment_type) || "")); }

// Effective settings for one user: shared defaults + their overrides + profile rates.
export function effectiveCfg(cfg, u) {
  const mine = (cfg.byUser && cfg.byUser[u.username]) || {};
  let profile = {}; try { profile = u.profile ? JSON.parse(u.profile) : {}; } catch {}
  const num = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
  return {
    employment: u.employment_type || "Employed",
    selfEmployed: isSelfEmployed(u),
    commute: mine.commute === true,          // 30 mins each way deducted
    lunch: mine.lunch === true,              // 30 mins lunch deducted
    mileage: mine.mileage === true,          // may claim mileage (fuel)
    radius: mine.radius === true,            // first/last N miles of a day unpaid
    radiusMiles: Number(mine.radiusMiles ?? cfg.defaults.radiusMiles) || 10,
    commuteMins: Number(mine.commuteMins ?? cfg.defaults.commuteMins) || 30,
    lunchMins: Number(mine.lunchMins ?? cfg.defaults.lunchMins) || 30,
    lunchThresholdH: Number(mine.lunchThresholdH ?? cfg.defaults.lunchThresholdH) || 6,
    pencePerMile: Number(mine.pencePerMile ?? profile.pencePerMile ?? cfg.defaults.pencePerMile) || 45,
    rateType: mine.rateType === "day" ? "day" : "hour",
    rate: num(mine.rate) ?? (mine.rateType === "day" ? num(profile.dayRate) : num(profile.hourlyRate)) ?? num(profile.hourlyRate),
    // Overtime: a multiplier of the normal HOURLY rate, applied to hours over the
    // daily threshold. Only for hourly staff (day-rate excluded) with a mult set.
    overtimeMult: num(mine.overtimeMult),
    overtimeThresholdH: Number(mine.overtimeThresholdH ?? cfg.defaults.overtimeThresholdH) || 8,
    homePostcode: String(mine.homePostcode || "").toUpperCase(),
    details: Array.isArray(mine.details) ? mine.details : [],   // extra lines under their name on the invoice
    nextNumber: Number(mine.nextNumber) || null,
    // Self-employed, office-entered weeks: make and send my invoice by itself the
    // moment a director approves my hours (the person switches this on themselves).
    autoInvoice: mine.autoInvoice === true,
  };
}

// ── Week data + pay maths ────────────────────────────────────────────────────
function cleanDays(monday, days) {
  const valid = new Set(weekDays(monday));
  const out = {};
  for (const [date, d] of Object.entries(days || {})) {
    if (!valid.has(date) || !d || typeof d !== "object") continue;
    const start = toMin(d.start) != null ? String(d.start) : "";
    const finish = toMin(d.finish) != null ? String(d.finish) : "";
    const jobs = String(d.jobs || "").slice(0, 400);
    const note = String(d.note || "").slice(0, 400);
    const mileage = (Array.isArray(d.mileage) ? d.mileage : []).slice(0, 8).map(m => ({
      site: String((m && m.site) || "").slice(0, 120),
      postcode: String((m && m.postcode) || "").toUpperCase().slice(0, 10),
      miles: Math.max(0, Math.min(1000, round1(parseFloat(m && m.miles) || 0))),
    })).filter(m => m.miles > 0 || m.site || m.postcode);
    // Per-job hours the engineer entered (drives job costing). { jobId: hours }.
    const jobHours = {};
    if (d.jobHours && typeof d.jobHours === "object") {
      for (const [jid, hrs] of Object.entries(d.jobHours)) {
        const h = Math.max(0, Math.min(24, round1(parseFloat(hrs) || 0)));
        if (h > 0 && jid) jobHours[String(jid).slice(0, 80)] = h;
      }
    }
    const hasHours = Object.keys(jobHours).length > 0;
    // Admin-entered paid hours for a leave / bank-holiday / shutdown day (so every
    // day carries a value). null when not set (blocks approval on those days).
    let leaveHours = null;
    if (d.leaveHours !== undefined && d.leaveHours !== null && d.leaveHours !== "") {
      const lh = parseFloat(d.leaveHours);
      if (isFinite(lh) && lh >= 0) leaveHours = Math.min(24, round1(lh));
    }
    const hasLeave = leaveHours !== null;
    // Per-day confirmation stamp (set by the day-end sheet at clock-off). Kept as
    // { at, by } — a soft lock the engineer can reopen until the week is approved.
    let confirmed = null;
    if (d.confirmed && typeof d.confirmed === "object" && d.confirmed.at)
      confirmed = { at: String(d.confirmed.at).slice(0, 40), by: String(d.confirmed.by || "").slice(0, 80) };
    // Disputes the engineer raises (27 Oct 2026): "No lunch today" stops the lunch
    // deduction; a reason for changing the times from the ones their day recorded.
    // Both show to the office, who can undo the No lunch.
    const noLunch = d.noLunch === true;
    const noLunchReason = noLunch ? String(d.noLunchReason || "").slice(0, 200) : "";
    const timeReason = String(d.timeReason || "").slice(0, 200);
    const disp = { ...(noLunch ? { noLunch, noLunchReason } : {}), ...(timeReason ? { timeReason } : {}) };
    if (start || finish || jobs || note || mileage.length || hasHours || hasLeave || confirmed || noLunch)
      out[date] = { start, finish, jobs, note, mileage, ...(hasHours ? { jobHours } : {}), ...(hasLeave ? { leaveHours } : {}), ...(confirmed ? { confirmed } : {}), ...disp };
  }
  return out;
}
// Claimed miles for a day: the raw total minus the first/last radius legs
// (2 × radiusMiles) when that user has the radius deduction ticked.
function claimedMiles(miles, eff) {
  if (!eff.radius || !(miles > 0)) return miles;
  return Math.max(0, round1(miles - 2 * eff.radiusMiles));
}
export function dayCalc(d, eff) {
  const miles = dayMiles(d);
  const base = { miles, milesClaimed: claimedMiles(miles, eff) };
  const s = toMin(d.start), e0 = toMin(d.finish);
  if (s == null || e0 == null) return { span: 0, paid: 0, commute: 0, lunch: 0, worked: false, ...base };
  const e = e0 <= s ? e0 + 1440 : e0;   // finishing "past midnight" rolls to the next day
  const span = e - s;
  // Each end: the drive (home → first site, last site → home) up to commuteMins,
  // unpaid. A short drive only costs its own minutes. Unknown drive (no sites
  // found) = the full commuteMins, as before (27 Oct 2026, Jamie's rule).
  const cm = eff.commuteMins, cap = x => (x == null || !isFinite(x)) ? cm : Math.min(cm, Math.max(0, Math.round(x)));
  const cl = d._commute || {};
  const commute = eff.commute ? cap(cl.am) + cap(cl.pm) : 0;
  const lunch = (eff.lunch && !d.noLunch && span >= eff.lunchThresholdH * 60) ? eff.lunchMins : 0;
  return { span, paid: Math.max(0, span - commute - lunch), commute, lunch, worked: true, noLunch: !!(eff.lunch && d.noLunch), ...base };
}
// Per-day {am, pm} drive minutes behind the travel deduction (for the engineer page).
function commuteMap(days) { const m = {}; for (const [k, d] of Object.entries(days || {})) if (d && d._commute) m[k] = d._commute; return m; }
function dayMiles(d) { return round1((Array.isArray(d.mileage) ? d.mileage : []).reduce((a, m) => a + (parseFloat(m.miles) || 0), 0)); }
function weekTotals(days, eff) {
  const r2 = n => Math.round(n * 100) / 100;
  // Overtime: hours over the DAILY threshold, paid at rate × multiplier. Only for
  // hourly staff with a multiplier set (day-rate is excluded).
  const otOn = eff.rateType !== "day" && eff.overtimeMult > 0;
  const thrMin = (eff.overtimeThresholdH || 8) * 60;
  let paidMins = 0, otMins = 0, leaveMins = 0, miles = 0, milesClaimed = 0, daysWorked = 0;
  for (const d of Object.values(days || {})) {
    const c = dayCalc(d, eff);
    paidMins += c.paid; miles += c.miles; milesClaimed += c.milesClaimed;
    if (c.worked) daysWorked++;
    if (otOn && c.paid > thrMin) otMins += c.paid - thrMin;
    if (d && d.leaveHours != null) leaveMins += (parseFloat(d.leaveHours) || 0) * 60;   // admin-entered paid leave
  }
  const hours = r2(paidMins / 60);
  const otHours = r2(otMins / 60);
  const leaveHours = r2(leaveMins / 60);
  const normalHours = r2((paidMins - otMins) / 60);
  const otRate = otOn && eff.rate ? r2(eff.rate * eff.overtimeMult) : null;
  let labour = null, otPay = 0, normalPay = 0, leavePay = 0;
  if (eff.rate) {
    // Paid leave hours are costed at the normal hourly rate (the office enters 0
    // for anyone who isn't paid for that day, e.g. self-employed holiday).
    leavePay = eff.rateType === "day" ? 0 : leaveHours * eff.rate;
    if (eff.rateType === "day") { labour = r2(daysWorked * eff.rate); }
    else {
      normalPay = normalHours * eff.rate;
      otPay = otHours * (otRate || eff.rate);
      labour = r2(normalPay + otPay + leavePay);
    }
  }
  const mileagePay = Math.round(milesClaimed * eff.pencePerMile) / 100;
  return { paidMins, hours, normalHours, otHours, otRate, otPay: r2(otPay), normalPay: r2(normalPay),
    leaveHours, leavePay: r2(leavePay),
    miles: round1(miles), milesClaimed: round1(milesClaimed),
    milesDeducted: round1(miles - milesClaimed), daysWorked, labour, mileagePay,
    total: labour != null ? r2(labour + mileagePay) : null };
}
// What the engineer's OWN page is sent. Pay rates and pay figures never go to it:
// not the hourly or day rate, not pence a mile, not the overtime multiplier, and
// not hours turned into pounds. (The office and directors read money from the
// admin routes; a self-employed person's invoice carries its own total.)
function hoursOnly(t) {
  if (!t) return t;
  return { paidMins: t.paidMins, hours: t.hours, normalHours: t.normalHours, otHours: t.otHours, leaveHours: t.leaveHours,
    miles: t.miles, milesClaimed: t.milesClaimed, milesDeducted: t.milesDeducted, daysWorked: t.daysWorked };
}
function ownSettings(eff) {
  const { rate, pencePerMile, overtimeMult, ...rest } = eff;
  return { ...rest, hasRate: !!rate, overtime: eff.rateType !== "day" && overtimeMult > 0 };
}
// Which days in a week REQUIRE an admin paid-hours entry before approval: an
// approved Holiday/Other or a Bank Holiday / Company Shutdown, UNLESS the person
// actually worked that day (then it's logged by worked hours). Unpaid leave is
// auto-0 and never blocks. Returns [{date,label}] still missing a leaveHours value.
async function missingLeaveHours(env, tid, username, monday, days) {
  const from = monday, to = weekDays(monday)[6];
  const leave = (await approvedLeaveInRange(env, tid, from, to, username))[username] || {};
  const bank = await bankHolidaysInRange(env, tid, from, to);
  const out = [];
  for (const date of weekDays(monday)) {
    const d = days[date] || {};
    const worked = toMin(d.start) != null && toMin(d.finish) != null;
    if (worked) continue;                       // a worked day is already logged
    if (d.leaveHours != null) continue;         // already entered
    const lv = leave[date];
    const bh = bank[date];
    let label = "";
    if (lv && lv.type !== "Unpaid") label = lv.type === "Other" ? "Leave" : "Holiday";
    else if (bh) label = bh.kind === "shutdown" ? "Company Shutdown" : "Bank Holiday";
    if (label) out.push({ date, label });
  }
  return out;
}
async function loadWeek(env, tid, username, monday) {
  const row = await env.DB.prepare("SELECT data, at, approved_at, approved_by, admin_note FROM eng_timesheets WHERE tenant_id=? AND week=? AND username=?")
    .bind(tid, monday, username).first();
  let days = {}; try { days = row && row.data ? (JSON.parse(row.data).days || {}) : {}; } catch {}
  return { days, savedAt: row ? row.at : null,
    approval: (row && row.approved_at) ? { at: row.approved_at, by: row.approved_by || "", note: row.admin_note || "" } : null };
}
async function invoiceFor(env, tid, username, monday) {
  return env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND username=? AND week=?").bind(tid, username, monday).first();
}
async function nextInvoiceNumber(env, tid, username, eff) {
  const row = await env.DB.prepare("SELECT MAX(number) AS m FROM eng_invoices WHERE tenant_id=? AND username=?").bind(tid, username).first();
  const max = row && row.m != null ? Number(row.m) : 0;
  return Math.max(max + 1, eff.nextNumber || 1);
}
async function isTsAdmin(env, tid, sess) {
  if (!sess) return false;
  const p = await permissionsFor(env, tid, sess.user.username);
  return p.FullAccess === "Yes" || p.TimesheetAdmin === "Yes";
}

// ── PO-system sites (optional PO_DB binding → D1 database "mostlane-po") ─────
// The PO worker keeps its OWN sites (portal→PO sync is add-only, so sites
// added directly in the PO system never reach the portal's sites table).
// When a PO_DB binding exists on mostlane-api we read them straight from that
// database. Its schema isn't in this repo, so we DISCOVER the table at
// runtime: list tables, inspect columns, pick the best site-shaped one
// (needs a name column plus a postcode or job-number column; table names
// containing site/store/branch score higher). The discovery is cached for the
// isolate's lifetime and everything fails soft — no binding, no match, or a
// query error just means suggestions fall back to portal sites only.
// Three storage shapes are recognised, because the PO worker grew out of KV:
//   cols — a proper table with name/postcode/job columns
//   rows — a table whose rows each hold one site as a JSON object (data/value col)
//   blob — a key/value table where ONE value is a JSON ARRAY of site objects
let PO_MAP;      // undefined = not probed yet, null = nothing usable found
let PO_MAP_AT = 0;   // a FAILED probe is retried after 2 min, success is kept
let PO_TABLES;   // [{ name, cols:[…] }] — kept for the /ts/po-status diagnostic
let PO_BLOB;     // { at, list } — parsed blob cache (blob mode only)
function poShape(o) {
  if (!o || typeof o !== "object") return null;
  const name = o.siteName ?? o.site_name ?? o.SiteName ?? o.name ?? o.site ?? o.store ?? o.branch ?? "";
  const pc = o.postcode ?? o.postCode ?? o.post_code ?? o.Postcode ?? "";
  const job = o.jobNumber ?? o.job_number ?? o.JobNumber ?? o.jobNo ?? o.job ?? o.siteNumber ?? o.site_number ?? null;
  if (!name) return null;
  return { name: String(name), pc: String(pc || ""), job: job != null && job !== "" ? String(job) : null };
}
function poSiteish(o) { const s = poShape(o); return !!(s && (s.pc || s.job)); }
// Each request runs its own probe until one has cached a result. The in-flight
// promise is NOT shared between requests: a Workers promise dies with the request
// that created it, and anyone else awaiting it then fails (see lib/once.js).
async function poDiscover(env) {
  if (!env.PO_DB) return null;
  if (PO_MAP !== undefined && (PO_MAP !== null || Date.now() - PO_MAP_AT < 2 * 60 * 1000)) return PO_MAP;
  await probePoDb(env);
  return PO_MAP;
}
async function probePoDb(env) {
  PO_MAP_AT = Date.now();
  const tables = [];
  let map = null;
  try {
    const { results } = await env.PO_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all();
    let best = null;
    // Workers cap the number of queries per request, and probing EVERY table
    // (PRAGMA + row sample each) blew that cap on the real PO database — the
    // sweep died half-way and cached the failure. So: probe likely-named
    // tables first, under a hard query budget.
    const prio = n => /site|store|branch/i.test(n) ? 3 : /po|purchase|order|job/i.test(n) ? 2 : /kv|data|config|record/i.test(n) ? 1 : 0;
    const ordered = (results || []).map(t => String(t.name)).sort((a, b) => prio(b) - prio(a));
    let budget = 18;
    for (const tbl of ordered) {
      if (budget <= 0) break;
      const safe = tbl.replace(/"/g, "");
      let cols = [];
      budget--;
      try { cols = (await env.PO_DB.prepare(`PRAGMA table_info("${safe}")`).all()).results || []; } catch { continue; }
      const names = cols.map(c => String(c.name));
      tables.push({ name: tbl, cols: names });
      const lower = names.map(n => n.toLowerCase());
      const pick = (...cands) => {
        for (const c of cands) { const i = lower.indexOf(c); if (i >= 0) return names[i]; }
        for (const c of cands) { const i = lower.findIndex(n => n.includes(c)); if (i >= 0) return names[i]; }
        return null;
      };
      // Shape 1: real columns
      const nameCol = pick("site_name", "sitename", "site", "store", "branch", "name");
      const pcCol = pick("postcode", "post_code", "postal_code", "zip");
      const jobCol = pick("job_number", "jobnumber", "job_no", "jobno", "job");
      if (nameCol && (pcCol || jobCol)) {
        const score = 10 + (pcCol ? 2 : 0) + (jobCol ? 1 : 0) + (/site|store|branch/i.test(tbl) ? 3 : 0);
        if (!best || score > best.score) best = { mode: "cols", table: tbl, nameCol, pcCol, jobCol, score };
        continue;
      }
      // Shapes 2/3: JSON stored in a text column — sample some rows and look inside
      const jsonCol = pick("value", "data", "json", "body", "payload", "v");
      if (!jsonCol) continue;
      const keyCol = pick("key", "k", "id", "name");
      if (budget <= 0) break;
      budget--;
      let rows = [];
      try {
        rows = (await env.PO_DB.prepare(
          `SELECT ${keyCol ? `"${keyCol}" AS k, ` : ""}"${jsonCol}" AS v FROM "${safe}" LIMIT 40`).all()).results || [];
      } catch { continue; }
      let rowish = 0;
      for (const r of rows) {
        let v = null; try { v = JSON.parse(r.v); } catch { continue; }
        if (Array.isArray(v) && v.length && v.slice(0, 5).every(poSiteish)) {
          const bk = r.k != null ? String(r.k) : "";
          const score = 8 + (/site|store|branch/i.test(bk) ? 3 : 0) + Math.min(3, Math.floor(v.length / 50));
          if (!best || score > best.score) best = { mode: "blob", table: tbl, jsonCol, keyCol, blobKey: bk, score };
        } else if (poSiteish(v)) rowish++;
      }
      if (rowish >= Math.max(2, Math.floor(rows.length * 0.3))) {
        const score = 7 + (/site|store|branch/i.test(tbl) ? 3 : 0);
        if (!best || score > best.score) best = { mode: "rows", table: tbl, jsonCol, score };
      }
    }
    map = best;
  } catch { map = null; }
  // Commit everything in one go so no request ever sees a half-filled state.
  PO_TABLES = tables;
  PO_MAP = map;
  PO_ORD = deriveOrderMap();
}
async function poBlobList(env, m) {
  if (PO_BLOB && Date.now() - PO_BLOB.at < 5 * 60 * 1000) return PO_BLOB.list;
  let list = [];
  try {
    const safe = m.table.replace(/"/g, "");
    const row = m.keyCol
      ? await env.PO_DB.prepare(`SELECT "${m.jsonCol}" AS v FROM "${safe}" WHERE "${m.keyCol}"=?`).bind(m.blobKey).first()
      : await env.PO_DB.prepare(`SELECT "${m.jsonCol}" AS v FROM "${safe}" LIMIT 1`).first();
    const v = row ? JSON.parse(row.v) : null;
    if (Array.isArray(v)) list = v.map(poShape).filter(Boolean);
  } catch {}
  PO_BLOB = { at: Date.now(), list };
  return list;
}
// term is the RAW search text ("" = everything); returns [{ name, pc, job }].
async function poSiteRows(env, term, limit) {
  const m = await poDiscover(env);
  if (!m) return [];
  const cap = Math.max(1, Math.min(30, limit));
  const like = "%" + String(term || "").replace(/[%_]/g, "") + "%";
  const T = String(term || "").toLowerCase();
  const matches = s => !T || s.name.toLowerCase().includes(T) || s.pc.toLowerCase().includes(T) || (s.job || "").toLowerCase().includes(T);
  try {
    const safe = m.table.replace(/"/g, "");
    if (m.mode === "cols") {
      const cols = [`"${m.nameCol}" AS name`];
      if (m.pcCol) cols.push(`"${m.pcCol}" AS pc`);
      if (m.jobCol) cols.push(`CAST("${m.jobCol}" AS TEXT) AS job`);
      const where = [`"${m.nameCol}" LIKE ?1`];
      if (m.pcCol) where.push(`"${m.pcCol}" LIKE ?1`);
      if (m.jobCol) where.push(`CAST("${m.jobCol}" AS TEXT) LIKE ?1`);
      const { results } = await env.PO_DB.prepare(
        `SELECT ${cols.join(", ")} FROM "${safe}" WHERE ${where.join(" OR ")} LIMIT ${cap}`).bind(like).all();
      return (results || []).map(r => ({ name: String(r.name || ""), pc: String(r.pc || ""), job: r.job != null ? String(r.job) : null }))
        .filter(s => s.name);
    }
    if (m.mode === "rows") {
      // The LIKE runs over the raw JSON — cheap pre-filter, exact match in JS.
      const { results } = await env.PO_DB.prepare(
        `SELECT "${m.jsonCol}" AS v FROM "${safe}" WHERE "${m.jsonCol}" LIKE ?1 LIMIT 200`).bind(like).all();
      const out = [];
      for (const r of results || []) {
        let v = null; try { v = JSON.parse(r.v); } catch { continue; }
        const s = poShape(v);
        if (s && matches(s)) { out.push(s); if (out.length >= cap) break; }
      }
      return out;
    }
    if (m.mode === "blob") {
      const list = await poBlobList(env, m);
      return list.filter(matches).slice(0, cap);
    }
  } catch {}
  return [];
}

// ── Site names written on the purchase orders themselves ─────────────────────
// The PO database's sites table doesn't hold every place — plenty of sites
// exist only as text typed on a PO (e.g. "Lakeside Surgery, Verwood"). So we
// also discover the PO/orders table (name matching po/purchase/order, or any
// remaining table with a site-ish column; columnar or JSON rows) and harvest
// DISTINCT site names from the most recent rows, cached 5 min per isolate.
let PO_ORD;        // set atomically by the same probe as PO_MAP
let PO_ORD_CACHE;  // { at, list } — harvested site names
// Derived from the table list with NO extra queries — runs inside the probe
// so both discoveries land together (a race here once poisoned an isolate:
// one request read the half-filled table list and cached "nothing" forever).
function deriveOrderMap() {
  const sitesTable = PO_MAP ? PO_MAP.table : null;
  let best = null;
  for (const t of PO_TABLES || []) {
    if (t.name === sitesTable) continue;
    const lower = (t.cols || []).map(n => n.toLowerCase());
    const pick = (...cands) => {
      for (const c of cands) { const i = lower.indexOf(c); if (i >= 0) return t.cols[i]; }
      for (const c of cands) { const i = lower.findIndex(n => n.includes(c)); if (i >= 0) return t.cols[i]; }
      return null;
    };
    const isPo = /po|purchase|order/i.test(t.name);
    const siteCol = pick("site_name", "sitename", "site", "location");
    const jsonCol = pick("data", "value", "json", "body", "payload");
    if (siteCol) {
      const score = 5 + (isPo ? 5 : 0);
      if (!best || score > best.score) best = { mode: "col", table: t.name, siteCol, score };
    } else if (jsonCol && isPo) {
      const score = 6;
      if (!best || score > best.score) best = { mode: "json", table: t.name, jsonCol, score };
    }
  }
  return best;
}
async function poOrderDiscover(env) {
  await poDiscover(env);   // single-flight; fills PO_ORD too
  return PO_ORD || null;
}
export async function poOrderSiteNames(env) {
  const m = await poOrderDiscover(env);
  if (!m) return [];
  if (PO_ORD_CACHE && Date.now() - PO_ORD_CACHE.at < 5 * 60 * 1000) return PO_ORD_CACHE.list;
  const names = new Map();   // lower-cased -> display text
  try {
    const safe = m.table.replace(/"/g, "");
    const add = v => { const s = String(v || "").trim(); if (s.length > 2 && !names.has(s.toLowerCase())) names.set(s.toLowerCase(), s); };
    if (m.mode === "col") {
      const { results } = await env.PO_DB.prepare(
        `SELECT DISTINCT "${m.siteCol}" AS s FROM "${safe}" ORDER BY rowid DESC LIMIT 500`).all();
      for (const r of results || []) add(r.s);
    } else {
      const { results } = await env.PO_DB.prepare(
        `SELECT "${m.jsonCol}" AS v FROM "${safe}" ORDER BY rowid DESC LIMIT 500`).all();
      for (const r of results || []) {
        let o = null; try { o = JSON.parse(r.v); } catch { continue; }
        if (o && typeof o === "object") add(o.site ?? o.siteName ?? o.site_name ?? o.Site ?? o.location ?? "");
      }
    }
  } catch {}
  PO_ORD_CACHE = { at: Date.now(), list: [...names.values()] };
  return PO_ORD_CACHE.list;
}

// ── Mileage estimate (postcodes.io + haversine × road factor) ────────────────
async function lookupPostcode(pc) {
  const r = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(normPc(pc)), {
    headers: { "Accept": "application/json" },
    cf: { cacheTtl: 30 * 86400, cacheEverything: true } });   // postcodes don't move — cache at the edge
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  const res = j && j.result;
  return res && res.latitude != null ? { lat: res.latitude, lng: res.longitude, pc: res.postcode } : null;
}
function haversineMiles(a, b) {
  const rad = x => x * Math.PI / 180, R = 3958.8;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const ROAD_FACTOR = 1.25;

// Google-driven drive TIME (minutes) between two postcodes via Distance Matrix,
// WITH LIVE TRAFFIC (departure_time=now → duration_in_traffic). We call this at
// the moment a job is completed — i.e. when the engineer would set off home — so
// the traffic reading is real. NOT edge-cached (traffic is live). Falls back to
// the free-flow duration, then null (caller decides the last-resort estimate).
// Memo for the AUTO-FILL path (opts.cached): the admin overview re-derives the
// drive home for days already GONE, for every engineer, twice (jobTimeAuto is
// called directly and again inside applyAutoMileage) — a live-traffic reading is
// meaningless there and each call is a slow external round trip. Kept per
// isolate, 12h TTL, bounded. The at-completion caller (trackJobTime) never
// passes cached, so its reading stays live.
const DRIVE_MEMO = new Map();
const DRIVE_MEMO_TTL = 12 * 3600 * 1000;
async function driveMinutesGoogle(env, fromPc, toPc, opts = {}) {
  const key = env && env.GOOGLE_MAPS_KEY; if (!key) return null;
  const f = normPc(fromPc), t = normPc(toPc); if (!f || !t) return null;
  const mk = f + "|" + t;
  if (opts.cached) { const hit = DRIVE_MEMO.get(mk); if (hit && Date.now() - hit.at < DRIVE_MEMO_TTL) return hit.mins; }
  const mins = await driveMinutesGoogleLive(key, f, t);
  if (opts.cached && mins != null) { if (DRIVE_MEMO.size > 500) DRIVE_MEMO.clear(); DRIVE_MEMO.set(mk, { mins, at: Date.now() }); }
  return mins;
}
// A press within this distance of home counts as "at home" (GPS + postcode-centre slack).
const AT_HOME_MILES = 1;
function parseGps(g) {
  if (!g) return null;
  if (typeof g === "object") { const lat = Number(g.lat), lng = Number(g.lng ?? g.lon); return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null; }
  const m = String(g).match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng)) ? { lat, lng } : null;
}
// Drive minutes from a point (an End press) to home — Google, memoised by ~100 m.
async function driveMinutesCoords(env, a, b) {
  const key = env && env.GOOGLE_MAPS_KEY; if (!key || !a || !b) return null;
  const mk = "c:" + a.lat.toFixed(3) + "," + a.lng.toFixed(3) + "|" + b.lat.toFixed(3) + "," + b.lng.toFixed(3);
  const hit = DRIVE_MEMO.get(mk); if (hit && Date.now() - hit.at < DRIVE_MEMO_TTL) return hit.mins;
  try {
    const u = "https://maps.googleapis.com/maps/api/distancematrix/json?mode=driving&origins=" + a.lat + "," + a.lng + "&destinations=" + b.lat + "," + b.lng + "&key=" + encodeURIComponent(key);
    const j = await (await fetch(u)).json().catch(() => null);
    const el = j && j.rows && j.rows[0] && j.rows[0].elements && j.rows[0].elements[0];
    if (el && el.status === "OK" && el.duration && el.duration.value != null) {
      const mins = Math.round(el.duration.value / 60);
      if (DRIVE_MEMO.size > 500) DRIVE_MEMO.clear(); DRIVE_MEMO.set(mk, { mins, at: Date.now() });
      return mins;
    }
  } catch {}
  return null;
}
async function driveMinutesGoogleLive(key, f, t) {
  try {
    const [a, b] = await Promise.all([lookupPostcode(f), lookupPostcode(t)]);
    if (!a || !b) return null;
    const u = "https://maps.googleapis.com/maps/api/distancematrix/json?mode=driving"
      + "&departure_time=now&traffic_model=best_guess"
      + "&origins=" + a.lat + "," + a.lng + "&destinations=" + b.lat + "," + b.lng
      + "&key=" + encodeURIComponent(key);
    const r = await fetch(u);   // no cf cache — a live-traffic reading must be fresh
    const j = await r.json().catch(() => null);
    const el = j && j.rows && j.rows[0] && j.rows[0].elements && j.rows[0].elements[0];
    if (el && el.status === "OK") {
      const secs = (el.duration_in_traffic && el.duration_in_traffic.value != null)
        ? el.duration_in_traffic.value
        : (el.duration && el.duration.value != null ? el.duration.value : null);
      if (secs != null) return Math.round(secs / 60);
    }
  } catch {}
  return null;
}
// The home postcode on their portal profile (Users Admin) — where they actually live.
async function profileHomePostcode(env, tid, username) {
  try { const u = await env.DB.prepare("SELECT profile FROM users WHERE username=?").bind(username).first(); const pr = u && u.profile ? JSON.parse(u.profile) : {}; return String(pr.homePostcode || ""); } catch { return ""; }
}
// The engineer's home postcode for the drive-home estimate: their profile (where
// they live) first, else the timesheet-settings postcode (27 Oct 2026 — that
// setting is the office for most people, which made the "drive home" a drive to
// the office).
async function homePostcodeFor(env, tid, username) {
  const prof = await profileHomePostcode(env, tid, username);
  if (prof) return prof;
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(CFG_KEY(tid)).first();
    if (row && row.value) { const v = JSON.parse(row.value); const mine = (v.byUser && v.byUser[username]) || {}; if (mine.homePostcode) return String(mine.homePostcode); }
  } catch {}
  try {
    const u = await env.DB.prepare("SELECT profile FROM users WHERE tenant_id=? AND username=?").bind(tid, username).first();
    if (u && u.profile) { const p = JSON.parse(u.profile); if (p.homePostcode) return String(p.homePostcode); }
  } catch {}
  return "";
}

// ── Door-to-door mileage (fuel-paid self-employed) ───────────────────────────
// Exact road miles per consecutive leg via Google Distance Matrix. points is an
// ordered [{lat,lng}]; returns [{miles,src}] for each leg points[i]→points[i+1]
// (the matrix diagonal in ONE request). Falls back to haversine×ROAD_FACTOR per
// leg when there's no GOOGLE_MAPS_KEY or the call fails, so it always returns a
// figure. Edge-cached — postcodes/roads don't move.
async function legMiles(env, points) {
  const legs = [];
  for (let i = 0; i < points.length - 1; i++)
    legs.push({ miles: round1(haversineMiles(points[i], points[i + 1]) * ROAD_FACTOR), src: "est" });
  const key = env && env.GOOGLE_MAPS_KEY;
  if (!key || points.length < 2 || points.length > 12) return legs;
  try {
    const origins = points.slice(0, -1).map(p => p.lat + "," + p.lng).join("|");
    const dests = points.slice(1).map(p => p.lat + "," + p.lng).join("|");
    const u = "https://maps.googleapis.com/maps/api/distancematrix/json?units=imperial&mode=driving"
      + "&origins=" + encodeURIComponent(origins) + "&destinations=" + encodeURIComponent(dests)
      + "&key=" + encodeURIComponent(key);
    const r = await fetch(u, { cf: { cacheTtl: 7 * 86400, cacheEverything: true } });
    const j = await r.json().catch(() => null);
    if (j && j.status === "OK" && Array.isArray(j.rows)) {
      for (let i = 0; i < legs.length; i++) {
        const el = j.rows[i] && j.rows[i].elements && j.rows[i].elements[i];
        if (el && el.status === "OK" && el.distance && el.distance.value != null)
          legs[i] = { miles: round1(el.distance.value / 1609.344), src: "google" };
      }
    }
  } catch {}
  return legs;
}

// Site/postcode/scheduled-time for every job the engineer entered hours against
// on a day (so a hand-added job can still be routed through by location).
async function jobsMetaForDay(env, tid, day) {
  const ids = Object.keys((day && day.jobHours) || {}).slice(0, 50);
  const meta = {};
  if (!ids.length) return meta;
  try {
    const ph = ids.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      `SELECT id, helpdesk_ref, site_code, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...ids).all();
    for (const r of results || []) {
      let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {}
      meta[r.id] = { ref: r.helpdesk_ref || d.helpdeskRef || r.id, site: d.siteName || r.site_code || "",
        pc: normPc(d.postcode || ""), sched: r.scheduled_at || "" };
    }
  } catch {}
  return meta;
}

// Ordered postcodes visited on one day, forming ONE chained route (never a
// round trip per job). Status-tap capture order first (jobTimeAuto = the real
// driving order), then any hand-entered jobHours jobs IN THE ORDER THE ENGINEER
// LISTED THEM on the timesheet (that's the order they drove them — a manually
// added job carries no scheduled time to sort by). Dupes (and consecutive
// same-site) collapsed; entries with no postcode dropped.
function visitedSequenceForDay(autoDay, day, jobsMeta) {
  const seq = [], seen = new Set();
  const push = (site, pc) => {
    pc = normPc(pc); if (!pc) return;
    if (seq.length && seq[seq.length - 1].pc === pc) return;
    if (seen.has(pc)) return;
    seq.push({ site: site || "", pc }); seen.add(pc);
  };
  const byRef = {}; for (const m of Object.values(jobsMeta || {})) if (m.ref) byRef[String(m.ref).toLowerCase()] = m;
  for (const j of (autoDay && autoDay.jobs) || []) {
    let pc = normPc(j.postcode);
    if (!pc) { const m = byRef[String(j.ref || "").toLowerCase()]; if (m) pc = m.pc; }
    push(j.site, pc);
  }
  // jobHours keys keep the engineer's entry order — that IS the route order.
  for (const jid of Object.keys((day && day.jobHours) || {})) {
    const m = jobsMeta && jobsMeta[jid];
    if (m && m.pc) push(m.site, m.pc);
  }
  return seq;
}

// The engineer's SCHEDULED jobs per London day (site + postcode, time-ordered) —
// the door-to-door FALLBACK for a worked day where nothing was status-tapped or
// logged, so an engineer who only enters start/finish still gets their mileage.
async function scheduledSitesForWeek(env, tid, username, monday) {
  const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 7);
  const end = endD.toISOString().slice(0, 10);
  const byDate = {};
  try {
    const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
    const norm = s => String(s || "").toLowerCase().replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
    const map = {};
    const { results: users } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
    for (const u of users || []) { map[normId(u.username)] = u.username; const full = ((u.first_name || "") + " " + (u.last_name || "")).trim(); if (full) map[normId(full)] = u.username; }
    const meN = norm(username);
    const isMe = e => { const r = map[normId(e)]; if (r != null) return r === username; const n = norm(e); return !!n && (n === meN || n.includes(meN) || meN.includes(n)); };
    const lDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso).slice(0, 10); } };
    const { results } = await env.DB.prepare(
      "SELECT id, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<? LIMIT 500"
    ).bind(tid, monday, end).all();
    for (const r of results || []) {
      let d = {}; try { d = JSON.parse(r.data); } catch { continue; }
      const engs = (Array.isArray(d.assignedEngineers) && d.assignedEngineers.length) ? d.assignedEngineers : (d.assignedTo ? [d.assignedTo] : []);
      if (!engs.some(isMe)) continue;
      const date = lDate(r.scheduled_at);
      (byDate[date] = byDate[date] || []).push({ site: d.siteName || "", pc: normPc(d.postcode || ""), sched: r.scheduled_at });
    }
    for (const k of Object.keys(byDate)) byDate[k].sort((a, b) => String(a.sched || "").localeCompare(String(b.sched || "")));
  } catch {}
  return byDate;
}

// ── Timesheet deadline + completeness ────────────────────────────────────────
// London tz offset (minutes ahead of UTC) at a given instant.
function londonOffsetMinutes(ms) {
  try {
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
      .formatToParts(new Date(ms)).reduce((a, x) => (a[x.type] = x.value, a), {});
    const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    return Math.round((asUTC - ms) / 60000);
  } catch { return 0; }
}
// The completion deadline for a Mon-anchored week: the configured day-of-week +
// time in the FOLLOWING week (e.g. midday Wednesday after the week ends).
function tsDeadlineFor(monday, cfg) {
  const dow = Number((cfg.defaults && cfg.defaults.dueDow) ?? 3);           // 0 Sun..6 Sat
  const [hh, mm] = String((cfg.defaults && cfg.defaults.dueTime) || "12:00").split(":").map(n => parseInt(n, 10) || 0);
  const nextMon = new Date(monday + "T00:00:00Z"); nextMon.setUTCDate(nextMon.getUTCDate() + 7);
  const day = new Date(nextMon); day.setUTCDate(day.getUTCDate() + ((dow + 6) % 7));   // Mon=0..Sun=6
  const ds = day.toISOString().slice(0, 10);
  const naive = Date.parse(ds + "T" + String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0") + ":00Z");
  const ms = naive - londonOffsetMinutes(naive) * 60000;
  return { ms, iso: new Date(ms).toISOString(), dow, hh, mm, label: DOW_NAME[dow] + " " + String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0") };
}
// ── Per-user reminder mode + "has last week been done?" ─────────────────────
// Each person's mode (set on timesheets-admin → Settings): "off" | "timesheet"
// (must complete last week's hours) | "invoice" (self-employed — must submit
// last week's invoice). Unset preserves the old behaviour: anyone with the
// EngTimesheet permission is chased for their timesheet, everyone else is off —
// so the office just flips self-employed people to "invoice" / anyone to "off".
const REMINDER_MODES = new Set(["off", "timesheet", "invoice"]);
async function reminderModeFor(env, tid, cfg, username) {
  const mine = (cfg.byUser && cfg.byUser[username]) || {};
  if (REMINDER_MODES.has(mine.reminder)) return mine.reminder;
  // Opt-IN: nobody is reminded/locked until the office sets their mode on
  // timesheets-admin → Settings. (Jamie: "user by user basis that I set".)
  return "off";
}
function weekHasContent(days) {
  for (const d of Object.values(days || {})) {
    if (!d) continue;
    if (toMin(d.start) != null && toMin(d.finish) != null) return true;
    if (d.jobHours && Object.values(d.jobHours).some(h => parseFloat(h) > 0)) return true;
    if (parseFloat(d.hours) > 0) return true;
  }
  return false;
}
// Has this person satisfied LAST week's timesheet obligation? Office-approved or
// already-invoiced weeks count as done; a week with booked jobs still missing
// hours is not; otherwise it's done once they've filled anything in.
async function timesheetDoneFor(env, tid, username, monday, cfg) {
  const { days, approval } = await loadWeek(env, tid, username, monday);
  if (approval) return true;
  if (await invoiceFor(env, tid, username, monday)) return true;
  const gaps = await timesheetGaps(env, tid, username, monday, cfg);
  if (gaps.count > 0) return false;
  return weekHasContent(days);
}
// ── Office-entered weeks (Daily Labour replaces the engineer's own timesheet) ─
// From the Monday set in Daily Labour → People → settings, an engineer's hours
// are ENTERED BY THE OFFICE (Daily Labour) and approved by a director. Their own
// timesheet is view-only for those weeks: nothing here saves, the day-end sheet
// doesn't ask, and a self-employed invoice is made from the APPROVED hours.
// (Read straight from Daily Labour's config row — no import of labour.js, which
// already imports this module.)
async function officeEntryFrom(env, tid) {
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(`labour:cfg:${tid}`).first();
    const d = row && row.value ? (JSON.parse(row.value) || {}).officeEntryFrom : "";
    return isDateStr(d) ? mondayOf(d) : "";
  } catch { return ""; }
}
const OFFICE_ENTERED_MSG = "Your hours for this week are entered by the office — there is nothing to fill in. Use Query on a day if something looks wrong.";
// …and the office no longer edits or approves an engineer timesheet for those weeks: one sign-off, in Daily Labour.
const OFFICE_ADMIN_MSG = "From this week engineers' hours are entered and approved in Daily Labour — open Daily Labour → Weekly payroll.";
// Has a director approved that week in Daily Labour — and is this person on it?
async function approvedLabourWeek(env, tid, monday, username) {
  try {
    const wk = await env.DB.prepare("SELECT status, data, approved_at FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, monday).first();
    if (!wk || !wk.status || wk.status === "open") return null;
    let row = null;
    try { row = ((JSON.parse(wk.data || "{}") || {}).sheet || []).find(p => String(p.username || "").toLowerCase() === String(username).toLowerCase()) || null; } catch {}
    return { status: wk.status, approvedAt: wk.approved_at, onSheet: !!(row && (row.worked || row.leaveHours)) };
  } catch { return null; }   // no Daily Labour tables yet = nothing approved
}
// The caller's reminder state for a week — the ONE source for /ts/outstanding,
// the push sweep and the blocking gate. `from` = officeEntryFrom, when the
// caller already has it (the sweep asks once for everyone).
async function reminderStateFor(env, tid, cfg, username, monday, from) {
  const mode = await reminderModeFor(env, tid, cfg, username);
  const dl = tsDeadlineFor(monday, cfg);
  const base = { mode, week: monday, dueAt: dl.iso, dueLabel: dl.label, overdue: Date.now() > dl.ms };
  if (from === undefined) from = await officeEntryFrom(env, tid);
  if (from && monday >= from) {
    // The office enters the hours — there is nothing for the engineer to
    // complete. A self-employed person owes their invoice only once a director
    // has approved the week, and has a clear day from the approval to send it.
    const none = { ...base, due: false, overdue: false, officeEntered: true };
    if (mode !== "invoice" || !remindersEnabled(cfg)) return none;
    if (await invoiceFor(env, tid, username, monday)) return none;
    const ap = await approvedLabourWeek(env, tid, monday, username);
    if (!ap || !ap.onSheet) return none;
    const dueMs = Math.max(dl.ms, (Date.parse(ap.approvedAt) || Date.now()) + 24 * 3600e3);
    return { ...base, dueAt: new Date(dueMs).toISOString(), due: true, overdue: Date.now() > dueMs, officeEntered: true };
  }
  if (mode === "off" || !remindersEnabled(cfg)) return { ...base, due: false };
  const done = mode === "invoice"
    ? !!(await invoiceFor(env, tid, username, monday))
    : await timesheetDoneFor(env, tid, username, monday, cfg);
  return { ...base, due: !done };
}
// base64 a byte array in chunks (avoids a stack blow-up on a big PDF).
function bytesToB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const escHtml = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Which London day-of-week (0 Sun..6 Sat) + hour it is now.
function londonDowHour(now = new Date()) {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dow = names.indexOf(now.toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "short" }));
  const hour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).replace(/\D/g, "")) || 0;
  const date = now.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  return { dow, hour, date };
}

// Jobs the engineer was scheduled on, per London day: { date: [{jobId, ref, site}] }.
async function assignedJobsByDay(env, tid, username, monday) {
  const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 7);
  const end = endD.toISOString().slice(0, 10);
  const byDay = {};
  try {
    const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
    const norm = s => String(s || "").toLowerCase().replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
    const map = {};
    const { results: users } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
    for (const u of users || []) { map[normId(u.username)] = u.username; const full = ((u.first_name || "") + " " + (u.last_name || "")).trim(); if (full) map[normId(full)] = u.username; }
    const meN = norm(username);
    const isMe = e => { const r = map[normId(e)]; if (r != null) return r === username; const n = norm(e); return !!n && (n === meN || n.includes(meN) || meN.includes(n)); };
    const lDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso).slice(0, 10); } };
    const { results } = await env.DB.prepare(
      "SELECT id, helpdesk_ref, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<? LIMIT 500"
    ).bind(tid, monday, end).all();
    for (const r of results || []) {
      let d = {}; try { d = JSON.parse(r.data); } catch { continue; }
      const engs = (Array.isArray(d.assignedEngineers) && d.assignedEngineers.length) ? d.assignedEngineers : (d.assignedTo ? [d.assignedTo] : []);
      if (!engs.some(isMe)) continue;
      const date = lDate(r.scheduled_at);
      (byDay[date] = byDay[date] || []).push({ jobId: r.id, ref: r.helpdesk_ref || d.siteName || r.id, site: d.siteName || "" });
    }
  } catch {}
  return byDay;
}
// Which booked jobs still have NO hours entered for a week + the deadline state.
async function timesheetGaps(env, tid, username, monday, cfg) {
  const byDay = await assignedJobsByDay(env, tid, username, monday);
  const { days } = await loadWeek(env, tid, username, monday);
  const missing = [];
  for (const [date, jobs] of Object.entries(byDay)) {
    const jh = (days[date] && days[date].jobHours) || {};
    const seen = new Set();
    for (const j of jobs) {
      if (seen.has(j.jobId)) continue; seen.add(j.jobId);
      if (!(parseFloat(jh[j.jobId]) > 0)) missing.push({ date, ref: j.ref, jobId: j.jobId });
    }
  }
  const dl = tsDeadlineFor(monday, cfg);
  return { week: monday, missing, count: missing.length, dueAt: dl.iso, dueLabel: dl.label, overdue: Date.now() > dl.ms };
}
// Cron: push engineers with unfinished hours for last week, once, in the ~3h
// before the deadline (deduped per week in app_config ts:reminded:<tid>).
export async function sweepTimesheetReminders(env, tid = 1) {
  try {
    const cfg = await getCfg(env, tid);
    if (!remindersEnabled(cfg)) return;   // reminders switched off in Settings
    // Daily nudge at ~08:00 London, from the Monday last week ends through the
    // deadline day, to anyone whose last-week obligation (timesheet OR invoice)
    // is still outstanding. Deduped per (week, London date). The hard gate
    // carries it once the deadline has passed.
    const L = londonDowHour();
    if (L.hour !== 8) return;
    const curMon = mondayOf(L.date);
    const pm = new Date(curMon + "T12:00:00Z"); pm.setUTCDate(pm.getUTCDate() - 7);
    const prevMon = pm.toISOString().slice(0, 10);
    const dl = tsDeadlineFor(prevMon, cfg);
    const entryFrom = await officeEntryFrom(env, tid);
    // An office-entered week can only be invoiced once a director has approved it,
    // which may be after the deadline — so that week is chased all week.
    const officeWk = !!entryFrom && prevMon >= entryFrom;
    if (!officeWk && Date.now() > dl.ms + 24 * 3600e3) return;   // stop a day past the deadline
    const key = "ts:reminded:" + tid;
    let sent = [];
    try { const row = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(key).first(); if (row && row.value) sent = JSON.parse(row.value) || []; } catch {}
    const slot = prevMon + ":" + L.date;
    if (sent.includes(slot)) return;
    const { results: users } = await env.DB.prepare("SELECT username FROM users WHERE tenant_id=? AND status='Active'").bind(tid).all();
    for (const u of users || []) {
      const st = await reminderStateFor(env, tid, cfg, u.username, prevMon, entryFrom);
      if (st.mode === "off" || !st.due) continue;
      const inv = st.mode === "invoice";
      await sendToUser(env, tid, u.username, {
        title: inv ? "Invoice due" : "Timesheet due",
        body: inv
          ? (st.officeEntered ? "Last week's hours are approved — check them and send your invoice from your timesheet."
            : "Last week's invoice hasn't been sent in — submit it on your timesheet by " + dl.label + ".")
          : "Last week's timesheet still needs completing — enter your hours by " + dl.label + ".",
        url: "/engineer-timesheet.html?week=" + prevMon, tag: "ts-due:" + prevMon
      });
    }
    sent.push(slot); sent = sent.slice(-30);
    await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, key, JSON.stringify(sent)).run();
  } catch {}
}

// Send an invoice forward email: Microsoft 365 AS the configured sender mailbox
// FIRST (reliable delivery to @mostlane.com inboxes), with the portal mail service
// (Resend) as a fallback — the SAME path subcontractor orders + 2FA codes use.
// Resend ALONE does not reliably reach mostlane.com inboxes, so accounts@ never
// saw the invoices even though Resend returned "ok". Returns {ok, ...}.
async function sendInvoiceMail(env, tid, opts) {
  try {
    const { sendSubconMail } = await import("./sla.js");   // dynamic: sla.js ← timesheets.js statically, avoid the cycle
    const r = await sendSubconMail(env, tid, opts);         // 365 first, Resend fallback, built-in
    if (r && r.ok) return r;
    return r || { ok: false, error: "send failed" };
  } catch (e) {
    // Last resort if sendSubconMail can't be reached at all.
    try { return await sendEmail(env, opts); } catch { return { ok: false, error: String(e && e.message || e) }; }
  }
}

// Forward submitted self-employed invoices to the accounts inbox (PDF attached),
// stamping emailed_at. Two modes:
//   • default (no opts): every invoice from the last ~5 weeks NOT yet emailed —
//     the weekly cron + the "Send outstanding invoices now" button; a late one is
//     caught on the next run.
//   • opts.week (YYYY-MM-DD, any day of the week): ALL invoices for that week,
//     re-sending already-emailed ones too unless opts.force===false — the Settings
//     "Email Now" button for a chosen week.
// No time gate (the cron wraps this behind the day/time window). Returns
// {sent, skipped, failed, to, week, errors[]}.
export async function forwardPendingInvoices(env, tid = 1, opts = {}) {
  const out = { sent: 0, skipped: 0, failed: 0, to: "", errors: [] };
  await ensureTables(env);
  const cfg = await getCfg(env, tid);
  if (cfg.defaults && cfg.defaults.emailInvoices === false) { out.disabled = true; return out; }
  const to = String((cfg.defaults && cfg.defaults.invoiceEmail) || "accounts@mostlane.com").trim();
  out.to = to;
  if (!to) { out.errors.push("No accounts email address is set."); return out; }
  const week = opts && opts.week && isDateStr(opts.week) ? mondayOf(opts.week) : null;
  const force = opts && opts.force !== false;   // a week send re-sends by default
  out.week = week;
  let rows = [];
  try {
    let r;
    if (week) {
      // All invoices for the chosen week — re-send even already-emailed ones unless force is off.
      const sql = "SELECT * FROM eng_invoices WHERE tenant_id=? AND week=?"
        + (force ? "" : " AND (emailed_at IS NULL OR emailed_at='')") + " ORDER BY at";
      r = await env.DB.prepare(sql).bind(tid, week).all();
    } else {
      const cutoff = new Date(Date.now() - 35 * 86400e3).toISOString();
      r = await env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND (emailed_at IS NULL OR emailed_at='') AND at>=? ORDER BY at").bind(tid, cutoff).all();
    }
    rows = r.results || [];
  } catch (e) { out.errors.push("database: " + String(e && e.message || e)); return out; }
  if (!rows.length) return out;
  const names = {};
  try { const r = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all(); for (const u of r.results || []) names[u.username] = displayName(u); } catch {}
  for (const inv of rows) {
    const who = names[inv.username] || inv.username;
    try {
      const obj = inv.r2_key ? await env.JOB_FILES.get(inv.r2_key) : null;
      if (!obj) { out.skipped++; continue; }   // PDF missing / not ready — retried next run
      const b64 = bytesToB64(new Uint8Array(await obj.arrayBuffer()));
      const wkTxt = new Date(inv.week + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
      const subject = "Invoice #" + inv.number + " — " + who + " — w/c " + wkTxt;
      const html = "<p>Please find attached invoice <b>#" + inv.number + "</b> from <b>" + escHtml(who)
        + "</b> for the week commencing " + escHtml(wkTxt) + ".</p>"
        + "<p>Total: <b>" + money(inv.total || 0) + "</b></p>"
        + "<p style=\"color:#667;font-size:12px\">Sent automatically from the Mostlane portal timesheet system.</p>";
      const fn = "Invoice-" + inv.number + "-" + inv.week + ".pdf";
      const res = await sendInvoiceMail(env, tid, { to, subject, html, attachments: [{ filename: fn, content: b64, contentType: "application/pdf" }] });
      if (res && res.ok) {
        await env.DB.prepare("UPDATE eng_invoices SET emailed_at=? WHERE tenant_id=? AND id=?").bind(new Date().toISOString(), tid, inv.id).run();
        out.sent++;
      } else {
        out.failed++;
        out.errors.push("#" + inv.number + " (" + who + "): " + ((res && (res.error || res.reason)) || "send failed"));
      }
    } catch (e) { out.failed++; out.errors.push("#" + inv.number + " (" + who + "): " + String(e && e.message || e)); }
  }
  return out;
}

// Cron: email each submitted self-employed invoice PDF to the accounts inbox,
// on the day/time set in Settings (default Wednesday 13:00 London).
export async function sweepTimesheetInvoiceEmails(env, tid = 1) {
  try {
    await ensureTables(env);
    const cfg = await getCfg(env, tid);
    if (cfg.defaults && cfg.defaults.emailInvoices === false) return;   // switched off
    const to = String((cfg.defaults && cfg.defaults.invoiceEmail) || "accounts@mostlane.com").trim();
    if (!to) return;
    const L = londonDowHour();
    const wantDow = Number(cfg.defaults && cfg.defaults.emailDow != null ? cfg.defaults.emailDow : 3);
    const wantHour = parseInt(String((cfg.defaults && cfg.defaults.emailTime) || "13:00").split(":")[0], 10) || 0;
    // From the set time to the end of Friday: an invoice sent in after the slot goes out
    // within the hour instead of waiting a whole week (each is only ever emailed once).
    const slot = L.dow === wantDow && L.hour >= wantHour, late = wantDow >= 1 && L.dow > wantDow && L.dow <= 5 && L.hour >= 8 && L.hour <= 18;
    if (!slot && !late) return;
    await forwardPendingInvoices(env, tid);
  } catch {}
}

// For fuel-paid SELF-EMPLOYED engineers, replace each worked day's mileage with a
// single LOCKED door-to-door figure: office(base) → each site visited (in order)
// → home. Returns a working copy of `days` (manual mileage ignored) + a per-date
// breakdown for display. Anyone else → days unchanged, applies:false.
async function applyAutoMileage(env, tid, username, monday, days, eff, basePostcode) {
  const wantMi = !!(eff.selfEmployed && eff.mileage), wantCm = !!eff.commute;
  if (!wantMi && !wantCm) return { days, auto: { applies: false } };
  const basePc = normPc(basePostcode || "PO15 5RQ");
  const homePc = normPc(eff.homePostcode || "") || basePc;
  // Travel deduction measures from where they actually live.
  // Travel deduction measures from where they LIVE: the profile home (Users Admin) first.
  // The timesheet-settings "home postcode" is mostly the office (PO15 5RQ) and is
  // only a last resort here — it stays what door-to-door MILEAGE routes from.
  const homeCm = wantCm ? (normPc(await profileHomePostcode(env, tid, username)) || normPc(eff.homePostcode || "") || "") : "";
  const autoDays = await jobTimeAuto(env, tid, username, monday).catch(() => ({}));
  const sched = await scheduledSitesForWeek(env, tid, username, monday).catch(() => ({}));
  const coordCache = new Map();
  const coord = async pc => {
    pc = normPc(pc); if (!pc) return null;
    if (coordCache.has(pc)) return coordCache.get(pc);
    const c = await lookupPostcode(pc).catch(() => null);
    coordCache.set(pc, c); return c;
  };
  const out = {}, byDate = {};
  for (const [date, d] of Object.entries(days || {})) {
    out[date] = { ...d };
    const worked = toMin(d.start) != null && toMin(d.finish) != null;
    const jobsMeta = await jobsMetaForDay(env, tid, d);
    let seq = visitedSequenceForDay(autoDays[date], d, jobsMeta);
    // Fallback: nothing captured/logged but they worked → use the day's booked
    // jobs so mileage still auto-fills. Flagged so the UI/office can see why.
    let fromSchedule = false;
    if (worked && !seq.length && (sched[date] || []).length) {
      const seen = new Set();
      for (const s of sched[date]) {
        const pc = normPc(s.pc); if (!pc || seen.has(pc)) continue;
        if (seq.length && seq[seq.length - 1].pc === pc) continue;
        seq.push({ site: s.site || "", pc }); seen.add(pc);
      }
      fromSchedule = seq.length > 0;
    }
    if (wantCm && worked && seq.length && homeCm) {
      const [h, f, l] = await Promise.all([coord(homeCm), coord(seq[0].pc), coord(seq[seq.length - 1].pc)]);
      const mins = async (a, b) => { if (!a || !b) return null; const m = await driveMinutesCoords(env, a, b); return m != null ? m : Math.round(haversineMiles(a, b) * ROAD_FACTOR / 30 * 60); };
      if (h) out[date]._commute = { am: await mins(h, f), pm: await mins(l, h) };
    }
    if (!wantMi) continue;
    if (!worked || !seq.length) {
      out[date].mileage = [];
      if (worked) byDate[date] = { miles: 0, legs: [], sites: seq.map(s => s.site), home: homePc, noRoute: !seq.length };
      continue;
    }
    const pts = [{ site: "Office", pc: basePc }, ...seq, { site: "Home", pc: homePc }];
    const cleanPts = [], cleanCoords = [];
    let missing = false;
    for (const p of pts) { const c = await coord(p.pc); if (c) { cleanPts.push(p); cleanCoords.push(c); } else missing = true; }
    if (cleanCoords.length < 2) {
      out[date].mileage = [];
      byDate[date] = { miles: 0, legs: [], sites: seq.map(s => s.site), home: homePc, noRoute: true };
      continue;
    }
    const lm = await legMiles(env, cleanCoords);
    let total = 0; const legs = [];
    for (let i = 0; i < lm.length; i++) {
      total += lm[i].miles;
      legs.push({ from: cleanPts[i].site || cleanPts[i].pc, to: cleanPts[i + 1].site || cleanPts[i + 1].pc, miles: lm[i].miles, src: lm[i].src });
    }
    total = round1(total);
    out[date].mileage = [{ site: "Door-to-door (auto)", postcode: "", miles: total, auto: true }];
    byDate[date] = { miles: total, legs, sites: seq.map(s => s.site), home: homePc, missing, fromSchedule };
  }
  return { days: out, auto: wantMi ? { applies: true, home: homePc, base: basePc, byDate } : { applies: false } };
}

// ── Invoice PDF ──────────────────────────────────────────────────────────────
function fmtDate(iso) { return new Date(iso + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }); }
function fmtHm(mins) { return Math.floor(mins / 60) + "h " + String(Math.round(mins % 60)).padStart(2, "0") + "m"; }
function buildInvoicePdf({ number, name, details, company, monday, days, eff, totals }) {
  const doc = new PdfDoc();
  const L = 48, R = 547;
  let y = 64;
  doc.text(L, y, "INVOICE", { size: 22, bold: true });
  doc.text(R, y - 8, "Invoice no. " + number, { size: 12, bold: true, alignRight: true });
  doc.text(R, y + 8, "Date: " + fmtDate(new Date().toISOString().slice(0, 10)), { size: 10, alignRight: true, grey: true });
  y += 34;
  doc.text(L, y, "From", { size: 9, grey: true }); doc.text(R, y, "To", { size: 9, grey: true, alignRight: true });
  y += 14;
  // The engineer's own "From" block replaces the portal display name entirely
  // when set (first line bold — their full/trading name, then address lines).
  const fromLines = (details && details.length ? details : [name]).slice(0, 6);
  doc.text(L, y, String(fromLines[0]).slice(0, 60), { size: 11, bold: true });
  const toLines = String(company || "Mostlane").split(/\n/).filter(Boolean);
  let ty = y;
  for (const ln of toLines) { doc.text(R, ty, ln.trim(), { size: ty === y ? 11 : 10, bold: ty === y, alignRight: true }); ty += 14; }
  for (const ln of fromLines.slice(1)) { y += 14; doc.text(L, y, String(ln).slice(0, 60), { size: 10 }); }
  y = Math.max(y, ty - 14) + 24;
  doc.text(L, y, "Week: " + fmtDate(monday) + " – " + fmtDate(weekDays(monday)[6]), { size: 10, bold: true });
  y += 16; doc.hr(L, y, R); y += 16;

  // Table header
  const cDate = L, cDesc = L + 78, cHours = 425, cAmt = R;
  doc.text(cDate, y, "Date", { size: 9, bold: true, grey: true });
  doc.text(cDesc, y, "Details", { size: 9, bold: true, grey: true });
  doc.text(cHours, y, "Hours", { size: 9, bold: true, grey: true, alignRight: true });
  doc.text(cAmt, y, "Amount", { size: 9, bold: true, grey: true, alignRight: true });
  y += 6; doc.hr(L, y, R, { grey: true }); y += 15;

  const fitDesc = (s, max) => { let t = String(s || ""); while (t && textWidth(t, 10) > max) t = t.slice(0, -1); return t; };
  const perHourAmount = mins => eff.rate && eff.rateType === "hour" ? money((mins / 60) * eff.rate) : "";
  for (const date of weekDays(monday)) {
    const d = days[date]; if (!d) continue;
    const c = dayCalc(d, eff);
    if (!c.worked && !c.miles) continue;
    if (c.worked) {
      doc.text(cDate, y, new Date(date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), { size: 10 });
      const dedNote = [c.commute ? "-" + c.commute + "m travel" : "", c.lunch ? "-" + c.lunch + "m lunch" : ""].filter(Boolean).join(", ");
      doc.text(cDesc, y, fitDesc((d.jobs || "Site work") + (dedNote ? "  (" + dedNote + ")" : ""), cHours - cDesc - 40), { size: 10 });
      doc.text(cHours, y, fmtHm(c.paid), { size: 10, alignRight: true });
      doc.text(cAmt, y, perHourAmount(c.paid), { size: 10, alignRight: true });
      y += 15;
    }
    for (const m of (d.mileage || [])) {
      if (!(parseFloat(m.miles) > 0)) continue;
      doc.text(cDesc, y, fitDesc("Mileage — " + (m.site || m.postcode || "site") + " (" + m.miles + " mi)", cHours - cDesc - 40), { size: 10, grey: true });
      y += 15;
    }
    if (y > 720) { doc.newPage(); y = 60; }
  }
  y += 4; doc.hr(L, y, R); y += 18;
  const cTot = 280;   // totals labels start here (left-aligned, clear of the amounts)
  if (eff.rateType === "day" && eff.rate) {
    doc.text(cTot, y, "Labour: " + totals.daysWorked + " day(s) @ " + money(eff.rate), { size: 10 });
    doc.text(cAmt, y, money(totals.labour || 0), { size: 10, alignRight: true }); y += 16;
  } else if (totals.otHours > 0 && eff.rate) {
    // Split normal vs overtime when any overtime was worked.
    doc.text(cTot, y, "Labour: " + totals.normalHours + " h @ " + money(eff.rate) + "/h", { size: 10 });
    doc.text(cAmt, y, money(totals.normalPay), { size: 10, alignRight: true }); y += 16;
    doc.text(cTot, y, "Overtime: " + totals.otHours + " h @ " + money(totals.otRate) + "/h (" + eff.overtimeMult + "×)", { size: 10 });
    doc.text(cAmt, y, money(totals.otPay), { size: 10, alignRight: true }); y += 16;
  } else {
    doc.text(cTot, y, "Labour: " + totals.hours + " h" + (eff.rate ? " @ " + money(eff.rate) + "/h" : ""), { size: 10 });
    doc.text(cAmt, y, totals.labour != null ? money(totals.labour) : "", { size: 10, alignRight: true }); y += 16;
  }
  if (totals.leaveHours > 0 && totals.leavePay > 0 && eff.rateType !== "day") {
    doc.text(cTot, y, "Holiday / leave: " + totals.leaveHours + " h @ " + money(eff.rate) + "/h", { size: 10 });
    doc.text(cAmt, y, money(totals.leavePay), { size: 10, alignRight: true }); y += 16;
  }
  if (totals.miles > 0) {
    const ded = totals.milesDeducted > 0;
    // The radius breakdown goes on its OWN small grey line so the label can
    // never run into the right-aligned amount.
    if (ded) {
      doc.text(cTot, y, totals.miles + " mi - " + totals.milesDeducted + " mi (first/last " + eff.radiusMiles + " mi/day) = " + totals.milesClaimed + " mi", { size: 8.5, grey: true });
      y += 12;
    }
    doc.text(cTot, y, "Mileage: " + totals.milesClaimed + " mi @ " + eff.pencePerMile + "p", { size: 10 });
    doc.text(cAmt, y, money(totals.mileagePay), { size: 10, alignRight: true }); y += 16;
  }
  y += 6;
  doc.text(cTot, y, "TOTAL", { size: 12, bold: true });
  doc.text(cAmt, y, money(totals.total || 0), { size: 12, bold: true, alignRight: true });
  y += 30;
  doc.text(L, y, "Generated via the Mostlane Portal on " + new Date().toISOString().slice(0, 10) + ".", { size: 8, grey: true });
  return doc.bytes();
}

// The invoice for an OFFICE-ENTERED week. Every figure is the one a director
// approved in Daily Labour (the frozen sheet row + its day lines) — nothing is
// recalculated here, so the invoice can never differ from the approved sheet.
function buildSheetInvoicePdf({ number, name, details, company, monday, row, lines, miles, labour, mileagePay, total, approvedBy, approvedAt, receipts, expenses }) {
  const doc = new PdfDoc();
  const L = 48, R = 547;
  let y = 64;
  doc.text(L, y, "INVOICE", { size: 22, bold: true });
  doc.text(R, y - 8, "Invoice no. " + number, { size: 12, bold: true, alignRight: true });
  doc.text(R, y + 8, "Date: " + fmtDate(new Date().toISOString().slice(0, 10)), { size: 10, alignRight: true, grey: true });
  y += 34;
  doc.text(L, y, "From", { size: 9, grey: true }); doc.text(R, y, "To", { size: 9, grey: true, alignRight: true });
  y += 14;
  const fromLines = (details && details.length ? details : [name]).slice(0, 6);
  doc.text(L, y, String(fromLines[0]).slice(0, 60), { size: 11, bold: true });
  const toLines = String(company || "Mostlane").split(/\n/).filter(Boolean);
  let ty = y;
  for (const ln of toLines) { doc.text(R, ty, ln.trim(), { size: ty === y ? 11 : 10, bold: ty === y, alignRight: true }); ty += 14; }
  for (const ln of fromLines.slice(1)) { y += 14; doc.text(L, y, String(ln).slice(0, 60), { size: 10 }); }
  y = Math.max(y, ty - 14) + 24;
  doc.text(L, y, "Week: " + fmtDate(monday) + " – " + fmtDate(weekDays(monday)[6]), { size: 10, bold: true });
  y += 16; doc.hr(L, y, R); y += 16;

  const cDate = L, cDesc = L + 78, cHours = 425, cAmt = R;
  doc.text(cDate, y, "Date", { size: 9, bold: true, grey: true });
  doc.text(cDesc, y, "Details", { size: 9, bold: true, grey: true });
  doc.text(cHours, y, "Hours", { size: 9, bold: true, grey: true, alignRight: true });
  doc.text(cAmt, y, "Amount", { size: 9, bold: true, grey: true, alignRight: true });
  y += 6; doc.hr(L, y, R, { grey: true }); y += 15;

  const fitDesc = (s, max) => { let t = String(s || ""); while (t && textWidth(t, 10) > max) t = t.slice(0, -1); return t; };
  const hourly = row.rateType !== "day";
  for (const ln of lines || []) {
    doc.text(cDate, y, new Date(ln.date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), { size: 10 });
    if (ln.kind === "leave") {
      doc.text(cDesc, y, fitDesc("Leave — " + ln.desc, cHours - cDesc - 40), { size: 10 });
      doc.text(cHours, y, ln.hours + " h", { size: 10, alignRight: true });
    } else {
      doc.text(cDesc, y, fitDesc((ln.desc || "Site work") + (ln.priceN ? " (price work)" : ln.proRata ? " (part day)" : ""), cHours - cDesc - 40), { size: 10 });
      if (ln.paidMins || !ln.priceN) doc.text(cHours, y, fmtHm(ln.paidMins || 0), { size: 10, alignRight: true });
      if ((hourly || ln.priceN || ln.proRata) && ln.pay != null) doc.text(cAmt, y, money(ln.pay), { size: 10, alignRight: true });
    }
    y += 15;
    if (ln.kind !== "leave" && ln.fuel > 0) {
      doc.text(cDesc, y, fitDesc("Mileage — " + round1(ln.miles || 0) + " mi", cHours - cDesc - 40), { size: 10, grey: true });
      doc.text(cAmt, y, money(ln.fuel), { size: 10, alignRight: true, grey: true });
      y += 15;
    }
    if (y > 720) { doc.newPage(); y = 60; }
  }
  // Receipts paid back with this week's invoice (paid out of their own pocket).
  const RK = { materials: "Materials", parking: "Parking", fuel: "Fuel", other: "Expense" };
  for (const rc of receipts || []) {
    doc.text(cDate, y, new Date(rc.date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), { size: 10 });
    doc.text(cDesc, y, fitDesc("Receipt — " + (RK[rc.kind] || "Expense") + (rc.note ? ": " + rc.note : ""), cHours - cDesc - 40), { size: 10 });
    doc.text(cAmt, y, money(rc.amount), { size: 10, alignRight: true });
    y += 15;
    if (y > 720) { doc.newPage(); y = 60; }
  }
  y += 4; doc.hr(L, y, R); y += 18;
  const cTot = 280;
  const p2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const hours = p2((row.paidMins || 0) / 60), otH = p2((row.otMins || 0) / 60), normH = p2(hours - otH);
  const priceTot = p2(row.price), priceN = Number(row.priceN) || 0;
  const pay = p2(row.pay - priceTot), otPay = p2(row.otPay), rate = Number(row.rate) || 0, mult = Number(row.otMult) || 0;   // price work is its own line
  if (priceN && !(pay > 0) && !(hours > 0)) { /* nothing but price work this week */ }
  else if (!hourly) {
    doc.text(cTot, y, "Labour: " + (row.worked || 0) + " day(s)" + (rate ? " @ " + money(rate) : ""), { size: 10 });
    doc.text(cAmt, y, money(pay), { size: 10, alignRight: true }); y += 16;
  } else if (otH > 0) {
    doc.text(cTot, y, "Labour: " + normH + " h" + (rate ? " @ " + money(rate) + "/h" : ""), { size: 10 });
    doc.text(cAmt, y, money(p2(pay - otPay)), { size: 10, alignRight: true }); y += 16;
    doc.text(cTot, y, "Overtime: " + otH + " h" + (rate && mult ? " @ " + money(p2(rate * mult)) + "/h (" + mult + "×)" : ""), { size: 10 });
    doc.text(cAmt, y, money(otPay), { size: 10, alignRight: true }); y += 16;
  } else {
    doc.text(cTot, y, "Labour: " + hours + " h" + (rate ? " @ " + money(rate) + "/h" : ""), { size: 10 });
    doc.text(cAmt, y, money(pay), { size: 10, alignRight: true }); y += 16;
  }
  if (priceN) {
    doc.text(cTot, y, "Price work: " + priceN + " job" + (priceN === 1 ? "" : "s"), { size: 10 });
    doc.text(cAmt, y, money(priceTot), { size: 10, alignRight: true }); y += 16;
  }
  if (p2(row.leavePay) > 0) {
    doc.text(cTot, y, "Holiday / leave: " + (row.leaveHours || 0) + " h", { size: 10 });
    doc.text(cAmt, y, money(p2(row.leavePay)), { size: 10, alignRight: true }); y += 16;
  }
  if (mileagePay > 0) {
    doc.text(cTot, y, "Mileage: " + miles + " mi", { size: 10 });
    doc.text(cAmt, y, money(mileagePay), { size: 10, alignRight: true }); y += 16;
  }
  if (p2(expenses) > 0) {
    doc.text(cTot, y, "Expenses (receipts): " + ((receipts || []).length || 1), { size: 10 });
    doc.text(cAmt, y, money(p2(expenses)), { size: 10, alignRight: true }); y += 16;
  }
  y += 6;
  doc.text(cTot, y, "TOTAL", { size: 12, bold: true });
  doc.text(cAmt, y, money(total || 0), { size: 12, bold: true, alignRight: true });
  y += 30;
  const when = approvedAt ? fmtDate(String(approvedAt).slice(0, 10)) : "";
  doc.text(L, y, "Hours entered by the office and approved" + (approvedBy ? " by " + approvedBy : "") + (when ? " on " + when : "") + ".", { size: 8, grey: true });
  y += 11;
  doc.text(L, y, "Generated via the Mostlane Portal on " + new Date().toISOString().slice(0, 10) + ".", { size: 8, grey: true });
  return doc.bytes();
}

// ── Handler ──────────────────────────────────────────────────────────────────
// The self-employed invoice for an OFFICE-ENTERED week, made from the hours a
// director approved in Daily Labour — every figure is the approved one. Used by
// the person's own "Submit invoice" and by auto-invoice at approval.
// → { ok:true, number, total, key } | { ok:false, status, error }
export async function createApprovedInvoice(env, tid, username, monday, opts = {}) {
  await ensureTables(env);
  const u = await userRow(env, tid, username);
  if (!u || !isSelfEmployed(u)) return { ok: false, status: 403, error: "Invoices are only for self-employed engineers." };
  const existing = await invoiceFor(env, tid, username, monday);
  if (existing) return { ok: false, status: 409, error: "Invoice " + existing.number + " already exists for this week.", existing: existing.number };
  const { approvedWeekFor } = await import("./labour.js");
  const ap = await approvedWeekFor(env, tid, username, monday);
  if (!ap.approved) return { ok: false, status: 409, error: "Your hours for this week haven't been approved yet — you can send your invoice once a director has approved them." };
  const row = ap.row;
  if (!row || !(row.worked || row.leaveHours || Number(row.expenses) > 0)) return { ok: false, status: 400, error: "There are no approved hours for you this week." };
  if (row.noCost) return { ok: false, status: 400, error: "This week isn't paid by Mostlane directly — speak to the office." };
  if (row.noRate) return { ok: false, status: 400, error: "No pay rate is set for you — ask the office to add it, then the week needs approving again." };
  const cfg = await getCfg(env, tid);
  const p2 = n => Math.round((Number(n) || 0) * 100) / 100;
  const labour = p2(row.total != null ? row.total : row.pay), mileagePay = p2(row.fuel), expenses = p2(row.expenses), total = p2(labour + mileagePay + expenses);
  const miles = round1(ap.lines.reduce((t, l) => t + (Number(l.miles) || 0), 0));
  const effI = effectiveCfg(cfg, u);
  const number = await nextInvoiceNumber(env, tid, username, effI);
  const pdf = buildSheetInvoicePdf({ number, name: displayName(u), details: effI.details, company: cfg.defaults.company, monday,
    row, lines: ap.lines, miles, labour, mileagePay, total, approvedBy: ap.approvedBy, approvedAt: ap.approvedAt, receipts: ap.receipts || [], expenses });
  const key = `${INV_PREFIX(tid)}${encodeURIComponent(username)}/INV-${number}-${monday}.pdf`;
  const at = new Date().toISOString();
  await env.JOB_FILES.put(key, pdf, { httpMetadata: { contentType: "application/pdf" },
    customMetadata: { by: opts.auto ? "auto-invoice" : username, number: String(number), week: monday, at, source: "daily-labour" } });
  await env.DB.prepare(
    "INSERT INTO eng_invoices (tenant_id, username, number, week, hours, miles, labour, mileage, total, r2_key, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
  ).bind(tid, username, number, monday, p2((row.paidMins || 0) / 60), miles, labour, mileagePay, total, key, at).run();
  return { ok: true, number, total, key };
}

export async function handle(request, env, ctx, url, sess) {
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/ts(?=\/|$)/, "") || "/";
  const q = url.searchParams;
  const headers = corsHeaders(env, request);

  // ── Stream an invoice PDF (public, but access-gated by the signature) ─────
  if (sub === "/invoice-file" && method === "GET") {
    const key = q.get("key");
    if (!key || !String(key).startsWith("invoices/")) return error("Bad key", 400, env, request);
    // Signed link always passes. A bare session may only open its OWN invoices
    // (keys are invoices/<tid>/<user>/…, so another engineer's are guessable)
    // unless it's a timesheet admin.
    if (!(await verifyFileSig(env, key, q))) {
      if (!sess) return error("Link expired or invalid", 403, env, request);
      const own = String(key).startsWith(`${INV_PREFIX(sess.tenantId)}${encodeURIComponent(sess.user.username)}/`);
      if (!own && !(await isTsAdmin(env, sess.tenantId, sess))) return error("Forbidden", 403, env, request);
    }
    const obj = await env.JOB_FILES.get(key);
    if (!obj) return new Response("Not found", { status: 404, headers });
    return new Response(obj.body, { status: 200, headers: {
      ...headers, "Content-Type": "application/pdf", "Content-Disposition": "inline", "Cache-Control": "private, max-age=3600"
    }});
  }

  if (!sess) return error("Not authenticated", 401, env, request);
  const tid = sess.tenantId;
  const me = sess.user.username;
  await ensureTables(env);
  const cfg = await getCfg(env, tid);
  // From this Monday the office enters engineers' hours (see officeEntryFrom).
  const entryFrom = await officeEntryFrom(env, tid);
  const officeWeek = monday => !!entryFrom && monday >= entryFrom;

  // A TimesheetAdmin can VIEW another engineer's timesheet read-only via ?user=.
  // Only the GET reads below honour it; every write always acts as the caller.
  let _adminView = null;
  const viewUser = async () => {
    const w = q.get("user");
    if (!w || w === me) return me;
    if (_adminView === null) _adminView = await isTsAdmin(env, tid, sess);
    return _adminView ? w : me;
  };

  // ── GET /ts/me — the caller's (or a viewed engineer's) effective settings ──
  if (sub === "/me" && method === "GET") {
    const who = await viewUser();
    const u = await userRow(env, tid, who);
    if (!u) return error("User not found", 404, env, request);
    const eff = effectiveCfg(cfg, u);
    const next = await nextInvoiceNumber(env, tid, who, eff);
    const admin = await isTsAdmin(env, tid, sess);
    const invCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM eng_invoices WHERE tenant_id=? AND username=?").bind(tid, who).first();
    return json({ ok: true, name: displayName(u), ...ownSettings(eff), nextInvoice: next,
      basePostcode: String(cfg.defaults.basePostcode || "PO15 5RQ").toUpperCase(),
      canSetNumber: !invCount || Number(invCount.n) === 0, admin,
      viewingUser: who !== me ? who : null }, {}, env, request);
  }

  // ── POST /ts/me — self-service settings (postcode, invoice details, rate) ─
  if (sub === "/me" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const mine = cfg.byUser[me] || (cfg.byUser[me] = {});
    if ("homePostcode" in b) mine.homePostcode = String(b.homePostcode || "").toUpperCase().slice(0, 10);
    if ("details" in b) mine.details = (Array.isArray(b.details) ? b.details : String(b.details || "").split(/\n/))
      .map(s => String(s).trim()).filter(Boolean).slice(0, 6);
    // A pay rate is NEVER set here: this is the person's own page, and the rate decides
    // what Daily Labour pays them. Rates are set by the office / a director.
    await saveCfg(env, tid, cfg);
    return json({ ok: true }, {}, env, request);
  }

  // ── POST /ts/auto-invoice {on} — "send my invoice by itself once my hours are approved" ──
  // The self-employed person's OWN switch. It applies to weeks the office enters:
  // at a director's approval the invoice is made from the approved hours.
  if (sub === "/auto-invoice" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const u = await userRow(env, tid, me);
    if (!isSelfEmployed(u)) return error("Auto-invoice is only for self-employed engineers.", 403, env, request);
    const mine = cfg.byUser[me] || (cfg.byUser[me] = {});
    if (b.on === true) mine.autoInvoice = true; else delete mine.autoInvoice;
    await saveCfg(env, tid, cfg);
    return json({ ok: true, autoInvoice: mine.autoInvoice === true }, { headers: { "X-Audit-Note": encodeURIComponent(`Turned auto-invoice ${b.on === true ? "on" : "off"}`) } }, env, request);
  }

  // ── GET /ts/outstanding — the caller's last completed week's missing hours ──
  // Drives the "complete your timesheet" reminder (attention gate + push).
  if (sub === "/outstanding" && method === "GET") {
    // Mode-aware: a "timesheet" person owes last week's hours, an "invoice"
    // person owes last week's invoice, "off" owes nothing. Drives the home
    // attention note (snoozeable) AND the blocking timesheet-gate (overdue).
    const curMon = mondayOf(new Date().toISOString().slice(0, 10));
    const pm = new Date(curMon + "T12:00:00Z"); pm.setUTCDate(pm.getUTCDate() - 7);
    const prevMon = pm.toISOString().slice(0, 10);
    const st = await reminderStateFor(env, tid, cfg, me, prevMon);
    let count = 0, missing = [];
    if (st.due && st.mode === "timesheet") { const g = await timesheetGaps(env, tid, me, prevMon, cfg); count = g.count; missing = g.missing; }
    else if (st.due) count = 1;
    const sun = weekDays(prevMon)[6];
    const weekLabel = new Date(prevMon + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short" })
      + " – " + new Date(sun + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    return json({ ok: true, mode: st.mode, kind: st.mode, week: prevMon, weekLabel,
      due: st.due, overdue: st.overdue, dueAt: st.dueAt, dueLabel: st.dueLabel,
      count, missing }, {}, env, request);
  }

  // ── GET /ts/my — own week (or a viewed engineer's, for an admin) ──────────
  if (sub === "/my" && method === "GET") {
    const who = await viewUser();
    const monday = mondayOf(isDateStr(q.get("week")) ? q.get("week") : new Date().toISOString().slice(0, 10));
    if (officeWeek(monday)) {
      // The office enters this week — the page shows it from GET /labour/my.
      const inv0 = await invoiceFor(env, tid, who, monday);
      return json({ ok: true, week: monday, officeEntered: true, officeEntryFrom: entryFrom, days: {}, auto: {}, holidays: {}, bank: {}, jobMeta: {},
        approval: null, locked: true, viewingUser: who !== me ? who : null, remindersOn: remindersEnabled(cfg), due: null, missingHours: [],
        totals: null, autoMileage: null, commuteByDate: {},
        invoice: inv0 ? { id: inv0.id, number: inv0.number, total: inv0.total, at: inv0.at,
          url: await signedFileUrl(env, url.origin, "/ts/invoice-file", inv0.r2_key) } : null }, {}, env, request);
    }
    const u = await userRow(env, tid, who);
    const eff = effectiveCfg(cfg, u);
    const { days, savedAt, approval } = await loadWeek(env, tid, who, monday);
    const inv = await invoiceFor(env, tid, who, monday);
    const auto = await jobTimeAuto(env, tid, who, monday, { homePostcode: eff.homePostcode });
    const holidays = await holidayDaysFor(env, tid, who, monday);
    const bank = await bankHolidaysInRange(env, tid, monday, weekDays(monday)[6]);
    const jobMeta = await jobMetaFor(env, tid, days);
    const am = await applyAutoMileage(env, tid, who, monday, days, eff, cfg.defaults.basePostcode);
    const gaps = await timesheetGaps(env, tid, who, monday, cfg);
    return json({ ok: true, week: monday, days, savedAt, auto, holidays, bank, jobMeta, approval, locked: !!approval,
      officeEntered: false, officeEntryFrom: entryFrom,
      viewingUser: who !== me ? who : null, remindersOn: remindersEnabled(cfg),
      due: { at: gaps.dueAt, label: gaps.dueLabel, overdue: gaps.overdue }, missingHours: gaps.missing,
      totals: hoursOnly(weekTotals(am.days, eff)), autoMileage: am.auto, commuteByDate: commuteMap(am.days),
      invoice: inv ? { id: inv.id, number: inv.number, total: inv.total, at: inv.at,
        url: await signedFileUrl(env, url.origin, "/ts/invoice-file", inv.r2_key) } : null }, {}, env, request);
  }

  // ── POST /ts/my — save own week ───────────────────────────────────────────
  // Mileage is PRESET-ONLY for engineers: whatever miles the client sends are
  // replaced with the office's site-mileage register figure (0 when the site
  // has none), and non-fuel users get their mileage stripped entirely — so
  // nobody can hand themselves miles, whatever their phone submits.
  if (sub === "/my" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!isDateStr(b.week)) return error("week (Monday, YYYY-MM-DD) required", 400, env, request);
    const monday = mondayOf(b.week);
    if (officeWeek(monday)) return json({ ok: false, error: OFFICE_ENTERED_MSG, officeEntered: true }, { status: 409 }, env, request);
    if (await invoiceFor(env, tid, me, monday))
      return error("This week has already been invoiced — ask the office to remove the invoice first.", 409, env, request);
    { const { approval } = await loadWeek(env, tid, me, monday);
      if (approval) return error("This week has been approved by the office and is locked — ask the office to re-open it if something needs changing.", 423, env, request); }
    const u = await userRow(env, tid, me);
    const eff = effectiveCfg(cfg, u);
    const days = cleanDays(monday, b.days);
    if (!eff.mileage) {
      for (const d of Object.values(days)) d.mileage = [];
    } else if (eff.selfEmployed) {
      // Door-to-door mileage is computed + locked server-side (applyAutoMileage
      // on read/invoice) — whatever the phone submits is discarded.
      for (const d of Object.values(days)) d.mileage = [];
    } else {
      const names = [...new Set(Object.values(days).flatMap(d => (d.mileage || []).map(m => normKey(m.site))).filter(Boolean))];
      const preset = {};
      if (names.length) {
        try {
          const ph = names.map(() => "?").join(",");
          const { results } = await env.DB.prepare(
            `SELECT key, miles FROM site_miles WHERE tenant_id=? AND key IN (${ph})`).bind(tid, ...names).all();
          for (const r of results || []) if (r.miles != null) preset[r.key] = r.miles;
        } catch {}
      }
      for (const d of Object.values(days)) {
        d.mileage = (d.mileage || []).filter(m => m.site)
          .map(m => ({ site: m.site, postcode: m.postcode, miles: preset[normKey(m.site)] != null ? preset[normKey(m.site)] : 0 }));
      }
    }
    await env.DB.prepare(
      "INSERT INTO eng_timesheets (tenant_id, week, username, data, at) VALUES (?,?,?,?,?) ON CONFLICT(tenant_id, week, username) DO UPDATE SET data=excluded.data, at=excluded.at"
    ).bind(tid, monday, me, JSON.stringify({ days }), new Date().toISOString()).run();
    // Push the per-job hours into the labour ledger for job costing.
    await materialiseTimesheet(env, tid, me, monday, days);
    const amSave = await applyAutoMileage(env, tid, me, monday, days, eff, cfg.defaults.basePostcode);
    return json({ ok: true, week: monday, days, totals: hoursOnly(weekTotals(amSave.days, eff)), autoMileage: amSave.auto, commuteByDate: commuteMap(amSave.days) }, {}, env, request);
  }

  // ── GET /ts/day?date= — one day's sheet, pre-filled for the day-end popup ──
  // start/finish come from the shift + status-tap window; the job list is every
  // job worked/booked that day with its captured minutes pre-filled as hours.
  if (sub === "/day" && method === "GET") {
    const who = await viewUser();
    const date = isDateStr(q.get("date")) ? q.get("date") : new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
    const monday = mondayOf(date);
    // The office enters this week: the day-end sheet has nothing to ask.
    if (officeWeek(monday)) return json({ ok: true, date, week: monday, officeEntered: true, officeEntryFrom: entryFrom, start: "", finish: "", autoStart: "", autoFinish: "",
      travelHome: false, note: "", jobs: [], notAttended: [], confirmed: { at: null, by: "office" }, locked: true, lockReason: "office",
      viewingUser: who !== me ? who : null }, {}, env, request);
    const u = await userRow(env, tid, who);
    const eff = effectiveCfg(cfg, u);
    const { days, approval } = await loadWeek(env, tid, who, monday);
    const saved = days[date] || {};
    const auto = await jobTimeAuto(env, tid, who, monday, { homePostcode: eff.homePostcode });
    const a = auto[date] || {};
    const { jobs, notAttended } = await dayJobRows(env, tid, who, date, saved.jobHours || {});
    const start = saved.start || a.start || "";
    const finish = saved.finish || a.finish || "";
    // Single-site / project day: one job all day → default its hours to the whole
    // shift so it's a one-tap confirm, not a fiddly split. Only when nothing was
    // captured or already saved for it.
    if (jobs.length === 1 && !jobs[0].hours && jobs[0].capturedMins === 0) {
      const paidMin = dayCalc({ start, finish }, eff).paid;   // the day's PAID hours (after deductions)
      if (paidMin > 0) jobs[0].hours = round1(paidMin / 60);
    }
    const inv = await invoiceFor(env, tid, who, monday);
    return json({ ok: true, date, week: monday,
      start, finish,
      autoStart: a.start || "", autoFinish: a.finish || "", travelHome: !!a.travelHome,
      note: saved.note || "",
      jobs, notAttended,
      confirmed: saved.confirmed || null,
      locked: !!approval || !!inv,
      lockReason: inv ? "invoiced" : (approval ? "approved" : ""),
      rateType: eff.rateType, name: displayName(u),
      viewingUser: who !== me ? who : null }, {}, env, request);
  }

  // ── POST /ts/confirm-day — the day-end sheet submit (always acts as caller) ─
  // { date, start, finish, jobHours:{jobId:hrs}, jobs?, note?, reopen? }
  // Merges into the week, stamps days[date].confirmed, feeds the labour ledger.
  if (sub === "/confirm-day" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!isDateStr(b.date)) return error("date (YYYY-MM-DD) required", 400, env, request);
    const date = b.date;
    const monday = mondayOf(date);
    if (officeWeek(monday)) return json({ ok: false, error: OFFICE_ENTERED_MSG, officeEntered: true }, { status: 409 }, env, request);
    if (await invoiceFor(env, tid, me, monday))
      return error("This week has already been invoiced — ask the office to remove the invoice first.", 409, env, request);
    const { days, approval } = await loadWeek(env, tid, me, monday);
    if (approval) return error("This week has been approved by the office and is locked — ask the office to re-open it if something needs changing.", 423, env, request);
    const cur = days[date] || {};
    if (b.reopen) {
      // Un-confirm the day (used on Resume, and if the engineer wants to edit).
      const { confirmed, ...rest } = cur;
      days[date] = rest;
    } else {
      const jobHours = {};
      if (b.jobHours && typeof b.jobHours === "object")
        for (const [jid, hrs] of Object.entries(b.jobHours)) { const h = Math.max(0, Math.min(24, round1(parseFloat(hrs) || 0))); if (h > 0 && jid) jobHours[String(jid).slice(0, 80)] = h; }
      days[date] = {
        ...cur,
        start: (b.start != null && toMin(b.start) != null) ? String(b.start) : (cur.start || ""),
        finish: (b.finish != null && toMin(b.finish) != null) ? String(b.finish) : (cur.finish || ""),
        note: b.note != null ? String(b.note).slice(0, 400) : (cur.note || ""),
        jobs: b.jobs != null ? String(b.jobs).slice(0, 400) : (cur.jobs || ""),
        jobHours,
        confirmed: { at: new Date().toISOString(), by: me },
      };
    }
    const u = await userRow(env, tid, me);
    const eff = effectiveCfg(cfg, u);
    const cleaned = cleanDays(monday, days);
    await env.DB.prepare(
      "INSERT INTO eng_timesheets (tenant_id, week, username, data, at) VALUES (?,?,?,?,?) ON CONFLICT(tenant_id, week, username) DO UPDATE SET data=excluded.data, at=excluded.at"
    ).bind(tid, monday, me, JSON.stringify({ days: cleaned }), new Date().toISOString()).run();
    await materialiseTimesheet(env, tid, me, monday, cleaned);
    if (b.reopen) return json({ ok: true, date, reopened: true }, {}, env, request);
    const day = cleaned[date] || {};
    const dc = dayCalc(day, eff);
    const jh = day.jobHours || {};
    const jobHoursTotal = round1(Object.values(jh).reduce((a, h) => a + (Number(h) || 0), 0));
    return json({ ok: true, date, confirmed: true, summary: {
      start: day.start || "", finish: day.finish || "",
      spanHours: round1(dc.span / 60), paidHours: round1(dc.paid / 60),
      jobs: Object.keys(jh).length, jobHoursTotal, miles: dc.miles,
      rateType: eff.rateType } }, {}, env, request);
  }

  // ── GET /ts/assigned?week= — the caller's scheduled SLA jobs, per day ─────
  // Feeds the "you're booked on" chips on each timesheet day. Engineer names
  // on jobs arrive in several spellings (dotted ids, case differences), so
  // matching is normalised the same way login is forgiving.
  if (sub === "/assigned" && method === "GET") {
    const who = await viewUser();
    const monday = mondayOf(isDateStr(q.get("week")) ? q.get("week") : new Date().toISOString().slice(0, 10));
    const endD = new Date(monday + "T12:00:00Z"); endD.setUTCDate(endD.getUTCDate() + 7);
    const end = endD.toISOString().slice(0, 10);
    const byDay = {};
    const debug = { me: who, matchedAs: [], candidates: [] };
    try {
      const { results } = await env.DB.prepare(
        "SELECT id, helpdesk_ref, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<? LIMIT 500"
      ).bind(tid, monday, end).all();
      // Resolve exactly like the (working) assignment pushes do: build a map
      // of normalised username AND "First Last" → canonical username from the
      // users table, then compare canonically. Fuzzy contains() as fallback.
      const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
      const norm = s => String(s || "").toLowerCase().replace(/[._]/g, " ").replace(/\s+/g, " ").trim();
      const map = {};
      try {
        const { results: users } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
        for (const u of users || []) {
          map[normId(u.username)] = u.username;
          const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
          if (full) map[normId(full)] = u.username;
        }
      } catch {}
      const meN = norm(who);
      const cap = await capturedMinsWeek(env, tid, who, monday);   // status-tap minutes per job/day → pre-fill hours
      const isMe = e => {
        const resolved = map[normId(e)];
        if (resolved != null) return resolved === who;
        const n = norm(e);
        return !!n && (n === meN || n.includes(meN) || meN.includes(n));
      };
      // Bucket by the LONDON date of the booking (UTC slicing puts a 00:30 BST
      // job on the wrong day).
      const londonDate = iso => { try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/London" }); } catch { return String(iso).slice(0, 10); } };
      const londonTime = iso => { try { return new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
      for (const r of results || []) {
        let d = {}; try { d = JSON.parse(r.data); } catch { continue; }
        const engs = (Array.isArray(d.assignedEngineers) && d.assignedEngineers.length)
          ? d.assignedEngineers : (d.assignedTo ? [d.assignedTo] : []);
        const mine = engs.some(isMe);
        debug.candidates.push({ ref: r.helpdesk_ref || r.id, scheduledAt: r.scheduled_at, engineers: engs,
          resolved: engs.map(e => map[normId(e)] || "(no user match: " + e + ")"), mine });
        if (!mine) continue;
        const date = londonDate(r.scheduled_at);
        (byDay[date] = byDay[date] || []).push({
          jobId: r.id,
          ref: r.helpdesk_ref || r.id,
          label: (r.helpdesk_ref || r.id) + (d.description ? " — " + String(d.description).slice(0, 44) : ""),
          site: d.siteName || "", postcode: String(d.postcode || "").toUpperCase(),
          time: londonTime(r.scheduled_at),
          capturedMins: Math.round(cap[r.id + "|" + date] || 0)
        });
      }
      for (const k of Object.keys(byDay)) byDay[k].sort((a, b) => (a.time || "").localeCompare(b.time || ""));
    } catch (e) { debug.error = String(e && e.message || e); }
    if (q.get("debug") === "1" && await isTsAdmin(env, tid, sess))
      return json({ ok: true, build: "w9", week: monday, byDay, debug }, {}, env, request);
    return json({ ok: true, week: monday, byDay }, {}, env, request);
  }

  // ── GET /ts/sites — suggestion list for the mileage site picker ───────────
  // Portal sites first, then the PO system's own sites (PO_DB binding),
  // deduped by name so shared sites don't appear twice.
  if (sub === "/sites" && method === "GET") {
    const term = String(q.get("q") || "").trim();
    const like = "%" + term.replace(/[%_]/g, "") + "%";
    // Archived sites stay pickable but carry a flag — the picker shows an
    // amber "archived" warning instead of hiding them (late invoices on
    // finished jobs are real life; the exceptions list still catches strays).
    let results;
    try {
      ({ results } = await env.DB.prepare(
        "SELECT site_name, site_number, postcode, archived FROM sites WHERE tenant_id=? AND active=1 AND (site_name LIKE ? OR postcode LIKE ? OR site_number LIKE ?) ORDER BY archived, site_name LIMIT 15"
      ).bind(tid, like, like, like).all());
    } catch {
      ({ results } = await env.DB.prepare(
        "SELECT site_name, site_number, postcode FROM sites WHERE tenant_id=? AND active=1 AND (site_name LIKE ? OR postcode LIKE ? OR site_number LIKE ?) ORDER BY site_name LIMIT 15"
      ).bind(tid, like, like, like).all());
    }
    const sites = (results || []).map(s => ({
      name: s.site_name || ("Site " + s.site_number), code: s.site_number, postcode: (s.postcode || "").replace(/\*+$/, ""),
      ...(s.archived ? { archived: true } : {}) }));
    const seen = new Set(sites.map(s => s.name.trim().toLowerCase()));
    for (const r of await poSiteRows(env, term, 15)) {
      const name = String(r.name || "").trim();
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      sites.push({ name, code: r.job != null ? String(r.job) : "", postcode: String(r.pc || "").toUpperCase(), source: "po" });
      if (sites.length >= 25) break;
    }
    // Site names typed on POs (no postcode of their own — engineer enters it).
    try {
      const T = term.toLowerCase();
      for (const n of await poOrderSiteNames(env)) {
        if (sites.length >= 25) break;
        if (T && !n.toLowerCase().includes(T)) continue;
        if (seen.has(n.trim().toLowerCase())) continue;
        seen.add(n.trim().toLowerCase());
        sites.push({ name: n, code: "", postcode: "", source: "po-order" });
      }
    } catch {}
    // Attach known round-trip mileage from the site-mileage register.
    try {
      const keys = [...new Set(sites.map(s => normKey(s.name)).filter(Boolean))];
      if (keys.length) {
        const ph = keys.map(() => "?").join(",");
        const { results: mrows } = await env.DB.prepare(
          `SELECT key, miles FROM site_miles WHERE tenant_id=? AND key IN (${ph})`).bind(tid, ...keys).all();
        const mmap = {}; for (const r of mrows || []) if (r.miles != null) mmap[r.key] = r.miles;
        for (const s of sites) { const m = mmap[normKey(s.name)]; if (m != null) s.miles = m; }
      }
    } catch {}
    return json({ ok: true, sites }, {}, env, request);
  }

  // ── GET /ts/po-status — is the PO_DB binding live, what did we find? ──────
  // Full diagnostic for the admin Settings modal: binding present, which
  // table/shape was recognised, a few sample sites — and when nothing was
  // recognised, the PO database's tables + columns so the problem is visible.
  if (sub === "/po-status" && method === "GET") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const m = await poDiscover(env);
    const out = { ok: true, build: "w9", bound: !!env.PO_DB, discovered: null, samples: [], tables: PO_TABLES || [] };
    if (m) {
      out.discovered = { mode: m.mode, table: m.table, nameCol: m.nameCol || null, pcCol: m.pcCol || null,
        jobCol: m.jobCol || null, jsonCol: m.jsonCol || null, blobKey: m.blobKey || null };
      out.samples = (await poSiteRows(env, "", 5)).map(s => s.name + (s.pc ? " (" + s.pc + ")" : ""));
    }
    const om = await poOrderDiscover(env);
    if (om) {
      const names = await poOrderSiteNames(env);
      out.orderSites = { table: om.table, mode: om.mode, count: names.length, samples: names.slice(0, 3) };
    }
    return json(out, {}, env, request);
  }

  // ── GET /ts/job-search?q= — REAL SLA jobs (with ids) for the per-job hours
  // picker on the timesheet. Known jobs only — every result carries a job id so
  // the hours can be costed. No free text.
  if (sub === "/job-search" && method === "GET") {
    const term = String(q.get("q") || "").trim();
    if (term.length < 2) return json({ ok: true, jobs: [] }, {}, env, request);
    const like = "%" + term.replace(/[%_]/g, "") + "%";
    const out = [];
    try {
      const { results } = await env.DB.prepare(
        "SELECT id, helpdesk_ref, site_code, status, data FROM sla_jobs WHERE tenant_id=? AND (helpdesk_ref LIKE ? OR description LIKE ? OR site_code LIKE ? OR data LIKE ?) AND (status IS NULL OR status!='Cancelled') ORDER BY updated_at DESC LIMIT 12"
      ).bind(tid, like, like, like, like).all();
      for (const r of results || []) {
        let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {}
        const ref = r.helpdesk_ref || d.helpdeskRef || r.id;
        const site = d.siteName || r.site_code || "";
        out.push({ id: r.id, ref, site, status: r.status || "",
          label: ref + (site ? " — " + site : "") + (d.description ? " · " + String(d.description).slice(0, 40) : "") });
      }
    } catch {}
    return json({ ok: true, jobs: out }, {}, env, request);
  }

  // ── GET /ts/jobs — suggestions for the "job(s)" box ───────────────────────
  // Two sources, both already in the portal D1: project job numbers on sites
  // (the same list the PO system mirrors), and open live SLA jobs.
  if (sub === "/jobs" && method === "GET") {
    const term = String(q.get("q") || "").trim();
    if (term.length < 2) return json({ ok: true, jobs: [] }, {}, env, request);
    const like = "%" + term.replace(/[%_]/g, "") + "%";
    // Each source gets RESERVED seats in the dropdown so a busy source can
    // never crowd another out (a bug once hid every PO suggestion behind 16
    // SLA/portal matches). Errors per source are kept for the debug view.
    const sla = [], project = [], po = [], errs = {};
    const nameRef = s => String(s || "").replace(/\s*,\s*/g, " – ").trim();
    try {
      const { results } = await env.DB.prepare(
        "SELECT helpdesk_ref, description, status FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref IS NOT NULL AND helpdesk_ref!='' AND status NOT IN ('Complete','Closed') AND (helpdesk_ref LIKE ? OR description LIKE ?) ORDER BY raised_at DESC LIMIT 8"
      ).bind(tid, like, like).all();
      for (const r of results || []) sla.push({ ref: r.helpdesk_ref, label: r.helpdesk_ref + " — " + String(r.description || "").slice(0, 48), kind: "sla" });
    } catch (e) { errs.sla = String(e && e.message || e); }
    // Engineers are "on" a PLACE as often as a numbered job, so site-name
    // matches suggest too: the ref inserted is the job number when the site
    // has one, otherwise the site name itself (commas softened so the
    // comma-separated jobs box doesn't split it).
    try {
      let results;
      try {
        ({ results } = await env.DB.prepare(
          "SELECT job_number, site_name, client, postcode, archived FROM sites WHERE tenant_id=? AND active=1 AND (job_number LIKE ? OR site_name LIKE ?) ORDER BY archived, site_name LIMIT 8"
        ).bind(tid, like, like).all());
      } catch {
        ({ results } = await env.DB.prepare(
          "SELECT job_number, site_name, client, postcode FROM sites WHERE tenant_id=? AND active=1 AND (job_number LIKE ? OR site_name LIKE ?) ORDER BY site_name LIMIT 8"
        ).bind(tid, like, like).all());
      }
      for (const r of results || []) {
        const hasJob = r.job_number != null && r.job_number !== "";
        const name = r.site_name || r.client || "site";
        project.push({ ref: hasJob ? String(r.job_number) : nameRef(name),
          label: (hasJob ? r.job_number + " — " : "") + name, kind: "project",
          site: name, postcode: (r.postcode || "").replace(/\*+$/, ""),
          ...(r.archived ? { archived: true } : {}) });
      }
    } catch (e) { errs.project = String(e && e.message || e); }
    // PO-system sites (PO_DB binding) — sites table AND names typed on POs.
    const seen = new Set([...sla, ...project].map(j => String(j.ref).toLowerCase()));
    try {
      for (const r of await poSiteRows(env, term, 8)) {
        const ref = (r.job != null && r.job !== "") ? String(r.job) : nameRef(r.name);
        if (!ref || seen.has(ref.toLowerCase())) continue;
        seen.add(ref.toLowerCase());
        po.push({ ref, label: ((r.job != null && r.job !== "") ? r.job + " — " : "") + String(r.name || "PO site").slice(0, 48), kind: "po",
          site: String(r.name || ""), postcode: String(r.pc || "").toUpperCase() });
      }
    } catch (e) { errs.poSites = String(e && e.message || e); }
    try {
      const T2 = term.toLowerCase();
      for (const n of await poOrderSiteNames(env)) {
        if (po.length >= 8) break;
        if (!n.toLowerCase().includes(T2)) continue;
        const ref = nameRef(n);
        if (!ref || seen.has(ref.toLowerCase())) continue;
        seen.add(ref.toLowerCase());
        po.push({ ref, label: n.slice(0, 60), kind: "po-order", site: n });
      }
    } catch (e) { errs.poOrders = String(e && e.message || e); }
    // Reserved seats: PO 4 · SLA 3 · portal 3, spare seats shared out after.
    const jobs = [...po.slice(0, 4), ...sla.slice(0, 3), ...project.slice(0, 3)];
    const spare = [...po.slice(4), ...sla.slice(3), ...project.slice(3)];
    for (const j of spare) { if (jobs.length >= 10) break; jobs.push(j); }
    // Exact/prefix matches float to the top (stable within each source).
    const T = term.toLowerCase();
    jobs.sort((a, b) => {
      const pa = String(a.ref).toLowerCase().startsWith(T) ? 0 : 1;
      const pb = String(b.ref).toLowerCase().startsWith(T) ? 0 : 1;
      return pa - pb;
    });
    const out = jobs.slice(0, 10);
    // ?debug=1 (admin): per-source counts + any swallowed errors, so "source X
    // stopped suggesting" is diagnosable from a phone.
    if (q.get("debug") === "1" && await isTsAdmin(env, tid, sess)) {
      return json({ ok: true, build: "w6", counts: { sla: sla.length, project: project.length, po: po.length },
        errors: errs, jobs: out }, {}, env, request);
    }
    // Attach known round-trip mileage so picking a site can auto-add the claim.
    try {
      const keys = [...new Set(out.map(j => normKey(j.site)).filter(Boolean))];
      if (keys.length) {
        const ph = keys.map(() => "?").join(",");
        const { results: mrows } = await env.DB.prepare(
          `SELECT key, miles FROM site_miles WHERE tenant_id=? AND key IN (${ph})`).bind(tid, ...keys).all();
        const mmap = {}; for (const r of mrows || []) if (r.miles != null) mmap[r.key] = r.miles;
        for (const j of out) { const m = mmap[normKey(j.site)]; if (m != null) j.miles = m; }
      }
    } catch {}
    return json({ ok: true, jobs: out }, {}, env, request);
  }

  // ── Site-mileage register (known round-trip miles per site) ───────────────
  // GET  /ts/miles?name=X          any session: one site's saved miles
  // GET  /ts/miles?all=1[&q=]      admin: full merged list (portal + saved)
  // POST /ts/miles                 admin: { entries:[{name,postcode,miles}], delete:[names] }
  // POST /ts/miles/autofill        admin: estimate missing portal sites from
  //                                the base postcode, 25 per call (loops)
  if (sub === "/miles" && method === "GET") {
    const name = q.get("name");
    if (name != null) {
      const row = await env.DB.prepare("SELECT miles FROM site_miles WHERE tenant_id=? AND key=?").bind(tid, normKey(name)).first();
      return json({ ok: true, miles: row && row.miles != null ? row.miles : null }, {}, env, request);
    }
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const { results: saved } = await env.DB.prepare("SELECT key, name, postcode, miles FROM site_miles WHERE tenant_id=?").bind(tid).all();
    const byKey = {}; for (const r of saved || []) byKey[r.key] = { name: r.name || r.key, postcode: r.postcode || "", miles: r.miles, saved: true };
    const { results: portal } = await env.DB.prepare(
      "SELECT site_name, postcode FROM sites WHERE tenant_id=? AND active=1 AND site_name IS NOT NULL AND site_name!=''").bind(tid).all();
    for (const r of portal || []) {
      const k = normKey(r.site_name);
      if (!byKey[k]) byKey[k] = { name: r.site_name, postcode: (r.postcode || "").replace(/\*+$/, ""), miles: null, saved: false };
      else if (!byKey[k].postcode) byKey[k].postcode = (r.postcode || "").replace(/\*+$/, "");
    }
    let list = Object.values(byKey).sort((a, b) => a.name.localeCompare(b.name));
    const term = String(q.get("q") || "").trim().toLowerCase();
    if (term) list = list.filter(s => s.name.toLowerCase().includes(term) || (s.postcode || "").toLowerCase().includes(term));
    return json({ ok: true, sites: list, missing: list.filter(s => s.miles == null && s.postcode).length }, {}, env, request);
  }
  if (sub === "/miles" && method === "POST") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const now = new Date().toISOString();
    let saved = 0;
    for (const e of (Array.isArray(b.entries) ? b.entries : []).slice(0, 200)) {
      const key = normKey(e && e.name);
      if (!key) continue;
      const miles = parseFloat(e.miles);
      if (!isFinite(miles) || miles < 0 || miles > 2000) {
        await env.DB.prepare("DELETE FROM site_miles WHERE tenant_id=? AND key=?").bind(tid, key).run();
        continue;   // blank/invalid miles = remove the saved value
      }
      await env.DB.prepare(
        "INSERT INTO site_miles (tenant_id, key, name, postcode, miles, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id, key) DO UPDATE SET name=excluded.name, postcode=excluded.postcode, miles=excluded.miles, updated_at=excluded.updated_at"
      ).bind(tid, key, String(e.name).trim().slice(0, 120), String(e.postcode || "").toUpperCase().slice(0, 10), round1(miles), now).run();
      saved++;
    }
    for (const n of (Array.isArray(b.delete) ? b.delete : []).slice(0, 200)) {
      await env.DB.prepare("DELETE FROM site_miles WHERE tenant_id=? AND key=?").bind(tid, normKey(n)).run();
    }
    return json({ ok: true, saved }, {}, env, request);
  }
  if (sub === "/miles/autofill" && method === "POST") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const base = await lookupPostcode(cfg.defaults.basePostcode || "PO15 5RQ");
    if (!base) return error("Base postcode " + (cfg.defaults.basePostcode || "PO15 5RQ") + " couldn't be found.", 400, env, request);
    const { results: portal } = await env.DB.prepare(
      "SELECT site_name, postcode FROM sites WHERE tenant_id=? AND active=1 AND site_name IS NOT NULL AND site_name!='' AND postcode IS NOT NULL AND postcode!=''").bind(tid).all();
    const { results: saved } = await env.DB.prepare("SELECT key FROM site_miles WHERE tenant_id=?").bind(tid).all();
    const have = new Set((saved || []).map(r => r.key));
    const todo = (portal || []).filter(r => !have.has(normKey(r.site_name)));
    const batch = todo.slice(0, 25);   // stay well under the per-request fetch cap
    const now = new Date().toISOString();
    let done = 0, failed = 0;
    for (const r of batch) {
      const pc = String(r.postcode).replace(/\*+$/, "");
      const to = await lookupPostcode(pc).catch(() => null);
      if (!to) { failed++; have.add(normKey(r.site_name)); continue; }
      const roundTrip = round1(haversineMiles(base, to) * ROAD_FACTOR * 2);
      await env.DB.prepare(
        "INSERT INTO site_miles (tenant_id, key, name, postcode, miles, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id, key) DO UPDATE SET miles=excluded.miles, updated_at=excluded.updated_at"
      ).bind(tid, normKey(r.site_name), r.site_name, pc.toUpperCase(), roundTrip, now).run();
      done++;
    }
    return json({ ok: true, done, failed, remaining: Math.max(0, todo.length - batch.length) }, {}, env, request);
  }

  // ── GET /ts/mileage — estimated road miles between two postcodes ──────────
  if (sub === "/mileage" && method === "GET") {
    const from = q.get("from"), to = q.get("to");
    if (!from || !to) return error("from and to postcodes required", 400, env, request);
    const [a, b] = await Promise.all([lookupPostcode(from), lookupPostcode(to)]);
    if (!a) return error("Couldn't find postcode " + String(from).toUpperCase(), 404, env, request);
    if (!b) return error("Couldn't find postcode " + String(to).toUpperCase(), 404, env, request);
    const oneWay = round1(haversineMiles(a, b) * ROAD_FACTOR);
    return json({ ok: true, from: a.pc, to: b.pc, oneWay, roundTrip: round1(oneWay * 2) }, {}, env, request);
  }

  // ── Invoices ──────────────────────────────────────────────────────────────
  if (sub === "/invoice/next" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const next = parseInt(b.next, 10);
    if (!next || next < 1 || next > 99999999) return error("Send a whole number, e.g. { next: 100 }", 400, env, request);
    const row = await env.DB.prepare("SELECT MAX(number) AS m FROM eng_invoices WHERE tenant_id=? AND username=?").bind(tid, me).first();
    if (row && row.m != null && next <= Number(row.m))
      return error("Your invoices are already up to number " + row.m + " — the next number must be higher.", 400, env, request);
    (cfg.byUser[me] || (cfg.byUser[me] = {})).nextNumber = next;
    await saveCfg(env, tid, cfg);
    return json({ ok: true, next }, {}, env, request);
  }

  if (sub === "/invoice" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!isDateStr(b.week)) return error("week required", 400, env, request);
    const monday = mondayOf(b.week);
    const u = await userRow(env, tid, me);
    if (!isSelfEmployed(u)) return error("Invoices are only for self-employed engineers.", 403, env, request);
    const existing = await invoiceFor(env, tid, me, monday);
    if (existing) return error("Invoice " + existing.number + " already exists for this week.", 409, env, request);
    if (officeWeek(monday)) {
      // The office entered this week: the invoice is made from the hours a
      // director APPROVED in Daily Labour — every figure is the approved one.
      const r = await createApprovedInvoice(env, tid, me, monday);
      if (!r.ok) return error(r.error, r.status || 400, env, request);
      return json({ ok: true, number: r.number, total: r.total, url: await signedFileUrl(env, url.origin, "/ts/invoice-file", r.key) }, {}, env, request);
    }
    // A pay rate is NEVER taken from the person's own request — it decides what
    // they are paid. Rates are set by a director.
    const eff = effectiveCfg(cfg, u);
    if (!eff.rate) return error("No pay rate is set for you yet — ask the office to add it, then send your invoice.", 400, env, request);
    const { days } = await loadWeek(env, tid, me, monday);
    const amInv = await applyAutoMileage(env, tid, me, monday, days, eff, cfg.defaults.basePostcode);
    const daysEff = amInv.days;
    const totals = weekTotals(daysEff, eff);
    if (!totals.daysWorked && !totals.miles) return error("Nothing on this week's timesheet yet — save your times first.", 400, env, request);
    const number = await nextInvoiceNumber(env, tid, me, eff);
    const pdf = buildInvoicePdf({ number, name: displayName(u), details: eff.details,
      company: cfg.defaults.company, monday, days: daysEff, eff, totals });
    const key = `${INV_PREFIX(tid)}${encodeURIComponent(me)}/INV-${number}-${monday}.pdf`;
    await env.JOB_FILES.put(key, pdf, { httpMetadata: { contentType: "application/pdf" },
      customMetadata: { by: me, number: String(number), week: monday, at: new Date().toISOString() } });
    await env.DB.prepare(
      "INSERT INTO eng_invoices (tenant_id, username, number, week, hours, miles, labour, mileage, total, r2_key, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(tid, me, number, monday, totals.hours, totals.miles, totals.labour, totals.mileagePay, totals.total, key, new Date().toISOString()).run();
    return json({ ok: true, number, total: totals.total,
      url: await signedFileUrl(env, url.origin, "/ts/invoice-file", key) }, {}, env, request);
  }

  if (sub === "/invoices" && method === "GET") {
    const admin = await isTsAdmin(env, tid, sess);
    const who = q.get("u");
    let stmt;
    if (who && admin && who !== "all") stmt = env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND username=? ORDER BY at DESC LIMIT 200").bind(tid, who);
    else if (who === "all" && admin) stmt = env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? ORDER BY at DESC LIMIT 400").bind(tid);
    else stmt = env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND username=? ORDER BY at DESC LIMIT 200").bind(tid, me);
    const { results } = await stmt.all();
    const invoices = [];
    for (const r of results || []) invoices.push({
      id: r.id, username: r.username, number: r.number, week: r.week, hours: r.hours, miles: r.miles,
      labour: r.labour, mileage: r.mileage, total: r.total, at: r.at,
      url: await signedFileUrl(env, url.origin, "/ts/invoice-file", r.r2_key) });
    return json({ ok: true, invoices }, {}, env, request);
  }

  if (sub === "/invoice/delete" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const row = await env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND id=?").bind(tid, Number(b.id)).first();
    if (!row) return error("Invoice not found", 404, env, request);
    // The office can delete anyone's; a self-employed engineer can delete their
    // OWN (frees the week + the invoice number to regenerate).
    const admin = await isTsAdmin(env, tid, sess);
    if (!admin && row.username !== me) return error("You can only delete your own invoices.", 403, env, request);
    // Already with accounts: a second one under the same number could be paid twice.
    if (!admin && row.emailed_at) return error("That invoice has already gone to accounts — ask the office if it needs changing.", 409, env, request);
    await env.DB.prepare("DELETE FROM eng_invoices WHERE tenant_id=? AND id=?").bind(tid, row.id).run();
    try { await env.JOB_FILES.delete(row.r2_key); } catch {}
    return json({ ok: true, deleted: row.number, username: row.username }, {}, env, request);
  }

  // ── Email the outstanding invoices to accounts NOW (admin) ───────────────
  // The weekly cron normally does this on the set day/time; this forwards every
  // not-yet-emailed invoice on demand (via Microsoft 365, Resend fallback).
  if (sub === "/invoice/send-now" && method === "POST") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const opts = {};
    if (b.week && isDateStr(b.week)) { opts.week = b.week; if (b.force === false) opts.force = false; }
    const r = await forwardPendingInvoices(env, tid, opts);
    return json({ ok: true, ...r }, {}, env, request);
  }

  // ── Fleet cross-check (AI verify entered hours vs telematics van data) ────
  // POST /ts/verify  {week, vans:[{reg,driver,driveMins}], scores:{REG:score}}
  //   (vans + scores are parsed client-side from the uploaded trip export + PDF)
  // GET  /ts/verify?week=   → the stored verification for the overview.
  if (sub === "/verify" && method === "POST") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const b = await request.json().catch(() => ({}));
    if (!isDateStr(b.week)) return error("week required", 400, env, request);
    const monday = mondayOf(b.week);
    const vans = Array.isArray(b.vans) ? b.vans : [];
    const scores = (b.scores && typeof b.scores === "object") ? b.scores : {};
    const r1 = n => Math.round(n * 10) / 10;
    const vanByReg = {};
    for (const v of vans) {
      const k = normReg(v && v.reg); if (!k) continue;
      const days = (v && v.days && typeof v.days === "object") ? v.days : {};
      vanByReg[k] = { reg: v.reg, driver: (v && v.driver) || "", driveMins: Math.round(parseFloat(v && v.driveMins) || 0), trips: Math.round(parseFloat(v && v.trips) || 0), days };
    }
    const scoreByReg = {}; for (const [r, s] of Object.entries(scores)) { const k = normReg(r); if (k && s != null && s !== "") scoreByReg[k] = Math.round(parseFloat(s)); }
    const { results: users } = await env.DB.prepare("SELECT username, first_name, last_name, vehicle_assigned FROM users WHERE tenant_id=? AND status='Active'").bind(tid).all();
    const week = weekDays(monday);
    const engineers = [];
    for (const u of users || []) {
      if (!(await hasEngTimesheet(env, tid, u.username))) continue;
      const reg = u.vehicle_assigned || "";
      const rk = normReg(reg);
      const van = vanByReg[rk] || null;
      const { days } = await loadWeek(env, tid, u.username, monday);
      const meta = await jobMetaFor(env, tid, days);   // jobId → {ref, site}
      let total = 0, weekSpan = 0;
      const dayLog = week.map(dt => {
        const d = days[dt] || {}; const jh = d.jobHours || {};
        let h = 0; const jobs = [];
        for (const [jid, hv] of Object.entries(jh)) { const hh = parseFloat(hv) || 0; if (hh > 0) { h += hh; jobs.push({ ref: (meta[jid] && meta[jid].ref) || jid, site: (meta[jid] && meta[jid].site) || "", postcode: (meta[jid] && meta[jid].postcode) || "", place: (meta[jid] && meta[jid].place) || "", entered: Math.round(hh * 100) / 100 }); } }
        if (d.leaveHours) h += parseFloat(d.leaveHours) || 0;
        h = Math.round(h * 100) / 100; total += h;
        const vd = van && van.days ? van.days[dt] : null;
        const moved = !!(vd && (vd.span > 0 || (vd.drive || 0) > 0));
        if (moved) weekSpan += (vd.span || 0);
        return { date: dt, entered: h, moved, jobs,
          vanStart: vd ? (vd.s || "") : "", vanEnd: vd ? (vd.e || "") : "",
          spanH: moved ? r1(vd.span / 60) : null, driveH: (vd && vd.drive) ? r1(vd.drive / 60) : null,
          locs: (vd && Array.isArray(vd.locs)) ? vd.locs.slice(0, 6) : [],
          trips: (vd && Array.isArray(vd.trips_detail)) ? vd.trips_detail : [] };
      });
      total = Math.round(total * 100) / 100;
      if (total === 0 && !van) continue;   // nothing to check
      engineers.push({ username: u.username, name: displayName(u), reg,
        driveMins: van ? van.driveMins : null, weekSpanH: r1(weekSpan / 60),
        score: scoreByReg[rk] != null ? scoreByReg[rk] : null, total, dayLog });
    }
    // Pool / unassigned vans that moved (per-day), for switch reconciliation.
    const usedRegs = new Set(engineers.map(e => normReg(e.reg)).filter(Boolean));
    const poolVans = Object.values(vanByReg).filter(v => !usedRegs.has(normReg(v.reg)) && v.driveMins > 0).map(v => ({
      reg: v.reg, driver: v.driver, driveMins: v.driveMins, score: scoreByReg[normReg(v.reg)] ?? null,
      days: Object.fromEntries(week.filter(dt => v.days[dt] && (v.days[dt].span > 0 || (v.days[dt].drive || 0) > 0)).map(dt => [dt, { s: v.days[dt].s, e: v.days[dt].e, locs: (v.days[dt].locs || []).slice(0, 4) }]))
    }));
    // Per-engineer AI: attribute trips to jobs (travel-to = that site; drive home
    // → last job), ignore fuel/quick stops, suggest per-job hours. Capped so a
    // huge team can't run away with AI cost.
    let aiErr = null;
    const byUser = {};
    // Run the per-engineer AI checks in parallel (bounded) so a whole team's run
    // stays inside the request window.
    const aiResults = await Promise.all(engineers.slice(0, 30).map(async e => ({ e, ai: await tsVerifyEngineerAI(env, e, monday, poolVans) })));
    for (const { e, ai } of aiResults) {
      if (ai.error) aiErr = ai.error;
      // The verdict + red/amber flags come from the deterministic hours-vs-van
      // check, so a site name the tracker doesn't label can never create a flag.
      const det = tsDeterministicVerdict(e);
      const aiByDate = {}; for (const dd of (ai.days || [])) if (dd && dd.date) aiByDate[dd.date] = dd;
      // Merge AI per-job suggestions back on — but ONLY on days the deterministic
      // check actually flagged, so a fine day never shows a contradicting "should
      // be less" suggestion off the back of name-matching.
      const dayLog = e.dayLog.map(d => {
        const dayFlagged = det.byDate[d.date] && det.byDate[d.date] !== "ok";
        const ad = aiByDate[d.date] || {}; const sByRef = {};
        for (const j of (ad.jobs || [])) if (j && j.ref) sByRef[String(j.ref).toLowerCase()] = j;
        const jobs = d.jobs.map(j => {
          const s = dayFlagged ? (sByRef[String(j.ref).toLowerCase()] || {}) : {};
          return { ref: j.ref, site: j.site, entered: j.entered,
            suggested: (dayFlagged && s.suggested != null ? Math.round(s.suggested * 100) / 100 : null),
            note: dayFlagged ? (s.note || "") : "" };
        });
        // strip the bulky trip list from stored output (keep it lean)
        return { date: d.date, entered: d.entered, moved: d.moved, vanStart: d.vanStart, vanEnd: d.vanEnd, spanH: d.spanH, driveH: d.driveH, locs: d.locs, jobs };
      });
      byUser[e.username] = { name: e.name, reg: e.reg, driveMins: e.driveMins, weekSpanH: e.weekSpanH,
        score: e.score, total: e.total, dayLog,
        verdict: det.verdict, summary: det.summary, flags: det.flags };
    }
    const unassignedVans = poolVans.map(v => ({ reg: v.reg, driver: v.driver, driveMins: v.driveMins, score: v.score }));
    const rec = { at: new Date().toISOString(), by: sess.user.username, week: monday, byUser, unassignedVans, poolVans, aiError: aiErr };
    await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, VERIFY_KEY(tid, monday), JSON.stringify(rec)).run();
    return json({ ok: true, ...rec }, {}, env, request);
  }
  if (sub === "/verify" && method === "GET") {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);
    const monday = mondayOf(isDateStr(q.get("week")) ? q.get("week") : new Date().toISOString().slice(0, 10));
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(VERIFY_KEY(tid, monday)).first();
    let rec = null; try { rec = row && row.value ? JSON.parse(row.value) : null; } catch {}
    return json({ ok: true, week: monday, verify: rec }, {}, env, request);
  }

  // ── Admin ─────────────────────────────────────────────────────────────────
  if (sub.startsWith("/admin/")) {
    if (!(await isTsAdmin(env, tid, sess))) return error("Forbidden", 403, env, request);

    if (sub === "/admin/overview" && method === "GET") {
      const monday = mondayOf(isDateStr(q.get("week")) ? q.get("week") : new Date().toISOString().slice(0, 10));
      const { results: users } = await env.DB.prepare(
        "SELECT username, first_name, last_name, employment_type, profile FROM users WHERE tenant_id=? AND status='Active' ORDER BY username"
      ).bind(tid).all();
      const { results: rows } = await env.DB.prepare("SELECT username, data, at, approved_at, approved_by, admin_note FROM eng_timesheets WHERE tenant_id=? AND week=?").bind(tid, monday).all();
      const { results: invs } = await env.DB.prepare("SELECT * FROM eng_invoices WHERE tenant_id=? AND week=?").bind(tid, monday).all();
      const dataBy = {}, apprBy = {};
      for (const r of rows || []) {
        try { dataBy[r.username] = { days: JSON.parse(r.data).days || {}, at: r.at }; } catch {}
        if (r.approved_at) apprBy[r.username] = { at: r.approved_at, by: r.approved_by || "", note: r.admin_note || "" };
      }
      const invBy = {}; for (const r of invs || []) invBy[r.username] = r;
      const leaveAll = await approvedLeaveInRange(env, tid, monday, weekDays(monday)[6]);   // approved holidays this week
      // Every engineer's week is built IN PARALLEL (order preserved by map): done
      // one after another this took 6-17s on a 16-person team — over the page's
      // own timeout, so Engineer Timesheets read "Couldn't load" (9 Sep 2026).
      const out = await Promise.all((users || []).map(async u => {
        const eff = effectiveCfg(cfg, u);
        const d = dataBy[u.username] || { days: {}, at: null };
        // Job-status time capture fills gaps the engineer hasn't typed over,
        // so the admin sees captured days even before the engineer opens
        // their timesheet.
        let autoWhere = null;
        try {
          const auto = await jobTimeAuto(env, tid, u.username, monday, { homePostcode: eff.homePostcode });
          autoWhere = {};
          for (const [date, a] of Object.entries(auto)) {
            const before = d.days[date] || {};
            // Times the engineer typed over the ones their day recorded (≥5 min out).
            const off = (x, y) => { const m1 = toMin(x), m2 = toMin(y); return m1 != null && m2 != null && Math.abs(m1 - m2) >= 5; };
            const changed = (a.start && off(before.start, a.start)) || (a.finish && off(before.finish, a.finish));
            autoWhere[date] = { ...(a.where || {}), homeMins: a.homeMins || null, ...(changed ? { timesChanged: { autoStart: a.start || "", autoFinish: a.finish || "" } } : {}) };
            const day = d.days[date] = d.days[date] || {};
            if (!day.start && a.start) day.start = a.start;
            if (!day.finish && a.finish) day.finish = a.finish;
            const have = String(day.jobs || "").toLowerCase();
            const extra = a.jobs.map(j => j.ref).filter(rf => !have.includes(String(rf).toLowerCase()));
            if (extra.length) day.jobs = [day.jobs, extra.join(", ")].filter(Boolean).join(", ");
          }
        } catch {}
        const inv = invBy[u.username];
        // Door-to-door mileage for fuel-paid self-employed staff (else unchanged).
        const am = await applyAutoMileage(env, tid, u.username, monday, d.days, eff, cfg.defaults.basePostcode);
        const daysEff = am.days;
        const perDay = {};
        for (const [date, day] of Object.entries(daysEff)) perDay[date] = { ...dayCalc(day, eff), start: day.start, finish: day.finish, jobs: day.jobs, note: day.note, jobHours: day.jobHours || {}, mileage: day.mileage || [], leaveHours: day.leaveHours != null ? day.leaveHours : null, where: (autoWhere && autoWhere[date]) || null };
        const gaps = await timesheetGaps(env, tid, u.username, monday, cfg);
        return ({ username: u.username, name: displayName(u), employment: u.employment_type || "Employed",
          selfEmployed: isSelfEmployed(u), cfg: { commute: eff.commute, lunch: eff.lunch, mileage: eff.mileage, rate: eff.rate, rateType: eff.rateType, pencePerMile: eff.pencePerMile },
          days: d.days, perDay, savedAt: d.at, totals: weekTotals(daysEff, eff), autoMileage: am.auto,
          gapCount: gaps.count, gapMissing: gaps.missing, due: { at: gaps.dueAt, label: gaps.dueLabel, overdue: gaps.overdue },
          approval: apprBy[u.username] || null,
          holidays: leaveAll[u.username] || {},
          invoice: inv ? { id: inv.id, number: inv.number, total: inv.total, at: inv.at,
            url: await signedFileUrl(env, url.origin, "/ts/invoice-file", inv.r2_key) } : null });
      }));
      const bank = await bankHolidaysInRange(env, tid, monday, weekDays(monday)[6]);
      return json({ ok: true, week: monday, days: weekDays(monday), users: out, bank, officeEntered: officeWeek(monday), officeEntryFrom: entryFrom }, {}, env, request);
    }

    if (sub === "/admin/save" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      if (!b.username || !isDateStr(b.week)) return error("username and week required", 400, env, request);
      const monday = mondayOf(b.week);
      if (officeWeek(monday)) return json({ ok: false, error: OFFICE_ADMIN_MSG, officeEntered: true }, { status: 409 }, env, request);
      if (await invoiceFor(env, tid, b.username, monday))
        return error("That week is invoiced — delete the invoice first if it needs correcting.", 409, env, request);
      { const cur = await loadWeek(env, tid, b.username, monday);
        if (cur.approval) return error("This week is approved & locked — re-open it before editing.", 423, env, request); }
      const days = cleanDays(monday, b.days);
      await env.DB.prepare(
        "INSERT INTO eng_timesheets (tenant_id, week, username, data, at) VALUES (?,?,?,?,?) ON CONFLICT(tenant_id, week, username) DO UPDATE SET data=excluded.data, at=excluded.at"
      ).bind(tid, monday, b.username, JSON.stringify({ days }), new Date().toISOString()).run();
      // Materialise any admin-edited per-job hours into the labour ledger too.
      await materialiseTimesheet(env, tid, b.username, monday, days);
      return json({ ok: true }, {}, env, request);
    }

    // Approve a week → lock it for the engineer + push them a notification. The
    // office makes any edits via /admin/save first, then approves.
    if (sub === "/admin/approve" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      if (!b.username || !isDateStr(b.week)) return error("username and week required", 400, env, request);
      const monday = mondayOf(b.week);
      if (officeWeek(monday)) return json({ ok: false, error: OFFICE_ADMIN_MSG, officeEntered: true }, { status: 409 }, env, request);
      const note = String(b.note || "").slice(0, 500);
      // Every leave / bank-holiday / shutdown day must carry an admin paid-hours
      // figure before the week can be approved (so every day is fully logged).
      const cur = await loadWeek(env, tid, b.username, monday);
      const missing = await missingLeaveHours(env, tid, b.username, monday, cur.days);
      if (missing.length) return error(
        "Enter the paid hours for each leave / bank-holiday day first: " +
        missing.map(m => fmtDate(m.date) + " (" + m.label + ")").join(", "),
        400, env, request);
      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO eng_timesheets (tenant_id, week, username, data, at, approved_at, approved_by, admin_note) VALUES (?,?,?,?,?,?,?,?) " +
        "ON CONFLICT(tenant_id, week, username) DO UPDATE SET approved_at=excluded.approved_at, approved_by=excluded.approved_by, admin_note=excluded.admin_note"
      ).bind(tid, monday, b.username, JSON.stringify({ days: {} }), now, now, sess.user.username, note).run();
      ctx?.waitUntil(sendToUser(env, tid, b.username, {
        title: "Timesheet approved", body: `Your week of ${fmtDate(monday)} has been approved${note ? " — the office left a note" : ""}. Tap to view.`,
        url: "/engineer-timesheet.html?week=" + monday, tag: "ts-approved:" + monday
      }));
      return json({ ok: true, approvedAt: now, approvedBy: sess.user.username }, {}, env, request);
    }
    // Re-open an approved week so the office can correct it (engineer stays locked
    // out until it's re-approved).
    if (sub === "/admin/reopen" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      if (!b.username || !isDateStr(b.week)) return error("username and week required", 400, env, request);
      const monday = mondayOf(b.week);
      if (officeWeek(monday)) return json({ ok: false, error: OFFICE_ADMIN_MSG, officeEntered: true }, { status: 409 }, env, request);
      await env.DB.prepare("UPDATE eng_timesheets SET approved_at=NULL, approved_by=NULL WHERE tenant_id=? AND week=? AND username=?").bind(tid, monday, b.username).run();
      ctx?.waitUntil(sendToUser(env, tid, b.username, {
        title: "Timesheet re-opened", body: `Your week of ${fmtDate(monday)} has been re-opened by the office — you can edit it again.`,
        url: "/engineer-timesheet.html?week=" + monday, tag: "ts-reopened:" + monday
      }));
      return json({ ok: true }, {}, env, request);
    }

    if (sub === "/admin/config" && method === "GET") {
      const { results: users } = await env.DB.prepare(
        "SELECT username, first_name, last_name, employment_type, profile FROM users WHERE tenant_id=? AND status='Active' ORDER BY username"
      ).bind(tid).all();
      const uList = await Promise.all((users || []).map(async u => ({
        username: u.username, name: displayName(u),
        employment: u.employment_type || "Employed", selfEmployed: isSelfEmployed(u),
        reminder: (cfg.byUser && cfg.byUser[u.username] && cfg.byUser[u.username].reminder) || "",
        effReminder: await reminderModeFor(env, tid, cfg, u.username),
        effective: effectiveCfg(cfg, u) })));
      return json({ ok: true, defaults: cfg.defaults, byUser: cfg.byUser, users: uList }, {}, env, request);
    }

    if (sub === "/admin/config" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      if (b.defaults && typeof b.defaults === "object") cfg.defaults = Object.assign({ ...DEFAULTS }, cfg.defaults, b.defaults);
      if (b.byUser && typeof b.byUser === "object") {
        for (const [u, v] of Object.entries(b.byUser)) {
          if (v === null) { delete cfg.byUser[u]; continue; }
          const mine = cfg.byUser[u] || (cfg.byUser[u] = {});
          for (const k of ["commute", "lunch", "mileage", "radius"]) if (k in v) mine[k] = v[k] === true;
          for (const k of ["commuteMins", "lunchMins", "lunchThresholdH", "pencePerMile", "rate", "nextNumber", "radiusMiles", "overtimeMult", "overtimeThresholdH"]) {
            if (k in v) { const n = parseFloat(v[k]); if (isFinite(n) && n >= 0) mine[k] = n; else delete mine[k]; }
          }
          if ("rateType" in v && (v.rateType === "hour" || v.rateType === "day")) mine.rateType = v.rateType;
          if ("reminder" in v) { if (REMINDER_MODES.has(v.reminder)) mine.reminder = v.reminder; else delete mine.reminder; }
          if ("homePostcode" in v) mine.homePostcode = String(v.homePostcode || "").toUpperCase().slice(0, 10);
          if ("details" in v) mine.details = (Array.isArray(v.details) ? v.details : String(v.details || "").split(/\n/))
            .map(s => String(s).trim()).filter(Boolean).slice(0, 5);
        }
      }
      await saveCfg(env, tid, cfg);
      return json({ ok: true }, {}, env, request);
    }
  }

  return error("Unknown timesheet route: " + sub, 404, env, request);
}
