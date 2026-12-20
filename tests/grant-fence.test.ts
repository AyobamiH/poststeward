import assert from "node:assert/strict";
import test from "node:test";
import { authenticate, grants, isAuthorized } from "../src/auth.ts";
import { chatGPTAuth } from "../src/chatgpt.ts";
import { digest } from "../src/common.ts";
import { beginWorkspaceDeletion } from "../src/lifecycle.ts";
import type { Env } from "../src/types.ts";
import { runtime } from "./runtime-fixture.ts";

test("A concurrent consent can issue only one grant and owner authority is checked at commit", async (t) => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  const origin = "https://publish.example";
  const env = {
    IDENTITY: db,
    PUBLIC_ORIGIN: origin,
    OIDC_CLIENT_ID: "fixture",
    OIDC_ISSUER: "https://accounts.google.com",
    SIGNUP_MODE: "public",
  } as unknown as Env;
  const workspace = "consent-fence",
    subject = "owner",
    session = "synthetic-session";
  const hash = await digest(session),
    now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO principals VALUES(?,?,?)")
      .bind(subject, workspace, now),
    db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?,?)")
      .bind(hash, workspace, subject, now + 60000, "csrf"),
    db
      .prepare("INSERT INTO owner_proofs VALUES(?,?,?,?,?,?,?,?)")
      .bind(
        hash,
        "proof",
        env.OIDC_ISSUER,
        env.OIDC_CLIENT_ID,
        await digest("test@example.com"),
        1,
        now,
        "fixture",
      ),
  ]);
  const headers = {
    Origin: origin,
    Cookie: "__Host-session=" + session,
    "X-CSRF-Token": "csrf",
    "Content-Type": "application/json",
  };
  const url = new URL("/oauth/consent", origin);
  function allow(state: string, authority = env) {
    const query = new URLSearchParams({
      client_id: "https://chatgpt.com/oauth/client.json",
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      response_type: "code",
      resource: origin + "/mcp",
      code_challenge_method: "S256",
      code_challenge: "a".repeat(43),
      state,
    }).toString();
    return chatGPTAuth(
      new Request(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ query, workspace, allow: true }),
      }),
      authority,
      url,
    );
  }
  const count = () =>
    db
      .prepare("SELECT COUNT(*) AS n FROM grants WHERE workspace=?")
      .bind(workspace)
      .first<number>("n");
  const results = await Promise.allSettled([allow("one"), allow("one")]);
  assert.equal(
    results.filter((r) => r.status === "fulfilled" && r.value?.status === 200)
      .length,
    1,
  );
  assert.equal(
    results.filter(
      (r) => r.status === "rejected" && r.reason.code === "CONSENT_NOT_ISSUED",
    ).length,
    1,
  );
  assert.equal(await count(), 1);
  const grant = await db
    .prepare("SELECT token_hash FROM grants WHERE workspace=?")
    .bind(workspace)
    .first<string>("token_hash");
  assert.ok(grant);
  const agent = { id: "agent", workspace, grant, scopes: ["read"] } as const;
  const authorised = () => isAuthorized({ ...agent, scopes: ["read"] }, env);
  assert.equal(await authorised(), true);
  function beforeCommit(effect: () => Promise<unknown>) {
    const identity = new Proxy(env.IDENTITY, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            await effect();
            return target.batch(statements);
          };
        return Reflect.get(target, key, target).bind(target);
      },
    });
    return { ...env, IDENTITY: identity };
  }
  await assert.rejects(
    allow(
      "two",
      beforeCommit(() =>
        db
          .prepare("UPDATE owner_proofs SET id='changed' WHERE session_hash=?")
          .bind(hash)
          .run(),
      ),
    ),
    { code: "CONSENT_NOT_ISSUED" },
  );
  assert.equal(await count(), 1);
  const issue = () =>
    new Request(origin + "/api/grants", {
      method: "POST",
      headers,
      body: JSON.stringify({ hours: 1, scopes: ["read"] }),
    });
  const auth = await authenticate(issue(), env);
  await assert.rejects(
    allow(
      "three",
      beforeCommit(() => beginWorkspaceDeletion(db, workspace, Date.now())),
    ),
    { code: "CONSENT_NOT_ISSUED" },
  );
  await assert.rejects(grants(issue(), env, auth), {
    code: "WORKSPACE_DELETION_IN_PROGRESS",
  });
  assert.equal(await authorised(), false);
  assert.equal(await count(), 1);
  assert.equal(
    await db.prepare("SELECT COUNT(*) AS n FROM chatgpt_oauth").first("n"),
    1,
  );
});

test("An ordinary grant cannot be issued after the authenticated session ends", async (t) => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  const env = {
    IDENTITY: db,
    PUBLIC_ORIGIN: "https://publish.example",
  } as unknown as Env;
  const hash = await digest("session");
  await db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?,?)")
    .bind(hash, "test", "owner", Date.now() + 60000, "csrf")
    .run();
  const issue = () =>
    new Request(env.PUBLIC_ORIGIN + "/api/grants", {
      method: "POST",
      headers: {
        Cookie: "__Host-session=session",
        Origin: env.PUBLIC_ORIGIN,
        "X-CSRF-Token": "csrf",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scopes: ["read"] }),
    });
  const auth = await authenticate(issue(), env);
  assert.equal((await grants(issue(), env, auth)).status, 201);
  await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(hash).run();
  await assert.rejects(grants(issue(), env, auth), { code: "UNAUTHENTICATED" });
  assert.equal(
    await db.prepare("SELECT COUNT(*) FROM grants").first("COUNT(*)"),
    1,
  );
});
