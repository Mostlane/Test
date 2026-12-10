// Live van map + "Nearest vans" — fed by Kinesis (Radius Telematics) trackers.
//
//   GET /fleet-live/positions            every van's current position (JSON)
//   GET /fleet-live/nearest?postcode=    all vans sorted nearest-first to a job
//   GET /fleet-live/config               { configured } — for a friendly setup hint
//
// Both data routes require a logged-in OFFICE/ADMIN session (FullAccess or the
// Vehicles permission — engineers don't hold it, so they can't see van
// locations). The browser only ever calls these endpoints; it never talks to
// Kinesis or Google, and no token or key is ever returned to the page.
//
// Kinesis gives LIVE positions only (no trip history / odometer / geofence /
// webhook). We cache the 30-day access token in app_config and the cleaned
// position list in an in-memory global for 30s, so many open pages = at most one
// Kinesis call every 30s. Nothing is stored in D1/KV beyond the token.

import { corsHeaders } from "../lib/http.js";
import { permissionsFor } from "../lib/auth.js";

function jr(o, h, s = 200) { return new Response(JSON.stringify(o), { status: s, headers: { ...h, "Content-Type": "application/json" } }); }

// TEMPORARY (Dec 2026): OWNER-ONLY while the Kinesis feed is being fixed — nobody
// else on the portal can see or hit the live map / nearest-vans until it works.
// To re-open to office/Vehicles once live, restore the commented body below.
async function canFleet(env, tid, sess) {
  if (!sess) return false;
  const owner = String(env.OWNER_USERNAME || "Jamie Line").trim().toLowerCase();
  return String(sess.user.username || "").trim().toLowerCase() === owner;
  // const p = await permissionsFor(env, tid, sess.user.username);
  // return p.FullAccess === "Yes" || p.Vehicles === "Yes";
}

const KINESIS_BASE = "https://www.velocityfleet.com";
const TOKEN_KEY = "kinesis:token";                 // app_config (tenant 1 is fine)
const TOKEN_MAX_AGE_MS = 25 * 24 * 60 * 60 * 1000; // refresh when older than 25 days

// ── Access token (cached in app_config, refreshed at 25 days or on a 401) ──────
async function readStoredToken(env, tid) {
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, TOKEN_KEY).first();
    if (row && row.value) { const t = JSON.parse(row.value); if (t && t.token) return t; }
  } catch { }
  return null;
}
async function storeToken(env, tid, token) {
  try {
    await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(tid, TOKEN_KEY, JSON.stringify({ token, at: Date.now() })).run();
  } catch { }
}
// A typed error we surface cleanly to the page (never a stack trace / token).
function kErr(code, message) { const e = new Error(message); e.code = code; return e; }

async function refreshAccessToken(env, tid) {
  const refresh = env.KINESIS_REFRESH_TOKEN || "";
  if (!refresh) throw kErr("no_refresh_token", "Kinesis is not set up — add KINESIS_REFRESH_TOKEN in Cloudflare.");
  let res;
  try {
    const fd = new FormData();
    fd.append("token", refresh);
    res = await fetch(KINESIS_BASE + "/vapi/v1/accounts/users/oauth2/refresh/", { method: "POST", body: fd });
  } catch {
    throw kErr("kinesis_unreachable", "Couldn't reach Kinesis.");
  }
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.text()).slice(0, 140).replace(/\s+/g, " ").trim(); } catch { }
    throw kErr("token_rejected", "Kinesis rejected the token (HTTP " + res.status + ")" + (detail ? " — " + detail : "") + ". Create a new token in Kinesis and update KINESIS_REFRESH_TOKEN.");
  }
  let data = {};
  try { data = await res.json(); } catch { }
  const token = data && data.token;
  if (!token) throw kErr("token_rejected", "Kinesis accepted the request but returned no access token — check the refresh token is a Kinesis API token (Account Settings → API Integrations).");
  await storeToken(env, tid, token);
  return token;
}
async function getAccessToken(env, tid, force) {
  if (!force) {
    const stored = await readStoredToken(env, tid);
    if (stored && stored.token && (Date.now() - Number(stored.at || 0)) < TOKEN_MAX_AGE_MS) return stored.token;
  }
  return refreshAccessToken(env, tid);
}

// Decode a JWT payload (no verification — diagnostic only) to see which
// account/customer the Kinesis access token is scoped to. Never the signature,
// never the raw token; only id-shaped claims are surfaced.
function tokenScopeHint(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length < 2) return "";
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const claims = JSON.parse(json);
    const fields = [];
    for (const [k, v] of Object.entries(claims)) {
      if (v == null || typeof v === "object") { if (Array.isArray(v)) fields.push(k + "=[" + v.slice(0, 6).join(",") + "]"); continue; }
      if (/email|mail|name|phone|pass/i.test(k)) { fields.push(k + "=[hidden]"); continue; }
      let s = String(v); if (s.length > 28) s = s.slice(0, 28) + "…";
      fields.push(k + "=" + s);
    }
    let out = fields.join(", ");
    if (out.length > 320) out = out.slice(0, 320) + "…";
    return out ? " Token claims: " + out : "";
  } catch { return ""; }
}

// ── Live positions ─────────────────────────────────────────────────────────
function cleanDevice(d) {
  const priv = d.private === true;
  const ts = Number(d.timestamp);
  const lastSeen = isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : null;
  const lat = Number(d.lat), lon = Number(d.lon);
  return {
    id: d.id,
    reg: String(d.vehicle_registration || "").trim(),
    driver: String(d.driver_name || "").trim(),
    private: priv,
    lat: priv || !isFinite(lat) ? null : lat,
    lon: priv || !isFinite(lon) ? null : lon,
    ignition: String(d.ignition || "").toUpperCase() === "Y",
    speed: Number(d.speed) || 0,
    speedUnit: d.speed_measure_text || "MPH",
    heading: isFinite(Number(d.direction)) ? Number(d.direction) : null,
    street: d.street || "",
    town: d.town || "",
    postcode: d.post_code || "",
    lastSeen,
  };
}
async function fetchLivePositions(env, tid, token) {
  const customer = env.KINESIS_CUSTOMER_ID || "";
  if (!customer) throw kErr("no_customer_id", "Kinesis is not set up — add KINESIS_CUSTOMER_ID in Cloudflare.");
  const url = KINESIS_BASE + "/api/mobile/kinesis/device-live-positions/?customer=" + encodeURIComponent(customer) + "&useUTC";
  let res;
  try { res = await fetch(url, { method: "POST", headers: { Authorization: "Bearer " + token } }); }
  catch { throw kErr("kinesis_unreachable", "Couldn't reach Kinesis."); }
  if (res.status === 401) { const e = kErr("unauthorized", "Kinesis rejected the access token."); e.retryable = true; throw e; }
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.text()).slice(0, 160).replace(/\s+/g, " ").trim(); } catch { }
    throw kErr("kinesis_error", "Kinesis positions call failed (HTTP " + res.status + ")" + (detail ? " — " + detail : "") + ". KINESIS_CUSTOMER_ID is set to " + customer + "." + tokenScopeHint(token));
  }
  let data = {};
  try { data = await res.json(); } catch { }
  const devices = Array.isArray(data.devices) ? data.devices : [];
  return devices.map(cleanDevice);
}

// In-memory 30s cache + last-good fallback (per isolate — not stored history).
let POS_CACHE = { at: 0, vans: null };
const POS_TTL_MS = 30 * 1000;

async function getVanPositions(env, tid) {
  if (POS_CACHE.vans && (Date.now() - POS_CACHE.at) < POS_TTL_MS) {
    return { vans: POS_CACHE.vans, fetchedAt: new Date(POS_CACHE.at).toISOString(), stale: false };
  }
  try {
    let token = await getAccessToken(env, tid, false);
    let vans;
    try {
      vans = await fetchLivePositions(env, tid, token);
    } catch (e) {
      if (e && e.retryable) { token = await getAccessToken(env, tid, true); vans = await fetchLivePositions(env, tid, token); }
      else throw e;
    }
    POS_CACHE = { at: Date.now(), vans };
    return { vans, fetchedAt: new Date(POS_CACHE.at).toISOString(), stale: false };
  } catch (e) {
    // Fall back to the last good positions this isolate holds, flagged stale.
    if (POS_CACHE.vans) return { vans: POS_CACHE.vans, fetchedAt: new Date(POS_CACHE.at).toISOString(), stale: true, error: e.message || "Live feed unavailable", code: e.code };
    return { vans: [], fetchedAt: null, stale: true, error: e.message || "Live feed unavailable", code: e.code };
  }
}

// ── Postcode → coordinates (postcodes.io, free; edge-cached 30 days) ──────────
async function geocodePostcode(pc) {
  const clean = String(pc || "").toUpperCase().replace(/\s+/g, "").trim();
  if (!clean) return { error: "no_postcode" };
  let res;
  try { res = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(clean), { cf: { cacheTtl: 2592000, cacheEverything: true } }); }
  catch { return { error: "lookup_failed" }; }
  if (res.status === 404) return { error: "not_found" };
  if (!res.ok) return { error: "lookup_failed" };
  try { const d = await res.json(); const r = d && d.result; if (r && isFinite(r.latitude)) return { lat: Number(r.latitude), lon: Number(r.longitude) }; } catch { }
  return { error: "lookup_failed" };
}

function haversineMi(a, b) {
  const R = 3958.8, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ── Drive matrix: every van (origin) → the job (one destination) ──────────────
// Classic Google Distance Matrix API (the API this portal's GOOGLE_MAPS_KEY
// already has enabled), with departure_time=now so it returns live-traffic
// times. On no key / any failure, a straight-line estimate clearly labelled
// "straight line" (never a silent fallback). Returns an array aligned to origins.
async function driveToJob(env, origins, dest) {
  const n = origins.length;
  const out = new Array(n).fill(null);
  const straight = () => { for (let i = 0; i < n; i++) { const mi = haversineMi(origins[i], dest) * 1.25; out[i] = { miles: Math.round(mi * 10) / 10, mins: Math.max(1, Math.round(mi / 30 * 60)), estimate: true }; } return { rows: out, source: "straight line" }; };
  const key = env.GOOGLE_MAPS_KEY || "";
  if (!key || !n) return straight();
  const destStr = dest[0] + "," + dest[1];
  let anyOk = false;
  try {
    for (let o = 0; o < n; o += 25) {
      const idx = []; for (let k = o; k < Math.min(o + 25, n); k++) idx.push(k);
      const url = "https://maps.googleapis.com/maps/api/distancematrix/json"
        + "?origins=" + encodeURIComponent(idx.map(i => origins[i][0] + "," + origins[i][1]).join("|"))
        + "&destinations=" + encodeURIComponent(destStr)
        + "&mode=driving&units=imperial&departure_time=now&traffic_model=best_guess"
        + "&key=" + encodeURIComponent(key);
      const res = await fetch(url);
      const data = await res.json();
      if (data.status !== "OK") { idx.forEach(i => { const mi = haversineMi(origins[i], dest) * 1.25; out[i] = { miles: Math.round(mi * 10) / 10, mins: Math.max(1, Math.round(mi / 30 * 60)), estimate: true }; }); continue; }
      (data.rows || []).forEach((row, ri) => {
        const i = idx[ri];
        const el = row && row.elements && row.elements[0];
        if (el && el.status === "OK") {
          const dur = el.duration_in_traffic || el.duration;
          out[i] = { miles: Math.round((el.distance.value / 1609.344) * 10) / 10, mins: Math.max(1, Math.round(dur.value / 60)), estimate: false };
          anyOk = true;
        } else { out[i] = { noRoute: true }; }
      });
    }
    return { rows: out, source: anyOk ? "google" : "straight line" };
  } catch { return straight(); }
}

// ── Router ────────────────────────────────────────────────────────────────
export async function handle(request, env, ctx, url, sess) {
  const headers = corsHeaders(env, request);
  const method = request.method.toUpperCase();
  const tid = sess ? sess.tenantId : 1;
  const sub = url.pathname.replace(/^\/fleet-live(?=\/|$)/, "") || "/";

  if (!sess) return jr({ error: "Not authenticated" }, headers, 401);
  if (!(await canFleet(env, tid, sess))) return jr({ error: "You don't have access to the live van map." }, headers, 403);

  // Is Kinesis set up? (no secrets returned — just booleans)
  if (sub === "/config" && method === "GET") {
    return jr({ ok: true, configured: !!(env.KINESIS_REFRESH_TOKEN && env.KINESIS_CUSTOMER_ID), hasRefreshToken: !!env.KINESIS_REFRESH_TOKEN, hasCustomerId: !!env.KINESIS_CUSTOMER_ID, hasGoogleKey: !!env.GOOGLE_MAPS_KEY }, headers);
  }

  // Every van's live position.
  if (sub === "/positions" && method === "GET") {
    const p = await getVanPositions(env, tid);
    return jr({ ok: !p.error || p.vans.length > 0, vans: p.vans, fetchedAt: p.fetchedAt, stale: !!p.stale, error: p.error || null, code: p.code || null }, headers);
  }

  // All vans, nearest (shortest drive time) first, from each van to the job.
  if (sub === "/nearest" && method === "GET") {
    const pc = url.searchParams.get("postcode") || "";
    const geo = await geocodePostcode(pc);
    if (geo.error === "not_found") return jr({ ok: false, error: "Postcode not found — check it and try again." }, headers, 200);
    if (geo.error) return jr({ ok: false, error: "Couldn't look up that postcode." }, headers, 200);

    const p = await getVanPositions(env, tid);
    if (p.error && !p.vans.length) return jr({ ok: false, error: p.error }, headers, 200);

    const dest = [geo.lat, geo.lon];
    const routable = p.vans.filter(v => !v.private && v.lat != null && v.lon != null);
    const origins = routable.map(v => [v.lat, v.lon]);
    const matrix = await driveToJob(env, origins, dest);

    const rows = routable.map((v, i) => {
      const r = matrix.rows[i] || {};
      return { reg: v.reg, driver: v.driver, ignition: v.ignition, lastSeen: v.lastSeen, private: false,
        miles: r.noRoute ? null : (r.miles ?? null), mins: r.noRoute ? null : (r.mins ?? null), estimate: !!r.estimate, noRoute: !!r.noRoute };
    });
    // Private vans + any with no location go at the bottom with "—".
    const bottom = p.vans.filter(v => v.private || v.lat == null || v.lon == null)
      .map(v => ({ reg: v.reg, driver: v.driver, ignition: v.ignition, lastSeen: v.lastSeen, private: v.private, miles: null, mins: null, estimate: false, noRoute: true }));
    rows.sort((a, b) => {
      if (a.mins == null && b.mins == null) return 0;
      if (a.mins == null) return 1;
      if (b.mins == null) return -1;
      return a.mins - b.mins;
    });

    return jr({ ok: true, postcode: pc, jobLat: geo.lat, jobLon: geo.lon, fetchedAt: p.fetchedAt, stale: !!p.stale,
      source: matrix.source, vans: rows.concat(bottom) }, headers);
  }

  return jr({ error: "Not found" }, headers, 404);
}
