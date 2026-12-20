import test from "node:test";
import assert from "node:assert/strict";
import { ProviderOAuthConnections } from "../src/provider-oauth.ts";
import { matchesRefresh, matchesSource } from "../src/sponsored.ts";
import { requireValue } from "../src/common.ts";
import type { Account } from "../src/types.ts";
import { Engine } from "../src/engine.ts";
import { harness, owner } from "./helpers.ts";
import { runtime } from "./runtime-fixture.ts";

test("sponsored recovery checks the policy again after hashing a replay", async () => {
  const h = harness();
  const sponsor = {
    workspace: owner.workspace, producer: "agent", project: "product",
    account: "acct", binding: 1, identity: "999", repository: "org/repo",
    starts: h.now() - 1000, ends: h.now() + 60000,
  };
  const identity = { id: "999", username: "acct" };
  const policy = {
    enabled: true, revision: 1, project: "product", sponsoredStart: sponsor.starts,
    accounts: [{ alias: "acct", binding: 1, identity: "999" }],
    producer: { kind: "external_agent", grant: "agent" },
    selection: { repository: "org/repo" }, window: { endsAt: sponsor.ends, maxPosts: 14 },
    maxDailyDeliveries: 2, stockFloor: 1,
  };
  h.store.put("account:acct", { active: true, version: 1, provider: "threads", identity });
  h.store.put("project:product", { accounts: ["acct"] });
  h.store.put("autonomy:product", policy);
  h.store.put("delivery:original", {
    id: "original", project: "product", account: "acct", binding: 1, identity,
    provider: "threads", standing: { revision: 1 }, dueAt: h.now(),
    publication: { parts: [{ text: "One" }] }, postId: "997", partIds: ["997"],
    status: "published_verified",
  });
  const job = {
    actor: { ...owner, grant: "agent" }, project: "product",
    producer: "external_agent" as const, standingRevision: 1,
  };
  assert.ok(matchesSource(sponsor, h.store, job));
  for (const mismatch of [
    { actor: { ...job.actor, grant: "other" } }, { actor: { ...job.actor, workspace: "other" } },
    { project: "sibling" }, { producer: undefined }, { standingRevision: 2 },
  ]) assert.ok(!matchesSource(sponsor, h.store, { ...job, ...mismatch }));
  const engine = new Engine(h.store, h.env, h.provider, { ...h.options, sponsor });
  const run = () => engine.run("receipt_recheck", {
    delivery: "original", idempotencyKey: "readback-replay",
  }, owner);
  assert.equal((await run() as {postId: string}).postId, "997");
  const pending = run();
  h.store.put("autonomy:product", { ...policy, revision: 2, enabled: false });
  await assert.rejects(pending, { code: "SPONSOR_SCOPE" });
  assert.equal(h.calls.publish, 0);
});

test("a sponsor lost after edge admission cannot fall back to ordinary funding", async t => {
  const { mf } = await runtime();
  t.after(() => mf.dispose());
  const ns = await mf.getDurableObjectNamespace("WORKSPACES");
  const stub = ns.get(ns.idFromName(owner.workspace));
  const response = await stub.fetch("https://workspace.internal/operation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspace: owner.workspace, actor: owner, name: "receipt_recheck",
      input: { delivery: "original", idempotencyKey: "readback-admission" },
      readbackSponsor: Date.now() - 1000,
    }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as {error: {code: string}}).error.code, "READBACK_FUNDING_CHANGED");
});

test("due Threads refreshes isolate the sponsored binding before token rotation", async () => {
  const h = harness();
  h.env.THREADS_OAUTH_CLIENT_ID = "threads-client";
  h.env.THREADS_OAUTH_CLIENT_SECRET = "threads-secret-value";
  const sponsor = {
    workspace: owner.workspace, producer: "agent", project: "product", account: "target",
    binding: 1, identity: "999", repository: "org/repo", starts: h.now(), ends: h.now() + 604800000,
  };
  const identity = { id: "999", username: "target" };
  const rotations: string[] = [];
  let checks = 0;
  h.provider.identity = async (_, credential) =>
    credential.accessToken.endsWith("target") ? identity : { id: "222", username: "other" };
  const scoped = { ...h.provider, identity: async () => { checks++; return identity; } };
  const oauth = new ProviderOAuthConnections(h.store, h.env, h.provider, h.now,
    (async url => {
      rotations.push(new URL(String(url)).searchParams.get("access_token")!);
      return Response.json({ access_token: "test-rotated-target", expires_in: 5184000 });
    }) as typeof fetch,
    account => {
      requireValue(matchesRefresh(sponsor, h.store, account), "SERVICE_LIMIT", "Unfunded", 402);
      return scoped;
    },
  );
  for (const alias of ["other", "target"]) {
    await oauth.connect(owner, { alias, token: {
      provider: "threads", accessToken: "test-only-token-" + alias,
      obtainedAt: h.now(), expiresAt: h.now() + 7 * 86400000,
      scopes: ["threads_basic", "threads_content_publish"],
    } });
  }
  const original = h.store.get<Account>("account:other")!;
  h.advance(86401000);
  await oauth.refreshDue();
  assert.deepEqual(rotations, ["test-only-token-target"]);
  assert.equal(checks, 1);
  assert.deepEqual(h.store.get("account:other"), original);
  assert.equal(h.store.get<{lastError: string}>("oauth:other")?.lastError, "SERVICE_LIMIT");
  const target = h.store.get<Account>("account:target")!;
  assert.equal(target.verifiedAt, h.now());
  assert.ok(!matchesRefresh(sponsor, h.store, { ...target, version: 2 }));
  assert.ok(!matchesRefresh(sponsor, h.store, { ...target, identity: { ...identity, id: "222" } }));
});
