import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { Fault } from "../src/common.ts";
import {
  EffectLedgerProviders,
  effectSummary,
  setWorkspaceQuarantine,
} from "../src/effects.ts";
import {
  armRecoveryPlan,
  assertRecoveryCanResume,
  prepareRecoveryPlan,
  rearmRecoveryPlanForUndo,
  reconcileRecoveryPlan,
  recoveryStatus,
  requireRecoveryPlan,
} from "../src/recovery.ts";
import { SocialProviders, type Credential, type ProviderAPI } from "../src/providers.ts";
import type { Delivery } from "../src/types.ts";
import { runtime } from "./runtime-fixture.ts";

const credential: Credential = { accessToken: "test-token-only" };
function delivery(id = "delivery-1", fingerprint = "f".repeat(64)): Delivery {
  return {
    id,
    fingerprint,
    campaign: "campaign",
    project: "project",
    account: "account",
    provider: "x",
    identity: { id: "owner-1", username: "owner" },
    binding: 1,
    text: "Exact approved copy.",
    digest: "d".repeat(64),
    dueAt: Date.now(),
    timezone: "UTC",
    status: "executing",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    actor: { workspace: "workspace-a", id: "owner", scopes: ["admin"] },
    automatic: false,
    phase: "publish",
    claimId: "claim-1",
  };
}
function provider(overrides: Partial<ProviderAPI> = {}): ProviderAPI {
  return {
    identity: async () => ({ id: "owner-1", username: "owner" }),
    createContainer: async () => "container-1",
    containerStatus: async () => "FINISHED",
    publish: async () => ({ id: "post-1", url: "https://x.com/i/web/status/post-1" }),
    verify: async () => ({ verified: true }),
    metrics: async () => ({ availability: "available" }),
    ...overrides,
  };
}

test("D1 publication fence survives replay and returns existing creation evidence without a second provider write", async () => {
  const { mf, db } = await runtime();
  try {
    let writes = 0;
    const wrapped = new EffectLedgerProviders(
      provider({
        publish: async () => {
          writes++;
          return { id: "post-1", url: "https://x.com/i/web/status/post-1" };
        },
      }),
      db,
      "workspace-a",
    );
    const d = delivery();
    assert.equal((await wrapped.publish(d, credential)).id, "post-1");
    assert.equal((await wrapped.publish(d, credential)).id, "post-1");
    assert.equal(writes, 1);
    const summary = await effectSummary(db, "workspace-a");
    assert.equal(summary.created, 1);
    d.postId = "post-1";
    await wrapped.verify(d, credential);
    assert.equal((await effectSummary(db, "workspace-a")).verified, 1);
  } finally {
    await mf.dispose();
  }
});

test("uncertain provider writes and Threads container writes remain fenced across retries", async () => {
  const { mf, db } = await runtime();
  try {
    let publishWrites = 0;
    const uncertain = new EffectLedgerProviders(
      provider({
        publish: async () => {
          publishWrites++;
          throw new Fault("AMBIGUOUS_PROVIDER_WRITE", "unknown", 502);
        },
      }),
      db,
      "workspace-a",
    );
    const d = delivery("delivery-uncertain", "a".repeat(64));
    await assert.rejects(uncertain.publish(d, credential), { code: "AMBIGUOUS_PROVIDER_WRITE" });
    await assert.rejects(uncertain.publish(d, credential), { code: "AMBIGUOUS_PROVIDER_WRITE" });
    assert.equal(publishWrites, 1);
    assert.equal((await effectSummary(db, "workspace-a")).uncertain, 1);

    let containers = 0;
    const threads = new EffectLedgerProviders(
      provider({
        createContainer: async () => {
          containers++;
          return "container-stable";
        },
      }),
      db,
      "workspace-b",
    );
    const td = { ...delivery("threads-delivery", "b".repeat(64)), provider: "threads" as const };
    assert.equal(await threads.createContainer(td, credential), "container-stable");
    assert.equal(await threads.createContainer(td, credential), "container-stable");
    assert.equal(containers, 1);
    assert.equal((await effectSummary(db, "workspace-b")).containerCreated, 1);
  } finally {
    await mf.dispose();
  }
});

test("provider HTTP 429 after a write is uncertain and cannot release either durable fence", async () => {
  const { mf, db } = await runtime();
  try {
    let publications = 0;
    let containers = 0;
    const wrapped = new EffectLedgerProviders(
      provider({
        publish: async () => {
          publications++;
          throw new Fault("PROVIDER_HTTP_429", "rate-limited after request", 502);
        },
        createContainer: async () => {
          containers++;
          throw new Fault("PROVIDER_HTTP_429", "rate-limited after request", 502);
        },
      }),
      db,
      "workspace-a",
    );
    const post = delivery("delivery-rate-limit", "e".repeat(64));
    await assert.rejects(wrapped.publish(post, credential), { code: "PROVIDER_HTTP_429" });
    assert.equal((await effectSummary(db, "workspace-a")).uncertain, 1);
    // Simulate process replacement: a new provider adapter sees only D1,
    // not the previous adapter's in-memory call state.
    const restarted = new EffectLedgerProviders(
      provider({
        publish: async () => {
          publications++;
          return { id: "must-not-publish-after-429" };
        },
        createContainer: async () => {
          containers++;
          return "must-not-create-container-after-429";
        },
      }),
      db,
      "workspace-a",
    );
    await assert.rejects(restarted.publish(post, credential), { code: "AMBIGUOUS_PROVIDER_WRITE" });
    assert.equal(publications, 1, "a 429 must remain fenced after adapter replacement");

    const thread = { ...delivery("container-rate-limit", "f".repeat(64)), provider: "threads" as const };
    await assert.rejects(wrapped.createContainer(thread, credential), { code: "PROVIDER_HTTP_429" });
    assert.equal((await effectSummary(db, "workspace-a")).containerUncertain, 1);
    await assert.rejects(restarted.createContainer(thread, credential), { code: "AMBIGUOUS_PROVIDER_WRITE" });
    assert.equal(containers, 1, "a 429 must fence Threads containers after adapter replacement");
  } finally {
    await mf.dispose();
  }
});

test("sponsorship refusal before fetch leaves no uncertain effect or reusable publication", async t => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  let requests = 0;
  const api = new SocialProviders(async () => {
    requests++;
    return Response.json({ id: "must-not-be-used" });
  }, "202608", async (_url, method) => {
    assert.equal(method, "POST");
    throw new Fault(refusal, "Funding rejected before dispatch", 403);
  });
  const guarded = new EffectLedgerProviders(api, db, "workspace-a");
  const seed = new EffectLedgerProviders(provider(), db, "workspace-a");
  const thread = { ...delivery(), provider: "threads" as const };
  let refusal = "SPONSOR_SCOPE";
  await assert.rejects(guarded.createContainer(thread, credential), { code: refusal });
  assert.equal((await effectSummary(db, "workspace-a")).containerUncertain, 0);
  thread.containerId = await seed.createContainer(thread, credential);
  refusal = "SPONSOR_LIMIT";
  await assert.rejects(guarded.publish(thread, credential), { code: refusal });
  const summary = await effectSummary(db, "workspace-a");
  assert.equal(summary.intent, 0);
  assert.equal(summary.uncertain, 0);
  assert.equal(summary.containerCreated, 1);
  assert.equal(requests, 0);
});

test("known no-effect rejection removes only the provisional fence so a later reviewed retry can proceed", async () => {
  const { mf, db } = await runtime();
  try {
    let writes = 0;
    const wrapped = new EffectLedgerProviders(
      provider({
        publish: async () => {
          writes++;
          if (writes === 1) throw new Fault("PROVIDER_HTTP_422", "rejected", 502);
          return { id: "post-after-correction" };
        },
      }),
      db,
      "workspace-a",
    );
    const d = delivery("delivery-retry", "c".repeat(64));
    await assert.rejects(wrapped.publish(d, credential), { code: "PROVIDER_HTTP_422" });
    assert.equal((await effectSummary(db, "workspace-a")).intent, 0);
    assert.equal((await wrapped.publish(d, credential)).id, "post-after-correction");
    assert.equal(writes, 2);
  } finally {
    await mf.dispose();
  }
});

test("recovery quarantine blocks external writes before the provider and reports no secret material", async () => {
  const { mf, db } = await runtime();
  try {
    let writes = 0;
    const wrapped = new EffectLedgerProviders(
      provider({
        publish: async () => {
          writes++;
          return { id: "should-not-exist" };
        },
      }),
      db,
      "workspace-a",
    );
    await setWorkspaceQuarantine(db, "workspace-a", true, "incident recovery");
    await assert.rejects(wrapped.publish(delivery(), credential), { code: "RECOVERY_QUARANTINED" });
    assert.equal(writes, 0);
    const status = await recoveryStatus(db, "workspace-a");
    assert.equal(status.control.quarantined, true);
    assert.doesNotMatch(JSON.stringify(status), /test-token-only|bookmark/);
  } finally {
    await mf.dispose();
  }
});

test("recovery plans are owner-bound, digest-bound, externally durable and support reconcile plus exact undo re-arm", async () => {
  const { mf, db } = await runtime();
  try {
    const now = Date.UTC(2026, 8, 9, 20);
    await setWorkspaceQuarantine(db, "workspace-a", true, "restore exact state", now);
    const prepared: any = await prepareRecoveryPlan(
      db,
      {
        workspace: "workspace-a",
        actor: "owner",
        targetTime: now - 3600000,
        targetBookmark: "0000007b-target-bookmark-0001",
        preRestoreBookmark: "0000007c-current-bookmark-0001",
        reason: "restore exact state",
      },
      now,
    );
    assert.equal(prepared.state, "prepared");
    const plan = await requireRecoveryPlan(
      db,
      {
        id: prepared.id,
        digest: prepared.digest,
        workspace: "workspace-a",
        actor: "owner",
        states: ["prepared"],
      },
      now,
    );
    await assert.rejects(
      requireRecoveryPlan(
        db,
        {
          id: prepared.id,
          digest: prepared.digest,
          workspace: "workspace-a",
          actor: "other-owner",
          states: ["prepared"],
        },
        now,
      ),
      { code: "RECOVERY_PLAN_CHANGED" },
    );
    await armRecoveryPlan(db, plan, "0000007d-undo-bookmark-000001", now + 1);
    let armed = await requireRecoveryPlan(
      db,
      {
        id: prepared.id,
        digest: prepared.digest,
        workspace: "workspace-a",
        actor: "owner",
        states: ["armed"],
      },
      now + 2,
    );
    await reconcileRecoveryPlan(db, armed, now + 3);
    let status = await recoveryStatus(db, "workspace-a");
    assert.equal(status.plan?.state, "reconciled");
    assert.equal(status.plan?.undoAvailable, true);
    assert.doesNotMatch(JSON.stringify(status), /target-bookmark|undo-bookmark|current-bookmark/);
    const reconciled = await requireRecoveryPlan(
      db,
      {
        id: prepared.id,
        digest: prepared.digest,
        workspace: "workspace-a",
        actor: "owner",
        states: ["reconciled"],
      },
      now + 4,
    );
    await rearmRecoveryPlanForUndo(db, reconciled, "0000007e-redo-bookmark-000001", now + 5);
    status = await recoveryStatus(db, "workspace-a");
    assert.equal(status.plan?.state, "armed");
    assert.equal(status.plan?.digest, prepared.digest);
    armed = await requireRecoveryPlan(
      db,
      {
        id: prepared.id,
        digest: prepared.digest,
        workspace: "workspace-a",
        actor: "owner",
        states: ["armed"],
      },
      now + 6,
    );
    assert.equal(armed.undo_bookmark, "0000007e-redo-bookmark-000001");
  } finally {
    await mf.dispose();
  }
});

test("fresh publication intents block recovery until their bounded write window settles", async () => {
  const { mf, db } = await runtime();
  try {
    const now = Date.UTC(2026, 8, 9, 22, 0, 0);
    await db
      .prepare(
        "INSERT INTO external_effects(workspace,fingerprint,delivery_id,provider,text_digest,status,created_at,updated_at) VALUES (?,?,?,?,?,'intent',?,?)",
      )
      .bind("workspace-a", "x".repeat(64), "delivery", "x", "d".repeat(64), now, now)
      .run();
    await assert.rejects(assertRecoveryCanResume(db, "workspace-a", now), {
      code: "RECOVERY_EFFECTS_IN_FLIGHT",
    });
    const settled = await assertRecoveryCanResume(db, "workspace-a", now + 120001);
    assert.equal(settled.intent, 0);
    assert.equal(settled.uncertain, 1);
  } finally {
    await mf.dispose();
  }
});

test("ambiguous publication evidence stays individually fenced without wedging unrelated recovery", async () => {
  const { mf, db } = await runtime();
  try {
    const now = Date.UTC(2026, 8, 9, 22, 0, 0);
    await db
      .prepare(
        "INSERT INTO external_effects(workspace,fingerprint,delivery_id,provider,text_digest,status,created_at,updated_at) VALUES (?,?,?,?,?,'uncertain',?,?)",
      )
      .bind("workspace-a", "u".repeat(64), "delivery", "x", "d".repeat(64), now, now)
      .run();
    const counts = await assertRecoveryCanResume(db, "workspace-a", now);
    assert.equal(counts.uncertain, 1);
    assert.equal(counts.intent, 0);
  } finally {
    await mf.dispose();
  }
});


test("an expired prepared recovery cannot execute but remains explicitly cancellable", async () => {
  const { mf, db } = await runtime();
  try {
    const now = Date.UTC(2026, 8, 9, 22, 0, 0);
    const prepared: any = await prepareRecoveryPlan(
      db,
      {
        workspace: "workspace-expired",
        actor: "owner",
        targetTime: now - 60000,
        targetBookmark: "0000007b-target-bookmark-expired",
        preRestoreBookmark: "0000007c-current-bookmark-expired",
        reason: "test expired cancellation",
      },
      now,
    );
    await assert.rejects(
      requireRecoveryPlan(
        db,
        {
          id: prepared.id,
          digest: prepared.digest,
          workspace: "workspace-expired",
          actor: "owner",
          states: ["prepared"],
        },
        now + 600001,
      ),
      { code: "RECOVERY_PLAN_EXPIRED" },
    );
    const cancellable = await requireRecoveryPlan(
      db,
      {
        id: prepared.id,
        digest: prepared.digest,
        workspace: "workspace-expired",
        actor: "owner",
        states: ["prepared"],
        allowExpiredPrepared: true,
      },
      now + 600001,
    );
    assert.equal(cancellable.id, prepared.id);
  } finally {
    await mf.dispose();
  }
});

test("quarantine and external-effect intent acquisition are atomic in D1", async () => {
  const { mf, db } = await runtime();
  try {
    let publications = 0;
    let containers = 0;
    const wrapped = new EffectLedgerProviders(
      provider({
        publish: async () => { publications++; return { id: "forbidden" }; },
        createContainer: async () => { containers++; return "forbidden-container"; },
      }),
      db,
      "workspace-atomic",
    );
    await setWorkspaceQuarantine(db, "workspace-atomic", true, "atomic acquisition test");
    await assert.rejects(wrapped.publish(delivery("pub-atomic", "q".repeat(64)), credential), { code: "RECOVERY_QUARANTINED" });
    const threads = { ...delivery("container-atomic", "r".repeat(64)), provider: "threads" as const };
    await assert.rejects(wrapped.createContainer(threads, credential), { code: "RECOVERY_QUARANTINED" });
    assert.equal(publications, 0);
    assert.equal(containers, 0);
    const postRows = await db.prepare("SELECT count(*) AS n FROM external_effects WHERE workspace=?").bind("workspace-atomic").first<{ n: number }>();
    const containerRows = await db.prepare("SELECT count(*) AS n FROM external_containers WHERE workspace=?").bind("workspace-atomic").first<{ n: number }>();
    assert.equal(Number(postRows?.n || 0), 0);
    assert.equal(Number(containerRows?.n || 0), 0);
  } finally {
    await mf.dispose();
  }
});

test("D1 ties Threads creation to the frozen destination and retains the first verified time",async()=>{
  const {mf,db}=await runtime();
  try {
    let writes=0;
    const ledger=new EffectLedgerProviders(provider({publish:async()=>({id:"p"+(++writes)})}),db,"workspace-a");
    const post={...delivery(),provider:"threads" as const};
    post.containerId=await ledger.createContainer(post,credential);
    for(const change of [{containerId:"foreign"},{binding:2},{account:"other"},{text:"substituted"}]){
      await assert.rejects(ledger.publish({...post,...change},credential),{code:"EXTERNAL_CONTAINER_MISMATCH"});
    }
    assert.equal(writes,0);
    post.postId=(await ledger.publish(post,credential)).id;
    for(const change of [{text:"wrong"},{digest:"wrong"},{postId:"foreign"},{provider:"x" as const},{id:"wrong"},{binding:3}]){
      await assert.rejects(ledger.verify({...post,...change},credential),{code:"EXTERNAL_EFFECT_FENCE_MISMATCH"});
    }
    assert.equal((await effectSummary(db,"workspace-a")).verified,0);
    await ledger.verify(post,credential);
    const first=async()=>db.prepare("SELECT first_verified_at FROM external_effects").first("first_verified_at");
    const at=await first();
    assert.equal(typeof at,"number");
    await ledger.verify(post,credential);
    assert.equal(await first(),at);
    assert.equal(writes,1);
  }finally{await mf.dispose();}
});

test("D1 cannot release a newer quarantine on a delayed cancellation or failed preparation",async()=>{
  const {releaseRecoveryGate}=await import("../src/recovery.ts");
  const {mf,db}=await runtime();
  try{
    const a=await setWorkspaceQuarantine(db,"ws",true,"first");
    const b=await setWorkspaceQuarantine(db,"ws",true,"second");
    await assert.rejects(releaseRecoveryGate(db,"ws",a.nonce,"stale"),{code:"RECOVERY_PLAN_CHANGED"});
    assert.equal((await recoveryStatus(db,"ws")).control.quarantined,true);
    await releaseRecoveryGate(db,"ws",b.nonce,"current");
    assert.equal((await recoveryStatus(db,"ws")).control.quarantined,false);
    await db.prepare("INSERT INTO workspace_deletions VALUES('ws','completed',1,1,1)").run();
    let calls=0;
    const ledger=new EffectLedgerProviders(provider({publish:async()=>({id:String(++calls)})}),db,"ws");
    await assert.rejects(ledger.publish(delivery(),credential),{code:"RECOVERY_QUARANTINED"});
    assert.equal(calls,0);
  }finally{await mf.dispose();}
});

test("each frozen part has a distinct D1 fence and exact readback across a replay",async()=>{
  const {effectPart}=await import("../src/engine.ts");
  const {mf,db}=await runtime();
  try{
    let writes=0;
    const ledger=new EffectLedgerProviders(provider({publish:async()=>({id:"p"+(++writes)})}),db,"workspace-a");
    const d=delivery();
    const publication={type:"thread" as const,text:"one two",digest:"digest",publicationDigest:"publication",
      parts:["one","two"].map((text,index)=>({text,index,digest:"part-"+index}))};
    for(let pass=0;pass<2;pass++) for(const index of [0,1]){
      const part=await effectPart(d,publication,index);
      part.postId=(await ledger.publish(part,credential,{text:part.text})).id;
      assert.equal(part.postId,"p"+(index+1));
      assert.equal((await ledger.verify(part,credential)).verified,true);
    }
    assert.equal(writes,2);
    assert.equal((await effectSummary(db,"workspace-a")).verified,2);
  }finally{await mf.dispose();}
});

test("a late read cannot erase verified D1 evidence or replace its permalink", async (t) => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const release = new Promise<void>((resolve) => { finish = resolve; });
  let reads = 0;
  const ledger = new EffectLedgerProviders(provider({
    verify: async () => {
      if (++reads === 1) {
        start();
        await release;
        return { verified: false, url: "https://x.com/stale" };
      }
      return { verified: true, url: "https://x.com/verified" };
    },
  }), db, "workspace-a");
  const d = delivery();
  d.postId = (await ledger.publish(d, credential)).id;
  const read = () => db.prepare(
    "SELECT status, url, reason, first_verified_at, updated_at FROM external_effects WHERE workspace=? AND fingerprint=?",
  ).bind("workspace-a", d.fingerprint).first();
  const initial = ledger.verify(d, credential);
  await started;
  await ledger.verify(d, credential);
  const recovered = await read();
  assert.equal(recovered?.status, "verified");
  assert.equal(recovered?.url, "https://x.com/verified");
  finish();
  assert.equal((await initial).verified, false);
  assert.deepEqual(await read(), recovered);
  assert.equal(reads, 2);
});

test("commercial activation needs exact paid, scoped, verified evidence at the original fence", async () => {
  const { mf, db } = await runtime();
  try {
    const workspace = "workspace-a",
      now = Date.now(),
      release = "a".repeat(40);
    const run = (sql: string, ...values: (string | number)[]) =>
      db
        .prepare(sql)
        .bind(...values)
        .run();
    await run(
      "INSERT INTO service_periods VALUES('invoice',?,'sub','customer','professional',?,?,NULL,?)",
      workspace,
      now - 10000,
      now + 100000,
      now,
    );
    await run("INSERT INTO service_charges VALUES('charge','invoice')");
    await run(
      "INSERT INTO workspace_admissions VALUES(?,?,'public')",
      workspace,
      now,
    );
    await run("INSERT INTO principals VALUES('owner',?,?)", workspace, now);
    await run(
      "INSERT INTO grants VALUES('key',?,'agent',?, ?,NULL)",
      workspace,
      JSON.stringify(["publish"]),
      now + 100000,
    );
    await run("INSERT INTO workspace_campaigns VALUES(?, 'ps_receipts_20261229')",workspace);
    const report = async () => {
      const rows = await db
        .prepare(readFileSync("scripts/commercial-activation.sql", "utf8"))
        .all<any>();
      return rows.results.find((row) => row.plan === "professional");
    };
    const ledger = new EffectLedgerProviders(
      provider(),
      db,
      workspace,
      () => now - 60000, // Simulate Worker clock skew outside the active D1 period.
      { release },
    );
    let seq = 0;
    const request = () => {
      const d = delivery(String(++seq), seq.toString(16).padStart(64, "0"));
      d.actor = {
        workspace,
        id: "agent",
        grant: "key",
        scopes: ["publish"],
        deliveryScope: "publish",
      };
      return d;
    };
    const deliver = async (d: Delivery, via = ledger) => {
      d.postId = (await via.publish(d, credential)).id;
      await via.verify(d, credential);
    };
    const owner = request();
    owner.actor = {
      workspace,
      id: "owner",
      scopes: ["admin"],
      deliveryScope: "publish",
    };
    await deliver(owner);
    await deliver(
      request(),
      new EffectLedgerProviders(provider(), db, workspace, Date.now, {
        release,
        sponsored: true,
      }),
    );
    assert.equal((await report()).owner_verified, 1);
    assert.equal((await report()).campaign_signups_all_plans, 1);
    assert.equal((await report()).campaign_paid, 1);
    assert.equal((await report()).campaign_first_verified, 1);
    assert.equal((await report()).campaign_agent_verified, 0);
    assert.equal((await report()).unknown_verified, 0);
    for (const patch of [
      { id: "other" },
      { grant: "other" },
      { workspace: "other" },
      { deliveryScope: undefined },
      { scopes: ["schedule"] as const, deliveryScope: "schedule" as const },
    ]) {
      const d = request();
      Object.assign(d.actor, patch);
      await deliver(d);
    }
    await run("UPDATE grants SET expires_at=?", now - 1);
    await deliver(request());
    await run("UPDATE grants SET expires_at=?", now + 100000);
    assert.equal((await report()).agent_verified, 0);
    assert.equal((await report()).unknown_verified, 1);
    const d = request();
    d.postId = (await ledger.publish(d, credential)).id;
    assert.equal((await report()).awaiting_readback, 1);
    assert.equal((await report()).agent_verified, 0);
    await run("UPDATE grants SET revoked_at=?", Date.now());
    await deliver(request());
    assert.equal((await report()).agent_verified, 0);
    await ledger.publish({ ...d, actor: owner.actor }, credential);
    await ledger.verify(d, credential);
    assert.equal((await report()).public_agent_verified, 1);
    assert.equal((await report()).campaign_first_verified, 1);
    assert.equal((await report()).campaign_agent_verified, 1);
    assert.equal((await report()).standing_producer_verified, 0);
    await run(
      "UPDATE service_periods SET ends=(SELECT published_at FROM external_effects WHERE delivery_id=?)",
      d.id,
    );
    assert.equal((await report()).agent_verified, 0);
    await run("UPDATE service_periods SET ends=?", now + 100000);
    await run("INSERT INTO payment_blocks VALUES('charge',?)", Date.now());
    assert.equal((await report()).paid_workspaces, 0);
    assert.equal((await report()).campaign_signups_all_plans, 1);
    assert.equal((await report()).campaign_first_verified, 0);
    await run("DELETE FROM principals WHERE workspace=?", workspace);
    assert.equal((await report()).campaign_signups_all_plans, 0);
    assert.equal((await report()).agent_verified, 0);
  } finally {
    await mf.dispose();
  }
});
