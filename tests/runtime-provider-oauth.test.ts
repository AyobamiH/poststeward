import { fund } from "./funding-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { digest } from "../src/common.ts";
import { runtime } from "./runtime-fixture.ts";
import { Response as RuntimeResponse } from "miniflare";

const origin = "https://publish.example";
async function seedOwner(
  db: D1Database,
  session = "owner-session",
  identity: {
    subject?: string;
    workspace?: string;
    csrf?: string;
    email?: string;
    proof?: string;
  } = {},
) {
  const subject = identity.subject || "owner-subject";
  const workspace = identity.workspace || "owner-workspace";
  const csrf = identity.csrf || "owner-csrf";
  const email = identity.email || "owner@example.com";
  const sessionHash = await digest(session);
  await db
    .prepare(
      "INSERT INTO principals(subject,workspace,created_at) VALUES (?,?,?)",
    )
    .bind(subject, workspace, Date.now())
    .run();
  await db
    .prepare(
      "INSERT INTO sessions(token_hash,workspace,actor,expires_at,csrf) VALUES (?,?,?,?,?)",
    )
    .bind(sessionHash, workspace, subject, Date.now() + 3600000, csrf)
    .run();
  await db
    .prepare(
      "INSERT INTO owner_proofs(session_hash,id,issuer,client_id,email_hash,email_verified,authenticated_at,release) VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(
      sessionHash,
      identity.proof || "owner-proof",
      "https://accounts.google.com",
      "poststeward-test",
      await digest(email),
      1,
      Date.now(),
      "test",
    )
    .run();
  return { session, sessionHash, subject, workspace, csrf };
}
function ownerHeaders(owner: Awaited<ReturnType<typeof seedOwner>>) {
  return {
    Cookie: `__Host-session=${owner.session}`,
    Origin: origin,
    "Content-Type": "application/json",
    "X-CSRF-Token": owner.csrf,
  };
}
function base64url(bytes: ArrayBuffer) {
  return Buffer.from(bytes).toString("base64url");
}

test("real Workers/D1 X OAuth binds state to the owner session, verifies PKCE and stores no token in public status", async () => {
  let expectedChallenge = "";
  let tokenExchanges = 0;
  let identityReads = 0;
  const { mf, db } = await runtime(
    async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "api.x.com" && url.pathname === "/2/oauth2/token") {
        tokenExchanges++;
        assert.equal(request.method, "POST");
        assert.ok(request.headers.get("authorization")?.startsWith("Basic "));
        const body = new URLSearchParams(await request.text());
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("code"), "provider-code");
        assert.equal(
          body.get("redirect_uri"),
          `${origin}/connections/oauth/x/callback`,
        );
        assert.equal(body.get("client_id"), "x-client");
        const verifier = body.get("code_verifier")!;
        assert.equal(
          base64url(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(verifier),
            ),
          ),
          expectedChallenge,
        );
        return RuntimeResponse.json({
          access_token: "x-access-token-private-001",
          refresh_token: "x-refresh-token-private-001",
          expires_in: 3600,
          scope: "tweet.read tweet.write users.read offline.access",
        });
      }
      if (url.hostname === "api.x.com" && url.pathname === "/2/users/me") {
        identityReads++;
        assert.equal(
          request.headers.get("authorization"),
          "Bearer x-access-token-private-001",
        );
        return RuntimeResponse.json({
          data: { id: "stable-x-user", username: "stable_owner" },
        });
      }
      throw new Error(`Unexpected outbound provider endpoint ${url.href}`);
    },
    {
      OIDC_ISSUER: "https://accounts.google.com",
      X_OAUTH_CLIENT_ID: "x-client",
      X_OAUTH_CLIENT_SECRET: "x-client-secret",
    },
    100,
  );
  try {
    await fund(db, "owner-workspace", [["owner"]]);
    const owner = await seedOwner(db);
    const start = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "primary" }),
      },
    );
    assert.equal(start.status, 200, await start.clone().text());
    const started: any = await start.json();
    const authorization = new URL(started.authorizationUrl);
    assert.equal(authorization.origin, "https://x.com");
    assert.equal(authorization.searchParams.get("response_type"), "code");
    assert.equal(
      authorization.searchParams.get("code_challenge_method"),
      "S256",
    );
    assert.equal(
      authorization.searchParams.get("redirect_uri"),
      `${origin}/connections/oauth/x/callback`,
    );
    assert.equal(
      authorization.searchParams.get("scope"),
      "tweet.read tweet.write users.read offline.access",
    );
    expectedChallenge = authorization.searchParams.get("code_challenge")!;
    const state = authorization.searchParams.get("state")!;
    assert.ok(state);
    assert.match(
      start.headers.get("set-cookie") || "",
      /__Host-provider-oauth=/,
    );
    assert.equal(
      (
        await db
          .prepare("SELECT count(*) AS n FROM provider_oauth_states")
          .first<any>()
      )?.n,
      1,
    );

    const callback = await mf.dispatchFetch(
      `${origin}/connections/oauth/x/callback?state=${encodeURIComponent(state)}&code=provider-code`,
      {
        redirect: "manual",
        headers: {
          Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${state}`,
        },
      },
    );
    assert.equal(callback.status, 302, await callback.clone().text());
    assert.equal(callback.headers.get("location"), "/pilot?connected=x");
    assert.equal(tokenExchanges, 1);
    assert.equal(identityReads, 1);
    assert.equal(
      (
        await db
          .prepare("SELECT count(*) AS n FROM provider_oauth_states")
          .first<any>()
      )?.n,
      0,
    );

    const accounts = await mf.dispatchFetch(
      `${origin}/api/operations/accounts_list`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: "{}",
      },
    );
    assert.equal(accounts.status, 200);
    const accountList = (await accounts.json()) as any[];
    assert.equal(accountList.length, 1);
    assert.equal(accountList[0].identity.id, "stable-x-user");
    assert.deepEqual(accountList[0].capabilities, {
      oauth: true,
      refresh: true,
      readback: true,
    });
    assert.doesNotMatch(
      JSON.stringify(accountList),
      /x-access-token-private|x-refresh-token-private|secret/,
    );

    const status = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/status`,
      { headers: { Cookie: `__Host-session=${owner.session}` } },
    );
    assert.equal(status.status, 200);
    const value: any = await status.json();
    assert.equal(value.providers.x.available, true);
    assert.equal(value.connections[0].alias, "primary");
    assert.equal(value.connections[0].strategy, "refresh_token");
    assert.doesNotMatch(
      JSON.stringify(value),
      /x-access-token-private|x-refresh-token-private|x-client-secret|secret/,
    );

    const replay = await mf.dispatchFetch(
      `${origin}/connections/oauth/x/callback?state=${encodeURIComponent(state)}&code=provider-code`,
      {
        redirect: "manual",
        headers: {
          Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${state}`,
        },
      },
    );
    assert.equal(replay.status, 400);
    assert.equal(tokenExchanges, 1);
    assert.equal(identityReads, 1);
  } finally {
    await mf.dispose();
  }
});

test("real Workers/D1 LinkedIn OAuth binds the reviewed organization actor through state and callback", async () => {
  const actorUrn = "urn:li:organization:146607525";
  let tokenExchanges = 0;
  let actorReads = 0;
  const { mf, db } = await runtime(
    async (request) => {
      const url = new URL(request.url);
      if (
        url.hostname === "www.linkedin.com" &&
        url.pathname === "/oauth/v2/accessToken"
      ) {
        tokenExchanges++;
        const body = new URLSearchParams(await request.text());
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("code"), "linkedin-code");
        return RuntimeResponse.json({
          access_token: "linkedin-org-access-private-001",
          expires_in: 3600,
          scope: "w_organization_social r_organization_social",
        });
      }
      if (
        url.hostname === "api.linkedin.com" &&
        url.pathname === "/rest/posts"
      ) {
        actorReads++;
        assert.equal(url.searchParams.get("author"), actorUrn);
        assert.equal(url.searchParams.get("q"), "author");
        assert.equal(request.headers.get("X-RestLi-Method"), "FINDER");
        return RuntimeResponse.json({
          paging: { start: 0, count: 1, links: [] },
          elements: [],
        });
      }
      throw new Error(`Unexpected outbound provider endpoint ${url.href}`);
    },
    {
      OIDC_ISSUER: "https://accounts.google.com",
      LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID: "linkedin-organization-client",
      LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET:
        "linkedin-organization-client-secret",
    },
    100,
  );
  try {
    const owner = await seedOwner(db);
    const memberStart = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/linkedin/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "member-profile" }),
      },
    );
    assert.equal(memberStart.status, 503);
    assert.equal(
      ((await memberStart.json()) as any).error.code,
      "OAUTH_NOT_CONFIGURED",
    );

    const start = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/linkedin/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({
          alias: "poststeward-page",
          actorUrn,
        }),
      },
    );
    assert.equal(start.status, 200, await start.clone().text());
    const started: any = await start.json();
    assert.equal(started.actorUrn, actorUrn);
    assert.deepEqual(started.requiredScopes, [
      "w_organization_social",
      "r_organization_social",
    ]);
    const authorization = new URL(started.authorizationUrl);
    assert.equal(
      authorization.searchParams.get("scope"),
      "w_organization_social r_organization_social",
    );
    const state = authorization.searchParams.get("state")!;
    const stored = await db
      .prepare(
        "SELECT actor_urn FROM provider_oauth_states WHERE state_hash IS NOT NULL",
      )
      .first<any>();
    assert.equal(stored?.actor_urn, actorUrn);

    const callback = await mf.dispatchFetch(
      `${origin}/connections/oauth/linkedin/callback?state=${encodeURIComponent(state)}&code=linkedin-code`,
      {
        redirect: "manual",
        headers: {
          Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${state}`,
        },
      },
    );
    assert.equal(callback.status, 302, await callback.clone().text());
    assert.equal(callback.headers.get("location"), "/pilot?connected=linkedin");
    assert.equal(tokenExchanges, 1);
    assert.equal(actorReads, 1);

    const accounts = await mf.dispatchFetch(
      `${origin}/api/operations/accounts_list`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: "{}",
      },
    );
    assert.equal(accounts.status, 200);
    const rows = (await accounts.json()) as any[];
    assert.equal(rows[0].identity.id, actorUrn);

    const status = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/status`,
      { headers: { Cookie: `__Host-session=${owner.session}` } },
    );
    assert.equal(status.status, 200);
    const value: any = await status.json();
    assert.equal(value.connections[0].actorUrn, actorUrn);
    assert.equal(value.connections[0].capabilities.publish.state, "available");
    assert.equal(value.connections[0].capabilities.readback.state, "available");
  } finally {
    await mf.dispose();
  }
});

test("one PostSteward LinkedIn application isolates two workspaces and two Page destinations", async () => {
  const pages = {
    "linkedin-a-code": {
      token: "linkedin-a-access-private-001",
      actor: "urn:li:organization:146607525",
    },
    "linkedin-b-code": {
      token: "linkedin-b-access-private-001",
      actor: "urn:li:organization:987654321",
    },
  } as const;
  let tokenExchanges = 0;
  let actorReads = 0;
  const { mf, db } = await runtime(
    async (request) => {
      const url = new URL(request.url);
      if (
        url.hostname === "www.linkedin.com" &&
        url.pathname === "/oauth/v2/accessToken"
      ) {
        tokenExchanges++;
        const body = new URLSearchParams(await request.text());
        const code = body.get("code") as keyof typeof pages;
        assert.ok(pages[code]);
        assert.equal(body.get("client_id"), "linkedin-organization-client");
        assert.equal(
          body.get("client_secret"),
          "linkedin-organization-client-secret",
        );
        return RuntimeResponse.json({
          access_token: pages[code].token,
          expires_in: 3600,
          scope: "w_organization_social r_organization_social",
        });
      }
      if (
        url.hostname === "api.linkedin.com" &&
        url.pathname === "/rest/posts"
      ) {
        actorReads++;
        const token = request.headers
          .get("authorization")
          ?.replace(/^Bearer /, "");
        const expected = Object.values(pages).find(
          (page) => page.token === token,
        );
        assert.ok(expected);
        assert.equal(url.searchParams.get("author"), expected.actor);
        return RuntimeResponse.json({
          paging: { start: 0, count: 1, links: [] },
          elements: [],
        });
      }
      throw new Error(`Unexpected outbound provider endpoint ${url.href}`);
    },
    {
      OIDC_ISSUER: "https://accounts.google.com",
      ALLOWED_OWNER_EMAILS: "owner-a@example.com,owner-b@example.com",
      LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID: "linkedin-organization-client",
      LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET:
        "linkedin-organization-client-secret",
    },
    100,
  );
  try {
    const ownerA = await seedOwner(db, "owner-a-session", {
      subject: "owner-a-subject",
      workspace: "workspace-a",
      csrf: "owner-a-csrf",
      email: "owner-a@example.com",
      proof: "owner-a-proof",
    });
    const ownerB = await seedOwner(db, "owner-b-session", {
      subject: "owner-b-subject",
      workspace: "workspace-b",
      csrf: "owner-b-csrf",
      email: "owner-b@example.com",
      proof: "owner-b-proof",
    });
    const starts = await Promise.all(
      [
        [ownerA, "146607525"],
        [ownerB, "987654321"],
      ].map(async ([owner, pageId]) => {
        const response = await mf.dispatchFetch(
          `${origin}/api/connections/oauth/linkedin/start`,
          {
            method: "POST",
            headers: ownerHeaders(owner as typeof ownerA),
            body: JSON.stringify({ alias: "linkedin-page", actorUrn: pageId }),
          },
        );
        assert.equal(response.status, 200, await response.clone().text());
        const value: any = await response.json();
        return {
          state: new URL(value.authorizationUrl).searchParams.get("state")!,
          actorUrn: value.actorUrn,
        };
      }),
    );
    assert.deepEqual(
      starts.map((value) => value.actorUrn),
      [pages["linkedin-a-code"].actor, pages["linkedin-b-code"].actor],
    );
    const stateRows = await db
      .prepare(
        "SELECT workspace,actor_urn FROM provider_oauth_states ORDER BY workspace",
      )
      .all<{ workspace: string; actor_urn: string }>();
    assert.deepEqual(stateRows.results, [
      { workspace: "workspace-a", actor_urn: pages["linkedin-a-code"].actor },
      { workspace: "workspace-b", actor_urn: pages["linkedin-b-code"].actor },
    ]);

    for (const [index, owner] of [ownerA, ownerB].entries()) {
      const code = index === 0 ? "linkedin-a-code" : "linkedin-b-code";
      const callback = await mf.dispatchFetch(
        `${origin}/connections/oauth/linkedin/callback?state=${encodeURIComponent(starts[index].state)}&code=${code}`,
        {
          redirect: "manual",
          headers: {
            Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${starts[index].state}`,
          },
        },
      );
      assert.equal(callback.status, 302, await callback.clone().text());
    }
    assert.equal(tokenExchanges, 2);
    assert.equal(actorReads, 2);

    for (const [index, owner] of [ownerA, ownerB].entries()) {
      const accounts = await mf.dispatchFetch(
        `${origin}/api/operations/accounts_list`,
        {
          method: "POST",
          headers: ownerHeaders(owner),
          body: "{}",
        },
      );
      assert.equal(accounts.status, 200);
      const rows = (await accounts.json()) as any[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0].alias, "linkedin-page");
      assert.equal(
        rows[0].identity.id,
        index === 0
          ? pages["linkedin-a-code"].actor
          : pages["linkedin-b-code"].actor,
      );
    }
  } finally {
    await mf.dispose();
  }
});

test("provider OAuth start requires a current owner completion proof and a configured provider app", async () => {
  const { mf, db } = await runtime(
    undefined,
    {
      OIDC_ISSUER: "https://accounts.google.com",
    },
    100,
  );
  try {
    const owner = await seedOwner(db);
    const missingApp = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "primary" }),
      },
    );
    assert.equal(missingApp.status, 503);
    const missingValue: any = await missingApp.json();
    assert.equal(missingValue.error.code, "OAUTH_NOT_CONFIGURED");

    await db
      .prepare("DELETE FROM owner_proofs WHERE session_hash=?")
      .bind(owner.sessionHash)
      .run();
    const noProof = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "primary" }),
      },
    );
    assert.equal(noProof.status, 409);
    const noProofValue: any = await noProof.json();
    assert.equal(noProofValue.error.code, "OWNER_SIGNIN_REQUIRED");
  } finally {
    await mf.dispose();
  }
});

test("provider denial consumes the one-use state without exchanging or storing credentials", async () => {
  let outbound = 0;
  const { mf, db } = await runtime(
    async () => {
      outbound++;
      throw new Error("No provider request expected after denial");
    },
    {
      OIDC_ISSUER: "https://accounts.google.com",
      X_OAUTH_CLIENT_ID: "x-client",
      X_OAUTH_CLIENT_SECRET: "x-client-secret",
    },
    100,
  );
  try {
    const owner = await seedOwner(db);
    const start = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "primary" }),
      },
    );
    const started: any = await start.json();
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const denied = await mf.dispatchFetch(
      `${origin}/connections/oauth/x/callback?state=${encodeURIComponent(state)}&error=access_denied`,
      {
        redirect: "manual",
        headers: {
          Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${state}`,
        },
      },
    );
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.get("location"), "/pilot?connection=denied");
    assert.equal(outbound, 0);
    assert.equal(
      (
        await db
          .prepare("SELECT count(*) AS n FROM provider_oauth_states")
          .first<any>()
      )?.n,
      0,
    );
    const accounts = await mf.dispatchFetch(
      `${origin}/api/operations/accounts_list`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: "{}",
      },
    );
    assert.deepEqual(await accounts.json(), []);
  } finally {
    await mf.dispose();
  }
});

test("agent Bearer tokens cannot inspect or initiate provider OAuth", async () => {
  const { mf, db } = await runtime(
    undefined,
    {
      OIDC_ISSUER: "https://accounts.google.com",
      X_OAUTH_CLIENT_ID: "x-client",
      X_OAUTH_CLIENT_SECRET: "x-client-secret",
    },
    100,
  );
  try {
    await db
      .prepare(
        "INSERT INTO principals(subject,workspace,created_at) VALUES (?,?,?)",
      )
      .bind("owner-subject", "owner-workspace", Date.now())
      .run();
    const bearer = "agent-provider-oauth-token";
    await db
      .prepare("INSERT INTO grants VALUES (?,?,?,?,?,NULL)")
      .bind(
        await digest(bearer),
        "owner-workspace",
        "agent",
        '["read","connections"]',
        Date.now() + 3600000,
      )
      .run();
    const status = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/status`,
      { headers: { Authorization: `Bearer ${bearer}` } },
    );
    assert.equal(status.status, 403);
    const start = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ alias: "agent" }),
      },
    );
    assert.equal(start.status, 403);
  } finally {
    await mf.dispose();
  }
});

test("provider OAuth return destination is state-bound, fixed and cannot become an open redirect", async () => {
  const { mf, db } = await runtime(
    undefined,
    {
      OIDC_ISSUER: "https://accounts.google.com",
      X_OAUTH_CLIENT_ID: "x-client",
      X_OAUTH_CLIENT_SECRET: "x-client-secret",
    },
    100,
  );
  try {
    const owner = await seedOwner(db);
    const bad = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({
          alias: "primary",
          returnPath: "https://evil.example",
        }),
      },
    );
    assert.equal(bad.status, 400);
    assert.equal(
      (
        await db
          .prepare("SELECT count(*) AS n FROM provider_oauth_states")
          .first<any>()
      )?.n,
      0,
    );
    const start = await mf.dispatchFetch(
      `${origin}/api/connections/oauth/x/start`,
      {
        method: "POST",
        headers: ownerHeaders(owner),
        body: JSON.stringify({ alias: "primary", returnPath: "/app" }),
      },
    );
    assert.equal(start.status, 200);
    const started: any = await start.json();
    assert.equal(started.returnPath, "/app");
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const stored = await db
      .prepare("SELECT return_path FROM provider_oauth_states")
      .first<any>();
    assert.equal(stored.return_path, "/app");
    const denied = await mf.dispatchFetch(
      `${origin}/connections/oauth/x/callback?state=${encodeURIComponent(state)}&error=access_denied`,
      {
        redirect: "manual",
        headers: {
          Cookie: `__Host-session=${owner.session}; __Host-provider-oauth=${state}`,
        },
      },
    );
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.get("location"), "/app?connection=denied");
  } finally {
    await mf.dispose();
  }
});

test("Workers D1 preserves owner choice when an earlier OAuth exchange completes after reconnect or disconnect", {timeout:30000},async()=>{
  const exchanges = new Map<string,{entered:()=>void, wait:Promise<void>}>();
  const {mf,db}=await runtime(async request=>{
    const path=new URL(request.url).pathname;
    if (path==="/2/oauth2/token") {
      const code=new URLSearchParams(await request.text()).get("code")!;
      const suspension=exchanges.get(code);
      if(suspension){suspension.entered();await suspension.wait;}
      return RuntimeResponse.json({access_token:"fixture-private-"+code,refresh_token:"fixture-refresh-"+code,expires_in:3600,scope:"tweet.read tweet.write users.read offline.access"});
    }
    if(path==="/2/users/me") {
      const id=request.headers.get("authorization")!.split("fixture-private-")[1];
      return RuntimeResponse.json({data:{id,username:"user_"+id}});
    }
    if(path==="/2/oauth2/revoke") return RuntimeResponse.json({});
    throw Error("unexpected provider call");
  },{OIDC_ISSUER:"https://accounts.google.com",X_OAUTH_CLIENT_ID:"x-client",X_OAUTH_CLIENT_SECRET:"x-client-secret"},100);
  const releases:Array<()=>void>=[];
  try{
    const owner=await seedOwner(db);
    await fund(db, owner.workspace, [["owner"]]);
    const post=(path:string,input:unknown)=>mf.dispatchFetch(origin+path,{method:"POST",headers:ownerHeaders(owner),body:JSON.stringify(input)});
    const connect=async(code:string,alias="primary")=>{
      const start=await post("/api/connections/oauth/x/start",{alias});
      assert.equal(start.status,200,await start.clone().text());
      const state=new URL((await start.json() as any).authorizationUrl).searchParams.get("state")!;
      return mf.dispatchFetch(origin+"/connections/oauth/x/callback?code="+code+"&state="+encodeURIComponent(state),{redirect:"manual",headers:{Cookie:"__Host-session="+owner.session+"; __Host-provider-oauth="+state}});
    };
    for(const action of ["replace","disconnect"]){
      const code="late"+action;
      let resume!:()=>void;
      let entered!:()=>void;
      const wait=new Promise<void>(r=>{resume=r});
      const started=new Promise<void>(r=>{entered=r});
      releases.push(resume);
      exchanges.set(code,{entered,wait});
      const delayed=connect(code);
      await Promise.race([started,delayed.then(async r=>{throw Error("exchange returned early "+r.status);})]);
      if(action==="replace"){
        const current=await connect("current");
        assert.equal(current.status,302,await current.clone().text());
        assert.equal((await connect("secondary","other")).status,302);
      }else{
        const off=await post("/api/operations/account_disconnect",{alias:"primary",idempotencyKey:"explicit-disable-primary"});
        assert.equal(off.status,200,await off.clone().text());
      }
      resume();
      const stale=await delayed;
      assert.equal(stale.status,409,await stale.clone().text());
      const rows=await (await post("/api/operations/accounts_list",{})).json() as any[];
      const account=rows.find(a=>a.alias==="primary");
      assert.equal(account.active,action==="replace");
      assert.equal(account.identity.id,"current");
      assert.equal(rows.find(a=>a.alias==="other").active,true);
      const index=await db.prepare("SELECT identity_id FROM provider_identity_bindings WHERE workspace=? AND alias='primary'").bind(owner.workspace).first("identity_id");
      assert.equal(index,action==="replace"?"current":null);
    }
  }finally{for(const release of releases)release();await mf.dispose();}
});
