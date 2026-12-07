import { z } from "zod";
import type { Ctx } from "../context";
import { ApiError, badRequest, notFound } from "../lib/errors";
import { nowIso, parseJson } from "../lib/util";
import { createLog, foodData, foodItem, NUTRIENTS, workoutData, type LogInput } from "./logs";
import { getRecordRow, insertRecord, writeRecord, type RecordSpec } from "./records";

/**
 * Library (#64): shared saved foods, meals and workout templates, so every agent logs
 * "usual breakfast" or "Push day A" by name with the same numbers.
 *   food    one item, nutrients per serving
 *   meal    several items (a usual breakfast, a recipe)
 *   workout a workout template (type, duration, exercises and sets)
 */
export const LIBRARY_KINDS = ["food", "meal", "workout"] as const;
type LibKind = (typeof LIBRARY_KINDS)[number];

export function libraryOut(r: any) {
  return {
    id: r.id as string,
    kind: r.kind as LibKind,
    name: r.name as string,
    aliases: parseJson<string[]>(r.aliases, []),
    data: parseJson<Record<string, any>>(r.data, {}),
    notes: r.notes as string,
    use_count: r.use_count as number,
    last_used_at: (r.last_used_at as string | null) ?? null,
    archived: r.archived_at != null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    created_by: { id: r.created_by_id, name: r.created_by_name, kind: r.created_by_kind },
    version: r.version as number,
  };
}

export const librarySpec: RecordSpec<ReturnType<typeof libraryOut>> = {
  table: "library",
  entity: "library",
  prefix: "lib",
  fields: ["kind", "name", "aliases", "data", "notes"],
  out: libraryOut,
};

function validate(kind: LibKind, data: unknown) {
  const schema: z.ZodType = kind === "food" ? foodItem.omit({ name: true }).extend({ name: z.string().optional() }) : kind === "meal" ? foodData : workoutData;
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new ApiError("validation_error", `Invalid ${kind} data: ` + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  const d: any = r.data;
  if (kind === "meal" && !d.items?.length) throw new ApiError("validation_error", "A meal needs at least one item");
  return d;
}

const normAliases = (a?: string[]) => [...new Set((a ?? []).map((x) => x.trim()).filter(Boolean))].slice(0, 20);

async function findByName(ctx: Ctx, name: string, kind?: string) {
  const n = name.trim().toLowerCase();
  const { results } = await ctx.db
    .prepare(
      `SELECT * FROM library WHERE archived_at IS NULL ${kind ? "AND kind = ?" : ""}
       AND (lower(name) = ? OR EXISTS (SELECT 1 FROM json_each(library.aliases) a WHERE lower(a.value) = ?))`,
    )
    .bind(...(kind ? [kind, n, n] : [n, n]))
    .all<any>();
  return results;
}

export async function resolveLibraryItem(ctx: Ctx, ref: { item_id?: string; name?: string; kind?: string }) {
  if (ref.item_id) {
    const row = await getRecordRow(ctx, librarySpec, ref.item_id);
    if (row.archived_at) throw badRequest("That library item is archived");
    return row;
  }
  if (!ref.name) throw badRequest("Give item_id or name");
  const hits = await findByName(ctx, ref.name, ref.kind);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new ApiError("conflict", `"${ref.name}" matches ${hits.length} items; pass kind or item_id`, { matches: hits.map(libraryOut) });
  const like = `%${ref.name.trim().replace(/[\\%_]/g, (m) => "\\" + m)}%`;
  const { results } = await ctx.db.prepare(`SELECT * FROM library WHERE archived_at IS NULL AND name LIKE ? ESCAPE '\\' ORDER BY use_count DESC LIMIT 5`).bind(like).all<any>();
  throw new ApiError("not_found", `No saved item named "${ref.name}"`, { suggestions: results.map((r) => r.name) });
}

export async function listLibrary(ctx: Ctx, input: { kind?: string; q?: string; include_archived?: boolean }) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.kind) where.push(`kind = ?`), args.push(input.kind);
  if (!input.include_archived) where.push(`archived_at IS NULL`);
  if (input.q) {
    const like = `%${input.q.trim().replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where.push(`(name LIKE ? ESCAPE '\\' OR aliases LIKE ? ESCAPE '\\')`), args.push(like, like);
  }
  const [items, recent] = await ctx.db.batch([
    ctx.db.prepare(`SELECT * FROM library ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY use_count DESC, last_used_at DESC, name LIMIT 500`).bind(...args),
    // Recently logged foods/workouts that aren't saved yet: one click (save_to_library from_log_id) away.
    ctx.db.prepare(
      `SELECT l.id, l.kind, l.title, l.occurred_at FROM logs l
       WHERE l.deleted_at IS NULL AND l.kind IN ('food', 'workout') AND l.occurred_at >= ?
         AND NOT EXISTS (SELECT 1 FROM library b WHERE b.archived_at IS NULL AND lower(b.name) = lower(l.title))
       ORDER BY l.occurred_at DESC LIMIT 20`,
    ).bind(new Date(Date.now() - 30 * 86400000).toISOString()),
  ]);
  const seen = new Set<string>();
  return {
    items: (items.results as any[]).map(libraryOut),
    recent_unsaved: (recent.results as any[]).filter((r) => !seen.has(r.title.toLowerCase()) && seen.add(r.title.toLowerCase())).map((r) => ({ log_id: r.id, kind: r.kind, title: r.title, occurred_at: r.occurred_at })),
  };
}

export async function saveToLibrary(ctx: Ctx, input: { kind?: LibKind; name: string; data?: unknown; from_log_id?: string; aliases?: string[]; notes?: string; reason?: string }) {
  let kind = input.kind;
  let data = input.data;
  if (input.from_log_id) {
    const log = await ctx.db.prepare(`SELECT * FROM logs WHERE id = ?`).bind(input.from_log_id).first<any>();
    if (!log) throw notFound("Log entry", input.from_log_id);
    const d = parseJson<any>(log.data, {});
    if (log.kind === "food") {
      const items = (d.items ?? []).map(({ ...i }: any) => i);
      if (items.length === 1 && kind !== "meal") (kind = "food"), (data = { ...items[0], name: undefined });
      else (kind = "meal"), (data = { meal: d.meal, items: items.length ? items : [{ name: log.title, ...Object.fromEntries(NUTRIENTS.filter((k) => d.totals?.[k] !== undefined).map((k) => [k, d.totals[k]])) }] });
    } else if (log.kind === "workout") {
      const { volume_kg, set_count, ...tpl } = d;
      for (const ex of tpl.exercises ?? []) for (const s of ex.sets ?? []) delete s.weight_kg;
      (kind = "workout"), (data = tpl);
    } else throw badRequest("Only food and workout entries can be saved to the library");
  }
  if (!kind) throw badRequest("kind is required (food, meal or workout)");
  const name = input.name.trim();
  if (!name) throw badRequest("name is required");
  if ((await findByName(ctx, name, kind)).length) throw new ApiError("conflict", `A ${kind} named "${name}" already exists; update it instead`);
  const clean = validate(kind, data);
  return insertRecord(ctx, librarySpec, { kind, name, aliases: JSON.stringify(normAliases(input.aliases)), data: JSON.stringify(clean), notes: input.notes ?? "", use_count: 0, last_used_at: null }, input.reason);
}

export async function updateLibraryItem(ctx: Ctx, input: { item_id: string; name?: string; data?: unknown; aliases?: string[]; notes?: string; archived?: boolean; reason?: string }) {
  const row = await getRecordRow(ctx, librarySpec, input.item_id);
  const next = { ...row };
  if (input.name !== undefined) {
    const n = input.name.trim();
    if (!n) throw badRequest("name cannot be empty");
    if (n.toLowerCase() !== row.name.toLowerCase() && (await findByName(ctx, n, row.kind)).length) throw new ApiError("conflict", `A ${row.kind} named "${n}" already exists`);
    next.name = n;
  }
  if (input.data !== undefined) next.data = JSON.stringify(validate(row.kind, input.data));
  if (input.aliases !== undefined) next.aliases = JSON.stringify(normAliases(input.aliases));
  if (input.notes !== undefined) next.notes = input.notes;
  let action = "update";
  if (input.archived === true && !row.archived_at) (next.archived_at = nowIso()), (action = "archive");
  if (input.archived === false && row.archived_at) (next.archived_at = null), (action = "restore");
  return (await writeRecord(ctx, librarySpec, row, next, action, input.reason)).record;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
function scaleItem(item: any, k: number) {
  const out: any = { ...item };
  for (const n of [...NUTRIENTS, "quantity"]) if (typeof out[n] === "number") out[n] = r1(out[n] * k);
  if (out.micros) out.micros = Object.fromEntries(Object.entries(out.micros).map(([m, v]) => [m, Math.round((v as number) * k * 100) / 100]));
  return out;
}

/** Log a saved item by name or id. Servings scale nutrients; meal can override the saved meal type. */
export async function logSaved(
  ctx: Ctx,
  input: { item_id?: string; name?: string; kind?: LibKind; servings?: number; meal?: string; duration_min?: number } & Omit<LogInput, "kind" | "data"> & { allow_duplicate?: boolean },
) {
  const row = await resolveLibraryItem(ctx, input);
  const item = libraryOut(row);
  const k = input.servings ?? 1;
  let log: LogInput & { allow_duplicate?: boolean };
  const common = { occurred_at: input.occurred_at, date: input.date, notes: input.notes, tags: input.tags, card_id: input.card_id, source: input.source, external_id: input.external_id, allow_duplicate: input.allow_duplicate, reason: input.reason ?? `Logged saved ${item.kind} "${item.name}"` };
  if (item.kind === "food") {
    log = { kind: "food", title: k === 1 ? item.name : `${item.name} ×${k}`, data: { meal: input.meal, items: [scaleItem({ ...item.data, name: item.name }, k)] }, ...common };
  } else if (item.kind === "meal") {
    log = { kind: "food", title: k === 1 ? item.name : `${item.name} ×${k}`, data: { meal: input.meal ?? item.data.meal, items: item.data.items.map((i: any) => scaleItem(i, k)) }, ...common };
  } else {
    log = { kind: "workout", title: item.name, data: { ...item.data, ...(input.duration_min !== undefined ? { duration_min: input.duration_min } : {}) }, ...common };
  }
  const entry = await createLog(ctx, log);
  if (entry.status === "created") {
    ctx.waitUntil(ctx.db.prepare(`UPDATE library SET use_count = use_count + 1, last_used_at = ? WHERE id = ?`).bind(nowIso(), item.id).run());
  }
  return { ...entry, library_item: { id: item.id, name: item.name, kind: item.kind } };
}
