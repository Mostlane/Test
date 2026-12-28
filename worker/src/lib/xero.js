// Xero API client — ONE organisation, signed in by the portal itself.
//
// HOW THE PORTAL SIGNS IN (checked against Xero's docs, 28 Dec 2026):
//   Xero stopped selling "Custom Connections" on 1 Dec 2026. A background job
//   for one organisation is now a "Single Organisation App" (developer.xero.com
//   → My Apps → new app → "Just my organisation") on the Maker plan or above,
//   which is what allows the Client Credentials sign-in used here: the app's
//   client id + secret are swapped for a 30-minute access token, with no person
//   signing in and no refresh token to keep. Only the Xero organisation's owner
//   can create that app.
//
//   The id + secret live ONLY as Cloudflare secrets on this worker
//   (XERO_CLIENT_ID, XERO_CLIENT_SECRET) — never in git, never in D1, never sent
//   to a browser. The access token is kept in this isolate's memory only.
//
// SCOPES asked for (the least that the payroll feed needs):
//   payroll.employees.read  — who is on the payroll (names + pay calendar only are kept)
//   payroll.settings.read   — pay items (earnings rates) and pay calendars
//   payroll.timesheets      — create / replace / approve timesheets
// A different list can be set without a deploy (the caller passes `scope`).
//
// Nothing in here sends anything by itself: it is only ever called by
// routes/xeropayroll.js, which is switched OFF until a director turns it on.

const TOKEN_URL = "https://identity.xero.com/connect/token";
const API = "https://api.xero.com";
const PAYROLL = API + "/payroll.xro/2.0";
export const XERO_SCOPE = "payroll.employees.read payroll.settings.read payroll.timesheets";

// A VALUE, never a promise (a promise made by one request can't be awaited by another).
let MEMO = null;   // { key, token, exp, tenantId, tenantName }

export const xeroConfigured = env => !!(env && env.XERO_CLIENT_ID && env.XERO_CLIENT_SECRET);
export const xeroReset = () => { MEMO = null; };
const doFetch = (env, url, init) => (env && env.__xeroFetch) ? env.__xeroFetch(url, init) : fetch(url, init);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A Xero error body in words. Payroll errors are a "Problem" object
// ({ title, detail, invalidFields:[{name,reason}] }), sometimes nested as .problem.
export function xeroProblem(data, status) {
  const p = (data && data.problem) || data || {};
  const parts = [];
  const fields = Array.isArray(p.invalidFields) ? p.invalidFields.map(f => f && f.reason).filter(Boolean) : [];
  if (fields.length) parts.push(fields.join(" "));
  else if (p.detail) parts.push(String(p.detail));
  else if (p.title) parts.push(String(p.title));
  else if (p.Message || p.message) parts.push(String(p.Message || p.message));
  else if (p.error_description || p.error) parts.push(String(p.error_description || p.error));
  let msg = parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 400);
  if (!msg) msg = status === 401 || status === 403 ? "Xero refused the sign-in." : status === 429 ? "Xero is busy (too many requests) — try again in a minute."
    : status >= 500 ? "Xero isn't answering at the moment." : "Xero refused the request (" + status + ").";
  return msg;
}

// A 30-minute access token (+ which organisation it is for). Throws a plain-
// English Error when Xero won't give one.
export async function xeroToken(env, opts = {}) {
  if (!xeroConfigured(env)) throw new Error("Xero isn't connected yet — the app's client id and secret haven't been added to Cloudflare.");
  const scope = String(opts.scope || XERO_SCOPE).trim();
  const key = String(env.XERO_CLIENT_ID) + "|" + scope;
  if (!opts.force && MEMO && MEMO.key === key && MEMO.exp > Date.now() + 60000) return MEMO;
  let res, data = null;
  try {
    res = await doFetch(env, TOKEN_URL, { method: "POST",
      headers: { "Authorization": "Basic " + btoa(env.XERO_CLIENT_ID + ":" + env.XERO_CLIENT_SECRET), "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: "grant_type=client_credentials&scope=" + encodeURIComponent(scope) });
    data = await res.json().catch(() => null);
  } catch (e) { throw new Error("Couldn't reach Xero to sign in (" + String(e && e.message || e).slice(0, 120) + ")."); }
  if (!res.ok || !data || !data.access_token) {
    const code = String((data && data.error) || "");
    if (code === "invalid_client") throw new Error("Xero didn't recognise the app's client id or secret — check both were copied in full, or make a new secret in the Xero app and replace it in Cloudflare.");
    if (code === "invalid_scope") throw new Error("Xero refused the permissions asked for — in the Xero app, tick: " + scope.split(/\s+/).join(", ") + ".");
    if (code === "unauthorized_client") throw new Error("That Xero app isn't allowed to sign in by itself — it needs the Client Credentials sign-in (Maker plan or above), and to be authorised for the organisation.");
    throw new Error("Xero wouldn't sign the portal in: " + xeroProblem(data, res.status));
  }
  const memo = { key, token: data.access_token, exp: Date.now() + (Number(data.expires_in) || 1800) * 1000, tenantId: "", tenantName: "" };
  // Which organisation is this app authorised for? (Not strictly needed for a
  // single-organisation app, but it lets the page say "Connected to <name>".)
  try {
    const c = await doFetch(env, API + "/connections", { headers: { "Authorization": "Bearer " + memo.token, "Accept": "application/json" } });
    const list = c.ok ? await c.json().catch(() => []) : [];
    const org = (Array.isArray(list) ? list : []).find(x => x && x.tenantType === "ORGANISATION") || (Array.isArray(list) ? list[0] : null);
    if (org) { memo.tenantId = String(org.tenantId || ""); memo.tenantName = String(org.tenantName || ""); }
  } catch {}
  MEMO = memo;
  return memo;
}

// One Payroll (UK) API call. → { ok, status, data, error }. Never throws for a
// Xero-side refusal — `error` says why in words. A stale token is renewed once;
// "too many requests" / a brief outage is retried once after a short wait.
export async function xeroFetch(env, path, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  let t;
  try { t = await xeroToken(env, { scope: opts.scope }); } catch (e) { return { ok: false, status: 0, data: null, error: String(e && e.message || e) }; }
  const url = /^https:/.test(path) ? path : PAYROLL + path;
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers = { "Authorization": "Bearer " + t.token, "Accept": "application/json" };
    if (t.tenantId) headers["Xero-Tenant-Id"] = t.tenantId;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idem) headers["Idempotency-Key"] = String(opts.idem).slice(0, 128);
    let res, data = null;
    try {
      res = await doFetch(env, url, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
      const text = await res.text();
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    } catch (e) {
      if (attempt < 1) { await sleep(env && env.__xeroFetch ? 0 : 800); continue; }
      return { ok: false, status: 0, data: null, error: "Couldn't reach Xero (" + String(e && e.message || e).slice(0, 120) + ")." };
    }
    if (res.status === 401 && attempt === 0) {           // the token lapsed early — get a new one, once
      try { t = await xeroToken(env, { scope: opts.scope, force: true }); } catch (e) { return { ok: false, status: 401, data, error: String(e && e.message || e) }; }
      continue;
    }
    if ((res.status === 429 || res.status === 503) && attempt < 1) {
      const wait = Math.min(5, Math.max(1, Number(res.headers.get("Retry-After")) || 2));
      await sleep(env && env.__xeroFetch ? 0 : wait * 1000);
      continue;
    }
    if (!res.ok) return { ok: false, status: res.status, data, error: xeroProblem(data, res.status) };
    return { ok: true, status: res.status, data, error: "" };
  }
  return { ok: false, status: 0, data: null, error: "Xero didn't answer." };
}

// Every page of a list endpoint. `key` is the array's name in the reply
// ("employees", "earningsRates", "payRunCalendars", "timesheets").
export async function xeroList(env, path, key, opts = {}) {
  const out = []; const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 20; page++) {
    const r = await xeroFetch(env, path + sep + "page=" + page, opts);
    if (!r.ok) return { ok: false, status: r.status, error: r.error, items: out };
    const items = (r.data && Array.isArray(r.data[key])) ? r.data[key] : [];
    out.push(...items);
    const pg = (r.data && r.data.pagination) || {};
    if (!items.length || !(Number(pg.pageCount) > page)) break;
  }
  return { ok: true, status: 200, error: "", items: out };
}
