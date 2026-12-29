// Daily Labour — miles worked out between jobs, price work, receipts, and job
// value + valuations on Job costs (28 Dec 2026).
//   · every journey's miles come from postcodes: office (or home, or a one-off
//     start / finish postcode) → each stop → back; a typed figure is never touched;
//   · a stop with no known postcode is flagged, can be searched for, and the
//     postcode found can be saved against the site;
//   · price work: an agreed all-in price for a job — the office only marks it,
//     a director adds the figure, and the week can't be approved without it;
//   · receipts: paid back with that week's wages, a picture is required, the
//     engineer's own waits for the office to check it;
//   · Job costs: job value, profit, and what has been drawn (valuations).
//
// Drives the REAL labour + timesheets handlers against one real SQLite
// (node:sqlite) behind a D1-shaped shim. Postcode and road look-ups are
// stand-ins (env.__labourGeo / __labourRoute) — nothing leaves the machine.
// Run:  node --no-warnings worker/tools/test-labour-extras.mjs
// NB: every name, postcode pin and figure in here is made up — this repo is public.
import { DatabaseSync } from "node:sqlite";
import * as labour from "../src/routes/labour.js";
import * as ts from "../src/routes/timesheets.js";
import { getProjFin } from "../src/routes/costing.js";

function d1(db) {
  const wrap = (sql) => { let binds = []; const st = {
    bind(...a) { binds = a.map(v => v === undefined ? null : v); return st; },
    async first() { return db.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: db.prepare(sql).all(...binds) }; },
    async run() { const r = db.prepare(sql).run(...binds); return { meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
  }; return st; };
  return { prepare: wrap, async batch(s) { return Promise.all(s.map(x => x.run())); } };
}
// Dates follow the real clock: WK = last week's Monday (still open), so a receipt
// dated in it is paid with it; NOWWK = this week.
const london = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const add = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = s => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TODAY = london(), NOWWK = mondayOf(TODAY), WK = add(NOWWK, -7);
const MON = WK, TUE = add(WK, 1), WED = add(WK, 2), THU = add(WK, 3), FRI = add(WK, 4);

const pushes = [], resolved = [], files = new Map();
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE users (tenant_id INTEGER, username TEXT, first_name TEXT, last_name TEXT, email TEXT, status TEXT, employment_type TEXT, profile TEXT, vehicle_assigned TEXT);
  CREATE TABLE user_permissions (tenant_id INTEGER, username TEXT, permission TEXT, value INTEGER);
  CREATE TABLE app_config (tenant_id INTEGER, key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sla_jobs (id TEXT PRIMARY KEY, tenant_id INTEGER, helpdesk_ref TEXT, description TEXT, status TEXT, assigned_to TEXT, site_code TEXT, scheduled_at TEXT, created_at TEXT, data TEXT);
  CREATE TABLE sites (tenant_id INTEGER, client TEXT, site_number TEXT, site_name TEXT, postcode TEXT, active INTEGER, archived INTEGER, job_number TEXT, data TEXT);
  CREATE TABLE projects (id TEXT, tenant_id TEXT, number TEXT, name TEXT, status TEXT, site_number TEXT, data TEXT);
  CREATE TABLE eng_timesheets (tenant_id INTEGER, week TEXT, username TEXT, data TEXT);
  CREATE TABLE holidays (id TEXT, tenant_id INTEGER, username TEXT, start_date TEXT, end_date TEXT, type TEXT, half TEXT, status TEXT);
  CREATE TABLE shifts (tenant_id INTEGER, username TEXT, date TEXT, clock_on_at TEXT, clock_off_at TEXT, data TEXT);
  CREATE TABLE audit_log (tenant_id INTEGER, username TEXT, at TEXT);
  CREATE TABLE office_shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, tenant_id INTEGER, date TEXT, clock_in TEXT, clock_out TEXT, device_id TEXT, updated_at TEXT,
    edited_in TEXT, edited_out TEXT, edited_by TEXT, edited_at TEXT, edit_note TEXT, voided INTEGER DEFAULT 0);`);
const u = db.prepare("INSERT INTO users (tenant_id,username,first_name,last_name,email,status,employment_type,profile) VALUES (1,?,?,?,?,'Active',?,?)");
const person = (first, last, type, emp) => u.run(first + " " + last, first, last, first.toLowerCase() + "@x.test", emp || "Employed", JSON.stringify({ staffType: type }));
person("Dee", "Director", "office"); person("Olly", "Office", "office"); person("Una", "Otheroffice", "office");
person("Eve", "Engineer", "field"); person("Sol", "Selfemp", "field", "Self Employed");
person("Pat", "Pricer", "field", "Self Employed"); person("Nia", "Norate", "field", "Self Employed");
const perm = db.prepare("INSERT INTO user_permissions VALUES (1,?,?,1)");
perm.run("Dee Director", "FullAccess"); perm.run("Olly Office", "LabourLog"); perm.run("Una Otheroffice", "LabourLog");
for (const n of ["Eve Engineer", "Sol Selfemp", "Pat Pricer", "Nia Norate"]) perm.run(n, "EngTimesheet");
db.prepare("INSERT INTO app_config VALUES (1,'engts:cfg:1',?)").run(JSON.stringify({
  defaults: { commuteMins: 30, lunchMins: 30, lunchThresholdH: 6, overtimeThresholdH: 8, remindersOn: false, company: "Test Co Ltd" },
  byUser: { "Eve Engineer": { rate: 20, rateType: "hour", commute: false, lunch: false },
    "Sol Selfemp": { rate: 25, rateType: "hour", commute: false, lunch: false, details: ["Sol Selfemp", "1 Made Up Road"] },
    "Pat Pricer": { rate: 25, rateType: "hour", commute: false, lunch: false, details: ["Pat Pricer", "2 Made Up Road"] },
    "Nia Norate": { commute: false, lunch: false, details: ["Nia Norate", "3 Made Up Road"] } } }));
const site = db.prepare("INSERT INTO sites (tenant_id,client,site_number,site_name,postcode,active,data) VALUES (1,?,?,?,?,1,?)");
site.run("retail", "0217", "Bearwood Store", "BH1 1AA", "{}");
site.run("retail", "0300", "Hilltop Store", null, "{}");                 // a site nobody has given a postcode
site.run("retail", "0410", "Pinned Store", null, JSON.stringify({ lat: 50.9, lng: -1.4 }));   // no postcode, but a map pin
site.run("projects", "P0900", "Harbour Fit-out", "PO1 1AA", "{}");
// (projects.tenant_id is TEXT and holds "1.0" on the live database — the number 1 as D1 stores it)
db.prepare("INSERT INTO projects (id,tenant_id,number,name,status,site_number,data) VALUES ('PRJ-1','1.0','P0900','Harbour Fit-out','live','P0900','{}')").run();
db.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,status,assigned_to,site_code,scheduled_at,created_at,data) VALUES ('J1',1,'31999','Replace light fitting','Complete','Sol Selfemp','0217',?,?,?)")
  .run(TUE + "T09:00:00.000Z", MON + "T09:00:00.000Z", JSON.stringify({ siteName: "Bearwood Store", siteCode: "0217", postcode: "BH1 1AA" }));

// Stand-in look-ups: where each made-up postcode is, and "road miles" = straight line × 1.3.
const PINS = { "PO155RQ": [50.87, -1.25], "BH11AA": [50.72, -1.88], "PO11AA": [50.80, -1.09], "SO311AA": [50.86, -1.30], "GU11AA": [51.24, -0.57], "RG11AA": [51.45, -0.97] };
const crow = (a, b) => { const R = 3958.8, t = x => x * Math.PI / 180, h = Math.sin(t(b.lat - a.lat) / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
const r1 = n => Math.round(n * 10) / 10, r2 = n => Math.round(n * 100) / 100;
const pin = pc => { const p = PINS[pc.replace(/\s+/g, "").toUpperCase()]; return { lat: p[0], lng: p[1] }; };
const road = (a, b) => r1(crow(pin(a), pin(b)) * 1.3);
let geoCalls = 0, routeCalls = 0, roadDown = false;
const env = { DB: d1(db), FILE_SIGNING_SECRET: "made-up-test-secret",
  JOB_FILES: { async put(k, v, o) { files.set(k, { body: v && v.getReader ? new Uint8Array(await new Response(v).arrayBuffer()) : v, httpMetadata: (o && o.httpMetadata) || {} }); },
    async get(k) { return files.has(k) ? files.get(k) : null; }, async delete(k) { files.delete(k); } },
  __labourNoMemo: true,
  __labourGeo: async (list) => { geoCalls++; const m = new Map(); for (const pc of list) { const p = PINS[pc]; if (p) m.set(pc, { lat: p[0], lng: p[1], label: "Made-up ward" }); } return m; },
  __labourRoute: async (a, b) => { routeCalls++; return roadDown ? null : crow(a, b) * 1.3; },
  __labourPlace: async (q) => /nowhere/i.test(q) ? [{ postcode: "GU1 1AA", label: "Nowhere Yard, Made-up Road, GU1 1AA", kind: "address" }] : [],
  __labourPush: async (who, p) => { pushes.push({ u: who, ...p }); },
  __labourResolve: async (tag, outcome) => { resolved.push({ tag, body: outcome && outcome.body }); } };
const ctx = { pending: [], waitUntil(p) { this.pending.push(p); } };
let fail = 0, n = 0;
function ok(name, cond, detail) { n++; console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail !== undefined && !cond ? "  → " + JSON.stringify(detail) : "")); if (!cond) fail++; }
async function call(mod, user, method, path, body, form) {
  const url = new URL("https://api.test" + path);
  const req = form ? new Request(url, { method, body: form })
    : new Request(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const res = await mod.handle(req, env, ctx, url, user ? { tenantId: 1, user: { username: user }, session: {} } : null);
  await Promise.allSettled(ctx.pending.splice(0));
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j, res };
}
const L = (user, method, path, body) => call(labour, user, method, "/labour" + path, body);
const LF = (user, path, fields, file) => { const f = new FormData(); for (const k in fields) f.set(k, String(fields[k])); if (file) f.set("file", new File([file.bytes || "fake image bytes"], file.name || "receipt.jpg", { type: file.type || "image/jpeg" })); return call(labour, user, "POST", "/labour" + path, null, f); };
const T = (user, method, path, body) => call(ts, user, method, "/ts" + path, body);
const DIR = "Dee Director", OFF = "Olly Office", UNA = "Una Otheroffice", EVE = "Eve Engineer", SOL = "Sol Selfemp", PAT = "Pat Pricer", NIA = "Nia Norate";
const bear = (a, l, x = {}) => ({ kind: "site", name: "Bearwood Store", code: "0217", arrive: a, leave: l, ...x });
const proj = (a, l, x = {}) => ({ kind: "site", name: "Harbour Fit-out", code: "P0900", arrive: a, leave: l, ...x });
const stored = (day, user) => { const r = db.prepare("SELECT status, data FROM labour_days WHERE id=?").get(day + ":" + user.toLowerCase()); return r ? { status: r.status, ...JSON.parse(r.data) } : null; };
const cardOf = async (who, day, user) => ((await L(who, "GET", "/day?date=" + day)).j.days || []).find(d => d.username === user);

await L(DIR, "POST", "/config", { officeEntryFrom: WK, mustAccount: false });

// ═══ 1. MILES BETWEEN JOBS ══════════════════════════════════════════════════
const A = road("PO15 5RQ", "BH1 1AA"), B = road("BH1 1AA", "PO1 1AA"), C = road("PO1 1AA", "PO15 5RQ");
let r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00"), proj("12:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
let d = r.j.day;
ok("the office saves a day with no miles typed — every journey is worked out from the postcodes", r.j.ok && d.stops[0].legMi === A && d.stops[1].legMi === B && d.homeLeg.legMi === C, d && { s: d.stops.map(s => s.legMi), h: d.homeLeg, want: [A, B, C] });
ok("…each one marked as worked out (not typed)", d.stops.every(s => s.legSrc === "calc") && d.homeLeg.legSrc === "calc");
ok("…from the office postcode by default (PO15 5RQ)", d.milesInfo && d.milesInfo.from === "office" && d.milesInfo.office === "PO15 5RQ", d.milesInfo);
ok("…and the day's total miles add up", Math.abs(d.computed.miles - (A + B + C)) < 0.01, d.computed.miles);
ok("…the office sees no fuel cost", d.computed.fuel === undefined);
let s0 = stored(MON, EVE);
ok("the card-only bits are never stored with the day", s0 && !("milesInfo" in s0) && !("milesNote" in s0) && s0.stops.every(s => !("noPc" in s) && !("priceIn" in s)), s0);
ok("…the miles are", s0.stops[0].legMi === A && s0.stops[0].legSrc === "calc");
const calls0 = routeCalls;
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00"), proj("12:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("the same journeys are not looked up twice (kept once found)", routeCalls === calls0 && r.j.day.stops[0].legMi === A, { routeCalls, calls0 });
r = await L(DIR, "GET", "/day?date=" + MON);
d = r.j.days.find(x => x.username === EVE);
ok("a director sees the fuel that mileage costs (company van)", d.computed.fuel > 0 && d.computed.fuelPaid === 0, d.computed);

// typed miles are never touched
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00", { legMi: 99, legSrc: "typed" }), proj("12:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("a journey the office typed is left exactly as typed", r.j.day.stops[0].legMi === 99 && r.j.day.stops[0].legSrc === "typed" && r.j.day.stops[1].legMi === B, r.j.day.stops.map(s => [s.legMi, s.legSrc]));
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00", { legMi: 12 }), proj("12:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("…and so are miles saved before this existed (a figure with no label)", r.j.day.stops[0].legMi === 12, r.j.day.stops[0]);
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00", { legMi: 0, legSrc: "" }), proj("12:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("clearing the box puts it back to worked out", r.j.day.stops[0].legMi === A && r.j.day.stops[0].legSrc === "calc", r.j.day.stops[0]);
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00", { legMi: 500, legSrc: "calc" })], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("a worked-out figure sent by the browser is not trusted — it is worked out again", r.j.day.stops[0].legMi === A, r.j.day.stops[0]);

// home postcode
r = await L(OFF, "POST", "/person", { username: EVE, homePostcode: "SO31 1AA" });
ok("the office can't set someone's home postcode", r.status === 403);
r = await L(DIR, "POST", "/person", { username: EVE, homePostcode: "ZZ9 9ZZ" });
ok("a home postcode that can't be found is refused", r.status === 400, r.j);
r = await L(DIR, "POST", "/person", { username: EVE, homePostcode: "so311aa", milesFrom: "home" });
ok("a director sets Eve's home postcode and 'miles from home'", r.j.ok && r.j.person.homePostcode === "SO31 1AA" && r.j.person.milesFrom === "home" && r.j.person.homeSet === true, r.j.person);
ok("…it is the ONE home postcode on her portal record", JSON.parse(db.prepare("SELECT profile FROM users WHERE username=?").get(EVE).profile).homePostcode === "SO31 1AA");
r = await L(OFF, "GET", "/people");
let pe = r.j.people.find(x => x.username === EVE);
ok("the office sees that she has one — not the postcode itself", pe.homeSet === true && pe.homePostcode === undefined && pe.milesFrom === "home", pe);
const H1 = road("SO31 1AA", "BH1 1AA"), H2 = road("BH1 1AA", "SO31 1AA");
r = await L(OFF, "POST", "/day", { date: TUE, username: EVE, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("her days now start and finish at home", r.j.day.stops[0].legMi === H1 && r.j.day.homeLeg.legMi === H2 && r.j.day.milesInfo.from === "home", { got: [r.j.day.stops[0].legMi, r.j.day.homeLeg.legMi], want: [H1, H2] });
ok("…the office's card says 'home' without the postcode", r.j.day.milesInfo.homeSet === true && r.j.day.milesInfo.home === undefined, r.j.day.milesInfo);
d = await cardOf(DIR, TUE, EVE);
ok("…a director's card shows it", d.milesInfo.home === "SO31 1AA", d.milesInfo);
r = await L(OFF, "POST", "/day", { date: TUE, username: EVE, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
ok("one day can be switched back to the office", r.j.day.stops[0].legMi === A && r.j.day.milesInfo.from === "office", r.j.day.stops[0]);
r = await L(OFF, "POST", "/day", { date: TUE, username: EVE, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office", start: "po1 1aa" } } });
ok("a one-off START postcode: the first journey is from there, the last still ends at the office", r.j.day.stops[0].legMi === road("PO1 1AA", "BH1 1AA") && r.j.day.homeLeg.legMi === road("BH1 1AA", "PO15 5RQ") && r.j.day.milesInfo.start === "PO1 1AA", [r.j.day.stops[0].legMi, r.j.day.homeLeg.legMi]);
r = await L(OFF, "POST", "/day", { date: TUE, username: EVE, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office", finish: "RG1 1AA" } } });
ok("a one-off FINISH postcode: the last journey ends there", r.j.day.stops[0].legMi === A && r.j.day.homeLeg.legMi === road("BH1 1AA", "RG1 1AA"), [r.j.day.stops[0].legMi, r.j.day.homeLeg.legMi]);
ok("…and it is kept with the day", stored(TUE, EVE).miles.finish === "RG1 1AA" && stored(TUE, EVE).miles.from === "office", stored(TUE, EVE).miles);
r = await L(OFF, "POST", "/day", { date: TUE, username: SOL, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "allowance", miles: { from: "home" } } });
ok("'from home' for someone with no home postcode: flagged, the end journeys not guessed", r.j.day.stops[0].legMi === 0 && r.j.day.warn.some(w => w.k === "nohome") && r.j.day.ready === false, r.j.day.warn);

// a stop nobody knows the postcode of
const yard = (x = {}) => ({ kind: "supplier", name: "Nowhere Yard", arrive: "11:30", leave: "11:45", ...x });
r = await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00"), yard(), { kind: "site", name: "Hilltop Store", code: "0300", arrive: "12:30", leave: "16:00" }], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
d = r.j.day;
ok("a stop with no known postcode is flagged, and the journeys to and from it are left blank", d.stops[1].noPc === true && d.stops[2].noPc === true && d.stops[1].legMi === 0 && d.stops[2].legMi === 0 && d.homeLeg.legMi === 0 && d.stops[0].legMi === A, d.stops.map(s => [s.name, s.legMi, s.noPc]));
ok("…the day says so, and is kept out of 'confirm all ready'", d.warn.some(w => w.k === "nopc" && /Nowhere Yard/.test(w.msg) && /Hilltop Store/.test(w.msg)) && d.ready === false, d.warn);
r = await L(OFF, "GET", "/place?q=" + encodeURIComponent("GU1 1AA"));
ok("the search checks a postcode typed in full", r.j.ok && r.j.results.length === 1 && r.j.results[0].postcode === "GU1 1AA", r.j.results);
r = await L(OFF, "GET", "/place?q=" + encodeURIComponent("ZZ9 9ZZ"));
ok("…and finds nothing for one that doesn't exist", r.j.ok && r.j.results.length === 0);
r = await L(OFF, "GET", "/place?q=Bearwood");
ok("…finds our own sites by name", r.j.results.some(x => x.kind === "site" && x.postcode === "BH1 1AA"), r.j.results);
r = await L(OFF, "GET", "/place?q=" + encodeURIComponent("Nowhere Yard"));
ok("…and a place or address by name", r.j.results.some(x => x.postcode === "GU1 1AA"), r.j.results);
r = await L(OFF, "POST", "/place", { name: "Nowhere Yard", postcode: "ZZ9 9ZZ", save: true });
ok("a postcode that can't be found is not saved", r.status === 400);
r = await L(OFF, "POST", "/place", { name: "Nowhere Yard", postcode: "gu11aa", save: true });
ok("the postcode found is remembered for that place", r.j.ok && r.j.saved === "place" && r.j.postcode === "GU1 1AA", r.j);
r = await L(OFF, "POST", "/place", { name: "Hilltop Store", code: "0300", postcode: "RG1 1AA", save: true });
ok("…and saved against the SITE when it is one of ours with none", r.j.ok && r.j.saved === "site" && db.prepare("SELECT postcode FROM sites WHERE site_number='0300'").get().postcode === "RG1 1AA", r.j);
r = await L(OFF, "POST", "/place", { name: "Bearwood Store", code: "0217", postcode: "RG1 1AA", save: true });
ok("a site that already has a good postcode is never overwritten from here", r.j.ok && r.j.saved === "" && db.prepare("SELECT postcode FROM sites WHERE site_number='0217'").get().postcode === "BH1 1AA", r.j);
r = await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "save", day: { stops: [bear("08:00", "11:00"), yard(), { kind: "site", name: "Hilltop Store", code: "0300", arrive: "12:30", leave: "16:00" }], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
d = r.j.day;
ok("with the postcodes found, the whole day's miles are worked out and the flag has gone", d.stops[1].legMi === road("BH1 1AA", "GU1 1AA") && d.stops[2].legMi === road("GU1 1AA", "RG1 1AA") && d.homeLeg.legMi === road("RG1 1AA", "PO15 5RQ") && !d.warn.some(w => w.k === "nopc") && !d.stops.some(s => s.noPc), d.stops.map(s => [s.name, s.legMi]));
r = await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "save", day: { stops: [{ kind: "site", name: "A one-off address", arrive: "08:00", leave: "16:00", pc: "PO1 1AA" }], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
ok("a postcode can also be kept just for that stop on that day", r.j.day.stops[0].legMi === road("PO15 5RQ", "PO1 1AA") && stored(WED, EVE).stops[0].pc === "PO1 1AA", r.j.day.stops[0]);
r = await L(OFF, "POST", "/day", { date: WED, username: EVE, mode: "save", day: { stops: [{ kind: "site", name: "Pinned Store", code: "0410", arrive: "08:00", leave: "16:00" }], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
ok("a site with a map pin but no postcode works too", r.j.day.stops[0].legMi > 0 && r.j.day.stops[0].legSrc === "calc" && !r.j.day.stops[0].noPc, r.j.day.stops[0]);

// the road look-up is down → an estimate, labelled, and not kept
const oneOff = { kind: "site", name: "A one-off address", arrive: "08:00", leave: "16:00", pc: "GU1 1AA" };
roadDown = true;
r = await L(OFF, "POST", "/day", { date: THU, username: EVE, mode: "save", day: { stops: [oneOff], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
ok("when the road look-up isn't available the miles are an ESTIMATE, and say so", r.j.day.stops[0].legSrc === "est" && r.j.day.stops[0].legMi === r1(crow(pin("PO15 5RQ"), pin("GU1 1AA")) * 1.25), r.j.day.stops[0]);
roadDown = false;
r = await L(OFF, "POST", "/day", { date: THU, username: EVE, mode: "save", day: { stops: [oneOff], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
ok("…and the real figure replaces it once the look-up is back", r.j.day.stops[0].legSrc === "calc" && r.j.day.stops[0].legMi === road("PO15 5RQ", "GU1 1AA"), r.j.day.stops[0]);

// passenger, confirmed days, the switch
r = await L(OFF, "POST", "/day", { date: THU, username: SOL, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "none" } });
ok("a passenger's day has no miles worked out", !r.j.day.stops[0].legMi, r.j.day.stops[0]);
r = await L(OFF, "POST", "/day", { date: THU, username: EVE, mode: "confirm", day: { stops: [{ kind: "site", name: "Hilltop Store", code: "0300", arrive: "08:00", leave: "16:00" }], leftHome: "07:00", gotHome: "17:00", fuel: "company", miles: { from: "office" } } });
const thuMi = r.j.day.stops[0].legMi;
db.prepare("UPDATE sites SET postcode='GU1 1AA' WHERE site_number='0300'").run();
d = await cardOf(OFF, THU, EVE);
ok("a confirmed day keeps the miles it was signed off with (not re-worked on opening)", r.j.status === "ok" && d.stops[0].legMi === thuMi && d.status === "ok", d.stops[0]);
db.prepare("UPDATE sites SET postcode='RG1 1AA' WHERE site_number='0300'").run();
r = await L(OFF, "POST", "/config", { autoMiles: false });
ok("only a director can change the mileage settings", r.status === 403);
r = await L(DIR, "POST", "/config", { basePostcode: "ZZ9 9ZZ" });
ok("an office postcode that can't be found is refused", r.status === 400);
r = await L(DIR, "POST", "/config", { autoMiles: false });
r = await L(OFF, "POST", "/day", { date: FRI, username: EVE, mode: "save", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
ok("with the switch off nothing is worked out (miles are typed, as before)", !r.j.day.stops[0].legMi && r.j.day.milesInfo == null, r.j.day.stops[0]);
await L(DIR, "POST", "/config", { autoMiles: true });
await L(OFF, "POST", "/day/remove", { date: FRI, username: EVE });

// ═══ 2. PRICE WORK ══════════════════════════════════════════════════════════
const pstop = (x = {}) => ({ kind: "site", name: "Bearwood Store", code: "0217", jobId: "J1", ref: "31999", price: true, ...x });
r = await L(OFF, "POST", "/day", { date: MON, username: PAT, mode: "save", day: { stops: [pstop()], fuel: "allowance" } });
ok("the office can't mark price work for someone not set up for it", r.j.ok && !r.j.day.stops[0].price, r.j.day.stops[0]);
r = await L(OFF, "POST", "/person", { username: PAT, priceWork: true });
ok("…and can't set them up for it", r.status === 403);
r = await L(DIR, "POST", "/person", { username: PAT, priceWork: true });
ok("a director sets Pat up for price work", r.j.ok && r.j.person.priceWork === true);
await L(DIR, "POST", "/person", { username: NIA, priceWork: true });
pushes.length = 0;
r = await L(OFF, "POST", "/day", { date: MON, username: PAT, mode: "save", day: { stops: [pstop({ priceAmt: 999 })], fuel: "allowance" } });
d = r.j.day;
ok("now the office can tick Price work on his job — with no times and no home times needed", d.stops[0].price === true && d.missing.length === 0, { stop: d.stops[0], missing: d.missing });
ok("…a figure sent by the office is ignored: the price is a director's", stored(MON, PAT).stops[0].priceAmt === undefined && d.stops[0].priceAmt === undefined && d.stops[0].priceIn === false, { st: stored(MON, PAT).stops[0], card: d.stops[0] });
r = await L(OFF, "POST", "/day", { date: MON, username: PAT, mode: "confirm", day: { stops: [pstop()], fuel: "allowance" } });
ok("the office confirms the day without the price", r.j.ok && r.j.status === "ok", r.j);
ok("…and the directors are asked for it", pushes.some(p => p.u === DIR && /Price needed/.test(p.title) && /^lprice:/.test(p.tag)), pushes.map(p => [p.u, p.title]));
r = await L(DIR, "GET", "/week?week=" + WK);
let pr = (r.j.prices || []).find(x => x.username === PAT && x.day === MON);
ok("the week lists it under price work, with no price yet", pr && pr.set === false && pr.confirmed === true && pr.amount === null && pr.site === "Bearwood Store", r.j.prices);
r = await L(OFF, "GET", "/week?week=" + WK);
ok("…the office sees the job on that list, never a figure", (r.j.prices || []).some(x => x.username === PAT) && (r.j.prices || []).every(x => !("amount" in x)), r.j.prices);
r = await L(DIR, "POST", "/week/approve", { week: WK, force: true });
ok("the week can't be approved while a price is missing — even forced", r.status === 409 && Array.isArray(r.j.needPrices) && r.j.needPrices.length === 1 && r.j.needPrices[0].name === "Pat Pricer", r.j);
r = await L(OFF, "POST", "/price", { date: MON, username: PAT, i: 0, amount: 180 });
ok("the office can't set a price", r.status === 403);
resolved.length = 0;
r = await L(DIR, "POST", "/price", { date: MON, username: PAT, i: 0, amount: 180 });
ok("a director adds the agreed price", r.j.ok && r.j.day.computed.pricePay === 180 && r.j.day.computed.pay === 180 && r.j.day.computed.priceMissing === 0, r.j.day && r.j.day.computed);
ok("…the request for it is closed", resolved.some(x => /^lprice:/.test(x.tag)), resolved);
r = await L(OFF, "POST", "/day", { date: MON, username: PAT, mode: "save", day: { stops: [pstop()], fuel: "allowance" } });
ok("a later save by the office keeps the director's price", stored(MON, PAT).stops[0].priceAmt === 180 && r.j.day.stops[0].priceIn === true && r.j.day.stops[0].priceAmt === undefined && r.j.status === "ok", { st: stored(MON, PAT).stops[0], card: r.j.day.stops[0] });
ok("…and the office still sees no pay", r.j.day.computed.pay === undefined && r.j.day.computed.pricePay === undefined);

// a mixed day: hourly work in the morning, a price job in the afternoon
// 07:30 → 15:30 = 8h door to door. The price job is 13:00–15:00; the drive to it
// (12:00–13:00) and the drive home after it (15:00–15:30) are in the price.
// Left to pay by the hour: 480 − 120 − 60 − 30 = 270 min = 4.5h × £25 = £112.50.
r = await L(DIR, "POST", "/day", { date: TUE, username: PAT, mode: "confirm", day: { stops: [proj("08:00", "12:00", { legMi: 10, legSrc: "typed" }), pstop({ arrive: "13:00", leave: "15:00", priceAmt: 200, legMi: 20, legSrc: "typed" })],
  leftHome: "07:30", gotHome: "15:30", homeLeg: { legMi: 15, legSrc: "typed" }, fuel: "allowance" } });
let c = r.j.day.computed;
ok("a mixed day: the price job's time and its journeys are not paid by the hour", r.j.ok && c.paid === 270 && c.hourlyPay === 112.5 && c.pricePay === 200 && c.pay === 312.5, c);
const fuelRate = c.fuelPaid / 10;
ok("…and own-vehicle mileage is paid only for the hourly job's journey (10 of the 45 miles)", c.miles === 45 && c.fuelPaid > 0 && Math.abs(fuelRate * 10 - c.fuelPaid) < 0.001 && c.fuelPaid < 45 * fuelRate, c);
r = await L(DIR, "GET", "/jobcosts?all=1");
let rowP = r.j.rows.find(x => x.type === "project" && x.code === "P0900"), rowJ = r.j.rows.find(x => x.key === "j:J1");
ok("job costs: the hourly pay is on the hourly job…", rowP && Math.abs(rowP.wagesSite + rowP.wagesDrive - 112.5) < 0.01, rowP && [rowP.wagesSite, rowP.wagesDrive]);
ok("…and each price is on its own job (£180 + £200)", rowJ && Math.abs(rowJ.wagesSite - 380) < 0.01 && rowJ.wagesDrive === 0 && rowJ.priceN === 2, rowJ && [rowJ.wagesSite, rowJ.wagesDrive, rowJ.priceN]);

// …and the same mixed day with NO times on the price job can't be signed off:
// its hours could not be taken out, so they would be paid twice.
r = await L(DIR, "POST", "/day", { date: WED, username: PAT, mode: "confirm", day: { stops: [proj("08:00", "12:00"), pstop({ arrive: "13:00", priceAmt: 200 })], leftHome: "07:30", gotHome: "17:00", fuel: "company" } });
ok("a day that mixes hourly work with a price job needs the price job's times before it is signed off", r.status === 400 && (r.j.missing || []).some(m => /price-work job/.test(m)), r.j);
r = await L(DIR, "POST", "/day", { date: WED, username: PAT, mode: "save", day: { stops: [proj("08:00", "12:00"), pstop({ arrive: "13:00", priceAmt: 200 })], leftHome: "07:30", gotHome: "17:00", fuel: "company" } });
ok("…saved as a draft, it says what is needed", r.j.ok && r.j.status === "open" && (r.j.day.missing || []).some(m => /price-work job/.test(m)), r.j.day && r.j.day.missing);
await L(DIR, "POST", "/day/remove", { date: WED, username: PAT });

// someone with no hourly rate at all, doing nothing but price work
r = await L(OFF, "POST", "/day", { date: MON, username: NIA, mode: "confirm", day: { stops: [pstop()], fuel: "none" } });
ok("someone with no hourly rate can be signed off on a day of price work only", r.j.ok && r.j.status === "ok" && !r.j.day.needRate, r.j);
r = await L(OFF, "POST", "/day", { date: TUE, username: NIA, mode: "confirm", day: { stops: [bear("08:00", "16:00")], leftHome: "07:30", gotHome: "16:30", fuel: "none" } });
ok("…but still needs a rate for a day paid by the hour", r.status === 400 && r.j.needRate === true, r.j);
await L(DIR, "POST", "/price", { date: MON, username: NIA, i: 0, amount: 150 });
r = await L(DIR, "POST", "/price", { date: MON, username: NIA, i: 5, amount: 150 });
ok("a price can only go on a job marked as price work", r.status === 409);
r = await L(PAT, "GET", "/my?week=" + WK);
d = r.j.days.find(x => x.date === TUE);
ok("Pat sees which of his jobs were price work (no figures while the week is open)", d && d.stops[1].price === true && d.priceN === 1 && r.j.money === null && d.pay === undefined, d);
ok("…and the mileage he is shown is the miles he is paid for (10), not the price job's journeys", d && d.miles === 10, d && d.miles);

// ═══ 3. RECEIPTS ════════════════════════════════════════════════════════════
pushes.length = 0;
r = await LF(EVE, "/receipt", { date: TUE, amount: "12.50", kind: "parking", note: "Car park at the store" });
ok("a receipt with no picture is refused", r.status === 400 && /photo or document/i.test(r.j.error), r.j);
r = await LF(EVE, "/receipt", { date: TUE, amount: "12.50", kind: "parking" }, { name: "notes.txt", type: "text/plain" });
ok("…and so is a file that isn't a photo or PDF", r.status === 400);
r = await LF(EVE, "/receipt", { date: add(TODAY, 1), amount: "5", kind: "parking" }, {});
ok("…or a date that hasn't happened", r.status === 400);
r = await LF(EVE, "/receipt", { date: TUE, amount: "0", kind: "parking" }, {});
ok("…or no amount", r.status === 400);
r = await LF(EVE, "/receipt", { date: TUE, amount: "5", kind: "parking", username: SOL }, {});
ok("an engineer can't add a receipt for someone else", r.status === 403);
r = await LF(EVE, "/receipt", { date: TUE, amount: "12.50", kind: "parking", note: "Car park at the store" }, { name: "IMG 0001.jpg" });
const rcE = r.j.receipt;
ok("Eve sends her own receipt with a photo — it waits to be checked", r.j.ok && rcE.status === "pending" && rcE.amount === 12.5 && r.j.paidWith === WK && rcE.week === WK, r.j);
ok("…the picture is stored", [...files.keys()].some(k => k.startsWith("labourreceipts/1/") && k.includes("/" + TUE + "/")), [...files.keys()]);
ok("…and the office is asked to check it", pushes.some(p => p.u === OFF && /Receipt to check/.test(p.title)) && !pushes.some(p => p.u === EVE), pushes.map(p => [p.u, p.title]));
r = await L(EVE, "GET", "/my?week=" + WK);
let mine = (r.j.receipts || []).find(x => x.id === rcE.id);
ok("she sees it on her own hours, waiting", mine && mine.status === "pending" && mine.canDelete === true && /receipt-file/.test(mine.url), mine);
{ const u2 = new URL(mine.url); const res = await labour.handle(new Request(u2), env, ctx, u2, null);
  ok("the picture opens from its signed link, with no login", res.status === 200 && res.headers.get("Content-Type") === "image/jpeg", res.status);
  const bad = new URL(mine.url.replace(/sig=[0-9a-f]{6}/, "sig=000000")); const res2 = await labour.handle(new Request(bad), env, ctx, bad, null);
  ok("…a tampered link doesn't", res2.status === 403, res2.status);
  const bare = new URL("https://api.test/labour/receipt-file?key=" + encodeURIComponent(u2.searchParams.get("key"))); const res3 = await labour.handle(new Request(bare), env, ctx, bare, null);
  ok("…nor the bare address", res3.status === 403, res3.status);
  env.FILE_SIGNING_SECRET = ""; const res4 = await labour.handle(new Request(u2), env, ctx, u2, null);
  const r5 = await L(EVE, "GET", "/my?week=" + WK);
  ok("with nothing to sign links with, no link is given out and nothing opens", res4.status === 403 && (r5.j.receipts || []).every(x => x.url === ""), res4.status);
  env.FILE_SIGNING_SECRET = "made-up-test-secret"; }
r = await L(OFF, "GET", "/week?week=" + WK);
let rowE = r.j.live.sheet.find(p => p.username === EVE);
ok("the weekly sheet shows it as waiting — not yet paid", rowE && rowE.expensesPending === 1 && rowE.expenses === 0 && (r.j.receipts || []).some(x => x.id === rcE.id && x.status === "pending"), rowE && [rowE.expenses, rowE.expensesPending]);
r = await L(EVE, "POST", "/receipt/check", { id: rcE.id, action: "ok" });
ok("an engineer can't check receipts", r.status === 403);
pushes.length = 0; resolved.length = 0;
r = await L(OFF, "POST", "/receipt/check", { id: rcE.id, action: "ok" });
ok("the office accepts it", r.j.ok && r.j.receipt.status === "ok" && r.j.receipt.checkedBy === OFF, r.j);
ok("…Eve is told it will be paid with that week", pushes.some(p => p.u === EVE && /Receipt accepted/.test(p.title)) && resolved.some(x => /^lrc:/.test(x.tag)), pushes.map(p => [p.u, p.title]));
r = await L(EVE, "POST", "/receipt/delete", { id: rcE.id });
ok("once checked, she can't take it back herself", r.status === 403);
// the office adds one for Sol, against a job
r = await LF(OFF, "/receipt", { date: TUE, amount: "40", kind: "materials", note: "Fixings", username: SOL, job: JSON.stringify({ jobId: "J1", code: "0217", name: "Bearwood Store", ref: "31999" }) }, { name: "till.pdf", type: "application/pdf" });
const rcS = r.j.receipt;
ok("the office adds a receipt for Sol against a job — no second check needed", r.j.ok && rcS.status === "ok" && rcS.job && rcS.job.jobId === "J1", r.j);
// the office's own receipt is checked by someone else
r = await LF(OFF, "/receipt", { date: MON, amount: "8", kind: "parking" }, {});
const rcO = r.j.receipt;
ok("the office's own receipt waits for someone else", r.j.ok && rcO.status === "pending");
r = await L(OFF, "POST", "/receipt/check", { id: rcO.id, action: "ok" });
ok("…she can't accept her own", r.status === 403);
r = await L(UNA, "POST", "/receipt/check", { id: rcO.id, action: "reject" });
ok("turning one down needs a reason", r.status === 400);
r = await L(UNA, "POST", "/receipt/check", { id: rcO.id, action: "reject", reason: "Not a work journey" });
ok("another member of the office turns it down, with the reason", r.j.ok && r.j.receipt.status === "rejected" && r.j.receipt.reason === "Not a work journey");
// one she changes her mind about
r = await LF(EVE, "/receipt", { date: WED, amount: "3", kind: "parking" }, {});
r = await L(EVE, "POST", "/receipt/delete", { id: r.j.receipt.id });
ok("Eve can take back one of her own that hasn't been checked", r.j.ok === true);
r = await L(DIR, "GET", "/week?week=" + WK);
rowE = r.j.live.sheet.find(p => p.username === EVE); let rowS = r.j.live.sheet.find(p => p.username === SOL);
ok("the sheet: accepted receipts are added to what each person is paid", rowE.expenses === 12.5 && rowE.expensesN === 1 && rowE.expensesPending === 0 && Math.abs(rowE.toPay - (rowE.total + rowE.fuel + 12.5)) < 0.005, rowE && [rowE.expenses, rowE.toPay, rowE.total, rowE.fuel]);
ok("…someone with only a receipt that week is still on it", rowS && rowS.expenses === 40 && rowS.toPay >= 40, rowS);
ok("…a turned-down receipt is not paid", !r.j.live.sheet.some(p => p.username === OFF && p.expenses > 0) && r.j.live.totals.expenses === 52.5, r.j.live.totals);
r = await L(OFF, "GET", "/week?week=" + WK);
ok("the office sees the receipt amounts (they check them) but still no pay", r.j.live.sheet.find(p => p.username === EVE).expenses === 12.5 && r.j.live.sheet.find(p => p.username === EVE).toPay === undefined && r.j.live.sheet.find(p => p.username === EVE).pay === undefined);
r = await L(DIR, "GET", "/jobcosts?job=J1");
ok("a receipt against a job is a materials cost on that job", r.j.row && r.j.row.receipts === 40 && r.j.row.materials >= 40 && r.j.row.pos.some(x => x.receipt && x.cost === 40 && x.supplier === "Sol Selfemp"), r.j.row && [r.j.row.materials, r.j.row.receipts]);

// approve the week → frozen with it, on the invoice, and then fixed
for (const [day, who] of [[TUE, EVE], [WED, EVE]]) await L(OFF, "POST", "/day/remove", { date: day, username: who });
await L(OFF, "POST", "/day/remove", { date: TUE, username: SOL }); await L(OFF, "POST", "/day/remove", { date: THU, username: SOL });
r = await L(OFF, "POST", "/day", { date: MON, username: EVE, mode: "confirm", day: { stops: [bear("08:00", "16:00")], leftHome: "07:00", gotHome: "17:00", fuel: "company" } });
r = await L(DIR, "POST", "/week/approve", { week: WK, force: true });
ok("with every price in, the week is approved", r.j.ok === true, r.j);
r = await L(DIR, "GET", "/week?week=" + WK);
let fz = r.j.frozen;
ok("the approved sheet carries the receipts and the price work", fz && fz.sheet.find(p => p.username === EVE).expenses === 12.5 && fz.sheet.find(p => p.username === PAT).price === 380 && fz.sheet.find(p => p.username === PAT).priceN === 2 && r.j.drift === false, fz && fz.sheet.map(p => [p.username, p.expenses, p.price]));
ok("…someone on price work only is not flagged as having no rate", fz.sheet.find(p => p.username === NIA).noRate === false && fz.sheet.find(p => p.username === NIA).pay === 150, fz.sheet.find(p => p.username === NIA));
r = await T(SOL, "POST", "/invoice", { week: WK });
ok("Sol's invoice for a week with only a receipt in it: the receipt is the total", r.j.ok && r.j.total === 40, r.j);
r = await T(PAT, "POST", "/invoice", { week: WK });
const patRow = fz.sheet.find(p => p.username === PAT);
ok("Pat's invoice = his hourly pay + both prices + his mileage", r.j.ok && Math.abs(r.j.total - (patRow.pay + patRow.fuel)) < 0.005 && patRow.pay === 180 + 312.5, { inv: r.j, patRow: [patRow.pay, patRow.fuel] });
r = await L(PAT, "GET", "/my?week=" + WK);
ok("once approved Pat sees what his invoice comes to (price work included in it) — but not the price of a job", r.j.money && r.j.money.price === undefined && Math.abs(r.j.money.total - (patRow.pay + patRow.fuel)) < 0.005
  && r.j.days.every(d => d.price === undefined && d.pay === undefined), r.j.money);
r = await L(OFF, "POST", "/receipt/check", { id: rcE.id, action: "reject", reason: "changed my mind" });
ok("after approval the office can't change a paid receipt", r.status === 409);
r = await L(OFF, "POST", "/receipt/delete", { id: rcS.id });
ok("…or remove one", r.status === 409);
r = await LF(EVE, "/receipt", { date: WED, amount: "6", kind: "parking" }, {});
ok("a receipt for a day in a week already approved is paid with the week being entered now", r.j.ok && r.j.receipt.week === NOWWK && r.j.paidWith === NOWWK, r.j.receipt);
const late = r.j.receipt.id;
r = await L(DIR, "GET", "/week?week=" + WK);
ok("…so the approved week is unchanged by it", r.j.drift === false && !(r.j.receipts || []).some(x => x.id === late));
r = await L(DIR, "POST", "/receipt/check", { id: rcE.id, action: "edit", amount: 15 });
r = await L(DIR, "GET", "/week?week=" + WK);
ok("a director correcting an approved receipt shows the week as changed since approval", r.j.drift === true);

// ═══ 4. JOB VALUE + VALUATIONS ══════════════════════════════════════════════
r = await L(OFF, "GET", "/jobcosts?all=1");
ok("job costs is directors only", r.status === 403);
r = await L(OFF, "POST", "/jobvalue", { project: "PRJ-1", value: 10000 });
ok("…so is setting a job's value", r.status === 403);
r = await L(DIR, "POST", "/jobvalue", { project: "PRJ-1", value: 10000 });
ok("a director sets the project's value", r.j.ok && r.j.value === 10000, { s: r.status, j: r.j });
ok("…in the one store the project page uses, and on the project itself", ((await getProjFin(env, 1, "harbour fit out")) || {}).value === 10000 && JSON.parse(db.prepare("SELECT data FROM projects WHERE id='PRJ-1'").get().data).contractValue === 10000, await getProjFin(env, 1));
r = await L(DIR, "GET", "/jobcosts?project=PRJ-1&code=P0900");
let f = r.j.row && r.j.row.fin;
ok("the project shows value, cost so far, profit and what is left to draw", f && f.value === 10000 && f.cost === r.j.row.total && f.profit === r2(10000 - r.j.row.total) && f.drawn === 0 && f.leftToDraw === 10000 && f.overdrawn === false, f);
r = await L(DIR, "POST", "/valuation", { project: "PRJ-1", amount: 3000, date: MON, note: "Valuation 1" });
ok("a valuation is added", r.j.ok === true);
r = await L(DIR, "GET", "/jobcosts?project=PRJ-1&code=P0900"); f = r.j.row.fin;
ok("…and counted: drawn £3,000, £7,000 left to draw", f.drawn === 3000 && f.leftToDraw === 7000 && f.valuations.length === 1 && f.drawnVsCost === r2(3000 - f.cost), f);
await L(DIR, "POST", "/valuation", { project: "PRJ-1", amount: 8000, date: TUE, note: "Valuation 2" });
r = await L(DIR, "GET", "/jobcosts?project=PRJ-1&code=P0900"); f = r.j.row.fin;
ok("drawing more than the job is worth is flagged", f.drawn === 11000 && f.overdrawn === true && f.leftToDraw === -1000, f);
r = await L(DIR, "POST", "/valuation/delete", { project: "PRJ-1", id: f.valuations[1].id });
r = await L(DIR, "GET", "/jobcosts?project=PRJ-1&code=P0900"); f = r.j.row.fin;
ok("a valuation can be removed", f.drawn === 3000 && f.overdrawn === false);
r = await L(DIR, "GET", "/jobcosts?all=1");
rowP = r.j.rows.find(x => x.type === "project" && x.code === "P0900");
ok("the list carries each job's value and what has been drawn", rowP.value === 10000 && rowP.drawn === 3000, rowP && [rowP.value, rowP.drawn]);
r = await L(DIR, "POST", "/jobvalue", { job: "J1", value: 950 });
r = await L(DIR, "GET", "/jobcosts?job=J1"); f = r.j.row.fin;
ok("a reactive job can be given a value too — profit against what it has cost", r.j.row.value === 950 && f && f.value === 950 && f.profit === r2(950 - r.j.row.total) && JSON.parse(db.prepare("SELECT data FROM sla_jobs WHERE id='J1'").get().data).orderValue === 950, f);
await L(DIR, "POST", "/valuation", { job: "J1", amount: 400, date: TUE });
r = await L(DIR, "GET", "/jobcosts?job=J1");
ok("…and have a draw against it", r.j.row.fin.drawn === 400 && r.j.row.fin.leftToDraw === 550, r.j.row.fin);
r = await L(DIR, "POST", "/jobvalue", { project: "PRJ-1", value: "" });
r = await L(DIR, "GET", "/jobcosts?project=PRJ-1&code=P0900");
ok("clearing the value leaves the valuations in place", r.j.row.fin.value === null && r.j.row.fin.drawn === 3000 && r.j.row.fin.profit === undefined, r.j.row.fin);
db.prepare("INSERT INTO projects (id,tenant_id,number,name,status,site_number,data) VALUES ('PRJ-2','1.0','P0901','Quay Refurb','live','P0901','{}')").run();
await L(DIR, "POST", "/jobvalue", { project: "PRJ-2", value: 5000 });
r = await L(DIR, "GET", "/jobcosts?project=PRJ-2");
ok("a project with nothing costed to it yet still opens, with its value", r.j.row && r.j.row.name === "Quay Refurb" && r.j.row.fin && r.j.row.fin.value === 5000 && r.j.row.fin.cost === 0, r.j.row);

// ═══ a mate matched to someone on price work ════════════════════════════════
// The agreed price is the lead's own deal. A mate copies the sites and times,
// and is paid their own hours — never a second copy of the price.
r = await L(DIR, "POST", "/day", { date: TODAY, username: PAT, mode: "confirm", day: { stops: [pstop({ arrive: "09:00", leave: "12:00", priceAmt: 210 })], leftHome: "08:30", gotHome: "12:30", fuel: "allowance" } });
ok("a price-work day is confirmed for the lead", r.j.ok && r.j.status === "ok" && r.j.day.computed.pricePay === 210, r.j.day && r.j.day.computed);
r = await L(DIR, "POST", "/day/match", { date: TODAY, lead: PAT, mate: EVE });
let mate = stored(TODAY, EVE);
ok("a mate matched to that day copies the site and the times, not the price", r.j.ok && mate && mate.status === "matched" && mate.stops.length === 1 && mate.stops[0].arrive === "09:00" && !("price" in mate.stops[0]) && !("priceAmt" in mate.stops[0]), mate && mate.stops);
d = await cardOf(DIR, TODAY, EVE);
ok("…and is paid their own hours for it (4h door to door at £20)", d && d.computed.pay === 80 && !d.computed.priceN, d && d.computed);
r = await L(DIR, "POST", "/day", { date: TODAY, username: PAT, mode: "confirm", day: { stops: [pstop({ arrive: "09:00", leave: "13:00", priceAmt: 210 })], leftHome: "08:30", gotHome: "13:30", fuel: "allowance" } });
mate = stored(TODAY, EVE);
ok("the lead's day is changed — the mate follows the times, still with no price", r.j.ok && mate.stops[0].leave === "13:00" && !("price" in mate.stops[0]) && !("priceAmt" in mate.stops[0]), mate && mate.stops);

// ═══ a receipt added before the office takes over the hours ═════════════════
// Weeks before the switch-over are never approved in Daily Labour, so a receipt
// put on one would never be paid — it goes on the first week that will be.
await L(DIR, "POST", "/config", { officeEntryFrom: add(NOWWK, 7) });
r = await LF(OFF, "/receipt", { username: SOL, date: TODAY, amount: 7.2, kind: "parking", note: "" }, { name: "parking.jpg" });
ok("a receipt added before the switch-over week is paid with the first week the office enters", r.j.ok && r.j.paidWith === add(NOWWK, 7) && r.j.receipt.week === add(NOWWK, 7), r.j);
await L(DIR, "POST", "/config", { officeEntryFrom: WK });

// ═══ someone whose work is nearly all price work, at a usual price ══════════
// A director sets their usual price for a job once, and that nearly all their
// work is price work. Every job of theirs then STARTS as price work at that
// price: the office just confirms the day, and nobody types the figure again.
person("Remy", "Rates", "field", "Self Employed"); perm.run("Remy Rates", "EngTimesheet");
const REMY = "Remy Rates", W2 = add(WK, -14), W2TUE = add(W2, 1), W2WED = add(W2, 2), W2THU = add(W2, 3);
db.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,status,assigned_to,site_code,scheduled_at,created_at,data) VALUES ('J9',1,'32001','Fixed wire test','Scheduled','Remy Rates','0217',?,?,?)")
  .run(W2 + "T09:00:00.000Z", W2 + "T08:00:00.000Z", JSON.stringify({ siteName: "Bearwood Store", siteCode: "0217", postcode: "BH1 1AA", assignedEngineers: ["Remy Rates"] }));
r = await L(OFF, "POST", "/person", { username: REMY, priceUsual: 350 });
ok("the office can't set someone's usual price", r.status === 403);
r = await L(DIR, "POST", "/person", { username: REMY, priceUsual: -5 });
ok("a usual price has to be a real amount", r.status === 400);
r = await L(DIR, "POST", "/person", { username: REMY, priceUsual: 350 });
ok("a director sets a usual price for a job — which sets them up for price work", r.j.ok && r.j.person.priceUsual === 350 && r.j.person.priceWork === true && r.j.person.priceAlways === false, r.j.person);
r = await L(DIR, "POST", "/person", { username: REMY, priceAlways: true });
ok("…and that nearly all their work is price work", r.j.ok && r.j.person.priceAlways === true, r.j.person);
r = await L(OFF, "GET", "/people");
let rp = (r.j.people || []).find(x => x.username === REMY);
ok("the office sees that they are on price work, never the figure", rp && rp.priceWork === true && rp.priceAlways === true && !("priceUsual" in rp), rp);

d = await cardOf(OFF, W2, REMY);
ok("their booked job arrives already ticked as price work, with the price in — and no figure for the office", d && d.stops.length === 1 && d.stops[0].price === true && d.stops[0].priceIn === true && !("priceAmt" in d.stops[0]) && d.priceAlways === true && !("priceUsual" in d) && d.missing.length === 0, d && { stops: d.stops, missing: d.missing, pu: d.priceUsual });
d = await cardOf(DIR, W2, REMY);
ok("a director sees the usual price on it", d && d.stops[0].priceAmt === 350 && d.priceUsual === 350 && d.computed.pricePay === 350 && d.computed.priceMissing === 0 && !d.needRate, d && { st: d.stops[0], c: d.computed });

pushes.length = 0;
r = await L(OFF, "POST", "/day", { date: W2, username: REMY, mode: "confirm", day: { stops: [{ kind: "site", name: "Bearwood Store", code: "0217", jobId: "J9", ref: "32001" }], fuel: "allowance" } });
ok("the office confirms the day with nothing typed: no times, no home times, no price", r.j.ok && r.j.status === "ok" && stored(W2, REMY).stops[0].price === true && stored(W2, REMY).stops[0].priceAmt === 350, { r: r.j, st: stored(W2, REMY) });
ok("…and no director is asked for a price", !pushes.some(p => /Price needed/.test(p.title)), pushes.map(p => p.title));
ok("…the office still sees no figure in the reply", r.j.day.stops[0].priceIn === true && !("priceAmt" in r.j.day.stops[0]) && r.j.day.computed.pay === undefined);

// the odd job paid by the hour: unticked, and it stays unticked
r = await L(OFF, "POST", "/day", { date: W2TUE, username: REMY, mode: "save", day: { stops: [{ kind: "site", name: "Harbour Fit-out", code: "P0900", price: false, arrive: "08:00", leave: "12:00" }], leftHome: "07:30", gotHome: "12:30", fuel: "allowance" } });
ok("a job unticked by hand stays paid by the hour", r.j.ok && stored(W2TUE, REMY).stops[0].price === false && !("priceAmt" in stored(W2TUE, REMY).stops[0]) && !r.j.day.computed.priceN, { st: stored(W2TUE, REMY), c: r.j.day.computed });
d = await cardOf(OFF, W2TUE, REMY);
ok("…also when the day is opened again", d && d.stops[0].price === false && (d.missing || []).some(m => /pay rate/.test(m)), d && { st: d.stops[0], missing: d.missing });

// ONE PRICE PER JOB. The same job again the next day, added by hand with nothing
// ticked → price work — but the price isn't added a second time.
const J9STOP = { kind: "site", name: "Bearwood Store", code: "0217", jobId: "J9", ref: "32001" };
r = await L(OFF, "POST", "/day", { date: W2TUE, username: REMY, mode: "confirm", day: { stops: [J9STOP], fuel: "allowance" } });
let s2 = stored(W2TUE, REMY).stops[0];
ok("the same job on a second day is price work too — but isn't priced twice", r.j.ok && r.j.status === "ok" && s2.price === true && s2.priceAmt === 0 && s2.priceAuto === true && s2.priceWith === W2, s2);
ok("…the office is told which day carries the price, with no figure", r.j.day.stops[0].priceWith === W2 && r.j.day.stops[0].priceIn === true && !("priceAmt" in r.j.day.stops[0]), r.j.day.stops[0]);
ok("…and no director is asked for a price", !pushes.some(p => /Price needed/.test(p.title)), pushes.map(p => p.title));
r = await L(DIR, "GET", "/week?week=" + W2);
let pl = (r.j.prices || []).filter(x => x.username === REMY);
ok("the week lists the price once — on the first day, the second day sharing it", pl.length === 2 && pl[0].amount === 350 && pl[0].usual === true && pl[1].amount === 0 && pl[1].shared === W2 && !pl[1].again && !pl[1].orphan && pl.every(x => x.set && x.confirmed), pl);
r = await L(OFF, "GET", "/week?week=" + W2);
ok("…the office sees which day shares it but no figures", (r.j.prices || []).filter(x => x.username === REMY).every(x => !("amount" in x) && !("usual" in x)) && (r.j.prices || []).some(x => x.shared === W2), r.j.prices);
r = await L(DIR, "GET", "/jobcosts?job=J9");
ok("the job has cost ONE price, with no 'no pay rate' flag", r.j.row && Math.abs(r.j.row.wagesSite - 350) < 0.01 && !r.j.row.noRate && (r.j.row.people || []).every(x => !x.noRate) && (r.j.row.byDay || []).every(x => !x.noRate), r.j.row && { w: r.j.row.wagesSite, nr: r.j.row.noRate, people: r.j.row.people, byDay: r.j.row.byDay });

// a director can still put a price on the second day — it is then their figure
r = await L(DIR, "POST", "/price", { date: W2TUE, username: REMY, i: 0, amount: 120 });
s2 = stored(W2TUE, REMY).stops[0];
ok("a director can still price the second day", r.j.ok && s2.priceAmt === 120 && !("priceAuto" in s2) && !("priceWith" in s2) && r.j.day.computed.pricePay === 120 && r.j.day.computed.priceMissing === 0, s2);
r = await L(OFF, "POST", "/day", { date: W2TUE, username: REMY, mode: "confirm", day: { stops: [{ ...J9STOP, price: true }], fuel: "allowance" } });
ok("…a later save by the office keeps the director's figure", r.j.ok && stored(W2TUE, REMY).stops[0].priceAmt === 120 && !stored(W2TUE, REMY).stops[0].priceAuto, stored(W2TUE, REMY).stops[0]);
r = await L(DIR, "GET", "/week?week=" + W2);
pl = (r.j.prices || []).filter(x => x.username === REMY);
ok("…and the week then asks whether it is one price or two", pl[1].again === W2 && !pl[1].shared && pl[1].amount === 120, pl);
r = await L(DIR, "POST", "/price", { date: W2TUE, username: REMY, i: 0, amount: null });
s2 = stored(W2TUE, REMY).stops[0];
ok("clearing it goes back to sharing the first day's price", r.j.ok && s2.priceAmt === 0 && s2.priceAuto === true && s2.priceWith === W2, s2);

// changing the usual price later never re-prices a day already signed off
r = await L(DIR, "POST", "/person", { username: REMY, priceUsual: 370 });
d = await cardOf(DIR, W2, REMY);
ok("a new usual price leaves a confirmed day as it was signed off", r.j.ok && stored(W2, REMY).stops[0].priceAmt === 350 && d.stops[0].priceAmt === 350 && d.computed.pricePay === 350, d && d.stops[0]);
r = await L(OFF, "POST", "/day", { date: W2, username: REMY, mode: "confirm", day: { stops: [{ ...J9STOP, price: true }], fuel: "allowance" } });
ok("…also when the office saves that confirmed day again", r.j.ok && stored(W2, REMY).stops[0].priceAmt === 350 && stored(W2, REMY).stops[0].priceAuto === true, stored(W2, REMY).stops[0]);
r = await L(OFF, "POST", "/day", { date: W2WED, username: REMY, mode: "confirm", day: { stops: [{ kind: "site", name: "Hilltop Store", code: "0300" }], fuel: "allowance" } });
ok("…and the next day entered takes the new one", r.j.ok && stored(W2WED, REMY).stops[0].priceAmt === 370, stored(W2WED, REMY));

// a DIFFERENT job at the same site is its own price — flagged for a director to check
const mkJob = (id, ref, code, name, when) => db.prepare("INSERT INTO sla_jobs (id,tenant_id,helpdesk_ref,description,status,assigned_to,site_code,scheduled_at,created_at,data) VALUES (?,1,?,'Fixed wire test','Scheduled','Remy Rates',?,?,?,?)")
  .run(id, ref, code, when + "T09:00:00.000Z", when + "T08:00:00.000Z", JSON.stringify({ siteName: name, siteCode: code, postcode: "BH1 1AA", assignedEngineers: ["Remy Rates"] }));
const W2FRI = add(W2, 4), W3 = add(W2, -7), W3TUE = add(W3, 1), W3WED = add(W3, 2), W3THU = add(W3, 3), W3FRI = add(W3, 4);
mkJob("J10", "32002", "0217", "Bearwood Store", W2FRI);
r = await L(OFF, "POST", "/day", { date: W2FRI, username: REMY, mode: "confirm", day: { stops: [{ kind: "site", name: "Bearwood Store", code: "0217", jobId: "J10", ref: "32002" }], fuel: "allowance" } });
ok("a different job at the same site takes its own price", r.j.ok && stored(W2FRI, REMY).stops[0].priceAmt === 370 && !stored(W2FRI, REMY).stops[0].priceWith, stored(W2FRI, REMY).stops[0]);
r = await L(DIR, "GET", "/week?week=" + W2);
pl = (r.j.prices || []).filter(x => x.username === REMY);
ok("…and the week flags it: price work at that site earlier in the week too", pl.some(x => x.day === W2FRI && x.again === W2 && !x.shared && x.amount === 370), pl);

// the same job twice in ONE day (left and came back): one price
mkJob("J11", "32003", "0300", "Hilltop Store", W3);
r = await L(OFF, "POST", "/day", { date: W3, username: REMY, mode: "confirm", day: { stops: [{ kind: "site", name: "Hilltop Store", code: "0300", jobId: "J11", ref: "32003" }, { kind: "site", name: "Harbour Fit-out", code: "P0900" }, { kind: "site", name: "Hilltop Store", code: "0300", jobId: "J11", ref: "32003" }], fuel: "allowance" } });
let st3 = stored(W3, REMY).stops;
ok("the same job twice in one day is priced once", r.j.ok && st3[0].priceAmt === 370 && st3[1].priceAmt === 370 && st3[2].priceAmt === 0 && st3[2].priceWith === W3, st3);

// it doesn't matter which day is entered first
mkJob("J12", "32004", "0217", "Bearwood Store", W3TUE);
const J12STOP = { kind: "site", name: "Bearwood Store", code: "0217", jobId: "J12", ref: "32004" };
r = await L(OFF, "POST", "/day", { date: W3WED, username: REMY, mode: "confirm", day: { stops: [J12STOP], fuel: "allowance" } });
r = await L(OFF, "POST", "/day", { date: W3TUE, username: REMY, mode: "confirm", day: { stops: [J12STOP], fuel: "allowance" } });
ok("entering the EARLIER day second still gives one price", r.j.ok && stored(W3WED, REMY).stops[0].priceAmt === 370 && stored(W3TUE, REMY).stops[0].priceAmt === 0 && stored(W3TUE, REMY).stops[0].priceWith === W3WED, [stored(W3TUE, REMY).stops[0], stored(W3WED, REMY).stops[0]]);

// a day still being entered follows what the other day says; a confirmed one is flagged instead
r = await L(OFF, "POST", "/day", { date: W3THU, username: REMY, mode: "save", day: { stops: [J12STOP], fuel: "allowance" } });
ok("a third day on the job, still a draft, shares the price as well", r.j.ok && stored(W3THU, REMY).stops[0].priceAmt === 0 && stored(W3THU, REMY).stops[0].priceWith === W3WED, stored(W3THU, REMY).stops[0]);
r = await L(OFF, "POST", "/day", { date: W3WED, username: REMY, mode: "confirm", day: { stops: [{ kind: "site", name: "Hilltop Store", code: "0300" }], fuel: "allowance" } });   // the Wednesday turns out to be another site
d = await cardOf(DIR, W3THU, REMY);
ok("if the day carrying the price changes, a draft sharing it takes the price itself", d && d.stops[0].priceAmt === 370 && !d.stops[0].priceWith && d.stops[0].priceAuto === true, d && d.stops[0]);
r = await L(DIR, "GET", "/week?week=" + W3);
pl = (r.j.prices || []).filter(x => x.username === REMY);
ok("…and a CONFIRMED day that was sharing it is flagged, never re-priced behind anyone's back", stored(W3TUE, REMY).stops[0].priceAmt === 0 && pl.some(x => x.day === W3TUE && x.shared === W3WED && x.orphan === true), pl.filter(x => x.day === W3TUE));

// a director's own saves: a figure the system filled in is worked out again; one they typed is theirs
r = await L(DIR, "POST", "/day", { date: W3FRI, username: REMY, mode: "save", day: { stops: [{ ...J9STOP, price: true, priceAmt: 370, priceAuto: true }], fuel: "allowance" } });
ok("a director adding a job that is already priced on another day gets £0 there, not the pre-filled usual price", r.j.ok && stored(W3FRI, REMY).stops[0].priceAmt === 0 && stored(W3FRI, REMY).stops[0].priceWith === W2 && r.j.day.stops[0].priceAmt === 0, stored(W3FRI, REMY).stops[0]);
r = await L(DIR, "POST", "/day", { date: W3FRI, username: REMY, mode: "save", day: { stops: [{ ...J9STOP, price: true, priceAmt: 200 }], fuel: "allowance" } });
ok("…a price the director types stays", r.j.ok && stored(W3FRI, REMY).stops[0].priceAmt === 200 && !stored(W3FRI, REMY).stops[0].priceAuto && !stored(W3FRI, REMY).stops[0].priceWith, stored(W3FRI, REMY).stops[0]);
r = await L(DIR, "POST", "/day", { date: W3FRI, username: REMY, mode: "save", day: { stops: [{ ...J9STOP, price: true, priceAmt: 250, priceAuto: true }], fuel: "allowance" } });
ok("…even from a page that still marks it as filled in by the system", r.j.ok && stored(W3FRI, REMY).stops[0].priceAmt === 250 && !stored(W3FRI, REMY).stops[0].priceAuto, stored(W3FRI, REMY).stops[0]);
r = await L(OFF, "POST", "/day", { date: W3FRI, username: REMY, mode: "save", day: { stops: [{ ...J9STOP, price: true, priceAmt: 999, priceAuto: true, priceWith: W2 }], fuel: "allowance" } });
ok("…and the office can never change it, whatever it sends", r.j.ok && stored(W3FRI, REMY).stops[0].priceAmt === 250, stored(W3FRI, REMY).stops[0]);


// a usual price WITHOUT "nearly all": only a job ticked as price work takes it
await L(DIR, "POST", "/person", { username: NIA, priceUsual: 150 });
r = await L(OFF, "POST", "/day", { date: W2, username: NIA, mode: "save", day: { stops: [{ kind: "site", name: "Bearwood Store", code: "0217", price: true }, { kind: "site", name: "Harbour Fit-out", code: "P0900", arrive: "13:00", leave: "15:00" }], fuel: "allowance" } });
ok("with a usual price but not 'nearly all', only the ticked job is price work", r.j.ok && stored(W2, NIA).stops[0].priceAmt === 150 && !("price" in stored(W2, NIA).stops[1]), stored(W2, NIA));
r = await L(DIR, "POST", "/person", { username: NIA, priceUsual: "" });
ok("a blank usual price takes it off", r.j.ok && r.j.person.priceUsual === null && r.j.person.priceWork === true, r.j.person);
r = await L(DIR, "POST", "/person", { username: REMY, priceWork: false });
d = await cardOf(DIR, W2THU, REMY);
ok("taking someone off price work stops both", r.j.ok && r.j.person.priceWork === false && r.j.person.priceAlways === false && r.j.person.priceUsual === 370 && (!d || !d.priceAlways), r.j.person);

console.log(`\n${n - fail}/${n} passed`);
process.exit(fail ? 1 : 0);
