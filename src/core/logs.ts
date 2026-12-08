import { z } from "zod";
import { isHuman, type Ctx } from "../context";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { newId, nowIso, parseJson } from "../lib/util";
import { getCardRow } from "./cards";
import { eventStatement } from "./events";

/**
 * Life log (#61): one shared store for everything that happens rather than everything to do.
 *
 * Each entry has a `kind`. Known kinds carry validated, normalised data:
 *   food     nutrition (items and/or totals: calories, macros, micronutrients)
 *   water    amount_ml
 *   workout  type, duration, exercises → sets (reps × weight), volume
 *   habit    habit name + done/value
 *   metric   name + value + unit (body weight, resting HR, sleep hours…)
 * Any other kind (`sleep`, `mood`, `journal`, …) is accepted with free-form object data.
 *
 * Entries go through the same history/attribution/sign-off/revert machinery as cards, can link to a
 * card, and are grouped by `date`, the local calendar day in the configured time zone.
 */

export const KNOWN_KINDS = ["food", "water", "workout", "habit", "metric"] as const;
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/;

const num = z.number().finite().nonnegative();
export const NUTRIENTS = ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "sugar_g", "saturated_fat_g", "sodium_mg", "cholesterol_mg", "potassium_mg"] as const;
const nutrientShape = Object.fromEntries(NUTRIENTS.map((k) => [k, num.optional()])) as Record<(typeof NUTRIENTS)[number], z.ZodOptional<typeof num>>;
const micros = z.record(z.string().min(1).max(64), num).describe("Micronutrients, e.g. {\"vitamin_c_mg\": 30, \"iron_mg\": 2}");

export const foodItem = z.object({
  name: z.string().min(1).max(200),
  quantity: num.optional(),
  unit: z.string().max(32).optional().describe("g, ml, cup, slice, serving…"),
  ...nutrientShape,
  micros: micros.optional(),
});
export const foodData = z.object({
  meal: z.enum(["breakfast", "lunch", "dinner", "snack", "drink", "other"]).optional(),
  items: z.array(foodItem).max(50).optional(),
  ...nutrientShape,
  micros: micros.optional(),
});
export const waterData = z.object({ amount_ml: num.max(20000) });
export const workoutSet = z.object({
  reps: z.number().int().min(0).max(10000).optional(),
  weight: num.max(2000).optional(),
  unit: z.enum(["kg", "lb"]).optional().describe("Weight unit. Default kg"),
  duration_s: num.optional(),
  distance_m: num.optional(),
  rpe: z.number().min(0).max(10).optional(),
});
export const workoutExercise = z.object({
  name: z.string().min(1).max(120),
  sets: z.array(workoutSet).max(100).optional(),
  notes: z.string().max(2000).optional(),
});
export const workoutData = z.object({
  type: z.enum(["strength", "cardio", "mobility", "sport", "other"]).optional(),
  duration_min: num.max(1440).optional(),
  calories_burned: num.optional(),
  distance_km: num.optional(),
  avg_hr: num.max(300).optional(),
  exercises: z.array(workoutExercise).max(50).optional(),
});
export const habitData = z.object({ habit: z.string().min(1).max(100), done: z.boolean().default(true), value: z.number().finite().optional(), unit: z.string().max(32).optional() });
export const metricData = z.object({ name: z.string().min(1).max(64), value: z.number().finite(), unit: z.string().max(32).optional() });

const SCHEMAS: Record<string, z.ZodType> = { food: foodData, water: waterData, workout: workoutData, habit: habitData, metric: metricData };

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const LB = 0.45359237;

/** Validates and normalises `data` for a kind (adds computed totals). */
function normaliseData(kind: string, raw: unknown): Record<string, any> {
  const schema = SCHEMAS[kind];
  if (!schema) {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw new ApiError("validation_error", "data must be an object");
    if (JSON.stringify(raw).length > 20000) throw new ApiError("validation_error", "data is too large (20 KB max)");
    return raw as Record<string, any>;
  }
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ApiError("validation_error", `Invalid ${kind} data: ` + parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  const d: any = parsed.data;
  if (kind === "food") {
    // Totals: explicit top-level values win; otherwise sum the items.
    const totals: Record<string, number> = {};
    for (const k of NUTRIENTS) {
      if (d[k] !== undefined) totals[k] = d[k];
      else if (d.items?.some((i: any) => i[k] !== undefined)) totals[k] = round(d.items.reduce((s: number, i: any) => s + (i[k] ?? 0), 0));
    }
    const m: Record<string, number> = { ...(d.micros ?? {}) };
    if (!d.micros) for (const i of d.items ?? []) for (const [k, v] of Object.entries(i.micros ?? {})) m[k] = round((m[k] ?? 0) + (v as number), 2);
    d.totals = { ...totals, ...(Object.keys(m).length ? { micros: m } : {}) };
  }
  if (kind === "workout") {
    let volume = 0;
    for (const ex of d.exercises ?? []) {
      for (const s of ex.sets ?? []) {
        if (s.weight !== undefined) s.weight_kg = round(s.unit === "lb" ? s.weight * LB : s.weight, 2);
        if (s.weight_kg !== undefined && s.reps) volume += s.weight_kg * s.reps;
      }
    }
    d.volume_kg = round(volume);
    d.set_count = (d.exercises ?? []).reduce((n: number, e: any) => n + (e.sets?.length ?? 0), 0);
  }
  return d;
}

function defaultTitle(kind: string, d: any): string {
  switch (kind) {
    case "food":
      return d.items?.length ? d.items.map((i: any) => i.name).join(", ").slice(0, 200) : d.meal ? d.meal[0].toUpperCase() + d.meal.slice(1) : "Food";
    case "water":
      return "Water";
    case "workout":
      return d.exercises?.length ? d.exercises.map((e: any) => e.name).join(", ").slice(0, 200) : d.type ? `${d.type[0].toUpperCase()}${d.type.slice(1)} workout` : "Workout";
    case "habit":
      return `${d.habit}${d.done === false ? " (skipped)" : ""}`;
    case "metric":
      return `${d.name}: ${d.value}${d.unit ? ` ${d.unit}` : ""}`;
    default:
      return kind[0].toUpperCase() + kind.slice(1);
  }
}

// ---------------------------------------------------------------- settings

export interface LogSettings {
  timezone: string | null;
  targets: Partial<Record<(typeof NUTRIENTS)[number] | "water_ml" | "workouts_per_week" | "workout_minutes_per_week", number>>;
  agent_auto_approve: boolean;
}
const SETTINGS_KEY = "log_settings";

export async function getLogSettings(db: D1Database): Promise<LogSettings> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(SETTINGS_KEY).first<{ value: string }>();
  const s = parseJson<Partial<LogSettings>>(row?.value, {});
  return { timezone: s.timezone ?? null, targets: s.targets ?? {}, agent_auto_approve: !!s.agent_auto_approve };
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function updateLogSettings(ctx: Ctx, input: { timezone?: string | null; targets?: Record<string, number | null | undefined>; agent_auto_approve?: boolean }) {
  if (input.agent_auto_approve !== undefined && !isHuman(ctx.actor)) throw forbidden("Only a human can change whether agent log entries skip sign-off");
  if (input.timezone && !validTimeZone(input.timezone)) throw badRequest(`Unknown time zone '${input.timezone}'. Use an IANA name like 'America/New_York'.`);
  const cur = await getLogSettings(ctx.db);
  const targets = { ...cur.targets };
  for (const [k, v] of Object.entries(input.targets ?? {})) {
    if (v === undefined) continue;
    if (v === null) delete (targets as any)[k];
    else (targets as any)[k] = v;
  }
  const next: LogSettings = {
    timezone: input.timezone !== undefined ? input.timezone : cur.timezone,
    targets,
    agent_auto_approve: input.agent_auto_approve ?? cur.agent_auto_approve,
  };
  await ctx.db
    .prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(SETTINGS_KEY, JSON.stringify(next), nowIso())
    .run();
  return { ...next, effective_timezone: next.timezone ?? "UTC" };
}

/** YYYY-MM-DD of an instant in a time zone. */
export function localDate(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

function addDays(date: string, n: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- serialisation

export function logOut(r: any) {
  return {
    id: r.id as string,
    kind: r.kind as string,
    title: r.title as string,
    occurred_at: r.occurred_at as string,
    date: r.local_date as string,
    data: parseJson<Record<string, unknown>>(r.data, {}),
    notes: r.notes as string,
    tags: parseJson<string[]>(r.tags, []),
    card_id: (r.card_id as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    external_id: (r.external_id as string | null) ?? null,
    deleted: r.deleted_at != null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    created_by: { id: r.created_by_id, name: r.created_by_name, kind: r.created_by_kind },
    updated_by: { id: r.updated_by_id, name: r.updated_by_name, kind: r.updated_by_kind },
    version: r.version as number,
  };
}

async function getLogRow(ctx: Ctx, id: string) {
  const row = await ctx.db.prepare(`SELECT * FROM logs WHERE id = ?`).bind(id).first<any>();
  if (!row) throw notFound("Log entry", id);
  return row;
}

function normTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags ?? []) {
    const v = t.trim();
    if (v && !seen.has(v.toLowerCase())) seen.add(v.toLowerCase()), out.push(v);
  }
  return out.slice(0, 50);
}

/** Time zone for grouping into days; read once per request. */
export async function logTz(ctx: Ctx): Promise<string> {
  const c = ctx as Ctx & { _logTz?: string };
  if (!c._logTz) c._logTz = (await getLogSettings(ctx.db)).timezone ?? "UTC";
  return c._logTz;
}

function whenFor(tz: string, input: { occurred_at?: string; date?: string }): { occurred_at: string; local_date: string } {
  if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new ApiError("validation_error", "date must be YYYY-MM-DD");
  if (input.occurred_at) {
    const t = Date.parse(input.occurred_at);
    if (Number.isNaN(t)) throw new ApiError("validation_error", "occurred_at must be an ISO 8601 timestamp");
    const iso = new Date(t).toISOString();
    return { occurred_at: iso, local_date: input.date ?? localDate(iso, tz) };
  }
  if (input.date) return { occurred_at: `${input.date}T12:00:00.000Z`, local_date: input.date };
  const now = nowIso();
  return { occurred_at: now, local_date: localDate(now, tz) };
}

async function resolveWhen(ctx: Ctx, input: { occurred_at?: string; date?: string }): Promise<{ occurred_at: string; local_date: string }> {
  return whenFor(await logTz(ctx), input);
}

// ---------------------------------------------------------------- writes

export interface LogInput {
  kind: string;
  title?: string;
  occurred_at?: string;
  date?: string;
  data?: unknown;
  notes?: string;
  tags?: string[];
  card_id?: string | null;
  /** Where the entry came from (e.g. "apple_health", "csv", "habit"). With external_id, makes writes upserts. */
  source?: string;
  /** Stable id in the source system: re-sending the same (source, external_id) updates instead of duplicating. */
  external_id?: string;
  reason?: string;
}

export type LogStatus = "created" | "updated" | "unchanged" | "kept_deleted";
const DUP_WINDOW_MS = 10 * 60 * 1000;

interface Planned {
  index: number;
  ok: boolean;
  status?: LogStatus;
  entry?: ReturnType<typeof logOut>;
  error?: { code: string; message: string; duplicate_of?: ReturnType<typeof logOut> };
  stmts: D1PreparedStatement[];
}

/**
 * Plans inserts/updates for many entries with a handful of queries, so single writes and bulk
 * imports share one path and a whole import commits in one D1 batch (one transaction).
 *
 * Duplicate protection:
 * - (source, external_id) makes a write an upsert: same content → "unchanged", different → "updated".
 *   An entry the user deleted stays deleted ("kept_deleted"), so syncs never resurrect it.
 * - Without external_id, an entry of the same kind with identical data within ±10 minutes of an
 *   existing entry (or an earlier one in the same batch) is refused as a likely duplicate, e.g. two
 *   agents logging the same lunch. Pass allow_duplicate to log it anyway. Water is exempt, since
 *   repeated glasses are normal.
 */
async function planLogs(ctx: Ctx, inputs: LogInput[], opts: { allowDuplicate?: boolean } = {}): Promise<Planned[]> {
  const tz = await logTz(ctx);
  const now = nowIso();
  const cardIds = new Map<string, string | null>();
  for (const i of inputs) {
    if (i.card_id && !cardIds.has(i.card_id)) {
      try {
        cardIds.set(i.card_id, (await getCardRow(ctx, i.card_id)).id);
      } catch {
        cardIds.set(i.card_id, null);
      }
    }
  }

  type Prep = { index: number; kind: string; data: any; when: { occurred_at: string; local_date: string }; title: string; source: string | null; external_id: string | null; card_id: string | null; input: LogInput };
  const out: Planned[] = [];
  const preps: Prep[] = [];
  const seenExternal = new Set<string>();
  inputs.forEach((input, index) => {
    try {
      const kind = String(input.kind ?? "").trim().toLowerCase();
      if (!KIND_RE.test(kind)) throw new ApiError("validation_error", "kind must be lowercase letters, digits or _ (e.g. food, workout, sleep)");
      const data = normaliseData(kind, input.data);
      const when = whenFor(tz, input);
      const card_id = input.card_id ? cardIds.get(input.card_id) ?? null : null;
      if (input.card_id && !card_id) throw new ApiError("not_found", `Card '${input.card_id}' not found`);
      const external_id = input.external_id?.trim() ? input.external_id.trim().slice(0, 200) : null;
      const source = (input.source?.trim() || (external_id ? `actor:${ctx.actor.id}` : "")).slice(0, 64) || null;
      if (external_id) {
        const k = `${source}\u0000${external_id}`;
        if (seenExternal.has(k)) throw new ApiError("validation_error", `external_id '${external_id}' appears twice in this batch`);
        seenExternal.add(k);
      }
      preps.push({ index, kind, data, when, title: (input.title?.trim() || defaultTitle(kind, data)).slice(0, 300), source, external_id, card_id, input });
      out[index] = { index, ok: true, stmts: [] };
    } catch (e) {
      out[index] = { index, ok: false, error: e instanceof ApiError ? { code: e.code, message: e.message } : { code: "internal_error", message: "Unexpected error" }, stmts: [] };
    }
  });
  if (!preps.length) return out;

  // Existing rows for any (source, external_id) pairs, grouped by source, chunked under D1's 100-parameter cap.
  const existing = new Map<string, any>();
  const bySource = new Map<string, string[]>();
  for (const p of preps) if (p.external_id) bySource.set(p.source!, [...(bySource.get(p.source!) ?? []), p.external_id]);
  const lookups: D1PreparedStatement[] = [];
  for (const [src, ids] of bySource) {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      lookups.push(ctx.db.prepare(`SELECT * FROM logs WHERE source = ? AND external_id IN (${chunk.map(() => "?").join(",")})`).bind(src, ...chunk));
    }
  }
  // Candidates for near-duplicate detection: one range query around all entries without an external id.
  const loose = preps.filter((p) => !p.external_id && p.kind !== "water");
  if (loose.length && !opts.allowDuplicate) {
    const times = loose.map((p) => Date.parse(p.when.occurred_at));
    lookups.push(
      ctx.db
        .prepare(`SELECT * FROM logs WHERE deleted_at IS NULL AND kind != 'water' AND occurred_at BETWEEN ? AND ? LIMIT 2000`)
        .bind(new Date(Math.min(...times) - DUP_WINDOW_MS).toISOString(), new Date(Math.max(...times) + DUP_WINDOW_MS).toISOString()),
    );
  }
  const results = lookups.length ? await ctx.db.batch(lookups) : [];
  const nearRows: any[] = loose.length && !opts.allowDuplicate ? (results.pop()?.results as any[]) ?? [] : [];
  for (const r of results) for (const row of r.results as any[]) existing.set(`${row.source}\u0000${row.external_id}`, row);

  const recent: { kind: string; data: string; t: number; entry: any }[] = nearRows.map((r) => ({ kind: r.kind, data: r.data, t: Date.parse(r.occurred_at), entry: r }));
  for (const p of preps) {
    const dataJson = JSON.stringify(p.data);
    const slot = out[p.index];
    const ext = p.external_id ? existing.get(`${p.source}\u0000${p.external_id}`) : null;
    if (ext) {
      if (ext.deleted_at) {
        Object.assign(slot, { status: "kept_deleted", entry: logOut(ext) });
        continue;
      }
      const next = {
        ...ext,
        kind: p.kind,
        title: p.title,
        occurred_at: p.when.occurred_at,
        local_date: p.when.local_date,
        data: dataJson,
        notes: p.input.notes ?? ext.notes,
        tags: p.input.tags !== undefined ? JSON.stringify(normTags(p.input.tags)) : ext.tags,
        card_id: p.input.card_id !== undefined ? p.card_id : ext.card_id,
      };
      const same = ["kind", "title", "occurred_at", "local_date", "data", "notes", "tags", "card_id"].every((k) => (next as any)[k] === ext[k]);
      if (same) {
        Object.assign(slot, { status: "unchanged", entry: logOut(ext) });
        continue;
      }
      const updated = { ...next, updated_at: now, updated_by_id: ctx.actor.id, updated_by_name: ctx.actor.name, updated_by_kind: ctx.actor.kind, version: ext.version + 1 };
      slot.stmts.push(
        ctx.db
          .prepare(
            `UPDATE logs SET kind = ?, title = ?, occurred_at = ?, local_date = ?, data = ?, notes = ?, tags = ?, card_id = ?,
               updated_at = ?, updated_by_id = ?, updated_by_name = ?, updated_by_kind = ?, version = version + 1 WHERE id = ? AND version = ?`,
          )
          .bind(updated.kind, updated.title, updated.occurred_at, updated.local_date, updated.data, updated.notes, updated.tags, updated.card_id, now, ctx.actor.id, ctx.actor.name, ctx.actor.kind, ext.id, ext.version),
        eventStatement(ctx, { entityType: "log", entityId: ext.id, cardId: updated.card_id, action: "update", before: logOut(ext), after: logOut(updated), reason: p.input.reason ?? `Re-sent from ${p.source}` }, true).stmt,
      );
      Object.assign(slot, { status: "updated", entry: logOut(updated) });
      continue;
    }
    if (!p.external_id && p.kind !== "water" && !opts.allowDuplicate) {
      const t = Date.parse(p.when.occurred_at);
      const dup = recent.find((r) => r.kind === p.kind && r.data === dataJson && Math.abs(r.t - t) <= DUP_WINDOW_MS);
      if (dup) {
        const d = logOut(dup.entry);
        Object.assign(slot, {
          ok: false,
          error: {
            code: "conflict",
            message: `Looks like a duplicate of ${d.id} ("${d.title}", logged by ${d.created_by.name} at ${d.occurred_at}). Pass allow_duplicate: true to log it anyway.`,
            duplicate_of: d,
          },
        });
        continue;
      }
    }
    const row = {
      id: newId("log"),
      kind: p.kind,
      title: p.title,
      occurred_at: p.when.occurred_at,
      local_date: p.when.local_date,
      data: dataJson,
      notes: p.input.notes ?? "",
      tags: JSON.stringify(normTags(p.input.tags)),
      card_id: p.card_id,
      source: p.source,
      external_id: p.external_id,
      created_at: now,
      updated_at: now,
      created_by_id: ctx.actor.id,
      created_by_name: ctx.actor.name,
      created_by_kind: ctx.actor.kind,
      updated_by_id: ctx.actor.id,
      updated_by_name: ctx.actor.name,
      updated_by_kind: ctx.actor.kind,
      version: 1,
      deleted_at: null,
    };
    const keys = Object.keys(row);
    slot.stmts.push(
      ctx.db.prepare(`INSERT INTO logs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)),
      eventStatement(ctx, { entityType: "log", entityId: row.id, cardId: row.card_id, action: "create", after: logOut(row), reason: p.input.reason }).stmt,
    );
    Object.assign(slot, { status: "created", entry: logOut(row) });
    recent.push({ kind: p.kind, data: dataJson, t: Date.parse(p.when.occurred_at), entry: row });
  }
  return out;
}

/** Single entry: creates, or upserts by (source, external_id). Throws 409 on a likely duplicate. */
export async function createLog(ctx: Ctx, input: LogInput & { allow_duplicate?: boolean }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [plan] = await planLogs(ctx, [input], { allowDuplicate: input.allow_duplicate });
    if (!plan.ok) {
      const e = plan.error!;
      throw new ApiError(e.code as any, e.message, e.duplicate_of ? { duplicate_of: e.duplicate_of } : undefined);
    }
    try {
      if (plan.stmts.length) {
        const res = await ctx.db.batch(plan.stmts);
        if (plan.status === "updated" && res[0].meta.changes === 0) throw conflict("Log entry was modified concurrently; retry");
      }
      return { ...plan.entry!, status: plan.status! };
    } catch (err) {
      if (attempt === 0 && String(err).includes("UNIQUE")) continue; // concurrent first write of the same external id: retry as upsert
      throw err;
    }
  }
  throw conflict("Could not write log entry; retry");
}

export const MAX_LOG_BATCH = 200;

/**
 * Many entries in one call (imports, syncs, catch-up). Validated and planned together;
 * atomic (default) writes nothing if any entry fails, otherwise valid entries are written.
 * Either way all writes go in a single D1 batch, so they commit together.
 */
export interface LogDelete {
  source?: string;
  external_id: string;
}

/**
 * Bulk upserts plus deletions by (source, external_id), all in one transaction. Deletions are how
 * sync sources such as HealthKit report removed samples: soft-deleted like delete_log, never hard.
 */
export async function batchLog(
  ctx: Ctx,
  input: { entries: LogInput[]; deletes?: LogDelete[]; atomic?: boolean; allow_duplicate?: boolean; dry_run?: boolean; source?: string; reason?: string },
) {
  const deletes = input.deletes ?? [];
  if (input.entries.length + deletes.length > MAX_LOG_BATCH) throw badRequest(`At most ${MAX_LOG_BATCH} entries + deletes per call`);
  if (!input.entries.length && !deletes.length) throw badRequest("Pass at least one entry or delete");
  const entries = input.entries.map((e) => ({ ...e, source: e.source ?? input.source }));
  const plans = await planLogs(ctx, entries, { allowDuplicate: input.allow_duplicate });
  const delPlans = await planDeletes(ctx, deletes, input.source, entries, input.reason);
  const atomic = input.atomic !== false;
  const failed = plans.filter((p) => !p.ok).length + delPlans.filter((p) => !p.ok).length;
  const counts = { created: 0, updated: 0, unchanged: 0, kept_deleted: 0, deleted: 0, not_found: 0, already_deleted: 0, failed };
  const apply = !input.dry_run && !(atomic && failed);
  if (apply) {
    const stmts = [...plans.filter((p) => p.ok).flatMap((p) => p.stmts), ...delPlans.filter((p) => p.ok).flatMap((p) => p.stmts)];
    if (stmts.length) await ctx.db.batch(stmts);
  }
  for (const p of plans) if (p.ok) counts[p.status!]++;
  for (const p of delPlans) if (p.ok) counts[p.status]++;
  return {
    applied: apply,
    dry_run: !!input.dry_run,
    atomic,
    counts,
    results: plans.map((p) =>
      p.ok
        ? { index: p.index, ok: true, status: apply || p.status === "unchanged" || p.status === "kept_deleted" ? p.status : `would_be_${p.status}`, entry: p.entry }
        : { index: p.index, ok: false, error: p.error },
    ),
    delete_results: delPlans.map((p) =>
      p.ok
        ? { index: p.index, ok: true, status: apply || p.status !== "deleted" ? p.status : "would_be_deleted", source: p.source, external_id: p.external_id, entry: p.entry }
        : { index: p.index, ok: false, source: p.source, external_id: p.external_id, error: p.error },
    ),
  };
}

type DeletePlan =
  | { index: number; ok: true; status: "deleted" | "not_found" | "already_deleted"; source: string; external_id: string; entry: ReturnType<typeof logOut> | null; stmts: D1PreparedStatement[] }
  | { index: number; ok: false; source: string | null; external_id: string; error: { code: string; message: string }; stmts: [] };

async function planDeletes(ctx: Ctx, deletes: LogDelete[], defaultSource: string | undefined, entries: LogInput[], reason?: string): Promise<DeletePlan[]> {
  if (!deletes.length) return [];
  const upserted = new Set(entries.filter((e) => e.source && e.external_id).map((e) => `${e.source}\u0000${e.external_id}`));
  const wanted = deletes.map((d) => ({ source: d.source ?? defaultSource ?? null, external_id: d.external_id }));
  const keys = [...new Set(wanted.filter((w) => w.source).map((w) => `${w.source}\u0000${w.external_id}`))];
  const lookups: D1PreparedStatement[] = [];
  for (let i = 0; i < keys.length; i += 45) {
    const part = keys.slice(i, i + 45).map((k) => k.split("\u0000"));
    lookups.push(ctx.db.prepare(`SELECT * FROM logs WHERE ${part.map(() => "(source = ? AND external_id = ?)").join(" OR ")}`).bind(...part.flat()));
  }
  const found = new Map<string, any>();
  for (const r of lookups.length ? await ctx.db.batch(lookups) : []) for (const row of r.results as any[]) found.set(`${row.source}\u0000${row.external_id}`, row);
  const now = nowIso();
  const seen = new Set<string>();
  return wanted.map((w, index): DeletePlan => {
    const bad = (message: string): DeletePlan => ({ index, ok: false, source: w.source, external_id: w.external_id, error: { code: "validation_error", message }, stmts: [] });
    if (!w.source) return bad("source is required to delete by external_id (set it on the delete or at the top level)");
    const key = `${w.source}\u0000${w.external_id}`;
    if (upserted.has(key)) return bad("The same (source, external_id) is also in entries; send one or the other");
    if (seen.has(key)) return bad("Duplicate delete in this batch");
    seen.add(key);
    const row = found.get(key);
    const base = { index, ok: true as const, source: w.source, external_id: w.external_id };
    if (!row) return { ...base, status: "not_found", entry: null, stmts: [] };
    if (row.deleted_at) return { ...base, status: "already_deleted", entry: logOut(row), stmts: [] };
    const updated = { ...row, deleted_at: now, updated_at: now, updated_by_id: ctx.actor.id, updated_by_name: ctx.actor.name, updated_by_kind: ctx.actor.kind, version: row.version + 1 };
    return {
      ...base,
      status: "deleted",
      entry: logOut(updated),
      stmts: [
        ctx.db
          .prepare(`UPDATE logs SET deleted_at = ?, updated_at = ?, updated_by_id = ?, updated_by_name = ?, updated_by_kind = ?, version = version + 1 WHERE id = ? AND version = ?`)
          .bind(now, now, ctx.actor.id, ctx.actor.name, ctx.actor.kind, row.id, row.version),
        eventStatement(ctx, { entityType: "log", entityId: row.id, cardId: row.card_id, action: "delete", before: logOut(row), after: logOut(updated), reason: reason ?? `Removed in ${w.source}` }, true).stmt,
      ],
    };
  });
}

async function writeLog(ctx: Ctx, row: any, next: any, action: string, reason?: string | null, extra: { revertOf?: string; reviewable?: boolean } = {}) {
  const now = nowIso();
  const updated = { ...next, updated_at: now, updated_by_id: ctx.actor.id, updated_by_name: ctx.actor.name, updated_by_kind: ctx.actor.kind, version: row.version + 1 };
  const ev = eventStatement(
    ctx,
    { entityType: "log", entityId: row.id, cardId: updated.card_id, action, before: logOut(row), after: logOut(updated), reason, ...extra },
    true,
  );
  const res = await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE logs SET kind = ?, title = ?, occurred_at = ?, local_date = ?, data = ?, notes = ?, tags = ?, card_id = ?, deleted_at = ?,
           updated_at = ?, updated_by_id = ?, updated_by_name = ?, updated_by_kind = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      )
      .bind(
        updated.kind,
        updated.title,
        updated.occurred_at,
        updated.local_date,
        updated.data,
        updated.notes,
        updated.tags,
        updated.card_id,
        updated.deleted_at,
        now,
        ctx.actor.id,
        ctx.actor.name,
        ctx.actor.kind,
        row.id,
        row.version,
      ),
    ev.stmt,
  ]);
  if (res[0].meta.changes === 0) throw conflict("Log entry was modified concurrently; fetch it again and retry");
  return { entry: logOut(updated), eventId: ev.id };
}

export async function updateLog(
  ctx: Ctx,
  input: { log_id: string; title?: string; occurred_at?: string; date?: string; data?: unknown; notes?: string; tags?: string[]; card_id?: string | null; expected_version?: number; reason?: string },
) {
  const row = await getLogRow(ctx, input.log_id);
  if (row.deleted_at) throw conflict("Log entry is deleted; restore it first");
  if (input.expected_version !== undefined && input.expected_version !== row.version) {
    throw conflict(`Log entry was modified (version ${row.version}, expected ${input.expected_version})`, { current: logOut(row) });
  }
  const next = { ...row };
  if (input.data !== undefined) {
    const data = normaliseData(row.kind, input.data);
    next.data = JSON.stringify(data);
    if (input.title === undefined && row.title === defaultTitle(row.kind, parseJson(row.data, {}))) next.title = defaultTitle(row.kind, data);
  }
  if (input.title !== undefined) next.title = input.title.trim().slice(0, 300) || row.title;
  if (input.occurred_at !== undefined || input.date !== undefined) {
    const when = await resolveWhen(ctx, { occurred_at: input.occurred_at, date: input.date });
    next.occurred_at = when.occurred_at;
    next.local_date = when.local_date;
  }
  if (input.notes !== undefined) next.notes = input.notes;
  if (input.tags !== undefined) next.tags = JSON.stringify(normTags(input.tags));
  if (input.card_id !== undefined) next.card_id = input.card_id ? (await getCardRow(ctx, input.card_id)).id : null;
  return (await writeLog(ctx, row, next, "update", input.reason)).entry;
}

export async function deleteLog(ctx: Ctx, input: { log_id: string; restore?: boolean; reason?: string }) {
  const row = await getLogRow(ctx, input.log_id);
  if (input.restore) {
    if (!row.deleted_at) return logOut(row);
    return (await writeLog(ctx, row, { ...row, deleted_at: null }, "restore", input.reason)).entry;
  }
  if (row.deleted_at) return logOut(row);
  return (await writeLog(ctx, row, { ...row, deleted_at: nowIso() }, "delete", input.reason)).entry;
}

/** Used by revert_event: restore a log entry's before-state (or delete it if the event created it). */
export async function revertLogEvent(ctx: Ctx, e: any, before: any, after: any, force: boolean | undefined, opts: { reason: string; revertOf: string; reviewable: boolean }) {
  const row = await getLogRow(ctx, e.entity_id);
  if (!force && after && row.version !== after.version) {
    throw conflict(`Log entry ${row.id} changed after this event (now version ${row.version}). Pass force: true to overwrite.`);
  }
  const next =
    e.action === "create"
      ? { ...row, deleted_at: row.deleted_at ?? nowIso() }
      : {
          ...row,
          title: before.title,
          occurred_at: before.occurred_at,
          local_date: before.date,
          data: JSON.stringify(before.data ?? {}),
          notes: before.notes ?? "",
          tags: JSON.stringify(before.tags ?? []),
          card_id: before.card_id ?? null,
          deleted_at: before.deleted ? (row.deleted_at ?? nowIso()) : null,
        };
  return (await writeLog(ctx, row, next, "revert", opts.reason, { revertOf: opts.revertOf, reviewable: opts.reviewable })).eventId;
}

// ---------------------------------------------------------------- reads

export interface ListLogsInput {
  kind?: string | string[];
  date_from?: string;
  date_to?: string;
  q?: string;
  tags?: string[];
  card_id?: string;
  include_deleted?: boolean;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export async function listLogs(ctx: Ctx, input: ListLogsInput) {
  const where: string[] = [];
  const args: unknown[] = [];
  const kinds = (Array.isArray(input.kind) ? input.kind : input.kind ? [input.kind] : []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (kinds.length) where.push(`kind IN (${kinds.map(() => "?").join(",")})`), args.push(...kinds);
  if (input.date_from && input.date_to && input.date_from > input.date_to) throw badRequest("date_from must be on or before date_to");
  if (input.date_from) where.push(`local_date >= ?`), args.push(input.date_from);
  if (input.date_to) where.push(`local_date <= ?`), args.push(input.date_to);
  for (const t of (input.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 10)) {
    const like = `%${t.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where.push(`(title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\')`), args.push(like, like, like);
  }
  for (const t of normTags(input.tags)) where.push(`EXISTS (SELECT 1 FROM json_each(logs.tags) j WHERE lower(j.value) = lower(?))`), args.push(t);
  if (input.card_id) where.push(`card_id = ?`), args.push((await getCardRow(ctx, input.card_id)).id);
  if (!input.include_deleted) where.push(`deleted_at IS NULL`);
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
  const offset = Math.max(input.offset ?? 0, 0);
  const dir = input.order === "asc" ? "ASC" : "DESC";
  const w = where.length ? "WHERE " + where.join(" AND ") : "";
  const [rows, count] = await ctx.db.batch([
    ctx.db.prepare(`SELECT * FROM logs ${w} ORDER BY occurred_at ${dir}, id ${dir} LIMIT ? OFFSET ?`).bind(...args, limit + 1, offset),
    ctx.db.prepare(`SELECT COUNT(*) AS n FROM logs ${w}`).bind(...args),
  ]);
  const results = rows.results as any[];
  const has_more = results.length > limit;
  return { entries: results.slice(0, limit).map(logOut), total: (count.results[0] as any).n as number, has_more, next_offset: has_more ? offset + limit : null };
}

export async function getLog(ctx: Ctx, id: string) {
  return logOut(await getLogRow(ctx, id));
}

/**
 * Per-day roll-up across kinds: nutrition totals vs targets, water, workouts, habits, latest metrics.
 * Defaults to the last 7 days ending today (in the configured time zone).
 */
export async function getSummary(ctx: Ctx, input: { date?: string; date_from?: string; date_to?: string }) {
  const settings = await getLogSettings(ctx.db);
  const tz = settings.timezone ?? "UTC";
  const today = localDate(nowIso(), tz);
  const to = input.date ?? input.date_to ?? today;
  const from = input.date ?? input.date_from ?? addDays(to, -6);
  if (from > to) throw badRequest("date_from must be on or before date_to");
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (span > 366) throw badRequest("Summaries cover at most 366 days");
  const { results } = await ctx.db
    .prepare(`SELECT * FROM logs WHERE deleted_at IS NULL AND local_date BETWEEN ? AND ? ORDER BY occurred_at`)
    .bind(from, to)
    .all<any>();

  type Day = {
    date: string;
    nutrition: Record<string, number> & { micros?: Record<string, number> };
    food_entries: number;
    water_ml: number;
    workouts: { count: number; minutes: number; volume_kg: number; calories_burned: number; titles: string[] };
    habits: { habit: string; done: boolean; value?: number; unit?: string }[];
    metrics: { name: string; value: number; unit?: string }[];
    other: Record<string, number>;
    entries: number;
  };
  const days = new Map<string, Day>();
  for (let i = 0; i < span; i++) {
    const date = addDays(from, i);
    days.set(date, { date, nutrition: {}, food_entries: 0, water_ml: 0, workouts: { count: 0, minutes: 0, volume_kg: 0, calories_burned: 0, titles: [] }, habits: [], metrics: [], other: {}, entries: 0 });
  }
  const latestMetric = new Map<string, { value: number; unit?: string; date: string }>();
  for (const r of results) {
    const day = days.get(r.local_date);
    if (!day) continue;
    const d = parseJson<any>(r.data, {});
    day.entries++;
    if (r.kind === "food") {
      day.food_entries++;
      for (const [k, v] of Object.entries(d.totals ?? {})) {
        if (k === "micros") {
          day.nutrition.micros ??= {};
          for (const [mk, mv] of Object.entries(v as Record<string, number>)) day.nutrition.micros[mk] = round((day.nutrition.micros[mk] ?? 0) + mv, 2);
        } else day.nutrition[k] = round((day.nutrition[k] ?? 0) + (v as number));
      }
    } else if (r.kind === "water") day.water_ml += d.amount_ml ?? 0;
    else if (r.kind === "workout") {
      day.workouts.count++;
      day.workouts.minutes = round(day.workouts.minutes + (d.duration_min ?? 0));
      day.workouts.volume_kg = round(day.workouts.volume_kg + (d.volume_kg ?? 0));
      day.workouts.calories_burned = round(day.workouts.calories_burned + (d.calories_burned ?? 0));
      day.workouts.titles.push(r.title);
    } else if (r.kind === "habit") day.habits.push({ habit: d.habit, done: d.done !== false, value: d.value, unit: d.unit });
    else if (r.kind === "metric") {
      day.metrics.push({ name: d.name, value: d.value, unit: d.unit });
      latestMetric.set(d.name, { value: d.value, unit: d.unit, date: r.local_date });
    } else day.other[r.kind] = (day.other[r.kind] ?? 0) + 1;
  }

  const list = [...days.values()];
  const logged = list.filter((d) => d.food_entries > 0);
  const avg = (f: (d: Day) => number, of: Day[]) => (of.length ? round(of.reduce((s, d) => s + f(d), 0) / of.length) : null);
  const averages: Record<string, number | null> = {};
  for (const k of NUTRIENTS) averages[k] = avg((d) => d.nutrition[k] ?? 0, logged);
  averages.water_ml = avg((d) => d.water_ml, list);
  const totals = {
    workouts: list.reduce((s, d) => s + d.workouts.count, 0),
    workout_minutes: round(list.reduce((s, d) => s + d.workouts.minutes, 0)),
    volume_kg: round(list.reduce((s, d) => s + d.workouts.volume_kg, 0)),
    water_ml: list.reduce((s, d) => s + d.water_ml, 0),
    days_with_food_logged: logged.length,
  };
  const progress: Record<string, { target: number; value: number | null; pct: number | null }> = {};
  for (const [k, target] of Object.entries(settings.targets)) {
    if (target === undefined) continue;
    let value: number | null;
    if (k === "workouts_per_week") value = round((totals.workouts / span) * 7);
    else if (k === "workout_minutes_per_week") value = round((totals.workout_minutes / span) * 7);
    else if (span === 1) value = k === "water_ml" ? list[0].water_ml : (list[0].nutrition[k] ?? 0);
    else value = averages[k] ?? null;
    progress[k] = { target, value, pct: value === null || !target ? null : Math.round((value / target) * 100) };
  }
  return {
    timezone: tz,
    today,
    date_from: from,
    date_to: to,
    targets: settings.targets,
    progress,
    averages: { ...averages, basis: "nutrition averaged over days with food logged; water over all days" },
    totals,
    latest_metrics: Object.fromEntries(latestMetric),
    days: list,
  };
}

/** Sets over time for one exercise (case-insensitive name match), with best set and estimated 1RM (Epley). */
export async function exerciseHistory(ctx: Ctx, input: { exercise: string; limit?: number }) {
  const name = input.exercise.trim().toLowerCase();
  if (!name) throw badRequest("exercise is required");
  const { results } = await ctx.db
    .prepare(
      `SELECT l.* FROM logs l WHERE l.kind = 'workout' AND l.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM json_each(l.data, '$.exercises') e WHERE lower(json_extract(e.value, '$.name')) = ?)
       ORDER BY l.occurred_at DESC LIMIT ?`,
    )
    .bind(name, Math.min(Math.max(input.limit ?? 20, 1), 200))
    .all<any>();
  let pr: { weight_kg: number; reps: number; date: string } | null = null;
  let best1rm: { value: number; date: string } | null = null;
  const sessions = results.map((r) => {
    const d = parseJson<any>(r.data, {});
    const sets = (d.exercises ?? []).filter((e: any) => e.name.toLowerCase() === name).flatMap((e: any) => e.sets ?? []);
    let volume = 0;
    let top: any = null;
    let e1rm = 0;
    for (const s of sets) {
      if (s.weight_kg === undefined) continue;
      volume += s.weight_kg * (s.reps ?? 0);
      if (!top || s.weight_kg > top.weight_kg || (s.weight_kg === top.weight_kg && (s.reps ?? 0) > (top.reps ?? 0))) top = s;
      if (s.reps) e1rm = Math.max(e1rm, s.weight_kg * (1 + s.reps / 30));
    }
    if (top && (!pr || top.weight_kg > pr.weight_kg)) pr = { weight_kg: top.weight_kg, reps: top.reps ?? 0, date: r.local_date };
    if (e1rm && (!best1rm || e1rm > best1rm.value)) best1rm = { value: round(e1rm), date: r.local_date };
    return { log_id: r.id, date: r.local_date, sets, top_set: top, volume_kg: round(volume), est_1rm_kg: e1rm ? round(e1rm) : null };
  });
  return { exercise: input.exercise, sessions, heaviest_set: pr, best_est_1rm_kg: best1rm };
}

export const KIND_DESCRIPTIONS = {
  food: "food: {meal?, items?: [{name, quantity?, unit?, calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sodium_mg?, micros?}], or top-level totals}",
  water: "water: {amount_ml}",
  workout: "workout: {type?, duration_min?, calories_burned?, distance_km?, avg_hr?, exercises?: [{name, sets?: [{reps?, weight?, unit?: kg|lb, duration_s?, distance_m?, rpe?}]}]}",
  habit: "habit: {habit, done?, value?, unit?}",
  metric: "metric: {name, value, unit?} (e.g. body weight)",
};
