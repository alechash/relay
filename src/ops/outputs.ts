import { z } from "zod";

/**
 * Response schemas for every operation. Published in OpenAPI (so generated clients get real types)
 * and checked against every real response by the test suite (VALIDATE_OUTPUT): a field the server
 * returns but a schema doesn't declare, or a declared field with the wrong type, fails the tests.
 *
 * Contract for clients: fields are only ever added within /api/v1. Ignore unknown fields, and treat
 * unknown enum-like strings (kind, action, status) as "other" rather than failing.
 */

const str = z.string();
const num = z.number();
const bool = z.boolean();
const nstr = z.string().nullable();
const nnum = z.number().nullable();
const date = z.string().describe("YYYY-MM-DD");
const ts = z.string().describe("ISO 8601 timestamp (UTC)");
const json = z.record(z.string(), z.unknown());
const page = { total: num, has_more: bool, next_offset: nnum.describe("Pass as offset to get the next page") };

export const ActorRef = z.object({ id: str, name: str, kind: str.describe("owner | human | agent | policy | system") }).meta({ id: "ActorRef" });

export const Board = z
  .object({
    id: str,
    name: str,
    description: str,
    position: num,
    agent_auto_approve: z.array(str),
    archived: bool,
    archived_at: nstr,
    created_at: ts,
    updated_at: ts,
    version: num,
  })
  .meta({ id: "Board" });

export const Column = z
  .object({
    id: str,
    board_id: str,
    name: str,
    wip_limit: nnum,
    is_done: bool,
    category: nstr.describe("backlog | todo | in_progress | review | done | null"),
    position: num,
    archived: bool,
    archived_at: nstr,
    created_at: ts,
    updated_at: ts,
    version: num,
  })
  .meta({ id: "Column" });

const cardFields = {
  id: str,
  number: num,
  ref: str.describe("#<number>"),
  board_id: str,
  column_id: str,
  title: str,
  description: str,
  labels: z.array(str),
  priority: str.describe("none | low | medium | high | urgent"),
  assignee: nstr,
  due_on: nstr.describe("YYYY-MM-DD"),
  position: num,
  archived: bool,
  archived_at: nstr,
  completed_at: nstr,
  created_at: ts,
  updated_at: ts,
  created_by: ActorRef,
  updated_by: ActorRef,
  version: num,
  pending_reviews: num.optional().describe("Changes to this card awaiting sign-off"),
  comment_count: num.optional(),
};
export const Card = z.object(cardFields).meta({ id: "Card" });

export const Comment = z.object({ id: str, card_id: str, body: str, author: ActorRef, created_at: ts, deleted: bool }).meta({ id: "Comment" });

export const CardDetail = z
  .object({ ...cardFields, column_name: nstr, board_name: nstr, comments: z.array(Comment), changed: bool.optional().describe("Label ops: whether anything changed") })
  .meta({ id: "CardDetail" });

export const CardWithNames = z.object({ ...cardFields, column_name: str, board_name: str }).meta({ id: "CardWithNames" });

export const Label = z
  .object({ name: str, hue: num, color: str, text_color: str, dark_color: str, dark_text_color: str, custom: bool })
  .meta({ id: "Label" });

export const CardSummary = z
  .object({
    id: str,
    ref: str,
    title: str,
    board_id: str,
    board_name: str,
    column_id: str,
    status: str.describe("Column name"),
    status_category: nstr,
    labels: z.array(Label),
    priority: str,
    assignee: nstr,
    due_on: nstr,
    completed: bool,
    archived: bool,
    pending_reviews: num,
    updated_at: ts,
  })
  .meta({ id: "CardSummary" });

/** Batch results: compact by default, full card with detail=full. */
const BatchCard = z.union([
  CardDetail,
  z.object({ id: str, ref: str, title: str, board_id: str, column_id: str, status: nstr, labels: z.array(str), due_on: nstr, version: num }),
]);

export const Review = z.object({
  status: z.enum(["none", "pending", "approved", "rejected"]),
  reviewed_at: nstr,
  reviewed_by: ActorRef.nullable(),
  auto_approved: bool,
  note: nstr,
});

export const Event = z
  .object({
    id: str,
    seq: num,
    created_at: ts,
    actor: ActorRef,
    via: str.describe("web | api | mcp | hook | system"),
    client: nstr,
    session_id: nstr,
    reason: nstr,
    entity_type: str.describe("board | column | card | comment | log | library | habit | token | webhook"),
    entity_id: str,
    board_id: nstr,
    card_id: nstr,
    action: str,
    changes: z.array(str),
    before: json.nullable().describe("Entity snapshot before the change (same shape as the entity)"),
    after: json.nullable().describe("Entity snapshot after the change"),
    review: Review,
    request_id: nstr,
    reverted_by: nstr,
    revert_of: nstr,
  })
  .meta({ id: "Event" });

export const Refs = z
  .object({
    columns: z.record(str, str).describe("column id → name"),
    boards: z.record(str, str).describe("board id → name"),
    cards: z.record(str, z.object({ ref: str, title: str })),
  })
  .meta({ id: "Refs" });

export const Token = z
  .object({
    id: str,
    name: str,
    kind: z.enum(["human", "agent"]),
    scope: z.enum(["read", "write"]),
    requires_review: bool,
    can_skip_review: bool,
    prefix: str,
    created_at: ts,
    last_used_at: nstr,
    revoked: bool,
    revoked_at: nstr,
  })
  .meta({ id: "Token" });

export const LogData = json.describe(
  "Kind-specific payload. food: {meal?, items[{name, quantity?, unit?, calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sodium_mg?, micros?}], totals{...}}; " +
    "water: {amount_ml}; workout: {type?, duration_min?, distance_km?, calories_burned?, exercises[{name, sets[{reps?, weight_kg?, duration_s?, distance_m?}]}], volume_kg?}; " +
    "habit: {habit, done, value?, unit?}; metric: {name, value, unit?}; journal: {text, mood?, intention?}; custom kinds: free-form.",
);

const logFields = {
  id: str,
  kind: str.describe("food | water | workout | habit | metric | journal | <custom>"),
  title: str,
  occurred_at: ts,
  date: date.describe("Local date (settings timezone) the entry counts toward"),
  data: LogData,
  notes: str,
  tags: z.array(str),
  card_id: nstr,
  source: nstr,
  external_id: nstr,
  deleted: bool,
  created_at: ts,
  updated_at: ts,
  created_by: ActorRef,
  updated_by: ActorRef,
  version: num,
};
export const LogEntry = z.object(logFields).meta({ id: "LogEntry" });
const LogWriteStatus = z.enum(["created", "updated", "unchanged", "kept_deleted"]);
export const LogWrite = z.object({ ...logFields, status: LogWriteStatus }).meta({ id: "LogWrite" });

export const LibraryItem = z
  .object({
    id: str,
    kind: str.describe("food | meal | workout"),
    name: str,
    aliases: z.array(str),
    data: json,
    notes: str,
    use_count: num,
    last_used_at: nstr,
    archived: bool,
    created_at: ts,
    updated_at: ts,
    created_by: ActorRef,
    version: num,
  })
  .meta({ id: "LibraryItem" });

const habitFields = {
  id: str,
  name: str,
  description: str,
  schedule: str.describe("daily | weekdays | times_per_week"),
  times_per_week: nnum,
  weekdays: z.array(num).describe("1 = Monday … 7 = Sunday"),
  target_value: nnum,
  unit: nstr,
  position: num,
  archived: bool,
  created_at: ts,
  updated_at: ts,
  version: num,
};
export const Habit = z.object(habitFields).meta({ id: "Habit" });
const HabitDay = z.object({ date, scheduled: bool, done: bool, value: nnum });
export const HabitStatus = z
  .object({
    ...habitFields,
    today: HabitDay.extend({ due: bool }),
    this_week: z.object({ done: num, target: nnum }),
    streak: z.object({ current: num, best: num, unit: str.describe("days | weeks") }),
    last_14: z.array(HabitDay),
  })
  .meta({ id: "HabitStatus" });

export const Targets = z.record(str, num).describe("calories, protein_g, carbs_g, fat_g, fiber_g, sugar_g, sodium_mg, water_ml, workouts_per_week, workout_minutes_per_week");
export const LogSettings = z
  .object({ timezone: nstr, targets: Targets, agent_auto_approve: bool, effective_timezone: str })
  .meta({ id: "LogSettings" });

export const Webhook = z
  .object({
    id: str,
    kind: str.describe("generic | github | email | outbound"),
    name: str,
    board_id: nstr,
    config: json,
    endpoint: nstr.describe("Inbound URL to give the sender (null for outbound)"),
    secret_hint: str,
    active: bool,
    created_at: ts,
    updated_at: ts,
    revoked_at: nstr,
    failures: num.optional(),
    last_delivery_at: nstr.optional(),
    secret: str.optional().describe("Only on create, or when rotated"),
  })
  .meta({ id: "Webhook" });

export const Delivery = z
  .object({
    id: str,
    webhook_id: str,
    direction: z.enum(["in", "out"]),
    external_id: nstr,
    event_type: nstr,
    status: str,
    attempts: num,
    next_attempt_at: nstr,
    last_error: nstr,
    response_status: nnum,
    result: z.unknown(),
    payload: z.unknown(),
    created_at: ts,
    updated_at: ts,
  })
  .meta({ id: "Delivery" });

// ---------------------------------------------------------------- aggregates

const Nutrition = z.record(str, z.union([num, z.record(str, num)])).describe("Nutrient totals (calories, protein_g, …); micros is a nested map");
const Workouts = z.object({ count: num, minutes: num, volume_kg: num, calories_burned: num, titles: z.array(str) });
const DayTotals = z.object({
  date,
  nutrition: Nutrition,
  food_entries: num,
  water_ml: num,
  workouts: Workouts,
  habits: z.array(z.object({ habit: str, done: bool, value: num.optional(), unit: str.optional() })),
  metrics: z.array(z.object({ name: str, value: num, unit: str.optional() })),
  other: z.record(str, num).describe("Count of entries per other kind"),
  entries: num,
});
const Progress = z.record(str, z.object({ target: num, value: nnum, pct: nnum }));
const TaskRef = z.object({ id: str, ref: str, title: str, board: str });
const TaskDue = TaskRef.extend({ status: str, due_on: nstr, priority: str });
const DayHabit = z.object({ id: str, name: str, scheduled: bool, due: bool, done: bool, value: nnum, target: nnum, unit: nstr, streak: num });
const Journal = z.object({ id: str, text: str, mood: nnum, intention: z.string().nullable(), updated_at: ts }).nullable();
const MetricPoint = z.object({ date, value: num, avg_7d: num });
const WeekRow = z.object({
  week: date,
  days_logged: num,
  avg_calories: nnum,
  avg_protein_g: nnum,
  workouts: num,
  workout_minutes: num,
  volume_kg: num,
});
const HabitRate = z.object({ id: str, name: str, schedule: str, completed: num, scheduled: num, rate: nnum, unit: str });
const PersonalRecord = z.object({
  exercise: str,
  heaviest: z.object({ weight_kg: num, reps: nnum, date }).nullable(),
  best_e1rm: z.object({ value: num, date }).nullable(),
  last_done: date,
  sessions: num,
  new_in_range: bool,
});
const SetRow = z.object({ reps: num.optional(), weight_kg: num.optional(), duration_s: num.optional(), distance_m: num.optional(), rpe: num.optional() }).loose();
const LogItemSummary = z
  .object({ id: str, kind: str, date, occurred_at: ts, title: str, by: str })
  .loose()
  .describe("Plus kind-specific fields: food {meal, items[], calories, protein_g, carbs_g, fat_g}; water {amount_ml}; workout {duration_min, exercises[], volume_kg}; metric/habit {name, value, unit, done?}");

const BatchResult = z.object({ index: num, ok: bool, error: z.object({ code: str, message: str }).optional(), client_ref: str.optional(), card: BatchCard.optional() });
const BatchCards = z.object({ atomic: bool, applied: bool, succeeded: num, failed: num, results: z.array(BatchResult), cards: z.array(BatchCard) });

const LogCounts = z.object({ created: num, updated: num, unchanged: num, kept_deleted: num, deleted: num, not_found: num, already_deleted: num, failed: num });
const LogBatch = z.object({
  applied: bool,
  dry_run: bool,
  atomic: bool,
  counts: LogCounts,
  results: z.array(
    z.object({
      index: num,
      ok: bool,
      status: str.optional().describe("created | updated | unchanged | kept_deleted, or would_be_* on dry runs"),
      entry: LogEntry.optional(),
      error: z.object({ code: str, message: str, duplicate_of: LogEntry.optional() }).optional(),
    }),
  ),
  delete_results: z.array(
    z.object({
      index: num,
      ok: bool,
      status: str.optional().describe("deleted | not_found | already_deleted | would_be_deleted"),
      source: nstr,
      external_id: str,
      entry: LogEntry.nullable().optional(),
      error: z.object({ code: str, message: str }).optional(),
    }),
  ),
});

export const SyncResponse = z
  .object({
    cursor: str.describe("Pass back as cursor next time"),
    has_more: bool.describe("Call again immediately with the new cursor"),
    full: bool.describe("This page belongs to a full snapshot (no cursor was given)"),
    server_time: ts,
    boards: z.array(Board),
    columns: z.array(Column),
    cards: z.array(Card),
    comments: z.array(Comment),
    logs: z.array(LogEntry),
    library: z.array(LibraryItem),
    habits: z.array(Habit),
    removed: z.array(z.object({ type: str, id: str })),
    order: z.object({
      boards: z.array(str).optional().describe("All live boards, in order (when any board changed)"),
      habits: z.array(str).optional(),
      columns: z.record(str, z.array(str)).describe("board id → live column ids in order"),
      cards: z.record(str, z.array(str)).describe("column id → live card ids in order"),
    }),
    settings: z.object({ log: LogSettings.omit({ effective_timezone: true }), labels: z.array(Label.extend({ count: num })) }),
  })
  .meta({ id: "SyncResponse" });

const Me = z.object({
  actor: ActorRef,
  scope: z.enum(["read", "write"]),
  requires_review: bool,
  can_skip_review: bool,
  can_review: bool,
  via: str,
  session_id: nstr,
  api_version: num,
  server_version: str,
  schema_version: num,
  server_time: ts,
  where_things_live: z.record(str, str),
});

const BoardWithColumns = Board.extend({ columns: z.array(Column.extend({ cards: z.array(Card) })) }).meta({ id: "BoardWithColumns" });
const History = z.object({ events: z.array(Event), refs: Refs });

export const OUTPUTS: Record<string, z.ZodType> = {
  get_me: Me,
  sync: SyncResponse,

  list_boards: z.object({ boards: z.array(Board.extend({ card_count: num.describe("Open (non-archived) cards"), pending_reviews: num })) }),
  create_board: BoardWithColumns,
  get_board: BoardWithColumns,
  update_board: Board,
  create_column: Column,
  update_column: Column,

  list_cards: z.object({ cards: z.array(CardWithNames), ...page }),
  search_cards: z.object({
    cards: z.array(z.union([CardSummary, CardWithNames])).describe("CardSummary by default; CardWithNames with detail=full"),
    ...page,
    also: z.object({ life_log_matches: num, hint: str }).optional(),
  }),
  search_everything: z.object({
    query: nstr,
    date_from: nstr,
    date_to: nstr,
    logs: z.object({ total: num, items: z.array(LogItemSummary) }).optional(),
    cards: z.object({ total: num, items: z.array(CardSummary) }).optional(),
    library: z.array(z.object({ id: str, kind: str, name: str, aliases: z.array(str) })).optional(),
    habits: z.array(z.object({ id: str, name: str, schedule: str })).optional(),
  }),
  create_card: CardDetail,
  batch_create_cards: BatchCards,
  batch_update_cards: BatchCards,
  get_card: CardDetail,
  update_card: CardDetail,
  add_card_labels: CardDetail,
  remove_card_labels: CardDetail,
  move_card: CardDetail,
  get_card_history: History.extend({ card_id: str, ref: str }),

  list_labels: z.object({ labels: z.array(Label.extend({ count: num })) }),
  update_label: Label.partial().extend({ name: str, cards_updated: num, hue: nnum.optional() }),

  list_comments: z.object({ comments: z.array(Comment) }),
  add_comment: Comment,
  delete_comment: Comment,

  list_events: History.extend({ has_more: bool, next_before_seq: nnum, next_after_seq: nnum }),
  get_event: Event,
  revert_event: z.object({ event_id: str, revert_event_id: str, event: Event }),
  list_reviews: z.object({
    pending_count: num,
    refs: Refs,
    groups: z.array(z.object({ session_id: nstr, actor: ActorRef, client: nstr, count: num, cards: num, first_at: ts, last_at: ts })),
    events: z.array(Event.extend({ card: z.object({ id: str, number: nnum, ref: nstr, title: nstr }).nullable() })),
  }),
  approve_changes: z.object({ approved: num, event_ids: z.array(str) }),
  reject_changes: z.object({
    rejected: num,
    event_ids: z.array(str),
    reverted: z.array(z.object({ event_id: str, revert_event_id: nstr })),
    revert_errors: z.array(z.object({ event_id: str, error: str })),
  }),

  list_tokens: z.object({ tokens: z.array(Token) }),
  create_token: Token.extend({ token: str.describe("The secret: shown once") }),
  update_token: Token,
  revoke_token: Token,

  get_today: z.object({
    date,
    timezone: str,
    now: ts,
    tasks: z.object({ overdue: z.array(TaskDue), due_today: z.array(TaskDue), due_tomorrow: z.array(TaskDue), in_progress: z.array(TaskDue), completed_today: z.array(TaskRef) }),
    habits: z.object({ due: z.array(DayHabit), done: z.array(DayHabit) }),
    nutrition: z.object({ so_far: z.record(str, num), targets: Targets, remaining: z.record(str, num), food_entries: num }),
    water_ml: num,
    workouts: Workouts,
    metrics_today: DayTotals.shape.metrics,
    journal: Journal,
    recent_entries: z.array(z.object({ id: str, kind: str, title: str, at: ts, by: str })),
    pending_sign_off: num,
  }),
  get_day: z.object({
    date,
    timezone: str,
    journal: Journal,
    totals: DayTotals,
    progress: Progress,
    habits: z.array(DayHabit),
    tasks: z.object({ completed: z.array(TaskRef), created: z.array(TaskRef), commented: z.array(TaskRef) }),
    entries: z.array(LogEntry),
    timeline: z.array(z.object({ at: ts, type: z.enum(["log", "task"]), kind: str, title: str, id: str, by: str, board: str.optional() })),
  }),
  write_journal: LogWrite,
  get_progress: z.object({
    timezone: str,
    date_from: date,
    date_to: date,
    metrics: z.array(z.object({ name: str, unit: nstr, points: num, first: MetricPoint.nullable(), latest: MetricPoint.nullable(), change: nnum, series: z.array(MetricPoint) })),
    weekly: z.array(WeekRow),
    personal_records: z.array(PersonalRecord),
    habits: z.array(HabitRate),
  }),
  get_weekly_report: z.object({
    week: z.object({ start: date, end: date }),
    targets: Targets,
    this_week: WeekRow.partial().extend({ weight: MetricPoint.nullable(), habits: z.array(HabitRate), tasks_completed: num, new_records: z.array(PersonalRecord) }),
    previous_week: WeekRow.partial().extend({ weight: MetricPoint.nullable(), habits: z.array(HabitRate), tasks_completed: num }),
    highlights: z.array(str),
  }),
  get_fitness_summary: z.object({
    timezone: str,
    today: date,
    date_from: date,
    date_to: date,
    targets: Targets,
    progress: Progress,
    averages: z.record(str, z.union([num, z.null(), str])).describe("Per-nutrient daily averages, water_ml, and a `basis` note"),
    totals: z.object({ workouts: num, workout_minutes: num, volume_kg: num, water_ml: num, days_with_food_logged: num }),
    latest_metrics: z.record(str, z.object({ value: num, unit: str.optional(), date })),
    days: z.array(DayTotals),
  }),
  get_exercise_history: z.object({
    exercise: str,
    sessions: z.array(z.object({ log_id: str, date, sets: z.array(SetRow), top_set: SetRow.nullable(), volume_kg: num, est_1rm_kg: nnum })),
    heaviest_set: SetRow.extend({ date: date.optional() }).nullable(),
    best_est_1rm_kg: z.object({ value: num, date }).nullable(),
  }),
  get_log_settings: LogSettings,
  update_log_settings: LogSettings,
  log_nutrition: LogWrite,
  log_water: LogWrite,
  log_workout: LogWrite,
  log_entry: LogWrite,
  batch_log: LogBatch,
  import_logs: LogBatch.extend({ row_errors: z.array(z.object({ row: num, message: str })) }),

  list_library: z.object({ items: z.array(LibraryItem), recent_unsaved: z.array(z.object({ log_id: str, kind: str, title: str, occurred_at: ts })) }),
  save_to_library: LibraryItem,
  update_library_item: LibraryItem,
  log_saved: LogWrite.extend({ library_item: z.object({ id: str, name: str, kind: str }) }),

  list_habits: z.object({ date, timezone: str, habits: z.array(HabitStatus) }),
  create_habit: Habit,
  update_habit: Habit,
  check_habit: z.object({ entry: LogWrite.nullable().describe("null after undo"), habit: HabitStatus }),

  list_logs: z.object({ entries: z.array(LogEntry), ...page }),
  get_log: LogEntry,
  update_log: LogEntry,
  delete_log: LogEntry,

  list_webhooks: z.object({ webhooks: z.array(Webhook) }),
  create_webhook: Webhook,
  update_webhook: Webhook,
  list_webhook_deliveries: z.object({ deliveries: z.array(Delivery) }),
  retry_webhook_delivery: Delivery,

  export_data: z.object({
    exported_at: ts,
    schema_version: num,
    boards: z.array(Board),
    columns: z.array(Column),
    cards: z.array(Card),
    comments: z.array(Comment),
    logs: z.array(LogEntry),
    log_settings: LogSettings.omit({ effective_timezone: true }),
    events: z.array(Event).optional(),
  }),
};

/**
 * Test-mode check: the response must parse, and must not contain fields the schema doesn't
 * declare (zod strips unknown keys, so anything present in the input but missing after parsing is
 * undeclared). Free-form maps (z.record / z.unknown / loose objects) keep their keys and pass.
 */
export function outputProblems(schema: z.ZodType, value: unknown): string[] {
  const r = schema.safeParse(value);
  if (!r.success) return r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (Array.isArray(a) && Array.isArray(b)) return a.forEach((x, i) => walk(x, b[i], `${path}[${i}]`));
    if (a && typeof a === "object" && b && typeof b === "object") {
      for (const [k, v] of Object.entries(a)) {
        if (v === undefined) continue;
        if (!(k in (b as object))) out.push(`${path}${path ? "." : ""}${k}: returned but not declared in the output schema`);
        else walk(v, (b as any)[k], `${path}${path ? "." : ""}${k}`);
      }
    }
  };
  walk(value, r.data, "");
  return out;
}
