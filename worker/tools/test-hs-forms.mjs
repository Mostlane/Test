// Site forms (induction / CDM / hot-works) — project-scoped access control.
// A permitted site manager may complete a site form on any project they can see,
// WITHOUT full H&S access; other document types + projects they can't see stay
// blocked. Full H&S access does everything. Mock D1/R2. Run:
//   node --no-warnings worker/tools/test-hs-forms.mjs
import * as hs from "../src/routes/hs.js";

// ── Mock D1: a few tables keyed in memory, routed by SQL shape ────────────────
function makeDB(seed) {
  const T = {
    user_permissions: seed.user_permissions || {},   // { username: {Perm:"Yes"} }
    hs_documents: {},                                 // id -> row
    projects: seed.projects || {},                    // id -> { data:{visibleTo:[...]} }
    app_config: seed.app_config || {},                // key -> value(JSON string)
    project_files: {},                                // id -> row
  };
  const prepare = (sql) => {
    let binds = [];
    const st = {
      bind(...a) { binds = a; return st; },
      async all() {
        if (/SELECT id, name, number, data FROM projects/.test(sql)) {
          return { results: Object.entries(T.projects).map(([id, p]) => ({ id, name: p.name || id, number: p.number || "", data: JSON.stringify(p.data || {}) })) };
        }
        if (/FROM user_permissions/.test(sql)) {
          const [, un] = binds; const p = T.user_permissions[un] || {};
          return { results: Object.entries(p).map(([permission, v]) => ({ permission, value: v === "Yes" ? 1 : 0 })) };
        }
        if (/FROM hs_documents WHERE tenant_id=\? AND project_id=\?/.test(sql)) {
          const pid = String(binds[1]);
          return { results: Object.values(T.hs_documents).filter(r => String(r.project_id) === pid) };
        }
        if (/SELECT ref FROM hs_documents/.test(sql)) {
          const dt = binds[1];
          return { results: Object.values(T.hs_documents).filter(r => r.doc_type === dt && r.ref).map(r => ({ ref: r.ref })) };
        }
        return { results: [] };
      },
      async first() {
        if (/SELECT value FROM app_config WHERE .*key='hs:formusers'/.test(sql)) {
          const v = T.app_config["hs:formusers"]; return v ? { value: v } : null;
        }
        if (/SELECT data FROM projects WHERE/.test(sql)) {
          const p = T.projects[String(binds[1])]; return p ? { data: JSON.stringify(p.data || {}) } : null;
        }
        if (/SELECT id FROM projects WHERE/.test(sql)) {
          return T.projects[String(binds[1])] ? { id: String(binds[1]) } : null;
        }
        if (/SELECT project_id FROM hs_documents/.test(sql)) {
          const r = T.hs_documents[String(binds[1])]; return r ? { project_id: r.project_id } : null;
        }
        if (/SELECT id, ref, project_id FROM hs_documents/.test(sql)) {
          const r = T.hs_documents[String(binds[1])]; return r ? { id: r.id, ref: r.ref, project_id: r.project_id } : null;
        }
        if (/SELECT \* FROM hs_documents WHERE tenant_id=\? AND id=\?/.test(sql)) {
          return T.hs_documents[String(binds[1])] || null;
        }
        return null;
      },
      async run() {
        if (/^ALTER TABLE/.test(sql.trim())) return { meta: {} };
        if (/INSERT INTO hs_documents/.test(sql)) {
          // (tenant_id,id,doc_type,ref,site,status,data,project_id,created_by,created_at,updated_at)
          const [tenant_id, id, doc_type, ref, site, status, data, project_id, created_by, created_at, updated_at] = binds;
          T.hs_documents[id] = { tenant_id, id, doc_type, ref, site, status, data, project_id, created_by, created_at, updated_at, attachments: null, sign_requests: null };
        } else if (/UPDATE hs_documents SET ref=\?, site=\?, status=\?, data=\?, project_id=\?/.test(sql)) {
          const [ref, site, status, data, project_id, updated_at, , id] = binds;
          const r = T.hs_documents[id]; if (r) Object.assign(r, { ref, site, status, data, project_id, updated_at });
        } else if (/UPDATE hs_documents SET data=\?/.test(sql)) {
          const [data, updated_at, , id] = binds; const r = T.hs_documents[id]; if (r) Object.assign(r, { data, updated_at });
        } else if (/INSERT INTO app_config/.test(sql)) {
          const [, key, value] = binds; T.app_config[key] = value;
        } else if (/INSERT INTO project_files/.test(sql)) {
          const id = binds[0]; T.project_files[id] = { id };
        } else if (/DELETE FROM project_files/.test(sql)) {
          delete T.project_files[String(binds[1])];
        }
        return { meta: {} };
      },
    };
    return st;
  };
  return { prepare, _T: T };
}

function makeEnv(seed) {
  const DB = makeDB(seed);
  const r2 = { async put() {}, async get() { return null; }, async delete() {}, async list() { return { objects: [] }; } };
  return { DB, JOB_FILES: r2, ASSET_BUCKET: r2, PORTAL_BRIDGE_SECRET: "testsecret" };
}
const sess = un => ({ tenantId: 1, user: { username: un } });
async function call(env, s, method, path, body) {
  const url = new URL("https://api.test" + path);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await hs.handle(req, env, { waitUntil() {} }, url, s);
  let j = null; try { j = await res.clone().json(); } catch {}
  return { status: res.status, j };
}

let fail = 0; const ok = (n, c, x = "") => { console.log((c ? "PASS" : "FAIL") + "  " + n + (x ? "  → " + x : "")); if (!c) fail++; };

const SEED = {
  user_permissions: {
    "Full Boss": { FullAccess: "Yes" },
    "Sara Site": { Projects: "Yes" },        // site manager: project-view + on the CDM allow-list
    "Nancy None": { Projects: "Yes" },        // project-view but NOT on any allow-list
    // "Carl Foreman" has NO permissions at all — only the foreman link lets him in.
  },
  projects: {
    "PRJ-open": { name: "Open Project", number: "P1", data: { visibleTo: [], foremen: ["Carl Foreman"] } },   // everyone w/ Projects; Carl is foreman
    "PRJ-sara": { name: "Sara Project", number: "P2", data: { visibleTo: ["Sara Site"] } },   // only Sara
    "PRJ-other": { name: "Other Project", number: "P3", data: { visibleTo: ["Someone Else"] } }, // not Sara/Carl
  },
  app_config: { "hs:formusers": JSON.stringify({ induction: [], cdm: ["Sara Site"], hotworks: [] }) },
};

// A — Sara (CDM allow-list, can see PRJ-open) creates a CDM → allowed
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Sara Site"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-open", site: "Test Project", data: { answers: { "0-0": "yes" } } });
  ok("site manager can create a CDM on a visible project", r.status === 200 && r.j && r.j.ok, "status " + r.status);
  // and it stored the project link
  const getr = await call(env, sess("Sara Site"), "GET", "/hs/doc?id=" + r.j.id);
  ok("…the created CDM carries its projectId", getr.j && getr.j.doc && getr.j.doc.projectId === "PRJ-open");
}

// B — Sara tries a RAMS (not a site form) → blocked
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Sara Site"), "POST", "/hs/doc", { doc_type: "rams", projectId: "PRJ-open", data: {} });
  ok("site manager CANNOT create a non-site-form (rams)", r.status === 403, "status " + r.status); }

// C — Sara tries CDM on a project she can't see → blocked
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Sara Site"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-other", data: {} });
  ok("site manager CANNOT use a form on a project they can't see", r.status === 403, "status " + r.status); }

// C2 — Sara tries a CDM with no project link → blocked (must be against a project)
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Sara Site"), "POST", "/hs/doc", { doc_type: "cdm", data: {} });
  ok("site manager CANNOT create an unlinked form", r.status === 403, "status " + r.status); }

// D — Nancy (no allow-list) tries CDM → blocked
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Nancy None"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-open", data: {} });
  ok("a user not on any allow-list CANNOT create a site form", r.status === 403, "status " + r.status); }

// E — Full Access creates a RAMS → allowed (regression: H&S still does everything)
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Full Boss"), "POST", "/hs/doc", { doc_type: "rams", data: {} });
  ok("full H&S access can still create a RAMS", r.status === 200 && r.j && r.j.ok, "status " + r.status); }

// F — project-forms list access
{ const env = makeEnv(SEED);
  await call(env, sess("Sara Site"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-sara", site: "S", data: {} });
  const r = await call(env, sess("Sara Site"), "GET", "/hs/project-forms?projectId=PRJ-sara");
  ok("site manager lists their project's forms", r.status === 200 && r.j && r.j.ok && r.j.items.length === 1 && r.j.can.cdm === true, "status " + r.status);
  const r2 = await call(env, sess("Nancy None"), "GET", "/hs/project-forms?projectId=PRJ-open");
  ok("a no-access user is refused the project-forms list", r2.status === 403, "status " + r2.status); }

// G — who-can-use settings: FullAccess only
{ const env = makeEnv(SEED);
  const deny = await call(env, sess("Sara Site"), "POST", "/hs/form-users", { cdm: ["X"] });
  ok("non-admin CANNOT change the form allow-list", deny.status === 403, "status " + deny.status);
  const allow = await call(env, sess("Full Boss"), "POST", "/hs/form-users", { induction: ["A"], cdm: ["B"], hotworks: ["C"] });
  ok("admin CAN change the form allow-list", allow.status === 200 && allow.j.ok, "status " + allow.status);
  const got = await call(env, sess("Full Boss"), "GET", "/hs/form-users");
  ok("…and it persists", got.j && got.j.users && got.j.users.cdm[0] === "B"); }

// H — file-to-project refuses a user with no access to the form's project
{ const env = makeEnv(SEED);
  const made = await call(env, sess("Full Boss"), "POST", "/hs/doc", { doc_type: "hotworks", projectId: "PRJ-other", site: "S", status: "open", data: {} });
  const r = await call(env, sess("Sara Site"), "POST", "/hs/doc/file-to-project", { id: made.j.id, pages: ["x"] });
  ok("file-to-project refuses a form on a project you can't see", r.status === 403, "status " + r.status); }

// ── Foreman path: being the project's foreman grants site-form access with NO
//    other permission (not on any allow-list, no Projects view). ────────────────
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });

// I — Carl (foreman of PRJ-open, zero perms) creates a CDM on PRJ-open → allowed
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Carl Foreman"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-open", site: "Open Project", data: { date: today } });
  ok("a foreman (no other perms) can complete their project's CDM", r.status === 200 && r.j && r.j.ok, "status " + r.status); }

// J — Carl tries a CDM on a project he isn't foreman of / can't see → blocked
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Carl Foreman"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-sara", data: {} });
  ok("a foreman CANNOT use a form on a project they don't run", r.status === 403, "status " + r.status); }

// K/L — my-foreman-projects reflects the foreman + today's CDM status
{ const env = makeEnv(SEED);
  const before = await call(env, sess("Carl Foreman"), "GET", "/hs/my-foreman-projects");
  ok("my-foreman-projects lists the foreman's project", before.status === 200 && before.j.projects.length === 1 && before.j.projects[0].id === "PRJ-open");
  ok("…cdmDoneToday is false before completing", before.j.projects[0].cdmDoneToday === false);
  await call(env, sess("Carl Foreman"), "POST", "/hs/doc", { doc_type: "cdm", projectId: "PRJ-open", site: "Open Project", data: { date: today } });
  const after = await call(env, sess("Carl Foreman"), "GET", "/hs/my-foreman-projects");
  ok("…cdmDoneToday flips to true once today's CDM is in", after.j.projects[0].cdmDoneToday === true); }

// M — a non-foreman with no access gets nothing from my-foreman-projects
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Nancy None"), "GET", "/hs/my-foreman-projects");
  ok("a non-foreman sees no foreman projects", r.status === 200 && r.j.projects.length === 0); }

// N — project-forms for a foreman: allowed, with can.* true (they run the site)
{ const env = makeEnv(SEED);
  const r = await call(env, sess("Carl Foreman"), "GET", "/hs/project-forms?projectId=PRJ-open");
  ok("a foreman can list + create their project's forms", r.status === 200 && r.j.ok && r.j.can.cdm === true && r.j.can.hotworks === true, "status " + r.status); }

console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
