// SLA / job scheduler — full port of the `mostlane-sla` Worker.
//
// CHANGES vs the original standalone Worker:
//   • Jobs: SLA_JOBS KV  -> D1 table `sla_jobs` (indexed cols + full JSON in `data`)
//   • Config: SLA_CONFIG KV -> D1 table `app_config` (key 'sla_config')
//   • Files: photos/signatures stay in the R2 bucket `JOB_FILES` (unchanged)
//   • Routes are namespaced under /sla/* to avoid colliding with other modules
//     in the single Worker, e.g.  /jobs -> /sla/jobs,  /config -> /sla/config.
//
// All business logic (status normalisation, SLA target/breach calc, export
// HTML, PDFShift, signatures) is preserved exactly.
//
// Required bindings (wrangler.toml): DB (d1), JOB_FILES (r2)
// Required secrets: PDFSHIFT_API_KEY
// Optional vars: MOSTLANE_LOGO_BASE64, R2_PUBLIC_BASE

import { corsHeaders } from "../lib/http.js";
import { tenantDB, resolveTenantId } from "../lib/tenantdb.js";
import { signedFileUrl, verifyFileSig } from "../lib/filesign.js";
import { trackJobTime } from "./timesheets.js";
import { permissionsFor, canSeeMoney } from "../lib/auth.js";
import { sendToUser, sendToPermission, resolveNotificationsByTag, remindPermission } from "./push.js";
import { firstTime } from "../lib/idempotency.js";
import { buildFirestopPdf } from "../lib/firestoppdf.js";
import { buildJobSheetPdf } from "../lib/jobsheetpdf.js";
import { decodePngToRgb } from "../lib/pngdecode.js";
import { WORK_TYPES, WORK_TYPE_BY_ID, LEGACY_AREA_MAP, classifyWork, workTypesPrompt } from "../lib/worktypes.js";
import { buildZip } from "../lib/zip.js";
import { logoBytes } from "../lib/logo.js";
import { pdfExtractText, certNumberFromText } from "../lib/pdftext.js";
import { onStatusTransition } from "../lib/statusemail.js";

// ── Schedule-date sanity ───────────────────────────────────────────────
// A job scheduled with a mistyped year (2006 typed for 2026, 8 Sep 2026) was
// accepted verbatim, so it sat in the DB dated twenty years ago and fell
// outside every dated view — the scheduler, the engineer's day, the live
// board. A schedule date must land within a plausible window of NOW; anything
// else is a typo and is refused with a message naming the year it got.
const SCHED_YEARS_BACK = 1, SCHED_YEARS_FWD = 3;
export function badScheduleDate(iso, label = "Scheduled date") {
  if (iso === undefined || iso === null || iso === "") return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return `${label} isn't a valid date/time.`;
  const y = new Date(t).getUTCFullYear(), now = new Date().getUTCFullYear();
  if (y < now - SCHED_YEARS_BACK || y > now + SCHED_YEARS_FWD)
    return `${label} has the year ${y} — check the date (expected ${now - SCHED_YEARS_BACK}–${now + SCHED_YEARS_FWD}).`;
  return null;
}
// Every schedule field a client can send on a job body, in one check.
export function badScheduleIn(body) {
  if (!body || typeof body !== "object") return null;
  let e = badScheduleDate(body.scheduledAt, "Scheduled start")
    || badScheduleDate(body.scheduledStart, "Scheduled start")
    || badScheduleDate(body.scheduledEnd, "Scheduled finish");
  if (e) return e;
  const sfe = body.scheduleForEngineer;
  if (sfe && typeof sfe === "object") {
    e = badScheduleDate(sfe.scheduledAt, "Engineer's start") || badScheduleDate(sfe.scheduledEnd, "Engineer's finish");
    if (e) return e;
  }
  if (body.engSchedule && typeof body.engSchedule === "object") {
    for (const [k, v] of Object.entries(body.engSchedule)) {
      if (!v || typeof v !== "object") continue;
      e = badScheduleDate(v.scheduledAt, `${k}'s start`) || badScheduleDate(v.scheduledEnd, `${k}'s finish`);
      if (e) return e;
    }
  }
  return null;
}

export async function handle(request, env, ctx, url, sess) {
  const headers = corsHeaders(env, request);
  const method = request.method.toUpperCase();
  // Tenant is taken from the verified session, or — for the PUBLIC export
  // route, which may have no session — from the request host (Tenant 1 today).
  const tenantId = sess ? sess.tenantId : await resolveTenantId(env, request);
  const db = tenantDB(env, tenantId);
  // Strip the /sla mount prefix so the routing below mirrors the original Worker.
  const subpath = url.pathname.replace(/^\/sla(?=\/|$)/, "") || "/";
  const searchParams = url.searchParams;

  /* GET/POST /sla/config */
  if (subpath === "/config") {
    if (method === "GET")  return jsonResponse(await getConfig(env, tenantId), headers);
    if (method === "POST") {
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      return jsonResponse(await setConfig(env, tenantId, await readJson(request)), headers);
    }
  }

  // POST /sla/speed-check — read the body, discard it, return 200 with the
  // received byte count. Used by engineer-job.html's "high-quality upload"
  // toggle: the client POSTs a ~500KB blob and times it. If it takes >4s
  // the toggle snaps back off, so a full-res photo isn't queued on a phone
  // that can't push it. Cheap: reads the stream and drops each chunk.
  if (subpath === "/speed-check" && method === "POST") {
    let bytes = 0;
    try {
      const reader = request.body && request.body.getReader ? request.body.getReader() : null;
      if (reader) { for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value ? value.length : 0; } }
      else { const ab = await request.arrayBuffer(); bytes = ab.byteLength; }
    } catch { /* truncated body → still returns the bytes we managed to read */ }
    return jsonResponse({ ok: true, bytes }, headers);
  }

  /* GET /sla/categories — custom job categories (any session, so every page can
     merge them into its status list). POST — replace the whole list (SLA admin). */
  // Does an engineer already have a PROJECT drip-series day on a given date? Used
  // by the editor to offer "fit the project after this job / skip that day" when
  // the office allocates a clashing job.
  if (subpath === "/series-clash" && method === "GET") {
    const engineer = searchParams.get("engineer") || "";
    const date = searchParams.get("date") || "";
    const excludeId = searchParams.get("excludeId") || "";
    if (!engineer || !date) return jsonResponse({ clash: null }, headers);
    const eid = normId(engineer);
    const all = await listJobs(env, tenantId);
    // An AUTO-placed day — a project drip SERIES day OR a "fallback"/filler day —
    // is the kind the office should be asked about when a real job clashes with it.
    const hit = all.find(j => (j.seriesId || j.fallback) && !j.seriesSkipped && j.id !== excludeId
      && j.scheduledAt && new Date(j.scheduledAt).toISOString().slice(0, 10) === date
      && assignedList(j).some(a => normId(a) === eid));
    return jsonResponse({ clash: hit ? { id: hit.id, kind: (hit.seriesId ? "series" : "fallback"), description: hit.description || "", scheduledAt: hit.scheduledAt || null, scheduledEnd: hit.scheduledEnd || null, projectId: hit.projectId || null } : null }, headers);
  }

  // Every job an engineer already has on a given day (office safeguard: warn
  // before assigning them a clashing job). Includes hidden project-series days;
  // excludes cancelled + skipped + the job being edited.
  if (subpath === "/engineer-day" && method === "GET") {
    const engineer = searchParams.get("engineer") || "";
    const date = searchParams.get("date") || "";
    const excludeId = searchParams.get("excludeId") || "";
    if (!engineer || !date) return jsonResponse({ jobs: [] }, headers);
    const eid = normId(engineer);
    const all = await listJobs(env, tenantId);
    const jobs = all.filter(j => j.id !== excludeId && j.scheduledAt
      && new Date(j.scheduledAt).toISOString().slice(0, 10) === date
      && !j.seriesSkipped
      && String(j.status || "").toLowerCase() !== "cancelled"
      && assignedList(j).some(a => normId(a) === eid))
      .map(j => ({ id: j.id, ref: j.helpdeskRef || j.id, scheduledAt: j.scheduledAt || null, status: j.status || "", series: !!j.seriesId, siteName: j.siteName || "" }))
      .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));
    return jsonResponse({ jobs }, headers);
  }

  // Per-engineer FALLBACK jobs — the auto "at least a job for tomorrow" safety
  // net. A cron warns the office (15:30 & 18:00) and, at 19:00, assigns each
  // still-empty field engineer their configured fallback for the next working day.
  if (subpath === "/fallbacks") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    if (method === "GET") {
      let projects = [];
      try {
        const { results } = await tenantDB(env, tenantId).prepare(
          "SELECT id, number, name FROM projects WHERE tenant_id IN ('1.0','1',1) AND status='live' ORDER BY name"
        ).all();
        projects = (results || []).map(p => ({ id: p.id, number: p.number, name: p.name }));
      } catch {}
      // The pool of dormant fallback jobs — the options the office picks from.
      const templates = (await listFallbackTemplates(env, tenantId)).map(j => ({
        id: j.id, ref: j.helpdeskRef || j.id, description: j.description || "",
        siteName: j.siteName || "", postcode: j.postcode || "",
        durationMinutes: j.durationMinutes || null,
        workArea: j.workArea || null,
      })).sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
      // ALL open jobs (lightweight) — the client TYPE-SEARCHES these to add one to
      // the fallback list, and resolves the config.pool ids to labels. A job that
      // already has engineer(s) — e.g. a staged site audit — gets the free engineer
      // ADDED to the SAME job on activation (shared list); a loose one is moved.
      const finishedRe = s => /complete|closed|invoiced|cancel/i.test(String(s || ""));
      const allJobs = (await listJobs(env, tenantId))
        .filter(j => !finishedRe(j.status) && !j.fallback && !j.college)
        .map(j => {
          const engs = Array.isArray(j.assignedEngineers) ? j.assignedEngineers : (j.assignedTo ? [j.assignedTo] : []);
          return { id: j.id, ref: j.helpdeskRef || j.id, siteName: j.siteName || "", description: j.description || "",
            assignedTo: engs.join(", "), audit: Array.isArray(j.auditItems) && j.auditItems.length > 0 };
        })
        .sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
      return jsonResponse({ ok: true, config: await getFallbacks(env, tenantId), projects, templates, allJobs, tomorrowOn: await tomorrowIsOn(env, tenantId) }, headers);
    }
    if (method === "POST") return jsonResponse({ ok: true, config: await setFallbacks(env, tenantId, await readJson(request)) }, headers);
  }

  // EM certificate set-numbers (per store). GET any session (Add Job reads it);
  // POST re-extracts from the compliance certs (SLA admin).
  if (subpath === "/emsets") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (method === "GET") return jsonResponse({ ok: true, sets: await getEmSets(env, tenantId) }, headers);
    if (method === "POST") {
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      return jsonResponse({ ok: true, ...(await rebuildEmSets(env, tenantId)) }, headers);
    }
  }

  if (subpath === "/categories") {
    if (method === "GET") return jsonResponse({ categories: await getCategories(env, tenantId) }, headers);
    if (method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const body = await readJson(request);
      const list = Array.isArray(body?.categories) ? body.categories : [];
      await setCategories(env, tenantId, list);
      return jsonResponse({ ok: true, categories: await getCategories(env, tenantId) }, headers);
    }
  }

  /* Areas of work — a managed list (app_config sla_work_areas) used to match a
     job's `workArea` to engineers competent in it. GET any session; POST SLA admin. */
  if (subpath === "/work-areas") {
    if (method === "GET") await migrateWorkAreasOnce(env, tenantId).catch(() => {});
    if (method === "GET") return jsonResponse({ areas: await getWorkAreas(env, tenantId) }, headers);
    if (method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const body = await readJson(request);
      const list = Array.isArray(body?.areas) ? body.areas : [];
      return jsonResponse({ ok: true, areas: await setWorkAreas(env, tenantId, list) }, headers);
    }
  }

  /* Engineer skills matrix — {username:{areaId:stars 1-5}} in app_config
     sla_eng_skills. GET any session (the scheduler weights suggestions with it);
     POST SLA admin (the rock-sheet page). */
  if (subpath === "/eng-skills") {
    if (method === "GET") await migrateWorkAreasOnce(env, tenantId).catch(() => {});
    if (method === "GET") return jsonResponse({ skills: await getEngSkills(env, tenantId), areas: await getWorkAreas(env, tenantId) }, headers);
    if (method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const body = await readJson(request);
      return jsonResponse({ ok: true, skills: await setEngSkills(env, tenantId, body?.skills || {}) }, headers);
    }
  }

  /* ═══════════ Subcontractor dispatch (Metro Rod + others) ═══════════
     The routing list for emailing a job to a subcontractor: who the order goes
     to, which job fields are included, which work areas they cover, their
     coverage bubble (base postcode/pin + radius) and whether they do
     out-of-hours (and at which priorities). GET = any office session (list +
     work areas; per-job suggestions when ?jobId=); POST = Full Access (save the
     whole list, upsert one, delete one, or import names from the PO system). */
  if (subpath === "/subcontractors") {
    if (method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      // Any OFFICE user (Full Access or staffType "office") may view + edit the
      // subcontractor settings — never a field engineer (Jamie, Oct 2026).
      if (!(await canSeeMoney(env, tenantId, sess.user.username))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      await migrateWorkAreasOnce(env, tenantId).catch(() => {});
      const cfg = await getSubconConfig(env, tenantId);
      const snd = await getSubconSenderCfg(env, tenantId);
      const out = { ok: true, list: Object.keys(cfg).map(k => cfg[k]), areas: await getWorkAreas(env, tenantId), sender: snd.from, senderVia: snd.mailbox };
      const jobId = url.searchParams.get("jobId");
      if (jobId) {
        const job = await getJob(env, tenantId, jobId);
        if (job) {
          const s = await subcontractorSuggestions(env, tenantId, job);
          out.job = { id: job.id, ref: job.helpdeskRef || "", priority: job.priority || "", areaId: s.areaId, areaName: s.areaName, hasCoords: s.hasJobCoords };
          out.suggestions = s.suggestions;
        }
      }
      return jsonResponse(out, headers);
    }
    if (method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      // Office users (Full Access or staffType "office") may edit; field engineers never.
      if (!(await canSeeMoney(env, tenantId, sess.user.username))) return jsonResponse({ error: "Office staff only" }, headers, 403);
      const b = await readJson(request);
      const cfg = await getSubconConfig(env, tenantId);
      const raw = {}; for (const k of Object.keys(cfg)) raw[k] = cfg[k];   // current (normalised) as the base
      const reply = async (saved, extra = {}) => jsonResponse({ ok: true, list: Object.keys(saved).map(k => normSubcon(saved[k], k)), ...extra }, headers);
      if (typeof b.sender === "string") {
        const m = b.sender.trim(), v = String(b.senderVia || "").trim();
        const bad = x => x && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x);
        if (bad(m) || bad(v)) return jsonResponse({ error: "That isn't an email address" }, headers, 400);
        const r = await setSubconSender(env, tenantId, m, v);
        return jsonResponse({ ok: true, sender: r.from, senderVia: r.mailbox }, headers);
      }
      if (b.importFromPO) {
        let names = [];
        try { const { listPoSubcontractorNames } = await import("./po.js"); names = await listPoSubcontractorNames(env); } catch {}
        let added = 0;
        for (const nm of names) { const k = subKey(nm); if (!raw[k]) { raw[k] = { name: nm, active: true, to: "", areas: [], fields: {} }; added++; } }
        return reply(await setSubconConfig(env, tenantId, raw), { imported: added });
      }
      if (b.delete) { delete raw[String(b.delete)]; return reply(await setSubconConfig(env, tenantId, raw)); }
      if (b.sub && b.sub.name) { const s = b.sub; const k = String(s.key || subKey(s.name)).trim() || ("sub" + Date.now()); raw[k] = s; return reply(await setSubconConfig(env, tenantId, raw), { key: k }); }
      if (Array.isArray(b.list)) { const m = {}; for (const s of b.list) { const k = String(s.key || subKey(s.name || "")).trim(); if (k && s.name) m[k] = s; } return reply(await setSubconConfig(env, tenantId, m)); }
      return jsonResponse({ error: "Nothing to save" }, headers, 400);
    }
  }

  /* AI: suggest a job's area of work from its description (office confirms).
     Cheap (~0.1p) but capped + metered. Any logged-in session may call it
     (add-job / the editor are already permission-gated pages). */
  if (subpath === "/infer-work-area" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const b = await readJson(request);
    // Free first: the shared classifier. Only a CONFIDENT keyword match (Concerto's own
    // tag, or a strong specific phrase with a clear winner) skips the AI.
    { const desc = String(b.description || "");
      const k = classifyWork(desc);
      if (k && (k.source === "concerto" || (k.score >= 8 && (!k.alts[0] || k.score >= k.alts[0].score + 4)))) {
        const hit = inferAreaKw(desc, await getWorkAreas(env, tenantId));
        if (hit) return jsonResponse({ ok: true, areaId: hit.id, name: hit.name, confidence: "high", source: k.source }, headers);
      } }
    const cap = await aiCapCheck(env, tenantId);
    if (cap.capped) return jsonResponse({ ok: false, capped: true, error: `Daily AI limit reached (${cap.cap}). Pick the work area manually, or raise the limit in the scheduler AI-usage panel.` }, headers, 200);
    const r = await inferWorkArea(env, tenantId, b.description || "");
    if (r.ok && (r.areaId || r.name)) ctx?.waitUntil(bumpAiUsage(env, tenantId, "infer-work-area"));
    return jsonResponse(r, headers);
  }

  /* AI usage meter + soft daily cap (SLA admin). */
  if (subpath === "/ai-usage") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    if (method === "GET") return jsonResponse(await getAiUsage(env, tenantId), headers);
    if (method === "POST") {
      const b = await readJson(request);
      if (b.dailyCap !== undefined) {
        const n = Math.max(0, parseInt(b.dailyCap, 10) || 0);
        const db = tenantDB(env, tenantId);
        await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,'ai_daily_cap',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, String(n)).run();
      }
      return jsonResponse(await getAiUsage(env, tenantId), headers);
    }
  }

  /* ═══════════════ Firestopping (RIA form) ═══════════════
     A firestopping job produces a "Record of Installation Activities" PDF from
     the engineer's per-seal photos + a signed declaration, bundled with the
     product spec sheets for the materials used. Only shown on jobs ticked
     "firestopping". Config + material presets live in app_config; the record
     lives on job.firestop; photos + spec docs in R2. */
  if (subpath.startsWith("/firestop")) {
    const r2Bytes = async (key) => { try { const o = await env.JOB_FILES.get(key); return o ? new Uint8Array(await o.arrayBuffer()) : null; } catch { return null; } };
    const safeName = s => String(s || "file").replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 90);
    const padRef = n => "0".repeat(Math.max(0, 5 - String(n).length)) + n;
    const padRef2 = n => String(n).padStart(2, "0");

    // Config: company / seal category / declaration / next sequential number.
    if (subpath === "/firestop/config") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (method === "GET") return jsonResponse(await getFsConfig(env, tenantId), headers);
      if (method === "POST") {
        if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
        const b = await readJson(request);
        const cfg = await getFsConfig(env, tenantId);
        if (b.company !== undefined) cfg.company = String(b.company).slice(0, 120);
        if (b.sealCategory !== undefined) cfg.sealCategory = String(b.sealCategory).slice(0, 200);
        if (b.declaration !== undefined) cfg.declaration = String(b.declaration).slice(0, 1200);
        if (b.nextRef !== undefined && b.nextRef !== "") cfg.nextRef = Math.max(1, parseInt(b.nextRef, 10) || 1);
        await saveFsConfig(env, tenantId, cfg);
        return jsonResponse({ ok: true, config: cfg }, headers);
      }
    }

    // Material presets (products) + their uploaded spec documents.
    if (subpath === "/firestop/materials") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (method === "GET") {
        const mats = await getFsMaterials(env, tenantId);
        const out = await Promise.all(mats.map(async m => ({
          id: m.id, manufacturer: m.manufacturer, name: m.name, category: m.category || "",
          docs: await Promise.all((m.docs || []).map(async d => ({
            id: d.id, name: d.name,
            url: await signedFileUrl(env, url.origin, "/sla/firestop/spec-file", d.key, 86400),
          }))),
        })));
        return jsonResponse({ materials: out }, headers);
      }
      if (method === "POST") {
        if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
        const b = await readJson(request);
        let mats = await getFsMaterials(env, tenantId);
        if (b.delete && b.id) {
          const m = mats.find(x => x.id === b.id);
          if (m) for (const d of m.docs || []) { try { await env.JOB_FILES.delete(d.key); } catch {} }
          mats = mats.filter(x => x.id !== b.id);
        } else {
          const id = b.id || ("fsm-" + crypto.randomUUID().slice(0, 8));
          const ex = mats.find(x => x.id === id);
          const fields = { manufacturer: String(b.manufacturer || "").slice(0, 120), name: String(b.name || "").slice(0, 160), category: String(b.category || "").slice(0, 120) };
          if (!fields.manufacturer && !fields.name) return jsonResponse({ error: "manufacturer or name required" }, headers, 400);
          if (ex) Object.assign(ex, fields); else mats.push({ id, ...fields, docs: [] });
        }
        await saveFsMaterials(env, tenantId, mats);
        return jsonResponse({ ok: true }, headers);
      }
    }

    if (subpath === "/firestop/material-doc" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const form = await request.formData();
      const file = form.get("file"); const pid = String(form.get("productId") || "");
      if (!file || !pid) return jsonResponse({ error: "file and productId required" }, headers, 400);
      const mats = await getFsMaterials(env, tenantId);
      const m = mats.find(x => x.id === pid);
      if (!m) return jsonResponse({ error: "Product not found" }, headers, 404);
      const key = `firestopspec/${tenantId}/${pid}/${Date.now()}-${safeName(file.name)}`;
      await env.JOB_FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || "application/octet-stream" } });
      m.docs = m.docs || [];
      m.docs.push({ id: "doc-" + crypto.randomUUID().slice(0, 8), name: file.name || safeName(file.name), key });
      await saveFsMaterials(env, tenantId, mats);
      return jsonResponse({ ok: true }, headers);
    }
    if (subpath === "/firestop/material-doc-delete" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const mats = await getFsMaterials(env, tenantId);
      const m = mats.find(x => x.id === b.productId);
      if (m) { const d = (m.docs || []).find(x => x.id === b.docId); if (d) { try { await env.JOB_FILES.delete(d.key); } catch {} m.docs = m.docs.filter(x => x.id !== b.docId); await saveFsMaterials(env, tenantId, mats); } }
      return jsonResponse({ ok: true }, headers);
    }

    // Stream a spec doc / a seal photo (session OR signed link).
    if (subpath === "/firestop/spec-file" || subpath === "/firestop/photo-file") {
      const key = searchParams.get("key") || "";
      // Only ever serve firestop files — never an arbitrary bucket key.
      if (!(key.startsWith("firestop/") || key.startsWith("firestopspec/"))) return jsonResponse({ error: "Bad key" }, headers, 400);
      if (!sess && !(await verifyFileSig(env, key, searchParams))) return jsonResponse({ error: "Link expired or invalid" }, headers, 403);
      const obj = await env.JOB_FILES.get(key);
      if (!obj) return new Response("Not found", { status: 404, headers });
      const h = new Headers(headers); obj.writeHttpMetadata(h); h.set("Cache-Control", "private, max-age=300");
      return new Response(obj.body, { status: 200, headers: h });
    }

    // The job's firestop record (+ header defaults + presets for the form).
    if (subpath === "/firestop/record") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const jobId = method === "GET" ? searchParams.get("jobId") : null;
      if (method === "GET") {
        const job = await getJob(env, tenantId, jobId);
        if (!job) return jsonResponse({ error: "Job not found" }, headers, 404);
        const cfg = await getFsConfig(env, tenantId);
        const rec = job.firestop || {};
        // Re-sign every photo URL from its stored key — the URL saved on the
        // record at UPLOAD time is only valid 24h, so a record opened later
        // (office review, PDF, next day) showed broken thumbnails. Always hand
        // back fresh signed URLs.
        try {
          const fresh = async (arr) => Promise.all((arr || []).map(async p => (
            (p && p.key) ? { ...p, url: await signedFileUrl(env, url.origin, "/sla/firestop/photo-file", p.key, 86400) } : p
          )));
          for (const s of (rec.seals || [])) {
            if (!s) continue;
            s.beforePhotos = await fresh(s.beforePhotos);
            s.afterPhotos = await fresh(s.afterPhotos);
          }
        } catch {}
        // Sensible header defaults the engineer can override.
        const installer = rec.installer || (job.assignedTo || (sess.user && sess.user.username) || "");
        const siteAddress = rec.siteAddress || [job.siteName, job.address, job.postcode].filter(Boolean).join(", ") || job.siteName || "";
        const now = new Date();
        const dflt = {
          company: cfg.company, sealCategory: cfg.sealCategory, declaration: cfg.declaration,
          installer, siteAddress, dateOfIssue: `${padRef2(now.getUTCDate())}/${padRef2(now.getUTCMonth() + 1)}/${now.getUTCFullYear()}`,
          nextRef: padRef(cfg.nextRef),
        };
        return jsonResponse({ record: rec, defaults: dflt, firestopping: !!job.firestopping }, headers);
      }
      if (method === "POST") {
        const b = await readJson(request);
        const job = await getJob(env, tenantId, b.jobId);
        if (!job) return jsonResponse({ error: "Job not found" }, headers, 404);
        const rec = (b.record && typeof b.record === "object") ? b.record : {};
        // Assign the next sequential RIA number on first save if none typed.
        if (!String(rec.ref || "").trim()) {
          const cfg = await getFsConfig(env, tenantId);
          rec.ref = padRef(cfg.nextRef);
          cfg.nextRef = (parseInt(cfg.nextRef, 10) || 1) + 1;
          await saveFsConfig(env, tenantId, cfg);
        }
        job.firestop = rec;
        job.updatedAt = new Date().toISOString();
        await saveJob(env, tenantId, job);
        return jsonResponse({ ok: true, record: rec }, headers);
      }
    }

    // Upload / delete a seal photo (or the signature, sealId "_sig").
    if (subpath === "/firestop/photo" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const form = await request.formData();
      const file = form.get("file");
      const jobId = String(form.get("jobId") || ""); const sealId = String(form.get("sealId") || "s").replace(/[^\w-]/g, "");
      const stage = String(form.get("stage") || "before").replace(/[^\w-]/g, "");
      if (!file || !jobId) return jsonResponse({ error: "file and jobId required" }, headers, 400);
      const key = `firestop/${tenantId}/${jobId}/${sealId}/${stage}-${Date.now()}.jpg`;
      await env.JOB_FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || "image/jpeg" } });
      return jsonResponse({ ok: true, key, url: await signedFileUrl(env, url.origin, "/sla/firestop/photo-file", key, 86400) }, headers);
    }
    if (subpath === "/firestop/photo-delete" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const b = await readJson(request);
      const key = String(b.key || "");
      if (key.startsWith(`firestop/${tenantId}/`)) { try { await env.JOB_FILES.delete(key); } catch {} }
      return jsonResponse({ ok: true }, headers);
    }

    // Build the completed RIA PDF (used by /pdf and inside /bundle).
    const buildJobPdf = async (job) => {
      const rec = job.firestop || {};
      const seals = await Promise.all((rec.seals || []).map(async s => ({
        sealRef: s.sealRef || rec.ref, date: s.date, by: s.by, location: s.location, aperture: s.aperture,
        frp: s.frp, manufacturer: s.manufacturer, componentName: s.componentName, comments: s.comments,
        beforePhotos: (await Promise.all((s.beforePhotos || []).map(p => r2Bytes(p && p.key ? p.key : p)))).filter(Boolean),
        afterPhotos: (await Promise.all((s.afterPhotos || []).map(p => r2Bytes(p && p.key ? p.key : p)))).filter(Boolean),
      })));
      const signature = rec.signatureKey ? await r2Bytes(rec.signatureKey) : null;
      let logo = null; try { logo = logoBytes(); } catch {}
      return buildFirestopPdf({
        ref: rec.ref, dateOfIssue: rec.dateOfIssue, company: rec.company, installer: rec.installer,
        siteAddress: rec.siteAddress, sealCategory: rec.sealCategory, declaration: rec.declaration,
        signature, seals,
      }, { logo });
    };

    if (subpath === "/firestop/pdf" && method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const job = await getJob(env, tenantId, searchParams.get("jobId"));
      if (!job) return jsonResponse({ error: "Job not found" }, headers, 404);
      const pdf = await buildJobPdf(job);
      const fn = `RIA form ${(job.firestop && job.firestop.ref) || job.helpdeskRef || job.id}.pdf`;
      return new Response(pdf.buffer, { status: 200, headers: { ...headers, "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${fn.replace(/[^\w.\- ]+/g, "_")}"`, "Cache-Control": "no-store" } });
    }

    if (subpath === "/firestop/bundle" && method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const job = await getJob(env, tenantId, searchParams.get("jobId"));
      if (!job) return jsonResponse({ error: "Job not found" }, headers, 404);
      const rec = job.firestop || {};
      const pdf = await buildJobPdf(job);
      const refName = (rec.ref || job.helpdeskRef || job.id);
      const files = [{ name: `RIA form ${safeName(refName)}.pdf`, data: pdf }];
      // Product specification subfolder: every preset product used on the job.
      const mats = await getFsMaterials(env, tenantId);
      const usedIds = new Set();
      (rec.seals || []).forEach(s => (s.productIds || []).forEach(id => usedIds.add(id)));
      const seen = new Set();
      for (const id of usedIds) {
        const m = mats.find(x => x.id === id); if (!m) continue;
        for (const d of m.docs || []) {
          if (seen.has(d.key)) continue; seen.add(d.key);
          const bytes = await r2Bytes(d.key); if (!bytes) continue;
          files.push({ name: `Product specification/${safeName([m.manufacturer, m.name].filter(Boolean).join(" "))} - ${safeName(d.name)}`, data: bytes });
        }
      }
      const zip = buildZip(files);
      const zn = `Firestopping ${safeName(refName)}.zip`;
      return new Response(zip.buffer, { status: 200, headers: { ...headers, "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${zn.replace(/[^\w.\- ]+/g, "_")}"`, "Cache-Control": "no-store" } });
    }

    return jsonResponse({ error: "Unknown firestop route" }, headers, 404);
  }

  /* GET /sla/sheet-config — which fields appear on the Job Sheet's Mostlane vs
     Client copies (global, not per-job). Any session may read (job-pdf.html
     needs it); SLA admin may replace it. */
  if (subpath === "/sheet-config") {
    if (method === "GET") return jsonResponse({ fields: await getSheetConfig(env, tenantId) }, headers);
    if (method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const body = await readJson(request);
      return jsonResponse({ ok: true, fields: await setSheetConfig(env, tenantId, (body && body.fields) || body) }, headers);
    }
  }

  /* POST /sla/categories/delete — remove a category. Any jobs still in it are
     first moved to `moveTo` (a built-in status or another category), so nothing
     is orphaned. {name, moveTo}. */
  if (subpath === "/categories/delete" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const body = await readJson(request);
    const name = String(body?.name || "").trim();
    if (name.toLowerCase() === SUBCON_STATUS.toLowerCase()) return jsonResponse({ error: "“" + SUBCON_STATUS + "” is built in and can't be removed (you can change its colour)." }, headers, 400);
    const moveTo = String(body?.moveTo || "Pending").trim() || "Pending";
    if (!name) return jsonResponse({ error: "name required" }, headers, 400);
    const who = (sess.user && sess.user.username) || "system";
    const now = new Date().toISOString();
    const jobs = await listJobs(env, tenantId);
    let moved = 0;
    for (const job of jobs) {
      if (String(job.status || "").toLowerCase() !== name.toLowerCase()) continue;
      job.status = moveTo;
      job.statusHistory = Array.isArray(job.statusHistory) ? job.statusHistory : [];
      job.statusHistory.push({ status: moveTo, at: now, by: who });
      if (moveTo === "Closed Jobs" && !job.closedAt) job.closedAt = now;
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      moved++;
    }
    const cats = (await getCategories(env, tenantId)).filter(c => c.name.toLowerCase() !== name.toLowerCase());
    await setCategories(env, tenantId, cats);
    return jsonResponse({ ok: true, moved, categories: cats }, headers);
  }

  /* GET /sla/holds/pending — jobs an engineer has parked "On Hold" that are
     waiting for an admin to approve. Feeds the Inbox approval queue. */
  if (subpath === "/holds/pending" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const jobs = await listJobs(env, tenantId);
    const holds = jobs
      .filter(j => j.hold && j.hold.approval && j.hold.approval.state === "pending")
      .map(j => ({
        id: j.id, ref: j.helpdeskRef || j.id, site: j.siteName || j.siteCode || "",
        reason: (j.hold && j.hold.reason) || "", needs: (j.hold && j.hold.needs) || "",
        requestedBy: j.hold.approval.requestedBy || "", requestedAt: j.hold.approval.requestedAt || ""
      }))
      .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
    return jsonResponse({ ok: true, holds }, headers);
  }

  /* GET /sla/safety/open — jobs an engineer flagged "can't proceed safely",
     waiting for the office to action. Feeds the Inbox safety queue. */
  if (subpath === "/safety/open" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const jobs = await listJobs(env, tenantId);
    const flags = jobs
      .filter(j => j.raBlock && j.raBlock.state === "open")
      .map(j => ({
        id: j.id, ref: j.helpdeskRef || j.id, site: j.siteName || j.siteCode || "",
        reason: j.raBlock.reason || "", items: j.raBlock.items || [], by: j.raBlock.by || "", at: j.raBlock.at || ""
      }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return jsonResponse({ ok: true, flags }, headers);
  }

  /* POST /sla/inbound — machine-to-machine job intake (the Zapier email
     parser). PUBLIC route (no portal session): guarded by the JOBS_INBOUND_TOKEN
     secret sent as "Authorization: Bearer <token>". Same create/update logic as
     the office's add-job (upserts by reference — a re-sent email updates rather
     than duplicates), with zap-friendly slack on priority/date formats. */
  // GET /sla/inbound — connection self-check (no secret leaked): says whether a
  // token is configured and gives an 8-char fingerprint of it, so a mismatch
  // between the dashboard secret and the sender's token is diagnosable.
  if (subpath === "/inbound" && method === "GET") {
    const secret = (env.JOBS_INBOUND_TOKEN || "").trim().replace(/^Bearer\s+/i, "").trim();
    let fp = null;
    if (secret) {
      const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
      fp = [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 8);
    }
    return jsonResponse({ ok: true, configured: !!secret, tokenFingerprint: fp,
      use: "POST JSON with header Authorization: Bearer <token>" }, headers);
  }

  if (subpath === "/inbound" && method === "POST") {
    // Tolerate the two classic dashboard paste slips: stray whitespace/newline
    // around the secret, and the word "Bearer " pasted into the secret box.
    const secret = (env.JOBS_INBOUND_TOKEN || "").trim().replace(/^Bearer\s+/i, "").trim();
    if (!secret) return jsonResponse({ ok: false, error: "Inbound jobs aren't configured (JOBS_INBOUND_TOKEN missing)" }, headers, 503);
    const tok = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    let diff = tok.length === secret.length ? 0 : 1;
    for (let i = 0; i < Math.min(tok.length, secret.length); i++) diff |= tok.charCodeAt(i) ^ secret.charCodeAt(i);
    if (diff !== 0) return jsonResponse({ ok: false, error: "Bad token" }, headers, 401);

    const b = await readJson(request);
    // ── action:"cancel" — the client cancelled a job (Concerto "Cancelled Job" /
    // "Quote … Cancel request" emails). Finds the incident's job(s) and marks the
    // OPEN one Cancelled with a timestamp + the client's reason; a job we've
    // already finished only gets the cancellation NOTED on it (never un-completed).
    if (b && String(b.action || "").toLowerCase() === "cancel") {
      const r = await cancelIncidentJobs(env, tenantId, ctx, b);
      return jsonResponse(r, headers, r.ok ? 200 : (r.notFound ? 404 : 400));
    }
    // ── action:"note" — a store's note/photo/document on an EXISTING incident
    // (Concerto "add a note" / "additional information"). Appends it to the job's
    // card (events timeline); NEVER creates or re-opens a job. 404 if we hold none.
    if (b && String(b.action || "").toLowerCase() === "note") {
      const r = await appendIncidentNote(env, tenantId, b);
      return jsonResponse(r, headers, r.ok ? 200 : (r.notFound ? 404 : 400));
    }
    if (!b || (!String(b.reference || "").trim() && !String(b.description || "").trim()))
      return jsonResponse({ ok: false, error: "reference or description required" }, headers, 400);

    // Forgiving inputs: "P1" / "1" / "priority 2" → "Priority N"; only pass a
    // raisedAt the Date parser actually accepts (else it defaults to now).
    const pm = /^p(?:riority)?\s*[.:-]?\s*([1-4])$/i.exec(String(b.priority || "").trim());
    const priority = pm ? `Priority ${pm[1]}` : (PRIORITY_SET.has(b.priority) ? b.priority : undefined);
    const raisedAt = b.raisedAt && Number.isFinite(Date.parse(b.raisedAt)) ? new Date(b.raisedAt).toISOString() : undefined;

    // Email parsers can smuggle invisible characters (\r, tabs, zero-width
    // spaces) into the reference — and the reference becomes the job id, so
    // scrub them and collapse whitespace runs. Visible characters are kept.
    const cleanRef = String(b.reference || "")
      .replace(/[\u0000-\u001F\u007F\u00A0\u200B-\u200D\uFEFF]/g, " ")
      .replace(/\s+/g, " ").trim();
    const payload = {
      reference: cleanRef || undefined,
      dedupeByRef: true,   // machine intake: a re-sent email UPDATES the same job (dedupe by reference)
      description: String(b.description || "").trim() || undefined,
      priority, raisedAt,
      status: b.status || undefined,
      siteCode: b.siteCode != null ? String(b.siteCode).trim() : undefined,
      siteName: b.siteName || undefined,
      address: b.address || undefined,
      postcode: b.postcode || undefined,
      telephone: b.telephone || undefined,
      storeType: b.storeType || undefined,
      originator: b.originator || "zapier",
      originatorEmail: b.originatorEmail || undefined,
      assignedTo: b.assignedTo || undefined,
      assignedEngineers: Array.isArray(b.assignedEngineers) ? b.assignedEngineers.filter(Boolean) : undefined,
      scheduledAt: b.scheduledAt && Number.isFinite(Date.parse(b.scheduledAt)) ? new Date(b.scheduledAt).toISOString() : undefined,
      durationMinutes: b.durationMinutes || undefined,
      changedBy: "zapier"
    };
    // ── The SAME INCIDENT again (Concerto re-assigns / re-opens an incident) ──
    // Jobs from this path are keyed by reference, so a repeat used to either
    // silently REWRITE a finished job (same reference back again — a re-opened
    // incident) or create an unrelated second job ("00028541/2" after we attended
    // "00028541/1", quoted, and the client ordered the works). Now: a repeat of an
    // OPEN job still updates it; a repeat of a FINISHED job, or a new suffix of an
    // incident we already hold, becomes a NEW VISIT linked to the earlier job
    // (revisitOf / visitGroupId — the same chain the office 🔁 Re-visit makes), so
    // the board shows the ×N badge and the history is in one place.
    let before = null, sameIncident = null;
    try { sameIncident = await matchSameIncident(env, tenantId, payload.reference); } catch {}
    if (sameIncident && sameIncident.open && sameIncident.otherForm) {
      // The other intake path (zap ↔ email) already made this job — keep it exactly
      // as it is (the office may have triaged/assigned it already); never rewrite.
      const j = sameIncident.open;
      return jsonResponse({ ok: true, created: false, alreadyHave: true, id: j.id, reference: j.helpdeskRef, status: j.status, priority: j.priority, targetAt: j.targetAt }, headers, 200);
    }
    if (sameIncident && sameIncident.open) {
      payload.id = sameIncident.open.id;                 // genuine re-send → update the open job
      before = sameIncident.open;
    } else if (sameIncident && sameIncident.prev) {
      const prev = sameIncident.prev;
      payload.id = crypto.randomUUID();                   // a fresh visit, never an overwrite
      delete payload.dedupeByRef;
      payload.revisitOf = prev.id;
      payload.visitGroupId = prev.visitGroupId || prev.id;
      const when = String(prev.closedAt || prev.updatedAt || prev.createdAt || "").slice(0, 10);
      const why = sameIncident.kind === "reopened"
        ? `↩ Same incident sent again by the client — previous visit ${prev.helpdeskRef || prev.id} was ${prev.status}${when ? " (" + when + ")" : ""}.`
        : `↩ Re-assigned incident — follows our earlier visit ${prev.helpdeskRef || prev.id} (${prev.status}${when ? ", " + when : ""}); usually the ordered works after a quote.`;
      payload.description = [payload.description || "", why].filter(Boolean).join("\n\n");
    } else if (!sameIncident) {
      before = payload.reference ? await d1Retry(() => getJob(env, tenantId, payload.reference)) : null;
    }
    const beforeId = payload.reference;
    // Auto-assign a NEW incoming job to the engineer set in SLA Settings, when the
    // sender (Zap) didn't set one — so P1s (or all, per config) land on someone
    // automatically without a Zap step. Only on first intake; a re-sent email
    // updating an existing job never re-assigns (the office may have moved it).
    if (!before && !payload.assignedTo && !(payload.assignedEngineers && payload.assignedEngineers.length)) {
      const ia = await getInboundAssign(env, tenantId);
      const eng = inboundEngineerFor(ia, priority);
      if (eng) {
        payload.assignedTo = eng;
        payload.assignedEngineers = [eng];
        // Auto-assigned reactive jobs land on the engineer's day NOW (today, the
        // current time) so they surface immediately — not left in "needs scheduling".
        if (!payload.scheduledAt) {
          const dur = Number(payload.durationMinutes) > 0 ? Number(payload.durationMinutes) : 60;
          payload.scheduledAt = new Date().toISOString();
          if (!payload.scheduledEnd) payload.scheduledEnd = new Date(Date.now() + dur * 60000).toISOString();
        }
        payload.status = "Scheduled";
      }
    }
    // New Concerto/Co-op reactive jobs land in the "Co-op Pending" triage bucket
    // (Jamie's rule) rather than plain Pending — unless the sender set a status,
    // the job was just auto-assigned/scheduled above, or it's a Chapplins job.
    if (!before && !payload.status && !(payload.assignedEngineers && payload.assignedEngineers.length)
        && String(payload.storeType || "").toLowerCase() !== "chapplins") {
      payload.status = "Co-op Pending";
    }
    let job = await d1Retry(() => createOrUpdateJobFromPayload(env, tenantId, payload));
    // 🚿 A NEW drainage job → tell the office it's a possible Metro Rod job (the
    // portal's replacement for the drainage Zap's "Send to MetroRod" email).
    if (!before && isDrainageJob(job) && !job.subcontract) {
      ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
        title: "🚿 Possible Metro Rod job",
        body: `${job.helpdeskRef || job.id} — ${job.siteName || job.siteCode || ""}: ${String(job.description || "").slice(0, 110)}`,
        url: "/job-view.html?jobId=" + encodeURIComponent(job.id), tag: "drain:" + job.id, actionable: true
      }, null, { officeOnly: true }).catch(() => {}));
    }
    // 🌙 Out-of-hours → suggest a subcontractor. A reactive job that arrives OOH
    // and matches a subcontractor who does out-of-hours at this priority AND covers
    // the site (work area + coverage bubble) → push the office a one-tap suggestion
    // (never auto-sends). The drainage push above already handles Metro Rod on a
    // drainage job, so skip that duplicate here.
    if (!before && !job.subcontract && isOutOfHoursLondon()
        && !(job.emTest || job.pat || job.pumpMaintenance || job.elecTest || job.firestopping || job.fleetRenewal) && !jobIsProject(job)) {
      ctx?.waitUntil((async () => {
        try {
          const s = await subcontractorSuggestions(env, tenantId, job);
          const hits = s.suggestions.filter(x => x.oohThisPriority && x.inCoverage && x.matchArea && !(x.key === "metrorod" && isDrainageJob(job))).slice(0, 2);
          for (const h of hits) {
            await sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
              title: "🌙 Out-of-hours — suggest " + h.name,
              body: `${job.priority || "Job"} at ${job.siteName || job.siteCode || ""}${s.areaName ? " (" + s.areaName + ")" : ""}: ${String(job.description || "").slice(0, 90)} — tap to send to ${h.name}.`,
              url: "/job-view.html?jobId=" + encodeURIComponent(job.id), tag: "subcon-ooh:" + h.key + ":" + job.id, actionable: true
            }, null, { officeOnly: true });
          }
        } catch {}
      })());
    }
    if (!before) ctx?.waitUntil(estimateNewJobDuration(env, tenantId, job));
    if (payload.visitGroupId) { try { await stampVisitGroup(env, tenantId, payload.visitGroupId); } catch (e) { console.error("stampVisitGroup:", e && e.message); } }
    // A client order for this reference may already be waiting → stamp its value on.
    try { if (await applyOrderToJob(env, tenantId, job)) job = (await getJob(env, tenantId, job.id)) || job; } catch {}
    // reconcileRelease is the single per-engineer push path (it pushes each newly
    // assigned / newly-visible engineer, so notifyNewlyAssigned is no longer needed).
    ctx?.waitUntil(reconcileRelease(env, tenantId, job).catch(() => {}));
    const linked = sameIncident && sameIncident.prev && !sameIncident.open ? sameIncident : null;
    return jsonResponse({ ok: true, created: !before, id: job.id, reference: job.helpdeskRef, status: job.status, priority: job.priority, targetAt: job.targetAt,
      ...(linked ? { linkedVisit: true, visitKind: linked.kind, previousRef: linked.prev.helpdeskRef || "", previousId: linked.prev.id, previousStatus: linked.prev.status, visitGroupId: payload.visitGroupId } : {}) }, headers, before ? 200 : 201);

    /* fallthrough guard (never reached) */
  }
  /* GET/POST /sla/inbound-assign — the SLA-Settings control for auto-assigning
     incoming jobs to an engineer (optionally only certain priorities). SLA admin. */
  if (subpath === "/inbound-assign" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "SLA admins only." }, headers, 403);
    const cfg = await getInboundAssign(env, tenantId);
    return jsonResponse({
      ok: true,
      engineer: (cfg && cfg.engineer) || "",
      priorities: (cfg && cfg.priorities) || [],
      mode: (cfg && cfg.mode) || "always",
      windows: (cfg && Array.isArray(cfg.windows)) ? cfg.windows : []
    }, headers);
  }
  if (subpath === "/inbound-assign" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "SLA admins only." }, headers, 403);
    const b = await readJson(request);
    const engineer = String(b.engineer || "").trim();
    const priorities = Array.isArray(b.priorities) ? b.priorities.filter(p => PRIORITY_SET.has(p)) : [];
    const mode = b.mode === "windows" ? "windows" : "always";
    const windows = (mode === "windows" && Array.isArray(b.windows)) ? b.windows.map(w => ({
      days: Array.isArray(w.days) ? [...new Set(w.days.map(Number).filter(d => d >= 0 && d <= 6))] : [],
      from: String(w.from || "").slice(0, 5),
      to: String(w.to || "").slice(0, 5),
      engineer: String(w.engineer || "").trim()
    })).filter(w => w.days.length && /^\d{1,2}:\d{2}$/.test(w.from) && /^\d{1,2}:\d{2}$/.test(w.to)).slice(0, 40) : [];
    const cfg = { engineer, priorities, mode, windows };
    try { await tenantDB(env, tenantId).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, "sla:inboundAssign:" + tenantId, JSON.stringify(cfg)).run(); } catch {}
    return jsonResponse({ ok: true, ...cfg }, headers);
  }

  /* POST /sla/jobs */
  if (subpath === "/jobs" && method === "POST") {
    // Office only: this upserts by id/reference, so an engineer session could
    // otherwise overwrite any job. Engineers change jobs via PATCH (scoped
    // below); machine intake uses /sla/inbound.
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const payload = await readJson(request);
    { const bad = badScheduleIn(payload); if (bad) return jsonResponse({ error: bad }, headers, 400); }
    const beforeId = payload.id || payload.reference;
    const before = beforeId ? await d1Retry(() => getJob(env, tenantId, beforeId)) : null;
    const job = await d1Retry(() => createOrUpdateJobFromPayload(env, tenantId, payload));
    ctx?.waitUntil(reconcileRelease(env, tenantId, job).catch(() => {}));
    return jsonResponse(decorateJobWithLiveSla(job), headers, 201);
  }

  /* GET /sla/jobs (with filters) */
  if (subpath === "/jobs" && method === "GET") {
    // College days are place-holders for the SCHEDULER (it asks with ?college=1).
    // The job board, the home page counts and every other reader of this list
    // never get them — they are not client jobs.
    const wantCollege = searchParams.get("college") === "1";
    const allList = (await listJobs(env, tenantId)).filter(j => wantCollege || !j.college);
    // releaseView.hidden = the engineer can't see it RIGHT NOW (gated time not
    // reached / queued behind an earlier job / skipped) — the office 🙈 marker.
    let jobs = allList.map(j => {
      const d = decorateJobWithLiveSla(j);
      if (d.releaseView) d.releaseView.hidden = !releaseVisibleNow(j, allList);
      return d;
    });
    if (!(sess && await canSeeMoney(env, tenantId, sess.user.username))) jobs = jobs.map(stripMoney);
    // The whole board is for the office. Any other login (an engineer's) is sent
    // only its own jobs that have been released to it — the same set the engineer's
    // job list shows — so a job held back until 5pm, or somebody else's day, can't
    // be read by asking for the list directly.
    if (!(await canSeeBoard(env, tenantId, sess))) {
      const me = normId(sess && sess.user && sess.user.username);
      const mine = new Set(allList
        .filter(j => assignedList(j).some(a => normId(a) === me) && releaseVisibleNowFor(j, me, allList))
        .map(j => j.id));
      jobs = jobs.filter(j => mine.has(j.id));
    }
    // AI estimate for jobs with no set length — shown as "est.", never saved on the job.
    { const est = await loadAiDurCache(env, tenantId);
      jobs = jobs.map(j => (!(Number(j.durationMinutes) > 0) && est[j.id] != null) ? { ...j, estMinutes: est[j.id] } : j); }
    const statusFilter = searchParams.get("status");
    const priorityFilter = searchParams.get("priority");
    const overdueFilter = searchParams.get("overdue");
    const siteCodeFilter = searchParams.get("siteCode");
    if (statusFilter) {
      const catNames = (await getCategories(env, tenantId)).map(c => c.name);
      const s = normalizeStatus(statusFilter, catNames).toLowerCase();
      jobs = jobs.filter(j => j.status.toLowerCase() === s);
    }
    if (priorityFilter) jobs = jobs.filter(j => j.priority === priorityFilter);
    if (siteCodeFilter) jobs = jobs.filter(j => (j.siteCode || "") === siteCodeFilter);
    if (overdueFilter === "true") jobs = jobs.filter(j => j.sla?.state === "BREACHED");
    // Slim board payload (?board=1): drop the heavy evidence/history blobs the
    // board never renders. riskAssessment alone is ~80% of the full response
    // (base64 RA photos/signatures), so a full board of ~1000 jobs is ~12 MB —
    // which both slows the fetch AND silently blows the localStorage quota the
    // sla-main "instant paint" cache relies on (so it stopped painting as the
    // board grew). These fields aren't read to view OR edit from the board: the
    // editor builds its PATCH from form fields and the server merges into the
    // full stored job. Cuts ~12 MB → ~1.5 MB for 1000 jobs.
    if (searchParams.get("board") === "1") {
      const STRIP = ["riskAssessment", "firestop", "signature", "remedials", "auditItems", "statusHistory", "events"];
      jobs = jobs.map(j => { const o = { ...j }; for (const k of STRIP) delete o[k]; return o; });
    }
    return jsonResponse(jobs, headers);
  }

  /* PUBLIC (signed) stream of an imported archive file — the <img>/links on the
     Job Archive page point here. In PUBLIC_ROUTES; sig-verified in-handler.
     MUST precede the admin `/archive` block (this path also startsWith /archive). */
  if (subpath === "/archive-file" && method === "GET") {
    const key = searchParams.get("key") || "";
    if (!key.startsWith("archivephoto/")) return jsonResponse({ error: "Bad key" }, headers, 400);
    if (!sess && !(await verifyFileSig(env, key, searchParams))) return jsonResponse({ error: "Link expired or invalid" }, headers, 403);
    // Edge-cache the bytes so repeat views (any admin) skip R2. Imported files
    // never change → immutable. Cache key is the bare key (sig-independent), so
    // every signed URL for the same file shares one cached copy.
    const cache = caches.default;
    const cacheKey = new Request(url.origin + "/sla/archive-file?key=" + encodeURIComponent(key));
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    const obj = await env.JOB_FILES.get(key);
    if (!obj) return new Response("Not found", { status: 404, headers });
    const resp = new Response(obj.body, { status: 200, headers: {
      ...headers, "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
      "Content-Disposition": "inline", "Cache-Control": "public, max-age=31536000, immutable"
    }});
    ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
    return resp;
  }

  /* ================= ARCHIVE (imported historical jobs) =================
     Historical jobs (e.g. the 22k Commusoft export) live in a SEPARATE table,
     sla_jobs_archive, that the live scheduler / day-view / dashboard never read
     — those paths load the whole sla_jobs table each request, so keeping the
     archive out of it means no slowdown to daily work. Self-migrating; all
     routes admin-gated (FullAccess | SLAAdmin). */
  if (subpath.startsWith("/archive")) {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    await ensureArchive(env, tenantId);

    // POST /sla/archive/import — { jobs:[…] } upsert a batch (keyed by id).
    if (subpath === "/archive/import" && method === "POST") {
      const body = await readJson(request);
      const rows = Array.isArray(body?.jobs) ? body.jobs : [];
      if (!rows.length) return jsonResponse({ ok: false, error: "no jobs" }, headers, 400);
      const imported = await archiveImport(env, tenantId, rows);
      return jsonResponse({ ok: true, imported }, headers);
    }
    // GET /sla/archive/count
    if (subpath === "/archive/count" && method === "GET") {
      const r = await db.prepare("SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=?").bind(tenantId).first();
      return jsonResponse({ ok: true, count: r?.n || 0 }, headers);
    }
    // POST /sla/archive/clear — wipe the archive (lets a bad import be redone).
    if (subpath === "/archive/clear" && method === "POST") {
      await db.prepare("DELETE FROM sla_jobs_archive WHERE tenant_id=?").bind(tenantId).run();
      return jsonResponse({ ok: true }, headers);
    }
    // GET /sla/archive?q=&limit=&offset= — paged text search (index-friendly LIKE).
    if (subpath === "/archive" && method === "GET") {
      const q = (searchParams.get("q") || "").trim().toLowerCase();
      const limit = Math.min(200, Math.max(1, parseInt(searchParams.get("limit") || "50", 10)));
      const offset = Math.max(0, parseInt(searchParams.get("offset") || "0", 10));
      let total, rows;
      // Space-separated terms are ANDed, so "0126 hatch" matches a job whose
      // store number and description each hold one of the words.
      const terms = q.split(/\s+/).map(t => t.replace(/[%_\\]/g, "")).filter(Boolean).slice(0, 8);
      if (terms.length) {
        const where = terms.map(() => "search LIKE ?").join(" AND ");
        const likes = terms.map(t => "%" + likeKey(t, 40) + "%");   // D1: LIKE pattern ≤ 50 bytes
        total = (await db.prepare(`SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=? AND ${where}`).bind(tenantId, ...likes).first())?.n || 0;
        ({ results: rows } = await db.prepare(`SELECT id, data FROM sla_jobs_archive WHERE tenant_id=? AND ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(tenantId, ...likes, limit, offset).all());
      } else {
        total = (await db.prepare("SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=?").bind(tenantId).first())?.n || 0;
        ({ results: rows } = await db.prepare("SELECT id, data FROM sla_jobs_archive WHERE tenant_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?").bind(tenantId, limit, offset).all());
      }
      // Merge the row's MOS key onto each job (Workever rows store it as data.mos,
      // xlsx rows as data.id) so `id` is ALWAYS the archive key — reopen + files need it.
      return jsonResponse({ ok: true, total, limit, offset, jobs: (rows || []).map(r => { const j = JSON.parse(r.data); j.id = r.id; return j; }) }, headers);
    }

    // POST /sla/archive/reopen — bring an archived job back onto the LIVE board so
    // it can be allocated again (a client sometimes sends a completed job back).
    // Creates/updates a live sla_jobs row keyed by the archived MOS (idempotent —
    // reopening twice re-opens the same live job, never a duplicate), status
    // Pending so it shows on the board and in the shared editor for allocation.
    // The archive row is KEPT and stamped so the archive UI can flag "reopened".
    if (subpath === "/archive/reopen" && method === "POST") {
      const body = await readJson(request);
      const mos = String(body.id || body.mos || "").trim();
      if (!mos) return jsonResponse({ error: "Missing archive id" }, headers, 400);
      const arow = await db.prepare("SELECT data FROM sla_jobs_archive WHERE tenant_id=? AND id=?").bind(tenantId, mos).first();
      if (!arow) return jsonResponse({ error: "Archived job not found" }, headers, 404);
      let a = {}; try { a = JSON.parse(arow.data) || {}; } catch {}
      // Address may be stored as a string OR the Workever {line1,city,postcode,state} object.
      let addr = a.address;
      if (addr && typeof addr === "object") addr = [addr.line1, addr.city, addr.postcode, addr.state].filter(Boolean).join(", ");
      const desc = String(a.description || a.jobName || a.notes || "").trim();
      // Name it correctly: the incident number is the part before " - " in the
      // archive Job Name (NOT the Commusoft MOS id in helpdeskRef, nor the bare
      // store code often left in siteName); the real site name is resolved from
      // the store code against sites.site_number.
      const jn = String(a.jobName || a.job_name || "").trim();
      let incident = jn ? jn.split(" - ")[0].trim() : "";
      if (!incident) { const rr = String(a.helpdeskRef || "").trim(); if (rr && !/^mos\d/i.test(rr)) incident = rr; }
      const codeRaw = String(a.siteCode || a.site_code || a.siteName || "").trim();
      const digits = codeRaw.replace(/\D/g, "");
      let siteName = "", siteCodeR = "";
      if (digits) {
        const forms = [...new Set([codeRaw, digits, String(Number(digits)), digits.padStart(4, "0")])].filter(Boolean);
        const ph = forms.map(() => "?").join(",");
        const srow = await db.prepare(`SELECT site_number, site_name FROM sites WHERE tenant_id=? AND site_number IN (${ph}) ORDER BY LENGTH(site_number) DESC LIMIT 1`).bind(tenantId, ...forms).first();
        if (srow) { siteName = String(srow.site_name || ""); siteCodeR = String(srow.site_number || ""); }
      }
      if (!siteName) { const sn0 = String(a.siteName || (a.customer && a.customer.name) || "").trim(); if (sn0 && !/^\d+$/.test(sn0)) siteName = sn0; }  // never reuse a bare store number as the name
      if (!siteCodeR && digits) siteCodeR = digits.padStart(4, "0");

      // Duplicate guard: the same underlying job can sit in the archive under two
      // MOS numbers (Workever dupes), so reopening BOTH makes two live jobs. Unless
      // {force:true}, refuse when a live (non-finished) job under a DIFFERENT id
      // already has the same site + description — and return that existing job so
      // the caller can offer to open it instead. (This is exactly the David Molloy
      // 0107 "wall above the sink" case.)
      if (!body.force) {
        // D1 caps a LIKE pattern at 50 BYTES ("LIKE or GLOB pattern too complex"
        // otherwise), so the SQL pre-filter uses only a short byte-safe prefix;
        // the exact 80-char comparison below is done in JS on the candidates.
        const dkey = likeKey(desc.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80).replace(/[%_]/g, ""), 40);
        if (dkey) {
          const { results } = await db.prepare(
            "SELECT id, helpdesk_ref, status, scheduled_at, data FROM sla_jobs WHERE tenant_id=? AND id<>? AND lower(data) LIKE ? LIMIT 30"
          ).bind(tenantId, mos, "%" + dkey + "%").all();
          const finished = s => /complete|closed|invoiced|cancel/i.test(String(s || ""));
          for (const r of (results || [])) {
            let d = {}; try { d = JSON.parse(r.data) || {}; } catch {}
            const sameSite = String(d.siteName || "").toLowerCase() === String(siteName).toLowerCase()
              || String(d.siteCode || "") === String(a.siteCode || a.site_code || "");
            const sameDesc = String(d.description || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80) === desc.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
            if (sameSite && sameDesc && !finished(r.status)) {
              return jsonResponse({
                ok: false, duplicate: true,
                existing: {
                  id: r.id, ref: r.helpdesk_ref || d.helpdeskRef || "", status: r.status || d.status || "",
                  siteName: d.siteName || "", scheduledAt: r.scheduled_at || d.scheduledAt || null,
                  engineers: (Array.isArray(d.assignedEngineers) ? d.assignedEngineers : (d.assignedTo ? [d.assignedTo] : [])).join(", "),
                },
              }, headers);
            }
          }
        }
      }

      // Carry the previous visit's notes into the description for context.
      const prevDate = String((a.signed && a.signed.date) || a.completionDate || a.createdAt || "").slice(0, 10);
      const prevNotes = String(a.notes || "").trim();
      let description = desc || ("Re-opened archived job " + mos);
      if (prevNotes && prevNotes !== desc) description += `\n\n— Reopened from archive${prevDate ? ` (previously attended ${prevDate})` : ""}. Previous notes: ${prevNotes}`;
      const payload = {
        id: mos,
        reference: incident || a.jobName || siteName || mos,
        status: "Pending",
        priority: a.priority || "Priority 4",
        description,
        siteName,
        siteCode: siteCodeR || a.siteCode || a.site_code || "",
        address: String(addr || ""),
        postcode: a.postcode || (a.customer && a.customer.postcode) || "",
        reopenedFromArchive: mos,
        originator: "reopen",
      };
      const job = await createOrUpdateJobFromPayload(env, tenantId, payload);
      // Mark it as a re-opened job (so the office knows its history) + link the archive.
      job.reopenedFromArchive = mos;
      job.reopenedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
      a.reopenedAt = job.reopenedAt; a.reopenedJobId = job.id;
      try { await db.prepare("UPDATE sla_jobs_archive SET data=? WHERE tenant_id=? AND id=?").bind(JSON.stringify(a), tenantId, mos).run(); } catch {}
      return jsonResponse({ ok: true, jobId: job.id, job: decorateJobWithLiveSla(job) }, headers);
    }

    /* ===== Imported job FILES (photos/signatures/PDFs migrated from Workever) =====
       Streamed from public S3 straight into R2 and keyed by MOS number. */
    await ensureArchiveFiles(env, tenantId);

    // POST /sla/archive/photos/import — { files:[{id,mos,name,url,type,bytes,kind,...}] }
    // Fetches each file from its (public) URL into R2 and records it. Idempotent:
    // files already present are skipped, so the caller can loop/resume freely.
    if (subpath === "/archive/photos/import" && method === "POST") {
      const body = await readJson(request);
      const files = Array.isArray(body?.files) ? body.files.filter(f => f && f.id && f.url) : [];
      if (!files.length) return jsonResponse({ ok: false, error: "no files" }, headers, 400);
      const result = await archivePhotosImport(env, tenantId, files);
      return jsonResponse({ ok: true, ...result }, headers);
    }
    // GET /sla/archive/photos/count — how many files are imported so far (+ bytes).
    if (subpath === "/archive/photos/count" && method === "GET") {
      const r = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM sla_archive_files WHERE tenant_id=?").bind(tenantId).first();
      return jsonResponse({ ok: true, count: r?.n || 0, bytes: r?.b || 0 }, headers);
    }
    // POST /sla/archive/backfill-sites — tag archived jobs with their store code
    // so their photos show under the matching site. Chunk-capped; loop on `remaining`.
    if (subpath === "/archive/backfill-sites" && method === "POST") {
      const r = await backfillArchiveSites(env, tenantId, 500);
      return jsonResponse({ ok: true, ...r }, headers);
    }
    // POST /sla/archive/unlink-sites — clear all site tags so linking can be redone.
    if (subpath === "/archive/unlink-sites" && method === "POST") {
      const res = await db.prepare("UPDATE sla_jobs_archive SET site_code=NULL WHERE tenant_id=?").bind(tenantId).run();
      return jsonResponse({ ok: true, cleared: res.meta?.changes || 0 }, headers);
    }
    // GET /sla/archive/site-stats[?code=32] — how the linking landed. With ?code,
    // returns that store's tagged-job + photo counts (the definitive diagnostic).
    if (subpath === "/archive/site-stats" && method === "GET") {
      const qc = searchParams.get("code");
      if (qc != null && qc !== "") {
        const code = digitsOf(qc);
        const { results: aj } = await db.prepare("SELECT id FROM sla_jobs_archive WHERE tenant_id=? AND site_code=?").bind(tenantId, code).all();
        const mos = (aj || []).map(r => r.id);
        let photos = 0;
        for (let i = 0; i < mos.length; i += 90) {
          const chunk = mos.slice(i, i + 90);
          const ph = chunk.map(() => "?").join(",");
          photos += (await db.prepare(`SELECT COUNT(*) AS n FROM sla_archive_files WHERE tenant_id=? AND kind='photo' AND mos IN (${ph})`).bind(tenantId, ...chunk).first())?.n || 0;
        }
        return jsonResponse({ ok: true, code, jobs: mos.length, photos, sampleMos: mos.slice(0, 5) }, headers);
      }
      const tagged = (await db.prepare("SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=? AND site_code IS NOT NULL AND site_code<>'-' AND site_code<>''").bind(tenantId).first())?.n || 0;
      const stores = (await db.prepare("SELECT COUNT(DISTINCT site_code) AS n FROM sla_jobs_archive WHERE tenant_id=? AND site_code IS NOT NULL AND site_code<>'-' AND site_code<>''").bind(tenantId).first())?.n || 0;
      const untagged = (await db.prepare("SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=? AND (site_code IS NULL OR site_code='')").bind(tenantId).first())?.n || 0;
      return jsonResponse({ ok: true, tagged, stores, untagged }, headers);
    }
    // POST /sla/archive/photos/clear — drop the file records (R2 objects are left;
    // re-import overwrites them). Lets a bad run be redone.
    if (subpath === "/archive/photos/clear" && method === "POST") {
      await db.prepare("DELETE FROM sla_archive_files WHERE tenant_id=?").bind(tenantId).run();
      return jsonResponse({ ok: true }, headers);
    }
    // GET /sla/archive/files?mos=MOS123 — a job's files with signed view URLs.
    if (subpath === "/archive/files" && method === "GET") {
      const mos = (searchParams.get("mos") || "").trim();
      if (!mos) return jsonResponse({ ok: true, files: [] }, headers);
      const { results } = await db.prepare(
        "SELECT id,r2_key,name,kind,type,bytes,taken_at,uploaded_by FROM sla_archive_files WHERE tenant_id=? AND mos=? ORDER BY kind, taken_at DESC"
      ).bind(tenantId, mos).all();
      const out = [];
      for (const r of results || []) {
        out.push({ id: r.id, name: r.name, kind: r.kind, type: r.type, bytes: r.bytes,
          takenAt: r.taken_at, by: r.uploaded_by,
          url: await signedFileUrl(env, url.origin, "/sla/archive-file", r.r2_key) });
      }
      return jsonResponse({ ok: true, mos, files: out }, headers);
    }

    return jsonResponse({ error: "Not found" }, headers, 404);
  }

  /* POST /sla/jobs/bulk-delete — remove many LIVE jobs at once (test-data
     cleanup). Admin-only. Chunk-capped per call (subrequest safety) and
     re-runnable: returns `remaining` so the caller loops until it hits 0.
     Must precede the generic /jobs/{id} matcher below. */
  if (subpath === "/jobs/bulk-delete" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const body = await readJson(request);
    const CAP = 300;
    let targetIds = Array.isArray(body?.ids) ? body.ids.map(String) : [];
    if (body?.all === true) {
      const { results } = await db.prepare("SELECT id FROM sla_jobs WHERE tenant_id=?").bind(tenantId).all();
      targetIds = (results || []).map(r => r.id);
    }
    const batch = targetIds.slice(0, CAP);
    let deleted = 0;
    for (const id of batch) {
      const res = await db.prepare("DELETE FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tenantId, id).run();
      if (res.meta?.changes) deleted++;
      try {
        const listed = await env.JOB_FILES.list({ prefix: `jobs/${id}/` });
        for (const o of listed.objects || []) await env.JOB_FILES.delete(o.key);
      } catch {}
      await purgeUnverifiedCertsForJob(env, tenantId, id);
    }
    return jsonResponse({ ok: true, deleted, remaining: Math.max(0, targetIds.length - batch.length) }, headers);
  }

  /* POST /sla/jobs/legacy-fix — one-time cleanup of old email-intake jobs whose
     fields were mapped the wrong way round (fault text in the reference, the
     store in the description). Rewrites each matching job to the new layout:
       helpdeskRef = "Number - Street"  (e.g. "25886/1 - Gatwick Road")
       description = the fault text
       siteName    = the street,  siteCode = the number (if not already set)
     Preview-first: {apply:false} (default) returns before/after and writes
     nothing. Conservative + idempotent: only jobs that clearly match the old
     layout are touched (short store-like description + long fault-like
     reference, or the store sitting in siteName); already-clean or ambiguous
     jobs are skipped. The job id is never changed, so photos stay linked. */
  if (subpath === "/jobs/legacy-fix" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const body = await readJson(request);
    const apply = body?.apply === true;
    const isCleanRef = r => /^[0-9][0-9./-]*\s+-\s+\S/.test(String(r || "").trim());
    const reformat = store => {
      store = String(store || "").trim();
      let m = store.match(/^([0-9][0-9\/.\-]*)\s+(.+)$/);          // "25886/1 Gatwick Road"
      if (m) return { num: m[1], site: m[2].trim(), ref: m[1] + " - " + m[2].trim() };
      m = store.match(/^(.+?)[ ,]+([0-9][0-9\/.\-]*)$/);          // "Portsmouth, Copnor Road 331"
      if (m) { const site = m[1].trim().replace(/,+$/, ""); return { num: m[2], site, ref: m[2] + " - " + site }; }
      return { num: "", site: store, ref: store };
    };
    const jobs = await listJobs(env, tenantId);
    const changes = []; let changed = 0, skipped = 0;
    for (const job of jobs) {
      const ref = String(job.helpdeskRef || "").trim();
      const descr = String(job.description || "").trim();
      const site = String(job.siteName || "").trim();
      if (isCleanRef(ref)) { skipped++; continue; }                // already in the new layout
      let store = "";
      if (descr && descr.length <= 50 && /\d/.test(descr) && ref.length > 50) store = descr;   // store in description
      else if (site && /\d/.test(site) && ref.length > 50) store = site;                        // store in siteName
      if (!store) { skipped++; continue; }                         // ambiguous → leave it alone
      const rf = reformat(store);
      const before = { helpdeskRef: ref, description: descr, siteName: site, siteCode: job.siteCode || "" };
      const after = { helpdeskRef: rf.ref, description: ref, siteName: rf.site || site, siteCode: job.siteCode || rf.num || "" };
      changes.push({ id: job.id, before, after });
      if (apply) {
        job.helpdeskRef = after.helpdeskRef;
        job.description = after.description;
        job.siteName = after.siteName;
        if (!job.siteCode && rf.num) job.siteCode = rf.num;
        job.updatedAt = new Date().toISOString();
        await saveJob(env, tenantId, job);
        changed++;
      }
    }
    return jsonResponse({ ok: true, apply, total: jobs.length, matched: changes.length, changed, skipped, changes: changes.slice(0, 200) }, headers);
  }

  /* POST /sla/jobs/photo-flags — of the given jobs, which have photos? For the
     dashboard 📷 badge. "Has photos" = live files in R2 jobs/<id>/, OR imported
     archive photos matching the job's ref/id (a repeat visit to a historical
     job). One delimited R2 list + one indexed archive query — cheap. */
  if (subpath === "/jobs/photo-flags" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const body = await readJson(request);
    const items = Array.isArray(body?.items) ? body.items : [];
    if (!items.length) return jsonResponse({ ok: true, ids: [] }, headers);
    // live: one delimited list yields the set of job folders that hold any file
    const live = new Set();
    try {
      let cursor;
      do {
        const r = await env.JOB_FILES.list({ prefix: "jobs/", delimiter: "/", cursor });
        for (const p of (r.delimitedPrefixes || [])) {
          const id = p.slice(5).replace(/\/$/, "");
          if (id) live.add(id);
        }
        cursor = r.truncated ? r.cursor : null;
      } while (cursor);
    } catch {}
    // archive: which of these refs have imported archive files
    await ensureArchiveFiles(env, tenantId);
    const refs = [...new Set(items.flatMap(it => [it.id, it.ref].filter(Boolean).map(String)))];
    const archHas = new Set();
    for (let i = 0; i < refs.length; i += 90) {
      const chunk = refs.slice(i, i + 90);
      const ph = chunk.map(() => "?").join(",");
      const { results } = await db.prepare(`SELECT DISTINCT mos FROM sla_archive_files WHERE tenant_id=? AND mos IN (${ph})`).bind(tenantId, ...chunk).all();
      for (const r of results || []) archHas.add(String(r.mos));
    }
    const ids = items.filter(it => live.has(String(it.id)) || archHas.has(String(it.ref)) || archHas.has(String(it.id))).map(it => it.id);
    return jsonResponse({ ok: true, ids }, headers);
  }

  /* GET /sla/jobs/for-engineer (must precede /jobs/{id}) */
  if (subpath === "/jobs/for-engineer" && method === "GET") {
    // Match if the engineer is ANY of the job's assigned engineers. Both sides
    // are normalised the same way so "John Thorn" matches "john.thorn".
    const engineer = normId(searchParams.get("engineer"));
    const date = searchParams.get("date");
    const all = await listJobs(env, tenantId);
    let jobs = all.filter(j => assignedList(j).some(a => normId(a) === engineer));
    // The OFFICE (SLA-admin) day summary asks for the TRUE plan incl. jobs still
    // hidden from the engineer (drip-fed / queued) — office=1 keeps them, each
    // tagged `hidden`. The engineer's own views never send it, so they still only
    // see released jobs.
    const officeView = searchParams.get("office") === "1" && !!sess && await isSlaAdmin(env, tenantId, sess);
    // Hide jobs whose release time hasn't arrived / whose turn in the queue
    // hasn't come — the engineer simply doesn't see them yet.
    if (!officeView) jobs = jobs.filter(j => releaseVisibleNowFor(j, engineer, all));
    if (date) {
      jobs = jobs.filter(j => {
        const s = effSchedule(j, engineer).scheduledAt;   // THIS engineer's own slot
        if (!s) return false;
        return new Date(s).toISOString().slice(0, 10) === date;
      });
    }
    // This endpoint is always "one engineer's own jobs", so serve THEIR status AND
    // THEIR scheduled time: on a shared (multi-engineer) job it's their own slice,
    // else the shared value. Overwriting `status`/`scheduledAt` means every list
    // view (route, jobs, inbox, my-day, engineer-job) shows the right thing.
    return jsonResponse(jobs.map(j => {
      const ms = effStatus(j, engineer);
      const es = effSchedule(j, engineer);
      return { ...stripMoney(decorateJobWithLiveSla(j)), status: ms, myStatus: ms, scheduledAt: es.scheduledAt, scheduledEnd: es.scheduledEnd, hidden: officeView ? !releaseVisibleNowFor(j, engineer, all) : false };
    }), headers);
  }

  /* GET /sla/live — a live "where's everyone" board for the office. For each field
     engineer it works out: the job they're ON NOW (Travelling / In Progress), and
     what they SHOULD BE on next (their next unfinished scheduled job today, incl. a
     project/fallback day). Uses each engineer's OWN per-engineer status + schedule
     (effStatus/effSchedule), NOT the release-gated for-engineer view, so the office
     sees the true plan. Returns the whole planned day per engineer for the modal.
     Office view (FullAccess | SLAAdmin | WhereEveryone — the dedicated toggle in Users Admin). */
  if (subpath === "/live" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const permSet = await userPerms(env, tenantId, sess);
    if (!(permSet.has("FullAccess") || permSet.has("SLAAdmin") || permSet.has("WhereEveryone")))
      return jsonResponse({ error: "Needs the Where's everyone permission" }, headers, 403);
    const today = londonNow().date;
    const londonDay = (iso) => { try { const d = new Date(iso); return isNaN(d) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d); } catch { return ""; } };
    const allJobs = (await listJobs(env, tenantId)).filter(j => j && String(j.status || "").toLowerCase() !== "cancelled");
    const { results: users } = await env.DB.prepare(
      "SELECT username, first_name, last_name, profile FROM users WHERE tenant_id=? AND (status IS NULL OR status='' OR status='Active')"
    ).bind(tenantId).all();
    const fieldUsers = (users || []).filter(u => { let st = "field"; try { st = (JSON.parse(u.profile || "{}").staffType) || "field"; } catch {} return st !== "office" && st !== "client"; });
    let leave = {};
    try { const { approvedLeaveInRange } = await import("./holidays.js"); leave = await approvedLeaveInRange(env, tenantId, today, today); } catch {}
    const isDone = s => DONE_STATES.has(String(s || "").toLowerCase());
    const isActive = s => s === "In Progress" || s === "Travelling";
    const shape = (a) => a ? ({
      jobId: a.job.id, ref: a.job.helpdeskRef || a.job.reference || "",
      site: a.job.siteName || a.job.helpdeskRef || a.job.reference || "", siteCode: a.job.siteCode || "",
      status: a.status, priority: a.job.priority || "", scheduledAt: a.scheduledAt || "", scheduledEnd: a.scheduledEnd || "",
      since: a.since || "", projectId: a.job.projectId || null, isProject: !!a.job.projectId, isFallback: !!a.job.fallback,
    }) : null;
    const engineers = fieldUsers.map(u => {
      const norm = normId(u.username);
      const name = (`${u.first_name || ""} ${u.last_name || ""}`.trim()) || u.username;
      const onLeave = !!((leave[u.username] || leave[norm] || {})[today]);
      const mine = allJobs.filter(j => assignedList(j).some(a => normId(a) === norm)).map(j => {
        const st = effStatus(j, norm), sc = effSchedule(j, norm);
        const es = (j.engStatus && j.engStatus[norm]) || null;
        return { job: j, status: st, scheduledAt: sc.scheduledAt, scheduledEnd: sc.scheduledEnd, day: sc.scheduledAt ? londonDay(sc.scheduledAt) : "", since: es ? es.at : (isActive(st) ? j.updatedAt : "") };
      });
      // Today = scheduled today OR currently active (a job left running from before).
      const todays = mine.filter(a => a.day === today || isActive(a.status));
      const active = todays.filter(a => isActive(a.status)).sort((x, y) => String(y.since || "").localeCompare(String(x.since || "")));
      const current = active[0] || null;
      const upcoming = todays.filter(a => !isDone(a.status) && !isActive(a.status)).sort((x, y) => String(x.scheduledAt || "9").localeCompare(String(y.scheduledAt || "9")));
      const next = upcoming[0] || null;
      const planned = todays.slice().sort((x, y) => String(x.scheduledAt || "~").localeCompare(String(y.scheduledAt || "~")));
      const category = current ? "on_job" : (next ? "should_be" : (onLeave ? "off" : "idle"));
      return { username: u.username, name, onLeave, category, current: shape(current), next: shape(next), planned: planned.map(shape), count: todays.length };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return jsonResponse({ ok: true, date: today, engineers }, headers);
  }

  /* GET /sla/stuck — open jobs that have sat too long, by the same rule as the
     board's ⏳ tag: no day booked since it arrived = "waiting"; booked for a day
     that has gone and still not finished = "booked". Counts from 14 days and from
     30 days, plus the oldest few. Office only. */
  if (subpath === "/stuck" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await canSeeBoard(env, tenantId, sess))) return jsonResponse({ error: "Office only" }, headers, 403);
    const doneNames = new Set((await getCategories(env, tenantId)).filter(c => c.done).map(c => String(c.name).toLowerCase()));
    const finished = s => { const v = String(s || "").toLowerCase(); return DONE_STATES.has(v) || doneNames.has(v); };
    const now = Date.now(), rows = [];
    const out = { ok: true, waiting14: 0, waiting30: 0, booked14: 0, booked30: 0 };
    for (const j of await listJobs(env, tenantId)) {
      if (finished(j.status) || j.college || j.fallback) continue;
      const sch = Date.parse(j.scheduledAt || "") || 0;
      let from = 0, kind = "waiting";
      if (sch) { if (sch > now) continue; from = sch; kind = "booked"; }
      else from = Math.max(Date.parse(j.raisedAt || "") || 0, Date.parse(j.createdAt || "") || 0);
      if (!from) continue;
      const days = Math.floor((now - from) / 864e5);
      if (days < 14) continue;
      out[kind + (days >= 30 ? "30" : "14")]++;
      rows.push({ id: j.id, ref: j.helpdeskRef || j.reference || "", site: j.siteName || "", status: j.status || "", days, kind, project: !!(jobIsProject(j) || j.projectId) });
    }
    rows.sort((a, b) => b.days - a.days);
    out.total = rows.length; out.top = rows.slice(0, 12);
    return jsonResponse(out, headers);
  }

  /* GET /sla/not-attended?days=N — the "following-day" warning: reactive SLA jobs
     that were ALLOCATED to an engineer and BOOKED for a day now in the PAST, but
     were never finished. So the office can chase / reschedule them the next
     morning. SLA jobs ONLY — projects (incl. the Yard/Office project sites),
     fleet MOT/service renewals and standby/fallback jobs are excluded, because a
     planned/internal job "not done on the day" is normal, not a miss.
     Office view (FullAccess | SLA | SLAAdmin). */
  if (subpath === "/not-attended" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const permSet = await userPerms(env, tenantId, sess);
    if (!(permSet.has("FullAccess") || permSet.has("SLA") || permSet.has("SLAAdmin")))
      return jsonResponse({ error: "Needs the SLA permission" }, headers, 403);
    const today = londonNow().date;                          // YYYY-MM-DD (Europe/London)
    const daysBack = Math.max(1, Math.min(365, parseInt(url.searchParams.get("days") || "14", 10) || 14));
    const cutoff = new Date(Date.now() - daysBack * 864e5).toISOString().slice(0, 10);
    const londonDay = (iso) => { try { const d = new Date(iso); return isNaN(d) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d); } catch { return ""; } };
    const doneNames = new Set((await getCategories(env, tenantId)).filter(c => c.done).map(c => String(c.name).toLowerCase()));
    const finished = s => { const v = String(s || "").toLowerCase(); return DONE_STATES.has(v) || doneNames.has(v); };
    const parked = s => { const v = String(s || "").toLowerCase(); return v === "on hold" || v === "quote" || v === "order" || v === SUBCON_STATUS.toLowerCase(); };   // with a subcontractor = not ours to attend
    // A genuine reactive SLA job: NOT a project, NOT a fleet renewal, NOT a
    // standby/fallback. (Dormant templates are already dropped by listJobs.)
    const isSlaReactive = j => !jobIsProject(j) && !j.projectId
      && !j.fleetRenewal && !j.renewalType && String(j.storeType || "").toLowerCase() !== "fleet"
      && !j.fallback && !j.college;
    const all = await listJobs(env, tenantId);
    // Engineer display names for the list.
    let nameByNorm = {};
    try {
      const { results: us } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tenantId).all();
      for (const u of (us || [])) nameByNorm[normId(u.username)] = (`${u.first_name || ""} ${u.last_name || ""}`.trim()) || u.username;
    } catch {}
    const jobs = [];
    for (const j of all) {
      if (!isSlaReactive(j)) continue;
      const missed = [];
      let earliest = "";
      for (const a of assignedList(j)) {
        const norm = normId(a);
        const sc = effSchedule(j, norm);
        if (!sc.scheduledAt) continue;                       // never booked to a day → not a "missed" day
        const day = londonDay(sc.scheduledAt);
        if (!day || day >= today) continue;                  // today or future → the day isn't over
        if (day < cutoff) continue;                          // older than the window
        const st = String(effStatus(j, norm) || "");
        if (finished(st) || parked(st)) continue;            // done or legitimately parked
        missed.push({ engineer: nameByNorm[norm] || a, status: st, day });
        if (!earliest || day < earliest) earliest = day;
      }
      if (!missed.length) continue;
      const daysAgo = earliest ? Math.round((Date.parse(today) - Date.parse(earliest)) / 864e5) : 0;
      jobs.push({
        id: j.id, ref: j.helpdeskRef || j.reference || j.id,
        site: j.siteName || j.helpdeskRef || j.reference || "", siteCode: j.siteCode || "",
        priority: j.priority || "", storeType: j.storeType || "",
        scheduledDay: earliest, daysAgo,
        engineers: missed
      });
    }
    // Most-recently-missed first; a P1 floats above same-day others.
    const pr = p => { const m = String(p || "").match(/(\d)/); return m ? parseInt(m[1], 10) : 9; };
    jobs.sort((a, b) => (b.scheduledDay || "").localeCompare(a.scheduledDay || "") || pr(a.priority) - pr(b.priority));
    return jsonResponse({ ok: true, date: today, days: daysBack, count: jobs.length, jobs }, headers);
  }

  /* POST /sla/route-optimize — order ONE engineer's jobs for a day into the most
     efficient round trip (home → jobs → home). Google Distance Matrix gives real
     driving times/miles (haversine estimate is the no-key fallback); a
     nearest-neighbour + 2-opt pass finds the shortest baseline; then Claude
     re-orders to honour anomalies typed in plain English ("the Tesco job must be
     at 14:00", "do Southampton last"). Returns a PREVIEW only — the client writes
     the new times back when the office confirms. SLA-admin only. */
  if (subpath === "/route-optimize" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)))
      return jsonResponse({ error: "Only SLA admins can optimise a route." }, headers, 403);
    const roBody = await readJson(request);
    // Soft daily cap applies to the AI re-order; over the cap we still return the
    // shortest-driving (Google/estimate) order, just without the AI pass.
    const roCap = await aiCapCheck(env, tenantId);
    if (roCap.capped) roBody.useAI = false;
    const roRes = await optimiseEngineerRoute(env, tenantId, roBody);
    if (roRes.aiUsed) ctx?.waitUntil(bumpAiUsage(env, tenantId, "route-optimize"));
    if (roCap.capped) (roRes.warnings = roRes.warnings || []).push(`Daily AI limit reached (${roCap.cap}) — used shortest-driving order without the AI pass.`);
    return jsonResponse(roRes, headers);
  }

  /* POST /sla/em-optimize — sequence ONE engineer's EM/PAT day so the 3-hour
     emergency-light drain-down at each site is filled with work at OTHER sites.
     Each EM (3-hour) site is worked TWICE: a START visit (flick the lights to
     battery + optionally the 45-min PAT) and a RETURN visit (the 15-min light
     check), with the return no sooner than 3 hours after the flick. The optimiser
     chooses per site whether the PAT runs up front or on the return, whichever
     packs the day tighter. Deterministic — real driving times (Google/OSRM) or a
     haversine estimate, NO Claude, so no AI cost. Returns a PREVIEW only; the
     client writes the flick times + the return-check window back on Apply.
     SLA-admin only. */
  if (subpath === "/em-optimize" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)))
      return jsonResponse({ error: "Only SLA admins can optimise an EM/PAT day." }, headers, 403);
    return jsonResponse(await optimiseEmDay(env, tenantId, await readJson(request)), headers);
  }

  /* POST /sla/auto-schedule — auto-build a day: assign + order loose jobs across
     one or many engineers (skill-preferred, capacity-limited). Preview only.
     Deterministic (Distance Matrix / estimate) — no Claude, so no AI cost. */
  if (subpath === "/auto-schedule" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)))
      return jsonResponse({ error: "Only SLA admins can auto-schedule a day." }, headers, 403);
    return jsonResponse(await autoScheduleDay(env, tenantId, await readJson(request)), headers);
  }

  /* Day blocks — reserved windows (e.g. a doctor's appointment) on an engineer's
     day. Nothing is scheduled into them and the optimiser routes around them. */
  if (subpath === "/blocks" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const date = url.searchParams.get("date") || "";
    const eng = url.searchParams.get("engineer") || "";
    let list = await getSlaBlocks(env, tenantId);
    if (date) list = blocksOnDate(list, date);   // expand recurring blocks for the day
    if (eng) list = list.filter(b => normId(b.username) === normId(eng));
    return jsonResponse({ ok: true, blocks: list }, headers);
  }
  if (subpath === "/blocks" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Only SLA admins can block time." }, headers, 403);
    const bb = await readJson(request);
    const username = String(bb.username || "").trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(bb.date || "") ? bb.date : "";
    const start = /^\d{1,2}:\d{2}$/.test(bb.start || "") ? bb.start : "";
    const end = /^\d{1,2}:\d{2}$/.test(bb.end || "") ? bb.end : "";
    if (!username || !date || !start || !end) return jsonResponse({ error: "username, date, start and end are required." }, headers, 400);
    if (hhmmMin(end) <= hhmmMin(start)) return jsonResponse({ error: "End time must be after the start time." }, headers, 400);
    const note = String(bb.note || "").slice(0, 200);
    // Optional weekly repeat: {weekly:true, until?}. The weekday is taken from the
    // block's own date; `until` (optional) caps the series.
    let repeat = null;
    const rb = bb.repeat;
    if (rb && (rb.weekly || rb.until)) {
      const until = /^\d{4}-\d{2}-\d{2}$/.test(rb.until || "") ? rb.until : "";
      if (until && until < date) return jsonResponse({ error: "The repeat-until date must be on or after the block date." }, headers, 400);
      repeat = { dow: ymdDow(date), until };
    }
    const list = await getSlaBlocks(env, tenantId);
    const id = "blk-" + crypto.randomUUID().slice(0, 12);
    list.push({ id, username, date, start, end, note, repeat, by: sess.user.username, at: new Date().toISOString() });
    // Keep the store small: drop one-off blocks >60 days past, and repeating blocks
    // whose `until` is >60 days past. An open-ended repeat is kept until removed.
    const cutoff = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
    await saveSlaBlocks(env, tenantId, list.filter(x =>
      (x.repeat && x.repeat.dow != null) ? (!x.repeat.until || x.repeat.until >= cutoff) : ((x.date || "") >= cutoff)));
    return jsonResponse({ ok: true, id, block: { id, username, date, start, end, note, repeat } }, headers);
  }
  if (subpath === "/blocks/delete" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Only SLA admins can remove a block." }, headers, 403);
    const bb = await readJson(request);
    const id = String(bb.id || "");
    const list = await getSlaBlocks(env, tenantId);
    await saveSlaBlocks(env, tenantId, list.filter(x => x.id !== id));
    return jsonResponse({ ok: true }, headers);
  }

  /* POST /sla/blocks/skip — cancel a single occurrence of a REPEATING block on one
     date (adds it to repeat.skip) without touching the rest of the series. */
  if (subpath === "/blocks/skip" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Only SLA admins can edit a block." }, headers, 403);
    const bb = await readJson(request);
    const id = String(bb.id || "");
    const date = /^\d{4}-\d{2}-\d{2}$/.test(bb.date || "") ? bb.date : "";
    if (!date) return jsonResponse({ error: "A date is required." }, headers, 400);
    const list = await getSlaBlocks(env, tenantId);
    const b = list.find(x => x.id === id);
    if (!b || !b.repeat || b.repeat.dow == null) return jsonResponse({ error: "Not a repeating block." }, headers, 400);
    b.repeat.skip = Array.isArray(b.repeat.skip) ? b.repeat.skip : [];
    if (!b.repeat.skip.includes(date)) b.repeat.skip.push(date);
    await saveSlaBlocks(env, tenantId, list);
    return jsonResponse({ ok: true }, headers);
  }

  /* POST /sla/blocks/set-until — change (or clear, "") the end date of a REPEATING
     block, so it stops from a date onwards without deleting the whole series. */
  if (subpath === "/blocks/set-until" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Only SLA admins can edit a block." }, headers, 403);
    const bb = await readJson(request);
    const id = String(bb.id || "");
    const until = bb.until === "" ? "" : (/^\d{4}-\d{2}-\d{2}$/.test(bb.until || "") ? bb.until : null);
    if (until === null) return jsonResponse({ error: "Enter a valid end date (or clear it)." }, headers, 400);
    const list = await getSlaBlocks(env, tenantId);
    const b = list.find(x => x.id === id);
    if (!b || !b.repeat || b.repeat.dow == null) return jsonResponse({ error: "Not a repeating block." }, headers, 400);
    if (until && until < (b.date || "")) return jsonResponse({ error: "The end date must be on or after the block's start date." }, headers, 400);
    b.repeat.until = until;
    await saveSlaBlocks(env, tenantId, list);
    return jsonResponse({ ok: true }, headers);
  }

  /* POST /sla/auto-schedule/record — stash the batch of jobs the office just
     booked in from an auto-day, so it can be reverted in one tap. SLA admin. */
  if (subpath === "/auto-schedule/record" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "SLA admins only." }, headers, 403);
    const b = await readJson(request);
    const jobIds = Array.isArray(b.jobIds) ? b.jobIds.map(String).slice(0, 500) : [];
    if (!jobIds.length) return jsonResponse({ ok: false, error: "No jobs to record." }, headers, 400);
    const rec = {
      date: String(b.date || todayStr()),
      jobIds,
      engineers: Array.isArray(b.engineers) ? b.engineers.map(String).slice(0, 40) : [],
      by: String(b.by || (sess.user && sess.user.username) || ""),
      at: new Date().toISOString(),
    };
    try { await tenantDB(env, tenantId).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, "sla:lastautoday:" + tenantId, JSON.stringify(rec)).run(); } catch {}
    return jsonResponse({ ok: true }, headers);
  }

  /* GET /sla/auto-schedule/last — the last recorded auto-day batch (for the
     scheduler's "↩ Undo last auto-day" button). SLA admin. */
  if (subpath === "/auto-schedule/last" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "SLA admins only." }, headers, 403);
    let rec = null;
    try { const row = await tenantDB(env, tenantId).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "sla:lastautoday:" + tenantId).first(); if (row) rec = JSON.parse(row.value); } catch {}
    if (!rec || !Array.isArray(rec.jobIds) || !rec.jobIds.length) return jsonResponse({ ok: false }, headers);
    return jsonResponse({ ok: true, date: rec.date, jobIds: rec.jobIds, engineers: rec.engineers || [], by: rec.by || "", at: rec.at || "" }, headers);
  }

  /* POST /sla/auto-schedule/undo — revert the last auto-day: un-schedule +
     un-assign ONLY the jobs still exactly as the auto-day left them (status
     "Scheduled" and still on that date). A job an engineer has since started,
     or the office has moved/reassigned, is left untouched. SLA admin. */
  if (subpath === "/auto-schedule/undo" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "SLA admins only." }, headers, 403);
    let rec = null;
    try { const row = await tenantDB(env, tenantId).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "sla:lastautoday:" + tenantId).first(); if (row) rec = JSON.parse(row.value); } catch {}
    if (!rec || !Array.isArray(rec.jobIds) || !rec.jobIds.length) return jsonResponse({ ok: false, error: "Nothing to undo." }, headers, 400);
    const now = new Date().toISOString();
    let reverted = 0, skipped = 0;
    for (const id of rec.jobIds) {
      let job = null;
      try { job = await getJob(env, tenantId, id); } catch {}
      // Skip anything that's gone, moved off the recorded date, or that an
      // engineer has already started (status past "Scheduled").
      if (!job || job.status !== "Scheduled" || String(job.scheduledAt || "").slice(0, 10) !== String(rec.date).slice(0, 10)) { skipped++; continue; }
      job.scheduledAt = null;
      job.scheduledEnd = null;
      job.assignedTo = "";
      job.assignedEngineers = [];
      job.engStatus = undefined;
      job.status = "Pending";
      (job.statusHistory ||= []).push({ status: "Pending", at: now, by: "undo-auto-day" });
      job.updatedAt = now;
      try { await saveJob(env, tenantId, job); reverted++; } catch { skipped++; }
    }
    // Consume the record so a second Undo doesn't re-fire on already-reverted jobs.
    try { await tenantDB(env, tenantId).prepare("DELETE FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "sla:lastautoday:" + tenantId).run(); } catch {}
    return jsonResponse({ ok: true, reverted, skipped }, headers);
  }

  /* GET /sla/duration-insights — the learned duration model + overruns + a
     review sample (allocated vs actual vs AI estimate). SLA admin. */
  if (subpath === "/duration-insights" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)))
      return jsonResponse({ error: "SLA admins only." }, headers, 403);
    const dur = await estimateJobDurations(env, tenantId);
    const ai = await loadAiDurCache(env, tenantId);
    const recent = (dur.recent || []).map(r => ({ ...r, ai: ai[r.id] ?? null }));
    return jsonResponse({
      ok: true,
      model: { typical: dur.typical, byPriority: dur.byPriority, sampleCount: dur.sampleCount, actualCount: dur.actualCount },
      overruns: dur.overruns, recent, aiCount: Object.keys(ai).length,
    }, headers);
  }

  /* POST /sla/duration-clear-ai — forget the cached AI estimates so they're
     recomputed on the next auto-day (e.g. after editing descriptions). SLA admin. */
  if (subpath === "/duration-clear-ai" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)))
      return jsonResponse({ error: "SLA admins only." }, headers, 403);
    try { await tenantDB(env, tenantId).prepare("DELETE FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "sla:aidur:" + tenantId).run(); } catch {}
    return jsonResponse({ ok: true }, headers);
  }

  /* GET /sla/jobs/nearby?jobId=&engineer=&radius= — same-site + within-radius OPEN
     jobs, for the allocation-time "whilst you're here…" suggestion pop-up. */
  if (subpath === "/jobs/nearby" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const jobId = searchParams.get("jobId");
    if (!jobId) return jsonResponse({ ok: false, error: "jobId required" }, headers, 400);
    const def = await getNearbyRadius(env, tenantId);
    const radius = Math.max(0.5, Math.min(50, Number(searchParams.get("radius")) || def));
    return jsonResponse(await nearbyForJob(env, tenantId, jobId, searchParams.get("engineer") || "", radius), headers);
  }
  /* POST /sla/jobs/nearby-radius {radius} — save the office's default radius (SLA admin). */
  if (subpath === "/jobs/nearby-radius" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const n = Math.max(0.5, Math.min(50, Number(b.radius) || 5));
    const db = tenantDB(env, tenantId);
    await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla:nearbyRadius', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, String(n)).run();
    return jsonResponse({ ok: true, radius: n }, headers);
  }

  /* ===== Story Mode: daily shift (clock on / off) ===== */
  if (subpath === "/shift/today" && method === "GET") {
    const engineer = searchParams.get("engineer") || "";
    const date = searchParams.get("date") || todayStr();
    return jsonResponse({ shift: await getShift(env, tenantId, engineer, date) }, headers);
  }
  if (subpath === "/shift/clock-on" && method === "POST") {
    const b = await readJson(request);
    if (!b.engineer) return jsonResponse({ error: "engineer required" }, headers, 400);
    const date = b.date || todayStr();
    await db.prepare(`
      INSERT INTO shifts (tenant_id, username, date, clock_on_at, clock_on_gps, start_mileage)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(username, date) DO UPDATE SET
        clock_on_at   = COALESCE(shifts.clock_on_at, excluded.clock_on_at),
        clock_on_gps  = COALESCE(shifts.clock_on_gps, excluded.clock_on_gps),
        start_mileage = COALESCE(shifts.start_mileage, excluded.start_mileage)
    `).bind(db.tenantId, b.engineer, date, new Date().toISOString(), b.gps || null, b.startMileage ?? null).run();
    return jsonResponse({ ok: true, shift: await getShift(env, tenantId, b.engineer, date) }, headers, 201);
  }
  if (subpath === "/shift/clock-off" && method === "POST") {
    const b = await readJson(request);
    if (!b.engineer) return jsonResponse({ error: "engineer required" }, headers, 400);
    const date = b.date || todayStr();
    // ── Day-end protection ──────────────────────────────────────────────────
    // An engineer can finish their day AT ANY POINT. The ONLY thing that blocks
    // is a job they've actively STARTED and not finished (Travelling / In
    // Progress, any date) — leaving a job running mid-visit is the real risk
    // (its evidence/packs, and the timesheet segment). A job merely booked for
    // today that they never got to does NOT block: running out of time on a
    // scheduled visit is normal, it just rolls forward still assigned.
    // Parked jobs (On Hold / Quote — which already required their packs to set)
    // and finished ones (Complete / Closed / done-categories) don't block.
    // An office admin can pass force:true to close a stuck day.
    const engNorm = normId(b.engineer);
    let leftOpen = [];
    let force = false;
    if (b.force === true) {
      const p = await permissionsFor(env, tenantId, sess.user.username);
      force = p.FullAccess === "Yes" || p.SLAAdmin === "Yes";
    }
    if (!force) {
      try {
        const all = await listJobs(env, tenantId);
        const doneNames = new Set((await getCategories(env, tenantId)).filter(c => c.done).map(c => String(c.name).toLowerCase()));
        const finished = s => { const v = String(s || "").toLowerCase(); return v === "complete" || v === "closed jobs" || v === "closed" || v === "invoiced" || v === "cancelled" || doneNames.has(v); };
        const parked = s => { const v = String(s || "").toLowerCase(); return v === "on hold" || v === "quote" || v === "order"; };
        const outstanding = [];
        for (const j of all) {
          if (!assignedList(j).some(a => normId(a) === engNorm)) continue;
          if (!releaseVisibleNowFor(j, engNorm, all)) continue;
          const st = String(effStatus(j, engNorm) || "");
          if (finished(st) || parked(st)) continue;
          // Project jobs have no completion paperwork and run over many days, so
          // one left Travelling / In Progress never stops the day ending (27 Oct
          // 2026, Lionel's P0918 Dilaps). Its time segment still closes below.
          if (jobIsProject(j) || j.projectId) continue;
          const active = /^(travelling|in progress)$/i.test(st);
          // Only a job put on the go TODAY blocks. One left Travelling / In
          // Progress from an earlier day (often by the office — 31191/1 Rowledge
          // sat "Travelling" for two weeks and stopped Steve ending any day) is
          // stale, not a visit he's walking away from; the not-attended warning
          // and the board already flag it for the office.
          if (active && activeSetOn(j, engNorm, st) !== londonDateOfIso(new Date().toISOString())) continue;
          if (active) {
            const who = activeSetBy(j, engNorm, st);
            const byOffice = !!who.by && normId(who.by) !== engNorm;
            outstanding.push({
              id: j.id, ref: j.helpdeskRef || j.id, status: st,
              site: j.siteName || j.siteCode || "", since: who.at || "", by: who.by || "", byOffice,
              why: /travelling/i.test(st)
                ? (byOffice ? `The office (${who.by}) marked you as travelling to this job.` : "You're marked as travelling to this job.")
                : (byOffice ? `The office (${who.by}) marked this job as in progress for you.` : "You started this job and it hasn't been finished."),
              todo: /travelling/i.test(st)
                ? "Did you do it? Open it and complete it now (photos, note, signature). Didn't get there? Put it On Hold with a reason."
                : "Finished it? Open it and complete it now. Couldn't finish? Put it On Hold with a reason."
            });
          }
        }
        // A WARNING, not a wall (21 Oct 2026): engineers often tap Travelling, do
        // the work, drive home and only then press End my day — at home they can't
        // get the customer's signature, and a hard block just left their clock
        // running all night. So the first press explains; "End my day anyway"
        // (acknowledge:true) goes through. The job stays unfinished, gets a note,
        // the office is told, and the cross-job guard still makes them sort it
        // before they can start their next job.
        if (outstanding.length && b.acknowledge !== true) {
          // Remember the refused press (time + location): if they never press
          // "End my day anyway", the timesheet uses THIS as the finish instead of
          // guessing a drive home from the last job.
          try {
            const row = await getShift(env, tenantId, b.engineer, date);
            if (row && !row.clock_off_at) {
              let dd = {}; try { dd = JSON.parse(row.data || "{}") || {}; } catch {}
              dd.endAttempt = { at: new Date().toISOString(), gps: b.gps || null };
              await db.prepare("UPDATE shifts SET data=? WHERE tenant_id=? AND username=? AND date=?").bind(JSON.stringify(dd), db.tenantId, b.engineer, date).run();
            }
          } catch {}
          return jsonResponse({
            error: "You've still got " + outstanding.length + " job" + (outstanding.length === 1 ? "" : "s") + " on the go today.",
            blocked: true, canOverride: true,
            outstanding
          }, headers, 409);
        }
        if (outstanding.length) leftOpen = outstanding;
      } catch (e) { /* the check must never make clock-off impossible on an internal error */ }
    }
    // COALESCE keeps the first press's mileage/fuel when a resumed day is
    // ended again without re-typing them.
    await db.prepare(
      "UPDATE shifts SET clock_off_at=?, clock_off_gps=COALESCE(?, clock_off_gps), end_mileage=COALESCE(?, end_mileage), fuel=COALESCE(?, fuel) WHERE tenant_id=? AND username=? AND date=?"
    ).bind(new Date().toISOString(), b.gps || null, b.endMileage ?? null, b.fuel || null, db.tenantId, b.engineer, date).run();
    // Their job clock stops with the day — not at the lazy 19:00 guess (covers a
    // project job left on the go, which no longer blocks).
    try { await env.DB.prepare("UPDATE job_time_segments SET ended_at=? WHERE tenant_id=? AND username=? AND ended_at IS NULL").bind(new Date().toISOString(), tenantId, b.engineer).run(); } catch {}
    if (leftOpen.length) {
      const now = new Date().toISOString(), who = sess?.user?.username || b.engineer;
      for (const o of leftOpen) {
        try {
          const j = await getJob(env, tenantId, o.id);
          if (!j) continue;
          j.events ||= [];
          j.events.push({ at: now, by: who, type: "note", note: `${b.engineer} ended their day with this job still ${o.status} — needs completing (photos / note / signature).` });
          j.dayEndedOpen = { at: now, by: b.engineer, status: o.status };
          j.updatedAt = now;
          await saveJob(env, tenantId, j);
        } catch {}
      }
      const refs = leftOpen.map(o => o.ref).join(", ");
      ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
        title: "Day ended with a job still open",
        body: `${b.engineer} ended their day with ${refs} still ${leftOpen.length === 1 ? leftOpen[0].status : "on the go"} — it needs completing.`,
        url: leftOpen.length === 1 ? "/job-view.html?jobId=" + encodeURIComponent(leftOpen[0].id) : "/sla-main.html",
        tag: "dayend-open:" + engNorm + ":" + date
      }, b.engineer, { officeOnly: true }).catch(() => {}));
    }
    return jsonResponse({ ok: true, leftOpen, shift: await getShift(env, tenantId, b.engineer, date) }, headers);
  }
  /* POST /sla/shift/resume — reopen a finished day (emergency call-out after
     clocking off): clears clock_off_at so the timer runs again from the
     original start. The earlier clock-off press stays in the audit log. */
  if (subpath === "/shift/resume" && method === "POST") {
    const b = await readJson(request);
    if (!b.engineer) return jsonResponse({ error: "engineer required" }, headers, 400);
    const date = b.date || todayStr();
    const row = await getShift(env, tenantId, b.engineer, date);
    if (!row || !row.clock_on_at) return jsonResponse({ error: "No day to resume — start your day instead." }, headers, 404);
    await db.prepare(
      "UPDATE shifts SET clock_off_at=NULL WHERE tenant_id=? AND username=? AND date=?"
    ).bind(db.tenantId, b.engineer, date).run();
    return jsonResponse({ ok: true, shift: await getShift(env, tenantId, b.engineer, date) }, headers);
  }
  /* GET /sla/shifts  -> list recorded day sessions (office view), filterable */
  if (subpath === "/shifts" && method === "GET") {
    const engineer = searchParams.get("engineer");
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const conds = ["tenant_id = ?"], binds = [db.tenantId];
    if (engineer) { conds.push("username = ?"); binds.push(engineer); }
    if (from)     { conds.push("date >= ?");    binds.push(from); }
    if (to)       { conds.push("date <= ?");    binds.push(to); }
    let q = "SELECT * FROM shifts";
    q += " WHERE " + conds.join(" AND ");
    q += " ORDER BY date DESC, username ASC LIMIT 500";
    const { results } = await db.prepare(q).bind(...binds).all();
    return jsonResponse({ shifts: results || [] }, headers);
  }

  /* ===== Story Mode: weekly vehicle check ===== */
  if (subpath === "/vehicle-check" && method === "GET") {
    const engineer = searchParams.get("engineer") || "";
    const week = searchParams.get("week") || "";
    const row = (engineer && week)
      ? await db.prepare("SELECT * FROM vehicle_checks WHERE tenant_id=? AND username=? AND week=?").bind(db.tenantId, engineer, week).first()
      : null;
    return jsonResponse({ check: row || null }, headers);
  }
  if (subpath === "/vehicle-check" && method === "POST") {
    const b = await readJson(request);
    if (!b.engineer || !b.week) return jsonResponse({ error: "engineer and week required" }, headers, 400);
    await db.prepare(`
      INSERT INTO vehicle_checks (tenant_id, username, week, vehicle, checked_at, safe_to_drive, items, note)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(username, week) DO UPDATE SET
        vehicle=excluded.vehicle, checked_at=excluded.checked_at,
        safe_to_drive=excluded.safe_to_drive, items=excluded.items, note=excluded.note
    `).bind(db.tenantId, b.engineer, b.week, b.vehicle || null, new Date().toISOString(),
            b.safeToDrive ? 1 : 0, JSON.stringify(b.items || {}), b.note || null).run();
    return jsonResponse({ ok: true }, headers, 201);
  }

  /* GET /sla/jobs-diag?id=… — admin diagnostic: how a job id is really stored.
     Compares the exact by-id lookup with a scan of every job, showing each
     candidate id in hex so invisible characters are visible. */
  if (subpath === "/jobs-diag" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    const perms = await permissionsFor(env, tenantId, sess.user.username);
    if (perms.FullAccess !== "Yes") return jsonResponse({ error: "Forbidden" }, headers, 403);
    const q = safeDecode(searchParams.get("id") || "");
    const hexOf = s => [...String(s)].map(c => c.codePointAt(0).toString(16).padStart(2, "0")).join(" ");
    const byId = q ? await getJob(env, tenantId, q) : null;
    const needle = q.toLowerCase();
    const near = (await listJobs(env, tenantId))
      .filter(j => String(j.id).toLowerCase().includes(needle) || String(j.helpdeskRef || "").toLowerCase().includes(needle))
      .slice(0, 5)
      .map(j => ({ id: j.id, idHex: hexOf(j.id), ref: j.helpdeskRef, status: j.status, exactMatch: j.id === q }));
    return jsonResponse({ ok: true, lookedUp: q, lookedUpHex: hexOf(q), foundById: !!byId, similar: near }, headers);
  }

  /* PUT /sla/job/{id} (scheduler drag/drop) */
  if (subpath.startsWith("/job/") && method === "PUT") {
    const id = safeDecode(subpath.split("/").filter(Boolean)[1]);
    if (!id) return jsonResponse({ error: "Missing ID" }, headers, 400);
    const body = await readJson(request);
    { const bad = badScheduleIn(body); if (bad) return jsonResponse({ error: bad }, headers, 400); }
    const patch = {
      scheduledAt: body.scheduledStart || body.scheduledAt,
      scheduledEnd: body.scheduledEnd,
      durationMinutes: body.durationMinutes,
      assignedEngineers: Array.isArray(body.assignedEngineers)
        ? body.assignedEngineers.filter(Boolean)
        : (body.assignedTo !== undefined ? (body.assignedTo ? [body.assignedTo] : []) : undefined),
      release: body.release,
      changedBy: body.changedBy || "scheduler"
    };
    const before = await getJob(env, tenantId, id);
    const updated = await patchJob(env, tenantId, id, patch, ctx);
    if (updated) ctx?.waitUntil(reconcileRelease(env, tenantId, updated).catch(() => {}));
    if (updated) ctx?.waitUntil(trackJobTime(env, tenantId, sess?.user?.username, before, updated));
    if (updated) ctx?.waitUntil(maybeReissueAfterRemedial(env, tenantId, before, updated).catch(() => {}));
    if (updated) ctx?.waitUntil(maybeOpenFiveYearRemedial(env, tenantId, before, updated).catch(() => {}));
    return updated
      ? jsonResponse(decorateJobWithLiveSla(updated), headers)
      : jsonResponse({ error: "Not found" }, headers, 404);
  }

  /* /sla/jobs/{id}/... */
  if (subpath.startsWith("/jobs/")) {
    const parts = subpath.split("/").filter(Boolean); // [jobs, id, sub]
    // Pages send encodeURIComponent(job.id); pathname keeps it percent-encoded.
    // Decode so ids with spaces/commas/etc. (e.g. zap references) resolve.
    const id = safeDecode(parts[1]);
    if (!id) return jsonResponse({ error: "Missing ID" }, headers, 400);

    // GET /sla/jobs/{id}/export  -> downloadable HTML
    if (method === "GET" && parts[2] === "export") {
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const decorated = decorateJobWithLiveSla(job);
      const files = await getJobFilesPublicList(env, id, url.origin);
      const html = buildJobExportHtml(decorated, files, resolveLogo(env));
      const filename = `Job-${safeRef(decorated, id)}.html`;
      return new Response(html, { status: 200, headers: {
        ...headers, "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store"
      }});
    }

    // GET /sla/jobs/{id}/export.pdf  -> downloadable PDF
    if (method === "GET" && parts[2] === "export.pdf") {
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const decorated = decorateJobWithLiveSla(job);
      const files = await getJobFilesPublicList(env, id, url.origin);
      const html = buildJobExportHtml(decorated, files, resolveLogo(env));
      const filename = `Job-${safeRef(decorated, id)}.pdf`;
      if (!env.PDFSHIFT_API_KEY) return jsonResponse({ error: "Missing PDFSHIFT_API_KEY" }, headers, 500);
      const pdf = await htmlToPdf(env, html);
      if (!pdf.ok) return jsonResponse({ error: "PDF generation failed" }, headers, 500);
      return new Response(pdf.buffer, { status: 200, headers: {
        ...headers, "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store"
      }});
    }

    // GET /sla/jobs/{id}/sheet.pdf?type=mostlane|client
    //   A real, downloadable vector Job Sheet PDF built server-side (no external
    //   HTML-to-PDF service, no browser print). Photos are embedded as the small
    //   JPEG thumbnails so the file stays lean; the drawn signature is a PNG so it
    //   can't be embedded — the sign-off (who + when) is rendered as text.
    if (method === "GET" && parts[2] === "sheet.pdf") {
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const j = decorateJobWithLiveSla(job);
      const copyType = (searchParams.get("type") === "client") ? "client" : "mostlane";
      const cfg = {}; try { (await getSheetConfig(env, tenantId)).forEach(f => { cfg[f.key] = f; }); } catch {}
      const shown = (key) => !(cfg[key] && cfg[key][copyType] === false);

      const fmtDT = (v) => { if (!v) return ""; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); };
      const fmtD = (v) => { if (!v) return ""; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", year: "numeric" }); };
      const nm = (s) => String(s || "").replace(/\./g, " ").replace(/\s+/g, " ").trim();
      const fmtDur = (min) => { min = Math.round(min || 0); const h = Math.floor(min / 60), m = min % 60; return h ? `${h}h ${m}m` : `${m}m`; };

      const jobNo = (String(j.id || "").match(/^([A-Za-z]?\d+(?:\/\d+)?)-/) || [])[1] || j.helpdeskRef || j.id;
      const engs = (Array.isArray(j.assignedEngineers) && j.assignedEngineers.length)
        ? j.assignedEngineers.map(nm).join(", ") : nm(j.assignedTo);
      const siteAddr = [j.address, j.postcode].filter(Boolean).join(", ");
      const { customer: customerName, siteName: fullSiteName } = await resolveSiteMeta(env, tenantId, j);
      const allRows = [
        ["jobDate", "Job date", j.scheduledAt ? fmtD(j.scheduledAt) : fmtD(j.raisedAt)],
        ["priority", "Priority", j.priority],
        ["status", "Status", j.status],
        ["engineer", "Engineer", engs],
        ["customer", "Customer", customerName],
        ["contactPerson", "Site contact", j.contactPerson || j.contact || ""],
        ["contactPhone", "Telephone", j.telephone || j.phone || ""],
        ["contactEmail", "Email", j.email || ""],
      ];
      const details = allRows.filter(r => shown(r[0])).map(r => [r[1], r[2]]);
      const siteAddress = shown("siteAddress") ? siteAddr : "";

      // SLA (hidden for projects / no target).
      const isProject = /^p\d/i.test(String(j.siteCode || "")) || /project/i.test(String(j.storeType || "") + String(j.client || ""));
      const sla = (!isProject && j.targetAt && shown("sla"))
        ? { met: j.sla ? j.sla.state !== "BREACHED" : true, target: fmtDT(j.targetAt) } : null;

      // Time on job from status history (Travelling / In Progress intervals).
      let travelling = 0, onsite = 0;
      const hist = (Array.isArray(j.statusHistory) ? j.statusHistory : []).slice()
        .filter(e => e && e.at).sort((a, b) => new Date(a.at) - new Date(b.at));
      for (let i = 0; i < hist.length - 1; i++) {
        const mins = (new Date(hist[i + 1].at) - new Date(hist[i].at)) / 60000;
        if (!(mins > 0) || mins > 24 * 60) continue;
        const st = String(hist[i].status || "").toLowerCase();
        if (st.includes("travel")) travelling += mins;
        else if (st.includes("progress")) onsite += mins;
      }
      const total = travelling + onsite;
      const time = (total && shown("timeSpent")) ? { travelling: travelling ? fmtDur(travelling) : "", onsite: onsite ? fmtDur(onsite) : "", total: fmtDur(total) } : null;

      const timeline = shown("timeline") ? hist.map(e => ({ status: e.status, at: fmtDT(e.at), by: nm(e.by) })) : [];
      const notes = shown("notes") ? (j.events || [])
        .filter(e => e && e.type === "note" && typeof e.note === "string" && e.note.trim() && e.note !== "undefined")
        .sort((a, b) => new Date(a.at) - new Date(b.at))
        .map(n => ({ note: n.note, by: nm(n.by) || "Engineer", at: n.at ? fmtDT(n.at) : "" })) : [];

      // Risk assessment (mirrors the on-screen sheet's #ra render).
      let ra = null;
      if (shown("riskAssessment") && j.riskAssessment) {
        const r = j.riskAssessment;
        if (r.skipped) ra = { skipped: true, by: nm(r.by) };
        else {
          const okRe = /^(ok|yes|safe|n\/?a|na|none|controlled)$/i;
          const safe = (r.declarations && r.declarations.safeToProceed !== undefined) ? r.declarations.safeToProceed
            : (r.safeToProceed !== undefined ? r.safeToProceed : r.safe);
          ra = {
            hazards: Array.isArray(r.hazards) ? r.hazards.map(h => ({ item: h.item, ok: okRe.test(String(h.answer || "")) })) : [],
            safe: !!safe,
            notes: r.notes || r.note || "",
            by: nm(r.name || r.by || ""),
            at: r.at ? fmtDT(r.at) : "",
          };
        }
      }

      // Photos — fetch the small thumbnail bytes (fallback full-res), with stage.
      let photos = [];
      if (env.JOB_FILES && shown("photos")) {
        try {
          const listed = await env.JOB_FILES.list({ prefix: `jobs/${id}/photos/`, include: ["customMetadata"] });
          const objs = (listed.objects || []).filter(o => !o.key.endsWith(".thumb"));
          const thumbSet = new Set((listed.objects || []).filter(o => o.key.endsWith(".thumb")).map(o => o.key));
          const overrides = (j && j.photoStages) || {};
          for (const o of objs) {
            const fn = o.key.split("/").pop();
            const stage = overrides[fn] || (o.customMetadata && o.customMetadata.stage) || "";
            const srcKey = thumbSet.has(o.key + ".thumb") ? o.key + ".thumb" : o.key;
            let bytes = null;
            try { const r = await env.JOB_FILES.get(srcKey); if (r) bytes = new Uint8Array(await r.arrayBuffer()); } catch {}
            if (bytes) photos.push({ bytes, stage });
          }
        } catch {}
      }

      let signature = null;
      if (shown("signature") && j.signature && j.signature.fileKey && j.signature.signedBy) {
        signature = { signedBy: nm(j.signature.signedBy), signedAt: fmtDT(j.signature.signedAt), image: null };
        // Decode the drawn signature PNG so it embeds in the PDF (flattened onto
        // white). Best-effort — falls back to the text sign-off if it can't read.
        if (env.JOB_FILES) {
          try {
            const o = await env.JOB_FILES.get(j.signature.fileKey);
            if (o) { const dec = await decodePngToRgb(new Uint8Array(await o.arrayBuffer()), { signature: true }); if (dec) signature.image = dec; }
          } catch {}
        }
      }

      let logo = null; try { logo = logoBytes(); } catch {}
      const pdf = buildJobSheetPdf({
        jobNo, copyType, title: shown("jobName") ? (fullSiteName || "Job") : "", showJobNo: shown("jobId"),
        subtitle: j.scheduledAt ? fmtDT(j.scheduledAt) : fmtDT(j.raisedAt),
        details, siteAddress, description: shown("description") ? (j.description || j.summary || j.title || "") : "",
        sla, time, timeline, notes, ra, photos, signature,
        showSignoff: shown("signature"),
      }, { logo });

      // Filename is the job number only (e.g. "28246-3.pdf"; a slash can't be in a
      // filename so it becomes a dash).
      const filename = String(jobNo || safeRef(j, id)).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") + ".pdf";
      return new Response(pdf, { status: 200, headers: {
        ...headers, "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store"
      }});
    }

    // POST /sla/jobs/{id}/files?filename=  -> upload photo to R2
    if (parts[2] === "files" && method === "POST") {
      const filename = searchParams.get("filename");
      // A truncated multipart body (an upload cut off on weak signal) makes
      // request.formData() throw "No initial boundary string". That's a BAD
      // REQUEST from a dropped connection, not a server fault — return 400 so it
      // isn't logged as a 500 error/alert; the client keeps the photo and retries.
      let form;
      try { form = await request.formData(); }
      catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
      const file = form.get("file");
      if (!filename || !file) return jsonResponse({ error: "Missing file" }, headers, 400);
      // Before / During / After label the engineer picks with the photo slider.
      const stageIn = searchParams.get("stage");
      const stage = PHOTO_STAGES.includes(stageIn) ? stageIn : "";
      const key = `jobs/${id}/photos/${filename}`;
      // Uploading by a stable filename makes an offline retry idempotent — the
      // same photo overwrites its own object rather than creating a duplicate.
      await env.JOB_FILES.put(key, file.stream(), {
        httpMetadata: { contentType: file.type },
        customMetadata: stage ? { stage } : undefined
      });
      // A client-shrunk thumbnail rides along → stored as <key>.thumb so the photo
      // grid loads a tiny image instead of the full-res one.
      const thumb = form.get("thumb");
      if (thumb && typeof thumb.stream === "function") {
        try { await env.JOB_FILES.put(key + ".thumb", thumb.stream(), { httpMetadata: { contentType: thumb.type || "image/jpeg" } }); } catch {}
      }
      return jsonResponse({ ok: true, publicURL: await r2Url(env, key, url.origin), stage }, headers, 201);
    }

    // GET /sla/jobs/{id}/files  -> list photos (with their Before/During/After tag)
    if (parts[2] === "files" && method === "GET") {
      const listed = await env.JOB_FILES.list({ prefix: `jobs/${id}/photos/`, include: ["customMetadata"] });
      // Admin recategorisations live in job.photoStages (overrides the R2 tag set at
      // upload) so a photo can be re-stamped without rewriting the R2 object.
      let overrides = {}, jobSig = null, customerName = "";
      try { const j = await getJob(env, tenantId, id); overrides = (j && j.photoStages) || {}; jobSig = j && j.signature; if (j) customerName = await resolveCustomerName(env, tenantId, j); } catch {}
      // A small <key>.thumb rides alongside each photo (client-generated on upload,
      // or backfilled). The grid loads the thumb, not the full-res original, so it
      // stays fast even with many photos. Filter out the .thumb objects themselves.
      const objs = (listed.objects || []).filter(o => !o.key.endsWith(".thumb"));
      const thumbSet = new Set((listed.objects || []).filter(o => o.key.endsWith(".thumb")).map(o => o.key));
      const files = [];
      for (const o of objs) {
        const name = o.key.split("/").pop();
        files.push({
          name,
          key: o.key,
          publicURL: await r2Url(env, o.key, url.origin),
          thumb: await signedFileUrl(env, url.origin, "/sla/site/thumb", o.key),
          hasThumb: thumbSet.has(o.key + ".thumb"),
          stage: overrides[name] || (o.customMetadata && o.customMetadata.stage) || ""
        });
      }
      // The customer signature (PNG) — serve it through the signed worker route
      // too, so it loads even where the raw R2 public URL is blocked (the on-screen
      // sheet was showing an empty box because it used the public URL directly).
      const out = { files, customerName };
      if (jobSig && jobSig.fileKey && jobSig.fileKey !== "local") {
        out.signature = {
          signedBy: jobSig.signedBy || "",
          signedAt: jobSig.signedAt || "",
          url: await signedFileUrl(env, url.origin, "/sla/site/thumb", jobSig.fileKey),
          publicURL: await r2Url(env, jobSig.fileKey, url.origin),
        };
      }
      return jsonResponse(out, headers);
    }

    // DELETE /sla/jobs/{id}/files?key=  (or ?filename=)  -> remove a job photo.
    // FULL ACCESS ONLY — office/admins clean up photos an engineer added; the real
    // actor is recorded in audit_log even though the office can attribute notes to
    // others. Only ever deletes within THIS job's own photo folder.
    if (parts[2] === "files" && method === "DELETE") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isFullAccess(env, tenantId, sess))) return jsonResponse({ error: "Only Full Access can delete photos." }, headers, 403);
      let key = searchParams.get("key") || "";
      if (!key) { const fn = searchParams.get("filename"); if (fn) key = `jobs/${id}/photos/${fn}`; }
      if (!key.startsWith(`jobs/${id}/photos/`)) return jsonResponse({ error: "Bad key" }, headers, 400);
      try { await env.JOB_FILES.delete(key); await env.JOB_FILES.delete(key + ".thumb"); } catch {}
      // Drop any admin photo-stage override that pointed at the removed file.
      try {
        const j = await getJob(env, tenantId, id);
        const name = key.split("/").pop();
        if (j && j.photoStages && name in j.photoStages) { delete j.photoStages[name]; j.updatedAt = new Date().toISOString(); await saveJob(env, tenantId, j); }
      } catch {}
      return jsonResponse({ ok: true, key }, headers);
    }

    // ---- Job DOCUMENTS (PDFs etc.) attached to THIS JOB ONLY ----------------
    // Stored under jobs/<id>/docs/ — deliberately NOT the sitedocs/ prefix and
    // never injected into /sla/site/docs, so a document added here stays on the
    // job and does NOT appear against the site. Any logged-in user may add/list;
    // Full Access deletes. Served (inline, CORS) through the signed /sla/site/doc
    // route, which already streams jobs/ keys.
    // POST /sla/jobs/{id}/docs  (multipart: file, filename?, label?)
    if (parts[2] === "docs" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      let form;
      try { form = await request.formData(); }
      catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
      const file = form.get("file");
      if (!file || typeof file.stream !== "function") return jsonResponse({ error: "Missing file" }, headers, 400);
      const raw = String(form.get("filename") || file.name || "document");
      const base = (raw.replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 120)) || "document";
      const label = String(form.get("label") || base).slice(0, 200);
      const key = `jobs/${id}/docs/${Date.now()}-${base}`;
      await env.JOB_FILES.put(key, file.stream(), {
        httpMetadata: { contentType: file.type || "application/octet-stream" },
        customMetadata: { label, by: (sess.user && sess.user.username) || "" }
      });
      return jsonResponse({ ok: true, key }, headers, 201);
    }

    // GET /sla/jobs/{id}/docs  -> list the job's attached documents (signed URLs)
    if (parts[2] === "docs" && method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const listed = await env.JOB_FILES.list({ prefix: `jobs/${id}/docs/`, include: ["customMetadata", "httpMetadata"] });
      const files = [];
      for (const o of (listed.objects || [])) {
        const nm = o.key.split("/").pop().replace(/^\d+-/, "");
        files.push({
          key: o.key,
          name: (o.customMetadata && o.customMetadata.label) || nm,
          by: (o.customMetadata && o.customMetadata.by) || "",
          size: o.size,
          uploaded: o.uploaded ? new Date(o.uploaded).toISOString() : "",
          type: (o.httpMetadata && o.httpMetadata.contentType) || "",
          url: await signedFileUrl(env, url.origin, "/sla/site/doc", o.key)
        });
      }
      files.sort((a, b) => String(b.uploaded).localeCompare(String(a.uploaded)));
      return jsonResponse({ files }, headers);
    }

    // DELETE /sla/jobs/{id}/docs?key=  -> remove a job document (Full Access only)
    if (parts[2] === "docs" && method === "DELETE") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isFullAccess(env, tenantId, sess))) return jsonResponse({ error: "Only Full Access can delete job documents." }, headers, 403);
      const key = searchParams.get("key") || "";
      if (!key.startsWith(`jobs/${id}/docs/`)) return jsonResponse({ error: "Bad key" }, headers, 400);
      try { await env.JOB_FILES.delete(key); } catch {}
      return jsonResponse({ ok: true, key }, headers);
    }

    // POST /sla/jobs/{id}/audit-photo  -> attach a photo to a site-audit checklist
    // item. stage=ref (office reference/before) OR stage=done (engineer completion,
    // which marks the item complete). Multipart: file, thumb?, itemId, stage.
    if (parts[2] === "audit-photo" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      let form;
      try { form = await request.formData(); }
      catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
      const file = form.get("file");
      const itemId = String(form.get("itemId") || searchParams.get("itemId") || "");
      const stageRaw = String(form.get("stage") || searchParams.get("stage") || "done");
      const stage = (stageRaw === "ref" || stageRaw === "extra") ? stageRaw : "done";
      if (!file || !itemId) return jsonResponse({ error: "Missing file or itemId" }, headers, 400);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const item = (job.auditItems || []).find(it => it && it.id === itemId);
      if (!item) return jsonResponse({ error: "Unknown audit item" }, headers, 404);
      const fn = `${stage}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const key = `jobs/${id}/audit/${itemId}/${fn}`;
      await env.JOB_FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || "image/jpeg" } });
      const thumb = form.get("thumb");
      if (thumb && typeof thumb.stream === "function") {
        try { await env.JOB_FILES.put(key + ".thumb", thumb.stream(), { httpMetadata: { contentType: thumb.type || "image/jpeg" } }); } catch {}
      }
      if (stage === "ref") {
        item.refPhotos = Array.isArray(item.refPhotos) ? item.refPhotos : [];
        item.refPhotos.push(key);
      } else if (stage === "extra") {
        // An additional on-site photo the engineer added to this item (beyond
        // the single completion shot) — never changes the done state.
        item.extraPhotos = Array.isArray(item.extraPhotos) ? item.extraPhotos : [];
        item.extraPhotos.push(key);
      } else {
        item.donePhoto = key; item.done = true;
        item.doneAt = new Date().toISOString();
        item.doneBy = (sess.user && sess.user.username) || "";
      }
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
      const remaining = (job.auditItems || []).filter(it => !(it.done && it.donePhoto)).length;
      return jsonResponse({ ok: true, itemId, stage, key, url: await r2Url(env, key, url.origin),
        thumb: await r2Thumb(env, key, url.origin), done: !!item.done, remaining }, headers, 201);
    }

    // POST /sla/jobs/{id}/audit-item  -> item tweaks: undo a completion, or remove
    // a reference photo. JSON { itemId, undo?, removeRef? (key) }.
    if (parts[2] === "audit-item" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const b = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const item = (job.auditItems || []).find(it => it && it.id === String(b.itemId || ""));
      if (!item) return jsonResponse({ error: "Unknown audit item" }, headers, 404);
      if (b.undo) {
        if (item.donePhoto) { try { await env.JOB_FILES.delete(item.donePhoto); await env.JOB_FILES.delete(item.donePhoto + ".thumb"); } catch {} }
        item.done = false; item.donePhoto = null; item.doneAt = null; item.doneBy = null;
      }
      if (b.removeRef) {
        item.refPhotos = (item.refPhotos || []).filter(k => k !== b.removeRef);
        try { await env.JOB_FILES.delete(b.removeRef); await env.JOB_FILES.delete(b.removeRef + ".thumb"); } catch {}
      }
      if (b.removeExtra) {
        item.extraPhotos = (item.extraPhotos || []).filter(k => k !== b.removeExtra);
        try { await env.JOB_FILES.delete(b.removeExtra); await env.JOB_FILES.delete(b.removeExtra + ".thumb"); } catch {}
      }
      // Optional per-item note (engineer or office) — an added extra, never gates
      // completion (the photo is what's required). Anyone on the job can set it.
      if ("note" in b) {
        item.note = String(b.note || "").slice(0, 2000);
        item.noteBy = (sess.user && sess.user.username) || "";
        item.noteAt = new Date().toISOString();
      }
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
      return jsonResponse({ ok: true, itemId: item.id, done: !!item.done, note: item.note || "" }, headers);
    }

    // POST /sla/jobs/{id}/remedial-photo  -> attach a photo to a remedial item on an
    // electrical-test job. Multipart: file, thumb?, itemId. Returns the R2 key; the
    // client adds it to the item's photos and PATCHes the remedials.
    if (parts[2] === "remedial-photo" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      let form;
      try { form = await request.formData(); }
      catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
      const file = form.get("file");
      const itemId = String(form.get("itemId") || searchParams.get("itemId") || "").replace(/[^\w-]/g, "") || "misc";
      if (!file) return jsonResponse({ error: "Missing file" }, headers, 400);
      const fn = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const key = `jobs/${id}/remedial/${itemId}/${fn}`;
      await env.JOB_FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || "image/jpeg" } });
      const thumb = form.get("thumb");
      if (thumb && typeof thumb.stream === "function") {
        try { await env.JOB_FILES.put(key + ".thumb", thumb.stream(), { httpMetadata: { contentType: thumb.type || "image/jpeg" } }); } catch {}
      }
      return jsonResponse({ ok: true, key, url: await r2Url(env, key, url.origin), thumb: await r2Thumb(env, key, url.origin) }, headers, 201);
    }

    // DELETE /sla/jobs/{id}/remedial-photo?key=  -> remove a remedial photo from R2.
    if (parts[2] === "remedial-photo" && method === "DELETE") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const key = searchParams.get("key") || "";
      if (key.startsWith(`jobs/${id}/remedial/`)) {
        try { await env.JOB_FILES.delete(key); await env.JOB_FILES.delete(key + ".thumb"); } catch {}
      }
      return jsonResponse({ ok: true }, headers);
    }

    // POST /sla/jobs/{id}/create-works-job  -> turn an electrical-test job's remedials
    // into a NEW unassigned site-audit works job. Each remedial becomes an audit item
    // (code + description as the text, the engineer's photos copied in as the item's
    // reference photos). Duration + material cost are NOT carried across (they're
    // pricing info, kept off the works job). FullAccess | SLAAdmin.
    if (parts[2] === "create-works-job" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const src = await getJob(env, tenantId, id);
      if (!src) return jsonResponse({ error: "Not found" }, headers, 404);
      // The office picks which remedials go on the works job (defaults to C1/C2/FI
      // client-side). `itemIds` limits the set; absent = all with content.
      const wbody = await readJson(request).catch(() => ({}));
      const pickIds = Array.isArray(wbody && wbody.itemIds) ? wbody.itemIds.map(String) : null;
      const res = await createWorksJobFromRemedials(env, tenantId, src, { pickIds, by: (sess.user && sess.user.username) || "system" });
      if (res.error) return jsonResponse({ error: res.error }, headers, res.status || 400);
      return jsonResponse(res.existing
        ? { ok: true, existing: true, id: res.id, ref: res.ref }
        : { ok: true, id: res.id, ref: res.ref, items: res.items }, headers, res.existing ? 200 : 201);
    }

    // POST /sla/jobs/{id}/revisit — clone a completed/closed job into a NEW job for a
    // re-visit: fresh date/time + engineer(s), CARRYING the original visit's evidence
    // across (photos, signature, notes, risk assessment — files copied + re-pathed to
    // the new id), linked to the original so all visits are grouped (and cost
    // individually + combined). The status history starts fresh (Scheduled). Admin.
    if (parts[2] === "revisit" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const src = await getJob(env, tenantId, id);
      if (!src) return jsonResponse({ error: "Not found" }, headers, 404);
      const rb = await readJson(request).catch(() => ({}));
      const scheduledAt = rb.scheduledAt && Number.isFinite(Date.parse(rb.scheduledAt)) ? new Date(rb.scheduledAt).toISOString() : undefined;
      const durationMinutes = rb.durationMinutes ? Math.max(15, Number(rb.durationMinutes)) : (src.durationMinutes || undefined);
      const engineers = Array.isArray(rb.assignedEngineers) ? rb.assignedEngineers.filter(Boolean)
        : (Array.isArray(src.assignedEngineers) ? src.assignedEngineers.slice() : []);
      // Optional re-visit note (e.g. the snag): when given it becomes the PRIMARY
      // description, with the original visit's description kept below as secondary.
      const rvNote = String(rb.revisitNote || rb.note || "").trim().slice(0, 4000);
      const oldDesc = String(src.description || "").trim();
      const description = rvNote
        ? (rvNote + (oldDesc ? "\n\n— Original job —\n" + oldDesc : ""))
        : oldDesc;
      const job = await cloneJobAsVisit(env, tenantId, src, { description, scheduledAt, durationMinutes, assignedEngineers: engineers, changedBy: (sess.user && sess.user.username) || "system" });
      const groupId = job.visitGroupId || src.id;
      ctx?.waitUntil(reconcileRelease(env, tenantId, job).catch(() => {}));
      return jsonResponse({ ok: true, id: job.id, ref: job.helpdeskRef, status: job.status, visitGroupId: groupId }, headers, 201);
    }

    // GET /sla/jobs/{id}/visits — every job in this job's re-visit group (original +
    // all re-visits), oldest first, for the office "Visits" panel.
    if (parts[2] === "visits" && method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const src = await getJob(env, tenantId, id);
      if (!src) return jsonResponse({ error: "Not found" }, headers, 404);
      const groupId = src.visitGroupId || src.id;
      const all = await listJobs(env, tenantId);
      const money = await canSeeMoney(env, tenantId, sess.user.username);
      const groupJobs = all.filter(j => j && (((j.visitGroupId || j.id) === groupId) || j.revisitOf === groupId));
      const visits = groupJobs
        .map(j => ({ id: j.id, ref: j.helpdeskRef || j.id, status: j.status || "",
          scheduledAt: j.scheduledAt || null, raisedAt: j.raisedAt || null, closedAt: j.closedAt || null,
          isRoot: j.id === groupId, current: j.id === src.id,
          orderNumber: j.orderNumber || null, ...(money ? { orderValue: j.orderValue ?? null } : {}),
          engineers: Array.isArray(j.assignedEngineers) ? j.assignedEngineers : [] }))
        .sort((a, b) => new Date(a.scheduledAt || a.raisedAt || 0) - new Date(b.scheduledAt || b.raisedAt || 0));
      const history = buildIncidentHistory(groupJobs, money);
      return jsonResponse({ ok: true, groupId, visits, history }, headers);
    }

    // GET /sla/jobs/{id}/series — the other days in this job's recurring series
    // (same seriesId). Powers the "delete just this day / the whole series?"
    // prompt so the office can see how many days it would affect. Empty when the
    // job isn't part of a series.
    if (parts[2] === "series" && method === "GET") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const src = await getJob(env, tenantId, id);
      if (!src) return jsonResponse({ error: "Not found" }, headers, 404);
      if (!src.seriesId) return jsonResponse({ ok: true, seriesId: null, jobs: [] }, headers);
      const all = await listJobs(env, tenantId, { includeDormant: true });
      const jobs = all.filter(j => j && j.seriesId === src.seriesId)
        .map(j => ({ id: j.id, ref: j.helpdeskRef || j.id, siteName: j.siteName || "",
          status: j.status || "", scheduledAt: j.scheduledAt || null, current: j.id === src.id }))
        .sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0));
      return jsonResponse({ ok: true, seriesId: src.seriesId, jobs }, headers);
    }

    // POST /sla/jobs/{id}/photo-stage  -> admin recategorises a photo's stage
    // (Before/During/After). Stored as a job.photoStages override; no R2 rewrite.
    if (parts[2] === "photo-stage" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const { filename, stage } = await readJson(request);
      if (!filename) return jsonResponse({ error: "filename required" }, headers, 400);
      const st = PHOTO_STAGES.includes(stage) ? stage : "";
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      job.photoStages = job.photoStages || {};
      if (st) job.photoStages[filename] = st; else delete job.photoStages[filename];
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
      return jsonResponse({ ok: true, filename, stage: st }, headers);
    }

    // POST /sla/jobs/{id}/signature  -> save signature PNG to R2 + attach to job
    if (parts[2] === "signature" && method === "POST") {
      const { signedBy, signedAt, signatureBase64, opId } = await readJson(request);
      if (!signedBy || !signatureBase64) return jsonResponse({ error: "Missing signature data" }, headers, 400);
      // Offline replay guard: don't store a second signature for the same op.
      if (opId && !(await firstTime(env, tenantId, opId, "sig:" + id))) {
        const cur = await getJob(env, tenantId, id);
        return jsonResponse({ ok: true, duplicate: true, key: cur && cur.signature ? cur.signature.fileKey : null }, headers);
      }
      const base64 = signatureBase64.split(",")[1];
      const binary = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const key = `jobs/${id}/signature/${Date.now()}.png`;
      await env.JOB_FILES.put(key, binary, { httpMetadata: { contentType: "image/png" } });
      const job = await getJob(env, tenantId, id);
      if (job) {
        job.signature = { signedBy, signedAt, fileKey: key };
        job.updatedAt = new Date().toISOString();
        await saveJob(env, tenantId, job);
      }
      return jsonResponse({ ok: true, key, publicURL: await r2Url(env, key, url.origin) }, headers, 201);
    }

    // POST /sla/jobs/{id}/hold-approve  — an admin OKs a parked job. It becomes
    // a valid end point, unblocking the engineer, who is notified.
    if (parts[2] === "hold-approve" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      const requestedBy = (job.hold && job.hold.approval && job.hold.approval.requestedBy) || "";
      job.hold = job.hold || {};
      job.hold.approval = { state: "approved", requestedBy, by: sess.user.username, at: now };
      job.statusHistory ||= [];
      job.statusHistory.push({ status: "On Hold — approved", at: now, by: sess.user.username });
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      const eng = requestedBy || assignedList(job)[0];
      if (eng) ctx?.waitUntil(sendToUser(env, tenantId, eng, {
        title: "On-hold approved",
        body: `${job.helpdeskRef || id} was approved to stay on hold — you're clear to move on.`,
        url: "/engineer-jobs.html", tag: "hold-decided:" + id
      }));
      // Dealt with — flip the "approval needed" alert to the outcome for EVERY admin.
      ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "hold-approve:" + id, {
        title: "On-hold approved",
        body: `${job.helpdeskRef || id} — ✅ approved by ${sess.user.username}.`
      }));
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/hold-reject  — an admin refuses the hold; the job goes
    // back to In Progress and the engineer must finish it. {reason}
    if (parts[2] === "hold-reject" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const body = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      const requestedBy = (job.hold && job.hold.approval && job.hold.approval.requestedBy) || "";
      job.hold = job.hold || {};
      job.hold.approval = { state: "rejected", requestedBy, by: sess.user.username, at: now, reason: String(body.reason || "").slice(0, 300) };
      job.status = "In Progress";
      job.statusHistory ||= [];
      job.statusHistory.push({ status: "In Progress", at: now, by: sess.user.username });
      job.events ||= [];
      job.events.push({ at: now, by: sess.user.username, type: "note", note: "On-hold rejected" + (body.reason ? ": " + body.reason : "") });
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      const eng = requestedBy || assignedList(job)[0];
      if (eng) ctx?.waitUntil(sendToUser(env, tenantId, eng, {
        title: "On-hold not approved",
        body: `${job.helpdeskRef || id}: ${body.reason || "the office needs this finished"} — tap to continue.`,
        url: "/job-view.html?jobId=" + encodeURIComponent(id), tag: "hold-decided:" + id
      }));
      // Dealt with — flip the "approval needed" alert to the outcome for EVERY admin.
      ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "hold-approve:" + id, {
        title: "On-hold declined",
        body: `${job.helpdeskRef || id} — ❌ sent back by ${sess.user.username}.`
      }));
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/ra-block — the engineer can't proceed safely. Flags
    // the job "Awaiting office" (a blocking, non-end-point state), alerts every
    // office/admin, and holds the engineer. The job does NOT start. {reason, items}
    if (parts[2] === "ra-block" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const b = await readJson(request);
      const reason = String(b.reason || "").trim();
      if (!reason) return jsonResponse({ error: "reason required" }, headers, 400);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      job.raBlock = {
        state: "open", reason: reason.slice(0, 500),
        items: Array.isArray(b.items) ? b.items.slice(0, 10).map(x => String(x).slice(0, 120)) : [],
        by: sess.user.username, at: now
      };
      job.statusHistory ||= [];
      job.statusHistory.push({ status: "Awaiting office (safety)", at: now, by: sess.user.username });
      job.events ||= [];
      job.events.push({ at: now, by: sess.user.username, type: "note", note: "Can't proceed safely: " + reason });
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
        title: "⚠ Safety flag — can't proceed",
        body: `${sess.user.username} can't proceed at ${job.helpdeskRef || id}: ${reason.slice(0, 80)}`,
        url: "/inbox.html", tag: "ra-block:" + id
      }, sess.user.username));
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/drainage {value:true|false|null} — office overrides the
    // drainage flag (null = back to the automatic keyword read).
    if (parts[2] === "drainage" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      if (b.value === true || b.value === false) job.drainage = b.value; else delete job.drainage;
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
      if (b.value === false) ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "drain:" + id, { body: "Marked not a drainage job by " + sess.user.username }).catch(() => {}));
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/subcontract {to:"metrorod"} — ONE press emails the job to
    // the subcontractor and stamps job.subcontract. Locked: a second press (anyone,
    // any device) returns {already:true} with who/when and sends nothing.
    // POST /sla/jobs/{id}/subcontract-preview {to, details?, test?} — exactly what the
    // order email will say, before anything is raised or sent. {test:true} emails that
    // preview to the person pressing it (marked TEST) — no PO, no lock, no record.
    if (parts[2] === "subcontract-preview" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const key = String(b.to || "metrorod").toLowerCase();
      const sc = (await getSubconConfig(env, tenantId))[key];
      if (!sc) return jsonResponse({ error: "Unknown subcontractor" }, headers, 400);
      if (!sc.to) return jsonResponse({ error: sc.name + " has no email address — add one on the Subcontractors page." }, headers, 400);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const fo = followOnState(job, b.followOn === true);
      if (b.followOn === true && !fo.on) return jsonResponse({ error: "This job hasn't been sent to a subcontractor yet — use Send to subcontractor." }, headers, 400);
      if (fo.on && fo.prior) {
        if (fo.sc.key !== key) return jsonResponse({ error: "Follow-on works go to the same subcontractor (" + (fo.sc.name || fo.sc.key) + ")." }, headers, 400);
        if ((fo.sc.status || "open") !== "done") return jsonResponse({ error: "Mark the first visit as done by " + (fo.sc.name || "them") + " before sending follow-on works." }, headers, 400);
      }
      const foPrevRef = fo.on ? followOnPrevRef(job, sc.poDigits) : "";
      // a follow-on always gets its OWN new PO (a failed follow-on attempt keeps the one it raised)
      const reused = (!fo.on || fo.retry) && job.subconPO && job.subconPO.key === key && job.subconPO.poNumber;
      let nextNo = null;
      if (!reused) { try { const { peekNextPoNumber } = await import("./po.js"); nextNo = await peekNextPoNumber(env); } catch {} }
      const poRef = reused ? formatPoRef(job.subconPO.poNumber, sc.poDigits) : nextNo ? formatPoRef(nextNo, sc.poDigits) : "[new PO no.]";
      let hours = 0;
      try { const cfg = await getConfig(env, tenantId); hours = (cfg.priorities && cfg.priorities[job.priority] && cfg.priorities[job.priority].hours) || 0; } catch {}
      const edited = typeof b.details === "string" ? b.details.slice(0, 4000) : null;
      const pOpts = edited != null ? { details: edited } : {};
      if (b.poOnly === true && b.done === true) pOpts.poDone = true;
      if (typeof b.target === "string") pOpts.target = b.target;   // per-email response-time override ("" hides it)
      if (fo.on) {
        if (edited == null) pOpts.details = followOnDefaultDetails(job, foPrevRef);
        if (typeof b.target !== "string") pOpts.target = "";       // no SLA clock on quoted follow-on works unless the office adds one
        pOpts.followOn = { quoteRef: String(b.quoteRef != null ? b.quoteRef : (fo.retry && fo.sc.quoteRef) || "").trim().slice(0, 60), prevRef: foPrevRef };
      }
      pOpts.addrPrefix = await siteAddrPrefix(env, tenantId, job);
      if (sc.declineLink) pOpts.declineUrl = await subconReplyUrl(env, url.origin, id, key, poRef, true);
      const mail = buildMetroRodEmail(job, hours, poRef, sc, pOpts);
      const warnings = [];
      if (!String(job.postcode || "").trim()) warnings.push("No postcode on the job.");
      if (String(job.telephone || "").replace(/\D/g, "").length < 7) warnings.push(sc.requirePhone ? "No valid phone number — you'll be asked for one when you send." : "No phone number on the job.");
      if (!String(mail.details || "").trim()) warnings.push("The details box is empty.");
      const out = { ok: true, name: sc.name, from: (await getSubconSender(env, tenantId)) || env.EMAIL_FROM || "Mostlane <no-reply@mostlane-portal.com>", to: sc.to, cc: sc.cc || [], replyTo: sc.replyTo || "",
        subject: mail.subject, html: mail.html, details: mail.details, target: mail.target, followOn: fo.on, quoteRef: fo.on ? pOpts.followOn.quoteRef : undefined, poNote: reused ? "Re-uses PO " + poRef + " (raised on an earlier attempt)."
          : nextNo ? "PO " + poRef + " is the next number — it is only raised when you press Send. If someone raises another PO first, the next free number is used."
          : "A new PO is raised in the PO system when you press Send; its number replaces [new PO no.].", warnings };
      if (b.test) {
        const u = await env.DB.prepare("SELECT email FROM users WHERE username = ?").bind(sess.user.username).first().catch(() => null);
        const me = u && String(u.email || "").trim();
        if (!me) return jsonResponse({ error: "There's no email address on your user — add one in Users Admin to get test copies." }, headers, 400);
        const ab = await collectSubconAttachments(env, tenantId, id, b);
        if (ab.error) return jsonResponse({ error: ab.error }, headers, 400);
        const r = await sendSubconMail(env, tenantId, { to: me, subject: "[TEST — not sent to " + sc.name + "] " + mail.subject, html: mail.html, attachments: ab.attachments });
        if (!r || !r.ok) return jsonResponse({ error: "Test email didn't send" + (r && r.error ? " — " + String(r.error).slice(0, 160) : "") }, headers, 502);
        out.testSentTo = me; out.testVia = r.via; out.testFrom = r.from; if (r.fallbackReason) out.testFallbackReason = r.fallbackReason;
      }
      return jsonResponse(out, headers);
    }

    if (parts[2] === "subcontract" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      // {name:"Handyman In Bristol"} with no `to` = record the hand-off only (no email —
      // the office has rung/emailed them itself, or raised a subcontractor PO).
      if (b.name && !b.to) {
        const name = String(b.name).trim().slice(0, 80);
        const job = await getJob(env, tenantId, id);
        if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
        if (job.subcontract && job.subcontract.sentAt && job.subcontract.status !== "returned" && job.subcontract.status !== "done")
          return jsonResponse({ ok: true, already: true, subcontract: job.subcontract }, headers);
        const now = new Date().toISOString();
        job.subcontract = { key: subKey(name), name, sentAt: now, sentBy: sess.user.username, manual: true, status: "open", note: String(b.note || "").slice(0, 300) };
        job.events ||= [];
        job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: `Handed to ${name} (no email sent from the portal)${b.note ? " — " + String(b.note).slice(0, 200) : ""}` });
        job.updatedAt = now;
        await saveJob(env, tenantId, job);
        ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "drain:" + id, { title: "🤝 Handed to " + name, body: `${job.helpdeskRef || id} — by ${sess.user.username}` }).catch(() => {}));
        const hj = await toSubconStatus(env, tenantId, id, sess.user.username, ctx);
        return jsonResponse({ ok: true, subcontract: hj.subcontract, job: decorateJobWithLiveSla(hj) }, headers);
      }
      const key = String(b.to || "metrorod").toLowerCase();
      const cfgAll = await getSubconConfig(env, tenantId);
      const sc = cfgAll[key];
      if (!sc) return jsonResponse({ error: "Unknown subcontractor" }, headers, 400);
      if (!sc.to) return jsonResponse({ error: sc.name + " has no email address — add one on the Subcontractors page." }, headers, 400);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      // Follow-on works {followOn:true}: a NEW order on a job they've already done —
      // its own PO + email, the first send kept in job.subcontractHistory.
      const fo = followOnState(job, b.followOn === true);
      if (b.followOn === true && !fo.on) return jsonResponse({ error: "This job hasn't been sent to a subcontractor yet — use Send to subcontractor." }, headers, 400);
      if (fo.on && fo.prior) {
        if (fo.sc.key !== key) return jsonResponse({ error: "Follow-on works go to the same subcontractor (" + (fo.sc.name || fo.sc.key) + ")." }, headers, 400);
        if ((fo.sc.status || "open") !== "done") return jsonResponse({ error: "Mark the first visit as done by " + (fo.sc.name || "them") + " before sending follow-on works." }, headers, 400);
      }
      const foPrior = fo.on && fo.prior ? fo.sc : null;                 // the record we're following on from
      const foPrevRef = fo.on ? followOnPrevRef(job, sc.poDigits) : "";
      const foPrevPo = foPrior ? String(foPrior.poNumber || "") : "";
      const foQuote = fo.on ? String(b.quoteRef != null ? b.quoteRef : (fo.retry && fo.sc.quoteRef) || "").trim().slice(0, 60) : "";
      const foVisit = fo.on ? (job.subcontractHistory || []).length + (foPrior ? 1 : 0) + 1 : 1;   // 2 = first follow-on
      // {poOnly:true}: they are ALREADY booked on the job (a contractor with a portal
      // login) — raise their PO and email it, and leave the job's own status alone.
      const poOnly = b.poOnly === true && !fo.on;
      const noPoYet = poOnly && job.subcontract && job.subcontract.manual && !job.subcontract.poNumber && (job.subcontract.key === key || job.subcontract.key === subKey(sc.name));   // handed over by hand, never given a PO
      if (poOnly && !noPoYet && job.subcontract && job.subcontract.sentAt && job.subcontract.status !== "returned" && job.subcontract.key !== key)
        return jsonResponse({ error: "This job is already recorded as with " + (job.subcontract.name || "another subcontractor") + ", so a second PO can't be sent from here. Raise it in the PO system against this job." }, headers, 409);
      if (!fo.on && !noPoYet && job.subcontract && job.subcontract.sentAt && job.subcontract.status !== "returned") return jsonResponse({ ok: true, already: true, subcontract: job.subcontract }, headers);
      // Phone gate — some subcontractors (Metro Rod) won't accept a job without a
      // valid phone number. The client may re-send with {phone}; we save it onto
      // the job (so the email carries it + it's kept) and only then proceed. No PO
      // is raised and nothing is locked until a valid number is present.
      if (sc.requirePhone) {
        const provided = String(b.phone || "").trim();
        if (provided && provided !== String(job.telephone || "").trim()) {
          job.telephone = provided; job.updatedAt = new Date().toISOString();
          await saveJob(env, tenantId, job);
        }
        if (String(job.telephone || "").replace(/\D/g, "").length < 7) {
          return jsonResponse({ error: sc.name + " won’t accept a job without a valid phone number. Add a site contact number and try again.", needPhone: true, site: job.siteName || job.siteCode || "" }, headers, 400);
        }
      }
      // Collect any attachments (job photos by key + new uploads) BEFORE raising a PO
      // or taking the lock, so a size problem fails cleanly with nothing side-effected.
      const ab = await collectSubconAttachments(env, tenantId, id, b);
      if (ab.error) return jsonResponse({ error: ab.error }, headers, 400);
      const lockId = "subcon:" + key + ":" + id + (fo.on ? ":fo" + foVisit : "");   // one lock per visit
      if (!(await firstTime(env, tenantId, lockId, "subcontract"))) {
        const fresh = await getJob(env, tenantId, id);
        return jsonResponse({ ok: true, already: true, subcontract: (fresh && fresh.subcontract) || { name: sc.name, sentBy: "someone else", sentAt: null } }, headers);
      }
      const unlock = () => env.DB.prepare("DELETE FROM idempotency WHERE op_id=?").bind(lockId).run().catch(() => {});
      // Raise a LEGITIMATE subcontractor PO in the PO system so they get OUR PO
      // number (not the client's incident number). Reuse a PO from a prior attempt
      // whose email failed (job.subconPO) so a retry never allocates a second PO.
      let poNumber = (job.subconPO && job.subconPO.key === key && job.subconPO.poNumber) || null;
      // A follow-on never reuses the FIRST visit's PO — only one this follow-on already
      // raised (stamped followOnOf = the PO it follows), i.e. an interrupted attempt.
      if (foPrior && !(job.subconPO && job.subconPO.followOnOf != null && String(job.subconPO.followOnOf) === foPrevPo)) poNumber = null;
      const foDetails = fo.on ? (typeof b.details === "string" ? b.details.slice(0, 4000) : followOnDefaultDetails(job, foPrevRef)) : null;
      if (!poNumber) {
        const { raiseSubcontractorPO } = await import("./po.js");
        const po = await raiseSubcontractorPO(env, {
          supplier: await poSupplierName(env, sc.name), trade: sc.trade || "", site: job.siteName || job.siteCode || "",
          description: fo.on ? ("FOLLOW-ON WORKS" + (foQuote ? " — their quote " + foQuote : "") + (foPrevRef ? " — follows PO " + foPrevRef : "") + ". " + foDetails).slice(0, 4000) : (poOnly && typeof b.details === "string" && b.details.trim()) ? b.details.slice(0, 4000) : (job.description || ""),
          jobId: id, jobRef: job.helpdeskRef || "",
          userSlug: null, userName: sess.user.username
        });
        if (!po || !po.success) {
          await unlock();
          return jsonResponse({ error: "Couldn't raise a PO for " + sc.name + (po && po.error ? " — " + po.error : "") + ". Nothing was sent; try again." }, headers, 502);
        }
        poNumber = po.po_number;
        // Persist the allocated PO straight away so an email failure + retry reuses it.
        job.subconPO = { key, poNumber, raisedAt: new Date().toISOString(), raisedBy: sess.user.username };
        if (foPrior) job.subconPO.followOnOf = foPrevPo;
        await saveJob(env, tenantId, job);
      }
      // From here job.subcontract is replaced (sent or failed) — keep the visit we're
      // following on from in the history first, so nothing about it is lost.
      const keepPrior = () => { if (foPrior) { job.subcontractHistory = [...(job.subcontractHistory || []), foPrior].slice(-20); } };
      const poRef = formatPoRef(poNumber, sc.poDigits);
      let hours = 0;
      try { const cfg = await getConfig(env, tenantId); hours = (cfg.priorities && cfg.priorities[job.priority] && cfg.priorities[job.priority].hours) || 0; } catch {}
      const edited = typeof b.details === "string" ? b.details.slice(0, 4000) : null;
      const sOpts = edited != null ? { details: edited } : {};
      if (poOnly && b.done === true) sOpts.poDone = true;
      if (typeof b.target === "string") sOpts.target = b.target;   // per-email response-time override ("" hides it)
      if (fo.on) {
        sOpts.details = foDetails;
        if (typeof b.target !== "string") sOpts.target = "";
        sOpts.followOn = { quoteRef: foQuote, prevRef: foPrevRef };
      }
      sOpts.addrPrefix = await siteAddrPrefix(env, tenantId, job);
      if (sc.declineLink) sOpts.declineUrl = await subconReplyUrl(env, url.origin, id, key, poRef, false);
      const mail = buildMetroRodEmail(job, hours, poRef, sc, sOpts);
      const r = await sendSubconMail(env, tenantId, { to: sc.to, cc: sc.cc, replyTo: sc.replyTo, subject: mail.subject, html: mail.html, attachments: ab.attachments });
      if (!r || !r.ok) {
        await unlock();
        // Record the FAILED attempt on the job so the office can SEE it didn't go
        // (no sentAt, so it never blocks a retry; the PO stays on job.subconPO so a
        // re-press reuses it rather than allocating a second PO).
        const fAt = new Date().toISOString();
        const errTxt = String((r && (r.error || r.reason)) || "email send failed").slice(0, 160);
        keepPrior();
        job.subcontract = { key, name: sc.name, to: sc.to, failedAt: fAt, failedBy: sess.user.username, error: errTxt, poNumber, poRef };
        if (fo.on) Object.assign(job.subcontract, { followOn: true, visit: foVisit, quoteRef: foQuote, details: foDetails });
        job.events ||= [];
        job.events.push({ at: fAt, by: sess.user.username, type: "subcontract", note: `${fo.on ? "Follow-on works send" : "Send"} to ${sc.name} FAILED (PO ${poRef} raised) — ${errTxt}` });
        job.updatedAt = fAt;
        await saveJob(env, tenantId, job);
        return jsonResponse({ error: "PO " + poRef + " was raised, but the email didn't send" + (r && (r.error || r.reason) ? " — " + errTxt : "") + ". Press again to re-send (the same PO is kept).", subcontract: job.subcontract }, headers, 502);
      }
      const now = new Date().toISOString();
      keepPrior();
      job.subcontract = { key, name: sc.name, to: sc.to, sentAt: now, sentBy: sess.user.username, subject: mail.subject, ref: mail.ref, poNumber, poRef, status: "open", details: mail.details, via: r.via, from: r.from };
      if (fo.on) Object.assign(job.subcontract, { followOn: true, visit: foVisit, quoteRef: foQuote, followsPo: foPrevRef });
      if (poOnly) {
        job.subcontract.poOnly = true; job.subcontract.statusSet = true;      // the job's status is theirs and the office's to move
        if (b.done === true || (await jobFinishedFor(env, tenantId))(job)) Object.assign(job.subcontract, { status: "done", closedAt: now, closedBy: sess.user.username });
      }
      if (ab.names && ab.names.length) job.subcontract.attachments = ab.names.slice(0, 20);
      if (r.fallbackReason) job.subcontract.fallbackReason = String(r.fallbackReason).slice(0, 200);
      const attachNote = ab.names && ab.names.length ? ` with ${ab.names.length} attachment${ab.names.length === 1 ? "" : "s"} (${ab.names.join(", ")})` : "";
      job.events ||= [];
      job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: `${fo.on ? "Follow-on works sent" : "Sent"} to ${sc.name} (${sc.to}) from ${r.from}${r.via === "portal" ? " (portal mail — Microsoft 365 unavailable)" : ""}${attachNote} — "${mail.subject}"${fo.on && foQuote ? " — their quote " + foQuote : ""}` });
      job.updatedAt = now;
      // A follow-on RE-OPENS a finished job: toSubconStatus (below) deliberately leaves
      // Complete/Closed jobs alone, so move it here. "Back with us" then lands on Pending.
      const foReopen = fo.on && job.status !== SUBCON_STATUS;
      if (foReopen) { job.subcontract.statusSet = true; job.subcontract.prevStatus = "Pending"; delete job.closedAt; }
      await saveJob(env, tenantId, job);
      if (foReopen) await patchJob(env, tenantId, id, { status: SUBCON_STATUS, changedBy: sess.user.username }, ctx);
      ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "drain:" + id, { title: "🚿 Sent to " + sc.name, body: `${job.helpdeskRef || id} — sent by ${sess.user.username}` }).catch(() => {}));
      const sj = await toSubconStatus(env, tenantId, id, sess.user.username, ctx);
      return jsonResponse({ ok: true, subcontract: sj.subcontract, job: decorateJobWithLiveSla(sj) }, headers);
    }

    // POST /sla/jobs/{id}/subcontract-status {status:"open"|"done"|"returned", note?, name?}
    // — the office tracks a job while it sits with a subcontractor: done = they've
    // finished it, returned = it's come back to us (we'll attend). A job that only
    // shows on the list via a subcontractor PO gets a record made here (name = the PO supplier).
    if (parts[2] === "subcontract-status" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const st = String(b.status || "").toLowerCase();
      if (!["open", "done", "returned"].includes(st)) return jsonResponse({ error: "status must be open, done or returned" }, headers, 400);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      if (!job.subcontract) {
        const name = String(b.name || "").trim().slice(0, 80);
        if (!name) return jsonResponse({ error: "This job has no subcontractor — say who (name)" }, headers, 400);
        job.subcontract = { key: subKey(name), name, sentAt: b.since && !isNaN(Date.parse(b.since)) ? new Date(b.since).toISOString() : now, sentBy: "purchase order", manual: true, fromPo: true };
      }
      const sc = job.subcontract;
      const was = sc.status || "open";
      sc.status = st;
      if (b.note != null) sc.note = String(b.note).slice(0, 300);
      if (st === "open") { delete sc.closedAt; delete sc.closedBy; }
      else { sc.closedAt = now; sc.closedBy = sess.user.username; }
      if (st !== "done" && was !== st) delete sc.statusSet;   // reopen re-applies "Sent to Subcontractor"; back-with-us restores
      const label = { open: "with " + sc.name, done: "done by " + sc.name, returned: "back with us from " + sc.name }[st];
      job.events ||= [];
      if (was !== st || b.note != null) job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: `Marked ${label}${sc.note ? " — " + sc.note : ""}` });
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      // "Done" by the subcontractor completes the job itself (office action, so the
      // engineer completion gates don't apply). Already-finished jobs are left alone;
      // Reopen / Back-with-us never touch the job's status.
      let out = job, completed = false;
      if (st === "done") {
        const finished = await jobFinishedFor(env, tenantId);
        if (!finished(job)) {
          const updated = await patchJob(env, tenantId, id, { status: "Complete", changedBy: sess.user.username }, ctx);
          if (updated) { out = updated; completed = true; ctx?.waitUntil(reconcileRelease(env, tenantId, updated).catch(() => {})); }
        }
      } else if (st === "returned") {
        out = (await fromSubconStatus(env, tenantId, id, sess.user.username, ctx)) || out;
      } else if (st === "open") {
        out = (await toSubconStatus(env, tenantId, id, sess.user.username, ctx)) || out;
      }
      return jsonResponse({ ok: true, subcontract: out.subcontract || sc, completed, job: decorateJobWithLiveSla(out) }, headers);
    }

    // POST /sla/jobs/{id}/subcontract-clear — Full Access: forget the "sent" record
    // (sent by mistake / needs re-sending). Does NOT recall the email.
    if (parts[2] === "subcontract-clear" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isFullAccess(env, tenantId, sess))) return jsonResponse({ error: "Full Access only" }, headers, 403);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const was = job.subcontract;
      if (was) {
        await env.DB.prepare("DELETE FROM idempotency WHERE op_id=?").bind("subcon:" + (was.key || "metrorod") + ":" + id).run().catch(() => {});
        const now = new Date().toISOString();
        job.events ||= [];
        job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: `Cleared the "sent to ${was.name}" record (sent ${was.sentAt} by ${was.sentBy})` });
        delete job.subcontract;
        job.updatedAt = now;
        await saveJob(env, tenantId, job);
        const back = await fromSubconStatus(env, tenantId, id, sess.user.username, ctx, was.prevStatus);
        if (back) return jsonResponse(decorateJobWithLiveSla(back), headers);
      }
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/close-note {note} — save/overwrite ONE editable closing note
    // on the job (kept in the notes timeline so it shows on the job card) before the
    // office closes a subcontracted job. Blank clears it. SLA admin.
    if (parts[2] === "close-note" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const txt = String(b.note == null ? "" : b.note).trim().slice(0, 1000);
      const now = new Date().toISOString();
      const by = sess.user.username;
      const TAG = "Closing note";
      job.events ||= [];
      const existing = job.events.find(e => e && e.type === "note" && typeof e.note === "string" && e.note.startsWith(TAG + ": "));
      if (!txt) {
        if (existing) job.events = job.events.filter(e => e !== existing);
        job.closingNote = null;
      } else if (existing) {
        existing.note = TAG + ": " + txt; existing.at = now; existing.by = by;
        job.closingNote = { text: txt, at: now, by };
      } else {
        job.events.push({ at: now, by, type: "note", note: TAG + ": " + txt });
        job.closingNote = { text: txt, at: now, by };
      }
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      return jsonResponse({ ok: true, closingNote: job.closingNote }, headers);
    }

    // POST /sla/jobs/{id}/em-timer — start / reset / clear the 3-hour EM
    // drain-down countdown. Persisted on the job so the engineer (job card +
    // list) AND the office (board) all see the same live timer. {action, durationMinutes?}
    if (parts[2] === "em-timer" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const b = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      if (String(b.action || "start") === "clear") {
        job.emTimer = null;
      } else {
        const mins = Number.isFinite(Number(b.durationMinutes)) ? Math.max(1, Math.min(600, Number(b.durationMinutes))) : 180;
        job.emTimer = { startedAt: now, durationMinutes: mins, startedBy: sess.user.username };
      }
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // POST /sla/jobs/{id}/undo-schedule — one-tap revert of the last schedule
    // change (the common "I nudged it on my phone" fumble). Restores the times
    // snapshotted on the job by patchJob; running through patchJob again snapshots
    // the reverted-from times, so pressing it a second time redoes.
    if (parts[2] === "undo-schedule" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const before = await getJob(env, tenantId, id);
      if (!before) return jsonResponse({ error: "Not found" }, headers, 404);
      const ps = before.prevSchedule;
      if (!ps) return jsonResponse({ error: "Nothing to undo — no earlier schedule on file for this job." }, headers, 400);
      const patch = {
        scheduledAt: ps.scheduledAt || null,
        scheduledEnd: ps.scheduledEnd || null,
        engSchedule: ps.engSchedule || {},   // {} clears the per-engineer map back to none
        changedBy: sess.user.username
      };
      if (ps.durationMinutes) patch.durationMinutes = ps.durationMinutes;
      const updated = await patchJob(env, tenantId, id, patch, ctx);
      if (updated) ctx?.waitUntil(reconcileRelease(env, tenantId, updated).catch(() => {}));
      if (updated) ctx?.waitUntil(trackJobTime(env, tenantId, sess?.user?.username, before, updated));
      return updated
        ? jsonResponse(decorateJobWithLiveSla(updated), headers)
        : jsonResponse({ error: "Not found" }, headers, 404);
    }

    // POST /sla/jobs/{id}/ra-resolve — an admin clears a safety flag (controls
    // now in place / reassigned / rescheduled). Releases + notifies the engineer.
    if (parts[2] === "ra-resolve" && method === "POST") {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
      const b = await readJson(request);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      const now = new Date().toISOString();
      const eng = (job.raBlock && job.raBlock.by) || assignedList(job)[0];
      const note = String(b.note || "").slice(0, 300);
      job.raBlock = Object.assign({}, job.raBlock, { state: "resolved", resolvedBy: sess.user.username, resolvedAt: now, resolveNote: note });
      job.statusHistory ||= [];
      job.statusHistory.push({ status: "Safety flag resolved", at: now, by: sess.user.username });
      job.updatedAt = now;
      await saveJob(env, tenantId, job);
      if (eng) ctx?.waitUntil(sendToUser(env, tenantId, eng, {
        title: "Safety flag resolved",
        body: `${job.helpdeskRef || id}: ${note || "the office has actioned it"} — tap to continue.`,
        url: "/job-view.html?jobId=" + encodeURIComponent(id), tag: "ra-block:" + id
      }));
      return jsonResponse(decorateJobWithLiveSla(job), headers);
    }

    // GET /sla/jobs/{id}
    if (method === "GET") {
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      let d = decorateJobWithLiveSla(job);
      if (sess) d.myStatus = effStatus(job, normId(sess.user.username));   // this viewer's own slice
      if (isAuditJob(job)) d.auditItems = await decorateAuditItems(env, job.auditItems, url.origin);   // add viewable photo URLs
      if (job.remedials) d.remedials = await decorateRemedials(env, job.remedials, url.origin);        // electrical-test remedials
      if (!(sess && await canSeeMoney(env, tenantId, sess.user.username))) d = stripMoney(d);
      return jsonResponse(d, headers);
    }

    // DELETE /sla/jobs/{id} — permanently remove a job + its stored files.
    // Destructive, so gated to the SLA admins (FullAccess | SLAAdmin); the
    // audit middleware records who deleted what automatically.
    if (method === "DELETE" && !parts[2]) {
      if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
      const perms = await permissionsFor(env, tenantId, sess.user.username);
      if (perms.FullAccess !== "Yes" && perms.SLAAdmin !== "Yes")
        return jsonResponse({ error: "Only SLA admins can delete jobs" }, headers, 403);
      const job = await getJob(env, tenantId, id);
      if (!job) return jsonResponse({ error: "Not found" }, headers, 404);
      // scope=series → delete EVERY day in this job's recurring series (same
      // seriesId), not just this one. Default (no scope) deletes only this job,
      // so cancelling Thursday never knocks off Mon/Tue/Wed of the same series.
      const delScope = searchParams.get("scope");
      let targets = [job];
      if (delScope === "series" && job.seriesId) {
        const all = await listJobs(env, tenantId, { includeDormant: true });
        const sibs = all.filter(j => j && j.seriesId === job.seriesId);
        if (sibs.length) targets = sibs;
      }
      let deletedCount = 0;
      for (const t of targets) {
        const res = await db.prepare("DELETE FROM sla_jobs WHERE tenant_id = ? AND id = ?").bind(tenantId, t.id).run();
        if (res.meta?.changes) deletedCount++;
        // Purge the job's uploads (photos, signatures, files) from R2.
        try {
          const listed = await env.JOB_FILES.list({ prefix: `jobs/${t.id}/` });
          for (const o of listed.objects || []) await env.JOB_FILES.delete(o.key);
        } catch {}
        // Remove any unverified (draft/submitted) EM/PAT certificates this job made;
        // finalised ones stay filed on the compliance chart.
        await purgeUnverifiedCertsForJob(env, tenantId, t.id);
        // A day job made by "Tomorrow", deleted by hand: remember it, so the timer
        // doesn't simply make it again for that person and day.
        if (String(t.id).startsWith("tm:")) { try { const tm = await import("./tomorrow.js"); await tm.noteDeleted(env, tenantId, t.id, sess.user.username); } catch {} }
      }
      return jsonResponse({ ok: true, deleted: id, count: deletedCount,
        series: (delScope === "series" && job.seriesId) ? job.seriesId : null,
        reference: job.helpdeskRef || id }, headers);
    }

    // PATCH /sla/jobs/{id}  — status changes, packs, scheduler assign/drag-drop.
    if (method === "PATCH") {
      const before = await getJob(env, tenantId, id);
      const body = await readJson(request);
      { const bad = badScheduleIn(body); if (bad) return jsonResponse({ error: bad }, headers, 400); }

      // Offline replay guard: if this exact op already landed, return the job
      // as-is instead of re-applying (no duplicate history/notifications).
      if (body.opId && !(await firstTime(env, tenantId, body.opId, "patch:" + id))) {
        if (!before) return jsonResponse({ error: "Not found" }, headers, 404);
        const dR = decorateJobWithLiveSla(before);
        if (sess) dR.myStatus = effStatus(before, normId(sess.user.username));
        return jsonResponse(dR, headers);
      }

      // ── End-point enforcement (server is the authority) ─────────────────
      // Engineers can't fake a completion by patching the DB directly, and an
      // offline replay is re-validated here. Admins (office) can override.
      let autoStart = null;   // set below → clock the engineer on after a status change
      if (before && sess) {
        const perms = await permissionsFor(env, tenantId, sess.user.username);
        const isAdmin = perms.FullAccess === "Yes" || perms.SLAAdmin === "Yes";
        if (!isAdmin) {
          // ── Engineer scope (server is the authority) ──────────────────────
          // (a) Only an engineer ON the job may change it.
          const me = normId(sess.user.username);
          const roster = assignedList(before).map(normId);
          if (roster.length && !roster.includes(me))
            return jsonResponse({ error: "You're not assigned to this job." }, headers, 403);
          // (b) Engineers may only send the fields the field app uses. Office
          //     fields (engineers, schedule, site, ref, priority, release, the
          //     requiresRA/Photo/Signature/Note gates …) are dropped, so the
          //     completion gates can't be switched off from the job page.
          const ALLOWED = new Set(["status", "note", "riskAssessment", "hold", "quote", "order",
            "gps", "lat", "lon", "localDate", "opId", "changedBy", "travelStartMileage",
            "remedials", "auditItems", "emTimer", "investigateOnly"]);
          for (const k of Object.keys(body)) if (!ALLOWED.has(k)) delete body[k];
          // (c) A risk assessment from an engineer must be a real one: the
          //     Full-Access "skip" and a bare {safe:true} are not accepted.
          if (body.riskAssessment && typeof body.riskAssessment === "object") {
            const ra = body.riskAssessment;
            if (ra.skipped) return jsonResponse({ error: "Only Full-Access can skip the risk assessment." }, headers, 403);
            const complete = Array.isArray(ra.hazards) && ra.hazards.length > 0
              && ra.declarations && ra.declarations.safeToProceed === true && String(ra.name || "").trim();
            if (!complete) delete ra.safe;   // → raMissing() reports it as outstanding
          }
        }
        const catNames = (await getCategories(env, tenantId)).map(c => c.name);
        // On a shared (2+ engineer) job, a NON-admin engineer changes only their
        // OWN status slice — so judge everything against THEIR status, and tell
        // patchJob to route the change to their slice.
        const engNorm = normId(sess.user.username);
        const perEngineer = !isAdmin && isMultiEng(before) && assignedList(before).some(a => normId(a) === engNorm);
        const beforeStatus = perEngineer ? effStatus(before, engNorm) : before.status;
        if (perEngineer && body.status) body.__engActor = engNorm;
        const target = body.status ? normalizeStatus(body.status, catNames) : beforeStatus;

        if (!isAdmin && body.status && target !== beforeStatus) {
          let missing = [];
          if (target === "Complete")      missing = completionMissing(before, body, await jobPhotoCount(env, id, "After"));
          else if (target === "Quote")    missing = quoteMissing(before, body, await jobPhotoCount(env, id));
          // A job that doesn't need a risk assessment (a project day, or one the
          // office switched it off for) starts without one — the same rule the
          // job page uses. Before this the server asked for one regardless, so
          // "In Progress" could never be set on a project job.
          else if (target === "In Progress") missing = raRequiredFor(before) ? raMissing(body, before) : [];
          else if (target === "On Hold")  missing = holdMissing(body, before);
          if (missing.length)
            return jsonResponse({ error: `Can't set ${target} yet — still needs ${humanList(missing)}.`, missing, needs: target }, headers, 422);
        }

        // Cross-job guard: you can't start the next job until your current one
        // is at a valid end point (Complete, or Quote / approved On Hold).
        // Cross-job guard — but EM/PAT jobs are exempt (they're meant to overlap):
        // starting one is never blocked, and one mid-drain-down never blocks others.
        if (!isAdmin && body.status && (target === "Travelling" || target === "In Progress") && !(before && (before.emTest || before.pat))) {
          const blocker = await findBlockingJob(env, tenantId, sess.user.username, id, before);
          if (blocker)
            return jsonResponse({ error: `Finish ${blocker.ref} first — ${blocker.why}.`, blockingJob: blocker }, headers, 409);
        }

        // Auto-start the day: the engineer's first status change of the day
        // clocks them on (if they never pressed "Start my day"), recording the
        // GPS that rides the status change. Idempotent — never overwrites an
        // existing clock-on. Only for engineers acting on their own jobs.
        if (!isAdmin && body.status && target !== beforeStatus) {
          autoStart = { user: sess.user.username, gps: body.gps || null, date: body.localDate || null };
        }

        // On Hold needs approval. An engineer's hold is "pending"; an admin who
        // sets it themselves is self-approved.
        if (body.status && target === "On Hold" && beforeStatus !== "On Hold") {
          body.hold = Object.assign({}, before.hold, body.hold);
          body.hold.approval = isAdmin
            ? { state: "approved", requestedBy: sess.user.username, by: sess.user.username, at: new Date().toISOString(), auto: true }
            : { state: "pending", requestedBy: sess.user.username, requestedAt: new Date().toISOString() };
        }
      }

      const updated = await patchJob(env, tenantId, id, body, ctx);
      // Release-aware notify: announce a gated job when it first becomes visible;
      // only push "newly added engineer" for an already-announced job.
      if (updated) ctx?.waitUntil(reconcileRelease(env, tenantId, updated).catch(() => {}));
      // Stacked queue: when a job is finished, the engineer's NEXT same-day
      // "after previous" job unlocks — announce it (fires its assignment push).
      if (updated && jobIsFinished(updated) && !jobIsFinished(before || {})) {
        ctx?.waitUntil((async () => {
          const all = await listJobs(env, tenantId);
          const engs = assignedList(updated).map(normId);
          for (const o of all) {
            if (o.releaseNotified || o.release?.mode !== "afterPrev") continue;
            if (!assignedList(o).some(a => engs.includes(normId(a)))) continue;
            await reconcileRelease(env, tenantId, o, all).catch(() => {});
          }
        })());
      }
      // On a shared job the engineer's time follows THEIR side of it (their own
      // status), not the whole job's rollup — which doesn't move when a second
      // engineer starts a job the first is already on.
      if (updated && body.__engActor && isMultiEng(updated)) ctx?.waitUntil(trackJobTime(env, tenantId, sess?.user?.username,
        before ? { ...before, status: effStatus(before, body.__engActor) } : before,
        { ...updated, status: effStatus(updated, body.__engActor) }));
      else if (updated) ctx?.waitUntil(trackJobTime(env, tenantId, sess?.user?.username, before, updated));
      if (updated && body.__engActor) ctx?.waitUntil(trackPairTime(env, tenantId, body.__engActor, before, updated).catch(() => {}));
      if (updated) ctx?.waitUntil(maybeReissueAfterRemedial(env, tenantId, before, updated).catch(() => {}));
    if (updated) ctx?.waitUntil(maybeOpenFiveYearRemedial(env, tenantId, before, updated).catch(() => {}));
      if (updated && autoStart) ctx?.waitUntil(ensureClockOn(env, tenantId, autoStart.user, autoStart.gps, autoStart.date));
      // Tell every office/admin when a job has just been parked pending approval.
      if (updated && updated.hold?.approval?.state === "pending"
          && before?.hold?.approval?.state !== "pending") {
        ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
          title: "On-hold approval needed",
          body: `${updated.hold.approval.requestedBy} wants to hold ${updated.helpdeskRef || id}: ${String(updated.hold.reason || "").slice(0, 60)}`,
          url: "/inbox.html", tag: "hold-approve:" + id, actionable: true
        }, updated.hold.approval.requestedBy));
      }
      // Engineer completed a "To Quote" → push the configured reviewer(s)
      // (default Greg Line, editable on the Quotes page) so it's picked up.
      if (updated && updated.status === "Quote" && (!before || before.status !== "Quote")) {
        ctx?.waitUntil((async () => {
          const to = await getQuoteNotify(env, tenantId);
          const ref = updated.helpdeskRef || id;
          const site = updated.siteName || updated.siteCode || "";
          for (const u of to) await sendToUser(env, tenantId, u, {
            title: "Quote to send",
            body: `${sess?.user?.username || "An engineer"} completed a quote for ${ref}${site ? " — " + site : ""}`,
            url: "/quotes.html?job=" + encodeURIComponent(id), tag: "quote-done:" + id, actionable: true
          }).catch(() => {});
        })());
      }
      if (!updated) return jsonResponse({ error: "Not found" }, headers, 404);
      let dOut = decorateJobWithLiveSla(updated);
      if (sess) dOut.myStatus = effStatus(updated, normId(sess.user.username));   // actor's own slice, for the field app
      if (!(sess && await canSeeMoney(env, tenantId, sess.user.username))) dOut = stripMoney(dOut);
      return jsonResponse(dOut, headers);
    }
  }

  /* ===== Jobs sat with subcontractors (office) ===== */
  if (subpath === "/subcontracted" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const money = await canSeeMoney(env, tenantId, sess.user.username);
    const out = await subcontractedRows(env, tenantId, money);
    if (searchParams.get("count")) return jsonResponse({ ok: true, open: out.rows.filter(r => r.state === "open").length }, headers);
    return jsonResponse({ ok: true, money, ...out }, headers);
  }

  // GET/POST /sla/subcon-reply?key=job|sub|po|test&exp=&sig= — PUBLIC (signed link in a
  // subcontractor's order email). GET shows a confirm page (never acts — mail scanners
  // pre-open links); POST records "can't take this job" and tells the office.
  if (subpath === "/subcon-reply" && (method === "GET" || method === "POST")) {
    const { fileSigningEnabled } = await import("../lib/filesign.js");
    const key = searchParams.get("key") || "";
    const page = (title, body, status = 200) => new Response(subconReplyPage(title, body), { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    if (!fileSigningEnabled(env) || !(await verifyFileSig(env, key, searchParams)))
      return page("Link expired", "<p>This link has expired or isn't valid. Please reply to the order email or call us instead.</p>", 403);
    const [jobId, subk, poRef, testFlag] = key.split("|");
    const isTest = testFlag === "1";
    const job = await getJob(env, tenantId, jobId);
    const sc = job && job.subcontract;
    const site = job ? [job.siteCode, job.siteName].filter(Boolean).join(" ") + (job.postcode ? ", " + job.postcode : "") : "";
    if (!job) return page("Job not found", "<p>We couldn't find this job. Please reply to the order email or call us.</p>", 404);
    if (!isTest && (!sc || sc.key !== subk || String(sc.poRef || "") !== String(poRef || "")))
      return page("This job has moved on", "<p>This order (PO " + escH(poRef) + ") is no longer with you, so there's nothing to do. Thank you.</p>");
    if (!isTest && sc.declined) return page("Already received", "<p>We've already recorded that you can't take PO " + escH(poRef) + " (" + escH(site) + "). Thank you for letting us know.</p>");
    if (method === "GET") {
      return page("Can't take this job?",
        `<p>Order <b>PO ${escH(poRef)}</b><br>${escH(site)}</p>
         <p>If you're unable to attend this job, confirm below and we'll arrange cover. If you can attend, you don't need to do anything — just close this page.</p>
         <form method="post"><label style="display:block;font-weight:600;margin:14px 0 6px">Reason (optional)</label>
         <textarea name="reason" rows="3" maxlength="500" style="width:100%;box-sizing:border-box;border:1px solid #ccd5dd;border-radius:10px;padding:10px;font:15px/1.4 inherit" placeholder="e.g. no engineer available until Thursday"></textarea>
         <button type="submit" style="margin-top:14px;width:100%;background:#15599d;color:#fff;border:0;border-radius:10px;padding:13px;font-size:16px;font-weight:700;cursor:pointer">Confirm — we can't take this job</button></form>
         ${isTest ? '<p style="color:#b45309;font-weight:600">This is a TEST link — nothing will be recorded.</p>' : ""}`);
    }
    let reason = "";
    try { const f = await request.formData(); reason = String(f.get("reason") || "").trim().slice(0, 500); } catch {}
    if (isTest) return page("Test only", "<p>This was a TEST email, so nothing was recorded. In a real order the office would now be told you can't take PO " + escH(poRef) + ".</p>");
    const now = new Date().toISOString();
    sc.declined = { at: now, reason };
    sc.status = "returned"; sc.closedAt = now; sc.closedBy = sc.name + " (via email link)";
    job.events ||= [];
    job.events.push({ at: now, by: sc.name, type: "subcontract", note: `${sc.name} can't take this job (PO ${poRef})${reason ? " — " + reason : ""}` });
    delete sc.statusSet;
    job.updatedAt = now;
    await saveJob(env, tenantId, job);
    await fromSubconStatus(env, tenantId, job.id, sc.name, ctx);
    ctx?.waitUntil(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], {
      title: "❌ " + sc.name + " can't take a job",
      body: `${job.helpdeskRef || job.id} — ${site}${reason ? ": " + reason : ""}. PO ${poRef} was raised — cancel it in the PO system if it won't be used.`,
      url: "/job-view.html?jobId=" + encodeURIComponent(job.id), tag: "subcon-declined:" + job.id, actionable: true
    }, null, { officeOnly: true }).catch(() => {}));
    return page("Thank you", "<p>We've recorded that you can't take <b>PO " + escH(poRef) + "</b> (" + escH(site) + ") and let the office know. You don't need to do anything else.</p>");
  }

  // POST /sla/subcontracted/po-status {key:"po:10630", status:"open"|"done"|"returned"} —
  // close a subcontractor PO that matches no job (nothing to stamp, so it's remembered here).
  if (subpath === "/subcontracted/po-status" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const key = String(b.key || "");
    const st = String(b.status || "").toLowerCase();
    if (!/^po:\d+$/.test(key) || !["open", "done", "returned"].includes(st)) return jsonResponse({ error: "key po:<number> + status open|done|returned" }, headers, 400);
    const map = await getPoOnlyClosed(env, tenantId);
    if (st === "open") delete map[key]; else map[key] = { status: st, at: new Date().toISOString(), by: sess.user.username };
    await tenantDB(env, tenantId).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, "sla:subconpo:" + tenantId, JSON.stringify(map)).run();
    return jsonResponse({ ok: true }, headers);
  }

  // GET /sla/subcontracted/job-search?q= — find a job to link a subcontractor PO to
  // (incident / ref / site / words; open jobs first).
  if (subpath === "/subcontracted/job-search" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const q = String(searchParams.get("q") || "").trim().toLowerCase();
    if (q.length < 2) return jsonResponse({ ok: true, jobs: [] }, headers);
    const jobs = await listJobs(env, tenantId);
    const finished = await jobFinishedFor(env, tenantId);
    const qk = incidentKey(q);
    const words = q.split(/\s+/).filter(Boolean);
    const hits = jobs.filter(j => {
      if (qk) { const k = incidentKey(j.helpdeskRef); if (k && k.inc === qk.inc) return true; }
      const hay = [j.helpdeskRef, j.siteCode, j.siteName, j.description, j.id].join(" ").toLowerCase();
      return words.every(w => hay.includes(w));
    }).sort((a, b) => (finished(a) - finished(b)) || String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 15)
      .map(j => ({ id: j.id, ref: j.helpdeskRef || j.id, siteCode: j.siteCode || "", siteName: j.siteName || "", status: j.status || "", createdAt: j.createdAt || null, description: String(j.description || "").slice(0, 140) }));
    return jsonResponse({ ok: true, jobs: hits }, headers);
  }

  // POST /sla/subcontracted/link {po, jobId} — tie a subcontractor PO to a job by
  // hand (stamps po_log.job_id/job_ref, so job costing picks the PO up too).
  // jobId null/"" = unlink (and stop the automatic incident match re-linking it).
  if (subpath === "/subcontracted/link" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    if (!env.PO_DB) return jsonResponse({ error: "The PO system isn't connected" }, headers, 400);
    const b = await readJson(request);
    const po = String(b.po || "").replace(/^po:/i, "").trim();
    if (!/^\d+$/.test(po)) return jsonResponse({ error: "po number required" }, headers, 400);
    const row = await env.PO_DB.prepare("SELECT po_number, supplier, issued_at, job_id, incident_no, job_ref, description FROM po_log WHERE po_number=?").bind(po).first().catch(() => null);
    if (!row) return jsonResponse({ error: "PO " + po + " not found" }, headers, 404);
    const map = await getPoOnlyClosed(env, tenantId);
    let job = null;
    if (b.jobId) {
      job = await getJob(env, tenantId, String(b.jobId));
      if (!job) return jsonResponse({ error: "Job not found" }, headers, 404);
      await env.PO_DB.prepare("UPDATE po_log SET job_id=?, job_ref=? WHERE po_number=?").bind(job.id, job.helpdeskRef || job.id, po).run();
      delete map["nolink:po:" + po];
      delete map["po:" + po]; // its open/done state now follows the job
      const now = new Date().toISOString();
      job.events ||= [];
      job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: `Subcontractor PO ${po} linked to this job` });
      // so the SLA board + job card show it's with the subcontractor
      if (!job.subcontract && row.supplier) job.subcontract = poSubconRecord(row, (await jobFinishedFor(env, tenantId))(job), sess.user.username);
      await saveJob(env, tenantId, job);
      if (job.subcontract && (job.subcontract.status || "open") === "open") await toSubconStatus(env, tenantId, job.id, sess.user.username, ctx);
    } else {
      // drop the "with a subcontractor" record this PO put on the job (by link or incident match)
      const ids = new Set();
      if (row.job_id) ids.add(String(row.job_id));
      if (b.fromJobId) ids.add(String(b.fromJobId));
      await env.PO_DB.prepare("UPDATE po_log SET job_id=NULL, job_ref=NULL WHERE po_number=?").bind(po).run();
      for (const jid of ids) {
        const j = await getJob(env, tenantId, jid).catch(() => null);
        if (j && j.subcontract && j.subcontract.fromPo && String(j.subcontract.poNumber) === String(row.po_number)) {
          delete j.subcontract;
          j.events ||= [];
          j.events.push({ at: new Date().toISOString(), by: sess.user.username, type: "subcontract", note: `Subcontractor PO ${po} unlinked from this job` });
          await saveJob(env, tenantId, j);
        }
      }
      map["nolink:po:" + po] = { at: new Date().toISOString(), by: sess.user.username };
    }
    await tenantDB(env, tenantId).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, "sla:subconpo:" + tenantId, JSON.stringify(map)).run();
    return jsonResponse({ ok: true, jobId: job ? job.id : null }, headers);
  }

  // POST /sla/subcontracted/cost {po, cost} | {jobId, cost} — money users only.
  // A PO's cost goes onto the PO itself (po_log.cost_ex_vat, as if priced in the PO
  // system); a job handed over with no PO keeps a known cost on job.subcontract.cost.
  // cost "" / null clears it.
  if (subpath === "/subcontracted/cost" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess)) || !(await canSeeMoney(env, tenantId, sess.user.username))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const raw = b.cost;
    const cost = raw === "" || raw == null ? null : Math.round(parseFloat(String(raw).replace(/[£,\s]/g, "")) * 100) / 100;
    if (cost !== null && !(Number.isFinite(cost) && cost >= 0 && cost < 1e7)) return jsonResponse({ error: "cost must be a number (ex VAT)" }, headers, 400);
    if (b.po) {
      if (!env.PO_DB) return jsonResponse({ error: "The PO system isn't connected" }, headers, 400);
      const po = String(b.po).replace(/^po:/i, "").trim();
      if (!/^\d+$/.test(po)) return jsonResponse({ error: "bad po number" }, headers, 400);
      const r = await env.PO_DB.prepare("UPDATE po_log SET cost_ex_vat=?, cost_entered_at=? WHERE po_number=?").bind(cost, cost == null ? null : new Date().toISOString(), po).run();
      if (!r.meta || !r.meta.changes) return jsonResponse({ error: "PO " + po + " not found" }, headers, 404);
      return jsonResponse({ ok: true, cost }, headers);
    }
    const job = b.jobId ? await getJob(env, tenantId, String(b.jobId)) : null;
    if (!job || !job.subcontract) return jsonResponse({ error: "No subcontractor record on that job" }, headers, 404);
    if (cost == null) delete job.subcontract.cost; else job.subcontract.cost = cost;
    const now = new Date().toISOString();
    job.events ||= [];
    job.events.push({ at: now, by: sess.user.username, type: "subcontract", note: cost == null ? "Cleared the subcontractor cost" : `Subcontractor cost set to £${cost.toFixed(2)} (ex VAT)` });
    job.updatedAt = now;
    await saveJob(env, tenantId, job);
    return jsonResponse({ ok: true, cost }, headers);
  }

  /* ===== Quote pipeline (office): list awaiting / sent, mark sent, make works job ===== */
  if (subpath === "/quotes" && method === "GET") {
    if (!sess) return jsonResponse({ error: "Unauthorized" }, headers, 401);
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const all = await listJobs(env, tenantId);
    const quotes = all.filter(j => j.status === "Quote" || (j.quoteSent && j.quoteSent.at));
    const awaiting = quotes.filter(j => !(j.quoteSent && j.quoteSent.at));
    const sent = quotes.filter(j => j.quoteSent && j.quoteSent.at);
    if (searchParams.get("count")) return jsonResponse({ ok: true, count: awaiting.length, sent: sent.length }, headers);
    const money = await canSeeMoney(env, tenantId, sess.user.username);
    const which = (searchParams.get("status") || "awaiting").toLowerCase();
    const pick = which === "sent" ? sent : which === "all" ? quotes : awaiting;
    const rows = pick.map(j => quoteRow(j, money)).sort((a, b) => String(b.sortAt || "").localeCompare(String(a.sortAt || "")));
    return jsonResponse({ ok: true, rows, awaiting: awaiting.length, sent: sent.length, money, notify: await getQuoteNotify(env, tenantId) }, headers);
  }
  if (subpath === "/quotes/sent" && method === "POST") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const j = await getJob(env, tenantId, b.jobId);
    if (!j) return jsonResponse({ error: "Not found" }, headers, 404);
    const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
    j.quoteSent = {
      at: new Date().toISOString(), by: sess.user.username,
      quoteNumber: String(b.quoteNumber || "").trim(),
      amountExVat: num(b.amountExVat), amountIncVat: num(b.amountIncVat),
      labourCost: num(b.labourCost), materialsCost: num(b.materialsCost)
    };
    j.updatedAt = new Date().toISOString();
    await saveJob(env, tenantId, j);
    ctx?.waitUntil(resolveNotificationsByTag(env, tenantId, "quote-done:" + j.id, { title: "Quote sent", body: (j.helpdeskRef || j.id) }).catch(() => {}));
    return jsonResponse({ ok: true }, headers);
  }
  if (subpath === "/quotes/reopen" && method === "POST") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const j = await getJob(env, tenantId, b.jobId);
    if (!j) return jsonResponse({ error: "Not found" }, headers, 404);
    delete j.quoteSent;
    j.updatedAt = new Date().toISOString();
    await saveJob(env, tenantId, j);
    return jsonResponse({ ok: true }, headers);
  }
  if (subpath === "/quotes/make-job" && method === "POST") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    const src = await getJob(env, tenantId, b.jobId);
    if (!src) return jsonResponse({ error: "Not found" }, headers, 404);
    if (src.quoteWorksJobId) {
      const ex = await getJob(env, tenantId, src.quoteWorksJobId);
      if (ex) return jsonResponse({ ok: true, jobId: ex.id, already: true }, headers);
    }
    const qs = src.quoteSent || {};
    const original = String(src.description || "").trim();
    const description = buildQuoteWorksDescription(src) + (original ? "\n\n— Original job —\n" + original : "");
    const job = await cloneJobAsVisit(env, tenantId, src, {
      description,
      assignedEngineers: [],   // unallocated — office schedules it
      scheduledAt: undefined, durationMinutes: undefined,
      changedBy: (sess.user && sess.user.username) || "system",
      // orderValue carries the quoted amount (hidden from engineers by stripMoney);
      // revisitOf/visitGroupId (set by cloneJobAsVisit) link it back to the quote job.
      extra: { orderValue: (qs.amountExVat != null ? qs.amountExVat : undefined) }
    });
    src.quoteWorksJobId = job.id; src.updatedAt = new Date().toISOString();
    await saveJob(env, tenantId, src);
    return jsonResponse({ ok: true, jobId: job.id }, headers);
  }
  if (subpath === "/quotes/config" && method === "GET") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    return jsonResponse({ ok: true, notify: await getQuoteNotify(env, tenantId) }, headers);
  }
  if (subpath === "/quotes/config" && method === "POST") {
    if (!sess || !(await isFullAccess(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const b = await readJson(request);
    return jsonResponse({ ok: true, notify: await setQuoteNotify(env, tenantId, b.notify) }, headers);
  }

  /* ===== Co-op (Concerto) job stats ===== */
  if (subpath === "/stats/concerto" && method === "GET") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const stats = await getConcertoStats(env, tenantId, { rebuild: searchParams.get("rebuild") === "1" });
    return jsonResponse({ ok: true, stats, aiConfigured: !!env.ANTHROPIC_API_KEY }, headers);
  }
  if (subpath === "/stats/concerto/ai-refine" && method === "POST") {
    if (!sess || !(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const r = await aiRefineTrades(env, tenantId, ctx, 300);
    if (!r.ok) return jsonResponse({ error: r.error || "AI refine failed", classified: r.classified || 0 }, headers, 400);
    const stats = await getConcertoStats(env, tenantId, {});   // fresh (just rebuilt)
    return jsonResponse({ ok: true, classified: r.classified, remaining: r.remaining, stats }, headers);
  }

  /* ===== Site folder: per-site jobs, photos and documents ===== */

  // Jobs previously raised at this site (basic sheet data), newest first —
  // LIVE jobs plus the imported ARCHIVE (historical) jobs for this store code.
  if (subpath === "/site/jobs" && method === "GET") {
    const code = storeCodeOf(searchParams.get("siteCode"));
    const name = (searchParams.get("siteName") || "").trim().toLowerCase();
    // Financial info (costs, invoices, values…) is FULL-ACCESS only. For everyone
    // else (incl. SLA admins) it's stripped from the archived record on the SERVER,
    // so it never reaches the device.
    const canMoney = sess ? await isFullAccess(env, tenantId, sess) : false;
    const all = await listJobs(env, tenantId);
    const mine = all.filter(j => siteMatches(j, code, name)).map(siteJobSummary).map(s => ({ ...s, source: "live" }));
    let archived = [];
    if (code) {
      try {
        await ensureArchive(env, tenantId);
        const { results } = await db.prepare(
          "SELECT id, ref, status, created_at, completed_at, data FROM sla_jobs_archive WHERE tenant_id=? AND site_code=? ORDER BY COALESCE(completed_at,created_at) DESC LIMIT 500"
        ).bind(tenantId, code).all();
        archived = (results || []).map(r => {
          let d = {}; try { d = JSON.parse(r.data) || {}; } catch {}
          if (!canMoney) d = stripFinancial(d);
          return {
            id: r.id, ref: r.ref || r.id,
            description: d.description || d.jobName || d.name || d["Job Name"] || d.Description || "",
            status: r.status || "Archived", priority: d.priority || "",
            date: r.completed_at || r.created_at || null,
            raisedAt: r.created_at || null, closedAt: r.completed_at || null,
            engineers: [], lastNote: "", signedBy: "",
            source: "archive", data: d
          };
        });
      } catch {}
    }
    const jobs = [...mine, ...archived].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    return jsonResponse({ jobs }, headers);
  }

  // Every photo from every job at this site + any photos uploaded straight here.
  if (subpath === "/site/photos" && method === "GET") {
    const store = storeCodeOf(searchParams.get("siteCode"));
    const siteKey = siteKeyOf(searchParams.get("siteCode"));
    const name = (searchParams.get("siteName") || "").trim().toLowerCase();
    const all = await listJobs(env, tenantId);
    const jobsHere = all.filter(j => siteMatches(j, store, name));
    const photos = [];
    for (const j of jobsHere) {
      const listed = await env.JOB_FILES.list({ prefix: `jobs/${j.id}/photos/`, include: ["customMetadata"] });
      const thumbSet = new Set((listed.objects || []).filter(o => o.key.endsWith(".thumb")).map(o => o.key));
      for (const o of listed.objects || []) {
        if (o.key.endsWith(".thumb")) continue;   // the thumb rides with its photo, not a photo itself
        photos.push({ url: await fileUrl(env, url, o.key), thumb: await signedFileUrl(env, url.origin, "/sla/site/thumb", o.key), hasThumb: thumbSet.has(o.key + ".thumb"),
          key: o.key, name: o.key.split("/").pop(),
          jobRef: j.helpdeskRef || j.id, jobId: j.id, at: o.uploaded ? new Date(o.uploaded).toISOString() : null,
          by: (o.customMetadata && (o.customMetadata.by || o.customMetadata.uploadedBy)) || "", source: "job" });
      }
    }
    if (siteKey) {
      const up = await env.JOB_FILES.list({ prefix: `sitedocs/${siteKey}/Site Photos/`, include: ["customMetadata"] });
      const thumbSet = new Set((up.objects || []).filter(o => o.key.endsWith(".thumb")).map(o => o.key));
      for (const o of up.objects || []) {
        if (o.key.endsWith(".thumb")) continue;
        photos.push({ url: await fileUrl(env, url, o.key), thumb: await signedFileUrl(env, url.origin, "/sla/site/thumb", o.key), hasThumb: thumbSet.has(o.key + ".thumb"),
          key: o.key, name: (o.customMetadata && o.customMetadata.name) || o.key.split("/").pop(),
          at: o.uploaded ? new Date(o.uploaded).toISOString() : null, by: o.customMetadata && o.customMetadata.by, source: "upload" });
      }
    }
    // Imported historical photos for this STORE (Co-op archive; photos only —
    // signatures and PDFs stay on the job in the Archive). Only real store
    // numbers have archive history, so projects never get a foreign store's shots.
    if (store) {
      try {
        await ensureArchive(env, tenantId);
        await ensureArchiveFiles(env, tenantId);
        const { results: aj } = await db.prepare("SELECT id FROM sla_jobs_archive WHERE tenant_id=? AND site_code=?").bind(tenantId, store).all();
        const mos = (aj || []).map(r => r.id);
        for (let i = 0; i < mos.length && photos.length < 2000; i += 90) {
          const chunk = mos.slice(i, i + 90);
          const ph = chunk.map(() => "?").join(",");
          const { results: af } = await db.prepare(
            `SELECT r2_key, name, taken_at, mos, uploaded_by FROM sla_archive_files WHERE tenant_id=? AND kind='photo' AND mos IN (${ph}) LIMIT 2000`
          ).bind(tenantId, ...chunk).all();
          for (const f of af || []) {
            photos.push({ url: await signedFileUrl(env, url.origin, "/sla/archive-file", f.r2_key), key: f.r2_key,
              name: f.name || f.r2_key.split("/").pop(), at: f.taken_at || null, jobRef: f.mos, by: f.uploaded_by || "", source: "archive" });
          }
        }
      } catch {}
    }
    photos.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
    return jsonResponse({ photos }, headers);
  }

  // Document areas (Compliance + custom) and the files in each.
  if (subpath === "/site/docs" && method === "GET") {
    const code = siteKeyOf(searchParams.get("siteCode"));
    if (!code) return jsonResponse({ areas: await getSiteAreas(env, tenantId), docs: {} }, headers);
    const areas = await getSiteAreas(env, tenantId);
    const docs = {};
    for (const area of areas) {
      const listed = await env.JOB_FILES.list({ prefix: `sitedocs/${code}/${area}/`, include: ["customMetadata"] });
      docs[area] = (await Promise.all((listed.objects || []).map(async o => ({
        url: await fileUrl(env, url, o.key), key: o.key,
        name: (o.customMetadata && o.customMetadata.name) || o.key.split("/").pop(),
        at: o.uploaded ? new Date(o.uploaded).toISOString() : null,
        by: o.customMetadata && o.customMetadata.by,
        size: o.size
      })))).sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
    }
    // If this site IS a portal project's site (siteCode matches its Pxxxx
    // number), inject the project's own documents as a "Project Documents"
    // area — engineers on the job and Sites both surface them here without a
    // separate lookup. Non-hidden files only.
    try {
      const raw = String(searchParams.get("siteCode") || "").trim();
      if (raw) {
        const proj = await env.DB.prepare(
          "SELECT id FROM projects WHERE tenant_id=? AND (number=? OR site_number=?) LIMIT 1"
        ).bind(tenantId, raw, raw).first();
        if (proj) {
          const { results: pfs } = await env.DB.prepare(
            "SELECT id, r2_key, title, name, uploaded_at, uploaded_by FROM project_files WHERE tenant_id=? AND project_id=? AND (hidden=0 OR hidden IS NULL) ORDER BY uploaded_at DESC"
          ).bind(tenantId, proj.id).all();
          if ((pfs || []).length) {
            const AREA = "Project Documents";
            if (!areas.includes(AREA)) areas.unshift(AREA);
            docs[AREA] = await Promise.all(pfs.map(async f => ({
              url: await signedFileUrl(env, url.origin, "/project/doc", f.r2_key, 86400),
              key: f.r2_key,
              name: f.title || f.name || f.r2_key.split("/").pop(),
              at: f.uploaded_at, by: f.uploaded_by, size: 0,
              projectDoc: true,   // marker: engineers/office see it but can't delete via /site/doc-delete
              fileId: f.id, projectId: proj.id,   // so an admin can rename it via /project/doc-update
            })));
          }
        }
      }
    } catch {}
    // Compliance certificates — the same files eicr-portal / fareham chart
    // shows. Surface them here as a "Compliance Certificates" area so an
    // engineer opening Site Documents finds a store's EICR / PAT / EM etc.
    // without leaving the page. Non-destructive read; delete/upload still
    // owned by the compliance chart. Matches by site_number → compliance_stores
    // via siteKeyOf-of-the-request (portal site number OR compliance code).
    try {
      const raw = String(searchParams.get("siteCode") || "").trim();
      if (raw) {
        // Two match paths: (a) the compliance store links directly to this site's
        // number, (b) the compliance code IS the request code (Co-op stores).
        const { results: files } = await env.DB.prepare(
          `SELECT f.id, f.scheme, f.code, f.type, f.year, f.filename, f.label, f.r2_key, f.uploaded_at, f.uploaded_by
             FROM compliance_files f
             LEFT JOIN compliance_stores s
                    ON s.tenant_id = f.tenant_id AND s.scheme = f.scheme AND s.code = f.code
            WHERE f.tenant_id = ?
              AND (s.site_number = ? OR f.code = ?)
            ORDER BY f.uploaded_at DESC`
        ).bind(tenantId, raw, raw).all();
        if ((files || []).length) {
          const AREA = "Compliance Certificates";
          if (!areas.includes(AREA)) areas.unshift(AREA);
          const TYPE_LBL = { fiveYear: "5 Year", pat: "PAT", em: "Emergency Lighting", emMonthly: "EM Monthly", emYearly: "EM Yearly", pv: "PV", ev: "EV", forecourt: "EV", pump: "Pump", other: "Other" };
          docs[AREA] = await Promise.all(files.map(async f => ({
            url: await signedFileUrl(env, url.origin, "/compliance/file", f.r2_key, 86400),
            key: f.r2_key,
            name: (f.label || f.filename || f.r2_key.split("/").pop())
              + " · " + (TYPE_LBL[f.type] || f.type || "compliance"),
            at: f.uploaded_at, by: f.uploaded_by, size: 0,
            complianceDoc: true,   // marker: managed on the compliance chart
          })));
        }
      }
    } catch {}
    return jsonResponse({ areas, docs }, headers);
  }

  // Upload a document (or a site photo) into an area — ADMINS ONLY (SLAAdmin |
  // FullAccess). Engineers are read-only in site documents; they add photos
  // through their jobs, which flow into Site Photos automatically.
  if (subpath === "/site/docs" && method === "POST") {
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Only office/admin can add site documents." }, headers, 403);
    const code = siteKeyOf(searchParams.get("siteCode"));
    const area = (searchParams.get("area") || "Compliance").replace(/[\/]/g, "-").trim();
    if (!code) return jsonResponse({ error: "Missing siteCode" }, headers, 400);
    let form;
    try { form = await request.formData(); }
    catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
    const file = form.get("file");
    if (!file) return jsonResponse({ error: "Missing file" }, headers, 400);
    const safe = (file.name || "file").replace(/[^\w.\-]+/g, "_");
    const key = `sitedocs/${code}/${area}/${Date.now()}-${safe}`;
    await env.JOB_FILES.put(key, file.stream(), {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
      customMetadata: { name: file.name || safe, by: (sess && sess.user && sess.user.username) || "", at: new Date().toISOString() }
    });
    // A small client-generated thumbnail rides along (photos) → stored as
    // <key>.thumb so the grid loads a tiny image instead of the full-res one.
    const thumb = form.get("thumb");
    if (thumb && typeof thumb.stream === "function") {
      try { await env.JOB_FILES.put(key + ".thumb", thumb.stream(), { httpMetadata: { contentType: thumb.type || "image/jpeg" } }); } catch {}
    }
    return jsonResponse({ ok: true, url: await r2Url(env, key, url.origin), key }, headers, 201);
  }

  // Serve a small thumbnail for a site photo / job photo — <key>.thumb if it
  // exists, else the original (edge-cached briefly so it's replaced once a thumb
  // is backfilled). Edge-cached on the KEY (ignoring the signature) so it's fast
  // across page loads. Same key constraints + sig gate as /site/doc.
  if (subpath === "/site/thumb" && method === "GET") {
    const key = searchParams.get("key");
    if (!key || !(String(key).startsWith("sitedocs/") || String(key).startsWith("jobs/")))
      return jsonResponse({ error: "Bad key" }, headers, 400);
    if (!sess && !(await verifyFileSig(env, key, searchParams)))
      return jsonResponse({ error: "Link expired or invalid" }, headers, 403);
    const cache = caches.default;
    const cacheKey = new Request(`${url.origin}/sla/site/thumb?key=${encodeURIComponent(key)}`);
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    let obj = await env.JOB_FILES.get(key + ".thumb");
    let cc = "public, max-age=31536000, immutable";
    if (!obj) { obj = await env.JOB_FILES.get(key); cc = "public, max-age=86400"; }   // no thumb yet → original
    if (!obj) return new Response("Not found", { status: 404, headers });
    const resp = new Response(obj.body, { status: 200, headers: {
      ...headers, "Content-Type": obj.httpMetadata?.contentType || "image/jpeg",
      "Content-Disposition": "inline", "Cache-Control": cc
    }});
    ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
    return resp;
  }

  // Store a thumbnail for an EXISTING photo (backfill) — client generates it.
  if (subpath === "/site/thumb" && method === "POST") {
    if (!sess) return jsonResponse({ error: "Not authenticated" }, headers, 401);
    let form;
    try { form = await request.formData(); }
    catch { return jsonResponse({ error: "Upload was incomplete — please retry.", incomplete: true }, headers, 400); }
    const key = String(form.get("key") || "");
    const thumb = form.get("thumb");
    if (!key || !(key.startsWith("sitedocs/") || key.startsWith("jobs/")) || !thumb || typeof thumb.stream !== "function")
      return jsonResponse({ error: "Bad request" }, headers, 400);
    await env.JOB_FILES.put(key + ".thumb", thumb.stream(), { httpMetadata: { contentType: thumb.type || "image/jpeg" } });
    // Drop any edge-cached original for this key so the new thumb is served next.
    try { ctx?.waitUntil(caches.default.delete(new Request(`${url.origin}/sla/site/thumb?key=${encodeURIComponent(key)}`))); } catch {}
    return jsonResponse({ ok: true }, headers);
  }

  // Stream a site document with CORS + inline, so an in-app viewer (PDF.js /
  // <img>) can fetch it cross-origin. Public like the image routes — the R2
  // public URL already exposes these; this just adds the CORS headers a
  // fetch-based viewer needs. Keys are constrained to the sitedocs/ prefix.
  if (subpath === "/site/doc" && method === "GET") {
    const key = searchParams.get("key");
    // Only ever serve site documents / job photos (never arbitrary bucket keys).
    if (!key || !(String(key).startsWith("sitedocs/") || String(key).startsWith("jobs/") || String(key).startsWith("sites/")))
      return jsonResponse({ error: "Bad key" }, headers, 400);
    // Access control: a valid, unexpired signature (minted by the authenticated
    // listing) or a live session. Falls open only when no signing secret is set.
    if (!sess && !(await verifyFileSig(env, key, searchParams)))
      return jsonResponse({ error: "Link expired or invalid" }, headers, 403);
    const obj = await env.JOB_FILES.get(key);
    if (!obj) return new Response("Not found", { status: 404, headers });
    return new Response(obj.body, { status: 200, headers: {
      ...headers,
      "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
      "Content-Disposition": "inline",
      "Cache-Control": "private, max-age=86400"
    }});
  }

  // Delete a document (admins only).
  if (subpath === "/site/doc-delete" && method === "POST") {
    if (!(await isSlaAdmin(env, tenantId, sess))) return jsonResponse({ error: "Forbidden" }, headers, 403);
    const { key } = await readJson(request);
    if (!key || !String(key).startsWith("sitedocs/")) return jsonResponse({ error: "Bad key" }, headers, 400);
    await env.JOB_FILES.delete(key);
    try { await env.JOB_FILES.delete(key + ".thumb"); } catch {}   // its thumbnail too
    return jsonResponse({ ok: true }, headers);
  }

  // Add a new document area (Full access only).
  if (subpath === "/site/area" && method === "POST") {
    if (!(await isFullAccess(env, tenantId, sess))) return jsonResponse({ error: "Only a Full-access user can add new folder areas." }, headers, 403);
    const { area } = await readJson(request);
    const clean = String(area || "").replace(/[\/]/g, "-").trim();
    if (!clean) return jsonResponse({ error: "Area name required" }, headers, 400);
    if (["Previous Jobs", "Site Photos"].some(r => r.toLowerCase() === clean.toLowerCase()))
      return jsonResponse({ error: "That name is reserved" }, headers, 400);
    return jsonResponse({ ok: true, areas: await addSiteArea(env, tenantId, clean) }, headers);
  }

  /* POST /sla/pdf  -> generate PDF from arbitrary HTML */
  if (subpath === "/pdf" && method === "POST") {
    const { html, filename } = await readJson(request);
    if (!html) return jsonResponse({ error: "Missing HTML" }, headers, 400);
    const pdf = await htmlToPdf(env, html);
    if (!pdf.ok) return jsonResponse({ error: "PDF generation failed" }, headers, 500);
    return new Response(pdf.buffer, { status: 200, headers: {
      ...headers, "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename || "job.pdf"}"`
    }});
  }

  return jsonResponse({ error: "Not found" }, headers, 404);
}

/* ================= HELPERS ================= */

/* ---- End-point criteria (server-side enforcement) ---- */
const PHOTO_STAGES = ["Before", "During", "After"];
const MIN_COMPLETE_NOTE = 15;

// How many photos this job already has in R2.
// Count a job's photos, optionally only those tagged with a given stage
// (Before/During/After). Completion insists on an "After" photo — the RA's
// "Before" work-area shot must not be the only picture on a finished job.
async function jobPhotoCount(env, id, stage) {
  try {
    const l = await env.JOB_FILES.list({ prefix: `jobs/${id}/photos/`, include: stage ? ["customMetadata"] : undefined });
    const objs = l.objects || [];
    if (stage) return objs.filter(o => (o.customMetadata && o.customMetadata.stage) === stage).length;
    return objs.length;
  } catch { return 0; }
}

// Join a list of missing items into readable English ("a, b and c").
function humanList(items) {
  const a = items.filter(Boolean);
  if (a.length <= 1) return a.join("");
  return a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
}

// Whether a job needs a customer signature. Default OFF for projects, ON
// otherwise; an explicit stored flag wins. Mirrors the client's sigRequired().
function jobIsProject(job) {
  return /^p\d/i.test(String((job && job.siteCode) || "")) ||
         /project/i.test(String((job && (job.storeType || job.client)) || ""));
}
function signatureRequiredFor(job) {
  return (job && job.requiresSignature !== undefined) ? !!job.requiresSignature : !jobIsProject(job);
}
function photoRequiredFor(job) {
  return (job && job.requiresPhoto !== undefined) ? !!job.requiresPhoto : !jobIsProject(job);
}
function noteRequiredFor(job) {
  return (job && job.requiresNote !== undefined) ? !!job.requiresNote : !jobIsProject(job);
}

// Complete = a completion note + an (After) photo + the customer's signature —
// each demanded only when the job requires it. Projects default to NONE (they
// can complete with nothing); everything else requires all three.
function firestopMissing(job) {
  const rec = (job && job.firestop) || {};
  const seals = Array.isArray(rec.seals) ? rec.seals : [];
  const miss = [];
  if (!seals.length) miss.push("at least one seal on the firestopping record");
  else if (!seals.some(s => (s.beforePhotos || []).length && (s.afterPhotos || []).length))
    miss.push("before and after photos on a seal");
  if (!rec.signatureKey) miss.push("the signed declaration");
  return miss;
}
// Site-audit job: a single job carrying a checklist of items (job.auditItems),
// each needing ONE completion photo in the field. Completion is per-item, not the
// standard note/photo/signature.
function isAuditJob(job) { return !!(job && Array.isArray(job.auditItems) && job.auditItems.length); }
function auditMissing(job) {
  const items = (job && job.auditItems) || [];
  const tasks = items.filter(it => it && !it.header);   // section headers aren't completable
  const outstanding = tasks.filter(it => !(it.done && it.donePhoto));
  if (!outstanding.length) return [];
  return [`a completion photo on ${outstanding.length} of ${tasks.length} audit item${tasks.length === 1 ? "" : "s"}`];
}
// Normalise a builder's audit-item list into the stored shape, PRESERVING each
// item's completion state + photos from the existing job (matched by id) so an
// office text edit never wipes an engineer's completed work.
function normAuditItems(input, existing) {
  if (!Array.isArray(input)) return existing?.auditItems;   // undefined = leave untouched
  const prev = {};
  for (const it of (existing?.auditItems || [])) if (it && it.id) prev[it.id] = it;
  const out = [];
  for (const raw of input) {
    if (!raw) continue;
    if (raw.header) {                                        // a section header — no photo/completion
      const ht = String(raw.text || raw.title || "").trim();
      if (ht) out.push({ id: String(raw.id || "") || crypto.randomUUID(), text: ht.slice(0, 2000), header: true });
      if (out.length >= 200) break;
      continue;
    }
    const text = String(raw.text || raw.title || "").trim();
    if (!text && !(raw.id && prev[raw.id])) continue;       // drop blank new rows
    const id = String(raw.id || "") || crypto.randomUUID();
    const was = prev[id] || {};
    out.push({
      id,
      text: (text || was.text || "").slice(0, 2000),
      refPhotos: Array.isArray(raw.refPhotos) ? raw.refPhotos.filter(Boolean).slice(0, 12)
                 : (Array.isArray(was.refPhotos) ? was.refPhotos : []),
      done: !!was.done,
      donePhoto: was.donePhoto || null,
      doneAt: was.doneAt || null,
      doneBy: was.doneBy || null,
      extraPhotos: Array.isArray(was.extraPhotos) ? was.extraPhotos : [],
      // Optional per-item note — kept across re-saves (written via /audit-item).
      note: (raw.note != null ? String(raw.note).slice(0, 2000) : (was.note || "")),
      noteBy: was.noteBy || null,
      noteAt: was.noteAt || null,
    });
    if (out.length >= 200) break;                            // sane cap
  }
  return out;
}

// ── Electrical test → remedials ──────────────────────────────────────────────
// An electrical-test job carries a list of REMEDIAL works the engineer records:
// each item = code (C1/C2/C3/FI), description, duration (minutes), material £, and
// photos (keys under jobs/<id>/remedial/<itemId>/…). The office reviews these, and
// one tap turns them into a new unassigned site-audit works job.
function isElecTest(job) { return !!(job && job.elecTest); }
function normRemedials(input, existing) {
  if (!Array.isArray(input)) return existing?.remedials;    // undefined = leave untouched
  const prev = {};
  for (const it of (existing?.remedials || [])) if (it && it.id) prev[it.id] = it;
  const CODES = ["C1", "C2", "C3", "FI"];
  const out = [];
  for (const raw of input) {
    if (!raw) continue;
    const id = String(raw.id || "") || crypto.randomUUID();
    const was = prev[id] || {};
    const description = String(raw.description != null ? raw.description : (was.description || "")).slice(0, 2000);
    const upper = String(raw.code || "").toUpperCase();
    const code = CODES.includes(upper) ? upper : (raw.code === "" ? "" : (was.code || ""));
    let minutes = raw.minutes !== undefined ? Number(raw.minutes) : was.minutes;
    if (!(minutes >= 0) || !isFinite(minutes)) minutes = 0;
    let materialCost = raw.materialCost !== undefined ? Number(raw.materialCost) : was.materialCost;
    if (!(materialCost >= 0) || !isFinite(materialCost)) materialCost = 0;
    const photos = Array.isArray(raw.photos)
      ? raw.photos.map(p => (typeof p === "string" ? p : (p && p.key))).filter(Boolean).slice(0, 20)
      : (Array.isArray(was.photos) ? was.photos : []);
    if (!description && !photos.length && !(raw.id && prev[raw.id])) continue;   // drop blank new rows
    out.push({ id, code, description, minutes: Math.round(minutes), materialCost: Math.round(materialCost * 100) / 100, photos });
    if (out.length >= 200) break;
  }
  return out;
}
// Response-only: viewable photo URLs per remedial item.
async function decorateRemedials(env, remedials, origin) {
  if (!Array.isArray(remedials)) return remedials;
  return Promise.all(remedials.map(async r => ({
    ...r,
    photoUrls: await Promise.all((r.photos || []).map(async k => ({ key: k, url: await r2Url(env, k, origin), thumb: await r2Thumb(env, k, origin) }))),
  })));
}

function completionMissing(job, patch, afterPhotoCount) {
  // Firestopping jobs are completed by the RIA record (seals + photos +
  // signed declaration), NOT the standard note/photo/signature.
  if (job && job.firestopping) return firestopMissing(job);
  // EM / PAT jobs are completed by the portal certificate (filled + signed on the
  // job, then submitted for office review) — not the standard note/photo/signature.
  if (job && (job.emTest || job.pat)) return [];
  // Electrical-test jobs: the remedials list is the deliverable (a clean test has
  // none), so completion is relaxed — the engineer taps Complete when finished.
  if (isElecTest(job)) return [];
  // Pump maintenance jobs are completed by the portal pump record (checklist +
  // photos/video + signatures, submitted for office review) — like EM/PAT, the
  // job auto-completes server-side when the record is submitted (maybeCompletePumpJob).
  if (job && job.pumpMaintenance) return [];
  // Site-audit jobs complete when every checklist item has its completion photo.
  if (isAuditJob(job)) return auditMissing(job);
  // Investigate-only jobs have relaxed gates — Connor sets Quote/Complete freely.
  if (job && job.investigateOnly) return [];
  const miss = [];
  if (noteRequiredFor(job) && String(patch.note || "").trim().length < MIN_COMPLETE_NOTE) miss.push("a completion note");
  if (photoRequiredFor(job) && afterPhotoCount < 1) miss.push("a completion photo (After)");
  if (signatureRequiredFor(job) && (!job.signature || !job.signature.fileKey)) miss.push("the customer signature");
  return miss;
}

// Quote = the quote pack the office prices from + photos + signature.
function quoteMissing(job, patch, photoCount) {
  // Investigate-only jobs: relaxed — no quote pack required (findings go in the note).
  if (job && job.investigateOnly) return [];
  const q = (patch.quote && typeof patch.quote === "object") ? patch.quote : (job.quote || {});
  const miss = [];
  // Match the engineer's on-site quote panel (engineer-job.html collectQuote):
  // materials, time restrictions, estimated duration, access equipment. The old
  // free-text description/reason fields were replaced by these structured ones —
  // requiring them here (with no field to fill) is what blocked engineers.
  const hasAccess = Array.isArray(q.accessEquipment) ? q.accessEquipment.length > 0 : !!String(q.access || "").trim();
  if (!String(q.materials || "").trim())        miss.push("the materials");
  if (!String(q.timeRestrictions || "").trim()) miss.push("time restrictions (put ‘none’ if there are none)");
  if (!(parseFloat(q.estDurationHours) > 0))    miss.push("the estimated duration");
  if (!hasAccess)                               miss.push("the access equipment");
  if (photoRequiredFor(job) && photoCount < 1) miss.push("at least one photo");
  if (signatureRequiredFor(job) && (!job.signature || !job.signature.fileKey)) miss.push("the customer signature");
  return miss;
}

/* ── Quote pipeline helpers (engineer "To Quote" → office sends → order → works job) ──
   A job with status "Quote" IS the record; job.quote is the engineer's pack.
   The office stamps job.quoteSent when the quote is sent to the client, and
   job.quoteWorksJobId links the works job raised once the order lands. */
function quoteCapturedAt(j) {
  const h = Array.isArray(j.statusHistory) ? j.statusHistory : [];
  for (let i = h.length - 1; i >= 0; i--) if (h[i] && h[i].status === "Quote") return h[i].at;
  return j.updatedAt || null;
}
function quoteRow(j, money) {
  const q = j.quote || {};
  const qs = j.quoteSent || null;
  return {
    id: j.id,
    ref: j.helpdeskRef || j.id,
    siteName: j.siteName || "", siteCode: j.siteCode || "",
    engineers: assignedList(j),
    description: j.description || "",
    scheduledAt: j.scheduledAt || null,
    quotedAt: quoteCapturedAt(j),
    quote: {
      materials: q.materials || "", timeRestrictions: q.timeRestrictions || "",
      estDurationHours: (q.estDurationHours != null ? q.estDurationHours : ""),
      engineersRequired: q.engineersRequired || 1,
      accessEquipment: Array.isArray(q.accessEquipment) ? q.accessEquipment : (q.access ? [q.access] : []),
      barriersRequired: q.barriersRequired, disruptionToClient: q.disruptionToClient,
      disruptionNote: q.disruptionNote || "", description: q.description || "",
      reason: q.reason || "", notes: q.notes || "", capturedBy: q.capturedBy || ""
    },
    sent: qs ? {
      at: qs.at, by: qs.by, quoteNumber: qs.quoteNumber || "",
      amountExVat: money ? (qs.amountExVat ?? null) : null,
      amountIncVat: money ? (qs.amountIncVat ?? null) : null,
      labourCost: money ? (qs.labourCost ?? null) : null,
      materialsCost: money ? (qs.materialsCost ?? null) : null
    } : null,
    worksJobId: j.quoteWorksJobId || null,
    sortAt: (qs && qs.at) || quoteCapturedAt(j) || j.updatedAt || ""
  };
}
// The works-job description: quote scope PRIMARY (no £ — engineer-visible), the
// original job text kept below as secondary.
function buildQuoteWorksDescription(src) {
  const q = src.quote || {};
  const L = ["🧾 QUOTED WORKS — ordered, now to be carried out"];
  if (q.description) L.push(q.description);
  if (q.materials) L.push("Materials: " + q.materials);
  const dur = (q.estDurationHours != null && q.estDurationHours !== "")
    ? (q.estDurationHours + " hr" + ((q.engineersRequired > 1) ? " × " + q.engineersRequired + " engineers" : "")) : "";
  if (dur) L.push("Estimated duration: " + dur);
  if (q.timeRestrictions) L.push("Time restrictions: " + q.timeRestrictions);
  const acc = Array.isArray(q.accessEquipment) ? q.accessEquipment.join(", ") : (q.access || "");
  if (acc) L.push("Access equipment: " + acc);
  if (q.barriersRequired != null) L.push("Barriers required: " + (q.barriersRequired ? "Yes" : "No"));
  if (q.disruptionToClient != null) L.push("Disruption to client: " + (q.disruptionToClient ? ("Yes" + (q.disruptionNote ? " — " + q.disruptionNote : "")) : "No"));
  if (q.notes) L.push("Notes: " + q.notes);
  return L.join("\n");
}
async function getQuoteNotify(env, tenantId) {
  try {
    const db = tenantDB(env, tenantId);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "sla:quoteNotify:" + tenantId).first();
    if (row) { const v = JSON.parse(row.value); const a = Array.isArray(v) ? v : (v && v.users); if (Array.isArray(a) && a.length) return a; }
  } catch {}
  return ["Greg Line"];   // default recipient (editable on the Quotes page)
}
async function setQuoteNotify(env, tenantId, notify) {
  let users = Array.isArray(notify) ? notify : String(notify || "").split(",");
  users = users.map(s => String(s).trim()).filter(Boolean);
  if (!users.length) users = ["Greg Line"];
  const db = tenantDB(env, tenantId);
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, "sla:quoteNotify:" + tenantId, JSON.stringify(users)).run();
  return users;
}

// On Hold = a reason and what's needed to resume (approval is handled separately).
function holdMissing(patch, job) {
  if (job && job.investigateOnly) return [];   // relaxed gates for investigate-only jobs
  const h = (patch.hold && typeof patch.hold === "object") ? patch.hold : (job.hold || {});
  const miss = [];
  if (!String(h.reason || "").trim()) miss.push("the reason");
  if (!String(h.needs || "").trim())  miss.push("what's needed to resume");
  return miss;
}

// Does this job need the pre-start risk assessment? The job's own setting, else
// every job except a project's (mirrors signature/photo/note below).
function raRequiredFor(job) {
  return (job && job.requiresRA !== undefined) ? !!job.requiresRA : !jobIsProject(job);
}
// In Progress = the pre-start risk assessment ticked "safe to proceed".
function raMissing(patch, job) {
  const ra = (patch.riskAssessment && typeof patch.riskAssessment === "object") ? patch.riskAssessment : (job.riskAssessment || {});
  return ra.safe === true ? [] : ["the risk assessment (safe to proceed)"];
}

// The engineer's OTHER jobs that aren't yet at a valid end point — used to block
// them from starting the next one. Returns the first blocker, or null.
// Clock an engineer on for the day if they aren't already (their first job
// status change "starts their day"). COALESCE keeps any existing clock-on, so
// this never overwrites a real Start-my-day and is safe to replay.
async function ensureClockOn(env, tenantId, username, gps, localDate) {
  try {
    if (!username) return;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(localDate || "") ? localDate : new Date().toISOString().slice(0, 10);
    await env.DB.prepare(`
      INSERT INTO shifts (tenant_id, username, date, clock_on_at, clock_on_gps)
      VALUES (?,?,?,?,?)
      ON CONFLICT(username, date) DO UPDATE SET
        clock_on_at  = COALESCE(shifts.clock_on_at, excluded.clock_on_at),
        clock_on_gps = COALESCE(shifts.clock_on_gps, excluded.clock_on_gps)
    `).bind(tenantId, username, date, new Date().toISOString(), gps || null).run();
  } catch (e) { /* non-fatal */ }
}

// Two jobs are "at the same site" when their store codes match numerically
// (0125 = 125), else when their site names match once punctuation/case are
// stripped. Used so an engineer with several jobs at one store can have them
// ALL In Progress at once (Sep 2026 — before this, only the first could be
// started, so the other blocks sat amber on the scheduler all visit and were
// "completed" as paperwork at the end).
export function sameSiteJob(a, b) {
  if (!a || !b) return false;
  const ka = siteKeyOf(a.siteCode), kb = siteKeyOf(b.siteCode);
  if (ka && kb) return ka === kb;
  const na = String(a.siteName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const nb = String(b.siteName || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return !!na && na === nb;
}

export async function findBlockingJob(env, tenantId, username, exceptId, exceptJob = null) {
  const uNorm = normId(username);
  const jobs = await listJobs(env, tenantId);
  const doneNames = new Set((await getCategories(env, tenantId)).filter(c => c.done).map(c => String(c.name).toLowerCase()));
  const isFinished = s => { const v = String(s || "").toLowerCase(); return DONE_STATES.has(v) || doneNames.has(v); };
  for (const j of jobs) {
    if (String(j.id) === String(exceptId)) continue;
    if (!assignedList(j).some(a => normId(a) === uNorm)) continue;
    // EM/PAT jobs are DESIGNED to overlap — an emergency-light job sits idle for a
    // ~3h battery drain-down and a PAT runs alongside, so one in progress must never
    // block the engineer starting another job.
    if (j.emTest || j.pat) continue;
    // On a shared job, judge THIS engineer's own status — a co-worker being mid-job
    // must never block them.
    const st = effStatus(j, uNorm);
    // A FINISHED job never blocks — not even a safety flag left open on it. An
    // engineer can raise an RA "can't proceed safely" block, the office clears it
    // (or they work through it), and they complete the job; if the raBlock is left
    // state:"open" on the finished job, it must NOT bar their next job. Covers
    // Complete/Closed/Invoiced/Cancelled and custom "done" categories, per this
    // engineer's own slice. (This is what stranded Lionel: REM0197 Complete but
    // raBlock still open, 6 Nov 2026.)
    if (isFinished(st)) continue;
    // Jobs at the SAME SITE run together (one visit, several job numbers) — an
    // active job at this store never blocks starting another job at the store.
    // A pending on-hold / safety flag there still does.
    if (exceptJob && sameSiteJob(j, exceptJob)) {
      if (st === "In Progress" || st === "Travelling") continue;
    }
    if (j.raBlock && j.raBlock.state === "open")
      return { id: j.id, ref: j.helpdeskRef || j.id, kind: "safety", why: "it's flagged 'can't proceed safely' — waiting for the office" };
    if (st === "In Progress" || st === "Travelling")
      return { id: j.id, ref: j.helpdeskRef || j.id, kind: "active", why: `it's still ${st}` };
    if (st === "On Hold") {
      const ap = j.hold && j.hold.approval;
      if (!ap || ap.state !== "approved")
        return { id: j.id, ref: j.helpdeskRef || j.id, kind: "holdPending", why: "its on-hold is waiting for an admin to approve" };
    }
  }
  return null;
}

async function readJson(r) { const t = await r.text(); return t ? JSON.parse(t) : {}; }

// Trim a string to at most `maxBytes` UTF-8 bytes (never splitting a character)
// for use inside a LIKE pattern — D1 rejects patterns over 50 bytes.
function likeKey(str, maxBytes = 40) {
  let out = ""; let bytes = 0;
  for (const ch of String(str || "")) {
    const b = new TextEncoder().encode(ch).length;
    if (bytes + b > maxBytes) break;
    out += ch; bytes += b;
  }
  return out;
}

function jsonResponse(data, headers, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status, headers: { "Content-Type": "application/json", ...headers }
  });
}

/* ================= STATUS ================= */

const CANONICAL_STATUSES = [
  "Pending","Scheduled","Travelling","In Progress",
  "Complete","On Hold","Closed Jobs","Invoiced","Order","Quote","Cancelled"
];

// `extra` = the tenant's custom category NAMES (strings). A job explicitly set
// to one of them (from the UI) must keep that exact status instead of collapsing
// to "Pending". Built-in aliases still map. Truly-unknown statuses (e.g. odd
// inbound values) still default to "Pending" so garbage never leaks onto the
// board.
function normalizeStatus(status, extra) {
  if (!status) return "Pending";
  const s = status.toLowerCase().trim();
  if (s === "open" || s === "with contractor - r") return "Pending";
  if (s === "completed") return "Complete";
  if (s === "closed") return "Closed Jobs";
  // "Cancelled" is its OWN status (Sep 2026) — it used to collapse into Closed
  // Jobs, so a client cancellation was indistinguishable from an invoiced job.
  if (s === "cancelled" || s === "canceled" || s === "cancel") return "Cancelled";
  const all = (Array.isArray(extra) && extra.length) ? CANONICAL_STATUSES.concat(extra) : CANONICAL_STATUSES;
  return all.find(x => x.toLowerCase() === s) || "Pending";
}

/* ================= ASSIGNMENT ================= */

// Normalise an engineer identifier so "John Thorn", "john.thorn" and "JOHN.THORN"
// all compare equal.
const normId = s => (s || "").toLowerCase().replace(/\s+/g, ".").trim();

// Canonical priority strings (the inbound route accepts these verbatim).
const PRIORITY_SET = new Set(["Priority 1", "Priority 2", "Priority 3", "Priority 4"]);

// URL-decode a path segment; a lone "%" must not crash the route.
function safeDecode(s) { try { return decodeURIComponent(s ?? ""); } catch { return s ?? ""; } }

// A job may have many assigned engineers (assignedEngineers[]); fall back to the
// legacy single assignedTo for older records.
function assignedList(job) {
  if (Array.isArray(job.assignedEngineers) && job.assignedEngineers.length) {
    return job.assignedEngineers.filter(Boolean);
  }
  return job.assignedTo ? [job.assignedTo] : [];
}

/* ===== Per-engineer status ("only status per engineer") =====
   A job worked by 2+ engineers keeps ONE shared record (RA, photos, signature,
   notes are all shared) but each engineer tracks their OWN status/day in
   engStatus[normId] = {status, at, by}. Single-engineer jobs never use this —
   they keep the plain top-level status, so the Zapier intake and every ordinary
   job are unchanged. The board's top-level `status` is a rollup of the engineers'
   statuses so filters/badges still work. */
function isMultiEng(job) { return assignedList(job).length >= 2; }
const DONE_STATES = new Set(["complete", "closed jobs", "closed", "invoiced", "cancelled"]);
/* ── Cancellation stamps (Sep 2026) ──
   A job that moves INTO "Cancelled" carries WHEN it happened, WHO did it and WHY
   (cancelledAt / cancelledBy / cancelReason / cancelSource) — the board pill and
   the job card show them. Moving back OUT of Cancelled (reinstated) clears the
   stamps; the statusHistory keeps the full trail either way. `opts` may carry
   {by, reason, source:"office"|"client"|"email", at}. */
function stampCancelled(job, opts = {}) {
  const now = opts.at && Number.isFinite(Date.parse(opts.at)) ? new Date(opts.at).toISOString() : new Date().toISOString();
  job.cancelledAt = now;
  job.cancelledBy = String(opts.by || "").slice(0, 80) || "office";
  job.cancelReason = String(opts.reason || "").slice(0, 500);
  job.cancelSource = opts.source || "office";
}
function clearCancelled(job) {
  delete job.cancelledAt; delete job.cancelledBy; delete job.cancelReason; delete job.cancelSource;
}
const isCancelledStatus = s => String(s || "").toLowerCase() === "cancelled";
// One engineer's status on a job (their own slice, else the shared status —
// which also covers legacy jobs and an engineer not yet diverged).
function effStatus(job, engNorm) {
  if (job && job.engStatus && job.engStatus[engNorm] && job.engStatus[engNorm].status) return job.engStatus[engNorm].status;
  return job ? job.status : "Pending";
}
// One engineer's OWN scheduled slot on a multi-engineer job (their engSchedule
// slice), else the shared top-level scheduledAt/End — so single-engineer jobs
// and legacy jobs are unchanged, and each engineer on a shared job can carry a
// different time without moving anyone else's.
function effSchedule(job, engNorm) {
  const es = job && job.engSchedule && job.engSchedule[engNorm];
  if (es && es.scheduledAt) return { scheduledAt: es.scheduledAt, scheduledEnd: es.scheduledEnd || null };
  return { scheduledAt: (job && job.scheduledAt) || null, scheduledEnd: (job && job.scheduledEnd) || null };
}
// Drop engSchedule slices for engineers no longer on the job (keeps it tidy).
function pruneEngSchedule(job) {
  if (!job || !job.engSchedule) return;
  const on = new Set(assignedList(job).map(normId));
  for (const k of Object.keys(job.engSchedule)) if (!on.has(k)) delete job.engSchedule[k];
  if (!Object.keys(job.engSchedule).length) job.engSchedule = undefined;
}
// Roll each engineer's status up into the single board status: Complete only when
// EVERYONE is done; otherwise reflect the most-active engineer.
function rollupStatus(job) {
  const engs = assignedList(job).map(normId);
  if (!engs.length) return job.status;
  const sts = engs.map(e => effStatus(job, e));
  if (sts.every(s => DONE_STATES.has(String(s).toLowerCase()))) return "Complete";
  for (const rank of ["In Progress", "Travelling", "On Hold", "Quote", "Order", "Scheduled", "Pending"]) {
    if (sts.some(s => s === rank)) return rank;
  }
  return sts.find(s => !DONE_STATES.has(String(s).toLowerCase())) || job.status;
}
// Make sure every assigned engineer on a multi-engineer job has a status slice.
// Called whenever the roster changes: an engineer already on the job keeps the
// shared status; a newcomer starts at "Scheduled" (they haven't started yet).
function seedEngStatus(job, prevEngs, prevStatus, now) {
  if (!isMultiEng(job)) return;
  job.engStatus = job.engStatus || {};
  // prevEngs may arrive as an array (patch path) or a Set (create path) — or be
  // absent. Normalise to an array before mapping so `.map` never blows up.
  const prevArr = prevEngs instanceof Set ? [...prevEngs] : (Array.isArray(prevEngs) ? prevEngs : []);
  const prev = new Set(prevArr.map(normId));
  for (const e of assignedList(job).map(normId)) {
    if (job.engStatus[e]) continue;
    job.engStatus[e] = { status: prev.has(e) ? (prevStatus || "Scheduled") : "Scheduled", at: now, by: "system" };
  }
}

/* ===== Pairs ("works with") =====
   job.mateOf = { <mate normId>: <lead username> } — the mate is on this job only
   because they work with the lead that day (set by routes/tomorrow.js). The two
   move as one: either of them changing their status changes the other's too. */
function pruneMateOf(raw, engineers) {
  if (!raw || typeof raw !== "object") return undefined;
  const on = new Set((engineers || []).map(normId));
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const m = normId(k), lead = String(v || "").trim();
    // Kept while the MATE is on the job, even if the lead has since been taken off
    // it — that is how tomorrow.js knows to take the mate off as well.
    if (!lead || !on.has(m) || m === normId(lead)) continue;
    out[m] = lead;
  }
  return Object.keys(out).length ? out : undefined;
}
// Everyone paired with `engNorm` on this job: the lead they work with, and anyone
// who works with them. Only people still on the job.
function pairPartners(job, engNorm) {
  const m = job && job.mateOf; if (!m || !engNorm) return [];
  const on = new Set(assignedList(job).map(normId));
  const out = new Set();
  if (m[engNorm]) out.add(normId(m[engNorm]));
  for (const [mate, lead] of Object.entries(m)) if (normId(lead) === engNorm) out.add(normId(mate));
  out.delete(engNorm);
  return [...out].filter(e => on.has(e));
}
// The partner's job time is recorded too — but only on a day they have started
// their own day (pressed Start my day, or tapped a job themselves) and not yet
// ended it. So a mate who is off never collects time on the lead's jobs.
async function trackPairTime(env, tenantId, actorNorm, before, updated) {
  const partners = pairPartners(updated, actorNorm);
  if (!partners.length) return;
  const today = londonNow().date;
  for (const p of partners) {
    const username = assignedList(updated).find(a => normId(a) === p);
    if (!username) continue;
    let on = null;
    try { on = await env.DB.prepare("SELECT clock_on_at, clock_off_at FROM shifts WHERE tenant_id=? AND username=? AND date=?").bind(tenantId, username, today).first(); } catch {}
    if (!on || !on.clock_on_at || on.clock_off_at) continue;
    // Their OWN side of the job, before and after — not the whole job's rollup.
    await trackJobTime(env, tenantId, username,
      before ? { ...before, status: effStatus(before, p) } : before,
      { ...updated, status: effStatus(updated, p) });
  }
}
// Write a job back ONLY if nobody else changed it since it was read (the engineers
// may be working it right now). False = somebody did; the caller tries again later.
async function casSaveJob(env, tenantId, rawBefore, job) {
  const r = await tenantDB(env, tenantId).prepare(
    "UPDATE sla_jobs SET data=?, assigned_to=?, status=?, updated_at=? WHERE tenant_id=? AND id=? AND data=?"
  ).bind(JSON.stringify(job), job.assignedTo || null, job.status || null, job.updatedAt || null, tenantId, job.id, rawBefore).run();
  return !!(r && r.meta && r.meta.changes);
}
async function rawJob(env, tenantId, id) {
  const row = await tenantDB(env, tenantId).prepare("SELECT data FROM sla_jobs WHERE tenant_id = ? AND id = ?").bind(tenantId, id).first();
  if (!row) return null;
  try { return { raw: row.data, job: JSON.parse(row.data) }; } catch { return null; }
}
// Put one more engineer on a job (a mate joining their lead's job). Their side
// starts in step with `follow` (the lead), carries the lead's own time slot, and
// with `quiet` is marked as already told — a mate gets ONE "you're with X" message
// for the day, not a push per job. Returns the saved job, or null if nothing
// changed (or the job was being changed by someone else — tried again next time).
export async function addEngineerToJob(env, tenantId, jobId, username, opts = {}) {
  const got = await rawJob(env, tenantId, jobId);
  if (!got) return null;
  const job = got.job, me = normId(username);
  const prev = assignedList(job);
  const now = new Date().toISOString();
  if (prev.some(a => normId(a) === me)) {
    if (!opts.follow || (job.mateOf && job.mateOf[me] === opts.follow)) return null;
    if (!(job.mateOf && job.mateOf[me])) return null;          // on the job in their own right — leave alone
    job.mateOf = pruneMateOf(Object.assign({}, job.mateOf, { [me]: opts.follow }), prev);
    job.updatedAt = now;
    return (await casSaveJob(env, tenantId, got.raw, job)) ? job : null;
  }
  if (job.releaseNotified && !job.releaseNotifiedBy) { job.releaseNotifiedBy = {}; for (const e of prev) job.releaseNotifiedBy[normId(e)] = true; }
  job.assignedEngineers = prev.concat([username]);
  job.assignedTo = job.assignedEngineers[0] || "";
  seedEngStatus(job, prev, job.status, now);
  const lead = opts.follow ? normId(opts.follow) : "";
  if (lead && prev.some(a => normId(a) === lead)) {
    job.engStatus = job.engStatus || {};
    job.engStatus[me] = { status: effStatus(job, lead), at: now, by: "works with " + opts.follow, pair: true };
    if (job.engSchedule && job.engSchedule[lead]) job.engSchedule[me] = { ...job.engSchedule[lead] };
    if (job.engRelease && job.engRelease[lead]) job.engRelease[me] = { ...job.engRelease[lead] };
    job.mateOf = pruneMateOf(Object.assign({}, job.mateOf, { [me]: opts.follow }), job.assignedEngineers);
  }
  if (opts.quiet) { job.releaseNotifiedBy = job.releaseNotifiedBy || {}; job.releaseNotifiedBy[me] = true; }
  job.status = rollupStatus(job);
  if (opts.note) (job.events ||= []).push({ at: now, by: "system", type: "note", note: String(opts.note).slice(0, 300) });
  job.updatedAt = now;
  return (await casSaveJob(env, tenantId, got.raw, job)) ? job : null;
}
// Take an engineer back off a job. With `onlyIfNotStarted`, someone who has
// already started (or finished) it stays — their record is real.
export async function removeEngineerFromJob(env, tenantId, jobId, username, opts = {}) {
  const got = await rawJob(env, tenantId, jobId);
  if (!got) return null;
  const job = got.job, me = normId(username);
  const prev = assignedList(job);
  if (!prev.some(a => normId(a) === me)) return null;
  const now = new Date().toISOString();
  // "Started" here means by THEM: a side that only followed their lead's taps
  // (pair) is not their own work, unless the job is already finished.
  const sl = job.engStatus && job.engStatus[me];
  const startedByThem = sl ? ((!sl.pair && autoJobStarted(job, me)) || DONE_STATES.has(String(sl.status || "").toLowerCase())) : autoJobStarted(job, me);
  if (opts.onlyIfNotStarted && startedByThem) {
    // They stay, in their own right: drop the "with" link so nothing tries again.
    if (!(job.mateOf && job.mateOf[me])) return null;
    const m = Object.assign({}, job.mateOf); delete m[me];
    job.mateOf = pruneMateOf(m, prev); job.updatedAt = now;
    return (await casSaveJob(env, tenantId, got.raw, job)) ? job : null;
  }
  job.assignedEngineers = prev.filter(a => normId(a) !== me);
  job.assignedTo = job.assignedEngineers[0] || "";
  if (job.engStatus) delete job.engStatus[me];
  if (job.engSchedule) delete job.engSchedule[me];
  if (job.engRelease) { delete job.engRelease[me]; if (!Object.keys(job.engRelease).length) job.engRelease = undefined; }
  if (job.releaseNotifiedBy) delete job.releaseNotifiedBy[me];
  pruneEngSchedule(job);
  job.mateOf = pruneMateOf(job.mateOf, job.assignedEngineers);
  if (job.assignedEngineers.length < 2) {
    // Back to one engineer: the plain top-level status is theirs again.
    const only = job.assignedEngineers[0] ? normId(job.assignedEngineers[0]) : "";
    if (only && job.engStatus && job.engStatus[only]) job.status = job.engStatus[only].status;
    job.engStatus = undefined;
  } else job.status = rollupStatus(job);
  if (opts.note) (job.events ||= []).push({ at: now, by: "system", type: "note", note: String(opts.note).slice(0, 300) });
  job.updatedAt = now;
  return (await casSaveJob(env, tenantId, got.raw, job)) ? job : null;
}

/* ================= JOB RELEASE (visibility scheduling) =================
   A job can carry a `release` object controlling WHEN its assigned engineers
   first see it (and get the assignment push):
     { mode:'now' }        – default: visible immediately (same as no release)
     { mode:'at', at:ISO }  – visible from an exact instant (custom date/time)
     { mode:'dayBefore' }   – visible from 17:00 Europe/London the day before the
                              scheduled day (recomputed live so it tracks reschedules)
     { mode:'afterPrev' }   – visible once every EARLIER same-day job for that
                              engineer is finished (the "stacked / drip" queue)
   `job.releaseNotified` flips true the first time the job is both visible AND
   has an engineer, when the assignment push fires. */
function londonOffsetMs(utcMs) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/London", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(utcMs)).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  const hh = p.hour === "24" ? 0 : Number(p.hour);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hh, Number(p.minute), Number(p.second)) - utcMs;
}
function londonInstant(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  return guess - londonOffsetMs(guess);   // one correction is exact except across the DST second
}
function londonHourDayBefore(schedISO, hour) {
  const s = Date.parse(schedISO); if (!Number.isFinite(s)) return null;
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(s)).split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d)); prev.setUTCDate(prev.getUTCDate() - 1);
  const h = Number.isFinite(Number(hour)) ? Math.max(0, Math.min(23, Number(hour))) : 17;
  return londonInstant(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), h, 0);
}
// The instant a time-based release becomes visible (ms), or null for now/afterPrev.
function releaseInstant(job) {
  const r = job && job.release;
  if (!r || !r.mode || r.mode === "now") return null;
  if (r.mode === "at") { const t = Date.parse(r.at); return Number.isFinite(t) ? t : null; }
  // dayBefore: the evening before the scheduled day, at r.hour (Europe/London,
  // default 17:00) — used by the project multi-day drip feed.
  if (r.mode === "dayBefore") return job.scheduledAt ? londonHourDayBefore(job.scheduledAt, r.hour) : null;
  return null;
}
// An AUTO-generated job — a project multi-day "series" day OR a fallback day — is
// auto-SKIPPED (dropped) if the engineer picked up another REAL job that same day,
// so it never double-books. For a series job, its own same-series siblings don't
// count; for a fallback, other fallbacks don't count — anything else that day does.
// `onlyEng` (a normId) asks the question for ONE engineer on the job — used by the
// per-engineer view, so a mate's own clash never hides the job from the lead.
// A day that has been STARTED (Travelling / In Progress / finished) never steps
// aside: a job the engineer is working must not vanish from their list.
function autoJobStarted(job, engNorm) {
  const s = String(engNorm ? effStatus(job, engNorm) : (job && job.status) || "").toLowerCase();
  return s === "travelling" || s === "in progress" || DONE_STATES.has(s);
}
function engineerHasOtherJobThatDay(job, allJobs, onlyEng) {
  if (!job || !job.scheduledAt) return false;
  const isSeries = !!job.seriesId, isFallback = !!job.fallback;
  if (!isSeries && !isFallback) return false;   // only auto jobs get auto-dropped
  const day = new Date(job.scheduledAt).toISOString().slice(0, 10);
  const all = assignedList(job).map(normId);
  if (!all.length) return false;
  const clashFor = e => !autoJobStarted(job, e) && (allJobs || []).some(o => o.id !== job.id
    && !o.seriesSkipped
    && String(o.status || "").toLowerCase() !== "cancelled"
    && o.scheduledAt && new Date(o.scheduledAt).toISOString().slice(0, 10) === day
    && assignedList(o).some(a => normId(a) === e)
    // Don't let an auto job be dropped by another job of its OWN auto set.
    && !(isSeries && o.seriesId === job.seriesId)
    && !(isFallback && o.fallback));
  // One engineer's view: their own clash. The whole job: only when EVERYONE on it
  // has other work that day (one person's clash never drops the day for the rest).
  if (onlyEng) return all.includes(onlyEng) ? clashFor(onlyEng) : false;
  return all.every(clashFor);
}
const RELEASE_DONE = new Set(["complete", "closed jobs", "closed", "invoiced", "cancelled"]);
function jobIsFinished(job) { return RELEASE_DONE.has(String(job.status || "").toLowerCase()); }
function sameSchedDay(a, b) {
  if (!a.scheduledAt || !b.scheduledAt) return false;
  return new Date(a.scheduledAt).toISOString().slice(0, 10) === new Date(b.scheduledAt).toISOString().slice(0, 10);
}
// afterPrev: is there an earlier same-day job for any of these engineers still open?
// An earlier job at the SAME SITE never holds this one back (Jamie, 10 Sep 2026):
// when the queue reveals a job and the next one is at the same store, both
// appear together — one visit, several job numbers — and the same-site guard
// lets them run In Progress together.
function hasEarlierOpenJob(job, engineers, allJobs) {
  if (!job.scheduledAt) return false;
  const engSet = new Set(engineers.map(normId));
  const myStart = Date.parse(job.scheduledAt);
  // "Open" is judged for OUR engineer on the earlier job (their own slice), so a
  // co-worker still working an earlier shared job doesn't hold this one back.
  return allJobs.some(o => o.id !== job.id && sameSchedDay(o, job)
    && Date.parse(o.scheduledAt) < myStart
    && !sameSiteJob(o, job)
    && assignedList(o).some(a => engSet.has(normId(a)) && !DONE_STATES.has(String(effStatus(o, normId(a))).toLowerCase())));
}
// Is the job visible to its engineers right now? (allJobs only needed for afterPrev)
export function releaseVisibleNow(job, allJobs) {
  if (job && job.seriesSkipped) return false;   // dropped project day / fallback — never shown
  // A project series day OR a fallback day yields to any other job that day.
  if (job && (job.seriesId || job.fallback) && engineerHasOtherJobThatDay(job, allJobs || [])) return false;
  const r = job && job.release;
  if (!r || !r.mode || r.mode === "now") return true;
  if (r.mode === "at" || r.mode === "dayBefore") { const t = releaseInstant(job); return t == null || t <= Date.now(); }
  if (r.mode === "afterPrev") return !hasEarlierOpenJob(job, assignedList(job), allJobs || []);
  return true;
}
function releaseGatedNow(job) {
  const r = job && job.release;
  if (!r || !r.mode || r.mode === "now") return false;
  return true;   // any explicit non-'now' release is gated until reconcile clears it
}
// ── Per-engineer release override ───────────────────────────────────────────
// job.engRelease = { normId: {mode,at?,hour?} } overrides job.release FOR that
// engineer, so each engineer on a shared job can be shown it at their own time.
// job.releaseNotifiedBy = { normId: true } tracks who's already had the push.
// Every helper falls back to the whole-job release/flag when there's no override,
// so a job with a single (or uniform) release behaves EXACTLY as before.
function releaseForEng(job, eng) {
  const m = job && job.engRelease, nid = normId(eng);
  if (m && (nid in m)) return m[nid];
  return job && job.release;
}
function releaseInstantFor(job, r) {
  if (!r || !r.mode || r.mode === "now") return null;
  if (r.mode === "at") { const t = Date.parse(r.at); return Number.isFinite(t) ? t : null; }
  if (r.mode === "dayBefore") return job.scheduledAt ? londonHourDayBefore(job.scheduledAt, r.hour) : null;
  return null;
}
function releaseVisibleNowFor(job, eng, allJobs) {
  if (job && job.seriesSkipped) return false;
  if (job && (job.seriesId || job.fallback) && engineerHasOtherJobThatDay(job, allJobs || [], normId(eng))) return false;
  const r = releaseForEng(job, eng);
  if (!r || !r.mode || r.mode === "now") return true;
  if (r.mode === "at" || r.mode === "dayBefore") { const t = releaseInstantFor(job, r); return t == null || t <= Date.now(); }
  if (r.mode === "afterPrev") return !hasEarlierOpenJob(job, [eng], allJobs || []);
  return true;
}
function engNotified(job, eng) {
  const nid = normId(eng);
  if (job && job.releaseNotifiedBy) return !!job.releaseNotifiedBy[nid];   // authoritative once present
  return !!(job && job.releaseNotified);                                   // legacy whole-job flag
}
function markEngNotified(job, engs) {
  job.releaseNotifiedBy = job.releaseNotifiedBy || {};
  for (const e of engs) job.releaseNotifiedBy[normId(e)] = true;
  if (assignedList(job).every(e => engNotified(job, e))) job.releaseNotified = true;
}
function releaseGatedForEng(job, eng) {
  const r = releaseForEng(job, eng);
  return !!(r && r.mode && r.mode !== "now");
}
// Keep only overrides for currently-assigned engineers, with a valid mode.
function sanitizeEngRelease(raw, engineers) {
  if (!raw || typeof raw !== "object") return undefined;
  const engSet = new Set((engineers || []).map(normId));
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const nid = normId(k);
    if (engSet.size && !engSet.has(nid)) continue;
    if (!v || !v.mode) continue;
    if (v.mode === "at") { if (!v.at) continue; out[nid] = { mode: "at", at: v.at }; }
    else if (v.mode === "dayBefore") { out[nid] = v.hour != null ? { mode: "dayBefore", hour: Number(v.hour) } : { mode: "dayBefore" }; }
    else if (v.mode === "now" || v.mode === "afterPrev") { out[nid] = { mode: v.mode }; }
  }
  return Object.keys(out).length ? out : undefined;
}
// When a job was announced under the legacy whole-job flag but has no per-engineer
// map yet, freeze the PRIOR engineers as notified — so a newly-added engineer is
// correctly treated as not-yet-notified (and gets their own push at their time).
function carryReleaseNotifiedBy(existing, releaseChanged) {
  if (releaseChanged) return undefined;   // re-arm everyone at the new time
  if (existing && existing.releaseNotifiedBy) return { ...existing.releaseNotifiedBy };
  if (existing && existing.releaseNotified) {
    const m = {}; for (const e of assignedList(existing)) m[normId(e)] = true;
    return Object.keys(m).length ? m : undefined;
  }
  return undefined;
}
function releaseLabel(job) {
  const r = job && job.release; if (!r || !r.mode || r.mode === "now") return "";
  if (r.mode === "afterPrev") return "Shown after the previous job that day is done";
  const t = releaseInstant(job);
  if (t == null) return "Scheduled release";
  const when = new Date(t).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  return (t <= Date.now() ? "Released " : "Hidden until ") + when;
}

// Resolve SLA engineer ids (names / dotted forms) → canonical portal usernames.
async function engUsernameMap(env, tid) {
  const map = {};
  try {
    const { results } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
    for (const u of results || []) {
      map[normId(u.username)] = u.username;
      const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
      if (full) map[normId(full)] = u.username;
    }
  } catch {}
  return map;
}
// A job's internal id is a UUID — never show it in a push. A helpdesk ref is
// only worth showing if it's a real reference, not that UUID.
function isUuidLike(s) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || "")); }
// Push body = the CLEAR job name (site, else the works description), with a real
// reference prefixed only when there is one. Keeps the ugly UUID out.
function jobPushBody(job) {
  const site = job.siteName || job.siteCode || "";
  const desc = (job.description || "").trim();
  const ref = job.helpdeskRef || "";
  let name = site || desc || "";
  // Prefix a real reference only if it's not the UUID and not just the site again.
  const showRef = ref && ref !== job.id && !isUuidLike(ref) && ref !== site;
  if (showRef) name = name ? `${ref} — ${name}` : ref;
  if (!name) name = "New job";
  return `${name}${job.priority ? " · " + job.priority : ""}. Tap to view.`;
}
// Fire the "new job" push to a specific set of engineer ids.
async function pushJobToEngineers(env, tid, job, engineerIds) {
  if (!engineerIds.length) return;
  const map = await engUsernameMap(env, tid);
  const body = jobPushBody(job);
  for (const eng of engineerIds) {
    const username = map[normId(eng)] || eng;
    await sendToUser(env, tid, username, {
      title: "New job assigned to you", body,
      url: "/engineer-jobs.html?job=" + encodeURIComponent(job.id), tag: "sla-job:" + job.id
    });
  }
}
// First-time announcement: if the job is visible + has engineers + hasn't been
// announced, push ALL its engineers and mark it notified (persisting the flag).
// Stop a project drip "series": remove every day that hasn't gone visible to the
// engineer yet (releaseNotified false, not already skipped). Released / past days
// are kept (the engineer already has them). Returns how many were removed.
export async function stopSeries(env, tenantId, seriesId) {
  if (!seriesId) return { removed: 0, total: 0 };
  const db = tenantDB(env, tenantId);
  const jobs = await listJobs(env, tenantId);
  const inSeries = jobs.filter(j => j.seriesId === seriesId);
  const kill = inSeries.filter(j => !j.releaseNotified && !j.seriesSkipped);
  let removed = 0;
  for (const j of kill) {
    try { await db.prepare("DELETE FROM sla_jobs WHERE tenant_id = ? AND id = ?").bind(tenantId, j.id).run(); removed++; } catch {}
  }
  return { removed, total: inSeries.length };
}

// Announce the job to each assigned engineer whose OWN release is visible now and
// who hasn't been pushed yet (per-engineer). This is the single push path — it
// covers both a first announcement and a newly-added engineer, so the handlers no
// longer also call notifyNewlyAssigned. Uniform-release jobs behave as before:
// all engineers are pushed at once the moment the job becomes visible.
export async function reconcileRelease(env, tid, job, allJobs) {
  if (!job) return false;
  const engs = assignedList(job);
  if (!engs.length) return false;
  const all = allJobs || await listJobs(env, tid);
  const toPush = engs.filter(e => !engNotified(job, e) && releaseVisibleNowFor(job, e, all));
  if (!toPush.length) return false;
  await pushJobToEngineers(env, tid, job, toPush);
  markEngNotified(job, toPush);
  await saveJob(env, tid, job);
  return true;
}
// Cron sweep: announce any timed job whose release has now passed (per engineer),
// and re-check afterPrev queues (fallback in case a completion happened offline).
/* One-time (self-completing) backfill: move the base64 RA signatures already in
   the jobs table out to R2. Runs a small batch per 5-min cron tick, then writes a
   done flag so it stops scanning. Gentle on a live system (~40 jobs/tick → the
   whole backlog within the hour).

   RACE-SAFE BY DESIGN — this is the important bit. The jobs that carry an RA
   signature are exactly the ones engineers are actively working, so a naive
   read-modify-write could clobber a concurrent PATCH (a note, a status change).
   Instead this is a COMPARE-AND-SWAP: it reads the raw `data`, offloads the
   signature, then UPDATEs `data` ONLY WHERE `data` still equals what it read. If
   a concurrent write landed in between, the UPDATE matches nothing and we leave
   it — that concurrent write went through saveJob, which offloads the signature
   itself, so the migration still happens, just by the other path. Only the `data`
   column changes (signature→sigKey); the indexed columns are untouched. */
export async function sweepOffloadRaSigs(env, tid = 1) {
  try {
    const db = tenantDB(env, tid);
    const DONE_KEY = "sla:raSigOffloadDone";
    try { const f = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, DONE_KEY).first(); if (f && f.value === "1") return; } catch {}
    const { results } = await db.prepare(
      "SELECT id FROM sla_jobs WHERE tenant_id=? AND substr(COALESCE(json_extract(data,'$.riskAssessment.signature'),''),1,5)='data:' LIMIT 40"
    ).bind(tid).all();
    if (!results || !results.length) {
      try { await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,'1') ON CONFLICT(key) DO UPDATE SET value='1'").bind(tid, DONE_KEY).run(); } catch {}
      return;
    }
    for (const row of results) {
      try {
        const cur = await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, row.id).first();
        if (!cur || !cur.data) continue;
        const j = JSON.parse(cur.data);
        if (!(j.riskAssessment && typeof j.riskAssessment.signature === "string" && j.riskAssessment.signature.startsWith("data:"))) continue;
        await offloadRaSignature(env, j);          // base64 → R2, sets sigKey + deletes signature
        if (j.riskAssessment.signature) continue;  // R2 write failed (kept inline) → retry next tick
        // Compare-and-swap: write only if nothing changed the row since we read it.
        await db.prepare("UPDATE sla_jobs SET data=? WHERE tenant_id=? AND id=? AND data=?")
          .bind(JSON.stringify(j), tid, row.id, cur.data).run();
      } catch {}
    }
  } catch {}
}

export async function sweepJobReleases(env, tid = 1) {
  const jobs = await listJobs(env, tid);
  for (const j of jobs) {
    if (j.seriesSkipped || !assignedList(j).length) continue;
    // Series / fallback safeguard: when a drip/fallback day's release time has
    // arrived but the engineer already has another job that day, permanently DROP
    // it (skip) rather than announcing it — so it never double-books.
    if ((j.seriesId || j.fallback) && engineerHasOtherJobThatDay(j, jobs)) {
      const t = releaseInstant(j);
      if (t == null || t <= Date.now()) {
        j.seriesSkipped = true;
        await saveJob(env, tid, j).catch(() => {});
      }
      continue;
    }
    // Any engineer whose gated (non-'now') release has passed but hasn't been
    // notified yet? Then reconcile pushes just them.
    const pending = assignedList(j).some(e => !engNotified(j, e) && releaseGatedForEng(j, e));
    if (!pending) continue;
    await reconcileRelease(env, tid, j, jobs).catch(() => {});
  }
}

// Re-nudge SLA admins about jobs still On Hold pending approval (blocks the
// engineer, so it's chased often — every ~10 min from the cron). Push-only, so
// the single outstanding bell alert isn't duplicated.
export async function remindPendingHolds(env, tid = 1) {
  try {
    const jobs = await listJobs(env, tid);
    for (const j of jobs) {
      if (j.hold?.approval?.state !== "pending") continue;
      await remindPermission(env, tid, ["FullAccess", "SLAAdmin"], {
        title: "On-hold still waiting",
        body: `${j.hold.approval.requestedBy || "An engineer"} is waiting on ${j.helpdeskRef || j.id} — approve or send it back.`,
        url: "/inbox.html", tag: "hold-approve:" + j.id
      }, j.hold.approval.requestedBy).catch(() => {});
    }
  } catch { /* best-effort */ }
}

// Push every engineer NEWLY added to a job (added since `before`), so editing a
// job for other reasons doesn't re-notify. SLA stores engineer ids as names or
// dotted forms; resolve each to the canonical portal username the push
// subscription is keyed by. Run via ctx.waitUntil (never blocks the save).
export async function notifyNewlyAssigned(env, tid, before, after) {
  if (!after) return;
  const prior = new Set(assignedList(before || {}).map(normId));
  const added = assignedList(after).filter(a => !prior.has(normId(a)));
  if (!added.length) return;
  const map = {};
  try {
    const { results } = await env.DB.prepare("SELECT username, first_name, last_name FROM users WHERE tenant_id=?").bind(tid).all();
    for (const u of results || []) {
      map[normId(u.username)] = u.username;
      const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
      if (full) map[normId(full)] = u.username;
    }
  } catch {}
  const body = jobPushBody(after);
  for (const eng of added) {
    const username = map[normId(eng)] || eng;
    await sendToUser(env, tid, username, {
      title: "New job assigned to you", body,
      url: "/engineer-jobs.html?job=" + encodeURIComponent(after.id), tag: "sla-job:" + after.id
    });
  }
}

/* ================= STORAGE (D1) ================= */

export async function getJob(env, tenantId, id) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id = ? AND id = ?").bind(tenantId, id).first();
  return row ? JSON.parse(row.data) : null;
}
/* Is this job finished (built-in done states or a custom "done" category)? */
export async function jobFinishedFor(env, tenantId) {
  let done = new Set();
  try { done = new Set((await getCategories(env, tenantId)).filter(c => c && c.done).map(c => String(c.name || "").toLowerCase())); } catch {}
  return j => { const st = String((j && j.status) || "").toLowerCase(); return DONE_STATES.has(st) || done.has(st); };
}
/* Machine intake: does this reference belong to an incident we already hold?
   Returns null (brand new), {open} (an OPEN job with the same reference — update
   it), or {prev, kind:"reopened"|"reassigned"} (a FINISHED job with the same
   reference, or a sibling suffix of the same Concerto incident "NNNNNNNN/n" —
   the caller creates a NEW linked visit). Concerto refs are "<incident>/<n>":
   /1 the first assignment, /2 the re-assignment after our quote is ordered. */
/* A Concerto incident written two ways: the portal email intake keeps Concerto's
   own form ("00031474", "00031484/1"); the old Zapier zap stripped the zeros and
   glued the site on ("31474-Wimborne, Wimborne Rd (PFS)", "31516/1-Portsmouth").
   incidentKey reads both → {inc:"31474", suf:"" | "1"} so the two paths recognise
   each other's jobs (no duplicates while both run; a cancellation email finds a
   zap-made job). Store codes (≤4 digits) never parse as an incident. */
export function incidentKey(ref) {
  const m = /^0*(\d{5,12})(?:\/(\d{1,3}))?(?:\s*[-\s].*)?$/s.exec(String(ref || "").trim());
  return m ? { inc: m[1], suf: m[2] || "" } : null;
}
async function jobsForIncidentKey(env, tenantId, inc) {
  const db = tenantDB(env, tenantId);
  let rows = [];
  try { rows = (await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref LIKE ?").bind(tenantId, "%" + inc + "%").all()).results || []; } catch {}
  return rows.map(r => { try { return JSON.parse(r.data); } catch { return null; } })
    .filter(j => j && !j.fallbackTemplate && (incidentKey(j.helpdeskRef) || {}).inc === inc);
}
async function matchSameIncident(env, tenantId, reference) {
  const ref = String(reference || "").trim();
  if (!ref) return null;
  const db = tenantDB(env, tenantId);
  const finished = await jobFinishedFor(env, tenantId);
  const parse = rows => (rows || []).map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(j => j && !j.fallbackTemplate);
  const newest = list => list.slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  let same = [];
  try { same = parse((await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref=?").bind(tenantId, ref).all()).results); } catch {}
  if (!same.length) { try { const j = await getJob(env, tenantId, ref); if (j && !j.fallbackTemplate) same = [j]; } catch {} }
  if (same.length) {
    const open = newest(same.filter(j => !finished(j)));
    if (open) return { open };
    return { prev: newest(same), kind: "reopened" };
  }
  // The same incident written the OTHER way (zap "31474-Site" ↔ email "00031474").
  const key = incidentKey(ref);
  if (key) {
    const all = await jobsForIncidentKey(env, tenantId, key.inc);
    const twin = all.filter(j => (incidentKey(j.helpdeskRef) || {}).suf === key.suf);
    if (twin.length) {
      const open = newest(twin.filter(j => !finished(j)));
      if (open) return { open, otherForm: true };
      return { prev: newest(twin), kind: "reopened" };
    }
    if (key.suf && all.length) return { prev: newest(all), kind: "reassigned" };
  }
  const m = /^(\d{5,12})\/(\d{1,3})$/.exec(ref);
  if (!m) return null;
  let sibs = [];
  try { sibs = parse((await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref LIKE ? AND helpdesk_ref<>?").bind(tenantId, m[1] + "/%", ref).all()).results); } catch {}
  sibs = sibs.filter(j => new RegExp("^" + m[1] + "/\\d{1,3}$").test(String(j.helpdeskRef || "")));
  if (!sibs.length) return null;
  return { prev: newest(sibs), kind: "reassigned" };
}

/* Attach client photos that arrived on an inbound email (e.g. Concerto zips a
   store's RAM-RAID photos into "Verwood.zip" on the job alert / a "G01 add a
   photo" email) to the matching job's photo grid — the SAME R2 layout the office
   upload uses (jobs/<id>/photos/), so they show on the job exactly like a hand
   upload. Resolves the job by exact id/reference, else the OPEN job of the
   incident; does nothing if none is found. Deduped by a content hash of each
   image, so the same photo arriving on two emails (the alert AND the note) —
   or a re-delivered email — lands once. Called from the email intake. */
export async function attachInboundPhotos(env, tenantId, ref, images, opts = {}) {
  if (!env || !env.JOB_FILES || !Array.isArray(images) || !images.length) return { attached: 0, jobId: null };
  let job = null;
  try { job = await getJob(env, tenantId, ref); } catch {}
  if (!job || job.fallbackTemplate) {
    try { const m = await matchSameIncident(env, tenantId, ref); if (m && m.open) job = m.open; } catch {}
  }
  if (!job || !job.id) return { attached: 0, jobId: null };
  let n = 0;
  const seen = new Set();
  for (const img of images) {
    if (!img || !img.bytes || !img.bytes.length) continue;
    let h = "";
    try {
      const d = await crypto.subtle.digest("SHA-256", img.bytes);
      h = [...new Uint8Array(d)].slice(0, 6).map(x => x.toString(16).padStart(2, "0")).join("");
    } catch { h = "x" + img.bytes.length; }
    if (seen.has(h)) continue;
    seen.add(h);
    const base = String(img.name || "photo.jpg").split(/[\\/]/).pop().replace(/[^a-zA-Z0-9._-]/g, "_").replace(/_+/g, "_").slice(-50) || "photo.jpg";
    const key = `jobs/${job.id}/photos/${h}-${base}`;
    try { if (await env.JOB_FILES.head(key)) continue; } catch {}   // already there → idempotent, no dup
    try {
      await env.JOB_FILES.put(key, img.bytes, { httpMetadata: { contentType: img.type || "image/jpeg" }, customMetadata: { source: "email" } });
      n++;
    } catch {}
  }
  if (n) {
    try {
      job.events = Array.isArray(job.events) ? job.events : [];
      job.events.push({ type: "note", at: new Date().toISOString(), by: opts.by || "Client email", text: `📷 ${n} photo${n > 1 ? "s" : ""} added from the client’s email` });
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
    } catch {}
  }
  return { attached: n, jobId: job.id, reference: job.helpdeskRef || ref };
}
/* Stamp the root's visitGroupId + every member's visitCount for a re-visit chain
   (the board/scheduler ×N badge). Best-effort. */
async function stampVisitGroup(env, tenantId, groupId) {
  if (!groupId) return;
  try { const root = await getJob(env, tenantId, groupId); if (root && !root.visitGroupId) { root.visitGroupId = groupId; root.updatedAt = new Date().toISOString(); await saveJob(env, tenantId, root); } } catch {}
  const all = await listJobs(env, tenantId, { includeDormant: true });
  const members = all.filter(j => j && ((j.visitGroupId || j.id) === groupId || j.revisitOf === groupId));
  const cnt = members.length;
  for (const m of members) { if (m.visitCount !== cnt) { m.visitCount = cnt; m.updatedAt = new Date().toISOString(); await saveJob(env, tenantId, m); } }
}
/* Clone `src` into a NEW linked visit (the office 🔁 Re-visit and "make the job
   for this order" both use this): fresh id, same site/requirements/job type, the
   original's FILES copied + re-pathed (photos, signature, audit/remedial photos)
   and its evidence FIELDS carried (notes/events, RA, signature, photo tags,
   audit items, remedials), linked by revisitOf/visitGroupId and the ×N count
   re-stamped across the chain. `opts`: description, scheduledAt, durationMinutes,
   assignedEngineers, changedBy, copyFiles (default true), extra (payload fields
   merged last — e.g. reference/priority/orderNumber for an order). */
export async function cloneJobAsVisit(env, tenantId, src, opts = {}) {
  const groupId = src.visitGroupId || src.id;   // the whole chain shares the root's id
  const engineers = Array.isArray(opts.assignedEngineers) ? opts.assignedEngineers.filter(Boolean)
    : (Array.isArray(src.assignedEngineers) ? src.assignedEngineers.slice() : []);
  const payload = {
    id: crypto.randomUUID(),
    reference: src.helpdeskRef || src.siteName || src.siteCode,
    description: opts.description !== undefined ? opts.description : String(src.description || "").trim(),
    siteCode: src.siteCode, siteName: src.siteName,
    address: src.address, postcode: src.postcode, telephone: src.telephone,
    storeType: src.storeType, client: src.client, lat: src.lat, lon: src.lon,
    priority: src.priority || "",
    requiresRA: src.requiresRA, requiresSignature: src.requiresSignature,
    requiresPhoto: src.requiresPhoto, requiresNote: src.requiresNote,
    firestopping: src.firestopping, emTest: src.emTest, emKind: src.emKind, pat: src.pat, elecTest: src.elecTest,
    pumpMaintenance: src.pumpMaintenance, pumpStore: src.pumpStore,
    workArea: src.workArea || undefined, projectId: src.projectId || undefined,
    assignedEngineers: engineers,
    scheduledAt: opts.scheduledAt, durationMinutes: opts.durationMinutes !== undefined ? opts.durationMinutes : (src.durationMinutes || undefined),
    revisitOf: src.id, visitGroupId: groupId,
    changedBy: opts.changedBy || "system",
    ...(opts.extra || {}),
  };
  const job = await createOrUpdateJobFromPayload(env, tenantId, payload);
  const repath = k => (typeof k === "string" ? k.replace(`jobs/${src.id}/`, `jobs/${job.id}/`) : k);
  if (opts.copyFiles !== false && env.JOB_FILES) {
    try {
      let cursor;
      do {
        const listed = await env.JOB_FILES.list({ prefix: `jobs/${src.id}/`, cursor });
        for (const o of (listed.objects || [])) {
          try { const obj = await env.JOB_FILES.get(o.key); if (obj) await env.JOB_FILES.put(repath(o.key), obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata }); } catch {}
        }
        cursor = listed.truncated ? listed.cursor : null;
      } while (cursor);
    } catch {}
  }
  try {
    const nj = await getJob(env, tenantId, job.id);
    if (nj) {
      if (Array.isArray(src.events)) nj.events = JSON.parse(JSON.stringify(src.events));
      if (src.riskAssessment) nj.riskAssessment = JSON.parse(JSON.stringify(src.riskAssessment));
      if (src.photoStages) nj.photoStages = { ...src.photoStages };
      if (src.signature && src.signature.fileKey && src.signature.fileKey !== "local") {
        nj.signature = { signedBy: src.signature.signedBy, signedAt: src.signature.signedAt, fileKey: repath(src.signature.fileKey) };
      }
      if (Array.isArray(src.auditItems)) nj.auditItems = src.auditItems.map(it => ({ ...it,
        refPhotos: (it.refPhotos || []).map(repath), donePhoto: it.donePhoto ? repath(it.donePhoto) : it.donePhoto, extraPhotos: (it.extraPhotos || []).map(repath) }));
      if (Array.isArray(src.remedials)) nj.remedials = src.remedials.map(r => ({ ...r, photos: (r.photos || []).map(repath) }));
      nj.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, nj);
    }
  } catch {}
  if (!src.visitGroupId) { try { src.visitGroupId = groupId; src.updatedAt = new Date().toISOString(); await saveJob(env, tenantId, src); } catch {} }
  try { await stampVisitGroup(env, tenantId, groupId); } catch {}
  return (await getJob(env, tenantId, job.id)) || job;
}
/* ── Client orders ↔ jobs (Sep 2026) ──
   A Concerto order ("Order number 00028541/2", £439) is for an incident we
   usually already attended ("00028541/1"). Three ways it meets a job:
   1. the order arrives and a job with EXACTLY that reference already exists (the
      "New Job Alert: …/2" came first) → the value is stamped on it;
   2. a job with that reference is created LATER (/sla/inbound) → stamped then;
   3. neither — the office presses "Make the job" on the orders board →
      raiseJobForOrder clones the incident's newest job as a linked visit
      (notes + photos carried) with the order's text, reference and value.
   `stampOrderOnJob` is the one writer of the job-side fields. */
const orderRefIncident = ref => (/^(\d{5,12})\/\d{1,3}$/.exec(String(ref || "").trim()) || [])[1] || "";
/* Money never reaches an engineer-visible field (Jamie's rule). Concerto order
   text ends with a price breakdown — "Labour - 150.00", "Materials: £622.50",
   "Materials / Specialist Equipment – £143.00", "Total: 2 fittings - £100", and
   per-fitting "Fitting 16 - Light replacement - £50" — so before an order's text
   becomes a job description every priced line is dropped, a trailing " - £50" is
   cut off, and any stray £ amount is removed. The value itself lives ONLY on
   `job.orderValue`, which stripMoney hides from the field. */
export function stripPricing(text) {
  const labelled = /^\s*(?:labou?r|materials?(?:\s*\/\s*specialist equipment)?|specialist equipment|plant|equipment|parts|sub-?total|total|vat|price|cost|net|gross)\b/i;
  const money = /(?:£\s?[\d,]+(?:\.\d{1,2})?|\b\d[\d,]*\.\d{2}\b)/;   // "1151.00" (no thousands comma) counts too
  const out = [];
  for (let l of String(text || "").split(/\r?\n/)) {
    if (labelled.test(l) && money.test(l)) continue;
    l = l.replace(/\s*[-–—:]\s*£\s?[\d,]+(?:\.\d{1,2})?\s*$/, "");
    l = l.replace(/£\s?[\d,]+(?:\.\d{1,2})?/g, "").replace(/\(\s*\)/g, "").replace(/[ \t]{2,}/g, " ").replace(/\s+$/, "");
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function orderText(o) {
  const d = String(o.description || o.detail || "").trim();
  return stripPricing(d || String(o.title || "").trim());
}
async function stampOrderOnJob(env, tenantId, job, o) {
  if (!job || !o) return job;
  const changed = job.orderNumber !== (o.orderNumber || null) || job.orderValue !== (o.orderValue ?? null) || job.clientOrderId !== (o.id || null);
  if (!changed) return job;
  job.orderNumber = o.orderNumber || null;
  job.orderValue = (o.orderValue != null && Number.isFinite(Number(o.orderValue))) ? Number(o.orderValue) : null;
  job.clientOrderId = o.id || null;
  // No £ in the note — the timeline is engineer-visible; the value sits on orderValue.
  (job.events ||= []).push({ at: new Date().toISOString(), by: "system", type: "note", note: "Client order " + (o.orderNumber || "") + " linked to this job" });
  job.updatedAt = new Date().toISOString();
  await saveJob(env, tenantId, job);
  return job;
}
async function markOrderLinked(env, tenantId, orderId, jobId, kind) {
  const k = kind === "em" || kind === "elec" ? kind : "job";
  try { await env.DB.prepare("UPDATE client_orders SET matched_kind=?, matched_job_id=?, status=CASE WHEN status IN ('dismissed','actioned') THEN status ELSE 'linked' END, updated_at=? WHERE tenant_id=? AND id=?").bind(k, jobId, new Date().toISOString(), tenantId, orderId).run(); } catch {}
}
const shapeOrderRow = r => r ? ({ id: r.id, orderNumber: r.order_number || "", orderValue: r.order_value, client: r.client || "", priority: r.priority, title: r.title || "", detail: r.detail || "", description: r.description || "", storeCode: r.store_code || "", siteName: r.site_name || "", srRef: r.sr_ref || "", status: r.status || "new", unlinkedJobId: r.unlinked_job_id || "" }) : null;
/* The office pressed Unlink on an order: the job forgets the order (number, value,
   link — an event notes who did it), and the order goes back to "new" with the
   job remembered as `unlinked_job_id` so no automatic path re-attaches the pair
   (a re-sent email, the job arriving again, Make the job). */
export async function unlinkOrderFromJob(env, tenantId, o, by) {
  if (!o || !o.id) return null;
  const jobId = String(o.matchedJobId || "").trim();
  let job = null;
  if (jobId) {
    job = await getJob(env, tenantId, jobId);
    if (job && (job.clientOrderId === o.id || (o.orderNumber && job.orderNumber === o.orderNumber))) {
      delete job.orderNumber; delete job.orderValue; delete job.clientOrderId;
      (job.events ||= []).push({ at: new Date().toISOString(), by: by || "office", type: "note", note: "Client order " + (o.orderNumber || "") + " unlinked from this job" + (by ? " by " + by : "") });
      job.updatedAt = new Date().toISOString();
      await saveJob(env, tenantId, job);
    }
  }
  try {
    await env.DB.prepare("UPDATE client_orders SET matched_job_id=NULL, matched_kind=NULL, matched_cert_id=NULL, match_note=NULL, unlinked_job_id=?, status='new', actioned_at=NULL, actioned_by=NULL, updated_at=? WHERE tenant_id=? AND id=?")
      .bind(jobId || null, new Date().toISOString(), tenantId, o.id).run();
  } catch {}
  return job;
}
/* A job was created/updated with reference X — is there an unlinked client order
   for X? Stamp it on. Best-effort (the orders table may not exist yet). */
export async function applyOrderToJob(env, tenantId, job) {
  const ref = String((job && job.helpdeskRef) || "").trim();
  if (!ref || !job) return null;
  let row = null;
  try { row = await env.DB.prepare("SELECT * FROM client_orders WHERE tenant_id=? AND order_number=? AND status<>'dismissed' ORDER BY created_at DESC LIMIT 1").bind(tenantId, ref).first(); } catch { return null; }
  if (!row) return null;
  const o = shapeOrderRow(row);
  if (o.unlinkedJobId && o.unlinkedJobId === job.id) return null;
  await stampOrderOnJob(env, tenantId, job, o);
  await markOrderLinked(env, tenantId, o.id, job.id);
  return o;
}
/* An order arrived — is a job with exactly its reference already on the board?
   Returns the job it linked to, else null. */
export async function linkOrderToExistingJob(env, tenantId, o) {
  const ref = String((o && o.orderNumber) || "").trim();
  if (!ref) return null;
  const skip = String((o && o.unlinkedJobId) || "");
  let jobs = (await findIncidentJobs(env, tenantId, { reference: ref })).filter(j => String(j.helpdeskRef || "") === ref || j.id === ref);
  if (!jobs.length) jobs = await jobsWithRefContaining(env, tenantId, ref);
  jobs = jobs.filter(j => j.id !== skip);
  if (!jobs.length) return null;
  const finished = await jobFinishedFor(env, tenantId);
  const open = jobs.filter(j => !finished(j));
  const pick = (open.length ? open : jobs).slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  await stampOrderOnJob(env, tenantId, pick, o);
  await markOrderLinked(env, tenantId, o.id, pick.id);
  return pick;
}
/* Jobs whose reference CONTAINS the order number as a whole token — the office
   often types it into a hand-made job's reference ("R29051- EM remedial — 0622").
   Word-bounded so R2905 never claims R29051. Open jobs first, newest first. */
async function jobsWithRefContaining(env, tenantId, ref) {
  const db = tenantDB(env, tenantId);
  let rows = [];
  try { rows = (await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref LIKE ? LIMIT 50").bind(tenantId, "%" + ref + "%").all()).results || []; } catch { return []; }
  const re = new RegExp("(^|[^A-Za-z0-9])" + ref.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&") + "([^A-Za-z0-9]|$)");
  return rows.map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(j => j && !j.fallbackTemplate && re.test(String(j.helpdeskRef || "")));
}
/* Office hand-link (or a certificate match): order → a specific job id.
   opts.kind keeps "em"/"elec" on the order so the remedials tracker still knows
   which certificate it belongs to; default "job". */
export async function linkOrderToJobById(env, tenantId, o, jobId, by, opts = {}) {
  const job = await getJob(env, tenantId, jobId);
  if (!job) return null;
  await stampOrderOnJob(env, tenantId, job, o);
  if (by) { try { const j2 = await getJob(env, tenantId, jobId); if (j2) { (j2.events ||= []).push({ at: new Date().toISOString(), by, type: "note", note: "Order linked by " + by }); await saveJob(env, tenantId, j2); } } catch {} }
  await markOrderLinked(env, tenantId, o.id, jobId, opts.kind);
  return job;
}
/* The office pressed "Make the job" on an order. Returns {job, how, from}:
   how = "linked" (a job with that reference already existed), "cloned" (a new
   visit cloned from the incident's newest job — notes + photos carried) or
   "created" (no earlier job: a fresh job at the order's store). */
export async function raiseJobForOrder(env, tenantId, o, opts = {}) {
  const ref = String((o && o.orderNumber) || "").trim();
  const by = opts.changedBy || "office";
  const pr = Number(o.priority) >= 1 && Number(o.priority) <= 4 ? "Priority " + Number(o.priority) : undefined;
  const linked = await linkOrderToExistingJob(env, tenantId, o);
  if (linked) return { job: linked, how: "linked" };
  const inc = orderRefIncident(ref);
  const sibs = inc ? await findIncidentJobs(env, tenantId, { incident: inc }) : [];
  const text = orderText(o);   // priced lines already stripped; the value never goes in the description
  // If the incident already has an OPEN visit (e.g. the client sent the bare
  // re-dispatch seconds before this /N order — both are the SAME ordered works),
  // attach the order to THAT visit instead of cloning a second one. Only when
  // every earlier visit is finished do we clone the ordered-works visit.
  if (sibs.length) {
    const finished = await jobFinishedFor(env, tenantId);
    const skip = String((o && o.unlinkedJobId) || "");
    const open = sibs.filter(j => !finished(j) && j.id !== skip)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    if (open.length) {
      const pick = open[0];
      await stampOrderOnJob(env, tenantId, pick, o);
      await markOrderLinked(env, tenantId, o.id, pick.id);
      return { job: pick, how: "linked", from: { id: pick.id, ref: pick.helpdeskRef || pick.id, status: pick.status || "" } };
    }
  }
  if (sibs.length) {
    const src = sibs.slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    const oldDesc = String(src.description || "").trim();
    const description = ["🧾 Client order " + ref + (text ? " — " + text : ""),
      "↩ Ordered works following our visit " + (src.helpdeskRef || src.id) + " (" + (src.status || "") + ") — that visit's notes and photos are carried onto this job.",
      oldDesc ? "— Original job —\n" + oldDesc : ""].filter(Boolean).join("\n\n");
    const job = await cloneJobAsVisit(env, tenantId, src, {
      description, scheduledAt: opts.scheduledAt, durationMinutes: opts.durationMinutes, assignedEngineers: Array.isArray(opts.assignedEngineers) ? opts.assignedEngineers : [],
      changedBy: by, extra: { reference: ref || undefined, priority: pr || src.priority || "", status: "Pending", orderNumber: ref || null, orderValue: o.orderValue ?? null, clientOrderId: o.id || null, originator: "client-order" } });
    await markOrderLinked(env, tenantId, o.id, job.id);
    return { job, how: "cloned", from: { id: src.id, ref: src.helpdeskRef || src.id, status: src.status || "" } };
  }
  // No earlier job for this incident — a fresh job at the order's store.
  let siteName = o.siteName || "", postcode = "", address = "";
  const code = String(o.storeCode || "").trim();
  if (code) {
    try {
      const row = await env.DB.prepare("SELECT site_name, postcode, data FROM sites WHERE tenant_id=? AND (site_number=? OR (site_number GLOB '[0-9]*' AND CAST(site_number AS INTEGER)=CAST(? AS INTEGER))) ORDER BY LENGTH(site_number) LIMIT 1").bind(tenantId, code, code).first();
      if (row) { siteName = row.site_name || siteName; postcode = row.postcode || ""; try { address = (JSON.parse(row.data || "{}") || {}).address || ""; } catch {} }
    } catch {}
  }
  const payload = { id: crypto.randomUUID(), reference: ref || undefined, description: ("🧾 Client order " + ref + (text ? " — " + text : "")).trim(),
    priority: pr, siteCode: code || undefined, siteName: siteName || undefined, postcode: postcode || undefined, address: address || undefined,
    assignedEngineers: Array.isArray(opts.assignedEngineers) ? opts.assignedEngineers : [], scheduledAt: opts.scheduledAt, durationMinutes: opts.durationMinutes,
    orderNumber: ref || null, orderValue: o.orderValue ?? null, clientOrderId: o.id || null, originator: "client-order", changedBy: by };
  const job = await d1Retry(() => createOrUpdateJobFromPayload(env, tenantId, payload));
  await markOrderLinked(env, tenantId, o.id, job.id);
  return { job, how: "created" };
}
/* Every live job belonging to a Concerto incident: by exact reference ("NNNNNNNN/1"),
   by the incident number's suffixes ("NNNNNNNN/%"), or by id. Dormant fallback
   templates are never matched. */
async function findIncidentJobs(env, tenantId, { reference, incident }) {
  const db = tenantDB(env, tenantId);
  const ref = String(reference || "").trim();
  const inc = String(incident || "").trim() || ((/^(\d{5,12})\/\d{1,3}$/.exec(ref) || [])[1] || "");
  const parse = rows => (rows || []).map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(j => j && !j.fallbackTemplate);
  const seen = new Map();
  const add = list => { for (const j of list) if (j && !seen.has(j.id)) seen.set(j.id, j); };
  if (ref) {
    try { add(parse((await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref=?").bind(tenantId, ref).all()).results)); } catch {}
    try { const j = await getJob(env, tenantId, ref); if (j && !j.fallbackTemplate) add([j]); } catch {}
  }
  if (inc) {
    let sibs = [];
    try { sibs = parse((await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND helpdesk_ref LIKE ?").bind(tenantId, inc + "/%").all()).results); } catch {}
    add(sibs.filter(j => new RegExp("^" + inc + "/\\d{1,3}$").test(String(j.helpdeskRef || ""))));
    try { const j = await getJob(env, tenantId, inc); if (j && !j.fallbackTemplate) add([j]); } catch {}
  }
  // …and the old zap's form of the same incident ("31516/1-Portsmouth").
  const key = incidentKey(inc) || incidentKey(ref);
  if (key) add(await jobsForIncidentKey(env, tenantId, key.inc));
  return [...seen.values()];
}
/* A store added a note / photo / document to an existing incident (Concerto
   "G01. Add a note…" / "Additional information has been added"). `b` =
   {reference?, incident?, text, noteAction?, by?, at?}. Appends it to the job's
   card (events timeline the office reads). Prefers an OPEN job; falls back to the
   newest job for the incident so a note on a finished job still lands on its
   card. Never creates or re-opens a job; no job for the incident → notFound. */
async function appendIncidentNote(env, tenantId, b) {
  let jobs = (b.reference || b.incident) ? await findIncidentJobs(env, tenantId, { reference: b.reference, incident: b.incident }) : [];
  // No job number (a Chapplins chase: "32c Archers Road - Southampton") → match the
  // PROPERTY against that client's jobs: the first three words of the address
  // ("32c archers road") must lead the job's site name/address, so 32A ≠ 32C.
  if (!jobs.length && b.property && String(b.client || "") === "chapplins") jobs = await jobsByProperty(env, tenantId, b.property);
  if (!jobs.length) return { ok: false, notFound: true, error: "No job on the board for " + (String(b.reference || b.incident || "").trim() || "that incident") };
  const finished = await jobFinishedFor(env, tenantId);
  const open = jobs.filter(j => !finished(j));
  const newest = list => list.slice().sort((a, c) => String(c.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  const j = (open.length ? newest(open) : newest(jobs));
  const at = b.at && Number.isFinite(Date.parse(b.at)) ? new Date(b.at).toISOString() : new Date().toISOString();
  const by = String(b.by || "Southern Co-op (Concerto)").slice(0, 80);
  const label = String(b.client || "") === "chapplins" ? "" : String(b.noteAction || "").replace(/\s+/g, " ").trim();
  const text = String(b.text || "").replace(/\s+/g, " ").trim().slice(0, 1000);
  const note = (label ? label + ": " : "") + (text || "(note added — no text)");
  (j.events ||= []).push({ at, by, type: "note", note });
  j.updatedAt = new Date().toISOString();
  await saveJob(env, tenantId, j);
  return { ok: true, noted: true, id: j.id, reference: j.helpdeskRef || j.id, status: j.status };
}
async function jobsByProperty(env, tenantId, property) {
  const norm = x => String(x || "").toLowerCase().replace(/\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/g, " ").replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const head = norm(property).split(" ").slice(0, 3).join(" ");
  if (head.split(" ").length < 2) return [];
  let rows = [];
  try { rows = ((await tenantDB(env, tenantId).prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND (id LIKE 'CHAP-%' OR helpdesk_ref LIKE 'CHAP-%' OR json_extract(data,'$.storeType')='chapplins')").bind(tenantId).all()).results) || []; } catch { return []; }
  return rows.map(r => { try { return JSON.parse(r.data); } catch { return null; } })
    .filter(j => j && !j.fallbackTemplate && [j.siteName, j.address].some(v => { const n = norm(v); return n === head || n.startsWith(head + " "); }));
}
/* The client cancelled an incident. `b` = {reference?, incident?, reason?, by?,
   kind:"job"|"quote", at?}. Rules:
   - an OPEN job for the incident → status Cancelled + stamps (cancelledAt = the
     email's time, cancelledBy = the client, cancelReason = their comment); its
     engineers + the SLA admins are pushed so nobody drives to a cancelled job;
   - kind "quote" (the client withdrew a QUOTE REQUEST) only cancels a job that is
     still WAITING (Pending / Quote / On Hold / Order) — a job already Scheduled
     or being worked is returned as `held` for the office to decide, because a
     withdrawn quote doesn't always mean "don't attend";
   - every job for the incident already FINISHED → nothing is un-completed: the
     newest one gets `clientCancelled` noted (shown on the card) and `noted:true`;
   - no job at all → {ok:false, notFound:true}. */
async function cancelIncidentJobs(env, tenantId, ctx, b) {
  const kind = String(b.kind || "job").toLowerCase() === "quote" ? "quote" : "job";
  const jobs = await findIncidentJobs(env, tenantId, { reference: b.reference, incident: b.incident });
  if (!jobs.length) return { ok: false, notFound: true, error: "No job on the board for " + (String(b.reference || b.incident || "").trim() || "that incident") };
  const finished = await jobFinishedFor(env, tenantId);
  const reason = String(b.reason || "").trim().slice(0, 500);
  const by = String(b.by || "client").trim().slice(0, 80);
  const at = b.at && Number.isFinite(Date.parse(b.at)) ? new Date(b.at).toISOString() : new Date().toISOString();
  const open = jobs.filter(j => !finished(j));
  const newest = list => list.slice().sort((a, b2) => String(b2.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  if (!open.length) {
    const j = newest(jobs);
    j.clientCancelled = { at, by, reason, reference: String(b.reference || b.incident || ""), kind };
    (j.events ||= []).push({ at, by, type: "note", note: "Client cancelled " + (kind === "quote" ? "the quote request" : "this job") + " after it was " + j.status + (reason ? " — " + reason : "") });
    j.updatedAt = new Date().toISOString();
    await saveJob(env, tenantId, j);
    return { ok: true, noted: true, id: j.id, reference: j.helpdeskRef || j.id, status: j.status, kind };
  }
  const WAITING = new Set(["pending", "quote", "on hold", "order"]);
  const held = kind === "quote" ? open.filter(j => !WAITING.has(String(j.status || "").toLowerCase())) : [];
  const targets = open.filter(j => !held.includes(j));
  const cancelled = [];
  const now = new Date().toISOString();
  for (const j of targets) {
    const prevStatus = j.status;
    j.status = "Cancelled";
    (j.statusHistory ||= []).push({ status: "Cancelled", at: now, by, note: reason || undefined });
    stampCancelled(j, { by, reason, source: "client", at });
    if (j.engStatus) for (const e of Object.keys(j.engStatus)) j.engStatus[e] = { status: "Cancelled", at: now, by };
    (j.events ||= []).push({ at: now, by, type: "note", note: (kind === "quote" ? "Quote request cancelled by the client" : "Job cancelled by the client") + (reason ? " — " + reason : "") });
    j.updatedAt = now;
    await saveJob(env, tenantId, j);
    const engs = assignedList(j);
    cancelled.push({ id: j.id, reference: j.helpdeskRef || j.id, previousStatus: prevStatus, engineers: engs, scheduledAt: j.scheduledAt || null });
    // Tell the engineer(s) on it + the office. Not actionable: nothing to do but not go.
    const title = "❌ Job cancelled — " + (j.helpdeskRef || j.id);
    const body = (j.siteName || j.siteCode || "") + (reason ? " · " + reason : "") + (prevStatus ? " · was " + prevStatus : "");
    for (const e of engs) ctx?.waitUntil?.(sendToUser(env, tenantId, e, { title, body: body.slice(0, 180), url: "/engineer-job.html?jobId=" + encodeURIComponent(j.id), tag: "job-cancelled:" + j.id }).catch(() => {}));
    ctx?.waitUntil?.(sendToPermission(env, tenantId, ["FullAccess", "SLAAdmin"], { title, body: (body + (engs.length ? " · " + engs.join(", ") : " · unassigned")).slice(0, 180), url: "/job-view.html?jobId=" + encodeURIComponent(j.id), tag: "job-cancelled:" + j.id }).catch(() => {}));
    try { await resolveNotificationsByTag(env, tenantId, "hold-approve:" + j.id, { title: "Job cancelled", body: (j.helpdeskRef || j.id) + " — cancelled by the client" }); } catch {}
  }
  return { ok: true, kind, cancelled, ...(held.length ? { held: held.map(j => ({ id: j.id, reference: j.helpdeskRef || j.id, status: j.status, engineers: assignedList(j) })) } : {}) };
}
// Deleting a job removes the DRAFT / submitted (unverified) certificates it made,
// but NEVER one the office has finalised (status='final') — those are filed on the
// compliance chart and their PDF must survive. Draft/review certs hold no separate
// R2 files (the signature is inline, the PDF is generated on demand), so removing
// the DB rows is a complete clean-up.
async function purgeUnverifiedCertsForJob(env, tenantId, jobId) {
  if (!jobId) return;
  try { await env.DB.prepare("DELETE FROM certificates WHERE tenant_id=? AND job_id=? AND status <> 'final'").bind(tenantId, String(jobId)).run(); } catch {}
}

function todayStr() { return new Date().toISOString().slice(0, 10); }
// London calendar day (YYYY-MM-DD) of an ISO instant.
function londonDateOfIso(iso) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)); } catch { return ""; }
}
// The London day this engineer's CURRENT status was set: their per-engineer slice
// on a shared job, else the newest matching statusHistory entry. When it can't be
// traced it counts as today, so an untraceable active job still blocks (cautious).
// Who set this engineer's current status, and when ({by, at}; blanks if unknown).
function activeSetBy(job, engNorm, status) {
  const want = String(status || "").toLowerCase();
  const slice = job && job.engStatus && job.engStatus[engNorm];
  if (slice && String(slice.status || "").toLowerCase() === want) return { by: slice.by || "", at: slice.at || "" };
  const hist = Array.isArray(job && job.statusHistory) ? job.statusHistory : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i] || {};
    if (h.eng && h.eng !== engNorm) continue;
    if (String(h.status || "").toLowerCase() === want) return { by: h.by || "", at: h.at || "" };
  }
  return { by: "", at: "" };
}
/* ── Status nudges (21 Oct 2026) ─────────────────────────────────────────────
   A web app can't see an engineer arrive, so the portal nudges on TIME instead:
   • still Travelling after the estimated drive (+10 min) → "Arrived? Start the
     job" (once more 30 min later);
   • still In Progress past the job's expected duration → "Finishing up? Complete
     it BEFORE you leave — you'll need the customer's signature" (every 45 min,
     3 at most). That second one is what saves the office from chasing paperwork.
   Runs off the 5-min cron, 06:00–21:00 London; only statuses set TODAY; cert /
   project jobs skip the finish nudge (they complete through their forms or run
   all day). Dedupe in app_config `sla:nudges:<tid>` ({"<jobId>|<normId>": {key,n,last}},
   keyed to the status + when set) — never written onto the job, so the cron can't
   overwrite a status change the engineer makes at the same moment. */
export async function sweepStatusNudges(env, tenantId = 1) {
  const now = new Date();
  const hr = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).format(now)) % 24;
  if (hr < 6 || hr >= 21) return { skipped: "outside hours" };
  const today = londonDateOfIso(now.toISOString());
  const all = await listJobs(env, tenantId);
  const NK = "sla:nudges:" + tenantId;
  let state = {};
  try { const r = await env.DB.prepare("SELECT value FROM app_config WHERE key=?").bind(NK).first(); if (r) state = JSON.parse(r.value) || {}; } catch {}
  let users = null, miles = null, sent = 0, dirty = false;
  const userFor = async eng => {
    if (!users) {
      users = {};
      try {
        const { results } = await env.DB.prepare("SELECT username, first_name, last_name FROM users").all();
        for (const u of results || []) { users[normId(u.username)] = u.username; const full = [u.first_name, u.last_name].filter(Boolean).join(" "); if (full) users[normId(full)] = u.username; }
      } catch {}
    }
    return users[normId(eng)] || eng;
  };
  const oneWayMiles = async site => {
    if (!miles) { miles = {}; try { const { results } = await env.DB.prepare("SELECT key, miles FROM site_miles").all(); for (const r of results || []) miles[r.key] = Number(r.miles) || 0; } catch {} }
    const m = miles[String(site || "").toLowerCase().replace(/\s+/g, " ").trim()];
    return m > 0 ? m / 2 : null;
  };
  const certJob = j => !!(j.emTest || j.pat || j.pumpMaintenance || j.elecTest || j.firestopping);
  let estCache = null;
  for (const j of all) {
    const engs = assignedList(j);
    if (!engs.length) continue;
    for (const eng of engs) {
      const n = normId(eng);
      const st = String(effStatus(j, n) || "");
      const travelling = /^travelling$/i.test(st), working = /^in progress$/i.test(st);
      if (!travelling && !working) continue;
      const set = activeSetBy(j, n, st);
      if (!set.at || londonDateOfIso(set.at) !== today) continue;
      if (j.dayEndedOpen && j.dayEndedOpen.at && londonDateOfIso(j.dayEndedOpen.at) === today) continue;
      if (working && (certJob(j) || jobIsProject(j))) continue;
      const key = st + "@" + set.at;
      const sk = j.id + "|" + n;
      const rec = state[sk] && state[sk].key === key ? state[sk] : { key, n: 0, last: null };
      const since = (now - new Date(set.at)) / 60000;
      let due;
      if (travelling) {
        const m = await oneWayMiles(j.siteName);
        const first = m ? Math.min(100, Math.max(25, m * 1.6 + 10)) : 40;
        due = rec.n === 0 ? since >= first : (rec.n < 2 && (now - new Date(rec.last)) / 60000 >= 30);
      } else {
        // Typed length → the AI estimate (made when the job arrived) → 60 min.
        let len = Number(j.durationMinutes) > 0 ? Number(j.durationMinutes) : 0;
        if (!len) { if (!estCache) estCache = await loadAiDurCache(env, tenantId); len = Number(estCache[j.id]) || 60; }
        const first = Math.max(30, len) + 10;
        due = rec.n === 0 ? since >= first : (rec.n < 3 && (now - new Date(rec.last)) / 60000 >= 45);
      }
      if (!due) continue;
      const site = j.siteName || j.helpdeskRef || j.id;
      const url = "/engineer-job.html?jobId=" + encodeURIComponent(j.id) + "&back=engineer-jobs.html";
      try {
        await sendToUser(env, tenantId, await userFor(eng), travelling
          ? { title: "📍 Arrived at " + site + "?", body: "Tap to start the job (risk assessment first) so your time on site is recorded.", url, tag: "nudge:" + j.id }
          : { title: "✅ Finishing up at " + site + "?", body: "Complete it BEFORE you leave — you'll need the customer's signature and your After photos.", url, tag: "nudge:" + j.id });
        sent++;
      } catch {}
      state[sk] = { key, n: rec.n + 1, last: now.toISOString() };
      dirty = true;
    }
  }
  if (dirty) {
    const cutoff = Date.now() - 2 * 864e5;
    for (const k of Object.keys(state)) if (!state[k].last || new Date(state[k].last).getTime() < cutoff) delete state[k];
    await env.DB.prepare("INSERT INTO app_config (key, value, tenant_id) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(NK, JSON.stringify(state), tenantId).run();
  }
  return { sent };
}

export function activeSetOn(job, engNorm, status) {
  const today = londonDateOfIso(new Date().toISOString());
  const slice = job && job.engStatus && job.engStatus[engNorm];
  if (slice && slice.at && String(slice.status || "").toLowerCase() === String(status || "").toLowerCase()) return londonDateOfIso(slice.at) || today;
  const hist = Array.isArray(job && job.statusHistory) ? job.statusHistory : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i] || {};
    if (h.eng && h.eng !== engNorm) continue;
    if (String(h.status || "").toLowerCase() === String(status || "").toLowerCase() && h.at) return londonDateOfIso(h.at) || today;
  }
  return today;
}
async function getShift(env, tenantId, username, date) {
  if (!username) return null;
  const db = tenantDB(env, tenantId);
  return (await db.prepare("SELECT * FROM shifts WHERE tenant_id=? AND username=? AND date=?").bind(tenantId, username, date).first()) || null;
}

// When an EM remedial SLA job (id "emrem:<certId>:L|:B") is COMPLETED, the final
// step of the remedial process is to reissue a clean certificate (failures → Pass,
// "(Replaced)"). certs.js owns that; we call it via a dynamic import so there's no
// static circular dependency (certs.js already imports from this module). Fires only
// on the transition INTO a finished state so it can't re-run on every later save.
async function maybeReissueAfterRemedial(env, tid, before, updated) {
  try {
    if (!updated) return;
    const id = String(updated.id || "");
    if (!(id.startsWith("emrem:") || updated.originator === "em-remedial")) return;
    const fin = s => /complete|closed|invoiced/i.test(String(s || ""));
    if (!fin(updated.status)) return;
    if (before && fin(before.status)) return;   // was already finished — nothing new
    const certs = await import("./certs.js");
    if (certs.reissueCleanCertForRemedialJob) await certs.reissueCleanCertForRemedialJob(env, tid, updated);
  } catch {}
}

// When an electrical-test (5-year EICR) job with remedials is COMPLETED, open (or
// refresh) a case on the 5-Year Remedials tracker so the office picks it up —
// quote → order → create the works job → done → invoiced. Also fires the reverse:
// when the audit WORKS job raised from a case completes, the case advances to done.
async function maybeOpenFiveYearRemedial(env, tid, before, updated) {
  try {
    if (!updated) return;
    const fin = s => /complete|closed|invoiced/i.test(String(s || ""));
    const certs = await import("./certs.js");
    // (a) the electrical test itself just finished → open/refresh the case.
    if (updated.elecTest && Array.isArray(updated.remedials) &&
        updated.remedials.some(r => r && (r.description || (r.photos || []).length))) {
      if (fin(updated.status) && !(before && fin(before.status))) {
        if (certs.upsertFiveYearFromJob) await certs.upsertFiveYearFromJob(env, tid, updated);
      }
    }
    // (b) the works job raised from a case just finished → advance the case to done.
    const isWorks = updated.fromRemedialsOf || updated.fromFiveYearCase;
    const cancelled = /cancel/i.test(String(updated.status || ""));
    if (isWorks && fin(updated.status) && !cancelled && !(before && fin(before.status))) {
      if (updated.fromRemedialsOf && certs.fiveYearWorksCompleted) await certs.fiveYearWorksCompleted(env, tid, updated);
      // The site now sits in "Certs to update" on the 5-Year EICR schedule — tell the office.
      const site = updated.siteName || updated.siteCode || updated.helpdeskRef || "a site";
      try {
        await sendToPermission(env, tid, ["FullAccess", "SLAAdmin", "Compliance"],
          { title: "📄 5-Year remedials done — update the certificate", body: site + ": the remedial works job is complete. Upload the updated EICR.", url: "/eicr-tracker.html", tag: "fyr-certq:" + updated.id },
          null, true);
      } catch {}
    }
  } catch {}
}

// Spin an electrical-test job's remedials into a NEW unassigned site-audit works
// job (each remedial → a checklist item, the engineer's photos copied in as
// reference photos; duration/cost stripped — that's pricing). Idempotent via
// src.remedialsWorksJobId. Shared by POST /sla/jobs/{id}/create-works-job and the
// 5-Year Remedials "Create works job" action. Returns {id,ref,items} | {existing,id,ref} | {error,status}.
export async function createWorksJobFromRemedials(env, tenantId, src, opts) {
  opts = opts || {};
  const pickIds = Array.isArray(opts.pickIds) ? opts.pickIds.map(String) : null;
  // opts.items = typed remedial lines (no portal test job carries them) — each a
  // plain checklist item. opts.synthetic = src is a stand-in site record, not a
  // real job, so nothing is written back to it (the caller links the works job).
  let rem = Array.isArray(opts.items) && opts.items.length
    ? opts.items.map(t => (typeof t === "string" ? { description: t } : t)).filter(r => r && String(r.description || "").trim())
    : (Array.isArray(src.remedials) ? src.remedials.filter(r => r && (r.description || (r.photos || []).length)) : []);
  if (pickIds && pickIds.length && !(opts.items && opts.items.length)) rem = rem.filter(r => pickIds.includes(String(r.id)));
  if (!rem.length) return { error: "Pick at least one remedial to turn into works.", status: 400 };
  // Idempotent: if a works job was already created and still exists, return it —
  // unless it was CANCELLED (then a fresh one may be raised).
  const prevId = opts.existingId || src.remedialsWorksJobId;
  if (prevId) {
    const ex = await getJob(env, tenantId, prevId).catch(() => null);
    if (ex && String(ex.status || "").toLowerCase() !== "cancelled") return { existing: true, id: ex.id, ref: ex.helpdeskRef };
  }
  const engs = Array.isArray(opts.assignedEngineers) ? opts.assignedEngineers.map(String).filter(Boolean) : [];
  const schedErr = badScheduleDate(opts.scheduledAt, "Scheduled start") || badScheduleDate(opts.scheduledEnd, "Scheduled finish");
  if (schedErr) return { error: schedErr, status: 400 };
  const newId = crypto.randomUUID();
  const auditItems = [];
  for (const r of rem) {
    const itemId = crypto.randomUUID();
    const refPhotos = [];
    for (const srcKey of (r.photos || [])) {
      try {
        const obj = await env.JOB_FILES.get(srcKey);
        if (!obj) continue;
        const fn = String(srcKey).split("/").pop();
        const dstKey = `jobs/${newId}/audit/${itemId}/${fn}`;
        const bytes = await obj.arrayBuffer();
        await env.JOB_FILES.put(dstKey, bytes, { httpMetadata: obj.httpMetadata });
        try { const t = await env.JOB_FILES.get(srcKey + ".thumb"); await env.JOB_FILES.put(dstKey + ".thumb", t ? t.body : bytes, { httpMetadata: t ? t.httpMetadata : obj.httpMetadata }); } catch {}
        refPhotos.push(dstKey);
      } catch {}
    }
    auditItems.push({ id: itemId, text: (r.code ? `[${r.code}] ` : "") + (r.description || "").trim(), refPhotos });
  }
  // Resolve the real site name (the source test job can carry an empty siteName,
  // which made the works job read "0657 - 0657"); the reference defaults to the
  // source ref else the site name.
  let siteName = (src.siteName || "").trim();
  try { const meta = await resolveSiteMeta(env, tenantId, src); if (meta && meta.siteName) siteName = meta.siteName; } catch {}
  const payload = {
    id: newId,
    reference: src.helpdeskRef || siteName || src.siteCode || "Remedial works",
    description: `Remedial works from electrical test${src.helpdeskRef ? " " + src.helpdeskRef : ""} — see checklist.`,
    siteCode: src.siteCode, siteName,
    address: src.address, postcode: src.postcode, telephone: src.telephone,
    storeType: src.storeType, client: src.client,
    lat: src.lat, lon: src.lon,
    auditItems,                      // a SITE-AUDIT job — one checklist item per remedial
    requiresRA: true, requiresSignature: false, requiresPhoto: false, requiresNote: false,
    assignedEngineers: engs,         // the office may allocate it there and then; else unassigned
    priority: src.priority || "",
    changedBy: opts.by || "system",
  };
  if (opts.scheduledAt) payload.scheduledAt = new Date(opts.scheduledAt).toISOString();
  if (opts.scheduledEnd) payload.scheduledEnd = new Date(opts.scheduledEnd).toISOString();
  if (opts.durationMinutes) payload.durationMinutes = Math.max(15, Number(opts.durationMinutes) || 0);
  const job = await createOrUpdateJobFromPayload(env, tenantId, payload);
  if (!opts.synthetic && src.id) {
    src.remedialsWorksJobId = job.id;
    src.updatedAt = new Date().toISOString();
    await saveJob(env, tenantId, src);
  }
  try {
    const nj = await getJob(env, tenantId, job.id);
    if (nj) {
      if (!opts.synthetic && src.id) nj.fromRemedialsOf = src.id;
      if (opts.fiveYearCase) nj.fromFiveYearCase = String(opts.fiveYearCase);
      await saveJob(env, tenantId, nj);
      if (engs.length) await reconcileRelease(env, tenantId, nj);   // assignment push
    }
  } catch {}
  return { id: job.id, ref: job.helpdeskRef, items: auditItems.length };
}

/* ---- Plain-English incident history (milestone timeline) --------------------
   One clean line per KEY event across every job linked in a re-visit / order
   group — raised, attended, made safe, quoted, order received, cancelled, new
   visit, completed, invoiced — time-sorted so a chain reads as a story, not a
   log. Micro status-taps (Scheduled / Travelling / Pending) are skipped. £
   figures only for money users. Powers the "🔁 Visits" card on job-view. */
function milestoneForStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "in progress") return { icon: "🔧", text: "Attended — work started on site" };
  if (s === "awaiting office (safety)") return { icon: "⚠️", text: "Made safe — awaiting office" };
  if (s === "on hold" || s === "on hold — approved") return { icon: "⏸", text: "Put on hold" };
  if (s === "quote") return { icon: "📝", text: "Marked for a quote" };
  if (s === "complete") return { icon: "✅", text: "Completed" };
  if (s === "closed") return { icon: "📁", text: "Closed" };
  if (s === "invoiced") return { icon: "🧾", text: "Invoiced" };
  return null;
}
function buildIncidentHistory(jobs, money) {
  const money$ = (v) => {
    const n = Number(v);
    return (money && Number.isFinite(n) && n > 0) ? " — £" + n.toFixed(2) : "";
  };
  const ordered = (jobs || []).slice().sort((a, b) =>
    new Date(a.raisedAt || a.createdAt || 0) - new Date(b.raisedAt || b.createdAt || 0));
  const events = [];
  for (const j of ordered) {
    if (!j) continue;
    const ref = j.helpdeskRef || String(j.id || "").slice(0, 8);
    const hist = Array.isArray(j.statusHistory) ? j.statusHistory : [];
    const firstAt = hist.length ? hist[0].at : null;
    const raisedAt = j.raisedAt || j.createdAt || firstAt;
    // Raised / return-visit created
    const orig = String(j.originator || "").toLowerCase();
    let sub = "";
    if (orig === "email" || orig === "zapier") sub = "from Concerto";
    else if (orig) sub = "raised in office";
    events.push({ at: raisedAt, ref,
      icon: j.revisitOf ? "🔁" : "🆕",
      text: j.revisitOf ? "New visit raised" : "Job raised", sub });
    // Key status milestones — first occurrence of each per job
    const seen = new Set();
    for (const h of hist) {
      const m = milestoneForStatus(h && h.status);
      if (!m || seen.has(m.text)) continue;
      seen.add(m.text);
      events.push({ at: h.at || raisedAt, ref, icon: m.icon, text: m.text, sub: h && h.by ? String(h.by) : "" });
    }
    // Quote sent to client
    if (j.quoteSent && j.quoteSent.at) {
      const qs = j.quoteSent;
      events.push({ at: qs.at, ref, icon: "💷",
        text: "Quote sent to client" + money$(qs.amountExVat),
        sub: qs.quoteNumber ? ("Quote " + qs.quoteNumber) : "" });
    }
    // Order received (the client's £ order landing)
    if (j.orderNumber) {
      let oAt = null;
      for (const h of hist) { if (String(h && h.status || "").toLowerCase() === "order") { oAt = h.at; break; } }
      events.push({ at: oAt || j.updatedAt || raisedAt, ref, icon: "🧾",
        text: "Order received" + money$(j.orderValue),
        sub: "Order " + j.orderNumber });
    }
    // Cancelled (office/client) — the stamp is more reliable than statusHistory
    if (j.cancelledAt) {
      events.push({ at: j.cancelledAt, ref, icon: "❌", text: "Cancelled",
        sub: [j.cancelReason, j.cancelledBy ? ("by " + j.cancelledBy) : ""].filter(Boolean).join(" · ") });
    } else if (j.clientCancelled && j.clientCancelled.at) {
      const cc = j.clientCancelled;
      events.push({ at: cc.at, ref, icon: "↩", text: "Client cancelled",
        sub: [cc.reason, cc.by ? ("by " + cc.by) : ""].filter(Boolean).join(" · ") });
    }
  }
  events.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  return events;
}

export async function listJobs(env, tenantId, opts) {
  const db = tenantDB(env, tenantId);
  const { results } = await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id = ?").bind(tenantId).all();
  const all = (results || []).map(r => JSON.parse(r.data));
  // Dormant fallback TEMPLATES never appear on the board / scheduler / engineer
  // views / dashboard — they only exist to be cloned when they come into play.
  return (opts && opts.includeDormant) ? all : all.filter(j => !j.fallbackTemplate);
}
// The pool of dormant fallback templates (for the manager + the activation cron).
export async function listFallbackTemplates(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const { results } = await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id = ?").bind(tenantId).all();
  return (results || []).map(r => { try { return JSON.parse(r.data); } catch { return null; } })
    .filter(j => j && j.fallbackTemplate);
}

// Upsert a full job object: indexed columns for filtering + full JSON in `data`.
// D1 occasionally throws transient faults under load ("D1 DB storage
// operation exceeded timeout which caused object to be reset", lost network,
// internal errors). The job upsert is idempotent, so briefly retrying is
// always safe — this keeps one D1 hiccup from bouncing a Zapier job.
function isTransientD1(e) {
  return /exceeded timeout|object to be reset|Network connection lost|D1_ERROR.*(timeout|reset|storage|internal)/i
    .test(String((e && e.message) || e));
}
async function d1Retry(fn, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      err = e;
      if (!isTransientD1(e)) throw e;
      await new Promise(r => setTimeout(r, 200 * (i + 1) * (i + 1)));   // 200ms, 800ms
    }
  }
  throw err;
}

// ── RA signature offload (keep the jobs table lean) ──────────────────────────
// The risk-assessment drawn signature arrives inline as a base64 data-URL in the
// atomic "start the job" PATCH (status→In Progress + riskAssessment together), so
// there's no separate on-site upload that could fail on weak signal — that's WHY
// it was base64, and the client flow is kept exactly as-is. It's a write-once
// record that no view/PDF/export reads, yet it was by far the biggest field in the
// table (~10 MB across the board). On every save we move a freshly-captured base64
// RA signature out to R2 and replace it with `sigKey`, mirroring the proven
// completion-signature store (jobs/<id>/signature/…). SAFE BY DESIGN: if the R2
// write fails for ANY reason the inline base64 is KEPT, so this can never block
// saving a risk assessment. Idempotent — an already-offloaded RA (sigKey, no
// base64) is a no-op, so the many routine saves per job never re-run it.
async function offloadRaSignature(env, job) {
  try {
    const ra = job && job.riskAssessment;
    const sig = ra && ra.signature;
    if (!env || !env.JOB_FILES || !job || !job.id) return;
    if (typeof sig !== "string" || !sig.startsWith("data:")) return;
    const comma = sig.indexOf(",");
    if (comma < 0) return;
    const contentType = (sig.slice(5, comma).split(";")[0]) || "image/png";
    const bytes = Uint8Array.from(atob(sig.slice(comma + 1)), c => c.charCodeAt(0));
    if (!bytes.length) return;
    const ext = /jpe?g/i.test(contentType) ? "jpg" : "png";
    const key = `jobs/${job.id}/ra-signature/${Date.now()}.${ext}`;
    await env.JOB_FILES.put(key, bytes, { httpMetadata: { contentType } });
    ra.sigKey = key;
    delete ra.signature;   // the bytes now live in R2
  } catch (e) { /* keep the inline base64 — never block the save */ }
}

async function saveJob(env, tenantId, job) {
  await offloadRaSignature(env, job);   // move a fresh base64 RA signature to R2 (fail-soft)
  const db = tenantDB(env, tenantId);
  await db.prepare(`
    INSERT INTO sla_jobs (tenant_id, id, helpdesk_ref, description, priority, status, assigned_to,
                          site_code, raised_at, target_at, scheduled_at, created_at,
                          updated_at, closed_at, data)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      helpdesk_ref=excluded.helpdesk_ref, description=excluded.description,
      priority=excluded.priority, status=excluded.status, assigned_to=excluded.assigned_to,
      site_code=excluded.site_code, raised_at=excluded.raised_at, target_at=excluded.target_at,
      scheduled_at=excluded.scheduled_at, updated_at=excluded.updated_at,
      closed_at=excluded.closed_at, data=excluded.data
  `).bind(
    tenantId,
    job.id, job.helpdeskRef || null, job.description || null, job.priority || null,
    job.status || null, job.assignedTo || null, job.siteCode || null,
    job.raisedAt || null, job.targetAt || null, job.scheduledAt || null,
    job.createdAt || null, job.updatedAt || null, job.closedAt || null,
    JSON.stringify(job)
  ).run();
}

/* ================= CREATE / PATCH ================= */

export async function createOrUpdateJobFromPayload(env, tenantId, body) {
  const cfg = await getConfig(env, tenantId);
  // The job id is an explicit id (stable-id callers: series, fleet, reopen, …),
  // else the REFERENCE only when the caller explicitly wants dedupe-by-reference
  // (the email/Zapier intake, so a re-sent email updates the same job), else a
  // fresh UUID. NEVER derive the id from the reference for a normal create — the
  // reference is a display label and two jobs at the SAME site share it, so that
  // silently upserted (overwrote) an existing job (e.g. a second job at Frome
  // wiping the electrical-test job).
  const id = body.id || ((body.dedupeByRef || body.upsertByRef) && body.reference) || crypto.randomUUID();
  const existing = await getJob(env, tenantId, id);
  const now = new Date().toISOString();

  const catNames = (await getCategories(env, tenantId)).map(c => c.name);
  let status = normalizeStatus(body.status || existing?.status, catNames);
  const raisedAt = body.raisedAt || existing?.raisedAt || now;
  // Projects have NO priority level and NO SLA at all — for every user. Everything
  // else keeps the priority-driven SLA target.
  const isProjJob = /^p\d/i.test(String(body.siteCode || existing?.siteCode || "")) ||
    /project/i.test(String(body.storeType || existing?.storeType || body.client || ""));
  // Fleet renewal jobs (auto-made MOT/service appointments) carry NO priority and
  // NO SLA target — like projects — so a garage booking weeks out never shows an
  // SLA "breached" badge.
  const isFleetRenewal = body.fleetRenewal === true || existing?.fleetRenewal === true;
  // A COLLEGE day (an apprentice's day at college, set up in Daily Labour → People)
  // is a place-holder on the scheduler, not a client job: no priority, no SLA.
  const isCollege = body.college === true || existing?.college === true;
  const noSla = isProjJob || isFleetRenewal || isCollege;
  const priority = noSla ? "" : (body.priority || existing?.priority || "Priority 4");
  const targetAt = noSla ? null : computeSlaTarget(raisedAt, priority, cfg);

  // Resolve the site NAME so a project job reads its real name (e.g. "Yard"),
  // not the bare P-number — even when the job was raised before the site was
  // named, or the site was renamed afterwards. Falls back to the site code.
  let siteNameResolved = String(body.siteName ?? existing?.siteName ?? "").trim();
  const siteCodeVal = String(body.siteCode || existing?.siteCode || "").trim();
  // A purely-NUMERIC store code is authoritative: resolve the REAL portal site
  // name (numeric-tolerant, so "85" matches "0085") and let it WIN over whatever
  // siteName the intake supplied. This fixes Concerto/Zapier jobs that were named
  // off the ADDRESS ("Car Park, The Parade") instead of the store ("East
  // Wittering, Cakeham Road"). Projects (P-numbers) and other non-numeric codes
  // keep the supplied/typed name (only filled in when it's blank).
  if (/^\d+$/.test(siteCodeVal)) {
    try {
      const forms = [...new Set([siteCodeVal, String(Number(siteCodeVal)), siteCodeVal.padStart(4, "0")])].filter(Boolean);
      const ph = forms.map(() => "?").join(",");
      const srow = await tenantDB(env, tenantId).prepare(
        `SELECT site_name FROM sites WHERE tenant_id=? AND site_number IN (${ph}) ORDER BY LENGTH(site_number) DESC LIMIT 1`
      ).bind(tenantId, ...forms).first();
      const nm = srow && String(srow.site_name || "").trim();
      if (nm && !/^\d+$/.test(nm)) siteNameResolved = nm;
    } catch {}
  } else if (!siteNameResolved && siteCodeVal) {
    try {
      const srow = await tenantDB(env, tenantId).prepare("SELECT site_name FROM sites WHERE site_number=? LIMIT 1").bind(siteCodeVal).first();
      const nm = srow && String(srow.site_name || "").trim();
      if (nm && nm !== siteCodeVal) siteNameResolved = nm;
    } catch {}
  }

  // Per-site job defaults. A site can be flagged a "supplier" (on-site completion
  // requirements default OFF) and/or carry explicit per-requirement defaults, set
  // on the Sites screen (site.jobDefaults). These SEED the four requires* flags
  // when the job itself doesn't say otherwise — so a job raised at a supplier site,
  // INCLUDING one created by the email/Zapier intake which never ticks the boxes,
  // skips the customer signature / RA / photo / note. An explicit value on the job
  // (form, editor or intake body) always wins; a re-saved job keeps its own value.
  let siteJobDefaults = null;
  if (siteCodeVal) {
    try {
      let srow;
      if (/^\d+$/.test(siteCodeVal)) {
        const forms = [...new Set([siteCodeVal, String(Number(siteCodeVal)), siteCodeVal.padStart(4, "0")])].filter(Boolean);
        const ph = forms.map(() => "?").join(",");
        srow = await tenantDB(env, tenantId).prepare(
          `SELECT data FROM sites WHERE tenant_id=? AND site_number IN (${ph}) ORDER BY LENGTH(site_number) DESC LIMIT 1`
        ).bind(tenantId, ...forms).first();
      } else {
        srow = await tenantDB(env, tenantId).prepare(
          "SELECT data FROM sites WHERE tenant_id=? AND site_number=? LIMIT 1"
        ).bind(tenantId, siteCodeVal).first();
      }
      if (srow && srow.data) { const d = JSON.parse(srow.data); if (d && d.jobDefaults) siteJobDefaults = d.jobDefaults; }
    } catch {}
  }

  // `clearEngineers:true` explicitly unassigns (an empty assignedEngineers array is
  // otherwise treated as "leave as-is" so a partial re-save can't wipe the roster).
  const assignedEngineers = body.clearEngineers ? []
    : (Array.isArray(body.assignedEngineers) && body.assignedEngineers.length
       ? body.assignedEngineers.filter(Boolean)
       : (body.assignedTo ? [body.assignedTo]
          : (existing?.assignedEngineers || (existing?.assignedTo ? [existing.assignedTo] : []))));

  // Assigned + still Pending = it's been sent to someone: mark it Scheduled.
  // "Co-op Pending" (the Concerto triage bucket) behaves like Pending here.
  if (assignedEngineers.length && (status === "Pending" || status === "Co-op Pending")) status = "Scheduled";

  // Finish time: explicit end > explicit duration > keep existing > start + 1h.
  const scheduledAt = body.scheduledAt || existing?.scheduledAt || null;
  let scheduledEnd = body.scheduledEnd || existing?.scheduledEnd || null;
  if (scheduledAt) {
    const s = Date.parse(scheduledAt);
    if (body.durationMinutes && Number.isFinite(s)) {
      scheduledEnd = new Date(s + Math.max(15, Number(body.durationMinutes)) * 60000).toISOString();
    } else if ((!scheduledEnd || Date.parse(scheduledEnd) <= s) && Number.isFinite(s)) {
      scheduledEnd = new Date(s + 3600000).toISOString();
    }
  }
  // Expected on-site duration, persisted in its own right so an UNSCHEDULED job
  // still carries it (the finish time only exists once a job has a start). Used
  // by the route optimiser to predict a day. Preserved across re-saves.
  const durationMinutes = Number.isFinite(Number(body.durationMinutes))
    ? Math.max(15, Math.round(Number(body.durationMinutes)))
    : (existing?.durationMinutes ?? null);

  // Per-job gates: whether this job needs a Risk Assessment and a customer
  // signature. Default OFF for projects (P-numbered site / projects client), ON
  // for everything else. An explicit value from the form/editor wins; an existing
  // job's stored value is preserved when not re-specified. (isProjJob computed above.)
  // Site-audit job: completion is per-item (each checklist item needs one photo),
  // so the standard whole-job gates default OFF (an explicit value still wins).
  const isAudit = Array.isArray(body.auditItems) ? body.auditItems.length > 0 : isAuditJob(existing);
  const gateDefault = !noSla && !isAudit;
  // Per-requirement resolution. Precedence: explicit value on the job (form /
  // editor / intake body) > a re-saved job's stored value > the site's own default
  // (an explicit per-requirement default, else a "supplier" site ⇒ off) > the
  // built-in gateDefault (on for a normal job; off for a project / fleet / audit).
  const siteReqDefault = (key) => {
    if (!siteJobDefaults) return undefined;
    if (siteJobDefaults[key] === true || siteJobDefaults[key] === false) return siteJobDefaults[key];
    if (siteJobDefaults.supplier === true) return false;
    return undefined;
  };
  const resolveReq = (key) => {
    if (body[key] !== undefined) return !!body[key];
    if (existing && existing[key] !== undefined) return !!existing[key];
    const sd = siteReqDefault(key);
    if (sd !== undefined) return sd;
    return gateDefault;
  };
  const requiresRA = resolveReq("requiresRA");
  const requiresSignature = resolveReq("requiresSignature");
  const requiresPhoto = resolveReq("requiresPhoto");
  const requiresNote = resolveReq("requiresNote");

  // A job's reference must never be the internal UUID — that shows up as gibberish
  // in lists and notifications. When no reference is typed, default it to a CLEAR
  // name: a project job uses its project number (site code, e.g. "P0002"); every
  // other job uses the SITE NAME (else the site code). Heal an old job whose ref
  // defaulted to the UUID the same way. An explicitly typed reference always wins.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let helpdeskRef = body.reference || existing?.helpdeskRef || id;
  if (!body.reference) {
    // The id reliably carries "<number>-<site>". If it does and the ref has lost
    // its number, restore the ref FROM the id (don't strip it to the site name —
    // the old "ref === id ⇒ placeholder" rule corrupted these on every save).
    const idIsNumSite = /^\d/.test(String(id)) && !UUID_RE.test(String(id));
    if (idIsNumSite && !/^\d/.test(String(helpdeskRef))) {
      helpdeskRef = id;
    } else if (!helpdeskRef || UUID_RE.test(String(helpdeskRef)) || (helpdeskRef === id && !idIsNumSite)) {
      // Site NAME first (else the site code) — for PROJECTS too, so a project job
      // reads "Yard", not the bare "P0007". An explicitly typed reference wins above.
      helpdeskRef = siteNameResolved || siteCodeVal || id;
    }
  }

  const job = {
    id,
    helpdeskRef,
    description: body.description || existing?.description || "",
    priority,
    raisedAt,
    targetAt,
    status,
    assignedTo: assignedEngineers[0] || "",   // legacy single field = primary engineer
    assignedEngineers,
    siteCode: body.siteCode || existing?.siteCode || "",  // carried so the siteCode filter works
    // Full site details captured at creation — shown to engineers (address,
    // phone, directions) without a lookup. Previously these were dropped.
    siteName: siteNameResolved || "",
    address: body.address || existing?.address || "",
    telephone: body.telephone || existing?.telephone || "",
    postcode: body.postcode || existing?.postcode || "",
    lat: body.lat ?? existing?.lat ?? null,
    lon: body.lon ?? existing?.lon ?? null,
    storeType: body.storeType || existing?.storeType || "",
    sharepointURL: body.sharepointURL || existing?.sharepointURL || "",
    requiresRA, requiresSignature, requiresPhoto, requiresNote,
    // Firestopping job: produces the RIA form + product-spec bundle instead of
    // the standard completion (photo/note/signature). Preserved across re-saves.
    firestopping: body.firestopping !== undefined ? !!body.firestopping : (existing?.firestopping || false),
    firestop: existing?.firestop,
    // Site-audit checklist: ONE job, many items, each item needing a completion
    // photo in the field. Text edits preserve completed items (matched by id).
    auditItems: normAuditItems(body.auditItems, existing),
    // Emergency-lighting + PAT test type (a combined EM+PAT job carries both).
    emTest: body.emTest !== undefined ? !!body.emTest : (existing?.emTest || false),
    // EM test kind: "monthly" (function/flick test) or "yearly" (3-hour drain-down).
    // Fareham do both; Co-op is a yearly test. Blank = yearly (the default/legacy).
    emKind: body.emKind !== undefined ? (body.emKind === "monthly" ? "monthly" : "yearly") : (existing?.emKind || ""),
    pat: body.pat !== undefined ? !!body.pat : (existing?.pat || false),
    emTimer: body.emTimer !== undefined ? (body.emTimer || null) : (existing?.emTimer || null),
    // EM/PAT day optimiser: the light-CHECK return visit planned for a 3-hour
    // drain-down job — {at,end,dueAt,patDeferred,checkMin,drainMin}. The flick
    // (+ optional PAT) is the job's own scheduledAt/scheduledEnd; this is the
    // second visit the engineer makes to confirm the lights survived 3 hours.
    emReturn: body.emReturn !== undefined ? (body.emReturn || null) : (existing?.emReturn || null),
    // Electrical test job: the engineer runs the test and captures a list of
    // REMEDIAL works (each: code C1/C2/C3/FI, description, duration, material £,
    // photos). Completion is relaxed (the remedials list is the deliverable). A
    // one-tap office action turns the remedials into a new unassigned site-audit
    // works job (photos carried, duration/cost stripped). Preserved across re-saves.
    elecTest: body.elecTest !== undefined ? !!body.elecTest : (existing?.elecTest || false),
    remedials: normRemedials(body.remedials, existing),
    // Pump (sump-pump) monthly maintenance job: produces a per-store checklist
    // record (pump_records table) + photos/video + engineer & store-DM signatures,
    // completed on the job then submitted for office review → branded PDF filed to
    // the site. `pumpStore` = the chosen store's id in the pump config. Preserved.
    pumpMaintenance: body.pumpMaintenance !== undefined ? !!body.pumpMaintenance : (existing?.pumpMaintenance || false),
    pumpStore: body.pumpStore !== undefined ? String(body.pumpStore || "") : (existing?.pumpStore || ""),
    // Investigate-only job: shows a big red "INVESTIGATE ONLY" banner on the
    // engineer + office job pages. Preserved across re-saves.
    investigateOnly: body.investigateOnly !== undefined ? !!body.investigateOnly : (existing?.investigateOnly || false),
    // Portal-project link: set when this job was raised from a project hub, so
    // the project can list its jobs + roll up per-engineer visits. Preserved.
    projectId: body.projectId !== undefined ? (String(body.projectId || "") || null) : (existing?.projectId || null),
    // Client ORDER link (Sep 2026): the client's order number + its VALUE (£, ex VAT)
    // + the client_orders row it came from — so job costing can show profit. The
    // value is MONEY: stripped from every job response for anyone who isn't Full
    // Access / office staff (stripMoney). Preserved across re-saves.
    orderNumber: body.orderNumber !== undefined ? (String(body.orderNumber || "") || null) : (existing?.orderNumber || null),
    orderValue: body.orderValue !== undefined ? (body.orderValue === null || body.orderValue === "" ? null : (Number.isFinite(Number(body.orderValue)) ? Number(body.orderValue) : (existing?.orderValue ?? null))) : (existing?.orderValue ?? null),
    clientOrderId: body.clientOrderId !== undefined ? (String(body.clientOrderId || "") || null) : (existing?.clientOrderId || null),
    // Where the job came from ("client" = raised by a client portal login, "zapier",
    // "email", "client-order", …). Preserved across re-saves.
    originator: body.originator !== undefined ? (String(body.originator || "") || null) : (existing?.originator || null),
    // Client-portal fields: the client org it belongs to (so the client's job log
    // finds it even if the site match is fuzzy), whether a client raised it, the
    // urgency the client flagged, and an office "hide from the client view" flag.
    clientOrg: body.clientOrg !== undefined ? (String(body.clientOrg || "").toLowerCase() || null) : (existing?.clientOrg || null),
    raisedByClient: body.raisedByClient !== undefined ? !!body.raisedByClient : (existing?.raisedByClient || false),
    clientUrgency: body.clientUrgency !== undefined ? (String(body.clientUrgency || "") || null) : (existing?.clientUrgency || null),
    hiddenFromClient: body.hiddenFromClient !== undefined ? !!body.hiddenFromClient : (existing?.hiddenFromClient || false),
    // Re-visit links: `revisitOf` = the job this was cloned from (its immediate
    // parent); `visitGroupId` = the ORIGINAL/root job id shared by every visit in
    // the chain, so all visits against one job are easy to find + cost together.
    revisitOf: body.revisitOf !== undefined ? (String(body.revisitOf || "") || null) : (existing?.revisitOf || null),
    visitGroupId: body.visitGroupId !== undefined ? (String(body.visitGroupId || "") || null) : (existing?.visitGroupId || null),
    // How many jobs are in this visit chain (for the board/scheduler "×N" badge);
    // stamped on every group member when a re-visit is created.
    visitCount: body.visitCount !== undefined ? (Number(body.visitCount) || null) : (existing?.visitCount || null),
    scheduledAt,
    scheduledEnd,
    durationMinutes,
    // Area of work (id from app_config sla_work_areas) — used to match jobs to
    // engineers competent in that area when suggesting/auto-scheduling. Preserved.
    workArea: body.workArea !== undefined ? (String(body.workArea || "") || null) : (existing?.workArea ?? null),
    // Visibility scheduling (carried across re-saves). A changed release re-arms
    // the announcement push; releaseNotified tracks whether it has fired.
    release: (body.release !== undefined
      ? (body.release && body.release.mode && body.release.mode !== "now"
          ? { mode: body.release.mode, at: body.release.at || undefined, hour: (body.release.hour != null ? Number(body.release.hour) : undefined) }
          : undefined)
      : existing?.release),
    releaseNotified: (body.release !== undefined && JSON.stringify(body.release || null) !== JSON.stringify(existing?.release || null))
      ? false : (existing?.releaseNotified || false),
    // Per-engineer release overrides + who's already been pushed. When the
    // job-level release changed, releaseNotifiedBy resets so everyone re-arms;
    // otherwise it carries forward (seeding from the prior engineers if legacy),
    // so a newly-added engineer is treated as not-yet-notified.
    engRelease: sanitizeEngRelease(body.engRelease !== undefined ? body.engRelease : existing?.engRelease, assignedEngineers),
    releaseNotifiedBy: carryReleaseNotifiedBy(existing, body.release !== undefined && JSON.stringify(body.release || null) !== JSON.stringify(existing?.release || null)),
    // Project multi-day drip "series": seriesId links the days; seriesSkipped
    // permanently drops a day (clash safeguard). Both preserved across re-saves.
    seriesId: body.seriesId !== undefined ? (String(body.seriesId || "") || null) : (existing?.seriesId ?? null),
    seriesSkipped: body.seriesSkipped !== undefined ? !!body.seriesSkipped : (existing?.seriesSkipped || false),
    // Auto-assigned fallback "at least a job for tomorrow" day (cron). Preserved.
    fallback: body.fallback !== undefined ? !!body.fallback : (existing?.fallback || false),
    // A DORMANT fallback TEMPLATE — a real job made in the editor but hidden from
    // the board/scheduler/engineers (excluded in listJobs). It's a reusable
    // standby that the cron CLONES into a live job when an engineer has no work.
    fallbackTemplate: body.fallbackTemplate !== undefined ? !!body.fallbackTemplate : (existing?.fallbackTemplate || false),
    // Fleet renewal appointment (auto-made MOT/service booking) — links back to the
    // vehicle so the fleet page can find/reassign/cancel it. Preserved across saves.
    fleetRenewal: body.fleetRenewal !== undefined ? !!body.fleetRenewal : (existing?.fleetRenewal || false),
    vehicleReg: body.vehicleReg !== undefined ? (String(body.vehicleReg || "") || null) : (existing?.vehicleReg ?? null),
    renewalType: body.renewalType !== undefined ? (String(body.renewalType || "") || null) : (existing?.renewalType ?? null),
    // College day (Daily Labour → People): a place-holder so the scheduler shows
    // where the person is. Never a client job — see isCollegeJob(). Preserved.
    college: body.college !== undefined ? !!body.college : (existing?.college || false),
    collegeFor: body.collegeFor !== undefined ? (String(body.collegeFor || "") || null) : (existing?.collegeFor ?? null),
    // "Tomorrow" (routes/tomorrow.js): `tomorrow` marks a day job the portal made
    // itself for someone with nothing booked ({day, kind, for}); `mateOf` marks an
    // engineer who is on this job because they WORK WITH another engineer on it
    // ({<mate normId>: <lead username>}) — the two move as one. Both preserved.
    tomorrow: body.tomorrow !== undefined ? (body.tomorrow || null) : (existing?.tomorrow ?? null),
    mateOf: pruneMateOf(body.mateOf !== undefined ? body.mateOf : existing?.mateOf, assignedEngineers),
    // Set when a historical archive job is pulled back onto the live board.
    reopenedFromArchive: body.reopenedFromArchive !== undefined ? (String(body.reopenedFromArchive || "") || null) : (existing?.reopenedFromArchive ?? null),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    closedAt: status === "Closed Jobs" ? now : existing?.closedAt || null,
    // Cancellation stamps survive a re-save (set/cleared below on the transition).
    cancelledAt: existing?.cancelledAt, cancelledBy: existing?.cancelledBy, cancelReason: existing?.cancelReason, cancelSource: existing?.cancelSource,
    // A client's cancellation that arrived AFTER we finished the job (noted, no status change).
    clientCancelled: existing?.clientCancelled,
    // Engineer-captured packs survive an office re-save.
    quote: existing?.quote, riskAssessment: existing?.riskAssessment,
    hold: existing?.hold, order: existing?.order, signature: existing?.signature,
    travelStartMileage: existing?.travelStartMileage,
    // Per-engineer status on a multi-engineer job — PRESERVED across a re-save, so
    // adding an engineer (e.g. a fallback continuing a shared audit) keeps everyone
    // else's progress + the shared item list intact.
    engStatus: existing?.engStatus,
    // Per-engineer scheduled slot {normId:{scheduledAt,scheduledEnd}} — each
    // engineer on a shared job can carry their own time. body wins, else preserve.
    engSchedule: (body.engSchedule && typeof body.engSchedule === "object")
      ? { ...(existing?.engSchedule || {}), ...body.engSchedule }
      : existing?.engSchedule,
    events: existing?.events || [],
    statusHistory: existing?.statusHistory || []
  };

  job.statusHistory.push({ status, at: now, by: body.changedBy || "system" });
  if (isCancelledStatus(status) && !isCancelledStatus(existing?.status)) stampCancelled(job, { by: body.cancelledBy || body.changedBy || "office", reason: body.cancelReason, source: body.cancelSource || "office", at: now });
  else if (!isCancelledStatus(status) && isCancelledStatus(existing?.status)) clearCancelled(job);
  // Seed a slice for any newly-added engineer (existing engineers keep theirs).
  seedEngStatus(job, assignedList(existing || {}), existing?.status, now);
  pruneEngSchedule(job);   // drop per-engineer times for anyone no longer on the job
  await saveJob(env, tenantId, job);
  return job;
}

async function patchJob(env, tenantId, id, patch, ctx) {
  const job = await getJob(env, tenantId, id);
  if (!job) return null;
  const now = new Date().toISOString();
  job.statusHistory ||= [];
  job.events ||= [];

  const hadEngineers = assignedList(job).length > 0;
  const prevEngs = assignedList(job);            // roster before this patch
  const prevStatus = job.status;

  // Undo for accidental schedule changes (a common mobile fumble). Snapshot the
  // schedule BEFORE this patch touches it; if the patch actually moves the job we
  // stash it on `job.prevSchedule` so a one-tap undo can restore it. Because the
  // undo itself runs through here, undoing snapshots the reverted-from times too —
  // so the button toggles undo↔redo.
  const scheduleTouched = ["scheduledAt", "scheduledEnd", "durationMinutes", "engSchedule", "scheduleForEngineer"]
    .some(k => patch[k] !== undefined);
  const schedBefore = {
    scheduledAt: job.scheduledAt || null,
    scheduledEnd: job.scheduledEnd || null,
    durationMinutes: job.durationMinutes || null,
    engSchedule: job.engSchedule ? JSON.parse(JSON.stringify(job.engSchedule)) : null
  };

  if (patch.assignedEngineers !== undefined) {
    job.assignedEngineers = patch.assignedEngineers;
    job.assignedTo = patch.assignedEngineers[0] || "";   // keep legacy field as the primary
  } else if (patch.assignedTo !== undefined) {
    job.assignedTo = patch.assignedTo;
    job.assignedEngineers = patch.assignedTo ? [patch.assignedTo] : [];
  }
  // A job with 2+ engineers gives each their own status slice (see effStatus).
  // Seed any missing ones when the roster changes.
  if (patch.assignedEngineers !== undefined || patch.assignedTo !== undefined) {
    seedEngStatus(job, prevEngs, prevStatus, now);
    pruneEngSchedule(job);   // clear per-engineer times for anyone dropped
    job.mateOf = pruneMateOf(job.mateOf, assignedList(job));   // a pair needs both people on the job
    // If the job was announced under the legacy whole-job flag, freeze the PRIOR
    // engineers as notified so a newly-added engineer isn't falsely "notified"
    // (they then get their own push at their own release time).
    if (job.releaseNotified && !job.releaseNotifiedBy) {
      job.releaseNotifiedBy = {};
      for (const e of prevEngs) job.releaseNotifiedBy[normId(e)] = true;
    }
    // Drop release overrides + notified flags for anyone no longer on the job.
    if (job.engRelease || job.releaseNotifiedBy) {
      const engSet = new Set(assignedList(job).map(normId));
      for (const k of Object.keys(job.engRelease || {})) if (!engSet.has(k)) delete job.engRelease[k];
      for (const k of Object.keys(job.releaseNotifiedBy || {})) if (!engSet.has(k)) delete job.releaseNotifiedBy[k];
      if (job.engRelease && !Object.keys(job.engRelease).length) job.engRelease = undefined;
    }
  }
  // Per-engineer scheduling. `engSchedule` REPLACES the whole per-engineer map
  // (the editor is authoritative — an empty object clears it, so a single-engineer
  // job falls back to the shared time). `scheduleForEngineer` sets ONE slice
  // without touching the others (the scheduler drag). Clearing a slice makes that
  // engineer fall back to the shared time again.
  if (patch.engSchedule !== undefined) {
    job.engSchedule = (patch.engSchedule && typeof patch.engSchedule === "object" && Object.keys(patch.engSchedule).length)
      ? { ...patch.engSchedule } : undefined;
  }
  if (patch.scheduleForEngineer && patch.scheduleForEngineer.engineer) {
    const k = normId(patch.scheduleForEngineer.engineer);
    const sa = patch.scheduleForEngineer.scheduledAt || null;
    job.engSchedule = job.engSchedule || {};
    if (sa) job.engSchedule[k] = { scheduledAt: sa, scheduledEnd: patch.scheduleForEngineer.scheduledEnd || null };
    else delete job.engSchedule[k];
    pruneEngSchedule(job);
  }
  // Visibility scheduling: when it becomes visible to the engineer. Changing the
  // release re-arms `releaseNotified` so the assignment push fires at the new time.
  if (patch.release !== undefined) {
    const prev = job.release ? JSON.stringify(job.release) : "";
    if (!patch.release || !patch.release.mode || patch.release.mode === "now") job.release = undefined;
    else job.release = { mode: patch.release.mode, at: patch.release.at || undefined, hour: (patch.release.hour != null ? Number(patch.release.hour) : undefined) };
    if ((job.release ? JSON.stringify(job.release) : "") !== prev) { job.releaseNotified = false; job.releaseNotifiedBy = undefined; }
  }
  // Per-engineer release overrides (editor is authoritative — replaces the map).
  // An engineer whose release actually changed is re-armed (their notified flag
  // cleared) so they get re-announced at the new time.
  if (patch.engRelease !== undefined) {
    const newEr = sanitizeEngRelease(patch.engRelease, assignedList(job)) || {};
    const oldEr = job.engRelease || {};
    const changed = new Set();
    for (const nid of new Set([...Object.keys(oldEr), ...Object.keys(newEr)])) {
      const oldEff = (nid in oldEr) ? oldEr[nid] : (job.release || null);
      const newEff = (nid in newEr) ? newEr[nid] : (job.release || null);
      if (JSON.stringify(oldEff) !== JSON.stringify(newEff)) changed.add(nid);
    }
    job.engRelease = Object.keys(newEr).length ? newEr : undefined;
    if (changed.size && job.releaseNotifiedBy) for (const nid of changed) delete job.releaseNotifiedBy[nid];
    if (changed.size) job.releaseNotified = assignedList(job).length ? assignedList(job).every(e => engNotified(job, e)) : job.releaseNotified;
  }
  // Every job gets a finish time. If the start moves and no explicit end came
  // with it, slide the end to keep the same duration (default 1 hour).
  if (patch.scheduledAt !== undefined) {
    const prevStart = Date.parse(job.scheduledAt);
    const prevEnd = Date.parse(job.scheduledEnd);
    const durMs = (Number.isFinite(prevStart) && Number.isFinite(prevEnd) && prevEnd > prevStart)
      ? prevEnd - prevStart : 3600000;
    job.scheduledAt = patch.scheduledAt;
    if (patch.scheduledEnd === undefined && job.scheduledAt) {
      const s = Date.parse(job.scheduledAt);
      if (Number.isFinite(s)) job.scheduledEnd = new Date(s + durMs).toISOString();
    }
  }
  if (patch.scheduledEnd !== undefined) job.scheduledEnd = patch.scheduledEnd;
  if (patch.durationMinutes !== undefined) {
    const mins = Math.max(15, Number(patch.durationMinutes) || 60);
    // Persist the expected duration in its own right (survives on an unscheduled
    // job) AND slide the finish time when the job has a start.
    job.durationMinutes = mins;
    if (job.scheduledAt) {
      const s = Date.parse(job.scheduledAt);
      if (Number.isFinite(s)) job.scheduledEnd = new Date(s + mins * 60000).toISOString();
    }
  }
  // Record the pre-patch schedule for one-tap undo, but only if the schedule
  // genuinely moved (so an unrelated edit — status, note — never overwrites it).
  if (scheduleTouched && !patch.__noSchedSnapshot) {
    const schedAfter = {
      scheduledAt: job.scheduledAt || null,
      scheduledEnd: job.scheduledEnd || null,
      durationMinutes: job.durationMinutes || null,
      engSchedule: job.engSchedule ? JSON.parse(JSON.stringify(job.engSchedule)) : null
    };
    if (JSON.stringify(schedAfter) !== JSON.stringify(schedBefore)) {
      job.prevSchedule = { ...schedBefore, at: now, by: patch.changedBy || "office" };
    }
  }

  if (patch.siteCode !== undefined) job.siteCode = patch.siteCode;
  if (patch.requiresRA !== undefined) job.requiresRA = !!patch.requiresRA;
  if (patch.requiresSignature !== undefined) job.requiresSignature = !!patch.requiresSignature;
  if (patch.requiresPhoto !== undefined) job.requiresPhoto = !!patch.requiresPhoto;
  if (patch.requiresNote !== undefined) job.requiresNote = !!patch.requiresNote;
  if (patch.firestopping !== undefined) job.firestopping = !!patch.firestopping;
  if (patch.auditItems !== undefined) job.auditItems = normAuditItems(patch.auditItems, job);
  if (patch.emTest !== undefined) job.emTest = !!patch.emTest;
  if (patch.emKind !== undefined) job.emKind = patch.emKind === "monthly" ? "monthly" : "yearly";
  if (patch.pat !== undefined) job.pat = !!patch.pat;
  if (patch.emTimer !== undefined) job.emTimer = patch.emTimer || null;   // 3h drain-down countdown
  if (patch.emReturn !== undefined) job.emReturn = patch.emReturn || null; // planned light-check return visit (EM/PAT day optimiser)
  if (patch.elecTest !== undefined) job.elecTest = !!patch.elecTest;
  if (patch.remedials !== undefined) job.remedials = normRemedials(patch.remedials, job);
  if (patch.pumpMaintenance !== undefined) job.pumpMaintenance = !!patch.pumpMaintenance;
  if (patch.pumpStore !== undefined) job.pumpStore = String(patch.pumpStore || "");
  if (patch.investigateOnly !== undefined) job.investigateOnly = !!patch.investigateOnly;
  if (patch.projectId !== undefined) job.projectId = String(patch.projectId || "") || null;
  if (patch.revisitOf !== undefined) job.revisitOf = String(patch.revisitOf || "") || null;
  if (patch.orderNumber !== undefined) job.orderNumber = String(patch.orderNumber || "") || null;
  if (patch.orderValue !== undefined) job.orderValue = (patch.orderValue === null || patch.orderValue === "") ? null : (Number.isFinite(Number(patch.orderValue)) ? Number(patch.orderValue) : job.orderValue ?? null);
  if (patch.clientOrderId !== undefined) job.clientOrderId = String(patch.clientOrderId || "") || null;
  if (patch.visitGroupId !== undefined) job.visitGroupId = String(patch.visitGroupId || "") || null;
  if (patch.visitCount !== undefined) job.visitCount = Number(patch.visitCount) || null;
  if (patch.workArea !== undefined) job.workArea = String(patch.workArea || "") || null;
  if (patch.seriesId !== undefined) job.seriesId = String(patch.seriesId || "") || null;
  if (patch.seriesSkipped !== undefined) job.seriesSkipped = !!patch.seriesSkipped;
  if (patch.fallback !== undefined) job.fallback = !!patch.fallback;
  if (patch.fallbackTemplate !== undefined) job.fallbackTemplate = !!patch.fallbackTemplate;
  // The site can be corrected after creation (test jobs, wrong pick at raise
  // time). All the site details travel together.
  for (const k of ["siteName", "address", "postcode", "telephone", "storeType", "sharepointURL"]) {
    if (patch[k] !== undefined) job[k] = patch[k];
  }
  if (patch.lat !== undefined) job.lat = patch.lat;
  if (patch.lon !== undefined) job.lon = patch.lon;
  if (patch.priority !== undefined && patch.priority) job.priority = patch.priority;
  if (patch.description !== undefined && patch.description) job.description = patch.description;
  if (patch.helpdeskRef !== undefined && patch.helpdeskRef) job.helpdeskRef = patch.helpdeskRef;
  // The reference should read "<ticket number> - <site>". The job id reliably
  // carries that ("28548-Bristol, Ashley Down Road"), so:
  //  • if the id is a real "<number>-<site>" and the ref has lost its number
  //    (just the site, or equals the id), restore the ref FROM the id;
  //  • else, a genuine placeholder (empty / a raw UUID / equals a UUID id) heals
  //    to a clear name (project → number, otherwise the site).
  // NB the old rule "ref === id ⇒ placeholder" was WRONG for these jobs and was
  // stripping the number off the ref on every patch.
  {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const idStr = String(job.id || "");
    const idIsNumSite = /^\d/.test(idStr) && !uuidRe.test(idStr);
    const ref = String(job.helpdeskRef || "");
    if (idIsNumSite && !/^\d/.test(ref)) {
      job.helpdeskRef = idStr;   // restore "<number>-<site>" from the id
    } else if (!ref || uuidRe.test(ref) || (ref === idStr && !idIsNumSite)) {
      const siteNm = String(job.siteName || "").trim(), siteCd = String(job.siteCode || "").trim();
      const healed = siteNm || siteCd;   // site NAME first, for projects too
      if (healed) job.helpdeskRef = healed;
    }
  }
  if (patch.raisedAt !== undefined && patch.raisedAt) job.raisedAt = patch.raisedAt;
  // The SLA target is raised-time + priority window — recompute it whenever
  // either of those is edited, so the countdown always reflects the truth.
  if ((patch.priority !== undefined && patch.priority) || (patch.raisedAt !== undefined && patch.raisedAt)) {
    const cfg = await getConfig(env, tenantId);
    job.targetAt = computeSlaTarget(job.raisedAt || now, job.priority, cfg);
  }
  // Projects never carry a priority level or an SLA target, for any user.
  if (jobIsProject(job) || job.college) { job.priority = ""; job.targetAt = null; }
  if (patch.quote !== undefined) job.quote = patch.quote;   // quote pack
  if (patch.riskAssessment !== undefined) {
    job.riskAssessment = patch.riskAssessment;  // pre-start RA
    // A completed, safe-to-proceed risk assessment SUPERSEDES any open "can't
    // proceed safely" hold on the SAME job. Without this, an engineer who taps
    // "⚠ I can't proceed safely — tell the office" (raising an raBlock) and then
    // actually completes the RA as safe leaves a stale raBlock state:"open" — which
    // the cross-job guard reads as a live safety flag and strands them (Lionel:
    // REM0197 6 Nov, then CHAP-260730124 24 Nov — both a clean safe RA sitting
    // under an open hold). The RA is the source of truth: if it declares it safe to
    // proceed, there is no safety hold to wait on.
    const _ra = patch.riskAssessment;
    const _raSafe = _ra && typeof _ra === "object" &&
      (_ra.skipped === true || _ra.safe === true || (_ra.declarations && _ra.declarations.safeToProceed === true));
    if (_raSafe && job.raBlock && job.raBlock.state === "open") {
      job.raBlock = Object.assign({}, job.raBlock, {
        state: "resolved", resolvedBy: patch.changedBy || "system", resolvedAt: now,
        resolveNote: "Auto-cleared: the risk assessment was completed and declared safe to proceed"
      });
      job.statusHistory ||= [];
      job.statusHistory.push({ status: "Safety flag resolved", at: now, by: patch.changedBy || "system" });
    }
  }
  if (patch.hold !== undefined) job.hold = patch.hold;      // on-hold pack (reason / needs / resume)
  if (patch.order !== undefined) job.order = patch.order;   // parts-order pack
  if (patch.travelStartMileage !== undefined) job.travelStartMileage = patch.travelStartMileage;  // per-job mileage

  if (patch.status && patch.__engActor && isMultiEng(job)) {
    // An engineer changed THEIR status on a shared (multi-engineer) job: record it
    // in their own slice and roll the board status up. Everything else stays shared.
    const catNames = (await getCategories(env, tenantId)).map(c => c.name);
    const s = normalizeStatus(patch.status, catNames);
    job.engStatus = job.engStatus || {};
    const prev = job.engStatus[patch.__engActor] && job.engStatus[patch.__engActor].status;
    if (s !== prev) {
      job.engStatus[patch.__engActor] = { status: s, at: now, by: patch.changedBy || patch.__engActor };
      const entry = { status: s, at: now, by: patch.changedBy || "system", eng: patch.__engActor };
      if (patch.gps) entry.gps = String(patch.gps).slice(0, 40);
      job.statusHistory.push(entry);
    }
    // A PAIR (someone set to work with this engineer, or the engineer they work
    // with — job.mateOf) moves as one: whichever of them taps, the other's side
    // follows, so the job is never left half-finished by the one who didn't tap.
    for (const p of pairPartners(job, patch.__engActor)) {
      const cur = job.engStatus[p] && job.engStatus[p].status;
      if (cur === s) continue;
      job.engStatus[p] = { status: s, at: now, by: patch.changedBy || patch.__engActor, pair: true };
      job.statusHistory.push({ status: s, at: now, by: patch.changedBy || "system", eng: p, pair: patch.__engActor });
    }
    const wasCancelled = isCancelledStatus(job.status);
    job.status = rollupStatus(job);
    if (String(job.status).toLowerCase() === "closed jobs" && !job.closedAt) job.closedAt = now;
    if (isCancelledStatus(job.status) && !wasCancelled) stampCancelled(job, { by: patch.changedBy || patch.__engActor, reason: patch.cancelReason, source: "office", at: now });
    else if (!isCancelledStatus(job.status) && wasCancelled) clearCancelled(job);
  } else if (patch.status) {
    const catNames = (await getCategories(env, tenantId)).map(c => c.name);
    const s = normalizeStatus(patch.status, catNames);
    if (s !== job.status) {
      job.status = s;
      // Snapshot the engineer's location at the moment of every status change
      // (captured on-device, so it's present even when the change was made
      // offline and replayed later). `gps` = "lat,lon".
      const entry = { status: s, at: now, by: patch.changedBy || "system" };
      if (patch.gps) entry.gps = String(patch.gps).slice(0, 40);
      job.statusHistory.push(entry);
      if (s === "Closed Jobs" && !job.closedAt) job.closedAt = now;
      if (isCancelledStatus(s)) stampCancelled(job, { by: patch.changedBy || "office", reason: patch.cancelReason, source: patch.cancelSource || "office", at: now });
      else if (job.cancelledAt) clearCancelled(job);
    } else if (isCancelledStatus(s) && patch.cancelReason !== undefined && !job.cancelReason) {
      job.cancelReason = String(patch.cancelReason || "").slice(0, 500);   // reason added after the fact
    }
    // Office override on a multi-engineer job: keep every engineer's slice in step
    // so the board rollup matches what the office set.
    if (isMultiEng(job) && job.engStatus) {
      for (const e of assignedList(job).map(normId)) job.engStatus[e] = { status: job.status, at: now, by: patch.changedBy || "office" };
    }
  } else if (!hadEngineers && assignedList(job).length && (job.status === "Pending" || job.status === "Co-op Pending")) {
    // Sending a job to someone IS scheduling it — flip Pending / Co-op Pending → Scheduled.
    job.status = "Scheduled";
    job.statusHistory.push({ status: "Scheduled", at: now, by: patch.changedBy || "system" });
  }
  // An ALLOCATED job is never "Pending" / "Co-op Pending". The editor always
  // re-sends the current status, so assigning someone via the editor takes the
  // explicit-status branch above and skips the flip — catch it here: an assigned
  // job left in a pending bucket is promoted to Scheduled (idempotent).
  if (assignedList(job).length && /^(?:co-op )?pending$/i.test(String(job.status))) {
    job.status = "Scheduled";
    if (!(job.statusHistory || []).some(h => h.status === "Scheduled" && h.at === now))
      (job.statusHistory ||= []).push({ status: "Scheduled", at: now, by: patch.changedBy || "system" });
  }
  if (patch.note) {
    job.events.push({ at: now, by: patch.changedBy || "system", type: "note", note: patch.note });
  }

  // Office "hide from the client view" toggle (only reaches here from an admin —
  // it's not in the non-admin field whitelist).
  if (patch.hiddenFromClient !== undefined) job.hiddenFromClient = !!patch.hiddenFromClient;

  job.updatedAt = now;
  await saveJob(env, tenantId, job);
  // Customer status-change email (branded; Scheduled carries the reschedule
  // button). Fire-and-forget — never blocks or breaks the status change.
  if (job.status !== prevStatus && ctx && ctx.waitUntil) {
    try { ctx.waitUntil(onStatusTransition(env, tenantId, job, prevStatus, job.status)); } catch {}
  }
  return job;
}

/* ================= MULTI-ENGINEER SPLIT =================
   A job worked by 2+ engineers becomes one INDEPENDENT job PER engineer, so each
   runs their own day: separate status, risk assessment, photos, signature and
   completion. Siblings share a base reference with an -A/-B/… suffix and a
   `groupId`. Called ONLY from the office create / scheduler / edit paths — NEVER
   the Zapier inbound intake (which is always single-engineer). Add-only and
   idempotent: re-saving fills in engineers that don't yet have a job; it never
   deletes a sibling (an engineer is dropped by deleting their own job). */
function groupBaseRef(ref) { return String(ref || "").replace(/-[A-Z]$/, ""); }
function nextGroupLetter(used) {
  for (let i = 0; i < 26; i++) { const L = String.fromCharCode(65 + i); if (!used.has(L)) return L; }
  return "Z";
}
async function splitJobByEngineers(env, tenantId, primary, changedBy, ctx) {
  const engineers = assignedList(primary);
  if (engineers.length < 2) return primary;   // nothing to split — no-op

  const now = new Date().toISOString();
  const groupId = primary.groupId || primary.id;
  const base = groupBaseRef(primary.helpdeskRef || primary.id);

  // Existing group members (the primary + any siblings already created), so a
  // re-save only ADDS the engineers who don't yet have a job.
  const all = await listJobs(env, tenantId);
  const members = all.filter(j => (j.groupId && j.groupId === groupId) || j.id === primary.id);
  const byEng = new Map();               // normId(engineer) -> existing job
  const usedLetters = new Set();
  for (const j of members) {
    const e = assignedList(j)[0];
    if (e) byEng.set(normId(e), j);
    if (j.groupLabel) usedLetters.add(j.groupLabel);
  }

  // The primary becomes engineer[0]'s own job.
  const first = engineers[0];
  primary.assignedEngineers = [first];
  primary.assignedTo = first;
  primary.groupId = groupId;
  primary.groupRef = base;
  if (!primary.groupLabel) { primary.groupLabel = nextGroupLetter(usedLetters); usedLetters.add(primary.groupLabel); }
  primary.helpdeskRef = `${base}-${primary.groupLabel}`;
  primary.updatedAt = now;
  await saveJob(env, tenantId, primary);
  byEng.set(normId(first), primary);

  // Each additional engineer gets their own independent job (created once).
  const created = [];
  for (let i = 1; i < engineers.length; i++) {
    const eng = engineers[i];
    if (byEng.has(normId(eng))) continue;      // already has a job in this group
    const letter = nextGroupLetter(usedLetters); usedLetters.add(letter);
    const sib = {
      ...primary,
      id: crypto.randomUUID(),
      helpdeskRef: `${base}-${letter}`,
      groupId, groupRef: base, groupLabel: letter,
      assignedEngineers: [eng], assignedTo: eng,
      // Fresh per-engineer state — this engineer starts their own day.
      status: "Scheduled",
      riskAssessment: undefined, signature: undefined, quote: undefined,
      hold: undefined, order: undefined, raBlock: undefined, travelStartMileage: undefined,
      releaseNotified: false,
      events: [],
      statusHistory: [{ status: "Scheduled", at: now, by: changedBy || "system" }],
      closedAt: null,
      createdAt: now, updatedAt: now
    };
    await saveJob(env, tenantId, sib);
    byEng.set(normId(eng), sib);
    created.push(sib);
  }

  // Announce each newly-created sibling to its own engineer (respecting release).
  if (ctx && created.length) {
    for (const sib of created) ctx.waitUntil(reconcileRelease(env, tenantId, sib).catch(() => {}));
  }
  return primary;
}

/* ================= SITE FOLDER ================= */

// Site numbers arrive as "42", "0042" or "SR00042" — compare on the number.
function digitsOf(s) { const m = String(s || "").match(/(\d+)/); return m ? String(Number(m[1])) : ""; }
// A genuine STORE code (Co-op/retail store number) — used to match a site to its
// live jobs and imported Co-op archive history. ONLY a pure-numeric site number
// has one; projects ("P0002"), house-number names etc. return "" so they never
// pull an unrelated store's jobs/photos. Number()-normalised to meet
// archiveSiteCode() ("0148"->"148").
function storeCodeOf(s) { const t = String(s || "").trim(); return /^\d+$/.test(t) ? String(Number(t)) : ""; }
// A stable per-site KEY for R2 site storage (documents + uploaded site photos).
// Numeric store numbers keep their normalised key (back-compat with existing
// uploads); non-numeric sites (projects) get their OWN namespace instead of
// colliding on a stripped digit.
function siteKeyOf(s) { const t = String(s || "").trim(); return t ? (/^\d+$/.test(t) ? String(Number(t)) : t.toUpperCase().replace(/[^A-Z0-9]/g, "")) : ""; }
function siteMatches(job, code, nameLower) {
  const jc = storeCodeOf(job.siteCode);
  if (code && jc && jc === code) return true;
  if (!jc && nameLower && (job.siteName || "").trim().toLowerCase() === nameLower) return true;
  return false;
}
// Remove financial fields from an imported archive record for non-admins — by
// key (cost/price/invoice/value/…) or by any value carrying a currency symbol.
const MONEY_KEY = /(cost|price|invoic|value|total|charge|amount|labour|material|profit|margin|\bvat\b|\brate\b|paid|payable|sell|nett|\bnet\b|gross|quote|\bfee\b|balance|deposit|revenue|turnover|expense|£|\$)/i;
function stripFinancial(d) {
  const out = {};
  for (const [k, v] of Object.entries(d || {})) {
    if (MONEY_KEY.test(k)) continue;
    if (v != null && typeof v !== "object" && /[£$€]/.test(String(v))) continue;
    out[k] = v;
  }
  return out;
}
function siteJobSummary(j) {
  const events = Array.isArray(j.events) ? j.events : [];
  const lastNote = [...events].reverse().find(e => e.note);
  return {
    id: j.id, ref: j.helpdeskRef || j.id, description: j.description || "",
    status: j.status || "Pending", priority: j.priority || "",
    date: j.closedAt || j.scheduledAt || j.raisedAt || null,
    raisedAt: j.raisedAt || null, closedAt: j.closedAt || null,
    engineers: (Array.isArray(j.assignedEngineers) && j.assignedEngineers.length) ? j.assignedEngineers : (j.assignedTo ? [j.assignedTo] : []),
    lastNote: lastNote ? lastNote.note : "",
    signedBy: (j.signature && j.signature.signedBy) || ""
  };
}
async function userPerms(env, tenantId, sess) {
  const username = sess && sess.user && sess.user.username;
  if (!username) return new Set();
  const db = tenantDB(env, tenantId);
  const { results } = await db.prepare(
    "SELECT permission FROM user_permissions WHERE tenant_id = ? AND username = ? AND value = 1"
  ).bind(tenantId, username).all();
  return new Set((results || []).map(r => r.permission));
}
// Who is sent the whole job board: Full Access, office staff, or an SLA admin who
// is not a field engineer. Everyone else gets only their own released jobs.
export async function canSeeBoard(env, tenantId, sess) {
  if (!sess || !sess.user) return false;
  if (await canSeeMoney(env, tenantId, sess.user.username)) return true;
  let st = "";
  try { const pr = sess.user.profile; st = String(((typeof pr === "string" ? JSON.parse(pr || "{}") : (pr || {})) || {}).staffType || "").toLowerCase(); } catch {}
  if (st === "field" || st === "client") return false;
  return (await userPerms(env, tenantId, sess)).has("SLAAdmin");
}
async function isSlaAdmin(env, tenantId, sess) {
  const set = await userPerms(env, tenantId, sess);
  return set.has("FullAccess") || set.has("SLAAdmin");
}
async function isFullAccess(env, tenantId, sess) {
  return (await userPerms(env, tenantId, sess)).has("FullAccess");
}

/* ═══════════════ Route optimisation (per-engineer efficient day) ═══════════════
   Maps for the facts (driving times + miles), Claude for the judgement (timed
   jobs, "do this last", priorities). The client sends the engineer's jobs for a
   day WITH resolved coordinates (it already geocodes postcodes for the map); the
   worker resolves the engineer's HOME from their profile, builds the matrix,
   solves a baseline, lets the AI re-order for anomalies, then returns a timeline
   of offsets + a day summary. Times are returned as minutes-from-start so the
   client owns the local wall-clock conversion. */
function haversineMi(a, b) {
  const R = 3958.8, toR = x => x * Math.PI / 180;
  const dLat = toR(b[0] - a[0]), dLng = toR(b[1] - a[1]);
  const la1 = toR(a[0]), la2 = toR(b[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
async function geocodePcServer(pc) {
  const clean = String(pc || "").toUpperCase().replace(/\s+/g, "").trim();
  if (!clean) return null;
  try {
    const res = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(clean),
      { cf: { cacheTtl: 2592000, cacheEverything: true } });
    if (!res.ok) return null;
    const d = await res.json();
    const r = d && d.result;
    if (r && isFinite(r.latitude)) return [Number(r.latitude), Number(r.longitude)];
  } catch { }
  return null;
}
/* ── Same-site + nearby OPEN jobs (allocation-time "whilst you're here" pop-up) ──
   Same-site = same normalised site code (project-safe via siteKeyOf). Nearby =
   straight-line miles from the target job's site to other open jobs' sites,
   within a radius (app_config `sla:nearbyRadius`, default 5). Coords come from a
   job's stored lat/lon else a bulk postcodes.io geocode (edge-cached). */
const NEARBY_FINISHED = new Set(["Complete", "Closed Jobs", "Invoiced", "Cancelled"]);
const isOpenJobStatus = s => !NEARBY_FINISHED.has(String(s || ""));
async function getNearbyRadius(env, tenantId) {
  try {
    const db = tenantDB(env, tenantId);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='sla:nearbyRadius'").bind(tenantId).first();
    const n = Number(row && row.value);
    return isFinite(n) && n > 0 ? n : 5;
  } catch { return 5; }
}
async function geocodePcBulk(pcs) {
  const clean = [...new Set(pcs.map(p => String(p || "").toUpperCase().replace(/\s+/g, "").trim()).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < clean.length; i += 100) {
    const batch = clean.slice(i, i + 100);
    try {
      const res = await fetch("https://api.postcodes.io/postcodes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ postcodes: batch }), cf: { cacheTtl: 2592000, cacheEverything: true } });
      const d = await res.json();
      (d.result || []).forEach(r => { const q = String(r.query || "").toUpperCase().replace(/\s+/g, ""); if (r.result && isFinite(r.result.latitude)) out.set(q, [Number(r.result.latitude), Number(r.result.longitude)]); });
    } catch { }
  }
  return out;
}
function jobStoredCoord(j) { const lat = Number(j.lat), lng = Number(j.lon); return (isFinite(lat) && isFinite(lng) && (lat || lng)) ? [lat, lng] : null; }
async function jobCoordServer(env, job) {
  const c = jobStoredCoord(job); if (c) return c;
  const pc = String(job.postcode || "").trim();
  if (pc) { const g = await geocodePcServer(pc); if (g) return g; }
  return null;
}
const nearbyLite = j => ({ id: j.id, ref: j.helpdeskRef || j.siteName || j.siteCode || j.id, site: j.siteName || j.siteCode || "", siteCode: j.siteCode || "", status: j.status || "", priority: j.priority || "", scheduledAt: j.scheduledAt || null, assignedEngineers: assignedList(j) });
async function nearbyForJob(env, tenantId, jobId, engineer, radius) {
  const target = await getJob(env, tenantId, jobId);
  if (!target) return { ok: false, error: "job not found" };
  const eng = normId(engineer || "");
  const tKey = siteKeyOf(target.siteCode);
  const all = (await listJobs(env, tenantId)).filter(j => j.id !== jobId && isOpenJobStatus(j.status) && !j.college);
  const notTheirs = j => !eng || !assignedList(j).some(a => normId(a) === eng);
  const sameSite = all.filter(j => tKey && siteKeyOf(j.siteCode) === tKey && notTheirs(j)).map(nearbyLite);
  const sameIds = new Set(sameSite.map(s => s.id));
  let nearby = [];
  const tc = await jobCoordServer(env, target);
  if (tc) {
    const cand = all.filter(j => !sameIds.has(j.id) && !(tKey && siteKeyOf(j.siteCode) === tKey) && notTheirs(j));
    const map = new Map(); const needPc = [];
    for (const j of cand) { const c = jobStoredCoord(j); if (c) map.set(j.id, c); else { const pc = String(j.postcode || "").toUpperCase().replace(/\s+/g, "").trim(); if (pc) needPc.push([j.id, pc]); } }
    if (needPc.length) { const geo = await geocodePcBulk(needPc.map(x => x[1])); for (const [id, pc] of needPc) { const cc = geo.get(pc); if (cc) map.set(id, cc); } }
    for (const j of cand) { const c = map.get(j.id); if (!c) continue; const mi = haversineMi(tc, c); if (mi <= radius) nearby.push({ ...nearbyLite(j), miles: Math.round(mi * 10) / 10 }); }
    nearby.sort((a, b) => a.miles - b.miles);
    nearby = nearby.slice(0, 12);
  }
  return { ok: true, radius, targetSite: target.siteName || target.siteCode || "", hasCoords: !!tc, sameSite, nearby };
}

async function engineerHome(env, tenantId, username) {
  const db = tenantDB(env, tenantId);
  let row = null;
  try { row = await db.prepare("SELECT profile FROM users WHERE tenant_id=? AND username=?").bind(tenantId, username).first(); } catch { }
  let prof = {}; try { prof = JSON.parse(row?.profile || "{}") || {}; } catch { }
  const lat = Number(prof.homeLat), lng = Number(prof.homeLng ?? prof.homeLon);
  if (isFinite(lat) && isFinite(lng) && (lat || lng)) return { coord: [lat, lng], postcode: prof.homePostcode || "" };
  const pc = String(prof.homePostcode || "").trim();
  if (pc) { const g = await geocodePcServer(pc); if (g) return { coord: g, postcode: pc }; }
  return null;
}
// Full driving-time + distance matrix over an array of [lat,lng] points. Google
// FREE real road-time matrix via OSRM (OpenStreetMap routing — no API key, no
// cost). One request returns an N×N duration matrix. Public server allows ~100
// coordinates per request; returns null on any problem so callers fall back.
async function osrmTable(pts) {
  if (!pts || pts.length < 2 || pts.length > 100) return null;
  const coords = pts.map(p => `${p[1]},${p[0]}`).join(";");   // OSRM wants lng,lat
  try {
    const res = await fetch(`https://router.project-osrm.org/table/v1/driving/${coords}?annotations=duration`, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.code !== "Ok" || !Array.isArray(data.durations)) return null;
    const mins = data.durations.map(row => row.map(s => (s == null ? 0 : Math.max(1, Math.round(s / 60)))));
    return { mins, source: "osrm" };
  } catch { return null; }
}
// Free real times (OSRM) when they fit one request, else a haversine estimate.
async function roadMatrix(pts) {
  const osrm = await osrmTable(pts);
  if (osrm) return osrm;
  const n = pts.length, mins = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) mins[i][j] = Math.max(1, Math.round(haversineMi(pts[i], pts[j]) * 1.25 / 30 * 60));
  return { mins, source: "estimate" };
}

// Distance Matrix (chunked to the 100-element-per-request cap); on any failure /
// no key, a haversine × 1.25 road-factor estimate at ~30 mph.
async function driveMatrix(env, pts) {
  const n = pts.length;
  const mins = Array.from({ length: n }, () => Array(n).fill(0));
  const miles = Array.from({ length: n }, () => Array(n).fill(0));
  const estPair = (i, j) => { const mi = haversineMi(pts[i], pts[j]) * 1.25; miles[i][j] = Math.round(mi * 10) / 10; mins[i][j] = Math.max(1, Math.round(mi / 30 * 60)); };
  const fallback = () => { for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) estPair(i, j); return { mins, miles, source: "estimate" }; };
  const key = env.GOOGLE_MAPS_KEY || "";
  if (!key) return fallback();
  try {
    const latlng = pts.map(p => p[0] + "," + p[1]);
    const per = Math.max(1, Math.floor(100 / n));   // origins per request so origins×dests ≤ 100
    let anyOk = false;
    for (let o = 0; o < n; o += per) {
      const originsIdx = [];
      for (let k = o; k < Math.min(o + per, n); k++) originsIdx.push(k);
      const url = "https://maps.googleapis.com/maps/api/distancematrix/json"
        + "?origins=" + encodeURIComponent(originsIdx.map(i => latlng[i]).join("|"))
        + "&destinations=" + encodeURIComponent(latlng.join("|"))
        + "&mode=driving&units=imperial&key=" + encodeURIComponent(key);
      const res = await fetch(url);
      const data = await res.json();
      if (data.status !== "OK") { for (const i of originsIdx) for (let j = 0; j < n; j++) if (i !== j) estPair(i, j); continue; }
      (data.rows || []).forEach((row, ri) => {
        const i = originsIdx[ri];
        (row.elements || []).forEach((el, j) => {
          if (i === j) return;
          if (el && el.status === "OK") { miles[i][j] = Math.round((el.distance.value / 1609.344) * 10) / 10; mins[i][j] = Math.max(1, Math.round(el.duration.value / 60)); anyOk = true; }
          else estPair(i, j);
        });
      });
    }
    return { mins, miles, source: anyOk ? "google" : "estimate" };
  } catch { return fallback(); }
}
// ── Day blocks (e.g. a dentist/doctor appointment) — a reserved window on an
// engineer's day that nothing gets scheduled into, with a note for the office.
// Stored per tenant in app_config `sla:blocks:<tid>`.
const SLA_BLOCKS_KEY = tid => `sla:blocks:${tid}`;
function hhmmMin(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "")); return m ? (Number(m[1]) * 60 + Number(m[2])) : null; }
async function getSlaBlocks(env, tid) {
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, SLA_BLOCKS_KEY(tid)).first();
    const arr = row ? JSON.parse(row.value) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
async function saveSlaBlocks(env, tid, arr) {
  await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, SLA_BLOCKS_KEY(tid), JSON.stringify(arr)).run();
}
// Weekday (0=Sun..6=Sat) of a YYYY-MM-DD date at noon UTC (timezone-stable).
function ymdDow(date) { try { return new Date(date + "T12:00:00Z").getUTCDay(); } catch { return -1; } }
// Expand the stored blocks into concrete occurrences on ONE date. A one-off block
// matches b.date===date; a weekly REPEATING block (b.repeat={dow,until}) occurs on
// every matching weekday from its start date to `until` (inclusive; open-ended if
// until is blank). Occurrences keep the base id so deleting removes the whole series.
function blocksOnDate(list, date) {
  if (!date) return [];
  const dow = ymdDow(date);
  const out = [];
  for (const b of (Array.isArray(list) ? list : [])) {
    if (!b) continue;
    const rep = b.repeat;
    if (rep && rep.dow != null) {
      const skipped = Array.isArray(rep.skip) && rep.skip.includes(date);
      if (Number(rep.dow) === dow && date >= (b.date || "") && (!rep.until || date <= rep.until) && !skipped) out.push({ ...b, date, recurring: true });
    } else if ((b.date || "") === date) {
      out.push({ ...b, recurring: false });
    }
  }
  return out;
}
// Turn a list of {start,end} HH:MM blocks into {s,e} minute-offsets from dayStart,
// clamped to the working day, dropped if entirely before it, sorted by start.
function blockOffsets(blocks, dayStartMin) {
  return (Array.isArray(blocks) ? blocks : [])
    .map(b => ({ s: (hhmmMin(b.start) ?? 0) - dayStartMin, e: (hhmmMin(b.end) ?? 0) - dayStartMin, note: b.note || "" }))
    .filter(b => b.e > 0 && b.e > b.s)
    .map(b => ({ s: Math.max(0, b.s), e: b.e, note: b.note }))
    .sort((a, b) => a.s - b.s);
}
// Push an arrival so a job's on-site window [arrival, arrival+duration) never
// overlaps a reserved block; returns the (possibly later) arrival offset.
function avoidBlocks(arrival, duration, blocks) {
  if (!blocks || !blocks.length) return arrival;
  let a = arrival, moved = true, guard = 0;
  while (moved && guard++ < 20) {
    moved = false;
    for (const b of blocks) { if (a < b.e && (a + duration) > b.s) { a = b.e; moved = true; } }
  }
  return a;
}
// Blocked minutes that fall inside a working window of `capMin` from dayStart —
// used to shrink an engineer's day capacity when they have appointments.
function blockedMinutesInCap(blocks, capMin) {
  let sum = 0;
  for (const b of (blocks || [])) { const s = Math.max(0, b.s), e = Math.min(capMin, b.e); if (e > s) sum += e - s; }
  return sum;
}

// Nearest-neighbour then 2-opt over a driving-time matrix. Point 0 is home; the
// tour is a round trip home→…→home. Returns the job point indices (1..N) in order.
function solveRoute(cost) {
  const n = cost.length;
  const jobIdx = []; for (let i = 1; i < n; i++) jobIdx.push(i);
  if (jobIdx.length <= 1) return jobIdx;
  const unv = new Set(jobIdx); const order = []; let cur = 0;
  while (unv.size) { let best = null, bd = Infinity; for (const j of unv) if (cost[cur][j] < bd) { bd = cost[cur][j]; best = j; } order.push(best); unv.delete(best); cur = best; }
  const tourCost = seq => { let c = cost[0][seq[0]]; for (let i = 0; i < seq.length - 1; i++) c += cost[seq[i]][seq[i + 1]]; return c + cost[seq[seq.length - 1]][0]; };
  let best = order.slice(), bestC = tourCost(best), improved = true, guard = 0;
  while (improved && guard++ < 60) {
    improved = false;
    for (let i = 0; i < best.length - 1; i++) for (let k = i + 1; k < best.length; k++) {
      const cand = best.slice(0, i).concat(best.slice(i, k + 1).reverse(), best.slice(k + 1));
      const c = tourCost(cand);
      if (c + 1e-9 < bestC) { best = cand; bestC = c; improved = true; }
    }
  }
  return best;
}
async function anthropicRouteOrder(env, { jobs, matrixMins, dayStart, notes, baseSeq }) {
  const key = env.ANTHROPIC_API_KEY;
  const model = env.ANTHROPIC_MODEL || "claude-sonnet-5";
  const N = jobs.length;
  const lines = jobs.map((j, i) => `${i + 1}. ${j.ref}${j.site && j.site !== j.ref ? " (" + j.site + ")" : ""} — ${j.durationMin} min on site${j.priority ? ", " + j.priority : ""}`);
  const hdr = "    " + Array.from({ length: N + 1 }, (_, k) => (k === 0 ? "H" : String(k)).padStart(4)).join("");
  const rows = [];
  for (let i = 0; i <= N; i++) rows.push((i === 0 ? "H" : String(i)).padStart(3) + " " + Array.from({ length: N + 1 }, (_, j) => String(matrixMins[i][j]).padStart(4)).join(""));
  const schema = {
    type: "object", properties: {
      order: { type: "array", items: { type: "integer" }, description: `Every job number (1..${N}), each exactly once, in visiting order.` },
      reasoning: { type: "string", description: "One or two short sentences on the order chosen." },
      notes: { type: "string", description: "Any instruction you could NOT honour, else empty." }
    }, required: ["order"]
  };
  const system = "You are a routing assistant for a UK field-service engineer. Order the jobs to minimise total driving time for a round trip that starts and ends at the engineer's home (point H), UNLESS an office instruction requires otherwise. Strictly honour any fixed times, sequencing or priorities the office typed, even at the cost of extra driving. Return every job number exactly once.";
  const userContent =
    `Day starts at ${dayStart} from home (H).\n\nJobs:\n${lines.join("\n")}\n\n` +
    `Driving time between points (minutes; H = home, columns and rows are point numbers):\n${hdr}\n${rows.join("\n")}\n\n` +
    `Shortest-driving baseline order (job numbers): ${baseSeq.join(" → ")}\n\n` +
    (notes.trim() ? `Office instructions (these OVERRIDE pure efficiency):\n${notes.trim()}\n\n` : "") +
    `Return the visiting order as job numbers.`;
  let resp;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: 1500, system, tools: [{ name: "set_route", description: "Return the route.", input_schema: schema }], tool_choice: { type: "tool", name: "set_route" }, messages: [{ role: "user", content: userContent }] }),
    });
  } catch { return { ok: false, error: "Couldn't reach the AI to apply your notes — used shortest-driving order." }; }
  if (!resp.ok) {
    let detail = ""; try { const j = await resp.json(); detail = j?.error?.message || ""; } catch { }
    if (resp.status === 401 || resp.status === 403) return { ok: false, error: "The AI key was rejected — used shortest-driving order." };
    if (resp.status === 404 && /model/i.test(detail)) return { ok: false, error: `The AI model "${model}" isn't available on this key — used shortest-driving order.` };
    return { ok: false, error: "The AI service errored — used shortest-driving order." + (detail ? " (" + detail + ")" : "") };
  }
  let payload; try { payload = await resp.json(); } catch { return { ok: false, error: "AI gave an unreadable reply — used shortest-driving order." }; }
  const block = Array.isArray(payload.content) ? payload.content.find(c => c.type === "tool_use" && c.name === "set_route") : null;
  if (!block?.input?.order) return { ok: false, error: "AI didn't return an order — used shortest-driving order." };
  return { ok: true, order: block.input.order, reasoning: block.input.reasoning || "", notes: block.input.notes || "" };
}
async function optimiseEngineerRoute(env, tenantId, body) {
  const engineer = String(body.engineer || "").trim();
  const date = String(body.date || "").slice(0, 10);
  const dayStart = /^\d{1,2}:\d{2}$/.test(body.dayStart || "") ? body.dayStart : "08:00";
  const lunchMinutes = Math.max(0, Math.min(120, Math.round(Number(body.lunchMinutes)) || 0));
  const notes = String(body.notes || "").slice(0, 2000);
  const useAI = body.useAI !== false;
  const inJobs = Array.isArray(body.jobs) ? body.jobs : [];
  const warnings = [];

  if (!engineer) return { ok: false, error: "No engineer given." };
  // Reserved blocks (appointments) for this engineer on this day — the route is
  // laid out to work around them (loaded server-side, authoritative).
  let blkOffsets = [];
  try {
    const mine = blocksOnDate(await getSlaBlocks(env, tenantId), date).filter(b => normId(b.username) === normId(engineer));
    blkOffsets = blockOffsets(mine, hhmmMin(dayStart) || 0);
  } catch {}
  const home = await engineerHome(env, tenantId, engineer);
  if (!home) return { ok: false, needsHome: true, error: "No home location saved for this engineer. Add a home postcode in Users Admin so the round-trip route can be worked out." };

  // Keep only jobs we can place; warn about the rest (they stay put).
  const jobs = [];
  for (const j of inJobs) {
    const lat = Number(j.lat), lng = Number(j.lng ?? j.lon);
    let coord = (isFinite(lat) && isFinite(lng) && (lat || lng)) ? [lat, lng] : null;
    if (!coord && j.postcode) { const g = await geocodePcServer(j.postcode); if (g) coord = g; }
    if (!coord) { warnings.push(`${j.ref || j.site || "A job"} has no map location — left where it is.`); continue; }
    jobs.push({
      id: String(j.id), ref: String(j.ref || j.site || j.id), site: String(j.site || ""),
      priority: String(j.priority || ""), durationMin: Math.max(15, Math.round(Number(j.durationMinutes)) || 60), coord
    });
  }
  if (jobs.length < 2) return { ok: false, error: "Need at least two locatable jobs on this day to optimise a route.", warnings };

  const pts = [home.coord, ...jobs.map(j => j.coord)];
  const M = await driveMatrix(env, pts);
  const baseSeq = solveRoute(M.mins);
  let order = baseSeq, aiUsed = false, aiReason = "";

  if (useAI && env.ANTHROPIC_API_KEY) {
    const ai = await anthropicRouteOrder(env, { jobs, matrixMins: M.mins, dayStart, notes, baseSeq });
    if (ai.ok) {
      const seq = ai.order.map(Number).filter(nn => nn >= 1 && nn <= jobs.length);
      const uniq = [...new Set(seq)];
      if (uniq.length === jobs.length) { order = uniq; aiUsed = true; aiReason = ai.reasoning || ""; if (ai.notes) warnings.push(ai.notes); }
      else warnings.push("The AI order was incomplete, so the shortest-driving order was used instead.");
    } else if (ai.error) warnings.push(ai.error);
  } else if (useAI && !env.ANTHROPIC_API_KEY) {
    warnings.push("AI ordering is off (no ANTHROPIC_API_KEY) — ordered by shortest driving only; timed-job notes weren't applied.");
  }

  // Timeline: offsets in minutes from the day start; the client converts to wall
  // clock. cur = current point (0 = home).
  const [sh, sm] = dayStart.split(":").map(Number);
  const lunchTargetOffset = Math.max(0, (13 * 60) - (sh * 60 + sm));   // aim lunch ~13:00
  const legs = [];
  let cur = 0, t = 0, driveMins = 0, driveMiles = 0, siteMins = 0;
  for (const p of order) {
    const dMin = M.mins[cur][p], dMi = M.miles[cur][p];
    driveMins += dMin; driveMiles += dMi;
    const j = jobs[p - 1];
    // Don't let the on-site window fall inside a reserved block — push past it.
    const arrival = avoidBlocks(t + dMin, j.durationMin, blkOffsets);
    legs.push({ jobId: j.id, ref: j.ref, site: j.site, priority: j.priority, driveMins: dMin, driveMiles: Math.round(dMi * 10) / 10, arrivalOffset: arrival, durationMin: j.durationMin });
    siteMins += j.durationMin;
    t = arrival + j.durationMin;
    cur = p;
  }
  const homeMin = M.mins[cur][0], homeMi = M.miles[cur][0];
  driveMins += homeMin; driveMiles += homeMi;

  // Fixed lunch allowance, inserted before the first job arriving after ~13:00
  // (else after the last job). Everything from there shifts by the break.
  let lunch = null;
  if (lunchMinutes > 0) {
    let idx = legs.findIndex(l => l.arrivalOffset >= lunchTargetOffset);
    if (idx === -1) idx = legs.length;
    const at = idx < legs.length ? legs[idx].arrivalOffset : t;
    lunch = { offset: at, minutes: lunchMinutes, beforeJobId: idx < legs.length ? legs[idx].jobId : null };
    for (let i = idx; i < legs.length; i++) legs[i].arrivalOffset += lunchMinutes;
    t += lunchMinutes;
  }

  const endOffset = t + homeMin;
  return {
    ok: true, engineer, date, dayStart, aiUsed, aiReason, matrixSource: M.source,
    home: { postcode: home.postcode }, legs, lunch,
    blocks: blkOffsets.map(b => ({ offset: b.s, endOffset: b.e, minutes: b.e - b.s, note: b.note })),
    summary: {
      jobs: jobs.length, driveMins: Math.round(driveMins), driveMiles: Math.round(driveMiles * 10) / 10,
      siteMins: Math.round(siteMins), lunchMins: lunchMinutes, dayLengthMins: Math.round(endOffset),
      homeDriveMins: homeMin, homeDriveMiles: Math.round(homeMi * 10) / 10, source: M.source
    },
    warnings
  };
}

/* EM/PAT day optimiser (see the /sla/em-optimize route comment). Each 3-hour EM
   site is worked TWICE — a START visit (flick the lights onto battery + optionally
   the 45-min PAT) and a RETURN visit (the 15-min light check, no sooner than 3h
   after the flick). The ~2¾-hour drain-down at one site is filled with START
   visits at OTHER sites. The optimiser picks per site whether the PAT runs up
   front or on the return, trying every combination (≤8 PAT sites) and keeping the
   plan that packs the day tightest. Deterministic — real driving times or a
   haversine estimate, no Claude. Returns a PREVIEW; the client writes the flick
   time + the return-check window back on Apply. */
export async function optimiseEmDay(env, tenantId, body) {
  const clampInt = (v, def, lo, hi) => { const n = Math.round(Number(v)); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
  const rnd1 = x => Math.round(x * 10) / 10;
  const engineer = String(body.engineer || "").trim();
  const date = String(body.date || "").slice(0, 10);
  const dayStart = /^\d{1,2}:\d{2}$/.test(body.dayStart || "") ? body.dayStart : "08:00";
  const lunchMinutes = Math.max(0, Math.min(120, Math.round(Number(body.lunchMinutes)) || 0));
  const warnings = [];
  if (!engineer) return { ok: false, error: "No engineer given." };

  // Timings (minutes; overridable per call).
  const flickMin = clampInt(body.flickMin, 10, 1, 120);
  const patMin = clampInt(body.patMin, 45, 5, 240);
  const checkMin = clampInt(body.checkMin, 15, 1, 120);
  const drainMin = clampInt(body.drainMin, 180, 30, 600);
  const dayCapMin = clampInt(body.dayMinutes, 540, 120, 900);

  const home = await engineerHome(env, tenantId, engineer);
  if (!home) return { ok: false, needsHome: true, error: "No home location saved for this engineer. Add a home postcode in Users Admin so the round trip can be worked out." };

  // Reserved appointment blocks for this engineer/day (the plan works around them).
  let blkOffsets = [];
  try {
    const mine = blocksOnDate(await getSlaBlocks(env, tenantId), date).filter(b => normId(b.username) === normId(engineer));
    blkOffsets = blockOffsets(mine, hhmmMin(dayStart) || 0);
  } catch { }

  // Classify + locate the selected jobs. A "two-visit" job = a 3-hour EM
  // (drain-down) site; everything else (PAT-only, monthly EM, a plain job) is a
  // single visit slotted into the outbound sweep.
  const jobs = [];
  for (const j of (Array.isArray(body.jobs) ? body.jobs : [])) {
    const lat = Number(j.lat), lng = Number(j.lng ?? j.lon);
    let coord = (isFinite(lat) && isFinite(lng) && (lat || lng)) ? [lat, lng] : null;
    if (!coord && j.postcode) { const g = await geocodePcServer(j.postcode); if (g) coord = g; }
    if (!coord) { warnings.push(`${j.ref || j.site || "A job"} has no map location — left out.`); continue; }
    const emTest = !!j.emTest, pat = !!j.pat, monthly = String(j.emKind || "") === "monthly";
    const twoVisit = emTest && !monthly;
    const drain = twoVisit ? clampInt(j.drainMinutes, drainMin, 30, 600) : 0;
    let singleDur = 0;
    if (!twoVisit) {
      singleDur = (pat ? patMin : 0) + (emTest && monthly ? flickMin + checkMin : 0);
      if (!singleDur) singleDur = Math.max(15, Math.round(Number(j.durationMinutes)) || 60);
    }
    jobs.push({ id: String(j.id), ref: String(j.ref || j.site || j.id), site: String(j.site || ""), siteCode: String(j.siteCode || ""), priority: String(j.priority || ""), coord, emTest, pat, monthly, twoVisit, drain, singleDur });
  }
  if (!jobs.length) return { ok: false, error: "No locatable jobs on this day to optimise.", warnings };
  const emJobs = jobs.filter(j => j.twoVisit);
  if (!emJobs.length) return { ok: false, error: "None of these are 3-hour EM (drain-down) jobs — use the normal route optimiser for a plain round trip.", warnings };

  // Driving matrix over [home, ...job sites]; outbound order = shortest driving.
  const pts = [home.coord, ...jobs.map(j => j.coord)];
  const M = await driveMatrix(env, pts);
  const jobPoint = new Map(jobs.map((j, i) => [j.id, i + 1]));
  const baseSeq = solveRoute(M.mins);
  const outboundJobs = baseSeq.map(p => jobs[p - 1]);

  // Walk one PAT-placement plan → full timeline. patAtStart: Map(jobId -> bool).
  function evalPlan(patAtStart) {
    const stops = [];
    let cur = 0, t = 0, driveMins = 0, driveMiles = 0, siteMins = 0, waitMins = 0;
    const ready = new Map();     // jobId -> earliest legal check (offset from dayStart)
    for (const j of outboundJobs) {
      const p = jobPoint.get(j.id), dMin = M.mins[cur][p], dMi = M.miles[cur][p];
      driveMins += dMin; driveMiles += dMi;
      if (j.twoVisit) {
        const here = !!(j.pat && patAtStart.get(j.id));
        const dur = flickMin + (here ? patMin : 0);
        const arrival = avoidBlocks(t + dMin, dur, blkOffsets);
        const dueOff = arrival + flickMin + j.drain;   // check legal from here
        ready.set(j.id, dueOff);
        stops.push({ jobId: j.id, ref: j.ref, site: j.site, siteCode: j.siteCode, priority: j.priority, phase: "start", kind: "em", patHere: here, arrivalOffset: arrival, endOffset: arrival + dur, driveMins: dMin, driveMiles: rnd1(dMi), durationMin: dur, checkDueOffset: dueOff, label: here ? "Flick lights + PAT test" : "Flick lights — starts the 3-hour timer" });
        siteMins += dur; t = arrival + dur; cur = p;
      } else {
        const dur = j.singleDur, arrival = avoidBlocks(t + dMin, dur, blkOffsets);
        stops.push({ jobId: j.id, ref: j.ref, site: j.site, siteCode: j.siteCode, priority: j.priority, phase: "single", kind: j.monthly ? "emmonthly" : (j.pat ? "pat" : "other"), patHere: !!j.pat, arrivalOffset: arrival, endOffset: arrival + dur, driveMins: dMin, driveMiles: rnd1(dMi), durationMin: dur, label: j.monthly ? "EM function test" : (j.pat ? "PAT test" : "On site") });
        siteMins += dur; t = arrival + dur; cur = p;
      }
    }
    // Return sweep: greedily take the check that FINISHES soonest (travel + wait).
    const remaining = emJobs.slice();
    while (remaining.length) {
      let best = -1, bestEnd = Infinity, bi = null;
      for (let k = 0; k < remaining.length; k++) {
        const j = remaining[k], p = jobPoint.get(j.id), dMin = M.mins[cur][p];
        const arrival = avoidBlocks(t + dMin, checkMin, blkOffsets);
        const here = !!(j.pat && !patAtStart.get(j.id));   // PAT deferred to the return
        const rdy = ready.get(j.id);
        let checkStart, wait;
        if (here) { const patEnd = arrival + patMin; checkStart = Math.max(patEnd, rdy); wait = Math.max(0, rdy - patEnd); }
        else { checkStart = Math.max(arrival, rdy); wait = Math.max(0, rdy - arrival); }
        checkStart = avoidBlocks(checkStart, checkMin, blkOffsets);
        const end = checkStart + checkMin;
        if (end < bestEnd) { bestEnd = end; best = k; bi = { p, dMin, dMi: M.miles[cur][p], arrival, here, checkStart, wait, end }; }
      }
      const j = remaining.splice(best, 1)[0], dur = checkMin + (bi.here ? patMin : 0);
      driveMins += bi.dMin; driveMiles += bi.dMi; siteMins += dur; waitMins += bi.wait;
      stops.push({ jobId: j.id, ref: j.ref, site: j.site, siteCode: j.siteCode, priority: j.priority, phase: "return", kind: "em", patHere: bi.here, arrivalOffset: bi.arrival, checkStartOffset: bi.checkStart, endOffset: bi.end, driveMins: bi.dMin, driveMiles: rnd1(bi.dMi), durationMin: dur, waitMins: Math.round(bi.wait), label: bi.here ? "Light check + PAT test" : "Light check (3-hour result)" });
      t = bi.end; cur = bi.p;
    }
    const homeMin = M.mins[cur][0], homeMi = M.miles[cur][0];
    return { stops, makespan: t + homeMin, waitMins, driveMins: driveMins + homeMin, driveMiles: driveMiles + homeMi, siteMins, homeMin, homeMi };
  }

  // Search PAT placement: only EM sites that ALSO need a PAT have a choice.
  const patSites = emJobs.filter(j => j.pat);
  const K = patSites.length;
  let candidates = [];
  if (K <= 8) {
    for (let mask = 0; mask < (1 << K); mask++) {
      const m = new Map(emJobs.map(j => [j.id, true]));
      patSites.forEach((j, bit) => m.set(j.id, !!(mask & (1 << bit))));
      candidates.push(m);
    }
  } else {
    candidates = [new Map(emJobs.map(j => [j.id, true])), new Map(emJobs.map(j => [j.id, false]))];
    warnings.push(`${K} EM+PAT sites — checked a couple of layouts rather than every combination.`);
  }
  let best = null;
  for (const m of candidates) {
    const r = evalPlan(m);
    const fits = r.makespan <= dayCapMin;
    if (!best || (fits && !best.fits) || (fits === best.fits && r.makespan < best.r.makespan)) best = { r, fits };
  }
  const r = best.r;
  const stops = r.stops;

  // Lunch (~13:00): insert before the first stop arriving after the target, else
  // at the end; everything from there shifts later (always keeps checks legal).
  const dayStartMin = hhmmMin(dayStart) || 0;
  const lunchTarget = Math.max(0, (13 * 60) - dayStartMin);
  let lunch = null;
  if (lunchMinutes > 0 && stops.length) {
    let idx = stops.findIndex(s => s.arrivalOffset >= lunchTarget);
    if (idx === -1) idx = stops.length;
    const at = idx < stops.length ? stops[idx].arrivalOffset : (r.makespan - r.homeMin);
    lunch = { offset: at, minutes: lunchMinutes, beforeJobId: idx < stops.length ? stops[idx].jobId : null, beforeIndex: idx };
    for (let i = idx; i < stops.length; i++) {
      const s = stops[i];
      s.arrivalOffset += lunchMinutes; s.endOffset += lunchMinutes;
      if (s.checkStartOffset != null) s.checkStartOffset += lunchMinutes;
      if (s.checkDueOffset != null) s.checkDueOffset += lunchMinutes;
    }
  }
  const dayLength = r.makespan + (lunch ? lunchMinutes : 0);
  if (M.source === "estimate") warnings.push("Used estimated distances (no live driving times available) — times are approximate.");
  if (emJobs.length === 1) warnings.push("Only one EM site — there's no other work to fill its 3-hour drain-down, so expect a long wait before the light check.");
  if (dayLength > dayCapMin) warnings.push(`This plan runs to about ${Math.round(dayLength / 60 * 10) / 10}h — past the ~${Math.round(dayCapMin / 60)}h day. Consider moving a site to another day.`);

  return {
    ok: true, engineer, date, dayStart, matrixSource: M.source,
    home: { postcode: home.postcode }, timing: { flickMin, patMin, checkMin, drainMin },
    stops, lunch,
    summary: {
      emSites: emJobs.length, patJobs: jobs.filter(j => j.pat).length, jobs: jobs.length,
      driveMins: Math.round(r.driveMins), driveMiles: rnd1(r.driveMiles),
      siteMins: Math.round(r.siteMins), waitMins: Math.round(r.waitMins),
      lunchMins: lunchMinutes, dayLengthMins: Math.round(dayLength),
      homeDriveMins: r.homeMin, homeDriveMiles: rnd1(r.homeMi), source: M.source,
    },
    warnings,
  };
}

/* Auto-make-a-day: given a date, one-or-many engineers and a pool of loose jobs,
   assign + order each job into an efficient day, preferring an engineer competent
   in the job's work area (soft) and respecting a per-day capacity. Deterministic —
   Google Distance Matrix (or haversine estimate) only, NO Claude — so it's cheap.
   Returns a PREVIEW; the client PATCHes assignments/times on Apply. */
export async function autoScheduleDay(env, tenantId, body) {
  const dayStart = /^\d{1,2}:\d{2}$/.test(body.dayStart || "") ? body.dayStart : "08:00";
  const lunch = Math.max(0, Math.min(120, Math.round(Number(body.lunchMinutes)) || 30));
  // Door-to-door day target ~9h (8-10h band). cap = travel + on-site minutes.
  const dayMinutes = Math.max(180, Math.min(720, Math.round(Number(body.dayMinutes)) || 540));
  const cap = Math.max(120, dayMinutes - lunch);            // working minutes/engineer (travel + on-site)
  const date = String(body.date || "").slice(0, 10);
  const dayStartMin = hhmmMin(dayStart) || 0;
  // Reserved blocks (appointments) per engineer for this day — shrink capacity
  // and route around them so nothing lands in a blocked window.
  const allBlocks = date ? blocksOnDate(await getSlaBlocks(env, tenantId).catch(() => []), date) : [];
  const blocksFor = u => blockOffsets(allBlocks.filter(b => normId(b.username) === normId(u)), dayStartMin);
  const warnings = [];
  const skills = await getEngSkills(env, tenantId);
  const dur = await estimateJobDurations(env, tenantId);    // learned typical job length
  const normPrio = p => { const m = /(\d)/.exec(String(p || "")); return m ? Number(m[1]) : 5; };
  const estimateFor = p => { const m = /(\d)/.exec(String(p || "")); const key = m ? "Priority " + m[1] : ""; return (dur.byPriority && dur.byPriority[key]) || dur.typical; };
  // Postcode district (e.g. "GU15") — the unit we cluster/explain by; falls back
  // to the first word of the site name.
  const outward = pc => { const s = String(pc || "").trim().toUpperCase(); const m = s.match(/^[A-Z]{1,2}\d[A-Z\d]?/); return m ? m[0] : ""; };
  const hmm = m => { m = Math.round(m || 0); const h = Math.floor(m / 60), mm = m % 60; return h ? (h + "h" + (mm ? " " + mm + "m" : "")) : (mm + "m"); };

  const engs = [];
  for (const e of (Array.isArray(body.engineers) ? body.engineers : [])) {
    const u = String(e.username || "").trim(); if (!u) continue;
    let coord = null;
    const lat = Number(e.homeLat), lng = Number(e.homeLng ?? e.homeLon);
    if (isFinite(lat) && isFinite(lng) && (lat || lng)) coord = [lat, lng];
    if (!coord) { const h = await engineerHome(env, tenantId, u); if (h) coord = h.coord; }
    if (!coord && e.homePostcode) { const g = await geocodePcServer(e.homePostcode); if (g) coord = g; }
    if (!coord) { warnings.push(`${e.name || u} has no home location — skipped.`); continue; }
    const blk = blocksFor(u);
    engs.push({ username: u, name: String(e.name || u), coord, hq: !!e._hq, sk: skills[normId(u)] || {}, seq: [], load: 0, blk, cap: Math.max(60, cap - blockedMinutesInCap(blk, cap)) });
  }
  if (!engs.length) return { ok: false, error: "None of the chosen engineers has a home location saved (set a home postcode in Users Admin)." };

  const jobs = [];
  for (const j of (Array.isArray(body.jobs) ? body.jobs : [])) {
    let coord = null;
    const lat = Number(j.lat), lng = Number(j.lng ?? j.lon);
    if (isFinite(lat) && isFinite(lng) && (lat || lng)) coord = [lat, lng];
    if (!coord && j.postcode) { const g = await geocodePcServer(j.postcode); if (g) coord = g; }
    if (!coord) { warnings.push(`${j.ref || j.site || "A job"} has no map location — left unscheduled.`); continue; }
    // Use the job's own set length if it has one, otherwise the LEARNED estimate.
    const explicit = Number(j.durationMinutes);
    const hasExplicit = Number.isFinite(explicit) && explicit > 0;
    const durationMin = hasExplicit ? Math.max(15, Math.round(explicit)) : Math.max(15, Math.round(estimateFor(j.priority)));
    const ow = outward(j.postcode);
    jobs.push({ id: String(j.id), ref: String(j.ref || j.site || j.id), site: String(j.site || ""), priority: String(j.priority || ""), durationMin, estimated: !hasExplicit, workArea: String(j.workArea || ""), area: ow || String(j.site || "").split(/[,\s]/)[0] || "", iow: /^PO(3\d|4[01])$/.test(ow), coord });
  }
  if (!jobs.length) return { ok: false, error: "No locatable unscheduled jobs to place.", warnings };

  // AI estimates are the PRIMARY length for a job with no set duration: read its
  // description and estimate the on-site time (cached per job, so it's a one-off
  // cost). Falls back to the learned historical typical already set above.
  let aiUsed = 0, aiSource = "history";
  const needIds = jobs.filter(j => j.estimated).map(j => j.id);
  if (needIds.length && env.ANTHROPIC_API_KEY) {
    const cache = await loadAiDurCache(env, tenantId);
    const missing = needIds.filter(id => !(id in cache));
    if (missing.length) {
      const got = await aiEstimateDurations(env, await jobMetaForIds(env, tenantId, missing));
      if (Object.keys(got).length) { Object.assign(cache, got); await saveAiDurCache(env, tenantId, cache); }
    }
    for (const j of jobs) if (j.estimated && cache[j.id] != null) { j.durationMin = Math.max(15, Math.min(480, Math.round(cache[j.id]))); j.aiEstimated = true; aiUsed++; }
    if (aiUsed) aiSource = "ai";
  } else if (needIds.length && !env.ANTHROPIC_API_KEY) {
    warnings.push("AI duration estimates are off (no ANTHROPIC_API_KEY) — used the learned typical instead.");
  }

  // One matrix over all points: engineer homes first, then jobs. Cap Google use.
  const pts = [...engs.map(e => e.coord), ...jobs.map(j => j.coord)];
  const NE = engs.length;
  // Free real road times (OSRM) when the whole set fits one request; otherwise a
  // fast haversine estimate just to DECIDE the assignment — each engineer's final
  // route is then re-timed with real OSRM below (a day is only a few stops).
  let M;
  if (pts.length <= 90) M = await roadMatrix(pts);
  else {
    const n = pts.length, mins = Array.from({ length: n }, () => Array(n).fill(0));
    for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) if (i !== k) mins[i][k] = Math.max(1, Math.round(haversineMi(pts[i], pts[k]) * 1.25 / 30 * 60));
    M = { mins, source: "estimate" };
  }
  const pE = i => i, pJ = k => NE + k;

  // Ferry crossing: straight-line/road drive can't see the Solent, so add a fixed
  // penalty each way between an Isle-of-Wight job and anywhere on the mainland.
  // A Shanklin round-trip is a real ~1h30 each way (drive to terminal + ferry).
  const FERRY = 90, REMOTE = 75;
  const isIow = [...engs.map(() => false), ...jobs.map(j => !!j.iow)];
  for (let i = 0; i < pts.length; i++) for (let k2 = 0; k2 < pts.length; k2++) if (i !== k2 && isIow[i] !== isIow[k2]) M.mins[i][k2] += FERRY;

  // Cheapest place to slot job k into engineer ei's current route.
  const insertCost = (ei, k) => {
    const route = [pE(ei), ...engs[ei].seq.map(x => pJ(x)), pE(ei)], p = pJ(k);
    let bDelta = Infinity, bPos = 1;
    for (let pos = 1; pos < route.length; pos++) { const a = route[pos - 1], b = route[pos]; const delta = M.mins[a][p] + M.mins[p][b] - M.mins[a][b]; if (delta < bDelta) { bDelta = delta; bPos = pos; } }
    return { pos: bPos, delta: bDelta };
  };
  const nearestHome = k => Math.min(...engs.map((_, ei) => M.mins[pE(ei)][pJ(k)]));

  const order = jobs.map((_, k) => k).sort((a, b) => normPrio(jobs[a].priority) - normPrio(jobs[b].priority) || jobs[b].durationMin - jobs[a].durationMin);
  const unassigned = [], handled = new Set();

  // PHASE 1 — REMOTE clusters (Bristol, Isle of Wight…). A far area is a
  // dedicated one-engineer run: assign ALL of its jobs to the single cheapest
  // engineer, and DEFER any that don't fit rather than sending a second engineer
  // on the same long haul for one store. This is the "never two engineers to
  // Bristol" rule.
  const remoteByArea = {};
  for (const k of order) if (nearestHome(k) > REMOTE) (remoteByArea[jobs[k].area || ("_" + k)] ||= []).push(k);
  const remoteAreas = Object.keys(remoteByArea).sort((a, b) => Math.min(...remoteByArea[b].map(nearestHome)) - Math.min(...remoteByArea[a].map(nearestHome)));
  for (const area of remoteAreas) {
    const ks = remoteByArea[area];
    let bestE = -1, bestCost = Infinity;
    engs.forEach((_, ei) => { const c = Math.min(...ks.map(k => M.mins[pE(ei)][pJ(k)])); if (c < bestCost) { bestCost = c; bestE = ei; } });
    const oneWay = bestE >= 0 ? Math.min(...ks.map(k => M.mins[pE(bestE)][pJ(k)])) : Infinity;
    const areaSite = ks.reduce((s, k) => s + jobs[k].durationMin, 0);
    // EFFICIENCY-FIRST: only do a dedicated run when there's at least as much
    // on-site work as the round-trip driving. Otherwise the whole area is HELD for
    // a planned trip — never drag an engineer across the county for a quick job.
    const justified = bestE >= 0 && areaSite >= oneWay * 2;
    if (!justified) {
      for (const k of ks) { handled.add(k); unassigned.push({ id: jobs[k].id, ref: jobs[k].ref, priority: jobs[k].priority, reason: `held for a planned trip — ${area} is ~${hmm(oneWay === Infinity ? 0 : oneWay)} each way and today isn't worth a dedicated run (${ks.length} job${ks.length > 1 ? "s" : ""}, ${hmm(areaSite)} on site)` }); }
      continue;
    }
    const e = engs[bestE];
    for (const k of ks) {
      handled.add(k);
      const ins = insertCost(bestE, k), newLoad = e.load + ins.delta + jobs[k].durationMin;
      if (newLoad <= e.cap) { e.seq.splice(ins.pos - 1, 0, k); e.load = newLoad; }
      else unassigned.push({ id: jobs[k].id, ref: jobs[k].ref, priority: jobs[k].priority, reason: `${area} dedicated run (${e.name}) is full — this one won't fit today` });
    }
  }

  // PHASE 2 — the rest: skill-weighted greedy insertion with capacity + a strong
  // pull to keep a postcode area with one engineer.
  for (const k of order) {
    if (handled.has(k)) continue;
    const j = jobs[k];
    let best = null;
    engs.forEach((e, ei) => {
      const ins = insertCost(ei, k);
      const newLoad = e.load + ins.delta + j.durationMin;
      if (newLoad > e.cap) return;                     // no room in this engineer's day (blocks shrink it)
      const stars = j.workArea ? Number(e.sk[j.workArea] || 0) : -1;
      const sameArea = j.area && e.seq.some(x => jobs[x].area === j.area);
      let eff = ins.delta;
      if (stars > 0) eff -= stars * 4;                 // soft skill preference
      if (sameArea) eff -= 25;                         // area-cohesion pull
      if (best === null || eff < best.eff) best = { ei, pos: ins.pos, newLoad, eff };
    });
    if (!best) { unassigned.push({ id: j.id, ref: j.ref, reason: "no engineer had room in the day" }); continue; }
    engs[best.ei].seq.splice(best.pos - 1, 0, k);
    engs[best.ei].load = best.newLoad;
  }

  // Build each engineer's timeline (offsets from dayStart; lunch ~13:00).
  const [sh, sm] = dayStart.split(":").map(Number);
  const lunchTarget = Math.max(0, (13 * 60) - (sh * 60 + sm));
  const plan = engs.map((e, ei) => {
    // 2-opt tidy the order.
    const sub = [pE(ei), ...e.seq.map(x => pJ(x))];
    const subCost = sub.map(a => sub.map(b => M.mins[a][b]));
    const solved = solveRoute(subCost);            // returns sub-indices 1..n in order
    const orderedK = solved.map(si => e.seq[si - 1]);
    const legs = []; let cur = pE(ei), t = 0, drive = 0, site = 0, lunchDone = lunch === 0;
    for (const k of orderedK) {
      const p = pJ(k), dMin = M.mins[cur][p]; drive += dMin;
      const j = jobs[k];
      let arrival = t + dMin;
      if (!lunchDone && arrival >= lunchTarget) { arrival += lunch; t += lunch; lunchDone = true; }
      arrival = avoidBlocks(arrival, j.durationMin, e.blk);   // route around appointments
      legs.push({ jobId: j.id, ref: j.ref, site: j.site, priority: j.priority, workArea: j.workArea, area: j.area, arrivalOffset: arrival, driveMins: dMin, durationMin: j.durationMin, estimated: !!j.estimated, aiEstimated: !!j.aiEstimated, stars: j.workArea ? Number(e.sk[j.workArea] || 0) : -1 });
      site += j.durationMin; t = arrival + j.durationMin; cur = p;
    }
    const homeMin = orderedK.length ? M.mins[cur][pE(ei)] : 0; drive += homeMin;
    return { username: e.username, name: e.name, hq: !!e.hq, blocks: e.blk.map(b => ({ offset: b.s, endOffset: b.e, minutes: b.e - b.s, note: b.note })), legs, summary: { jobs: legs.length, driveMins: Math.round(drive), siteMins: site, dayLengthMins: Math.round(t + homeMin) } };
  }).filter(p => p.legs.length);

  // REAL driving times for the SHOWN routes, FREE via OSRM. The assignment above
  // may have used a fast estimate (a full matrix over every job is too big for one
  // request), but each engineer's actual day is only a few stops — so re-time just
  // those legs with OSRM. No API key, no cost, and every time on screen is real.
  let matrixSource = M.source;
  if (M.source !== "osrm" && plan.length) {
    const coordById = new Map(jobs.map(j => [j.id, j.coord]));
    const engCoord = new Map(engs.map(e => [e.username, e.coord]));
    const engBlk = new Map(engs.map(e => [e.username, e.blk]));
    let allReal = true;
    for (const p of plan) {
      const home = engCoord.get(p.username);
      const blk = engBlk.get(p.username) || [];
      const pts2 = [home, ...p.legs.map(l => coordById.get(l.jobId))];
      if (!home || pts2.some(c => !c) || pts2.length < 2) { allReal = false; continue; }
      const dm = await roadMatrix(pts2);             // small: home + this day's stops
      if (dm.source !== "osrm") { allReal = false; continue; }
      let t = 0, drive = 0, site = 0, lunchDone = lunch === 0, cur = 0;
      p.legs.forEach((l, idx) => {
        const to = idx + 1, dMin = dm.mins[cur][to]; drive += dMin;
        let arrival = t + dMin;
        if (!lunchDone && arrival >= lunchTarget) { arrival += lunch; t += lunch; lunchDone = true; }
        arrival = avoidBlocks(arrival, l.durationMin, blk);   // route around appointments
        l.driveMins = dMin; l.arrivalOffset = arrival;
        site += l.durationMin; t = arrival + l.durationMin; cur = to;
      });
      const homeMin = dm.mins[cur][0]; drive += homeMin;
      p.summary = { jobs: p.legs.length, driveMins: Math.round(drive), siteMins: site, dayLengthMins: Math.round(t + homeMin) };
    }
    matrixSource = allReal ? "osrm" : "estimate";
    if (!allReal) warnings.push("Some routes fell back to estimated driving times (the free routing service didn't answer for every one — try again in a moment).");
  }

  // Plain-English "why these jobs" per engineer + a shared-area explainer.
  const areaCounts = legs => { const m = {}; for (const l of legs) { const a = l.area || ""; if (a) m[a] = (m[a] || 0) + 1; } return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  for (const p of plan) {
    const ac = areaCounts(p.legs);
    const skillN = p.legs.filter(l => l.stars > 0).length;
    const bits = [];
    if (ac.length) bits.push("clustered around " + ac.slice(0, 2).map(([a, n]) => `${a} (${n} job${n > 1 ? "s" : ""})`).join(" and ") + (ac.length > 2 ? `, plus ${ac.length - 2} other area${ac.length - 2 > 1 ? "s" : ""}` : ""));
    if (skillN) bits.push(`${skillN} match ${p.name.split(" ")[0]}'s rated skills`);
    bits.push(`fills ${hmm(p.summary.dayLengthMins)} door-to-door with ${hmm(p.summary.driveMins)} driving`);
    if (p.hq) bits.push("routed from HQ (no home postcode set)");
    p.why = bits.join(" · ") + ".";
  }
  // Where two+ engineers share a postcode area, say why (usually: too big for one day).
  const areaMap = {}, areaSite = {};
  for (const p of plan) for (const l of p.legs) { const a = l.area; if (!a) continue; (areaMap[a] ||= {}); areaMap[a][p.name] = (areaMap[a][p.name] || 0) + 1; areaSite[a] = (areaSite[a] || 0) + l.durationMin; }
  const overlaps = [];
  for (const [area, byName] of Object.entries(areaMap)) {
    const es = Object.entries(byName); if (es.length < 2) continue;
    const totalJobs = es.reduce((s, [, n]) => s + n, 0);
    const reason = (areaSite[area] || 0) > cap * 0.7
      ? `${totalJobs} jobs there — more than one engineer can fit in a ${hmm(cap)} working day, so it's shared to keep everyone finishing on time`
      : `both were already passing ${area} on efficient routes — drag a job across if you'd rather one engineer owned the whole area`;
    overlaps.push({ area, engineers: es.map(([name, count]) => ({ name, count })), reason });
  }
  overlaps.sort((a, b) => b.engineers.reduce((s, e) => s + e.count, 0) - a.engineers.reduce((s, e) => s + e.count, 0));

  return {
    ok: true, dayStart, matrixSource, plan, unassigned, warnings, overlaps,
    placed: plan.reduce((a, p) => a + p.legs.length, 0), total: jobs.length,
    durModel: { typical: dur.typical, sampleCount: dur.sampleCount, actualCount: dur.actualCount },
    estimatedCount: jobs.filter(j => j.estimated).length,
    aiUsed, aiSource,
    overruns: dur.overruns,
  };
}

// ── Learned on-site job-duration model ───────────────────────────────────────
// Estimates how long a job takes so the day-planner can allocate realistically,
// and flags jobs that ran well over — which in turn sharpen the estimate.
// Signals (combined): a job's explicitly-set durationMinutes (a human estimate)
// AND the MEASURED actual = "In Progress" → "Complete" from its statusHistory.
// Refines per priority once a bucket has ≥5 samples; else a global median.
// Bounded 30–240 min; default 90 when there's no history yet. Cached per isolate.
let _durCache = null, _durCacheAt = 0;
async function estimateJobDurations(env, tid) {
  if (_durCache && (Date.now() - _durCacheAt) < 5 * 60000) return _durCache;
  const db = tenantDB(env, tid);
  let rows = [];
  try { rows = (await db.prepare("SELECT id, helpdesk_ref, priority, data FROM sla_jobs WHERE tenant_id=?").bind(tid).all()).results || []; }
  catch { rows = []; }
  const norm = p => { const m = /(\d)/.exec(String(p || "")); return m ? "Priority " + m[1] : ""; };
  // Measured actuals are the ground truth; explicit set-durations are a weaker
  // secondary signal (often a uniform placeholder), so prefer actuals and only
  // fall back to set-durations when there's too little real history.
  const actuals = [], actualByPrio = {}, setVals = [], setByPrio = {}, overruns = [], recent = [];
  const MIN = 5;
  for (const r of rows) {
    let d; try { d = JSON.parse(r.data || "{}"); } catch { continue; }
    const prio = norm(r.priority || d.priority);
    const explicit = Number(d.durationMinutes);
    // Measured actual: last "In Progress" → the following "Complete".
    let actual = null, ip = null;
    for (const e of (Array.isArray(d.statusHistory) ? d.statusHistory : [])) {
      const st = String(e.status || "");
      if (st === "In Progress") ip = Date.parse(e.at);
      else if (st === "Complete" && ip) { const mins = Math.round((Date.parse(e.at) - ip) / 60000); if (mins >= 5 && mins <= 600) actual = mins; ip = null; }
    }
    if (Number.isFinite(explicit) && explicit > 0 && explicit <= 600) { setVals.push(explicit); if (prio) (setByPrio[prio] ||= []).push(explicit); }
    if (actual != null) {
      actuals.push(actual); if (prio) (actualByPrio[prio] ||= []).push(actual);
      recent.push({ id: r.id, ref: r.helpdesk_ref || d.helpdeskRef || r.id, priority: prio, allocated: (Number.isFinite(explicit) && explicit > 0) ? Math.round(explicit) : null, actual });
    }
    if (Number.isFinite(explicit) && explicit > 0 && actual != null && actual > Math.max(explicit * 1.5, explicit + 30))
      overruns.push({ ref: r.helpdesk_ref || d.helpdeskRef || r.id, allocated: Math.round(explicit), actual });
  }
  const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
  const clamp = v => v == null ? null : Math.max(30, Math.min(240, v));
  // Prefer measured actuals; fall back to actuals+set-durations; else a default.
  const typical = clamp(actuals.length >= MIN ? median(actuals) : median(actuals.concat(setVals))) ?? 90;
  const byPriority = {};
  const prios = new Set([...Object.keys(actualByPrio), ...Object.keys(setByPrio)]);
  for (const p of prios) {
    const a = actualByPrio[p] || [], s = setByPrio[p] || [];
    const v = clamp(a.length >= MIN ? median(a) : (a.concat(s).length >= MIN ? median(a.concat(s)) : null));
    if (v != null) byPriority[p] = v;
  }
  overruns.sort((a, b) => (b.actual - b.allocated) - (a.actual - a.allocated));
  _durCache = { typical, byPriority, sampleCount: actuals.length + setVals.length, actualCount: actuals.length, overruns: overruns.slice(0, 10), recent: recent.slice(-80).reverse() };
  _durCacheAt = Date.now();
  return _durCache;
}

// ── AI on-site duration estimates (primary; history is the fallback) ─────────
// Claude reads each job's description/trade/priority and estimates its ON-SITE
// working time. Batched (one call per ~40 jobs) so it's cheap, and PERSISTED per
// job in app_config `sla:aidur:<tid>` so a job is only ever estimated once (until
// re-estimated). Fails soft — no key / API error → returns nothing and the caller
// falls back to the learned historical typical.
export async function loadAiDurCache(env, tid) {
  try { const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:aidur:" + tid).first(); return row ? JSON.parse(row.value) : {}; }
  catch { return {}; }
}
async function saveAiDurCache(env, tid, cache) {
  try {
    // Keep it bounded — newest 3000 ids.
    let obj = cache; const keys = Object.keys(cache);
    if (keys.length > 3000) { obj = {}; for (const k of keys.slice(-3000)) obj[k] = cache[k]; }
    await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, "sla:aidur:" + tid, JSON.stringify(obj)).run();
  } catch { /* cache is best-effort */ }
}
// Estimate ONE newly-arrived job's on-site time and keep it in the AI cache —
// never on the job's own durationMinutes, so a guess can't masquerade as a typed
// length. The scheduler (autoScheduleDay) and the status nudges read the cache;
// the board shows it as "est.". Skips jobs with a set length, cert/project/fleet
// jobs, and honours the daily AI cap. Best-effort: any failure = no estimate.
export async function estimateNewJobDuration(env, tid, job) {
  try {
    if (!job || !job.id || !env.ANTHROPIC_API_KEY) return null;
    if (Number(job.durationMinutes) > 0) return null;
    if (job.emTest || job.pat || job.pumpMaintenance || job.elecTest || job.firestopping || job.fleetRenewal || job.fallbackTemplate || jobIsProject(job)) return null;
    const have = await loadAiDurCache(env, tid);
    if (have[job.id] != null) return have[job.id];
    if ((await aiCapCheck(env, tid)).capped) return null;
    const got = await aiEstimateDurations(env, [{ id: job.id, ref: job.helpdeskRef || "", description: job.description || "", priority: job.priority || "", site: job.siteName || "", workArea: job.workArea || "" }]);
    await bumpAiUsage(env, tid, "duration");
    const m = got[job.id];
    if (m == null) return null;
    // Re-read just before saving so a burst of emails doesn't drop each other's estimates.
    const cache = await loadAiDurCache(env, tid);
    cache[job.id] = m;
    await saveAiDurCache(env, tid, cache);
    return m;
  } catch { return null; }
}
// metas: [{id, ref, description, priority, site, workArea}] → {id: minutes}
async function aiEstimateDurations(env, metas) {
  if (!env.ANTHROPIC_API_KEY || !metas.length) return {};
  const schema = {
    type: "object",
    properties: {
      estimates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            minutes: { type: "integer", description: "On-site working minutes (exclude travel), 15–480." },
          },
          required: ["id", "minutes"],
        },
      },
    },
    required: ["estimates"],
  };
  const system = "You estimate how long a UK building-maintenance / facilities job takes ON SITE — the hands-on working time for one engineer, EXCLUDING travel — so an office can schedule the day. Use the description, trade and priority. Typical reactive repairs run 30–90 min; diagnostics/multi-part or install works run longer. Give a whole number of minutes (15–480) for every job id; for a vague description give a sensible middle estimate. Do not omit any job.";
  const chunks = [];
  for (let i = 0; i < metas.length && i < 200; i += 40) chunks.push(metas.slice(i, i + 40));
  const out = {};
  const results = await Promise.all(chunks.map(chunk => {
    const list = chunk.map(m => `- id:${m.id} | ${m.priority || "?"} | ${m.workArea || ""} | ${m.site || ""} | ${String(m.description || m.ref || "").replace(/\s+/g, " ").slice(0, 220)}`).join("\n");
    return anthropicTool(env, { system, user: `Estimate on-site minutes for each job (return every id):\n${list}`, toolName: "set_durations", schema, maxTokens: 1600 }).catch(() => ({ ok: false }));
  }));
  for (const r of results) if (r.ok) for (const e of (r.input.estimates || [])) { const m = Math.round(Number(e.minutes)); if (e.id && Number.isFinite(m)) out[String(e.id)] = Math.max(15, Math.min(480, m)); }
  return out;
}
// Look up description/priority/site for a set of job ids (for the AI prompt).
async function jobMetaForIds(env, tid, ids) {
  if (!ids.length) return [];
  const db = tenantDB(env, tid);
  const chunkIds = ids.slice(0, 200);
  const ph = chunkIds.map(() => "?").join(",");
  let rows = [];
  try { rows = (await db.prepare(`SELECT id, helpdesk_ref, priority, data FROM sla_jobs WHERE tenant_id=? AND id IN (${ph})`).bind(tid, ...chunkIds).all()).results || []; }
  catch { rows = []; }
  return rows.map(r => { let d = {}; try { d = JSON.parse(r.data || "{}"); } catch {} return { id: r.id, ref: r.helpdesk_ref || d.helpdeskRef || "", description: d.description || "", priority: r.priority || d.priority || "", site: (d.site && (d.site.name || d.site)) || "", workArea: d.workArea || "" }; });
}

/* ===== Job archive (imported history) ===== */
let _archiveReady = false;
async function ensureArchive(env, tenantId) {
  if (_archiveReady) return;
  const db = tenantDB(env, tenantId);
  await db.prepare(`CREATE TABLE IF NOT EXISTS sla_jobs_archive (
    tenant_id   INTEGER NOT NULL DEFAULT 1,
    id          TEXT PRIMARY KEY,
    ref         TEXT,
    status      TEXT,
    assigned_to TEXT,
    site_name   TEXT,
    postcode    TEXT,
    created_at  TEXT,
    completed_at TEXT,
    search      TEXT,            -- lowercased haystack for LIKE search
    data        TEXT NOT NULL    -- full imported job JSON
  )`).run();
  try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_arch_created ON sla_jobs_archive(tenant_id, created_at)").run(); } catch {}
  // site_code = the store number pulled from the customer name; links a job's
  // archive photos to its store's Site Photos. Backfilled via /archive/backfill-sites.
  try { await db.prepare("ALTER TABLE sla_jobs_archive ADD COLUMN site_code TEXT").run(); } catch {}
  try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_arch_sitecode ON sla_jobs_archive(tenant_id, site_code)").run(); } catch {}
  _archiveReady = true;
}

// Compute a job's store code from the customer name. In the Commusoft export
// the store number is ALWAYS a 4-digit code at the very start of the customer
// name ("0032 Fareham Gudge Heath Lane", "4050 East Devon Crematorium",
// "9501 Bedford Place - Starbucks"). We must match EXACTLY four leading digits:
// house-number addresses like "32 Archers Road" / "32d High Street" also begin
// with a number, and the old digitsOf() (first digit-run anywhere, leading
// zeros stripped) folded those onto real store codes — e.g. "32 Archers Road"
// collided with store "0032", pulling the wrong store's photos into a gallery.
// Requiring exactly 4 digits followed by a boundary excludes 2-3 digit house
// numbers, letter-suffixed ones ("32a"), and 5+ digit account ids ("80473 …").
// Normalised with Number() so it matches digitsOf() on the lookup side
// ("0032"->"32", "4050"->"4050").
function archiveSiteCode(job) {
  const c = ((job && job.customer && job.customer.name) || "").trim();
  const m = c.match(/^(\d{4})(?=$|\D)/);
  return m ? String(Number(m[1])) : "";
}

// Backfill site_code for archived jobs that don't have one yet. Chunk-capped +
// returns `remaining` so the caller loops. No-code jobs are marked "-" so they
// aren't reprocessed.
async function backfillArchiveSites(env, tenantId, cap = 500) {
  const db = tenantDB(env, tenantId);
  const { results } = await db.prepare(
    "SELECT id, data FROM sla_jobs_archive WHERE tenant_id=? AND (site_code IS NULL OR site_code='') LIMIT ?"
  ).bind(tenantId, cap).all();
  const rows = results || [];
  const stmts = rows.map(r => {
    let code = "-";
    try { code = archiveSiteCode(JSON.parse(r.data)) || "-"; } catch {}
    return db.prepare("UPDATE sla_jobs_archive SET site_code=? WHERE tenant_id=? AND id=?").bind(code, tenantId, r.id);
  });
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  const left = (await db.prepare("SELECT COUNT(*) AS n FROM sla_jobs_archive WHERE tenant_id=? AND (site_code IS NULL OR site_code='')").bind(tenantId).first())?.n || 0;
  return { done: rows.length, remaining: left };
}

// Upsert a batch of imported jobs (keyed by id). Chunked db.batch() calls keep
// each within D1's statement limits; the whole POST is one worker invocation.
async function archiveImport(env, tenantId, rows) {
  const db = tenantDB(env, tenantId);
  const stmts = [];
  for (const j of rows) {
    if (!j || j.id == null || j.id === "") continue;
    const search = [
      j.id, j.helpdeskRef, j.jobName, j.description, j.notes, j.status,
      j.siteName, j.postcode, j.assignedTo,
      j.customer && j.customer.name, j.customer && j.customer.postcode, j.address
    ].filter(Boolean).join(" ").toLowerCase().slice(0, 2000);
    stmts.push(db.prepare(`INSERT INTO sla_jobs_archive
      (tenant_id,id,ref,status,assigned_to,site_name,postcode,created_at,completed_at,search,data)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET ref=excluded.ref, status=excluded.status,
        assigned_to=excluded.assigned_to, site_name=excluded.site_name,
        postcode=excluded.postcode, created_at=excluded.created_at,
        completed_at=excluded.completed_at, search=excluded.search, data=excluded.data`)
      .bind(tenantId, String(j.id), j.helpdeskRef || null, j.status || null,
        j.assignedTo || null, j.siteName || null, j.postcode || null,
        j.createdAt || null, j.completionDate || null, search, JSON.stringify(j)));
  }
  let done = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
    done += Math.min(50, stmts.length - i);
  }
  return done;
}

/* ===== Imported job files (photos/signatures/PDFs) ===== */
let _archiveFilesReady = false;
async function ensureArchiveFiles(env, tenantId) {
  if (_archiveFilesReady) return;
  const db = tenantDB(env, tenantId);
  await db.prepare(`CREATE TABLE IF NOT EXISTS sla_archive_files (
    tenant_id   INTEGER NOT NULL DEFAULT 1,
    id          TEXT PRIMARY KEY,   -- source file id (Workever uuid); dedupe/resume key
    mos         TEXT,               -- job MOS number (links to sla_jobs_archive)
    r2_key      TEXT,               -- object key in JOB_FILES
    name        TEXT,
    kind        TEXT,               -- photo | signature | document
    type        TEXT,               -- mime type
    bytes       INTEGER,
    taken_at    TEXT,
    uploaded_by TEXT
  )`).run();
  try { await db.prepare("CREATE INDEX IF NOT EXISTS idx_archfiles_mos ON sla_archive_files(tenant_id, mos)").run(); } catch {}
  _archiveFilesReady = true;
}

const _safeSeg = s => String(s || "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
function _extFromName(name, type) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || "");
  if (m) return "." + m[1].toLowerCase();
  if (/png/.test(type)) return ".png"; if (/pdf/.test(type)) return ".pdf";
  return ".jpg";
}

// Import a batch of files: skip any already stored, else stream each from its
// (public) URL straight into R2 and record it. Small internal concurrency keeps
// the wall-clock down; total subrequests stay well within a single invocation.
async function archivePhotosImport(env, tenantId, files) {
  const db = tenantDB(env, tenantId);
  // Which of these are already imported? One query for the whole batch.
  const ids = files.map(f => String(f.id));
  const have = new Set();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const ph = chunk.map(() => "?").join(",");
    const { results } = await db.prepare(`SELECT id FROM sla_archive_files WHERE tenant_id=? AND id IN (${ph})`).bind(tenantId, ...chunk).all();
    for (const r of results || []) have.add(r.id);
  }
  const todo = files.filter(f => !have.has(String(f.id)));
  let imported = 0, skipped = files.length - todo.length;
  const failed = [];
  const rows = [];

  // Fetch with retries + backoff: S3 throttles under load (503/429) and TCP
  // resets happen — a couple of retries turns most "failures" into successes.
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function fetchRetry(u) {
    let last = "";
    for (let a = 0; a < 4; a++) {
      try {
        const r = await fetch(u);
        if (r.ok && r.body) return r;
        last = "HTTP " + r.status;
        if (r.status && r.status < 500 && r.status !== 429) return { ok: false, status: r.status, _err: last }; // 4xx won't improve
      } catch (e) { last = String(e && e.message || e).slice(0, 80); }
      await sleep(300 * (a + 1) * (a + 1));   // 300 / 1200 / 2700 ms
    }
    return { ok: false, status: 0, _err: last || "failed" };
  }

  const CONC = 4;   // gentle on S3 (the browser also caps its lanes); big files stream, so memory stays low
  for (let i = 0; i < todo.length; i += CONC) {
    const slice = todo.slice(i, i + CONC);
    await Promise.all(slice.map(async (f) => {
      try {
        const res = await fetchRetry(f.url);
        if (!res.ok || !res.body) { failed.push({ id: f.id, error: res._err || "fetch failed" }); return; }
        const mos = _safeSeg(f.mos || "unknown");
        const key = `archivephoto/${mos}/${_safeSeg(f.id)}${_extFromName(f.name, f.type)}`;
        await env.JOB_FILES.put(key, res.body, { httpMetadata: { contentType: f.type || "application/octet-stream" } });
        rows.push({ id: String(f.id), mos: f.mos || "", key, name: f.name || "", kind: f.kind || "photo",
          type: f.type || "", bytes: +f.bytes || 0, date: f.date || "", by: f.by || "" });
      } catch (e) {
        failed.push({ id: f.id, error: String(e && e.message || e).slice(0, 120) });
      }
    }));
  }
  // Record the successful puts (batched insert; OR IGNORE guards a race/retry).
  for (let i = 0; i < rows.length; i += 50) {
    const stmts = rows.slice(i, i + 50).map(r => db.prepare(
      `INSERT OR IGNORE INTO sla_archive_files (tenant_id,id,mos,r2_key,name,kind,type,bytes,taken_at,uploaded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).bind(tenantId, r.id, r.mos, r.key, r.name, r.kind, r.type, r.bytes, r.date, r.by));
    if (stmts.length) await db.batch(stmts);
  }
  imported = rows.length;
  return { imported, skipped, failed };
}
async function getSiteAreas(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'site_doc_areas'").bind(tenantId).first();
  let areas = row ? JSON.parse(row.value) : null;
  if (!Array.isArray(areas) || !areas.length) areas = ["Compliance"];
  return areas;
}
async function addSiteArea(env, tenantId, area) {
  const areas = await getSiteAreas(env, tenantId);
  if (!areas.some(a => a.toLowerCase() === area.toLowerCase())) areas.push(area);
  const db = tenantDB(env, tenantId);
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'site_doc_areas', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(tenantId, JSON.stringify(areas)).run();
  return areas;
}

/* ================= SLA ================= */

function computeSlaTarget(raisedAt, priority, cfg) {
  const hrs = cfg.priorities[priority]?.hours || 168;
  return new Date(new Date(raisedAt).getTime() + hrs * 3600000).toISOString();
}

/* MONEY fields a non-money viewer must never receive (Jamie's rule: only Full
   Access / office staff see financials). Applied to every job response for
   anyone else — the field app never sees an order value. */
export function stripMoney(job) {
  if (!job || typeof job !== "object") return job;
  const { orderValue, ...rest } = job;
  if (rest.subcontract && rest.subcontract.cost != null) { rest.subcontract = { ...rest.subcontract }; delete rest.subcontract.cost; }
  return rest;
}
/* ═══════════ Drainage → Metro Rod (replaces the drainage Zap, Oct 2026) ═══════════
   A drainage job is FLAGGED (keyword read of the description, overridable per job
   with job.drainage true/false), the office is pushed "possible Metro Rod job",
   and ONE press of "Send to Metro Rod" emails the job to their call centre and
   stamps job.subcontract — the lock is an idempotency row, so a second press by
   anyone just reports who sent it and when. */
// Drainage detection = the shared work-type classifier (lib/worktypes.js) saying "drainage".
export function isDrainageJob(j) {
  if (!j) return false;
  if (j.drainage === true) return true;
  if (j.drainage === false) return false;
  if (j.emTest || j.pat || j.pumpMaintenance || j.elecTest || j.firestopping || j.fleetRenewal || j.college) return false;
  if (jobIsProject(j)) return false;
  const r = classifyWork(String(j.description || ""));
  return !!r && r.id === "drainage";
}
// Each subcontractor is a routing profile: where the order email goes, which job
// fields the email carries, the PO `trade` it's booked under (for the
// subcontractor-vs-materials split in job costing), `poDigits` (the length the
// subcontractor needs the PO number padded to — Metro Rod want a 6-digit number,
// leading zeros), the work `areas` they cover (drives the trade/area suggestion),
// a coverage bubble (`base` postcode/pin + `radiusMiles`) and whether they do
// out-of-hours (`ooh`) and at which `oohPriorities`. Add one here or in the
// app_config `sla:subcontractors:<tid>` override (via subcontractors.html) and it
// behaves identically. Metro Rod stays the drainage default (keyword-routed).
const SUBCON_DEFAULTS = {
  metrorod: { name: "Metro Rod", to: "Call.Centre@metrorod.co.uk", cc: ["Enquiries@mostlane.com"], replyTo: "jamie@mostlane.com", trade: "Drainage", poDigits: 6, areas: [], ooh: true, oohPriorities: [], radiusMiles: 0, base: {}, requirePhone: true }
};
const SUBCON_FIELD_KEYS = ["site", "address", "phone", "priority", "target", "description"];
function subKey(name) { return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 40) || "sub"; }
// Pad a raw PO number to the subcontractor's required width (leading zeros); an
// unset/0 width leaves it as-is. 10011 @ 6 digits → "010011".
export function formatPoRef(poNumber, digits) {
  const s = String(poNumber == null ? "" : poNumber).trim();
  const d = Number(digits) || 0;
  return d > 0 ? s.padStart(d, "0") : s;
}
function normSubcon(sc, key) {
  sc = sc || {};
  const fields = {}; for (const k of SUBCON_FIELD_KEYS) fields[k] = (sc.fields ? sc.fields[k] !== false : true);
  const base = {};
  if (sc.base) {
    if (String(sc.base.postcode || "").trim()) base.postcode = String(sc.base.postcode).trim();
    const la = Number(sc.base.lat), ln = Number(sc.base.lng ?? sc.base.lon);
    if (isFinite(la) && isFinite(ln) && (la || ln)) { base.lat = la; base.lng = ln; }
  }
  return {
    key: key || subKey(sc.name),
    name: String(sc.name || key || "").trim(),
    active: sc.active !== false,
    to: String(sc.to || "").trim(),
    cc: Array.isArray(sc.cc) ? sc.cc.map(x => String(x).trim()).filter(Boolean) : (sc.cc ? [String(sc.cc).trim()] : []),
    replyTo: String(sc.replyTo || "").trim(),
    trade: String(sc.trade || "").trim(),
    poDigits: Number(sc.poDigits) || 0,
    areas: Array.isArray(sc.areas) ? [...new Set(sc.areas.map(x => String(x).trim()).filter(Boolean))] : [],
    base,
    radiusMiles: Math.max(0, Number(sc.radiusMiles) || 0),
    ooh: sc.ooh === true,
    oohPriorities: Array.isArray(sc.oohPriorities) ? sc.oohPriorities.map(x => String(x).trim()).filter(Boolean) : [],
    requirePhone: sc.requirePhone === true,
    // Put a "can't take this job?" link in their order emails (off unless ticked).
    declineLink: sc.declineLink === true,
    fields
  };
}
export async function getSubconConfig(env, tid) {
  let v = {};
  try {
    const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:subcontractors:" + tid).first();
    v = row ? JSON.parse(row.value) : {};
  } catch { v = {}; }
  const out = {};
  for (const k of new Set([...Object.keys(SUBCON_DEFAULTS), ...Object.keys(v || {})])) {
    out[k] = normSubcon({ ...(SUBCON_DEFAULTS[k] || {}), ...(v[k] || {}) }, k);
  }
  return out;
}
async function setSubconConfig(env, tid, map) {
  const clean = {};
  for (const k of Object.keys(map || {})) {
    const n = normSubcon(map[k], k); if (!n.name) continue;
    clean[k] = { name: n.name, active: n.active, to: n.to, cc: n.cc, replyTo: n.replyTo, trade: n.trade, poDigits: n.poDigits, areas: n.areas, base: n.base, radiusMiles: n.radiusMiles, ooh: n.ooh, oohPriorities: n.oohPriorities, requirePhone: n.requirePhone, declineLink: n.declineLink, fields: n.fields };
  }
  await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, "sla:subcontractors:" + tid, JSON.stringify(clean)).run();
  return clean;
}
// The Microsoft 365 mailbox subcontractor orders are SENT FROM (lands in its
// Sent Items, replies come back to it). app_config `sla:subconsender:<tid>`.
const SUBCON_SENDER_DEFAULT = "enquiries@mostlane.com";
// {from, mailbox}: `from` = the address shown to the subcontractor; `mailbox` = the
// real Microsoft 365 mailbox it is sent through (blank = the same address). An
// alias like enquiries@ isn't a mailbox, so it is sent through jamie@ AS enquiries@.
export async function getSubconSenderCfg(env, tid) {
  try {
    const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:subconsender:" + tid).first();
    const v = row ? JSON.parse(row.value) : null;
    if (v && (typeof v.mailbox === "string" || typeof v.from === "string")) {
      const from = String(v.from || v.mailbox || "").trim();
      return { from, mailbox: String(v.via || (v.from ? v.mailbox : "") || "").trim() };
    }
  } catch {}
  return { from: SUBCON_SENDER_DEFAULT, mailbox: "" };
}
export async function getSubconSender(env, tid) { return (await getSubconSenderCfg(env, tid)).from; }
async function setSubconSender(env, tid, from, via) {
  const f = String(from || "").trim().slice(0, 120), v = String(via || "").trim().slice(0, 120);
  await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, "sla:subconsender:" + tid, JSON.stringify({ from: f, via: v })).run();
  return { from: f, mailbox: v };
}
// Send a subcontractor email: Microsoft 365 AS the sender mailbox first (best
// deliverability, Sent Items copy); if 365 can't (not set up / no permission),
// fall back to the portal's own mail service with Reply-To = the mailbox, so an
// order is never lost. Returns {ok, via:"m365"|"portal", from, fallbackReason?, error?}.
export async function sendSubconMail(env, tid, { to, cc, replyTo, subject, html, attachments }) {
  const cfg = await getSubconSenderCfg(env, tid);
  const mailbox = cfg.from;   // the address shown + replied to
  let reason = "no sending mailbox set";
  if (mailbox) {
    const { graphSendMail } = await import("../lib/graphmail.js");
    const g = await graphSendMail(env, cfg.mailbox || mailbox, { to, cc, replyTo: replyTo || mailbox, subject, html, from: mailbox, attachments });
    if (g.ok) return { ok: true, via: "m365", from: mailbox };
    reason = g.error || "Microsoft 365 send failed";
  }
  const { sendEmail } = await import("../lib/email.js");
  const r = await sendEmail(env, { to, cc, replyTo: replyTo || mailbox || undefined, subject, html, attachments });
  if (r && r.ok) return { ok: true, via: "portal", from: env.EMAIL_FROM || "no-reply@mostlane-portal.com", fallbackReason: reason };
  return { ok: false, error: (r && (r.error || r.reason)) || "email send failed", fallbackReason: reason };
}
// Base64-encode an ArrayBuffer in chunks (btoa chokes on very long strings).
function abToB64(buf) {
  const bytes = new Uint8Array(buf); let bin = ""; const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}
const SUBCON_ATTACH_MAX_ONE = 3 * 1024 * 1024;    // 3 MB per file (Microsoft 365 sendMail inline limit)
const SUBCON_ATTACH_MAX_TOTAL = 12 * 1024 * 1024; // 12 MB total — still deliverable once base64'd
function ctFromName(name) {
  const e = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
  const m = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
    pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", txt: "text/plain", csv: "text/csv" };
  return (e && m[e[1]]) || "application/octet-stream";
}
// Build email attachments for a subcontractor send from (a) the job's own R2 files
// (attachKeys — each MUST be under jobs/<id>/, so no arbitrary R2 reads) and (b)
// brand-new base64 uploads (attachUploads [{filename, contentType, content}]).
// Returns { attachments, names } or { error } when a size cap is exceeded.
async function collectSubconAttachments(env, tid, id, b) {
  const out = []; const names = []; let total = 0;
  const prefix = "jobs/" + id + "/";
  for (const k of (Array.isArray(b.attachKeys) ? b.attachKeys.slice(0, 20) : [])) {
    const key = String(k || "");
    if (!key.startsWith(prefix) || key.endsWith(".thumb")) continue;   // only this job's real files
    let obj = null; try { obj = await env.JOB_FILES.get(key); } catch {}
    if (!obj) continue;
    const buf = await obj.arrayBuffer();
    if (buf.byteLength > SUBCON_ATTACH_MAX_ONE) return { error: (key.split("/").pop() || "a photo") + " is too big to attach (max 3 MB each)." };
    total += buf.byteLength; if (total > SUBCON_ATTACH_MAX_TOTAL) return { error: "Attachments are too big in total (max 12 MB)." };
    const name = (obj.customMetadata && obj.customMetadata.filename) || key.split("/").pop() || "photo.jpg";
    out.push({ filename: name, content: abToB64(buf), contentType: (obj.httpMetadata && obj.httpMetadata.contentType) || ctFromName(name) });
    names.push(name);
  }
  for (const u of (Array.isArray(b.attachUploads) ? b.attachUploads.slice(0, 20) : [])) {
    const content = String((u && u.content) || "").replace(/^data:[^,]*,/, "");   // tolerate a data: URL
    if (!content) continue;
    const approx = Math.floor(content.length * 3 / 4);
    if (approx > SUBCON_ATTACH_MAX_ONE) return { error: ((u && u.filename) || "a file") + " is too big to attach (max 3 MB each)." };
    total += approx; if (total > SUBCON_ATTACH_MAX_TOTAL) return { error: "Attachments are too big in total (max 12 MB)." };
    const name = String((u && u.filename) || "attachment").slice(0, 120);
    out.push({ filename: name, content, contentType: String((u && u.contentType) || ctFromName(name)).slice(0, 80) });
    names.push(name);
  }
  return { attachments: out, names };
}
// Description → work area, NO AI cost: the shared classifier (lib/worktypes.js),
// mapped onto the tenant's area list. A tenant still on an old area id ("plumbing"
// covering drainage) gets the old area that covers the detected type.
function inferAreaKw(description, areas) {
  const r = classifyWork(description);
  if (!r) return null;
  const list = areas || [];
  let a = list.find(x => x.id === r.id);
  if (!a) a = list.find(x => (LEGACY_AREA_MAP[x.id] || []).includes(r.id));
  if (!a) { const nm = r.name.toLowerCase().split(/[^a-z]+/)[0]; a = list.find(x => String(x.name || "").toLowerCase().startsWith(nm)); }
  return a ? { id: a.id, name: a.name } : null;
}
// Out-of-hours (Europe/London): any weekend, or before 08:00 / from 18:00.
function isOutOfHoursLondon() { const { dow, hour } = londonNow(); return dow === 0 || dow === 6 || hour < 8 || hour >= 18; }
/* Rank the configured subcontractors for a job: which cover its work area, which
   cover its location (coverage bubble), and OOH eligibility for its priority. Used
   by the job-card send modal and the out-of-hours suggestion push. Deterministic —
   area keyword match + straight-line distance, no AI. */
async function subcontractorSuggestions(env, tid, job) {
  const cfg = await getSubconConfig(env, tid);
  const areas = await getWorkAreas(env, tid);
  let areaId = String(job.workArea || "").trim(), areaName = "";
  if (areaId) { const a = areas.find(x => x.id === areaId); if (a) areaName = a.name; else areaId = ""; }
  if (!areaId) { const inf = inferAreaKw(job.description || "", areas); if (inf) { areaId = inf.id; areaName = inf.name; } }
  let jc = null; try { jc = await jobCoordServer(env, job); } catch {}
  const list = [];
  for (const k of Object.keys(cfg)) {
    const sc = cfg[k]; if (!sc.active || !sc.to) continue;
    const matchArea = !!(areaId && sc.areas.includes(areaId));
    let distance = null, inCoverage = true; const coversEverywhere = !sc.radiusMiles;
    if (sc.radiusMiles > 0) {
      let bc = (isFinite(sc.base.lat) && sc.base.lat != null) ? [sc.base.lat, sc.base.lng] : null;
      if (!bc && sc.base.postcode) { try { bc = await geocodePcServer(sc.base.postcode); } catch {} }
      if (bc && jc) { distance = Math.round(haversineMi(bc, jc) * 10) / 10; inCoverage = distance <= sc.radiusMiles; }
      else inCoverage = false;   // radius set but we can't place one end → treat as outside, flag it
    }
    const oohThisPriority = sc.ooh && (!sc.oohPriorities.length || sc.oohPriorities.includes(job.priority));
    const score = (matchArea ? 2 : 0) + (inCoverage ? 1 : 0) + (oohThisPriority ? 0.5 : 0);
    list.push({ key: k, name: sc.name, to: sc.to, trade: sc.trade, areas: sc.areas, matchArea, inCoverage, coversEverywhere, distance, radiusMiles: sc.radiusMiles, ooh: sc.ooh, oohThisPriority, score });
  }
  list.sort((a, b) => b.score - a.score || (a.distance ?? 1e9) - (b.distance ?? 1e9) || a.name.localeCompare(b.name));
  return { areaId, areaName, hasJobCoords: !!jc, suggestions: list };
}
function escH(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
/* The subcontractor order email — same layout + wording the Zap sent. The Order
   No is OUR PO number (raised in the PO system, padded to the subcontractor's
   width — e.g. Metro Rod's 6 digits), passed in as `poRef`; it falls back to the
   client's incident ref only if no PO was raised (shouldn't happen in practice). */
// Signed link for a subcontractor to say they can't take a job (30 days). The key
// carries job|subKey|poRef|test; test links render the page but record nothing.
// No signing secret → no link (an unsigned link would let anyone decline any job).
export async function subconReplyUrl(env, origin, jobId, key, poRef, test) {
  const { fileSigningEnabled } = await import("../lib/filesign.js");
  if (!fileSigningEnabled(env)) return null;
  return signedFileUrl(env, origin, "/sla/subcon-reply", [jobId, key, poRef, test ? 1 : 0].join("|"), 30 * 86400);
}
function subconReplyPage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mostlane — ${escH(title)}</title></head>
<body style="margin:0;background:#eef1f5;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c2733">
<div style="max-width:520px;margin:24px auto;padding:0 16px"><div style="background:#fff;border:1px solid #e2e6ec;border-radius:16px;padding:22px">
<div style="background:#15599d;color:#fff;border-radius:12px;padding:14px 18px;font-weight:700;margin-bottom:16px">Mostlane</div>
<h1 style="font-size:20px;margin:0 0 10px">${escH(title)}</h1><div style="font-size:15px;line-height:1.5;color:#33424f">${body}</div>
<p style="font-size:12px;color:#9aa5b1;margin-top:22px">Mostlane Ltd · PO15 5RQ</p></div></div></body></html>`;
}
// The job text a subcontractor should see: the description minus the portal's own
// linking notes ("↩ Re-assigned incident — follows our earlier visit …") which are
// for the office, not for a third party.
/* ── Follow-on works: a SECOND order to the same subcontractor on the same job ──
   They attended, the job was completed/closed, they quoted for more, and the office
   wants them to proceed. followOnState() reads where the job is:
     prior  — a sent record we'd be following on from (must be marked done)
     retry  — a follow-on whose email failed (no sentAt) — a re-press continues it
   followOnDefaultDetails() is the text the office starts from (always editable). */
export function followOnState(job, wanted) {
  const sc = job && job.subcontract;
  const prior = !!(sc && sc.sentAt);
  const retry = !!(sc && sc.followOn && !sc.sentAt);
  return { prior, retry, on: retry || (wanted === true && prior), sc };
}
export function followOnPrevRef(job, digits) {
  const sc = job && job.subcontract;
  if (sc && sc.sentAt) return sc.poRef || (sc.poNumber ? formatPoRef(sc.poNumber, digits) : "");
  const h = (job && job.subcontractHistory) || [];
  const last = h[h.length - 1];
  return last ? (last.poRef || (last.poNumber ? formatPoRef(last.poNumber, digits) : "")) : "";
}
export function followOnDefaultDetails(job, prevRef) {
  const sc = job && job.subcontract;
  if (sc && sc.followOn && !sc.sentAt && sc.details) return String(sc.details);   // a failed attempt's text
  return "Please proceed with the works on your quotation" + (prevRef ? ", following your visit under our order " + prevRef : "") + "." +
    "\n\nOriginal job: " + subconDetails(job);
}
// The PO system's own spelling of a subcontractor ("Metrorod") so every PO for one
// firm lands under ONE supplier name, whatever the portal's routing list calls it.
async function poSupplierName(env, name) {
  try {
    const { listPoSubcontractorNames } = await import("./po.js");
    const k = subKey(name);
    const hit = (await listPoSubcontractorNames(env)).find(n => subKey(n) === k);
    return hit || name;
  } catch { return name; }
}

export function subconDetails(job) {
  return String((job && job.description) || "").split(/\r?\n/)
    .filter(l => !/^\s*↩/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function buildMetroRodEmail(job, hours, poRef, sc, opts = {}) {
  const f = (sc && sc.fields) ? sc.fields : {};
  const on = k => f[k] !== false;   // default every field ON when not configured
  const ref = String(poRef || job.helpdeskRef || job.id || "").trim();
  // The Concerto incident number — shown quietly in the footer so the office can
  // search their mail trail by it. Deliberately NOT near the PO/Order No, and never
  // labelled as an order, so a subcontractor doesn't confuse it with the PO number.
  const ik = incidentKey(job.helpdeskRef);
  const incident = ik ? (ik.inc + (ik.suf ? "/" + ik.suf : "")) : "";
  const pc = String(job.postcode || "").trim().toUpperCase();
  const hrs = Number(hours) || 0;
  const autoTarget = hrs ? (hrs % 24 === 0 && hrs >= 48 ? (hrs / 24) + " Days" : hrs + " Hours") : "";
  // The office can override the response time per email (opts.target); "" hides it.
  const target = opts.poDone ? "" : (opts.target != null) ? String(opts.target).trim().slice(0, 60) : autoTarget;
  // Follow-on works (opts.followOn): a second order on the SAME job after their
  // first visit — "proceed with your quote". Never worded as an emergency call-out.
  const fo = opts.followOn ? opts.followOn : null;
  // A PO sent after the event (opts.poDone): they have already done the work, so
  // this only gives them our PO number to invoice against — never "please attend".
  const poDone = !!opts.poDone && !fo;
  const urgency = fo ? "Follow-on works" : poDone ? "Purchase order" : /priority\s*1/i.test(job.priority || "") ? "Emergency" : (job.priority || "Job");
  const subject = `Mostlane - ${urgency} - Order ${ref}${pc ? " at " + pc : ""}${incident ? ` [${incident}]` : ""}`;
  const code = String(job.siteCode || "").trim();
  const codePart = /^\d{1,3}$/.test(code) ? code.padStart(4, "0") : code;
  // Brand prefix by site type (Jamie's spec) — e.g. "Starbucks" for a Cobra site.
  // Shown on BOTH the Site line and the Address; skipped where the text already has it.
  const addrPrefix = opts.addrPrefix ? String(opts.addrPrefix).trim() : "";
  const norm = s => String(s).toLowerCase().replace(/[\s'’,.]/g, "");
  // Site line: "<code> <Brand> — <name>" (e.g. "9639 Starbucks — Taunton DTU"), or just
  // "<code> <name>" when the name already carries the brand ("Starbucks Wincanton").
  const siteNameRaw = String(job.siteName || "").trim();
  let siteNameShown = siteNameRaw;
  if (addrPrefix && !norm(siteNameRaw).includes(norm(addrPrefix)))
    siteNameShown = siteNameRaw ? addrPrefix + " — " + siteNameRaw : addrPrefix;
  const site = [codePart, siteNameShown].filter(Boolean).join(" ");
  // The address box always carries the postcode (it used to be in the subject only).
  let addr = String(job.address || job.siteName || "").trim();
  // Skipped when the address already leads with the brand (don't double-prefix).
  if (addrPrefix) {
    if (!norm(addr).startsWith(norm(addrPrefix))) addr = addr ? addrPrefix + ", " + addr : addrPrefix;
  }
  if (pc && !addr.toUpperCase().replace(/\s/g, "").includes(pc.replace(/\s/g, ""))) addr = addr ? addr + ", " + pc : pc;
  const details = opts.details != null ? String(opts.details) : subconDetails(job);
  const box = (label, val, big = true) => `<table style="width:100%;background:#f3f6fa;border-radius:12px;margin-bottom:10px"><tr><td style="padding:14px 18px"><div style="font-size:12px;color:#7a8794;text-transform:uppercase;letter-spacing:.04em">${escH(label)}</div><div style="font-size:${big ? 16 : 15}px;${big ? "font-weight:600;color:#1c2733" : "color:#33424f;line-height:1.5"};margin-top:3px">${escH(val || "—").replace(/\n/g, "<br>")}</div></td></tr></table>`;
  const boxes = [
    on("site") && box("Site", site),
    on("address") && box("Address", addr),
    on("phone") && box("Phone", job.telephone),
    (on("target") && target) && box("Target", target),
    (fo && fo.quoteRef) && box("Your quote ref", fo.quoteRef),
    (fo && fo.prevRef) && box("Follows our order", fo.prevRef),
    on("description") && box(fo ? "Works to proceed with" : "Details", details, false),
  ].filter(Boolean).join("");
  const headPriority = (on("priority") || on("target"));
  const invoiceBox = ref ? `<table style="width:100%;background:#fff7e6;border:1px solid #f3c969;border-radius:12px;margin:4px 0 10px 0"><tr><td style="padding:14px 18px;font-size:14px;color:#5c3d00;line-height:1.5"><b>Invoicing:</b> all invoices for this job <b>must quote our PO number ${escH(ref)}</b>. Invoices without it cannot be processed.</td></tr></table>` : "";
  const declineBox = (opts.declineUrl && !poDone) ? `<tr><td style="padding:16px 28px 0 28px"><table style="width:100%;border:1px solid #e2e6ec;border-radius:12px"><tr><td style="padding:14px 18px;font-size:14px;color:#33424f;line-height:1.5">We'll take it that you've <b>accepted this job</b> unless you tell us otherwise. If you're unable to attend, please let us know straight away so we can arrange cover:<div style="margin-top:12px"><a href="${escH(opts.declineUrl)}" style="display:inline-block;background:#ffffff;color:#15599d;border:2px solid #15599d;border-radius:10px;padding:10px 18px;font-weight:600;text-decoration:none">We can't take this job</a></div></td></tr></table></td></tr>` : "";
  const html = `<table style="width:100%;background:#eef1f5;margin:0;padding:24px 0"><tr><td align="center"><table style="width:600px;max-width:600px;background:#ffffff;border:1px solid #e2e6ec;border-radius:16px;overflow:hidden;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<tr><td style="padding:24px 28px 0 28px"><table style="width:100%;background:#15599d;border-radius:12px;color:#ffffff;font-weight:600"><tr><td style="padding:16px 20px">${fo ? "Follow-on works — please proceed" : poDone ? "Purchase order for work already done" : headPriority ? (target ? "SLA Response Time Within " + escH(target) : escH(job.priority || "")) : "Mostlane"}</td><td style="padding:16px 20px;text-align:right">Order No ${escH(ref)}</td></tr></table></td></tr>
<tr><td style="padding:18px 28px 4px 28px">${boxes}${invoiceBox}</td></tr>
<tr><td style="padding:14px 28px 0 28px"><div style="font-size:14px;color:#52606d;line-height:1.5">${poDone ? "This is our purchase order for the work above, which you have already carried out. Please send your invoice quoting the PO number.</div></td></tr>" : (fo ? "Please proceed with the works above and confirm the date you will attend." : opts.declineUrl ? "Please attend the above." : "Please attend the above and confirm receipt.") + " Contact the site on the number above to arrange access.</div></td></tr>"}${declineBox}
<tr><td style="padding:22px 28px 28px 28px"><div style="border-top:1px solid #e2e6ec;padding-top:16px;font-size:12px;color:#9aa5b1;line-height:1.6">Mostlane Ltd · Segensworth Business Centre, Fareham, PO15 5RQ<br>Sent from the Mostlane portal.${incident ? "<br>Our job reference: " + escH(incident) : ""}</div></td></tr>
</table></td></tr></table>`;
  return { subject, html, ref, details, target };
}

/* Every job sat with a subcontractor: the portal record (job.subcontract — the Metro
   Rod send or a manual hand-off) PLUS subcontractor purchase orders (po_log
   cost_category='subcontractor', last 180 days), matched to a job by job_id, else
   by the Concerto incident number. A PO that matches no job is still listed. */
export async function subcontractedRows(env, tid, money) {
  const jobs = (await listJobs(env, tid)).filter(j => !j.college);
  const finished = await jobFinishedFor(env, tid);
  const byId = new Map(jobs.map(j => [j.id, j]));
  const byInc = new Map();
  for (const j of jobs) {
    const k = incidentKey(j.helpdeskRef);
    if (!k) continue;
    const list = byInc.get(k.inc) || []; list.push(j); byInc.set(k.inc, list);
  }
  const pickForInc = inc => {
    const list = byInc.get(inc) || [];
    const open = list.filter(j => !finished(j)).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return open[0] || list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
  };
  let pos = [];
  if (env.PO_DB) {
    try {
      const since = new Date(Date.now() - 180 * 864e5).toISOString();
      // Every PO in the window: a subcontractor PO is one CATEGORISED as such, OR one
      // whose supplier is a known subcontractor (before Aug 2026 there was no category,
      // so Metrorod/EPM/… POs were saved as "materials" and would otherwise be missed).
      const all = (await env.PO_DB.prepare("SELECT po_number, issued_at, site, supplier, trade, description, incident_no, job_id, job_ref, cost_ex_vat, engineer_name, office_user_name, cost_category FROM po_log WHERE COALESCE(deleted,0)=0 AND issued_at >= ? ORDER BY issued_at DESC").bind(since).all()).results || [];
      const known = await knownSubconKeys(env, tid);
      pos = all.filter(p => p.cost_category === "subcontractor" || isKnownSubcon(p.supplier, known));
    } catch { pos = []; }
  }
  // A PO with no job is often raised against a PROJECT (engineers may only raise
  // against a live project/vehicle/job) — match its site text to a portal project
  // by project name, project site name or P-number.
  let projects = [];
  try {
    projects = (await env.DB.prepare("SELECT p.id, p.number, p.name, p.status, s.site_name FROM projects p LEFT JOIN sites s ON s.site_number = p.site_number WHERE p.tenant_id = ?").bind(tid).all()).results || [];
  } catch { projects = []; }
  const pn = t => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const projectFor = site => {
    const k = pn(site); if (k.length < 4) return null;
    for (const pr of projects) {
      const keys = [pn(pr.name), pn(pr.site_name), pn(pr.number)].filter(x => x.length >= 4);
      if (keys.some(x => x === k || (x.length >= 8 && k.includes(x)) || (k.length >= 8 && x.includes(k)))) return { id: pr.id, number: pr.number, name: pr.name, status: pr.status };
    }
    return null;
  };
  const poMap = await getPoOnlyClosed(env, tid);
  const stamp = [];   // PO-matched jobs that get their "with a subcontractor" record now
  let df = null;      // site-word frequencies, built only if a PO needs a suggestion
  const rows = new Map();
  const rowFor = (j) => {
    let r = rows.get(j.id);
    if (!r) {
      r = { key: j.id, jobId: j.id, ref: j.helpdeskRef || j.id, siteCode: j.siteCode || "", siteName: j.siteName || "", postcode: j.postcode || "",
        description: String(j.description || "").slice(0, 300), jobStatus: j.status || "", priority: j.priority || "", jobFinished: finished(j),
        drainage: isDrainageJob(j), record: j.subcontract || null, pos: [], subs: [],
        closingNote: (j.closingNote && j.closingNote.text) || "" };
      rows.set(j.id, r);
    }
    return r;
  };
  for (const j of jobs) if (j.subcontract && j.subcontract.sentAt) rowFor(j);
  for (const p of pos) {
    let j = null;
    let how = "";
    if (p.job_id && byId.has(p.job_id)) { j = byId.get(p.job_id); how = "linked"; }
    if (!j && !poMap["nolink:po:" + p.po_number]) {
      // Try every incident-like number the PO carries, in order, until one is a real
      // job: the incident box (often mistyped — "22589/2" for 25589/2), the job ref,
      // then a number the description labels ("FOR JOB 25589/2", "Incident - 30389").
      const cands = [p.incident_no, p.job_ref];
      const re = /(?:incident|job|ref(?:erence)?)\D{0,6}(\d{5,8}(?:\/\d{1,3})?)/gi; let mm;
      while ((mm = re.exec(String(p.description || "")))) cands.push(mm[1]);
      for (const c of cands) { const k = incidentKey(c); if (!k) continue; j = pickForInc(k.inc); if (j) { how = "incident"; break; } }
    }
    const po = { number: p.po_number, match: how, issuedAt: p.issued_at, supplier: p.supplier || "", trade: p.trade || "", description: String(p.description || "").slice(0, 200), by: p.office_user_name || p.engineer_name || "", ...(money ? { cost: p.cost_ex_vat == null ? null : Number(p.cost_ex_vat) } : {}) };
    if (j) {
      const r0 = rowFor(j);
      r0.pos.push(po);
      if (!j.subcontract && p.supplier) {
        j.subcontract = poSubconRecord(p, finished(j), "system");
        r0.record = j.subcontract;
        stamp.push(j);
      }
    }
    else rows.set("po:" + p.po_number, { key: "po:" + p.po_number, jobId: null, ref: p.incident_no || p.job_ref || "", siteCode: "", siteName: p.site || "", postcode: "",
      description: String(p.description || "").slice(0, 300), jobStatus: "", priority: "", jobFinished: false, drainage: false, record: null, pos: [po], subs: [],
      closingNote: "", project: projectFor(p.site) });
    const pr = rows.get("po:" + p.po_number);
    if (pr && !j && !pr.project) pr.suggest = suggestJobsForPo(p, jobs, df || (df = siteWordFreq(jobs)));
  }
  for (const j of stamp) {
    try { const fresh = await getJob(env, tid, j.id); if (fresh && !fresh.subcontract) { fresh.subcontract = j.subcontract; await saveJob(env, tid, fresh); } } catch {}
  }
  // Jobs with a subcontractor that haven't been moved into "Sent to Subcontractor" yet
  // (sent before the category existed, or matched from a PO) — once each; an office
  // status change afterwards is never overridden (statusSet).
  for (const r of rows.values()) {
    const rec = r.record;
    if (!r.jobId || !rec || rec.statusSet || r.jobFinished || (rec.status || "open") !== "open") continue;
    const jj = byId.get(r.jobId);
    if (jj && assignedList(jj).length) continue;   // one of OUR engineers is booked on it too — leave its status alone
    try { const nj = await toSubconStatus(env, tid, r.jobId, "system", null); if (nj) { r.record = nj.subcontract; r.jobStatus = nj.status; } } catch {}
  }
  const now = Date.now();
  const list = [...rows.values()].map(r => {
    const names = new Map();
    if (r.record && r.record.name) names.set(subKey(r.record.name), r.record.name);
    for (const p of r.pos) if (p.supplier && !names.has(subKey(p.supplier))) names.set(subKey(p.supplier), p.supplier);
    r.subs = [...names.values()];
    r.subKeys = [...names.keys()];
    const starts = [r.record && r.record.sentAt, ...r.pos.map(p => p.issuedAt)].filter(Boolean).sort();
    r.since = starts[0] || null;
    r.sentBy = (r.record && r.record.sentBy) || (r.pos[0] && r.pos[0].by) || "";
    const rs = r.record && r.record.status;
    // done / returned set by the office win; else a finished job = done; a PO with
    // no job stays open until the office closes it (there's nothing else to read).
    r.state = rs === "done" || rs === "returned" ? rs : r.jobFinished ? "done" : "open";
    r.closedAt = (r.record && r.record.closedAt) || null;
    r.days = r.since ? Math.max(0, Math.floor((now - Date.parse(r.since)) / 864e5)) : null;
    const ik = incidentKey(r.ref);
    r.incident = ik ? (ik.inc + (ik.suf ? "/" + ik.suf : "")) : "";
    if (money) {
      const priced = r.pos.filter(p => p.cost != null); r.poTotal = priced.reduce((a, p) => a + p.cost, 0); r.poUnpriced = r.pos.length - priced.length;
      r.recordCost = r.record && r.record.cost != null ? Number(r.record.cost) : null;
      r.cost = r.poTotal + (r.recordCost || 0);
    } else if (r.record) { r.record = { ...r.record }; delete r.record.cost; }
    return r;
  }).sort((a, b) => String(b.since || "").localeCompare(String(a.since || "")));
  // a PO-only row closed by the office is remembered in app_config (no job to stamp)
  const poClosed = poMap;
  for (const r of list) if (!r.jobId && poClosed[r.key]) { r.state = poClosed[r.key].status; r.closedAt = poClosed[r.key].at; }
  return { rows: list };
}
// ── "Sent to Subcontractor" status ─────────────────────────────────────────────
// Sending / handing a job to a subcontractor moves it into this category (once — a
// later manual status change by the office is never overridden: subcontract.statusSet).
// Coming back to us restores the status it had before; Done by them → Complete.
export const SUBCON_STATUS = "Sent to Subcontractor";
async function toSubconStatus(env, tid, id, by, ctx) {
  const job = await getJob(env, tid, id);
  if (!job || !job.subcontract || job.subcontract.statusSet) return job;
  const finished = await jobFinishedFor(env, tid);
  if (finished(job)) return job;
  job.subcontract.statusSet = true;
  if (job.status !== SUBCON_STATUS) job.subcontract.prevStatus = job.status || "Pending";
  await saveJob(env, tid, job);
  if (job.status === SUBCON_STATUS) return job;
  return (await patchJob(env, tid, id, { status: SUBCON_STATUS, changedBy: by || "system" }, ctx)) || job;
}
async function fromSubconStatus(env, tid, id, by, ctx, prev) {
  const job = await getJob(env, tid, id);
  if (!job || job.status !== SUBCON_STATUS) return job;
  const back = prev || (job.subcontract && job.subcontract.prevStatus) || "Pending";
  return (await patchJob(env, tid, id, { status: back === SUBCON_STATUS ? "Pending" : back, changedBy: by || "system" }, ctx)) || job;
}
// A job.subcontract record built from a subcontractor PO (no email was sent from
// the portal) — what the SLA board tag + job-card banner read.
function poSubconRecord(p, finished, by) {
  const name = String(p.supplier || "").trim().slice(0, 80);
  const at = p.issued_at && !isNaN(Date.parse(p.issued_at)) ? new Date(p.issued_at).toISOString() : new Date().toISOString();
  const r = { key: subKey(name), name, sentAt: at, sentBy: "purchase order", manual: true, fromPo: true, poNumber: p.po_number, poRef: String(p.po_number), status: finished ? "done" : "open" };
  if (finished) { r.closedAt = new Date().toISOString(); r.closedBy = by || "system"; }
  return r;
}
// Normalised keys of every subcontractor we know of — the PO system's own list plus
// the portal's subcontractor routing config.
async function knownSubconKeys(env, tid) {
  const names = [];
  try { const { listPoSubcontractorNames } = await import("./po.js"); names.push(...await listPoSubcontractorNames(env)); } catch {}
  try { const cfg = await getSubconConfig(env, tid); for (const k of Object.keys(cfg || {})) names.push(cfg[k] && cfg[k].name || k); } catch {}
  return subconKeysFromNames(names);
}
const SUBKEY_STOP = new Set(["the", "mr", "mrs", "ms", "and", "ltd", "limited", "services", "service", "group", "uk"]);
// full = whole-name keys; first = each name's first real word (e.g. "EPM" from
// "EPM Plumbing & Heating"), matched EXACTLY so initials never swallow other names.
export function subconKeysFromNames(names) {
  const norm = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const full = new Set(), first = new Set();
  for (const n of names) {
    const k = norm(n); if (k.length >= 3) full.add(k);
    const w = String(n || "").toLowerCase().split(/[^a-z0-9]+/).filter(x => x && !SUBKEY_STOP.has(x))[0];
    if (w && w.length >= 3) first.add(w);
  }
  return { full: [...full], first: [...first] };
}
// A PO supplier is a subcontractor when its name matches one we know: the same key,
// one containing the other ("Showerman" ⊂ "The Shower Man", "Montrose" ⊂ "Montrose
// Glass"), or exactly a subcontractor's first word ("EPM").
export function isKnownSubcon(supplier, keys) {
  const k = String(supplier || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (k.length < 3) return false;
  if (keys.first.includes(k)) return true;
  return keys.full.some(x => x === k || (x.length >= 4 && k.length >= 4 && (k.includes(x) || x.includes(k))));
}
// A subcontractor PO with no incident number: which live job is it most likely for?
// Suggestion only (the office confirms with 🔗 Link) — never auto-linked, because a
// wrong link puts the cost on the wrong job. Scores the SITE (store code, or the
// distinctive words both names share — words common to many sites count little),
// the DATE (job raised up to 120 days before the PO, or within 3 days after) and the
// WORK (description words in common, spaces ignored so "striplights"="strip lights").
const PO_SUG_STOP = new Set(["road", "street", "lane", "avenue", "close", "drive", "park", "retail", "store", "shop", "the", "and", "coop", "operative", "cooperative", "funeralcare", "funeral", "starbucks", "branch", "unit", "site", "with", "from", "attend", "attended", "works", "work", "please", "required", "quote", "quotation", "recommended", "needs", "needed", "fixing", "fixed", "repair", "repairs", "engineer", "check", "job", "jobs", "incident", "drainage"]);
export function suggestJobsForPo(po, jobs, df) {
  const words = t => String(t || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length >= 4 && !PO_SUG_STOP.has(w) && !/^\d+$/.test(w));
  const poDate = Date.parse(po.issued_at || "");
  const poSite = String(po.site || "");
  const codeM = /(?:^|\D)(\d{2,4})(?:\D|$)/.exec(poSite);
  const poCode = codeM ? Number(codeM[1]) : null;
  const siteW = [...new Set(words(poSite))];
  const descW = [...new Set(words(po.description))].filter(w => w.length >= 5);
  const out = [];
  for (const j of jobs) {
    const t = Date.parse(j.createdAt || "");
    if (isFinite(poDate) && isFinite(t) && (t > poDate + 3 * 864e5 || t < poDate - 120 * 864e5)) continue;
    const jSite = [j.siteName, j.address, j.helpdeskRef].join(" ");
    const jW = new Set(words(jSite));
    let site = 0; const why = [];
    const jc = /^\d+$/.test(String(j.siteCode || "")) ? Number(j.siteCode) : null;
    if (poCode != null && jc != null && poCode === jc) { site += 3; why.push("same store " + String(jc).padStart(4, "0")); }
    const nameW = new Set(words([j.siteName, j.helpdeskRef].join(" ")));
    const shared = siteW.filter(w => jW.has(w));
    // a word in the job's SITE NAME is real evidence; one only in its address (a town
    // like "Southampton") counts for little
    for (const w of shared) site += (nameW.has(w) ? 1 : 0.3) / Math.max(1, Math.log2(1 + (df.get(w) || 1)));
    if (shared.length) why.push("site: " + shared.join(", "));
    if (site < 0.2) continue;
    const jd = String(j.description || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    // the PO's site box often holds the work too ("Eastney Funeral - New Door")
    const work = [...new Set([...descW, ...siteW.filter(w => !jW.has(w))])].filter(w => jd.includes(w));
    if (site < 0.6 && !work.length) continue;   // a weak site match needs the work to agree too
    if (work.length) why.push("work: " + work.join(", "));
    const days = isFinite(poDate) && isFinite(t) ? Math.round((poDate - t) / 864e5) : null;
    const score = site + work.length * 1.5 + (days != null ? Math.max(0, 1 - Math.abs(days) / 60) : 0);
    out.push({ jobId: j.id, ref: j.helpdeskRef || j.id, siteName: j.siteName || "", status: j.status || "", createdAt: j.createdAt || null, score: Math.round(score * 100) / 100, why: why.join(" · ") + (days != null ? " · job raised " + (days >= 0 ? days + "d before the PO" : -days + "d after") : "") });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3);
}
// How many jobs' site text contains each word (rare words are better evidence).
export function siteWordFreq(jobs) {
  const df = new Map();
  for (const j of jobs) {
    const seen = new Set(String([j.siteName, j.address, j.helpdeskRef].join(" ")).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length >= 4));
    for (const w of seen) df.set(w, (df.get(w) || 0) + 1);
  }
  return df;
}
async function getPoOnlyClosed(env, tid) {
  try { const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:subconpo:" + tid).first(); return row ? JSON.parse(row.value) || {} : {}; } catch { return {}; }
}

function decorateJobWithLiveSla(job) {
  const target = Date.parse(job.targetAt);
  const state = (job.status === "Closed Jobs" || job.status === "Complete" || job.status === "Cancelled")
    ? "OK" : (Date.now() > target ? "BREACHED" : "OK");
  // Release info for the office board (engineers never receive hidden jobs, so
  // this only surfaces on the admin views): mode, computed instant, label.
  let releaseView;
  if (job.seriesSkipped) {
    releaseView = { mode: "skipped", at: null, label: "Skipped — engineer had another job that day", series: true };
  } else if (job.release && job.release.mode && job.release.mode !== "now") {
    const t = releaseInstant(job);
    releaseView = { mode: job.release.mode, at: t ? new Date(t).toISOString() : null, label: releaseLabel(job), series: !!job.seriesId };
  }
  return { ...job, releaseView, drainage: isDrainageJob(job), sla: { state, now: new Date().toISOString() } };
}

/* ================= CONFIG (D1) ================= */

const DEFAULT_CONFIG = {
  priorities: {
    "Priority 1": { hours: 4 },
    "Priority 2": { hours: 24 },
    "Priority 3": { hours: 72 },
    "Priority 4": { hours: 168 }
  }
};

// Auto-assign config for INCOMING jobs (set on SLA Settings):
//   { engineer, priorities, mode:"always"|"windows", windows:[{days:[0-6], from,to, engineer}] }.
// mode "always" (or absent) = `engineer` gets every matching job. mode "windows" =
// only inside a day/time window (Europe/London) does auto-assign fire, to the
// window's engineer (blank → the default `engineer`); outside all windows → left
// unallocated. Fully backward-compatible with the old { engineer, priorities } shape.
async function getInboundAssign(env, tid) {
  try {
    const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:inboundAssign:" + tid).first();
    return row ? JSON.parse(row.value) : null;
  } catch { return null; }
}
function hhmmToMin(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
// Resolve which engineer (if any) an incoming job should auto-assign to, given the
// config + the job's priority + the CURRENT Europe/London day & time.
function inboundEngineerFor(cfg, priority) {
  if (!cfg) return "";
  if (cfg.priorities && cfg.priorities.length && !(priority && cfg.priorities.includes(priority))) return "";
  if ((cfg.mode || "always") !== "windows") return cfg.engineer || "";
  const { dow, hour, minute } = londonNow();
  const nowMin = hour * 60 + minute;
  for (const w of (cfg.windows || [])) {
    if (!Array.isArray(w.days) || !w.days.includes(dow)) continue;
    const f = hhmmToMin(w.from), t = hhmmToMin(w.to);
    if (f == null || t == null) continue;
    const inWin = f <= t ? (nowMin >= f && nowMin < t) : (nowMin >= f || nowMin < t); // overnight window
    if (inWin) return w.engineer || cfg.engineer || "";
  }
  return "";
}

async function getConfig(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'sla_config'").bind(tenantId).first();
  return row ? JSON.parse(row.value) : DEFAULT_CONFIG;
}

async function setConfig(env, tenantId, body) {
  const merged = { ...DEFAULT_CONFIG, ...body };
  const db = tenantDB(env, tenantId);
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla_config', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(tenantId, JSON.stringify(merged)).run();
  return merged;
}

/* Custom job categories (extra statuses defined by the office). Stored in
   app_config key 'sla_categories' as [{name, colour}]. They behave exactly like
   built-in statuses everywhere (chips, filters, mark-as, job-view). A custom
   name may never shadow a built-in status, and duplicates collapse. */
/* Job Sheet field visibility (routes/job-pdf.html). The canonical field list +
   sensible per-copy defaults live here; the stored app_config 'sla_sheet_config'
   only overrides the booleans, so new fields appear automatically. */
const SHEET_FIELDS = [
  { key: "jobId",         label: "Job ID / reference",     m: true,  c: true  },
  { key: "jobDate",       label: "Job date",               m: true,  c: true  },
  { key: "priority",      label: "Priority",               m: true,  c: true  },
  { key: "status",        label: "Status",                 m: true,  c: true  },
  { key: "customer",      label: "Customer",               m: true,  c: true  },
  { key: "contactPerson", label: "Site contact person",    m: true,  c: true  },
  { key: "contactPhone",  label: "Site contact telephone", m: true,  c: true  },
  { key: "contactEmail",  label: "Site contact email",     m: true,  c: true  },
  { key: "siteAddress",   label: "Site address",           m: true,  c: true  },
  { key: "jobName",       label: "Job name",               m: true,  c: true  },
  { key: "engineer",      label: "Engineer",               m: true,  c: true  },
  { key: "description",   label: "Job description",         m: true,  c: true  },
  { key: "sla",           label: "SLA status",             m: true,  c: false },
  { key: "timeSpent",     label: "Time on job (travel / on-site / total)", m: true, c: false },
  { key: "timeline",      label: "Activity timeline",      m: true,  c: false },
  { key: "notes",         label: "Engineer notes",         m: true,  c: true  },
  { key: "riskAssessment",label: "Risk assessment",        m: true,  c: false },
  { key: "photos",        label: "Photos",                 m: true,  c: true  },
  { key: "signature",     label: "Customer signature",     m: true,  c: true  },
];

async function getSheetConfig(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'sla_sheet_config'").bind(tenantId).first();
  let saved = {};
  try { saved = row ? JSON.parse(row.value) : {}; } catch { saved = {}; }
  if (!saved || typeof saved !== "object") saved = {};
  return SHEET_FIELDS.map(f => {
    const s = saved[f.key] || {};
    return {
      key: f.key, label: f.label,
      mostlane: typeof s.mostlane === "boolean" ? s.mostlane : f.m,
      client:   typeof s.client   === "boolean" ? s.client   : f.c,
    };
  });
}

async function setSheetConfig(env, tenantId, fields) {
  const db = tenantDB(env, tenantId);
  const valid = new Set(SHEET_FIELDS.map(f => f.key));
  const arr = Array.isArray(fields)
    ? fields
    : Object.keys(fields || {}).map(k => Object.assign({ key: k }, fields[k]));
  const map = {};
  for (const f of arr) {
    if (f && valid.has(f.key)) map[f.key] = { mostlane: !!f.mostlane, client: !!f.client };
  }
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla_sheet_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(tenantId, JSON.stringify(map)).run();
  return getSheetConfig(env, tenantId);
}

async function getCategories(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'sla_categories'").bind(tenantId).first();
  let cats;
  try { cats = row ? JSON.parse(row.value) : []; } catch { cats = []; }
  if (!Array.isArray(cats)) cats = [];
  const seen = new Set();
  const out = [];
  for (const c of cats) {
    const name = String((c && c.name) || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    if (CANONICAL_STATUSES.some(s => s.toLowerCase() === key)) continue;
    seen.add(key);
    const colour = /^#[0-9a-fA-F]{6}$/.test(String((c && c.colour) || "")) ? c.colour : "#64748b";
    out.push({ name, colour, done: !!(c && c.done) });
  }
  // The built-in "Sent to Subcontractor" category is always there (it can be
  // recoloured, never removed) — sending a job to a subcontractor moves it here.
  const sys = out.find(c => c.name.toLowerCase() === SUBCON_STATUS.toLowerCase());
  if (sys) { sys.name = SUBCON_STATUS; sys.done = false; sys.system = true; }
  else out.push({ name: SUBCON_STATUS, colour: "#7c3aed", done: false, system: true });
  return out;
}

async function setCategories(env, tenantId, list) {
  const seen = new Set();
  const clean = [];
  for (const c of (Array.isArray(list) ? list : [])) {
    const name = String((c && c.name) || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    if (CANONICAL_STATUSES.some(s => s.toLowerCase() === key)) continue;   // never shadow a built-in
    seen.add(key);
    const colour = /^#[0-9a-fA-F]{6}$/.test(String((c && c.colour) || "")) ? c.colour : "#64748b";
    clean.push({ name, colour, done: !!(c && c.done) });
  }
  const db = tenantDB(env, tenantId);
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla_categories', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(tenantId, JSON.stringify(clean)).run();
  return clean;
}

/* ================= Areas of work + engineer skills =================
   sla_work_areas = [{id,name,colour}] ; sla_eng_skills = {normUsername:{areaId:1-5}}
   Used to match a job's workArea to engineers competent in it (scheduler). */
const areaSlug = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || ("area-" + crypto.randomUUID().slice(0, 6));
// The default list IS the shared work-type taxonomy (lib/worktypes.js — 49 types in
// 13 trade groups, each with a description of what it covers and what it doesn't).
const GROUP_COLOUR = {
  "Drainage": "#0e7490", "Plumbing & water": "#2563eb", "Heating, cooling & gas": "#dc2626", "Electrical": "#ca8a04",
  "Fire safety": "#b91c1c", "Doors, windows & security": "#7c3aed", "Building fabric": "#78716c", "Roofs & external": "#15803d",
  "Fixtures & fittings": "#a16207", "Equipment & systems": "#0f766e", "Hygiene & environment": "#65a30d", "Compliance & testing": "#1e3a8a", "Other": "#64748b",
};
const DEFAULT_WORK_AREAS = WORK_TYPES.map(t => ({ id: t.id, name: t.name, group: t.group, description: t.description, colour: GROUP_COLOUR[t.group] || "#64748b" }));

// ── EM (emergency-lighting) certificate "set numbers" per store ─────────────
// The EM cert filename ends "<setNumber>-<YY>" (e.g. "0177-25"). The set number
// usually equals the store code but genuinely differs for renumbered sites, so
// it's extracted from the saved compliance certs (repeatable each year).
function emSetFromKey(r2key) {
  const name = String(r2key || "").split("/").pop() || "";
  const n = name.replace(/^\d+-/, "");   // strip the leading upload timestamp
  const m = n.match(/(\d{3,5})[-.](?:DEC)?(\d{2})[A-Za-z]?(?:_\d+)?_?\.pdf$/i);
  return m ? { set: m[1], year: Number(m[2]) } : null;
}
// Read the EM certificate number STRAIGHT FROM THE PDF CONTENT (authoritative).
// The filename is only a proxy — some certs were filed under the wrong store or
// carry no number at all — so where the filename disagrees with the store code
// we open the certificate itself (pdfExtractText + certNumberFromText live in
// lib/pdftext.js — pure WebCrypto/DecompressionStream, no PDF library).
async function emSetFromPdf(env, r2key) {
  try {
    if (!env.JOB_FILES) return null;
    const obj = await env.JOB_FILES.get(r2key);
    if (!obj) return null;
    const buf = await obj.arrayBuffer();
    if (!buf || buf.byteLength > 4 * 1024 * 1024) return null;   // guard huge files
    return certNumberFromText(await pdfExtractText(buf));
  } catch { return null; }
}
async function getEmSets(env, tid) {
  const db = tenantDB(env, tid);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:emsets:" + tid).first();
  let m; try { m = row ? JSON.parse(row.value) : {}; } catch { m = {}; }
  return (m && typeof m === "object") ? m : {};
}
async function rebuildEmSets(env, tid) {
  const db = tenantDB(env, tid);
  let rows = [];
  try { rows = (await db.prepare("SELECT code, r2_key FROM compliance_files WHERE type='em'").all()).results || []; } catch {}
  const best = {};   // code -> {set, year, key} — keep the latest-year cert per store
  for (const r of rows) {
    const p = emSetFromKey(r.r2_key);
    const year = p ? p.year : -1;
    if (!best[r.code] || year > best[r.code].year) best[r.code] = { set: p ? p.set : null, year, key: r.r2_key };
  }
  const map = {}, mismatches = [];
  let pdfReads = 0; const MAX_PDF = 90;
  for (const code of Object.keys(best)) {
    const b = best[code];
    let set = b.set, source = "filename";
    // When the filename number is missing or disagrees with the store code, the
    // printed certificate number is authoritative — open the PDF and read it.
    if ((!set || set !== code) && pdfReads < MAX_PDF) {
      pdfReads++;
      const fromPdf = await emSetFromPdf(env, b.key);
      if (fromPdf && fromPdf.set) { set = fromPdf.set; source = "certificate"; }
    }
    if (!set) set = code;                 // last resort: assume the set == store code
    map[code] = set;
    if (set !== code) mismatches.push({ code, set, source });
  }
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, "sla:emsets:" + tid, JSON.stringify(map)).run();
  return { count: Object.keys(map).length, mismatches, pdfReads };
}

// ── Per-engineer fallback jobs (config + the daily cron that assigns them) ──
const FALLBACK_KEY = tid => "sla:fallbacks:" + tid;
async function getFallbacks(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, FALLBACK_KEY(tenantId)).first();
  let c; try { c = row ? JSON.parse(row.value) : null; } catch { c = null; }
  if (!c || typeof c !== "object") c = {};
  return { enabled: !!c.enabled, startHour: Number.isFinite(Number(c.startHour)) ? Number(c.startHour) : 8,
    byEngineer: (c.byEngineer && typeof c.byEngineer === "object") ? c.byEngineer : {},
    // Engineers OMITTED from the no-job reminder + auto-assign (normId list) —
    // e.g. apprentices, managers, anyone not on the daily fallback cycle.
    exclude: Array.isArray(c.exclude) ? c.exclude.map(x => normId(x)).filter(Boolean) : [],
    // Existing jobs the office has ADDED to the fallback list (job ids). The pool
    // the per-engineer dropdown offers = these + the dormant standby templates.
    pool: Array.isArray(c.pool) ? c.pool.map(String) : [] };
}
async function setFallbacks(env, tenantId, body) {
  const cur = await getFallbacks(env, tenantId);
  const out = { enabled: body.enabled !== undefined ? !!body.enabled : cur.enabled,
    startHour: Number.isFinite(Number(body.startHour)) ? Math.max(0, Math.min(23, Number(body.startHour))) : cur.startHour,
    byEngineer: {},
    exclude: Array.isArray(body.exclude) ? [...new Set(body.exclude.map(x => normId(x)).filter(Boolean))] : cur.exclude,
    pool: Array.isArray(body.pool) ? [...new Set(body.pool.map(String).filter(Boolean))] : cur.pool };
  // Each field engineer's fallback is now a reference to a DORMANT fallback job
  // (from the pool) — pick one per engineer, cloned live when they've no work.
  const src = (body.byEngineer && typeof body.byEngineer === "object") ? body.byEngineer : cur.byEngineer;
  for (const k of Object.keys(src || {})) {
    const e = src[k] || {};
    const jobId = String(e.jobId || "").trim();
    if (!jobId) continue;   // no chosen fallback job → drop the row
    out.byEngineer[normId(k)] = { jobId, active: e.active === false ? false : true };
  }
  const db = tenantDB(env, tenantId);
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, FALLBACK_KEY(tenantId), JSON.stringify(out)).run();
  return out;
}
// Current Europe/London wall-clock parts.
function londonNow() {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date()).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { dow: dowMap[p.weekday], hour: Number(p.hour === "24" ? 0 : p.hour), minute: Number(p.minute), date: `${p.year}-${p.month}-${p.day}` };
}
// The next WORKING day (Mon–Fri) strictly after `dateStr` (YYYY-MM-DD, London).
// Non-working dates (bank holidays + company shutdown days) around a year, from
// the Holidays admin's app_config lists. Used so the fallback sweep skips them
// like it skips weekends.
async function fallbackHolidaySet(env, tid, year) {
  const db = tenantDB(env, tid);
  const set = new Set();
  for (const key of [`holiday:bankholidays:${year}`, `holiday:shutdown:${year}`, `holiday:bankholidays:${year + 1}`, `holiday:shutdown:${year + 1}`]) {
    try {
      const r = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first();
      if (r && r.value) { const arr = JSON.parse(r.value); if (Array.isArray(arr)) arr.forEach(x => { const d = (x && x.date) || x; if (d) set.add(String(d).slice(0, 10)); }); }
    } catch {}
  }
  return set;
}
function nextWorkingDay(dateStr, holidays) {
  const d = new Date(dateStr + "T12:00:00Z");
  do { d.setUTCDate(d.getUTCDate() + 1); }
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || (holidays && holidays.has(d.toISOString().slice(0, 10))));
  return d.toISOString().slice(0, 10);
}
// London-local ISO instant for a date + hour (minute 0).
/* ───────────── College days (an apprentice's day at college) ─────────────
   Set up per person in Daily Labour → People (dates, hours, place). Daily Labour
   pre-enters the day as "College / training"; THIS side puts a place-holder job
   on the scheduler for each date so the office always sees where the person is:
     • id  college:<normId(username)>:<YYYY-MM-DD>  (stable — never a duplicate);
     • hidden from the person until 17:00 on the SUNDAY before that week (a timed
       release — the cron's release sweep sends the usual "job assigned" push);
     • no priority, no SLA, nothing to fill in — it CLOSES ITSELF once the day's
       finish time has passed (sweepCollegeJobs, every cron tick);
     • kept off the job board, the home-page counts, "not attended", nearby-job
       and fill-in suggestions — only GET /sla/jobs?college=1 (the scheduler) and
       the per-engineer views include it. */
export function collegeJobId(username, day) { return `college:${normId(username)}:${day}`; }
// 17:00 London on the Sunday before the week (Mon–Sun) that holds `day`.
export function collegeReleaseAt(day) {
  const d = new Date(day + "T12:00:00Z");
  const back = ((d.getUTCDay() + 6) % 7) + 1;      // Mon → 1 day back … Sun → 7
  d.setUTCDate(d.getUTCDate() - back);
  return new Date(londonInstant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 17, 0)).toISOString();
}
const HM_OK = /^([01]\d|2[0-3]):[0-5]\d$/;
// Create the day's job, or bring an existing one in line with the settings.
// `onlyIfExists` = never (re)create one the office has deleted. A job that is
// already finished or cancelled is left exactly as it is.
export async function upsertCollegeJob(env, tid, spec, opts = {}) {
  const day = String(spec.day || ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !spec.username) return null;
  const id = collegeJobId(spec.username, day);
  const existing = await getJob(env, tid, id);
  if (!existing && opts.onlyIfExists) return null;
  if (existing && DONE_STATES.has(String(existing.status || "").toLowerCase())) return existing;
  const start = HM_OK.test(spec.start || "") ? spec.start : "09:00";
  const finish = HM_OK.test(spec.finish || "") ? spec.finish : "";
  const [y, mo, d] = day.split("-").map(Number);
  const at = hm => { const [h, mi] = hm.split(":").map(Number); return londonInstant(y, mo, d, h, mi); };
  const sMs = at(start); let eMs = finish ? at(finish) : sMs + 8 * 3600000;
  if (eMs <= sMs) eMs = sMs + 8 * 3600000;
  const place = String(spec.place || "").trim() || "College";
  const lines = [`College day — ${place}.`, `${start}${finish ? " to " + finish : ""}.`];
  if (spec.note) lines.push(String(spec.note).trim() + ".");
  if (spec.course) lines.push(String(spec.course).trim());
  lines.push("Nothing to fill in on this job — it closes by itself at the end of the day.");
  return createOrUpdateJobFromPayload(env, tid, {
    id, reference: "🎓 College", description: lines.join("\n"),
    siteName: place, address: String(spec.address || "").trim(), postcode: String(spec.postcode || "").trim(), storeType: "college",
    assignedEngineers: [spec.username], status: "Scheduled",
    scheduledAt: new Date(sMs).toISOString(), scheduledEnd: new Date(eMs).toISOString(), durationMinutes: Math.round((eMs - sMs) / 60000),
    requiresRA: false, requiresSignature: false, requiresPhoto: false, requiresNote: false,
    college: true, collegeFor: spec.username, release: { mode: "at", at: collegeReleaseAt(day) },
    originator: "college", changedBy: "college days",
  });
}
// Take a college day off the scheduler (the date was removed from the person's
// list). A day that has already happened is history and stays.
export async function removeCollegeJob(env, tid, username, day) {
  const id = collegeJobId(username, day);
  const j = await getJob(env, tid, id);
  if (!j || DONE_STATES.has(String(j.status || "").toLowerCase())) return false;
  await tenantDB(env, tid).prepare("DELETE FROM sla_jobs WHERE tenant_id=? AND id=?").bind(tid, id).run();
  return true;
}
// Cron (every tick): a college day whose finish time has passed closes itself —
// nobody taps anything. One small indexed read; usually finds nothing.
export async function sweepCollegeJobs(env, tid = 1, now = new Date()) {
  let rows = [];
  try {
    rows = (await tenantDB(env, tid).prepare(
      "SELECT id FROM sla_jobs WHERE tenant_id=? AND id>='college:' AND id<'college;' AND scheduled_at IS NOT NULL AND scheduled_at<? AND lower(COALESCE(status,'')) NOT IN ('complete','closed jobs','closed','invoiced','cancelled') LIMIT 20"
    ).bind(tid, now.toISOString()).all()).results || [];
  } catch { return { closed: 0 }; }
  let closed = 0;
  for (const r of rows) {
    try {
      const j = await getJob(env, tid, r.id);
      if (!j || !j.college || DONE_STATES.has(String(j.status || "").toLowerCase())) continue;
      const end = Date.parse(j.scheduledEnd || "") || (Date.parse(j.scheduledAt || "") + 8 * 3600000);
      if (!(end <= now.getTime())) continue;
      const at = now.toISOString();
      j.status = "Complete"; j.updatedAt = at;
      if (j.engStatus) for (const k of Object.keys(j.engStatus)) j.engStatus[k] = { status: "Complete", at, by: "college days" };
      j.statusHistory = Array.isArray(j.statusHistory) ? j.statusHistory : [];
      j.statusHistory.push({ status: "Complete", at, by: "college days" });
      j.events = Array.isArray(j.events) ? j.events : [];
      j.events.push({ at, by: "system", type: "note", note: "College day — closed by itself." });
      await saveJob(env, tid, j);
      closed++;
    } catch {}
  }
  return { closed };
}

function londonAtHour(dateStr, hour) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(londonInstant(y, m, d, hour, 0)).toISOString();
}
// Cron: warn the office (15:30 & 18:00) about field engineers with no job for the
// next working day, and at 19:00 assign each still-empty engineer their fallback.
// Runs every 5-min tick; self-gates on London time, deduped per slot per day.
// Fallback notifications (warnings + the auto-assign summary) go ONLY to these
// three (Jamie/Joe/Greg) — no other office user needs to know.
const FALLBACK_NOTIFY = ["Jamie Line", "Joe Line", "Greg Line"];
async function notifyFallbackAdmins(env, tid, payload) {
  const seen = new Set();
  for (const u of FALLBACK_NOTIFY) {
    const k = normId(u); if (seen.has(k)) continue; seen.add(k);
    await sendToUser(env, tid, u, payload).catch(() => {});
  }
}
// Is "Tomorrow" (routes/tomorrow.js) switched on? It replaces this whole section:
// once on, the old fallback run and its warnings stop.
export async function tomorrowIsOn(env, tid) {
  try {
    const r = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:tomorrow:" + tid).first();
    return !!(r && r.value && JSON.parse(r.value).enabled);
  } catch { return false; }
}
export async function sweepFallbacks(env, tid = 1) {
  const cfg = await getFallbacks(env, tid);
  if (!cfg.enabled) return;
  if (await tomorrowIsOn(env, tid)) return;
  const now = londonNow();
  if (now.dow === 0 || now.dow === 6) return;          // Sat/Sun: nothing (Fri covered Mon)
  // Which slot are we in? Match a 5-min tick window on the half/hour.
  let slot = null;
  if (now.hour === 15 && now.minute >= 30 && now.minute < 35) slot = "warn1";
  else if (now.hour === 18 && now.minute < 5) slot = "warn2";
  else if (now.hour === 19 && now.minute < 5) slot = "assign";
  if (!slot) return;
  // Skip bank holidays + shutdown days: don't run ON one, and step OVER them when
  // finding the next working day (so a bank-holiday Monday isn't flagged).
  const holidays = await fallbackHolidaySet(env, tid, Number(now.date.slice(0, 4)));
  if (holidays.has(now.date)) return;
  const target = nextWorkingDay(now.date, holidays);   // the day we're checking
  const db = tenantDB(env, tid);
  // Dedup: one run per slot per target day.
  const dedupKey = "sla:fallbackswept:" + tid;
  let swept = {}; try { const r = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, dedupKey).first(); if (r) swept = JSON.parse(r.value) || {}; } catch {}
  const stamp = slot + ":" + target;
  if (swept[stamp]) return;

  // Field engineers (staffType lives in the profile JSON, default "field").
  const { results: users } = await db.prepare("SELECT username, first_name, last_name, profile FROM users WHERE tenant_id=? AND (status IS NULL OR status='' OR status='Active')").bind(tid).all();
  const fieldUsers = (users || []).filter(u => { let st = "field"; try { st = (JSON.parse(u.profile || "{}").staffType) || "field"; } catch {} return st !== "office" && st !== "client"; });
  const jobs = await listJobs(env, tid);
  const hasJobThatDay = (uname) => jobs.some(j => j.scheduledAt && !j.seriesSkipped
    && String(j.status || "").toLowerCase() !== "cancelled"
    && new Date(j.scheduledAt).toISOString().slice(0, 10) === target
    && assignedList(j).some(a => normId(a) === normId(uname)));
  // Skip anyone on approved leave that day.
  let leave = {};
  try { const { approvedLeaveInRange } = await import("./holidays.js"); leave = await approvedLeaveInRange(env, tid, target, target); } catch {}
  const onLeave = (uname) => { const m = leave[uname] || leave[normId(uname)]; return !!(m && m[target]); };

  // Skip anyone the office has BLOCKED OUT for that day on the scheduler (e.g. an
  // exam/appointment). A block isn't a job or approved leave, so without this a
  // blocked engineer looked "empty" and got a fallback dumped on top of their
  // reserved day (Ryan Diggens' AM2S block). Skip when a block covers the
  // fallback's start time; a short block that doesn't touch the start still lets
  // a fallback fill the rest of the day.
  let dayBlocks = [];
  try { dayBlocks = blocksOnDate(await getSlaBlocks(env, tid).catch(() => []), target); } catch {}
  const fbStartMin = (Number(cfg.startHour) || 8) * 60;
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || "")); return m ? (+m[1]) * 60 + (+m[2]) : null; };
  const blockedOut = (uname) => dayBlocks.some(b => {
    if (normId(b.username) !== normId(uname)) return false;
    const s = toMin(b.start), e = toMin(b.end);
    return s != null && e != null && s <= fbStartMin && e > fbStartMin;
  });

  // Engineers the office has OMITTED from the fallback check/alert entirely.
  const excluded = new Set((cfg.exclude || []).map(normId));
  // Does an engineer have an active, configured fallback ready to go?
  const hasFallbackReady = (uname) => { const fb = cfg.byEngineer[normId(uname)]; return !!(fb && fb.active !== false && fb.jobId); };
  const empties = fieldUsers.filter(u => !excluded.has(normId(u.username)) && !hasJobThatDay(u.username) && !onLeave(u.username) && !blockedOut(u.username));

  if (slot === "warn1" || slot === "warn2") {
    if (empties.length) {
      const dayTxt = new Date(target + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "Europe/London" });
      // ✅ = a fallback is set and will auto-assign at 7pm; ⚠️ = no fallback set,
      // so this one genuinely needs attention. A glance tells you it's all okay.
      const lines = empties.map(u => {
        const nm = (`${u.first_name || ""} ${u.last_name || ""}`.trim()) || u.username;
        return hasFallbackReady(u.username) ? ("✅ " + nm) : ("⚠️ " + nm + " — no fallback set");
      });
      const needAttention = empties.filter(u => !hasFallbackReady(u.username)).length;
      const title = needAttention === 0
        ? "✅ All covered for " + dayTxt + " — " + empties.length + " on fallback"
        : "⚠️ " + dayTxt + ": " + needAttention + " with no fallback set";
      const body = lines.join("\n") + "\n\nFallbacks auto-assign at 7pm.";
      await notifyFallbackAdmins(env, tid, { title, body, url: "/sla-scheduler.html", tag: "fallback-warn" });
    }
  } else if (slot === "assign") {
    const scheduledAt = londonAtHour(target, cfg.startHour || 8);
    const finishedRe = s => /complete|closed|invoiced|cancel/i.test(String(s || ""));
    const assigned = [];   // {name, ref} — for the auto-assign summary push
    for (const u of empties) {
      const fb = cfg.byEngineer[normId(u.username)];
      if (!fb || fb.active === false || !fb.jobId) continue;
      const src = await getJob(env, tid, fb.jobId);
      if (!src) continue;   // the chosen fallback job no longer exists
      let payload = null;
      if (src.fallbackTemplate) {
        // Dormant standby → CLONE into a live job for this engineer/day (reusable).
        payload = {
          id: "fb:" + normId(u.username) + ":" + target,
          reference: src.helpdeskRef || undefined,
          description: src.description || "Standby job",
          siteCode: src.siteCode || "", siteName: src.siteName || "", storeType: src.storeType || "",
          address: src.address || "", postcode: src.postcode || "", telephone: src.telephone || "",
          lat: src.lat != null ? src.lat : undefined, lon: src.lon != null ? src.lon : undefined,
          projectId: src.projectId || undefined, workArea: src.workArea || undefined,
          priority: src.priority || undefined,
          requiresRA: src.requiresRA, requiresSignature: src.requiresSignature,
          requiresPhoto: src.requiresPhoto, requiresNote: src.requiresNote,
          emTest: src.emTest, pat: src.pat, firestopping: src.firestopping,
          assignedEngineers: [u.username],
          scheduledAt, durationMinutes: src.durationMinutes || 480,
          release: { mode: "dayBefore", hour: 17 }, fallback: true, fallbackTemplate: false,
          changedBy: "auto-fallback",
        };
      } else {
        // An EXISTING real job (never cloned — everyone works the SAME live job so
        // the item list / progress stays shared + up to date, e.g. a staged audit).
        if (finishedRe(src.status)) continue;
        const roster = assignedList(src);
        if (roster.some(a => normId(a) === normId(u.username))) continue;   // already on it
        if (roster.length) {
          // Already has engineer(s) → ADD this engineer to the SAME job so they
          // continue the shared list, and give them their OWN scheduled slot for the
          // target day (engSchedule) — the original engineer's timeslot is untouched.
          const durMs = Math.max(15, Number(src.durationMinutes) || 480) * 60000;
          payload = {
            id: src.id, assignedEngineers: roster.concat([u.username]),
            engSchedule: { [normId(u.username)]: { scheduledAt, scheduledEnd: new Date(Date.parse(scheduledAt) + durMs).toISOString() } },
            changedBy: "auto-fallback",
          };
        } else {
          // Loose backlog job (no engineer) → MOVE it to this free engineer as a
          // standalone fallback (drops if they get real work). Only if unscheduled.
          if (src.scheduledAt) continue;
          payload = { id: src.id, assignedEngineers: [u.username], scheduledAt, release: { mode: "dayBefore", hour: 17 }, fallback: true, changedBy: "auto-fallback" };
        }
      }
      try {
        const job = await createOrUpdateJobFromPayload(env, tid, payload);
        await reconcileRelease(env, tid, job).catch(() => {});
        const engName = (`${u.first_name || ""} ${u.last_name || ""}`.trim()) || u.username;
        assigned.push({ name: engName, ref: job.helpdeskRef || job.siteName || job.description || "fallback job" });
      } catch (e) { console.error("fallback assign failed for", u.username, e && e.message); }
    }
    if (assigned.length) {
      const dayTxt = new Date(target + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "Europe/London" });
      const body = assigned.map(a => a.name + " → " + a.ref).join("\n");
      await notifyFallbackAdmins(env, tid, {
        title: assigned.length + " fallback" + (assigned.length === 1 ? "" : "s") + " auto-assigned for " + dayTxt,
        body, url: "/sla-scheduler.html", tag: "fallback-assigned",
      });
    }
  }
  swept[stamp] = true;
  // Keep the dedup map small — only today's + target's stamps matter.
  const keep = {}; for (const k of Object.keys(swept)) if (k.endsWith(target)) keep[k] = true;
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, dedupKey, JSON.stringify(keep)).run();
}

async function getWorkAreas(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'sla_work_areas'").bind(tenantId).first();
  let a; try { a = row ? JSON.parse(row.value) : null; } catch { a = null; }
  if (!Array.isArray(a)) return DEFAULT_WORK_AREAS.slice();
  const seen = new Set(), out = [];
  for (const x of a) {
    const name = String((x && x.name) || "").trim(); if (!name) continue;
    let id = String((x && x.id) || "").trim() || areaSlug(name);
    if (seen.has(id)) id = areaSlug(name) + "-" + out.length;
    seen.add(id);
    const colour = /^#[0-9a-fA-F]{6}$/.test(String((x && x.colour) || "")) ? x.colour : "#64748b";
    const std = WORK_TYPE_BY_ID[id];
    out.push({ id, name, colour, group: String((x && x.group) || (std && std.group) || "Other"), description: String((x && x.description) || (std && std.description) || "") });
  }
  return out;
}
async function setWorkAreas(env, tenantId, list) {
  const seen = new Set(), clean = [];
  for (const x of (Array.isArray(list) ? list : [])) {
    const name = String((x && x.name) || "").trim(); if (!name) continue;
    let id = String((x && x.id) || "").trim() || areaSlug(name);
    if (seen.has(id)) id = areaSlug(name) + "-" + clean.length;
    seen.add(id);
    const colour = /^#[0-9a-fA-F]{6}$/.test(String((x && x.colour) || "")) ? x.colour : "#64748b";
    const std = WORK_TYPE_BY_ID[id];
    clean.push({ id, name: name.slice(0, 60), colour, group: String((x && x.group) || (std && std.group) || "Other").slice(0, 40), description: String((x && x.description) || (std && std.description) || "").slice(0, 1500) });
  }
  const db = tenantDB(env, tenantId);
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla_work_areas', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(tenantId, JSON.stringify(clean)).run();
  return clean;
}

/* ── Co-op / Concerto job stats (jobs page → 🛠 Tools → 📊 Co-op stats) ────────
   Aggregates every Co-op reactive job (live board + the imported archive) into
   counts by week / month / weekday / hour, by priority, and by trade. Trade is
   a keyword classifier by default; the office can "Refine with AI" the unknowns
   (cached per job in app_config sla:jobtrade). The whole aggregate is cached in
   app_config sla:concertostats and rebuilt on demand / when >6h stale. */
// Trade = the shared work type (lib/worktypes.js). Unknown → "General / other".
const CONCERTO_TRADE_NAMES = WORK_TYPES.map(t => t.name).concat("General / other");
function classifyTradeKw(text) {
  const r = classifyWork(text);
  return r ? r.name : "";   // unknown → "General / other" at rollup (and an AI-refine candidate)
}
// A Co-op reactive job = anything that ISN'T a project / Chapplins / Fareham job.
function isCoopJob(j) {
  const st = String((j && j.storeType) || "").toLowerCase();
  const cl = String((j && j.client) || "").toLowerCase();
  const code = String((j && j.siteCode) || "");
  if (j && j.college) return false;                             // a college day is not a client job
  if (/^p\d/i.test(code)) return false;                         // project (P-number)
  if (["chapplins", "fbc", "fareham", "projects"].includes(st)) return false;
  if (/chapplin|fareham|fbc|project/.test(cl)) return false;
  return true;
}
async function getJobTradeOverrides(env, tid) {
  try {
    const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:jobtrade:" + tid).first();
    if (row) { const v = JSON.parse(row.value); if (v && typeof v === "object") return v; }
  } catch {}
  return {};
}
async function setJobTradeOverrides(env, tid, map) {
  // cap the map so the config row can't grow unbounded (keep the newest ~4000)
  const keys = Object.keys(map);
  if (keys.length > 4000) { const drop = keys.slice(0, keys.length - 4000); for (const k of drop) delete map[k]; }
  await tenantDB(env, tid).prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, "sla:jobtrade:" + tid, JSON.stringify(map)).run();
}
// London wall-clock parts for one ISO instant (correct across BST/GMT).
const _londonFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false });
function londonParts(iso) {
  const d = new Date(iso); if (isNaN(d)) return null;
  const p = {}; for (const x of _londonFmt.formatToParts(d)) p[x.type] = x.value;
  const hour = p.hour === "24" ? 0 : Number(p.hour);
  const dowMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), hour, dow: dowMap[p.weekday] ?? 0 };
}
// Monday-of-week key (YYYY-MM-DD) for a London date.
function weekKey(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = (dt.getUTCDay() + 6) % 7;           // 0 = Monday
  dt.setUTCDate(dt.getUTCDate() - wd);
  return dt.toISOString().slice(0, 10);
}
function accStats(acc, iso, priorityRaw, trade, reliablePri) {
  const lp = londonParts(iso); if (!lp) return;
  acc.total++;
  const mk = lp.y + "-" + String(lp.m).padStart(2, "0");
  const wk = weekKey(lp.y, lp.m, lp.d);
  acc.byMonth[mk] = (acc.byMonth[mk] || 0) + 1;
  acc.byWeek[wk] = (acc.byWeek[wk] || 0) + 1;
  acc.byDow[lp.dow]++;
  acc.byHour[lp.hour]++;
  acc.trades[trade] = (acc.trades[trade] || 0) + 1;
  // Priority is only counted where it's genuinely recorded. The imported
  // Commusoft archive stamped "Priority 4" on ~every job (a default, not the
  // real Concerto P1-P4), so counting it would swamp the split with fake P4s.
  // Only reliable-priority jobs (the live board / real intake) feed the
  // priority + trades-by-priority views.
  if (reliablePri) {
    const pm = /([1-4])/.exec(String(priorityRaw || "")); const pri = pm ? pm[1] : "0";
    acc.priTotal++;
    acc.byPriority[pri] = (acc.byPriority[pri] || 0) + 1;
    (acc.tradesByPriority[pri] = acc.tradesByPriority[pri] || {});
    acc.tradesByPriority[pri][trade] = (acc.tradesByPriority[pri][trade] || 0) + 1;
  }
  if (!acc.spanFrom || iso < acc.spanFrom) acc.spanFrom = iso;
  if (!acc.spanTo || iso > acc.spanTo) acc.spanTo = iso;
}
async function buildConcertoStats(env, tid) {
  const db = tenantDB(env, tid);
  const overrides = await getJobTradeOverrides(env, tid);
  const acc = { total: 0, priTotal: 0, byMonth: {}, byWeek: {}, byDow: [0, 0, 0, 0, 0, 0, 0], byHour: new Array(24).fill(0),
    byPriority: {}, trades: {}, tradesByPriority: {}, spanFrom: "", spanTo: "" };
  let unknown = 0;
  const tradeFor = (id, descr) => overrides[id] || classifyTradeKw(descr) || (unknown++, "General / other");
  // LIVE board jobs
  const live = await db.prepare("SELECT id, priority, data FROM sla_jobs WHERE tenant_id=?").bind(tid).all();
  for (const r of (live.results || [])) {
    let j = {}; try { j = JSON.parse(r.data) || {}; } catch {}
    if (!isCoopJob(j)) continue;
    const iso = j.raisedAt || j.createdAt || null; if (!iso) continue;
    const pr = r.priority || j.priority;
    accStats(acc, iso, pr, tradeFor(r.id, j.description), String(pr || "").trim() !== "");
  }
  // ARCHIVE (paginated so 23k rows never load at once; Chapplins excluded)
  let offset = 0; const PAGE = 3000;
  for (;;) {
    const pg = await db.prepare(
      "SELECT id, created_at, completed_at, json_extract(data,'$.priority') AS priority, json_extract(data,'$.description') AS descr, json_extract(data,'$.siteCode') AS site_code FROM sla_jobs_archive WHERE tenant_id=? AND id NOT LIKE 'CHAP-%' LIMIT ? OFFSET ?"
    ).bind(tid, PAGE, offset).all();
    const rowsP = pg.results || [];
    for (const r of rowsP) {
      if (/^p\d/i.test(String(r.site_code || ""))) continue;   // stray project
      const iso = r.created_at || r.completed_at || null; if (!iso) continue;
      accStats(acc, iso, r.priority, tradeFor(r.id, r.descr), false);   // archive priority is a Commusoft default — not counted
    }
    if (rowsP.length < PAGE) break;
    offset += PAGE;
    if (offset > 60000) break;   // safety
  }
  const stats = { ...acc, tradeNames: CONCERTO_TRADE_NAMES, unknownTrade: unknown, builtAt: new Date().toISOString(), overrideCount: Object.keys(overrides).length };
  await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tid, "sla:concertostats:" + tid, JSON.stringify(stats)).run();
  return stats;
}
async function getConcertoStats(env, tid, { rebuild } = {}) {
  if (!rebuild) {
    try {
      const row = await tenantDB(env, tid).prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, "sla:concertostats:" + tid).first();
      if (row) {
        const s = JSON.parse(row.value);
        const ageH = (Date.now() - Date.parse(s.builtAt || 0)) / 3.6e6;
        if (s && Number.isFinite(ageH) && ageH < 6) return s;   // fresh enough
      }
    } catch {}
  }
  return buildConcertoStats(env, tid);
}
// AI-refine: classify Co-op jobs whose trade is still unknown into the taxonomy,
// newest first, capped. Stores overrides + rebuilds. Batches to Claude.
async function aiRefineTrades(env, tid, ctx, cap = 300) {
  const db = tenantDB(env, tid);
  const overrides = await getJobTradeOverrides(env, tid);
  const todo = [];   // {id, descr}
  const consider = (id, descr) => {
    if (todo.length >= cap) return;
    if (overrides[id]) return;
    if (classifyTradeKw(descr)) return;            // keyword already knows it
    const d = String(descr || "").trim(); if (d.length < 6) return;
    todo.push({ id, descr: d.slice(0, 400) });
  };
  const live = await db.prepare("SELECT id, data FROM sla_jobs WHERE tenant_id=?").bind(tid).all();
  for (const r of (live.results || [])) { let j = {}; try { j = JSON.parse(r.data) || {}; } catch {} if (isCoopJob(j)) consider(r.id, j.description); }
  if (todo.length < cap) {
    const arch = await db.prepare("SELECT id, json_extract(data,'$.description') AS descr FROM sla_jobs_archive WHERE tenant_id=? AND id NOT LIKE 'CHAP-%' ORDER BY created_at DESC LIMIT 4000").bind(tid).all();
    for (const r of (arch.results || [])) consider(r.id, r.descr);
  }
  if (!todo.length) return { ok: true, classified: 0, remaining: 0 };
  const names = WORK_TYPES.map(t => t.name);
  const schema = { type: "object", properties: { results: { type: "array", items: { type: "object", properties: { i: { type: "integer" }, trade: { type: "string", enum: names.concat("General / other") } }, required: ["i", "trade"] } } }, required: ["results"] };
  let classified = 0; const CH = 40;
  for (let k = 0; k < todo.length; k += CH) {
    const batch = todo.slice(k, k + CH);
    const user = "Classify each UK Co-op shop maintenance job into ONE work type. The types, with what each covers and does NOT cover:\n" + workTypesPrompt().replace(/^- [a-z0-9-]+ — /gm, "- ") + "\n- General / other: nothing above fits.\n\nAnswer with the type NAME exactly as written.\n\nJobs:\n" +
      batch.map((b, i) => `${i}. ${b.descr}`).join("\n") + "\n\nReturn one {i, trade} per job.";
    const r = await anthropicTool(env, { system: "You classify building/shop maintenance jobs into a single trade. Use only the provided trade names.", user, toolName: "set_trades", schema, maxTokens: 1500 });
    if (!r.ok) return { ok: false, error: r.error, classified };
    for (const item of (r.input.results || [])) {
      const b = batch[item.i]; if (!b) continue;
      const t = names.concat("General / other").includes(item.trade) ? item.trade : "General / other";
      if (t && t !== "General / other") { overrides[b.id] = t; classified++; }
    }
    ctx?.waitUntil?.(bumpAiUsage(env, tid, "trade-classify"));
  }
  await setJobTradeOverrides(env, tid, overrides);
  await buildConcertoStats(env, tid);
  return { ok: true, classified, remaining: Math.max(0, todo.length - classified) };
}

/* One-time move from the 9 old work areas to the work-type taxonomy (Oct 2026).
   Only when the tenant is on the DEFAULT list (no custom sla_work_areas saved):
   - engineer stars on an old area are copied onto every type it covered (max wins);
   - each job tagged with an old area is re-read from its description and given the
     detected type IF that type is one the old area covered, else the old area's main type;
   - subcontractor coverage on an old area becomes every type it covered — except a
     subcontractor whose PO trade names one type (Metro Rod "Drainage") gets just that.
   Flagged in app_config so it runs once. */
async function migrateWorkAreasOnce(env, tid) {
  const db = tenantDB(env, tid);
  const FLAG = "sla:workareas:v2:" + tid;
  if (await db.prepare("SELECT 1 FROM app_config WHERE tenant_id=? AND key=?").bind(tid, FLAG).first()) return;
  const custom = await db.prepare("SELECT 1 FROM app_config WHERE tenant_id = ? AND key = 'sla_work_areas'").bind(tid).first();
  const done = async (note) => db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, FLAG, JSON.stringify({ at: new Date().toISOString(), note })).run();
  if (custom) return done("custom area list — left alone");
  const legacy = id => (LEGACY_AREA_MAP[id] && !WORK_TYPE_BY_ID[id]) || id === "plumbing" || id === "fire-alarms" ? LEGACY_AREA_MAP[id] : null;
  // skills
  const skills = await getEngSkills(env, tid);
  const nextSkills = {};
  for (const [u, row] of Object.entries(skills)) {
    const out = {};
    for (const [a, n] of Object.entries(row || {})) {
      const set = legacy(a);
      if (set) for (const t of set) out[t] = Math.max(out[t] || 0, Number(n) || 0);
      else out[a] = Math.max(out[a] || 0, Number(n) || 0);
    }
    nextSkills[u] = out;
  }
  await setEngSkills(env, tid, nextSkills);
  // jobs
  let moved = 0;
  const rows = (await db.prepare("SELECT data FROM sla_jobs WHERE tenant_id=? AND json_extract(data,'$.workArea') IS NOT NULL AND json_extract(data,'$.workArea')<>''").bind(tid).all()).results || [];
  for (const r of rows) {
    let j; try { j = JSON.parse(r.data); } catch { continue; }
    const set = legacy(j.workArea); if (!set) continue;
    const c = classifyWork(j.description || "");
    // a confident read wins even outside the old family (the "3 hour drain down" EM
    // jobs that had been tagged plumbing); a weak one stays within it.
    const next = c && (set.includes(c.id) || c.score >= 10 || c.source === "concerto") ? c.id : (WORK_TYPE_BY_ID[j.workArea] ? j.workArea : set[0]);
    if (next !== j.workArea) { j.workArea = next; await saveJob(env, tid, j); moved++; }
  }
  // subcontractors
  try {
    const cfg = await getSubconConfig(env, tid);
    const raw = {};
    for (const [k, sc] of Object.entries(cfg)) {
      const tradeType = WORK_TYPES.find(t => sc.trade && t.name.toLowerCase().startsWith(String(sc.trade).toLowerCase()));
      const areas = [];
      for (const a of sc.areas || []) { const set = legacy(a); if (set) { if (tradeType && set.includes(tradeType.id)) areas.push(tradeType.id); else areas.push(...set); } else areas.push(a); }
      raw[k] = { ...sc, areas: [...new Set(areas)] };
    }
    await setSubconConfig(env, tid, raw);
  } catch {}
  // caches keyed by the old trade names
  await db.prepare("DELETE FROM app_config WHERE tenant_id=? AND key IN (?,?)").bind(tid, "sla:jobtrade:" + tid, "sla:concertostats:" + tid).run().catch(() => {});
  return done(`skills for ${Object.keys(nextSkills).length} engineers; ${moved} jobs re-typed`);
}

async function getEngSkills(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id = ? AND key = 'sla_eng_skills'").bind(tenantId).first();
  let s; try { s = row ? JSON.parse(row.value) : null; } catch { s = null; }
  return (s && typeof s === "object") ? s : {};
}
async function setEngSkills(env, tenantId, skills) {
  const clean = {};
  for (const [user, areas] of Object.entries(skills || {})) {
    if (!user || typeof areas !== "object") continue;
    const u = normId(user);
    const row = {};
    for (const [areaId, stars] of Object.entries(areas)) {
      const n = Math.round(Number(stars) || 0);
      if (n >= 1 && n <= 5) row[String(areaId)] = n;   // 0 / invalid = not competent, dropped
    }
    if (Object.keys(row).length) clean[u] = row;
  }
  const db = tenantDB(env, tenantId);
  await db.prepare(
    "INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'sla_eng_skills', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(tenantId, JSON.stringify(clean)).run();
  return clean;
}

/* ================= AI usage meter + soft daily cap =================
   Every paid AI call (route optimise, work-area inference, auto-schedule,
   programme draft/edit) bumps a per-month counter so the office can see spend
   and a soft DAILY cap protects against runaway cost. Stored in app_config
   ai_usage:<yyyy-mm> = {total, days:{d:n}, kinds:{k:n}}; cap in ai_daily_cap. */
const AI_CAP_DEFAULT = 400;
export async function bumpAiUsage(env, tenantId, kind) {
  try {
    const db = tenantDB(env, tenantId);
    const mon = new Date().toISOString().slice(0, 7), day = new Date().toISOString().slice(0, 10);
    const k = "ai_usage:" + mon;
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, k).first();
    let u; try { u = row ? JSON.parse(row.value) : null; } catch { u = null; }
    if (!u || typeof u !== "object") u = { total: 0, days: {}, kinds: {} };
    u.total = (u.total || 0) + 1;
    u.days = u.days || {}; u.days[day] = (u.days[day] || 0) + 1;
    u.kinds = u.kinds || {}; u.kinds[kind || "other"] = (u.kinds[kind || "other"] || 0) + 1;
    await db.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tenantId, k, JSON.stringify(u)).run();
    return u.days[day];
  } catch { return 0; }
}
async function aiCapLimit(env, tenantId) {
  try {
    const db = tenantDB(env, tenantId);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='ai_daily_cap'").bind(tenantId).first();
    const n = row ? parseInt(row.value, 10) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : AI_CAP_DEFAULT;
  } catch { return AI_CAP_DEFAULT; }
}
async function aiUsageToday(env, tenantId) {
  try {
    const db = tenantDB(env, tenantId);
    const mon = new Date().toISOString().slice(0, 7), day = new Date().toISOString().slice(0, 10);
    const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "ai_usage:" + mon).first();
    let u; try { u = row ? JSON.parse(row.value) : null; } catch { u = null; }
    return (u && u.days && u.days[day]) || 0;
  } catch { return 0; }
}
// Returns {capped:true,...} when today's calls would exceed the soft cap (cap 0 = off).
async function aiCapCheck(env, tenantId) {
  const cap = await aiCapLimit(env, tenantId);
  if (!cap) return { capped: false, cap: 0 };
  const today = await aiUsageToday(env, tenantId);
  return { capped: today >= cap, cap, today };
}
async function getAiUsage(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const mon = new Date().toISOString().slice(0, 7), day = new Date().toISOString().slice(0, 10);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tenantId, "ai_usage:" + mon).first();
  let u; try { u = row ? JSON.parse(row.value) : null; } catch { u = null; }
  u = (u && typeof u === "object") ? u : { total: 0, days: {}, kinds: {} };
  return { ok: true, month: mon, monthTotal: u.total || 0, today: (u.days && u.days[day]) || 0, cap: await aiCapLimit(env, tenantId), kinds: u.kinds || {} };
}

/* Generic forced-tool Anthropic call → {ok, input} (the validated tool args). */
async function anthropicTool(env, { system, user, toolName, schema, maxTokens }) {
  const key = env.ANTHROPIC_API_KEY;
  if (!key) return { ok: false, error: "AI isn't configured on the server (no API key)." };
  const model = env.ANTHROPIC_MODEL || "claude-sonnet-5";
  let resp;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: maxTokens || 800, system, tools: [{ name: toolName, description: "Return the result.", input_schema: schema }], tool_choice: { type: "tool", name: toolName }, messages: [{ role: "user", content: user }] }),
    });
  } catch { return { ok: false, error: "Couldn't reach the AI service." }; }
  if (!resp.ok) {
    let d = ""; try { const j = await resp.json(); d = j?.error?.message || ""; } catch {}
    if (resp.status === 401 || resp.status === 403) return { ok: false, error: "The AI key was rejected." };
    if (resp.status === 404 && /model/i.test(d)) return { ok: false, error: `The AI model "${model}" isn't available on this key.` };
    return { ok: false, error: "The AI service errored." + (d ? " (" + d + ")" : "") };
  }
  let payload; try { payload = await resp.json(); } catch { return { ok: false, error: "AI gave an unreadable reply." }; }
  const block = Array.isArray(payload.content) ? payload.content.find(c => c.type === "tool_use" && c.name === toolName) : null;
  if (!block?.input) return { ok: false, error: "AI returned nothing usable." };
  return { ok: true, input: block.input };
}

/* Classify a job description into ONE work area id (or empty). */
async function inferWorkArea(env, tenantId, description) {
  const areas = await getWorkAreas(env, tenantId);
  if (!areas.length) return { ok: false, error: "No areas of work are configured yet." };
  const list = areas.map(a => `${a.id}: ${a.name}${a.description ? " — " + a.description : ""}`).join("\n");
  const schema = {
    type: "object",
    properties: {
      areaId: { type: "string", description: "The id of the single best-matching area, or empty string if none fit." },
      confidence: { type: "string", enum: ["high", "medium", "low"] },
    },
    required: ["areaId"],
  };
  const system = "You classify a UK building-maintenance / facilities job into exactly ONE area of work from the provided list. Each area says what it covers and what it does NOT — follow those boundaries (e.g. a BLOCKED toilet is drainage, a LEAKING toilet is plumbing). Words that only say where the fault is (\"by the chiller\", \"on the shop floor\") don't decide the area. Reply with only the matching area id. If nothing clearly fits, return an empty areaId.";
  const user = `Areas (id: name):\n${list}\n\nJob description:\n"""${String(description || "").slice(0, 1500)}"""\n\nWhich single area id best fits this work?`;
  const r = await anthropicTool(env, { system, user, toolName: "set_area", schema, maxTokens: 120 });
  if (!r.ok) return r;
  const id = String(r.input.areaId || "").trim();
  const match = areas.find(a => a.id === id);
  return { ok: true, areaId: match ? match.id : "", name: match ? match.name : "", confidence: r.input.confidence || "" };
}

/* ================= FILES (R2) + PDF ================= */

// Job files (photos, signatures, audit/remedial photos) are served through the
// worker on a SIGNED, expiring link — never the bucket's public r2.dev URL, so
// the bucket's public access can be switched off. `stable` keeps the link the
// same all day so browsers can cache the photo.
export const API_ORIGIN = "https://mostlane-api.jamie-def.workers.dev";
export async function r2Url(env, key, origin) {
  return signedFileUrl(env, origin || env.API_BASE_URL || API_ORIGIN, "/sla/site/doc", key, 604800, { stable: true });
}
export async function r2Thumb(env, key, origin) {
  return signedFileUrl(env, origin || env.API_BASE_URL || API_ORIGIN, "/sla/site/thumb", key, 604800, { stable: true });
}

// Map a site's client group → the billing CUSTOMER name (what a job sheet shows
// under "Customer"). Southern Co-op estates (Retail / ELS / ELS Private / Cobra /
// Wenzels) all bill to the Co-op; FBC → the council; Chapplins → the lettings co.
function customerForClient(c) {
  c = String(c || "").toLowerCase().trim();
  if (["retail", "els", "els_private", "cobra", "wenzels", "wenzel", "wenzel's"].includes(c)) return "The Southern Co-op";
  if (c === "fbc") return "Fareham Borough Council";
  if (c === "chapplins") return "Chapplins Lettings";
  return "";
}

// The brand prefix prepended to a subcontractor order's ADDRESS so the sub knows
// the customer/premises type (Jamie's spec). Keyed by the site's `client`/storeType.
function addrPrefixForClient(c) {
  c = String(c || "").toLowerCase().trim().replace(/[\s'’_]/g, "");
  if (c === "cobra") return "Starbucks";
  if (c === "retail") return "The Southern co-op";
  if (c === "els" || c === "elsprivate") return "Co-operative Funeralcare";
  if (c === "wenzels" || c === "wenzel") return "Wenzel's";
  return "";
}
// Resolve a job's address-prefix: job.client/storeType first, else the site record.
async function siteAddrPrefix(env, tenantId, job) {
  let cl = job.client || job.storeType || "";
  if (!cl) {
    const code = String(job.siteCode || "").trim();
    if (code) {
      try {
        const padded = /^\d+$/.test(code) ? code.padStart(4, "0") : code;
        const row = await env.DB.prepare(
          "SELECT client FROM sites WHERE tenant_id=? AND (site_number=? OR site_number=? OR (site_number GLOB '[0-9]*' AND CAST(site_number AS INTEGER)=CAST(? AS INTEGER))) LIMIT 1"
        ).bind(tenantId, code, padded, code).first();
        if (row) cl = row.client || "";
      } catch {}
    }
  }
  return addrPrefixForClient(cl);
}

// Resolve a job's billing customer name AND full site name from the site record
// (looked up numerically — the site is "0414" but a job carries "414"). A typed
// job.customer wins for the customer; the site record's name wins for the title.
async function resolveSiteMeta(env, tenantId, job) {
  let cl = job.client || job.storeType || "";
  let sname = "";
  const code = String(job.siteCode || "").trim();
  if (code) {
    try {
      const padded = /^\d+$/.test(code) ? code.padStart(4, "0") : code;
      const row = await env.DB.prepare(
        "SELECT client, site_name FROM sites WHERE tenant_id=? AND (site_number=? OR site_number=? OR (site_number GLOB '[0-9]*' AND CAST(site_number AS INTEGER)=CAST(? AS INTEGER))) LIMIT 1"
      ).bind(tenantId, code, padded, code).first();
      if (row) { if (!cl) cl = row.client || ""; sname = row.site_name || ""; }
    } catch {}
  }
  const customer = (job.customer && String(job.customer).trim()) || customerForClient(cl) || (job.client && String(job.client).trim()) || job.siteName || job.siteCode || "";
  const siteName = sname || job.siteName || job.siteCode || "";
  return { customer, siteName };
}
async function resolveCustomerName(env, tenantId, job) { return (await resolveSiteMeta(env, tenantId, job)).customer; }
// Attach public view URLs to a site-audit job's checklist items (their photos
// live in the public JOB_FILES bucket). Response-only — never stored.
async function decorateAuditItems(env, items, origin) {
  if (!Array.isArray(items)) return items;
  const ph = async k => ({ key: k, url: await r2Url(env, k, origin), thumb: await r2Thumb(env, k, origin) });
  return Promise.all(items.map(async it => ({
    ...it,
    refPhotoUrls: await Promise.all((it.refPhotos || []).map(ph)),
    donePhotoUrl: it.donePhoto ? await ph(it.donePhoto) : null,
    extraPhotoUrls: await Promise.all((it.extraPhotos || []).map(ph)),
  })));
}

// Access-controlled URL for a site document / photo. Routes through the worker
// (/sla/site/doc) so it carries CORS + an HMAC signature that expires — instead
// of the raw, permanent, world-readable r2.dev link. One URL works for <img>,
// PDF.js fetch, download and open-in-new-tab.
async function fileUrl(env, url, key) {
  return signedFileUrl(env, url.origin, "/sla/site/doc", key);
}

async function getJobFilesPublicList(env, id, origin) {
  if (!env.JOB_FILES) return [];
  const listed = await env.JOB_FILES.list({ prefix: `jobs/${id}/photos/` });
  return Promise.all(listed.objects.map(async o => ({ name: o.key.split("/").pop(), publicURL: await r2Url(env, o.key, origin) })));
}

function resolveLogo(env) {
  let logo = (env.MOSTLANE_LOGO_BASE64 || "").trim();
  if (logo && !logo.startsWith("data:image")) logo = "data:image/png;base64," + logo;
  return logo;
}

function safeRef(decorated, id) {
  const ref = (decorated.helpdeskRef || decorated.id || id || "job").toString();
  return ref.replace(/[^\w\-]+/g, "_").slice(0, 80);
}

async function htmlToPdf(env, html) {
  const res = await fetch("https://api.pdfshift.io/v3/convert/pdf", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Basic " + btoa(env.PDFSHIFT_API_KEY + ":")
    },
    body: JSON.stringify({ source: html, use_print: false })
  });
  if (!res.ok) { console.error(await res.text()); return { ok: false }; }
  return { ok: true, buffer: await res.arrayBuffer() };
}

/* ================= EXPORT HTML ================= */

function escapeHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function buildJobExportHtml(job, files, logoDataUrl) {
  const titleRef = escapeHtml(job.helpdeskRef || job.id || "");
  const desc = escapeHtml(job.description || "");
  const priority = escapeHtml(job.priority || "");
  const status = escapeHtml(job.status || "");
  const assignedTo = escapeHtml(job.assignedTo || "");
  const raisedAt = escapeHtml(job.raisedAt || "");
  const targetAt = escapeHtml(job.targetAt || "");
  const scheduledAt = escapeHtml(job.scheduledAt || "");
  const updatedAt = escapeHtml(job.updatedAt || "");
  const slaState = escapeHtml(job.sla?.state || "");

  const logoHtml = logoDataUrl
    ? `<img class="logo" src="${logoDataUrl}" alt="Mostlane"/>`
    : `<div class="logo-fallback">Mostlane</div>`;

  const filesHtml = (files && files.length)
    ? files.map(f => {
        const name = escapeHtml(f.name);
        const url = escapeHtml(f.publicURL);
        const isImg = /\.(png|jpg|jpeg|webp|gif)$/i.test(f.name || "");
        return `
          <div class="file-card">
            <div class="file-head">
              <div class="file-name">${name}</div>
              <a class="file-link" href="${url}" target="_blank" rel="noopener">Open</a>
            </div>
            ${isImg ? `<img class="photo" src="${url}" alt="${name}" />` : ``}
          </div>`;
      }).join("\n")
    : `<div class="muted">No photos/files uploaded.</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Job ${titleRef}</title>
<style>
  :root{--ml-blue:#003366;--ml-accent:#1a73e8;--ml-ink:#27313a;--ml-bg:#f3f5f7;--card:#ffffff;--border:#e6edf3;--muted:#667085;--ok:#0c7d27;--bad:#b00020;}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;background:var(--ml-bg);color:var(--ml-ink);padding:24px;}
  .wrap{max-width:980px;margin:0 auto}
  .header{display:flex;gap:16px;align-items:center;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px;}
  .logo{height:46px}
  .logo-fallback{width:160px;height:46px;border-radius:10px;display:flex;align-items:center;justify-content:center;background:var(--ml-blue);color:#fff;font-weight:700;letter-spacing:.3px}
  .title{flex:1;}
  .title h1{margin:0;font-size:18px}
  .title .sub{margin-top:4px;color:var(--muted);font-size:13px}
  .pill{padding:6px 10px;border-radius:999px;font-size:12px;font-weight:700;border:1px solid var(--border);background:#fff;}
  .pill.ok{color:var(--ok)}
  .pill.bad{color:var(--bad)}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:14px;}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:14px;}
  .card h2{margin:0 0 10px 0;font-size:14px;color:var(--ml-blue)}
  .row{display:flex;gap:10px;justify-content:space-between;margin:6px 0}
  .k{color:var(--muted);font-size:12px}
  .v{font-size:12px;text-align:right;max-width:60%}
  .desc{white-space:pre-wrap;font-size:13px;line-height:1.45;background:#fafbfd;border:1px solid var(--border);border-radius:10px;padding:12px;}
  .files{margin-top:14px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:14px;}
  .files h2{margin:0 0 10px 0;font-size:14px;color:var(--ml-blue)}
  .muted{color:var(--muted);font-size:13px}
  .file-card{border:1px solid var(--border);border-radius:12px;padding:12px;margin:10px 0;background:#fff;}
  .file-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .file-name{font-size:13px;font-weight:700;word-break:break-word}
  .file-link{font-size:12px;text-decoration:none;color:var(--ml-accent);border:1px solid var(--border);padding:6px 10px;border-radius:10px;white-space:nowrap;}
  .photo{width:100%;border-radius:10px;border:1px solid var(--border);margin-top:10px;}
  @media (max-width:820px){body{padding:14px}.grid{grid-template-columns:1fr}.v{max-width:70%}}
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    ${logoHtml}
    <div class="title">
      <h1>Job ${titleRef}</h1>
      <div class="sub">Generated: ${escapeHtml(new Date().toISOString())}</div>
    </div>
    <div class="pill ${slaState === "BREACHED" ? "bad" : "ok"}">SLA: ${slaState || "OK"}</div>
  </div>
  <div class="grid">
    <div class="card">
      <h2>Details</h2>
      <div class="row"><div class="k">Status</div><div class="v">${status}</div></div>
      <div class="row"><div class="k">Priority</div><div class="v">${priority}</div></div>
      <div class="row"><div class="k">Assigned To</div><div class="v">${assignedTo || "-"}</div></div>
      <div class="row"><div class="k">Scheduled At</div><div class="v">${scheduledAt || "-"}</div></div>
      <div class="row"><div class="k">Updated At</div><div class="v">${updatedAt || "-"}</div></div>
    </div>
    <div class="card">
      <h2>SLA</h2>
      <div class="row"><div class="k">Raised At</div><div class="v">${raisedAt || "-"}</div></div>
      <div class="row"><div class="k">Target At</div><div class="v">${targetAt || "-"}</div></div>
      <div class="row"><div class="k">State</div><div class="v">${slaState || "OK"}</div></div>
    </div>
    <div class="card" style="grid-column:1/-1">
      <h2>Description</h2>
      <div class="desc">${desc || "-"}</div>
    </div>
  </div>
  <div class="files">
    <h2>Photos / Files</h2>
    ${filesHtml}
  </div>
</div>
</body>
</html>`;
}

/* ── Firestopping config + material presets (app_config) ──────────────────────
   Config: company name, seal category, the declaration text, and the next
   sequential RIA number. Materials: the office's usual products (manufacturer +
   name + category) each with uploaded spec documents (keys → R2). */
const FS_DEFAULT_DECL =
  "I declare that the work undertaken fully complies with the manufacturers guidance for all products installed. " +
  "All materials used are correctly installed in accordance with training and to a good standard. Local " +
  "identification labelling installed to each penetration seal.";
async function getFsConfig(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='firestop_config'").bind(tenantId).first();
  let c = {}; try { c = row && row.value ? JSON.parse(row.value) : {}; } catch {}
  return {
    company: c.company || "Mostlane",
    sealCategory: c.sealCategory || "Group A: Fire stopping and fire sealing kits for Penetration Seals",
    declaration: c.declaration || FS_DEFAULT_DECL,
    nextRef: c.nextRef || 1,
  };
}
async function saveFsConfig(env, tenantId, cfg) {
  const db = tenantDB(env, tenantId);
  await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'firestop_config', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tenantId, JSON.stringify(cfg)).run();
  return cfg;
}
async function getFsMaterials(env, tenantId) {
  const db = tenantDB(env, tenantId);
  const row = await db.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key='firestop_materials'").bind(tenantId).first();
  try { return row && row.value ? JSON.parse(row.value) : []; } catch { return []; }
}
async function saveFsMaterials(env, tenantId, mats) {
  const db = tenantDB(env, tenantId);
  await db.prepare("INSERT INTO app_config (tenant_id, key, value) VALUES (?, 'firestop_materials', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(tenantId, JSON.stringify(mats)).run();
  return mats;
}

// A small kit of this module's internals for routes/tomorrow.js (who is where
// tomorrow, project teams) — one place, so the two files can't drift apart.
export {
  normId, assignedList, effStatus, effSchedule, DONE_STATES, jobIsProject, saveJob,
  londonNow, londonInstant, nextWorkingDay, fallbackHolidaySet, getSlaBlocks, blocksOnDate,
  engineerHome, haversineMi, geocodePcBulk, engNotified, releaseGatedForEng, releaseVisibleNowFor,
  autoJobStarted, pairPartners, engineerHasOtherJobThatDay, patchJob, FALLBACK_NOTIFY,
};
