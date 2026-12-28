// Daily Labour → Job costing → Weekly payroll.  Mounted at /labour.
//
// WHAT THIS IS:
//   Each morning the office confirms the PREVIOUS working day's labour per
//   engineer, cross-checked against what the portal already holds (job-app taps,
//   SiteLog scans, the Start/End-my-day clock, the engineer's own timesheet).
//   The confirmed day (`labour_days`) is the source of truth for this module's
//   job costing and for the weekly payroll sheet the DIRECTORS approve. On
//   approval the sheet is locked and handed to the office to run payroll.
//
// ROLES (gated server-side):
//   - capture  (perms.LabourLog or FullAccess): log + confirm days, calendar,
//     people/pins, leave hours — NO money shown on anything not yet approved.
//   - director (perms.FullAccess): everything incl. pay, costs, pay rules,
//     the weekly review/approve, reports and alert settings.
//
// PAY — ONE SET OF RULES (27 Dec 2026): the rate AND the per-person rules
// (commute deduction, lunch on/off, overtime multiplier + daily threshold) are
// READ from the engineer-timesheet settings (`engts:cfg` via timesheets.js
// `effectiveCfg`) — this module is never a second rate OR rule store. Its own
// config (`labour:cfg:<tid>`) holds only which hours count (door / capped /
// onsite per person), pins, fuel £/mile + default vehicle, and alert switches.
//
// INTEGRITY:
//   - A DRAFT never confirms. Autosave stores status `open`; only an explicit
//     Confirm stores `ok`, and only when the day has everything its pay rule needs.
//   - Sources are labelled for what they are: `taps` (job app), `sitelog`
//     (scanned in/out), `timesheet` (the engineer's own figure — self-reported),
//     `inferred` (completion-only gap), `booked` (scheduler). A SiteLog visit with
//     no real sign-out HOLDS the day until the office enters the finish.
//   - Once a week is approved, only a director can change its days.
import { json, error } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { tenantDB } from "../lib/tenantdb.js";
import { onceMigration } from "../lib/once.js";
import { approvedLeaveInRange, bankHolidaysInRange } from "./holidays.js";
import { getCfg as getEngCfg, effectiveCfg, dayCalc, patchUserCfg, createApprovedInvoice } from "./timesheets.js";   // the ONE pay-rule store (+ the invoice made from approved hours)
import { loadRegister, resolveSiteCode, resolveSite } from "./costing.js";                    // SiteLog site name/code → the portal site

const CFG_KEY = tid => `labour:cfg:${tid}`;
const ALERT_KEY = tid => `labour:alerted:${tid}`;

const DEFAULT_ALERTS = { approved: true, exceptions: false, exceptionsTime: "10:00", weekly: false,
  enter: true,     // the office is reminded (hourly) until the previous working day's hours are all in
  approve: true,   // the directors are reminded from Monday morning until last week is approved
  locked: true };  // each person is told when their hours are approved and locked in
// Why someone on the everyday list wasn't in (Holiday is NOT here — it comes from
// the holiday system). `paid` = paid at their normal rate, hours typed by the office.
const DEFAULT_ABSENCES = [
  { id: "unpaid", label: "Unpaid leave", paid: false },
  { id: "sick", label: "Sick", paid: false },
  { id: "paternity", label: "Paternity leave", paid: false },
  { id: "compassionate", label: "Compassionate leave", paid: false },
  { id: "training", label: "College / training", paid: true },
  { id: "notneeded", label: "Not needed that day", paid: false },
];
const DEFAULT_CFG = {
  fuelCompanyPerMile: 0.50,   // 🚐 company van — cost to us
  fuelAllowancePerMile: 0.45, // 💷 own vehicle — allowance paid to them
  capMins: 30,                // "capped" rule — per-leg cap
  pins: [],                   // the EVERYDAY people — always on the daily list (see everydaySet)
  pinsSet: false,             // false = never edited → every active field engineer is "everyday"
  payRules: {},               // { username: "door" | "capped" | "onsite" } (default "door")
  fuelDefault: {},            // { username: "company" | "allowance" | "none" } — the person's usual vehicle
  fuelRate: {},               // { username: £ per mile } — a person's own fuel rate (else the standard one)
  alerts: DEFAULT_ALERTS,     // approved → push the office; exceptions/weekly → director emails (OFF until switched on)
  emailDow: 1,                // weekly director email — Monday
  emailTime: "08:00",         // London
  noCost: {},                 // { username: true } — NOT paid by us (on a subcontractor's PO): hours count, labour costs £0 here
  startDate: "",              // days before this are not chased (no "to do" / no-sign-out flags) — older scans can be left alone
  officeEntryFrom: "",        // the Monday of the first week the OFFICE enters engineers' hours (their own timesheet stops from then)
  mustAccount: true,          // everyday people: every working day needs a confirmed day, booked holiday, or a reason (office-entered weeks)
  absenceTypes: null,         // [{id,label,paid}] — the reasons the office can pick (null = DEFAULT_ABSENCES)
};
const PAY_RULES = ["door", "capped", "onsite"];
const FUELS = ["company", "allowance", "none"];
const CAT_IDS = new Set(["project", "coopM", "elsM", "compliance", "reactive"]);
const SHORT_STOP_MINS = 5;       // a tapped visit shorter than this isn't a real time on site
const THIN_DAY_MINS = 60;        // a whole day with less on-site time than this needs a look
const LONG_STOP_MINS = 14 * 60;  // one stop longer than this = a forgotten finish
const PAID = s => s === "ok" || s === "matched";

async function ensureTables__raw(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_days (
    id TEXT PRIMARY KEY, tenant_id INTEGER, day TEXT, username TEXT,
    status TEXT, pay_rule TEXT, data TEXT,
    confirmed_by TEXT, confirmed_at TEXT, updated_at TEXT )`).run();
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_labour_days_day ON labour_days (tenant_id, day)").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE labour_days ADD COLUMN updated_by TEXT").run(); } catch {}
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_week (
    id TEXT PRIMARY KEY, tenant_id INTEGER, week_start TEXT,
    status TEXT, data TEXT,
    approved_by TEXT, approved_at TEXT, run_by TEXT, run_at TEXT, updated_at TEXT )`).run();
  // Additional people — subcontractors / labourers with no portal login, each
  // with their OWN rate and rules (People → Additional people).
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_people (
    id TEXT PRIMARY KEY, tenant_id INTEGER, name TEXT, company TEXT,
    rate REAL, rate_type TEXT, rules TEXT, sitelog_person_id TEXT,
    active INTEGER DEFAULT 1, created_at TEXT, created_by TEXT, updated_at TEXT )`).run();
  // An engineer's query on a day the office entered for them — one per person-day.
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_queries (
    id TEXT PRIMARY KEY, tenant_id INTEGER, day TEXT, username TEXT,
    text TEXT, status TEXT, created_at TEXT,
    reply TEXT, resolved_by TEXT, resolved_at TEXT )`).run();
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_labour_queries_day ON labour_queries (tenant_id, day)").run(); } catch {}
  // "What was booked / worked on this day" is asked on every day load and every
  // picker search — indexed so it reads that day's rows, not the whole table.
  for (const sql of ["CREATE INDEX IF NOT EXISTS idx_sla_jobs_sched ON sla_jobs (tenant_id, scheduled_at)",
    "CREATE INDEX IF NOT EXISTS idx_jts_started ON job_time_segments (tenant_id, started_at)",
    "CREATE INDEX IF NOT EXISTS idx_jts_job ON job_time_segments (tenant_id, job_id)"]) { try { await env.DB.prepare(sql).run(); } catch {} }
}
const ensureTables = onceMigration(ensureTables__raw);

function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }
const lc = s => String(s || "").toLowerCase();
const r2 = n => Math.round(n * 100) / 100;

async function getCfg(env, tid) {
  const db = tenantDB(env, tid);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, CFG_KEY(tid)).first();
  const stored = row && row.value ? safeParse(row.value) : null;
  const cfg = Object.assign({}, DEFAULT_CFG, stored || {});
  cfg.pins = Array.isArray(cfg.pins) ? cfg.pins : [];
  cfg.payRules = cfg.payRules && typeof cfg.payRules === "object" ? cfg.payRules : {};
  cfg.fuelDefault = cfg.fuelDefault && typeof cfg.fuelDefault === "object" ? cfg.fuelDefault : {};
  cfg.fuelRate = cfg.fuelRate && typeof cfg.fuelRate === "object" ? cfg.fuelRate : {};
  cfg.pinsSet = cfg.pinsSet === true;
  cfg.alerts = Object.assign({}, DEFAULT_ALERTS, (stored && stored.alerts && typeof stored.alerts === "object") ? stored.alerts : {});
  cfg.capMins = Number.isFinite(Number(cfg.capMins)) ? Number(cfg.capMins) : 30;
  cfg.noCost = cfg.noCost && typeof cfg.noCost === "object" ? cfg.noCost : {};
  cfg.startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.startDate || "")) ? cfg.startDate : "";
  cfg.officeEntryFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.officeEntryFrom || "")) ? mondayOf(cfg.officeEntryFrom) : "";
  cfg.mustAccount = cfg.mustAccount !== false;
  cfg.absenceTypes = cleanAbsences(cfg.absenceTypes) || DEFAULT_ABSENCES.map(a => Object.assign({}, a));
  return cfg;
}
// The reason list as stored: unique ids, short labels (null = nothing usable → defaults).
function cleanAbsences(list) {
  if (!Array.isArray(list)) return null;
  const out = [], seen = new Set();
  for (const a of list.slice(0, 20)) {
    const label = String((a && a.label) || "").trim().slice(0, 40); if (label.length < 2) continue;
    let id = String((a && a.id) || "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24) || label.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24) || "reason";
    while (seen.has(id)) id += "x";
    seen.add(id); out.push({ id, label, paid: !!(a && a.paid) });
  }
  return out.length ? out : null;
}
async function saveCfg(env, tid, cfg) {
  const db = tenantDB(env, tid);
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, CFG_KEY(tid), JSON.stringify(cfg)).run();
  return cfg;
}

// ── London time helpers ─────────────────────────────────────────────────────
function londonDay(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = t => p.find(x => x.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
function mondayOf(dayStr) {
  const d = new Date(dayStr + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // 0 = Monday
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
function addDays(dayStr, n) { const d = new Date(dayStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function dowOf(dayStr) { return new Date(dayStr + "T12:00:00Z").getUTCDay(); }   // 0 = Sunday
function isWeekend(dayStr) { const w = dowOf(dayStr); return w === 0 || w === 6; }
function prevWorkingDay(dayStr) { let d = addDays(dayStr, -1); while (isWeekend(d)) d = addDays(d, -1); return d; }
const normId = s => String(s || "").toLowerCase().replace(/\s+/g, ".").trim();
// SiteLog stores naive "YYYY-MM-DD HH:MM:SS" (UTC); everything else is ISO.
function parseTs(v) { if (!v) return NaN; const s = String(v); return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z"); }
function londonDateOf(v) { const t = parseTs(v); return isNaN(t) ? "" : londonDay(new Date(t)); }
function londonHM(v) {
  const t = parseTs(v); if (isNaN(t)) return "";
  try {
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t));
    const get = k => { const x = p.find(z => z.type === k); return x ? x.value : ""; };
    const h = get("hour"), m = get("minute");
    return (h && m) ? `${h}:${m}` : "";
  } catch { return ""; }
}
// A London day maps to this UTC window (with slack so BST + a late tap still land).
function dayWindowIso(dayStr) {
  const start = Date.parse(dayStr + "T00:00:00Z") - 2 * 3600e3;
  return { startIso: new Date(start).toISOString(), endIso: new Date(start + 30 * 3600e3).toISOString() };
}
const naive = iso => iso.replace("T", " ").slice(0, 19);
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
function weekDays(weekStart) { const out = []; for (let i = 0; i < 7; i++) out.push(addDays(weekStart, i)); return out; }
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function toMin(t) { if (!t || !HM_RE.test(t)) return null; const [h, m] = t.split(":").map(Number); return h * 60 + m; }
function hmTxt(mins) { mins = Math.round(mins || 0); return Math.floor(mins / 60) + "h " + String(mins % 60).padStart(2, "0") + "m"; }

// ── People + their pay settings (rates AND rules come from engts:cfg) ───────
const NO_EFF = { rate: null, rateType: "hour", commute: false, lunch: false, commuteMins: 30, lunchMins: 30, lunchThresholdH: 6,
  overtimeMult: null, overtimeThresholdH: 8, selfEmployed: false, mileage: false };
async function loadPeople(env, tid, cfg) {
  const db = tenantDB(env, tid);
  // People marked "not paid by us — on a subcontractor's PO": their hours still
  // count, but their labour is £0 here (the cost is the subcontractor's PO).
  let noCost = new Set();
  try { const c = cfg || await getCfg(env, tid); noCost = new Set(Object.keys(c.noCost || {}).filter(k => c.noCost[k] === true).map(lc)); } catch {}
  const rows = (await db.prepare("SELECT username, first_name, last_name, email, status, employment_type, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  let engCfg = { defaults: {}, byUser: {} };
  try { engCfg = await getEngCfg(env, tid); } catch {}
  const all = [], byLc = new Map(), eff = new Map(), nameMap = {}, leftMap = {};
  for (const r of rows) {
    let prof = {}; try { prof = JSON.parse(r.profile || "{}") || {}; } catch {}
    const staffType = prof.staffType || "field";
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ") || r.username;
    let e = NO_EFF; try { e = effectiveCfg(engCfg, r) || NO_EFF; } catch {}
    const active = String(r.status || "Active").toLowerCase() !== "disabled" && staffType !== "client";
    const p = { username: r.username, name, role: staffType === "office" ? "Office" : "Field", staffType,
      employment: e.selfEmployed ? "Self-employed" : "Employed", email: r.email || "", active };
    const k = lc(r.username);
    byLc.set(k, p); eff.set(k, e);
    if (active) { all.push(p); nameMap[normId(r.username)] = r.username; if (name) nameMap[normId(name)] = r.username; }
    else if (staffType !== "client") {
      // Someone who has since left: a scan from when they worked here is still
      // theirs (two old logins for one person → the one that carries a rate).
      for (const key of [normId(r.username), normId(name)]) { if (key && (!leftMap[key] || (e.rate && !(eff.get(lc(leftMap[key])) || {}).rate))) leftMap[key] = r.username; }
    }
  }
  // Additional people (no portal login): their own rate + rules, optionally
  // tied to a SiteLog person so their scans fill their day.
  const extraBySitelog = new Map();
  let xrows = [];
  try { xrows = (await db.prepare("SELECT * FROM labour_people WHERE tenant_id=?").bind(tid).all()).results || []; } catch {}
  const pos = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
  for (const r of xrows) {
    const rules = safeParse(r.rules) || {};
    const e = { rate: pos(r.rate), rateType: r.rate_type === "day" ? "day" : "hour", commute: rules.commute === true, lunch: rules.lunch === true,
      commuteMins: Number(rules.commuteMins) || 30, lunchMins: Number(rules.lunchMins) || 30, lunchThresholdH: Number(rules.lunchThresholdH) || 6,
      overtimeMult: pos(rules.overtimeMult), overtimeThresholdH: Number(rules.overtimeThresholdH) || 8, selfEmployed: true, mileage: false };
    const active = Number(r.active) !== 0;
    const p = { username: r.id, name: r.name || "Unnamed", role: "Additional", staffType: "extra", employment: "Additional", email: "",
      active, extra: true, company: r.company || "", sitelogId: r.sitelog_person_id ? String(r.sitelog_person_id) : "" };
    byLc.set(lc(r.id), p); eff.set(lc(r.id), e);
    if (active) { all.push(p); if (p.sitelogId) extraBySitelog.set(p.sitelogId, r.id); }
  }
  all.sort((a, b) => a.name.localeCompare(b.name));
  // A "Steven" on SiteLog is the "Steve" of the same surname here: same surname,
  // and one first name is the start of the other. Only ever a match when exactly
  // ONE person fits.
  const nearName = full => {
    const w = lc(full).trim().split(/\s+/); if (w.length < 2) return null;
    const first = w[0], last = w[w.length - 1]; if (first.length < 3) return null;
    const hits = all.filter(p => { const x = lc(p.name).trim().split(/\s+/); if (x.length < 2 || x[x.length - 1] !== last || x[0].length < 3) return false; return x[0].startsWith(first) || first.startsWith(x[0]); });
    return hits.length === 1 ? hits[0].username : null;
  };
  const leaver = v => { const k = normId(v); return (k && leftMap[k]) || null; };
  const effOf = u => { const e = eff.get(lc(u)) || NO_EFF; return noCost.has(lc(u)) ? Object.assign({}, e, { rate: null, noCost: true }) : e; };
  return { all, byLc, eff, nameMap, extraBySitelog, nearName, leaver, effOf, person: u => byLc.get(lc(u)) || null };
}
// The EVERYDAY people — who is on the daily list by default. Until someone
// edits it, that is every active field engineer on the portal.
function everydaySet(cfg, P) {
  if (cfg.pinsSet) return new Set((cfg.pins || []).map(lc));
  return new Set(P.all.filter(u => u.staffType === "field").map(u => lc(u.username)));
}
// Which hours count for a person: their own setting, else door-to-door (an
// Additional person defaults to on-site only — no vehicle, no travel).
const defRule = (cfg, P, username) => PAY_RULES.includes(cfg.payRules[username]) ? cfg.payRules[username] : (((P.person(username) || {}).extra) ? "onsite" : "door");
// …except a day marked `basis:"site"`: it was loaded from SiteLog scans with no
// travel recorded, so ONLY the time on site counts whatever the person's rule.
// (Taking the mark off the day puts it back on the person's own rule.)
const ruleOfDay = (d, cfg, P, username) => (d && d.basis === "site") ? "onsite" : defRule(cfg, P, username);
// "Every working day accounted for" — where the rule applies: a working day, in
// a week the office enters, on or after Daily Labour's start date. (Bank holidays
// are taken out by the caller, which holds the bank-holiday list.) It covers the
// EVERYDAY people only: each such day needs their confirmed day, a holiday booked
// in the holiday system, or a reason picked from the list.
const accountScope = (cfg, dayStr) => !!(cfg && cfg.mustAccount && cfg.officeEntryFrom && DATE_RE.test(dayStr || "")
  && mondayOf(dayStr) >= cfg.officeEntryFrom && !isWeekend(dayStr) && !(cfg.startDate && dayStr < cfg.startDate));
const isBankDay = async (env, tid, dayStr) => { try { const b = await bankHolidaysInRange(env, tid, dayStr, dayStr); return !!(b && b[dayStr]); } catch { return false; } };
const absenceOf = d => (d && d.absence && d.absence.type) ? d.absence : null;
const rulesOf = e => ({ rateType: e.rateType === "day" ? "day" : "hour",
  commute: e.commute ? (e.commuteMins || 30) : 0,
  lunch: e.lunch ? (e.lunchMins || 30) : 0, lunchAfterH: e.lunchThresholdH || 6,
  ot: (e.rateType !== "day" && e.overtimeMult > 0) ? { mult: e.overtimeMult, afterH: e.overtimeThresholdH || 8 } : null });
// One person as the People tab sees them (money only for a director).
function personOut(u, cfg, P, money, ev) {
  const e = P.effOf(u.username);
  const o = { username: u.username, name: u.name, role: u.role, employment: u.employment, extra: !!u.extra, company: u.company || "", sitelog: !!u.sitelogId,
    active: u.active !== false, everyday: (ev || everydaySet(cfg, P)).has(lc(u.username)), payRule: defRule(cfg, P, u.username),
    fuel: fuelDefaultFor(cfg, u.username, e, u.extra), rules: rulesOf(e), noRate: !e.rate && !e.noCost, noCost: !!e.noCost,
    set: { travel: !!e.commute, travelMins: e.commuteMins || 30, lunch: !!e.lunch, lunchMins: e.lunchMins || 30,
      otMult: e.overtimeMult || null, otAfterH: e.overtimeThresholdH || 8, rateType: e.rateType === "day" ? "day" : "hour" } };
  o.pinned = o.everyday;
  if (money) { o.rate = e.rate || null; o.fuelRate = cfg.fuelRate[u.username] != null ? Number(cfg.fuelRate[u.username]) : null; }
  return o;
}
const fuelDefaultFor = (cfg, username, e, extra) => FUELS.includes(cfg.fuelDefault[username]) ? cfg.fuelDefault[username] : (extra ? "none" : (e && e.mileage ? "allowance" : "company"));

// ── Pay calculation for one day ─────────────────────────────────────────────
// day = { stops:[{kind,name,code,cat,arrive,leave,mins?,legMi,legMin}], leftHome, gotHome,
//         homeLeg:{legMi,legMin}, fuel:"company"|"allowance"|"none", noLunch }
// A stop is timed (arrive+leave) or a duration (`mins`, e.g. an accepted timesheet
// figure). Overlapping stops count ONCE. A finish before its start rolls past
// midnight (night work), exactly as the timesheet maths does.
function computeDay(day, payRule, eff, cfg) {
  eff = eff || NO_EFF;
  const stops = Array.isArray(day.stops) ? day.stops : [];
  const lh = toMin(day.leftHome); let gh = toMin(day.gotHome);
  if (lh != null && gh === lh) gh = null;                 // identical times = a mis-press, not a 24-hour day
  const night = lh != null && gh != null && gh < lh;
  if (night) gh += 1440;
  const iv = []; let durSite = 0, durOther = 0, sumIndiv = 0, miles = 0;
  for (const s of stops) {
    miles += Number(s.legMi) || 0;
    let a = toMin(s.arrive), l = toMin(s.leave);
    const site = s.kind !== "supplier";
    if (a != null && l != null) {
      if (l < a) l += 1440;                               // on site across midnight
      if (night && a < lh) { a += 1440; l += 1440; }      // an after-midnight stop on a night shift
      iv.push({ a, l, site }); sumIndiv += l - a;
    } else if (Number(s.mins) > 0) { if (site) durSite += Number(s.mins); else durOther += Number(s.mins); }
  }
  miles += Number((day.homeLeg || {}).legMi) || 0;
  const union = list => {
    const srt = list.slice().sort((x, y) => x.a - y.a); let tot = 0, cs = null, ce = null;
    for (const x of srt) { if (cs == null) { cs = x.a; ce = x.l; } else if (x.a <= ce) { if (x.l > ce) ce = x.l; } else { tot += ce - cs; cs = x.a; ce = x.l; } }
    if (cs != null) tot += ce - cs;
    return tot;
  };
  const unionAll = union(iv), unionSite = union(iv.filter(x => x.site));
  const onSite = unionSite + durSite, other = Math.max(0, unionAll - unionSite) + durOther;
  const overlapMins = Math.max(0, sumIndiv - unionAll);
  let first = null, last = null;
  for (const x of iv) { if (first == null || x.a < first) first = x.a; if (last == null || x.l > last) last = x.l; }
  // Travel is DERIVED from the times entered (no tracker needed): home → first
  // site, the gaps between stops, last site → home.
  const internal = first != null ? Math.max(0, (last - first) - unionAll) : 0;
  const firstLeg = (lh != null && first != null) ? Math.max(0, first - lh) : null;
  const lastLeg = (gh != null && last != null) ? Math.max(0, gh - last) : null;
  const travelMin = (firstLeg || 0) + internal + (lastLeg || 0);
  const dd = (lh != null && gh != null) ? gh - lh : null;
  const rule = PAY_RULES.includes(payRule) ? payRule : "door";
  let base = null, commute = 0, lunch = 0, paid = null;
  if (rule === "door") {
    // Door-to-door = the engineer-timesheet maths, verbatim (span − the person's
    // commute deduction − their lunch), so the two systems can never disagree.
    if (dd != null) {
      const c = dayCalc({ start: day.leftHome, finish: day.gotHome, noLunch: !!day.noLunch,
        _commute: { am: firstLeg == null ? undefined : firstLeg, pm: lastLeg == null ? undefined : lastLeg } }, eff);
      base = c.span; commute = c.commute; lunch = c.lunch; paid = c.paid;
    }
  } else {
    base = onSite + other;
    if (rule === "capped") base += internal + Math.min(cfg.capMins, firstLeg || 0) + Math.min(cfg.capMins, lastLeg || 0);
    lunch = (eff.lunch && !day.noLunch && base >= (eff.lunchThresholdH || 6) * 60) ? (eff.lunchMins || 30) : 0;
    paid = Math.max(0, base - lunch);
  }
  const noCost = !!eff.noCost;                              // not paid by us (on a subcontractor's PO) → hours count, £0 labour
  const rate = noCost ? null : (eff.rate || null), rateType = eff.rateType === "day" ? "day" : "hour";
  let pay = noCost ? 0 : null, otMins = 0, otPay = 0;
  if (rate) {
    if (rateType === "day") pay = rate;
    else if (paid != null) {
      const thr = (eff.overtimeThresholdH || 8) * 60;
      if (eff.overtimeMult > 0 && paid > thr) otMins = paid - thr;
      otPay = r2((otMins / 60) * rate * (eff.overtimeMult || 1));
      pay = r2(((paid - otMins) / 60) * rate + otPay);
    }
  }
  // Fuel: miles × the person's own £/mile if they have one, else the standard
  // rate for the vehicle. A company van is a COST to us (job costing only); an
  // own-vehicle allowance is also PAID to the person (`fuelPaid`).
  const own = (cfg.fuelRate && day.username != null) ? cfg.fuelRate[day.username] : null;
  const std = day.fuel === "allowance" ? cfg.fuelAllowancePerMile : cfg.fuelCompanyPerMile;
  const fuelRate = (day.fuel === "none" || noCost) ? 0 : ((own != null && Number.isFinite(Number(own))) ? Number(own) : std);
  const fuel = r2(miles * (Number(fuelRate) || 0));
  return { onSite, other, travelMin, firstLeg, lastLeg, internal, miles, dd, base, commute, lunch, paid, otMins, pay, otPay, fuel,
    fuelPaid: day.fuel === "allowance" ? fuel : 0,
    rule, overlapMins, noRate: !rate && !noCost, noCost, rateType, night };
}

// What a day still needs before it can be CONFIRMED under its pay rule.
function missingFor(day, payRule, eff) {
  const out = [];
  const stops = Array.isArray(day.stops) ? day.stops : [];
  const sites = stops.filter(s => s.kind !== "supplier");
  if (!sites.length) out.push("at least one site");
  if (sites.some(s => !String(s.name || "").trim() && !String(s.code || "").trim())) out.push("a site picked for every stop");
  const rule = PAY_RULES.includes(payRule) ? payRule : "door";
  const dayRate = !!eff && eff.rateType === "day";
  const untimed = stops.some(s => !((toMin(s.arrive) != null && toMin(s.leave) != null) || Number(s.mins) > 0));
  // A day-rate person on ONE site needs no times: the pay is the day rate and the whole day costs to that site.
  if (untimed && !(dayRate && stops.length === 1 && sites.length === 1)) out.push("in and out times for every stop");
  const lh = toMin(day.leftHome), gh = toMin(day.gotHome);
  if (!dayRate && rule !== "onsite" && (lh == null || gh == null || lh === gh)) out.push("left-home and got-home times");
  // Nobody is signed off at £0 by accident: a pay rate, or the "not paid by us" mark.
  if (eff && !eff.rate && !eff.noCost) out.push(NEED_RATE);
  return out;
}
const NEED_RATE = "a pay rate for this person (or mark them as not paid by us)";
// Things a human should look at before signing a day off. Any of them stops the
// day being bulk-confirmed as "ready". (A missing pay rate is not a warning — it
// is on the "needs" list: a day can't be signed off without one.)
function warnFor(day, c) {
  const w = [];
  const stops = Array.isArray(day.stops) ? day.stops : [];
  const self = [], short = [], long = [], auto = [], nosign = [], booked = [], far = [], nojob = [];
  for (const s of stops) {
    const a = toMin(s.arrive), l = toMin(s.leave);
    const timed = a != null && l != null;
    const dur = timed ? (l < a ? l + 1440 - a : l - a) : (Number(s.mins) || null);
    const nm = s.name || s.code || "A stop";
    if (s.src === "timesheet") self.push({ nm, mins: s.claimMins || s.mins || 0 });
    else if (timed && dur < SHORT_STOP_MINS && s.kind !== "supplier") short.push({ nm, dur });
    if (dur != null && dur > LONG_STOP_MINS) long.push({ nm, dur });
    if (s.autoClosed && !s.leave) auto.push(nm);
    if (s.noSignOut && !s.leave) nosign.push(nm);
    if (s.src === "booked" && !s.leave && !(Number(s.mins) > 0)) booked.push(nm);
    if (s.jobFar && s.jobFar.day) far.push({ nm, ref: s.ref || "", f: s.jobFar });
    if (!s.jobId && Array.isArray(s.sugg) && s.sugg.length) nojob.push({ nm, refs: s.sugg.map(x => x.ref || "a job") });
  }
  const few = (arr, f) => arr.slice(0, 2).map(f).join(", ") + (arr.length > 2 ? ` and ${arr.length - 2} more` : "");
  if (self.length) w.push({ k: "self", msg: self.length === 1 ? `${self[0].nm}: ${hmTxt(self[0].mins)} is the engineer's own timesheet figure`
    : `${self.length} stops (${hmTxt(self.reduce((t, x) => t + x.mins, 0))} in all) are the engineer's own timesheet figures` });
  if (short.length) w.push({ k: "short", msg: short.length === 1 ? `${short[0].nm}: only ${short[0].dur} min on site` : `${short.length} stops under ${SHORT_STOP_MINS} minutes on site (${few(short, x => x.nm)})` });
  for (const x of long) w.push({ k: "long", msg: `${x.nm}: ${hmTxt(x.dur)} on one stop` });
  if (auto.length) w.push({ k: "auto", msg: `${few(auto, x => x)}: never finished on the job app — enter the real finish` });
  if (nosign.length) w.push({ k: "nosign", msg: `${few(nosign, x => x)}: signed in on SiteLog but never signed out — type in the time they left` });
  if (booked.length) w.push({ k: "booked", msg: booked.length === 1 ? `${booked[0]}: booked, but no time was recorded — check they attended` : `${booked.length} booked jobs with no time recorded — check they attended` });
  for (const x of far) w.push({ k: "jobdate", msg: `${x.nm}: this job${x.ref && x.ref !== x.nm ? " (" + x.ref + ")" : ""} was ${x.f.kind === "booked" ? "booked for" : x.f.kind === "worked" ? "last worked on" : "raised on"} ${niceDay(x.f.day)}${x.f.kind === "raised" ? " and never booked" : ""} — check it is the right job for this day` });
  for (const x of nojob) w.push({ k: "nojob", msg: `${x.nm}: no job picked — ${x.refs.length === 1 ? x.refs[0] + " was" : x.refs.length + " jobs were"} booked or worked there that day. Pick one, or leave it costed to the site.` });
  if (c.overlapMins > 0) w.push({ k: "overlap", msg: `Stops overlap by ${hmTxt(c.overlapMins)} — counted once` });
  const worked = c.onSite + c.other;
  if (stops.length && worked > 0 && worked < THIN_DAY_MINS) w.push({ k: "thin", msg: `Only ${hmTxt(worked)} on site all day` });
  if (c.dd != null && c.dd > 16 * 60) w.push({ k: "long", msg: `${hmTxt(c.dd)} door to door` });
  if (day.homeSrc === "timesheet") w.push({ k: "self", msg: "Left/got home times are the engineer's own timesheet figures" });
  // Booked off for the whole day, yet time was recorded: one of the two is wrong.
  if (day.leave && !day.leave.half && stops.length) w.push({ k: "leave", msg: `Booked off that day (${String(day.leave.type || day.leave || "leave").toLowerCase()}) but time was recorded — check they worked, and cancel the leave if they did` });
  // The person themselves has said this day is wrong, and nobody has answered yet.
  if (day.query && day.query.status === "open") w.push({ k: "query", msg: `They have queried this day: "${String(day.query.text || "").slice(0, 160)}" — answer it before confirming` });
  return w;
}

// Strip money from a day for the capture (non-director) role.
function stripMoney(d) {
  if (!d) return d;
  const c = d.computed;
  if (c) { delete c.fuel; delete c.fuelPaid; delete c.pay; delete c.otPay; }
  delete d.rate;
  return d;
}
function stripSheetMoney(sh) {
  if (!sh) return sh;
  const cut = o => { if (o) { delete o.pay; delete o.otPay; delete o.fuel; delete o.leavePay; delete o.total; delete o.rate; delete o.otMult; } };
  for (const p of sh.sheet || []) { cut(p); for (const k in (p.perDay || {})) cut(p.perDay[k]); }
  cut(sh.totals);
  return sh;
}

function dayId(dayStr, username) { return `${dayStr}:${lc(username)}`; }
function shapeDay(row) {
  // The row's own columns always win over anything inside the JSON blob.
  return {
    ...(safeParse(row.data) || {}),
    id: row.id, day: row.day, username: row.username, status: row.status,
    payRule: row.pay_rule, confirmedBy: row.confirmed_by, confirmedAt: row.confirmed_at,
    updatedAt: row.updated_at, stored: true,
  };
}
async function getStoredDays(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day=?").bind(tid, dayStr).all()).results || [];
  return rows.map(shapeDay);
}
async function weekStatus(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const wk = await db.prepare("SELECT status FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, mondayOf(dayStr)).first();
  return (wk && wk.status) || "open";
}

// ── Input sanitising (a day is office-typed JSON — never trust its shape) ──
const hmOr = v => (typeof v === "string" && HM_RE.test(v)) ? v : "";
const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const numIn = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
function cleanStop(s) {
  s = s && typeof s === "object" ? s : {};
  const o = { kind: s.kind === "supplier" ? "supplier" : "site", name: str(s.name, 140).trim(), code: str(s.code, 40).trim(),
    cat: CAT_IDS.has(s.cat) ? s.cat : null, arrive: hmOr(s.arrive), leave: hmOr(s.leave),
    legMi: numIn(s.legMi, 0, 2000), legMin: numIn(s.legMin, 0, 1440), siteLog: !!s.siteLog };
  const mins = Math.round(numIn(s.mins, 0, 1440)); if (mins > 0) o.mins = mins;
  const cm = Math.round(numIn(s.claimMins, 0, 1440)); if (cm > 0) o.claimMins = cm;
  for (const k of ["jobId", "ref", "projectId", "siteType", "src", "autoOut", "tapOut"]) if (s[k]) o[k] = str(s[k], 80);
  for (const k of ["booked", "noSignOut", "autoClosed", "picked"]) if (s[k]) o[k] = true;
  return o;
}
function cleanDay(d) {
  d = d && typeof d === "object" ? d : {};
  const hl = d.homeLeg && typeof d.homeLeg === "object" ? d.homeLeg : {};
  const out = { stops: (Array.isArray(d.stops) ? d.stops : []).slice(0, 40).map(cleanStop),
    leftHome: hmOr(d.leftHome), gotHome: hmOr(d.gotHome), homeSrc: str(d.homeSrc, 20),
    homeLeg: { legMi: numIn(hl.legMi, 0, 2000), legMin: numIn(hl.legMin, 0, 1440) },
    fuel: FUELS.includes(d.fuel) ? d.fuel : "company", noLunch: !!d.noLunch,
    matchTo: d.matchTo ? str(d.matchTo, 80) : null,
    signal: (d.signal && typeof d.signal === "object") ? { kind: str(d.signal.kind, 20) } : null };
  if (d.leaveHours != null && d.leaveHours !== "") out.leaveHours = numIn(d.leaveHours, 0, 24);
  if (d.basis === "site") out.basis = "site";
  return out;
}

// ── Auto work-category — the Job-costing bucket a stop falls in ─────────────
// Jamie's rule: "Monthly is the same thing as reactive" — every stop's category
// is derived from the SITE's client + the linked job's own flags (the dropdown
// stays only as an override):
//   project ← a P-number site / `projects` client / job.projectId
//   compliance ← an EM / PAT / EICR / pump job      coopM ← retail · cobra · wenzels
//   elsM ← els · els_private                        reactive ← everything else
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

// ── Linker: gives every stop its site CODE + JOB link + costing category ───
// A stop prefilled from the job app / a timesheet / SiteLog carries a name and
// (at best) a job id. The linker resolves the job → its site code + project, and
// a bare name → the sites register number, so the SAME site always costs to the
// SAME row however the stop got onto the day. Loads lazily, once per request.
function makeLinker(env, tid) {
  const db = tenantDB(env, tid);
  let sites = null;
  const byId = new Map(), byRef = new Map(), askedId = new Set(), askedRef = new Set();
  const flagsOf = (r) => { let d = {}; try { d = JSON.parse(r.data || "{}") || {}; } catch {}
    return { id: String(r.id), ref: r.helpdesk_ref || "", code: String(r.site_code || "").trim(), name: d.siteName || r.site_code || "",
      projectId: d.projectId || null, emTest: !!d.emTest, pat: !!d.pat, elecTest: !!d.elecTest, pumpMaintenance: !!d.pumpMaintenance,
      desc: jobDesc(r.description || d.description), sched: jobSchedDays(r, d), created: londonDateOf(r.created_at) }; };
  async function loadSites() {
    if (sites) return sites;
    const clientByCode = new Map(), clientByName = new Map(), codeByName = new Map(), nameByCode = new Map();
    try {
      const rows = (await db.prepare("SELECT site_number, site_name, client FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0").bind(tid).all()).results || [];
      for (const r of rows) {
        const cl = r.client || "", code = String(r.site_number || "").trim(), nm = String(r.site_name || "").trim();
        if (code) { clientByCode.set(code, cl); nameByCode.set(code, nm); const nk = numKey(code); if (nk) { clientByCode.set(nk, cl); if (!nameByCode.has(nk)) nameByCode.set(nk, nm); } }
        if (nm) { clientByName.set(nm.toLowerCase(), cl); if (code && !codeByName.has(nm.toLowerCase())) codeByName.set(nm.toLowerCase(), code); }
      }
    } catch {}
    return (sites = { clientByCode, clientByName, codeByName, nameByCode });
  }
  async function loadJobs(ids, refs) {
    const run = async (col, vals, asked) => {
      const want = [...new Set(vals.map(x => String(x || "").trim()).filter(x => x && !asked.has(x)))];
      want.forEach(x => asked.add(x));
      for (let i = 0; i < want.length; i += 90) {
        const chunk = want.slice(i, i + 90); const ph = chunk.map(() => "?").join(",");
        try {
          const rows = (await db.prepare(`SELECT id, helpdesk_ref, site_code, description, scheduled_at, created_at, data FROM sla_jobs WHERE tenant_id=? AND ${col} IN (${ph})`).bind(tid, ...chunk).all()).results || [];
          for (const r of rows) {
            const j = flagsOf(r); byId.set(j.id, j);
            // A helpdesk ref is NOT unique (several jobs at one site share it) — an
            // ambiguous ref links nothing rather than the wrong job.
            if (j.ref) byRef.set(j.ref, byRef.has(j.ref) && byRef.get(j.ref) && byRef.get(j.ref).id !== j.id ? null : j);
          }
        } catch {}
      }
    };
    await run("id", ids, askedId);
    await run("helpdesk_ref", refs, askedRef);
  }
  async function link(stopLists) {
    const stops = [];
    for (const list of stopLists) for (const s of (list || [])) if (s && s.kind !== "supplier") stops.push(s);
    if (!stops.length) return;
    const st = await loadSites();
    await loadJobs(stops.map(s => s.jobId), stops.filter(s => !s.jobId).map(s => s.ref));
    for (const s of stops) {
      const j = (s.jobId && byId.get(String(s.jobId))) || (!s.jobId && s.ref && byRef.get(String(s.ref))) || null;
      if (j) {
        if (!s.jobId) s.jobId = j.id;
        if (!s.ref && j.ref) s.ref = j.ref;
        if (!s.code && j.code) s.code = j.code;
        if (!s.projectId && j.projectId) s.projectId = j.projectId;
        if (!s.name && j.name) s.name = j.name;
        if (!s.siteType) s.siteType = (/^p\d/i.test(s.code || "") || j.projectId) ? "project" : "incident";
      }
      if (!s.code && s.name) { const c = st.codeByName.get(String(s.name).trim().toLowerCase()); if (c) s.code = c; }
      if (!s.cat) s.cat = workCatFor(s.code, s.name, j, st.clientByCode, st.clientByName);
    }
  }
  // For the day card only (worked out fresh, never stored): what each stop's job
  // IS (its description), and a flag when nothing ties that job to this week —
  // the guard against time landing on an older job at the same site.
  async function annotate(dayStr, stopLists) {
    const stops = [];
    for (const list of stopLists) for (const s of (list || [])) { if (!s) continue; delete s.jobDesc; delete s.jobFar; if (s.kind !== "supplier" && s.jobId) stops.push(s); }
    if (!stops.length) return;
    await loadJobs(stops.map(s => s.jobId), []);
    const far = [];
    for (const s of stops) {
      const j = byId.get(String(s.jobId)); if (!j) continue;
      if (j.desc) s.jobDesc = j.desc;
      if (!dayStr || j.projectId || isProjCode(j.code) || isProjCode(s.code) || s.siteType === "project") continue;   // a project runs for months
      const n = nearestJobDay(j, null, dayStr);
      if (n && n.gap > FAR_JOB_DAYS) far.push({ s, j, n });
    }
    if (!far.length) return;
    const taps = await tapsNear(env, tid, far.map(x => x.j.id), addDays(dayStr, -FAR_JOB_DAYS), addDays(dayStr, FAR_JOB_DAYS));
    for (const x of far) if (!(taps.get(x.j.id) || []).length) x.s.jobFar = { day: x.n.day, kind: x.n.kind };
  }
  return { link, loadSites, annotate };
}

// ── Which job is it? ────────────────────────────────────────────────────────
// A site can have two or three jobs a week, so a job is told apart by WHEN it
// was booked or worked, WHO was on it and WHAT it was — and the picker offers
// the ones nearest the day being entered first (never just "the newest": when a
// past day is being filled in, the newest jobs are the wrong ones).
const NEAR_JOB_DAYS = 14;   // the picker lists a site's jobs this close to the day first
const FAR_JOB_DAYS = 7;     // a job with nothing this close to the day gets a "check" flag on the card
const whoTxt = names => { const u = [...new Set((names || []).filter(Boolean))]; return u.slice(0, 2).join(", ") + (u.length > 2 ? ` +${u.length - 2}` : ""); };
const sameCode = (a, b) => { const x = lc(a).trim(), y = lc(b).trim(); if (!x || !y) return false; if (x === y) return true; const nx = numKey(x); return !!nx && nx === numKey(y); };
const dayGap = (a, b) => Math.round(Math.abs(Date.parse(a + "T12:00:00Z") - Date.parse(b + "T12:00:00Z")) / 86400000);
function jobDesc(text) {
  let t = String(text || "").replace(/^[^\n]*EM\/PAT DAY PLAN \(auto\)[\s\S]*?— end of plan —/, "");
  t = t.replace(/\s+/g, " ").trim();
  return t.length > 110 ? t.slice(0, 107).trimEnd() + "…" : t;
}
function jobSchedDays(r, data) {
  const out = new Set();
  const a = londonDateOf(r.scheduled_at); if (a) out.add(a);
  const es = data && data.engSchedule;
  if (es && typeof es === "object") for (const k of Object.keys(es)) { const d = es[k] && londonDateOf(es[k].scheduledAt); if (d) out.add(d); }
  return [...out];
}
function jobInfo(r, data, P) {
  const code = String(r.site_code || "").trim();
  const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
  const users = new Set(), names = [];
  for (const e of engs) {
    const u = P && P.nameMap[normId(e)];
    if (u) { users.add(lc(u)); const p = P.person(u); names.push((p && p.name) || u); } else if (e) names.push(String(e));
  }
  return { jobId: String(r.id), id: String(r.id), ref: r.helpdesk_ref || "", code, name: data.siteName || code || "", desc: jobDesc(r.description || data.description), status: r.status || "",
    projectId: data.projectId || null, emTest: !!data.emTest, pat: !!data.pat, elecTest: !!data.elecTest, pumpMaintenance: !!data.pumpMaintenance,
    sched: jobSchedDays(r, data), created: londonDateOf(r.created_at), users, names, tappedBy: new Set(), booked: false, worked: false };
}
// The date that best ties a job to `dayStr`: a day it was worked on the job app,
// else a day it was booked for, else (never booked) the day it was raised.
function nearestJobDay(j, taps, dayStr) {
  const c = [];
  for (const t of (taps || [])) c.push({ day: t.day, kind: "worked" });
  for (const d of (j.sched || [])) c.push({ day: d, kind: "booked" });
  if (!c.length && j.created) c.push({ day: j.created, kind: "raised" });
  let best = null;
  for (const x of c) { const gap = dayGap(x.day, dayStr); if (!best || gap < best.gap) best = { day: x.day, kind: x.kind, gap }; }
  return best;
}
// Job-app time on the given jobs between two days: Map(jobId → [{day, user}]).
async function tapsNear(env, tid, ids, fromDay, toDay) {
  const db = tenantDB(env, tid), out = new Map();
  const want = [...new Set((ids || []).map(x => String(x || "")).filter(Boolean))];
  if (!want.length) return out;
  const startIso = dayWindowIso(fromDay).startIso, endIso = dayWindowIso(toDay).endIso;
  for (let i = 0; i < want.length; i += 90) {
    const chunk = want.slice(i, i + 90);
    try {
      const rows = (await db.prepare(`SELECT job_id, username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<? AND job_id IN (${chunk.map(() => "?").join(",")})`)
        .bind(tid, startIso, endIso, ...chunk).all()).results || [];
      for (const r of rows) { const d = londonDateOf(r.started_at); if (!d) continue; const k = String(r.job_id); if (!out.has(k)) out.set(k, []); out.get(k).push({ day: d, user: r.username }); }
    } catch {}
  }
  return out;
}
// Every job with something happening on `dayStr` — booked for that day, or
// worked that day on the job app — by ANYONE. Feeds the picker's first
// suggestions and the "job here that day" chips on a SiteLog scan.
async function dayJobsFor(env, tid, dayStr, P) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  const COLS = "id, helpdesk_ref, status, assigned_to, site_code, description, scheduled_at, created_at, data";
  const jobs = new Map();
  const take = r => {
    const k = String(r.id); if (jobs.has(k)) return jobs.get(k);
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate || data.seriesSkipped || DEAD_JOB(r.status)) return null;
    const j = jobInfo(r, data, P); jobs.set(k, j); return j;
  };
  try {
    const rows = (await db.prepare(`SELECT ${COLS} FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?`).bind(tid, startIso, endIso).all()).results || [];
    for (const r of rows) { if (londonDateOf(r.scheduled_at) !== dayStr) continue; const j = take(r); if (j) j.booked = true; }
  } catch {}
  const tapped = new Map();
  try {
    const rows = (await db.prepare("SELECT job_id, username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || [];
    for (const r of rows) {
      const id = String(r.job_id || ""); if (!id || /^sl:/.test(id) || londonDateOf(r.started_at) !== dayStr) continue;
      if (!tapped.has(id)) tapped.set(id, new Set()); tapped.get(id).add(lc(r.username));
    }
  } catch {}
  const need = [...tapped.keys()].filter(id => !jobs.has(id));
  for (let i = 0; i < need.length; i += 90) {
    const chunk = need.slice(i, i + 90);
    try { for (const r of ((await db.prepare(`SELECT ${COLS} FROM sla_jobs WHERE tenant_id=? AND id IN (${chunk.map(() => "?").join(",")})`).bind(tid, ...chunk).all()).results || [])) take(r); } catch {}
  }
  for (const [id, users] of tapped) {
    const j = jobs.get(id); if (!j) continue; j.worked = true;
    for (const k of users) { j.tappedBy.add(k); if (j.users.has(k)) continue; j.users.add(k); const p = P.person(k); j.names.push((p && p.name) || k); }
  }
  return [...jobs.values()].sort((a, b) => (b.worked ? 1 : 0) - (a.worked ? 1 : 0));
}
// Day-card extras that are worked out fresh every time and never stored: each
// stop's job description, the "not this week" flag, and — on a site stop with no
// job (a SiteLog scan, say) — the jobs booked or worked at that site that day.
async function annotateDays(env, tid, dayStr, P, linker, days) {
  const live = (days || []).filter(d => d && d.status !== "off" && d.status !== "none");
  await linker.annotate(dayStr, live.map(d => d.stops));
  for (const d of live) for (const s of (d.stops || [])) if (s) delete s.sugg;
  const open = live.filter(d => !PAID(d.status));
  const bare = s => s && s.kind !== "supplier" && !s.jobId && s.code && !isProjCode(s.code) && s.siteType !== "project" && !s.projectId;
  if (!open.some(d => (d.stops || []).some(bare))) return;
  const dj = await dayJobsFor(env, tid, dayStr, P);
  for (const d of open) {
    const have = new Set((d.stops || []).map(s => s && s.jobId).filter(Boolean).map(String));
    for (const s of (d.stops || [])) {
      if (!bare(s)) continue;
      const list = dj.filter(j => !j.projectId && sameCode(j.code, s.code) && !have.has(j.jobId));
      if (list.length) s.sugg = list.slice(0, 3).map(j => ({ jobId: j.jobId, ref: j.ref, name: j.name, code: j.code, who: whoTxt(j.names), desc: j.desc, how: j.worked ? "worked" : "booked" }));
    }
  }
}
// The picker is asked again on every keystroke for the same person and day, so
// what doesn't change between keystrokes is kept for a few seconds per isolate.
// VALUES only — never a promise (a promise belongs to the request that made it).
const PICK_MEMO = new Map();
const memoGet = (k, ttl) => { const m = PICK_MEMO.get(k); return m && Date.now() - m.at < ttl ? m.v : undefined; };
const memoSet = (k, v) => { if (PICK_MEMO.size > 80) PICK_MEMO.clear(); PICK_MEMO.set(k, { at: Date.now(), v }); return v; };
// The picker for one stop on one person's day. In order: (1) what that person
// was booked on or worked that day, plus the jobs at any site they scanned into
// on SiteLog; (2) projects; (3) the jobs at the site typed (or already on the
// stop) NEAREST the day; (4) the bare site — "no job"; (5) older jobs, on request.
async function pickerSearch(env, tid, { term, dayStr, forUser, focus, older }) {
  const db = tenantDB(env, tid);
  const P = await loadPeople(env, tid);
  const tl = term.toLowerCase();
  const like = "%" + term.replace(/[\\%_]/g, m => "\\" + m) + "%";
  const hit = v => { const x = lc(v); if (!x || !tl) return 0; if (x === tl) return 100; if (x.startsWith(tl)) return 70; if ((" " + x).includes(" " + tl)) return 45; return x.includes(tl) ? 20 : 0; };
  const per = forUser ? P.person(forUser) : null;
  const pk = per ? lc(per.username) : "";
  const usedJobs = new Set(), usedProj = new Set();
  const jobRow = (j, n, extra) => Object.assign({ type: "incident", jobId: j.jobId, ref: j.ref, code: j.code, name: j.name || j.ref || "Incident", projectId: j.projectId || null,
    emTest: j.emTest, pat: j.pat, elecTest: j.elecTest, pumpMaintenance: j.pumpMaintenance, status: j.status, desc: j.desc, who: whoTxt(j.names),
    when: n ? { day: n.day, kind: n.kind, gap: n.gap } : null, sub: "Incident" + (j.ref ? " " + j.ref : "") + (j.status ? " · " + j.status : "") }, extra);
  const matches = j => !tl || hit(j.ref) || hit(j.name) || hit(j.code) || lc(j.desc).includes(tl);

  let projs = [];
  try { projs = (await db.prepare("SELECT id, number, name, status, site_number FROM projects WHERE tenant_id=? AND status IN ('live','complete')").bind(tid).all()).results || []; }
  catch { try { projs = (await db.prepare("SELECT id, number, name, status FROM projects WHERE tenant_id=? AND status IN ('live','complete')").bind(tid).all()).results || []; } catch {} }
  const projRow = (r, extra) => Object.assign({ type: "project", projectId: r.id, code: r.number || "", name: r.name || r.number || "", sub: r.status === "complete" ? "Project · complete" : "Project" }, extra);
  const projAt = code => projs.filter(r => sameCode(r.number, code) || sameCode(r.site_number, code));
  // A project's own day-jobs are never offered one by one — their time is costed
  // to the PROJECT, so the project is the thing to pick.
  const projOfJob = j => (j.projectId && projs.find(r => String(r.id) === String(j.projectId))) || (isProjCode(j.code) && projAt(j.code).length === 1 ? projAt(j.code)[0] : null);

  // 1) The day itself.
  const st = memoGet(`st|${tid}`, 60000) || memoSet(`st|${tid}`, await makeLinker(env, tid).loadSites());
  let ctx = memoGet(`day|${tid}|${dayStr}|${pk}`, 30000);
  if (!ctx) {
    ctx = { dj: await dayJobsFor(env, tid, dayStr, P), scans: [] };
    if (pk) { try { const sl = await sitelogDay(env, tid, dayStr, P, st); ctx.scans = ((sl && sl.get(pk)) || {}).stops || []; } catch {} }
    memoSet(`day|${tid}|${dayStr}|${pk}`, ctx);
  }
  const dj = ctx.dj, scans = ctx.scans;
  const dayRows = [];
  const addDay = (j, why) => {
    if (usedJobs.has(j.jobId)) return;
    const pr = projOfJob(j);
    if (pr) { usedJobs.add(j.jobId); if (!usedProj.has(pr.id) && (!tl || hit(pr.name) || hit(pr.number) || matches(j))) { usedProj.add(pr.id); dayRows.push(projRow(pr, { group: "day", why })); } return; }
    if (!matches(j)) return;
    usedJobs.add(j.jobId); dayRows.push(jobRow(j, { day: dayStr, kind: j.worked ? "worked" : "booked", gap: 0 }, { group: "day", why }));
  };
  if (pk) for (const j of dj) if (j.users.has(pk)) addDay(j, j.tappedBy.has(pk) ? "Worked on it that day" : "Booked on it that day");
  for (const sc of scans) {
    const times = sc.arrive ? " " + sc.arrive + (sc.leave ? "–" + sc.leave : "") : "";
    for (const r of projAt(sc.code)) { if (usedProj.has(r.id) || (tl && !hit(r.name) && !hit(r.number))) continue; usedProj.add(r.id); dayRows.push(projRow(r, { group: "day", why: "Scanned in there on SiteLog" + times })); }
    if (sc.code) for (const j of dj) if (sameCode(j.code, sc.code)) addDay(j, "At the site they scanned into" + times);
  }
  if (focus) for (const j of dj) if (sameCode(j.code, focus)) addDay(j, "At this site that day");

  // 2) Projects.
  let projRows = [];
  if (tl) {
    for (const r of projs) { const sc = Math.max(hit(r.number), hit(r.name)); if (sc && !usedProj.has(r.id)) projRows.push(projRow(r, { group: "project", _s: sc })); }
    projRows.sort((a, b) => b._s - a._s || String(a.name).localeCompare(String(b.name))); projRows = projRows.slice(0, 20);
  } else if (focus) { for (const r of projAt(focus)) if (!usedProj.has(r.id)) projRows.push(projRow(r, { group: "project" })); }
  else {
    projRows = projs.filter(r => !usedProj.has(r.id)).sort((a, b) => ((b.status === "live") - (a.status === "live")) || String(b.number || "").localeCompare(String(a.number || ""))).slice(0, 40).map(r => projRow(r, { group: "project" }));
  }
  for (const r of projRows) usedProj.add(r.projectId);

  // 3) Jobs at the site typed (or the site already on the stop), nearest the day first.
  const COLS = "id, helpdesk_ref, status, assigned_to, site_code, description, scheduled_at, created_at, data";
  const NEAR = "MIN(COALESCE(ABS(julianday(COALESCE(scheduled_at, created_at)) - julianday(?)), 99999), COALESCE(ABS(julianday(created_at) - julianday(?)), 99999))";
  let rows = [];
  try {
    if (tl) rows = (await db.prepare(`SELECT ${COLS} FROM sla_jobs WHERE tenant_id=? AND (helpdesk_ref LIKE ? ESCAPE '\\' OR site_code LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR json_extract(data,'$.siteName') LIKE ? ESCAPE '\\') ORDER BY ${NEAR} LIMIT 150`)
      .bind(tid, like, like, like, like, dayStr, dayStr).all()).results || [];
    else if (focus) { const nk = numKey(focus);
      rows = (await db.prepare(`SELECT ${COLS} FROM sla_jobs WHERE tenant_id=? AND (site_code = ? OR (? <> '' AND site_code <> '' AND site_code NOT GLOB '*[^0-9]*' AND CAST(site_code AS INTEGER) = CAST(? AS INTEGER))) ORDER BY ${NEAR} LIMIT 150`)
        .bind(tid, focus, nk, nk, dayStr, dayStr).all()).results || []; }
  } catch {}
  const cand = [];
  for (const r of rows) {
    if (usedJobs.has(String(r.id))) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate) continue;   // dormant standby pool — never a costing target
    const j = jobInfo(r, data, P), pr = projOfJob(j);
    if (pr) { if (!usedProj.has(pr.id)) { usedProj.add(pr.id); projRows.push(projRow(pr, { group: "project" })); } continue; }
    cand.push(j);
  }
  const taps = await tapsNear(env, tid, cand.map(j => j.jobId), addDays(dayStr, -NEAR_JOB_DAYS), addDays(dayStr, NEAR_JOB_DAYS));
  const nearRows = [], olderRows = [];
  for (const j of cand) {
    const t = taps.get(j.jobId) || [];
    for (const x of t) { const p = P.person(x.user); const nm = (p && p.name) || x.user; if (nm && !j.names.includes(nm)) j.names.push(nm); }
    const n = nearestJobDay(j, t, dayStr) || { day: "", kind: "raised", gap: 99999 };
    // Typed the incident NUMBER → always shown, whatever its date. (A job with no
    // number carries its site name as its reference — that is not a number hit.)
    const refHit = !!tl && /\d/.test(tl) && hit(j.ref) >= 70 && lc(j.ref) !== lc(j.name);
    const mine = pk && (j.users.has(pk) || t.some(x => lc(x.user) === pk)) ? 1 : 0;   // their own job outranks a colleague's the same distance away
    const row = jobRow(j, n, { _s: tl ? Math.max(hit(j.ref), hit(j.code), hit(j.name), 5) : 0, _ref: refHit ? 1 : 0, _mine: mine });
    if (n.gap <= NEAR_JOB_DAYS || refHit) { row.group = "near"; nearRows.push(row); } else { row.group = "older"; olderRows.push(row); }
  }
  const wk = r => (r.when && r.when.kind === "worked") ? 1 : 0;      // same distance: time actually worked beats a booking
  nearRows.sort((a, b) => (b._ref - a._ref) || (a.when.gap - b.when.gap) || (b._mine - a._mine) || (wk(b) - wk(a)) || (b._s - a._s));
  olderRows.sort((a, b) => String(b.when.day).localeCompare(String(a.when.day)));

  // 4) The bare site — "no job": its time is costed to the site alone.
  let siteRows = [];
  const siteRow = (code, name, client) => ({ type: "site", group: "site", code, name: name || code, client: client || "", sub: "No job — cost to the site only" });
  if (tl) {
    try {
      const srows = (await db.prepare(`SELECT site_number,site_name,client FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0 AND (site_number LIKE ? ESCAPE '\\' OR site_name LIKE ? ESCAPE '\\') LIMIT 50`).bind(tid, like, like).all()).results || [];
      siteRows = srows.map(r => Object.assign(siteRow(String(r.site_number || "").trim(), r.site_name || r.site_number || "", r.client), { _s: Math.max(hit(r.site_number), hit(r.site_name), 5) }))
        .sort((a, b) => b._s - a._s || String(a.name).localeCompare(String(b.name))).slice(0, 15);
    } catch {}
  } else {
    const seen = new Set();
    for (const c of [focus, ...scans.map(sc => sc.code)]) {
      const code = String(c || "").trim(); const k = numKey(code) || lc(code); if (!code || seen.has(k)) continue; seen.add(k);
      siteRows.push(siteRow(code, st.nameByCode.get(code) || st.nameByCode.get(numKey(code)) || "", st.clientByCode.get(code) || st.clientByCode.get(numKey(code)) || ""));
    }
  }
  // A project's own P-number site IS the project — never offered twice.
  const projCodes = new Set([...dayRows, ...projRows].filter(r => r.type === "project" && r.code).map(r => lc(r.code)));
  siteRows = siteRows.filter(r => !projCodes.has(lc(r.code)));

  const results = [...dayRows.slice(0, 15), ...projRows, ...nearRows.slice(0, 40), ...siteRows, ...(older ? olderRows.slice(0, 80) : [])]
    .map(r => { const { _s, _ref, _mine, ...rest } = r; return rest; });
  let focusName = "";
  if (focus) focusName = st.nameByCode.get(focus) || st.nameByCode.get(numKey(focus)) || "";
  return { ok: true, q: term, date: dayStr, person: per ? per.name : "", focus: focus ? { code: focus, name: focusName } : null, results, olderCount: older ? 0 : olderRows.length };
}

// ── Sources ─────────────────────────────────────────────────────────────────
// Who WORKED on `dayStr`, from job_time_segments. Each stop is labelled with
// where it came from: `taps` (status taps — real clock times), `inferred` (a
// completion-only gap), `timesheet` (the engineer's own per-job hours — a
// DURATION, never fake clock times) and SiteLog-linked rows (kept aside; the
// live SiteLog visits are preferred when that database is reachable).
async function segmentsByDay(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows = [];
  try {
    rows = (await db.prepare("SELECT username, job_id, job_ref, site, started_at, ended_at, kind, source, auto_closed, sitelog_visit_id FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<? ORDER BY started_at")
      .bind(tid, startIso, endIso).all()).results || [];
  } catch {}
  const by = new Map();
  for (const s of rows) {
    if (londonDateOf(s.started_at) !== dayStr) continue;
    const k = lc(s.username); if (!k) continue;
    if (!by.has(k)) by.set(k, { username: s.username, stops: [], slStops: [], first: "", last: "" });
    const g = by.get(k);
    const site = String(s.site || "").trim();
    const jobId = (s.job_id && !/^sl:/.test(String(s.job_id))) ? String(s.job_id) : "";
    if (String(s.source || "") === "timesheet") {
      const mins = Math.min(1440, Math.max(0, Math.round((parseTs(s.ended_at) - parseTs(s.started_at)) / 60000))) || 0;
      if (!(mins > 0)) continue;
      const prev = g.stops.find(x => x.src === "timesheet" && ((jobId && x.jobId === jobId) || (!jobId && x.name === site)));
      if (prev) { prev.mins += mins; prev.claimMins += mins; }
      else g.stops.push({ kind: "site", name: site, code: "", cat: null, jobId, ref: s.job_ref || "", arrive: "", leave: "", mins, claimMins: mins, legMi: 0, legMin: 0, siteLog: false, src: "timesheet" });
      continue;
    }
    const sh = londonHM(s.started_at);
    if (sh && (!g.first || sh < g.first)) g.first = sh;
    if (String(s.kind || "onsite") === "travel") continue;   // travel legs = the fuel layer (deferred)
    const auto = Number(s.auto_closed) === 1;
    const leave = (s.ended_at && !auto) ? londonHM(s.ended_at) : "";   // a system auto-close is NOT a finish
    if (leave && leave > g.last) g.last = leave;
    const stop = { kind: "site", name: site, code: "", cat: null, jobId, ref: s.job_ref || "", arrive: sh, leave, legMi: 0, legMin: 0,
      siteLog: !!s.sitelog_visit_id, src: s.sitelog_visit_id ? "sitelog" : (String(s.source || "") === "shift" ? "inferred" : "taps") };
    if (auto) { stop.autoClosed = true; if (s.ended_at) stop.autoOut = londonHM(s.ended_at); }
    if (s.sitelog_visit_id) { g.slStops.push(stop); continue; }
    const prev = g.stops[g.stops.length - 1];
    const same = prev && prev.src === stop.src && ((jobId && prev.jobId === jobId) || prev.name === site);
    const adjacent = same && (!prev.leave || (stop.arrive && toMin(stop.arrive) - toMin(prev.leave) <= 30));
    if (adjacent) { prev.leave = stop.leave; if (stop.autoClosed) { prev.autoClosed = true; prev.autoOut = stop.autoOut; } else { delete prev.autoClosed; delete prev.autoOut; } }
    else g.stops.push(stop);
  }
  return by;
}

// SiteLog scans for the day, straight from the SiteLog database: Map(lc →
// [stop]). A visit with no sign-out — or one SiteLog auto-signed-out — has NO
// finish (`noSignOut`), which HOLDS the day. null = SiteLog unreachable.
// Whose scan is it? A linked portal user · an Additional person tied to this
// SiteLog record · the portal user with the same name (never linked) · or
// someone who has since left, whose scans from back then are still theirs.
function sitelogWho(P, v) {
  const slName = [v.first_name, v.last_name].filter(Boolean).join(" ").trim();
  return P.nameMap[normId(v.portal_username)] || P.extraBySitelog.get(String(v.person_id)) || (slName && (P.nameMap[normId(slName)] || P.nearName(slName)))
    || P.leaver(v.portal_username) || P.leaver(slName) || null;
}
const stillNoSignOut = data => ((safeParse(data) || {}).stops || []).some(x => x && x.noSignOut && !x.leave);
// Every SiteLog sign-in with NO sign-out that still needs its finish typed in
// (newest first) — for people Daily Labour costs. A day drops off once it is
// confirmed / marked not worked, or once every such stop has a finish.
async function noSignOutList(env, tid, cfg, P, from, to) {
  if (!env.SITELOG_DB) return null;
  const db = tenantDB(env, tid);
  let rows = [], srows = [];
  try {
    rows = (await env.SITELOG_DB.prepare("SELECT v.person_id, v.site_code, v.check_in_at, v.check_out_at, p.portal_username, p.first_name, p.last_name FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND (v.check_out_at IS NULL OR v.auto_checkout=1) AND COALESCE(p.is_transfer_pending,0)=0 ORDER BY v.check_in_at DESC")
      .bind(naive(dayWindowIso(from).startIso), naive(dayWindowIso(to).endIso)).all()).results || [];
  } catch { return null; }
  try { srows = (await db.prepare("SELECT id, status, data FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || []; } catch {}
  const stored = new Map(srows.map(r => [r.id, r]));
  const pinned = everydaySet(cfg, P), out = new Map();
  for (const v of rows) {
    const day = londonDateOf(v.check_in_at); if (!day || day < from || day > to) continue;
    const u = sitelogWho(P, v); if (!u) continue;
    const per = P.person(u); if (!per || (per.staffType === "office" && !pinned.has(lc(u)))) continue;   // not the office popping onto a site
    const s = stored.get(dayId(day, u));
    if (s && (PAID(s.status) || s.status === "none" || s.status === "off" || !stillNoSignOut(s.data))) continue;
    const k = day + "|" + lc(u);
    const o = out.get(k) || { day, username: u, name: per.name, sites: [], in: "", closed: "" };
    const site = String(v.site_code || "").trim(); if (site && !o.sites.includes(site)) o.sites.push(site);
    const hm = londonHM(v.check_in_at); if (hm && (!o.in || hm < o.in)) o.in = hm;
    if (v.check_out_at && londonDateOf(v.check_out_at) === day) o.closed = londonHM(v.check_out_at);
    out.set(k, o);
  }
  return [...out.values()].sort((a, b) => a.day < b.day ? 1 : a.day > b.day ? -1 : a.name.localeCompare(b.name));
}
async function sitelogDay(env, tid, dayStr, P, st) {
  if (!env.SITELOG_DB) return null;
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows;
  try {
    rows = (await env.SITELOG_DB.prepare("SELECT v.person_id, v.site_code, v.check_in_at, v.check_out_at, v.auto_checkout, v.provided_site_name, p.portal_username, p.first_name, p.last_name, p.company FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.is_transfer_pending,0)=0 ORDER BY v.check_in_at")
      .bind(naive(startIso), naive(endIso)).all()).results || [];
  } catch { return null; }
  const by = new Map(), unknown = new Map();
  let reg = null;
  for (const v of rows) {
    if (londonDateOf(v.check_in_at) !== dayStr) continue;
    const slName = [v.first_name, v.last_name].filter(Boolean).join(" ").trim();
    const u = sitelogWho(P, v);
    // SiteLog keys a scan by a store number OR a site name — resolve either to
    // the portal site through the same register (incl. aliases) job costing uses.
    const raw = String(v.site_code || "").trim();
    if (!reg) { try { reg = await loadRegister(env, tid); } catch { reg = { byCode: {}, byNorm: {} }; } }
    let hit = null; try { hit = resolveSiteCode(reg, raw); } catch {}
    const code = hit ? String(hit.siteNumber || "").trim() : (st.nameByCode.has(raw) ? raw : "");
    const real = v.check_out_at && Number(v.auto_checkout) !== 1;
    const stop = { kind: "site", name: (hit && hit.name) || (code && st.nameByCode.get(code)) || v.provided_site_name || raw, code, cat: null,
      arrive: londonHM(v.check_in_at), leave: real ? londonHM(v.check_out_at) : "", legMi: 0, legMin: 0, siteLog: true, src: "sitelog" };
    if (!real) { stop.noSignOut = true; if (v.check_out_at) stop.autoOut = londonHM(v.check_out_at); }
    if (!u) {
      // Someone SiteLog knows and Daily Labour doesn't yet → a one-tap "add".
      if (!slName) continue;
      const pid = String(v.person_id);
      const o = unknown.get(pid) || { sitelogId: pid, name: slName, company: v.company || "", first: stop.arrive, last: "", site: stop.name };
      if (stop.leave) o.last = stop.leave;
      unknown.set(pid, o); continue;
    }
    const k = lc(u);
    if (!by.has(k)) by.set(k, { username: u, stops: [] });
    by.get(k).stops.push(stop);
  }
  by.unknown = [...unknown.values()];
  return by;
}
// Fold a SiteLog scan into a job-app stop for the SAME site when they overlap —
// the scan's times win (they're verified); the stop keeps its job link.
function mergeSitelog(stops, slStops) {
  const span = s => { const a = toMin(s.arrive); let l = toMin(s.leave); if (a == null) return null; if (l == null) l = a + 1; else if (l < a) l += 1440; return [a, l]; };
  for (const sl of slStops) {
    const A = span(sl);
    const same = t => sl.code && String(t.code || "").toLowerCase() === sl.code.toLowerCase();
    let hit = A && stops.find(t => t.src !== "sitelog" && t.src !== "timesheet" && same(t)
      && (() => { const B = span(t); return B && B[1] > A[0] && B[0] < (toMin(sl.leave) == null ? 1e9 : A[1]); })());
    // The engineer's OWN hours for the same site (their timesheet — a length, no
    // clock times): the scan's verified times replace the claim, never add to it.
    if (!hit) { hit = stops.find(t => t.src === "timesheet" && same(t) && !t.arrive && !t.leave) || null; if (hit) delete hit.mins; }
    if (hit) {
      if (sl.noSignOut && hit.leave) hit.tapOut = hit.leave;          // the job-app finish — a hint, not a sign-out
      hit.arrive = sl.arrive; hit.leave = sl.leave; hit.siteLog = true; hit.src = "sitelog";
      delete hit.autoClosed; if (sl.noSignOut) { hit.noSignOut = true; hit.autoOut = sl.autoOut || ""; }
    }
    else stops.push(sl);
  }
  stops.sort((x, y) => (toMin(x.arrive) == null ? 1e9 : toMin(x.arrive)) - (toMin(y.arrive) == null ? 1e9 : toMin(y.arrive)));
}

// The engineer's OWN timesheet for the day (start/finish + "no lunch") — a
// self-reported claim, shown as such. Map(lc → {start, finish, noLunch}).
async function timesheetClaims(env, tid, dayStr) {
  const out = new Map();
  try {
    const rows = (await env.DB.prepare("SELECT username, data FROM eng_timesheets WHERE tenant_id=? AND week=?").bind(tid, mondayOf(dayStr)).all()).results || [];
    for (const r of rows) {
      const d = ((safeParse(r.data) || {}).days || {})[dayStr];
      if (d && (d.start || d.finish || d.noLunch)) out.set(lc(r.username), { start: hmOr(d.start), finish: hmOr(d.finish), noLunch: d.noLunch === true });
    }
  } catch {}
  return out;
}
// Paid-leave hours the office already entered on engineer timesheets, for a
// date range: Map(lc → {date: hours}). Daily Labour reuses them, never re-asks.
async function timesheetLeaveHours(env, tid, from, to) {
  const out = new Map();
  try {
    const rows = (await env.DB.prepare("SELECT username, data FROM eng_timesheets WHERE tenant_id=? AND week>=? AND week<=?").bind(tid, mondayOf(from), mondayOf(to)).all()).results || [];
    for (const r of rows) {
      const days = (safeParse(r.data) || {}).days || {};
      for (const dt of Object.keys(days)) {
        const h = days[dt] && days[dt].leaveHours;
        if (h == null || dt < from || dt > to) continue;
        const k = lc(r.username); if (!out.has(k)) out.set(k, {});
        out.get(k)[dt] = Number(h) || 0;
      }
    }
  } catch {}
  return out;
}
// Start / End "my day" presses. Map(lc → {on, off}) as London HH:MM. An office
// correction of the end (shifts.data.endManual) beats the press.
async function dayClock(env, tid, dayStr) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  const out = new Map();
  try {
    const rows = (await db.prepare("SELECT username, date, clock_on_at, clock_off_at, data FROM shifts WHERE tenant_id=? AND (date=? OR (clock_on_at>=? AND clock_on_at<?))")
      .bind(tid, dayStr, startIso, endIso).all()).results || [];
    for (const r of rows) {
      const dt = r.clock_on_at ? londonDateOf(r.clock_on_at) : r.date;
      if (dt !== dayStr) continue;
      const em = ((safeParse(r.data) || {}).endManual || {}).at;
      out.set(lc(r.username), { on: r.clock_on_at ? londonHM(r.clock_on_at) : "", off: em ? londonHM(em) : (r.clock_off_at ? londonHM(r.clock_off_at) : "") });
    }
  } catch {}
  return out;
}

const DEAD_JOB = s => /cancel/i.test(String(s || ""));
// Who was BOOKED on `dayStr` (scheduled SLA jobs, cancelled ones skipped).
async function bookedByDay(env, tid, dayStr, nameMap) {
  const db = tenantDB(env, tid);
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows = [];
  try {
    rows = (await db.prepare("SELECT id, helpdesk_ref, status, assigned_to, site_code, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?")
      .bind(tid, startIso, endIso).all()).results || [];
  } catch {}
  const by = new Map();
  for (const r of rows) {
    if (londonDateOf(r.scheduled_at) !== dayStr || DEAD_JOB(r.status)) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate || data.seriesSkipped) continue;
    const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
    for (const e of engs) {
      const u = nameMap[normId(e)]; if (!u) continue;
      let when = r.scheduled_at;
      try { const es = data.engSchedule && data.engSchedule[normId(e)]; if (es && es.scheduledAt) when = es.scheduledAt; } catch {}
      const k = lc(u);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push({ code: String(r.site_code || "").trim(), name: data.siteName || r.site_code || "", time: londonHM(when), jobId: String(r.id), ref: r.helpdesk_ref || "" });
    }
  }
  return by;
}

// Usernames that worked or were booked anywhere in [fromStr, toStr] — for the
// greyed "worked this week" suggestions. Map(lc → "worked"|"booked").
async function workedOrBookedRange(env, tid, fromStr, toStr, nameMap) {
  const db = tenantDB(env, tid);
  const { startIso } = dayWindowIso(fromStr); const { endIso } = dayWindowIso(toStr);
  const out = new Map();
  try {
    const r = (await db.prepare("SELECT DISTINCT username FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) { const k = lc(x.username); if (k) out.set(k, "worked"); }
  } catch {}
  try {
    const r = (await db.prepare("SELECT assigned_to, status, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) {
      if (DEAD_JOB(x.status)) continue;
      let data = {}; try { data = JSON.parse(x.data || "{}") || {}; } catch {}
      const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (x.assigned_to ? [x.assigned_to] : []);
      for (const e of engs) { const u = nameMap[normId(e)]; const k = u && lc(u); if (k && !out.has(k)) out.set(k, "booked"); }
    }
  } catch {}
  return out;
}

/* ────────────────────────────────────────────────────────────────────────────
   Build the day's roster from what the portal already knows — "confirm by
   exception". Tiers: off (approved leave), worked (taps / SiteLog / timesheet →
   prefilled stops, each labelled with its source), booked (scheduler → a site to
   confirm), pinned (always, blank). Everyone else who worked/was booked THIS
   WEEK is a greyed suggestion. A stored day always wins (merged in assembleDay).
   Still DEFERRED: the van tracker + miles (fuel shows £0 until that lands).
──────────────────────────────────────────────────────────────────────────── */
async function buildDaysFromSources(env, tid, dayStr, cfg, P, linker) {
  const pinned = everydaySet(cfg, P);
  // A weekend or bank holiday: nobody is expected, so the everyday people only
  // show when something was actually recorded for them.
  let bankDay = null;
  try { const b = await bankHolidaysInRange(env, tid, dayStr, dayStr); bankDay = (b && b[dayStr]) || null; } catch {}
  const quiet = isWeekend(dayStr) || !!bankDay;
  let leave = {};
  try { leave = await approvedLeaveInRange(env, tid, dayStr, dayStr); } catch {}
  const offLeave = {};
  for (const un of Object.keys(leave || {})) { if (leave[un] && leave[un][dayStr]) offLeave[lc(un)] = leave[un][dayStr]; }

  const st = await linker.loadSites();
  const segs = await segmentsByDay(env, tid, dayStr);
  const booked = await bookedByDay(env, tid, dayStr, P.nameMap);
  const claims = await timesheetClaims(env, tid, dayStr);
  const clock = await dayClock(env, tid, dayStr);
  const sl = await sitelogDay(env, tid, dayStr, P, st);
  const fieldOrPinned = P.all.filter(u => u.staffType !== "office" || pinned.has(lc(u.username)));

  const days = [], inDay = new Set();
  const push = (u, extra) => {
    const k = lc(u.username); if (inDay.has(k)) return; inDay.add(k);
    const cl = claims.get(k), ck = clock.get(k);
    // Left/got home: the engineer's timesheet day if they've filled one, else
    // their Start/End-my-day presses — never an estimate.
    let leftHome = "", gotHome = "", homeSrc = "";
    const near = (a, b) => toMin(a) != null && toMin(b) != null && Math.abs(toMin(a) - toMin(b)) <= 5;
    if (cl && (cl.start || cl.finish)) {
      leftHome = cl.start; gotHome = cl.finish;
      // Matches the Start/End-my-day presses → corroborated; otherwise it's their own figure.
      homeSrc = (ck && near(cl.start, ck.on) && near(cl.finish, ck.off)) ? "dayclock" : "timesheet";
    } else if (ck && (ck.on || ck.off)) { leftHome = ck.on; gotHome = ck.off; homeSrc = "dayclock"; }
    days.push(Object.assign({
      day: dayStr, username: u.username, status: "open", pinned: pinned.has(k),
      stops: [], leftHome, gotHome, homeSrc, homeLeg: {}, fuel: fuelDefaultFor(cfg, u.username, P.effOf(u.username), u.extra),
      noLunch: !!(cl && cl.noLunch), leave: null, ev: { clockOn: (ck && ck.on) || "", clockOff: (ck && ck.off) || "" }, auto: true, signal: null,
    }, extra || {}));
  };

  // Recorded work beats a leave booking: someone booked off who has job-app time
  // or a SiteLog scan that day is shown as WORKED (flagged, see warnFor) — a
  // holiday must never hide a real sign-in. Only a booking with nothing recorded
  // against it reads as "off".
  const workedKeys = new Set([...segs.keys(), ...(sl ? sl.keys() : [])]);
  const hasWork = k => {
    const g = segs.get(k), s = sl ? sl.get(k) : null;
    return !!((g && (g.stops || []).length) || (sl ? (s && (s.stops || []).length) : (g && (g.slStops || []).length)));
  };
  // 1) Off today (field engineers + pinned only — so the office isn't chasing them).
  for (const u of fieldOrPinned) { const k = lc(u.username); if (offLeave[k] && !hasWork(k)) push(u, { status: "off", leave: offLeave[k] }); }
  // 2) Worked today — anyone with job-app time or a SiteLog scan (on leave or not).
  const builtStops = [];
  for (const k of workedKeys) {
    if (inDay.has(k)) continue;
    const g = segs.get(k) || { username: (sl && sl.get(k) && sl.get(k).username) || k, stops: [], slStops: [], first: "", last: "" };
    const u = P.byLc.get(k) || { username: g.username };
    const stops = g.stops.slice();
    const slStops = sl ? ((sl.get(k) || {}).stops || []) : g.slStops;   // live SiteLog when reachable, else the reconciled rows
    if (!stops.length && !slStops.length) continue;
    builtStops.push(stops, slStops);
    push(u, { status: "est", stops, _sl: slStops, leave: offLeave[k] || null, ev: Object.assign({ taps: { first: g.first || "", last: g.last || "" } }, { clockOn: (clock.get(k) || {}).on || "", clockOff: (clock.get(k) || {}).off || "" }) });
  }
  // 3) Booked today (no time recorded) — a site + scheduled time to confirm.
  for (const [k, jobs] of booked) {
    if (inDay.has(k) || offLeave[k]) continue; const u = P.byLc.get(k); if (!u) continue;
    const stops = jobs.map(j => ({ kind: "site", name: j.name || j.code || "", code: j.code || "", cat: null, jobId: j.jobId || "", ref: j.ref || "", arrive: j.time || "", leave: "", legMi: 0, legMin: 0, siteLog: false, booked: true, src: "booked" }));
    builtStops.push(stops);
    push(u, { status: "open", stops, signal: { kind: "scheduled", jobs: jobs.length } });
  }
  // 4) Pinned crew with no signal — always on the log, blank to fill.
  if (!quiet) for (const u of fieldOrPinned) { const k = lc(u.username); if (!inDay.has(k) && pinned.has(k)) push(u, { signal: { kind: "pinned" } }); }

  // Give every prefilled stop its site code + job link, THEN fold SiteLog scans in.
  await linker.link(builtStops);
  for (const d of days) {
    if (!d._sl) continue;
    mergeSitelog(d.stops, d._sl); delete d._sl;
    const slTimes = d.stops.filter(s => s.src === "sitelog");
    if (slTimes.length) { d.ev.in = slTimes[0].arrive || ""; d.ev.out = slTimes.filter(s => s.leave).map(s => s.leave).sort().pop() || ""; }
    const kinds = new Set(d.stops.map(s => s.src));
    d.signal = { kind: kinds.has("sitelog") ? "sitelog" : (kinds.size === 1 && kinds.has("timesheet") ? "timesheet" : "taps"), stops: d.stops.length };
    if (d.stops.some(s => s.noSignOut && !s.leave)) d.status = "held";
  }

  // Every job the person was BOOKED on today belongs on their card, so its cost
  // can land on that job: tie it to a stop already at that site, else add it as
  // a stop for the office to time (or remove, if they never went).
  const extraStops = [];
  for (const d of days) {
    if (d.status !== "est" && d.status !== "held") continue;
    for (const j of (booked.get(lc(d.username)) || [])) {
      if (d.stops.some(s => (s.jobId && s.jobId === j.jobId) || (j.ref && s.ref === j.ref))) continue;
      const same = j.code ? d.stops.filter(s => s.kind !== "supplier" && !s.jobId && String(s.code || "").toLowerCase() === j.code.toLowerCase()) : [];
      if (same.length === 1) { same[0].jobId = j.jobId; same[0].ref = j.ref || same[0].ref || ""; same[0].cat = null; extraStops.push([same[0]]); continue; }
      const stop = { kind: "site", name: j.name || j.code || "", code: j.code || "", cat: null, jobId: j.jobId || "", ref: j.ref || "", arrive: "", leave: "", legMi: 0, legMin: 0, siteLog: false, booked: true, src: "booked" };
      d.stops.push(stop); extraStops.push([stop]);
    }
  }
  if (extraStops.length) await linker.link(extraStops);

  // Suggestions: worked/booked earlier THIS WEEK but not shown today (greyed, one-tap add).
  const wk = await workedOrBookedRange(env, tid, mondayOf(dayStr), dayStr, P.nameMap);
  const suggestions = [];
  for (const u of P.all) {
    const k = lc(u.username);
    if (inDay.has(k) || offLeave[k] || !wk.has(k)) continue;
    suggestions.push({ username: u.username, name: u.name, role: u.role, reason: wk.get(k) === "worked" ? "worked earlier this week" : "booked earlier this week" });
  }
  // …and anyone who scanned in on SiteLog that day that Daily Labour doesn't know yet.
  for (const x of ((sl && sl.unknown) || [])) suggestions.push({ sitelogId: x.sitelogId, name: x.name, company: x.company, role: "SiteLog",
    reason: "scanned in on SiteLog" + (x.first ? " " + x.first + (x.last ? "–" + x.last : "") : "") });
  return { days, suggestions };
}

// Finish a day for output: names, the rule, the maths, what's missing, warnings.
function finishDay(d, cfg, P) {
  const p = P.person(d.username), e = P.effOf(d.username);
  d.payRule = ruleOfDay(d, cfg, P, d.username);            // always the person's CURRENT rule (like their rate) — unless the day is site-time-only
  d.extra = !!(p && p.extra); if (p && p.company) d.company = p.company;
  d.name = (p && p.name) || d.name || d.username;
  d.role = (p && p.role) || d.role || "Field";
  d.employment = (p && p.employment) || "Employed";
  d.stops = Array.isArray(d.stops) ? d.stops : [];
  d.computed = computeDay(d, d.payRule, e, cfg);
  d.rules = rulesOf(e);
  d.rate = e.rate ? { rate: e.rate, rateType: e.rateType === "day" ? "day" : "hour" } : null;
  const live = d.status !== "off" && d.status !== "none";
  d.missing = live ? missingFor(d, d.payRule, e) : [];
  d.warn = live ? warnFor(d, d.computed) : [];
  d.ready = (d.status === "est" || d.status === "open") && !d.missing.length && !d.warn.length;
  d.needRate = live && !e.rate && !e.noCost;               // the sign-off asks for the rate (or "not paid by us")
  d.noCost = !!e.noCost;
  // A SiteLog sign-in with no sign-out: flagged until someone types the finish in.
  d.noSign = live && !PAID(d.status) && d.stops.some(s => s.noSignOut && !s.leave);
  // "Didn't work" with no reason, for someone who works every day: still to be accounted for.
  d.needReason = d.status === "none" && !absenceOf(d) && !!d.pinned && accountScope(cfg, d.day);
  return d;
}

// One day, fully assembled: the auto-build overlaid with whatever is stored.
async function assembleDay(env, tid, dayStr, cfg, P) {
  const linker = makeLinker(env, tid);
  const stored = await getStoredDays(env, tid, dayStr);
  const storedBy = new Map(stored.map(d => [lc(d.username), d]));
  const built = await buildDaysFromSources(env, tid, dayStr, cfg, P, linker);
  const pinned = everydaySet(cfg, P);
  const days = [], seen = new Set();
  for (const b of built.days) {
    const k = lc(b.username); const s = storedBy.get(k);
    if (s) { s.pinned = b.pinned; s.ev = b.ev; if (!s.signal) s.signal = b.signal; if (!s.leave && b.leave) s.leave = b.leave; days.push(s); }
    else days.push(b);
    seen.add(k); storedBy.delete(k);
  }
  for (const s of storedBy.values()) { s.pinned = pinned.has(lc(s.username)); days.push(s); seen.add(lc(s.username)); }
  // Queries raised by the people themselves. Someone who queried a day nothing
  // was recorded for ("you missed my Saturday") still gets a card to answer on.
  for (const qx of await queriesIn(env, tid, dayStr, dayStr)) {
    const k = lc(qx.username); let d = days.find(x => lc(x.username) === k);
    if (!d && qx.status === "open") {
      const per = P.person(qx.username); if (!per) continue;
      d = { day: dayStr, username: per.username, status: "open", pinned: pinned.has(k), stops: [], leftHome: "", gotHome: "", homeSrc: "", homeLeg: {},
        fuel: fuelDefaultFor(cfg, per.username, P.effOf(per.username), per.extra), noLunch: false, leave: null, ev: {}, auto: true, signal: null };
      days.push(d); seen.add(k);
    }
    if (d) d.query = qx;
  }
  await linker.link(days.filter(d => d.stored).map(d => d.stops));
  await annotateDays(env, tid, dayStr, P, linker, days);
  for (const d of days) finishDay(d, cfg, P);
  const suggestions = (built.suggestions || []).filter(x => !seen.has(lc(x.username)));
  return { days, suggestions };
}

// ── Weekly sheet / range report ─────────────────────────────────────────────
// One row per person from CONFIRMED labour_days (ok/matched are paid; anything
// still open is `pending`; "didn't work" is ignored), with overtime split out,
// plus LEAVE: approved holiday + bank holidays overlaid for the range. Paid
// leave hours come from what the office entered (here or on the engineer
// timesheet); a paid-leave day with no hours yet is counted in `leaveMissing`.
async function buildSheet(env, tid, from, to, cfg, P) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
  const people = new Map(), storedLeave = new Map(), workedOn = new Set(), pinned = everydaySet(cfg, P);
  const rowFor = (username) => {
    const k = lc(username); let p = people.get(k);
    if (!p) {
      const per = P.person(username), e = P.effOf(username);
      p = { username: (per && per.username) || username, name: (per && per.name) || username, role: (per && per.role) || "Field",
        employment: (per && per.employment) || "Employed", rateType: e.rateType === "day" ? "day" : "hour", noRate: !e.rate && !e.noCost, noCost: !!e.noCost,
        rate: e.noCost ? null : (e.rate || null), otMult: e.overtimeMult || 0,
        worked: 0, paidMins: 0, otMins: 0, pay: 0, otPay: 0, fuel: 0, miles: 0, pending: 0,
        leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, absDays: 0, absences: {}, perDay: {} };
      people.set(k, p);
    }
    return p;
  };
  for (const r of rows) {
    const d = shapeDay(r); const k = lc(d.username); if (!k) continue;
    const ab = d.status === "none" ? absenceOf(d) : null;   // "wasn't in" with a reason picked by the office
    if (d.leaveHours != null && !ab) { if (!storedLeave.has(k)) storedLeave.set(k, {}); storedLeave.get(k)[d.day] = Number(d.leaveHours) || 0; }
    if (d.status === "off") continue;                       // a leave-only row — handled by the overlay below
    const p = rowFor(d.username);
    if (PAID(d.status)) {
      const rule = ruleOfDay(d, cfg, P, d.username);
      const c = computeDay(d, rule, P.effOf(d.username), cfg);
      p.worked++; workedOn.add(k + "|" + d.day);
      if (c.paid != null) p.paidMins += c.paid;
      p.otMins += c.otMins || 0;
      if (c.pay != null) p.pay += c.pay;
      // The sheet's Fuel column is what is PAID to the person (own-vehicle allowance) — a company van's fuel is a job cost, not pay.
      p.otPay += c.otPay || 0; p.fuel += c.fuelPaid || 0; p.miles += c.miles || 0;
      p.perDay[d.day] = { status: d.status, rule, paidMins: c.paid, otMins: c.otMins || 0, pay: c.pay, otPay: c.otPay || 0, fuel: c.fuelPaid || 0, miles: c.miles || 0 };
    } else if (d.status === "none") {
      if (ab) {
        // A named absence. Paid at the normal rate only where the reason says so
        // (hours typed by the office); everything else is recorded, not paid here.
        p.absDays++; p.absences[ab.label] = (p.absences[ab.label] || 0) + 1;
        let hours = null;
        if (ab.paid) {
          hours = d.leaveHours != null ? (Number(d.leaveHours) || 0) : null;
          if (hours == null) p.leaveMissing++;
          else { const e = P.effOf(d.username); p.leaveHours += hours; if (e.rate && e.rateType !== "day") p.leavePay += hours * e.rate; }
        }
        p.perDay[d.day] = { status: "none", absence: ab.label, absenceId: ab.type, paid: !!ab.paid, hours };
      } else p.perDay[d.day] = { status: "none" };
    }
    else { p.pending++; p.perDay[d.day] = { status: d.status || "open" }; }
  }
  // Leave overlay.
  let leave = {}, bank = {};
  try { leave = await approvedLeaveInRange(env, tid, from, to); } catch {}
  try { bank = await bankHolidaysInRange(env, tid, from, to); } catch {}
  const tsLeave = await timesheetLeaveHours(env, tid, from, to);
  const leaveBy = new Map();
  for (const un of Object.keys(leave || {})) leaveBy.set(lc(un), leave[un] || {});
  const dates = []; for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const candidates = new Map();
  for (const u of P.all) if (u.staffType !== "office" || pinned.has(lc(u.username))) candidates.set(lc(u.username), u.username);
  for (const [k, p] of people) candidates.set(k, p.username);
  for (const [k, username] of candidates) {
    const e = P.effOf(username), mine = leaveBy.get(k) || {}, stored = storedLeave.get(k) || {}, ts = tsLeave.get(k) || {};
    for (const date of dates) {
      const lv = mine[date], bh = (!e.selfEmployed && bank[date]) ? bank[date] : null;
      if (!lv && !bh) continue;
      { const pp = people.get(k); if (pp && pp.perDay[date] && pp.perDay[date].absence) continue; }   // the office gave that day its own reason
      const has = stored[date] != null ? stored[date] : (ts[date] != null ? ts[date] : null);
      if (workedOn.has(k + "|" + date) && has == null) continue;     // they worked it — paid as a worked day (a part-day's leave hours still count once entered)
      if (isWeekend(date) && has == null) continue;                   // leave spans carry weekends; not paid days
      const type = bh ? bh.label : (lv.type || "Holiday");
      const half = (!bh && lv && lv.half) || "";
      const unpaid = !bh && /unpaid/i.test(type);
      const hours = has != null ? has : ((unpaid || e.selfEmployed) ? 0 : null);
      const p = rowFor(username);
      p.leaveDays += half ? 0.5 : 1;
      if (hours == null) p.leaveMissing++;
      else { p.leaveHours += hours; if (e.rate && e.rateType !== "day") p.leavePay += hours * e.rate; }
      p.perDay[date] = { status: "off", leave: type, half, hours, bank: !!bh };
    }
  }
  const sheet = [...people.values()].filter(p => p.worked || p.pending || p.leaveDays || p.absDays).map(p => {
    p.pay = r2(p.pay); p.otPay = r2(p.otPay); p.fuel = r2(p.fuel); p.leavePay = r2(p.leavePay); p.total = r2(p.pay + p.leavePay);
    return p;
  }).sort((a, b) => (EMP_ORDER[a.employment] ?? 9) - (EMP_ORDER[b.employment] ?? 9) || String(a.name).localeCompare(String(b.name)));
  const zero = { worked: 0, paidMins: 0, otMins: 0, pay: 0, otPay: 0, fuel: 0, miles: 0, pending: 0, leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, absDays: 0, total: 0, noRate: 0 };
  const totals = sheet.reduce((t, p) => { for (const k of Object.keys(zero)) t[k] += (k === "noRate" ? ((p.noRate && (p.worked || p.leaveHours)) ? 1 : 0) : (Number(p[k]) || 0)); return t; }, Object.assign({}, zero));
  for (const k of ["pay", "otPay", "fuel", "leavePay", "total"]) totals[k] = r2(totals[k]);
  return { sheet, totals };
}
const EMP_ORDER = { "Employed": 0, "Self-employed": 1, "Additional": 2 };
// What "has anything changed since approval?" compares — hours, pay AND leave per person.
const fingerprint = sh => JSON.stringify([((sh && sh.sheet) || []).map(p => [lc(p.username), p.worked, Math.round(p.paidMins || 0), Math.round((p.pay || 0) * 100), p.leaveHours || 0, Math.round((p.leavePay || 0) * 100), p.pending || 0, p.absDays || 0]),
  (sh && Array.isArray(sh.office)) ? sh.office.map(o => [lc(o.username), Math.round(o.paid || 0)]) : null]);
// Office staff for a week — straight from the office clock (seconds). `awaiting`
// = auto-stopped days whose finish the person has not confirmed yet.
async function officeRows(env, tid, weekStart) {
  const { officeWeekSummary } = await import("./office.js");
  // `days` (clocked seconds per date) and `holidays` (approved leave per date)
  // are frozen with the sheet too — the Xero payroll feed sends a line per day.
  return ((await officeWeekSummary(env, tid, weekStart)).users || []).map(u => ({ username: u.username, name: u.name,
    clocked: u.total || 0, leave: u.holidayTotal || 0, paid: u.paidTotal || 0, open: !!u.open, awaiting: u.awaiting || 0,
    days: u.days || {}, holidays: u.holidays || {} }));
}

// What the Xero payroll feed (routes/xeropayroll.js) needs from this module's
// settings: the reasons list (which ones are paid) and the switch-over week.
export async function feedInfo(env, tid) {
  const cfg = await getCfg(env, tid);
  return { absenceTypes: cfg.absenceTypes, officeEntryFrom: cfg.officeEntryFrom || "" };
}

// ── Queries: an engineer says a day the office entered for them is wrong ────
// One per person-day (asking again replaces it and re-opens it). Open queries
// show on the day card, keep the day out of "confirm all ready", and a director
// is shown them before a week can be approved.
const queryId = (dayStr, username) => `${dayStr}:${lc(username)}`;
const queryTag = id => ("lq:" + id).slice(0, 60);
const shapeQuery = r => ({ id: r.id, day: r.day, username: r.username, text: r.text || "", status: r.status || "open", at: r.created_at || "",
  reply: r.reply || "", resolvedBy: r.resolved_by || "", resolvedAt: r.resolved_at || "" });
async function queriesIn(env, tid, from, to, opts = {}) {
  const db = tenantDB(env, tid);
  try {
    const rows = (await db.prepare("SELECT * FROM labour_queries WHERE tenant_id=? AND day>=? AND day<=? ORDER BY day, created_at").bind(tid, from, to).all()).results || [];
    return rows.map(shapeQuery).filter(x => (!opts.openOnly || x.status === "open") && (!opts.username || lc(x.username) === lc(opts.username)));
  } catch { return []; }
}
// Who deals with a query: everyone who enters the hours, plus the directors.
async function captureUsers(env, tid, P, except) {
  const db = tenantDB(env, tid); const out = new Set();
  try {
    const rows = (await db.prepare("SELECT DISTINCT username FROM user_permissions WHERE tenant_id=? AND permission IN ('LabourLog','FullAccess') AND value=1").bind(tid).all()).results || [];
    for (const r of rows) { const per = P.person(r.username); if (per && per.active !== false && lc(r.username) !== lc(except)) out.add(r.username); }
  } catch {}
  return [...out];
}

// ── The engineer's own week — what the office entered for them ──────────────
// Read-only. Hours for every confirmed day; a day still being entered reads "not
// entered yet". Money appears only once a director has approved the week, and
// only for a self-employed person (it is what their invoice will say) — exactly
// what their own timesheet page has always shown.
async function myWeek(env, tid, who, monday, cfg, P) {
  const db = tenantDB(env, tid);
  const days = weekDays(monday), from = days[0], to = days[6], today = londonDay();
  const per = P.person(who);
  const username = (per && per.username) || who;
  const e = P.effOf(username);
  const ids = days.map(d => dayId(d, username));
  const rows = (await db.prepare(`SELECT * FROM labour_days WHERE tenant_id=? AND id IN (${ids.map(() => "?").join(",")})`).bind(tid, ...ids).all()).results || [];
  const stored = new Map(rows.map(r => [r.day, shapeDay(r)]));
  let leave = {}, bank = {};
  try { const all = await approvedLeaveInRange(env, tid, from, to); for (const un of Object.keys(all || {})) if (lc(un) === lc(username)) leave = all[un] || {}; } catch {}
  try { bank = await bankHolidaysInRange(env, tid, from, to); } catch {}
  const wk = await db.prepare("SELECT status, data, approved_by, approved_at FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, monday).first();
  const status = (wk && wk.status) || "open", approved = status !== "open";
  const frozen = approved ? (safeParse(wk.data) || {}) : null;
  const frow = frozen ? ((frozen.sheet || []).find(p => lc(p.username) === lc(username)) || null) : null;
  const showMoney = approved && !!e.selfEmployed && !!frow;
  const qs = new Map((await queriesIn(env, tid, from, to, { username })).map(x => [x.day, x]));
  const officeEntered = !!cfg.officeEntryFrom && monday >= cfg.officeEntryFrom;
  const out = [], tot = { worked: 0, paidMins: 0, otMins: 0, leaveHours: 0, miles: 0 };
  for (const date of days) {
    const d = stored.get(date), fd = frow && frow.perDay ? frow.perDay[date] : null;
    const lv = leave[date] || null, bh = (!e.selfEmployed && bank[date]) ? bank[date] : null;
    const o = { date, state: date > today ? "future" : "notyet", query: qs.get(date) || null };
    if (bh) o.bank = bh.label || "Bank holiday";
    if (d && PAID(d.status)) {
      const rule = ruleOfDay(d, cfg, P, username);
      const c = computeDay(d, rule, e, cfg);
      // Once approved, the hours shown are the APPROVED ones (a later edit shows only after a re-approve).
      const paid = (fd && PAID(fd.status) && fd.paidMins != null) ? fd.paidMins : c.paid;
      const ot = (fd && PAID(fd.status)) ? (fd.otMins || 0) : (c.otMins || 0);
      Object.assign(o, { state: "entered", rule, leftHome: rule === "onsite" ? "" : (d.leftHome || ""), gotHome: rule === "onsite" ? "" : (d.gotHome || ""),
        stops: (d.stops || []).map(s => ({ name: s.name || s.code || (s.kind === "supplier" ? "Supplier" : "Site"), kind: s.kind === "supplier" ? "supplier" : "site",
          arrive: s.arrive || "", leave: s.leave || "", mins: Number(s.mins) || 0 })),
        paidMins: paid, otMins: ot, commute: c.commute || 0, lunch: c.lunch || 0, noLunch: !!d.noLunch, dayRate: e.rateType === "day",
        doorMins: c.dd, onSiteMins: c.onSite, travelMins: c.travelMin, miles: d.fuel === "allowance" ? (c.miles || 0) : 0 });
      tot.worked++; if (paid != null) tot.paidMins += paid; tot.otMins += ot; tot.miles += o.miles;
      if (showMoney && fd && PAID(fd.status)) { o.pay = fd.pay; o.fuel = fd.fuel || 0; }
    } else if (d && d.status === "none") {
      o.state = "none";
      const ab = absenceOf(d);
      if (ab) {
        o.absence = ab.label;
        if (ab.paid) {
          const hours = (fd && fd.status === "none" && fd.hours != null) ? fd.hours : (d.leaveHours != null ? Number(d.leaveHours) : null);
          o.state = "leave"; o.leave = { type: ab.label, half: "", hours: hours == null ? null : hours, absence: true };
          if (hours != null) tot.leaveHours += Number(hours) || 0;
        }
      }
    }
    if (o.state !== "entered" && !o.absence && (lv || bh)) {
      const hours = fd && fd.status === "off" ? fd.hours : ((d && d.leaveHours != null) ? Number(d.leaveHours) : null);
      o.state = "leave"; o.leave = { type: bh ? (bh.label || "Bank holiday") : (lv.type || "Holiday"), half: (!bh && lv && lv.half) || "", hours: hours == null ? null : hours };
      if (hours != null) tot.leaveHours += Number(hours) || 0;
    } else if (o.state === "entered" && lv && lv.half) { o.leave = { type: lv.type || "Holiday", half: lv.half, hours: (d && d.leaveHours != null) ? Number(d.leaveHours) : null }; }
    out.push(o);
  }
  tot.miles = Math.round(tot.miles * 10) / 10;
  const money = showMoney ? { rate: frow.rate || null, rateType: frow.rateType || "hour", otMult: frow.otMult || 0,
    pay: frow.pay || 0, otPay: frow.otPay || 0, leavePay: frow.leavePay || 0, fuel: frow.fuel || 0, total: r2((frow.total != null ? frow.total : (frow.pay || 0)) + (frow.fuel || 0)) } : null;
  return { week: monday, officeEntered, officeEntryFrom: cfg.officeEntryFrom || "", username, name: (per && per.name) || username,
    employment: (per && per.employment) || "Employed", selfEmployed: !!e.selfEmployed, status, locked: approved,
    approvedBy: approved ? (wk.approved_by || "") : "", approvedAt: approved ? (wk.approved_at || "") : "",
    onSheet: !!(frow && (frow.worked || frow.leaveHours)), days: out, totals: tot, money };
}

// One person's APPROVED week, as the self-employed invoice needs it: the frozen
// sheet row (the figures a director approved) plus a line per day. Not approved
// → { approved:false }. Used by timesheets.js (dynamic import — no import cycle).
export async function approvedWeekFor(env, tid, username, monday) {
  await ensureTables(env);
  const db = tenantDB(env, tid);
  const wk = await db.prepare("SELECT status, data, approved_by, approved_at FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, monday).first();
  if (!wk || wk.status === "open") return { approved: false };
  const frozen = safeParse(wk.data) || {};
  const row = (frozen.sheet || []).find(p => lc(p.username) === lc(username)) || null;
  const out = { approved: true, status: wk.status, approvedBy: wk.approved_by || "", approvedAt: wk.approved_at || "", row, lines: [] };
  if (!row) return out;
  const days = weekDays(monday), ids = days.map(d => dayId(d, username));
  const rows = (await db.prepare(`SELECT * FROM labour_days WHERE tenant_id=? AND id IN (${ids.map(() => "?").join(",")})`).bind(tid, ...ids).all()).results || [];
  const stored = new Map(rows.map(r => [r.day, shapeDay(r)]));
  for (const date of days) {
    const pd = row.perDay && row.perDay[date]; if (!pd) continue;
    if (PAID(pd.status)) {
      const d = stored.get(date);
      const names = d ? [...new Set((d.stops || []).filter(s => s.kind !== "supplier").map(s => s.name || s.code).filter(Boolean))] : [];
      out.lines.push({ date, kind: "work", desc: names.join(", ") || "Site work", paidMins: pd.paidMins || 0, otMins: pd.otMins || 0, pay: pd.pay, fuel: pd.fuel || 0, miles: pd.fuel ? (pd.miles || 0) : 0 });
    } else if (pd.status === "off" && Number(pd.hours) > 0) out.lines.push({ date, kind: "leave", desc: pd.leave || "Leave", hours: Number(pd.hours) });
    else if (pd.status === "none" && pd.paid && Number(pd.hours) > 0) out.lines.push({ date, kind: "leave", desc: pd.absence || "Leave", hours: Number(pd.hours) });
  }
  return out;
}

// ── Charging confirmed labour to jobs ───────────────────────────────────────
// A confirmed day is split across the jobs on it:
//   · time ON SITE belongs to that job;
//   · each JOURNEY (its driving time and its miles) belongs to the job it was
//     driven TO; the drive home belongs to the last job of the day;
//   · a supplier stop — and the drive to it — belongs to the next job.
// The day's pay (overtime included) is shared across the jobs by PAID minutes,
// labelled on-site or driving, so the jobs always add back up to the day's pay;
// fuel follows the miles.
function allocateDay(d, c, eff, cfg) {
  eff = eff || NO_EFF;
  const lh = toMin(d.leftHome); let gh = toMin(d.gotHome);
  if (lh != null && gh === lh) gh = null;
  const night = lh != null && gh != null && gh < lh; if (night) gh += 1440;
  const rows = (Array.isArray(d.stops) ? d.stops : []).map(s => {
    let a = toMin(s.arrive), l = toMin(s.leave);
    if (a != null && l != null) { if (l < a) l += 1440; if (night && a < lh) { a += 1440; l += 1440; } } else { a = null; l = null; }
    return { s, a, l, site: s.kind !== "supplier", on: a != null ? l - a : (Number(s.mins) || 0), miles: Number(s.legMi) || 0, drive: 0 };
  });
  // Timed stops in time order (an untimed stop keeps its place in the list).
  const timed = rows.filter(r => r.a != null).sort((x, y) => x.a - y.a); let ti = 0;
  const seq = rows.map(r => r.a != null ? timed[ti++] : r);
  let prev = lh, firstTimed = null, lastTimed = null;
  for (const r of seq) {
    if (r.a == null) continue;
    if (prev != null) r.drive = Math.max(0, r.a - prev);
    prev = prev == null ? r.l : Math.max(prev, r.l);
    if (!firstTimed) firstTimed = r; lastTimed = r;
  }
  const homeDrive = (gh != null && lastTimed) ? Math.max(0, gh - prev) : 0;
  const homeMiles = Number((d.homeLeg || {}).legMi) || 0;
  const rule = c.rule, cap = Number(cfg.capMins) || 30, cm = eff.commute ? (eff.commuteMins || 30) : 0;
  const paidDrive = r => rule === "onsite" ? 0 : r !== firstTimed ? r.drive : rule === "capped" ? Math.min(cap, r.drive) : Math.max(0, r.drive - cm);
  const paidHome = rule === "onsite" ? 0 : rule === "capped" ? Math.min(cap, homeDrive) : Math.max(0, homeDrive - cm);
  const sites = seq.filter(r => r.site);
  if (!sites.length) return [];
  const acc = new Map(sites.map(r => [r, { stop: r.s, siteMins: r.on, driveMins: 0, wS: 0, wD: 0, miles: 0 }]));
  const siteTotal = sites.reduce((t, r) => t + r.on, 0);
  const siteScale = siteTotal > 0 ? Math.max(0, siteTotal - (c.lunch || 0)) / siteTotal : 1;   // lunch comes off time on site
  seq.forEach((r, i) => {
    const t = r.site ? r : (seq.slice(i + 1).find(x => x.site) || seq.slice(0, i).reverse().find(x => x.site));
    const a = acc.get(t);
    if (r.site) a.wS += r.on * siteScale; else { a.driveMins += r.on; a.wD += r.on; }
    a.driveMins += r.drive; a.wD += paidDrive(r); a.miles += r.miles;
  });
  const last = acc.get(sites[sites.length - 1]);
  last.driveMins += homeDrive; last.wD += paidHome; last.miles += homeMiles;
  const list = [...acc.values()];
  const W = list.reduce((t, a) => t + a.wS + a.wD, 0), pay = c.pay || 0, perMile = c.miles > 0 ? (c.fuel || 0) / c.miles : 0;
  return list.map(a => ({ stop: a.stop, siteMins: a.siteMins, driveMins: a.driveMins, miles: a.miles, fuel: a.miles * perMile,
    wagesSite: W > 0 ? pay * a.wS / W : pay / list.length, wagesDrive: W > 0 ? pay * a.wD / W : 0 }));
}

const isProjCode = c => /^p\d/i.test(String(c || "").trim());
const blankRow = (key, type) => ({ key, type, name: "", code: "", ref: "", jobId: "", projectId: "", cat: null, status: "", value: null,
  siteMins: 0, driveMins: 0, wagesSite: 0, wagesDrive: 0, fuel: 0, miles: 0, materials: 0, subcon: 0, poCount: 0, unpriced: 0, visits: 0,
  people: new Map(), byDay: [], pos: [] });
// Confirmed labour grouped by what it was FOR: a project, else the job
// (incident), else the site. A project on its own P-number site is keyed on that
// number (two projects sharing one number are kept apart by project id); a
// project LINKED to an existing site is keyed on the project itself, so its
// labour never merges with other work at that site.
const projKey = (projectId, code, dupByCode) => {
  const c = String(code || "").trim().toLowerCase();
  if (isProjCode(c)) { const dup = dupByCode && dupByCode.get(c); return "c:" + c + ((dup && dup.size > 1 && projectId) ? "|" + projectId : ""); }
  return projectId ? "p:" + projectId : "c:" + c;
};
// Which cost row a stop belongs to (shared by labour and the directors' visits).
const costKeyOf = (s, projByCode) => {
  const code = String(s.code || "").trim().toLowerCase();
  if (s.projectId || s.siteType === "project" || s.cat === "project" || isProjCode(s.code)) return { type: "project", key: projKey(s.projectId || "", code, projByCode) };
  if (s.jobId) return { type: "job", key: "j:" + s.jobId };
  if (code) return { type: "site", key: "c:" + code };
  return { type: "site", key: "n:" + String(s.name || "").trim().toLowerCase() };
};
function buildJobCosts(rows, cfg, P, projByNumber) {
  const days = rows.map(shapeDay);
  const projByCode = new Map();
  for (const [k, set] of (projByNumber || new Map())) projByCode.set(k, new Set(set));
  for (const d of days) for (const s of (Array.isArray(d.stops) ? d.stops : [])) {
    if (!s.code || !s.projectId) continue; const k = String(s.code).toLowerCase();
    if (!projByCode.has(k)) projByCode.set(k, new Set()); projByCode.get(k).add(String(s.projectId));
  }
  const keyOf = s => costKeyOf(s, projByCode);
  const start = (cfg && cfg.startDate) || "";               // days before this are not chased
  const map = new Map(); let pending = 0;
  for (const d of days) {
    if (!PAID(d.status)) { if (d.status !== "off" && d.status !== "none" && !(start && d.day < start)) pending++; continue; }
    const e = P.effOf(d.username);
    const c = computeDay(d, ruleOfDay(d, cfg, P, d.username), e, cfg);
    const per = P.person(d.username); const name = (per && per.name) || d.name || d.username;
    const siteOnly = d.basis === "site";
    for (const a of allocateDay(d, c, e, cfg)) {
      const { key, type } = keyOf(a.stop);
      let r = map.get(key);
      if (!r) { r = Object.assign(blankRow(key, type), { name: a.stop.name || "(unnamed site)", code: a.stop.code || "", ref: type === "job" ? (a.stop.ref || "") : "",
        jobId: type === "job" ? String(a.stop.jobId) : "", projectId: a.stop.projectId || "", cat: a.stop.cat || null }); map.set(key, r); }
      r.siteMins += a.siteMins; r.driveMins += a.driveMins; r.wagesSite += a.wagesSite; r.wagesDrive += a.wagesDrive; r.fuel += a.fuel; r.miles += a.miles; r.visits++;
      const pk = lc(d.username); let pp = r.people.get(pk);
      if (!pp) { pp = { name, siteMins: 0, driveMins: 0, wages: 0, fuel: 0, miles: 0, days: new Set(), siteOnly: new Set(), noRate: !e.rate && !e.noCost, noCost: !!e.noCost }; r.people.set(pk, pp); }
      pp.siteMins += a.siteMins; pp.driveMins += a.driveMins; pp.wages += a.wagesSite + a.wagesDrive; pp.fuel += a.fuel; pp.miles += a.miles; pp.days.add(d.day);
      const bd = { day: d.day, name, siteMins: a.siteMins, driveMins: a.driveMins, wagesSite: r2(a.wagesSite), wagesDrive: r2(a.wagesDrive), fuel: r2(a.fuel), miles: a.miles };
      if (siteOnly) { bd.siteOnly = true; pp.siteOnly.add(d.day); }
      if (e.noCost) bd.noCost = true; else if (!e.rate) bd.noRate = true;
      r.byDay.push(bd);
    }
  }
  return { map, pending, projByCode };
}
// The directors' own time on site — shown on a project/site as visits and hours,
// NEVER costed. From their SiteLog scans; a scan with no real sign-out (or an
// absurdly long one) counts as a visit with no time. → Map(cost key → [person]).
async function directorVisits(env, tid, P, from, to, projByCode) {
  const out = new Map();
  if (!env.SITELOG_DB) return out;
  const names = new Map();
  for (const d of await directors(env, tid)) { const per = P.person(d.username); const nm = (per && per.name) || d.username; names.set(lc(d.username).trim(), nm); names.set(lc(nm).trim(), nm); }
  const keys = [...names.keys()].filter(Boolean);
  if (!keys.length) return out;
  const ph = keys.map(() => "?").join(",");
  let rows = [];
  try {
    rows = (await env.SITELOG_DB.prepare(`SELECT v.site_code, v.check_in_at, v.check_out_at, v.auto_checkout, v.provided_site_name, p.portal_username, p.first_name, p.last_name FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.is_transfer_pending,0)=0 AND (lower(trim(COALESCE(p.portal_username,''))) IN (${ph}) OR lower(trim(COALESCE(p.first_name,'')||' '||COALESCE(p.last_name,''))) IN (${ph}))`)
      .bind(naive(dayWindowIso(from).startIso), naive(dayWindowIso(to).endIso), ...keys, ...keys).all()).results || [];
  } catch { return out; }
  if (!rows.length) return out;
  const linker = makeLinker(env, tid);
  const st = await linker.loadSites();
  let reg; try { reg = await loadRegister(env, tid); } catch { reg = { byCode: {}, byNorm: {} }; }
  const stops = rows.map(v => {
    const raw = String(v.site_code || "").trim();
    let hit = null; try { hit = resolveSiteCode(reg, raw); } catch {}
    const code = hit ? String(hit.siteNumber || "").trim() : (st.nameByCode.has(raw) ? raw : "");
    return { kind: "site", name: (hit && hit.name) || (code && st.nameByCode.get(code)) || v.provided_site_name || raw, code, cat: null, v };
  });
  await linker.link([stops]);
  for (const s of stops) {
    const v = s.v, name = names.get(lc(v.portal_username).trim()) || names.get(lc([v.first_name, v.last_name].filter(Boolean).join(" ")).trim());
    if (!name) continue;
    const { key } = costKeyOf(s, projByCode);
    const a = parseTs(v.check_in_at), b = parseTs(v.check_out_at);
    const mins = (v.check_out_at && Number(v.auto_checkout) !== 1 && b > a) ? Math.round((b - a) / 60000) : null;
    const timed = mins != null && mins <= LONG_STOP_MINS;
    if (!out.has(key)) out.set(key, new Map());
    const m = out.get(key); let o = m.get(name);
    if (!o) { o = { name, visits: 0, mins: 0, noOut: 0, first: "", last: "" }; m.set(name, o); }
    o.visits++; if (timed) o.mins += mins; else o.noOut++;
    const day = londonDateOf(v.check_in_at);
    if (day) { if (!o.first || day < o.first) o.first = day; if (!o.last || day > o.last) o.last = day; }
  }
  for (const [k, m] of out) out.set(k, [...m.values()].sort((x, y) => y.mins - x.mins || y.visits - x.visits));
  return out;
}

// Labour + what was bought for the job: every PO (materials and subcontractors)
// from the PO system lands on its job (job_id), else the site/project it names.
async function jobCostsReport(env, tid, from, to, cfg, P, opts) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
  // The projects themselves: their names, and which share a number.
  let projs = [];
  try { projs = (await db.prepare("SELECT id, number, name, site_number FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; }
  catch { try { projs = (await db.prepare("SELECT id, number, name FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; } catch {} }
  const projById = new Map(), projByNumber = new Map(), projByName = new Map();
  for (const pr of projs) {
    projById.set(String(pr.id), pr);
    const k = lc(pr.number).trim(); if (k) { if (!projByNumber.has(k)) projByNumber.set(k, new Set()); projByNumber.get(k).add(String(pr.id)); }
    const nk = lc(pr.name).trim(); if (nk) projByName.set(nk, projByName.has(nk) ? null : pr);   // a name two projects share points at neither
  }
  // Where a project's cost lives: its own P-number site, else (linked to an existing site) the project itself.
  const keyOfProject = pr => { const own = !pr.site_number || lc(pr.site_number) === lc(pr.number); return projKey(String(pr.id), own ? pr.number : pr.site_number, dupes); };
  const { map, pending, projByCode: dupes } = buildJobCosts(rows, cfg, P, projByNumber);
  let pos = null, reg = null;
  if (env.PO_DB) {
    const base = " FROM po_log WHERE (deleted IS NULL OR deleted=0) AND substr(issued_at,1,10) BETWEEN ? AND ?";
    try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, description, cost_ex_vat, cost_category, job_id, job_ref, vehicle_reg, substr(issued_at,1,10) AS d" + base).bind(from, to).all()).results || []; }
    catch { try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, cost_ex_vat, cost_category, substr(issued_at,1,10) AS d" + base).bind(from, to).all()).results || []; } catch { pos = null; } }
  }
  const ids = new Set();
  for (const r of map.values()) if (r.jobId) ids.add(String(r.jobId));
  for (const po of pos || []) if (po.job_id) ids.add(String(po.job_id));
  const jobs = new Map(), idList = [...ids];
  for (let i = 0; i < idList.length; i += 40) {
    const chunk = idList.slice(i, i + 40);
    try {
      const rs = (await db.prepare(`SELECT id, helpdesk_ref, site_code, status, json_extract(data,'$.siteName') AS site_name, json_extract(data,'$.orderValue') AS order_value, json_extract(data,'$.projectId') AS project_id FROM sla_jobs WHERE tenant_id=? AND id IN (${chunk.map(() => "?").join(",")})`)
        .bind(tid, ...chunk).all()).results || [];
      for (const j of rs) jobs.set(String(j.id), { ref: j.helpdesk_ref || "", code: String(j.site_code || "").trim(), siteName: j.site_name || "", status: j.status || "",
        value: Number(j.order_value) > 0 ? Number(j.order_value) : null, projectId: j.project_id || "" });
    } catch {}
  }
  const rowFor = (key, type, meta) => { let r = map.get(key); if (!r) { r = Object.assign(blankRow(key, type), meta); map.set(key, r); } return r; };
  for (const po of pos || []) {
    if (String(po.vehicle_reg || "").trim()) continue;                 // a van's own running cost, not a job's
    const jm = po.job_id ? jobs.get(String(po.job_id)) : null;
    let r;
    const named = !jm ? projByName.get(lc(po.site).trim()) : null;       // the PO system lists live projects by NAME
    if (jm && !isProjCode(jm.code) && !jm.projectId) r = rowFor("j:" + po.job_id, "job", { name: jm.siteName || po.site || "", code: jm.code, ref: jm.ref, jobId: String(po.job_id) });
    else if (jm && jm.projectId) r = rowFor(projKey(String(jm.projectId), jm.code, dupes), "project", { name: jm.siteName || po.site || "", code: jm.code, projectId: String(jm.projectId) });
    else if (named) r = rowFor(keyOfProject(named), "project", { name: named.name, code: named.number || "", projectId: String(named.id) });
    else {
      let code = (jm && jm.code) || "", name = (jm && jm.siteName) || po.site || "";
      if (!code && po.site) {
        if (!reg) { try { reg = await loadRegister(env, tid); } catch { reg = { byCode: {}, byNorm: {} }; } }
        let hit = null; try { hit = resolveSite(reg, po.site); } catch {}
        if (hit) { code = String(hit.siteNumber || "").trim(); name = hit.name || name; }
      }
      if (code) { const k = "c:" + code.toLowerCase(); const have = [...map.keys()].find(x => x === k || x.startsWith(k + "|")); r = rowFor(have || k, isProjCode(code) ? "project" : "site", { name, code }); }
      else r = rowFor("n:" + lc(name).trim(), "site", { name: name || "(no site on the PO)" });
    }
    const cost = po.cost_ex_vat == null ? null : (Number(po.cost_ex_vat) || 0);
    const sub = lc(po.cost_category) === "subcontractor";
    if (cost == null) r.unpriced++; else if (sub) r.subcon += cost; else r.materials += cost;
    r.poCount++;
    r.pos.push({ po: po.po_number, supplier: po.supplier || "", description: String(po.description || "").slice(0, 200), cost, d: po.d || "", sub });
  }
  // One job/project being looked at → add the directors' own visits (not a cost).
  let dirVisits = null;
  if (opts && opts.directors) { try { dirVisits = await directorVisits(env, tid, P, from, to, dupes); } catch { dirVisits = null; } }
  const out = [];
  const totals = { siteMins: 0, driveMins: 0, wagesSite: 0, wagesDrive: 0, fuel: 0, miles: 0, materials: 0, subcon: 0, unpriced: 0, total: 0 };
  for (const r of map.values()) {
    if (dirVisits) { const dv = dirVisits.get(r.key); if (dv && dv.length) r.directors = dv; }
    const jm = r.jobId ? jobs.get(String(r.jobId)) : null;
    if (jm) { if (!r.ref) r.ref = jm.ref; if (!r.code) r.code = jm.code; if (jm.siteName) r.name = jm.siteName; r.status = jm.status; r.value = jm.value; }
    if (r.type === "project") {
      // Show the PROJECT's own name and number, however its labour was keyed.
      let pr = null;
      if (r.key.startsWith("p:")) pr = projById.get(r.key.slice(2));
      else if (r.key.includes("|")) pr = projById.get(r.key.split("|")[1]);
      else { const ids = projByNumber.get(r.key.slice(2)); if (ids && ids.size === 1) pr = projById.get([...ids][0]); else if (r.projectId) pr = projById.get(String(r.projectId)); }
      if (pr) { r.name = pr.name || r.name; r.code = pr.number || r.code; r.projectId = String(pr.id); }
    }
    // Two things that make a total LOWER than the truth, said out loud: days costed
    // on site time only (no travel or fuel), and people with no pay rate (£0 wages).
    // …and a third that is NOT a gap: people paid through a subcontractor's PO
    // (their hours show here, their cost is under Purchase orders).
    r.siteOnly = 0; r.noRate = 0; r.noCost = 0;
    r.people = [...r.people.values()].map(p => { const so = p.siteOnly ? p.siteOnly.size : 0; r.siteOnly += so; if (p.noRate) r.noRate++; if (p.noCost) r.noCost++;
      const o = { name: p.name, siteMins: p.siteMins, driveMins: p.driveMins, wages: r2(p.wages), fuel: r2(p.fuel), miles: p.miles, days: p.days.size };
      if (so) o.siteOnly = so; if (p.noRate) o.noRate = true; if (p.noCost) o.noCost = true; return o; })
      .sort((a, b) => (b.wages + b.fuel) - (a.wages + a.fuel) || b.siteMins - a.siteMins);
    r.byDay.sort((a, b) => a.day < b.day ? 1 : a.day > b.day ? -1 : a.name.localeCompare(b.name));
    r.pos.sort((a, b) => String(b.d).localeCompare(String(a.d)));
    for (const k of ["wagesSite", "wagesDrive", "fuel", "materials", "subcon"]) r[k] = r2(r[k]);
    r.total = r2(r.wagesSite + r.wagesDrive + r.fuel + r.materials + r.subcon);
    for (const k of Object.keys(totals)) totals[k] += Number(r[k]) || 0;
    out.push(r);
  }
  for (const k of ["wagesSite", "wagesDrive", "fuel", "materials", "subcon", "total"]) totals[k] = r2(totals[k]);
  out.sort((a, b) => b.total - a.total || b.siteMins - a.siteMins);
  return { from, to, rows: out, totals, pending, poLinked: pos != null };
}

// ── Who was expected / confirmed / off / still to do, day by day ────────────
// ONE tally for the calendar, the office's "yesterday isn't all in" reminder and
// the week's "every day accounted for" check.
//   expected  = anyone who worked (job-app time / a SiteLog scan), was booked
//               (scheduler) or has a stored row that day — PLUS, on a working day
//               the rule covers, every EVERYDAY person (see accountScope);
//   resolved  = confirmed · a "wasn't in" with a reason · approved leave
//               (a bare "didn't work" resolves anyone the rule doesn't cover);
//   held      = a SiteLog sign-in with no real sign-out, not yet touched.
async function rangeTally(env, tid, first, last, cfg, P) {
  const db = tenantDB(env, tid);
  const { startIso } = dayWindowIso(first);
  const { endIso } = dayWindowIso(last);
  let srows = [], segRows = [], jobRows = [], slRows = [], leave = {}, bank = {};
  try { srows = (await db.prepare("SELECT day, username, status, data FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, first, last).all()).results || []; } catch {}
  try { segRows = (await db.prepare("SELECT username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
  try { jobRows = (await db.prepare("SELECT assigned_to, status, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
  try { leave = await approvedLeaveInRange(env, tid, first, last); } catch {}
  try { bank = (await bankHolidaysInRange(env, tid, first, last)) || {}; } catch {}
  if (env.SITELOG_DB) { try { slRows = (await env.SITELOG_DB.prepare("SELECT v.check_in_at, v.person_id, (v.check_out_at IS NULL OR v.auto_checkout=1) AS nosign, p.portal_username, p.first_name, p.last_name FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.is_transfer_pending,0)=0").bind(naive(startIso), naive(endIso)).all()).results || []; } catch {} }
  const today = londonDay((env && env.__labourNow) ? new Date(env.__labourNow) : new Date()), everyday = everydaySet(cfg, P);
  const map = {};
  const cell = d => (map[d] || (map[d] = { expected: new Set(), confirmed: new Set(), off: new Set(), none: new Set(), bare: new Set(), touched: new Set(), held: new Set(), must: new Set() }));
  for (const r of srows) {
    const d = r.day; if (!d) continue;
    const k = lc(r.username); const g = cell(d);
    if (r.status === "off") { g.off.add(k); continue; }
    g.expected.add(k);
    if (PAID(r.status)) g.confirmed.add(k);
    else if (r.status === "none") { if (absenceOf(safeParse(r.data))) g.none.add(k); else g.bare.add(k); }
    else if (stillNoSignOut(r.data)) g.held.add(k);      // a saved draft whose SiteLog sign-out is still missing
    else g.touched.add(k);
  }
  for (const r of segRows) { const d = londonDateOf(r.started_at); if (!d || d < first || d > last) continue; const k = lc(r.username); if (k) cell(d).expected.add(k); }
  for (const r of jobRows) {
    const d = londonDateOf(r.scheduled_at); if (!d || d < first || d > last || DEAD_JOB(r.status)) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate || data.seriesSkipped) continue;
    const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
    for (const e of engs) { const u = P.nameMap[normId(e)]; if (u) cell(d).expected.add(lc(u)); }
  }
  for (const r of slRows) { const d = londonDateOf(r.check_in_at); const u = sitelogWho(P, r); if (d && u && d >= first && d <= last) { cell(d).expected.add(lc(u)); if (Number(r.nosign)) cell(d).held.add(lc(u)); } }
  // The everyday people are expected on every working day the rule covers — days
  // already gone only (today's hours are entered tomorrow).
  for (let d = first; d <= last; d = addDays(d, 1)) {
    if (d >= today || bank[d] || !accountScope(cfg, d)) continue;
    const g = cell(d);
    for (const k of everyday) { const per = P.byLc.get(k); if (per && per.active !== false) { g.expected.add(k); g.must.add(k); } }
  }
  for (const un of Object.keys(leave || {})) for (const d of Object.keys(leave[un] || {})) { if (map[d] && map[d].expected.has(lc(un)) && !map[d].confirmed.has(lc(un))) { map[d].off.add(lc(un)); } }
  const days = {}, detail = {};
  const nameOf = k => (P.byLc.get(k) || {}).name || k;
  for (const d of Object.keys(map)) {
    const g = map[d];
    const resolved = k => g.confirmed.has(k) || g.none.has(k) || g.off.has(k) || (g.bare.has(k) && !g.must.has(k));
    const who = [];
    let outstanding = 0, held = 0;
    for (const k of g.expected) {
      if (resolved(k)) continue;
      const isHeld = g.held.has(k) && !g.touched.has(k);
      if (isHeld) held++; else outstanding++;
      who.push({ username: (P.byLc.get(k) || {}).username || k, name: nameOf(k), must: g.must.has(k),
        why: g.bare.has(k) ? "marked as not in — needs a reason" : isHeld ? "no SiteLog sign-out" : g.touched.has(k) ? "started, not confirmed" : "not entered" });
    }
    let expected = [...g.expected].filter(k => !g.none.has(k) && !g.bare.has(k) && !g.off.has(k)).length;
    if (cfg.startDate && d < cfg.startDate) { outstanding = 0; held = 0; expected = g.confirmed.size; who.length = 0; }   // before Daily Labour's start date: nothing is chased
    days[d] = { expected, confirmed: g.confirmed.size, off: g.off.size, none: g.none.size + g.bare.size, held, outstanding };
    detail[d] = who.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  return { days, detail, bank };
}
// Is every working day of a week accounted for, for the everyday people? (Only
// asked of a week the office enters, with the rule switched on.)
async function weekAccount(env, tid, weekStart, cfg, P, tally) {
  const on = !!(cfg.mustAccount && cfg.officeEntryFrom && weekStart >= cfg.officeEntryFrom);
  if (!on) return { on: false, missing: [] };
  const days = weekDays(weekStart);
  const t = tally || await rangeTally(env, tid, days[0], days[6], cfg, P);
  const missing = [];
  for (const d of days) for (const w of (t.detail[d] || [])) if (w.must) missing.push({ day: d, username: w.username, name: w.name, why: w.why });
  return { on: true, missing };
}

// ── What needs someone's attention (the portal-wide pop-up + the reminders) ──
// From the switch-over week:
//   enter   — the office: a working day already gone whose hours aren't all in
//             (the most recent first), in a week not yet approved;
//   approve — the directors: last week (and any earlier one) not yet approved,
//             from Monday 07:00.
// Worked out once a minute per isolate (VALUES only are kept — never a promise).
const STATE_MEMO = new Map();
const ENTER_FROM_HOUR = 8, APPROVE_FROM_HOUR = 7, REMIND_TO_HOUR = 17;
const nowOf = env => (env && env.__labourNow) ? new Date(env.__labourNow) : new Date();   // (a test can set the clock)
async function labourState(env, tid, cfg, P, now = nowOf(env)) {
  const today = londonDay(now), hm = londonHM(now.toISOString());
  const hit = STATE_MEMO.get(tid);
  if (hit && hit.key === today + hm.slice(0, 2) && Date.now() - hit.at < 60000 && !env.__labourNoMemo) return hit.value;
  const out = { enter: null, approve: null };
  const from0 = cfg.officeEntryFrom;
  if (from0 && today >= from0) {
    const db = tenantDB(env, tid);
    const thisMon = mondayOf(today);
    let first = addDays(thisMon, -28); if (first < from0) first = from0; if (cfg.startDate && cfg.startDate > first) first = cfg.startDate;
    const last = addDays(today, -1);
    let tally = null, approved = new Set();
    try { for (const r of ((await db.prepare("SELECT id, status FROM labour_week WHERE tenant_id=? AND id>=?").bind(tid, mondayOf(first)).all()).results || [])) if (r.status && r.status !== "open") approved.add(r.id); } catch {}
    if (first <= last) tally = await rangeTally(env, tid, first, last, cfg, P);
    if (tally) {
      // Days still to finish, newest first (weekends only when something was recorded on them).
      const open = [];
      for (let d = last; d >= first; d = addDays(d, -1)) {
        if (approved.has(mondayOf(d))) continue;
        const who = tally.detail[d] || []; if (who.length) open.push({ day: d, count: who.length, names: who.map(w => w.name) });
      }
      if (open.length) out.enter = { day: open[0].day, count: open[0].count, names: open[0].names.slice(0, 6), older: open.slice(1).map(x => ({ day: x.day, count: x.count })) };
      // Weeks that have ended and are not approved, newest first.
      const weeks = [];
      for (let w = addDays(thisMon, -7); w >= mondayOf(first) && w >= from0; w = addDays(w, -7)) {
        if (approved.has(w)) continue;
        let pending = 0; for (const d of weekDays(w)) pending += (tally.detail[d] || []).length;
        let queries = 0; try { queries = (await queriesIn(env, tid, w, addDays(w, 6), { openOnly: true })).length; } catch {}
        weeks.push({ week: w, pending, queries, ready: !pending && !queries });
      }
      // Last week falls due at Monday 07:00; anything older is already due.
      const due = weeks.filter(x => x.week < addDays(thisMon, -7) || today > thisMon || (toMin(hm) || 0) >= APPROVE_FROM_HOUR * 60);
      if (due.length) out.approve = Object.assign({ older: due.length - 1 }, due[0]);
    }
  }
  STATE_MEMO.set(tid, { key: today + hm.slice(0, 2), at: Date.now(), value: out });
  return out;
}
// The people who ENTER the hours: a Labour Log tick, not a director.
async function officeCapture(env, tid, P) {
  const db = tenantDB(env, tid); const out = [];
  try {
    const rows = (await db.prepare("SELECT DISTINCT username FROM user_permissions WHERE tenant_id=? AND permission='LabourLog' AND value=1 AND username NOT IN (SELECT username FROM user_permissions WHERE tenant_id=? AND permission='FullAccess' AND value=1)").bind(tid, tid).all()).results || [];
    for (const r of rows) { const per = P.person(r.username); if (per && per.active !== false && !per.extra) out.push(per.username); }
  } catch {}
  return out;
}
const lockKey = (week, row) => `${week}|${Math.round((row && row.paidMins) || 0)}|${Number((row && row.leaveHours) || 0)}|${Math.round((Number((row && row.total)) || 0) * 100)}`;
// One person's "your hours are locked in" notice: their newest approved week
// (within a fortnight of the approval) that they haven't acknowledged yet.
async function lockedNote(env, tid, me, cfg, P) {
  if (!cfg.officeEntryFrom || cfg.alerts.locked === false) return null;
  const per = P.person(me); if (!per || per.extra) return null;
  const db = tenantDB(env, tid);
  const since = new Date(nowOf(env).getTime() - 14 * 86400e3).toISOString();
  let wk = null, row = null;
  try {
    const rows = (await db.prepare("SELECT id, data, approved_by, approved_at FROM labour_week WHERE tenant_id=? AND status<>'open' AND id>=? AND approved_at>=? ORDER BY id DESC LIMIT 3").bind(tid, cfg.officeEntryFrom, since).all()).results || [];
    for (const r of rows) { const x = ((safeParse(r.data) || {}).sheet || []).find(p => lc(p.username) === lc(per.username)); if (x && (x.worked || x.leaveHours || x.absDays)) { wk = r; row = x; break; } }
  } catch { return null; }
  if (!wk) return null;
  const id = lockKey(wk.id, row);
  let seen = "";
  try { const u = await db.prepare("SELECT json_extract(profile,'$.prefs.labourLockSeen') AS v FROM users WHERE tenant_id=? AND username=?").bind(tid, per.username).first(); seen = (u && u.v) || ""; } catch {}
  if (seen === id) return null;
  const e = P.effOf(per.username);
  const note = { kind: "locked", id, week: wk.id, days: row.worked || 0, paidMins: Math.round(row.paidMins || 0), otMins: Math.round(row.otMins || 0), leaveHours: Number(row.leaveHours) || 0,
    approvedBy: (P.person(wk.approved_by) || {}).name || wk.approved_by || "", at: wk.approved_at || "", selfEmployed: !!e.selfEmployed, updated: !!seen && seen.split("|")[0] === wk.id };
  if (e.selfEmployed) {
    note.total = r2((Number(row.total != null ? row.total : row.pay) || 0) + (Number(row.fuel) || 0));
    try { const inv = await db.prepare("SELECT number, total FROM eng_invoices WHERE tenant_id=? AND username=? AND week=?").bind(tid, per.username, wk.id).first(); if (inv) note.invoice = { number: inv.number, total: inv.total }; } catch {}
    note.canInvoice = !note.invoice && !row.noCost && !row.noRate && note.total > 0;
  }
  return note;
}
// Everything one person should be shown now.
async function attentionFor(env, tid, me, perms, cfg, P) {
  const notes = [];
  const isDir = perms.FullAccess === "Yes", isCap = !isDir && perms.LabourLog === "Yes";
  if (cfg.officeEntryFrom && (isDir || isCap)) {
    const now = nowOf(env);
    const st = await labourState(env, tid, cfg, P, now);
    const a = cfg.alerts || {};
    const hour = Math.floor((toMin(londonHM(now.toISOString())) || 0) / 60), wd = !isWeekend(londonDay(now));
    if (st.enter && a.enter !== false && wd && hour >= ENTER_FROM_HOUR) {
      if (isCap) notes.push(Object.assign({ kind: "enter", id: "enter:" + st.enter.day }, st.enter));
      else if (!(await officeCapture(env, tid, P)).length) notes.push(Object.assign({ kind: "enter", id: "enter:" + st.enter.day, nobody: true }, st.enter));
    }
    if (st.approve && a.approve !== false && isDir) notes.push(Object.assign({ kind: "approve", id: "approve:" + st.approve.week }, st.approve));
  }
  try { const ln = await lockedNote(env, tid, me, cfg, P); if (ln) notes.push(ln); } catch {}
  return notes;
}

// ── Alerts ──────────────────────────────────────────────────────────────────
async function directors(env, tid) {
  const db = tenantDB(env, tid);
  try {
    const rows = (await db.prepare("SELECT u.username, u.email, u.status FROM users u JOIN user_permissions p ON p.tenant_id=u.tenant_id AND p.username=u.username WHERE u.tenant_id=? AND p.permission='FullAccess' AND p.value=1").bind(tid).all()).results || [];
    return rows.filter(r => String(r.status || "Active").toLowerCase() !== "disabled");
  } catch { return []; }
}
async function mail(env, tid, to, subject, html) {
  if (!to.length) return { ok: false };
  try {
    if (env.__labourMail) return await env.__labourMail({ to, subject, html });           // test hook
    const { sendSubconMail } = await import("./sla.js");
    return await sendSubconMail(env, tid, { to: to.join(","), subject, html });
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
async function pushTo(env, tid, usernames, payload, opts) {
  try {
    if (env.__labourPush) { for (const u of usernames) await env.__labourPush(u, payload, opts || {}); return; }   // test hook
    const { sendToUser, remindUser } = await import("./push.js");
    // A repeat reminder goes to the phone only — it must not pile up in the bell.
    for (const u of usernames) { try { await ((opts && opts.remind) ? remindUser : sendToUser)(env, tid, u, payload); } catch {} }
  } catch {}
}
async function resolveTag(env, tid, tag, outcome) {
  try {
    if (env.__labourResolve) return void (await env.__labourResolve(tag, outcome));   // test hook
    const { resolveNotificationsByTag } = await import("./push.js"); await resolveNotificationsByTag(env, tid, tag, outcome);
  } catch {}
}
const REMIND_KEY = tid => `labour:reminded:${tid}`;
// Cron (every 5-min tick; self-gates on London time; one send per hour slot).
//   The office  — every hour 08:00–17:00 on a working day while a day already
//                 gone still has hours to enter (to the directors instead, if
//                 nobody in the office has the Labour Log tick).
//   Directors   — from Monday 07:00, every two hours to 17:00 on working days,
//                 while a week that has ended is not approved.
// The first of each is a normal notification (it stays in the bell until dealt
// with); the repeats go to the phone only.
export async function sweepLabourReminders(env, tid = 1, now = new Date()) {
  try {
    await ensureTables(env);
    const cfg = await getCfg(env, tid); const a = cfg.alerts || {};
    if (!cfg.officeEntryFrom || (a.enter === false && a.approve === false)) return { skipped: "off" };
    const today = londonDay(now), hm = londonHM(now.toISOString()), hour = Math.floor((toMin(hm) || 0) / 60);
    if (today < cfg.officeEntryFrom || isWeekend(today) || hour < APPROVE_FROM_HOUR || hour > REMIND_TO_HOUR) return { skipped: "not due" };
    if (await isBankDay(env, tid, today)) return { skipped: "bank holiday" };
    const db = tenantDB(env, tid);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, REMIND_KEY(tid)).first();
    const state = (row && safeParse(row.value)) || {};
    const slot = today + " " + String(hour).padStart(2, "0");
    const wantEnter = a.enter !== false && hour >= ENTER_FROM_HOUR && state.enterSlot !== slot;
    const wantApprove = a.approve !== false && (hour - APPROVE_FROM_HOUR) % 2 === 0 && state.approveSlot !== slot;
    if (!wantEnter && !wantApprove) return { skipped: "sent this hour" };
    // Claim the slot BEFORE sending so an overlapping tick can't double-send.
    if (wantEnter) state.enterSlot = slot;
    if (wantApprove) state.approveSlot = slot;
    const save = () => db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, REMIND_KEY(tid), JSON.stringify(state)).run();
    await save();
    const P = await loadPeople(env, tid, cfg);
    const st = await labourState(env, tid, cfg, P, now);
    const sent = [];
    if (wantEnter) {
      const x = st.enter;
      // Yesterday's nudge is finished with once that day is all in (or a newer day has taken over).
      if (state.enterDay && (!x || x.day !== state.enterDay)) { await resolveTag(env, tid, "labour-enter:" + state.enterDay, { body: niceDay(state.enterDay) + " — all entered." }); state.enterDay = ""; }
      if (x) {
        let to = await officeCapture(env, tid, P), nobody = false;
        if (!to.length) { to = (await directors(env, tid)).map(d => d.username); nobody = true; }
        const first = state.enterDay !== x.day;
        const more = x.older.length ? ` (+${x.older.length} earlier day${x.older.length > 1 ? "s" : ""})` : "";
        await pushTo(env, tid, to, { title: `⏱ ${niceDay(x.day)}: ${x.count} ${x.count === 1 ? "person's hours" : "people's hours"} still to enter`,
          body: (nobody ? "Nobody in the office has the Labour Log tick, so no one is entering hours. " : "") + x.names.slice(0, 4).join(", ") + (x.count > 4 ? "…" : "") + more,
          url: "/labour-log.html#day=" + x.day, tag: "labour-enter:" + x.day, actionable: true }, first ? null : { remind: true });
        state.enterDay = x.day; sent.push("enter");
      }
    }
    if (wantApprove) {
      const x = st.approve;
      if (state.approveWeek && (!x || x.week !== state.approveWeek)) state.approveWeek = "";
      if (x) {
        const to = (await directors(env, tid)).map(d => d.username);
        const first = state.approveWeek !== x.week;
        const waiting = [x.pending ? `${x.pending} day${x.pending > 1 ? "s" : ""} not entered` : "", x.queries ? `${x.queries} quer${x.queries > 1 ? "ies" : "y"} open` : ""].filter(Boolean).join(", ");
        await pushTo(env, tid, to, { title: x.ready ? `✅ Week of ${niceDay(x.week)} is ready to approve` : `⏳ Week of ${niceDay(x.week)} — not ready to approve yet`,
          body: x.ready ? "Every day is in. Check the hours and the week's spend, then approve to lock it." : "Still waiting on: " + waiting + ".",
          url: "/labour-log.html#week=" + x.week, tag: "labour-approve:" + x.week, actionable: true }, first ? null : { remind: true });
        state.approveWeek = x.week; sent.push("approve");
      }
    }
    await save();
    return { sent };
  } catch (e) { console.error("labour reminders:", e && e.message); return { error: String(e && e.message || e) }; }
}
const escH = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const niceDay = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
// Who is still outstanding for a day — the morning "exceptions" list.
async function dayExceptions(env, tid, dayStr, cfg, P) {
  const { days } = await assembleDay(env, tid, dayStr, cfg, P);
  const out = [];
  for (const d of days) {
    if (d.needReason) { out.push({ name: d.name, why: "marked as not in — needs a reason" }); continue; }
    if (PAID(d.status) || d.status === "off" || d.status === "none") continue;
    const why = d.status === "held" ? "held — no SiteLog sign-out" : (d.missing.length ? "needs " + d.missing[0] : (d.warn.find(w => w.k !== "norate") || {}).msg || "not confirmed yet");
    out.push({ name: d.name, why });
  }
  return { outstanding: out, total: days.filter(d => d.status !== "off" && d.status !== "none").length };
}
// Cron (every 5-min tick; self-gates on London time; deduped per day). Both
// emails are OFF until a director switches them on in Daily Labour → People.
export async function sweepLabourAlerts(env, tid = 1, now = new Date()) {
  try {
    await ensureTables(env);
    const cfg = await getCfg(env, tid); const a = cfg.alerts || {};
    if (!a.exceptions && !a.weekly) return { skipped: "off" };
    const today = londonDay(now), hm = londonHM(now.toISOString()), dow = dowOf(today);
    const due = t => { const s = toMin(t), n = toMin(hm); return s != null && n != null && n >= s && n < s + 180; };
    const db = tenantDB(env, tid);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, ALERT_KEY(tid)).first();
    const state = (row && safeParse(row.value)) || {};
    const fire = [];
    if (a.exceptions && dow >= 1 && dow <= 5 && due(a.exceptionsTime || "10:00") && state.exceptions !== today) fire.push("exceptions");
    if (a.weekly && dow === Number(cfg.emailDow) && due(cfg.emailTime || "08:00") && state.weekly !== today) fire.push("weekly");
    if (!fire.length) return { skipped: "not due" };
    // Claim the slot BEFORE sending so an overlapping tick can't double-send.
    for (const f of fire) state[f] = today;
    await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, ALERT_KEY(tid), JSON.stringify(state)).run();
    const P = await loadPeople(env, tid, cfg);
    const dirs = await directors(env, tid);
    const to = dirs.map(d => d.email).filter(Boolean), names = dirs.map(d => d.username);
    const base = (env.APP_BASE_URL || "https://mostlane-portal.com").replace(/\/$/, "");
    const sent = [];
    if (fire.includes("exceptions")) {
      const day = prevWorkingDay(today);
      const x = await dayExceptions(env, tid, day, cfg, P);
      const n = x.outstanding.length;
      const subject = n ? `Daily Labour — ${n} still to confirm for ${niceDay(day)}` : `Daily Labour — all logged for ${niceDay(day)}`;
      const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#16202e">` +
        (n ? `<p><b>${n} of ${x.total}</b> engineer day${x.total === 1 ? "" : "s"} for <b>${escH(niceDay(day))}</b> ${n === 1 ? "is" : "are"} not confirmed yet:</p><ul>` +
          x.outstanding.map(o => `<li><b>${escH(o.name)}</b> — ${escH(o.why)}</li>`).join("") + `</ul>`
          : `<p>✓ All ${x.total} engineer day${x.total === 1 ? "" : "s"} for <b>${escH(niceDay(day))}</b> ${x.total === 1 ? "is" : "are"} confirmed.</p>`) +
        `<p><a href="${base}/labour-log.html#day=${day}">Open Daily Labour</a></p></div>`;
      await mail(env, tid, to, subject, html);
      if (n) await pushTo(env, tid, names, { title: "Daily Labour — " + n + " to confirm", body: niceDay(day) + ": " + x.outstanding.slice(0, 4).map(o => o.name).join(", ") + (n > 4 ? "…" : ""), url: "/labour-log.html#day=" + day, tag: "labour-exc-" + day });
      sent.push("exceptions");
    }
    if (fire.includes("weekly")) {
      const wk = addDays(mondayOf(today), -7), days = weekDays(wk);
      const sh = await buildSheet(env, tid, days[0], days[6], cfg, P);
      const st = await weekStatus(env, tid, wk);
      const t = sh.totals;
      const subject = `Daily Labour — week of ${niceDay(wk)}: ${st === "open" ? "not approved yet" : st}`;
      // Hours and counts only — pay figures stay in the portal, not in an inbox.
      const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#16202e"><p>Week of <b>${escH(niceDay(wk))}</b> — status <b>${escH(st === "open" ? "open (not approved)" : st)}</b>.</p>` +
        `<ul><li>${t.worked} confirmed day${t.worked === 1 ? "" : "s"} · ${escH(hmTxt(t.paidMins))} paid` + (t.otMins ? ` (incl. ${escH(hmTxt(t.otMins))} overtime)` : "") + `</li>` +
        (t.pending ? `<li><b>${t.pending}</b> day${t.pending === 1 ? "" : "s"} still to confirm</li>` : "") +
        (t.leaveMissing ? `<li><b>${t.leaveMissing}</b> leave day${t.leaveMissing === 1 ? "" : "s"} with no paid hours entered</li>` : "") +
        (t.noRate ? `<li><b>${t.noRate}</b> ${t.noRate === 1 ? "person has" : "people have"} no pay rate set</li>` : "") + `</ul>` +
        `<p><a href="${base}/labour-log.html#week=${wk}">Open the weekly sheet</a> for pay and to approve.</p></div>`;
      await mail(env, tid, to, subject, html);
      sent.push("weekly");
    }
    return { sent, to };
  } catch (e) { console.error("labour alerts:", e && e.message); return { error: String(e && e.message || e) }; }
}

// Self-employed invoices already made for a week → { lower(username): {number, total, emailed} }.
async function weekInvoices(env, tid, weekStart) {
  const out = new Map();
  try { for (const r of ((await tenantDB(env, tid).prepare("SELECT username, number, total, emailed_at FROM eng_invoices WHERE tenant_id=? AND week=?").bind(tid, weekStart).all()).results || [])) out.set(lc(r.username), { number: r.number, total: Number(r.total) || 0, emailed: !!r.emailed_at }); } catch {}
  return out;
}
// What a self-employed person's approved row comes to on an invoice.
const invoiceTotal = p => r2((Number(p && (p.total != null ? p.total : p.pay)) || 0) + (Number(p && p.fuel) || 0));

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

  // `note` becomes the activity-log line for this action (X-Audit-Note).
  const reply = (o, code = 200, note) => json(o, { status: code, headers: note ? { "X-Audit-Note": encodeURIComponent(note) } : undefined }, env, request);
  const db = tenantDB(env, tid);
  const readBody = () => request.json().catch(() => ({}));

  // ── the person's OWN hours (anyone signed in — their own days only) ──
  // What the office entered for them, read-only. The office and a timesheet
  // admin may look at someone else's with ?user=.
  if (sub === "/my" && method === "GET") {
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const want = str(q.get("user") || "", 80);
    const who = (want && lc(want) !== lc(me) && (canCapture || perms.TimesheetAdmin === "Yes")) ? want : me;
    const monday = mondayOf(DATE_RE.test(q.get("week") || "") ? q.get("week") : londonDay());
    const out = await myWeek(env, tid, who, monday, cfg, P);
    const mine = lc(out.username) === lc(me);
    return reply(Object.assign({ ok: true, canQuery: mine && out.officeEntered && !out.locked, viewingUser: mine ? null : out.username }, out));
  }
  // "This day is wrong" — goes to whoever enters the hours, and to the directors.
  if (sub === "/my/query" && method === "POST") {
    const b = await readBody();
    const dayStr = String(b.date || ""), text = str(b.text, 600).trim();
    if (!DATE_RE.test(dayStr)) return error("date required", 400, env, request);
    if (text.length < 3) return error("Say what is wrong with the day.", 400, env, request);
    const cfg = await getCfg(env, tid);
    if (!cfg.officeEntryFrom || mondayOf(dayStr) < cfg.officeEntryFrom) return error("Hours for that week are not entered by the office.", 400, env, request);
    if (dayStr > londonDay()) return error("That day hasn't happened yet.", 400, env, request);
    if ((await weekStatus(env, tid, dayStr)) !== "open") return error("That week has been approved and locked — speak to the office.", 409, env, request);
    const P = await loadPeople(env, tid, cfg); const per = P.person(me);
    const username = (per && per.username) || me, name = (per && per.name) || me;
    const id = queryId(dayStr, username), now = new Date().toISOString();
    await db.prepare(`INSERT INTO labour_queries (id,tenant_id,day,username,text,status,created_at,reply,resolved_by,resolved_at) VALUES (?,?,?,?,?,'open',?,NULL,NULL,NULL)
      ON CONFLICT(id) DO UPDATE SET text=excluded.text, status='open', created_at=excluded.created_at, reply=NULL, resolved_by=NULL, resolved_at=NULL`)
      .bind(id, tid, dayStr, username, text, now).run();
    const tell = (async () => {
      const names = await captureUsers(env, tid, P, me);
      await pushTo(env, tid, names, { title: "❓ Hours queried", body: `${name} — ${niceDay(dayStr)}: ${text.slice(0, 140)}`, url: "/labour-log.html#day=" + dayStr, tag: queryTag(id), actionable: true });
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell;
    return reply({ ok: true, query: { id, day: dayStr, username, text, status: "open", at: now, reply: "" } }, 200, `Queried their hours for ${niceDay(dayStr)}`);
  }
  if (sub === "/my/query/withdraw" && method === "POST") {
    const b = await readBody(); const dayStr = String(b.date || "");
    if (!DATE_RE.test(dayStr)) return error("date required", 400, env, request);
    const P = await loadPeople(env, tid); const per = P.person(me);
    const id = queryId(dayStr, (per && per.username) || me);
    const res = await db.prepare("DELETE FROM labour_queries WHERE tenant_id=? AND id=? AND status='open'").bind(tid, id).run();
    if (res && res.meta && res.meta.changes > 0) { try { const { resolveNotificationsByTag } = await import("./push.js"); await resolveNotificationsByTag(env, tid, queryTag(id), { body: "Withdrawn — nothing to do." }); } catch {} }
    return reply({ ok: true }, 200, `Withdrew their query for ${niceDay(dayStr)}`);
  }

  // What this person needs to do / be told now — drives the portal-wide pop-up.
  if (sub === "/attention" && method === "GET") {
    const cfg = await getCfg(env, tid);
    if (!cfg.officeEntryFrom) return reply({ ok: true, notes: [] });
    const P = await loadPeople(env, tid, cfg);
    return reply({ ok: true, notes: await attentionFor(env, tid, me, perms, cfg, P) });
  }

  if (!canCapture) return error("Labour log access required", 403, env, request);
  // Once a week is approved its days are locked to everyone but a director.
  const lockedFor = async (dayStr) => { if (isDirector) return null; const st = await weekStatus(env, tid, dayStr); return st === "open" ? null : st; };
  const lockMsg = st => `That week has been ${st === "run" ? "run through payroll" : "approved"} — ask a director to change it.`;

  // ── config (read: capture; write: director) ──
  if (sub === "/config") {
    if (method === "GET") {
      const cfg = await getCfg(env, tid);
      if (!canMoney) { const c = Object.assign({}, cfg); delete c.fuelCompanyPerMile; delete c.fuelAllowancePerMile; return reply({ ok: true, config: c, canMoney }); }
      return reply({ ok: true, config: cfg, canMoney });
    }
    if (method === "POST") {
      if (!isDirector) return error("Directors only", 403, env, request);
      const b = await readBody();
      const next = await getCfg(env, tid);
      const money = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 5 ? n : null; };
      if ("fuelCompanyPerMile" in b && money(b.fuelCompanyPerMile) != null) next.fuelCompanyPerMile = money(b.fuelCompanyPerMile);
      if ("fuelAllowancePerMile" in b && money(b.fuelAllowancePerMile) != null) next.fuelAllowancePerMile = money(b.fuelAllowancePerMile);
      if ("capMins" in b) next.capMins = Math.round(numIn(b.capMins, 0, 240));
      if (Array.isArray(b.pins)) { next.pins = b.pins.map(x => str(x, 80)).filter(Boolean).slice(0, 300); next.pinsSet = true; }
      if (b.payRules && typeof b.payRules === "object") { next.payRules = {}; for (const k of Object.keys(b.payRules)) if (PAY_RULES.includes(b.payRules[k])) next.payRules[str(k, 80)] = b.payRules[k]; }
      if (b.fuelDefault && typeof b.fuelDefault === "object") { next.fuelDefault = {}; for (const k of Object.keys(b.fuelDefault)) if (FUELS.includes(b.fuelDefault[k])) next.fuelDefault[str(k, 80)] = b.fuelDefault[k]; }
      if (b.alerts && typeof b.alerts === "object") { const cur = next.alerts || {}; const keep = k => (k in b.alerts) ? b.alerts[k] !== false : cur[k] !== false;
        next.alerts = { approved: b.alerts.approved !== false, exceptions: b.alerts.exceptions === true, weekly: b.alerts.weekly === true,
          exceptionsTime: hmOr(b.alerts.exceptionsTime) || cur.exceptionsTime || "10:00", enter: keep("enter"), approve: keep("approve"), locked: keep("locked") }; }
      if ("mustAccount" in b) next.mustAccount = b.mustAccount !== false;
      if (Array.isArray(b.absenceTypes)) { const list = cleanAbsences(b.absenceTypes); if (!list) return error("Keep at least one reason on the list.", 400, env, request); next.absenceTypes = list; }
      if ("startDate" in b) next.startDate = DATE_RE.test(String(b.startDate || "")) ? b.startDate : "";
      // The first week the office enters engineers' hours (always a Monday): from
      // then their own timesheet is view-only and their hours are what is entered here.
      if ("officeEntryFrom" in b) next.officeEntryFrom = DATE_RE.test(String(b.officeEntryFrom || "")) ? mondayOf(b.officeEntryFrom) : "";
      if ("emailDow" in b) next.emailDow = Math.round(numIn(b.emailDow, 0, 6));
      if (hmOr(b.emailTime)) next.emailTime = b.emailTime;
      await saveCfg(env, tid, next);
      return reply({ ok: true, config: next }, 200, "Changed Daily Labour settings");
    }
  }
  // Who is on the daily list by default ("everyday") — a capture job.
  if (sub === "/pins" && method === "POST") {
    const b = await readBody(); const P = await loadPeople(env, tid);
    const per = P.person(str(b.username, 80)); if (!per) return error("Unknown person", 400, env, request);
    const cfg = await getCfg(env, tid);
    const set = everydaySet(cfg, P); if (b.on) set.add(lc(per.username)); else set.delete(lc(per.username));
    cfg.pins = P.all.filter(u => set.has(lc(u.username))).map(u => u.username); cfg.pinsSet = true;
    await saveCfg(env, tid, cfg);
    return reply({ ok: true, pins: cfg.pins }, 200, `${b.on ? "Added" : "Took"} ${per.name} ${b.on ? "to" : "off"} the everyday labour list`);
  }

  // ── everyone Daily Labour knows: portal staff + additional people ──
  if (sub === "/people" && method === "GET") {
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const ev = everydaySet(cfg, P);
    return reply({ ok: true, people: P.all.map(u => personOut(u, cfg, P, canMoney, ev)), canMoney });
  }

  // ── one person: add an Additional person, or change anyone's rules ──
  //   Capture can ADD someone (name / company / their SiteLog record) and tick
  //   "everyday". Rates, overtime, travel, lunch, vehicle and fuel are a
  //   director's. A portal user's rate/overtime/travel/lunch are written to the
  //   Engineer Timesheets record (one rule set); an Additional person's to
  //   their own row.
  if (sub === "/person" && method === "POST") {
    const b = await readBody();
    const has = k => Object.prototype.hasOwnProperty.call(b, k);
    let P = await loadPeople(env, tid);
    const cfg = await getCfg(env, tid);
    const now = new Date().toISOString();
    let username = str(b.username, 80), note = "";
    const creating = !username;
    if (creating) {
      const name = str(b.name, 80).trim(), company = str(b.company, 80).trim(), sitelogId = str(b.sitelogId, 80);
      if (name.length < 2) return error("Enter the person's name", 400, env, request);
      if (sitelogId && P.extraBySitelog.has(sitelogId)) username = P.extraBySitelog.get(sitelogId);
      if (!username) { const same = P.all.find(u => u.extra && lc(u.name) === lc(name) && lc(u.company) === lc(company)); if (same) username = same.username; }
      if (!username) {
        // Start from the rate SiteLog already holds for them, if any.
        let rate = null;
        if (sitelogId && env.SITELOG_DB) { try { const r = await env.SITELOG_DB.prepare("SELECT hourly_rate FROM people WHERE id=?").bind(sitelogId).first(); if (r && Number(r.hourly_rate) > 0) rate = Number(r.hourly_rate); } catch {} }
        username = "x:" + crypto.randomUUID().slice(0, 8);
        await db.prepare("INSERT INTO labour_people (id,tenant_id,name,company,rate,rate_type,rules,sitelog_person_id,active,created_at,created_by,updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,?,?)")
          .bind(username, tid, name, company, rate, "hour", "{}", sitelogId || null, now, me, now).run();
        note = `Added ${name}${company ? " (" + company + ")" : ""} to Daily Labour as an additional person`;
      }
      P = await loadPeople(env, tid);
    }
    const per = P.person(username); if (!per) return error("Unknown person", 400, env, request);
    username = per.username;
    let cfgDirty = false;
    if (has("everyday")) {
      const set = everydaySet(cfg, P); if (b.everyday) set.add(lc(username)); else set.delete(lc(username));
      cfg.pins = P.all.filter(u => set.has(lc(u.username))).map(u => u.username); cfg.pinsSet = true; cfgDirty = true;
    }
    // "Not paid by us — on a subcontractor's PO": hours count, labour costs £0
    // here. The office may mark an ADDITIONAL person; a portal user is a director's call.
    if (has("noCost")) {
      if (!isDirector && !per.extra) return error("Only a director can change that for someone on the portal", 403, env, request);
      if (b.noCost === true) cfg.noCost[username] = true; else delete cfg.noCost[username];
      cfgDirty = true;
      note = note || (b.noCost === true ? `Marked ${per.name} as not paid by us (on a subcontractor's PO) in Daily Labour` : `Took the "not paid by us" mark off ${per.name} in Daily Labour`);
    }
    const guarded = ["payRule", "vehicle", "fuelRate", "rate", "rateType", "otMult", "otAfterH", "travel", "travelMins", "lunch", "lunchMins", "name", "company", "active"]
      .filter(k => has(k) && !(creating && (k === "name" || k === "company")));
    if (guarded.length) {
      if (!isDirector) return error("Only a director can change pay rules", 403, env, request);
      if (has("payRule") && PAY_RULES.includes(b.payRule)) { cfg.payRules[username] = b.payRule; cfgDirty = true; }
      if (has("vehicle") && FUELS.includes(b.vehicle)) { cfg.fuelDefault[username] = b.vehicle; cfgDirty = true; }
      if (has("fuelRate")) { const n = parseFloat(b.fuelRate); if (isFinite(n) && n >= 0 && n <= 5) cfg.fuelRate[username] = n; else delete cfg.fuelRate[username]; cfgDirty = true; }
      const pay = {};
      if (has("rate")) pay.rate = b.rate;
      if (has("rateType")) pay.rateType = b.rateType;
      if (has("otMult")) pay.overtimeMult = b.otMult;
      if (has("otAfterH")) pay.overtimeThresholdH = b.otAfterH;
      if (has("travel")) pay.commute = b.travel === true;
      if (has("travelMins")) pay.commuteMins = b.travelMins;
      if (has("lunch")) pay.lunch = b.lunch === true;
      if (has("lunchMins")) pay.lunchMins = b.lunchMins;
      if (per.extra) {
        const row = await db.prepare("SELECT * FROM labour_people WHERE tenant_id=? AND id=?").bind(tid, username).first();
        const rules = safeParse(row.rules) || {};
        const nn = v => { const n = parseFloat(v); return isFinite(n) && n >= 0 ? n : null; };
        for (const k of ["commute", "lunch"]) if (k in pay) rules[k] = pay[k] === true;
        for (const k of ["commuteMins", "lunchMins", "overtimeMult", "overtimeThresholdH"]) if (k in pay) { const n = nn(pay[k]); if (n == null) delete rules[k]; else rules[k] = n; }
        const rate = ("rate" in pay) ? nn(pay.rate) : row.rate;
        const rateType = (pay.rateType === "hour" || pay.rateType === "day") ? pay.rateType : (row.rate_type || "hour");
        const name = (has("name") && str(b.name, 80).trim().length >= 2) ? str(b.name, 80).trim() : row.name;
        const company = has("company") ? str(b.company, 80).trim() : row.company;
        const active = has("active") ? (b.active ? 1 : 0) : row.active;
        await db.prepare("UPDATE labour_people SET name=?, company=?, rate=?, rate_type=?, rules=?, active=?, updated_at=? WHERE tenant_id=? AND id=?")
          .bind(name, company, rate, rateType, JSON.stringify(rules), active, now, tid, username).run();
      } else if (Object.keys(pay).length) await patchUserCfg(env, tid, username, pay);
      note = note || `Changed ${per.name}'s pay rules in Daily Labour (${guarded.join(", ")})`;
    }
    if (cfgDirty) await saveCfg(env, tid, cfg);
    P = await loadPeople(env, tid, cfg);
    return reply({ ok: true, person: personOut(P.person(username) || per, cfg, P, canMoney) }, 200, note || `Changed ${per.name} on the everyday labour list`);
  }

  // ── site picker search: known projects + incidents + sites (a stop is PICKED,
  //    never free text, so its time costs to a real project / store). ──
  if (sub === "/sites" && method === "GET") {
    const term = (q.get("q") || "").trim().slice(0, 80);
    if (DATE_RE.test(q.get("date") || "")) return reply(await pickerSearch(env, tid, { term, dayStr: q.get("date"),
      forUser: (q.get("user") || "").slice(0, 80), focus: (q.get("code") || "").trim().slice(0, 40), older: q.get("older") === "1" }));
    const tl = term.toLowerCase();
    const like = "%" + term.replace(/[\\%_]/g, m => "\\" + m) + "%";
    const scoreOne = (v) => {
      const x = String(v || "").toLowerCase(); if (!x || !tl) return 0;
      if (x === tl) return 100;
      if (x.startsWith(tl)) return 70;
      if ((" " + x).includes(" " + tl)) return 45;   // a word in it starts with the term
      if (x.includes(tl)) return 20;
      return 0;
    };
    const score = (...vs) => term ? Math.max(0, ...vs.map(scoreOne), 5) : 0; // 5 = matched via SQL only
    const results = [];
    try {
      let rows;
      if (term) rows = (await db.prepare(`SELECT id,number,name,status FROM projects WHERE tenant_id=? AND status IN ('live','complete') AND (number LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\') LIMIT 50`).bind(tid, like, like).all()).results;
      else rows = (await db.prepare(`SELECT id,number,name,status FROM projects WHERE tenant_id=? AND status IN ('live','complete') ORDER BY (status='live') DESC, number DESC LIMIT 40`).bind(tid).all()).results;
      for (const r of (rows || [])) results.push({ type: "project", projectId: r.id, code: r.number || "", name: r.name || r.number || "", sub: r.status === "complete" ? "Project · complete" : "Project", _s: score(r.number, r.name) + 12 });
    } catch {}
    try {
      let rows;
      if (term) rows = (await db.prepare(`SELECT id,helpdesk_ref,site_code,status,data FROM sla_jobs WHERE tenant_id=? AND (helpdesk_ref LIKE ? ESCAPE '\\' OR site_code LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR json_extract(data,'$.siteName') LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT 80`).bind(tid, like, like, like, like).all()).results;
      else rows = (await db.prepare(`SELECT id,helpdesk_ref,site_code,status,data FROM sla_jobs WHERE tenant_id=? ORDER BY created_at DESC LIMIT 25`).bind(tid).all()).results;
      for (const r of (rows || [])) {
        let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
        if (data.fallbackTemplate) continue;   // dormant standby pool — never a costing target
        const siteName = data.siteName || r.site_code || "";
        results.push({ type: "incident", jobId: r.id, ref: r.helpdesk_ref || "", code: String(r.site_code || "").trim(), name: siteName || (r.helpdesk_ref || "Incident"), emTest: !!data.emTest, pat: !!data.pat, elecTest: !!data.elecTest, pumpMaintenance: !!data.pumpMaintenance, projectId: data.projectId || null, sub: "Incident" + (r.helpdesk_ref ? (" " + r.helpdesk_ref) : "") + (r.status ? (" · " + r.status) : ""), _s: score(r.helpdesk_ref, r.site_code, siteName) + 6 });
      }
    } catch {}
    if (term) {
      try {
        const rows = (await db.prepare(`SELECT site_number,site_name,client FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0 AND (site_number LIKE ? ESCAPE '\\' OR site_name LIKE ? ESCAPE '\\') LIMIT 50`).bind(tid, like, like).all()).results;
        for (const r of (rows || [])) results.push({ type: "site", code: String(r.site_number || "").trim(), name: r.site_name || r.site_number || "", client: r.client || "", sub: "Site" + (r.client ? (" · " + r.client) : ""), _s: score(r.site_number, r.site_name) });
      } catch {}
    }
    // Drop a bare site already represented by a project/incident of the same code.
    const covered = new Set(results.filter(r => r.type !== "site" && r.code).map(r => r.code.toLowerCase()));
    const out = results.filter(r => !(r.type === "site" && r.code && covered.has(r.code.toLowerCase())));
    if (term) out.sort((a, b) => b._s - a._s || String(a.name).localeCompare(String(b.name)));
    return reply({ ok: true, q: term, results: out.slice(0, 60).map(r => { const { _s, ...rest } = r; return rest; }) });
  }

  // ── a day's labour (built from sources, overlaid with stored/confirmed) ──
  if (sub === "/day" && method === "GET") {
    const dayStr = DATE_RE.test(q.get("date") || "") ? q.get("date") : londonDay();
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const { days, suggestions } = await assembleDay(env, tid, dayStr, cfg, P);
    let bank = {}; try { bank = await bankHolidaysInRange(env, tid, dayStr, dayStr); } catch {}
    const wk = await weekStatus(env, tid, dayStr);
    return reply({ ok: true, date: dayStr, days: days.map(d => canMoney ? d : stripMoney(d)), suggestions,
      allUsers: P.all.map(u => ({ username: u.username, name: u.name, role: u.role, extra: !!u.extra, company: u.company || "" })), canMoney,
      week: wk, locked: wk !== "open" && !isDirector, bankHoliday: (bank[dayStr] && bank[dayStr].label) || "" });
  }

  // ── save one person's day ──
  //   mode "save"    — autosave. A draft stays a draft (status `open`); a day
  //                    that was confirmed stays confirmed ONLY while it's still
  //                    complete, else it drops back to `open` (never loses edits).
  //   mode "confirm" — the sign-off. Refused (400 + `missing`) unless the day has
  //                    everything its pay rule needs.
  //   mode "none"    — "didn't work today": resolves a booked/pinned person.
  //   mode "reopen"  — take a confirmed day back to a draft.
  if (sub === "/day" && method === "POST") {
    const b = await readBody();
    const dayStr = b.date;
    if (!DATE_RE.test(dayStr || "") || !b.username) return error("date and username required", 400, env, request);
    const P = await loadPeople(env, tid);
    const per = P.person(b.username);
    if (!per) return error("Unknown person", 400, env, request);
    const username = per.username;
    const lk = await lockedFor(dayStr); if (lk) return error(lockMsg(lk), 409, env, request);
    const cfg = await getCfg(env, tid);
    const mode = ["save", "confirm", "none", "reopen"].includes(b.mode) ? b.mode : "save";
    const id = dayId(dayStr, username);
    const existing = await db.prepare("SELECT status, pay_rule, confirmed_by, confirmed_at FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, id).first();
    const payload = cleanDay(b.day);
    const payRule = ruleOfDay(payload, cfg, P, username);   // the person's current rule (People tab) — or site time only, if the day is marked so
    payload.name = per.name; payload.role = per.role;
    const linker = makeLinker(env, tid);
    await linker.link([payload.stops]);                 // never save a stop with no site code / costing bucket
    const e = P.effOf(username);
    const missing = missingFor(payload, payRule, e);
    const wasMatched = existing && existing.status === "matched";
    let status, demoted = false;
    if (mode === "none") {
      status = "none"; payload.stops = []; payload.leftHome = ""; payload.gotHome = ""; delete payload.leaveHours;
      // WHY they weren't in — picked from the list (Holiday is never typed here:
      // it comes from the holiday system). Someone who works every day must have one.
      const ab = (b.absence && typeof b.absence === "object") ? b.absence : (b.absence ? { type: b.absence } : null);
      const t = ab ? cfg.absenceTypes.find(x => x.id === String(ab.type || "")) : null;
      if (t) {
        payload.absence = { type: t.id, label: t.label, paid: !!t.paid };
        const why = str(ab.note, 200).trim(); if (why) payload.absence.note = why;
        if (t.paid && ab.hours != null && ab.hours !== "") payload.leaveHours = numIn(ab.hours, 0, 24);
      } else if (accountScope(cfg, dayStr) && everydaySet(cfg, P).has(lc(username)) && !(await isBankDay(env, tid, dayStr)))
        return reply({ ok: false, needReason: true, error: `Pick the reason ${String(per.name).split(" ")[0]} wasn't in — every working day has to be accounted for.` }, 400);
    }
    else if (mode === "confirm") {
      if (missing.length) return reply({ ok: false, error: "Can't confirm yet — this day still needs " + missing.join(", ") + ".", missing, needRate: missing.includes(NEED_RATE) }, 400);
      status = wasMatched && payload.matchTo ? "matched" : "ok";
    } else if (mode === "reopen") status = "open";
    else if (existing && PAID(existing.status)) { if (missing.length) { status = "open"; demoted = true; } else status = existing.status; }
    else status = "open";
    if (status !== "matched") payload.matchTo = null;
    const now = new Date().toISOString();
    const signedOff = PAID(status) || status === "none";
    const cBy = signedOff ? ((mode === "confirm" || mode === "none" || !existing) ? me : (existing.confirmed_by || me)) : null;
    const cAt = signedOff ? ((mode === "confirm" || mode === "none" || !existing) ? now : (existing.confirmed_at || now)) : null;
    await db.prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at,updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
      .bind(id, tid, dayStr, username, status, payRule, JSON.stringify(payload), cBy, cAt, now, me).run();
    // A lead's day changed → anyone MATCHED to it follows (same sites + times).
    if (status === "ok") {
      try {
        const mates = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day=? AND status='matched'").bind(tid, dayStr).all()).results || [];
        for (const m of mates) {
          const md = safeParse(m.data) || {};
          if (lc(md.matchTo) !== lc(username)) continue;
          const copy = Object.assign({}, md, { stops: payload.stops.map(s => Object.assign({}, s)), leftHome: payload.leftHome, gotHome: payload.gotHome, homeSrc: payload.homeSrc, homeLeg: Object.assign({}, payload.homeLeg) });
          if (payload.basis === "site") copy.basis = "site"; else delete copy.basis;
          await db.prepare("UPDATE labour_days SET data=?, updated_at=?, updated_by=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(copy), now, me, tid, m.id).run();
        }
      } catch {}
    }
    const outDay = Object.assign({ id, day: dayStr, username, status, payRule, confirmedBy: cBy, confirmedAt: cAt, stored: true, pinned: everydaySet(cfg, P).has(lc(username)) }, payload);
    // Booked off that day? Carry it onto the card (never stored) so its warning survives the save.
    try { const lv = await approvedLeaveInRange(env, tid, dayStr, dayStr); for (const un of Object.keys(lv || {})) if (lc(un) === lc(username) && lv[un][dayStr]) outDay.leave = lv[un][dayStr]; } catch {}
    { const qx = (await queriesIn(env, tid, dayStr, dayStr, { username }))[0]; if (qx) outDay.query = qx; }   // their own query, if any (card-only)
    try { await annotateDays(env, tid, dayStr, P, linker, [outDay]); } catch {}   // card-only extras, worked out AFTER the save (never stored)
    const out = finishDay(outDay, cfg, P);
    const verb = mode === "confirm" ? "Confirmed" : mode === "none" ? `Marked as not in${payload.absence ? " (" + payload.absence.label + ")" : ""}:` : mode === "reopen" ? "Reopened" : (demoted ? "Edited (no longer complete — back to draft):" : "Saved a draft for");
    return reply({ ok: true, id, status, demoted, day: canMoney ? out : stripMoney(out) }, 200, `${verb} ${per.name} — ${niceDay(dayStr)}`);
  }

  // ── answer a person's query on their day ──
  if (sub === "/query/resolve" && method === "POST") {
    const b = await readBody(); const id = str(b.id, 140);
    const row = await db.prepare("SELECT * FROM labour_queries WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (!row) return error("That query has gone — it may have been withdrawn.", 404, env, request);
    const answer = str(b.reply, 600).trim(), now = new Date().toISOString();
    await db.prepare("UPDATE labour_queries SET status='resolved', reply=?, resolved_by=?, resolved_at=? WHERE tenant_id=? AND id=?").bind(answer, me, now, tid, id).run();
    const P = await loadPeople(env, tid); const per = P.person(row.username);
    const tell = (async () => {
      try { const { resolveNotificationsByTag } = await import("./push.js"); await resolveNotificationsByTag(env, tid, queryTag(id), { body: `${(per && per.name) || row.username} — ${niceDay(row.day)}: answered by ${me}.` }); } catch {}
      if (per && !per.extra) await pushTo(env, tid, [per.username], { title: "✅ Your hours query was answered", body: `${niceDay(row.day)}: ${answer || "The office has looked at it — check your hours."}`.slice(0, 220),
        url: "/engineer-timesheet.html?week=" + mondayOf(row.day), tag: ("lqa:" + id).slice(0, 60) });
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell;
    return reply({ ok: true, query: shapeQuery(Object.assign({}, row, { status: "resolved", reply: answer, resolved_by: me, resolved_at: now })) }, 200, `Answered ${(per && per.name) || row.username}'s query for ${niceDay(row.day)}`);
  }

  // ── remove a stored day (back to the automatic build; undoes "didn't work") ──
  if ((sub === "/day/remove" || sub === "/day/unmatch") && method === "POST") {
    const b = await readBody();
    if (!DATE_RE.test(b.date || "") || !b.username) return error("date and username required", 400, env, request);
    const lk = await lockedFor(b.date); if (lk) return error(lockMsg(lk), 409, env, request);
    await db.prepare("DELETE FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, dayId(b.date, b.username)).run();
    return reply({ ok: true }, 200, `Cleared the stored day for ${b.username} — ${niceDay(b.date)}`);
  }

  // ── apprentice / mate match: copy a CONFIRMED lead's day onto someone else ──
  if (sub === "/day/match" && method === "POST") {
    const b = await readBody();
    const dayStr = b.date;
    if (!DATE_RE.test(dayStr || "") || !b.lead || !b.mate) return error("date, lead and mate required", 400, env, request);
    const lk = await lockedFor(dayStr); if (lk) return error(lockMsg(lk), 409, env, request);
    const P = await loadPeople(env, tid);
    const lead = P.person(b.lead), mate = P.person(b.mate);
    if (!lead || !mate) return error("Unknown person", 400, env, request);
    const leadRow = await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, dayId(dayStr, lead.username)).first();
    if (!leadRow || leadRow.status !== "ok") return error("Confirm " + lead.name + "'s day first — a match copies a confirmed day.", 400, env, request);
    const cfg = await getCfg(env, tid);
    { const me2 = P.effOf(mate.username); if (!me2.rate && !me2.noCost) return reply({ ok: false, error: mate.name + " has no pay rate — set one in People (or mark them as not paid by us) before matching.", needRate: true }, 400); }
    const leadDay = shapeDay(leadRow);
    const payRule = ruleOfDay(leadDay, cfg, P, mate.username);
    const now = new Date().toISOString();
    // A mate rides in the lead's van: same sites + times, their own rate, NO second fuel.
    const payload = { stops: (leadDay.stops || []).map(s => Object.assign({}, s)), leftHome: leadDay.leftHome || "",
      gotHome: leadDay.gotHome || "", homeSrc: leadDay.homeSrc || "", homeLeg: Object.assign({}, leadDay.homeLeg || {}), fuel: "none",
      noLunch: !!leadDay.noLunch, matchTo: lead.username, name: mate.name, role: mate.role, signal: { kind: "matched" } };
    if (leadDay.basis === "site") payload.basis = "site";
    await db.prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at,updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
      .bind(dayId(dayStr, mate.username), tid, dayStr, mate.username, "matched", payRule, JSON.stringify(payload), me, now, now, me).run();
    return reply({ ok: true, matched: mate.username, to: lead.username }, 200, `Matched ${mate.name} to ${lead.name}'s day — ${niceDay(dayStr)}`);
  }

  // ── paid hours for a leave / bank-holiday day (capture — hours aren't money) ──
  if (sub === "/leave" && method === "POST") {
    const b = await readBody();
    if (!DATE_RE.test(b.date || "") || !b.username) return error("date and username required", 400, env, request);
    const lk = await lockedFor(b.date); if (lk) return error(lockMsg(lk), 409, env, request);
    const P = await loadPeople(env, tid); const per = P.person(b.username);
    if (!per) return error("Unknown person", 400, env, request);
    const id = dayId(b.date, per.username), now = new Date().toISOString();
    const clear = b.hours == null || b.hours === "";
    const hours = clear ? null : numIn(b.hours, 0, 24);
    const row = await db.prepare("SELECT status, data FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (row) {
      const d = safeParse(row.data) || {};
      if (clear) delete d.leaveHours; else d.leaveHours = hours;
      if (clear && row.status === "off") await db.prepare("DELETE FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, id).run();
      else await db.prepare("UPDATE labour_days SET data=?, updated_at=?, updated_by=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(d), now, me, tid, id).run();
    } else if (!clear) {
      await db.prepare("INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id, tid, b.date, per.username, "off", "door", JSON.stringify({ stops: [], leaveHours: hours, name: per.name, role: per.role }), me, now, now, me).run();
    }
    return reply({ ok: true, hours }, 200, clear ? `Cleared leave hours for ${per.name} — ${niceDay(b.date)}` : `Set ${hours}h paid leave for ${per.name} — ${niceDay(b.date)}`);
  }

  // ── month calendar: per-day tallies (confirmed / outstanding / held / off) ──
  // "Expected" = anyone who worked (job-app time), was booked (scheduler) OR has
  // a stored row that day; "confirmed" = ok/matched; a "didn't work" or approved
  // leave resolves the day; "held" = a SiteLog sign-in with no real sign-out.
  // ── SiteLog sign-ins with no sign-out, still waiting for a finish (last 12 months) ──
  if (sub === "/nosign" && method === "GET") {
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const to = addDays(londonDay(), -1);                    // today's are still on site
    let from = DATE_RE.test(q.get("from") || "") ? q.get("from") : addDays(to, -365);
    if (cfg.startDate && cfg.startDate > from) from = cfg.startDate;      // older scans are left alone
    const list = from > to ? [] : await noSignOutList(env, tid, cfg, P, from, to);
    return reply({ ok: true, from, to, sitelog: list != null, days: list || [], startDate: cfg.startDate || "" });
  }

  if (sub === "/month" && method === "GET") {
    const monthStr = q.get("month") || londonDay().slice(0, 7);
    const { first, last } = monthRange(monthStr);
    const cfg = await getCfg(env, tid);
    const P = await loadPeople(env, tid, cfg);
    const t = await rangeTally(env, tid, first, last, cfg, P);
    return reply({ ok: true, month: monthStr, days: t.days, canMoney, startDate: cfg.startDate || "" });
  }

  // ── weekly sheet ──
  // Directors: the live sheet (with pay) + approve. The office: the same sheet
  // WITHOUT money while it's open, and the approved (frozen) sheet — with pay,
  // which is what they need to run payroll — once a director has approved it.
  if (sub === "/week" && method === "GET") {
    const weekStart = mondayOf(DATE_RE.test(q.get("week") || "") ? q.get("week") : londonDay());
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const days = weekDays(weekStart);
    const live = Object.assign({ days }, await buildSheet(env, tid, days[0], days[6], cfg, P));
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    const status = wk ? wk.status : "open";
    const frozen = wk ? safeParse(wk.data) : null;
    let office = [];
    try { office = await officeRows(env, tid, weekStart); } catch {}
    // Office hours are part of what is approved (a sheet approved before they were is compared without them).
    const drift = !!(frozen && frozen.sheet && fingerprint(frozen) !== fingerprint(Object.assign({}, live, { office: Array.isArray(frozen.office) ? office : undefined })));
    const queries = (await queriesIn(env, tid, days[0], days[6], { openOnly: true })).map(x => Object.assign({ name: (P.person(x.username) || {}).name || x.username }, x));
    // Every working day accounted for? (the everyday people — see accountScope)
    let account = { on: false, missing: [] };
    try { account = await weekAccount(env, tid, weekStart, cfg, P); } catch {}
    // Self-employed invoices for this week: who has sent one, who is on auto-invoice,
    // and any made from figures that have since changed (no amounts — hours aren't money, invoices are).
    const officeEntered = !!cfg.officeEntryFrom && weekStart >= cfg.officeEntryFrom;
    const invoices = [];
    if (officeEntered) {
      const inv = await weekInvoices(env, tid, weekStart);
      let eng = { byUser: {} }; try { eng = await getEngCfg(env, tid); } catch {}
      const shown = (status !== "open" && frozen && frozen.sheet) ? frozen.sheet : live.sheet;
      for (const p of shown) {
        if (p.employment !== "Self-employed") continue;
        const x = inv.get(lc(p.username)), auto = !!((eng.byUser || {})[p.username] || {}).autoInvoice;
        if (!x && !auto && status === "open") continue;
        invoices.push({ username: p.username, name: p.name, auto, number: x ? x.number : null, emailed: !!(x && x.emailed),
          stale: !!(x && status !== "open" && Math.abs(x.total - invoiceTotal(p)) > 0.005) });
      }
    }
    return reply({ ok: true, weekStart, status, live: canMoney ? live : stripSheetMoney(live), frozen: status === "open" ? null : frozen, drift, office, queries, canMoney,
      account, invoices, officeEntered, absenceTypes: cfg.absenceTypes,
      officeEntryFrom: cfg.officeEntryFrom || "",
      approvedBy: wk ? wk.approved_by : null, approvedAt: wk ? wk.approved_at : null, runBy: wk ? wk.run_by : null, runAt: wk ? wk.run_at : null });
  }
  if (sub === "/week/approve" && method === "POST") {
    if (!isDirector) return error("Directors only", 403, env, request);
    const b = await readBody();
    const weekStart = mondayOf(DATE_RE.test(b.week || "") ? b.week : londonDay());
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const days = weekDays(weekStart);
    // The sheet that gets frozen is rebuilt HERE from the confirmed days — never
    // whatever a (possibly stale) browser tab sends.
    // A person's unanswered query is put in front of the director first; approving
    // over it has to be a deliberate second press (`force`).
    const openQ = await queriesIn(env, tid, days[0], days[6], { openOnly: true });
    if (openQ.length && b.force !== true)
      return reply({ ok: false, error: `${openQ.length} quer${openQ.length > 1 ? "ies from engineers have" : "y from an engineer has"} not been answered yet.`,
        openQueries: openQ.map(x => ({ id: x.id, day: x.day, name: (P.person(x.username) || {}).name || x.username, text: x.text })) }, 409);
    // Every working day accounted for: someone who works every day can't be left
    // with a blank day. This one is not overridable — each blank is cleared by
    // entering the day or picking the reason they weren't in.
    const account = await weekAccount(env, tid, weekStart, cfg, P);
    if (account.missing.length)
      return reply({ ok: false, error: `${account.missing.length} working day${account.missing.length > 1 ? "s are" : " is"} not accounted for — enter the day, or pick the reason they weren't in.`,
        unaccounted: account.missing }, 409);
    const sheet = Object.assign({ days }, await buildSheet(env, tid, days[0], days[6], cfg, P));
    // Office staff's hours (from the office clock) are approved and frozen with the sheet.
    try { sheet.office = await officeRows(env, tid, weekStart); } catch { sheet.office = []; }
    const now = new Date().toISOString();
    const before = await db.prepare("SELECT status, data FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    await db.prepare(`INSERT INTO labour_week (id,tenant_id,week_start,status,data,approved_by,approved_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status='approved', data=excluded.data, approved_by=excluded.approved_by, approved_at=excluded.approved_at, run_by=NULL, run_at=NULL, updated_at=excluded.updated_at`)
      .bind(weekStart, tid, weekStart, "approved", JSON.stringify(sheet), me, now, now).run();
    let notified = 0;
    if (cfg.alerts.approved !== false) {
      const run = (async () => {
        try {
          const rows = (await db.prepare("SELECT DISTINCT username FROM user_permissions WHERE tenant_id=? AND permission='LabourLog' AND value=1").bind(tid).all()).results || [];
          const names = rows.map(r => r.username).filter(u => lc(u) !== lc(me) && (P.person(u) || {}).active);
          notified = names.length;
          await pushTo(env, tid, names, { title: "💷 Payroll sheet approved", body: `Week of ${niceDay(weekStart)} is approved and locked — ready to run.`, url: "/labour-log.html#week=" + weekStart, tag: "labour-approved-" + weekStart });
        } catch {}
      })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(run); else await run;
    }
    const officeEntered = !!cfg.officeEntryFrom && weekStart >= cfg.officeEntryFrom;
    const reapproved = !!(before && before.status && before.status !== "open");
    const autoInvoices = [], staleInvoices = [];
    if (officeEntered) {
      // The directors' "approve last week" reminder is finished with.
      const done = resolveTag(env, tid, "labour-approve:" + weekStart, { body: `Week of ${niceDay(weekStart)} — approved by ${(P.person(me) || {}).name || me}.` });
      if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done;
      STATE_MEMO.delete(tid);
      // AUTO-INVOICE: a self-employed person who has switched it on has their
      // invoice made now, from the figures just approved. An invoice that already
      // exists is never replaced — if its figure no longer matches, say so.
      const inv = await weekInvoices(env, tid, weekStart);
      let eng = { byUser: {} }; try { eng = await getEngCfg(env, tid); } catch {}
      for (const p of sheet.sheet || []) {
        if (p.employment !== "Self-employed") continue;
        const per = P.person(p.username); if (!per || per.extra || per.active === false) continue;
        const have = inv.get(lc(p.username));
        if (have) { if (Math.abs(have.total - invoiceTotal(p)) > 0.005) staleInvoices.push({ username: p.username, name: p.name, number: have.number }); continue; }
        if (!((eng.byUser || {})[p.username] || {}).autoInvoice) continue;
        if (!(p.worked || p.leaveHours) || p.noCost || p.noRate || !(invoiceTotal(p) > 0)) continue;
        try {
          const r = await createApprovedInvoice(env, tid, p.username, weekStart, { auto: true });
          if (r && r.ok) autoInvoices.push({ username: p.username, name: p.name, number: r.number });
          else autoInvoices.push({ username: p.username, name: p.name, error: (r && r.error) || "could not be made" });
        } catch (e) { autoInvoices.push({ username: p.username, name: p.name, error: String(e && e.message || e) }); }
      }
      // Tell each person their hours are locked in (first approval), or that they
      // changed (a re-approve that moved their figures). Self-employed people are
      // told whether their invoice has gone or still needs sending.
      if (cfg.alerts.locked !== false) {
        const was = new Map((((reapproved && safeParse(before.data)) || {}).sheet || []).map(p => [lc(p.username), lockKey(weekStart, p)]));
        const made = new Map(autoInvoices.filter(x => x.number).map(x => [lc(x.username), x.number]));
        const by = (P.person(me) || {}).name || me;
        const tell = (async () => {
          for (const p of sheet.sheet || []) {
            const per = P.person(p.username); if (!per || per.extra || per.active === false) continue;
            if (!(p.worked || p.leaveHours || p.absDays)) continue;
            const k = lc(p.username), changed = reapproved && was.get(k) !== lockKey(weekStart, p);
            if (reapproved && !changed) continue;
            const hrs = hmTxt(p.paidMins) + (p.leaveHours ? ` + ${p.leaveHours}h leave` : "");
            const se = p.employment === "Self-employed";
            const tail = !se ? "" : made.has(k) ? ` Invoice ${made.get(k)} has been sent for you.` : inv.has(k) ? "" : " Check them and send your invoice.";
            await pushTo(env, tid, [per.username], { title: reapproved ? "🔒 Your hours were updated" : "🔒 Your hours are locked in",
              body: `Week of ${niceDay(weekStart)}: ${hrs} — approved by ${by}.${tail}`, url: "/engineer-timesheet.html?week=" + weekStart, tag: ("lappr:" + weekStart).slice(0, 60) });
          }
        })();
        if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell;
      }
    }
    // Xero payroll feed: does nothing unless a director has switched it on AND
    // chosen "send automatically on approval" (routes/xeropayroll.js).
    if (officeEntered) {
      const feed = (async () => { try { const x = await import("./xeropayroll.js"); await x.onApproved(env, tid, weekStart, me); } catch (e) { console.error("xero payroll feed:", e); } })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(feed); else await feed;
    }
    return reply({ ok: true, weekStart, status: "approved", notified, autoInvoices, staleInvoices }, 200, `Approved the payroll sheet for the week of ${niceDay(weekStart)}`);
  }

  // ── approved payroll (the office sees it — but only once approved) ──
  if (sub === "/payroll" && method === "GET") {
    const weekStart = mondayOf(DATE_RE.test(q.get("week") || "") ? q.get("week") : londonDay());
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    if (!wk || wk.status === "open") return reply({ ok: true, weekStart, status: "open", sheet: null });
    return reply({ ok: true, weekStart, status: wk.status, sheet: safeParse(wk.data) || {}, approvedBy: wk.approved_by, approvedAt: wk.approved_at, runBy: wk.run_by, runAt: wk.run_at });
  }
  if (sub === "/payroll/run" && method === "POST") {
    const b = await readBody();
    const weekStart = mondayOf(DATE_RE.test(b.week || "") ? b.week : londonDay());
    const now = new Date().toISOString();
    const res = await db.prepare("UPDATE labour_week SET status='run', run_by=?, run_at=?, updated_at=? WHERE tenant_id=? AND id=? AND status='approved'")
      .bind(me, now, now, tid, weekStart).run();
    if (!(res && res.meta && res.meta.changes > 0)) return error("That week isn't approved yet (or payroll was already run).", 409, env, request);
    return reply({ ok: true, weekStart, status: "run" }, 200, `Marked payroll as run for the week of ${niceDay(weekStart)}`);
  }

  // ── range helpers for the director reports ──
  const rangeOf = (dflt) => {
    let from = (q.get("from") || "").slice(0, 10), to = (q.get("to") || "").slice(0, 10);
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) { from = dflt[0]; to = dflt[1]; }
    if (from > to) { const t = from; from = to; to = t; }
    const span = Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400e3);
    return { from, to, tooWide: span > 92 };
  };

  // ── range report (director) — per-person totals over any date range ──
  if (sub === "/report" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const wd = weekDays(mondayOf(londonDay()));
    const { from, to, tooWide } = rangeOf([wd[0], wd[6]]);
    if (tooWide) return error("Range too wide — pick 92 days or fewer.", 400, env, request);
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const agg = await buildSheet(env, tid, from, to, cfg, P);
    return reply({ ok: true, from, to, people: agg.sheet, totals: agg.totals });
  }

  // ── job costing (director) — confirmed labour per site + category over a range ──
  // ── job costs (director): what each project / job is costing, by area ──
  //   list:   ?from=&to=  (or ?all=1)          → every project/job/site with a cost
  //   one:    ?job=<job id> | ?project=<project id>[&code=] | ?code=<site or project number> | ?key=   → its full breakdown (all time unless a range is given)
  if (sub === "/jobcosts" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const one = q.get("job") || q.get("code") || q.get("key") || q.get("project");
    let from, to;
    if (q.get("all") === "1" || (one && !DATE_RE.test(q.get("from") || ""))) { from = "2020-01-01"; to = addDays(londonDay(), 1); }
    else { const mr = monthRange(londonDay().slice(0, 7)); const r = rangeOf([mr.first, mr.last]); from = r.from; to = r.to; }
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const rep = await jobCostsReport(env, tid, from, to, cfg, P, { directors: !!one });
    if (one) {
      const byCode = code => { const k = "c:" + lc(code).trim(); return rep.rows.find(r => r.key === k || r.key.startsWith(k + "|")) || null; };
      let row = null;
      if (q.get("key")) row = rep.rows.find(r => r.key === q.get("key")) || null;
      else if (q.get("project")) { const id = String(q.get("project")); row = rep.rows.find(r => r.key === "p:" + id || r.key.endsWith("|" + id) || (r.type === "project" && r.projectId === id)) || (q.get("code") ? byCode(q.get("code")) : null); }
      else if (q.get("job")) {
        const id = String(q.get("job"));
        row = rep.rows.find(r => r.key === "j:" + id) || null;
        if (!row) {
          // A project's job is costed under the project; a job with nothing yet still gets its heading.
          const j = await db.prepare("SELECT helpdesk_ref, site_code, status, json_extract(data,'$.siteName') AS site_name FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, id).first();
          if (j && isProjCode(j.site_code)) row = byCode(j.site_code);
          if (!row && j) row = Object.assign(blankRow("j:" + id, isProjCode(j.site_code) ? "project" : "job"), { name: j.site_name || "", code: String(j.site_code || ""), ref: j.helpdesk_ref || "", jobId: id, status: j.status || "", total: 0, people: [] });
        }
      } else row = byCode(q.get("code"));
      return reply({ ok: true, from: rep.from, to: rep.to, row, pending: rep.pending, poLinked: rep.poLinked });
    }
    const detail = q.get("detail") === "1";   // the week's spend keeps each person's hours and cost per job
    const slim = rep.rows.map(r => { const o = Object.assign({}, r); delete o.byDay; delete o.pos; if (!detail) o.people = r.people.map(p => p.name); return o; });
    return reply({ ok: true, from: rep.from, to: rep.to, rows: slim, totals: rep.totals, pending: rep.pending, poLinked: rep.poLinked });
  }

  return error("Not found: " + sub, 404, env, request);
}

// Exposed for worker/tools/test-labour.mjs.
export const __test = { computeDay, missingFor, warnFor, allocateDay, buildJobCosts, everydaySet, workCatFor, prevWorkingDay, nearestJobDay, jobDesc, NO_EFF, clearPickMemo: () => PICK_MEMO.clear(),
  clearState: () => STATE_MEMO.clear(), accountScope, rangeTally, weekAccount, labourState, cleanAbsences };
