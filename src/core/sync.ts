import type { Ctx } from "../context";
import { badRequest } from "../lib/errors";
import { getLogSettings, logOut } from "./logs";
import { habitOut } from "./habits";
import { libraryOut } from "./library";
import { listLabels } from "./search";
import { boardOut, cardOut, columnOut, commentOut } from "./serialize";

/**
 * Incremental sync for offline-capable clients (the iOS app).
 *
 * The cursor is a position in the event log. Every write to a board, column, card, comment, log
 * entry, library item or habit records an event, so "what changed since cursor X" is "every entity
 * with an event after X", returned in its CURRENT state. Nothing is hard-deleted: removals arrive as
 * the entity itself with archived=true (boards, columns, cards, library, habits) or deleted=true
 * (comments, log entries). `removed` lists the rare id whose row no longer exists at all.
 *
 * Start with no cursor: that pages through everything (a full snapshot). Keep calling with the
 * returned cursor while has_more is true; then store the cursor and call again later for deltas.
 *
 * Positions can be renumbered without an event, so ordering is sent explicitly in `order`: for every
 * container touched in this page, the full current order of its live children.
 */

export const SYNC_TYPES = ["board", "column", "card", "comment", "log", "library", "habit"] as const;
const TABLE: Record<(typeof SYNC_TYPES)[number], string> = {
  board: "boards",
  column: "columns",
  card: "cards",
  comment: "comments",
  log: "logs",
  library: "library",
  habit: "habits",
};

function parseCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const m = /^s(\d+)$/.exec(cursor.trim());
  if (!m) throw badRequest("Invalid cursor: pass the cursor returned by a previous sync call, or omit it for a full sync");
  return Number(m[1]);
}

const chunks = <T>(xs: T[], n = 90): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export async function sync(ctx: Ctx, input: { cursor?: string; limit?: number }) {
  const since = parseCursor(input.cursor);
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 1000);
  const db = ctx.db;

  const [changedRes, headRes, sinceRes] = await db.batch([
    db
      .prepare(
        `SELECT entity_type, entity_id, MAX(seq) AS seq FROM events
          WHERE seq > ? AND entity_type IN (${SYNC_TYPES.map(() => "?").join(",")})
          GROUP BY entity_type, entity_id ORDER BY MAX(seq) LIMIT ?`,
      )
      .bind(since, ...SYNC_TYPES, limit + 1),
    db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events`),
    db.prepare(`SELECT created_at FROM events WHERE seq = ?`).bind(since),
  ]);
  let changed = changedRes.results as { entity_type: (typeof SYNC_TYPES)[number]; entity_id: string; seq: number }[];
  const head = (headRes.results[0] as { seq: number }).seq;
  const hasMore = changed.length > limit;
  if (hasMore) changed = changed.slice(0, limit);
  // Ordered by each entity's latest event, so everything up to the last row's seq is included.
  const next = hasMore ? changed[changed.length - 1].seq : Math.max(head, since);

  const idsByType = new Map<string, string[]>();
  for (const c of changed) idsByType.set(c.entity_type, [...(idsByType.get(c.entity_type) ?? []), c.entity_id]);

  const reads: { type: string; stmt: D1PreparedStatement }[] = [];
  for (const [type, ids] of idsByType) {
    for (const part of chunks(ids)) {
      reads.push({ type, stmt: db.prepare(`SELECT * FROM ${TABLE[type as keyof typeof TABLE]} WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part) });
    }
  }
  // Library use counts are bumped without an event; pick those up by time.
  const sinceTime = (sinceRes.results[0] as { created_at?: string } | undefined)?.created_at;
  if (since > 0 && sinceTime) reads.push({ type: "library_used", stmt: db.prepare(`SELECT * FROM library WHERE last_used_at > ?`).bind(sinceTime) });

  const rows = new Map<string, Map<string, any>>();
  if (reads.length) {
    const res = await db.batch(reads.map((r) => r.stmt));
    res.forEach((r, i) => {
      const type = reads[i].type === "library_used" ? "library" : reads[i].type;
      const m = rows.get(type) ?? new Map();
      for (const row of r.results as any[]) m.set(row.id, row);
      rows.set(type, m);
    });
  }
  const get = (type: string) => [...(rows.get(type)?.values() ?? [])];

  const removed = changed.filter((c) => !rows.get(c.entity_type)?.has(c.entity_id)).map((c) => ({ type: c.entity_type, id: c.entity_id }));

  // Current order of every container touched in this page.
  const cards = get("card");
  const columns = get("column");
  const touchedColumns = [...new Set(cards.map((c) => c.column_id as string))];
  const touchedBoards = [...new Set(columns.map((c) => c.board_id as string))];
  const orderReads: { kind: "cards" | "columns" | "boards" | "habits"; stmt: D1PreparedStatement }[] = [];
  for (const part of chunks(touchedColumns))
    orderReads.push({ kind: "cards", stmt: db.prepare(`SELECT id, column_id AS parent FROM cards WHERE archived_at IS NULL AND column_id IN (${part.map(() => "?").join(",")}) ORDER BY position`).bind(...part) });
  for (const part of chunks(touchedBoards))
    orderReads.push({ kind: "columns", stmt: db.prepare(`SELECT id, board_id AS parent FROM columns WHERE archived_at IS NULL AND board_id IN (${part.map(() => "?").join(",")}) ORDER BY position`).bind(...part) });
  if (idsByType.has("board")) orderReads.push({ kind: "boards", stmt: db.prepare(`SELECT id, NULL AS parent FROM boards WHERE archived_at IS NULL ORDER BY position`) });
  if (idsByType.has("habit")) orderReads.push({ kind: "habits", stmt: db.prepare(`SELECT id, NULL AS parent FROM habits WHERE archived_at IS NULL ORDER BY position`) });

  const order: { boards?: string[]; habits?: string[]; columns: Record<string, string[]>; cards: Record<string, string[]> } = { columns: {}, cards: {} };
  for (const c of touchedColumns) order.cards[c] = [];
  for (const b of touchedBoards) order.columns[b] = [];
  if (orderReads.length) {
    const res = await db.batch(orderReads.map((r) => r.stmt));
    res.forEach((r, i) => {
      const kind = orderReads[i].kind;
      for (const row of r.results as { id: string; parent: string | null }[]) {
        if (kind === "boards") (order.boards ??= []).push(row.id);
        else if (kind === "habits") (order.habits ??= []).push(row.id);
        else (order[kind][row.parent!] ??= []).push(row.id);
      }
    });
  }

  const [logSettings, labels] = await Promise.all([getLogSettings(db), listLabels(ctx, {})]);

  return {
    cursor: `s${next}`,
    has_more: hasMore,
    /** True when this call started from no cursor: once has_more is false, anything cached locally and not seen is stale. */
    full: since === 0,
    server_time: new Date().toISOString(),
    boards: get("board").map(boardOut),
    columns: columns.map(columnOut),
    cards: cards.map(cardOut),
    comments: get("comment").map(commentOut),
    logs: get("log").map(logOut),
    library: get("library").map(libraryOut),
    habits: get("habit").map(habitOut),
    removed,
    order,
    settings: { log: logSettings, labels: labels.labels },
  };
}
