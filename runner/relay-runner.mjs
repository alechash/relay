#!/usr/bin/env node
// Relay agent runner (#57): receives Relay's outbound `card.entered_column` webhook on your machine,
// runs Claude Code on the card, and reports back to Relay with its own token.
//
// Zero dependencies (Node 18+). Configure with environment variables (see runner/README.md):
//   RELAY_URL              https://relay.<you>.workers.dev
//   RELAY_TOKEN            an agent token for the runner (Relay → Settings → Tokens)
//   RELAY_WEBHOOK_SECRET   the outbound webhook's whsec_… secret
//   PORT / HOST            where to listen (default 127.0.0.1:8788)
//   RUNNER_WORKDIR         directory Claude Code runs in (default: current directory)
//   RUNNER_WORKDIRS        optional JSON {"<board name or id>": "/path"} to pick a directory per board
//   CLAUDE_BIN             default "claude"
//   CLAUDE_ARGS            default "-p --output-format json --permission-mode acceptEdits"
//   RUNNER_DONE_COLUMN     column to move the card to on success (default "Review"; "" = don't move)
//   RUNNER_FAIL_LABEL      label added on failure (default "runner-failed")
//   RUNNER_TIMEOUT_MIN     per-card time limit (default 30)
//   RUNNER_STATE_FILE      where processed event ids are remembered (default ~/.relay-runner-seen.json)

import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

const env = process.env;
const cfg = {
  relayUrl: (env.RELAY_URL || "").replace(/\/+$/, ""),
  token: env.RELAY_TOKEN || "",
  secret: env.RELAY_WEBHOOK_SECRET || "",
  port: Number(env.PORT || 8788),
  host: env.HOST || "127.0.0.1",
  workdir: env.RUNNER_WORKDIR || process.cwd(),
  workdirs: env.RUNNER_WORKDIRS ? JSON.parse(env.RUNNER_WORKDIRS) : {},
  claudeBin: env.CLAUDE_BIN || "claude",
  claudeArgs: splitArgs(env.CLAUDE_ARGS ?? "-p --output-format json --permission-mode acceptEdits"),
  doneColumn: env.RUNNER_DONE_COLUMN ?? "Review",
  failLabel: env.RUNNER_FAIL_LABEL || "runner-failed",
  timeoutMs: Number(env.RUNNER_TIMEOUT_MIN || 30) * 60_000,
  stateFile: env.RUNNER_STATE_FILE || join(homedir(), ".relay-runner-seen.json"),
};

for (const [k, v] of [["RELAY_URL", cfg.relayUrl], ["RELAY_TOKEN", cfg.token], ["RELAY_WEBHOOK_SECRET", cfg.secret]]) {
  if (!v) {
    console.error(`relay-runner: ${k} is required`);
    process.exit(1);
  }
}

/** Minimal shell-like split: spaces separate, single/double quotes group. No shell is ever invoked. */
function splitArgs(s) {
  const out = [];
  let cur = "";
  let quote = null;
  let any = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") (quote = ch), (any = true);
    else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur), (cur = ""), (any = false);
    } else cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- dedupe (persisted)

let seen = new Map();
try {
  seen = new Map(Object.entries(JSON.parse(readFileSync(cfg.stateFile, "utf8"))));
} catch {}
function remember(eventId) {
  seen.set(eventId, Date.now());
  const cutoff = Date.now() - 30 * 86400_000;
  for (const [k, t] of seen) if (t < cutoff) seen.delete(k);
  try {
    writeFileSync(cfg.stateFile, JSON.stringify(Object.fromEntries(seen)));
  } catch (e) {
    log("warning: could not persist state file", e.message);
  }
}

// ---------------------------------------------------------------- Relay API

async function relay(method, path, body, sessionId) {
  const res = await fetch(`${cfg.relayUrl}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
      "X-Relay-Client": `relay-runner/1 (${hostname()})`,
      ...(sessionId ? { "X-Relay-Session": sessionId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${data?.error?.message ?? ""}`);
  return data;
}

// ---------------------------------------------------------------- jobs

const queue = [];
let running = false;

function buildPrompt(p) {
  const c = p.card;
  const desc = (c.description || "(no description)").slice(0, 50_000);
  return [
    `You are working on task ${c.ref} from the user's Relay board "${p.board.name}" (column "${p.column.name}").`,
    ``,
    `Title: ${c.title}`,
    c.labels?.length ? `Labels: ${c.labels.join(", ")}` : null,
    c.priority && c.priority !== "none" ? `Priority: ${c.priority}` : null,
    c.due_on ? `Due: ${c.due_on}` : null,
    ``,
    `Description:`,
    desc,
    ``,
    `Do the task in the current repository. When you finish, reply with a short summary of what you changed and anything the user should check.`,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

function runClaude(prompt, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cfg.claudeBin, [...cfg.claudeArgs, prompt], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      err += `\n[runner] timed out after ${cfg.timeoutMs / 60000} min`;
      child.kill("SIGTERM");
    }, cfg.timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, text: "", err: `Could not start ${cfg.claudeBin}: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let text = out.trim();
      let ok = code === 0;
      try {
        const j = JSON.parse(text);
        text = j.result ?? text;
        if (j.is_error) ok = false;
      } catch {}
      resolve({ ok, text, err: err.trim(), code });
    });
  });
}

async function work(p) {
  const c = p.card;
  const session = `runner-${p.event_id}`;
  const cwd = cfg.workdirs[p.board.name] || cfg.workdirs[p.board.id] || cfg.workdir;
  log(`start ${c.ref} "${c.title}" in ${cwd}`);
  try {
    await relay("POST", `/cards/${c.id}/comments`, { body: `Runner on \`${hostname()}\` picked this up (event \`${p.event_id}\`).`, reason: "Runner started" }, session);
  } catch (e) {
    log("could not post start comment:", e.message);
  }
  const r = await runClaude(buildPrompt(p), cwd);
  try {
    if (r.ok) {
      const summary = (r.text || "(no output)").slice(0, 8000);
      await relay("POST", `/cards/${c.id}/comments`, { body: `**Runner finished.**\n\n${summary}`, reason: "Runner result" }, session);
      if (cfg.doneColumn) {
        try {
          await relay("POST", `/cards/${c.id}/move`, { column: cfg.doneColumn, reason: "Runner finished" }, session);
        } catch (e) {
          await relay("POST", `/cards/${c.id}/comments`, { body: `Couldn't move to "${cfg.doneColumn}": ${e.message}`, reason: "Runner move failed" }, session);
        }
      }
      log(`done ${c.ref}`);
    } else {
      const tail = (r.err || r.text || "").slice(-4000);
      await relay("POST", `/cards/${c.id}/comments`, { body: `**Runner failed** (exit ${r.code ?? "?"}).\n\n\`\`\`\n${tail}\n\`\`\``, reason: "Runner failure" }, session);
      await relay("POST", `/cards/${c.id}/labels`, { labels: [cfg.failLabel], reason: "Runner failure" }, session);
      log(`failed ${c.ref}`);
    }
  } catch (e) {
    log(`could not report back for ${c.ref}:`, e.message);
  }
}

async function drain() {
  if (running) return;
  running = true;
  while (queue.length) await work(queue.shift());
  running = false;
}

// ---------------------------------------------------------------- HTTP

function verify(headers, raw) {
  const ts = headers["x-relay-timestamp"];
  const sig = headers["x-relay-signature"] || "";
  if (!ts || !sig) return "missing signature headers";
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return "timestamp outside the 5 minute window";
  const expected = Buffer.from(`sha256=${createHmac("sha256", cfg.secret).update(`${ts}.${raw}`).digest("hex")}`);
  const got = Buffer.from(sig);
  return got.length === expected.length && timingSafeEqual(got, expected) ? null : "bad signature";
}

const server = createServer((req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true, queued: queue.length, running });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  let raw = "";
  req.on("data", (d) => {
    raw += d;
    if (raw.length > 1_000_000) req.destroy();
  });
  req.on("end", () => {
    const bad = verify(req.headers, raw);
    if (bad) {
      log("rejected delivery:", bad);
      return reply(401, { error: bad });
    }
    let p;
    try {
      p = JSON.parse(raw);
    } catch {
      return reply(400, { error: "invalid JSON" });
    }
    if (p.type !== "card.entered_column") return reply(202, { ignored: p.type });
    const eventId = req.headers["x-relay-event-id"] || p.event_id;
    if (seen.has(eventId)) return reply(200, { duplicate: true });
    remember(eventId);
    queue.push(p);
    reply(202, { accepted: true, queued: queue.length });
    drain();
  });
});

server.listen(cfg.port, cfg.host, () => log(`relay-runner listening on http://${cfg.host}:${cfg.port} (workdir ${cfg.workdir})`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
