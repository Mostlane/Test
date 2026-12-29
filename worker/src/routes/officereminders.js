// Office reminders for two jobs that are easy to let slide (29 Dec 2026):
//   • the weekly VAN DRIVING SCORES (Fleet Report → Send van scores), and
//   • the monthly DRIVER LICENCE CHECKS (Employees → Licence checks).
// Each is a plain push + bell entry to whoever is named in the settings — and
// only when the job has NOT been done, so nobody is nagged about finished work.
//
// Settings: app_config `office:reminders:<tid>` =
//   { vanScores: { to: [usernames], dow: 5, hour: 9 },
//     licence:   { to: [usernames], hour: 9, again: 15 } }
// No row, or an empty `to`, = that reminder is off. Who gets them is stored
// there only (never in this repository).
// State (what has been sent): app_config `office:reminders:state:<tid>`.
//
//   Van scores — the tracker report covers Monday–Sunday and arrives late in the
//   following week, so the reminder falls due on `dow` (Friday) at `hour`:00 for
//   the week before, and is sent once for that week if no scores have gone out.
//   Licence checks — on the first working day of the month, with how many drivers
//   are due; once more from the `again`th if any are still outstanding.
// Working days only (Mon–Fri, not a bank holiday or shutdown day), 09:00–17:00
// London — a reminder that falls due on a day off goes on the next working day.
import { sendToUser } from "./push.js";
import * as S from "./sla.js";
import { driverChecksDue } from "./staffrecords.js";

const cfgKey = tid => `office:reminders:${tid}`;
const stateKey = tid => `office:reminders:state:${tid}`;
const addDays = (day, n) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const names = v => Array.isArray(v) ? v.map(x => String(x || "").trim()).filter(Boolean).slice(0, 10) : [];
const clampInt = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : def; };
const ukDay = day => { try { return new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }); } catch { return day; } };
const monthName = ym => { try { return new Date(ym + "-01T12:00:00Z").toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" }); } catch { return ym; } };

async function readJson(env, tid, key) {
  try { const r = await env.DB.prepare("SELECT value FROM app_config WHERE tenant_id=? AND key=?").bind(tid, key).first(); return r && r.value ? JSON.parse(r.value) : null; } catch { return null; }
}
async function writeJson(env, tid, key, val) {
  await env.DB.prepare("INSERT INTO app_config (tenant_id,key,value) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(tid, key, JSON.stringify(val)).run();
}
export async function getOfficeReminders(env, tid) {
  const c = (await readJson(env, tid, cfgKey(tid))) || {};
  const v = c.vanScores || {}, l = c.licence || {};
  return {
    vanScores: { to: names(v.to), dow: clampInt(v.dow, 1, 5, 5), hour: clampInt(v.hour, 7, 16, 9) },
    licence: { to: names(l.to), hour: clampInt(l.hour, 7, 16, 9), again: clampInt(l.again, 5, 25, 15) },
  };
}

// The Monday of the Mon–Sun week the van-score reminder is about on `day`: the
// week before the one holding the most recent "due day" (so a reminder that falls
// on a bank holiday still goes out, for the same week, on the next working day).
export function vanScoreWeek(day, dow, dueDow) {
  const back = (dow - dueDow + 7) % 7;                 // days since the latest due day
  const dueDay = addDays(day, -back);
  const mondayOfDue = addDays(dueDay, -((dueDow + 6) % 7));
  return { dueDay, weekStart: addDays(mondayOfDue, -7), weekEnd: addDays(mondayOfDue, -1) };
}

export async function sweepOfficeReminders(env, tid = 1, nowArg) {
  const now = nowArg || S.londonNow();
  if (now.dow === 0 || now.dow === 6 || now.hour < 7 || now.hour >= 17) return { skipped: "hours" };
  const cfg = await getOfficeReminders(env, tid);
  if (!cfg.vanScores.to.length && !cfg.licence.to.length) return { off: true };
  const holidays = await S.fallbackHolidaySet(env, tid, Number(now.date.slice(0, 4)));
  if (holidays.has(now.date)) return { skipped: "holiday" };
  const state = (await readJson(env, tid, stateKey(tid))) || {};
  const out = { vanScores: null, licence: null };
  let dirty = false;
  const send = async (list, payload) => { for (const u of list) { try { await (env.__officePush || sendToUser)(env, tid, u, payload); } catch {} } };

  // ── van scores ──
  if (cfg.vanScores.to.length) {
    const w = vanScoreWeek(now.date, now.dow, cfg.vanScores.dow);
    if (now.hour >= cfg.vanScores.hour && state.vanScores !== w.weekStart) {
      let done = false;
      try { done = !!(await env.DB.prepare("SELECT 1 AS x FROM driver_scores WHERE tenant_id=? AND week_start>=? LIMIT 1").bind(tid, w.weekStart).first()); } catch { done = true; }   // can't tell → say nothing
      if (!done) {
        await send(cfg.vanScores.to, {
          title: "🚐 Van driving scores are due",
          body: `The scores for ${ukDay(w.weekStart)} – ${ukDay(w.weekEnd)} haven't been sent to the drivers yet. Open Fleet Report, load the tracker files and press Send van scores.`,
          url: "/fleet-report.html", tag: `vanscores:${w.weekStart}`,
        });
        out.vanScores = "sent";
      } else out.vanScores = "done";
      state.vanScores = w.weekStart; dirty = true;
    }
  }

  // ── licence checks ──
  if (cfg.licence.to.length && now.hour >= cfg.licence.hour) {
    const month = now.date.slice(0, 7), dom = Number(now.date.slice(8, 10));
    const st = state.licence && state.licence.month === month ? state.licence : { month, n: 0 };
    const wantFirst = st.n === 0, wantAgain = st.n === 1 && dom >= cfg.licence.again;
    if (wantFirst || wantAgain) {
      let due = null;
      try { due = await driverChecksDue(env, tid); } catch { due = null; }
      if (due && due.total > 0 && due.due > 0) {
        const all = due.due === due.total;
        await send(cfg.licence.to, {
          title: wantFirst ? `🪪 Driver licence checks for ${monthName(month)}` : `🪪 ${due.due} licence check${due.due === 1 ? "" : "s"} still to do`,
          body: wantFirst
            ? `${all ? "All " + due.total : due.due + " of " + due.total} drivers need this month's licence check. Open Employees → Licence checks and log each one.`
            : `${due.due} of ${due.total} drivers haven't had ${monthName(month)}'s licence check yet. Open Employees → Licence checks.`,
          url: "/employees.html#drivers", tag: `licchecks:${month}:${st.n + 1}`,
        });
        out.licence = "sent";
      } else if (due) out.licence = "done";
      if (due) { state.licence = { month, n: wantFirst ? 1 : 2 }; dirty = true; }
    }
  }
  if (dirty) { try { await writeJson(env, tid, stateKey(tid), state); } catch {} }
  return out;
}
