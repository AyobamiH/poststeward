import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { digest } from "../src/common.ts";
import { reviewWorkspace } from "../src/directory-login.ts";
import { runtime } from "./runtime-fixture.ts";
const origin = "https://app.poststeward.com";
const client_id = "https://chatgpt.com/oauth/AEU5sRUHqYh_/client.json",
  redirect_uri = "https://chatgpt.com/connector/oauth/AEU5sRUHqYh_";
const code_verifier = "V".repeat(60);
const link = {
  client_id,
  redirect_uri,
  code_challenge: createHash("sha256")
    .update(code_verifier)
    .digest("base64url"),
  code_challenge_method: "S256",
  response_type: "code",
  state: "directory-connection",
};
test("Directory publisher binds client, redirect, audience, review ticket and refresh family", async (t) => {
  const { mf, db } = await runtime(undefined, { PUBLIC_ORIGIN: origin });
  t.after(() => mf.dispose());
  const challenge = await mf.dispatchFetch(
    origin + "/.well-known/openai-apps-challenge",
  );
  assert.equal(challenge.status, 200);
  assert.match(challenge.headers.get("content-type")!, /^text\/plain/);
  assert.equal(
    await digest(await challenge.text()),
    "46a369cb57f9e3518a59eb8186081cd6ee21ca88738e34bd6698cb258b56c491",
  );
  const auth = (extra: Record<string, string>) =>
    mf.dispatchFetch(
      origin + "/oauth/authorize?" + new URLSearchParams({ ...link, ...extra }),
    );
  assert.equal((await auth({})).status, 200);
  const invalidRequests: Record<string, string>[] = [
    { redirect_uri: redirect_uri + "/" },
    { client_id: "https://chatgpt.com/oauth/client.json" },
    { redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" },
    { resource: "https://elsewhere.example/mcp" },
    { scope: "admin" },
  ];
  for (const bad of invalidRequests) {
    assert.equal((await auth(bad)).status, 400);
  }
  const post = (path: string, input: unknown, cookie = "", source = origin) =>
    mf.dispatchFetch(origin + path, {
      method: "POST",
      headers: {
        Origin: source,
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
  assert.equal(
    (
      await post("/oauth/reviewer", {
        username: "openai-review",
        password: "0".repeat(64),
      })
    ).status,
    403,
  );
  const ticket = crypto.randomUUID() + crypto.randomUUID(),
    cookie = "__Host-ps-directory=" + ticket;
  const consent = {
    allow: true,
    workspace: reviewWorkspace,
    query: new URLSearchParams(link).toString(),
  };
  assert.equal((await post("/oauth/consent", consent, cookie)).status, 403);
  await db
    .prepare("INSERT INTO login_states VALUES(?,?,?,?)")
    .bind(
      await digest({ purpose: "directory-sample-v1", value: ticket }),
      "directory-sample-v1",
      "sample",
      Date.now() + 60000,
    )
    .run();
  assert.equal(
    (await post("/oauth/consent", consent, cookie, "https://elsewhere.example"))
      .status,
    403,
  );
  assert.ok(
    (
      await post(
        "/oauth/consent",
        { ...consent, workspace: "another-workspace" },
        cookie,
      )
    ).status >= 400,
  );
  const reply: any = await (
    await post("/oauth/consent", consent, cookie)
  ).json();
  const url = new URL(reply.redirect);
  assert.equal(url.origin + url.pathname, redirect_uri);
  assert.equal((await post("/oauth/consent", consent, cookie)).status, 403);
  const token = (input: Record<string, string>) =>
    mf.dispatchFetch(origin + "/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, ...input }).toString(),
    });
  const redeem = {
    grant_type: "authorization_code",
    redirect_uri,
    code: url.searchParams.get("code")!,
    code_verifier,
  };
  const original = {
    client_id: "https://chatgpt.com/oauth/client.json",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    resource: origin + "/mcp",
  };
  assert.equal((await token({ ...redeem, ...original })).status, 400);
  assert.equal(
    (await token({ ...redeem, code_verifier: "z".repeat(60) })).status,
    400,
  );
  const session: any = await (await token(redeem)).json();
  assert.ok(session.access_token);
  assert.equal(session.resource, origin + "/mcp");
  assert.equal((await token(redeem)).status, 400);
  const refresh = {
    grant_type: "refresh_token",
    refresh_token: session.refresh_token,
  };
  assert.equal((await token({ ...refresh, ...original })).status, 400);
  const renewed: any = await (await token(refresh)).json();
  assert.ok(renewed.access_token);
  const rpc = async (method: string, params: unknown) => {
    const res = await mf.dispatchFetch(origin + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + renewed.access_token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method,
        params,
      }),
    });
    if (!res.ok) return { status: res.status };
    return ((await res.json()) as any).result;
  };
  const call = (name: string, args: unknown = {}) =>
    rpc("tools/call", { name, arguments: args });
  const expected = [
    "accounts_list",
    "projects_list",
    "autonomy_list",
    "receipts_list",
    "receipt_get",
    "workspace_status",
    "publishing_capabilities",
  ].sort();
  const names = (list: { name: string }[]) => list.map((o) => o.name).sort();
  assert.deepEqual(names((await rpc("tools/list", {})).tools), expected);
  const help = await rpc("resources/read", { uri: "publishing://help" });
  assert.deepEqual(
    names(JSON.parse(help.contents[0].text).operations),
    expected,
  );
  const read = async (name: string, args?: unknown) => {
    const response = await call(name, args);
    assert.ok(
      response?.structuredContent?.result,
      JSON.stringify(response?.content || response?.status),
    );
    return response.structuredContent.result;
  };
  assert.equal((await read("workspace_status")).workspace, reviewWorkspace);
  assert.equal((await read("publishing_capabilities")).sample, true);
  assert.equal((await read("accounts_list"))[0].alias, "sample_updates");
  assert.deepEqual((await read("projects_list"))[0].accounts, [
    "sample_updates",
  ]);
  assert.equal((await read("autonomy_list"))[0].stock[0].deficit, 1);
  const deliveries = await read("receipts_list");
  assert.deepEqual(
    deliveries.map((v: any) => v.status),
    ["ambiguous_effect", "scheduled", "published_verified"],
  );
  assert.equal(
    (await read("receipt_get", { delivery: deliveries[0].id })).sample,
    true,
  );
  assert.equal(
    (await call("receipt_get", { delivery: "foreign" })).isError,
    true,
  );
  assert.equal(
    (
      await call("autonomy_request", {
        project: "sample_release",
        idempotencyKey: "blocked-request",
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("receipt_recheck", {
        delivery: deliveries[0].id,
        idempotencyKey: "blocked-recheck",
      })
    ).isError,
    true,
  );
  assert.deepEqual(
    (await read("receipts_list")).map((d: any) => d.id),
    deliveries.map((d: any) => d.id),
  );
  assert.equal(
    (
      await mf.dispatchFetch(origin + "/api/session", {
        headers: { Authorization: "Bearer " + renewed.access_token },
      })
    ).status,
    401,
  );
  assert.equal((await token(refresh)).status, 400);
  assert.equal((await call("workspace_status")).status, 401);
});
