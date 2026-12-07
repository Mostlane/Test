// Crisp, vector Mostlane PDFs for the project SITE FORMS — Contractor Site
// Induction, Daily CDM Compliance Checklist and Hot Works Permit. Built from the
// stored form data with lib/pdf.js (real text + shapes, never a screenshot), so
// they stay sharp at any zoom. Signatures (PNG/JPEG data-URLs) are decoded and
// embedded. A4 portrait, flows onto extra pages with a slim continuation header
// and a "Page X of Y" footer stamped once the page count is known.
//
//   await buildSiteFormPdf(doc, { logo }) -> Uint8Array
//     doc  = { doc_type, ref, status, created_at, created_by, data }
//     meta = { logo }  (baseline-JPEG bytes from lib/logo.js logoBytes())
import { PdfDoc, textWidth, jpegInfo, toWinAnsi } from "./pdf.js";
import { decodePngToRgb } from "./pngdecode.js";

const W = 595, H = 842, M = 40, CW = W - 2 * M;
const NAVY = [0, 0.2, 0.4], INK = [0.1, 0.14, 0.2], MUTE = [0.46, 0.52, 0.6];
const LINE = [0.84, 0.87, 0.91], SOFT = [0.965, 0.975, 0.985], BAR = [0.93, 0.95, 0.97];
const GREEN = [0.04, 0.49, 0.2], GREENBG = [0.9, 0.96, 0.92];
const RED = [0.69, 0, 0.13], REDBG = [0.99, 0.92, 0.92];
const GREY = [0.55, 0.59, 0.64], GREYBG = [0.94, 0.95, 0.96], HEADSUB = [0.80, 0.86, 0.94];

const TITLES = { induction: "Contractor Site Induction", cdm: "Daily CDM Compliance Checklist", hotworks: "Hot Works Permit" };
const DECLARATION = "I confirm I have received a site-specific induction and fully understand the safety rules and procedures outlined above. I agree to work in accordance with the site RAMS, follow safe systems of work, wear appropriate PPE, and report unsafe acts or conditions immediately.";
const HW_FOOTER = "Permit valid for one shift only. Must be displayed at work location. Void if works stop for more than 2 hours. All works must comply with CDM Regulations and approved RAMS.";
const BRIEFING_ALL = [
  "Site rules and expected conduct", "PPE requirements (hi-vis, boots, gloves, etc.)",
  "Welfare arrangements (toilets, mess area)", "Emergency procedures and muster point",
  "Location of fire extinguishers and first aid kit", "Site hazards (asbestos, live services, etc.)",
  "Requirement to follow RAMS and safe systems of work", "Permit-to-work systems (hot works, roof access, confined space)",
  "Working at height procedures", "Housekeeping and material storage", "Accident / near miss reporting procedure",
];
const HW_FIRE = [
  "Area inspected and deemed safe", "Combustibles removed (10m where possible)",
  "Combustibles protected with fire blankets", "Openings / voids sealed or protected",
  "Minimum 2 fire extinguishers present", "Fire alarm isolation agreed (if required)",
  "Fire watch appointed during works", "Gas cylinders secured & flashback arrestors fitted", "Adequate ventilation confirmed",
];
const HW_WATCH = ["Continuous fire watch during works", "Fire watch to remain minimum 60 minutes after completion", "Area re-inspected after 1 hour"];
const CDM_SECTIONS = [
  { title: "Documentation & Displays", items: ["F10 Notification is displayed on site (if applicable)", "Construction Phase Plan available and up to date", "Site rules displayed clearly", "Emergency contact details and procedures displayed", "Health & Safety File progress updated (if applicable)", "Daily briefing / task briefing delivered and logged", "RAMS reviewed and relevant to tasks being undertaken today", "Permits to work issued (if required) - e.g. hot works, roof access"] },
  { title: "Workforce & Supervision", items: ["All personnel signed in", "Site-specific inductions completed for any new starters", "PPE worn correctly by all operatives", "Subcontractors supervised and working within agreed RAMS", "Safe systems of work being followed", "Toolbox talk or safety discussion logged (if applicable)"] },
  { title: "Plant, Equipment & Temporary Works", items: ["All plant/equipment in good condition and checked (daily inspection)", "PAT tested tools only in use", "Scaffold / towers / ladders inspected and tagged", "Temporary electrics and lighting secured and RCD-protected", "Exclusion zones and barriers in place (if required)"] },
  { title: "Emergency & Incident Management", items: ["Fire extinguishers inspected (visually)", "Escape routes clear and known to all", "First aider on site today", "No incidents or near misses reported today", "If incident occurred, report completed and action taken"] },
  { title: "Housekeeping & Hazard Checks", items: ["Morning site walk completed before shift start", "All walkways and access routes clear", "No trailing cables or slip/trip hazards", "All work at height areas tidy and materials secure", "Waste and materials stored safely", "Scaffold and working platforms tidy and compliant", "Low level housekeeping acceptable", "High level housekeeping acceptable", "Dust and noise control measures in place", "End-of-day site check completed and signed off"] },
];

const S = v => toWinAnsi(String(v == null ? "" : v));
function fmtDate(s) { if (!s) return ""; const d = new Date(s); return isNaN(d) ? S(s) : d.toLocaleDateString("en-GB"); }
function fit(str, size, maxW, bold) { str = S(str); if (textWidth(str, size, !!bold) <= maxW) return str; let s = str; while (s.length > 1 && textWidth(s + "...", size, !!bold) > maxW) s = s.slice(0, -1); return s + "..."; }
function wrap(str, size, maxW, bold) {
  const out = [];
  for (const para of S(str).split("\n")) {
    const words = para.split(/\s+/).filter(Boolean); let cur = "";
    for (const w of words) {
      const t = cur ? cur + " " + w : w;
      if (textWidth(t, size, !!bold) <= maxW) { cur = t; continue; }
      if (cur) out.push(cur);
      if (textWidth(w, size, !!bold) > maxW) { let s = w; while (s.length) { let k = s.length; while (k > 1 && textWidth(s.slice(0, k), size, !!bold) > maxW) k--; out.push(s.slice(0, k)); s = s.slice(k); } cur = ""; }
      else cur = w;
    }
    out.push(cur);
  }
  return out.length ? out : [""];
}

async function deflate(u8) { try { const cs = new CompressionStream("deflate"); const w = cs.writable.getWriter(); w.write(u8); w.close(); return new Uint8Array(await new Response(cs.readable).arrayBuffer()); } catch { return null; } }
async function sigRgb(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const m = /^data:image\/(png|jpe?g);base64,(.+)$/.exec(dataUrl); if (!m) return null;
  let bin; try { bin = atob(m[2]); } catch { return null; }
  const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  if (/png/.test(m[1])) {
    try { const d = await decodePngToRgb(u8, { maxEdge: 650, signature: true }); if (!d) return null; const def = await deflate(d.rgb); return def ? { rgb: def, w: d.width, h: d.height, deflated: true } : { rgb: d.rgb, w: d.width, h: d.height }; } catch { return null; }
  }
  try { const g = jpegInfo(u8); return { jpeg: u8, w: g.w, h: g.h }; } catch { return null; }
}

function header(ctx) {
  const { pdf, meta, doc } = ctx; const y = 28, h = 62;
  pdf.rect(M, y, CW, h, { fill: NAVY });
  if (meta.logo) { try { const g = jpegInfo(meta.logo); const hh = 24; pdf.image(meta.logo, M + 18, y + 19, hh * (g.w / g.h), hh); } catch {} }
  pdf.text(W - M - 18, y + 24, S(ctx.title), { size: 15, bold: true, color: [1, 1, 1], alignRight: true });
  if (doc.ref) pdf.text(W - M - 18, y + 42, "No. " + S(doc.ref), { size: 10, color: HEADSUB, alignRight: true });
  if (doc.doc_type === "hotworks") {
    const notSafe = doc.status === "closed" && (doc.data || {}).finalAreaCheck === "notsafe";
    const st = doc.status === "closed" ? (notSafe ? "CLOSED - AREA NOT SAFE" : "CLOSED OUT") : "OPEN - not yet closed out";
    pdf.text(W - M - 18, y + 55, st, { size: 8, bold: true, color: [0.82, 0.88, 0.96], alignRight: true });
  }
  ctx.y = y + h + 20;
}
function ensure(ctx, need) {
  if (ctx.y + need <= H - 46) return;
  ctx.pdf.newPage();
  const y = 24, h = 28; ctx.pdf.rect(M, y, CW, h, { fill: NAVY });
  if (ctx.meta.logo) { try { const g = jpegInfo(ctx.meta.logo); const hh = 15; ctx.pdf.image(ctx.meta.logo, M + 14, y + 6.5, hh * (g.w / g.h), hh); } catch {} }
  ctx.pdf.text(W - M - 14, y + 18, S(ctx.title) + (ctx.doc.ref ? " - " + S(ctx.doc.ref) : ""), { size: 9, bold: true, color: [1, 1, 1], alignRight: true });
  ctx.y = y + h + 18;
}
function sectionBar(ctx, text) {
  ensure(ctx, 46);
  const h = 22;
  ctx.pdf.rect(M, ctx.y, CW, h, { fill: BAR });
  ctx.pdf.rect(M, ctx.y, 3, h, { fill: NAVY });
  ctx.pdf.text(M + 12, ctx.y + 15, S(text).toUpperCase(), { size: 9.5, bold: true, color: NAVY });
  ctx.y += h + 9;
}
// 2-column field grid; a {full:true} field spans the width on its own row. Each
// row is sized to its TALLEST cell so a wrapped value never overlaps the next.
function fieldGrid(ctx, fields) {
  const colW = (CW - 18) / 2;
  let i = 0;
  while (i < fields.length) {
    const f = fields[i];
    if (f.full) {
      const vlines = wrap(f.value || "-", 10.5, CW).slice(0, 3);
      const rh = 20 + vlines.length * 13;
      ensure(ctx, rh + 2);
      ctx.pdf.text(M, ctx.y + 9, S(f.label), { size: 8, bold: true, color: MUTE });
      vlines.forEach((ln, li) => ctx.pdf.text(M, ctx.y + 23 + li * 13, ln, { size: 10.5, color: INK }));
      ctx.y += rh; i += 1; continue;
    }
    const pair = [f];
    if (i + 1 < fields.length && !fields[i + 1].full) pair.push(fields[i + 1]);
    const cells = pair.map(pf => wrap(pf.value || "-", 10.5, colW).slice(0, 2));
    const maxLines = Math.max(...cells.map(c => c.length));
    const rh = 20 + maxLines * 13;
    ensure(ctx, rh + 2);
    pair.forEach((pf, ci) => {
      const x = M + (ci === 1 ? colW + 18 : 0);
      ctx.pdf.text(x, ctx.y + 9, S(pf.label), { size: 8, bold: true, color: MUTE });
      cells[ci].forEach((ln, li) => ctx.pdf.text(x, ctx.y + 23 + li * 13, ln, { size: 10.5, color: INK }));
    });
    ctx.y += rh; i += pair.length;
  }
  ctx.y += 6;
}
function para(ctx, text, size = 9.5, color = INK) {
  for (const ln of wrap(text, size, CW - 8)) { ensure(ctx, size + 5); ctx.pdf.text(M + 6, ctx.y + size, ln, { size, color }); ctx.y += size + 3.5; }
  ctx.y += 5;
}
function answerPill(ctx, xRight, yBase, state) {
  const map = { yes: ["Yes", GREEN, GREENBG], no: ["No", RED, REDBG], na: ["N/A", GREY, GREYBG] };
  const m = map[state];
  if (!m) { ctx.pdf.text(xRight, yBase, "-", { size: 9, color: GREY, alignRight: true }); return; }
  const w = textWidth(m[0], 8, true) + 16;
  ctx.pdf.roundRect(xRight - w, yBase - 9.5, w, 14, 7, { fill: m[2] });
  ctx.pdf.text(xRight - w / 2, yBase, m[0], { size: 8, bold: true, color: m[1], center: true });
}
function checkList(ctx, items, checked) {
  const set = new Set((checked || []).map(x => String(x)));
  for (const it of items) {
    const lines = wrap(it, 9.5, CW - 28);
    const rh = Math.max(16, lines.length * 11 + 4);
    ensure(ctx, rh);
    const on = set.has(it);
    ctx.pdf.rect(M + 3, ctx.y + 1.5, 11, 11, { stroke: on ? GREEN : LINE, lw: 1, fill: on ? GREENBG : null });
    if (on) { ctx.pdf.line(M + 5.5, ctx.y + 7, M + 8, ctx.y + 9.5, { stroke: GREEN, lw: 1.3 }); ctx.pdf.line(M + 8, ctx.y + 9.5, M + 12.5, ctx.y + 3.5, { stroke: GREEN, lw: 1.3 }); }
    lines.forEach((ln, li) => ctx.pdf.text(M + 24, ctx.y + 10 + li * 11, ln, { size: 9.5, color: INK }));
    ctx.y += rh;
  }
  ctx.y += 5;
}
async function sigBox(ctx, label, name, dataUrl, w = 270) {
  ensure(ctx, 80);
  const top = ctx.y, boxH = 54;
  ctx.pdf.rect(M, top, w, boxH, { stroke: LINE, lw: 0.8, fill: [1, 1, 1] });
  const sig = await sigRgb(dataUrl);
  if (sig) {
    const pad = 6, maxW = w - 2 * pad, maxH = boxH - 2 * pad;
    const sc = Math.min(maxW / sig.w, maxH / sig.h);
    const iw = sig.w * sc, ih = sig.h * sc, ix = M + pad, iy = top + pad + (maxH - ih) / 2;
    if (sig.jpeg) ctx.pdf.image(sig.jpeg, ix, iy, iw, ih);
    else ctx.pdf.imageRGB(sig.rgb, sig.w, sig.h, ix, iy, iw, ih, { deflated: !!sig.deflated });
  } else ctx.pdf.text(M + 10, top + boxH / 2 + 3, "(not signed)", { size: 9, color: GREY });
  ctx.pdf.text(M, top + boxH + 13, S(label) + (name ? ": " + S(name) : ""), { size: 9, bold: true, color: INK });
  ctx.y = top + boxH + 22;
}
function statusBanner(ctx, text, good) {
  ensure(ctx, 28);
  ctx.pdf.rect(M, ctx.y, CW, 22, { fill: good ? GREENBG : REDBG });
  ctx.pdf.text(M + 12, ctx.y + 15, S(text), { size: 10, bold: true, color: good ? GREEN : RED });
  ctx.y += 30;
}

async function induction(ctx, d) {
  sectionBar(ctx, "Site details");
  fieldGrid(ctx, [{ label: "PROJECT", value: d.project, full: true }, { label: "SITE ADDRESS", value: d.siteAddress, full: true }, { label: "SITE MANAGER", value: d.siteManager }, { label: "START DATE", value: fmtDate(d.startDate) }]);
  sectionBar(ctx, "Site induction briefing includes");
  for (const b of (d.briefing && d.briefing.length ? d.briefing : BRIEFING_ALL)) {
    const lines = wrap(b, 9.5, CW - 20); ensure(ctx, Math.max(14, lines.length * 12));
    ctx.pdf.text(M + 7, ctx.y + 9, "-", { size: 9.5, color: NAVY });
    lines.forEach((ln, li) => ctx.pdf.text(M + 18, ctx.y + 9 + li * 12, ln, { size: 9.5, color: INK }));
    ctx.y += Math.max(14, lines.length * 12);
  }
  ctx.y += 8;
  sectionBar(ctx, "Contractors inducted");
  const cons = (d.contractors || []).filter(c => c && (c.fullName || c.company));
  if (!cons.length) para(ctx, "No contractors recorded.", 9.5, MUTE);
  for (const [i, c] of cons.entries()) {
    ensure(ctx, 24); ctx.pdf.text(M, ctx.y + 9, "CONTRACTOR " + (i + 1), { size: 8, bold: true, color: NAVY }); ctx.y += 16;
    fieldGrid(ctx, [{ label: "FULL NAME", value: c.fullName }, { label: "COMPANY", value: c.company }, { label: "TRADE / ROLE", value: c.trade }, { label: "CONTACT", value: c.contact }, { label: "CSCS NO.", value: c.cscs || "N/A" }, { label: "DATE", value: fmtDate(c.date) }]);
    await sigBox(ctx, "Contractor signature", c.fullName, c.signature);
    if (i < cons.length - 1) { ensure(ctx, 10); ctx.pdf.line(M, ctx.y, W - M, ctx.y, { stroke: LINE, lw: 0.6 }); ctx.y += 12; }
  }
  sectionBar(ctx, "Declaration");
  para(ctx, DECLARATION, 9.5);
  sectionBar(ctx, "Induction given by");
  await sigBox(ctx, "Signature", d.inductorName, d.inductorSignature);
}
async function cdm(ctx, d) {
  sectionBar(ctx, "Project & site");
  fieldGrid(ctx, [{ label: "PROJECT", value: d.project, full: true }, { label: "SITE LOCATION", value: d.siteLocation }, { label: "DATE", value: fmtDate(d.date) }, { label: "SITE MANAGER", value: d.siteManager }, { label: "TIME COMPLETED", value: d.timeCompleted }]);
  const ans = d.answers || {};
  CDM_SECTIONS.forEach((sec, s) => {
    sectionBar(ctx, sec.title);
    sec.items.forEach((it, i) => {
      const lines = wrap(it, 9.5, CW - 74);
      const rh = Math.max(17, lines.length * 11 + 6);
      ensure(ctx, rh);
      if (i % 2) ctx.pdf.rect(M, ctx.y, CW, rh, { fill: SOFT });
      lines.forEach((ln, li) => ctx.pdf.text(M + 8, ctx.y + 11.5 + li * 11, ln, { size: 9.5, color: INK }));
      answerPill(ctx, W - M - 8, ctx.y + rh / 2 + 3, ans[s + "-" + i] || "");
      ctx.y += rh;
    });
    ctx.y += 7;
  });
  if (d.notes) { sectionBar(ctx, "Notes / actions"); para(ctx, d.notes, 9.5); }
  sectionBar(ctx, "Sign-off");
  await sigBox(ctx, "Signature", d.byName, d.bySignature);
}
async function hotworks(ctx, d, doc) {
  sectionBar(ctx, "Permit details");
  fieldGrid(ctx, [{ label: "PROJECT", value: d.project, full: true }, { label: "SITE", value: d.site }, { label: "CLIENT / PC", value: d.client }, { label: "DATE", value: fmtDate(d.date) }, { label: "ISSUED BY", value: d.issuedBy }, { label: "VALID FROM", value: d.validFrom }, { label: "VALID UNTIL", value: d.validUntil }]);
  sectionBar(ctx, "1 - Description of hot works");
  fieldGrid(ctx, [{ label: "LOCATION", value: d.location, full: true }, { label: "NATURE OF WORKS", value: d.nature, full: true }, { label: "EQUIPMENT", value: d.equipment, full: true }]);
  sectionBar(ctx, "2 - Fire & safety precautions"); checkList(ctx, HW_FIRE, d.fire);
  sectionBar(ctx, "3 - Fire watch requirements"); checkList(ctx, HW_WATCH, d.watch);
  fieldGrid(ctx, [{ label: "FIRE WATCH NAME", value: d.watchName, full: true }]);
  const ops = (d.operatives || []).filter(o => o && (o.name || o.company));
  sectionBar(ctx, "4 - Operatives");
  if (!ops.length) para(ctx, "No operatives recorded.", 9.5, MUTE);
  for (const [i, o] of ops.entries()) { fieldGrid(ctx, [{ label: "OPERATIVE " + (i + 1), value: o.name }, { label: "COMPANY", value: o.company }]); await sigBox(ctx, "Signature", o.name, o.signature); }
  sectionBar(ctx, "5 - Permit issued by");
  fieldGrid(ctx, [{ label: "PRINT NAME", value: d.issuedByName, full: true }]);
  await sigBox(ctx, "Signature", d.issuedByName, d.issuedBySignature);
  sectionBar(ctx, "Close out");
  if (doc.status === "closed") {
    const notSafe = d.finalAreaCheck === "notsafe";
    statusBanner(ctx, notSafe ? "AREA DECLARED NOT SAFE" : "AREA DECLARED SAFE", !notSafe);
    fieldGrid(ctx, [{ label: "COMPLETION TIME", value: d.completionTime }, { label: "CLOSED OUT BY", value: d.closerName || d.closedBy }, { label: "CONTINUOUS FIRE WATCH", value: d.fireWatchContinuous ? "Yes" : "-" }, { label: "FIRE WATCH 60 MIN AFTER", value: d.fireWatch60 ? "Yes" : "-" }, { label: "RE-INSPECTED AFTER 1 HOUR", value: d.reInspected ? "Yes" : "-" }]);
    if (d.closeNotes) para(ctx, "Notes: " + d.closeNotes, 9.5);
    await sigBox(ctx, "Signature", d.closerName || d.closedBy, d.managerSignature);
  } else para(ctx, "Not yet closed out.", 9.5, MUTE);
  ctx.y += 4; para(ctx, HW_FOOTER, 7.5, MUTE);
}

function footer(pdf, doc) {
  const n = pdf.pages.length;
  const left = "Mostlane" + (doc.ref ? " - " + S(doc.ref) : "") + " - Generated " + new Date().toLocaleDateString("en-GB");
  for (let i = 0; i < n; i++) {
    pdf.lineOn(i, M, H - 34, W - M, { grey: true });
    pdf.textOn(i, M, H - 22, left, { size: 7.5, grey: true });
    pdf.textOn(i, W - M, H - 22, "Page " + (i + 1) + " of " + n, { size: 7.5, grey: true, alignRight: true });
  }
}

export async function buildSiteFormPdf(doc, meta = {}) {
  const d = (doc && doc.data) || {};
  const pdf = new PdfDoc();
  const ctx = { pdf, y: 0, doc, meta, title: TITLES[doc.doc_type] || "Site Form" };
  header(ctx);
  if (doc.doc_type === "induction") await induction(ctx, d);
  else if (doc.doc_type === "cdm") await cdm(ctx, d);
  else if (doc.doc_type === "hotworks") await hotworks(ctx, d, doc);
  else para(ctx, "Unsupported form type.", 10, MUTE);
  footer(pdf, doc);
  return pdf.bytes();
}
