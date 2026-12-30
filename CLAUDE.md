# Mostlane Portal — State of Play (5 August 2026)

Read this first. It is the handover brief for the whole system. The owner (Jamie)
is not a developer: he deploys by pasting into the Cloudflare dashboard and
running SQL in the D1 console — often from a phone. NO wrangler, NO local tools.
The Cloudflare connector (mcp__Cloudflare_Developer_Platform__* / a Cloudflare
d1_database_query tool) is available in sessions: D1/KV/R2 are READ-WRITE (create
tables + edit config rows directly — no SQL paste needed), workers are READ-ONLY
via the connector. **mostlane-api now AUTO-DEPLOYS from GitHub (Cloudflare
Workers Builds — see deploy section); the SiteLog & PO workers are still manual
pastes.** D1 database_ids: mostlane e483b3b5-2cfd-4742-ae51-427c31598c87,
mostlane-po bcaf5f51-3085-4cdf-a993-42278893c313, sitelog-db
1e891155-dd61-4e0e-90fe-ad5f4895f2c8.

## Architecture (one line)
Static HTML pages (this repo = mostlane-portal.com, Cloudflare Pages) + ONE
consolidated API worker (`mostlane-api`) + ONE central D1 (`mostlane`,
database_id e483b3b5-2cfd-4742-ae51-427c31598c87) + R2, with three satellite
systems (PO, SiteLog, H&S) on their own workers/DBs, bridged to the portal.

## How things deploy — CRITICAL CONVENTIONS
(Plain-English version for Jamie: **`DEPLOY.md`** at the repo root — how GitHub
→ Cloudflare works, why bindings/secrets survive, and the static-worker recovery.)
- **Pages**: the site is **Cloudflare Pages connected to this GitHub repo
  (Mostlane/Test)** — GitHub holds the code and **GitHub Pages builds + serves
  mostlane-portal.com on every push to `main`** (the "pages build and
  deployment" Actions workflow; deploy on push to `main`). Work on the
  `claude/...` branch, `merge --no-ff` into `main`, push both.
  - **CORRECTION (17 Jul):** it is **GitHub Pages, NOT Cloudflare Pages** — an
    earlier note here was wrong and cost a long debugging detour. Consequences:
    (a) **`_headers` is a DEAD file** — GitHub Pages ignores it, so its no-cache
    rules were never applied (GitHub Pages sets its own ~10-min HTML cache).
    Client freshness relies on the **service worker cache version** (`sw.js` /
    `service-worker.js` `CACHE_NAME`, currently `mostlane-v7`) + `?v=` query
    bumps — bump those to force phones to refresh, NOT `_headers`. (HTML pages
    are navigation = network-first, so their inline-script edits ride the next
    load without a CACHE_NAME bump; bump it to flush stale *cached* copies on
    phones/PWAs when a page won't update.)
    (b) A **`.nojekyll`** file (repo root) disables the Jekyll build so the site
    is published as-is. **Keep it.** Without it, GitHub ran Jekyll, whose
    `github-metadata` plugin calls the GitHub API mid-build; a transient API
    503 then crashed the build, the **deploy step was skipped**, and the live
    site silently froze on the last good build while still accepting commits.
    (c) Check deploys with the **GitHub Actions "pages build and deployment"**
    runs (mcp__github__actions_list / get_job_logs), not a Cloudflare dashboard.
- **Worker (`mostlane-api`)**: **AUTO-DEPLOYS via Cloudflare Workers Builds**,
  git-connected to **Mostlane/Test**, **root directory `worker/`** — every push
  to `main` rebuilds and deploys from `worker/src/` (entry `src/index.js`, per
  `worker/wrangler.toml`: name/main/compat_date, D1 `DB`+`PO_DB`, R2
  `JOB_FILES`+`ASSET_BUCKET`, `[triggers] crons=["*/5 * * * *"]`, non-secret
  `[vars]`; **secrets stay in the dashboard, never in git**). So the normal flow
  is now: edit `worker/src/`, commit, `merge --no-ff` into `main`, push — done,
  no paste. **Still rebuild the committed `dist/worker.js`+`dist/worker.min.js`**
  (`npx esbuild src/index.js --bundle --format=esm --outfile=dist/worker.js`,
  `--minify` for the min) — Workers Builds bundles from src, but dist is kept in
  sync as a source-of-truth/manual-paste fallback.
  - **Recovery history (4 Aug):** the worker had briefly become a
    "static-assets-only" type (from a stray git build) which hid the code editor
    and rejected bindings/secrets; fixed by deploying a correct `wrangler.toml`
    with Root directory `worker`. If bindings/secrets "won't save" or the Edit-
    code button vanishes, that's the symptom. Secrets don't survive that kind of
    reset — re-add them in the dashboard (list in the Secrets section).
  - **Manual-paste fallback** (only if Workers Builds is down): SendUserFile
    `dist/worker.js`, or link the committed blob
    github.com/Mostlane/Test/blob/main/worker/dist/worker.js. Give line/byte
    count + expected tail `export { index_default as default };`.
- **SiteLog worker** (`api.site-log.co.uk`, repo `Mostlane/SiteLog`, root
  `worker.js`): **still a MANUAL PASTE** (Jamie pastes into its Cloudflare
  worker). The repo IS git-connected but Jamie deploys it by paste; commit
  changes to Mostlane/SiteLog `main` as source-of-truth AND SendUserFile the
  file with line count + tail `};`. `PORTAL_BRIDGE_SECRET` must be IDENTICAL on
  mostlane-api and this worker (signs the launch token).
- **Schema changes**: worker/schema.sql is the reference. Create tables LIVE
  via the D1 connector (done for all current tables), then update schema.sql.
- **External workers (PO, SiteLog)**: never retype their code. Deliver changes
  as **patcher artifact pages**: user pastes their live code, page applies
  anchored string replacements, verifies count, copies patched result back.
  (Patchers need desktop — don't start one when Jamie is on his phone.)
- Always `node --check` worker JS and vm.Script-check edited HTML script
  blocks before shipping. Playwright (headless, CommonJS .cjs,
  NODE_PATH=/opt/node22/lib/node_modules, python3 -m http.server 8099) is the
  test harness — mock the API with ctx.route. Login state needs BOTH storages:
  localStorage mostlaneToken/mostlaneLoggedIn/mostlaneExpiry/mostlaneBypassUntil
  + sessionStorage mostlaneLoggedIn/mostlaneUsername/mostlaneMasterLogin.

## portal-config.js (every page includes it FIRST — as `/portal-config.js?v=17`)
All 123 pages reference `?v=13` (cache-bust; ?v=6 forced the `.ml-back` styling,
?v=7–9 the animated wait mark, ?v=13–17 the status-bar cap — 13 had to clear a
concurrent session's ?v=12 or phones would have kept the pre-cap file). If a
portal-config change must reach them again, bump to ?v=18 across all pages
with sed — and check the
count afterwards (`grep -aho 'portal-config\.js?v=[0-9]*' *.html | sort | uniq -c`
should show ONE version; cctv.html had been left behind on ?v=2 for weeks, so it
was silently running an ancient portal-config). NB `grep` treats programmes.html
as binary — use `grep -a` or it drops out of every sweep. Provides:
- `window.MOSTLANE_API` = https://mostlane-api.jamie-def.workers.dev
- Legacy-host fetch bridge: rewrites calls to the migrated old workers
  (login, mostlane-users, mostlane-holidays, mostlane-assets, mostlane-sla
  (prefix /sla), mostlane-sites, userdevicekv → /auth/* becomes /device/*)
  onto mostlane-api and attaches the Bearer token. Direct MOSTLANE_API calls
  do NOT get the token — pages use a local `authFetch()` helper.
- Canonical people order (mlUserCmp/mlOrderUsers: office first, drag order).
- Shared theme layer + `.ml-back` button CSS.
- Desktop sidebar (#pnav, NAV array; `always:true`, `perms:[]` any-of,
  `ownerOnly`) with red badges (pending transfers, holiday, holiday admin).
- **Theme engine**: per-user accent colour + menu background from
  localStorage `mostlaneTheme` (instant paint) then GET /theme (server truth,
  permission-filtered). Recolours header.page, #pnav, .menu-grid a.button,
  primary .btn, #mlNotify header via injected !important CSS. Re-applies on
  bfcache pageshow. ML_ACCENTS/ML_BG_COLOURS exposed (personalise.html keeps
  its own fallback copies — must work against a stale portal-config).
- **Page-view beacon**: POST /audit/pageview once per page open (logged-in
  only; login/reset/onboard pages excluded).
- **5-minute time pickers (portal-wide, Aug 2026)**: an IIFE defaults every
  `input[type="time"]` to `step="300"` (5-min steps — desktop native pickers are
  fiddly at 1-min) on load + via a MutationObserver for injected inputs. A page
  opts out with its own `step=` or `data-ml-nostep`.
- **Job durations are entered/shown in HOURS, never minutes** (Jamie's rule):
  the shared editor (sla-jobedit.js — `hrLabel()`), add-job.html and the fleet
  MOT/service booking use hour labels (¼/½/¾/1/1½…); still stored as
  `durationMinutes` on the job (UI converts h↔min). The editor's **Raised date &
  time** is now a collapsed `<details>` (rarely edited).
- **Busy mark — the spinning Mostlane "M"** (`mlLoading()` IIFE, 17 Aug):
  EVERY busy state in the portal shows `/icons/icon-192.png` (the M tile)
  animating `mlSpinStop` — one eased revolution in ~0.9s, then a ~0.8s rest,
  repeating (spin · stop · spin · stop), 1.7s cycle, held still under
  `prefers-reduced-motion`. Sized in **em** (1.45em) so a small grey footer
  status line and a full-size card row both look right. **New code should call
  `MLUI.loading("Loading jobs…")`** → an HTML string (mark + label);
  `MLUI.loading(txt,{big:true})` is the large centred variant for a whole panel.
  Existing pages need NO edit: ~250 busy strings across ~90 pages are written
  every which way (static HTML, innerHTML, textContent), so an initial pass + a
  MutationObserver upgrade any element whose WHOLE text is a busy phrase,
  keeping the original wording as the label ("Loading fleet…" still reads).
  **Detection is NOT a word list** — it needs BOTH signals: the text **ends in an
  ellipsis** AND **contains a gerund** (an "-ing" word), ≤40 chars, no element
  children. Either signal alone is wrong: the ellipsis alone catches dropdown
  placeholders ("Select site…", "Choose a person…") and menu/button labels
  ("Edit finance…", "🗓 Shift dates…", "Mark selected as…"); the gerund alone
  catches the H&S pages' "Working days" / "Working On or Near Live Services".
  A STOP set drops non-verbs that end in -ing (nothing/something/morning/…) so
  "Nothing new…" and "Something went wrong…" stay plain. Bare "Loading" (no
  ellipsis) is the one accepted exception. **Validated against every "…" string
  in the repo: 100 wait states matched, and the 22 non-matches are all
  placeholders or buttons** — re-run that sweep if the rule is ever touched.
  (b) **NO sticky "already done" flag.** An early version set `data-mlload` and
  skipped flagged elements, which broke any page that re-shows its status —
  vehicles.html does `statusLine.textContent = "Loading fleet…"` on every
  refresh, wiping the mark back to plain text for good (Jamie caught this on his
  phone). The `el.children.length` test already skips an upgraded element (it
  now holds our span), so the flag was both redundant and harmful.
  `<button>` is in the SKIP list so a "Saving…" button label never gets a mark.
  **The component injects its OWN `<style id="ml-load-style">` rather than riding
  the sidebar's `#pnav-style`** — that block is skipped inside iframes (po.html
  embeds po-office.html), on auth/my-day pages and for Story users, and without
  the CSS the mark renders as a raw 192px icon.
- **Embossed logo watermark** (added 14 Jul): one fixed `html::before` layer
  (`#mlEmbossCss`, `/Mostlane_Embossed.png`, z-index:-1, behind all content),
  so it shows on EVERY portal page without touching per-page `body`
  backgrounds — coexists with the personalised main.html menu bg. The old
  per-page `body{background:… url(Mostlane_Embossed.png) …}` copies were
  stripped so nothing doubles. Standalone sub-apps under /fsm and /vehicles
  keep their own copy (they don't load portal-config.js).
  **A page must NOT paint both `html` and `body` (2 Nov 2026).** With html left
  transparent the browser moves body's colour onto the canvas, BEHIND the
  watermark — fine. But `html,body{background:X}` paints body as a box OVER the
  `z-index:-1` layer and hides it. Put the page colour on `html` and make
  `body{background:transparent}`. Fixed on 15 pages (site-arrival, sitelog,
  cpd, cpd-admin, customers, daily-logs, day-sessions, health, job-durations,
  my-day, oncall-history, oncall_current, settings, stats, job-view).
- View As (owner only, OWNER="Jamie Line"), Story Mode "⚡ My Day" button.
  The purple "Viewing as…" return bar (fixed bottom:0) now **lifts the field
  app's `.tabbar` above itself** (addBar measures its height, sets the tabbar's
  `bottom`) so the tabs stay tappable while impersonating. The
  field app's **engineer-jobs.html also has a top-left header back** (`.eng-back`
  → route.html; its own class since `.ml-back` is force-hidden there) so there's
  always an escape the bottom bar can't block.
- **Field-app bottom tabbar (Aug 2026 rework)** — the tabs on route.html /
  engineer-jobs.html / inbox.html / you.html are now **Route · Jobs · Menu**
  (were Route/Jobs/Inbox/You, then briefly Route·Jobs·PO·Menu). **The PO tab
  (`#tabPO`) was REMOVED (Aug 2026)** — it pointed at the old standalone PO
  system, and engineers are now pushed to raise POs **from the job** (job-view
  "Raise PO for this job", which stamps job_id for costing linkage) so nothing is
  unlinked. The `/po-config` resolver script was removed from all four pages too.
  **Menu** →
  main.html (field users use the full office tile menu — everything they can open
  is a permitted tile there, so the old you.html permission-launcher is no longer
  linked, though the file remains). **Field-user "home" = main.html**:
  portal-config's back-button repoint (`data-role="home"`, for field users on
  non-field-app pages) now targets **/main.html** (was /you.html). **Van Check
  tile** (`#VanCheck`, main.html) is shown ONLY to field users (kept out of the
  MAP so admins/office don't see it; gated in applyGate by staffType field / the
  SLA-Story heuristic) so they can do a check anytime — the reg auto-fills from
  their assigned van as before. **van-check.html Back → main.html for field
  users** (never vehicles.html): the page carries its own inline guard (runs on
  load + a 600ms re-assert) so it's the final word over any cached portal-config.
  **Chat moved to the bubble**: the live-chat
  widget (chat-widget.js) is now injected for FIELD users too (portal-config
  chatWidget no longer skips staffType field — only the field-app pages + Story
  users are skipped), so engineers chat via the 💬 bubble on main.html and other
  portal pages instead of a dedicated Inbox tab. Field-user landing on login is
  still route.html. **Engineer day flow (Aug 2026):** the main.html **SLA tile is
  repointed to route.html for FIELD users** (applyGate; office/admins keep
  sla-main.html), and **route.html auto-forwards to engineer-jobs.html while the
  engineer is mid-shift** (`onShift()` = clock_on_at && !clock_off_at) — tap SLA
  before starting → the day page; once started → straight to the jobs list.
  `route.html?stay=1` bypasses the forward (every tabbar/`.eng-back` Route link on
  route/engineer-jobs/inbox/you now carries `?stay=1` so deliberate navigation
  always works). **engineer-jobs.html has the live day bar for EVERY engineer**
  (was Story-Mode-only): `init()`'s non-story branch runs
  `loadShift().then(renderDayBar+applyDayGate)`, so the top of the jobs list shows
  ▶ Start my day / 🟢 On shift + **■ End my day** / ✔ Day ended (Story users keep
  their "Open My Day" link; applyDayGate still no-ops for non-story).
  **Simple start/stop + live timer + resume (Aug 2026, Jamie's spec):** Start is a
  ONE-TAP clock (no mileage/fuel prompts, no vehicle-check intro — the check gate
  is kept but OFF behind a `DAY_START_CHECK=false` flag in BOTH engineer-jobs.html
  and route.html, to reintroduce later as "the daily check"). The on-shift bar
  shows a **live ticking H:MM:SS timer** (`fmtElapsed`/`dayTimerInt`, cleared on
  re-render). **End my day asks "Are you sure?"** (MLUI.confirm, danger) before
  posting; a blocked (409) or cancelled press is still audit-logged server-side.
  The ✔ Day-ended bar has **▶ Resume my day** (also on route.html's "That's a
  wrap" screen, which forwards to engineer-jobs on resume) → **POST /shift/resume**
  (sla.js): clears `clock_off_at` on today's shift so the timer runs on from the
  original start — for emergency call-outs after clocking off. Clock-off's UPDATE
  now COALESCEs gps/end_mileage/fuel so a resume→re-end never wipes the first
  press's values. **Protected
  clock-off:** `/shift/clock-off` (sla.js) refuses with **409 + `outstanding` list**
  while the engineer still has unfinished jobs today — assigned+released jobs whose
  per-engineer `effStatus` is active (Travelling/In Progress) or scheduled TODAY and
  not finished/parked (finished = Complete/Closed/Invoiced/Cancelled/`done` custom
  categories; parked = On Hold/Quote/Order — those need their packs via the
  cross-job guard instead). `{force:true}` bypasses for FullAccess|SLAAdmin only;
  the check fails OPEN on an internal error so clock-off is never impossible. **Since 24 Sep only an
  ACTIVE job blocks (a job merely booked today never did), and since 21 Oct only one put on the go
  TODAY (`activeSetOn` — the engineer's engStatus slice `at`, else the newest matching statusHistory
  entry, London day):** 31191/1 Rowledge had sat office-set "Travelling" for Steve/Chris since 6 Oct
  and silently barred them from ending any day. Both **Blocked = a pop-up that stays (21 Oct):** the 409 now carries per job
  `{id, ref, status, site, since, by, byOffice, why, todo}` + `blocked:true`, and
  `day-timesheet.js MLDaySheet.blocked(d,{back})` (`?v=2`) shows a red "⛔ You can't end your day yet"
  modal — which job, site, status, since when, who set it (office vs them), what to do, an "Open this
  job →" button, and "call the office — they can close your day". engineer-jobs / route / my-day all
  use it (also for no-signal); my-day's own client-side activeJob pre-check was removed (server
  decides). Previously the reason was an auto-fading toast (portal-wide alert), easily missed.
  **Project jobs never block End my day (27 Oct 2026, Lionel's P0918):** `jobIsProject(j)||j.projectId` is skipped
  in the check (no paperwork, multi-day); every End now closes ALL the engineer's open `job_time_segments`.
  **A refused press is remembered:** the 409 stores `shifts.data.endAttempt {at,gps}`, and timesheets.js
  `jobTimeAuto` uses it as the day's FINISH (no drive home added) when there's no real clock-off and the press came
  no more than 5 min before the last job ended. Start/End presses already store GPS (`clock_on_gps`/`clock_off_gps`).
  **Where the presses were (27 Oct 2026):** `jobTimeAuto` compares the Start/End GPS with the engineer's home
  (profile homeLat/homeLng pin first, else the home postcode; `AT_HOME_MILES`=1) and returns `where {start,end,
  endPressed,endRefused}` + `homeMins`. An End press AWAY from home adds the drive home on top (Google from the
  press point, `driveMinutesCoords`, memoised; else straight-line ×1.25 @30mph); at home / no GPS = the press time.
  Shown as a 📍 line on engineer-timesheet.html + timesheets-admin.html (grid pin tooltip + edit modal).
  **Office correction of a day's end:** `shifts.data.endManual {at, note, home, by}` beats every press/estimate and
  shows as "Ended — <note> (set by <name>)". Set in D1 only (no UI). First use: Lionel 26 Oct = 17:23 "stopped at home".
  NB a PENDING On Hold does NOT block clock-off (parked() counts any On Hold) — the approval only
  holds up starting the NEXT job (findBlockingJob holdPending); the pop-up text says so.
  **Warning, not a wall (21 Oct, Jamie: engineers tap Travelling, do the job, drive home, then can't
  end the day):** the 409 now carries `canOverride:true` and the pop-up (amber "⚠️ Before you end your
  day") offers **■ End my day anyway** → re-POST `{acknowledge:true}`: the day ends at the real time,
  the engineer's open `job_time_segments` close at that moment, each open job gets an event note +
  `job.dayEndedOpen {at,by,status}`, and FullAccess|SLAAdmin (office only) get a "Day ended with a job
  still open" push. The job stays unfinished — the cross-job guard (`findBlockingJob`) makes them
  complete it before they can start their next job. `day-timesheet.js?v=4`.
  **Status nudges — the prevention (21 Oct, `sla.sweepStatusNudges`, every 5-min tick, 06–21 London):**
  a web app can't see an engineer arrive (no background GPS in a PWA; SiteLog isn't scanned at reactive
  jobs — only Ryan, 3 scans since 7 Oct), so it nudges on TIME by push: still **Travelling** past the
  estimated drive (one-way `site_miles` × 1.6 + 10 min, clamped 25–100, else 40) → "📍 Arrived at X? Tap
  to start the job" (+1 repeat after 30 min); still **In Progress** past `durationMinutes` (default 60,
  min 30) + 10 → "✅ Finishing up at X? Complete it BEFORE you leave — you'll need the customer's
  signature" (every 45 min, max 3). Only statuses set today; cert jobs (EM/PAT/pump/elec/firestop) +
  projects skip the finish nudge; a job closed via "End my day anyway" stops nudging. State in
  app_config `sla:nudges:<tid>` (never on the job — no race with the engineer's own PATCH), pruned 2 days.
  Needs push ON: Daniel Walker + Chris Freeman had none (21 Oct).
  clockOff() clients (route.html endDay + engineer-jobs.html) surface the 409 with
  the "• ref — status" list. engineer-jobs.html's **"📌 Assigned — not booked in"** box is
  now a **collapsible** (default collapsed, tap the banner; per-device state in
  localStorage `mlUnschedOpen`). Its week list runs **Mon–Sun** (startOfWeek is
  Monday-based). The **🗺️ map overlay** (`openDayMap`) fetches all the engineer's jobs once
  (`/jobs/for-engineer` no date) then a **Day / ±7 days / ±30 days / Year**
  segmented slider (`#dayMapSeg`/`renderMapForRange`) pins whichever range,
  plus a "Show status" filter; defaults to Day on open.
  **The N-day windows span BOTH directions around today and must stay that way.**
  They were briefly made forward-only ("Next 7/30 days", 17 Aug) and that emptied
  the map: work here is booked only a day or two ahead, so at the time "next 7
  days" held 4 jobs where "last 7 days" held 50, and engineers reported their
  jobs had vanished (19 Aug). Either side of today keeps upcoming work visible
  for planning AND the recent jobs engineers actually look for. An **All** segment sits
  after Year: it drops the date filter entirely and is the ONLY view that can show
  jobs **assigned but not booked in** (no `scheduledAt`, so they fall inside no
  window) — those pin with a dashed outline and a "📌 Not booked in yet" popup.
  Every range's status line now names what ISN'T pinned ("· 2 with no usable
  postcode · 3 not booked in (tap All)") so a missing job is never a mystery.
  **Geocoding caches SUCCESSES ONLY** (`mlPostcodeGeo_v1`) — caching a miss as
  null meant a postcode that failed once, on a bad batch or a rate-limit, was
  never looked up again on that device and its pin stayed missing for good.
  **That cache is SHARED by engineer-jobs.html, route.html AND
  sla-scheduler.html** — fixing only one page is not a fix, because the other two
  re-poison it on the next visit (this is what made the pins come back and vanish
  again). All three now: strip any nulls left by an older build when they load the
  cache, keep failures in an in-memory `geoMiss` for the page load only, and
  persist arrays exclusively. sla-scheduler's "postcode not recognised"
  diagnostic reads `geoMiss`, not a stored null.

## Server-side authorisation hardening (2 Sep 2026 — code review Stage 1)
- **No data files in this PUBLIC repo — enforced by .gitignore now** (root `*.json`
  except manifest.json, root `*.txt`, `logs/`, `json_logs/`, `Compliance/`,
  `Mostlane/`, `assets/*.json`). The staff pay-rate / postcode / GPS / holiday /
  PO / customer-store files that had crept back in were removed; weekly.html,
  my-timesheet.html (read rates from raw.githubusercontent) and van-scores.html
  are redirect stubs. **History still holds them until `main` is rewritten** —
  see the Stage-1 handover message; a `git filter-repo` + force-push is Jamie's call.
- **holidays.js identity = the session ONLY.** The X-User / X-Role request headers
  (which let any logged-in user call themselves Admin) are ignored and no longer
  in CORS Allow-Headers.
- **Login + forgot-password require an ACTIVE account** (`isActiveStatus`: blank or
  "Active"), so a self-registered Pending starter can't reset a password and log in.
- **Job PATCH is scoped for non-admins** (sla.js, anyone without FullAccess|SLAAdmin):
  must be on the job's roster; body is whitelisted to the field-app fields
  (status, note, riskAssessment, hold, quote, order, gps, lat, lon, localDate, opId,
  changedBy, travelStartMileage, remedials, auditItems, emTimer, investigateOnly) —
  office fields incl. the requiresRA/Photo/Signature/Note gates are dropped; a
  risk assessment must be real (hazards + declarations.safeToProceed + name) and
  `skipped` is refused (Full-Access skip still works — it's an admin session).
  **POST /sla/jobs** (upsert by id/ref) and **POST /sla/config** are SLA-admin only.
- **File streams:** /staff/doc with a bare session opens only your OWN personal docs
  or company docs (Full-Access any); /ts/invoice-file only your OWN invoices
  (timesheet admin any); /sla/firestop/spec-file|photo-file only `firestop/` +
  `firestopspec/` keys. Signed links behave exactly as before.
- **Test:** `node worker/tools/test-auth-gates.mjs` (mock D1/R2, 21 cases) — run it
  after touching any of the above.

## Access tightening and tidy-ups (29 Dec 2026, from the owner / engineer / office review)
Jamie asked for a review "as me (the company owner)… from an engineer's perspective… also the office staff", then
answered a list of choices. What was built in the first pass — where an older bullet disagrees, THIS BLOCK WINS.
Tests: `test-two-factor.mjs`, `test-auth-sessions.mjs` (Users-permission block), `test-job-list-wall.mjs`,
`test-sitelog-admin.mjs` (PIN block), `test-tasks.mjs` (reminder + email-task blocks).
- **The live site is published by `.github/workflows/publish-site.yml`** — it copies the SITE files only (pages,
  scripts, images) and refuses to publish if anything else is in the copy. It only deploys once GitHub → Settings →
  Pages → Source is "GitHub Actions" (Jamie's switch); until then it checks the copy and stops green. `_redirects`
  does the same job for the Cloudflare Pages copy of the repo. **Anything new that is not a page or an asset must be
  added to the exclude list in that workflow.** The repository itself stays public (Jamie's choice, for now).
- **Sign-in code = a NEW device only, directors included** (auth.js `needsLoginCode`): a device already registered to
  the person (`devices`), or one they have proved with a code before (`login_devices`, written by `/auth/login-verify`
  — needed because the owner is exempt from the device register), signs in with the password alone. The "Full Access =
  a code on every login" rule is gone. Switched back ON live (`auth:twofactor:<tid>` enabled) once this build was live.
  An account with no email address cannot receive a code — it is refused on a new device ("ask the office").
- **The Users permission = everything except directors' business** (users.js `DIRECTOR_ONLY_PERMS` = FullAccess, Users,
  TimesheetAdmin; `refuseDirectorTarget`). Without Full Access a Users holder cannot: give those three, change any of
  their OWN permissions, edit / block / reset / delete / re-welcome a Full Access account, change an existing account's
  staff type or client settings, or save the standard roles. users-admin.html greys the matching controls (`IS_FULL`).
- **GET /sla/jobs is the office's list** (`sla.canSeeBoard` = `canSeeMoney`, or SLAAdmin and not field/client). Anyone
  else gets only their own jobs that are already visible to them. **GET /holiday/calendar** = holiday admin, office, or
  an office SLA admin. **Client logins have a server-side wall** (index.js `clientMayCall`, `CLIENT_ALLOWED`): `/auth`,
  `/client`, `/compliance`, `/device`, `/theme`, `/prefs`, `/push`, `/notify`, `/audit/pageview` — everything else,
  `/batch` included, is 403 for a client. **A new endpoint a client page needs must be added to that list.**
- **SiteLog's old admin page keeps its PIN, with a lock** (sitelog-api.js `handle` wrapper, table `admin_fails` in the
  SiteLog DB): 8 wrong PINs from one address in 15 minutes → that address is refused for 15 minutes and the owner is
  pushed. The portal's own in-process calls carry no visitor address and are never counted.
- **Morning task reminder** (`sweepTaskReminders`) goes only when something is NEW (added since yesterday morning), DUE
  today, or has JUST gone overdue — never daily for old tasks; "Emails" tasks are left out (the email sync has its own
  message). `/tasks/mine` + `/tasks/attention` read every completion in one query (`loadDoneMap`) — the home-page count
  was the slowest call on the portal.
- **Reply-to-email tasks** (`emailtasks.clearOldEmailTasks`, each sweep, ≤60 a run): a task whose email has left the
  inbox window is ticked once a reply exists, and dropped (ticked) when the email is 30 days old with no reply. A new
  message on the thread re-opens it as before.
- **Job board:** `ageTag(j)` — amber "⏳ waiting N days" (no day booked since it arrived) or "⏳ booked N days ago" (its
  day has gone, not finished) from 14 days, red from 30. **"Invoiced" is no longer offered** as a status (bulk menu,
  chips, editor `sla-jobedit.js?v=38`, job card) — invoicing is tracked outside the board; the server still accepts it
  and a job carrying it still shows it.
- **Engineers' menu:** the Timesheets tile reads "My hours" for a field user. **Daily Labour** no longer says IN BUILD.
- **Photo uploads never hang** on add-job / site-audit / site-folder (`shrinkImage` gives up after 8 s and sends the
  original — the same rule as engineer-job.html).
- **Decided, not built here:** Dot's and Jay's accounts stay as they are; Jamie ticks Labour Log himself; the repo stays
  public; nothing among Quotes / Client Orders / Certificates to review is retired until Jamie says which.

## Menu tidy, retired pages, the Today screen and three night jobs (29 Dec 2026, second pass of the same review)
Where an older bullet disagrees, THIS BLOCK WINS. Tests: `test-holiday-selfemployed.mjs` (time-off rule + `/sla/stuck`),
`test-tomorrow.mjs` (block 14, project days), `test-office-reminders.mjs`, `test-invoice-nightly.mjs`.
- **Retired pages (deleted):** the old check-in/out, hours, weekly, labour-planning and old timesheet pages (18 files) and
  their four menu tiles. `index.html` is now only a redirect to `/main.html`. **Redirect stubs (keep):** `job-costing.html`
  → `job-costs.html` (keeps `?project=`), `po-jobs.html` → `job-costs.html`, `five-year-remedials.html` →
  `eicr-tracker.html` (`?view=toquote|remq` → `?tab=awaiting`). Every link and push URL was repointed. **There is ONE job
  costs page (`job-costs.html`) and ONE 5-year page (`eicr-tracker.html`) — don't add another.** The **📋 Alex list** now
  lives on eicr-tracker.html (same `/concerto/alex-list` endpoints).
- **NO menu sections (reversed 30 Dec 2026 — Jamie: "I don't like the menu sorted into sections").** main.html is ONE
  plain grid again: `layoutTiles()` applies the saved drag order and the odd-tile full-width rule, nothing else. The
  section headings built the day before (`MENU_SECTIONS` / `SEC_OF` / `.sec-h`) were removed. **Don't group the menu
  under headings again.** The only extra: the directors' `Today` tile sits first until the person drags it themselves.
- **📅 Today (`today.html`, directors only):** first tile on the menu (`Today: ["__fullOnly"]`) and first sidebar entry.
  ONE `POST /batch` reads `/labour/attention`, `/holiday/all`, `/notify/feed`, `/sla/quotes?count=1`, `/certs/status?count=1`,
  `/sla/live`, `/sitelog-ts/now`, `/sla/stuck`, `/sla/not-attended`, `/po/api/dashboard`, `/email-intake/issues` — every one
  keeps its own server gate. Three cards: Waiting on you · Who is where · Stuck. **GET `/sla/stuck`** (office,
  `canSeeBoard`) = open jobs waiting 14+/30+ days with no day booked, or booked for a past day and still open (the same
  rule as the board's ⏳ tag).
- **Notifications prompt (portal-config `notifyNudge`):** once a day per device, where push is supported and not switched
  on, a pop-up offers "Turn them on" (→ notifications.html) / "Not today" (localStorage `mlNotifyAsked` = the London date).
  Skipped on sign-in pages, for clients, in View As and in iframes.
- **Project page cost box** (project-hub.html `loadCosting`) reads `/labour/jobcosts?project=&code=` — the same figures as
  Job costs — so it is **directors only** now (the card is hidden for everyone else). The old "log a labour shift / add a
  material cost" forms are gone from the page (the `/project/cost*` routes remain; no rows were ever entered).
- **Self-employed time off is always unpaid:** `/holiday/request` stores a self-employed person's request as `Unpaid`
  (an "Other" request stays Other) and tells them; `/holiday/approve` does the same if someone approves one "as Holiday"
  or an old request is still typed Holiday. Every active engineer account that takes jobs now has the Holiday permission.
- **Project days close themselves — `tomorrow.sweepProjectDays`** (every cron tick, acts from 20:00 London, once a night,
  flag app_config `sla:projdays:<tid>`, 25 jobs a run so a backlog clears over a few ticks): a PROJECT job at Scheduled /
  Travelling / In Progress whose booked day is over → **Complete** if it was opened or has time recorded, else **Closed
  Jobs**; a drip/standby day that stepped aside and was never opened is deleted; open time segments are closed
  (`auto_closed=1`). Left alone: a "rolling" job (worked on, within the last 3 days, on a day AFTER its booked day), a job
  whose `scheduledEnd` is still ahead, a job somebody must finish by hand (`needsAPerson`: any requires* tick, a
  checklist, a certificate/record type, or sent to a subcontractor), anything On Hold / in an office category, college and
  van-appointment jobs, the Tomorrow `tm:` day jobs (own tidy), and every reactive job. A clock left running is stopped
  the usual way (about 7pm on its start day, `auto_closed=1`).
- **Office reminders — `routes/officereminders.js sweepOfficeReminders`** (cron; working days 07:00–17:00, bank holidays
  skipped): weekly **van driving scores** (due Friday 09:00 for the Mon–Sun week before; sent once if `driver_scores` has
  nothing for that week) and monthly **driver licence checks** (first working day, with the count from
  `staffrecords.driverChecksDue`; once more from the 15th if any are left). Settings app_config `office:reminders:<tid>` =
  `{vanScores:{to:[usernames],dow,hour}, licence:{to:[usernames],hour,again}}` — **who receives them is stored there only,
  never in this repository**; an empty `to` = off. State `office:reminders:state:<tid>`. No settings page — change it in D1.
  employees.html opens on Licence checks with `#drivers`.
- **Nightly invoice sweep — `po.sweepInvoicesNightly`** (cron; 01:00–05:00 London, ≤12 runs a night, 15 fills a run). It
  runs the office's own `runInvoiceSweep` in incremental mode (the office's waiting list is kept, never reset); an invoice
  remembered from before this build has no `poLabelled`, so up to 15 a run are read once more from the mailbox (text only,
  no AI) and the answer is saved back onto the waiting list. It then fills a PO's cost + attaches the PDF ONLY when
  `certainInvoice(p)` passes: read from the PDF's
  text (never vision); exactly ONE number beside an order/PO label (`fields.poLabelled`, new in `invoiceparse.js`) and it
  is an uncosted PO with no invoice; net + VAT = total to 2p and net ≤ £5,000 (`AUTO_MAX_NET`); the invoice's supplier is
  the PO's; dated PO−1 day … +120 days. The PO is re-read just before writing (never overwrites a price). Written as
  "Invoice sweep (automatic)". Everything else stays on the Sweep list. 08:00 on a working day: one push to office
  PurchaseOrders holders, only when something was filled or the waiting list grew. Off switch: PO config
  `invoice_sweep_auto` = "0" (director: po-office → Sweep → 🤖 Filled in overnight → Switch off, POST
  `/po/api/invoice/auto-switch`); log GET `/po/api/invoice/auto-log`; state PO config `invoice_sweep_nightly`.
  `runInvoiceSweep` now also KEEPS (flag `second`) a different invoice for a PO that already has one (other invoice number
  AND other amount) instead of dropping it — the card warns to add the two costs together.
- portal-config `?v=62` on every page, SW `mostlane-v169`. Old Fallback is switched off live (`sla:fallbacks` enabled:false);
  the sign-in code is on live.

## Pay rates and project money never reach an engineer (29 Dec 2026)
Jamie: "stop it sending [the contract value] to engineers" and "I don't want engineers rates to be shown in the app
either as I don't want them showing each other". **Rule: no pay rate (per hour, per day, pence a mile, overtime
multiplier, price per job) and no hours-turned-into-pounds is SENT TO or shown on an engineer's own screen — not even
their own.** "Engineer" here = anyone who is not Full Access and not office staff (`lib/auth.js canSeeMoney`). The one
figure a self-employed engineer sees is the TOTAL of their own invoice (invoice card, invoice rows, the one-off
"hours locked in" pop-up, and the invoice PDF itself — an invoice has to say what it is for), plus their own receipts.
Tests: `test-project-money.mjs` (12), and cases in `test-labour-money.mjs`, `test-labour-switch.mjs`,
`test-labour-extras.mjs`, `test-auth-sessions.mjs`.
- **timesheets.js** — `ownSettings(eff)` is what GET `/ts/me` sends: `rate`, `pencePerMile`, `overtimeMult` are removed,
  `hasRate` + `overtime` (true/false) added. `hoursOnly(totals)` is what GET/POST `/ts/my` send (no labour, otRate,
  otPay, leavePay, mileagePay, total). **POST `/ts/invoice` no longer takes a `rate`** — it used to SAVE one sent with
  the request into the rate store Daily Labour pays from (an engineer could set their own pay rate through it).
- **labour.js `myWeek`** — `money` is `{ total, expenses }` only (approved week, self-employed); no `rate`/`otMult`, no
  per-day `pay`/`fuel`/`price`. Same for anyone opening the page for someone with `?user=`.
- **users.js** — `PAY_KEYS` (hourlyRate, overtimeRate, dayRate, travelRate, pencePerMile on `users.profile`, the old
  Users Admin "Pay & rates" tab) are stripped from every `Profile` unless the caller passes `canSeeMoney` — including
  the caller's own record. POST `/users` from a caller who isn't sent them KEEPS the stored values (their copy came
  without them, so a save must not wipe them) and ignores any they send. users-admin.html: `CAN_PAY` → `body.nopay`
  hides the Pay & rates tab, the pence-per-mile box, the wizard's rate boxes and the "pay rate to set up" flag.
- **projects-api.js** — `money()` (lazy, per request). `projectView(…, money)` sends `contractValue: null` to anyone
  else (list, project page, create/update replies); `/project/get` returns `canMoney`; a `contractValue` in
  `/project/create` or `/project/update` from a non-money caller is ignored (can't change or wipe it);
  `/project/costs`, `/project/cost`, `/project/cost-delete` need money as well as manage; `/project/visits` drops
  `cost` for a manager without it. project-hub.html hides the "Update value" button unless `MONEY`.
- **engineer-timesheet.html** — gone for everyone: the "Your rate: £x/hour · mileage Np/mi" line, the rate entry
  boxes, the Labour / Mileage pay / Total tiles, per-day Pay / price lines, the "1.5×" text (now "over 8h a day"). The
  confirm before making an invoice quotes hours, not pounds.
- **Not changed, on purpose:** the invoice PDF still lists hours and amounts (it is the person's invoice, and is what
  accounts receive); office staff with the Users permission still get the Pay & rates tab; a Timesheet admin still sees
  rates in Engineer Timesheets → Settings; directors set rates in Daily Labour → People.
- **The Users permission is an administrator permission** — its holder can edit any account, including its
  permissions and staff type. Treat it as director-level trust; it is not a "can add a new starter" permission.
- **Any new endpoint that returns `effectiveCfg`, a sheet row, `weekTotals` or a `Profile` to the person themselves
  must go through one of the above, or it will leak a rate.**

## Auth & sessions (worker lib/auth.js + routes/auth.js + client auth.js)
- **Session hardening (10 Sep 2026 — from the PWA audit; test
  `node --no-warnings worker/tools/test-auth-sessions.mjs`, 37 cases on a real
  SQLite):**
  - **Tokens are stored HASHED** (`hashToken` = sha256("sess:"+token)) — the
    client keeps the raw token, `requireSession` hashes and looks up; a legacy
    raw-token row is still accepted once and rewritten to the hash, so nobody was
    logged out by the change. `destroySession` deletes by hash or raw.
  - **Sessions are DEVICE-BOUND.** login.html posts `deviceId` (device-auth.js's
    `deviceID`, `dev-xxxxxxx`); the row's `device_id` is set (never for the owner)
    and every request must carry **`X-Device-Id`** equal to it or it is 401.
    portal-config's fetch bridge adds the header to EVERY call to the API host
    (bridged legacy hosts AND direct MOSTLANE_API calls); client-home.html and
    ml-offline.js's replay add it themselves. Rows with a NULL device (the owner,
    pre-change logins) are not restricted, so old phones keep working until they
    log in again. **Any new standalone page that calls the API with a Bearer
    token MUST also send X-Device-Id** or bound sessions get 401 there.
    Impersonated (View As) sessions bind to the owner's device header.
  - **Login refuses a device registered to ANOTHER user** (403,
    login_history outcome `device_mismatch`); an unknown device logs in and the
    client registers it as before. `/device/check-device` + `/register-device`
    act ONLY for the session's user (the body username used to be trusted — any
    caller could claim the exempt owner or register devices against others).
  - **Password change revokes every OTHER session** (`revokeUserSessions`, the
    changing device stays in); a forgot-password reset revokes ALL.
  - **The ONE logout is `window.mlLogout()`** (portal-config): POST /auth/logout
    (keepalive), then `localStorage.clear()` keeping only `deviceID`/`mlDeviceId`,
    `sessionStorage.clear()`, delete IndexedDB `mlVanCheck`/`mlHandover`/`mlPhotoQ`,
    delete every Cache Storage cache, `location.replace("/login.html")`. Warns via
    MLUI.confirm when `mlOfflineQueue_v1` still holds unsent writes. The main.html
    tile, the sidebar, the office-clock modal and you.html all call it;
    client-home.html (no portal-config) has its own equivalent. Before this, no
    logout called the server (tokens stayed live for 90 days) and the menu logout
    left the login flags, so the app reopened to the previous person's menu.
  - `ml-offline.js` no longer stores the `Authorization` header in the queue; the
    live token + device id are re-attached at replay.
  - **Temp passwords** are now `Mostlane-` + 8 CSPRNG chars (was 4 digits from
    Math.random). NB `must_change_password` is STILL only enforced by login.html.
  - API JSON responses carry `Cache-Control: no-store` + `X-Content-Type-Options`
    (lib/http.js `json()`); CORS allows `X-Device-Id`.
- **GET /users + GET /user?u= strip the profile blob for non-admins (10 Sep 2026).**
  `shapeUser(u, perms, level)`: `full` (FullAccess|Users, or your own record) =
  everything; `sla` (SLAAdmin) = staffType/sortOrder/areas/clientOrg + the home
  postcode/lat/lng the scheduler routes with; `min` (everyone else) = staffType/
  sortOrder/areas/clientOrg. Phone, pay rates, fuel card, home location never
  reach a field engineer's inbox picker or a client login any more. Flat
  permission flags are still returned (pickers filter on them).
- **`/sla/jobs/{id}/export` + `/export.pdf` are NO LONGER public** (they returned
  full job sheets by guessable id). They need a session, or a signed link:
  `signedFileUrl(env, origin, pathname, pathname, ttl)` — index.js verifies
  `verifyFileSig(env, url.pathname, params)` when there is no session. No page
  currently mints one.
- `/certs/status?count=1` (the home-hub tile) memoises its tallies per isolate for
  60 s (`STATUS_COUNT_MEMO`) — it was the last endpoint still brushing 2.5 s.
- **Two-step sign-in (22 Oct 2026, routes/auth.js + login.html).** After a correct
  password, `needsLoginCode` asks for a 6-digit code when the account is **Full
  Access (every login)** OR the device isn't one already in `devices` for that user
  (or no deviceId). The code is emailed via `sendSubconMail` (Microsoft 365 orders@
  first, Resend fallback — Resend alone didn't reliably reach mostlane.com inboxes)
  and stored HASHED in **`login_codes`** (self-migrating; id = sha256 of the
  challenge, 10 min, 5 tries, one use). /auth/login replies `{needCode, challenge,
  sentTo}` with NO session; **POST /auth/login-verify** `{challenge, code, deviceId}`
  (PUBLIC_ROUTES) issues it via `finishLogin`. Device-mismatch check runs before the
  code. MASTER_PASSWORD skips it (audited `master`); **View As never logs in, so it's
  unaffected**. login_history: `code_sent`, then `success` only when the session is
  issued (wrong codes log `fail`, so the IP throttle covers code guessing). No email
  on the account → 403 "ask the office"; email send failure → 503, no challenge left.
  **Kill switch:** app_config `auth:twofactor:<tid>` = `{"enabled":false}`. login.html
  `askForLoginCode` shows the code box (autocomplete one-time-code). Test
  `node --no-warnings worker/tools/test-two-factor.mjs` (21); test-auth-sessions turns
  it off in its own env.
  **The code email is sent in the BACKGROUND — never block the login response on it
  (8 Nov 2026).** `/auth/login` used to `await sendLoginCode` (Microsoft 365, then
  Resend fallback) BEFORE returning `{needCode}`. When 365 was slow the response hung
  for many seconds; an **iOS PWA aborts a slow fetch and shows "Couldn't reach the
  server"**, even though the code was emailed, the challenge stored and `code_sent`
  logged — so every Full-Access user (a code on EVERY login) was stuck in a retry loop
  (Jamie, locked out 8 Nov). Fix: the `login_codes` row is written first, then the send
  fires via `ctx.waitUntil` and the response returns at once; a send failure no longer
  returns 503 (a login endpoint must not hang on an email provider). **2FA was off from 8 Nov to 29 Dec 2026**
  and is on again with the new-device-only rule — see "Access tightening and tidy-ups (29 Dec 2026)". Kill switch unchanged.
- Passwords: salted PBKDF2 100k (`pbkdf2$100000$salt$hash`), legacy sha256
  auto-upgraded on login. NEVER paste plaintext into D1 — it won't work.
- **Sessions last 90 days** (SESSION_TTL_HOURS default 2160). login.html
  stores 90-day mostlaneExpiry + mostlaneBypassUntil.
- Login lookup is FORGIVING (findUser): exact, case-insensitive, legacy
  dotted form (Jamie.Line → "Jamie Line"), or email — phones autofill old
  dotted usernames, which once looked like "new password doesn't work".
  Everything downstream uses the canonical username from the matched row.
- **Welcome email PWA guide (Sep 2026):** `email.js welcomeEmail` now ends with
  an `installSection(base)` — email-safe (tables + inline styles) "📲 Add Mostlane
  to your phone": numbered iPhone(Safari) + Android(Chrome) steps + a button to the
  hosted **`install.html`** (a standalone, no-auth, branded step-by-step guide with
  CSS phone mockups using `/icons/icon-192.png` — the M tile). Mockups authored in
  the scratchpad + published as an artifact; install.html is the portal copy.
- Self-service reset: login → forgot-password.html → Resend email link (1h)
  → reset-password.html. Admin: Users Admin password box (with "must change
  at next login" tick-box → ForceChange) or Reset password button (temp
  password + kills ALL of that user's sessions instantly).
- Password rule (min 8, letter+number) shown AND enforced client+server.
  Eye toggles (👁 click, stays open) on login/change/reset/users-admin.
  ⚠️ Those pages style `button {width:100%}` — the eye buttons carry inline
  `width:auto` or they invisibly cover the whole field. Don't regress.
- **PWA fixes (hard-won, don't break)**: iOS wipes sessionStorage on PWA
  kill. Client auth.js restores mostlaneLoggedIn/mostlaneUser/mostlaneUsername
  from localStorage BEFORE any checks (device-auth.js requires
  mostlaneUsername). login.html auto-skips to main/my-day ONLY after /auth/me
  confirms the token server-side, has a 20s circuit-breaker (sessionStorage
  mlAutoSkipAt), and every device-auth redirect to login clears the login
  flags first. All three guards exist because a stale server token once
  caused a violent login↔main redirect loop.
- MASTER_PASSWORD break-glass (audited "master", bypasses device lock,
  session-scoped). Device lock: devices table, owner exempt, per-user caps;
  /device/check-device fires on every page load (excluded from audit log).
  **View As + device lock (fix):** while impersonating, the checked username is
  the IMPERSONATED user (owner-exemption doesn't apply), so View As set
  `sessionStorage.mostlaneMasterLogin` to bypass the lock. iOS wipes sessionStorage
  on PWA kill but keeps localStorage, so a resumed PWA restored the impersonated
  session yet lost the bypass → device-registration prompt → kicked to login.
  Fix: `device-auth.js isMasterSession()` ALSO bypasses when the durable
  localStorage `mostlaneViewAsReal` stash (set only by owner impersonation, the
  return-bar's signal) is present. To stop a stale stash granting a later user the
  bypass, it's cleared on logout (both portal-config logout buttons) AND on every
  fresh login.html login.

## mostlane-api worker (worker/src/routes/)
- `index.js` — route table (longest prefix wins), auth gate (public: login,
  forgot/reset, onboard, asset-image/thumb, sla export), **audit middleware**:
  every POST/PUT/PATCH/DELETE by a logged-in user → audit_log row (user,
  path+query, key body fields, HTTP status, ISO time; request.clone() before
  dispatch). Skips /notify/log, /prefs, /device/check-device, /audit,
  /auth/refresh. Auto-prunes rows older than 12 months.
- `auth.js` — login/logout/me/refresh/impersonate (View As, owner-locked,
  audited), change/forgot/reset password, login_history (utcify'd on read).
- `users.js` — users CRUD (+Password w/ ForceChange), PERMISSION_KEYS (incl.
  AssetAdmin, OfficeClock, OfficeTimesheet, ThemeColour, ThemeBackground,
  StoryMode, HSPlan, SiteLog, **EicrCheck**, **Chapplins**), welcome/reset emails, /users N+1-fixed,
  /users/reorder (StaffType/SortOrder), /hs-plan-config, /po-config. **GET /users
  is ACTIVE-ONLY by default** — `isActiveStatus` keeps blank/"Active", drops
  "Disabled" (and any other status), so a disabled account disappears from every
  picker/list portal-wide; **Users Admin passes `?all=1`** to still see + re-enable
  them. (Login already blocks Disabled in auth.js.)
  **Role presets (Aug 2026):** GET/POST **/users/presets** (app_config
  `user_role_presets`, admin) = editable standard roles `[{id,name,staffType,
  fullAccess,perms[]}]`, seeded from the wizard defaults (field/office/manager/
  full); Users Admin's Permissions tab + the add-user wizard apply them.
  **Block/offboard:** POST **/users/block** `{username,blocked}` sets Disabled +
  DELETEs the user's sessions + devices (and cuts PO — po.js refuses a Disabled
  session); POST /users also kills sessions when it saves a user Disabled. Vehicle
  assignment is left intact (reversible). **Delete is PASSWORD-GUARDED:** POST
  /users/delete now requires `confirmPassword` = the acting admin's own password
  (verifyPassword) OR MASTER_PASSWORD, else 403 — and it only removes the account/
  permissions/sessions/devices, NOT the person's history (jobs/timesheets/POs/
  audit_log stay, orphaned by username). Block is the recommended offboard; the
  editor's Account-tab "Removing this person" zone leads with Block and hides a
  guarded "Permanently erase" behind a disclosure (for test/dupes only).
  **Former-staff records stay reachable:** my-documents.html and activity-log.html
  load `/users?all=1` behind a **"Show former staff"** toggle (docs) / a labelled
  "— former" option (activity log), and the `/staff/docs?user=` + `/audit/log`
  endpoints already accept any username — so a Blocked leaver's documents +
  history remain fully accessible (only a permanent-erase loses that).
- `devices.js` — check/register device, /device/admin-list, /device/allowed,
  /device/reset, owner exempt. **Since 10 Sep 2026 the lock is enforced
  SERVER-SIDE via device-bound sessions (see Auth & sessions) — device-auth.js's
  prompt is now just the registration UI, not the gate.**
- `holidays.js` — summary ring, accrual mode, Holiday/Unpaid/Other,
  approve/reject (type override), staff self-cancel (notifies admin), bank
  holidays (GOV.UK import) + shutdown + worked-credit, batch system days.
  **Admin edit-from-calendar (Sep 2026):** **POST /holiday/admin-edit** (admin)
  `{id, action:"update"|"delete", type?, start?, end?, days?, half?}` edits or
  hard-deletes a single booking. Surfaced in **holiday-admin.html**: the per-user
  year calendar (`openUserYear`, opened by clicking a name) now makes each booked
  day **clickable** → an edit modal (`openUyEdit`) listing that day's booking(s)
  with a type dropdown + From/To dates + Save / Delete; it refreshes ALL +
  balances and re-opens the year view. (Bank-holiday/shutdown days stay managed
  via their own list editors, not here.)
  **Approved leave auto-flows to timesheets + scheduler (Aug 2026):** exported
  helper **`approvedLeaveInRange(env,tid,from,to,username?)`** expands each
  approved booking's start→end into per-day markers `{username:{date:{type,half}}}`;
  **GET /holiday/calendar?from=&to=** (any logged-in user) returns it for the SLA
  scheduler. timesheets.js `holidayDaysFor()` (uses the helper) adds `holidays`
  to **GET /ts/my** + **/ts/admin/overview**; engineer-timesheet.html renders a
  full holiday day as a green holiday-only card (half-days keep inputs + a banner)
  and timesheets-admin.html shows a 🌴 chip per day. sla-scheduler.html loads
  /holiday/calendar for a ±window around the date (`holidayMap`, `holFor`) and
  shades/badges any engineer's day/week cell they're on leave — so you never
  schedule someone who's off.
  **"Used" is USED-TO-DATE (Aug 2026):** `computeUsage()` (shared by
  /holiday/summary + /holiday/admin-summary) counts a bank-holiday/shutdown
  system day toward `used` only once its date has PASSED; the full-year figure is
  `committed` (remaining = allowance − committed). **Duplicate-day safeguard:** a
  system day (bank/shutdown) whose date is already covered by an approved paid
  Holiday booking is NOT charged again (`bookedHolidayDates` → skip) — a holiday
  on a bank holiday only ever costs one day. Both summaries return a per-person
  breakdown `{booked, bankHolidays, shutdown, committed, usedToDate}` (system days
  split by `kind`; `sysOut` now exposes `kind`). **Wall chart (holiday-admin.html):**
  each name shows a summary (`N booked · N bank · N shutdown · N left` from BALMAP),
  and clicking a name highlights that row — persisting across month navigation
  (`SELECT­ED_USER` + `applyWallSel`, re-applied in loadWall); click again to clear.
  **Timetastic re-sync (Aug 2026):** the live 2025/2026 leave + allowances were
  reconciled to the Timetastic full export — the `H-TT-<bookingId>` rows were
  replaced from the export (real leave only: Holiday/Unpaid/Compassionate→Other),
  per-year `holiday_allowance` set from the export's per-year columns. Bank
  holidays/shutdown stay portal-generated system days; **2026-01-02 was reclassified
  from bank holiday → company shutdown** (config + system days) to match Timetastic.
  NB bank holidays are still generated UNIFORMLY per active user, so owners (Greg/
  Jamie) whose Timetastic bank-holiday count differs are over-deducted — per-person
  bank holidays would need the export's bank rows imported + auto-gen disabled.
- `assets.js` — assets CRUD + images (R2 ASSET_BUCKET=mostlane-asset-images;
  /asset-image + /asset-thumb by key), transfer workflow (request → accept
  with signature + condition photos both sides → formal TRANSFER_NOTE,
  reject/cancel), /asset/condition-photos (admin: every condition photo with
  who/when/handover-or-received), /asset/my-documents, /transfer-log,
  r2-relink/unlink (recovery endpoints; UI buttons removed after the data
  recovery was completed). **Equipment confirmation rounds**
  ("do you still hold this?"): /asset/confirm/request (admin starts a round —
  marks every held item pending; POST body `exclude:[usernames]` skips those
  holders — recipient picker on assets-admin.html), /asset/confirm/respond
  (holder confirms/flags), /asset/confirm/pending-count (my badge),
  /asset/confirm/status (admin dashboard, round stored in app_config
  `asset_confirm_round:<tid>`). Flagged items ("not held") are resolved on the
  dashboard: **Reassign** (opens the asset edit modal — /asset/update clears
  `confirm` whenever assignedTo changes) or **Still held** (/asset/confirm/respond
  held:true). **utcify()** pattern: never serve SQLite's naive
  "YYYY-MM-DD HH:MM:SS" to browsers (hour off in UK summer) — store
  toISOString(), normalise old rows on read.
- `keys.js` — key register: portal_keys (JSON) + key_log (append-only audit).
  /keys (any session — engineers see "keys signed to me" on my-assets),
  /key/add|update|delete, /key/sign-out|sign-in, /key/log. Admin =
  FullAccess|AssetAdmin.
- `theme.js` — /theme GET/POST (users.profile.theme; server filters by
  ThemeColour/ThemeBackground perms so revoking reverts the user),
  /theme/background (photo → R2 theme/<user>/, old ones deleted first).
- `portal.js` — /settings, /oncall/*, /daily-logs, **/prefs** (per-user
  cross-device markers in users.profile.prefs: holSeen, holAdminSeen,
  notifySnooze — POST shallow-merges, null deletes, 8KB cap), **/notify/log**
  (notification audit POST any session / GET FullAccess), **/audit/pageview**
  + **/audit/log** (activity log; GET FullAccess, filters user/days/type).
- `sla.js` (jobs, multi-engineer, shifts, vehicle checks, packs, PDF).
  **Custom job categories** (office-defined extra statuses, e.g. "FRA Works" /
  "FRA Complete"): stored in app_config `sla_categories` = `[{name,colour,done}]`.
  **GET /sla/categories** (any session), **POST /sla/categories** (SLA admin —
  replaces the whole list; a name can never shadow a built-in status),
  **POST /sla/categories/delete** `{name, moveTo}` (SLA admin — moves any jobs
  still in the category to `moveTo`, then removes it). `normalizeStatus(status,
  extraNames)` now PRESERVES a status matching a custom category (the write
  paths — create/inbound + PATCH — pass the category names); truly-unknown
  statuses still fall back to Pending. Categories with `done:true` count as
  finished (dropped from the dashboard "Open" view like Complete/Closed).
  Front-end: sla-main.html "🏷️ Categories" toolbar button → manage modal
  (add name + `<input type=color>` + Finished tick, edit colour/done, delete
  with a "where do the jobs go?" picker). Categories merge into the dashboard
  chips/filters/bulk-mark, job-view.html status chips (custom chips carry their
  own `--cc` colour), and the sla-jobedit.js status dropdown — all load them
  from GET /sla/categories. job-view/sla-main/sla-scheduler use `sla-jobedit.js?v=12`.
  **SLA board editor consolidation (Aug 2026):** the old inline "👤 Send" modal on
  sla-main.html was REMOVED — it duplicated the shared full editor. Each job row now
  has ONE edit entry, **✏️ Edit → `window.MLJobEdit` (sla-jobedit.js)**, which does
  engineers + schedule + visibility + status/priority/site in one save. (The orphaned
  inline `updateBackdrop` modal is left in the HTML but never opened.)
  **Multi-engineer PER-ENGINEER SCHEDULING (Aug 2026):** a shared job can give EACH
  engineer their OWN scheduled slot — `job.engSchedule[normId] = {scheduledAt,scheduledEnd}`;
  **`effSchedule(job,eng)`** returns the engineer's slice else the shared top-level
  `scheduledAt`/`scheduledEnd` (single-engineer + legacy jobs unchanged). Set via
  patch: **`scheduleForEngineer:{engineer,scheduledAt,scheduledEnd}`** sets ONE slice
  without touching the others, while **`engSchedule:{…}`** REPLACES the whole map (the editor is
  authoritative; `{}` clears it).
  **Scheduler drag (Nov 2026 — "it only moved one of the two"):** dragging a
  multi-engineer day-view block is now SLOT-AWARE (`engineersSynced(job)` in
  sla-scheduler.html). When every assigned engineer is on the SAME slot (the usual
  "one visit, two people" case) the drag moves the WHOLE job together — it sets the
  shared `scheduledAt`/`scheduledEnd` AND sends `engSchedule:{}` to wipe the
  per-engineer map so nobody is left behind (status: "…for all N engineers"). Only
  when engineers already have DIFFERENT per-engineer times (set deliberately, e.g.
  via the editor's "Per-engineer times" row) does a drag fall back to
  `scheduleForEngineer` and move just the dragged engineer. Before this, EVERY
  multi-eng drag used `scheduleForEngineer`, so a job booked for two people left one
  behind on the old day (St Trinity Church — Connor stuck on Fri while Chris moved
  to Mon; repaired in D1 by clearing its stray `engSchedule` slice). Week view edits
  via the modal, so it's unaffected. `createOrUpdateJobFromPayload` MERGES `body.engSchedule`
  (used by the fallback add) + preserves it; `pruneEngSchedule` drops slices for
  engineers no longer on the job. **GET /sla/jobs/for-engineer overwrites scheduledAt/
  scheduledEnd with the engineer's OWN** (like it does status), so route/jobs/inbox/
  my-day/engineer-job show the right slot; the scheduler day+week place each engineer's
  block at their own time; **sla-jobedit.js** shows a "Per-engineer times" date/start/
  finish row per engineer when 2+ ticked (`renderEngSched`, `?v=24`); job-view lists each
  engineer's 🕒 time.
  **Multi-engineer = ONE job, status per engineer ("only status per engineer", Aug 2026):**
  a job worked by 2+ engineers stays a SINGLE job (no clutter) but each engineer runs
  their own day. Everything is SHARED (RA, photos, signature, notes) EXCEPT status:
  `job.engStatus[normId] = {status,at,by}` holds each engineer's own status; the
  top-level `job.status` is a **rollup** (`rollupStatus`: Complete only when everyone's
  done, else the most-active). Helpers in sla.js: `isMultiEng`, `effStatus(job,eng)`
  (their slice else shared status — covers single-eng + legacy), `rollupStatus`,
  `seedEngStatus` (on roster change: existing engineer keeps the shared status, a
  newcomer starts "Scheduled"). PATCH routing: a NON-admin engineer on a multi-eng job
  gets `body.__engActor=normId` and patchJob writes their slice + re-rolls `job.status`;
  the gate/cross-job/On-Hold checks judge THEIR `effStatus` (a co-worker mid-job never
  blocks them). Completion gates stay shared, so once one engineer supplies the RA/
  signature/After-photo the next passes instantly. An OFFICE status change on a multi-eng
  job sets every engineer's slice in step. Responses carry **`myStatus`** = the viewer's
  own slice: GET /sla/jobs/{id} + the PATCH reply add it; **GET /sla/jobs/for-engineer
  OVERWRITES `status` with the engineer's own** so route/engineer-jobs/inbox/my-day need
  no change. engineer-job.html adopts `job.myStatus` on load + after a patch. job-view.html
  (office) lists each engineer's status ("John — In Progress · Dave — Complete").
  Single-engineer jobs + the Zapier intake are UNCHANGED (never multi-eng → normal path).
  **NB the earlier "one independent job per engineer" split was REVERTED** (it cluttered
  the board/site history); `splitJobByEngineers` is left dormant/unused in sla.js.
  Editor is `sla-jobedit.js?v=13`.
  **UI polish (Aug 2026 layout pass):** sla-main.html base font bumped + set to
  "Segoe UI" (was 13px/system-ui — "too small"), back button moved to the header
  TOP-LEFT (grouped with the title in `.header-left`, no `data-role` so it stays
  visible on desktop alongside the sidebar — the vehicles.html standard), and the
  "📝 My Jobs" button is now gated to FIELD USERS only (engineers) via the
  mlFieldUser logic (office/admins already see the whole board; SLA-only engineers
  are redirected to route.html by the gate anyway). sla-scheduler.html
  **"Needs scheduling" tray** was decluttered: header shows a live count badge,
  each chip has a ✕ to HIDE it from the suggestion list (persisted client-side in
  localStorage `slaTrayHidden`, pruned to still-waiting ids on render), a
  **↩ Reinstate all** button (shown only when some are hidden) clears the set, a
  ▾/▸ toggle collapses the tray, and the chip area becomes scrollable
  (max-height) once >8 are waiting. Its back button was also moved top-left.
  The standard back-button markup portal-wide is
  `<a class="ml-back" href="…" title="Back">‹ Back</a>` placed FIRST in the header
  (no `data-role` → visible on desktop).
  **The pill's LOOK is owned by portal-config.js and FORCED with `!important`
  (17 Aug) — never restyle `.ml-back` on a page.** It is a white pill, 999px
  radius, 1px #d7dee6 border, navy #003366 text, 14px/600. Why forced: a page with
  a dark header band declares `header.page a{color:#fff}` (specificity 0,1,2),
  which beat the old un-forced `.ml-back{color:#003366}` (0,1,0) and painted WHITE
  text on the WHITE pill — a blank, invisible button. That hit 16 pages (all the
  po-*, timesheets-admin, engineer-timesheet, van-timesheet, fleet-report,
  programmes/programme-edit, compliance-review, my-van-scores, cctv…). All 19
  per-page `.ml-back` rules were deleted; **only engineer-jobs.html keeps one**
  (`display:none !important`, because the field app uses its own `.eng-back`) —
  which still works because `display` is deliberately the ONE property portal-config
  does NOT force. Verified by rendering all 97 pages headless and measuring computed
  colour/contrast (scratchpad `audit-back.cjs`): 93 measurable pages all report
  identical `rgb(0,51,102)` on `rgb(255,255,255)`, 999px, 14px.
  **Engineer day summary (Aug 2026):** clicking an engineer's NAME on the
  scheduler (day-lane header or week-grid name cell — `.day-name.clickable` /
  `.week-day-header.clickable`) opens the **#engDayBackdrop** modal (`openEngDay`)
  showing how that engineer is getting on for the day: a **status count strip**
  (N jobs · Scheduled N · In Progress N · Complete N …, coloured by STATUS_COLOUR,
  known statuses ordered by `ENG_STATUS_ORDER` then custom categories) + a
  time-sorted **list of their jobs** each with time · ref/title · site/priority ·
  a coloured status chip. Data = **GET /sla/jobs/for-engineer?engineer=&date=**
  (serves THAT engineer's own per-engineer status). Day view uses the selected
  date; week view uses today if it's in the shown week, else the picked date.
  Tapping a job row opens the quick edit modal (board jobs) or job-view.html
  (finished jobs, which loadJobs drops from the board). The modal has a **🗺️ Map**
  button (`openMapForEngineer`) that opens the shared map overlay scoped to that
  engineer's jobs for the day (`mapScope` = {engineer,name,date}; `jobsForMap()`
  filters, the status chips hide, title shows the name+date). The scheduler's
  **quick edit modal** also has a **🗂 Job card** button → `job-view.html?jobId=`
  (the full office card — handy for completed jobs).
  **Completed jobs stay on the board (Aug 2026):** loadJobs no longer drops
  "Complete" (only Closed Jobs / Invoiced stay off). A Complete job renders GREEN
  with a ✓ and is LOCKED (not draggable). **Day view positions a finished job at
  the time it was ACTUALLY worked** — `actualWindow(job, engineer)` reads the
  In Progress → Complete timestamps from `job.statusHistory` (normaliseJob now
  passes statusHistory through; multi-eng entries carry `eng`=normId matched via
  `schedNormId`) so an early finish slides left behind the now-line. The stored
  `scheduledAt` is NEVER changed — a faint dashed 🕘 `.sched-marker` is drawn at
  the original scheduled slot and the hover shows "Scheduled HH:MM (worked HH:MM)".
  Falls back to the scheduled slot when there are no actual times (office-marked
  complete) or the work wasn't on the shown day. Week view just greens the chip.
  **Closed jobs are now GHOSTED on the board, not dropped (9 Nov 2026, Jamie):** a
  "Closed Jobs" job used to vanish from the scheduler, losing the record of what
  each person had on. `loadJobs` now keeps Closed Jobs (still drops Invoiced +
  Cancelled); `isGhostStatus(s)` = "Closed Jobs"; day + week render them with a
  `.ghost` class (dashed, grayscale, ~40% opacity, hover lifts to .9), positioned
  at their actual worked window like a done job, and LOCKED (not draggable).
  They're excluded from the "Needs scheduling" tray and never enter the optimiser /
  auto-day / fill-in / backfill / nearby paths (every one of those already filters
  `["Closed Jobs","Invoiced"]` by status, so keeping them in `jobs` is safe) — they
  are visible history only. HTML-only, network-first (no `?v=`/SW bump).
  **Rich hover tooltip on EVERY scheduler block (9 Nov 2026, Jamie: "I don't want
  to open the job every time"):** day blocks + week chips now hover-show the facts —
  `jobInfoLines(job)` builds 📍 site number — name · Incident <ref> · the full
  description (capped 500) · 📝 latest notes (up to 4, newest first, each capped
  160), led by a compact status/time/priority line (and holiday/🙈/🔦 extras).
  normaliseJob now carries `siteName` + `notes` (from `job.events` type="note",
  which GET /sla/jobs sends in full via decorateJobWithLiveSla's `{...job}` spread).
  Native `title` attribute (multi-line via \n). HTML-only.
  **Overlapping jobs STACK in the day view (Aug 2026):** overlapping blocks used
  to sit on top of each other (top:6px each — hard to tap the right one). Day view
  now packs an engineer's jobs into **sub-lanes** (greedy interval packing sorted
  by start; a <4px shared edge still counts as clear so touching jobs share a
  line) and **auto-sizes the row** to fit however many lanes are needed — each
  block gets `top = 6 + lane*(JOB_H+GAP)` and a per-lane height (26px when
  stacked, 32px single). The now-line height sums the variable row heights
  (`bodyH`), not `count*DAY_ROW_HEIGHT`. Lanes are purely visual — drag still
  reads x for time / the row for engineer.
  **Field engineers only by default + "Show office staff" toggle (Aug 2026):** the
  scheduler shows only FIELD staff by default; a **Show office staff** checkbox in
  the toolbar reveals office/admin staff, **remembered per user** (localStorage
  `mlSchedShowOffice` for instant paint + mirrored to **/prefs `schedShowOffice`**
  so it follows them across devices — the server copy wins on load). `isFieldEng`
  (staffType!=="office") drives `getFilteredEngineers` + the Engineer dropdown
  (`populateEngineerFilter`, rebuilt on toggle); picking a specific engineer in the
  dropdown still shows them regardless. Applies to both day + week views.
  **POST /sla/inbound** (PUBLIC_ROUTES; `Authorization: Bearer
  JOBS_INBOUND_TOKEN`, timing-safe compare): machine-to-machine job intake —
  the Zapier email-parser zap POSTs jobs straight in. Upserts by reference
  (re-sent email updates, never duplicates), forgiving priority ("P1"→
  "Priority 1") and date parsing, fires the assignment push, changedBy
  "zapier". Returns {ok, created, id, reference, status, priority, targetAt}.
  **DELETE /sla/jobs/{id}** (FullAccess|SLAAdmin): removes the job + purges
  its R2 files (jobs/{id}/…); 🗑 button in the shared editor (admin-only).
  **POST /sla/jobs/bulk-delete** (FullAccess|SLAAdmin): `{ids:[…]}` or
  `{all:true}`; chunk-capped (300/call) + returns `remaining` so the caller
  loops — used to clear test data before the history import.
  **Job archive (imported history)**: 22k+ historical jobs (the Commusoft
  `jobreport…xlsx`) live in a SEPARATE self-migrating table **sla_jobs_archive**
  (indexed cols + `search` haystack + full JSON in `data`), deliberately NOT on
  the live `listJobs` hot path (scheduler/day-view/dashboard load the whole
  sla_jobs table each request — the archive must never bloat that). Routes
  (FullAccess|SLAAdmin): **POST /sla/archive/import** (`{jobs:[…]}` upsert by
  id), **GET /sla/archive?q=&limit=&offset=** (paged LIKE search — now merges the
  row's MOS key onto each job as `id`, since Workever rows store it as `data.mos`
  and xlsx rows as `data.id`; this is what reopen + photo-loading key off), **GET
  /sla/archive/count**, **POST /sla/archive/clear**, **POST /sla/archive/reopen**
  `{id}` (**re-open a completed job — a client sometimes sends one back**: builds a
  LIVE sla_jobs row keyed by the archived MOS, status Pending, **named CORRECTLY** —
  the incident number is the part before " - " in the archive **Job Name**
  (`"<incident> - <site>"`), NOT the Commusoft `MOS…` id in `helpdeskRef` nor the
  bare store code in `siteName`; the real site name is resolved from the store code
  against `sites.site_number`; the previous visit notes carry into the description —
  so it shows on the board + shared editor to
  allocate; idempotent — reopening twice re-opens the same live row, never a dupe;
  the archive row is KEPT + stamped `reopenedAt`/`reopenedJobId`; the live job
  carries `reopenedFromArchive`. **Duplicate guard:** the SAME job can sit in the
  archive under two MOS numbers (Workever dupes), so reopening both makes two live
  jobs — reopen without `{force:true}` REFUSES when a live non-finished job under a
  different id already has the same site + description, returning
  `{duplicate:true, existing:{id,ref,status,siteName,scheduledAt,engineers}}` so the
  UI can offer to open it. This is the real David Molloy 0107 "wall above the sink"
  case — two office users each reopened a different archived MOS of the same job
  minutes apart). Front-end: **job-archive.html** each card has a
  **↩ Reopen to board** button (→ POST reopen → jumps to job-view.html to allocate;
  a `duplicate` reply opens a modal: **Open existing job** / **Reopen anyway**
  (force) / Cancel); a job already reopened shows **↩ On the board — open** linking
  to its live job.
  Front-end:
  **sla-data-tools.html** (admin: review + bulk-delete live jobs, then import
  the spreadsheet) parses the .xlsx entirely in-browser via **xlsx-lite.js**
  (dependency-free ZIP+inflate+XML reader — customer data never touches the
  public repo or an external tool; import batches 200 rows, dedupes duplicate
  MOS numbers by id-suffix so all rows survive). **job-archive.html** = the
  everyday search page (multi-term AND search; card title = spreadsheet Job
  Name). Both linked from sla-main header (🗄️ Archive / 🧰 Data, SLA-admin-gated).
  Jobs keep their real status so closed history stays out of engineers' active
  views.
  **Archive job FILES (photos/signatures/PDFs migrated off Workever)**: table
  **sla_archive_files** (id=source file id, mos, r2_key, kind photo|signature|
  document, type, bytes). Workever stored files on a PUBLIC S3 bucket
  (`s3.eu-west-2.amazonaws.com/workforcefmbucket/mostlane/photo/…`, the
  `_compressed` copies are real JPEG/PNG/PDF even for HEIC originals). A browser
  console **harvester** (scratchpad `workever-harvest.js`) walks Workever's
  `/api/v1/jobs-list` + `/documents/{uuid}/job/photos` and produces
  `workever-manifest.json` (MOS → file URLs; ~85k files / ~33GB). Import path
  (all FullAccess|SLAAdmin): **POST /sla/archive/photos/import** streams each S3
  url → R2 `archivephoto/<mos>/<fileId>` (skips already-stored, so re-runnable),
  **GET /sla/archive/photos/count**, **POST /sla/archive/photos/clear**, **GET
  /sla/archive/files?mos=** (signed URLs). **GET /sla/archive-file** (PUBLIC_ROUTES,
  sig-verified, streams from R2). sla-data-tools.html §3 loads the manifest and
  loops batches (80/call × 3 lanes, localStorage resume). job-archive.html shows
  each job's photos/signatures as a thumbnail grid + lightbox, PDFs as links.
  **Serving speed**: /sla/archive-file edge-caches via the Cache API (immutable);
  job-archive caps a job's grid at 8 thumbs + "show all". The same edge-cache was
  retrofitted to /asset-image + /asset-thumb (purgeAssetCache busts it on
  delete/upload/thumb-backfill) to fix the slow assets grids.
  **Dashboard 📷 + unified search**: POST /sla/jobs/photo-flags returns which live
  jobs have photos (own R2 jobs/<id>/ folder OR archive photos matching the ref);
  sla-main shows a 📷 badge (fetched once per load, applied per render). The
  dashboard search box also searches the archive (/sla/archive?q=), showing
  matches as read-only "🗄️ archive" rows; View opens job-archive.html?q=.
  **Site Photos linking**: sla_jobs_archive gains a `site_code` column
  (digitsOf(customer name), same convention as portal site codes), backfilled via
  POST /sla/archive/backfill-sites (🔗 button on sla-data-tools). /sla/site/photos
  then also returns that store's archive photos (kind='photo' only — signatures/
  PDFs stay on the job, not the site gallery). ~90% of jobs match a store; one-off
  customers with no store number stay in the Job Archive only.
  **Site match keys (fix):** the site-folder lookups (/site/jobs, /site/photos,
  /site/docs, siteMatches) must NOT use the lossy `digitsOf` on the `?site=` code —
  that stripped a PROJECT number "P0002" to "2" and pulled Co-op store-2 history
  onto a project. Use **`storeCodeOf(s)`** = pure-numeric only (`/^\d+$/` →
  Number(); else "") for archive + cross-job matching (projects/house-name sites →
  no store history), and **`siteKeyOf(s)`** = numeric normalised else sanitised
  full code, for the R2 `sitedocs/<key>/…` storage prefix (projects get their own
  namespace; numeric stores unchanged, back-compat). Live jobs' siteCode is always
  a bare number, so `/^\d+$/` never regresses a real store.
  Front-end: **sla-jobedit.js** (`?v=2`, shared by sla-main / sla-scheduler /
  job-view) is the ONE-HIT editor — every Edit button opens it and it edits
  everything in one save: ref, description, priority, status, raised,
  **schedule (date · start · finish, Clear = unschedule) + assigned engineers
  (multi-tick)**, full site, note — one PATCH /sla/jobs/{id}. Exposes
  **Release / visibility scheduling (`job.release`)**: a "👁 When the engineer
  sees this job" control in the editor sets `job.release = {mode, at?}` —
  `now` (default, visible immediately), `at` (custom date/time, client sends an
  absolute ISO), `dayBefore` (17:00 **Europe/London** the evening before the
  scheduled day, computed live server-side so it tracks reschedules), or
  `afterPrev` (the **stacked queue**: hidden until every EARLIER same-day job for
  that engineer is finished — set it on each queued job to drip them out one by
  one). Enforced server-side in sla.js: **GET /sla/jobs/for-engineer filters out
  jobs that aren't released yet** (`releaseVisibleNow`), so engineers simply don't
  see them. **The assignment push fires WHEN the job becomes visible, not at
  assignment** — `releaseNotified` flips true on first announcement:
  `reconcileRelease` pushes all assigned engineers when a gated job is visible;
  the **hourly cron** (`sla.sweepJobReleases`) announces timed jobs whose release
  has passed; and completing a job **announces the engineer's next `afterPrev`
  job** (its assignment push fires as it unlocks). `notifyNewlyAssigned` now only
  handles adding an engineer to an ALREADY-announced job. The office board
  (sla-main) shows a 🕒/⛓ badge on gated jobs (from `decorate.releaseView`);
  engineers never receive them. Editor is `sla-jobedit.js?v=12`.
  **Multi-day project drip series (Aug 2026):** a project can be assigned to an
  engineer for **N days at once**, drip-fed so they can't see too far ahead. From
  **project-hub.html** "Create a job" → tick **📆 Send as multiple days**: first
  day, how many days, daily start/finish, **reveal time** (the evening before),
  include-weekends. The client builds each day's absolute `scheduledAt` (London)
  and POSTs **/project/create-day-series** (projects-api.js), which creates one
  SLA job per day. **Weekend guard (Sep 2026):** the "Include weekends" checkbox is
  now RESET after each series is created (it used to stick, so a one-off weekend
  series silently carried "include weekends" into the NEXT project — that's how a
  Saturday day slipped into Chris/Steve's P0006 drip), the client POSTs
  **`includeWeekends`**, and **create-day-series DROPS any Sat/Sun day server-side
  unless `includeWeekends===true`** (Europe/London weekday) — so a project drip can
  never land on a weekend by accident, even from a stale client.
  Each day is linked by **`job.seriesId`**, each with
  `release:{mode:"dayBefore", hour:<revealHour>}` (the dayBefore release hour is
  now **configurable** — `londonHourDayBefore`). The office sees every day in the
  scheduler; the engineer only sees a day from the reveal time the evening before.
  **Auto skip-on-clash safeguard:** a series day is DROPPED (never revealed) if the
  engineer already has another job that day — `engineerHasOtherJobThatDay` gates
  `releaseVisibleNow` live, and `sweepJobReleases` persists `job.seriesSkipped=true`
  at release time (so a forgotten day can't double-book). Skipped days are just
  dropped (no auto-extend, per Jamie). **Stop** the drip any time from the hub
  (**/project/series/stop** → `stopSeries` deletes days not yet revealed; visible
  days stay). The hub lists each series with per-day hidden/visible/skipped badges
  (**GET /project/series**). **Interactive clash prompt (`sla-jobedit.js?v=20`):**
  when the office allocates a job to an engineer who has a series day that date
  (checked via **GET /sla/series-clash?engineer=&date=&excludeId=**), a modal
  offers **Fit the project after this job** (default — shifts the series day's
  start to this job's finish, keeping its set finish time), **Skip that day**
  (`seriesSkipped=true`), or **Leave it** (the auto-safeguard skips it anyway).
  `seriesId`/`seriesSkipped` + `release.hour` are threaded through
  createOrUpdateJobFromPayload + patchJob and surfaced on `releaseView`
  (mode "skipped" / `series:true`).
  **(29 Dec 2026: superseded by "Tomorrow" — see its own section — once a director switches that on; until then this still runs.)**
  **Per-engineer FALLBACK jobs — "at least a job for tomorrow" (Aug 2026, REWORKED):**
  so an engineer always knows where they're heading next day. **A fallback is now a
  REAL job made in the normal editor but kept DORMANT** — `job.fallbackTemplate=true`
  (Add Job "🛟 Standby / fallback job" tick; created unassigned + unscheduled).
  **Dormant templates are hidden everywhere** — `listJobs` filters out
  `fallbackTemplate` (so they never show on the board / scheduler / for-engineer /
  dashboard); `listJobs(env,tid,{includeDormant:true})` + **`listFallbackTemplates()`**
  expose them for the manager + cron. They form a **POOL**: config in app_config
  **`sla:fallbacks:<tid>`** = `{enabled, startHour, byEngineer:{<normId>:{jobId,active}}}`
  — each field engineer picks one pool job as their fallback. **An EXISTING loose job
  can also be a fallback** — GET returns `openJobs` (open + unscheduled + unassigned)
  alongside the `templates` pool, and the picker groups them (🛟 Standby jobs / 📋
  Existing jobs). **GET/POST /sla/fallbacks** (SLA admin; GET returns `config` +
  `templates` + `openJobs` + live `projects`); managed on **sla-scheduler.html → 🛟
  Fallbacks** (master enable + start time + a per-engineer dropdown + a "➕ Create a
  standby/fallback job" link → `add-job.html?fallback=1` + a **standby pool list with
  ✕ Remove** = DELETE /sla/jobs/{id}). On activation the cron looks up the chosen job by
  id (`getJob`): **(1) a dormant template is CLONED** into a live job (id `fb:<normId>:<target>`,
  idempotent per engineer/day; copies description/site/requirements/workArea/duration/
  job-type; `fallback:true` + dayBefore release); **(2) an existing job that ALREADY has
  engineer(s)** — e.g. a staged **site audit** — has the free engineer **ADDED to the SAME
  job** (multi-engineer, scheduled on their day) so everyone works the ONE live job with the
  up-to-date shared item list (never a copy); **(3) a loose unscheduled/unassigned job is
  MOVED** to the free engineer as a standalone fallback. `createOrUpdateJobFromPayload` now
  **preserves `engStatus`** + `seedEngStatus`-seeds any newly-added engineer, so adding an
  engineer keeps everyone else's per-engineer progress + the shared audit items. **The
  per-engineer dropdown lists ONLY the fallback LIST** = the standby templates + existing
  jobs the office has explicitly ADDED (config **`pool`** = job ids); GET `/sla/fallbacks`
  returns `templates` + `allJobs` (all open non-fallback, lightweight — the panel
  TYPE-SEARCHES these via "🔎 Add an existing job" to add one to `pool`, and resolves
  `pool` ids to labels). The panel's remove list DELETES a standby job but only UN-LISTS
  an added existing job (keeps it). (Old lightweight
  siteName/description/project rows are gone.)
  Cron **`sla.sweepFallbacks`** (every
  5-min tick, self-gates on Europe/London): **warns** at **15:30 & 18:00** about
  field engineers with no job for the **next working day**, and at **19:00
  auto-assigns** each still-empty engineer their fallback for that day (Mon–Fri;
  **Friday's run targets Monday**, skipping the weekend — so no Sat/Sun run). The
  **19:00 run also sends a summary push** listing who got which fallback. **Omit
  list + at-a-glance ticks (Sep 2026):** `sla:fallbacks` config gained
  **`exclude`** (normId list) — engineers left OUT of the check AND the auto-assign
  (apprentices/managers/etc.); managed on sla-scheduler.html → 🛟 Fallbacks
  "🔕 Omit from the no-job reminder" (checkbox per field engineer). The warning
  push now lists each empty engineer with **✅** (a fallback is set → auto-assigns
  at 7pm) or **⚠️** (no fallback set → needs attention); the title reads
  "✅ All covered…" when every empty engineer has a fallback, else "⚠️ N with no
  fallback set" — so it's glanceable on a phone/watch. **All
  fallback notifications (both warnings AND the assign summary) go ONLY to
  `FALLBACK_NOTIFY` = Jamie Line / Joe Line / Greg Line** (`notifyFallbackAdmins`,
  deduped by normId) — no other office/SLAAdmin user is told (was owner +
  FullAccess/SLAAdmin push). The fallback job is created with
  `release:{mode:"dayBefore",hour:17}` (visible at **5pm the evening before**;
  since a Monday fallback is created Friday it stays hidden until Sunday 5pm) and
  **`job.fallback=true`**. `nextWorkingDay`/`londonNow`/`londonAtHour` are the
  helpers; dedup per slot/day in app_config `sla:fallbackswept:<tid>`; skips anyone
  on approved leave (`approvedLeaveInRange`). **Auto-drop safeguard:** a fallback
  job (like a series day) is dropped if the engineer gets a REAL job that day —
  `engineerHasOtherJobThatDay` now also covers `job.fallback`, so
  `releaseVisibleNow` hides it and `sweepJobReleases` persists `seriesSkipped`.
  `job.fallback` is threaded through create/patch.
  **Already-booked-that-day warning (`sla-jobedit.js?v=21`, Aug 2026):** when the
  office assigns a job to an engineer who ALREADY has job(s) that day — a normal
  job OR a hidden project drip day — a **pre-save** warning modal lists them
  ("⚠ Already booked that day … Assign anyway / Cancel"). It runs in `save()`
  BEFORE the PATCH (Cancel aborts the save), only for a NEWLY-added engineer on a
  scheduled job, via **GET /sla/engineer-day?engineer=&date=&excludeId=** (all the
  engineer's jobs that date incl. hidden series days, excl. cancelled/skipped).
  It is **independent of and composes with** the post-save series-clash prompt
  (fit-after/skip) and the "whilst you're here" nearby-jobs pop-up — the warning
  fires first (pre-save), the others after a successful save. Best-effort: any
  lookup error never blocks the save.
  `MLJobEdit.wheelify(root)`: mouse-wheel stepping on date/time/number inputs
  (15 min per notch, Shift = 1 h, dates 1 day) — also wired to the scheduler's
  quick modal. Finish ≤ start rolls to next day (evening access windows).
  **job-view.html status control (engineer, mobile-first)**: the status dropdown
  is a grid of colour-coded **tap-to-change chips** that **auto-save on tap**
  (`pickStatus`/`buildStatusChips`; a hidden `#statusSelect` mirrors the value so
  the save/validation code is untouched). Statuses that need something first are
  `needsConfirm` (no silent save — show a labelled confirm button instead):
  Quote / On Hold (details pack), In Progress (risk assessment), and **Complete**
  (requires a completion **After** photo — the RA's "Before" work-area shot no
  longer counts — a completion note ≥ `MIN_COMPLETE_NOTE` chars, and the
  customer's signature, for EVERY engineer not just Story Mode). Enforced client-
  side (engineer-job.html `outcomeMissing`, checks `photos.some(stage==="After")`)
  AND server-side (sla.js `completionMissing` via `jobPhotoCount(env,id,"After")`,
  non-admins only — admins can still override). **Per-job RA + signature gates
  (Aug 2026):** each job carries `requiresRA` + `requiresSignature` +
  `requiresPhoto` + `requiresNote` — default OFF for PROJECTS (P-numbered site /
  projects client), ON otherwise; an explicit value wins, preserved across
  re-saves; settable on **add-job.html** ("On-site requirements" — four tick boxes
  that auto-default off when a Project site is picked). A project job can be
  completed with NOTHING; everything else needs RA + note + photo + signature.
  **Projects also have NO priority level and NO SLA at all, for every user:** the
  worker stores `priority:""` + `targetAt:null` for project jobs (create + patch),
  and the office views hide the fields for old jobs too — job-view.html
  (`#colPriority` hidden, SLA badge hidden, label→"Status"), sla-main.html
  (`isProjectJob` → blank priority cell + empty `slaBadge`) and sla-jobedit.js
  (`#mljePriorityWrap` hidden). A blank priority never trips the P1 "Urgent" flag.
  **A job's reference is NEVER the internal UUID.** When no reference is typed,
  createOrUpdateJobFromPayload + patchJob default `helpdeskRef` to a CLEAR name:
  a **project** job → its project number (site code, e.g. "P0002"); **every other
  job → the SITE NAME** (else site code). Both heal an old UUID-defaulted ref the
  same way; an explicitly typed reference always wins. (Existing UUID-ref jobs
  were one-off backfilled to the site name / P-number.) **Project jobs also use a SLIM status set** —
  Scheduled · Travelling · In Progress · Complete — everywhere (engineer-job grid,
  job-view chips, sla-jobedit + sla-main dropdowns; On Hold/Quote/Order/custom
  categories are dropped for projects, the job's current status always included).
  When `requiresRA` is false the engineer page treats the RA as done
  (no lock — `raRequired()` → `raDone=true`); the completion **note**,
  **photo** (After) and **signature** checks are each skipped when the matching
  flag is false — both client (engineer-job.html
  `noteRequired()`/`photoRequired()`/`sigRequired()` in `outcomeMissing`) AND
  server (sla.js `noteRequiredFor`/`photoRequiredFor`/`signatureRequiredFor` in
  `completionMissing`/`quoteMissing`). `jobIsProject` = `/^p\d/` siteCode or
  projects storeType/client. patchJob accepts all four flags so the office can flip
  them later. The field app
  **defaults the photo
  stage to "After" once the RA is done** (In Progress/During is rarely used), so the
  completion photo lands in the right tab. **Admins can recategorise a photo's
  stage** (Before/During/After) from the photo lightbox — stored as a
  `job.photoStages` override (no R2 rewrite); GET /files applies it, POST
  `/sla/jobs/{id}/photo-stage` sets it (SLA-admin only). **RA override:**
  a discreet `#raSkipBtn` ("skip") in the RA panel shown **only to FullAccess**
  (`isFullAccess()`, not SLAAdmin) starts the job without the assessment —
  records `riskAssessment.skipped` with their name; the job view shows "⚠️ Skipped
  (Full-Access override)". Also: a small "👤 You" button lives in the sla-main.html
  header (you.html has no dedicated tile/sidebar item). Cross-job guard:
  moving a job to **Travelling / In Progress / Complete** is blocked while ANOTHER
  of the engineer's jobs is unfinished (`jobBlockReason`: still In Progress/
  Travelling, or On Hold/Quote without its pack) — it alerts naming that job and
  redirects straight into it to finish first.
  **"✏️ Edit details" (the office job editor on job-view) is office-admin only**:
  gated `isOfficeAdmin() && !isFieldUser()` — a FIELD engineer never gets it even
  if they hold an SLAAdmin grant (it's an office control). isFieldUser reads
  mostlaneStaffType / perms.StaffType.
  **Job photo thumbnails (Aug 2026 — fixes slow/blank previews in engineer-job.html):**
  the engineer photo grid used to paint each tile with the FULL-RES `publicURL` as a
  CSS background — no lazy-load, so every photo downloaded at once and previews were
  slow or blank (they only appeared once tapped = cached). Now mirrors the site-photo
  pattern: **POST /sla/jobs/{id}/files** accepts a client-shrunk `thumb` form field →
  stored as `<key>.thumb`; **GET /sla/jobs/{id}/files** returns `key` + a signed
  `thumb` URL (via `/sla/site/thumb`, which already accepts `jobs/` keys and edge-
  caches) + `hasThumb`. engineer-job.html `uploadPhotos` generates a 400px JPEG thumb
  (`shrinkImage`) alongside each photo; `drawPhotos` renders `<img loading="lazy"
  decoding="async" src="thumb||publicURL">` (full-res only opens in the lightbox on
  tap) with a shimmer `.pend` placeholder + a one-shot error fallback to full-res;
  `backfillThumbs()` self-heals older photos with no thumb (fetch→shrink→POST
  /site/thumb, 2 lanes) — normally a no-op since new uploads carry their thumb.
  (job-view.html office view still uses full-res; same treatment could be applied there.)
  **Job DOCUMENTS (PDFs etc.) — attached to a JOB ONLY, not the site (Sep 2026):**
  a "📎 Documents on this job" box in the Engineer's-notes card on **job-view.html**
  (office) lets you attach PDFs/docs to the job. Stored at R2 **`jobs/<id>/docs/`**
  (deliberately NOT the `sitedocs/` prefix and NEVER injected into `/sla/site/docs`,
  so they don't surface against the site). Endpoints in sla.js: **POST /sla/jobs/{id}/docs**
  (multipart file+filename?+label?, any session), **GET /sla/jobs/{id}/docs** (list with
  signed URLs), **DELETE /sla/jobs/{id}/docs?key=** (Full Access; key must be under
  `jobs/<id>/docs/`). Served inline+CORS through the existing signed **/sla/site/doc**
  route (which already streams `jobs/` keys), opened in **docviewer.js**. job-view calls
  these on MOSTLANE_API via `mApi` (the page still loads over the legacy SLA host).
  **The ENGINEER sees them too (read-only):** engineer-job.html renders a
  "📎 Documents on this job" card (shown only when docs exist) for EVERY job type —
  vital on pump/EM/PAT/firestop/elec jobs where the standard notes/photo card is
  replaced, so the office-attached PDF is otherwise invisible. It lists each doc as a
  tap-to-open link (opens the signed URL in a new tab) via `loadJobDocs()`, reaching
  `/sla/jobs/{id}/docs` through the bridged `SLA_API` host (`jfetch`).
  **Signature capture is LOCAL-FIRST (never lost on no signal / navigation):**
  saveSignature writes the drawn PNG to localStorage `mlSig:<jobId>` (pending)
  BEFORE the upload, sets job.signature so the Complete gate is satisfied at once,
  then uploads in the background (`flushSignature`, retries on failure + on the
  `online` event, deduped server-side by opId). On load, if the server job has no
  signature but the device does, it's restored + re-flushed — so a signature taken
  offline survives the "finish previous job" bounce and a reload. Server clears
  the local copy once it has it.
  **NB there are TWO job pages:** `job-view.html` = the OFFICE/admin view (opened
  from sla-main / scheduler / site-folder / activity-log); **`engineer-job.html`
  = the FIELD ENGINEER page** (opened from route.html / engineer-jobs.html /
  inbox.html — the field app). The three behaviours above (office-only "✏️ Edit
  details (office)" gate `isOfficeAdmin() && !isFieldUser()`; the Full-Access RA
  skip `#raSkipBtn` in the RA modal, shown via `isFullAccess()` only; and
  local-first signatures `mlSig:<jobId>` with background `flushSig` retry) exist
  in **BOTH** pages — fix engineer-job.html too, it's the one engineers actually
  use. engineer-job.html's RA is a modal opened by the amber "Open risk
  assessment →" lock banner; the skip is a discreet dashed button at its foot.
  **Same-site jobs run TOGETHER (10 Sep 2026 — Jamie: "why are David's jobs not
  changing colour in the scheduler like Connor's").** Diagnosis: no bug in the
  scheduler — it colours a block from the server status, and David's taps were
  arriving late: with three/four job numbers at ONE store the cross-job guard let
  him start only the first, so the others sat amber all visit and were closed as
  paperwork in a burst at the end (Sandown: 3 jobs "done" 08:58–09:02). Now
  `findBlockingJob(env,tid,user,exceptId,exceptJob)` (exported) skips an active
  (Travelling/In Progress) job at the SAME SITE as the one being started —
  `sameSiteJob(a,b)` = numeric store code (0125 = 125) else the normalised site
  name; a pending on-hold / safety flag there still blocks. job-view.html's
  client copy (`findBlockingJob(id,user,job)` + `sameSiteAs`) mirrors it. NB
  timesheets' `trackJobTime` still keeps ONE open segment per engineer — starting
  the second same-site job closes the first's segment, so on-site time is split
  between the jobs, never double-counted. Test `node worker/tools/test-same-site.mjs`.
  NB this exemption was reverted and then RESTORED the same afternoon — Jamie's
  final word: "the same site works to run together is fine". Keep it. The
  underlying finding stands separately: David was completing jobs
  retrospectively in a burst rather than as the day goes on, which is a
  behaviour matter, not a portal one.
  **Stacked queue + same site (10 Sep 2026, Jamie: "when we use hide-job-until-
  previous-job-is-complete, if the next job to appear happens to be the same site
  as the one after too, they should both appear").** `hasEarlierOpenJob` (the
  `afterPrev` release rule) now IGNORES an earlier open job at the SAME site
  (`sameSiteJob`), so when the queue reveals a job, every queued job at that store
  appears with it (chains through consecutive same-site jobs); a queued job at a
  different store still waits until the earlier store's jobs are all finished, and
  a same-site job behind a job that is itself still hidden stays hidden.
  `releaseVisibleNow` is exported for the test (7 afterPrev cases). Editor text
  `sla-jobedit.js?v=33`; help guide + the 🙈 line updated.
  **Live refresh on sla-scheduler.html + sla-main.html:** neither page ever
  re-fetched on its own (only after an edit/drag), so colours froze at page-open
  for EVERY engineer. Both now re-fetch every 60 s while visible (+ on becoming
  visible; `window.mlLiveRefresh()` runs one), skipped while a drag, any
  `.modal-backdrop`, the shared editor (`#mljeBack.show`), a focused text box or a
  bulk selection is live so nothing is pulled from under the user. sla-main's
  `loadJobs(quiet)` keeps the status bar + photo-flag cache on a quiet refresh.
  `sites.js` (get/add/update-site, customers, street-images, auto geofence
  push to SiteLog), `sitelog.js` (HMAC launch + admin proxy), `office.js`
  (clock segments; edits keep originals struck-through; /office/my,
  /office/timesheet), `email.js` lib (Resend templates).
  **Forgot-to-clock-out → finish SUGGESTED from last activity (21 Dec 2026, Jamie):**
  `autoCloseOverdue` (the lazy 19:00 auto-stop) no longer parks an un-stopped office
  timer bluntly at 19:00. It now sets the finish to the person's **last genuine
  activity in the portal that day** (`lastActivityISO` = `MAX(at)` over `audit_log`
  — page views [method 'VIEW'] + state-changing actions, both stamped
  `new Date().toISOString()`; a background poll from a left-open tab is NOT logged, so
  it never inflates it), capped at the 19:00/23:59 cutoff, and leaves the segment
  **AWAITING CONFIRMATION** (`edited_out` stays NULL, `edited_by='auto-stop'`). Falls
  back to the cutoff (flagged "please set your finish") when there's no activity after
  clock-in. `pendingAutoStop` returns `suggestHM`/`clockInHM`/`source` (activity|cutoff);
  **main.html's office-clock bar** now renders a confirm card (pre-filled `<input
  type=time step=60>` + "Confirm finish" → the existing POST /office/confirm-finish,
  which writes `edited_out`) ABOVE the normal Start/Stop controls — this is Jamie's
  "suggest, they confirm" choice (NOT automatic; the confirm step is the pay safeguard).
  Everything downstream (My Hours, the admin timesheet, the Monday email) reads the
  effective time, so the corrected finish flows through automatically. **Real-data
  caveat:** last-portal-activity is a good proxy for staff who work in the portal
  (Tanya/Joanna) but can read HOURS early for someone who works mostly off-portal in the
  afternoon (Chloe — confirmed finish ~16:30, last portal action often 11:49–15:30), so
  their suggestion usually needs adjusting; a possible future upgrade is to suggest the
  LATER of last-activity and the person's usual recent finish. Index
  `idx_audit_user_at` on `audit_log(tenant_id,username,at)` added (ensureAuditCols +
  created live) so the lookup + the activity-log viewer don't table-scan. HTML change is
  network-first (no `?v=`/SW bump).
  **Approved leave shows on the office clock (Aug 2026):** a holiday used to
  read as a BLANK day on "My Hours" (office-my-hours.html) — as if the person
  never clocked in — and the week came up short. `weekDetail()` now overlays
  `approvedLeaveInRange()` (the same holidays.js helper the engineer timesheet
  and SLA scheduler use), so each day may carry
  `holiday:{type,half,seconds,paid}`. A full day is **8h** (`LEAVE_DAY_SECONDS`),
  a half day 4h; **Unpaid leave marks the day but is worth 0h** (`isPaidLeave`).
  `weekTotal` deliberately stays CLOCKED-only so existing consumers don't change
  meaning — the new **`holidayTotal`** and **`paidTotal`** carry the leave, and
  My Hours shows `paidTotal` with a "Nh clocked + Nh leave" split underneath.
  Applies to /office/my, /office/user-week AND the office master timesheet
  **/office/timesheet** (office-timesheet.html, 18 Aug): each user row carries
  `holidays`/`holidayTotal`/`paidTotal`, a leave day renders as a green cell with
  🌴, the Total column shows the paid figure with a "20h 0m + 12h 0m leave" split,
  and the CSV's day columns match the screen plus explicit Clocked / Leave /
  Total-paid columns. Someone signed off ALL week has no clock rows at all, so
  the leave pass calls `ensure()` to give them a line rather than letting them
  vanish — but only for OfficeClock holders (`officeUsers` set), or a field
  engineer's holiday would appear on the office sheet. The per-person ✏️ Edit
  modal shows the leave too. NB `hm(0)` renders "–", so the split line omits the
  clocked half when nothing was clocked ("40h 0m leave", not "–  + 40h 0m").
- **Total cost of a job to us** (job-view.html "💷 Total cost to us" card,
  **money = Full Access or office staff only** — `canSeeMoney`, Sep 2026; was
  FullAccess|SLAAdmin): **GET /costing/job-full-cost?jobId=**
  (costing.js) sums **labour on-site** (job_time_segments for the job → per-engineer
  minutes × hourly rate from `ratesMap`; a day rate ÷8; 14h runaway clamp) +
  **travel labour** (one round trip HQ→site→HQ per engineer per distinct day worked,
  driving time = miles ÷ 30mph × rate) + **fuel** (those round-trip miles × a FIXED
  **£0.50/mile**) + **materials** (priced POs; unpriced POs are FLAGGED, never counted
  as £0). Round-trip miles come from the `site_miles` register first (already a
  round-trip figure), else a HQ `PO15 5RQ` → site-postcode geocode (postcodes.io) ×
  1.25 × 2. Returns per-engineer breakdown + `unpricedPOs`/`missingRate`/`hasSegments`
  flags; the card shows the headline total + labour/travel/fuel/materials rows and an
  amber "N POs raised but not yet priced — total will rise" note. Nothing stored.
  The PO-numbers card below it (clickable → filtered PO board) is separate.
- **Per-job PO materials cost** (job-view.html "🧾 Materials — purchase orders"
  card, **office/admin only** — FullAccess|SLAAdmin; shows each PO's **number**,
  clickable → `po-office.html?search=<po>`, + an "Open all N POs → `?job_id=`" link):
  reads live from the PO
  system via **GET /costing/job-pos?jobId=** (costing.js `jobPoRows`), which sums
  `po_log.cost_ex_vat` for rows with matching **`job_id`** (the stable key the PO
  worker stamps from a job's "Raise PO" link — `#mlpo` payload). Returns total +
  materials/subcontractor split (`cost_category`, `trade`) + unpriced count + the
  PO list; updates automatically as each PO is priced (nothing stored on the job).
  Net figure = `cost_ex_vat` (VAT reclaimable); `cost_ex_vat IS NULL` = raised
  but not yet priced (counted as unpriced, NOT zero); `cost_category` NULL →
  materials. **SCHEMA NOTE:** the PO worker adds `job_id`/`job_ref` to `po_log`,
  but as of this write those columns are **not yet live** on the `mostlane-po` D1
  — SQLite fails a whole SELECT on an unknown column, so `jobPoRows` (which filters
  on `job_id`) degrades to `[]` until the column exists, then lights up on its own;
  and `poRows` (the site rollup) must NEVER reference job_id/job_ref (it doesn't
  need them) or it would silently zero ALL PO spend. Match on `job_id` only, never
  `job_ref` (display-only, reusable).
- `costing.js` — **Master site register + labour ledger + job costing +
  project valuations** (see the dedicated "Job costing & SiteLog↔Portal
  integration" section below). Routes: /sites/register(+/add,/update,/merge,
  /unmerge,/ignore,/candidates,/push-candidates), /ledger/scan,/ledger/day,
  /ledger/scans, /costing/summary, /costing/prefs, /costing/reconcile-sitelog,
  /costing/eng-aliases,/eng-alias(+/delete), /costing/po-engineers,
  /costing/fin(+/valuation,+/valuation/delete), /exceptions.
- `timesheets.js` (**added 17 Jul**) — engineer weekly timesheets at **/ts/***
  (+ `lib/pdf.js`, a dependency-free PDF writer — base-14 Helvetica, WinAnsi,
  no PDFShift/external API). Engineers enter start/finish + job(s) per day
  (page: **engineer-timesheet.html**, tile "⏱️ My Timesheet", NEW permission
  **EngTimesheet**); admin (**timesheets-admin.html**, tile "🧾 Engineer
  Timesheets", existing TimesheetAdmin|FullAccess perm) sees everyone's week.
  EVERYTHING AUTOSAVES (Jamie's rule: no manual save buttons on any timesheet
  page) — debounced ~1s, instant on taps, 8s retry loop, keepalive flush on
  pagehide, flush before week-nav/modal close; status text shows Saved ✓.
  Per-user deduction switches (app_config `engts:cfg:<tid>` — no schema churn):
  **Disputes (27 Oct 2026):** an engineer can tick "🥪 I didn't get a lunch break today" (`day.noLunch` +
  `noLunchReason` → no lunch deduction) and, when they type times over the ones their day recorded, give a reason
  (`day.timeReason`). Office sees 🥪✗ / ✏️ in the Engineer Timesheets grid (amber cell + "⚑ N to review" chip; the
  ✏️ = saved start/finish ≥5 min off jobTimeAuto, `perDay.where.timesChanged`) and in the ✎ modal, where unticking
  No lunch puts the deduction back. Home for travel/"where"/drive-home = the PROFILE home first (Users Admin); the
  timesheet-settings home postcode (PO15 5RQ for most) is only a fallback and stays what door-to-door MILEAGE uses.
  **commute** (since 27 Oct 2026 = the ACTUAL drive home→first site and last site→home, each capped at
  commuteMins/30 — a 20-min drive costs 20 min; worked out in `applyAutoMileage` as `day._commute {am,pm}`
  [Google no-traffic from the home postcode, else straight-line], used by `dayCalc`; unknown route = full 30;
  the engineer page gets `commuteByDate` from /ts/my + save and shows "−Xm + −Ym travel"; NB /ts/day's popup
  summary still uses the flat 30 — no route there),
  **lunch** (30 min on days ≥ 6 h), **mileage** allowed, rate (£/hour or /day),
  pence-per-mile, home postcode, next invoice number; defaults + the invoice
  "To" company block editable in the admin ⚙️ Settings modal. Tables (live in
  D1 + schema.sql): **eng_timesheets** (PK tid/week/username, data JSON) and
  **eng_invoices** (UNIQUE per user+number and per user+week). Self-employed
  (users.employment_type ~ "Self Employed"): invoice card on their page —
  set-once **starting invoice number** (POST /ts/invoice/next; numbers then
  count up: next = max(existing)+1, so deleting the newest frees its number),
  **POST /ts/invoice** re-saves the week, computes totals server-side, builds
  the PDF, stores R2 `invoices/<tid>/<user>/INV-<n>-<week>.pdf`, and LOCKS the
  week (saves 409 until admin deletes the invoice via /ts/invoice/delete).
  Retrieval: GET /ts/invoices (own; admin ?u=all), signed URLs → **GET
  /ts/invoice-file** (PUBLIC_ROUTES, sig-verified). **GET /ts/jobs?q=** feeds
  the jobs-box suggestion chips: open sla_jobs refs + portal/PO_DB sites BY
  NAME with or without a job number (engineers are "on" places — a name-only
  match inserts the site name, commas softened to " – " so the
  comma-separated box doesn't split it); the page also merges
  compliance-store names into the jobs chips client-side. PO_DB suggestions
  come from TWO discoveries: the PO sites table AND site names harvested off
  the PO rows themselves (poOrderDiscover/poOrderSiteNames: po/purchase/order
  table, columnar `site` col or JSON rows, last 800 rows deduped, 5-min
  isolate cache) — plenty of PO sites exist ONLY as text on POs (e.g.
  "Lakeside Surgery, Verwood"); /ts/po-status reports both discoveries.
  **Job-status time capture (20 Jul)**: sla.js status changes call
  timesheets.js trackJobTime (both PATCH paths, ctx.waitUntil): Travelling/
  In Progress by an ASSIGNED engineer opens a row in **job_time_segments**
  (closing their open segment on any other job); every other status closes
  it; office edits never track. GET /ts/my returns `auto` (per-London-day
  window + jobs incl. site/postcode); engineer page fills ONLY empty fields
  from it (green "⏱ From your jobs" line, job pills + preset mileage added,
  persisted via autosave); /ts/admin/overview overlays the same so admin
  sees captured days even if the engineer never opens the page. Segments
  left open on a previous day are lazily closed (~19:00 UK or start+1h).
  RESOLVED 18 Jul: the original "PO sites don't suggest" saga was a WRONG
  BINDING — Jamie had PO_DB pointed at the `mostlane` (portal) D1, so
  discovery kept "working" against the portal (the tables[] list in the
  status line is how it was caught — it showed eng_timesheets etc.). Correct
  binding = database `mostlane-po`. That DB has NO recognisable sites table —
  its site names live ONLY on the PO rows (orderSites discovery), which the
  status line reports as healthy (green, "site names on the PO records"). The admin
  Settings column for the mileage switch is labelled **"Fuel (mileage)"** —
  that's Jamie's word for it. **PO sites (17 Jul)**: portal→PO site sync is
  add-only, so sites created inside the PO system never reach the portal —
  /ts/sites + /ts/jobs therefore ALSO read the PO system's own D1 via an
  OPTIONAL **PO_DB binding** (dashboard → mostlane-api → Bindings → D1 →
  variable `PO_DB` → database `mostlane-po`). The PO schema isn't in this
  repo, so timesheets.js **discovers** the site storage at runtime
  (sqlite_master + PRAGMA + row sampling; recognises THREE shapes: columnar
  site tables, per-row JSON objects in a data/value column, and KV-style
  blob = one JSON array of sites; field aliases siteName/postcode/jobNumber
  etc.; cached per isolate; fails soft to portal-only when unbound).
  **GET /ts/po-status** (admin) reports bound + discovered mode/table +
  sample sites — and when nothing was recognised, every PO table + its
  columns. The admin Settings modal renders this as a plain-English status
  line (old worker build / missing binding / unrecognised schema / OK) —
  FIRST place to look when "PO sites don't suggest". **Compliance stores
  (17 Jul)**: what Jamie ALSO calls "PO sites" are the store lists on the
  `mostlane-pos` KV worker (Retail/ELS/ELS Private/Cobra/Wenzels,
  spreadsheet-shaped records). engineer-timesheet.html fetches its PUBLIC
  CORS'd GET /Compliance/combined BROWSER-SIDE (workers.dev is 1042-blocked
  server-side), heuristic-maps name/postcode (postcode regex over values
  covers address-embedded ones), caches 15 min in sessionStorage, and merges
  into the site picker alongside portal + PO_DB sites. **Mileage (reworked
  18 Jul)**: per-site ROUND-TRIP miles live in the **site_miles** table
  (self-migrating; key = normalised site name) — the register the admin edits
  via "🗺️ Site mileage" on timesheets-admin (autosaving rows, ➕ add one-offs,
  "⚡ Work out missing" loops POST /ts/miles/autofill 25-at-a-time estimating
  from defaults.basePostcode, default **PO15 5RQ**, via postcodes.io
  haversine × 1.25 × 2 — an ESTIMATE, always editable). /ts/sites suggestions
  carry `miles`; picking a site auto-fills the engineer's miles box (GET
  /ts/miles?name= is the single lookup; 🧮 falls back to a base→postcode
  estimate — home postcode no longer used). **10-mile radius rule**: per-user
  `radius` tick (+ defaults radiusMiles 10) — first/last N mi of each day
  unpaid: claimed = max(0, dayMiles − 2N) per day, shown on the engineer page
  and itemised on the invoice PDF ("66 mi − 28 mi (first/last 10 mi/day) =
  38 mi @ 45p"). No new worker secrets needed (filesign reuses
  PORTAL_BRIDGE_SECRET). Activity-log FRIENDLY entries added.
- `vancheck.js` — weekly van checks (replaces the old Jotform walkaround):
  driver form (mileage + photo slots → R2 vancheck/…), /vancheck/week admin
  grid, badges. Settings (van-checks.html ⚙, FullAccess) = due day/time +
  editable **checklist** (OK/Defect), **equipment** (Present/Missing, opt-in —
  empty by default; a missing item counts as an issue) and **photo slots**; all
  three ride in the app_config `vancheck:settings` JSON and are returned by
  /vancheck/config + /vancheck/settings. van-check.html shows the equipment
  section only when items exist and merges its answers into the same answers map.
  **"Alert if" rules + notifications:** checklist/equipment items carry an
  optional `{alert:true, alertOn:"defect"|"missing"}`; `vancheck:settings` +
  `handover:template:<tid>` also hold `alertUsers` (recipient usernames). The
  template editors (van-check settings + handover template on van-checks.html)
  are **structured rows** — label · ☑ Alert if · answer select — plus a recipient
  picker (shared helpers). On submit, `evalAlerts(answers, tpl)` (exported from
  vancheck.js, used by both van-check + handover submit) returns fired alerts
  `[{id,label,answer}]`, **stored on the record** (items.alerts) and **pushed** to
  alertUsers (sendToUser). A fired alert shows a ⚠ pill on the admin grid + the
  vehicle Checks history + an alert banner in the detail. vehicle-checks.html adds
  an **⚠ Issues** panel (every defect/missing across checks+handovers, alerts
  highlighted, alerts-only toggle) + a **🔎 By question** filter (pick any item →
  every answer over time: driver · date · answer). /fleet/vehicle-checks +
  /fleet/handovers return `alerts`. **/vancheck/skip** (admin skips a driver's week → writes a
  "skipped" row into vehicle_checks with items.skipped/skippedBy, shows in the
  Vehicles weekly grid) + **/vancheck/unskip**. Attention gate honours
  vehicle-check suppression. **/vancheck/remind-now** (admin: Vehicles|
  FullAccess) fires this week's reminder to all still-outstanding drivers on
  demand (no time-gate/dedupe) — "🔔 Remind now" button on van-checks.html;
  shares `remindDrivers()` with the cron. `sendWeeklyReminders` is the cron path.
  **Per-driver on/off + global pause (Aug 2026 — sending controls):** an admin
  controls WHO is in the weekly cycle without touching the notification centre.
  A **per-driver opt-out** list lives in app_config **`vancheck:optout:<tid>`**
  (JSON array of usernames); `getOptedOut(env,tid)` returns the Set. A driver
  switched **Off** is dropped from `remindDrivers` (no cron/Remind-now push), from
  `/vancheck/attention` (`mineDue`=false, and excluded from admin `missing`), and
  shown "Off — not required" on the weekly grid — but can still submit a check.
  **POST /vancheck/driver-toggle** `{username, enabled}` (Vehicles|FullAccess)
  adds/removes them; **GET /vancheck/week** now returns `enabled` per row +
  `globallyPaused`. The **global "bypass"** (mute reminders for EVERYONE) is the
  vehicle-check suppression rule with no user/key — surfaced on van-checks.html as
  a banner (⏸ Pause all / ▶ Resume) via **POST /vancheck/pause-all** `{paused}`
  (`isGloballyPaused(rules)` detects it; add/remove through lib/suppress
  getRules/saveRules), so the blunt on/off is controllable in one place instead of
  buried in the notification centre. Front-end: van-checks.html grid has an
  On✓/Off toggle column + the pause banner.
  **Request a van check for ONE vehicle (Aug 2026):** a **🧷 Request check** button
  on each vehicle card + deep-dive in **vehicles.html** (shown when the van has a
  driver) opens a modal — driver name, **Complete-by deadline preset to the normal
  weekly deadline** (`nextVanDeadline` from GET /vancheck/settings dueDow/dueTime),
  and an **"Allow snooze" tickbox** — then POSTs **/vancheck/request** `{reg, dueAt,
  snooze}` (Vehicles|FullAccess). Use case: a driver did a check on a fleet/pool van
  but their OWN van's weekly check is still outstanding. It reuses the existing
  **custom_van_checks** flow (extended with `due_at` + `snooze` columns): resolves
  the reg's assigned driver, creates a pending check with the STANDARD checklist
  from settings, and pushes them (`/van-check.html?custom=<id>`; the normal submit
  path marks it done). **/vancheck/attention now returns `customChecks[]`** (each
  pending request's `{id,reg,dueAt,overdue,snooze}`), and **main.html's attention
  gate** renders one note per request with that deadline — snoozeable up to 2h
  before the deadline when `snooze` is on, or **non-snoozable (`maxSnooze:0`)** when
  the tickbox was cleared. custom-get serves the check's `due_at` as its deadline.
  **The card won't re-request while one is pending:** `/fleet/vehicles` returns
  **`vanCheckRequested`** per reg (a `DISTINCT reg` scan of `custom_van_checks`
  status='pending'), so the button renders **"✓ Check requested" (disabled)**
  instead of 🧷 Request check; it flips back only once the driver COMPLETES the
  check (status→done clears the pending flag on the next load). The button also
  flips immediately client-side after a successful request (sets the FLEET row +
  renderFleet).
  **Pool/tipper checks DON'T satisfy the weekly assigned-van check (Aug 2026):**
  a driver who did a check on a POOL vehicle (a tipper — not their assigned van)
  used to have it counted as their weekly check (the weekly row is keyed by
  (username, week) regardless of reg). Now **/vancheck/submit stores a check on a
  non-assigned reg under a distinct key** `week = "pool:<mondayWeek>:<REG>"`, so
  the weekly grid + `mineDue` keep showing the driver's OWN van as outstanding
  until they check IT (or it's skipped). The engineer form (**van-check.html**)
  makes **Vehicle a `<select>`** — their assigned van (default) + any shared/pool
  tipper (`/vancheck/config` returns **`poolVehicles`** = vehicles.pool=1), **no
  free text**. **Pool-van request → engineer picker:** on an unassigned/pool van
  the vehicles.html "Request check" modal shows a **"Request from which engineer?"**
  dropdown and **/vancheck/request accepts an explicit `username`** (else it
  resolves the reg's assigned driver). **Home hub count includes requests:**
  /vancheck/week returns **`customPending[]`** (pending requests, incl. pool-van
  ones) and the hub Van-checks widget + KPI fold them into the outstanding total,
  deduped against drivers already weekly-outstanding.
- `fleet.js` — the whole Vehicles/Fleet backend (gate: FullAccess|Vehicles).
  See the **Fleet / Vehicles** section below for the endpoint list.
- `hrdocs.js` — staff personal + company documents (R2, signed URLs);
  front-end my-documents.html.
- `staffrecords.js` — **Employee records (HR): qualifications/tickets,
  insurances, driving licences + licence (DVLA) checks, WITH expiry tracking
  + reminders (Sep 2026)**. ONE self-migrating table **staff_records**
  (tenant/id/username/kind/title/number/issuer/issued/expires/data JSON/doc_key;
  kind ∈ qualification|insurance|licence|licence_check; kind-specific extras ride
  in `data`). One optional document per record in R2 `staffrec/<tid>/<user>/<id>/`,
  served via signed **GET /hr/record-file** (PUBLIC_ROUTES, sig-verified).
  `statusOf(expires)` → expired | expiring (≤30d) | valid | none. Routes (mounted
  `/hr/`): **GET /hr/records?user=** (a person's records; non-admins forced to
  their OWN — the read-only self-view), **GET /hr/overview** (per-person counts
  for the list), **GET /hr/attention** (expiring/expired across everyone — home
  hub + cron), **POST /hr/record** (create/update, multipart, file optional),
  **POST /hr/record/delete**. Manage gate = **FullAccess|StaffRecords** (new
  PERMISSION_KEY + USER_AREAS `staffrecords`); any session may read its own.
  Cron **`sweepStaffRecordReminders`** (index.js daily block, self-gates ~08:00
  London, deduped per day in app_config `staffrec:reminded:<tid>`) pushes
  FullAccess|StaffRecords a glanceable "N expired · N expiring" summary.
  **Kill switch (6 Nov 2026, Jamie "turn off the 8am records-need-updating alert"):**
  app_config **`staffrec:reminders:<tid>` = "off"** makes `sweepStaffRecordReminders`
  return early (no push); set it live (`staffrec:reminders:1`="off"). Remove the row
  or set any other value to re-enable. Front-end
  **employees.html** (👷 Employees tile + sidebar "Time & HR", StaffRecords|
  FullAccess): staff list with expiring/expired chips → per-person view with the
  four sections, add/edit/delete records, expiry badges, doc view (docviewer).
  A field/office employee sees their OWN records read-only on **my-documents.html**
  - **Required documents — per-person ✓/✗ pills (Sep 2026, Jamie: "pills and clear
    tick or cross if each item is held… set what is needed for them so I don't have
    a cross for a document that employee does not need to hold").** Config in
    app_config **`staff:reqs:<tid>`** = `{ items:[{id,kind,title,scope}],
    byUser:{ "<username>":{on:[id],off:[id]} } }`. `scope` = **all** | **field**
    (staffType≠office) | **office** | **none** (only where assigned via `on`). A
    person's per-user `on`/`off` always wins over the scope default (`off` wins over
    `on`). Helpers (exported for the test): **`requiredForUser(cfg,username,staffType)`**
    → the items that apply to them; **`reqStatus(item,recs)`** matches their records
    (same `kind`, normalised title equal or contains-either-way; best-of by
    valid/none>expiring>expired, furthest expiry) → **held** (in date incl. no-expiry)
    | **expiring** | **expired** | **missing**. **GET /hr/overview** now returns
    `required:[{id,kind,title,status,expires}]` + `staffType` per row + `hasRequirements`;
    **GET /hr/records** (admin) also returns `requirements`/`reqCatalogue`/`reqOver`/
    `reqStaffType` for the person editor. **GET/POST /hr/requirements** (office):
    POST takes `{items:[…]}` (replace the catalogue, prunes dangling per-user refs),
    `{addItem:{kind,title,scope,assignTo}}` (add one + assign to a person), and
    `{user, over:{on,off}}` (merge one person's overrides). Front-end
    **employees.html** Staff list renders **one pill per required item** (green ✓ /
    amber ⏳ / red ✗), a grey records count, and a red/amber left stripe
    (`.emp.attn`/`.warn`) when something's outstanding; a person with no requirements
    shows "no requirements set". **⚙ Required documents** button (Staff header) →
    tenant catalogue modal (title · type · who it applies to); the person view's
    **📋 Required documents** card ticks items on/off for that individual and adds
    one-offs. A cross NEVER shows for a document a person isn't required to hold.
    Nothing seeded — the office builds the catalogue once. Test
    `node worker/tools/test-staff-required.mjs` (17 cases).
  ("📋 My qualifications, licences & insurances" card). Home-hub widget + overview
  KPI (`staffrecords` area).
  - **Subcontractors (non-portal people) — bidirectionally linked to the PO
    system (Sep 2026):** table **staff_subcontractors** (main D1; keyed by
    `name_key` = normalised name, matching the PO `subcontractors` table which is
    name-unique). Records attach to a subcontractor via `staff_records.username =
    "sub:"+name_key`. **GET /hr/subcontractors** MERGES local subs with the PO
    system's (`env.PO_DB.subcontractors`) — so a sub added in the PO system
    auto-appears here (`inPO`/`local` flags), and **POST /hr/subcontractor**
    (name/trade/contact/phone/email) upserts locally AND pushes to PO
    (`INSERT … ON CONFLICT set active=1`); **POST /hr/subcontractor/delete**
    deactivates in both. All PO calls fail soft when PO_DB is unbound. A PO-only
    sub is materialised locally (POST /hr/subcontractor) the first time a record
    is attached. employees.html has **Staff / Subcontractors / Licence checks**
    tabs.
  - **Monthly driver licence checks (proof register):** **GET /hr/driver-checks**
    = every active user with `vehicle_assigned` set, their latest `licence_check`,
    and a **done|due** status (done = a check logged in the current calendar
    month). The licence-check add form defaults **Checked on = today, Next due =
    +1 month**. Drivers due this month are folded into **/hr/attention** (`driverChecksDue`),
    the home-hub card, and the daily cron summary. The employees.html "Licence
    checks" tab lists each driver with a one-tap **Log check** (attach the DVLA
    result as proof). _headers + SW `mostlane-v115`+.
  - **NI numbers (office only, Oct 2026):** each employee's National Insurance
    number is stored in app_config **`staff:ni:<tid>`** = `{username: "AB123456C"}`
    — DELIBERATELY NOT on `users.profile`, so it never rides in `shapeUser` /
    `/auth/me` / `/users` and an employee can NEVER see their own NI through the
    portal (the `/hr/records` SELF-view omits it). Only the admin-gated HR routes
    expose it: `getNiMap`/`setNi` (staffrecords.js), **POST /hr/ni**
    `{username, ni}` (FullAccess|StaffRecords — uppercases, strips spaces, 13
    chars), `/hr/records` admin branch returns `ni`, and `computeDriverChecks`
    attaches `ni` per driver so **/hr/driver-checks** carries it. employees.html:
    an NI field + Save + ⧉ Copy on the person view (office only), and a 🆔 NI +
    ⧉ Copy button on every Licence-checks row (or "🆔 No NI" when unset) so the
    office copies it straight into the DVLA check. Shared `copyText` helper with a
    hidden-textarea fallback.
  - **DVLA-check trio — NI + licence number + postcode, each copyable (Oct 2026):**
    the three details a DVLA check needs are surfaced together, each with its own
    ⧉ copy button, on the Licence-checks row AND the person view (office only).
    **Driving licence number** = the latest `licence` record's `number` (field 5;
    `computeDriverChecks` returns `licenceNumber`, read-only — comes from the
    record). **Postcode** = app_config **`staff:postcode:<tid>`** (`getPostcodeMap`/
    `setPostcode`), editable; **defaults to the person's `profile.homePostcode`**
    when not explicitly set (`homePostcodeOf`). **POST /hr/ni** now takes `postcode`
    too (`"ni" in b`/`"postcode" in b` so one field never wipes the other);
    `/hr/records` admin branch + `/hr/driver-checks` return `postcode`
    (+`licenceNumber`). employees.html person view shows a **"🪪 DVLA check details"**
    card (NI + Postcode, each Save + ⧉ Copy); the Licence-checks row shows 🆔 NI ·
    🪪 licence no. · 📮 postcode pills, each with a ⧉ copy button. All still
    office-only — never on the employee self-view.
  - **Training matrix (Sep 2026):** **GET /hr/matrix?kind=&field=** pivots the
    records of one kind (default `qualification`) into a grid — competencies
    (distinct record TITLES **that carry an expiry date** — permanent/no-expiry
    certs are excluded — plus managed columns) as columns × active staff as rows;
    each cell = that person's latest record of that title (furthest-out expiry) + status
    (valid/expiring/expired/none). employees.html **📊 Training matrix** tab:
    sticky name column, colour-coded cells, kind selector, "field engineers only"
    toggle, **CSV + Print** export. **Interactive (like the compliance chart):**
    **drag a certificate onto a cell** (or tap it) → the add/edit modal opens with
    the engineer + competency locked, set the expiry + attach the file → POST
    /hr/record → the cell colours by status; tapping the **name** opens the person.
    **Managed columns:** "＋ Add column" adds a competency via **POST
    /hr/matrix/column** (app_config `staff:matrixcols:<tid>` = {kind:[names]}), so a
    column can exist before anyone holds it; GET /hr/matrix merges managed columns
    with the distinct record titles. (+/delete column endpoints admin-gated.)
  - **Certificate auto-extract (Sep 2026):** the add/edit record modal is a
    **drop zone**; on attaching a file the client extracts details and pre-fills
    EMPTY fields (title / cert number / awarding body / issued / expiry). **POST
    /hr/extract-cert** (Claude, fail-soft — no key ⇒ `{}`) reads the **filename +
    PDF text** (PDF.js in-browser; scanned PDFs sent as a base64 `document`
    block) **AND photographed certs / driving-licence IMAGES** (jpg/png/webp/gif
    sent as a base64 `image` block for OCR). AI result wins; a local filename
    heuristic (`nameHints`) fills anything the AI leaves blank. Same flow whether
    the file is dropped on a matrix cell, dropped in the modal, or picked.
    **Driving licences:** the extractor reads the numbered photocard fields —
    **4a→issued, 4b→expires, 4c/DVLA→issuer, 5→number**; if 4b can't be read the
    client defaults **expires = issued + 10 years** (the UK photocard rule for
    under-70s, flagged "please confirm"), and typing the issue date on a licence
    record auto-fills the same +10y expiry when blank. **iPhone HEIC/HEIF photos
    are converted to JPEG in the browser** (lazy-loaded heic2any from jsdelivr)
    before OCR + upload, so a photographed licence reads AND stores viewable;
    fails soft to the original file if the converter can't load.
    **Two distinct driver dates (never conflate):** a `licence` record's `expires`
    is the **photocard licence expiry (4b, ~10y)** — labelled "Licence expiry
    (photocard 4b)"; a `licence_check` record's `expires` is the **next monthly
    DVLA check due (30-day)** — labelled "Next check due (monthly)". Badges are
    kind-aware ("Licence valid to…" vs "Next check…"), and the drivers tab shows
    BOTH as separate pills (🔁 monthly check · 🚗 Licence exp). computeDriverChecks
    returns `licenceExpiry`/`licenceStatus` (latest licence record) alongside the
    monthly `status`/`nextDue`.
- `privacy.js` — GDPR: /privacy/export (redacts passwords/tokens),
  /privacy/erase (anonymise + kill sessions/devices + delete personal docs;
  keeps legally-required records). Front-end my-documents.html admin panel.
- `stats.js` — /stats D1 aggregates + R2 storage totals (stats.html).
- **Per-user compliance ACCESS (Aug 2026)** — each user has a LEVEL per scheme in
  `users.profile.complianceAccess` = `{coop,fareham,chapplins,projects}`, each
  **none|view|download|edit** (none=page hidden; view=chart+open certs on screen;
  download=+save/export files; edit=+upload & manage docs/dates). Shared model
  **`worker/src/lib/complianceaccess.js`** (`resolveComplianceAccess(profile,perms)` +
  `sanitizeComplianceAccess` + `COMPLIANCE_SCHEMES/LEVELS`): Full-Access → edit
  everywhere (owner never scoped out); an explicit stored level wins; else a legacy
  fallback preserves old behaviour (Compliance perm ⇒ office edit / field view; no
  Compliance ⇒ none). Resolved map returned as **`ComplianceAccess`** by auth.js +
  users.js `shapeUser` (both), stashed client-side as **`mostlaneComplianceAccess`**
  (login.html + main.html). **Set in Users Admin** (Permissions tab → "📋 Compliance
  access", four None/View/Download/Edit dropdowns → `profile.complianceAccess`).
  **Client:** each compliance page (eicr-portal/fareham/chapplins-compliance/
  compliance-projects) has `complianceLevel(scheme)`/`canViewCompliance`/
  `canDownloadCompliance`/`canEditCompliance`; none→a "no access" screen, view/
  download hide Edit + upload 📎 + drag-drop + Settings/Import, view also hides
  Export; **docviewer.js `open({allowDownload})`** (default true; `?v=7`) hides the
  ⬇ download + ⤢ full-screen + fallback link when a view user previews a cert.
  **Server (the hard gate, compliance.js `complianceLevelFor`):** writes (file
  POST/delete/update, store*, stores/import, settings POST, review/*) require
  **edit** (was isFull); chart reads (stores/index/files/file-url/summary/settings/
  has/next-code) require **view+** (none→403); **GET /compliance/file now ALWAYS
  requires a valid signature** (a bare session no longer fetches an arbitrary key;
  signed URLs are only issued to view+ users). `/site-files` (cross-scheme, site-
  folder/engineers) is deliberately NOT gated. **Honest limit:** view-vs-download is
  a UI deterrent — inline PDF viewing transfers the bytes, so a viewer can still
  save/screenshot; only "none" (no bytes) and "edit" (writes) are hard-enforced.
  **All four compliance pages** now share the compressed **🛠 Tools** toolbar + a
  **🔽 Filters** collapse (Due/Store type/Compliance rows hidden by default, active-
  count badge, remembered in localStorage `mlCompFiltersOpen`).
- **EXTERNAL CLIENT login — compliance-only vs jobs (Oct 2026)** — a customer (e.g.
  Fareham Borough Council) can be given a read-only login. An account with
  **`profile.staffType="client"` + `profile.clientOrg="fbc"`** is walled to that
  org's data only; `resolveComplianceAccess` HARD-CODES it to its org's scheme at
  **download** and every other scheme **none** (`ORG_SCHEME={fbc:"fareham"}`), never
  edit, regardless of any stored levels — so the Users-Admin compliance dropdowns
  don't apply to a client (the org decides). A client also NEVER sees money/other
  customers/staff pages/the field app. **Two sub-types via `profile.clientRole`
  (surfaced as `ClientRole` by auth.js + users.js shapeUser):** **`compliance`** =
  the compliance chart ONLY (NO jobs) — lands straight on the org's chart
  (fbc→fareham.html); **`jobs`** (the pre-existing default for any client with no
  role set) = the walled jobs portal (client-home.html: raise + view jobs) PLUS the
  compliance chart. Set in **Users Admin** (add-user wizard + the edit panel: Account
  type = *Client (external)* → *Client organisation* + **"What can they see"**;
  default *Compliance chart only*). **Enforcement, defence-in-depth:** (1) login.html
  `mlClientLanding(role,org)` routes a compliance client to fbc→fareham.html (on
  fresh login AND PWA auto-resume); it stashes `mostlaneClientOrg`/`mostlaneClientRole`
  (added to login's PERM_KEYS + portal-config's slim-cache writer, which also
  refreshes the wall's keys from /auth/me). (2) **portal-config.js client wall** is
  role-aware — a compliance client may ONLY be on their org's compliance page (+ the
  auth pages), anything else `location.replace`s there; a jobs client → client-home.
  (3) portal-config SUPPRESSES all staff UI for ANY client — `mlIsClientUser()` early-
  returns in the sidebar/command-palette (portalNav), chatWidget, notifBell, memoGate
  and remedialGate. (4) **fareham.html** hides its `.ml-back` (→compliance.html) for a
  client and shows a **Log out** button instead (their only navigation). (5)
  **client.js** refuses every `/client/*` jobs route (jobs/job/raise/raise-photo) for
  a `compliance` client (only `/client/me` passes). **No new PERMISSION_KEY** — it's
  all profile-based. portal-config bumped `?v=43`, SW `mostlane-v144`. **View As lands a client by role (17 Oct 2026):** the owner picker sends a `jobs` client to client-home.html and a compliance-only FBC client to fareham.html (was client-home for every client); portal-config `?v=45`, SW `mostlane-v146`. Test
  `node --no-warnings worker/tools/test-client-compliance.mjs`.
  **A client is NOT staff — excluded from the default `/users` list (27 Nov 2026, Jamie:
  "why is my client Grace showing up in the scheduler etc"):** the many "field = not
  office" heuristics (`staffType !== "office"`) treated a client (staffType "client") as a
  FIELD ENGINEER, so a client appeared in the scheduler lanes/engineer dropdown, the
  `/sla/live` board, the fallback no-job sweep, the EICR/5-year engineer-booking dropdowns,
  inbox/holiday/van/timesheet pickers, Employees, etc. Fixed at the SOURCE: **`GET /users`
  now drops `profile.staffType === "client"` by default** (`isClientUser`, users.js) — like
  it already drops Disabled — so every staff picker that reads `/users` is clean in one go.
  **Users Admin passes `?all=1`** (sees disabled + clients) and **the owner's View-As picker
  passes `?clients=1`** (portal-config — active staff + active clients, so View-As-client
  still works); `?all=1` ⊇ `?clients=1`. The handlers that read `users` DIRECTLY (bypassing
  /users) got the same exclusion added inline: `sla.js` `/sla/live` + `sweepFallbacks`, and
  `staffrecords.js` `/hr/overview` + `/hr/matrix`. **Any new "field engineer" predicate must
  exclude clients too** (`st !== "office" && st !== "client"`, the users-admin.html pattern).
  portal-config `?v=52`, SW `mostlane-v156`.
  **Client logins grouped by ORGANISATION in Users Admin (27 Nov 2026, Jamie: "a way to see
  users for each client and add more, to keep it neat my end"):** the "🏢 Client logins" zone
  on **users-admin.html** now groups the client accounts UNDER their organisation with PROPER
  names (The Southern Co-op · Fareham Borough Council) instead of one flat list — each group
  shows its users + a **"+ Add a user"** button that opens the add-user wizard pre-set to
  Client + that org (so the office only fills in the person's details). Driven by a single
  client-side **`CLIENT_ORGS`** list `[{id,name}]` (seeded coop/fbc) — the ONE place to add a
  new client org's heading + add-button (its compliance chart/scheme is still a code job); an
  account on an unknown/blank org falls under "Other". Known orgs always show (even empty) so
  a first user can be added; the search box collapses empty groups. **Frontend-only** (no
  worker change, no new org model) — it reorganises the client users `/users?all=1` already
  returns, by `profile.clientOrg`. `wizOpen(preset)` takes `{clientOrg}`; the grouped render
  + the `data-addclient` click branch + `clientOrgOf()` live in users-admin.html.
  **Client ACTIVITY tracking — views logged, downloads alerted (27 Nov 2026, Jamie:
  "track what clients are doing, not just logins; log document views + alert on
  downloads"):** table **`client_activity`** (compliance.js `ensure`, self-migrating:
  username/client_org/action/scheme/code/doc_type/detail/ip/ua/at). compliance.js
  `handle` now knows if the session is a client (`isClient`/`clientOrg`, reused from the
  clientTools profile read) and fires a fire-and-forget `logAct(action,{code,type})`
  (ctx.waitUntil, **no-op for staff/the import bot**) on the document routes: **`/files`
  → doc_list** (opened a store's documents), **`/file-url` → doc_view** (opened a
  certificate), **`/export` → pack_download** (the 📦 site/estate pack). A per-file ⬇ save
  in docviewer streams the PUBLIC signed `/compliance/file` (no session attached), so the
  SAVE itself can't be seen server-side — the chart therefore fires a **download beacon** on
  the ⬇ tap (27 Nov 2026): docviewer `MLDocViewer.open({…,onDownload})` → the four compliance
  pages POST **`/compliance/log-download?code=&type=`** → `logAct("file_download")` +
  `alertDownload` (so a single-cert save is logged AND alerted, like a pack). The beacon
  fires only when the ⬇ shows (download+ clients) and the endpoint no-ops for staff. The view
  (`/file-url`) + pack download stay the reliable view/pack signals. **Download ALERT:** `/export`
  by a client also pushes FullAccess|Compliance **office** users (`sendToPermission(...,
  {officeOnly:true})` → push + 🔔 bell feed row, unique tag, url `/client-activity.html`);
  a client never holds those permission keys so is never alerted about itself. **Office
  view: `GET /compliance/client-activity?days=&user=&action=`** (FullAccess|Compliance via
  permissionsFor; placed before the SCHEME_READS gate) → rows + a per-client summary;
  page **client-activity.html** (👁 Client activity card on compliance.html, office-only;
  _headers no-cache) = client pills + action chips + days filter + a table (when · client
  · action · site · type · IP). HTML/network-first (no `?v=`/SW bump). **Single-cert download beacon DONE (27 Nov 2026 — see
  above).** **TODO/next:** optional email alert (config `client:activity:notify:<tid>`).
- **Compliance SCHEDULES — "what's due between these dates" (28 Nov 2026, Jamie):**
  a **📅 Schedules** card on **compliance.html** → **compliance-schedule.html**, a
  cross-scheme planning report. Pick a **chart** (Co-op / Fareham / Chapplins /
  Projects / **All charts**), tick which **certificate types** (per-scheme list, a
  union under All), set a **from/to** date range (quick chips: This month · Next 30
  days · Next 3 months · Next 6 months · This year; + an **Include anything already
  overdue** box that extends `from` to 1970) → a month-grouped, due-date-sorted
  table (Due · In Ndays · [Chart, when All] · Store · Site · Postcode · Certificate
  +📄-on-file), overdue rows red / ≤30-day amber, each store links to
  site-folder.html. ⬇ Excel (ml-xlsx.js) · ⬇ CSV · 🖨 Print. **FRONT-END ONLY, no
  worker change** — reads **GET /compliance/stores?scheme=** per accessible scheme
  (cached), builds the schedule in the browser from each store's `due:{type:date}` +
  `files`; archived (`active===0`) stores skipped; `ev` also reads the legacy
  `forecourt` due/doc. **Portal staff only:** the page offers only schemes the user
  has at **view+** (reuses compliance.html's `level(scheme)`), the card shows only
  when ≥1 chart is accessible, and a **client login is bounced** (isClient →
  /main.html; the portal-config client wall already blocks the page anyway — it's
  not in a client's allow-list). authFetch adds the Bearer token; portal-config's
  bridge adds X-Device-Id to the direct MOSTLANE_API call. `_headers` no-cache;
  network-first HTML (no `?v=`/SW bump). NOT a sidebar item (would need a
  portal-config `?v=` sweep) — reached from the compliance landing page.
  **Costs — FULL-ACCESS ONLY (28 Nov 2026, Jamie):** a **Cost** column + a
  "Total of priced certificates" row + a "· £X total" on the summary, shown only to
  `isFull()` (FullAccess==="Yes"); non-full office/compliance users see no cost column
  anywhere (table, summary, Excel, CSV). Per-certificate ex-VAT prices in the `COST`
  map (keyed by type): **fiveYear/EICR £960, em/emMonthly/emYearly £161, pat £70,
  pv £495, ev(+forecourt) £310, pump £120**; a type with no price (gas/epc/alarms/
  fire/legionella/elec/bldg) shows "—" and adds 0 to the total. Each row is ONE due
  event so the figure is the cost of that one certificate (pump is monthly / EICR
  5-yearly, but the chart holds a single next-due date per store+type, so a type
  appears at most once per store in the window — no annualised multiplication). Excel/
  CSV carry the Cost column + a Total row for full users only (`exportRows().full`).
  **Breakdown panel (28 Nov 2026, Jamie):** above the table, a "Breakdown" panel with
  two mini-tables — **By store type** (an OVERALL split by the store `category` —
  Retail / Cobra / ELS / ELS Private on Co-op, whatever categories exist on other
  schemes; `prettyCat` → "Uncategorised" for blank, capitalises an all-lowercase key
  like chapplins) and **By month** (counts per month, chronological) — each with a
  Count column, a Total row, and a Cost column + £ totals for full users only. The
  category comes straight off `compliance_stores.category` (already a clean label in
  D1; `scan()` carries it as `row.cat`). `typeGroups`/`monthGroups`/`groupBy` build
  them; the Excel export gains **"By store type"** and **"By month"** sheets alongside
  the "Due" sheet (cost columns full-only). It prints with the page.
  Smoke-tested headless (scratchpad cschedule-smoke.cjs: type+date filtering, overdue
  toggle, cross-scheme All + Chart column, archived skipped, Excel export, the cost
  column/total shown for a full user + hidden for a non-full office user, **and the
  by-type / by-month breakdown with costs full-only**).
- `compliance.js` — **Multi-scheme compliance charts** (Southern Co-op + Fareham
  Borough Council), scheme-aware. Every /compliance/* route takes `?scheme=`
  (default `coop`; `fareham` = fareham.html). `compliance_stores`/`compliance_files`
  gained a **`scheme`** column (stores PK widened to (tenant_id,scheme,code) via a
  one-off D1 migration; existing rows = coop) and stores gained a **`meta`** JSON
  ({lat,lng,w3w,access,contact}). Per-scheme type defaults in `SCHEME_DEFAULTS`
  (coop: fiveYear/pat/em/pv/ev/pump years; fareham: fiveYear 5y, **emMonthly 1
  MONTH**, emYearly/pat/pv 1y) — frequency is years OR months (`bumpDue` uses
  addMonths for emMonthly). Settings key `compliance_settings:<scheme>` (coop kept
  its un-suffixed key). New routes: **POST /compliance/store-meta** (📍 pin lat/lng
  + w3w, 🔑 access + contact), **GET /compliance/next-code** (auto-number a scheme's
  next site). `canonType` is idempotent for known keys (keeps camelCase emMonthly/
  emYearly/asbestos) and maps forecourt→ev. **fareham.html** = a tailored copy of
  eicr-portal.html (scheme=fareham via authFetch): types 5 Year/EM Monthly/EM
  Yearly/PAT/PV, NO archive, 📍 (Leaflet map pin + what3words) + 🔑 (access +
  contact) columns, the docs modal groups **EM Monthly by month** (🗓 headers) and
  always shows an **Asbestos Register** section; sites are added fresh (no
  mostlane-pos migration, no sites-table join — name/type/meta live on the
  compliance row). Fareham button on compliance.html now links to it.
- `compliance.js` (coop specifics) — **Southern Co-op compliance certificates in R2+D1** (the
  SharePoint "TSC Compliance" tree migrated into the portal). Table
  **compliance_files** (self-migrating; keyed by store `code` 4-digit +
  canonical `type` — `canonType()` maps labels→`fiveYear|pat|em|pv|ev|forecourt|
  pump|other`; `source` = SharePoint item id, UNIQUE-indexed so re-runs never
  double-import). Files live in R2 JOB_FILES under
  `compliance/<code>/<type>/<year|_>/<ts>-<name>`. Routes (gate
  `Compliance|FullAccess` unless noted): **GET /compliance/index** (compact
  `{code:{type:1}}` map — drives the 📄 links), **GET /compliance/files?code=**
  (one store, grouped by type, signed URLs), **GET /compliance/file-url?code=&
  type=** (latest cert's signed URL), **GET /compliance/has?source=** (dedupe
  check for the extractor), **POST /compliance/file** (multipart ingest:
  file+code+type+year?+date?+source? — the Graph extractor + manual upload;
  dedupes by source), **POST /compliance/file-delete** {id}, **GET
  /compliance/summary**. **GET /compliance/file** (PUBLIC_ROUTES, sig-verified,
  streams inline from R2). Front-end: **eicr-portal.html** fetches
  /compliance/index once on load (non-blocking) and shows a 📄 link on each date
  cell that has a cert → opens /compliance/file-url in a new tab (via a local
  `authFetch()` with the Bearer token; visible to all viewers, edit still gated).
  **Phase B extractor — BUILT (`tools/compliance-extractor/extract.mjs`,
  dependency-free Node 18+):** walks the TSC Compliance tree via Microsoft Graph
  (driveId `b!NpDXAs0EE0OL71TDQZYd-bdykHFlnd9FjsgSt11fwgt0jcCyS10IR5OEI-3NYzYC`,
  ROOT_PATH "Mostlane Construction/TSC Compliance") and streams each cert to POST
  /compliance/file. **Careful about the real folder variance** (confirmed live):
  mostly `group/<code> name/TYPE/files`, but also **type-first** top-level folders
  (PFS/EV Maintenance/PV Maintenance → store subfolders often with **NO code**),
  filenames that carry their own `code~TYPE~DD-MM-YY` (and whose code can DISAGREE
  with the folder), and a special "Lakeside Head Office". So it classifies by
  MEANING across the whole path + filename (type = deepest known-type folder else
  from the filename; code = first coded folder else filename), **quarantines
  anything with no confident code** to `out/unmatched.csv` instead of guessing,
  and flags folder-vs-filename code clashes to `out/mismatches.csv`. Runs
  **dry-run by default** (classify + CSV reports, download nothing) → review →
  `--commit`. Idempotent (server de-dupes on the SharePoint item id via `source`;
  script pre-checks /compliance/has). Auths to the portal with a machine-to-machine
  **COMPLIANCE_IMPORT_TOKEN** (worker secret; POST /compliance/file + GET
  /compliance/has are PUBLIC_ROUTES that verify it in-handler, timing-safe, same
  shape as /sla/inbound — a logged-in admin session still works too). `--selftest`
  asserts the classifier offline (no creds). Needs an Azure app registration
  (Graph application perm Sites.Read.All, admin-consented) — the M365 connector
  can't bulk-transfer (1MB/file cap + rate limits). See the tool's README.md.
  **Unified chart + drag-drop + versioning (ONE site home):** the compliance
  chart is now portal-native. Store list, category and per-type due dates live in
  D1 **compliance_stores** (PK tenant+code, `code` = **sites.site_number** — the
  one canonical site home, no duplicate list; name/postcode are fallbacks, the
  live values resolve from `sites`). Routes: **GET /compliance/stores** (the whole
  chart — each row joins `sites` for name/postcode, merges category + due dates +
  which types already have a doc), **POST /compliance/stores/import** (one-time
  migration: eicr-portal reads the old mostlane-pos list BROWSER-SIDE and posts it
  here; upserts the overlay and with `createSites:true` creates any missing `sites`
  row so chart+Sites share one home; returns imported/matched/sitesCreated), **POST
  /compliance/store** (edit category/due — replaces the mostlane-pos KV write),
  **POST /compliance/store-delete** (removes the chart row, keeps documents).
  **eicr-portal.html** loads from /compliance/stores (mostlane-pos kept only behind
  the admin "⤵ Import from old system" button), edits due dates via
  /compliance/store, and supports **drag-and-drop upload**: drop a file on a store
  row (or the 📎 button) → modal picks the compliance **type** (defaulting to the
  types that store tracks) + optional cert date → POST /compliance/file with
  **bump=1**, which **auto-advances that type's next-due date** (5y for EICR/5-Year,
  1y otherwise; the historical backfill omits bump so it can't stomp live dates).
  **Versioning:** every upload is kept — GET /compliance/files flags the newest per
  type `current`, older ones previous (never deleted); the 🗂 button opens a
  per-store documents modal. **Doc management (Aug 2026):** compliance_files gained
  `label` (admin display name) + `pinned` (self-migrating ALTERs). The Documents
  modal now lets admins **rename** (POST /compliance/file-update {id,label}),
  **delete ANY file** (not just previous — /compliance/file-delete), and **link
  multiple current docs of one type** by ticking "keep" (pinned) — if any file of a
  type is pinned, ALL pinned ones are `current` together (e.g. a 5-Year report split
  across two PDFs), else the newest is current. **Named custom docs:** upload with
  type **Other** + a name (label) files an extra document that isn't a due-dated
  type (no `bump`). **Documents modal layout (Aug 2026):** grouped under a **header
  bar per compliance type** (HEAD map: 5 Year / Emergency Lighting / PAT Testing /
  PV / EV / Pump / Other) showing only the **applicable** headings for that site
  (types it tracks-via-due-date OR has docs for, + Other always). A doc's label may
  carry a **sub-folder path** ("Manuals / Boiler" from a folder upload) → the folder
  becomes a small **📁 sub-header** and only the leaf shows as the doc name; rename
  keeps the prefix. **Drag to re-file:** each doc row (and each 📁 sub-header, which
  moves its whole group) is `draggable`; dropping on another type's header POSTs
  /compliance/file-update {id,type} (canonicalised) to recategorise it — Other docs
  get filed under a real type this way. current/previous badges + "keep" pin show
  for standard types only, not Other. HTML5 DnD (desktop). **Compact rows:** date cells are `td.dc{white-space:nowrap}` so the
  📄 cert icon sits BESIDE the date (no wrap → rows with a doc are the same height);
  cells are `vertical-align:middle`; long site names are `td.site{white-space:nowrap}`.
  **In-app cert viewer:** clicking a 📄 date-cell icon OR a document link in the modal
  opens the file in **docviewer.js** (`MLDocViewer`, robust PDF.js/image viewer) rather
  than a new tab; a self-contained `CertViewer` gallery layer in eicr-portal.html adds
  fixed ◀ ▶ arrows + ←/→ keyboard nav to flick through ALL of a store's certificates
  (built from /compliance/files, standard types in chart order, current-first),
  wrap-around, arrows hidden for a single doc.
  **Curate the pack cert from the viewer (28 Nov 2026, Jamie — clients self-serve the
  pack, so the RIGHT cert must be picked for them automatically):** tapping a 5-Year
  cell's 📄 now opens CertViewer in a REVIEW mode scoped to that type
  (`openCert` → `CertViewer.openReview(codes,pos,type)`): a bottom control bar over
  docviewer shows the cert's date + **✅ Current / 📦 In pack**, a **★ Set as current**
  button (edit users → POST /compliance/file-update {id,makeCurrent:1} → that file ALONE
  is current = what the 📄 opens AND what the client pack ships; re-fetches so the badge
  moves). **Un-select + linked indicator (28 Nov 2026, Jamie — 0069 had TWO pinned certs
  as current):** when more than one file of the type is current (2+ pinned = a "linked
  set", both download in the client pack) the viewer shows a 🔗 amber banner saying how
  many and that one must be removed, and the viewed current doc gets a **✖ Remove from
  current** button (→ POST /compliance/file-update {id,pinned:0}, un-pins just that one
  and leaves the rest; re-fetches). Guarded so it never un-pins the LAST current one
  (that would fall back to newest-uploaded and could silently change the pack): the
  button only shows while `curCount>1`. So **★ Set as current** shows only on a
  NON-current doc, **✖ Remove from current** only on a current doc within a linked set,
  and a sole current doc shows just the ✅ badge (nothing to change). The 5-year
  **🟥/🟨/🟩/✕ flag** chips (via `setFlag`), and **Site ‹ / ›** nav
  across the on-screen rows that have that cert (`reviewSiteCodes`, honours the current
  filter/sort; ↑/↓ keys too). Doc ‹ › (←/→) still cycle a site's docs within the type.
  View-only/clients get the viewer + site/doc nav but NO Set-current/flag
  (`canEditCompliance`-gated). `openCertById` (Documents modal) still uses the plain
  `openList` (all types, no site nav). HTML-only, network-first (no `?v=`/SW bump).
  Smoke-tested headless (scratchpad certviewer-smoke.cjs). **The pack selector itself is
  unchanged** (pinned, else newest-uploaded) — Set-as-current just pins; the viewer is
  how the office curates it. **One-off cleanup (28 Nov 2026, in D1):** 9 coop sites whose
  pack/📄 showed the wrong or a partial 5-year cert were corrected by pinning the right
  current set — **9712 Ashurst** (split report: the 📄 was opening the 0.66MB "…-2" half,
  which read satisfactory, while the real 4.6MB EICR — unsatisfactory — sat behind it;
  full EICR pinned current + part-2 kept `in_pack`), **9607 Maidstone** (its current was a
  mis-filed duplicate of the 9507 Aldershot cert; real Maidstone cert pinned + expiry
  corrected 2030-05-20 → **2030-12-12**), **0652/0718/9624/9625/9626/9627** (EICR + its
  remedial/EIC linked so both ship), **0754 Shoreham** (dated copy pinned over an undated
  re-upload). 9712 is genuinely unsatisfactory and was NOT yet flagged — flag it from the
  viewer. **NB an old edit-save quirk baked "📄"
  into 2 stores' due dates (0023/0052, cleaned in D1); fmtDue strips stray 📄, editing
  removes the cert link from the cell, saveEditInstant sanitises to date chars, and
  /store strips 📄 — so it can't recur.** **In-job:**
  **site-folder.html**'s **Compliance** tab reads **GET /compliance/site-files?site=**
  (NOT the per-scheme /files) so it shows a site's certs across **EVERY scheme**
  (Southern Co-op, Fareham …), grouped by type, current/previous, with a full-access
  upload bar per section that posts to the right `?scheme=`+code. mostlane-pos is
  retired (migration is one-tap); chart, Sites, job costing and site documents all
  reference the one site by `site_number`.
  **Auto-recognise a compliance cert in the GENERAL doc areas (Aug 2026):** a cert
  dropped into an ordinary Site Documents area (not the Compliance tab) used to sit
  as a plain doc the chart never saw. site-folder.html `uploadBar` now runs
  `detectComplianceType(filename)` (keyword heuristic → fiveYear/pat/em/pv/ev/pump/
  asbestos; word-boundary matched so Invoice/Patricia/review don't false-positive)
  on each non-photo file; if it matches AND the user `canCompliance()`
  (FullAccess|Compliance), a confirm-and-correct modal (`askCompliance`) pre-selects
  the detected type (+ a scheme picker when the site has >1 compliance section) and
  files it via **POST /compliance/file** (bump=1) instead of /sla/site/docs — so it
  lands on the chart + rolls the due date, exactly like the Compliance-tab upload.
  Decline → filed as an ordinary document. Never silently files (the modal is the
  safety net against a mis-named file bumping a due date). Verified: 344/344 coop +
  24 Fareham compliance stores are linked to a real portal site, so a filed cert
  surfaces under the site both ways.
  **Compliance store → portal site link (Aug 2026):** `compliance_stores` gained a
  **`site_number`** column = the canonical PORTAL site a store belongs to, so its
  docs surface in that site's Site Documents. **Co-op stores ARE their portal site**
  (`site_number = code`, backfilled). **Other schemes (Fareham) link to an EXISTING
  portal site by NAME** — a separate workflow owns creating those sites, so the
  worker never invents a duplicate: `/stores/import` + the create-if-missing paths
  set `site_number` (coop=code, else name-match/null); **/stores GET self-heals**
  (one correlated UPDATE relinks any still-null non-coop store whose name now
  matches a site); and **/site-files also matches by the site's NAME** so docs show
  the moment the site exists. `listStoreFiles()` is the shared file-lister for /files
  + /site-files. **Fareham sites live under client `fbc`, numbered 3001–3024** (3001
  Civic Offices / 3002 Civic Way Shoppers Car Park pre-existed from the concurrent
  project; 3003–3024 created 12 Aug to give all 24 buildings a portal home — spare
  `9998` Hook Recreation Ground is the other project's). **The Fareham/FBC chart
  keys on (scheme=fareham, code = the 3xxx site_number)** — code === site_number for
  every FBC store (the earlier "0001–0024" note was stale; live data is 3001–3024 +
  3035/3036/3037/9998). **ALL FBC sites auto-add to the compliance chart (16 Oct
  2026):** `/compliance/stores?scheme=fareham` GET self-heals like the projects
  scheme — INSERT-OR-IGNORE a `compliance_stores` row (code=site_number, name+postcode
  from the site, due `{}`) for every active `client='fbc'` site, so a newly-created
  FBC site appears on the chart on its own (no manual add). **Cert mix-up fix (16 Oct
  2026):** FBC sites were originally numbered non-alphabetically but re-created on the
  portal alphabetically, so 5 stores (3007/3015/3017/3021/3024) held another site's
  EM certs. Re-filed in D1 by moving each `compliance_files` row (by id) + its store
  `due` dates to the store whose NAME matches the cert's filename; the orphaned
  "Portchester Castle Toilets" certs went to a NEW chart store **3037** (its FBC site
  already existed, just wasn't on the chart). The duplicate **"Burridge Village Hall"
  site 3038** (empty — no jobs/certs; it had corrupted the SiteLog geofence with wrong
  coords) was DEACTIVATED and the geofence repaired to 3017's coords.
  **Compliance-check WORKLIST (compliance-review.html + `compliance_review` table,
  Aug 2026):** batch-runs the EICR verifier against every stored **5-year (EICR)**
  cert and builds a tick-off worklist. The verification runs IN THE BROWSER using the
  **shared engine `eicr-engine.js` (`window.MLEICR` — readPdf/analyze/summarize)** that
  eicr-check.html was refactored onto (ONE source of truth, no drift). Flow: **GET
  /compliance/review/targets** (newest cert per site + signed URL + the site's newest
  ANY-type doc time + stored review row; `needs`=true when never run OR a document was
  added to the site since last run — the "skip unchanged sites" rule, user chose
  re-check on ANY new doc so more check-types can be added later); client fetches each
  cert (the /compliance/file GET is CORS-enabled), runs MLEICR, **POST
  /compliance/review/save** {code,type,outcome,summary,flags,fileId,docAt} (a fresh run
  resets tick-off to open). Worklist: **GET /compliance/review/list** (rows + fresh
  signed cert URLs), **POST /compliance/review/status** {status done|open, notes}. Row
  = site → outcome badge + headline + issues + 💡recommendations + a done checkbox +
  autosaving notes + Open-certificate. `attention` (red) = genuine issues only
  (unsatisfactory / mis-coded / missing sigs / >10% LIM / circuit flags / unreadable);
  routine C3 recommendations are listed but don't make a compliant report red. Runs in
  a 2-lane pool, resumable (skip logic re-computes each run). Extensible: a check
  registry (`CHECK_TYPES=["fiveYear"]` in the worker) — PAT/EM/PV/EV etc. plug in as
  their own verifiers later. Button: "🔍 Run compliance checks" in eicr-portal.html.
  **Per-row decision buttons — Ignore / Flag (27 Nov 2026, Jamie):** every row in the
  worklist now carries two one-tap actions instead of the old "Mark done" tick —
  **✓ Ignore / fine** (marks the review handled AND clears any chart flag) and
  **🚩 Flag it** (raises the chart's 🚩 unsatisfactory flag for that site via POST
  **/compliance/unsat-flag?scheme=coop** `{code,on:true,status:"unsat"}` AND marks the
  review handled) — plus **↩ Undo** once decided. The page now ALSO loads the chart's
  flag map (GET /compliance/unsat-flags?scheme=coop) on open, so a site already flagged
  on the chart shows a **🚩 FLAGGED** pill, drops out of "⚠ Needs attention" (= still to
  decide), and is counted under a new **🚩 Flagged** filter chip; an ignored site shows
  an **IGNORED** pill. Ignore/Flag are mutually exclusive per finding. coop-only (the
  checker is the Southern Co-op 5-year chart); front-end only — reuses the existing
  review/status + unsat-flag endpoints, no worker change, network-first (no `?v=`/SW
  bump). Smoke-tested headless (scratchpad crev-smoke.cjs).
  **Document-type classification + remediation (v10):** the engine now returns a
  `docType` per PDF — `eicr` (condition report: title / stated SATISFACTORY-
  UNSATISFACTORY assessment / schedule of test results), `minorworks` (Minor
  Electrical Installation Works Certificate), `eic` (Electrical Installation
  Certificate), or `other` (remedial sheet / quote / paperwork). A stated outcome is
  EICR-exclusive so it wins; else the certificate title decides. The worklist walks a
  site's 5-Year docs newest-first, picks the newest `eicr` as the condition report AND
  collects any `minorworks`/`eic` seen along the way (the remedial certificates). **If
  the chosen EICR is UNSATISFACTORY but a Minor Works / EIC on file is dated on/after
  the EICR's date, the observations are treated as cleared → outcome `REMEDIED`,
  attention off, a ✅ "remedied by a … dated …" flag** (a REMEDIED green badge). A
  remedial cert with no readable date can't clear it (fails safe → still flagged).
  Remedial certs are expected filed under 5-Year alongside the EICR (where Jamie files
  them). `outcome` is stored capped at 20 chars ("REMEDIED" fits); no worker change.
  **site-folder.html Previous Jobs** (the Documents → Previous Jobs tab) lists LIVE
  jobs + the imported ARCHIVE (historical) jobs for the store (GET /sla/site/jobs
  returns both, each tagged `source:live|archive`; archive carries its full imported
  record). Every job opens in a **read-only modal** (archive badged 🗄; live keeps an
  "Open full job (edit)" link for FullAccess only). **Financial info is FullAccess-only:**
  the server strips money fields from each archived record for anyone without FullAccess
  (`stripFinancial` via `isFullAccess` in /sla/site/jobs — by key cost/price/invoice/…
  or any £/$ value), so a field engineer only ever sees description/notes/status/etc.,
  never costs/invoices.
- `cctv.js` — **CCTV Wall DVR snapshot proxy** (page **cctv.html**, 📹 tile +
  sidebar, Full-Access `__fullOnly`). A browser on the HTTPS portal can't load a
  DVR JPEG directly — mixed content (HTTPS page → HTTP DVR) AND Annke/Hikvision
  snapshots need **digest** auth an `<img>` can't do — so the worker fetches the
  snapshot server-side and streams it back over HTTPS, hiding the DVR login.
  Config in app_config `cctv:sites` = `[{id,name,host,port,https,user,pass,
  vendor,path,cameras:[{id,name,ch}]}]` (passwords stored server-side, NEVER
  returned to the client). Routes: **GET /cctv/sites** (Full-Access; per-camera
  **signed** snapshot URL via filesign, 24h), **POST /cctv/site** (upsert;
  validates port against the CF-fetch allowlist 80/8080/8880/2052/2082/2086/2095
  + HTTPS variants; auto-gens N cameras — Hik ch = n01, Dahua ch = n), **POST
  /cctv/site/delete**, **POST /cctv/test** (live-fetch first camera), and **GET
  /cctv/snapshot?key=&exp=&sig=** (PUBLIC_ROUTES, sig-verified, does the digest
  handshake — includes a self-contained MD5 since WebCrypto has none — and
  returns image/jpeg no-store). Vendor paths: hik
  `/ISAPI/Streaming/channels/{ch}/picture`, dahua `/cgi-bin/snapshot.cgi?channel={ch}`,
  or a custom `{ch}` template. Front-end cctv.html: split-screen grid (auto/
  1×1…4×4), location tabs per site, per-tile reload/fullscreen, whole-wall
  fullscreen, DVR-sites admin modal (add/edit/test/delete, view-only-user
  guidance, port-forward note), plus a manual "other feed" path (HLS via lazy
  hls.js/native, MJPEG, snapshot-poll, iframe embed, direct video) kept in
  localStorage. **Ring/cloud-app cameras deliberately NOT supported** (no
  browser-openable feed without an always-on bridge — documented in-page).
  **Reachability requirement:** each DVR must be internet-reachable and forwarded
  to a CF-fetch-allowed port (8080 easiest), HTTP preferred (worker→DVR is
  server-side; a DVR self-signed HTTPS cert would fail the worker's cert check).
- `menu-config` (in portal.js) — /menu-config: Full-Access shared list of
  hidden menu tiles (main.html reads it). Also **/notify/suppress**,
  **/notify/suppress/remove**, **/notify/overview** (notification-centre.html:
  mute a user's popups/reminders — specific / all-of-type / global; vehicle
  checks are shown-not-muted and skippable). `lib/suppress.js` = getRules /
  saveRules / isSuppressed(rules,type,user,key).
- `lib/filesign.js` — HMAC-SHA256 signed expiring file URLs
  (FILE_SIGNING_SECRET||PORTAL_BRIDGE_SECRET): signedFileUrl / verifyFileSig.
  Used by hrdocs, fleet reports + vehicle docs. Public GET routes verify the
  sig in-handler (see index.js PUBLIC_ROUTES: /staff/doc, /fleet/report,
  /fleet/vehicle-doc).
- Login brute-force throttle: auth.js tooManyRecentFails (20 fails/15min per
  IP via login_history).

## Fleet / Vehicles (routes/fleet.js — added this session)
Vehicles moved OFF the old standalone `vehicles.jamie-def.workers.dev` worker
INTO the portal. vehicles.html was rebuilt in the standard portal look (light
theme, header.page, cards — NOT the old dark embossed page) and is the hub.
- **Registry**: `/fleet/vehicles` GET (returns each van + current driver +
  computed service status + latest mileage), `/fleet/vehicle` POST (upsert),
  `/fleet/vehicles-import` POST (bulk from legacy `${VEHICLE_WORKER}/fleet`,
  a bare array; reg-matched upsert, no dupes — the "⤵ Import old data" button),
  `/fleet/vehicle-delete` POST (also closes open assignment + deletes its R2
  docs; van-check history kept). Self-migrating `vehicles` table
  (ensureVehTable adds service/odometer columns via ALTER…try/catch).
- **Service intervals**: per van, time (months→stored as days) and/or mileage,
  flagged on whichever comes first; editable pre-warning (default 30 days /
  1000 miles); falls back to a fixed next_service date if no interval. Status
  computed server-side (serviceView) → ok/warn/bad + reason; summary "Service
  due" count + filter on the page.
- **Mileage** comes from the weekly van checks (vehicle_checks.items.mileage,
  latest checked_at wins) — not stored on the vehicle row (latestMileage()).
- **Specifications** (extra per-vehicle fields — AC, payload, dimensions,
  handsfree, VIN…): `vehicles.specs` column = JSON `[{label,value}]`. The edit
  modal (vehicles.html) seeds a preset list (Air con/Handsfree/Payload/Length/
  Height/Width/Load length/VIN/Euro-ULEZ/Colour) but every row's label is
  editable and "＋ Add field" appends custom rows; blanks are dropped on save.
  Shown on the deep-dive card. `/fleet/vehicle` POST writes specs with a
  SEPARATE non-destructive UPDATE (only when supplied) so the legacy import
  never wipes them. `/fleet/vehicles` GET returns `specs` (parsed array).
- **Maintenance log** (replaced the old loose "📎 Docs" — see below): a
  categorised, dated, cost-split work history per vehicle on a dedicated page
  **vehicle-maintenance.html?reg=…** (🔧 Maintenance button on each card + the
  deep-dive). A record = date + description + optional document + one or more
  category allocations `[{cat,cost}]`. A shared invoice splits its cost across
  categories (Brakes £200 / Tyres £250) — the SAME document then shows under
  each category when filtered, and each category's total combines across
  records. Table **vehicle_maintenance** (self-migrating; documents in R2
  JOB_FILES `vehiclemaint/<tid>/<REG>/…`). Categories are a managed list in
  app_config `fleet:maintcats:<tid>` = `[{name,colour}]` (defaults until edited;
  colours drive the chart + badges). Routes (FullAccess|Vehicles):
  **GET /fleet/maintenance?reg=** (records + per-category totals + grandTotal +
  categories), **POST /fleet/maintenance** (multipart: reg,id?,date,description,
  allocs JSON, file?, removeDoc?; new file replaces the old doc), **POST
  /fleet/maintenance-delete** `{id}` (also purges the R2 doc), **GET/POST
  /fleet/maint-categories**, **GET /fleet/maintenance-doc** (PUBLIC_ROUTES,
  sig-verified, streams inline). **Each allocation can carry an optional `qty`**
  (integer — number of tyres, puncture repairs… on that line; a small "Qty" box
  on each category row, editable retrospectively on old invoices). Insights'
  per-category **count sums qty** (fallback 1 per line for legacy allocs with no
  qty), so "how many tyres" / the "How many" compare metric is a real total; the
  maintenance list badge shows "Tyres ×4". The page shows a spend-per-category bar chart +
  tap-to-filter chips + a chronological timeline (date · description · coloured
  category badges w/ per-cat cost · total · open-document · edit). vehicle-delete
  purges the maintenance rows + their R2 docs. **Documents open in the in-app
  viewer** (docviewer.js `MLDocViewer.open`, `?v=5` — robust for every PDF type +
  images, scrolls/zooms on mobile) rather than a new browser tab: the 📄 record
  button and the edit modal's "Open" both call `openDoc(url,name)`; the signed
  /fleet/maintenance-doc URL is CORS-enabled so PDF.js fetches it directly.
- **Old vehicle documents** (`/fleet/vehicle-doc*`, R2 `vehicledocs/…`): the UI
  was REMOVED (replaced by the Maintenance log). The GET/list/POST/delete
  endpoints remain in fleet.js so any old signed links still open, but nothing
  surfaces them now; previously-uploaded loose docs were NOT auto-migrated.
- **Photos** (gallery per van, one is the card cover): `/fleet/vehicle-photo`
  POST (multipart → R2 JOB_FILES `vehiclephotos/<tid>/<REG>/…`; client shrinks
  to 1600px JPEG before upload), `/fleet/vehicle-photos` GET (signed URLs +
  which is cover), `/fleet/vehicle-photo-cover` POST (pick the card cover),
  `/fleet/vehicle-photo-delete` POST, `/fleet/vehicle-photo` GET (public+signed
  stream, inline — used by the card `<img>` + lightbox). Cover choice stored in
  app_config `fleet:vehcover:<tid>` ({REGNORM:key}); first upload auto-covers,
  deleting the cover falls back to newest. `/fleet/vehicles` returns `photoUrl`
  (signed cover) + `photoCount` so cards show a thumbnail with no extra round
  trips (one R2 list for the whole fleet). 📷 Photos button + tap-to-enlarge
  lightbox on each card; photos purged on vehicle-delete. Both GET stream
  routes are in index.js PUBLIC_ROUTES (sig-verified in-handler).
- **Drag-to-reorder**: ⠿ handle on each card, pointer-based (mouse+touch/PWA,
  edge auto-scroll), saves `/fleet/vehicle-order` (app_config
  `fleet:vehorder:<tid>` = [reg,…]); order applied server-side in
  /fleet/vehicles so it's the same everywhere.
- **Vehicle-tagged purchase orders (Aug 2026)** — a PO raised for a van (AdBlue,
  parts…) can be tagged to it in the PO system, which stamps the van's
  registration onto **`po_log.vehicle_reg`** (the PO worker offers the portal's
  vehicles as pickable "sites", read from its `PORTAL_DB` binding's `vehicles`
  table). Portal side (fleet.js): helper **`vehiclePoRows(env,{reg,from,to})`**
  reads PO_DB `po_log WHERE vehicle_reg=?` (reg normalised both sides:
  `UPPER(REPLACE(vehicle_reg,' ',''))`), **fails soft to `[]`** when PO_DB is
  unbound OR the `vehicle_reg` column doesn't exist yet (SQLite throws the whole
  SELECT on an unknown column — try/catch keeps fleet views working, POs light up
  on their own once the PO worker adds the column). **GET /fleet/vehicle-pos?reg=&
  from=&to=** (any Vehicles user sees the list; £ figures stripped unless
  `canMoney`) powers a **🧾 Purchase orders** block in the vehicles.html deep-dive
  (loaded async after the modal opens; hidden when none). **/fleet/insights**
  folds PO spend in as a third bucket per van (`v.po` + `fleet.po`, added to
  `total`) — a distinct indigo segment on the "Spend per van" bars, a summary
  tile, a "Where the money goes" row + a breakdown-table column (all only when
  any PO spend exists). Only PRICED POs count (`cost_ex_vat`); match on
  `vehicle_reg` only (never a display field). The PO-worker side is delivered as
  a paste-in prompt (Jamie's PO environment builds it).
- **Fuel cards, MPG & running cost** — page **fuel-cards.html** (⛽ Fuel Cards
  button in the vehicles header, shown to ANY Vehicles user). A fuel card = a
  user's `profile.fuelCard` (set in Users Admin). Log fill-ups (**date · litres ·
  cost £**) per card → table **fuel_entries** (self-migrating). **Access split:
  fuel (cards/entries/stats/MPG/spend) is open to any Vehicles user (`canFleet`);
  the vehicle FINANCIALS + the running-cost rollup stay Full-Access (`canMoney`).**
  Routes (Vehicles): **GET /fleet/fuel/cards** (card→user→current van), **GET
  /fleet/fuel/entries?card=**, **POST /fleet/fuel/entry** (create/update), **POST
  /fleet/fuel/entry-delete**, **GET /fleet/fuel/stats?card=** (overall +
  per-period + per-vehicle; the response's `money:true/false` says whether
  per-vehicle `running` cost was included — the page hides that column when false).
  - **Statement import + direct reg tagging (Aug 2026)**: `fuel_entries` gained
    **`reg`** (a fill-up tagged straight to a vehicle, bypassing the
    card→user→assignment chain) + **`ref`** (the statement's unique transaction
    id, for dedupe). `fuelByVehicle` + the insights fuel loop **prefer `reg`**
    when present, else fall back to card→user→assignment. **POST /fleet/fuel/import**
    (Full Access) bulk-loads `{entries:[{reg,date,litres,cost,ref?,card?}]}`,
    upserting by `ref` so re-importing a file never double-counts. Used to load a
    Shell fuel-card CSV: 240 rows across the 11 vans, **net (ex-VAT)** cost basis,
    Feb–Aug 2026 (Chloe/Megan personal cards + 4 non-fleet plates excluded). The
    Shell CSV's reg lives across Vehicle License Number / Fleet ID / Driver Name
    and ~⅓ of rows are blank — resolve every row via its **Card Full Number**
    (each card → one van, seen from its other rows). Imported rows carry no
    matching `profile.fuelCard`, so they show per-VAN (MPG/running-cost/insights)
    but not in the per-card entry list — by design. **Self-service importer
    (fuel-cards.html "⤵ Import statement", Full Access):** parses the fuel-card
    CSV entirely in-browser, matches each row to a van and POSTs to /fleet/fuel/import.
    Column detection is by header NAME (Shell layout, tolerant). Van resolution:
    per-row direct match on Vehicle License Number / Fleet ID / Driver Name
    (normalised vs the portal `vehicles` list) FIRST, else a **card→van majority
    fallback** (each Card Full Number's ≥50%-majority van — recovers typo'd/blank
    plates like N73KFO→HN73KFO without folding a lone coincidental hit). Rows that
    match nothing (unknown plates, personal cards like Chloe/Megan) are listed and
    SKIPPED. A Net/Gross toggle (default Net) + a per-van preview show before
    committing; dedupe-by-ref means re-importing overlapping periods is safe.
  - **MPG** (`mpgByVehicle`): miles = the van's odometer span (max−min, needs
    ≥2 readings) merged from van checks **AND manual odometer readings**; litres
    = fuel bought **WITHIN that reading window** (`> first date, ≤ last date`, via
    `fuelRowsByVehicle`) ÷ UK gallon (4.54609) — a true like-for-like figure, not
    all-time. Shown as **Current MPG** on the vehicle cards + deep-dive (MPG isn't
    money, so any Vehicles user sees it); `/fleet/vehicles` returns `currentMpg`.
  - **Odometer readings (Aug 2026)** — ad-hoc mileage readings, separate from
    van checks, in table **odometer_readings** (self-migrating; tenant/reg/date/
    miles). Endpoints (Vehicles): **GET /fleet/odometer?reg=** (readings +
    `mpgForReg`: overall + a per-interval breakdown between each pair of
    readings), **POST /fleet/odometer** (upsert, deduped by reg+date), **POST
    /fleet/odometer/import** (`{reg,readings:[{date,miles}]}` bulk), **POST
    /fleet/odometer-delete**. `latestMileage` + `odoByVehicle` merge these with
    van-check mileages (newest reading from either source = the van's current
    mileage; card label is now "as of <date>", not "van check"). Front-end:
    **📏 Mileage** button in the vehicles.html deep-dive → modal (MPG headline +
    readings list w/ gap-miles + add/delete). NB per-interval MPG is noisy when
    readings don't align with fill dates — the **overall window MPG** is the
    reliable figure. **Span uses the CHRONOLOGICAL endpoints (first→last by
    date), not raw min/max**, so one wild mid-history value (e.g. a "123456" test
    mileage in a van check) can't blow up the distance.
    - **Source priority (`source` col, self-migrating)**: each odo row is
      `manual` (typed) or `fuel` (auto-pulled off a statement); van-check mileage
      is `vancheck` at merge time. Rank **manual(3) > vancheck(2) > fuel(1)** —
      on a same-date clash the higher rank wins (`ODO_RANK` in fleet.js, applied
      in odoByVehicle/odoSeries/latestMileage). **POST /fleet/odometer/import**
      takes `source` (default `fuel`) and **won't let a lower-ranked reading
      clobber a better one**. **The fuel-statement CSV importer
      (fuel-cards.html) also pulls the Odometer Reading column**: per-van
      candidates are sanity-filtered client-side (positive, monotonic
      non-decreasing, ≤500 mi/day, and the whole van dropped if the series is
      degenerate — <2 points or <25 mi of movement, e.g. drivers typing "1") and
      POSTed as `source:fuel`. Van checks stay the trusted primary; fuel odos are
      a secondary gap-filler.
  - **Stats** foldable **Weekly / Monthly / 3-Monthly / Yearly** (`periodStats`):
    every average = total ÷ (real data span in days) × period days; a period
    LONGER than the real span is flagged **`projected`** in the response and
    badged in the UI. "Based on N weeks of real data" is always shown.
  - **Vehicle financials** — `vehicles.finance` JSON column
    {ownership owned|financed, insuranceYear, roadTaxYear, financeMonthly,
    financeEnd, allowedMiles, excessPence}. Edited in the vehicles.html edit
    modal (💷 Financials group, FullAccess only), saved via **POST /fleet/finance**
    (FullAccess-gated, separate from /fleet/vehicle so Vehicles-only users can't
    write/read money).
  - **Running cost / year** (`runningCost`): insurance + road tax + finance
    (financed→monthly×12) + **projected** fuel (from the van's own spend/day
    ×365) + maintenance (real, last 12 months from vehicle_maintenance) +
    **projected** excess-mileage charge (financed with an allowance: projected
    annual miles over allowedMiles × excessPence). Returned in /fleet/vehicles +
    /fleet/fuel/stats for FullAccess only; shown on the deep-dive ("Cost to run
    /year") and the fuel page's per-vehicle table with a `projected` badge.
- **Van-check defects — PER-DEFECT tracking (Aug 2026 rework)** — each individual
  reported fault is now tracked and resolved on its OWN, with a status
  **open | pending | resolved** + an office **note** (e.g. "booked 5 Sep",
  "awaiting part"). **`collectDefects(env,tid,{statusMap,clearMap,settings,names})`**
  (fleet.js) is the single source: it walks `vehicle_checks`, enumerates every
  "issue" answer (tone `issue` — `defect`/`missing` OR a custom answer-option
  `answerMeta[id].tone==="issue"`) plus the driver's `safe_to_drive=0` flag, and
  gives each a **STABLE key** `${REGNORM}::${checked_at}::${itemId}` (`__notsafe`
  for the safe-to-drive flag). Per-defect statuses live in app_config
  **`fleet:defectstatus:<tid>`** = `{ [key]:{status,note,by,at} }`; the legacy
  per-reg bulk-clear timestamp **`fleet:defectsclear:<tid>`** still resolves
  everything up to its time, but **an explicit per-defect status ALWAYS wins over
  it** (so one fault can be reopened/marked pending after a bulk resolve). Item
  labels come from `vancheck:settings` (checklist+equipment) or `items.custom` for
  one-off checks. **Recurring-issue grouping (Sep 2026):** because a defect key
  includes the check timestamp, the SAME fault reported on the next week's check
  is a new key that would default to OPEN and re-flag. Now `collectDefects` runs a
  per-`(reg+itemId)` pass (oldest→newest): a default-open repeat whose earlier
  report is **pending** INHERITS "pending" (`grouped:true`) instead of counting as
  a new open defect — so an in-hand issue isn't re-highlighted every week. A fault
  reported again AFTER it was resolved stays OPEN (a genuine recurrence); an
  explicit office status always wins. `defectSummary(list)` then COLLAPSES weekly
  repeats — one entry per `(reg+itemId)`, its latest instance decides open vs
  pending — so the card counts an ongoing issue once (`since` = oldest unresolved).
  `defectSummary(list)` → per-reg `{open,pending,notSafe,since}`
  drives the cards. Endpoints (any Vehicles user): **GET /fleet/defects?reg=&status=&includeResolved=1**
  (flat list + summary — powers the panel + central table), **POST /fleet/defect-status**
  `{key,status?,note?}` (set one), **POST /fleet/defects-resolve** `{reg}` (bulk:
  stamps the legacy timestamp AND explicitly resolves each current defect on the van).
  `/fleet/vehicles` now returns **`defectOpen`/`defectPending`/`defectNotSafe`/`defectSince`**
  per card (was defectItems/defectChecks — REMOVED). Front-end (vehicles.html): red
  **⚠ N defect** / amber **⏳ N pending** / **🚫 Not safe** chips (each TAPPABLE →
  the van's defect panel), a **🔧 Manage defects** button on the card + deep-dive, a
  clickable **Vans with faults** tile AND a red **#defectBanner** at the top — all
  open **`openDefectsModal(reg?)`** (scoped to one van, or ALL vans grouped by reg
  when no reg). The modal = Open/Pending/Resolved filter tabs (with counts), each
  row shows the label + driver's note + Open/Pending/Resolved pills (tap to set,
  auto-saves) + an office-note input (saves on blur), plus **✓ Resolve all on this
  van** when scoped. Changes set `DEF_DIRTY` and re-flow the cards on close.
  `hasDefect`/`hasOpenDefect`/`defectTags`/`resolveDefects`/`openDefectsModal`/
  `setDefStatus`/`saveDefNote` are the helpers; no schema change (app_config only).
- **MOT / tax / service "booked / in hand" (Aug 2026)** — the same pending idea now
  covers renewals. A due MOT/tax/service tag on the card is **tappable** → a small
  modal (`openRenewalModal(reg,type)` → `setRenewal`) marks it **booked / pending**
  with a note ("booked 5 Sep") or clears it. Stored in app_config
  **`fleet:renewalack:<tid>`** = `{ REGNORM:{ mot:{note,by,at}, tax:{}, service:{} } }`
  via **POST /fleet/renewal-status** `{reg, type:"mot"|"tax"|"service", status:"pending"|"open", note}`.
  **Auto-stale:** an ack is only honoured while the item is still due (mot/tax
  `daysToDate<=30`, service status warn/bad) — a renewed date clears the amber on its
  own; `/fleet/vehicles` returns `motPending`/`taxPending`/`servicePending` (the note,
  or true) computed with that gate. A pending item shows an amber dashed **📌 booked**
  tag. **Banners consolidated + calmed:** the separate red `#defectBanner` is retired;
  `renderBanner()` (`#fleetBanner`) is now the ONE attention banner and is
  pending-aware — RED only lists items that genuinely need action (open defects,
  unbooked services/MOT/tax), while anything booked/in-hand drops to a calm amber
  "📌 In hand" line (`.fleet-banner.pend` / `.fb-seg.pending`); when EVERYTHING
  outstanding is in hand the whole banner is amber, not red. Fault segments open the
  defect modal; renewal segments open the renewal modal.
  **Renewals appear IN the "Manage defects" panel too (Aug 2026):** `buildRenewalRows`
  folds each due MOT/tax/service into `openDefectsModal` as a row (kind `renewal`,
  synthetic key `renewal::REG::type`) with **Open / Pending / ✅ Completed** controls
  (no "Resolved" — completing renews it). Open/Pending post to /fleet/renewal-status;
  **✅ Completed** opens `openRenewalComplete` → asks for the NEW date(s) (MOT expiry /
  tax due; service = date serviced + mileage-at-service + optional next-due) → **POST
  /fleet/renewal-complete** `{reg,type,date,miles?,nextDate?}` which writes the renewed
  date onto the vehicle (mot_due / tax_due, or last_service_date+last_service_miles,
  next_service recomputed) and clears the ack, so the item drops off. The card's quick
  renewal prompt also has a ✅ Completed button. renewalRow/setDefStatus/saveDefNote
  branch on `d.renewal`; the all-vans panel now surfaces renewals even for vans with no
  van-check defect.
- **Booking an MOT/service auto-makes a scheduler job (Aug 2026)** — marking an MOT or
  service **booked** with a date now creates a real SLA job assigned to the van's
  **current driver**, on the scheduler for that day, at the chosen **garage**.
  - **Managed garages** in app_config **`fleet:garages:<tid>`** = `[{id,name,postcode,
    lat,lng,collectsFromHQ}]` — GET **/fleet/garages**, POST **/fleet/garage**
    (postcode geocoded via postcodes.io on save), POST **/fleet/garage-delete**. A
    garage with **`collectsFromHQ`** sites the job at HQ (**PO15 5RQ**) since they
    collect the van. Managed from vehicles.html "🔧 Garages".
  - **The job** = `createOrUpdateJobFromPayload` with **`fleetRenewal:true`** (new: no
    priority, no SLA target, all four gates OFF — like a project), stable id
    `fleetsvc:<REGNORM>:<mot|service>`, `reference "MOT — <reg>"`, `vehicleReg`+
    `renewalType` stamped, site = garage (or HQ). The client sends an absolute
    `scheduledAt` (built from date+time in London) + `apptDate` + `durationMinutes` +
    `garageId` on **/fleet/renewal-status** `status:"pending"`. The job id is stored on
    the ack. Unbooking (open) or completing DELETES the appointment job
    (`removeRenewalJob`). tax stays a plain booked flag (no job).
  - **Auto-reassign on driver change**: `/fleet/assign` calls **`reassignRenewalJobs`**
    → any FUTURE booked MOT/service job for that reg is re-assigned to the new driver
    (via createOrUpdateJobFromPayload id-merge).
  - **No driver → the whole office**: when the van has no assigned driver (at booking
    OR after being unassigned), the appointment job is assigned to **all active office
    users** (`officeUsernames` = profile.staffType==="office") so it's owned, not lost —
    it drops to that single driver again the moment one is assigned. (`clearEngineers`
    is only the fallback when there are zero office users.)
  - **Holiday clash**: `/fleet/vehicles` overlays **`approvedLeaveInRange`** (imported
    from holidays.js) — if the current driver is on approved leave on the appointment
    day it returns **`motClash`/`serviceClash`** `{date,driver}`. Surfaced CLEARLY (not
    a popup): a **red ⚠ "driver OFF"** tag on the card, a red clash line in the panel
    renewal row, and a red **🚫 "<reg> — MOT <date>, driver OFF"** banner segment. Also
    `motAppt`/`serviceAppt` `{date,garage,jobId}` for the "📌 booked <date> @ <garage>"
    display. fleet.js imports `createOrUpdateJobFromPayload`+`reconcileRelease` (sla.js)
    and `approvedLeaveInRange` (holidays.js). vehicles.html: openGaragesModal/garageForm,
    openRenewalModal (rich date/time/garage for mot/service; simple for tax), bookRenewal.
- **Van check history + Van handovers** (page **vehicle-checks.html?reg=**,
  reached from a 📋 Checks button on each card + the deep-dive):
  - **Van checks** — **GET /fleet/vehicle-checks?reg=** returns every completed
    weekly check for that reg from the shared `vehicle_checks` table (skips
    excluded), with photos (ASSET_BUCKET keys served by the public /asset-image
    + /asset-thumb). The page groups them into **collapsible month dropdowns**;
    tapping one opens its photos + checklist answers (labels resolved from
    /vancheck/settings).
  - **Van handovers** — a NEW detailed condition check sent to a newly-assigned
    driver. Table **vehicle_handovers** (self-migrating; status
    pending|done|cancelled|superseded). Template = checklist + **equipment**
    (Spare wheel / Jack / Tyre tools / Locking wheel-nut key… as separate items) +
    photo slots; **customisable** on van-checks.html ("🤝 Handover template"
    button, FullAccess) via **GET /fleet/handover/template** (any Vehicles user) +
    **POST /fleet/handover/template** (FullAccess; item id = slug(label)), stored
    in app_config `handover:template:<tid>` (defaults in fleet.js until edited).
    The vehicle-checks.html handover detail labels answers by the CURRENT template
    but falls back to the raw id, so a later template edit never hides old records.
    The driver form **van-handover.html** (modeled on van-check.html: OK/Defect
    + Present/Missing toggles, interior/exterior condition, a **damage log**
    [{note,photo}], photo slots, mileage, safe-to-drive, and a **required drawn
    signature**; IndexedDB draft). Photos + signature → ASSET_BUCKET under
    `handover/<user>/<id>/…`.
    - **Trigger:** assigning a driver in vehicles.html pops **"Send a Van
      Handover to <driver>?"** → **POST /fleet/handover/request** {reg,username}
      creates a pending row + pushes the driver (sendToUser).
    - **Required + push + attention gate:** pending handovers surface in
      main.html's blocking attention gate via **GET /fleet/handover/attention**,
      as a note with **maxSnooze:1** (one 4-hour snooze then enforced — stricter
      than the van check's 2×). The gate now honours a per-note `maxSnooze`
      (defaults to SNOOZE_MAX=2). Clears when submitted.
    - Routes: **GET /fleet/handover/mine** (driver's pending one + template),
      **POST /fleet/handover/submit** (assigned driver or FullAccess; stores
      photos/signature, marks done, notifies the requester), **POST
      /fleet/handover/cancel** {id} (admin), **GET /fleet/handovers?reg=** (full
      history + template, for the listing page). /fleet/vehicles returns
      `lastHandoverId`/`lastHandoverAt` (card's direct 🤝 Handover link →
      vehicle-checks.html?reg=…&open=ho<id>) + `pendingHandover` (a "Handover
      pending" card pill). vehicle-delete purges handover rows + their photos.
- **Driver assignment registry** (who drives what, when — the single source):
  `/fleet/assign` POST, `/fleet/current` GET (?week=), `/fleet/assignments`
  GET (?reg=, full history). Table `vehicle_assignments` (open row =
  end_date NULL); also syncs users.vehicle_assigned (van checks read that).
  seedAssignments bootstraps from users.vehicle_assigned first use. 👤 Driver
  + History buttons on the page.
- **Fleet Report** (fleet-report.html — AI-style report from a VelocityFleet
  XLS + driver-score PDF, parsed client-side): `/fleet/report` POST (save
  standalone HTML to R2) / `/fleet/reports` GET / `/fleet/report-delete`;
  `/fleet/drivers` GET/POST (remembered reg→driver overrides for the report).
  **Driver table autosaves (Aug 2026):** the "🧑‍🔧 Vehicle drivers" selects
  (reg → driver for the week) now save the moment one is changed — debounced
  500ms, "Saved ✓" beside the heading, retry on failure, `keepalive` flush on
  pagehide/visibilitychange (NOT sendBeacon — it can't carry the Bearer header
  and the worker takes no `?token=`). Previously they were only written when a
  report was generated, so the table had to be redone every week.
  **Gotcha:** POST /fleet/drivers REPLACES the whole map, and load merges it OVER
  `/fleet/current` (the registry) — so a deliberate "— unassigned —" must be sent
  as an explicit `""` or the registry's driver silently reappears on reload.
  `DRIVER_BLANKS` tracks those, seeded on load from stored blanks so it survives
  a refresh; getDriverSelections() still omits untouched blanks so an unedited
  van keeps following the registry.
  **Auto-save (Aug 2026):** every generated report saves to the portal
  automatically (generate() calls saveReport({auto:true})); the POST **dedupes by
  week range** (deletes any earlier report with the same weekStart+weekEnd) so
  regenerating a week UPDATES it instead of piling up duplicates. The manual
  button is now "💾 Save again" (re-save after edits). The saved-reports list
  (loadPastReports) is **grouped under month/year banners** (`.rpt-month`, keyed
  by weekStart's month, newest first) so a long history is easy to scan.
  **Send van driver scores to engineers (Aug 2026):** scores in the report are
  keyed by reg; each vehicle carries `driverUser` (the assigned engineer). After
  a report generates, a **"📤 Send Van Scores to engineers" modal** auto-pops
  (also a header button) listing each engineer that has a score — checkbox
  (pre-ticked) + colour-coded score — and **POST /fleet/scores/send**
  `{weekStart,weekEnd,scores:[{username,reg,score}]}` (Vehicles) files each to
  **table `driver_scores`** (PK tenant+username+week_start, re-send updates) and
  **push-notifies** each engineer (sendToUser → /my-van-scores.html). Engineers
  see their OWN history at **my-van-scores.html** (hero = latest, grouped by year)
  via **GET /fleet/scores/mine** (any session, own rows only — placed BEFORE the
  fleet canFleet gate so field users without Vehicles perm can read it). A field
  notice: **route.html** shows a dismissible "new van score" banner when **GET
  /fleet/scores/unseen** `{latest}` beats the local `mlVanScoreSeen` marker
  (my-van-scores + the ✕ write it, mirrored to /prefs `vanScoreSeen`). Pool vans
  (no single assigned engineer) are excluded from the recipient list. The page is
  deliberately NOT a menu tile (only reached via the notification/banner).
  Pool vans: mark a reg "🚚 Fleet/pool" → per-day allocate-to-driver dropdowns
  saved to `/fleet/pool-alloc` (app_config `fleet:poolalloc:<tid>`,
  key `REG|YYYY-MM-DD`→username); the van timesheet uses these per-day.
- **Van timesheets** (van-timesheet.html — office-timesheet style, door-to-door
  pay): `/fleet/timesheet` GET/POST (table `van_timesheets`), `/fleet/paycfg`
  GET/POST (app_config `fleet:paycfg:<tid>`; defaults morningCap 30 / homeCap
  30 / lunch 30 / thresholdH 6, per-user overrides). Pay = span − min(cap,
  commute leg) each end − lunch (if span ≥ threshold). Auto-filled from the
  fleet report's door-to-door hours; editable (leaving-site vs arriving-home
  toggles recompute live).
- Legacy `vehicles.jamie-def.workers.dev` is now import-only; the standalone
  /vehicles and /fsm sub-app folders are separate and unmigrated.

## Tomorrow, project teams and Raise PO on the Projects page (routes/tomorrow.js + tomorrow.html + projects-live.html — 29 Dec 2026)
Jamie: Fallback "has never worked very well"; some people only do project work — "leave them in a project until I change
it, appearing to them at 5pm the night before"; people across several projects "need the project jobs assigned to them to
be able to raise PO's"; "minimal effort from myself or the office". **Tomorrow REPLACES Fallback once switched on. It went
live SWITCHED OFF — only a director switches it on, after checking each person's setting.** Test:
`node --no-warnings worker/tools/test-tomorrow.mjs` (106 — real tomorrow + sla + po handlers on two in-memory SQLite DBs,
the clock set by the test, `fetch` stubbed; made-up people and projects).
- **Why Fallback failed (live data, Dec 2026):** nearly everyone was on its omit list; the configured fallback jobs pointed
  at a finished project / a job already assigned (a fallback only works once); it ran at 19:00; project people had blank
  scheduler days on roughly half of working days; engineers could only raise a PO from a job card.
- **Three app_config blobs** (never mix writers): `sla:tomorrow:<tid>` = settings `{enabled, start "08:00", hours 8,
  yardProjectId, notify[], people:{<normId>:{mode, projectId?, withUser?, withAlt?}}}` (office-written);
  `sla:tomorrow:picks:<tid>` = one-tap choices `{day:{<day>:{<normId>:{kind,…}}}, withSwitch:{<normId>:{user, day?}}}`;
  `sla:tomorrow:state:<tid>` = `{warn, apply, told}` (timer-written). `notify` blank = `sla.FALLBACK_NOTIFY` (the three directors).
- **Per-person `mode`** (`MODES`): `project` (stays on one project until changed) · `follow` (carries on wherever they
  were last — evidence over 28 days: booked jobs, then SiteLog scans at a project's site, then Daily Labour days; latest
  day wins) · `reactive` (suggest a day of unbooked jobs near them) · `with` (works with a lead) · `out`. No setting =
  listed as "No setting yet", nothing made.
- **`buildPlan(env,tid,day)`** → one row per FIELD person with `state`: `off` (leave / a block over the start) · `booked`
  (already has a real job) · `notin` · `unset` · `out` · `with` · `auto` (carrying on, nothing to decide) · `set` (their
  day job is made) · `decide` (+ `suggestions[]`, `first:true` on the top one). Suggestions, best first: reactive people
  (and carry-on people whose last day was reactive) get a **day of jobs** first; then the project they were on last →
  other live projects they've been on → the yard. The day of jobs comes from ONE `sla.autoScheduleDay` run for everyone who
  needs a decision (explicit durations — no AI; a fair share each when work is short), so the same job is never offered twice.
  Postcodes are looked up in ONE `geocodePcBulk` call (never one per job — a plan used to make ~70 outside calls); a day
  that is more driving than working is not suggested; a person with no home postcode in Users Admin gets no nearby jobs
  and the card says so (`note`). Unbooked pool = unassigned, undated jobs at Pending / Co-op Pending / Scheduled (not
  projects, certificates, audits, or anything with a subcontractor). Checked against a copy of live data before go-live.
- **The timer `sweepTomorrow`** (every 5-min cron tick, London time, working days = Mon–Fri not a bank holiday):
  **15:30** one message to `notify` (only the people who need a decision, + who is carrying on / with whom / unset;
  "✅ covered" when nobody does), actionable tag `tomorrow:<day>`; **17:00** `settle()` makes each still-empty person's day
  job (their project, or the FIRST suggestion — real reactive jobs are assigned to them) and tells the directors who was
  auto-decided. Friday's run targets Monday. After that first run the whole plan is re-checked only on the half hour to
  22:00 (hourly 08–20 on a weekend / bank holiday) — `lateDue` — and a late settle only ever makes place-holder day jobs,
  never hands out reactive work. `mirrorMates` + `tidyDayJobs` run every tick (cheap, date-indexed reads).
- **The day job** = id **`tm:<normId>:<YYYY-MM-DD>`**, a normal project job (`projects-api.projectJobBase`) or the yard
  (plain job, `storeType:"projects"`, PO15 5RQ, or `yardProjectId`), `fallback:true` + `tomorrow:{day,kind,for,by}`,
  release `{mode:"dayBefore",hour:17}` (Friday's shows Sunday 17:00), 08:00 for 8h, no paperwork gates. It **steps aside**
  when the person gets a real job that day (`engineerHasOtherJobThatDay` — now per engineer; a job its engineer has STARTED
  never steps aside — `autoJobStarted`) and **comes back** if that job goes (`tidyDayJobs`). **20:00**: opened → Complete
  (+ its open time segment closed, `auto_closed=1`); never opened → "Closed Jobs" (greyed on the scheduler); stepped aside
  all day → deleted. A day job deleted by hand is not re-made (`noteDeleted` writes a `none` pick). A project marked
  complete puts anyone parked on it back on the list.
- **While switched off:** `/plan` is a preview, `/decide` → 409, the timer only tidies day jobs already made, and a "stays
  on" setting puts nobody on a team. `sla.tomorrowIsOn` makes `sweepFallbacks` return early and the scheduler's 🛟 Fallbacks
  button open tomorrow.html instead.
- **Works with (a pair)** — `job.mateOf = {<mate normId>: <lead username>}` (threaded through create/patch; `pruneMateOf`).
  `mirrorMates` keeps the mate on exactly the jobs the lead has today + the next working day (`sla.addEngineerToJob` /
  `removeEngineerFromJob`, compare-and-swap writes — a failed write is retried next tick): never college jobs, fleet
  appointments or a lead's stepped-aside day job; not when either is on leave; a day chosen for the mate by hand wins; ONE
  push per day ("Tomorrow you're with …"), not one per job. In `patchJob` a status tap by EITHER sets the partner's slice
  too (`pair:true`), so a job is never left open on one phone; notes/photos/RA/signature are the job's own (shared).
  **Time stays separate:** `trackPairTime` opens/closes the partner's `job_time_segments` only if they have started their
  day (a `shifts` row with clock_on and no clock_off). Daily Labour: `tomorrow.withLeadOn` → card-only `d.withLead` →
  "👥 Was with … that day" + a button that runs the existing mate-match once the lead's day is confirmed (own rate, no
  second fuel). One-tap switch to `withAlt` for the day or until changed back (`picks.withSwitch`); lead off → the mate
  is `decide` with the other lead first. A side that only followed taps (never tapped by the mate) is not "started", so
  switching leads takes them off cleanly. Ordinary two-person jobs are untouched (no `mateOf`).
- **Fixed in passing (live for every shared job):** on a 2+ engineer job, time tracking now follows the ACTOR's own status,
  not the job's rollup — before, a second engineer starting a job the first was already on recorded no time, and the first
  one's clock didn't stop when they finished first. And "In Progress" no longer demands a risk assessment on a job whose
  `requiresRA` is false (`raRequiredFor`, mirrors the job page) — project jobs could never be set In Progress before.
- **Project teams** (live straight away, not behind the switch) — `buildTeams`: anyone who has genuinely HAD a job on the
  project (`hadJob`: on/before today, or already visible to them — a hidden future day doesn't count) · anyone set to stay
  on it in Tomorrow (only while switched on) · `projects.data.team.add` minus `.remove` (office ticks). Live projects only.
  `teamProjectsFor(env,tid,username)`. GET/POST `/tomorrow/team` (office); the **👷 Team** card on project-hub.html.
- **Raise PO lives on the ONE Projects page — there is NO "My projects" tile or page (29 Dec 2026, Jamie: "I don't know
  why we have My Projects when we already have Projects. It's too much").** Most engineers already hold the Projects
  permission, so a second tile was a duplicate. `my-projects.html` is now only a redirect to `projects-live.html`; the
  `MyProjects` tile is gone. **projects-live.html** for a FIELD engineer also reads `GET /tomorrow/my-projects` (any
  session — the person's live team projects + today's job): those projects sort first and carry **🧾 Raise PO** →
  `po-raise.html#mlpo=<base64url {projectId, project, number}>` (project filled in and locked) + "Open today's job".
  An engineer WITHOUT the Projects permission still gets the page (main.html shows the Projects tile to every field
  user, not Story users) — it lists just the projects they are on, with no tabs and no link into the project page
  (`teamOnly` cards; the same for a team project hidden from them by `visibleTo`). Office users see the page exactly as
  before (no Raise PO — they raise from the PO system). The shortcut at the top of engineer-jobs.html says "🏗️ Projects".
  **Don't add a second projects tile or page for engineers — put it on projects-live.html.**
- **Project POs (po.js)** — `po_log.project_id` (self-migrating). `getRaiseOptions` offers an engineer ONLY their team
  projects; `issuePO` refuses an engineer's project PO unless the project is live AND they are on its team (typing the
  name doesn't get round it); a job-card PO and a van PO are unchanged; the office can raise against anything and a site
  typed exactly as a live project's name is tied to it. Any project PO stores `site = the project's name` + `project_id`,
  and `labour.jobCostsReport` puts a `project_id` PO on that project whatever name is on it. Live check at build: every
  engineer project PO since August came from a job card by someone already on that team — nobody loses anything.
  NB engineers can raise at any hour only because PO config `force_open_ooh` is `1` (it is, live).
- **Endpoints** (`/tomorrow/*`): `GET /my-projects` (any session); office (`canSeeMoney`): `GET /plan?day=`, `POST /config`
  (`enabled` director-only; `start`, `hours`, `yardProjectId`, `person:{username, mode, projectId, withUser, withAlt}`),
  `POST /decide {username, day, kind: project|yard|jobs|none|with|clear, projectId?, withUser?, scope: day|always}`,
  `GET/POST /team`. Page **tomorrow.html** (scheduler 🛠 Tools → 📅 Tomorrow; no tile or sidebar entry — avoids a
  portal-config sweep): tabs "The day" / "Each person's setting"; sections Needs a decision · Carrying on · Working with
  someone · Already booked · Off · No setting yet.
- **Not built:** moving old POs filed under variant site names onto their project; clearing out old closed day jobs (one
  per project person per working day — they add to `sla_jobs`); the two live projects sharing one P-number are still two.

## Van condition checks (routes/vancondition.js + van-condition.html — 29 Dec 2026)
A DIRECTOR looks round each van at the office: how it is kept, kit on board, dents and scratches. Separate from the
driver's weekly check (vancheck.js) and the handover (fleet.js). **Full Access only on every route** — which van is next
is meant to be a surprise. Reached from Vehicles → 🛠 Tools → 📸 Condition checks. Test:
`node --no-warnings worker/tools/test-van-condition.mjs` (44).
- **Table `van_condition_checks`** (self-migrating; `reg` = regKey; one draft per van by a unique partial index). `photos` JSON is
  written one slot at a time with json_set; `data` JSON = `{mileage, note, scores, items, marks, below, driverPresent,
  signature}` from the autosave — kept apart so an upload and an autosave can't undo each other.
- **First check** (`kind:"first"`) = announced, records marks already there (nobody's fault), and its scores are that van's
  STANDARD; a later score lower than it is `below`. Inside photos sit beside the first check's, outside beside the last one's.
- **After that one per calendar quarter**, picked at random (`vancond:pick:<tid>`, kept until done). A van with no first check is
  never picked.
- **Marks carry forward** until ticked Repaired (they cannot be dropped by leaving them out); a new mark is stamped with everyone
  who had the van since the last check (`vehicle_assignments`). Facts on carried marks and blame are server-side only.
- **Previous answers** — GET `/past?id=` (`pastAnswers`, pure): every weekly / one-off / handover answer about the van per
  question, newest first, with who, when, note and the driver's photo. Questions match by id, else wording (`sameThing`). Marking a kit item
  Missing shows, and stores as `lastHad`, who last said it was there ("Not required" does not count). Kit list = the
  `equipment` in `vancheck:settings`.
- Photos: JOB_FILES `vancondition/<tid>/<REG>/<id>/`, opened only by signed GET `/van-condition/photo` (public route, refuses
  without a signing secret). `/vehicle-delete` purges them (`purgeVan`).
- **Phone-first saving (29 Dec 2026):** every answer and photo goes into IndexedDB `mlVanCond` (`d` drafts, `p` photo queue, keyed by user) BEFORE it is sent; photos send one at a time and retry; reopening the check (even with no signal) restores it all. Each `/save` + `/finish` carries `rev` + `known`; an unseen stored rev → 409 `conflict` and the page asks which version to keep. Uploads carry `pid` (same shot re-sent = same file) + a 400px `thumb` stored at `<key>.thumb`; the page shows ONLY the small copies (`/photo` falls back to the full one). Camera runs in the page (getUserMedia), native picker only as a fallback — never go back to opening the phone's camera app first. A shot on screen when a call comes in is kept.
- `/notice` pushes the first-check notice to everyone currently assigned a van. A finished check is locked; the newest can be reopened.
- **Wording rule from Jamie: drivers are asked to KEEP the van clean (a standard), not to clean it (a chargeable task).**
- Not built: no reminder when a quarter is running out.

## Chapplins customer (routes/chapplins.js + chapplins.html + chapplins-compliance.html — Aug 2026)
A whole customer (Chapplins Lettings) built from their emailed **job-report PDFs**,
imported via the **Microsoft 365 / Outlook connector** across THREE senders —
`support@`, `ashley@` and `kerry@chapplins.co.uk` (the job emails are structured:
Tenant ref/Name/Property/contacts/Job Number/Date/Description; resumable
checkpointed extraction subagents + a three-way merge script lived in the session
scratchpad — merge3-chapplins.mjs). Modelled as a full customer like Co-op/Fareham
— NOT a silo. **Live totals (20 Aug 2026): 123 sites · 76 tenants (70 current) ·
123 compliance stores · 578 archived jobs**, 0 orphans:
- **Sites**: normal `sites` register, **client=`chapplins`**, numbered **4001–4127**
  (added to the sites.html category dropdown + `ucClient`), currently 123 live
  (unit-level: individual flats + communal areas are distinct sites). Loaded direct
  to D1 (PII stays out of the public repo — never commit customer data). **Duplicate
  communal records were merged** (20 Aug): the same communal area recorded 2–3× under
  slightly different names was collapsed to one canonical site (jobs repointed, not
  deleted) — Woodhouse 4127/4095→4094, Crawford 4074→4109, Andover 4073→4108;
  individual flats were left untouched. **Any new communal-area sweep: merge only
  duplicate COMMUNAL records, never fold flats into their block.** NB Jasmine Court
  4088 and 4044 are TWO SEPARATE buildings (different postcodes PO21 5LT vs 5UR) —
  confirmed by Jamie, do not merge.
- **Tenants** (the genuinely new bit): table **`site_tenants`** (self-migrating;
  tenant_id INTEGER, keyed `id=<client>:<siteNumber>:<slug(ref|name)>`), generic
  per-site tenant with **current + previous history** (`is_current`, first/last_seen
  from job dates → newest = current). Route **/chapplins** (session-gated; manage =
  FullAccess|Compliance|SLAAdmin): GET /chapplins/sites (directory + current tenant
  + job count + compliance due), GET /chapplins/site?number= (tenants current-first +
  jobs), POST /chapplins/tenant (upsert, makeCurrent unsets siblings), /tenant/current,
  /tenant/delete. Real handovers captured (newest=current, older=previous) at e.g.
  4039 (BIS44→BISH01), 4046 (NATH01→CHO202), 4070 (COO600→COOP8), 4077 (MANN12→MANN2),
  4004 (POT140→OLEK01), 4021 (SKRU01→LAI01). 76 tenant rows total, 70 current.
- **Jobs**: 578 job reports live in **`sla_jobs_archive`** (id `CHAP-<jobNumber>`;
  within-sender reused job numbers get a `-2` suffix; `site_code`=numeric site
  number) so each site's **Previous Jobs** tab + the Job Archive search surface them
  for free. Skeletons now; enrich later from Workever.
- **Compliance**: new **`chapplins` scheme** in compliance.js (SCHEME_DEFAULTS/
  SCHEME_LABELS/TYPE_LABELS/canonType) — six landlord cert types **fiveYear(EICR 5y),
  gas(1y), epc(10y), alarms(1y), fire(1y), legionella(2y)**. compliance_stores rows
  (scheme=chapplins, code=site_number; 123 rows, one per live site) created empty
  (no certs in the emails yet — a framework to populate going forward). Page
  **chapplins-compliance.html** = a clone of fareham.html on scheme=chapplins.
  **🔑 column + access modal (Aug 2026):** the key button is always a plain 🔑
  (the "🔑❓" not-set variant read as something being wrong with the site; the
  📍 pin keeps its ❓), and its modal shows **Access instructions only** — the
  "Keys required" and "Site contact" blocks were dropped from both the view and
  the edit form. Any `meta.keys`/`meta.contact` already stored is untouched
  (the save now sends only `access`, and /store-meta merges), so re-adding the
  fields later would show the old values.
  **📍 Fill missing pins (Aug 2026):** all 95 Chapplins sites carried a postcode
  but NONE had a location pin, and 95 by hand is not realistic. A
  **"📍 Fill missing pins"** button in the utility bar (Compliance|FullAccess)
  looks up every store with NO pin via postcodes.io **in the browser** (the same
  lookup the scheduler and sites register use — the worker can't be the one to
  call it) and saves each through the normal **POST /compliance/store-meta**, so
  the linked portal site's lat/lng and its SiteLog geofence move with it exactly
  as if the pin had been dropped by hand. A pin already set is never touched
  (w3w/access/contact survive — the route merges); a postcode centroid is a
  starting point, so rows stay draggable. The outcome goes in a **modal**, not an
  `alert()` — portal-wide `alert` is an MLUI toast and can't carry the list of
  what was skipped (postcode not recognised / no postcode at all). NB 4073
  "Communal Area, 22 London Street, Andover" had no postcode; set to SP10 2PE
  from the two sibling flats at the same address. 4074 (The Crawford Apartments,
  Percy Road, Exeter) still has none. The button is Chapplins-only for now:
  Fareham's 24 stores have no postcodes to look up (2 exceptions) and the Co-op
  chart (eicr-portal.html) has no 📍 column at all. (NB 4073 and 4074 referenced
  above were later merged away as duplicate communal records — see the Sites bullet.)
- **Nav**: 🏠 Chapplins tile on main.html (MAP `Chapplins:["Compliance","SLAAdmin"]`),
  sidebar entry in portal-config, a card on compliance.html → chapplins-compliance.html.
  Hub page **chapplins.html** = the directory (search, per-site current tenant +
  contacts, previous tenants, jobs, links to site-folder + compliance).
- **Ongoing intake (TODO/next):** new Chapplins job emails could auto-import via the
  Outlook connector on a schedule (like the Zapier /sla/inbound path) — not built yet.

## FBC job tracker (routes/fbc.js + fbc.html — Sep 2026)
Fareham Borough Council incidents arrive as **Jotform "Mostlane New Incident Form"**
emails and now **auto-create a normal SLA job the moment the email lands**, with a
dedicated FBC tracking area over the top (quotes · costs · invoice month/status · a
per-job conversation log) so nothing is forgotten to invoice. Phase 1 (DONE).
- **Intake (emailtemplates.js `fbc-jotform`):** a deterministic reader (NO AI),
  matched by sender `jotform.com` + subject "Mostlane New Incident Form" + the
  "Quotation Required Before Works" marker. `replyOk:true` so the Jotform "Re:"
  subject isn't dropped by the reply-guard. Parses Site (the pill = the register
  `site_name`), Site Address (street/postcode/what3words/hours), Priority ("P3
  (7 Days)"→"Priority 3"), Reported By, Job Title, Brief description, and the
  Quotation-required Yes/No. `reference = "FBC-"+djb2(site|reporter|desc|priority)`
  (content hash → a re-delivered email upserts the SAME job, never a duplicate).
  `siteLookup:{client:"fbc", address:site, postcode}` resolves the FBC site
  (postcode-first) to stamp `siteCode`. A sibling **`fbc-jotform-digest`** template
  drops the weekly "Weekly Incident Report Update" summary. DEFAULT allow-list adds
  `jotform.com`.
  - **"Other" site + plain-text forwards (15 Oct 2026):** on a forwarded Jotform the
    dropdown fields (Site, Priority) render label-on-one-line / value-on-the-next, and
    when the reporter picks **"Other"** the real place is in the **`"Other" Site
    Address`** line — so the old same-line `Site`/`Priority` regexes read nothing and
    the job stuck in review with a blank site AND blank priority (two live examples,
    both the cricket club). `fbcJotform` now reads Site + Priority same-line OR
    next-line, and on "Other"/blank takes the address block's leading place-name
    ("Fareham and Crofton Cricket Club") + postcode for the lookup → auto-matches the
    known FBC site. **A genuinely unknown place is NO LONGER held for review:** the job
    is created with the address as its site name (work never lost) and **emailjob raises
    a "📍 Link to a site" task** (category "Fareham sites") so the office ties it to /
    creates the proper site — the same create+task path now also covers an unmatched
    **Chapplins** property ("Sites to link"). **These tasks go to the WHOLE OFFICE and are
    SHARED** (`createIntakeTask` posts `assignee:"@office", shared:true`) — they show on
    every office user's My Tasks and the first person to press Done clears it for everyone
    (see the /tasks/inbound section). Gated on `r.siteLookup && siteMatched===false`,
    so Concerto jobs (site by code) never trigger it. Tests in test-email-intake.mjs
    ("fbc 'Other'…" + "chapplins unmatched → link to a site task").
- **emailjob.js** calls **`recordFbcJob`** (writes the `fbc_meta` marker + carries
  the incident fields, never clobbering office-entered cost/PO/quote/invoice on a
  re-delivery) and **`appendFbcMessage`** (logs the incident email; dedupe by
  message-id) after the job is created/updated. `matchTemplate` now runs BEFORE the
  reply-guard so `replyOk` templates survive.
- **routes/fbc.js** (mounted `/fbc`; office = FullAccess|SLAAdmin|Compliance;
  tenant_id INTEGER, always `Number(tid)` — dodges the '1.0' quirk). Tables
  (self-migrating via `onceMigration`): **fbc_meta** (one row/job: quote_required,
  quote_status, quote_amount, cost, po_number, invoice_month, invoice_status,
  invoiced_at, invoice_ref, reported_by/job_title/w3w/site) + **fbc_messages**
  (conversation log). Routes: **GET /fbc/list** (rows = fbc_meta LEFT JOIN sla_jobs,
  PLUS jobs at FBC sites with no meta [manually raised], message counts, derived
  `invoiceState` invoiced|not_required|to_invoice|open, + `months` seen), **GET
  /fbc/job?id=** (one job + its messages), **POST /fbc/meta** (upsert cost/PO/
  invoice/quote fields; marking `invoiced` auto-stamps invoiced_at + the month),
  **POST /fbc/message** (add a note). `fbcSiteCodes` = `sites WHERE client='fbc'`.
- **fbc.html** (🏛️ FBC Jobs tile `FBC:["FullAccess","SLAAdmin","Compliance"]`,
  sidebar item, in _headers no-cache) has TWO tabs:
  - **📋 Jobs** — summary tiles + filter chips (All · ⭐ Quote required · Active · To
    invoice · Invoiced); "All" view breaks out ⭐ Quote-required, 🧾 To invoice, 🔧
    Active, ✅ Invoiced (grouped by month w/ totals). Each job expands to
    inline-editable cost/PO/quote status+amount/invoice status+month/ref (autosave
    "Saved ✓") + a conversation log with an add-note box + "Open job card →".
  - **📋 Jobs is a compliance-style TABLE (17 Oct 2026, Jamie: "easier to read… see jobs
    which came in as new incidents and are not yet complete")** — sticky navy header,
    sticky Site column, zebra rows, sortable headings (Site · Received · Days · Job · Priority
    · Job status · Engineer · Quote · Cost · Invoice). **Default filter "🆕 Live — not
    complete"** (= `invoiceState:"open"`: on the board, not finished; red summary tile);
    chips Quote required / To invoice / Invoiced / All + a search box. Live rows carry a blue
    left stripe (quote-needed amber); a Pending job with no engineer reads "🆕 Pending"; the
    Days cell goes green ≤7 / amber ≤14 / red after. Tap a row → the same editor (cost/PO/
    quote/invoice + conversation) opens beneath it, pinned to the visible width. HTML only.
  - **Incidents vs planned tests + finished categories (17 Oct 2026, Jamie: "a lot of
    these are flick tests or 3hr tests… if they didn't come in via email they haven't been
    received").** `/fbc/list` rows now carry **`kind`** = `email` (fbc_meta source jotform/
    backfill — the incident email), `planned` (job flags emTest/pat/elecTest/pump OR a
    description matching flick test / drain down / EM / PAT / EICR / fixed wire / 5-year —
    work WE booked) or `office` (raised by the office); **`receivedAt`** (the email time for
    `email`); and **`finished`** — which now honours the office's custom `done:true`
    categories ("FBC Works Completed", "Compliance Complete"), previously read as LIVE.
    The page's Type column shows 📨 Email / ✍️ Office / 🔦 Planned; the Date column says
    what the date IS (received / raised / booked / not booked); Days only counts incidents.
    Default filter "🆕 Incidents — not complete" excludes planned work; a separate "🔦 Planned
    tests" chip lists unfinished planned tests.
  - **🧾 Invoicing (Sep 2026 — Jamie's monthly-invoice ask)** — a month-by-month
    worksheet. **Every FBC job defaults into the month it was RECEIVED** —
    `effMonth(r)` = `r.invoiceMonth` if set, else the month of `raisedAt`
    (created_at) — so nothing has to be touched to appear. A ‹ Month Year › navigator
    flicks calendar month by month (defaults to the latest month that has jobs). The
    table (Site · Job · Received · **Cost £** · **Invoice status** · **Sheet (month)**)
    autosaves each cell via POST /fbc/meta: set a cost, mark To invoice/Invoiced/No
    invoice, or **move a job onto a different month's sheet** (the `Sheet` month input
    → sets `invoiceMonth`, so it drops out of the received month and onto the chosen
    one). A running **Total £** + counts head the month. **Excel export** (real
    `.xlsx` via the new **`ml-xlsx.js`** — `window.MLXlsx.download(name, sheets)`, a
    dependency-free stored-zip OOXML writer, values-only, leading-zero site codes kept
    as text, £ number format, bold totals): **⬇ Export month** (one sheet) and **⬇
    Export all** (an "All FBC jobs" sheet with a Month column + one sheet per month,
    each with a totals row). `ml-xlsx.js` is reusable for any table→xlsx elsewhere.
- **Tracking-only records (28 Sep 2026 — 18-month back-fill):** an `fbc_meta` row can
  now exist with **no live SLA job** (a historical incident logged for the invoicing
  record, not put on the board). `fbc_meta` gained **`description`** + **`raised_at`**
  (self-migrating ALTERs) so a meta-only row shows its incident detail and sits in the
  right invoicing month without an `sla_jobs` row; `shape()` falls back to them, and a
  row with no linked job derives **`invoiceState:"to_invoice"`** (the actionable bucket)
  instead of "open". `/fbc/meta` accepts `description`/`raisedAt`/`siteCode`/`siteName`/
  `reference` edits. NB the `/list` query aliases `j.description AS j_descr` — selecting
  a bare `j.description` alongside `m.*` clobbered the meta's description on a meta-only
  row (fixed). **Back-fill:** Jamie's 18 months of "Mostlane New Incident Form" Jotform
  emails were read from the mailbox (Outlook connector) and **58 tracking records**
  loaded straight to D1 (`source='backfill'`, `job_id='FBCH-<djb2>'`, customer/officer
  data D1-only — never the repo). Dedup: 6 incidents that already had a manual portal
  job (all ≥20 Aug 2026 — the oldest board job) were skipped; 4 form-setup test
  submissions + duplicate `Fwd:` copies were excluded. 6 records are "Other" sites with
  no FBC code (Bandstand West St, Innovation Centre, cricket club, leisure centre,
  Melvin Jones House, Collingwood Court) — full address kept as the site name. To
  re-run/extend, insert more `fbc_meta` rows the same way (deterministic `FBCH-` id =
  idempotent); the intake go-live is still the Outlook rule below.
- **Tests:** `node worker/tools/test-fbc.mjs` (module: recordFbcJob/appendFbcMessage
  round-trip, list grouping + invoiceState, meta updates don't clobber intake, dedupe,
  access gating, **tracking-only record: description/raised_at surfaced + to_invoice**)
  + the FBC cases in `test-email-intake.mjs` (Jotform Yes/No, digest
  dropped, Re: survives, same-ref on redelivery).
- **GO-LIVE (manual, one-time):** an Outlook rule on the mailbox that receives the
  Jotform incidents → **forward** (not redirect) the "Mostlane New Incident Form"
  emails from `noreply@jotform.com` to the worker's `jobs@<domain>` intake address
  (same Email-Routing worker as Concerto). Until that rule exists the template is
  dormant.
- **Phase 2 (TODO):** monitor `*@fareham.gov.uk` free-text emails — thread-match to
  an existing FBC job (append to its conversation) or hold a genuinely-new one in a
  review queue (exclude bcpartnership@ / auto-replies / insurance-cert-tender admin,
  no duplicates). **Phase 3:** quote-sent workflow + monthly invoice reminder + fold
  FBC cost into job costing.

## FBC client portal (routes/client.js + client-home.html — external client logins)
An EXTERNAL customer login = a user with `profile.staffType:"client"` + `clientOrg`
(only `fbc` today → compliance scheme `fareham`, `lib/complianceaccess.js ORG_SCHEME`).
Walled server-side: every `/client/*` route is org-scoped, never money, never staff pages;
a client's compliance access is hard-capped at view+download on its own scheme. Created in
**Users Admin** (Staff type "Client (external)" or the add-user wizard) with a role:
- **`clientRole:"compliance"`** — "Compliance chart only": login lands on fareham.html.
- **`clientRole:"jobs"`** — "Compliance + current jobs": lands on **client-home.html**
  (tabs **Current jobs** + **Compliance**).
**Current jobs only (17 Oct 2026, Jamie's spec):** `GET /client/jobs` returns live jobs
at the org's sites (or tagged `clientOrg`) and DROPS anything finished — built-in done
states, Cancelled AND the office's custom `done:true` categories (`finishedTest`);
`/client/job?id=` 404s a finished job. Status shown in plain words (`clientStatus`):
Logged · Booked <date> · Engineer on the way · In progress · On hold · Being quoted.
Descriptions pass `clientDescription` (strips the auto EM/PAT day plan + "🚨 change
status…"/office-only lines). **Previous jobs = later** (would be a separate opt-in list).
**Raising jobs is OFF** unless `profile.clientCanRaise` (no admin toggle yet — set in D1
or add one): `/client/me` returns `canRaise`, client-home hides the "Raise a job" tab, and
`/client/raise`(+`-photo`) 403. The raise form itself is BUILT (site picker, urgency →
priority, photos, office push, confirmation email) — Jamie plans his own incident form to
replace Jotform; this is the natural home for it. Test `node --no-warnings
worker/tools/test-client-portal.mjs` (15). No FBC client accounts exist yet (17 Oct).
**Office updates the client can read (17 Oct 2026):** on fbc.html each job's
Conversation box has **Add note** (internal, as before) and **📣 Update for FBC** (confirm
first) → POST /fbc/message `{jobId, body, toClient:true}` stores an `fbc_messages` row with
`direction:"client"` + new column **`client_visible=1`** (self-migrating). fbc.js
`clientUpdatesFor(env,tid,jobIds)` (exported) feeds client.js: `/client/jobs` adds
`latestUpdate {at,body,by}` + `updateCount` per job (card shows it; a fresh update sorts
the job to the top) and `/client/job` adds the full `updates[]` ("Updates from Mostlane"
in the modal). Only client_visible rows ever reach the client — the incident email and
internal notes never do; `by` is the poster's first name. **POST /fbc/message-delete
{id}** removes a note/update posted by mistake (never an inbound email) — the ✕ on each.
No push/email to the client yet (they see it on next login).
**client-home.html Current jobs is a TABLE (17 Oct 2026, Jamie: "updates clear to them in the
table"):** navy header, zebra rows, columns Site · Job (+ref) · Logged · Status · **Latest
update from Mostlane** (amber box: date/time · first name · text, "+ N earlier updates — tap
to see all"; "No update yet" otherwise); row tap opens the job modal. ≤700px each row
re-flows into a stacked card (CSS grid) so the update is never off-screen; `.wrap` widens to
1180px on desktop.

## Job costing & SiteLog↔Portal integration (costing.js + job-costing.html — Aug 2026)
The big Aug workstream: one **master site register** and a **per-site/per-job
P&L** that unifies labour (SiteLog scans + SLA job-status taps), materials (PO
spend) and project valuations. Direction-of-travel rule: **the portal always
PULLS from SiteLog** — mostlane-api is on `*.workers.dev` so SiteLog→portal
fetch is blocked by Cloudflare 1042; `api.site-log.co.uk` is a custom domain and
IS fetchable server-side, so the portal calls it (via SITELOG_ADMIN_SECRET).
- **Site register** (`sites` table + `app_config` `site_aliases`,
  `site_reg_ignore`, `site_reg_ext`): active/archive, **merge** (alias a name →
  a canonical site; resolveSite/resolveSiteCode use byNorm+byCode+aliases),
  candidates harvest. **Front-end (Aug 2026): folded into sites.html** — the
  standalone sites-register.html is now a redirect to sites.html; its two unique
  tools (Candidates + Merge/aliases) live behind the **"🧹 Tidy & merge"** button
  in the Sites toolbar (gated FullAccess|SLAAdmin|TimesheetAdmin, same as the
  register endpoints). Candidate **Add** opens the normal Sites edit modal
  prefilled with the name (so you set category/number/pin properly), **Merge**
  opens a canonical-site picker (POST /sites/register/merge), **Ignore** →
  /sites/register/ignore; aliases list has **Un-merge**. Sites is now the ONE
  site hub (directory + add + cleanup). sites.html reaches the register endpoints
  via a local apiFetch() (MOSTLANE_API + Bearer). **Coordinates→SiteLog:**
  /sites/register/add+update accept {lat,lng}, store in the site's data JSON, and
  push a geofence to SiteLog (`/bulk-add-sites`, radius 500); the page has lat/lng
  fields + "📍 From postcode" (postcodes.io) + per-row "Set location". **Pin-drop
  map (Aug 2026):** sites-register.html loads Leaflet (CARTO Voyager tiles) and a
  shared `openPinMap()` modal — a "🗺️ Drop pin" button on the Add card + the per-row
  "Set location" button both open a tap/drag map (postcode jump box) to place the
  exact geofence point; on save it fills addLat/addLng (Add) or POSTs
  /sites/register/update (existing). Adding a site with NO coords now warns
  ("SiteLog won't recognise it for sign-ins") before proceeding, so a site rarely
  reaches the register without a geofence. Only lat/lng present → geofence pushed.
  **Unified add (Aug 2026):** the register's "Add a site" now uses the SAME
  canonical **`/add-site`** endpoint (sites.js) as the Sites page modal, not the
  lightweight /sites/register/add — so it gets a **Category** dropdown (retail/els/
  els_private/cobra/wenzels/fbc/projects) + a **Site/store number** field, project
  auto-numbering, customer creation and the SiteLog push, identically from either
  page. **Projects** are auto-numbered server-side: `/add-site` with client=projects
  and no siteNumber assigns `nextProjectNumber()` ("P0001") and uses it as BOTH
  job_number AND site_number (the number box is hidden for Projects on the register
  add). Non-projects still require a typed site number. /sites/register/add is kept
  only for the candidate quick-add (harvested names, client "general").
- **Labour reconciliation** (`job_time_segments` = SLA status capture, primary;
  `sitelog_scans` = optional pushed scans; buildDay clips scans to non-overlap).
  **Runaway-session clamp:** any segment (open OR "closed" only when the next job
  was tapped days later) longer than **14h** is clamped to a forgot-to-finish
  close on its start day + flagged auto-closed — in BOTH buildDay (costing.js)
  and jobTimeAuto (timesheets.js). Stops a stale "In Progress" job billing days.
- **GET /costing/summary** — per-site card data. Folds in: **SiteLog /job-costing**
  (authoritative per site+person; employees=linked portal users costed at PORTAL
  rate+fuel, subcontractors=SiteLog's own cost; the person's SLA time at that site
  is dropped to dedupe), **SLA labour** (portal rates), **PO spend** (PO_DB
  po_log). Each site returns: laborCost, poTotal, grandTotal, engineers[] (with
  `src` sitelog|sla|mixed, `visits`=on-site days), `suppliers[]` (spend per
  supplier), `series` (spend-over-time, bucketed day/week/month over the site's
  OWN active date span — NOT the requested range, so "All time" isn't one spike),
  `key` (stable id), and `fin` (project financials, below). Also returns
  `sitelog:true/false` (false = SiteLog unreachable → SLA-only, banner shown).
- **Project valuations** (`app_config` `proj_fin` per site key): contract value,
  N valuations planned, each valuation {amount,date,note,final}. computeFin
  returns valued, cost, position (valued−cost), margin%, remaining, **suggested
  next valuation** (max of break-even and even-share, capped at remaining),
  per-valuation **cost-vs-profit at the time** + running profit, **costSinceLastVal**
  (reconciles last valuation's running profit to current position), and
  **retention** (5% interim; on the `final` valuation the 5% releases and 2.5%
  of project VALUE is held). POST /costing/fin, /costing/fin/valuation(+/delete).
- **View prefs** (`app_config` `costing_prefs`): pin / hide / drag-order site
  cards (shared across admins). GET/POST /costing/prefs.
- **Engineer aliases** (`app_config` `eng_aliases` = normName→portal user):
  collapse PO/SiteLog name variants into one person (e.g. **"JT"→"John Thorn"**);
  applied across SLA, SiteLog and PO in costing (canonEng). GET /costing/eng-aliases,
  POST /costing/eng-alias(+/delete), GET /costing/po-engineers (distinct PO names).
- **/exceptions** — auto-closed / site-mismatch / archived-site / unmatched-site
  / unallocated / claimed-vs-captured, incl. unmatched SiteLog sites.
- **P4 reconcile** (`reconcileSitelogSessions`, hourly cron + POST
  /costing/reconcile-sitelog): pulls recent SiteLog visits (/admin), and for
  LINKED employees closes an SLA session left open at scan-out + materialises a
  segment from a scan (idempotent via `sitelog_visit_id`). Open (no scan-out)
  visits cost NOTHING until closed; SiteLog's own cron auto-closes them at 16:00
  (day shift) / +12h (evening), after which they're costed.
- **job-costing.html**: range 7d/28d/3mo/**All time**; each card pins/hides/drags;
  **Hidden** tab; **expand a card** → per-job labour-vs-materials doughnut +
  spend-over-time line (inline SVG, no libs), spend-per-supplier, people (hours +
  on-site days + src badge), **project financials** block, and **🔗 Merge into
  another site / ➕ Add to register** (merge any visible site — incl. all-time /
  SiteLog-only names — into a register site). Header links to sites-register.html
  and **sitelog-links.html**.
- **sitelog-links.html** ("People links", FullAccess): two tabs — **SiteLog
  scanners** (set portal_username via /sitelog/update-engineer through the admin
  proxy) and **PO raisers** (set eng_alias). Auto-suggests the matching portal
  user; one portal user ↔ one person per system. This is the manual backfill for
  the auto identity-link (P1).
- **SiteLog↔portal identity (P1)**: opening SiteLog from the portal tile
  (sitelog.html → /sitelog-launch → SCAN_URL#pt=<HMAC token>) makes SiteLog bind
  that phone→portal user (`/portal-link`, stamps people.portal_username). One
  launch per phone, then permanent; cross-origin means it can't be zero-touch.
  Unlinked people are costed on SiteLog's own rate+fuel (fine for subbies).

## D1 `mostlane` tables
users (profile JSON holds poUrl, theme, prefs, rates…), user_permissions,
sessions, devices, login_history, password_resets, holidays(+config/log/
allowance/system_days), assets, asset_transfers, asset_transfer_requests,
sites, customers, sla_jobs, shifts, vehicle_checks, office_shifts, oncall_log,
daily_logs, app_config, portal_keys, key_log, notify_log, audit_log,
**vehicles** (+`specs` JSON [{label,value}] extra fields, +`finance` JSON
financials), **vehicle_assignments**,
**vehicle_maintenance** (categorised, cost-split maintenance log; docs in R2
`vehiclemaint/<tid>/<REG>/…`), **vehicle_handovers** (detailed handover checks
sent to newly-assigned drivers; photos+signature in ASSET_BUCKET
`handover/<user>/<id>/…`), **fuel_entries** (fuel-card fill-ups → per-vehicle
MPG + running cost), **van_timesheets**, **sla_jobs_archive**
(imported job history — separate from live sla_jobs), **eng_timesheets**,
**eng_invoices** (engineer weekly timesheets + self-employed invoice register;
PDFs in R2 JOB_FILES `invoices/<tid>/<user>/`), **job_time_segments** (SLA
status-capture time; +`sitelog_visit_id` links a segment materialised from a
SiteLog visit), **sitelog_scans** (optional pushed scans), **site_miles**
(round-trip miles per site), **compliance_files** (Southern Co-op compliance
certs migrated off SharePoint; keyed by store code + canonical type, files in R2
JOB_FILES `compliance/<code>/<type>/<year>/…`), **compliance_stores** (the
compliance overlay on a site — category + per-type due dates, keyed by
code=sites.site_number). app_config also
holds JSON blobs keyed `fleet:drivers:<tid>`, `fleet:poolalloc:<tid>`,
`fleet:paycfg:<tid>`, `fleet:vehorder:<tid>`, `fleet:vehcover:<tid>`,
`fleet:maintcats:<tid>` (vehicle-maintenance categories [{name,colour}]), the
notification-suppression rules, and the costing keys `site_aliases:<tid>`,
`site_reg_ignore:<tid>`, `site_reg_ext:<tid>`, `eng_aliases:<tid>`,
`proj_fin:<tid>` (project value + valuations), `costing_prefs:<tid>` (pin/hide/
order), `engts:cfg:<tid>` (timesheet rates + pencePerMile). The SiteLog D1
(`sitelog-db`) holds people(+portal_username, hourly_rate, fuel_paid, fuel_rate,
travel caps), devices(device_token→person_id), visits. R2 (JOB_FILES): `fleetreports/<tid>/…`,
`vehicledocs/<tid>/<REG>/…`, `vehiclephotos/<tid>/<REG>/…`; staff docs via
hrdocs. All fleet tables are self-migrating (CREATE TABLE IF
NOT EXISTS + ALTER on read) — no manual SQL needed.

## Daily Labour + Job costs (routes/labour.js + labour-log.html + job-costs.html — Dec 2026; REVIEW FIXES + JOB-COSTS BUILD + JOB PICKER + SITELOG BACK-LOAD + RATE-AT-SIGN-OFF 27 Dec 2026 — the picker, the back-load and "a day needs a pay rate" are the last three blocks of this section; where an older bullet disagrees with a later block, the LATER BLOCK WINS)
Each morning the office CONFIRMS the PREVIOUS WORKING day's labour per engineer,
cross-checked against what the portal already holds. The confirmed day
(`labour_days`) is the source of truth for THIS module's job costing + the weekly
payroll sheet the DIRECTORS approve, then hand (locked) to the office to run.
**27 Dec 2026: Jamie asked for a full review, then "fix them all" (18 findings).**
Everything below is the post-fix design — read it before touching the module.
(28 Dec 2026: Daily Labour now REPLACES the engineers' timesheet from the switch-over week, with reminders, the every-day rule and auto-invoice — see the last two blocks of this section.)
Tests: `test-labour-college.mjs` (days entered ahead + college days — the twelfth-build block below), `test-labour-extras.mjs` (miles / price work / receipts / job value — the ninth-build block below) and **`node --no-warnings worker/tools/test-labour.mjs`** (222 cases, real SQLite +
second/third DBs standing in for SiteLog and the PO system; made-up names only —
the repo is public).

**JOB-COSTS BUILD (27 Dec 2026, later the same day — Jamie: "set rules for each
employee… any job they are on needs to allocate the labour cost to that job…
go into any project or job and see what it's costing me in what area… main input
manual from Joanna checking the trackers… some guys are SiteLog-only… a really
cool and easy page").** Where a bullet further down disagrees with this block,
THIS BLOCK WINS (the older bullets are kept for the reasoning).
- **Per-person rules are EDITED in Daily Labour → 👷 People** (director only):
  rate (+ per hour/day), hours that count (door / on-site only / travel paid up to
  30 min each way), **travel rule** (first N min each way unpaid, tick + minutes —
  "normally on, a couple of exceptions"), overtime (× after h), lunch (tick +
  minutes), vehicle (company van / own vehicle / no vehicle) and a personal fuel
  £/mile. **Still ONE rule store:** rate/overtime/travel/lunch for a portal user
  are written to the Engineer Timesheets record by `timesheets.js patchUserCfg`
  (whitelisted merge into `engts:cfg.byUser`), so the two systems cannot disagree.
  Daily-Labour-only bits stay in `labour:cfg` (`payRules`, `fuelDefault`,
  **`fuelRate`** per person). **POST /labour/person** does all of it (one field per
  call; the page saves on change and keeps the editor open — only the summary
  chips update). Rules and rates are applied LIVE: changing one re-prices every
  day not frozen in an approved sheet AND all job costs.
- **Everyday list** — `everydaySet(cfg,P)`: until someone edits it, EVERY active
  field engineer is on the daily list without being added (blank card if nothing
  was recorded); the first tick/untick (People "✓ Everyday", or the card pin)
  materialises it into `cfg.pins` + `cfg.pinsSet=true`. On a weekend or bank
  holiday (`quiet`) only people with something recorded are listed. The office
  (LabourLog) can tick Everyday; it sees no pay and no editor.
- **Additional people** (labourers / subcontractors with no portal login) — table
  **`labour_people`** (id `x:<8 hex>` = their "username" on labour_days; own rate +
  `rules` JSON; optional `sitelog_person_id`). Own tab in People; created from the
  day page ("＋ Add new", or ONE TAP on a SiteLog name) or the tab. Default rule
  **on-site only, no vehicle** → no home times, no journeys, costed from SiteLog
  scans. `sitelogDay` maps a scan to: a linked portal user → an Additional person
  tied to that SiteLog record → a portal user/Additional person with the same
  name, incl. `P.nearName` (same surname + one first name is the start of the
  other, UNIQUE match — a "Steven" on SiteLog is the "Steve" of the same surname here). Anyone
  SiteLog knows and Daily Labour doesn't comes back in `suggestions` with
  `sitelogId` (the one-tap chips). A SiteLog scan and the engineer's own timesheet
  hours for the SAME site are folded into one stop (scan times + job link; the
  claim kept only as `claimMins`).
- **Miles per journey (typed by the office from the tracker):** every stop has
  `legMi` (the drive TO it) and the day has `homeLeg.legMi`; a 🚗 row before each
  stop shows the drive time (derived from the times) + a miles box. Fuel is no
  longer £0: miles × the person's own rate, else the standard company/allowance
  rate. `computeDay` returns `fuel` (cost to us) and `fuelPaid` (allowance only —
  what the weekly sheet pays). A booked job for a worked day is tied to the
  job-less stop at that site, or added as a `booked` stop to be timed/removed.
- **Cost goes to the JOB.** `allocateDay(d,c,eff,cfg)`: time on site → its job;
  each journey's driving time + miles → the job driven TO; the drive home → the
  last job; a supplier stop and its drive → the next site. The day's pay is split
  pro-rata by PAID minutes into `wagesSite` / `wagesDrive` (sums exactly to the
  day's pay, overtime included). `buildJobCosts` keys: a project on its own
  P-number site `c:<p-number>` (`|<projectId>` when two share a number), a project
  LINKED to an existing site `p:<projectId>` (never merged with other work at that
  store), a job `j:<jobId>`, else the site `c:<code>` / `n:<name>`.
  `jobCostsReport` adds the PO system (`po_log`, non-deleted, by issue date;
  vehicle POs skipped): job-linked → that job (or its project), else the PO's site
  NAME → a live project of that name, else the site register; `cost_category`
  subcontractor → `subcon`, else `materials`; unpriced POs are COUNTED, never £0.
  **GET /labour/jobcosts** (director only; replaces `/costing` + `buildCosting`):
  list `?from=&to=` | `?all=1`; one `?job=` | `?project=<id>[&code=]` | `?code=` |
  `?key=` (all time unless a range is given) → `row` with `people`, `byDay`, `pos`.
- **job-costs.html** ("💷 Job costs" — the Daily Labour tab navigates to it; also
  linked, Full Access only, from job-view's "Total cost to us" card
  [`?job=<id>`] and project-hub's Job costing card [`?project=<id>&code=`]). NO
  tile/sidebar entry (avoids a portal-config sweep). List: range chips, search,
  Projects/Jobs/Sites, one headline £, five area tiles, a thin segmented bar per
  row. One job: headline, areas, profit vs order value (jobs with `orderValue`),
  By person, Day by day, Purchase orders. The five areas have FIXED colours
  (on-site #257de0, driving #f47230, fuel #00b894, materials #f2a600,
  subcontractors #ee7fac — validated set; never re-assign by rank).
- **The opening day** steps back past bank holidays as well as weekends
  (`AUTOSTEP` — only when the page picked the day itself).
- **Still open after this build:** (1) the OLD Job Costing page, job-view's cost
  box and project-hub P&L still use their own unconfirmed labour figures — the new
  page is the confirmed-labour view, and only has labour from days confirmed in
  Daily Labour; (2) no import of the tracker's journey export yet (Jamie to send
  one day's export) — miles are typed; (3) no project contract value / valuations
  on the new page; (4) Daily Labour and Engineer Timesheets are still two
  sign-offs of the same hours; (5) duplicate project number P0926; (6) the legacy
  test row (14 Dec) with an unnamed stop shows as "(unnamed site)" in job costs.
- **Access:** tile + sidebar + page gate are now `["LabourLog"]` (Full Access sees
  all). The **LabourLog** tick-box is in Users Admin → "Time & hours"; it is in
  login.html PERM_KEYS + the portal-config slim list (`?v=60`, SW `mostlane-v167`).
  **Nobody but Full Access has it until Jamie ticks it** — that is the launch
  switch. The header still says IN BUILD.
- **Roles (server-gated in `handle`):** `canCapture` = FullAccess|LabourLog (days,
  calendar, pins, leave hours, mark payroll run — NO money on anything not yet
  approved); `isDirector` = FullAccess only (pay, costing, reports, pay rules,
  settings, approve). `stripMoney`/`stripSheetMoney` drop pay/fuel/rates for capture.
  Hidden for capture in the page: Job costing + Reports tabs, pay-rule/vehicle
  selects, settings.
- **PAY — ONE SET OF RULES.** Rates AND rules are READ from the engineer-timesheet
  settings via `timesheets.js` **`getCfg` + `effectiveCfg`** (now exported):
  per-person **overtime** (`overtimeMult` × rate over the DAILY `overtimeThresholdH`),
  **lunch** on/off, **commute** (first ≤30 min each way unpaid — the contract's
  clause 5.4). `computeDay(day, rule, eff, cfg)`: the **door** rule calls
  `timesheets.dayCalc` VERBATIM (span − commute − lunch) so the two systems cannot
  disagree; `capped`/`onsite` remain as alternatives. Never add a rate or rule
  store here. `labour:cfg:<tid>` holds only: `payRules` (which hours count),
  `pins`, `fuelDefault` (per-person usual vehicle; default own-vehicle when the
  timesheet "Fuel (mileage)" switch is on), fuel £/mile, `capMins`, `alerts`,
  `emailDow`/`emailTime`. POST /config is whitelisted + type-checked.
  - **Travel is DERIVED from the times** (home → first stop, gaps between stops,
    last stop → home) — so `capped` pays real travel now. Miles are typed per
    journey (see the JOB-COSTS BUILD block above).
  - **NB "Capped 30m each way" as coded pays AT MOST 30 min of each end leg — the
    REVERSE of clause 5.4** (first 30 min unpaid). The contract rule is the door
    rule + the person's timesheet commute switch. Flagged to Jamie 27 Dec; left
    as written pending his call (rename, re-define or remove).
  - Night work: a finish before its start rolls past midnight (stops AND home
    times). Identical left/got-home times = a mis-press (no hours, can't confirm).
    Overlapping stops count ONCE (interval union; `overlapMins` warns).
    A day-rate person is paid the day rate per confirmed day.
- **Statuses.** Stored: `open` (DRAFT — never paid), `ok` (confirmed), `matched`,
  `none` ("didn't work" — resolves a booked/pinned person, unpaid), `off` (a
  leave-only row holding `leaveHours`). Built-only: `est`, `held`.
  **POST /day `mode`:** `save` (autosave → stays a draft; a confirmed day stays
  confirmed ONLY while still complete, else `demoted` back to `open` — edits are
  never lost), `confirm` (400 + `missing[]` unless `missingFor` is empty), `none`,
  `reopen`. The reply carries the recomputed `day` (the page patches the card —
  no client-side copy of the maths). Input is sanitised (`cleanDay`/`cleanStop`),
  the username must be a real user, only a director can change a day's pay rule.
- **`missingFor`** (what Confirm needs): ≥1 site, every stop picked, in+out (or an
  hours figure) on every stop — except a DAY-RATE person on ONE site — and
  left/got-home times unless the rule is `onsite` or the person is day-rate.
  **`warnFor`** (one line per kind): `self` (engineer's own timesheet figures),
  `short` (<5 min taps), `thin` (<1h on site all day), `long`, `overlap`, `auto`
  (system auto-closed finish), `nosign`, `booked` (no time recorded), `norate`.
  **`ready`** = unconfirmed + nothing missing + no warning except `norate` — ONLY
  ready days are in "Confirm N ready days". A human Confirm accepts warnings.
- **Prefill (`buildDaysFromSources`) — every stop labelled with its `src`:**
  `taps` (job-app status taps, real clock times), `inferred` (completion-only
  gap, source='shift'), `timesheet` (the engineer's per-job hours — a DURATION
  `mins`/`claimMins`, NEVER the synthetic 09:00 clock times the timesheet
  materialiser writes), `sitelog`, `booked`. An `auto_closed` tap has its finish
  BLANKED (`autoOut` kept as a hint). **SiteLog is read LIVE from `env.SITELOG_DB`**
  (`sitelogDay`; a scan keyed by store number OR site NAME is resolved through
  costing.js `loadRegister` + `resolveSiteCode`, now exported); a visit with no
  sign-out or `auto_checkout=1` has NO finish (`noSignOut`) and the day is
  **`held`** until the office types it. `mergeSitelog` folds a scan into a
  same-site tap stop (scan times win, job link kept). Left/got-home come from the
  engineer's timesheet day (`homeSrc:"timesheet"` = self-reported, unless it
  matches the Start/End-my-day presses within 5 min → `dayclock`) else the
  `shifts` presses — never an estimate. `noLunch` follows the engineer's claim.
  Cancelled / fallback-template / skipped-series bookings are ignored.
- **Linker (`makeLinker`)** runs on every built AND saved stop: job id (or a
  UNIQUE helpdesk ref — an ambiguous ref links nothing) → `code` (site_code),
  `projectId`, `siteType`; a bare name → the sites-register number; then the
  costing category (`workCatFor`, unchanged rules). So one site = one costing row
  however the stop arrived. `buildCosting` keys on the code; two PROJECTS sharing
  one number are split by project id (**live data has two: P0926 — one needs
  renumbering, Jamie's call**).
- **Lock + audit.** Once `labour_week` is `approved`/`run`, /day, /day/remove,
  /day/match and /leave return 409 for anyone but a director; a director's edit
  sets `drift` (GET /week compares a per-person fingerprint of hours+pay+leave)
  → Re-approve. **POST /week/approve rebuilds the sheet SERVER-side** (a posted
  sheet is ignored). /payroll/run 409s unless approved. Every write returns an
  `X-Audit-Note` ("Confirmed X — Thu 17 Dec"), so the Activity Log is readable
  (FRIENDLY entries added). `labour_days.updated_by` (self-migrating) = last
  editor; `confirmed_by/at` are set only by a sign-off.
- **Weekly sheet (`buildSheet`, shared by /week + /report):** one row per person,
  **Employed first then Self-employed**, with Days · Hours · Overtime · Leave ·
  [Fuel · Pay]. **Leave** = approved holiday + bank holidays (employed only)
  overlaid for the range; paid hours come from POST **/leave** (stored as
  `leaveHours` on the day row) else the engineer timesheet's `leaveHours`;
  Unpaid + self-employed default 0; a paid-leave day with no hours counts in
  `leaveMissing` (warned, never guessed). `totals.noRate` flags people with no
  rate. GET /week also returns `office` = `office.js officeWeekSummary` (extracted
  from GET /office/timesheet, which now calls it) — office-clock hours, read-only.
  Capture sees the live sheet WITHOUT money while open, and the frozen sheet WITH
  pay once approved (they run payroll from it).
- **Alerts** (`cfg.alerts`): `approved` (default ON — pushes LabourLog holders
  when a director approves), `exceptions` + `weekly` (**both OFF until a director
  ticks them** in People): `sweepLabourAlerts` (every cron tick, self-gates on
  London time within 3h of the set time, deduped per day in
  `labour:alerted:<tid>`) emails FullAccess users via `sendSubconMail` — the
  morning "who's still to confirm for the previous working day" list, and a
  weekly summary. Hours + names only, never pay. (`env.__labourMail` /
  `__labourPush` are test hooks.)
- **Endpoints** (`/labour/*`): GET/POST /config · POST /pins (capture) · GET
  /people (the whole workforce + their timesheet rules) · GET /sites?q= (picker;
  now also matches an incident by its site NAME) · GET/POST /day · POST
  /day/remove (alias /day/unmatch) · POST /day/match (lead must be CONFIRMED; the
  mate gets fuel `none` and follows later edits to the lead) · POST /leave · GET
  /month (none/off resolve a day; held from SiteLog; future bookings aren't
  "to do") · GET /week · POST /week/approve · GET /payroll · POST /payroll/run ·
  GET /report · GET /costing.
- **Page labour-log.html:** opens on the previous WORKING day; `#day=` / `#week=`
  deep links. Cards: needs-attention first; per-card flags ("Before this can be
  confirmed it needs…", "Check before confirming"), source chips on every time,
  ✕ remove stop, ＋ site / ＋ supplier stop, Passenger vehicle option, "No lunch
  taken", **✓ Confirm day · 🚫 Didn't work · ↩ Reopen · ↺ start again**. There is
  NO Save button — everything autosaves as a draft (Jamie's timesheet rule):
  **one debounce timer + one promise chain PER PERSON** (`SAVE`), `flushAll()`
  before any reload/navigation/bulk action, keepalive flush on pagehide, 8s retry
  on network/5xx; a failed save shows the reason in red — never "Saved".
  `api()` never throws. Time inputs are `step="60"` (taps are to the minute).
  CSVs carry a BOM (Excel "£"). People tab = whole workforce via /people.
- **Still open (not done 27 Dec, by design):** (1) the main Job Costing page +
  project financials still read raw job_time_segments/SiteLog, NOT confirmed days
  — switching them changes every job's labour figure, Jamie's decision;
  (2) miles/fuel (van tracker); (3) Daily Labour and Engineer Timesheets are
  still two separate sign-offs of the same hours; (4) the legacy test row
  (Chris Freeman 14 Dec, confirmed with no finish) is still stored — it shows
  "⚠ incomplete"; reopen or reset it from its card.

**"WHICH JOB WAS IT?" — the picker knows the person and the day (27 Dec 2026, third
build — Jamie: "how does she look up that job… I don't want labour added to previous
reactive jobs for the same site… some sites I do 2-3 jobs a week… reference what jobs
that engineer had scheduled that day… SiteLog also needs to feed into this").**
- **Labour only ever goes to the job ON THE STOP.** A bare site stop (no job) is
  costed to the site alone; nothing links a stop to "the latest job at that site".
- **`GET /labour/sites?q=&date=&user=&code=&older=1`** → `pickerSearch` (the page now
  always sends `date` + `user`; with no `date` the old search is unchanged). Rows carry
  `group` + `when {day, kind worked|booked|raised, gap}` + `who` + `desc` + `status` +
  `why`, in this order: **`day`** = that person's jobs for that day (booked for them,
  or worked by them on the job app), the project(s)/jobs at any site they **scanned
  into on SiteLog** that day, and (when the stop already has a site → `code`) the jobs
  on at that site that day; **`project`**; **`near`** = jobs at the site typed (or the
  stop's site) within `NEAR_JOB_DAYS` (14) of the day, **nearest first — never
  newest-first** (a past day being back-filled would be offered the wrong jobs), ties
  → the person's own job, then a worked job; **`site`** = "No job — cost to the site
  only" (always offered, even where the site has jobs); **`older`** only with
  `older=1` (else `olderCount` → the "Show N more jobs further from this day" button).
  Typing an incident NUMBER (term has a digit, ref ≠ site name) always shows that job
  whatever its date. **A project's day-jobs are never listed one by one** — they
  collapse into the project row (`projOfJob`), since their time costs to the project.
- **A job's date** (`nearestJobDay`) = a day it was worked on the job app
  (`job_time_segments`, any engineer — `tapsNear`), else a day it was booked
  (`scheduled_at` + any `engSchedule` slice), else (never booked) the day it was raised.
- **`dayJobsFor(env,tid,day,P)`** = every job booked for, or worked on, that day by
  ANYONE (cancelled / standby templates / skipped series days excluded).
- **Card-only hints, worked out fresh and NEVER stored** (`annotateDays`, run in
  `assembleDay` and after the write in POST /day; `cleanStop` drops them on save):
  `s.jobDesc` (the job's first ~110 chars, shown under the stop), `s.jobFar {day,kind}`
  → warning **`jobdate`** when nothing ties the job to within `FAR_JOB_DAYS` (7) of the
  day (booked/worked/raised — projects never flagged; and NOT "a different engineer":
  labourers and mates are never the booked engineer, it would flag every one), and
  `s.sugg[]` on a job-less, non-project site stop (a SiteLog scan, or a typed site) =
  up to 3 jobs on at that site that day → one-tap chips + warning **`nojob`**. Both
  warnings keep the day out of "Confirm N ready days"; a human Confirm accepts them.
- **Page:** picker titled "Which job was it? — <first name>, <day>", grouped two-line
  rows, 250 ms debounce, one letter isn't a search; `hintHtml`/`wireHints` + a
  `.shint` block UNDER each stop (patched in place after a save — typing is never
  disturbed). `.cbody>*{min-width:0}` + `minmax(0,1fr)` stop long text widening a card
  (it used to push the totals column off-screen), and ≤620px a stop's times drop under
  its name (they ran off the side on a phone).
- **Row reads:** `ensureTables` adds `idx_sla_jobs_sched (tenant_id, scheduled_at)`,
  `idx_jts_started (tenant_id, started_at)`, `idx_jts_job (tenant_id, job_id)` — neither
  table had a date index, so every "this day" query scanned the whole table. The picker
  keeps the site map (60 s) and the person's day context (30 s) per isolate
  (`PICK_MEMO` — values only, never a promise). A typed search is still one scan of
  `sla_jobs` (LIKE on ref / site / description), as the old picker was.
- **Known gaps:** a job whose only link to a day is one engineer's `engSchedule` slice
  isn't in `dayJobsFor` (it still ranks first when the site is typed); jobs from before
  the portal live in `sla_jobs_archive` and are never offered.

**SITELOG BACK-LOAD — old scans turned into labour (27 Dec 2026, fourth build — Jamie: "go back
and load in SiteLog scans so we can add labour costs. Any you are not sure of, ask me"; then, asked:
a missed sign-out must be "flagged with a warning… we have to manually put it in" — NEVER assume a
finish; and his own engineers' scans load as "site time only").**
- **A day can be costed on SITE TIME ONLY: `basis:"site"` in the day's data** (kept by `cleanDay`;
  the page's `dayBody` sends it — drop it there and the first autosave wipes it). `ruleOfDay(d,cfg,P,u)`
  = `"onsite"` for such a day, else the person's own rule (`defRule`) — used by finishDay, POST /day
  (so `pay_rule` is stored `onsite`), buildSheet, buildJobCosts and /day/match (a mate copies the
  lead's basis). No home times are asked for and no journey is paid. It is for a day that came from
  SiteLog scans with no tracker data; **nothing sets it but the back-load** (there is no control to ADD
  it — a current van engineer's day must still get its travel). The card shows "📍 Site time only…"
  with **＋ Add travel from the tracker** (`addTravel` → basis off → back on the person's rule; a
  confirmed day drops to a draft until its home times are typed). Day-rate people are unaffected (the
  day rate is the pay) but carry the mark so no journey rows show.
- **No sign-out = flagged, never guessed.** The live build already holds such a day (`held`); a SAVED
  draft that still has a no-sign-out stop with no finish now reads the same way: `finishDay` sets
  `d.noSign`, the page's `isHeld(d)` = `held || noSign` (red pill "⛔ No sign-out — enter the finish",
  red box, hours "HELD"), /month counts it as held, and the warning says "type in the time they left".
  **GET /labour/nosign[?from=]** (`noSignOutList`, capture role, no money) = every SiteLog sign-in with
  no sign-out, to yesterday, for people Daily Labour costs (office-role people not on the everyday list
  are left out — a director popping onto site), minus days confirmed / marked not worked / whose stops
  all have a finish. The **Calendar tab** shows it as a red bar ("N days with no SiteLog sign-out"),
  opening to a month-grouped list; a row opens that day.
- **People who have LEFT keep their scans.** `loadPeople` builds `leftMap` (inactive portal users by
  username + name; two old logins for one person → the one with a rate) → `P.leaver(v)`;
  `sitelogWho(P, v)` (ONE mapping for sitelogDay, /month and /nosign) falls back to it, so an old scan
  lands on the leaver's own record and rate instead of showing as an unknown name to "add".
- **Job costs say when a total is LOW:** `row.noRate` (people with no pay rate — hours at £0; each
  person/day row carries `noRate`) and `row.siteOnly` (person-days costed on site time only; people +
  byDay rows carry `siteOnly`). job-costs.html shows both as notes (list + one job), "no rate" in the
  wages cells and a "site time only" tag; `labour-log.html#people` opens the People tab.
- **What the back-load wrote (live D1, 27 Dec 2026; audit label `SiteLog load 27 Dec 2026` in
  `confirmed_by` / `updated_by` / `labour_people.created_by` — that label is how to find or undo it):**
  the SiteLog-only labour (Mostlane's own labourers + the labour agency) became **Additional people**
  tied to their SiteLog record (`sitelog_person_id`; a rate was carried over only where SiteLog held
  one — the rest have NO rate until Jamie sets it); every person-day with a real sign-in AND sign-out at
  a project site was **confirmed** (Additional people on their on-site rule; portal engineers and
  leavers with `basis:"site"`; an engineer day that already had corroborated home times was confirmed in
  full on their own rule); every engineer day with a missed sign-out or an odd scan was stored as a
  site-time-only **draft** so the office only has to type the finish. It was produced by running the
  REAL handler over a snapshot (scratch `labour4/loadlib.mjs`: the worker's own `ready` flag decided
  what was confirmed) and inserting the resulting rows — never by hand-built JSON.
  **Deliberately NOT loaded** (asked back to Jamie): other firms on the SiteLog (their cost is a
  subcontractor PO — loading their hours would double count), visitors, directors and office staff;
  scans at a SiteLog site with no portal site ("Lakeside Offices") or at Office / Home / Yard; days
  mixed with job-app stops or the engineer's own timesheet times (normal days for the office);
  sign-outs at or after 18:00 (never confirmed unasked — an engineer's is stored as a draft, an
  Additional person's is left as the live card).
- **What is in live after the load:** 18 Additional people; 308 day rows (199 confirmed, 109 drafts)
  across projects P0710 / P0712 / P0715 / P0918 / P0919 / P0922, 10 Feb → 23 Dec 2026. The rows were
  written with the D1 connector as three `INSERT … SELECT … FROM json_each(?)` statements (compact rows
  expanded by a `replace()` chain, `ON CONFLICT(id) DO NOTHING`), then every live row was read back and
  compared field by field with the handler's own output. Over half the loaded hours are people with
  NO pay rate (the agency + most labourers), so those projects' wages read low until rates are set.
- **SiteLog's `auto_checkout` flag only exists from 20 Feb 2026.** Before that (and a few times after)
  the office closed everyone's open visit by hand at exactly `16:00:00` — the same second for several
  people. The worker reads those as real sign-outs (they are not flagged), so such a day builds as
  "ready". Two were found among the people loaded and deliberately left unconfirmed. A sign-out whose
  seconds are `:00` was typed by the office (admin edit / added visit — often with a note in
  `office_from_scan`); a specific typed time was accepted, a shared round 16:00 was not.
- Old days are priced at TODAY's rate and rules (no rate history). Loaded days sit in old weekly
  sheets as unapproved weeks — nobody is paid from them.

**A DAY NEEDS A PAY RATE TO BE SIGNED OFF · "NOT PAID BY US" · START DATE · DIRECTORS' VISITS (27 Dec
2026, fifth build — Jamie, on the back-load's no-rate hours: "I would need to be prompted to enter these
rates before signing the day off, sometimes they wouldn't be paid by myself and would be part of a sub
contractor on a separate PO so I wouldn't need to include a cost so that needs to be an option"; "all older
scans can be forgotten"; directors' own site time "would be nice to show how many visits and time
spent").**
- **No rate = can't be confirmed.** `missingFor` adds `NEED_RATE` ("a pay rate for this person (or mark
  them as not paid by us)") when the person has no rate and isn't marked no-cost; `finishDay` sets
  `d.needRate` (and `d.noCost`); such a day is never `ready`; POST /day `confirm` → 400 `needRate:true`;
  /day/match refuses a mate with no rate. The `norate` WARNING is gone (it is on the needs list now).
  A day confirmed before the rule (the back-load left some) stays stored `ok`, shows "Confirmed, but
  incomplete" with a **💷 Set the pay rate** button, and still counts in job costs at £0 flagged "no rate".
  An autosave on such a day demotes it to a draft like any other incomplete day.
- **"Not paid by us — on a subcontractor's PO" (`cfg.noCost[username]=true` in `labour:cfg`)**: the
  person's hours count, their labour AND fuel cost £0 here (the cost is the subcontractor's PO, already in
  job costs as `subcon`). `loadPeople(env,tid,cfg?)` reads the map and `P.effOf` returns
  `{…, rate:null, noCost:true}` for them — so every money path (computeDay → `pay:0, noCost:true,
  noRate:false`; buildSheet; buildJobCosts) follows without its own check. POST **/labour/person
  `{username, noCost:true|false}`**: a director for anyone; the OFFICE (LabourLog) only for an Additional
  person (`x:`), 403 for a portal user. A rate typed for a marked person does nothing until the mark is
  taken off (the prompt sends `noCost:false` with the rate). Shown as: card pill "🧾 On a PO" + grey note,
  Pay "on a PO"; People chip + a tick in the editor; weekly sheet "on a PO — not paid by us" (not counted
  in `totals.noRate`); job costs `row.noCost` (people), `people[].noCost`, `byDay[].noCost`, tag "on a PO".
- **The prompt (labour-log.html `openRatePrompt(d, then)`)** opens on ✓ Confirm day (and the card's Set
  the pay rate button) whenever `d.needRate`: a director gets £ + per hour/day → "Save rate and confirm"
  (POST /labour/person `{rate, rateType, noCost:false}` — a portal user's rate goes to the Engineer
  Timesheets record via `patchUserCfg`, an Additional person's to `labour_people`), and/or "Not paid by us
  — on a subcontractor's PO"; the office gets no rate box — a "a director needs to add the rate" message,
  plus the not-paid-by-us button for an Additional person only. Then the normal confirm runs.
- **Start date (`cfg.startDate`, People → settings "Daily Labour starts from", POST /config `startDate`,
  director)**: days BEFORE it are not chased — /nosign starts there, /month returns `outstanding:0, held:0`
  for them (confirmed still counted), job costs' `pending` ignores their drafts. The days themselves still
  open and can be finished; nothing is deleted. Blank = chase everything. **Live value: 2026-12-07** (the
  first scan at the one current project Jamie wants chased).
- **Directors' visits** — `directorVisits(env,tid,P,from,to,projByCode)`: SiteLog scans by Full Access
  users (matched on `portal_username` or first+last name), resolved to the same cost key labour uses
  (`costKeyOf`, lifted out of buildJobCosts), per person `{name, visits, mins, noOut, first, last}` — a scan
  with no real sign-out (or over 14h) counts as a visit with no time. Attached as `row.directors` ONLY on
  the one-job/project request (`jobCostsReport(..., {directors:true})`), never on the list, never costed.
  job-costs.html shows "Directors on site — visits and time from SiteLog, not costed". A director with
  no SiteLog record never appears, and a scan at a place with no cost row is not shown anywhere.
- **Live data changed in this build (same audit label `SiteLog load 27 Dec 2026`, `updated_at`
  `2026-12-27T17:12:00.000Z` — that pair finds the rows; names and figures are in the database, never
  in this public repo)**: 24 drafts confirmed on Jamie's say-so — 20 days of one day-rate engineer (his
  no-sign-out days, plus two whose scans overlapped; on two days a duplicate second sign-in at the same
  site was dropped) and four engineer days whose sign-out was after 6pm ("sometimes late days"). A
  day-rate day with no finish carries the day rate but 0 hours on site. Left alone on Jamie's word: the
  old project with no portal site, the two 4pm-sharp days, the late days of someone with no rate, and
  lunch for labourers (none taken off).
- Still true: nobody but Full Access has the Labour Log tick; no rate history (old days price at today's
  rate); the old Job Costing page still uses its own unconfirmed labour.

**BOOKED OFF BUT SIGNED IN — recorded work beats a leave booking (27 Dec 2026, sixth fix).** A person with an
approved holiday for a day used to be built as `off` even when they had a SiteLog scan or job-app time that
day, so the scan was hidden and the office was never asked about it (found on a live project day).
`buildDaysFromSources` now pushes `off` only when NOTHING was recorded (`hasWork(k)`); otherwise the person is a
normal worked card carrying `leave` (card-only, never stored — POST /day re-attaches it to its reply). `warnFor`
adds **`leave`** ("Booked off that day … but time was recorded — check they worked, and cancel the leave if they
did") for a FULL-day booking only; a half day off with the other half worked is not flagged. Like every
warning it keeps the day out of "Confirm N ready days"; a person's Confirm accepts it. The weekly sheet already
pays a confirmed day as worked, not as leave (`workedOn`). Test cases "booked off, but signed in" (216 in all).
- **Nothing reaches a job until a day is CONFIRMED.** A SiteLog sign-in with no sign-out is `held` and is never
  stored or costed until someone types the finish — an engineer who never signs out has no labour on the job
  however many mornings they scanned in. That is the rule as asked for, and the first thing to check when
  "X's labour isn't on the job".
- Known gap, not built: Daily Labour reads SiteLog **`visits`** only. A scan that was OFFERED and never
  confirmed (`scan_log` kind `scan`, outcome `confirm_check_in`) makes no visit, so it shows on the SiteLog
  timesheet ("scanned but not confirmed") but not in Daily Labour.

**DAILY LABOUR REPLACES TIMESHEETS — the office enters the hours, engineers VIEW + QUERY, directors approve and it
locks (28 Dec 2026, seventh build — Jamie: "this will replace timesheets… auto done by [the office] entering the worked
hours. The guys will be able to view it, but the data will be put in for them. The same applies for the office
girls… All hours will come to the directors for approval and then they are locked in"). His card answers: home times =
the office types them daily from the tracker; self-employed PRESS Submit invoice themselves; engineers get a Query
button; switch-over = Monday 4 January 2027.** Where an older bullet disagrees with this block, THIS BLOCK WINS.
Test: **`node --no-warnings worker/tools/test-labour-switch.mjs`** (72 cases — the real labour, timesheets and office
handlers on one in-memory SQLite; dates follow the real clock; made-up people).
- **The switch = `labour:cfg:<tid>.officeEntryFrom`** (a date, always normalised to its Monday; Daily Labour → People →
  settings "The office enters the hours from the week of", director only; POST /labour/config `officeEntryFrom`).
  **Live value: 2027-01-04.** Blank = the old timesheets everywhere. A week whose Monday is ≥ that date is
  "office-entered". timesheets.js reads the row by SQL (`officeEntryFrom(env,tid)` → `officeWeek(monday)`); it only
  imports labour.js DYNAMICALLY (invoice path) because labour.js already imports timesheets.js.
- **In an office-entered week the old engineer timesheet is switched off, server-side:** GET /ts/my returns
  `{officeEntered:true, locked:true, days:{}}`; POST /ts/my + /ts/confirm-day → 409 `officeEntered`; GET /ts/day says
  there is nothing to ask (`lockReason:"office"`); **/ts/admin/save, /admin/approve, /admin/reopen → 409** (one sign-off,
  in Daily Labour — an admin save would also write job_time_segments via materialiseTimesheet and feed Daily Labour's
  own prefill); GET /ts/admin/overview carries `officeEntered`/`officeEntryFrom` (timesheets-admin.html shows a note and
  its row button becomes ↗ Daily Labour). `day-timesheet.js?v=5` (`MLDaySheet.officeDay(date)`, remembered 24 h in
  localStorage `mlOfficeEntry`) skips the end-of-day sheet; the three field pages' day-ended button reads "👁 My hours".
  Weeks before the date are untouched and still editable.
- **What the engineer sees — GET /labour/my?week=[&user=]** (ANY session, placed before the capture gate; `user` only
  for LabourLog/FullAccess/TimesheetAdmin) → `myWeek()`: per day `state` entered | none (didn't work) | leave | notyet |
  future, home times, stops, paid/overtime minutes, deductions, miles (own-vehicle days), the day's `query`; totals; and
  `money` ONLY when the week is approved AND the person is self-employed AND on the frozen sheet (employed people never
  see pay here — same as the old page). An approved week shows the FROZEN per-day figures. engineer-timesheet.html
  renders it (`renderOffice`): view-only cards, "Entered by the office — view only", a weekend with nothing = "Nothing
  entered".
- **Queries — table `labour_queries`** (one per person-day, id `<day>:<lower username>`; open | resolved). POST
  **/labour/my/query {date,text}** (own days, office-entered weeks, not future, week still OPEN → else 409; re-sending
  edits/re-opens it) pushes LabourLog + FullAccess holders (actionable, tag `lq:<id>`, → labour-log.html#day=); POST
  **/labour/my/query/withdraw**. The day card carries `d.query`; an open query adds warning **`query`** (keeps the day out
  of "Confirm N ready days") and gives a person with no card a blank one. POST **/labour/query/resolve {id,reply}**
  (capture) resolves the notifications and pushes the engineer. labour-log.html: a "❓ N people have queried this day"
  panel with reply + ✓ Answered, a ❓ Queried pill, the text at the top of the card; Weekly payroll lists open queries.
  **POST /week/approve refuses with 409 `openQueries`** unless `force:true` (the page asks "Approve anyway?").
- **Office staff are approved and locked with the same sheet.** `officeRows()` (office.js `officeWeekSummary`) → GET /week
  `office`; at approval it is frozen as `sheet.office` and the drift fingerprint includes each person's paid seconds (a
  director's later office-clock edit → "Re-approve"). office.js `weekApproval()`: POST /office/confirm-finish → 409 in an
  approved week, `/office/config` drops `pendingAutoStop` for one, `weekDetail` returns `approval`
  (office-my-hours.html shows "✓ Approved by … — locked"). Users carry `awaiting` (auto-stopped finishes not yet
  confirmed) — listed as outstanding before approval. Office hours still come from the clock presses; nothing is typed.
- **Self-employed invoice from APPROVED hours.** POST /ts/invoice in an office-entered week → `labour.approvedWeekFor`
  (exported): 409 until approved; 400 with no row/hours, "not paid by us" or no rate; figures are the frozen sheet row
  (`total`/`pay` + `fuel`), PDF by `buildSheetInvoicePdf` (day lines, Labour / Overtime / Mileage / TOTAL, footer "Hours
  entered by the office and approved by X on date"), stored + inserted exactly like an old invoice (so the weekly
  accounts email, the invoice list and delete-to-redo all work unchanged). The first approval of an office-entered week
  pushes each self-employed person on the sheet "✓ Your hours are approved — send your invoice". Sheet rows now carry
  `rate`/`otMult` (stripped for capture).
- **Reminders (`reminderStateFor(…, from)`):** in an office-entered week `timesheet` mode is never due; `invoice` mode is
  due only once the week is approved and the person is on the sheet, with `dueAt` = the later of the normal deadline and
  approval + 24 h. The full-screen timesheet gate and the home note follow /ts/outstanding as before.
- **Launch dependency:** only people with the **Labour Log** tick (or Full Access) can enter hours. If nobody in the
  office has it when the switch date arrives, engineers just see "Not entered yet".
- **Not built / still true:** the tracker's journey file is not imported (home times and miles are typed); Daily Labour's
  header still says IN BUILD; a query can't be raised once a week is approved (speak to the office); pre-existing and
  unrelated — `test-two-factor.mjs` fails since the 8 Nov background-send change (the test never awaits `waitUntil`).

**REMINDERS · EVERY WORKING DAY ACCOUNTED FOR · AUTO-INVOICE · THE WEEK'S SPEND (28 Dec 2026, eighth build — Jamie: "handle
approval and invoices via notifications. Almost hard notifications like the van check ones… enter hours for the previous
day (to the office, snoozed every hour)… directors to approve from Monday morning… blokes told their hours are locked in…
self employed to send their invoice… allow self employed guys to turn on Auto-Invoice… no day can have no information for
some blokes: their day, Holiday (locked and linked to my holiday system), Unpaid, Paternity Leave etc… on the directors'
approval I want to see the week's spend, labour costs on what projects, with breakdowns").** Where an older bullet
disagrees with this block, THIS BLOCK WINS. Test: **`node --no-warnings worker/tools/test-labour-notify.mjs`** (71 cases —
real labour + timesheets handlers on in-memory SQLite, the clock set by the test via `env.__labourNow`; made-up people).
- **Config (`labour:cfg:<tid>`, all director-only on People → settings, POST /labour/config):** `mustAccount` (default
  true), `absenceTypes` `[{id,label,paid}]` (defaults: Unpaid leave, Sick, Paternity leave, Compassionate leave, College /
  training [paid], Not needed that day — **never "Holiday"**; `cleanAbsences` slugs the id, ≤20, at least one must stay),
  `alerts.enter` / `alerts.approve` / `alerts.locked` (default true). All of it applies only to **office-entered weeks**.
- **Every working day accounted for.** `accountScope(cfg, day)` = rule on + office-entered week + Mon–Fri + on/after
  `startDate`; callers also drop bank holidays / shutdown days (`isBankDay` → holidays.js `bankHolidaysInRange`). For a
  person on the **Everyday list** each such day must be: a CONFIRMED day, a booking in the **Holidays system** (the only
  way a day reads "Holiday" — it cannot be typed), or a **reason**. A reason = `labour_days` status `none` +
  `data.absence {type,label,paid,note}` (+ `leaveHours` when the reason is paid). POST /labour/day `mode:"none"` takes
  `absence:{type,note,hours}` and returns **400 `{needReason:true}`** for an everyday person in scope with none; an
  old reason-less `none` row reads `needReason` on the card. **`rangeTally(env,tid,first,last,cfg,P)`** is the ONE tally
  (calendar /month, reminders, week accounting): everyday people are "expected" on every past working day in scope.
  `weekAccount` → GET /labour/week `account {on, missing:[{day,username,name,why}]}`; **POST /week/approve → 409
  `{unaccounted:[…]}` — NOT overridable by `force`** (open queries still are). Sheet rows carry `absDays` + `absences
  {label:count}`; `perDay[day] = {status:"none", absence, paid, hours}`; a paid reason is paid like leave (and counts in
  `leaveMissing` until hours are typed). `myWeek` shows the reason to the engineer (a paid one as a leave day).
- **Reminders.** `labourState(env,tid,cfg,P,now)` → `enter {day,count,names,older[]}` (newest unfinished day in the last
  28 days, approved weeks skipped) and `approve {week,pending,queries,ready,older}` (a week that has ENDED and isn't
  approved — last week falls due Monday 07:00). **GET /labour/attention** (any session, before the capture gate) →
  `notes[]` for the caller: `enter` to LabourLog holders who are NOT Full Access (to the directors with `nobody:true` if
  no such person exists), weekdays from 08:00; `approve` to Full Access; `locked` to anyone on a newly approved sheet
  (`lockedNote`: newest approved office-entered week ≤14 days old, id `week|paidMins|leaveHours|totalPence`, cleared by
  the client POSTing `/prefs {labourLockSeen:id}`; money only for a self-employed person). **portal-config
  `labourGate()`** shows them as a blocking pop-up on every page except auth/sign pages, labour-log.html and
  engineer-timesheet.html: enter → "Enter them now" (`labour-log.html#day=`) / "Remind me in an hour"; approve → "Open the
  week" (`#week=`) / "Remind me in an hour"; locked → "View my hours" / "OK" (shown once). Snoozes in localStorage
  `mlLabSnooze`; the answer is cached 5 min per tab (`sessionStorage mlLabNotes`, cleared on the two work pages); skipped
  for clients and iframes; in View As it shows as a preview and never marks the note seen. **Cron
  `sweepLabourReminders`** (every tick, self-gates London time, working days only, state `labour:reminded:<tid>`): office
  hourly 08:00–17:00 (tag `labour-enter:<day>`), directors every two hours 07:00–17:00 (tag `labour-approve:<week>`); the
  FIRST send is a normal actionable notification, repeats go to the phone only (`remindUser`), and both are resolved when
  the day is done / the week approved. Hooks for tests: `env.__labourPush(u,payload,opts)`, `__labourResolve`, `__labourNow`,
  `__labourNoMemo`.
- **Approval now tells everyone.** First approval of an office-entered week pushes every portal user on the sheet "🔒 Your
  hours are locked in" (days · hours · leave — never pay); a re-approve pushes "were updated" only to people whose
  figures changed. Self-employed tail: "Check them and send your invoice." or "Invoice N has been sent for you."
- **Auto-invoice (the person's own switch).** `engts:cfg.byUser[user].autoInvoice` — **POST /ts/auto-invoice {on}**
  (self-employed only, 403 otherwise; GET /ts/me carries `autoInvoice`); the tick is on the invoice card of
  engineer-timesheet.html in office-entered weeks. At approval `timesheets.createApprovedInvoice(env,tid,user,monday,
  {auto:true})` (exported; the manual Submit calls the same function) makes the PDF from the frozen sheet row, numbers and
  stores it exactly like a submitted one — so the weekly accounts email picks it up. It never replaces an existing
  invoice: the approve reply lists `autoInvoices [{name,number|error}]` and `staleInvoices` (an invoice whose total no
  longer matches after a re-approve — delete it on Engineer Timesheets to redo). GET /week `invoices [{username,auto,
  number,emailed,stale}]` → shown against the name on the sheet.
- **The hard invoice chase is unchanged**: daily push + lock-out after the deadline still follow the per-user
  **Reminder = Invoice** setting on Engineer Timesheets (`reminderStateFor`); in an office-entered week it now runs all
  week once the week is approved. Everyone self-employed on the sheet gets the approval push + the one-off pop-up
  whatever that setting is.
- **Where the week's labour went** (directors, Weekly payroll tab under the sheet): GET
  `/labour/jobcosts?from=<Mon>&to=<Sun>&detail=1` (`detail=1` keeps each row's `people` on the list view) → headline labour
  cost (wages on jobs + paid leave + fuel), then each project / job / site, biggest first, with on-site wages, driving
  wages and fuel as a thin segmented bar in the fixed job-costs colours; tap for who was on it and a link to
  job-costs.html. Notes say when pay on the sheet isn't on a job, POs raised that week, and unconfirmed days.
- **Also fixed:** engineer-timesheet.html `refreshTotals()` no longer runs in an office-entered week (any `change` event —
  e.g. typing invoice details — redrew the OLD totals as zeros); the Weekly payroll tables scroll sideways on a phone
  (`.wkscroll`). portal-config `?v=61`, SW `mostlane-v168`.
- **Not built (Jamie's stated next steps):** the week's spend as an automated email. (Feeding Xero payroll is now BUILT
  but switched OFF — see the next section.) **Launch dependency unchanged:** someone in the office needs the Labour Log tick — until then the
  "enter the hours" reminder goes to the directors and says so.

**DAILY ENTRY ON A DESKTOP — cards fold, marks clear as you type (28 Dec 2026, found taking desktop screenshots for Jamie).**
- **`[hidden]{display:none!important}` in labour-log.html's CSS.** `.cbody{display:grid}` and `.addnew{display:flex}` beat the
  `hidden` attribute, so since the page's first version a "folded" card still showed its whole body (every card always open —
  six people = ~4,500px) and the "＋ Add new" box was always showing. Cards now open only when they need attention
  (`needsAttention`: held, queried, or not ready); ready and confirmed days are folded to one line. **Any new class that sets
  `display` on an element toggled with `hidden` is covered by that one rule — don't remove it.**
- **`refreshMarks(card,d)`** (called from the input handler and from `patchCard`) clears the red "needed" box + chip on a home
  time as soon as it is typed, refreshes a stop's source badge (`data-srcb`, e.g. "no sign-out" → "✓ SiteLog") and un-dims
  ✓ Confirm day once nothing is missing. Before, they stayed red/dim until the card was re-drawn. Home chips live in
  `[data-homechip]`; never re-render the inputs themselves (typing must not be disturbed).
- Wording: the "Anyone else?" SiteLog chip says "scanned in on SiteLog 08:00–16:00" (was "on SiteLog today" on any day); the
  hint under the list says "Wasn't in" (the button's name).
- **Open point put to Jamie:** a company-van day with no miles typed is still "ready" and, now that ready cards are folded,
  gets confirmed by "Confirm N ready days" with £0 fuel on its jobs. No warning exists for it (miles are optional by design).
- Desktop screenshot harness (scratch only, made-up people, never the repo): a stand-in API with a pretend SiteLog DB, Chromium
  launched with `--lang=en-GB` (else time boxes render 12-hour), viewport 1440 wide.

**MILES WORKED OUT · PRICE WORK · RECEIPTS · JOB VALUE + VALUATIONS (28 Dec 2026, ninth build — Jamie: "some people may do 'Price'
work… we agree a rate for a job and that's all in"; "does this calculate mileage between jobs? … default from PO15 5RQ, a second option
for their home postcode, a small button for a start postcode, and one for a finish postcode"; "a section to add a Receipt… paid back on
that week's wages… a receipt image or document uploaded"; "if a postcode is not known… flag this, have a search, offer to save it against
the site"; Job costs "directors only?… enter the job value… valuations… to ensure I don't take too much out". His card answers: the price
is added by a DIRECTOR (the office only ticks Price work and never sees the figure); receipts come from the engineer AND the office).**
Where an older bullet disagrees with this block, THIS BLOCK WINS. Test: **`node --no-warnings worker/tools/test-labour-extras.mjs`**
(170 cases — the real labour + timesheets handlers on in-memory SQLite; postcode / road / place look-ups are stand-ins; made-up people).
- **Miles are worked out, not typed** (`cfg.autoMiles`, default on; `cfg.basePostcode` default **PO15 5RQ**; both in People → settings).
  A day's route = start → each stop in order → finish. Start/finish = the office postcode, or the person's HOME postcode when
  `cfg.milesFrom[user]==="home"` (People editor "Miles worked out from"; home postcode = `profile.homePostcode` / an Additional person's
  `rules.homePostcode`, typed by a director). Per day (stored): `d.miles = {from:"office"|"home", start, finish}` — the two buttons on
  the card switch Office/Home for that day; **＋ start postcode / ＋ finish postcode** are one-offs. Per journey: `legMi` + `legSrc`
  (`calc` road miles · `est` straight line ×1.25 when the road look-up fails · `typed`; a legacy `legMi>0` with no `legSrc` = typed). A
  typed figure is never touched; "↺ work it out" clears it. `fillMiles()` runs on every unconfirmed day when it is built AND again in
  POST /day before storing (the browser's figure is never trusted for an untyped leg); a CONFIRMED day is never reworked. Skipped for
  no-vehicle/passenger, `basis:"site"` days and days with no stops. A stop's place, in order: its own `s.pc` → the job (lat/lon or
  postcode) → the site register by code (pin or postcode, numeric-aware) → the project → `labour_places` (a remembered name). Caches
  (self-migrating): **`labour_geo`** (postcode → lat/lng, postcodes.io), **`labour_routes`** (a→b road miles, Google Distance Matrix with
  the existing `GOOGLE_MAPS_KEY`; the reverse direction is accepted; ≤48 look-ups a request), **`labour_places`**. Card-only, never
  stored (`CARD_ONLY`, stripped by `storeJson`): `d.milesInfo`, `d.milesNote`, `s.noPc`, `s.priceIn`. The office never sees a home
  postcode (only "Home" / `homeSet`). Hooks for tests: `env.__labourGeo`, `__labourRoute`, `__labourPlace`, `__labourNoMiles` (the four
  older labour test files set this).
- **Postcode not known:** the journey reads "no postcode", the card says so in red, and warnings **`nopc`** / **`nohome`** (miles set to
  Home, no home postcode) / **`nobase`** keep the day out of "Confirm N ready days". **🔎 Find the postcode** → GET **/labour/place?q=**
  (`placeSearch`: a typed postcode is checked; our own sites; postcodes.io; Google Geocoding, else the Distance-Matrix address trick —
  fails soft) → POST **/labour/place `{name, code, jobId, ref, postcode, save}`**: with `save` it is written against the SITE (only if
  the site has no good postcode), else the job, else remembered by name; without `save` it is used for that stop only (`s.pc`).
- **Price work** — an agreed, all-in price for a job instead of hours. `cfg.priceWork[user]` (director, People → "Does price work").
  Stop fields `price:true` + `priceAmt` (director-only: `stripMoney` removes it and sets `priceIn`; an office save keeps the stored
  amount; the office can only tick Price work for someone set up for it). `computeDay` adds `priceN, priceMins, pricePay, priceMissing,
  hourlyPay, allPrice`: the price job's time on site, the drive INTO it and (if it is last) the drive home are not paid by the hour,
  and no own-vehicle mileage is paid on those journeys (`fuelMiles` = the miles fuel is paid on; sheet `perDay.paidMiles`). A day of
  price work ONLY needs no times, no home times and no hourly rate. **A day that mixes hourly work with a price job needs the price
  job's in and out times** (`PRICE_TIMES` in `missingFor`) — otherwise its hours would be paid twice. `allocateDay` puts each price on
  its own job as on-site wages. POST **/labour/price `{date, username, i, amount}`** (director; also the £ box on the job and the
  "Price work this week" table on Weekly payroll). Confirming a day with a price missing pushes the directors (tag `lprice:<dayId>`);
  **/week/approve → 409 `needPrices`, NOT overridable**. A matched mate never copies the lead's price (`mateStop`) — they are paid their
  own hours. Not sent to Xero (it isn't hours).
- **Receipts** — table **`labour_receipts`** (pending | ok | rejected; kinds materials/parking/fuel/other). **A photo or PDF is
  required** (≤15 MB) → R2 `labourreceipts/<tid>/<user>/<day>/…`, opened only through signed **GET /labour/receipt-file**
  (PUBLIC_ROUTES; no link at all without a signing secret). POST **/labour/receipt** (multipart; before the capture gate): an engineer's
  own = `pending` and pushes the office (tag `lrc:<id>`); the office adding one for someone, or a director, = `ok`. POST
  **/labour/receipt/check `{id, action: ok|reject|reopen|edit,…}`** (capture; nobody checks their own unless a director; reject needs a
  reason), POST **/labour/receipt/delete** (your own while pending; the office in an open week), GET **/labour/receipts**.
  **Which week pays it (`receiptWeek`)**: the week of the receipt's date if that is this or last week and still open, else the week
  being entered now, rolling past approved weeks — and **never a week before `officeEntryFrom`** (nobody approves those here). Sheet
  rows gain `expenses, expensesN, expensesPending, price, priceN, priceMissing, toPay` (To pay = pay + fuel + receipts); the lock
  fingerprint includes them; the self-employed invoice gets "Price work" and "Expenses (receipts)" lines (`createApprovedInvoice`
  allows a week with only receipts). A receipt with a job picked costs to that job as materials (`pos` entry `receipt:true`). After
  approval only a director can change an accepted receipt (the sheet then asks to be re-approved). Pages: a Receipts block on every
  day card + "Receipts this week" on Weekly payroll (labour-log.html); a **🧾 Receipts** card + photo pop-up on the engineer's hours
  (engineer-timesheet.html, office-entered weeks only; the image shrink always settles — 8 s timeout). Not sent to Xero.
- **Job costs: value, profit, valuations** (directors only, as the whole page is). A project's value + valuations are the EXISTING
  `proj_fin` store (costing.js — now exports `computeFin, normName, getProjFin, addProjValuation, deleteProjValuation`; the old Job
  Costing page and the project hub read the same figures); a job's value is `sla_jobs.data.orderValue`, its valuations sit in proj_fin
  under `job:<jobId>`. POST **/labour/jobvalue**, **/labour/valuation**, **/labour/valuation/delete** `{project|job, …}`. `finView` →
  `row.fin {value, valuations, drawn, cost, drawnVsCost, profit, marginPct, leftToDraw, overdrawn, overCost}` — attached only on a
  single job/project opened for ALL TIME (profit over a date range would mislead); list rows carry `value` + `drawn`. job-costs.html:
  the "Value, profit and what has been drawn" card (job value box, five tiles, cost and drawn meters, valuations with a running "drawn
  to date"), a confirm before a valuation that takes the total past the job value, red flags for overdrawn / cost over value.
- **Usual price + "nearly all price work" (28 Dec 2026, tenth build — Jamie: one engineer "is only ever price work 99.9% of the
  time", at a fixed price).** `labour:cfg.priceUsual[user]` (a director's figure — People → "Usual price for a job"; setting it also
  sets `priceWork`) and `cfg.priceAlways[user]` ("Nearly all their work is price work"). `applyPriceDefaults(d,cfg)` (helpers
  `usualPrice`, `alwaysPrice`) runs on days STILL BEING ENTERED — in `assembleDay` and in POST /day before storing, never on a
  confirmed day: an always-person's site stops with `price == null` become `price:true` (a job unticked by hand is stored
  `price:false` — `cleanStop` keeps it — and stays hourly), and any price stop with no price takes the usual one. So the amount is
  STORED on the stop at save time (a later change to the usual price never re-prices a confirmed day); a typed price always wins;
  POST /price with a blank amount goes back to the usual price. The office never sees the figure (`stripMoney` drops `d.priceUsual`;
  `personOut` gives `priceUsual` to directors only). No "Price needed" push and no `needPrices` block when the usual price filled it.
  `priceList` looks 7 days back and sets **`again:<day>`** when the same person has a price on the same job/site on an earlier day
  (a job run over two days may be one price — the director makes one £0), and `usual:true` for a director. Job costs no longer flag
  "no pay rate" for a price job (`buildJobCosts`: `noRate` only for time paid by the hour). Page: People editor fields + chips
  ("nearly all price work · £N a job", "no hourly rate" without the ⚠), new stops for such a person start ticked, the price box says
  "their usual price", weekly table "usual" / "⚠ also priced on…". Weekly payroll notes and headings got a light backing
  (`#wkWrap .hint/.costh`) so they read over the page background. Tests in `test-labour-extras.mjs` (170 cases). **The `again` flag described here is superseded by the ONE PRICE PER JOB block below.**
- **Van drivers head the daily list (29 Dec 2026, eleventh build — Jamie: "the guys who are allocated vans in vehicles are
  automatically the top people to enter their hours first").** `loadPeople` now reads `users.vehicle_assigned` (the field /fleet/assign
  keeps in step) → `p.van` = the registration, upper-cased, active portal users only (never an Additional person or a leaver). It rides
  on the day card (`finishDay` → `d.van`), GET /day `allUsers[].van` (so someone added by hand carries it) and `personOut.van` (People
  chip "🚐 REG — listed first each day"). It is derived every time, NEVER stored (`cleanDay` whitelists the day; a posted `van` is
  dropped). labour-log.html `renderDay`: sort = **van first**, then still-to-do, then everyday, then name; when anyone has a van the
  list gets two `.grphead` headings — "🚐 Van drivers · N to do / X of N still to do / all N done ✓" and "Everyone else · …" — and each
  van driver's card header shows a "🚐 REG" pill (the office finds the tracker by it). No setting: allocate or remove the van in
  Vehicles and the person moves. A van does NOT put anyone on the Everyday list (that is still People → ✓ Everyday). The five labour /
  Xero test files' `users` table gained `vehicle_assigned` and their user INSERTs name their columns. Tests: "van drivers" block in
  `test-labour.mjs` (222 cases).
- **Not built / to know:** a day-rate person on a mixed day gets the day
  rate plus the price; the 5 Chapplins sites with no postcode or pin will ask for one the first time they are used; the tracker's
  journey file is still not imported (times are typed; miles no longer are).

**DAYS ENTERED AHEAD — "not in for the rest of the week" + COLLEGE DAYS (29 Dec 2026, twelfth build — Jamie: suggest
someone each day "but let us snooze him (didn't work), an option to put him snoozed for the week would be nice"; an
apprentice "goes to College on Tuesdays… set him up for this automatically and enter his standard college hours… allocate
him a job every Tuesday for college… hidden by default until the Sunday evening at 5pm before the week starts… For me,
they should always show on the scheduler". His card answers: 8 paid hours and 08:00–16:00 for now (he'll confirm);
in-centre review days are college days, said in the description; the college job closes itself.)** Where an older bullet
disagrees with this block, THIS BLOCK WINS. Test: **`node --no-warnings worker/tools/test-labour-college.mjs`** (70 cases —
the real labour + sla handlers on in-memory SQLite, the clock set by the test; made-up people).
- **A day entered ahead = a `none` row carrying `data.pre = {kind:"week"|"college", at, by, from?}`.** Only server code
  sets it (`cleanDay` drops a posted `pre`; `preAbsent` is in `CARD_ONLY`). **What happened beats what was expected:** if
  job-app time, a SiteLog scan or a booked job (not the college job) exists for that day, `assembleDay` shows the built
  card instead, flagged `preAbsent` → warning **`pre`** ("Marked as not in for the week… / Set up as a college day…, but
  time was recorded or a job was booked that day"), and `rangeTally` counts the day as STILL TO DO (so the reminders chase
  it and the week can't be approved) until someone confirms it or marks it not in again. Booked holiday wins over a pre row
  (card shows `off`; `buildSheet` and `myWeek` skip the pre row; `myWeek` also hides pre rows for future dates).
- **Rest of the week** — POST /labour/day `mode:"none"` + **`throughWeek:true`** writes the same reason (kind `week`) on
  every later day to Friday that has no stored row, isn't a bank holiday and has no booked leave; reply `also:[dates]`.
  POST /labour/day/remove + `throughWeek:true` also removes the later `pre.kind='week'` rows of that week (`also:n`).
  labour-log.html: a tick on the Wasn't-in box (Mon–Thu only), the last reason per person remembered in localStorage
  `mlAbsLast` and pre-picked, "· for the week" on the Not in line with **undo to Friday**. No per-person setting — it is
  for someone kept on the Everyday list who only works now and then.
- **College days** — `labour:cfg.college[username] = {on, hours, start, finish, place, address, postcode, course,
  dates:[{d, note}]}` (director only, People editor "🎓 Goes to college on set days"; POST /labour/person `{username,
  college:{…, datesText}}` — `parseCollegeDates` takes `DD/MM/YYYY` or `YYYY-MM-DD` + an optional note after a dash; an
  unreadable date is refused BY NAME; not for Additional people). Sync state lives apart in app_config
  **`labour:college:<tid>`** `{<lc user>: {username, sig, made[], todo[], fail{}}}`. `syncCollege` (≤10 dates on save,
  ≤8 a cron tick via **`sweepLabourCollege`**) does two things per date: (1) writes the pre row — reason id `training`
  (else the first reason matching /college|training/), `leaveHours` = the paid hours, note "College — place · note" — ONLY
  in office-entered, unapproved weeks, never over a row somebody entered, never on a weekend / bank holiday / booked
  leave; (2) creates the scheduler job (dates ≥ today). A date in `made` is never re-made (a day the office undid or a job
  it deleted stays gone); changing hours/times/place re-queues every date and re-works unapproved days; a removed date
  loses its row and job; switching off clears the future ones. `/labour/people` rows carry `college {on, hours, total,
  ahead, next, setUp, waiting}` (office too — no money in it).
- **The college job (sla.js)** — id **`college:<normId(user)>:<YYYY-MM-DD>`**, ref "🎓 College", `college:true`,
  `collegeFor`, `storeType:"college"`, no priority, no SLA target, all four requires* false, Scheduled at the London
  start/finish, **`release:{mode:"at", at: collegeReleaseAt(day)}`** = 17:00 London on the Sunday before that Mon–Sun week
  (the normal release sweep sends the push then). Exports `collegeJobId`, `collegeReleaseAt`, `upsertCollegeJob`,
  `removeCollegeJob`, **`sweepCollegeJobs`** (cron: sets a college job Complete once its finish time has passed — "closed
  by itself"). **Kept out of everything that treats a job as work:** `GET /sla/jobs` returns them only with **`?college=1`**
  (sla-scheduler.html asks for that; the board, hub, stats don't), and they are excluded from not-attended, nearby,
  Co-op stats, drainage, the fallback list, subcontracted rows; `trackJobTime` ignores status taps on one; Daily Labour
  ignores them as a booking, as work, and in the job picker (`COLLEGE_ID`). They DO count as "has a job that day" for the
  fallback / series-clash checks (he isn't free) and show on Where's everyone.
- **Pages:** sla-scheduler.html — indigo `.day-job.college` / `.week-job-chip.college`, not draggable, never in the tray
  or any suggestion/optimiser list, 🙈 while hidden from the engineer. engineer-job.html — `lockIfCollege()` (banner,
  status / photos / note / signature / PO all hidden). labour-log.html — People chip "🎓 college · N days to come (next …)
  · Nh paid", the editor box (saves on change, status line "N college days · N still to come · all set up ✓ / N being set
  up"), Not in line "· 🎓 college day".
- **To know:** a paid college day is paid hours × the person's hourly rate — no rate = £0 (and it is paid whether the
  person is employed or self-employed, because the reason is ticked paid); college rows only exist from the switch-over
  week; nothing is written into a week once it is approved; the dates are whatever was typed — there is no "every
  Tuesday" rule, so term breaks are simply not listed.

**ONE PRICE PER JOB — price work that runs over two days (29 Dec 2026, thirteenth build — Jamie: "sometimes [a] price may span
two days. I suppose if he has the same job across two days allocated to him, that would then split the cost? … extremely rare").**
Where an older bullet disagrees with this block, THIS BLOCK WINS. Tests: the "ONE PRICE PER JOB" cases in `test-labour-extras.mjs`.
- **A price the SYSTEM filled in is marked `stop.priceAuto:true`** (a typed one never is). `applyPriceDefaults(d, cfg, prior, keep)`
  works every `priceAuto` (or unpriced) price stop out afresh on each save of a day still being entered — so a draft follows the
  person's current usual price — via `autoPrice(s, usual, at)`. **The SAME JOB again (same `jobId`) for the same person does not take
  the usual price twice:** later in the same day, or on another stored day within ±`PRICE_SPAN` (31) days (`pricedElsewhere(env, tid,
  cfg, username, day)` → Map jobId → the day whose stop carries a price > 0), that visit is **£0 with `priceWith:<the day that carries
  the price>`**. It does NOT halve the price across the days — the first visit stored keeps it (order doesn't matter: entering the
  earlier day second gives THAT day the £0). Job cost and pay are the same either way; a director who wants it split types the two
  figures. Only the same job RECORD is shared — two different jobs at one site (incl. the copies made by "📆 Allocate on more than
  one day", which have their own ids) are two prices and only FLAGGED.
- **A confirmed day is never re-priced:** `keep` (POST /day on a day whose stored status is ok/matched) leaves its `priceAuto`
  figures alone, and the office path restores them from the stored stop. If the day that carried the price is changed afterwards, a
  DRAFT sharing it takes the usual price itself on its next build/save; a CONFIRMED sharing day stays £0 and the weekly table flags it.
- **Who typed it:** the page deletes `priceAuto`/`priceWith` when a director types in the price box; POST /price with an amount does
  the same; POST /price with a blank amount goes back to what the system gives (usual price, or £0 shared). Server guard for an old
  page: a director's posted `priceAuto` amount that isn't 0, the usual price or the stored auto figure is treated as typed. The office
  can never change a figure (its posted price fields are ignored; a typed stored price is kept, an auto one is worked out again).
  `cleanStop` keeps `priceAuto` (+ `priceWith` only with a £0 amount); `mateStop` strips both; `stripMoney` leaves them (no money in them).
- **Weekly "Price work this week" (`priceList`)** rows gain `shared:<day>` (+ `orphan:true` when that day, inside the scanned range, no
  longer carries a price for the job). `again:<day>` is now keyed on the job OR the site (it used to miss a different job id at the
  same site) and is not raised for a shared or £0 row.
- **Page:** the stop's price bar reads "One price for this job — it is on Thu 17 Dec, so nothing more is added here" (office: no box,
  no figure; director: box shows 0, "Type a price to change that"); the page's own pre-fill of the usual price (tick / new stop) is
  sent marked `priceAuto` so the server can share it; `applySaved` takes the server's figure for any price nobody typed. Weekly table:
  "same job as Thu 17 Dec — one price, it is on that visit" · "⚠ was sharing the price on …, but that price has gone" · "⚠ price work
  there on … too — one price or two?".
- **Overtime (checked the same day):** it is per person in the Engineer Timesheets record (`overtimeMult` + `overtimeThresholdH`;
  no multiplier = no overtime — there is no default). Live, only two people have it. There is NO one-off overtime for a single day.

**NOBODY OVER- OR UNDER-PAID — the money audit (29 Dec 2026, fourteenth build — Jamie: "look for any parts that are not tieing
together… 100% accurate… I can not afford any errors").** Where an older bullet disagrees with this block, THIS BLOCK WINS. Test:
**`node --no-warnings worker/tools/test-labour-money.mjs`** (60 random weeks: sheet = its days = what the person sees = their invoice =
job costs = Job Costing page = job card, plus the guards below). **Run it after touching anything that moves money.**
- **Approval REFUSES (409, not overridable) in an office-entered week when somebody would be paid wrongly** — `payStops(sheet)`: time off
  with no paid hours, days still drafts, no pay rate, an office clock still running, an office finish nobody confirmed. Also
  `notEnded` (a week still running) and `unaccounted` now covers ANYONE with recorded/booked/started work, not just the everyday list.
  These used to be an "Approve anyway?" prompt. GET /week returns `payStops` + `ended`; the "ready to approve" notice counts them.
- **Approval reads are STRICT:** `strictEnv(env)` (`__labourStrict`) makes the soft-failing reads (holidays, bank holidays, rates, leave
  hours, tally, office hours) throw, so a database hiccup stops the approval instead of freezing a sheet with a holiday missing. The
  price-per-job look-up on a day save is strict too (else a job could be priced twice).
- **Half a day worked + half a day booked off:** the leave half is now asked for (it was silently dropped) and kept beside the worked day
  (`perDay[d].halfLeave/halfHours`) so the invoice and Xero carry both halves.
- **Re-approving after payroll was RUN** keeps what was paid (`sheet.ranBefore`) and the page shows only the difference owed / overpaid.
- **A paid day off fills itself in:** `labour:cfg.leaveDayHours` (People → settings, director; live value 8) — holiday / bank holiday for an EMPLOYED
  hourly person when nobody typed the hours, half for a half day (`stdLeave`); typed hours win; blank = the office types each one.
- **A matched mate follows the lead both ways** (`holdMates`): lead reopened / removed / marked not in → mate back to draft, still tied;
  signed off again when the lead is.
- **Day rate:** a day under 6h, or mixed with price work, is flagged (`dayrate` / `dayprice`) and kept out of "Confirm N ready days".
- **Office staff / directors who scan on to a site** are no longer expected on the daily list (`notCosted`) unless on Everyday.
- **An engineer can no longer set their own pay rate** (POST /ts/me ignores `rate`/`rateType` — it fed Daily Labour), nor delete an invoice
  already emailed to accounts. Late invoices go within the hour (to Friday 18:00) instead of waiting for next week's slot.
- **Every cost page uses confirmed labour from `officeEntryFrom`:** costing.js `/costing/summary` (Job Costing, project hub) and
  `/costing/job-full-cost` (job card) take labour + fuel from `labour.confirmedLabour()` for days on/after that date; before it, unchanged.
- **Known, not built:** a bank holiday someone WORKED isn't credited back in the holiday system by itself (mark it in Holiday Admin);
  project hub's visits list still comes from job-app taps; no rate history (an unapproved old week prices at today's rate).

**DAY-RATE VALUE · "INVOICES PER JOB" · OFFICE BANK HOLIDAYS (29 Dec 2026, fifteenth build).** Where an older bullet disagrees with this
block, THIS BLOCK WINS. Tests: `test-labour-money.mjs`.
- **A day rate buys 8 hours.** `DAY_RATE_SHORT` = 8h: a shorter day (or one with no times) raises warning `dayrate` and is not "ready".
  `computeDay` returns `dayVal {rate, mins, hourly, pro, short, travel, paidPro}` for a day-rate day with no price work — hours = the paid
  hours by their own rule, else time on site; `pro` = rate × hours ÷ 8, never over the day rate. **Full Access only** (`stripMoney` /
  `stripSheetMoney` drop it). `day.proRata` = a DIRECTOR ticked "Pay pro rata for this day" → that day pays `pro` (sheet, jobs, invoice);
  an office save can't set or clear it. Page: a box on the day card, and "Day rates — value for money" on Weekly payroll and Reports.
- **`labour:cfg.noHours[username]`** (People → "Invoices per job — never needs hours", director): a contractor with a portal login who is
  booked on jobs but never entered here — off the daily list, suggestions, sheet, reminders and the "every day accounted for" check
  (`notCosted`). Their cost reaches a job or project ONLY through a subcontractor PO; never add a second cost entry for them (double count).
- **A contractor booked with no PO (`noPoJobs`, GET `/labour/nopo`, director)**: every job a `noHours` person is assigned to that has no PO to
  them (matched on `po_log.job_id` + supplier name) — shown at the top of job-costs.html (list, and on that one job/project). Who it goes to = the
  Subcontractors-page entry with the same EMAIL as their portal login (else same name). `near` = a PO to them at the same site/incident not tied to
  this job ("check first"); `failed` = PO raised, email didn't send. **📧 Raise PO & email** → preview → the normal `/sla/jobs/{id}/subcontract`
  route with **`{poOnly:true, done}`**: same PO + email + lock, but the job's STATUS is left alone; `done:true` = "purchase order for work already
  done" wording (`opts.poDone`), never "please attend". 409 if the job is recorded with a different subcontractor. **No PO needed** → POST
  `/labour/nopo/dismiss {jobId, undo?}` (app_config `labour:nopo:<tid>`). If the PO system can't be read nothing is listed.
- **Office bank holidays are PAID (office.js `leaveMark`)**: 8h, taken from their allowance by the holiday system — part-timers too, whichever days
  they work. Clocked time that day is topped UP to 8h, not added; marked "worked" in the holiday system → clocked time only. Xero kind `bank`.
- **Fixed:** an office booking spanning a weekend used to pay 8h for the Saturday AND Sunday. Weekend days now count for nothing.

## Xero payroll feed — BUILT, SWITCHED OFF (routes/xeropayroll.js + lib/xero.js + xero-payroll.html — 28 Dec 2026)
Jamie: "Paid weekly. I don't want to turn this feature on yet, but I want it understood and built ready to turn on."
Approved hours from Daily Labour → **Xero Payroll (UK) timesheets**. **Nothing reaches Xero unless app_config
`xero:payroll:<tid>` has `enabled:true`** — there is no such row live, and no Xero credentials exist. Do NOT switch
it on, create a Xero connection, or send anything without Jamie's say-so. Test:
**`node --no-warnings worker/tools/test-xero-payroll.mjs`** (93 cases — real handlers on in-memory SQLite with a
stand-in Xero via `env.__xeroFetch`; made-up people and ids). **It has never run against real Xero.**
- **Two routes into Xero, only one built.** *Payroll* (employed, hourly, paid weekly — field AND office): this feed.
  *Subcontractors* (self-employed): NO feed — their portal invoice already reaches Xero as a bill through the
  accounts mailbox and the bookkeeping tool. Salaried directors are simply never linked. People marked "not paid by
  us" and Additional people are never sent.
- **Source = the FROZEN approved sheet only** (`labour_week.data` — `sheet` rows + `office` rows), never live figures;
  only office-entered weeks (`labour.feedInfo` → `officeEntryFrom`). labour.js changes for it: `perDay` carries
  `absenceId` and `bank`; `officeRows` returns `days` + `holidays`; `/week/approve` calls
  `xeropayroll.onApproved` (dynamic import, `ctx.waitUntil`) — a no-op unless `enabled && autoSend`.
- **What is sent: HOURS ONLY.** One timesheet per person per Xero pay week (`periodsFor(cal, weekStart)` reads the
  person's Xero pay calendar — Weekly / Fortnightly / FourWeekly; a pay week that isn't Mon–Sun is handled by reading
  the neighbouring approved weeks, and waits if one isn't approved; Monthly → "can't be sent"). One line per day per
  kind: `ordinary`, `overtime`, `holiday`, `bank`, `leave`, `abs:<reasonId>` (`dayItems`). A kind with no Xero pay
  item chosen is NOT sent and is shown "add in Xero by hand". Never sent: pay rates (Xero holds them), mileage,
  unpaid leave, office bank holidays (not in the approved office hours). Units rounded to `decimals` (2).
- **Config** `xero:payroll:<tid>` = `{enabled:false, autoSend:false, approve:true, decimals:2,
  people:{<lower username>:{employeeId,name,include}}, rates:{ordinary,overtime,holiday,bank,leave,abs:{id:rateId}},
  scope}`. Three switches: `enabled` (master), `autoSend` (send when a week is approved), `approve` (approve in Xero,
  else leave as Draft). Enabling is refused (400 `{missing:[…]}`) unless connected + a normal-hours pay item + ≥1
  linked person. Switching off also clears `autoSend`.
- **Sending** (`sendWeek`): per person-period compare with what Xero holds (always re-read `GET /Timesheets/{id}`) —
  states `new | change | remove | approve | same | paid | foreign | waiting | blocked | unchecked | none | unlinked`.
  A change = RevertToDraft → DELETE → POST (with `Idempotency-Key`) → Approve. **A `Completed` (paid) timesheet is never
  touched.** A timesheet the portal didn't make (`foreign`) is only replaced with `replace:true` (the page asks).
  Every send is a row in **`xero_timesheets`** (id `<tid>:<employeeId>:<periodStart>`, status sent|draft|removed|
  failed, `hash` of the lines → an identical re-send does nothing). Auto-send pushes the directors "✅ Hours sent to
  Xero" / "⚠️ Xero payroll needs a look".
- **Rate check:** the preview reads each linked person's Xero `SalaryAndWages` and WARNS when the portal's rate
  differs (Xero's is what they're paid; the portal's is what job costs use). Never blocks.
- **Connection (lib/xero.js):** Xero **Single Organisation App** + **Client Credentials** (Xero stopped selling
  "Custom Connections" on 1 Dec 2026; client credentials need their paid **Maker** plan — AUD 25/month ex tax when
  built; only the Xero org OWNER can create the app). Scopes `payroll.employees.read payroll.settings.read
  payroll.timesheets`. **Worker SECRETS `XERO_CLIENT_ID` + `XERO_CLIENT_SECRET`** (dashboard only — a plain variable is
  wiped by the next git deploy; never in git, D1 or the browser). Token `POST identity.xero.com/connect/token`
  (30 min, no refresh token; in-memory VALUE memo, re-minted once on 401; 429/503 retried once). `xeroFetch` never
  throws for a Xero refusal — `{ok,status,data,error}` with Xero's own words. From Xero's employee record ONLY id,
  name, pay calendar and "has left" are kept — never date of birth, address or NI number.
- **Endpoints** (`/xero-payroll/*`, **Full Access only**): GET `/week?week=` (strip state, no Xero call), `/status`,
  `/setup[?fresh=1]`, `/preview?week=[&fresh=1]` (works with NO connection — shows the hours unchecked), `/log`;
  POST `/config`, `/send {week, usernames?, draft?, replace?}` (409 while off).
- **Page xero-payroll.html** (directors; no tile or sidebar entry — reached from the line under the sheet on Daily
  Labour → Weekly payroll, `#wkXero` / `loadXeroStrip`; deep link `#week=`): status card + Switch on/off, "What would
  go to Xero" per person, Send (+ "as drafts"), four set-up steps (connect · link people [name-suggested] · pay items
  · how it sends), "How this works, in plain words", and "What has been sent". Help guide + activity-log entries added.
- **Not built:** Xero leave requests (holiday booked through Xero's own leave balances — holiday only goes as hours
  on a pay item, if one is chosen); project tracking on timesheet lines; per-project lines on the subcontractor
  invoice (suggested, not approved); any monthly pay calendar.

## Job programmes (routes/programmes.js + programmes.html / programme-edit.html / programme-view.html — Aug 2026)
**Notes & items to discuss (Aug 2026):** below the Gantt the builder has a
"📝 Notes & items to discuss" card editing **`data.noteItems` = [{id,text,discuss}]**
(separate from the top settings `data.notes` free-text "assumptions/exclusions"
blob, which still exists). Each row is a note with a "To discuss" toggle;
autosaves via the normal `queueSave` (part of `data`, no worker/route change).
It flows read-only to **programme-view.html** (`renderNoteItems`: plain notes as
bullets + a highlighted "❓ To discuss" box, blanks skipped, card hidden when
empty) and to the **PDF** (`lib/progpdf.js` notes page: free-text notes, then note
bullets, then a "To discuss" list; page-break guarded). (PDF: a themed box directly below the chart when it fits — keeps a short programme to 2 pages — else its own page.) NOT yet in the Excel
export (progpdf/PDF is the primary locked share format). No programme-gantt.js
change (kept off the shared renderer), so no `?v=` bump.
Build a **programme of works** (Gantt: sections + activity rows on a weekly grid)
in the portal and share it with clients by **revocable link — never a file**
(Jamie's "locked hard" requirement: Excel can't be locked, so nothing leaves the
portal). Permission **`Programmes`** (new PERMISSION_KEYS entry; FullAccess
implies) gates the 📊 Programmes tile + sidebar item + all /prog/* admin routes.
**Model:** the working **draft** autosaves (Jamie's no-save-button rule);
**📤 Issue** freezes it as an immutable revision (Rev A, B, … `revLabel`);
**🔗 Share** creates a token link (`programme-view.html?t=<hex>`; optional
access code + expiry days + view-only, per-link open counter, Revoke kills it).
The client page (NO auth.js/portal-config — public) fetches **POST
/prog/shared/open** {token, code} which serves ONLY the latest ISSUED revision,
watermarked; **✎ Suggest changes** gives the client an editable COPY (same
shared renderer) submitted via **POST /prog/shared/suggest** — stored in
`programme_suggestions` (+ push to the programme's creator), the issued
revision untouched. The builder's 💬 suggestions list shows a per-row **change
diff** (`MLProg.diff`, vs the revision it was made against), with "↪ Load into
my draft" / incorporated / dismissed. Both /prog/shared/* are PUBLIC_ROUTES
(token verified in-handler). **`programme-gantt.js?v=1`** = the ONE shared
renderer (`window.MLProg`: render editable/read-only, blank, uid, diff) used by
builder + client page, sticky first column, week columns from the Monday of the
earliest activity, today line, milestones (◆), per-row colour + progress %.
Tables (self-migrating + schema.sql): **job_programmes** (draft),
**programme_revisions**, **programme_shares**, **programme_suggestions**.
Headers on the two admin pages carry `padding-right:60px` so the fixed 🔔 bell
never covers the header buttons. Help group "Job programmes" (build/issue +
share/suggest).
**v2 — matched to Jamie's Excel example (`Programme (TURN OFF AUTOSAVE).xlsm`,
received 16 Aug):** the workbook is a DAY-level programme (Works · Contractor ·
Start · End · Days · Wknd; daily dd/mm+ddd columns; "X" day cells coloured by
contractor via CF; per-contractor filtered tabs; MIN/MAX Start/End/Days summary;
end = `WORKDAY(start,days-1)` unless Wknd=TRUE). `programme-gantt.js?v=2`
replicates that model: data = `{contractors:[{id,name,colour}], tasks:[{name,
contractor,start,days,wknd,progress,milestone}]}` (**`MLProg.migrate`** flattens
old v1 `{sections}` drafts), DAY columns with weekend shading, **end date
computed weekend-skipping** (bars SPLIT around weekends unless wknd), bars
coloured by contractor (legend editor in the builder; default palette = the
workbook's: #00B0F0/#92D050/#FFC000/#852C98 + grey), Start·End·Days summary
line, and **filter chips** (the per-contractor tabs). **Contractor-scoped share
links**: `programme_shares.contractor` + `programme_suggestions.contractor`
(self-migrating ALTERs) — a scoped link's /prog/shared/open **filters tasks
server-side** so a subcontractor only ever receives their own rows; their
suggestion carries the contractor, the builder diffs against the same-filtered
base (no false "removed"), and "Load into my draft" **merges only that
contractor's tasks** (everyone else's untouched). The workbook's VBA
(theme/dropdown refresh, sheet password) is NOT needed — the portal replaces it.
**AI draft-from-a-document (Aug 2026):** a "🤖 Draft from a document" button on
programmes.html opens a modal that reads a **specification/scope (PDF via PDF.js,
.xlsx via xlsx-lite, or text/CSV) ENTIRELY IN THE BROWSER** (nothing uploaded —
only the extracted text is sent) — or the office can paste the scope.
**Scanned / image-only PDFs (no text layer, e.g. "Print to PDF" of pictures):**
when browser extraction yields < 40 chars the client base64-encodes the PDF and
posts it as `pdfBase64`; the worker sends it to Claude as a **`document` content
block** (`{type:"document",source:{type:"base64",media_type:"application/pdf"}}` —
GA, no beta header) so Claude OCRs it with its own vision (capped ~6 MB; this is
the one path where the file itself is sent, surfaced in the modal status). A **"Notes
for the AI"** box passes free-text steering (who's subcontracting which trade,
timing/sequencing constraints) that is sent as **prioritised INSTRUCTIONS** ahead
of the document in the prompt (`notes` in the POST body; the endpoint accepts a
notes-only draft with no document too). **POST
/prog/ai-draft** (Programmes|FullAccess) calls the **Anthropic Messages API**
(`env.ANTHROPIC_API_KEY` secret; model `env.ANTHROPIC_MODEL` || `claude-sonnet-5`)
with a **forced tool** (`build_programme` input_schema → structured JSON: title,
contractors[], tasks[] with `startOffset` in working-days + `days` + milestone),
then materialises it into a BRAND-NEW `job_programmes` **draft** (contractor names
→ ids + palette colours; `startOffset` → real dates by adding working days to the
chosen start date, default next Monday, weekends skipped) and returns its id →
the page navigates to programme-edit.html?id= so Jamie refines and issues as
normal. **Nothing is issued or shared automatically.** Fails gracefully with a
plain-English message when the secret is missing / the key is rejected / the
model isn't available on the key (tells Jamie exactly what to add in the
dashboard). Pair it with the builder's **"Auto-order"** button (sorts task lines
by start date so a drafted or hand-built list staggers correctly).
**Date-shift tools + AI edit (Aug 2026):** the builder toolbar adds **🗓 Shift
dates** (a modal: move the WHOLE programme to a new start date or by ±N days;
or **move one task to a date and ripple every task starting on/after its
original date** by the same delta, keeping the sequence — pure client-side date
maths, `dParse`/`addDaysISO`/`daysBetween`), a single-level **↩ Undo** (stashes
a JSON snapshot before any shift/AI edit), and an **"✨ Ask AI" edit box** — a
plain-English instruction ("compress into two weeks", "push everything back a
week", "make the M&E take 5 days") POSTed with the current draft to **POST
/prog/ai-edit** (Programmes|FullAccess). That endpoint (shared `anthropicStructured`
helper, forced `revise_programme` tool → full revised programme with absolute
`start` YYYY-MM-DD + working `days` + `wknd`/milestone) returns a complete revised
programme the client adopts into the DRAFT (issued revisions untouched; contractor
COLOURS preserved by matching names to the existing legend). Undo reverts it.
The whole reshaping set (Auto-order, Shift dates, Ask AI, Undo) lives under one
**🛠 Tools** dropdown in the builder toolbar. **Resizable "Works" column:** drag
the handle on the Works header to widen/narrow it; the width is stored on the
programme as **`data.worksW`** (px) and flows through to BOTH exports — progpdf.js
`applyWorksWidth()` scales it to PDF points (230px≈168pt), and programme-export.js
scales it to Excel char-width (230px≈34). `programme-gantt.js?v=5`,
`programme-export.js?v=2`.
**Extra works highlighting + PDF date-overlap fix (Aug 2026):** (1) a task can be
flagged **`task.extra`** (a ✚ toggle in the builder's row tools, `programme-gantt.js?v=7`)
= "extra works"/variation. It renders with a **bold dashed amber ring** (#b45309) around
its bar/milestone on screen (builder + client view) AND in the PDF (`lib/progpdf.js`,
`EXTRA_COL`, a stroked amber rect around each bar segment), plus a small **"Extra works"
key** — a grey swatch ringed amber — shown only when the programme has any (under the
summary on screen; appended to the contractor legend in the PDF). `extra` rides the
`data` JSON (no schema/worker-route change), is threaded through migrate/blank/addrow,
and appears in the suggestion diff. Excel export ignores it (PDF is the locked format).
(2) **PDF date header is now a TWO-TIER month/day header** (was a single dd/mm-per-day
scale). The old scale printed the full `dd/mm` (~16pt) on every day once `dayW>=15`, so
~15pt columns overlapped; the interim fix put `dd/mm` on Mondays/month-firsts which was
wider than a column and the overlap guard then dropped the NEXT day's number — a
"missing day" after each month label (Manor House tender). Final design (`lib/progpdf.js`):
**top tier = the month name ("Nov 2026") where each month begins** (+ a "BH" marker that
rides the top tier so it never displaces a number), **bottom tier = the day number 1–31
on EVERY day** (6.2pt wide, shown at `dayW>=8`, thinned to Mondays/1st below that), with a
faint divider between tiers. A single dd/mm is never printed on a day, so nothing overlaps
and no day is skipped. Verified widths + 0 overlaps.
**Task text WRAPS everywhere (Aug 2026) — read in full, no truncation:** the Works
column now wraps long task names in all three outputs with VARIABLE row heights.
On screen (`programme-gantt.js?v=6`): the editable name field is a `<textarea>`
(auto-grows to its content; `field-sizing:content` + a JS `sizeTA` fallback), the
read-only `.mlp-actro` wraps, `.mlp-tlin` is `position:absolute;inset:0` so the
timeline fills the taller row, and `.mlp-bar`/`.mlp-dia` are vertically CENTRED
(`top:50%`) so bars line up in wrapped rows. PDF (`lib/progpdf.js`): `wrapLines()`
splits the name to the column width (hard-breaks over-long words, caps at
MAX_NAME_LINES=5 → "..."), each task carries `_lines`+`_h`, and pagination PACKS
rows by cumulative height (`bodyH`) instead of a fixed row count — so wrapped rows
never overflow a page; bars centre with `barTop = ry + (rh-bh)/2`. Excel
(`programme-export.js?v=3`): the Works cell uses a new `wrapText` cellXf and each
task row gets a computed `ht`/`customHeight` (≈15pt × wrapped lines via
`wrapCount`); still values-only (0 formulas, verified with openpyxl). Bump both JS
`?v=` together when touched.
**PDF truncation fix:** progpdf `fitText` now uses ASCII
"..." not "…" (U+2026) — the WinAnsi PDF font has no ellipsis glyph, so it was
rendering as "?" after every truncated task/contractor label.
**Bank holidays + concurrency (v3, `programme-gantt.js?v=4 (v4: pill/bubble bars + table-layout:fixed so short programmes on wide screens can never stretch columns out of line with the bars)`):** the builder
snapshots the Holidays admin's GOV.UK bank-holiday list (app_config
`holiday:bankholidays:<year>`, read across y-1..y+2 by `bankHolidayDates()` in
programmes.js, returned by /prog/one) into **`data.holidays`** — so issued
revisions keep the dates they were planned with and the PUBLIC client page needs
no extra endpoint. End dates skip weekends AND bank holidays (Wknd ticked = works
through both); BH columns are amber-shaded and labelled "BH".
**Blocked-out dates — shutdowns (9 Nov 2026, Jamie: "block out dates such as a
Christmas shutdown, the date bar shows text like 'Xmas Shutdown'; tasks move
around it by default, with a toggle to let work carry on").** `data.blockouts =
[{id,name,start,end,work}]` — named date ranges. **By DEFAULT (work falsy) a
block's days count as non-working, EXACTLY like a bank holiday** — end dates push
past it and bars split around it (`blockSkipSet` merged into `nonWork`); a task's
**Wknd flag works through weekends, BH AND blocks**. **Per-block `work:true`** is
the "turn it off" lever Jamie asked for — the range becomes a visual marker only
and every task runs straight through it. Rendered in all three outputs: the
on-screen gantt (`programme-gantt.js?v=9`) gets a THIRD header "band" row (left
cols `rowspan` 3, table class `mlp-hasband` bumps the date/dow sticky `top`) that
labels each range across its own columns + purple column/row shading
(`normBlockouts`/`blockAt`); the **PDF** (`lib/progpdf.js`) shades the columns
purple, prints the range label on the month tier (suppressing the month name on
those days) + a "Blocked out" legend key; the **Excel** (`programme-export.js?v=4`)
shades the header columns (new `blockStyle` fill, appended AFTER the contractor
fills/xfs so their `7+i` indices don't shift), tags the DOW row "BLK", and writes
a "Blocked out: <name> (dd/mm–dd/mm)[, work allowed]; …" summary row (still 0
formulas, openpyxl-validated). Editor UI: a "Blocked-out dates" section on
**programme-edit.html** (name · start → end · "allow work during this time" tick ·
remove · ＋ Add), autosaving via queueSave + drawGantt; `renderBlockouts()` runs
in dataToMeta/undoEdit/askAiEdit. Blocks ride the `data` JSON (no schema/worker-
route change, no SW bump — the two builder pages are HTML/network-first and the
gantt/export `?v=` were bumped 8→9 / 3→4 together). `migrate` defensively seeds
`data.blockouts=[]`. The shared skip logic is verified (Xmas-shutdown case: a
10-working-day task from 21 Dec ends 13 Jan with the block, 6 Jan with work:true,
30 Dec with Wknd). AI draft/edit + diff are untouched (blockouts pass through).
**Bank-holiday refinements (9 Nov 2026, Jamie):** (1) **a shutdown takes PRIORITY
over a bank holiday** where they overlap — the "BH" shading/label is suppressed on a
day a blockout covers; only the shutdown band/shading shows. Done by computing `bk`
BEFORE `bh` (`bh = …&& !bk && …`) in the gantt header + background loops AND in
`lib/progpdf.js` (the "BH" marker is `else if (bh …)`, now false under a block) AND
`programme-export.js` (BLK tag + blockStyle win over BH). (2) **Bank-holiday "in the
way" flag** (`mlp-bhwarn`, programme-gantt.js) — BUILDER ONLY (`editable`): an amber
line listing each task whose span crosses a UK bank holiday NOT inside a shutdown
("📅 N tasks cross a UK bank holiday — they skip it unless set to work through:
Groundworks (31/08) …"; " — works through" when Wknd ticked). The permanent amber BH
columns STAY (Jamie chose "keep shading + add the flag"); the flag is hidden on the
read-only client view + PDF. (3) **AI/document builds respect bank holidays** — the
`/prog/ai-draft` offset→date maths now skips bank holidays as well as weekends
(`isOff` = weekend OR `bankHolidayDates(db)`), so an AI-built task never STARTS or
runs on a BH, and the new draft is stamped with `data.holidays` (the GOV.UK list) so
the chart/exports skip + flag them; `/prog/ai-edit` keeps `src.holidays` (spread) and
back-fills them if the source draft lacked them. gantt `?v=10`, export `?v=5` (bumped
together). dist rebuilt.
**Concurrent-edit
protection:** job_programmes gained `updated_by` (self-migrating); every
/prog/save carries **`baseVersion`** (the updated_at the builder last saw) and a
mismatch returns **409 {conflict, updatedAt, updatedBy}** → the builder pauses
autosave and asks "Load theirs (recommended) / Keep mine" (Keep mine = ONE
unstamped save that deliberately overwrites, then re-stamps). The pagehide
keepalive save also carries baseVersion so closing a stale tab can't clobber.
**PDF export fixes (18 Aug, from a real tender programme Jamie exported):** four
faults, in `lib/progpdf.js` / `lib/pdf.js` —
(a) **pages of empty rows.** Pagination crossed EVERY date window with EVERY
row-chunk, so a page could show the December tasks against the Sept-Nov columns
with a completely blank chart. The page list is now built first, pairing each
window only with the tasks that intersect it (`inWindow`), and a window no task
touches is dropped. A 4-page export became a correct 2-page one.
(b) **"?" in the date range.** `pdfStr` mapped only a few typographic chars and
turned everything else >255 into "?" - the arrow in "(28/09 -> 21/11)" was the
visible one. `lib/pdf.js` now carries a real **WIN1252** map (en/em dash,
ellipsis, curly quotes, bullet, euro, tm) plus an **ASCIIFY** map (arrows,
<=, >=, ticks), exported as **`toWinAnsi()`**; anything still unmappable (emoji,
CJK) is DROPPED rather than printed as "?" - a stray "?" reads as a broken
document to a client. `textWidth()` measures the transliterated string so fits
stay accurate. Supersedes the old fitText "..." workaround.
(c) **legend overlapped the range label** - it reserved a flat 80pt for a label
nearly twice that wide, so the last contractor sat on top of it. The legend now
WRAPS to a second line (headerBlockH 78->89) and reserves the label's measured
width; anything beyond two lines becomes "+N more".
(d) **bars rendered as blobs.** The corner radius was `barHeight/2`, so a 1-day
bar (~8pt wide, 9.5pt tall) came out a circle. The radius is now capped by the
bar's own width. Also: date windows and rows are both split EVENLY (77 days over
2 pages = 39+38, not 71+6; 30 rows = 15+15, not 28+orphan), and a date label that
would spill past the grid's right edge is suppressed.
Regression-tested by rebuilding the programme from the exported PDF and
re-generating (scratchpad `gen.mjs`): 32/32 tasks drawn, zero stray "?", every
page's chart populated. The firestop RIA PDF was smoke-tested too (shared encoder).

**Exports (⬇ PDF / ⬇ Excel, on the builder AND the client share link):** the PDF
is a VECTOR A4-landscape Gantt drawn server-side by **`lib/progpdf.js`**
(`buildProgrammePdf(data, meta)` — never a screenshot; paginates rows AND long
timelines into date windows, weekend/BH shading, contractor bars, milestone
diamonds, legend, watermark+page numbers, `*` = wknd footnote; lib/pdf.js gained
`rect/line/poly` + text `color` for it). Routes: **POST /prog/export** {id,
revId?} (admin — no revId = the DRAFT) and **POST /prog/shared/export** {token,
code} (PUBLIC_ROUTES; latest issued rev, contractor-filtered like /shared/open).
The Excel export is built CLIENT-side by **`programme-export.js?v=1`**
(`window.MLProgXlsx`): a dependency-free stored-ZIP .xlsx writer — VALUES ONLY
(no formulas/macros), "Programme" master sheet + one tab per contractor with
their tasks, coloured X day-cells, weekend/BH shading, frozen panes, sheet+
workbook protection (legacy hash — a deterrent like the original workbook's).
Validated with openpyxl (parse, fills, protection, zero formulas) — NB
LibreOffice is broken in the dev sandbox (loads nothing), that's not a file
problem. progpdf.js is unit-testable in Node (imports only lib/pdf.js). **Mostlane logo** is embedded top-left of the PDF header (lib/logo.js base64 JPEG via doc.image, fail-soft) and shown beside the title on the client share page (programme-view.html /mostlane-logo.jpg).

## Valuation sheets (routes/valuations.js + lib/valuationpdf.js + valuations.html / valuation-edit.html / valuation-export.js — Oct 2026)
A line-item **valuation / application-for-payment** document — the Excel sheet Jamie
kept per project (`Starbucks Jubilee Street … Valuation No 1.xlsm`), rebuilt in the
portal and progressively added to as the job runs. Permission **`Valuations`** (new
PERMISSION_KEY; FullAccess implies) gates the 💷 Valuations tile (main.html MAP
`Valuations:["Valuations"]`) + sidebar NAV + all `/val/*` routes. Built to mirror
the **programmes** subsystem (builder + document + AI draft + PDF/Excel), but
**internal only — no client share links**.
- **Model:** one row per work **item** (`{id, desc, cost, extra, amounts:{colId:amt}}`),
  one **column** per valuation (`columns:[{id,name,date,note,final}]` + `currentColumnId`).
  On each valuation you enter the amount taken that time per item; the sheet totals
  **Total Taken** (sum across columns), **Remaining** (cost − taken), **Completion %**.
  `data` JSON also holds `title, client, projectNumber, hasRetention, retentionPct,
  finalRetentionPct, vatRate`. **The current valuation column is highlighted** (yellow),
  like the Excel.
- **Retention is PER JOB (Jamie Oct 2026: "not all jobs which have valuations have a
  retention… job by job whether bits are needed or not").** A sheet carries an explicit
  **`hasRetention`** toggle — a "This job has retention" checkbox in the builder's Details
  & settings. **A NEW sheet defaults `hasRetention:false`** (the % fields stay pre-filled
  5/2.5 but are hidden until ticked); legacy sheets with no toggle fall back to "on if a
  positive `retentionPct` was stored". When OFF, no retention is ever applied (net = gross,
  no retention bubble/row anywhere). When ON it's **the standard UK two-rate "moiety" model
  — the SAME one the job-costing engine uses (costing.js computeFin):**
  **every INTERIM valuation holds `retentionPct`% (default 5)** of the cumulative value
  certified to date; **the FINAL account (the column flagged `final`) RELEASES all that
  interim retention and instead holds `finalRetentionPct`% (default 2.5 — the other half,
  released after the defects period) of the CONTRACT value.** So net-due on the final
  account naturally "adds back" the 5% and then deducts 2.5%. Untick `hasRetention` for a
  job with no retention; `finalRetentionPct` defaults to HALF the interim rate when unset
  (5→2.5). Per column: `grossCum` (cumulative), `interimAccrued` (5% held to date),
  `retHeld` (held AT this valuation — interim% on interims, final% of contract on the
  final a/c), `released` (interim retention given back — non-zero ONLY on the final
  column), `netCum`, `dueThis` (net due this valuation). The bubbles/PDF/Excel SHOW the
  release → 2.5%-held calculation on the final account. **`computeValuation(data)`**
  (exported from valuations.js) is the one source of the maths; the builder
  (valuation-edit.html) + Excel export (valuation-export.js) mirror it in JS, the PDF
  (lib/valuationpdf.js) reimplements it locally (kept dependency-free — imports only
  lib/pdf.js — to avoid an import cycle). **The earlier single-rate `retentionMode
  (final|each)` model was REPLACED by this two-rate model (Oct 2026) — don't reintroduce
  a mode toggle.** Test `node --no-warnings worker/tools/test-valuations.mjs` (56 cases:
  totals, per-job toggle on/off, two-rate interim/release/final, interim-only, edges).
- **Tables (self-migrating):** `valuations` (id `VS-…`, ref `VAL-####` from app_config
  `val:seq`, tenant/title/client/project_id/status/data/created/updated/updated_by).
- **Routes (gate FullAccess|Valuations):** GET /val/list, GET /val/one?id= (+ a
  `projects` list for the link dropdown), POST /val/save (optimistic concurrency via
  `baseVersion`, like /prog/save), POST /val/delete, GET /val/for-project?projectId=
  (the project-hub button target), **POST /val/ai-draft** (items + costs from an
  uploaded schedule of works / pasted text / scanned PDF → a new sheet; shared
  Anthropic pattern, `env.ANTHROPIC_API_KEY`, fails soft), **POST /val/export** (PDF).
- **Front-end:** **valuations.html** (library — list with contract total/%/status, 🤖
  Build-from-a-document modal reusing the programmes PDF.js/xlsx-lite/base64 reader).
  **valuation-edit.html** (the builder, autosaves): the sheet as an HTML table (items ×
  valuation columns, current column highlighted, totals row), add item / **add extra
  works** (amber row) / add valuation / set-current / mark-final / remove, a Details &
  settings collapsible (title/client/Project dropdown/status/"This job has retention"
  tick → interim % + final-account %), and **side bubbles** (contract total, current valuation
  net due with the retention-release line on the final a/c, each previous valuation,
  certified to date, retention held, remaining) — the "little bubbles" Jamie asked for.
  **⬇ PDF** (POST /val/export → blob) + **⬇ Excel** (client-side **valuation-export.js**
  `MLValXlsx.download(V)`, built on the shared **ml-xlsx.js** values-only writer).
- **Projects tie-in — a valuation links to a project LIKE a programme/RAMS/CPP (Oct
  2026):** a sheet carries `projectId` (authoritative reverse link =
  `valuations.project_id`). project-hub.html's Valuations to-do row has a **📊 Valuation
  sheet** button → `openValuationSheet()` opens the project's existing sheet (GET
  /val/for-project) else `valuation-edit.html?project=&title=&number=` (creates + ties on
  first save). **It's an option when CREATING a project** (project-new.html step 2 →
  `req_valuations` tick). **The linked sheet now shows as a 📊 pill with an ✕ Unlink** on
  the Valuations row (like the programme/RAMS/CPP pills) — `/project/get` returns
  `project.valuation {id,ref,title}` (via `linkedValuation`, the newest
  `valuations.project_id=<pid>` row) and `loadDocRefs` renders it. **Unlink** = POST
  `/project/link {kind:"valuation", value:""}` → clears `project_id` on the sheet(s) for
  that project (the sheet is NOT deleted — it stays in the Valuations library and can be
  re-tied from its own Project dropdown or the 📊 button). `normLinks` carries
  `valuationId`; `computeTodo` ticks Valuations on a contract value OR a linked sheet.
  (A sheet is also tied/untied from the builder's own "Project" dropdown.) The existing
  proj_fin P&L card (contract value/retention totals) is unchanged — the sheet is the
  detailed line-item companion.
- `_headers` no-cache on valuations.html / valuation-edit.html / valuation-export.js;
  portal-config `?v=47`, SW `mostlane-v150`; login PERM_KEYS + portal-config slim list
  carry `Valuations`. **TODO/next:** VAT line on the PDF/Excel; optional client share
  link (like programmes) if ever wanted; fold the certified figure into job costing.

## Engineer skills & skills-aware scheduling (sla.js + engineer-skills.html — Aug 2026)
A **competency "rock sheet"** so the scheduler can prefer the right engineer for a
job. **Phase 1 (DONE):** managed **areas of work** (app_config `sla_work_areas` =
`[{id,name,colour}]`, GET any session / POST SLA admin — defaults Electrical/
Plumbing/Fabric/Firestopping/Fire alarms/HVAC/Joinery/Decorating/General) + an
**engineer×area star matrix** (app_config `sla_eng_skills` =
`{normId(username):{areaId:1-5}}`, **GET /sla/eng-skills** returns `{skills,areas}`
any session / **POST** SLA admin) + a **`job.workArea`** field (areaId) threaded
through `createOrUpdateJobFromPayload` + `patchJob` (PATCH /sla/jobs/{id} forwards
it; the scheduler quick-modal PUT /job/{id} does not — set it on add-job/editor).
Page **engineer-skills.html** (SLA-admin gated; 🧭 Engineer skills button in the
sla-scheduler header) = editable areas list + a sticky-first-column grid of
tap-to-set 1–5 stars per engineer×area, all autosaving. Star=0 means not competent
(dropped). Field engineers shown by default (StaffType field), "Show all staff"
toggle. Chosen design: **1–5 stars · AI suggests a job's area (office confirms) ·
SOFT preference in suggestions (⚠ flag, never a hard block) · both per-engineer and
whole-team auto-day.**
**Phase 2 (DONE):** **POST /sla/infer-work-area** (Claude classifies a description
→ one work-area id; shared `anthropicTool()` helper) — add-job.html + sla-jobedit.js
(`?v=17`) both have an "Area of work" picker + 🤖 Suggest (add-job auto-suggests once
on description blur if none picked); office confirms.
**Phase 3 (DONE):** the scheduler loads `/sla/eng-skills` and SOFT-weights its fill-in
suggestions — `engStars(user,area)` + `skillAdjust(mins,stars)` shaves ~4 detour-min
per star, so a competent engineer floats up but a much-closer un-rated one still wins;
rows show `★N <area>` or `⚠ not rated` (`skillBadge`). normaliseJob carries `workArea`.
**Phase 4 (DONE) — auto-make-a-day:** **POST /sla/auto-schedule** (SLA admin,
`autoScheduleDay()`) assigns + orders a pool of UNSCHEDULED located jobs across one or
many engineers by skill-weighted cheapest-insertion + per-day capacity (480−lunch),
2-opts each route, returns a per-engineer PREVIEW. **Deterministic — Distance-Matrix/
haversine only, NO Claude, ~0 AI cost** (estimate when >45 points). sla-scheduler.html:
**🤖 Auto day** (header, whole team) + **🪄 Auto-build day** (engineer-day modal, one)
→ #autoBackdrop preview (times + skill badges + unplaced list) → **✓ Apply** PATCHes
each job (assignedEngineers + scheduledAt + durationMinutes). Only ever touches
unscheduled jobs.
**AI usage meter + soft daily cap (DONE):** every paid scheduler AI call bumps
app_config `ai_usage:<yyyy-mm>` (`bumpAiUsage`); a soft **daily** cap (`ai_daily_cap`,
default 400) makes route-optimise/infer fall back to non-AI when hit. **GET/POST
/sla/ai-usage** (SLA admin) reads month/today totals + sets the cap — shown on
engineer-skills.html "📊 AI usage this month". (Programme AI is occasional + NOT yet
metered.)

## Work types — one detailed taxonomy (lib/worktypes.js — 12 Oct 2026)
Jamie: "Drainage related, toilets, smell etc is all under one, plumbing is a different
thing. These areas all need detailed descriptions… the more categories the better."
**`worker/src/lib/worktypes.js` is the ONE list of what kind of job something is** —
51 types in 13 trade groups (Drainage · Plumbing & water · Heating, cooling & gas ·
Electrical · Fire safety · Doors, windows & security · Building fabric · Roofs &
external · Fixtures & fittings · Equipment & systems · Hygiene & environment ·
Compliance & testing · Other). Each type = `{id, name, group, description, kw:[[regex,
weight]], not:[regex], concerto:[asset names]}`; the **description says what it covers,
with examples, AND what it does NOT (and where that goes instead)** — it is shown to the
office and fed to the AI as the definition. Drainage = anything BLOCKED / backing up /
SMELLING of drains (toilets, sinks, urinals, gullies, Saniflo, septic tanks); Plumbing =
leaks, taps, cisterns, flushing, water supply; hot water, water hygiene, washroom fittings
(seats, dryers, dispensers) are their own types. **Jamie's rulings (12 Oct):** fly zappers / insect killers = Electrical (an electrician job, not pest control — Concerto's Fly Zapper/Insecutor tags map there); cigarette bins / smoking points = General maintenance (not street furniture); admin asks like "set up an email for the new manager" = General; "needs an electrician" / "wiring needs checking" / "override not working" = Electrical even under a Light Switch or System tag; "no working toilets" = Drainage.
- **`classifyWork(text)`** scores every type (sum of matching weights, `not` vetoes),
  after **`stripLocations`** removes words that only say WHERE ("light by the back-up
  chiller", "tiles on the shop floor by the chillers", "till area", "branch") — those used
  to decide the trade. Min score 4, else null.
- **Concerto's own tag** ("Fault/Issue: Drains : Blocked (R, E) - …", kept by the email
  intake; Zapier-era jobs lost it) is parsed by `concertoTag` and mapped by
  `typeFromConcertoTag`, but it is only a **PRIOR (+6), never the answer**: the mailbox
  harvest (495 real jobs) showed it is often generic or wrong — "System : No Power" on a
  till, **"Fire Door" on any door** (→ weak pointer to Doors; text saying fire door/exit →
  Fire doors), "Sockets"/"Cables" on DATA faults (text with ethernet/internet/printer/till
  → IT), "Asbestos" on a bin complaint. The tag's own words are removed before scoring.
- **Measured:** 402 Concerto job alerts — 8 unclassified; two random 60-job samples judged
  by hand ≈ 90% → ~95% after fixes. Regression: `node --no-warnings
  worker/tools/test-worktypes.mjs` (165 real, paraphrased descriptions, must stay 100%).
  The harvested dataset lives only in the session scratchpad (customer data — never the repo).
- **Where it's used (sla.js):** the default `sla_work_areas` list IS the taxonomy
  (`DEFAULT_WORK_AREAS`, coloured per group; get/setWorkAreas keep `group`+`description`);
  `inferAreaKw` (job area, subcontractor suggestions); **POST /sla/infer-work-area tries the
  free classifier first** (Concerto tag, or score ≥8 with a 4-point lead) and only calls the
  AI otherwise — the AI prompt now carries every type's description; `isDrainageJob` =
  classifier says drainage (the Metro Rod flag); Co-op stats "trades" = type names (AI
  refine uses the descriptions).
- **One-time migration `migrateWorkAreasOnce`** (runs on the first GET of /work-areas,
  /eng-skills or /subcontractors; flag app_config `sla:workareas:v2:<tid>`; skipped if the
  tenant saved a custom list): engineer stars on the 9 old areas are copied onto every type
  each covered (`LEGACY_AREA_MAP`, max wins — NB old "plumbing" stars now also rate
  Drainage); each job tagged with an old area is re-read from its description (a confident
  read wins even outside the old family — the "3 hour drain down" EM jobs tagged plumbing);
  subcontractor coverage maps the same way, except a sub whose PO trade names one type
  (**Metro Rod "Drainage" → drainage only**, was "plumbing"); the old trade caches
  (`sla:jobtrade`, `sla:concertostats`) are cleared. Test `test-workarea-migrate.mjs`.
- **Pages:** engineer-skills.html is TRANSPOSED (types down the side grouped by trade, tap a
  name for its description; engineers across; a grey **trade row sets every type in that
  trade** at once) and the editor has group + description per type; subcontractors.html,
  add-job.html and sla-jobedit.js (`?v=37`) group the picker by trade with descriptions as
  tooltips. **Adding a type:** add it to WORK_TYPES with a sharp description + kw, add
  real examples to test-worktypes.mjs. A tenant's saved custom list is never overwritten.

## Scheduler day blocks / "block off time" (sla.js `/sla/blocks*` + sla-scheduler.html)
Admin reserves a window on an engineer's day (e.g. a dentist appointment) that
nothing schedules into and the optimiser routes around. **Admin-only visibility:**
only sla-scheduler.html (office/SLA-admin) renders blocks — the field app never
shows them; **POST/delete are SLA-admin-gated**. Stored in app_config
`sla:blocks:<tid>` as `[{id,username,date,start,end,note,repeat}]`. **Recurring
(Sep 2026):** an optional **weekly** repeat lives behind a hidden `<details>`
("🔁 Repeat weekly") in the block modal — `repeat = {dow (0-6 from the block's own
date), until (optional)}`; a one-off has `repeat:null`. **`blocksOnDate(list,date)`
(sla.js) + `blocksForDay()` (client)** are the shared expanders: a one-off matches
its exact date, a repeat occurs on every matching weekday from its start to `until`
(open-ended if blank). BOTH the scheduler render AND the enforcement paths
(`/blocks?date=`, autoScheduleDay capacity, `/route-optimize` via `blockOffsets`/
`avoidBlocks`) go through the expander, so recurring blocks are honoured everywhere.
Prune: one-offs drop 60 days past; a repeat drops only once its `until` is 60 days
past (open-ended repeats kept until removed). Recurring bars/list show a 🔁.
**Removing/editing a repeat (Sep 2026):** the ✕/Remove on a repeating occurrence
opens a 3-way choice (`blockRemovalChoice`) — **Just this day** (→ **POST
/sla/blocks/skip** `{id,date}` adds the date to `repeat.skip`, which `blocksOnDate`
excludes), **The whole series** (→ /blocks/delete), or Cancel. The block modal list
shows a "change end date" inline editor per repeat (→ **POST /sla/blocks/set-until**
`{id, until}`; ""=clear). Both new routes SLA-admin-gated. One-off blocks delete
straight (no dialog).

## Scheduler route optimiser (sla.js `/sla/route-optimize` + sla-scheduler.html — Aug 2026)
Per-engineer **"🧭 Optimise route"** button (in the engineer day-summary modal
`#engDayBackdrop`, alongside 🗺️ Map) that auto-orders that engineer's jobs for a
day into the most efficient **round trip** (home → jobs → home) and previews the
predicted day. **Hybrid — Maps for the facts, Claude for the judgement:**
- **POST /sla/route-optimize** (SLA-admin gated; `isSlaAdmin`). Body `{engineer,
  date, dayStart, lunchMinutes, notes, jobs:[{id,ref,site,priority,durationMinutes,
  lat,lng,postcode}]}`. The CLIENT sends the day's jobs WITH resolved coords (it
  already geocodes postcodes for the map via `coordsFor`); the worker resolves the
  engineer's **home** from `users.profile.homeLat/homeLng` else geocodes
  `profile.homePostcode` (postcodes.io, edge-cached), builds a **Google Distance
  Matrix** driving-time+miles matrix (`driveMatrix`, chunked to the 100-element
  cap; haversine ×1.25 @30mph fallback when `GOOGLE_MAPS_KEY` is unset or the call
  fails — `matrixSource` says which), solves a **nearest-neighbour + 2-opt**
  baseline (`solveRoute`), then calls **Claude** (`anthropicRouteOrder`, forced
  `set_route` tool, `env.ANTHROPIC_API_KEY`/`ANTHROPIC_MODEL`) with the matrix +
  the office's plain-English `notes` to RE-ORDER for anomalies ("the Tesco job must
  be at 14:00", "do Southampton last"). AI order is validated as a full permutation
  else the baseline is used; every fallback is surfaced in `warnings`. Returns a
  PREVIEW only — `legs` (per stop: arrivalOffset minutes-from-start, driveMins,
  driveMiles, durationMin), a fixed **lunch** allowance (inserted ~13:00, else after
  the last job), and a **summary** (driveMins, driveMiles round-trip, siteMins,
  lunchMins, dayLengthMins). Times are OFFSETS in minutes — the client owns the
  local wall-clock conversion (it knows the date + start in London time).
- **Apply** writes the new times back: the client builds each `scheduledAt`/
  `scheduledEnd` from date + dayStart + offset and PATCHes each job (nothing is
  written until the office presses ✓ Apply).
- **AI duration estimate at INTAKE (22 Oct 2026):** every NEW job through `/sla/inbound` (email intake + Zap)
  gets `estimateNewJobDuration(env,tid,job)` (sla.js, ctx.waitUntil) — one Claude call, honours the daily AI cap,
  bumps `ai_usage` kind `duration`, saved ONLY in the existing AI cache `sla:aidur:<tid>` (never on
  `job.durationMinutes`, so a guess never looks like a typed length; cache re-read before save for bursts).
  Skips jobs with a set length, cert/project/fleet/standby jobs. Readers: `autoScheduleDay` (unchanged — it
  already used the cache), the **status nudge** (`sweepStatusNudges` finish timer = typed length → estimate →
  60 min), and **GET /sla/jobs** adds `estMinutes` for jobs with no length → sla-main `estTag` grey "⏱ ~1h 30m
  est." pill. ~0.2p per job (~£1/month at ~400 jobs). Jobs that arrived before 22 Oct have no estimate until the
  scheduler's auto-day estimates them.
- **Per-job expected duration**: a real persisted **`job.durationMinutes`** field
  (create + patch in sla.js) so an UNSCHEDULED job still carries its on-site time
  (the finish time only exists once scheduled). Input on **add-job.html** (allocate
  section) + the shared **sla-jobedit.js** editor (a typed finish time still wins,
  so the picker never fights the finish box). `sla-jobedit.js?v=16`.
- **Engineer home** lives on `users.profile.homePostcode` (+ optional
  `homeLat/homeLng` pin) — edited in **users-admin.html** (postcode field always;
  a "📍 Set on map" Leaflet pin modal, lazy-loaded from unpkg, that overrides the
  postcode). Postcode alone is enough (worker geocodes it); the pin is a fine-tune.
- Uses the **already-present** `GOOGLE_MAPS_KEY` (same key sitelog-api's
  `getTravelData` uses) and the OPTIONAL `ANTHROPIC_API_KEY` (the programme AI's
  key). No new secrets; both fail soft with a clear reason in `warnings`.
- **"Jobs you could work in" + cross-engineer fill-ins (front-end only, ZERO API
  cost):** the whole suggestion engine is **local straight-line geometry** on
  coordinates the page already has — `haversineMiC`/`roadMi` (×1.25) +
  `cheapestInsertion(points, x)` (min added road-miles to slot a job into a
  polyline home→…→home). `loadEngineers` now carries each engineer's home
  (`Profile.homePostcode`/`homeLat`/`homeLng` from GET /users), so every
  engineer's start point is known client-side (`engHomeCoord`, geocoded via the
  same free postcodes.io cache). **Google is NEVER spent on the scan** — only when
  a chosen route is actually (re-)optimised. Two surfaces, both in
  sla-scheduler.html:
  - **Backfill panel** inside the optimiser (`renderBackfill`): after a route, it
    scans every active job NOT already on that day (unscheduled OR same-day; never
    a job booked for another day), ranks by detour into the optimised route,
    filters by a **max-detour slider** (`optThreshold`, default 20 min), and shows
    each with `≈ +Nm · +N mi · <slot>` and an owner flag (**"⚠ currently <name>"**
    if it's another engineer's, **"🆕 unscheduled"** otherwise). Tick some →
    **↻ Re-optimise** folds them in (`optAddedIds`) and the real Google matrix
    runs; **Apply reassigns** each added job to this engineer (`assignedEngineers`
    on the PATCH).
  - **Cross-engineer overview** (💡 Fill-ins button → `#fillBackdrop`): a
    **tick-list of engineers** (auto-ticked when a home is set, disabled + "no home
    set" otherwise), scanned together for the selected date. For each loose job
    (unscheduled, or scheduled that date but NOT on a ticked engineer) it finds the
    **best-fit ticked engineer** by cheapest insertion into their day-route
    (`engRoutePoints`), skipping anyone on leave (`holFor`), and flags the current
    owner. Each suggestion has **✓ Accept** (`acceptFillin` — PATCH
    `assignedEngineers` + schedule onto the day if it had no time; removes just
    that row, NO re-scan), **✕ Reject** (`rejectFillin` — dismiss + remember in
    `fillRejected` for the session), and **👁 View**.
  - **Job-card sub-modal** (`#jobCardBackdrop`, z-index 10001, `openJobCard`):
    View on ANY suggestion (backfill or fill-ins) stacks a read-only job card OVER
    the suggestion modal, rendered from the in-memory `jobs` array (no fetch). ‹
    Back just hides it — **the suggestion list underneath is untouched, so nothing
    re-runs**. This "peek then return without re-scanning" was an explicit
    requirement. "Open full job ↗" links to job-view.html.
  Because empty/near-empty days score a full home round-trip, the detour metric
  naturally prefers engineers already passing by — i.e. "without going out of
  their way". No worker change and no new endpoint — reuses /sla/route-optimize
  (for the re-optimise) and PATCH /sla/jobs/{id} (for assignment).
- **Allocation-time "whilst you're here" pop-up (sla-jobedit.js):** when a job is
  newly allocated to an operative in the **shared editor** (`MLJobEdit`), a
  self-contained pop-up (`#mlnjOverlay`, injected `#mlnj-style`) offers OTHER OPEN
  jobs to batch onto the same person — **same site always** + **within a
  straight-line radius** (default 5 mi, editable inline). Tick + **Assign** PATCHes
  each to that engineer (landing an unscheduled one on the target's day). Data from
  **GET /sla/jobs/nearby?jobId=&engineer=&radius=** (sla.js `nearbyForJob`): same
  site via `siteKeyOf` (project-safe), nearby via `haversineMi` from the target's
  coords (job lat/lon else `geocodePcServer`; others bulk-geocoded via
  `geocodePcBulk`), OPEN statuses only, excludes jobs already the engineer's, top
  12 by distance. Radius default persists in app_config `sla:nearbyRadius` via
  **POST /sla/jobs/nearby-radius** (SLA admin). Trigger = a newly-added engineer on
  save (`openEngineers` diff) AND the scheduler drag —
  `MLJobEdit.suggestNearby(job,eng,cb)` is called from `commitDrop` when a drop
  hands a job to a NEW primary engineer (tray→lane or engineer→engineer; never a
  plain time move). **Cross-engineer:** the scan includes OPEN jobs currently with
  OTHER engineers (flagged "currently <name>") + unassigned ones — only the target
  engineer's own are excluded. **Assigning keeps the pop-up open** with remaining
  same-site/nearby rows so a second nearby job stays flagged. **After accepting,
  closing the pop-up calls `window.mlOptimiseEngineerDay(username,name,date)` when
  present (the scheduler exposes it) → opens the route optimiser for that
  engineer's day and auto-runs the preview, so the newly-added stops get sequenced
  (office reviews → Apply). On sla-main (no optimiser on the page) the jobs are
  just added to the day.** No pop-up when nothing is same-site or in range.
  `sla-jobedit.js?v=19`.

## ONE "Timesheets" tile (9 Sep 2026)
Jamie: "three different timesheets… consolidated to one Timesheets page/button. On
opening it should show engineers timesheets, a button for office timesheets, then a
button in both pages for My timesheet." The three tiles (My Timesheet / Engineer
Timesheets / Timesheet) are now ONE **⏱️ Timesheets** tile (main.html id `Timesheets`,
MAP `["TimesheetAdmin","EngTimesheet"]`) routed per person by `setHref`: Full Access
or TimesheetAdmin → **timesheets-admin.html**; EngTimesheet-only (an engineer) →
**engineer-timesheet.html**. Same rule in the portal-config sidebar (`hrefBy`, one
"Timesheets" entry, `match` covers all three pages). Cross-links in each header:
timesheets-admin has **💼 Office timesheet** (Full Access only — the office-wide sheet
stays `__fullOnly`) + **⏱️ My timesheet**; office-timesheet has **🧾 Engineer
timesheets** (TimesheetAdmin|FullAccess) + **⏱️ My timesheet** (its old 🚚 Van
timesheets link is GONE — van-timesheet.html is reached from the Vehicles page
only; Jamie doesn't use it); engineer-timesheet has **💼 Office** (Full Access) +
**🧾 Engineer timesheets** (TimesheetAdmin|FullAccess). NB that page's links are
`display:none` in the STYLESHEET, so showing them needs `style.display="inline-block"`
— the old "⚙ Admin" link set `""` and therefore never appeared. OfficeTimesheet
holders keep "My Hours" for their own clock (unchanged). portal-config `?v=33`, SW
`mostlane-v123` (the sidebar entry changed).
**Engineer Timesheets "Couldn't load" (9 Sep 2026) = the overview outrunning the
page's timeout, not permissions.** `GET /ts/admin/overview` builds every engineer's
week and had crept from ~3s (late Aug) to 6-17s: it walked the 16 users ONE AFTER
ANOTHER, each user ran `jobTimeAuto` TWICE (directly + inside `applyAutoMileage`),
and each of those could call the Google Distance Matrix LIVE for the drive home on
days already gone; the page's `authFetchTO` gave up at 9s. Now: the per-user work
runs in parallel (`Promise.all` over users, order preserved), `driveMinutesGoogle`
takes `{cached:true}` for the auto-fill path (a per-isolate 12h memo,
`DRIVE_MEMO`; the at-completion caller in `trackJobTime` stays live), and the page
gives the call 30s, shows "Loading everyone's week…", and on failure says WHICH
(timeout / no connection / server reply) with a ↻ Try again. The health log
(`health_events` kind='slow') is the place to look when a page "won't load" —
it records every >2.5s response by endpoint.

## Timesheet / invoice reminders + weekly invoice email to accounts (2 Nov 2026)
Jamie: "schedule the self-employed invoice to be emailed to accounts@mostlane.com
at a set day/time each week as a PDF attachment; and if timesheets/invoices aren't
done in the portal, send alerts — per user (employed or self-employed) that I set:
some complete hours only, some send an invoice — with van-check-style pop-ups that
take them to the correct week." Built ON the existing `engts:cfg:<tid>` config +
`/ts/outstanding` + the existing main.html attention note (no new table beyond an
`eng_invoices.emailed_at` column).
- **Per-user reminder MODE** (set on timesheets-admin → ⚙️ Settings, new "Reminder"
  column): `engts:cfg.byUser[<user>].reminder` = **off | timesheet | invoice**.
  `reminderModeFor()` defaults UNSET → **off** (opt-in — "user by user that I set";
  it no longer auto-chases every EngTimesheet holder). `timesheet` = must complete
  last week's hours; `invoice` = must have SUBMITTED last week's invoice (self-employed).
  `timesheetDoneFor` = office-approved OR invoiced OR (no job-gaps AND the week has
  content); `invoice` done = an `eng_invoices` row exists for the week. All gated by
  the master **`defaults.remindersOn`** switch.
- **`reminderStateFor(env,tid,cfg,user,monday)`** is the ONE source → `{mode, due,
  overdue, week, dueAt, dueLabel}`. **GET /ts/outstanding** (reworked, mode-aware)
  returns `{mode, kind, week, weekLabel, due, overdue, dueAt, dueLabel, count, missing}`
  for the caller's LAST completed week (prevMon). It drives THREE surfaces:
  (a) **main.html attention note** — snoozeable up to 2h before the deadline, per-kind
  wording (⏱ timesheet / 🧾 invoice), keyed on `due` (was `count>0`);
  (b) **timesheet-gate.js** (NEW, mirrors van-check-gate.js; loaded after portal-config
  on main/route/engineer-jobs/inbox/you — NOT engineer-timesheet.html, the escape) —
  a FULL-SCREEN BLOCK when `due && overdue`, button → `engineer-timesheet.html?week=<week>`
  (which already honours `?week=`). Fails OPEN (no token / bad reply → no block);
  View-As = dismissible preview;
  (c) **push** — `sweepTimesheetReminders` reworked: daily ~08:00 London from the
  Monday the week ends through the deadline day, to anyone `due` (per mode), deduped
  per `(prevMon, londonDate)` in app_config `ts:reminded:<tid>`.
- **Weekly invoice email** — the shared worker is **`forwardPendingInvoices(env,tid)`**
  (timesheets.js): forwards EVERY submitted invoice from the last ~5 weeks with
  `emailed_at IS NULL` to `defaults.invoiceEmail` (**accounts@mostlane.com**) — ONE
  email per invoice, the stored R2 PDF (`invoices/<tid>/<user>/…`) attached (base64) —
  then stamps `emailed_at` so it's sent ONCE; a late invoice is caught on the next run.
  Independent of the reminder mode (all invoices are forwarded, not just `invoice`-mode
  users). Master switch `defaults.emailInvoices`. **`sweepTimesheetInvoiceEmails`** (cron,
  hourly `minute<5` block) is just the time-gate (self-gates to `defaults.emailDow`/
  `emailTime` London; **default Wednesday 13:00**) → calls `forwardPendingInvoices`.
  **SEND PATH (5 Nov 2026 fix — "the scheduled invoice email didn't work"):** it now goes
  via **`sendSubconMail` (Microsoft 365 AS `orders@mostlane.com` FIRST, Resend fallback)**,
  NOT bare `sendEmail`/Resend. Resend ALONE does not reliably reach **@mostlane.com**
  inboxes (the same reason 2FA codes + subcontractor orders use 365), so the 4 Nov 13:00
  run stamped three invoices `emailed_at` (Resend returned ok) yet `accounts@` never got
  them. Needs the Graph `GRAPH_*` secrets + Mail.Send (already live for subcontractor
  orders) and `sla:subconsender:<tid>` set. **Manual flush:** admins get a
  **📧 "Send outstanding invoices now"** button in the ⚙️ Settings modal →
  **POST /ts/invoice/send-now** (TimesheetAdmin|FullAccess → `forwardPendingInvoices(env,
  tid,opts)`, returns `{sent,skipped,failed,to,week,errors}`), so you never wait for the
  weekly window. **Two modes:** no body = every invoice from the last ~5 weeks NOT yet
  emailed; **`{week:<any day>, force:true}`** (the Settings **"Email Now" week date picker**)
  = ALL invoices for that week (server `mondayOf`s the date), **re-sending already-sent ones**
  — for a deliberate re-send of a chosen week (`force:false` limits a week send to un-sent).
  Re-queue a falsely-stamped invoice by clearing its `eng_invoices.emailed_at` in D1, or
  just pick its week in "Email Now".
- **Settings UI (timesheets-admin.html ⚙️):** the deadline day/time (relabelled
  "timesheet / invoice"), a master reminders switch, the invoice-email switch +
  day/time + accounts address, and a per-row **Reminder** dropdown (Default / Off /
  Timesheet / Invoice; the GET returns `effReminder` for the "Default (…)" label).
- **Live config set (2 Nov):** `remindersOn:true` (was false), deadline **Tue 16:00**
  (`dueDow:2`), email **Wed 13:00** (`emailDow:3`), `invoiceEmail:accounts@mostlane.com`,
  and **Lionel Ponsonby → reminder:"invoice"** (the named self-employed example).
  Everyone else defaults off — Jamie turns people on in Settings. DEFAULTS in
  timesheets.js carry emailInvoices/emailDow(3)/emailTime("13:00")/invoiceEmail so a
  fresh tenant works out of the box.
- `_headers` no-cache on timesheet-gate.js. No new table (self-migrating
  `eng_invoices.emailed_at`). **GO-LIVE:** needs `RESEND_API_KEY` (present) + the
  invoice PDFs already live in R2; nothing else to deploy.

## XSS audit of every page (10 Sep 2026)
Jamie: "How secure is this portal?" → "Do the 143 HTML." Every page + shared script
(187 files) was read for places API/user text is written into HTML unescaped.
Why it mattered: job descriptions/refs/site names arrive from an EXTERNAL client's
Concerto emails and are rendered on office pages, so a script in an email could
run in the office's browser; chat, notes, names and config strings are typed by
staff and rendered to admins. A hostile-data smoke test (scratchpad `xss/hostile.cjs`:
mock every API call with `<img onerror>` payloads in every string field, open 60
pages) found **7 pages executing injected script before the fix (sla-main, job-view,
eicr-portal, fareham, chapplins-compliance, po-admin, daily-logs) and 0 after**, with
no new JS errors. **395 fixes across ~100 files.** Rules now in force:
- **Every page's escape helper escapes `& < > " '`** (75 helpers were missing `'`).
  A page with no helper gets the canonical one at the top of its first script:
  `function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,…)}`.
- **Inline event handlers never take a quoted interpolation.** HTML-escaping is
  NOT enough there — the browser decodes `&#39;` back to `'` BEFORE the JS runs, so
  `onclick="fn('${esc(x)}')"` was still breakable (vehicles.html had 37 of these;
  sla-scheduler's fallback list, timesheets-admin, po-office/po-raise pickers,
  chapplins tenants, hs-docs, programme-edit…). The pattern is now
  `onclick="fn(${esc(JSON.stringify(String(x)))})"` (double-quoted attribute, JSON
  literal inside) or a `data-*` attribute read in the handler.
- **User-supplied URLs go through `safeUrl()`** (http/https/mailto/tel/blob/
  data:image/relative only, else "#") before `href`/`src`: SharePoint links on
  sites, bot-supplied email links (my-tasks, client-orders, cert-review),
  stored signature/logo data URLs (RAMS render, CPP builder), notification feed urls.
- **Formatter fall-throughs are sinks:** `fmtDate/fmtDue/fmtTime/fmtD/fmtP` return
  the RAW input when it doesn't parse, so their output must be escaped too.
- `MLUI.rich()`/`richStrip()` escape first (`richEsc`) — safe to render descriptions.
- Cache bumps: portal-config `?v=34`, cert-form v22, chat-widget v5, firestop-form v2,
  hs-rams-render v3, programme-gantt v8, pump-form v4, remedials-form v5, SW `mostlane-v124`.
**Re-run the check after touching a page:** `node scratchpad/xss/check.mjs <files>`
(syntax) and the hostile smoke (`python3 -m http.server 8099` from the repo root, then
`NODE_PATH=/opt/node22/lib/node_modules node hostile.cjs 8099 [pages]`) — any
`exec>0` is a regression. The static scanner (`scan.mjs`) is only a lead generator
(~2000 noisy flags remain: numbers, class names, page-built HTML).
**Job files off the public bucket URL (22 Oct 2026):** `sla.js r2Url(env,key,origin)`
(now ASYNC) + `r2Thumb` return SIGNED `/sla/site/doc` / `/sla/site/thumb` links
(7 days, `signedFileUrl(...,{stable:true})` = expiry rounded to the day so the link
is identical all day and the browser caches the photo) for job photos, signatures,
audit + remedial photos (sla.js, concerto.js). Shop pictures (sites.js): the STORED
`imageURL` stays the old r2.dev form; `/get-sites` + `/upload-image` hand out a
signed link (`imageForView`), and add/update-site turn a signed link back into the
stored form (`imageForStore`). `/sla/site/doc` also serves `sites/` keys. job-pdf.html
no longer builds an r2.dev URL. **Nothing hands out the r2.dev link any more — the
bucket's public access (mostlane-job-files → Settings → Public access → r2.dev) can
be switched OFF in the dashboard.** Old downloaded job-sheet HTML files that embedded
r2.dev links stop showing photos after that.
Still open from the same review: git history still holding old data files,
90-day sessions, `ALLOWED_ORIGINS="*"`.

## Why the portal was slow — and the two fixes (9 Sep 2026)
Jamie: "Why so slow anyway?" Evidence from `health_events` (kind='slow', >2.5 s):
8/day on 30 Aug → 585/day on 9 Sep across 24 endpoints, with trivial calls like
`/messages/unread` averaging 3.2 s. Two causes, both measured:
- **Distance to the database, not the database.** The cron probe's bare `SELECT 1`
  from inside the Worker took ~200 ms; the same statements from the D1 console in
  London (the DB's region, WEUR) take ~2 ms. The Worker ran wherever the phone's
  request landed and every D1 statement paid the hop. **Fix: `[placement]
  mode = "smart"` in wrangler.toml** — Cloudflare moves the Worker next to D1.
  Heuristic: it settles over a day or so of traffic, not instantly.
- **10–25 sequential statements per request before any real work.** The session
  gate is 4–5 queries, then EVERY module re-ran its self-migration battery
  (`CREATE TABLE IF NOT EXISTS` + try/catch `ALTER`s) on EVERY request — certs 10,
  fleet 7 (from 4 call sites), messages 7… Only timesheets.js had a once flag.
  **Fix: `lib/once.js onceMigration(fn)`** — every `ensure*()` is now wrapped
  (`async function ensureX__raw(){…}; const ensureX = onceMigration(ensureX__raw);`,
  27 functions across 19 modules) so a migration runs ONCE PER ISOLATE; concurrent
  first calls share one run; a failed run is forgotten so the next request retries.
  **When you add a module: wrap its ensure the same way.** Heavy endpoints
  (`/certs/remedials/outstanding`, `/fleet/vehicles`, `/certs/status`,
  `/ts/admin/overview`) still do their own per-row work — next candidates.
  Check the effect the same way it was found: `SELECT substr(at,1,10), COUNT(*),
  ROUND(AVG(ms)) FROM health_events WHERE kind='slow' GROUP BY 1`.

## "Jobs not attended" — following-day warning (11 Sep 2026)
Jamie: "if jobs are not attended in a day, we need a warning the following day — a
list of allocated jobs not completed. SLA type jobs only, not projects or Yard or
Office." **GET /sla/not-attended?days=N** (sla.js; office = FullAccess|SLA|SLAAdmin,
default window 14 days, cap 365) returns reactive SLA jobs that were **allocated to
an engineer and booked for a day now in the PAST** but never finished. Per-engineer:
for each assigned engineer it reads `effSchedule`/`effStatus` — a slot whose London
day is `< today` and whose status is not finished (DONE_STATES + custom done
categories) and not parked (On Hold/Quote/Order) counts as a miss; the job is
returned with the missed engineer(s) + earliest missed day + `daysAgo`, sorted
most-recent-first (P1 floats up). **SLA-reactive only** via `isSlaReactive(j)` =
NOT `jobIsProject` / `projectId` (so the Yard/Office project sites are excluded),
NOT `fleetRenewal`/`renewalType`/storeType `fleet`, NOT `fallback` (dormant
templates already dropped by listJobs). A job scheduled for TODAY is NOT a miss (the
day isn't over). Surfaces: (a) **sla-main.html red banner** `#notAttendedBanner`
(the phone-facing surface — the hub is desktop-only) — count + collapsible list of
site · engineer · "Nd ago", each row opens job-view to reschedule; Show-list and ✕
dismiss states per-device (localStorage `mlNabOpen`/`mlNabDismissed` keyed to the
day); loaded via `loadNotAttended()` on board init, office-gated by `nabIsOffice()`.
(b) **main.html hub widget `notattended`** (area sla, desktop office) lists the top 6
+ "N more", `[data-clear]` when none. (c) **overview KPI** "⚠ not attended". No new
table; reuses listJobs. TODO/next (offered, not built): a morning cron PUSH to SLA
admins so the warning reaches the phone proactively without opening the board.

## SLA board + scheduler INSTANT PAINT (Oct 2026)
Jamie: "the main SLA page and scheduler are a bit slow to load — I'd like them to
appear to load instantly on clicking." The cause was NOT a slow query (`GET /sla/jobs`
never logs slow, <2.5s) — it was the CHAIN of sequential round trips with the board
hidden the whole time: **sla-main** did `/user` (gate, hides `#mainCard`) → `/users` →
`/sla/jobs`; **sla-scheduler** did `/user` → `/users` → `/prefs` → `/sla/jobs` →
`/holiday/calendar` → `/sla/blocks` before its FIRST render. Fix is pure front-end
(no worker change, no `?v=` bump — HTML is network-first):
- **Stale-while-revalidate instant paint** (same idea as the theme engine's
  "localStorage instant paint then server truth"). Each successful load stashes the
  board to localStorage — sla-main `mlSlaBoardCache:<user>` = `{at, jobs, cats}`
  (`saveBoardCache`/`readBoardCache`); scheduler `mlSchedCache:<user>` = `{at,
  engineers, jobs}` (`saveSchedCache`/`readSchedCache`). On open, BEFORE the gate/
  load, the page paints that snapshot immediately (`render()`), then the normal fetch
  refreshes it. Gated on **cached office/admin perms** (sla-main `nabIsOffice()`;
  scheduler `schedIsAdmin()` = cached FullAccess|SLAAdmin) so a field/non-admin user
  never gets an early paint — the `/user` gate is still the authority and redirects
  them. Snapshots older than **2 days** are ignored (fresh load instead). Best-effort:
  a quota error / private window just skips (try/catch). sla-main sets `boardPainted`
  so loadJobs doesn't flash "Loading jobs…" over a painted board; the scheduler shows
  "Refreshing…". Holiday/block overlays are absent on the instant paint and fill in on
  the refresh (they already start empty, so render tolerates it).
- **Parallelised the refresh.** sla-main now fires `loadJobs()` + `ensureUsers()` in
  parallel (names refresh when users land) instead of chaining them. The scheduler
  runs `Promise.all([loadEngineers, loadJobs, loadHolidays, loadBlocks])` (+ `/prefs`
  in flight) — five sequential round trips collapsed into one wait; `showOffice` from
  prefs is applied before `populateEngineerFilter()`.
- Verified headless (scratchpad `instant.cjs` / `sched.cjs`): with the API stubbed at
  1500ms the board paints from cache at ~1s / ~0.4s, then refreshes to live data, zero
  page errors. **If you add a pre-render blocking fetch to either page, keep it OFF the
  instant-paint path** (paint from cache first, fetch after).

## Board ↔ scheduler hand-offs (9 Sep 2026)
- **Board order = newest ARRIVAL at the top (9 Nov 2026, Jamie: "a job just came in
  from Chapplins, why isn't it at the top?").** sla-main.html's `filteredJobs` sorted
  by `raisedAt` DESC, but the Chapplins email intake stamps `raisedAt` to **09:00 of
  the "Date Job Entered"** (`emailtemplates.js ukDate` — "the job's raised time is
  unknown"), so every Chapplins job on a day shares `09:00` and a fresh afternoon one
  sat BELOW anything raised later that morning — it never floated up. Fix (HTML-only,
  network-first, no `?v=`/SW bump): the board now sorts by the cached `_rms` = **the
  LATER of `raisedAt` and `createdAt`** (arrival), so any just-arrived job surfaces at
  the top whatever its coarse raised date — general, not Chapplins-specific (covers FBC
  / any date-only intake). `createdAt` is already on every board job (the "created"
  column). Co-op jobs are unaffected (their Concerto `raisedAt` is a real timestamp ≈
  arrival). NB this did NOT change the intake's stored `raisedAt` (the "Raised" column
  still shows the client's entered date) — only the sort key.
- **Board table columns (9 Nov 2026, Jamie: "ensure I see everything I need").**
  sla-main.html's table is now **Job · Priority · Description · Due date · Scheduled ·
  Assigned to · (actions)** — the old **Site** column was REPLACED by the job
  **Description** (Jamie: "Site isn't really needed, this can be the description"). The
  **Job** cell reads `[incident/job number] - [site number] - [site name]` (blanks
  dropped) via `jobTitle` in `liveParts`: the number is a leading-numeric `helpdeskRef`,
  else pulled off the id (`CHAP-<n>` → `<n>`; a leading-digit non-UUID id); a project /
  manual job (UUID id, P-number) shows just `<site code> - <site name>` — never UUID
  digits. The Description cell uses **`jobSummary(desc)`** (strips a leading greeting +
  the auto EM/PAT ⚡/🔧 plan + office-only 🚨/↩/"— Original job" lines, collapses
  whitespace, caps ~180 chars with "…"; full text in the cell `title=`) rendered in a
  muted 3-line-clamped **`.descsum`** so it's present "but not overpowering". The mobile
  card mirrors it (composed title + summary, address line dropped). `.shell` widened
  1280→1380px to fit the description. HTML-only, network-first (no `?v=`/SW bump).
  **job-view.html header title matches the board (9 Nov 2026):** the `#jobTitle` H1
  now reads `<incident/job number> - <site number> - <site name>` too (was mlJobName =
  number + name, missing the site code). Composed inline in `renderJob` — number from
  the id prefix / CHAP id / ref (never a UUID), then `job.siteCode`, then the stripped
  site name — deduped so a code equal to the number or the name never repeats (a
  project reads "P0710 - Goodwood Farm VPU"). The Reference/Site fields below are
  unchanged.
  **📞 Site phone, board + job card (9 Nov 2026, Jamie).** A small **📞** shows beside
  the job title on **sla-main.html** (table row + mobile card) and beside the address on
  **job-view.html** Site card whenever a phone number is known for the site; tapping it
  reveals the number as a tappable `tel:` link (`.phone-chip`/`.phone-num`, toggled by a
  `data-action="phone"` handler on the board). **Phone source:** the job's own `telephone`
  (Concerto intake) first, else the number saved against the site in the register. On the
  board that's `sitePhoneByCode` (built in `ensureSites` from `/get-sites`, which already
  loads on board init + re-renders). On job-view the Site-card lookup bug was fixed: it
  skipped the site lookup whenever the job already had an address, so a site-only phone
  (e.g. **The Oaks**) never loaded — it now looks the site up to fill ANY missing field
  (phone/lat/sharepoint), not only when both address AND phone are blank. HTML-only,
  network-first (no `?v=`/SW bump).
  **Extended to the scheduler + field app (9 Nov 2026):** **sla-scheduler.html** block
  hover tooltips (`jobInfoLines`, day blocks + week chips) add a "📞 <number>" line —
  `siteMeta` (already loaded once from `/get-sites`) now also carries each site's `phone`,
  and the tooltip reads the job's `telephone` else `siteFor(job).phone` (tooltip, not a
  clickable chip — the blocks are tiny and draggable). **engineer-jobs.html** (field job
  list) gains a green **📞 call** action on each card (`.act.call`, a `tel:` link) when the
  job carries a `telephone` — the field list stays lean and does NOT load `/get-sites`, so
  it shows the job's own number only (the common Concerto case). **engineer-job.html** (the
  field job page) already showed `job.telephone` as a ☎️ `tel:` link on the Site card; it
  now ALSO lazily fetches the site's register phone (`ensureSitePhone`, once, only when the
  job has no `telephone`) via the legacy-host bridge and re-renders — so a site-only phone
  (The Oaks) shows there too, like job-view. All HTML-only, network-first (no `?v=`/SW bump).
- **EM/PAT jobs are ON the SLA board again.** sla-main.html's `loadJobs` used to DROP
  every `emTest`/`pat` job (28 Aug "EM/PAT jobs hub" — to keep the yearly run off the
  reactive board), which silently hid a scheduled job (Ryan's Frimley Green EM+PAT
  "wasn't in the SLA list"). Now a **📄 EM/PAT chip** (`.schip.certchip`, teal, after
  All) toggles them: lit = shown, greyed/dashed = hidden, count = how many. State in
  localStorage `slaMainCertJobs` ("0" = hidden; default shown). `boardJobs()` is the
  filtered base for chipCounts / Open+All counts / jobsInStatusScope / filteredJobs;
  `allJobs` still holds everything (photo flags, bulk ops). cert-jobs.html is
  unchanged (the dedicated hub).
- **🙈 = hidden from the engineer.** GET /sla/jobs now sets `releaseView.hidden =
  !releaseVisibleNow(job, all)` (gated time not reached / afterPrev queued / skipped).
  sla-main shows 🙈 INSIDE the status pill (`eyeTag`, table row + mobile card; the
  🕒/⛓ rel-badge with the "when" stays), sla-scheduler prefixes 🙈 on the day block
  ref + week chip (`hiddenFromEng`; normaliseJob now carries `releaseView` +
  `visitCount`). Client fallback when `hidden` is absent: afterPrev/skipped, or `at`
  in the future.
- **Add Job → scheduler.** After a successful create, if the payload has
  `assignedEngineers` AND `scheduledAt` (and isn't a standby template), add-job.html
  `location.replace`s to **`sla-scheduler.html?date=YYYY-MM-DD&job=<id>`** (day from
  the datetime-local value). The scheduler reads `?date=` (selectedDate) + `?job=`
  (forces day view; after the first render `focusJobBlock` scrolls to the
  `.day-job[data-job-id]`, adds `.flash` — an orange pulse ×3 — and strips `job` from
  the URL). If the block isn't there (engineer is office staff hidden by the toggle /
  no slot that day) the status line says so instead of a blank board. Unassigned or
  unscheduled jobs keep the old success panel.
- **📆 Allocate on more than one day — Add Job AND every edit card (Nov 2026).** A
  "📆 Allocate on more than one day" tickbox under the Allocate/Schedule date & time
  reveals an add-a-day list (each a date box + ✕). On save, after the main job is
  created/updated, **one independent copy of the job is created per extra day** (same
  description/site/engineers/requirements/release/job-type/duration, `scheduledAt` =
  that day + the chosen start time; `scheduledEnd` from the finish box). The success
  line reads "…+N more days". Client-only, no worker change — `POST /sla/jobs` with no
  `id` mints a fresh job each time (same reference is fine: it only upserts-by-ref with
  `dedupeByRef`). The main day must be scheduled first (it's day one), each extra day is
  year-checked, and it's skipped for a standby/fallback template. Deliberately NOT a
  project drip series (no `seriesId`, no auto-skip-on-clash) — plain reactive jobs that
  each stand alone, so editing one doesn't touch the others.
  - **add-job.html**: tickbox under "Allocate", loops `extraDayDates()` → `POST /jobs`
    (the bridged create). 
  - **The shared editor `sla-jobedit.js` (`?v=37`)** — the "Edit job" card on sla-main /
    sla-scheduler / job-view: tickbox under "Scheduled date & times" (`#mljeMultiDay`/
    `#mljeExtraDays`, helpers `mljeAddDay`/`mljeExtraDayList`). After the job's PATCH it
    builds a create payload from the editor's current values + `currentJob`'s job-type
    flags and `POST`s `/sla/jobs` (no id) per extra day. Reset on each open. So multi-day
    allocation is available on EVERY job-editing card, not just Add Job.

## Live "Where's everyone" board (sla.js `/sla/live` + engineers-live.html — Sep 2026)
A live at-a-glance office view of where every field engineer is right now.
**GET /sla/live** (FullAccess|SLAAdmin|**WhereEveryone** — its own Users Admin toggle under
"Jobs & SLA", Sep 2026; the plain SLA perm no longer opens it, so engineers don't see
each other's whereabouts unless granted) computes, per field engineer
(staffType≠office, active), using each engineer's OWN per-engineer slice
(`effStatus`/`effSchedule`, NOT the release-gated for-engineer view — the office sees
the true plan): the job they're **on now** (effStatus Travelling / In Progress, incl.
one left running from a previous day), and the job they **should be** on next (earliest
unfinished, non-active job scheduled today — a normal job, a project day, or a 🛟 standby
fallback). Category = `on_job` (has a current) → `should_be` (has a next) → `off` (on
approved leave, via `approvedLeaveInRange`) → `idle`. Returns each engineer's WHOLE
`planned` day (today's jobs sorted by time, each with status/priority/since) so the
modal needs no extra fetch. Front-end **engineers-live.html** (📍 Where's everyone):
two sections **🔧 On Job** then **📋 Should Be** (+ a muted 🕔 No job / off), colour-coded
status pills, **auto-refreshes every 45s**; each engineer **name is clickable → a
planned-day modal** (time · site · status chips; a row opens job-view.html). Entry
points: a **📍 Where's everyone** button on sla-scheduler.html + in sla-main.html's 🛠
Tools menu, and a sidebar nav item (SLA|SLAAdmin). Reuses listJobs + effStatus/
effSchedule; no new table.

## EM light test + PAT job types (add-job.html + sla.js — Aug 2026)
Add Job has **💡 EM light test** + **🔌 PAT** ticks. Ticking them auto-fills the
**description** and **duration**: PAT → `Import certificate number <storeCode>-<YY>`,
45 min; EM → `Import certificate number <EMsetNumber>-<YY>`, 3 h; **both = ONE
combined job** (3 h — PAT runs in the first 45 min — both cert lines). The job
carries **`job.emTest`/`job.pat`** flags (threaded through create/patch). The EM
"set number" differs from the store code for renumbered sites (funeral homes,
burial grounds, some Starbucks), so it's **extracted from last year's saved EM
certificates**: `emSetFromKey` parses the `compliance_files` (type='em') filename
tail `<setNumber>-<YY>` (handles `.`/DEC/`26e`/copy suffixes), keeping the
latest-year cert per store. **GET /sla/emsets** (any session — Add Job reads it),
**POST /sla/emsets** (SLA admin — re-extracts, returns `{count, mismatches}` where
set≠code) stored in app_config `sla:emsets:<tid>`. Add Job's **🔄 Refresh EM
numbers** button triggers the rebuild (run it once, and after each year's certs
land). Falls back to the store code when a store has no mapped set number.
**Add Job also now has the full release/visibility control** (drip-feed: now / 5pm
day-before / at a set time / afterPrev → `job.release`) — previously missing.
**EM 3-hour drain-down TIMER (Aug 2026):** on an EM job (`job.emTest`) the engineer
starts a live countdown when they flick the lights onto battery, and it's visible to
BOTH the engineer AND the office. Stored on the job as **`job.emTimer` =
{startedAt, durationMinutes (default 180, clamp 1–600), startedBy}** (threaded through
`createOrUpdateJobFromPayload` + `patchJob`; `decorateJobWithLiveSla` spreads it so the
board sees it). **POST /sla/jobs/{id}/em-timer** `{action:"start"|"clear",
durationMinutes?}` sets/clears it and returns the decorated job. Front-end:
**engineer-job.html** shows a "💡 3-hour drain-down timer" card above the certificate
(▶ Start → big live H:MM:SS `#emCount`, ↻ Restart / ✕ Stop, then a green "✅ 3 hours
complete — walk the site" state; `initEmTimer` ticks 1s). A glanceable **chip** shows
on the engineer job LIST (engineer-jobs.html `emTimerChip` in `jobCardInner`) and the
office board (sla-main.html, table statusline + mobile card) — `⏱ H:MM` remaining in
navy, flipping to a green "✅ lights due" when done; a shared 1s `tickEmChips()` polls
`.em-chip[data-emend]` in the DOM so re-rendered cards stay live.
**EM/PAT DAY OPTIMISER — cross-site interleaving (Sep 2026, DONE):** the scheduler
now plans a whole EM/PAT day so each site's ~3-hour drain-down is filled with work
at OTHER sites. **Each 3-hour EM site is worked TWICE:** a START visit (flick the
lights onto battery + optionally the 45-min PAT) and a RETURN visit (the 15-min
light check), with the return no sooner than **flick + 3h**. **POST /sla/em-optimize**
(sla.js `optimiseEmDay`, exported; SLA-admin) is DETERMINISTIC — reuses
`driveMatrix` (Google/OSRM, haversine fallback) + `engineerHome` + `solveRoute` +
the appointment `blocks`, **NO Claude, no AI cost**. It orders an outbound flick
sweep (shortest driving), then a greedy readiness-aware return sweep (take the check
that FINISHES soonest = travel + wait), and **chooses PAT placement per site** by
evaluating every combination (2^K, K = EM+PAT sites, cap 8) and keeping the tightest
day — so a site whose check comes up first can have its PAT DEFERRED to the return to
fill what would be a wait, while others do PAT up front. PAT-only / monthly-EM / plain
jobs slot into the outbound sweep as single visits. Lunch (~13:00) is inserted
post-hoc (only pushes things later, so checks stay legal). Returns a PREVIEW —
`stops[]` (phase start|return|single, arrivalOffset/endOffset in minutes-from-start,
durationMin, checkDueOffset on starts, checkStartOffset/waitMins on returns, per-stop
drive) + `lunch` + `summary` (emSites, patJobs, drive/site/wait/lunch mins,
dayLengthMins, round-trip miles) + `warnings` (no home / unlocatable / estimate /
single-site unfilled drain / day runs long). **Job field `job.emReturn`** =
`{at, checkStartAt, end, dueAt, patDeferred, checkMin, drainMin}` — the planned
light-check return visit (the flick+PAT is the job's own scheduledAt/scheduledEnd);
threaded through createOrUpdateJobFromPayload (preserve) + patchJob (accept), carried
to the scheduler via normaliseJob and to GET responses via the decorate spread.
**Front-end (office):** engDay modal → **⚡ EM/PAT day** button → `#emOptBackdrop`
(start/lunch + advanced timings) → **⚡ Work out the day** (POST /sla/em-optimize with
the engineer's EM/PAT jobs for the day, coords resolved client-side) → itinerary
preview (💡 flick / 🔦 check / 🔌 PAT, check-due + wait per row) → **✓ Apply**
PATCHes each job's start `scheduledAt/scheduledEnd/durationMinutes` + `emReturn`
(the return stop is folded into its start job — never a separate job) + assigns the
engineer, AND (checkbox, default on) **writes relative-timing INSTRUCTIONS into each
job's description** (`buildEmInstructions`): VISIT 1 flick(+PAT) with durations + the
next site to drive to; VISIT 2 "return no sooner than ~Nh Mm after you leave" (drain −
time already on site, so 2h15m when PAT's up front, a full 3h when deferred) + check
(+deferred PAT) + where to go after — durations in min/hours (engineers rarely arrive
on the dot; planned clock times are a soft hint). Emoji-led (💡 flick · 🔌 PAT · 🔦 check · 🚗 next · 🛬 come back from · 🏁 home) with a
whole-day **🗺️ THE DAY** timeline on every job (🏠 → icon+site per stop → 🏠) so it reads
like a story. Idempotent: a `⚡ EM/PAT DAY PLAN (auto) … — end of plan —` marker block is
stripped + rebuilt on re-apply (the strip regex matches any leading emoji, so an older
🔧-headed block is replaced too), keeping the original cert description below. The scheduler day block shows a 🔦 tag + "return for
the 3-hour light check ~HH:MM" tooltip when a job has an emReturn. **The office day
summary (click an engineer's name) uses `/sla/jobs/for-engineer?office=1` (SLA-admin
only) so it shows jobs still HIDDEN from the engineer (drip-fed), each badged 🙈 —
without it a fully drip-fed EM/PAT day read "0 jobs". **Front-end (engineer):**
engineer-job.html's 💡 drain-down card shows a "🔦 Planned: come back to check the
lights at HH:MM (do the PAT then too)" banner; engineer-jobs.html job cards carry a
🔦 check-HH:MM chip beside the ⏱ countdown chip. Test
`node worker/tools/test-em-optimize.mjs` (28 cases: two-visit structure, drain
respected, PAT XOR placement, mixed day, custom timings, error paths, single-site
warning). **TODO/next:** a full two-block engineer itinerary view; cross-ENGINEER
EM interleaving (share nearby EM sites between two engineers); fold into job costing.
- **EM cert number now read from the PDF CONTENT (authoritative), Aug 2026:** the
  "set number" is the number printed on the certificate, and the FILENAME is only a
  proxy — several stored EM certs sit in the wrong store folder, carry a set number
  that differs from folder code AND filename prefix, or (Gatwick DT `9697`) have no
  number in the filename at all. So `rebuildEmSets` (POST /sla/emsets) opens the
  certificate itself wherever the filename number is missing or disagrees with the
  store code, and reads the footer (`Tysoft EasyCert … Ref: NNNN-YY / NNNN-YY Page:
  1 of 2`) via **`lib/pdftext.js`** (`pdfExtractText`/`certNumberFromText` — pure
  DecompressionStream, no PDF library; the trailing CR/LF before `endstream` MUST be
  trimmed or inflate fails). Fast path unchanged: filename number === store code →
  no PDF read (~90%). Response carries `pdfReads` + per-mismatch `source`
  (filename|certificate); Add Job's 🔄 Refresh shows "read N certificates".

## Portal-native EM/PAT certificates (routes/certs.js + lib/certpdf.js + cert-form.js + cert-review.html — Aug 2026)
The portal now PRODUCES its own EM (Emergency Lighting) and PAT (Portable Appliance)
certificates — no Tysoft, no import. Modelled on the Firestopping RIA. Flow:
**engineer fills the certificate on the job (it looks final to them), signs, and
completes → saved as a DRAFT for OFFICE REVIEW**, where the office edits every field
then **Finalise**s: the portal assigns the number, draws the Mostlane PDF and files
it straight onto the compliance chart (rolling the next-due date).
- **lib/certpdf.js** `buildCertPdf(record, meta{logo,signature})` — one A4 builder for
  both types (column spec per type): navy header band + logo, paired Client /
  Installation cards, contractor strip, extent + comments, paginated striped results
  table (EM: No·Normal·LED·Emergency·Battery·Comments; PAT: No·Appliance·Location·
  Class·Visual·Earth·Insulation·Result·Comments — labels ASCII-safe, no Ω glyph), and
  a signed declaration. Vector-drawn on lib/pdf.js (never a screenshot); page count
  incl. a possible sig-only page computed up front so footers are right.
- **routes/certs.js** (mounted `/certs`): table **certificates** (self-migrating;
  id/type/status draft|review|final/job_id/site_code/cert_number/data JSON/engineer/
  timestamps/r2_final_key). Config app_config `cert:config:<tid>` = contractor block +
  per-type extent/comments/declaration defaults (Mostlane seeded). Endpoints:
  **GET /certs/for-job?jobId=&type=** (load existing or SEED from the job's site +
  config + prefill), **POST /certs/save** (upsert draft; engineer owns their draft,
  office any), **POST /certs/submit** (engineer → status review + push the office
  queue — **configurable recipients**: `cert:config.reviewers` = usernames; when
  non-empty ONLY those users are pushed, else it falls back to everyone with
  FullAccess/SLAAdmin/Compliance. Set on cert-review.html's **🔔 Notify list**
  picker → POST /certs/config `{reviewers:[…]}`; empty = everyone),
  **GET /certs/pdf?id=** (render), **GET /certs/one?id=**, **GET /certs/review**
  (office queue, Compliance|SLAAdmin|FullAccess), **GET /certs/list?code=&type=**,
  **GET /certs/number?code=&type=** (suggested next), **POST /certs/finalise**
  {id,certNumber?,docDate?} (issue → `compliance.js fileCertificatePdf()` files the PDF
  + bumps due; notifies the engineer), **POST /certs/upload** (office files a
  replacement PDF instead of generating), **POST /certs/delete**, config GET/POST.
  Signature stored as a data-URL JPEG inside data JSON (embedded in the PDF).
- **Numbering:** EM = the store's EM set number (from `sla:emsets`) + `-YY`; PAT =
  rolling sequence (max historical +1, tracked in `cert:patseq:<tid>`) + `-YY`. Both
  office-overridable at finalise.
- **Prefill (the clever bit — carry last visit's items forward):** `/certs/for-job`
  seeds a new cert's item list from the PREVIOUS visit so it's a re-confirm, not a
  retype. It reads the site's most recent **FINALISED portal certificate's structured
  rows** first (clean, and it chains forward year on year), and only falls back to
  **PDF-parsing the legacy Tysoft cert** when there's no portal cert yet — EM via
  `parseEmRows` (flattened text), **PAT via `parsePatRowsTokens`** (Tysoft EasyPAT
  lays each cell as its own PDF text token, so rows parse token-accurately: ID ·
  date · **Description** · **Location** · [serial] · period · retest date · status —
  validated 74/74 appliances with correct location). `carryRows()` keeps each item's
  IDENTITY (luminaire position/description, appliance/**location**/class) and defaults
  every result to **Pass** (engineer taps any that failed); measurements are blanked.
  The results are mobile-first tappable cards (location is the card title), not a
  wide table. NB our own PDF renders results as dots (no "Pass" text), so the structured-
  first read is what makes prefill work on portal-generated certs. Client/installation
  come from the portal site, contractor + boilerplate from config.
- **Filing:** `compliance.js` exports **`fileCertificatePdf(env,tid,{scheme,code,type,
  bytes,filename,docDate,bump,source,label})`** — the exact R2 put + compliance_files
  insert + bumpDue path the manual upload uses, so a finalised cert lands on the chart
  exactly like a dropped file (scheme `coop`, source `cert:<id>`).
- **Front-end:** **cert-form.js** = shared `window.MLCert.mount(el,{jobId,type,mode:
  engineer|office,api,token,certId?,patchComplete,onComplete,hideComplete})` — header
  fields, add/remove rows with Pass/Fail/N-A tap toggles + "✔ All Pass", signature pad,
  autosave, ⬇ Preview PDF, engineer "✅ Complete & submit". **engineer-job.html** mounts
  it for EM/PAT jobs (`job.emTest||job.pat`, like firestop — status grid trimmed to
  Travelling/In Progress, standard photo/note/sig replaced); a **combined EM+PAT job
  shows two tabs + one "Complete & submit both"** (each is its own cert row per type).
  `completionMissing` returns [] for EM/PAT jobs (the cert is the completion).
  **cert-review.html** (📄 Certificates button on sla-main, Compliance|SLAAdmin|
  FullAccess) = the office queue: open a submitted/draft cert → edit in MLCert office
  mode → set number + date → **🏁 Finalise & file to compliance** (or ⬆ upload a
  replacement, or 🗑 delete). Engineer is pushed when the cert is issued.
- **Job delete cleans up unverified certs:** deleting an SLA job (single DELETE +
  bulk-delete in sla.js) calls **`purgeUnverifiedCertsForJob`** → removes the job's
  DRAFT/submitted certificates (`status <> 'final'`) but NEVER a finalised one (it's
  filed on the compliance chart; its PDF stays). Draft/review certs hold no separate
  R2 files (inline signature, on-demand PDF), so deleting the DB rows is a full clean-up.
- **Completion validation (cert-form.js `validate()`):** an engineer can't submit a
  cert until every required field is filled — client (name/addr/postcode),
  installation (name/postcode), extent, engineer name + date, ≥1 fully-filled item
  (EM: normal/led/emergency + battery; PAT: appliance name + visual + result), and a
  signature. Missing fields are highlighted red, their collapsed section is expanded,
  and the view scrolls to the first one; the red clears as each is fixed.
- **Default client** in `cert:config` = **The Southern Co-op, 1000 Lakeside,
  Portsmouth, PO6 3FE** (office-editable). Used to SEED a new cert's client ONLY when
  the previous cert didn't supply one — the previous cert always wins, and it never
  overwrites a typed value. (Non-Co-op EM/PAT would need the office to change it.)
- **The JOB is completed SERVER-SIDE when its certs are in (Sep 2026 fix):** the
  job→Complete used to depend ENTIRELY on the engineer's browser calling `patchJob`
  the moment the last cert submitted. If that was interrupted — the office finalised
  the certs, or a combined EM+PAT job's two certs were submitted across separate page
  loads (each reload resets the client's `done` flags, so the "both done → complete"
  patch never fired) — the job sat **stuck In Progress** with no way to complete it,
  which then **blocked the engineer's clock-off**. Now `certs.js maybeCompleteCertJob`
  runs on BOTH `/certs/submit` AND `/certs/finalise`: once every required cert (em
  and/or pat, from the job's flags) is submitted-or-final, it writes the job to
  Complete — top-level status AND every assigned engineer's `engStatus` slice (so
  single- and multi-engineer shared-cert jobs both read Complete). The certificates
  are the source of truth, not the engineer's device. (Ryan hit this: two combined
  EM+PAT jobs finalised by the office stayed In Progress and he couldn't end his day.)
- **Combined EM+PAT job (engineer-job.html):** two tabs, each certificate completed
  INDEPENDENTLY (finish one before the other, any order) — each has its own "Complete
  & submit". The JOB only patches to Complete once BOTH certs are submitted
  (patchComplete gates on `done.em && done.pat`); the tab gets a ✓ and the hint nudges
  to the other.
- **EM/PAT jobs OVERLAP (sla.js findBlockingJob + the Travelling/In-Progress guard):**
  exempt from the cross-job "finish one before starting another" block — an EM job
  sits idle for its ~3h drain-down so a PAT/another job runs alongside. Both ways:
  starting an emTest/pat job is never blocked, and an emTest/pat job in progress never
  blocks others.
- **Text colour:** cert-form inputs/textareas force `color:#0f2438 !important` (a
  personalised theme was rendering the extent/comments text near-white).
- **EM remedials — mark a failed fitting + £50 charge (Aug 2026):** on an EM cert
  each luminaire row (cert-form.js `?v=9`, EM only) has a **⚠ Mark fitting failed**
  toggle → **Replaced on site? Yes/No** + a note. Stored per row as
  `row.remedial = {failed, replacedOnSite, note}`; validation blocks submit if a
  failed fitting has no on-site answer. **£50 per fitting either way** (both are
  chargeable — replaced-on-site is done+chargeable, not-replaced is a quote).
  **Certificate (`lib/certpdf.js`, EM only):** replaced-on-site → luminaire cell
  reads "… — Fitting failed, replaced on site" (flagged to the client, light OK);
  **not replaced → the light shows as FAILED** (emergency dot red + "FITTING
  FAILED — remedial required"), and on FINALISE a single **remedial SLA job** is
  raised (id `emrem:<certId>`, idempotent) for the office to schedule. Both cases
  log to **`em_remedials`** (one row/fitting, £50, status done|pending, links cert
  +job). certs.js `processEmRemedials` (at finalise) also opens a per-cert
  reminder in **`em_remedial_acks`** and pushes the office.
  **Blocking office reminder ("Have remedials been charged/quoted?"):** every
  finalised EM cert with failures opens an ack; **portal-config.js `remedialGate`**
  shows an UNAVOIDABLE modal (office users only — FullAccess/SLAAdmin/Compliance,
  field engineers skipped) listing each outstanding cert with the £ total and two
  buttons — **✓ Charged/Quoted** (clears it) or **Do later** (snoozes **4h**).
  They **stack**; the gate re-pops every 15 min so a lapsed 4h snooze reappears.
  Endpoints: **GET /certs/remedials/outstanding** (due acks), **POST
  /certs/remedials/ack** `{certId, action:"done"|"later"}`, **GET
  /certs/remedials/flags** (site codes → open ack, for the chart ⚠).
  cert-review.html's finalise calls `window.mlRemedialCheck()` so the modal pops
  immediately after issuing. **Compliance chart (eicr-portal.html):** a **⚠
  triangle next to the EM date** for any store with an open remedial ack (clears
  when the office confirms charged/quoted). **GET /certs/remedials?status=&code=**
  is the charge log; **cert-review.html "💷 EM remedials"** button → To-charge /
  Done / All with per-fitting £ + totals + links to each remedial job; the office
  also sees ⚠ tags per row when reviewing. `createOrUpdateJobFromPayload` imported
  from sla.js. portal-config `?v=20`, SW `mostlane-v84`.
- **Photos on EVERY failed fitting — light OR battery (Sep 2026, `cert-form.js?v=19`):**
  the per-fitting **📷 Add photo** control used to render ONLY when the fault kind was
  Batteries, so a **replace-light** remedial had NOWHERE to photograph the failed
  fitting (Ryan hit this). The photos block now shows for BOTH kinds (spec + qty stay
  battery-only), and **validation requires ≥1 photo per failed fitting** ("N failed
  fitting(s) — add a photo"). Server: `processEmRemedials` now captures `photos` for
  every kind into `em_remedials.photos` (was battery-only), and
  `createRemedialJobForCert` **copies each fitting's photos into the raised remedial
  job's R2 folder** (`jobs/<jobId>/emrem-*`, idempotent) so the works job shows exactly
  which fittings to replace. Photos are vital for the office record + the ordered works.
- **Auto-reissue a CLEAN certificate after the works (Sep 2026 — the final step):** once
  the replacement lights/batteries are fitted, the SAME EM certificate is regenerated
  with every previously-failed fitting now **Pass** and its comment suffixed
  **"(Replaced)"** (traceable, not silently hidden). Trigger: sla.js `maybeReissueAfterRemedial`
  fires when a remedial SLA job (`emrem:<certId>:L|:B`) is COMPLETED and calls
  `certs.js reissueCleanCertForRemedialJob` (via dynamic import — no static circular dep),
  which reissues ONCE every remedial job raised for that cert is finished (a split
  lights+batteries order waits for both). `reissueCleanCert` clones the original cert,
  flips the failed rows to Pass + "(Replaced)", clears their `remedial`, and inserts a NEW
  cert (stable id `CERT-reissue-<origId>`, idempotent) at status **`review`** — so it lands
  in the office review queue (a one-tap Finalise files the clean copy to the compliance
  chart, keeping the original number) as the human checkpoint before it replaces the failed
  cert. Pushes the office (deep-links `cert-review.html?open=<newId>`). `em_remedial_acks`
  gains `reissue_cert_id`/`reissue_at` (self-migrating). **Manual control:** POST
  **/certs/remedials/reissue** `{certId}` (office) does it on demand; the EM remedials
  tracker shows a **♻ Issue updated cert** button per case (once a works job exists, hidden
  after reissue → **♻ Updated cert →** link). `reissueCertId` returned on the board rows.
- **EM remedial BATTERIES (not a new light) — supplier enquiry (Aug 2026):** a failed
  fitting's remedial can be **batteries** instead of a replacement light. On the cert
  form (cert-form.js `?v=10`, EM only) a failed fitting picks **Fault: Replace light /
  Batteries**; batteries reveal **spec + qty + photos** (client-shrunk JPEG →
  **POST /certs/photo** multipart → R2 `certremedial/<tid>/<certId>/…`; served via
  **GET /certs/photo** signed, PUBLIC_ROUTES). Row model `remedial = {failed,
  replacedOnSite, note, kind:"light"|"battery", batterySpec, batteryQty, photos:[{key,url}]}`;
  validation needs spec+qty+≥1 photo for a battery fault. **£50 does NOT apply to
  batteries** — `processEmRemedials` charges £50 × LIGHT count only; batteries are
  logged (em_remedials `kind/battery_spec/battery_qty/photos` cols, charge 0) and the
  ack carries a `batteries` count. Cert PDF: battery rows read "Batteries replaced on
  site" / "FITTING FAILED — batteries required". **Supplier enquiry PDF**
  (`lib/batterypdf.js` — A4, embeds the photos): **GET /certs/remedials/supplier-pdf?
  certId=** (reads the cert's rows so it works BEFORE finalise, when the price is
  needed) and **POST /certs/remedials/supplier-email** (Resend attachment to
  `cert:config.supplierEmail`; `lib/email.js sendEmail` gained `attachments`).
  cert-review.html shows a **🔋 batteries** panel per cert with **📄 Preview enquiry
  PDF** + **📧 Email supplier**, and a **📧 Battery supplier** email/name field in the
  Notify modal (saved via /certs/config). The blocking gate's wording folds in
  batteries ("N need batteries — supplier quote"). portal-config `?v=21`, cert-form
  `?v=10`, SW `mostlane-v85`.
- **EM remedials v2 (Sep 2026 — Jamie's spec, supersedes the pipeline notes below):**
  **£50 per failed fitting, light OR batteries, replaced on site or not.** Engineer marks
  each failed fitting: fault (Replace light → optional `lightSpec`; Batteries → spec +
  qty), "Done on site?" Yes/No, photos (required). cert-form's list header breaks the
  failures down ("⚠ 9 failed: 3 lights · 4 batteries · 2 replaced on site"). Case status
  (`em_remedial_acks.status_label`, worst-first) = **works** (a light not replaced) >
  **batteries** (batteries not replaced) > **onsite** (all replaced). **Stages:**
  `to_quote` (the blocking portal-config pop-up — now shows the CLIENT QUOTE TEXT with a
  📋 Copy button; "✓ Quote sent" → `quoted`) → `quoted` (waits on the tracker for the
  client's PO) → **📦 PO received** (`POST /certs/remedials/po-received` = `poReceived()`)
  → either `done` (nothing left to attend: `reissueCleanCert` now **AUTO-FILES** the clean
  cert — same number, failed rows → Pass + "(Replaced)", `fileCertNow()` to the chart,
  bump:false — and offers the PDF) or `in_works` (`createRemedialWorksJob`: ONE
  site-audit job `emrem:<certId>`, one checklist item per pending fitting with the
  engineer's photos as refPhotos, unassigned, RA on / other gates off; flagged
  **"⏳ AWAITING BATTERIES"** in its description when any battery fitting is pending →
  **🔋 Batteries arrived** (`/remedials/batteries-arrived`) strips it + pushes SLA admins)
  → engineer completes the audit job → `sla.js maybeReissueAfterRemedial` →
  `reissueCleanCertForRemedialJob` → auto-filed clean cert → `done` → **🧾 Invoiced**.
  Legacy `approved` reads as `in_works`. **Quote text** (`buildQuoteText`, GET
  `/remedials/quote-text`): "Failed EM fittings at store 0622:" + one full line per
  fitting ("Fitting 3 - Light replacement - £50", "(replaced on site)" suffix where so)
  + "Total: N fittings - £N". **Supplier email:** GET `/remedials/email-draft?certId=`
  = To/CC (remembered in cert:config `supplierEmail`/`supplierCc`), subject, body
  ("Good morning/afternoon" by London time, reference `<store>-EM-<YY>`, signed with
  the user's name); cert-review's 📧 modal edits it, 📋 copies it, 📄 downloads the
  battery enquiry PDF, 📧 sends it with the PDF attached (POST `/remedials/supplier-email`
  `{certId,to,cc,subject,body}` — persists To/CC; lib/email.js gained `cc`). The
  tracker (💷 EM remedials) shows status text + per-fitting lines and the stage's
  button; the `/remedials/board` + `/outstanding` payloads carry `items[]`,
  `statusLabel`, `awaitingBatteries`, `quoteText`. Client-order approve
  (`/remedials/order-action`) = PO received. **Test:** `node worker/tools/test-em-remedials.mjs`.
- **EM remedial PIPELINE + continuous tracker (Aug 2026):** a finalised EM cert
  with failures opens a **case** (`em_remedial_acks`, `stage` col) that moves
  **to_quote → quoted → approved → invoiced**, so nothing is forgotten. The
  **remedial SLA job is NO LONGER raised at finalise** — it's raised when the
  client's ORDER lands (the `quoted→approved` transition, `createRemedialJobForCert`
  lists the not-replaced lights + batteries). Only **to_quote** is BLOCKING (the
  portal-config gate, now "Quote sent" / "Do later" 4h); once quoted it drops off
  the gate and lives on the tracker. Endpoints (office): **GET
  /certs/remedials/board** (`?all=1` incl. invoiced — the continuous list), **POST
  /certs/remedials/stage** `{certId, to:to_quote|quoted|approved|invoiced}` (on
  `approved` raises the job if any not-replaced; `↩` re-opens), **GET
  /certs/remedials/outstanding** (to_quote only), **/ack** (`done`=quote sent).
  Replaced-on-site cases have no job — they run quote→approved→invoiced; not-replaced
  raise the job at `approved`. The ⚠ chart flag shows until **invoiced** (`flags`
  filters `stage<>'invoiced'`). Front-end: cert-review **💷 EM remedials tracker**
  = Open / All(incl. invoiced) list, each case showing site·cert·fittings·£/batteries
  + a stage badge + the next-stage button (✓ Quote sent → 📦 Order received (raise
  job) / ✓ Approved → 🧾 Invoiced), plus 📄/📧 battery enquiry + Open-job links.
  portal-config `?v=22`, SW `mostlane-v86`.
- **Pre-v2 remedial rows: "Fitting ?" + missing photos (8 Sep 2026).** The two EM
  cases finalised BEFORE the v2 deploy (Southbourne 0339-26 on 4 Sep, Frome 0622-26
  at 08:44 on 8 Sep) were logged by the old `processEmRemedials`, before the
  `fitting_no` column existed, so the tracker printed "Fitting ?". Backfilled in D1
  by hand (row id `<certId>:<i>` = the i-th failed row of the cert, in order) AND
  `fittingsFor` now SELF-HEALS: any case with a null fitting_no / empty photos is
  re-derived from the certificate's own rows and persisted. Photos: Frome's four
  photos ARE on file (one per fitting, JPEG keys in both the cert and em_remedials);
  Southbourne has NONE — its engineer's build marked the fittings `failed:false`
  (caught by `isRealRemedial`), so the photo requirement never fired and no photo
  was ever taken — nothing to recover. The battery enquiry PDF (`batterypdf.js`
  `prepPhotos`) now embeds PNGs too (decoded via pngdecode + shrinkRgb/deflate,
  exported from pump.js) and PRINTS a "N photos on file not embedded: <reason>"
  line for anything it can't embed (missing file / HEIC / unreadable) instead of
  silently dropping it. Covered by `test-em-remedials.mjs` ("legacy rows").
- **Office correction of a logged fitting (8 Sep 2026):** the Frome engineer logged four
  bulkheads as "Batteries" that actually need NEW LIGHTS — and the office had already
  pressed PO received, so the works job read "Replace batteries". The tracker's
  per-fitting lines are now **inline selects** (fault kind: Light replacement /
  Batteries; and works-or-batteries required / replaced on site) until the case is
  done/invoiced → **POST /certs/remedials/fitting-update** `{certId, id, kind?,
  replacedOnSite?}` (office). It rewrites the CERTIFICATE row (with an audit trail in
  the note: "Office changed to … (engineer had logged batteries: <spec>)"), the
  `em_remedials` row, re-derives the case counts/`status_label`/£ (stage untouched),
  and if the works job (`emrem:<certId>`) already exists rewrites that fitting's
  checklist line + the description summary (and drops AWAITING BATTERIES when no
  battery fitting is left). Frome (0622-26) was corrected in D1 by hand the same way
  (cert rows, em_remedials, ack, job items). Refused once done/invoiced (the clean cert
  is already re-issued). Covered by `test-em-remedials.mjs` ("fitting-update").
- **Certificate OWNERSHIP = the job's assigned engineer, not the row's creator (8 Sep
  2026).** Southbourne 0339-26 has no remedial photos because Ryan's NINE photo
  uploads on 4 Sep were all refused 403 "Not your certificate": Tanya had opened the
  job-view certificate panel first (office mode autosaves on open) so the row's
  `engineer` was Tanya, and `/certs/photo` (+ `/pdf`, `/one`, `/delete`) still used
  the old creator-only check while `/save` + `/submit` had already moved to
  `canWriteCert` (office, creator, OR anyone on the job's `assignedEngineers`). All
  four now use `canWriteCert`, and a NEW cert row created by an office user for a
  job is stamped with the job's first assigned engineer. The photos were never
  stored (rejected before the R2 put) — nothing to recover; the works visit must
  photograph them. Covered by `test-em-remedials.mjs` ("Certificate ownership").
- **Office adds a photo to a fitting after finalise (8 Sep 2026):** tracker fitting
  lines show "📷 N" + a **＋ photo** button (office) → **POST
  /certs/remedials/fitting-photo** (multipart `certId,id,file`; client-shrunk JPEG
  like cert-form). Stores to `certremedial/<tid>/<certId>/…`, appends to the cert
  row's `remedial.photos`, the `em_remedials.photos` JSON, and — when the works job
  (`emrem:<certId>`) exists — copies it into `jobs/<jobId>/audit/<itemId>/` as that
  fitting's reference photo. Built for Southbourne (engineer's uploads had been
  refused). Covered by `test-em-remedials.mjs` ("fitting-photo").
- **Pump-maintenance records review in the SAME certificate queue (Sep 2026):** an
  engineer's "Complete & submit" on a 🚰 pump job (routes/pump.js `pump_records`,
  status draft→review→final) now lands in **cert-review.html** alongside EM/PAT —
  the page merges `GET /pump/review` (+ `/pump/list` when "Show issued") into the
  queue, renders pump rows with 🚰 "Pump maintenance", and opens them in-page
  (`openPump`: MLPump office/view mount + **🏁 Approve & file to compliance** →
  POST /pump/finalise, which draws the PDF and `fileCertificatePdf`s it as the
  store's CURRENT `pump` doc on the coop chart, rolling the monthly due date; plus
  upload-replacement / preview / delete). Deep-link `cert-review.html?pump=<id>`
  (the submit push now points there). **/certs/status** (tracker + hub card) counts
  pump jobs (`job.pumpMaintenance`) as type `pump`, joined to `pump_records` by
  job_id, so "Certificates to review" includes them; cert-status.html rows link to
  the pump deep-link. **pump-review.html is now a redirect stub** to cert-review
  (sla-main's 🚰 link repointed). The hub card is titled "Certificates to review".

- **Certificate TRACKER + home-page card (Sep 2026):** **GET /certs/status?range=today|7d|30d|all**
  (office; `count=1` = tallies only) is a **JOB-based** view — one row per EM/PAT
  **job × the type(s) it needs** (em/pat), joined to its certificate, so a cert that
  hasn't been started yet still shows. Per-row status: **notstarted** (no cert row —
  with the engineer), **draft** (being filled), **review** (submitted — office to
  finalise), **final** (uploaded/filed to the compliance chart). Filtered by the
  cert's activity day (finalised→submitted→last-edited, else the job's scheduled day);
  **future-dated work is never shown** (so "Today" = work done/due today, All time =
  everything up to today). `counts = {expected, uploaded, toReview, withEngineers}`.
  Front-end **cert-status.html** (📄 tile-less page, reached from the home card) =
  Today (default) / Last 7 days / Last 30 days / All time chips + summary tiles + a
  tap-to-open list (a cert → **cert-review.html?open=<certId>** which now deep-opens
  that cert incl. issued ones; a not-started row → job-view.html). **Home hub card
  `certs`** (area compliance, FullAccess|SLAAdmin|Compliance) shows outstanding =
  toReview+withEngineers with an "Awaiting from engineers / In your review queue"
  breakdown → opens the tracker; matching overview KPI "EM/PAT certs outstanding"
  (same `/certs/status?range=30d&count=1` fetch, jget-cached).
- **EICR 5-year certificate NUMBER register (Sep 2026):** a STANDALONE running
  register of Mostlane's own EICR/5-year certificate numbers (349→…) so the office
  can see at a glance the **next number** to allocate and spot **gaps/blanks**. Own
  table **`cert_register`** (self-migrating; PK tenant_id+number, `job`, `cert_type`
  default fiveYear) — DELIBERATELY separate from the `certificates` table (that's the
  portal-generated EM/PAT certs; this is just a number log covering the whole
  history, most of which predates portal certs). Endpoints (office
  FullAccess|SLAAdmin|Compliance): **GET /certs/register** (entries + `count`/`min`/
  `max`/`next=max+1` + `gaps` [missing sequence numbers] + `blanks` [numbers with no
  job]), **POST /certs/register** `{number, job}` (upsert one — inline-edit a row or
  add the next), **POST /certs/register/delete** `{number}`, **POST
  /certs/register/import** (`{text}` one "number  job" per line — a leading "(052)"
  note ignored, number-only line = blank; OR `{entries:[{number,job}]}`; upserts,
  a blank job never overwrites a set one; `{fillGaps:true}` also inserts missing
  sequence numbers as blanks). Front-end **cert-register.html** (📇 Register button
  on cert-review.html) = a big **Next certificate number** banner, a gaps/blanks
  warning ("Add these as blanks"), a searchable table newest-first with each `job`
  an inline-editable input (autosaves; a missing number shows a red "type a job to
  add it" row; the next number sits at the top as a quick-add), and a paste-import
  box. **Seeded live from Jamie's register 349→999** (649 numbers; loaded straight
  to D1, customer site names D1-only never the repo): missing **949 & 960**, blanks
  **615, 618–629, 666**, next number **1000**. _headers no-cache.
  **Auto-add from the compliance-check pass (Sep 2026):** cert_register gained a
  `source` column (self-migrating; ""=typed/imported, "scan"=auto-read). When the
  **compliance-review pass** (compliance-review.html "🔍 Run compliance checks")
  reads each stored 5-year EICR via MLEICR, it now also picks up the certificate's
  printed number (`analyze().ref`) and — only when that's a CLEAN whole number
  (`/^0*\d{1,6}$/`, 1–99999) — fire-and-forget POSTs it to **POST
  /certs/register/auto** `{number, job:<site name>}` (office-gated). That endpoint
  **INSERT-OR-IGNOREs** (NEVER overwrites a number the office typed) and stamps
  `source='scan'`, so re-running the pass is safe and idempotent; the register page
  badges scan-added rows **"from a cert scan"** for a human to verify. Refs with
  letters/prefixes are skipped (added by hand). This is the "auto-add a new 5-year
  cert's number to the schedule" path — capture happens when the cert is verified,
  not at upload (the number lives inside the PDF, which only the browser engine
  reads reliably).
- **Client-order intake → approve a remedial (Sep 2026):** a bot (e.g. Grok watching
  the client's Concerto REM/R-order emails) POSTs each order to **POST
  /certs/remedials/order-inbound** (PUBLIC_ROUTES; token verified in-handler —
  **ORDERS_INBOUND_TOKEN** if set, else TASKS_/JOBS_INBOUND_TOKEN). Body carries the
  Concerto fields (`orderNumber, client, priority, orderValue, storeCode, siteName,
  srRef, siteRaw, description/detail, jobCategory, observationCodes, notifiedAt,
  externalId, link, source`). Stored in table **`client_orders`** (dedupe by
  `externalId` then `orderNumber`), and **matched by store code** to a remedial
  AWAITING APPROVAL — an EM remedial case (`em_remedial_acks` stage to_quote/quoted)
  or an electrical-test job carrying `remedials` with no works job yet. Pushes the
  office (`actionable`, deep-links `cert-review.html?orders=1`). **NOT auto-actioned**
  — the office confirms with one tap. Endpoints (office): **GET /certs/remedials/orders**
  (`?all=1`), **POST /certs/remedials/order-action** `{id, action:"approve"|"dismiss"
  |"reopen"}` — `approve` on an EM match raises the works job(s) (`createRemedialJobForCert`
  light+battery) + advances the ack to `approved`; on an elec match it links the job to
  raise the works there. Front-end: **📥 Client orders** button + modal on
  cert-review.html (To-action / All, per-order match note + ✅ Approve & raise works /
  Dismiss + Open-email/Open-job). GET /certs/remedials/order-inbound = a no-secret
  connection check.
- **Failed-test AUTO-FLAG safety net — a failed fitting can NEVER be lost from the
  tracker (Oct 2026).** The EM-remedials tracker only ever shows fittings that carry a
  `remedial` object, so if an engineer marked a luminaire's emergency result **Fail**
  on the test but SKIPPED the "⚠ Mark fitting failed" step, that failure never reached
  the tracker, never charged, never quoted (0330 Aldershot exposed this; 0007/0328/0126
  had the same gap). Now **`certs.js normalizeRemedials` (runs on EVERY cert save AND
  finalise)** auto-flags it: for an EM cert, any row that failed the test
  (`normal`/`led`/`emergency` = "Fail", matched `/^\s*fail\s*$/i`) but has no
  `isRealRemedial` object gets `remedial = {failed:true, kind:"light",
  replacedOnSite:false, note:"Auto-flagged: failed the emergency test — confirm light
  vs batteries.", auto:true, photos:[]}` — so `processEmRemedials` logs it, the £50 is
  charged, and it opens the `to_quote` case like any other. It DEFAULTS to a **light**
  (the office reclassifies to batteries per fitting via the tracker's fitting-update
  control if needed). **Sweep to catch pre-fix certs:** scan every finalised EM cert's
  `data.rows` for a failed-test row with NO real remedial (`json_each` over `$.rows`;
  failed = lower-trim of normal/led/emergency = 'fail'; real = the `isRealRemedial`
  clauses — `remedial.failed`/`replacedOnSite`/`batterySpec`/`batteryQty>0`/`photos`/
  `note`). Any found are backfilled in D1 exactly as a re-finalise would produce:
  em_remedials rows (id `<certId>:<indexAmongFailedRows>`, pending/light/£50,
  fitting_no = the cert row's `no`, light_ref = its `comments`), a `to_quote`
  `em_remedial_acks` case (status_label "works"), and the auto-flag `remedial` written
  onto the cert's own `data.rows[idx]`. Re-run that sweep after any EM change.
- **On Hold on the remedial WORKS job (Oct 2026, engineer-job.html).** The works job
  raised from a case — `emrem:<certId>` (EM) or the elec remedial works job — is a
  **site-audit job**, which used a slim status set (Travelling · In Progress · Complete)
  with NO On Hold, so an engineer part-way through couldn't park it (Connor hit this — a
  half-done EM remedial job had to be reset to Scheduled from the office). The audit
  status set (and the elec-TEST set) is now **Travelling · In Progress · On Hold ·
  Complete**: picking On Hold shows its pack (reason + what's needed to resume) and the
  slider reads "Slide to send for approval", going to the office **pending approval**
  exactly like a normal job, with the checklist progress kept. `drawStatus()` adds On
  Hold to both sets; `outcomeMissing()` handles On Hold in the audit + elec branches so
  the slider shows (it previously returned `null` for any non-Complete status on these
  jobs, hiding the slider). Quote stays OFF a works/test job. Server-side On Hold was
  already job-type-agnostic (`holdMissing` needs only reason + needs; the pending/approve
  flow is uniform), so this was a client-only gap — no worker change.
- Design brief: "our own spin — keep similar but sleeker/more impressive" (Mostlane
  navy). **TODO/next:** Help guide;
  PAT remedials/charging if wanted; fold EM remedial £ into job costing.
- **5-YEAR (fixed-wire / EICR) remedials + "tested — cert to file" schedule marker
  (Sep 2026):** the 5-year compliance schedule (eicr-portal.html) used to flag a
  store bright-red **"no cover"** whenever its EICR was overdue — even when the test
  had actually been carried out and only the certificate was still to file. It now
  **checks back against reality** and softens such a cell to **amber "✅ tested — cert
  to file"** (never green — the cert is still outstanding). Evidence a test was done,
  per store code: (a) a **five_year_remedials** record (a quoted remedial is proof the
  inspection happened — the strongest signal, carries the remedial stage + order), (b)
  a **completed 5-year electrical job on the live board**, or (c) a **recently-completed
  5-year job in sla_jobs_archive** (finished-status + numeric code + `completed_at`
  within ~300 days — an ancient EICR is the one that EXPIRED, not evidence of cover).
  - **Table `five_year_remedials`** (self-migrating; id=Concerto SR, store_code,
    site_name, quote_date, budget_cost, work_status, **stage** quoted→ordered→in_works
    →done→invoiced, `lines` JSON of the individual required actions, order_* columns).
    One row per service request (SR); multi-line exports are aggregated by SR on import.
    `tenant_id` is TEXT → bind the numeric tid (stored "1.0", the usual quirk).
  - **certs.js endpoints** (office = FullAccess|SLAAdmin|Compliance): **GET
    /certs/five-year/tested** → `{codes:{<pad4>:{source,stage,orderNumber,testedAt,ref…}}}`
    (the schedule marker map; cached ~5 min per isolate — the archive scan is heavy),
    **GET /certs/five-year/board?status=** (the register + a live client-order match by
    SR/store code + stage), **POST /certs/five-year/import** `{rows:[…]}` (aggregate by
    SR; re-import preserves stage+order), **POST /certs/five-year/stage** `{id,stage}`,
    **POST /certs/five-year/delete** `{id}`. `attachRemedialOrders` joins each remedial
    to a `client_orders` row (by SR ref then store code) so "has an order?" self-updates.
  - **Front-end:** eicr-portal.html loads `testedFlags` (like `remedialFlags`) and, in
    `dtd`, overrides a red **fiveYear** cell to amber + a `.tested-note` pill (hover =
    the evidence + order/stage). **five-year-remedials.html** (🔌 5-Year remedials button
    on cert-review.html) = the review list: Awaiting-order / Ordered / Done chips, each
    card showing store · SR · quote date · £ · order (or ⚠ needs review) · the remedial
    items · a stage dropdown · Open-site. `_headers` no-cache.
  - **Seeded 10 Sep from Jamie's Concerto "Remedials_1" export** (39 SRs, May–Aug 2026,
    loaded straight to D1 — customer names D1-only, never the repo). Two matched a
    captured order at seed time (0380 Wimborne PFS R28987, 0658 Waterlooville 00019404/2)
    → stage `ordered`. **NB the client_orders table only holds orders notified 27 Aug–8
    Sep 2026** (backfilled), so a remedial ordered before then shows no order until a
    fresh order arrives. TODO/next: raise the works job from a 5-year remedial (like the
    EM one-tap); fold into the client-orders auto-match so a new order advances the stage.

## EICR TRACKER — one case per site per 5-year cycle (routes/eicr.js + eicr-tracker.html — 25 Nov 2026)
Jamie: "electrical tests are slipping through the net… plan a system". Diagnosis from live data: 41 elec test
jobs, 28 with C1/C2/FI, only 4 ever got a works job; the office had parked 26 of them in custom DONE categories
("Jamie/Tanya", "Compliance Complete") so they read finished; two registers (five_year_remedials 78 rows,
concerto_cases 46) + 5 tabs disagreed. **This replaces all of that with ONE table `eicr_cases`** (self-migrating,
tenant_id INTEGER) and ONE page **eicr-tracker.html** (⚡ tile `FiveYear` + sidebar "EICR tracker"; the old
five-year-remedials.html stays reachable via "Old 5-year page").
- **Due list = the compliance chart** (coop `compliance_stores.due.fiveYear`, closed stores dropped). Each store
  has at most ONE open case; no case = a virtual "due" row.
- **Statuses** (`STATUSES`): due → booked → **cert_signoff** (C3 only / no remedials) → done; or booked →
  **to_quote** (any C1/C2/FI, or an UNCODED item — safe side) → quoted → ordered → works_booked →
  **cert_update** (Jamie edits the original cert after remedials) → done.
- **Stored status, moved by evidence on every board load** (`reconcile`): every elecTest job is linked to a case;
  the test job finishing (built-in done OR a custom `done:true` category) sets the outcome; an electrical client
  order for the store after the test (matched elec/fiveyear, or EICR/remedial wording; EM excluded) fills the order
  number; the works job (`createWorksJobFromRemedials`, test photos copied) → works_booked; finished → cert_update.
  **A manual status holds**: evidence only moves a case when the evidence itself CHANGED since last look
  (`ev_status`), never backwards, and a C3 reading never drags a case off the quote path (`nextStatus`).
- **Sign-off = Full Access only** (`/eicr/signoff`). **Invoicing is separate**: TEST invoice due once the test is
  done; WORKS invoice due once the updated cert is signed off. A case CLOSES when done + every needed invoice is
  ticked; the store then shows its next chart due date as "due".
- **Late flags** (working days in status): to_quote 5, ordered 5, cert_signoff/cert_update 2 (red), quoted 20
  (amber); booked/works_booked red once the visit date passes unfinished; due red once overdue, amber ≤60 days.
- **Page tabs**: To do (office: book / booked / to quote / awaiting order / book works / works booked), Sign off,
  Invoicing, All sites (status filter), **Concerto check** (`/eicr/exceptions`: due on portal not Concerto; due on
  Concerto not portal — incl. released PPMs; on Concerto not on chart; chart with no date; unmapped refs; 12-month
  horizon). Row click = everything on the case + edit status/order/quote/notes + log.
- **Routes** (`/eicr/*`, office = FullAccess|SLAAdmin|Compliance; £ only canSeeMoney): GET board, exceptions,
  case, quote-text; POST book (creates the elecTest job, dayBefore release), link-job, status, update, quote-sent,
  create-works, signoff, invoice (+undo), reopen, migrate.
- **One-off migration** (`migrateOld`, runs automatically on the first board load, flag app_config
  `eicr:migrated:<tid>`): old concerto_cases stage12 (open ones) → status/quote/notes; old five_year_remedials
  stages → status + order number, flagged "Imported … check it is still outstanding" when no portal test job (a
  portal test job always wins — only its order number is carried).
- **📅 Concerto <year> tab (default, 25 Nov 2026, Jamie: "full date order of the Concerto schedule from Jan 2026, to
  see the status of all jobs done this year")**: every store whose Concerto **next OR last** date falls in the chosen
  year (Concerto rolls a tested site's next date on 5 years — 60 of the 118 2026 sites now read 2031, their 2026 date
  survives as `last_date`), sorted by that date with month headers, year selector + status chips. Status: the open
  case's; else "✓ Done & invoiced" (a closed case — the board now sends `lastClosed` per store), "📄 Certificate on
  file — not in the tracker" (a fiveYear cert with a doc/upload date in the year; board sends `certDocDate`), or
  "⚠ Concerto moved it on — no test found here" (rolled, no case, no cert). Concerto row carries `last` too.
- **Remedials done ON the test job (25 Nov 2026):** the office often sends the remedial electrician (Lionel) back on
  the TEST job instead of the works job — re-opened or just re-assigned, and he taps Complete again. `testReusedForWorks`
  = a "Complete" ≥5 days after the test first finished → the case moves to cert_update (logged "check"); rows carry
  `worksOnTestJob {date,by}`. The test date is the FIRST completion (`testDoneAt`), not scheduledAt (a re-schedule for
  the remedials used to hide the client order, which must be after the test). The order number is also taken from the
  works job's `orderNumber` or an R#####/REM#### in the test job's reference. First seen at 0127 Forton Road; 9 sites at
  the time (0622 0754 0667 0681 0125 0682 0687 0193 0127).
- **Upload reads the certificate date (25 Nov 2026):** the tracker's ⬆ Upload used to send no `date`, so
  /compliance/file's bump did nothing and the chart's due date never rolled (0383 Addlestone). It now reads the PDF
  in the browser (eicr-engine.js readPdf) and pre-fills a confirm box with the LATEST date that is NOT in the future
  (a cert also prints its next-inspection date); a test cert needs a date (bump → due + 5 years), an updated cert
  after remedials is filed linked with no bump.
- **⏳ Awaiting order tab (25 Nov 2026):** a "Test certificate" column on both lists (✓ Filed + 📄 View, else ⬆ Upload cert — the unsatisfactory test cert is filed with bump so the test can be invoiced while remedials are quoted); every case at `quoted`, oldest quote first (quote date = `quote.at`, else `statusAt`), days waiting amber >14 / red >28, quote ref + £ (money users), 📦 Order received button; plus a "Still to quote" list (`to_quote`). Deep-link `eicr-tracker.html?tab=awaiting`.
- **Section totals (26 Nov 2026):** every section header on the tracker (To do, Sign off, Invoicing, All sites, Awaiting order) shows "Quotes £X" + "Orders £Y" summed over its rows (`totalsHtml`; money users only — the board omits values for others).
- **Hand-raised remedial jobs are picked up (26 Nov 2026):** many works jobs were raised by hand as "REM0196 <site>" (not from the test's remedials), so cases sat at "Order received — book works". `findManualWorksJob` (reconcile step 2b) links a job at the same store, made on/after the test job, not elec/EM/PAT/pump/cancelled, not an EM light-failure job, whose ref carries the case's order number or starts "REM###" (the order on the case is often the Concerto number, not the REM). A finished one → cert_update. A duplicate unrun test job is swapped for the finished one. **Ordered + works booked rows now have 📄 Cert · ⬆ Upload · ✓ Sign off** (upload asks "test certificate or updated after remedials"; sign-off there counts as the updated cert).
- **✍️ Signed-off marker (27 Nov 2026):** every status cell on eicr-tracker.html (all tabs + the Concerto year view) shows a green "✍️ Certificate signed off dd/mm/yy · <name>" and/or "✍️ Updated cert signed off …" badge from the case's `cert_signed_*` / `cert_updated_*` (`signedBadge`). A closed case's sign-off shows only in the year view on its "Done & invoiced" row (`lastClosed` now carries `certSigned`/`certUpdated`), so an old cycle never marks a site that's due again.
- **📂 Install Records Required (27 Nov 2026, Jamie):** a new site needs its INSTALLATION certificates, not a 5-year test date. Tracker "Book a test" rows have **📂 Install records** (confirm) → POST `/compliance/installrec-flag?scheme=coop {code,on}` (edit level); map `{code:{at,by}}` in app_config `compliance:installrec:coop:<tid>` (GET `/compliance/installrec-flags`, readable by all incl. clients). Marked sites leave "Book a test" for a "📂 Install records required" section (↩ Clear), lose the overdue alert, and the Due cell reads "📂 Install Records Required" (eicr.js `installRecMap` → row `installRec`). eicr-portal.html shows the same words in the 5-Year cell with a neutral status (a 🚩 flag still wins); set/cleared from the tracker only.
- **Flag check after upload (26 Nov 2026):** every ⬆ Upload on eicr-tracker.html (any tab — they all use `uploadCert`), once filed, reads `/compliance/unsat-flags?scheme=coop`; if the site's 5-year date is flagged (🚩 unsat / quoted / ordered) a pop-up says so and offers **Remove flag** → POST `/compliance/unsat-flag {code,on:false}` (date goes back to its normal colour). Cancel keeps the flag. `offerFlagRemoval`.
- **📝 Paste text (25 Nov 2026):** header button on eicr-tracker.html → a modal of standard certificate lines, each with 📋 Copy; ⠿ drag to reorder; ✏️ Edit lines (edit · ↑ ↓ · ✕) + add a line. Per user in `/prefs` `eicrPasteLines` (+ localStorage mirror); seeded with Jamie's four lines. Front-end only.
- Test `node --no-warnings worker/tools/test-eicr.mjs` (55). portal-config `?v=51`, SW `mostlane-v155`.
- **TODO/next (stage 2):** push alerts for red items; retire five-year-remedials.html once trusted; sla.js
  `maybeOpenFiveYearRemedial` still writes the old register (harmless).

## Southern Co-op CLIENT COMPLIANCE PACK (compliance-pack.html + lib/compliancepack.js — 25 Nov 2026)
Hand-over pack of the LATEST certificate per store per type for the client. eicr-portal 🛠 Tools → "📦 Client
compliance pack" (download+ access). **GET /compliance/export?scheme=coop** (download|edit level, coop only) →
every ACTIVE store + its folder plan + 2-day signed links; selection in pure `lib/compliancepack.js
buildPackPlan` (test `node --no-warnings worker/tools/test-compliance-pack.mjs`, 25). Layout:
`<Cobra|ELS|ELS Private|Retail|Uncategorised>/<code> - <name>/<5 Year electrical Test|PAT|EM Lighting|Pump|
Forecourt 12 monthly|PV|EV>/<file>` + `Compliance tracker.xlsx` (Summary · Tracker · Missing & overdue · Files
in pack). Latest = all PINNED files, else newest by doc_date (upload date if undated) — NB the chart's 📄 uses
newest UPLOAD, so the two can differ for a back-filled older cert. 5yr/PAT/EM always required; Pump/PV need a due
date or a file; **the chart stores forecourt AND EV in one `ev` type** — split by filename (PET_/petrol/forecourt/
pfs/fuel → Forecourt, ev/charg → EV, else PFS-named store → Forecourt); Forecourt required for any PFS-named store
(the store's `ev` due date is its forecourt due). Status Present / Overdue (in pack but next due passed) / Missing
/ Not required. The page writes straight to a folder on the PC (File System Access API — **Chrome/Edge desktop
only**), 4 download lanes, re-runnable: skips same-size files, optional prune of older files in type folders.
**Current / linked / in-pack (25 Nov 2026):** the pack now uses the SAME "current" rule as the 🗂 Documents
modal (all PINNED files of a type, else the newest UPLOAD) — what the office sees as current is what's handed over.
Modal per doc: **Make current** (POST /compliance/file-update `{id,makeCurrent:1}` — that file alone), **🔗 Link**
(the `pinned` toggle — 2+ current together, e.g. unsatisfactory EICR + the EIC/Minor Works for the remedials; the
tracker reads "Present (2 linked)"), **📦 In pack** (new `compliance_files.in_pack`, `{inPack}`; current docs are
always in) — extras go in their type folder, "Other" docs in an **Other documents** folder. Upload modal gained
"🔗 This completes the current certificate" (sends `link=1`: pins the current one(s) + the new file, NO bump) and
"📦 Include in pack"; five-year-remedials' "Upload updated cert" sends link=1. **A bumped (new current) upload — and
fileCertificatePdf with bump — now UNPINS the type's old linked set** (`unpinOthers`), else an old pinned pair stayed
current for ever and hid every later cert. Test `node --no-warnings worker/tools/test-compliance-links.mjs` (14).

**Per-site 📦 + client login (25 Nov 2026, Jamie: "a download for each site… the same for anyone who has access — I'll be giving my client access; setting files / viewing all of a site's files is internal").** Each live chart row on eicr-portal.html has a **📦** (shown to EVERY viewer, client included) → `compliance-site-pack.js` `MLSitePack.download(code, authFetch)`: GET **/compliance/export?scheme=coop&code=** (single store — allowed at VIEW+, the whole-estate export still needs download/edit; 404 for a store not on the live chart) → fetches the signed files (3 lanes) → a STORED zip built in the browser: `<code> - <name>/<type folder>/<file>` (empty folders for missing required types, extras in their folder / "Other documents") + `<code> - <name>/Compliance tracker.xlsx` (one-store sheet via ml-xlsx.js). Works on phones (blob download, no File System Access API). **Internal-only:** 🗂 Documents (all versions, Make current / Link / In pack) + 📎 upload show ONLY for edit level; server **GET /compliance/files** for anyone below edit returns just the CURRENT docs per type + `in_pack` ones ("Other" docs only when in_pack), `internal:false`; **/compliance/site-files** refuses a client login (it lists every version across schemes). Concerto PPM tool hidden below edit. **Southern Co-op client org `coop`** (complianceaccess ORG_SCHEME `coop:"coop"` → download on coop, none elsewhere): Users Admin client-org option "The Southern Co-op (compliance chart)" (use the *Compliance chart only* role — there's no Co-op jobs portal); login + View As land on eicr-portal.html; the portal-config client wall allows eicr-portal.html + compliance-pack.html; eicr-portal shows a Log out instead of Back for a client. NB the 🚩 unsatisfactory flags are visible to the client (read-only). portal-config `?v=50`, SW `mostlane-v154`. Tests in `test-compliance-links.mjs` (22).
**"Updated since your last download" (3 Dec 2026):** a client login's eicr-portal.html shows a 🆕 Updated badge on any store whose pack changed since that ORGANISATION last downloaded it (a site 📦 pack or a single cert ⬇), a blue ● on the changed date cell, a "Not yet downloaded" tag where the org never downloaded the store, a banner + "Show only updated" toggle; it refreshes ~2 s after a download. **GET /compliance/client-updates?scheme=** (a client = own org; staff need FullAccess|Compliance + `?org=`) compares per type the newest upload / `compliance_stores.pack_changed` stamp (new column, JSON {type: iso}, set by `markPackChanged` on file delete, Make current, pin/in-pack/type changes) against the org's latest pack_download/file_download in client_activity (View As rows excluded). Staff never see the badges.
**Client tool switches (25 Nov 2026, Jamie: "I don't want them to have the whole-estate pack… set what tools they have"):** `profile.clientTools` per client login, set in Users Admin (client section → "Compliance chart tools" tick-list). `complianceaccess.js CLIENT_TOOLS` + `resolveClientTools(profile)` (null for staff) — defaults ON: viewCerts, sitePack, summary, search; OFF: wholePack, export, closedSites, flags, **extras** (in-pack documents — off = a client sees and downloads ONLY the current docs per type, a linked set included; /files + /export strip extras). users-admin.html keeps a copy of the list (keep in step). **Server enforces** (compliance.js `toolOff`): /export whole-estate (wholePack) and ?code= (sitePack) 403, /files + /file-url (viewCerts) 403, /unsat-flags returns `{codes:{}}` (flags), /stores drops closed stores (closedSites) and returns `clientTools`; eicr-portal.html `applyClientTools()`/`tool(k)` hides the matching buttons, 📄 links and 📦. Export/summary/search are client-side only (the data is on screen anyway). Comments were already staff-only (canComment). A client never edits. Tests now 34.

## Sump Pump Monthly Maintenance (routes/pump.js + lib/pumppdf.js + pump-form.js + pump-review.html — Sep 2026)
A per-store maintenance form ported from Jamie's Jotform ("Sump Pump Monthly
Maintenance", form 252242531697055 — read via the **Jotform connector**, which the
network otherwise blocks). Modelled EXACTLY on the EM/PAT cert flow: engineer fills
it on the job → submits → office review → **Mostlane-branded PDF filed to the site**.
- **Job type:** add-job.html **🚰 Pump Maintenance** tick + a **store picker**
  (loads `/pump/stores`) → `job.pumpMaintenance` + `job.pumpStore` (threaded through
  createOrUpdateJobFromPayload + patchJob + the revisit clone in sla.js). Ticking it
  sends requiresRA/Sig/Photo/Note=false (the record is the completion); the RA lock
  is off. `completionMissing` returns [] for pump jobs (like EM/PAT) — the job
  **auto-completes server-side** via `pump.js maybeCompletePumpJob` when the record is
  submitted or finalised (top-level status + every engineer's engStatus slice).
- **Six stores, seeded from the Jotform** in app_config `pump:config:<tid>` (self-
  seeds on first `/pump/config` read; editable via POST /pump/config, office-gated):
  **Binfield, Wickham, Eastbourne, Shanklin, Wimbledon, Newport ELS**. Each store
  carries its own **location & method instructions** (verbatim) + its own **checklist**.
  Three checklists: **general** (13 items — Eastbourne/Shanklin/Wimbledon/Newport ELS),
  **Binfield** (14, adds "Control panel or alarm system functioning"), **Wickham** (18,
  adds the ditch + CCTV items). Each check is **Yes / No / N/A** with a shared
  "details of any check answered No" box.
- **Required safety pre-check (Jamie's rule):** every store's form opens with TWO
  mandatory confirmations that must BOTH be Yes before submit — (1) area made safe and
  **barriered off** to prevent injury (someone falling into the open hatch/sump), and
  (2) **staff have been notified** the works are being carried out. Stored in
  `config.safety`; validated client + implied by the checklist gate.
- **Photos AND video** upload straight to the record (**POST /pump/media** multipart,
  kind photo|video → R2 JOB_FILES `pump/<tid>/<recordId>/…`; **GET /pump/media** signed
  inline stream, PUBLIC_ROUTES; photo cap 12 MB, **video cap 95 MB** — under the
  Workers ~100 MB body limit, keep clips short). **POST /pump/media-delete**.
- **Two drawn signatures** (engineer + store DM, both required — matches the Jotform)
  + names + date + the declaration tick. Stored as data-URL JPEGs in the record.
- **Table `pump_records`** (self-migrating; status draft|review|final, data JSON).
  Endpoints (`/pump/*`, office = FullAccess|SLAAdmin|Compliance; engineer owns their
  job's record): GET /config, POST /config, GET /stores, GET /for-job?jobId=&store=
  (load or seed), POST /save, POST /submit, POST /media(+/media-delete), GET /one,
  GET /review (queue), GET /list?store=, GET /pdf?id=, POST /finalise (draw PDF →
  R2 `pump/<tid>/<id>/record.pdf` + file to the store's site Documents under a
  "Pump Maintenance" area when the store has a `siteCode`), POST /upload (replacement),
  POST /reopen, POST /delete.
- **lib/pumppdf.js** `buildPumpPdf(record, meta{logo,engSig,dmSig})` — the same soft-UI
  house style as certpdf: navy header + logo + store name + status pill, instructions
  card, safety card, paginated Yes/No/N-A checklist (green/red/grey dots), details-of-No,
  declaration + the two signatures. Vector-drawn on lib/pdf.js.
- **Front-end:** shared **pump-form.js** (`window.MLPump.mount(el,{jobId,store,mode:
  engineer|office|view,api,token,patchComplete,onComplete})`) — instructions + safety +
  checklist + photo/video + signature pads + autosave + engineer "Complete & submit"
  (validates everything). Mounted in **engineer-job.html** (pump branch, slim status
  set Travelling/In Progress), **job-view.html** (read-only "🚰 Pump maintenance record"
  card + PDF), and **pump-review.html** (office queue → edit in office mode → 🏁 Finalise
  & file / ⬆ upload replacement / 🗑 delete; deep-links `?open=<id>`). Entry point:
  **🚰 Pump review** button on sla-main.html (office roles). Submit pushes the office
  review queue (`sendToPermission`); finalise pushes the engineer. _headers no-cache on
  pump-review.html + pump-form.js.
- **Stores linked to portal sites + Add-Job AUTO-FILL (Sep 2026):** each store carries
  `siteCode`+`client`+`address`+`postcode` in the config. Five are linked (Binfield
  0382, Wickham 0066, Shanklin 0125, Wimbledon 0404, Newport ELS 0682 — all Co-op
  retail/els); **Eastbourne is left unlinked** (3 possible retail stores — awaiting
  Jamie's pick). On add-job.html, ticking 🚰 Pump Maintenance + picking a store
  **auto-fills the whole job**: selects the Site type + Site dropdowns (via the store's
  client→label + siteCode; falls back to the hidden site fields when unlinked), sets the
  **description**, and names the job **"{Site} Pump Test {Mon}{YY}"** (e.g. "Binfield,
  Forest Road Pump Test Sep26"). `/pump/stores` returns the link fields; the five
  specialist job-type blocks (Firestopping · Electrical test · Pump Maintenance ·
  Standby/fallback · Compliance test type) are wrapped in a collapsed
  **🧰 Specialist job type** `<details>` to keep the form clean.
- **Finalise files to the compliance chart's PUMP section (Sep 2026):** finalise calls
  **`fileCertificatePdf(scheme:"coop", type:"pump", code:<siteCode>, bump:true)`** so the
  PDF lands as the site's **current pump document** (and surfaces in Site Documents via
  the /sla/site/docs compliance injection). The **coop `pump` compliance type is MONTHLY**
  (`SCHEME_DEFAULTS.coop.pump = {months:1, amberDays:14, redDays:7}`) so it flags
  correctly and each finalise rolls the due date **+1 month** (bumpDue keys off `months`).
  Unlinked stores (Eastbourne) skip compliance filing — the PDF still lives on the record
  + review page. The review page **prompts "Do you want to download the PDF?"** right
  after finalise. **TODO/next:** confirm which Eastbourne store (link it); Help guide.

## Job re-visits (sla.js `/sla/jobs/{id}/revisit` + `/visits` + job-view.html — Sep 2026)
Re-attending a finished job is a NEW linked job, never a re-open of the old one
(re-opening a completed job in place breaks the engineer completion gate). Office
/admin **🔁 Re-visit** button on a Complete/Closed job (job-view header) → modal
(date · time · hours) → **POST /sla/jobs/{id}/revisit** clones it at the same site
(same engineer + requirements + job type) with a FRESH id, so signature/RA/photos/
history start fresh, but the original visit's FILES + evidence (photos, signature,
notes, RA, audit/remedial photos) are COPIED across + re-pathed to the new id so the
re-visit is a full continuation. An optional **re-visit note** (the
snag) becomes the PRIMARY description with the original kept below (`revisitNote` →
composed server-side); no note = original description as-is. Links: `revisitOf` (parent id) +
`visitGroupId` (the ROOT job id shared by the whole chain), threaded through
createOrUpdateJobFromPayload + patchJob. **GET /sla/jobs/{id}/visits** returns the
whole group; job-view "🔁 Visits" card lists every visit (status · date · open) with
each visit's individual cost (/costing/job-full-cost per job) + a combined total
(shown once ≥2 visits; costs admin-only). NB job-view still loads via the legacy
mostlane-sla host, so the new endpoints are called on MOSTLANE_API (mApi helper).
**Multi-visit badge (Sep 2026):** every job in a chain carries **`job.visitCount`**
(the group size, re-stamped on all members whenever a re-visit is created — threaded
through createOrUpdateJobFromPayload + patchJob). When `>1` a small **🔁N** pill shows
on the SLA board (sla-main.html row + mobile card, `.visit-tag`, next to `groupTag`),
the scheduler **day-view block** (`.day-job-ref`) and **week-view chip** — so a job with
multiple visits is obvious at a glance; open it and the "🔁 Visits" card lists/opens
them all.

## Electrical test → remedials → one-tap works job (sla.js + remedials-form.js — Sep 2026)
An **electrical-test job** (add-job.html **⚡ Electrical test** tick → `job.elecTest`;
sends requiresRA/Sig/Photo/Note=false) lets the engineer record a **remedial-works
list** on the job: `job.remedials = [{id, code (C1/C2/C3/FI/""), description,
minutes, materialCost, photos:[R2 keys]}]`. **Ticking ⚡ Electrical test on add-job.html
auto-fills the standard EICR description (Oct 2026)** — `applyElecTest()`: `'Carry out EICR.
Import "<siteCode> <siteName>" from EasyCert Cloud. If certificate is not there, create a new
one and use certificate name and number "<siteCode> <siteName>"'` + 3 bullets (remedials with
photos / export cert to EasyCert Cloud / set complete); the `<siteCode> <siteName>` label is
dynamic, re-filled on site change, and respects a manual edit or a `?desc=` prefill
(`elecAutoDesc`). It also defaults `reqPhoto`+`reqNote` OFF (elec-aware `applyReqDefaults`;
RA/sig untouched — all four are forced false server-side anyway) and the release to
`dayBefore` (5pm the evening before; `relTouched`/`elecSetRelease` guard a manual choice, and
unticking reverts photo/note + release). HTML-only, no `?v=` bump. Threaded through
`createOrUpdateJobFromPayload` + `patchJob` (`normRemedials` preserves photos by id);
GET job returns `remedials` with `photoUrls` via `decorateRemedials`. Completion is
**relaxed** (`completionMissing`/engineer-job `outcomeMissing` return [] for elecTest
— a clean test has no remedials). Photos: **POST /sla/jobs/{id}/remedial-photo**
(multipart file+thumb+itemId → R2 `jobs/<id>/remedial/<itemId>/…`, returns the key)
+ **DELETE /sla/jobs/{id}/remedial-photo?key=**. **One-tap works job:** **POST
/sla/jobs/{id}/create-works-job** (FullAccess|SLAAdmin) builds a NEW UNASSIGNED
**site-audit** job at the same site — each remedial → an audit item (`text` =
`[code] description`, the engineer's photos COPIED into `jobs/<newId>/audit/<item>/…`
as the item's refPhotos), **duration + material cost NOT carried** (pricing stays off
the works job). **Gates suited to an audit job (Sep 2026):** `requiresRA:true` (the
engineer IS prompted for the RA before starting — electrical remedials), but
`requiresSignature/Photo/Note:false` — completion is the CHECKLIST (each item
photographed), NOT a separate signature/note/After-photo. `completionMissing`
short-circuits to `auditMissing` on BOTH client + server, so the audit checklist is
the only completion gate. The site name is **resolved from the store code**
(`resolveSiteMeta`) so the job never reads "0657 - 0657" off an empty siteName, and
the reference defaults to the source ref. (An audit job's RA lock DIMS the status grid
until the RA is done — so a stuck RA looks like "no status boxes".) **RA work-area photo
on audit/cert/firestop/elec jobs (Sep 2026 — the real "photo upload unclickable" bug):**
the RA modal's photo button always does `$("fileInput").click()`, but `#fileInput` AND
its `change→uploadPhotos` handler were only rendered/wired inside the STANDARD-job branch
(`if(!fs&&!au&&!cert&&!elec)`), so on an audit/remedial job the button hit a NULL element
and did nothing — the RA could never be finished. Fixed: `#fileInput` is now rendered
unconditionally and its change handler wired for every job type (`uploadPhotos` no-ops
safely when there's no `#photos` grid). This, not the `shrinkImage` hang, was the remedial
RA blocker. **Which remedials to include is a PICKER (Sep 2026):** "Create works
job" opens a modal listing every remedial with a checkbox — **C1/C2/FI pre-ticked,
C3 + un-coded off but addable**; the chosen ids go up as **`itemIds`** on the POST
(absent = all). Idempotent (`job.remedialsWorksJobId` links both ways;
`fromRemedialsOf` on the new job). Front-end: shared **remedials-form.js** (`?v=2`,
`window.MLRemedials.mount(el,{jobId,mode:engineer|office,api,token,job,canManage})`)
— engineer mode = add/edit/remove items (code · description · duration(min) · material
£ · camera photos, autosaves via PATCH {remedials}); office mode = clean table +
totals + **"➕ Create works job"** button. Mounted in engineer-job.html (elecTest →
`remedialHost`, status set **Travelling · In Progress · On Hold · Complete** — On Hold
added Oct 2026 so a part-done test can be parked; see the EM-remedials "On Hold on the
works job" note) + job-view.html (office `remedialCard`). The one-tap works job built
from the remedials is a **site-audit job** and carries the same On Hold option. NB the
electrical engineer must be ADDED to the portal (Users Admin) before he can be assigned
these jobs.
- **Elec-test remedials → the 5-Year Remedials pipeline (14 Sep 2026, Jamie: "should
  come up in Certificates to review… and under 5-Year Remedials as To Review, and the
  whole quote/order/create-job process from here").** Every ⚡ electrical test is treated
  as a 5-year EICR. When such a job is COMPLETED with remedials, sla.js
  `maybeOpenFiveYearRemedial` (both patch paths, ctx.waitUntil) dynamic-imports
  `certs.upsertFiveYearFromJob` → opens/refreshes a `five_year_remedials` **case**
  `JOB-<jobId>` at a NEW first stage **`to_review`** (FYR_STAGES = to_review → quoted →
  ordered → in_works → done → invoiced), storing the remedial lines (code/desc/minutes/
  materialCost/photos) + `data.{source:"job",jobId,worksJobId}`; idempotent, NEVER resets
  an advanced stage. On first open it pushes FullAccess/SLAAdmin/Compliance (office-only)
  a `fyr-review:<id>` alert. The photo-upload hang that lost Daniel Walker's remedial
  photos was fixed first (see remedials-form shrink note). **Where it surfaces:**
  (a) **Certificates to review** — `/certs/status` now adds `type:"elec"` items for
  completed elecTest jobs with remedials (status `review` until a works job exists, then
  `final`); the home hub card + cert-status.html count them (⚡, "Remedials to review",
  row → five-year-remedials.html). (b) **five-year-remedials.html** — a **To review**
  chip/summary + stage; job cases show a "⚡ from test" tag, photo counts, the remedial
  list open, **📋 Quote text** (GET `/certs/five-year/quote-text?id=` → client quote body,
  copied to clipboard), a stage dropdown, **🛠 Create works job** (POST
  `/certs/five-year/create-works {id}` → reuses the EXPORTED `sla.createWorksJobFromRemedials`
  to build the unassigned audit works job, links `worksJobId`, moves the case to
  `in_works`), and Test-job / Works-job / Open-site links. The board GET **self-heals**
  (silently upserts a case for any completed elec test missing one — covers jobs finished
  before the hook). When the audit works job COMPLETES, sla.js `maybeOpenFiveYearRemedial`
  branch (b) → `certs.fiveYearWorksCompleted` advances the case to **done**. New exports:
  sla.js `getJob`, `createWorksJobFromRemedials`; certs.js `upsertFiveYearFromJob`,
  `fiveYearWorksCompleted`. `remedials-form.js?v=6`, `cert-form.js?v=23`,
  `firestop-form.js?v=3`, SW `mostlane-v125`.
- **five-year-remedials.html is now the "5-Year electrical tests" SCHEDULE (14 Sep 2026,
  Jamie: "a full schedule of all 5-year tests completed this year — portal or Workever
  archive — settable stage, filterable; create the works job from the remedials; send the
  remedials as a quote showing the time & costs, filter C1/C2/FI or include C3").** **GET
  /certs/five-year/schedule?year=** (`fiveYearSchedule`, office) returns one row per
  completed test in the year: **portal** elecTest jobs finished that year (completion day
  from statusHistory) + the **Workever archive** (sla_jobs_archive 5-year/EICR keyword,
  finished, Chapplins excluded — noisy, best-effort) + any Concerto-imported case dated
  that year; each enriched with its remedials case (stage/lines/order). Stages
  `FYR_STAGES = tested → to_review → quoted → ordered → in_works → done → invoiced`.
  **POST /certs/five-year/stage {id,stage,meta}** now UPSERTS a stage-only row when the
  id isn't an existing case (so a satisfactory/archive test can hold a stage). The page:
  a **year selector**, per-stage **filter chips** with counts, a stage `<select>` per row,
  source tags (⚡ portal / 🗄 Workever), remedial lines showing **time + £ per item**,
  **📋 Quote** → a clean in-page modal (no `<br>` — real list; an **"Include C3"
  tickbox**, default C1/C2/FI + uncoded only; per-item time·£; **📋 Copy** to clipboard),
  and **🛠 Create works job** (portal remedials rows). The board self-heals cases; the old
  MLUI.confirm quote (which showed literal `<br>`) is gone. **TODO/next:** fold £ into job
  costing; match late client orders; a Help guide.
- **five-year-remedials.html RE-SCOPED to the FULL YEAR EICR SCHEDULE (14 Sep 2026, Jamie:
  "the full EICR schedule Jan 26 → Dec 26… look like the compliance page, thin lines, a
  traffic-light system of stages (filterable) with a dropdown at the end of the row to
  change status… check the 5-year document for each site and tell me the current status
  (out of date / unsatisfactory / in date but unsatisfactory / missing)… all areas of
  5-year synced — remedial orders the portal knows set the status originally, I'll manually
  update for orders going forward").** The page no longer reads `/certs/five-year/schedule`
  (that completed-this-year view + endpoints STAY for the "Certificates to review" flow and
  the eicr-portal amber "tested — cert to file" marker); it now reads **GET
  /concerto/schedule?type=fiveYear&status=all** (routes/concerto.js) — the **Concerto PPM
  5-year list** (Jamie's official list), one row per site, each already carrying the derived
  pipeline **case** (`deriveCase` reads the elec-test job, the certificate, the compliance
  check + any client order — so "remedial orders set the status originally" for free) plus
  reconcile flags + cert history. Rows are filtered to the selected YEAR **client-side** by
  `nextDate` year OR the tested-step date's year (Concerto rolls the date forward after a
  test, so a completed-this-year site still shows). Presented as a **thin compliance-style
  table** (sticky store column, horizontal scroll) with: **Certificate status** column (the
  new server-computed **`docStatus`** — In date / No cert filed yet / In date but
  unsatisfactory / Out of date / Out of date + unsatisfactory / Missing, traffic-lit),
  **Next due**, **Tested by**, a traffic-light **Stage**, and a per-row **status dropdown**.
  - **12-stage single-status set** (Jamie's, replacing the 7-stage FYR_STAGES *for this
    page only*): **`FY_STAGES`** in concerto.js (exported) = needs_booking · scheduled ·
    awaiting_review · complete_satisfactory · remedials_required · remedials_to_quote ·
    remedials_quoted · orders_received · remedials_scheduled · remedials_complete ·
    certificate_updated · invoiced, each with a red/amber/green `light`. It is a SINGLE
    status, NOT the CASE_STEPS checklist — **`fyStage12Auto(caseView)`** (exported) collapses
    the checklist steps + outcome + works-job-scheduled into ONE of the 12. The concerto-ppm
    5-Year tab keeps the full CASE_STEPS checklist; both read the same case, so they agree.
  - **Manual override**: `concerto_cases.stage12` (+ `stage12_at`/`stage12_by`, self-migrating).
    Blank = the derived `fyStage12Auto` shows; a set value WINS until cleared (mirrors the
    `outcome`/`engineer` override precedent — Jamie's "I'll manually update going forward").
    `deriveCase` returns `stage12`/`stage12Auto`/`stage12Source`; **POST /concerto/case
    {ppmId, stage12}** sets it (logged), clears with `""`, and sets the checklist `outcome`
    coherently (any remedials_* stage ⇒ unsatisfactory; complete_satisfactory ⇒ satisfactory)
    so the pipeline page stays consistent. `stats.pipeline.byStage12` + `stages12` feed the
    filter chips; buildSchedule adds `docStatus` per pipeline row.
  - **Editable Mostlane due date per row (5 Nov 2026, Jamie: "edit the site information if
    needed" → he picked just the due date):** the "Mostlane due" cell carries an inline ✏️
    (shown when the row has a store code) → a `<input type="date">` + Save/✕ (`editDue`/
    `saveDue` in five-year-remedials.html). Save POSTs the EXISTING **/compliance/store?scheme=coop**
    `{code:<storeCode>, due:{fiveYear:<date>}}` — it MERGES/UPSERTS the coop compliance_stores
    fiveYear due (creates the store row if missing), so the edit changes exactly what the chart
    shows (`chartDue`) AND keeps the compliance chart (eicr-portal.html) in step — one source of
    truth. An empty value clears it. The schedule LIST still comes from the Concerto Excel
    (concerto_ppm), so a correction to the due date is never wiped by the next upload (it lives on
    compliance_stores, not the imported rows). After a save the page calls `load()` so the
    certificate-status pill + stage re-derive from the new due. Needs compliance EDIT access
    (FullAccess always; an SLAAdmin-only viewer without it gets a clear 403 message). HTML-only —
    no worker change, no `?v=`/SW bump (network-first + already in `_headers`).
  - Filter chips per stage (traffic-lit, counts) + 🚩-flagged toggle + search; each row
    expands to the read-only step strip + outcome + links (test job / ➕ raise test job /
    works job / certificate / compliance check / client orders / site folder / full case on
    concerto-ppm) + log. Test: `node --no-warnings worker/tools/test-concerto.mjs` (the
    "12-stage single status + document status" block). **TODO/next:** fold remedial £ into
    job costing; a Help guide for the schedule.
  - **Mobile tile + sidebar + sort + urgency colour + both due dates + friendly dates
    (14 Sep 2026):** main.html gained a **⚡ 5-Year EICR tile** (id `FiveYear`, MAP
    `["Compliance","SLAAdmin"]`) + a portal-config sidebar item "5-Year EICR" (same perms;
    portal-config bumped `?v=37`, SW `mostlane-v126`). The stage traffic-light is no longer
    a blanket red for "needs booking" — `stageLight(r)` colours the pre-test stages by when
    our cert runs out (the Mostlane/compliance `chartDue`): out of date / no cert → red,
    within 60 days → amber, else green; a booked job → green; remedial stages keep their own
    lights. Summary tiles: Needs booking NEUTRAL + separate amber "Due within 60 days" + red
    "Out of date / no cert". The Certificate-status pill is **clickable** (📄 open →
    /compliance/file-url). Due column split into **Concerto due** + **Mostlane due** (with a
    runs-out hint). **Sort dropdown** (localStorage `mlFyrSort`): Store number (Concerto
    order, default) / Next due / Stage / Certificate status / Site name. Dates render
    "11th Dec 26" (`fmtD`).
  - **5-year test AUDIT (14 Sep 2026, Jamie: "tests with no matching Concerto item —
    highlight + list; and duplicates where we re-test a site done a year or two ago"):**
    **GET /concerto/audit?year=YYYY** (concerto.js `fiveYearAudit`, office) reads the same
    test evidence as the schedule (`historyIndex`: filed 5-year cert / finished elecTest job
    / Workever archive) and returns two lists for the year: **`offList`** = a 5-year test
    carried out that year for a store NOT on the Concerto fiveYear list (`concerto_ppm`
    store set), and **`earlyRetest`** = a test that year whose PREVIOUS genuine test (>180
    days earlier, to skip the same visit's cert+job pair) was **< 4 years** before — re-tested
    with over a year of the 5-year cert still to run (`gapMonths`). five-year-remedials.html
    shows them as two highlighted cards above the table (red "⚠ Tested in YEAR but NOT on the
    Concerto list", amber "🔁 Re-tested early — last EICR still in date"), each row linking
    the test job / certificate / site; `loadAudit` re-fetches on year change. Covered by
    test-concerto.mjs ("5-year test audit" block). dist rebuilt.
  - **Inactive sites tab (14 Sep 2026):** buildSchedule now sets **`row.inactive`** =
    `!!(store && store.closed)` (chartStores' `closed` = `sites.active===0` or a
    "closed" name/due) + `stats.inactive`. five-year-remedials.html has two view tabs
    above the tiles — **⚡ Schedule** (default; EXCLUDES inactive sites, so a closed
    store never sits red "needs booking") and **🚫 Inactive sites (N)** (every closed
    site Concerto still lists, ignoring the year filter). An inactive row carries a
    grey "🚫 Inactive" pill in the store cell; the audit cards are hidden in the
    inactive view. Front-end tab state `VIEW` ("active"|"inactive"); no `?v=` bump.
  - **"Archive only" marking + compliance-style table (14 Oct 2026, Jamie: "jobs
    that are not in the portal and are archived should be marked… make it more a
    table like the compliance ones, it all blurs into one").** Two front-end-only
    changes to five-year-remedials.html (no worker change — the rows already carry
    `job`/`lastDone`/`myVisits`): (1) **`testSrc(r)`/`isArchiveOnly(r)`** — a site whose
    most-recent 5-year test lives ONLY in the imported Workever archive (no live
    portal `job`, and `lastDone.source==="archive"` rather than `cert`/`job`; on the
    My-schedule tab it reads `myVisits` = all archive, no `source:"live"`) gets a grey
    **🗄 Archive only** pill in the store cell, a summary tile, and a **🗄 Archive only**
    filter chip (FILTER==="archive" in `visible()`). A filed certificate (`cert`) or a
    live job counts as "in the portal" and is NOT marked. (2) **The table now looks
    like the compliance chart** (`eicr-portal.html`): a solid **navy sticky header
    band** (`thead th{background:var(--brand)}`, was pale grey uppercase),
    **zebra striping by DATA row** via a `.zeb` class added in `rowHtml(r,i)` on odd
    rows — NOT `nth-child`, because the full-width `<tr class="detail">` expansion rows
    would throw the stripe off — and a right-hand divider on the sticky store column.
    Hover rules target `> td` (incl. `td.store`) after the zebra rules so hover wins.
    Verified headless (scratchpad `fyr.cjs`): 4 mock rows (portal job / archive-only /
    filed cert / needs-booking) → exactly ONE 🗄 pill on the archive-only store, zebra
    on alternate rows, navy header, the chip isolates the archive row, 0 JS errors.
  - **Mobile declutter — compliance-chart layout (5 Nov 2026, Jamie: "looks awful on
    mobile and nothing like the compliance charts").** The top was a wall of controls
    before the table (intro paragraph · 5 view tabs wrapping 3 lines · 6 summary tiles ·
    2 audit cards · search · sort · flagged · Timeline · 10 stage chips). Now (front-end
    only, no worker change): the intro folds into a small **`<details class="aboutbox">`**
    ("ℹ️ About this schedule ▸"); the **view tabs are ONE horizontal scroll row** on phones
    (`@media(max-width:760px)` `flex-wrap:nowrap;overflow-x:auto`); and the summary tiles
    (`#sumrow`), audit cards (`#audit`), sort/flagged/Timeline/import (`.subtoolbar`) and the
    stage chips (`#chips`) all move INTO one collapsible **`#filtersWrap`** toggled by a
    **"▸ Filters & summary"** button (`#filtersToggle`) in the tight search toolbar —
    **collapsed by default on phones** (`FILTERS_OPEN`, remembered in localStorage
    `mlFyrFiltersOpen`, defaults open ≥760px). So the table sits right under the search bar,
    like eicr-portal. All element ids are unchanged (sumrow/audit/sortSel/fFlag/tlToggle/
    impJobs/chips/tbl) so every render path is untouched; `render()` sets `#filtersWrap`
    display from `FILTERS_OPEN` (always hidden on the remq/certq queue views) and calls
    **`updateFiltersBadge()`** → a "· <stage> · 🚩 Flagged · <engineer>" badge on the toggle
    so an active filter is visible while folded. `#timeline` + the table stay OUTSIDE the
    collapse. Verified headless at 390px (scratchpad `fyrmob.cjs`): filters collapsed by
    default, table top ~250px, toggle opens it, badge reflects a set stage filter, 0 errors.
    HTML-only — no `?v=`/SW bump (network-first + already in `_headers`).
  - **"👷 Engineer diary" button (14 Oct 2026, Jamie: "a button to view all the EICRs
    assigned to Daniel Walker with dates, day by day… so none will be missed; as jobs
    are added they add to the list").** A header button on five-year-remedials.html
    opens a modal (`#engBack`, reuses the `.mback`/`.mcard` pattern) showing every
    EICR / 5-year test assigned to ONE engineer, grouped by DAY (newest first).
    Front-end only (no worker change): on open it fetches `/concerto/my-schedule?year=all`
    fresh (so a newly-added job appears straight away), flattens every row's `myVisits`
    (live portal + Workever archive, each carrying its own `engineer` + `date`) into a
    per-visit list via `buildEngDiary`, and builds the engineer picker from the DISTINCT
    visit-level engineer tokens (`edTokens` splits a joined "Daniel Walker, Bob Smith"
    assignment on `,;/`, so a shared job counts for each name — matching is per-VISIT
    `v.engineer`, not the row's `engineers[]`, and is case-insensitive). The picker
    defaults to the engineer already filtered on the My-schedule tab (`ENG`) if set.
    `renderEngDiary` filters to the chosen engineer, groups by date desc, and shows a
    count strip ("N EICR visits across M sites · X complete · Y booked · Z outstanding")
    + per-day rows with a ⚡Portal/🗄Workever source tag, a status badge (✓ complete /
    📅 booked [future-dated, not done] / ● outstanding [past, not done — the ones that
    get missed]), the site + code + status, and open-job / site-folder links. State
    `ED_SEL`/`ED_VISITS`/`ED_ENGS`. Verified headless (scratchpad `engdiary.cjs`):
    "Daniel Walker (4)" correctly folds in a shared multi-eng job + a row whose visit
    engineer was Daniel though its `engineers[]` read "Dan Walker", badges + newest-first
    + no cross-engineer leak, 0 page errors. **TODO/next:** same per-engineer diary could
    cover EM/PAT/pump cert jobs, not just EICR.
  - **🔧 Remedials to complete + 📄 Certs to update (28 Oct 2026, Jamie).** Two tabs on
    five-year-remedials.html (`?view=remq|certq` deep-links), fed by **GET
    /concerto/remedial-queue** (merges the Concerto schedule + My schedule, ALL years, one
    row per store): **remq** = stage `orders_received` or `remedials_scheduled`; **certq** =
    `remedials_complete`. remq → **🔧 Create & assign** = **POST /concerto/create-works**
    `{ppmId, itemIds?|items?, engineers?, scheduledAt?, scheduledEnd?, durationMinutes?}`:
    a site-audit works job from the remedials on the ⚡ test job (C3 unticked by default) or,
    when there's no portal test job, from typed lines (`createWorksJobFromRemedials` gained
    `opts.items/synthetic/assignedEngineers/scheduledAt/fiveYearCase/existingId`; assignment
    push via reconcileRelease); linked on **`concerto_cases.works_job_id`** + `job.fromFiveYearCase`;
    idempotent; a CANCELLED works job counts as none. Existing jobs get **👷 Assign** (PATCH).
    When the works job completes the site moves to certq on its own and the office gets a push
    (sla.js maybeOpenFiveYearRemedial, tag `fyr-certq:`). certq → **⬆ Upload updated cert**
    (POST /compliance/file type fiveYear, NO bump — a remedial cert must not restart the
    5-year cycle) + sets `certificate_updated`, or **✓ Certificate updated** by hand.
    **Flaws fixed in the same pass:** (1) a MANUAL stage12 froze a site for good — now
    `fyStageEffective(manual, auto, worksStage)` moves a manual remedial-path pick FORWARD on
    real progress (works raised → scheduled → complete → cert filed), never backwards, never
    over a later manual pick or a non-remedial pick (invoiced/satisfactory); (2) the works job
    was only found via the test job's `remedialsWorksJobId`, so Concerto-staged/archive sites
    could never progress — now also `concerto_cases.works_job_id`; (3) My schedule's imported
    Concerto status overwrote remedial-path stages — it no longer touches a site on the
    remedial path; (4) the re-issued cert was only detected by its doc date (a no-date upload
    read as 1 Jan) — now a cert with no doc date counts by its upload day. Tests in
    test-concerto.mjs ("Remedials to complete" block).
  - **💬 Awaiting order tab + "elec order buried as EM" self-heal (9 Nov 2026, Jamie:
    "all remedial works not yet ordered in a section of their own — click them, copy the
    quote text, and when the order email arrives it's detected ready to assign as a site
    audit job").** A THIRD queue tab on five-year-remedials.html (`?view=toquote`) beside
    remq/certq: **GET /concerto/remedial-queue** now returns a **`toQuote`** bucket (cases
    at stage12 `remedials_to_quote` / `remedials_quoted` = we've found remedials and the
    quote is with the client, or ready to send, but NO order yet). Each row shows the
    remedials + a **📋 Copy quote** button (with an Include-C3 tick) via the page's own
    `copyQuoteQ()` (reads the queue row's `case.remedialLines`, not the schedule's ROWS).
    When the client's order email lands, the client-orders intake matches it → the case
    auto-advances to `orders_received` → it leaves "Awaiting order" and appears in
    "🔧 Remedials to complete" (→ Create & assign) with no manual step — the detection +
    assign flow Jamie asked for ALREADY existed; this just gives the pre-order stage its own
    visible home. HTML-only front-end + the one `toQuote` bucket; no `?v=`/SW bump.
    - **Root-cause fix — an electrical (R/REM) remedial order could be buried as "EM".**
      Before the 4-Nov "EM-only auto-link" build, the Concerto email intake hard-tagged an
      ELECTRICAL-test match as `matched_kind:"em"` and linked it to the completed TEST job
      (stamping the order value on it). Both surfaces that list orders EXCLUDE "em" — the
      Client Orders board (`em` without a cert reads as "done") AND the 5-year remedial
      queue (concerto.js `deriveCase` line ~669 drops `matched_kind:"em"` orders) — so the
      order was invisible and un-allocatable. Eight live Co-op EICR orders (R32986–R32993,
      4 Nov) were stuck this way, their finished test jobs polluted with a phantom order
      value (false costing profit). The inbound is ALREADY correct now (only an EM match
      with a cert auto-links; an elec match stays `matched`/`elec`). Added a **self-heal in
      GET /certs/orders**: any straggler (`matched_kind:"em"` + NO `matched_cert_id` +
      `matched_job_id` → an `elecTest` job) is corrected to `elec` on read, using the jobs
      already loaded for the board (no extra query, no-op once healed). The 8 + R32814 were
      also repaired in D1 by hand (elec/matched, test-job order stamps cleared); the two
      works jobs for **R32987 (Windsor, 0176) + R32986 (Staines, 0394) were created and
      assigned to Lionel Ponsonby for 10 Nov 2026** (08:00–10:00 / 10:00–12:00) directly in
      D1, mirroring `createWorksJobFromRemedials` output (single-engineer → no engStatus;
      refPhotos reference the existing test-job remedial photo keys since the connector
      can't copy R2 objects). A D1-inserted job gets NO assignment push — the engineer sees
      it in their list but no phone notification fires. **When hand-creating a works job,
      use `createOrUpdateJobFromPayload`'s field set (saveJob denormalises helpdesk_ref/
      description/priority/status/assigned_to/site_code/raised_at/target_at/scheduled_at/
      created_at/updated_at/closed_at alongside the `data` JSON — populate those columns too).**
  - **"📋 My schedule" tab (29 Sep 2026, Jamie: "a new page in the 5-year remedial
    area — my full schedule this year, current status of each site from
    compliance/remedials, with clear notes + a clear status on each, reflected
    everywhere"):** a THIRD view tab driven not by the Concerto PPM list but by the
    tests WE actually did/booked this year — **GET /concerto/my-schedule?year=**
    (`buildMySchedule`, office): one row per SITE that has a 5-year test this year,
    from **live ⚡ elecTest / 5-year jobs + the Workever `sla_jobs_archive`**
    (company-wide; `year=all` for every year). Each row carries the SAME
    `case` as buildSchedule (via `deriveCase`) so the **stage12 dropdown + notes are
    the shared `concerto_cases` store** — a site ON the Concerto list reuses its real
    ppm `id` (status set here shows on the ⚡ Schedule tab + eicr chart too); an
    OFF-list site (Chapplins, freshly-raised, archive-only) gets a synthetic
    **`MYS:<code>`** case that still persists in concerto_cases — **POST
    /concerto/case now accepts `MYS:<code>` ppmIds** (no concerto_ppm row needed).
    Rows also carry `engineers[]` (a toolbar **engineer filter**, shown only on this
    tab) + `myVisits[]` (the actual live/archive visits, listed in the row's ▸
    Details with a ⚡ Portal / 🗄 Workever source tag + open-job link). The stage is
    still pipeline-derived (only elecTest-flagged jobs auto-advance it — a completed
    5-year job with no elecTest flag shows in the visit list + docStatus but sits at
    "needs booking" until set by hand, same as the ⚡ Schedule tab). Front-end reuses
    rowHtml/detailHtml/remedialsBlock/setStage/saveNote unchanged; `load()` picks the
    endpoint by VIEW; no `?v=`/SW bump (HTML-only, network-first). Test cases in
    `test-concerto.mjs` ("My schedule" block). **TODO/next:** could augment the
    my-schedule case to count non-elecTest completed jobs toward "tested".
  - **Stuck red flag once a certificate is filed — FIXED (14 Sep 2026, Jamie:
    "the 5-year page is keeping items flagged when I have uploaded a certificate…
    example is Emsworth").** A `reconcileRow` "gap" (our chart due earlier than
    Concerto's planned next test) was raised as a red `case.autoFlag` "⛔ No
    certificate cover" WHENEVER the chart date was earlier than Concerto's — even
    when we hold an in-date certificate for years (Emsworth 0079: cert filed dated
    2025-06, chart rolled to 2030-06-19, Concerto's next test 2031-06-30 → the site
    is comfortably covered, but it stayed red). Now the gap is only a LIVE "no
    cover" flag when our cover has run out OR ends within a lookahead window
    (`freq>=12 ? 365 : 45` days from `today`); a cover date further out returns
    **flag `mismatch`** ("We hold a certificate to <date>; Concerto has the next
    test planned for <date>, later than our expiry — Concerto's date should be
    corrected") which raises NO autoFlag, so a freshly-certified site drops back to
    green/not-due. Near-term gaps (cover ending soon, or already expired) still flag
    red exactly as before (0777 test: 5.5 months out → still gap). `chartStores`
    already normalises `due` to ISO via `toIsoDate`, so DD/MM/YYYY stored dates
    reconcile correctly (an unparseable date is guarded by `Number.isFinite`).
  - **Per-job notes (14 Sep 2026, Jamie: "leave notes on each job"):** each row's
    ▸ Details has a **📝 Notes on this job** free-text box, autosaved via **POST
    /concerto/case `{ppmId, caseNote}`** to a new **`concerto_cases.note`** column
    (+ `note_at`/`note_by`, self-migrating; distinct from the 🚩 flag note and the
    per-step notes). `deriveCase` returns `note`/`noteBy`/`noteAt`; a noted case
    counts as `touched` (stays active).
  - **"📋 Alex list" (14 Sep 2026, Jamie: "an Alex List button… items to discuss
    with Alex and tick off when he sorts them"):** a header button (with an
    outstanding-count badge) opens a modal — a shared page-level checklist stored
    in app_config **`fyr:alexlist:<tid>`** = `{items:[{id,text,done,addedAt/By,
    doneAt/By,storeCode,siteName}]}`. **GET/POST /concerto/alex-list** (office):
    POST `{add}` prepends an item, `{id,done}` ticks it off, `{id,text}` edits,
    `{id,delete}` removes; outstanding-first ordering. Test:
    `node --no-warnings worker/tools/test-concerto.mjs` ("Per-job note + Alex list").

## Firestopping / RIA form (sla.js `/sla/firestop/*` + firestop-form.js + firestop-admin.html — Aug 2026)
A **fire-stopping job** produces a "Record of Installation Activities" (RIA) PDF
from the engineer's per-seal photos + a signed declaration, bundled with the
product spec sheets for the materials used. **Tickable when raising a job**:
add-job.html "🔥 Firestopping job" → `job.firestopping` (patchJob accepts it;
ticking it sends requiresRA/Sig/Photo/Note=false — the RIA record IS the
completion). **Completion gate:** `completionMissing()` short-circuits to
`firestopMissing()` for firestopping jobs — needs ≥1 seal with before+after
photos + a signed declaration (NOT the standard note/photo/signature).
- **Record** lives on `job.firestop` = {ref, dateOfIssue, company, installer,
  siteAddress, sealCategory, declaration, signatureKey, seals:[{id, location,
  aperture, frp, manufacturer, componentName, comments, productIds[],
  beforePhotos:[{key,url}], afterPhotos[]}]}. Photos in R2
  `firestop/<tid>/<jobId>/<sealId>/<stage>-<ts>.jpg`; signature is sealId `_sig`.
- **Config + materials** in app_config (`firestop_config` = company/sealCategory/
  declaration/**nextRef** auto-sequence; `firestop_materials` = preset products
  {id,manufacturer,name,category,docs:[{id,name,key}]}). Spec docs in R2
  `firestopspec/<tid>/<productId>/`. RIA number auto-assigned from nextRef on
  first save (padded to 5 digits, e.g. 00161), manual override honoured.
- **Endpoints** (all `/sla/firestop/*`): config GET/POST (POST=SLA admin),
  materials GET (session)/POST (admin), material-doc POST + material-doc-delete
  (admin, R2), spec-file + photo-file GET (session OR signed), record GET
  (returns record + header defaults + presets)/POST (saves `job.firestop`,
  assigns ref), photo POST (multipart)/photo-delete, **pdf** GET (lib/firestoppdf.js
  → application/pdf), **bundle** GET (lib/zip.js → ZIP: "RIA form N.pdf" at top +
  "Product specification/" subfolder of each used product's docs).
- **lib/firestoppdf.js** builds the RIA layout (header grid, declaration +
  embedded signature, one bordered block per seal with fields + before/after
  photo thumbnails, page numbers) via lib/pdf.js (JPEG images). **lib/zip.js** =
  dependency-free STORED-zip writer (CRC32, folder paths in entry names) — no
  Node zlib, WebCrypto-only. Both validated in Node (PDF opens, `unzip -t` OK).
- **Front-end:** **firestop-form.js** = shared `window.MLFirestop.mount(el,{jobId,
  mode:"engineer"|"office",api,token,patchComplete,onComplete})` — the whole RIA
  UI (header, seals, product chips that autofill manufacturer/name, per-seal
  before/after camera photos client-shrunk to JPEG, signature pad, autosave,
  ⬇PDF/⬇Bundle, engineer "✅ Complete" that validates then PATCHes Complete).
  **engineer-job.html** mounts it for firestopping jobs (replaces the standard
  photo/note/signature/slider; status grid trimmed to Travelling/In Progress;
  the photo/refresh/applyLock helpers are null-guarded). **job-view.html** mounts
  it read-only + downloads. **firestop-admin.html** (🔥 Firestopping button on
  sla-main, SLA-admin) manages config + products + spec-doc uploads.

## Projects (routes/projects-api.js + project-new.html / projects-live.html / project-hub.html — Aug 2026)
A **first-class project record** that is the SPINE linking a job together — before
this, programmes/RAMS/costing joined only by loose name strings. Permission
**Projects** (viewer) / **ProjectsAdmin|FullAccess** (manage); the "Projects"
tile + sidebar now open **projects-live.html** (the old external
`projects-ml-portal` doc-repo is absorbed — projects.html/projects-admin.html are
redirect stubs to projects-live; existing external docs were NOT migrated).
- **Tables (self-migrating):** `projects` (id PRJ-…, number=P-number, name,
  site_client/site_number = its own project-site, status live|complete|archived,
  `data` JSON) + `project_files` (docs in R2 JOB_FILES `projectdocs/<tid>/<pid>/`).
  `data` JSON holds: postcode/lat/lon, mileageRoundTrip/OneWay, fromExisting,
  required{programme,rams,cpp,valuations,projectDocs}, sitelog{rules,visitorRules,
  companies[]}, contractValue, links{programmeId,ramsIds[],cppRef,costingKey},
  doneOverride{}. **costingKey = normName(project name)** — the SAME key costing
  uses, so PO/labour/valuations roll up automatically.
- **Wizard (project-new.html)** — 4 steps: **1** SITE + PROJECT.
  **Site = the PLACE, project = the works on it (Sep 2026 rework — "site should be
  Goodwood Farm, project Goodwood Farm VPU").** Two site modes:
  - **Existing site** → search + pick ANY saved site (a store, a place, another
    project's site); the project **LINKS** to it (`site_number` = the picked site,
    `site_client` = its client). **No new site is created** — it reuses that site's
    geofence, address, history + costing. The project still gets its OWN P-number
    (`number`, from /next-project-job-number) so it has its own valuations +
    projects-compliance entry.
  - **New site** → enter a **site/location (place) name** (`#newSiteName`, separate
    from the project name) → creates a place-named Pxxxx site via `/add-site?
    category=projects` (auto P-number = the project number, pushes the SiteLog
    geofence). The SITE is named the place, the PROJECT the works.
  (Was: ALWAYS cloned a project-site named after the PROJECT even when you picked an
  existing site — which is what split Goodwood into "Goodwood Farm" + "Goodwood Farm
  VPU". `collect().linkExisting` drives the finalize branch; `/project/create`'s
  compliance row now uses `siteNumber` for its `site_number` so a linked project's
  docs surface under the real site.) Plus confirm/drop coords (Leaflet,
  postcodes.io geocode) + **round-trip mileage** (haversine ×1.25×2 from HQ PO15 5RQ,
  saved to site_miles — new sites only); **2** required-docs tick-box; **3** SiteLog
  message (→ site_rules) + companies-on-site (pick from PO `/po/api/subcontractors`
  + free add); **4** review → POST **/project/create** → project-hub.
- **project-hub.html** — the everything-page: summary, **To-Do** (auto-ticks off
  the links + presence; manual tick via /project/todo), build actions
  **UNIFIED doc-attach (Aug 2026): every required document offers the same three
  routes via one "📎 Add / link" button (admin-only, `data-docpick`) opening a
  GENERIC picker (`#docPick`, config `DOCTYPES`): (1) BUILD in the portal, (2)
  LINK an existing portal record, (3) UPLOAD/attach a file.** Per type —
  **Programme**: build = POST /prog/save → programme-edit; link existing = GET
  /prog/list (single-select → `data.links.programmeId`, POST /project/link
  `kind:"programme"`). **RAMS**: build = `hs-docs.html?newRams=1&site=&project=`;
  link existing = GET /hs/docs?type=rams (multi-tick → `data.links.ramsIds[]`,
  `kind:"rams"`/`"rams-remove"`). **CPP**: build = the hs-plan planner (no portal
  CPP records, so no "link existing"). **File attach is generic for ALL types**:
  the picker uploads (POST /project/doc, section = the doc-type label → returns
  the file id) or ticks an existing project document, linked via POST
  /project/link **`kind:"doc-file"`/`"doc-file-remove"` with `docKey`** into
  **`data.links.docFiles[key][]`** (`normLinks()` guarantees the map + migrates
  legacy `cppFiles`→`docFiles.cpp`; `cpp-file`/`cpp-file-remove` kept as aliases).
  A required doc's to-do auto-ticks on its portal link OR `docFiles[key].length`;
  /project/doc-delete strips a deleted id from every `docFiles[*]`. Linked
  records + files show as pills per to-do row (`loadDocRefs`, open in docviewer).
  **Unlink (Oct 2026):** each attached pill (programme/RAMS/CPP record OR an
  attached file) carries an **✕ Unlink** control for managers (`CAN`) — a wrong
  attachment is removed from the hub itself, no DB edit needed. It reuses the
  /project/link remove ops the worker already had — programme/CPP record →
  `{kind:"programme"|"cpp", value:""}` (clears programmeId/cppRef), RAMS record →
  `{kind:"rams-remove", value:id}`, file → `{kind:"doc-file-remove", docKey, value:id}`
  — then `loadProject()` re-renders (pill gone, the required-doc to-do flips back to
  outstanding). Unlink NEVER deletes the underlying document (the file stays in
  Project Documents; the programme/RAMS/CPP record stays in its own area).
  **Uploaded files are project_files, so they already surface to engineers in
  Site Documents** (the `/sla/site/docs` "Project Documents" injection) on the
  site-folder AND on portal jobs — portal-built RAMS/programmes are rendered
  documents, not stored files, so only their attached-file form appears there.
  **Valuations**: sets proj_fin value),
  **Project Documents** (drag-drop upload, hide/show, delete; engineers with
  Projects perm see non-hidden). **Naming (Sep 2026):** every upload now PROMPTS
  for a document name (`askDocName` modal in project-hub.html) — required, used as
  the doc `title` (the display name) instead of the raw file name (camera photos
  arrived as UUIDs). Pre-fills the file's base name unless it looks auto-generated
  (UUID / IMG_ / long digits) → then blank so a name must be typed. Both upload
  paths (the Project Documents drop-zone `upload()` + the required-doc picker
  `uploadDocFile()`) use it. **Multi-file (Sep 2026):** the Project Documents
  drop-zone now accepts MANY files at once (`uploadMany` loops, naming each) — it
  was `files[0]` only, so a multi-select silently uploaded just the FIRST file
  (why a batch upload showed only one or two saved). Existing docs get a **✏️ Rename** button →
  `askDocName` → POST /project/doc-update `{fileId,title}` (server already accepts
  `title`). **SiteLog** (edit rules+companies, re-applied to
  the geofence), **Job costing** (GET /costing/summary?site=<name> → labour+PO+
  valuations for FullAccess/costing perm; silently omitted otherwise), and
  **Required-docs editor** (add/remove later).
- **Projects compliance chart (Aug 2026):** a third compliance scheme
  **`projects`** joins `coop` + `fareham`. Types: **elec** (Electrical
  Certificate, 5y), **gas** (Gas Safety, 1y), **bldg** (Building Control, 10y),
  plus **other** for drawings + everything else. Wired end-to-end:
  - `SCHEME_DEFAULTS.projects` + TYPE_LABELS + KNOWN_TYPES + `canonType` all
    recognise the new keys.
  - `/project/create` inserts a `compliance_stores` row (`scheme='projects'`,
    `code=<Pxxxx>`, `site_number=<Pxxxx>`) so every project appears on the
    chart from day one.
  - `/compliance/stores?scheme=projects` self-heals: any live/complete project
    without a compliance row is INSERT-OR-IGNORE'd on GET, backfilling anything
    the create hook missed.
  - `/project/delete` cascades to compliance_files (R2 + DB) and compliance_stores.
  - Archive cascade already carries: project.status=archived → Pxxxx site inactive
    → syncSiteToCompliance sets `compliance_stores.active=0` → project appears in
    the chart's Closed Sites view.
  - **compliance-projects.html** (new page, copied from fareham.html and
    adapted): `SCHEME='projects'`, columns Electrical/Gas/Building Control,
    "Add site" replaced with a redirect to the Projects wizard (this chart is
    read-only for project creation — the projects area owns it).
  - **compliance.html** landing page now offers Projects alongside Southern
    Co-op and Fareham.
- **Centralisation pass (Aug 2026):** the portal now propagates edits between
  its parallel stores so one source of truth stays in step.
  - **Sites → SiteLog** is now UPSERT (not add-only): `sitelog-api.js`
    `/upsert-site` and `/delete-site` accept a name+coord change (or an
    `oldName` for rename). `sites.js syncSiteToSiteLog(site, oldName?)` fires on
    every /add-site + /update-site, and `removeSiteFromSiteLog` (soft-archive)
    fires on /delete-site — postcode/coord/rename edits and deletes propagate
    to the geofence instead of being silently ignored.
  - **Projects cascade on rename + delete:** `/project/update` — when the name
    changes — renames the Pxxxx `sites` row, calls **`renameSiteInPO`** (which
    also rewrites historical `po_log.site` so costing rolls up onto the new
    name), fires `syncSiteToSiteLog(oldName)` and re-applies the arrival
    rules, and calls **`renameProjFinKey`** so the contract-value carries
    across. `/project/delete` cascades to project_files (R2), project_costs,
    the Pxxxx `sites` row, `proj_fin` (`deleteProjFinKey`), soft-delete on
    PO's site (active=0 keeps historical po_log rows), soft-archive on the
    SiteLog geofence, and nulls out `job.projectId` on any linked SLA jobs
    (jobs are kept). Response returns `cascaded` for visibility.
  - **Contract value: single writer.** `costing.js` exports
    **`writeProjFin(env,tid,key,{value,planned,name})`** (+ `renameProjFinKey`
    / `deleteProjFinKey`). Both `/costing/fin` and `/project/update` now go
    through it, so the two pages share ONE code path (no drift, null clears).
  - **Compliance PDFs on Site Documents.** `/sla/site/docs` GET now injects
    a **"Compliance Certificates"** area for any site that matches a
    compliance store (by `site_number` OR the compliance `code`). Files stream
    via signed `/compliance/file` URLs. Each row carries `complianceDoc:true`
    and site-folder.html shows a "· from compliance chart" hint + hides
    Delete (managed on the chart).
  - **Compliance ↔ Sites bidirectional edits.** `/store` name/postcode edits
    cascade to the linked `sites` row (`site_name` + `postcode` + `data`).
    `/store-meta` lat/lng edits cascade to `sites.data.lat/lng` AND fire
    `syncSiteToSiteLog` so the SiteLog geofence moves too. In reverse,
    `sites.js /update-site` mirrors name / postcode / lat / lng into any
    linked `compliance_stores` row via **`syncSiteToCompliance`** — so an
    admin can edit in either place and the other tracks.
  - **sitelog_scans fallback.** `buildDay` (costing.js) now falls back to
    live `SITELOG_DB.visits` when the local `sitelog_scans` mirror has no
    rows for the day — exceptions/mismatch detection keeps working even if
    the HMAC bridge is dark, so `/costing/summary` £s and `/exceptions`
    stay consistent.
- **Project docs surface as "Site Documents" (Aug 2026):** the SLA
  **`/sla/site/docs`** GET now injects a **"Project Documents"** area whenever
  the requested siteCode matches a portal project's number
  (`SELECT id FROM projects WHERE number=? OR site_number=?`). Files come from
  `project_files` (non-hidden only) with a signed URL pointing at
  `/project/doc` (CORS-enabled, PUBLIC_ROUTES sig-verified). Effect:
  **site-folder.html** shows the project's docs as a first tab, and
  **engineer-job.html** — whose "Site documents" button navigates to
  site-folder — surfaces them too. A `projectDoc:true` marker on each row makes
  site-folder show a "· from project" hint and HIDE the Delete button (project
  docs are managed on the project hub). **Admin RENAME from the site folder (Sep
  2026):** the /site/docs project-doc rows now also carry `fileId`+`projectId`, so
  site-folder.html shows an admin **✏️** button on a project doc → `askDocRename`
  prompt → POST /project/doc-update `{fileId,title}` → refresh (same rename as the
  project hub, in-context). Also: **project-hub.html's doc opener
  was fixed** — it was calling `MLDocViewer.open(url, name)` (positional)
  instead of the object form docviewer expects, so the modal never sniffed the
  PDF; now passes `{url,fetchUrl,name,downloadUrl}` so PDFs render inline.
  **"🔄 Sync to PO" button** added to the P&L card header — a one-tap admin
  backfill (`POST /project/push-po`) for projects created before the auto-push
  landed (SCF Furniture). The hub also opportunistically re-runs pushSiteToPO
  on every /project/get, so opening a project once is enough.
- **Auto-push project site to PO + manual labour/materials + P&L (Aug 2026):**
  Creating a project now **auto-registers its site name in the PO system's
  `sites` table** (env.PO_DB) via `pushSiteToPO()` (add-only, idempotent), so a
  PO raised for the project can pick it — and once priced, its cost automatically
  appears against the project in job-costing (costing.js already matches
  `po_log.site` by name). Existing projects self-heal on the next
  /project/get, and there's a **POST /project/push-po** admin backfill (called
  from a hub button when needed). NEW table **`project_costs`** (self-migrating)
  + endpoints: **GET /project/costs**, **POST /project/cost** (kind=labour → the
  hours are auto-costed from the engineer's `engts:cfg` rate — an explicit
  override in £/hr wins; kind=material → £ ex-VAT + supplier), **POST
  /project/cost-delete**. Manual entries are folded into `/costing/summary` for
  the project's site: labour → `s.cost` + per-engineer + `s.manualLabour`;
  materials → `s.poTotal` + `s.manualMaterials` + a supplier row (default
  "Manual entry"). Front-end (project-hub.html "💷 Job costing & P&L" card):
  clear headline (Contract value · Total cost · Projected profit/loss · Margin
  %; green/red by sign), a 4-line **breakdown** (Captured labour · Manual
  labour · PO materials · Manual materials), the People + Suppliers rows as
  before, and two admin-only mini-forms: **Log a labour shift** (engineer +
  date + hours + optional rate override + note) and **Add a material cost**
  (date + description + supplier + £ ex-VAT). Every manual entry lists below
  with a delete button. `ratesMap` is now exported from costing.js so
  projects-api.js can snapshot the rate at entry time.
- **Jobs & site visits from the project (Aug 2026):** every SLA job now carries
  an optional **`job.projectId`** (`createOrUpdateJobFromPayload` + `patchJob`
  accept + preserve it); a job raised from a project is stamped with the
  project's id so the project can list its jobs and roll up per-engineer visits.
  New endpoints on projects-api.js:
  **POST /project/create-job** `{id, description, engineers[], scheduledAt?,
  durationMinutes?}` (ProjectsAdmin|FullAccess) — creates a **multi-engineer**
  SLA job in one shot, prefilled from the project's own Pxxxx site
  (address/postcode/coords), gates all four requirements OFF by default (the
  Projects rule) and stamps `projectId`; runs through the normal SLA path
  (`createOrUpdateJobFromPayload` + `reconcileRelease` → assignment push).
  **GET /project/visits?id=<PID>** — returns `{jobs, visits, perUser}`.
  Matches jobs by `projectId` first, else by the project's site name/number
  (legacy jobs). Each visit is one (user, day, job) row aggregated from
  **`job_time_segments`** (status-tap timing — works whether the site is
  scanned via SiteLog or not, per Jamie's spec). **Non-manager viewers see only
  their OWN visits** (case-insensitive + normId match); **admins see all + a
  `perUser` summary** (days · visits · on-site + travel mins). Front-end:
  project-hub.html "🛠 Jobs & site visits" card — admin gets a "Create a job"
  mini-form (description + Start/duration + a filtered engineer tick-list,
  field engineers first) that POSTs /project/create-job; underneath, every
  project job (link → job-view) + visits list (grouped by day, "LIVE" chip on
  open segments) + per-engineer summary with a "open in Job Costing →"
  shortcut. The seeded project row on /costing/summary now automatically
  reflects those visits' cost (labour ledger already reads
  job_time_segments).
- **Project ↔ Job Costing deep-link (Aug 2026):** every live/complete portal
  project is now **seeded into `/costing/summary`** even at £0 — so a brand-new
  project appears on **job-costing.html** the moment it's created, ready for the
  admin to set its contract value + valuations. The seeded row goes through
  `resolveSite`, so once real labour/PO activity lands, it merges into the same
  row (no duplicate). Returned rows carry a `project:{id,number}` field when the
  site IS a portal project; job-costing shows a **📁 PROJECT Pxxxx chip** on
  those cards. The project-hub.html "💷 Job costing" card + the To-Do row's
  "View valuations" button + the "Manage valuations →" link all target
  **`/job-costing.html?project=<id>&site=<name>&back=hub`**; job-costing.html
  reads those params, defaults to **All time** so a new project is always
  visible, auto-expands + scrolls to that site card, and rewrites its **‹ Back**
  to `/project-hub.html?id=<id>`. The site is matched by `project.id` first (so a
  renamed project still resolves), else by key/name.
- **Per-project visibility (Aug 2026):** `data.visibleTo` = array of usernames.
  Empty/missing = visible to **everyone with the Projects permission** (default).
  Non-empty = only those usernames see it in **projects-live.html** / can open
  its **project-hub.html**. **FullAccess|ProjectsAdmin always see every project**
  regardless of the list (they manage). Enforced server-side in projects-api.js
  `canSeeProject(data, me, canManage)` on both **GET /projects/list** (filter)
  and **GET /project/get** (404 to a non-viewer, so a direct link can't leak).
  UI: **project-new.html** step 2 has a "👥 Who can see this project?" section
  (radio: everyone / only-picked → checkbox list of active users, searchable);
  **project-hub.html** shows a matching **👥 Who can see this project** card
  (admins only — same UI) saving via **POST /project/update** `{visibleTo:[…]}`.
  Case-insensitive match; `sanitiseVisible` dedupes/caps 200.
- **Archive / Restore (Aug 2026):** status is `live | complete | archived` and the
  status change already cascades (deactivates the Pxxxx site → compliance_stores,
  PO_DB via `setPOSiteActive`, SiteLog geofence; back to live/complete
  re-activates). **project-hub.html** now has an explicit **🗄 Archive** / **♻
  Restore** button in the header (admins) next to the live/complete/archived
  dropdown — `setStatus()` confirms an archive (MLUI), POSTs /project/update
  `{status}`, toasts, and re-renders the badge (the old bare dropdown gave no
  feedback, so it read as "can't archive"). **projects-live.html** already tabs
  Live / Complete / Archived / All (defaults Live), so an archived project drops
  off the live list. **Archiving also removes the project from the engineer PO
  picker** (po.js `liveProjectNames` is status='live' only).
- **Endpoints (routes/projects-api.js, mounted /project + /projects):** GET
  /projects/list, GET /project/get, POST /project/create|update|link|todo|delete
  (manage=ProjectsAdmin|FullAccess), GET /project/docs, POST /project/doc (multipart)
  |doc-update|doc-delete, GET **/project/doc** (PUBLIC_ROUTES, sig-verified R2
  stream). **Valuations reuse costing's `proj_fin`** (keyed by costingKey) — nothing
  new to learn on the costing side. SiteLog rules applied via `applySiteLogRules`
  (in-process sitelogApi.handle when SITELOG_DB, else remote, best-effort). The
  wizard front-end orchestrates the /add-site call (D1) so the P-number + geofence
  come from the existing sites path.

## Quote pipeline (engineer "To Quote" → office sends → order → works job) (sla.js + quotes.html — Sep 2026)
A flow process built ON the job itself (no new table): a job with **status
"Quote"** IS the record, `job.quote` is the engineer's on-site pack (materials /
time restrictions / duration / access / barriers / disruption — see the quote-gate
fix). Two office-side fields are added to the job: **`job.quoteSent`** =
`{at, by, quoteNumber, amountExVat, amountIncVat, labourCost, materialsCost}` and
**`job.quoteWorksJobId`** (the works job raised once the order lands). Jobs are a
full JSON blob (getJob/saveJob) and patchJob merges, so both fields persist.
- **Push on completion:** when a PATCH turns a job to status Quote (the engineer
  finishing "To Quote"), the worker pushes the **configured recipient(s)** —
  app_config **`sla:quoteNotify:<tid>`**, default **Greg Line**, editable on the
  Quotes page (FullAccess) — tag `quote-done:<id>`, url `/quotes.html?job=<id>`,
  actionable (resolved when marked sent). Uses `updated.status`/`before.status`
  (NOT the block-scoped target/beforeStatus — they close before the push block).
- **Endpoints (sla.js, office = isSlaAdmin; £ = canSeeMoney):** GET
  **/sla/quotes?status=awaiting|sent|all** (`&count=1` for the badge) →
  `{rows, awaiting, sent, notify}`, money-stripped for non-money users;
  **/sla/quotes/sent** `{jobId, quoteNumber, amountExVat, amountIncVat, labourCost,
  materialsCost}` stamps quoteSent; **/sla/quotes/reopen** clears it;
  **/sla/quotes/make-job** `{jobId}` clones the quote job via **`cloneJobAsVisit`**
  (photos/notes/RA/signature carried, revisitOf/visitGroupId + ×N) with the quote
  scope as PRIMARY description (`buildQuoteWorksDescription` — NO £, engineer-
  visible) and the original text below, unallocated, `orderValue` = the ex-VAT
  amount (hidden from the field by stripMoney); links `job.quoteWorksJobId`,
  idempotent. **/sla/quotes/config** GET (any office) / POST (FullAccess) sets the
  notify recipient(s). Helpers `quoteRow`/`quoteCapturedAt`/`buildQuoteWorksDescription`/
  `getQuoteNotify`/`setQuoteNotify` near quoteMissing.
- **Front-end quotes.html** (💷 Quotes in sla-main.html 🛠 Tools, FullAccess|SLAAdmin,
  with an awaiting-count badge; _headers no-cache): **Awaiting quote** / **Quote sent**
  tabs. Each card shows the engineer's quote pack, the original job text, a photo grid
  (lazy `/sla/jobs/{id}/files`, tap = open/save full-res) and a link to the job. Awaiting
  → **✓ Mark quote sent** modal (quote number + amount ex/inc VAT that auto-calc each
  other at 20% + optional labour/materials breakdown). Sent → **📦 Order received → make
  works job** (or "Works job →"), ✎ Edit, ↩ Back to awaiting. 🔔 Notify sets the push
  recipient(s). Money (amounts/breakdown) is Full-Access/office only, server-stripped.
  **TODO/next:** auto-detect the order arriving (tie into client-orders / Concerto) to
  prompt "make the works job"; fold the quote £ into job costing.

## Co-op (Concerto) job stats (sla.js + concerto-stats.html — Sep 2026)
A stats board over every Co-op reactive job — **📊 Co-op stats** in sla-main.html
🛠 Tools (FullAccess|SLAAdmin; _headers no-cache). Aggregates the LIVE board jobs
PLUS the imported archive (`sla_jobs_archive`, ~23k, Chapplins excluded), using
each job's raised/created date (Europe/London) and priority. **`isCoopJob(j)`** =
NOT a project (P-code), Chapplins, Fareham or projects job (exclusion filter — the
archive is all Co-op Commusoft history). Shows: incidents per **week / month**
(toggle), per **weekday**, per **hour of day**; **priority** split; and **trades
required** overall + a **trades-by-priority** % table. All counts/priorities/times
are deterministic (no AI). **Trades** = a keyword classifier (`CONCERTO_TRADES`
taxonomy: Glazing / Doors & shutters / Groundworks & external / Refrigeration &
HVAC / Plumbing & drainage / Electrical / Fire & safety / Building fabric /
Joinery / Cleaning & signage / Pest control / General) run over the description;
a **🤖 Refine trades** button (`POST /sla/stats/concerto/ai-refine`, cap 300/run,
batched via `anthropicTool`, bumps AI usage) classifies the unknowns into the same
taxonomy and **caches per job** in app_config `sla:jobtrade:<tid>` (capped ~4000),
which every rebuild then applies. The whole aggregate is **cached** in app_config
`sla:concertostats:<tid>` (rebuilt on `?rebuild=1` / the ↻ button / when >6h
stale) so the page is instant and the 23k-row scan is occasional. Endpoints
(SLA-admin): **GET /sla/stats/concerto** (`?rebuild=1`), **POST
/sla/stats/concerto/ai-refine**. Helpers `classifyTradeKw` / `isCoopJob` /
`buildConcertoStats` / `getConcertoStats` / `aiRefineTrades` /
`getJobTradeOverrides` near getWorkAreas. Front-end charts are dependency-free
CSS bars. **TODO/next:** range filter on the priority/trade breakdowns (currently
all-time); SLA breach rate; per-store league table.

## Home hub / dashboard (main.html — Aug 2026, extensible)
The home page (`#hubDash` / `#hubGrid` on main.html) shows a **permission-gated
set of at-a-glance widgets** — the start of "the hub of everything" (each user
sees only the areas they have permission for). It's separate from the blocking
attention gate: the hub is a persistent dashboard, not a snooze-able popup.
Renders on BOTH mobile (above the tiles) and desktop (below the greeting); white
cards so it's legible over any personalised background. **Framework:**
`window.MostlaneHub` — `HUB.register({id,emoji,title,can(perms),load(card),wide?})`
then `HUB.run(perms)` (reads the cached `mostlanePermissions` blob, instant, no
network wait). A widget filtered out by `can(perms)` never renders; if NO widget
is eligible the whole `#hubDash` stays hidden. **Areas of responsibility
(personalised home):** each office user has `profile.areas` (a set of area
domain keys — set in Users Admin's "🏠 Responsible for" picker, saved via the
normal user save; also a dedicated POST /users/set-areas + GET /users/areas-meta
exist). `/auth/me` + `/users` return `Areas`. `HUB.run` fetches `/auth/me` (via
`boot`) for the authoritative `Areas`; when non-empty the dashboard shows **only**
widgets whose `area` matches (My tasks `always:true` + the overview `first` always
show; the overview's KPI strip is area-filtered too). Empty `areas` → falls back
to permission-gating (every area they can access). Each widget carries an `area`
domain key (vehicles/sla/holidays/equipment/compliance/purchaseorders/memos/
timesheets/messages), matching users.js `USER_AREAS`. **Positive "all up to date"
state:** a clear widget (a `cardHtml` with a `✓` line and no amber/red — it drops
a hidden `[data-clear]` marker; the custom-HTML van-check + overview widgets add
their own) gets a green `.clear` card; when EVERY shown card is clear, the
`#hubAllClear` "🎉 You're all caught up" banner shows + the overview greens.
**The whole dashboard is
office/admin only** — `HUB.run` bails immediately for field engineers
(`isFieldUser(perms)`: StaffType field, or the SLA/Story heuristic when blank —
mirrors applyGate), so field users never see ANY stat regardless of a widget's
own `can`. Each `load()` fetches its own data
(via a timeout-raced `jfetch`, since API calls bypass the SW) and fills its card;
a throwing/timed-out widget removes its own card. **DESKTOP ONLY** (CSS: shown via
`.hub-on` under `@media(min-width:1000px) body.pnav-on`, same condition as the
greeting card) — mobile keeps the tiles + attention gate as its home. Shared
render helpers `cardHtml({emoji,title,when,big,sub,tone,ok,rows,actions})`,
`metric(label,n,tone)`, `act(href,label,primary)`, `daysUntil(YYYY-MM-DD)`.
**Add a new area** = one `HUB.register({id,emoji,title,can,load})` call. A
`first:true` widget sorts to the top; `wide:true` spans both columns; `cls`
adds a card class. **Shared fetch cache `jget(path)`** memoises GETs so the
overview strip and a detail card reading the same endpoint fetch it ONCE
(verified: PO dashboard hit once for both its KPI + card). Reads perms via
`readPerms()` (cached blob).
**Overview card ("How are we doing", `first`+`wide`+`cls:"overview"`):** a
KPI strip at the top — one clickable headline number per area the user can see
(`kpiSpecs(perms)`): open SLA jobs (·N overdue), van checks due, vans to attend,
jobs to schedule, POs to price, holidays to approve, certs overdue, memos
unsigned, unread messages. Tiles render progressively (fixed-order slots) and
reuse the detail cards' fetches; a slow/failed area just drops its tile.
Current detail widgets (each permission-gated):
  - **Van checks** (FullAccess|Vehicles): GET /vancheck/week → done/N progress
    bar, outstanding chips, red defect/alert rows, "⏸ Reminders paused" pill,
    **Open van checks** + **🔔 Remind now** (POST /vancheck/remind-now).
  - **Fleet** (FullAccess|Vehicles): GET /fleet/vehicles → count of vans with MOT
    /tax due-or-overdue (`daysUntil` <0 / ≤30), service warn/bad, pending handovers.
  - **SLA jobs** (FullAccess|SLA|SLAAdmin): GET /sla/jobs → open (status not
    complete/closed/done), needs-scheduling (no `scheduledAt`), overdue
    (`sla.state==="BREACHED"`), unassigned. Open board + Scheduler.
  - **Holidays** (FullAccess|HolidayAdmin): GET /holiday/all?year= → Pending +
    staff self-cancellations. Open holiday admin.
  - **Equipment** (FullAccess|AssetAdmin): GET /asset/requests/attention →
    toAction + decided. Open requests + My equipment.
  - **Compliance** (FullAccess|Compliance): GET /compliance/stores → certs overdue
    / due within 30 days (per-type `due` dates). Open compliance.
  - **EM & PAT certificates** (FullAccess|SLAAdmin|Compliance): GET
    /certs/status?range=30d&count=1 → outstanding (toReview + withEngineers), with
    an "awaiting from engineers / in your review queue" split. Open cert-status.html.
  - **Purchase orders** (FullAccess|PurchaseOrders): GET /po/api/dashboard →
    uncosted (to price) + needs_review/flagged/credit_due/unmatched_site. Open
    PO system (po-office.html).
  - **Company memos** (FullAccess): GET /memos/list → sent memos with
    signed<total (per-memo signed/total rows). Open memos (notification-centre).
  - **Engineer timesheets** (FullAccess|TimesheetAdmin): GET /ts/admin/overview →
    invoices to process + timesheets started this week. Open timesheets-admin.
  - **Messages** (StaffType≠field): GET /messages/unread → unread count; action
    clicks the chat bubble launcher (#mlchat-launch) rather than a page.
  - **My tasks** (ALWAYS shown, `can:()=>true`): GET /tasks/attention → outstanding
    (+ overdue red). Also an overview KPI (always present). Open my-tasks.html.
Help + CLAUDE.md must list new widgets as they're added.

## Admin task list (routes/tasks.js + my-tasks.html + tasks-admin.html)
Recurring jobs a **Full-Access** user sets for staff, with a deadline day/time,
surfaced as a home-page stat (always shown, even at zero) and auto-ticked when
the person does the linked portal action. Tables (self-migrating): **admin_tasks**
(defs: title, detail, assignees JSON, recurrence, due_time/due_dow/due_dom/
due_month/due_date, area, auto_match, active) + **admin_task_done** (manual
completions, PK task_id+username+period_key). **Recurrence**: daily/weekly/
monthly/quarterly/yearly/once; `occurrence(task,now)` computes the current
period key + London-wall-clock deadline instant + period start (DOM capped at 28).
**Multiple assignees** per task; each ticks their own occurrence. **Auto-complete
(computed live, no stored state)**: a task's `area` (a permission key from
`TASK_AREAS`) carries a default audit-path fragment (`auto_match`, e.g. Vehicles →
`/vancheck/submit`); `autoDone()` checks audit_log for a successful entry by that
user matching the fragment since the period start → counts as done. **Access
flagging + grant**: /tasks/admin returns each assignee's `hasAccess` for the
task's linked area; tasks-admin.html shows "⚠ no <area> access" + a **Grant
access** button → POST /tasks/grant sets user_permissions=Yes (note: user must
re-login). Routes: GET /tasks/mine, GET /tasks/attention (hub), POST
/tasks/complete {id,undo}, GET /tasks/admin (Full), POST /tasks/save (Full),
POST /tasks/delete (Full), POST /tasks/grant (Full), GET /tasks/meta (Full).
**Daily push reminder**: `sweepTaskReminders(env)` on the 5-min cron self-gates to
~08:00 London, deduped per day (app_config `tasks:reminded:<tid>`), pushes each
user with outstanding tasks. Menu tile **✅ My Tasks** (always visible, like Help)
→ my-tasks.html; admin manages from its "🗂 Manage tasks" button (Full-Access).
**Task types / filtering (Sep 2026):** admin_tasks gained **`category`** (self-
migrating) — a type label ("Emails" / "Compliance" / …) so My Tasks can filter by
type; and **`ref_date`** = a task's "as of" date (an email's RECEIVED date) so the
portal shows the **real age** + a **⚠ warning past 7 days**, self-updating rather
than frozen in the title. **my-tasks.html** now: category **filter chips** (All +
each type, live counts; hidden when there's only one plain group), **oldest-first**
ordering (by `ref_date` else created), an **age pill** ("N days ago", red ⚠ + a red
card border once past the flag age) for email-style tasks (a due/overdue pill still
shows for scheduled ones), a **category pill** per card, and it strips a leading
"13d · " age prefix a bot may bake into the title (the portal owns the age now).
The **flag/warn threshold is a per-user SETTING on the page** ("⚑ Flag & warn when
older than N days", default 7, shown only when there are age-based tasks) — saved to
localStorage (instant) + mirrored to **/prefs `taskFlagAge`** so it follows the user
across devices. **Clean detail + email link (Sep 2026):** the email URL is kept OUT
of the summary text — admin_tasks gained a **`link`** column; inbound stores the link
there (and STRIPS any URL a bot pasted into `detail`, capturing it as the link),
`shapeTask` returns `link`, and my-tasks.html renders it as a tidy **"📧 Open email
↗"** button while stripping any `https?://…` from the shown detail (so the older
tasks that had the URL glued in also read clean). `shapeTask`
returns `category`/`refDate`/`createdAt`; POST /tasks/save accepts `category`.
**Machine-to-machine intake (Sep 2026):** **POST /tasks/inbound** (PUBLIC_ROUTES;
token verified in-handler — **TASKS_INBOUND_TOKEN** if set, else the shared
**JOBS_INBOUND_TOKEN**) lets an external tool (e.g. an Outlook "emails I need to
reply to" bot / Grok) create a **one-off** task in someone's list. Body
`{title (req), detail?, link?, assignee?/assignees[]?, office?, shared?, dueDate? (YYYY-MM-DD,
default today), dueTime? (HH:MM, default 17:00), externalId?, source?, category?
(default "Emails"), date? (the email's received date → age + >7-day warning)}`. Assignee
defaults to **OWNER_USERNAME**; each is resolved to a real portal username (exact →
case-insensitive → "first last"). **`@office` / `office:true` = assign to EVERYONE in
the office** (`officeUsernames` = active users with `profile.staffType==="office"`, plus
the owner) and implies **`shared:true`**. **Shared tasks are COLLECTIVE** (self-migrating
`shared` col on admin_tasks): done is judged across ALL assignees — the first office
person to press **Done clears it for everyone** (and the bot's `{externalId,action:"done"}`
does the same), an undo reopens it for all, and `statusFor`/`/mine`/`/attention` all honour
it; `my-tasks.html` shows a 👥 Office chip + "Done by <name>". A normal task stays
per-assignee. The email-intake chores (📝 Concerto note, 📍 Link to a site) go out this way
(`createIntakeTask` posts `assignee:"@office", shared:true`). Test
`node --no-warnings worker/tools/test-tasks.mjs`. **Dedupe by `externalId`** (an email message-id):
re-POSTing the same id UPDATES the task, never duplicates (self-migrating `source`
+ `ext_key` cols on admin_tasks). GET /tasks/inbound = a no-secret connection check
(configured? + token fingerprint). Task is `recurrence:"once"`, no auto-match — the
assignee ticks it on my-tasks.html when they've replied. **Close the loop:** the
same POST with **`{externalId, action:"done"}`** marks it complete (drops off the
attention count, shows ticked) and **`{externalId, action:"delete"}`** removes it —
so the bot clears a task once it sees a sent reply. No-match = success (idempotent).
**The inbound create/close logic is now shared** — `tasks.js` exports
**`upsertInboundTask(env,ctx,tid,body)`** + **`closeInboundTask(env,tid,extKey,{del})`**
(the HTTP `/tasks/inbound` route is a thin wrapper over them), so an IN-PROCESS
caller (the Outlook sweep below) gets the exact same dedupe/assignee/field rules with
no self-HTTP and no token. **NB "done" lives in `admin_task_done`, not the task row**
— so re-posting the SAME externalId of a COMPLETED task leaves it done (the old
Grok-spec "create reopens a done task" bug does NOT exist here; no done-skip file is
needed).

## Outlook unreplied-email → portal task sync (routes/emailtasks.js — 6 Nov 2026)
Reinstates the old Grok "emails I need to reply to" bot, but **server-side in
mostlane-api** (Jamie: "via Claude and my existing systems"). The old setup kept
breaking from a lost token + a fragile external cron; both are gone here — the task
write is in-process (no token) and it hangs off the existing 5-minute cron (no
external scheduler). **READ-ONLY against email** (never sends/moves/flags/deletes).
- **Schedule:** `sweepUnrepliedEmails(env,ctx,tid)` runs on the every-tick cron and
  self-gates to **Mon–Fri, Europe/London, on the hour + half-hour, 07:00→17:00
  inclusive** (`inWindow`/`lonParts`); deduped per slot in `emailtasks:state:<tid>`.
- **Reads** jamie@mostlane.com **Inbox + Sent** via Microsoft Graph (`graphJson`
  GET `/users/<mbx>/mailFolders/{inbox|sentitems}/messages`) — the SAME Mail.Read
  app permission the PO invoice sweep uses (no new Graph setup). Groups Inbox by
  `conversationId` → latest message FROM SOMEONE ELSE; a thread counts as **replied**
  when my latest Sent in that conversation is newer than their latest message.
- **Addressed TO me only (6 Nov 2026, Jamie: "if I'm cc'd it doesn't need to be here").**
  `addressedToMe` requires the mailbox to be in `toRecipients` — CC-only / distribution
  -list mail is dropped (the inbox `$select` carries `toRecipients,ccRecipients`).
- **Needs a reply = rules + a little AI (strict).** Deterministic first (in Inbox,
  last 14 days, addressed to me, latest is from someone else, `looksAutomated` drops
  no-reply/newsletters/marketing/bounces/auto-replies **and order/delivery/booking
  confirmations · dispatch/shipping · receipts/statements** by sender local-part +
  subject). Then Claude judges the survivors — **chunked `AI_CHUNK=12` per call** via
  `classifyAll` (small so the forced-tool output never truncates; cap `MAX_AI=60`),
  strict prompt: needsReply=TRUE only when a real person is directly asking/requesting/
  chasing, FALSE for confirmations/notifications/marketing/cold-outreach/FYI/acks,
  "when in doubt choose FALSE". **Safe fallback: a task is raised ONLY when AI
  POSITIVELY returns needsReply — an item AI couldn't classify (call failed, or no
  `ANTHROPIC_API_KEY`) is SKIPPED, never kept.** (The first run on 6 Nov flooded
  because the old single 40-item call truncated → the then-fallback "keep all" let
  marketing/confirmations through; both are fixed.)
- **Tasks:** `externalId = "outlook:<conversationId>"` (ONE task per thread, stable
  across its life). Replied threads → `closeInboundTask` (done, idempotent). Unreplied
  survivors → `upsertInboundTask` `{title:"Reply to <name> — <subject>", detail:summary,
  link:webLink, category:"Emails", date:<received> (→ ref_date = the portal's age pill +
  >7-day ⚠), dueDate}`. No "Nd ·" prefix in the title — the portal owns the age via
  `ref_date`. Assignee defaults to the owner.
- **Re-engaged threads reopen; manual "done" sticks.** Before upserting, the sweep
  clears a task's `admin_task_done` rows ONLY when a NEW inbound message arrived AFTER
  the last done (`MAX(done_at) < latest inbound`). So a task Jamie ticked / that was
  auto-closed with nothing newer stays done; a thread that gets a fresh message after
  being answered comes back. (This is a CONDITIONAL reopen — not the Grok-era
  unconditional one.)
- **Report:** one owner push per run ONLY when something changed (created or closed);
  silent otherwise. On a Graph read/auth failure it records the error + pushes the
  owner ONCE per 12h ("Email-task sync paused — couldn't read the mailbox: …") rather
  than failing every slot; self-heals when creds are fixed.
- **Config** app_config `emailtasks:<tid>` = `{enabled (default ON), mailbox
  (jamie@mostlane.com), days (14)}`. **Endpoints (FullAccess):** GET
  **/email-tasks/status** (config + last-run result + graph/AI configured), POST
  **/email-tasks/run** (manual catch-up = a forced slot), POST **/email-tasks/config**.
- **GO-LIVE:** needs the Graph app's **Mail.Read** to cover **jamie@mostlane.com** (if
  an Exchange ApplicationAccessPolicy scopes Graph read to only some mailboxes, add
  jamie@; the status endpoint / the one-off "paused" push will say if a read is
  refused). Nothing else to deploy — it's on by default and fires in the next working
  -hours slot. **TODO/next:** a small page/card for the status + manual run (only the
  API endpoints exist now); optional per-run summary in the notification feed.

## Notifications system
- **🔄 Hard refresh (Aug 2026)** — portal-config `hardRefresh()` gives users
  the closest thing to Ctrl+Shift+R without leaving the app: deletes every Cache
  Storage cache, `registration.update()`s the service worker, re-fetches the
  core shell (portal-config/portal.css/auth/device-auth + current page) with
  `{cache:"reload"}` to punch through the browser HTTP cache, then reloads.
  **How it's triggered depends on the device** — `window.matchMedia("(pointer:coarse)")`
  splits them: touch devices (mobile/PWA) get **pull-to-refresh** (drag DOWN
  ≥80px at the top of the page → blue banner "↓ Pull to refresh" → "↻ Release
  to refresh" → same routine on release; 60% resistance, HTML gets
  `overscroll-behavior-y:contain` to stop Chromium's own soft reload fighting
  the gesture); desktops keep the small fixed **🔄 button** BOTTOM-LEFT (so it
  never covers a ‹ Back link or a full-screen photo's ✕; lifted above the
  field-app `.tabbar` when present; `env(safe-area-inset-bottom)`-aware). Skipped
  on the same set of pages (auth/sign/my-day/programme-view). Same underlying
  `doHardRefresh()` for both. The user-facing cure for "my phone is stuck on an
  old version" — no button-hunting required on mobile.
- **Notification bell / feed (Aug 2026)** — a Facebook-style 🔔 injected by
  portal-config.js (`notifBell()`, fixed top-right, `#mlBell`). **It lives ONLY
  on main.html (Aug 2026)** — it used to float top-right on EVERY page and
  covered full-screen photo/doc close (✕) buttons in the field app; the same
  applies to the 💬 chat bubble (`chatWidget()` also gated to main.html only).
  A durable per-user history of every notification:
  each event that fires a push is ALSO written to a feed row, so the bell is
  complete even if the phone never enabled push. **Mechanism:** `push.js
  sendToUser()` calls **`recordNotification(env,tid,user,{title,body,url,tag})`**
  FIRST (before the VAPID/subscription early-returns), writing to table
  **user_notifications** (self-migrating; id/tenant/username/title/body/url/tag/
  created_at/read_at; capped to newest 120/user). `sendToPermission` fans out →
  one row per recipient automatically. **Chat messages are EXCLUDED** (tag
  `msg:`/`grp:` skipped — they have the 💬 chat-widget bell). Each feed item links
  to its push `url` (the job, the signed memo, the holiday, the van score…) so
  clicking takes the user straight to the thing. Routes (portal.js, any session,
  own rows only; audit-skipped): **GET /notify/feed?limit=** (items + unread),
  **GET /notify/feed/count** (cheap badge poll, every 45s), **POST
  /notify/feed/read** `{id}` or `{all:true}`. Opening the panel marks all read
  (clears the red badge); a "Mark all read" button too. Icons derived client-side
  from tag/url/title (`iconFor`). NB the bell is the read-back history; the
  blocking attention gate + red tile badges are unchanged and separate.
  **Actionable alerts — stay outstanding until DEALT WITH (Aug 2026):**
  `user_notifications` gained **`actionable`** (0/1) + **`resolved_at`**. An alert
  sent with `actionable:true` (per-item tag) stays OUTSTANDING for every recipient
  — bold + amber "Needs action", always counted, NOT cleared by opening/clicking —
  until the underlying item is dealt with. **Outstanding = `resolved_at IS NULL AND
  (actionable=1 OR seen_at IS NULL)`** (portal.js feed/count + feed). On resolution,
  **`push.js resolveNotificationsByTag(env,tid,tag,{title,body})`** stamps resolved_at
  + read + seen on EVERY recipient's row AND rewrites it to the outcome ("Dave's
  holiday — ✅ approved by Jamie"), so it drops off everyone's outstanding list and
  sits read in each log. (`markNotificationsReadByTag` is now a thin wrapper.) Wired:
  on-hold (`hold-approve:<jobId>`), holiday (`holiday-admin:<id>`), transfers
  (`asset-transfer:<reqId>`); the actor's own follow-up notice uses a DIFFERENT tag
  (`hold-decided`/`holiday-decision`) so it's untouched. Client: portal-config bell
  renders outstanding items amber, opening never dismisses them, the badge = count
  of still-outstanding actionable items (openPanel + Mark-all-read both respect it).
  **Re-reminders (cron, push-only via `remindUser`/`remindPermission` — no new feed
  rows):** on-hold chased **every ~10 min** (`sla.remindPendingHolds`, gated
  `minute%10<5`); holiday + transfer chased **daily ~08:00 London**
  (`holidays.remindPendingHolidays` + `assets.remindPendingTransfers`, deduped via
  app_config `approvals:dailyReminded:1`). To extend: send with a per-item tag +
  `actionable:true`, resolve with an outcome, and add a reminder sweep.
- Red badges on tiles (main.html) + sidebar (portal-config) from
  /asset/transfers/pending-count, /holiday/my (unseen decisions),
  /holiday/all (pending + staff cancellations). "Seen" markers are per-USER
  via /prefs (server), mirrored in localStorage (newer timestamp wins) — so
  dealing with something on one device clears it on all devices.
- **Van-check badge drill-down (Aug 2026)**: the Vehicles tile / sidebar badge
  (`/vancheck/attention`: driver's own `mineDue` + admin `missing.length`) is now
  MIRRORED onto the **"Van Checks" button inside vehicles.html** (`#vanChecksBtn`,
  same count). The admin "missing this week" portion clears once they open
  **van-checks.html** for the week — a per-user seen marker **`vcSeen`** (=/prefs
  the server's `week` string + localStorage `mostlaneVcSeen` mirror, newer wins),
  applied in main.html (tile + note), portal-config.js (sidebar) and vehicles.html
  (button); van-checks.html writes it on load. The driver's own `mineDue` is NOT
  cleared by viewing (it clears when they submit their check). Week-scoped, so it
  re-appears next week. No worker change (/prefs merges arbitrary keys).
- **Whole-app van-check lockout (`van-check-gate.js`, Sep 2026)** — the main.html
  attention gate below is OFFICE-home only; field engineers land on route.html →
  engineer-jobs.html and never pass through it, so a missed weekly van check used
  to stop nothing (only route.html's dismissible red banner). `van-check-gate.js`
  (loaded AFTER portal-config on route/engineer-jobs/inbox/you AND **main.html** —
  Jamie: "block the whole app" — NOT van-check.html,
  the escape) shows an unavoidable full-screen navy overlay when **GET
  /vancheck/attention** reports **`mineDue && overdue`**, with one "Do my van check
  now →" button to van-check.html. Scope = the WEEKLY assigned-van check only;
  `mineDue` already folds in opt-out / admin mute / no-van, so those drivers are
  never blocked. **Fails OPEN** (no token, API error, bad reply → no block — an
  engineer must never be locked out by a glitch/weak signal), skips iframes, and
  re-checks on pageshow/visibility so it clears itself once the check is in. The
  admin escape for a driver who genuinely can't is the existing van-checks.html →
  skip (`/vancheck/skip`). **View As = PREVIEW:** while the owner impersonates a
  field engineer the block STILL shows (against the impersonated driver's real
  `mineDue`/`overdue`, so it can be verified) but is DISMISSIBLE — a "✕ Close
  (preview)" button so the owner is never trapped behind a full-screen overlay that
  would otherwise cover the return bar. A real engineer on their own login gets the
  hard, non-dismissible block (no close button). (Earlier it skipped View As
  entirely, so the owner could never see it fire.) **On main.html it sits at
  z-index 2147483600 — ABOVE main's own attention gate (99999) — and only fires
  for a field engineer who is `mineDue && overdue`, so office users (no assigned
  van → `mineDue:false`) are never blocked on their own home page.**
  **Snooze until the deadline, then the block:** the gate fires ONLY when `overdue`
  (the deadline has passed) — before then there is no hard block, so the reminder
  stays snoozeable (main.html's attention gate / route.html's banner).
  **Admin override — lift the lockout without marking it done (30 Sep 2026):**
  distinct from skip (marks the week "Not required") and Off (drops the driver
  from the cycle), an admin can lift ONLY the block for one driver for the current
  week while the check stays outstanding + snoozeable. Stored in app_config
  **`vancheck:lockoutwaive:<tid>`** = `{username: week}` (auto-pruned to the current
  week, so it self-expires); **POST /vancheck/lockout-waive** `{username, week?,
  waived}` (**FullAccess only** since 23 Oct 2026 — Vehicles users see the "lockout lifted" pill but get no Lift/Restore button and a 403) sets/clears it. `/vancheck/attention` returns
  **`lockoutWaived`** (mineDue stays true — still badged) and the gate blocks only
  on `mineDue && overdue && !lockoutWaived`; `/vancheck/week` returns `lockoutWaived`
  per driver. Surfaced on **van-checks.html**: a **🔓 Lift lockout** button on any
  overdue-and-missing driver row (→ "lockout lifted" pill + Restore). `_headers`
  no-cache + SW `mostlane-v141`, `van-check-gate.js?v=4`. Test
  `scratchpad/vcgate-test.cjs` (Playwright, 12 cases). NB the dormant
  `DAY_START_CHECK=false` in route.html/engineer-jobs.html is a SEPARATE clock-on
  gate, unrelated to this.
- **Attention gate** (main.html): phones get a BLOCKING overlay listing
  outstanding items (no dismiss button); desktop gets a dismissible corner
  panel (sessionStorage sig). "💤 Remind me later" = 4h snooze, max 2 per
  notification (identified by page+count; counts shared across devices via
  prefs), then enforced. A note may carry **`maxSnooze`** to override the 2×
  default (the **van handover** uses `maxSnooze:1` — one 4h snooze then
  enforced). **The weekly van-check note is TIME-gated, not count-gated**
  (`timeGated:true` + `snoozeUntil` = van-check `dueAt` − 2h): the driver can
  keep snoozing right up to 2h before the deadline however many times, then it's
  enforced; each snooze is capped (`dueMs`) so it can't bury the reminder past
  the deadline, and an OVERDUE check (`snoozeUntil:0`) is never snoozable.
  `itemCanSnooze(i,now)` is the shared rule. Every shown/snoozed/opened/dismissed is POSTed to
  /notify/log → viewer notify-log.html (FullAccess, linked from Users Admin)
  — proof against "mine never showed that".

## Messaging (office ↔ engineer, routes/messages.js)
1:1 direct messages **+ an "Office" group chat**. Tables **messages**
(id/from/to/body/at/seen/**thread_key**) + **message_typing** (upserted "X typing
to Y" markers) + **group_reads** (per-user read position in a group thread) —
self-migrating (`thread_key` added by ALTER; group_reads CREATE IF NOT EXISTS).
Endpoints: GET /messages/unread, /messages/threads, /messages/thread?with=&since=
(returns messages + **typing** [other typed <6s] + **readUpTo** [highest id of MY
msgs they've read]), POST /messages/send {to,body,opId} (fires web push to the
recipient), /messages/read {with}, /messages/typing {to}. **Admin moderation
(FullAccess only): POST /messages/delete {id}** (remove one message) +
**POST /messages/thread-delete {with}** (wipe a whole conversation) — surfaced
in the office widget as a 🗑 on each message + a 🗑 in the thread header.
**Delete is a SOFT-delete** (messages.deleted/deleted_by/deleted_at columns,
self-migrating): hidden from every everyday view (all reads carry
`COALESCE(deleted,0)=0`) but the row is KEPT so the owner-only Chat History can
still show it. **Chat History (OWNER ONLY, env.OWNER_USERNAME "Jamie Line"):
GET /messages/history?user=<u>** returns that person's every conversation
(1:1 + group threads keyed to them) grouped, INCLUDING deleted messages tagged
who/when removed. Page **chat-history.html** (owner-gated client + server; linked
from users-admin.html "🕵️ Chat history", shown only to the owner) — pick a
person → collapsible per-conversation cards, deleted lines struck-through in red
with "deleted by X"; message-body text search.
- **Group chat ("Office")** — config in app_config `chat_groups` (defaults to one
  group `{id:"office", name:"Office", members:["Joanna","Tanya","Megan","Chloe"]}`;
  `loadGroups` resolves member names → canonical usernames via the users table by
  username / first_name / "first last", 2-min cache). Model = **per-engineer
  thread**: each engineer has their OWN Office conversation; all group members see
  it and any can reply. Storage reuses `messages` with `to_user="@office"` +
  **thread_key = the engineer's username** (the reply from a member carries the
  same key). Per-user unread via `group_reads` (last_id read, ON CONFLICT MAX).
  Endpoints: **GET /messages/groups** (groups the caller can see), **GET
  /messages/thread?group=<id>&key=<engineer>** (visibility: a group member sees
  every thread, an engineer sees only key===me; returns isGroup/group/key/name/
  members + messages tagged `from`), **POST /messages/send {group,key,body}**
  (member ⇒ key required; engineer ⇒ key forced to self; pushes every member +
  the engineer, minus the sender). /unread and /threads fold group unread/threads
  in. **Read receipts are NOT shown in group threads** (member label shown instead).
- **Engineers** — the field app's **inbox.html** "Messages" tab (bottom nav).
  Compose is **"✉️ New message"** → a picker (`openPicker`): **"Office" pinned at
  the top (👥)** then a searchable list of all users; sending to Office is the
  per-engineer group thread above. Thread modal **live-polls** (3s) for new lines
  + shows "…is typing"; group lines carry the sender's name. **No read receipts
  shown to engineers** (by design).
- **Office** — a floating **live-chat widget** (**chat-widget.js**), injected
  portal-wide by portal-config.js for office users (skips field/Story users and
  the field-app pages). Bottom-right launcher with an unread **red badge**;
  panel = conversation list (Office group threads shown with 👥) ↔ thread ↔
  **✎ new** (pick any user). Live via polling (open thread every 3s, badge/list
  every 15s); typing indicator + ping.
  **Read receipts ("✓✓ Read" / "✓ Sent") are shown to ADMINS (FullAccess) only**
  — `IS_ADMIN` gates their display; engineers/end users never see them (and
  group threads never show them). Web push still delivers an OS notification +
  the badge when the widget is shut.
"Live chat" = short polling (feels instant while open) + web push when closed;
no WebSockets/Durable Objects. chat-widget.js is `?v=2` + in the _headers no-cache
list. `since`-based delta polling keeps it cheap. Bubble layout is flex-column
(`.mlc-row` / `.mlc-line`) — matches inbox.html's proven mobile pattern (an
earlier inline-block bubble stacked one char per line on iOS Safari).

## Company memos (routes/memos.js + notification-centre.html + memo-sign.html)
Admin (FullAccess) writes a memo in the classic **To/From/Cc/Date/Re + body**
format (matches Jamie's example), **saves DRAFTS**, then **sends company-wide**.
Managed entirely from **notification-centre.html** ("📢 Company memos" card:
compose, drafts & sent list, per-memo "Who signed"). A sent memo:
- **pushes every active user** (web push, url→memo-sign.html);
- shows an **UNAVOIDABLE, non-dismissible, non-snoozable blocking overlay**
  (`memoGate` in portal-config.js, on every page except the sign page + auth
  pages — `GET /memos/pending`) linking to **memo-sign.html**;
- **memo-sign.html** renders the memo, requires an "I have read & understood"
  tick **plus a drawn signature**, then `POST /memos/ack` files a
  signed-acknowledgement **PDF into the signer's My Documents › "Memos"**
  (R2 `staffdocs/<tid>/user/<user>/Memos/`, via lib/pdf.js — text-only, the
  drawn signature PNG is stored alongside at `memos/<tid>/<id>/<user>.png` as the
  admin record). The **author is auto-acknowledged** on send (not gated, counts
  as signed, no PDF filed for them).
**Targeting + logo + cleanup (Aug 2026):** a memo sends to **everyone OR selected
people** (`memos.recipients` = JSON usernames, null=everyone, self-migrating;
notification-centre.html has a searchable checkbox picker). /send pushes only the
recipients; /pending shows a memo only to its recipients; /status + signed/total
are relative to recipients; /ack rejects a non-recipient. **Deleting a memo also
purges the filed acknowledgement PDFs + signature PNGs** (via memo_acks.doc_key/
sig_key) so a test memo cleans up from everyone's My Documents. /status returns a
signed `doc` URL per signer → "Who signed" links each name to their signed copy.
The **acknowledgement PDF now carries the Mostlane logo**: `lib/pdf.js` gained
JPEG image embedding (`doc.image(bytes,x,yTop,w,h)` → DCTDecode XObject; `bytes()`
rewritten to assemble binary chunks so image streams stay byte-exact; text-only
output unchanged; `jpegInfo` exported), and `lib/logo.js` holds the logo as a
baseline-JPEG base64 (2000×798). **The signer's DRAWN signature is embedded ON the
PDF** (JotSign-style) + an audit line with **date + IP address**: memo-sign.html
captures the white-bg signature canvas as a **JPEG** (`toDataURL("image/jpeg")`) so
the worker can embed it; /ack captures `CF-Connecting-IP` into a new `memo_acks.ip`
column (self-migrating) and passes `{sigJpeg, ip}` to buildMemoPdf. An old client
that still sends a PNG signature stores fine but isn't embedded (graceful — falls
back to the text line). **docviewer.js ext detection fix:** a filed doc named
"Memo — Test" (no extension) with the real name in the `?key=` param now detects as
a PDF (ext() checks name → url path → key param), so Open renders it in the modal
(which already has a ⬇ download in its top bar) instead of the "can't preview"
fallback. docviewer.js bumped to `?v=3`. My Documents (my-documents.html) already lets Full Access pick any
user + delete (server /staff/doc-delete is Full-only — no other role can delete
personal docs); a per-row ⬇ download was added.
Tables **memos** (draft/sent + the header fields + body + recipients) and **memo_acks**
(tenant/memo/user PK; signed_at, doc_key, sig_key) — self-migrating. Routes
(FullAccess unless noted): POST /memos/save (draft upsert), /memos/send,
/memos/delete, GET /memos/list (+signed/total), GET /memos/status?id= (who
signed / who hasn't); **any session**: GET /memos/pending, GET /memos/one?id=,
POST /memos/ack. "Memos" is a default staff-doc category (hrdocs). memo-sign.html
is in the _headers no-cache list.

## Signable documents (routes/documents.js + documents-admin.html + document-sign.html — Aug 2026)
The portal's own **document-signing** system — replaces Jotform Sign. A **generalisation
of Company Memos**: a memo is a typed body; a signable document is a **prepared, reusable,
branded document** kept in a **library**, sent to chosen users to read + sign, with the
signed PDF filed to their **My Documents › Agreements**. Reuses the memos/sign patterns,
`lib/pdf.js` + `lib/logo.js`, the My Documents R2 layout (`staffdocs/…`), push.js, filesign.js.
- **House style — ONE shared renderer `lib/signdoc-pdf.js`** (`buildSignDocPdf({ref,title,body}, sig)`)
  so every document looks the same (matches the Mostlane Annual Leave policy example):
  Mostlane logo top-left of page 1, a **"COMPANY CONFIDENTIAL"** running header, a footer
  with **Document ID + Page X of Y** (stamped after layout via the new `PdfDoc.textOn`/`lineOn`
  helpers, so page numbers know the total), navy headings, then a **signature block** with
  BOTH the issuer's and the signer's signature + dates + an IP/device audit line. Body markup
  is plain text: `# H1`, `## H2`, `- bullet`, `---` rule, blank line = gap, else paragraph.
- **Issuer auto-signature:** the admin draws their signature ONCE (documents-admin → "My
  signature"), stored in R2 `docsig/<tid>/issuer/<user>.jpg` + remembered in app_config
  `doc:issuersig:<user>`. On **send**, the document is auto-stamped with that signature +
  the admin's name + the send date — no re-signing per document. (Send is refused with a
  clear message until a signature is saved.)
- **Send to chosen users:** pick a library doc + one or many recipients (searchable picker,
  reused from the memos pattern). Each recipient gets a **pending** `doc_sends` row (snapshotting
  title/body/issuer at issue time so later library edits never change an issued doc) + a push
  (`/document-sign.html?id=<sendId>`, tag `doc:<id>`).
- **Recipient signs:** document-sign.html renders the snapshot body (`#`/`##`/`-`/`---` → HTML),
  shows "Issued by … on …", captures a drawn **JPEG** signature (auto-dated to the sign day),
  POST /documents/sign → builds the final branded PDF (issuer + signer signatures), files it to
  `staffdocs/<tid>/user/<me>/Agreements/…`, marks signed, captures **IP (CF-Connecting-IP) +
  User-Agent**, and pushes the issuer "✅ Document signed".
- **My Documents pending list:** my-documents.html shows a "✍️ Documents to sign" card at the
  top for every user (GET /documents/pending) linking to the sign page. **Non-blocking for now**
  — notifications/blocking pop-ups/deadlines are a deliberate follow-up (hooks left in place).
- **Tables (self-migrating):** **doc_templates** (id/tenant/ref `MOS-DOC-####`/title/body/archived/
  timestamps) + **doc_sends** (one row per (template,user): status pending|signed, issued_by/at,
  issuer_name/sig_key, title_snapshot/body_snapshot, signed_at, signer_ip, signer_ua, doc_key,
  sig_key; UNIQUE (tenant,template,username) — re-send re-opens). `ensure()` also adds
  **"Agreements"** to the My-Documents category list so the filed copies show.
- **Endpoints** (mounted /documents; FullAccess to manage, any session for own): POST /documents/template
  (create/update — assigns ref on create), GET /documents/templates (library + counts + hasIssuerSignature),
  POST /documents/template-delete, GET/POST /documents/issuer-signature, GET /documents/preview?id= (admin
  PDF, issuer sig only — opened as an auth'd blob, NOT a public link), POST /documents/send {id,recipients[]},
  GET /documents/status?id= (signed/pending, signed rows carry a signed /staff/doc link), GET /documents/pending
  (mine), GET /documents/one?id= (recipient/admin), POST /documents/sign {id,signature}. No new PUBLIC_ROUTE —
  the signed PDFs are served by the existing signed `/staff/doc`. Entry point: **my-documents.html** (Full-access admin bar) "📄
  Manage & send documents" → documents-admin.html (lives with the other document builders, NOT under
  the notification centre). The Portal User & Data Protection Agreement is seeded as library doc #1
  (MOS-DOC-0001). documents-admin.html + document-sign.html are in the
  _headers no-cache list. **TODO/next:** blocking gate + deadlines + notifications; seed the Portal User
  Agreement + Annual Leave policy as starter library docs; optional PDF-upload path (append a branded
  signature page to an uploaded PDF).

## Activity log (audit trail)
Server middleware records every state-changing request automatically (covers
all current AND future pages); portal-config beacons page views. Middleware also
captures the **`ref`** column = the portal page the action was fired from (from
the Referer, lazily ALTER'd onto audit_log) and a richer `detail` (curated body
fields incl. reg/description/date/amount/cost/priority/category/site/litres/
mileage… — never message bodies/secrets, joined with " · "). Viewer
**activity-log.html** (FullAccess): person/period/actions-vs-views filters,
text search, **big FRIENDLY map (~130 endpoints — fleet/vancheck/office/costing/
messages/push/… ; add new endpoints there so nothing shows a raw "POST /…")**,
each action shows a plain-English label **+ its subject inline** (from the detail,
e.g. "Updated a site — **0125 Lee-On Solent**") **+ "on <Page>"** (from `ref`) and a
humanised detail line (`niceDetail`/`DKEY`: `reg=`→"Vehicle", `cost=`→"£"…).
**Every message is CLICKABLE** (`linkFor`): to the page it was fired from (`ref`)
else an action→page map — so you can jump straight to the thing that changed.
**Before → after notes:** a handler can attach an **`X-Audit-Note`** response header
(URI-encoded) with a ready-made human line; index.js's audit middleware stores it
verbatim as `detail` (in preference to the raw body fields). Wired into
**`/update-site`** so a rename logs `0125 Lee-On Solent — name "0125 Lee-on-Solent"
→ "0125 Lee-On Solent"` (compares the merged-over old row; also covers number/
postcode/address/phone/contact). `niceDetail` passes any `→` fragment through as-is.
**Burst grouping:** consecutive events by the SAME user with the SAME friendly
action (views grouped per-user) collapse into ONE expandable `<details>` group once
a run hits **3+** (e.g. "📍 Updated a site × 200"), with a time span — so one busy
user updating hundreds of sites never buries everyone else; short runs stay inline.
Failed actions flagged red. Linked from Users Admin + Device Management top bar —
deliberately NO menu tile. 12-month retention. **To add before→after to another
endpoint:** set the `X-Audit-Note` header on its response (see sites.js update-site).

## Portal health watchdog + AI code review (Aug 2026)
Two automatic, always-on quality checks — one for the LIVE system, one for the CODE.
- **Live watchdog** (`routes/health.js` + `health.html`, 🩺 tile + sidebar, `__fullOnly`).
  Folded into the existing 5-min cron — NO separate worker. Three signals:
  (1) **Synthetic probes** every tick (`runHealthChecks`): D1 `SELECT 1`, core tables
  (users/sla_jobs/sites/vehicles/app_config counts), R2 JOB_FILES + ASSET_BUCKET
  `.list`, and optional PO_DB / SITELOG_DB — each timed. Latest snapshot stored in
  app_config `health:lastrun:<tid>`. (2) **Real 500 capture**: index.js's top-level
  `catch` calls `health.recordEvent(kind:'error')` for every server error a user hits.
  (3) **Slow-response capture**: index.js times every request and records
  `kind:'slow'` when a response exceeds `SLOW_MS` (2500ms; /health/* excluded so the
  dashboard's own polling can't pollute it). Table **health_events** (self-migrating,
  pruned ~30 days; the ONLY new D1 table). **Alerts**: `maybeAlert` pushes the owner
  (`OWNER_USERNAME`) via `sendToUser` when a probe fails OR ≥8 errors land in 15 min —
  deduped per problem-signature to once/hour so a 5-min cron is never a siren. Routes
  (FullAccess): GET /health/status (dashboard: probe snapshot + error/slow aggregates
  24h/7d + top error/slow endpoints + recent events), GET /health/events, POST
  /health/run (manual re-probe). health.html auto-refreshes every 60s. NB the bare
  `/health` liveness JSON in index.js is unchanged — the routes are under `/health/`.
  **To watch a new dependency**: add a probe to `probeList()`. **To flag a new event
  kind**: call `recordEvent` from the relevant handler.
- **AI code review** (`.github/workflows/ai-code-review.yml` + `tools/ai-code-review/
  review.mjs`) — a GitHub Action (NOT the worker: a worker can't read its own source).
  Runs nightly (02:00 UTC, last-day changes), on every push to `main` (that push's
  diff), and on-demand (Actions → Run workflow, recent|full). Dependency-free Node:
  raw fetch to the Anthropic Messages API (model `claude-opus-5`, override with repo
  var `ANTHROPIC_MODEL=claude-sonnet-5` to cut cost) reviews changed source (capped 30
  files / 260 KB) for correctness bugs / efficiency / missing auth, returns JSON
  findings, and opens a GitHub issue (label `ai-code-review`) when it finds something
  (manual runs always open one). **Setup Jamie must do once**: add repo secret
  `ANTHROPIC_API_KEY` (Settings → Secrets and variables → Actions) — GitHub Actions
  secrets are SEPARATE from the Cloudflare worker secrets, so the key must be added
  there too. Fails SOFT (no key / API error → skips, exits 0, never breaks a deploy).
  Findings are AI-generated — verify before acting.
- **AI AUTO-FIX (cautious, no-merge)** (`.github/workflows/ai-auto-fix.yml` +
  `tools/ai-code-review/autofix.mjs`) — nightly (02:30 UTC) + on-demand. Asks Claude
  for fixes to the WORKER code changed in the last day, applies ONLY the ones marked
  confidence=high + risk=small as exact single-occurrence text replacements, then a
  HARD GATE: `node --check` every changed file + rebuild `dist` — if anything fails it
  `git checkout`s the lot and opens an issue instead of shipping. On success it commits
  `[ai-autofix] …`, pushes to `main` (deploys via Workers Builds) and opens a
  "✅ Auto-fixed…" issue carrying the exact `git revert <sha>` undo, plus a phone push.
  **SCOPE IS DELIBERATELY NARROW:** worker/src/**/*.js only (never the HTML pages), and
  **PROTECTED files are never auto-edited** — index.js, lib/auth.js, routes/auth.js,
  devices.js, users.js, push.js, health.js, wrangler.toml, *.sql (those still surface as
  review issues). HTML is excluded on purpose: a push by the default GITHUB_TOKEN does
  NOT trigger GitHub workflows (so no fix→review loop, and no Pages rebuild), but
  Cloudflare Workers Builds is a separate webhook so worker pushes DO deploy. **Phone
  ping** = the worker's token-gated public **POST /health/notify** (reuses
  `JOBS_INBOUND_TOKEN`, verified in-handler, sends `sendToUser` to `OWNER_USERNAME`);
  the Action passes `secrets.JOBS_INBOUND_TOKEN`, failing soft (the issue is the
  guaranteed record) if it isn't set as a GitHub secret. To WIDEN scope: relax
  `inScope`/`PROTECTED` in autofix.mjs — but keep auth/permissions/routing protected.
- **Data-integrity catalogue** (health.js `INTEGRITY_CHECKS` + `runIntegrityChecks`,
  **ONCE WEEKLY — Sunday ~03:00 UTC** on the cron (`getUTCDay()===0 &&
  getUTCHours()===3`) — was hourly, but its correlated NOT-EXISTS joins are the
  worker's heaviest read source (compliance_stores × sites alone ≈ 600k
  row-reads), so hourly blew past D1's free-tier 5M/day limit; weekly is plenty
  since integrity drifts slowly, and admins can still run it on demand via
  /health/run. The lightweight liveness probes (`runHealthChecks`) still run
  every 5 min — they're what actually catch + alert on an outage). The "do all
  the areas actually JOIN UP?" layer:
  ~20 declarative invariants, each a COUNT of VIOLATING rows against the central D1
  (0 = healthy), written against the REAL schema. Covers Fleet (assignments/maintenance/
  odometer/fuel/user-van → real vehicle & user), SLA (segments→jobs & users, job→site
  by numeric store code, empty status, runaway-open segments), People (push/devices/
  timesheets→users, active users with no password), Holidays (bookings→users, bad date
  range), Compliance (stores→sites, Co-op link). Each scans a whole table, so ~20 rules
  = tens of thousands of row-level checks per run. Defensive: a rule that throws (missing
  table/column) is marked `ok:null` (n/a), never a false pass/fail. Snapshot in app_config
  `health:integrity:<tid>`; surfaced on health.html grouped by area + folded into the
  "N/N checks passing" headline. **ADD A CHECK** = push one `{id,area,label,sql}` (sql
  returns column `n`, one `?` bound to tid). NB the site↔job and segment↔job checks find
  REAL drift on the live DB (9 orphan job sites, 2 orphan segments at build time).
- **Alignment / centralisation linter** (`tools/alignment-check/check.mjs` +
  `.github/workflows/alignment-check.yml`, nightly + on push + on-demand). Deterministic,
  NO AI/cost. Parses the worker's real route table from index.js, then checks EVERY portal
  page: (1) **centralisation** — does it hardcode a legacy `*.jamie-def.workers.dev`
  worker instead of the central MOSTLANE_API? Split into `bridged` (still works via
  portal-config's rewrite bridge — medium) vs `retired` (an old worker being
  decommissioned — high); (2) **config version** — is it on the majority
  `portal-config.js?v=N` or a stale one; (3) **status-bar cap** — loads portal-config but
  missing `viewport-fit=cover`; (4) **endpoint reality** — for central-only pages, every
  authFetch/apiFetch path maps to a real route (legacy-host pages are skipped here since
  their paths are relative to that host — already flagged by #1). Opens an `alignment-check`
  issue listing drift. At build time it found 17 pages on retired workers (the old
  Hours/Timesheet/vehicles workers) + 25 on bridged legacy hosts. This is the "all pages
  point at the centralised database" check. Report-only — never auto-edits (legacy pages
  are migrations, not one-line fixes).

## Auto-day job-duration estimation (sla.js + sla-scheduler.html + job-durations.html — Aug 2026)
Auto-make-a-day now ALLOCATES a realistic on-site time per unscheduled job instead of a
flat 60 min, and shows everything in **hours+minutes** (`optFmtMins`); day target raised to
**~9h door-to-door** (`dayMinutes` 540, the 8–10h band). Duration per job, best source first:
1. the job's own **set `durationMinutes`** (a typed length always wins);
2. an **AI estimate** — `aiEstimateDurations(env, metas)` batches the day's un-set jobs (≤40
   per call, parallel chunks) to Claude via the shared `anthropicTool` helper (forced
   `set_durations` tool → `{id,minutes}`), reading each job's description/trade/priority;
   **cached per job in app_config `sla:aidur:<tid>`** so a job is estimated once (POST
   `/sla/duration-clear-ai` forgets them). Fails soft → falls back to;
3. a **learned historical typical** — `estimateJobDurations(env,tid)` medians the MEASURED
   actual on-site time (last `In Progress`→`Complete` in `statusHistory`), preferring
   measured over set-durations (which were a uniform 40m placeholder), refining per priority
   at ≥5 samples, bounded 30–240m, default 90m; 5-min isolate cache.
`autoScheduleDay` returns `durModel` + `estimatedCount` + `aiUsed`/`aiSource` + `overruns`;
legs carry `estimated`/`aiEstimated` (shown "(AI)"/"(est)"). **Overrun learning:** a job whose
actual ran >1.5× (and >+30m) over its allocated time is flagged, and those actuals feed the
median — so estimates self-correct as engineers tap In Progress/Complete. **Review page
`job-durations.html`** (⏱ Durations button on sla-scheduler, SLA-admin) reads GET
`/sla/duration-insights` (typical + per-priority + overruns + a recent allowed-vs-actual-vs-AI
table). NB **0 jobs are workArea-tagged and only ~9 have measured times today**, so estimates
lean on AI now and sharpen as status-tap history accrues. Reuses the existing
`ANTHROPIC_API_KEY`; no new secret.

## Personalisation
personalise.html (🎨 tile + sidebar; theme.html is now only a redirect — the
old URL got cache-poisoned on phones). 8 accent themes + menu background
(embossed M / 6 light block colours / own photo, client-shrunk to 1600px).
Gated per user by ThemeColour / ThemeBackground permissions (Users Admin →
Personalisation group; FullAccess implies both). Server-side filtering means
revoking a permission reverts that user on their next page load.

## Portal polish layer (Aug 2026)
One pass to make everything feel like one product:
- **POST /batch** (index.js, session-gated): `{paths:[…≤20 GETs]}` dispatched
  through the normal route table in ONE round trip — each sub-handler's own
  permission checks still run; per-path fail-soft. The home hub's `jget()`
  coalesces same-tick cache misses into one /batch (per-path fallback to
  individual fetches). Hub cards load with shimmer skeletons (`.hub-skel .sk`)
  and an all-failed state shows a "↻ Try again" card.
- **MLUI (portal-config.js)**: `window.alert()` portal-wide is now a branded
  toast (bottom-centre, auto-dismiss; a toast fired just before a redirect
  survives onto the next page via sessionStorage `mlToastPending`).
  `MLUI.confirm(msg,{title,okLabel,danger})` = Promise-based styled dialog —
  adopt call-site by call-site (native `confirm()` is synchronous, can't be
  globally swapped). Converted: vehicles resolve-defects, van-checks pause-all,
  tasks-admin delete/grant. Pattern:
  `const ok = window.MLUI ? await MLUI.confirm(...) : confirm(...);`.
- **/portal.css?v=1**: shared design tokens (`--ml-*`) + baseline polish
  (focus-visible rings, uniform button hover/press, tidy desktop scrollbars,
  ::selection, reduced-motion) + opt-in `.ml-card/.ml-pill/.ml-btn/.ml-empty`.
  Loaded BEFORE each page's own <style> (page CSS wins) on the 22 top pages.
  **Include it on every NEW page.**
- **Command palette** (portal-config, desktop): Ctrl/Cmd+K or the Search row
  at the top of the sidebar. Jumps to pages (sidebar's permission-filtered NAV),
  vehicles by reg (→ `vehicles.html?veh=REG` opens the deep-dive) and live site
  search via /ts/sites (→ site-folder.html?site=CODE). Sidebar already
  highlights the current page (`.pn-item.active`).
- **Dead-page cleanup**: 35 retired/unreferenced pages deleted (zero inbound
  links verified across html/js/worker at deletion time). Deliberate redirect
  stubs KEPT: theme.html, sites-register.html, po.html (router). SW cache
  bumped to `mostlane-v71`; portal.css added to the precache shell.

## Help section
help.html — ❓ tile (always visible, incl. Story users) + sidebar item. 50+
task-level SOP guides in a GROUPS array (incl. a **"Vehicles & fleet"** group:
weekly van check, complete a handover, maintenance & costs, checks/handover
history + issues, fuel cards & MPG, cost-to-run + set-up-checks/alerts — the last
two `__fullOnly`; driver guides "always"), each tagged perms:"always" or an
any-of permission list (FullAccess sees all) — users only see guides for what
they can use. 47 staged screenshots in help-img/ (generated headless with
mocked data — people in screenshots are ALWAYS "User 1/2/3", never real or
invented names; regeneration recipes for every page live in the session
scratchpad pattern gen-help-shots*.cjs). Search + tap-to-enlarge lightbox.
Known gap: PO guide is text-only (external code — Jamie may supply a phone
screenshot to embed). **UPDATE THE RELEVANT GUIDE WHENEVER FEATURES CHANGE.**

## Cable Calculator (cable-calc.html + routes/cablecalc.js + lib/cablecalcpdf.js + cable-calc-engine.js — Sep 2026)
A **BS 7671 single-circuit cable-sizing / verification** tool with a branded PDF
report — the ProCert-style calculation flow, v1. Permission **`CableCalc`**
(new PERMISSION_KEYS entry; FullAccess implies) gates the 🔌 Cable Calculator tile
(main.html MAP `CableCalc:["CableCalc"]`) + sidebar NAV + all `/cablecalc/*` routes.
- **Engine `cable-calc-engine.js`** (`window.MLCable.calculate(inputs, data)`) is
  DOM-free + pure, modelled on eicr-engine.js. **Split: COMPUTED vs LOOKED-UP.**
  Computed here (engineering formulae, no copyright): design current
  (Ib = P/(V·pf), ×√3 for 3-phase), the required tabulated capacity
  It = In/(Ca·Cg·Ci·Cc), voltage drop (mV/A/m·Ib·L/1000), R1+R2 (from resistivity
  RHO20 or a supplied mΩ/m, × op-temp factor), Zs = Ze + R1+R2, max Zs
  (MCB/RCBO = Uoc·0.95/(k·In), k=5/10/20 for B/C/D — same Cmin method
  eicr-engine uses; fuses from a supplied deviceZs table), prospective fault
  current, adiabatic min CPC S = √(I²t)/k (k from the standard K_LINE/K_CPC
  constants, caller-overridable). **Looked up from the caller-supplied `data`**
  (the user's OWN manufacturer-datasheet values — NOT reproduced from BS 7671
  Appendix 4 here): tabulated Iz, mV/A/m, and the Ca/Cg/Ci factor tables. A
  missing value is reported as a check with `pass:null` ("no data"), NEVER a
  silent pass. Each check carries its reg (433.1.1 / 523 / 525 / 411.4.5 / 543.1.3).
  Validated against a known worked example (32 A radial: VD 4.67 V, Zs 0.584 Ω,
  max Zs 1.37 Ω, min CPC 2.17 mm²) — see the build session; re-run before touching
  the formulae.
- **Reference data** lives in app_config `cablecalc:data:<tid>` (cables →
  method → csa → {iz, vd}, plus ambient/grouping/insulation/deviceZs). SEED in
  cablecalc.js is **SAMPLE data, flagged `sample:true`** (representative commodity
  cable ratings so the tool works out of the box) — NOT the BS 7671 tables; a red
  banner tells the user to verify/replace it. The **Datasheet data** tab is a
  structured editor (per-cable Iz + mV/A/m grid, factor tables, add cable/size,
  reset-to-sample). Config (company/defaults) in `cablecalc:config:<tid>`.
- **Saved reports** in table **cable_calcs** (self-migrating; inputs+results JSON).
  The **PDF** (`lib/cablecalcpdf.js buildCableCalcPdf(record, meta{logo})`, vector
  A4 on lib/pdf.js — navy header + logo, circuit/installation cards, correction-
  factor strip, striped verification table with pass/fail dots, key-figures block,
  declaration + "checking aid" disclaimer) is an **authed blob** (POST
  /cablecalc/pdf carries the Bearer token → the page opens the blob; NO public
  route). The client computes with MLCable and posts the record it produced — the
  PDF just formats it (one source of numbers, no drift).
- **Endpoints** (`/cablecalc/*`, gate FullAccess|CableCalc): GET/POST /data (+
  /data/reset), GET/POST /config, GET /list, GET /one?id=, POST /save, POST
  /delete, POST /pdf. **TODO/next:** multi-circuit / board schedule; fuse deviceZs
  tables; RCD as a hard check; fold into the compliance chart / job costing.

## CPD training (routes/cpd.js + cpd.html + cpd-admin.html — Oct 2026)
Continuing Professional Development training, **primarily for electricians** — the
record Jamie shows NICEIC at the yearly audit. An admin builds **modules** (reading
material + a short multiple-choice test + a pass mark); an engineer reads the material
(the time they spend is tracked, visibility-aware) then sits the test; **every attempt
is logged per user with the date, time spent, score and pass/fail**, kept for all users
as audit evidence. Permission **`CPD`** (new PERMISSION_KEY; FullAccess implies) gates
the 📚 CPD Training tile (main.html MAP `CPD:["CPD"]`) + sidebar NAV + all `/cpd/*`
learner routes; **admin (modules + the audit report) is FullAccess**. CPD is for FIELD
electricians, so the tile is NOT in the field-user hide list (shows for a field user who
holds CPD). Users-Admin grants it under "Compliance & docs".
- **Tables (self-migrating):** **cpd_modules** (tenant/id/title/category/content/
  pass_mark/min_seconds/questions JSON/active/sort_order/timestamps/created_by) +
  **cpd_attempts** (the audit log — tenant/id/module_id/module_title/category/username/
  started_at/submitted_at/duration_seconds/score/total/correct/pass_mark/passed/answers
  JSON; indexed by (tenant,username,submitted_at)). Questions are
  `[{id,q,options[],answer:<index>}]`.
- **Endpoints** (`/cpd/*`): learner (CPD|FullAccess) — **GET /cpd/modules** (active
  modules + my best-attempt status per module), **GET /cpd/module?id=** (content +
  questions **with the correct answer STRIPPED** — `stripAnswers`, so a learner can't
  read the key from the API), **POST /cpd/submit** `{moduleId,startedAt,durationSeconds,
  answers}` (graded server-side by `gradeAttempt`, logged; returns score/passed/results),
  **GET /cpd/my** (own history). Admin (FullAccess) — **GET /cpd/admin/modules** (all +
  attempt/pass counts + answers), **POST /cpd/admin/module** (create/update; `normQuestions`
  validates — needs text + ≥2 options, clamps the answer index), **POST
  /cpd/admin/module-delete** (removes the module but **KEEPS the attempt history** — the
  audit record survives via the title snapshot), **GET /cpd/admin/report?user=&module=&
  from=&to=&passed=1** (the audit log, filtered; + distinct users/modules for the filters
  + a summary {attempts,passes,totalSeconds}).
- **Time logging (audit-credible):** the learner page tracks **active** reading/test
  seconds (counts only while `document.visibilityState==="visible"` — pauses when the
  tab/app is backgrounded), and the test unlocks only after a per-module
  **`min_seconds`** read time. On submit the server **clamps** the client-reported
  duration to the real wall-clock window (`submittedAt − startedAt + 5s grace`) so it
  can never be inflated. Both started_at + submitted_at are stored.
- **Front-end:** **cpd.html** (learner) = module list with my status (✓ Passed dd/mm ·
  score / Not passed yet / Not started) + "My CPD record"; open a module → read pane
  (markdown-lite render: `#`/`##`/`-`/`**bold**`, escaped first) with a sticky live
  ⏱ timer → "Start the test" (enabled after min read time) → radio questions (submit
  enabled once all answered) → result (score, pass/fail, time spent). **cpd-admin.html**
  (FullAccess, 📘 Modules + 📋 Audit report tabs) = module manager (title/category/
  content/pass mark/min read time/active + a questions builder: add question, add/remove
  options, tick the correct one) and the **audit report** (filters by engineer/module/
  date range/passed-only, summary tiles, a table Engineer·Module·Category·Date·Time·
  Score·Result, and **⬇ Export (Excel)** via `ml-xlsx.js` → an `.xlsx` CPD record for
  NICEIC). One clearly-labelled **EXAMPLE module is seeded** on first load (edit or
  delete it and build your own). `_headers` no-cache on both pages; portal-config `?v=42`,
  SW `mostlane-v143` (new sidebar nav item). Test `node --no-warnings
  worker/tools/test-cpd.mjs` (33 cases: normQuestions, answer-stripping, grading
  incl. reading-only + partial + string-index, + parseYouTubeId/parseTime/parseSegments).
- **YouTube video LESSONS — no-skip, segmented, keep-screen-on (Oct 2026, Jamie's spec).**
  A lesson is an **ordered list of YouTube clips** played in a window in the portal; the
  learner can **pause and go full screen but CANNOT skip**, and the **test only opens
  once every clip has played in full**. Replaces the earlier single-video + min-read-time
  idea (**the "minimum reading time" field is GONE**). cpd_modules gained a **`segments`**
  column (self-migrating; JSON `[{id,start,end}]`, start/end in seconds or null) alongside
  the legacy `video` (a legacy single `video` reads as one clip; `video` now mirrors
  segments[0].id). Helpers (exported + tested): **`parseYouTubeId`** (watch/youtu.be/
  embed/shorts URL or bare id → the 11-char id), **`parseTime`** ("1:30"/"1:02:05"/
  seconds → seconds), **`parseSegments`** (an array of {url,start,end} → clean clips, caps
  12, drops a bad url + an end≤start). shapeModule returns `segments`; /cpd/modules carries
  `hasVideo`+`videoCount` (🎬 card markers). **Admin (cpd-admin.html):** a "Videos in this
  lesson" editor — a row per clip (YouTube link + optional Start/End as m:ss or seconds,
  add/remove), reading material optional; no min-time field. **Learner (cpd.html):** a
  responsive 16:9 player via the **IFrame Player API** with the native controls HIDDEN
  (`controls:0, disablekb:1, fs:0, modestbranding:1, rel:0, playsinline:1`) — so there is
  no scrub bar to skip with — plus our OWN overlay **⏸ Pause / ▶ Resume** and **⛶ Full
  screen** buttons and a "Video N of M" counter. A **▶ Start lesson** overlay kicks off
  playback (the gesture autoplay needs + lets us take the wake lock); each clip is cued
  with `startSeconds`/`endSeconds` (so playback is bounded to the set segment), and on the
  clip's `ENDED` the next clip auto-loads; after the last, `allWatched=true` unlocks the
  test. **📱 "Keep screen on while watching"** toggle (default on) uses the **Screen Wake
  Lock API** (`navigator.wakeLock.request("screen")`), re-acquired on resume + when the
  tab returns to the foreground, released when paused/finished/left. **Never traps the
  learner:** if the JS API is blocked or a clip is private/removed (`onError`, or a 15s
  ready timeout), it DEGRADES to a plain embed (with YouTube's own controls) + a manual
  "✓ I have watched it" unlock. The player is destroyed (playback stops) on moving to the
  test / leaving / back; re-mounted on a retry. The SW skips cross-origin so YouTube is
  never intercepted. Watch time is still logged (visibility-aware + server wall-clock
  clamp). Test `test-cpd.mjs` now 33 cases (+ parseTime/parseSegments).
- **🤖 Draft questions FROM the video — no watching, no writing (Oct 2026, Jamie:
  "I need a way for you to extract questions, I don't want to watch all of these
  videos").** A YouTube video carries a transcript (captions), so the worker fetches
  it server-side (the browser can't — cross-origin) and Claude writes the
  multiple-choice questions. **POST /cpd/admin/ai-questions** (FullAccess)
  `{videoId?/url?, start?, end?, transcript?, count?(1-15,def 5), instructions?}`:
  a PASTED transcript wins; else **`fetchYouTubeTranscript(videoId,{start,end})`**
  (exported) gets the captions. **It tries the InnerTube `/youtubei/v1/player`
  ANDROID client FIRST, then TVHTML5, then WEB (`YT_CLIENTS`) — these answer from a
  Cloudflare datacenter IP without the EU-consent / bot wall that blocks the HTML
  watch page** (the watch-page `captionTracks` scrape is now only the last resort);
  all carry a `CONSENT=YES+1; SOCS=CAI` cookie. The caption download then reads
  json3 (`&fmt=json3`) else the XML (`decodeXmlText` double-decode). Prefers a real
  English track over an `asr` auto one; clips to the clip's own start/end so
  questions come only from what the engineer watches. A video with NO captions
  fails soft with "check the video has subtitles (CC)…" — pasting is a quiet
  one-off fallback, not the expected path. Then the shared local
  `anthropicTool` helper (forced `set_questions` tool → `{questions:[{question,
  options[3-4],answer(0-based)}]}`, transcript capped 16k chars) + `normQuestions`.
  **Fails soft** at every step: no captions / YouTube blocked → `{needTranscript:true}`
  with a message telling the office to paste the transcript (YouTube → ⋯ More → Show
  transcript); no `ANTHROPIC_API_KEY` → "add questions by hand". Nothing is stored —
  the drafts return to the builder for the office to review (wording + the ticked
  correct answer) before saving. Front-end **cpd-admin.html** module editor: a
  "🤖 Draft questions from the video" panel above the questions builder (count +
  optional focus hint + ✨ Draft from video) that appends the returned questions to
  the editor; a paste-transcript fallback box reveals itself when the auto-fetch
  can't read the captions. Reuses the existing `ANTHROPIC_API_KEY` — no new secret.
  **TODO/next:** optional PDF/document
  attach per module (reading material as an uploaded file); per-user printable CPD
  certificate; a yearly "who's done their CPD" reminder; fold into the home-hub.

## EICR / BS 7671 check (eicr-check.html)
Self-contained compliance tool (⚡ EICR Check tile, MAP `EicrCheck:["Compliance"]`,
Compliance|FullAccess; sidebar NAV entry too). NO backend — the PDF is read
in-browser, nothing uploaded. **Primary tab "📄 Verify a PDF"**: drop/upload an
EICR PDF → PDF.js (same unpkg build docviewer.js uses) reconstructs each line by
Y/X position (group-by-Y tol 3, sort-by-X — the schedule table's real columns),
then reports in a **REVIEW-first** layout:
- **Header facts card**: Certificate/Ref number, overall SATISFACTORY/UNSATISFACTORY
  read from the STATED value — `readOutcome()` matches the standalone assessment-box
  line, NOT the footnote "An unsatisfactory assessment indicates … (Code C1)…" that's
  printed on every EICR (the old naive substring test made satisfactory reports read
  as unsatisfactory), falling back to a boilerplate-stripped scan only when ambiguous;
  shown green/red. A **⚠ "Outcome should be UNSATISFACTORY" review** fires when the
  report is marked SATISFACTORY yet has any C1/C2/FI. **Code counting is
  legend-robust** (`isLegendLine`): a line carrying 2+ hazard codes together
  (`C1 C2 C3 FI`), the PASS-key phrase, or a code definition is a KEY/LEGEND —
  stripped before counting, since a genuine observation only ever carries ONE code
  (fixed phantom C1/C2/FI on Tysoft EasyCert & other templates whose reconstructed
  key rows slipped past the earlier exact-line strip and faked an unsatisfactory).
  Also **latest date on the report** (max dd/mm/yyyy), **all signatories**
  (name · role · date — regex `Name (Qualified Supervisor|Electrician|Inspector|
  Tester|…) dd/mm/yyyy`), C1/C2/C3/FI counts + **LIM %** measured over the INSPECTION
  SCHEDULE only (numbered items `5.12 LIM`, not the DB-details / test-result rows
  where LIM/N-A are data — that inflated a clean cert to ~14%; legend rows stripped).
- **⚠ Review section (shown FIRST)**, each item labelled **DB x · CCT y** (e.g.
  "DB 4 · CCT 3L1") with a plain-English reason:
  - **Document logic**: any C1/C2/FI present but marked SATISFACTORY; **no
    signatures found**; **>10% LIM**; **phase-sequence referenced but the job looks
    single-phase** (no L2/L3/TP/400 V).
  - **Codebreaker-style suggested observations** (device-signal scan, C3 + reg
    tags + Copy): **no SPD** (`!/61643/` — BS EN 61643, NOT the "SPD" keyword which
    lives in the form template) → 443/534; **Type AC RCD/RCBO** (`6100[89]|62423 …
    AC`, counted) → recommend Type A re DC-blinding (531.3.3/GN3); **no AFDD**
    (`!/62606/`) → 421.1.7.
  - **Per-circuit checks** from the structured parser: **cable under-rated** (live
    mm² vs a generous clipped-direct capacity table vs the OCPD rating); **CPC not a
    recognised pairing** for the line size (twin-&-earth reduced-cpc table `TE_CPC`,
    checked only in the ≤10 mm² T&E domain — larger = singles/SWA, skipped to avoid
    false positives on legit 16/10 etc.); **2.5 mm² on >20 A but no ring end-to-end
    r1/rn/r2 readings**; **measured Zs > max permitted Zs** (uses the report's own
    stated Max Zs column).
- **✓ Verified results** in a **collapsible `<details>`** below (DB·CCT, cable
  live/cpc, device, Max Zs, measured Zs, tap "row" for raw text).
**Structured schedule parser** (`parseCircuit`) — **layout-aware, handles multiple
EICR programs**: glue `> 200`→`>200`, split to tokens, **anchor on the OCPD BS EN
index** (`60898|61009|60947|61008|3036|88`). Columns at/before the device are stable
across programs — live=iDev-3, cpc=iDev-2, type=iDev+1, rating=iDev+2. The columns
AFTER the device vary, so: **max Zs is COMPUTED** (`218.5/(k·In)`, layout-independent)
and the report's own max-Zs column is then LOCATED by matching that value (`oMax`),
which also identifies the **layout family** — `oMax=4` = a 4-col RCD block follows
(ring r1/rn/r2 at iDev+9..11, the "Tangier Co-op" software), `oMax=5` = RCD-mA
precedes max-Zs (ring at iDev+6..8, the "QuickPDF" software). **Measured Zs = the
first plain number ≤50 after the IR test-voltage token** (250/500/1000) — robust to
whether the IR readings come before or after the voltage. RCD presence = the OCPD is
an RCBO (`61008|61009|62423`). DB·CCT via `designation()` — anchors on the phase
token (L1/L2/L3/TP/SP/N) so it survives leading-column differences. **CPC check flags
only an UNDERSIZED cpc** (larger is safe). The 2.5 mm²>20 A ring-readings check runs
only when the layout was recognised (`oMax>=0`). **Validated against THREE real
reports from TWO programs — Tangier Co-op (SATISFACTORY, 3-phase, 68 circuits) and
two QuickPDF reports (both UNSATISFACTORY, 35 & 51 circuits): all rows parse, measured
Zs ≤ max on every row, signatories + latest date correct, LIM flagged at 11%/15%,
and ZERO false review flags on all three.** New/other software may still need a
family added — add its `oMax`/ring offsets.
Manual reference tabs still present:
**Max Zs** (Type B/C/D MCB/RCBO, computed `218.5/(k·In)` where k=5/10/20 = BS 7671
A2 Cmin-0.95 method; shows tabulated + the 0.8× cold rule-of-thumb, pass/review/
fail; fuses not preset — use Table 41.2/41.4), **RCD & times** (30 mA ≤300 ms@1×/
≤40 ms@5×; Zs≤50/I∆n; Table 41.1 disconnection times; typical Ze), **Insulation**
(Table 61 — 0.5/1.0 MΩ at 250/500/1000 V), **Ring circuit** (r1/rn/rn checks +
expected r2/r1 from CSA + R1+R2=(r1+r2)/4), **Coding** (C1/C2/C3/FI defs +
searchable BPG4 example list + the "unsatisfactory if any C1/C2/FI" rule).
Framed throughout as a checking AID, not a substitute for BS 7671 / a competent
person. Update the values if a new BS 7671 amendment lands.

## Menu gating (main.html)
MAP object: KEY = element id, list = permission names (any-of; FullAccess
sees all). Hardcoded `class="button visible"` = always shown (Logout, Help).
Story users: STORY_ALLOWED set only + pinned "Back to My Day". Personalise
tile gated by ThemeColour/ThemeBackground.
- **Dedicated per-tile toggles (Sep 2026):** **EICR Check** (`EicrCheck: ["EicrCheck"]`)
  and **Chapplins** (`Chapplins: ["Chapplins"]`) each have their OWN permission key
  now — they used to ride the blanket `Compliance` perm, so a Co-op-only compliance
  user saw both. Toggles live in Users Admin (Compliance & docs group). eicr-check.html
  gates on `EicrCheck`; chapplins.html on `Chapplins` (CAN_VIEW/CAN_MANAGE) + the
  worker `chapplins.js canManage` = FullAccess|Chapplins; sidebar NAV perms updated.
  Existing non-FullAccess users need the new toggle granted. **Van Check** now shows to
  a field engineer ONLY when they have a **vehicle assigned** (`user.VehicleAssigned`) —
  an engineer with no van has nothing to check. **CPD** (`CPD: ["CPD"]`, Oct 2026) is a
  dedicated per-tile toggle for electricians' CPD training (📚 CPD Training → cpd.html);
  it is for FIELD users so it is NOT in the office-only field-user hide list.
- **Drag-to-reorder tiles (mobile, Aug 2026)** — iOS-home-screen style: a
  **long-press** (~2.5s — deliberately long so slow taps never trigger it)
  on any visible tile enters "arrange" mode (tiles wobble
  via `.menu-grid.reordering`, a fixed `#reorderBar` "Drag tiles, then Done"
  appears) and immediately grabs the held tile; drag reorders with a pointer-based
  placeholder + edge auto-scroll (same engine as vehicles.html). **Done / the ✕ /
  tapping the background** all save + exit. Order is the DOM order of tile element
  **ids**, saved to localStorage **`mlMenuOrder`** (instant paint via `layoutTiles()`,
  which also re-runs the odd-tile `full-width` rule) AND mirrored to **`/prefs`
  `menuOrder`** so it follows the user across devices (GET on load reconciles
  server→local). Every gated tile plus the always-on ones is movable — Help and
  Logout were given ids (`Help`/`Logout`) so their positions persist; the pinned
  Story "Back to My Day" (`backToMyDay`) is excluded (rank -1, always first). The
  grid is desktop-hidden (sidebar), so this is inherently a mobile feature. No
  worker change — `/prefs` already shallow-merges arbitrary keys (8KB cap).
- **Consolidated tiles (Jul 2026)** — five standalone pages were nested behind
  parents to cut top-level clutter. A merged tile is visible to holders of
  EITHER the parent OR child permission (its MAP key list carries both), and
  applyGate() sets a **per-user dynamic href** (`setHref`) so a child-only
  holder lands straight on the child page (never orphaned, never on a page
  their permission blocks). Same pattern in portal-config.js sidebar via
  `resolveHref(item)` + `item.hrefBy`. The merges:
  - **Timesheet** (id `OfficeTimesheet`, keys OfficeTimesheet|Vehicles):
    Office Timesheet default, Vehicles-only → van-timesheet.html. Each page
    cross-links the other (`vanTsLink` / `officeTsLink`, gated by the other
    perm). van-timesheet.html has no server perm-guard; office-timesheet needs
    OfficeTimesheet|FullAccess.
  - **Users** (keys Users|DeviceAdmin): users-admin default, DeviceAdmin-only →
    device-admin.html (its guard accepts DeviceAdmin). users-admin toolbar has a
    `devicesLink` (gated DeviceAdmin|FullAccess). Removed standalone Devices.
  - **Projects** (keys Projects|ProjectsAdmin): projects default, ProjectsAdmin-
    only → projects-admin.html. projects.html topbar `⚙ Admin` btn `projAdminBtn`
    (gated ProjectsAdmin|FullAccess). Removed standalone Project Admin.
  - **Vehicles**: Fleet Report is a `🚚 Fleet Report` button in vehicles.html
    head-actions (page-gated by the Vehicles tile). Removed standalone tile.
  - **Notifications**: the all-staff per-device push toggle (notifications.html)
    moved into Settings (personalise.html `notifCard`, everyone). The admin
    **Notification Centre** tile (notification-centre.html, `__fullOnly`) stays.
  Child-page link gates read cached `mostlanePermissions` at parse time (inline
  script), matching the delete-button/projAdmin pattern.

## _headers (Cloudflare Pages cache rules)
no-cache on: portal-config.js, auth.js, device-auth.js, docviewer.js,
login.html, main.html, holiday.html, holiday-admin.html, theme.html,
personalise.html, help.html, activity-log.html, my-documents.html,
notification-centre.html, fleet-report.html, van-timesheet.html,
vehicles.html, vehicle-maintenance.html, vehicle-checks.html, van-handover.html,
fuel-cards.html, job-costing.html, sites-register.html, sitelog-links.html.
**ADD NEW HOT PAGES HERE when created** — a page shipped
without no-cache once got cache-poisoned on phones (that's why
personalise.html had to replace theme.html). (NB: _headers is a DEAD file on
GitHub Pages — real freshness is the SW cache version + `?v=` bumps; this list
is kept as documentation of the hot pages.)

## Secrets/vars on mostlane-api (dashboard)
RESEND_API_KEY, MASTER_PASSWORD, HS_PLAN_TOKEN, PORTAL_BRIDGE_SECRET,
SITELOG_ADMIN_SECRET, **VAPID_PRIVATE**, **JOBS_INBOUND_TOKEN**,
optional **TASKS_INBOUND_TOKEN** (dedicated m2m token for POST /tasks/inbound —
an external "emails to reply to" bot; falls back to JOBS_INBOUND_TOKEN if unset),
optional **ORDERS_INBOUND_TOKEN** (dedicated m2m token for POST
/certs/remedials/order-inbound — the client-order/Concerto email bot; falls back to
TASKS_INBOUND_TOKEN then JOBS_INBOUND_TOKEN),
**COMPLIANCE_IMPORT_TOKEN** (m2m token for the SharePoint→R2 compliance
extractor; POST /compliance/file + GET /compliance/has verify it in-handler),
**ANTHROPIC_API_KEY** (powers the Job-Programmes "🤖 Draft from a document" AI —
POST /prog/ai-draft calls api.anthropic.com; feature fails soft with a clear
"add the key" message when unset), **TUYA_ACCESS_ID** + **TUYA_ACCESS_SECRET**
(yard gate — BOTH must be SECRETS, not Text vars: mostlane-api auto-deploys from
git and a deploy replaces the dashboard [vars] with wrangler.toml's, so a Text
var not in wrangler.toml is WIPED on the next deploy — this bit us once, the ID
was a Text var and vanished while the Secret survived) (secrets); optional var **ANTHROPIC_MODEL**
(defaults to `claude-sonnet-5`); EMAIL_FROM, R2_PUBLIC_BASE,
**VAPID_PUBLIC**, optionally **PUSH_CONTACT** (mailto: for VAPID sub) /
SESSION_TTL_HOURS / OWNER_USERNAME (vars); R2 bindings JOB_FILES
(mostlane-job-files) + ASSET_BUCKET (mostlane-asset-images); D1 binding DB
(mostlane) + OPTIONAL PO_DB (mostlane-po — PO-site suggestions on the
engineer timesheet AND PO spend in job costing). After changing dashboard
secrets you must hit Deploy. Job costing's SiteLog pull uses SITELOG_ADMIN_SECRET
(→ api.site-log.co.uk); optional var `SITELOG_API` overrides that base URL.
All of the above are declared in `worker/wrangler.toml` too (vars/bindings) so a
Workers Builds deploy restores them; **secrets are dashboard-only**.

## Push notifications (Web Push — routes/push.js + lib/webpush.js + sw.js)
Phase 1 (plumbing + test) + Phase 2 (real events + all-staff) DONE. Real OS
notifications on installed PWAs
(iOS 16.4+ Home-Screen only; Android Chrome). Icon = the Mostlane "M":
iOS uses the Home-Screen (apple-touch) icon, Android uses the notification
`icon`/`badge` (both /icons/icon-192.png).
- **lib/webpush.js** — VAPID ES256 JWT (RFC 8292) + aes128gcm payload
  encryption (RFC 8291) on WebCrypto only (no libs). `sendPush(env, sub, str)`.
  Verified against http_ece + RFC-style round-trips.
- **routes/push.js** — /push/public-key (VAPID pub for subscribe),
  /push/subscribe, /push/unsubscribe, /push/test, **/push/status-all**
  (FullAccess: every active user + whether they have push ON — device count,
  last-confirmed-send time; groups push_subscriptions by lower(username), merges
  the active users list, off-first sort; surfaced on **notification-centre.html**
  "📱 Who has notifications on" card with an Off-only filter + refresh — so Jamie
  can see at any time who's enabled. NB a subscription row = "on" but can be
  stale until a send returns 404/410 and prunes it; the card shows last-confirmed
  age as the freshness signal). Table push_subscriptions
  (self-migrating: endpoint PK, username, p256dh, auth, ua). `sendToUser(env,
  tid, username, {title,body,url})` fans out to a user's devices + prunes dead
  (404/410) — **Phase 2 event hooks will call this**. **`sendToPermission(env,tid,
  permKeys,payload,excludeUser,opts)` takes an `opts.officeOnly` (5th arg; a bare
  `true` also works)** — it drops FIELD engineers (users.profile.staffType==="field")
  from the recipient set so an office-review alert never reaches an engineer who
  happens to hold SLAAdmin/Compliance (blank staffType stays — owners/office admins).
  Used by the engineer→office **submit-for-review** pushes: EM/PAT cert submit
  (certs.js `/certs/submit`), pump submit (pump.js `/pump/submit`), and the EM
  remedial alerts (to-quote, reissue-filed, batteries-arrived, client-order approve).
- **VAPID keys** are worker config (VAPID_PUBLIC var + VAPID_PRIVATE secret;
  optional PUSH_CONTACT). Client fetches the public key from /push/public-key.
- **sw.js is now the single service worker** (cache + push + notificationclick);
  service-worker.js is kept as an identical copy so any cached page still works.
  main.html + pwa.js both register /sw.js (idempotent). Payload JSON =
  {title, body, url, tag?}; notificationclick focuses/opens url.
- **Offline hardening (cache v3)**: navigations are network-first **with a 3.5s
  timeout** → cached page → **offline.html** (fixes the blank-white-screen on
  weak signal — a slow fetch used to hang forever). Scripts/styles are
  stale-while-revalidate (shell boots from cache; `?v=N` bump still busts it).
  Precaches the shell + offline.html + icon. Bump CACHE_NAME when changing SW
  caching. offline.html is a standalone branded "you're offline" page.
- **Client:** `push-client.js` = shared `window.MostlanePush`
  (state/enable/disable/test), included on pages that offer the toggle.
  **notifications.html** = the all-staff per-device toggle page (Turn on / off /
  Send test); linked from an always-visible "🔔 Notifications" tile on main.html.
  **main.html** also shows a dismissible "Turn on notifications" banner when a
  device is off (hidden once on / "Later" dismissed via localStorage
  mlPushBannerDismissed). notification-centre.html keeps its own (admin) copy of
  the card. All entry points share the same /push endpoints.
- **Phase 2 events (live)** — pushes fire on the same moments as the popups,
  via `ctx.waitUntil` so they never block/​break the action:
  - assets.js `/asset/transfer-request` → recipient (`b.to`).
  - assets.js `/asset/confirm/request` → each held-item holder (one push, item
    count in the body).
  - holidays.js `/holiday/request` + `/holiday/cancel` → holiday admins
    (`sendToPermission(["FullAccess","HolidayAdmin"])`, actor excluded).
  - holidays.js `/holiday/approve|reject` → the staff member (`record.username`).
  - sla.js `/sla/jobs` (POST) + `/sla/job/{id}` (PUT scheduler) →
    `notifyNewlyAssigned` pushes each engineer NEWLY added to a job (diff
    before/after so edits don't re-notify), resolving the SLA name/dotted id to
    the canonical portal username the subscription is keyed by.
  Add new event pushes the same way: import sendToUser/sendToPermission from
  ./push.js and `ctx?.waitUntil(...)` after the action succeeds.
- **Scheduled reminders (cron)** — `index.js` exports a `scheduled(event,env,ctx)`
  handler calling `vancheck.js sendWeeklyReminders(env)`: pushes every driver
  (Active + vehicle_assigned) who hasn't done/​been-skipped for THIS week's van
  check (honours mute rules). Two nudges: **Monday 07:00 London** (fixed) + a
  **dynamic chase within 2h BEFORE the portal deadline** (deadlineFor = the
  van-check settings dueDow/dueTime; never after — already missed). Self-gates
  on London time, deduped per week per slot (app_config `vancheck:reminded:<tid>`
  = ["mon:<week>","chase:<week>"]), so BST/GMT-safe and retry-safe. **Cron Trigger
  is now `*/5 * * * *`** (every 5 min — wrangler.toml `[triggers]`) so **timed job
  releases + the 5pm-day-before nudge push punctually**; `scheduled()` runs
  `sla.sweepJobReleases` every tick but **gates the hourly work (van-check
  reminders, SiteLog reconcile) to `minute < 5`** so their cadence is unchanged.
  New scheduled jobs hang off the same handler.

## Inbound email → job (Cloudflare Email Routing — replaces the Zapier zap)
Jobs used to be captured by a Zapier zap watching **enquiries@mostlane.com** for
Southern Co-op's **Concerto** "New Job Alert" emails (from `noreply@concerto.co.uk`)
and POSTing them to `/sla/inbound`. That's now done in-portal by a Cloudflare
**Email Worker**: `worker/src/index.js` exports an **`email(message, env, ctx)`**
handler that calls **`handleInboundEmail`** (`worker/src/routes/emailjob.js`).
- **Parsing**: a dependency-free MIME walker (`extractText`) pulls the text body
  (decodes quoted-printable/base64, strips HTML, DROPS attachments so the PDF work
  order never reaches the AI). Extraction is **AI-first** — `aiExtract` calls the
  Anthropic Messages API (`env.ANTHROPIC_API_KEY`, model `env.ANTHROPIC_MODEL`||
  `claude-sonnet-5`, forced `extract_job` tool → {isJob, reference, priority,
  siteCode, siteName, address, postcode, telephone, description, raisedAt}) so it
  copes with ANY client's format and survives template tweaks. A deterministic
  **`concertoRegex`** is the no-key / AI-error fallback. `isJob=false` (replies,
  chases, quotes, POs, invoices, status updates, newsletters) is dropped.
- **Client PHOTOS auto-attach to the job (14 Dec 2026):** attachments are dropped
  from the TEXT/AI parse (above), but **image + zip attachments are now extracted
  and attached to the matched job's photo grid** (R2 `jobs/<id>/photos/` — exactly
  like an office upload, so they show on job-view straight away). Concerto zips a
  store's photos into a `<Site>.zip` on the job alert OR a "G01. Add a note, photo
  or document" email (both arrive from `noreply@concerto.co.uk`; the G01 one is a
  `kind:"note"`); some clients attach loose images, sometimes on the original job
  email. `emailjob.js collectMedia()` walks the MIME tree for image/* parts and zip
  parts (`lib/unzip.js unzipImages` — dependency-free zip reader, stored + deflate
  via `DecompressionStream("deflate-raw")`, reads the central directory, image
  entries only, caps files/bytes, skips `__MACOSX`); **inline images (logo/
  signature, Content-ID/inline) and anything <8 KB are skipped** so decoration
  never lands as a job photo. `sla.js attachInboundPhotos(env,tid,ref,images,opts)`
  (exported) resolves the job by exact id/ref else the OPEN job of the incident
  (`matchSameIncident`), stores each image **keyed by a SHA-256 content hash** (so
  the same photo on BOTH the alert and the note email — or a re-delivered email —
  lands ONCE; `JOB_FILES.head` skips an existing key), and adds a `📷 N photos
  added from the client's email` job event. Wired into processEmail's note branch
  (→ `noted.jobId`) AND create branch (→ `made.jobId`); the intake log reason gets
  a `· 📷 N photos attached` suffix. No office step — straight on (Jamie's call).
  Before this, the office downloaded the zip and uploaded by hand (e.g. Chloe,
  00035644/1 Verwood on 14 Dec). Test vectors: scratchpad `media-test.mjs` +
  the zip round-trip. The test box / re-run carry only text (no raw MIME) → no-op.
- **Creation**: reuses `/sla/inbound` **verbatim** via an in-process self-request
  (`fetchSelf` = the worker's own `fetch`, Bearer `JOBS_INBOUND_TOKEN`) — so the
  dedupe-by-reference, forgiving priority/date parsing and assignment push are all
  identical to the old zap. `originator:"email"`. No change to sla.js.
- The `email()` handler **never throws** (a thrown email handler bounces the mail).
- **Production-grade intake (9 Sep 2026 — "take Zapier out of the loop"):** the
  handler now runs a shared **`processEmail()`** pipeline (used by the live email
  handler, the office test box and re-run) with: an **allow-list** (app_config
  `email:intake` = `{enabled, allowFrom:[domains/addresses]}`, defaults
  concerto.co.uk + mostlane.com — anything else is logged `ignored` and NEVER sent
  to the AI), **dedupe by Message-ID** (a re-delivered email is `duplicate`, no
  second job), **forward handling** — Outlook "forward as attachment"
  (`message/rfc822` parts are walked and the ORIGINAL From surfaced) and inline
  "FW:" forwards (the `From:` block in the body gives `origFrom`, judged by the
  allow-list), and the Concerto template regex now also reads the **target
  Response / Completion date-times** (Europe/London → ISO; `respondBy`/`completeBy`
  in the logged fields; the AI schema carries them too). **Every email is logged**
  in table **`inbound_emails`** (self-migrating: message_id, from, orig_from,
  subject, outcome created|updated|dropped|ignored|duplicate|failed|dryrun, reason,
  reference, job_id, fields JSON, text). **Office API `/email-intake/*`**
  (FullAccess|SLAAdmin; index.js passes `worker.fetch` so it reuses /sla/inbound
  in-process): GET `/status` (config + last email + 7-day counts + aiConfigured /
  inboundConfigured), GET `/log`, POST `/test` `{subject, body, from?, commit?}`
  (dry-run unless commit — the test box), POST `/rerun` `{id}` (force past the
  allow-list/dedupe), GET/POST `/config`. Page **email-intake.html** (SLA Settings →
  📨 Email intake): status lights, paste-an-email test box, recent-emails table with
  ↻ Re-run, allow-list editor, and the set-up steps (also in DEPLOY.md §4). Concerto
  emails land in **jamie@mostlane.com** (enquiries@ is not a REST-enabled mailbox),
  so the Outlook rule lives on Jamie's mailbox. Test:
  `node worker/tools/test-email-intake.mjs` (synthetic Concerto-shaped emails only).
  **Cutover plan:** run alongside the zap, watch the log, then disable the zap.
  **Zap ↔ email reference forms (11 Oct 2026 — found checking real mail before
  cutover; the parser had never received an email, `inbound_emails` didn't exist):**
  the zap writes refs as `31474-Wimborne, Wimborne Rd (PFS)` / `31516/1-Portsmouth`
  (zeros stripped, site glued on, siteCode unpadded); the email path keeps
  Concerto's `00031474` / `00031484/1`. So "dedupe by reference" did NOT hold —
  running both would have DOUBLED every job, and cancellation emails couldn't find
  zap-made jobs. Fix: **`sla.js incidentKey(ref)`** (exported) reads both forms →
  `{inc, suf}` (inc ≥5 digits, so store codes never match); `matchSameIncident`
  falls back to it (same inc+suffix OPEN → `{open, otherForm:true}` → /sla/inbound
  returns **`alreadyHave`** and leaves the existing job UNTOUCHED; finished →
  linked re-visit; other suffix → reassigned) and `findIncidentJobs` (cancel) adds
  the zap forms. Helpdesk template now also treats **"Re-open order"** as a job (it
  was held for review), reads **Raised on** + **New target set to**, and appends the
  helpdesk's free-text note ("…please re-attend") to the description. Verified on
  4 real emails (New Job Alert / FM Approved / Re-open / Cancelled). Concerto mail
  is addressed to **enquiries@mostlane.com** — the Outlook forward rule goes there.
  NB client-order linking (`linkOrderToExistingJob`) still matches exact refs only,
  so it won't attach an order to a zap-made job — fine once the zap is off.
- **TEMPLATE-FIRST, "100% reliable" intake (9 Sep 2026 — Jamie: "jobs all look
  different… set templates… this needs to be 100% reliable"):** extraction is no
  longer AI-first. **`routes/emailtemplates.js`** holds ONE deterministic reader
  per known layout, matched by SENDER DOMAIN + fixed markers, each returning
  `{kind: job|order|notice, missing:[…], fields|order}`. Layouts (surveyed from
  Jamie's mailbox; synthetic fixtures in the test): **concerto-job** ("New Job
  Alert: <ref> - Priority N [(CON)]" — ref/priority/target dates/Site line →
  code+postcode/Fault-Issue/phone), **concerto-order** ("Order number <n> from
  Southern Coop" order sheet → orderNumber/priority/£ value/description/"For :"
  store + SR ref → **filed IN-PROCESS to `/certs/remedials/order-inbound`** (the
  client-orders intake, outcome `order`) — no Grok/bot needed for orders any more),
  **concerto-helpdesk** ("Helpdesk action - <ACTION> : <incident>" — the RICH
  dispatch email; **16 Sep 2026: reading Jamie's live mailbox proved MOST Co-op
  jobs arrive THIS way, NOT as a New Job Alert** — e.g. 00029820/00029579 were
  dispatched to us with no alert. So this is now a **create path**, not dropped.
  `concertoHelpdesk` reads Helpdesk reference (BARE incident = the reference,
  keyed by matchSameIncident; /N order rounds link as re-visits), Description,
  `Site: SR##### <code> - name`, Address→postcode, Telephone, Urgency→priority,
  Action, Call status, and classifies by ACTION: **AM01. Approved** / **FM
  Approved - Send to Contractor** → `job` (create/update); **G01. Add a note,
  photo or document** / **"Additional information has been added"** → `note`
  (kind:"note" → **outcome `note`**, never a job: emailjob `appendJobNote` POSTs
  **/sla/inbound {action:"note"}** → sla.js `appendIncidentNote` appends it QUIETLY
  to the matching incident's job CARD (`job.events` timeline, prefers the OPEN job,
  else the newest; 404 if we hold none). **NO task is raised and NO notification
  fires for a routine note (Jamie, Nov 2026 — "updating the job is enough")** — the
  `createIntakeTask` call was removed from this branch (that task-create was also
  what fired the per-note "New task" push). **The 15 historical "📝 Concerto note"
  tasks that predated that removal were PURGED from `admin_tasks` on 6 Nov 2026**
  (category "Concerto notes", shared @office — they drove the daily overdue-tasks
  push with no value; Jamie "no need for them"); none are created going forward.
  **ONLY a note whose words read as urgent
  / an escalation / a complaint / a safety issue (`isUrgentNote`, a keyword regex in
  emailjob.js) sends ONE office push** (`sendToPermission ["FullAccess","SLAAdmin"]`,
  officeOnly, tag `note-urgent:<jobId>`) — still never a task. A note with no live
  job just logs (outcome `note`); any OTHER action →
  `job`+missing → review. The completed→quoted→ordered RETURN (e.g. 00025826: dispatched Jul,
  came back Sep as BARE `00025826` AM01 + `Order 00025826/2` £2,105 seconds
  apart) is handled by /sla/inbound's existing matchSameIncident: bare dispatch →
  new linked visit off the finished job; the /N order → client-orders + £ on the
  visit.), **concerto-notice** ("Quote :" non-cancel notice → dropped),
  **chapplins-job**
  (ashley@/support@/kerry@chapplins.co.uk "A new job has been raised…": Tenant/Name/
  Property/Home/Mobile/E-mail/Job Number/Date Job Entered/Job Description up to the
  signature; subject variants "P1 - <address>", "Urgent Estimate required - <addr>"
  (kept as a description prefix), "New job raised: Job Number N -- P1"; reference
  **`CHAP-<jobNumber>`** (matches the archive ids), `storeType:"chapplins"`, tenant
  + contacts appended to the description; **`lookupSite()` matches the Property to
  the 4001–4127 Chapplins site register** — postcode first, then the normalised
  unit+street (exact, else a unique leading-words match; ambiguous → no site code,
  the job still lands with the address as its site name)), **metrorod-report** (job
  cards/quotes → dropped), **mostlane-outbound** (our own "Send N to MetroRod" /
  "Mostlane - Emergency - Order" → dropped). A subject starting RE:/AW: is dropped
  as a thread reply before anything else. **Known-layout senders are trusted
  implicitly** (no allow-list entry needed); everyone else still needs the list
  (defaults now include chapplins.co.uk). **Held for a human = outcome `review`:**
  a known layout with a required field the template couldn't read (e.g. no job
  number), or ANY unknown layout (the AI, if keyed, only ATTACHES its proposed
  fields; it creates nothing unless config `aiAutoCreate:true`, off by default and
  labelled "not recommended"). `handleInboundEmail` pushes FullAccess|SLAAdmin an
  actionable `email-review:<logId>` notification → **email-intake.html?review=<id>**
  scrolls to a "📨 Needs a look" card with every field editable + **＋ Create the
  job** (POST `/email-intake/approve {id, fields}` → /sla/inbound, log row updated,
  notification resolved) / **✕ Dismiss** (POST `/dismiss`). Also GET `/templates`,
  `/status` carries `reviewOpen` + `templates`, the test box takes a From address
  (the template depends on the sender) and names which template read it. Outcomes
  now: created|updated|order|review|dismissed|dropped|ignored|duplicate|failed|dryrun.
  **Chapplins chase / reply → a NOTE on the job (17 Oct 2026):** template
  **`chapplins-note`** (replyOk) catches ANY Chapplins mail that isn't a "new job
  raised" (and a RE: on one): e.g. "32c Archers Road - Southampton … the smell is
  getting worse". Matched to the job by a Job Number anywhere in the mail (→ id
  `CHAP-<n>`), else by the PROPERTY (`sla.js jobsByProperty`: first three address
  words must lead the job's site name/address, so 32A ≠ 32C; jobs found by id/ref
  `CHAP-` OR `storeType:"chapplins"` — the office renames refs to the address).
  Appended QUIETLY to the job card — no task, no notification (same Nov 2026 rule
  as Concerto notes); only an urgent/escalation note (`isUrgentNote`) pushes the
  office. Remittance/invoice/statement subjects → dropped. **FBC P5** ("On next planned
  visit") → Priority 4 + "Client priority: P5 …" in the description; "Out of
  hours"-style lines no longer land in the address; `lookupSite` falls back to a
  unique EXACT site-name match when the form's postcode disagrees with the register
  (Broadcut Depot is PO16 8SP on the register, typed as PO13 9FW).
  **Adding a client = add one template + fixtures** in emailtemplates.js /
  test-email-intake.mjs (36 cases, ALL PASS) — never widen the AI path instead.
- **The SAME INCIDENT arriving again → a linked VISIT, never a duplicate or an
  overwrite (9 Sep 2026, Jamie: "sometimes I get a duplicate job").** Two real
  Concerto patterns: (a) we attend "00028541/1", make safe + quote; the client
  orders the works and RE-ASSIGNS the same incident as **"00028541/2"** (new suffix)
  — the old intake keyed jobs by reference so this became an unrelated second job;
  (b) an old incident is RE-OPENED with the EXACT same reference — dedupe-by-
  reference silently REWROTE the finished job's description and left it Complete.
  Now **`/sla/inbound`** (sla.js — so the zap path and the email path both get it)
  calls **`matchSameIncident(env,tid,ref)`**: same reference + a job still OPEN →
  update it (a genuine re-send); same reference but every job with it is
  **finished** (DONE_STATES or a custom `done` category — `jobFinishedFor`) →
  `kind:"reopened"`; no exact match but a **sibling suffix of the same incident**
  (`^\d{5,12}/\d{1,3}$`, `helpdesk_ref LIKE '<incident>/%'`) → `kind:"reassigned"`.
  For either kind the intake creates a **NEW job (fresh uuid id, the new reference)
  linked as a re-visit** — `revisitOf` = the newest earlier job, `visitGroupId` =
  its root — with a "↩ Same incident sent again…" / "↩ Re-assigned incident —
  follows our earlier visit 00028541/1 (Complete, date); usually the ordered works
  after a quote" line appended to the description, then **`stampVisitGroup`** sets
  the root's visitGroupId + every member's `visitCount` (the board/scheduler ×N
  badge; job-view "🔁 Visits" lists them). Evidence is NOT copied (a fresh
  attendance — unlike the office 🔁 Re-visit button); auto-assign applies as for
  any new job. The response carries `linkedVisit, visitKind, previousRef,
  previousId, previousStatus, visitGroupId`, and the email-intake log reason
  says which happened. A different incident with a similar prefix ("000285411/1")
  is never linked. **Test:** `node worker/tools/test-inbound-incident.mjs` (7 cases).
- **CANCELLED jobs — a first-class status with a timestamp (9 Sep 2026, Jamie:
  "we also need a process when a job is cancelled… a cancelled pill and a
  timestamp… dropped from jobs being suggested").** `normalizeStatus` used to fold
  "cancelled" into **Closed Jobs**, so a client cancellation was invisible. Now
  **"Cancelled" is in CANONICAL_STATUSES** and a job moving INTO it is stamped
  **`cancelledAt` / `cancelledBy` / `cancelReason` / `cancelSource`** (`stampCancelled`
  in create + both patchJob status branches; moving back OUT clears the stamps —
  the statusHistory keeps the trail; the editor asks "reason?" when you pick
  Cancelled → `patch.cancelReason`). **Two Concerto layouts feed it** (emailtemplates
  `concerto-cancel` = "Cancellled Job: <incident> Order No.: [<ref>]" + "Has been
  Cancelled" + "Comments: …", and `concerto-quote-cancel` = "Quote : N - Q003. Cancel
  request by <name>" + "Quote status : Cancelled" + "Title : Quotation required for
  order number : <ref>") → emailjob `cancelJob()` → **POST /sla/inbound
  `{action:"cancel", kind:"job"|"quote", reference?, incident?, reason, by, at}`** →
  sla.js `cancelIncidentJobs`: finds the incident's jobs (`findIncidentJobs`: exact
  ref, `<incident>/%` suffixes, id); an OPEN job → Cancelled + stamps (cancelledAt =
  the email's time, cancelledBy = "Southern Co-op (Concerto…)", the Comments line as
  the reason), its engineers + the SLA admins pushed (tag `job-cancelled:<id>`); a
  **quote** withdrawal only cancels a job still WAITING (Pending/Quote/On Hold/Order)
  — a Scheduled/in-hand job is returned `held` and the email goes to **"Needs a look"**
  for the office to decide; every job for the incident already FINISHED → nothing is
  un-completed, the newest gets **`clientCancelled {at,by,reason}`** noted (soft ↩
  pill/banner); no job at all → 404 → the email is held for a look. Intake outcome
  **`cancelled`** (dedupe includes it). **Where it shows:** sla-main ❌ "Cancelled
  dd/mm hh:mm" pill (`cancelTag`, hover = who/why; row struck through; Cancelled chip
  + bulk option; excluded from Open via `isClosed`), job-view `#cancelBanner` (when /
  by / reason) + a ❌ chip + timeline note, sla-scheduler **drops Cancelled from
  `jobs` entirely** (so lanes, the Needs-scheduling tray, backfill, fill-ins and
  auto-day never offer it), engineer-jobs/route/inbox treat it as done. Server-side
  suggestion paths (nearby, auto-day, engineer-day, fallback pool, live board,
  release sweep, clock-off) already excluded "cancelled". A cancelled job counts as
  FINISHED for `matchSameIncident`, so a re-sent incident becomes a linked visit.
  Tests: `test-inbound-incident.mjs` (7 cancel cases) + `test-email-intake.mjs`
  (both layouts, dry-run, duplicate). `sla-jobedit.js?v=31`.
- **CLIENT ORDERS BOARD + order value → job → profit (9 Sep 2026, Jamie: "orders
  must have their own category… view all live orders… filter by client… tie to
  the incident… transfer notes and images… the job will know the value… no
  financial information visible to anyone apart from Full Access users or office
  staff").** **Money rule, server-side:** `lib/auth.js canSeeMoney(env,tid,username)`
  = FullAccess OR `users.profile.staffType==="office"` — a field engineer never
  sees money whatever grants they hold. Enforced on `/certs/orders*` (403),
  `/costing/job-full-cost` + `/costing/job-pos` (403 — was FullAccess|SLAAdmin|
  TimesheetAdmin), and every JOB response (`sla.js stripMoney` drops `orderValue`
  from GET /sla/jobs, /sla/jobs/{id}, /for-engineer, the PATCH reply; `/visits`
  only includes it for money users). Pages mirror it with `canMoney()` (job-view
  cost/PO/visits cards + the order card's value; client-orders.html shows a
  "financial information" notice). **Job fields** `orderNumber` / `orderValue` (£ ex
  VAT) / `clientOrderId` (create + patch, preserved). **Page `client-orders.html`**
  (📥 Client Orders tile `ClientOrders:["SLAAdmin","Compliance","PurchaseOrders"]`,
  sidebar item, board 📥 link, cert-review orders modal links to it; portal-config
  `?v=29`): every `client_orders` row with a computed **stage** — `needs_job` (no
  job yet) · `live` (job open) · `done` (job finished) · `dismissed` — chips Live
  (= needs_job + live) / Needs a job / Done / Dismissed / All, a **client
  dropdown**, search, a running £ total, each card showing the linked job (ref ·
  status · engineer · time), the incident's **earlier visits**, ➕ Make the job /
  Dismiss / Reopen / Open job / 📧. **API (certs.js):** GET `/certs/orders?client=`
  → `{orders,clients}`; POST `/certs/orders/make-job {id}` → `sla.js raiseJobForOrder`;
  POST `/certs/orders/link {id,jobId}` (hand-link).
  - **ONE "Create works job" button + trade filter (4 Nov 2026, Jamie: "all the R/REM
    electrical orders in one place… press a button that creates the job… the site-audit
    remedials from an EICR or EM test carried across… easily filterable by trade").** The
    board used to BOUNCE an EM/EICR-matched order to cert-review / five-year-remedials to
    raise the works job; now one endpoint does it for every kind. **GET /certs/orders**
    carries per-order **`trade`** (`tradeForOrder`: R/REM order no. or an em/fiveyear/elec
    match ⇒ Electrical, else `classifyWork` group, else General) + **`canCreateWorks`** +
    a top-level **`trades`** list; `shapeOrder` now also returns `description`. **An elec
    match's `matchedJobId` is the TEST job** (the inbound auto-link is now EM-only — elec
    stays `matched`, not linked, so its value isn't stamped on the completed test job), so
    the GET resolves the order's real job through the test job's `remedialsWorksJobId` and
    shows `needs_job` (`elecNeedsWorks`) until the works job exists.
    **POST /certs/orders/create-works {id, scheduledAt?, assignedEngineers?, durationMinutes?}**
    (office + canSeeMoney) dispatches by `matched_kind`: **em** → `poReceived` (raises the
    EM works job with every failed fitting + photos, or files the clean cert when all were
    replaced on site); **fiveyear** → `createWorksJobFromRemedials` on the register row's
    linked test job (else its typed `lines`), stage → `in_works`; **elec** →
    `createWorksJobFromRemedials` on the test job (carries the C1/C2/FI checklist + the
    engineer's photos); **none** → `raiseJobForOrder` (link/clone/fresh). It links the
    order to the new works job + marks it `actioned`. Idempotent (reuses an existing works
    job). Front-end **client-orders.html**: a **trade-chip row** (persisted
    localStorage `mlOrdersTrade`, counts scoped to the current stage+client view) + a trade
    pill per card, and a single **➕ Create works job** button on every `canCreateWorks`
    order (confirm text says the remedials/photos are carried across). Test cases 13–15 in
    `test-client-orders.mjs`. (No `?v=`/SW bump — client-orders.html is network-first.)
  **How an order meets its job
  (sla.js):** (1) order arrives and a job with EXACTLY that reference exists →
  `linkOrderToExistingJob` stamps value + number on it (intake reply `status:
  "linked"`, push says so, not actionable); (2) the job arrives later via
  `/sla/inbound` → `applyOrderToJob` stamps the waiting order; (3) neither → the
  office presses Make the job: `raiseJobForOrder` links a same-ref job if one
  exists, **else if the incident already has an OPEN visit (e.g. the client sent
  the bare re-dispatch seconds before the `/N` order — the SAME ordered works)
  it stamps the order on THAT open visit rather than cloning a second one (16 Sep
  2026 — the quote→order→re-dispatch double-visit fix; the unlinked job is still
  excluded)**, else **clones the incident's newest earlier job as a linked visit via
  the shared `cloneJobAsVisit`** (the 🔁 Re-visit handler now uses the same helper:
  R2 `jobs/<old>/` copied to `jobs/<new>/`, events/RA/signature/photo tags/audit
  items/remedials carried, revisitOf/visitGroupId + ×N stamped) with description
  "🧾 Client order <n> (£v) — <order text> / ↩ Ordered works following our visit
  <ref> (<status>) … / — Original job — <old text>", reference = the order number,
  status Pending, unallocated; else a fresh job at the order's store (site name/
  postcode from `sites`). Make-job twice → links, never duplicates. **Profit:**
  `/costing/job-full-cost` returns `orderNumber/orderValue/profit/margin`; job-view's
  cost card shows Cost · Order value · Profit/Loss (+margin, "will fall once POs are
  priced"), the 🧾 Client order card shows the value + a board link, and the Visits
  card sums cost + order value across the incident → "Profit across the incident".
  `client_orders.status` gains `linked` (matched_kind `job`). Tests:
  `node worker/tools/test-client-orders.mjs` (25 cases: link/clone/fresh, money
  stripping per role, costing 403, visits, dismissed). NB `client_orders.tenant_id`
  is TEXT and certs.js binds the session's numeric tenant id — sla.js binds the
  same number (never `String(tenantId)`) or the rows are invisible (the '1.0' quirk).
  - **REM/R orders auto-link to BOTH remedial sections — a self-updating list (16
    Sep 2026 — Jamie: "REM job orders are for 5-year electrical or EM remedial works…
    link to the remedial jobs in those two sections and update them so I can see there
    is an order… a list which auto updates when they are received").** `R#####`/`REM####`
    orders (no `/N` suffix; verified in the mailbox — e.g. REM0150 "EM20 light failed",
    R29051) parse fine (order-number regex is `[A-Z0-9\/-]+`) and carry a `For :` store
    line + SR ref. **`matchOrderToRemedial` now has a 5-year branch** (1b): matches a
    `five_year_remedials` register row awaiting its order — by the order's **SR ref
    first**, else store code, at stage quoted/ordered/blank → returns
    `{kind:"fiveyear", certId:<fyrId>}`. On that match `handleOrderInbound`
    **auto-stamps `order_number/order_value/order_id` onto the register row AND advances
    stage quoted→ordered** (never downgrades ordered/in_works/done; the office still
    raises the works job from the list — NO auto job). The 5-year page
    (five-year-remedials.html) already renders `r.order` + treats an order as "ordered"
    (via `attachRemedialOrders`), so no front-end change was needed there. **EM cases**:
    `/certs/remedials/board` now attaches each case's matched order (client_orders
    `matched_kind='em' AND matched_cert_id=cert_id`) → `case.order`, and cert-review's EM
    tracker shows a green **"📦 Order received — <num> £<val>"** line; the case is NOT
    auto-advanced (PO-received stays the manual button that raises the job). The inbound
    push points at the right section (fiveyear → five-year-remedials.html; EM →
    cert-review orders). Test: the 5-year match + auto-advance + no-downgrade + no-job
    cases are in `worker/tools/test-client-orders.mjs`.
  - **EM remedial orders ↔ the works job, unlink, email copy (9 Sep 2026 — Jamie:
    "why do the REM orders not link to the REM job… I must be able to unlink… a copy
    of the email").** Found live: the Frome R29051 order sat "new" while its works
    job (`emrem:<certId>`) was already scheduled — the office had pressed PO received
    by hand minutes after the email, the matcher only looked at cases at
    to_quote/quoted, and even a matched order never put its value on the works job.
    Now: (a) `matchOrderToRemedial` also matches cases at **approved/in_works** —
    a LATE order links straight to the existing works job (`m.jobId`) with the value
    stamped, status `linked`, `matched_kind` stays `em`; (b) **approve** from the
    orders list AND **PO received on the tracker** (`poReceived`) both link any
    waiting matched order to the works job they raise and stamp `orderNumber/
    orderValue` on it; (c) `linkOrderToExistingJob` falls back to a job whose
    reference CONTAINS the order number as a whole token (`jobsWithRefContaining`,
    "R29051- EM remedial — 0622"; R2905 never claims R29051); (d) **POST
    /certs/orders/unlink {id}** (`sla.js unlinkOrderFromJob`): the job forgets
    number/value/link (+ an event naming who), the order goes back to `new` and the
    job is remembered in **`client_orders.unlinked_job_id`** — a re-sent email, the
    job arriving again (`applyOrderToJob`), the matcher and Make the job all skip
    that pair; a deliberate hand-link (/orders/link) still works; (e) a **COPY of the
    order email** rides with the order (`email_subject/email_from/email_text`,
    ≤12 KB, sent by emailjob `fileOrder`; COALESCEd on re-send so a copy is never
    lost) → **GET /certs/orders/email?id=** (money-gated) + a "📧 View email" modal on
    client-orders.html, because the mailbox is one person's Outlook. The board's job
    link is now the EXPLICIT `matched_job_id` only (no by-reference guess, so an
    unlinked order never re-attaches visually); list queries use `ORDER_COLS`
    (never the email text) + `has_email`. Backfilled 9 Sep: the 30 orders from
    27 Aug–8 Sep loaded straight to D1 (with email copies) and R29051 hand-linked to
    Frome's works job. NB "replaced on site" R/REM orders (R28878, REM0150/0151,
    R29052) have no case/job to link — they are billing only. **Order text →
    job description is PRICE-STRIPPED** (`sla.js stripPricing`, used by
    `orderText`): Concerto orders end in "Labour - 150.00 / Materials: £622.50 /
    Materials / Specialist Equipment – £143.00 / Total: 2 fittings - £100" and
    per-fitting " - £50" tails — every line that starts with a cost word AND
    carries an amount is dropped, trailing " - £N" is cut, stray £ amounts removed
    (a "Materials to be supplied by the client" line with no amount is kept); the
    "(£439.00)" that used to head the description is gone too, and the "Client
    order … linked to this job" timeline note carries no £ — the value lives ONLY
    on `job.orderValue` (hidden from the field by `stripMoney`). The board keeps
    the full priced text for the office. Tests: cases 6–12 in
    `test-client-orders.mjs` (35 cases).
- **CONCERTO PPM LIST — the client's OFFICIAL schedule, imported + reconciled (9 Sep
  2026, Jamie: "This is the official list i work to… flag any that dont match up or
  are overdue on my compliance page and not showing on the concerto list… drop in
  these spreadsheets in the future and auto add sites due but not duplicate").**
  `routes/concerto.js` (mounted `/concerto`, office = FullAccess|SLAAdmin|Compliance;
  order values only for `canSeeMoney`) + page **concerto-ppm.html** (sidebar
  "Concerto PPM list", 🛠 Tools on eicr-portal.html, help guide). Concerto exports
  TWO layouts and the page's drop-zone reads both IN THE BROWSER (xlsx-lite / CSV):
  **"Open PPM jobs overdue (completion)"** = one row per open PPM ORDER (PPMnnnn ·
  order date · value · "Emergency light - August 2025 : AR005758" · supplier) and
  **"PPM schedule"** (UPRN=SRnnnnn site ref · "0109 - Romsey…" · Ref EL-5Y · Type ·
  Planned date). **Order rows carry NO store — only an asset reference** (an
  `SRnnnnn` Concerto site ref inside "SC-EL-SR00373"/"EL-PAT-SR00161", or an older
  `ARnnnnnn` asset ref for the 2025 batch), so table **`concerto_refs`** maps
  ref→store: seeded 9 Sep from the 2025 export Jamie annotated with store numbers
  (45 AR refs), Tanya's ppm_schedule exports + the All Jobs sheet + the job archive
  + client_orders (~150 SR refs) and the Concerto cancellation emails (AR003825→0356
  Eastbourne Lindfield, AR003826→0382 Binfield, AR000709→0249 Bradford on Avon); it
  LEARNS from every Concerto order email (`certs.js handleOrderInbound` →
  `learnConcertoRef`) and from schedule exports; anything still unmapped shows
  "Not mapped" + a **Map store** picker (POST `/concerto/ref`, remembered). Table
  **`concerto_ppm`** (PK tenant+id; id = order number, or `SCH:<UPRN>:<type>:<planned>`
  for schedule rows): POST `/concerto/import {layout, rows, fileName}` UPSERTS by id
  (never a duplicate), and a full "open" orders list is authoritative — any open row
  it no longer lists is marked **`gone`** (closed on Concerto; re-appearing re-opens
  it); a schedule export only retires future rows of the types it carries.
  **Reconciliation** (`reconcileRow`, GET `/concerto/list`): per row vs the coop chart
  due date for that type (legacy dd/mm/yyyy dates parsed too), using `lastDone =
  chartDue − frequency` (12m; pump 1m; 5-year 60m) → **done** (done our side in/after
  the Concerto month — Concerto still open: close it / send the completion date),
  **due** / **overdue** (both agree), **mismatch** (Concerto EARLIER than the chart — site
  still covered), **gap** (10 Sep 2026 — Concerto LATER than the chart's due date = our cert
  runs out before Concerto's planned test, so the site would have no valid certificate in
  between; bright red pulsing `.f-gap` pill, plain-English `flagText` with both dates + the
  gap length; `reconcileRow` returns `gapFrom/gapTo/gapDays`; stats carry `gap`. On the
  5-Year tab `deriveCase(…, rec)` adds **`case.autoFlag {reason:"gap", note}`** — DERIVED,
  never stored, not clearable by hand (a manual 🚩 `flagNote` sits alongside); it makes the
  case `flagged` + `active` even 18 months out, and clears itself once the chart rolls to
  agree. The ≤45-day (12-month types: ≤10-day) slack still reads as "due", so a small
  Concerto/chart offset is not a gap. **All dates on the page + in every reconcile text
  are DD/MM/YY** (`fmtUk`/`fmtPeriodUk` worker-side, `ukD`/`fmtD` page-side; CSV too).),
  **no_store**, **not_on_chart**, **no_chart_date**, **store_closed**; each row also
  shows the booked EM/PAT/pump job for that store. Reverse check **`chartMissing`**:
  active chart stores due within 30 days / overdue for fiveYear·em·pat·pump·pv·ev with NO
  open Concerto row. POST `/concerto/status {id, dismissed|open|done, note}`; GET
  `/concerto/refs`, `/refs/seed`, `/stores`. NB the export Jamie sent (57 rows) is
  mostly the Aug-2025 batch Concerto still shows open because completion dates were
  never logged (Greg's Jan-2026 email) — those read "Done our side". **Test:**
  `node --no-warnings worker/tools/test-concerto.mjs` (real SQLite via node:sqlite
  behind a D1-shaped shim — 50 cases). SW `mostlane-v122` (portal-config `?v=32` — the sidebar entry needed a bump because phones held the v31 file fetched before the merge).
  - **Schedule tab — the FULL 5-year "PPM schedule" export (9 Sep 2026, Jamie: "new tab
    under Concerto… cross reference jobs in the portal for each site and tell me what we
    have done and when. Include archive jobs… filter a timeline list… filter by jobs that
    have been released… mark these as Released and include the PPM number. Log other ones
    that are not released yet so i can later build stats").** The full layout (Ref ·
    Type · Discipline · UPRN · Site · Block · Frequency "60 Months" · Last date · Next
    date · Jan..Dec month markers `ORD01`/`AM01`/`01` · Ordered (960 when released) ·
    Status · **Order nr. = PPMnnnnn when RELEASED**) is parsed by the page (`colLike("order
    nr")` etc.) and imported with `layout:"schedule"`. Schedule rows are keyed
    **`SCH:<SRref>:<type>`** (one row per site+type — a moved next date UPDATES the row and
    logs `next_date_changed {from,to}`, never a second row); `concerto_ppm` gained
    `next_date, order_nr, ordered_value, released_at, concerto_status, month_marker,
    discipline, frequency_months, block` (self-migrating ALTERs — **also run BY HAND on the
    live D1 on 9 Sep before the seed**, since the ALTERs only fire once the new build
    serves a request). **Released** = `order_nr` non-empty; `released_at` = when WE first
    saw the PPM number (COALESCE-kept on re-import), and the first sighting writes a
    `concerto_log` **`released`** event `{orderNr,next,store,value,daysBeforeDue}` — the
    stats feed (`stats.releaseLeadDaysAvg`, `releasesLogged`); every new row logs
    `imported`, a vanished one `gone`. Table **`concerto_log`** (tenant_id, ppm_id, event,
    detail JSON, at). **GET `/concerto/schedule?type=fiveYear&from=&to=&released=all|yes|no
    &status=`** → `{rows, stats{sites,released,notReleased,done,overdue,mismatch,noStore,
    notOnChart,withHistory,byYear,releaseLeadDaysAvg,releasesLogged}}`; each row carries
    the reconcile flag vs the chart PLUS **`history`** from `historyIndex(env,tid,type)`:
    the newest coop `compliance_files` cert of that type (doc_date), LIVE `sla_jobs`
    matched by numeric siteCode + the job's flag (elecTest/emTest/pat/pumpMaintenance) or a
    `TYPE_KEYWORDS` regex on the description (done date = the Complete entry in
    statusHistory), and **`sla_jobs_archive`** rows by `site_code` + keyword
    (completed_at||created_at) — `lastDone` = the newest of those; the page's "Last done"
    cell links the job (job-view / job-archive) and lists up to 3 more. GET `/concerto/log`.
    Page: `#tabs` Orders / Schedule chips (`?tab=schedule` deep-link), year chips + from/to
    month inputs + Released all/yes/no + flag + search, CSV for the tab. **Seeded live 9 Sep**
    from Jamie's `ppm_schedule_5.xlsx`: 316 rows → **313** (3 duplicate UPRNs collapse to
    one row each — the same site listed twice), **58 released** (all 2026), 369 refs,
    0 unresolved (0903 "301 Lakeside" resolves to a store but isn't on the chart — the
    chart has 1000 Lakeside Head Office). NB the seed's `INSERT…SELECT…ON CONFLICT` needs
    a `WHERE 1` before `ON CONFLICT` or SQLite parses it as a join. Concerto's own next
    dates will disagree with the chart on many rows ("Dates differ") — that is the point of
    the check, not a bug. Test cases "full schedule layout" in test-concerto.mjs.
  - **5-year EICR PIPELINE — one CASE per site per cycle (10 Sep 2026, Jamie: "a
    process flow… scheduled → completed → review/approve the certificate → if
    satisfactory upload to Concerto + invoice; if unsatisfactory quote remedials,
    get the order, do the works, update the certificate, upload, close + invoice the
    remedials… held at various points… tick off each stage… who carried out which
    test").** Table **`concerto_cases`** (self-migrating; id = `<ppm_id>@<cycle_due>`)
    holds ONLY the manual state: `steps` JSON `{key:{done,at,by,note}}`, `outcome`,
    `engineer`, `hold_reason/held_at/held_by`, `closed_at/by`. **`CASE_STEPS`**
    (concerto.js, exported) is the recommended order — checked ("Checked — due, to be
    booked", manual; auto once a job exists — Jamie's "checked due but not booked") ·
    scheduled · tested · reviewed ·
    [unsat: quoted · ordered · works_done · cert_updated] · approved · uploaded ·
    invoiced · [unsat: rem_closed]; it is a **CHECKLIST, not a state machine**: any
    step ticks in any order (Jamie quotes before approval), "next" = the first unticked
    applicable step. **`deriveCase(row, ctx, today, money)`** (exported, tested) reads
    what the portal can SEE for the cycle window (cycle_due −18 … +24 months): the
    elec-test job (`scheduled` + `tested` + engineer), the cycle's certificate = the
    OLDEST 5-year cert filed after the test (a later one = the re-issue →
    `cert_updated`), `compliance_review` outcome for that cert (file_id match, or
    doc_at ≥ cert date) → `reviewed` + outcome (REMEDIED reads as unsatisfactory with
    works_done + cert_updated implied), a `client_orders` row for the store after the
    test whose text mentions EICR/5 year/electrical/remedial (EM-matched orders
    excluded) → `ordered`, the test job's `remedialsWorksJobId` → `works_done`. A
    manual tick/untick ALWAYS beats the automatic reading (`source: manual`; "↺ back
    to auto" resets it). Unsat steps are `applicable` only when outcome =
    unsatisfactory or ticked by hand. **Active** = released, due within 365 days, has
    a test job, or touched by hand — the 2031 rows sit at stage `not_due`. Stages:
    `not_due | held | complete (all done — close is deliberate) | closed | <stepKey>`.
    When Concerto rolls the next date on (new cycle) the closed case stays and a
    fresh virtual case starts; the import now also DROPS a stale release when the
    next date moves with a blank Order nr. (previously kept forever). **GET
    /concerto/schedule?type=fiveYear** rows carry `case`, `stats.pipeline`
    `{byStage, active, held, complete, notDue, closed, steps}`, `stats.byEngineer`
    `{name:{tested, scheduled, byYear}}`, `stats.byMonth`, `stats.dueSoonNotReleased`.
    **POST /concerto/case** `{ppmId, cycleDue?, step+done|note|reset, outcome
    (satisfactory|unsatisfactory|""), engineer, hold (reason|"" = resume), close,
    reopen+caseId}` — creates the case lazily, every change logged to `concerto_log`
    event `case` (shown in the row's Log). Page: pipeline card (stage chips = the
    to-do list, tests per engineer, month strip → from/to), 5-Year table columns
    Tested by · Progress (step strip) · Certificate (date + outcome badge, opens via
    /compliance/file-url), **▸ Details** = the checklist + outcome + engineer (datalist
    from /users) + hold + links (test job / works job / cert / compliance check /
    client orders / site folder / **➕ Raise the test job** → `add-job.html?site=&
    elecTest=1&name=&desc=` — add-job's new `applyUrlPrefill`) + close/reopen + log.
    Other types keep the plain schedule table. `lib/once.js` wrappers now expose
    `.reset()` (tests only) and `ensureTables` is exported so `test-concerto.mjs` can
    re-run the migration per mock DB (NB mock `client_orders.tenant_id` must be
    `"1.0"` — the same D1 numeric-bind quirk as live). 20 pipeline cases in the test.
  - **Concerto "Last date" is NOT a test date (learned 10 Sep 2026 from
    `ppm_schedule_6.xlsx`, identical to the seeded 316 rows).** Concerto rolls a
    site's last/next date forward when the cycle falls due — 19 of its 60 "2026"
    last dates were still in the FUTURE, and 10 sit a year after the cert we hold
    (0008/0066/0089/0109/0220/0336/0357/0372/0373/0401: our 2025 EICR is right,
    Concerto's 2031 next date is a year late). Evidence of a test = the
    `cert_register` number + the Workever archive job, not Concerto. Reconcile
    result: 26 sites had their 2026 EICR on the chart; **24 had a 2026 register
    number (866, 909–970) + a Workever job but NO certificate on the compliance
    chart** (0028 0079 0127 0178 0202 0330 0340 0376 0377 0389 0391 0392 0396 0426
    0644 0658 0661 0665 0668 0669 0670 0676 0677 0753) — a `concerto_cases` row was
    opened for each by hand in D1 (tenant_id `'1.0'`; steps checked/scheduled/
    tested ticked `by: "Concerto reconcile (10 Sep 2026)"` with the evidence in the
    note, 🚩 flagged "upload the PDF"; 0079 + 0376 flagged "confirm the test year"
    because their Workever job is 2025). Uploading the cert to the chart is what
    clears each one (the chart date rolls, the case auto-detects the cert).
- **🚿 Drainage → Metro Rod (11 Oct 2026 — replaces the drainage Zap).** The Zap
  emailed the office "Send N to MetroRod" with a one-press webhook button
  (`mostlane-drainage-approve` worker, key-locked), which sent a branded "Mostlane -
  Emergency - Order N at <postcode>" email to **Call.Centre@metrorod.co.uk** (CC
  Enquiries) + a "Has Been Sent" receipt. NB it MANGLED the order number
  ("00031502/1" → "315021"). Now in-portal (sla.js): **`isDrainageJob(j)`** (exported)
  = `job.drainage` true/false override, else a keyword read of the description
  (`DRAIN_RE`: drain/gully/sewer/manhole/saniflo/jetting/backed up/blocked
  toilet|sink…; "drain-down" stripped; EM/PAT/pump/elec/firestop/fleet/project jobs
  never) — returned on every decorated job as **`drainage`**. Live check: 10 of 351
  jobs since 10 Sep flagged, a few borderline (gutter clearing, ice-bin pipe) — it
  only PROMPTS, the office decides. A NEW flagged job through /sla/inbound pushes
  FullAccess|SLAAdmin (office-only) an actionable **"🚿 Possible Metro Rod job"**
  (tag `drain:<id>` → job-view). **POST /sla/jobs/{id}/subcontract {to:"metrorod"}**
  (SLA admin): ONE press — lock = `firstTime(idempotency, "subcon:metrorod:<id>")`, a
  second press anywhere returns `{already, subcontract}` and sends nothing. **It raises a
  LEGITIMATE subcontractor PO in the PO system first** (Oct 2026 — Jamie: "they should
  get a PO number from my PO system and not an incident number"): `po.js
  raiseSubcontractorPO(env, {supplier,trade,site,description,jobId,jobRef,userName})`
  allocates the next PO (`nextPoNumber`) + inserts a `po_log` row — source office,
  `cost_category:"subcontractor"`, supplier = the subcontractor name, trade from config,
  **`job_id` stamped** so the cost rolls onto the job in job costing exactly like a "Raise
  PO for this job" PO (no office-hours/status gate — always allowed; fails if PO_DB
  unbound). The PO number is then **padded to the subcontractor's `poDigits`**
  (`formatPoRef`, exported — Metro Rod want **6 digits, leading zeros**: 10011 → "010011")
  and that **PO ref is the Order No in the email** (the client's incident number is NOT
  used). Emails via lib/email.js (Resend, From `EMAIL_FROM`, Reply-To + CC from config)
  the same layout, `buildMetroRodEmail(job, hours, poRef)` (exported; falls back to the
  incident ref only if no poRef). **Retry-safe:** the allocated PO is persisted on the
  job as **`job.subconPO = {key,poNumber,…}`** the instant it's raised, BEFORE the email —
  so if the email fails (502, lock released, no `subcontract` record) a re-press REUSES
  the same PO (keyed by subcontractor `key`), never allocating a second PO for the same
  works; pressing for a DIFFERENT subcontractor raises its own. Success stamps
  **`job.subcontract = {key,name,to,sentAt,sentBy,subject,ref,poNumber,poRef}`** + an
  event + resolves the push. **POST …/drainage {value:true|false|null}** (override),
  **POST …/subcontract-clear** (FullAccess — forget the sent record + lock; does NOT
  recall the email NOR void the PO; `subconPO` is kept so a re-send reuses the same PO).
  Config in app_config **`sla:subcontractors:<tid>`** (defaults `SUBCON_DEFAULTS.metrorod`
  = to Call.Centre@metrorod.co.uk, cc Enquiries@, replyTo jamie@, **trade "Drainage",
  poDigits 6**). **Built to take more subcontractors:** add a key to that config (name/to/
  cc/replyTo/trade/poDigits) and `{to:"<key>"}` behaves identically — its own PO trade +
  number length. Front-end: **job-view.html `renderDrainBanner`** (office only — blue
  "Possible Metro Rod job" + Send / Not drainage; green "With Metro Rod — sent … by …"
  **+ "Our PO <poRef>"**; a quiet "Mark as drainage" link on other open jobs); **sla-main
  `drainTag`** (🚿 Metro Rod? / 🚿 With Metro Rod <when> · PO <poRef>); **sla-scheduler**
  drops a sent job with no engineer from the tray/suggestions. Metro Rod's own replies/job
  cards still drop as `metrorod-report` notices (TODO: attach them to the job).
  Test `node --no-warnings worker/tools/test-drainage.mjs` (incl. the PO raise +
  padding + retry-reuse, the generic send + per-field email, the config GET gate).
  **Cut-over:** turn the drainage Zap OFF when this goes live — the two locks are
  separate systems, so both running could email Metro Rod twice.
- **Generic subcontractor dispatch (12 Oct 2026 — the Metro Rod flow generalised to
  ANY subcontractor).** The drainage→Metro Rod path above is now one case of a full
  subcontractor-routing system. Each subcontractor is a profile in app_config
  **`sla:subcontractors:<tid>`** (keyed by a name slug): `{name, active, to, cc[],
  replyTo, trade (PO trade for the costing split), poDigits (PO-number padding),
  areas[] (sla_work_areas ids they cover), base{postcode,lat,lng} + radiusMiles
  (coverage bubble), ooh + oohPriorities[] (does out-of-hours, for which
  priorities), fields{site,address,phone,priority,target,description} (what the
  order email carries), requirePhone (won't accept a job without a valid phone —
  default on for Metro Rod)}`. **Phone gate:** when `sc.requirePhone`, the
  `/sla/jobs/{id}/subcontract` handler refuses with **400 `{needPhone:true}`** (no PO
  raised, nothing locked/sent) unless the job has a ≥7-digit `telephone`; the client
  (job-view `sendToSubcontractor` → `promptPhone` modal) asks for a number and
  re-sends `{to,phone}`, which the worker SAVES onto the job before proceeding.
  Helpers in sla.js (near getSubconConfig): `normSubcon`,
  `getSubconConfig` (union of defaults + stored), `setSubconConfig`, `subKey`,
  `inferAreaKw` (keyword→work-area, NO AI — `AREA_KW` table + the area's own name),
  `isOutOfHoursLondon` (weekend / <08:00 / ≥18:00), and
  **`subcontractorSuggestions(env,tid,job)`** → ranks the active subcontractors for a
  job by work-area match (job.workArea, else `inferAreaKw` of the description) +
  coverage (haversine from the sub's base to the job's coords vs radiusMiles; radius 0
  = everywhere) + OOH-eligibility, deterministic (no AI). `buildMetroRodEmail(job,
  hours, poRef, sc)` now honours `sc.fields` (omits a box the sub doesn't want;
  default = all on, so the old signature is unchanged).
  - **Endpoints (sla.js):** **GET /sla/subcontractors** (ANY office user — the shared
    **`canSeeMoney` gate = FullAccess OR `profile.staffType==="office"`**, so a field
    engineer is refused even with an SLAAdmin grant — Jamie Oct 2026: "all office users
    can edit the subcontractor emails/settings, no field users")
    → `{list, areas, sender, senderVia}`, plus `{job, suggestions}` when `?jobId=` (the send-modal data).
    **POST /sla/subcontractors** (same office gate — was FullAccess-only) — `{sub:{…}}` upsert one, `{delete:key}`,
    `{list:[…]}` replace all, or **`{importFromPO:true}`** (pulls active names from the
    PO system's `subcontractors` table via the new `po.js listPoSubcontractorNames` —
    adds them with a blank email to fill in; fails soft when PO_DB is unbound). The
    existing `/sla/jobs/{id}/subcontract {to:<key>}` + `/subcontract-clear` are
    unchanged and already generic on the key.
  - **Failed-send is now VISIBLE (request D part 1).** On an email failure the handler
    records a marker on the job — `job.subcontract = {key,name,to,failedAt,failedBy,
    error,poNumber,poRef}` with **no `sentAt`** — so it never blocks a retry and the
    PO stays on `job.subconPO` for reuse. job-view shows a RED "⚠ Send to <name>
    FAILED … — Try sending again" banner; sla-main shows a red "⚠ <name> send failed"
    pill. A successful send overwrites it with the green sentAt record.
  - **Out-of-hours suggestion push.** A new reactive job arriving OUT OF HOURS that
    matches a subcontractor's area + coverage + `ooh` at the job's priority pushes
    FullAccess|SLAAdmin (office-only) a "🌙 Out-of-hours — suggest <name>" actionable
    notification (tag `subcon-ooh:<key>:<jobId>`, deep-links job-view — never
    auto-sends). Skips Metro Rod on a drainage job (the drainage push already covers
    it). The always-on drainage push is unchanged.
  - **Front-end:** **job-view.html** (office) — the drainage banner became a general
    one: green "✅ With <name> … · Our PO <ref>", red failed state, the drainage
    suggestion, AND a **"📮 Send to subcontractor"** button that opens a picker
    (`openSubconPicker`) listing every active subcontractor with the suggested one(s)
    highlighted (⭐ area + coverage chips, OOH chip), each with a Send button →
    `/sla/jobs/{id}/subcontract {to:key}`. **sla-main `drainTag`** shows sent/failed.
    **subcontractors.html** (👷 Subcontractors — a `#subconMgrLink` button in sla-main
    🛠 Tools shown to ANY office user [FullAccess OR staffType "office"], NOT field;
    distinct from the SLA-admin `#subconLink` "🤝 With subcontractors" jobs list — the two
    buttons used to SHARE an id, which hid the manager, now fixed. View + edit = the same
    office rule, mirroring the server's `canSeeMoney` gate; `_headers` no-cache) is the
    management page — a card per
    subcontractor (name · active · to/cc/replyTo · PO trade + number length · work-area
    chips · base postcode [client geocoded via postcodes.io] + radius · what-to-send
    field toggles · OOH + priorities) — each card is **collapsible, collapsed by default** (a one-line summary: email · areas · radius · OOH · inactive; tap the header/▸ to open; open state survives a save re-render; a new card opens), ＋ Add, ⤵ Import from the PO system, and a
    Leaflet **coverage map** of everyone's bubbles. **TODO/next:** a sidebar NAV entry
    (needs a portal-config `?v=` sweep); attach Metro Rod's reply/job-card emails to
    the job; fold subcontractor PO £ into job costing (it already rolls up via the
    stamped `job_id`).
    - **Office users couldn't press Save (13 Oct 2026).** CAN_EDIT was gated purely on
      the CACHED perms blob (`P.FullAccess` / `P.StaffType` / `mostlaneStaffType`) — for a
      non-Full-Access office user whose cached blob lacks `StaffType="office"` (the slim
      cache drops it, `mostlaneStaffType` is often unset) CAN_EDIT came out false and
      `buildCard` disabled every input + the Save/Add buttons. The server GET + POST share
      the SAME `canSeeMoney` gate, so the page no longer trusts the cached blob: it drops
      the synchronous perms bail and lets **load() be the authority** — a 200 from GET
      /sla/subcontractors sets `CAN_EDIT=true` before `render()`; a **403** shows the
      office-only note. Verified headless (scratchpad `subcon.cjs`): an office user with
      `{FullAccess:"No"}` and no cached StaffType gets editable inputs + an enabled Save
      that POSTs; a field user (403) still sees the note. HTML-only, no `?v=` bump. The
      same "trust the server's gate, not the cached blob" fix applies to any office page
      whose edit controls hinge on `StaffType`.
- **LIVE SETUP (12 Oct 2026): orders send FROM a dedicated shared mailbox `Mostlane Orders
  <orders@mostlane.com>`** — config `sla:subconsender:1` = `{"from":"orders@mostlane.com","via":""}`,
  Metro Rod's Reply-To = orders@ (CC still Enquiries@), test confirmed green via 365. An Exchange
  mail-flow rule "Orders – copy to team" Bccs everything SENT TO orders@ (subcontractor replies)
  to the team. The decline link is NOT an email — it pushes FullAccess|SLAAdmin office users only.
  enquiries@ turned out to be neither mailbox, alias, contact nor group (routing unknown) — it was
  abandoned as the sender. The enquiries@/via notes below are history.
- **Subcontractor orders are SENT FROM enquiries@ via Microsoft 365 (12 Oct 2026).** A test
  to Tanya from `no-reply@mostlane-portal.com` (Resend) never arrived though Resend accepted it,
  so order + test emails now go through Graph **`sendMail` AS a real mailbox**
  (`lib/graphmail.js graphSendMail`, `saveToSentItems:true`) — sender = app_config
  **`sla:subconsender:<tid>`** `{mailbox}`, default **enquiries@mostlane.com**, set on
  subcontractors.html "📤 Orders are sent from" (Full Access; GET /sla/subcontractors returns
  `sender`, POST `{sender}`). **`sla.js sendSubconMail`** (exported) tries 365 first and FALLS
  BACK to Resend (Reply-To = the mailbox) so an order is never lost; the job's
  `subcontract.via` (m365|portal) / `from` / `fallbackReason` + the event line record which
  route, and the job-card test message turns amber "NOT through Microsoft 365 — <reason>"
  on a fallback. **Needs (Jamie, once):** the existing Graph app (same GRAPH_* secrets the
  invoice sweep uses) granted the APPLICATION permission **Mail.Send** + admin consent; scope it
  with an Exchange `New-ApplicationAccessPolicy` to the sender mailbox (otherwise it can send as
  anyone). **enquiries@ reported "MailboxNotEnabledForRESTAPI"** to the delegated connector —
  if 365 refuses with that, the shared mailbox needs fixing in the M365 admin centre; until then
  sends fall back to the portal address. Tests in test-drainage.mjs ("365:" cases).
  **enquiries@ is an ALIAS, not a mailbox** (Graph 404 ErrorInvalidUser), so the config is
  `{from:"enquiries@mostlane.com", via:"jamie@mostlane.com"}` (set live 12 Oct): Graph sends
  through jamie@'s mailbox with `message.from` = enquiries@ (needs Exchange
  `Set-OrganizationConfig -SendFromAliasEnabled $true`, or Send As if it's a distribution
  list); copies land in jamie@'s Sent Items. subcontractors.html has both fields (Shown as /
  Sent through mailbox). graphSendMail retries once with a fresh token on 401/403 (a cached
  token minted before Mail.Send lacks the role).
- **🤝 Jobs with subcontractors — subcontracted-jobs.html (12 Oct 2026).** ONE list of
  everything sat with a subcontractor (🤝 With subcontractors button + open-count badge on
  sla-main; SLA-admin; 👷 Manage → subcontractors.html). Two sources, because the office
  mostly records sub work as a **subcontractor PO** (`po_log.cost_category='subcontractor'`
  — 13 since Aug, none with job_id): (1) `job.subcontract` (a 📮 Send, or the new
  **"🤝 Already with a subcontractor"** on job-view = POST /sla/jobs/{id}/subcontract
  `{name, note}` with NO `to` → record only: no email, no PO); (2) subcontractor POs from
  the last 180 days, matched to a job by job_id else `incidentKey(incident_no | job_ref |
  "Incident - NNNNN" in the description)`; an unmatched PO is still listed ("PO only").
  `subcontractedRows()` (sla.js, exported) merges per job; names collapse by `subKey`
  ("Metrorod" = "Metro Rod"). `job.subcontract.status` = open|done|returned (+ closedAt/
  closedBy/note; a real send now stamps `status:"open"`) via **POST
  /sla/jobs/{id}/subcontract-status** (makes a `fromPo` record for a PO-matched job); a
  PO-only row closes via **POST /sla/subcontracted/po-status** `{key:"po:N", status}`
  (app_config `sla:subconpo:<tid>`). State: office-set done/returned wins, else a finished
  job = done, else open. **GET /sla/subcontracted** (`?count=1` → `{open}`). PO £ only for
  canSeeMoney. Page: With them / Done / Back with us / All, per-subcontractor chips, and a
  **compliance-chart-style TABLE** (12 Oct: was cards — "messy and hard to read"): sticky navy
  header + sticky Subcontractor column, zebra rows, sortable headings (default Days, longest
  first), Work text one line with ellipsis — tap it for a detail row (full text, how/when sent,
  each PO), Days cell tinted green / amber >3 / red >7, ✓ Done + ↩ (back with us) per row.
  A PO-only row whose PO site matches a portal **project** (project name / project site name /
  P-number, normalised) carries `project:{id,number,name,status}` and shows "📁 P0710 Lake Road…"
  linking project-hub (status pill "Project · live"). POs whose site isn't a portal project
  (e.g. Eastney Funeral - New Door, 0090 Havant FRA works) stay "PO only". job-view's green banner gains
  ✓ Done by them / ↩ Back with us / Reopen; a "returned" job reappears in the scheduler
  tray. `incidentKey` now also reads a SPACE after the number ("30389 Brislington DTU").
  **Link + costs (12 Oct 2026):** a PO-only row has **🔗 Link** → search (GET
  `/sla/subcontracted/job-search?q=` — incident/ref/site/words, open first) → POST
  `/sla/subcontracted/link {po, jobId}` stamps `po_log.job_id/job_ref` (so job costing
  gets it too); `jobId:null` unlinks and records `nolink:po:N` in `sla:subconpo` so the
  automatic incident match won't re-attach it (each PO in a job's detail row has ✕ Unlink;
  `po.match` = linked|incident). **Costs (money users only):** the PO £ cell is an input —
  a single PO's cost saves to `po_log.cost_ex_vat` (as if priced in the PO system); a
  no-PO hand-off saves `job.subcontract.cost` (stripped from field reads by `stripMoney`);
  multiple POs are priced per PO in the detail row. POST `/sla/subcontracted/cost
  {po|jobId, cost}`. Row `cost` = priced POs + record cost. **"✓ Done" (this page AND
  job-view's "Done by them") ALSO sets the job to Complete** (Jamie, 12 Oct 2026) —
  subcontract-status `done` runs `patchJob({status:"Complete"})` as an office action (no
  engineer completion gates) when the job isn't already finished; reply `completed:true`.
  ↩ Back with us / Reopen never touch the job's status.
  **A PO matched to a job puts the subcontractor ON the job** (so the SLA board 🤝 tag +
  job-card banner show it): linking stamps `job.subcontract` from the PO
  (`poSubconRecord` — supplier, issued_at, poNumber, `fromPo:true`, status open, or done
  if the job's already finished) when the job has none; `subcontractedRows` lazily does
  the same for any incident-/job_id-matched PO on load. Unlinking removes a `fromPo`
  record carrying that PO number.
  **Older subcontractor POs saved as "materials" are included (12 Oct 2026):** the
  `cost_category` only exists since 5 Aug 2026 (14 POs), but Metrorod ×11 / EPM ×4 /
  Showerman / Montrose had been raised as materials. `subcontractedRows` now reads every
  PO in the 180-day window and keeps one when it is categorised subcontractor OR its
  supplier matches a known subcontractor (`knownSubconKeys` = PO `subcontractors` table +
  portal routing config; `isKnownSubcon`: same normalised key, one containing the other
  (≥4 chars), or exactly a sub's first non-stop word — "EPM"). Checked against every live
  supplier: only those 5 names match (no merchant false positives). The PO rows themselves
  are NOT re-categorised, so job costing still counts them as materials.
  **Email check before sending (12 Oct 2026, Jamie: "be sure that emails being sent out
  are correct"):** pressing Send on job-view now opens a **preview** (`previewSubconEmail`)
  instead of a bare confirm — To / CC / Reply-To / From / Subject, the PO note, ⚠ warnings
  (no postcode / no phone / empty details), the rendered email in a sandboxed iframe, an
  **editable Details box** (only the email text — the job is not changed; re-previews as
  you type), an **editable Target field** (12 Oct 2026 — the SLA response-time line; it
  pre-fills from the job's priority [P1=4h/P2=24h/P3=72h/P4=7 days], the office can type
  any value e.g. "Same day", and **blank hides** the "SLA Response Time Within …" header +
  the Target box; threaded as `opts.target` through `buildMetroRodEmail` → preview returns
  the effective `target`, send + preview + test all carry `b.target`, "" = hide), and
  **✉ Send a test to me** (to the presser's `users.email`, subject
  "[TEST — not sent to X]", no PO, no lock, no record). The preview AND the test show the
  **expected next PO number** (`po.js peekNextPoNumber` — the same read-only lookup
  `nextPoNumber` does, nothing allocated); the note says it's only raised on Send and the
  next free number is used if someone raises a PO in between. A failed earlier attempt
  shows the PO it will re-use. **POST
  /sla/jobs/{id}/subcontract-preview {to, details?, target?, test?}** (SLA admin); the send
  (and the preview/test) take `details` + `target`; `details` is stored in `job.subcontract.details`. Email fixes in
  `buildMetroRodEmail` (5th arg `opts.details`): the Address box now carries the
  **postcode** (it was only in the subject), a 1–3 digit store code is padded ("0148"),
  and `subconDetails` strips the portal's own "↩ …" visit-link lines. A sub with no email
  **Address brand prefix by site type (4 Nov 2026, Jamie):** the Address box leads with the
  customer/premises brand so the sub knows what kind of place it is — **Cobra → "Starbucks,"**,
  **Retail → "The Southern co-op,"**, **ELS + ELS Private → "Co-operative Funeralcare,"**,
  **Wenzels → "Wenzel's,"** (FBC/Chapplins/projects/unknown get none). `addrPrefixForClient(client)`
  is the map; `siteAddrPrefix(env,tid,job)` resolves the client from `job.client`/`storeType` else
  the `sites` record (so a Concerto job with only a siteCode still resolves) and is passed as
  `opts.addrPrefix` on BOTH the send AND the preview/test paths; `buildMetroRodEmail` prepends it
  **guarded so it never double-prefixes** an address that already leads with the brand. Tests in
  test-drainage.mjs (all five brands + no-prefix + no-double).
  **(9 Nov 2026) the brand now ALSO leads the Site line, not just the Address** (Jamie: a Cobra
  site whose NAME doesn't say Starbucks — "Taunton DTU", "Bridgwater JS" — showed the brand only
  buried in the Address, easy to miss). `buildMetroRodEmail` builds the Site box as
  `"<code> <Brand> — <name>"` (e.g. "9639 Starbucks — Taunton DTU"), skipping the brand when the
  name already contains it ("9512 Starbucks Wincanton" stays as-is). Same `norm`/`addrPrefix`
  guard as the Address. (NB test-drainage.mjs has 3 PRE-EXISTING failures on the subject-line
  assertions — the subject appends the Concerto incident `[31502/1]`, a feature the test's
  expected string predates — unrelated to this change; the brand-prefix cases all pass.)
  now gets "X has no email address" instead of "Unknown subcontractor" (only Metro Rod has
  one today). OPEN: the email footer says "Segensworth Business Centre, Fareham, PO15 5RQ"
  — other templates say "Segensworth Road… Titchfield"; confirm the right one.
  **Invoicing line + "We can't take this job" link (12 Oct 2026):** every order email
  carries an amber box "all invoices for this job must quote our PO number <ref>.
  Invoices without it cannot be processed." Per subcontractor, **`declineLink`** (Subcontractors
  page tick, OFF by default; saved by normSubcon + setSubconConfig) adds "We'll take it
  that you've accepted this job unless you tell us otherwise… [We can't take this job]".
  The link = `subconReplyUrl` → **GET/POST /sla/subcon-reply?key=<job|sub|poRef|test>&exp&sig**
  (PUBLIC_ROUTES, HMAC via filesign, 30 days; NO link at all without a signing secret —
  `verifyFileSig` passes unsigned when no secret, which would let anyone decline). GET only
  shows a confirm page (mail scanners pre-open links); POST (optional reason) sets
  `job.subcontract.declined={at,reason}`, status `returned`, an event, and pushes the
  office (actionable `subcon-declined:<id>`, reminds them to cancel the PO). Preview/test
  emails carry a TEST link (records nothing). A job that's moved on (other sub/PO) or was
  already declined shows a polite page. Send now allows a fresh send when the record is
  `returned` (was blocked as "already sent"). job-view shows a red "❌ X can't take this job"
  banner with the reason; subcontracted-jobs shows "❌ Can't take".
  **POs raised outside the job (12 Oct 2026):** many subcontractor POs were raised in the
  PO system with no / a mistyped incident. (1) Matching now tries EVERY number the PO
  carries — incident box, job_ref, then a labelled number in the description ("FOR JOB
  25589/2", "Incident - …", "Ref …") — first one that is a real job wins (10450's box said
  22589/2, its description 25589/2). (2) A PO-only row gets `suggest[]` from
  **`suggestJobsForPo(po, jobs, siteWordFreq(jobs))`** (exported): site = store code (+3)
  or shared distinctive words (idf-weighted; a word only in the job's ADDRESS ×0.3), date
  window job raised ≤120d before…3d after the PO, work words in common (spaces ignored,
  incl. the PO's site box "Eastney Funeral - New Door"); a weak site match needs work
  overlap. SUGGESTION ONLY — the page shows "💡 <ref>?" in the Job cell (tooltip = why) →
  confirm → link; the 🔗 Link modal lists the likely jobs first. Tuned on live data: Worle
  striplights → 29339-Worle JS; Eastney door → 3 Eastney door jobs; Lambourn/Fairoak/
  Farnborough/Archers/Bristol aircon correctly get nothing.
  **NEVER share an in-flight promise between requests (18 Nov 2026).** A Workers
  promise belongs to the request that created it; if that request ends first,
  everyone else awaiting it gets a 500 "This promise was created by a request
  that has since ended…". `lib/once.js` `onceMigration()` did exactly this (kept
  `pending`), so once a phone dropped the request that was running a module's
  migration, EVERY endpoint behind that migration (certs, fleet, messages, van
  check, memos, H&S…) failed in that isolate until it recycled — Jamie hit it on
  61 EM cert jobs. Now only a plain done flag/result is shared and each request
  runs the migration itself until one completes. Same fix for the timesheets
  `PO_PROBE`. Module-level caches must hold VALUES, never promises.
  **5-year flag STATUSES (25 Nov 2026, Jamie):** the 🚩 on a 5-Year cell is now a 3-state flag, stored
  `{s, at, by}` in the same `compliance:unsat:<scheme>:<tid>` map (legacy `1` = unsat): **red flag = unsat** (red —
  remedials to quote) · **yellow flag = quoted** (amber — quote sent, awaiting the client's order) · **green flag = ordered** (green —
  order received, works to do). POST /compliance/unsat-flag `{code,on,status}`. Tapping the icon (edit users)
  opens a picker; Tools → **🚩 Unsatisfactory EICRs** lists every flagged store with status chips + an inline
  status select. `typeStatus()` applies the flag for fiveYear, so the Status light/filters/summary/export
  follow the flag colour, not the date. The flags are a drawn SVG (`flagSvg`) — there is no yellow/green flag emoji. Hidden from client logins unless their `flags` tool is on. Test cases
  in test-compliance-links.mjs.
  **💬 Comments to-do (25 Nov 2026):** Tools → "💬 Comments to-do" on eicr-portal.html (shown only when
  `/stores` says `canComment` — Full Access + Tanya) lists every row with a comment: search, edit in place
  (saves on blur via /compliance/store-comment), **✓ Done** = clears the comment (no history kept), ↗ jumps
  to and highlights the row. Front-end only.
  **🔧 Remedial works required marker (25 Nov 2026):** a spanner inside the Store Code cell of each row on
  eicr-portal.html — faint for edit users (tap to mark), amber badge when marked (tap to clear); view users only
  see it when marked. Independent of the 5-year flag. Map `{code:{at,by}}` in app_config
  `compliance:works:<scheme>:<tid>`; GET /compliance/works-flags (hidden from clients unless their `flags` tool
  is on), POST /compliance/works-flag `{code,on}` (edit). Tools → "🔧 Remedial works required" lists them with
  the 5-year flag status, ✓ Works done (clears) and ↗ (jump to the row). NB saveEditInstant now reads the code
  from `tr.dataset.code` because the cell holds the button.
  **Compliance chart 🚩 unsatisfactory flags (fixed 18 Nov 2026):** the flags
  (eicr-portal.html 5-Year cell, stored as one map in app_config
  `compliance:unsat:<scheme>:<tid>`) SAVED fine but never showed after a refresh —
  `loadUnsatFlags()` was only called from `loadComplianceIndex()`, which nothing
  has called since the 7 Aug portal-native rewrite. It now runs at the end of
  every `loadFromPortal()`. Saves in flight block a reload from overwriting them
  (`unsatSaving`). Server toggle is ONE atomic json_set/json_remove (was read-
  then-write of the whole map — two saves together could drop a flag).
  **Still disconnected (not re-enabled — would recolour cells):** `loadRemedialFlags()`
  (EM ⚠️) and `loadTestedFlags()` (red→amber "tested, cert to file") have the same
  dead caller. Ask Jamie before wiring them in.
  **"📮 Send follow-on works" (18 Nov 2026):** for when a subcontractor has DONE a
  job, it's Complete/Closed, they've quoted for more and the office wants them to
  proceed (the Goring Road / Metro Rod case — before this, Tanya could only flip
  the done/open label, which emails nobody and raises nothing). job-view's banner
  shows the button when `subcontract.status === "done"` (not manual hand-offs). It
  reuses the SAME routes with `{followOn:true, quoteRef?}`: **POST
  /sla/jobs/{id}/subcontract-preview** and **/subcontract**. Server (`followOnState`
  in sla.js): requires the same subcontractor + the first visit marked done; raises
  a **NEW PO** (never reuses the first — `subconPO.followOnOf` marks one an
  interrupted follow-on already raised); email subject "Mostlane - Follow-on works -
  Order <PO>", boxes "Your quote ref" + "Follows our order <first PO>", no SLA
  target unless the office types one; the previous record moves to
  `job.subcontractHistory[]`; the job is **re-opened to "Sent to Subcontractor"**
  (closedAt cleared, prevStatus "Pending") — toSubconStatus alone leaves finished
  jobs untouched. Lock is per visit (`subcon:<key>:<id>:fo<visit>`). A failed
  follow-on email keeps its PO; "Try sending again" continues it as a follow-on
  (`subcontract.followOn` with no sentAt). **PO supplier name** for every portal
  subcontractor PO now comes from the PO system's own list when it matches
  (`poSupplierName` — "Metrorod", not the routing list's "Metro Rod"), so one firm
  isn't split across two supplier names.
  **"Sent to Subcontractor" status (12 Oct 2026):** a BUILT-IN job category
  (`SUBCON_STATUS`, sla.js) that `getCategories` always injects (purple #7c3aed,
  `system:true`, recolourable, delete refused). `toSubconStatus` moves a job into it on a
  📮 send, a 🤝 hand-off, a PO link and Reopen — remembering `subcontract.prevStatus` and
  setting `subcontract.statusSet` so it happens ONCE (an office status change afterwards is
  never overridden); `fromSubconStatus` restores prevStatus on ↩ Back with us, "can't take
  this job" and Clear; ✓ Done → Complete (unchanged). A finished job is never moved.
  Existing open subcontracted jobs are moved on the next /subcontracted load — EXCEPT jobs
  with one of our engineers assigned (left alone). /not-attended treats the status as parked.
  sla-main: the chip is a primary chip; selecting it shows `#subChips` (one per
  subcontractor, `activeSub`) + "📋 Full history →" = subcontracted-jobs.html?tab=all&sub=<key>
  (that page now reads ?tab/?sub).
  Tests in test-drainage.mjs. Not in the sidebar (needs a portal-config ?v= sweep).
- **Co-op spreadsheet feed (21 Oct 2026 — replaces the Zap's "add a row" step).** Every NEW
  Concerto job made by the email intake (templates `concerto-job` / `concerto-helpdesk`,
  outcome `created`) also gets a row on the **Concerto** tab of SharePoint
  `Mostlane Construction/Admin/Co-op/Concerto Reactive Maintenance.xlsx` — `lib/coopsheet.js
  appendCoopSheetRow` via Graph (`graphmail.js graphJson`; app needs **Files.ReadWrite.All**
  application permission). Row = we (max+1) · order no. (zeros stripped, "32141/1") · store
  no. (text, 4-digit) · type (sites.client → Retail/ELS/COBRA) · store name · short
  description (`shortDescription`: Concerto tag / Observation / ACCESS TIMES stripped, ≤70
  chars) · trade (`sheetTrade` from classifyWork: Drainage/Electrician/Plumbing/Glazing/MT
  (Multi-trade)) · M round-trip miles (site_miles, else Google HQ PO15 5RQ ×2) + the sheet's
  N/Q/R/S formulas. Target row = first blank row (B/E/F empty) under the "Order Number"
  header; an order already anywhere on the tab is SKIPPED (never doubles a hand-typed row).
  Fail-soft: the job lands regardless; the intake log reason says "added to the Co-op
  spreadsheet (row N)" or "⚠ Co-op spreadsheet not updated: …". Config app_config
  `coopsheet:<tid>` `{enabled, driveId, itemId, sheet}` (defaults = that workbook). Office API
  GET `/email-intake/sheet-check`, POST `/email-intake/sheet-add {reference}` (backfill/retry);
  email-intake.html "📊 Co-op spreadsheet" card. Approve-from-review does NOT add a row (use
  the card). If the file is moved/renamed in SharePoint the item id still holds; a renamed TAB breaks it.
  **Zap parity (21 Oct):** short description is a 4–8 word AI summary like the Zap's (`aiShortDescription`,
  falls back to the trimmed text); store name = the EMAIL's site name ("Cowes, Mill Hill Road"), mileage
  looked up by the portal site name in `site_miles` (round trip). An order ALREADY on the sheet (typed by
  hand) only gets its BLANK trade / mileage / formula cells filled — nothing typed is overwritten. Every
  written row copies the row above's formatting cell by cell (`copyRowFormat`: number formats, font, fill,
  alignment, cell borders) via Graph `$batch` (`graphmail.js graphBatch`).
  **Reliability (21 Oct, after the first live day: 3 of 24 rows missed in a 5-email burst — 503/429
  FileOpenHost*):** `graphJson` retries 429/503/504 up to 4× (Retry-After / 1.5→12 s backoff); writes are
  serialised by a D1 lock `coopsheet:lock:<tid>` (60 s stale) so a burst can't pick the same free row; a
  row that still fails is queued in app_config `coopsheet:pending:<tid>` and the 5-min cron
  (`sweepCoopSheetPending`, 4/tick, gives up after ~24 h) retries it — the intake reason says "will retry
  automatically" and the email-intake card lists what's waiting. A store that isn't a portal site (e.g.
  4150 Hinton Park) takes its Type + mileage from the sheet's OWN earlier rows for that store number.
  **The Concerto data is an Excel TABLE (22 Oct):** writing to the cells under it left new rows OUTSIDE the
  table (no banding) and `copyRowFormat` then stamped one row's band colour on every new row. Now `writeRow`
  finds the table (`findTable`, the one whose range holds the "Order Number" header) and adds rows through
  `POST …/tables/{id}/rows/add` so Excel styles them; a spare blank row already inside the table is just
  filled; rows sitting directly under the table are moved INTO it first (read formulas → clear → re-add, text
  numbers kept as text, originals restored if the add fails); with a totals row the new row goes above it.
  `copyRowFormat` now runs only when the tab has NO table. One-off tidy `repairTableRows(from)` (absorb strays +
  `format/fill/clear` on feed rows from 233) runs once from the cron (`sweepTableFix`, flag app_config
  `coopsheet:tablefix:<tid>`; delete the flag to re-run) and on demand via POST `/email-intake/sheet-repair {from}`.
  **"Fill in the blanks" speed (22 Oct):** filling an existing row no longer makes the AI short-description
  call (`rowInfo` now returns `desc:null` + `descText`; `writeRow` only summarises for a NEW row) and, with the
  table, no longer runs `copyRowFormat` (~85 reads + ~80 writes) — those two were the slow part.
  **Daily intake check (21 Oct, `lib/intakecheck.js`):** the 5-min cron runs `sweepIntakeCheck` once a day
  from **07:30 London** (dedupe app_config `intakecheck:sent:<tid>` = the date) over the last 24 h and
  emails ONLY when there's something to fix: email failed / still in Needs a look / a client-domain email
  ignored; a Concerto job no longer on the board; a Concerto job not on the sheet, on it twice, or
  missing trade/mileage/type/name (or a cut-off description); a row queued >30 min; a working day with
  ZERO emails (the Outlook forward stopped). Sent from the orders@ mailbox via `sendSubconMail` (365,
  Resend fallback) + a push to the owner. Recipients in app_config `intakecheck:<tid>`
  `{enabled, recipients[]}` (blank = the owner's users.email); email-intake.html "🩺 Daily intake check"
  card: on/off, recipients, 🔍 Check now (GET `/email-intake/daily-check`), 📧 Check & email now
  (POST `{force:true}`; POST `{config}` saves).
  **⚠ Live issue marker on the SLA board + sidebar (21 Oct):** the same check (7-day look-back, no cosmetic
  description warnings, 24 h silence rule) is saved to app_config `intakecheck:live:<tid>` by the cron every
  15 min (`sweepLiveIssues`) and re-run straight after any fix (Email intake rerun/approve/dismiss/sheet-add,
  or the panel). **GET /email-intake/issues** (`?fresh=1` recomputes) + **POST /email-intake/issues/fix
  {ref}** (adds/fills the spreadsheet row) are open to ANY office user (`canSeeMoney`; the rest of
  /email-intake stays SLA-admin). portal-config `intakeWarn()` (office/FullAccess only, polls 2 min) puts a
  pulsing ⚠️ beside "SLA / Jobs" in the sidebar and a "⚠️ N" pill in the sla-main header; both open a panel
  with one-tap fixes for spreadsheet rows and links to Email intake for the rest (admins), and vanish when
  the list is empty. portal-config `?v=46`, SW `mostlane-v147`.
- **Manual setup (dashboard — no MCP tool for it):** (1) Cloudflare → the chosen
  domain → **Email Routing** on; add address `jobs@<domain>` → **Worker:
  mostlane-api**. The domain's DNS must be on Cloudflare. (2) Outlook rule on
  enquiries@: from `noreply@concerto.co.uk` (+ any other job senders) → **forward**
  (not redirect — forward re-sends from mostlane.com so it passes SPF/DMARC at
  Cloudflare) to `jobs@<domain>`. Dormant until (1)+(2) are done — the `email`
  export just sits unused.

## SiteLog GPS verification + timesheet emails (sitelog-api.js + routes/sitelogts.js — 12 Oct 2026)
- **Every sign-in AND sign-out must be GPS-verified at the site** (Jamie: "No location, no event
  recorded"). `sitelog-api.js verifySiteLocation(env, siteName, lat, lng)` (haversine vs
  `sites.lat/lng/radius_m`, default 500 m) gates `/confirm-checkin` and `/confirm-checkout`: no
  fix → 400 `no_location`, outside → 400 `outside_site`, nothing written. `/confirm-checkout` also
  requires the visit to belong to the calling phone (`deviceToken` → `devices.person_id`, else 403).
  `visits` gained `sign_in_verified/sign_in_distance_m/out_lat/out_lng/out_accuracy/
  sign_out_verified/sign_out_distance_m`. `/scan` away from every site with a visit open returns
  `outside_site_signed_in` (no sign-out offered). `/checkin-unmatched` is 410. **Always ❌ (never
  verified):** auto sign-out (16:00 sweep / transfer), admin `/add-visit`, `/manual-checkout`, and a
  `/update-visit-times` edit resets the edited side. 519 historic in-radius sign-ins were backfilled
  ✅; historic sign-outs stay ❌. SiteLog repo (`Mostlane/SiteLog` docs/): app.html refuses sign-out
  without a fix + sends lat/lng/accuracy/deviceToken; admin.html `gpsMark()` shows ✔/✘ (distance on
  hover). Test `node --no-warnings worker/tools/test-sitelog-gps.mjs` (14). NB the OLD standalone
  worker on api.site-log.co.uk is NOT patched — a direct call there bypasses the checks; retire it.
- **One person per worker — a phone that forgets them never makes a duplicate (12 Oct 2026).**
  Workers scan daily in the browser (no app); identity = a device token in IndexedDB/localStorage
  plus the server's HttpOnly `ml_did` cookie (Domain=site-log.co.uk). Zane Leopold's browser kept
  nothing (two new ids 30 s apart → private tab / QR-app viewer) and SiteLog silently created 3
  "Zane Leopold"s. Now: (1) the scanner, finding no stored id, calls **GET /device-recover** (reads
  the cookie; returns its token if it belongs to a live person) BEFORE minting a new id;
  (2) **/register** links an unknown phone to an existing person instead of creating one when the
  cookie's owner has the SAME typed name (`adoptCookieDevice`) or when exactly one live,
  non-transfer person has the same first+last+company (`findSamePerson` → status `relinked`,
  the scanner tells them to use a normal browser tab next time); ambiguous / different company /
  archived → a new person as before. (3) "Not you?" (`clearDeviceToken`) now POSTs
  **/device-forget** (clears the cookie) and sets localStorage `ml_no_recover`, so a handed-over
  phone never recovers the previous person; /scan and /me never adopt on their own. Also
  `navigator.storage.persist()` on load. Scanner SW `sitelog-v11`. Test
  `node --no-warnings worker/tools/test-sitelog-identity.mjs` (16). Duplicates before this: Zane
  , Mariusz Mlynarczyk ×3, Ryan Diggens ×2, Jamie Line ×3 — all merged into the original record 12 Oct
  (visits + devices repointed); SiteLog now has no duplicate names.
- **Scan log — why a scan didn't sign anyone in (15 Oct 2026).** Table **`scan_log`** (sitelog-db,
  self-migrating, pruned 180 days): `handle()` now wraps `/scan`, `/confirm-checkin`,
  `/confirm-checkout` (the old body is `handleInner`) and logs every attempt — kind scan|sign_in|
  sign_out, outcome (the response `status`), `refused` (anything but confirm_check_in /
  confirm_sign_out / first_visit / checked_in / checked_out), reason, device→person, site, lat/lng/
  accuracy, distance, nearest site. The scanner's existing `/log-failed-scan` beacon (location
  permission denied / unavailable / timeout on the PHONE — never reached the server otherwise) was a
  silent no-op; it now writes `phone_<type>` rows (+ the phone's message). Admin **GET /scan-log?days=&
  refused=1**. Portal **sitelog.html → 🚫 Scans that didn't sign anyone in** (Full Access, 1/7/30
  days) lists refusals in plain English + "offered a sign-in but never confirmed it" (a
  confirm_check_in/sign_out scan with no sign-in/out from that phone within 20 min). Test
  `node --no-warnings worker/tools/test-sitelog-scanlog.mjs` (11).
- **Which site a scan belongs to — `chooseSite` (21 Oct 2026).** Starbucks Jubilee Street and
  Brighton North Road are **45 m apart**, both 500 m radius; picking the nearest pin let 10–25 m of
  GPS wobble flip Zane between them (20 Oct: transferred to North Road at 10:03, back at 13:08). A
  smaller radius cannot separate pins 45 m apart (and 250 m would have refused Ryan's genuine 16 Oct
  sign-out at 260 m). `sitelog-api.js chooseSite` (used by /scan and /sync-event): (1) an OPEN visit
  whose site still contains the fix wins; (2) among sites within 60 m of the closest, the person's
  most recent site (30 days) wins; (3) else nearest. /scan replies carry `alternatives` (the near-tie
  site names) for a future "which site?" picker in the scanner (Mostlane/SiteLog, not built). Trade-off:
  moving between two overlapping sites now needs a sign-out first. Test
  `node --no-warnings worker/tools/test-sitelog-sitepick.mjs` (6).
- **Sign-in / sign-out push to the owner (16 Oct 2026).** Every confirmed sign-in or sign-out
  (`/confirm-checkin`, `/confirm-checkout`, and offline `/sync-event` replays) pushes
  `sendToUser` → title "🟢 Ryan Diggens signed in — <site>" / "🔴 … signed out", body = company +
  "On site now (N): name, name…" (moved-from shown on a transfer), url /sitelog.html. Hooked in the
  `handle()` wrapper (`queueSignPush`, ctx.waitUntil — never delays the scan; refused scans send
  nothing). Recipients: app_config `sitelog:pushnotify:<tid>` = `{enabled, recipients:[usernames]}` on
  the MAIN DB; no row = OWNER_USERNAME only; `enabled:false` mutes. Auto sign-outs (16:00 sweep) do
  NOT push. Test `node --no-warnings worker/tools/test-sitelog-signpush.mjs` (11).
- **One admin screen — phase 1: 👷 People tab (1 Nov 2026).** sitelog.html now has admin tabs (`#tabs`: 📊 Overview = the old cards, 👷 People; `#people` deep-link). People = search + Active/Archived/All, add, edit (name/company/purpose/portal link datalist from /users/main/24-7 docs), archive, "Forget their phone" (/reset-device), merge (auto "appears N times" same-name groups + manual), and **📲 New phones waiting** (device_transfers approve/reject with a same-name guess). Phone-transfer temp records (`is_transfer_pending`, now returned by /engineers) are hidden from the list. **Pay is Full Access only** (Jamie's decision): `routes/sitelog.js` proxy strips `MONEY_FIELDS` from GET /engineers and from /update-engineer + /add-engineer bodies for non-Full-Access, and 403s /job-costing. /merge-people now also repoints `scan_log`. Test `node --no-warnings worker/tools/test-sitelog-admin.mjs` (10). Agreed plan (SiteLog CLAUDE.md "Next up 3"): People → visit editing + Problems → Sites + Companies → Documents → retire admin.html, then **replace the 4-digit PIN (`SITELOG_ADMIN_SECRET`) with a long random secret** (approved).
- **Site Log admin page REBUILT as 4 tabs (1 Nov 2026, Jamie: "rubbish for admin… tidy, less complicated, all the info quick… only through the portal").** sitelog.html: admins get **🟢 Now · 📋 Logs · 👷 People · ⚙ Settings** (non-admins still just see the scan button; admins get a small 📲 Scan in the header). **Now** = on-site list grouped by site (refreshes every 60 s) + "Today so far" tiles (people, hours, still on site, missed sign-outs, failed scans, not confirmed — the problem tiles open Logs filtered to problems). **Logs** = pick a person and/or site + Today/Yesterday/This week/Last week/This month/Last month or any from–to (capped ~3 months) → one card per person (green/amber/red stripe + badges: missed sign-out, failed scan, not confirmed, on site now, not location-checked, or ✓ All complete), every visit with In/Out times, a **green ✓ / red ✗ location check and a 📍 Map button on EVERY event** (greyed "📍 —" when no location was recorded), distance from site, status pill + note, and **failed scans inline as red rows** (with why + distance + their own map); "only show problems" toggle, Expand all, CSV. Backend **GET /sitelog-ts/logs?from=&to=&person=&site=** (`sitelogts.adminLogs` — loadPeriod + scan_log refused rows incl. unregistered phones, signed map links; a refused scan's map focuses that scan via key `pid|day|scan:<at>|x`) and **GET /sitelog-ts/pickers** (people excl. transfer temps + sites). **Settings** = timesheet emails + re-send sites + visitor arrival messages. The old Timesheet card, refused-scan card and the link to the old site-log.co.uk dashboard are gone. Test `node --no-warnings worker/tools/test-sitelog-logs.mjs` (14).
- **Now tab detail + soft scans (2 Nov 2026).** The 🟢 Now list reads **GET /sitelog-ts/now** (`sitelogts.liveNow`): every open visit (all sites) with the sign-in's location check (✓ verified + metres + 📍 map, or why not: offline / office-added), time so far, and a red "since <date>" if left open from a past day; plus **🟣 Scanned, not confirmed** = today's `scan_log` offers never tapped (confirm_check_in / confirm_sign_out / first_visit), merged per person+site, gone once they sign in/out. Each has **✕** (dismiss) and **Make it a sign-in / sign-out** → **POST /sitelog-ts/soft {action:dismiss|signin|signout, ids}**: sign-in uses the FIRST scan's time+GPS, sign-out the LAST; verified only if that fix was inside the boundary; the visit carries `office_from_scan` ("Sign-in confirmed by X from a scan at HH:MM", shown in Logs/timesheets). Scans are never deleted — `scan_log.dismissed_at/by/as` marks them, and dismissed scans no longer feed the timesheet "scanned but not confirmed" fallback. Unregistered phones can only be dismissed. (/on-site with no `site` now also returns all open visits.) Map tiles = OpenStreetMap (CARTO needs a key now; map page sends `Referrer-Policy: strict-origin`). Tests in test-sitelog-logs.mjs (30).
- **Only a real QR scan counts as a scan (2 Nov 2026).** The app re-scans by itself (every 60 s while open, on coming back on screen, on page restore, the Refresh button) — those were logged as `kind='scan'`, so they looked like people scanning (Koyes/Zane "sign-out offered" minutes after signing in; 16 of 63 sign-out offers since 15 Oct). Now `scan.html` adds `qr=<time>` when a QR opens SiteLog; app.html reads it ONCE (strips it from the URL + remembers it in localStorage `ml_qr_used`), and only the first successful /scan after a fresh (<10 min) stamp is sent as `auto:false`; everything else sends `auto:true`, which the `handle()` wrapper logs as **`kind='recheck'`**. Rechecks never appear as soft scans, failed scans, map events or the timesheet "scanned not confirmed" fallback (all filter on kind='scan' / exclude 'recheck'). Old app versions (no flag) still log as 'scan'; the Now list additionally ignores a sign-out offer within 20 min of the sign-in. Test cases in test-sitelog-scanlog.mjs.
- **🧾 Timesheet tab (2 Nov 2026).** sitelog.html tab `ts` (`#ts`): date chips/from–to + a tick-list of ACTIVE SiteLog people
  (none ticked = everyone with visits) → an on-screen copy of the emailed PDF (navy header sheets: summary table, then one
  sheet per person with chips + visit rows, ✓/✗ dots, 📍 map links) and **⬇ Download PDF**. Backend: `/sitelog-ts/data` takes
  `from`/`to`/`people` (comma ids), `/sitelog-ts/pdf` takes `{from,to,people}`; `rangePeriod` (≤93 days, kind `range`, title
  "SiteLog timesheet") + `pickPeople` (a chosen person with no visits still gets a "No visits" sheet). loadPeriod people now
  carry `id`. Page widens to 1080px on this tab (`body.wide`). Tests in test-sitelog-timesheets.mjs (57).
- **🗺 Sites tab — map of every SiteLog site (2 Nov 2026).** sitelog.html tab `sites` (`#sites`): **Google Maps** (JS API lazy-loaded with the same restricted browser key sites.html uses; Map/Satellite toggle; `gestureHandling:cooperative` so the page still scrolls on a phone; switched from Leaflet+OSM the same day); a pin + boundary circle per site (colour by category, green ring = people on site now, archived behind a toggle), plus a list. Tap a pin/row → inline editor: name (read-only for project sites — renamed on the project), boundary metres (number + slider, circle updates live), pin (drag it, tap the map, or postcode → postcodes.io), worker + visitor arrival messages, Archive/Restore. Save = SiteLog `/upsert-site` FIRST (with `oldName`), then — only when the name or pin changed and the site is on the portal register — portal `/update-site` (`siteLog:true` for non-projects) so the register stays the master. Archive/Restore also flips the portal `siteLog` tick (not for projects). ＋ Add a site = tap the map → portal `/add-site?category=site` (S-number, `siteLog:true`) then upsert radius/messages; projects come via the project wizard. Backend: new admin **GET /site-stats** (visits, last visit, on site, grouped by `visits.site_code`); `/upsert-site` now falls back to the NEW name when `oldName` isn't found (the portal's own sync arriving second used to be able to create a duplicate). NB a rename does not rewrite old `visits.site_code`. Test: scratchpad `stmap.cjs` (Google Maps stubbed — the sandbox can't load it).
- **SiteLog holds only QR sites (2 Nov 2026 tidy).** SiteLog had ~500 geofences (every portal site). Now only
  **Projects + any site ticked "Use for SiteLog sign-ins"** (`sites.data.siteLog=true`, tick on the sites.html edit
  modal) are pushed: `sites.js siteLogEligible(site)` gates `syncSiteToSiteLog` (used by /add-site, /update-site,
  projects-api, compliance store-meta pins) and costing's register add/update; unticking archives the geofence;
  sitelog.html "Re-send" sends eligible sites only. 470 unused SiteLog sites were ARCHIVED (not deleted; list kept in
  sitelog-db table `sites_tidy_20261102`); kept = all Projects, sites with a sign-in in the last 12 months, any
  scan/document, and the Brighton/Hove Starbucks (Cobra) stores, which carry siteLog=true in the portal. The portal
  Sites list is untouched — it remains the full record. **GET /sites on api2 is now admin-only** (it was a public
  list of every site + coordinates + rules); docs/import-sites.json was deleted from the public SiteLog repo.
- **Site Log admin permission `SiteLogAdmin` (16 Oct 2026).** The office view of SiteLog (sitelog.html:
  🟢 on site now, 🧾 timesheet emails/PDFs, 🚫 refused scans, site push) + the `/sitelog/*` admin proxy +
  `/sitelog-ts/*` are gated **FullAccess | SiteLogAdmin** (was Full Access only). It is a SEPARATE key
  from `SiteLog`, which stays the scanner-launch tile that links an engineer's phone — granting an
  engineer the scanner must never expose everyone's hours. Sidebar entry "Site Log" → sitelog.html,
  perms `["SiteLogAdmin"]`; main.html tile MAP `SiteLog:["SiteLog","SiteLogAdmin"]`. Toggle in Users
  Admin → Sites & assets. At launch only the Full Access users (Jamie/Greg/Joe) have it — no one else
  was granted. Added to login PERM_KEYS + portal-config slim list; portal-config `?v=44`, SW `mostlane-v145`.
- **Worker "My Hours" in the SiteLog app (1 Nov 2026).** The app's History card (now **My Hours**)
  reads **GET /my-timesheet?deviceToken=&week=** (sitelog-api.js → `sitelogts.personWeek`), which runs
  the SAME `loadPeriod` as the office timesheet (now takes `{personId}`), so the worker sees exactly the
  hours the office sees — missed sign-outs, scanned-not-confirmed, ✓/✗ location checks — week by week
  (‹ Earlier / Later ›), plus "Scans that didn't go through" from `scan_log` in plain English. The old
  client-side list (UTC days, its own maths) is kept only as a fallback (`loadHistoryListOld`). No
  coordinates or ids are returned. **The Summary card now reads GET /my-summary?range=this_week|last_14|this_month|last_month|all** (`sitelogts.personSummary`, same loadPeriod — totals by site with open/missed/unconfirmed counts; the app falls back to the old /my-visits sum if it fails). /sync-event: a re-sent offline sign-out already applied returns `duplicate_ignored` (was a false pending row). Test `test-sitelog-offline.mjs`. **api.site-log.co.uk was retired 1 Nov 2026** (the `sitelog-api` worker had become an old PO-system copy; the address no longer resolves; delete that worker after 8 Nov). Only api2 is live.
- **Timesheet PDFs emailed automatically** (`routes/sitelogts.js`, mounted `/sitelog-ts`,
  FullAccess; PDF `lib/sitelogtspdf.js`, A4 landscape): page 1 = everyone's hours (visits · hours ·
  missed sign-outs · still in · not verified), then a page per person — every visit with sign-in /
  sign-out times, a DRAWN green tick / red cross per event (WinAnsi has no glyphs), distance from
  site, rows highlighted red = missed sign-out (auto-closed; hours counted but flagged as assumed),
  amber = still signed in. **Daily**: cron (`sweepSitelogTimesheets`, every 5-min tick) sends once
  every visit started today is closed, from 16:00 London, or at 20:00 regardless; no visits = no
  email. **Weekly**: Monday ≥07:00 London, previous Mon–Sun. Dedupe in app_config
  `sitelog:tsmail:sent:<tid>`; config `sitelog:tsmail:<tid>` = `{enabled,daily,weekly,recipients[]}`
  — nothing sends until recipients are saved on **sitelog.html → 🧾 Timesheet emails** (Full Access;
  also Today's / Last week's PDF preview + Send now). Endpoints GET/POST `/config`, POST `/pdf`
  `{kind,date}`, POST `/send`. Needs `RESEND_API_KEY`. Test
  `node --no-warnings worker/tools/test-sitelog-timesheets.mjs` (25).
  **"Scanned but not confirmed" fallback (17 Oct 2026):** `loadPeriod` also reads `scan_log`
  (`kind='scan'`, outcome confirm_check_in/confirm_sign_out = the phone was OFFERED a sign-in/out
  that was never pressed). Used ONLY where no real event exists: (a) a missed sign-out (auto, or
  open on a past day) takes the LAST unconfirmed sign-out scan after sign-in that day as its out
  time; (b) a sign-in scan with no visit around it (not inside a real visit, not within 20 min
  before one starts) becomes a visit, ending at a later sign-in scan at the SAME site ≥30 min on
  that day, else no hours. Only scans 05:00–21:00 London count. State `scanned` (+`scannedIn`/
  `scannedOut`), purple in the portal Day/Week view, the PDF (row + legend + chip) and the email
  line; `personTotals().scanned`. Real-data cases it was built against: a sign-in scan at another
  site while still signed in (ignored), a re-scan before a later confirmed sign-out (ignored).
  **A "sign out?" offer within 60 min of the sign-in is NEVER used as the out time** (`EARLY_OUT_MS`, also the Now list):
  it's the app re-checking (before 2 Nov rechecks were logged as scans) — Oleh 28 Oct got 0h 16m from an 08:17 offer
  15 min after signing in; now that day reads as a missed sign-out to 16:00.
  A sign-in scan within 30 min AFTER a real sign-out is also ignored (someone walking off — Zane's
  daily 16:08 'North Road' scan as he leaves Jubilee Street).
  **📍 Location map per event (21 Oct 2026).** Every sign-in / sign-out with a stored fix (visits
  lat/lng, out_lat/out_lng; scanned-but-not-confirmed use the scan's) gets a signed link
  **GET /sitelog-map?key=<personId>|<date>|<visitId>|<in|out>&exp&sig** (PUBLIC_ROUTES, HMAC via
  filesign; NO links at all without a signing secret, so it never falls open). The worker renders a
  standalone Leaflet page: that person's whole day — sign-ins (green), sign-outs (blue), unconfirmed
  scans (grey), refused scans (red) from `scan_log` — with every named site + any site within 1 km
  drawn as its geofence circle, the clicked event focused with its GPS-accuracy ring, and a tappable
  list (time · what · site · metres from it · ✔/✘). `personDayEvents()` builds it. Links: /data mints
  them for SiteLog admins (7 days, 📍 next to each time in sitelog.html's Day/Week view); the email
  mints them for the recipients (90 days) — the email now lists every event per person with 📍s.
  Auto-closed sign-outs have no pin (no location). Origin = `env.API_BASE_URL` else the workers.dev host.

## Yard gate (routes/tuya.js + yard-gate.html — Aug 2026)
The yard's FAAC 415L gate has a Tuya 4-channel WiFi relay (device
`bf7240c4db7fedd458froe`, Central Europe DC → `eu`/tuyaeu.com). It's a
**LATCHING relay on channel 1 (`switch_1`)**: `switch_1=true` opens (gate stays
open), `switch_1=false` closes (stays closed) — NOT a momentary pulse. The route
signs Tuya Cloud v1.0 HMAC requests server-side so a portal button drives it.
- **Secrets (dashboard):** `TUYA_ACCESS_ID`, `TUYA_ACCESS_SECRET` (Tuya IoT Cloud
  project → Overview → Authorization Key). Device ids/DP codes live in app_config
  `tuya:config` so they're editable without redeploy.
- **`tuya:config`:** `{region:"eu", gateDeviceId, openCode:"switch_1", openValue:true,
  closeCode?, closeValue?, stateDeviceId?, stateCode?, stateOpenValue?, thresholdMins:10,
  repeatMins:30}`. **closeCode defaults to openCode, closeValue defaults to the
  opposite of openValue** — so a latching gate needs only the open fields set.
- **MOMENTARY/inching mode (the real gate):** the module PULSES switch_1 and the
  FAAC toggles open↔close on each pulse. So **Open and
  Close BOTH send the SAME pulse** (`pulseGate` = openCode/openValue); they differ
  only in intent. **`pulseGate` sends a SINGLE command** (`switch_1=true`) and
  lets the Tuya relay's own inching/momentary setting auto-release it — one
  command = one button push = the FAAC toggles. **This is the form that ran
  correctly for weeks and is what's live (reverted 30 Sep 2026).**
  **DO NOT add an explicit release.** A press+RELEASE variant (a second
  `switch_1=false` ~800ms later) was tried on 27 Sep 2026 to self-heal a latched
  relay during the Tuya licence outage, but once the device inching is working
  the release is a SECOND edge — the gate toggles open then straight back
  ("opened then wouldn't do anything"). Jamie confirmed the single-pulse form
  worked perfectly before the licence issue, so it was restored. If the relay
  ever latches ON again (opens once then ignores every command), the fix is to
  **re-enable inching/momentary on the Tuya device**, NOT to add a release here.
  NB the portal log records a pulse as "success" whenever Tuya
  ACCEPTS the command, which doesn't prove the relay physically changed state. The relay can't report state, so the portal **TRACKS it** in
  app_config **`tuya:gatestate`** `{open,at,by,device}`: each successful pulse
  flips it. **Every Open/Close press ALWAYS pulses (30 Sep 2026) — no tracked-state
  suppression.** The old `if (tracked === wanted) return already:true` short-circuit
  silently SWALLOWED a real press whenever the portal's guess matched the button —
  the "a command does nothing / not reliable" fault. Because the relay is a momentary
  TOGGLE with no sensor and is also worked by fob/keypad, the tracked state is only a
  guess and drifts, so the guard threw away genuine presses (Jamie had to Mark
  open/closed mid-sequence to un-stick it). The tracked state is now a DISPLAY HINT
  only (set to the button's intent after each pulse); **do NOT re-add an "already"
  guard** — for a toggle relay both buttons send the identical pulse, so it never
  prevented anything real, it only lost presses. `/tuya/gate/state` returns the
  TRACKED state (not a device read — that's why it used to be stuck on "closed").
  **Drift fix:** if the gate is used by fob/keypad, Full-Access can correct the
  tracked state without a command via **POST /tuya/gate/set-state** `{open}` (the
  "Mark open/closed" buttons). `readGateOpen`/`canReadState` remain for a future
  real contact sensor but are unused in momentary mode.
- **Access hours (PER USER):** `tuya:config.access.byUser[<lower username>] =
  {windows:[{days:[0..6 Sun..Sat], from:"HH:MM", to:"HH:MM"}]}` (Europe/London;
  a user with no windows is unrestricted; overnight windows supported). Enforced
  server-side per operating user on open/close — **Full-Access always bypasses**;
  a blocked op returns 403 `denied:"hours"`. Managed on the page's **⏰ Access
  hours** card (FullAccess): a **Current restrictions** list (each person → Edit /
  Remove) + an editor that tags one or MANY people (searchable checkbox list) with
  the same windows. POST /tuya/config accepts `{accessUsers:[…], accessWindows}`
  (tag several), `{accessUser, …}` (one), and `{accessRemove:name|[names]}` (clear;
  empty windows also clears). `/tuya/gate/state` returns the caller's OWN summary
  + `allowedNow`.
- **Endpoints** (YardGate|FullAccess to operate; FullAccess to configure): POST
  /tuya/gate/open + /tuya/gate/close (both pulse), **POST /tuya/gate/set-state**
  (FullAccess drift fix), GET /tuya/gate/state (tracked open/since/by + access
  summary + allowedNow), GET /tuya/gate/log (entries `{user,action,device,at}`,
  action open|close|mark-open|mark-closed, kept 100), config GET/POST,
  device-status/devices setup tools. `checkGateLeftOpen` on the 5-min cron reads
  the TRACKED state and pushes if left open past `thresholdMins`, re-nudging every
  `repeatMins`. **Recipients (Aug 2026): `cfg.alertUsers` — a specific username
  list if set, ELSE all FullAccess admins** (was owner+YardGate; YardGate-only
  holders are no longer alerted). Managed on the page's **🔔 Left-open alerts** card
  (FullAccess only): threshold + repeat mins + a searchable recipient picker (empty
  = all admins); POST /tuya/config accepts `{alertUsers:[…], thresholdMins,
  repeatMins}`.
- **Geofence — must be AT the yard (Aug 2026):** non-Full-Access users must
  share their location AND be within `tuya:config.geo.radiusM` of
  `geo.lat/geo.lng` to operate — stops accidental remote operation. Enforced
  server-side on open/close (`haversineM`): the client sends `{lat,lng}` (from
  `navigator.geolocation`) and a distance > radius returns 403 `denied:"location"`;
  no coords → 403 asking to turn location on. **Exempt = Full-Access OR the
  per-user `YardGateAnywhere` permission** (set in Users Admin next to YardGate;
  OFF by default so the geofence applies to everyone else). The client asks for a
  FRESH fix each time (`maximumAge:0`), so the browser re-prompts unless the user
  chose "always allow". Set on the page's **📍 Gate location**
  card (FullAccess: stand at the gate → "Use my current location" + radius, POST
  /tuya/config `{geo:{lat,lng,radiusM}}`; `{geo:{clear:true}}` turns it off).
  `/tuya/gate/state` returns `needLocation` (this caller must prove location) +
  `geo:{enabled,radiusM}`. **Off until an admin sets the location on site.**
- **Safety check before EVERY operation:** Open/Close first open a confirm modal
  ("safe to operate & clear of obstruction") — Cancel aborts, Proceed sends. The
  modal shows a live **gate-camera snapshot** via **GET /tuya/gate/snapshot-url**
  (YardGate|FullAccess): prefers a **CCTV-Wall camera** — `tuya:config.cameraSiteId`
  + `cameraId` → `cctv.js cameraSnapshotUrl()` mints a signed `/cctv/snapshot` URL
  (the DVR digest-auth proxy, so a non-admin can view without the DVR admin) —
  else falls back to a plain `tuya:config.snapshotUrl`. Set the camera in the
  gate setup (`?setup=1`) from a dropdown of CCTV-Wall cameras; add the (separate)
  gate DVR to the **CCTV Wall** first. **Ring is NOT usable** (no browser-openable
  snapshot without an always-on bridge). Snapshot refreshable + cache-busted.
- **Desktop status light (portal-config.js `initGateLight`):** a small traffic
  light UNDER the Mostlane logo in the desktop sidebar (`#pnGate`, green=closed /
  red=open) for FullAccess/YardGate users, clickable → yard-gate.html. Polls
  /tuya/gate/state (60s, paused when tab hidden); collapses to just the dot when
  the sidebar is minimised. **Office users "couldn't see the gate status — the
  running clock covers it" (10 Sep 2026):** the light was only drawn at the
  sidebar's first `build()` from the CACHED `mostlanePermissions`, and
  portal-config's own slim cache-writer (after `/auth/me`) DROPPED `YardGate`
  (+ EngTimesheet/Programmes/EicrCheck/Chapplins/CableCalc/WhereEveryone/
  YardGateAnywhere/StaffType/VehicleAssigned) — so a non-Full-Access office user
  lost the light the moment they left main.html and only the office-clock pill
  sat at the top of the sidebar. Now `#pnGate` is always in the DOM (hidden),
  `initGateLight()` is idempotent and is re-run from `rebuild()` with the server's
  perms, the slim list (and login.html's PERM_KEYS) carry every permission key,
  and the minimised sidebar hides the gate LABEL (it used to spill 150px over the
  page). Any NEW permission key must be added to BOTH lists or a cached-perms
  page paint won't know about it. portal-config `?v=36`. **The Yard Gate desktop SIDEBAR nav item was removed**
  — desktop uses this light; mobile keeps the main.html menu tile. (An earlier
  full-width top banner was replaced by this on request.)
- **Front-end yard-gate.html** (🚪 tile mobile, YardGate perm): Open (green) + **Close
  (red)** buttons (both pulse), live TRACKED open/closed state + access-hours line,
  gate activity log (who/action/device/time), FullAccess **⏰ Access hours** editor
  + **Mark open/closed** drift correction. **The device setup panel is HIDDEN** —
  `tuya:config` is pre-seeded (gateDeviceId `bf7240c4db7fedd458froe`, switch_1/true);
  a Full-Access user can reach the setup form for maintenance via
  **`yard-gate.html?setup=1`**. Live once the two secrets are set (**both as
  SECRETS** — a Text var is wiped by the next git deploy).

## Live van map + "Nearest vans" (Kinesis trackers — routes/fleetlive.js + fleet-map.html — Dec 2026)
Two features fed by the **Kinesis (Radius Telematics) `velocityfleet.com` API** (LIVE
positions only — NO trip history / odometer / geofence / webhook; don't look for one).
Built IN-portal (NOT the standalone single-file paste-worker the brief first asked for —
that was the wrong shape: `mostlane-api` is the git-deployed codebase that already holds
the auth/roles/routing, the Google key, the Routes matrix and the postcode geocoder this
needs). The browser only ever calls our own worker; no Kinesis/Google token ever reaches
the page.
- **Backend `routes/fleetlive.js`** (mounted **`/fleet-live`**, longest-prefix wins over
  `/fleet`; gate **OFFICE USERS ONLY** — `canFleet` = `canSeeMoney` (FullAccess or
  profile.staffType==="office"), so field engineers can't see van locations):
  - **`getVanPositions(env,tid)`** — the shared cleaned list (`id, reg, driver, lat, lon,
    ignition(bool), speed, heading, street, town, postcode, lastSeen(ISO), private`).
    `private:true` → no location, map/nearest treat it as "Private". Cached in an
    **in-memory global for 30s** (per isolate — not stored history) so many open pages =
    at most one Kinesis call / 30s; on a Kinesis failure it returns the last-good list
    flagged `stale` + a clear `error` (the "show last positions + red banner" behaviour).
  - **Access token** (Kinesis "refresh token" → 30-day access token) cached in **app_config
    `kinesis:token`** (NOT KV — portal no-KV rule), refreshed at 25 days or once on a 401
    then retried. A refresh failure returns a plain "token rejected — create a new token"
    error, never a loop, never a stack trace/token.
  - **GET /fleet-live/positions** → `{ok,vans,fetchedAt,stale,error}`.
  - **GET /fleet-live/nearest?postcode=** → postcode→coords via **postcodes.io**
    (edge-cached 30 days; 404 = "Postcode not found"); then ONE Google **classic Distance
    Matrix** call (origins=non-private located vans, dest=the job) with
    **`departure_time=now`** for LIVE-traffic times (`duration_in_traffic`). Deliberately
    the **classic Distance Matrix API, not the Routes API v2 the brief sketched** — it's
    the API this portal's existing `GOOGLE_MAPS_KEY` already has enabled, so no new Google
    API to turn on, and it still gives live traffic. On no key / any failure → a
    straight-line estimate **labelled "straight line"** (never a silent fallback; private
    + no-route vans sort to the bottom with "—"). Returns all vans sorted by drive time.
  - **GET /fleet-live/config** → `{configured, hasRefreshToken, hasCustomerId, hasGoogleKey}`
    (booleans only, no secrets) for a friendly setup check.
- **Live Map page `fleet-map.html`** (🗺️ **Live Map** tile `id="LiveMap"` on main.html +
  sidebar NAV "Live Map" — both OFFICE-ONLY, not in the perms MAP: main.html toggles the
  tile on `fullAccess || stx==="office"`, the sidebar item carries `officeOnly:true`, and
  the page's own gate reads `/auth/me` + the cached perms/staffType for the same test):
  **Google Maps** (the browser Maps key + lazy loader copied from sites.html;
  Map/Satellite dropdown, `gestureHandling:"greedy"`), one marker per van = a **small 🚐
  pill labelled with the name** (`v.driver` if assigned, else `v.reg`), drawn as an SVG
  data-URI `Marker` icon (`vanIcon`, `optimized:false`) whose border is **green=ignition
  on / grey=off / red=fix >15 min old**; click = InfoWindow details, side list (tap to
  fly to + open popup), **auto-refresh every 30s without resetting the zoom** (fits bounds
  once on first load only, capped at z13), "Updated hh:mm:ss", red banner when the feed is
  unavailable, phone layout.
- **"Nearest vans" button** — shared **`fleet-nearest.js`** modal (`window.MLNearest.open(
  postcode,label)`): all vans nearest-first (reg · driver · road miles 1dp · drive time
  "23 min"/"1 h 12 min" · ignition · last seen), editable postcode box when the job's is
  missing/invalid, Refresh, the "times don't show whether the engineer is free" footnote.
  Added to the **OFFICE job views ONLY** as a **🏎️** button — `job-view.html` header
  (gated by `canMoney()`) + `sla-main.html` board rows/cards (gated by `CAN_VANS`). Both
  gates = office users (FullAccess or staffType "office"), matching the server. **NOT** the
  field-app pages (engineer-job/route/engineer-jobs) — engineers mustn't see van locations.
- **SECRETS in Cloudflare (mostlane-api → Settings → Variables and Secrets):**
  **`KINESIS_REFRESH_TOKEN`** (Kinesis → Account Settings → API Integrations), and
  **`KINESIS_CUSTOMER_ID`** = **`23713781630001`** (the real Kinesis `customer` id — NOT
  the "21364" Ref No. from the account picker; found by reading what Velocity's own live
  map sends: `fleet-data/?customer=23713781630001`). Keep both as **SECRETS** (a plain
  Variable gets wiped on the next git deploy — Tuya-trap). `GOOGLE_MAPS_KEY` **already
  exists** (reused). All read as Worker env vars; nothing added to wrangler.toml (no new
  binding — token lives in app_config). **LIVE and working (Dec 2026).**
- portal-config `?v=58`, SW `mostlane-v164`. Feature is read-only
  against Kinesis (never sends/moves/flags). **TODO/next:** optional per-van join to the
  portal fleet registry (reg→assigned driver); the Kinesis live calls are untested here
  (no token/customer id in the dev session) — watch the first live load.

## Satellite systems
1. **PO system — MIGRATED IN-PORTAL (14 Aug 2026).** The Purchase Order system
   now runs INSIDE the portal (`mostlane-api`), not the standalone `mostlane-po`
   worker. **The PO DATA was NOT moved** — it still lives in its own D1
   (`mostlane-po`, bound as `PO_DB`); only the code moved, so there was no data
   migration. **The standalone `mostlane-po` worker is switched OFF** (its
   Production `workers.dev` route disabled in the dashboard — code + DB kept as an
   instant fallback; re-enable the toggle + revert `po.html` to roll back).
   - **Backend:** `worker/src/routes/po.js`, mounted at `/po` (longest-prefix, so
     `/po-config` still wins for the old per-user link endpoint). Ported the PO
     data layer against `PO_DB`, gated by portal session + `PurchaseOrders`|
     `FullAccess`. Issuer identity is the LOGGED-IN portal user (server-stamped);
     the out-of-hours rule is preserved (field engineers raise only when the
     office is shut; office any time). `/po/api/*` endpoints; `/po/api/my-pos` is
     the field-safe "my own POs" list; `/po/api/engineers` reads LIVE portal field
     staff (env.DB) so the assign-dropdown needs no PO-side engineer list/sync.
     `PO_START=10011` (first allocated number). Vehicles read from the portal DB.
   - **Pages (all portal HTML, `authFetch('/po/api/*')`, `PurchaseOrders`-gated,
     carry a subtle "Portal PO · V1" bottom-right marker):** `po-office.html`
     (office board: log/filters/dashboard/raise/price-edit/CSV/print),
     `po-raise.html` (engineer raise form), `po-stats.html`, `po-summary.html`,
     `po-accounts.html` (supplier aging), `po-jobs.html` (job costs),
     `po-admin.html` (system config + suppliers/subcontractors/trades/sites/
     closures — the obsolete Engineers/Office-Users token-link tabs were dropped).
     CSV + print are done CLIENT-side (no un-authenticated new tab).
   - **Engineers raise ONLY against a live project / their vehicle / a job-linked
     reactive PO (Aug 2026):** from the standalone po-raise.html form an engineer
     can pick only a **LIVE PROJECT** (as a site) or a **company vehicle** — no
     free-text sites, and no loose reactive/incident POs. A REACTIVE maintenance
     PO must be raised from the job card's **"Raise PO for this job"** button,
     which opens po-raise.html with `#mlpo=` carrying the job's `job_id` (+ site +
     ref) so the PO ties to the job for costing. Enforced client-side
     (po-raise.html: options come from **GET /po/api/raise-options** = live
     projects + **only the engineer's assigned van + shared/pool vehicles** (a
     `vehicles.pool` flag, self-migrating in fleet.js — e.g. the tippers any
     engineer may raise against; getRaiseOptions filters `v.mine || v.pool`); the picker
     has a type-ahead AND a **▾ All** browse-all dropdown grouped Live projects /
     Your vehicle / Shared vehicles; the incident field is hidden on a fresh open
     and only revealed read-only when prefilled from a job link; `submitPO` allows
     only a project, a vehicle, or a `job_id`-carrying reactive PO) AND server-side
     (po.js `issuePO` engineer branch: allow if `vehicle_reg` OR `job_id` present,
     else `site` must be a **live project** via `isLiveProjectSite(env, name)`
     which reads the portal `projects` table status='live'). Office POs are
     UNAFFECTED (the office manages the full site list on po-admin.html → Sites).
     `getRaiseOptions`/`liveProjectNames`/`isLiveProjectSite` are the po.js helpers;
     they read env.DB (projects + users.vehicle_assigned).
   - **Office/admin can pick a SUBCONTRACTOR as the supplier on a job PO (Oct 2026):**
     when an **office/admin** user raises a PO through a job (the job-card "Raise PO
     for this job" → po-raise.html#mlpo), subcontractors now appear in the same
     Supplier autocomplete, tagged "· 👷 subcontractor". Picking one reveals a
     **Trade** dropdown and raises it as a **subcontractor PO** (`cost_category:
     "subcontractor"` + `trade`) so job costing splits subcontractor vs materials.
     **Frontend-only change** — the worker already handles it: `/po/api/pos` POST
     sets `source` from the caller's role (office ⇒ "office"), and `issuePO`'s
     office subcontractor branch (site+supplier+trade+description, all satisfied —
     site is prefilled from the job) accepts it; engineers are forced to
     `materials` server-side regardless, so they never get subcontractors. Gated
     client-side by `IS_OFFICE` = `FullAccess || staffType office || (PurchaseOrders
     && non-field)` (mirrors po.js `office`); po-raise fetches `/po/api/subcontractors`
     + `/po/api/trades` only for office users. **Office users also see the form
     DURING office hours** (the `office_hours` status screen is skipped for
     `IS_OFFICE` — the server already allows an office-source PO any time), so the
     feature works in the day, not just out of hours. Engineers still only reach
     the form outside hours. No SW/`?v=` bump (po-raise.html is network-first).
     **Explicit PO-type toggle (12 Oct 2026):** the typed-subcontractor-name path
     was too hidden (Jamie "couldn't find it"), so the job-card form now shows an
     office-only **📦 Materials / 👷 Subcontractor** toggle (`#potype-field`,
     `setPoType`, mirrors po-office.html). Subcontractor mode swaps the free-text
     supplier box for a **subcontractor `<select>`** (`#sub-select`, populated from
     `/po/api/subcontractors`) + the Trade dropdown; `submitPO` reads
     `PO_TYPE==='subcontractor'` → `cost_category:'subcontractor'` + the picked
     subcontractor as supplier + trade (the server keeps `source:'office'` from the
     caller's role and categorises it). The old typed-name autocomplete still works
     in Materials mode. The reactive-site guard is relaxed for an office
     subcontractor PO (the server validates the site).
   - **Chapplins (and any bulk-loaded portal) sites now show in the office PO site
     picker (12 Oct 2026).** `/po/api/sites` read ONLY the PO system's own `sites`
     table (PO_DB), so Chapplins sites — loaded straight into the portal `sites`
     table (client='chapplins'), bypassing /add-site's add-only PO push — never
     appeared when raising a PO. **`getSites(db, env)` now MERGES every active
     PORTAL site (`env.DB sites`, by `site_name`) that isn't already in the PO list**
     (deduped case-insensitively, fails soft), so Chapplins + any future import that
     skipped the PO push are pickable on po-office.html's raise form (and anywhere
     `/po/api/sites` feeds). Self-healing — no data migration needed.
   - **Shared/pool vehicles (Aug 2026):** an engineer's vehicle options are their
     **assigned van + any shared/pool vehicle** (the tippers) — `vehicles.pool`
     (self-migrating in fleet.js; the two tippers HN69 SYP + WM73 VFL are pool=1).
     getRaiseOptions filters `v.mine || v.pool`; po-raise groups **Your vehicle /
     Shared vehicles**. Mark a new shared vehicle with `UPDATE vehicles SET pool=1`.
   - **Job-card "Raise PO for this job" now opens the IN-PORTAL form (Aug 2026):**
     the button on **job-view.html** + **engineer-job.html** (and my-day.html's
     generic "Raise a PO" link) build **`po-raise.html#mlpo=<base64(JSON)>`** —
     NOT the old `/po-config` personal URL to the standalone worker (that opened
     the retired PO system). The reactive PO carries `job_id` so it ties to the
     job and bypasses the project-only rule (po-raise reveals the read-only job
     ref + submits). `/po-config` + `profile.poUrl` are fully dead now.
   - **Merge duplicate sites (Aug 2026):** the same place saved under several
     names splits its costing. po-admin.html → Sites → **"Merge duplicate sites"**
     card: tick the duplicates, pick the one site to keep, Merge. Backend
     (po.js): **GET /po/api/sites/usage** (office — every site NAME on a PO with
     its PO count + `known` flag, plus known sites with 0 POs, so a duplicate can
     be merged into a clean unused site) and **POST /po/api/sites/merge**
     `{into, from:[names]}` (office — `UPDATE po_log SET site=into WHERE site IN
     from`, then deactivates the source `sites` rows and ensures `into` is a known
     active site; returns `{merged, posMoved}`). Since costing matches
     `po_log.site` by NAME, the spend rolls straight up onto the kept site.
   - **Invoice sweep — mailbox → uncosted PO matcher (po-office.html "🔎 Sweep",
     po.js `runInvoiceSweep`; Graph read via lib/graphmail.js, gate PurchaseOrders|
     FullAccess).** Reads the accounts mailbox for supplier-invoice PDFs, parses each
     (text, then vision within an AI budget), matches to an uncosted PO (by PO number,
     else supplier+date candidates) and lists them; **✓ Attach & set cost** →
     `/api/invoice/sweep-apply` fills `po_log.cost_ex_vat`+`invoice_key`; **🚫 Not an
     invoice** → `/api/invoice/sweep-dismiss`. A `invoice_seen` ledger (keyed
     mailbox|message|attachment) drops attached/dismissed attachments from every
     future sweep; an already-priced+attached PO drops too.
     - **Resumable BACKFILL walk (Sep 2026 — was stranding ~100 invoices).** State
       in config `sweep_state:<mailbox>` = `{lastReceived (forward watermark),
       oldestScanned (backfill cursor), backfillDone, outstanding[≤300 slim
       proposals]}`. Each incremental run does a FORWARD read (`receivedDateTime gt
       lastReceived`, new arrivals) AND, until `backfillDone`, a BACKFILL read
       (`receivedDateTime lt oldestScanned`, older-than-covered), both bounded to the
       look-back window (graphmail's `since`/`before` now both apply the `days`
       floor). Per run caps at **MAX_DOWNLOADS=40**; the cursor advances to the oldest
       message FULLY processed so repeated runs walk the whole window; an empty
       backfill read sets `backfillDone`. Response carries `moreToScan` +
       `backfillDone`; **po-office `invRunSweep` auto-continues** batch by batch
       (⏹ Stop scanning) until the whole window is covered — the server list is
       cumulative (merged outstanding + fresh). **Default look-back is 180 days**
       (was 60 — 43 uncosted POs were 61–124 days old and outside the old window).
       **The old bug:** a single watermark advanced to the newest email each run, so
       after the first sweep everything older than the newest ~40 was permanently
       behind it and never re-read.
     - **Text-tier inflate hardening (13 Oct 2026 — invoices silently falling to the
       AI/vision tier).** `parseInvoice` (lib/invoiceparse.js) reads the PO number +
       net/VAT/gross from the PDF TEXT layer first (`lib/pdftext.js pdfExtractText`),
       only calling Claude vision when tier-1 comes up short (`tier1Confident` = a PO
       number AND a reconciling net+VAT=gross triple). pdftext.js inflated each
       FlateDecode stream by piping it through ONE `Response`, which **rejects the
       whole stream on stray padding bytes after the zlib body** (a PDF dict's
       `/Length` is often shorter than the gap to `endstream`) — so a fully-decoded
       page was discarded over a trailing byte and the invoice fell through to the AI
       tier (cost + needs ANTHROPIC_API_KEY) or to manual entry. Two real Screwfix/
       Trade UK invoices in an IDENTICAL layout differed only by that quirk: one read,
       one didn't. Fix: `inflate()` now reads the DecompressionStream output
       chunk-by-chunk and **keeps whatever decoded before the trailing-byte/checksum
       error** instead of piping through a single Response. Both now read on the free
       text tier (PO 10659/10660, net £21.96/£31.66 correct). **Screwfix/Trade UK
       layout notes** (holds for the drag-drop matcher + the sweep): the PO to link is
       the 5-digit Mostlane number under **"Purchase Order Number:"** (NOT Account /
       Sales Order / Card number); the cost is the **"Sub Total" / NET** figure (ex-VAT),
       never the "Total". The columnar label/value layout means `invoiceNumber()`
       (adjacent-label regex) can't pick the invoice number up — it stays blank on the
       text tier (cosmetic; PO + cost are what the matcher needs, and both are correct).
   - **`po.html` is now a ROLE ROUTER** (the single launcher every PO entry point —
     field-app PO tab, menu tile, sidebar — already points at): PurchaseOrders|
     FullAccess → `po-office.html`, field engineers → `po-raise.html`, else a
     "no access" message. (Was: redirected to the standalone worker via
     /po-config. Pre-migration launcher is at commit 1a4269c:po.html — that's the
     revert target.) **NB the old `po.html` was a launcher; overwriting it once
     locked engineers out — never reuse a live filename, always route via po.html.**
   - **Not ported (unused/optional):** the weekly PO summary email (Jamie doesn't
     use it) and the old token-URL engineer/office-user management (portal login
     replaces it). `/po-config` + `profile.poUrl` are now dead for the PO flow.
   - Everything else (costing.js/timesheets.js/fleet.js reading `PO_DB` po_log)
     is unaffected — they read the same DB directly.
   HISTORICAL (standalone worker, now retired):
   single-file worker (own D1 `mostlane-po`; legacy KV
   bindings unused). Identity = personal URLs per user (profile.poUrl,
   released via /po-config; portal 🧾 button). Patched previously: 🏠 back
   button; portal sync (PORTAL_DB binding mirrors portal sites+users,
   add-only, 5-min throttle). That PORTAL_DB binding can also WRITE
   audit_log — see future plans. **Job→PO prefill (20 Jul)**: job-view.html's
   "Raise PO for this job" button appends `#mlpo=<base64(JSON)>` (jobRef,
   jobId, site, address, description, by — encoded
   btoa(unescape(encodeURIComponent(...)))) to the engineer's personal PO URL;
   the PO worker's engineerPage() `prefillFromJob()` decodes it and fills Site
   + Incident/job number ONLY when those fields are empty (supplier +
   description stay the engineer's to type; green "✓ Pre-filled from job …"
   note; office-hours gate still hides the form so no prefill then; bad
   payloads fail silent to a blank form). Full patched worker was delivered
   20 Jul (2,311 lines, tail `function escapeHtmlServer(s) …`) — Jamie pastes
   it into the PO worker in the Cloudflare dashboard. my-day.html's generic
   "Raise a PO" link carries no payload (by design). **Start-up reliability fix
   (13 Aug):** the worker ran its whole `ensureSchema()` DDL/seed battery on the
   FIRST request of every cold isolate, and any single transient D1
   "internal error" (D1_EXEC_ERROR) threw → the top-level catch blanked the page
   with `Error: D1_EXEC_ERROR … CREATE TABLE … engineers …` (Jamie hit this on
   mobile). Fix = a new **`ensureSchemaSafe(db)`** wrapper that both fetch +
   `runWeeklyEmail` call instead of `ensureSchema` directly: it retries a
   transient error up to 3× (150/300 ms) and, if it still fails, **logs and
   proceeds** — the tables already exist, so schema-init must never block the
   page. Delivered as a **patcher artifact** (2 anchored changes: rewire both
   `await ensureSchema(env.DB)` call sites → `…Safe`, and insert the wrapper
   before `async function ensureSchema(db)`) + a full pre-patched fallback file
   (3,128 lines, tail `//# sourceMappingURL=po-worker.js.map`). Live PO worker was
   the bundled build fetched via the Cloudflare connector (read-only) on 13 Aug.
2. **SiteLog — MIGRATING IN-PORTAL (Aug 2026, Stage 1 done).** Like the PO
   system, the SiteLog BACKEND now runs INSIDE `mostlane-api`:
   **`worker/src/routes/sitelog-api.js`** is a faithful port of the standalone
   `Mostlane/SiteLog worker.js` (3184 lines) with `env.DB`→**`env.SITELOG_DB`**
   and `env.ADMIN_SECRET`→**`env.SITELOG_ADMIN_SECRET`**. It exports `handle()`
   (the full API router) + `sweepAutoClose()` (the daily open-visit auto-close,
   folded into mostlane-api's 5-min cron, gated `if(env.SITELOG_DB)` + hourly).
   The **SiteLog D1 (`sitelog`, id 1e891155-…) is bound as `SITELOG_DB`** in
   `worker/wrangler.toml` (so Workers Builds binds it automatically). Data was
   NOT moved (stays in sitelog-db; that DB also holds unrelated legacy PO tables
   — leave them alone).
   - **Stage 1 (LIVE): portal reads SiteLog locally.** `routes/sitelog.js`
     (admin proxy) and `routes/costing.js` (`sitelogAdminFetch` → /job-costing +
     /admin, `pushSiteToSiteLog` → /bulk-add-sites) now call `sitelogApi.handle()`
     in-process instead of fetching api.site-log.co.uk — **no round-trip, no
     1042, no HMAC bridge for reads**. All paths **fail soft**: if `SITELOG_DB`
     is unbound OR the local module errors/returns non-ok, they fall back to the
     remote `api.site-log.co.uk` fetch (the standalone worker still runs). So the
     scanner + old worker are UNTOUCHED and everything is reversible.
   - **Stage 2 (LIVE — scanner cut over 16 Aug via FRONT-END REPOINT, not a
     domain move).** Lesson from a failed attempt: **moving the live
     `api.site-log.co.uk` custom domain between workers leaves a DNS/cert gap and
     the scanner goes dark** (it orphaned once and needed re-attaching). So instead
     of moving the domain, we stood up a SECOND host **`api2.site-log.co.uk`** as a
     Custom Domain on `mostlane-api` and pointed the scanner front-end at it —
     **zero downtime, old worker stays as a live fallback, both hosts read the same
     `sitelog-db` so no split.** index.js host-dispatches BOTH
     `api.site-log.co.uk` and `api2.site-log.co.uk` → `sitelogApi.handle`. The
     scanner front-end (Mostlane/SiteLog `docs/`: app.html, admin.html,
     documents.html, sites.html) now sets its API base to
     **`https://api2.site-log.co.uk`** (was api.site-log.co.uk); SW cache bumped
     v8→v9. Bindings needed & PRESENT on mostlane-api: **`SITELOG_DB`**,
     **`DOCS_BUCKET`** (R2 sitelog-documents), secret **`GOOGLE_MAPS_KEY`**,
     **`SITELOG_ADMIN_SECRET`** (all confirmed via `GET /served-by` →
     `{worker:"mostlane-api",dbBound:true,docsBound:true}`). **Diagnostics baked
     in:** `GET /served-by` names the answering worker; every `/confirm-checkin`
     insert stamps **`visits.served_by='mostlane-api'`** (old worker leaves it
     NULL) so the cutover can be watched device-by-device in D1. **`api2` is now
     the PERMANENT scanner backend — do NOT remove it.** Device identity survives
     the api→api2 move because the `ml_did` cookie is `Domain=site-log.co.uk`
     (both subdomains) + localStorage/IndexedDB on the unchanged site-log.co.uk
     front-end origin; CORS ALLOWED_ORIGINS already lists site-log.co.uk.
     **Rollback = one commit** (revert the front-end API base to api.site-log.co.uk).
     **REMAINING:** (a) old standalone `sitelog-api` worker + `api.site-log.co.uk`
     stay as fallback until every active device shows `served_by='mostlane-api'`
     (watch visits) — THEN retire the worker; (b) remove the STALE
     `api.site-log.co.uk` custom-domain row still sitting on mostlane-api from the
     failed attempt (harmless now — sitelog-api serves api.*).
   - **Stage 3 (TODO):** rebuild admin.html/documents as portal pages
     (FullAccess-gated) reading SITELOG_DB directly. (admin/documents/sites.html
     currently work standalone against mostlane-api via api2.)
   HISTORICAL (standalone worker, still the live scanner backend until Stage 2):
   repo `Mostlane/SiteLog` (docs/ = Pages at site-log.co.uk;
   worker `worker.js` = **manual paste**, not auto-deployed; commit to
   Mostlane/SiteLog `main` as source-of-truth). Worker api.site-log.co.uk
   (secret ADMIN_SECRET = admin PIN + PORTAL_BRIDGE_SECRET matching mostlane-api;
   custom domain IS fetchable server-side; *.workers.dev hosts are NOT — 1042).
   Portal sitelog.html: HMAC #pt= launch token binds deviceToken→person
   (stores portal_username), on-site list + geofence push via /sitelog/*
   admin proxy. 348+ portal sites pushed as geofences; new sites auto-push.
   **Costing-relevant endpoints added Aug 2026** (portal PULLS these): `people`
   gained **portal_username** (the portal link); **POST /portal-link** (verifies
   the #pt token, stamps portal_username onto the scanning person); **GET
   /job-costing?from=&to=** (per-site/per-person labour, same maths as its
   admin.html — jcCostVisits; open/no-sign-out visits cost £0, SiteLog's cron
   auto-closes them 16:00/+12h); **/update-engineer** now also sets
   portal_username (powers the manual People-links page). `/admin?from=&to=`
   returns raw visits (portal dates SiteLog labour + P4 reconcile from these).
   Worker last pasted ≈ the /update-engineer-portal_username build (3,184 lines,
   tail `};`); before that the /job-costing build. Confirm with Jamie what's live.
3. **H&S planner** — **Risk-assessment attachments are MERGED into the downloaded PDF (10 Nov 2026,
   Jamie):** the RA PDF (/hs/doc/pdf) is built from page IMAGES, so an attached PDF (e.g. an SMSTS cert)
   only appeared as a link name in the appendix. `hs-pdf-merge.js` (`window.HSMergeAttachments(blob,
   attachments)`, self-hosted **`/pdf-lib.min.js`** 1.17.1 — CDNs are blocked in the dev sandbox and a
   self-hosted copy can't break on a CDN outage) appends every PDF attachment's real pages after the RA,
   on both hs-docs.html "⬇ Download PDF" and hs-sign.html's download; images stay drawn in the appendix;
   an unreadable file is skipped with an alert naming it. The appendix line says "(included at the end of
   this document)" (`hs-rams-render.js?v=4`). NB the signer's filed My Documents copy
   (server `buildRaContinuousPdf`) still lists PDFs by name only.
   Menu 🦺 → **hs-docs.html** (the H&S hub: inductions,
   hot-works permits, RAMS, incidents + the Construction Phase Plan tile).
   - **Construction Phase Plan is now PORTAL-NATIVE (Sep 2026)** —
     **cpp-builder.html** (a faithful port of the old /hs-plan app so the OUTPUT
     document is byte-for-byte the same 18-page CDN 2015 plan) rebuilt as a
     **stepped wizard** saved to the portal DB. Storage = the generic
     `hs_documents` store, **`doc_type="cpp"`** (ref `CPP-0001…`, hs.js PREFIX+SEQ);
     the whole form `state` object rides in `data`. Endpoints reuse hs.js:
     GET /hs/docs?type=cpp (library), GET/POST /hs/doc, POST /hs/doc/delete.
     **Wizard** = 🤖 AI step + the 9 form groups (Branding·Project·Team·
     Arrangements·Directory·RAMS·Compound·Hospital·Method) + Review; tap-to-jump
     progress chips; debounced autosave to the DB; resumable (open a part-filled
     plan from the library). **🤖 AI step** (**POST /hs/ai-cpp**, mirrors
     /hs/ai-rams — drop PDF/Word/text or a scanned PDF for OCR + a description →
     Claude pre-fills the plan's fields, gap-fill only, nothing saved; fails soft
     without ANTHROPIC_API_KEY). **Project link:** the builder links itself to a
     project via /project/link kind `cpp` (→ `links.cppRef` = the `HSD-…` doc id);
     project-hub.html "Build in the portal" opens **cpp-builder.html?project=<PID>**
     (opens the existing linked CPP if `cppRef` is an HSD id, else a fresh plan
     seeded with the project name/number), and "link an existing" lists
     /hs/docs?type=cpp. Compound map (Google Maps draw/route) + A&E route planner
     carried over unchanged (the DrawingManager draw/save fix is in). Mobile: the
     doc pane is hidden until the Review step. _headers + SW `mostlane-v114`.
   - **PDF export pagination — running header/footer via a print TABLE (9 Nov 2026,
     Jamie — CAB Havant: "footers halfway up the page, paragraphs split across two
     pages", then three regressions).** The export is `window.print()` (btnPrint) / the
     Preview window (btnPreview, which clones `#appstyle` CSS + `docRoot.innerHTML`), NOT
     a vector builder. A section longer than one page must flow onto extra sheets, with
     the company header at the top of EVERY sheet and the Mostlane footer at the bottom,
     no split paragraph, no overlap. **TWO earlier approaches FAILED — do not reintroduce
     either:** (1) **`position:fixed` running header/footer** — in Chromium's print path a
     fixed element sits INSIDE the content box and does NOT reserve space, so the flowing
     content runs up BEHIND the header (verified: text overlapping the header band, header
     clipped). (2) **`@page{margin:Nmm}` to reserve a band** — the reserved band depends
     on the print DIALOG's margin dropdown (bad for a non-dev who just clicks Save), still
     collides with the fixed element, and per-page `.page{padding}` only pads the first +
     last sheet (inner sheets cut off). **The working fix = a `<table class="pbody">`
     whose `thead`/`tfoot` are `table-header-group`/`table-footer-group`:** the browser
     repeats them on every printed sheet AND reserves their height, so content can never
     overlap. `@page{margin:0}` keeps it independent of the print dialog; the horizontal
     inset + the header/footer bands come from the table cells' own `padding` (`thead td`
     `7mm 14mm 0`, `tfoot td` `0 14mm 6mm`, `tbody td` `0 14mm`). `.page+.page{page-break-
     before:always}` starts each section on a new sheet; the per-page in-flow
     `.runhead`/`.footer-note` are hidden in print (the table supplies the one repeating
     pair); `page-break-inside:avoid` on p/li/tr/figure/h2-4/.kv/.sub/.ms-fill/.route-meta/
     .keygrid stops splits, and a long TABLE breaks between rows (`tr` avoid + nested
     `.doc thead` repeats its own column header). **The cover is a full-bleed sheet
     OUTSIDE the table** (`.page.cover{min-height:297mm;page-break-after:always}`), so
     page 1 carries no running header/footer. **On SCREEN the table collapses to blocks**
     (base CSS `.doc table.pbody,…>tbody>tr>td{display:block}` + `…>thead,…>tfoot{display:none}`),
     so the builder AND the Preview window are UNCHANGED — each `.page` is still a normal A4
     card with its own in-flow header/footer (which show on screen, hide in print). **The base
     rules also STRIP the `.doc table`/`.doc td` content-table styling off `.pbody` — the
     `1px #c4cedb` cell BORDERS, the table margin, the `10.8px` font — or stray light-blue
     lines show around the running header/footer + the page block (Jamie, 9 Nov). The intended
     header underline + footer rule live on the `.runhead`/`.footer-note` divs, not the cells,
     so they stay. The print rules re-add the cell paddings with the SAME `.doc table.pbody>…>td`
     selector so they beat that reset (equal specificity, later source).** **renderDoc:** `pageCover()` then ONE
     `<table class="pbody"><thead><tr><td>runHead()</td></tr></thead><tfoot><tr><td>FOOT
     </tr></tfoot><tbody><tr><td>` + every other section + `</td></tr></tbody></table>`.
     **VERIFIED by rendering the real `#appstyle` through Chromium `page.pdf` to PNGs
     (scratchpad gen2/render2):** cover full-bleed + blue retained, section start +
     continuation (paras 9–12) with header/footer on each sheet and NO overlap/split, a
     40-row table breaking between rows with BOTH the running header and the table's
     column header repeating + zebra fills retained, and the on-screen render unchanged.
     HTML/CSS + a renderDoc rewrite, network-first (no `?v=`/SW bump). **Keep the table —
     never go back to position:fixed running elements or @page margins for this.**
   - **Two print follow-ups (9 Nov 2026, Jamie):** (1) printing the BUILDER directly
     (btnPrint `window.print()`) included the portal sidebar + chrome — portal-config.js
     injects `#pnav`/`#mlStatusCap`/`#mlBell`/`#mlVaBar`/`#mlRefresh`/`#mlP2R`/
     `#mlVanScoreNote`/`#mlIntakeWarn`/`#mlToastHost`/`#mlPalOv` + the `html::before`
     watermark and has NO `@media print` rule of its own. cpp-builder's `@media print`
     now hides all of them, drops the `html::before` watermark, and zeroes
     `body.pnav-on{padding-left:0}` (the 248px sidebar gutter) so the doc isn't shifted
     right. (The Preview window was already clean — it's a fresh window with only
     `#appstyle` + the doc, no portal-config.) (2) **The blue bands vanished when
     SAVING the PDF** though the on-screen Preview showed them — browsers drop
     `background` colours in print unless **`print-color-adjust:exact`** (`-webkit-`
     too) is set; added on `html,body` in `@media print` (inherited → covers the cover
     band, the `h2` section bands, table header fills, the running header/footer). Borders
     (the `.runhead` blue underline, sitecard top rule) always printed — only
     background-colour fills needed it. This rule is in `#appstyle`, so it fixes the
     Preview-window save too. Still CSS-only, network-first (no `?v=`/SW bump).
   - **Old standalone app** (static /hs-plan/, worker `mostlane-hs-jobs` own D1 +
     APP_TOKEN, /hs-plan-config launch token) is now UNLINKED but kept as a
     fallback — do not delete /hs-plan/.

## FUTURE PLANS / NEXT UP (agreed with Jamie)
0. **Job costing & SiteLog↔Portal — DONE (Aug 2026)**, see the dedicated
   section: site register + coordinates→SiteLog geofence, unified labour
   (SiteLog+SLA deduped) + PO + project valuations/retention, per-job charts,
   spend-per-supplier, pin/hide/drag, People-links (SiteLog + PO). **Loose
   ends for next phase:** (a) fix pencePerMile 0.25→25/45 (see Known quirks);
   (b) get engineers linked (People-links backfill, or the SiteLog "Connect to
   portal" prompt — not built); (c) optional deeper cost views. Jamie is
   starting a NEW project for the next phase.
1. **Satellite audit logging** (agreed in principle; waiting for a DESKTOP
   session — patcher pages don't work on his phone):
   a. Quick win, portal-side, no paste: log /po-config, /hs-plan-config and
      /sitelog-launch GETs as "launched X" actions into audit_log.
   b. SiteLog scans → audit_log: Jamie adds a D1 binding (database `mostlane`)
      to the SiteLog worker in the dashboard, then a patcher makes scan in/out
      insert rows under portal_username.
   c. PO worker patcher: use its existing PORTAL_DB binding to log
      raise/approve actions.
   d. H&S: app-side beacons (repo-local edit) ± worker binding.
2. **Rebuild queue** (owner-approved: D1+R2+mostlane-api only, no KV):
   - Onboarding (onboard.html, add-driver.html — still Zapier) → /users API.
   - **Timesheets/check-in-out** (BIG): 5 old workers (ckeck-in-out,
     odd-water-f78a, timesheet, average-hours, labourhours) + ~15 pages;
     new backbone = shifts + office_shifts tables.
   - Labour planning (mostlane-labour-api), Projects (projects-ml-portal).
   - **Vehicles — DONE this session** (see Fleet / Vehicles section): registry,
     service intervals + mileage from van checks, repair docs, drag order,
     driver assignment history, fleet report + van timesheets all in-portal.
     Import from the old worker is a one-tap button. Still open: vehicles-fuel
     data. **EICR/compliance (Aug 2026 tidy):** compliance.html rebuilt in the
     portal look; **eicr-portal.html** ("Southern Co-op") tidied — portal header
     + `ml-back`, Segoe UI, decluttered/labelled filter rows (Due · Store type ·
     Compliance) with actions split into a utility bar, sticky Store-Code column,
     **removed the service-worker-killer** (it was unregistering the portal's SW
     → killed offline/push on that device) and **replaced the hard-coded "2025"
     edit PIN with permission-based editing** (`Compliance`|`FullAccess`; Edit
     hidden for everyone else). Data STILL lives on the old mostlane-pos KV worker
     (client-side fetch/update/delete) — moving it into portal D1 is the open
     next step. Stray eicr-portal-{final,fixed,updated}.html deleted.
   - Van-check walkaround already replaced the Jotform one (vancheck.js).
3. Help: embed a real PO screenshot when Jamie sends one; deeper SLA
   job-view guide on request; keep guides in sync with new features.
   **Vehicles/Fleet Help guides DONE** ("Vehicles & fleet" group — text-only,
   no screenshots yet). **TODO: add Help guides for Fleet Report, Van
   Timesheet, My Documents (GDPR) and Notification Centre; and stage screenshots
   for the new Vehicles guides (help-img/, mocked "User 1/2/3" data).**
4. **Next up agreed with Jamie (started)**: MOT/tax/service due warnings as a
   red badge on the main menu tile + sidebar (like holidays/transfers), and
   possibly `?v=3` cache-bust so phones pick up the new portal-config
   (emboss + drag). Offer these when he returns.

## Retired/redirected (do not resurrect)
Old PO pages (po*.html except po.html, purchase.html), old jobs/create/job
pages, sla_scheduler.html, sla-job-view, all-sites, view-assets,
view-timesheets, holiday-calendar, admin-holiday, import-users,
engineer-report, hours-dashboard.html, add-site chain (Zapier), theme.html
(redirect only now). Static user-data files DELETED — never re-add user data
files to this public repo.

## Known quirks
- **Project P-numbers were RENUMBERED to start at P0710 (1 Oct 2026) + the counter
  now has a FLOOR.** The whole project block (P0001–P0006, P0008–P0013) was shifted
  to **P0710–P0721** in D1 — across `projects` (number + site_number + data),
  `sites` (client='projects': site_number + job_number + data `siteNumber`/`jobNumber`),
  `compliance_stores` (scheme='projects': code + site_number), `sla_jobs`
  (site_code column + data `siteCode`) and `app_config` `site_aliases:1`
  (`siteNumber`). The 4 ghost **P0007** "Yard" jobs (no site/project record) and the
  legacy one-off **P0918** (Dilaps – Starbucks, kept deliberately OUTSIDE the block)
  were left untouched. Name-based keys needed nothing (`proj_fin`/costing keyed by
  costingKey = normalised name; costing_prefs; site_miles; SiteLog geofences; PO
  `po_log.site`), and project HUB docs are R2-keyed by the stable `PRJ-` id (safe).
  **`nextProjectNumber` (sites.js) now reads app_config `projects:nextfloor` (=722)
  and returns the first FREE P-number ≥ the floor** — so new projects carry on at
  **P0722** and will skip P0918 when reached, instead of `max+1` (which would hand
  out P0919 because P0918 is kept). **Do NOT revert it to plain `max+1`** — that
  regresses to P0919. No floor set → legacy max+1 is preserved. **Residual (narrow):
  any ad-hoc file dropped directly on a project's site-folder "Site Documents" tab
  lives in R2 at `sitedocs/P000x/…`** and is NOT auto-re-pathed (R2 keys aren't in
  D1, can't be listed via the connector) — project HUB docs are unaffected; if a
  project is missing a site-folder doc, it needs an R2 relink from the old key.
- **Compliance codes are ZERO-PADDED to 4 digits; portal site numbers are not.**
  `pad4()` makes a Co-op store "0649", but the portal site created back in July is
  `site_number = "649"`. The old `/compliance/stores/import` set `site_number = code`
  blindly, so those stores missed the site that already existed and (with
  `createSites:true`) minted a DUPLICATE 3-digit/4-digit site pair — 6 of them
  (0649/0650/0665/0667/0668/0670, ELS + ELS Private funeral directors), each a
  minimal stub next to the real record. Fixed 17 Aug: **`coopSiteNumber(env,tid,code)`**
  in compliance.js resolves the link NUMERICALLY (shortest match wins, so the
  original unpadded row is used) and only falls back to the padded code when the
  store genuinely has no site yet — used by /stores/import, /store, /store-meta and
  bumpDue. The `/stores` GET join also matches numerically (and dedupes by code) so
  a padded code still resolves an unpadded site's live name/postcode. The 6 stores
  were repointed and the 6 stub sites deleted in D1. **Any new site↔code matching
  must compare numerically, never as strings.**
- **Mobile-first `.shell{max-width:560px}` clamps a page to mobile width on
  DESKTOP too** (a "field-friendly restyle" that unconditionally overrode an
  earlier `max-width:1100px`). Symptom: an OFFICE page (e.g. **job-view.html**)
  opens narrow like mobile on desktop; a refresh sometimes "fixes" it only
  because the SW served an older, wider cached copy — pure cache lottery, not a
  real fix. The cure is a desktop widen rule AFTER the 560 clamp:
  `@media(min-width:769px){ .shell{ max-width:1000px } }` (applied Aug 2026 to
  job-view / daily-logs / oncall_current; **my-day.html is a FIELD phone page —
  left narrow on purpose**). When restyling any office page mobile-first, always
  re-add a desktop `.shell` width or it'll be stuck at 560px on desktop.
- **Manual D1 inserts into worker tables: tenant_id must be the string '1.0'**
  (not 1, not '1') when the table declares `tenant_id TEXT` (job_programmes,
  admin_tasks, the programme_* tables…). The worker binds the JS number 1,
  which D1 marshals as REAL 1.0; the TEXT column then stores/compares it as
  the string "1.0". A hand-inserted row with tenant_id=1 stores "1" and is
  INVISIBLE to every worker query (cost a long debugging session on 16 Aug —
  the Excel-example programme "wasn't there"). Tables declaring
  `tenant_id INTEGER` (users, app_config…) compare numerically and don't care.
  Safest: copy the tenant_id value from an existing worker-written row of the
  SAME table.
- **iOS PWA Web Push shows NOTHING while the app is in the FOREGROUND.** A push
  that the server sent fine (push_subscriptions.last_ok updates on a 201, and a
  user_notifications feed row is written) will NOT pop a banner if the installed
  PWA is open in front of the user — iOS suppresses its own app's banners.
  Symptom: "I sent a test and got nothing" even though the send succeeded. First
  check last_ok + a feed row before suspecting the backend; then have them lock
  the phone / background the app so the push lands on the Lock Screen. The
  notifications.html "Send test" runs a 5-second lock-your-phone countdown on an
  installed iPhone/iPad for exactly this reason. Also: don't churn the SW
  CACHE_NAME needlessly — every bump forces an SW update, and rapid updates can
  briefly disturb iOS push; HTML pages are network-first so they refresh without
  a bump, and external JS is stale-while-revalidate (or use a `?v=` query bump).
- Cloudflare blocks worker→worker fetch on *.workers.dev (error 1042) — use
  browser-side fetch, or custom domains (api.site-log.co.uk works).
- Users must log out/in for new permissions to reach their session.
- SQLite datetime('now') is naive UTC — browsers misparse it as local time
  (hour off in UK summer). Store new Date().toISOString(); utcify() on read
  for old rows (pattern in assets.js / auth.js loginHistory).
- Generic `button {width:100%}` CSS on the auth pages swallows any
  absolutely-positioned button (the eye bug) — inline width:auto on such.
- iOS PWA: sessionStorage wiped on kill; bfcache replays old page JS; HTTP
  cache can pin old files mid-redirect-loop. The auth restore, server-verified
  login auto-skip + circuit-breaker, and flag-clearing redirects guard all of
  this — see Auth section before touching login/auth/device-auth.
- Owner account is "Jamie Line" (space, post-rename); legacy dotted usernames
  still arrive from phone autofill (findUser absorbs them). Chloe renamed:
  Chloe.Line → Chloe Molloy.
- Site images: sites.data JSON carries imageURL/_svAt/_noImagery flags.
- Worker delivery: always give commit + line count + expected tail so a
  truncated paste is detectable. Chat-pasting the worker truncates — never.
- **engineer-job.html `shrinkImage` must NEVER hang (Sep 2026).** The engineer
  photo re-encoder returned a Promise that only resolved from `img.onload`/
  `img.onerror` + `canvas.toBlob`. On iOS an `<img>` can silently stall decoding a
  HEIC (neither `onload` nor `onerror` ever fires) and `toBlob` can fail to call
  back under memory pressure — so the Promise never settled, `uploadPhotos`
  awaited it forever, the photo never attached, and the RA's work-area shot was
  never marked → **engineers reported "can't add a photo, can't complete the RA".**
  Fix: `shrinkImage` now has a hard **8s timeout** that resolves(null) (caller
  falls back to the original full-size file — uploads bigger but goes through), and
  `uploadPhotos` fires **`ml-rapic` up-front the instant a file is chosen** (not
  after the shrink), so the RA is satisfiable immediately regardless of encode
  speed or signal. Any image-shrink Promise in the portal must always resolve.
  **remedials-form.js had the SAME bug (14 Sep 2026) — fixed (`?v=6`).** Its
  `shrink()` (electrical-remedial photo uploader, mounted in engineer-job.html +
  job-view.html) only resolved from `img.onload`/`img.onerror` + `toBlob`, so on an
  iPhone photo it could hang → `Promise.all([shrink,shrink])` in `uploadPhoto`
  never settled → the upload never fired and no error showed. This is why Dan
  Walker's remedial photos "kept failing" (the attempts that hung never reached the
  server — every upload the SERVER saw returned 201 and attached; the failures were
  invisible to the health watchdog, which only sees server 500s/dead dependencies,
  NOT a phone-side stall). Fixed with the same hard 8s timeout + fallback to the
  original file + object-URL revoke. **TODO/next: cert-form.js, firestop-form.js,
  pump-form.js share the same shrink pattern — harden them the same way.** Broader
  gap: an engineer failing in the field is invisible to server monitoring — a
  client-side error beacon (report repeated upload failures to the office) would
  close it.
- **van-check.html answer buttons must read CFG LIVE, never a captured array.**
  The driver form's answer handlers were bound as `onPick(CFG.checklist||[], …)`
  at load — but `CFG` is fetched async, so at bind time it was null → an empty
  array was captured (or it threw) and NO answer could be selected once items
  existed. Fix: `onPick(kind, render)` looks up `CFG.checklist`/`CFG.equipment`
  on every tap (+ `e.target.closest("button[data-id]")`), and `normItems()`
  guarantees every item a stable id (`slugId(label)`, matching the worker's
  underscore slug) so items added/removed in settings always stay answerable and
  never collide on `answers[undefined]`. Same pattern applies to any config-driven
  tap list — bind once, read the live config in the handler.
- **Status-bar cap: ONE slim branded bar, portal-wide (18 Aug).** main.html (the
  PWA start_url) sets `apple-mobile-web-app-status-bar-style: black-translucent`,
  which governs the WHOLE installed app — so EVERY page runs full-bleed under the
  iOS clock/battery, and a header's back button sat under the clock, untappable.
  Fixed centrally by **`statusCap()` in portal-config.js**: it paints
  `#mlStatusCap` (fixed, full width, `height:env(safe-area-inset-top,0px)`, navy
  #003468, z-index 2147483000) and pushes the page below it. **`viewport-fit=cover`
  is now on every page that LOADS portal-config.js** (117 pages) — without it
  `env()` reports 0 and the cap can't size itself.
  **The same injected style also carries `*{touch-action:manipulation}` (28 Sep
  2026)** — kills the iOS double-tap-to-zoom gesture portal-wide so the installed
  PWA feels native (Jamie's ask), while KEEPING pinch-zoom + scroll. The `*`
  selector is specificity 0,0,0 so ANYTHING that sets its own `touch-action` wins:
  signature pads / drag handles keep their `touch-action:none` (verified). Do not
  change it to a `*{touch-action:none}` — that would break scrolling everywhere.
  **Two rules learned doing it:**
  (a) **The offset goes on `<html>`, never `<body>` — this took three attempts.**
  A CSS `body{padding-top:env(...)}` REPLACED the padding pages set for
  themselves (the field app lost its 14px). A JS version that ADDED to the
  page's own value then broke main.html: `html,body{overflow-x:hidden}` makes
  **body the scroll container**, and padding a scroll box left a band of
  background at the end of the scroll range — the "blank section bar" Jamie
  reported. The working form is CSS on html:
  `html{box-sizing:border-box; min-height:100vh; padding-top:env(safe-area-inset-top,0px)}`.
  **Anything else pinned across the top must reserve its space via
  `--ml-topbar`**: the html padding is
  `calc(env(safe-area-inset-top,0px) + var(--ml-topbar, 0px))` and the body
  min-height subtracts both. The van-score banner (`#mlVanScoreNote`, moved into
  portal-config so it shows portal-wide) is `position:fixed`, so before this it
  simply covered the first row — a field user saw the Van Check / Holiday tiles
  sliced in half. It now measures its own height on show (it wraps to two lines
  on a narrow screen), sets `--ml-topbar`, re-measures on resize, and CLEARS the
  variable when dismissed. Any future top banner/toast must do the same.
  The **`min-height:100vh` pins html to the FULL screen**: with viewport-fit=cover
  iOS can resolve a page's own `html{height:100%}` against the SAFE-AREA box
  instead of the screen, leaving the page short and a band of canvas below it —
  main.html (the only page setting `html,body{height:100%}`) kept showing that
  bottom bar after every other page was right. Chromium does not reproduce it,
  so that line is belt-and-braces; where html is already full-height it is a no-op.
  Percentage heights resolve against the parent's CONTENT box, so a
  `body{height:100%}` shrinks to fit exactly and nothing overflows.
  **`vh` does NOT** — it measures the full screen and ignores that padding, so
  portal-config also injects `body{min-height:calc(100vh - env(...))}` to
  re-base it, and the five pages that used `height:100vh` (login, change/forgot/
  reset-password, hours-menu) were switched to `min-height:100vh` so that one
  central rule can win. Check with scratchpad `cap3.cjs`, which flags any page
  that fitted the screen before and scrolls after. Two known non-issues: hs-docs
  `.wrap` has its own 60px bottom margin, and daily-logs reflows — both are the
  pages' own spacing, not a gap the cap created.
  (b) **Only add `viewport-fit=cover` where portal-config actually loads.** Grep
  for the `<script src=…portal-config.js>` tag, NOT the string — programme-view.html
  merely *mentions* it in a comment, and giving that client-facing page the meta
  without a cap pushed its content under the status bar.
  The cap skips iframes (po.html embeds portal pages; a second cap would double
  the gap) and collapses to 0 in a browser, so nothing changes off-device.
  Per-page header insets were REMOVED as part of this (my-documents,
  vehicle-maintenance, memo-sign, project-hub, site-folder, the seven po-*,
  engineer-timesheet, engineer-job) — the cap owns the top inset now, so never
  add `env(safe-area-inset-top)` to a header again. Fixed OVERLAY buttons still
  need it themselves (they ignore body padding): job-view `.photo-modal-close`,
  site-folder `.lb .x`, engineer-job `.lx-close`, docviewer `.mldv-bar`, and
  portal-config's own 🔔 bell. offline.html carries its own inline cap (it never
  loads portal-config). Verified across all 124 portal-config pages
  (scratchpad `cap.cjs`): cap present, 0px at rest, and with a 47px inset the bar
  is exactly 47px with each page's own padding preserved beneath it.
  **A FIXED `top:0` element still needs the inset itself** — it is positioned
  against the viewport, so the cap's body padding doesn't move it. route.html's
  `#vanScoreNote` "new van driving score" banner sat under the clock until its
  padding became `calc(env(safe-area-inset-top, 0px) + 10px)` (18 Aug, found in
  a concurrent session); same for any toast or banner pinned to the top edge.
- **Full-screen photo/doc close (✕) buttons must clear the iOS status bar.**
  On installed PWAs the ✕ sat at a fixed `top` under the notch/clock/battery.
  Fix pattern (Apple-standard): the page's `<meta viewport>` needs
  **`viewport-fit=cover`** AND the button's `top`/`right` use
  **`calc(env(safe-area-inset-top, 0px) + Npx)`** (both are required — without
  viewport-fit the env() inset is 0). Applied to engineer-job.html `.lx-close`,
  docviewer.js `.mldv-bar` (padding-top), job-view.html `.photo-modal-close`,
  site-folder.html `.lb .x`; viewport-fit added to job-view/site-folder/
  my-documents/vehicle-maintenance/project-hub. docviewer bumped `?v=6`.
  Any NEW full-screen overlay close button needs the same treatment.
- **Bottom-sheet modals + the on-screen keyboard (iOS, Aug 2026).** The engineer
  **risk-assessment** modal (engineer-job.html `#raModal`, `.modal`/`.sheet`) is a
  bottom sheet (`align-items:flex-end`) with a long form (photo · hazard checks ·
  notes · declarations · name · signature · buttons). It was `max-height:92%;
  overflow:auto` — 92% of the FULL layout viewport, which the keyboard doesn't
  shrink on iOS. So tapping Name/Notes brought the keyboard up over the signature +
  buttons and the sheet couldn't scroll them into view ("hard to fill out, doesn't
  scroll"). Fix (any bottom-sheet form must do the same): (a) `.sheet{max-height:100%;
  overflow-y:auto; -webkit-overflow-scrolling:touch; overscroll-behavior:contain}`
  + safe-area `padding-bottom`; (b) **JS sizes the open `.modal` to
  `visualViewport.height`** (`fitModals()`, re-run on vv resize/scroll + on open)
  so the sheet's scroll region ends ABOVE the keyboard; (c) a **`focusin`** handler
  on `.sheet` inputs `scrollIntoView({block:"center"})` after a ~280ms keyboard-
  settle delay. The signature canvas keeps `touch-action:none` (draw, don't scroll)
  — scroll happens on the rest of the sheet.
- **iOS PWA: fixed bars drift a keyboard-height up the screen (Sep 2026).** In the
  installed app, after the keyboard has been up on a form page (engineer-job audit
  checklists etc.), WebKit can leave the LAYOUT viewport shifted from the VISIBLE one —
  then EVERY `position:fixed` element (purple View-As bar, field `.tabbar`, the navy
  `#mlStatusCap`) sits ~350px too high and slides as you scroll; the cap vanishes off
  the top. Not a transform issue this time (none present) and not reproducible in
  Chromium. Fix = portal-config `pinFixedBars()`: on visualViewport resize/scroll +
  focusout, when `vv.offsetTop`/`vv.height` disagree with the window it pins those
  three to the visual viewport's own edges (`top = offsetTop + height − h`, bars
  stacked View-As then tabbar; cap `top = offsetTop`), skipped while an input has
  focus, and restores the inline styles the moment they agree again; focusout also
  fires a zero-distance `scrollTo` nudge so WebKit re-places fixed elements after
  the keyboard closes. Any NEW fixed bar should be added to its `SEL` list.
  portal-config `?v=28`, SW `mostlane-v116`.
- **NEVER put `transform`/`translateZ(0)` on a `position:fixed` bottom bar** (iOS
  Safari, Aug 2026). The field-app tabbar (route/engineer-jobs/inbox/you `.tabbar`)
  and the View As "Viewing as…" return bar (portal-config `mlVaBar`) carried
  `transform:translateZ(0);-webkit-transform:translateZ(0)` as a GPU-promotion hack.
  On iOS that promotes the fixed element to a compositor layer that is only
  repositioned at scroll-END, so during a scroll the bar DRIFTS UP with the content
  and appears stuck mid-page (Jamie saw the purple return bar float into the middle
  of the jobs list while View As'ing). Chromium pins it perfectly at every scroll
  offset (verified with scratchpad `repro-bar.cjs`) — it's an iOS-only quirk. Modern
  iOS handles a plain `position:fixed;bottom:0` bar correctly, so the fix is to
  REMOVE the transform. Do not re-add translateZ(0) to any fixed bar.
- **Back navigation is a breadcrumb trail, NEVER `history.back()` mixed with
  `location.href` pushes (Aug 2026).** The reported "revolving cycle" — SLA board →
  job card → Back bounced sla-main⇄job-view forever — came from MIXING the two
  navigation styles: portal-config's `.ml-back` handler used `history.back()` (a
  POP) while job-view.html's own `#backBtn` returned to its parent via
  `location.href = dest` (a PUSH). A push-then-pop ping-pongs between the two pages
  and can never terminate. The cure is ONE deterministic mechanism for every back
  button: **portal-config `window.mlBack(fallback)` + a per-tab sessionStorage
  breadcrumb `mlNavTrail`.** On each page load the trail records `path+search`;
  returning to a page already in the trail **COLLAPSES** it back to that entry
  instead of growing it, so a cycle is structurally impossible. `mlBack` navigates
  to the trail's previous entry (the genuine last page), else the button's own href
  (cold start / wiped session). The `.ml-back` click handler calls `mlBack(theHref)`;
  the two custom job-card back buttons (**job-view.html `#backBtn`**,
  **engineer-job.html `#backBtn`**) call `mlBack(dest/backTo)` too — none of them
  push their parent any more. **Rule: never implement a back button as
  `location.href="parent"`, and never use `history.back()` for portal back — always
  `window.mlBack(fallbackHref)`.** (Forward/home/completion redirects using
  `location.href` are fine — the rule is about BACK affordances only.) Verified with
  scratchpad `backsim.cjs` (reported loop, multi-parent round trip, same-job
  excursion collapse, cold start — all resolve, none loop). portal-config bumped to
  `?v=19` across all pages so the fix reaches phones; SW cache `mostlane-v83`.
  **Auth pages are NEVER a Back target (8 Nov 2026).** login.html loads
  portal-config.js too, so the back-trail IIFE recorded `/login.html`, and login
  then PUSHES the user to their landing page (for an SLA-board landing pref, straight
  to sla-main.html) — so the trail became `[…, /login.html, /sla-main.html]` and
  **Back from the landing page bounced to the login screen** (Jamie, mobile). The
  trail now never records auth/sign pages (`AUTH_PAGES` = login/onboard/confirmation/
  forgot-/reset-/change-password/hash), prunes any already present, and `mlBack`
  walks past any stale auth entry and never resolves one as its destination
  (→ `/main.html`). portal-config `?v=48`, SW `mostlane-v151`.
- **Schedule dates are YEAR-CHECKED, client + server (8 Sep 2026).** Daniel
  Walker's 16 Sep job "wasn't on the scheduler": the editor had saved it with
  `scheduledAt = 2006-09-16` (a mistyped year in the date box) and every dated
  view — scheduler, engineer day, live board — correctly showed nothing for a job
  twenty years in the past. Nothing validated the year anywhere. Now
  **`badScheduleDate(iso,label)` / `badScheduleIn(body)`** (exported from sla.js)
  refuse any `scheduledAt`/`scheduledEnd`/`scheduledStart`/`scheduleForEngineer`/
  `engSchedule` slice whose year is outside **now−1 … now+3** with a 400 that
  names the year ("Scheduled start has the year 2006 — check the date"). Applied
  to POST /sla/jobs, PATCH /sla/jobs/{id}, PUT /sla/job/{id}, /project/create-job
  + /project/create-day-series (each day) and /fleet/renewal-status. Client side
  the same rule runs BEFORE the save in sla-jobedit.js (`mljeBadDate`, `?v=30`),
  add-job.html (`badScheduleYear`) and the scheduler quick modal, and the date
  inputs carry `min`/`max` for the same window; the editor + scheduler now show
  the worker's own error text instead of "HTTP 400". Covered by
  `worker/tools/test-auth-gates.mjs` (5 cases). The 2006 row was repaired in D1
  by hand. If a job "isn't showing", check `scheduled_at` for an absurd year first.
- **API fetches bypass the service worker** (sw.js skips workers.dev /
  cross-origin), so they have NO timeout of their own. A page that hides its
  UI behind an `await`ed API call (e.g. a permission `gate()`) will FREEZE on a
  blank screen on weak signal — the fetch just never resolves. Fix pattern:
  race the fetch against a timeout so a hang falls into the catch and the page
  still renders (sla-main.html `authFetchTO()`, used on the gate `/user` lookup;
  job-view.html has a `Promise.race` timeout on its category fetch). Keep
  secondary data (like categories) OFF the first-paint critical path — load it
  after the board shows and merge it in when it arrives.
- **pencePerMile is stored in PENCE** (code does `miles × pencePerMile ÷ 100`;
  default 25/45). But every user's per-user value in `engts:cfg` byUser is set
  to **0.25** — read as 0.25p/mile (~£0), so timesheet mileage AND (once a person
  is linked) job-costing fuel come out ~1/100th. **OPEN:** fix per-user (and the
  default) to 25 (or 45 HMRC) — Jamie to confirm the rate before bulk-changing
  (touches pay/invoices). Unlinked SiteLog people are unaffected (SiteLog's own
  fuel_rate 0.25 there means £0.25/mile — SiteLog treats it as £/mile, correct).
- **SiteLog identity is one-launch, not zero-touch:** portal & SiteLog are
  different origins, so SiteLog can only learn the portal user when the portal
  hands over the #pt token at launch (sitelog.html tile). Home-screen/bookmark
  opens skip it. As of 5 Aug NO SiteLog people were linked yet (portal_username
  all null) — use sitelog-links.html to backfill, and/or get engineers to open
  SiteLog via the portal tile once. Considered but not built: a "Connect to
  portal" prompt inside SiteLog for unlinked phones (needs a SiteLog paste).
