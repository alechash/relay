import type { Ctx } from "../context";
import { ApiError, badRequest } from "../lib/errors";
import { nowIso, parseJson } from "../lib/util";
import { createLog, deleteLog, localDate, logTz } from "./logs";
import { getRecordRow, insertRecord, writeRecord, type RecordSpec } from "./records";

/**
 * Habits (#63). A habit has a schedule:
 *   daily       every day
 *   weekdays    specific days of the week (0 = Sunday … 6 = Saturday)
 *   weekly      N times per week (weeks start Monday)
 * and optionally a target value per check-in (e.g. 8 glasses, 20 minutes).
 *
 * Check-ins are ordinary life-log entries (kind "habit"), upserted per habit per day
 * (source "habit", external_id "<habit id>:<date>"), so two agents checking the same habit
 * never double-count, and every check-in has normal history/sign-off/revert.
 */
export const SCHEDULES = ["daily", "weekdays", "weekly"] as const;
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function habitOut(r: any) {
  return {
    id: r.id as string,
    name: r.name as string,
    description: r.description as string,
    schedule: r.schedule as (typeof SCHEDULES)[number],
    times_per_week: (r.times_per_week as number | null) ?? null,
    weekdays: parseJson<number[]>(r.weekdays, []),
    target_value: (r.target_value as number | null) ?? null,
    unit: (r.unit as string | null) ?? null,
    position: r.position as number,
    archived: r.archived_at != null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    version: r.version as number,
  };
}
export type Habit = ReturnType<typeof habitOut>;

export const habitSpec: RecordSpec<Habit> = {
  table: "habits",
  entity: "habit",
  prefix: "hab",
  fields: ["name", "description", "schedule", "times_per_week", "weekdays", "target_value", "unit", "position"],
  out: habitOut,
};

function parseWeekdays(w?: (number | string)[]): number[] {
  const out = new Set<number>();
  for (const d of w ?? []) {
    const n = typeof d === "number" ? d : DAY_NAMES.indexOf(String(d).trim().toLowerCase().slice(0, 3));
    if (!Number.isInteger(n) || n < 0 || n > 6) throw new ApiError("validation_error", `Unknown weekday '${d}'`);
    out.add(n);
  }
  return [...out].sort();
}

function checkSchedule(schedule: string, times?: number | null, weekdays?: number[]) {
  if (schedule === "weekly" && !(times && times >= 1 && times <= 7)) throw new ApiError("validation_error", "weekly habits need times_per_week (1-7)");
  if (schedule === "weekdays" && !weekdays?.length) throw new ApiError("validation_error", "weekdays habits need weekdays, e.g. ['mon','wed','fri']");
}

async function findHabit(ctx: Ctx, ref: string) {
  if (/^hab_/.test(ref)) return getRecordRow(ctx, habitSpec, ref);
  const { results } = await ctx.db.prepare(`SELECT * FROM habits WHERE archived_at IS NULL AND lower(name) = lower(?)`).bind(ref.trim()).all<any>();
  if (!results.length) throw new ApiError("not_found", `No habit named "${ref}". Create it with create_habit first.`);
  return results[0];
}

export async function createHabit(ctx: Ctx, input: { name: string; description?: string; schedule?: string; times_per_week?: number | null; weekdays?: (number | string)[]; target_value?: number | null; unit?: string | null; reason?: string }) {
  const name = input.name.trim();
  if (!name) throw badRequest("name is required");
  const dupe = await ctx.db.prepare(`SELECT id FROM habits WHERE archived_at IS NULL AND lower(name) = lower(?)`).bind(name).first();
  if (dupe) throw new ApiError("conflict", `A habit named "${name}" already exists`);
  const schedule = input.schedule ?? "daily";
  const weekdays = parseWeekdays(input.weekdays);
  checkSchedule(schedule, input.times_per_week, weekdays);
  const last = await ctx.db.prepare(`SELECT MAX(position) AS p FROM habits`).first<{ p: number | null }>();
  return insertRecord(
    ctx,
    habitSpec,
    {
      name,
      description: input.description ?? "",
      schedule,
      times_per_week: schedule === "weekly" ? input.times_per_week : null,
      weekdays: JSON.stringify(schedule === "weekdays" ? weekdays : []),
      target_value: input.target_value ?? null,
      unit: input.unit ?? null,
      position: (last?.p ?? 0) + 1024,
    },
    input.reason,
  );
}

export async function updateHabit(ctx: Ctx, input: { habit: string; name?: string; description?: string; schedule?: string; times_per_week?: number | null; weekdays?: (number | string)[]; target_value?: number | null; unit?: string | null; archived?: boolean; reason?: string }) {
  const row = await findHabit(ctx, input.habit);
  const next = { ...row };
  if (input.name !== undefined) next.name = input.name.trim() || row.name;
  if (input.description !== undefined) next.description = input.description;
  if (input.schedule !== undefined) next.schedule = input.schedule;
  if (input.times_per_week !== undefined) next.times_per_week = input.times_per_week;
  if (input.weekdays !== undefined) next.weekdays = JSON.stringify(parseWeekdays(input.weekdays));
  if (input.target_value !== undefined) next.target_value = input.target_value;
  if (input.unit !== undefined) next.unit = input.unit;
  checkSchedule(next.schedule, next.times_per_week, parseJson<number[]>(next.weekdays, []));
  let action = "update";
  if (input.archived === true && !row.archived_at) (next.archived_at = nowIso()), (action = "archive");
  if (input.archived === false && row.archived_at) (next.archived_at = null), (action = "restore");
  return (await writeRecord(ctx, habitSpec, row, next, action, input.reason)).record;
}

/** Record (or update) today's — or `date`'s — check-in. `add` accumulates value (glasses, minutes). */
export async function checkHabit(ctx: Ctx, input: { habit: string; date?: string; done?: boolean; value?: number; add?: boolean; undo?: boolean; notes?: string; reason?: string; allow_duplicate?: boolean }) {
  const h = habitOut(await findHabit(ctx, input.habit));
  if (h.archived) throw badRequest("That habit is archived");
  const tz = await logTz(ctx);
  const date = input.date ?? localDate(nowIso(), tz);
  const external_id = `${h.id}:${date}`;
  if (input.undo) {
    const live = await ctx.db.prepare(`SELECT id FROM logs WHERE source = 'habit' AND external_id = ? AND deleted_at IS NULL`).bind(external_id).first<{ id: string }>();
    if (live) await deleteLog(ctx, { log_id: live.id, reason: input.reason ?? `Unchecked "${h.name}"` });
    const [status] = (await habitStatuses(ctx, { date, habit_ids: [h.id] })).habits;
    return { entry: null, habit: status };
  }
  let value = input.value;
  if (input.add && value !== undefined) {
    const prior = await ctx.db.prepare(`SELECT data FROM logs WHERE source = 'habit' AND external_id = ? AND deleted_at IS NULL`).bind(external_id).first<{ data: string }>();
    const pv = parseJson<any>(prior?.data, {}).value;
    if (typeof pv === "number") value = Math.round((pv + value) * 100) / 100;
  }
  const done = input.done ?? (h.target_value != null && value !== undefined ? value >= h.target_value : true);
  // A deleted check-in for that day comes back when the habit is checked again (unlike sync upserts).
  const gone = await ctx.db.prepare(`SELECT id FROM logs WHERE source = 'habit' AND external_id = ? AND deleted_at IS NOT NULL`).bind(external_id).first<{ id: string }>();
  if (gone) await deleteLog(ctx, { log_id: gone.id, restore: true, reason: "Habit checked in again" });
  const entry = await createLog(ctx, {
    kind: "habit",
    title: h.name,
    date,
    data: { habit: h.name, habit_id: h.id, done, ...(value !== undefined ? { value } : {}), ...(h.unit ? { unit: h.unit } : {}) },
    notes: input.notes,
    source: "habit",
    external_id,
    reason: input.reason ?? `Checked in "${h.name}"`,
  });
  const [status] = (await habitStatuses(ctx, { date, habit_ids: [h.id] })).habits;
  return { entry, habit: status };
}

// ---------------------------------------------------------------- status & streaks

function addDays(date: string, n: number) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dow = (date: string) => new Date(date + "T12:00:00Z").getUTCDay();
const weekStart = (date: string) => addDays(date, -((dow(date) + 6) % 7)); // Monday

export async function habitStatuses(ctx: Ctx, input: { date?: string; habit_ids?: string[]; include_archived?: boolean }) {
  const tz = await logTz(ctx);
  const today = input.date ?? localDate(nowIso(), tz);
  const since = addDays(today, -400);
  const [habitsRes, logsRes] = await ctx.db.batch([
    ctx.db.prepare(`SELECT * FROM habits ${input.include_archived ? "" : "WHERE archived_at IS NULL"} ORDER BY position`),
    ctx.db.prepare(`SELECT local_date, data FROM logs WHERE kind = 'habit' AND deleted_at IS NULL AND local_date BETWEEN ? AND ?`).bind(since, today),
  ]);
  let habits = (habitsRes.results as any[]).map(habitOut);
  if (input.habit_ids) habits = habits.filter((h) => input.habit_ids!.includes(h.id));
  // date → habit key → {done, value}
  const byHabit = new Map<string, Map<string, { done: boolean; value?: number }>>();
  for (const r of logsRes.results as any[]) {
    const d = parseJson<any>(r.data, {});
    const keys = [d.habit_id, typeof d.habit === "string" ? `name:${d.habit.toLowerCase()}` : null].filter(Boolean) as string[];
    for (const k of keys) {
      if (!byHabit.has(k)) byHabit.set(k, new Map());
      const m = byHabit.get(k)!;
      const prev = m.get(r.local_date);
      m.set(r.local_date, { done: (prev?.done ?? false) || d.done !== false, value: d.value ?? prev?.value });
    }
  }
  return {
    date: today,
    timezone: tz,
    habits: habits.map((h) => {
      const a = byHabit.get(h.id) ?? new Map();
      const b = byHabit.get(`name:${h.name.toLowerCase()}`) ?? new Map();
      const day = (d: string) => a.get(d) ?? b.get(d);
      const isDone = (d: string) => !!day(d)?.done;
      const scheduled = (d: string) => h.schedule !== "weekdays" || h.weekdays.includes(dow(d));
      const weekCount = (ws: string) => Array.from({ length: 7 }, (_, i) => addDays(ws, i)).filter((d) => d <= today && isDone(d)).length;

      let current = 0;
      let best = 0;
      if (h.schedule === "weekly") {
        const n = h.times_per_week ?? 1;
        let ws = weekStart(today);
        if (weekCount(ws) >= n) current++;
        ws = addDays(ws, -7);
        while (weekCount(ws) >= n && ws >= since) current++, (ws = addDays(ws, -7));
        let run = 0;
        for (let w = weekStart(since); w <= today; w = addDays(w, 7)) {
          if (weekCount(w) >= n) best = Math.max(best, ++run);
          else if (w !== weekStart(today)) run = 0;
        }
      } else {
        let d = today;
        if (!isDone(d)) d = addDays(d, -1); // today still open
        while (d >= since) {
          if (!scheduled(d)) {
            d = addDays(d, -1);
            continue;
          }
          if (!isDone(d)) break;
          current++;
          d = addDays(d, -1);
        }
        let run = 0;
        for (let x = since; x <= today; x = addDays(x, 1)) {
          if (!scheduled(x)) continue;
          if (isDone(x)) best = Math.max(best, ++run);
          else if (x !== today) run = 0;
        }
      }
      best = Math.max(best, current);
      const todayEntry = day(today);
      const thisWeek = weekCount(weekStart(today));
      const due =
        h.schedule === "weekly" ? thisWeek < (h.times_per_week ?? 1) && !todayEntry?.done : scheduled(today) && !todayEntry?.done;
      return {
        ...h,
        today: { date: today, scheduled: scheduled(today), done: !!todayEntry?.done, value: todayEntry?.value ?? null, due },
        this_week: { done: thisWeek, target: h.schedule === "weekly" ? h.times_per_week : null },
        streak: { current, best, unit: h.schedule === "weekly" ? "weeks" : "days" },
        last_14: Array.from({ length: 14 }, (_, i) => addDays(today, i - 13)).map((d) => ({ date: d, scheduled: scheduled(d), done: isDone(d), value: day(d)?.value ?? null })),
      };
    }),
  };
}
