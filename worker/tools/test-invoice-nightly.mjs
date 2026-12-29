// The nightly invoice sweep: a PO's cost is filled in by itself only when certain.
//   node --no-warnings worker/tools/test-invoice-nightly.mjs
// The real po.js functions on in-memory SQLite; the mailbox read is a stand-in.
// Made-up suppliers, numbers and amounts only.
import { DatabaseSync } from "node:sqlite";
function shim(sq) {
  const fix = a => a.map(v => v === undefined ? null : (typeof v === "boolean" ? (v ? 1 : 0) : v));
  const prep = sql => { const mk = args => ({ bind: (...a) => mk(a),
    first: async () => { const r = sq.prepare(sql).get(...fix(args)); return r === undefined ? null : r; },
    all: async () => ({ results: sq.prepare(sql).all(...fix(args)) }),
    run: async () => { const r = sq.prepare(sql).run(...fix(args)); return { meta: { changes: Number(r.changes) } }; } }); return mk([]); };
  return { prepare: prep, batch: async l => { for (const s of l) await s.run(); return []; } };
}
const pdb = new DatabaseSync(":memory:");
pdb.exec(`
CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE suppliers (name TEXT, active INTEGER);
CREATE TABLE subcontractors (name TEXT, active INTEGER);
CREATE TABLE po_log (po_number INTEGER PRIMARY KEY, engineer_slug TEXT, engineer_name TEXT, issued_at TEXT, source TEXT, site TEXT, incident_no TEXT, supplier TEXT, description TEXT, needs_review INTEGER,
  office_user_slug TEXT, office_user_name TEXT, cost_category TEXT, trade TEXT, job_id TEXT, job_ref TEXT, vehicle_reg TEXT, cost_ex_vat REAL, deleted INTEGER DEFAULT 0,
  cost_entered_at TEXT, last_edited_by_slug TEXT, last_edited_by_name TEXT, last_edited_at TEXT, vat_rate REAL);
`);
const files = new Map();
const pushes = [];
const env = { PO_DB: shim(pdb), JOB_FILES: { put: async (k, v) => { files.set(k, v); } }, __poPush: async p => { pushes.push(p); } };
const po = await import("../src/routes/po.js");
const { extractFields, labelledPoNumbers } = await import("../src/lib/invoiceparse.js");
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log("PASS  " + n); } else { fail++; console.log("FAIL  " + n + (x !== undefined ? "  → " + JSON.stringify(x) : "")); } };

// ── reading the PO number off an invoice ──
{ const t = "Sample Supplies Ltd\nAccount 10777\nPurchase Order Number: 10659\nInvoice No: INV-20391\nInvoice date 05/01/2027\nSub Total 100.00\nVAT 20.00\nTotal 120.00";
  const f = extractFields(t, ["Sample Supplies"]);
  ok("one number beside a PO label is found, the bare account number is not counted", JSON.stringify(labelledPoNumbers(t)) === "[10659]" && f.poLabelled.length === 1 && f.poNumber === 10659, f);
  ok("two labelled numbers are both reported (so it is never filled in by itself)", labelledPoNumbers("Order No 10659 ... Your ref: 10660").length === 2); }

// ── the rule ──
const P = (over = {}, fover = {}, pover = {}) => ({ tier: "text", mailbox: "m@example.test", messageId: "M1", attachmentId: "A1", receivedDateTime: "2027-01-08T09:00:00Z",
  fields: Object.assign({ poNumbers: [10659], poNumber: 10659, poLabelled: [10659], net: 100, vat: 20, gross: 120, invoiceDate: "2027-01-05", invoiceNumber: "INV-20391", supplier: "Sample Supplies" }, fover),
  po: Object.assign({ po_number: 10659, supplier: "Sample Supplies Ltd", issued_at: "2027-01-04T10:00:00.000Z", priced: false, has_invoice: false, cost_ex_vat: null }, pover), ...over });
ok("everything lines up → certain", po.certainInvoice(P()).ok === true, po.certainInvoice(P()));
ok("read from a picture of the invoice → not certain", !po.certainInvoice(P({ tier: "vision" })).ok);
ok("PO number not beside a label → not certain", !po.certainInvoice(P({}, { poLabelled: [] })).ok);
ok("two labelled numbers → not certain", !po.certainInvoice(P({}, { poLabelled: [10659, 10660] })).ok);
ok("an invoice found before this was built (no label record) → not certain", !po.certainInvoice(P({}, { poLabelled: undefined })).ok);
ok("totals a penny or more out → not certain", !po.certainInvoice(P({}, { gross: 120.5 })).ok);
ok("no total read → not certain", !po.certainInvoice(P({}, { gross: null })).ok);
ok("a credit note (minus figure) → not certain", !po.certainInvoice(P({}, { net: -100, vat: -20, gross: -120 })).ok);
ok("zero-rated: net = total with no VAT line is fine", po.certainInvoice(P({}, { vat: null, gross: 100 })).ok === true);
ok("over £5,000 → left for a person", !po.certainInvoice(P({}, { net: 6000, vat: 1200, gross: 7200 })).ok);
ok("supplier on the invoice is not the PO's → not certain", !po.certainInvoice(P({}, { supplier: "Other Merchant" })).ok);
ok("supplier not read at all → not certain", !po.certainInvoice(P({}, { supplier: null })).ok);
ok("invoice dated a week before the PO → not certain", !po.certainInvoice(P({}, { invoiceDate: "2026-12-27" })).ok);
ok("invoice dated five months after → not certain", !po.certainInvoice(P({}, { invoiceDate: "2027-06-10" })).ok);
ok("no invoice date: the day the email arrived is used", po.certainInvoice(P({}, { invoiceDate: null })).ok === true);
ok("PO already has a cost → not touched", !po.certainInvoice(P({}, {}, { priced: true, cost_ex_vat: 50 })).ok);

// ── a night's run ──
const addPo = (n, supplier, cost) => pdb.prepare("INSERT INTO po_log (po_number, engineer_name, issued_at, source, site, supplier, description, cost_ex_vat, deleted) VALUES (?,?,?,?,?,?,?,?,0)")
  .run(n, "User One", "2027-01-04T10:00:00.000Z", "office", "Sample Site", supplier, "Bits", cost == null ? null : cost);
addPo(10659, "Sample Supplies Ltd"); addPo(10660, "Sample Supplies Ltd"); addPo(10661, "Sample Supplies Ltd"); addPo(10662, "Sample Supplies Ltd");
const brief = n => { const r = pdb.prepare("SELECT * FROM po_log WHERE po_number=?").get(n); return { po_number: n, supplier: r.supplier, issued_at: r.issued_at, priced: r.cost_ex_vat != null, has_invoice: !!r.invoice_key, cost_ex_vat: r.cost_ex_vat }; };
const prop = (n, att, over = {}, fover = {}) => P(Object.assign({ messageId: "M" + att, attachmentId: "A" + att, filename: "inv" + att + ".pdf" }, over), Object.assign({ poNumbers: [n], poNumber: n, poLabelled: [n], invoiceNumber: "INV-" + att }, fover), brief(n));
let calls = [], next = null;
const sweep = async (e, db, o) => { calls.push(o.mode); const out = next(); 
  // what the real sweep does: remember everything it found as waiting
  const v = JSON.stringify({ lastReceived: "2027-01-08T09:00:00Z", outstanding: out.proposals.map(({ po: _p, ...rest }) => rest), oldestScanned: null, backfillDone: !out.moreToScan });
  pdb.prepare("INSERT INTO config (key,value) VALUES ('sweep_state:accounts@mostlane.com',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(v);
  return out; };
const download = async () => new Uint8Array([37, 80, 68, 70]);
const night = (hour, extra = {}) => po.sweepInvoicesNightly(env, 1, Object.assign({ now: { dow: 2, hour, date: "2027-01-12" }, sweep, download, graphOk: true }, extra));
const row = n => pdb.prepare("SELECT * FROM po_log WHERE po_number=?").get(n);

let r = await night(14);
ok("the middle of the day: nothing runs", r.skipped === "hours" && calls.length === 0, r);

next = () => ({ moreToScan: true, proposals: [
  prop(10659, 1),                                            // certain
  prop(10660, 2, { tier: "vision" }),                        // read from a picture
  prop(10661, 3, {}, { supplier: "Other Merchant" }),        // wrong supplier
  Object.assign(prop(10659, 4), { messageId: "M4" }),        // a second invoice naming the same PO, same night
] });
r = await night(1);
ok("it carries on from where the last sweep stopped — the office's list is never reset", calls[0] === "incremental" && r.mode === "incremental", calls);
ok("the certain one is filled in: cost, invoice file, who did it", row(10659).cost_ex_vat === 100 && !!row(10659).invoice_key && files.has(row(10659).invoice_key)
  && /automatic/i.test(row(10659).last_edited_by_name) && row(10659).vat_rate === 20, row(10659));
ok("its invoice details are kept with the PO", (() => { const m = JSON.parse(row(10659).invoice_meta); return m.no === "INV-1" && m.net === 100 && m.gross === 120; })());
ok("the uncertain ones are left exactly as they were", row(10660).cost_ex_vat === null && row(10661).cost_ex_vat === null && !row(10660).invoice_key);
ok("a second invoice for the same PO the same night does not overwrite the first", r.filled === 1 && JSON.parse(row(10659).invoice_meta).no === "INV-1", r);
{ const st = JSON.parse(pdb.prepare("SELECT value FROM config WHERE key='sweep_state:accounts@mostlane.com'").get().value);
  ok("what was filled in comes off the office's waiting list; the rest stay on it", st.outstanding.length === 3 && !st.outstanding.some(o => o.attachmentId === "A1"), st.outstanding.map(o => o.attachmentId));
  ok("…and is marked as dealt with, so it is never offered again", !!pdb.prepare("SELECT 1 FROM invoice_seen WHERE attachment_id='A1' AND status='attached' AND po_number=10659").get()); }

next = () => ({ moreToScan: false, proposals: [prop(10662, 5)] });
r = await night(1);
ok("the next batch carries on from where it left off, not from the start", calls[1] === "incremental" && r.filled === 1 && row(10662).cost_ex_vat === 100 && r.more === false, { calls, r });
r = await night(2);
ok("once the mailbox is read, it stops for the night", r.skipped === "done for tonight" && calls.length === 2, r);

// an invoice the office's sweep found before this was built: no record of the labelled numbers
addPo(10664, "Sample Supplies Ltd"); addPo(10665, "Sample Supplies Ltd");
{ let parsed = 0;
  const parse = async (e, bytes, name) => { parsed++;
    return name === "inv7.pdf"
      ? { tier: "text", fields: { poNumbers: [10664], poNumber: 10664, poLabelled: [10664], net: 100, vat: 20, gross: 120, invoiceDate: "2027-01-05", invoiceNumber: "INV-7", supplier: "Sample Supplies" } }
      : { tier: "text", fields: { poNumbers: [10665, 10777], poNumber: 10665, poLabelled: [], net: 100, vat: 20, gross: 120, invoiceDate: "2027-01-05", invoiceNumber: "INV-8", supplier: "Sample Supplies" } }; };
  next = () => ({ moreToScan: false, proposals: [prop(10664, 7, {}, { poLabelled: undefined }), prop(10665, 8, {}, { poLabelled: undefined })] });
  r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 3, hour: 1, date: "2027-01-13" }, sweep, download, parse, graphOk: true });
  ok("an older remembered invoice is read once more: PO number beside a label → filled in", row(10664).cost_ex_vat === 100 && parsed === 2, { parsed, r });
  ok("…one whose number is not beside a label stays for the office", row(10665).cost_ex_vat === null);
  const st = JSON.parse(pdb.prepare("SELECT value FROM config WHERE key='sweep_state:accounts@mostlane.com'").get().value);
  const kept = st.outstanding.find(o => o.attachmentId === "A8");
  ok("…and that answer is remembered, so it is not read again every night", !!kept && Array.isArray(kept.fields.poLabelled) && kept.fields.poLabelled.length === 0 && st.outstanding.length === 1, st.outstanding);
  parsed = 0;
  next = () => ({ moreToScan: false, proposals: [Object.assign(prop(10665, 8, {}, { poLabelled: [] }))] });
  pdb.prepare("UPDATE config SET value=json_set(value,'$.done',json('false'),'$.runs',0) WHERE key='invoice_sweep_nightly'").run();
  r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 3, hour: 1, date: "2027-01-13" }, sweep, download, parse, graphOk: true });
  ok("…proved: the next run does not open it again", parsed === 0 && row(10665).cost_ex_vat === null, { parsed, r });
  pdb.prepare("UPDATE config SET value=json_set(value,'$.done',json('false'),'$.runs',0) WHERE key='invoice_sweep_nightly'").run(); }

// someone prices a PO by hand while the sweep is running
addPo(10663, "Sample Supplies Ltd");
next = () => { const p = prop(10663, 6); pdb.prepare("UPDATE po_log SET cost_ex_vat=55 WHERE po_number=10663").run(); return { moreToScan: false, proposals: [p] }; };
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 3, hour: 1, date: "2027-01-13" }, sweep, download, graphOk: true });
ok("a PO priced by a person in the meantime is not overwritten", row(10663).cost_ex_vat === 55 && !row(10663).invoice_key && r.filled === 0, r);

// the morning message
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 3, hour: 8, date: "2027-01-13" } });
ok("8am: the office is told what was filled in and what is waiting", r.told === true && pushes.length === 1 && /3 PO costs filled in/.test(pushes[0].body) && /waiting to be matched/.test(pushes[0].body) && pushes[0].url === "/po-office.html", pushes);
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 3, hour: 8, date: "2027-01-13" } });
ok("…once", r.skipped === "told" && pushes.length === 1, r);
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 4, hour: 8, date: "2027-01-14" } });
ok("next morning, nothing new → no message", r.told === false && pushes.length === 1, r);
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 6, hour: 8, date: "2027-01-16" } });
ok("no message at the weekend", r.skipped === "hours", r);

// mailbox trouble and the off switch
next = () => ({ proposals: [], error: "mailbox said no" });
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 4, hour: 1, date: "2027-01-14" }, sweep, download, graphOk: true });
ok("a mailbox error is recorded, nothing is changed", /mailbox said no/.test(r.error || "") && /mailbox said no/.test(JSON.parse(pdb.prepare("SELECT value FROM config WHERE key='invoice_sweep_nightly'").get().value).error), r);
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 4, hour: 1, date: "2027-01-14" }, sweep, download, graphOk: false });
ok("mailbox not connected → it does nothing", r.skipped === "mailbox not connected", r);
pdb.prepare("INSERT INTO config (key,value) VALUES ('invoice_sweep_auto','0')").run();
const before = calls.length;
r = await po.sweepInvoicesNightly(env, 1, { now: { dow: 5, hour: 1, date: "2027-01-15" }, sweep, download, graphOk: true });
ok("switched off → it does nothing", r.off === true && calls.length === before, r);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
