import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { Response as RuntimeResponse } from "miniflare";
import { runtime } from "./runtime-fixture.ts";

import { digest } from "../src/common.ts";
import { owner } from "./helpers.ts";

import { connectChatGPT } from "./chatgpt-fixture.ts";
for (const scenario of ["verified", "recovery", "provider cap", "buffered"] as const) test(
  "ChatGPT scoped sponsorship uses normal Threads dispatch without a paid period: " + scenario,
  { timeout: 90000 },
  async (t) => {
    const buffered = scenario === "buffered";
    const verifyNormally = buffered || scenario === "verified";
    const secondWorkspace = "00000000-0000-4000-8000-000000000002";
    const quoteText =
      "Records delivery failures and recovery steps in a diagnostic timeline.";
    const copy =
      "The diagnostic timeline records delivery failures and recovery steps. Its documentation gives operators a concrete record to consult during an investigation.";
    let ownerMutations = 0;
    const sourceSha = "a".repeat(40);
    const posts: { id: string; text: string }[] = [];
    const outbound: string[] = [];
    let draft = "";
    let reads = 0;
    let { mf, db, reconfigure } = await runtime(
      async (request) => {
        const url = new URL(request.url);
        outbound.push(url.origin + url.pathname);
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/repos/example/product/commits/" + (buffered ? sourceSha : "main"))
            return RuntimeResponse.json({ sha: sourceSha });
          if (
            url.pathname === "/repos/example/product/contents/README.md" &&
            url.searchParams.get("ref") === sourceSha
          )
            return RuntimeResponse.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from(quoteText).toString("base64"),
            });
        }

        if (url.hostname === "graph.threads.net") {
          if (url.pathname.endsWith("/me"))
            return RuntimeResponse.json({
              id: "999",
              username: "external_account",
            });
          if (url.pathname.endsWith("/999/threads")) {
            draft = new URLSearchParams(await request.text()).get("text")!;
            return RuntimeResponse.json({ id: "998" });
          }
          if (url.pathname.endsWith("/998"))
            return RuntimeResponse.json({ id: "998", status: "FINISHED" });
          if (url.pathname.endsWith("/999/threads_publish")) {
            posts.push({ id: "997", text: draft });
            return RuntimeResponse.json({ id: "997" });
          }
          if (url.pathname.endsWith("/997")) {
            assert.equal(request.method, "GET");
            if (++reads === 1 && !verifyNormally)
              return RuntimeResponse.json({ error: "unavailable" }, { status: 503 });
            return RuntimeResponse.json({
              id: "997",
              text: draft,
              owner: { id: "999" },
              username: "external_account",
              permalink: "https://www.threads.net/@external_account/post/abc",
            });
          }
        }
        throw new Error("unexpected request " + url.pathname);
      },
      {
        OIDC_ISSUER: "https://accounts.google.com",
        DEPLOY_ENV: "staging",
        ADVANCED_ENABLED: "true",
        ADVANCED_ROLLOUT_MODE: "global",
      },
    );
    t.after(() => mf.dispose());
    await db
      .prepare("INSERT INTO principals VALUES (?,?,?)")
      .bind(owner.id, owner.workspace, Date.now())
      .run();
    await db
      .prepare("INSERT INTO sessions VALUES (?,?,?,?,?)")
      .bind(
        await digest("external-owner-session"),
        owner.workspace,
        owner.id,
        Date.now() + 3600000,
        "external-owner-csrf",
      )
      .run();
    const ownerRequest = async (path: string, input: unknown) => {
      ownerMutations++;
      return mf.dispatchFetch("https://publish.example" + path, {
        method: "POST",
        headers: {
          Cookie: "__Host-session=external-owner-session",
          Origin: "https://publish.example",
          "X-CSRF-Token": "external-owner-csrf",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
      });
    };
    const parsed = async (response: {
      status: number;
      json(): Promise<unknown>;
    }) => {
      const body = (await response.json()) as any;
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const grant = await connectChatGPT({ mf, db });
    const secondToken = "external-other-tenant";
    await db
      .prepare("INSERT INTO grants VALUES (?,?,?,?,?,NULL)")
      .bind(
        await digest(secondToken),
        secondWorkspace,
        "other-agent",
        JSON.stringify(["read", "campaign:write", "publish", "schedule"]),
        Date.now() + 3600000,
      )
      .run();
    const mcp = async (name: string, input: unknown, key: number) => {
      const body = await parsed(
        await mf.dispatchFetch("https://publish.example/mcp", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + grant.token,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: key,
            method: "tools/call",
            params: { name, arguments: input },
          }),
        }),
      );
      assert.ok(!body.result?.isError && !body.error, JSON.stringify(body));
      if (name === "autonomy_list") {
        const connection = body.result.structuredContent.connection;
        assert.match(connection.actor, /^ChatGPT-[a-f0-9-]{36}$/);
        assert.equal(connection.executor, "hosted");
        assert.deepEqual(Object.keys(connection).sort(), ["actor", "executor"]);
      }
      return body.result.structuredContent.result;
    };
    await parsed(
      await ownerRequest("/api/connections/import", {
        alias: "external_account",
        provider: "threads",
        accessToken: "external-provider-fixture",
      }),
    );

    await reconfigure({ COMMERCIAL_CONTROLS: "enforced" });
    db = await mf.getD1Database("IDENTITY");
    assert.deepEqual(await mcp("autonomy_list", {}, 99), []);
    const issue = db
      .prepare(readFileSync("scripts/issue-sponsored-autonomy.sql", "utf8"))
      .bind(
        owner.workspace,
        "external_project",
        grant.id,
        "external_account",
        "999",
        1,
        "example/product",
        "https://publish.example/mcp",
      );
    const issued = await issue.first<{ starts: number; ends: number }>();
    assert.ok(issued);
    assert.equal(issued.ends - issued.starts, 604800000);
    assert.equal(await issue.first(), null);
    await parsed(
      await ownerRequest("/api/operations/preparation_project_put", {
        id: "external_project",
        name: "External producer",
        accounts: ["external_account"],
        idempotencyKey: "sponsor-project",
      }),
    );
    const selection = {
      sourceKind: "repository",
      repository: "example/product",
      releaseTag: buffered ? sourceSha : "main",
      documentationPaths: ["README.md"],
      allowPrivate: false,
      allowUnreleased: false,
    };
    const context = {
      audience: "Operators investigating delivery incidents",
      objective:
        "Explain documented diagnostic records with bounded source claims",
      brandVoice: "Specific British English",
      productContext:
        "A tool that records delivery failures and recovery steps",
      exclusions: "No outcome guarantees",
      callToAction: "Read the documentation",
    };
    const config = {
      window: { durationHours: 168, maxPosts: 14 },
      project: "external_project",
      selection,
      context,
      enabled: true,
      intervalMinutes: buffered ? 720 : 15,
      stockFloor: buffered ? 3 : 1,
      maxDailyDeliveries: 2,
      producer: { kind: "external_agent", grant: grant.id },
    };
    const foreignConfig = await ownerRequest(
      "/api/operations/autonomy_configure",
      {
        ...config,
        producer: { kind: "external_agent", grant: await digest(secondToken) },
        idempotencyKey: "foreign-producer-001",
      },
    );
    assert.equal(foreignConfig.status, 402, await foreignConfig.text());
    await parsed(
      await ownerRequest("/api/operations/autonomy_configure", {
        ...config,
        idempotencyKey: "external-configure-001",
      }),
    );
    let requestNumber = 100;

    const inspect = (name: string, input: unknown = {}) =>
      mcp(name, input, ++requestNumber);
    const status = await inspect("workspace_status");
    assert.equal(status.plan, "free");
    assert.equal(status.sponsoredAutonomy.project, config.project);
    const initialOwnerMutations = ownerMutations;
    await mcp(
      "autonomy_request",
      { project: config.project, idempotencyKey: "external-request-001" },
      1,
    );
    let preparation: any;
    for (let attempt = 0; attempt < 50; attempt++) {
      const policy = (await inspect("autonomy_list"))[0];
      if (policy.job)
        preparation = (await inspect("preparation_export", { id: policy.job }))
          .preparation;
      if (preparation?.status === "awaiting_submission") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      preparation?.status,
      "awaiting_submission",
      JSON.stringify(preparation),
    );
    assert.equal(preparation.producer, "external_agent");
    assert.equal(preparation.modelRevision, undefined);
    const reference = { evidence: "doc-0", quote: quoteText };
    const submission = {
      project: config.project,
      preparation: preparation.id,
      revision: preparation.revision,
      sourceDigest: preparation.sourceDigest,
      strategy: {
        changes: [
          {
            fact: quoteText,
            sources: [reference],
            audienceProblem: "An operator needs recorded incident detail",
            implication:
              "Explain where the documented record can inform an investigation",
          },
        ],
        positioning:
          "Explain documented investigation support without outcome guarantees",
        objective: context.objective,
        audience: context.audience,
        channelApproach:
          "A concise source-qualified explanation for the configured destination",
        missingContext: [],
        risks: ["No efficiency or commercial guarantees"],
      },
      drafts: [
        {
          alias: "external_account",
          text: copy,
          claims: [{ claim: quoteText, sources: [reference] }],
          rationale:
            "Explain the documented capability to the intended operators",
        },
      ],
      idempotencyKey: "external-submit-001",
    };
    await grant.refresh();
    await mcp("autonomy_submit", submission, 2);
    await mcp("autonomy_submit", submission, 3);
    const otherTenantRead = await mf.dispatchFetch(
      "https://publish.example/api/operations/preparation_export",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + secondToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: preparation.id }),
      },
    );
    assert.equal(otherTenantRead.status, 404);
    let receipts: any[] = [];
    for (let attempt = 0; attempt < 50; attempt++) {
      receipts = await inspect("receipts_list");
      if (
        receipts.length &&
        !["scheduled", "waiting_container", "executing"].includes(receipts[0].status) &&
        // The provider ID is available before the same alarm completes
        // readback. Wait only while verification is actually in progress.
        !(receipts[0].status === "published_unverified" &&
          receipts[0].phase === "readback" && receipts[0].claimUntil > Date.now())
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(
      receipts.length,
      1,
      JSON.stringify({
        receipts,
        policies: await inspect("autonomy_list"),
        preparation: await inspect("preparation_export", {
          id: preparation.id,
        }),
        outbound,
      }),
    );
    assert.equal(
      receipts[0].status,
      verifyNormally ? "published_verified" : "published_unverified",
      JSON.stringify(receipts),
    );
    assert.equal(receipts[0].approval, undefined);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, copy);
    assert.equal(
      ownerMutations,
      initialOwnerMutations,
      "Routine external publication must not return to the owner",
    );
    assert.ok(
      !outbound.some((url) => /openai|cloudflare.*\/ai\//.test(url)),
      "No inference provider should be called",
    );

    assert.equal(reads, 1);
    const recovery = { delivery: receipts[0].id, idempotencyKey: "readback-001" };
    const recheck = "/api/operations/receipt_recheck";
    if (!verifyNormally) {
      const usage = async () => {
        const row = await db.prepare(
          "SELECT requests,provider,deliveries FROM sponsored_autonomy WHERE workspace=?",
        ).bind(owner.workspace).first<{ requests: number; provider: number; deliveries: number }>();
        assert.ok(row);
        return row;
      };
      const initial = await usage();
      const unrelated = "other-producer";
      await db.prepare("INSERT INTO grants VALUES (?,?,?,?,?,NULL)")
        .bind(await digest(unrelated), owner.workspace, "other-producer",
          JSON.stringify(["read"]), Date.now() + 3600000).run();
      for (const token of [secondToken, unrelated]) {
        const response = await mf.dispatchFetch("https://publish.example" + recheck, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify(recovery),
        });
        assert.equal(response.status, 402, await response.text());
      }
      assert.deepEqual(await usage(), initial);
      assert.equal((await ownerRequest(recheck, { ...recovery, delivery: "unknown" })).status, 403);
      const before = await usage();
      assert.deepEqual(before, { ...initial, requests: initial.requests + 1 });
      await db.prepare("INSERT INTO service_limits(workspace,meter,cap) VALUES(?,?,?)")
        .bind(owner.workspace, "requests", before.requests).run();
      assert.equal((await ownerRequest(recheck, recovery)).status, 402);
      assert.deepEqual(await usage(), before);
      await db.prepare("DELETE FROM service_limits WHERE workspace=? AND meter='requests'")
        .bind(owner.workspace).run();

      if (scenario === "recovery") {
        const recovered = await inspect("receipt_recheck", recovery);
        assert.equal(recovered.status, "published_verified");
        assert.equal(recovered.postId, "997");
        assert.equal(recovered.readbackAttempts, 1);
        assert.deepEqual(await inspect("receipt_recheck", recovery), recovered);
        assert.deepEqual(await parsed(await ownerRequest(recheck, recovery)), recovered);
        assert.deepEqual(await usage(), {
          ...before, requests: before.requests + 3, provider: before.provider + 1,
        });
        assert.equal(reads, 2);
        // Even a cached result must be scoped to its original standing authority.
        await parsed(await ownerRequest("/api/operations/autonomy_configure", {
          ...config, idempotencyKey: "replacement-policy",
        }));
        assert.equal((await ownerRequest(recheck, recovery)).status, 403);
        assert.equal(reads, 2);
      } else {
        await db.prepare("INSERT INTO service_limits(workspace,meter,cap) VALUES(?,?,?)")
          .bind(owner.workspace, "provider", before.provider).run();
        const blocked = await ownerRequest(recheck, recovery);
        assert.equal(blocked.status, 402);
        assert.equal((await blocked.json() as any).error.code, "SPONSOR_LIMIT");
        await db.prepare("DELETE FROM service_limits WHERE workspace=? AND meter='provider'")
          .bind(owner.workspace).run();
        assert.equal((await ownerRequest(recheck, recovery)).status, 402);
        const unchanged = await inspect("receipt_get", { delivery: recovery.delivery });
        assert.equal(unchanged.status, "published_unverified");
        assert.equal(unchanged.postId, "997");
        assert.equal(unchanged.readbackAttempts, 1);
        assert.deepEqual(await usage(), { ...before, requests: before.requests + 2 });
        assert.equal(reads, 1);
      }
      assert.equal(posts.length, 1);
    }
    assert.ok(outbound.every((url) => !url.includes("stripe.com")));
    assert.equal(
      await db.prepare("SELECT count(*) n FROM service_periods").first("n"),
      0,
    );
    assert.equal(
      await db
        .prepare("SELECT deliveries FROM sponsored_autonomy")
        .first("deliveries"),
      1,
    );
    const revoke = db.prepare(
      readFileSync("scripts/revoke-sponsored-autonomy.sql", "utf8"),
    );
    assert.equal(
      await revoke
        .bind(owner.workspace, config.project, grant.id, issued.starts + 1)
        .first(),
      null,
    );
    assert.ok(
      await revoke
        .bind(owner.workspace, config.project, grant.id, issued.starts)
        .first(),
    );
    assert.equal(await issue.first(), null);
    const denied = await ownerRequest("/api/operations/autonomy_configure", {
      ...config,
      idempotencyKey: "after-revoke",
    });
    assert.equal(denied.status, 402);
    assert.equal((await ownerRequest(recheck, recovery)).status, 402);
    assert.equal(reads, scenario === "recovery" ? 2 : 1);
    assert.equal(posts.length, 1);
    assert.equal(
      (await inspect("workspace_status")).sponsoredAutonomy,
      undefined,
    );
    assert.equal(
      (await inspect("receipt_get", { delivery: receipts[0].id })).postId,
      "997",
    );
  },
);
