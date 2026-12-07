import type { Ctx } from "../context";
import { ApiError, badRequest } from "../lib/errors";
import { nowIso, parseJson } from "../lib/util";
import { getCardRow, writeCard } from "./cards";
import { cardOut } from "./serialize";

/**
 * Card search shared by list_cards (full cards) and search_cards (compact summaries).
 *
 * Semantics (documented in the API):
 * - `q`: whitespace-separated terms; every term must appear (case-insensitive) in the title or
 *   description. A term like `#42` or `42` also matches that card number.
 * - `labels`: with `label_mode: "all"` (default) a card must carry every label; with "any", at least one.
 *   The legacy single `label` is always required (ANDed with the `labels` predicate). Values are
 *   trimmed and de-duplicated case-insensitively; an empty `labels` array is treated as omitted.
 *   Label matching is case-insensitive.
 * - `due_after` / `due_before`: inclusive, YYYY-MM-DD. Either implies the card has a due date.
 * - `status`: one or more column names (case-insensitive, OR within the list), e.g. ["Doing", "Review"].
 *   Every name must match an existing column (on `board_id` if given), otherwise 422.
 * - Sorting: `sort_by` + `sort_direction`, or the legacy `sort`. Cards without a due date always sort
 *   last. Ties break on card number, so pagination is stable.
 * - All filters combine with AND.
 */
export interface CardFilters {
  q?: string;
  board_id?: string;
  column_id?: string;
  status?: string | string[];
  /** Explicit column categories; "uncategorized" matches columns without one. */
  status_category?: string | string[];
  label?: string;
  labels?: string[];
  label_mode?: "any" | "all";
  assignee?: string;
  priority?: string;
  archived?: "false" | "true" | "all";
  completed?: boolean;
  needs_review?: boolean;
  due_before?: string;
  due_after?: string;
  updated_since?: string;
  sort?: "updated" | "created" | "due" | "position" | "number";
  sort_by?: "created_at" | "updated_at" | "due_date" | "position" | "number";
  sort_direction?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

function escapeLike(s: string) {
  return `%${s.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
}

/** Trim, drop empties, de-duplicate case-insensitively (first spelling wins). */
function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = v.trim();
    if (t && !seen.has(t.toLowerCase())) seen.add(t.toLowerCase()), out.push(t);
  }
  return out;
}

/** Rejects status names that match no column, instead of silently returning nothing. */
async function validateStatuses(ctx: Ctx, f: CardFilters) {
  const statuses = dedupe(Array.isArray(f.status) ? f.status : f.status ? [f.status] : []);
  if (!statuses.length) return;
  const args: unknown[] = [...statuses.map((s) => s.toLowerCase())];
  let sql = `SELECT DISTINCT lower(name) AS n FROM columns WHERE lower(name) IN (${statuses.map(() => "?").join(", ")})`;
  if (f.board_id) (sql += ` AND board_id = ?`), args.push(f.board_id);
  const { results } = await ctx.db.prepare(sql).bind(...args).all<{ n: string }>();
  const known = new Set(results.map((r) => r.n));
  const unknown = statuses.filter((s) => !known.has(s.toLowerCase()));
  if (unknown.length) {
    const scope = f.board_id ? "on this board" : "on any board";
    throw new ApiError("validation_error", `Unknown status ${unknown.map((u) => `'${u}'`).join(", ")}: no column with that name ${scope}`, {
      unknown_statuses: unknown,
    });
  }
}

function buildWhere(f: CardFilters): { sql: string; args: unknown[] } {
  const where: string[] = [];
  const args: unknown[] = [];
  const terms = (f.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 10);
  for (const t of terms) {
    const num = /^#?(\d+)$/.exec(t);
    if (num) {
      where.push(`(c.number = ? OR c.title LIKE ? ESCAPE '\\' OR c.description LIKE ? ESCAPE '\\')`);
      args.push(Number(num[1]), escapeLike(t), escapeLike(t));
    } else {
      where.push(`(c.title LIKE ? ESCAPE '\\' OR c.description LIKE ? ESCAPE '\\')`);
      args.push(escapeLike(t), escapeLike(t));
    }
  }
  if (f.board_id) where.push(`c.board_id = ?`), args.push(f.board_id);
  if (f.column_id) where.push(`c.column_id = ?`), args.push(f.column_id);
  const statuses = dedupe(Array.isArray(f.status) ? f.status : f.status ? [f.status] : []);
  if (statuses.length) {
    where.push(`lower(col.name) IN (${statuses.map(() => "lower(?)").join(", ")})`);
    args.push(...statuses);
  }
  const cats = [...new Set(Array.isArray(f.status_category) ? f.status_category : f.status_category ? [f.status_category] : [])];
  if (cats.length) {
    const named = cats.filter((c) => c !== "uncategorized");
    const parts: string[] = [];
    if (named.length) parts.push(`col.category IN (${named.map(() => "?").join(", ")})`), args.push(...named);
    if (cats.includes("uncategorized")) parts.push(`col.category IS NULL`);
    where.push(`(${parts.join(" OR ")})`);
  }
  const has = `EXISTS (SELECT 1 FROM json_each(c.labels) j WHERE lower(j.value) = lower(?))`;
  const label = f.label?.trim();
  if (label) where.push(has), args.push(label);
  const labels = dedupe(f.labels ?? []);
  if (labels.length) {
    const parts = labels.map(() => has);
    where.push(f.label_mode === "any" ? `(${parts.join(" OR ")})` : parts.join(" AND "));
    args.push(...labels);
  }
  if (f.assignee) where.push(`lower(c.assignee) = lower(?)`), args.push(f.assignee);
  if (f.priority) where.push(`c.priority = ?`), args.push(f.priority);
  const archived = f.archived ?? "false";
  if (archived === "false") where.push(`c.archived_at IS NULL`);
  if (archived === "true") where.push(`c.archived_at IS NOT NULL`);
  if (f.completed === true) where.push(`c.completed_at IS NOT NULL`);
  if (f.completed === false) where.push(`c.completed_at IS NULL`);
  if (f.needs_review === true) where.push(`EXISTS (SELECT 1 FROM events e WHERE e.card_id = c.id AND e.review_status = 'pending')`);
  if (f.needs_review === false) where.push(`NOT EXISTS (SELECT 1 FROM events e WHERE e.card_id = c.id AND e.review_status = 'pending')`);
  if (f.due_after && f.due_before && f.due_after > f.due_before) throw badRequest("due_after must be on or before due_before");
  if (f.due_after) where.push(`c.due_on IS NOT NULL AND c.due_on >= ?`), args.push(f.due_after);
  if (f.due_before) where.push(`c.due_on IS NOT NULL AND c.due_on <= ?`), args.push(f.due_before);
  if (f.updated_since) where.push(`c.updated_at >= ?`), args.push(f.updated_since);
  return { sql: where.length ? "WHERE " + where.join(" AND ") : "", args };
}

const LEGACY_SORT = {
  updated: ["updated_at", "desc"],
  created: ["created_at", "desc"],
  due: ["due_date", "asc"],
  position: ["position", "asc"],
  number: ["number", "asc"],
} as const;

/** ORDER BY with a deterministic tie-breaker (card number) so pages never overlap or skip. */
function orderBy(f: CardFilters): string {
  const [by, defDir] = f.sort_by ? [f.sort_by, f.sort_by === "updated_at" || f.sort_by === "created_at" ? "desc" : "asc"] : LEGACY_SORT[f.sort ?? "updated"];
  const dir = (f.sort_direction ?? defDir) === "desc" ? "DESC" : "ASC";
  switch (by) {
    case "created_at":
      return `c.created_at ${dir}, c.number ${dir}`;
    case "updated_at":
      return `c.updated_at ${dir}, c.number ${dir}`;
    case "due_date":
      return `c.due_on IS NULL, c.due_on ${dir}, c.number ASC`;
    case "position":
      // Board order, then column order, then position within the column.
      return `b.position ${dir}, col.position ${dir}, c.position ${dir}, c.number ASC`;
    default:
      return `c.number ${dir}`;
  }
}

async function query(ctx: Ctx, f: CardFilters, defaultLimit: number) {
  await validateStatuses(ctx, f);
  const { sql, args } = buildWhere(f);
  const limit = Math.min(Math.max(f.limit ?? defaultLimit, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const from = `FROM cards c JOIN columns col ON col.id = c.column_id JOIN boards b ON b.id = c.board_id ${sql}`;
  const [rows, count] = await ctx.db.batch([
    ctx.db
      .prepare(
        `SELECT c.*, col.name AS column_name, col.category AS column_category, b.name AS board_name,
          (SELECT COUNT(*) FROM events e WHERE e.card_id = c.id AND e.review_status = 'pending') AS pending_reviews
         ${from} ORDER BY ${orderBy(f)} LIMIT ? OFFSET ?`,
      )
      .bind(...args, limit + 1, offset),
    ctx.db.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...args),
  ]);
  const results = rows.results as any[];
  const has_more = results.length > limit;
  return {
    rows: results.slice(0, limit),
    total: (count.results[0] as any).n as number,
    has_more,
    next_offset: has_more ? offset + limit : null,
  };
}

export async function listCards(ctx: Ctx, f: CardFilters) {
  const r = await query(ctx, f, 50);
  return {
    cards: r.rows.map((row) => ({ ...cardOut(row), column_name: row.column_name as string, board_name: row.board_name as string })),
    total: r.total,
    has_more: r.has_more,
    next_offset: r.next_offset,
  };
}

export async function searchCards(ctx: Ctx, f: CardFilters & { detail?: "summary" | "full" }): Promise<any> {
  const hint = await lifeLogHint(ctx, f);
  if (f.detail === "full") return { ...(await listCards(ctx, { ...f, limit: f.limit ?? 25 })), ...(hint ? { also: hint } : {}) };
  const r = await query(ctx, f, 25);
  const colors = await labelColorOverrides(ctx);
  return {
    cards: r.rows.map((row) => {
      const labels = parseJson<string[]>(row.labels, []);
      return {
        id: row.id as string,
        ref: `#${row.number}`,
        title: row.title as string,
        board_id: row.board_id as string,
        board_name: row.board_name as string,
        column_id: row.column_id as string,
        status: row.column_name as string,
        status_category: (row.column_category as string | null) ?? null,
        labels: labels.map((l) => ({ name: l, ...labelColor(l, colors) })),
        priority: row.priority as string,
        assignee: (row.assignee as string | null) ?? null,
        due_on: (row.due_on as string | null) ?? null,
        completed: row.completed_at != null,
        archived: row.archived_at != null,
        pending_reviews: row.pending_reviews as number,
        updated_at: row.updated_at as string,
      };
    }),
    total: r.total,
    has_more: r.has_more,
    next_offset: r.next_offset,
    ...(hint ? { also: hint } : {}),
  };
}

// ---------------------------------------------------------------- labels

const LABEL_COLORS_KEY = "label_colors";

/** Custom hues set with update_label, keyed by lower-cased label name. */
async function labelColorOverrides(ctx: Ctx): Promise<Record<string, number>> {
  const row = await ctx.db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(LABEL_COLORS_KEY).first<{ value: string }>();
  return parseJson<Record<string, number>>(row?.value, {});
}

function hslHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return "#" + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/**
 * Deterministic display colour for a label (stable across clients), unless overridden.
 * `color`/`text_color` are a light pair (≥ 7:1 contrast); `dark_color`/`dark_text_color` suit dark themes.
 */
export function labelColor(name: string, overrides: Record<string, number> = {}) {
  const key = name.trim().toLowerCase();
  let hue = overrides[key];
  if (hue === undefined) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    hue = (h >>> 0) % 360;
  }
  return {
    hue,
    color: hslHex(hue, 70, 91),
    text_color: hslHex(hue, 65, 24),
    dark_color: hslHex(hue, 35, 24),
    dark_text_color: hslHex(hue, 80, 85),
    custom: overrides[key] !== undefined,
  };
}

export async function listLabels(ctx: Ctx, input: { board_id?: string; include_archived?: boolean }) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.board_id) where.push(`c.board_id = ?`), args.push(input.board_id);
  if (!input.include_archived) where.push(`c.archived_at IS NULL`);
  const { results } = await ctx.db
    .prepare(
      `SELECT j.value AS name, COUNT(*) AS n FROM cards c, json_each(c.labels) j ${where.length ? "WHERE " + where.join(" AND ") : ""}
       GROUP BY lower(j.value) ORDER BY n DESC, lower(j.value)`,
    )
    .bind(...args)
    .all<{ name: string; n: number }>();
  const overrides = await labelColorOverrides(ctx);
  return { labels: results.map((r) => ({ name: r.name, count: r.n, ...labelColor(r.name, overrides) })) };
}

/**
 * Rename (or merge) a label on every card that has it, and/or set its display hue.
 * Each affected card gets its own history event, so the change is reviewable and revertible.
 */
export async function updateLabel(ctx: Ctx, input: { name: string; rename_to?: string; hue?: number | null; board_id?: string; reason?: string }) {
  const name = input.name.trim();
  if (!name) throw badRequest("name is required");
  const out: { name: string; cards_updated: number; hue?: number | null } = { name: input.rename_to?.trim() || name, cards_updated: 0 };

  if (input.rename_to !== undefined) {
    const target = input.rename_to.trim();
    if (!target) throw badRequest("rename_to cannot be empty");
    const where = [`EXISTS (SELECT 1 FROM json_each(labels) j WHERE lower(j.value) = lower(?))`];
    const args: unknown[] = [name];
    if (input.board_id) where.push(`board_id = ?`), args.push(input.board_id);
    const { results } = await ctx.db.prepare(`SELECT * FROM cards WHERE ${where.join(" AND ")} LIMIT 500`).bind(...args).all<any>();
    for (const row of results) {
      const labels = parseJson<string[]>(row.labels, []);
      const seen = new Set<string>();
      const next: string[] = [];
      for (const l of labels.map((l) => (l.toLowerCase() === name.toLowerCase() ? target : l))) {
        if (!seen.has(l.toLowerCase())) seen.add(l.toLowerCase()), next.push(l);
      }
      if (JSON.stringify(next) === JSON.stringify(labels)) continue;
      const fresh = await getCardRow(ctx, row.id);
      await writeCard(ctx, fresh, { ...fresh, labels: JSON.stringify(next) }, { action: "update", reason: input.reason ?? `Renamed label "${name}" to "${target}"` });
      out.cards_updated++;
    }
  }

  if (input.hue !== undefined) {
    const overrides = await labelColorOverrides(ctx);
    const key = out.name.toLowerCase();
    if (input.hue === null) delete overrides[key];
    else overrides[key] = ((Math.round(input.hue) % 360) + 360) % 360;
    await ctx.db
      .prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(LABEL_COLORS_KEY, JSON.stringify(overrides), nowIso())
      .run();
    out.hue = input.hue;
  }
  return { ...out, ...labelColor(out.name, await labelColorOverrides(ctx)) };
}

// ---------------------------------------------------------------- search everything (#69)

/** Words people (and agents) use for a kind of life-log entry, so "nutrition" finds a snack titled "Banana". */
const KIND_WORDS: Record<string, string[]> = {
  food: ["food", "foods", "nutrition", "nutritional", "meal", "meals", "eat", "ate", "eating", "calorie", "calories", "kcal", "macro", "macros", "protein", "carbs", "carb", "fat", "snack", "snacks", "breakfast", "lunch", "dinner", "diet"],
  water: ["water", "hydration", "hydrate", "drink", "drinks", "fluid", "fluids"],
  workout: ["workout", "workouts", "exercise", "exercises", "gym", "training", "lift", "lifting", "run", "running", "cardio", "sets", "reps"],
  habit: ["habit", "habits", "streak", "streaks"],
  metric: ["metric", "metrics", "weight", "weigh", "body"],
  journal: ["journal", "diary", "note", "notes", "mood"],
};
const kindsFor = (term: string) => Object.entries(KIND_WORDS).filter(([, words]) => words.includes(term.toLowerCase())).map(([k]) => k);
const likeOf = (t: string) => `%${t.replace(/[\\%_]/g, (m) => "\\" + m)}%`;

/** Life-log entries matching text terms: title, notes, data (item names, meal) or a kind word. */
async function searchLogs(ctx: Ctx, input: { q?: string; date_from?: string; date_to?: string; kind?: string[]; limit?: number }) {
  const where = [`deleted_at IS NULL`];
  const args: unknown[] = [];
  for (const t of (input.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 10)) {
    const kinds = kindsFor(t);
    const parts = [`title LIKE ? ESCAPE '\\'`, `notes LIKE ? ESCAPE '\\'`, `data LIKE ? ESCAPE '\\'`, `kind = lower(?)`];
    args.push(likeOf(t), likeOf(t), likeOf(t), t);
    if (kinds.length) parts.push(`kind IN (${kinds.map(() => "?").join(",")})`), args.push(...kinds);
    where.push(`(${parts.join(" OR ")})`);
  }
  if (input.kind?.length) where.push(`kind IN (${input.kind.map(() => "?").join(",")})`), args.push(...input.kind);
  if (input.date_from) where.push(`local_date >= ?`), args.push(input.date_from);
  if (input.date_to) where.push(`local_date <= ?`), args.push(input.date_to);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const w = where.join(" AND ");
  const [rows, count] = await ctx.db.batch([
    ctx.db.prepare(`SELECT * FROM logs WHERE ${w} ORDER BY occurred_at DESC LIMIT ?`).bind(...args, limit),
    ctx.db.prepare(`SELECT COUNT(*) AS n FROM logs WHERE ${w}`).bind(...args),
  ]);
  return {
    total: (count.results[0] as any).n as number,
    items: (rows.results as any[]).map((r) => {
      const d = parseJson<any>(r.data, {});
      const t = d.totals ?? {};
      return {
        id: r.id as string,
        kind: r.kind as string,
        date: r.local_date as string,
        occurred_at: r.occurred_at as string,
        title: r.title as string,
        by: r.created_by_name as string,
        ...(r.kind === "food"
          ? { meal: d.meal ?? null, items: (d.items ?? []).map((i: any) => i.name), calories: t.calories ?? null, protein_g: t.protein_g ?? null, carbs_g: t.carbs_g ?? null, fat_g: t.fat_g ?? null }
          : r.kind === "water"
            ? { amount_ml: d.amount_ml }
            : r.kind === "workout"
              ? { duration_min: d.duration_min ?? null, exercises: (d.exercises ?? []).map((e: any) => e.name), volume_kg: d.volume_kg ?? null }
              : r.kind === "metric" || r.kind === "habit"
                ? { name: d.name ?? d.habit, value: d.value ?? null, unit: d.unit ?? null, ...(r.kind === "habit" ? { done: d.done !== false } : {}) }
                : {}),
      };
    }),
  };
}

/**
 * One search across everything Relay stores: cards, life-log entries (food, water, workouts,
 * habits check-ins, metrics, journal, custom kinds), saved library items and habits.
 */
export async function searchEverything(ctx: Ctx, input: { q?: string; date_from?: string; date_to?: string; types?: string[]; limit?: number }) {
  const types = new Set(input.types?.length ? input.types : ["cards", "logs", "library", "habits"]);
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
  if (!input.q?.trim() && !input.date_from && !input.date_to) throw badRequest("Give q, or a date range");
  if (input.date_from && input.date_to && input.date_from > input.date_to) throw badRequest("date_from must be on or before date_to");
  const out: Record<string, unknown> = { query: input.q ?? null, date_from: input.date_from ?? null, date_to: input.date_to ?? null };
  if (types.has("logs")) out.logs = await searchLogs(ctx, { q: input.q, date_from: input.date_from, date_to: input.date_to, limit });
  if (types.has("cards") && input.q?.trim()) {
    const r = await searchCards(ctx, { q: input.q, archived: "all", limit, sort_by: "updated_at" });
    out.cards = { total: r.total, items: r.cards };
  }
  const terms = (input.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 10);
  if (types.has("library") && terms.length) {
    const { results } = await ctx.db
      .prepare(`SELECT id, kind, name, aliases FROM library WHERE archived_at IS NULL AND ${terms.map(() => `(name LIKE ? ESCAPE '\\' OR aliases LIKE ? ESCAPE '\\')`).join(" AND ")} LIMIT ?`)
      .bind(...terms.flatMap((t) => [likeOf(t), likeOf(t)]), limit)
      .all<any>();
    out.library = results.map((r) => ({ id: r.id, kind: r.kind, name: r.name, aliases: parseJson<string[]>(r.aliases, []) }));
  }
  if (types.has("habits") && terms.length) {
    const { results } = await ctx.db
      .prepare(`SELECT id, name, schedule FROM habits WHERE archived_at IS NULL AND ${terms.map(() => `name LIKE ? ESCAPE '\\'`).join(" AND ")} LIMIT ?`)
      .bind(...terms.map(likeOf), limit)
      .all<any>();
    out.habits = results;
  }
  return out;
}

/** For card searches: how many life-log entries match the same text, so agents learn to look there. */
export async function lifeLogHint(ctx: Ctx, f: CardFilters) {
  if (!f.q?.trim()) return null;
  try {
    const r = await searchLogs(ctx, { q: f.q, limit: 1 });
    if (!r.total) return null;
    return { life_log_matches: r.total, hint: "Food, water, workouts, habits and other life-log entries are not cards. Use search_everything (or list_logs / get_day) to read them." };
  } catch {
    return null;
  }
}
