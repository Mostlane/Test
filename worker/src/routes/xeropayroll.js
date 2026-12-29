// Xero payroll feed — approved hours → Xero Payroll timesheets.  Mounted at /xero-payroll.
//
// WHAT THIS IS (28 Dec 2026 — built switched OFF):
//   Once the directors approve a week in Daily Labour, the hours of the people
//   on the PAYROLL (employed, paid by the hour, paid weekly) can be written into
//   Xero Payroll as timesheets — one per person per Xero pay week, a line per
//   day per pay item (normal hours, overtime, and any paid leave that has been
//   given a Xero pay item). Xero's pay run then picks approved timesheets up by
//   itself. The portal NEVER posts a pay run, pays anyone or files with HMRC —
//   whoever runs payroll still checks and posts the pay run in Xero.
//
//   It sends HOURS only. Xero holds each person's pay rate; the portal's own
//   rate (engineers only) is compared and a difference is flagged, never sent.
//
// WHO IS SENT:  only people a director has LINKED to their Xero employee record
//   and ticked. Self-employed people are never sent from here — their invoice
//   already reaches Xero as a bill (portal invoice → accounts@ → Briefcase).
//   "Additional people" and anyone "not paid by us" are never sent.
//
// SWITCHES (app_config `xero:payroll:<tid>`, Full Access only):
//   enabled   — the master switch. OFF = nothing can reach Xero, by any route.
//   autoSend  — send by itself when a week is approved (else a director presses Send).
//   approve   — approve the timesheet in Xero (else leave it there as a draft).
//
// SAFETY:
//   · the source is the FROZEN approved sheet (labour_week.data), never live figures;
//   · a timesheet already in a posted pay run ("Completed") is never touched;
//   · a timesheet in Xero that the portal didn't create is never replaced without
//     a director saying so (and never by the automatic send);
//   · every Xero pay week is sent whole — if it straddles two portal weeks it
//     waits until both are approved;
//   · the Xero employee list is cut down to id + name + pay calendar before it
//     is used — dates of birth, addresses and NI numbers are never kept or shown.
import { json, error } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { tenantDB } from "../lib/tenantdb.js";
import { onceMigration } from "../lib/once.js";
import { xeroConfigured, xeroToken, xeroFetch, xeroList, XERO_SCOPE } from "../lib/xero.js";
import { bankHolidaysInRange } from "./holidays.js";
import { feedInfo } from "./labour.js";

const CFG_KEY = tid => `xero:payroll:${tid}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERIOD_DAYS = { Weekly: 7, Fortnightly: 14, FourWeekly: 28 };
const lc = s => String(s || "").toLowerCase();
const safeParse = s => { try { return JSON.parse(s); } catch { return null; } };
const addDays = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diffDays = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
const mondayOf = d => { const x = new Date(d + "T12:00:00Z"); const w = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - w); return x.toISOString().slice(0, 10); };
const isWeekend = d => { const w = new Date(d + "T12:00:00Z").getUTCDay(); return w === 0 || w === 6; };
const londonDay = (d = new Date()) => { const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d); return p; };
const niceDay = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const hm = h => { const m = Math.round((Number(h) || 0) * 60); return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m"; };
const day10 = v => String(v || "").slice(0, 10);

const DEFAULT_CFG = { enabled: false, autoSend: false, approve: true, decimals: 2, people: {}, rates: { ordinary: "", overtime: "", holiday: "", bank: "", leave: "", abs: {} }, scope: "" };

async function ensure__raw(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS xero_timesheets (
    id TEXT PRIMARY KEY, tenant_id INTEGER, username TEXT, employee_id TEXT,
    period_start TEXT, period_end TEXT, timesheet_id TEXT, status TEXT,
    hash TEXT, lines TEXT, hours REAL, week TEXT,
    sent_at TEXT, sent_by TEXT, error TEXT )`).run();
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_xero_ts_period ON xero_timesheets (tenant_id, period_start)").run(); } catch {}
}
const ensure = onceMigration(ensure__raw);

async function getCfg(env, tid) {
  const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, CFG_KEY(tid)).first();
  const st = (row && row.value && safeParse(row.value)) || {};
  const cfg = Object.assign({}, DEFAULT_CFG, st);
  cfg.enabled = st.enabled === true; cfg.autoSend = st.autoSend === true; cfg.approve = st.approve !== false;
  cfg.decimals = [2, 3, 4].includes(Number(st.decimals)) ? Number(st.decimals) : 2;
  cfg.people = (st.people && typeof st.people === "object") ? st.people : {};
  const r = (st.rates && typeof st.rates === "object") ? st.rates : {};
  cfg.rates = { ordinary: r.ordinary || "", overtime: r.overtime || "", holiday: r.holiday || "", bank: r.bank || "", leave: r.leave || "", abs: (r.abs && typeof r.abs === "object") ? r.abs : {} };
  cfg.scope = typeof st.scope === "string" ? st.scope.trim() : "";
  return cfg;
}
async function saveCfg(env, tid, cfg) {
  await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, CFG_KEY(tid), JSON.stringify(cfg)).run();
  return cfg;
}
const scopeOf = cfg => cfg.scope || XERO_SCOPE;

// ── the portal's side: who could be on the payroll ──────────────────────────
// Active, employed (not self-employed), not a client login. Whether they ARE
// sent is the director's tick — a salaried director is simply never linked.
async function portalPeople(env, tid) {
  const rows = (await tenantDB(env, tid).prepare("SELECT username, first_name, last_name, status, employment_type, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  const out = [];
  for (const r of rows) {
    const prof = safeParse(r.profile || "{}") || {};
    if (prof.staffType === "client" || lc(r.status || "active") === "disabled") continue;
    if (/self/i.test(String(r.employment_type || ""))) continue;
    out.push({ username: r.username, name: [r.first_name, r.last_name].filter(Boolean).join(" ") || r.username, group: prof.staffType === "office" ? "Office" : "Field" });
  }
  return out.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

// ── Xero's side: employees, pay items, pay calendars ────────────────────────
const LIST_MEMO = new Map();   // values only, 5 min
async function xeroLists(env, cfg, fresh) {
  if (!xeroConfigured(env)) return { ok: false, error: "Xero isn't connected yet.", employees: [], rates: [], calendars: [] };
  const key = String(env.XERO_CLIENT_ID);
  const m = LIST_MEMO.get(key);
  if (!fresh && m && Date.now() - m.at < 300000) return m.v;
  const scope = scopeOf(cfg);
  const [e, r, c] = [await xeroList(env, "/Employees", "employees", { scope }), await xeroList(env, "/EarningsRates", "earningsRates", { scope }), await xeroList(env, "/PayRunCalendars", "payRunCalendars", { scope })];
  const bad = [e, r, c].find(x => !x.ok);
  if (bad) return { ok: false, error: bad.error, employees: [], rates: [], calendars: [] };
  const today = londonDay();
  const v = { ok: true, error: "",
    // ONLY id, name, pay calendar and whether they have left are kept.
    employees: e.items.map(x => ({ id: String(x.employeeID || ""), name: [x.firstName, x.lastName].filter(Boolean).join(" ").trim(), calendarId: String(x.payrollCalendarID || ""),
      left: !!(x.endDate && day10(x.endDate) < today) })).filter(x => x.id).sort((a, b) => a.name.localeCompare(b.name)),
    rates: r.items.filter(x => x.currentRecord !== false).map(x => ({ id: String(x.earningsRateID || ""), name: String(x.name || ""), type: String(x.earningsType || ""), rateType: String(x.rateType || ""),
      multiple: x.multipleOfOrdinaryEarningsRate != null ? Number(x.multipleOfOrdinaryEarningsRate) : null, units: String(x.typeOfUnits || "") })).filter(x => x.id).sort((a, b) => a.name.localeCompare(b.name)),
    calendars: c.items.map(x => ({ id: String(x.payrollCalendarID || ""), name: String(x.name || ""), type: String(x.calendarType || ""), start: day10(x.periodStartDate) })).filter(x => x.id) };
  if (!(env && env.__xeroNoMemo)) LIST_MEMO.set(key, { at: Date.now(), v });
  return v;
}
async function connection(env, cfg) {
  if (!xeroConfigured(env)) return { configured: false, ok: false, org: "", error: "" };
  try { const t = await xeroToken(env, { scope: scopeOf(cfg) }); return { configured: true, ok: true, org: t.tenantName || "", error: "" }; }
  catch (e) { return { configured: true, ok: false, org: "", error: String(e && e.message || e) }; }
}

// The Xero pay period(s) that touch a portal week. Pay periods are whole blocks
// of 7 / 14 / 28 days counted from the calendar's start date.
export function periodsFor(cal, weekStart) {
  const len = cal && PERIOD_DAYS[cal.type];
  if (!len || !DATE_RE.test((cal && cal.start) || "")) return null;
  const startOf = d => addDays(cal.start, Math.floor(diffDays(cal.start, d) / len) * len);
  const out = [], seen = new Set();
  for (const d of [weekStart, addDays(weekStart, 6)]) {
    const s = startOf(d); if (seen.has(s)) continue;
    seen.add(s); out.push({ start: s, end: addDays(s, len - 1) });
  }
  return out;
}

// ── the approved (frozen) week ──────────────────────────────────────────────
async function frozenWeek(env, tid, monday, cache) {
  if (cache.has(monday)) return cache.get(monday);
  const row = await tenantDB(env, tid).prepare("SELECT status, data, approved_by, approved_at FROM labour_week WHERE tenant_id=? AND id=?").bind(tid, monday).first();
  const v = (row && row.status && row.status !== "open") ? { status: row.status, sheet: safeParse(row.data) || {}, approvedBy: row.approved_by || "", approvedAt: row.approved_at || "" } : null;
  cache.set(monday, v);
  return v;
}
// Where a person's days are in an approved sheet: an engineer's row, or the office clock.
function sourceIn(sheet, key) {
  const field = ((sheet && sheet.sheet) || []).find(p => lc(p.username) === key) || null;
  const office = ((sheet && Array.isArray(sheet.office)) ? sheet.office : []).find(o => lc(o.username) === key) || null;
  return { field, office };
}

// One day of one person, as pay items: [{ kind, label, hours }] + things said
// in words that are NOT sent ([text]). kind = ordinary | overtime | holiday |
// bank | leave | abs:<reason id>.
function dayItems(src, date, bank, absTypes) {
  const items = [], notes = [];
  const f = src.field, o = src.office;
  const pd = f && f.perDay ? f.perDay[date] : null;
  if (pd) {
    if (pd.status === "ok" || pd.status === "matched") {
      if (f.rateType === "day") notes.push(`${niceDay(date)}: paid by the day in the portal — can't go to Xero as hours.`);
      else if (pd.paidMins == null) notes.push(`${niceDay(date)}: the paid hours weren't worked out — check the day.`);
      else {
        const ot = Math.max(0, Number(pd.otMins) || 0), ord = Math.max(0, (Number(pd.paidMins) || 0) - ot);
        if (ord > 0) items.push({ kind: "ordinary", label: "Normal hours", hours: ord / 60 });
        if (ot > 0) items.push({ kind: "overtime", label: "Overtime", hours: ot / 60 });
      }
      // Half the day worked, half booked off.
      if (Number(pd.halfHours) > 0) items.push({ kind: pd.halfBank ? "bank" : /holiday/i.test(pd.halfLeave || "") ? "holiday" : "leave", label: (pd.halfLeave || "Leave") + " (half day)", hours: Number(pd.halfHours) });
      else if (pd.halfLeave && pd.halfHours == null) notes.push(`${niceDay(date)}: ${pd.halfLeave} (half day) — the paid hours were never entered, so nothing is sent.`);
      if (Number(pd.fuel) > 0) notes.push(`${niceDay(date)}: mileage £${Number(pd.fuel).toFixed(2)} is not sent — add it to the pay run in Xero.`);
      // Price work is an agreed price, not hours — only hours go to Xero.
      if (Number(pd.priceN) > 0) notes.push(`${niceDay(date)}: price work £${Number(pd.price || 0).toFixed(2)} is not sent (it isn't hours) — add it to the pay run in Xero.`);
    } else if (pd.status === "off") {
      const isBank = pd.bank === true || !!(bank[date] && bank[date].label === pd.leave);
      const label = pd.leave || "Leave";
      if (!isBank && /unpaid/i.test(label)) notes.push(`${niceDay(date)}: ${label} — not paid, nothing sent.`);
      else if (pd.hours == null) notes.push(`${niceDay(date)}: ${label} — the paid hours were never entered, so nothing is sent.`);
      else if (Number(pd.hours) > 0) items.push({ kind: isBank ? "bank" : /holiday/i.test(label) ? "holiday" : "leave", label: isBank ? "Bank holiday (" + label + ")" : label, hours: Number(pd.hours) });
    } else if (pd.status === "none") {
      if (pd.absence) {
        const id = pd.absenceId || ((absTypes || []).find(a => a.label === pd.absence) || {}).id || lc(pd.absence).replace(/[^a-z0-9]+/g, "");
        if (pd.paid && Number(pd.hours) > 0) items.push({ kind: "abs:" + id, label: pd.absence, hours: Number(pd.hours) });
        else if (pd.paid) notes.push(`${niceDay(date)}: ${pd.absence} — the paid hours were never entered, so nothing is sent.`);
        else notes.push(`${niceDay(date)}: ${pd.absence} — not paid, nothing sent.`);
      }
    } else notes.push(`${niceDay(date)}: this day was still a draft when the week was approved — nothing sent.`);
  }
  if (o) {
    const secs = Number((o.days || {})[date]) || 0;
    if (secs > 0) items.push({ kind: "ordinary", label: "Normal hours", hours: secs / 3600 });
    const h = (o.holidays || {})[date];
    if (h) {
      const label = h.type || "Holiday";
      if (h.bank && !h.notUsual && Number(h.seconds) > 0) items.push({ kind: "bank", label: "Bank holiday (" + label + ")", hours: Number(h.seconds) / 3600 });
      else if (h.bank) { if (h.notUsual && !secs) notes.push(`${niceDay(date)}: ${label} — not one of their normal working days, nothing sent.`); }
      else if (!h.paid || !(Number(h.seconds) > 0)) notes.push(`${niceDay(date)}: ${label} — not paid, nothing sent.`);
      else items.push({ kind: /holiday/i.test(label) ? "holiday" : "leave", label: label + (h.half ? " (half day)" : ""), hours: Number(h.seconds) / 3600 });
    } else if (bank[date] && !secs && !isWeekend(date) && !pd)
      notes.push(`${niceDay(date)}: ${bank[date].label} — a bank holiday isn't in the office hours that were approved. Add it in Xero if it is paid.`);
  }
  return { items, notes };
}
const rateIdFor = (cfg, kind) => kind.startsWith("abs:") ? (cfg.rates.abs[kind.slice(4)] || "") : (cfg.rates[kind] || "");
const roundTo = (n, dp) => { const f = Math.pow(10, dp); return Math.round(n * f) / f; };
const canon = (lines, dp) => lines.map(l => `${day10(l.date)}|${lc(l.earningsRateID)}|${Number(l.numberOfUnits).toFixed(dp)}`).sort().join(";");

const WAGE_MEMO = new Map();   // values only, 10 min
async function xeroWage(env, cfg, employeeId) {
  const m = WAGE_MEMO.get(employeeId);
  if (m && Date.now() - m.at < 600000) return m.v;
  const r = await xeroFetch(env, `/Employees/${employeeId}/SalaryAndWages`, { scope: scopeOf(cfg) });
  let v = null;
  if (r.ok) {
    const list = (r.data && r.data.salaryAndWages) || [];
    const a = list.find(x => x.status === "Active") || list[0] || null;
    if (a) v = { rate: a.ratePerUnit != null ? Number(a.ratePerUnit) : null, type: String(a.paymentType || ""), rateId: String(a.earningsRateID || "") };
  }
  if (!(env && env.__xeroNoMemo)) WAGE_MEMO.set(employeeId, { at: Date.now(), v });
  return v;
}

// ── what would go to Xero for one approved week ─────────────────────────────
// Works with NO Xero connection too (then the pay week is taken as the portal's
// Monday–Sunday and nothing is checked against Xero) — so it can be read and
// understood before anything is connected or switched on.
async function buildPreview(env, tid, weekStart, opts = {}) {
  const cfg = opts.cfg || await getCfg(env, tid);
  const info = await feedInfo(env, tid);
  const cache = new Map();
  const wk = await frozenWeek(env, tid, weekStart, cache);
  const officeEntered = !!info.officeEntryFrom && weekStart >= info.officeEntryFrom;
  const conn = opts.offline ? { configured: xeroConfigured(env), ok: false, org: "", error: "" } : await connection(env, cfg);
  const base = { ok: true, week: weekStart, weekEnd: addDays(weekStart, 6), weekStatus: wk ? wk.status : "open", approvedBy: wk ? wk.approvedBy : "", approvedAt: wk ? wk.approvedAt : "",
    officeEntered, officeEntryFrom: info.officeEntryFrom, enabled: cfg.enabled, autoSend: cfg.autoSend, approve: cfg.approve,
    configured: conn.configured, connected: conn.ok, org: conn.org, connectionError: conn.error, people: [], unlinked: [], summary: { send: 0, same: 0, waiting: 0, problems: 0, byHand: 0, hours: 0 } };
  if (!officeEntered) { base.reason = info.officeEntryFrom ? "Hours for that week weren't entered by the office in Daily Labour, so there is nothing to send." : "The office-entry start week hasn't been set in Daily Labour yet."; return base; }
  if (!wk) { base.reason = "That week hasn't been approved yet. Only approved hours can go to Xero."; return base; }

  let lists = { ok: false, error: "", employees: [], rates: [], calendars: [] };
  if (conn.ok) { lists = await xeroLists(env, cfg, !!opts.fresh); if (!lists.ok) { base.connected = false; base.connectionError = lists.error; } }
  const live = conn.ok && lists.ok;
  const rateName = id => { const r = lists.rates.find(x => lc(x.id) === lc(id)); return r ? r.name : ""; };
  const bank = await bankHolidaysInRange(env, tid, addDays(weekStart, -28), addDays(weekStart, 34));
  const people = await portalPeople(env, tid);
  const logs = new Map(((await tenantDB(env, tid).prepare("SELECT * FROM xero_timesheets WHERE tenant_id=? AND period_end>=? AND period_start<=?").bind(tid, addDays(weekStart, -28), addDays(weekStart, 34)).all()).results || []).map(r => [r.id, r]));

  // Everyone on the approved sheet who is employed and has something on it.
  const onSheet = new Set();
  for (const p of (wk.sheet.sheet || [])) if (p.employment === "Employed" && (p.worked || p.leaveHours || p.absDays)) onSheet.add(lc(p.username));
  for (const o of (Array.isArray(wk.sheet.office) ? wk.sheet.office : [])) if ((o.paid || 0) > 0) onSheet.add(lc(o.username));

  // One person's lines for one pay week, from the approved sheet(s) that cover it.
  // `lines` is everything on the sheet for those days (what is sent AND what
  // isn't, with why); `payload` is exactly what Xero would be given.
  const collect = async (key, pr) => {
    const R = { lines: [], payload: [], notes: [], hours: 0, waiting: "", early: false, byHand: 0, noOrdinary: false };
    const merged = new Map();
    for (let d = pr.start; d <= pr.end; d = addDays(d, 1)) {
      const mon = mondayOf(d);
      if (mon < info.officeEntryFrom) { R.early = true; continue; }
      const w = mon === weekStart ? wk : await frozenWeek(env, tid, mon, cache);
      if (!w) { if (!R.waiting) R.waiting = mon; continue; }
      const di = dayItems(sourceIn(w.sheet, key), d, bank, info.absenceTypes);
      for (const n of di.notes) R.notes.push(n);
      for (const it of di.items) {
        const rid = rateIdFor(cfg, it.kind);
        const gone = !!(rid && live && !rateName(rid));
        if (!rid || gone) {
          if (it.kind === "ordinary") R.noOrdinary = true; else R.byHand++;
          R.lines.push({ date: d, kind: it.kind, label: it.label, hours: roundTo(it.hours, cfg.decimals), item: "", send: false,
            why: gone ? "the Xero pay item chosen no longer exists" : it.kind === "ordinary" ? "no Xero pay item chosen for normal hours yet" : "no Xero pay item chosen — add it to the pay run in Xero" });
          continue;
        }
        const k = d + "|" + lc(rid), m = merged.get(k);
        if (m) { m.hours += it.hours; if (!m.label.includes(it.label)) m.label += " + " + it.label; }
        else merged.set(k, { date: d, kind: it.kind, label: it.label, hours: it.hours, rateId: rid });
      }
    }
    for (const m of merged.values()) {
      const units = roundTo(m.hours, cfg.decimals); if (!(units > 0)) continue;
      R.lines.push({ date: m.date, kind: m.kind, label: m.label, hours: units, item: live ? rateName(m.rateId) : "", send: true, why: "" });
      R.payload.push({ date: m.date, earningsRateID: m.rateId, numberOfUnits: units });
      R.hours += units;
    }
    const order = { ordinary: 0, overtime: 1 };
    R.lines.sort((x, y) => x.date.localeCompare(y.date) || ((order[x.kind] ?? 2) - (order[y.kind] ?? 2)) || x.label.localeCompare(y.label));
    R.hours = roundTo(R.hours, cfg.decimals);
    return R;
  };
  const tally = P => {
    if (P.state === "new" || P.state === "change" || P.state === "remove" || P.state === "unchecked" || P.state === "approve") base.summary.send++;
    else if (P.state === "same" || P.state === "paid") base.summary.same++;
    else if (P.state === "waiting") base.summary.waiting++;
    else if (P.state === "blocked" || P.state === "foreign") base.summary.problems++;
    else if (P.state === "unlinked") base.summary.unlinked = (base.summary.unlinked || 0) + 1;
    base.summary.byHand += P.byHand || 0;
    if (P.state !== "unlinked") base.summary.hours = roundTo(base.summary.hours + P.hours, 2);
  };

  for (const per of people) {
    const key = lc(per.username), link = cfg.people[key] || null;
    const linked = !!(link && link.employeeId), include = linked && link.include !== false;
    if (!onSheet.has(key) && !include) continue;
    if (opts.only && !opts.only.has(key)) continue;
    const out = { username: per.username, name: per.name, group: per.group, linked, include, employee: null, periods: [], warnings: [], problem: "" };
    const src0 = sourceIn(wk.sheet, key);
    if (!include) {
      // On the approved sheet but not linked to Xero: shown, never sent.
      if (opts.sending) continue;
      const pr = { start: weekStart, end: addDays(weekStart, 6) };
      const R = await collect(key, pr);
      const P = { start: pr.start, end: pr.end, state: "unlinked", stateText: linked ? "Linked but switched off for the feed — nothing is sent for them." : "Not linked to a Xero employee yet — nothing is sent for them.",
        lines: R.lines, notes: R.notes, hours: roundTo(R.lines.reduce((s2, l) => s2 + l.hours, 0), cfg.decimals), byHand: 0, payload: [], xero: null, sent: null };
      tally(P); out.periods.push(P); base.people.push(out); base.unlinked.push({ username: per.username, name: per.name, group: per.group, linked });
      continue;
    }
    const emp = live ? lists.employees.find(e => lc(e.id) === lc(link.employeeId)) : null;
    out.employee = { id: link.employeeId, name: emp ? emp.name : (link.name || "") };
    let periods = [{ start: weekStart, end: addDays(weekStart, 6) }], calendarId = "";
    if (live) {
      if (!emp) out.problem = "Their Xero employee record can't be found any more — link them again.";
      else if (emp.left) out.problem = "Xero shows this person as having left.";
      else {
        const cal = lists.calendars.find(c => lc(c.id) === lc(emp.calendarId));
        calendarId = emp.calendarId;
        if (!cal) out.problem = "They have no pay calendar in Xero.";
        else { const ps = periodsFor(cal, weekStart); if (!ps) out.problem = `Their Xero pay calendar is ${cal.type || "not weekly"} — only weekly, fortnightly and four-weekly pay can be sent.`; else periods = ps; }
      }
    } else out.warnings.push("Not checked against Xero (not connected) — the pay week is taken as Monday to Sunday.");
    if (src0.field && src0.field.noCost) out.problem = out.problem || "Marked \"not paid by us\" in Daily Labour — not sent.";
    if (!cfg.rates.ordinary) out.problem = out.problem || "No Xero pay item has been chosen for normal hours.";
    else if (live && !rateName(cfg.rates.ordinary)) out.problem = out.problem || "The Xero pay item chosen for normal hours no longer exists.";

    // Receipts are paid back with the wages, but they aren't hours: nothing is sent for them.
    if (src0.field && Number(src0.field.expenses) > 0) out.warnings.push(`Receipts of £${Number(src0.field.expenses).toFixed(2)} are to be paid back this week — they are not sent to Xero. Add them to the pay run in Xero as an expense reimbursement.`);
    if (src0.field && src0.office && (src0.field.worked || 0) > 0 && (src0.office.clocked || 0) > 0) out.warnings.push("They have hours on BOTH the engineers' sheet and the office clock this week — both are sent. Check they aren't the same hours.");
    if (src0.office && src0.office.awaiting > 0) out.warnings.push("An office finish time was filled in automatically and never confirmed by them.");
    if (src0.office && src0.office.open) out.warnings.push("Their office clock was still running when the week was approved — that day's hours aren't counted.");

    // Their pay rate: the portal's (engineers) against Xero's.
    if (live && emp && !out.problem) {
      const wage = await xeroWage(env, cfg, emp.id);
      if (wage && wage.type === "Salary") out.warnings.push("Xero has this person on a SALARY — timesheet hours may not change their pay.");
      const f = src0.field;
      if (wage && wage.rate != null && f && f.rateType !== "day" && Number(f.rate) > 0 && Math.abs(Number(f.rate) - wage.rate) > 0.005)
        out.warnings.push(`Pay rate differs: the portal has £${Number(f.rate).toFixed(2)} an hour, Xero has £${wage.rate.toFixed(2)}. Xero's rate is what they are paid; the portal's is what job costs use.`);
      if (f && f.otMins > 0 && cfg.rates.overtime) {
        const ot = lists.rates.find(x => lc(x.id) === lc(cfg.rates.overtime));
        if (ot && ot.multiple != null && Number(f.otMult) > 0 && Math.abs(ot.multiple - Number(f.otMult)) > 0.001)
          out.warnings.push(`Overtime differs: the portal pays ×${Number(f.otMult)}, the Xero pay item "${ot.name}" pays ×${ot.multiple}.`);
      }
    }

    for (const pr of periods) {
      const R = await collect(key, pr);
      const P = { start: pr.start, end: pr.end, state: "none", stateText: "", lines: R.lines, notes: R.notes, hours: R.hours, byHand: R.byHand, payload: R.payload, xero: null,
        id: `${tid}:${lc(link.employeeId)}:${pr.start}`, calendarId };
      const want = canon(P.payload, cfg.decimals);
      const log = logs.get(P.id) || null;
      P.sent = log ? { at: log.sent_at || "", by: log.sent_by || "", status: log.status || "", error: log.error || "" } : null;

      if (out.problem) { P.state = "blocked"; P.stateText = out.problem; }
      else if (R.early) { P.state = "blocked"; P.stateText = `This Xero pay week starts before the office began entering hours (${niceDay(info.officeEntryFrom)}) — do this one in Xero by hand.`; }
      else if (R.waiting) { P.state = "waiting"; P.stateText = `Waiting for the week of ${niceDay(R.waiting)} to be approved — Xero's pay week (${niceDay(pr.start)} to ${niceDay(pr.end)}) runs across two portal weeks.`; }
      else if (!live) { P.state = P.payload.length ? "unchecked" : "none"; P.stateText = P.payload.length ? "Ready — not checked against Xero." : "Nothing to send."; }
      else {
        // Is there already a timesheet in Xero for this person and pay week?
        const found = await xeroFetch(env, `/Timesheets?filter=employeeId==${emp.id}&startDate=${pr.start}&endDate=${pr.end}`, { scope: scopeOf(cfg) });
        if (!found.ok) { P.state = "blocked"; P.stateText = "Couldn't check Xero for an existing timesheet: " + found.error; }
        else {
          const ex = ((found.data && found.data.timesheets) || []).find(t => day10(t.startDate) === pr.start && day10(t.endDate) === pr.end && lc(t.employeeID) === lc(emp.id)) || null;
          let exLines = [], readOk = true;
          if (ex) {
            // The list doesn't promise to carry the lines — read the timesheet itself.
            const one = await xeroFetch(env, `/Timesheets/${ex.timesheetID}`, { scope: scopeOf(cfg) });
            readOk = one.ok;
            exLines = (one.ok && one.data && one.data.timesheet && one.data.timesheet.timesheetLines) || [];
            const ours = !!(log && log.timesheet_id && lc(log.timesheet_id) === lc(ex.timesheetID));
            P.xero = { id: String(ex.timesheetID), status: String(ex.status || ""), ours, hours: roundTo(exLines.reduce((s2, l) => s2 + (Number(l.numberOfUnits) || 0), 0), 2) };
          }
          const same = ex && readOk && canon(exLines, cfg.decimals) === want;
          if (ex && !readOk) { P.state = "blocked"; P.stateText = "Couldn't read the timesheet Xero already has for this week."; }
          else if (!ex) { P.state = P.payload.length ? "new" : "none"; P.stateText = P.payload.length ? "Ready to send." : "Nothing to send."; }
          else if (ex.status === "Completed") { P.state = same ? "paid" : "blocked"; P.stateText = same ? "Already in a pay run in Xero — nothing to do." : "Xero has already paid this week with different hours (" + hm(P.xero.hours) + "). It can't be changed from here — correct it in the next pay run."; }
          else if (same && ex.status === "Draft" && P.xero.ours && cfg.approve) { P.state = "approve"; P.stateText = "In Xero as a draft — sending approves it there."; }
          else if (same) { P.state = "same"; P.stateText = "Already in Xero" + (ex.status === "Draft" ? " as a draft" : "") + " — nothing to do."; }
          else if (!P.payload.length) { P.state = P.xero.ours ? "remove" : "foreign"; P.stateText = P.xero.ours ? "The hours sent earlier have been taken off the approved sheet — the timesheet will be removed from Xero." : "Xero has a timesheet for this week (" + hm(P.xero.hours) + ") that the portal didn't make, and the approved sheet has no hours for them."; }
          else if (P.xero.ours) { P.state = "change"; P.stateText = "The approved hours have changed since they were sent — the timesheet in Xero will be replaced."; }
          else { P.state = "foreign"; P.stateText = "Xero already has a timesheet for this week (" + hm(P.xero.hours) + ") that the portal didn't make. Sending replaces it — you'll be asked first."; }
        }
      }
      tally(P);
      out.periods.push(P);
    }
    base.people.push(out);
  }
  return base;
}
const stripPayload = pv => { for (const p of pv.people) for (const pr of p.periods) { delete pr.payload; delete pr.calendarId; delete pr.id; } return pv; };

// ── send (only ever with the master switch ON) ──────────────────────────────
async function sendWeek(env, tid, weekStart, by, opts = {}) {
  const cfg = await getCfg(env, tid);
  if (!cfg.enabled) return { ok: false, error: "The Xero payroll feed is switched off." };
  const pv = await buildPreview(env, tid, weekStart, { cfg, only: opts.only || null, fresh: true, sending: true });
  if (pv.reason) return { ok: false, error: pv.reason };
  if (!pv.connected) return { ok: false, error: pv.connectionError || "Xero isn't connected." };
  const db = tenantDB(env, tid), scope = scopeOf(cfg), now = new Date().toISOString();
  const draft = opts.draft === true || cfg.approve === false;
  const results = [];
  const record = async (per, P, status, timesheetId, err) => {
    await db.prepare(`INSERT INTO xero_timesheets (id,tenant_id,username,employee_id,period_start,period_end,timesheet_id,status,hash,lines,hours,week,sent_at,sent_by,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET username=excluded.username, timesheet_id=excluded.timesheet_id, status=excluded.status, hash=excluded.hash, lines=excluded.lines,
        hours=excluded.hours, week=excluded.week, sent_at=excluded.sent_at, sent_by=excluded.sent_by, error=excluded.error`)
      .bind(P.id, tid, per.username, per.employee.id, P.start, P.end, timesheetId || null, status, canon(P.payload, cfg.decimals), JSON.stringify(P.lines), P.hours, weekStart, now, by, err || null).run();
  };
  for (const per of pv.people) {
    for (const P of per.periods) {
      const r = { username: per.username, name: per.name, start: P.start, end: P.end, hours: P.hours, outcome: "", text: "" };
      if (P.state === "same" || P.state === "paid" || P.state === "none") { r.outcome = "nothing"; r.text = P.stateText; results.push(r); continue; }
      if (P.state === "waiting") { r.outcome = "waiting"; r.text = P.stateText; results.push(r); continue; }
      if (P.state === "approve") {
        // The same hours are already there as a draft the portal sent earlier.
        if (draft) { r.outcome = "nothing"; r.text = "Already in Xero as a draft — nothing to do."; results.push(r); continue; }
        const ap = await xeroFetch(env, `/Timesheets/${P.xero.id}/Approve`, { method: "POST", scope });
        if (ap.ok) { r.outcome = "sent"; r.text = "It was in Xero as a draft — now approved there."; await record(per, P, "sent", P.xero.id, ""); }
        else { r.outcome = "problem"; r.text = "Couldn't approve the draft in Xero: " + ap.error; }
        results.push(r); continue;
      }
      if (P.state === "blocked") { r.outcome = "problem"; r.text = P.stateText; results.push(r); continue; }
      if (P.state === "foreign" && opts.replace !== true) { r.outcome = "ask"; r.text = P.stateText; results.push(r); continue; }
      // new | change | remove | foreign (with a director's say-so)
      let fail = "";
      if (P.xero) {
        if (P.xero.status === "Approved") { const rv = await xeroFetch(env, `/Timesheets/${P.xero.id}/RevertToDraft`, { method: "POST", scope }); if (!rv.ok) fail = "Couldn't re-open the timesheet in Xero: " + rv.error; }
        if (!fail) { const del = await xeroFetch(env, `/Timesheets/${P.xero.id}`, { method: "DELETE", scope }); if (!del.ok) fail = "Couldn't replace the timesheet in Xero: " + del.error; }
      }
      let newId = "";
      if (!fail && P.payload.length) {
        const mk = await xeroFetch(env, "/Timesheets", { method: "POST", scope, idem: crypto.randomUUID(),
          body: { payrollCalendarID: P.calendarId, employeeID: per.employee.id, startDate: P.start, endDate: P.end, timesheetLines: P.payload } });
        if (!mk.ok) fail = mk.error + (P.xero ? " The earlier timesheet was removed first, so this person has NO timesheet in Xero for that week now — send again." : "");
        else {
          newId = String((mk.data && mk.data.timesheet && mk.data.timesheet.timesheetID) || "");
          if (!draft && newId) { const ap = await xeroFetch(env, `/Timesheets/${newId}/Approve`, { method: "POST", scope }); if (!ap.ok) { r.note = "Sent, but Xero wouldn't approve it (" + ap.error + ") — it is there as a draft."; } }
        }
      }
      if (fail) { r.outcome = "problem"; r.text = fail; await record(per, P, "failed", "", fail); }
      else if (!P.payload.length) { r.outcome = "removed"; r.text = "Removed from Xero."; await record(per, P, "removed", "", ""); }
      else { const asDraft = draft || !!r.note; r.outcome = "sent"; r.text = r.note || (asDraft ? "Sent to Xero as a draft." : "Sent to Xero and approved there."); await record(per, P, asDraft ? "draft" : "sent", newId, ""); }
      results.push(r);
    }
  }
  const count = k => results.filter(x => x.outcome === k).length;
  return { ok: true, week: weekStart, results, sent: count("sent"), removed: count("removed"), problems: count("problem"), ask: count("ask"), waiting: count("waiting"), unlinked: pv.unlinked };
}

// Called by Daily Labour straight after a week is approved. Does nothing at all
// unless a director has switched the feed on AND chosen automatic sending.
export async function onApproved(env, tid, weekStart, by) {
  await ensure(env);
  const cfg = await getCfg(env, tid);
  if (!cfg.enabled || !cfg.autoSend) return { ok: true, skipped: true };
  let res;
  try { res = await sendWeek(env, tid, weekStart, by + " (on approval)", {}); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
  // Tell the directors how it went — but only when there is something to say.
  const bad = !res.ok || res.problems || res.ask;
  if (!bad && !res.sent && !res.removed) return res;
  const title = bad ? "⚠️ Xero payroll needs a look" : "✅ Hours sent to Xero";
  const body = !res.ok ? `Week of ${niceDay(weekStart)}: ${res.error}`
    : `Week of ${niceDay(weekStart)}: ${res.sent} timesheet${res.sent === 1 ? "" : "s"} sent` + (res.problems ? `, ${res.problems} couldn't be sent` : "") + (res.ask ? `, ${res.ask} need${res.ask === 1 ? "s" : ""} your say-so` : "") + (res.waiting ? `, ${res.waiting} waiting for the next week` : "") + ".";
  try {
    const rows = (await tenantDB(env, tid).prepare("SELECT u.username, u.status FROM users u JOIN user_permissions p ON p.tenant_id=u.tenant_id AND p.username=u.username WHERE u.tenant_id=? AND p.permission='FullAccess' AND p.value=1").bind(tid).all()).results || [];
    const names = rows.filter(r => lc(r.status || "active") !== "disabled").map(r => r.username);
    const payload = { title, body, url: "/xero-payroll.html#week=" + weekStart, tag: ("xero-pay:" + weekStart).slice(0, 60), actionable: !!bad };
    if (env.__labourPush) { for (const u of names) await env.__labourPush(u, payload, {}); }
    else { const { sendToUser } = await import("./push.js"); for (const u of names) { try { await sendToUser(env, tid, u, payload); } catch {} } }
  } catch {}
  return res;
}

// What is missing before the master switch can go ON.
async function readiness(env, cfg) {
  const missing = [];
  const conn = await connection(env, cfg);
  if (!conn.configured) missing.push("Connect the portal to Xero (the app's client id and secret in Cloudflare).");
  else if (!conn.ok) missing.push("The Xero connection isn't working: " + conn.error);
  if (!cfg.rates.ordinary) missing.push("Choose the Xero pay item for normal hours.");
  if (!Object.values(cfg.people).some(p => p && p.employeeId && p.include !== false)) missing.push("Link at least one person to their Xero employee record.");
  return { conn, missing };
}
const publicCfg = cfg => ({ enabled: cfg.enabled, autoSend: cfg.autoSend, approve: cfg.approve, decimals: cfg.decimals, people: cfg.people, rates: cfg.rates, scope: cfg.scope });

export async function handle(request, env, ctx, url, sess) {
  if (!sess) return error("Not authenticated", 401, env, request);
  const tid = sess.tenantId, me = sess.user.username;
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/xero-payroll(?=\/|$)/, "") || "/";
  const q = url.searchParams;
  const perms = await permissionsFor(env, tid, me);
  if (perms.FullAccess !== "Yes") return error("Directors only", 403, env, request);
  await ensure(env);
  const reply = (o, code = 200, note) => json(o, { status: code, headers: note ? { "X-Audit-Note": encodeURIComponent(note) } : undefined }, env, request);
  const weekOf = v => mondayOf(DATE_RE.test(v || "") ? v : addDays(londonDay(), -7));

  // The one-line state for a week (the strip on Daily Labour → Weekly payroll). No Xero call.
  if (sub === "/week" && method === "GET") {
    const cfg = await getCfg(env, tid), weekStart = weekOf(q.get("week"));
    const rows = (await tenantDB(env, tid).prepare("SELECT status, sent_at, sent_by, error FROM xero_timesheets WHERE tenant_id=? AND week=?").bind(tid, weekStart).all()).results || [];
    const sent = rows.filter(r => r.status === "sent" || r.status === "draft");
    return reply({ ok: true, week: weekStart, enabled: cfg.enabled, autoSend: cfg.autoSend, configured: xeroConfigured(env),
      linked: Object.values(cfg.people).filter(p => p && p.employeeId && p.include !== false).length,
      sent: sent.length, drafts: sent.filter(r => r.status === "draft").length, failed: rows.filter(r => r.status === "failed").length,
      lastAt: rows.map(r => r.sent_at || "").sort().pop() || "" });
  }

  if (sub === "/status" && method === "GET") {
    const cfg = await getCfg(env, tid);
    const { conn, missing } = await readiness(env, cfg);
    return reply({ ok: true, config: publicCfg(cfg), configured: conn.configured, connected: conn.ok, org: conn.org, connectionError: conn.error, missing, scopes: scopeOf(cfg).split(/\s+/) });
  }

  // Everything the set-up screen needs: the portal's people, Xero's lists, the pay kinds.
  if (sub === "/setup" && method === "GET") {
    const cfg = await getCfg(env, tid), info = await feedInfo(env, tid);
    const { conn, missing } = await readiness(env, cfg);
    let lists = { ok: false, error: "", employees: [], rates: [], calendars: [] };
    if (conn.ok) lists = await xeroLists(env, cfg, q.get("fresh") === "1");
    const norm = s => lc(s).replace(/[^a-z]+/g, " ").trim();
    const people = (await portalPeople(env, tid)).map(p => {
      const link = cfg.people[lc(p.username)] || null;
      const hits = lists.employees.filter(e => !e.left && norm(e.name) === norm(p.name));
      return Object.assign({}, p, { employeeId: (link && link.employeeId) || "", include: !!(link && link.employeeId && link.include !== false), suggest: (!link && hits.length === 1) ? hits[0].id : "" });
    });
    const kinds = [
      { key: "ordinary", label: "Normal hours", hint: "Every hour worked that isn't overtime. Needed.", required: true },
      { key: "overtime", label: "Overtime hours", hint: "Hours over the person's daily limit, at their overtime rate." },
      { key: "holiday", label: "Holiday", hint: "Booked in the holiday system." },
      { key: "bank", label: "Bank holidays and shutdown days", hint: "Engineers and office staff — a standard day, taken from their holiday allowance." },
      { key: "leave", label: "Other paid leave from the holiday system", hint: "Anything booked there that isn't Holiday or Unpaid." },
    ].concat((info.absenceTypes || []).filter(a => a.paid).map(a => ({ key: "abs:" + a.id, label: a.label, hint: "A paid reason picked in Daily Labour." })));
    return reply({ ok: true, config: publicCfg(cfg), configured: conn.configured, connected: conn.ok && lists.ok, org: conn.org, connectionError: conn.error || (conn.ok && !lists.ok ? lists.error : ""),
      missing, scopes: scopeOf(cfg).split(/\s+/), people, kinds, officeEntryFrom: info.officeEntryFrom,
      xero: (conn.ok && lists.ok) ? { employees: lists.employees, rates: lists.rates, calendars: lists.calendars } : null });
  }

  if (sub === "/config" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const cfg = await getCfg(env, tid), was = cfg.enabled, notes = [];
    if (b.people && typeof b.people === "object") {
      const known = new Map((await portalPeople(env, tid)).map(p => [lc(p.username), p]));
      const next = {};
      for (const [k, v] of Object.entries(b.people)) {
        const key = lc(k); if (!known.has(key) || !v) continue;
        const id = String(v.employeeId || "").trim();
        if (!id) continue;
        if (!UUID_RE.test(id)) return error("That isn't a Xero employee.", 400, env, request);
        next[key] = { employeeId: id, name: String(v.name || "").slice(0, 80), include: v.include !== false };
      }
      const ids = Object.values(next).map(v => lc(v.employeeId));
      if (new Set(ids).size !== ids.length) return error("Two people are linked to the same Xero employee — each person needs their own.", 400, env, request);
      cfg.people = next; notes.push("who is linked");
    }
    if (b.rates && typeof b.rates === "object") {
      const idOr = v => { const s = String(v || "").trim(); return UUID_RE.test(s) ? s : ""; };
      const abs = {};
      if (b.rates.abs && typeof b.rates.abs === "object") for (const [k, v] of Object.entries(b.rates.abs)) { const id = idOr(v); if (id) abs[String(k).toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24)] = id; }
      cfg.rates = { ordinary: idOr(b.rates.ordinary), overtime: idOr(b.rates.overtime), holiday: idOr(b.rates.holiday), bank: idOr(b.rates.bank), leave: idOr(b.rates.leave), abs };
      notes.push("the pay items");
    }
    if (typeof b.autoSend === "boolean") { cfg.autoSend = b.autoSend; notes.push(b.autoSend ? "automatic sending ON" : "automatic sending off"); }
    if (typeof b.approve === "boolean") { cfg.approve = b.approve; notes.push(b.approve ? "approve in Xero" : "send as drafts"); }
    if ([2, 3, 4].includes(Number(b.decimals))) cfg.decimals = Number(b.decimals);
    if (typeof b.scope === "string") cfg.scope = b.scope.trim().slice(0, 300);
    if (typeof b.enabled === "boolean") {
      if (b.enabled && !was) {
        const { missing } = await readiness(env, cfg);
        if (missing.length) return reply({ ok: false, error: "It can't be switched on yet.", missing }, 400);
      }
      cfg.enabled = b.enabled;
      if (!cfg.enabled) cfg.autoSend = false;       // switching off always stops the automatic send too
      notes.push(b.enabled ? "SWITCHED ON" : "switched off");
    }
    await saveCfg(env, tid, cfg);
    return reply({ ok: true, config: publicCfg(cfg) }, 200, "Xero payroll feed: changed " + (notes.join(", ") || "settings"));
  }

  if (sub === "/preview" && method === "GET") {
    const pv = await buildPreview(env, tid, weekOf(q.get("week")), { fresh: q.get("fresh") === "1" });
    return reply(stripPayload(pv));
  }

  if (sub === "/send" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const only = Array.isArray(b.usernames) && b.usernames.length ? new Set(b.usernames.map(lc)) : null;
    const res = await sendWeek(env, tid, weekOf(b.week), me, { only, draft: b.draft === true, replace: b.replace === true });
    if (!res.ok) return reply(res, 409);
    return reply(res, 200, `Xero payroll: sent ${res.sent} timesheet${res.sent === 1 ? "" : "s"} for the week of ${niceDay(res.week)}` + (res.problems ? ` (${res.problems} couldn't be sent)` : ""));
  }

  if (sub === "/log" && method === "GET") {
    const rows = (await tenantDB(env, tid).prepare("SELECT username, period_start, period_end, status, hours, week, sent_at, sent_by, error FROM xero_timesheets WHERE tenant_id=? ORDER BY sent_at DESC LIMIT 200").bind(tid).all()).results || [];
    return reply({ ok: true, rows });
  }

  return error("Not found: " + sub, 404, env, request);
}

export const __test = { periodsFor, dayItems, canon, clearMemo: () => { LIST_MEMO.clear(); WAGE_MEMO.clear(); } };
