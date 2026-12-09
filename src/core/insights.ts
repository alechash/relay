import type { Ctx } from "../context";
import { badRequest } from "../lib/errors";
import { nowIso, parseJson } from "../lib/util";
import { createLog, deleteLog, getLogSettings, getSummary, localDate, logOut, logTz, NUTRIENTS } from "./logs";
import { habitStatuses } from "./habits";

function addDays(date: string, n: number) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dow = (date: string) => new Date(date + "T12:00:00Z").getUTCDay();
const weekStart = (date: string) => addDays(date, -((dow(date) + 6) % 7));
const r1 = (n: number) => Math.round(n * 10) / 10;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const checkDate = (d: string, name = "date") => {
  if (!DATE.test(d) || Number.isNaN(Date.parse(d))) throw badRequest(`${name} must be YYYY-MM-DD`);
};

// ---------------------------------------------------------------- task activity per local day

/** Card activity whose timestamp falls on the given local dates (completed, created, commented). */
async function taskActivity(ctx: Ctx, from: string, to: string, tz: string) {
  const { results } = await ctx.db
    .prepare(
      `SELECT e.*, c.number AS card_number, c.title AS card_title, b.name AS board_name FROM events e
       LEFT JOIN cards c ON c.id = e.card_id LEFT JOIN boards b ON b.id = c.board_id
       WHERE e.created_at >= ? AND e.created_at < ? AND e.entity_type IN ('card', 'comment') ORDER BY e.seq LIMIT 2000`,
    )
    .bind(`${addDays(from, -1)}T00:00:00Z`, `${addDays(to, 2)}T00:00:00Z`)
    .all<any>();
  const items: { date: string; kind: "completed" | "created" | "commented" | "reopened"; at: string; actor: string; card: { id: string; ref: string; title: string; board: string } }[] = [];
  for (const e of results) {
    const date = localDate(e.created_at, tz);
    if (date < from || date > to || !e.card_id) continue;
    const before = parseJson<any>(e.before, null);
    const after = parseJson<any>(e.after, null);
    let kind: (typeof items)[number]["kind"] | null = null;
    if (e.entity_type === "comment" && e.action === "create") kind = "commented";
    else if (e.entity_type === "card" && e.action === "create") kind = after?.completed_at ? "completed" : "created";
    else if (e.entity_type === "card" && after?.completed_at && !before?.completed_at) kind = "completed";
    else if (e.entity_type === "card" && before?.completed_at && after && !after.completed_at) kind = "reopened";
    if (!kind) continue;
    items.push({ date, kind, at: e.created_at, actor: e.actor_name, card: { id: e.card_id, ref: `#${e.card_number}`, title: e.card_title, board: e.board_name } });
  }
  return items;
}

// ---------------------------------------------------------------- journal & day timeline (#66)

/** One journal entry per day; by default new text is appended to it. */
export async function writeJournal(ctx: Ctx, input: { text?: string; date?: string; mood?: number | null; intention?: string; append?: boolean; reason?: string }) {
  const added = input.text?.trim() ?? "";
  if (!added && input.mood === undefined && input.intention === undefined) {
    throw badRequest("Pass text, mood or intention.");
  }
  const tz = await logTz(ctx);
  const date = input.date ?? localDate(nowIso(), tz);
  checkDate(date);
  const existing = await ctx.db.prepare(`SELECT * FROM logs WHERE source = 'journal' AND external_id = ?`).bind(date).first<any>();
  if (existing?.deleted_at) await deleteLog(ctx, { log_id: existing.id, restore: true, reason: "Journal written again" });
  const prev = parseJson<any>(existing?.data, {});
  const prevText: string = prev.text ?? "";
  const text = !added ? prevText : input.append !== false && prevText ? `${prevText}\n\n${added}` : added;
  const mood = input.mood === null ? undefined : input.mood ?? prev.mood;
  const intention = input.intention !== undefined ? input.intention.trim() : prev.intention;
  return createLog(ctx, {
    kind: "journal",
    title: `Journal ${date}`,
    date,
    data: { text, ...(mood !== undefined ? { mood } : {}), ...(intention ? { intention } : {}) },
    source: "journal",
    external_id: date,
    reason: input.reason ?? (added ? "Journal" : input.intention !== undefined ? "Intention" : "Mood"),
  });
}

export async function getDay(ctx: Ctx, input: { date?: string }) {
  const tz = await logTz(ctx);
  const date = input.date ?? localDate(nowIso(), tz);
  checkDate(date);
  const [summary, habits, tasks, logs] = await Promise.all([
    getSummary(ctx, { date }),
    habitStatuses(ctx, { date }),
    taskActivity(ctx, date, date, tz),
    ctx.db.prepare(`SELECT * FROM logs WHERE local_date = ? AND deleted_at IS NULL ORDER BY occurred_at`).bind(date).all<any>(),
  ]);
  const entries = (logs.results as any[]).map(logOut);
  const journal = entries.find((e) => e.kind === "journal") ?? null;
  // One chronological stream mixing life-log entries and task activity.
  const timeline = [
    ...entries.filter((e) => e.kind !== "journal").map((e) => ({ at: e.occurred_at, type: "log" as const, kind: e.kind, title: e.title, id: e.id, by: e.created_by.name })),
    ...tasks.map((t) => ({ at: t.at, type: "task" as const, kind: t.kind, title: `${t.card.ref} ${t.card.title}`, id: t.card.id, by: t.actor, board: t.card.board })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return {
    date,
    timezone: tz,
    journal: journal
      ? {
          id: journal.id,
          text: (journal.data as any).text ?? "",
          mood: (journal.data as any).mood ?? null,
          intention: (journal.data as any).intention ?? null,
          updated_at: journal.updated_at,
        }
      : null,
    totals: summary.days[0],
    progress: summary.progress,
    habits: habits.habits.map((h) => ({ id: h.id, name: h.name, scheduled: h.today.scheduled, due: h.today.due, done: h.today.done, value: h.today.value, target: h.target_value, unit: h.unit, streak: h.streak.current })),
    tasks: {
      completed: tasks.filter((t) => t.kind === "completed").map((t) => t.card),
      created: tasks.filter((t) => t.kind === "created").map((t) => t.card),
      commented: [...new Map(tasks.filter((t) => t.kind === "commented").map((t) => [t.card.id, t.card])).values()],
    },
    entries,
    timeline,
  };
}

// ---------------------------------------------------------------- progress (#67)

export async function getProgress(ctx: Ctx, input: { date_from?: string; date_to?: string; metric?: string }) {
  const tz = await logTz(ctx);
  const to = input.date_to ?? localDate(nowIso(), tz);
  const from = input.date_from ?? addDays(to, -89);
  checkDate(to, "date_to");
  checkDate(from, "date_from");
  if (from > to) throw badRequest("date_from must be on or before date_to");
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 730) throw badRequest("Progress covers at most two years");
  const [logsRes, allWorkouts, habitsRes] = await ctx.db.batch([
    ctx.db.prepare(`SELECT kind, local_date, data, occurred_at FROM logs WHERE deleted_at IS NULL AND kind IN ('metric', 'food', 'workout', 'habit') AND local_date BETWEEN ? AND ? ORDER BY occurred_at`).bind(from, to),
    // Personal records are all-time; flag the ones set inside the range.
    ctx.db.prepare(`SELECT local_date, data FROM logs WHERE deleted_at IS NULL AND kind = 'workout' ORDER BY occurred_at`),
    ctx.db.prepare(`SELECT * FROM habits WHERE archived_at IS NULL ORDER BY position`),
  ]);
  const rows = logsRes.results as any[];

  // Metrics: last value per day, 7-day trailing average, change over the range.
  const metricDays = new Map<string, Map<string, { value: number; unit?: string }>>();
  for (const r of rows.filter((r) => r.kind === "metric")) {
    const d = parseJson<any>(r.data, {});
    if (typeof d.value !== "number" || !d.name) continue;
    const key = String(d.name).toLowerCase();
    if (input.metric && key !== input.metric.toLowerCase()) continue;
    if (!metricDays.has(key)) metricDays.set(key, new Map());
    metricDays.get(key)!.set(r.local_date, { value: d.value, unit: d.unit });
  }
  const metrics = [...metricDays].map(([name, days]) => {
    const pts = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, value: v.value }));
    const series = pts.map((p) => {
      const window = pts.filter((q) => q.date <= p.date && q.date > addDays(p.date, -7));
      return { ...p, avg_7d: r1(window.reduce((s, q) => s + q.value, 0) / window.length) };
    });
    const first = series[0];
    const last = series[series.length - 1];
    return {
      name,
      unit: [...days.values()].find((v) => v.unit)?.unit ?? null,
      points: series.length,
      first: first ?? null,
      latest: last ?? null,
      change: first && last ? r1(last.avg_7d - first.avg_7d) : null,
      series,
    };
  });

  // Weekly roll-ups (weeks start Monday).
  type Week = { week: string; days_logged: number; calories: number; protein_g: number; workouts: number; minutes: number; volume_kg: number };
  const weeks = new Map<string, Week & { _days: Set<string> }>();
  for (let w = weekStart(from); w <= to; w = addDays(w, 7)) weeks.set(w, { week: w, days_logged: 0, calories: 0, protein_g: 0, workouts: 0, minutes: 0, volume_kg: 0, _days: new Set() });
  for (const r of rows) {
    const w = weeks.get(weekStart(r.local_date));
    if (!w) continue;
    const d = parseJson<any>(r.data, {});
    if (r.kind === "food") {
      w._days.add(r.local_date);
      w.calories += d.totals?.calories ?? 0;
      w.protein_g += d.totals?.protein_g ?? 0;
    } else if (r.kind === "workout") {
      w.workouts++;
      w.minutes += d.duration_min ?? 0;
      w.volume_kg += d.volume_kg ?? 0;
    }
  }
  const weekly = [...weeks.values()].map(({ _days, ...w }) => ({
    week: w.week,
    days_logged: _days.size,
    avg_calories: _days.size ? Math.round(w.calories / _days.size) : null,
    avg_protein_g: _days.size ? r1(w.protein_g / _days.size) : null,
    workouts: w.workouts,
    workout_minutes: r1(w.minutes),
    volume_kg: Math.round(w.volume_kg),
  }));

  // Personal records: heaviest set and best estimated 1RM (Epley) per exercise.
  const prs = new Map<string, { exercise: string; heaviest: { weight_kg: number; reps: number; date: string } | null; best_e1rm: { value: number; date: string } | null; last_done: string; sessions: number }>();
  for (const r of allWorkouts.results as any[]) {
    const d = parseJson<any>(r.data, {});
    for (const ex of d.exercises ?? []) {
      const key = String(ex.name).toLowerCase();
      const pr = prs.get(key) ?? { exercise: ex.name, heaviest: null, best_e1rm: null, last_done: r.local_date, sessions: 0 };
      pr.sessions++;
      pr.last_done = r.local_date;
      for (const s of ex.sets ?? []) {
        if (typeof s.weight_kg !== "number") continue;
        if (!pr.heaviest || s.weight_kg > pr.heaviest.weight_kg) pr.heaviest = { weight_kg: s.weight_kg, reps: s.reps ?? 0, date: r.local_date };
        if (s.reps) {
          const e = r1(s.weight_kg * (1 + s.reps / 30));
          if (!pr.best_e1rm || e > pr.best_e1rm.value) pr.best_e1rm = { value: e, date: r.local_date };
        }
      }
      prs.set(key, pr);
    }
  }
  const records = [...prs.values()]
    .filter((p) => p.heaviest)
    .sort((a, b) => b.last_done.localeCompare(a.last_done))
    .slice(0, 30)
    .map((p) => ({ ...p, new_in_range: !!((p.heaviest && p.heaviest.date >= from && p.heaviest.date <= to) || (p.best_e1rm && p.best_e1rm.date >= from && p.best_e1rm.date <= to)) }));

  // Habit completion over the range.
  const habitDone = new Map<string, Set<string>>();
  for (const r of rows.filter((r) => r.kind === "habit")) {
    const d = parseJson<any>(r.data, {});
    if (d.done === false) continue;
    for (const k of [d.habit_id, typeof d.habit === "string" ? `name:${d.habit.toLowerCase()}` : null].filter(Boolean)) {
      if (!habitDone.has(k)) habitDone.set(k, new Set());
      habitDone.get(k)!.add(r.local_date);
    }
  }
  // Never count days that haven't happened yet (a report for the current week).
  const today = localDate(nowIso(), tz);
  const until = to < today ? to : today;
  const habits = (habitsRes.results as any[]).map((h) => {
    const done = new Set([...(habitDone.get(h.id) ?? []), ...(habitDone.get(`name:${h.name.toLowerCase()}`) ?? [])]);
    const weekdays = parseJson<number[]>(h.weekdays, []);
    // Start at whichever is earlier: the habit's creation or its first check-in (imported history counts).
    const firstCheck = [...done].sort()[0];
    const born = [h.created_at.slice(0, 10), firstCheck].filter(Boolean).sort()[0];
    const start = born > from ? born : from;
    if (h.schedule === "weekly") {
      let met = 0;
      let total = 0;
      for (let w = weekStart(start); w <= until; w = addDays(w, 7)) {
        const n = Array.from({ length: 7 }, (_, i) => addDays(w, i)).filter((d) => d >= start && d <= until && done.has(d)).length;
        const finished = addDays(w, 6) <= until;
        // The current, unfinished week only counts once it has already met its target.
        if (!finished && n < (h.times_per_week ?? 1)) continue;
        total++;
        if (n >= (h.times_per_week ?? 1)) met++;
      }
      return { id: h.id, name: h.name, schedule: h.schedule, completed: met, scheduled: total, rate: total ? Math.round((met / total) * 100) : null, unit: "weeks" };
    }
    let scheduled = 0;
    let completed = 0;
    for (let d = start; d <= until; d = addDays(d, 1)) {
      if (h.schedule === "weekdays" && !weekdays.includes(dow(d))) continue;
      if (d === today && !done.has(d)) continue; // today is still open
      scheduled++;
      if (done.has(d)) completed++;
    }
    return { id: h.id, name: h.name, schedule: h.schedule, completed, scheduled, rate: scheduled ? Math.round((completed / scheduled) * 100) : null, unit: "days" };
  });

  return { timezone: tz, date_from: from, date_to: to, metrics, weekly, personal_records: records, habits };
}

/** Week (Mon–Sun) vs the week before: nutrition, training, weight, habits, tasks, highlights. */
export async function weeklyReport(ctx: Ctx, input: { week_of?: string }) {
  const tz = await logTz(ctx);
  const anchor = input.week_of ?? localDate(nowIso(), tz);
  checkDate(anchor, "week_of");
  const start = weekStart(anchor);
  const end = addDays(start, 6);
  const prevStart = addDays(start, -7);
  const settings = await getLogSettings(ctx.db);
  const [thisP, prevP, tasks] = await Promise.all([
    getProgress(ctx, { date_from: start, date_to: end }),
    getProgress(ctx, { date_from: prevStart, date_to: addDays(start, -1) }),
    taskActivity(ctx, prevStart, end, tz),
  ]);
  const wk = (p: Awaited<ReturnType<typeof getProgress>>) => p.weekly[0] ?? null;
  const t = wk(thisP);
  const p = wk(prevP);
  const weight = (pr: typeof thisP) => pr.metrics.find((m) => m.name === "weight")?.latest ?? null;
  const tasksIn = (from: string, to: string) => tasks.filter((x) => x.kind === "completed" && x.date >= from && x.date <= to).length;
  const completedThis = tasksIn(start, end);
  const completedPrev = tasksIn(prevStart, addDays(start, -1));
  const newPRs = thisP.personal_records.filter((r) => r.new_in_range);
  const highlights: string[] = [];
  if (t?.workouts) highlights.push(`${t.workouts} workout${t.workouts === 1 ? "" : "s"} (${t.workout_minutes} min)${p ? `, vs ${p.workouts} the week before` : ""}`);
  if (t?.avg_protein_g != null && settings.targets.protein_g) highlights.push(`Protein averaged ${t.avg_protein_g} g/day against a ${settings.targets.protein_g} g target`);
  if (t?.avg_calories != null && settings.targets.calories) highlights.push(`Calories averaged ${t.avg_calories}/day against a ${settings.targets.calories} target`);
  const wt = weight(thisP);
  const wp = weight(prevP);
  if (wt && wp) highlights.push(`Weight (7-day avg) ${wt.avg_7d} vs ${wp.avg_7d} (${r1(wt.avg_7d - wp.avg_7d) >= 0 ? "+" : ""}${r1(wt.avg_7d - wp.avg_7d)})`);
  for (const r of newPRs.slice(0, 5)) highlights.push(`New record: ${r.exercise} ${r.heaviest!.weight_kg} kg × ${r.heaviest!.reps}`);
  if (completedThis) highlights.push(`${completedThis} task${completedThis === 1 ? "" : "s"} completed`);
  const weakHabits = thisP.habits.filter((h) => h.rate !== null && h.rate < 50);
  if (weakHabits.length) highlights.push(`Habits below 50%: ${weakHabits.map((h) => `${h.name} (${h.rate}%)`).join(", ")}`);
  return {
    week: { start, end },
    targets: settings.targets,
    this_week: { ...t, weight: wt, habits: thisP.habits, tasks_completed: completedThis, new_records: newPRs },
    previous_week: { ...p, weight: wp, habits: prevP.habits, tasks_completed: completedPrev },
    highlights,
  };
}

// ---------------------------------------------------------------- today (#62)

/** Everything an agent needs to get its bearings in one read. */
export async function getToday(ctx: Ctx) {
  const tz = await logTz(ctx);
  const today = localDate(nowIso(), tz);
  const [day, cards, pending] = await Promise.all([
    getDay(ctx, { date: today }),
    ctx.db.batch([
      ctx.db.prepare(
        `SELECT c.id, c.number, c.title, c.due_on, c.priority, b.name AS board, col.name AS status FROM cards c
         JOIN columns col ON col.id = c.column_id JOIN boards b ON b.id = c.board_id
         WHERE c.archived_at IS NULL AND c.completed_at IS NULL AND b.archived_at IS NULL AND c.due_on IS NOT NULL AND c.due_on <= ?
         ORDER BY c.due_on, c.number LIMIT 25`,
      ).bind(addDays(today, 1)),
      ctx.db.prepare(
        `SELECT c.id, c.number, c.title, c.due_on, c.priority, b.name AS board, col.name AS status FROM cards c
         JOIN columns col ON col.id = c.column_id JOIN boards b ON b.id = c.board_id
         WHERE c.archived_at IS NULL AND c.completed_at IS NULL AND b.archived_at IS NULL AND col.category = 'in_progress'
         ORDER BY c.updated_at DESC LIMIT 25`,
      ),
    ]),
    ctx.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE review_status = 'pending'`).first<{ n: number }>(),
  ]);
  const card = (r: any) => ({ id: r.id, ref: `#${r.number}`, title: r.title, board: r.board, status: r.status, due_on: r.due_on, priority: r.priority });
  const due = (cards[0].results as any[]).map(card);
  const settings = await getLogSettings(ctx.db);
  const n = day.totals.nutrition as Record<string, number>;
  const remaining: Record<string, number> = {};
  for (const [k, target] of Object.entries(settings.targets)) {
    if (target === undefined || k.endsWith("_per_week")) continue;
    const v = k === "water_ml" ? day.totals.water_ml : (n[k] ?? 0);
    remaining[k] = Math.max(0, r1(target - v));
  }
  return {
    date: today,
    timezone: tz,
    now: nowIso(),
    tasks: {
      overdue: due.filter((c) => c.due_on < today),
      due_today: due.filter((c) => c.due_on === today),
      due_tomorrow: due.filter((c) => c.due_on === addDays(today, 1)),
      in_progress: (cards[1].results as any[]).map(card),
      completed_today: day.tasks.completed,
    },
    habits: {
      due: day.habits.filter((h) => h.due),
      done: day.habits.filter((h) => h.done),
    },
    nutrition: { so_far: Object.fromEntries(NUTRIENTS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]])), targets: settings.targets, remaining, food_entries: day.totals.food_entries },
    water_ml: day.totals.water_ml,
    workouts: day.totals.workouts,
    metrics_today: day.totals.metrics,
    journal: day.journal,
    recent_entries: day.entries.slice(-10).map((e) => ({ id: e.id, kind: e.kind, title: e.title, at: e.occurred_at, by: e.created_by.name })),
    pending_sign_off: pending?.n ?? 0,
  };
}
