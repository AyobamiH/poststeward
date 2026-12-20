import {
  reviewWorkspace,
  reviewerPage,
  reviewerLogin,
  reviewTicket,
} from "./directory-login.ts";
import { authenticate } from "./auth.ts";
import { digest, json, requireValue, uid } from "./common.ts";
import { assertWorkspaceNotDeleted } from "./lifecycle.ts";
import { ownerAuthority } from "./owner-proof.ts";
import type { Env } from "./types.ts";

// Pin the public ChatGPT client and its exact issuer-aware callback. Never
// resolve request-controlled client URLs or accept arbitrary redirect targets.
const client = "https://chatgpt.com/oauth/client.json";
const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
const directoryClient = "https://chatgpt.com/oauth/AEU5sRUHqYh_/client.json";
const directoryCallback = "https://chatgpt.com/connector/oauth/AEU5sRUHqYh_";
// Preserve existing grant hashes. Directory codes and rotating refresh
// credentials cannot be redeemed under a different client identity.
function credentialDigest(p: URLSearchParams, value: string) {
  return digest(
    p.get("client_id") === directoryClient
      ? { client: directoryClient, value }
      : value,
  );
}
function targetMatches(p: URLSearchParams, resource: string) {
  return (
    p.get("resource") === resource ||
    (!p.has("resource") && p.get("client_id") === directoryClient)
  );
}
function callbackFor(p: URLSearchParams) {
  return p.get("client_id") === directoryClient ? directoryCallback : callback;
}
const supported = ["poststeward.agent", "offline_access"];
const delegated = ["read", "campaign:write", "publish", "schedule"];
const secret = () => uid().replaceAll("-", "") + uid().replaceAll("-", "");
const invalid = (error = "invalid_request") => json({ error }, 400);
const unique = (p: URLSearchParams) =>
  Array.from(p.keys()).every((k) => p.getAll(k).length === 1);
function requestedScope(p: URLSearchParams) {
  const scopes = (p.get("scope") ?? supported[0]).split(" ");
  return scopes.includes(supported[0]) &&
    scopes.every((s) => supported.includes(s))
    ? [...new Set(scopes)].sort().join(" ")
    : "";
}
function valid(p: URLSearchParams, resource: string) {
  return (
    unique(p) &&
    (p.get("client_id") === client || p.get("client_id") === directoryClient) &&
    p.get("redirect_uri") === callbackFor(p) &&
    p.get("response_type") === "code" &&
    targetMatches(p, resource) &&
    (!p.has("response_mode") || p.get("response_mode") === "query") &&
    !p.has("request") &&
    !p.has("request_uri") &&
    p.get("code_challenge_method") === "S256" &&
    /^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge") || "") &&
    !!p.get("state") &&
    p.get("state")!.length <= 2048 &&
    !!requestedScope(p)
  );
}

async function consent(request: Request, env: Env, resource: string) {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return invalid();
  const input: any = await request.json().catch(() => null);
  if (
    typeof input?.query !== "string" ||
    typeof input.allow !== "boolean" ||
    typeof input.workspace !== "string"
  )
    return invalid();
  const p = new URLSearchParams(input.query);
  if (!valid(p, resource)) return invalid();
  const workspace = input.workspace;
  const review = workspace === reviewWorkspace;
  let owner: Awaited<ReturnType<typeof ownerAuthority>> | undefined;
  if (review) {
    requireValue(
      await reviewTicket(request, env, true),
      "REVIEW_SIGN_IN",
      "Sign in to the sample workspace again.",
      403,
    );
  } else {
    const auth = await authenticate(request, env);
    owner = await ownerAuthority(request, env, auth);
    if (auth.actor.workspace !== workspace) return invalid();
    await assertWorkspaceNotDeleted(env.IDENTITY, workspace);
  }
  const target = new URL(callbackFor(p));
  target.searchParams.set("iss", env.PUBLIC_ORIGIN);
  target.searchParams.set("state", p.get("state")!);
  if (!input.allow) target.searchParams.set("error", "access_denied");
  else {
    // This is an identifier, never a bearer credential. A single OAuth
    // transaction may create one grant across retries and concurrent tabs.
    // Only the winning request receives its independently random code.
    const grant = await digest({
        purpose: "chatgpt-consent-v1",
        workspace,
        client: p.get("client_id"),
        state: p.get("state"),
        challenge: p.get("code_challenge"),
      }),
      actor = (review ? "ChatGPT-Sample-" : "ChatGPT-") + uid(),
      code = secret(),
      now = Date.now(),
      until = now + 180000;
    const db = env.IDENTITY;
    // Unredeemed consent takes one slot for at most three minutes.
    const [insert] = await db.batch([
      db
        .prepare(
          `INSERT INTO grants SELECT ?,?,?,?,?,NULL
          WHERE (SELECT count(*) FROM grants WHERE workspace=? AND revoked_at IS NULL AND expires_at>?) < 50
          AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?)
          AND (?=1 OR EXISTS (
            SELECT 1 FROM sessions s
            JOIN owner_proofs p ON p.session_hash=s.token_hash
            JOIN principals a ON a.subject=s.actor AND a.workspace=s.workspace
            WHERE s.token_hash=? AND s.workspace=? AND s.actor=? AND s.expires_at>unixepoch('subsec')*1000
            AND p.id=? AND p.email_verified=1 AND p.issuer=? AND p.client_id=?))
          ON CONFLICT(token_hash) DO NOTHING`,
        )
        .bind(
          grant,
          workspace,
          actor,
          JSON.stringify(delegated),
          until,
          workspace,
          now,
          workspace,
          review ? 1 : 0,
          owner?.sessionHash ?? null,
          workspace,
          owner?.proof.subject ?? null,
          owner?.proof.id ?? null,
          owner?.proof.issuer ?? null,
          env.OIDC_CLIENT_ID ?? null,
        ),
      db
        .prepare(
          "INSERT INTO chatgpt_oauth(grant_id,resource,scope,code_hash,challenge,code_until) SELECT token_hash,?,?,?,?,? FROM grants WHERE token_hash=? AND actor=?",
        )
        .bind(
          resource,
          requestedScope(p),
          await credentialDigest(p, code),
          p.get("code_challenge"),
          until,
          grant,
          actor,
        ),
    ]);
    requireValue(
      insert.meta.changes === 1,
      "CONSENT_NOT_ISSUED",
      "Check existing grants and your sign-in before starting a new connection.",
      409,
    );
    target.searchParams.set("code", code);
  }
  return json({ redirect: target.href });
}

async function s256(verifier: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
async function exchange(request: Request, env: Env, resource: string) {
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
      request.headers.get("content-type") || "",
    )
  )
    return invalid();
  const p = new URLSearchParams(await request.text());
  if (
    !unique(p) ||
    request.headers.has("authorization") ||
    p.has("client_secret") ||
    p.has("client_assertion") ||
    (p.get("client_id") !== client && p.get("client_id") !== directoryClient)
  )
    return invalid("invalid_client");
  const refresh = p.get("grant_type") === "refresh_token";
  if (!refresh && p.get("grant_type") !== "authorization_code")
    return invalid("unsupported_grant_type");
  if (!targetMatches(p, resource) && !(refresh && !p.has("resource")))
    return invalid("invalid_target");
  const verifier = p.get("code_verifier") || "";
  if (
    !refresh &&
    (p.get("redirect_uri") !== callbackFor(p) ||
      !/^[A-Za-z0-9_.~-]{43,128}$/.test(verifier))
  )
    return invalid("invalid_grant");
  const credential = p.get(refresh ? "refresh_token" : "code");
  if (
    !credential ||
    credential.length > 256 ||
    (p.has("scope") && !requestedScope(p))
  )
    return invalid();
  const hash = await credentialDigest(p, credential),
    access = "pst_mcp_" + secret(),
    renewal = secret();
  const accessHash = await digest(access),
    now = Date.now(),
    db = env.IDENTITY;
  const filter = refresh
    ? "refresh_hash=?"
    : "code_hash=? AND code_until>? AND challenge=?";
  const args = refresh ? [hash] : [hash, now, await s256(verifier)];
  // Atomic compare-and-swap. The database archives the previous refresh
  // hash in the same transaction. Reuse revokes the entire grant family.
  const statements = [
    db
      .prepare(
        "UPDATE chatgpt_oauth SET code_hash=NULL,access_hash=?,access_until=?,refresh_hash=? WHERE " +
          filter +
          " AND resource=? AND (? IS NULL OR scope=?) AND EXISTS (SELECT 1 FROM grants WHERE token_hash=grant_id AND revoked_at IS NULL AND expires_at>? AND NOT EXISTS (SELECT 1 FROM workspace_deletions d WHERE d.workspace=grants.workspace)) RETURNING scope",
      )
      .bind(
        accessHash,
        now + 3600000,
        await credentialDigest(p, renewal),
        ...args,
        resource,
        p.get("scope"),
        requestedScope(p),
        now,
      ),
  ];
  if (!refresh)
    statements.push(
      db
        .prepare(
          "UPDATE grants SET expires_at=? WHERE token_hash=(SELECT grant_id FROM chatgpt_oauth WHERE access_hash=?)",
        )
        .bind(now + 30 * 86400000, accessHash),
    );
  else
    statements.unshift(
      db
        .prepare(
          "UPDATE grants SET revoked_at=? WHERE token_hash=(SELECT grant_id FROM chatgpt_used_refresh WHERE token_hash=?) AND revoked_at IS NULL",
        )
        .bind(now, hash),
    );
  if (refresh)
    statements.push(
      db
        .prepare(
          "INSERT INTO chatgpt_used_refresh(token_hash,grant_id) SELECT ?,grant_id FROM chatgpt_oauth WHERE access_hash=?",
        )
        .bind(hash, accessHash),
    );
  const result = await db.batch<{ scope: string }>(statements);
  const row = result[refresh ? 1 : 0].results[0];
  if (!row) return invalid("invalid_grant");
  return json(
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: 3600,
      scope: row.scope,
      resource,
      refresh_token: renewal,
    },
    200,
    { Pragma: "no-cache" },
  );
}

export async function chatGPTAuth(request: Request, env: Env, url: URL) {
  const origin = env.PUBLIC_ORIGIN,
    resource = origin + "/mcp",
    path = url.pathname;
  if (request.method === "GET") {
    if (
      path === "/.well-known/oauth-protected-resource/mcp" ||
      path === "/.well-known/oauth-protected-resource"
    )
      return json({
        resource,
        authorization_servers: [origin],
        scopes_supported: supported,
        bearer_methods_supported: ["header"],
        resource_name: "PostSteward",
      });
    if (path === "/.well-known/oauth-authorization-server")
      return json({
        issuer: origin,
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
        token_endpoint_auth_methods_supported: ["none"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: supported,
      });
    if (
      path === "/.well-known/openai-apps-challenge" &&
      env.PUBLIC_ORIGIN === "https://app.poststeward.com"
    )
      return new Response("XqOJSZ33eSJLG2O4O4tmm3uEB4Wm-ChW6gERgszDXIQ", {
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });
    if (path === "/oauth/reviewer") return reviewerPage();
    if (path === "/oauth/reviewer/session")
      return json({
        workspace: (await reviewTicket(request, env, false))
          ? reviewWorkspace
          : null,
      });
    if (path === "/oauth/authorize") {
      if (!valid(url.searchParams, resource)) return invalid();
      return new Response(consentPage, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
  }
  if (request.method === "POST") {
    if (path === "/oauth/reviewer") return reviewerLogin(request, env);
    if (path === "/oauth/consent") return consent(request, env, resource);
    if (path === "/oauth/token") return exchange(request, env, resource);
  }
}
const consentPage = `<!doctype html><html lang="en-GB"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ChatGPT to PostSteward</title><link rel="stylesheet" href="/chatgpt.css">
<main><p>PostSteward</p><h1>Connect ChatGPT</h1>
<p id="identity" role="status">Checking your workspace…</p>
<p>For 30 days, ChatGPT can read workspace projects, connected account details, private source material, drafts and publication receipts. It can request work, submit exact posts and recheck delivery.</p>
<p>Only projects where you select this connection as the external producer can publish its submissions automatically. Existing plan, destination and funding limits apply. Publishing can use prepaid credits. This does not permit purchases or account administration.</p>
<p>Revoke the grant in PostSteward at any time. Connect only if you started this request in ChatGPT.</p>
<a id="login" href="/auth/login" target="_blank" rel="noopener" hidden>Sign in to PostSteward, then return here</a>
<p><a id="review" href="/oauth/reviewer" target="_blank" rel="noopener">Sign in with a reviewer account</a></p>
<div id="actions" hidden><button id="allow">Allow access</button> <button id="deny">Cancel</button></div>
</main><script src="/chatgpt.js"></script></html>`;
