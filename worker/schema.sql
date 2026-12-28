-- ============================================================================
-- Mostlane Portal — D1 schema (single database for the whole portal)
-- Replaces: users.json, holiday-*.json, vans.json, van-scores.json,
--           sites.json, assets/*.json, eicr-log*.json, activity-log.json,
--           and the per-Worker KV namespaces.
-- Out of scope (separate / later systems): Purchase Orders & suppliers,
--           Hours/Timesheets, Labour Planning.
--
-- Apply:  npx wrangler d1 execute mostlane --file=./schema.sql --remote
-- Field names mirror the existing JSON so migration is a straight map.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ── Tenants (multi-tenant SaaS foundation) ──────────────────────────────────
-- One row per customer company. Every data table carries a tenant_id pointing
-- here; a request may only ever touch its own tenant's rows (enforced by
-- lib/tenantdb.js). Tenant 1 = the origin company (Mostlane). Existing live
-- data is migrated with worker/migrations/001-multitenant.sql.
CREATE TABLE IF NOT EXISTS tenants (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT UNIQUE,
  company_name TEXT NOT NULL,
  status       TEXT DEFAULT 'active',   -- active | trialing | past_due | suspended | cancelled
  plan         TEXT DEFAULT 'standard',
  seat_limit   INTEGER,
  branding     TEXT,                    -- JSON: logo, accent colour, menu bg
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  trial_ends_at TEXT,
  created_at   TEXT DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO tenants (id, slug, company_name, status)
VALUES (1, 'mostlane', 'Mostlane', 'active');

-- ── Users & access ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL DEFAULT 1,
  engineer_number TEXT,
  first_name      TEXT,
  last_name       TEXT,
  username        TEXT NOT NULL UNIQUE,
  email           TEXT,
  password_hash   TEXT,                 -- PBKDF2 (new) or legacy sha256 (auto-upgraded on login)
  password_algo   TEXT DEFAULT 'sha256',-- 'sha256' (legacy) | 'pbkdf2'
  vehicle_assigned TEXT,
  employment_type TEXT,                 -- Employed | Self Employed
  status          TEXT DEFAULT 'Active',
  sharepoint_path TEXT,
  must_change_password INTEGER DEFAULT 0,  -- force change on next login (admin reset / new user)
  profile         TEXT,                    -- JSON: rates, fuel, contact/HR details, etc.
  created_at      TEXT DEFAULT (datetime('now')),
  updated_at      TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

-- Permissions as flexible key/value (FullAccess, PurchaseOrders, CheckInOut,
-- Holiday, Forms, Assets, AddSite, MyDocuments, Compliance, HoursDashboard,
-- Sites, Users, DeviceAdmin, EngineersHoursMenu, Projects, ProjectsAdmin,
-- HolidayAdmin, Weekly, TimesheetAdmin, LabourPlanning, SLA, Vehicles, ...).
CREATE TABLE IF NOT EXISTS user_permissions (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  username   TEXT NOT NULL,
  permission TEXT NOT NULL,
  value      INTEGER NOT NULL DEFAULT 0,  -- 0 = No, 1 = Yes
  PRIMARY KEY (username, permission)
);

-- ── Sessions (server-side auth — replaces localStorage-only "logged in") ────
CREATE TABLE IF NOT EXISTS sessions (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  token       TEXT PRIMARY KEY,          -- random id; signed value sent to client
  username    TEXT NOT NULL,
  device_id   TEXT,
  created_at  TEXT DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions(username);

-- Story Mode: one shift row per engineer per day (clock on/off, mileage, fuel).
CREATE TABLE IF NOT EXISTS shifts (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  username      TEXT NOT NULL,
  date          TEXT NOT NULL,
  clock_on_at   TEXT,
  clock_on_gps  TEXT,
  start_mileage INTEGER,
  clock_off_at  TEXT,
  clock_off_gps TEXT,
  end_mileage   INTEGER,
  fuel          TEXT,
  data          TEXT,
  PRIMARY KEY (username, date)
);

-- Office clock in/out: one row per clock-in→clock-out segment (breaks allowed).
-- The weekly master timesheet sums each user's segments per day. The clock only
-- shows on devices flagged office_clock=1 for a user holding the OfficeClock perm.
CREATE TABLE IF NOT EXISTS office_shifts (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT NOT NULL,
  date       TEXT NOT NULL,          -- Europe/London calendar day yyyy-mm-dd (of the effective start)
  clock_in   TEXT NOT NULL,          -- ISO UTC timestamp (auto-captured original)
  clock_out  TEXT,                   -- ISO UTC timestamp (NULL = still running)
  device_id  TEXT,
  edited_in  TEXT,                   -- admin override start (NULL = use clock_in)
  edited_out TEXT,                   -- admin override end   (NULL = use clock_out)
  edited_by  TEXT,                   -- admin who last edited
  edited_at  TEXT,                   -- when edited
  edit_note  TEXT,                   -- optional reason
  voided     INTEGER DEFAULT 0,      -- 1 = excluded from totals
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_office_shifts_user_date ON office_shifts(username, date);
CREATE INDEX IF NOT EXISTS idx_office_shifts_date ON office_shifts(date);

-- Customers (clients) — own sites; billing details feed quoting/invoicing.
CREATE TABLE IF NOT EXISTS customers (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id              TEXT PRIMARY KEY,   -- slug, matches sites.client
  name            TEXT,
  contact_name    TEXT,
  email           TEXT,
  phone           TEXT,
  invoice_email   TEXT,
  billing_address TEXT,
  notes           TEXT,
  created_at      TEXT DEFAULT (datetime('now')),
  updated_at      TEXT
);

-- Sites — replaces the mostlane-sites Worker's KV. Full site JSON in `data`.
CREATE TABLE IF NOT EXISTS sites (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  client      TEXT NOT NULL,          -- customer id (slug)
  site_number TEXT NOT NULL,
  site_name   TEXT,
  postcode    TEXT,
  active      INTEGER DEFAULT 1,
  job_number  TEXT,
  data        TEXT,
  updated_at  TEXT,
  PRIMARY KEY (client, site_number)
);

-- On-call rota: append-only log; the latest row per role is the current holder.
CREATE TABLE IF NOT EXISTS oncall_log (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  role   TEXT NOT NULL,             -- 'engineer' | 'manager'
  name   TEXT NOT NULL,
  set_by TEXT,
  set_at TEXT DEFAULT (datetime('now'))
);

-- Engineer daily logs (replaces the Zapier daily-log form).
CREATE TABLE IF NOT EXISTS daily_logs (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  engineer       TEXT NOT NULL,
  date           TEXT NOT NULL,
  site           TEXT,
  standard_hours REAL,
  overtime_hours REAL,
  travel_time    REAL,
  mileage        REAL,
  notes          TEXT,
  submitted_by   TEXT,
  created_at     TEXT DEFAULT (datetime('now'))
);

-- Story Mode: one weekly vehicle (van walkaround) check per engineer.
CREATE TABLE IF NOT EXISTS vehicle_checks (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  username      TEXT NOT NULL,
  week          TEXT NOT NULL,   -- Monday date yyyy-mm-dd
  vehicle       TEXT,
  checked_at    TEXT,
  safe_to_drive INTEGER,
  items         TEXT,            -- JSON of checklist items
  note          TEXT,
  PRIMARY KEY (username, week)
);

-- Portal vehicle registry (MOT/tax/service moved off the old standalone worker).
-- Self-migrating via ensureVehTable() in routes/fleet.js; this is the reference.
CREATE TABLE IF NOT EXISTS vehicles (
  tenant_id          INTEGER NOT NULL DEFAULT 1,
  reg                TEXT NOT NULL,
  make TEXT, model TEXT, fuel TEXT,
  active             INTEGER DEFAULT 1,
  mot_due TEXT, tax_due TEXT,
  next_service       TEXT,            -- fixed date, used only when no interval set
  notes              TEXT,
  svc_interval_days  INTEGER,         -- service every N days (or…)
  svc_interval_miles INTEGER,         -- …every N miles (whichever comes first)
  last_service_date  TEXT,
  last_service_miles INTEGER,
  warn_days          INTEGER,         -- pre-warning window (default 30)
  warn_miles         INTEGER,         -- pre-warning window (default 1000)
  specs              TEXT,            -- extra spec fields as JSON [{label,value}] (AC, payload, dimensions, handsfree…)
  finance            TEXT,            -- financials JSON {ownership,insuranceYear,roadTaxYear,financeMonthly,financeEnd,allowedMiles,excessPence,note}
  at                 TEXT,
  PRIMARY KEY (tenant_id, reg)
);
-- Current odometer per vehicle is derived from vehicle_checks.items.mileage
-- (latest checked_at wins) — not stored on the vehicles row.

-- Driver assignment history: who drives which reg, and when (routes/fleet.js).
CREATE TABLE IF NOT EXISTS vehicle_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  reg TEXT NOT NULL, username TEXT NOT NULL,
  start_date TEXT NOT NULL, end_date TEXT,   -- end_date NULL = current
  assigned_by TEXT, at TEXT
);

-- Van driver timesheets (door-to-door pay from the fleet report; routes/fleet.js).
CREATE TABLE IF NOT EXISTS van_timesheets (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  week TEXT NOT NULL, username TEXT NOT NULL,
  data TEXT, at TEXT,                          -- data = JSON { days: {...} }
  PRIMARY KEY (tenant_id, week, username)
);
-- Vehicle repair/invoice documents live in R2 (JOB_FILES) under
-- vehicledocs/<tenant>/<REG>/… — no D1 table.

-- Vehicle maintenance log: dated, categorised work with cost-split allocations
-- and an optional document per record (routes/fleet.js). Self-migrating via
-- ensureMaintTable(). allocs = JSON [{cat,cost}] — a shared invoice can split its
-- cost across categories (Brakes £200 / Tyres £250) so category totals combine.
-- The record's document (if any) lives in R2 under vehiclemaint/<tenant>/<REG>/…
CREATE TABLE IF NOT EXISTS vehicle_maintenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL DEFAULT 1,
  reg         TEXT NOT NULL,
  date        TEXT,                     -- date the work was done (YYYY-MM-DD)
  description TEXT,
  allocs      TEXT,                     -- JSON [{cat,cost}] category cost split
  doc_key     TEXT, doc_name TEXT,      -- optional R2 document (vehiclemaint/…)
  by          TEXT, at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vmaint_reg ON vehicle_maintenance(tenant_id,reg);
-- Managed maintenance category list (name + colour) is app_config
-- fleet:maintcats:<tenant> (JSON [{name,colour}]).

-- Van handovers: a detailed condition check sent to a newly-assigned driver
-- (routes/fleet.js). Self-migrating via ensureHandoverTable(). status =
-- pending|done|cancelled|superseded. items JSON = { answers, defectNotes,
-- conditionInterior, conditionExterior, damage:[{note,photo}], slotPhotos,
-- photos, signature } — all photo/signature values are ASSET_BUCKET keys under
-- handover/<user>/<id>/… (served by the public /asset-image + /asset-thumb).
CREATE TABLE IF NOT EXISTS vehicle_handovers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL DEFAULT 1,
  reg           TEXT NOT NULL,
  username      TEXT NOT NULL,             -- the new driver who must complete it
  status        TEXT DEFAULT 'pending',
  requested_by  TEXT, requested_at TEXT,
  completed_at  TEXT,
  mileage       TEXT, safe_to_drive INTEGER,
  note          TEXT, items TEXT
);
CREATE INDEX IF NOT EXISTS idx_handover_reg  ON vehicle_handovers(tenant_id,reg);
CREATE INDEX IF NOT EXISTS idx_handover_user ON vehicle_handovers(tenant_id,username,status);

-- Fuel card spend entries (routes/fleet.js, /fleet/fuel/*). Self-migrating via
-- ensureFuelTable(). A card = a user's profile.fuelCard; MPG is derived per
-- vehicle from these litres + the van-check odometer span (miles ÷ gallons).
CREATE TABLE IF NOT EXISTS fuel_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  card      TEXT,                     -- fuel card number (→ user via profile.fuelCard)
  username  TEXT,                     -- resolved card holder at entry time
  date      TEXT,                     -- YYYY-MM-DD of the fill
  litres    REAL, cost REAL,          -- volume + spend (£)
  note      TEXT, by TEXT, at TEXT
);
CREATE INDEX IF NOT EXISTS idx_fuel_card ON fuel_entries(tenant_id,card);
-- The handover checklist/equipment/photo template is app_config
-- handover:template:<tenant> (defaults in fleet.js until customised).

-- Self-service password reset tokens (forgot-password flow).
CREATE TABLE IF NOT EXISTS password_resets (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used       INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pwreset_username ON password_resets(username);

-- Device locking (replaces userdevicekv Worker)
CREATE TABLE IF NOT EXISTS devices (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  device_id   TEXT PRIMARY KEY,
  username    TEXT NOT NULL,
  label       TEXT,
  office_clock INTEGER DEFAULT 0,          -- 1 = show the office clock on this device
  registered_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_devices_username ON devices(username);

-- Login history (replaces login /admin/login-history)
CREATE TABLE IF NOT EXISTS login_history (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  username  TEXT,
  device_id TEXT,
  ip        TEXT,
  user_agent TEXT,
  outcome   TEXT,                        -- success | fail
  at        TEXT DEFAULT (datetime('now'))
);

-- ── Check-in/out, Hours/Timesheets, Labour, Vehicles, Sites, Compliance,
--    Projects and Purchase Orders are intentionally NOT modelled here — they're
--    handled by separate / later systems.

-- ── Holidays (full port of mostlane-holidays Worker) ────────────────────────
-- Leave requests (was HOLIDAYS_KV `holiday:<id>`).
CREATE TABLE IF NOT EXISTS holidays (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id           TEXT PRIMARY KEY,          -- "H-<timestamp>"
  username     TEXT NOT NULL,
  engineer     TEXT,                      -- display name (username with dot->space)
  year         INTEGER NOT NULL,
  start_date   TEXT NOT NULL,
  end_date     TEXT NOT NULL,
  days         REAL,                      -- weekdays inclusive (0.5 = half day)
  half         TEXT,                      -- 'AM' | 'PM' for half-day bookings
  type         TEXT,                      -- Annual Leave | Sick | ...
  notes        TEXT,
  status       TEXT DEFAULT 'Pending',    -- Pending | Approved | Rejected | Cancelled
  submitted_at TEXT,
  approved_by  TEXT,
  decision_at  TEXT,
  cancelled_by TEXT,
  cancel_note  TEXT
);
CREATE INDEX IF NOT EXISTS idx_holidays_user_year ON holidays(username, year);
CREATE INDEX IF NOT EXISTS idx_holidays_year_status ON holidays(year, status);

-- System-generated per-user days for bank holidays & company shutdowns
-- (was HOLIDAYS_KV `system:<kind>:<year>:<date>:<username>`).
CREATE TABLE IF NOT EXISTS holiday_system_days (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  kind       TEXT NOT NULL,               -- 'bankholiday' | 'shutdown'
  year       INTEGER NOT NULL,
  date       TEXT NOT NULL,
  username   TEXT NOT NULL,
  id         TEXT,
  engineer   TEXT,
  label      TEXT,
  days       INTEGER DEFAULT 1,
  category   TEXT,                         -- 'BankHoliday' | 'Shutdown'
  worked     INTEGER DEFAULT 0,            -- 0/1
  status     TEXT,                         -- 'Deducted' | 'Credited'
  created_at TEXT,
  updated_by TEXT,
  updated_at TEXT,
  PRIMARY KEY (kind, year, date, username)
);
CREATE INDEX IF NOT EXISTS idx_sysdays_year_user ON holiday_system_days(year, username);

-- Per-user yearly allowance override (was HOLIDAY_CONFIG_KV `allowance:<year>:<user>`).
CREATE TABLE IF NOT EXISTS holiday_allowance (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  year      INTEGER NOT NULL,
  username  TEXT NOT NULL,
  allowance INTEGER NOT NULL,                 -- the FULL annual figure (pro-rated on read for a join-year starter)…
  exact     INTEGER DEFAULT 0,                -- …unless exact=1: then `allowance` IS the final figure for the year (a manual override, never pro-rated)
  PRIMARY KEY (year, username)
);

-- Audit log (was HOLIDAY_LOG_KV `log:<id>:<ts>`).
CREATE TABLE IF NOT EXISTS holiday_log (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT,
  action     TEXT,
  by_user    TEXT,
  at         TEXT DEFAULT (datetime('now'))
);

-- Year config (defaultAllowance) and the bank-holiday / shutdown date lists are
-- stored in app_config under keys:
--   holiday:config:<year>        -> { "defaultAllowance": 28 }
--   holiday:bankholidays:<year>  -> [ { "date": "...", "label": "..." }, ... ]
--   holiday:shutdown:<year>      -> [ { "date": "...", "label": "..." }, ... ]

-- ── Assets / plant (full port of mostlane-assets Worker) ────────────────────
-- The Worker stored each asset as free-form JSON (ASSETS_KV key = asset id),
-- merging updates with {...existing, ...body}. We keep that exactly: full JSON
-- in `data`, with assigned_to denormalised for the /assets?user= filter.
-- Asset images stay in the ASSET_BUCKET R2 bucket.
CREATE TABLE IF NOT EXISTS assets (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id          TEXT PRIMARY KEY,
  assigned_to TEXT,
  data        TEXT NOT NULL                -- full asset JSON (name, serial, value,
                                           -- shared, calibrationDate, images[], ...)
);
CREATE INDEX IF NOT EXISTS idx_assets_assigned ON assets(assigned_to);

-- Transfer log (was ASSET_LOG_KV key `<assetID>-<timestamp>`). Full log JSON in
-- `data`; asset_id + at denormalised for lookups/ordering.
CREATE TABLE IF NOT EXISTS asset_transfers (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id TEXT NOT NULL,
  at       TEXT,
  data     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_tx_asset ON asset_transfers(asset_id);

-- Pending plant/equipment transfers: User 1 offers an item to User 2, who must
-- accept (signing a transfer note — logged in asset_transfers) or reject it.
-- The recipient's pending count drives the red badge on Plant & Equipment.
CREATE TABLE IF NOT EXISTS asset_transfer_requests (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      TEXT NOT NULL,
  from_user     TEXT,
  to_user       TEXT NOT NULL,
  status        TEXT DEFAULT 'pending',   -- pending | accepted | rejected | cancelled
  note          TEXT,
  requested_at  TEXT DEFAULT (datetime('now')),
  decided_at    TEXT,
  signature_key TEXT,                     -- R2 key of the acceptance signature image
  condition_photos TEXT                   -- JSON {sender:[R2 keys], recipient:[R2 keys]}
);
CREATE INDEX IF NOT EXISTS idx_atr_to ON asset_transfer_requests(to_user, status);
CREATE INDEX IF NOT EXISTS idx_atr_asset ON asset_transfer_requests(asset_id, status);

-- Asset REQUESTS ("can I have that?"): anyone can request a shared/other
-- user's item; the current holder (or asset admins when it's unassigned) gets
-- a red-bubble notification and either starts a transfer (feeds the normal
-- signed-transfer workflow) or rejects with a message. Full request/response
-- log kept for the admin area.
CREATE TABLE IF NOT EXISTS asset_requests (
  tenant_id     INTEGER NOT NULL DEFAULT 1,
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id      TEXT NOT NULL,
  requested_by  TEXT NOT NULL,
  holder        TEXT,                     -- holder at request time ('' = unassigned/office)
  message       TEXT,                     -- requester's note
  status        TEXT DEFAULT 'pending',   -- pending | accepted | rejected | cancelled
  reject_reason TEXT,
  requested_at  TEXT,
  decided_at    TEXT,
  decided_by    TEXT,
  seen          INTEGER DEFAULT 0,        -- requester has seen the decision
  transfer_request_id INTEGER             -- the transfer created on accept
);
CREATE INDEX IF NOT EXISTS idx_areq_holder ON asset_requests(tenant_id, holder, status);
CREATE INDEX IF NOT EXISTS idx_areq_by ON asset_requests(tenant_id, requested_by, status);

-- ── SLA jobs (replaces mostlane-sla Worker's SLA_JOBS KV) ───────────────────
-- Indexed columns drive the list filters; `data` holds the full job object
-- (events, statusHistory, signature, etc.) exactly as the front end expects.
-- Binary files (photos/signatures) stay in the JOB_FILES R2 bucket.
CREATE TABLE IF NOT EXISTS sla_jobs (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id           TEXT PRIMARY KEY,
  helpdesk_ref TEXT,
  description  TEXT,
  priority     TEXT,
  status       TEXT,
  assigned_to  TEXT,
  site_code    TEXT,
  raised_at    TEXT,
  target_at    TEXT,
  scheduled_at TEXT,
  created_at   TEXT,
  updated_at   TEXT,
  closed_at    TEXT,
  data         TEXT NOT NULL                -- full job JSON
);
CREATE INDEX IF NOT EXISTS idx_sla_status   ON sla_jobs(status);
CREATE INDEX IF NOT EXISTS idx_sla_assigned ON sla_jobs(assigned_to);
CREATE INDEX IF NOT EXISTS idx_sla_site     ON sla_jobs(site_code);

-- Generic key/value config store (replaces SLA_CONFIG KV; reusable elsewhere).
CREATE TABLE IF NOT EXISTS app_config (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── Key register (site keys, van keys, office keys) ─────────────────────────
-- Full key JSON in `data` (id, label, type site|van|other, ref, notes,
-- holder — "" = in the office, outSince, createdAt). key_log is the
-- append-only sign-out/sign-in audit trail; rows are kept even if the key
-- record is later deleted.
CREATE TABLE IF NOT EXISTS portal_keys (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id   TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS key_log (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id  TEXT NOT NULL,
  action  TEXT NOT NULL,            -- 'out' | 'in'
  holder  TEXT,                     -- who it was signed to / returned by
  by_user TEXT,                     -- who recorded the movement
  note    TEXT,
  at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_key_log_key ON key_log(key_id, id);

-- ── Notification audit log ───────────────────────────────────────────────────
-- One row every time the attention gate / desktop panel is shown to someone
-- (action 'shown'), plus 'snoozed' / 'dismissed' / 'opened'. `items` is the
-- JSON list of what was on screen. Proof against "mine never showed that".
CREATE TABLE IF NOT EXISTS notify_log (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  action   TEXT NOT NULL,            -- 'shown' | 'snoozed' | 'dismissed' | 'opened'
  surface  TEXT,                     -- 'mobile' | 'desktop'
  items    TEXT,                     -- JSON of the items on screen
  at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_log_user ON notify_log(username, id);

-- ── Activity log ─────────────────────────────────────────────────────────────
-- Every state-changing API request (who/what/when, written automatically by
-- the middleware in index.js) plus page views (method 'VIEW', posted by
-- portal-config). Pruned automatically to 12 months.
CREATE TABLE IF NOT EXISTS audit_log (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  method   TEXT NOT NULL,            -- POST | PUT | PATCH | DELETE | VIEW
  path     TEXT NOT NULL,            -- endpoint (+ query) or /page.html for views
  detail   TEXT,                     -- key fields extracted from the payload
  status   INTEGER,                  -- HTTP outcome of the action
  at       TEXT NOT NULL,
  ref      TEXT                      -- the portal page the action was fired from (Referer .html); added lazily by the middleware
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(username, id);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

-- ── H&S documents (inductions, permits, RAMS, incident reports) ──────────────
-- One generic table serves every document type: doc_type says which, and the
-- full form (fields + inline signature data URLs) lives in `data`. ref is the
-- human-facing number (IND-0001, HWP-<site>-<date>-<n>, ...). The 🦺 H&S
-- Documents hub reads/writes these via /hs/*. Tenant-scoped like everything else.
CREATE TABLE IF NOT EXISTS hs_documents (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  id         TEXT PRIMARY KEY,          -- internal id (HSD-<ts>-<rand>)
  doc_type   TEXT NOT NULL,             -- 'induction' | 'hotworks' | 'cdm' | 'rams' | 'incident' | 'cpp'
  ref        TEXT,                      -- human reference, e.g. IND-0001 / CDM-0001 / HWP-...
  site       TEXT,                      -- site / project name
  status     TEXT DEFAULT 'open',       -- open | closed
  data       TEXT NOT NULL,             -- full document JSON (fields + signatures + projectFile)
  project_id TEXT,                      -- linked portal project (site forms); self-migrated via ALTER
  attachments   TEXT,                   -- JSON [] of appended files (self-migrated)
  sign_requests TEXT,                   -- JSON [] of remote sign-off requests (self-migrated)
  created_by TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hs_tenant ON hs_documents(tenant_id, doc_type, id);

-- Web Push subscriptions (one row per device/browser). Self-migrating in
-- routes/push.js (ensureTable) — this is the reference definition.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  username TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  ua TEXT,
  created_at TEXT,
  last_ok TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(tenant_id, username);

-- ── Compliance and Projects are intentionally NOT modelled here yet —
--    they'll be added (or handled by separate systems) later.

-- Engineer weekly timesheets (times + jobs per day; mileage claims in the JSON)
CREATE TABLE IF NOT EXISTS eng_timesheets (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  week      TEXT NOT NULL,               -- Monday (YYYY-MM-DD)
  username  TEXT NOT NULL,
  data      TEXT,                        -- { days: { date: {start,finish,jobs,note,mileage[]} } }
  at        TEXT,
  PRIMARY KEY (tenant_id, week, username)
);

-- Self-employed engineer invoices (sequential per user; PDF stored in R2 invoices/<tid>/<user>/)
CREATE TABLE IF NOT EXISTS eng_invoices (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  username  TEXT NOT NULL,
  number    INTEGER NOT NULL,
  week      TEXT NOT NULL,
  hours REAL, miles REAL, labour REAL, mileage REAL, total REAL,
  r2_key    TEXT,
  at        TEXT,
  UNIQUE (tenant_id, username, number),
  UNIQUE (tenant_id, username, week)
);

-- Known round-trip mileage per site from the base postcode (engineer mileage
-- rows auto-fill from this; admin edits it on timesheets-admin.html)
CREATE TABLE IF NOT EXISTS site_miles (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  key       TEXT NOT NULL,               -- normalised site name
  name      TEXT,
  postcode  TEXT,
  miles     REAL,                        -- round trip
  updated_at TEXT,
  PRIMARY KEY (tenant_id, key)
);

-- Job-status time capture: Travelling/In Progress opens a segment for the
-- acting engineer, any other status closes it; timesheets auto-fill from it
CREATE TABLE IF NOT EXISTS job_time_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  username  TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  job_ref   TEXT, site TEXT, postcode TEXT,
  started_at TEXT NOT NULL,
  ended_at   TEXT                          -- NULL = clock running
);

-- ── Site register + labour ledger (costing.js) ──────────────────────────────
-- sites gains an `archived` flag (register: Active/Archived — archived stays
-- pickable but is amber-flagged and surfaces on /exceptions):
--   ALTER TABLE sites ADD COLUMN archived INTEGER DEFAULT 0;   (self-migrating)
-- job_time_segments gains:
--   ALTER TABLE job_time_segments ADD COLUMN kind TEXT;         -- 'travel' | 'onsite'
--   ALTER TABLE job_time_segments ADD COLUMN auto_closed INTEGER; -- lazily-closed flag
-- Aliases / ignore-list / external candidate names live in app_config keys
-- site_aliases:<tid>, site_reg_ignore:<tid>, site_reg_ext:<tid>.

-- SiteLog scan feed (POST /ledger/scan, HMAC PORTAL_BRIDGE_SECRET) — pairs of
-- in/out rows become on-site "visit" time in the labour ledger.
CREATE TABLE IF NOT EXISTS sitelog_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  username  TEXT NOT NULL,
  site      TEXT NOT NULL,
  direction TEXT NOT NULL,               -- 'in' | 'out'
  at        TEXT NOT NULL,               -- ISO time of the scan
  source    TEXT                         -- 'sitelog'
);

-- Office ↔ engineer direct messages (routes/messages.js). Self-migrating.
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  from_user  TEXT NOT NULL,
  to_user    TEXT NOT NULL,               -- "@<groupId>" for a group message (e.g. "@office")
  body       TEXT NOT NULL,
  at         TEXT NOT NULL,
  seen       INTEGER NOT NULL DEFAULT 0,   -- 0 until the recipient opens the thread (1:1 only)
  thread_key TEXT,                         -- group messages: which per-engineer conversation (the engineer's username)
  deleted    INTEGER NOT NULL DEFAULT 0,   -- admin soft-delete: 1 = hidden from everyone, kept for owner Chat History
  deleted_by TEXT,                         -- who removed it
  deleted_at TEXT                          -- when it was removed (ISO)
);
CREATE INDEX IF NOT EXISTS idx_msg_to ON messages(tenant_id, to_user, seen);

-- Company memos (routes/memos.js). A draft becomes 'sent' company-wide; each
-- user must read + sign, which files a signed-acknowledgement PDF into their
-- My Documents › Memos (R2 staffdocs/<tid>/user/<user>/Memos/). Self-migrating.
CREATE TABLE IF NOT EXISTS memos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'draft',   -- 'draft' | 'sent'
  m_to       TEXT, m_from TEXT, m_cc TEXT, m_date TEXT, m_re TEXT,
  body       TEXT,
  created_by TEXT, created_at TEXT, sent_at TEXT
);
CREATE TABLE IF NOT EXISTS memo_acks (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  memo_id    INTEGER NOT NULL,
  username   TEXT NOT NULL,
  signed_at  TEXT,
  doc_key    TEXT,                            -- the filed PDF in the signer's staff docs
  sig_key    TEXT,                            -- the drawn signature PNG (admin record)
  PRIMARY KEY (tenant_id, memo_id, username)
);

-- Per-user read position within a group conversation (routes/messages.js group chat).
-- One row per (user, group, engineer-thread) — group_id is the chat_groups id (e.g. "office"),
-- thread_key is the engineer whose Office thread it is. last_id = highest message id that user has read.
CREATE TABLE IF NOT EXISTS group_reads (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  user       TEXT NOT NULL,
  group_id   TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  last_id    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, user, group_id, thread_key)
);

-- Transient "X is typing to Y" markers (one row per direction, upserted).
CREATE TABLE IF NOT EXISTS message_typing (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  from_user TEXT NOT NULL,
  to_user   TEXT NOT NULL,
  at        TEXT NOT NULL,
  PRIMARY KEY (tenant_id, from_user, to_user)
);

-- Compliance certificates (routes/compliance.js). Southern Co-op certs migrated
-- off SharePoint's "TSC Compliance" tree into R2 (JOB_FILES under
-- compliance/<code>/<type>/<year>/…), indexed here and keyed by store CODE +
-- canonical compliance TYPE (fiveYear|pat|em|pv|ev|forecourt|pump|other).
-- `source` = the SharePoint item id/webUrl, uniquely indexed so re-running the
-- extractor never double-imports. Self-migrating (CREATE IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS compliance_files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL DEFAULT 1,
  code        TEXT NOT NULL,           -- store code (4 digits)
  type        TEXT NOT NULL,           -- canonical compliance type
  year        TEXT,                    -- e.g. "2025" (if known)
  r2_key      TEXT NOT NULL,
  filename    TEXT,
  label       TEXT,                    -- admin display name (rename + named custom docs e.g. "O&M for PV")
  pinned      INTEGER DEFAULT 0,       -- 1 = keep as current (link several current docs of one type)
  size        INTEGER,
  doc_date    TEXT,                    -- certificate date (if parsed)
  source      TEXT,                    -- SharePoint item id / webUrl — dedupe re-runs
  uploaded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_compfiles_code ON compliance_files(tenant_id, code, type);
CREATE UNIQUE INDEX IF NOT EXISTS idx_compfiles_src ON compliance_files(tenant_id, source);

-- Compliance store overlay (routes/compliance.js): the compliance category +
-- per-type due dates for a site. Keyed by code = sites.site_number so the chart
-- and Sites share one home (name/postcode are fallbacks; live values come from
-- sites). Self-migrating.
CREATE TABLE IF NOT EXISTS compliance_stores (
  tenant_id   INTEGER NOT NULL DEFAULT 1,
  scheme      TEXT NOT NULL DEFAULT 'coop', -- coop (Southern Co-op) | fareham | …
  code        TEXT NOT NULL,           -- store code within the scheme
  category    TEXT,                    -- Retail | ELS | ELS Private | Cobra | Wenzels | …
  name        TEXT,                    -- fallback (coop resolves live from sites)
  postcode    TEXT,                    -- fallback
  due         TEXT,                    -- JSON { <type>: YYYY-MM-DD }
  active      INTEGER DEFAULT 1,
  meta        TEXT,                    -- JSON { lat, lng, w3w, access, contact, keys }
  site_number TEXT,                    -- linked PORTAL sites.site_number (coop = code;
                                       -- other schemes resolve by name — powers Site Documents)
  updated_at  TEXT,
  PRIMARY KEY (tenant_id, scheme, code)
);

-- Compliance-check WORKLIST. One row per site+check-type; the verifier runs in the
-- browser (shared EICR engine) and posts its result here. Keeps the findings + a
-- tick-off status + notes so the check is worked through and survives across devices.
CREATE TABLE IF NOT EXISTS compliance_review (
  tenant_id  INTEGER NOT NULL DEFAULT 1,
  scheme     TEXT NOT NULL DEFAULT 'coop',
  code       TEXT NOT NULL,           -- site code
  type       TEXT NOT NULL,           -- check type (fiveYear, …)
  status     TEXT DEFAULT 'open',     -- open | done
  outcome    TEXT,                    -- SATISFACTORY | UNSATISFACTORY | '' | error
  attention  INTEGER DEFAULT 0,       -- 1 = something flagged for review
  summary    TEXT,                    -- short headline
  flags      TEXT,                    -- JSON array of finding strings
  file_id    INTEGER,                 -- compliance_files.id checked
  doc_at     TEXT,                    -- newest-doc timestamp checked against
  checked_at TEXT,                    -- when the verifier last ran (last run)
  notes      TEXT,
  updated_by TEXT,
  updated_at TEXT,
  PRIMARY KEY (tenant_id, scheme, code, type)
);

-- Job programmes — programme of works built in the portal, shared with clients
-- by revocable link. The client only ever sees ISSUED revisions (immutable);
-- their "suggest changes" copies land in programme_suggestions.
CREATE TABLE IF NOT EXISTS job_programmes (
  id TEXT PRIMARY KEY, tenant_id TEXT, title TEXT, client TEXT, site TEXT,
  data TEXT,                            -- working draft JSON (sections/rows/dates)
  created_by TEXT, created_at TEXT, updated_at TEXT, archived INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS programme_revisions (
  id TEXT PRIMARY KEY, tenant_id TEXT, prog_id TEXT,
  rev TEXT,                             -- A, B, C … (drawing-revision style)
  data TEXT,                            -- frozen copy of the draft at issue time
  note TEXT, issued_by TEXT, issued_at TEXT
);
CREATE TABLE IF NOT EXISTS programme_shares (
  token TEXT PRIMARY KEY,               -- random hex; the client link's secret
  tenant_id TEXT, prog_id TEXT, label TEXT,
  access_code TEXT, expires_at TEXT, revoked INTEGER DEFAULT 0,
  allow_suggest INTEGER DEFAULT 1, created_by TEXT, created_at TEXT,
  last_opened_at TEXT, opens INTEGER DEFAULT 0,
  contractor TEXT                       -- non-empty = link shows ONLY this contractor's tasks
);
CREATE TABLE IF NOT EXISTS programme_suggestions (
  id TEXT PRIMARY KEY, tenant_id TEXT, prog_id TEXT, token TEXT,
  rev TEXT,                             -- the revision the client marked up
  author TEXT, note TEXT,
  data TEXT,                            -- the client's full edited copy
  status TEXT DEFAULT 'open',           -- open | incorporated | dismissed
  created_at TEXT, decided_by TEXT, decided_at TEXT,
  contractor TEXT                       -- copied from the share: which filtered view they marked up
);

-- ── Projects (the wizard's first-class project record — links a job together) ──
-- A project has its own P-number project-site (client='projects'), created via
-- /add-site, so PO + costing roll up under it. `data` JSON holds coordinates,
-- mileage, required-docs config, SiteLog message + companies, contract value,
-- the To-Do done overrides, and the LINKS (programmeId, ramsIds[], cppRef,
-- costingKey). Self-migrating in routes/projects-api.js.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, tenant_id TEXT,
  number TEXT,                          -- P-number (= the project-site's site_number)
  name TEXT,
  site_client TEXT, site_number TEXT,   -- the project's own project-site
  status TEXT DEFAULT 'live',           -- live | complete | archived
  data TEXT,                            -- JSON: coords, mileage, required, sitelog, contractValue, links, doneOverride
  created_by TEXT, created_at TEXT, updated_at TEXT
);
-- Project Documents (engineer-visible by permission unless hidden). R2 JOB_FILES
-- under projectdocs/<tid>/<projectId>/.
CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY, tenant_id TEXT, project_id TEXT,
  title TEXT, section TEXT, r2_key TEXT, name TEXT, type TEXT,
  hidden INTEGER DEFAULT 0, downloadable INTEGER DEFAULT 1,
  uploaded_by TEXT, uploaded_at TEXT
);

-- Portal health watchdog (routes/health.js). Runtime self-monitoring: every 500
-- a real user hits ('error'), every slow response ('slow'), and any failed
-- synthetic cron probe ('probe'). Self-migrating; pruned to ~30 days. The latest
-- probe snapshot itself lives in app_config key 'health:lastrun:<tid>'.
CREATE TABLE IF NOT EXISTS health_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER,
  kind TEXT,                            -- 'error' | 'slow' | 'probe'
  endpoint TEXT,
  message TEXT,
  status INTEGER,
  ms INTEGER,
  at TEXT
);
CREATE INDEX IF NOT EXISTS idx_health_at ON health_events (tenant_id, at);

-- Concerto PPM list (routes/concerto.js): the client's official planned-maintenance
-- rows imported from their spreadsheet exports, reconciled against the compliance
-- chart. concerto_refs maps a Concerto reference (SRnnnnn site ref / ARnnnnnn
-- asset ref) to a store number. Both self-migrate.
CREATE TABLE IF NOT EXISTS concerto_ppm (
  id TEXT NOT NULL, tenant_id TEXT NOT NULL, kind TEXT, order_date TEXT, order_value REAL,
  description TEXT, ppm_type TEXT, period TEXT, asset_ref TEXT, sr_ref TEXT,
  store_code TEXT, site_name TEXT, supplier TEXT, target_response TEXT, actual_response TEXT,
  planned_date TEXT, last_date TEXT, status TEXT, note TEXT, source_file TEXT,
  first_seen_at TEXT, last_seen_at TEXT, gone_at TEXT, updated_at TEXT,
  -- schedule-export columns (self-migrating ALTERs): next due date, the client's
  -- RELEASED order (Order nr. PPMnnnn + value + when we first saw it), Concerto
  -- status, the chart's month marker (ORD01/AM01/01), discipline, frequency, block
  next_date TEXT, order_nr TEXT, ordered_value REAL, released_at TEXT,
  concerto_status TEXT, month_marker TEXT, discipline TEXT, frequency_months INTEGER, block TEXT,
  PRIMARY KEY (tenant_id, id)
);
-- Append-only event log per schedule row (imported / released / next_date_changed /
-- gone) — the raw material for release-lead-time stats.
CREATE TABLE IF NOT EXISTS concerto_log (
  tenant_id TEXT NOT NULL, ppm_id TEXT NOT NULL, event TEXT, detail TEXT, at TEXT
);
CREATE TABLE IF NOT EXISTS concerto_refs (
  tenant_id TEXT NOT NULL, ref TEXT NOT NULL, store_code TEXT, site_name TEXT,
  kind TEXT, source TEXT, updated_at TEXT,
  PRIMARY KEY (tenant_id, ref)
);

-- Concerto 5-year EICR pipeline: one CASE per schedule row per 5-year cycle.
-- `steps` = JSON of MANUAL ticks {stepKey:{done,at,by,note}}; every step the
-- portal can see (job, test, cert, compliance check, order, works job) is
-- derived live in routes/concerto.js deriveCase() and never stored here.
CREATE TABLE IF NOT EXISTS concerto_cases (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL,          -- id = <ppm_id>@<cycle_due>
  ppm_id TEXT NOT NULL, store_code TEXT, ppm_type TEXT,
  cycle_due TEXT, outcome TEXT, engineer TEXT, steps TEXT,
  hold_reason TEXT, held_at TEXT, held_by TEXT,
  opened_at TEXT, closed_at TEXT, closed_by TEXT, updated_at TEXT, updated_by TEXT,
  PRIMARY KEY (tenant_id, id)
);

-- FBC (Fareham Borough Council) job tracker (routes/fbc.js). The FBC LAYER over
-- the normal SLA jobs auto-created from the Jotform "New Incident Form" emails:
-- quote-required, cost, PO, invoice month/status, and a per-job conversation log.
CREATE TABLE IF NOT EXISTS fbc_meta (
  tenant_id INTEGER, job_id TEXT PRIMARY KEY, reference TEXT, site_code TEXT, site_name TEXT,
  reported_by TEXT, job_title TEXT, w3w TEXT,
  quote_required INTEGER DEFAULT 0, quote_status TEXT DEFAULT '', quote_amount REAL,
  cost REAL, po_number TEXT, invoice_month TEXT, invoice_status TEXT DEFAULT '',
  invoiced_at TEXT, invoice_ref TEXT, source TEXT, created_at TEXT, updated_at TEXT,
  description TEXT, raised_at TEXT   -- description/raised_at carry a tracking-only row (no SLA job), e.g. a back-filled historical incident
);
CREATE INDEX IF NOT EXISTS idx_fbc_meta_t ON fbc_meta(tenant_id);
CREATE TABLE IF NOT EXISTS fbc_messages (
  id TEXT PRIMARY KEY, tenant_id INTEGER, job_id TEXT, at TEXT, direction TEXT,
  from_addr TEXT, subject TEXT, body TEXT, message_id TEXT, created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_fbc_msg_job ON fbc_messages(tenant_id, job_id);

-- ── Daily Labour (routes/labour.js — self-migrating; here for reference) ────
-- One row per person per day. status: open (draft) | ok | matched | none | off.
CREATE TABLE IF NOT EXISTS labour_days (
  id TEXT PRIMARY KEY,            -- "<YYYY-MM-DD>:<lowercased username>"
  tenant_id INTEGER, day TEXT, username TEXT,
  status TEXT, pay_rule TEXT, data TEXT,
  confirmed_by TEXT, confirmed_at TEXT, updated_at TEXT, updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_labour_days_day ON labour_days (tenant_id, day);
-- One row per week (id = the Monday). status: approved | run. data = the frozen sheet.
CREATE TABLE IF NOT EXISTS labour_week (
  id TEXT PRIMARY KEY, tenant_id INTEGER, week_start TEXT,
  status TEXT, data TEXT,
  approved_by TEXT, approved_at TEXT, run_by TEXT, run_at TEXT, updated_at TEXT
);
-- Additional people: labourers / subcontractors with no portal login, each with
-- their OWN rate and rules. id = "x:<8 hex>" (used as the username on labour_days).
-- rules JSON = {commute, commuteMins, lunch, lunchMins, overtimeMult, overtimeThresholdH}.
CREATE TABLE IF NOT EXISTS labour_people (
  id TEXT PRIMARY KEY, tenant_id INTEGER, name TEXT, company TEXT,
  rate REAL, rate_type TEXT, rules TEXT, sitelog_person_id TEXT,
  active INTEGER DEFAULT 1, created_at TEXT, created_by TEXT, updated_at TEXT
);
-- An engineer's query on a day the office entered for them (one per person-day,
-- id = "<day>:<lower username>"; status open | resolved). Open queries are listed
-- before a director approves the week.
CREATE TABLE IF NOT EXISTS labour_queries (
  id TEXT PRIMARY KEY, tenant_id INTEGER, day TEXT, username TEXT,
  text TEXT, status TEXT, created_at TEXT,
  reply TEXT, resolved_by TEXT, resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_labour_queries_day ON labour_queries (tenant_id, day);

-- Xero payroll feed (routes/xeropayroll.js) — one row per timesheet the portal has
-- sent to Xero Payroll: id = "<tid>:<xero employee id>:<pay week start>".
-- status sent | draft | removed | failed. hash = the lines that were sent, so a
-- re-send of the same hours does nothing. The feed is OFF unless app_config
-- xero:payroll:<tid> has enabled:true.
CREATE TABLE IF NOT EXISTS xero_timesheets (
  id TEXT PRIMARY KEY, tenant_id INTEGER, username TEXT, employee_id TEXT,
  period_start TEXT, period_end TEXT, timesheet_id TEXT, status TEXT,
  hash TEXT, lines TEXT, hours REAL, week TEXT,
  sent_at TEXT, sent_by TEXT, error TEXT
);
CREATE INDEX IF NOT EXISTS idx_xero_ts_period ON xero_timesheets (tenant_id, period_start);

-- Daily Labour asks "what was booked / worked on this day" on every day load and
-- every job-picker search — indexed so it reads that day's rows, not the table.
CREATE INDEX IF NOT EXISTS idx_sla_jobs_sched ON sla_jobs (tenant_id, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_jts_started ON job_time_segments (tenant_id, started_at);
CREATE INDEX IF NOT EXISTS idx_jts_job ON job_time_segments (tenant_id, job_id);
