import { Response as RuntimeResponse } from "miniflare";
import { runtime } from "./runtime-fixture.ts";
import { digest } from "../src/common.ts";

import test from "node:test";
import assert from "node:assert/strict";
import { harness, owner } from "./helpers.ts";
import type { Delivery } from "../src/types.ts";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function heldVerification(initial: boolean | "throws", recovery = true) {
  const h = harness();
  await h.setup();
  const c = await h.campaign();
  const r = await h.run("publish_now", {
    campaign: c.id,
    idempotencyKey: "initial-publish",
  });
  const delivery = r.deliveries[0].id;
  const started = barrier();
  const release = barrier();
  let reads = 0;
  h.provider.verify = async () => {
    if (++reads > 1)
      return { verified: recovery, url: "https://x.com/recovered" };
    started.resolve();
    await release.promise;
    if (initial === "throws") throw new Error("timeout");
    return { verified: initial, url: "https://x.com/initial" };
  };
  const pending = h.engine.tick();
  await Promise.race([
    started.promise,
    pending.then(() => assert.fail("readback missing")),
  ]);
  return {
    h,
    delivery,
    finish: async () => {
      release.resolve();
      await pending;
      assert.equal(h.calls.publish, 1);
      return { reads, receipt: await h.run("receipt_get", { delivery }) };
    },
  };
}

for (const initial of [true, false, "throws"] as const) {
  for (const recovered of [false, true]) {
    test(`late initial ${initial} preserves newer readback ${recovered} and its cooldown`, async () => {
      const { h, delivery, finish } = await heldVerification(
        initial,
        recovered,
      );
      h.advance(60001);
      const result = await h.run("receipt_recheck", {
        delivery,
        idempotencyKey: "recover-known",
      });
      assert.equal(
        result.status,
        recovered ? "published_verified" : "published_unverified",
      );
      assert.equal(result.readbackAttempts, 1);
      assert.equal(result.lastReadbackAt, h.now());
      assert.equal(result.nextReadbackAt, h.now() + 60000);
      const { reads, receipt } = await finish();
      assert.equal(reads, 2);
      assert.deepEqual(receipt, result);
    });
  }
  test(`initial ${initial} preserves concurrent metrics on the same publication`, async () => {
    const { h, delivery, finish } = await heldVerification(initial);
    const metrics = await h.run("metrics_capture", {
      delivery,
      idempotencyKey: "collect-current",
    });
    assert.equal(h.calls.metrics, 1);
    const { reads, receipt } = await finish();
    assert.equal(reads, 1);
    assert.equal(
      receipt.status,
      initial === true ? "published_verified" : "published_unverified",
    );
    assert.deepEqual(receipt.metrics, metrics);
  });
}

for (const patch of [
  { partIds: ["different"] },
  { claimId: "replacement" },
  { binding: 2 },
  { fingerprint: "replaced" },
  { status: "partial_effect" as const },
])
  test(
    "initial verification discards changed " + Object.keys(patch)[0],
    async () => {
      const { h, delivery, finish } = await heldVerification(true);
      const key = "delivery:" + delivery;
      const current = { ...h.store.get<Delivery>(key)!, ...patch };
      h.store.put(key, current);
      await finish();
      assert.deepEqual(h.store.get(key), current);
    },
  );

test("disconnect invalidates an outstanding initial read", async () => {
  const { h, finish } = await heldVerification(true);
  await h.run("account_disconnect", {
    alias: "account",
    idempotencyKey: "disconnect-held",
  });
  const { receipt } = await finish();
  assert.equal(receipt.postId, "post-1");
  assert.equal(receipt.status, "published_unverified");
});
test("a read in progress cannot consume a recovery attempt or replace a claim", async () => {
  const { h, delivery, finish } = await heldVerification(true);
  await assert.rejects(
    h.run("receipt_recheck", {
      delivery,
      idempotencyKey: "race-before-expiry",
    }),
    { code: "READBACK_IN_PROGRESS" },
  );
  const { receipt, reads } = await finish();
  assert.equal(reads, 1);
  assert.equal(receipt.status, "published_verified");
  assert.equal(receipt.readbackAttempts, undefined);
});

test("recovery cannot apply evidence for a replaced provider part", async () => {
  const { h, delivery, finish } = await heldVerification(false);
  await finish();
  const key = "delivery:" + delivery;
  h.provider.verify = async () => {
    h.store.put(key, {
      ...h.store.get<Delivery>(key)!,
      partIds: ["replacement"],
    });
    return { verified: true };
  };
  await assert.rejects(
    h.run("receipt_recheck", { delivery, idempotencyKey: "changed-target" }),
    { code: "READBACK_CHANGED" },
  );
  const current = h.store.get<Delivery>(key)!;
  assert.deepEqual(current.partIds, ["replacement"]);
  assert.equal(current.status, "published_unverified");
  assert.equal(current.readbackAttempts, 1);
  assert.equal(h.calls.publish, 1);
});

test(
  "paid owner metrics survive initial Threads readback in a SQLite Workspace",
  { timeout: 85000 },
  async (t) => {
    const started = barrier();
    const release = barrier();
    const text = "Exact approved test post.";
    let publishes = 0,
      reads = 0,
      insights = 0;
    const { mf, db, reconfigure } = await runtime(
      async (request) => {
        const url = new URL(request.url);
        assert.equal(url.hostname, "graph.threads.net");
        const path = url.pathname;
        const reply = RuntimeResponse.json.bind(RuntimeResponse);
        if (path.endsWith("/me"))
          return reply({ id: "999", username: "account" });
        if (path.endsWith("/999/threads")) return reply({ id: "998" });
        if (path.endsWith("/998"))
          return reply({ id: "998", status: "FINISHED" });
        if (path.endsWith("/999/threads_publish")) {
          publishes++;
          return reply({ id: "997" });
        }
        if (path.endsWith("/997/insights")) {
          insights++;
          return reply({ data: [{ name: "views", values: [{ value: 17 }] }] });
        }
        if (path.endsWith("/997")) {
          reads++;
          started.resolve();
          await release.promise;
          return reply({
            id: "997",
            text,
            owner: { id: "999" },
            username: "account",
            permalink: "https://www.threads.net/@account/post/abc",
          });
        }
        throw new Error("unexpected request " + path);
      },
      { DEPLOY_ENV: "staging" },
    );
    t.after(async () => {
      release.resolve();
      await mf.dispose();
    });
    const now = Date.now();
    await db
      .prepare("INSERT INTO principals VALUES (?,?,?)")
      .bind(owner.id, owner.workspace, now)
      .run();
    await db
      .prepare("INSERT INTO sessions VALUES (?,?,?,?,?)")
      .bind(
        await digest("race-session"),
        owner.workspace,
        owner.id,
        now + 3600000,
        "race-csrf",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO service_periods VALUES ('in_fixture',?,'sub_fixture','cus_fixture','professional',?,?,NULL,?)",
      )
      .bind(owner.workspace, now - 60000, now + 3600000, now)
      .run();
    await db
      .prepare("INSERT INTO service_charges VALUES ('ch_fixture','in_fixture')")
      .run();
    const call = async (name: string, input: unknown) => {
      const r = await mf.dispatchFetch("https://publish.example/api/" + name, {
        method: "POST",
        headers: {
          Cookie: "__Host-session=race-session",
          Origin: "https://publish.example",
          "X-CSRF-Token": "race-csrf",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
      });
      const body = (await r.json()) as any;
      assert.equal(r.status, 200, name + JSON.stringify(body));
      return body;
    };
    await call("connections/import", {
      alias: "account",
      provider: "threads",
      accessToken: "external-provider-fixture",
    });
    // Install the fixture account before enabling paid metering, as in the
    // sponsored runtime fixture. All subsequent operations are metered.
    await reconfigure({ COMMERCIAL_CONTROLS: "enforced" });
    await call("operations/project_put", {
      id: "project",
      name: "Project",
      accounts: ["account"],
      idempotencyKey: "project-race",
    });
    const c = await call("operations/campaign_create", {
      project: "project",
      text: { account: text },
      idempotencyKey: "create-race",
    });
    const publication = await call("operations/publish_now", {
      campaign: c.id,
      idempotencyKey: "publish-race",
    });
    const delivery = publication.deliveries[0].id;
    const receipt = () => call("operations/receipt_get", { delivery });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        started.promise,
        new Promise<void>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("initial read never started")),
            55000,
          );
        }),
      ]);
      const current = await receipt();
      assert.equal(current.postId, "997");
      assert.ok(current.claimUntil > Date.now());
      const metrics = await call("operations/metrics_capture", {
        delivery,
        idempotencyKey: "metrics-race",
      });
      assert.equal(metrics.availability, "available");
      assert.equal(metrics.values[0].values[0].value, 17);
      assert.deepEqual((await receipt()).metrics, metrics);
      release.resolve();
      let final = await receipt();
      for (let n = 0; n < 35 && final.status !== "published_verified"; n++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        final = await receipt();
      }
      assert.equal(final.status, "published_verified");
      assert.equal(final.postId, "997");
      assert.deepEqual(final.metrics, metrics);
      assert.deepEqual([publishes, reads, insights], [1, 1, 1]);
    } finally {
      clearTimeout(timer);
      release.resolve();
    }
  },
);

for (const interrupt of [false, true]) {
  test(`incomplete thread remains recoverable after read lease expiry (interrupt=${interrupt})`, async () => {
    const h = harness();
    await h.setup("x");
    const campaign = await h.campaign("A complete reviewed sentence. ".repeat(35));
    assert.ok(campaign.publications.account.parts.length > 1);
    const { deliveries } = await h.run("publish_now", {
      campaign: campaign.id,
      idempotencyKey: "interrupt-thread-001",
    });
    const delivery = deliveries[0].id;
    const started = barrier();
    const release = barrier();
    h.provider.verify = async () => {
      started.resolve();
      await release.promise;
      return { verified: true };
    };
    const pending = h.engine.tick();
    await Promise.race([started.promise, pending.then(() => assert.fail("missing read"))]);
    h.advance(60001);
    if (interrupt) await h.engine.tick();
    release.resolve();
    await pending;
    await h.engine.tick();
    const receipt = await h.run("receipt_get", { delivery });
    assert.equal(receipt.status, "partial_effect");
    assert.deepEqual(receipt.partIds, ["post-1"]);
    assert.equal(h.calls.publish, 1);
    await h.engine.tick();
    assert.equal(h.calls.publish, 1);
  });
}
