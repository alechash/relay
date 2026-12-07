import type { Ctx } from "../context";
import { conflict, notFound } from "../lib/errors";
import { newId, nowIso } from "../lib/util";
import { eventStatement, type EntityType } from "./events";

/**
 * Shared create/update/archive/revert for simple versioned records (library items, habits), so they
 * get exactly the same history, attribution, sign-off and revert behaviour as cards and logs.
 * Every table using this has: id, version, archived_at, created_at, updated_at, created_by_*, updated_by_*.
 */
export interface RecordSpec<T> {
  table: "library" | "habits";
  entity: EntityType;
  prefix: string;
  /** Columns that callers can set (besides bookkeeping). */
  fields: string[];
  out: (row: any) => T;
}

export async function getRecordRow(ctx: Ctx, spec: RecordSpec<unknown>, id: string) {
  const row = await ctx.db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).bind(id).first<any>();
  if (!row) throw notFound(spec.entity === "habit" ? "Habit" : "Library item", id);
  return row;
}

export async function insertRecord<T>(ctx: Ctx, spec: RecordSpec<T>, values: Record<string, unknown>, reason?: string): Promise<T> {
  const now = nowIso();
  const row: Record<string, unknown> = {
    id: newId(spec.prefix),
    ...values,
    created_at: now,
    updated_at: now,
    created_by_id: ctx.actor.id,
    created_by_name: ctx.actor.name,
    created_by_kind: ctx.actor.kind,
    updated_by_id: ctx.actor.id,
    updated_by_name: ctx.actor.name,
    updated_by_kind: ctx.actor.kind,
    version: 1,
    archived_at: null,
  };
  const keys = Object.keys(row);
  await ctx.db.batch([
    ctx.db.prepare(`INSERT INTO ${spec.table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)),
    eventStatement(ctx, { entityType: spec.entity, entityId: row.id as string, action: "create", after: spec.out(row) as any, reason }).stmt,
  ]);
  return spec.out(row);
}

export async function writeRecord<T>(
  ctx: Ctx,
  spec: RecordSpec<T>,
  row: any,
  next: any,
  action: string,
  reason?: string | null,
  extra: { revertOf?: string; reviewable?: boolean } = {},
): Promise<{ record: T; eventId: string }> {
  const now = nowIso();
  const updated = { ...next, updated_at: now, updated_by_id: ctx.actor.id, updated_by_name: ctx.actor.name, updated_by_kind: ctx.actor.kind, version: row.version + 1 };
  const cols = [...spec.fields, "archived_at"];
  const ev = eventStatement(ctx, { entityType: spec.entity, entityId: row.id, action, before: spec.out(row) as any, after: spec.out(updated) as any, reason, ...extra }, true);
  const res = await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE ${spec.table} SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ?, updated_by_id = ?, updated_by_name = ?, updated_by_kind = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      )
      .bind(...cols.map((c) => updated[c] ?? null), now, ctx.actor.id, ctx.actor.name, ctx.actor.kind, row.id, row.version),
    ev.stmt,
  ]);
  if (res[0].meta.changes === 0) throw conflict("This was modified concurrently; fetch it again and retry");
  return { record: spec.out(updated), eventId: ev.id };
}

/** revert_event support: creation → archive; anything else → restore the event's before-state. */
export async function revertRecord(ctx: Ctx, spec: RecordSpec<unknown>, e: any, toRow: (before: any, row: any) => any, force: boolean | undefined, opts: { reason: string; revertOf: string; reviewable: boolean }) {
  const row = await getRecordRow(ctx, spec, e.entity_id);
  const after = e.after ? JSON.parse(e.after) : null;
  if (!force && after && row.version !== after.version) {
    throw conflict(`${spec.entity} ${row.id} changed after this event (now version ${row.version}). Pass force: true to overwrite.`);
  }
  const before = e.before ? JSON.parse(e.before) : null;
  const next = e.action === "create" ? { ...row, archived_at: row.archived_at ?? nowIso() } : { ...toRow(before, row), archived_at: before?.archived ? (row.archived_at ?? nowIso()) : null };
  return (await writeRecord(ctx, spec, row, next, "revert", opts.reason, { revertOf: opts.revertOf, reviewable: opts.reviewable })).eventId;
}
