import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { digest } from "../src/common.ts";
import { owner } from "./helpers.ts";
import type { runtime } from "./runtime-fixture.ts";

const origin = "https://publish.example",
  resource = origin + "/mcp";
const client_id = "https://chatgpt.com/oauth/client.json";
const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
const code_verifier = "a".repeat(60);
const params = {
  client_id,
  redirect_uri,
  response_type: "code",
  state: "native-connection",
  resource,
  code_challenge_method: "S256",
  code_challenge: createHash("sha256")
    .update(code_verifier)
    .digest("base64url"),
  scope: "poststeward.agent offline_access",
};
export async function connectChatGPT({
  mf,
  db,
}: Pick<Awaited<ReturnType<typeof runtime>>, "mf" | "db">) {
  await db
    .prepare(
      "INSERT INTO owner_proofs(session_hash,id,issuer,client_id,email_hash,email_verified,authenticated_at,release) VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(
      await digest("external-owner-session"),
      crypto.randomUUID(),
      "https://accounts.google.com",
      "poststeward-test",
      await digest("owner@example.com"),
      1,
      Date.now(),
      "fixture",
    )
    .run();
  const auth = await mf.dispatchFetch(resource);
  assert.equal(auth.status, 401);
  assert.match(
    auth.headers.get("www-authenticate")!,
    /oauth-protected-resource\/mcp/,
  );
  const metadata: any = await (
    await mf.dispatchFetch(origin + "/.well-known/oauth-protected-resource/mcp")
  ).json();
  assert.equal(metadata.resource, resource);
  const server: any = await (
    await mf.dispatchFetch(origin + "/.well-known/oauth-authorization-server")
  ).json();
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.issuer, origin);
  let query = new URLSearchParams(params).toString();
  assert.equal(
    (await mf.dispatchFetch(server.authorization_endpoint + "?" + query))
      .status,
    200,
  );
  for (const wrong of [
    { code_challenge_method: "plain" },
    { redirect_uri: redirect_uri + "/other" },
    { resource: origin },
    { client_id: origin },
    { scope: "admin" },
  ]) {
    assert.equal(
      (
        await mf.dispatchFetch(
          server.authorization_endpoint +
            "?" +
            new URLSearchParams({ ...params, ...wrong }),
        )
      ).status,
      400,
    );
  }
  const consent = async (allow: boolean, csrf = "external-owner-csrf") =>
    mf.dispatchFetch(origin + "/oauth/consent", {
      method: "POST",
      headers: {
        Cookie: "__Host-session=external-owner-session",
        Origin: origin,
        "X-CSRF-Token": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ allow, workspace: owner.workspace, query }),
    });
  assert.equal((await consent(true, "wrong")).status, 403);
  const denied: any = await (await consent(false)).json();
  assert.equal(
    new URL(denied.redirect).searchParams.get("error"),
    "access_denied",
  );
  const token = (input: Record<string, string>) =>
    mf.dispatchFetch(server.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, resource, ...input }).toString(),
    });
  const allow = async () => {
    const reply: any = await (await consent(true)).json();
    const location = new URL(reply.redirect);
    assert.equal(location.origin + location.pathname, redirect_uri);
    assert.equal(location.searchParams.get("iss"), server.issuer);
    assert.equal(location.searchParams.get("state"), new URLSearchParams(query).get("state"));
    const exchange = {
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      code_verifier,
      redirect_uri,
    };
    assert.equal(
      (await token({ ...exchange, code_verifier: "z".repeat(60) })).status,
      400,
    );
    assert.equal((await token({ ...exchange, resource: origin })).status, 400);
    const issued: any = await (await token(exchange)).json();
    assert.ok(issued.access_token, JSON.stringify(issued.error));
    assert.equal((await token(exchange)).status, 400);
    return issued;
  };
  const list = async (access: string, initialize = false) =>
    mf.dispatchFetch(resource, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + access,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 44,
        method: initialize ? "initialize" : "tools/list",
        params: initialize ? {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "acceptance", version: "1" },
        } : {},
      }),
    });
  const renew = (refresh_token: string) =>
    token({ grant_type: "refresh_token", refresh_token });
  const expired = await allow();
  assert.equal((await consent(true)).status, 409, "Cannot replay redeemed consent");
  const rotated: any = await (await renew(expired.refresh_token)).json();
  assert.equal((await list(expired.access_token)).status, 401);
  assert.equal((await list(rotated.access_token)).status, 200);
  assert.equal((await renew(expired.refresh_token)).status, 400);
  assert.equal((await list(rotated.access_token)).status, 401);
  assert.equal((await consent(true)).status, 409, "Cannot revive revoked consent");
  query = new URLSearchParams({ ...params, state: "fresh-connection" }).toString();
  const live = await allow();
  const init: any = await (await list(live.access_token, true)).json();
  assert.match(init.result.instructions, /maxDailyDeliveries.*window\.maxPosts/);
  assert.doesNotMatch(init.result.instructions, /Stop after two|@poststeward/i);
  const tools: any = await (await list(live.access_token)).json();
  const names = tools.result.tools.map((t: any) => t.name);
  assert.equal(names.length, 11);
  assert.ok(
    names.includes("autonomy_submit") &&
      names.includes("receipt_recheck") &&
      !names.includes("autonomy_configure") &&
      !names.includes("campaign_create"),
  );
  assert.equal(
    (
      await mf.dispatchFetch(origin + "/api/session", {
        headers: { Authorization: "Bearer " + live.access_token },
      })
    ).status,
    401,
  );
  const grant = await db
    .prepare("SELECT grant_id AS id FROM chatgpt_oauth WHERE access_hash=?")
    .bind(await digest(live.access_token))
    .first<{ id: string }>();
  assert.ok(grant);
  return {
    id: grant.id,
    token: live.access_token,
    async refresh() {
      const pair: any = await (await renew(live.refresh_token)).json();
      assert.ok(pair.access_token);
      Object.assign(live, pair);
      this.token = pair.access_token;
    },
    async verifyRevoked() {
      assert.equal((await list(live.access_token)).status, 401);
      assert.equal((await renew(live.refresh_token)).status, 400);
    },
  };
}
