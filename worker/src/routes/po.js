// routes/po.js — Purchase Orders, IN-PORTAL (migrated off the standalone
// mostlane-po worker). The PO DATA still lives in its own D1 (`mostlane-po`,
// bound as env.PO_DB) — nothing was migrated; only the code moved here so the
// system runs on the portal origin (unified PWA), auto-deploys, and is gated by
// portal login + the `PurchaseOrders` permission with full activity-log cover.
//
// Identity: the "issued by" / engineer is the LOGGED-IN portal user, stamped
// server-side from the session — there are no more personal token URLs.
// The out-of-hours rule is preserved: field engineers can only raise a PO when
// the office is closed; office staff (PurchaseOrders/FullAccess) any time.
import { json, error, corsHeaders } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";
import { onceMigration } from "../lib/once.js";
import { signedFileUrl, verifyFileSig } from "../lib/filesign.js";
import { parseInvoice, normSupplierName } from "../lib/invoiceparse.js";
import { graphConfigured, graphMailboxCheck, listRecentWithAttachments, listPdfAttachments, downloadAttachment } from "../lib/graphmail.js";
import { sendToPermission } from "./push.js";

const DEFAULT_SWEEP_MAILBOX = "accounts@mostlane.com";

// po_log gains two self-migrating columns so an office user can attach the
// supplier invoice PDF to the PO (invoice_key = R2 key) and keep a little
// parsed metadata alongside it (invoice_meta JSON: no/date/net/vat/gross/by/at).
async function ensurePoInvoiceCols__raw(db) {
  for (const ddl of [
    `ALTER TABLE po_log ADD COLUMN invoice_key TEXT`,
    `ALTER TABLE po_log ADD COLUMN invoice_meta TEXT`,
    // The portal PROJECT a PO belongs to (its id, not a typed name) — set when the
    // PO is raised against a live project, so it lands on that project in Job costs
    // however the site is spelt.
    `ALTER TABLE po_log ADD COLUMN project_id TEXT`,
  ]) { try { await db.prepare(ddl).run(); } catch { /* column already exists */ } }
  // Log of "materials invoice with NO PO from a normal supplier" — someone bought
  // without raising a PO. Each entry keeps a COPY of the invoice (R2 invoice_key)
  // and the engineer it's pinned on, so the office can see who isn't raising POs.
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS invoice_flags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT,
      supplier TEXT, invoice_no TEXT, invoice_date TEXT,
      net REAL, vat REAL, gross REAL,
      engineer_slug TEXT, engineer_name TEXT,
      job_id TEXT, job_ref TEXT, po_number INTEGER,
      note TEXT, status TEXT DEFAULT 'open',
      invoice_key TEXT, filename TEXT,
      source TEXT, created_by TEXT, created_at TEXT, resolved_at TEXT
    )`).run();
  } catch { /* table already exists */ }
  // VAT capture ledger: one row per invoice PDF the system has read, with the
  // figures it saw (read_*) and the office-verified figures (net/vat/gross),
  // a copy of the PDF (r2_key), a reverse-charge flag and a verify status —
  // so accounts can check every invoice for the VAT return. Resumable: the
  // dedupe_key (message:attachment, or a content hash for drops) is UNIQUE.
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS vat_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT,
      source TEXT, mailbox TEXT, message_id TEXT, attachment_id TEXT,
      dedupe_key TEXT UNIQUE,
      filename TEXT, r2_key TEXT,
      supplier TEXT, invoice_no TEXT, invoice_date TEXT, doc_type TEXT,
      read_net REAL, read_vat REAL, read_gross REAL,
      net REAL, vat REAL, gross REAL, vat_rate REAL,
      category TEXT, reverse_charge INTEGER DEFAULT 0,
      status TEXT DEFAULT 'unverified',
      po_number INTEGER, vat_period TEXT, notes TEXT,
      verified_by TEXT, verified_at TEXT, created_at TEXT
    )`).run();
  } catch { /* table already exists */ }
  // Incremental-sweep ledger: one row per mailbox attachment the office has
  // ALREADY dealt with (attached to a PO, or flagged) — keyed by mailbox +
  // message + attachment, UNIQUE. A merged sweep drops anything in here, so a
  // handled invoice never re-appears even before its PO shows priced.
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS invoice_seen (
      tenant_id TEXT, mailbox TEXT, message_id TEXT, attachment_id TEXT,
      status TEXT, po_number INTEGER, at TEXT,
      PRIMARY KEY (mailbox, message_id, attachment_id)
    )`).run();
  } catch { /* table already exists */ }
}
const ensurePoInvoiceCols = onceMigration(ensurePoInvoiceCols__raw);

// The mailbox reference that identifies one attachment across sweeps.
function seenKey(mailbox, messageId, attachmentId) {
  return String(mailbox || "") + "|" + String(messageId || "") + "|" + String(attachmentId || "");
}
// Mark a swept attachment as HANDLED (attached / flagged) so the next merged
// sweep drops it. Best-effort — never blocks the action it follows.
async function recordSeen(db, tenantId, mailbox, messageId, attachmentId, status, poNumber) {
  if (!mailbox || !messageId || !attachmentId) return;
  try {
    await ensurePoInvoiceCols(db);
    await db.prepare(`INSERT INTO invoice_seen (tenant_id, mailbox, message_id, attachment_id, status, po_number, at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(mailbox, message_id, attachment_id) DO UPDATE SET status = excluded.status, po_number = excluded.po_number, at = excluded.at`)
      .bind(String(tenantId || ""), String(mailbox), String(messageId), String(attachmentId),
        String(status || "handled"), poNumber != null ? Number(poNumber) : null, (/* @__PURE__ */ new Date()).toISOString()).run();
  } catch (e) { console.error("PO recordSeen failed:", e && e.message); }
}
// The set of handled attachment keys for a mailbox.
async function getSeenSet(db, mailbox) {
  const set = new Set();
  try {
    const rows = (await db.prepare(`SELECT message_id, attachment_id FROM invoice_seen WHERE mailbox = ?`).bind(String(mailbox)).all()).results || [];
    for (const r of rows) set.add(seenKey(mailbox, r.message_id, r.attachment_id));
  } catch { /* table may not exist yet */ }
  return set;
}
// Per-mailbox incremental memory, kept in the config key/value store as JSON:
// { lastReceived: ISO of the newest email read, outstanding: [slim proposal…] }.
function sweepStateKey(mailbox) { return "sweep_state:" + String(mailbox || "").toLowerCase(); }
async function getSweepState(db, mailbox) {
  try {
    const row = await db.prepare(`SELECT value FROM config WHERE key = ?`).bind(sweepStateKey(mailbox)).first();
    if (row && row.value) {
      const s = JSON.parse(row.value);
      return {
        lastReceived: s.lastReceived || null,
        outstanding: Array.isArray(s.outstanding) ? s.outstanding : [],
        oldestScanned: s.oldestScanned || null,
        backfillDone: !!s.backfillDone,
      };
    }
  } catch { /* no state yet */ }
  return { lastReceived: null, outstanding: [], oldestScanned: null, backfillDone: false };
}
async function saveSweepState(db, mailbox, state) {
  try {
    const value = JSON.stringify({
      lastReceived: state.lastReceived || null,
      outstanding: (state.outstanding || []).slice(0, 300),
      oldestScanned: state.oldestScanned || null,
      backfillDone: !!state.backfillDone,
    });
    await db.prepare(`INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?`)
      .bind(sweepStateKey(mailbox), value, value).run();
  } catch (e) { console.error("PO saveSweepState failed:", e && e.message); }
}

const numOrNull = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

// Lenient supplier/subcontractor name match (already-clean names, either-way
// includes) — used to classify a swept invoice. Returns the matched list name.
function normMatchOne(name, list) {
  const n = normSupplierName(name || "");
  if (!n) return null;
  for (const cand of (list || [])) {
    const c = normSupplierName(cand);
    if (!c) continue;
    if (c === n || c.includes(n) || n.includes(c)) return cand;
  }
  return null;
}
// Sort a swept invoice into one of the office's working buckets:
//  confident    — it already matched a real PO (attach + cost, as before)
//  subcontractor— the supplier is a known SUBCONTRACTOR (Montrose, Metro Rod, L&B…):
//                 raise a new PO, or tie it to an SLA job, so the cost lands on the job
//  flag         — a NORMAL supplier but NO PO number: someone bought materials
//                 without raising a PO → link an engineer + keep a log
//  other        — supplier not recognised (office decides)
function classifyProposal(f, po, supNames, subNames) {
  if (po) return { category: "confident", subName: null, supName: null };
  const subName = normMatchOne(f && f.supplier, subNames);
  if (subName) return { category: "subcontractor", subName, supName: null };
  const supName = normMatchOne(f && f.supplier, supNames);
  if (supName && !(f && f.poNumber)) return { category: "flag", subName: null, supName };
  return { category: "other", subName: null, supName: supName || null };
}

// staffType lives in the user's profile JSON; default "field" (matches auth.js).
function staffTypeOf(u) {
  try { const p = JSON.parse(u.profile || "{}"); return p && p.staffType === "office" ? "office" : "field"; }
  catch { return "field"; }
}
function userName(sess) {
  const u = (sess && sess.user) || {};
  return (u.name || ((u.first_name || u.FirstName || "") + " " + (u.last_name || u.LastName || "")).trim() || u.username || "").trim();
}
function userSlug(sess) {
  const u = (sess && sess.user) || {};
  return slugify(u.username || userName(sess) || "user");
}

// Vehicles come from the PORTAL database (env.DB) directly now — no cross-worker
// PORTAL_DB hop. Returns pickable "sites" (AdBlue/parts POs tagged to a van).
let vehicleCache = { at: 0, list: [] };
async function getVehicles(env) {
  const db = env.DB;
  if (!db) return [];
  try {
    const info = await db.prepare(`PRAGMA table_info(vehicles)`).all();
    const cols = new Set((info.results || []).map(r => r.name));
    if (!cols.size) return [];
    const regCol = ["reg", "registration", "vrm", "reg_number"].find(c => cols.has(c));
    if (!regCol) return [];
    const pick = c => cols.has(c) ? c : `NULL AS ${c}`;
    const where = [];
    if (cols.has("active")) where.push(`(active IS NULL OR active = 1)`);
    if (cols.has("tenant_id")) where.push(`tenant_id = 1`);
    const sql = `SELECT ${regCol} AS reg, ${pick("make")}, ${pick("model")}, ${pick("pool")} FROM vehicles`
      + (where.length ? ` WHERE ${where.join(" AND ")}` : "") + ` ORDER BY ${regCol}`;
    const rows = await db.prepare(sql).all();
    return (rows.results || []).filter(r => r.reg && String(r.reg).trim()).map(r => {
      const reg = String(r.reg).trim().toUpperCase();
      const desc = [r.make, r.model].filter(Boolean).join(" ").trim();
      return { reg, make: r.make || null, model: r.model || null, desc, pool: !!Number(r.pool || 0), label: desc ? `${reg} — ${desc}` : reg };
    });
  } catch (e) { console.error("PO vehicle lookup failed:", e.message); return []; }
}

// Names of LIVE projects (the only sites an engineer may raise a PO against
// from the standalone form). Reads the portal projects table (env.DB). Archived
// / complete projects are excluded so a finished job can't take new spend.
async function liveProjectNames(env) {
  const db = env.DB;
  if (!db) return [];
  try {
    const rows = await db.prepare(
      `SELECT name FROM projects WHERE tenant_id IN ('1.0','1',1) AND (status='live' OR status IS NULL) ORDER BY name`
    ).all();
    return (rows.results || []).map(r => String(r.name || "").trim()).filter(Boolean);
  } catch (e) { console.error("PO live-project lookup failed:", e.message); return []; }
}
async function isLiveProjectSite(env, name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return false;
  return (await liveProjectNames(env)).some(p => p.toLowerCase() === n);
}

// The engineer raise-PO form's option set: every LIVE project (as a pickable
// "site") + all vehicles, with the caller's own assigned van flagged `mine` so
// the front-end can surface it first. Reactive-maintenance jobs are deliberately
// NOT here — those POs are raised from the job card so they tie to a job.
async function getRaiseOptions(env, username, opts = {}) {
  // An engineer is offered ONLY the live projects they are on the team of (they
  // have had a job there, are parked there in Tomorrow, or the office ticked them
  // on the project page). The office is offered every live project.
  let projects = [];
  try {
    const tm = await import("./tomorrow.js");
    if (opts.office) projects = (await tm.loadProjects(env, opts.tenantId || 1)).filter(p => p.live).map(p => ({ id: p.id, number: p.number, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
    else projects = (await tm.teamProjectsFor(env, opts.tenantId || 1, username)).map(p => ({ id: p.id, number: p.number, name: p.name }));
  } catch (e) { console.error("PO raise-options projects:", e && e.message); projects = opts.office ? (await liveProjectNames(env)).map(name => ({ name })) : []; }
  let mineReg = "";
  try {
    const u = await env.DB.prepare(
      `SELECT vehicle_assigned FROM users WHERE tenant_id IN ('1.0','1',1) AND lower(username)=lower(?)`
    ).bind(String(username || "")).first();
    mineReg = String(u && u.vehicle_assigned || "").trim().toUpperCase().replace(/\s+/g, "");
  } catch (e) { /* no assigned van */ }
  // Engineers pick ONLY their assigned van + shared/pool vehicles (e.g. tippers).
  const vehicles = (await getVehicles(env))
    .map(v => ({ ...v, mine: !!mineReg && v.reg.replace(/\s+/g, "") === mineReg }))
    .filter(v => v.mine || v.pool);
  return { projects, vehicles };
}

// ── Router: everything under /po/* ─────────────────────────────────────────
export async function handle(request, env, ctx, url, sess) {
  const db = env.PO_DB;
  if (!db) return error("PO database not bound (PO_DB)", 500, env, request);
  const path = url.pathname.replace(/^\/po/, "") || "/";
  const method = request.method.toUpperCase();
  await ensurePoInvoiceCols(db);

  // ── Public: stream an attached invoice PDF via a signed link (no session — an
  // <a>/viewer link can't send a Bearer). Access is gated by the HMAC signature.
  if (path === "/invoice-file" && method === "GET") return serveInvoiceFile(request, env, url);

  // Everything else needs a logged-in session (index.js already enforces this for
  // non-public /po/* paths; the guard is belt-and-braces).
  if (!sess || !sess.user) return error("Not authenticated", 401, env, request);
  // Permissions come from the user_permissions table; office = can manage POs,
  // field engineers = may raise (out of hours) but never see the office surface.
  // A Disabled (blocked) user is cut off from PO server-side, even if a token
  // somehow survived — requireSession loads the user fresh, so status is current.
  if (sess.user && String(sess.user.status || "").toLowerCase() === "disabled") return error("Account disabled", 403, env, request);
  const perms = await permissionsFor(env, sess.tenantId, sess.user.username);
  const field = staffTypeOf(sess.user) === "field";
  // Field engineers are ALWAYS the restricted (raise-only) role, even if they
  // hold the PurchaseOrders permission — that perm just means "can use POs".
  // Only FullAccess, or PurchaseOrders on a NON-field (office) account, is office.
  const office = perms.FullAccess === "Yes" || (perms.PurchaseOrders === "Yes" && !field);
  if (!office && !field) return error("Not allowed", 403, env, request);
  const q = url.searchParams;
  const jr = (d, status) => json(d, status ? { status } : {}, env, request);
  const bodyOf = async () => { try { return await request.json(); } catch { return {}; } };

  try {
    // ── Reference data (any PO user may read) ──
    if (path === "/api/status" && method === "GET") return jr(await getSystemStatus(db));
    if (path === "/api/config" && method === "GET") return jr(await getConfig(db));
    if (path === "/api/suppliers" && method === "GET") return jr(await getSuppliers(db));
    if (path === "/api/subcontractors" && method === "GET") return jr(await getSubcontractors(db));
    if (path === "/api/trades" && method === "GET") return jr(await getTrades(db));
    if (path === "/api/sites" && method === "GET") return jr(await getSites(db, env));
    if (path === "/api/engineers" && method === "GET") return jr(await getPortalEngineers(env, sess.tenantId));
    if (path === "/api/office-users" && method === "GET") return jr(await getOfficeUsers(db));
    if (path === "/api/vehicles" && method === "GET") return jr(await getVehicles(env));
    if (path === "/api/raise-options" && method === "GET") return jr(await getRaiseOptions(env, sess.user.username, { office, tenantId: sess.tenantId }));
    if (path === "/api/closures" && method === "GET") return jr(await getClosures(db));
    if (path === "/api/jobs/search" && method === "GET") return jr(await searchJobs(db, q));

    // ── Raise a PO ──
    if (path === "/api/pos" && method === "POST") {
      const b = await bodyOf();
      // Server decides the source from the caller's role — never trust the client.
      if (office) {
        b.source = "office";
        b.office_user_slug = userSlug(sess); b.office_user_name = userName(sess);
      } else {
        b.source = "engineer";
        b.engineer_slug = userSlug(sess); b.engineer_name = userName(sess);
        b.cost_category = "materials"; // engineers never raise subcontractor POs
      }
      b.__user = sess.user.username; b.__tid = sess.tenantId;     // who is raising it — for the project-team check
      const res = await issuePO(db, b, env);
      return jr(res, res.error ? 400 : 200);
    }

    // A field engineer can see THEIR OWN recent POs (never the whole log).
    if (path === "/api/my-pos" && method === "GET") {
      const p = new URLSearchParams(q);
      p.set("engineer", userSlug(sess));
      p.set("hide_subcontractor", "1");
      return jr(await getPOs(db, p));
    }

    // ── Everything past here is office/admin only ──
    if (!office) return error("Not allowed", 403, env, request);

    if (path === "/api/pos" && method === "GET") return jr(await getPOs(db, q));
    if (path.startsWith("/api/pos/") && method === "PATCH") {
      const b = await bodyOf();
      b.edited_by_slug = userSlug(sess); b.edited_by_name = userName(sess);
      return jr(await updatePO(db, path.split("/").pop(), b));
    }
    if (path.startsWith("/api/pos/") && method === "DELETE") return jr(await deletePoRecord(db, path.split("/").pop()));

    if (path === "/api/dashboard" && method === "GET") return jr(await getDashboard(db));
    if (path === "/api/stats" && method === "GET") return jr(await getStats(db, q));
    if (path === "/api/summary" && method === "GET") return jr(await getSummary(db, q));
    if (path === "/api/jobcost" && method === "GET") return jr(await getJobCost(db, q));
    if (path === "/api/accounts" && method === "GET") return jr(await getAccounts(db));

    // ── Supplier-invoice reading + attach-to-PO (confirm-first; office only) ──
    // Read an uploaded invoice PDF and PROPOSE a PO match + cost. Writes nothing.
    if (path === "/api/invoice/parse" && method === "POST") {
      const form = await request.formData().catch(() => null);
      const file = form && form.get("file");
      if (!file || typeof file.arrayBuffer !== "function") return jr({ error: "No file uploaded" }, 400);
      const buf = new Uint8Array(await file.arrayBuffer());
      if (buf.length > 15 * 1024 * 1024) return jr({ error: "That PDF is too big (max 15 MB)" }, 400);
      const known = (await getSuppliers(db)).map(s => s.name);
      const subNames = (await getSubcontractors(db)).map(s => s.name);
      const res = await parseInvoice(env, buf, file.name || "invoice.pdf", known);
      const f = res.fields || {};
      let po = null, candidates = [];
      if (f.poNumber) po = await poBrief(db, f.poNumber);
      if (!po) candidates = matchInvoiceCandidates(db, f, await uncostedPoRows(db));
      const cls = classifyProposal(f, po, known, subNames);
      return jr({ ok: true, tier: res.tier, aiUsed: res.aiUsed, textLen: res.textLen, fields: f, po, candidates,
        docType: res.docType || null, notInvoice: !!res.notInvoice,
        category: cls.category, subName: cls.subName, supName: cls.supName,
        filename: file.name || "invoice.pdf" });
    }
    // Confirm: attach the PDF to the PO + write the cost. The client re-sends the
    // file so nothing is stored until the office taps Apply (no orphan uploads).
    if (path === "/api/invoice/apply" && method === "POST") {
      const form = await request.formData().catch(() => null);
      if (!form) return jr({ error: "Bad request" }, 400);
      const poNumber = Number(form.get("po_number"));
      const cost = Number(form.get("cost_ex_vat"));
      if (!poNumber) return jr({ error: "Pick a PO to attach this invoice to" }, 400);
      if (!Number.isFinite(cost) || cost < 0) return jr({ error: "Enter the net (ex-VAT) cost" }, 400);
      const target = await db.prepare(`SELECT po_number, invoice_key FROM po_log WHERE po_number = ? AND deleted = 0`).bind(poNumber).first();
      if (!target) return jr({ error: "That PO was not found" }, 400);
      const file = form.get("file");
      let bytes = null, filename = null, contentType = null;
      if (file && typeof file.arrayBuffer === "function") {
        const ab = await file.arrayBuffer();
        if (ab.byteLength > 15 * 1024 * 1024) return jr({ error: "That PDF is too big (max 15 MB)" }, 400);
        bytes = ab; filename = file.name; contentType = file.type;
      }
      const invoiceUrl = await writeInvoiceToPo(env, db, sess, url.origin, {
        poNumber, cost, existingKey: target.invoice_key || null,
        vatRate: numOrNull(form.get("vat_rate")), invoiceNo: form.get("invoice_no"), invoiceDate: form.get("invoice_date"),
        vat: numOrNull(form.get("vat")), gross: numOrNull(form.get("gross")),
        bytes, filename, contentType,
      });
      return jr({ ok: true, po_number: poNumber, invoiceUrl });
    }
    // ── Mailbox sweep: read accounts@ for invoice PDFs and PROPOSE matches ──
    if (path === "/api/invoice/sweep-config" && method === "GET") {
      const cfg = await getConfigMap(db);
      return jr({ ok: true, configured: graphConfigured(env),
        mailbox: cfg.invoice_sweep_mailbox || DEFAULT_SWEEP_MAILBOX, days: Number(cfg.invoice_sweep_days) || 180 });
    }
    if (path === "/api/invoice/sweep" && method === "POST") {
      if (!graphConfigured(env)) return jr({ error: "The mailbox connection isn’t set up yet (GRAPH_* secrets missing on the worker)." }, 400);
      const b = await bodyOf();
      const mailbox = String(b.mailbox || "").trim() || (await getConfigMap(db)).invoice_sweep_mailbox || DEFAULT_SWEEP_MAILBOX;
      const days = Math.max(1, Math.min(365, Number(b.days) || 180));
      // Advanced search (optional): an explicit date range and/or a clue.
      const from = String(b.from || "").trim();
      const to = String(b.to || "").trim();
      const clue = String(b.clue || "").trim();
      // mode: "incremental" (default — only new emails, merged with the saved
      // outstanding list) or "full" (ignore the memory, re-scan the look-back).
      const mode = String(b.mode || "").trim() === "full" ? "full" : "incremental";
      // Remember the mailbox/days for next time (the look-back default, not the
      // one-off advanced range).
      await updateConfig(db, { invoice_sweep_mailbox: mailbox, invoice_sweep_days: String(days) });
      const chk = await graphMailboxCheck(env, mailbox);
      if (!chk.ok) return jr({ error: "Couldn’t open " + mailbox + ": " + chk.error }, 400);
      const out = await runInvoiceSweep(env, db, { mailbox, days, from, to, clue, mode });
      return jr({ ok: true, mailbox, days, from, to, clue, mode, ...out });
    }
    // Stream one mailbox attachment inline so the office can eyeball it before
    // attaching (fetched fresh from Graph; nothing stored).
    if (path === "/api/invoice/sweep-view" && method === "GET") {
      if (!graphConfigured(env)) return jr({ error: "Mailbox connection not set up" }, 400);
      const mailbox = String(q.get("mailbox") || "").trim() || DEFAULT_SWEEP_MAILBOX;
      const mid = q.get("message_id"), aid = q.get("attachment_id");
      if (!mid || !aid) return jr({ error: "Missing the mailbox message reference" }, 400);
      let bytes;
      try { bytes = await downloadAttachment(env, mailbox, mid, aid); }
      catch (e) { return jr({ error: String(e && e.message || e) }, 400); }
      // CORS headers so the cross-origin fetch-to-blob in the page can read it
      // (this raw PDF response bypasses the json() helper that adds them).
      return new Response(bytes, { headers: { "Content-Type": "application/pdf", "Content-Disposition": "inline", "Cache-Control": "private, max-age=30", ...corsHeaders(env, request) } });
    }
    // What the nightly sweep filled in by itself (newest first) — so the office can see and check it.
    if (path === "/api/invoice/auto-log" && method === "GET") {
      if (!office) return jr({ error: "Not allowed" }, 403);
      const n = await nightState(db);
      const cfgA = await getConfigMap(db);
      return jr({ ok: true, on: String(cfgA.invoice_sweep_auto || "") !== "0", lastRun: n.lastRun || null, error: n.error || "", filled: (n.filled || []).slice().reverse() });
    }
    if (path === "/api/invoice/auto-switch" && method === "POST") {
      if (perms.FullAccess !== "Yes") return jr({ error: "Only a director can switch this" }, 403);
      const b = await bodyOf();
      await updateConfig(db, { invoice_sweep_auto: b.on === false ? "0" : "1" });
      return jr({ ok: true, on: b.on !== false });
    }
    if (path === "/api/invoice/sweep-apply" && method === "POST") {
      if (!graphConfigured(env)) return jr({ error: "Mailbox connection not set up" }, 400);
      const b = await bodyOf();
      const poNumber = Number(b.po_number);
      const cost = Number(b.cost_ex_vat);
      if (!poNumber) return jr({ error: "Pick a PO" }, 400);
      if (!Number.isFinite(cost) || cost < 0) return jr({ error: "Enter the net (ex-VAT) cost" }, 400);
      const mailbox = String(b.mailbox || "").trim() || DEFAULT_SWEEP_MAILBOX;
      if (!b.message_id || !b.attachment_id) return jr({ error: "Missing the mailbox message reference" }, 400);
      const target = await db.prepare(`SELECT po_number, invoice_key FROM po_log WHERE po_number = ? AND deleted = 0`).bind(poNumber).first();
      if (!target) return jr({ error: "That PO was not found" }, 400);
      let bytes;
      try { bytes = await downloadAttachment(env, mailbox, b.message_id, b.attachment_id); }
      catch (e) { return jr({ error: "Couldn’t fetch that invoice from the mailbox: " + String(e && e.message || e) }, 400); }
      const invoiceUrl = await writeInvoiceToPo(env, db, sess, url.origin, {
        poNumber, cost, existingKey: target.invoice_key || null,
        vatRate: numOrNull(b.vat_rate), invoiceNo: b.invoice_no, invoiceDate: b.invoice_date,
        vat: numOrNull(b.vat), gross: numOrNull(b.gross),
        bytes, filename: b.filename || "invoice.pdf", contentType: "application/pdf",
        graph: { mailbox, messageId: b.message_id, attachmentId: b.attachment_id },
      });
      // Remember this attachment is dealt with, so the next merged sweep drops it
      // (even before its PO reads back as priced).
      await recordSeen(db, sess.tenantId, mailbox, b.message_id, b.attachment_id, "attached", poNumber);
      return jr({ ok: true, po_number: poNumber, invoiceUrl });
    }
    // ── Dismiss a swept attachment that ISN'T an invoice (statement / remittance /
    // delivery note / advert…) so the seen ledger drops it from every future sweep
    // and it's never re-suggested. Same mechanism as an attach, just no PO. ──
    if (path === "/api/invoice/sweep-dismiss" && method === "POST") {
      const b = await bodyOf();
      const mailbox = String(b.mailbox || "").trim() || DEFAULT_SWEEP_MAILBOX;
      if (!b.message_id || !b.attachment_id) return jr({ error: "Missing the mailbox message reference" }, 400);
      await recordSeen(db, sess.tenantId, mailbox, b.message_id, b.attachment_id, "ignored", null);
      return jr({ ok: true });
    }
    // Signed URL for a PO's already-attached invoice (built on demand — signing
    // needs the server secret, so getPOs returns only the raw key).
    if (path === "/api/invoice/url" && method === "GET") {
      const n = Number(q.get("po"));
      const r = await db.prepare(`SELECT invoice_key FROM po_log WHERE po_number = ? AND deleted = 0`).bind(n).first();
      if (!r || !r.invoice_key) return jr({ error: "No invoice attached" }, 404);
      return jr({ ok: true, url: await signedFileUrl(env, url.origin, "/po/invoice-file", r.invoice_key) });
    }

    // ── Find an SLA job to tie an invoice's PO to (the "find a job" flow) ──
    // Searches the LIVE portal jobs (env.DB sla_jobs) by ref / incident / site /
    // description, so the office can raise a PO stamped with the job for costing.
    if (path === "/api/jobs/sla-search" && method === "GET") {
      return jr(await searchSlaJobs(env, sess.tenantId, q.get("q") || ""));
    }

    // ── Flagged-invoice log: a materials invoice with NO PO from a normal
    // supplier, pinned on an engineer, kept with a copy — "who isn't raising POs" ──
    if (path === "/api/invoice/flag" && method === "POST") {
      return jr(await addInvoiceFlag(env, db, sess, request));
    }
    if (path === "/api/invoice/flags" && method === "GET") {
      return jr(await listInvoiceFlags(env, db, sess, url.origin, q));
    }
    if (path === "/api/invoice/flag-update" && method === "POST") {
      return jr(await updateInvoiceFlag(db, sess, await bodyOf()));
    }
    if (path === "/api/invoice/flag-delete" && method === "POST") {
      const b = await bodyOf();
      await db.prepare(`DELETE FROM invoice_flags WHERE id = ?`).bind(Number(b.id)).run();
      return jr({ ok: true });
    }

    // ── VAT capture ledger: read every invoice PDF, verify the figures ──
    if (path === "/api/vat/run" && method === "POST") {
      if (!graphConfigured(env)) return jr({ error: "The mailbox connection isn’t set up yet (GRAPH_* secrets)." }, 400);
      const b = await bodyOf();
      const mailbox = String(b.mailbox || "").trim() || (await getConfigMap(db)).invoice_sweep_mailbox || DEFAULT_SWEEP_MAILBOX;
      const days = Math.max(1, Math.min(400, Number(b.days) || 90));
      const chk = await graphMailboxCheck(env, mailbox);
      if (!chk.ok) return jr({ error: "Couldn’t open " + mailbox + ": " + chk.error }, 400);
      return jr(await runVatCapture(env, db, sess, url.origin, { mailbox, days }));
    }
    if (path === "/api/vat/list" && method === "GET") {
      return jr(await listVatInvoices(env, db, sess, url.origin, q));
    }
    if (path === "/api/vat/save" && method === "POST") {
      return jr(await saveVatInvoice(db, sess, await bodyOf()));
    }
    if (path === "/api/vat/delete" && method === "POST") {
      const b = await bodyOf();
      await db.prepare(`DELETE FROM vat_invoices WHERE id = ?`).bind(Number(b.id)).run();
      return jr({ ok: true });
    }
    if (path === "/api/vat/upload" && method === "POST") {
      return jr(await uploadVatInvoice(env, db, sess, url.origin, request));
    }

    // ── Admin: reference-data management ──
    if (path === "/api/config" && method === "POST") return jr(await updateConfig(db, await bodyOf()));
    if (path === "/api/suppliers" && method === "POST") return jr(await addSupplier(db, await bodyOf()));
    if (path.startsWith("/api/suppliers/") && method === "PATCH") return jr(await updateSupplier(db, path.split("/").pop(), await bodyOf()));
    if (path.startsWith("/api/suppliers/") && method === "DELETE") return jr(await deleteSupplier(db, path.split("/").pop()));
    if (path === "/api/subcontractors" && method === "POST") return jr(await addSubcontractor(db, await bodyOf()));
    if (path.startsWith("/api/subcontractors/") && method === "DELETE") return jr(await deleteSubcontractor(db, path.split("/").pop()));
    if (path === "/api/trades" && method === "POST") return jr(await addTrade(db, await bodyOf()));
    if (path.startsWith("/api/trades/") && method === "DELETE") return jr(await deleteTrade(db, path.split("/").pop()));
    if (path === "/api/sites/usage" && method === "GET") return jr(await siteUsage(db));
    if (path === "/api/sites/merge" && method === "POST") return jr(await mergeSites(db, await bodyOf()));
    if (path === "/api/sites" && method === "POST") return jr(await addSite(db, await bodyOf()));
    if (path.startsWith("/api/sites/") && method === "DELETE") return jr(await deleteSite(db, path.split("/").pop()));
    if (path === "/api/closures" && method === "POST") return jr(await addClosure(db, await bodyOf()));
    if (path.startsWith("/api/closures/") && method === "DELETE") return jr(await deleteClosure(db, decodeURIComponent(path.split("/").pop())));

    return error("Not found: " + path, 404, env, request);
  } catch (e) {
    console.error("PO route error:", e && e.message);
    return error("PO error: " + (e && e.message || "unknown"), 500, env, request);
  }
}

// The "assign to engineer" dropdown is sourced LIVE from portal staff (field
// users), so it stays current with no dependency on the old worker's sync or the
// PO engineers table. slug = slugify(username) — matches what an engineer's own
// raise stamps (userSlug), so assignments line up.
async function getPortalEngineers(env, tenantId) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT username, first_name, last_name, profile FROM users WHERE tenant_id=? AND (status IS NULL OR status='' OR LOWER(status)='active') ORDER BY first_name, last_name"
    ).bind(tenantId).all();
    return (results || []).filter(u => {
      try { const p = JSON.parse(u.profile || "{}"); return (p.staffType || "field") === "field"; } catch { return true; }
    }).map(u => ({ slug: slugify(u.username), name: ((u.first_name || "") + " " + (u.last_name || "")).trim() || u.username, active: 1 }));
  } catch (e) { console.error("PO getPortalEngineers failed:", e && e.message); return []; }
}

// ── Ported data-layer functions (from the standalone worker; db = env.PO_DB) ──
async function getConfigMap(db) {
  const rows = await db.prepare(`SELECT key, value FROM config`).all();
  const map = {};
  for (const r of rows.results) map[r.key] = r.value;
  return map;
}

async function getConfig(db) {
  return await getConfigMap(db);
}

async function updateConfig(db, body) {
  for (const [k, v] of Object.entries(body)) {
    await db.prepare(`INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?`).bind(k, String(v), String(v)).run();
  }
  return { success: true };
}

async function getSystemStatus(db) {
  const config = await getConfigMap(db);
  const now = /* @__PURE__ */ new Date();
  const ukTime = new Date(now.toLocaleString("en-US", { timeZone: "Europe/London" }));
  const dayMap = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  const today = dayMap[ukTime.getDay()];
  const todayDate = ukTime.toISOString().split("T")[0];
  const currentTime = ukTime.toTimeString().slice(0, 5);
  const closure = await db.prepare(`SELECT * FROM closures WHERE date = ?`).bind(todayDate).first();
  if (config.system_status === "disabled") return { mode: "disabled", message: "System is currently offline. Call office on " + config.office_phone };
  if (config.force_open_ooh === "1") return { mode: "ooh", message: null, forced: true };
  const officeDays = config.office_days.split(",");
  if (!officeDays.includes(today) || closure) return { mode: "ooh", message: null, reason: closure ? closure.reason : "weekend" };
  if (currentTime >= config.office_hours_start && currentTime <= config.office_hours_end) return { mode: "office_hours", message: "Please call the office on " + config.office_phone };
  return { mode: "ooh", message: null };
}

async function getEngineers(db) {
  return (await db.prepare(`SELECT * FROM engineers ORDER BY name`).all()).results;
}

async function addEngineer(db, body) {
  const slug = slugify(body.name);
  await db.prepare(`INSERT INTO engineers (slug, name, active, token) VALUES (?, ?, 1, ?) ON CONFLICT(slug) DO UPDATE SET active = 1, name = ?`).bind(slug, body.name, randomToken(), body.name).run();
  return { success: true, slug };
}

async function deleteEngineer(db, slug) {
  await db.prepare(`UPDATE engineers SET active = 0 WHERE slug = ?`).bind(slug).run();
  return { success: true };
}

async function updateEngineer(db, slug, body) {
  if (body.suspended !== void 0) {
    const susp = body.suspended ? 1 : 0;
    const reason = susp ? (body.suspend_reason || "").trim() || null : null;
    await db.prepare(`UPDATE engineers SET suspended = ?, suspend_reason = ? WHERE slug = ?`).bind(susp, reason, slug).run();
  }
  return { success: true };
}

async function rotateToken(db, table, slug) {
  const token = randomToken();
  await db.prepare(`UPDATE ${table} SET token = ? WHERE slug = ?`).bind(token, slug).run();
  return { success: true, token };
}

async function getOfficeUsers(db) {
  return (await db.prepare(`SELECT * FROM office_users ORDER BY name`).all()).results;
}

async function addOfficeUser(db, body) {
  const slug = slugify(body.name);
  await db.prepare(`INSERT INTO office_users (slug, name, active, token) VALUES (?, ?, 1, ?) ON CONFLICT(slug) DO UPDATE SET active = 1, name = ?`).bind(slug, body.name, randomToken(), body.name).run();
  return { success: true, slug };
}

async function deleteOfficeUser(db, slug) {
  await db.prepare(`UPDATE office_users SET active = 0 WHERE slug = ?`).bind(slug).run();
  return { success: true };
}

async function getSuppliers(db) {
  return (await db.prepare(`SELECT * FROM suppliers WHERE active = 1 ORDER BY name`).all()).results;
}

async function addSupplier(db, body) {
  await db.prepare(`INSERT INTO suppliers (name) VALUES (?) ON CONFLICT(name) DO UPDATE SET active = 1`).bind(body.name).run();
  return { success: true };
}

async function deleteSupplier(db, id) {
  await db.prepare(`UPDATE suppliers SET active = 0 WHERE id = ?`).bind(id).run();
  return { success: true };
}

async function updateSupplier(db, id, body) {
  if (body.terms_days !== void 0) {
    const days = Number(body.terms_days) === 60 ? 60 : 30;
    await db.prepare(`UPDATE suppliers SET terms_days = ? WHERE id = ?`).bind(days, id).run();
  }
  return { success: true };
}

async function getSubcontractors(db) {
  return (await db.prepare(`SELECT * FROM subcontractors WHERE active = 1 ORDER BY name`).all()).results;
}

async function addSubcontractor(db, body) {
  await db.prepare(`INSERT INTO subcontractors (name) VALUES (?) ON CONFLICT(name) DO UPDATE SET active = 1`).bind(body.name).run();
  return { success: true };
}

async function deleteSubcontractor(db, id) {
  await db.prepare(`UPDATE subcontractors SET active = 0 WHERE id = ?`).bind(id).run();
  return { success: true };
}

async function getTrades(db) {
  return (await db.prepare(`SELECT * FROM trades WHERE active = 1 ORDER BY name`).all()).results;
}

async function addTrade(db, body) {
  await db.prepare(`INSERT INTO trades (name) VALUES (?) ON CONFLICT(name) DO UPDATE SET active = 1`).bind(body.name).run();
  return { success: true };
}

async function deleteTrade(db, id) {
  await db.prepare(`UPDATE trades SET active = 0 WHERE id = ?`).bind(id).run();
  return { success: true };
}

async function getSites(db, env) {
  // The PO system's own master sites list…
  const po = (await db.prepare(`SELECT * FROM sites WHERE active = 1 ORDER BY name`).all()).results || [];
  const out = po.slice();
  const seen = new Set(out.map(s => String(s.name || "").trim().toLowerCase()).filter(Boolean));
  // …PLUS every active PORTAL site (env.DB) that isn't already in it — so customer
  // sites bulk-loaded straight into the portal (Chapplins, and any future import
  // that skipped /add-site's PO push) are still pickable for a PO. Deduped by name;
  // fails soft so a PO-only deploy keeps working.
  try {
    if (env && env.DB) {
      const rows = (await env.DB.prepare(
        `SELECT site_name, client FROM sites WHERE (active IS NULL OR active = 1) AND site_name IS NOT NULL AND TRIM(site_name) <> '' ORDER BY site_name`
      ).all()).results || [];
      for (const r of rows) {
        const nm = String(r.site_name || "").trim();
        const key = nm.toLowerCase();
        if (!nm || seen.has(key)) continue;
        seen.add(key);
        out.push({ name: nm, client: r.client || "", portal: 1 });
      }
    }
  } catch { /* portal merge is best-effort */ }
  // …PLUS every live PROJECT by its own name (a project on an existing site has no
  // site row of its own) — picking it ties the PO to the project itself.
  try {
    if (env && env.DB) {
      for (const name of await liveProjectNames(env)) {
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name, client: "projects", portal: 1, project: 1 });
      }
    }
  } catch { /* best-effort */ }
  out.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  return out;
}

async function addSite(db, body) {
  await db.prepare(`INSERT INTO sites (name) VALUES (?) ON CONFLICT(name) DO UPDATE SET active = 1`).bind(body.name).run();
  return { success: true };
}

async function deleteSite(db, id) {
  await db.prepare(`UPDATE sites SET active = 0 WHERE id = ?`).bind(id).run();
  return { success: true };
}

// Every site NAME that actually appears on a PO, with how many POs use it and
// whether it's a known (active) site — so the merge tool can surface the
// free-text / duplicate names that need collapsing, not just the tidy list.
async function siteUsage(db) {
  const known = new Set((await db.prepare(`SELECT LOWER(name) AS n FROM sites WHERE active = 1`).all()).results.map(r => r.n));
  const rows = (await db.prepare(
    `SELECT site AS name, COUNT(*) AS pos FROM po_log
       WHERE site IS NOT NULL AND TRIM(site) <> '' GROUP BY site ORDER BY LOWER(site)`
  ).all()).results;
  // Also include known sites that carry NO POs yet (so a duplicate can be merged
  // INTO a clean site that just hasn't been used).
  const seen = new Set(rows.map(r => String(r.name).toLowerCase()));
  const empties = (await db.prepare(`SELECT name FROM sites WHERE active = 1 ORDER BY name`).all()).results
    .filter(r => !seen.has(String(r.name).toLowerCase()))
    .map(r => ({ name: r.name, pos: 0 }));
  return rows.concat(empties)
    .map(r => ({ name: r.name, pos: r.pos, known: known.has(String(r.name).toLowerCase()) }))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

// Collapse several duplicate site names onto one canonical name: rewrite every
// PO's `site` to the target (so job costing rolls up onto ONE site) and retire
// the merged-away source sites from the pickable list. The target becomes a
// known active site so it's always pickable afterwards.
async function mergeSites(db, body) {
  const into = (body && body.into || "").trim();
  const from = Array.isArray(body && body.from) ? body.from.map(s => String(s || "").trim()).filter(Boolean) : [];
  if (!into) return { error: "Pick the site to merge into" };
  const sources = from.filter(s => s.toLowerCase() !== into.toLowerCase());
  if (!sources.length) return { error: "Pick at least one different site to merge in" };
  // Make sure the target exists as a known active site.
  await db.prepare(`INSERT INTO sites (name) VALUES (?) ON CONFLICT(name) DO UPDATE SET active = 1`).bind(into).run();
  const ph = sources.map(() => "?").join(",");
  // Repoint every PO on a source name to the target.
  const upd = await db.prepare(`UPDATE po_log SET site = ? WHERE site IN (${ph})`).bind(into, ...sources).run();
  const moved = (upd && upd.meta && upd.meta.changes) || 0;
  // Retire the merged-away sites so they can't be picked again.
  await db.prepare(`UPDATE sites SET active = 0 WHERE name IN (${ph})`).bind(...sources).run();
  return { success: true, into, merged: sources.length, posMoved: moved };
}

async function searchJobs(db, params) {
  const q = (params.get("q") || "").trim();
  if (q.length < 2) return [];
  const rows = await db.prepare(
    `SELECT name FROM sites WHERE active = 1 AND name LIKE ? ORDER BY name LIMIT 10`
  ).bind("%" + q + "%").all();
  return rows.results.map((r) => ({ job_ref: r.name, site: r.name, client: null }));
}

async function getClosures(db) {
  return (await db.prepare(`SELECT * FROM closures ORDER BY date DESC`).all()).results;
}

async function addClosure(db, body) {
  await db.prepare(`INSERT INTO closures (date, reason) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET reason = ?`).bind(body.date, body.reason || "", body.reason || "").run();
  return { success: true };
}

async function deleteClosure(db, date) {
  await db.prepare(`DELETE FROM closures WHERE date = ?`).bind(date).run();
  return { success: true };
}


// ── Invoice attach/serve helpers ────────────────────────────────────────────
async function serveInvoiceFile(request, env, url) {
  const key = url.searchParams.get("key") || "";
  if (!key.startsWith("po-invoices/")) return error("Bad key", 400, env, request);
  const ok = await verifyFileSig(env, key, url.searchParams);
  if (!ok) return error("Link expired or invalid", 403, env, request);
  const obj = await env.JOB_FILES.get(key);
  if (!obj) return error("Invoice not found", 404, env, request);
  const h = new Headers();
  h.set("Content-Type", (obj.httpMetadata && obj.httpMetadata.contentType) || "application/pdf");
  h.set("Content-Disposition", "inline");
  h.set("Cache-Control", "private, max-age=60");
  h.set("Access-Control-Allow-Origin", "*");   // CORS so the in-app PDF viewer can fetch it
  return new Response(obj.body, { headers: h });
}

// Shared writer: put the invoice PDF in R2 (when supplied) and write the cost +
// attachment reference onto the PO. Used by the manual attach + the mailbox sweep.
async function writeInvoiceToPo(env, db, sess, origin, o) {
  let key = o.existingKey || null;
  if (o.bytes) {
    const safe = String(o.filename || "invoice.pdf").replace(/[^\w.\-]+/g, "_").slice(-80);
    key = `po-invoices/${sess.tenantId}/${o.poNumber}/${Date.now()}-${safe}`;
    await env.JOB_FILES.put(key, o.bytes, { httpMetadata: { contentType: o.contentType || "application/pdf" } });
  }
  const meta = JSON.stringify({
    no: (o.invoiceNo != null ? String(o.invoiceNo) : "") || null,
    date: (o.invoiceDate != null ? String(o.invoiceDate) : "") || null,
    net: o.cost, vat: o.vat != null ? o.vat : null, gross: o.gross != null ? o.gross : null,
    filename: o.filename || null, by: userName(sess), at: (/* @__PURE__ */ new Date()).toISOString(),
    graph: o.graph || null,
  });
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const fields = ["cost_ex_vat = ?", "invoice_key = ?", "invoice_meta = ?", "cost_entered_at = ?",
    "last_edited_by_slug = ?", "last_edited_by_name = ?", "last_edited_at = ?"];
  const binds = [o.cost, key, meta, now, userSlug(sess), userName(sess), now];
  if (o.vatRate != null) { fields.push("vat_rate = ?"); binds.push(o.vatRate); }
  binds.push(o.poNumber);
  await db.prepare(`UPDATE po_log SET ${fields.join(", ")} WHERE po_number = ?`).bind(...binds).run();
  return key ? await signedFileUrl(env, origin, "/po/invoice-file", key) : null;
}

// Search the LIVE portal jobs (main DB sla_jobs) so the office can tie an
// invoice's PO to the right incident/job. Bounded to the live board (not the
// 23k archive), by ref / incident / site code / description / any data field.
async function searchSlaJobs(env, tenantId, qStr) {
  const q = String(qStr || "").trim();
  if (q.length < 2) return [];
  const db = env.DB;
  if (!db) return [];
  const like = "%" + q.toLowerCase() + "%";
  let rows = [];
  try {
    rows = (await db.prepare(
      `SELECT id, helpdesk_ref, description, priority, status, site_code, scheduled_at, data
         FROM sla_jobs WHERE tenant_id = ? AND (
           lower(COALESCE(helpdesk_ref,'')) LIKE ? OR lower(COALESCE(description,'')) LIKE ?
           OR lower(COALESCE(site_code,'')) LIKE ? OR lower(COALESCE(data,'')) LIKE ?)
         ORDER BY COALESCE(scheduled_at, raised_at, created_at) DESC LIMIT 20`
    ).bind(tenantId, like, like, like, like).all()).results || [];
  } catch { rows = []; }
  const jobs = rows.map(r => {
    let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {}
    const engs = Array.isArray(d.assignedEngineers) ? d.assignedEngineers
      : (d.assignedTo ? [d.assignedTo] : []);
    return {
      type: "job",
      job_id: r.id, ref: r.helpdesk_ref || d.helpdeskRef || "",
      site: d.siteName || r.site_code || "", site_code: r.site_code || d.siteCode || "",
      status: r.status || d.status || "", priority: r.priority || d.priority || "",
      scheduledAt: r.scheduled_at || d.scheduledAt || null,
      engineers: engs, description: String(r.description || d.description || "").slice(0, 220),
    };
  });
  // Live PROJECTS too — a subcontractor's works often belong to a project, and
  // costing rolls a project up by its site NAME, so the PO's site must be the
  // project name for the cost to associate to it.
  let projects = [];
  try {
    projects = (await db.prepare(
      `SELECT number, name, site_client, site_number, status FROM projects
         WHERE tenant_id IN ('1.0','1',1) AND (status = 'live' OR status IS NULL)
           AND (lower(COALESCE(name,'')) LIKE ? OR lower(COALESCE(number,'')) LIKE ?)
         ORDER BY name LIMIT 12`
    ).bind(like, like).all()).results || [];
  } catch { projects = []; }
  const projRows = projects.map(p => ({
    type: "project",
    project_id: p.number || "", ref: p.number || "", number: p.number || "",
    name: p.name || "", site: p.name || "", site_number: p.site_number || p.number || "",
    status: p.status || "live", description: "",
  }));
  return projRows.concat(jobs);
}

// ── Flagged-invoice log (no PO from a normal supplier) ───────────────────────
// Accepts a multipart upload (drop-a-file path) OR a JSON body carrying the
// mailbox reference (sweep path — we re-fetch the PDF to keep a copy).
async function addInvoiceFlag(env, db, sess, request) {
  const ct = request.headers.get("content-type") || "";
  let b = {}, bytes = null, filename = null, contentType = null;
  if (ct.includes("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    if (form) {
      for (const k of ["supplier", "invoice_no", "invoice_date", "net", "vat", "gross",
        "engineer_slug", "engineer_name", "job_id", "job_ref", "po_number", "note",
        "source", "filename", "mailbox", "message_id", "attachment_id"]) {
        const v = form.get(k); if (v != null) b[k] = v;
      }
      const file = form.get("file");
      if (file && typeof file.arrayBuffer === "function") {
        const ab = await file.arrayBuffer();
        if (ab.byteLength <= 15 * 1024 * 1024) { bytes = ab; filename = file.name; contentType = file.type; }
      }
    }
  } else {
    try { b = await request.json(); } catch {}
  }
  // Sweep source — pull a copy of the invoice from the mailbox to keep with the log.
  if (!bytes && b.message_id && b.attachment_id) {
    try {
      bytes = await downloadAttachment(env, String(b.mailbox || DEFAULT_SWEEP_MAILBOX), b.message_id, b.attachment_id);
      filename = b.filename || "invoice.pdf"; contentType = "application/pdf";
    } catch { /* keep the log entry even if the copy fetch failed */ }
  }
  let key = null;
  if (bytes) {
    const safe = String(filename || "invoice.pdf").replace(/[^\w.\-]+/g, "_").slice(-80);
    key = `po-invoices/flags/${sess.tenantId}/${Date.now()}-${safe}`;
    try { await env.JOB_FILES.put(key, bytes, { httpMetadata: { contentType: contentType || "application/pdf" } }); }
    catch { key = null; }
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const res = await db.prepare(`INSERT INTO invoice_flags
    (tenant_id, supplier, invoice_no, invoice_date, net, vat, gross, engineer_slug, engineer_name,
     job_id, job_ref, po_number, note, status, invoice_key, filename, source, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    String(sess.tenantId),
    b.supplier || null, b.invoice_no || null, b.invoice_date || null,
    numOrNull(b.net), numOrNull(b.vat), numOrNull(b.gross),
    b.engineer_slug || null, b.engineer_name || null,
    (b.job_id || "") || null, (b.job_ref || "") || null, numOrNull(b.po_number),
    (b.note || "") || null, "open", key, filename || null,
    b.source || "sweep", userName(sess), now
  ).run();
  // If this came from a mailbox sweep, mark the attachment handled so the next
  // merged sweep drops it.
  if (b.message_id && b.attachment_id) {
    await recordSeen(db, sess.tenantId, String(b.mailbox || DEFAULT_SWEEP_MAILBOX), b.message_id, b.attachment_id, "flagged", numOrNull(b.po_number));
  }
  return { ok: true, id: (res && res.meta && res.meta.last_row_id) || null, invoice_key: key };
}

async function listInvoiceFlags(env, db, sess, origin, params) {
  let sql = `SELECT * FROM invoice_flags WHERE tenant_id = ?`;
  const binds = [String(sess.tenantId)];
  const eng = params.get("engineer"); if (eng) { sql += ` AND engineer_slug = ?`; binds.push(eng); }
  const status = params.get("status"); if (status) { sql += ` AND COALESCE(status,'open') = ?`; binds.push(status); }
  sql += ` ORDER BY created_at DESC LIMIT 500`;
  let rows = [];
  try { rows = (await db.prepare(sql).bind(...binds).all()).results || []; } catch { rows = []; }
  for (const r of rows) {
    r.invoiceUrl = r.invoice_key ? await signedFileUrl(env, origin, "/po/invoice-file", r.invoice_key) : null;
  }
  return rows;
}

async function updateInvoiceFlag(db, sess, b) {
  const id = Number(b && b.id); if (!id) return { error: "No id" };
  const allowed = ["engineer_slug", "engineer_name", "job_id", "job_ref", "po_number", "note", "status"];
  const fields = [], binds = [];
  for (const k of allowed) if (b[k] !== undefined) { fields.push(`${k} = ?`); binds.push(b[k] === "" ? null : b[k]); }
  if (b.status === "resolved") { fields.push(`resolved_at = ?`); binds.push((/* @__PURE__ */ new Date()).toISOString()); }
  else if (b.status === "open") { fields.push(`resolved_at = ?`); binds.push(null); }
  if (!fields.length) return { ok: true };
  binds.push(id);
  await db.prepare(`UPDATE invoice_flags SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  return { ok: true };
}

// ── VAT capture ledger ───────────────────────────────────────────────────────
// The UK VAT quarter a date falls in ("2026-Q3"), for filtering the return.
function vatQuarter(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})/);
  if (!m) return "";
  return m[1] + "-Q" + (Math.floor((Number(m[2]) - 1) / 3) + 1);
}
// Read every invoice PDF in the mailbox and persist a ledger row per one, with
// the figures the reader saw + a copy of the PDF. Resumable + bounded: it skips
// anything already captured (unique dedupe_key), so re-running chews through more.
async function runVatCapture(env, db, sess, origin, { mailbox, days }) {
  const MAX_NEW = 40, AI_BUDGET = 25;
  const known = (await getSuppliers(db)).map(s => s.name);
  const subNames = (await getSubcontractors(db)).map(s => s.name);
  let msgs = [];
  try { msgs = await listRecentWithAttachments(env, mailbox, { days, top: 80 }); }
  catch (e) { return { error: String(e && e.message || e) }; }
  let added = 0, scanned = 0, aiUsed = 0, skippedExisting = 0, capped = false;
  for (const m of msgs) {
    if (added >= MAX_NEW) { capped = true; break; }
    let atts = [];
    try { atts = await listPdfAttachments(env, mailbox, m.id); } catch { continue; }
    for (const a of atts) {
      if (added >= MAX_NEW) { capped = true; break; }
      const key = m.id + ":" + a.id;
      let exists = null;
      try { exists = await db.prepare(`SELECT 1 FROM vat_invoices WHERE dedupe_key = ?`).bind(key).first(); } catch {}
      if (exists) { skippedExisting++; continue; }
      let bytes;
      try { bytes = await downloadAttachment(env, mailbox, m.id, a.id); scanned++; } catch { continue; }
      let res;
      try { res = await parseInvoice(env, bytes, a.name || "invoice.pdf", known, { allowVision: aiUsed < AI_BUDGET }); }
      catch { continue; }
      if (res.aiUsed) aiUsed++;
      const f = res.fields || {};
      const safe = String(a.name || "invoice.pdf").replace(/[^\w.\-]+/g, "_").slice(-80);
      const r2key = `po-invoices/vat/${sess.tenantId}/${Date.now()}-${safe}`;
      try { await env.JOB_FILES.put(r2key, bytes, { httpMetadata: { contentType: "application/pdf" } }); } catch {}
      const sub = normMatchOne(f.supplier, subNames);
      const rate = (f.net && f.vat != null && f.net > 0) ? Math.round((f.vat / f.net) * 100) : null;
      try {
        await db.prepare(`INSERT OR IGNORE INTO vat_invoices
          (tenant_id, source, mailbox, message_id, attachment_id, dedupe_key, filename, r2_key,
           supplier, invoice_no, invoice_date, doc_type, read_net, read_vat, read_gross,
           net, vat, gross, vat_rate, category, reverse_charge, status, vat_period, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
          String(sess.tenantId), "mailbox", mailbox, m.id, a.id, key, a.name || "invoice.pdf", r2key,
          f.supplier || null, f.invoiceNumber || null, f.invoiceDate || null, res.docType || null,
          numOrNull(f.net), numOrNull(f.vat), numOrNull(f.gross),
          numOrNull(f.net), numOrNull(f.vat), numOrNull(f.gross), rate,
          sub ? "subcontractor" : "materials", sub ? 1 : 0,
          res.notInvoice ? "excluded" : "unverified", vatQuarter(f.invoiceDate),
          (/* @__PURE__ */ new Date()).toISOString()
        ).run();
        added++;
      } catch { /* dedupe race — ignore */ }
    }
  }
  return { ok: true, added, scanned, aiUsed, skippedExisting, capped, mailbox, days };
}
async function listVatInvoices(env, db, sess, origin, params) {
  let sql = `SELECT * FROM vat_invoices WHERE tenant_id = ?`;
  const binds = [String(sess.tenantId)];
  const period = params.get("period"); if (period) { sql += ` AND vat_period = ?`; binds.push(period); }
  const status = params.get("status"); if (status) { sql += ` AND COALESCE(status,'unverified') = ?`; binds.push(status); }
  const qstr = (params.get("q") || "").trim();
  if (qstr) { const l = "%" + qstr.toLowerCase() + "%"; sql += ` AND (lower(COALESCE(supplier,'')) LIKE ? OR lower(COALESCE(invoice_no,'')) LIKE ?)`; binds.push(l, l); }
  sql += ` ORDER BY COALESCE(invoice_date,'') DESC, id DESC LIMIT 2000`;
  let rows = [];
  try { rows = (await db.prepare(sql).bind(...binds).all()).results || []; } catch { rows = []; }
  for (const r of rows) r.url = r.r2_key ? await signedFileUrl(env, origin, "/po/invoice-file", r.r2_key) : null;
  let periods = [];
  try { periods = (await db.prepare(`SELECT vat_period p, COUNT(*) n FROM vat_invoices WHERE tenant_id=? AND vat_period IS NOT NULL AND vat_period<>'' GROUP BY vat_period ORDER BY vat_period DESC`).bind(String(sess.tenantId)).all()).results || []; } catch {}
  const totals = { count: rows.length, net: 0, vat: 0, gross: 0, unverified: 0, verified: 0, excluded: 0, flagged: 0, reverseCharge: 0 };
  for (const r of rows) {
    const st = r.status || "unverified";
    totals[st === "verified" ? "verified" : st === "excluded" ? "excluded" : "unverified"]++;
    if (r.reverse_charge) totals.reverseCharge++;
    if (st !== "excluded") { totals.net += Number(r.net) || 0; totals.vat += Number(r.vat) || 0; totals.gross += Number(r.gross) || 0; }
    if (st !== "excluded" && (r.net == null || r.gross == null || Number(r.net) === 0)) totals.flagged++;
  }
  totals.net = Math.round(totals.net * 100) / 100; totals.vat = Math.round(totals.vat * 100) / 100; totals.gross = Math.round(totals.gross * 100) / 100;
  return { rows, periods, totals };
}
async function saveVatInvoice(db, sess, b) {
  const id = Number(b && b.id); if (!id) return { error: "No id" };
  const fields = [], binds = [];
  const set = (col, val) => { fields.push(col + " = ?"); binds.push(val); };
  if (b.supplier !== undefined) set("supplier", b.supplier || null);
  if (b.invoice_no !== undefined) set("invoice_no", b.invoice_no || null);
  if (b.invoice_date !== undefined) { set("invoice_date", b.invoice_date || null); set("vat_period", vatQuarter(b.invoice_date)); }
  if (b.net !== undefined) set("net", numOrNull(b.net));
  if (b.vat !== undefined) set("vat", numOrNull(b.vat));
  if (b.gross !== undefined) set("gross", numOrNull(b.gross));
  if (b.vat_rate !== undefined) set("vat_rate", numOrNull(b.vat_rate));
  if (b.category !== undefined) set("category", b.category || null);
  if (b.reverse_charge !== undefined) set("reverse_charge", b.reverse_charge ? 1 : 0);
  if (b.po_number !== undefined) set("po_number", numOrNull(b.po_number));
  if (b.notes !== undefined) set("notes", b.notes || null);
  if (b.status !== undefined) {
    set("status", b.status);
    if (b.status === "verified") { set("verified_by", userName(sess)); set("verified_at", (/* @__PURE__ */ new Date()).toISOString()); }
  }
  if (!fields.length) return { ok: true };
  binds.push(id);
  await db.prepare(`UPDATE vat_invoices SET ${fields.join(", ")} WHERE id = ?`).bind(...binds).run();
  return { ok: true };
}
async function uploadVatInvoice(env, db, sess, origin, request) {
  const form = await request.formData().catch(() => null);
  const file = form && form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") return { error: "No file uploaded" };
  const ab = await file.arrayBuffer();
  if (ab.byteLength > 15 * 1024 * 1024) return { error: "That PDF is too big (max 15 MB)" };
  const bytes = new Uint8Array(ab);
  let hash = "";
  try { const h = await crypto.subtle.digest("SHA-256", ab); hash = [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, "0")).join(""); }
  catch { hash = String(Date.now()); }
  const key = "drop:" + hash;
  const exists = await db.prepare(`SELECT id FROM vat_invoices WHERE dedupe_key = ?`).bind(key).first();
  if (exists) return { ok: true, duplicate: true, id: exists.id };
  const known = (await getSuppliers(db)).map(s => s.name);
  const subNames = (await getSubcontractors(db)).map(s => s.name);
  const res = await parseInvoice(env, bytes, file.name || "invoice.pdf", known);
  const f = res.fields || {};
  const safe = String(file.name || "invoice.pdf").replace(/[^\w.\-]+/g, "_").slice(-80);
  const r2key = `po-invoices/vat/${sess.tenantId}/${Date.now()}-${safe}`;
  try { await env.JOB_FILES.put(r2key, bytes, { httpMetadata: { contentType: file.type || "application/pdf" } }); } catch {}
  const sub = normMatchOne(f.supplier, subNames);
  const rate = (f.net && f.vat != null && f.net > 0) ? Math.round((f.vat / f.net) * 100) : null;
  const r = await db.prepare(`INSERT OR IGNORE INTO vat_invoices
    (tenant_id, source, dedupe_key, filename, r2_key, supplier, invoice_no, invoice_date, doc_type,
     read_net, read_vat, read_gross, net, vat, gross, vat_rate, category, reverse_charge, status, vat_period, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    String(sess.tenantId), "drop", key, file.name || "invoice.pdf", r2key,
    f.supplier || null, f.invoiceNumber || null, f.invoiceDate || null, res.docType || null,
    numOrNull(f.net), numOrNull(f.vat), numOrNull(f.gross),
    numOrNull(f.net), numOrNull(f.vat), numOrNull(f.gross), rate,
    sub ? "subcontractor" : "materials", sub ? 1 : 0,
    res.notInvoice ? "excluded" : "unverified", vatQuarter(f.invoiceDate),
    (/* @__PURE__ */ new Date()).toISOString()
  ).run();
  return { ok: true, id: (r && r.meta && r.meta.last_row_id) || null, fields: f, docType: res.docType || null, notInvoice: !!res.notInvoice };
}

// Read the mailbox, parse each PDF, and build confirm-first proposals (matched PO
// or candidates). Bounded: at most MAX downloads, and an AI (vision) budget so a
// big run can't stall — past the budget the reader uses the free text tier only.
// Pure merge: remembered-outstanding + freshly-read, de-duped by the mailbox
// attachment key, with the fresh copy winning on a re-read. Exported for tests.
export function mergeSweepProposals(outstanding, fresh) {
  const byKey = new Map();
  for (const p of (outstanding || [])) byKey.set(seenKey(p.mailbox, p.messageId, p.attachmentId), p);
  for (const p of (fresh || [])) byKey.set(seenKey(p.mailbox, p.messageId, p.attachmentId), p);
  return Array.from(byKey.values());
}

// A proposal, minus the volatile po/candidates (those are re-derived on every
// sweep from the stored `fields`) — this slim shape is what we remember.
function slimProposal(p) {
  return {
    mailbox: p.mailbox, messageId: p.messageId, attachmentId: p.attachmentId,
    filename: p.filename, subject: p.subject, from: p.from,
    receivedDateTime: p.receivedDateTime, tier: p.tier, fields: p.fields || {},
  };
}

async function runInvoiceSweep(env, db, { mailbox, days, from, to, clue, mode }) {
  const MAX_DOWNLOADS = 40, AI_BUDGET = 12;
  const known = (await getSuppliers(db)).map(s => s.name);
  const subNames = (await getSubcontractors(db)).map(s => s.name);

  // Which kind of sweep is this?
  //  • an explicit date range OR a clue is a targeted one-off — reads fresh and
  //    NEVER touches the incremental memory (so it can't wind the pointer on).
  //  • mode "full" resets the memory and re-walks the whole look-back.
  //  • otherwise it's an incremental sweep: read what arrived since the last scan
  //    AND keep walking BACKWARDS through the window (the backfill) until the
  //    whole look-back is covered — so a big backlog isn't stranded behind the
  //    forward watermark. Repeated runs continue the walk (moreToScan=true).
  const isRange = !!(String(from || "").trim() || String(to || "").trim());
  const hasClue = !!String(clue || "").trim();
  const oneOff = isRange || hasClue;
  const incremental = mode !== "full" && !oneOff;
  const state = incremental ? await getSweepState(db, mailbox) : { lastReceived: null, outstanding: [], oldestScanned: null, backfillDone: false };

  const fresh = [];
  let downloads = 0, aiUsed = 0, skipped = 0;
  let newest = state.lastReceived;
  let oldestScanned = state.oldestScanned;
  let backfillDone = incremental ? state.backfillDone : false;

  // Download + parse one message list within the shared download budget. Pushes
  // any real invoices onto `fresh`. Returns the receivedDateTime of the OLDEST
  // message whose attachments were ALL processed (the resumable cursor), plus
  // whether the budget was hit mid-way.
  async function processMsgs(msgs) {
    let oldestFull = null, hitCap = false, minSeen = null;
    for (const m of msgs) {
      const r = m.receivedDateTime || null;
      if (r && (!newest || r > newest)) newest = r;
      if (r && (!minSeen || r < minSeen)) minSeen = r;
      if (downloads >= MAX_DOWNLOADS) { hitCap = true; break; }
      let atts = [];
      try { atts = await listPdfAttachments(env, mailbox, m.id); } catch { continue; }
      let complete = true;
      for (const a of atts) {
        if (downloads >= MAX_DOWNLOADS) { hitCap = true; complete = false; break; }
        let bytes;
        try { bytes = await downloadAttachment(env, mailbox, m.id, a.id); downloads++; } catch { continue; }
        let res;
        try { res = await parseInvoice(env, bytes, a.name || "invoice.pdf", known, { allowVision: aiUsed < AI_BUDGET }); }
        catch { continue; }
        if (res.aiUsed) aiUsed++;
        // A remittance advice / statement (a payment record, not a bill) is not a
        // purchase invoice — drop it, however it was read (text OR vision docType).
        if (res.notInvoice || res.remittance) { skipped++; continue; }
        fresh.push({
          mailbox, messageId: m.id, attachmentId: a.id, filename: a.name || "invoice.pdf",
          subject: m.subject || "", from: (m.from && m.from.emailAddress && m.from.emailAddress.address) || "",
          receivedDateTime: r, tier: res.tier, fields: res.fields || {},
        });
      }
      if (complete && r && (!oldestFull || r < oldestFull)) oldestFull = r;
      if (hitCap) break;
    }
    return { oldestFull, hitCap, minSeen, count: msgs.length };
  }

  if (oneOff) {
    // Targeted read — never touches the incremental memory.
    let msgs = [];
    try { msgs = await listRecentWithAttachments(env, mailbox, { top: 40, days, from, to, clue }); }
    catch (e) { return { proposals: [], scanned: 0, error: String(e && e.message || e) }; }
    await processMsgs(msgs);
  } else {
    if (mode === "full") { newest = null; oldestScanned = null; backfillDone = false; }
    // FORWARD: emails newer than the last one we read (nothing to do on a fresh /
    // reset state — the backfill below starts from the top of the window instead).
    if (state.lastReceived) {
      let fwd = [];
      try { fwd = await listRecentWithAttachments(env, mailbox, { top: 40, days, since: state.lastReceived }); }
      catch (e) { return { proposals: [], scanned: 0, error: String(e && e.message || e) }; }
      await processMsgs(fwd);
    }
    // BACKFILL: keep walking older-than-what-we've-covered, within the window,
    // until an empty read proves we've reached the start. Uses whatever download
    // budget the forward read left.
    if (!backfillDone && downloads < MAX_DOWNLOADS) {
      const opts = { top: 40, days };
      if (oldestScanned) opts.before = oldestScanned;
      let old = [];
      try { old = await listRecentWithAttachments(env, mailbox, opts); }
      catch (e) { return { proposals: [], scanned: 0, error: String(e && e.message || e) }; }
      if (!old.length) {
        backfillDone = true;                       // nothing older in the window
      } else {
        const { oldestFull, hitCap, minSeen } = await processMsgs(old);
        // Advance the cursor to the oldest message we fully processed; if none
        // completed (all errored) but we got through the list, move past them so
        // we can't loop on the same batch.
        if (oldestFull) oldestScanned = oldestFull;
        else if (!hitCap && minSeen) oldestScanned = minSeen;
      }
    }
  }

  // Merge remembered-outstanding + fresh (incremental), or just the fresh set,
  // de-duped by the mailbox attachment key (fresh wins on a re-read).
  const merged = mergeSweepProposals(incremental ? state.outstanding : [], fresh);

  // Re-check EACH cheaply from its stored fields (no re-download): refresh the
  // PO / candidates, and drop anything the office has since handled — attached
  // to a PO (seen ledger, or the named PO is now priced+attached) or flagged.
  const seen = await getSeenSet(db, mailbox);
  const poCache = await uncostedPoRows(db);
  const proposals = [];
  let doneNow = 0;
  for (const p of merged) {
    if (seen.has(seenKey(p.mailbox, p.messageId, p.attachmentId))) { doneNow++; continue; }
    const f = p.fields || {};
    let po = null, candidates = [];
    if (f.poNumber) po = await poBrief(db, f.poNumber);
    let second = false;
    if (po && po.priced && po.has_invoice) {
      // Already attached — unless this is plainly a DIFFERENT invoice for the same
      // PO (another invoice number AND another amount: a second delivery, say).
      // That one is kept for the office to look at, never dropped unseen.
      const a = String(f.invoiceNumber || "").trim().toLowerCase(), b = String(po.inv_no || "").trim().toLowerCase();
      second = !!(a && b && a !== b && f.net != null && Math.abs(Number(f.net) - Number(po.cost_ex_vat)) > 0.02);
      if (!second) { doneNow++; continue; }
    }
    if (!po) candidates = matchInvoiceCandidates(db, f, poCache);
    const cls = classifyProposal(f, po, known, subNames);
    const actionable = (po && !po.priced) || (candidates && candidates.length) || (f.net != null || f.gross != null);
    if (!actionable) continue;
    proposals.push({ ...p, po, candidates, category: cls.category, subName: cls.subName, supName: cls.supName, second });
  }
  // Newest, so most-useful, first.
  proposals.sort((a, b) => String(b.receivedDateTime || "").localeCompare(String(a.receivedDateTime || "")));

  // Persist the incremental memory: the forward watermark (newest email read),
  // the backfill cursor (oldest we've covered) + whether the walk is finished,
  // and the still-outstanding list (slim).
  if (incremental || mode === "full") {
    await saveSweepState(db, mailbox, {
      lastReceived: newest, outstanding: proposals.map(slimProposal),
      oldestScanned, backfillDone,
    });
  }

  // More to scan = the budget was hit this run, OR the backfill walk hasn't
  // reached the start of the window yet. The office UI keeps going until false.
  const moreToScan = !oneOff && (downloads >= MAX_DOWNLOADS || !backfillDone);

  return {
    proposals, scanned: downloads, aiUsed, alreadyDone: skipped + doneNow,
    capped: downloads >= MAX_DOWNLOADS,
    incremental, oneOff, newProposals: fresh.length,
    carriedOver: incremental ? state.outstanding.length : 0,
    watermark: (incremental || mode === "full") ? newest : null,
    backfillDone, moreToScan, oldestScanned,
  };
}

// ── Nightly invoice sweep: fills a PO's cost by itself when it is certain (29 Dec 2026) ──
// Each night (01:00–05:00 London, a batch per five-minute tick, at most NIGHT_RUNS)
// the same mailbox sweep the office runs by hand is run for them, carrying on from
// where the last one stopped — the office's waiting list is kept, never reset. An invoice is
// filled in automatically ONLY when every one of these holds (certainInvoice):
//   • it was read from the PDF's own text (not from a picture of it);
//   • exactly ONE number sits beside an order / PO label on it, and that is a
//     real PO with no cost and no invoice yet;
//   • net + VAT = total, to the penny, and the net is under AUTO_MAX_NET;
//   • the supplier named on the invoice is the PO's supplier;
//   • the invoice is dated from the day before the PO to 120 days after it.
// Everything else stays on the office's list exactly as before (Sweep on the PO
// board). At 08:00 on a working day the office is told what was filled in and how
// many are waiting — only when there is something new to say.
// Off switch: PO config `invoice_sweep_auto` = "0". State: `invoice_sweep_nightly`.
const AUTO_MAX_NET = 5000, NIGHT_RUNS = 12, NIGHT_APPLY = 15, NIGHT_RECHECK = 15;
export function certainInvoice(p) {
  const f = (p && p.fields) || {}, po = p && p.po;
  const no = why => ({ ok: false, why });
  if (!p || p.tier !== "text") return no("not read from the invoice's own text");
  if (!po || po.priced || po.has_invoice) return no("no open PO");
  const lab = Array.isArray(f.poLabelled) ? f.poLabelled : [];
  if (lab.length !== 1 || Number(lab[0]) !== Number(po.po_number) || Number(f.poNumber) !== Number(po.po_number)) return no("PO number not certain");
  const net = Number(f.net), vat = f.vat == null ? 0 : Number(f.vat), gross = Number(f.gross);
  if (f.net == null || f.gross == null || !(net > 0) || !Number.isFinite(vat) || vat < 0 || !Number.isFinite(gross) || Math.abs(net + vat - gross) > 0.02) return no("totals don't add up");
  if (net > AUTO_MAX_NET) return no("over the automatic limit");
  if (!f.supplier || !normMatchOne(f.supplier, [po.supplier])) return no("supplier not confirmed");
  const d = String(f.invoiceDate || p.receivedDateTime || "").slice(0, 10), pd = String(po.issued_at || "").slice(0, 10);
  const gap = (Date.parse(d + "T12:00:00Z") - Date.parse(pd + "T12:00:00Z")) / 86400000;
  if (!Number.isFinite(gap) || gap < -1 || gap > 120) return no("dates don't fit");
  return { ok: true };
}
function londonParts(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(d).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  return { dow: { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday], hour: Number(p.hour === "24" ? 0 : p.hour), date: `${p.year}-${p.month}-${p.day}` };
}
async function nightState(db) {
  try { const r = await db.prepare(`SELECT value FROM config WHERE key = 'invoice_sweep_nightly'`).first(); return r && r.value ? (JSON.parse(r.value) || {}) : {}; } catch { return {}; }
}
async function saveNight(db, n) {
  n.filled = (n.filled || []).slice(-80);
  const v = JSON.stringify(n);
  await db.prepare(`INSERT INTO config (key, value) VALUES ('invoice_sweep_nightly', ?) ON CONFLICT(key) DO UPDATE SET value = ?`).bind(v, v).run();
}
export async function sweepInvoicesNightly(env, tid = 1, opts = {}) {
  const db = env.PO_DB;
  if (!db) return { skipped: "no PO database" };
  const now = opts.now || londonParts();
  const phase = opts.phase || (now.hour >= 1 && now.hour < 5 ? "sweep" : (now.hour >= 8 && now.hour < 10 && now.dow >= 1 && now.dow <= 5 ? "tell" : ""));
  if (!phase) return { skipped: "hours" };
  await ensurePoInvoiceCols(db);
  // One small read first: most ticks in the window have nothing left to do.
  const night = await nightState(db);
  if (phase === "tell" && night.told === now.date) return { skipped: "told" };
  if (phase === "sweep" && night.date === now.date && (night.done || Number(night.runs || 0) >= NIGHT_RUNS)) return { skipped: "done for tonight" };
  const cfg = await getConfigMap(db);
  if (String(cfg.invoice_sweep_auto || "") === "0") return { off: true };
  const mailbox = String(cfg.invoice_sweep_mailbox || "").trim() || DEFAULT_SWEEP_MAILBOX;

  if (phase === "tell") {
    if (night.told === now.date) return { skipped: "told" };
    const since = night.toldAt || "";
    const filledNew = (night.filled || []).filter(x => String(x.at || "") > since);
    const waiting = (await getSweepState(db, mailbox)).outstanding.length;
    const grew = waiting > Number(night.toldWaiting || 0);
    night.told = now.date; night.toldAt = new Date().toISOString(); night.toldWaiting = waiting;
    await saveNight(db, night);
    if (!filledNew.length && !grew) return { told: false };
    const bits = [];
    if (filledNew.length) bits.push(`${filledNew.length} PO cost${filledNew.length === 1 ? "" : "s"} filled in from invoices`);
    if (waiting) bits.push(`${waiting} invoice${waiting === 1 ? "" : "s"} waiting to be matched`);
    const payload = { title: "🧾 Supplier invoices", body: bits.join(" · ") + ". Open Purchase Orders → Sweep to see them.", url: "/po-office.html", tag: `po-invoices:${now.date}` };
    try { await (env.__poPush || ((p) => sendToPermission(env, tid, ["PurchaseOrders"], p, null, { officeOnly: true })))(payload); } catch {}
    return { told: true, filled: filledNew.length, waiting };
  }

  if (!(opts.graphOk != null ? opts.graphOk : graphConfigured(env))) return { skipped: "mailbox not connected" };
  if (night.date !== now.date) { night.date = now.date; night.runs = 0; night.done = false; night.error = ""; }
  if (night.done || Number(night.runs || 0) >= NIGHT_RUNS) return { skipped: "done for tonight" };
  if (night.running && Date.now() - Date.parse(night.running) < 4 * 60 * 1000) return { skipped: "already running" };
  night.running = new Date().toISOString();
  await saveNight(db, night);

  const mode = "incremental";                          // carries on from where the last sweep stopped; the office's list is kept
  const days = Math.max(1, Math.min(365, Number(cfg.invoice_sweep_days) || 180));
  let out;
  try { out = await (opts.sweep || runInvoiceSweep)(env, db, { mailbox, days, mode }); }
  catch (e) { out = { proposals: [], error: String(e && e.message || e) }; }
  if (out.error) { night.running = ""; night.error = String(out.error).slice(0, 200); night.runs = Number(night.runs || 0) + 1; await saveNight(db, night); return { error: night.error }; }

  const fetchPdf = opts.download || downloadAttachment;
  // An invoice the office's sweep found BEFORE this was built has no record of
  // which numbers sat beside a PO label. Read its text once more (a few a run, no
  // AI) so it is judged by the same rule; the answer is remembered either way.
  const rechecked = new Map();
  let known = null;
  for (const p of (out.proposals || [])) {
    if (rechecked.size >= NIGHT_RECHECK) break;
    const f = p.fields || {};
    if (p.tier !== "text" || !p.po || p.po.priced || p.po.has_invoice || Array.isArray(f.poLabelled)) continue;
    const key = seenKey(p.mailbox || mailbox, p.messageId, p.attachmentId);
    try {
      const bytes = await fetchPdf(env, p.mailbox || mailbox, p.messageId, p.attachmentId);
      if (!known) known = (await getSuppliers(db)).map(s => s.name);
      const res = await (opts.parse || parseInvoice)(env, bytes, p.filename || "invoice.pdf", known, { allowVision: false });
      const nf = res && res.tier === "text" && res.fields && Number(res.fields.poNumber) === Number(f.poNumber) ? res.fields : null;
      p.fields = nf ? { ...f, ...nf, poLabelled: Array.isArray(nf.poLabelled) ? nf.poLabelled : [] } : { ...f, poLabelled: [] };
      p._bytes = bytes;
    } catch { p.fields = { ...f, poLabelled: [] }; }
    rechecked.set(key, p.fields);
  }

  const sess = { tenantId: tid, user: { username: "invoice-sweep", name: "Invoice sweep (automatic)" } };
  const applied = [];
  for (const p of (out.proposals || [])) {
    if (applied.length >= NIGHT_APPLY) break;
    if (!certainInvoice(p).ok) continue;
    try {
      // Look again, right now: nobody has priced it or attached anything meanwhile.
      const cur = await db.prepare(`SELECT po_number, cost_ex_vat, invoice_key, supplier FROM po_log WHERE po_number = ? AND deleted = 0`).bind(Number(p.po.po_number)).first();
      if (!cur || cur.cost_ex_vat != null || cur.invoice_key) continue;
      const bytes = p._bytes || await fetchPdf(env, p.mailbox || mailbox, p.messageId, p.attachmentId);
      const f = p.fields, net = Math.round(Number(f.net) * 100) / 100;
      const pct = f.vat != null && net > 0 ? Math.round((Number(f.vat) / net) * 100) : null;
      await writeInvoiceToPo(env, db, sess, "", {
        poNumber: Number(cur.po_number), cost: net, existingKey: null,
        vatRate: pct === 0 || pct === 5 || pct === 20 ? pct : null, invoiceNo: f.invoiceNumber, invoiceDate: f.invoiceDate,
        vat: f.vat != null ? Number(f.vat) : null, gross: Number(f.gross),
        bytes, filename: p.filename || "invoice.pdf", contentType: "application/pdf",
        graph: { mailbox: p.mailbox || mailbox, messageId: p.messageId, attachmentId: p.attachmentId },
      });
      await recordSeen(db, tid, p.mailbox || mailbox, p.messageId, p.attachmentId, "attached", Number(cur.po_number));
      applied.push({ po: Number(cur.po_number), supplier: cur.supplier || "", net, no: f.invoiceNumber || "", at: new Date().toISOString(), key: seenKey(p.mailbox || mailbox, p.messageId, p.attachmentId) });
    } catch (e) { console.error("nightly invoice fill failed for PO", p && p.po && p.po.po_number, e && e.message); }
  }
  // Take what was filled in off the remembered waiting list, and remember what the
  // second look found so the same invoice is not read again tomorrow night.
  let waiting = (out.proposals || []).length;
  if (applied.length || rechecked.size) {
    const st = await getSweepState(db, mailbox);
    const gone = new Set(applied.map(a => a.key));
    st.outstanding = st.outstanding.filter(o => !gone.has(seenKey(o.mailbox, o.messageId, o.attachmentId)))
      .map(o => { const nf = rechecked.get(seenKey(o.mailbox, o.messageId, o.attachmentId)); return nf ? { ...o, fields: nf } : o; });
    await saveSweepState(db, mailbox, st);
    waiting = st.outstanding.length;
  }
  night.filled = (night.filled || []).concat(applied.map(({ key, ...rest }) => rest));
  night.runs = Number(night.runs || 0) + 1;
  night.done = !out.moreToScan && applied.length < NIGHT_APPLY && rechecked.size < NIGHT_RECHECK;
  night.running = ""; night.waiting = waiting; night.lastRun = new Date().toISOString();
  await saveNight(db, night);
  return { filled: applied.length, waiting, more: !night.done, mode };
}

// A compact PO record for the invoice-match proposal.
async function poBrief(db, poNumber) {
  const r = await db.prepare(
    `SELECT po_number, supplier, issued_at, cost_ex_vat, engineer_name, office_user_name, site, incident_no, description, invoice_key, invoice_meta
       FROM po_log WHERE po_number = ? AND deleted = 0`
  ).bind(poNumber).first();
  if (!r) return null;
  let im = {}; try { im = JSON.parse(r.invoice_meta || "{}") || {}; } catch {}
  return {
    inv_no: im.no || "", inv_net: im.net != null ? Number(im.net) : null,
    po_number: r.po_number, supplier: r.supplier || "", issued_at: r.issued_at,
    cost_ex_vat: r.cost_ex_vat, priced: r.cost_ex_vat != null,
    who: r.engineer_name || r.office_user_name || "", site: r.site || "", incident_no: r.incident_no || "",
    description: String(r.description || "").slice(0, 300), has_invoice: !!r.invoice_key,
  };
}

// No PO number on the invoice (or it wasn't found) — Jamie's rule: offer ONLY the
// not-yet-costed POs FROM THAT SUPPLIER, closest to the invoice's transaction date
// first (the day of purchase ≈ the PO raised day; the invoice arrives a few days
// later). Amount can't corroborate here — the PO is unpriced, the cost is exactly
// what we're filling in. When the supplier couldn't be read, fall back to any
// unpriced PO raised close to the transaction date.
// The unpriced POs a swept invoice could belong to (fetched once, reused).
async function uncostedPoRows(db) {
  try {
    return (await db.prepare(
      `SELECT po_number, supplier, issued_at, engineer_name, office_user_name, site, incident_no, description
         FROM po_log WHERE deleted = 0 AND cost_ex_vat IS NULL ORDER BY issued_at DESC LIMIT 500`
    ).all()).results || [];
  } catch { return []; }
}
// `poCache` (the uncosted-PO rows from uncostedPoRows) is required — a merged
// sweep re-checks many proposals against ONE fetched list rather than re-querying.
function matchInvoiceCandidates(db, f, poCache) {
  const date = f && f.invoiceDate;
  const supN = normSupplierName(f && f.supplier || "");
  const tp = date ? Date.parse(date + "T12:00:00Z") : null;
  const rows = Array.isArray(poCache) ? poCache : [];
  const scored = rows.map(r => {
    const sup = normSupplierName(r.supplier || "");
    const supMatch = !!(supN && sup && (sup === supN || sup.includes(supN) || supN.includes(sup)));
    const days = tp && r.issued_at ? Math.abs(Math.round((tp - Date.parse(r.issued_at)) / 86400000)) : 9999;
    return {
      po_number: r.po_number, supplier: r.supplier || "", issued_at: r.issued_at,
      who: r.engineer_name || r.office_user_name || "", site: r.site || "", incident_no: r.incident_no || "",
      description: String(r.description || "").slice(0, 200),
      supplierMatch: supMatch, daysApart: days,
    };
  });
  if (supN) {
    // Known supplier → ONLY that supplier's uncosted POs, nearest date first.
    return scored.filter(c => c.supplierMatch).sort((a, b) => a.daysApart - b.daysApart).slice(0, 12);
  }
  // Supplier unreadable → any uncosted PO raised near the transaction date.
  return scored.filter(c => c.daysApart <= 5).sort((a, b) => a.daysApart - b.daysApart).slice(0, 8);
}

async function getPOs(db, params) {
  let query = `SELECT * FROM po_log WHERE deleted = 0`;
  const binds = [];
  if (params.get("needs_review") === "1") query += ` AND needs_review = 1`;
  if (params.get("hide_subcontractor") === "1") query += ` AND COALESCE(cost_category, 'materials') != 'subcontractor'`;
  if (params.get("category")) {
    query += ` AND COALESCE(cost_category, 'materials') = ?`;
    binds.push(params.get("category"));
  }
  if (params.get("trade")) {
    query += ` AND trade = ?`;
    binds.push(params.get("trade"));
  }
  if (params.get("site")) {
    query += ` AND site = ?`;
    binds.push(params.get("site"));
  }
  if (params.get("engineer")) {
    query += ` AND engineer_slug = ?`;
    binds.push(params.get("engineer"));
  }
  if (params.get("office_user")) {
    query += ` AND office_user_slug = ?`;
    binds.push(params.get("office_user"));
  }
  if (params.get("supplier")) {
    query += ` AND supplier = ?`;
    binds.push(params.get("supplier"));
  }
  if (params.get("from")) {
    query += ` AND issued_at >= ?`;
    binds.push(params.get("from"));
  }
  if (params.get("to")) {
    query += ` AND issued_at <= ?`;
    binds.push(params.get("to") + "T23:59:59");
  }
  if (params.get("status")) {
    query += ` AND COALESCE(status, 'open') = ?`;
    binds.push(params.get("status"));
  }
  if (params.get("uncosted") === "1") query += ` AND (cost_ex_vat IS NULL)`;
  if (params.get("unmatched_site") === "1") {
    query += ` AND (site IS NOT NULL AND site NOT IN (SELECT name FROM sites WHERE active = 1))`;
  }
  if (params.get("search")) {
    const term = "%" + params.get("search").toLowerCase() + "%";
    query += ` AND (CAST(po_number AS TEXT) LIKE ? OR LOWER(engineer_name) LIKE ? OR LOWER(site) LIKE ? OR LOWER(incident_no) LIKE ? OR LOWER(supplier) LIKE ? OR LOWER(description) LIKE ? OR LOWER(flag_reason) LIKE ? OR LOWER(credit_note) LIKE ?)`;
    binds.push(term, term, term, term, term, term, term, term);
  }
  if (params.get("job_id")) {
    // Deep-link from a job card: show only the POs raised against that SLA job
    // (po_log.job_id is stamped from the job's "Raise PO" link).
    query += ` AND job_id = ?`;
    binds.push(params.get("job_id"));
  }
  query += ` ORDER BY po_number DESC LIMIT 1000`;
  return (await db.prepare(query).bind(...binds).all()).results;
}

async function getJobCost(db, params) {
  let where = `WHERE deleted = 0 AND site IS NOT NULL AND TRIM(site) != ''`;
  const binds = [];
  if (params.get("from")) {
    where += ` AND issued_at >= ?`;
    binds.push(params.get("from"));
  }
  if (params.get("to")) {
    where += ` AND issued_at <= ?`;
    binds.push(params.get("to") + "T23:59:59");
  }
  const [byJob, byTrade] = await db.batch([
    db.prepare(`SELECT site,
        COUNT(*) AS po_count,
        SUM(CASE WHEN cost_ex_vat IS NULL THEN 1 ELSE 0 END) AS uncosted,
        COALESCE(SUM(CASE WHEN COALESCE(cost_category, 'materials') = 'materials' THEN cost_ex_vat ELSE 0 END), 0) AS materials_ex,
        COALESCE(SUM(CASE WHEN cost_category = 'subcontractor' THEN cost_ex_vat ELSE 0 END), 0) AS subcontractor_ex,
        COALESCE(SUM(cost_ex_vat), 0) AS total_ex
      FROM po_log ${where} GROUP BY site`).bind(...binds),
    db.prepare(`SELECT site, COALESCE(trade, '(no trade)') AS trade,
        COUNT(*) AS count, COALESCE(SUM(cost_ex_vat), 0) AS ex
      FROM po_log ${where} AND cost_category = 'subcontractor'
      GROUP BY site, trade`).bind(...binds)
  ]);
  const tradesBySite = {};
  for (const t of byTrade.results) {
    (tradesBySite[t.site] = tradesBySite[t.site] || []).push({ trade: t.trade, count: t.count, ex: t.ex });
  }
  const jobs = byJob.results.map((j) => ({
    site: j.site,
    po_count: j.po_count,
    uncosted: j.uncosted,
    materials_ex: j.materials_ex,
    subcontractor_ex: j.subcontractor_ex,
    total_ex: j.total_ex,
    by_trade: (tradesBySite[j.site] || []).sort((a, b) => b.ex - a.ex || b.count - a.count)
  })).sort((a, b) => b.total_ex - a.total_ex || b.po_count - a.po_count);
  return {
    jobs,
    totals: {
      jobs: jobs.length,
      po_count: jobs.reduce((s, j) => s + j.po_count, 0),
      uncosted: jobs.reduce((s, j) => s + j.uncosted, 0),
      materials_ex: jobs.reduce((s, j) => s + j.materials_ex, 0),
      subcontractor_ex: jobs.reduce((s, j) => s + j.subcontractor_ex, 0),
      total_ex: jobs.reduce((s, j) => s + j.total_ex, 0)
    }
  };
}

const PO_START = 10011;   // first PO number the system allocates (from the standalone worker)
// Read-only look at the next PO number (nothing is allocated) — for previews.
export async function peekNextPoNumber(env) {
  if (!env || !env.PO_DB) return null;
  try { return await nextPoNumber(env.PO_DB); } catch { return null; }
}
async function nextPoNumber(db) {
  const row = await db.prepare(`
    SELECT COALESCE(MIN(n), ?) AS next FROM (
      SELECT ? AS n
      UNION ALL
      SELECT po_number + 1 FROM po_log
    ) WHERE n >= ? AND n NOT IN (SELECT po_number FROM po_log)
  `).bind(PO_START, PO_START, PO_START).first();
  return row.next;
}

// The live portal project a PO is for: by its id, else by the site typed exactly as
// the project's name. null = not a live project (or the portal DB isn't bound).
async function poProject(env, body) {
  if (!env || !env.DB) return null;
  try {
    const tm = await import("./tomorrow.js");
    if (body.project_id) return await tm.liveProject(env, body.__tid || 1, { id: String(body.project_id) });
    if (body.site && String(body.site).trim()) return await tm.liveProject(env, body.__tid || 1, { name: String(body.site).trim() });
  } catch { /* fall through */ }
  return null;
}
async function issuePO(db, body, env) {
  const status = await getSystemStatus(db);
  if (status.mode === "disabled") return { error: status.message };
  if (status.mode === "office_hours" && body.source !== "office") return { error: status.message };
  const isSubcontractor = body.cost_category === "subcontractor";
  if (isSubcontractor) {
    if (body.source !== "office") return { error: "Subcontractor POs can only be raised by the office" };
    if (!body.site || !body.site.trim()) return { error: "Site (job) is required for a subcontractor PO" };
    if (!body.supplier || !body.supplier.trim()) return { error: "Subcontractor is required" };
    if (!body.trade || !body.trade.trim()) return { error: "Trade is required for a subcontractor PO" };
    if (!body.description || !body.description.trim()) return { error: "Description is required" };
  }
  if (body.source === "engineer") {
    if (body.engineer_slug) {
      const eng = await db.prepare(`SELECT suspended FROM engineers WHERE slug = ?`).bind(body.engineer_slug).first();
      if (eng && eng.suspended) return { error: "Access to Mostlane PO system has been suspended. Please contact the office for more info." };
    }
    const hasSite = body.site && body.site.trim();
    const hasIncident = body.incident_no && body.incident_no.trim();
    if (!hasSite && !hasIncident) return { error: "Enter a site or an incident number" };
    if (!body.supplier || !body.supplier.trim()) return { error: "Supplier is required" };
    if (!body.description || !body.description.trim()) return { error: "Description is required" };
    const supplierCheck = await db.prepare(`SELECT 1 FROM suppliers WHERE name = ? AND active = 1`).bind(body.supplier).first();
    if (!supplierCheck) return { error: "Supplier must be picked from the list" };
    // Engineers raise ONLY against: a company vehicle (vehicle_reg, AdBlue/parts),
    // a reactive job via the job-card "Raise PO for this job" link (job_id ties
    // it), or a LIVE PROJECT site. A plainly-typed site (reactive or otherwise) is
    // rejected — reactive POs must come from the job card so they tie to a job and
    // job costing stays clean.
    const hasVehicle = body.vehicle_reg && String(body.vehicle_reg).trim();
    const hasJob = body.job_id && String(body.job_id).trim();
    if ((hasSite || body.project_id) && !hasVehicle && !hasJob) {
      const pr = await poProject(env, body);
      if (!pr) {
        return { error: body.project_id ? "That project isn't live any more. Ask the office." : "Engineers can only raise POs against a live project or your vehicle. For a reactive job, use “Raise PO for this job” inside the job card." };
      }
      // …and only a project they are ON: had a job there, parked there in Tomorrow,
      // or ticked on to its team by the office.
      let onTeam = false;
      try { const tm = await import("./tomorrow.js"); onTeam = (await tm.teamProjectsFor(env, body.__tid || 1, body.__user || body.engineer_name || "")).some(p => p.id === pr.id); } catch { onTeam = false; }
      if (!onTeam) return { error: `You're not on the team for ${pr.name}. Ask the office to add you to it, or raise the PO from a job.` };
    }
  }
  // A PO for a live project carries the PROJECT (not just a typed name): picked
  // from the list, or — for the office — a site typed exactly as the project's name.
  let projectId = null;
  if (!(body.vehicle_reg && String(body.vehicle_reg).trim())) {
    const pr = await poProject(env, body);
    if (body.project_id && !pr) return { error: "That project isn't live any more." };
    if (pr) { projectId = pr.id; body.site = pr.name; }
  }
  const issuedAt = (/* @__PURE__ */ new Date()).toISOString();
  let poNumber;
  for (let attempt = 0; attempt < 6; attempt++) {
    poNumber = await nextPoNumber(db);
    try {
      await db.prepare(`INSERT INTO po_log (po_number, engineer_slug, engineer_name, issued_at, source, site, incident_no, supplier, description, needs_review, office_user_slug, office_user_name, cost_category, trade, job_id, job_ref, vehicle_reg, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
        poNumber,
        body.engineer_slug || null,
        body.engineer_name || null,
        issuedAt,
        body.source || "office",
        body.site || null,
        body.incident_no || null,
        body.supplier || null,
        body.description || null,
        body.source === "office" ? 0 : 1,
        body.office_user_slug || null,
        body.office_user_name || null,
        isSubcontractor ? "subcontractor" : "materials",
        isSubcontractor ? body.trade || null : null,
        // Blank unless the PO was raised from a portal job link
        (body.job_id || "").trim() || null,
        (body.job_ref || "").trim() || null,
        // Uppercase so the portal's UPPER(REPLACE(reg,' ','')) match always lines up
        (body.vehicle_reg || "").trim().toUpperCase() || null,
        projectId
      ).run();
      return { success: true, po_number: poNumber, issued_at: issuedAt, project_id: projectId || undefined };
    } catch (e) {
      if (!/UNIQUE|constraint|PRIMARY/i.test(e.message)) throw e;
    }
  }
  return { error: "Could not allocate a PO number, please try again" };
}

// Raise a legitimate SUBCONTRACTOR purchase order against a job — used when the
// office subcontracts a job (Metro Rod, and other subcontractors later) from the
// SLA board/job card, so the subcontractor gets a REAL PO number from our PO
// system instead of the client's incident number. It's an office action that is
// always allowed (no office-hours / system-status gate — a leaner path than the
// engineer/office raise form), stamped with job_id so the cost rolls onto the job
// in job costing exactly like any "Raise PO for this job" PO. Returns
// {success, po_number, issued_at} or {error}. Fails soft when PO_DB is unbound.
export async function raiseSubcontractorPO(env, { supplier, trade, site, description, jobId, jobRef, userSlug, userName } = {}) {
  const db = env && env.PO_DB;
  if (!db) return { error: "PO system is not connected (PO_DB binding missing)" };
  if (!supplier || !String(supplier).trim()) return { error: "Subcontractor name is required" };
  try { await ensurePoInvoiceCols(db); } catch { /* columns already present on the live DB */ }
  const issuedAt = (/* @__PURE__ */ new Date()).toISOString();
  for (let attempt = 0; attempt < 6; attempt++) {
    let poNumber;
    try { poNumber = await nextPoNumber(db); }
    catch (e) { return { error: "Could not read the PO number — " + String(e.message || e).slice(0, 120) }; }
    try {
      await db.prepare(`INSERT INTO po_log (po_number, engineer_slug, engineer_name, issued_at, source, site, incident_no, supplier, description, needs_review, office_user_slug, office_user_name, cost_category, trade, job_id, job_ref, vehicle_reg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
        poNumber, null, null, issuedAt, "office",
        String(site || "").trim() || null, null,
        String(supplier).trim(), String(description || "").trim() || null,
        0, userSlug || null, userName || null,
        "subcontractor", String(trade || "").trim() || null,
        String(jobId || "").trim() || null, String(jobRef || "").trim() || null, null
      ).run();
      return { success: true, po_number: poNumber, issued_at: issuedAt };
    } catch (e) {
      if (!/UNIQUE|constraint|PRIMARY/i.test(e.message || "")) return { error: "Could not raise the PO — " + String(e.message || e).slice(0, 120) };
      // PO number taken (race) — loop and try the next one
    }
  }
  return { error: "Could not allocate a PO number, please try again" };
}

// The active subcontractor NAMES from the PO system — so the SLA subcontractor
// routing list (subcontractors.html) can import them in one tap rather than
// retyping. Fails soft to [] when PO_DB is unbound or the table is missing.
export async function listPoSubcontractorNames(env) {
  const db = env && env.PO_DB;
  if (!db) return [];
  try {
    const r = await db.prepare(`SELECT name FROM subcontractors WHERE active = 1 ORDER BY name`).all();
    return (r.results || []).map(x => String(x.name || "").trim()).filter(Boolean);
  } catch { return []; }
}

async function deletePoRecord(db, poNumber) {
  await db.prepare(`DELETE FROM po_log WHERE po_number = ?`).bind(poNumber).run();
  return { success: true };
}

async function updatePO(db, poNumber, body) {
  const allowed = ["site", "incident_no", "supplier", "description", "needs_review", "reviewed_by", "engineer_slug", "engineer_name", "deleted", "cost_ex_vat", "vat_rate", "status", "flag_reason", "credit_note", "cost_category", "trade", "job_id", "job_ref", "vehicle_reg"];
  const fields = [];
  const binds = [];
  for (const [k, v] of Object.entries(body)) {
    if (allowed.includes(k)) {
      fields.push(`${k} = ?`);
      binds.push(v === "" ? null : v);
    }
  }
  if (body.needs_review === 0) {
    fields.push(`reviewed_at = ?`);
    binds.push((/* @__PURE__ */ new Date()).toISOString());
  }
  if (body.cost_ex_vat !== void 0 && body.cost_ex_vat !== null && body.cost_ex_vat !== "") {
    fields.push(`cost_entered_at = ?`);
    binds.push((/* @__PURE__ */ new Date()).toISOString());
  }
  if (body.edited_by_slug && body.edited_by_name) {
    fields.push(`last_edited_by_slug = ?`);
    binds.push(body.edited_by_slug);
    fields.push(`last_edited_by_name = ?`);
    binds.push(body.edited_by_name);
    fields.push(`last_edited_at = ?`);
    binds.push((/* @__PURE__ */ new Date()).toISOString());
  }
  if (!fields.length) return { success: true };
  binds.push(poNumber);
  await db.prepare(`UPDATE po_log SET ${fields.join(", ")} WHERE po_number = ?`).bind(...binds).run();
  return { success: true };
}

async function getDashboard(db) {
  const ukTime = new Date((/* @__PURE__ */ new Date()).toLocaleString("en-US", { timeZone: "Europe/London" }));
  const todayDate = ukTime.toISOString().split("T")[0];
  const [uncosted, review, flagged, creditDue, unmatched, today] = await db.batch([
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND cost_ex_vat IS NULL AND COALESCE(status, 'open') != 'complete'`),
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND needs_review = 1`),
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND COALESCE(status, 'open') = 'flagged'`),
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND COALESCE(status, 'open') = 'credit_due'`),
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND site IS NOT NULL AND site NOT IN (SELECT name FROM sites WHERE active = 1)`),
    db.prepare(`SELECT COUNT(*) c FROM po_log WHERE deleted = 0 AND substr(issued_at, 1, 10) = ?`).bind(todayDate)
  ]);
  return {
    uncosted: uncosted.results[0].c,
    needs_review: review.results[0].c,
    flagged: flagged.results[0].c,
    credit_due: creditDue.results[0].c,
    unmatched_site: unmatched.results[0].c,
    today: today.results[0].c
  };
}

async function getStats(db, params) {
  let where = `WHERE deleted = 0`;
  const binds = [];
  if (params.get("engineer")) {
    where += ` AND engineer_slug = ?`;
    binds.push(params.get("engineer"));
  }
  if (params.get("supplier")) {
    where += ` AND supplier = ?`;
    binds.push(params.get("supplier"));
  }
  if (params.get("from")) {
    where += ` AND issued_at >= ?`;
    binds.push(params.get("from"));
  }
  if (params.get("to")) {
    where += ` AND issued_at <= ?`;
    binds.push(params.get("to") + "T23:59:59");
  }
  if (params.get("source")) {
    where += ` AND source = ?`;
    binds.push(params.get("source"));
  }
  const [total, bySupplier, byEngineer, byOfficeUser, bySite, bySource, byDay, byMonth, needsReview, byStatus, totalSpend, uncosted] = await db.batch([
    db.prepare(`SELECT COUNT(*) as c FROM po_log ${where}`).bind(...binds),
    db.prepare(`SELECT COALESCE(supplier, '(none)') as supplier, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY supplier ORDER BY count DESC`).bind(...binds),
    db.prepare(`SELECT COALESCE(engineer_name, '(none)') as engineer, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY engineer_name ORDER BY count DESC`).bind(...binds),
    db.prepare(`SELECT COALESCE(office_user_name, '(no office user)') as office_user, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} AND office_user_name IS NOT NULL GROUP BY office_user_name ORDER BY count DESC`).bind(...binds),
    db.prepare(`SELECT COALESCE(site, '(none)') as site, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY site ORDER BY total_ex_vat DESC`).bind(...binds),
    db.prepare(`SELECT source, COUNT(*) as count FROM po_log ${where} GROUP BY source ORDER BY count DESC`).bind(...binds),
    db.prepare(`SELECT substr(issued_at, 1, 10) as day, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY day ORDER BY day DESC LIMIT 60`).bind(...binds),
    db.prepare(`SELECT substr(issued_at, 1, 7) as month, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY month ORDER BY month DESC LIMIT 24`).bind(...binds),
    db.prepare(`SELECT COUNT(*) as c FROM po_log ${where} AND needs_review = 1`).bind(...binds),
    db.prepare(`SELECT COALESCE(status, 'open') as status, COUNT(*) as count, COALESCE(SUM(cost_ex_vat), 0) as total_ex_vat FROM po_log ${where} GROUP BY status`).bind(...binds),
    db.prepare(`SELECT COALESCE(SUM(cost_ex_vat), 0) as total FROM po_log ${where}`).bind(...binds),
    db.prepare(`SELECT COUNT(*) as c FROM po_log ${where} AND cost_ex_vat IS NULL`).bind(...binds)
  ]);
  return {
    total: total.results[0].c,
    needs_review: needsReview.results[0].c,
    total_spend_ex_vat: totalSpend.results[0].total,
    uncosted: uncosted.results[0].c,
    by_supplier: bySupplier.results,
    by_engineer: byEngineer.results,
    by_office_user: byOfficeUser.results,
    by_site: bySite.results,
    by_source: bySource.results,
    by_day: byDay.results,
    by_month: byMonth.results,
    by_status: byStatus.results
  };
}

async function getAccounts(db) {
  const [suppliers, months] = await db.batch([
    db.prepare(`SELECT * FROM suppliers WHERE active = 1 ORDER BY name`),
    db.prepare(`SELECT supplier, substr(issued_at, 1, 7) as ym,
      SUM(CASE WHEN cost_ex_vat IS NOT NULL AND COALESCE(status, 'open') != 'complete' THEN cost_ex_vat * (1 + COALESCE(vat_rate, 20) / 100) ELSE 0 END) as unpaid_inc_vat,
      SUM(CASE WHEN cost_ex_vat IS NULL AND COALESCE(status, 'open') != 'complete' THEN 1 ELSE 0 END) as uncosted_open
      FROM po_log WHERE deleted = 0 AND supplier IS NOT NULL GROUP BY supplier, ym`)
  ]);
  return { suppliers: suppliers.results, months: months.results };
}

async function getSummaryRange(db, from, to) {
  let where = "WHERE deleted = 0";
  const binds = [];
  if (from) {
    where += " AND issued_at >= ?";
    binds.push(from);
  }
  if (to) {
    where += " AND issued_at <= ?";
    binds.push(to + "T23:59:59");
  }
  const rows = (await db.prepare(
    `SELECT po_number, issued_at, engineer_name, office_user_name, source, supplier, site, incident_no, description
     FROM po_log ${where} ORDER BY issued_at DESC`
  ).bind(...binds).all()).results;
  const groups = {};
  const supTotals = {};
  for (const r of rows) {
    const key = r.engineer_name || (r.office_user_name ? "Office \u2014 " + r.office_user_name : "(no engineer)");
    const g = groups[key] || (groups[key] = { name: key, count: 0, sup: {}, pos: [] });
    g.count++;
    const sup = r.supplier || "(none)";
    g.sup[sup] = (g.sup[sup] || 0) + 1;
    supTotals[sup] = (supTotals[sup] || 0) + 1;
    g.pos.push({ po_number: r.po_number, issued_at: r.issued_at, supplier: r.supplier, site: r.site, incident_no: r.incident_no, description: r.description });
  }
  const engineers = Object.values(groups).map((g) => ({
    name: g.name,
    count: g.count,
    suppliers: g.sup,
    by_supplier: Object.entries(g.sup).map(([supplier, count]) => ({ supplier, count })).sort((a, b) => b.count - a.count),
    pos: g.pos
  })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const by_supplier = Object.entries(supTotals).map(([supplier, count]) => ({ supplier, count })).sort((a, b) => b.count - a.count);
  return { from: from || null, to: to || null, total: rows.length, engineers, by_supplier };
}

async function getSummary(db, params) {
  return getSummaryRange(db, params.get("from"), params.get("to"));
}

function fmtDateTimeUK(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).replace(/\//g, "-").replace(",", "");
}

function fmtDateUK(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit", year: "2-digit" }).replace(/\//g, "-");
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function randomToken() {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let t = "";
  for (const b of bytes) t += alphabet[b % 62];
  return t;
}