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
import { loadRegister, resolveSiteCode, resolveSite, getProjFin, writeProjFin, addProjValuation, deleteProjValuation, normName as costNormName } from "./costing.js";   // SiteLog site name/code → the portal site · a project's value + valuations (ONE store)
import { signedFileUrl, verifyFileSig, fileSigningEnabled } from "../lib/filesign.js";
import { corsHeaders } from "../lib/http.js";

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
  noHours: {},                // { username: true } — a contractor who invoices per job: never expected here, never chased (their cost is the PO)
  leaveDayHours: null,        // paid hours a holiday / bank holiday fills in as, for an employed hourly person (half for a half day); null = the office types it
  startDate: "",              // days before this are not chased (no "to do" / no-sign-out flags) — older scans can be left alone
  officeEntryFrom: "",        // the Monday of the first week the OFFICE enters engineers' hours (their own timesheet stops from then)
  basePostcode: "PO15 5RQ",   // the OFFICE — miles are worked out from here unless a day (or a person) starts from home
  autoMiles: true,            // work out each journey's miles from the postcodes (typed miles always win)
  milesFrom: {},              // { username: "home" } — people whose miles normally start from home (default: the office)
  priceWork: {},              // { username: true } — people who do price work (an agreed all-in price for a job)
  priceUsual: {},             // { username: 350 } — their usual agreed price for a job (a director's figure): fills a price job nobody has priced
  priceAlways: {},            // { username: true } — nearly all their work is price work: every job starts as one (untick the odd one)
  college: {},                // { username: { on, hours, start, finish, place, address, postcode, course, dates:[{d,note}] } } — college days (see syncCollege)
  mustAccount: true,          // everyday people: every working day needs a confirmed day, booked holiday, or a reason (office-entered weeks)
  absenceTypes: null,         // [{id,label,paid}] — the reasons the office can pick (null = DEFAULT_ABSENCES)
};
const PAY_RULES = ["door", "capped", "onsite"];
const FUELS = ["company", "allowance", "none"];
const CAT_IDS = new Set(["project", "coopM", "elsM", "compliance", "reactive"]);
const SHORT_STOP_MINS = 5;       // a tapped visit shorter than this isn't a real time on site
const DAY_RATE_SHORT = 8 * 60;   // a day rate buys an 8-hour day: anything shorter is flagged, and is what a pro-rata day is worked out on
const THIN_DAY_MINS = 60;        // a whole day with less on-site time than this needs a look
const LONG_STOP_MINS = 14 * 60;  // one stop longer than this = a forgotten finish
// Directors and office staff who pop on to a site (a SiteLog scan) are not costed
// or paid here, so they are never expected on the daily list — unless someone has
// put them on it (People → Everyday).
// The same goes for a contractor who invoices per job (`cfg.noHours`): booked and
// working on the portal like anyone else, but their cost is a purchase order.
const notCosted = (P, pinned, k) => { if (P.noHours && P.noHours.has(k)) return true; const per = P.byLc.get(k); return !!per && per.staffType === "office" && !pinned.has(k); };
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
  // A receipt for something a person paid for themselves (materials, parking) —
  // paid back with the wages of `week`. A file (photo or PDF) is always attached.
  // status: pending (sent in by the person, not checked yet) · ok · rejected.
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS labour_receipts (
    id TEXT PRIMARY KEY, tenant_id INTEGER, username TEXT, day TEXT, week TEXT,
    amount REAL, kind TEXT, note TEXT, job TEXT,
    file_key TEXT, file_name TEXT, file_type TEXT,
    status TEXT, reason TEXT, added_by TEXT, added_at TEXT, checked_by TEXT, checked_at TEXT )`).run();
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_labour_receipts_week ON labour_receipts (tenant_id, week)").run(); } catch {}
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_labour_receipts_day ON labour_receipts (tenant_id, day)").run(); } catch {}
  // Miles between jobs: a postcode's position, a journey's road miles (each looked
  // up once, then kept), and a postcode remembered for a NAME that isn't a site
  // on the register (a supplier, a one-off address).
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS labour_geo (pc TEXT PRIMARY KEY, lat REAL, lng REAL, label TEXT, at TEXT)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS labour_routes (a TEXT, b TEXT, miles REAL, mins INTEGER, at TEXT, PRIMARY KEY (a, b))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS labour_places (tenant_id INTEGER, name_key TEXT, name TEXT, postcode TEXT, saved_by TEXT, at TEXT, PRIMARY KEY (tenant_id, name_key))").run();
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
const r1 = n => Math.round(n * 10) / 10;
// Postcodes: compared with no spaces, shown with one.
const normPc = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const PC_RE = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/;
const prettyPc = v => { const x = normPc(v); return x.length > 4 ? x.slice(0, -3) + " " + x.slice(-3) : x; };
const pcOr = v => PC_RE.test(normPc(v)) ? prettyPc(v) : "";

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
  cfg.noHours = cfg.noHours && typeof cfg.noHours === "object" ? cfg.noHours : {};
  cfg.milesFrom = cfg.milesFrom && typeof cfg.milesFrom === "object" ? cfg.milesFrom : {};
  cfg.priceWork = cfg.priceWork && typeof cfg.priceWork === "object" ? cfg.priceWork : {};
  cfg.priceUsual = cfg.priceUsual && typeof cfg.priceUsual === "object" ? cfg.priceUsual : {};
  cfg.priceAlways = cfg.priceAlways && typeof cfg.priceAlways === "object" ? cfg.priceAlways : {};
  cfg.basePostcode = PC_RE.test(normPc(cfg.basePostcode)) ? prettyPc(cfg.basePostcode) : "PO15 5RQ";
  cfg.autoMiles = cfg.autoMiles !== false;
  { const n = Number(cfg.leaveDayHours); cfg.leaveDayHours = (cfg.leaveDayHours != null && cfg.leaveDayHours !== "" && n > 0 && n <= 24) ? n : null; }
  cfg.startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.startDate || "")) ? cfg.startDate : "";
  cfg.officeEntryFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg.officeEntryFrom || "")) ? mondayOf(cfg.officeEntryFrom) : "";
  cfg.mustAccount = cfg.mustAccount !== false;
  cfg.absenceTypes = cleanAbsences(cfg.absenceTypes) || DEFAULT_ABSENCES.map(a => Object.assign({}, a));
  { const out = {}; const src = (cfg.college && typeof cfg.college === "object") ? cfg.college : {};
    for (const u of Object.keys(src)) { const c = cleanCollege(src[u]); if (c) out[u] = c; }
    cfg.college = out; }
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
const strictEnv = env => { const e = Object.create(env); e.__labourStrict = true; return e; };
const soft = (env, e) => { if (env && env.__labourStrict) throw e; };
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
  let noCost = new Set(), noHours = new Set();
  try { const c = cfg || await getCfg(env, tid); noCost = new Set(Object.keys(c.noCost || {}).filter(k => c.noCost[k] === true).map(lc)); noHours = new Set(Object.keys(c.noHours || {}).filter(k => c.noHours[k] === true).map(lc)); } catch (e) { soft(env, e); }
  const rows = (await db.prepare("SELECT username, first_name, last_name, email, status, employment_type, profile, vehicle_assigned FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  let engCfg = { defaults: {}, byUser: {} };
  try { engCfg = await getEngCfg(env, tid); } catch (e) { soft(env, e); }
  const all = [], byLc = new Map(), eff = new Map(), nameMap = {}, leftMap = {};
  for (const r of rows) {
    let prof = {}; try { prof = JSON.parse(r.profile || "{}") || {}; } catch {}
    const staffType = prof.staffType || "field";
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ") || r.username;
    let e = NO_EFF; try { e = effectiveCfg(engCfg, r) || NO_EFF; } catch {}
    const active = String(r.status || "Active").toLowerCase() !== "disabled" && staffType !== "client";
    const p = { username: r.username, name, role: staffType === "office" ? "Office" : "Field", staffType,
      employment: e.selfEmployed ? "Self-employed" : "Employed", email: r.email || "", active, homePc: pcOr(prof.homePostcode),
      // The van allocated to them in Vehicles (the registration). Their day is entered from that van's tracker, so they head the daily list.
      van: active ? String(r.vehicle_assigned || "").trim().toUpperCase() : "" };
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
  try { xrows = (await db.prepare("SELECT * FROM labour_people WHERE tenant_id=?").bind(tid).all()).results || []; } catch (e) { soft(env, e); }
  const pos = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? n : null; };
  for (const r of xrows) {
    const rules = safeParse(r.rules) || {};
    const e = { rate: pos(r.rate), rateType: r.rate_type === "day" ? "day" : "hour", commute: rules.commute === true, lunch: rules.lunch === true,
      commuteMins: Number(rules.commuteMins) || 30, lunchMins: Number(rules.lunchMins) || 30, lunchThresholdH: Number(rules.lunchThresholdH) || 6,
      overtimeMult: pos(rules.overtimeMult), overtimeThresholdH: Number(rules.overtimeThresholdH) || 8, selfEmployed: true, mileage: false };
    const active = Number(r.active) !== 0;
    const p = { username: r.id, name: r.name || "Unnamed", role: "Additional", staffType: "extra", employment: "Additional", email: "",
      active, extra: true, company: r.company || "", sitelogId: r.sitelog_person_id ? String(r.sitelog_person_id) : "", homePc: pcOr(rules.homePostcode) };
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
  return { all, byLc, eff, noHours, nameMap, extraBySitelog, nearName, leaver, effOf, person: u => byLc.get(lc(u)) || null,
    homePc: u => (byLc.get(lc(u)) || {}).homePc || "" };
}
// The EVERYDAY people — who is on the daily list by default. Until someone
// edits it, that is every active field engineer on the portal.
function everydaySet(cfg, P) {
  const on = k => !(P.noHours && P.noHours.has(k));       // invoices per job → never on the list
  if (cfg.pinsSet) return new Set((cfg.pins || []).map(lc).filter(on));
  return new Set(P.all.filter(u => u.staffType === "field").map(u => lc(u.username)).filter(on));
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
// What a day off is paid as when nobody has typed the hours: the standard day (half
// for a half day). Only for an EMPLOYED person paid by the hour, only for paid leave
// and bank holidays, never at a weekend. null = the hours still have to be typed.
const stdLeave = (cfg, e, day, half) => (cfg.leaveDayHours && !e.selfEmployed && e.rateType !== "day" && !isWeekend(day)) ? cfg.leaveDayHours / (half ? 2 : 1) : null;
const absenceOf = d => (d && d.absence && d.absence.type) ? d.absence : null;
const rulesOf = e => ({ rateType: e.rateType === "day" ? "day" : "hour",
  commute: e.commute ? (e.commuteMins || 30) : 0,
  lunch: e.lunch ? (e.lunchMins || 30) : 0, lunchAfterH: e.lunchThresholdH || 6,
  ot: (e.rateType !== "day" && e.overtimeMult > 0) ? { mult: e.overtimeMult, afterH: e.overtimeThresholdH || 8 } : null });
// One person as the People tab sees them (money only for a director).
function personOut(u, cfg, P, money, ev, cst, today) {
  const e = P.effOf(u.username);
  const o = { username: u.username, name: u.name, role: u.role, employment: u.employment, extra: !!u.extra, company: u.company || "", sitelog: !!u.sitelogId,
    active: u.active !== false, everyday: (ev || everydaySet(cfg, P)).has(lc(u.username)), payRule: defRule(cfg, P, u.username),
    fuel: fuelDefaultFor(cfg, u.username, e, u.extra), rules: rulesOf(e), noRate: !e.rate && !e.noCost, noCost: !!e.noCost, noHours: P.noHours.has(lc(u.username)),
    van: u.van || "", milesFrom: cfg.milesFrom[u.username] === "home" ? "home" : "office", homeSet: !!u.homePc, priceWork: cfg.priceWork[u.username] === true, priceAlways: alwaysPrice(cfg, u.username),
    set: { travel: !!e.commute, travelMins: e.commuteMins || 30, lunch: !!e.lunch, lunchMins: e.lunchMins || 30,
      otMult: e.overtimeMult || null, otAfterH: e.overtimeThresholdH || 8, rateType: e.rateType === "day" ? "day" : "hour" } };
  o.pinned = o.everyday;
  { const ck = Object.keys(cfg.college || {}).find(x => lc(x) === lc(u.username));     // college days (no money in it — the office sees it too)
    o.college = ck ? collegeOut(cfg.college[ck], cst ? cst[lc(u.username)] : null, today || londonDay()) : null; }
  if (money) { o.rate = e.rate || null; o.fuelRate = cfg.fuelRate[u.username] != null ? Number(cfg.fuelRate[u.username]) : null; o.homePostcode = u.homePc || "";
    o.priceUsual = Number(cfg.priceUsual[u.username]) > 0 ? r2(Number(cfg.priceUsual[u.username])) : null; }
  return o;
}
const fuelDefaultFor = (cfg, username, e, extra) => FUELS.includes(cfg.fuelDefault[username]) ? cfg.fuelDefault[username] : (extra ? "none" : (e && e.mileage ? "allowance" : "company"));

// ── Pay calculation for one day ─────────────────────────────────────────────
// day = { stops:[{kind,name,code,cat,arrive,leave,mins?,legMi,legMin}], leftHome, gotHome,
//         homeLeg:{legMi,legMin}, fuel:"company"|"allowance"|"none", noLunch }
// A stop is timed (arrive+leave) or a duration (`mins`, e.g. an accepted timesheet
// figure). Overlapping stops count ONCE. A finish before its start rolls past
// midnight (night work), exactly as the timesheet maths does.
//
// PRICE WORK (`stop.price`) — an agreed all-in price for a job. Nothing else is
// paid for it: not the time on that stop, not the drive to it (nor the drive
// home after it, when it was the last stop of the day), and no own-vehicle
// mileage for those journeys. The price itself (`stop.priceAmt`) is added by a
// director; until it is, the stop counts in `priceMissing`.

// The day's stops in the order they happened, each with the minutes driven INTO it.
function dayLegs(d) {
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
  return { seq, firstTimed, lastTimed, homeDrive };
}
// A mate copies the lead's sites and times — never the lead's agreed price:
// the price is the lead's own deal, the mate is paid their own hours.
const mateStop = s => { const o = Object.assign({}, s); delete o.price; delete o.priceAmt; delete o.priceIn; delete o.priceAuto; delete o.priceWith; return o; };
const isPriceStop = s => !!s && s.kind !== "supplier" && s.price === true;
const priceSet = s => s.priceAmt != null && s.priceAmt !== "" && Number.isFinite(Number(s.priceAmt));
// A person's own price-work settings (People), put onto a day that is still being
// entered: someone whose work is nearly all price work has every job START as
// price work (a job unticked by hand — `price:false` — stays unticked), and a
// price job nobody has priced takes their usual price. A typed price is never
// touched, and a confirmed day is never reworked (callers only pass open days).
const usualPrice = (cfg, u) => { const n = Number(cfg && cfg.priceUsual && cfg.priceUsual[u]); return (cfg && cfg.priceWork && cfg.priceWork[u] === true && n > 0) ? r2(n) : 0; };
const alwaysPrice = (cfg, u) => !!(cfg && cfg.priceWork && cfg.priceWork[u] === true && cfg.priceAlways && cfg.priceAlways[u] === true);
//
// ONE PRICE PER JOB. A price the system filled in is marked `priceAuto` (a typed
// one never is) and is worked out afresh every time the day is saved, until the
// day is confirmed. The SAME job again for the same person — later that day, or
// on another day (`prior`: job id → the day that carries its price) — does not
// take the usual price a second time: that visit is £0 and `priceWith` says which
// day the price sits on. Only for the same job record; two different jobs at one
// site are two prices (the weekly table flags those for a director to check).
const PRICE_SPAN = 31;                                       // days either side that the same job is looked for
function autoPrice(s, usual, at) {
  delete s.priceAmt; delete s.priceAuto; delete s.priceWith;
  if (!usual) return;
  s.priceAuto = true;
  if (at) { s.priceAmt = 0; s.priceWith = at; } else s.priceAmt = usual;
}
function applyPriceDefaults(d, cfg, prior, keep) {
  const u = d && d.username; if (!u || !cfg || cfg.priceWork[u] !== true) return d;
  const always = alwaysPrice(cfg, u), usual = usualPrice(cfg, u);
  if (!always && !usual) return d;
  const today = new Map();                                   // jobs that already carry a price earlier in this day
  for (const s of (Array.isArray(d.stops) ? d.stops : [])) {
    if (!s || s.kind === "supplier") continue;
    if (always && s.price == null) s.price = true;
    if (s.price !== true) { delete s.priceAuto; delete s.priceWith; continue; }
    const job = s.jobId ? String(s.jobId) : "";
    if ((s.priceAuto && !keep) || !priceSet(s)) autoPrice(s, usual, job ? (today.get(job) || (prior && prior.get(job)) || "") : "");   // `keep`: a day already confirmed keeps the figures it was signed off with
    if (job && !today.has(job) && priceSet(s) && Number(s.priceAmt) > 0) today.set(job, d.day || "");
  }
  return d;
}
// The jobs this person already has a price on, on OTHER stored days nearby.
async function pricedElsewhere(env, tid, cfg, username, dayStr) {
  if (!username || !DATE_RE.test(dayStr || "") || !usualPrice(cfg, username)) return null;
  const out = new Map();
  try {
    const rows = (await tenantDB(env, tid).prepare("SELECT day, data FROM labour_days WHERE tenant_id=? AND lower(username)=? AND day>=? AND day<=? AND day<>? AND status NOT IN ('none','off') ORDER BY day")
      .bind(tid, lc(username), addDays(dayStr, -PRICE_SPAN), addDays(dayStr, PRICE_SPAN), dayStr).all()).results || [];
    for (const r of rows) for (const s of ((safeParse(r.data) || {}).stops || [])) {
      if (isPriceStop(s) && s.jobId && priceSet(s) && Number(s.priceAmt) > 0 && !out.has(String(s.jobId))) out.set(String(s.jobId), r.day);
    }
  } catch (e) { soft(env, e); }                               // while SAVING, a failed look-up stops the save (else the same job could be priced twice)
  return out;
}
function computeDay(day, payRule, eff, cfg) {
  eff = eff || NO_EFF;
  const stops = Array.isArray(day.stops) ? day.stops : [];
  const lh = toMin(day.leftHome); let gh = toMin(day.gotHome);
  if (lh != null && gh === lh) gh = null;                 // identical times = a mis-press, not a 24-hour day
  const night = lh != null && gh != null && gh < lh;
  if (night) gh += 1440;
  const iv = []; let durSite = 0, durOther = 0, durPrice = 0, sumIndiv = 0, miles = 0;
  for (const s of stops) {
    miles += Number(s.legMi) || 0;
    let a = toMin(s.arrive), l = toMin(s.leave);
    const site = s.kind !== "supplier";
    if (a != null && l != null) {
      if (l < a) l += 1440;                               // on site across midnight
      if (night && a < lh) { a += 1440; l += 1440; }      // an after-midnight stop on a night shift
      iv.push({ a, l, site, price: isPriceStop(s) }); sumIndiv += l - a;
    } else if (Number(s.mins) > 0) { if (site) { durSite += Number(s.mins); if (isPriceStop(s)) durPrice += Number(s.mins); } else durOther += Number(s.mins); }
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
  // Price work on this day: the minutes on those stops, the drives into them,
  // and their miles — none of which is paid by the hour.
  const priceStops = stops.filter(isPriceStop), hasPrice = priceStops.length > 0;
  const allPrice = hasPrice && stops.filter(s => s.kind !== "supplier").every(isPriceStop);
  let priceMins = 0, priceDrive = 0, priceFirst = false, priceLast = false, priceMiles = 0, legs = null;
  if (hasPrice) {
    legs = dayLegs(day);
    priceMins = union(iv.filter(x => x.price)) + durPrice;
    for (const r of legs.seq) if (r.a != null && isPriceStop(r.s)) priceDrive += r.drive;
    priceFirst = !!legs.firstTimed && isPriceStop(legs.firstTimed.s);
    priceLast = !!legs.lastTimed && isPriceStop(legs.lastTimed.s);
    if (priceLast) priceDrive += legs.homeDrive;
    for (const s of priceStops) priceMiles += Number(s.legMi) || 0;
    if (isPriceStop(stops[stops.length - 1])) priceMiles += Number((day.homeLeg || {}).legMi) || 0;
  }
  let base = null, commute = 0, lunch = 0, paid = null;
  if (allPrice) { base = dd; paid = 0; }                    // a day of price work only: nothing is paid by the hour
  else if (rule === "door") {
    // Door-to-door = the engineer-timesheet maths, verbatim (span − the person's
    // commute deduction − their lunch), so the two systems can never disagree.
    if (dd != null && !hasPrice) {
      const c = dayCalc({ start: day.leftHome, finish: day.gotHome, noLunch: !!day.noLunch,
        _commute: { am: firstLeg == null ? undefined : firstLeg, pm: lastLeg == null ? undefined : lastLeg } }, eff);
      base = c.span; commute = c.commute; lunch = c.lunch; paid = c.paid;
    } else if (dd != null) {
      // …with a price job in the day: the same rules on what is left once the
      // price job's time and journeys are taken out (the unpaid-travel deduction
      // doesn't apply to an end of the day that is the price job's own journey).
      const cm = eff.commute ? (eff.commuteMins || 30) : 0, capc = x => x == null ? cm : Math.min(cm, x);
      commute = (priceFirst ? 0 : capc(firstLeg)) + (priceLast ? 0 : capc(lastLeg));
      const left = Math.max(0, dd - commute - priceMins - priceDrive);
      lunch = (eff.lunch && !day.noLunch && left >= (eff.lunchThresholdH || 6) * 60) ? (eff.lunchMins || 30) : 0;
      base = dd; paid = Math.max(0, left - lunch);
    }
  } else {
    base = Math.max(0, onSite - priceMins) + other;
    if (rule === "capped" && !hasPrice) base += internal + Math.min(cfg.capMins, firstLeg || 0) + Math.min(cfg.capMins, lastLeg || 0);
    else if (rule === "capped") {
      for (const r of legs.seq) if (r.a != null && r !== legs.firstTimed && !isPriceStop(r.s)) base += r.drive;
      if (!priceFirst) base += Math.min(cfg.capMins, firstLeg || 0);
      if (!priceLast) base += Math.min(cfg.capMins, lastLeg || 0);
    }
    lunch = (eff.lunch && !day.noLunch && base >= (eff.lunchThresholdH || 6) * 60) ? (eff.lunchMins || 30) : 0;
    paid = Math.max(0, base - lunch);
  }
  const noCost = !!eff.noCost;                              // not paid by us (on a subcontractor's PO) → hours count, £0 labour
  const rate = noCost ? null : (eff.rate || null), rateType = eff.rateType === "day" ? "day" : "hour";
  let pay = noCost ? 0 : null, otMins = 0, otPay = 0;
  let dayVal = null;
  if (rate) {
    if (rateType === "day") {
      pay = allPrice ? 0 : rate;
      // What a day rate BUYS: the hours that day (by their own hours rule, else the
      // time on site), what the rate comes to per hour, and what the day would be
      // worth pro rata of an 8-hour day (never more than the day rate). For the
      // directors only (see stripMoney). `proRata` = a director chose to pay that.
      if (!hasPrice) {
        const mins = paid > 0 ? paid : onSite + other;
        dayVal = { rate, mins, travel: paid > 0, hourly: mins > 0 ? r2(rate / (mins / 60)) : null, pro: mins > 0 ? r2(rate * Math.min(mins, DAY_RATE_SHORT) / DAY_RATE_SHORT) : null, short: mins > 0 && mins < DAY_RATE_SHORT };
        if (day.proRata && dayVal.pro != null) { pay = dayVal.pro; dayVal.paidPro = true; }
      }
    }
    else if (paid != null) {
      const thr = (eff.overtimeThresholdH || 8) * 60;
      if (eff.overtimeMult > 0 && paid > thr) otMins = paid - thr;
      otPay = r2((otMins / 60) * rate * (eff.overtimeMult || 1));
      pay = r2(((paid - otMins) / 60) * rate + otPay);
    }
  }
  // The agreed prices (a director's figures). A price stop with none yet is
  // counted — the week can't be approved until every one is in.
  let pricePay = 0, priceMissing = 0;
  for (const s of priceStops) { if (priceSet(s)) pricePay += Number(s.priceAmt) || 0; else priceMissing++; }
  pricePay = noCost ? 0 : r2(pricePay);
  const hourlyPay = pay;
  if (hasPrice && !noCost) pay = r2((pay || 0) + pricePay);
  // Fuel: miles × the person's own £/mile if they have one, else the standard
  // rate for the vehicle. A company van is a COST to us (job costing only); an
  // own-vehicle allowance is also PAID to the person (`fuelPaid`) — but not for
  // a price job's journeys (the price is all in).
  const own = (cfg.fuelRate && day.username != null) ? cfg.fuelRate[day.username] : null;
  const std = day.fuel === "allowance" ? cfg.fuelAllowancePerMile : cfg.fuelCompanyPerMile;
  const fuelRate = (day.fuel === "none" || noCost) ? 0 : ((own != null && Number.isFinite(Number(own))) ? Number(own) : std);
  const fuelMiles = (hasPrice && day.fuel === "allowance") ? Math.max(0, miles - priceMiles) : miles;
  const fuel = r2(fuelMiles * (Number(fuelRate) || 0));
  const out = { onSite, other, travelMin, firstLeg, lastLeg, internal, miles, fuelMiles: r1(fuelMiles), dd, base, commute, lunch, paid, otMins, pay, otPay, fuel,
    fuelPaid: day.fuel === "allowance" ? fuel : 0,
    rule, overlapMins, noRate: !rate && !noCost && !allPrice, noCost, rateType, night };
  if (dayVal) out.dayVal = dayVal;
  if (hasPrice) Object.assign(out, { priceN: priceStops.length, priceMins, pricePay, priceMissing, hourlyPay: noCost ? 0 : hourlyPay, allPrice });
  return out;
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
  // A price job is paid by its price, so it needs no times; a day of nothing
  // but price work needs no home times and no hourly rate either.
  const allPrice = sites.length > 0 && sites.every(isPriceStop);
  const untimed = stops.some(s => !isPriceStop(s) && !((toMin(s.arrive) != null && toMin(s.leave) != null) || Number(s.mins) > 0));
  // A day-rate person on ONE site needs no times: the pay is the day rate and the whole day costs to that site.
  if (untimed && !(dayRate && stops.length === 1 && sites.length === 1)) out.push("in and out times for every stop");
  // …but a day that MIXES hourly work with a price job is paid door to door for
  // the hourly part, so the price job's own times are needed to take it out —
  // without them its hours would be paid twice (by the hour and by the price).
  if (!dayRate && rule !== "onsite" && !allPrice && sites.some(s => isPriceStop(s) && !(toMin(s.arrive) != null && toMin(s.leave) != null)))
    out.push(PRICE_TIMES);
  const lh = toMin(day.leftHome), gh = toMin(day.gotHome);
  if (!dayRate && rule !== "onsite" && !allPrice && (lh == null || gh == null || lh === gh)) out.push("left-home and got-home times");
  // Nobody is signed off at £0 by accident: a pay rate, or the "not paid by us" mark.
  if (eff && !eff.rate && !eff.noCost && !allPrice) out.push(NEED_RATE);
  return out;
}
const NEED_RATE = "a pay rate for this person (or mark them as not paid by us)";
const PRICE_TIMES = "in and out times for the price-work job (the rest of the day is paid by the hour, so its hours have to be taken out)";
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
  // A day rate pays the whole day however short it was, and never mixes with a price.
  if (c.rateType === "day" && !c.noCost && !c.noRate && !c.allPrice) {
    const v = c.dayVal;
    if (v && !v.mins) w.push({ k: "dayrate", msg: "On a day rate with no times entered — put the times in so the hours can be checked" });
    else if (v && v.short) w.push({ k: "dayrate", msg: `On a day rate, but only ${hmTxt(v.mins)} was worked (under 8h) — ${v.paidPro ? "a director has set it to pro-rata pay" : "a full day will be paid"}` });
    if (c.priceN) w.push({ k: "dayprice", msg: "This day has price work AND other work on a day rate — both would be paid. Tick the other job as price work too, or check it is right." });
  }
  if (day.homeSrc === "timesheet") w.push({ k: "self", msg: "Left/got home times are the engineer's own timesheet figures" });
  // Miles that couldn't be worked out: a stop with no known postcode, or no start point.
  const nopc = stops.filter(s => s.noPc).map(s => s.name || s.code || (s.kind === "supplier" ? "A supplier stop" : "A stop"));
  if (nopc.length) w.push({ k: "nopc", msg: `${few(nopc, x => x)}: no postcode — the miles to and from ${nopc.length > 1 ? "them" : "it"} can't be worked out. Find the postcode, or type the miles in.` });
  if (day.milesNote && day.milesNote.k === "nohome") w.push({ k: "nohome", msg: "Miles are set to start from home, but no home postcode is set for them — a director adds it in People (or switch the day to the office)." });
  else if (day.milesNote) w.push({ k: "nobase", msg: `The postcode ${day.milesNote.pc || "the miles start from"} couldn't be found, so the first and last journeys can't be worked out — check it.` });
  // Booked off for the whole day, yet time was recorded: one of the two is wrong.
  if (day.leave && !day.leave.half && stops.length) w.push({ k: "leave", msg: `Booked off that day (${String(day.leave.type || day.leave || "leave").toLowerCase()}) but time was recorded — check they worked, and cancel the leave if they did` });
  // Entered ahead of time as "not in" (a college day, or snoozed for the week) — yet something was recorded or booked.
  if (day.preAbsent) w.push({ k: "pre", msg: (day.preAbsent.kind === "college" ? "Set up as a college day" : "Marked as not in for the week" + (day.preAbsent.label ? ` (${String(day.preAbsent.label).toLowerCase()})` : ""))
    + ", but time was recorded or a job was booked that day — check where they were. Confirm the day if they worked, or mark them as not in again." });
  // The person themselves has said this day is wrong, and nobody has answered yet.
  if (day.query && day.query.status === "open") w.push({ k: "query", msg: `They have queried this day: "${String(day.query.text || "").slice(0, 160)}" — answer it before confirming` });
  return w;
}

// Strip money from a day for the capture (non-director) role.
function stripMoney(d) {
  if (!d) return d;
  const c = d.computed;
  if (c) { delete c.fuel; delete c.fuelPaid; delete c.pay; delete c.otPay; delete c.pricePay; delete c.hourlyPay; delete c.dayVal; }
  delete d.rate; delete d.priceUsual;
  for (const s of (d.stops || [])) if (s && s.price) { s.priceIn = priceSet(s); delete s.priceAmt; }   // the office sees THAT a price is in, never the figure
  return d;
}
function stripSheetMoney(sh) {
  if (!sh) return sh;
  const cut = o => { if (o) { delete o.pay; delete o.otPay; delete o.fuel; delete o.leavePay; delete o.total; delete o.rate; delete o.otMult; delete o.price; delete o.toPay; delete o.dayVal; } };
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
const LEG_SRC = new Set(["typed", "calc", "est"]);
function cleanStop(s) {
  s = s && typeof s === "object" ? s : {};
  const o = { kind: s.kind === "supplier" ? "supplier" : "site", name: str(s.name, 140).trim(), code: str(s.code, 40).trim(),
    cat: CAT_IDS.has(s.cat) ? s.cat : null, arrive: hmOr(s.arrive), leave: hmOr(s.leave),
    legMi: numIn(s.legMi, 0, 2000), legMin: numIn(s.legMin, 0, 1440), siteLog: !!s.siteLog };
  const mins = Math.round(numIn(s.mins, 0, 1440)); if (mins > 0) o.mins = mins;
  const cm = Math.round(numIn(s.claimMins, 0, 1440)); if (cm > 0) o.claimMins = cm;
  for (const k of ["jobId", "ref", "projectId", "siteType", "src", "autoOut", "tapOut"]) if (s[k]) o[k] = str(s[k], 80);
  for (const k of ["booked", "noSignOut", "autoClosed", "picked"]) if (s[k]) o[k] = true;
  if (LEG_SRC.has(s.legSrc)) o.legSrc = s.legSrc;            // where this journey's miles came from: typed · calc · est
  if (pcOr(s.pc)) o.pc = pcOr(s.pc);                          // a postcode found for this stop (when its site has none)
  if (o.kind === "site" && s.price === true) {                // price work — an agreed all-in price for this job
    o.price = true;
    if (priceSet(s)) o.priceAmt = r2(numIn(s.priceAmt, 0, 1000000));
    if (s.priceAuto === true) { o.priceAuto = true; if (DATE_RE.test(s.priceWith || "") && o.priceAmt === 0) o.priceWith = s.priceWith; }   // filled in by the system, not typed
  } else if (o.kind === "site" && s.price === false) o.price = false;   // unticked by hand (someone whose jobs start as price work)
  return o;
}
function cleanDay(d) {
  d = d && typeof d === "object" ? d : {};
  const hl = d.homeLeg && typeof d.homeLeg === "object" ? d.homeLeg : {};
  const out = { stops: (Array.isArray(d.stops) ? d.stops : []).slice(0, 40).map(cleanStop),
    leftHome: hmOr(d.leftHome), gotHome: hmOr(d.gotHome), homeSrc: str(d.homeSrc, 20),
    homeLeg: Object.assign({ legMi: numIn(hl.legMi, 0, 2000), legMin: numIn(hl.legMin, 0, 1440) }, LEG_SRC.has(hl.legSrc) ? { legSrc: hl.legSrc } : {}),
    fuel: FUELS.includes(d.fuel) ? d.fuel : "company", noLunch: !!d.noLunch,
    matchTo: d.matchTo ? str(d.matchTo, 80) : null,
    signal: (d.signal && typeof d.signal === "object") ? { kind: str(d.signal.kind, 20) } : null };
  if (d.leaveHours != null && d.leaveHours !== "") out.leaveHours = numIn(d.leaveHours, 0, 24);
  if (d.basis === "site") out.basis = "site";
  if (d.proRata === true) out.proRata = true;            // a day-rate day paid pro rata (a director's call — see POST /day)
  // Where the day's miles start and finish: the office or home, or a one-off postcode.
  if (d.miles && typeof d.miles === "object") {
    const m = {}; if (d.miles.from === "home" || d.miles.from === "office") m.from = d.miles.from;
    if (pcOr(d.miles.start)) m.start = pcOr(d.miles.start); if (pcOr(d.miles.finish)) m.finish = pcOr(d.miles.finish);
    if (Object.keys(m).length) out.miles = m;
  }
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
      desc: jobDesc(r.description || d.description), sched: jobSchedDays(r, d), created: londonDateOf(r.created_at),
      pc: pcOr(d.postcode), ll: llOf(d.lat, d.lon != null ? d.lon : d.lng) }; };
  async function loadSites() {
    if (sites) return sites;
    const clientByCode = new Map(), clientByName = new Map(), codeByName = new Map(), nameByCode = new Map(), whereByCode = new Map();
    try {
      const rows = (await db.prepare("SELECT site_number, site_name, client, postcode, json_extract(data,'$.lat') AS lat, json_extract(data,'$.lng') AS lng FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0").bind(tid).all()).results || [];
      for (const r of rows) {
        const cl = r.client || "", code = String(r.site_number || "").trim(), nm = String(r.site_name || "").trim();
        if (code) { clientByCode.set(code, cl); nameByCode.set(code, nm); const nk = numKey(code); if (nk) { clientByCode.set(nk, cl); if (!nameByCode.has(nk)) nameByCode.set(nk, nm); }
          // where the site is — its pin if it has one, else its postcode (for the miles between jobs)
          const w = { pc: pcOr(r.postcode), ll: llOf(r.lat, r.lng) };
          if (w.pc || w.ll) { const ck = code.toLowerCase(); if (!whereByCode.has(ck)) whereByCode.set(ck, w); if (nk && !whereByCode.has(nk)) whereByCode.set(nk, w); } }
        if (nm) { clientByName.set(nm.toLowerCase(), cl); if (code && !codeByName.has(nm.toLowerCase())) codeByName.set(nm.toLowerCase(), code); }
      }
    } catch {}
    return (sites = { clientByCode, clientByName, codeByName, nameByCode, whereByCode });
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
  return { link, loadSites, annotate, loadJobs, jobOf: id => byId.get(String(id)) || null };
}

// ── Miles between jobs ──────────────────────────────────────────────────────
// Each journey's miles are worked out from where things are: the START point →
// each stop in turn → the FINISH point. Start and finish are the OFFICE
// (cfg.basePostcode) unless the day is set to start from the person's HOME, or
// a one-off start / finish postcode was typed for that day. Rules:
//   · a leg the office TYPED is never touched (`legSrc:"typed"`, and any miles
//     saved before this existed);
//   · a leg worked out here is marked `calc` (road miles) or `est` (straight
//     line × 1.25 — the road lookup wasn't available);
//   · a stop with no known postcode can't be worked out: it is flagged (`noPc`)
//     until someone finds its postcode — which can be saved against the site.
// Looked-up postcodes and journeys are kept (labour_geo / labour_routes), so the
// same journey is only ever looked up once.
const llOf = (lat, lng) => { const a = Number(lat), b = Number(lng); return (lat != null && lat !== "" && Number.isFinite(a) && Number.isFinite(b) && (a || b) && Math.abs(a) <= 90 && Math.abs(b) <= 180) ? { lat: a, lng: b } : null; };
const ptKey = p => p.lat.toFixed(4) + "," + p.lng.toFixed(4);
function crowMiles(a, b) {
  const R = 3958.8, t = x => x * Math.PI / 180, dLa = t(b.lat - a.lat), dLo = t(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const placeKey = name => lc(name).replace(/[^a-z0-9]+/g, " ").trim();
const milesOn = (env, cfg) => !!cfg && cfg.autoMiles !== false && !(env && env.__labourNoMiles);

// Postcode → where it is. Kept once found (a miss is never kept).
async function geocodePcs(env, list) {
  const want = [...new Set((list || []).map(normPc).filter(x => PC_RE.test(x)))];
  const out = new Map(); if (!want.length) return out;
  for (let i = 0; i < want.length; i += 80) {
    const chunk = want.slice(i, i + 80);
    try { for (const r of (await env.DB.prepare(`SELECT pc, lat, lng, label FROM labour_geo WHERE pc IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).all()).results || []) { const ll = llOf(r.lat, r.lng); if (ll) out.set(r.pc, Object.assign(ll, { label: r.label || "" })); } } catch {}
  }
  const miss = want.filter(x => !out.has(x));
  if (!miss.length) return out;
  let found = new Map();
  try {
    if (env.__labourGeo) found = await env.__labourGeo(miss);
    else for (let i = 0; i < miss.length; i += 100) {
      const res = await fetch("https://api.postcodes.io/postcodes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ postcodes: miss.slice(i, i + 100) }) });
      const j = await res.json();
      for (const r of (j && j.result) || []) { const x = r && r.result; if (x && Number.isFinite(x.latitude)) found.set(normPc(r.query), { lat: Number(x.latitude), lng: Number(x.longitude), label: [x.admin_ward, x.admin_district].filter(Boolean).join(", ") }); }
    }
  } catch {}
  const now = new Date().toISOString();
  for (const [k, g] of (found || new Map())) {
    const ll = g && llOf(g.lat, g.lng); if (!ll) continue;
    out.set(normPc(k), Object.assign(ll, { label: g.label || "" }));
    try { await env.DB.prepare("INSERT INTO labour_geo (pc,lat,lng,label,at) VALUES (?,?,?,?,?) ON CONFLICT(pc) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, label=excluded.label, at=excluded.at").bind(normPc(k), ll.lat, ll.lng, g.label || "", now).run(); } catch {}
  }
  return out;
}
// Road miles for a list of journeys [{a:{lat,lng}, b:{lat,lng}}] → [{miles, src}]
// in the same order. Kept ones are free; new ones are looked up (a few at a
// time); where the road lookup isn't available the answer is an ESTIMATE.
const ROUTE_LOOKUPS = 48;   // new journeys looked up per request — the rest are estimated this time and looked up next time
async function routeMiles(env, pairs) {
  const out = pairs.map(() => null), need = new Map();
  pairs.forEach((p, i) => {
    const a = ptKey(p.a), b = ptKey(p.b);
    if (a === b) { out[i] = { miles: 0, src: "calc" }; return; }
    const k = a + "|" + b; if (!need.has(k)) need.set(k, { a, b, pa: p.a, pb: p.b, idx: [] }); need.get(k).idx.push(i);
  });
  if (!need.size) return out;
  const keys = [...new Set([...need.values()].flatMap(x => [x.a, x.b]))], kept = new Map();
  for (let i = 0; i < keys.length; i += 40) {
    const chunk = keys.slice(i, i + 40), ph = chunk.map(() => "?").join(",");
    try { for (const r of (await env.DB.prepare(`SELECT a, b, miles FROM labour_routes WHERE a IN (${ph})`).bind(...chunk).all()).results || []) kept.set(r.a + "|" + r.b, Number(r.miles)); } catch {}
  }
  const todo = [];
  for (const x of need.values()) {
    const hit = kept.has(x.a + "|" + x.b) ? kept.get(x.a + "|" + x.b) : (kept.has(x.b + "|" + x.a) ? kept.get(x.b + "|" + x.a) : null);   // there and back are the same road, near enough
    if (hit != null && Number.isFinite(hit)) { for (const i of x.idx) out[i] = { miles: hit, src: "calc" }; } else todo.push(x);
  }
  const key = env.GOOGLE_MAPS_KEY || "";
  const lookup = async x => {
    try {
      if (env.__labourRoute) return await env.__labourRoute(x.pa, x.pb);
      if (!key) return null;
      const u = "https://maps.googleapis.com/maps/api/distancematrix/json?mode=driving&units=imperial&origins=" + x.pa.lat + "," + x.pa.lng + "&destinations=" + x.pb.lat + "," + x.pb.lng + "&key=" + encodeURIComponent(key);
      const j = await (await fetch(u)).json();
      const el = j && j.rows && j.rows[0] && j.rows[0].elements && j.rows[0].elements[0];
      return (el && el.status === "OK" && el.distance) ? el.distance.value / 1609.344 : null;
    } catch { return null; }
  };
  const now = new Date().toISOString();
  const run = todo.slice(0, ROUTE_LOOKUPS);
  for (let i = 0; i < run.length; i += 6) {
    await Promise.all(run.slice(i, i + 6).map(async x => {
      const mi = await lookup(x);
      if (mi != null && Number.isFinite(Number(mi))) {
        const v = r1(Number(mi)); x.done = true;
        for (const k of x.idx) out[k] = { miles: v, src: "calc" };
        try { await env.DB.prepare("INSERT INTO labour_routes (a,b,miles,mins,at) VALUES (?,?,?,NULL,?) ON CONFLICT(a,b) DO UPDATE SET miles=excluded.miles, at=excluded.at").bind(x.a, x.b, v, now).run(); } catch {}
      }
    }));
  }
  for (const x of todo) if (!x.done) for (const k of x.idx) out[k] = { miles: r1(crowMiles(x.pa, x.pb) * 1.25), src: "est" };
  return out;
}
// Where each stop is. A postcode typed on the stop for this day wins, then the
// job's own, the site's (pin or postcode), the project's, then a postcode
// remembered for that name (a supplier, an address that isn't a site).
async function stopFinder(env, tid, linker, stops) {
  const db = tenantDB(env, tid);
  const st = await linker.loadSites();
  await linker.loadJobs(stops.map(s => s && s.jobId), []);
  const projIds = [...new Set(stops.map(s => s && s.projectId).filter(Boolean).map(String))], projs = new Map();
  for (let i = 0; i < projIds.length; i += 60) {
    const chunk = projIds.slice(i, i + 60), ph = chunk.map(() => "?").join(",");
    let rows = [];
    try { rows = (await db.prepare(`SELECT id, site_number, json_extract(data,'$.postcode') AS pc, json_extract(data,'$.lat') AS lat, COALESCE(json_extract(data,'$.lon'), json_extract(data,'$.lng')) AS lng FROM projects WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...chunk).all()).results || []; }
    catch { try { rows = (await db.prepare(`SELECT id, site_number FROM projects WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...chunk).all()).results || []; } catch {} }
    for (const r of rows) projs.set(String(r.id), r);
  }
  const names = [...new Set(stops.filter(s => s && s.name).map(s => placeKey(s.name)).filter(Boolean))], places = new Map();
  for (let i = 0; i < names.length; i += 60) {
    const chunk = names.slice(i, i + 60);
    try { for (const r of (await db.prepare(`SELECT name_key, postcode FROM labour_places WHERE tenant_id=? AND name_key IN (${chunk.map(() => "?").join(",")})`).bind(tid, ...chunk).all()).results || []) places.set(r.name_key, pcOr(r.postcode)); } catch {}
  }
  const siteAt = code => { const c = String(code || "").trim().toLowerCase(); return (c && (st.whereByCode.get(c) || st.whereByCode.get(numKey(c)))) || null; };
  return s => {
    if (!s) return null;
    if (pcOr(s.pc)) return { pc: pcOr(s.pc) };
    const j = s.jobId ? linker.jobOf(s.jobId) : null;
    if (j && (j.ll || j.pc)) return { ll: j.ll, pc: j.pc };
    const w = siteAt(s.code); if (w) return w;
    const pr = s.projectId ? projs.get(String(s.projectId)) : null;
    if (pr) { const ll = llOf(pr.lat, pr.lng), pc = pcOr(pr.pc); if (ll || pc) return { ll, pc }; const w2 = siteAt(pr.site_number); if (w2) return w2; }
    const pk = places.get(placeKey(s.name)); if (pk) return { pc: pk };
    return null;
  };
}
// A leg counts as TYPED when the office typed it — or it was saved before miles
// were worked out here (a figure with no label on it).
const legTyped = x => !!x && (x.legSrc === "typed" || (!x.legSrc && Number(x.legMi) > 0));
const milesBaseOf = (d, cfg) => { const m = (d && d.miles && typeof d.miles === "object") ? d.miles : {}; return { from: m.from === "home" || m.from === "office" ? m.from : (cfg.milesFrom[d.username] === "home" ? "home" : "office"), start: pcOr(m.start), finish: pcOr(m.finish) }; };
// Work out the miles of every journey on these days that hasn't been typed.
// Mutates each day: stops[].legMi/legSrc, homeLeg, and — card-only, never
// stored — `milesInfo` (where the miles start; the home postcode itself only for
// a director), `noPc` on a stop and `milesNote` on the day.
const CARD_ONLY = new Set(["milesInfo", "milesNote", "noPc", "priceIn", "preAbsent", "withLead"]);
const storeJson = o => JSON.stringify(o, (k, v) => CARD_ONLY.has(k) ? undefined : v);
async function fillMiles(env, tid, cfg, P, linker, days, money, pick) {
  const on = milesOn(env, cfg);
  const work = [];
  for (const d of days) {
    if (!d) continue;
    const base = milesBaseOf(d, cfg), home = P.homePc(d.username);
    d.milesInfo = on ? { office: cfg.basePostcode, homeSet: !!home, from: base.from, start: base.start, finish: base.finish } : null;
    if (on && money && home) d.milesInfo.home = home;
    delete d.milesNote;
    for (const s of (d.stops || [])) if (s) delete s.noPc;
    if (!on || (pick && !pick(d))) continue;
    if (d.fuel === "none" || d.basis === "site" || !(d.stops || []).length) continue;
    work.push({ d, base, home });
  }
  if (!work.length) return;
  const finder = await stopFinder(env, tid, linker, work.flatMap(w => w.d.stops));
  // every postcode in play → where it is (one lookup)
  const raw = [];
  for (const w of work) {
    w.pts = w.d.stops.map(s => finder(s));
    const basePc = w.base.from === "home" ? w.home : cfg.basePostcode;
    w.startPc = w.base.start || basePc; w.finishPc = w.base.finish || basePc;
    raw.push(w.startPc, w.finishPc, ...w.pts.filter(x => x && !x.ll && x.pc).map(x => x.pc));
  }
  const geo = await geocodePcs(env, raw);
  const at = x => !x ? null : (x.ll || geo.get(normPc(x.pc)) || null);
  const pairs = [], slots = [];
  for (const w of work) {
    const d = w.d, n = d.stops.length;
    const ll = w.pts.map(at), start = w.startPc ? (geo.get(normPc(w.startPc)) || null) : null, finish = w.finishPc ? (geo.get(normPc(w.finishPc)) || null) : null;
    d.homeLeg = (d.homeLeg && typeof d.homeLeg === "object") ? d.homeLeg : {};
    // each journey: where it starts and ends (a stop, or the day's start / finish point)
    const legs = d.stops.map((s, i) => ({ leg: s, from: i === 0 ? start : ll[i - 1], to: ll[i], stops: i === 0 ? [i] : [i - 1, i], base: i === 0 ? "start" : "" }));
    legs.push({ leg: d.homeLeg, from: ll[n - 1], to: finish, stops: [n - 1], base: "finish" });
    let noBase = "";
    for (const L of legs) {
      if (legTyped(L.leg)) continue;
      if (L.from && L.to) { pairs.push({ a: L.from, b: L.to }); slots.push(L.leg); continue; }
      L.leg.legMi = 0; L.leg.legSrc = "";
      for (const i of L.stops) if (!ll[i]) d.stops[i].noPc = true;
      if (L.base === "start" && !start) noBase = noBase || "start";
      if (L.base === "finish" && !finish) noBase = noBase || "finish";
    }
    if (noBase) {
      const pc = noBase === "start" ? w.startPc : w.finishPc;
      d.milesNote = (!pc && w.base.from === "home") ? { k: "nohome" } : { k: "nobase", pc: pc || "" };
    }
  }
  if (!pairs.length) return;
  const res = await routeMiles(env, pairs);
  slots.forEach((leg, i) => { const r = res[i]; leg.legMi = r ? r.miles : 0; leg.legSrc = r ? r.src : ""; });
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
    if (data.fallbackTemplate || data.seriesSkipped || data.college || DEAD_JOB(r.status)) return null;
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
      const id = String(r.job_id || ""); if (!id || /^sl:/.test(id) || COLLEGE_ID(id) || londonDateOf(r.started_at) !== dayStr) continue;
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
    if (data.fallbackTemplate || data.college) continue;   // dormant standby pool / a college day — never a costing target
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
    if (londonDateOf(s.started_at) !== dayStr || COLLEGE_ID(s.job_id)) continue;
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
    const per = P.person(u); if (!per || notCosted(P, pinned, lc(u))) continue;   // not the office popping onto a site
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
  } catch (e) { soft(env, e); }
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
// A college day's place-holder on the scheduler (sla.js upsertCollegeJob) — never a
// booking, a job to cost to, or time worked.
const COLLEGE_ID = id => String(id || "").startsWith("college:");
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
    if (londonDateOf(r.scheduled_at) !== dayStr || DEAD_JOB(r.status) || COLLEGE_ID(r.id)) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate || data.seriesSkipped || data.college) continue;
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
    const r = (await db.prepare("SELECT DISTINCT username FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<? AND COALESCE(job_id,'') NOT LIKE 'college:%'").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) { const k = lc(x.username); if (k) out.set(k, "worked"); }
  } catch {}
  try {
    const r = (await db.prepare("SELECT assigned_to, status, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || [];
    for (const x of r) {
      if (DEAD_JOB(x.status)) continue;
      let data = {}; try { data = JSON.parse(x.data || "{}") || {}; } catch {}
      if (data.college) continue;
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
  const fieldOrPinned = P.all.filter(u => !notCosted(P, pinned, lc(u.username)));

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
    if (inDay.has(k) || notCosted(P, pinned, k)) continue;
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
    if (inDay.has(k) || offLeave[k] || P.noHours.has(k)) continue; const u = P.byLc.get(k); if (!u) continue;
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
  for (const k of P.noHours) wk.delete(k);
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
  d.van = (p && p.van) || "";                             // allocated a van in Vehicles → listed first (their day comes off the tracker)
  d.employment = (p && p.employment) || "Employed";
  d.stops = Array.isArray(d.stops) ? d.stops : [];
  d.computed = computeDay(d, d.payRule, e, cfg);
  d.rules = rulesOf(e);
  d.rate = e.rate ? { rate: e.rate, rateType: e.rateType === "day" ? "day" : "hour" } : null;
  const live = d.status !== "off" && d.status !== "none";
  d.missing = live ? missingFor(d, d.payRule, e) : [];
  d.warn = live ? warnFor(d, d.computed) : [];
  d.ready = (d.status === "est" || d.status === "open") && !d.missing.length && !d.warn.length;
  d.needRate = live && !e.rate && !e.noCost && !(d.computed && d.computed.allPrice);   // the sign-off asks for the rate (or "not paid by us") — not for a day of price work only
  d.noCost = !!e.noCost;
  d.priceOk = cfg.priceWork[d.username] === true;          // the office may mark this person's jobs as price work
  d.priceAlways = alwaysPrice(cfg, d.username);            // …and every job of theirs starts as price work
  { const up = usualPrice(cfg, d.username); if (up) d.priceUsual = up; else delete d.priceUsual; }   // a director's figure (stripped for the office)
  // A SiteLog sign-in with no sign-out: flagged until someone types the finish in.
  d.noSign = live && !PAID(d.status) && d.stops.some(s => s.noSignOut && !s.leave);
  // "Didn't work" with no reason, for someone who works every day: still to be accounted for.
  d.needReason = d.status === "none" && !absenceOf(d) && !!d.pinned && accountScope(cfg, d.day);
  return d;
}

// One day, fully assembled: the auto-build overlaid with whatever is stored.
async function assembleDay(env, tid, dayStr, cfg, P, opts = {}) {
  const linker = makeLinker(env, tid);
  const stored = await getStoredDays(env, tid, dayStr);
  const storedBy = new Map(stored.map(d => [lc(d.username), d]));
  const built = await buildDaysFromSources(env, tid, dayStr, cfg, P, linker);
  const pinned = everydaySet(cfg, P);
  const days = [], seen = new Set();
  for (const b of built.days) {
    const k = lc(b.username); let s = storedBy.get(k);
    // A day entered AHEAD of time ("not in for the week", a college day) gives way
    // to what actually happened: recorded or booked work brings the card back,
    // flagged; a holiday booked since then shows as the holiday.
    const pre = s ? preOf(s) : null;
    if (pre && (b.status === "off" || b.status === "est" || b.status === "held" || (b.stops || []).length)) {
      if (b.status !== "off") b.preAbsent = { kind: pre.kind, label: (absenceOf(s) || {}).label || "", by: pre.by || "", at: pre.at || "" };
      s = null;
    }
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
  // Someone set to work WITH another engineer (the Tomorrow setting) who was on
  // that engineer's jobs this day: say who, so the office can match their day to
  // the lead's in one tap. Read off the jobs themselves; shown, never stored.
  try {
    const withMap = await (await import("./tomorrow.js")).withLeadOn(env, tid, dayStr);
    for (const d of days) {
      const lead = withMap[normId(d.username)];
      if (!lead || PAID(d.status) || d.status === "none" || d.status === "off") continue;
      const per = P.person(lead);
      d.withLead = { username: per ? per.username : lead, name: per ? per.name : lead };
    }
  } catch {}
  // Price work for the people set up for it (every job, and/or their usual price) — only on days still being entered.
  for (const d of days) if (!PAID(d.status) && d.status !== "none" && d.status !== "off") { if (!d.day) d.day = dayStr; applyPriceDefaults(d, cfg, await pricedElsewhere(env, tid, cfg, d.username, dayStr)); }
  // Miles for every journey not typed by hand — on days still being entered (a
  // confirmed day keeps the miles it was signed off with).
  try { await fillMiles(env, tid, cfg, P, linker, days, !!opts.money, d => !PAID(d.status) && d.status !== "none" && d.status !== "off"); } catch {}
  for (const d of days) finishDay(d, cfg, P);
  const suggestions = (built.suggestions || []).filter(x => !seen.has(lc(x.username)));
  return { days, suggestions };
}

// ── Receipts: money someone paid out of their own pocket ────────────────────
// Materials, parking and the like, paid back WITH THAT WEEK'S WAGES. Every one
// needs a photo or document of the receipt. The person sends their own (it
// waits as `pending` until the office has checked it); the office can add one
// for anybody (straight to `ok`). Only `ok` receipts are paid. Each belongs to a
// pay WEEK: the week of the receipt — unless that week is already approved, or
// long gone, when it rolls into the week being entered now.
const RECEIPT_KINDS = ["materials", "parking", "fuel", "other"];
const RECEIPT_MAX = 15 * 1024 * 1024;
const RECEIPT_TYPES = /^(image\/(jpeg|png|webp|heic|heif|gif)|application\/pdf)$/i;
const receiptTag = id => ("lrc:" + id).slice(0, 60);
const shapeReceipt = r => ({ id: r.id, day: r.day, week: r.week, username: r.username, amount: Number(r.amount) || 0, kind: r.kind || "other", note: r.note || "",
  job: safeParse(r.job) || null, fileName: r.file_name || "", fileType: r.file_type || "", status: r.status || "pending", reason: r.reason || "",
  addedBy: r.added_by || "", addedAt: r.added_at || "", checkedBy: r.checked_by || "", checkedAt: r.checked_at || "" });
async function receiptsIn(env, tid, { week, weekFrom, weekTo, dayFrom, dayTo, username } = {}) {
  const db = tenantDB(env, tid); const w = ["tenant_id=?"], a = [tid];
  if (week) { w.push("week=?"); a.push(week); }
  if (weekFrom) { w.push("week>=?"); a.push(weekFrom); } if (weekTo) { w.push("week<=?"); a.push(weekTo); }
  if (dayFrom) { w.push("day>=?"); a.push(dayFrom); } if (dayTo) { w.push("day<=?"); a.push(dayTo); }
  try { return ((await db.prepare(`SELECT * FROM labour_receipts WHERE ${w.join(" AND ")} ORDER BY day, added_at`).bind(...a).all()).results || [])
    .filter(r => !username || lc(r.username) === lc(username)); } catch { return []; }
}
// A link to the receipt's picture. Never handed out unless links can be signed.
async function receiptOut(env, origin, r, P) {
  const o = shapeReceipt(r); const per = P && P.person(r.username);
  o.name = (per && per.name) || r.username;
  o.url = (r.file_key && fileSigningEnabled(env)) ? await signedFileUrl(env, origin, "/labour/receipt-file", r.file_key, 7 * 86400, { stable: true }) : "";
  return o;
}
// Which pay week a receipt goes on.
// The week of the receipt's own date if that is this week or last week and still
// open; otherwise the week being entered now — rolling forward past any week
// already approved. Never a week from before the office took over entering the
// hours: nobody approves those here, so a receipt put on one would never be paid.
async function receiptWeek(env, tid, dayStr, today, cfg) {
  const cur = mondayOf(today), w0 = mondayOf(dayStr);
  let w = (w0 >= addDays(cur, -7) && w0 <= cur) ? w0 : cur;
  const from = cfg && cfg.officeEntryFrom; if (from && w < from) w = mondayOf(from);
  for (let i = 0; i < 8; i++) { if ((await weekStatus(env, tid, w)) === "open") return w; w = addDays(w, 7); }
  return w;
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
        price: 0, priceN: 0, priceMissing: 0, expenses: 0, expensesN: 0, expensesPending: 0, hourlyDays: 0,
        leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, absDays: 0, absences: {}, perDay: {} };
      people.set(k, p);
    }
    return p;
  };
  // Booked leave is read first: a "wasn't in" day entered AHEAD of time (a college
  // day, a week snooze) gives way to a holiday booked for that day since.
  let leave = {};
  try { leave = await approvedLeaveInRange(env, tid, from, to); } catch (e) { soft(env, e); }
  const leaveBy = new Map();
  for (const un of Object.keys(leave || {})) leaveBy.set(lc(un), leave[un] || {});
  for (const r of rows) {
    const d = shapeDay(r); const k = lc(d.username); if (!k) continue;
    if (preOf(d) && (leaveBy.get(k) || {})[d.day]) continue;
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
      p.perDay[d.day] = { status: d.status, rule, paidMins: c.paid, otMins: c.otMins || 0, pay: c.pay, otPay: c.otPay || 0, fuel: c.fuelPaid || 0, miles: c.miles || 0,
        paidMiles: d.fuel === "allowance" ? (c.fuelMiles != null ? c.fuelMiles : (c.miles || 0)) : 0 };
      if (c.dayVal) p.perDay[d.day].dayVal = c.dayVal;
      if (!c.allPrice) p.hourlyDays++;
      if (c.priceN) {                                       // price work: an agreed price, not hours
        p.price += c.pricePay || 0; p.priceN += c.priceN; p.priceMissing += c.priceMissing || 0;
        Object.assign(p.perDay[d.day], { price: c.pricePay || 0, priceN: c.priceN, priceMissing: c.priceMissing || 0 });
      }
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
  let bank = {};
  try { bank = await bankHolidaysInRange(env, tid, from, to); } catch (e) { soft(env, e); }
  const tsLeave = await timesheetLeaveHours(env, tid, from, to);
  const dates = []; for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const candidates = new Map();
  for (const u of P.all) if (!notCosted(P, pinned, lc(u.username))) candidates.set(lc(u.username), u.username);
  for (const [k, p] of people) candidates.set(k, p.username);
  for (const [k, username] of candidates) {
    const e = P.effOf(username), mine = leaveBy.get(k) || {}, stored = storedLeave.get(k) || {}, ts = tsLeave.get(k) || {};
    for (const date of dates) {
      const lv = mine[date], rawBank = bank[date] || null, bh = (!e.selfEmployed && rawBank) ? rawBank : null;
      if (!lv && !rawBank) continue;
      { const pp = people.get(k); if (pp && pp.perDay[date] && pp.perDay[date].absence) continue; }   // the office gave that day its own reason
      const has = stored[date] != null ? stored[date] : (ts[date] != null ? ts[date] : null);
      // Self-employed on a bank holiday (no paid-leave path): show it, UNPAID, 0h —
      // so the sheet reads "Bank Holiday – Unpaid" instead of a blank day. No pay.
      if (!bh && !lv && rawBank && e.selfEmployed) {
        if (workedOn.has(k + "|" + date) || has != null || isWeekend(date)) continue;   // worked it → paid as worked; not a working day
        const p = rowFor(username); p.leaveDays += 1;
        p.perDay[date] = { status: "off", leave: (rawBank.kind === "shutdown" ? "Company Shutdown" : "Bank Holiday") + " – Unpaid", half: "", hours: 0, bank: true, unpaid: true };
        continue;
      }
      if (!lv && !bh) continue;   // self-employed with only a bank day is handled above
      const halfWorked = workedOn.has(k + "|" + date) && !!(lv && lv.half) && !bh && !/unpaid/i.test(lv.type || "");
      if (workedOn.has(k + "|" + date) && has == null && !(halfWorked && stdLeave(cfg, e, date, true) != null)) {
        // They worked it — paid as a worked day. But HALF a day booked off and half
        // worked is owed its half day's leave too: until those hours are in, it counts
        // as missing (it used to be dropped without a word).
        if (lv && lv.half && !bh && !e.selfEmployed && !/unpaid/i.test(lv.type || "")) {
          const p = rowFor(username); p.leaveDays += 0.5; p.leaveMissing++;
          Object.assign(p.perDay[date], { halfLeave: lv.type || "Holiday", half: lv.half });
        }
        continue;
      }
      if (isWeekend(date) && has == null) continue;                   // leave spans carry weekends; not paid days
      const type = bh ? bh.label : (lv.type || "Holiday");
      const half = (!bh && lv && lv.half) || "";
      const unpaid = !bh && /unpaid/i.test(type);
      const hours = has != null ? has : ((unpaid || e.selfEmployed) ? 0 : stdLeave(cfg, e, date, half));
      const p = rowFor(username);
      p.leaveDays += half ? 0.5 : 1;
      if (hours == null) p.leaveMissing++;
      else { p.leaveHours += hours; if (e.rate && e.rateType !== "day") p.leavePay += hours * e.rate; }
      // A half day off on a day they also worked: keep the worked day, with the leave beside it.
      if (workedOn.has(k + "|" + date) && p.perDay[date]) Object.assign(p.perDay[date], { halfLeave: type, half, halfHours: hours, halfBank: !!bh });
      else p.perDay[date] = { status: "off", leave: type, half, hours, bank: !!bh };
    }
  }
  // Receipts for these pay weeks: checked ones are paid back with the wages.
  const receipts = [];
  for (const r of await receiptsIn(env, tid, { weekFrom: from, weekTo: to })) {
    if (r.status === "rejected") continue;
    const p = rowFor(r.username);
    if (r.status === "ok") { p.expenses += Number(r.amount) || 0; p.expensesN++; } else p.expensesPending++;
    receipts.push(r);
  }
  const sheet = [...people.values()].filter(p => p.worked || p.pending || p.leaveDays || p.absDays || p.expensesN || p.expensesPending).map(p => {
    p.pay = r2(p.pay); p.otPay = r2(p.otPay); p.fuel = r2(p.fuel); p.leavePay = r2(p.leavePay); p.total = r2(p.pay + p.leavePay);
    p.price = r2(p.price); p.expenses = r2(p.expenses);
    p.toPay = r2(p.total + p.fuel + p.expenses);            // wages + mileage + receipts — what reaches them
    // Someone who did nothing but price work that week needs no hourly rate.
    if (p.noRate && p.worked && !p.hourlyDays && !p.leaveHours) p.noRate = false;
    delete p.hourlyDays;
    return p;
  }).sort((a, b) => (EMP_ORDER[a.employment] ?? 9) - (EMP_ORDER[b.employment] ?? 9) || String(a.name).localeCompare(String(b.name)));
  const zero = { worked: 0, paidMins: 0, otMins: 0, pay: 0, otPay: 0, fuel: 0, miles: 0, pending: 0, leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, absDays: 0, total: 0, noRate: 0,
    price: 0, priceN: 0, priceMissing: 0, expenses: 0, expensesN: 0, expensesPending: 0, toPay: 0 };
  const totals = sheet.reduce((t, p) => { for (const k of Object.keys(zero)) t[k] += (k === "noRate" ? ((p.noRate && (p.worked || p.leaveHours)) ? 1 : 0) : (Number(p[k]) || 0)); return t; }, Object.assign({}, zero));
  for (const k of ["pay", "otPay", "fuel", "leavePay", "total", "price", "expenses", "toPay"]) totals[k] = r2(totals[k]);
  return { sheet, totals, receipts: receipts.map(shapeReceipt) };
}
const EMP_ORDER = { "Employed": 0, "Self-employed": 1, "Additional": 2 };
// What "has anything changed since approval?" compares — hours, pay AND leave per person.
const fingerprint = sh => JSON.stringify([((sh && sh.sheet) || []).map(p => [lc(p.username), p.worked, Math.round(p.paidMins || 0), Math.round((p.pay || 0) * 100), p.leaveHours || 0, Math.round((p.leavePay || 0) * 100), p.pending || 0, p.absDays || 0]
    .concat((p.expenses || p.fuel) ? [Math.round((p.expenses || 0) * 100), Math.round((p.fuel || 0) * 100)] : [])),   // receipts and mileage too — left off where there are none, so sheets approved before receipts existed still compare equal
  (sh && Array.isArray(sh.office)) ? sh.office.map(o => [lc(o.username), Math.round(o.paid || 0)]) : null]);
// Office staff for a week — straight from the office clock (seconds). `awaiting`
// = auto-stopped days whose finish the person has not confirmed yet.
async function officeRows(env, tid, weekStart) {
  const { officeWeekSummary, closeOverdue } = await import("./office.js");
  // Someone who never clocked out is stopped first (as the office timesheet does):
  // left running, that whole day would count as nothing.
  await closeOverdue(env, tid);
  // `days` (clocked seconds per date) and `holidays` (approved leave per date)
  // are frozen with the sheet too — the Xero payroll feed sends a line per day.
  return ((await officeWeekSummary(env, tid, weekStart)).users || []).map(u => ({ username: u.username, name: u.name,
    clocked: u.total || 0, leave: u.holidayTotal || 0, paid: u.paidTotal || 0, open: !!u.open, awaiting: u.awaiting || 0,
    days: u.days || {}, holidays: u.holidays || {} }));
}

// What on a sheet would pay somebody the wrong amount. (Blank days, unanswered
// queries and unpriced jobs are checked separately, before the sheet is built.)
function payStops(sh) {
  const out = [], who = (list, f) => list.map(f).join(", ");
  const rows = (sh && sh.sheet) || [], off = (sh && sh.office) || [];
  const lv = rows.filter(p => p.leaveMissing), nr = rows.filter(p => p.noRate && (p.worked || p.leaveHours)), pd = rows.filter(p => p.pending);
  if (lv.length) out.push("paid hours missing for time off (" + who(lv, p => p.name + (p.leaveMissing > 1 ? " ×" + p.leaveMissing : "")) + ")");
  if (pd.length) out.push("days not confirmed (" + who(pd, p => p.name + (p.pending > 1 ? " ×" + p.pending : "")) + ")");
  if (nr.length) out.push("no pay rate (" + who(nr, p => p.name) + ")");
  const op = off.filter(o => o.open), aw = off.filter(o => o.awaiting);
  if (op.length) out.push("office clock still running (" + who(op, o => o.name) + ")");
  if (aw.length) out.push("office finish times not confirmed (" + who(aw, o => o.name + (o.awaiting > 1 ? " ×" + o.awaiting : "")) + ")");
  return out;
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
// entered yet". NO pay rate and no day-by-day pay is ever sent here — engineers
// are not shown rates in the app. The one figure is the total a self-employed
// person's invoice will come to, once a director has approved the week.
async function myWeek(env, tid, who, monday, cfg, P, origin) {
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
  const out = [], tot = { worked: 0, paidMins: 0, otMins: 0, leaveHours: 0, miles: 0, priceN: 0 };
  for (const date of days) {
    let d = stored.get(date); const fd = frow && frow.perDay ? frow.perDay[date] : null;
    const lv = leave[date] || null, rawBank = bank[date] || null, bh = (!e.selfEmployed && rawBank) ? rawBank : null;
    if (d && preOf(d) && (date > today || lv)) d = null;   // entered ahead (college day / week snooze): not shown before its day, and a holiday booked since wins
    const o = { date, state: date > today ? "future" : "notyet", query: qs.get(date) || null };
    if (rawBank) o.bank = rawBank.label || (rawBank.kind === "shutdown" ? "Company shutdown" : "Bank holiday");
    if (d && PAID(d.status)) {
      const rule = ruleOfDay(d, cfg, P, username);
      const c = computeDay(d, rule, e, cfg);
      // Once approved, the hours shown are the APPROVED ones (a later edit shows only after a re-approve).
      const paid = (fd && PAID(fd.status) && fd.paidMins != null) ? fd.paidMins : c.paid;
      const ot = (fd && PAID(fd.status)) ? (fd.otMins || 0) : (c.otMins || 0);
      Object.assign(o, { state: "entered", rule, leftHome: rule === "onsite" ? "" : (d.leftHome || ""), gotHome: rule === "onsite" ? "" : (d.gotHome || ""),
        stops: (d.stops || []).map(s => Object.assign({ name: s.name || s.code || (s.kind === "supplier" ? "Supplier" : "Site"), kind: s.kind === "supplier" ? "supplier" : "site",
          arrive: s.arrive || "", leave: s.leave || "", mins: Number(s.mins) || 0 }, isPriceStop(s) ? { price: true } : {})),
        paidMins: paid, otMins: ot, commute: c.commute || 0, lunch: c.lunch || 0, noLunch: !!d.noLunch, dayRate: e.rateType === "day",
        doorMins: c.dd, onSiteMins: c.onSite, travelMins: c.travelMin, miles: d.fuel === "allowance" ? (c.fuelMiles != null ? c.fuelMiles : (c.miles || 0)) : 0 });
      tot.worked++; if (paid != null) tot.paidMins += paid; tot.otMins += ot; tot.miles += o.miles;
      if (c.priceN) { o.priceN = c.priceN; tot.priceN += c.priceN; }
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
    const unpaidBank = rawBank && e.selfEmployed && !lv;   // self-employed bank holiday, no booking → show unpaid, 0h
    if (o.state !== "entered" && !o.absence && (lv || bh || unpaidBank)) {
      if (unpaidBank) {
        o.state = "leave"; o.leave = { type: (rawBank.kind === "shutdown" ? "Company Shutdown" : "Bank Holiday") + " – Unpaid", half: "", hours: 0, unpaid: true };
      } else {
        const hours = fd && fd.status === "off" ? fd.hours : ((d && d.leaveHours != null) ? Number(d.leaveHours) : (!bh && /unpaid/i.test(lv.type || "")) ? null : stdLeave(cfg, e, date, !bh && lv && lv.half));
        o.state = "leave"; o.leave = { type: bh ? (bh.label || "Bank holiday") : (lv.type || "Holiday"), half: (!bh && lv && lv.half) || "", hours: hours == null ? null : hours };
        if (hours != null) tot.leaveHours += Number(hours) || 0;
      }
    } else if (o.state === "entered" && lv && lv.half) { const h2 = (d && d.leaveHours != null) ? Number(d.leaveHours) : /unpaid/i.test(lv.type || "") ? null : stdLeave(cfg, e, date, true); o.leave = { type: lv.type || "Holiday", half: lv.half, hours: h2 }; if (h2 != null) tot.leaveHours += h2; }
    out.push(o);
  }
  tot.miles = Math.round(tot.miles * 10) / 10;
  const money = showMoney ? { total: invoiceTotal(frow), expenses: frow.expenses || 0 } : null;
  // Their own receipts: the ones dated in this week, and any being paid with it.
  const recs = new Map();
  for (const r of await receiptsIn(env, tid, { week: monday, username })) recs.set(r.id, r);
  for (const r of await receiptsIn(env, tid, { dayFrom: from, dayTo: to, username })) recs.set(r.id, r);
  const receipts = [];
  for (const r of [...recs.values()].sort((a, b) => String(a.day).localeCompare(String(b.day)) || String(a.added_at).localeCompare(String(b.added_at)))) {
    const o = await receiptOut(env, origin || "", r, P);
    // Their own, still waiting to be checked, in a week that isn't locked → they can take it back.
    o.canDelete = r.status === "pending" && lc(r.added_by) === lc(username);
    receipts.push(o);
  }
  tot.expenses = r2(receipts.filter(r => r.status === "ok" && r.week === monday).reduce((t, r) => t + r.amount, 0));
  return { week: monday, officeEntered, officeEntryFrom: cfg.officeEntryFrom || "", username, name: (per && per.name) || username,
    employment: (per && per.employment) || "Employed", selfEmployed: !!e.selfEmployed, status, locked: approved,
    approvedBy: approved ? (wk.approved_by || "") : "", approvedAt: approved ? (wk.approved_at || "") : "",
    onSheet: !!(frow && (frow.worked || frow.leaveHours || frow.expenses)), days: out, totals: tot, money, receipts };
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
    if (Number(pd.halfHours) > 0) out.lines.push({ date, kind: "leave", desc: (pd.halfLeave || "Leave") + " (half day)", hours: Number(pd.halfHours) });
    if (PAID(pd.status)) {
      const d = stored.get(date);
      const names = d ? [...new Set((d.stops || []).filter(s => s.kind !== "supplier").map(s => s.name || s.code).filter(Boolean))] : [];
      out.lines.push(Object.assign({ date, kind: "work", desc: names.join(", ") || "Site work", paidMins: pd.paidMins || 0, otMins: pd.otMins || 0, pay: pd.pay, fuel: pd.fuel || 0, miles: pd.fuel ? (pd.paidMiles != null ? pd.paidMiles : (pd.miles || 0)) : 0 },
        pd.priceN ? { price: pd.price || 0, priceN: pd.priceN } : {}, (pd.dayVal && pd.dayVal.paidPro) ? { proRata: true } : {}));
    } else if (pd.status === "off" && Number(pd.hours) > 0) out.lines.push({ date, kind: "leave", desc: pd.leave || "Leave", hours: Number(pd.hours) });
    else if (pd.status === "none" && pd.paid && Number(pd.hours) > 0) out.lines.push({ date, kind: "leave", desc: pd.absence || "Leave", hours: Number(pd.hours) });
  }
  // Receipts paid back with this week (the checked ones the approved figure includes).
  if (Number(row.expenses) > 0) out.receipts = (await receiptsIn(env, tid, { week: monday, username })).filter(r => r.status === "ok")
    .map(r => ({ date: r.day, kind: r.kind || "other", note: r.note || "", amount: Number(r.amount) || 0 }));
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
  const { seq, firstTimed, lastTimed, homeDrive } = dayLegs(d);
  const homeMiles = Number((d.homeLeg || {}).legMi) || 0;
  const rule = c.rule, cap = Number(cfg.capMins) || 30, cm = eff.commute ? (eff.commuteMins || 30) : 0;
  const paidDrive = r => rule === "onsite" ? 0 : r !== firstTimed ? r.drive : rule === "capped" ? Math.min(cap, r.drive) : Math.max(0, r.drive - cm);
  const paidHome = (rule === "onsite" || (lastTimed && isPriceStop(lastTimed.s))) ? 0 : rule === "capped" ? Math.min(cap, homeDrive) : Math.max(0, homeDrive - cm);
  const sites = seq.filter(r => r.site);
  if (!sites.length) return [];
  // A PRICE job costs its price — it takes no share of the hourly pay (its time
  // and its journeys are in the price), and no own-vehicle mileage.
  const acc = new Map(sites.map(r => [r, { stop: r.s, price: isPriceStop(r.s), siteMins: r.on, driveMins: 0, wS: 0, wD: 0, miles: 0 }]));
  const siteTotal = sites.reduce((t, r) => t + (isPriceStop(r.s) ? 0 : r.on), 0);
  const siteScale = siteTotal > 0 ? Math.max(0, siteTotal - (c.lunch || 0)) / siteTotal : 1;   // lunch comes off time on site
  seq.forEach((r, i) => {
    const t = r.site ? r : (seq.slice(i + 1).find(x => x.site) || seq.slice(0, i).reverse().find(x => x.site));
    const a = acc.get(t);
    if (r.site) { if (!a.price) a.wS += r.on * siteScale; } else { a.driveMins += r.on; if (!a.price) a.wD += r.on; }
    a.driveMins += r.drive; if (!a.price) a.wD += paidDrive(r); a.miles += r.miles;
  });
  const last = acc.get(sites[sites.length - 1]);
  last.driveMins += homeDrive; if (!last.price) last.wD += paidHome; last.miles += homeMiles;
  const list = [...acc.values()], hourly = list.filter(a => !a.price);
  const W = list.reduce((t, a) => t + a.wS + a.wD, 0);
  const pay = Math.max(0, (c.pay || 0) - (c.pricePay || 0));      // the hourly part of the day's pay
  const even = a => hourly.length ? (a.price ? 0 : 1 / hourly.length) : 1 / list.length;
  // Fuel follows the miles (an own-vehicle allowance is not paid on a price job's journeys).
  const fm = a => (d.fuel === "allowance" && a.price) ? 0 : a.miles, fuelMiles = list.reduce((t, a) => t + fm(a), 0);
  return list.map(a => {
    const price = (a.price && !c.noCost && priceSet(a.stop)) ? (Number(a.stop.priceAmt) || 0) : 0;
    const o = { stop: a.stop, siteMins: a.siteMins, driveMins: a.driveMins, miles: a.miles, fuel: fuelMiles > 0 ? (c.fuel || 0) * fm(a) / fuelMiles : 0,
      wagesSite: (W > 0 ? pay * a.wS / W : pay * even(a)) + price, wagesDrive: W > 0 ? pay * a.wD / W : 0 };
    if (a.price) { o.price = true; o.priceAmt = price; }
    return o;
  });
}

// Confirmed labour for a date range, one line per person per job — for the older
// job-costing pages (costing.js), so every page shows the same labour once the
// office enters the hours. A read that fails throws (the caller says so).
export async function confirmedLabour(env, tid, from, to, jobId) {
  await ensureTables(env);
  const cfg = await getCfg(env, tid), P = await loadPeople(env, tid, cfg);
  const rows = (await tenantDB(env, tid).prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=? AND status IN ('ok','matched') ORDER BY day").bind(tid, from, to).all()).results || [];
  const out = [];
  for (const r of rows) {
    const d = shapeDay(r), e = P.effOf(d.username), c = computeDay(d, ruleOfDay(d, cfg, P, d.username), e, cfg);
    for (const a of allocateDay(d, c, e, cfg)) {
      if (jobId && String(a.stop.jobId || "") !== String(jobId)) continue;
      out.push({ day: d.day, username: d.username, name: (P.person(d.username) || {}).name || d.username, site: a.stop.name || "", code: a.stop.code || "", jobId: a.stop.jobId || "", ref: a.stop.ref || "", projectId: a.stop.projectId || "",
        siteMins: a.siteMins, driveMins: a.driveMins, wagesSite: a.wagesSite, wagesDrive: a.wagesDrive, fuel: a.fuel, miles: a.miles, rate: e.rate || null, rateType: e.rateType === "day" ? "day" : "hour", noRate: !!c.noRate, noCost: !!c.noCost });
    }
  }
  return out;
}

const isProjCode = c => /^p\d/i.test(String(c || "").trim());
const blankRow = (key, type) => ({ key, type, name: "", code: "", ref: "", jobId: "", projectId: "", cat: null, status: "", value: null,
  siteMins: 0, driveMins: 0, wagesSite: 0, wagesDrive: 0, fuel: 0, miles: 0, materials: 0, subcon: 0, poCount: 0, unpriced: 0, visits: 0,
  receipts: 0, receiptN: 0, priceN: 0, priceMissing: 0, people: new Map(), byDay: [], pos: [] });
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
      if (!pp) { pp = { name, siteMins: 0, driveMins: 0, wages: 0, fuel: 0, miles: 0, days: new Set(), siteOnly: new Set(), noRate: false, noCost: !!e.noCost }; r.people.set(pk, pp); }
      pp.siteMins += a.siteMins; pp.driveMins += a.driveMins; pp.wages += a.wagesSite + a.wagesDrive; pp.fuel += a.fuel; pp.miles += a.miles; pp.days.add(d.day);
      const bd = { day: d.day, name, siteMins: a.siteMins, driveMins: a.driveMins, wagesSite: r2(a.wagesSite), wagesDrive: r2(a.wagesDrive), fuel: r2(a.fuel), miles: a.miles };
      if (a.price) { bd.price = true; r.priceN++; if (!priceSet(a.stop)) { bd.priceMissing = true; r.priceMissing++; } }
      if (siteOnly) { bd.siteOnly = true; pp.siteOnly.add(d.day); }
      // "No pay rate" only matters for time paid by the hour — a price job's cost is its price.
      if (e.noCost) bd.noCost = true; else if (!e.rate && !a.price) { bd.noRate = true; pp.noRate = true; }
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
// ── Contractors who invoice per job (`cfg.noHours`): jobs with no PO ─────────
// Their only cost is a subcontractor PO, so a job they are booked on without one
// looks cheaper than it was. Lists every such job (not cancelled, not marked "no
// PO needed"), with who the PO would go to: the subcontractor on the Subcontractors
// page with the same EMAIL as their portal login, else the same name.
const NOPO_KEY = tid => `labour:nopo:${tid}`;
async function noPoDismissed(env, tid) {
  const r = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, NOPO_KEY(tid)).first();
  return (r && r.value && safeParse(r.value)) || {};
}
async function noPoJobs(env, tid, cfg, P) {
  const who = P.all.filter(u => P.noHours.has(lc(u.username)));
  const out = { jobs: [], dismissed: [], poLinked: !!env.PO_DB };
  if (!who.length || !env.PO_DB) return out;
  const db = tenantDB(env, tid), sla = await import("./sla.js");
  const key = t => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const subs = await sla.getSubconConfig(env, tid), finished = await sla.jobFinishedFor(env, tid), gone = await noPoDismissed(env, tid);
  let pos;
  try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, incident_no, job_id, cost_category, substr(issued_at,1,10) AS d FROM po_log WHERE (deleted IS NULL OR deleted=0)").all()).results || []; }
  catch { out.poLinked = false; return out; }                            // can't tell → warn about nothing rather than everything
  for (const u of who) {
    const list = Object.keys(subs).map(k => Object.assign({ key: k }, subs[k])).filter(x => x.active !== false);
    const sc = list.find(x => u.email && lc(x.to).trim() === lc(u.email).trim()) || list.find(x => key(x.name) === key(u.name)) || null;
    const names = [u.name, u.username, sc && sc.name].map(key).filter(x => x.length >= 2);
    const theirs = pos.filter(p => { const s = key(p.supplier); return !!s && names.some(n => s === n || (n.length >= 5 && s.includes(n)) || (s.length >= 5 && n.includes(s))); });
    const like = "%" + u.username.replace(/[\s._%]/g, "_") + "%";
    const rows = (await db.prepare("SELECT id, helpdesk_ref, site_code, status, scheduled_at, created_at, assigned_to, description, data FROM sla_jobs WHERE tenant_id=? AND (assigned_to LIKE ? OR data LIKE ?)").bind(tid, like, like).all()).results || [];
    for (const r of rows) {
      const j = safeParse(r.data) || {}; if (DEAD_JOB(r.status) || j.fallbackTemplate || j.seriesSkipped || j.college) continue;
      const engs = (Array.isArray(j.assignedEngineers) && j.assignedEngineers.length) ? j.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
      if (!engs.some(e => P.nameMap[normId(e)] === u.username)) continue;
      const id = String(r.id), failed = j.subcontract && j.subcontract.failedAt && !j.subcontract.sentAt && sc && j.subcontract.key === sc.key;
      const has = theirs.some(p => String(p.job_id || "") === id) || (sc && j.subconPO && j.subconPO.key === sc.key && j.subconPO.poNumber);
      if (has && !failed) continue;
      // A PO to them at the same place, or for the same incident, that isn't tied to THIS job — said so nobody raises a second one by mistake.
      const inc = (String(r.helpdesk_ref || "").match(/^0*(\d{5,})/) || [])[1] || "", site = key(j.siteName);
      const near = failed ? null : theirs.filter(p => (inc && (String(p.incident_no || "").includes(inc) || String(p.job_id || "").includes(inc))) || (site.length >= 6 && key(p.site) === site)).sort((a, b) => String(b.d).localeCompare(String(a.d)))[0];
      const when = String(r.scheduled_at || "").slice(0, 10);
      const item = { jobId: id, ref: r.helpdesk_ref || "", name: j.siteName || r.site_code || "", code: String(r.site_code || "").trim(), projectId: j.projectId || "", status: r.status || "", when,
        done: finished({ status: r.status }) || (!!when && when < londonDay()), desc: String(r.description || j.description || "").replace(/\s+/g, " ").trim().slice(0, 140),
        username: u.username, who: (sc && sc.name) || u.name, to: sc ? sc.key : "", email: sc ? sc.to || "" : "", others: engs.length - 1 };
      if (failed) item.failed = String(j.subcontract.poRef || j.subcontract.poNumber || "");
      if (near) item.near = { po: near.po_number, d: near.d };
      (gone[id] ? out.dismissed : out.jobs).push(item);
    }
  }
  const at = x => x.when || "9999";
  out.jobs.sort((a, b) => at(b).localeCompare(at(a))); out.dismissed.sort((a, b) => at(b).localeCompare(at(a)));
  return out;
}

async function jobCostsReport(env, tid, from, to, cfg, P, opts) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
  // The projects themselves: their names, and which share a number.
  let projs = [];
  try { projs = (await db.prepare("SELECT id, number, name, site_number, json_extract(data,'$.links.costingKey') AS ck, json_extract(data,'$.contractValue') AS cv FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; }
  catch { try { projs = (await db.prepare("SELECT id, number, name, site_number FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; }
    catch { try { projs = (await db.prepare("SELECT id, number, name FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; } catch {} } }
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
    // `project_id` (the portal project a PO was raised against) is newer than the
    // rest — read it when the column is there, carry on without it when it isn't.
    try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, description, cost_ex_vat, cost_category, job_id, job_ref, vehicle_reg, project_id, substr(issued_at,1,10) AS d" + base).bind(from, to).all()).results || []; }
    catch { try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, description, cost_ex_vat, cost_category, job_id, job_ref, vehicle_reg, substr(issued_at,1,10) AS d" + base).bind(from, to).all()).results || []; }
    catch { try { pos = (await env.PO_DB.prepare("SELECT po_number, supplier, site, cost_ex_vat, cost_category, substr(issued_at,1,10) AS d" + base).bind(from, to).all()).results || []; } catch { pos = null; } } }
  }
  // Receipts someone paid out of their own pocket FOR a job: a materials cost on that job.
  const recs = [];
  for (const r of await receiptsIn(env, tid, { dayFrom: from, dayTo: to })) {
    if (r.status !== "ok") continue;
    const j = safeParse(r.job); if (!j || !(j.jobId || j.code || j.projectId)) continue;
    recs.push({ r, j });
  }
  const ids = new Set();
  for (const r of map.values()) if (r.jobId) ids.add(String(r.jobId));
  for (const po of pos || []) if (po.job_id) ids.add(String(po.job_id));
  for (const x of recs) if (x.j.jobId) ids.add(String(x.j.jobId));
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
    // A PO raised against a project carries the project itself; older ones only its NAME.
    const named = !jm ? ((po.project_id && projById.get(String(po.project_id))) || projByName.get(lc(po.site).trim())) : null;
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
  const RKIND = { materials: "Materials", parking: "Parking", fuel: "Fuel", other: "Expense" };
  for (const { r: rc, j } of recs) {
    const { key, type } = costKeyOf(j, dupes);
    const row = rowFor(key, type, { name: j.name || "", code: j.code || "", ref: type === "job" ? (j.ref || "") : "", jobId: type === "job" ? String(j.jobId) : "", projectId: j.projectId || "" });
    const amt = Number(rc.amount) || 0, per = P.person(rc.username);
    row.materials += amt; row.receipts += amt; row.receiptN++;
    row.pos.push({ po: "Receipt", supplier: (per && per.name) || rc.username, description: (RKIND[rc.kind] || "Expense") + (rc.note ? " — " + rc.note : ""), cost: amt, d: rc.day, sub: false, receipt: true });
  }
  // Job value and what has been drawn against it (valuations) — ONE store, shared with the project hub.
  let finMap = {}; try { finMap = (await getProjFin(env, tid)) || {}; } catch {}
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
      if (pr) { r.name = pr.name || r.name; r.code = pr.number || r.code; r.projectId = String(pr.id);
        const fk = pr.ck || costNormName(pr.name), f = finMap[fk] || null;
        r.finKey = fk; r.value = (f && Number(f.value) > 0) ? Number(f.value) : (Number(pr.cv) > 0 ? Number(pr.cv) : null); r._vals = (f && f.valuations) || []; }
    } else if (r.jobId) { const f = finMap["job:" + r.jobId] || null; r.finKey = "job:" + r.jobId; r._vals = (f && f.valuations) || []; }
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
    for (const k of ["wagesSite", "wagesDrive", "fuel", "materials", "subcon", "receipts"]) r[k] = r2(r[k]);
    r.total = r2(r.wagesSite + r.wagesDrive + r.fuel + r.materials + r.subcon);
    // Value against cost against what has been drawn. Only meaningful over the
    // job's whole life — so only where the report covers all time.
    if (r.finKey) { const vals = r._vals || []; r.drawn = r2(vals.reduce((t, v) => t + (Number(v.amount) || 0), 0)); if (opts && opts.fin) r.fin = finView(r.finKey, r.value, vals, r.total); }
    delete r._vals;
    for (const k of Object.keys(totals)) totals[k] += Number(r[k]) || 0;
    out.push(r);
  }
  for (const k of ["wagesSite", "wagesDrive", "fuel", "materials", "subcon", "total"]) totals[k] = r2(totals[k]);
  out.sort((a, b) => b.total - a.total || b.siteMins - a.siteMins);
  return { from, to, rows: out, totals, pending, poLinked: pos != null };
}

/* ────────────────────────────────────────────────────────────────────────────
   Days entered AHEAD of time, and COLLEGE DAYS (29 Dec 2026).

   A "wasn't in" row can be written before the day has happened — it carries
   `pre: { kind, at, by }`:
     • kind "week"    — the office marked someone as not in "for the rest of the
                        week" (POST /day mode none + throughWeek);
     • kind "college" — a college day, set up per person in People (below).
   Such a row is a PROMISE, not a fact, so it always gives way to what actually
   happened: time on the job app, a SiteLog scan or a job booked for that day
   brings the person's card back (flagged — see assembleDay / warnFor "pre") and
   the day counts as still to do (rangeTally); a holiday booked since wins too.
   The moment a person saves that day, the row is theirs and the mark is gone.

   COLLEGE DAYS — `cfg.college[username] = { on, hours, start, finish, place,
   address, postcode, course, dates:[{d,note}] }` (a director, People). For each
   date `syncCollege` (a) pre-enters the day as "College / training" with the
   paid hours, in weeks the office enters and nobody has approved; and (b) puts a
   place-holder job on the scheduler (sla.js upsertCollegeJob — hidden from the
   person until 17:00 the Sunday before, always shown to the office, closes
   itself). What has been set up is remembered in app_config `labour:college:<tid>`
   = { <lc username>: { username, sig, made:[dates], todo:[dates] } } — kept apart
   from the settings so the cron never writes over a setting someone is changing.
   A date in `made` is never set up twice: a job the office deleted, or a day the
   office undid, stays that way. Changing the settings re-queues every date; the
   cron (sweepLabourCollege, every tick) works through a few at a time.
──────────────────────────────────────────────────────────────────────────── */
const preOf = d => (d && d.status === "none" && d.pre && d.pre.kind) ? d.pre : null;
const realDay = d => { if (!DATE_RE.test(d || "")) return false; const t = new Date(d + "T12:00:00Z"); return !isNaN(t) && t.toISOString().slice(0, 10) === d; };
// "05/01/2027 — In-centre review" / "2027-01-05" … one per line → { dates, bad }.
function parseCollegeDates(text) {
  const dates = [], bad = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const m = line.match(/^(\d{4}-\d{2}-\d{2}|\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4})\s*[-–—:,;]?\s*(.*)$/);
    let d = "";
    if (m) {
      if (/^\d{4}-/.test(m[1])) d = m[1];
      else { const [a, b, c] = m[1].split(/[\/.\-]/); const y = c.length === 2 ? "20" + c : c; d = `${y}-${b.padStart(2, "0")}-${a.padStart(2, "0")}`; }
    }
    if (!m || !realDay(d)) { bad.push(line.slice(0, 40)); continue; }
    dates.push({ d, note: (m[2] || "").trim() });
  }
  return { dates, bad };
}
function cleanCollege(c) {
  if (!c || typeof c !== "object") return null;
  const src = Array.isArray(c.dates) ? c.dates : (typeof c.datesText === "string" ? parseCollegeDates(c.datesText).dates : []);
  const seen = new Set(), dates = [];
  for (const x of src.slice(0, 250)) {
    const d = typeof x === "string" ? x : (x && x.d);
    if (!realDay(d) || seen.has(d)) continue;
    seen.add(d);
    const note = String((x && x.note) || "").replace(/\s+/g, " ").trim().slice(0, 80);
    dates.push(note ? { d, note } : { d });
  }
  dates.sort((a, b) => a.d.localeCompare(b.d));
  const hours = Number(c.hours);
  return { on: c.on !== false, hours: Number.isFinite(hours) ? Math.min(24, Math.max(0, Math.round(hours * 4) / 4)) : 8,
    start: hmOr(c.start) || "09:00", finish: hmOr(c.finish), place: str(c.place, 80).trim(), address: str(c.address, 160).trim(),
    postcode: pcOr(c.postcode), course: str(c.course, 100).trim(), dates };
}
const COLLEGE_KEY = tid => `labour:college:${tid}`;
const collegeSig = c => (c && c.on && c.dates.length) ? JSON.stringify([c.hours, c.start, c.finish, c.place, c.address, c.postcode, c.course, c.dates.map(x => [x.d, x.note || ""])]) : "off";
async function getCollegeState(env, tid) {
  try { const r = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, COLLEGE_KEY(tid)).first(); const o = r && r.value ? safeParse(r.value) : null; return (o && typeof o === "object") ? o : {}; }
  catch { return {}; }
}
async function saveCollegeState(env, tid, st) {
  await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, COLLEGE_KEY(tid), JSON.stringify(st)).run();
}
// A person's college set-up as the People tab shows it (no money in it).
function collegeOut(c, s, today) {
  if (!c) return null;
  const made = new Set((s && s.made) || []), todo = (s && s.todo) || [];
  const ahead = c.dates.filter(x => x.d >= today);
  return Object.assign({}, c, { total: c.dates.length, ahead: ahead.length, next: ahead.length ? ahead[0].d : "",
    setUp: c.dates.filter(x => made.has(x.d)).length, waiting: (s && s.sig === collegeSig(c)) ? todo.length : (c.on ? c.dates.length : 0) });
}
// One "wasn't in" row entered ahead of the day (the caller has checked nobody has entered that day).
async function writePreRow(env, tid, cfg, P, username, day, absence, hours, pre, by) {
  const now = new Date().toISOString(), per = P.person(username);
  const payload = { stops: [], leftHome: "", gotHome: "", homeSrc: "", homeLeg: { legMi: 0, legMin: 0 },
    fuel: fuelDefaultFor(cfg, username, P.effOf(username), per && per.extra), noLunch: false, matchTo: null, signal: null,
    name: (per && per.name) || username, role: (per && per.role) || "Field", pre: Object.assign({ at: now, by }, pre) };
  if (absence) { payload.absence = absence; if (absence.paid && hours != null) payload.leaveHours = hours; }
  await tenantDB(env, tid).prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at,updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
    .bind(dayId(day, username), tid, day, username, "none", defRule(cfg, P, username), storeJson(payload), by, now, now, by).run();
}
// The Daily Labour side of one college day. Never over a day somebody has entered.
async function collegeRow(env, tid, cfg, P, username, d, c, w, x) {
  if (!cfg.officeEntryFrom || mondayOf(d) < cfg.officeEntryFrom) return "old";          // a week the engineers still enter themselves
  if (x.locked.has(mondayOf(d))) return "locked";                                         // approved — a director's to change
  const row = await tenantDB(env, tid).prepare("SELECT status, data FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, dayId(d, username)).first();
  const own = !!(row && row.status === "none" && ((safeParse(row.data) || {}).pre || {}).kind === "college");
  if (row && !own) return "kept";
  if (!row && (x.isMade || isWeekend(d) || x.bank[d] || x.leave[d])) return "skip";       // undone by the office · not a working day · booked off
  const t = cfg.absenceTypes.find(a => a.id === "training") || cfg.absenceTypes.find(a => /college|training/i.test(a.label)) || { id: "training", label: "College / training", paid: true };
  const note = [c.place ? "College — " + c.place : "College day", w.note].filter(Boolean).join(" · ").slice(0, 200);
  await writePreRow(env, tid, cfg, P, username, d, { type: t.id, label: t.label, paid: !!t.paid, note }, t.paid ? c.hours : null, { kind: "college" }, "college days");
  return own ? "updated" : "made";
}
// Work through the college days that are waiting to be set up / changed / taken off.
async function syncCollege(env, tid, cfg, P, opts = {}) {
  const db = tenantDB(env, tid);
  const st = opts.state || await getCollegeState(env, tid);
  const cfgKeys = Object.keys(cfg.college || {});
  const keys = new Set([...cfgKeys.map(lc), ...Object.keys(st)]);
  const today = londonDay(nowOf(env));
  let budget = opts.max == null ? 8 : opts.max, did = 0, dirty = false, sla = null;
  for (const k of keys) {
    const ck = cfgKeys.find(u => lc(u) === k);
    const c = ck ? cfg.college[ck] : null, sig = collegeSig(c);
    let s = st[k];
    if (!s) { if (sig === "off") continue; s = st[k] = { username: ck, sig: "", made: [], todo: [] }; }
    s.made = Array.isArray(s.made) ? s.made : []; s.todo = Array.isArray(s.todo) ? s.todo : [];
    if (s.sig !== sig) { s.todo = [...new Set([...(sig === "off" ? [] : c.dates.map(x => x.d)), ...s.made])].sort(); s.sig = sig; s.fail = {}; dirty = true; }
    if (!s.todo.length) { if (sig === "off" && !s.made.length) { delete st[k]; dirty = true; } continue; }
    if (budget <= 0) continue;
    const per = P.person(s.username || ck || k);
    const live = !!(per && per.active !== false && !per.extra);
    const username = (per && per.username) || s.username || ck;
    const want = new Map((sig !== "off" && live) ? c.dates.map(x => [x.d, x]) : []);
    const batch = s.todo.slice(0, budget), lo = batch[0], hi = batch[batch.length - 1];
    // One read each, across the batch: weeks already approved, bank holidays, their booked leave.
    const locked = new Set(); let bank = {}, leave = {};
    try { for (const r of ((await db.prepare("SELECT id, status FROM labour_week WHERE tenant_id=? AND id>=? AND id<=?").bind(tid, mondayOf(lo), mondayOf(hi)).all()).results || [])) if (r.status && r.status !== "open") locked.add(r.id); } catch {}
    try { bank = (await bankHolidaysInRange(env, tid, lo, hi)) || {}; } catch {}
    try { const all = await approvedLeaveInRange(env, tid, lo, hi); for (const un of Object.keys(all || {})) if (lc(un) === lc(username)) leave = all[un] || {}; } catch {}
    for (const d of batch) {
      const w = want.get(d), isMade = s.made.includes(d);
      budget--;
      try {
        if (!sla && d >= today) sla = await import("./sla.js");
        if (w) {
          if (d >= today) await sla.upsertCollegeJob(env, tid, { username, day: d, start: c.start, finish: c.finish, place: c.place, address: c.address, postcode: c.postcode, note: w.note, course: c.course }, { onlyIfExists: isMade });
          await collegeRow(env, tid, cfg, P, username, d, c, w, { isMade, locked, bank, leave });
          if (!isMade) s.made.push(d);
        } else {
          if (d >= today) await sla.removeCollegeJob(env, tid, username, d);
          if (!locked.has(mondayOf(d))) await db.prepare("DELETE FROM labour_days WHERE tenant_id=? AND id=? AND status='none' AND json_extract(data,'$.pre.kind')='college'").bind(tid, dayId(d, username)).run();
          s.made = s.made.filter(v => v !== d);
        }
        s.todo = s.todo.filter(v => v !== d); did++;
      } catch (e) {
        // Try it again on a later run (at the back of the queue); give up on a date after five goes.
        s.fail = s.fail || {}; s.fail[d] = (s.fail[d] || 0) + 1;
        s.todo = s.todo.filter(v => v !== d); if (s.fail[d] < 5) s.todo.push(d);
      }
      dirty = true;
    }
    s.made.sort();
  }
  if (dirty) await saveCollegeState(env, tid, st);
  return { did, waiting: Object.values(st).reduce((t, s) => t + ((s && s.todo) || []).length, 0), state: st };
}
// Cron (every tick): anything waiting to be set up? Two small reads when there isn't.
export async function sweepLabourCollege(env, tid = 1) {
  await ensureTables(env);
  const cfg = await getCfg(env, tid), st = await getCollegeState(env, tid);
  const cfgKeys = Object.keys(cfg.college || {});
  const waiting = cfgKeys.some(u => { const s = st[lc(u)]; return collegeSig(cfg.college[u]) !== ((s && s.sig) || "off") || ((s && s.todo) || []).length; })
    || Object.keys(st).some(k => ((st[k] && st[k].todo) || []).length || !cfgKeys.some(u => lc(u) === k));
  if (!waiting) return { idle: true };
  const P = await loadPeople(env, tid, cfg);
  const r = await syncCollege(env, tid, cfg, P, { state: st, max: 8 });
  return { did: r.did, waiting: r.waiting };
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
  try { srows = (await db.prepare("SELECT day, username, status, data FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, first, last).all()).results || []; } catch (e) { soft(env, e); }
  try { segRows = (await db.prepare("SELECT username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<? AND COALESCE(job_id,'') NOT LIKE 'college:%'").bind(tid, startIso, endIso).all()).results || []; } catch {}
  try { jobRows = (await db.prepare("SELECT assigned_to, status, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
  try { leave = await approvedLeaveInRange(env, tid, first, last); } catch (e) { soft(env, e); }
  try { bank = (await bankHolidaysInRange(env, tid, first, last)) || {}; } catch (e) { soft(env, e); }
  if (env.SITELOG_DB) { try { slRows = (await env.SITELOG_DB.prepare("SELECT v.check_in_at, v.person_id, (v.check_out_at IS NULL OR v.auto_checkout=1) AS nosign, p.portal_username, p.first_name, p.last_name FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.is_transfer_pending,0)=0").bind(naive(startIso), naive(endIso)).all()).results || []; } catch {} }
  const today = londonDay((env && env.__labourNow) ? new Date(env.__labourNow) : new Date()), everyday = everydaySet(cfg, P);
  const map = {};
  // pre  = a "wasn't in" row entered AHEAD of the day (week snooze / college day);
  // work = something was recorded or booked for them that day. Both → the day is
  // still to do: what happened beats what was expected to happen.
  const cell = d => (map[d] || (map[d] = { expected: new Set(), confirmed: new Set(), off: new Set(), none: new Set(), bare: new Set(), touched: new Set(), held: new Set(), must: new Set(), pre: new Set(), work: new Set() }));
  for (const r of srows) {
    const d = r.day; if (!d) continue;
    const k = lc(r.username); const g = cell(d);
    if (r.status === "off") { g.off.add(k); continue; }
    g.expected.add(k);
    if (PAID(r.status)) g.confirmed.add(k);
    else if (r.status === "none") { const dd = safeParse(r.data); if (absenceOf(dd)) g.none.add(k); else g.bare.add(k); if (dd && dd.pre && dd.pre.kind) g.pre.add(k); }
    else if (stillNoSignOut(r.data)) g.held.add(k);      // a saved draft whose SiteLog sign-out is still missing
    else g.touched.add(k);
  }
  for (const r of segRows) { const d = londonDateOf(r.started_at); if (!d || d < first || d > last) continue; const k = lc(r.username); if (k && !notCosted(P, everyday, k)) { cell(d).expected.add(k); cell(d).work.add(k); } }
  for (const r of jobRows) {
    const d = londonDateOf(r.scheduled_at); if (!d || d < first || d > last || DEAD_JOB(r.status)) continue;
    let data = {}; try { data = JSON.parse(r.data || "{}") || {}; } catch {}
    if (data.fallbackTemplate || data.seriesSkipped || data.college) continue;
    const engs = (Array.isArray(data.assignedEngineers) && data.assignedEngineers.length) ? data.assignedEngineers : (r.assigned_to ? [r.assigned_to] : []);
    for (const e of engs) { const u = P.nameMap[normId(e)]; if (u && !notCosted(P, everyday, lc(u))) { cell(d).expected.add(lc(u)); cell(d).work.add(lc(u)); } }
  }
  for (const r of slRows) { const d = londonDateOf(r.check_in_at); const u = sitelogWho(P, r); if (d && u && d >= first && d <= last && !notCosted(P, everyday, lc(u))) { cell(d).expected.add(lc(u)); cell(d).work.add(lc(u)); if (Number(r.nosign)) cell(d).held.add(lc(u)); } }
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
    const stale = k => g.pre.has(k) && g.work.has(k);     // entered ahead as "not in", yet something was recorded
    const resolved = k => g.confirmed.has(k) || g.off.has(k) || (!stale(k) && (g.none.has(k) || (g.bare.has(k) && !g.must.has(k))));
    const who = [];
    let outstanding = 0, held = 0;
    for (const k of g.expected) {
      if (resolved(k)) continue;
      const isHeld = g.held.has(k) && !g.touched.has(k);
      if (isHeld) held++; else outstanding++;
      who.push({ username: (P.byLc.get(k) || {}).username || k, name: nameOf(k), must: g.must.has(k),
        why: stale(k) ? "marked as not in ahead of time, but time was recorded" : g.bare.has(k) ? "marked as not in — needs a reason" : isHeld ? "no SiteLog sign-out" : g.touched.has(k) ? "started, not confirmed" : "not entered" });
    }
    let expected = [...g.expected].filter(k => (stale(k) || (!g.none.has(k) && !g.bare.has(k))) && !g.off.has(k)).length;
    if (cfg.startDate && d < cfg.startDate) { outstanding = 0; held = 0; expected = g.confirmed.size; who.length = 0; }   // before Daily Labour's start date: nothing is chased
    days[d] = { expected, confirmed: g.confirmed.size, off: g.off.size, none: g.none.size + g.bare.size - [...g.pre].filter(stale).length, held, outstanding };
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
  // …and anybody else with work recorded, booked or started that day: left out, they'd go unpaid.
  for (const d of days) for (const w of (t.detail[d] || [])) missing.push({ day: d, username: w.username, name: w.name, why: w.why });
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
      // "Ready" means it really can be approved: time off with no hours, or an office
      // finish nobody confirmed, still counts as something to finish.
      if (due.length && due[0].ready) {
        try {
          const wd = weekDays(due[0].week), sh = await buildSheet(env, tid, wd[0], wd[6], cfg, P);
          sh.office = await officeRows(env, tid, due[0].week);
          const n = sh.sheet.reduce((t, p) => t + (p.leaveMissing || 0) + (p.pending || 0), 0) + sh.office.filter(o => o.open || o.awaiting).length;
          if (n || payStops(sh).length) { due[0].pending = n || 1; due[0].ready = false; }
        } catch {}
      }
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
// APPROVING PAY MUST NOT GUESS. Most reads here fail soft (a page still opens if one
// table can't be read), but a sheet frozen while a read was failing would quietly
// miss somebody's holiday, rate or office hours. Approval runs on `strictEnv(env)`,
// where any such failure stops the approval instead.
const lockKey = (week, row) => `${week}|${Math.round((row && row.paidMins) || 0)}|${Number((row && row.leaveHours) || 0)}|${Math.round((Number((row && row.total)) || 0) * 100)}` + ((row && row.expenses) ? "|" + Math.round(row.expenses * 100) : "");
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
const invoiceTotal = p => r2((Number(p && (p.total != null ? p.total : p.pay)) || 0) + (Number(p && p.fuel) || 0) + (Number(p && p.expenses) || 0));

// Every price-work stop on the stored days of a range (a director's table of
// prices to add). `money` → the figures themselves.
async function priceList(env, tid, from, to, P, money, cfg) {
  const db = tenantDB(env, tid), out = [];
  // Looks a week further back too, only to spot price work at the SAME job or
  // site on an earlier day (work that ran over two days may be one price, not
  // two) — `again`. The same JOB is shared by itself (`shared`: this visit is £0,
  // the price sits on that day); a different job at the same site is only flagged.
  const back = addDays(from, -7), seen = new Map(), carry = new Set();
  const rows = ((await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=? ORDER BY day").bind(tid, back, to).all()).results || [])
    .filter(r => r.status !== "none" && r.status !== "off").map(shapeDay);
  for (const d of rows) for (const st of (d.stops || [])) if (isPriceStop(st) && st.jobId && priceSet(st) && Number(st.priceAmt) > 0) carry.add(lc(d.username) + "|" + st.jobId + "|" + d.day);
  for (const d of rows) {
    const per = P.person(d.username), who = lc(d.username);
    (d.stops || []).forEach((st, i) => {
      if (!isPriceStop(st)) return;
      const kJob = st.jobId ? who + "|j:" + st.jobId : "", kSite = who + "|" + (st.code ? "c:" + lc(st.code) : "n:" + lc(st.name || ""));
      const first = (kJob && seen.get(kJob)) || seen.get(kSite);
      if (kJob && !seen.has(kJob)) seen.set(kJob, d.day);
      if (!seen.has(kSite)) seen.set(kSite, d.day);
      if (d.day < from) return;
      const o = { day: d.day, username: d.username, name: (per && per.name) || d.username, i, site: st.name || st.code || "Site", ref: st.ref || "", jobId: st.jobId || "",
        confirmed: PAID(d.status), set: priceSet(st) };
      if (st.priceWith) {                                    // one price for the job — it sits on that day, not this one
        o.shared = st.priceWith;
        if (st.priceWith >= back && st.priceWith <= to && st.priceWith !== d.day && !carry.has(who + "|" + st.jobId + "|" + st.priceWith)) o.orphan = true;   // …but that day's price has gone
      } else if (first && first !== d.day && !(priceSet(st) && Number(st.priceAmt) === 0)) o.again = first;   // price work there on an earlier day too — one price or two?
      if (money) {
        o.amount = priceSet(st) ? Number(st.priceAmt) : null;
        const up = usualPrice(cfg, d.username); if (up && o.amount === up) o.usual = true;   // their usual price, not one typed for this job
      }
      out.push(o);
    });
  }
  return out;
}
const priceTag = id => ("lprice:" + id).slice(0, 60);

// Find a postcode: a full one is checked; part of one is completed; anything
// else is looked up as a place or address (our own sites first).
const PC_IN = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;
async function placeSearch(env, tid, term, cfg) {
  const db = tenantDB(env, tid), out = [], seen = new Set();
  const add = (postcode, label, kind) => { const pc = pcOr(postcode); if (!pc || seen.has(pc + "|" + lc(label))) return; seen.add(pc + "|" + lc(label)); out.push({ postcode: pc, label: String(label || "").slice(0, 140), kind }); };
  const t = String(term || "").trim();
  if (t.length < 2) return out;
  if (PC_RE.test(normPc(t))) {
    const g = await geocodePcs(env, [t]); const hit = g.get(normPc(t));
    if (hit) add(t, hit.label || "Postcode found", "postcode");
    return out;
  }
  // our own sites that already have a postcode
  try {
    const like = "%" + t.replace(/[\\%_]/g, m => "\\" + m) + "%";
    const rows = (await db.prepare("SELECT site_number, site_name, postcode FROM sites WHERE tenant_id=? AND COALESCE(active,1)<>0 AND postcode IS NOT NULL AND postcode<>'' AND (site_name LIKE ? ESCAPE '\\' OR site_number LIKE ? ESCAPE '\\') LIMIT 6").bind(tid, like, like).all()).results || [];
    for (const r of rows) add(r.postcode, `${r.site_number ? r.site_number + " — " : ""}${r.site_name || ""}`, "site");
  } catch {}
  if (env.__labourPlace) { try { for (const x of (await env.__labourPlace(t)) || []) add(x.postcode, x.label, x.kind || "address"); } catch {} return out.slice(0, 10); }
  // part of a postcode → the postcodes that start with it
  if (/^[A-Za-z]{1,2}\d/.test(t) && t.length <= 8) {
    try { const j = await (await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(t.replace(/\s+/g, "")) + "/autocomplete?limit=6")).json(); for (const pc of (j && j.result) || []) add(pc, "Postcode", "postcode"); } catch {}
  }
  // a place name or address → what the map service makes of it
  const key = env.GOOGLE_MAPS_KEY || "";
  if (key && out.length < 6) {
    let got = false;
    try {
      const j = await (await fetch("https://maps.googleapis.com/maps/api/geocode/json?region=uk&components=country:GB&address=" + encodeURIComponent(t) + "&key=" + encodeURIComponent(key))).json();
      for (const r of ((j && j.results) || []).slice(0, 4)) {
        const comp = (r.address_components || []).find(c => (c.types || []).includes("postal_code"));
        const m = PC_IN.exec((comp && comp.long_name) || r.formatted_address || "");
        if (m) { add(m[1] + m[2], r.formatted_address || t, "address"); got = true; }
      }
    } catch {}
    if (!got) {
      // The journey lookup names the address it found — the same service the miles use.
      try {
        const j = await (await fetch("https://maps.googleapis.com/maps/api/distancematrix/json?units=imperial&origins=" + encodeURIComponent(cfg.basePostcode) + "&destinations=" + encodeURIComponent(t + ", UK") + "&key=" + encodeURIComponent(key))).json();
        const a = j && j.destination_addresses && j.destination_addresses[0], m = PC_IN.exec(a || "");
        if (m) add(m[1] + m[2], a, "address");
      } catch {}
    }
  }
  return out.slice(0, 10);
}
// A project's key in the value/valuations store, and its stored contract value.
async function projFinKey(env, tid, projectId) {
  const db = tenantDB(env, tid);
  let pr = null;
  try { pr = await db.prepare("SELECT id, name, number, json_extract(data,'$.links.costingKey') AS ck, json_extract(data,'$.contractValue') AS cv FROM projects WHERE tenant_id=? AND id=?").bind(tid, projectId).first(); }
  catch { try { pr = await db.prepare("SELECT id, name, number FROM projects WHERE tenant_id=? AND id=?").bind(tid, projectId).first(); } catch {} }
  if (!pr) return null;
  return { key: pr.ck || costNormName(pr.name), name: pr.name || "", number: pr.number || "", cv: Number(pr.cv) > 0 ? Number(pr.cv) : null };
}
// Value against cost against what has been drawn — the figures Job costs shows.
function finView(key, value, valuations, cost) {
  const list = (Array.isArray(valuations) ? valuations : []).map(v => ({ id: v.id || "", amount: r2(v.amount), date: v.date || "", note: v.note || "", final: !!v.final }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const drawn = r2(list.reduce((t, v) => t + v.amount, 0)), val = Number(value) > 0 ? r2(value) : null;
  const o = { key, value: val, valuations: list, drawn, cost: r2(cost) };
  o.drawnVsCost = r2(drawn - o.cost);                       // + = drawn more than it has cost so far
  if (val != null) { o.profit = r2(val - o.cost); o.marginPct = Math.round((val - o.cost) / val * 1000) / 10; o.leftToDraw = r2(val - drawn); o.overdrawn = drawn > val + 0.005; o.overCost = o.cost > val + 0.005; }
  return o;
}

export async function handle(request, env, ctx, url, sess) {
  // ── a receipt's picture (opened from a signed link — an <img> can't log in) ──
  if (url.pathname === "/labour/receipt-file" && request.method.toUpperCase() === "GET") {
    const key = url.searchParams.get("key") || "";
    if (!key.startsWith("labourreceipts/")) return error("Bad key", 400, env, request);
    // Signed links only. With nothing to sign with, no link is ever handed out — and nothing opens here.
    if (!fileSigningEnabled(env) || !(await verifyFileSig(env, key, url.searchParams))) return error("Link expired or invalid", 403, env, request);
    const obj = env.JOB_FILES ? await env.JOB_FILES.get(key) : null;
    if (!obj) return new Response("Not found", { status: 404, headers: corsHeaders(env, request) });
    return new Response(obj.body, { status: 200, headers: { ...corsHeaders(env, request),
      "Content-Type": (obj.httpMetadata && obj.httpMetadata.contentType) || "application/octet-stream",
      "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" } });
  }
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
  // The lead's day is no longer signed off → nor is the day of anyone matched to it
  // (they were being paid the lead's old times). They go back to a draft, still tied
  // to the lead, and are signed off again when the lead is.
  const holdMates = async (dayStr, lead) => {
    await db.prepare("UPDATE labour_days SET status='open', confirmed_by=NULL, confirmed_at=NULL, updated_at=?, updated_by=? WHERE tenant_id=? AND day=? AND status='matched' AND lower(json_extract(data,'$.matchTo'))=?")
      .bind(new Date().toISOString(), me, tid, dayStr, lc(lead)).run();
  };

  // ── the person's OWN hours (anyone signed in — their own days only) ──
  // What the office entered for them, read-only. The office and a timesheet
  // admin may look at someone else's with ?user=.
  if (sub === "/my" && method === "GET") {
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const want = str(q.get("user") || "", 80);
    const who = (want && lc(want) !== lc(me) && (canCapture || perms.TimesheetAdmin === "Yes")) ? want : me;
    const monday = mondayOf(DATE_RE.test(q.get("week") || "") ? q.get("week") : londonDay());
    const out = await myWeek(env, tid, who, monday, cfg, P, url.origin);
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

  // ── a receipt: something paid for out of their own pocket ──
  // Anyone can send their OWN (it waits for the office to check it); the office
  // can add one for anybody. A photo or document of the receipt is required.
  if (sub === "/receipt" && method === "POST") {
    let form = null; try { form = await request.formData(); } catch {}
    if (!form) return error("Send the receipt as a form with its picture", 400, env, request);
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const want = str(form.get("username") || "", 80);
    const forOther = !!want && lc(want) !== lc(me);
    if (forOther && !canCapture) return error("You can only add your own receipts", 403, env, request);
    const per = P.person(forOther ? want : me);
    if (!per) return error("Unknown person", 400, env, request);
    const dayStr = String(form.get("date") || ""), today = londonDay(nowOf(env));
    if (!DATE_RE.test(dayStr)) return error("Pick the date on the receipt", 400, env, request);
    if (dayStr > today) return error("That date hasn't happened yet", 400, env, request);
    if (dayStr < addDays(today, -92)) return error("That receipt is more than three months old — speak to the office.", 400, env, request);
    const amount = r2(parseFloat(form.get("amount")));
    if (!(amount > 0) || amount > 10000) return error("Enter the amount on the receipt", 400, env, request);
    const kind = RECEIPT_KINDS.includes(String(form.get("kind") || "")) ? String(form.get("kind")) : "other";
    const note = str(form.get("note") || "", 200).trim();
    if (kind === "other" && note.length < 2) return error("Say what it was for", 400, env, request);
    const file = form.get("file");
    if (!file || typeof file === "string" || !(file.size > 0)) return error("Add a photo or document of the receipt — it can't be paid back without one.", 400, env, request);
    if (file.size > RECEIPT_MAX) return error("That file is too big (15 MB at most)", 400, env, request);
    const fname = str(file.name || "receipt", 120).replace(/[^\w.\- ]+/g, "_") || "receipt";
    const ftype = String(file.type || "").toLowerCase() || (/\.pdf$/i.test(fname) ? "application/pdf" : /\.png$/i.test(fname) ? "image/png" : /\.(jpe?g)$/i.test(fname) ? "image/jpeg" : "");
    if (!RECEIPT_TYPES.test(ftype)) return error("The receipt needs to be a photo or a PDF", 400, env, request);
    if (!env.JOB_FILES) return error("File storage isn't available", 503, env, request);
    // What it was for (optional): a job or project, picked like a stop — so it costs to that job.
    let job = null;
    { const j = safeParse(String(form.get("job") || "")); if (j && typeof j === "object" && (j.jobId || j.code || j.projectId)) {
        const st = cleanStop({ kind: "site", name: j.name, code: j.code, jobId: j.jobId, ref: j.ref, projectId: j.projectId });
        try { await makeLinker(env, tid).link([[st]]); } catch {}
        job = { name: st.name || "", code: st.code || "", jobId: st.jobId || "", ref: st.ref || "", projectId: st.projectId || "", siteType: st.siteType || "", cat: st.cat || null };
    } }
    const id = "rc-" + crypto.randomUUID().slice(0, 12), now = new Date().toISOString();
    const key = `labourreceipts/${tid}/${encodeURIComponent(per.username)}/${dayStr}/${id}-${fname}`;
    await env.JOB_FILES.put(key, file.stream ? file.stream() : file, { httpMetadata: { contentType: ftype }, customMetadata: { by: me, at: now } });
    // The office adding one for someone has checked it; your own waits to be checked (a director's own is their call).
    const status = (forOther || isDirector) ? "ok" : "pending";
    const week = await receiptWeek(env, tid, dayStr, today, cfg);
    await db.prepare("INSERT INTO labour_receipts (id,tenant_id,username,day,week,amount,kind,note,job,file_key,file_name,file_type,status,reason,added_by,added_at,checked_by,checked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)")
      .bind(id, tid, per.username, dayStr, week, amount, kind, note, job ? JSON.stringify(job) : null, key, fname, ftype, status, me, now, status === "ok" ? me : null, status === "ok" ? now : null).run();
    if (status === "pending") {
      const tell = (async () => { const names = await captureUsers(env, tid, P, me);
        await pushTo(env, tid, names, { title: "🧾 Receipt to check", body: `${per.name} — £${amount.toFixed(2)} ${kind === "other" ? note : kind} (${niceDay(dayStr)})`, url: "/labour-log.html#week=" + week, tag: receiptTag(id), actionable: true }); })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell;
    }
    const row = await db.prepare("SELECT * FROM labour_receipts WHERE tenant_id=? AND id=?").bind(tid, id).first();
    return reply({ ok: true, receipt: await receiptOut(env, url.origin, row, P), paidWith: week }, 200, `Added a receipt for ${per.name} — ${niceDay(dayStr)}`);
  }
  // Take a receipt back: your own while it's still waiting; the office, any in an open week.
  if (sub === "/receipt/delete" && method === "POST") {
    const b = await readBody(); const id = str(b.id, 60);
    const r = await db.prepare("SELECT * FROM labour_receipts WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (!r) return error("That receipt has already gone", 404, env, request);
    const mine = lc(r.added_by) === lc(me) && lc(r.username) === lc(me) && r.status === "pending";
    if (!mine && !canCapture) return error("That receipt has been checked — speak to the office.", 403, env, request);
    if (!mine && r.status === "ok" && !isDirector && (await weekStatus(env, tid, r.week)) !== "open") return error("That week has been approved — ask a director.", 409, env, request);
    await db.prepare("DELETE FROM labour_receipts WHERE tenant_id=? AND id=?").bind(tid, id).run();
    try { if (r.file_key && env.JOB_FILES && env.JOB_FILES.delete) await env.JOB_FILES.delete(r.file_key); } catch {}
    const done = resolveTag(env, tid, receiptTag(id), { body: "Receipt removed — nothing to do." });
    if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done;
    return reply({ ok: true }, 200, "Removed a receipt");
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
      if ("leaveDayHours" in b) next.leaveDayHours = (b.leaveDayHours == null || b.leaveDayHours === "") ? null : (numIn(b.leaveDayHours, 0, 24) || null);
      if ("startDate" in b) next.startDate = DATE_RE.test(String(b.startDate || "")) ? b.startDate : "";
      // The first week the office enters engineers' hours (always a Monday): from
      // then their own timesheet is view-only and their hours are what is entered here.
      if ("officeEntryFrom" in b) next.officeEntryFrom = DATE_RE.test(String(b.officeEntryFrom || "")) ? mondayOf(b.officeEntryFrom) : "";
      // Miles: where they are worked out from, and whether they are worked out at all.
      if ("autoMiles" in b) next.autoMiles = b.autoMiles !== false;
      if ("basePostcode" in b) {
        const pc = pcOr(b.basePostcode);
        if (!pc) return error("Enter a full postcode for the office, like PO15 5RQ", 400, env, request);
        if (!env.__labourNoMiles && !(await geocodePcs(env, [pc])).has(normPc(pc))) return error(`The postcode ${pc} wasn't found — check it.`, 400, env, request);
        next.basePostcode = pc;
      }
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
    const cst = Object.keys(cfg.college || {}).length ? await getCollegeState(env, tid) : null;
    const today = londonDay(nowOf(env));
    return reply({ ok: true, people: P.all.map(u => personOut(u, cfg, P, canMoney, ev, cst, today)), canMoney });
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
    if (has("noHours")) {
      if (!isDirector) return error("Only a director can change that", 403, env, request);
      if (b.noHours === true) { cfg.noHours[username] = true; cfg.pins = (cfg.pins || []).filter(x => lc(x) !== lc(username)); } else delete cfg.noHours[username];
      cfgDirty = true;
      note = note || (b.noHours === true ? `Marked ${per.name} as invoicing per job (no hours) in Daily Labour` : `Took the "invoices per job" mark off ${per.name} in Daily Labour`);
    }
    if (has("noCost")) {
      if (!isDirector && !per.extra) return error("Only a director can change that for someone on the portal", 403, env, request);
      if (b.noCost === true) cfg.noCost[username] = true; else delete cfg.noCost[username];
      cfgDirty = true;
      note = note || (b.noCost === true ? `Marked ${per.name} as not paid by us (on a subcontractor's PO) in Daily Labour` : `Took the "not paid by us" mark off ${per.name} in Daily Labour`);
    }
    // College days: the dates, the paid hours and where — a director's. Saving
    // them pre-enters each day as "College / training" and puts the day on the
    // scheduler (the first few now, the rest within a few minutes — syncCollege).
    let collegeTouched = false;
    if (has("college")) {
      if (!isDirector) return error("Only a director can set up college days", 403, env, request);
      if (per.extra) return error("College days are for people with a portal login (the day goes on their job list)", 400, env, request);
      const inC = (b.college && typeof b.college === "object") ? b.college : null;
      const old = Object.keys(cfg.college).find(x => lc(x) === lc(username));
      if (!inC) { if (old) delete cfg.college[old]; note = note || `Took ${per.name}'s college days off in Daily Labour`; }
      else {
        if (typeof inC.datesText === "string") { const bad = parseCollegeDates(inC.datesText).bad; if (bad.length) return error(`Couldn't read ${bad.length > 1 ? "these dates" : "this date"}: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? "…" : ""}. Put one date on each line, like 05/01/2027.`, 400, env, request); }
        if (String(inC.postcode || "").trim() && !pcOr(inC.postcode)) return error("Enter the college's full postcode (or leave it blank)", 400, env, request);
        for (const k of ["start", "finish"]) if (String(inC[k] || "").trim() && !hmOr(inC[k])) return error("Enter the college times like 08:00", 400, env, request);
        const c = cleanCollege(inC);
        if (c.finish && toMin(c.finish) <= toMin(c.start)) return error("The college finish time is before its start", 400, env, request);
        if (old && old !== username) delete cfg.college[old];
        cfg.college[username] = c;
        note = note || `Set ${per.name}'s college days in Daily Labour (${c.on ? c.dates.length + " date" + (c.dates.length === 1 ? "" : "s") + ", " + c.hours + "h paid" : "switched off"})`;
      }
      cfgDirty = true; collegeTouched = true;
    }
    const guarded = ["payRule", "vehicle", "fuelRate", "rate", "rateType", "otMult", "otAfterH", "travel", "travelMins", "lunch", "lunchMins", "name", "company", "active", "homePostcode", "milesFrom", "priceWork", "priceUsual", "priceAlways"]
      .filter(k => has(k) && !(creating && (k === "name" || k === "company")));
    if (guarded.length) {
      if (!isDirector) return error("Only a director can change pay rules", 403, env, request);
      // Where their miles start: the office, or their own home postcode.
      if (has("milesFrom")) { if (b.milesFrom === "home") cfg.milesFrom[username] = "home"; else delete cfg.milesFrom[username]; cfgDirty = true; }
      // Price work: the office can mark this person's jobs as an agreed price.
      if (has("priceWork")) { if (b.priceWork === true) cfg.priceWork[username] = true; else delete cfg.priceWork[username]; cfgDirty = true; }
      // Their usual agreed price for a job: fills any price job nobody has priced (a typed price always wins).
      if (has("priceUsual")) {
        const blank = b.priceUsual == null || String(b.priceUsual).trim() === "", n = blank ? 0 : r2(parseFloat(b.priceUsual));
        if (!blank && !(n > 0 && n <= 1000000)) return error("Enter their usual price for a job, in pounds (or leave it blank)", 400, env, request);
        if (n) { cfg.priceUsual[username] = n; cfg.priceWork[username] = true; } else delete cfg.priceUsual[username];
        cfgDirty = true;
      }
      // Nearly all their work is price work: every job of theirs starts as one.
      if (has("priceAlways")) { if (b.priceAlways === true) { cfg.priceAlways[username] = true; cfg.priceWork[username] = true; } else delete cfg.priceAlways[username]; cfgDirty = true; }
      if (has("homePostcode")) {
        const raw = String(b.homePostcode || "").trim(), pc = pcOr(raw);
        if (raw && !pc) return error("Enter a full home postcode, like PO15 5RQ (or leave it blank)", 400, env, request);
        if (pc && !env.__labourNoMiles && !(await geocodePcs(env, [pc])).has(normPc(pc))) return error(`The postcode ${pc} wasn't found — check it.`, 400, env, request);
        if (per.extra) {
          const row0 = await db.prepare("SELECT rules FROM labour_people WHERE tenant_id=? AND id=?").bind(tid, username).first();
          const rules0 = safeParse(row0 && row0.rules) || {}; if (pc) rules0.homePostcode = pc; else delete rules0.homePostcode;
          await db.prepare("UPDATE labour_people SET rules=?, updated_at=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(rules0), now, tid, username).run();
        } else if (pc !== (per.homePc || "")) {
          // The one home postcode a person has (Users Admin shows the same one). A map pin set for the old address goes with it.
          const urow = await db.prepare("SELECT profile FROM users WHERE tenant_id=? AND username=?").bind(tid, username).first();
          const prof = safeParse(urow && urow.profile) || {};
          if (pc) prof.homePostcode = pc; else delete prof.homePostcode;
          delete prof.homeLat; delete prof.homeLng;
          await db.prepare("UPDATE users SET profile=? WHERE tenant_id=? AND username=?").bind(JSON.stringify(prof), tid, username).run();
        }
      }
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
    let cst = null;
    if (collegeTouched) { try { cst = (await syncCollege(env, tid, cfg, P, { max: 10 })).state; } catch {} }
    else if (Object.keys(cfg.college).length) cst = await getCollegeState(env, tid);
    return reply({ ok: true, person: personOut(P.person(username) || per, cfg, P, canMoney, null, cst, londonDay(nowOf(env))) }, 200, note || `Changed ${per.name} on the everyday labour list`);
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
    const { days, suggestions } = await assembleDay(env, tid, dayStr, cfg, P, { money: canMoney });
    let bank = {}; try { bank = await bankHolidaysInRange(env, tid, dayStr, dayStr); } catch {}
    const wk = await weekStatus(env, tid, dayStr);
    return reply({ ok: true, date: dayStr, days: days.map(d => canMoney ? d : stripMoney(d)), suggestions,
      allUsers: P.all.filter(u => !P.noHours.has(lc(u.username))).map(u => ({ username: u.username, name: u.name, role: u.role, extra: !!u.extra, company: u.company || "", van: u.van || "" })), canMoney,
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
    const existing = await db.prepare("SELECT status, pay_rule, confirmed_by, confirmed_at, data FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, id).first();
    const payload = cleanDay(b.day);
    // PRICE WORK. The figure is a director's: whatever the office sends, the price
    // already on that job stays as it is. The office can only mark a stop as price
    // work for someone set up for it (People) — or leave a mark that is already there.
    {
      const before = ((existing && safeParse(existing.data)) || {}).stops || [];
      const frozen = !!existing && PAID(existing.status);   // an edit to a day already confirmed never re-prices what it was signed off with
      const keyOf = s => s.jobId ? "j:" + s.jobId : s.code ? "c:" + lc(s.code) : "n:" + lc(s.name);
      const pool = before.filter(isPriceStop).map(s => ({ k: keyOf(s), s }));
      for (const s of payload.stops) {
        if (!s.price) continue;
        const i = pool.findIndex(x => x.k === keyOf(s)), was = i >= 0 ? pool.splice(i, 1)[0].s : null;
        if (isDirector) {
          // A figure the system filled in comes back marked `priceAuto`. If it isn't
          // the figure we gave, a director typed over it — it is theirs now.
          if (s.priceAuto && priceSet(s)) {
            const gave = [0, usualPrice(cfg, username)]; if (was && was.priceAuto && priceSet(was)) gave.push(Number(was.priceAmt));
            if (!gave.includes(Number(s.priceAmt))) { delete s.priceAuto; delete s.priceWith; }
          }
          continue;
        }
        if (!was && cfg.priceWork[username] !== true) { delete s.price; delete s.priceAmt; delete s.priceAuto; delete s.priceWith; continue; }
        delete s.priceAuto; delete s.priceWith;
        // A typed price stays. One we filled in is worked out again below — unless the day is already confirmed.
        if (was && priceSet(was) && (!was.priceAuto || frozen)) { s.priceAmt = Number(was.priceAmt); if (was.priceAuto) { s.priceAuto = true; if (was.priceWith) s.priceWith = was.priceWith; } }
        else delete s.priceAmt;
      }
      // Their own price-work settings: every job starts as price work and/or takes
      // their usual price — once per job (the same job on another day isn't priced twice).
      if (mode !== "none") { payload.username = username; payload.day = dayStr; applyPriceDefaults(payload, cfg, await pricedElsewhere(strictEnv(env), tid, cfg, username, dayStr), frozen); }
    }
    // Paying a day-rate day pro rata is a director's decision: anyone else's save leaves it as it was.
    if (!isDirector) { if (existing && (safeParse(existing.data) || {}).proRata === true) payload.proRata = true; else delete payload.proRata; }
    if (mode === "none" || P.effOf(username).rateType !== "day") delete payload.proRata;
    const payRule = ruleOfDay(payload, cfg, P, username);   // the person's current rule (People tab) — or site time only, if the day is marked so
    payload.name = per.name; payload.role = per.role;
    const linker = makeLinker(env, tid);
    await linker.link([payload.stops]);                 // never save a stop with no site code / costing bucket
    // The miles of every journey that wasn't typed are worked out here, from the
    // postcodes — what the browser sent for those is never trusted.
    payload.username = username; payload.day = dayStr;
    if (mode !== "none") { try { await fillMiles(env, tid, cfg, P, linker, [payload], isDirector); } catch {} }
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
      .bind(id, tid, dayStr, username, status, payRule, storeJson(payload), cBy, cAt, now, me).run();
    // A lead's day changed → anyone MATCHED to it follows (same sites + times).
    if (status === "ok") {
      try {
        const mates = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day=? AND status IN ('matched','open')").bind(tid, dayStr).all()).results || [];
        for (const m of mates) {
          const md = safeParse(m.data) || {};
          if (lc(md.matchTo) !== lc(username)) continue;
          const copy = Object.assign({}, md, { stops: payload.stops.map(mateStop), leftHome: payload.leftHome, gotHome: payload.gotHome, homeSrc: payload.homeSrc, homeLeg: Object.assign({}, payload.homeLeg) });
          if (payload.basis === "site") copy.basis = "site"; else delete copy.basis;
          copy.noLunch = !!payload.noLunch;
          // A match put on hold because the lead's day was reopened is signed off again with it.
          await db.prepare("UPDATE labour_days SET data=?, status='matched', confirmed_by=COALESCE(confirmed_by,?), confirmed_at=COALESCE(confirmed_at,?), updated_at=?, updated_by=? WHERE tenant_id=? AND id=?").bind(storeJson(copy), me, now, now, me, tid, m.id).run();
        }
      } catch {}
    } else await holdMates(dayStr, username);
    // "…and the rest of this week": the same "wasn't in" for each working day left
    // to Friday, entered ahead (`pre`). Never over a day somebody has entered, a
    // bank holiday or a holiday booked in the holiday system. If time is recorded
    // or a job is booked on one of those days after all, the day comes back to be
    // entered (see assembleDay / rangeTally).
    const also = [];
    if (mode === "none" && b.throughWeek === true) {
      const fri = addDays(mondayOf(dayStr), 4);
      const rest = []; for (let d = addDays(dayStr, 1); d <= fri; d = addDays(d, 1)) rest.push(d);
      if (rest.length) {
        let bank = {}, lv = {}; const have = new Set();
        try { bank = (await bankHolidaysInRange(env, tid, rest[0], fri)) || {}; } catch {}
        try { const all = await approvedLeaveInRange(env, tid, rest[0], fri); for (const un of Object.keys(all || {})) if (lc(un) === lc(username)) lv = all[un] || {}; } catch {}
        try { for (const r of ((await db.prepare(`SELECT day FROM labour_days WHERE tenant_id=? AND id IN (${rest.map(() => "?").join(",")})`).bind(tid, ...rest.map(d => dayId(d, username))).all()).results || [])) have.add(r.day); } catch {}
        for (const d of rest) {
          if (bank[d] || lv[d] || have.has(d)) continue;
          await writePreRow(env, tid, cfg, P, username, d, payload.absence ? Object.assign({}, payload.absence) : null, payload.leaveHours != null ? payload.leaveHours : null, { kind: "week", from: dayStr }, me);
          also.push(d);
        }
      }
    }
    const outDay = Object.assign({ id, day: dayStr, username, status, payRule, confirmedBy: cBy, confirmedAt: cAt, stored: true, pinned: everydaySet(cfg, P).has(lc(username)) }, payload);
    // Booked off that day? Carry it onto the card (never stored) so its warning survives the save.
    try { const lv = await approvedLeaveInRange(env, tid, dayStr, dayStr); for (const un of Object.keys(lv || {})) if (lc(un) === lc(username) && lv[un][dayStr]) outDay.leave = lv[un][dayStr]; } catch {}
    { const qx = (await queriesIn(env, tid, dayStr, dayStr, { username }))[0]; if (qx) outDay.query = qx; }   // their own query, if any (card-only)
    try { await annotateDays(env, tid, dayStr, P, linker, [outDay]); } catch {}   // card-only extras, worked out AFTER the save (never stored)
    const out = finishDay(outDay, cfg, P);
    // Price work signed off with no price on it yet → a director is asked for it.
    { const miss = (PAID(status) && out.computed && out.computed.priceMissing) || 0;
      const tell = (async () => {
        if (miss && !isDirector) await pushTo(env, tid, (await directors(env, tid)).map(x => x.username).filter(u => lc(u) !== lc(me)),
          { title: "💷 Price needed", body: `${per.name} — ${niceDay(dayStr)}: ${miss} price-work job${miss > 1 ? "s need" : " needs"} its agreed price.`, url: "/labour-log.html#day=" + dayStr, tag: priceTag(id), actionable: true });
        else if (!miss) await resolveTag(env, tid, priceTag(id), { body: "Price added — nothing to do." });
      })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell; }
    const verb = mode === "confirm" ? "Confirmed" : mode === "none" ? `Marked as not in${payload.absence ? " (" + payload.absence.label + ")" : ""}:` : mode === "reopen" ? "Reopened" : (demoted ? "Edited (no longer complete — back to draft):" : "Saved a draft for");
    return reply({ ok: true, id, status, demoted, also, day: canMoney ? out : stripMoney(out) }, 200, `${verb} ${per.name} — ${niceDay(dayStr)}${also.length ? ` and the rest of the week (${also.length} more day${also.length > 1 ? "s" : ""})` : ""}`);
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
    await holdMates(b.date, b.username);
    // "…and the rest of the week": the days that were entered ahead with it (a week snooze only — never a day somebody entered).
    let alsoGone = 0;
    if (b.throughWeek === true) {
      const fri = addDays(mondayOf(b.date), 4);
      try { const r = await db.prepare("DELETE FROM labour_days WHERE tenant_id=? AND lower(username)=? AND day>? AND day<=? AND status='none' AND json_extract(data,'$.pre.kind')='week'").bind(tid, lc(b.username), b.date, fri).run(); alsoGone = (r && r.meta && r.meta.changes) || 0; } catch {}
    }
    return reply({ ok: true, also: alsoGone }, 200, `Cleared the stored day for ${b.username} — ${niceDay(b.date)}${alsoGone ? ` and ${alsoGone} more to Friday` : ""}`);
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
    const payload = { stops: (leadDay.stops || []).map(mateStop), leftHome: leadDay.leftHome || "",
      gotHome: leadDay.gotHome || "", homeSrc: leadDay.homeSrc || "", homeLeg: Object.assign({}, leadDay.homeLeg || {}), fuel: "none",
      noLunch: !!leadDay.noLunch, matchTo: lead.username, name: mate.name, role: mate.role, signal: { kind: "matched" } };
    if (leadDay.basis === "site") payload.basis = "site";
    await db.prepare(`INSERT INTO labour_days (id,tenant_id,day,username,status,pay_rule,data,confirmed_by,confirmed_at,updated_at,updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, pay_rule=excluded.pay_rule, data=excluded.data,
        confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
      .bind(dayId(dayStr, mate.username), tid, dayStr, mate.username, "matched", payRule, storeJson(payload), me, now, now, me).run();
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
  // ── receipts: the list, and the office's check ──
  if (sub === "/receipts" && method === "GET") {
    const P = await loadPeople(env, tid);
    const week = DATE_RE.test(q.get("week") || "") ? mondayOf(q.get("week")) : "";
    const rows = week ? await receiptsIn(env, tid, { week, username: q.get("user") || "" })
      : await receiptsIn(env, tid, { dayFrom: DATE_RE.test(q.get("from") || "") ? q.get("from") : addDays(londonDay(), -35), dayTo: DATE_RE.test(q.get("to") || "") ? q.get("to") : londonDay(), username: q.get("user") || "" });
    const out = []; for (const r of rows) out.push(await receiptOut(env, url.origin, r, P));
    return reply({ ok: true, receipts: out });
  }
  if (sub === "/receipt/check" && method === "POST") {
    const b = await readBody(); const id = str(b.id, 60);
    const r = await db.prepare("SELECT * FROM labour_receipts WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (!r) return error("That receipt has gone", 404, env, request);
    const P = await loadPeople(env, tid); const per = P.person(r.username) || { name: r.username, username: r.username };
    const action = ["ok", "reject", "reopen", "edit"].includes(b.action) ? b.action : "";
    if (!action) return error("Say what to do with the receipt", 400, env, request);
    // A week that has been approved has its receipts fixed with it (a director can still change one — the sheet then asks to be re-approved).
    if (r.status === "ok" && !isDirector && (await weekStatus(env, tid, r.week)) !== "open") return error("That week has been approved — ask a director.", 409, env, request);
    // Nobody checks their own receipt (a director's own is their call).
    if (action === "ok" && lc(r.username) === lc(me) && !isDirector) return error("Someone else needs to check your own receipt.", 403, env, request);
    const now = new Date().toISOString();
    let amount = Number(r.amount) || 0, kind = r.kind, note = r.note || "", job = r.job;
    if ("amount" in b) { const a = r2(parseFloat(b.amount)); if (!(a > 0) || a > 10000) return error("Enter the amount on the receipt", 400, env, request); amount = a; }
    if ("kind" in b && RECEIPT_KINDS.includes(b.kind)) kind = b.kind;
    if ("note" in b) note = str(b.note, 200).trim();
    if ("job" in b) {
      const j = b.job; job = null;
      if (j && typeof j === "object" && (j.jobId || j.code || j.projectId)) {
        const st = cleanStop({ kind: "site", name: j.name, code: j.code, jobId: j.jobId, ref: j.ref, projectId: j.projectId });
        try { await makeLinker(env, tid).link([[st]]); } catch {}
        job = JSON.stringify({ name: st.name || "", code: st.code || "", jobId: st.jobId || "", ref: st.ref || "", projectId: st.projectId || "", siteType: st.siteType || "", cat: st.cat || null });
      }
    }
    let status = r.status, reason = r.reason || null, week = r.week, cBy = r.checked_by, cAt = r.checked_at;
    if (action === "ok") { status = "ok"; reason = null; cBy = me; cAt = now; if ((await weekStatus(env, tid, week)) !== "open") week = await receiptWeek(env, tid, r.day, londonDay(nowOf(env)), await getCfg(env, tid)); }
    else if (action === "reject") { status = "rejected"; reason = str(b.reason, 200).trim(); if (reason.length < 2) return error("Say why it isn't being paid", 400, env, request); cBy = me; cAt = now; }
    else if (action === "reopen") { status = "pending"; reason = null; cBy = null; cAt = null; }
    await db.prepare("UPDATE labour_receipts SET amount=?, kind=?, note=?, job=?, status=?, reason=?, week=?, checked_by=?, checked_at=? WHERE tenant_id=? AND id=?")
      .bind(amount, kind, note, job, status, reason, week, cBy, cAt, tid, id).run();
    if (action === "ok" || action === "reject") {
      const tell = (async () => {
        await resolveTag(env, tid, receiptTag(id), { body: action === "ok" ? `Accepted by ${(P.person(me) || {}).name || me}.` : `Not accepted by ${(P.person(me) || {}).name || me}.` });
        if (r.status === "pending" && lc(r.username) !== lc(me) && !per.extra)
          await pushTo(env, tid, [per.username], action === "ok"
            ? { title: "✓ Receipt accepted", body: `£${amount.toFixed(2)} (${niceDay(r.day)}) will be paid with the week of ${niceDay(week)}.`, url: "/engineer-timesheet.html?week=" + week, tag: ("lrcd:" + id).slice(0, 60) }
            : { title: "✗ Receipt not accepted", body: `£${amount.toFixed(2)} (${niceDay(r.day)}): ${reason}`, url: "/engineer-timesheet.html?week=" + mondayOf(r.day), tag: ("lrcd:" + id).slice(0, 60) });
      })();
      if (ctx && ctx.waitUntil) ctx.waitUntil(tell); else await tell;
    }
    const row = await db.prepare("SELECT * FROM labour_receipts WHERE tenant_id=? AND id=?").bind(tid, id).first();
    const verb = action === "ok" ? "Accepted" : action === "reject" ? "Turned down" : action === "reopen" ? "Put back to be checked:" : "Changed";
    return reply({ ok: true, receipt: await receiptOut(env, url.origin, row, P) }, 200, `${verb} a receipt for ${per.name} — ${niceDay(r.day)}`);
  }

  // ── find a postcode for a stop the miles can't be worked out for ──
  if (sub === "/place" && method === "GET") {
    const cfg = await getCfg(env, tid);
    return reply({ ok: true, results: await placeSearch(env, tid, (q.get("q") || "").slice(0, 120), cfg) });
  }
  // …and keep it: against the SITE (so it's never asked for again), else the job,
  // else remembered for that name (a supplier, an address that isn't a site).
  if (sub === "/place" && method === "POST") {
    const b = await readBody();
    const pc = pcOr(b.postcode);
    if (!pc) return error("Enter a full postcode, like PO15 5RQ", 400, env, request);
    if (!env.__labourNoMiles && !(await geocodePcs(env, [pc])).has(normPc(pc))) return error(`The postcode ${pc} wasn't found — check it.`, 400, env, request);
    let saved = "", label = "";
    if (b.save !== false) {
      const code = str(b.code, 40).trim(), name = str(b.name, 160).trim(), jobId = str(b.jobId, 80);
      let site = null;
      if (code) {
        try {
          const rows = (await db.prepare("SELECT site_number, site_name, postcode, data FROM sites WHERE tenant_id=? AND (LOWER(site_number)=? OR (CAST(site_number AS INTEGER)=CAST(? AS INTEGER) AND site_number GLOB '[0-9]*' AND ? GLOB '[0-9]*'))").bind(tid, lc(code), code, code).all()).results || [];
          site = rows.find(x => lc(x.site_number) === lc(code)) || rows[0] || null;
        } catch {}
      }
      if (site) {
        // Only where the site has none (or one that can't be found) — a good postcode already on a site is never overwritten from here.
        const have = pcOr(site.postcode), haveOk = have && (env.__labourNoMiles || (await geocodePcs(env, [have])).has(normPc(have)));
        if (!haveOk) {
          const data = safeParse(site.data) || {}; data.postcode = pc;
          await db.prepare("UPDATE sites SET postcode=?, data=? WHERE tenant_id=? AND site_number=?").bind(pc, JSON.stringify(data), tid, site.site_number).run();
          saved = "site"; label = site.site_name || code;
        }
      } else if (jobId) {
        try { const res = await db.prepare("UPDATE sla_jobs SET data=json_set(data,'$.postcode',?) WHERE tenant_id=? AND id=? AND COALESCE(json_extract(data,'$.postcode'),'')=''").bind(pc, tid, jobId).run();
          if (res && res.meta && res.meta.changes > 0) { saved = "job"; label = name || str(b.ref, 80); } } catch {}
      }
      if (!saved && !site && name) {
        await db.prepare("INSERT INTO labour_places (tenant_id,name_key,name,postcode,saved_by,at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,name_key) DO UPDATE SET postcode=excluded.postcode, name=excluded.name, saved_by=excluded.saved_by, at=excluded.at")
          .bind(tid, placeKey(name), name, pc, me, new Date().toISOString()).run();
        saved = "place"; label = name;
      }
    }
    PICK_MEMO.clear();
    return reply({ ok: true, postcode: pc, saved, label }, 200, saved === "site" ? `Saved the postcode ${pc} against the site ${label}` : saved === "job" ? `Saved the postcode ${pc} against a job (${label})` : saved === "place" ? `Remembered the postcode ${pc} for ${label}` : undefined);
  }

  // ── price work: a director adds the agreed price for a job ──
  if (sub === "/price" && method === "POST") {
    if (!isDirector) return error("Only a director can set a price", 403, env, request);
    const b = await readBody();
    const dayStr = String(b.date || "");
    if (!DATE_RE.test(dayStr) || !b.username) return error("date and username required", 400, env, request);
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const per = P.person(b.username); if (!per) return error("Unknown person", 400, env, request);
    const id = dayId(dayStr, per.username);
    const row = await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND id=?").bind(tid, id).first();
    if (!row) return error("That day hasn't been saved yet — open it and tick Price work on the job first.", 404, env, request);
    const d = shapeDay(row), stops = Array.isArray(d.stops) ? d.stops : [], i = Math.round(Number(b.i));
    const st = stops[i];
    if (!st || !isPriceStop(st)) return error("That job isn't marked as price work any more — reload the page.", 409, env, request);
    const clear = b.amount == null || b.amount === "";
    const amt = clear ? null : r2(parseFloat(b.amount));
    if (!clear && !(amt >= 0 && amt <= 1000000)) return error("Enter the agreed price", 400, env, request);
    const usual = usualPrice(cfg, per.username);
    if (!clear) { st.priceAmt = amt; delete st.priceAuto; delete st.priceWith; }   // typed: it is the director's figure from here on
    else {
      // Cleared → back to what the system would give it: their usual price — or
      // nothing more, if the same job already carries its price on another visit.
      const job = st.jobId ? String(st.jobId) : "";
      const earlier = job ? stops.slice(0, i).find(x => isPriceStop(x) && String(x.jobId || "") === job && priceSet(x) && Number(x.priceAmt) > 0) : null;
      const prior = job && !earlier ? await pricedElsewhere(env, tid, cfg, per.username, dayStr) : null;
      autoPrice(st, usual, earlier ? dayStr : ((prior && prior.get(job)) || ""));
    }
    const data = safeParse(row.data) || {}; data.stops = stops;
    const now = new Date().toISOString();
    await db.prepare("UPDATE labour_days SET data=?, updated_at=?, updated_by=? WHERE tenant_id=? AND id=?").bind(storeJson(data), now, me, tid, id).run();
    const linker = makeLinker(env, tid);
    const outDay = shapeDay(Object.assign({}, row, { data: storeJson(data) }));
    outDay.pinned = everydaySet(cfg, P).has(lc(per.username));
    try { await linker.link([outDay.stops]); await annotateDays(env, tid, dayStr, P, linker, [outDay]); await fillMiles(env, tid, cfg, P, linker, [outDay], true, () => false); } catch {}
    const out = finishDay(outDay, cfg, P);
    if (!(out.computed && out.computed.priceMissing)) { const done = resolveTag(env, tid, priceTag(id), { body: "Price added — nothing to do." }); if (ctx && ctx.waitUntil) ctx.waitUntil(done); else await done; }
    return reply({ ok: true, day: out }, 200, `${clear ? "Cleared" : "Set"} the price for ${per.name}'s price work — ${st.name || st.code || "a job"}, ${niceDay(dayStr)}`);
  }

  // ── job value + valuations (what has been drawn against a job) — directors ──
  if ((sub === "/jobvalue" || sub === "/valuation" || sub === "/valuation/delete") && method === "POST") {
    if (!isDirector) return error("Directors only", 403, env, request);
    const b = await readBody();
    const projectId = str(b.project, 80), jobId = str(b.job, 80);
    let key = "", name = "";
    if (projectId) { const pk = await projFinKey(env, tid, projectId); if (!pk) return error("That project wasn't found", 404, env, request); key = pk.key; name = pk.name; }
    else if (jobId) { const j = await db.prepare("SELECT id, helpdesk_ref, json_extract(data,'$.siteName') AS site_name FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, jobId).first();
      if (!j) return error("That job wasn't found", 404, env, request); key = "job:" + jobId; name = [j.helpdesk_ref, j.site_name].filter(Boolean).join(" — "); }
    else return error("Say which project or job", 400, env, request);
    if (sub === "/jobvalue") {
      const clear = b.value == null || b.value === "";
      const v = clear ? null : r2(parseFloat(b.value));
      if (!clear && !(v >= 0 && v <= 100000000)) return error("Enter the job value", 400, env, request);
      if (projectId) {
        await writeProjFin(env, tid, key, { value: v, name });
        try { await db.prepare(v == null ? "UPDATE projects SET data=json_remove(COALESCE(data,'{}'),'$.contractValue') WHERE tenant_id=? AND id=?" : "UPDATE projects SET data=json_set(COALESCE(data,'{}'),'$.contractValue',?) WHERE tenant_id=? AND id=?").bind(...(v == null ? [tid, projectId] : [v, tid, projectId])).run(); } catch {}
      } else {
        await db.prepare(v == null ? "UPDATE sla_jobs SET data=json_remove(data,'$.orderValue') WHERE tenant_id=? AND id=?" : "UPDATE sla_jobs SET data=json_set(data,'$.orderValue',?) WHERE tenant_id=? AND id=?").bind(...(v == null ? [tid, jobId] : [v, tid, jobId])).run();
      }
      return reply({ ok: true, value: v }, 200, `${clear ? "Cleared" : "Set"} the job value for ${name || "a job"}`);
    }
    if (sub === "/valuation") {
      const amt = r2(parseFloat(b.amount));
      if (!(amt > 0 && amt <= 100000000)) return error("Enter the amount drawn", 400, env, request);
      await addProjValuation(env, tid, key, { amount: amt, date: DATE_RE.test(String(b.date || "")) ? b.date : londonDay(), note: str(b.note, 200), final: b.final === true });
      return reply({ ok: true }, 200, `Added a valuation against ${name || "a job"}`);
    }
    await deleteProjValuation(env, tid, key, str(b.id, 80));
    return reply({ ok: true }, 200, `Removed a valuation from ${name || "a job"}`);
  }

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
    return reply({ ok: true, month: monthStr, days: t.days, bank: t.bank || {}, canMoney, startDate: cfg.startDate || "" });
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
    // Price work on this week's days (the figures are a director's), and the week's receipts.
    const prices = await priceList(env, tid, days[0], days[6], P, canMoney, cfg);
    const receipts = [];
    for (const r of await receiptsIn(env, tid, { week: weekStart })) receipts.push(await receiptOut(env, url.origin, r, P));
    return reply({ ok: true, weekStart, status, live: canMoney ? live : stripSheetMoney(live), frozen: status === "open" ? null : frozen, drift, office, queries, canMoney,
      account, invoices, officeEntered, payStops: officeEntered ? payStops(Object.assign({}, live, { office })) : [], ended: days[6] < londonDay(nowOf(env)), absenceTypes: cfg.absenceTypes, prices, receipts,
      officeEntryFrom: cfg.officeEntryFrom || "",
      approvedBy: wk ? wk.approved_by : null, approvedAt: wk ? wk.approved_at : null, runBy: wk ? wk.run_by : null, runAt: wk ? wk.run_at : null });
  }
  if (sub === "/week/approve" && method === "POST") {
    if (!isDirector) return error("Directors only", 403, env, request);
    const b = await readBody();
    const weekStart = mondayOf(DATE_RE.test(b.week || "") ? b.week : londonDay());
    const senv = strictEnv(env);
    const cfg = await getCfg(env, tid); const P = await loadPeople(senv, tid, cfg);
    const days = weekDays(weekStart);
    // A week still running can't be approved: the days left in it would be locked out unpaid.
    if (cfg.officeEntryFrom && weekStart >= cfg.officeEntryFrom && days[6] >= londonDay(nowOf(env)))
      return reply({ ok: false, error: `This week isn't finished yet — it can be approved from ${niceDay(addDays(weekStart, 7))}.`, notEnded: true }, 409);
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
    const account = await weekAccount(senv, tid, weekStart, cfg, P);
    if (account.missing.length)
      return reply({ ok: false, error: `${account.missing.length} working day${account.missing.length > 1 ? "s are" : " is"} not accounted for — enter the day, or pick the reason they weren't in.`,
        unaccounted: account.missing }, 409);
    // Price work with no price on it: nobody can be paid for it until a director adds
    // the figure — not overridable.
    { const need = (await priceList(env, tid, days[0], days[6], P, false)).filter(x => x.confirmed && !x.set);
      if (need.length) return reply({ ok: false, error: `${need.length} price-work job${need.length > 1 ? "s have" : " has"} no price yet — add ${need.length > 1 ? "them" : "it"} before approving.`,
        needPrices: need.map(x => ({ day: x.day, username: x.username, name: x.name, site: x.site, i: x.i })) }, 409); }
    const sheet = Object.assign({ days }, await buildSheet(senv, tid, days[0], days[6], cfg, P));
    // Office staff's hours (from the office clock) are approved and frozen with the sheet.
    sheet.office = await officeRows(senv, tid, weekStart);
    // Anything that would pay somebody the wrong amount stops the approval — a week
    // the office enters is never approved "anyway" with one of these outstanding.
    const officeWeek = !!cfg.officeEntryFrom && weekStart >= cfg.officeEntryFrom;
    if (officeWeek) {
      const stops = payStops(sheet);
      if (stops.length) return reply({ ok: false, error: "Can't approve yet — somebody would be paid wrongly: " + stops.join("; ") + ".", payStops: stops }, 409);
    }
    const now = new Date().toISOString();
    const before = await db.prepare("SELECT status, data, run_by, run_at FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    // Re-approving a week whose payroll has ALREADY been run: keep what each person was
    // paid, so the sheet shows the difference owed — not the whole week over again.
    { const old = (before && safeParse(before.data)) || null;
      const ran = before && before.status === "run" && old ? { at: before.run_at || "", by: before.run_by || "", people: Object.fromEntries((old.sheet || []).map(p => [lc(p.username), { name: p.name, toPay: invoiceTotal(p) }])),
        office: Object.fromEntries((old.office || []).map(o => [lc(o.username), { name: o.name, paid: o.paid || 0 }])) } : (old && old.ranBefore) || null;
      if (ran) sheet.ranBefore = ran; }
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
        if (!(p.worked || p.leaveHours || p.expenses) || p.noCost || p.noRate || !(invoiceTotal(p) > 0)) continue;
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
  // ── contractors who invoice per job, booked on a job with no PO (director) ──
  if (sub === "/nopo" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    return reply(Object.assign({ ok: true }, await noPoJobs(env, tid, cfg, P)));
  }
  // "No PO needed" on one job (or put it back): { jobId, undo? }
  if (sub === "/nopo/dismiss" && method === "POST") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const b = await readBody(), jobId = str(b.jobId, 120); if (!jobId) return error("jobId required", 400, env, request);
    const row = await db.prepare("SELECT helpdesk_ref FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, jobId).first(); if (!row) return error("Job not found", 404, env, request);
    const map = await noPoDismissed(env, tid);
    if (b.undo) delete map[jobId]; else map[jobId] = { at: new Date().toISOString(), by: me };
    await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, NOPO_KEY(tid), JSON.stringify(map)).run();
    return reply({ ok: true }, 200, (b.undo ? "Put back: needs a PO — " : "Marked as no PO needed — ") + (row.helpdesk_ref || jobId));
  }
  if (sub === "/jobcosts" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const one = q.get("job") || q.get("code") || q.get("key") || q.get("project");
    let from, to;
    if (q.get("all") === "1" || (one && !DATE_RE.test(q.get("from") || ""))) { from = "2020-01-01"; to = addDays(londonDay(), 1); }
    else { const mr = monthRange(londonDay().slice(0, 7)); const r = rangeOf([mr.first, mr.last]); from = r.from; to = r.to; }
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid, cfg);
    const allTime = from === "2020-01-01";
    const rep = await jobCostsReport(env, tid, from, to, cfg, P, { directors: !!one, fin: !!one && allTime });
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
          if (!row && j) {
            row = Object.assign(blankRow("j:" + id, isProjCode(j.site_code) ? "project" : "job"), { name: j.site_name || "", code: String(j.site_code || ""), ref: j.helpdesk_ref || "", jobId: id, status: j.status || "", total: 0, people: [] });
            // Nothing costed to it yet — it can still be given a value and have valuations drawn.
            if (row.type === "job") { const jv = await db.prepare("SELECT json_extract(data,'$.orderValue') AS v FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, id).first();
              row.value = (jv && Number(jv.v) > 0) ? Number(jv.v) : null; row.finKey = "job:" + id;
              const f = await getProjFin(env, tid, row.finKey); row.drawn = r2(((f && f.valuations) || []).reduce((t, v) => t + (Number(v.amount) || 0), 0));
              if (allTime) row.fin = finView(row.finKey, row.value, (f && f.valuations) || [], 0); }
          }
        }
      } else row = byCode(q.get("code"));
      // A project with nothing costed to it yet still gets its heading, value and valuations.
      if (!row && q.get("project")) {
        const pk = await projFinKey(env, tid, String(q.get("project")));
        if (pk) { const f = await getProjFin(env, tid, pk.key), value = (f && Number(f.value) > 0) ? Number(f.value) : pk.cv;
          row = Object.assign(blankRow("p:" + q.get("project"), "project"), { name: pk.name, code: pk.number, projectId: String(q.get("project")), total: 0, people: [], value, finKey: pk.key,
            drawn: r2(((f && f.valuations) || []).reduce((t, v) => t + (Number(v.amount) || 0), 0)) });
          if (allTime) row.fin = finView(pk.key, value, (f && f.valuations) || [], 0); }
      }
      return reply({ ok: true, from: rep.from, to: rep.to, row, allTime, pending: rep.pending, poLinked: rep.poLinked });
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
