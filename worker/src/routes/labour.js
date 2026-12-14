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
const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
function londonDateOf(iso) { if (!iso) return ""; try { return londonDay(new Date(iso)); } catch { return ""; } }
function londonHM(iso) {
  if (!iso) return "";
  try {
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
    const get = t => { const x = p.find(z => z.type === t); return x ? x.value : ""; };
    const h = get("hour"), m = get("minute");
    return (h && m) ? `${h}:${m}` : "";
  } catch { return ""; }
}
// A London day maps to this UTC window (with slack so BST + a late tap still land).
function dayWindowIso(dayStr) {
  const start = Date.parse(dayStr + "T00:00:00Z") - 2 * 3600e3;
  return { startIso: new Date(start).toISOString(), endIso: new Date(start + 30 * 3600e3).toISOString() };
}
// First/last yyyy-mm-dd of a YYYY-MM month (day is a sortable string, so a range works).
function monthRange(monthStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(monthStr || "");
  const now = new Date();
  let y = m ? +m[1] : now.getUTCFullYear();
  let mo = m ? (+m[2] - 1) : now.getUTCMonth();
  if (!(mo >= 0 && mo <= 11)) { y = now.getUTCFullYear(); mo = now.getUTCMonth(); }
  const mm = String(mo + 1).padStart(2, "0");
  const dim = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return { first: `${y}-${mm}-01`, last: `${y}-${mm}-${String(dim).padStart(2, "0")}` };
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

// The 7 yyyy-mm-dd days (Mon→Sun) of the week a Monday starts.
function weekDays(weekStart) {
  const base = Date.parse(weekStart + "T12:00:00Z");
  const out = [];
  for (let i = 0; i < 7; i++) out.push(new Date(base + i * 86400e3).toISOString().slice(0, 10));
  return out;
}

// Aggregate CONFIRMED labour_days rows into one row per person (shared by the
// weekly sheet AND the range report). Only ok/matched days are paid; open/est/held
// count as `pending` (not yet signed off), off days are noted. Pay + fuel come from
// computeDay (directors-only figures). Each person keeps a perDay breakdown for CSV.
function aggregateDays(rows, cfg, rates) {
  const people = new Map();
  for (const r of rows) {
    const d = shapeDay(r);
    const lc = String(d.username || "").toLowerCase(); if (!lc) continue;
    let p = people.get(lc);
    if (!p) { p = { username: d.username, name: d.name || d.username, role: d.role || "Field", worked: 0, paidMins: 0, pay: 0, fuel: 0, miles: 0, pending: 0, leave: 0, perDay: {} }; people.set(lc, p); }
    if (d.name) p.name = d.name;
    const rule = d.payRule || cfg.payRules[d.username] || "door";
    const c = computeDay(d, rule, rates[d.username], cfg);
    if (d.status === "ok" || d.status === "matched") {
      p.worked++;
      if (c.paid != null) p.paidMins += c.paid;
      if (c.pay != null) p.pay += c.pay;
      p.fuel += c.fuel || 0; p.miles += c.miles || 0;
      p.perDay[d.day] = { status: d.status, rule, paidMins: c.paid, pay: c.pay, fuel: c.fuel || 0, miles: c.miles || 0 };
    } else if (d.status === "off") { p.leave++; p.perDay[d.day] = { status: "off" }; }
    else { p.pending++; p.perDay[d.day] = { status: d.status || "open" }; }
  }
  const sheet = [...people.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const totals = sheet.reduce((t, p) => ({
    worked: t.worked + p.worked, paidMins: t.paidMins + p.paidMins, pay: t.pay + p.pay,
    fuel: t.fuel + p.fuel, miles: t.miles + p.miles, pending: t.pending + p.pending,
  }), { worked: 0, paidMins: 0, pay: 0, fuel: 0, miles: 0, pending: 0 });
  return { sheet, totals };
}

// Build the weekly payroll sheet from CONFIRMED labour_days — one row per person.
async function buildWeekSheet(env, tid, weekStart, cfg, rates) {
  const db = tenantDB(env, tid);
  const days = weekDays(weekStart);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, days[0], days[6]).all()).results || [];
  return { days, ...aggregateDays(rows, cfg, rates) };
}

function siteKeyOf(name, code) {
  const c = String(code || "").trim();
  return c ? "c:" + c.toLowerCase() : "n:" + String(name || "").trim().toLowerCase();
}
// Job costing from CONFIRMED labour_days (NOT the live costing.js /summary — this is
// "where did the signed-off labour go"). Each confirmed day's paid time + pay + fuel is
// split across its site-stops by on-site-minutes share (a day with no on-site time lands
// in one bucket). Grouped per site AND per category, with a Monday-of-week split for the
// weekly view. Travel/lunch ride in `paid`, so they're spread across the sites pro-rata.
function buildCosting(rows, cfg, rates) {
  const sites = new Map(), cats = new Map(), weeks = new Set();
  let totMins = 0, totPay = 0, totFuel = 0, pending = 0;
  for (const r of rows) {
    const d = shapeDay(r);
    if (!(d.status === "ok" || d.status === "matched")) { if (d.status !== "off") pending++; continue; }
    const rule = d.payRule || cfg.payRules[d.username] || "door";
    const c = computeDay(d, rule, rates[d.username], cfg);
    const wk = mondayOf(d.day); weeks.add(wk);
    const paid = c.paid || 0, pay = c.pay || 0, fuel = c.fuel || 0;
    totMins += paid; totPay += pay; totFuel += fuel;
    const name = d.name || d.username;
    const stops = (Array.isArray(d.stops) ? d.stops : []).filter(s => s.kind !== "supplier");
    const siteMins = stops.map(s => { const a = toMin(s.arrive), l = toMin(s.leave); return (a != null && l != null) ? Math.max(0, l - a) : 0; });
    const totalOn = siteMins.reduce((x, y) => x + y, 0);
    let allocs;
    if (totalOn > 0) allocs = stops.map((s, i) => ({ site: s.name || "(unnamed site)", code: s.code || "", cat: s.cat || null, share: siteMins[i] / totalOn })).filter(a => a.share > 0);
    else { const s0 = stops.find(s => s.name) || {}; allocs = [{ site: s0.name || "(no site)", code: s0.code || "", cat: s0.cat || null, share: 1 }]; }
    for (const a of allocs) {
      const mins = paid * a.share, aPay = pay * a.share, aFuel = fuel * a.share, cost = aPay + aFuel;
      const key = siteKeyOf(a.site, a.code);
      let sb = sites.get(key);
      if (!sb) { sb = { site: a.site, code: a.code, mins: 0, pay: 0, fuel: 0, cost: 0, visits: 0, engineers: new Set(), catMins: {}, weeks: {} }; sites.set(key, sb); }
      sb.mins += mins; sb.pay += aPay; sb.fuel += aFuel; sb.cost += cost; sb.visits++; sb.engineers.add(name);
      const ck = a.cat || "_none"; sb.catMins[ck] = (sb.catMins[ck] || 0) + mins; sb.weeks[wk] = (sb.weeks[wk] || 0) + mins;
      let cb = cats.get(ck); if (!cb) { cb = { cat: a.cat || null, mins: 0, pay: 0, fuel: 0, cost: 0 }; cats.set(ck, cb); }
      cb.mins += mins; cb.pay += aPay; cb.fuel += aFuel; cb.cost += cost;
    }
  }
  const siteArr = [...sites.values()].map(s => {
    let domCat = null, domMin = -1, nCats = 0;
    for (const k in s.catMins) { if (k !== "_none") nCats++; if (s.catMins[k] > domMin) { domMin = s.catMins[k]; domCat = (k === "_none" ? null : k); } }
    return { site: s.site, code: s.code, cat: nCats > 1 ? "_mixed" : domCat, mins: s.mins, pay: s.pay, fuel: s.fuel, cost: s.cost, visits: s.visits, engineers: [...s.engineers].sort(), weeks: s.weeks };
  }).sort((a, b) => b.cost - a.cost || b.mins - a.mins);
  const catArr = [...cats.values()].sort((a, b) => b.cost - a.cost || b.mins - a.mins);
  return { sites: siteArr, cats: catArr, weeks: [...weeks].sort(), totals: { mins: totMins, pay: totPay, fuel: totFuel, cost: totPay + totFuel }, pending };
}

// Every active (non-client) user — the pool for the roster, suggestions, the
// "add anyone" picker, and the name→username map (segments/jobs use varied forms).
async function listAllActive(env, tid) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT username, first_name, last_name, status, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  const out = [];
  for (const r of rows) {
    if (String(r.status || "Active").toLowerCase() === "disabled") continue;
    let prof = {}; try { prof = JSON.parse(r.profile || "{}") || {}; } catch {}
    const staffType = prof.staffType || "field";
    if (staffType === "client") continue;
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ") || r.username;
    out.push({ username: r.username, name, role: staffType === "office" ? "Office" : "Field", staffType });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
function nameMapFrom(all) {
  const m = {};
  for (const u of all) { m[normId(u.username)] = u.username; if (u.name) m[normId(u.name)] = u.username; }
  return m;
}

/* ── Auto work-category — the Job-costing bucket a stop falls in ──────────────
   Jamie's rule: "Monthly is the same thing as reactive" — there is NO planned-vs-
   reactive distinction to guess, so every stop's category is derived straight from
   the SITE's client + the linked job's own flags. The office never picks it by hand
   (the dropdown stays only as an override):
     project   ← a P-number site / `projects` client / job.projectId
     compliance← an EM / PAT / EICR / pump job (job flags)
     coopM     ← Southern Co-op shop side: retail · cobra · wenzels
     elsM      ← Co-op funeralcare: els · els_private
     reactive  ← everything else (chapplins · fbc · generic site · unknown)         */
const COOP_CLIENTS = new Set(["retail", "cobra", "wenzels"]);
const ELS_CLIENTS = new Set(["els", "els_private"]);
function numKey(code) { const c = String(code || "").trim(); return /^\d+$/.test(c) ? String(Number(c)) : ""; }
function workCatFor(code, name, flags, byCode, byName) {
  const c = String(code || "").trim();
  if (/^p\d/i.test(c)) return "project";
  if (flags) {
    if (flags.projectId) return "project";
    if (flags.emTest || flags.pat || flags.elecTest || flags.pumpMaintenance) return "compliance";
  }
  let client = byCode.get(c) || byCode.get(numKey(c)) || byName.get(String(name || "").trim().toLowerCase()) || "";
  client = String(client).toLowerCase();
  if (client === "projects") return "project";
  if (COOP_CLIENTS.has(client)) return "coopM";
  if (ELS_CLIENTS.has(client)) return "elsM";
  return "reactive";
}
async function loadSiteClients(env, tid) {
  const db = tenantDB(env, tid);
  const byCode = new Map(), byName = new Map();
  try {
    const rows = (await db.prepare("SELECT site_number, site_name, client FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0").bind(tid).all()).results || [];
    for (const r of rows) {
      const cl = r.client || "";
      const code = String(r.site_number || "").trim();
      if (code) { byCode.set(code, cl); const nk = numKey(code); if (nk) byCode.set(nk, cl); }
      if (r.site_name) byName.set(String(r.site_name).trim().toLowerCase(), cl);
    }
  } catch {}
  return { byCode, byName };
}
// Job flags (project / cert) keyed by BOTH job id and helpdesk_ref, for the stops'
// jobId/ref — so a tapped or picked cert job buckets as `compliance`.
async function loadJobFlags(env, tid, ids, refs) {
  const out = new Map();
  const idList = [...new Set((ids || []).map(x => String(x || "").trim()).filter(Boolean))];
  const refList = [...new Set((refs || []).map(x => String(x || "").trim()).filter(Boolean))];
  if (!idList.length && !refList.length) return out;
  const db = tenantDB(env, tid);
  const flagsOf = data => { let d = {}; try { d = JSON.parse(data || "{}") || {}; } catch {} return { projectId: d.projectId || null, emTest: !!d.emTest, pat: !!d.pat, elecTest: !!d.elecTest, pumpMaintenance: !!d.pumpMaintenance }; };
  const run = async (col, vals) => {
    for (let i = 0; i < vals.length; i += 90) {
      const chunk = vals.slice(i, i + 90); if (!chunk.length) continue;
      const ph = chunk.map(() => "?").join(",");
      try {
        const rows = (await db.prepare(`SELECT id, helpdesk_ref, data FROM sla_jobs WHERE tenant_id=? AND ${col} IN (${ph})`).bind(tid, ...chunk).all()).results || [];
        for (const r of rows) { const f = flagsOf(r.data); if (r.id) out.set(String(r.id), f); if (r.helpdesk_ref) out.set(String(r.helpdesk_ref), f); }
      } catch {}
    }
  };
  await run("id", idList);
  await run("helpdesk_ref", refList);
  return out;
}
// Fill any SITE stop whose category is blank, from its site + linked job. Only
// touches `null` cats, so an office override is never overwritten.
async function autoCategoriseStops(env, tid, stopLists) {
  const stops = [];
  for (const list of stopLists) for (const s of (list || [])) if (s && s.kind !== "supplier") stops.push(s);
  if (!stops.some(s => !s.cat)) return;
  const { byCode, byName } = await loadSiteClients(env, tid);
  const ids = [], refs = [];
  for (const s of stops) { if (s.jobId) ids.push(s.jobId); if (s.ref) refs.push(s.ref); }
  const flags = await loadJobFlags(env, tid, ids, refs);
  for (const s of stops) {
    if (s.cat) continue;
    const f = (s.jobId && flags.get(String(s.jobId))) || (s.ref && flags.get(String(s.ref))) || null;
    s.cat = workCatFor(s.code, s.name, f, byCode, byName);
  }
}

// Who WORKED on `dayStr`, from job-app status taps (job_time_segments — keyed by
// the portal username). Returns a Map(lcUsername → {username, stops[], first, last}).
// On-site segments become stops; a finish left open on a PAST day is BLANK (never
// invented — the office enters it). Same-site adjacent segments (≤30m gap) merge.
async function segmentsByDay(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows = [];
  try {
    rows = (await db.prepare("SELECT username, site, job_ref, started_at, ended_at, kind FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<? ORDER BY started_at")
      .bind(tid, startIso, endIso).all()).results || [];
  } catch {}
  const by = new Map();
  for (const s of rows) {
    if (londonDateOf(s.started_at) !== dayStr) continue;
    const lc = String(s.username || "").toLowerCase(); if (!lc) continue;
    if (!by.has(lc)) by.set(lc, { username: s.username, stops: [], first: "", last: "" });
    const g = by.get(lc);
    const sh = londonHM(s.started_at);
    if (sh && (!g.first || sh < g.first)) g.first = sh;
    if (String(s.kind || "onsite") === "travel") continue; // travel legs = the fuel layer (next)
    const leave = s.ended_at ? londonHM(s.ended_at) : "";
    if (leave && leave > g.last) g.last = leave;
    const site = String(s.site || "").trim();
    const prev = g.stops[g.stops.length - 1];
    const adjacent = prev && prev.name === site && (!prev.leave || (leave && toMin(leave) - toMin(prev.leave) <= 30));
    if (adjacent) { if (leave) prev.leave = leave; }
    else g.stops.push({ kind: "site", name: site, code: "", cat: null, ref: s.job_ref || "", arrive: sh, leave, legMi: 0, legMin: 0, siteLog: false });
  }
  return by;
}

// Who was BOOKED on `dayStr` (scheduled SLA jobs). Map(lcUsername → [{code,name,time}]).
async function bookedByDay(env, tid, dayStr, nameMap) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows = [];
  try {
    rows = (await db.prepare("SELECT id, assigned_to, site_code, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?")
      .bind(tid, startIso, endIso).all()).results || [];
  } catch {}
  const by = new Map();
  for (const r of rows) {
    if (londonDateOf(r.scheduled_at) !== dayStr) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
    const siteName = data.siteName || r.site_code || "";
    for (const e of engs) {
      const u = nameMap[normId(e)]; if (!u) continue;
      let when = r.scheduled_at;
      try { const es = data.engSchedule && data.engSchedule[normId(e)]; if (es && es.scheduledAt) when = es.scheduledAt; } catch {}
      const lc = u.toLowerCase();
      if (!by.has(lc)) by.set(lc, []);
      by.get(lc).push({ code: r.site_code || "", name: siteName, time: londonHM(when), jobId: r.id });
    }
  }
  return by;
}

// Usernames that worked (taps) or were booked anywhere in [fromStr, toStr] — for
// the greyed "worked this week" suggestions. Map(lcUsername → "worked"|"booked").
async function workedOrBookedRange(env, tid, fromStr, toStr, nameMap) {
  const db = tenantDB(env, tid);
  const { startIso } = dayWindowIso(fromStr); const { endIso } = dayWindowIso(toStr);
  const out = new Map();
  try {
    const r = (await db.prepare("SELECT DISTINCT username FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) { const lc = String(x.username || "").toLowerCase(); if (lc) out.set(lc, "worked"); }
  } catch {}
  try {
    const r = (await db.prepare("SELECT DISTINCT assigned_to FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<? AND assigned_to IS NOT NULL").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) { const u = nameMap[normId(x.assigned_to)]; const lc = u && u.toLowerCase(); if (lc && !out.has(lc)) out.set(lc, "booked"); }
  } catch {}
  return out;
}

/* ────────────────────────────────────────────────────────────────────────────
   Build the day's roster from what the portal already knows — "confirm by
   exception". Tiers: worked today (taps → prefilled stops), booked today
   (scheduled jobs → a site + time to confirm), pinned (always), off (leave).
   Everyone else who worked/was booked THIS WEEK is returned as a greyed
   `suggestion`; `allUsers` feeds the "add anyone" search. A stored (confirmed)
   day always wins over this auto build (merged in the /day handler).
   NEXT: SiteLog verified in/out + van-tracker home-to-home → the travel/fuel
   layer (held-day enforcement where there's coverage) — pairs with the rate fix.
──────────────────────────────────────────────────────────────────────────── */
async function buildDaysFromSources(env, tid, dayStr, cfg) {
  const all = await listAllActive(env, tid);
  const nameMap = nameMapFrom(all);
  const byUser = new Map(all.map(u => [u.username.toLowerCase(), u]));
  const pinned = new Set((cfg.pins || []).map(x => String(x).toLowerCase()));
  const ruleFor = un => cfg.payRules[un] || "door";

  let leave = {};
  try { leave = await approvedLeaveInRange(env, tid, dayStr, dayStr); } catch {}
  const offLeave = {}; // lcUsername → leave marker
  for (const un of Object.keys(leave || {})) { if (leave[un] && leave[un][dayStr]) offLeave[un.toLowerCase()] = leave[un][dayStr]; }

  const segs = await segmentsByDay(env, tid, dayStr);
  const booked = await bookedByDay(env, tid, dayStr, nameMap);
  const fieldOrPinned = all.filter(u => u.staffType !== "office" || pinned.has(u.username.toLowerCase()));

  const days = [], inDay = new Set();
  const push = (u, extra) => {
    const lc = u.username.toLowerCase(); if (inDay.has(lc)) return; inDay.add(lc);
    days.push(Object.assign({
      day: dayStr, username: u.username, name: u.name, role: u.role || "Field",
      status: "open", payRule: ruleFor(u.username), pinned: pinned.has(lc),
      stops: [], leftHome: "", gotHome: "", homeLeg: {}, fuel: "company",
      sources: {}, leave: null, ev: {}, auto: true, signal: null,
    }, extra || {}));
  };

  // 1) Off today (field engineers + pinned only — so the office isn't chasing them).
  for (const u of fieldOrPinned) { const lc = u.username.toLowerCase(); if (offLeave[lc]) push(u, { status: "off", leave: offLeave[lc] }); }
  // 2) Worked today — anyone with taps (even office/non-field), unless on leave.
  for (const [lc, g] of segs) {
    if (inDay.has(lc) || offLeave[lc]) continue;
    const u = byUser.get(lc) || { username: g.username, name: g.username, role: "Field" };
    push(u, { status: "est", stops: g.stops, ev: { taps: { first: g.first || "", last: g.last || "" } }, signal: { kind: "taps", stops: g.stops.length } });
  }
  // 3) Booked today (no taps yet) — a site + scheduled time to confirm.
  for (const [lc, jobs] of booked) {
    if (inDay.has(lc) || offLeave[lc]) continue; const u = byUser.get(lc); if (!u) continue;
    const stops = jobs.map(j => ({ kind: "site", name: j.name || j.code || "", code: j.code || "", cat: null, jobId: j.jobId || "", arrive: j.time || "", leave: "", legMi: 0, legMin: 0, siteLog: false, booked: true }));
    push(u, { status: "open", stops, signal: { kind: "scheduled", jobs: jobs.length } });
  }
  // 4) Pinned crew with no signal — always on the log, blank to fill.
  for (const u of fieldOrPinned) { const lc = u.username.toLowerCase(); if (!inDay.has(lc) && pinned.has(lc)) push(u, { signal: { kind: "pinned" } }); }

  // Suggestions: worked/booked earlier THIS WEEK but not shown today (greyed, one-tap add).
  const wk = await workedOrBookedRange(env, tid, mondayOf(dayStr), dayStr, nameMap);
  const suggestions = [];
  for (const u of all) {
    const lc = u.username.toLowerCase();
    if (inDay.has(lc) || offLeave[lc] || !wk.has(lc)) continue;
    suggestions.push({ username: u.username, name: u.name, role: u.role, reason: wk.get(lc) === "worked" ? "worked earlier this week" : "booked earlier this week" });
  }

  return { days, suggestions, allUsers: all.map(u => ({ username: u.username, name: u.name, role: u.role })) };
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

  // ── site picker search: known projects + incidents + sites (the daily-entry
  //    stop is PICKED from here, never free text, so a project stop carries its
  //    P-number as `code` → buildCosting keys the time to the project, and an
  //    incident carries its store code + ref/jobId for the record). ──
  if (sub === "/sites" && method === "GET") {
    const term = (q.get("q") || "").trim().slice(0, 80);
    const db = tenantDB(env, tid);
    const lc = term.toLowerCase();
    const like = "%" + term.replace(/[\\%_]/g, m => "\\" + m) + "%";
    const scoreOne = (v) => {
      const x = String(v || "").toLowerCase(); if (!x || !lc) return 0;
      if (x === lc) return 100;
      if (x.startsWith(lc)) return 70;
      if ((" " + x).includes(" " + lc)) return 45;   // a word in it starts with the term
      if (x.includes(lc)) return 20;
      return 0;
    };
    const score = (...vs) => term ? Math.max(0, ...vs.map(scoreOne), 5) : 0; // 5 = matched via SQL only
    const results = [];
    // Projects — the primary target (job-cost the time to the project).
    try {
      let rows;
      if (term) rows = (await db.prepare(`SELECT id,number,name,status FROM projects WHERE tenant_id=? AND status IN ('live','complete') AND (number LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\') LIMIT 50`).bind(tid, like, like).all()).results;
      else rows = (await db.prepare(`SELECT id,number,name,status FROM projects WHERE tenant_id=? AND status IN ('live','complete') ORDER BY (status='live') DESC, number DESC LIMIT 40`).bind(tid).all()).results;
      for (const r of (rows || [])) results.push({ type: "project", projectId: r.id, code: r.number || "", name: r.name || r.number || "", sub: r.status === "complete" ? "Project · complete" : "Project", _s: score(r.number, r.name) + 12 });
    } catch {}
    // Incidents — live SLA jobs.
    try {
      let rows;
      if (term) rows = (await db.prepare(`SELECT id,helpdesk_ref,site_code,status,data FROM sla_jobs WHERE tenant_id=? AND (helpdesk_ref LIKE ? ESCAPE '\\' OR site_code LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT 80`).bind(tid, like, like, like).all()).results;
      else rows = (await db.prepare(`SELECT id,helpdesk_ref,site_code,status,data FROM sla_jobs WHERE tenant_id=? ORDER BY created_at DESC LIMIT 25`).bind(tid).all()).results;
      for (const r of (rows || [])) {
        let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
        if (data.fallbackTemplate) continue;   // dormant standby pool — never a costing target
        const siteName = data.siteName || r.site_code || "";
        results.push({ type: "incident", jobId: r.id, ref: r.helpdesk_ref || "", code: String(r.site_code || "").trim(), name: siteName || (r.helpdesk_ref || "Incident"), client: data.client || data.storeType || "", emTest: !!data.emTest, pat: !!data.pat, elecTest: !!data.elecTest, pumpMaintenance: !!data.pumpMaintenance, projectId: data.projectId || null, sub: "Incident" + (r.helpdesk_ref ? (" " + r.helpdesk_ref) : "") + (r.status ? (" · " + r.status) : ""), _s: score(r.helpdesk_ref, r.site_code, siteName) + 6 });
      }
    } catch {}
    // Sites register — a plain store/place pickable by name or number too.
    if (term) {
      try {
        const rows = (await db.prepare(`SELECT site_number,site_name,client FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0 AND (site_number LIKE ? ESCAPE '\\' OR site_name LIKE ? ESCAPE '\\') LIMIT 50`).bind(tid, like, like).all()).results;
        for (const r of (rows || [])) results.push({ type: "site", code: String(r.site_number || "").trim(), name: r.site_name || r.site_number || "", client: r.client || "", sub: "Site" + (r.client ? (" · " + r.client) : ""), _s: score(r.site_number, r.site_name) });
      } catch {}
    }
    // Drop a bare site already represented by a project/incident of the same code.
    const covered = new Set(results.filter(r => r.type !== "site" && r.code).map(r => r.code.toLowerCase()));
    let out = results.filter(r => !(r.type === "site" && r.code && covered.has(r.code.toLowerCase())));
    if (term) out.sort((a, b) => b._s - a._s || String(a.name).localeCompare(String(b.name)));
    return reply({ ok: true, q: term, results: out.slice(0, 60).map(r => { const { _s, ...rest } = r; return rest; }) });
  }

  // ── a day's labour (built from sources, overlaid with stored/confirmed) ──
  if (sub === "/day" && method === "GET") {
    const dayStr = q.get("date") || londonDay();
    const cfg = await getCfg(env, tid);
    const stored = await getStoredDays(env, tid, dayStr);
    const storedBy = new Map(stored.map(d => [String(d.username).toLowerCase(), d]));
    const built = await buildDaysFromSources(env, tid, dayStr, cfg);
    const days = [], seen = new Set();
    for (const b of built.days) { const lc = String(b.username).toLowerCase(); const s = storedBy.get(lc); days.push(s || b); seen.add(lc); storedBy.delete(lc); }
    for (const s of storedBy.values()) { days.push(s); seen.add(String(s.username).toLowerCase()); } // confirmed days with no auto-build row
    await autoCategoriseStops(env, tid, days.map(d => d.stops)); // fill blank site categories for display
    const suggestions = (built.suggestions || []).filter(x => !seen.has(String(x.username).toLowerCase()));
    let rates = {}; try { rates = await ratesMap(env, tid); } catch {}
    for (const d of days) {
      const rule = d.payRule || cfg.payRules[d.username] || "door";
      d.payRule = rule;
      d.name = d.name || d.username;
      d.role = d.role || "Field";
      d.computed = computeDay(d, rule, rates[d.username], cfg);
      d.rate = rates[d.username] || null;
    }
    const out = days.map(d => canMoney ? d : stripMoney(d));
    return reply({ ok: true, date: dayStr, days: out, suggestions, allUsers: built.allUsers || [], canMoney });
  }

  // ── month calendar: per-day tallies (confirmed / outstanding / held / off) ──
  // Cheap: 3 month-wide queries, no per-day source build. "Expected" = anyone who
  // worked (taps), was booked (scheduler) OR already has a stored row that day;
  // "confirmed" = a stored ok/matched row; outstanding = expected − confirmed − off.
  if (sub === "/month" && method === "GET") {
    const monthStr = q.get("month") || londonDay().slice(0, 7);
    const { first, last } = monthRange(monthStr);
    const db = tenantDB(env, tid);
    const { startIso } = dayWindowIso(first);
    const { endIso } = dayWindowIso(last);
    let srows = [], segRows = [], jobRows = [];
    try { srows = (await db.prepare("SELECT day, username, status FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, first, last).all()).results || []; } catch {}
    try { segRows = (await db.prepare("SELECT username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
    try { jobRows = (await db.prepare("SELECT assigned_to, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
    const all = await listAllActive(env, tid);
    const nameMap = nameMapFrom(all);
    const map = {}; // day → { expected:Set, confirmed:Set, off:Set, held:Number }
    const cell = d => (map[d] || (map[d] = { expected: new Set(), confirmed: new Set(), off: new Set(), held: 0 }));
    for (const r of srows) {
      const d = r.day; if (!d) continue;
      const lc = String(r.username || "").toLowerCase(); const g = cell(d);
      g.expected.add(lc);
      if (r.status === "ok" || r.status === "matched") g.confirmed.add(lc);
      else if (r.status === "off") g.off.add(lc);
      else if (r.status === "held" || r.status === "chase") g.held++;
    }
    for (const r of segRows) { const d = londonDateOf(r.started_at); if (!d || d < first || d > last) continue; const lc = String(r.username || "").toLowerCase(); if (lc) cell(d).expected.add(lc); }
    for (const r of jobRows) {
      const d = londonDateOf(r.scheduled_at); if (!d || d < first || d > last) continue;
      let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
      const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
      for (const e of engs) { const u = nameMap[normId(e)]; if (u) cell(d).expected.add(u.toLowerCase()); }
    }
    const days = {};
    for (const d of Object.keys(map)) {
      const g = map[d];
      const expected = g.expected.size, confirmed = g.confirmed.size, off = g.off.size;
      days[d] = { expected, confirmed, off, held: g.held, outstanding: Math.max(0, expected - confirmed - off) };
    }
    return reply({ ok: true, month: monthStr, days, canMoney });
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
    await autoCategoriseStops(env, tid, [payload.stops]); // never save a stop with no costing bucket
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
    const cfg = await getCfg(env, tid);
    let rates = {}; try { rates = await ratesMap(env, tid); } catch {}
    const live = await buildWeekSheet(env, tid, weekStart, cfg, rates);
    const db = tenantDB(env, tid);
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    const frozen = wk ? safeParse(wk.data) : null; // the sheet as it was approved
    return reply({
      ok: true, weekStart, status: wk ? wk.status : "open", live, frozen,
      approvedBy: wk ? wk.approved_by : null, approvedAt: wk ? wk.approved_at : null,
      runBy: wk ? wk.run_by : null, runAt: wk ? wk.run_at : null,
    });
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

  // ── range report (director) — per-person totals over any date range, for export ──
  if (sub === "/report" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    let from = (q.get("from") || "").slice(0, 10), to = (q.get("to") || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const d = weekDays(mondayOf(londonDay())); from = d[0]; to = d[6];   // default: this week
    }
    if (from > to) { const t = from; from = to; to = t; }
    const span = Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400e3);
    if (span > 92) return error("Range too wide — pick 92 days or fewer.", 400, env, request);
    const cfg = await getCfg(env, tid);
    let rates = {}; try { rates = await ratesMap(env, tid); } catch {}
    const db = tenantDB(env, tid);
    const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
    const agg = aggregateDays(rows, cfg, rates);
    return reply({ ok: true, from, to, people: agg.sheet, totals: agg.totals });
  }

  // ── job costing (director) — confirmed labour allocated per site + category over a range ──
  if (sub === "/costing" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    let from = (q.get("from") || "").slice(0, 10), to = (q.get("to") || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const mr = monthRange(londonDay().slice(0, 7)); from = mr.first; to = mr.last;   // default: this month
    }
    if (from > to) { const t = from; from = to; to = t; }
    const span = Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400e3);
    if (span > 92) return error("Range too wide — pick 92 days or fewer.", 400, env, request);
    const cfg = await getCfg(env, tid);
    let rates = {}; try { rates = await ratesMap(env, tid); } catch {}
    const db = tenantDB(env, tid);
    const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
    return reply({ ok: true, from, to, ...buildCosting(rows, cfg, rates) });
  }

  return error("Not found: " + sub, 404, env, request);
}
