// VAN CONDITION CHECKS (/van-condition/*) — a director looks round each van at the
// office: how the inside is kept, and dents / scratches on the outside.
//
// NOT the weekly safety check (vancheck.js, done by the driver) and NOT the
// handover (fleet.js). FULL ACCESS ONLY on every route: which van is next is meant
// to be a surprise, so nobody else can see the list.
//
//   • The FIRST check on a van is announced. It records every mark already on the
//     van and sets the STANDARD: later scores are judged against its scores.
//   • After that, one check per van per calendar quarter, in an order the portal
//     picks at random and only a director can see.
//   • Marks (dents, scratches) carry forward from check to check until they are
//     ticked as repaired; anything added on a later check is "new since last time"
//     and is stamped with whoever had the van between the two checks.
//
// One draft per van. Photos go straight to the server as they are taken (a slot
// update is one atomic json_set, so uploads and the autosave can't undo each
// other). A finished check is locked; only the newest one can be reopened.

import { corsHeaders, json, error } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { signedFileUrl, verifyFileSig, fileSigningEnabled } from "../lib/filesign.js";
import { onceMigration } from "../lib/once.js";
import { sendToUser } from "./push.js";

// `std` = compared with the van's FIRST check (the standard); the rest are
// compared with the LAST check (what has changed since).
export const SLOTS = [
  { id: "front", label: "Front", req: true },
  { id: "passenger", label: "Passenger side", req: true },
  { id: "back", label: "Back", req: true },
  { id: "driver", label: "Driver side", req: true },
  { id: "cab", label: "Cab", req: true, std: true },
  { id: "load", label: "Load area", req: true, std: true },
  { id: "extra", label: "Roof or anything else", req: false },
];
export const SCORES = [
  { id: "outside", label: "Outside — clean", low: "Filthy, can't read the signwriting", high: "Washed, looks right turning up at a customer's" },
  { id: "cab", label: "Cab — clean and tidy", low: "Rubbish, food, mud everywhere", high: "No rubbish, wiped down, floor clear" },
  { id: "load", label: "Load area — tidy", low: "Can't walk in or find anything", high: "Floor clear, swept, everything has a place" },
  { id: "tools", label: "Tools and stock — stored properly", low: "Loose, damaged or could fly forward", high: "Racked, secured and looked after" },
  { id: "damage", label: "Inside — looked after", low: "Broken trim, torn seats, burns", high: "No damage beyond normal wear" },
];
const SLOT_IDS = new Set(SLOTS.map(s => s.id)), SCORE_IDS = new Set(SCORES.map(s => s.id));

const regKey = r => String(r || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
const pj = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const nowOf = env => env.__vcNow ? new Date(env.__vcNow) : new Date();
const londonDay = d => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
export function quarterOf(day) { const y = day.slice(0, 4), q = Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1; return `${y}-Q${q}`; }

// ── WHAT THE DRIVERS SAID BEFORE ──
// Every answer given about this van on a weekly check, a one-off check or a
// handover, grouped by question, newest first: who, when, what, their note and the
// photo they took. Questions are matched by id, else by wording (a handover asks for
// a "Locking wheel-nut key", the weekly check for a "Locking Wheel Nut").
const words = s => [...new Set(String(s || "").replace(/\([^)]*\)/g, " ").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(w => w && w !== "and" && w !== "the"))];
export function sameThing(a, b) {
  const x = words(a), y = words(b); if (!x.length || !y.length) return false;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.length === l.length ? s.every(w => l.includes(w)) : s.length >= 2 && s.every(w => l.includes(w));
}
const pretty = id => String(id).replace(/[_-]+/g, " ").trim().replace(/^./, c => c.toUpperCase());
const WORD = { ok: "OK", defect: "Defect", present: "Present", missing: "Missing", not_required: "Not required" };
export function pastAnswers({ settings, checks, handovers, nameOf, upTo }) {
  const S = settings || {}, equip = S.equipment || [], list = S.checklist || [];
  const items = [...equip.map(i => ({ id: i.id, label: i.label || pretty(i.id), equip: true, hist: [] })), ...list.map(i => ({ id: i.id, label: i.label || pretty(i.id), equip: false, hist: [] }))];
  const damage = [];
  const add = (r, src, at) => {
    const it = pj(r.items, {}) || {}; if (it.skipped || !at || (upTo && at > upTo)) return;
    const own = {}; for (const c of [...((it.custom || {}).checklist || []), ...((it.custom || {}).equipment || [])]) if (c && c.id) own[c.id] = c.label;
    const by = nameOf(r.username), slots = it.slotPhotos || {};
    for (const id of Object.keys(it.answers || {})) {
      const v = it.answers[id]; if (!v) continue;
      const m = (it.answerMeta || {})[id] || {}, label = m.itemLabel || own[id] || (src === "handover" && r.labels && r.labels[id]) || pretty(id);
      let g = items.find(i => i.id === id) || items.find(i => sameThing(i.label, label));
      if (!g) items.push(g = { id: "old:" + id, label, equip: false, hist: [] });
      const issue = m.tone ? m.tone === "issue" : (v === "defect" || v === "missing");
      const pk = slots[id] || slots[Object.keys(slots).find(k => sameThing(pretty(k), g.label))] || "";
      g.hist.push({ at, by, src, word: m.label || WORD[v] || pretty(v), issue, had: !issue && v !== "not_required", note: str((it.defectNotes || {})[id], 300), photo: /^(vancheck|handover)\//.test(pk) ? pk : "" });
    }
    for (const d of it.damage || []) if (d && (d.note || d.photo)) damage.push({ at, by, src, note: str(d.note, 300), photo: /^handover\//.test(d.photo || "") ? d.photo : "" });
  };
  for (const c of checks) add(c, /^cvc-/.test(c.week || "") ? "one-off" : "weekly", c.checked_at);
  for (const h of handovers) add(h, "handover", h.completed_at);
  const newest = (a, b) => String(b.at).localeCompare(String(a.at));
  for (const i of items) i.hist.sort(newest);
  return { items: items.filter(i => i.equip || i.hist.length), damage: damage.sort(newest) };
}
async function loadPast(env, tid, reg, upTo, N) {
  const [st, tpl, c, h] = await Promise.all([cfgGet(env, "vancheck:settings"), cfgGet(env, `handover:template:${tid}`),
    env.DB.prepare("SELECT username, week, checked_at, items FROM vehicle_checks WHERE tenant_id=? AND UPPER(REPLACE(vehicle,' ',''))=? AND checked_at IS NOT NULL").bind(tid, reg).all(),
    env.DB.prepare("SELECT username, completed_at, items FROM vehicle_handovers WHERE tenant_id=? AND UPPER(REPLACE(reg,' ',''))=? AND status='done'").bind(tid, reg).all().catch(() => ({ results: [] }))]);
  const labels = {}; for (const i of [...((tpl || {}).checklist || []), ...((tpl || {}).equipment || [])]) if (i && i.id) labels[i.id] = i.label;
  return pastAnswers({ settings: st, checks: c.results || [], handovers: (h.results || []).map(r => ({ ...r, labels })), nameOf: u => (N[u] && N[u].name) || u, upTo });
}

const ensure = onceMigration(async function (env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS van_condition_checks (
    id TEXT PRIMARY KEY, tenant_id INTEGER NOT NULL, reg TEXT NOT NULL, kind TEXT, status TEXT,
    driver TEXT, checked_by TEXT, started_at TEXT, done_at TEXT, done_day TEXT, photos TEXT, data TEXT)`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_vancond_reg ON van_condition_checks(tenant_id, reg, status)").run();
  // Two taps (or two directors) can never start two drafts for one van.
  await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_vancond_draft ON van_condition_checks(tenant_id, reg) WHERE status='draft'").run();
});

const PICK_KEY = tid => `vancond:pick:${tid}`, NOTICE_KEY = tid => `vancond:notice:${tid}`;
async function cfgGet(env, key) { const r = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(key).first(); return pj(r && r.value, null); }
async function cfgSet(env, tid, key, v) {
  await env.DB.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, key, JSON.stringify(v)).run();
}

async function names(env, tid) {
  const out = {};
  const { results } = await env.DB.prepare("SELECT username, first_name, last_name, status FROM users WHERE tenant_id=?").bind(tid).all();
  for (const u of results || []) out[u.username] = { name: `${u.first_name || ""} ${u.last_name || ""}`.trim() || u.username, active: !u.status || u.status === "Active" };
  return out;
}
async function assignments(env, tid) {
  try { return (await env.DB.prepare("SELECT reg, username, start_date, end_date FROM vehicle_assignments WHERE tenant_id=? ORDER BY start_date").bind(tid).all()).results || []; }
  catch { return []; }
}
const driverNow = (as, reg) => { const m = as.filter(a => regKey(a.reg) === reg && !a.end_date); return m.length ? m[m.length - 1].username : ""; };
// Everyone who had the van between two checks (a swap day counts for both).
function driversBetween(as, reg, from, to) {
  const out = [];
  for (const a of as) {
    if (regKey(a.reg) !== reg || !a.username) continue;
    if (String(a.start_date || "").slice(0, 10) > to) continue;
    if (a.end_date && String(a.end_date).slice(0, 10) < from) continue;
    if (!out.includes(a.username)) out.push(a.username);
  }
  return out;
}

const photoPrefix = (tid, reg, id) => `vancondition/${tid}/${reg}/${id}/`;
// A small copy made on the phone sits beside each photo. The page only ever shows the
// small ones: a screen full of full-size photos is what makes a phone kill the page.
const THUMB = ".thumb";
async function link(env, origin, key) {
  if (!key || !fileSigningEnabled(env)) return "";
  return signedFileUrl(env, origin, "/van-condition/photo", key, 2 * 86400, { stable: true });
}
async function shape(env, origin, r, N) {
  if (!r) return null;
  const d = pj(r.data, {}) || {}, ph = pj(r.photos, {}) || {};
  const nm = u => (N[u] && N[u].name) || u || "";
  const photos = {}, thumbs = {};
  for (const k of Object.keys(ph)) if (SLOT_IDS.has(k) && ph[k]) { photos[k] = await link(env, origin, ph[k]); thumbs[k] = await link(env, origin, ph[k] + THUMB); }
  const marks = [];
  for (const m of d.marks || []) marks.push({ ...m, url: await link(env, origin, m.photo), thumb: m.photo ? await link(env, origin, m.photo + THUMB) : "", driverNames: (m.drivers || []).map(nm) });
  return { id: r.id, reg: r.reg, kind: r.kind, status: r.status, driver: r.driver || "", driverName: nm(r.driver), by: nm(r.checked_by),
    startedAt: r.started_at, doneAt: r.done_at || "", day: r.done_day || "",
    mileage: d.mileage || "", note: d.note || "", scores: d.scores || {}, below: d.below || [], items: d.items || {}, marks, photos, thumbs, rev: d.rev || "",
    driverPresent: d.driverPresent === true, signature: d.signature || "" };
}

const doneFor = async (env, tid, reg) => (await env.DB.prepare("SELECT * FROM van_condition_checks WHERE tenant_id=? AND reg=? AND status='done' ORDER BY done_at").bind(tid, reg).all()).results || [];

// Only fields the page is meant to send; carried marks keep their recorded facts.
function cleanData(b, prevMarks, prefix) {
  const scores = {};
  for (const k of Object.keys(b.scores || {})) {
    if (!SCORE_IDS.has(k)) continue;
    const s = b.scores[k] || {}, n = Number(s.s);
    scores[k] = { s: Number.isInteger(n) && n >= 1 && n <= 5 ? n : null, note: str(s.note, 300) };
  }
  const items = {};
  for (const k of Object.keys(b.items || {}).slice(0, 60)) {
    const i = b.items[k] || {};
    if (/^[\w-]{1,60}$/.test(k) && k !== "__proto__") items[k] = { a: ["here", "missing", "na"].includes(i.a) ? i.a : "", note: str(i.note, 300) };
  }
  const seen = new Set(), marks = [];
  for (const m of (Array.isArray(b.marks) ? b.marks : []).slice(0, 80)) {
    const id = str(m.id, 40); if (!id || seen.has(id)) continue; seen.add(id);
    const old = prevMarks.get(id);
    if (old) { marks.push({ ...old, repaired: m.repaired === true }); continue; }
    const photo = typeof m.photo === "string" && m.photo.startsWith(prefix) ? m.photo : "";
    marks.push({ id, where: str(m.where, 60), note: str(m.note, 300), photo });
  }
  // A carried mark can only leave the list by being ticked as repaired.
  for (const [id, old] of prevMarks) if (!seen.has(id)) marks.push({ ...old, repaired: false });
  const sig = typeof b.signature === "string" && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.signature) && b.signature.length < 200000 ? b.signature : "";
  return { mileage: str(b.mileage, 12).replace(/[^\d]/g, ""), note: str(b.note, 2000), scores, items, marks, driverPresent: b.driverPresent === true, signature: sig };
}
const openMarks = row => new Map(((pj(row && row.data, {}) || {}).marks || []).filter(m => !m.repaired).map(m => [m.id, { ...m, repaired: false }]));

export async function purgeVan(env, tid, reg) {
  await ensure(env); const rk = regKey(reg); if (!rk) return;
  let cursor; do { const l = await env.JOB_FILES.list({ prefix: `vancondition/${tid}/${rk}/`, cursor }); for (const o of l.objects || []) await env.JOB_FILES.delete(o.key); cursor = l.truncated ? l.cursor : null; } while (cursor);
  await env.DB.prepare("DELETE FROM van_condition_checks WHERE tenant_id=? AND reg=?").bind(tid, rk).run();
}

export async function handle(request, env, ctx, url, sess) {
  const method = request.method.toUpperCase();
  const sub = url.pathname.replace(/^\/van-condition(?=\/|$)/, "") || "/";
  const q = url.searchParams;
  const out = (o, status = 200) => json(o, { status }, env, request);
  const bad = (m, s = 400) => error(m, s, env, request);

  // A photo opened by an <img>, which can't log in: signed links only.
  if (sub === "/photo" && method === "GET") {
    const key = q.get("key") || "";
    if (!key.startsWith("vancondition/")) return bad("Bad key");
    if (!fileSigningEnabled(env) || !(await verifyFileSig(env, key, q))) return bad("Link expired or invalid", 403);
    let obj = await env.JOB_FILES.get(key);
    if (!obj && key.endsWith(THUMB)) obj = await env.JOB_FILES.get(key.slice(0, -THUMB.length));   // taken before small copies existed
    if (!obj) return new Response("Not found", { status: 404, headers: corsHeaders(env, request) });
    return new Response(obj.body, { headers: { ...corsHeaders(env, request), "Content-Type": (obj.httpMetadata && obj.httpMetadata.contentType) || "image/jpeg",
      "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400" } });
  }

  if (!sess) return bad("Not authenticated", 401);
  const tid = sess.tenantId, me = sess.user.username;
  if ((await permissionsFor(env, tid, me)).FullAccess !== "Yes") return bad("Directors only", 403);
  await ensure(env);
  const now = nowOf(env), today = londonDay(now), quarter = quarterOf(today);

  // ── every van, where it's up to, and which one is next ──
  if (sub === "/list" && method === "GET") {
    const [N, as, vRes, cRes, pick, notice] = await Promise.all([names(env, tid), assignments(env, tid),
      env.DB.prepare("SELECT reg, make, model, active, pool FROM vehicles WHERE tenant_id=?").bind(tid).all().catch(() => env.DB.prepare("SELECT reg, make, model, active FROM vehicles WHERE tenant_id=?").bind(tid).all()),
      env.DB.prepare("SELECT id, reg, kind, status, driver, checked_by, done_at, done_day, data FROM van_condition_checks WHERE tenant_id=? ORDER BY done_at").bind(tid).all(),
      cfgGet(env, PICK_KEY(tid)), cfgGet(env, NOTICE_KEY(tid))]);
    const by = {}; for (const c of cRes.results || []) (by[c.reg] = by[c.reg] || []).push(c);
    const vans = [];
    for (const v of vRes.results || []) {
      if (v.active === 0) continue;
      const k = regKey(v.reg), cs = by[k] || [], done = cs.filter(c => c.status === "done"), draft = cs.find(c => c.status === "draft"), last = done[done.length - 1], drv = driverNow(as, k);
      const ld = last ? pj(last.data, {}) || {} : {};
      const sc = Object.values(ld.scores || {}).map(s => s.s).filter(Boolean);
      vans.push({ reg: v.reg, key: k, name: [v.make, v.model].filter(Boolean).join(" "), pool: v.pool === 1, driver: drv, driverName: (N[drv] && N[drv].name) || "",
        checks: done.length, draftId: draft ? draft.id : "", lastId: last ? last.id : "", lastDay: last ? last.done_day : "", lastKind: last ? last.kind : "",
        avg: sc.length ? Math.round(sc.reduce((a, b) => a + b, 0) / sc.length * 10) / 10 : null, below: (ld.below || []).length,
        missing: Object.values(ld.items || {}).filter(i => i.a === "missing").length,
        newMarks: last && last.kind !== "first" ? (ld.marks || []).filter(m => m.foundIn === last.id).length : 0,
        openMarks: (ld.marks || []).filter(m => !m.repaired).length,
        first: !done.length, due: !!last && quarterOf(last.done_day) !== quarter });
    }
    vans.sort((a, b) => (a.pool - b.pool) || a.reg.localeCompare(b.reg));
    const due = vans.filter(v => v.due);
    // The pick stays put until that van is done, so opening the page doesn't reshuffle it.
    let next = pick && pick.quarter === quarter && due.find(v => v.key === pick.key);
    if (!next && due.length) { next = due[crypto.getRandomValues(new Uint32Array(1))[0] % due.length]; await cfgSet(env, tid, PICK_KEY(tid), { quarter, key: next.key }); }
    return out({ ok: true, quarter, today, vans, next: next ? next.key : "", notice: notice || null, slots: SLOTS, scoreDefs: SCORES });
  }

  if (sub === "/pick" && method === "POST") {   // "pick a different one"
    const cur = await cfgGet(env, PICK_KEY(tid));
    const { results: vs } = await env.DB.prepare("SELECT reg FROM vehicles WHERE tenant_id=? AND COALESCE(active,1)<>0").bind(tid).all();
    const { results: cs } = await env.DB.prepare("SELECT reg, MAX(done_day) d FROM van_condition_checks WHERE tenant_id=? AND status='done' GROUP BY reg").bind(tid).all();
    const live = new Set((vs || []).map(v => regKey(v.reg)));
    const due = (cs || []).filter(c => live.has(c.reg) && quarterOf(c.d) !== quarter).map(c => c.reg);
    const pool = due.filter(k => !cur || k !== cur.key); const from = pool.length ? pool : due;
    if (!from.length) return bad("Every van has been checked this quarter", 409);
    const key = from[crypto.getRandomValues(new Uint32Array(1))[0] % from.length];
    await cfgSet(env, tid, PICK_KEY(tid), { quarter, key });
    return out({ ok: true, next: key });
  }

  if (sub === "/start" && method === "POST") {
    const b = await request.json().catch(() => ({})); const reg = regKey(b.reg);
    const { results: vs } = await env.DB.prepare("SELECT reg FROM vehicles WHERE tenant_id=?").bind(tid).all();
    if (!reg || !(vs || []).some(v => regKey(v.reg) === reg)) return bad("Van not found", 404);
    const find = () => env.DB.prepare("SELECT id FROM van_condition_checks WHERE tenant_id=? AND reg=? AND status='draft'").bind(tid, reg).first();
    const d = await find(); if (d) return out({ ok: true, id: d.id, resumed: true });
    const done = await doneFor(env, tid, reg), last = done[done.length - 1];
    const id = `VC-${reg}-${crypto.randomUUID().slice(0, 12)}`;
    const drv = driverNow(await assignments(env, tid), reg);
    try {
      await env.DB.prepare("INSERT INTO van_condition_checks (id, tenant_id, reg, kind, status, driver, checked_by, started_at, photos, data) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(id, tid, reg, done.length ? "check" : "first", "draft", drv, me, now.toISOString(), "{}", JSON.stringify({ scores: {}, marks: [...openMarks(last).values()] })).run();
    } catch (e) { const o = await find(); if (o) return out({ ok: true, id: o.id, resumed: true }); throw e; }
    return out({ ok: true, id });
  }

  if (sub === "/history" && method === "GET") {
    const N = await names(env, tid), rows = await doneFor(env, tid, regKey(q.get("reg")));
    const checks = []; for (const r of rows.reverse()) checks.push(await shape(env, url.origin, r, N));
    return out({ ok: true, checks, slots: SLOTS, scoreDefs: SCORES });
  }

  if (sub === "/notice" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const message = str(b.message, 600);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || b.date < today) return bad("Pick the day of the check (today or later)");
    if (message.length < 10) return bad("Write the message first");
    const N = await names(env, tid), as = await assignments(env, tid);
    const { results: vs } = await env.DB.prepare("SELECT reg FROM vehicles WHERE tenant_id=? AND COALESCE(active,1)<>0").bind(tid).all();
    const to = [...new Set((vs || []).map(v => driverNow(as, regKey(v.reg))).filter(u => u && N[u] && N[u].active))];
    if (!to.length) return bad("No van has a driver to tell");
    const send = env.__vcPush || sendToUser;
    for (const u of to) await send(env, tid, u, { title: "🚐 Van check at the office", body: message, url: "/main.html", tag: `vancond:${b.date}` });
    const rec = { date: b.date, message, at: now.toISOString(), by: (N[me] && N[me].name) || me, to: to.map(u => N[u].name) };
    await cfgSet(env, tid, NOTICE_KEY(tid), rec);
    return out({ ok: true, notice: rec });
  }

  // ── everything below is about one check ──
  const isUpload = sub === "/upload" && method === "POST";
  let fd = null, b = {};
  if (isUpload) { fd = await request.formData().catch(() => null); if (!fd) return bad("No photo received"); }
  else if (method === "POST") b = await request.json().catch(() => ({}));
  const id = str(isUpload ? fd.get("id") : (method === "POST" ? b.id : q.get("id")), 80);
  const row = id ? await env.DB.prepare("SELECT * FROM van_condition_checks WHERE tenant_id=? AND id=?").bind(tid, id).first() : null;
  if (!row) return bad("Check not found", 404);
  const pre = photoPrefix(tid, row.reg, row.id);
  const done = await doneFor(env, tid, row.reg);
  const before = row.status === "done" ? done.filter(r => r.done_at < row.done_at) : done;
  const first = before[0] || null, prev = before[before.length - 1] || null;

  if (sub === "/one" && method === "GET") {
    const N = await names(env, tid), as = await assignments(env, tid);
    const v = ((await env.DB.prepare("SELECT reg, make, model FROM vehicles WHERE tenant_id=?").bind(tid).all()).results || []).find(x => regKey(x.reg) === row.reg) || {};
    const since = prev ? driversBetween(as, row.reg, prev.done_day, row.done_day || today).map(u => (N[u] && N[u].name) || u) : [];
    return out({ ok: true, check: await shape(env, url.origin, row, N), first: await shape(env, url.origin, first, N), prev: prev && prev !== first ? await shape(env, url.origin, prev, N) : null,
      reg: v.reg || row.reg, van: [v.make, v.model].filter(Boolean).join(" "), driversSince: since, newest: row.status === "done" && done[done.length - 1].id === row.id, slots: SLOTS, scoreDefs: SCORES });
  }

  if (sub === "/past" && method === "GET") {
    const p = await loadPast(env, tid, row.reg, row.done_at || now.toISOString(), await names(env, tid));
    return out({ ok: true, ...p });
  }

  if (sub === "/reopen" && method === "POST") {
    if (row.status !== "done" || done[done.length - 1].id !== row.id) return bad("Only the newest finished check on a van can be reopened", 409);
    const r = await env.DB.prepare("UPDATE van_condition_checks SET status='draft', done_at=NULL, done_day=NULL WHERE id=? AND tenant_id=? AND NOT EXISTS (SELECT 1 FROM van_condition_checks WHERE tenant_id=? AND reg=? AND status='draft')").bind(row.id, tid, tid, row.reg).run();
    if (!(r.meta && r.meta.changes)) return bad("There's already a check in progress on this van — finish or delete that first", 409);
    return out({ ok: true });
  }

  if (row.status !== "draft") return bad("This check is finished — reopen it to change it", 409);

  if (isUpload) {
    const f = fd.get("file"), slot = str(fd.get("slot"), 20);
    if (!f || typeof f === "string" || !f.size) return bad("No photo received");
    if (f.size > 15 * 1024 * 1024) return bad("That photo is too big");
    if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(f.type || "")) return bad("That isn't a photo");
    if (slot && !SLOT_IDS.has(slot)) return bad("Unknown photo");
    // `pid` = the phone's own id for this shot, so a re-send after a lost reply
    // overwrites the same file instead of leaving a stray copy.
    const pid = /^[\w-]{8,40}$/.test(fd.get("pid") || "") ? fd.get("pid") : crypto.randomUUID().slice(0, 12);
    const key = `${pre}${slot || "mark"}-${pid}.${f.type.split("/")[1].replace("jpeg", "jpg")}`;
    await env.JOB_FILES.put(key, await f.arrayBuffer(), { httpMetadata: { contentType: f.type } });
    const th = fd.get("thumb");
    if (th && typeof th !== "string" && th.size && th.size < 400000 && th.type === "image/jpeg") await env.JOB_FILES.put(key + THUMB, await th.arrayBuffer(), { httpMetadata: { contentType: "image/jpeg" } });
    if (slot) await env.DB.prepare(`UPDATE van_condition_checks SET photos=json_set(COALESCE(photos,'{}'),'$.${slot}',?) WHERE id=? AND tenant_id=? AND status='draft'`).bind(key, row.id, tid).run();
    return out({ ok: true, key, url: await link(env, url.origin, key), thumb: await link(env, url.origin, key + THUMB) });
  }

  // Work can sit on a phone with no signal and arrive late. Each save carries its own
  // `rev` and the revs that phone has `known`: if the stored one isn't among them, the
  // check was changed on another device since, and nothing is overwritten unasked.
  const stored = (pj(row.data, {}) || {}).rev || "";
  const clash = () => out({ ok: false, conflict: true, rev: stored, error: "This check was changed on another device" }, 409);
  if ((sub === "/save" || (sub === "/finish" && b.data)) && Array.isArray(b.known) && !b.known.includes(stored)) return clash();
  const sameRev = "AND COALESCE(json_extract(data,'$.rev'),'')=?";

  if (sub === "/save" && method === "POST") {
    const d = cleanData(b.data || {}, openMarks(prev), pre); d.rev = str(b.rev, 40);
    const r = await env.DB.prepare(`UPDATE van_condition_checks SET data=? WHERE id=? AND tenant_id=? AND status='draft' ${sameRev}`).bind(JSON.stringify(d), row.id, tid, stored).run();
    if (!(r.meta && r.meta.changes)) return clash();
    return out({ ok: true, rev: d.rev });
  }

  if (sub === "/finish" && method === "POST") {
    const d = b.data ? cleanData(b.data, openMarks(prev), pre) : pj(row.data, {}), ph = pj(row.photos, {}) || {};
    const missing = [];
    for (const s of SLOTS) if (s.req && !ph[s.id]) missing.push(`Photo: ${s.label}`);
    for (const s of SCORES) if (!((d.scores || {})[s.id] || {}).s) missing.push(`Score: ${s.label}`);
    for (const m of d.marks || []) if (!m.foundIn && !(m.where || m.note)) missing.push("Say where each mark is (or remove it)");
    const past = await loadPast(env, tid, row.reg, now.toISOString(), await names(env, tid)), eq = past.items.filter(i => i.equip), kept = {};
    for (const i of eq) {
      const mine = (d.items || {})[i.id] || {};
      if (!mine.a) { missing.push(`Equipment: ${i.label}`); continue; }
      kept[i.id] = { label: i.label, a: mine.a, note: mine.note || "" };
      // Missing now — keep on the record who last said it was there, and when.
      if (mine.a === "missing") { const l = i.hist.find(h => h.had); if (l) kept[i.id].lastHad = { at: l.at, by: l.by, src: l.src }; }
    }
    d.items = kept; d.rev = str(b.rev, 40) || stored;
    if (missing.length) return out({ ok: false, error: "Not finished yet", missing: [...new Set(missing)] }, 400);
    const between = prev ? driversBetween(await assignments(env, tid), row.reg, prev.done_day, today) : [];
    for (const m of d.marks) {
      if (m.foundIn && m.foundIn !== row.id) { if (m.repaired) m.repairedDay = today; continue; }
      m.foundIn = row.id; m.foundDay = today; m.first = row.kind === "first"; m.drivers = m.first ? [] : between;
    }
    // Below the standard = a lower score than that van's own first check.
    const std = first ? (pj(first.data, {}) || {}).scores || {} : {};
    d.below = SCORES.filter(s => std[s.id] && std[s.id].s && d.scores[s.id].s < std[s.id].s).map(s => s.id);
    await env.DB.prepare("UPDATE van_condition_checks SET data=?, status='done', done_at=?, done_day=?, checked_by=? WHERE id=? AND tenant_id=? AND status='draft'")
      .bind(JSON.stringify(d), now.toISOString(), today, me, row.id, tid).run();
    return out({ ok: true, below: d.below, newMarks: d.marks.filter(m => m.foundIn === row.id && !m.first).length, missingItems: Object.values(d.items).filter(i => i.a === "missing").length });
  }

  if (sub === "/delete" && method === "POST") {   // a draft only — a finished check is the record
    await env.DB.prepare("DELETE FROM van_condition_checks WHERE id=? AND tenant_id=? AND status='draft'").bind(row.id, tid).run();
    const l = await env.JOB_FILES.list({ prefix: pre }); for (const o of l.objects || []) await env.JOB_FILES.delete(o.key);
    return out({ ok: true });
  }
  return bad("Not found", 404);
}
