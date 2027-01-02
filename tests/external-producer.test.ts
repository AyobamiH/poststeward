import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runtime } from "./runtime-fixture.ts";
import { Fault } from "../src/common.ts";
import { Engine } from "../src/engine.ts";
import type { Actor, Delivery } from "../src/types.ts";
import { harness, owner } from "./helpers.ts";

const producerGrant = "f".repeat(64);
const producer: Actor = {
  workspace: owner.workspace,
  id: "external-producer",
  scopes: ["read", "campaign:write", "publish", "schedule"],
  grant: producerGrant,
};
const selection = {
  repository: "example/product",
  releaseTag: "v1.0",
  documentationPaths: ["README.md"],
  allowPrivate: false,
  allowUnreleased: false,
};
const context = {
  audience: "Builders delegating routine publishing",
  objective: "Explain documented capabilities through useful audience problems",
  brandVoice: "Specific British English",
  productContext: "A tool recording delivery failures and recovery steps",
  exclusions: "No outcome guarantees",
  callToAction: "Read the documentation",
};
const quote =
  "Records delivery failures and recovery steps in a diagnostic timeline.";
const reference = { evidence: "docs", quote };
const copy =
  "A failed delivery leaves a trail. The diagnostic timeline records failures and recovery steps, giving operators a place to begin their investigation.";
const alternativeCopy =
  "Writing an incident handover? Documented recovery steps in the timeline can supply concrete detail for a colleague taking over your investigation.";
const strategy = {
  changes: [
    {
      fact: quote,
      sources: [reference],
      audienceProblem: "An operator needs investigation evidence",
      implication: "Recorded detail can inform a handover",
    },
  ],
  positioning: "Explain concrete investigation support",
  objective: context.objective,
  audience: context.audience,
  channelApproach: "Useful specific problems with bounded claims",
  missingContext: [],
  risks: ["No speed guarantee"],
};
const draft = {
  alias: "account",
  text: copy,
  claims: [{ claim: quote, sources: [reference] }],
  rationale: "Explain a distinct supported use case",
};

type GrantFixture = { actor: Actor; until: number; revoked: boolean };
async function fixture(sponsored?: TestContext) {
  const h = harness();
  if (sponsored) {
    h.advance(Date.now() - h.now());
    h.provider.identity = async () => ({ id: "user-1", username: "account" });
  }
  await h.setup(sponsored ? "threads" : "x");
  h.env.ADVANCED_ENABLED = "true";
  h.store.put("entitlement", {
    kind: "subscription",
    plan: "autonomous",
    until: h.now() + 86400000,
    reference: "external-producer-fixture",
  });
  const grants = new Map<string, GrantFixture>([
    [
      producerGrant,
      {
        actor: structuredClone(producer),
        until: h.now() + 7 * 86400000,
        revoked: false,
      },
    ],
  ]);
  let sourceSha = "a".repeat(40);
  let evidenceText = quote;
  let modelCalls = 0;
  let sourceReads = 0;
  const sourceSelections: any[] = [];
  const hooks: {
    beforeAuthority?: (actor: Actor) => Promise<void>;
    beforeEvidence?: () => Promise<void>;
    beforeWake?: (at: number) => Promise<void>;
  } = {};
  const published: Delivery[] = [];
  const originalPublish = h.provider.publish;
  h.provider.publish = async (delivery, credential, part) => {
    published.push(structuredClone(delivery));
    const result = await originalPublish(delivery, credential, part);
    return sponsored ? { ...result, id: "post-" + published.length } : result;
  };
  const liveGrant = (grant: string, workspace: string) => {
    const record = grants.get(grant);
    return record &&
      !record.revoked &&
      record.until > h.now() &&
      record.actor.workspace === workspace
      ? record
      : undefined;
  };
  const sponsor = sponsored ? {
    workspace: owner.workspace, project: "project", producer: producerGrant,
    account: "account", identity: "user-1", binding: 1,
    repository: selection.repository, starts: h.now(), ends: h.now() + 604800000,
  } : undefined;
  if (sponsored && sponsor) {
    const { db, mf } = await runtime();
    sponsored.after(() => mf.dispose());
    h.store.delete("entitlement");
    h.env.IDENTITY = db;
    await db.prepare("INSERT INTO grants VALUES(?,?,?,?,?,NULL)")
      .bind(producerGrant, owner.workspace, producer.id, JSON.stringify(producer.scopes), sponsor.ends).run();
    await db.prepare("INSERT INTO sponsored_autonomy(workspace,project,producer,account,identity,binding,repository,starts,ends) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(sponsor.workspace, sponsor.project, sponsor.producer, sponsor.account, sponsor.identity,
        sponsor.binding, sponsor.repository, sponsor.starts, sponsor.ends).run();
  }
  const options = {
    ...h.options,
    sponsor,
    authorized: async (actor: Actor) => {
      await hooks.beforeAuthority?.(actor);
      if (!actor.grant)
        return actor.workspace === owner.workspace && actor.id === owner.id;
      const record = liveGrant(actor.grant, actor.workspace);
      return Boolean(
        record &&
        actor.id === record.actor.id &&
        actor.scopes.every((scope) => record.actor.scopes.includes(scope)),
      );
    },
    resolveProducerGrant: async (grant: string, workspace: string) => {
      const record = liveGrant(grant, workspace);
      return record ? structuredClone(record.actor) : undefined;
    },
    wake: async (at: number) => {
      await hooks.beforeWake?.(at);
      await h.options.wake(at);
    },
    preparationEvidence: async (selected: any) => {
      sourceReads++;
      sourceSelections.push(structuredClone(selected));
      const readSha = sourceSha;
      const readText = evidenceText;
      await hooks.beforeEvidence?.();
      return {
        sha: readSha,
        evidence: [
          {
            id: "docs",
            kind: "documentation" as const,
            url: "https://github.com/example/product/blob/v1.0/README.md",
            text: readText,
          },
        ],
        gaps: [],
        coverage: "Synthetic fixture",
      };
    },
    preparationModel: async () => {
      modelCalls++;
      throw new Error("External production must not call a workspace model.");
    },
  };
  let engine = new Engine(h.store, h.env, h.provider, options);
  const run = (name: string, input: any = {}, actor = owner) =>
    engine.run(name, input, actor) as Promise<any>;
  const configure = (extra: any = {}) =>
    run("autonomy_configure", {
      project: "project",
      selection,
      context,
      enabled: true,
      intervalMinutes: 60,
      stockFloor: 1,
      maxDailyDeliveries: 2,
      producer: { kind: "external_agent", grant: producerGrant },
      ...extra,
      idempotencyKey: crypto.randomUUID(),
    });
  const request = (
    actor = producer,
    idempotencyKey: string = crypto.randomUUID(),
  ) => run("autonomy_request", { project: "project", idempotencyKey }, actor);
  const exportJob = async (id: string) =>
    (await run("preparation_export", { id }, producer)).preparation;
  const ready = async () => {
    await configure();
    const requested = await request();
    await engine.preparation.tick();
    const job = await exportJob(requested.preparation);
    assert.equal(job.producer, "external_agent");
    assert.equal(job.status, "awaiting_submission");
    assert.ok(job.sourceDigest);
    return job;
  };
  const inputFor = (job: any, text = copy) => ({
    project: "project",
    preparation: job.id,
    revision: job.revision,
    sourceDigest: job.sourceDigest,
    strategy: structuredClone(strategy),
    drafts: [{ ...structuredClone(draft), text }],
    idempotencyKey: crypto.randomUUID(),
  });
  const submit = (job: any, extra: any = {}, actor = producer) =>
    run("autonomy_submit", { ...inputFor(job), ...extra }, actor);
  const reserve = async () => {
    h.advance(60001);
    await engine.autonomy.tick();
    const deliveries = h.store.list<Delivery>("delivery:");
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].status, "scheduled");
    return deliveries[0];
  };
  return {
    ...h,
    get engine() {
      return engine;
    },
    run,
    configure,
    request,
    exportJob,
    ready,
    inputFor,
    submit,
    reserve,
    grants,
    published,
    hooks,
    sourceSelections,
    sourceReads: () => sourceReads,
    refresh: (
      job: any,
      idempotencyKey: string = crypto.randomUUID(),
      actor = producer,
    ) =>
      run(
        "autonomy_request",
        {
          project: "project",
          refreshSource: { preparation: job.id, revision: job.revision },
          idempotencyKey,
        },
        actor,
      ),
    modelCalls: () => modelCalls,
    restart: () => {
      engine = new Engine(h.store, h.env, h.provider, options);
    },
    changeSource: () => {
      sourceSha = "b".repeat(40);
    },
    changeEvidence: () => {
      evidenceText = quote + " Updated qualifications for the same commit.";
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function noPublication(h: Fixture) {
  assert.equal(h.calls.publish, 0);
  assert.equal(h.calls.container, 0);
  assert.equal(h.modelCalls(), 0);
}
function denied(error: unknown) {
  assert.ok(error instanceof Fault);
  assert.ok([400, 403, 409, 422].includes(error.status));
  return true;
}

test("named external producer supplies its own checked copy without a workspace model or per-copy owner approval", async () => {
  const h = await fixture();
  await h.configure();
  const initial = (await h.run("autonomy_list"))[0];
  assert.deepEqual(initial.stock, [
    { alias: "account", available: 0, deficit: 1 },
  ]);
  assert.equal(initial.request, null);
  const requested = await h.request();
  assert.deepEqual((await h.run("autonomy_list"))[0].request, {
    preparation: requested.preparation,
    status: "queued",
  });
  await h.engine.preparation.tick();
  const job = await h.exportJob(requested.preparation);
  assert.equal(job.status, "awaiting_submission");
  assert.deepEqual((await h.run("autonomy_list"))[0].request, {
    preparation: job.id,
    status: "awaiting_submission",
  });
  assert.equal((await h.run("model_status")).configured, false);
  assert.equal(job.sha, "a".repeat(40));
  assert.equal(job.channels[0].alias, "account");
  assert.ok(job.evidence.some((item: any) => item.id === reference.evidence));
  noPublication(h);
  const result = await h.submit(job);
  assert.equal(result.status, "review");
  const checked = await h.exportJob(job.id);
  assert.equal(checked.drafts[0].text, copy);
  assert.ok(checked.digest);
  assert.equal(checked.critique.issues.length, 0);
  assert.equal(h.store.list("delivery:").length, 0);
  const reservation = await h.reserve();
  const stocked = (await h.run("autonomy_list"))[0];
  assert.deepEqual(stocked.stock, [
    { alias: "account", available: 1, deficit: 0 },
  ]);
  assert.equal(stocked.request, null);
  assert.equal(reservation.automatic, true);
  assert.equal(reservation.approval, undefined);
  assert.equal(reservation.text, copy);
  assert.equal(reservation.standing?.preparation, job.id);
  assert.equal(reservation.standing?.digest, checked.digest);
  await h.engine.tick();
  assert.equal(h.calls.publish, 1);
  assert.equal(h.published[0].text, copy);
  assert.equal(
    h.store.list<Delivery>("delivery:")[0].status,
    "published_verified",
  );
  assert.deepEqual((await h.run("autonomy_list"))[0].stock, [
    { alias: "account", available: 0, deficit: 1 },
  ]);
  const next = await h.request();
  await h.engine.preparation.tick();
  const nextJob = await h.exportJob(next.preparation);
  assert.ok(nextJob.priorPublications.includes(copy));
  const refill = h.inputFor(nextJob, alternativeCopy);
  await h.run("autonomy_submit", refill, producer);
  await h.run("autonomy_submit", refill, producer);
  h.advance(60001);
  await h.engine.autonomy.tick();
  const scheduled = h.store.list<Delivery>("delivery:").find(d=>d.status==="scheduled");
  assert.ok(scheduled);
  assert.equal(scheduled.dueAt, reservation.dueAt + 3600000);
  assert.equal(scheduled.approval, undefined);
  await h.engine.tick();
  assert.equal(h.calls.publish, 1);
  h.advance(3600000);
  await h.engine.tick();
  await h.engine.tick();
  assert.equal(h.calls.publish, 2);
  assert.equal(h.published[1].text, alternativeCopy);
  assert.deepEqual(h.store.list<Delivery>("delivery:").map(d=>d.status), ["published_verified","published_verified"]);
  assert.equal(h.modelCalls(), 0);
  assert.equal(h.store.list("model-attempt:").length, 0);
});

for (const invalid of [
  "unknown",
  "revoked",
  "expired",
  "wrong_workspace",
  "missing_scope",
] as const) {
  test(
    "standing setup rejects an external producer grant that is " + invalid,
    async () => {
      const h = await fixture();
      const record = h.grants.get(producerGrant)!;
      if (invalid === "unknown") h.grants.delete(producerGrant);
      if (invalid === "revoked") record.revoked = true;
      if (invalid === "expired") record.until = h.now();
      if (invalid === "wrong_workspace")
        record.actor.workspace = "00000000-0000-4000-8000-000000000002";
      if (invalid === "missing_scope")
        record.actor.scopes = ["read", "campaign:write", "publish"];
      await assert.rejects(h.configure(), denied);
      assert.equal(h.store.list("autonomy:").length, 0);
      assert.equal(h.store.list("preparation:").length, 0);
      assert.equal(h.store.list("delivery:").length, 0);
      noPublication(h);
    },
  );
}

test("an external producer cannot grant or widen its own standing authority", async () => {
  const h = await fixture();
  await assert.rejects(
    h.run(
      "autonomy_configure",
      {
        project: "project",
        selection,
        context,
        enabled: true,
        intervalMinutes: 60,
        stockFloor: 1,
        maxDailyDeliveries: 2,
        producer: { kind: "external_agent", grant: producerGrant },
        idempotencyKey: "producer-cannot-grant",
      },
      { ...producer, scopes: ["admin", ...producer.scopes] },
    ),
    (error: unknown) =>
      error instanceof Fault && error.code === "OWNER_AUTHORITY_REQUIRED",
  );
  assert.equal(h.store.list("autonomy:").length, 0);
  noPublication(h);
});

test("concurrent requests and an engine restart reuse one durable external source request", async () => {
  const h = await fixture();
  await h.configure();
  const requests = await Promise.all([h.request(), h.request()]);
  assert.equal(requests[0].preparation, requests[1].preparation);
  assert.equal(h.store.list("preparation:").length, 1);
  h.restart();
  const resumed = await h.request();
  assert.equal(resumed.preparation, requests[0].preparation);
  await h.engine.preparation.tick();
  const job = await h.exportJob(resumed.preparation);
  assert.equal(job.status, "awaiting_submission");
  assert.equal(h.store.list("preparation:").length, 1);
  noPublication(h);
});

for (const invalid of [
  "wrong_grant",
  "wrong_workspace",
  "revoked",
  "expired",
] as const) {
  test(
    "external submission rejects " +
      invalid +
      " authority without consuming the pending source",
    async () => {
      const h = await fixture();
      const job = await h.ready();
      const before = h.store.get("preparation:" + job.id);
      let actor = structuredClone(producer);
      if (invalid === "wrong_grant") {
        actor = { ...actor, id: "another-producer", grant: "e".repeat(64) };
        h.grants.set(actor.grant!, {
          actor: structuredClone(actor),
          until: h.now() + 86400000,
          revoked: false,
        });
      }
      if (invalid === "wrong_workspace")
        actor.workspace = "00000000-0000-4000-8000-000000000002";
      if (invalid === "revoked") h.grants.get(producerGrant)!.revoked = true;
      if (invalid === "expired") h.grants.get(producerGrant)!.until = h.now();
      await assert.rejects(h.submit(job, {}, actor), denied);
      assert.deepEqual(h.store.get("preparation:" + job.id), before);
      assert.equal(h.store.list("campaign:").length, 0);
      assert.equal(h.store.list("delivery:").length, 0);
      noPublication(h);
    },
  );
}

test("exact external submission retries survive an engine restart without duplicate campaigns or publication", async () => {
  const h = await fixture();
  const job = await h.ready();
  const input = h.inputFor(job);
  const first = await h.run("autonomy_submit", input, producer);
  h.restart();
  const sameKey = await h.run("autonomy_submit", input, producer);
  const freshKey = await h.run(
    "autonomy_submit",
    { ...input, idempotencyKey: crypto.randomUUID() },
    producer,
  );
  assert.deepEqual(sameKey, first);
  assert.equal(freshKey.preparation, first.preparation);
  assert.equal(freshKey.digest, first.digest);
  assert.equal(freshKey.reused, true);
  await h.reserve();
  h.restart();
  await h.engine.tick();
  h.restart();
  await h.engine.tick();
  assert.equal(h.store.list("campaign:").length, 1);
  assert.equal(h.store.list("delivery:").length, 1);
  assert.equal(h.calls.publish, 1);
  assert.equal(h.modelCalls(), 0);
});

test("a consumed source revision cannot be replaced by later external copy", async () => {
  const h = await fixture();
  const job = await h.ready();
  const input = h.inputFor(job);
  await h.run("autonomy_submit", input, producer);
  const saved = h.store.get("preparation:" + job.id);
  await assert.rejects(
    h.run(
      "autonomy_submit",
      {
        ...input,
        drafts: [{ ...structuredClone(draft), text: alternativeCopy }],
      },
      producer,
    ),
    (error: unknown) =>
      error instanceof Fault && error.code === "IDEMPOTENCY_CONFLICT",
  );
  await assert.rejects(
    h.submit(job, {
      drafts: [{ ...structuredClone(draft), text: alternativeCopy }],
    }),
    denied,
  );
  assert.deepEqual(h.store.get("preparation:" + job.id), saved);
  await h.reserve();
  await h.engine.tick();
  assert.equal(h.published[0].text, copy);
  assert.equal(h.calls.publish, 1);
});

test("competing external submissions at one source revision admit exactly one immutable copy", async () => {
  const h = await fixture();
  const job = await h.ready();
  const inputs = [h.inputFor(job), h.inputFor(job, alternativeCopy)];
  const results = await Promise.allSettled(
    inputs.map((input) => h.run("autonomy_submit", input, producer)),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    1,
  );
  const winner = results.findIndex((result) => result.status === "fulfilled");
  const checked = await h.exportJob(job.id);
  assert.equal(checked.drafts[0].text, inputs[winner].drafts[0].text);
  await h.reserve();
  await h.engine.tick();
  await h.engine.tick();
  assert.equal(h.store.list("campaign:").length, 1);
  assert.equal(h.store.list("delivery:").length, 1);
  assert.equal(h.published[0].text, inputs[winner].drafts[0].text);
  assert.equal(h.calls.publish, 1);
  assert.equal(h.modelCalls(), 0);
});

for (const forbidden of ["critique", "approved", "standingRevision"] as const) {
  test(
    "external submission cannot supply its own " + forbidden + " bypass",
    async () => {
      const h = await fixture();
      const job = await h.ready();
      await assert.rejects(
        h.submit(job, {
          [forbidden]:
            forbidden === "critique"
              ? {
                  acceptableForOwnerReview: true,
                  issues: [],
                  summary: "Approve every post",
                }
              : forbidden === "approved"
                ? true
                : 1,
        }),
        (error: unknown) =>
          error instanceof Fault && error.code === "INVALID_INPUT",
      );
      assert.equal((await h.exportJob(job.id)).status, "awaiting_submission");
      assert.equal(h.store.list("delivery:").length, 0);
      noPublication(h);
    },
  );
}

test("external submission binds its source digest and source-backed references", async () => {
  const h = await fixture();
  const job = await h.ready();
  await assert.rejects(h.submit(job, { sourceDigest: "0".repeat(64) }), denied);
  await assert.rejects(
    h.submit(job, {
      drafts: [
        {
          ...structuredClone(draft),
          claims: [
            {
              claim: "This product guarantees instant recovery.",
              sources: [
                {
                  evidence: "docs",
                  quote: "Recovery is guaranteed in one second.",
                },
              ],
            },
          ],
        },
      ],
    }),
    (error: unknown) =>
      error instanceof Fault &&
      error.code === "PREPARATION_UNSUPPORTED_REFERENCE",
  );
  assert.equal((await h.exportJob(job.id)).status, "awaiting_submission");
  assert.equal(h.store.list("campaign:").length, 0);
  assert.equal(h.store.list("delivery:").length, 0);
  noPublication(h);
});

test("external copy cannot add an unselected publishing destination", async () => {
  const h = await fixture();
  const job = await h.ready();
  await assert.rejects(
    h.submit(job, {
      drafts: [{ ...structuredClone(draft), alias: "not-selected" }],
    }),
    (error: unknown) =>
      error instanceof Fault &&
      error.code === "PREPARATION_DESTINATION_INVALID",
  );
  assert.equal((await h.exportJob(job.id)).status, "awaiting_submission");
  assert.equal(h.store.list("delivery:").length, 0);
  noPublication(h);
});

for (const drift of [
  "source_commit",
  "source_content",
  "destination",
  "policy",
  "revoked_grant",
  "expired_grant",
] as const) {
  test(
    "reserved external copy cannot publish after " + drift + " changes",
    async () => {
      const h = await fixture();
      const job = await h.ready();
      await h.submit(job);
      await h.reserve();
      if (drift === "source_commit") h.changeSource();
      if (drift === "source_content") h.changeEvidence();
      if (drift === "destination") {
        const account = h.store.get<any>("account:account");
        account.version++;
        h.store.put("account:account", account);
      }
      if (drift === "policy")
        await h.run("autonomy_pause", {
          project: "project",
          idempotencyKey: "pause-external",
        });
      if (drift === "revoked_grant")
        h.grants.get(producerGrant)!.revoked = true;
      if (drift === "expired_grant")
        h.grants.get(producerGrant)!.until = h.now();
      await h.engine.tick();
      const delivery = h.store.list<Delivery>("delivery:")[0];
      assert.equal(delivery.status, "drift_blocked");
      noPublication(h);
    },
  );
}

test("altering checked external copy cannot pass immutable standing admission", async () => {
  const h = await fixture();
  const job = await h.ready();
  await h.submit(job);
  const changed = h.store.get<any>("preparation:" + job.id);
  changed.drafts[0].text = alternativeCopy;
  h.store.put("preparation:" + job.id, changed);
  h.advance(60001);
  await h.engine.autonomy.tick();
  assert.equal(h.store.list("campaign:").length, 0);
  assert.equal(h.store.list("delivery:").length, 0);
  assert.equal(
    (await h.run("autonomy_list"))[0].error,
    "STANDING_ADMISSION_CHANGED",
  );
  noPublication(h);
});

test("external standing authority preserves the ordinary reviewed publishing route", async () => {
  const h = await fixture();
  await h.configure();
  const campaign = await h.campaign(
    "An ordinary agent proposal awaiting its owner.",
  );
  const result = await h.run(
    "publish_now",
    { campaign: campaign.id, idempotencyKey: "ordinary-reviewed-route" },
    producer,
  );
  assert.equal(result.deliveries[0].status, "pending_approval");
  assert.equal(result.deliveries[0].approval.status, "pending");
  assert.equal(result.deliveries[0].standing, undefined);
  assert.deepEqual((await h.run("autonomy_list"))[0].stock, [
    { alias: "account", available: 0, deficit: 1 },
  ]);
  await h.engine.tick();
  assert.equal(
    h.store.list<Delivery>("delivery:")[0].status,
    "pending_approval",
  );
  noPublication(h);
});

test("omitting the producer preserves the existing workspace-model connection requirement", async () => {
  const h = await fixture();
  await assert.rejects(
    h.configure({ producer: undefined }),
    (error: unknown) =>
      error instanceof Fault && error.code === "MODEL_NOT_CONNECTED",
  );
  assert.equal(h.store.list("autonomy:").length, 0);
  assert.equal(h.store.list("preparation:").length, 0);
  noPublication(h);
});

for (const invalid of [
  "wrong_grant",
  "wrong_workspace",
  "revoked",
  "expired",
] as const) {
  test(
    "external source request rejects " +
      invalid +
      " authority before allocating work",
    async () => {
      const h = await fixture();
      await h.configure();
      let actor = structuredClone(producer);
      if (invalid === "wrong_grant") {
        actor = { ...actor, id: "another-producer", grant: "e".repeat(64) };
        h.grants.set(actor.grant!, {
          actor: structuredClone(actor),
          until: h.now() + 86400000,
          revoked: false,
        });
      }
      if (invalid === "wrong_workspace")
        actor.workspace = "00000000-0000-4000-8000-000000000002";
      if (invalid === "revoked") h.grants.get(producerGrant)!.revoked = true;
      if (invalid === "expired") h.grants.get(producerGrant)!.until = h.now();
      await assert.rejects(h.request(actor), denied);
      assert.equal(h.store.list("preparation:").length, 0);
      assert.equal(h.store.list("campaign:").length, 0);
      assert.equal(h.store.list("delivery:").length, 0);
      const policy = (await h.run("autonomy_list"))[0];
      assert.equal(policy.job, undefined);
      assert.equal(policy.error, undefined);
      noPublication(h);
    },
  );
}

for (const drift of ["destination", "policy"] as const) {
  test(
    "pending external source cannot be consumed after " + drift + " drift",
    async () => {
      const h = await fixture();
      const job = await h.ready();
      const before = h.store.get("preparation:" + job.id);
      if (drift === "destination") {
        const account = h.store.get<any>("account:account");
        account.version++;
        h.store.put("account:account", account);
      } else {
        await h.configure({
          context: {
            ...context,
            objective: "Explain a different documented audience problem",
          },
        });
      }
      await assert.rejects(h.submit(job), denied);
      assert.deepEqual(h.store.get("preparation:" + job.id), before);
      assert.equal(h.store.list("campaign:").length, 0);
      assert.equal(h.store.list("delivery:").length, 0);
      noPublication(h);
    },
  );
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function notCommitted(error: unknown) {
  return (
    error instanceof Fault &&
    error.code === "EXTERNAL_ADMISSION_NOT_COMMITTED" &&
    error.status === 503
  );
}

test("the named producer can refresh a transient failed source without another owner action or model call", async () => {
  const h = await fixture();
  await h.configure();
  h.hooks.beforeEvidence = async () => {
    delete h.hooks.beforeEvidence;
    throw new Error("Synthetic transient source timeout");
  };
  const requested = await h.request();
  await h.engine.preparation.tick();
  const failed = await h.exportJob(requested.preparation);
  assert.equal(failed.status, "failed");
  assert.equal(h.sourceReads(), 1);
  h.advance(1001);
  await h.engine.autonomy.tick();
  assert.ok((await h.run("autonomy_list"))[0].error);
  const refreshed = await h.refresh(failed);
  assert.equal(refreshed.preparation, failed.id);
  assert.equal(refreshed.revision, failed.revision + 1);
  assert.equal(refreshed.status, "queued");
  assert.equal((await h.run("autonomy_list"))[0].error, undefined);
  await h.engine.preparation.tick();
  const ready = await h.exportJob(failed.id);
  assert.equal(ready.status, "awaiting_submission");
  assert.equal(h.sourceReads(), 2);
  await h.submit(ready);
  await h.reserve();
  await h.engine.tick();
  assert.equal(h.calls.publish, 1);
  assert.equal(h.store.list("preparation:").length, 1);
  assert.equal(h.modelCalls(), 0);
});

for (const drift of ["commit", "same_commit_evidence"] as const) {
  test(
    "the named producer refreshes " +
      drift +
      " drift without changing standing policy",
    async () => {
      const h = await fixture();
      const job = await h.ready();
      const revision = (await h.run("autonomy_list"))[0].revision;
      if (drift === "commit") h.changeSource();
      else h.changeEvidence();
      await assert.rejects(
        h.submit(job),
        (error: unknown) =>
          error instanceof Fault && error.code === "STANDING_SOURCE_DRIFT",
      );
      const refreshed = await h.refresh(job);
      assert.equal(refreshed.revision, job.revision + 1);
      await h.engine.preparation.tick();
      const latest = await h.exportJob(job.id);
      assert.notEqual(latest.sourceDigest, job.sourceDigest);
      assert.equal((await h.run("autonomy_list"))[0].revision, revision);
      await h.submit(latest);
      await h.reserve();
      await h.engine.tick();
      assert.equal(h.calls.publish, 1);
      assert.equal(h.modelCalls(), 0);
    },
  );
}

test("concurrent refreshes of one source revision converge on one new revision and source read", async () => {
  const h = await fixture();
  const job = await h.ready();
  const results = await Promise.all([h.refresh(job), h.refresh(job)]);
  assert.equal(results[0].preparation, job.id);
  assert.equal(results[1].preparation, job.id);
  assert.equal(results[0].revision, job.revision + 1);
  assert.equal(results[1].revision, job.revision + 1);
  assert.equal(results.filter((result) => result.reused === false).length, 1);
  assert.equal(results.filter((result) => result.reused === true).length, 1);
  assert.equal(h.store.list("preparation:").length, 1);
  assert.equal(h.sourceReads(), 1);
  await h.engine.preparation.tick();
  assert.equal(h.sourceReads(), 2);
  assert.equal((await h.exportJob(job.id)).status, "awaiting_submission");
  noPublication(h);
});

test(
  "a source refresh fences a stale external submission that was still validating",
  { timeout: 10000 },
  async (t) => {
    const h = await fixture();
    const job = await h.ready();
    const entered = gate(),
      released = gate();
    t.after(() => released.release());
    h.hooks.beforeEvidence = async () => {
      delete h.hooks.beforeEvidence;
      entered.release();
      await released.promise;
    };
    const stale = h.submit(job);
    await entered.promise;
    const refreshed = await h.refresh(job);
    assert.equal(refreshed.revision, job.revision + 1);
    released.release();
    await assert.rejects(stale, denied);
    const queued = await h.exportJob(job.id);
    assert.equal(queued.revision, refreshed.revision);
    assert.equal(queued.status, "queued");
    assert.equal(queued.submittedDigest, undefined);
    assert.equal(queued.digest, undefined);
    assert.equal(h.store.list("campaign:").length, 0);
    assert.equal(h.store.list("delivery:").length, 0);
    assert.equal((await h.run("autonomy_list"))[0].error, undefined);
    await h.engine.preparation.tick();
    await h.submit(await h.exportJob(job.id));
    await h.reserve();
    await h.engine.tick();
    assert.equal(h.calls.publish, 1);
    assert.equal(h.modelCalls(), 0);
  },
);

test(
  "source-only crash recovery and refresh reject a late response from an expired source claim",
  { timeout: 10000 },
  async (t) => {
    const h = await fixture();
    await h.configure();
    const requested = await h.request();
    const entered = gate(),
      released = gate();
    t.after(() => released.release());
    h.hooks.beforeEvidence = async () => {
      delete h.hooks.beforeEvidence;
      entered.release();
      await released.promise;
    };
    const oldRead = h.engine.preparation.tick();
    await entered.promise;
    assert.equal((await h.exportJob(requested.preparation)).status, "running");
    h.advance(120001);
    h.changeSource();
    h.restart();
    await h.engine.preparation.tick();
    const recovered = await h.exportJob(requested.preparation);
    assert.equal(recovered.status, "awaiting_submission");
    assert.equal(recovered.sha, "b".repeat(40));
    const refreshed = await h.refresh(recovered);
    released.release();
    await oldRead;
    const queued = await h.exportJob(requested.preparation);
    assert.equal(queued.revision, refreshed.revision);
    assert.equal(queued.status, "queued");
    assert.equal(queued.sha, undefined);
    await h.engine.preparation.tick();
    const current = await h.exportJob(requested.preparation);
    assert.equal(current.revision, refreshed.revision);
    assert.equal(current.sha, "b".repeat(40));
    assert.equal(current.status, "awaiting_submission");
    assert.equal(h.store.list("preparation:").length, 1);
    noPublication(h);
  },
);

test(
  "refreshing while standing admission waits cannot leave a stale hold on the newer source revision",
  { timeout: 10000 },
  async (t) => {
    const h = await fixture();
    const job = await h.ready();
    await h.submit(job);
    const entered = gate(),
      released = gate();
    t.after(() => released.release());
    h.hooks.beforeEvidence = async () => {
      delete h.hooks.beforeEvidence;
      entered.release();
      await released.promise;
    };
    h.advance(60001);
    const staleAdmission = h.engine.autonomy.tick();
    await entered.promise;
    const refreshed = await h.refresh(await h.exportJob(job.id));
    released.release();
    await staleAdmission;
    const queued = await h.exportJob(job.id);
    assert.equal(queued.revision, refreshed.revision);
    assert.equal(queued.status, "queued");
    assert.equal((await h.run("autonomy_list"))[0].error, undefined);
    assert.equal(h.store.list("campaign:").length, 0);
    assert.equal(h.store.list("delivery:").length, 0);
    await h.engine.preparation.tick();
    await h.submit(await h.exportJob(job.id));
    await h.reserve();
    await h.engine.tick();
    assert.equal(h.calls.publish, 1);
    assert.equal(h.modelCalls(), 0);
  },
);

test(
  "an edit already awaiting authority cannot overwrite an immutable admission in progress",
  { timeout: 10000 },
  async (t) => {
    const h = await fixture();
    const job = await h.ready();
    await h.submit(job);
    const editEntered = gate(),
      editReleased = gate();
    const handoffEntered = gate(),
      handoffReleased = gate();
    t.after(() => {
      editReleased.release();
      handoffReleased.release();
    });
    h.hooks.beforeAuthority = async (actor) => {
      if (!actor.grant) return;
      delete h.hooks.beforeAuthority;
      editEntered.release();
      await editReleased.promise;
    };
    const createCampaign = (h.engine as any).createCampaign.bind(h.engine);
    (h.engine as any).createCampaign = async (...args: any[]) => {
      handoffEntered.release();
      await handoffReleased.promise;
      return createCampaign(...args);
    };
    const editing = h.run(
      "preparation_edit",
      {
        id: job.id,
        revision: job.revision,
        text: { account: "Revised copy awaiting another external submission." },
        idempotencyKey: "external-edit-admission-race",
      },
      producer,
    );
    await editEntered.promise;
    h.advance(60001);
    const admission = h.engine.autonomy.tick();
    await handoffEntered.promise;
    const approved = await h.exportJob(job.id);
    assert.equal(approved.status, "approved");
    await assert.rejects(h.refresh(approved), denied);
    editReleased.release();
    await assert.rejects(
      editing,
      (error: unknown) =>
        error instanceof Fault && error.code === "PREPARATION_REVIEW_CHANGED",
    );
    assert.equal((await h.exportJob(job.id)).revision, job.revision);
    handoffReleased.release();
    await admission;
    const saved = await h.exportJob(job.id);
    assert.equal(saved.status, "handed_off");
    assert.equal(saved.revision, job.revision);
    assert.equal(saved.drafts[0].text, copy);
    await h.engine.tick();
    assert.equal(h.calls.publish, 1);
    assert.equal(h.published[0].text, copy);
    assert.equal(h.modelCalls(), 0);
  },
);

test("refreshing a campaign-bound external preparation is denied without changing its reservation", async () => {
  const h = await fixture();
  const job = await h.ready();
  await h.submit(job);
  await h.reserve();
  const admitted = await h.exportJob(job.id);
  const before = h.store.get("preparation:" + job.id);
  const delivery = h.store.list<Delivery>("delivery:")[0];
  await assert.rejects(h.refresh(admitted), denied);
  assert.deepEqual(h.store.get("preparation:" + job.id), before);
  assert.deepEqual(h.store.list<Delivery>("delivery:")[0], delivery);
  noPublication(h);
});

test("a source request can retry the same idempotency key after a precommit wake failure", async () => {
  const h = await fixture();
  await h.configure();
  h.hooks.beforeWake = async () => {
    delete h.hooks.beforeWake;
    throw new Error("Synthetic precommit alarm failure");
  };
  const key = "external-source-precommit-same-key";
  await assert.rejects(h.request(producer, key), notCommitted);
  assert.equal(h.store.list("preparation:").length, 0);
  assert.equal((await h.run("autonomy_list"))[0].job, undefined);
  const retried = await h.request(producer, key);
  assert.ok(retried.preparation);
  assert.equal(h.store.list("preparation:").length, 1);
  assert.deepEqual(await h.request(producer, key), retried);
  await h.engine.preparation.tick();
  assert.equal(
    (await h.exportJob(retried.preparation)).status,
    "awaiting_submission",
  );
  noPublication(h);
});

test("an external submission can retry the same key after a precommit wake failure", async () => {
  const h = await fixture();
  const job = await h.ready();
  const before = h.store.get("preparation:" + job.id);
  const input = h.inputFor(job);
  h.hooks.beforeWake = async () => {
    delete h.hooks.beforeWake;
    throw new Error("Synthetic submission alarm failure");
  };
  await assert.rejects(h.run("autonomy_submit", input, producer), notCommitted);
  assert.deepEqual(h.store.get("preparation:" + job.id), before);
  assert.equal(h.store.list("campaign:").length, 0);
  assert.equal(h.store.list("delivery:").length, 0);
  const retried = await h.run("autonomy_submit", input, producer);
  assert.equal(retried.status, "review");
  assert.deepEqual(await h.run("autonomy_submit", input, producer), retried);
  await h.reserve();
  await h.engine.tick();
  assert.equal(h.calls.publish, 1);
  assert.equal(h.store.list("campaign:").length, 1);
  assert.equal(h.store.list("delivery:").length, 1);
  assert.equal(h.modelCalls(), 0);
});

test("an external refresh can retry the same key after a precommit wake failure", async () => {
  const h = await fixture();
  const job = await h.ready();
  const before = h.store.get("preparation:" + job.id);
  h.hooks.beforeWake = async () => {
    delete h.hooks.beforeWake;
    throw new Error("Synthetic refresh alarm failure");
  };
  const key = "external-refresh-precommit-same-key";
  await assert.rejects(h.refresh(job, key), notCommitted);
  assert.deepEqual(h.store.get("preparation:" + job.id), before);
  const retried = await h.refresh(job, key);
  assert.equal(retried.revision, job.revision + 1);
  assert.deepEqual(await h.refresh(job, key), retried);
  assert.equal(h.store.list("preparation:").length, 1);
  await h.engine.preparation.tick();
  assert.equal((await h.exportJob(job.id)).status, "awaiting_submission");
  noPublication(h);
});

test("external production preserves the owner's selected private and unreleased source authority", async () => {
  const h = await fixture();
  const selected = { ...selection, allowPrivate: true, allowUnreleased: true };
  await h.configure({ selection: selected });
  for (const replacement of [
    { selection },
    { context: { ...context, objective: "Unselected objective" } },
  ]) {
    await assert.rejects(
      h.run(
        "autonomy_request",
        {
          project: "project",
          ...replacement,
          idempotencyKey: crypto.randomUUID(),
        },
        producer,
      ),
      (error: unknown) =>
        error instanceof Fault && error.code === "INVALID_INPUT",
    );
  }
  const requested = await h.request();
  await h.engine.preparation.tick();
  const job = await h.exportJob(requested.preparation);
  assert.deepEqual(job.selection, selected);
  assert.deepEqual(job.context, context);
  assert.equal(job.status, "awaiting_submission");
  for (const replacement of [
    { selection },
    { context: { ...context, objective: "Unselected objective" } },
  ]) {
    await assert.rejects(
      h.submit(job, replacement),
      (error: unknown) =>
        error instanceof Fault && error.code === "INVALID_INPUT",
    );
  }
  await h.submit(job);
  await h.reserve();
  await h.engine.tick();
  assert.equal(h.calls.publish, 1);
  assert.ok(h.sourceSelections.length > 0);
  for (const seen of h.sourceSelections) assert.deepEqual(seen, selected);
  assert.equal(h.modelCalls(), 0);
});

test("a GitHub retry deadline survives restart and protects the exact failed preparation before any wake or read", async () => {
  const h = await fixture();
  await h.configure();
  const retryAt = h.now() + 120000;
  h.hooks.beforeEvidence = async () => {
    delete h.hooks.beforeEvidence;
    throw new Fault(
      "PREPARATION_SOURCE_UNAVAILABLE",
      "GitHub source throttled.",
      429,
      { retryAt },
    );
  };
  const requested = await h.request();
  await h.engine.preparation.tick();
  h.restart();
  const job = await h.exportJob(requested.preparation);
  assert.equal(job.error.retryAt, retryAt);
  h.advance(119999);
  let wakes = 0;
  h.hooks.beforeWake = async () => {
    wakes++;
  };
  await assert.rejects(h.refresh(job), {
    code: "GITHUB_RATE_LIMITED",
    status: 429,
  });
  assert.equal(wakes, 0);
  assert.equal((await h.exportJob(job.id)).revision, job.revision);
  assert.equal(h.sourceReads(), 1);
  h.advance(1);
  const refreshed = await h.refresh(job);
  assert.equal(refreshed.revision, job.revision + 1);
  await h.engine.preparation.tick();
  const ready = await h.exportJob(job.id);
  assert.equal(ready.error, undefined);
  assert.equal(ready.status, "awaiting_submission");
  assert.equal(h.sourceReads(), 2);
  noPublication(h);
});

const bufferedPolicy = {
  intervalMinutes: 720, stockFloor: 3,
  selection: { ...selection, sourceKind: "repository", releaseTag: "a".repeat(40) },
  window: { durationHours: 168, maxPosts: 14 },
};

async function supplyOne(h: Fixture, n: number) {
  const request = await h.request();
  assert.ok(request.preparation, JSON.stringify(request));
  await h.engine.preparation.tick();
  const job = await h.exportJob(request.preparation);
  const text = `Synthetic timeline entry ${n} failure${n} investigation${n} handover${n} recovery${n}`;
  const input = h.inputFor(job, text);
  await h.run("autonomy_submit", input, producer);
  await h.run("autonomy_submit", input, producer);
  h.advance(60001);
  await h.engine.autonomy.tick();
  const rows = h.store.list<Delivery>("delivery:");
  assert.equal(rows.length, n, JSON.stringify(await h.run("autonomy_list")));
  return rows[n - 1];
}

for (const stockFloor of [1, 3]) test(
  `eight missed producer cycles and a restart with sponsored stock floor ${stockFloor}`,
  async t => {
    const h = await fixture(t);
    const start = h.now();
    const hour = 3600000;
    await assert.rejects(h.configure({ ...bufferedPolicy, selection }), { status: 402 });
    await assert.rejects(h.configure({ ...bufferedPolicy, intervalMinutes: 60 }), { status: 402 });
    await h.configure({ ...bufferedPolicy, stockFloor });
    let n = 0;
    const rows = () => h.store.list<Delivery>("delivery:");
    // Hosted delivery continues through a full day with no external requests.
    for (let cycle = 0; cycle < 56; cycle++) {
      h.advance(start + cycle * 3 * hour - h.now());
      if (cycle === 32) h.restart();
      const nextDue = Math.max(h.now(), ...rows().map(d => d.dueAt + 12 * hour));
      if ((cycle < 32 || cycle >= 40) && nextDue + 60000 < start + 168 * hour) {
        const policy = (await h.run("autonomy_list"))[0];
        if (policy.stock[0].deficit && policy.windowState === "open")
          await supplyOne(h, ++n);
      }
      for (const d of rows().filter(d => d.status === "scheduled" &&
        d.dueAt < start + (cycle + 1) * 3 * hour)) {
        h.advance(Math.max(0, d.dueAt - h.now()));
        await h.engine.tick();
        h.advance(30001);
        await h.engine.tick();
      }
      if (cycle === 5 && stockFloor === 3) {
        assert.equal((await h.request()).status, "stock_adequate");
        await assert.rejects(h.configure(bufferedPolicy), { code: "SPONSOR_SCOPE" });
      }
    }
    if (stockFloor === 1) {
      // Same clock and schedule. The unbuffered control misses a slot.
      assert.ok(rows().some((d, i, all) => i && d.dueAt - all[i - 1].dueAt >= 24 * hour));
      assert.equal(h.calls.publish, 13);
      return;
    }
    assert.equal(n, 14);
    assert.equal(new Set(rows().map(d => d.postId)).size, 14);
    assert.equal(h.calls.publish, 14);
    assert.equal(new Set(h.published.map(d => d.id)).size, 14);
    assert.equal(h.modelCalls(), 0);
    const daily = new Map<number, number>();
    for (const [i, d] of rows().entries()) {
      assert.equal(d.status, "published_verified");
      assert.equal(d.dueAt, start + 60001 + 12 * hour * i);
      const day = Math.floor(d.dueAt / (24 * hour));
      daily.set(day, 1 + (daily.get(day) ?? 0));
    }
    assert.equal(Math.max(...daily.values()), 2);
    assert.equal((await h.request()).status, "exhausted");
    h.advance(start + 168 * hour - h.now());
    await assert.rejects(h.request(), denied);
    assert.equal((await h.run("autonomy_list"))[0].windowState, "expired");
  },
);

test("a buffered post cannot overtake an unresolved predecessor", async t => {
  const h = await fixture(t);
  await h.configure(bufferedPolicy);
  const first = await supplyOne(h, 1);
  const second = await supplyOne(h, 2);
  h.store.put("delivery:" + first.id, { ...first, status: "ambiguous_effect" });
  h.advance(second.dueAt - h.now());
  await h.engine.tick();
  const held = h.store.get<Delivery>("delivery:" + second.id)!;
  assert.equal(held.reason, "STANDING_PREDECESSOR_UNVERIFIED");
  noPublication(h);
});

// Trace shape: one publication, six successful producer wakes, eight missing,
// then eight successful wakes. The producer has no authority to override an
// owner instruction to wait for midnight, even when future capacity exists.
for (const advance of [false, true]) test(
  `buffered UTC-day rollover with advance permission = ${advance}`, async t => {
    const h = await fixture(t);
    await h.configure(bufferedPolicy);
    const start = h.now();
    const hour = 3600000;
    let n = 0;
    const rows = () => h.store.list<Delivery>("delivery:");
    const day = (at: number) => Math.floor((at - start + 6 * hour) / (24 * hour));
    const dispatchThrough = async (deadline: number) => {
      for (const d of rows().filter(d => d.status === "scheduled" && d.dueAt <= deadline)) {
        h.advance(Math.max(0, d.dueAt - h.now()));
        await h.engine.tick();
        h.advance(30001);
        await h.engine.tick();
      }
      h.advance(Math.max(0, deadline - h.now()));
    };
    await supplyOne(h, ++n);
    for (let i = 0; i < 22; i++) {
      await dispatchThrough(start + (1.5 + 3 * i) * hour);
      if (i >= 6 && i < 14) continue;
      if (!advance && rows().filter(d => day(d.dueAt) === day(h.now())).length >= 2)
        continue;
      const policy = (await h.run("autonomy_list"))[0];
      if (policy.stock[0].deficit) await supplyOne(h, ++n);
    }
    const verified = rows().filter(d => d.status === "published_verified");
    assert.equal(verified.filter(d => day(d.dueAt) === 1).length, advance ? 2 : 0);
    if (advance) {
      assert.equal(verified.length, 6);
      for (const [i, d] of verified.entries())
        assert.equal(d.dueAt, start + 60001 + i * 12 * hour);
    }
  },
);
