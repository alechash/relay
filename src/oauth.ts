import { checkAdminToken, ownerActor, SESSION_COOKIE } from "./auth";
import type { Ctx } from "./context";
import type { Env } from "./env";
import { createToken, revokeToken } from "./core/tokens";
import { base64url, hmac, newId, nowIso, parseJson, randomToken, safeEqual, sha256Hex } from "./lib/util";

/**
 * OAuth 2.1 for MCP clients that can't take a static bearer token (claude.ai custom connectors,
 * Claude Desktop, …), per the MCP authorization spec:
 *
 *   /mcp 401  → WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"
 *   GET  /.well-known/oauth-protected-resource       (RFC 9728)
 *   GET  /.well-known/oauth-authorization-server     (RFC 8414)
 *   POST /oauth/register                             dynamic client registration (RFC 7591), public clients
 *   GET  /oauth/authorize                            consent page (owner must be signed in or enter the admin token)
 *   POST /oauth/authorize                            approve/deny → redirect with code
 *   POST /oauth/token                                authorization_code (PKCE S256 required) / refresh_token
 *
 * Approving a client mints an ordinary Relay token (agent or human, read or write, chosen on the
 * consent page) named "<client> (OAuth)". So attribution, sign-off, Settings → Tokens and revocation
 * all work exactly as for hand-made tokens. Refresh tokens rotate the underlying Relay token.
 */

const CODE_TTL_S = 600;
const MAX_CLIENTS = 200;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors, ...extra } });
const oauthError = (status: number, error: string, description: string) => json(status, { error, error_description: description });

export function resourceMetadataUrl(origin: string) {
  return `${origin}/.well-known/oauth-protected-resource`;
}

function metadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["relay"],
    service_documentation: `${origin}/docs`,
  };
}

/** https anywhere; http only on loopback; custom app schemes allowed; never javascript:/data:/file:. */
function validRedirectUri(u: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return true;
  if (scheme === "http") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return !["javascript", "data", "file", "vbscript", "about", "blob"].includes(scheme) && /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

async function getClient(db: D1Database, id: string | null) {
  if (!id) return null;
  return db.prepare(`SELECT * FROM oauth_clients WHERE id = ?`).bind(id).first<any>();
}

async function s256(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

async function hasOwnerSession(req: Request, env: Env): Promise<boolean> {
  const cookie = readCookie(req, SESSION_COOKIE);
  if (!cookie) return false;
  // Reuse the API's own check: a cookie-authenticated GET /me succeeds only for a valid session.
  const { authenticate } = await import("./auth");
  try {
    const r = await authenticate(new Request("https://x/", { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } }), env, env.DB, () => {});
    return r.actor.kind === "owner";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- consent page

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Relay</title><link rel="stylesheet" href="/app.css"><link rel="icon" href="/favicon.svg"></head>
<body><div class="login"><div class="panel" style="width:min(460px,100%)">${body}</div></div></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
const errorPage = (msg: string) => page("Authorization error", `<h2>Can't connect</h2><p>${esc(msg)}</p>`);

interface AuthzParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  resource: string;
}
const PARAM_KEYS: (keyof AuthzParams)[] = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"];

function redirectWith(redirectUri: string, params: Record<string, string>) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
}

/** Validates the request. Returns an error page (never redirects) if client or redirect_uri can't be trusted. */
async function validateAuthz(env: Env, p: AuthzParams, origin: string): Promise<{ client: any } | Response> {
  const client = await getClient(env.DB, p.client_id);
  if (!client) return errorPage("Unknown client. The app needs to register again.");
  const uris = parseJson<string[]>(client.redirect_uris, []);
  if (!p.redirect_uri || !uris.includes(p.redirect_uri)) return errorPage("The redirect address doesn't match what this app registered.");
  if (p.response_type !== "code") return redirectWith(p.redirect_uri, { error: "unsupported_response_type", state: p.state, iss: origin });
  if (!p.code_challenge || p.code_challenge_method !== "S256") {
    return redirectWith(p.redirect_uri, { error: "invalid_request", error_description: "PKCE with S256 is required", state: p.state, iss: origin });
  }
  return { client };
}

async function consentPage(req: Request, env: Env, p: AuthzParams, client: any, signedIn: boolean, error = "") {
  const origin = new URL(req.url).origin;
  const hidden = PARAM_KEYS.map((k) => `<input type="hidden" name="${k}" value="${esc(p[k] ?? "")}">`).join("");
  // Binds the form to these exact parameters (tamper check on POST).
  const sig = await hmac(`relay-oauth:${env.ADMIN_TOKEN ?? ""}`, PARAM_KEYS.map((k) => p[k] ?? "").join("\n"));
  const redirectHost = (() => {
    try {
      return new URL(p.redirect_uri).host || p.redirect_uri;
    } catch {
      return p.redirect_uri;
    }
  })();
  // A client used directly by you (e.g. the iOS app) can ask for the human kind with scope "human";
  // it is only a preselection: you still choose on this page.
  const wantsHuman = /(^|\s)human(\s|$)/.test(p.scope ?? "");
  return page(
    "Connect an app",
    `<form method="post" action="/oauth/authorize" style="display:grid; gap: var(--space-4)">
      <h2 style="font-size:var(--text-lg)">Connect “${esc(client.name)}” to Relay?</h2>
      <p class="muted small" style="margin:0">It will get its own Relay token. Everything it does is attributed to it, and you can revoke it any time in Settings → Tokens. After approving you'll be sent back to <strong>${esc(redirectHost)}</strong>.</p>
      ${hidden}<input type="hidden" name="sig" value="${esc(sig)}">
      <label class="field">Name in Relay<input class="input" name="name" maxlength="80" value="${esc(client.name)}"></label>
      <label class="field">Kind
        <select class="select" name="kind">
          <option value="agent"${wantsHuman ? "" : " selected"}>Agent: its changes need your sign-off</option>
          <option value="human"${wantsHuman ? " selected" : ""}>Human / app: no sign-off, can review</option>
        </select></label>
      <label class="field">Access
        <select class="select" name="access">
          <option value="write" selected>Read and write</option>
          <option value="read">Read only</option>
        </select></label>
      ${signedIn ? "" : `<label class="field">Admin token<input class="input" type="password" name="admin_token" autocomplete="current-password" required></label>`}
      ${error ? `<p class="error-text" role="alert">${esc(error)}</p>` : ""}
      <div style="display:flex; gap: var(--space-2); justify-content:flex-end">
        <button class="btn" name="decision" value="deny" formnovalidate>Deny</button>
        <button class="btn btn-primary" name="decision" value="approve">Approve</button>
      </div>
      <p class="xs faint" style="margin:0">Relay at ${esc(origin)} · client ${esc(client.id)}</p>
    </form>`,
  );
}

// ---------------------------------------------------------------- handler

export async function handleOAuth(req: Request, env: Env, exec: ExecutionContext): Promise<Response | null> {
  const url = new URL(req.url);
  const p = url.pathname;
  const origin = url.origin;
  if (req.method === "OPTIONS" && (p.startsWith("/.well-known/") || p.startsWith("/oauth/"))) return new Response(null, { status: 204, headers: cors });

  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
    return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: ["relay"], resource_name: "Relay" });
  }
  if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp") return json(200, metadata(origin));

  if (p === "/oauth/register" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as any;
    if (!body || typeof body !== "object") return oauthError(400, "invalid_client_metadata", "Body must be JSON");
    const uris: unknown = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string" && validRedirectUri(u))) {
      return oauthError(400, "invalid_redirect_uri", "redirect_uris must be 1-10 https URLs, loopback http URLs, or app schemes");
    }
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM oauth_clients`).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_CLIENTS) return oauthError(400, "invalid_client_metadata", "Too many registered clients; remove unused ones");
    const client = {
      id: newId("oac"),
      name: String(body.client_name || "MCP client").slice(0, 80),
      redirect_uris: JSON.stringify(uris),
      created_at: nowIso(),
    };
    await env.DB.prepare(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`).bind(client.id, client.name, client.redirect_uris, client.created_at).run();
    return json(201, {
      client_id: client.id,
      client_name: client.name,
      redirect_uris: uris,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  if (p === "/oauth/authorize" && req.method === "GET") {
    const params = Object.fromEntries(PARAM_KEYS.map((k) => [k, url.searchParams.get(k) ?? ""])) as unknown as AuthzParams;
    const v = await validateAuthz(env, params, origin);
    if (v instanceof Response) return v;
    let signedIn = await hasOwnerSession(req, env);
    if (!signedIn && !url.searchParams.has("_r")) {
      // Arriving from another site, the browser withholds our SameSite=Strict session cookie.
      // One same-site reload lets it through, so a signed-in owner isn't asked for the admin token.
      url.searchParams.set("_r", "1");
      return new Response(`<!doctype html><meta charset="utf-8"><script>location.replace(${JSON.stringify(url.toString())})</script>`, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" },
      });
    }
    return consentPage(req, env, params, v.client, signedIn);
  }

  if (p === "/oauth/authorize" && req.method === "POST") {
    const reqOrigin = req.headers.get("Origin");
    if (reqOrigin && reqOrigin !== origin) return errorPage("Cross-site form submission refused.");
    const form = await req.formData();
    const params = Object.fromEntries(PARAM_KEYS.map((k) => [k, String(form.get(k) ?? "")])) as unknown as AuthzParams;
    const expected = await hmac(`relay-oauth:${env.ADMIN_TOKEN ?? ""}`, PARAM_KEYS.map((k) => params[k] ?? "").join("\n"));
    if (!safeEqual(String(form.get("sig") ?? ""), expected)) return errorPage("The request was modified. Start again from the app.");
    const v = await validateAuthz(env, params, origin);
    if (v instanceof Response) return v;
    if (form.get("decision") !== "approve") return redirectWith(params.redirect_uri, { error: "access_denied", state: params.state, iss: origin });

    let ok = await hasOwnerSession(req, env);
    const adminToken = String(form.get("admin_token") ?? "");
    if (!ok && adminToken) {
      try {
        ok = await checkAdminToken(env, env.DB, adminToken);
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      await new Promise((r) => setTimeout(r, 400));
      return consentPage(req, env, params, v.client, false, "That admin token didn't work.");
    }

    const kind = form.get("kind") === "human" ? "human" : "agent";
    const access = form.get("access") === "read" ? "read" : "write";
    const name = String(form.get("name") || v.client.name).slice(0, 80);
    const code = randomToken(32);
    await env.DB
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, token_name, token_kind, token_scope, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(await sha256Hex(code), v.client.id, params.redirect_uri, params.code_challenge, name, kind, access, new Date(Date.now() + CODE_TTL_S * 1000).toISOString(), nowIso())
      .run();
    return redirectWith(params.redirect_uri, { code, state: params.state, iss: origin });
  }

  if (p === "/oauth/token" && req.method === "POST") {
    const ct = req.headers.get("Content-Type") ?? "";
    const raw: Record<string, string> = ct.includes("application/json")
      ? ((await req.json().catch(() => ({}))) as Record<string, string>)
      : Object.fromEntries([...(await req.formData().catch(() => new FormData())).entries()].map(([k, v]) => [k, String(v)]));
    const ownerCtx: Ctx = { env, db: env.DB, actor: ownerActor(env), via: "api", client: "oauth", sessionId: null, waitUntil: (pr) => exec.waitUntil(pr), requestId: req.headers.get("cf-ray") };

    const mint = async (clientId: string, name: string, kind: "agent" | "human", scope: "read" | "write") => {
      const t = await createToken(ownerCtx, { name: `${name} (OAuth)`, kind, scope });
      await env.DB.prepare(`UPDATE tokens SET oauth_client_id = ? WHERE id = ?`).bind(clientId, t.id).run();
      const refresh = randomToken(32);
      await env.DB
        .prepare(`INSERT INTO oauth_refresh_tokens (token_hash, token_id, client_id, created_at) VALUES (?, ?, ?, ?)`)
        .bind(await sha256Hex(refresh), t.id, clientId, nowIso())
        .run();
      return json(200, { access_token: t.token, token_type: "Bearer", refresh_token: refresh, scope: "relay" });
    };

    if (raw.grant_type === "authorization_code") {
      if (!raw.code || !raw.code_verifier) return oauthError(400, "invalid_request", "code and code_verifier are required");
      const hash = await sha256Hex(raw.code);
      // Single use: claim the code atomically.
      const claim = await env.DB.prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`).bind(nowIso(), hash).run();
      const row = await env.DB.prepare(`SELECT * FROM oauth_codes WHERE code_hash = ?`).bind(hash).first<any>();
      if (!row || !claim.meta.changes) return oauthError(400, "invalid_grant", "Unknown or already used code");
      if (Date.parse(row.expires_at) < Date.now()) return oauthError(400, "invalid_grant", "Code expired");
      if (raw.client_id && raw.client_id !== row.client_id) return oauthError(400, "invalid_grant", "Code was issued to another client");
      if (raw.redirect_uri && raw.redirect_uri !== row.redirect_uri) return oauthError(400, "invalid_grant", "redirect_uri mismatch");
      if (!safeEqual(await s256(raw.code_verifier), row.code_challenge)) return oauthError(400, "invalid_grant", "PKCE verification failed");
      return mint(row.client_id, row.token_name, row.token_kind, row.token_scope);
    }

    if (raw.grant_type === "refresh_token") {
      if (!raw.refresh_token) return oauthError(400, "invalid_request", "refresh_token is required");
      const hash = await sha256Hex(raw.refresh_token);
      const claim = await env.DB.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`).bind(nowIso(), hash).run();
      const row = await env.DB.prepare(`SELECT r.*, t.name, t.kind, t.scope, t.revoked_at AS token_revoked FROM oauth_refresh_tokens r JOIN tokens t ON t.id = r.token_id WHERE r.token_hash = ?`)
        .bind(hash)
        .first<any>();
      if (!row || !claim.meta.changes) return oauthError(400, "invalid_grant", "Unknown or already used refresh token");
      if (row.token_revoked) return oauthError(400, "invalid_grant", "Access was revoked in Relay; connect again");
      if (raw.client_id && raw.client_id !== row.client_id) return oauthError(400, "invalid_grant", "Refresh token belongs to another client");
      // Rotate: retire the old Relay token, issue a fresh one with the same identity and rights.
      await revokeToken(ownerCtx, { token_id: row.token_id });
      return mint(row.client_id, String(row.name).replace(/ \(OAuth\)$/, ""), row.kind, row.scope);
    }
    return oauthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token");
  }
  return null;
}
