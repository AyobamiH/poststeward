import { test } from "node:test";
import assert from "node:assert/strict";
import { digest } from "../src/common.ts";
import { resolveOwnerPrincipal } from "../src/auth.ts";
import { fundingGuard, tariff } from "../src/provider-funding.ts";
import { SocialProviders } from "../src/providers.ts";
import { EffectLedgerProviders } from "../src/effects.ts";
import type { Actor, Delivery, Env } from "../src/types.ts";
import { runtime } from "./runtime-fixture.ts";
import { fund } from "./funding-fixture.ts";

const workspace = "funding-test";
const owner: Actor = { workspace, id: "test", scopes: ["admin"] };
const credential = {
  accessToken: "private-fixture",
  funding: "customer_app" as const,
};
const post = "https://api.x.com/2/tweets";
const identity = "https://api.x.com/2/users/me";
const denied = { code: "PROVIDER_FUNDING_REQUIRED" };
const delivery = {
  provider: "x",
  id: "one",
  account: "test",
  identity: { id: "1", username: "test" },
  actor: owner,
  text: "https://example.com",
  binding: 1,
  fingerprint: "one",
  digest: "one",
  postId: "1234",
} as Delivery;

test("public production switch cannot admit a new principal or lock out an existing one", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const env = {
    DEPLOY_ENV: "production",
    SIGNUP_MODE: "public",
    IDENTITY: db,
  } as Env;
  await assert.rejects(resolveOwnerPrincipal(env, "new"), {
    code: "PUBLIC_ADMISSION_ON_HOLD",
  });
  assert.equal(
    await db.prepare("SELECT count(*) n FROM principals").first("n"),
    0,
  );
  await db
    .prepare("INSERT INTO principals VALUES('existing','active',1)")
    .run();
  assert.deepEqual(await resolveOwnerPrincipal(env, "existing"), {
    workspace: "active",
  });
});

test("real D1 allows exactly one of twelve competing full-price writes, including a plain post", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await fund(db, workspace, [["owner"]]);
  await db
    .prepare(
      "UPDATE provider_allocations SET funded_usd_micros=200000 WHERE operation='x.create'",
    )
    .run();
  let sends = 0;
  const p = new SocialProviders(
    async () => {
      sends++;
      return Response.json({ data: { id: "1" } });
    },
    undefined,
    fundingGuard(db, workspace, { kind: "interactive", actor: owner }),
  );
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) =>
      p.publish(
        { ...delivery, text: i % 2 ? "plain" : delivery.text },
        credential,
      ),
    ),
  );
  assert.equal(sends, 1, JSON.stringify(results));
  assert.equal(
    results.filter(
      (x) => x.status === "rejected" && x.reason.code === denied.code,
    ).length,
    11,
  );
  assert.equal(
    await db
      .prepare("SELECT sum(reserved_usd_micros) n FROM provider_reservations")
      .first("n"),
    200000,
  );
  await assert.rejects(p.publish(delivery, credential), denied);
});

test("grants, jobs, local installations, workspaces and owner capacity cannot substitute for one another", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const grant = await digest("grant");
  const actor = { ...owner, grant };
  const agent = fundingGuard(db, workspace, { kind: "interactive", actor });
  const job = fundingGuard(db, workspace, { kind: "background" });
  const relay = fundingGuard(db, workspace, {
    kind: "runtime",
    installation: "a",
  });
  await fund(db, workspace, [["owner"], ["runtime", "b"]]);
  for (const reserve of [
    agent,
    job,
    relay,
    fundingGuard(db, "other", { kind: "runtime", installation: "b" }),
  ])
    await assert.rejects(reserve(identity, "GET"), denied);
  await fund(db, workspace, [["grant", grant]]);
  await assert.rejects(agent(identity, "GET"), denied);
  await db
    .prepare("INSERT INTO grants VALUES(?,?,?,?,?,NULL)")
    .bind(grant, workspace, owner.id, '["read"]', Date.now() + 60000)
    .run();
  await agent(identity, "GET");
  await job(identity, "GET", actor);
  await fund(db, workspace, [["runtime", "a"]]);
  await assert.rejects(relay(identity, "GET", actor), denied);
  await fund(db, workspace, [["runtime", "a", "grant", grant]]);
  await relay(identity, "GET", actor);
  await db.prepare("UPDATE grants SET revoked_at=1").run();
  await assert.rejects(relay(identity, "GET", actor), denied);
  await assert.rejects(job(identity, "GET", actor), denied);
  await assert.rejects(agent(identity, "GET"), denied);
  assert.equal(
    await db.prepare("SELECT count(*) n FROM provider_reservations").first("n"),
    3,
  );
});

test("unpriced, unfunded, underfunded, old tariff, premature, expired or refunded requests never reach the provider", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const reserve = fundingGuard(db, workspace, {
    kind: "interactive",
    actor: owner,
  });
  let sends = 0;
  const send = async () => {
    sends++;
    throw Error("unexpected");
  };
  const p = new SocialProviders(send, undefined, reserve);
  await assert.rejects(
    new SocialProviders(send).identity("x", credential),
    denied,
  );
  await assert.rejects(p.identity("x", credential), denied);
  await assert.rejects(
    p.identity("x", { ...credential, funding: "service_app" }),
    denied,
  );
  await assert.rejects(reserve(post + "?ids=1,2", "GET"), {
    code: "PROVIDER_TARIFF_UNKNOWN",
  });
  await assert.rejects(reserve(identity, "POST"), {
    code: "PROVIDER_TARIFF_UNKNOWN",
  });
  await fund(db, workspace, [["owner"]]);
  for (const change of [
    "funded_usd_micros=9999",
    "funded_usd_micros=10000,tariff='obsolete'",
    "tariff='" + tariff + "',starts_at=1,expires_at=10",
    "starts_at=unixepoch()*1000+100000,expires_at=unixepoch()*1000+200000",
    "starts_at=unixepoch()*1000-10000,expires_at=unixepoch()*1000+10000,revoked_at=1",
  ]) {
    await db
      .prepare(
        "UPDATE provider_allocations SET " +
          change +
          " WHERE operation='x.identity'",
      )
      .run();
    await assert.rejects(p.identity("x", credential), denied);
  }
  await db.prepare("DROP TABLE provider_reservations").run();
  await assert.rejects(p.publish(delivery, credential), {
    code: "PROVIDER_FUNDING_UNAVAILABLE",
  });
  assert.equal(sends, 0);
});

test("pre-send refusal releases intent, timeout retains money reservation and prohibits replay", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  let sends = 0;
  const api = new SocialProviders(
    async () => {
      sends++;
      throw Error("timeout");
    },
    undefined,
    fundingGuard(db, workspace, { kind: "interactive", actor: owner }),
  );
  const ledger = new EffectLedgerProviders(api, db, workspace);
  const fresh = { ...delivery, postId: undefined };
  await assert.rejects(ledger.publish(fresh, credential), denied);
  assert.equal(
    await db.prepare("SELECT count(*) n FROM external_effects").first("n"),
    0,
  );
  await fund(db, workspace, [["owner"]]);
  for (let i = 0; i < 2; i++)
    await assert.rejects(ledger.publish(fresh, credential), {
      code: "AMBIGUOUS_PROVIDER_WRITE",
    });
  assert.equal(sends, 1);
  assert.equal(
    await db.prepare("SELECT count(*) n FROM provider_reservations").first("n"),
    1,
  );
  assert.equal(
    await db.prepare("SELECT status FROM external_effects").first("status"),
    "uncertain",
  );
});

test("readback, metrics and identity each reserve their own ceiling and each retry counts", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await fund(db, workspace, [["owner"]]);
  const p = new SocialProviders(
    async () =>
      Response.json({
        data: {
          id: "1234",
          author_id: "1",
          text: delivery.text,
          username: "test",
          public_metrics: {},
        },
      }),
    undefined,
    fundingGuard(db, workspace, { kind: "interactive", actor: owner }),
  );
  await p.identity("x", credential);
  await p.verify(delivery, credential);
  await p.metrics(delivery, credential);
  await p.metrics(delivery, credential);
  const totals = await db
    .prepare(
      "SELECT operation,sum(reserved_usd_micros) n FROM provider_reservations JOIN provider_allocations USING(allocation) GROUP BY operation ORDER BY operation",
    )
    .all();
  assert.deepEqual(totals.results, [
    { operation: "x.identity", n: 10000 },
    { operation: "x.metrics", n: 10000 },
    { operation: "x.verify", n: 5000 },
  ]);
});

test("the indexed running balance cannot be reset by retries, and a pending deletion stops new spend", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const reserve = fundingGuard(db, workspace, {
    kind: "interactive",
    actor: owner,
  });
  await fund(db, workspace, [["owner"]]);
  await db
    .prepare(
      "UPDATE provider_allocations SET funded_usd_micros=30000 WHERE operation='x.identity'",
    )
    .run();
  await reserve(identity, "GET");
  await reserve(identity, "GET");
  await reserve(identity, "GET");
  await assert.rejects(reserve(identity, "GET"), denied);
  assert.deepEqual(
    (
      await db
        .prepare(
          "SELECT cumulative_usd_micros AS total FROM provider_reservations ORDER BY total",
        )
        .all()
    ).results,
    [{ total: 10000 }, { total: 20000 }, { total: 30000 }],
  );
  await db
    .prepare("INSERT INTO workspace_deletions VALUES(?,'pending',1,NULL,1)")
    .bind(workspace)
    .run();
  await assert.rejects(reserve(post, "POST"), denied);
});
