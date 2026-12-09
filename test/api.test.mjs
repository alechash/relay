// End-to-end tests against a real local Worker (wrangler dev + local D1).
// Run with: npm test
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

const ADMIN = "test-admin-token-0123456789";
const PORT = 8900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
let persistDir;

before(async () => {
  persistDir = mkdtempSync(join(tmpdir(), "relay-test-"));
  proc = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persistDir, "--var", `ADMIN_TOKEN:${ADMIN}`, "--var", "VALIDATE_OUTPUT:1", "--show-interactive-dev-session=false"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" }, detached: true },
  );
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("wrangler dev did not start:\n" + log);
});

after(() => {
  try {
    process.kill(-proc.pid, "SIGTERM"); // whole group: npx → wrangler → workerd
  } catch {}
  proc?.stdout.destroy();
  proc?.stderr.destroy();
  try {
    rmSync(persistDir, { recursive: true, force: true });
  } catch {}
});

async function call(method, path, { token = ADMIN, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (process.env.RELAY_CAPTURE) appendFileSync(process.env.RELAY_CAPTURE, JSON.stringify({ method, path, status: res.status, data }) + "\n");
  return { status: res.status, data, headers: res.headers };
}
const ok = async (...args) => {
  const r = await call(...args);
  assert.ok(r.status < 300, `${args[0]} ${args[1]} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

async function mcp(token, message, sessionId) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(message),
  });
  const text = await res.text();
  return { status: res.status, session: res.headers.get("Mcp-Session-Id"), data: text ? JSON.parse(text) : null };
}

describe("relay", () => {
  let board;
  let agentToken;
  let agentId;
  let readToken;
  const col = (name) => board.columns.find((c) => c.name === name).id;

  test("rejects unauthenticated and wrong tokens", async () => {
    assert.equal((await call("GET", "/boards", { token: null })).status, 401);
    assert.equal((await call("GET", "/boards", { token: "nope" })).status, 401);
    assert.equal((await call("GET", "/boards", { token: "rly_doesnotexist" })).status, 401);
  });

  test("owner creates a board with default columns", async () => {
    board = await ok("POST", "/boards", { body: { name: "Everything" } });
    assert.deepEqual(
      board.columns.map((c) => [c.name, c.is_done]),
      [["Backlog", false], ["To do", false], ["Doing", false], ["Done", true]],
    );
  });

  test("validation errors are 422 with a readable message", async () => {
    const r = await call("POST", "/cards", { body: { board_id: board.id, title: "" } });
    assert.equal(r.status, 422);
    assert.match(r.data.error.message, /title/);
  });

  test("tokens: create agent + read-only tokens; secret shown once", async () => {
    const a = await ok("POST", "/tokens", { body: { name: "Test Agent", kind: "agent" } });
    assert.ok(a.token.startsWith("rly_"));
    assert.equal(a.requires_review, true);
    agentToken = a.token;
    agentId = a.id;
    const r = await ok("POST", "/tokens", { body: { name: "Reader", kind: "human", scope: "read" } });
    readToken = r.token;
    const list = await ok("GET", "/tokens");
    assert.ok(list.tokens.every((t) => !("token" in t) && !("token_hash" in t)));
  });

  test("read-only token can read but not write", async () => {
    await ok("GET", "/boards", { token: readToken });
    const r = await call("POST", "/cards", { token: readToken, body: { board_id: board.id, title: "x" } });
    assert.equal(r.status, 403);
  });

  test("agent changes are applied immediately and queued for sign-off", async () => {
    const card = await ok("POST", "/cards", {
      token: agentToken,
      headers: { "X-Relay-Session": "run-1" },
      body: { board_id: board.id, column: "to do", title: "Renew passport", labels: ["admin", "Admin", " errands "], reason: "Found in inbox" },
    });
    assert.equal(card.number, 1);
    assert.equal(card.column_id, col("To do"));
    assert.deepEqual(card.labels, ["admin", "errands"]);
    assert.equal(card.created_by.kind, "agent");
    assert.equal(card.pending_reviews, 1);

    const reviews = await ok("GET", "/reviews");
    assert.equal(reviews.pending_count, 1);
    assert.equal(reviews.groups[0].session_id, "run-1");
    assert.equal(reviews.events[0].reason, "Found in inbox");
    assert.equal(reviews.events[0].card.ref, "#1");
  });

  test("agents cannot sign off or manage tokens", async () => {
    assert.equal((await call("POST", "/reviews/approve", { token: agentToken, body: { all: true } })).status, 403);
    assert.equal((await call("GET", "/tokens", { token: agentToken })).status, 403);
    assert.equal((await call("POST", "/events/x/revert", { token: agentToken })).status, 403);
  });

  test("card refs, optimistic concurrency, and done tracking", async () => {
    const c = await ok("GET", "/cards/%231");
    assert.equal(c.title, "Renew passport");
    const moved = await ok("POST", "/cards/1/move", { token: agentToken, body: { column: "Done", reason: "finished" } });
    assert.ok(moved.completed_at);
    const stale = await call("PATCH", "/cards/1", { token: agentToken, body: { title: "x", expected_version: c.version } });
    assert.equal(stale.status, 409);
    const back = await ok("POST", "/cards/1/move", { token: agentToken, body: { column_id: col("Doing") } });
    assert.equal(back.completed_at, null);
  });

  test("ordering by index within a column", async () => {
    const todo = col("To do");
    const a = await ok("POST", "/cards", { body: { column_id: todo, title: "A" } });
    const b = await ok("POST", "/cards", { body: { column_id: todo, title: "B" } });
    const c = await ok("POST", "/cards", { body: { column_id: todo, title: "C", position: 0 } });
    await ok("POST", `/cards/${a.id}/move`, { body: { position: 2 } });
    const full = await ok("GET", `/boards/${board.id}`);
    assert.deepEqual(full.columns.find((x) => x.id === todo).cards.map((x) => x.title), ["C", "B", "A"]);
    assert.ok(b && c);
  });

  test("search and filters", async () => {
    await ok("PATCH", "/cards/2", { body: { add_labels: ["home"], priority: "high", due_on: "2026-01-01" } });
    assert.equal((await ok("GET", "/cards?label=home")).cards.length, 1);
    assert.equal((await ok("GET", "/cards?q=passport")).cards[0].ref, "#1");
    assert.equal((await ok("GET", "/cards?priority=high")).cards[0].ref, "#2");
    assert.ok((await ok("GET", "/cards?needs_review=true")).cards.every((c) => c.pending_reviews > 0));
    assert.equal((await ok("GET", "/cards?due_before=2026-06-01")).cards[0].ref, "#2");
    const page = await ok("GET", "/cards?limit=2&sort=number");
    assert.equal(page.cards.length, 2);
    assert.equal(page.has_more, true);
    assert.equal(page.next_offset, 2);
  });

  test("reject reverts an agent edit; approve signs off", async () => {
    await ok("PATCH", "/cards/1", { token: agentToken, body: { title: "Renew passport!!!", priority: "urgent", reason: "seemed urgent" } });
    const pending = await ok("GET", `/events?card_id=%231&review_status=pending`);
    const edit = pending.events.find((e) => e.action === "update");
    assert.deepEqual(edit.changes.sort(), ["priority", "title"]);

    const rej = await ok("POST", "/reviews/reject", { body: { event_ids: [edit.id], note: "no" } });
    assert.equal(rej.rejected, 1);
    assert.equal(rej.revert_errors.length, 0);
    const card = await ok("GET", "/cards/1");
    assert.equal(card.title, "Renew passport");
    assert.equal(card.priority, "none");

    const ev = await ok("GET", `/events/${edit.id}`);
    assert.equal(ev.review.status, "rejected");
    assert.equal(ev.review.note, "no");
    assert.ok(ev.reverted_by);

    const appr = await ok("POST", "/reviews/approve", { body: { actor_id: agentId } });
    assert.ok(appr.approved >= 3);
    assert.equal((await ok("GET", "/reviews")).pending_count, 0);
  });

  test("revert refuses to clobber later edits unless forced", async () => {
    const original = (await ok("GET", "/cards/2")).title;
    await ok("PATCH", "/cards/2", { body: { title: "B v2" } });
    const first = (await ok("GET", "/events?card_id=2&limit=1")).events[0];
    await ok("PATCH", "/cards/2", { body: { title: "B v3" } });
    const r = await call("POST", `/events/${first.id}/revert`, { body: {} });
    assert.equal(r.status, 409);
    await ok("POST", `/events/${first.id}/revert`, { body: { force: true } });
    assert.equal((await ok("GET", "/cards/2")).title, original);
    const again = await call("POST", `/events/${first.id}/revert`, { body: { force: true } });
    assert.equal(again.status, 409);
  });

  test("full card history with before/after snapshots", async () => {
    await ok("POST", "/cards/1/comments", { body: { body: "Booked appointment" } });
    const h = await ok("GET", "/cards/1/history");
    const actions = h.events.map((e) => `${e.entity_type}.${e.action}`);
    assert.deepEqual(actions.slice(0, 2), ["card.create", "card.move"]);
    assert.ok(actions.includes("card.revert"));
    assert.ok(actions.includes("comment.create"));
    assert.ok(h.events.every((e) => e.actor && e.created_at));
    assert.equal(h.refs.columns[col("Done")], "Done");
  });

  test("archiving a column with cards requires a destination", async () => {
    const extra = await ok("POST", `/boards/${board.id}/columns`, { body: { name: "Waiting", position: 2 } });
    await ok("POST", "/cards", { body: { column_id: extra.id, title: "Hear back from landlord" } });
    assert.equal((await call("PATCH", `/columns/${extra.id}`, { body: { archived: true } })).status, 409);
    await ok("PATCH", `/columns/${extra.id}`, { body: { archived: true, move_cards_to: col("Backlog") } });
    const full = await ok("GET", `/boards/${board.id}`);
    assert.ok(!full.columns.some((c) => c.id === extra.id));
    assert.ok(full.columns.find((c) => c.name === "Backlog").cards.some((c) => c.title === "Hear back from landlord"));
  });

  test("archive and restore cards; nothing is hard-deleted", async () => {
    await ok("PATCH", "/cards/3", { body: { archived: true } });
    assert.ok(!(await ok("GET", "/cards")).cards.some((c) => c.number === 3));
    assert.ok((await ok("GET", "/cards?archived=true")).cards.some((c) => c.number === 3));
    const restored = await ok("PATCH", "/cards/3", { body: { archived: false } });
    assert.equal(restored.archived, false);
  });

  test("events pagination and tailing", async () => {
    const p1 = await ok("GET", "/events?limit=3");
    assert.equal(p1.events.length, 3);
    const p2 = await ok("GET", `/events?limit=3&before_seq=${p1.next_before_seq}`);
    assert.ok(p2.events[0].seq < p1.events[2].seq);
    const tail = await ok("GET", `/events?after_seq=${p2.events[0].seq}`);
    assert.ok(tail.events.every((e, i, a) => i === 0 || e.seq > a[i - 1].seq));
  });

  test("web session: login cookie, CSRF guard on writes", async () => {
    const bad = await call("POST", "/auth/login", { token: null, body: { token: "wrong" } });
    assert.equal(bad.status, 401);
    const login = await call("POST", "/auth/login", { token: null, body: { token: ADMIN } });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await call("GET", "/me", { token: null, headers: { Cookie: cookie } })).data.via, "web");
    const noHeader = await call("POST", "/cards", { token: null, headers: { Cookie: cookie }, body: { board_id: board.id, title: "x" } });
    assert.equal(noHeader.status, 403);
    const withHeader = await call("POST", "/cards", { token: null, headers: { Cookie: cookie, "X-Relay-Client": "web" }, body: { board_id: board.id, title: "From web" } });
    assert.equal(withHeader.status, 201);
  });

  test("MCP: initialize, list tools, call tools with attribution", async () => {
    const init = await mcp(agentToken, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "9.9" } } });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, "2025-06-18");
    assert.ok(init.session?.startsWith("mcp_"));
    const sid = init.session;

    assert.equal((await mcp(agentToken, { jsonrpc: "2.0", method: "notifications/initialized" }, sid)).status, 202);

    const tools = (await mcp(agentToken, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sid)).data.result.tools;
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("create_card") && names.includes("move_card"));
    assert.ok(!names.includes("approve_changes"), "agents should not see human-only tools");
    assert.equal(tools.find((t) => t.name === "list_boards").annotations.readOnlyHint, true);

    const res = await mcp(agentToken, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_card", arguments: { board_id: board.id, title: "Via MCP", reason: "test" } } }, sid);
    assert.equal(res.data.result.isError, false);
    const card = res.data.result.structuredContent;
    assert.equal(card.title, "Via MCP");

    const ev = (await ok("GET", `/events?card_id=${card.id}`)).events[0];
    assert.equal(ev.via, "mcp");
    assert.equal(ev.client, "test-client/9.9");
    assert.equal(ev.session_id, sid.split(".")[0]);
    assert.equal(ev.review.status, "pending");

    const bad = await mcp(agentToken, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_card", arguments: { card_id: "#99999" } } }, sid);
    assert.equal(bad.data.result.isError, true);
    assert.match(bad.data.result.content[0].text, /not_found/);

    const unknown = await mcp(agentToken, { jsonrpc: "2.0", id: 5, method: "nope" }, sid);
    assert.equal(unknown.data.error.code, -32601);

    const unauth = await mcp("rly_bad", { jsonrpc: "2.0", id: 6, method: "tools/list" });
    assert.equal(unauth.status, 401);
  });

  test("parity: every REST operation is an MCP tool and vice versa", async () => {
    const spec = (await call("GET", "/openapi.json", { token: null })).data;
    const restOps = new Set();
    for (const methods of Object.values(spec.paths)) for (const op of Object.values(methods)) restOps.add(op.operationId);
    restOps.delete("login");
    restOps.delete("logout");
    const init = await mcp(ADMIN, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const tools = (await mcp(ADMIN, { jsonrpc: "2.0", id: 2, method: "tools/list" }, init.session)).data.result.tools.map((t) => t.name);
    assert.deepEqual([...restOps].sort(), [...tools].sort());
  });

  test("export includes everything", async () => {
    const dump = await ok("GET", "/export?include_events=true");
    assert.ok(dump.boards.length >= 1);
    assert.ok(dump.cards.some((c) => c.archived === false));
    assert.ok(dump.events.length > 10);
  });

  test("search_cards: terms, label modes, inclusive date range, status, compact output", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Search", columns: ["Inbox", "Doing", "Done"] } });
    const mk = (title, extra = {}) => ok("POST", "/cards", { body: { board_id: b.id, title, ...extra } });
    const c1 = await mk("Fix login bug", { labels: ["work", "urgent"], due_on: "2026-03-01", description: "Safari only" });
    await mk("Buy groceries", { labels: ["home"], due_on: "2026-03-05" });
    await mk("Write login docs", { labels: ["work"], due_on: "2026-03-10", column: "Doing" });

    let r = await ok("GET", `/search?board_id=${b.id}&q=login%20safari`);
    assert.deepEqual(r.cards.map((c) => c.title), ["Fix login bug"]);
    assert.equal(r.total, 1);
    assert.equal(r.cards[0].status, "Inbox");
    assert.ok(!("description" in r.cards[0]), "summary should be compact");
    assert.match(r.cards[0].labels[0].color, /^#[0-9a-f]{6}$/);

    r = await ok("GET", `/search?board_id=${b.id}&labels=work,urgent`);
    assert.equal(r.total, 1);
    r = await ok("GET", `/search?board_id=${b.id}&labels=work,home&label_mode=any`);
    assert.equal(r.total, 3);
    r = await ok("GET", `/search?board_id=${b.id}&tags=WORK`);
    assert.equal(r.total, 2);

    r = await ok("GET", `/search?board_id=${b.id}&due_after=2026-03-05&due_before=2026-03-10&sort=due`);
    assert.deepEqual(r.cards.map((c) => c.title), ["Buy groceries", "Write login docs"]);
    assert.equal((await call("GET", `/search?due_after=2026-04-01&due_before=2026-03-01`)).status, 400);
    assert.equal((await call("GET", `/search?due_after=March`)).status, 422);

    r = await ok("GET", `/search?board_id=${b.id}&status=doing`);
    assert.deepEqual(r.cards.map((c) => c.title), ["Write login docs"]);
    r = await ok("GET", `/search?q=${encodeURIComponent(c1.ref)}`);
    assert.ok(r.cards.some((c) => c.id === c1.id));

    r = await ok("GET", `/search?board_id=${b.id}&limit=2&sort=number`);
    assert.equal(r.cards.length, 2);
    assert.equal(r.total, 3);
    assert.equal(r.next_offset, 2);
    r = await ok("GET", `/search?board_id=${b.id}&detail=full&q=groceries`);
    assert.equal(r.cards[0].description, "");
  });

  test("labels: list with colours, rename/merge across cards, custom hue", async () => {
    const before = (await ok("GET", "/labels")).labels;
    const work = before.find((l) => l.name.toLowerCase() === "work");
    assert.ok(work.count >= 2);
    assert.equal(typeof work.hue, "number");
    const again = (await ok("GET", "/labels")).labels.find((l) => l.name.toLowerCase() === "work");
    assert.equal(again.color, work.color, "colours are deterministic");

    const res = await ok("PATCH", "/labels/urgent", { body: { rename_to: "Work", reason: "merge" } });
    assert.equal(res.cards_updated, 1);
    const card = (await ok("GET", "/search?q=login%20safari&detail=full")).cards[0];
    assert.deepEqual(card.labels, ["work"]);
    const h = await ok("GET", `/cards/${card.id}/history`);
    assert.equal(h.events.at(-1).reason, "merge");

    const colored = await ok("PATCH", "/labels/home", { body: { hue: 120 } });
    assert.equal(colored.hue, 120);
    assert.equal((await ok("GET", "/labels")).labels.find((l) => l.name === "home").custom, true);
    await ok("PATCH", "/labels/home", { body: { hue: null } });
    assert.equal((await ok("GET", "/labels")).labels.find((l) => l.name === "home").custom, false);
  });

  test("batch_create_cards: all-or-nothing by default, partial on request, idempotent", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Batch", columns: ["Todo", "Done"] } });
    const bad = await ok("POST", "/cards/batch", {
      body: { board_id: b.id, cards: [{ title: "one" }, { title: "two", status: "Nope" }, { title: "three", client_ref: "c3" }] },
    });
    assert.equal(bad.applied, false);
    assert.equal(bad.failed, 3);
    assert.equal(bad.results[1].error.code, "not_found");
    assert.equal(bad.results[2].error.code, "not_applied");
    assert.equal(bad.results[2].client_ref, "c3");
    assert.equal((await ok("GET", `/search?board_id=${b.id}`)).total, 0);

    const partial = await ok("POST", "/cards/batch", {
      body: { board_id: b.id, atomic: false, cards: [{ title: "one", due_date: "2026-05-01" }, { title: "two", status: "Nope" }, { title: "three", status: "done" }] },
    });
    assert.equal(partial.succeeded, 2);
    assert.equal(partial.results[0].card.due_on, "2026-05-01");
    assert.equal(partial.results[1].ok, false);
    assert.equal(partial.results[2].card.status, "Done");

    const first = await ok("POST", "/cards/batch", { body: { board_id: b.id, idempotency_key: "k1", cards: [{ title: "once" }] } });
    const again = await ok("POST", "/cards/batch", { body: { board_id: b.id, idempotency_key: "k1", cards: [{ title: "once" }] } });
    assert.equal(again.replayed, true);
    assert.equal(again.results[0].card.id, first.results[0].card.id);
    assert.equal((await ok("GET", `/search?board_id=${b.id}&q=once`)).total, 1);
    assert.equal((await call("POST", "/cards/batch", { body: { board_id: b.id, cards: Array.from({ length: 51 }, (_, i) => ({ title: "x" + i })) } })).status, 422);
  });

  test("batch_update_cards: validates versions first, moves and edits", async () => {
    const found = (await ok("GET", "/search?q=one&detail=full")).cards.find((c) => c.title === "one");
    const three = (await ok("GET", "/search?q=three&detail=full")).cards.find((c) => c.title === "three");
    const rejected = await ok("POST", "/cards/batch-update", {
      body: { updates: [{ card_id: found.ref, title: "one!" }, { card_id: three.ref, title: "x", expected_version: 999 }] },
    });
    assert.equal(rejected.applied, false);
    assert.equal(rejected.results[1].error.code, "conflict");
    assert.equal((await ok("GET", `/cards/${found.id}`)).title, "one");

    const dup = await ok("POST", "/cards/batch-update", { body: { updates: [{ card_id: found.id, title: "a" }, { card_id: found.ref, title: "b" }] } });
    assert.equal(dup.applied, false);

    const res = await ok("POST", "/cards/batch-update", {
      body: {
        reason: "tidy",
        updates: [
          { card_id: found.ref, title: "one!", add_labels: ["x"], status: "Done", expected_version: found.version },
          { card_id: three.ref, column: "Todo", position: 0 },
        ],
      },
    });
    assert.equal(res.succeeded, 2);
    const after = await ok("GET", `/cards/${found.id}`);
    assert.equal(after.title, "one!");
    assert.equal(after.column_name, "Done");
    assert.ok(after.completed_at);
    assert.deepEqual(after.labels, ["x"]);
    assert.equal((await ok("GET", `/cards/${three.id}`)).column_name, "Todo");
  });

  test("auto-approve: board policy, skip_review permission, and guardrails", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Policy", columns: ["Todo", "Done"] } });
    const card = await ok("POST", "/cards", { body: { board_id: b.id, title: "p1" } });
    const bot = await ok("POST", "/tokens", { body: { name: "Policy bot", kind: "agent" } });

    // agents cannot change the policy themselves
    assert.equal((await call("PATCH", `/boards/${b.id}`, { token: bot.token, body: { agent_auto_approve: ["all"] } })).status, 403);
    // unauthorized skip_review is rejected, not ignored
    const denied = await call("POST", `/cards/${card.id}/comments`, { token: bot.token, body: { body: "hi", skip_review: true } });
    assert.equal(denied.status, 403);
    assert.equal((await ok("GET", `/cards/${card.id}`)).comments.length, 0);

    assert.equal((await call("PATCH", `/boards/${b.id}`, { body: { agent_auto_approve: ["comment", "bogus"] } })).status, 422);
    await ok("PATCH", `/boards/${b.id}`, { body: { agent_auto_approve: ["comment", "complete", "comment"] } });
    assert.deepEqual((await ok("GET", `/boards/${b.id}`)).agent_auto_approve, ["comment", "complete"]);

    await ok("POST", `/cards/${card.id}/comments`, { token: bot.token, body: { body: "note" } });
    await ok("POST", `/cards/${card.id}/move`, { token: bot.token, body: { column: "Done" } });
    await ok("PATCH", `/cards/${card.id}`, { token: bot.token, body: { title: "p1 edited" } });
    const evs = (await ok("GET", `/cards/${card.id}/history`)).events.filter((e) => e.actor.id === bot.id);
    const by = Object.fromEntries(evs.map((e) => [`${e.entity_type}.${e.action}`, e.review]));
    assert.equal(by["comment.create"].status, "approved");
    assert.equal(by["comment.create"].auto_approved, true);
    assert.equal(by["comment.create"].reviewed_by.kind, "policy");
    assert.match(by["comment.create"].note, /board policy \(comment\)/);
    assert.equal(by["card.move"].status, "approved");
    assert.equal(by["card.update"].status, "pending", "edits are not covered by this policy");
    assert.ok(evs.every((e) => e.request_id));

    // granted skip_review works and is attributed
    await ok("PATCH", `/tokens/${bot.id}`, { body: { can_skip_review: true } });
    await ok("PATCH", `/cards/${card.id}`, { token: bot.token, body: { title: "p1 again", skip_review: true, reason: "trusted" } });
    const last = (await ok("GET", `/cards/${card.id}/history`)).events.at(-1);
    assert.equal(last.review.status, "approved");
    assert.match(last.review.note, /skip_review/);
    assert.equal((await ok("GET", "/me", { token: bot.token })).can_skip_review, true);
    await ok("DELETE", `/tokens/${bot.id}`);
  });

  test("webhooks: inbound HMAC/bearer, replay window, idempotency", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Inbox", columns: ["Triage", "Done"] } });
    const hook = await ok("POST", "/webhooks", { body: { kind: "inbound", name: "Alerts", board_id: b.id, config: { labels: ["alert"] } } });
    assert.ok(hook.secret.startsWith("whsec_"));
    assert.ok(hook.endpoint.endsWith(`/hooks/${hook.id}`));
    assert.ok(!("secret" in (await ok("GET", "/webhooks")).webhooks[0]));

    const post = (body, headers) => fetch(`${BASE}/hooks/${hook.id}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    const sign = (body, ts = Math.floor(Date.now() / 1000)) => ({
      "X-Relay-Timestamp": String(ts),
      "X-Relay-Signature": "sha256=" + createHmac("sha256", hook.secret).update(`${ts}.${body}`).digest("hex"),
    });

    const body = JSON.stringify({ title: "Disk 90% on db-1", tags: ["ops"], source: "grafana", priority: "high" });
    let r = await post(body, { ...sign(body), "X-Relay-Delivery": "d-1" });
    assert.equal(r.status, 201);
    const created = await r.json();
    const card = await ok("GET", `/cards/${created.card.id}`);
    assert.deepEqual(card.labels, ["ops", "alert"]);
    assert.equal(card.priority, "high");
    assert.match(card.description, /Source: grafana/);
    assert.equal(card.created_by.name, "Webhook: Alerts");

    r = await post(body, { ...sign(body), "X-Relay-Delivery": "d-1" });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).duplicate, true);
    assert.equal((await ok("GET", `/search?board_id=${b.id}`)).total, 1);

    assert.equal((await post(body, { ...sign(body, Math.floor(Date.now() / 1000) - 900) })).status, 401, "stale timestamp");
    assert.equal((await post(body, { "X-Relay-Timestamp": "1", "X-Relay-Signature": "sha256=00" })).status, 401);
    assert.equal((await post(JSON.stringify({ title: "via bearer" }), { Authorization: `Bearer ${hook.secret}` })).status, 201);
    assert.equal((await post(JSON.stringify({ title: "x" }), { Authorization: "Bearer wrong" })).status, 401);
    assert.equal((await post(JSON.stringify({}), { Authorization: `Bearer ${hook.secret}` })).status, 422);

    const rotated = await ok("PATCH", `/webhooks/${hook.id}`, { body: { rotate_secret: true } });
    assert.notEqual(rotated.secret, hook.secret);
    assert.equal((await post(JSON.stringify({ title: "old" }), { Authorization: `Bearer ${hook.secret}` })).status, 401);
    await ok("PATCH", `/webhooks/${hook.id}`, { body: { active: false } });
    assert.equal((await post(JSON.stringify({ title: "off" }), { Authorization: `Bearer ${rotated.secret}` })).status, 404);

    const log = (await ok("GET", `/webhooks/deliveries?webhook_id=${hook.id}`)).deliveries;
    assert.ok(log.some((d) => d.status === "rejected"));
    assert.ok(log.some((d) => d.status === "processed" && d.external_id === "d-1"));
  });

  test("webhooks: outbound dispatch on entering a trigger column, signed, deduplicated", async () => {
    const received = [];
    let fail = 1;
    const server = createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        received.push({ headers: req.headers, body: data });
        if (fail-- > 0) {
          res.writeHead(503);
          return res.end("busy");
        }
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const b = await ok("POST", "/boards", { body: { name: "Dev", columns: ["Backlog", "Ready for Dev", "Done"] } });
      const hook = await ok("POST", "/webhooks", {
        body: { kind: "outbound", name: "Runner", board_id: b.id, config: { url: `http://127.0.0.1:${port}/run`, columns: ["ready for dev"] } },
      });
      const c = await ok("POST", "/cards", { body: { board_id: b.id, title: "Build feature", labels: ["dev"] } });
      await ok("PATCH", `/cards/${c.id}`, { body: { title: "Build feature X" } }); // unrelated edit: no dispatch
      await ok("POST", `/cards/${c.id}/move`, { body: { column: "Ready for Dev" } });
      await ok("POST", `/cards/${c.id}/move`, { body: { position: 0 } }); // reorder within column: no dispatch
      const deadline = Date.now() + 5000;
      while (received.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.equal(received.length, 1);
      const first = received[0];
      const payload = JSON.parse(first.body);
      assert.equal(payload.type, "card.entered_column");
      assert.equal(payload.version, 1);
      assert.equal(payload.card.title, "Build feature X");
      assert.equal(payload.column.name, "Ready for Dev");
      assert.deepEqual(payload.review, { status: "none", bypass_review: false, bypass_source: null });
      assert.ok(!first.body.includes(hook.secret), "secret never in payload");
      const expected = "sha256=" + createHmac("sha256", hook.secret).update(`${first.headers["x-relay-timestamp"]}.${first.body}`).digest("hex");
      assert.equal(first.headers["x-relay-signature"], expected);

      // first attempt got a 503 → pending with backoff; manual retry delivers
      let [d] = (await ok("GET", `/webhooks/deliveries?webhook_id=${hook.id}`)).deliveries;
      assert.equal(d.status, "pending");
      assert.equal(d.response_status, 503);
      assert.ok(d.next_attempt_at);
      d = await ok("POST", `/webhooks/deliveries/${d.id}/retry`);
      assert.equal(d.status, "delivered");
      assert.equal(d.attempts, 2);
      assert.equal(received[1].headers["x-relay-event-id"], payload.event_id);
    } finally {
      server.close();
    }
  });

  test("webhooks: GitHub PR events link and move cards", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Code", columns: ["Todo", "Review", "Done"] } });
    const card = await ok("POST", "/cards", { body: { board_id: b.id, title: "Add search" } });
    const hook = await ok("POST", "/webhooks", {
      body: { kind: "github", name: "relay repo", board_id: b.id, config: { repos: ["alechash/relay"], on_open: "Review", on_merge: "Done" } },
    });
    let n = 0;
    const send = (event, payload, sig) => {
      const body = JSON.stringify(payload);
      return fetch(`${BASE}/hooks/${hook.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": event,
          "X-GitHub-Delivery": `gh-${++n}`,
          "X-Hub-Signature-256": sig ?? "sha256=" + createHmac("sha256", hook.secret).update(body).digest("hex"),
        },
        body,
      });
    };
    const pr = (extra) => ({
      number: 7,
      html_url: "https://github.com/alechash/relay/pull/7",
      title: "Add search",
      body: "",
      state: "open",
      merged: false,
      draft: false,
      head: { ref: `relay-${card.number}-search` },
      ...extra,
    });
    const repo = { full_name: "alechash/relay" };

    assert.equal((await send("ping", { zen: "hi" })).status, 200);
    assert.equal((await send("pull_request", { action: "opened", pull_request: pr(), repository: repo }, "sha256=bad")).status, 401);

    let r = await send("pull_request", { action: "opened", pull_request: pr(), repository: repo });
    assert.equal(r.status, 200);
    let res = await r.json();
    assert.deepEqual(res.matched, [card.ref]);
    let c = await ok("GET", `/cards/${card.id}`);
    assert.equal(c.column_name, "Review");
    assert.equal(c.comments.length, 1);
    assert.match(c.comments[0].body, /alechash\/relay#7/);
    assert.equal(c.updated_by.name, "GitHub: relay repo");

    // redelivery of the same GitHub delivery id is ignored
    const again = await fetch(`${BASE}/hooks/${hook.id}`, {
      method: "POST",
      headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": `gh-${n}`, "X-Hub-Signature-256": "sha256=" + createHmac("sha256", hook.secret).update("{}").digest("hex") },
      body: "{}",
    });
    assert.equal((await again.json()).duplicate, true);

    await send("pull_request", { action: "edited", pull_request: pr(), repository: repo });
    assert.equal((await ok("GET", `/cards/${card.id}`)).comments.length, 1, "edits don't re-link an already linked PR");

    await send("pull_request", { action: "closed", pull_request: pr({ merged: true, state: "closed" }), repository: repo });
    c = await ok("GET", `/cards/${card.id}`);
    assert.equal(c.column_name, "Done");
    assert.ok(c.completed_at);

    r = await send("pull_request", { action: "opened", pull_request: pr({ head: { ref: "other" }, title: "nothing" }), repository: repo });
    assert.deepEqual((await r.json()).matched, []);
    r = await send("pull_request", { action: "opened", pull_request: pr(), repository: { full_name: "someone/else" } });
    assert.equal(r.status, 202);
  });

  test("#46 list_cards: status lists, unknown statuses rejected, sort_by/direction with stable ties", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Sorts", columns: ["A", "B", "C"] } });
    await ok("POST", "/cards/batch", {
      body: {
        board_id: b.id,
        cards: [
          { title: "s1", status: "A", due_on: "2026-02-01" },
          { title: "s2", status: "B" },
          { title: "s3", status: "C", due_on: "2026-01-01" },
          { title: "s4", status: "A", due_on: "2026-02-01" },
        ],
      },
    });
    let r = await ok("GET", `/cards?board_id=${b.id}&status=A&status=b&sort_by=number`);
    assert.deepEqual(r.cards.map((c) => c.title), ["s1", "s2", "s4"]);
    r = await ok("GET", `/search?board_id=${b.id}&status=A,C&sort=number`);
    assert.deepEqual(r.cards.map((c) => c.title), ["s1", "s3", "s4"]);
    const bad = await call("GET", `/cards?board_id=${b.id}&status=Nope`);
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.data.error.details.unknown_statuses, ["Nope"]);

    r = await ok("GET", `/cards?board_id=${b.id}&sort_by=due_date`);
    assert.deepEqual(r.cards.map((c) => c.title), ["s3", "s1", "s4", "s2"], "asc, ties by number, no due date last");
    r = await ok("GET", `/cards?board_id=${b.id}&sort_by=due_date&sort_direction=desc`);
    assert.deepEqual(r.cards.map((c) => c.title), ["s1", "s4", "s3", "s2"], "desc still puts missing due dates last");
    r = await ok("GET", `/cards?board_id=${b.id}&sort_by=position`);
    assert.deepEqual(r.cards.map((c) => c.title), ["s1", "s4", "s2", "s3"]);
    const p1 = await ok("GET", `/cards?board_id=${b.id}&sort_by=due_date&limit=2`);
    const p2 = await ok("GET", `/cards?board_id=${b.id}&sort_by=due_date&limit=2&offset=2`);
    assert.equal(new Set([...p1.cards, ...p2.cards].map((c) => c.id)).size, 4, "pages don't overlap");
  });

  test("#45 labels: legacy label is ANDed, add/remove tools are idempotent and race-safe", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Tags", columns: ["Todo"] } });
    const [x, y] = (
      await ok("POST", "/cards/batch", { body: { board_id: b.id, detail: "full", cards: [{ title: "x", labels: ["a", "b"] }, { title: "y", labels: ["c"] }] } })
    ).cards;
    let r = await ok("GET", `/search?board_id=${b.id}&label=a&labels=b,c&label_match_mode=any`);
    assert.deepEqual(r.cards.map((c) => c.title), ["x"], "label=a is required even in any mode");
    r = await ok("GET", `/search?board_id=${b.id}&labels=A,a,c&label_mode=any&sort_by=number`);
    assert.deepEqual(r.cards.map((c) => c.title), ["x", "y"]);

    let res = await ok("POST", `/cards/${y.id}/labels`, { body: { labels: ["d", "C"] } });
    assert.deepEqual(res.labels, ["c", "d"]);
    assert.equal(res.changed, true);
    res = await ok("POST", `/cards/${y.id}/labels`, { body: { labels: ["d"] } });
    assert.equal(res.changed, false);
    res = await ok("DELETE", `/cards/${y.id}/labels?labels=zzz`);
    assert.equal(res.changed, false);
    assert.equal((await call("POST", `/cards/${y.id}/labels`, { body: { labels: [] } })).status, 422);

    // concurrent taggers: nobody's label is lost
    await Promise.all(["p", "q", "r", "s"].map((l) => ok("POST", `/cards/${x.id}/labels`, { body: { labels: [l] } })));
    assert.deepEqual((await ok("GET", `/cards/${x.id}`)).labels.sort(), ["a", "b", "p", "q", "r", "s"]);
    res = await ok("DELETE", `/cards/${x.id}/labels?labels=p,Q`);
    assert.deepEqual(res.labels.sort(), ["a", "b", "r", "s"]);
  });

  test("#43 batch: detail=full returns full cards; MCP version tracks the tool schema", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Full", columns: ["Todo"] } });
    const r = await ok("POST", "/cards/batch", { body: { board_id: b.id, detail: "full", cards: [{ title: "f1", description: "desc" }] } });
    assert.equal(r.cards[0].description, "desc");
    assert.ok(r.cards[0].created_by);
    const init = await mcp(ADMIN, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.match(init.data.result.serverInfo.version, /^1\.\d+\.[0-9a-z]+$/);
  });

  test("#61 life log: typed kinds, totals, time zone days, summary vs targets", async () => {
    await ok("PATCH", "/logs/settings", { body: { timezone: "America/New_York", targets: { calories: 2000, protein_g: 150, water_ml: 2500 } } });
    assert.equal((await call("PATCH", "/logs/settings", { body: { timezone: "Mars/Olympus" } })).status, 400);

    // 02:00 UTC on Mar 2 is still Mar 1 in New York
    const food = await ok("POST", "/logs/food", {
      body: {
        meal: "dinner",
        occurred_at: "2026-03-02T02:00:00Z",
        items: [
          { name: "Chicken burrito", calories: 800, protein_g: 45, carbs_g: 80, fat_g: 30, micros: { iron_mg: 4 } },
          { name: "Soda", calories: 150, carbs_g: 39, sugar_g: 39 },
        ],
      },
    });
    assert.equal(food.kind, "food");
    assert.equal(food.date, "2026-03-01");
    assert.equal(food.title, "Chicken burrito, Soda");
    assert.equal(food.data.totals.calories, 950);
    assert.equal(food.data.totals.carbs_g, 119);
    assert.equal(food.data.totals.micros.iron_mg, 4);

    await ok("POST", "/logs/food", { body: { name: "Greek yogurt", calories: 150, protein_g: 20, date: "2026-03-01" } });
    await ok("POST", "/logs/water", { body: { amount: 16, unit: "oz", date: "2026-03-01" } });
    await ok("POST", "/logs/water", { body: { amount: 1, unit: "l", date: "2026-03-01" } });
    const wo = await ok("POST", "/logs/workout", {
      body: {
        type: "strength",
        duration_min: 50,
        date: "2026-03-01",
        exercises: [
          { name: "Bench press", sets: [{ reps: 8, weight: 60 }, { reps: 8, weight: 60 }, { reps: 6, weight: 65 }] },
          { name: "Row", sets: [{ reps: 10, weight: 100, unit: "lb" }] },
        ],
      },
    });
    assert.equal(wo.data.set_count, 4);
    assert.equal(wo.data.exercises[1].sets[0].weight_kg, 45.36);
    assert.equal(wo.data.volume_kg, 60 * 8 * 2 + 65 * 6 + 453.6);
    await ok("POST", "/logs", { body: { kind: "habit", data: { habit: "Meditate" }, date: "2026-03-01" } });
    await ok("POST", "/logs", { body: { kind: "metric", data: { name: "weight", value: 81.4, unit: "kg" }, date: "2026-03-01" } });
    const sleep = await ok("POST", "/logs", { body: { kind: "sleep", data: { hours: 7.5, quality: "good" }, date: "2026-03-01" } });
    assert.equal(sleep.title, "Sleep");
    assert.equal((await call("POST", "/logs", { body: { kind: "food", data: { calories: -5 } } })).status, 422);
    assert.equal((await call("POST", "/logs", { body: { kind: "Bad Kind!" } })).status, 422);
    assert.equal((await call("POST", "/logs/food", { body: { calories: 100 } })).status, 422);

    const day = await ok("GET", "/logs/summary?date=2026-03-01");
    const d = day.days[0];
    assert.equal(day.timezone, "America/New_York");
    assert.equal(d.nutrition.calories, 1100);
    assert.equal(d.nutrition.protein_g, 65);
    assert.equal(d.water_ml, 473 + 1000);
    assert.equal(d.workouts.count, 1);
    assert.equal(d.workouts.minutes, 50);
    assert.deepEqual(d.habits, [{ habit: "Meditate", done: true }]);
    assert.equal(d.other.sleep, 1);
    assert.deepEqual(day.progress.calories, { target: 2000, value: 1100, pct: 55 });
    assert.equal(day.latest_metrics.weight.value, 81.4);

    const week = await ok("GET", "/logs/summary?date_from=2026-02-24&date_to=2026-03-02");
    assert.equal(week.days.length, 7);
    assert.equal(week.totals.workouts, 1);
    assert.equal(week.averages.calories, 1100, "averaged over days with food logged");

    const list = await ok("GET", "/logs?kind=water,food&date_from=2026-03-01&date_to=2026-03-01&order=asc");
    assert.equal(list.total, 4);
    assert.equal((await ok("GET", "/logs?q=burrito")).entries[0].id, food.id);

    await ok("POST", "/logs/workout", { body: { date: "2026-03-03", exercises: [{ name: "bench press", sets: [{ reps: 5, weight: 70 }] }] } });
    const hist = await ok("GET", "/logs/exercises/history?exercise=Bench%20Press");
    assert.equal(hist.sessions.length, 2);
    assert.equal(hist.heaviest_set.weight_kg, 70);
    assert.equal(hist.best_est_1rm_kg.value, Math.round(70 * (1 + 5 / 30) * 10) / 10);
    assert.equal(hist.best_est_1rm_kg.date, "2026-03-03");
  });

  test("#61 life log: agent entries go through sign-off, revert, linking and the human-only policy", async () => {
    const bot = await ok("POST", "/tokens", { body: { name: "Food bot", kind: "agent" } });
    const card = await ok("POST", "/cards", { body: { board_id: board.id, title: "Cut to 80kg" } });
    const e = await ok("POST", "/logs/food", { token: bot.token, body: { name: "Apple", calories: 95, card_id: card.ref } });
    assert.equal(e.card_id, card.id);
    const pending = (await ok("GET", "/reviews")).events.find((x) => x.entity_id === e.id);
    assert.equal(pending.review.status, "pending");
    assert.ok((await ok("GET", `/cards/${card.id}/history`)).events.some((x) => x.entity_type === "log"), "linked logs appear in the card's history");

    const upd = await ok("PATCH", `/logs/${e.id}`, { token: bot.token, body: { data: { items: [{ name: "Apple", calories: 120 }] } } });
    assert.equal(upd.data.totals.calories, 120);
    const r = await ok("POST", "/reviews/reject", { body: { event_ids: [(await ok("GET", `/events?entity_id=${e.id}&limit=1`)).events[0].id] } });
    assert.equal(r.revert_errors.length, 0);
    assert.equal((await ok("GET", `/logs/${e.id}`)).data.totals.calories, 95);

    await ok("DELETE", `/logs/${e.id}`);
    assert.ok(!(await ok("GET", "/logs?q=Apple")).entries.length);
    await ok("DELETE", `/logs/${e.id}?restore=true`);
    assert.equal((await ok("GET", "/logs?q=Apple")).entries.length, 1);

    assert.equal((await call("PATCH", "/logs/settings", { token: bot.token, body: { agent_auto_approve: true } })).status, 403);
    await ok("PATCH", "/logs/settings", { token: bot.token, body: { targets: { fiber_g: 30 } } });
    await ok("PATCH", "/logs/settings", { body: { agent_auto_approve: true } });
    const auto = await ok("POST", "/logs/water", { token: bot.token, body: { amount: 250 } });
    const ev = (await ok("GET", `/events?entity_id=${auto.id}`)).events[0];
    assert.equal(ev.review.status, "approved");
    assert.equal(ev.review.reviewed_by.name, "Log policy");
    const s = await ok("GET", "/logs/settings");
    assert.equal(s.targets.fiber_g, 30);
    assert.equal(s.agent_auto_approve, true);
    await ok("DELETE", `/tokens/${bot.id}`);
  });

  test("#58 status categories: explicit per column, cross-board filter, defaults and backfill", async () => {
    const b1 = await ok("POST", "/boards", { body: { name: "Cat A" } });
    assert.deepEqual(b1.columns.map((c) => c.category), ["backlog", "todo", "in_progress", "done"]);
    const b2 = await ok("POST", "/boards", { body: { name: "Cat B", columns: ["Inbox", "Working on it", { name: "Stuck", category: "blocked" }, { name: "Shipped", is_done: true }] } });
    assert.deepEqual(b2.columns.map((c) => c.category), [null, null, "blocked", "done"], "never inferred from names; done columns get the done category");
    const working = b2.columns.find((c) => c.name === "Working on it");
    await ok("PATCH", `/columns/${working.id}`, { body: { category: "in_progress" } });
    assert.equal((await call("PATCH", `/columns/${working.id}`, { body: { category: "wip" } })).status, 422);

    await ok("POST", "/cards/batch", { body: { cards: [{ board_id: b1.id, title: "cat1", status: "Doing" }, { board_id: b2.id, title: "cat2", status: "Working on it" }, { board_id: b2.id, title: "cat3", status: "Stuck" }, { board_id: b2.id, title: "cat4", status: "Inbox" }] } });
    let r = await ok("GET", "/search?q=cat&status_category=in_progress&sort_by=number");
    assert.deepEqual(r.cards.map((c) => c.title), ["cat1", "cat2"]);
    assert.equal(r.cards[0].status_category, "in_progress");
    r = await ok("GET", "/search?q=cat&status_category=blocked,uncategorized&sort_by=number");
    assert.deepEqual(r.cards.map((c) => c.title), ["cat3", "cat4"]);

    const col = await ok("POST", `/boards/${b2.id}/columns`, { body: { name: "Archive", category: "done" } });
    assert.equal(col.is_done, true, "done category implies a done column");
    const ev = (await ok("GET", `/events?entity_id=${working.id}&limit=1`)).events[0];
    await ok("POST", `/events/${ev.id}/revert`, { body: {} });
    assert.equal((await ok("GET", `/boards/${b2.id}`)).columns.find((c) => c.id === working.id).category, null);
  });

  test("#57 runner: signed webhook → claude → comment + move, failure labelled, no double runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-runner-"));
    const fake = join(dir, "fake-claude.mjs");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const prompt = process.argv.at(-1);
if (prompt.includes("Title: please fail")) { console.error("boom: tool denied"); process.exit(2); }
console.log(JSON.stringify({ is_error: false, result: "did it: " + prompt.split("\\n").find((l) => l.startsWith("Title:")) }));
`,
    );
    chmodSync(fake, 0o755);
    const b = await ok("POST", "/boards", { body: { name: "Runner", columns: ["Backlog", "Ready for Dev", "Review", "Done"] } });
    const tok = await ok("POST", "/tokens", { body: { name: "Runner", kind: "agent" } });
    const runnerPort = PORT + 50;
    const hook = await ok("POST", "/webhooks", {
      body: { kind: "outbound", name: "Runner", board_id: b.id, config: { url: `http://127.0.0.1:${runnerPort}/relay`, columns: ["Ready for Dev"] } },
    });
    const runner = spawn(process.execPath, ["runner/relay-runner.mjs"], {
      env: {
        ...process.env,
        RELAY_URL: BASE,
        RELAY_TOKEN: tok.token,
        RELAY_WEBHOOK_SECRET: hook.secret,
        PORT: String(runnerPort),
        CLAUDE_BIN: fake,
        CLAUDE_ARGS: "-p --output-format json",
        RUNNER_STATE_FILE: join(dir, "seen.json"),
        RUNNER_WORKDIR: dir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let rlog = "";
    runner.stdout.on("data", (d) => (rlog += d));
    runner.stderr.on("data", (d) => (rlog += d));
    const waitFor = async (fn, what) => {
      const end = Date.now() + 10000;
      while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`timed out waiting for ${what}\n${rlog}`);
    };
    try {
      await waitFor(() => fetch(`http://127.0.0.1:${runnerPort}/healthz`).then((r) => r.ok).catch(() => false), "runner start");
      // unsigned requests are refused
      assert.equal((await fetch(`http://127.0.0.1:${runnerPort}/relay`, { method: "POST", body: "{}" })).status, 401);

      const good = await ok("POST", "/cards", { body: { board_id: b.id, title: "Add a README badge", description: "small change" } });
      await ok("POST", `/cards/${good.id}/move`, { body: { column: "Ready for Dev" } });
      const done = await waitFor(async () => {
        const c = await ok("GET", `/cards/${good.id}`);
        return c.column_name === "Review" && c;
      }, "card to reach Review");
      const bodies = done.comments.map((c) => c.body);
      assert.ok(bodies[0].includes("picked this up"));
      assert.ok(bodies.some((x) => x.includes("did it: Title: Add a README badge")));
      assert.equal(done.updated_by.name, "Runner");

      // redelivering the same event does not run it again
      const [d] = (await ok("GET", `/webhooks/deliveries?webhook_id=${hook.id}`)).deliveries;
      await ok("POST", `/webhooks/deliveries/${d.id}/retry`);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal((await ok("GET", `/cards/${good.id}`)).comments.length, done.comments.length);

      const bad = await ok("POST", "/cards", { body: { board_id: b.id, title: "please fail" } });
      await ok("POST", `/cards/${bad.id}/move`, { body: { column: "Ready for Dev" } });
      const failed = await waitFor(async () => {
        const c = await ok("GET", `/cards/${bad.id}`);
        return c.labels.includes("runner-failed") && c;
      }, "failure label");
      assert.equal(failed.column_name, "Ready for Dev");
      assert.ok(failed.comments.some((c) => c.body.includes("boom: tool denied")));
    } finally {
      runner.kill("SIGTERM");
      rmSync(dir, { recursive: true, force: true });
      await ok("DELETE", `/tokens/${tok.id}`);
    }
  });

  test("#56 OAuth: discovery, registration, consent, PKCE, MCP access, refresh rotation, revocation", async () => {
    // discovery from an unauthenticated MCP call
    const unauth = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(unauth.status, 401);
    const wa = unauth.headers.get("www-authenticate");
    assert.match(wa, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
    const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
    assert.equal(prm.resource, `${BASE}/mcp`);
    const asm = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);

    // registration
    const bad = await fetch(asm.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
    assert.equal(bad.status, 400);
    const reg = await (
      await fetch(asm.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })
    ).json();
    assert.ok(reg.client_id.startsWith("oac_"));

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "xyz", code_challenge: challenge, code_challenge_method: "S256", scope: "relay" });

    // wrong redirect never redirects; missing PKCE redirects with an error
    const wrong = await fetch(`${asm.authorization_endpoint}?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "https://evil.example/cb" })}`, { redirect: "manual" });
    assert.equal(wrong.status, 200);
    assert.match(await wrong.text(), /doesn(&#39;|')t match/);
    const nopkce = await fetch(`${asm.authorization_endpoint}?${new URLSearchParams({ ...Object.fromEntries(q), code_challenge: "" })}`, { redirect: "manual" });
    assert.equal(nopkce.status, 302);
    assert.match(nopkce.headers.get("location"), /error=invalid_request/);

    // consent page (not signed in → asks for the admin token after a one-time same-site reload)
    const first = await fetch(`${asm.authorization_endpoint}?${q}`, { redirect: "manual" });
    assert.match(await first.text(), /location\.replace/);
    const consent = await fetch(`${asm.authorization_endpoint}?${q}&_r=1`, { redirect: "manual" });
    const html = await consent.text();
    assert.equal(consent.headers.get("x-frame-options"), "DENY");
    assert.match(html, /name="admin_token"/);
    const form = new URLSearchParams();
    for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) form.set(m[1], m[2].replace(/&amp;/g, "&").replace(/&quot;/g, '"'));
    form.set("name", "Claude.ai");
    form.set("kind", "agent");
    form.set("access", "write");

    const tampered = new URLSearchParams(form);
    tampered.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback?x=1");
    tampered.set("decision", "approve");
    tampered.set("admin_token", ADMIN);
    assert.match(await (await fetch(asm.authorization_endpoint, { method: "POST", body: tampered, redirect: "manual" })).text(), /modified/);

    const wrongPw = new URLSearchParams(form);
    wrongPw.set("decision", "approve");
    wrongPw.set("admin_token", "nope");
    assert.match(await (await fetch(asm.authorization_endpoint, { method: "POST", body: wrongPw, redirect: "manual" })).text(), /didn(&#39;|')t work/);

    const approve = new URLSearchParams(form);
    approve.set("decision", "approve");
    approve.set("admin_token", ADMIN);
    const back = await fetch(asm.authorization_endpoint, { method: "POST", body: approve, redirect: "manual" });
    assert.equal(back.status, 302);
    const loc = new URL(back.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, "https://claude.ai/api/mcp/auth_callback");
    assert.equal(loc.searchParams.get("state"), "xyz");
    const code = loc.searchParams.get("code");

    const tok = (body) => fetch(asm.token_endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
    assert.equal((await (await tok({ grant_type: "authorization_code", code, code_verifier: "wrong-verifier-wrong-verifier-wrong", client_id: reg.client_id })).json()).error, "invalid_grant");
    // a failed attempt burns the code (single use)
    assert.equal((await tok({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id })).status, 400);

    // full successful round with a fresh code, via an owner session this time (no admin token field)
    const login = await call("POST", "/auth/login", { token: null, body: { token: ADMIN } });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const html2 = await (await fetch(`${asm.authorization_endpoint}?${q}`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(html2, /name="admin_token"/);
    const form2 = new URLSearchParams();
    for (const m of html2.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) form2.set(m[1], m[2].replace(/&amp;/g, "&"));
    form2.set("decision", "approve");
    form2.set("kind", "agent");
    form2.set("access", "write");
    form2.set("name", "Claude.ai");
    const back2 = await fetch(asm.authorization_endpoint, { method: "POST", body: form2, headers: { Cookie: cookie }, redirect: "manual" });
    const code2 = new URL(back2.headers.get("location")).searchParams.get("code");
    const issued = await (await tok({ grant_type: "authorization_code", code: code2, code_verifier: verifier, client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback" })).json();
    assert.ok(issued.access_token.startsWith("rly_"));
    assert.ok(issued.refresh_token);

    const init = await mcp(issued.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "claude-ai" } } });
    assert.equal(init.status, 200);
    const me = await ok("GET", "/me", { token: issued.access_token });
    assert.equal(me.actor.name, "Claude.ai (OAuth)");
    assert.equal(me.requires_review, true);

    const refreshed = await (await tok({ grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id: reg.client_id })).json();
    assert.ok(refreshed.access_token && refreshed.access_token !== issued.access_token);
    assert.equal((await call("GET", "/me", { token: issued.access_token })).status, 401, "old access token retired on rotation");
    assert.equal((await ok("GET", "/me", { token: refreshed.access_token })).actor.name, "Claude.ai (OAuth)");
    assert.equal((await tok({ grant_type: "refresh_token", refresh_token: issued.refresh_token })).status, 400, "refresh tokens are single use");

    // revoking in Relay ends it: refresh fails
    const t = (await ok("GET", "/tokens")).tokens.find((x) => x.name === "Claude.ai (OAuth)");
    await ok("DELETE", `/tokens/${t.id}`);
    assert.equal((await (await tok({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token })).json()).error, "invalid_grant");
  });

  test("#65 dedupe: near-duplicates refused, external ids upsert, idempotency keys replay", async () => {
    const at = "2026-04-10T12:00:00Z";
    const lunch = { name: "Turkey sandwich", calories: 520, protein_g: 32, occurred_at: at };
    const first = await ok("POST", "/logs/food", { body: lunch });
    assert.equal(first.status, "created");
    const dup = await call("POST", "/logs/food", { body: { ...lunch, occurred_at: "2026-04-10T12:06:00Z" } });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error.details.duplicate_of.id, first.id);
    assert.equal((await ok("POST", "/logs/food", { body: { ...lunch, occurred_at: "2026-04-10T12:06:00Z", allow_duplicate: true } })).status, "created");
    assert.equal((await ok("POST", "/logs/food", { body: { ...lunch, occurred_at: "2026-04-10T13:00:00Z" } })).status, "created", "outside the 10 min window");
    await ok("POST", "/logs/water", { body: { amount: 250, occurred_at: at } });
    assert.equal((await ok("POST", "/logs/water", { body: { amount: 250, occurred_at: at } })).status, "created", "water is exempt");

    const src = { kind: "metric", data: { name: "weight", value: 80.2, unit: "kg" }, date: "2026-04-10", source: "nori", external_id: "w-2026-04-10" };
    const a = await ok("POST", "/logs", { body: src });
    assert.equal(a.status, "created");
    assert.equal((await ok("POST", "/logs", { body: src })).status, "unchanged");
    const upd = await ok("POST", "/logs", { body: { ...src, data: { name: "weight", value: 80.0, unit: "kg" } } });
    assert.equal(upd.status, "updated");
    assert.equal(upd.id, a.id);
    await ok("DELETE", `/logs/${a.id}`);
    assert.equal((await ok("POST", "/logs", { body: src })).status, "kept_deleted", "a sync never resurrects a deleted entry");

    const k1 = await ok("POST", "/logs/water", { body: { amount: 500, idempotency_key: "glass-1" } });
    const k2 = await ok("POST", "/logs/water", { body: { amount: 500, idempotency_key: "glass-1" } });
    assert.equal(k2.replayed, true);
    assert.equal(k2.id, k1.id);
  });

  test("#68 bulk: batch_log is atomic and idempotent; CSV import maps kinds and re-imports cleanly", async () => {
    const entries = [
      { kind: "food", data: { items: [{ name: "Oats", calories: 300, protein_g: 10 }] }, date: "2026-05-01", external_id: "f1" },
      { kind: "water", data: { amount_ml: 400 }, date: "2026-05-01", external_id: "w1" },
      { kind: "metric", data: { name: "weight", value: 79.9 }, date: "2026-05-01", external_id: "m1" },
    ];
    const bad = await ok("POST", "/logs/batch", { body: { source: "sync", entries: [...entries, { kind: "food", data: { calories: -1 }, date: "2026-05-01" }] } });
    assert.equal(bad.applied, false);
    assert.equal(bad.counts.failed, 1);
    assert.equal((await ok("GET", "/logs?date_from=2026-05-01&date_to=2026-05-01")).total, 0);
    const dry = await ok("POST", "/logs/batch", { body: { source: "sync", entries, dry_run: true } });
    assert.equal(dry.results[0].status, "would_be_created");
    assert.equal((await ok("GET", "/logs?date_from=2026-05-01&date_to=2026-05-01")).total, 0);
    const good = await ok("POST", "/logs/batch", { body: { source: "sync", entries } });
    assert.deepEqual(good.counts, { created: 3, updated: 0, unchanged: 0, kept_deleted: 0, deleted: 0, not_found: 0, already_deleted: 0, failed: 0 });
    const again = await ok("POST", "/logs/batch", { body: { source: "sync", entries } });
    assert.equal(again.counts.unchanged, 3);

    const csv = [
      "date,time,kind,title,calories,protein_g,amount,unit,value,name,habit,done,notes,tags",
      "2026-05-02,08:15,food,Greek yogurt,150,20,,,,,,,breakfast,high-protein;dairy",
      '2026-05-02,10:00,water,,,,16,oz,,,,,"from the ""big"" bottle",',
      "2026-05-02,,metric,,,,,kg,79.5,weight,,,,",
      "2026-05-02,,habit,,,,,,,,Stretch,yes,,",
      "2026-05-02,,sleep,Slept ok,,,,,7.5,,,,,",
    ].join("\n");
    const preview = await ok("POST", "/logs/import", { body: { csv, dry_run: true } });
    assert.equal(preview.results.length, 5);
    assert.equal(preview.applied, false);
    const imp = await ok("POST", "/logs/import", { body: { csv } });
    assert.equal(imp.counts.created, 5);
    const day = await ok("GET", "/logs?date_from=2026-05-02&date_to=2026-05-02&order=asc");
    const by = Object.fromEntries(day.entries.map((e) => [e.kind, e]));
    assert.equal(by.food.data.totals.protein_g, 20);
    assert.deepEqual(by.food.tags, ["high-protein", "dairy"]);
    assert.equal(by.water.data.amount_ml, 473);
    assert.equal(by.water.notes, 'from the "big" bottle');
    assert.equal(by.metric.data.value, 79.5);
    assert.equal(by.habit.data.habit, "Stretch");
    assert.equal(by.sleep.data.value, 7.5);
    assert.equal(by.food.source, "csv");
    assert.equal((await ok("POST", "/logs/import", { body: { csv } })).counts.unchanged, 5, "re-import is a no-op");
    assert.equal((await call("POST", "/logs/import", { body: { csv: "kind\n" } })).status, 400);

    const dump = await ok("GET", "/export");
    assert.ok(dump.logs.some((l) => l.source === "csv"));
    assert.ok(dump.log_settings);
  });

  test("#64 library: save foods/meals/workouts, log by name or alias with servings", async () => {
    const egg = await ok("POST", "/library", { body: { kind: "food", name: "Egg", data: { quantity: 1, unit: "large", calories: 72, protein_g: 6.3, fat_g: 4.8, micros: { choline_mg: 147 } } } });
    assert.equal(egg.kind, "food");
    assert.equal((await call("POST", "/library", { body: { kind: "food", name: "egg", data: { calories: 1 } } })).status, 409);
    await ok("POST", "/library", {
      body: { kind: "meal", name: "Usual breakfast", aliases: ["the usual"], data: { meal: "breakfast", items: [{ name: "Oats", calories: 300, protein_g: 10 }, { name: "Banana", calories: 105, carbs_g: 27 }] } },
    });
    const two = await ok("POST", "/logs/saved", { body: { name: "egg", servings: 2, date: "2026-06-01" } });
    assert.equal(two.title, "Egg ×2");
    assert.equal(two.data.totals.calories, 144);
    assert.equal(two.data.items[0].quantity, 2);
    assert.equal(two.data.totals.micros.choline_mg, 294);
    const usual = await ok("POST", "/logs/saved", { body: { name: "The Usual", date: "2026-06-01" } });
    assert.equal(usual.data.meal, "breakfast");
    assert.equal(usual.data.totals.calories, 405);
    assert.equal(usual.library_item.name, "Usual breakfast");
    const miss = await call("POST", "/logs/saved", { body: { name: "Eggz" } });
    assert.equal(miss.status, 404);

    const wo = await ok("POST", "/logs/workout", { body: { date: "2026-06-01", type: "strength", exercises: [{ name: "Squat", sets: [{ reps: 5, weight: 100 }, { reps: 5, weight: 100 }] }] } });
    const tpl = await ok("POST", "/library", { body: { name: "Leg day", from_log_id: wo.id } });
    assert.equal(tpl.kind, "workout");
    assert.equal(tpl.data.exercises[0].sets.length, 2);
    const done = await ok("POST", "/logs/saved", { body: { name: "Leg day", date: "2026-06-02", duration_min: 55 } });
    assert.equal(done.data.volume_kg, 1000);
    assert.equal(done.data.duration_min, 55);

    const lib = await ok("GET", "/library");
    const eggNow = lib.items.find((x) => x.name === "Egg");
    assert.equal(eggNow.use_count, 1);
    await ok("PATCH", `/library/${egg.id}`, { body: { archived: true } });
    assert.equal((await call("POST", "/logs/saved", { body: { name: "Egg" } })).status, 404);
  });

  test("#63 habits: schedules, check-ins upsert per day, streaks and due today", async () => {
    await ok("PATCH", "/logs/settings", { body: { timezone: "UTC" } });
    const med = await ok("POST", "/habits", { body: { name: "Meditate" } });
    await ok("POST", "/habits", { body: { name: "Gym", schedule: "weekly", times_per_week: 3 } });
    await ok("POST", "/habits", { body: { name: "Water", target_value: 8, unit: "glasses" } });
    await ok("POST", "/habits", { body: { name: "Piano", schedule: "weekdays", weekdays: ["mon", "wed", "fri"] } });
    assert.equal((await call("POST", "/habits", { body: { name: "Bad", schedule: "weekly" } })).status, 422);
    assert.equal((await call("POST", "/habits", { body: { name: "meditate" } })).status, 409);

    // Meditate: Jun 8-10 done (Mon-Wed), Jun 11 today not yet → streak 3 (today still open)
    for (const d of ["2026-06-05", "2026-06-08", "2026-06-09", "2026-06-10"]) await ok("POST", "/habits/check", { body: { habit: "Meditate", date: d } });
    let st = await ok("GET", "/habits?date=2026-06-11");
    const m = st.habits.find((h) => h.name === "Meditate");
    assert.equal(m.streak.current, 3);
    assert.equal(m.today.due, true);
    assert.equal(m.last_14.at(-2).done, true);

    // Agents checking the same day twice don't double-count; done:false records a skip
    const a = await ok("POST", "/habits/check", { body: { habit: med.id, date: "2026-06-11" } });
    const b = await ok("POST", "/habits/check", { body: { habit: "meditate", date: "2026-06-11" } });
    assert.equal(a.entry.id, b.entry.id);
    assert.equal(b.entry.status, "unchanged");
    assert.equal(b.habit.streak.current, 4);
    assert.equal(b.habit.today.due, false);

    // Target habit: accumulate glasses until the target is hit
    await ok("POST", "/habits/check", { body: { habit: "Water", date: "2026-06-11", value: 5, add: true } });
    let w = await ok("POST", "/habits/check", { body: { habit: "Water", date: "2026-06-11", value: 2, add: true } });
    assert.equal(w.entry.data.value, 7);
    assert.equal(w.habit.today.done, false);
    w = await ok("POST", "/habits/check", { body: { habit: "Water", date: "2026-06-11", value: 1, add: true } });
    assert.equal(w.entry.data.value, 8);
    assert.equal(w.habit.today.done, true);

    // Weekly 3x: last week (Jun 1-7) met; this week (from Jun 8) 2 so far → still due, streak counts last week
    for (const d of ["2026-06-01", "2026-06-03", "2026-06-05", "2026-06-08", "2026-06-10"]) await ok("POST", "/habits/check", { body: { habit: "Gym", date: d } });
    st = await ok("GET", "/habits?date=2026-06-11");
    const g = st.habits.find((h) => h.name === "Gym");
    assert.deepEqual(g.this_week, { done: 2, target: 3 });
    assert.equal(g.today.due, true);
    assert.equal(g.streak.current, 1);
    assert.equal(g.streak.unit, "weeks");

    // Weekdays: Thursday Jun 11 isn't scheduled for Piano
    await ok("POST", "/habits/check", { body: { habit: "Piano", date: "2026-06-08" } });
    await ok("POST", "/habits/check", { body: { habit: "Piano", date: "2026-06-10" } });
    st = await ok("GET", "/habits?date=2026-06-11");
    const p = st.habits.find((h) => h.name === "Piano");
    assert.equal(p.today.scheduled, false);
    assert.equal(p.today.due, false);
    assert.equal(p.streak.current, 2);

    // Habit definitions are history events and can be reverted
    const upd = await ok("PATCH", `/habits/${med.id}`, { body: { name: "Meditate 10 min" } });
    assert.equal(upd.name, "Meditate 10 min");
    const ev = (await ok("GET", `/events?entity_id=${med.id}&limit=1`)).events[0];
    assert.equal(ev.entity_type, "habit");
    await ok("POST", `/events/${ev.id}/revert`, { body: {} });
    assert.ok((await ok("GET", "/habits")).habits.some((h) => h.name === "Meditate"));
  });

  test("#66/#67/#62 day timeline, journal, progress, weekly report, get_today + MCP resources", async () => {
    await ok("PATCH", "/logs/settings", { body: { timezone: "UTC", targets: { calories: 2000, protein_g: 150, water_ml: 2000 } } });
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    // tasks + logs on the same day
    const b = await ok("POST", "/boards", { body: { name: "Today board" } });
    const t1 = await ok("POST", "/cards", { body: { board_id: b.id, title: "Ship it", column: "Doing", due_on: today } });
    await ok("POST", "/cards", { body: { board_id: b.id, title: "Late thing", due_on: yesterday } });
    await ok("POST", "/cards", { body: { board_id: b.id, title: "Tomorrow thing", due_on: tomorrow } });
    const t2 = await ok("POST", "/cards", { body: { board_id: b.id, title: "Done today" } });
    await ok("POST", `/cards/${t2.id}/move`, { body: { column: "Done" } });
    await ok("POST", `/cards/${t1.id}/comments`, { body: { body: "halfway" } });
    await ok("POST", "/logs/food", { body: { name: "Lunch bowl", calories: 700, protein_g: 45 } });
    await ok("POST", "/logs/water", { body: { amount: 500 } });
    await ok("POST", "/habits", { body: { name: "Read" } });

    const j1 = await ok("POST", "/journal", { body: { text: "Good focus this morning.", mood: 4 } });
    const j2 = await ok("POST", "/journal", { body: { text: "Afternoon slump." } });
    assert.equal(j2.id, j1.id);
    assert.equal(j2.data.text, "Good focus this morning.\n\nAfternoon slump.");
    assert.equal(j2.data.mood, 4);
    // Intention and mood can be set without writing text; text is kept.
    const j3 = await ok("POST", "/journal", { body: { intention: "  Be present at dinner. " } });
    assert.equal(j3.id, j1.id);
    assert.equal(j3.data.intention, "Be present at dinner.");
    assert.equal(j3.data.text, "Good focus this morning.\n\nAfternoon slump.");
    const j4 = await ok("POST", "/journal", { body: { mood: 5 } });
    assert.equal(j4.data.mood, 5);
    assert.equal(j4.data.intention, "Be present at dinner.");
    const cleared = await ok("POST", "/journal", { body: { mood: null } });
    assert.equal(cleared.data.mood, undefined);
    assert.equal(cleared.data.intention, "Be present at dinner.");
    await ok("POST", "/journal", { body: { mood: 4 } });
    const empty = await call("POST", "/journal", { body: {} });
    assert.equal(empty.status, 400);

    const day = await ok("GET", `/days/${today}`);
    assert.ok(day.tasks.completed.some((c) => c.id === t2.id));
    assert.ok(day.tasks.created.some((c) => c.id === t1.id));
    assert.ok(day.tasks.commented.some((c) => c.id === t1.id));
    assert.equal(day.journal.mood, 4);
    assert.equal(day.journal.intention, "Be present at dinner.");
    assert.ok(day.timeline.some((x) => x.type === "log" && x.title === "Lunch bowl"));
    assert.ok(day.timeline.some((x) => x.type === "task" && x.kind === "completed"));
    assert.ok(day.timeline.every((x, i, a) => i === 0 || a[i - 1].at <= x.at), "chronological");
    assert.equal((await call("GET", "/days/not-a-date")).status, 400);

    const td = await ok("GET", "/today");
    assert.equal(td.date, today);
    assert.ok(td.tasks.overdue.some((c) => c.title === "Late thing"));
    assert.ok(td.tasks.due_today.some((c) => c.title === "Ship it"));
    assert.ok(td.tasks.due_tomorrow.some((c) => c.title === "Tomorrow thing"));
    assert.ok(td.tasks.in_progress.some((c) => c.title === "Ship it"), "Doing has the in_progress category");
    assert.ok(td.tasks.completed_today.some((c) => c.title === "Done today"));
    assert.ok(td.habits.due.some((h) => h.name === "Read"));
    assert.equal(td.nutrition.remaining.protein_g, Math.max(0, 150 - td.nutrition.so_far.protein_g));
    assert.ok(td.water_ml >= 500);
    assert.equal(td.journal.mood, 4);

    // progress & weekly report
    for (const [d, v] of [["2026-07-01", 82.0], ["2026-07-03", 81.6], ["2026-07-06", 81.4], ["2026-07-09", 81.0]]) {
      await ok("POST", "/logs", { body: { kind: "metric", data: { name: "weight", value: v, unit: "kg" }, date: d } });
    }
    await ok("POST", "/logs/workout", { body: { date: "2026-07-06", exercises: [{ name: "Deadlift", sets: [{ reps: 5, weight: 140 }] }] } });
    await ok("POST", "/logs/workout", { body: { date: "2026-07-08", duration_min: 40, exercises: [{ name: "Deadlift", sets: [{ reps: 3, weight: 150 }] }] } });
    await ok("POST", "/logs/food", { body: { name: "Day food", calories: 2100, protein_g: 140, date: "2026-07-07" } });
    const prog = await ok("GET", "/progress?date_from=2026-07-01&date_to=2026-07-12&metric=weight");
    const w = prog.metrics[0];
    assert.equal(w.name, "weight");
    assert.equal(w.points, 4);
    assert.equal(w.series[1].avg_7d, 81.8);
    assert.equal(w.change, Math.round((w.latest.avg_7d - 82.0) * 10) / 10);
    const dl = prog.personal_records.find((r) => r.exercise === "Deadlift");
    assert.equal(dl.heaviest.weight_kg, 150);
    assert.equal(dl.new_in_range, true);
    const wk = prog.weekly.find((x) => x.week === "2026-07-06");
    assert.equal(wk.workouts, 2);
    assert.equal(wk.avg_calories, 2100);

    const rep = await ok("GET", "/reports/weekly?week_of=2026-07-08");
    assert.deepEqual(rep.week, { start: "2026-07-06", end: "2026-07-12" });
    assert.ok(rep.highlights.some((h) => h.includes("2 workouts")));
    assert.ok(rep.highlights.some((h) => h.includes("New record: Deadlift 150")));
    assert.ok(rep.highlights.some((h) => h.startsWith("Weight (7-day avg)")));

    // MCP resources
    const init = await mcp(ADMIN, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.data.result.capabilities.resources);
    const list = await mcp(ADMIN, { jsonrpc: "2.0", id: 2, method: "resources/list" }, init.session);
    assert.ok(list.data.result.resources.some((r) => r.uri === "relay://today"));
    const read = await mcp(ADMIN, { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "relay://today" } }, init.session);
    assert.equal(JSON.parse(read.data.result.contents[0].text).date, today);
    const dayRes = await mcp(ADMIN, { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: `relay://day/${today}` } }, init.session);
    assert.ok(JSON.parse(dayRes.data.result.contents[0].text).timeline.length);
    const nope = await mcp(ADMIN, { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "relay://nope" } }, init.session);
    assert.equal(nope.data.error.code, -32002);
  });

  test("batch tools handle 50 cards in one transaction with correct ordering", async () => {
    const b = await ok("POST", "/boards", { body: { name: "Bulk", columns: ["A", "B"] } });
    const cards = Array.from({ length: 50 }, (_, i) => ({ title: `bulk ${i}`, column: i % 2 ? "B" : "A", client_ref: `r${i}` }));
    const res = await ok("POST", "/cards/batch", { body: { board_id: b.id, cards } });
    assert.equal(res.succeeded, 50);
    const nums = res.cards.map((c) => Number(c.ref.slice(1)));
    assert.deepEqual(nums, [...nums].sort((x, y) => x - y), "numbers increase in input order");
    assert.equal(new Set(nums).size, 50);
    let full = await ok("GET", `/boards/${b.id}`);
    assert.deepEqual(full.columns[0].cards.map((c) => c.title), cards.filter((_, i) => i % 2 === 0).map((c) => c.title));

    // move all of A to the top of B, each at index 0 → reversed order, in one call
    const aCards = full.columns[0].cards;
    const mv = await ok("POST", "/cards/batch-update", { body: { updates: aCards.map((c) => ({ card_id: c.id, column: "B", position: 0 })), detail: "full" } });
    assert.equal(mv.succeeded, 25);
    assert.equal(mv.cards[0].column_name, "B");
    assert.ok(Array.isArray(mv.cards[0].comments));
    full = await ok("GET", `/boards/${b.id}`);
    assert.equal(full.columns[0].cards.length, 0);
    assert.deepEqual(full.columns[1].cards.slice(0, 25).map((c) => c.title), [...aCards].reverse().map((c) => c.title));
    const hist = await ok("GET", `/cards/${aCards[0].id}/history`);
    assert.equal(hist.events.at(-1).action, "move");
  });

  test("#69 life-log entries are findable: search_everything, card-search hint, get_me pointer", async () => {
    const snack = await ok("POST", "/logs/food", {
      body: { meal: "snack", date: "2026-12-07", items: [{ name: "Banana", calories: 105, protein_g: 1.3 }, { name: "Granola", calories: 130, protein_g: 3 }], title: "Banana, Liquid IV, granola" },
    });
    for (const q of ["nutrition", "calories", "food", "granola", "snack banana"]) {
      const r = await ok("GET", `/search/all?q=${encodeURIComponent(q)}&date_from=2026-12-07&date_to=2026-12-07`);
      const hit = r.logs.items.find((x) => x.id === snack.id);
      assert.ok(hit, `"${q}" should find the snack`);
      assert.equal(hit.calories, 235);
      assert.deepEqual(hit.items, ["Banana", "Granola"]);
    }
    const byDay = await ok("GET", "/search/all?date_from=2026-12-07&date_to=2026-12-07&types=logs");
    assert.ok(byDay.logs.items.some((x) => x.id === snack.id));
    assert.equal((await call("GET", "/search/all")).status, 400);

    const cards = await ok("GET", "/search?q=granola");
    assert.equal(cards.total, 0);
    assert.ok(cards.also.life_log_matches >= 1);
    assert.match(cards.also.hint, /search_everything/);

    const me = await ok("GET", "/me");
    assert.match(me.where_things_live.life_log, /list_logs/);
    const init = await mcp(ADMIN, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.match(init.data.result.instructions, /search_everything/);
  });

  test("iOS: versions, generic idempotency (body + header), per-op key scope", async () => {
    const me = await ok("GET", "/me");
    assert.equal(me.api_version, 1);
    assert.match(me.server_version, /^1\.\d+\.[0-9a-z]+$/);
    assert.ok(me.schema_version >= 11);
    const health = await (await fetch(`${BASE}/healthz`)).json();
    assert.equal(health.server_version, me.server_version);

    const todo = col("To do");
    const a = await ok("POST", "/cards", { body: { board_id: board.id, column_id: todo, title: "Idem A", idempotency_key: "ios-1" } });
    const b = await ok("POST", "/cards", { body: { board_id: board.id, column_id: todo, title: "Idem A", idempotency_key: "ios-1" } });
    assert.equal(b.id, a.id);
    assert.equal(b.replayed, true);
    const h1 = await ok("POST", "/cards", { body: { board_id: board.id, column_id: todo, title: "Idem H" }, headers: { "Idempotency-Key": "ios-2" } });
    const h2 = await ok("POST", "/cards", { body: { board_id: board.id, column_id: todo, title: "Idem H" }, headers: { "Idempotency-Key": "ios-2" } });
    assert.equal(h2.id, h1.id);
    // Same key on a different operation does not replay the card.
    const c = await ok("POST", `/cards/${a.id}/comments`, { body: { body: "hi", idempotency_key: "ios-1" } });
    assert.equal(c.card_id, a.id);
    assert.notEqual(c.replayed, true);
    // A failed call is not stored, so the retry really retries.
    const bad = await call("PATCH", `/cards/${a.id}`, { body: { title: "x", expected_version: 999, idempotency_key: "ios-3" } });
    assert.equal(bad.status, 409);
    const good = await ok("PATCH", `/cards/${a.id}`, { body: { title: "Idem A2", idempotency_key: "ios-3" } });
    assert.equal(good.title, "Idem A2");

    // Unchecking a habit removes the check-in instead of recording a skip.
    const hab = await ok("POST", "/habits", { body: { name: "iOS undo habit" } });
    const on = await ok("POST", "/habits/check", { body: { habit: hab.id } });
    assert.equal(on.habit.today.done, true);
    const off = await ok("POST", "/habits/check", { body: { habit: hab.id, undo: true } });
    assert.equal(off.entry, null);
    assert.equal(off.habit.today.done, false);
    assert.equal((await ok("GET", `/logs/${on.entry.id}`)).deleted, true);
    const back = await ok("POST", "/habits/check", { body: { habit: hab.id } });
    assert.equal(back.habit.today.done, true);

    // DELETE accepts a JSON body as well as query parameters.
    await ok("POST", `/cards/${a.id}/labels`, { body: { labels: ["ios", "keep"] } });
    const unlabelled = await ok("DELETE", `/cards/${a.id}/labels`, { body: { labels: ["ios"] } });
    assert.deepEqual(unlabelled.labels, ["keep"]);
    const comments = await ok("GET", `/cards/${a.id}/comments`);
    assert.equal(comments.comments[0].id, c.id);
    const gone = await ok("DELETE", `/comments/${c.id}`);
    assert.equal(gone.deleted, true);

    // Every operation publishes a typed response; entities are shared components.
    const spec = (await call("GET", "/openapi.json", { token: null })).data;
    assert.equal(spec.info.version, me.server_version);
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [m, o] of Object.entries(methods)) {
        if (path.startsWith("/auth/")) continue;
        const schema = Object.values(o.responses).find((r) => r.content)?.content["application/json"].schema;
        assert.ok(schema && (schema.properties || schema.$ref || schema.anyOf), `${m.toUpperCase()} ${path} has an untyped response`);
      }
    }
    for (const name of ["Card", "Board", "Column", "LogEntry", "Habit", "HabitStatus", "LibraryItem", "Event", "SyncResponse"]) assert.ok(spec.components.schemas[name], `components.schemas.${name}`);
    assert.ok(!JSON.stringify(spec.components.schemas).includes('"additionalProperties":false'), "responses must stay open for new fields");
  });

  test("iOS: /sync full snapshot pages, then deltas with tombstones and order", async () => {
    const pages = [];
    let cursor;
    for (let i = 0; i < 50; i++) {
      const r = await ok("GET", `/sync?limit=7${cursor ? `&cursor=${cursor}` : ""}`);
      pages.push(r);
      cursor = r.cursor;
      if (!r.has_more) break;
    }
    assert.ok(pages.length > 1, "small limit should page");
    assert.equal(pages[0].full, true);
    const ids = new Set(pages.flatMap((p) => [...p.boards, ...p.columns, ...p.cards, ...p.logs, ...p.habits, ...p.library, ...p.comments].map((x) => x.id)));
    assert.ok(ids.has(board.id));
    assert.ok(pages.some((p) => p.settings.log && Array.isArray(p.settings.labels)));

    const idle = await ok("GET", `/sync?cursor=${cursor}`);
    assert.equal(idle.has_more, false);
    assert.equal(idle.full, false);
    assert.equal(idle.cards.length + idle.logs.length + idle.boards.length, 0);
    assert.equal(idle.cursor, cursor);

    const todo = col("To do");
    const card = await ok("POST", "/cards", { body: { board_id: board.id, column_id: todo, title: "Sync me", position: 0 } });
    const log = await ok("POST", "/logs/water", { body: { amount: 250 } });
    const d1 = await ok("GET", `/sync?cursor=${cursor}`);
    assert.deepEqual(d1.cards.map((c) => c.id), [card.id]);
    assert.deepEqual(d1.logs.map((l) => l.id), [log.id]);
    assert.equal(d1.order.cards[todo][0], card.id, "order lists the column's live cards");
    await ok("PATCH", `/cards/${card.id}`, { body: { archived: true } });
    await ok("DELETE", `/logs/${log.id}`);
    const d2 = await ok("GET", `/sync?cursor=${d1.cursor}`);
    assert.equal(d2.cards[0].archived, true);
    assert.equal(d2.logs[0].deleted, true);
    assert.ok(!d2.order.cards[todo].includes(card.id));
    assert.equal((await call("GET", "/sync?cursor=bogus")).status, 400);
  });

  test("iOS: batch_log deletes by (source, external_id), atomically with upserts", async () => {
    const up = await ok("POST", "/logs/batch", {
      body: { source: "apple_health", entries: [{ kind: "water", data: { amount_ml: 300 }, external_id: "hk-1" }, { kind: "water", data: { amount_ml: 400 }, external_id: "hk-2" }] },
    });
    assert.equal(up.counts.created, 2);
    const del = await ok("POST", "/logs/batch", {
      body: { source: "apple_health", entries: [{ kind: "water", data: { amount_ml: 500 }, external_id: "hk-3" }], deletes: [{ external_id: "hk-1" }, { external_id: "nope" }] },
    });
    assert.equal(del.counts.deleted, 1);
    assert.equal(del.counts.not_found, 1);
    assert.equal(del.counts.created, 1);
    assert.equal(del.delete_results[0].entry.deleted, true);
    const again = await ok("POST", "/logs/batch", { body: { deletes: [{ source: "apple_health", external_id: "hk-1" }] } });
    assert.equal(again.delete_results[0].status, "already_deleted");
    // Re-sending a deleted sample keeps it deleted (kept_deleted), as before.
    const resend = await ok("POST", "/logs/batch", { body: { source: "apple_health", entries: [{ kind: "water", data: { amount_ml: 300 }, external_id: "hk-1" }] } });
    assert.equal(resend.results[0].status, "kept_deleted");
    // Invalid delete (no source) blocks the whole atomic batch.
    const bad = await ok("POST", "/logs/batch", { body: { entries: [{ kind: "water", data: { amount_ml: 1 }, source: "x", external_id: "y" }], deletes: [{ external_id: "hk-2" }] } });
    assert.equal(bad.applied, false);
    assert.equal(bad.delete_results[0].ok, false);
    assert.equal((await call("POST", "/logs/batch", { body: {} })).status, 400);
  });

  test("revoked tokens stop working", async () => {
    await ok("DELETE", `/tokens/${agentId}`);
    assert.equal((await call("GET", "/me", { token: agentToken })).status, 401);
  });
});
