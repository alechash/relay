import type { Ctx } from "../context";
import { badRequest } from "../lib/errors";
import { sha256Hex } from "../lib/util";
import { batchLog, MAX_LOG_BATCH, NUTRIENTS, type LogInput } from "./logs";

/**
 * CSV import (#68). One row per entry. Recognised columns (case-insensitive, spaces/dashes → _):
 *   date (YYYY-MM-DD) · time (HH:MM, optional) · occurred_at (ISO, instead of date/time)
 *   kind (food | water | workout | habit | metric | any custom kind; or pass `kind` for the whole file)
 *   title · notes · tags (separated by ; or |) · external_id
 *   food:    calories, protein_g, carbs_g, fat_g, fiber_g, sugar_g, saturated_fat_g, sodium_mg, cholesterol_mg, potassium_mg, meal, quantity, unit
 *   water:   amount_ml  (or amount + unit: ml | l | oz | cup)
 *   workout: type, duration_min, calories_burned, distance_km, avg_hr
 *   habit:   habit (or title), done (true/false/1/0), value, unit
 *   metric:  name (or metric), value, unit
 *   other kinds: every other column goes into data (numbers parsed)
 * Without external_id, each row gets one derived from its content, so importing the same file
 * twice changes nothing.
 */

/** RFC 4180-ish: quoted fields, escaped quotes, CRLF/LF, optional BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let quoted = false;
  text = text.replace(/^﻿/, "");
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), (i += 2);
      else if (c === '"') (quoted = false), i++;
      else (field += c), i++;
      continue;
    }
    if (c === '"' && field === "") (quoted = true), i++;
    else if (c === ",") row.push(field), (field = ""), i++;
    else if (c === "\r" || c === "\n") {
      row.push(field), (field = "");
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else (field += c), i++;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

const norm = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, "_");
const num = (v: string | undefined) => {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
};
const bool = (v: string | undefined) => (v === undefined || v.trim() === "" ? undefined : /^(1|true|yes|y|done|x)$/i.test(v.trim()));
const FACTOR: Record<string, number> = { ml: 1, l: 1000, oz: 29.5735, cup: 240, cups: 240 };
const RESERVED = new Set(["date", "time", "occurred_at", "kind", "title", "notes", "tags", "external_id"]);

export async function rowsToEntries(rows: string[][], defaults: { kind?: string; source?: string }): Promise<{ entries: LogInput[]; errors: { row: number; message: string }[] }> {
  if (rows.length < 2) throw badRequest("CSV needs a header row and at least one data row");
  const header = rows[0].map(norm);
  const entries: LogInput[] = [];
  const errors: { row: number; message: string }[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const get = (k: string) => {
      const i = header.indexOf(k);
      return i >= 0 ? cells[i]?.trim() : undefined;
    };
    const kind = (get("kind") || defaults.kind || "").toLowerCase();
    if (!kind) {
      errors.push({ row: r + 1, message: "No kind (add a kind column or pass kind for the whole file)" });
      continue;
    }
    let data: Record<string, unknown> = {};
    if (kind === "food") {
      const item: Record<string, unknown> = { name: get("title") || get("name") || "Food" };
      for (const n of NUTRIENTS) if (num(get(n)) !== undefined) item[n] = num(get(n));
      if (num(get("quantity")) !== undefined) item.quantity = num(get("quantity"));
      if (get("unit")) item.unit = get("unit");
      data = { items: [item], ...(get("meal") ? { meal: get("meal")!.toLowerCase() } : {}) };
    } else if (kind === "water") {
      const ml = num(get("amount_ml")) ?? (num(get("amount")) !== undefined ? num(get("amount"))! * (FACTOR[(get("unit") || "ml").toLowerCase()] ?? 1) : undefined);
      data = { amount_ml: ml !== undefined ? Math.round(ml) : undefined };
    } else if (kind === "workout") {
      for (const k of ["duration_min", "calories_burned", "distance_km", "avg_hr"]) if (num(get(k)) !== undefined) data[k] = num(get(k));
      if (get("type")) data.type = get("type")!.toLowerCase();
    } else if (kind === "habit") {
      data = { habit: get("habit") || get("title") || "", done: bool(get("done")) ?? true, value: num(get("value")), unit: get("unit") || undefined };
    } else if (kind === "metric") {
      data = { name: get("name") || get("metric") || get("title") || "", value: num(get("value")), unit: get("unit") || undefined };
    } else {
      header.forEach((h, i) => {
        if (RESERVED.has(h) || cells[i] === undefined || cells[i].trim() === "") return;
        data[h] = num(cells[i]) ?? cells[i].trim();
      });
    }
    const date = get("date");
    const time = get("time");
    const occurred_at = get("occurred_at") || undefined;
    const entry: LogInput = {
      kind,
      title: kind === "food" ? undefined : get("title") || undefined,
      data,
      notes: get("notes") || undefined,
      tags: get("tags") ? get("tags")!.split(/[;|]/).map((t) => t.trim()).filter(Boolean) : undefined,
      source: defaults.source || "csv",
      ...(occurred_at ? { occurred_at } : date && time ? { occurred_at: undefined, date } : date ? { date } : {}),
    };
    if (date && time && !occurred_at) {
      // Time of day without a zone: keep the calendar day authoritative and record the clock time in the title/ordering.
      entry.date = date;
      entry.occurred_at = `${date}T${time.length === 5 ? time + ":00" : time}.000Z`;
    }
    entry.external_id = get("external_id") || (await sha256Hex(JSON.stringify([kind, date, time, occurred_at, cells]))).slice(0, 24);
    entries.push(entry);
  }
  return { entries, errors };
}

export async function importLogs(ctx: Ctx, input: { csv: string; kind?: string; source?: string; dry_run?: boolean; atomic?: boolean; allow_duplicate?: boolean }) {
  if (input.csv.length > 1_000_000) throw badRequest("CSV is too large (1 MB max per call); split it up");
  const rows = parseCsv(input.csv);
  const { entries, errors } = await rowsToEntries(rows, input);
  if (entries.length > MAX_LOG_BATCH) throw badRequest(`At most ${MAX_LOG_BATCH} rows per call (this file has ${entries.length}); split it up`);
  if (errors.length && input.atomic !== false) {
    return {
      applied: false,
      dry_run: !!input.dry_run,
      atomic: true,
      row_errors: errors,
      counts: { created: 0, updated: 0, unchanged: 0, kept_deleted: 0, deleted: 0, not_found: 0, already_deleted: 0, failed: errors.length },
      results: [],
      delete_results: [],
    };
  }
  const res = await batchLog(ctx, { entries, atomic: input.atomic, dry_run: input.dry_run, allow_duplicate: input.allow_duplicate });
  return { ...res, row_errors: errors };
}
