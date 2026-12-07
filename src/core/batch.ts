import type { Ctx } from "../context";
import { ApiError } from "../lib/errors";
import { newId, nowIso, parseJson } from "../lib/util";
import { afterCardEvent, normLabels, type CreateCardInput, type UpdateCardInput } from "./cards";
import { eventStatement } from "./events";
import { positionAt, renumber, type Positioned } from "./positions";
import { cardOut, commentOut } from "./serialize";

/**
 * Batch card writes, planned in memory and committed in ONE D1 batch (one transaction).
 *
 * - A few reads load every card, column and sibling list involved; nothing is read per item.
 *   (Cloudflare's free plan allows 50 D1 queries per request; a batch counts as one.)
 * - Every item is validated first. atomic=true (default): any invalid item → nothing is written,
 *   every item reports why. Writes are also guarded: if a card changed between planning and commit,
 *   the whole transaction aborts (409) instead of half-applying. atomic=false: valid items are written,
 *   invalid ones reported, and a concurrent edit only fails that item.
 * - Results are in input order, client_ref echoed, nothing dropped.
 */

export const MAX_BATCH = 50;

type ItemResult = { index: number; ok: true; card: any; client_ref?: string } | { index: number; ok: false; error: { code: string; message: string }; client_ref?: string };

const fail = (code: string, message: string) => new ApiError(code as any, message);
const errOf = (e: unknown) => (e instanceof ApiError ? { code: e.code, message: e.message } : { code: "internal_error", message: "Unexpected error" });

/** Aborts the surrounding D1 batch if the previous write changed nothing (version moved underneath us). */
const abortUnlessChanged = (db: D1Database) => db.prepare(`SELECT json(CASE WHEN changes() > 0 THEN '1' ELSE 'relay: concurrent edit' END)`);

export async function withIdempotency<T>(ctx: Ctx, key: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!key) return run();
  const prior = await ctx.db
    .prepare(`SELECT response FROM idempotency_keys WHERE actor_id = ? AND key = ?`)
    .bind(ctx.actor.id, key)
    .first<{ response: string }>();
  if (prior) return { ...JSON.parse(prior.response), replayed: true };
  const result = await run();
  await ctx.db
    .prepare(`INSERT OR IGNORE INTO idempotency_keys (actor_id, key, response, created_at) VALUES (?, ?, ?, ?)`)
    .bind(ctx.actor.id, key, JSON.stringify(result), nowIso())
    .run();
  return result;
}

function summarize(results: ItemResult[], atomic: boolean, applied: boolean) {
  const failed = results.filter((r) => !r.ok).length;
  return {
    atomic,
    applied,
    succeeded: results.length - failed,
    failed,
    results,
    /** Successfully written cards, in input order (convenience view of `results`). */
    cards: results.filter((r): r is Extract<ItemResult, { ok: true }> => r.ok).map((r) => r.card),
  };
}

export interface BatchCreateItem extends Omit<CreateCardInput, "reason"> {
  client_ref?: string;
}
export interface BatchUpdateItem extends Omit<UpdateCardInput, "reason"> {
  column_id?: string;
  column?: string;
  position?: number;
  client_ref?: string;
}

interface World {
  columns: Map<string, any>;
  /** board id → its columns ordered by position */
  boardColumns: Map<string, any[]>;
  /** column id → active cards (id, position) ordered */
  siblings: Map<string, Positioned[]>;
  boards: Map<string, any>;
}

/** Loads columns (+ boards) for the given boards and active sibling positions for those columns. */
async function loadWorld(ctx: Ctx, boardIds: string[], extraColumnIds: string[] = []): Promise<World> {
  const ids = [...new Set(boardIds)];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    stmts.push(ctx.db.prepare(`SELECT * FROM columns WHERE board_id IN (${chunk.map(() => "?").join(",")}) ORDER BY position`).bind(...chunk));
    stmts.push(ctx.db.prepare(`SELECT * FROM boards WHERE id IN (${chunk.map(() => "?").join(",")})`).bind(...chunk));
    stmts.push(
      ctx.db
        .prepare(`SELECT id, column_id, position FROM cards WHERE archived_at IS NULL AND board_id IN (${chunk.map(() => "?").join(",")}) ORDER BY position`)
        .bind(...chunk),
    );
  }
  for (let i = 0; i < extraColumnIds.length; i += 90) {
    const chunk = extraColumnIds.slice(i, i + 90);
    stmts.push(ctx.db.prepare(`SELECT * FROM columns WHERE id IN (${chunk.map(() => "?").join(",")})`).bind(...chunk));
  }
  const res = stmts.length ? await ctx.db.batch(stmts) : [];
  const w: World = { columns: new Map(), boardColumns: new Map(), siblings: new Map(), boards: new Map() };
  res.forEach((r, i) => {
    const rows = r.results as any[];
    const kind = i < Math.ceil(ids.length / 90) * 3 ? i % 3 : 0;
    if (kind === 0) for (const c of rows) w.columns.set(c.id, c);
    else if (kind === 1) for (const b of rows) w.boards.set(b.id, b);
    else for (const c of rows) w.siblings.set(c.column_id, [...(w.siblings.get(c.column_id) ?? []), { id: c.id, position: c.position }]);
  });
  for (const c of [...w.columns.values()].sort((a, b) => a.position - b.position)) w.boardColumns.set(c.board_id, [...(w.boardColumns.get(c.board_id) ?? []), c]);
  return w;
}

function targetColumn(w: World, boardId: string | undefined, spec: { column_id?: string; column?: string }) {
  if (spec.column_id) {
    const c = w.columns.get(spec.column_id);
    if (!c) throw fail("not_found", `Column '${spec.column_id}' not found`);
    return c;
  }
  if (!boardId) throw fail("bad_request", "Provide column_id or board_id");
  const cols = (w.boardColumns.get(boardId) ?? []).filter((c) => !c.archived_at);
  if (!w.boards.has(boardId)) throw fail("not_found", `Board '${boardId}' not found`);
  if (spec.column) {
    const c = cols.find((c) => c.name.toLowerCase() === spec.column!.trim().toLowerCase());
    if (!c) throw fail("not_found", `Column named '${spec.column}' not found`);
    return c;
  }
  if (!cols.length) throw fail("not_found", `Board '${boardId}' has no columns`);
  return cols[0];
}

/** Picks a position at `index` in a column, renumbering in memory (and emitting updates) if needed. */
function place(w: World, columnId: string, cardId: string, index: number | undefined, pre: D1PreparedStatement[], ctx: Ctx): number {
  const list = (w.siblings.get(columnId) ?? []).filter((x) => x.id !== cardId);
  let pos = positionAt(list, index);
  let ordered = list;
  if (pos === null) {
    ordered = renumber(list);
    for (const r of ordered) pre.push(ctx.db.prepare(`UPDATE cards SET position = ? WHERE id = ?`).bind(r.position, r.id));
    pos = positionAt(ordered, index)!;
  }
  w.siblings.set(columnId, [...ordered, { id: cardId, position: pos }].sort((a, b) => a.position - b.position));
  return pos;
}

function shape(row: any, w: World, detail: "summary" | "full" | undefined, comments: Map<string, any[]>) {
  const col = w.columns.get(row.column_id);
  const base = cardOut(row);
  if (detail === "full") {
    const cs = comments.get(row.id) ?? [];
    return { ...base, column_name: col?.name ?? null, board_name: w.boards.get(row.board_id)?.name ?? null, comment_count: cs.length, comments: cs.map(commentOut) };
  }
  return { id: base.id, ref: base.ref, title: base.title, board_id: base.board_id, column_id: base.column_id, status: col?.name ?? null, labels: base.labels, due_on: base.due_on, version: base.version };
}

async function commit(ctx: Ctx, groups: { index: number; stmts: D1PreparedStatement[] }[], atomic: boolean) {
  if (!groups.length) return new Set<number>();
  const all = groups.flatMap((g) => g.stmts);
  try {
    const res = await ctx.db.batch(all);
    // Non-atomic: an item whose guarded update matched nothing (concurrent edit) is reported as failed.
    const failed = new Set<number>();
    let k = 0;
    for (const g of groups) {
      for (let i = 0; i < g.stmts.length; i++, k++) if ((g.stmts[i] as any).__guard && res[k].meta.changes === 0) failed.add(g.index);
    }
    return failed;
  } catch (err) {
    // Our guard aborts the transaction via json() on a non-JSON string (SQLite: "malformed JSON").
    if (/malformed JSON|relay: concurrent edit/i.test(String(err))) throw fail("conflict", "A card changed while this batch was being applied; nothing was written. Fetch and retry.");
    throw err;
  }
}

async function loadComments(ctx: Ctx, ids: string[]) {
  const out = new Map<string, any[]>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await ctx.db.prepare(`SELECT * FROM comments WHERE deleted_at IS NULL AND card_id IN (${chunk.map(() => "?").join(",")}) ORDER BY created_at`).bind(...chunk).all<any>();
    for (const c of results) out.set(c.card_id, [...(out.get(c.card_id) ?? []), c]);
  }
  return out;
}

export async function batchCreateCards(
  ctx: Ctx,
  input: { board_id?: string; column?: string; cards: BatchCreateItem[]; atomic?: boolean; idempotency_key?: string; reason?: string; detail?: "summary" | "full" },
) {
  const atomic = input.atomic !== false;
  return withIdempotency(ctx, input.idempotency_key, async () => {
    const items = input.cards.map((c) => ({ ...c, board_id: c.board_id ?? input.board_id, column: c.column ?? (c.column_id ? undefined : input.column) }));
    // Default board when the caller gave none and there's exactly one.
    if (items.some((i) => !i.board_id && !i.column_id)) {
      const { results } = await ctx.db.prepare(`SELECT id FROM boards WHERE archived_at IS NULL LIMIT 2`).all<any>();
      if (results.length === 1) for (const i of items) if (!i.board_id && !i.column_id) i.board_id = results[0].id;
    }
    const colIds = items.map((i) => i.column_id).filter(Boolean) as string[];
    let w = await loadWorld(ctx, items.map((i) => i.board_id).filter(Boolean) as string[], colIds);
    // Boards reached only through a column_id also need their siblings loaded.
    const missing = [...new Set([...w.columns.values()].map((c) => c.board_id))].filter((b) => !w.boards.has(b));
    if (missing.length) w = await loadWorld(ctx, [...w.boards.keys(), ...missing], colIds);

    const max = await ctx.db.prepare(`SELECT COALESCE(MAX(number), 0) AS n FROM cards`).first<{ n: number }>();
    let number = max?.n ?? 0;
    const now = nowIso();
    const results: ItemResult[] = [];
    const groups: { index: number; stmts: D1PreparedStatement[] }[] = [];
    const rows = new Map<number, any>();
    for (const [index, item] of items.entries()) {
      const { client_ref } = item;
      try {
        const col = targetColumn(w, item.board_id, item);
        if (col.archived_at) throw fail("bad_request", `Column '${col.name}' is archived`);
        if (item.board_id && col.board_id !== item.board_id) throw fail("bad_request", "column_id belongs to a different board");
        const pre: D1PreparedStatement[] = [];
        const id = newId("crd");
        const row = {
          id,
          number: ++number,
          board_id: col.board_id,
          column_id: col.id,
          title: item.title,
          description: item.description ?? "",
          labels: JSON.stringify(normLabels(item.labels ?? [])),
          priority: item.priority ?? "none",
          assignee: item.assignee ?? null,
          due_on: item.due_on ?? null,
          position: place(w, col.id, id, item.position, pre, ctx),
          archived_at: null,
          completed_at: col.is_done ? now : null,
          created_at: now,
          updated_at: now,
          created_by_id: ctx.actor.id,
          created_by_name: ctx.actor.name,
          created_by_kind: ctx.actor.kind,
          updated_by_id: ctx.actor.id,
          updated_by_name: ctx.actor.name,
          updated_by_kind: ctx.actor.kind,
          version: 1,
        };
        const keys = Object.keys(row);
        const ev = eventStatement(ctx, { entityType: "card", entityId: id, boardId: row.board_id, cardId: id, action: "create", after: cardOut(row), reason: input.reason });
        groups.push({ index, stmts: [...pre, ctx.db.prepare(`INSERT INTO cards (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)), ev.stmt] });
        rows.set(index, { row, eventId: ev.id, reviewStatus: ev.reviewStatus });
        results.push({ index, ok: true, card: null, client_ref });
      } catch (e) {
        results.push({ index, ok: false, error: errOf(e), client_ref });
      }
    }
    const invalid = results.some((r) => !r.ok);
    if (atomic && invalid) {
      return summarize(results.map((r) => (r.ok ? { index: r.index, ok: false as const, error: { code: "not_applied", message: "Batch rejected because another item is invalid" }, client_ref: r.client_ref } : r)), atomic, false);
    }
    try {
      await commit(ctx, groups, atomic);
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw fail("conflict", "Card numbers changed concurrently; nothing was written. Retry.");
      throw err;
    }
    const comments = new Map<string, any[]>(); // brand-new cards have no comments
    for (const r of results) {
      if (!r.ok) continue;
      const { row, eventId, reviewStatus } = rows.get(r.index);
      (r as any).card = shape(row, w, input.detail, comments);
      await afterCardEvent(ctx, eventId, "create", null, cardOut(row), reviewStatus);
    }
    return summarize(results, atomic, true);
  });
}

export async function batchUpdateCards(
  ctx: Ctx,
  input: { updates: BatchUpdateItem[]; atomic?: boolean; idempotency_key?: string; reason?: string; detail?: "summary" | "full" },
) {
  const atomic = input.atomic !== false;
  return withIdempotency(ctx, input.idempotency_key, async () => {
    // Load every referenced card in one or two queries (ids and #numbers).
    const refs = input.updates.map((u) => u.card_id.trim());
    const nums = refs.map((r) => /^#?(\d+)$/.exec(r)).filter(Boolean).map((m) => Number(m![1]));
    const ids = refs.filter((r) => !/^#?\d+$/.test(r));
    const lookups: D1PreparedStatement[] = [];
    for (let i = 0; i < ids.length; i += 90) lookups.push(ctx.db.prepare(`SELECT * FROM cards WHERE id IN (${ids.slice(i, i + 90).map(() => "?").join(",")})`).bind(...ids.slice(i, i + 90)));
    for (let i = 0; i < nums.length; i += 90) lookups.push(ctx.db.prepare(`SELECT * FROM cards WHERE number IN (${nums.slice(i, i + 90).map(() => "?").join(",")})`).bind(...nums.slice(i, i + 90)));
    const found = new Map<string, any>();
    for (const r of lookups.length ? await ctx.db.batch(lookups) : []) for (const c of r.results as any[]) found.set(c.id, c), found.set(`#${c.number}`, c);
    const rowOf = (ref: string) => found.get(ref) ?? found.get(`#${ref.replace(/^#/, "")}`);

    const extraCols = input.updates.map((u) => u.column_id).filter(Boolean) as string[];
    const w = await loadWorld(ctx, [...new Set([...found.values()].map((c) => c.board_id))], extraCols);
    const now = nowIso();
    const seen = new Map<string, number>();
    const results: ItemResult[] = [];
    const groups: { index: number; stmts: D1PreparedStatement[] }[] = [];
    const after = new Map<number, { before: any; row: any; eventId: string; action: string; reviewStatus: string }>();

    for (const [index, u] of input.updates.entries()) {
      const { client_ref } = u;
      try {
        const row = rowOf(u.card_id);
        if (!row) throw fail("not_found", `Card '${u.card_id}' not found`);
        if (seen.has(row.id)) throw fail("bad_request", `Card ${u.card_id} appears more than once in this batch (also item ${seen.get(row.id)})`);
        seen.set(row.id, index);
        if (u.expected_version !== undefined && u.expected_version !== row.version) throw fail("conflict", `Card ${u.card_id} was modified (version ${row.version}, expected ${u.expected_version})`);
        const next = { ...row };
        const pre: D1PreparedStatement[] = [];
        let action = "update";
        if (u.title !== undefined) next.title = u.title;
        if (u.description !== undefined) next.description = u.description;
        let labels = parseJson<string[]>(row.labels, []);
        if (u.labels !== undefined) labels = u.labels;
        if (u.add_labels) labels = [...labels, ...u.add_labels];
        if (u.remove_labels) {
          const rm = new Set(u.remove_labels.map((l) => l.trim().toLowerCase()));
          labels = labels.filter((l) => !rm.has(l.toLowerCase()));
        }
        next.labels = JSON.stringify(normLabels(labels));
        if (u.priority !== undefined) next.priority = u.priority;
        if (u.assignee !== undefined) next.assignee = u.assignee || null;
        if (u.due_on !== undefined) next.due_on = u.due_on || null;
        if (u.archived === true && !row.archived_at) {
          next.archived_at = now;
          action = "archive";
          w.siblings.set(row.column_id, (w.siblings.get(row.column_id) ?? []).filter((x) => x.id !== row.id));
        } else if (u.archived === false && row.archived_at) {
          const col = w.columns.get(row.column_id);
          if (col?.archived_at) throw fail("conflict", "The card's column is archived; restore the column first");
          next.archived_at = null;
          next.position = place(w, row.column_id, row.id, undefined, pre, ctx);
          action = "restore";
        }
        if (u.column_id || u.column || u.position !== undefined) {
          const target = u.column_id || u.column ? targetColumn(w, row.board_id, { column_id: u.column_id, column: u.column }) : w.columns.get(row.column_id);
          if (!target || target.archived_at) throw fail("bad_request", "Cannot move a card into an archived column");
          next.column_id = target.id;
          next.board_id = target.board_id;
          next.position = place(w, target.id, row.id, u.position, pre, ctx);
          if (target.is_done && !row.completed_at) next.completed_at = now;
          if (!target.is_done) next.completed_at = null;
          if (target.id !== row.column_id) w.siblings.set(row.column_id, (w.siblings.get(row.column_id) ?? []).filter((x) => x.id !== row.id));
          if (action === "update") action = "move";
        }
        const changed = ["title", "description", "labels", "priority", "assignee", "due_on", "archived_at", "column_id", "position", "completed_at"].some((k) => next[k] !== row[k]);
        if (!changed) throw fail("bad_request", "Nothing to change");
        const updated = { ...next, updated_at: now, updated_by_id: ctx.actor.id, updated_by_name: ctx.actor.name, updated_by_kind: ctx.actor.kind, version: row.version + 1 };
        const upd = ctx.db
          .prepare(
            `UPDATE cards SET board_id = ?, column_id = ?, title = ?, description = ?, labels = ?, priority = ?, assignee = ?, due_on = ?, position = ?,
               archived_at = ?, completed_at = ?, updated_at = ?, updated_by_id = ?, updated_by_name = ?, updated_by_kind = ?, version = version + 1
             WHERE id = ? AND version = ?`,
          )
          .bind(updated.board_id, updated.column_id, updated.title, updated.description, updated.labels, updated.priority, updated.assignee, updated.due_on, updated.position, updated.archived_at, updated.completed_at, now, ctx.actor.id, ctx.actor.name, ctx.actor.kind, row.id, row.version);
        (upd as any).__guard = true;
        const ev = eventStatement(ctx, { entityType: "card", entityId: row.id, boardId: updated.board_id, cardId: row.id, action, before: cardOut(row), after: cardOut(updated), reason: input.reason }, true);
        groups.push({ index, stmts: [...pre, upd, ev.stmt, ...(atomic ? [abortUnlessChanged(ctx.db)] : [])] });
        after.set(index, { before: cardOut(row), row: updated, eventId: ev.id, action, reviewStatus: ev.reviewStatus });
        results.push({ index, ok: true, card: null, client_ref });
      } catch (e) {
        results.push({ index, ok: false, error: errOf(e), client_ref });
      }
    }
    if (atomic && results.some((r) => !r.ok)) {
      return summarize(results.map((r) => (r.ok ? { index: r.index, ok: false as const, error: { code: "not_applied", message: "Batch rejected because another item is invalid" }, client_ref: r.client_ref } : r)), atomic, false);
    }
    const lost = await commit(ctx, groups, atomic);
    const comments = input.detail === "full" ? await loadComments(ctx, [...after.values()].map((a) => a.row.id)) : new Map();
    for (const r of results) {
      if (!r.ok) continue;
      if (lost.has(r.index)) {
        Object.assign(r, { ok: false, error: { code: "conflict", message: "Card changed concurrently; not updated" }, card: undefined });
        continue;
      }
      const a = after.get(r.index)!;
      (r as any).card = shape(a.row, w, input.detail, comments);
      await afterCardEvent(ctx, a.eventId, a.action, a.before, cardOut(a.row), a.reviewStatus);
    }
    return summarize(results, atomic, true);
  });
}
