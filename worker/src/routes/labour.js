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
import { getCfg as getEngCfg, effectiveCfg, dayCalc } from "./timesheets.js";   // the ONE pay-rule store
import { loadRegister, resolveSiteCode } from "./costing.js";                    // SiteLog site name/code → the portal site

const CFG_KEY = tid => `labour:cfg:${tid}`;
const ALERT_KEY = tid => `labour:alerted:${tid}`;

const DEFAULT_ALERTS = { approved: true, exceptions: false, exceptionsTime: "10:00", weekly: false };
const DEFAULT_CFG = {
  fuelCompanyPerMile: 0.50,   // 🚐 company van — cost to us
  fuelAllowancePerMile: 0.45, // 💷 own vehicle — allowance paid to them
  capMins: 30,                // "capped" rule — per-leg cap
  pins: [],                   // usernames pinned to always appear on the log
  payRules: {},               // { username: "door" | "capped" | "onsite" } (default "door")
  fuelDefault: {},            // { username: "company" | "allowance" } — the day's default vehicle
  alerts: DEFAULT_ALERTS,     // approved → push the office; exceptions/weekly → director emails (OFF until switched on)
  emailDow: 1,                // weekly director email — Monday
  emailTime: "08:00",         // London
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
  cfg.alerts = Object.assign({}, DEFAULT_ALERTS, (stored && stored.alerts && typeof stored.alerts === "object") ? stored.alerts : {});
  cfg.capMins = Number.isFinite(Number(cfg.capMins)) ? Number(cfg.capMins) : 30;
  return cfg;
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
async function loadPeople(env, tid) {
  const db = tenantDB(env, tid);
  const rows = (await db.prepare("SELECT username, first_name, last_name, email, status, employment_type, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  let engCfg = { defaults: {}, byUser: {} };
  try { engCfg = await getEngCfg(env, tid); } catch {}
  const all = [], byLc = new Map(), eff = new Map(), nameMap = {};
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
  }
  all.sort((a, b) => a.name.localeCompare(b.name));
  return { all, byLc, eff, nameMap, effOf: u => eff.get(lc(u)) || NO_EFF, person: u => byLc.get(lc(u)) || null };
}
const rulesOf = e => ({ rateType: e.rateType === "day" ? "day" : "hour",
  commute: e.commute ? (e.commuteMins || 30) : 0,
  lunch: e.lunch ? (e.lunchMins || 30) : 0, lunchAfterH: e.lunchThresholdH || 6,
  ot: (e.rateType !== "day" && e.overtimeMult > 0) ? { mult: e.overtimeMult, afterH: e.overtimeThresholdH || 8 } : null });
const fuelDefaultFor = (cfg, username, e) => FUELS.includes(cfg.fuelDefault[username]) ? cfg.fuelDefault[username] : (e && e.mileage ? "allowance" : "company");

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
  const rate = eff.rate || null, rateType = eff.rateType === "day" ? "day" : "hour";
  let pay = null, otMins = 0, otPay = 0;
  if (rate) {
    if (rateType === "day") pay = rate;
    else if (paid != null) {
      const thr = (eff.overtimeThresholdH || 8) * 60;
      if (eff.overtimeMult > 0 && paid > thr) otMins = paid - thr;
      otPay = r2((otMins / 60) * rate * (eff.overtimeMult || 1));
      pay = r2(((paid - otMins) / 60) * rate + otPay);
    }
  }
  const fuelRate = day.fuel === "allowance" ? cfg.fuelAllowancePerMile : day.fuel === "none" ? 0 : cfg.fuelCompanyPerMile;
  const fuel = r2(miles * (Number(fuelRate) || 0));
  return { onSite, other, travelMin, firstLeg, lastLeg, internal, miles, dd, base, commute, lunch, paid, otMins, pay, otPay, fuel,
    rule, overlapMins, noRate: !rate, rateType, night };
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
  return out;
}
// Things a human should look at before signing a day off. Everything except
// `norate` stops the day being bulk-confirmed as "ready".
function warnFor(day, c) {
  const w = [];
  const stops = Array.isArray(day.stops) ? day.stops : [];
  const self = [], short = [], long = [], auto = [], nosign = [], booked = [];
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
  }
  const few = (arr, f) => arr.slice(0, 2).map(f).join(", ") + (arr.length > 2 ? ` and ${arr.length - 2} more` : "");
  if (self.length) w.push({ k: "self", msg: self.length === 1 ? `${self[0].nm}: ${hmTxt(self[0].mins)} is the engineer's own timesheet figure`
    : `${self.length} stops (${hmTxt(self.reduce((t, x) => t + x.mins, 0))} in all) are the engineer's own timesheet figures` });
  if (short.length) w.push({ k: "short", msg: short.length === 1 ? `${short[0].nm}: only ${short[0].dur} min on site` : `${short.length} stops under ${SHORT_STOP_MINS} minutes on site (${few(short, x => x.nm)})` });
  for (const x of long) w.push({ k: "long", msg: `${x.nm}: ${hmTxt(x.dur)} on one stop` });
  if (auto.length) w.push({ k: "auto", msg: `${few(auto, x => x)}: never finished on the job app — enter the real finish` });
  if (nosign.length) w.push({ k: "nosign", msg: `${few(nosign, x => x)}: signed in on SiteLog but never signed out` });
  if (booked.length) w.push({ k: "booked", msg: booked.length === 1 ? `${booked[0]}: booked, but no time was recorded — check they attended` : `${booked.length} booked jobs with no time recorded — check they attended` });
  if (c.overlapMins > 0) w.push({ k: "overlap", msg: `Stops overlap by ${hmTxt(c.overlapMins)} — counted once` });
  const worked = c.onSite + c.other;
  if (stops.length && worked > 0 && worked < THIN_DAY_MINS) w.push({ k: "thin", msg: `Only ${hmTxt(worked)} on site all day` });
  if (c.dd != null && c.dd > 16 * 60) w.push({ k: "long", msg: `${hmTxt(c.dd)} door to door` });
  if (day.homeSrc === "timesheet") w.push({ k: "self", msg: "Left/got home times are the engineer's own timesheet figures" });
  if (c.noRate) w.push({ k: "norate", msg: "No pay rate set for this person" });
  return w;
}

// Strip money from a day for the capture (non-director) role.
function stripMoney(d) {
  if (!d) return d;
  const c = d.computed;
  if (c) { delete c.fuel; delete c.pay; delete c.otPay; }
  delete d.rate;
  return d;
}
function stripSheetMoney(sh) {
  if (!sh) return sh;
  const cut = o => { if (o) { delete o.pay; delete o.otPay; delete o.fuel; delete o.leavePay; delete o.total; } };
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
      projectId: d.projectId || null, emTest: !!d.emTest, pat: !!d.pat, elecTest: !!d.elecTest, pumpMaintenance: !!d.pumpMaintenance }; };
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
          const rows = (await db.prepare(`SELECT id, helpdesk_ref, site_code, data FROM sla_jobs WHERE tenant_id=? AND ${col} IN (${ph})`).bind(tid, ...chunk).all()).results || [];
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
  return { link, loadSites };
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
async function sitelogDay(env, tid, dayStr, P, st) {
  if (!env.SITELOG_DB) return null;
  const { startIso, endIso } = dayWindowIso(dayStr);
  let rows;
  try {
    rows = (await env.SITELOG_DB.prepare("SELECT v.site_code, v.check_in_at, v.check_out_at, v.auto_checkout, v.provided_site_name, p.portal_username FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.portal_username,'')<>'' ORDER BY v.check_in_at")
      .bind(naive(startIso), naive(endIso)).all()).results || [];
  } catch { return null; }
  const by = new Map();
  let reg = null;
  for (const v of rows) {
    if (londonDateOf(v.check_in_at) !== dayStr) continue;
    const u = P.nameMap[normId(v.portal_username)]; if (!u) continue;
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
    const k = lc(u);
    if (!by.has(k)) by.set(k, { username: u, stops: [] });
    by.get(k).stops.push(stop);
  }
  return by;
}
// Fold a SiteLog scan into a job-app stop for the SAME site when they overlap —
// the scan's times win (they're verified); the stop keeps its job link.
function mergeSitelog(stops, slStops) {
  const span = s => { const a = toMin(s.arrive); let l = toMin(s.leave); if (a == null) return null; if (l == null) l = a + 1; else if (l < a) l += 1440; return [a, l]; };
  for (const sl of slStops) {
    const A = span(sl);
    const hit = A && stops.find(t => t.src !== "sitelog" && t.src !== "timesheet" && sl.code && String(t.code || "").toLowerCase() === sl.code.toLowerCase()
      && (() => { const B = span(t); return B && B[1] > A[0] && B[0] < (toMin(sl.leave) == null ? 1e9 : A[1]); })());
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
  const pinned = new Set((cfg.pins || []).map(lc));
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
      stops: [], leftHome, gotHome, homeSrc, homeLeg: {}, fuel: fuelDefaultFor(cfg, u.username, P.effOf(u.username)),
      noLunch: !!(cl && cl.noLunch), leave: null, ev: { clockOn: (ck && ck.on) || "", clockOff: (ck && ck.off) || "" }, auto: true, signal: null,
    }, extra || {}));
  };

  // 1) Off today (field engineers + pinned only — so the office isn't chasing them).
  for (const u of fieldOrPinned) { const k = lc(u.username); if (offLeave[k]) push(u, { status: "off", leave: offLeave[k] }); }
  // 2) Worked today — anyone with job-app time or a SiteLog scan, unless on leave.
  const workedKeys = new Set([...segs.keys(), ...(sl ? sl.keys() : [])]);
  const builtStops = [];
  for (const k of workedKeys) {
    if (inDay.has(k) || offLeave[k]) continue;
    const g = segs.get(k) || { username: (sl && sl.get(k) && sl.get(k).username) || k, stops: [], slStops: [], first: "", last: "" };
    const u = P.byLc.get(k) || { username: g.username };
    const stops = g.stops.slice();
    const slStops = sl ? ((sl.get(k) || {}).stops || []) : g.slStops;   // live SiteLog when reachable, else the reconciled rows
    if (!stops.length && !slStops.length) continue;
    builtStops.push(stops, slStops);
    push(u, { status: "est", stops, _sl: slStops, ev: Object.assign({ taps: { first: g.first || "", last: g.last || "" } }, { clockOn: (clock.get(k) || {}).on || "", clockOff: (clock.get(k) || {}).off || "" }) });
  }
  // 3) Booked today (no time recorded) — a site + scheduled time to confirm.
  for (const [k, jobs] of booked) {
    if (inDay.has(k) || offLeave[k]) continue; const u = P.byLc.get(k); if (!u) continue;
    const stops = jobs.map(j => ({ kind: "site", name: j.name || j.code || "", code: j.code || "", cat: null, jobId: j.jobId || "", ref: j.ref || "", arrive: j.time || "", leave: "", legMi: 0, legMin: 0, siteLog: false, booked: true, src: "booked" }));
    builtStops.push(stops);
    push(u, { status: "open", stops, signal: { kind: "scheduled", jobs: jobs.length } });
  }
  // 4) Pinned crew with no signal — always on the log, blank to fill.
  for (const u of fieldOrPinned) { const k = lc(u.username); if (!inDay.has(k) && pinned.has(k)) push(u, { signal: { kind: "pinned" } }); }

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

  // Suggestions: worked/booked earlier THIS WEEK but not shown today (greyed, one-tap add).
  const wk = await workedOrBookedRange(env, tid, mondayOf(dayStr), dayStr, P.nameMap);
  const suggestions = [];
  for (const u of P.all) {
    const k = lc(u.username);
    if (inDay.has(k) || offLeave[k] || !wk.has(k)) continue;
    suggestions.push({ username: u.username, name: u.name, role: u.role, reason: wk.get(k) === "worked" ? "worked earlier this week" : "booked earlier this week" });
  }
  return { days, suggestions };
}

// Finish a day for output: names, the rule, the maths, what's missing, warnings.
function finishDay(d, cfg, P) {
  const p = P.person(d.username), e = P.effOf(d.username);
  d.payRule = PAY_RULES.includes(d.payRule) ? d.payRule : (cfg.payRules[d.username] || "door");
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
  d.ready = (d.status === "est" || d.status === "open") && !d.missing.length && !d.warn.some(w => w.k !== "norate");
  return d;
}

// One day, fully assembled: the auto-build overlaid with whatever is stored.
async function assembleDay(env, tid, dayStr, cfg, P) {
  const linker = makeLinker(env, tid);
  const stored = await getStoredDays(env, tid, dayStr);
  const storedBy = new Map(stored.map(d => [lc(d.username), d]));
  const built = await buildDaysFromSources(env, tid, dayStr, cfg, P, linker);
  const pinned = new Set((cfg.pins || []).map(lc));
  const days = [], seen = new Set();
  for (const b of built.days) {
    const k = lc(b.username); const s = storedBy.get(k);
    if (s) { s.pinned = b.pinned; s.ev = b.ev; if (!s.signal) s.signal = b.signal; if (!s.leave && b.leave) s.leave = b.leave; days.push(s); }
    else days.push(b);
    seen.add(k); storedBy.delete(k);
  }
  for (const s of storedBy.values()) { s.pinned = pinned.has(lc(s.username)); days.push(s); seen.add(lc(s.username)); }
  await linker.link(days.filter(d => d.stored).map(d => d.stops));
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
  const people = new Map(), storedLeave = new Map(), workedOn = new Set(), pinned = new Set((cfg.pins || []).map(lc));
  const rowFor = (username) => {
    const k = lc(username); let p = people.get(k);
    if (!p) {
      const per = P.person(username), e = P.effOf(username);
      p = { username: (per && per.username) || username, name: (per && per.name) || username, role: (per && per.role) || "Field",
        employment: (per && per.employment) || "Employed", rateType: e.rateType === "day" ? "day" : "hour", noRate: !e.rate,
        worked: 0, paidMins: 0, otMins: 0, pay: 0, otPay: 0, fuel: 0, miles: 0, pending: 0,
        leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, perDay: {} };
      people.set(k, p);
    }
    return p;
  };
  for (const r of rows) {
    const d = shapeDay(r); const k = lc(d.username); if (!k) continue;
    if (d.leaveHours != null) { if (!storedLeave.has(k)) storedLeave.set(k, {}); storedLeave.get(k)[d.day] = Number(d.leaveHours) || 0; }
    if (d.status === "off") continue;                       // a leave-only row — handled by the overlay below
    const p = rowFor(d.username);
    if (PAID(d.status)) {
      const rule = d.payRule || cfg.payRules[d.username] || "door";
      const c = computeDay(d, rule, P.effOf(d.username), cfg);
      p.worked++; workedOn.add(k + "|" + d.day);
      if (c.paid != null) p.paidMins += c.paid;
      p.otMins += c.otMins || 0;
      if (c.pay != null) p.pay += c.pay;
      p.otPay += c.otPay || 0; p.fuel += c.fuel || 0; p.miles += c.miles || 0;
      p.perDay[d.day] = { status: d.status, rule, paidMins: c.paid, otMins: c.otMins || 0, pay: c.pay, otPay: c.otPay || 0, fuel: c.fuel || 0, miles: c.miles || 0 };
    } else if (d.status === "none") { p.perDay[d.day] = { status: "none" }; }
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
      p.perDay[date] = { status: "off", leave: type, half, hours };
    }
  }
  const sheet = [...people.values()].filter(p => p.worked || p.pending || p.leaveDays).map(p => {
    p.pay = r2(p.pay); p.otPay = r2(p.otPay); p.fuel = r2(p.fuel); p.leavePay = r2(p.leavePay); p.total = r2(p.pay + p.leavePay);
    return p;
  }).sort((a, b) => (a.employment === b.employment ? 0 : (a.employment === "Employed" ? -1 : 1)) || String(a.name).localeCompare(String(b.name)));
  const zero = { worked: 0, paidMins: 0, otMins: 0, pay: 0, otPay: 0, fuel: 0, miles: 0, pending: 0, leaveDays: 0, leaveHours: 0, leavePay: 0, leaveMissing: 0, total: 0, noRate: 0 };
  const totals = sheet.reduce((t, p) => { for (const k of Object.keys(zero)) t[k] += (k === "noRate" ? ((p.noRate && (p.worked || p.leaveHours)) ? 1 : 0) : (Number(p[k]) || 0)); return t; }, Object.assign({}, zero));
  for (const k of ["pay", "otPay", "fuel", "leavePay", "total"]) totals[k] = r2(totals[k]);
  return { sheet, totals };
}
// What "has anything changed since approval?" compares — hours, pay AND leave per person.
const fingerprint = sh => JSON.stringify(((sh && sh.sheet) || []).map(p => [lc(p.username), p.worked, Math.round(p.paidMins || 0), Math.round((p.pay || 0) * 100), p.leaveHours || 0, Math.round((p.leavePay || 0) * 100), p.pending || 0]));

function siteKeyOf(name, code) {
  const c = String(code || "").trim();
  return c ? "c:" + c.toLowerCase() : "n:" + String(name || "").trim().toLowerCase();
}
// Job costing from CONFIRMED labour_days. Each confirmed day's paid time + pay +
// fuel is split across its site-stops by on-site-minutes share. Grouped per site
// (keyed on the site CODE — every stop is linked to one — else the name) AND per
// category, with a Monday-of-week split. Two different PROJECTS sharing one
// number are kept apart by their project id rather than silently merged.
function buildCosting(rows, cfg, P) {
  const sites = new Map(), cats = new Map(), weeks = new Set();
  let totMins = 0, totPay = 0, totFuel = 0, pending = 0;
  const days = rows.map(shapeDay);
  const projByCode = new Map();
  for (const d of days) for (const s of (Array.isArray(d.stops) ? d.stops : [])) {
    if (!s.code || !s.projectId) continue; const k = String(s.code).toLowerCase();
    if (!projByCode.has(k)) projByCode.set(k, new Set()); projByCode.get(k).add(String(s.projectId));
  }
  const keyFor = a => { const k = siteKeyOf(a.site, a.code); const dup = a.code && projByCode.get(String(a.code).toLowerCase()); return (dup && dup.size > 1 && a.projectId) ? k + "|" + a.projectId : k; };
  for (const d of days) {
    if (!PAID(d.status)) { if (d.status !== "off" && d.status !== "none") pending++; continue; }
    const rule = d.payRule || cfg.payRules[d.username] || "door";
    const c = computeDay(d, rule, P.effOf(d.username), cfg);
    const wk = mondayOf(d.day); weeks.add(wk);
    const paid = c.paid != null ? c.paid : (c.onSite + c.other), pay = c.pay || 0, fuel = c.fuel || 0;
    totMins += paid; totPay += pay; totFuel += fuel;
    const per = P.person(d.username); const name = (per && per.name) || d.name || d.username;
    const stops = (Array.isArray(d.stops) ? d.stops : []).filter(s => s.kind !== "supplier");
    const siteMins = stops.map(s => { const a = toMin(s.arrive), l = toMin(s.leave); return (a != null && l != null) ? (l < a ? l + 1440 - a : l - a) : (Number(s.mins) || 0); });
    const totalOn = siteMins.reduce((x, y) => x + y, 0);
    let allocs;
    if (totalOn > 0) allocs = stops.map((s, i) => ({ site: s.name || "(unnamed site)", code: s.code || "", projectId: s.projectId || "", cat: s.cat || null, share: siteMins[i] / totalOn })).filter(a => a.share > 0);
    else { const s0 = stops.find(s => s.name) || {}; allocs = [{ site: s0.name || "(no site)", code: s0.code || "", projectId: s0.projectId || "", cat: s0.cat || null, share: 1 }]; }
    for (const a of allocs) {
      const mins = paid * a.share, aPay = pay * a.share, aFuel = fuel * a.share, cost = aPay + aFuel;
      const key = keyFor(a);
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
async function pushTo(env, tid, usernames, payload) {
  try {
    if (env.__labourPush) { for (const u of usernames) await env.__labourPush(u, payload); return; }   // test hook
    const { sendToUser } = await import("./push.js");
    for (const u of usernames) { try { await sendToUser(env, tid, u, payload); } catch {} }
  } catch {}
}
const escH = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const niceDay = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
// Who is still outstanding for a day — the morning "exceptions" list.
async function dayExceptions(env, tid, dayStr, cfg, P) {
  const { days } = await assembleDay(env, tid, dayStr, cfg, P);
  const out = [];
  for (const d of days) {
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
    const P = await loadPeople(env, tid);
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

  // `note` becomes the activity-log line for this action (X-Audit-Note).
  const reply = (o, code = 200, note) => json(o, { status: code, headers: note ? { "X-Audit-Note": encodeURIComponent(note) } : undefined }, env, request);
  const db = tenantDB(env, tid);
  const readBody = () => request.json().catch(() => ({}));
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
      if (Array.isArray(b.pins)) next.pins = b.pins.map(x => str(x, 80)).filter(Boolean).slice(0, 200);
      if (b.payRules && typeof b.payRules === "object") { next.payRules = {}; for (const k of Object.keys(b.payRules)) if (PAY_RULES.includes(b.payRules[k])) next.payRules[str(k, 80)] = b.payRules[k]; }
      if (b.fuelDefault && typeof b.fuelDefault === "object") { next.fuelDefault = {}; for (const k of Object.keys(b.fuelDefault)) if (b.fuelDefault[k] === "company" || b.fuelDefault[k] === "allowance") next.fuelDefault[str(k, 80)] = b.fuelDefault[k]; }
      if (b.alerts && typeof b.alerts === "object") next.alerts = { approved: b.alerts.approved !== false, exceptions: b.alerts.exceptions === true, weekly: b.alerts.weekly === true,
        exceptionsTime: hmOr(b.alerts.exceptionsTime) || next.alerts.exceptionsTime || "10:00" };
      if ("emailDow" in b) next.emailDow = Math.round(numIn(b.emailDow, 0, 6));
      if (hmOr(b.emailTime)) next.emailTime = b.emailTime;
      await saveCfg(env, tid, next);
      return reply({ ok: true, config: next }, 200, "Changed Daily Labour settings");
    }
  }
  // Pinning is a capture job (it only decides who shows on the daily list).
  if (sub === "/pins" && method === "POST") {
    const b = await readBody(); const u = str(b.username, 80); if (!u) return error("username required", 400, env, request);
    const cfg = await getCfg(env, tid);
    cfg.pins = cfg.pins.filter(x => lc(x) !== lc(u)); if (b.on) cfg.pins.push(u);
    await saveCfg(env, tid, cfg);
    return reply({ ok: true, pins: cfg.pins }, 200, `${b.on ? "Pinned" : "Unpinned"} ${u} on the daily labour list`);
  }

  // ── the whole workforce, for the People tab ──
  if (sub === "/people" && method === "GET") {
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const pinned = new Set(cfg.pins.map(lc));
    const people = P.all.map(u => { const e = P.effOf(u.username);
      return Object.assign({ username: u.username, name: u.name, role: u.role, employment: u.employment, payRule: cfg.payRules[u.username] || "door",
        pinned: pinned.has(lc(u.username)), fuel: fuelDefaultFor(cfg, u.username, e), rules: rulesOf(e), noRate: !e.rate },
        canMoney && e.rate ? { rate: e.rate } : {}); });
    return reply({ ok: true, people, canMoney });
  }

  // ── site picker search: known projects + incidents + sites (a stop is PICKED,
  //    never free text, so its time costs to a real project / store). ──
  if (sub === "/sites" && method === "GET") {
    const term = (q.get("q") || "").trim().slice(0, 80);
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
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const { days, suggestions } = await assembleDay(env, tid, dayStr, cfg, P);
    let bank = {}; try { bank = await bankHolidaysInRange(env, tid, dayStr, dayStr); } catch {}
    const wk = await weekStatus(env, tid, dayStr);
    return reply({ ok: true, date: dayStr, days: days.map(d => canMoney ? d : stripMoney(d)), suggestions,
      allUsers: P.all.map(u => ({ username: u.username, name: u.name, role: u.role })), canMoney,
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
    const payRule = (isDirector && PAY_RULES.includes(b.payRule)) ? b.payRule : ((existing && PAY_RULES.includes(existing.pay_rule) && existing.pay_rule) || cfg.payRules[username] || "door");
    const payload = cleanDay(b.day);
    payload.name = per.name; payload.role = per.role;
    await makeLinker(env, tid).link([payload.stops]);   // never save a stop with no site code / costing bucket
    const e = P.effOf(username);
    const missing = missingFor(payload, payRule, e);
    const wasMatched = existing && existing.status === "matched";
    let status, demoted = false;
    if (mode === "none") { status = "none"; payload.stops = []; payload.leftHome = ""; payload.gotHome = ""; }
    else if (mode === "confirm") {
      if (missing.length) return reply({ ok: false, error: "Can't confirm yet — this day still needs " + missing.join(", ") + ".", missing }, 400);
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
          await db.prepare("UPDATE labour_days SET data=?, updated_at=?, updated_by=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(copy), now, me, tid, m.id).run();
        }
      } catch {}
    }
    const out = finishDay(Object.assign({ id, day: dayStr, username, status, payRule, confirmedBy: cBy, confirmedAt: cAt, stored: true }, payload), cfg, P);
    const verb = mode === "confirm" ? "Confirmed" : mode === "none" ? "Marked as not worked:" : mode === "reopen" ? "Reopened" : (demoted ? "Edited (no longer complete — back to draft):" : "Saved a draft for");
    return reply({ ok: true, id, status, demoted, day: canMoney ? out : stripMoney(out) }, 200, `${verb} ${per.name} — ${niceDay(dayStr)}`);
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
    const leadDay = shapeDay(leadRow);
    const payRule = cfg.payRules[mate.username] || "door";
    const now = new Date().toISOString();
    // A mate rides in the lead's van: same sites + times, their own rate, NO second fuel.
    const payload = { stops: (leadDay.stops || []).map(s => Object.assign({}, s)), leftHome: leadDay.leftHome || "",
      gotHome: leadDay.gotHome || "", homeSrc: leadDay.homeSrc || "", homeLeg: Object.assign({}, leadDay.homeLeg || {}), fuel: "none",
      noLunch: !!leadDay.noLunch, matchTo: lead.username, name: mate.name, role: mate.role, signal: { kind: "matched" } };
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
  if (sub === "/month" && method === "GET") {
    const monthStr = q.get("month") || londonDay().slice(0, 7);
    const { first, last } = monthRange(monthStr);
    const { startIso } = dayWindowIso(first);
    const { endIso } = dayWindowIso(last);
    let srows = [], segRows = [], jobRows = [], slRows = [], leave = {};
    try { srows = (await db.prepare("SELECT day, username, status FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, first, last).all()).results || []; } catch {}
    try { segRows = (await db.prepare("SELECT username, started_at FROM job_time_segments WHERE tenant_id=? AND started_at>=? AND started_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
    try { jobRows = (await db.prepare("SELECT assigned_to, status, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<?").bind(tid, startIso, endIso).all()).results || []; } catch {}
    try { leave = await approvedLeaveInRange(env, tid, first, last); } catch {}
    if (env.SITELOG_DB) { try { slRows = (await env.SITELOG_DB.prepare("SELECT v.check_in_at, p.portal_username FROM visits v JOIN people p ON p.id=v.person_id WHERE v.check_in_at>=? AND v.check_in_at<? AND COALESCE(p.portal_username,'')<>'' AND (v.check_out_at IS NULL OR v.auto_checkout=1)").bind(naive(startIso), naive(endIso)).all()).results || []; } catch {} }
    const P = await loadPeople(env, tid);
    const map = {};
    const cell = d => (map[d] || (map[d] = { expected: new Set(), confirmed: new Set(), off: new Set(), none: new Set(), touched: new Set(), held: new Set() }));
    for (const r of srows) {
      const d = r.day; if (!d) continue;
      const k = lc(r.username); const g = cell(d);
      if (r.status === "off") { g.off.add(k); continue; }
      g.expected.add(k);
      if (PAID(r.status)) g.confirmed.add(k);
      else if (r.status === "none") g.none.add(k);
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
    for (const r of slRows) { const d = londonDateOf(r.check_in_at); const u = P.nameMap[normId(r.portal_username)]; if (d && u && d >= first && d <= last) { cell(d).expected.add(lc(u)); cell(d).held.add(lc(u)); } }
    for (const un of Object.keys(leave || {})) for (const d of Object.keys(leave[un] || {})) { if (map[d] && map[d].expected.has(lc(un)) && !map[d].confirmed.has(lc(un))) { map[d].off.add(lc(un)); } }
    const days = {};
    for (const d of Object.keys(map)) {
      const g = map[d];
      const resolved = k => g.confirmed.has(k) || g.none.has(k) || g.off.has(k);
      let outstanding = 0, held = 0;
      for (const k of g.expected) { if (resolved(k)) continue; if (g.held.has(k) && !g.touched.has(k)) held++; else outstanding++; }
      const expected = [...g.expected].filter(k => !g.none.has(k) && !g.off.has(k)).length;
      days[d] = { expected, confirmed: g.confirmed.size, off: g.off.size, none: g.none.size, held, outstanding };
    }
    return reply({ ok: true, month: monthStr, days, canMoney });
  }

  // ── weekly sheet ──
  // Directors: the live sheet (with pay) + approve. The office: the same sheet
  // WITHOUT money while it's open, and the approved (frozen) sheet — with pay,
  // which is what they need to run payroll — once a director has approved it.
  if (sub === "/week" && method === "GET") {
    const weekStart = mondayOf(DATE_RE.test(q.get("week") || "") ? q.get("week") : londonDay());
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const days = weekDays(weekStart);
    const live = Object.assign({ days }, await buildSheet(env, tid, days[0], days[6], cfg, P));
    const wk = await db.prepare("SELECT * FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, weekStart).first();
    const status = wk ? wk.status : "open";
    const frozen = wk ? safeParse(wk.data) : null;
    const drift = !!(frozen && frozen.sheet && fingerprint(frozen) !== fingerprint(live));
    let office = [];
    try { const { officeWeekSummary } = await import("./office.js"); office = ((await officeWeekSummary(env, tid, weekStart)).users || []).map(u => ({ username: u.username, name: u.name, clocked: u.total || 0, leave: u.holidayTotal || 0, paid: u.paidTotal || 0, open: !!u.open })); } catch {}
    return reply({ ok: true, weekStart, status, live: canMoney ? live : stripSheetMoney(live), frozen: status === "open" ? null : frozen, drift, office, canMoney,
      approvedBy: wk ? wk.approved_by : null, approvedAt: wk ? wk.approved_at : null, runBy: wk ? wk.run_by : null, runAt: wk ? wk.run_at : null });
  }
  if (sub === "/week/approve" && method === "POST") {
    if (!isDirector) return error("Directors only", 403, env, request);
    const b = await readBody();
    const weekStart = mondayOf(DATE_RE.test(b.week || "") ? b.week : londonDay());
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const days = weekDays(weekStart);
    // The sheet that gets frozen is rebuilt HERE from the confirmed days — never
    // whatever a (possibly stale) browser tab sends.
    const sheet = Object.assign({ days }, await buildSheet(env, tid, days[0], days[6], cfg, P));
    const now = new Date().toISOString();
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
    return reply({ ok: true, weekStart, status: "approved", notified }, 200, `Approved the payroll sheet for the week of ${niceDay(weekStart)}`);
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
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const agg = await buildSheet(env, tid, from, to, cfg, P);
    return reply({ ok: true, from, to, people: agg.sheet, totals: agg.totals });
  }

  // ── job costing (director) — confirmed labour per site + category over a range ──
  if (sub === "/costing" && method === "GET") {
    if (!canMoney) return error("Directors only", 403, env, request);
    const mr = monthRange(londonDay().slice(0, 7));
    const { from, to, tooWide } = rangeOf([mr.first, mr.last]);
    if (tooWide) return error("Range too wide — pick 92 days or fewer.", 400, env, request);
    const cfg = await getCfg(env, tid); const P = await loadPeople(env, tid);
    const rows = (await db.prepare("SELECT * FROM labour_days WHERE tenant_id=? AND day>=? AND day<=?").bind(tid, from, to).all()).results || [];
    return reply({ ok: true, from, to, ...buildCosting(rows, cfg, P) });
  }

  return error("Not found: " + sub, 404, env, request);
}

// Exposed for worker/tools/test-labour.mjs.
export const __test = { computeDay, missingFor, warnFor, buildCosting, workCatFor, prevWorkingDay, NO_EFF };
