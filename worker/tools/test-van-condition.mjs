// Van condition checks (directors, at the office).
//   node --no-warnings worker/tools/test-van-condition.mjs
// The real handler on an in-memory SQLite + a pretend file store. Made-up vans and people.
import { DatabaseSync } from "node:sqlite";
import { handle, sameThing, purgeVan } from "../src/routes/vancondition.js";
const sq = new DatabaseSync(":memory:");
const cv = v => v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v;
const prep = sql => { const mk = a => ({ bind: (...x) => mk(x.map(cv)), first: async () => sq.prepare(sql).get(...a) ?? null, all: async () => ({ results: sq.prepare(sql).all(...a) }), run: async () => ({ meta: { changes: Number(sq.prepare(sql).run(...a).changes) } }) }); return mk([]); };
sq.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, status TEXT, profile TEXT);
CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE vehicles (tenant_id INTEGER, reg TEXT, make TEXT, model TEXT, active INTEGER, pool INTEGER);
CREATE TABLE vehicle_assignments (tenant_id INTEGER, reg TEXT, username TEXT, start_date TEXT, end_date TEXT);
CREATE TABLE vehicle_checks (tenant_id INTEGER, username TEXT, week TEXT, vehicle TEXT, checked_at TEXT, safe_to_drive INTEGER, items TEXT, note TEXT);
CREATE TABLE vehicle_handovers (id INTEGER PRIMARY KEY, tenant_id INTEGER, reg TEXT, username TEXT, status TEXT, completed_at TEXT, items TEXT);`);
const files = new Map(), pushed = [];
const env = { DB: { prepare: prep }, FILE_SIGNING_SECRET: "x", __vcNow: "2027-01-11T10:00:00Z", __vcPush: async (e, t, u, p) => pushed.push([u, p.body]),
  JOB_FILES: { put: async (k, b, o) => { files.set(k, { b, httpMetadata: o.httpMetadata }); }, get: async k => files.has(k) ? { body: files.get(k).b, httpMetadata: files.get(k).httpMetadata } : null, delete: async k => files.delete(k), list: async ({ prefix }) => ({ objects: [...files.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), truncated: false }) } };
for (const [u, f, l] of [["Dee", "Dee", "Director"], ["Vic", "Vic", "Vehicles"], ["Ann", "Ann", "Early"], ["Bob", "Bob", "Later"]]) sq.prepare("INSERT INTO users VALUES (1,?,?,?,'Active','{}')").run(u, f, l);
sq.exec(`INSERT INTO user_permissions VALUES (1,'Dee','FullAccess',1),(1,'Vic','Vehicles',1);
INSERT INTO vehicles VALUES (1,'AA11 AAA','Ford','Transit',1,0),(1,'BB22 BBB','Ford','Custom',1,0),(1,'CC33 CCC','VW','Tipper',1,1),(1,'DD44 DDD','Old','Van',0,0);
INSERT INTO vehicle_assignments VALUES (1,'AA11 AAA','Ann','2026-06-01','2027-02-10'),(1,'AA11 AAA','Bob','2027-02-10',NULL),(1,'BB22 BBB','Bob','2026-06-01','2027-02-10');`);
sq.prepare("INSERT INTO app_config VALUES (1,'vancheck:settings',?)").run(JSON.stringify({ equipment: [{ id: "jack", label: "Jack" }, { id: "locking_wheel_nut", label: "Locking Wheel Nut" }], checklist: [{ id: "bodywork", label: "Bodywork damage" }] }));
sq.prepare("INSERT INTO app_config VALUES (1,'handover:template:1',?)").run(JSON.stringify({ checklist: [], equipment: [{ id: "locking_nut", label: "Locking wheel-nut key" }] }));
const wk = (u, w, at, items) => sq.prepare("INSERT INTO vehicle_checks VALUES (1,?,?,'aa11aaa',?,1,?,'')").run(u, w, at, JSON.stringify(items));
wk("Ann", "2026-12-21", "2026-12-22T08:00:00Z", { answers: { jack: "present", bodywork: "ok" }, slotPhotos: { jack: "vancheck/a/jack.jpg" } });
wk("Ann", "2026-12-28", "2026-12-29T08:00:00Z", { answers: { jack: "missing", locking_wheel_nut: "not_required" }, defectNotes: { jack: "Lent it out" } });
wk("Ann", "2027-01-04", "2027-01-04T08:00:00Z", { skipped: true });
sq.prepare("INSERT INTO vehicle_handovers (tenant_id,reg,username,status,completed_at,items) VALUES (1,'AA11 AAA','Ann','done','2026-06-01T08:00:00Z',?)").run(JSON.stringify({ answers: { locking_nut: "present" }, damage: [{ note: "Scuff on bumper", photo: "handover/a/1/d.jpg" }] }));
let pass = 0, fail = 0; const ok = (n, c, x) => { c ? pass++ : fail++; if (!c) console.log("FAIL  " + n, x === undefined ? "" : JSON.stringify(x)); else console.log("PASS  " + n); };
const call = async (user, m, path, body) => { const url = new URL("https://x.test/van-condition" + path); const init = { method: m }; if (body instanceof FormData) init.body = body; else if (body) init.body = JSON.stringify(body);
  const r = await handle(new Request(url, init), env, {}, url, user ? { tenantId: 1, user: { username: user } } : null); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t }; } j._s = r.status; return j; };
const up = async (id, slot, type = "image/jpeg") => { const f = new FormData(); f.append("id", id); if (slot) f.append("slot", slot); f.append("file", new Blob(["pic"], { type }), "p.jpg"); return call("Dee", "POST", "/upload", f); };
const scores = n => Object.fromEntries(["outside", "cab", "load", "tools", "damage"].map(k => [k, { s: n }]));
const allShots = async id => { for (const s of ["front", "passenger", "back", "driver", "cab", "load"]) await up(id, s); };

for (const p of ["/list", "/history?reg=AA11AAA"]) { ok("a Vehicles user is refused " + p, (await call("Vic", "GET", p))._s === 403); ok("no login is refused " + p, (await call(null, "GET", p))._s === 401); }
ok("a Vehicles user can't start one", (await call("Vic", "POST", "/start", { reg: "AA11 AAA" }))._s === 403);
let l = await call("Dee", "GET", "/list");
ok("inactive vans are left off; all need a first check; nothing is next yet", l.vans.length === 3 && l.vans.every(v => v.first) && l.next === "", l);
let n = await call("Dee", "POST", "/notice", { date: "2027-01-18", message: "Vans at the office on Monday" });
ok("the notice goes once to each current driver only", n.ok && pushed.length === 1 && pushed[0][0] === "Bob", pushed);
ok("a past day is refused", (await call("Dee", "POST", "/notice", { date: "2027-01-01", message: "Vans at the office" }))._s === 400);

const a = await call("Dee", "POST", "/start", { reg: "AA11 AAA" }), a2 = await call("Dee", "POST", "/start", { reg: "aa11aaa" });
ok("starting twice carries on with the same check", a.ok && a.id === a2.id && a2.resumed);
const past = await call("Dee", "GET", "/past?id=" + a.id), jack = past.items.find(i => i.id === "jack"), nut = past.items.find(i => i.id === "locking_wheel_nut");
ok("previous answers: newest first, who, when, note and photo", jack.hist.length === 2 && jack.hist[0].word === "Missing" && jack.hist[0].note === "Lent it out" && jack.hist[1].by === "Ann Early" && jack.hist[1].photo === "vancheck/a/jack.jpg", jack);
ok("a handover's 'Locking wheel-nut key' lands on 'Locking Wheel Nut'", nut.hist.length === 2 && nut.hist[1].src === "handover", nut);
ok("'Not required' is not counted as having it", nut.hist[0].had === false && nut.hist[1].had === true);
ok("handover damage is offered", past.damage.length === 1 && past.damage[0].note === "Scuff on bumper");
ok("different things aren't merged", !sameThing("Spare wheel", "Locking Wheel Nut") && !sameThing("Tyre Changing Equipment/Foam", "Tyre Changing Tools") && !sameThing("Jack", "Jacket hook"));

let f = await call("Dee", "POST", "/finish", { id: a.id, data: { scores: {}, marks: [], items: {} } });
ok("can't finish empty: photos, scores and kit are all asked for", f._s === 400 && f.missing.filter(m => /^Photo/.test(m)).length === 6 && f.missing.filter(m => /^Score/.test(m)).length === 5 && f.missing.filter(m => /^Equipment/.test(m)).length === 2, f);
await allShots(a.id);
ok("a non-photo is refused", (await up(a.id, "front", "text/html"))._s === 400);
ok("an unknown slot is refused", (await up(a.id, "x'); DROP"))._s === 400);
const mk = await up(a.id, ""); ok("a mark photo gets a signed link", /sig=/.test(mk.url));
const u = new URL(mk.url), g = await handle(new Request(u), env, {}, u, null); ok("the signed photo opens without a login", g.status === 200);
u.searchParams.set("sig", "0"); ok("a tampered link doesn't", (await handle(new Request(u), env, {}, u, null)).status === 403);
const D1 = { scores: scores(4), items: { jack: { a: "missing" }, locking_wheel_nut: { a: "here" } }, marks: [{ id: "m1", where: "Back", note: "Dent", photo: mk.key, first: false, drivers: ["Bob"] }] };
await call("Dee", "POST", "/save", { id: a.id, data: D1 });
let o = await call("Dee", "GET", "/one?id=" + a.id);
ok("autosave didn't lose the photos", Object.keys(o.check.photos).length === 6 && o.check.marks.length === 1);
f = await call("Dee", "POST", "/finish", { id: a.id, data: D1 }); ok("finishes", f.ok && f.missingItems === 1, f);
o = await call("Dee", "GET", "/one?id=" + a.id);
ok("missing jack records who last said it was there", o.check.items.jack.lastHad && o.check.items.jack.lastHad.by === "Ann Early" && o.check.items.jack.lastHad.at.startsWith("2026-12-22"), o.check.items);
ok("a first-check mark is nobody's fault (posted blame is ignored)", o.check.marks[0].first === true && o.check.marks[0].drivers.length === 0, o.check.marks);
ok("a finished check can't be edited or deleted", (await call("Dee", "POST", "/save", { id: a.id, data: {} }))._s === 409 && (await call("Dee", "POST", "/delete", { id: a.id }))._s === 409);
ok("reopen, then finish again", (await call("Dee", "POST", "/reopen", { id: a.id })).ok && (await call("Dee", "POST", "/finish", { id: a.id, data: D1 })).ok);
l = await call("Dee", "GET", "/list"); ok("checked this quarter: not due, nothing next", l.vans.find(v => v.key === "AA11AAA").due === false && l.next === "");

env.__vcNow = "2027-04-05T09:00:00Z";
const b = await call("Dee", "POST", "/start", { reg: "BB22 BBB" }); await allShots(b.id); await call("Dee", "POST", "/finish", { id: b.id, data: { ...D1, marks: [] } });
l = await call("Dee", "GET", "/list"); const l2 = await call("Dee", "GET", "/list");
ok("next quarter the van is due and picked; a van never first-checked is not", l.next === "AA11AAA" && l2.next === l.next && l.quarter === "2027-Q2", [l.next, l.quarter]);
const c = await call("Dee", "POST", "/start", { reg: "AA11 AAA" }); o = await call("Dee", "GET", "/one?id=" + c.id);
ok("marks carry forward and both drivers since are named", o.check.marks.length === 1 && o.driversSince.join() === "Ann Early,Bob Later" && o.first.id === a.id, o.driversSince);
await allShots(c.id);
await call("Dee", "POST", "/finish", { id: c.id, data: { scores: { ...scores(4), cab: { s: 2 } }, items: D1.items, marks: [{ id: "m2", where: "Front", note: "Scratch" }] } });
o = await call("Dee", "GET", "/one?id=" + c.id);
ok("a carried mark can't be dropped by leaving it out", o.check.marks.some(m => m.id === "m1" && !m.repaired) && o.check.marks.length === 2);
ok("the new mark names who had the van since", o.check.marks.find(m => m.id === "m2").driverNames.join() === "Ann Early,Bob Later");
ok("only the score under the van's own standard is flagged", o.check.below.join() === "cab", o.check.below);
ok("an older check can't be reopened", (await call("Dee", "POST", "/reopen", { id: a.id }))._s === 409);
env.__vcNow = "2027-07-05T09:00:00Z";
const d = await call("Dee", "POST", "/start", { reg: "AA11 AAA" }); await allShots(d.id);
await call("Dee", "POST", "/finish", { id: d.id, data: { scores: scores(4), items: D1.items, marks: [{ id: "m1", repaired: true }, { id: "m2" }] } });
const e2 = await call("Dee", "POST", "/start", { reg: "CC33 CCC" }); await up(e2.id, "front"); const before = files.size; await call("Dee", "POST", "/delete", { id: e2.id });
ok("deleting a draft removes its photos only", files.size === before - 1);
{ // work kept on a phone and sent late
  const id = (await call("Dee", "POST", "/start", { reg: "CC33CCC" })).id;
  const save = (note, rev, known) => call("Dee", "POST", "/save", { id, data: { note }, rev, known });
  ok("a save carries the phone's own mark", (await save("one", "r1", [""])).ok && (await call("Dee", "GET", "/one?id=" + id)).check.rev === "r1");
  ok("the same phone carries on", (await save("two", "r2", ["", "r1"])).ok);
  const c = await save("old phone", "x1", ["", "r1"]);
  ok("work from a phone that hasn't seen the newest save never overwrites it", c._s === 409 && c.conflict && c.rev === "r2" && (await call("Dee", "GET", "/one?id=" + id)).check.note === "two");
  ok("finishing from it is refused the same way", (await call("Dee", "POST", "/finish", { id, data: { note: "old" }, rev: "x2", known: [""] })).conflict === true);
  ok("chosen on purpose, it goes in", (await save("old phone", "x1", ["", "r1", "r2"])).ok);
  const send = async (pid, th) => { const f = new FormData(); f.append("id", id); f.append("slot", "front"); f.append("pid", pid); f.append("file", new Blob(["pic"], { type: "image/jpeg" }), "p.jpg"); if (th) f.append("thumb", new Blob(["sm"], { type: "image/jpeg" }), "t.jpg"); return call("Dee", "POST", "/upload", f); };
  const n = files.size, a = await send("shot-0001", true), z = await send("shot-0001", true);
  ok("a photo sent twice after a lost reply is kept once, with its small copy", a.key === z.key && files.size === n + 2 && files.has(a.key + ".thumb"));
  const b = await send("shot-0002"), u = new URL(b.thumb), r = await handle(new Request(u), env, {}, u, null);
  ok("a photo with no small copy still shows", r.status === 200 && Buffer.from(await r.arrayBuffer()).toString() === "pic");
  await call("Dee", "POST", "/delete", { id });
}
env.__vcNow = "2027-10-05T09:00:00Z"; const e = await call("Dee", "POST", "/start", { reg: "AA11 AAA" }); o = await call("Dee", "GET", "/one?id=" + e.id);
ok("a repaired mark stops carrying forward", o.check.marks.map(m => m.id).join() === "m2");
ok("history lists finished checks, newest first", (await call("Dee", "GET", "/history?reg=AA11AAA")).checks.map(x => x.day).join() === "2027-07-05,2027-04-05,2027-01-11");
await purgeVan(env, 1, "AA11 AAA"); ok("removing a van clears its checks and photos, not another van's", !(await call("Dee", "GET", "/history?reg=AA11AAA")).checks.length && (await call("Dee", "GET", "/history?reg=BB22BBB")).checks.length === 1 && [...files.keys()].every(k => k.includes("BB22BBB")));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
