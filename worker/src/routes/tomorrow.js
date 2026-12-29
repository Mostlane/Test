// "TOMORROW" (/tomorrow/*) — who is where on the next working day, with the least
// effort from the office. It replaces the scheduler's old "Fallback" panel.
//
// Each field engineer has ONE setting, set once:
//   project  — stays on a project until somebody changes it
//   follow   — carries on wherever they were last
//   reactive — reactive work: suggest a day of jobs when they have nothing booked
//   with     — works with another engineer (an apprentice): mirrors that person's day
//   out      — left out (nothing is ever made for them)
//
// Every working day:
//   15:30  one message to the directors listing ONLY the people who need a
//          decision, each with suggestions (first choice first);
//   17:00  anyone still without a job gets tomorrow's job made: their project, or
//          the first suggestion. It shows on the scheduler and appears to the
//          engineer at 17:00 the evening before (a Monday's job on Sunday).
// A job made here is a place-holder for ONE person for ONE day (id tm:<who>:<day>):
// it steps aside if the office books them on something else, comes back if that is
// taken away again, and closes itself that evening.
//
// PROJECT TEAMS live here too: who gets Raise PO for a project on the Projects page and may raise a
// PO against it — anyone who has had a job on it, anyone parked on it here, and
// anyone the office ticks on the project page (minus anyone they untick).
//
// It goes live SWITCHED OFF (config.enabled=false): the screen, the settings, the
// teams and Raise PO on the Projects page all work; nothing is made or sent until a director
// switches it on, and from then the old Fallback run stops (sla.tomorrowIsOn).

import { json, error } from "../lib/http.js";
import { permissionsFor, canSeeMoney } from "../lib/auth.js";
import { sendToUser, resolveNotificationsByTag } from "./push.js";
import { approvedLeaveInRange } from "./holidays.js";
import * as S from "./sla.js";
import { projectJobBase } from "./projects-api.js";

const CFG_KEY = tid => "sla:tomorrow:" + tid;          // settings — written by the office only
const PICKS_KEY = tid => "sla:tomorrow:picks:" + tid;  // one-tap choices — written by the office only
const STATE_KEY = tid => "sla:tomorrow:state:" + tid;  // what has been sent — written by the timer only
export const MODES = ["project", "follow", "reactive", "with", "out"];
const WARN_MIN = 15 * 60 + 30, APPLY_MIN = 17 * 60, CLOSE_HOUR = 20;
const LOOK_BACK = 28;                                    // days of history "carries on" looks at
const HQ_POSTCODE = "PO15 5RQ";

const lc = s => String(s == null ? "" : s).toLowerCase();
const nk = s => lc(s).replace(/[^a-z0-9]/g, "");
const LDN = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" });
const londonDay = iso => { try { const d = new Date(iso); return isNaN(d) ? "" : LDN.format(d); } catch { return ""; } };
const addDays = (day, n) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
export const dayLabel = day => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
const first = name => String(name || "").trim().split(/\s+/)[0] || "";
const tmId = (norm, day) => "tm:" + norm + ":" + day;
const isTm = j => !!j && String(j.id || "").startsWith("tm:");
const dead = j => !j || j.seriesSkipped || j.fallbackTemplate || lc(j.status) === "cancelled";
const HM = /^([01]?\d|2[0-3]):[0-5]\d$/;
const hmMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || "")); return m ? (+m[1]) * 60 + (+m[2]) : null; };

async function cfgRead(env, tid, key, dflt) {
  try {
    const r = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first();
    const v = r && r.value ? JSON.parse(r.value) : null;
    return v && typeof v === "object" ? v : dflt;
  } catch { return dflt; }
}
async function cfgWrite(env, tid, key, val) {
  await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, key, JSON.stringify(val)).run();
}
export async function getConfig(env, tid) {
  const c = await cfgRead(env, tid, CFG_KEY(tid), {});
  return {
    enabled: !!c.enabled,
    start: HM.test(c.start || "") ? c.start : "08:00",
    hours: Math.max(1, Math.min(12, Number(c.hours) || 8)),
    yardProjectId: String(c.yardProjectId || ""),
    notify: Array.isArray(c.notify) && c.notify.length ? c.notify.map(String) : S.FALLBACK_NOTIFY.slice(),
    people: (c.people && typeof c.people === "object") ? c.people : {},
    updatedBy: c.updatedBy || "", updatedAt: c.updatedAt || "",
  };
}
// picks = { day: { <day>: { <norm>: {kind, projectId?, by, at} } }, withSwitch: { <norm>: {user, day?} } }
async function getPicks(env, tid) {
  const p = await cfgRead(env, tid, PICKS_KEY(tid), {});
  return { day: (p.day && typeof p.day === "object") ? p.day : {}, withSwitch: (p.withSwitch && typeof p.withSwitch === "object") ? p.withSwitch : {} };
}
async function savePicks(env, tid, picks, today) {
  // Old days are of no use to anyone — keep a week.
  const keep = addDays(today, -7);
  for (const d of Object.keys(picks.day)) if (d < keep) delete picks.day[d];
  for (const [n, sw] of Object.entries(picks.withSwitch)) if (sw && sw.day && sw.day < today) delete picks.withSwitch[n];
  await cfgWrite(env, tid, PICKS_KEY(tid), picks);
}
function cleanPerson(raw, staffByNorm, projects) {
  const mode = MODES.includes(raw && raw.mode) ? raw.mode : "";
  if (!mode) return null;
  const out = { mode };
  if (mode === "project") {
    const p = projects.find(x => String(x.id) === String(raw.projectId || ""));
    if (!p) return { error: "Pick the project they stay on." };
    out.projectId = String(p.id);
  }
  if (mode === "with") {
    const lead = staffByNorm.get(S.normId(raw.withUser || ""));
    if (!lead) return { error: "Pick who they work with." };
    out.withUser = lead.username;
    const alt = staffByNorm.get(S.normId(raw.withAlt || ""));
    if (alt && alt.norm !== lead.norm) out.withAlt = alt.username;
  }
  return out;
}

/* ───────────────────────── people and projects ───────────────────────── */
export async function loadStaff(env, tid) {
  const rows = (await env.DB.prepare("SELECT username, first_name, last_name, status, profile FROM users WHERE tenant_id=?").bind(tid).all()).results || [];
  const out = [];
  for (const u of rows) {
    let prof = {}; try { prof = JSON.parse(u.profile || "{}") || {}; } catch {}
    const st = lc(prof.staffType) || "field";
    const active = !u.status || lc(u.status) === "active";
    const name = (`${u.first_name || ""} ${u.last_name || ""}`).trim() || u.username;
    out.push({ username: u.username, norm: S.normId(u.username), name, first: first(name), active, staffType: st,
      field: active && st !== "office" && st !== "client", sortOrder: Number(prof.sortOrder) || 0,
      hasHome: !!((Number(prof.homeLat) && Number(prof.homeLng ?? prof.homeLon)) || String(prof.homePostcode || "").trim()) });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
export async function loadProjects(env, tid) {
  let rows = [];
  try { rows = (await env.DB.prepare("SELECT id, number, name, site_number, status, data FROM projects WHERE tenant_id=?").bind(tid).all()).results || []; } catch {}
  return rows.map(r => {
    let d = {}; try { d = JSON.parse(r.data || "{}") || {}; } catch {}
    const team = (d.team && typeof d.team === "object") ? d.team : {};
    return { id: String(r.id), number: String(r.number || ""), name: String(r.name || ""), site_number: String(r.site_number || ""),
      status: lc(r.status) || "live", live: !r.status || lc(r.status) === "live", data: d, row: r,
      add: Array.isArray(team.add) ? team.add.map(S.normId) : [], remove: Array.isArray(team.remove) ? team.remove.map(S.normId) : [] };
  });
}
// Which project a job belongs to: its own link, else its P-number.
function projectOfJob(job, P) {
  if (!job) return null;
  if (job.projectId) { const p = P.byId.get(String(job.projectId)); if (p) return p; }
  const code = lc(job.siteCode).trim();
  if (code && /^p\d/.test(code)) { const hit = P.byNumber.get(code); if (hit && hit.length === 1) return hit[0]; }
  return null;
}
function indexProjects(projects) {
  const byId = new Map(), byNumber = new Map(), byName = new Map();
  for (const p of projects) {
    byId.set(p.id, p);
    const n = lc(p.number).trim(); if (n) { if (!byNumber.has(n)) byNumber.set(n, []); byNumber.get(n).push(p); }
    const k = nk(p.name); if (k) byName.set(k, byName.has(k) ? null : p);
  }
  return { list: projects, byId, byNumber, byName };
}

/* ───────────────────────── project teams ───────────────────────── */
// Project jobs only (their site code is the project's P-number) — a small read.
async function projectJobs(env, tid) {
  const rows = (await env.DB.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND (site_code LIKE 'P%' OR site_code LIKE 'p%' OR (id>='tm:' AND id<'tm;'))").bind(tid).all()).results || [];
  const out = []; for (const r of rows) { try { out.push(JSON.parse(r.data)); } catch {} }
  return out;
}
// Has this engineer genuinely had this job — it has been shown to them, or its
// day has come? (A day booked for next week and still hidden doesn't count: they
// are not meant to see that far ahead.)
function hadJob(job, norm, all, today) {
  if (dead(job)) return false;
  const eng = S.assignedList(job).find(a => S.normId(a) === norm);
  if (!eng) return false;
  if (S.autoJobStarted(job, norm)) return true;
  const d = londonDay(S.effSchedule(job, norm).scheduledAt);
  if (d && d < today) return true;
  return S.releaseVisibleNowFor(job, eng, all);
}
// Everyone on each project's team: { projectId: Map(norm → how) }.
function buildTeams(P, jobs, cfg, today) {
  const teams = new Map();
  for (const p of P.list) teams.set(p.id, new Map());
  for (const j of jobs) {
    const p = projectOfJob(j, P); if (!p) continue;
    const t = teams.get(p.id);
    for (const a of S.assignedList(j)) { const n = S.normId(a); if (!t.has(n) && hadJob(j, n, jobs, today)) t.set(n, "job"); }
  }
  if (cfg.enabled) for (const [n, s] of Object.entries(cfg.people || {})) {
    if (s && s.mode === "project" && teams.has(String(s.projectId))) { const t = teams.get(String(s.projectId)); if (!t.has(n)) t.set(n, "tomorrow"); }
  }
  for (const p of P.list) {
    const t = teams.get(p.id);
    for (const n of p.add) t.set(n, "added");
    for (const n of p.remove) t.delete(n);
  }
  return teams;
}
// The live projects one person may see and raise POs against.
export async function teamProjectsFor(env, tid, username) {
  const norm = S.normId(username);
  const [projects, jobs, cfg] = await Promise.all([loadProjects(env, tid), projectJobs(env, tid), getConfig(env, tid)]);
  const P = indexProjects(projects);
  const teams = buildTeams(P, jobs, cfg, S.londonNow().date);
  return projects.filter(p => p.live && teams.get(p.id).has(norm))
    .map(p => ({ id: p.id, number: p.number, name: p.name, how: teams.get(p.id).get(norm), postcode: p.data.postcode || "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
// A live project by its id, or by the exact name on a PO. null = not a live project.
export async function liveProject(env, tid, { id, name }) {
  const projects = await loadProjects(env, tid);
  if (id) { const p = projects.find(x => x.id === String(id)); return p && p.live ? p : null; }
  const k = lc(name).trim(); if (!k) return null;
  return projects.find(x => x.live && lc(x.name).trim() === k) || null;
}

/* ───────────────────────── the plan for one day ───────────────────────── */
async function loadCtx(env, tid, day) {
  const today = S.londonNow().date;
  const [cfg, picks, staff, projects, jobs] = await Promise.all([getConfig(env, tid), getPicks(env, tid), loadStaff(env, tid), loadProjects(env, tid), S.listJobs(env, tid)]);
  const byNorm = new Map(staff.map(u => [u.norm, u]));
  const P = indexProjects(projects);
  let leave = {}; try { leave = await approvedLeaveInRange(env, tid, day, day); } catch {}
  const leaveBy = new Map(); for (const [u, m] of Object.entries(leave || {})) if (m && m[day]) leaveBy.set(S.normId(u), m[day]);
  let blocks = []; try { blocks = S.blocksOnDate(await S.getSlaBlocks(env, tid), day); } catch {}
  const startMin = hmMin(cfg.start) || 480;
  const blocked = new Set(blocks.filter(b => { const s = hmMin(b.start), e = hmMin(b.end); return s != null && e != null && s <= startMin && e > startMin; }).map(b => S.normId(b.username)));
  // Each person's jobs on the day, by their own slot.
  const jobsBy = new Map();
  for (const j of jobs) {
    if (dead(j)) continue;
    for (const a of S.assignedList(j)) {
      const n = S.normId(a);
      if (londonDay(S.effSchedule(j, n).scheduledAt) !== day) continue;
      if (!jobsBy.has(n)) jobsBy.set(n, []);
      jobsBy.get(n).push(j);
    }
  }
  return { env, tid, day, today, cfg, picks, staff, byNorm, projects, P, jobs, leaveBy, blocked, jobsBy, memo: new Map() };
}
// Who a "works with" person is with on that day: a one-tap switch, else the setting.
function leadFor(ctx, norm) {
  const s = ctx.cfg.people[norm]; if (!s || s.mode !== "with") return null;
  const sw = ctx.picks.withSwitch[norm];
  const who = (sw && sw.user && (!sw.day || sw.day === ctx.day)) ? sw.user : s.withUser;
  return ctx.byNorm.get(S.normId(who)) || null;
}
const briefJob = j => ({ id: j.id, ref: j.helpdeskRef || "", site: j.siteName || "", status: j.status || "", project: !!(j.projectId || S.jobIsProject(j)) });
const projOut = p => p ? { id: p.id, number: p.number, name: p.name } : null;

// Where each person was last, and every live project they have been on lately.
async function loadHistory(ctx) {
  if (ctx.history) return ctx.history;
  const { env, tid, day, P } = ctx;
  const from = addDays(day, -LOOK_BACK);
  const ev = new Map();     // norm → [{day, rank, project|null}]
  const push = (norm, d, rank, project) => { if (!d || d >= day || d < from) return; if (!ev.has(norm)) ev.set(norm, []); ev.get(norm).push({ day: d, rank, project: project || null }); };
  // 1) jobs they were booked on (their own slot)
  for (const j of ctx.jobs) {
    if (dead(j) || j.college || j.fleetRenewal) continue;
    const p = projectOfJob(j, P);
    for (const a of S.assignedList(j)) { const n = S.normId(a); push(n, londonDay(S.effSchedule(j, n).scheduledAt), 1, p); }
  }
  // 2) SiteLog scans at a project's site
  if (env.SITELOG_DB) {
    try {
      const rows = (await env.SITELOG_DB.prepare("SELECT v.site_code, v.check_in_at, p.portal_username, p.first_name, p.last_name FROM visits v JOIN people p ON p.id = v.person_id WHERE v.check_in_at >= ?")
        .bind(from + " 00:00:00").all()).results || [];
      const siteName = new Map();   // normalised site name → project (unique)
      for (const p of P.list) { const k = nk(p.name); if (k) siteName.set(k, siteName.has(k) ? null : p); }
      try {
        const sites = (await env.DB.prepare("SELECT site_number, site_name FROM sites WHERE tenant_id=? AND client='projects'").bind(tid).all()).results || [];
        for (const s of sites) { const hit = P.byNumber.get(lc(s.site_number).trim()); const k = nk(s.site_name); if (hit && hit.length === 1 && k && !siteName.has(k)) siteName.set(k, hit[0]); }
      } catch {}
      const byName = new Map(ctx.staff.map(u => [nk(u.name), u]));
      for (const v of rows) {
        const u = ctx.byNorm.get(S.normId(v.portal_username || "")) || byName.get(nk(`${v.first_name || ""} ${v.last_name || ""}`));
        if (!u) continue;
        const raw = String(v.site_code || "").trim();
        const hit = P.byNumber.get(lc(raw)); const p = (hit && hit.length === 1 ? hit[0] : null) || siteName.get(nk(raw)) || null;
        if (p) push(u.norm, londonDay(String(v.check_in_at).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(v.check_in_at) ? "" : "Z")), 2, p);
      }
    } catch {}
  }
  // 3) what the office entered in Daily Labour
  try {
    const rows = (await env.DB.prepare("SELECT username, day, status, data FROM labour_days WHERE tenant_id=? AND day>=? AND day<? AND status IN ('ok','matched','open')").bind(tid, from, day).all()).results || [];
    for (const r of rows) {
      let d = {}; try { d = JSON.parse(r.data || "{}") || {}; } catch {}
      const stops = Array.isArray(d.stops) ? d.stops.filter(s => s && s.kind !== "supplier") : [];
      if (!stops.length) continue;
      let p = null;
      for (const s of stops) {
        const hit = s.projectId ? P.byId.get(String(s.projectId)) : null;
        const byNo = !hit && s.code ? P.byNumber.get(lc(s.code).trim()) : null;
        const q = hit || (byNo && byNo.length === 1 ? byNo[0] : null);
        if (q) p = q;
      }
      push(S.normId(r.username), r.day, 3, p);
    }
  } catch {}
  const out = new Map();
  for (const [norm, list] of ev) {
    list.sort((a, b) => b.day.localeCompare(a.day) || b.rank - a.rank);
    const lastDay = list[0].day;
    const sameDay = list.filter(x => x.day === lastDay);
    const withProject = sameDay.find(x => x.project);
    const seen = new Set(), projects = [];
    for (const x of list) if (x.project && x.project.live && !seen.has(x.project.id)) { seen.add(x.project.id); projects.push({ project: x.project, day: x.day }); }
    out.set(norm, { day: lastDay, project: withProject ? withProject.project : null, reactive: !withProject, projects });
  }
  ctx.history = out;
  return out;
}

// The reactive jobs nobody has booked: open, unassigned, no date, can be found on a map.
function reactivePool(ctx) {
  const ok = new Set(["pending", "co-op pending", "scheduled"]);
  return ctx.jobs.filter(j => !dead(j) && !j.scheduledAt && !S.assignedList(j).length && ok.has(lc(j.status))
    && !j.projectId && !S.jobIsProject(j) && !j.college && !j.fleetRenewal && !j.renewalType && !j.fallback && !j.tomorrow
    && !j.emTest && !j.pat && !j.elecTest && !j.pumpMaintenance && !j.firestopping && !j.auditItems
    && !(j.subcontract && (j.subcontract.sentAt || j.subcontract.status === "open"))
    && (j.postcode || (j.lat != null && (j.lon != null || j.lng != null))));
}
// "A day of N jobs near him" for everyone who might need one — worked out together,
// so the same job is never suggested to two people. Driving times only, no AI.
async function reactiveDays(ctx, people) {
  const key = "rx:" + people.map(u => u.norm).sort().join(",");
  if (ctx.memo.has(key)) return ctx.memo.get(key);
  const out = new Map();
  ctx.memo.set(key, out);
  const pool = reactivePool(ctx);
  if (!people.length || !pool.length) return out;
  let dur = {}; try { dur = await S.loadAiDurCache(ctx.env, ctx.tid); } catch {}
  const prio = j => { const m = /(\d)/.exec(String(j.priority || "")); return m ? +m[1] : 5; };
  const jobs = pool.sort((a, b) => prio(a) - prio(b) || String(a.raisedAt || a.createdAt || "").localeCompare(String(b.raisedAt || b.createdAt || ""))).slice(0, 70)
    .map(j => ({ id: j.id, ref: j.helpdeskRef || j.siteName || j.id, site: j.siteName || "", priority: j.priority || "", postcode: j.postcode || "",
      lat: j.lat, lng: j.lon != null ? j.lon : j.lng, workArea: j.workArea || "",
      durationMinutes: Number(j.durationMinutes) > 0 ? Number(j.durationMinutes) : (Number(dur[j.id]) > 0 ? Number(dur[j.id]) : 60) }));
  // Where each job is: its own map position, else its postcode — looked up in ONE
  // call for all of them (never one call per job). A job that can't be placed is left out.
  const placed = j => { const la = Number(j.lat), lo = Number(j.lng); return j.lat != null && j.lng != null && isFinite(la) && isFinite(lo) && (la || lo); };
  const need = jobs.filter(j => !placed(j) && j.postcode);
  if (need.length) {
    try {
      const geo = await S.geocodePcBulk(need.map(j => j.postcode));
      for (const j of need) { const g = geo.get(String(j.postcode).toUpperCase().replace(/\s+/g, "")); if (g) { j.lat = g[0]; j.lng = g[1]; } }
    } catch { /* left out below */ }
  }
  for (let i = jobs.length - 1; i >= 0; i--) if (!placed(jobs[i])) jobs.splice(i, 1);
  people = people.filter(u => u.hasHome);
  if (!people.length || !jobs.length) return out;
  // A full day each when there is plenty of work; a fair share each when there
  // isn't (so one person isn't handed everything and the next sent to the yard).
  const full = Math.round(ctx.cfg.hours * 60) + 30;
  const work = jobs.reduce((s, j) => s + j.durationMinutes + 25, 0);
  const dayMinutes = Math.max(180, Math.min(full, Math.ceil(work / people.length) + 75));
  let res = null;
  try {
    res = await S.autoScheduleDay(ctx.env, ctx.tid, { date: ctx.day, dayStart: ctx.cfg.start, lunchMinutes: 30, dayMinutes,
      engineers: people.map(u => ({ username: u.username, name: u.name })), jobs });
  } catch { res = null; }
  if (res && res.ok) for (const p of res.plan || []) {
    if (!p.legs || !p.legs.length) continue;
    // "Near them" has to mean it: a day that is more driving than working is not
    // suggested (the jobs stay unbooked for the office to place).
    const site = p.legs.reduce((s, l) => s + (Number(l.durationMin) || 0), 0), drive = p.summary ? Number(p.summary.driveMins) || 0 : 0;
    if (drive > Math.max(90, site)) continue;
    out.set(S.normId(p.username), {
      legs: p.legs.map(l => ({ jobId: l.jobId, ref: l.ref, site: l.site, priority: l.priority, at: l.arrivalOffset, mins: l.durationMin })),
      driveMins: p.summary ? p.summary.driveMins : 0, dayMins: p.summary ? p.summary.dayLengthMins : 0, why: p.why || "",
    });
  }
  return out;
}

function yardPick(ctx) {
  const p = ctx.cfg.yardProjectId ? ctx.P.byId.get(ctx.cfg.yardProjectId) : null;
  return (p && p.live) ? { kind: "project", project: projOut(p), yard: true, label: p.name } : { kind: "yard", label: "The yard" };
}
// One person's place on the day. `deep` stops a pair pointing at each other.
async function personState(ctx, u, deep = 0) {
  if (ctx.memo.has("st:" + u.norm)) return ctx.memo.get("st:" + u.norm);
  const set = v => { ctx.memo.set("st:" + u.norm, v); return v; };
  const s = ctx.cfg.people[u.norm] || null;
  const base = { username: u.username, norm: u.norm, name: u.name, mode: s ? s.mode : "", setting: s || null };
  const mine = ctx.jobsBy.get(u.norm) || [];
  const tm = mine.find(isTm) || null;
  const lv = ctx.leaveBy.get(u.norm);
  if (lv && !lv.half) return set({ ...base, state: "off", why: lv.type || "Holiday" });
  const college = mine.find(j => j.college);
  if (college) return set({ ...base, state: "off", why: "College" });
  // Booked in their own right (not the day job made here, not a job they are only on with their lead).
  const own = mine.filter(j => !isTm(j) && !(j.mateOf && j.mateOf[u.norm]));
  if (own.length) return set({ ...base, state: "booked", jobs: own.slice(0, 6).map(briefJob), count: own.length });
  const pick = (ctx.picks.day[ctx.day] || {})[u.norm] || null;
  if (pick && pick.kind === "none") return set({ ...base, state: "notin", by: pick.by || "" });
  if (!s) return set({ ...base, state: "unset" });
  if (s.mode === "out") return set({ ...base, state: "out" });
  if (ctx.blocked.has(u.norm)) return set({ ...base, state: "off", why: "Blocked out on the scheduler" });

  const history = await loadHistory(ctx);
  const h = history.get(u.norm) || null;
  const sugg = [];
  const addProject = (p, why) => { if (p && p.live && !sugg.some(x => x.kind === "project" && x.project.id === p.id)) sugg.push({ kind: "project", project: projOut(p), why }); };
  // A choice already made for this day gives a definite place, whatever the setting.
  let place = null, by = "";
  if (pick && pick.kind === "project") { const p = ctx.P.byId.get(String(pick.projectId)); if (p && p.live) { place = { kind: "project", project: projOut(p), label: p.name }; by = "pick"; } }
  if (pick && pick.kind === "yard") { place = yardPick(ctx); by = "pick"; }

  if (s.mode === "with" && !place) {
    const lead = leadFor(ctx, u.norm);
    const alt = ctx.byNorm.get(S.normId(s.withAlt || "")) || null;
    const main = ctx.byNorm.get(S.normId(s.withUser || "")) || null;
    const working = async x => { if (!x || !x.active || deep > 1) return null; const st = await personState(ctx, x, deep + 1); return ["off", "notin", "out", "unset"].includes(st.state) ? null : st; };
    const ls = await working(lead);
    if (ls) {
      const doing = ls.state === "booked" ? `${ls.count} job${ls.count === 1 ? "" : "s"}` : (ls.place ? ls.place.label : (ls.state === "decide" ? "to be decided" : ""));
      return set({ ...base, state: "with", lead: { username: lead.username, name: lead.name }, doing,
        switched: !!(main && lead.norm !== main.norm), other: [main, alt].filter(x => x && x.norm !== lead.norm).map(x => ({ username: x.username, name: x.name })) });
    }
    // Their lead is off — offer the other one first.
    for (const x of [alt, main]) { if (x && (!lead || x.norm !== lead.norm) && await working(x)) sugg.push({ kind: "with", user: x.username, name: x.name, why: `${lead ? lead.first : "Their lead"} is off` }); }
    if (h && h.project) addProject(h.project, "where they were last");
    for (const x of (h ? h.projects : [])) addProject(x.project, "worked there " + dayLabel(x.day));
    sugg.push(yardPick(ctx));
    return set({ ...base, state: "decide", reason: lead ? `${lead.first} is off` : "nobody to work with", suggestions: mark(sugg), tm: tm ? briefJob(tm) : null });
  }

  // Otherwise the setting says where they are.
  let reason = "";
  if (!place && s.mode === "project") {
    const p = ctx.P.byId.get(String(s.projectId));
    if (p && p.live) { place = { kind: "project", project: projOut(p), label: p.name }; by = "setting"; }
    else reason = p ? `${p.name} is marked ${p.status}` : "their project no longer exists";
  }
  if (!place && s.mode === "follow") {
    if (h && h.project && h.project.live) { place = { kind: "project", project: projOut(h.project), label: h.project.name }; by = "last"; }
    else if (h && h.project) reason = `${h.project.name} is marked ${h.project.status}`;
    else if (h) reason = "last day was reactive work";
    else reason = "nothing recorded in the last four weeks";
  }
  if (place) {
    const made = tm && tm.tomorrow && ((place.kind === "project" && place.project && String(tm.projectId || "") === place.project.id) || (place.kind === "yard" && tm.tomorrow.kind === "yard"));
    if (!place.label) place.label = place.kind === "project" ? place.project.name : "The yard";
    return set({ ...base, state: made ? "set" : "auto", place, by, lastDay: by === "last" && h ? h.day : "", tm: tm ? briefJob(tm) : null });
  }
  if (!reason && s.mode === "reactive") reason = "nothing booked";

  // A day job already made for them (the 5pm step used their first suggestion) —
  // they are set; it isn't asked again.
  if (tm && tm.tomorrow) {
    const p = tm.projectId ? ctx.P.byId.get(String(tm.projectId)) : null;
    if (tm.tomorrow.kind === "yard" || (p && p.live)) {
      return set({ ...base, state: "set", by: tm.tomorrow.by || "", tm: briefJob(tm),
        place: p ? { kind: "project", project: projOut(p), label: p.name } : { kind: "yard", label: "The yard" } });
    }
  }
  // Needs a decision. Suggestions, best first — reactive people get jobs first.
  const rx = (ctx.rx && ctx.rx.get(u.norm)) || null;
  const rxSugg = rx ? { kind: "jobs", legs: rx.legs, count: rx.legs.length, driveMins: rx.driveMins, dayMins: rx.dayMins, why: rx.why,
    label: `A day of ${rx.legs.length} job${rx.legs.length === 1 ? "" : "s"} near ${u.first}` } : null;
  const wantsJobsFirst = s.mode === "reactive" || (s.mode === "follow" && h && !h.project);
  if (wantsJobsFirst && rxSugg) sugg.push(rxSugg);
  if (h && h.project) addProject(h.project, "where they were last");
  for (const x of (h ? h.projects : [])) addProject(x.project, "worked there " + dayLabel(x.day));
  if (!wantsJobsFirst && rxSugg) sugg.push(rxSugg);
  sugg.push(yardPick(ctx));
  // Nearby jobs are worked out from where the person lives.
  const note = (wantsJobsFirst && !u.hasHome) ? "No home postcode is saved for them in Users Admin, so nearby jobs can't be suggested." : "";
  return set({ ...base, state: "decide", reason, note, suggestions: mark(sugg), tm: tm ? briefJob(tm) : null });
}
function mark(sugg) { sugg.forEach((x, i) => { x.first = i === 0; if (x.kind === "project" && !x.label) x.label = x.project.name; }); return sugg; }

export async function buildPlan(env, tid, day) {
  const ctx = await loadCtx(env, tid, day);
  const field = ctx.staff.filter(u => u.field);
  // First pass: who needs a decision at all. Only they share out the unbooked
  // reactive work (people carrying on at a project don't compete for it).
  let people = [];
  for (const u of field) people.push(await personState(ctx, u));
  const need = people.filter(p => p.state === "decide" && p.mode !== "with").map(p => ctx.byNorm.get(p.norm)).filter(Boolean);
  if (need.length) {
    ctx.rx = await reactiveDays(ctx, need);
    if (ctx.rx.size) {
      for (const k of [...ctx.memo.keys()]) if (k.startsWith("st:")) ctx.memo.delete(k);
      people = [];
      for (const u of field) people.push(await personState(ctx, u));
    }
  }
  return { ctx, people };
}

/* ───────────────────────── making the day ───────────────────────── */
function dayTimes(cfg, day) {
  const [y, mo, d] = day.split("-").map(Number), [h, mi] = cfg.start.split(":").map(Number);
  const s = S.londonInstant(y, mo, d, h, mi);
  return { scheduledAt: new Date(s).toISOString(), scheduledEnd: new Date(s + cfg.hours * 3600000).toISOString(), durationMinutes: Math.round(cfg.hours * 60) };
}
// Make (or re-point) one person's day job. Never touches a day already started.
async function makeDayJob(env, tid, ctx, u, place, by) {
  const id = tmId(u.norm, ctx.day);
  const existing = await S.getJob(env, tid, id);
  if (existing && S.assignedList(existing).some(a => S.autoJobStarted(existing, S.normId(a)))) return existing;
  const t = dayTimes(ctx.cfg, ctx.day);
  const label = dayLabel(ctx.day);
  let payload;
  if (place.kind === "project") {
    const p = ctx.P.byId.get(place.project.id); if (!p) return null;
    const base = await projectJobBase(env, tid, p.row, p.data);
    payload = { ...base, reference: p.number || undefined, description: `${p.name} — ${label}.\nYour day on this project. Raise any purchase order for it from this job, or from Projects on the menu.\nThis job closes by itself at the end of the day.`,
      tomorrow: { day: ctx.day, kind: "project", for: u.username, by } };
  } else {
    payload = { siteName: "Yard", storeType: "projects", postcode: HQ_POSTCODE, address: "",
      requiresRA: false, requiresSignature: false, requiresPhoto: false, requiresNote: false, reference: "Yard",
      description: `Yard — ${label}.\nNothing else is booked for you, so you are at the yard. The office will tell you if that changes.\nThis job closes by itself at the end of the day.`,
      tomorrow: { day: ctx.day, kind: "yard", for: u.username, by } };
  }
  const keep = existing ? S.assignedList(existing) : [u.username];
  const job = await S.createOrUpdateJobFromPayload(env, tid, { ...payload, id, assignedEngineers: keep.length ? keep : [u.username], status: existing ? undefined : "Scheduled",
    ...t, release: { mode: "dayBefore", hour: 17 }, fallback: true, fallbackTemplate: false, originator: "tomorrow", changedBy: "tomorrow" });
  if (job) { try { await S.reconcileRelease(env, tid, job); } catch {} }
  return job;
}
async function dropDayJob(env, tid, norm, day) {
  const id = tmId(norm, day);
  const j = await S.getJob(env, tid, id);
  if (!j) return false;
  if (S.assignedList(j).some(a => S.autoJobStarted(j, S.normId(a)))) return false;
  await env.DB.prepare("DELETE FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, id).run();
  return true;
}
// Give someone a day of reactive jobs: real jobs, booked on them, shown at 5pm.
async function assignJobs(env, tid, ctx, u, legs, by) {
  const [y, mo, d] = ctx.day.split("-").map(Number), [h, mi] = ctx.cfg.start.split(":").map(Number);
  const start = S.londonInstant(y, mo, d, h, mi);
  const done = [];
  for (const l of legs || []) {
    const j = await S.getJob(env, tid, String(l.jobId));
    if (!j || dead(j) || j.scheduledAt || S.assignedList(j).length) continue;      // somebody got there first
    const at = start + Math.max(0, Number(l.at) || 0) * 60000, mins = Math.max(15, Number(l.mins) || 60);
    const up = await S.patchJob(env, tid, j.id, { assignedEngineers: [u.username], scheduledAt: new Date(at).toISOString(), scheduledEnd: new Date(at + mins * 60000).toISOString(),
      durationMinutes: mins, release: { mode: "dayBefore", hour: 17 }, changedBy: by || "tomorrow",
      note: `Booked for ${u.name} from Tomorrow (${by || "first suggestion"}).` });
    if (up) { done.push(up); try { await S.reconcileRelease(env, tid, up); } catch {} }
  }
  if (done.length) await dropDayJob(env, tid, u.norm, ctx.day);
  return done;
}
// Put one suggestion into effect. Returns a short line saying what was done.
async function applySuggestion(env, tid, ctx, u, sg, by) {
  if (!sg) return "";
  if (sg.kind === "project") { const j = await makeDayJob(env, tid, ctx, u, { kind: "project", project: sg.project }, by); return j ? sg.project.name : ""; }
  if (sg.kind === "yard") { const j = await makeDayJob(env, tid, ctx, u, { kind: "yard" }, by); return j ? "the yard" : ""; }
  if (sg.kind === "jobs") { const done = await assignJobs(env, tid, ctx, u, sg.legs, by); return done.length ? `${done.length} job${done.length === 1 ? "" : "s"} near ${u.first}` : ""; }
  return "";
}
// The 5pm step for a set of people: make what is definite, and (first run only)
// use the first suggestion where nobody chose. `late` = after the main run: then
// only place-holder days are made, never real jobs handed out.
async function settle(env, tid, plan, { late } = {}) {
  const { ctx, people } = plan;
  const made = [], decided = [];
  for (const st of people) {
    const u = ctx.byNorm.get(st.norm); if (!u) continue;
    if (st.state === "auto") { const j = await makeDayJob(env, tid, ctx, u, st.place, st.by); if (j) made.push({ name: st.name, what: st.place.label }); }
    else if (st.state === "decide") {
      let what = "";
      for (const sg of st.suggestions || []) {
        if (sg.kind === "with") {           // their lead is off → put them with the other one for the day
          ctx.picks.withSwitch[st.norm] = { user: sg.user, day: ctx.day, by: "tomorrow", at: new Date().toISOString() };
          await savePicks(env, tid, ctx.picks, ctx.today); what = "with " + first(sg.name); break;
        }
        if (late && sg.kind === "jobs") continue;
        what = await applySuggestion(env, tid, ctx, u, sg, "first suggestion");
        if (what) break;
      }
      if (what) decided.push({ name: st.name, what });
    } else if ((st.state === "off" || st.state === "notin" || st.state === "out") && st.norm) {
      await dropDayJob(env, tid, st.norm, ctx.day).catch(() => {});
    }
  }
  return { made, decided };
}

/* ───────────────────────── "works with": mirror the lead's day ───────────────────────── */
async function windowJobs(env, tid, fromDay, toDay) {
  const rows = (await env.DB.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND scheduled_at>=? AND scheduled_at<?").bind(tid, addDays(fromDay, -3) + "T00:00:00", addDays(toDay, 4) + "T00:00:00").all()).results || [];
  const out = []; for (const r of rows) { try { const j = JSON.parse(r.data); if (!j.fallbackTemplate) out.push(j); } catch {} }
  return out;
}
// Keep each "works with" person on exactly the jobs their lead has, today and on
// the next working day. Cheap: one indexed read of a few days of jobs.
export async function mirrorMates(env, tid, opts = {}) {
  const cfg = opts.cfg || await getConfig(env, tid);
  const mates = Object.entries(cfg.people).filter(([, s]) => s && s.mode === "with");
  const out = { added: 0, removed: 0, told: [] };
  if (!mates.length || (!cfg.enabled && !opts.force)) return out;
  const now = S.londonNow(), today = now.date;
  const holidays = await S.fallbackHolidaySet(env, tid, Number(today.slice(0, 4)));
  const target = S.nextWorkingDay(today, holidays);
  const days = [today, target];
  const [picks, staff, jobs] = await Promise.all([getPicks(env, tid), loadStaff(env, tid), windowJobs(env, tid, today, target)]);
  const byNorm = new Map(staff.map(u => [u.norm, u]));
  let leave = {}; try { leave = await approvedLeaveInRange(env, tid, today, target); } catch {}
  const offOn = (u, d) => { const m = leave[u.username]; const x = m && m[d]; return !!(x && !x.half); };
  const state = await cfgRead(env, tid, STATE_KEY(tid), {});
  state.told = state.told || {};
  let stateDirty = false;
  for (const [norm, s] of mates) {
    const mate = byNorm.get(norm); if (!mate || !mate.field) continue;
    for (const day of days) {
      const sw = picks.withSwitch[norm];
      const lead = byNorm.get(S.normId((sw && sw.user && (!sw.day || sw.day === day)) ? sw.user : s.withUser)) || null;
      const pick = (picks.day[day] || {})[norm];
      const mateJobs = jobs.filter(j => !dead(j) && S.assignedList(j).some(a => S.normId(a) === norm) && londonDay(S.effSchedule(j, norm).scheduledAt) === day);
      const away = offOn(mate, day) || mateJobs.some(j => j.college) || (pick && pick.kind === "none");
      // A day chosen for them by hand (a project, the yard, their own jobs) wins over following.
      const ownDay = mateJobs.some(j => !(j.mateOf && j.mateOf[norm]) && !j.college);
      const follow = !away && !ownDay && lead && lead.active && !offOn(lead, day);
      const wanted = new Set();
      if (follow) for (const j of jobs) {
        if (dead(j) || j.college || j.fleetRenewal || j.renewalType) continue;
        if (!S.assignedList(j).some(a => S.normId(a) === lead.norm)) continue;
        if (londonDay(S.effSchedule(j, lead.norm).scheduledAt) !== day) continue;
        if ((j.seriesId || j.fallback) && S.engineerHasOtherJobThatDay(j, jobs, lead.norm)) continue;   // the lead's own day job has stepped aside
        const on = S.assignedList(j).some(a => S.normId(a) === norm);
        if (!on && S.DONE_STATES.has(lc(S.effStatus(j, lead.norm)))) continue;                          // finished before they joined
        wanted.add(j.id);
        if (!on || !(j.mateOf && j.mateOf[norm] && S.normId(j.mateOf[norm]) === lead.norm)) {
          if (on && !(j.mateOf && j.mateOf[norm])) continue;                                             // on it in their own right
          const up = await S.addEngineerToJob(env, tid, j.id, mate.username, { follow: lead.username, quiet: true, note: `${mate.name} added — works with ${lead.name}.` });
          if (up) { out.added++; Object.assign(j, up); }
        }
      }
      // Off anything they are only on because of a lead they are no longer with that day.
      for (const j of mateJobs) {
        if (!(j.mateOf && j.mateOf[norm]) || wanted.has(j.id)) continue;
        const up = await S.removeEngineerFromJob(env, tid, j.id, mate.username, { onlyIfNotStarted: true, note: `${mate.name} taken off — no longer with ${j.mateOf[norm]} that day.` });
        if (up) { out.removed++; Object.assign(j, up); }
      }
      // One message for the day, once the lead's jobs can be seen.
      if (follow && wanted.size) {
        const seen = jobs.some(j => wanted.has(j.id) && S.assignedList(j).some(a => S.normId(a) === norm) && S.releaseVisibleNowFor(j, mate.username, jobs));
        const key = day + ":" + lead.norm;
        if (seen && state.told[norm] !== key) {
          state.told[norm] = key; stateDirty = true;
          out.told.push(mate.username);
          const when = day === today ? "Today" : (day === addDays(today, 1) ? "Tomorrow" : dayLabel(day));
          await sendToUser(env, tid, mate.username, { title: `${when} you're with ${lead.first}`, body: `${wanted.size} job${wanted.size === 1 ? "" : "s"} on your list. When either of you changes a job, it changes for both.`, url: "/engineer-jobs.html", tag: "tm-with:" + day }).catch(() => {});
        }
      }
    }
  }
  if (stateDirty) await cfgWrite(env, tid, STATE_KEY(tid), state);
  return out;
}

/* ───────────────────────── the timer (every 5 minutes) ───────────────────────── */
// Day jobs look after themselves: one that stepped aside comes back if the other
// job is taken away; a finished day closes itself; leftovers are cleared.
async function tidyDayJobs(env, tid, now) {
  // Only the last fortnight's day jobs are looked at (by booked day, an indexed
  // read) — never every day job ever made.
  const tm = (await windowJobs(env, tid, addDays(now.date, -14), addDays(now.date, 7))).filter(j => String(j.id || "").startsWith("tm:"));
  if (!tm.length) return { closed: 0 };
  const live = tm.filter(j => !S.DONE_STATES.has(lc(j.status)));
  if (!live.length) return { closed: 0 };
  const today = now.date;
  let closed = 0, around = null;
  for (const j of live) {
    const day = (j.tomorrow && j.tomorrow.day) || londonDay(j.scheduledAt);
    const started = S.assignedList(j).some(a => S.autoJobStarted(j, S.normId(a)));
    const over = day < today || (day === today && now.hour >= CLOSE_HOUR);
    if (over) {
      const at = new Date().toISOString();
      if (j.seriesSkipped) { await env.DB.prepare("DELETE FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, j.id).run(); continue; }   // it stepped aside all day — nothing to keep
      // Opened by the engineer → Complete. Never opened → Closed, so the scheduler
      // still shows (greyed) where they were planned to be.
      const to = started ? "Complete" : "Closed Jobs";
      j.status = to; j.updatedAt = at; j.closedAt = j.closedAt || at;
      if (j.engStatus) for (const k of Object.keys(j.engStatus)) j.engStatus[k] = { status: to, at, by: "tomorrow" };
      (j.statusHistory ||= []).push({ status: to, at, by: "tomorrow" });
      (j.events ||= []).push({ at, by: "system", type: "note", note: started ? "Day job — closed by itself at the end of the day." : "Day job — closed by itself. Nobody opened it." });
      await S.saveJob(env, tid, j);
      try { await env.DB.prepare("UPDATE job_time_segments SET ended_at=?, auto_closed=1 WHERE tenant_id=? AND job_id=? AND ended_at IS NULL").bind(at, tid, j.id).run(); } catch {}
      closed++; continue;
    }
    if (j.seriesSkipped && !started) {
      // It stepped aside for another job. If that job has gone, it comes back.
      if (!around) around = await windowJobs(env, tid, today, addDays(today, 5));
      const copy = { ...j, seriesSkipped: false };
      if (!S.engineerHasOtherJobThatDay(copy, around)) {
        j.seriesSkipped = false; j.releaseNotified = false; j.releaseNotifiedBy = undefined; j.updatedAt = new Date().toISOString();
        await S.saveJob(env, tid, j);
        try { await S.reconcileRelease(env, tid, j, around); } catch {}
      }
    }
  }
  return { closed };
}
// ── Project day jobs close themselves at night (29 Dec 2026) ─────────────────
// A project job is a day's work on a project: it needs no paperwork, so nobody
// ever closed one, and hundreds sat at "Scheduled" for months. From 20:00 each
// night, any project job whose booked day is over is closed:
//   • opened by an engineer (a status tap / recorded time) → Complete;
//   • never opened → Closed Jobs (greyed on the scheduler — where they were planned);
//   • a drip / standby day that stepped aside for other work and was never
//     opened → removed (it was never anyone's day).
// Left alone: a "rolling" job — booked for an earlier day but worked on since, within
// the last PD_INUSE_DAYS days (the gap covers a weekend; it closes the first night it
// has gone quiet), a job somebody must finish by hand (needsAPerson), anything parked (On Hold…)
// or in an office category, college and van-appointment jobs, and the Tomorrow
// day jobs (they have their own tidy above). At most PD_BATCH a run, so a backlog
// clears over a few five-minute ticks instead of one long one.
const PD_BATCH = 25, PD_INUSE_DAYS = 3, PD_LIVE = new Set(["scheduled", "travelling", "in progress"]);
// A project job somebody must finish by hand is never closed for them: one with a
// requirement ticked (risk assessment, signature, photo, note), a checklist, its
// own certificate or record, or one passed to a subcontractor.
const needsAPerson = j => !!(j.requiresRA || j.requiresSignature || j.requiresPhoto || j.requiresNote
  || j.siteAudit || (Array.isArray(j.auditItems) && j.auditItems.length)
  || j.firestopping || j.elecTest || j.emTest || j.pat || j.pumpMaintenance || j.subcontract);
export async function sweepProjectDays(env, tid = 1, nowArg) {
  const now = nowArg || S.londonNow();
  if (now.hour < CLOSE_HOUR) return { skipped: "early" };
  const key = `sla:projdays:${tid}`;
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first();
    if (row && row.value === now.date) return { skipped: "done" };
  } catch {}
  const today = now.date;
  const jobs = (await windowJobs(env, tid, addDays(today, -400), today)).filter(j =>
    (S.jobIsProject(j) || j.projectId) && !String(j.id || "").startsWith("tm:") && !j.college && !j.fleetRenewal
    && PD_LIVE.has(lc(j.status)) && !needsAPerson(j));
  // The last day anybody recorded time on each job, over the last few days (one indexed read).
  const lastUsed = new Map();
  try {
    const [ty, tm2, td] = addDays(today, -PD_INUSE_DAYS).split("-").map(Number);
    const since = new Date(S.londonInstant(ty, tm2, td, 0, 0)).toISOString();
    const rows = (await env.DB.prepare("SELECT job_id, MAX(started_at) AS last FROM job_time_segments WHERE tenant_id=? AND started_at>=? GROUP BY job_id").bind(tid, since).all()).results || [];
    for (const r of rows) lastUsed.set(r.job_id, londonDay(r.last));
  } catch {}
  const endDay = j => {
    let d = londonDay(j.scheduledEnd || j.scheduledAt) || londonDay(j.scheduledAt);
    for (const s of Object.values(j.engSchedule || {})) { const x = londonDay((s && (s.scheduledEnd || s.scheduledAt)) || ""); if (x && x > d) d = x; }
    return d;
  };
  // "Rolling" = worked on, lately, on a day AFTER the one it was booked for.
  const rolling = (j, d) => { const u = lastUsed.get(j.id); return !!u && u > d; };
  const due = jobs.filter(j => { const d = endDay(j); return d && (d < today ? !rolling(j, d) : d === today); });
  const out = { closed: 0, completed: 0, removed: 0, left: Math.max(0, due.length - PD_BATCH) };
  const batch = due.slice(0, PD_BATCH);
  // Time recorded against a job counts as "opened", whatever its status says.
  const timed = new Set();
  if (batch.length) {
    try {
      const rows = (await env.DB.prepare(`SELECT DISTINCT job_id FROM job_time_segments WHERE tenant_id=? AND job_id IN (${batch.map(() => "?").join(",")})`).bind(tid, ...batch.map(j => j.id)).all()).results || [];
      for (const r of rows) timed.add(r.job_id);
    } catch {}
  }
  for (const j of batch) {
    const at = new Date().toISOString();
    const started = timed.has(j.id) || S.assignedList(j).some(a => S.autoJobStarted(j, S.normId(a)))
      || (j.statusHistory || []).some(h => PD_LIVE.has(lc(h && h.status)) && lc(h.status) !== "scheduled");
    if ((j.seriesSkipped) && !started) {
      await env.DB.prepare("DELETE FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, j.id).run();
      out.removed++; continue;
    }
    const to = started ? "Complete" : "Closed Jobs";
    j.status = to; j.updatedAt = at; j.closedAt = j.closedAt || at;
    if (j.engStatus) for (const k of Object.keys(j.engStatus)) j.engStatus[k] = { status: to, at, by: "auto" };
    (j.statusHistory ||= []).push({ status: to, at, by: "auto" });
    (j.events ||= []).push({ at, by: "system", type: "note", note: started ? "Project day — closed by itself once the day was over." : "Project day — closed by itself. Nobody opened it." });
    await S.saveJob(env, tid, j);
    // A clock left running stops the way a forgotten one always has: about 7pm on
    // the day it started (or an hour after it started), never later than now — and
    // it is marked, so Daily Labour asks for the real finish instead of trusting it.
    try {
      const open = (await env.DB.prepare("SELECT id, started_at FROM job_time_segments WHERE tenant_id=? AND job_id=? AND ended_at IS NULL").bind(tid, j.id).all()).results || [];
      for (const s of open) {
        const plus1 = Date.parse(s.started_at) + 3600000, seven = Date.parse(londonDay(s.started_at) + "T18:00:00Z");
        const end = new Date(Math.min(Date.parse(at), Math.max(plus1, seven || plus1))).toISOString();
        await env.DB.prepare("UPDATE job_time_segments SET ended_at=?, auto_closed=1 WHERE id=? AND tenant_id=?").bind(end, s.id, tid).run();
      }
    } catch {}
    if (started) out.completed++; else out.closed++;
  }
  if (!out.left) {
    try { await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, key, today).run(); } catch {}
  }
  return out;
}

function lateDue(now, working) {
  const m = now.minute, h = now.hour;
  return working ? (h >= 17 && h < 22 && (m < 5 || (m >= 30 && m < 35))) : (h >= 8 && h <= 20 && m < 5);
}
function slotOf(now) { const m = now.hour * 60 + now.minute; return m >= APPLY_MIN ? "apply" : (m >= WARN_MIN ? "warn" : ""); }
async function notify(env, tid, cfg, payload) {
  const seen = new Set();
  for (const u of cfg.notify) { const k = S.normId(u); if (seen.has(k)) continue; seen.add(k); await sendToUser(env, tid, u, payload).catch(() => {}); }
}
function summaryLines(people) {
  const by = k => people.filter(p => p.state === k);
  const decide = by("decide"), carry = people.filter(p => p.state === "auto" || p.state === "set"), withs = by("with"), booked = by("booked"), off = people.filter(p => p.state === "off" || p.state === "notin"), unset = by("unset");
  return { decide, carry, withs, booked, off, unset };
}
export async function sweepTomorrow(env, tid = 1) {
  const now = S.londonNow();
  const cfg = await getConfig(env, tid);
  // Day jobs already made keep looking after themselves even if it is switched off again.
  try { await tidyDayJobs(env, tid, now); } catch (e) { console.error("tomorrow tidy:", e); }
  if (!cfg.enabled) return { off: true };
  try { await mirrorMates(env, tid, { cfg }); } catch (e) { console.error("tomorrow mirror:", e); }
  const holidays = await S.fallbackHolidaySet(env, tid, Number(now.date.slice(0, 4)));
  const working = now.dow !== 0 && now.dow !== 6 && !holidays.has(now.date);
  const target = S.nextWorkingDay(now.date, holidays);
  const state = await cfgRead(env, tid, STATE_KEY(tid), {});
  const slot = working ? slotOf(now) : "apply";       // a weekend / bank holiday: the 5pm step already ran, keep it true
  if (!slot) return { target };
  const tag = "tomorrow:" + target;
  if (slot === "warn") {
    if (state.warn === target) return { target };
    const plan = await buildPlan(env, tid, target);
    const g = summaryLines(plan.people);
    const label = dayLabel(target);
    const line = (list, f) => list.map(f).join(", ");
    if (g.decide.length) {
      const body = g.decide.map(p => `• ${p.name} — ${p.suggestions && p.suggestions[0] ? p.suggestions[0].label || ("with " + first(p.suggestions[0].name)) : "the yard"}${p.reason ? " (" + p.reason + ")" : ""}`).join("\n")
        + (g.carry.length ? `\n\nCarrying on: ${line(g.carry, p => `${first(p.name)} at ${p.place.label}`)}` : "")
        + (g.withs.length ? `\nWith: ${line(g.withs, p => `${first(p.name)} with ${first(p.lead.name)}`)}` : "")
        + (g.unset.length ? `\nNo setting yet: ${line(g.unset, p => first(p.name))}` : "")
        + "\n\nAt 5pm anyone left gets the first suggestion.";
      await notify(env, tid, cfg, { title: `${label}: ${g.decide.length} ${g.decide.length === 1 ? "person needs" : "people need"} a decision`, body, url: "/tomorrow.html", tag, actionable: true });
    } else {
      await notify(env, tid, cfg, { title: `✅ ${label} is covered`, body: `${g.carry.length} carrying on, ${g.booked.length} already booked${g.withs.length ? ", " + g.withs.length + " with their lead" : ""}${g.off.length ? ", " + g.off.length + " off" : ""}.${g.unset.length ? " No setting yet: " + line(g.unset, p => first(p.name)) + "." : ""}`, url: "/tomorrow.html", tag });
    }
    state.warn = target; await cfgWrite(env, tid, STATE_KEY(tid), { ...(await cfgRead(env, tid, STATE_KEY(tid), {})), warn: target });
    return { target, warned: g.decide.length };
  }
  // 17:00 and after: make the day for anyone who still has nothing.
  const firstRun = state.apply !== target;
  // Once the 5pm step has run, the whole plan is only re-checked now and then
  // (it reads every job): on the half hour until 10pm on a working day, hourly in
  // the daytime on a weekend or bank holiday. Pairs are still kept in step every tick.
  if (!firstRun && !lateDue(now, working)) return { target };
  const plan = await buildPlan(env, tid, target);
  const todo = plan.people.some(p => p.state === "auto" || p.state === "decide");
  let res = { made: [], decided: [] };
  if (todo) res = await settle(env, tid, plan, { late: !firstRun });
  if (firstRun) {
    await cfgWrite(env, tid, STATE_KEY(tid), { ...(await cfgRead(env, tid, STATE_KEY(tid), {})), apply: target });
    const label = dayLabel(target);
    const outcome = res.decided.length
      ? { title: `${label} is set`, body: "Given the first suggestion:\n" + res.decided.map(d => `• ${d.name} — ${d.what}`).join("\n") }
      : { title: `${label} is set`, body: "Everyone has a job or is off." };
    try { await resolveNotificationsByTag(env, tid, tag, outcome); } catch {}
    if (res.decided.length) await notify(env, tid, cfg, { title: `${label}: ${res.decided.length} given the first suggestion`, body: res.decided.map(d => `• ${d.name} — ${d.what}`).join("\n"), url: "/tomorrow.html", tag: "tomorrow-set:" + target });
  } else if (res.decided.length) {
    await notify(env, tid, cfg, { title: `${dayLabel(target)} changed`, body: res.decided.map(d => `• ${d.name} — ${d.what}`).join("\n"), url: "/tomorrow.html", tag: "tomorrow-late:" + target });
  }
  if (res.made.length || res.decided.length) { try { await mirrorMates(env, tid, { cfg }); } catch {} }
  return { target, made: res.made.length, decided: res.decided.length, firstRun };
}
// The office deleted a day job by hand: don't make it again for that day.
export async function noteDeleted(env, tid, jobId, by) {
  const m = /^tm:(.+):(\d{4}-\d{2}-\d{2})$/.exec(String(jobId || ""));
  if (!m) return;
  const today = S.londonNow().date;
  if (m[2] < today) return;
  const picks = await getPicks(env, tid);
  (picks.day[m[2]] ||= {})[m[1]] = { kind: "none", by: by || "", at: new Date().toISOString(), deleted: true };
  await savePicks(env, tid, picks, today);
}
// Who a "works with" person was with on a day — read off the jobs themselves.
export async function withLeadOn(env, tid, day) {
  const out = {};
  try {
    for (const j of await windowJobs(env, tid, day, day)) {
      if (dead(j) || !j.mateOf) continue;
      for (const [mate, lead] of Object.entries(j.mateOf)) if (londonDay(S.effSchedule(j, mate).scheduledAt) === day) out[mate] = lead;
    }
  } catch {}
  return out;
}

/* ───────────────────────── routes ───────────────────────── */
function personOut(st) {
  const o = { username: st.username, name: st.name, mode: st.mode, state: st.state };
  for (const k of ["why", "jobs", "count", "by", "reason", "note", "suggestions", "place", "lastDay", "tm", "lead", "doing", "switched", "other"]) if (st[k] !== undefined) o[k] = st[k];
  return o;
}
export async function handle(request, env, ctx, url, sess) {
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/tomorrow(?=\/|$)/, "") || "/";
  const q = url.searchParams;
  const out = (o, status = 200) => json(o, { status }, env, request);
  const bad = (m, s = 400) => error(m, s, env, request);
  if (!sess) return bad("Not authenticated", 401);
  const tid = sess.tenantId, me = sess.user.username;
  const body = async () => { try { return await request.json(); } catch { return {}; } };

  // ── an engineer's own live projects (anyone logged in) ──
  if (sub === "/my-projects" && method === "GET") {
    const list = await teamProjectsFor(env, tid, me);
    const today = S.londonNow().date;
    // Their job on each project today, if there is one, so the page can open it.
    let jobs = [];
    try { jobs = (await windowJobs(env, tid, today, today)).filter(j => !dead(j) && S.assignedList(j).some(a => S.normId(a) === S.normId(me)) && londonDay(S.effSchedule(j, S.normId(me)).scheduledAt) === today && S.releaseVisibleNowFor(j, me, [])); } catch {}
    const P = indexProjects(await loadProjects(env, tid));
    for (const p of list) { const j = jobs.find(x => { const pr = projectOfJob(x, P); return pr && pr.id === p.id; }); p.todayJob = j ? j.id : ""; }
    return out({ ok: true, projects: list.map(p => ({ id: p.id, number: p.number, name: p.name, postcode: p.postcode, todayJob: p.todayJob })) });
  }

  const office = await canSeeMoney(env, tid, me);            // Full Access, or office staff
  if (!office) return bad("Office only", 403);
  const perms = await permissionsFor(env, tid, me);
  const director = perms.FullAccess === "Yes";
  const today = S.londonNow().date;

  // ── a project's team ──
  if (sub === "/team" && method === "GET") {
    const id = String(q.get("project") || "");
    const [projects, jobs, cfg, staff] = await Promise.all([loadProjects(env, tid), projectJobs(env, tid), getConfig(env, tid), loadStaff(env, tid)]);
    const P = indexProjects(projects), p = P.byId.get(id);
    if (!p) return bad("Project not found", 404);
    const t = buildTeams(P, jobs, cfg, today).get(p.id);
    const byNorm = new Map(staff.map(u => [u.norm, u]));
    const nameOf = n => (byNorm.get(n) || {}).name || n;
    const members = [...t].map(([n, how]) => ({ norm: n, username: (byNorm.get(n) || {}).username || n, name: nameOf(n), how })).sort((a, b) => a.name.localeCompare(b.name));
    const others = staff.filter(u => u.field && !t.has(u.norm)).map(u => ({ norm: u.norm, username: u.username, name: u.name, removed: p.remove.includes(u.norm) }));
    return out({ ok: true, project: projOut(p), live: p.live, members, others });
  }
  if (sub === "/team" && method === "POST") {
    const b = await body();
    const projects = await loadProjects(env, tid);
    const p = projects.find(x => x.id === String(b.project || ""));
    if (!p) return bad("Project not found", 404);
    const norm = S.normId(b.username || "");
    if (!norm) return bad("Pick a person.");
    const add = new Set(p.add), remove = new Set(p.remove);
    if (b.on) { add.add(norm); remove.delete(norm); } else { add.delete(norm); remove.add(norm); }
    await env.DB.prepare("UPDATE projects SET data=json_set(COALESCE(data,'{}'),'$.team',json(?)), updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify({ add: [...add], remove: [...remove], by: me, at: new Date().toISOString() }), new Date().toISOString(), tid, p.id).run();
    return json({ ok: true }, { status: 200, headers: { "X-Audit-Note": encodeURIComponent(`${b.on ? "Added" : "Took"} ${b.username} ${b.on ? "to" : "off"} the team — ${p.name}`) } }, env, request);
  }

  // ── the day ──
  if (sub === "/plan" && method === "GET") {
    const holidays = await S.fallbackHolidaySet(env, tid, Number(today.slice(0, 4)));
    const day = isDay(q.get("day")) ? q.get("day") : S.nextWorkingDay(today, holidays);
    const plan = await buildPlan(env, tid, day);
    const now = S.londonNow();
    const cfg = plan.ctx.cfg;
    const state = await cfgRead(env, tid, STATE_KEY(tid), {});
    const staff = plan.ctx.staff.filter(u => u.field).map(u => ({ username: u.username, name: u.name, setting: cfg.people[u.norm] || null }));
    return out({ ok: true, day, label: dayLabel(day), today, isNext: day === S.nextWorkingDay(today, holidays), enabled: cfg.enabled, director,
      applied: state.apply === day, warned: state.warn === day, nowMin: now.hour * 60 + now.minute,
      start: cfg.start, hours: cfg.hours, yardProjectId: cfg.yardProjectId, notify: cfg.notify,
      people: plan.people.map(personOut), staff,
      projects: plan.ctx.projects.filter(p => p.live).map(projOut).sort((a, b) => a.name.localeCompare(b.name)) });
  }
  if (sub === "/config" && method === "POST") {
    const b = await body();
    const cfg = await getConfig(env, tid);
    const [staff, projects] = await Promise.all([loadStaff(env, tid), loadProjects(env, tid)]);
    const byNorm = new Map(staff.map(u => [u.norm, u]));
    let note = "";
    if (b.enabled !== undefined) {
      if (!director) return bad("Only a director can switch Tomorrow on or off.", 403);
      cfg.enabled = !!b.enabled; note = cfg.enabled ? "Switched Tomorrow ON" : "Switched Tomorrow off";
    }
    if (b.start !== undefined) { if (!HM.test(String(b.start))) return bad("Start time should look like 08:00."); cfg.start = String(b.start).padStart(5, "0"); }
    if (b.hours !== undefined) cfg.hours = Math.max(1, Math.min(12, Number(b.hours) || 8));
    if (b.yardProjectId !== undefined) cfg.yardProjectId = projects.some(p => p.id === String(b.yardProjectId) && p.live) ? String(b.yardProjectId) : "";
    if (b.person && b.person.username) {
      const u = byNorm.get(S.normId(b.person.username));
      if (!u) return bad("Person not found", 404);
      if (!b.person.mode) { delete cfg.people[u.norm]; note = `Tomorrow setting cleared — ${u.name}`; }
      else {
        const c = cleanPerson(b.person, byNorm, projects.filter(p => p.live));
        if (!c) return bad("Pick a setting.");
        if (c.error) return bad(c.error);
        if (c.mode === "with" && S.normId(c.withUser) === u.norm) return bad("They can't work with themselves.");
        cfg.people[u.norm] = c;
        note = `Tomorrow setting — ${u.name}: ${c.mode}`;
      }
    }
    cfg.updatedBy = me; cfg.updatedAt = new Date().toISOString();
    await cfgWrite(env, tid, CFG_KEY(tid), { enabled: cfg.enabled, start: cfg.start, hours: cfg.hours, yardProjectId: cfg.yardProjectId, notify: cfg.notify, people: cfg.people, updatedBy: cfg.updatedBy, updatedAt: cfg.updatedAt });
    if (cfg.enabled) ctx?.waitUntil(mirrorMates(env, tid, { cfg }).catch(() => {}));
    return json({ ok: true, enabled: cfg.enabled }, { status: 200, headers: note ? { "X-Audit-Note": encodeURIComponent(note) } : {} }, env, request);
  }
  // One tap on the day's screen.
  if (sub === "/decide" && method === "POST") {
    const b = await body();
    const holidays = await S.fallbackHolidaySet(env, tid, Number(today.slice(0, 4)));
    const day = isDay(b.day) ? b.day : S.nextWorkingDay(today, holidays);
    if (day < today) return bad("That day has gone.");
    const plan = await buildPlan(env, tid, day);
    const c = plan.ctx;
    // Switched off = a preview only: nothing is made and nobody is told.
    if (!c.cfg.enabled) return bad("Tomorrow is switched off, so nothing can be chosen yet. A director switches it on at the top of the page.", 409);
    const u = c.byNorm.get(S.normId(b.username || ""));
    if (!u || !u.field) return bad("Person not found", 404);
    const st = plan.people.find(p => p.norm === u.norm);
    const kind = String(b.kind || "");
    const stamp = { by: me, at: new Date().toISOString() };
    const dayPicks = (c.picks.day[day] ||= {});
    let did = "";
    if (kind === "project") {
      const p = c.P.byId.get(String(b.projectId || ""));
      if (!p || !p.live) return bad("That project isn't live.");
      dayPicks[u.norm] = { kind: "project", projectId: p.id, ...stamp };
      await savePicks(env, tid, c.picks, today);
      if (st.state !== "booked" && st.state !== "off") await makeDayJob(env, tid, c, u, { kind: "project", project: projOut(p) }, "pick");
      did = `${u.name} — ${p.name}`;
    } else if (kind === "yard") {
      dayPicks[u.norm] = { kind: "yard", ...stamp };
      await savePicks(env, tid, c.picks, today);
      const y = yardPick(c);
      if (st.state !== "booked" && st.state !== "off") await makeDayJob(env, tid, c, u, y.kind === "project" ? { kind: "project", project: y.project } : { kind: "yard" }, "pick");
      did = `${u.name} — the yard`;
    } else if (kind === "jobs") {
      const sg = (st.suggestions || []).find(x => x.kind === "jobs");
      if (!sg) return bad("Those jobs have gone — refresh and look again.", 409);
      const done = await assignJobs(env, tid, c, u, sg.legs, me);
      if (!done.length) return bad("Those jobs have just been booked by someone else — refresh and look again.", 409);
      delete dayPicks[u.norm]; await savePicks(env, tid, c.picks, today);
      did = `${u.name} — ${done.length} job${done.length === 1 ? "" : "s"}`;
    } else if (kind === "none") {
      dayPicks[u.norm] = { kind: "none", ...stamp };
      await savePicks(env, tid, c.picks, today);
      await dropDayJob(env, tid, u.norm, day);
      did = `${u.name} — not in`;
    } else if (kind === "with") {
      const s = c.cfg.people[u.norm];
      if (!s || s.mode !== "with") return bad("They aren't set to work with anyone.");
      const lead = c.byNorm.get(S.normId(b.withUser || ""));
      if (!lead || lead.norm === u.norm) return bad("Pick who they are with.");
      if (S.normId(s.withUser) === lead.norm && b.scope !== "day") delete c.picks.withSwitch[u.norm];      // back to their usual lead
      else c.picks.withSwitch[u.norm] = b.scope === "day" ? { user: lead.username, day, ...stamp } : { user: lead.username, ...stamp };
      delete dayPicks[u.norm];
      await savePicks(env, tid, c.picks, today);
      await dropDayJob(env, tid, u.norm, day);
      did = `${u.name} — with ${lead.name}${b.scope === "day" ? " for the day" : ""}`;
    } else if (kind === "clear") {
      delete dayPicks[u.norm];
      await savePicks(env, tid, c.picks, today);
      await dropDayJob(env, tid, u.norm, day);
      did = `${u.name} — back to their usual setting`;
    } else return bad("Unknown choice.");
    // Bring the mirrored jobs and (after 5pm) the day jobs into line straight away.
    try { await mirrorMates(env, tid, { cfg: c.cfg }); } catch {}
    const state = await cfgRead(env, tid, STATE_KEY(tid), {});
    if (c.cfg.enabled && state.apply === day && (kind === "clear" || kind === "with")) { try { await settle(env, tid, await buildPlan(env, tid, day), { late: true }); await mirrorMates(env, tid, { cfg: c.cfg }); } catch {} }
    return json({ ok: true }, { status: 200, headers: { "X-Audit-Note": encodeURIComponent(`Tomorrow (${dayLabel(day)}): ${did}`) } }, env, request);
  }
  return bad("Not found", 404);
}
