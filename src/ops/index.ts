import { z } from "zod";
import { ApiError } from "../lib/errors";
import { AUTO_APPROVE_ACTIONS, isHuman, STATUS_CATEGORIES } from "../context";
import { createBoard, getBoard, listBoards, updateBoard } from "../core/boards";
import {
  addComment,
  cardHistory,
  createCard,
  deleteComment,
  getCard,
  listComments,
  moveCard,
  mutateLabels,
  PRIORITIES,
  updateCard,
} from "../core/cards";
import { createColumn, updateColumn } from "../core/columns";
import { batchCreateCards, batchUpdateCards, MAX_BATCH } from "../core/batch";
import { createWebhook, listDeliveries, listWebhooks, retryDelivery, updateWebhook } from "../core/webhooks";
import { importLogs } from "../core/logimport";
import { LIBRARY_KINDS, listLibrary, logSaved, saveToLibrary, updateLibraryItem } from "../core/library";
import { checkHabit, createHabit, habitStatuses, SCHEDULES, updateHabit } from "../core/habits";
import { getDay, getProgress, getToday, weeklyReport, writeJournal } from "../core/insights";
import {
  batchLog,
  MAX_LOG_BATCH,
  createLog,
  deleteLog,
  exerciseHistory,
  foodItem,
  getLog,
  getLogSettings,
  getSummary,
  KIND_DESCRIPTIONS,
  listLogs,
  NUTRIENTS,
  updateLog,
  updateLogSettings,
  workoutExercise,
} from "../core/logs";
import { listCards, listLabels, searchCards, searchEverything, updateLabel } from "../core/search";
import { approveChanges, getEvent, listEvents, listReviews, rejectChanges, revertEvent } from "../core/history";
import { createToken, listTokens, revokeToken, updateToken } from "../core/tokens";
import { SCHEMA_VERSION } from "../db";
import { versionInfo } from "../version";
import { sync } from "../core/sync";
import { OUTPUTS } from "./outputs";
import { cardRef, expectedVersion, idempotencyKey, op, reason, type Operation } from "./registry";

const priority = z.enum(PRIORITIES).describe("none | low | medium | high | urgent");
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe("Date as YYYY-MM-DD");
const labels = z.array(z.string().min(1).max(64)).max(50);
/** Options shared by every single-entry log tool (#65). */
const logWriteOpts = {
  idempotency_key: idempotencyKey,
  source: z.string().min(1).max(64).optional().describe("Where this came from, e.g. 'apple_health', 'myfitnesspal'"),
  external_id: z.string().min(1).max(200).optional().describe("Stable id in the source: re-sending the same (source, external_id) updates instead of duplicating"),
  allow_duplicate: z.boolean().optional().describe("Log even if an identical entry exists within 10 minutes (otherwise 409 with duplicate_of)"),
};

const cardFilters = z.object({
  q: z.string().max(500).optional().describe("Text search: every term must appear in title or description"),
  board_id: z.string().optional(),
  column_id: z.string().optional(),
  status: z
    .union([z.string().min(1).max(100), z.array(z.string().min(1).max(100)).min(1).max(20)])
    .optional()
    .describe("Column name(s), case-insensitive; a list matches any of them. Unknown names are rejected (422)"),
  status_category: z
    .union([z.enum([...STATUS_CATEGORIES, "uncategorized"]), z.array(z.enum([...STATUS_CATEGORIES, "uncategorized"])).min(1).max(6)])
    .optional()
    .describe("Cross-board status by the columns' explicit category (backlog, todo, in_progress, blocked, done); 'uncategorized' = columns without one. OR within the list"),
  label: z.string().min(1).max(64).optional().describe("Legacy single label; always required in addition to `labels`"),
  labels: z.array(z.string().min(1).max(64)).max(50).optional().describe("Empty array = no label filter"),
  label_mode: z.enum(["all", "any"]).optional().describe("How `labels` combine. Default all"),
  label_match_mode: z.enum(["all", "any"]).optional().describe("Alias of label_mode"),
  assignee: z.string().optional(),
  priority: z.enum(PRIORITIES).optional(),
  archived: z.enum(["false", "true", "all"]).optional().describe("Default false"),
  completed: z.boolean().optional(),
  needs_review: z.boolean().optional().describe("true: only cards with changes awaiting sign-off; false: only cards without"),
  due_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional().describe("Inclusive"),
  due_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional().describe("Inclusive"),
  updated_since: z.string().optional().describe("ISO timestamp"),
  sort: z.enum(["updated", "created", "due", "position", "number"]).optional().describe("Legacy; prefer sort_by"),
  sort_by: z.enum(["created_at", "updated_at", "due_date", "position", "number"]).optional().describe("Default updated_at"),
  sort_direction: z
    .enum(["asc", "desc"])
    .optional()
    .describe("Default desc for created_at/updated_at, asc otherwise. Cards without a due date always sort last; ties break on card number"),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
});
const index = z.number().int().min(0).describe("0-based index within the parent (column for cards, board for columns). Omit to append at the end.");

export const operations: Operation[] = [
  // ------------------------------------------------------------------ meta
  op({
    name: "get_me",
    method: "GET",
    path: "/me",
    tag: "Meta",
    summary: "Who am I",
    description: "Returns the authenticated actor (owner, human token, or agent token) and whether their changes require sign-off.",
    access: "read",
    input: z.object({}),
    handler: async (ctx) => ({
      actor: { id: ctx.actor.id, name: ctx.actor.name, kind: ctx.actor.kind },
      scope: ctx.actor.scope,
      requires_review: ctx.actor.requiresReview,
      can_skip_review: !!ctx.actor.canSkipReview,
      can_review: isHuman(ctx.actor),
      via: ctx.via,
      session_id: ctx.sessionId,
      ...versionInfo(),
      server_time: new Date().toISOString(),
      where_things_live: {
        tasks: "Cards on boards: search_cards, get_board, get_card",
        life_log: "Food, water, workouts, habit check-ins, body metrics, journal: list_logs, get_day, get_today, get_fitness_summary (not cards)",
        everything: "search_everything searches cards, life-log entries, saved library items and habits at once",
        start_here: "get_today",
      },
    }),
  }),

  op({
    name: "sync",
    method: "GET",
    path: "/sync",
    tag: "Meta",
    summary: "Incremental sync for offline clients",
    description:
      "Everything that changed since `cursor`, in its current state: boards, columns, cards, comments, life-log entries, library items and habits. " +
      "Omit cursor for a full snapshot. Keep calling with the returned cursor while has_more is true, then store it and call again later for deltas. " +
      "Removals are the entity itself with archived=true or deleted=true (nothing is hard-deleted); `removed` lists ids that no longer exist at all. " +
      "`order` gives the current order of live children for every container touched in the page (positions can be renumbered without a change event). " +
      "`settings` (log settings, labels with colours) is always included.",
    access: "read",
    input: z.object({
      cursor: z.string().max(40).optional().describe("Cursor from the previous sync response; omit for a full snapshot"),
      limit: z.number().int().min(1).max(1000).optional().describe("Max entities per page (default 500)"),
    }),
    handler: (ctx, i) => sync(ctx, i),
  }),

  // ------------------------------------------------------------------ boards
  op({
    name: "list_boards",
    method: "GET",
    path: "/boards",
    tag: "Boards",
    summary: "List boards",
    access: "read",
    input: z.object({ include_archived: z.boolean().optional() }),
    handler: async (ctx, i) => ({ boards: await listBoards(ctx, i) }),
  }),
  op({
    name: "create_board",
    method: "POST",
    path: "/boards",
    tag: "Boards",
    summary: "Create a board",
    description: "Creates a board. Without `columns`, it gets Backlog / To do / Doing / Done (Done marked as the completion column).",
    access: "write",
    status: 201,
    input: z.object({
      name: z.string().min(1).max(200),
      description: z.string().max(10000).optional(),
      columns: z
        .array(
          z.union([
            z.string().min(1).max(100),
            z.object({
              name: z.string().min(1).max(100),
              is_done: z.boolean().optional(),
              wip_limit: z.number().int().min(1).nullable().optional(),
              category: z.enum(STATUS_CATEGORIES).nullable().optional(),
            }),
          ]),
        )
        .max(30)
        .optional()
        .describe("Column names (or objects) in order"),
      reason,
    }),
    handler: (ctx, i) => createBoard(ctx, i),
  }),
  op({
    name: "get_board",
    method: "GET",
    path: "/boards/{board_id}",
    tag: "Boards",
    summary: "Get a board with its columns and cards",
    access: "read",
    input: z.object({ board_id: z.string(), include_archived: z.boolean().optional() }),
    handler: (ctx, i) => getBoard(ctx, i.board_id, i),
  }),
  op({
    name: "update_board",
    method: "PATCH",
    path: "/boards/{board_id}",
    tag: "Boards",
    summary: "Rename, describe, reorder, archive or restore a board",
    access: "write",
    input: z.object({
      board_id: z.string(),
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(10000).optional(),
      archived: z.boolean().optional(),
      position: z.number().int().min(0).optional().describe("0-based index among boards"),
      agent_auto_approve: z
        .array(z.enum(AUTO_APPROVE_ACTIONS))
        .optional()
        .describe(
          "Humans only. Agent changes of these kinds on this board skip the sign-off queue (recorded as auto-approved): comment, create, update, move, complete (moves into a done column), archive, structure (board/column changes), all. [] turns it off.",
        ),
      expected_version: expectedVersion,
      reason,
    }),
    handler: (ctx, i) => updateBoard(ctx, i),
  }),

  // ------------------------------------------------------------------ columns
  op({
    name: "create_column",
    method: "POST",
    path: "/boards/{board_id}/columns",
    tag: "Columns",
    summary: "Add a column to a board",
    access: "write",
    status: 201,
    input: z.object({
      board_id: z.string(),
      name: z.string().min(1).max(100),
      position: index.optional(),
      wip_limit: z.number().int().min(1).nullable().optional(),
      is_done: z.boolean().optional().describe("Cards moved here are marked completed"),
      category: z.enum(STATUS_CATEGORIES).nullable().optional().describe("Cross-board status category: backlog, todo, in_progress, blocked, done. Set explicitly; never inferred from the name"),
      reason,
    }),
    handler: (ctx, i) => createColumn(ctx, i),
  }),
  op({
    name: "update_column",
    method: "PATCH",
    path: "/columns/{column_id}",
    tag: "Columns",
    summary: "Rename, reorder, configure, archive or restore a column",
    description: "Archiving a column that still has active cards requires `move_cards_to`.",
    access: "write",
    input: z.object({
      column_id: z.string(),
      name: z.string().min(1).max(100).optional(),
      position: index.optional(),
      wip_limit: z.number().int().min(1).nullable().optional(),
      is_done: z.boolean().optional(),
      category: z.enum(STATUS_CATEGORIES).nullable().optional().describe("Cross-board status category: backlog, todo, in_progress, blocked, done. Set explicitly; never inferred from the name"),
      archived: z.boolean().optional(),
      move_cards_to: z.string().optional().describe("When archiving: column id to move remaining active cards into"),
      expected_version: expectedVersion,
      reason,
    }),
    handler: (ctx, i) => updateColumn(ctx, i),
  }),

  // ------------------------------------------------------------------ cards
  op({
    name: "list_cards",
    method: "GET",
    path: "/cards",
    tag: "Cards",
    summary: "List cards (full objects) with filters",
    description: "Same filters as search_cards, but returns full card objects. Prefer search_cards for finding cards.",
    access: "read",
    input: cardFilters,
    handler: (ctx, i) => listCards(ctx, { ...i, label_mode: i.label_mode ?? i.label_match_mode }),
  }),
  op({
    name: "search_cards",
    method: "GET",
    path: "/search",
    tag: "Cards",
    summary: "Search cards across all boards",
    description:
      "Compact results by default (ref, title, board, status/column, labels with colours, due date, updated_at); pass detail=full for full card objects. " +
      "q: every whitespace-separated term must appear in the title or description (case-insensitive); '#42' also matches card 42. " +
      "labels: label_mode 'all' (default) requires every label, 'any' requires at least one. " +
      "due_after/due_before are inclusive dates. status is a column name. All filters combine with AND. Paginate with offset; `total` is the full match count.",
    access: "read",
    input: cardFilters.extend({
      query: z.string().max(500).optional().describe("Alias of q"),
      tags: z.array(z.string().min(1).max(64)).max(50).optional().describe("Alias of labels"),
      detail: z.enum(["summary", "full"]).optional().describe("Default summary"),
    }),
    handler: (ctx, i) =>
      searchCards(ctx, {
        ...i,
        q: i.q ?? i.query,
        labels: [...(i.labels ?? []), ...(i.tags ?? [])],
        label_mode: i.label_mode ?? i.label_match_mode,
        limit: i.limit ?? 25,
      }),
  }),
  op({
    name: "search_everything",
    method: "GET",
    path: "/search/all",
    tag: "Meta",
    summary: "Search everything: cards, life-log entries (food, water, workouts, habits, metrics, journal), saved items and habits",
    description:
      "Use this when you don't know where something lives. Every term must match. Life-log entries match on title, notes, item names, meal, or a word for their kind " +
      "('food', 'nutrition', 'calories', 'macros', 'workout', 'gym', 'water', 'weight', 'journal', …). Food results include calories and macros. " +
      "date_from/date_to (inclusive, local days) narrow life-log entries; with a date range and no q you get everything logged on those days.",
    access: "read",
    input: z.object({
      q: z.string().max(500).optional(),
      date_from: date.optional(),
      date_to: date.optional(),
      types: z.array(z.enum(["cards", "logs", "library", "habits"])).max(4).optional().describe("Default all"),
      limit: z.number().int().min(1).max(50).optional().describe("Per type, default 10"),
    }),
    handler: (ctx, i) => searchEverything(ctx, i),
  }),
  op({
    name: "create_card",
    method: "POST",
    path: "/cards",
    tag: "Cards",
    summary: "Create a card",
    description:
      "Target a column with `column_id`, or `board_id` plus optional `column` (name, case-insensitive). With only `board_id` the card goes to the first column. With neither and exactly one board, that board is used.",
    access: "write",
    status: 201,
    input: z.object({
      board_id: z.string().optional(),
      column_id: z.string().optional(),
      column: z.string().optional().describe("Column name, used with board_id"),
      title: z.string().min(1).max(500),
      description: z.string().max(100000).optional().describe("Markdown"),
      labels: labels.optional(),
      priority: priority.optional(),
      assignee: z.string().max(100).nullable().optional().describe("Free text, e.g. 'me' or an agent name"),
      due_on: date.nullable().optional(),
      position: index.optional(),
      reason,
    }),
    handler: (ctx, i) => createCard(ctx, i),
  }),
  op({
    name: "batch_create_cards",
    method: "POST",
    path: "/cards/batch",
    tag: "Cards",
    summary: `Create up to ${MAX_BATCH} cards in one call`,
    description:
      "Every item is validated (board/column exists, not archived) before anything is written. atomic=true (default): if any item is invalid, nothing is created and every item's result explains why. " +
      "atomic=false: valid items are created, invalid ones reported. Results are in input order; client_ref is echoed back. Pass idempotency_key to make retries safe (a repeat returns the first response with replayed=true). " +
      "Items accept column (name) or column_id; status is an alias of column and due_date of due_on.",
    access: "write",
    status: 200,
    input: z.object({
      board_id: z.string().optional().describe("Default board for items"),
      column: z.string().optional().describe("Default column name for items"),
      cards: z
        .array(
          z.object({
            title: z.string().min(1).max(500),
            description: z.string().max(100000).optional(),
            board_id: z.string().optional(),
            column_id: z.string().optional(),
            column: z.string().optional(),
            status: z.string().optional().describe("Alias of column"),
            labels: labels.optional(),
            priority: priority.optional(),
            assignee: z.string().max(100).nullable().optional(),
            due_on: date.nullable().optional(),
            due_date: date.nullable().optional().describe("Alias of due_on"),
            position: index.optional(),
            client_ref: z.string().max(100).optional().describe("Your own id for this item, echoed in its result"),
          }),
        )
        .min(1)
        .max(MAX_BATCH),
      atomic: z.boolean().optional().describe("Default true: all-or-nothing validation"),
      idempotency_key: idempotencyKey,
      detail: z.enum(["summary", "full"]).optional().describe("Card shape in results/cards. Default summary; full = same objects as get_card"),
      reason,
    }),
    handler: (ctx, i) =>
      batchCreateCards(ctx, {
        ...i,
        cards: i.cards.map(({ status, due_date, ...c }) => ({ ...c, column: c.column ?? status, due_on: c.due_on !== undefined ? c.due_on : due_date })),
      }),
  }),
  op({
    name: "batch_update_cards",
    method: "POST",
    path: "/cards/batch-update",
    tag: "Cards",
    summary: `Update or move up to ${MAX_BATCH} cards in one call`,
    description:
      "Each item takes card_id plus any update_card fields, and optionally column/column_id/position to move it. expected_version per item gives optimistic concurrency. " +
      "Validation (card exists, versions match, targets valid, no duplicate cards) runs for every item first; atomic and idempotency_key behave as in batch_create_cards.",
    access: "write",
    input: z.object({
      updates: z
        .array(
          z.object({
            card_id: cardRef,
            title: z.string().min(1).max(500).optional(),
            description: z.string().max(100000).optional(),
            labels: labels.optional(),
            add_labels: labels.optional(),
            remove_labels: labels.optional(),
            priority: priority.optional(),
            assignee: z.string().max(100).nullable().optional(),
            due_on: date.nullable().optional(),
            archived: z.boolean().optional(),
            column_id: z.string().optional(),
            column: z.string().optional().describe("Move to this column (name, on the card's board)"),
            status: z.string().optional().describe("Alias of column"),
            position: index.optional(),
            expected_version: expectedVersion,
            client_ref: z.string().max(100).optional(),
          }),
        )
        .min(1)
        .max(MAX_BATCH),
      atomic: z.boolean().optional().describe("Default true"),
      idempotency_key: idempotencyKey,
      detail: z.enum(["summary", "full"]).optional().describe("Card shape in results/cards. Default summary"),
      reason,
    }),
    handler: (ctx, i) => batchUpdateCards(ctx, { ...i, updates: i.updates.map(({ status, ...u }) => ({ ...u, column: u.column ?? status })) }),
  }),
  op({
    name: "get_card",
    method: "GET",
    path: "/cards/{card_id}",
    tag: "Cards",
    summary: "Get a card with its comments (and optionally full history)",
    access: "read",
    input: z.object({ card_id: cardRef, include_history: z.boolean().optional() }),
    handler: (ctx, i) => getCard(ctx, i.card_id, i),
  }),
  op({
    name: "update_card",
    method: "PATCH",
    path: "/cards/{card_id}",
    tag: "Cards",
    summary: "Edit, archive or restore a card",
    description: "Only provided fields change. `labels` replaces the set; `add_labels`/`remove_labels` edit it incrementally. Use move_card to change column or order.",
    access: "write",
    input: z.object({
      card_id: cardRef,
      title: z.string().min(1).max(500).optional(),
      description: z.string().max(100000).optional(),
      labels: labels.optional(),
      add_labels: labels.optional(),
      remove_labels: labels.optional(),
      priority: priority.optional(),
      assignee: z.string().max(100).nullable().optional(),
      due_on: date.nullable().optional(),
      archived: z.boolean().optional(),
      expected_version: expectedVersion,
      reason,
    }),
    handler: (ctx, i) => updateCard(ctx, i),
  }),
  op({
    name: "add_card_labels",
    method: "POST",
    path: "/cards/{card_id}/labels",
    tag: "Labels",
    summary: "Add labels to a card (safe under concurrent edits)",
    description:
      "Set-union with the card's current labels, applied as compare-and-swap with automatic retry, so concurrent taggers never lose each other's labels. Already-present labels are a no-op (changed=false, no history event). Case-insensitive; first spelling kept.",
    access: "write",
    input: z.object({ card_id: cardRef, labels: z.array(z.string().min(1).max(64)).min(1).max(50), reason }),
    handler: (ctx, i) => mutateLabels(ctx, { ...i, mode: "add" }),
  }),
  op({
    name: "remove_card_labels",
    method: "DELETE",
    path: "/cards/{card_id}/labels",
    tag: "Labels",
    summary: "Remove labels from a card (safe under concurrent edits)",
    description: "Removes the given labels (case-insensitive) using compare-and-swap with retry. Absent labels are a no-op (changed=false).",
    access: "write",
    input: z.object({ card_id: cardRef, labels: z.array(z.string().min(1).max(64)).min(1).max(50), reason }),
    handler: (ctx, i) => mutateLabels(ctx, { ...i, mode: "remove" }),
  }),
  op({
    name: "move_card",
    method: "POST",
    path: "/cards/{card_id}/move",
    tag: "Cards",
    summary: "Move a card to another column, board or position",
    description: "Give `column_id`, or `column` (name) on the card's board (or on `board_id`). Moving into a done column marks the card completed.",
    access: "write",
    input: z.object({
      card_id: cardRef,
      column_id: z.string().optional(),
      column: z.string().optional().describe("Target column name"),
      board_id: z.string().optional(),
      position: index.optional(),
      expected_version: expectedVersion,
      reason,
    }),
    handler: (ctx, i) => moveCard(ctx, i),
  }),
  op({
    name: "get_card_history",
    method: "GET",
    path: "/cards/{card_id}/history",
    tag: "Cards",
    summary: "Full change history of a card, oldest first",
    description: "Every create/update/move/archive/comment with actor, before/after snapshots, reason and review status.",
    access: "read",
    input: z.object({ card_id: cardRef }),
    handler: (ctx, i) => cardHistory(ctx, i.card_id),
  }),

  // ------------------------------------------------------------------ labels
  op({
    name: "list_labels",
    method: "GET",
    path: "/labels",
    tag: "Labels",
    summary: "List labels in use, with counts and display colours",
    description:
      "Labels are free-form strings on cards, matched case-insensitively. Each comes with a deterministic colour (or a custom hue set via update_label): " +
      "color/text_color for light themes, dark_color/dark_text_color for dark themes.",
    access: "read",
    input: z.object({ board_id: z.string().optional(), include_archived: z.boolean().optional() }),
    handler: (ctx, i) => listLabels(ctx, i),
  }),
  op({
    name: "update_label",
    method: "PATCH",
    path: "/labels/{name}",
    tag: "Labels",
    summary: "Rename/merge a label everywhere, or set its colour",
    description:
      "rename_to renames the label on every card that has it (merging into an existing label if one matches); each card change is recorded in history. hue (0–359) sets a custom colour; null resets to the default.",
    access: "write",
    input: z.object({
      name: z.string().min(1).max(64),
      rename_to: z.string().min(1).max(64).optional(),
      hue: z.number().int().min(0).max(359).nullable().optional(),
      board_id: z.string().optional().describe("Limit a rename to one board"),
      reason,
    }),
    handler: (ctx, i) => updateLabel(ctx, i),
  }),

  // ------------------------------------------------------------------ comments
  op({
    name: "list_comments",
    method: "GET",
    path: "/cards/{card_id}/comments",
    tag: "Comments",
    summary: "List comments on a card",
    access: "read",
    input: z.object({ card_id: cardRef, include_deleted: z.boolean().optional() }),
    handler: (ctx, i) => listComments(ctx, i),
  }),
  op({
    name: "add_comment",
    method: "POST",
    path: "/cards/{card_id}/comments",
    tag: "Comments",
    summary: "Comment on a card",
    description: "Good for agents to log progress notes, findings or questions on a task.",
    access: "write",
    status: 201,
    input: z.object({ card_id: cardRef, body: z.string().min(1).max(50000).describe("Markdown"), reason }),
    handler: (ctx, i) => addComment(ctx, i),
  }),
  op({
    name: "delete_comment",
    method: "DELETE",
    path: "/comments/{comment_id}",
    tag: "Comments",
    summary: "Delete a comment (soft; kept in history)",
    access: "write",
    input: z.object({ comment_id: z.string(), reason }),
    handler: (ctx, i) => deleteComment(ctx, i),
  }),

  // ------------------------------------------------------------------ history
  op({
    name: "list_events",
    method: "GET",
    path: "/events",
    tag: "History",
    summary: "Activity log across everything",
    description:
      "Newest first, paginate with `before_seq`. To tail new activity, pass `after_seq` (returns oldest first). Filter by board, card, entity, actor, session or review status.",
    access: "read",
    input: z.object({
      board_id: z.string().optional(),
      card_id: z.string().optional().describe("Card id, number or #ref"),
      entity_id: z.string().optional(),
      entity_type: z.enum(["board", "column", "card", "comment", "token", "log", "library", "habit"]).optional(),
      actor_id: z.string().optional(),
      actor_kind: z.enum(["owner", "human", "agent"]).optional(),
      session_id: z.string().optional(),
      review_status: z.enum(["none", "pending", "approved", "rejected"]).optional(),
      since: z.string().optional().describe("ISO timestamp"),
      before_seq: z.number().int().optional(),
      after_seq: z.number().int().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    handler: (ctx, i) => listEvents(ctx, i),
  }),
  op({
    name: "get_event",
    method: "GET",
    path: "/events/{event_id}",
    tag: "History",
    summary: "Get one history event",
    access: "read",
    input: z.object({ event_id: z.string() }),
    handler: (ctx, i) => getEvent(ctx, i.event_id),
  }),
  op({
    name: "revert_event",
    method: "POST",
    path: "/events/{event_id}/revert",
    tag: "History",
    summary: "Undo a change by restoring its before-state",
    description: "Refuses with 409 if the entity changed afterwards, unless force=true. The revert itself is recorded as a new event.",
    access: "human",
    input: z.object({ event_id: z.string(), force: z.boolean().optional(), reason }),
    handler: (ctx, i) => revertEvent(ctx, i),
  }),

  // ------------------------------------------------------------------ reviews
  op({
    name: "list_reviews",
    method: "GET",
    path: "/reviews",
    tag: "Sign-off",
    summary: "Changes awaiting sign-off",
    description: "Pending changes made by agent tokens, plus a summary grouped by agent and session.",
    access: "read",
    input: z.object({
      board_id: z.string().optional(),
      actor_id: z.string().optional(),
      session_id: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    handler: (ctx, i) => listReviews(ctx, i),
  }),
  op({
    name: "approve_changes",
    method: "POST",
    path: "/reviews/approve",
    tag: "Sign-off",
    summary: "Sign off on agent changes",
    description: "Select by event_ids, session_id, actor_id or card_id (combinable), or all=true for everything pending.",
    access: "human",
    input: z.object({
      event_ids: z.array(z.string()).max(500).optional(),
      session_id: z.string().optional(),
      actor_id: z.string().optional(),
      card_id: z.string().optional(),
      all: z.boolean().optional(),
      note: z.string().max(2000).optional(),
    }),
    handler: (ctx, i) => approveChanges(ctx, i),
  }),
  op({
    name: "reject_changes",
    method: "POST",
    path: "/reviews/reject",
    tag: "Sign-off",
    summary: "Reject agent changes (and revert them by default)",
    description: "Marks selected pending changes rejected and, unless revert=false, undoes them newest-first. Reverts that conflict with later edits are reported in revert_errors (use force=true to overwrite).",
    access: "human",
    input: z.object({
      event_ids: z.array(z.string()).max(500).optional(),
      session_id: z.string().optional(),
      actor_id: z.string().optional(),
      card_id: z.string().optional(),
      all: z.boolean().optional(),
      note: z.string().max(2000).optional(),
      revert: z.boolean().optional().describe("Default true"),
      force: z.boolean().optional(),
    }),
    handler: (ctx, i) => rejectChanges(ctx, i),
  }),

  // ------------------------------------------------------------------ tokens
  op({
    name: "list_tokens",
    method: "GET",
    path: "/tokens",
    tag: "Tokens",
    summary: "List API and agent tokens",
    access: "human",
    input: z.object({ include_revoked: z.boolean().optional() }),
    handler: (ctx, i) => listTokens(ctx, i),
  }),
  op({
    name: "create_token",
    method: "POST",
    path: "/tokens",
    tag: "Tokens",
    summary: "Create an API or agent token",
    description:
      "Returns the secret once. `kind: agent` tokens require sign-off on every change by default; `kind: human` tokens (e.g. for your own scripts or apps) don't, and can review.",
    access: "human",
    status: 201,
    input: z.object({
      name: z.string().min(1).max(100).describe("Shown as the author of changes, e.g. 'Claude Code' or 'iPhone app'"),
      kind: z.enum(["agent", "human"]),
      scope: z.enum(["read", "write"]).optional().describe("Default write"),
      requires_review: z.boolean().optional().describe("Default: true for agents, false for humans"),
      can_skip_review: z.boolean().optional().describe("Allow this token to pass skip_review: true on writes. Default false"),
    }),
    handler: (ctx, i) => createToken(ctx, i),
  }),
  op({
    name: "update_token",
    method: "PATCH",
    path: "/tokens/{token_id}",
    tag: "Tokens",
    summary: "Rename a token or change its scope / sign-off requirement",
    access: "human",
    input: z.object({
      token_id: z.string(),
      name: z.string().min(1).max(100).optional(),
      scope: z.enum(["read", "write"]).optional(),
      requires_review: z.boolean().optional(),
      can_skip_review: z.boolean().optional(),
    }),
    handler: (ctx, i) => updateToken(ctx, i),
  }),
  op({
    name: "revoke_token",
    method: "DELETE",
    path: "/tokens/{token_id}",
    tag: "Tokens",
    summary: "Revoke a token",
    access: "human",
    input: z.object({ token_id: z.string() }),
    handler: (ctx, i) => revokeToken(ctx, i),
  }),

  // ------------------------------------------------------------------ today, days, progress (#62, #66, #67)
  op({
    name: "get_today",
    method: "GET",
    path: "/today",
    tag: "Meta",
    summary: "Everything about today in one call: tasks, habits, nutrition vs targets, workouts, journal",
    description:
      "Start here. Overdue / due today / due tomorrow / in-progress tasks (columns with status category in_progress) and tasks completed today; habits still due and done; nutrition so far with targets and what's remaining; water; workouts; " +
      "metrics; today's journal; recent entries; and how many changes await sign-off. Also available as the MCP resource relay://today.",
    access: "read",
    input: z.object({}),
    handler: (ctx) => getToday(ctx),
  }),
  op({
    name: "get_day",
    method: "GET",
    path: "/days/{date}",
    tag: "Life log",
    summary: "One day's timeline: tasks completed/created/commented, every log entry, habits, totals, journal",
    description: "Answers 'what did I do on Tuesday?'. date is YYYY-MM-DD in your time zone (or 'today').",
    access: "read",
    input: z.object({ date: z.string().describe("YYYY-MM-DD or 'today'") }),
    handler: (ctx, i) => getDay(ctx, { date: i.date === "today" ? undefined : i.date }),
  }),
  op({
    name: "write_journal",
    method: "POST",
    path: "/journal",
    tag: "Life log",
    summary: "Write in the day's journal (appends by default), set the day's mood or intention",
    description:
      "One journal entry per day. Text is appended to that day's entry unless append is false (replace). " +
      "Optional mood 1-5 (null clears it). Optional intention: one short line on what would make the day good (replaces the previous one; empty string clears it). " +
      "At least one of text, mood or intention is required.",
    access: "write",
    input: z.object({
      text: z.string().min(1).max(20000).optional(),
      date: date.optional(),
      mood: z.number().int().min(1).max(5).nullable().optional().describe("1-5; null clears it"),
      intention: z.string().max(280).optional().describe("The day's intention; \"\" clears it"),
      append: z.boolean().optional().describe("Default true"),
      reason,
    }),
    handler: (ctx, i) => writeJournal(ctx, i),
  }),
  op({
    name: "get_progress",
    method: "GET",
    path: "/progress",
    tag: "Life log",
    summary: "Longer-range progress: metric trends, weekly nutrition and training, personal records, habit completion",
    description:
      "Default range: the last 90 days. metrics: each metric (e.g. weight) as daily points with a 7-day trailing average and the change over the range (pass metric to pick one). " +
      "weekly: per week (Mon start) average calories/protein over logged days, workouts, minutes, volume. personal_records: heaviest set and best estimated 1RM per exercise (all time; new_in_range flags recent ones). habits: completion rate.",
    access: "read",
    input: z.object({ date_from: date.optional(), date_to: date.optional(), metric: z.string().max(64).optional() }),
    handler: (ctx, i) => getProgress(ctx, i),
  }),
  op({
    name: "get_weekly_report",
    method: "GET",
    path: "/reports/weekly",
    tag: "Life log",
    summary: "This week vs last week, with highlights",
    description: "Week = Monday–Sunday containing week_of (default today). Nutrition vs targets, training, weight trend, habit completion, tasks completed, new personal records, and plain-language highlights.",
    access: "read",
    input: z.object({ week_of: date.optional() }),
    handler: (ctx, i) => weeklyReport(ctx, i),
  }),

  // ------------------------------------------------------------------ life log (#61)
  // Specific paths (/logs/summary, /logs/settings, …) are listed before /logs/{log_id} so they win routing.
  op({
    name: "get_fitness_summary",
    method: "GET",
    path: "/logs/summary",
    tag: "Life log",
    summary: "Daily totals and progress: nutrition, water, workouts, habits, metrics",
    description:
      "Per-day roll-up for a date range (default: the last 7 days ending today in your time zone; pass date for a single day). Includes nutrition totals (calories, macros, micronutrients), water, workout count/minutes/volume, habits, metrics, averages, and progress against your targets.",
    access: "read",
    input: z.object({
      date: date.optional().describe("Single day shortcut"),
      date_from: date.optional().describe("Inclusive"),
      date_to: date.optional().describe("Inclusive; default today"),
    }),
    handler: (ctx, i) => getSummary(ctx, i),
  }),
  op({
    name: "get_exercise_history",
    method: "GET",
    path: "/logs/exercises/history",
    tag: "Life log",
    summary: "Progress for one exercise: sets per session, top set, estimated 1RM",
    access: "read",
    input: z.object({ exercise: z.string().min(1).max(120).describe("Exercise name, case-insensitive (e.g. 'Bench press')"), limit: z.number().int().min(1).max(200).optional() }),
    handler: (ctx, i) => exerciseHistory(ctx, i),
  }),
  op({
    name: "get_log_settings",
    method: "GET",
    path: "/logs/settings",
    tag: "Life log",
    summary: "Time zone, daily targets and agent sign-off setting for the life log",
    access: "read",
    input: z.object({}),
    handler: async (ctx) => {
      const s = await getLogSettings(ctx.db);
      return { ...s, effective_timezone: s.timezone ?? "UTC" };
    },
  }),
  op({
    name: "update_log_settings",
    method: "PATCH",
    path: "/logs/settings",
    tag: "Life log",
    summary: "Set the time zone, daily targets, or whether agent log entries skip sign-off",
    description:
      "timezone: IANA name used to group entries into days. targets: daily goals (calories, protein_g, carbs_g, fat_g, fiber_g, sugar_g, sodium_mg, water_ml) and weekly ones (workouts_per_week, workout_minutes_per_week); null removes one. agent_auto_approve (humans only): agent log entries are recorded as auto-approved instead of queued for sign-off.",
    access: "write",
    input: z.object({
      timezone: z.string().max(64).nullable().optional(),
      targets: z
        .object(
          Object.fromEntries([...NUTRIENTS, "water_ml", "workouts_per_week", "workout_minutes_per_week"].map((k) => [k, z.number().nonnegative().nullable().optional()])),
        )
        .strict()
        .optional(),
      agent_auto_approve: z.boolean().optional(),
    }),
    handler: (ctx, i) => updateLogSettings(ctx, i),
  }),
  op({
    name: "log_nutrition",
    method: "POST",
    path: "/logs/food",
    tag: "Life log",
    summary: "Log food or drink with calories, macros and micronutrients",
    description:
      "Either items (each with its own nutrients; totals are summed) or a single `name` plus nutrients. Explicit top-level nutrients override item sums. Time: occurred_at (ISO) or date (YYYY-MM-DD), default now.",
    access: "write",
    status: 201,
    input: z.object({
      meal: z.enum(["breakfast", "lunch", "dinner", "snack", "drink", "other"]).optional(),
      name: z.string().min(1).max(200).optional().describe("Single-item shortcut instead of items"),
      quantity: z.number().nonnegative().optional(),
      unit: z.string().max(32).optional(),
      items: z.array(foodItem).max(50).optional(),
      ...Object.fromEntries(NUTRIENTS.map((k) => [k, z.number().nonnegative().optional()])),
      micros: z.record(z.string(), z.number().nonnegative()).optional(),
      title: z.string().max(300).optional(),
      occurred_at: z.string().optional(),
      date: date.optional(),
      notes: z.string().max(10000).optional(),
      tags: z.array(z.string().min(1).max(64)).max(50).optional(),
      card_id: z.string().optional(),
      ...logWriteOpts,
      reason,
    }),
    handler: (ctx, i: any) => {
      const { meal, name, quantity, unit, items, micros, title, occurred_at, date: d, notes, tags, card_id, reason: r, idempotency_key, source, external_id, allow_duplicate } = i;
      const nutrients = Object.fromEntries(NUTRIENTS.filter((k) => i[k] !== undefined).map((k) => [k, i[k]]));
      if (!items?.length && !name) throw new ApiError("validation_error", "Provide items, or a name for a single item");
      const data = items?.length ? { meal, items, micros, ...nutrients } : { meal, items: [{ name, quantity, unit, micros, ...nutrients }] };
      return createLog(ctx, { kind: "food", title, data, occurred_at, date: d, notes, tags, card_id, reason: r, source, external_id, allow_duplicate });
    },
  }),
  op({
    name: "log_water",
    method: "POST",
    path: "/logs/water",
    tag: "Life log",
    summary: "Log water intake",
    access: "write",
    status: 201,
    input: z.object({
      amount: z.number().positive().max(20000),
      unit: z.enum(["ml", "l", "oz", "cup"]).optional().describe("Default ml. oz = US fl oz, cup = 240 ml"),
      occurred_at: z.string().optional(),
      date: date.optional(),
      notes: z.string().max(10000).optional(),
      ...logWriteOpts,
      reason,
    }),
    handler: (ctx, i) => {
      const factor = { ml: 1, l: 1000, oz: 29.5735, cup: 240 }[i.unit ?? "ml"];
      return createLog(ctx, { kind: "water", data: { amount_ml: Math.round(i.amount * factor) }, occurred_at: i.occurred_at, date: i.date, notes: i.notes, reason: i.reason, source: i.source, external_id: i.external_id, allow_duplicate: i.allow_duplicate });
    },
  }),
  op({
    name: "log_workout",
    method: "POST",
    path: "/logs/workout",
    tag: "Life log",
    summary: "Log a workout with exercises, sets, reps and weight",
    description: "Weights may be kg or lb per set (normalised to weight_kg); volume_kg and set_count are computed.",
    access: "write",
    status: 201,
    input: z.object({
      title: z.string().max(300).optional(),
      type: z.enum(["strength", "cardio", "mobility", "sport", "other"]).optional(),
      duration_min: z.number().nonnegative().max(1440).optional(),
      calories_burned: z.number().nonnegative().optional(),
      distance_km: z.number().nonnegative().optional(),
      avg_hr: z.number().nonnegative().max(300).optional(),
      exercises: z.array(workoutExercise).max(50).optional(),
      occurred_at: z.string().optional(),
      date: date.optional(),
      notes: z.string().max(10000).optional(),
      tags: z.array(z.string().min(1).max(64)).max(50).optional(),
      card_id: z.string().optional(),
      ...logWriteOpts,
      reason,
    }),
    handler: (ctx, i) => {
      const { title, occurred_at, date: d, notes, tags, card_id, reason: r, idempotency_key, source, external_id, allow_duplicate, skip_review: _s, ...data } = i as any;
      return createLog(ctx, { kind: "workout", title, data, occurred_at, date: d, notes, tags, card_id, reason: r, source, external_id, allow_duplicate });
    },
  }),
  op({
    name: "log_entry",
    method: "POST",
    path: "/logs",
    tag: "Life log",
    summary: "Log anything: food, water, workout, habit, metric, or a custom kind",
    description:
      "Generic life-log entry. Known kinds validate `data`: " +
      Object.values(KIND_DESCRIPTIONS).join("; ") +
      ". Any other lowercase kind (sleep, mood, journal, …) accepts free-form object data. Link to a card with card_id.",
    access: "write",
    status: 201,
    input: z.object({
      kind: z.string().min(1).max(32),
      title: z.string().max(300).optional().describe("Defaults to a summary of the data"),
      data: z.record(z.string(), z.unknown()).optional(),
      occurred_at: z.string().optional().describe("ISO 8601; default now"),
      date: date.optional().describe("Calendar day (in your time zone) if no exact time"),
      notes: z.string().max(10000).optional(),
      tags: z.array(z.string().min(1).max(64)).max(50).optional(),
      card_id: z.string().optional().describe("Link to a card (id, number or #ref)"),
      ...logWriteOpts,
      reason,
    }),
    handler: (ctx, i) => createLog(ctx, i),
  }),
  op({
    name: "batch_log",
    method: "POST",
    path: "/logs/batch",
    tag: "Life log",
    summary: `Log up to ${MAX_LOG_BATCH} entries at once (imports, syncs, catch-up)`,
    description:
      "Each entry takes the same fields as log_entry (kind, title, data, occurred_at/date, notes, tags, card_id, source, external_id). All entries are validated and planned first, then written in a single transaction. " +
      "atomic (default true): any invalid entry or likely duplicate means nothing is written. Per-entry status: created | updated | unchanged | kept_deleted (you deleted it, so a sync won't bring it back). " +
      "For syncs from another app, set source + external_id so re-running never duplicates. " +
      "`deletes` removes entries by (source, external_id), e.g. samples deleted in Apple Health: status deleted | not_found | already_deleted, in delete_results. Soft delete, revertible like delete_log. " +
      "dry_run previews without writing.",
    access: "write",
    input: z.object({
      entries: z
        .array(
          z.object({
            kind: z.string().min(1).max(32),
            title: z.string().max(300).optional(),
            data: z.record(z.string(), z.unknown()).optional(),
            occurred_at: z.string().optional(),
            date: date.optional(),
            notes: z.string().max(10000).optional(),
            tags: z.array(z.string().min(1).max(64)).max(50).optional(),
            card_id: z.string().optional(),
            source: z.string().min(1).max(64).optional(),
            external_id: z.string().min(1).max(200).optional(),
          }),
        )
        .max(MAX_LOG_BATCH)
        .optional(),
      deletes: z
        .array(z.object({ source: z.string().min(1).max(64).optional(), external_id: z.string().min(1).max(200) }))
        .max(MAX_LOG_BATCH)
        .optional()
        .describe("Delete entries by (source, external_id); source defaults to the top-level source"),
      source: z.string().min(1).max(64).optional().describe("Default source for entries and deletes"),
      atomic: z.boolean().optional(),
      allow_duplicate: z.boolean().optional(),
      dry_run: z.boolean().optional(),
      idempotency_key: idempotencyKey,
      reason,
    }),
    handler: (ctx, i) => batchLog(ctx, { ...i, entries: (i.entries ?? []).map((e) => ({ ...e, reason: i.reason })) }),
  }),
  op({
    name: "import_logs",
    method: "POST",
    path: "/logs/import",
    tag: "Life log",
    summary: "Import life-log entries from CSV",
    description:
      "One row per entry. Columns: date, time or occurred_at, kind (or pass kind for the whole file), title, notes, tags (; separated), external_id, and per kind: " +
      "food → calories, protein_g, carbs_g, fat_g, fiber_g, sugar_g, sodium_mg, meal, quantity, unit; water → amount_ml or amount + unit; workout → type, duration_min, calories_burned, distance_km; " +
      "habit → habit, done, value, unit; metric → name, value, unit; other kinds → remaining columns become data. Rows without external_id get one from their content, so importing a file twice changes nothing. " +
      `Up to ${MAX_LOG_BATCH} rows per call; use dry_run to preview.`,
    access: "write",
    input: z.object({
      csv: z.string().min(1).max(1_000_000),
      kind: z.string().max(32).optional(),
      source: z.string().min(1).max(64).optional().describe("Default 'csv'"),
      dry_run: z.boolean().optional(),
      atomic: z.boolean().optional(),
      allow_duplicate: z.boolean().optional(),
    }),
    handler: (ctx, i) => importLogs(ctx, i),
  }),
  // ---- library (#64)
  op({
    name: "list_library",
    method: "GET",
    path: "/library",
    tag: "Life log",
    summary: "Saved foods, meals and workout templates (most used first)",
    description: "Also returns recent_unsaved: foods/workouts logged in the last 30 days that aren't in the library yet (save one with save_to_library from_log_id).",
    access: "read",
    input: z.object({ kind: z.enum(LIBRARY_KINDS).optional(), q: z.string().max(200).optional(), include_archived: z.boolean().optional() }),
    handler: (ctx, i) => listLibrary(ctx, i),
  }),
  op({
    name: "save_to_library",
    method: "POST",
    path: "/library",
    tag: "Life log",
    summary: "Save a food, meal or workout template for reuse",
    description:
      "kind food: data is one item with nutrients per serving ({quantity?, unit?, calories?, protein_g?, …}). kind meal: {meal?, items: [...]}. kind workout: {type?, duration_min?, exercises: [...]}. " +
      "Or pass from_log_id to save something already logged (kind is inferred). aliases let agents find it by other names ('usual breakfast').",
    access: "write",
    status: 201,
    input: z.object({
      kind: z.enum(LIBRARY_KINDS).optional(),
      name: z.string().min(1).max(120),
      data: z.record(z.string(), z.unknown()).optional(),
      from_log_id: z.string().optional(),
      aliases: z.array(z.string().min(1).max(120)).max(20).optional(),
      notes: z.string().max(5000).optional(),
      reason,
    }),
    handler: (ctx, i) => saveToLibrary(ctx, i),
  }),
  op({
    name: "update_library_item",
    method: "PATCH",
    path: "/library/{item_id}",
    tag: "Life log",
    summary: "Edit, rename, archive or restore a saved item",
    access: "write",
    input: z.object({
      item_id: z.string(),
      name: z.string().min(1).max(120).optional(),
      data: z.record(z.string(), z.unknown()).optional(),
      aliases: z.array(z.string().min(1).max(120)).max(20).optional(),
      notes: z.string().max(5000).optional(),
      archived: z.boolean().optional(),
      reason,
    }),
    handler: (ctx, i) => updateLibraryItem(ctx, i),
  }),
  op({
    name: "log_saved",
    method: "POST",
    path: "/logs/saved",
    tag: "Life log",
    summary: "Log a saved food, meal or workout by name",
    description: "Finds the item by name or alias (case-insensitive) or item_id. servings scales every nutrient. Same duplicate protection and options as the other log tools.",
    access: "write",
    status: 201,
    input: z.object({
      name: z.string().min(1).max(120).optional(),
      item_id: z.string().optional(),
      kind: z.enum(LIBRARY_KINDS).optional().describe("Only needed if a name matches items of several kinds"),
      servings: z.number().positive().max(50).optional().describe("Default 1"),
      meal: z.enum(["breakfast", "lunch", "dinner", "snack", "drink", "other"]).optional(),
      duration_min: z.number().nonnegative().max(1440).optional().describe("Workout templates: override duration"),
      occurred_at: z.string().optional(),
      date: date.optional(),
      notes: z.string().max(10000).optional(),
      tags: z.array(z.string().min(1).max(64)).max(50).optional(),
      card_id: z.string().optional(),
      ...logWriteOpts,
      reason,
    }),
    handler: (ctx, i) => logSaved(ctx, i),
  }),

  // ---- habits (#63)
  op({
    name: "list_habits",
    method: "GET",
    path: "/habits",
    tag: "Life log",
    summary: "Habits with today's status, streaks and the last 14 days",
    description: "today.due is true when the habit still needs doing today (daily/weekdays: scheduled and not done; weekly: under its weekly count and not done today).",
    access: "read",
    input: z.object({ date: date.optional().describe("Default today in your time zone"), include_archived: z.boolean().optional() }),
    handler: (ctx, i) => habitStatuses(ctx, i),
  }),
  op({
    name: "create_habit",
    method: "POST",
    path: "/habits",
    tag: "Life log",
    summary: "Create a habit",
    description: "schedule: daily (default), weekdays (with weekdays: ['mon','wed','fri'] or 0-6), or weekly (with times_per_week). Optional target_value + unit (e.g. 8 glasses): a check-in reaching the target counts as done.",
    access: "write",
    status: 201,
    input: z.object({
      name: z.string().min(1).max(100),
      description: z.string().max(2000).optional(),
      schedule: z.enum(SCHEDULES).optional(),
      times_per_week: z.number().int().min(1).max(7).nullable().optional(),
      weekdays: z.array(z.union([z.number().int().min(0).max(6), z.string().min(2).max(9)])).max(7).optional(),
      target_value: z.number().positive().nullable().optional(),
      unit: z.string().max(32).nullable().optional(),
      reason,
    }),
    handler: (ctx, i) => createHabit(ctx, i),
  }),
  op({
    name: "update_habit",
    method: "PATCH",
    path: "/habits/{habit}",
    tag: "Life log",
    summary: "Edit, archive or restore a habit",
    access: "write",
    input: z.object({
      habit: z.string().describe("Habit id or exact name"),
      name: z.string().min(1).max(100).optional(),
      description: z.string().max(2000).optional(),
      schedule: z.enum(SCHEDULES).optional(),
      times_per_week: z.number().int().min(1).max(7).nullable().optional(),
      weekdays: z.array(z.union([z.number().int().min(0).max(6), z.string().min(2).max(9)])).max(7).optional(),
      target_value: z.number().positive().nullable().optional(),
      unit: z.string().max(32).nullable().optional(),
      archived: z.boolean().optional(),
      reason,
    }),
    handler: (ctx, i) => updateHabit(ctx, i),
  }),
  op({
    name: "check_habit",
    method: "POST",
    path: "/habits/check",
    tag: "Life log",
    summary: "Check in a habit for today (or a date)",
    description:
      "One check-in per habit per day: checking again updates it, so agents never double-count. done defaults to true (or to value ≥ target when the habit has a target). add: true adds value to today's (e.g. +1 glass). done: false records a skip. undo: true removes that day's check-in entirely (entry is then null; revertible like delete_log).",
    access: "write",
    input: z.object({
      habit: z.string().min(1).describe("Habit id or exact name"),
      date: date.optional(),
      done: z.boolean().optional(),
      value: z.number().optional(),
      add: z.boolean().optional(),
      undo: z.boolean().optional().describe("Remove the check-in for that day (back to not done, rather than a recorded skip)"),
      notes: z.string().max(5000).optional(),
      reason,
    }),
    handler: (ctx, i) => checkHabit(ctx, i),
  }),

  op({
    name: "list_logs",
    method: "GET",
    path: "/logs",
    tag: "Life log",
    summary: "List life-log entries",
    description: "Filter by kind(s), inclusive date range (local days), text (title/notes/data), tags, or linked card. Newest first by default.",
    access: "read",
    input: z.object({
      kind: z.union([z.string(), z.array(z.string()).max(20)]).optional(),
      date_from: date.optional(),
      date_to: date.optional(),
      q: z.string().max(500).optional(),
      tags: z.array(z.string()).max(20).optional(),
      card_id: z.string().optional(),
      include_deleted: z.boolean().optional(),
      order: z.enum(["asc", "desc"]).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
    }),
    handler: (ctx, i) => listLogs(ctx, i),
  }),
  op({
    name: "get_log",
    method: "GET",
    path: "/logs/{log_id}",
    tag: "Life log",
    summary: "Get one life-log entry",
    access: "read",
    input: z.object({ log_id: z.string() }),
    handler: (ctx, i) => getLog(ctx, i.log_id),
  }),
  op({
    name: "update_log",
    method: "PATCH",
    path: "/logs/{log_id}",
    tag: "Life log",
    summary: "Edit a life-log entry",
    description: "data replaces the entry's data and is re-validated for its kind.",
    access: "write",
    input: z.object({
      log_id: z.string(),
      title: z.string().max(300).optional(),
      data: z.record(z.string(), z.unknown()).optional(),
      occurred_at: z.string().optional(),
      date: date.optional(),
      notes: z.string().max(10000).optional(),
      tags: z.array(z.string().min(1).max(64)).max(50).optional(),
      card_id: z.string().nullable().optional(),
      expected_version: expectedVersion,
      reason,
    }),
    handler: (ctx, i) => updateLog(ctx, i),
  }),
  op({
    name: "delete_log",
    method: "DELETE",
    path: "/logs/{log_id}",
    tag: "Life log",
    summary: "Delete (or restore) a life-log entry; kept in history",
    access: "write",
    input: z.object({ log_id: z.string(), restore: z.boolean().optional(), reason }),
    handler: (ctx, i) => deleteLog(ctx, i),
  }),

  // ------------------------------------------------------------------ webhooks
  op({
    name: "list_webhooks",
    method: "GET",
    path: "/webhooks",
    tag: "Webhooks",
    summary: "List webhooks",
    description: "Inbound (create cards from POSTs), outbound (notify a URL when cards enter columns) and GitHub (link PRs to cards). Secrets are never returned here.",
    access: "human",
    input: z.object({ include_revoked: z.boolean().optional() }),
    handler: (ctx, i) => listWebhooks(ctx, ctx.origin ?? "", i),
  }),
  op({
    name: "create_webhook",
    method: "POST",
    path: "/webhooks",
    tag: "Webhooks",
    summary: "Create a webhook (secret returned once)",
    description:
      "kind=inbound: needs board_id; config {column?, labels?, requires_review?}. Senders POST JSON {title, description?, tags?, source?, priority?, due_on?, delivery_id?} to the returned endpoint, " +
      "signed with X-Relay-Timestamp + X-Relay-Signature: sha256=HMAC(secret, `${timestamp}.${body}`), or with Authorization: Bearer <secret>. " +
      "kind=outbound: config {url, columns: [column names or ids]}; board_id optional (limits to one board). Relay POSTs a signed card.entered_column payload whenever a card is created in or moved into one of those columns, retrying with backoff. " +
      "kind=github: add the returned endpoint + secret as a GitHub webhook (content type application/json; events: pull requests, pull request reviews). PRs whose branch, title or body mention relay-123 are linked to card #123; " +
      "config {repos?, on_open?, on_ready_for_review?, on_review_approved?, on_changes_requested?, on_merge?, on_close?, comment?} maps PR events to column names.",
    access: "human",
    status: 201,
    input: z.object({
      kind: z.enum(["inbound", "outbound", "github"]),
      name: z.string().min(1).max(100),
      board_id: z.string().nullable().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    }),
    handler: (ctx, i) => createWebhook(ctx, ctx.origin ?? "", i),
  }),
  op({
    name: "update_webhook",
    method: "PATCH",
    path: "/webhooks/{webhook_id}",
    tag: "Webhooks",
    summary: "Update, disable/enable, or rotate the secret of a webhook",
    description: "config is merged into the existing config. rotate_secret=true returns a new secret once; the old one stops working immediately.",
    access: "human",
    input: z.object({
      webhook_id: z.string(),
      name: z.string().min(1).max(100).optional(),
      board_id: z.string().nullable().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      active: z.boolean().optional(),
      rotate_secret: z.boolean().optional(),
    }),
    handler: (ctx, i) => updateWebhook(ctx, ctx.origin ?? "", i),
  }),
  op({
    name: "list_webhook_deliveries",
    method: "GET",
    path: "/webhooks/deliveries",
    tag: "Webhooks",
    summary: "Delivery log (inbound and outbound), newest first",
    description: "Statuses: outbound pending → delivered, or dead after retries/permanent errors; inbound processed, ignored, rejected (bad signature) or duplicate.",
    access: "human",
    input: z.object({
      webhook_id: z.string().optional(),
      status: z.string().optional(),
      before: z.string().optional().describe("ISO timestamp cursor"),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    handler: (ctx, i) => listDeliveries(ctx, i),
  }),
  op({
    name: "retry_webhook_delivery",
    method: "POST",
    path: "/webhooks/deliveries/{delivery_id}/retry",
    tag: "Webhooks",
    summary: "Retry an outbound delivery now (including dead ones)",
    access: "human",
    input: z.object({ delivery_id: z.string() }),
    handler: (ctx, i) => retryDelivery(ctx, i),
  }),

  // ------------------------------------------------------------------ export  // ------------------------------------------------------------------ export
  op({
    name: "export_data",
    method: "GET",
    path: "/export",
    tag: "Meta",
    summary: "Export everything as JSON",
    description: "Boards, columns, cards (incl. archived), comments, the life log and its settings. Pass include_events=true for the full history log too.",
    access: "human",
    input: z.object({ include_events: z.boolean().optional() }),
    handler: async (ctx, i) => {
      const q = (sql: string) => ctx.db.prepare(sql);
      const stmts = [
        q(`SELECT * FROM boards ORDER BY position`),
        q(`SELECT * FROM columns ORDER BY board_id, position`),
        q(`SELECT * FROM cards ORDER BY number`),
        q(`SELECT * FROM comments ORDER BY created_at`),
        q(`SELECT * FROM logs ORDER BY occurred_at`),
      ];
      if (i.include_events) stmts.push(q(`SELECT * FROM events ORDER BY seq`));
      const [b, c, k, m, l, e] = await ctx.db.batch(stmts);
      const { logOut } = await import("../core/logs");
      const logSettings = await getLogSettings(ctx.db);
      const s = await import("../core/serialize");
      return {
        exported_at: new Date().toISOString(),
        schema_version: SCHEMA_VERSION,
        boards: b.results.map(s.boardOut),
        columns: c.results.map(s.columnOut),
        cards: k.results.map(s.cardOut),
        comments: m.results.map(s.commentOut),
        logs: l.results.map(logOut),
        log_settings: logSettings,
        ...(e ? { events: e.results.map(s.eventOut) } : {}),
      };
    },
  }),
];

// Every write accepts skip_review. It is only honoured for tokens granted can_skip_review;
// anyone else passing it gets a 403 (see runOperation).
// Every non-GET operation accepts idempotency_key (handled once, in runOperation).
for (const o of operations) {
  if (o.access === "write") {
    o.input = o.input.extend({
      skip_review: z
        .boolean()
        .optional()
        .describe("Apply without queuing for sign-off. Only for tokens granted can_skip_review; otherwise the call is rejected. Recorded as auto-approved."),
    });
  }
  if (o.method !== "GET" && !o.input.shape.idempotency_key) {
    o.input = o.input.extend({ idempotency_key: idempotencyKey });
  }
  const out = OUTPUTS[o.name];
  // Writes replayed from an idempotency key carry replayed: true.
  o.output = out instanceof z.ZodObject && o.method !== "GET" ? out.extend({ replayed: z.boolean().optional().describe("true when this response was replayed for a repeated idempotency_key") }) : out;
}

export const operationsByName = new Map(operations.map((o) => [o.name, o]));
