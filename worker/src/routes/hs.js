// H&S documents — inductions, hot-works (and other) permits, RAMS, incident
// reports. ONE generic store serves every type: `doc_type` says which, and the
// whole form (fields + inline signature data URLs) lives in `data`. Human
// reference numbers mirror the old SiteLog style (IND-0001, HWP-<site>-<date>-n).
//
//   GET  /hs/docs[?type=]      list (lightweight) for the tenant
//   GET  /hs/doc?id=           one full document
//   POST /hs/doc               create or update  { id?, doc_type, site, data, status? }
//   POST /hs/doc/delete        { id }
//
// Gated to HSPlan or FullAccess (matches the existing H&S button). Tenant-scoped
// like everything else — so it's automatically per-company for the SaaS product.

import { json, error, corsHeaders } from "../lib/http.js";
import { requireSession, permissionsFor } from "../lib/auth.js";
import { tenantDB, resolveTenantId } from "../lib/tenantdb.js";
import { signedFileUrl, verifyFileSig } from "../lib/filesign.js";
import { sendToUser } from "./push.js";
import { PdfDoc, jpegInfo } from "../lib/pdf.js";
import { buildSiteFormPdf } from "../lib/siteformpdf.js";
import { logoBytes } from "../lib/logo.js";
import { onceMigration } from "../lib/once.js";

const PREFIX = { induction: "IND", hotworks: "HWP", rams: "RAMS", incident: "INC", cpp: "CPP", cdm: "CDM" };
// Forms a site manager fills in against a PROJECT (as opposed to RAMS/CPP/incident
// which stay full-H&S-access only). These may be completed by a per-type allow-list
// of portal users on any project they can see — see getFormUsers / canSeeProjectById.
const SITE_FORM_TYPES = new Set(["induction", "hotworks", "cdm"]);

// A short "who is this form for" label for the list views: the contractor(s)
// inducted, or the operative(s) on a hot-works permit (else who issued it). A
// daily CDM check isn't "for" a person, so it has none (the date identifies it).
function formWho(docType, d) {
  d = d || {};
  const names = (arr, key) => (Array.isArray(arr) ? arr : [])
    .map(x => String((x && (x[key] || x.name || x.fullName)) || "").trim()).filter(Boolean);
  let list = [];
  if (docType === "induction") list = names(d.contractors, "fullName");
  else if (docType === "hotworks") {
    list = names(d.operatives, "name");
    if (!list.length && (d.issuedByName || d.issuedBy)) list = [String(d.issuedByName || d.issuedBy).trim()];
  }
  const uniq = [...new Set(list.filter(Boolean))];
  if (!uniq.length) return "";
  return uniq.length <= 2 ? uniq.join(", ") : uniq.slice(0, 2).join(", ") + " +" + (uniq.length - 2);
}

// Self-migrating extra columns on hs_documents: file attachments (appended to
// the PDF) and remote sign-off requests (sent to a portal user to view+sign).
// Both are kept OUT of the form's `data` blob so a form re-save never wipes them.
async function ensureHsCols__raw(db) {
  for (const col of ["attachments TEXT", "sign_requests TEXT", "project_id TEXT"]) {
    try { await db.prepare(`ALTER TABLE hs_documents ADD COLUMN ${col}`).run(); } catch {}
  }
}
const ensureHsCols = onceMigration(ensureHsCols__raw); // once per isolate — see lib/once.js
const parseArr = s => { try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
// Sign a stored attachment so the browser <img>/link can fetch it without a token.
async function attachmentUrl(env, origin, key) {
  return signedFileUrl(env, origin, "/hs/attachment", key);
}
async function withAttachmentUrls(env, origin, atts) {
  const out = [];
  for (const a of atts) out.push({ ...a, url: await attachmentUrl(env, origin, a.key) });
  return out;
}

// Build a PORTRAIT A4 PDF from rasterised page images (data:image/jpeg base64),
// one image per page, with a small footer on every page: the reference number
// on the left and "Page X of Y" on the right (no date / title / URL). Returns a
// Uint8Array, or null if no usable images.
// MUST match hs-pdf-capture.js CONTENT box: a clear zone top & bottom, content
// inset between, footer in the bottom margin.
const RA_PAGE_H = 842, RA_PAGE_W = 595, RA_MARGIN_TOP = 28, RA_MARGIN_BOT = 30, RA_CONTENT_H = RA_PAGE_H - RA_MARGIN_TOP - RA_MARGIN_BOT;
function buildRaPdf(pages, ref) {
  const imgs = [];
  for (const durl of (Array.isArray(pages) ? pages : []).slice(0, 40)) {
    const m = /^data:image\/jpe?g;base64,(.+)$/.exec(String(durl || ""));
    if (!m) continue;
    let bin; try { bin = atob(m[1]); } catch { continue; }
    const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    imgs.push(u8);
  }
  if (!imgs.length) return null;
  const pdf = new PdfDoc();
  const N = imgs.length;
  imgs.forEach((u8, i) => {
    if (i > 0) pdf.newPage();
    pdf.image(u8, 0, RA_MARGIN_TOP, RA_PAGE_W, RA_CONTENT_H);              // inset: clear zone top & bottom
    if (ref) pdf.text(24, RA_PAGE_H - 11, String(ref), { size: 8, grey: true });
    pdf.text(RA_PAGE_W - 24, RA_PAGE_H - 11, `Page ${i + 1} of ${N}`, { size: 8, grey: true, alignRight: true });
  });
  return pdf.bytes();
}

// Build a CONTINUOUS PDF — one long page (chunked only if enormous) — from
// unpadded image slices, so the filed My Documents copy scrolls exactly like
// the live document in the H&S section (no A4 page breaks). The printable
// download (/hs/doc/pdf) stays paginated A4.
const RA_CONT_MAX_H = 13500;   // stay under the common 14400pt viewer cap per page
function buildRaContinuousPdf(pages, ref) {
  const slices = [];
  for (const durl of (Array.isArray(pages) ? pages : []).slice(0, 60)) {
    const m = /^data:image\/jpe?g;base64,(.+)$/.exec(String(durl || ""));
    if (!m) continue;
    let bin; try { bin = atob(m[1]); } catch { continue; }
    const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const d = jpegInfo(u8);
    if (!d || !d.w || !d.h) continue;
    slices.push({ u8, hPt: RA_PAGE_W * (d.h / d.w) });   // drawn full-width (595pt)
  }
  if (!slices.length) return null;
  // Greedy-pack slices into as few tall pages as the viewer cap allows —
  // normally everything fits on ONE continuous page.
  const M_TOP = 18, M_BOT = 26;
  const chunks = [[]];
  let h = 0;
  for (const s of slices) {
    if (h + s.hPt > RA_CONT_MAX_H - M_TOP - M_BOT && chunks[chunks.length - 1].length) { chunks.push([]); h = 0; }
    chunks[chunks.length - 1].push(s); h += s.hPt;
  }
  let pdf = null;
  chunks.forEach((chunk, ci) => {
    const pageH = M_TOP + chunk.reduce((a, s) => a + s.hPt, 0) + M_BOT;
    if (!pdf) pdf = new PdfDoc(RA_PAGE_W, pageH); else pdf.newPage(RA_PAGE_W, pageH);
    let y = M_TOP;
    for (const s of chunk) { pdf.image(s.u8, 0, y, RA_PAGE_W, s.hPt); y += s.hPt; }
    if (ref) pdf.text(24, pageH - 10, String(ref), { size: 8, grey: true });
    if (chunks.length > 1) pdf.text(RA_PAGE_W - 24, pageH - 10, `Part ${ci + 1} of ${chunks.length}`, { size: 8, grey: true, alignRight: true });
  });
  return pdf.bytes();
}

export async function handle(request, env, ctx, url, sess) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const q = url.searchParams;

  // ── PUBLIC: stream an attachment (access-gated by the signed URL) ───────────
  // <img> tags and download links can't send an auth header; the signature is
  // verified in-handler (same pattern as /fleet/vehicle-doc, /staff/doc …).
  if (path === "/hs/attachment" && method === "GET") {
    const key = q.get("key");
    if (!key || !String(key).startsWith("hsdocs/")) return error("Bad key", 400, env, request);
    if (!sess && !(await verifyFileSig(env, key, q))) return error("Link expired or invalid", 403, env, request);
    const obj = await env.JOB_FILES.get(key);
    if (!obj) return new Response("Not found", { status: 404, headers: corsHeaders(env, request) });
    return new Response(obj.body, { status: 200, headers: {
      ...corsHeaders(env, request),
      "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
      "Content-Disposition": "inline", "Cache-Control": "private, max-age=3600"
    }});
  }

  if (!sess) sess = await requireSession(env, request);
  if (!sess) return error("Not authenticated", 401, env, request);
  const perms = await permissionsFor(env, sess.tenantId, sess.user.username);
  const db = tenantDB(env, sess.tenantId);
  await ensureHsCols(db);
  const me = sess.user.username;

  // ── Remote signing — allowed for a TARGETED RECIPIENT who may not otherwise
  // have H&S access (their own auth: they must be named on the doc), so these
  // sit BEFORE the H&S permission gate below. ──────────────────────────────────
  if (path === "/hs/to-sign" && method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, doc_type, ref, site, sign_requests FROM hs_documents WHERE tenant_id=? AND sign_requests IS NOT NULL ORDER BY updated_at DESC LIMIT 500"
    ).bind(db.tenantId).all();
    const items = [];
    for (const r of results || []) {
      const mine = parseArr(r.sign_requests).find(s => s.username === me && s.status === "pending");
      if (mine) items.push({ id: r.id, doc_type: r.doc_type, ref: r.ref, site: r.site, requestedAt: mine.requestedAt });
    }
    return json({ ok: true, items }, {}, env, request);
  }
  if (path === "/hs/sign" && method === "GET") {
    const id = q.get("id");
    if (!id) return error("Missing id", 400, env, request);
    const row = await db.prepare("SELECT * FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const reqs = parseArr(row.sign_requests);
    const mine = reqs.find(s => s.username === me);
    const isHS = perms.HSPlan === "Yes" || perms.FullAccess === "Yes";
    if (!mine && !isHS) return error("This document wasn't sent to you.", 403, env, request);
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    const atts = await withAttachmentUrls(env, url.origin, parseArr(row.attachments));
    return json({ ok: true, doc: {
      id: row.id, doc_type: row.doc_type, ref: row.ref, site: row.site, status: row.status,
      created_by: row.created_by, created_at: row.created_at, updated_at: row.updated_at,
      data, attachments: atts, signRequests: reqs
    }, myStatus: mine ? mine.status : null }, {}, env, request);
  }
  if (path === "/hs/sign" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    const signature = String(b.signature || "");
    if (!id) return error("Missing id", 400, env, request);
    if (!/^data:image\//.test(signature) || signature.length > 400000) return error("A signature is required.", 400, env, request);
    const row = await db.prepare("SELECT id, sign_requests, created_by FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const reqs = parseArr(row.sign_requests);
    const mine = reqs.find(s => s.username === me);
    if (!mine) return error("This document wasn't sent to you.", 403, env, request);
    mine.status = "signed"; mine.signedAt = new Date().toISOString(); mine.signature = signature;
    await db.prepare("UPDATE hs_documents SET sign_requests=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(reqs), mine.signedAt, db.tenantId, id).run();
    if (ctx && ctx.waitUntil && row.created_by && row.created_by !== me) ctx.waitUntil(sendToUser(env, db.tenantId, row.created_by, {
      title: "Risk assessment signed", body: `${mine.name || me} has signed ${row.ref || "a risk assessment"}.`,
      url: "/hs-docs.html", tag: "hs-signed"
    }));
    return json({ ok: true }, {}, env, request);
  }
  // ── File the signer's own completed copy into their My Documents ────────────
  // The signing page rasterises the finished document (colour-faithful) to A4
  // page images and posts them here; we wrap them into a PDF (lib/pdf.js) and
  // drop it into staffdocs under a "Risk Assessments" folder → it appears in
  // My Documents › Risk Assessments for the person who signed.
  if (path === "/hs/doc/file-signed" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    const pages = Array.isArray(b.pages) ? b.pages : [];
    if (!id || !pages.length) return error("id and pages required", 400, env, request);
    const row = await db.prepare("SELECT id, ref, sign_requests FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const reqs = parseArr(row.sign_requests);
    // Normally the signer files their own copy; an H&S admin may pass `username`
    // to (re-)file a SIGNED person's copy — the recovery path for when the
    // signer's browser never completed the filing step.
    const isHS = perms.HSPlan === "Yes" || perms.FullAccess === "Yes";
    const target = (b.username && isHS) ? String(b.username) : me;
    const mine = reqs.find(s => s.username === target);
    if (!mine) return error(target === me ? "This document wasn't sent to you." : "That person isn't on this document's sign-off list.", 403, env, request);
    if (target !== me && mine.status !== "signed") return error("They haven't signed yet — a copy is only filed once signed.", 400, env, request);
    // Continuous (no page breaks) when the client sends unpadded slices; the
    // legacy paginated build remains for old cached pages posting A4 slices.
    const out = b.continuous ? buildRaContinuousPdf(pages, row.ref) : buildRaPdf(pages, row.ref);
    if (!out) return error("No usable page images.", 400, env, request);
    const safe = String(row.ref || "risk-assessment").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
    const key = `staffdocs/${db.tenantId}/user/${target}/Risk Assessments/${Date.now()}-RA-${safe}.pdf`;
    await env.JOB_FILES.put(key, out, {
      httpMetadata: { contentType: "application/pdf" },
      customMetadata: { name: ("Risk Assessment " + (row.ref || "")).trim() + ".pdf", by: me, at: new Date().toISOString() }
    });
    // Record the filed copy's key on the sign-off entry so removing the person
    // later also deletes it from their My Documents. Replace any earlier copy.
    if (mine.docKey && mine.docKey !== key) { try { await env.JOB_FILES.delete(mine.docKey); } catch {} }
    mine.docKey = key; mine.filedAt = new Date().toISOString();
    await db.prepare("UPDATE hs_documents SET sign_requests=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(reqs), new Date().toISOString(), db.tenantId, id).run();
    return json({ ok: true, username: target }, {}, env, request);
  }
  // ── Produce the downloadable PDF (portrait, ref + Page X of Y footer) ────────
  // The page rasterises the document and posts the images; we return the PDF
  // bytes. Allowed for an H&S user OR a signer of this document.
  if (path === "/hs/doc/pdf" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    const pages = Array.isArray(b.pages) ? b.pages : [];
    if (!id || !pages.length) return error("id and pages required", 400, env, request);
    const row = await db.prepare("SELECT id, ref, sign_requests FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const isHS = perms.HSPlan === "Yes" || perms.FullAccess === "Yes";
    const isSigner = parseArr(row.sign_requests).some(s => s.username === me);
    if (!isHS && !isSigner) return error("Not allowed.", 403, env, request);
    const out = buildRaPdf(pages, row.ref);
    if (!out) return error("No usable page images.", 400, env, request);
    const safe = String(row.ref || "risk-assessment").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
    return new Response(out, { status: 200, headers: {
      ...corsHeaders(env, request),
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="RA-${safe}.pdf"`
    }});
  }

  // ── Site forms (induction / CDM / hot-works) — project-scoped access ─────────
  // These may be completed by a per-type allow-list of portal users on any
  // project they can see, WITHOUT full H&S access. Everything else below stays
  // H&S-only. Full H&S access (isHS) does everything regardless.
  const isHS = perms.HSPlan === "Yes" || perms.FullAccess === "Yes";
  const formUsers = await getFormUsers(db);
  const canForm = (t) => isHS || (SITE_FORM_TYPES.has(t) && Array.isArray(formUsers[t]) && formUsers[t].map(x => String(x).toLowerCase()).includes(String(me).toLowerCase()));

  // Who-can-use-each-form settings. Any user gets `can` for themselves (so the
  // project hub can show the right "+ New" buttons); only an admin sees/sets the lists.
  if (path === "/hs/form-users" && method === "GET") {
    const out = { ok: true, can: { induction: canForm("induction"), cdm: canForm("cdm"), hotworks: canForm("hotworks") } };
    if (perms.FullAccess === "Yes") out.users = formUsers;
    return json(out, {}, env, request);
  }
  if (path === "/hs/form-users" && method === "POST") {
    if (perms.FullAccess !== "Yes") return error("Only an admin can set who can use site forms.", 403, env, request);
    const b = await request.json().catch(() => ({}));
    const clean = {};
    for (const t of ["induction", "cdm", "hotworks"]) {
      const arr = Array.isArray(b[t]) ? b[t].map(x => String(x || "").trim()).filter(Boolean) : [];
      clean[t] = [...new Set(arr)].slice(0, 200);
    }
    await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(db.tenantId, "hs:formusers", JSON.stringify(clean)).run();
    return json({ ok: true, users: clean }, {}, env, request);
  }

  // Projects where the caller is the foreman — their daily CDM duty + whether
  // today's CDM is already done. Reachable without H&S / Projects access.
  if (path === "/hs/my-foreman-projects" && method === "GET") {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
    let rows = [];
    try { const r = await db.prepare("SELECT id, name, number, data FROM projects WHERE tenant_id=? AND (status IS NULL OR status='live')").bind(db.tenantId).all(); rows = r.results || []; } catch {}
    const meLc = String(me).toLowerCase();
    const projects = [];
    for (const p of rows) {
      let d = {}; try { d = p.data ? JSON.parse(p.data) : {}; } catch {}
      const fm = Array.isArray(d.foremen) ? d.foremen : [];
      if (!fm.map(x => String(x).toLowerCase()).includes(meLc)) continue;
      let done = false;
      try { const { results } = await db.prepare("SELECT data FROM hs_documents WHERE tenant_id=? AND project_id=? AND doc_type='cdm'").bind(db.tenantId, p.id).all();
        for (const r of results || []) { let dd = {}; try { dd = JSON.parse(r.data || "{}"); } catch {} if ((dd.date || "") === today) { done = true; break; } } } catch {}
      projects.push({ id: p.id, name: p.name, number: p.number, cdmDoneToday: done });
    }
    return json({ ok: true, projects }, {}, env, request);
  }

  // List a single project's site forms (induction / CDM / hot-works), newest first.
  if (path === "/hs/project-forms" && method === "GET") {
    const pid = String(q.get("projectId") || "");
    if (!pid) return error("projectId required", 400, env, request);
    const foreman = !isHS && await isForemanOfProject(db, pid, me);
    if (!isHS && !foreman) {
      if (!(canForm("induction") || canForm("cdm") || canForm("hotworks")))
        return error("No access to site forms.", 403, env, request);
      if (!(await canSeeProjectById(db, pid, me, perms)))
        return error("No access to this project.", 403, env, request);
    }
    const { results } = await db.prepare(
      "SELECT id, doc_type, ref, status, data, created_by, created_at, updated_at FROM hs_documents WHERE tenant_id=? AND project_id=? AND doc_type IN ('induction','cdm','hotworks') ORDER BY created_at DESC LIMIT 500"
    ).bind(db.tenantId, pid).all();
    const items = [];
    for (const r of results || []) {
      let d = {}; try { d = r.data ? JSON.parse(r.data) : {}; } catch {}
      const pf = d.projectFile && d.projectFile.key ? d.projectFile : null;
      items.push({
        id: r.id, doc_type: r.doc_type, ref: r.ref, status: r.status, who: formWho(r.doc_type, d),
        created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
        date: d.date || d.startDate || "", expiresAt: d.expiresAt || "",
        finalAreaCheck: d.finalAreaCheck || (d.finalSafe ? "safe" : ""),
        pdfUrl: pf ? await signedFileUrl(env, url.origin, "/project/doc", pf.key, 86400) : "",
      });
    }
    return json({ ok: true, items, can: { induction: canForm("induction") || foreman, cdm: canForm("cdm") || foreman, hotworks: canForm("hotworks") || foreman } }, {}, env, request);
  }

  // File a completed form's PDF against its project (rasterised page images from
  // the client → one PDF written into project_files under a "Site Forms" area, so
  // it surfaces on the project hub + in Site Documents and is viewable any time).
  if (path === "/hs/doc/file-to-project" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    if (!id) return error("id required", 400, env, request);
    const row = await db.prepare("SELECT * FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const pid = row.project_id ? String(row.project_id) : "";
    if (!pid) return error("This form isn't linked to a project.", 400, env, request);
    if (!isHS && !(await isForemanOfProject(db, pid, me)) && !(SITE_FORM_TYPES.has(row.doc_type) && canForm(row.doc_type) && await canSeeProjectById(db, pid, me, perms)))
      return error("Not allowed.", 403, env, request);
    const proj = await db.prepare("SELECT id FROM projects WHERE tenant_id=? AND id=?").bind(db.tenantId, pid).first();
    if (!proj) return error("Project not found", 404, env, request);
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    // Site forms (induction / CDM / hot works) render as CRISP VECTOR PDFs built
    // from the stored data — not client-rasterised page images. Any other type
    // keeps the legacy image path (the client posts `pages`).
    let out;
    if (SITE_FORM_TYPES.has(row.doc_type)) {
      out = await buildSiteFormPdf({ doc_type: row.doc_type, ref: row.ref, status: row.status, created_at: row.created_at, created_by: row.created_by, data }, { logo: logoBytes() });
    } else {
      const pages = Array.isArray(b.pages) ? b.pages : [];
      if (!pages.length) return error("pages required", 400, env, request);
      out = buildRaContinuousPdf(pages, row.ref);
    }
    if (!out) return error("Couldn't build the PDF.", 400, env, request);
    const typeName = { induction: "Site Induction", hotworks: "Hot Works Permit", cdm: "Daily CDM Checklist" }[row.doc_type] || "Site Form";
    const statusTag = row.doc_type === "hotworks" ? (row.status === "closed" ? " (closed out)" : " (open)") : "";
    const title = `${typeName} ${row.ref || ""}${statusTag}`.trim();
    const safe = String(row.ref || row.doc_type).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
    const r2key = `projectdocs/${db.tenantId}/${pid}/${Date.now()}-${safe}.pdf`;
    await env.JOB_FILES.put(r2key, out, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { name: title + ".pdf", by: me, at: new Date().toISOString() } });
    // Replace any earlier filed copy for this form (keeps one current PDF per form).
    // Site forms live ONLY in the "Site forms & permits" card — reached via
    // data.projectFile — so we deliberately do NOT create a project_files row
    // (that would list them under Project Documents + Site Documents). Any row
    // left by an earlier build is removed here.
    const prev = data.projectFile || null;
    if (prev && prev.fileId) { try { await db.prepare("DELETE FROM project_files WHERE tenant_id=? AND id=?").bind(db.tenantId, prev.fileId).run(); } catch {} }
    try { await db.prepare("DELETE FROM project_files WHERE tenant_id=? AND project_id=? AND section='Site Forms' AND r2_key=?").bind(db.tenantId, pid, prev && prev.key ? prev.key : "").run(); } catch {}
    if (prev && prev.key && prev.key !== r2key) { try { await env.JOB_FILES.delete(prev.key); } catch {} }
    data.projectFile = { key: r2key, at: new Date().toISOString() };
    await db.prepare("UPDATE hs_documents SET data=?, updated_at=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(data), new Date().toISOString(), db.tenantId, id).run();
    return json({ ok: true, url: await signedFileUrl(env, url.origin, "/project/doc", r2key, 86400) }, {}, env, request);
  }

  // ── Crisp VECTOR PDF of a site form (induction / CDM / hot works), drawn from
  // the stored data (not a client screenshot) — used for both Preview and
  // Download. Same access as GET /hs/doc. Streamed inline.
  if (path === "/hs/doc/form-pdf" && method === "GET") {
    const id = q.get("id");
    if (!id) return error("Missing id", 400, env, request);
    const row = await db.prepare("SELECT * FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    if (!SITE_FORM_TYPES.has(row.doc_type)) return error("No crisp PDF for this document type.", 400, env, request);
    if (!isHS) {
      const pid = row.project_id ? String(row.project_id) : "";
      const signer = parseArr(row.sign_requests).some(s => s.username === me);
      const foreman = !!pid && await isForemanOfProject(db, pid, me);
      const siteOk = foreman || (canForm(row.doc_type) && !!pid && await canSeeProjectById(db, pid, me, perms));
      if (!signer && !siteOk) return error("You don't have access to this document.", 403, env, request);
    }
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    const out = await buildSiteFormPdf({ doc_type: row.doc_type, ref: row.ref, status: row.status, created_at: row.created_at, created_by: row.created_by, data }, { logo: logoBytes() });
    if (!out) return error("Couldn't build the PDF.", 500, env, request);
    const safe = String(row.ref || row.doc_type).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
    return new Response(out, { status: 200, headers: {
      ...corsHeaders(env, request),
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${safe}.pdf"`,
      "Cache-Control": "no-store"
    }});
  }

  // Get one document — full H&S access, a signer, or a permitted site-form user
  // on a project they can see.
  if (path === "/hs/doc" && method === "GET") {
    const id = url.searchParams.get("id");
    if (!id) return error("Missing id", 400, env, request);
    const row = await db.prepare("SELECT * FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    if (!isHS) {
      const pid = row.project_id ? String(row.project_id) : "";
      const signer = parseArr(row.sign_requests).some(s => s.username === me);
      const foreman = !!pid && await isForemanOfProject(db, pid, me);
      const siteOk = SITE_FORM_TYPES.has(row.doc_type) && (foreman || (canForm(row.doc_type) && !!pid && await canSeeProjectById(db, pid, me, perms)));
      if (!signer && !siteOk) return error("You don't have access to this document.", 403, env, request);
    }
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    const atts = await withAttachmentUrls(env, url.origin, parseArr(row.attachments));
    return json({ ok: true, doc: { id: row.id, doc_type: row.doc_type, ref: row.ref, site: row.site, status: row.status, projectId: row.project_id || "", created_by: row.created_by, created_at: row.created_at, updated_at: row.updated_at, data, attachments: atts, signRequests: parseArr(row.sign_requests) } }, {}, env, request);
  }

  // Create / update — a site form is allowed for a permitted user on a project
  // they can see; every other type stays full-H&S-access only.
  if (path === "/hs/doc" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const docType = String(b.doc_type || "");
    if (!PREFIX[docType]) return error("Unknown document type", 400, env, request);
    const isSiteForm = SITE_FORM_TYPES.has(docType);
    let projectId = (typeof b.projectId === "string" && b.projectId.trim()) ? b.projectId.trim() : "";
    if (!isHS) {
      if (!isSiteForm) return error("You don't have access to complete this form.", 403, env, request);
      if (b.id && !projectId) {
        const ex = await db.prepare("SELECT project_id FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, b.id).first();
        projectId = ex && ex.project_id ? String(ex.project_id) : "";
      }
      const foreman = projectId && await isForemanOfProject(db, projectId, me);
      if (!foreman) {
        if (!canForm(docType)) return error("You don't have access to complete this form.", 403, env, request);
        if (!projectId || !(await canSeeProjectById(db, projectId, me, perms)))
          return error("This form must be raised against a project you have access to.", 403, env, request);
      }
    }
    const now = new Date().toISOString();
    const site = String(b.site || "").trim();
    const status = b.status === "closed" ? "closed" : "open";
    const data = (b.data && typeof b.data === "object") ? b.data : {};
    if (projectId) data.projectId = projectId;
    const typedRef = (typeof b.ref === "string" && b.ref.trim()) ? b.ref.trim().slice(0, 40) : "";
    if (b.id) {
      const existing = await db.prepare("SELECT id, ref, project_id FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, b.id).first();
      if (!existing) return error("Document not found", 404, env, request);
      const ref = typedRef || existing.ref;
      const pid = projectId || (existing.project_id || "");
      await db.prepare("UPDATE hs_documents SET ref=?, site=?, status=?, data=?, project_id=?, updated_at=? WHERE tenant_id=? AND id=?")
        .bind(ref, site, status, JSON.stringify(data), pid || null, now, db.tenantId, b.id).run();
      return json({ ok: true, id: b.id, ref }, {}, env, request);
    }
    const id = "HSD-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
    const ref = typedRef || await mintRef(db, docType, site);
    await db.prepare("INSERT INTO hs_documents (tenant_id, id, doc_type, ref, site, status, data, project_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(db.tenantId, id, docType, ref, site, status, JSON.stringify(data), projectId || null, sess.user.username, now, now).run();
    return json({ ok: true, id, ref }, {}, env, request);
  }

  // ── Everything below needs H&S access ───────────────────────────────────────
  if (perms.HSPlan !== "Yes" && perms.FullAccess !== "Yes")
    return error("This needs H&S access.", 403, env, request);

  // ── List ───────────────────────────────────────────────────────────────────
  if (path === "/hs/docs" && method === "GET") {
    const type = url.searchParams.get("type");
    const stmt = type
      ? db.prepare("SELECT id, doc_type, ref, site, status, data, created_by, created_at, updated_at FROM hs_documents WHERE tenant_id=? AND doc_type=? ORDER BY created_at DESC LIMIT 500").bind(db.tenantId, type)
      : db.prepare("SELECT id, doc_type, ref, site, status, data, created_by, created_at, updated_at FROM hs_documents WHERE tenant_id=? ORDER BY created_at DESC LIMIT 500").bind(db.tenantId);
    const { results } = await stmt.all();
    const docs = (results || []).map(r => {
      let d = {}; try { d = r.data ? JSON.parse(r.data) : {}; } catch {}
      const { data, ...rest } = r;   // drop the heavy blob; expose a "who" label
      return { ...rest, who: formWho(r.doc_type, d) };
    });
    return json({ ok: true, docs }, {}, env, request);
  }

  // (GET /hs/doc is handled above the gate so permitted site-form users reach it.)

  // ── Attachments — files/images appended to the produced PDF ─────────────────
  if (path === "/hs/doc/attach" && method === "POST") {
    const form = await request.formData();
    const id = String(form.get("id") || "");
    const file = form.get("file");
    if (!id || !file) return error("id and file required", 400, env, request);
    const row = await db.prepare("SELECT id, attachments FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    if ((file.size || 0) > 25 * 1024 * 1024) return error("File too large (max 25 MB).", 400, env, request);
    const safe = String(file.name || "file").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
    const key = `hsdocs/${db.tenantId}/${id}/${Date.now()}-${safe}`;
    await env.JOB_FILES.put(key, file.stream(), {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
      customMetadata: { name: file.name || safe, by: me, at: new Date().toISOString() }
    });
    const atts = parseArr(row.attachments);
    const meta = { key, name: file.name || safe, type: file.type || "", size: file.size || 0, at: new Date().toISOString(), by: me };
    atts.push(meta);
    await db.prepare("UPDATE hs_documents SET attachments=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(atts), new Date().toISOString(), db.tenantId, id).run();
    return json({ ok: true, attachment: { ...meta, url: await attachmentUrl(env, url.origin, key) } }, {}, env, request);
  }
  if (path === "/hs/doc/attach-delete" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || ""); const key = String(b.key || "");
    if (!id || !key) return error("id and key required", 400, env, request);
    const row = await db.prepare("SELECT id, attachments FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const atts = parseArr(row.attachments).filter(a => a.key !== key);
    try { await env.JOB_FILES.delete(key); } catch {}
    await db.prepare("UPDATE hs_documents SET attachments=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(atts), new Date().toISOString(), db.tenantId, id).run();
    return json({ ok: true }, {}, env, request);
  }

  // ── Send for signing — add pending recipients + push them ───────────────────
  if (path === "/hs/doc/sign-request" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || "");
    const usernames = Array.isArray(b.usernames) ? b.usernames.map(String) : (b.username ? [String(b.username)] : []);
    if (!id || !usernames.length) return error("id and at least one recipient required", 400, env, request);
    const row = await db.prepare("SELECT id, ref, sign_requests FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const reqs = parseArr(row.sign_requests);
    // Resolve display names for the chosen users.
    const nameOf = {};
    try {
      const { results } = await db.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(db.tenantId).all();
      for (const u of results || []) nameOf[u.username] = ((u.first_name || "") + " " + (u.last_name || "")).trim() || u.username;
    } catch {}
    const added = [];
    for (const un of usernames) {
      if (reqs.some(s => s.username === un && s.status !== "declined")) continue;   // already pending/signed
      reqs.push({ username: un, name: nameOf[un] || un, status: "pending", requestedAt: new Date().toISOString(), requestedBy: me });
      added.push(un);
    }
    await db.prepare("UPDATE hs_documents SET sign_requests=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(reqs), new Date().toISOString(), db.tenantId, id).run();
    for (const un of added) {
      if (ctx && ctx.waitUntil) ctx.waitUntil(sendToUser(env, db.tenantId, un, {
        title: "Risk assessment to sign", body: `Please read and sign ${row.ref || "a risk assessment"}.`,
        url: "/hs-sign.html?id=" + encodeURIComponent(id), tag: "hs-sign"
      }));
    }
    return json({ ok: true, signRequests: reqs, added }, {}, env, request);
  }
  // Cancel / remove a sign request (admin tidy-up).
  if (path === "/hs/doc/sign-cancel" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || ""); const un = String(b.username || "");
    if (!id || !un) return error("id and username required", 400, env, request);
    const row = await db.prepare("SELECT id, sign_requests FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, id).first();
    if (!row) return error("Document not found", 404, env, request);
    const all = parseArr(row.sign_requests);
    const removed = all.find(s => s.username === un);
    const reqs = all.filter(s => s.username !== un);
    // If they'd already signed, their completed copy was filed into their My
    // Documents — remove it too so it disappears when they're taken off.
    if (removed && removed.docKey) { try { await env.JOB_FILES.delete(removed.docKey); } catch {} }
    await db.prepare("UPDATE hs_documents SET sign_requests=?, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(reqs), new Date().toISOString(), db.tenantId, id).run();
    return json({ ok: true, signRequests: reqs }, {}, env, request);
  }

  // (POST /hs/doc create/update is handled above the gate, with per-type access.)

  // ── RAMS hazard/control library (tenant-editable overlay of the seed) ───────
  // GET is readable by any H&S user (the builder loads it); POST is admin-only.
  // Stored per-tenant in app_config under 'hs:rams:library' as { hazards, workTypes }.
  if (path === "/hs/library" && method === "GET") {
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='hs:rams:library'").bind(db.tenantId).first();
    let library = null; try { library = row ? JSON.parse(row.value) : null; } catch {}
    return json({ ok: true, library }, {}, env, request);
  }
  if (path === "/hs/library" && method === "POST") {
    if (perms.FullAccess !== "Yes") return error("Only an admin can edit the H&S library.", 403, env, request);
    const b = await request.json().catch(() => ({}));
    if (!b || typeof b.hazards !== "object" || !Array.isArray(b.workTypes))
      return error("Invalid library payload", 400, env, request);
    await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(db.tenantId, "hs:rams:library", JSON.stringify({ hazards: b.hazards, workTypes: b.workTypes })).run();
    return json({ ok: true }, {}, env, request);
  }

  // ── AI autofill for the Risk Assessment wizard ─────────────────────────────
  // The office drops documents (their extracted TEXT, and/or a scanned PDF as
  // base64 for OCR) + a free-text description; Claude reads them and returns
  // structured RA fields to PRE-FILL the wizard (nothing is saved). `types` is
  // the list of selectable work-types the client is showing, so the AI can only
  // pick real ones. Fails soft with a clear message when the key is unset.
  if (path === "/hs/ai-rams" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!env.ANTHROPIC_API_KEY) return error("AI autofill isn't set up — ask an admin to add the ANTHROPIC_API_KEY secret to the worker.", 400, env, request);
    const notes = String(b.notes || "").slice(0, 8000);
    const docText = String(b.text || "").slice(0, 120000);
    const types = Array.isArray(b.types) ? b.types.slice(0, 400) : [];
    const typeList = types.map(t => `[${t.i}] ${String(t.group || "")} — ${String(t.label || "")}`).join("\n").slice(0, 20000);
    if (!notes.trim() && !docText.trim() && !b.pdfBase64) return error("Add a description or drop a document first.", 400, env, request);
    const schema = {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title / activity for the risk assessment" },
        site: { type: "string", description: "Project or site name, if stated" },
        location: { type: "string", description: "Location of the activity on site, if stated" },
        description: { type: "string", description: "A concise description of the activity/works" },
        persons: { type: "string", description: "Persons affected, comma-separated (e.g. Operatives, Visitors, Members of the public)" },
        ppe: { type: "array", items: { type: "string" }, description: "Required PPE items" },
        workTypes: { type: "array", items: { type: "integer" }, description: "Indexes (the [N] numbers) of the work-types from the provided list that this job involves — pick every one that applies" },
        extraHazards: { type: "array", items: { type: "object", properties: { name: { type: "string" }, control: { type: "string" } }, required: ["name"] }, description: "Hazards specific to this job that the picked work-types wouldn't already cover (leave empty if none)" },
      },
      required: ["title", "description", "workTypes"],
    };
    const system = "You help a UK construction company (Mostlane) prepare a Risk Assessment. Read the supplied job document(s) and notes and extract the details. Choose the work-types ONLY from the numbered list provided (return their [N] index numbers) — pick every type the works involve, and none that they don't. Suggest a short title, the site/location if stated, a concise activity description, the persons affected, and required PPE. Only add extraHazards for genuine job-specific hazards the chosen work-types wouldn't already bring in. Be accurate and conservative — the office will verify everything.";
    const userContent = [];
    if (b.pdfBase64 && typeof b.pdfBase64 === "string" && b.pdfBase64.length < 8000000) {
      userContent.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b.pdfBase64 } });
    }
    userContent.push({ type: "text", text:
      "WORK-TYPE LIST (pick from these by index):\n" + (typeList || "(none provided)") +
      "\n\n--- OFFICE NOTES ---\n" + (notes || "(none)") +
      "\n\n--- DOCUMENT TEXT ---\n" + (docText || "(none — see attached PDF)") });
    const res = await hsAnthropicTool(env, { system, userContent, schema, toolName: "build_rams" });
    if (!res.ok) return error(res.error, res.code || 502, env, request);
    return json({ ok: true, result: res.input }, {}, env, request);
  }

  // ── AI autofill for the Construction Phase Plan wizard ──────────────────────
  // The office drops the tender/scope documents (their extracted TEXT, and/or a
  // scanned PDF as base64 for OCR) + a free-text description; Claude reads them
  // and returns structured CPP fields to PRE-FILL the wizard (nothing is saved).
  // Fails soft with a clear message when the key is unset. Mirrors /hs/ai-rams.
  if (path === "/hs/ai-cpp" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!env.ANTHROPIC_API_KEY) return error("AI autofill isn't set up — ask an admin to add the ANTHROPIC_API_KEY secret to the worker.", 400, env, request);
    const notes = String(b.notes || "").slice(0, 8000);
    const docText = String(b.text || "").slice(0, 160000);
    if (!notes.trim() && !docText.trim() && !b.pdfBase64) return error("Add a description or drop a document first.", 400, env, request);
    const str = d => ({ type: "string", description: d });
    const schema = {
      type: "object",
      properties: {
        projectName: str("Project / site name"),
        siteAddress: str("Full site address (multi-line ok)"),
        projectNo: str("Project number, if stated"),
        projectRef: str("Project reference/quote number, if stated"),
        scheme: str("Short scheme description (e.g. 'Demolition, extension & refurbishment')"),
        duration: str("Project duration (e.g. '16 Weeks')"),
        workingHours: str("Working hours (e.g. '08:00 – 16:30 Mon – Fri')"),
        asbestos: { type: "string", enum: ["Yes", "No"], description: "Is asbestos likely present (pre-2000 build or survey shows ACMs)?" },
        projectDirector: str("Project director name, if stated"),
        contractsManager: str("Contracts manager name(s), if stated"),
        siteManager: str("Site manager name, if stated"),
        welfare: str("Welfare facilities & first-aid arrangements"),
        accessEgress: str("Access & egress incl. deliveries"),
        stability: str("Stability of the existing structure"),
        fallPrevention: str("Fall prevention / working-at-height arrangements"),
        lifting: str("Lifting operations"),
        traffic: str("Traffic routes & segregation"),
        storage: str("Storage of materials & compound"),
        ramsTitle: str("Risk assessment title / main activity"),
        ramsDanger: { type: "string", enum: ["Low Risk Activity", "Medium Risk Activity", "High Risk Activity"], description: "Overall risk level of the works" },
        ramsLocation: str("Location of the main activity on site"),
        ramsDesc: str("Concise description of the activity/works"),
        ramsEquipment: str("Equipment used"),
        ramsPersons: str("Persons affected (comma-separated)"),
        msSummary: str("Summary of the project for the method statement"),
        msStartDate: str("Start date, if stated"),
        msFinishDate: str("Finish date, if stated"),
        msTraining: str("Staff training requirements"),
        msEquipment: str("Equipment needed"),
        msWaste: str("Waste disposal arrangements"),
        msOrderOps: str("Order of operations / sequence of works"),
        hospitalName: str("Nearest A&E hospital name, if stated"),
        hospitalAddress: str("Nearest A&E hospital address, if stated"),
        compoundText: str("Compound / site set-up notes"),
        directory: {
          type: "array",
          description: "Project directory contacts stated in the documents (client, architect, structural engineer, PD, services etc.) — leave empty if none stated",
          items: {
            type: "object",
            properties: {
              service: str("Role / service (e.g. Client, Architect, Structural Engineer)"),
              name: str("Contact name(s)"), company: str("Company"), address: str("Address"),
              phone: str("Telephone"), mobile: str("Mobile"), email: str("Email"),
            },
            required: ["service"],
          },
        },
      },
      required: [],
    };
    const system = "You help a UK construction company (Mostlane) prepare a Construction Phase Health & Safety Plan (CDM 2015). Read the supplied tender/scope document(s) and notes and extract as much as you accurately can into the fields. Only fill a field if the source genuinely supports it — leave anything unknown blank rather than inventing it. Keep descriptions concise and professional. The office will verify everything before issuing.";
    const userContent = [];
    if (b.pdfBase64 && typeof b.pdfBase64 === "string" && b.pdfBase64.length < 8000000) {
      userContent.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b.pdfBase64 } });
    }
    userContent.push({ type: "text", text:
      "--- OFFICE NOTES ---\n" + (notes || "(none)") +
      "\n\n--- DOCUMENT TEXT ---\n" + (docText || "(none — see attached PDF)") });
    const res = await hsAnthropicTool(env, { system, userContent, schema, toolName: "build_cpp", maxTokens: 4000 });
    if (!res.ok) return error(res.error, res.code || 502, env, request);
    return json({ ok: true, result: res.input }, {}, env, request);
  }

  // ── Attention: open hot-works permits past their "valid until" time ─────────
  // Drives the red badge / attention gate. Office (FullAccess) sees ALL of the
  // tenant's overdue permits (the next-morning backstop); everyone else sees
  // only the ones they raised.
  if (path === "/hs/attention" && method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, ref, site, data, created_by FROM hs_documents WHERE tenant_id=? AND doc_type='hotworks' AND status='open'"
    ).bind(db.tenantId).all();
    const now = Date.now();
    const isOffice = perms.FullAccess === "Yes";
    const me = sess.user.username;
    const items = [];
    for (const r of results || []) {
      let d = {}; try { d = r.data ? JSON.parse(r.data) : {}; } catch {}
      const exp = d.expiresAt ? Date.parse(d.expiresAt) : NaN;
      if (!exp || exp > now) continue;                    // no expiry set, or not yet due
      if (!isOffice && r.created_by !== me) continue;      // non-office: only their own
      items.push({ id: r.id, ref: r.ref, site: r.site, expiresAt: d.expiresAt });
    }
    items.sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
    return json({ ok: true, count: items.length, items }, {}, env, request);
  }

  // ── Delete ───────────────────────────────────────────────────────────────
  if (path === "/hs/doc/delete" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!b.id) return error("Missing id", 400, env, request);
    await db.prepare("DELETE FROM hs_documents WHERE tenant_id=? AND id=?").bind(db.tenantId, b.id).run();
    return json({ ok: true }, {}, env, request);
  }

  return error("Unknown H&S route", 404, env, request);
}

// Per-type sequential numbering. Risk assessments run as RA01280, RA01281 …
// (5-digit, no dash, starting at 1280 — the client's existing series); the
// others keep the SiteLog-style IND-0001 / INC-0001.
const SEQ = {
  rams:      { prefix: "RA",  sep: "", pad: 5, floor: 1280 },
  induction: { prefix: "IND", sep: "-", pad: 4, floor: 1 },
  incident:  { prefix: "INC", sep: "-", pad: 4, floor: 1 },
  cpp:       { prefix: "CPP", sep: "-", pad: 4, floor: 1 },
  cdm:       { prefix: "CDM", sep: "-", pad: 4, floor: 1 },
};

// Per-form-type allow-list of portal users who may complete a site form, stored
// per tenant in app_config under 'hs:formusers' as { induction:[], cdm:[], hotworks:[] }.
// Full H&S access (HSPlan/FullAccess) can always do everything regardless.
async function getFormUsers(db) {
  try {
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='hs:formusers'").bind(db.tenantId).first();
    const v = row && row.value ? JSON.parse(row.value) : {};
    return {
      induction: Array.isArray(v.induction) ? v.induction : [],
      cdm:       Array.isArray(v.cdm) ? v.cdm : [],
      hotworks:  Array.isArray(v.hotworks) ? v.hotworks : [],
    };
  } catch { return { induction: [], cdm: [], hotworks: [] }; }
}

// Can this user SEE the given project? Mirrors projects-api.js canSeeProject:
// needs project-view access (FullAccess|Projects|ProjectsAdmin), managers see all,
// otherwise an empty visibleTo = everyone, else must be on the list.
async function canSeeProjectById(db, projectId, me, perms) {
  if (!projectId) return false;
  const canView = perms.FullAccess === "Yes" || perms.Projects === "Yes" || perms.ProjectsAdmin === "Yes";
  if (!canView) return false;
  if (perms.FullAccess === "Yes" || perms.ProjectsAdmin === "Yes") return true;
  try {
    const row = await db.prepare("SELECT data FROM projects WHERE tenant_id=? AND id=?").bind(db.tenantId, projectId).first();
    if (!row) return false;
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    const list = Array.isArray(data.visibleTo) ? data.visibleTo : [];
    if (!list.length) return true;
    return list.map(x => String(x).toLowerCase()).includes(String(me).toLowerCase());
  } catch { return false; }
}
// Is this user a foreman of the given project? A project foreman (set on the
// project hub, stored in projects.data.foremen) may complete that project's
// site forms and gets the daily CDM reminder — no other permission needed.
async function isForemanOfProject(db, projectId, me) {
  if (!projectId) return false;
  try {
    const row = await db.prepare("SELECT data FROM projects WHERE tenant_id=? AND id=?").bind(db.tenantId, projectId).first();
    if (!row) return false;
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch {}
    const list = Array.isArray(data.foremen) ? data.foremen : [];
    return list.map(x => String(x).toLowerCase()).includes(String(me).toLowerCase());
  } catch { return false; }
}

// Daily reminder cron: push each live project's foreman to complete today's CDM
// checklist if it isn't done yet. Self-gates to ~07:00 and ~13:00 London and
// dedupes per slot per day (app_config hs:foremancdm). Call from scheduled().
export async function sweepForemanCdm(env, tenantId = 1) {
  const db = tenantDB(env, tenantId);
  const now = new Date();
  const lonHour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).replace(/\D/g, "")) || 0;
  const slot = lonHour === 7 ? "am" : (lonHour === 13 ? "pm" : null);
  if (!slot) return;
  const today = now.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  const slotKey = today + ":" + slot;
  let doneMap = {};
  try { const r = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='hs:foremancdm'").bind(db.tenantId).first(); doneMap = r && r.value ? JSON.parse(r.value) : {}; } catch {}
  if (doneMap[slotKey]) return;   // this slot already processed today
  await ensureHsCols(db);
  let projs = [];
  try {
    const { results } = await db.prepare("SELECT id, name, data FROM projects WHERE tenant_id=? AND (status IS NULL OR status='live')").bind(db.tenantId).all();
    for (const p of results || []) { let d = {}; try { d = JSON.parse(p.data || "{}"); } catch {} const fm = Array.isArray(d.foremen) ? d.foremen : []; if (fm.length) projs.push({ id: p.id, name: p.name, foremen: fm }); }
  } catch {}
  for (const p of projs) {
    let done = false;
    try {
      const { results } = await db.prepare("SELECT data FROM hs_documents WHERE tenant_id=? AND project_id=? AND doc_type='cdm'").bind(db.tenantId, p.id).all();
      for (const r of results || []) { let dd = {}; try { dd = JSON.parse(r.data || "{}"); } catch {} if ((dd.date || "") === today) { done = true; break; } }
    } catch {}
    if (done) continue;
    for (const fm of p.foremen) {
      try { await sendToUser(env, db.tenantId, fm, {
        title: "📋 Daily CDM check due",
        body: `Please complete today's CDM checklist for ${p.name}.`,
        url: "/hs-docs.html?new=cdm&project=" + encodeURIComponent(p.id) + "&site=" + encodeURIComponent(p.name),
        tag: "foreman-cdm:" + p.id,
      }); } catch {}
    }
  }
  doneMap[slotKey] = true;
  const cutoff = new Date(now.getTime() - 7 * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  const keep = {}; for (const k of Object.keys(doneMap)) if (k.slice(0, 10) >= cutoff) keep[k] = doneMap[k];
  try { await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(db.tenantId, "hs:foremancdm", JSON.stringify(keep)).run(); } catch {}
}

// One-off, self-gating backfill: re-draw every ALREADY-FILED site-form PDF
// (induction / CDM / hot works) as a crisp VECTOR PDF from its stored data,
// overwriting the same R2 object; AND remove the old project_files row so the
// form no longer appears under Project Documents / Site Documents (it lives only
// in the "Site forms & permits" card, via data.projectFile). Runs once per tenant
// (guarded by the app_config flag), then no-ops on every later tick. Bump FLAG to
// re-run after a change here.
export async function backfillSiteFormPdfs(env, tenantId = 1) {
  const FLAG = "hs:siteformpdf:v3";
  const db = tenantDB(env, tenantId);
  try { const r = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(db.tenantId, FLAG).first(); if (r && r.value === "done") return; } catch { return; }
  await ensureHsCols(db);
  let rows = [];
  try {
    const r = await db.prepare("SELECT id, doc_type, ref, status, data, created_at, created_by, project_id FROM hs_documents WHERE tenant_id=? AND doc_type IN ('induction','cdm','hotworks') AND data LIKE '%\"projectFile\"%'").bind(db.tenantId).all();
    rows = r.results || [];
  } catch { return; }
  let done = 0, unlisted = 0;
  for (const row of rows) {
    let data = {}; try { data = row.data ? JSON.parse(row.data) : {}; } catch { continue; }
    const pf = data.projectFile || {};
    const key = pf.key;
    if (!key) continue;
    try {
      const out = await buildSiteFormPdf({ doc_type: row.doc_type, ref: row.ref, status: row.status, created_at: row.created_at, created_by: row.created_by, data }, { logo: logoBytes() });
      if (out) { await env.JOB_FILES.put(key, out, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { name: (row.ref || row.doc_type) + ".pdf", by: "system (vector backfill)", at: new Date().toISOString() } }); done++; }
    } catch {}
    // Drop the Project-Documents listing for this filed form (by stored fileId or
    // by its R2 key), and clear the now-defunct fileId on the doc.
    try { await db.prepare("DELETE FROM project_files WHERE tenant_id=? AND (id=? OR r2_key=?)").bind(db.tenantId, pf.fileId || "", key).run(); unlisted++; } catch {}
    if (pf.fileId) { try { data.projectFile = { key, at: pf.at || new Date().toISOString() }; await db.prepare("UPDATE hs_documents SET data=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(data), db.tenantId, row.id).run(); } catch {} }
  }
  try { await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(db.tenantId, FLAG, "done").run(); } catch {}
  if (done || unlisted) console.log("site-form PDF backfill: redrew " + done + ", unlisted " + unlisted + " from Project Documents");
}
// Build a human reference number, per tenant.
//   induction / rams / incident : IND-0001, RA01280, INC-0001 (sequential)
//   hotworks                    : HWP-<SITECODE6>-<YYYYMMDD>-<nnn>
// Anthropic Messages API with a forced tool → structured JSON. Mirrors the
// programme AI helper; supports a PDF `document` block for scanned OCR. Fails
// soft with a plain-English message the office can act on.
async function hsAnthropicTool(env, { system, userContent, schema, toolName, maxTokens }) {
  const model = env.ANTHROPIC_MODEL || "claude-sonnet-5";
  let resp;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model, max_tokens: maxTokens || 4000, system,
        tools: [{ name: toolName, description: "Return the result.", input_schema: schema }],
        tool_choice: { type: "tool", name: toolName },
        messages: [{ role: "user", content: userContent }],
      }),
    });
  } catch { return { ok: false, code: 502, error: "Couldn't reach the AI service. Try again in a moment." }; }
  if (!resp.ok) {
    let detail = ""; try { const j = await resp.json(); detail = j?.error?.message || ""; } catch {}
    if (resp.status === 401 || resp.status === 403) return { ok: false, code: 400, error: "The AI key was rejected — check the ANTHROPIC_API_KEY secret on the worker." };
    if (resp.status === 404 && /model/i.test(detail)) return { ok: false, code: 400, error: `The AI model "${model}" isn't available on this key. Set ANTHROPIC_MODEL on the worker.` };
    return { ok: false, code: 502, error: "The AI service returned an error" + (detail ? ": " + detail : ".") };
  }
  let payload; try { payload = await resp.json(); } catch { return { ok: false, code: 502, error: "The AI service returned an unreadable response." }; }
  if (payload.stop_reason === "refusal") return { ok: false, code: 400, error: "The AI declined that request." };
  const block = Array.isArray(payload.content) ? payload.content.find(c => c.type === "tool_use" && c.name === toolName) : null;
  if (!block?.input) return { ok: false, code: 422, error: "The AI didn't return a usable result." };
  return { ok: true, input: block.input };
}

async function mintRef(db, docType, site) {
  if (docType === "hotworks") {
    const prefix = PREFIX[docType];
    const code = (site.replace(/[^A-Za-z0-9]/g, "").toUpperCase() + "SITE").slice(0, 6);
    const d = new Date();
    const ymd = d.getUTCFullYear().toString() + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCDate()).padStart(2, "0");
    const n = String(Math.floor(100 + Math.random() * 900));
    return `${prefix}-${code}-${ymd}-${n}`;
  }
  const cfg = SEQ[docType] || { prefix: PREFIX[docType] || "DOC", sep: "-", pad: 4, floor: 1 };
  // Sequential: next number after the highest existing ref for this tenant+type
  // (a manually-typed higher number feeds the sequence), floored at the start.
  const { results } = await db.prepare(
    "SELECT ref FROM hs_documents WHERE tenant_id=? AND doc_type=? AND ref IS NOT NULL"
  ).bind(db.tenantId, docType).all();
  let max = 0;
  for (const r of results || []) {
    const m = /(\d+)\s*$/.exec(String(r.ref || ""));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const next = Math.max(max + 1, cfg.floor);
  return `${cfg.prefix}${cfg.sep}${String(next).padStart(cfg.pad, "0")}`;
}
