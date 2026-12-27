import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { builtWorkerScriptPath } from "./runtime-fixture.ts";

// Isolated workerd subclass. No inspection endpoint is bundled into the service.
test("idle paid subscriptions retain a billing alarm without delaying earlier work", async () => {
  const source = `
    import { Workspace } from "./worker.js";
    export class Probe extends Workspace {
      services(...args) {
        const services = super.services(...args);
        // Inject a D1 outage only when the alarm is about to reschedule.
        services.engine.tick = async () => {};
        services.engine.preparation.tick = async () => {
          if (this.store.get("workspace")==="fault")
            await this.env.IDENTITY.prepare("ALTER TABLE workspace_executors RENAME TO offline_executors").run();
        };
        return services;
      }
      async fetch(request) {
        const scenario = new URL(request.url).pathname.slice(1);
        const now = Date.now();
        this.store.put("workspace",scenario);
        if (scenario === "deleting") this.store.put("lifecycle:deleting",true);
        this.store.put("billing:attempt",{mode:"subscription",status:scenario==="pending"?"pending":"paid",session:"cs_fixture"});
        this.store.put("entitlement",{kind:"subscription",plan:scenario==="professional"?scenario:"autonomous",reference:"sub_fixture",revoked:scenario==="revoked",until:now+(scenario==="expired"?-1:86400000)});
        if (scenario==="early") await this.ctx.storage.setAlarm(now+15000);
        if (scenario==="retry") this.store.put("billing:next",now+45000);
        const {engine,oauth}=this.services(scenario);
        if (scenario==="fault") {
          try { await this.alarm(); }
          catch (error) { if (!String(error).includes("workspace_executors")) throw error; }
        } else if (scenario==="dormant") {
          const result = await super.fetch(new Request("https://workspace.internal/billing/wake",{
            method:"POST",body:JSON.stringify({workspace:scenario})
          }));
          if (!result.ok) return result;
        } else await this.schedule(engine,oauth);
        const alarm=await this.ctx.storage.getAlarm();
        await this.ctx.storage.deleteAlarm();
        return Response.json(alarm===null?null:alarm-now);
      }
    }
    export default {fetch(r,env){return env.PROBE.get(env.PROBE.idFromName(r.url)).fetch(r)}};
  `;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [
        { type: "ESModule", path: "probe.js", contents: source },
        {
          type: "ESModule",
          path: "worker.js",
          contents: readFileSync(builtWorkerScriptPath(), "utf8"),
        },
      ],
      compatibilityDate: "2026-09-09",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { PROBE: { className: "Probe", useSQLite: true } },
      d1Databases: { IDENTITY: "billing-alarm" },
      outboundService: async () => {
        throw Error("Unexpected network access");
      },
    }),
  );
  try {
    const db = await mf.getD1Database("IDENTITY");
    await db
      .prepare(
        "CREATE TABLE workspace_executors(workspace TEXT PRIMARY KEY,executor_mode,active_installation_id,authority_generation,lease_expires_at,updated_at,reason)",
      )
      .run();
    await db
      .prepare(
        "CREATE TABLE runtime_transitions(workspace,generation,installation_id,purpose,source_installation_id,review_sha256)",
      )
      .run();
    for (const sql of [
      "CREATE TABLE workspace_controls(workspace TEXT PRIMARY KEY,publishing_quarantined,reason,quarantined_at,updated_at)",
      "CREATE TABLE workspace_recovery_plans(workspace,state)",
      "CREATE TABLE workspace_deletions(workspace)",
    ]) await db.prepare(sql).run();
    const delay = async (scenario: string) => {
      const response = await mf.dispatchFetch(
        "https://fixture.invalid/" + scenario,
      );
      assert.equal(response.status, 200);
      return await response.json();
    };
    for (const scenario of ["professional", "autonomous"]) {
      const ms = await delay(scenario);
      assert.ok(
        typeof ms === "number" && ms > 0 && ms <= 3600000,
        scenario + " alarm delay " + ms,
      );
    }
    assert.equal(await delay("early"), 15000);
    assert.equal(await delay("retry"), 45000);
    for (const scenario of ["deleting", "pending", "expired", "revoked"])
      assert.equal(await delay(scenario), null, scenario);
    for (const scenario of ["dormant", "fault"]) {
      const ms = await delay(scenario);
      assert.ok(typeof ms === "number" && ms > 0 && ms <= 62000, scenario+" wake "+ms);
    }
  } finally {
    await mf.dispose();
  }
});
