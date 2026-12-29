import assert from "node:assert/strict";
import test from "node:test";
import { approvedPublicLaunch } from "../src/billing-mode.ts";
import { resolveOwnerPrincipal } from "../src/auth.ts";
import type { Env } from "../src/types.ts";
import { readFileSync } from "node:fs";
import { runtime } from "./runtime-fixture.ts";

const config = {
  DEPLOY_ENV: "production", PUBLIC_ORIGIN: "https://app.poststeward.com",
  RELEASE_SHA: "a".repeat(40), PUBLIC_LAUNCH_RELEASE: "a".repeat(40),
  COMMERCIAL_CONTROLS: "enforced", SIGNUP_MODE: "public",
  PUBLIC_WORKSPACE_LIMIT: "unlimited", PUBLIC_SIGNUPS_PER_HOUR: "unlimited",
  OIDC_ISSUER: "https://accounts.google.com",
  STRIPE_PRICE_ID: "price_A", PROFESSIONAL_PRICE_ID: "price_P",
  PROFESSIONAL_PRICE_AMOUNT_PENCE: "1200", ADVANCED_PRICE_AMOUNT_PENCE: "2900",
  ADVANCED_ENABLED: "true", ADVANCED_ROLLOUT_MODE: "global",
  STRIPE_SANDBOX_ENABLED: "false", MPP_ENABLED: "false",
  STRIPE_SECRET_KEY: ["rk","live","fixture"].join("_"),
  STRIPE_WEBHOOK_SECRET: ["whsec","fixture"].join("_"),
} as Env;

test("public launch needs the approved release and both exact live prices", () => {
  assert.equal(approvedPublicLaunch(config), true);
  assert.equal(approvedPublicLaunch({...config,PUBLIC_WORKSPACE_LIMIT:"100",PUBLIC_SIGNUPS_PER_HOUR:"10"}),false);
  for (const [key,value] of Object.entries({
    DEPLOY_ENV:"staging", PUBLIC_ORIGIN:"https://other.invalid", RELEASE_SHA:"b".repeat(40),
    PUBLIC_LAUNCH_RELEASE:undefined, COMMERCIAL_CONTROLS:"off", SIGNUP_MODE:"restricted",
    PUBLIC_WORKSPACE_LIMIT:"101", PUBLIC_SIGNUPS_PER_HOUR:"11", OIDC_ISSUER:"https://other.invalid",
    STRIPE_PRICE_ID:"", PROFESSIONAL_PRICE_ID:"price_A", PROFESSIONAL_PRICE_AMOUNT_PENCE:"500",
    ADVANCED_PRICE_AMOUNT_PENCE:"1200", ADVANCED_ENABLED:"false", ADVANCED_ROLLOUT_MODE:"disabled",
    STRIPE_SANDBOX_ENABLED:"true", MPP_ENABLED:"true", STRIPE_SECRET_KEY:"rk_test_fixture",
    STRIPE_WEBHOOK_SECRET:"", X_ALLOWANCE_PRICE_ID:"price_X",
  })) assert.equal(approvedPublicLaunch({...config,[key]:value}),false,key);
});

test("D1 admits more than 100 owners within an hour and preserves existing access on hold", async t => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const env = {...config, IDENTITY:db} as Env;
  const now = Date.now();
  const denied = {...env,PUBLIC_LAUNCH_RELEASE:""};
  await assert.rejects(resolveOwnerPrincipal(denied,"owner",now),{code:"PUBLIC_ADMISSION_ON_HOLD"});
  const original = await resolveOwnerPrincipal(env,"owner",now);
  await db.prepare("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100) INSERT INTO workspace_admissions(workspace,created_at,admission_mode) SELECT 'old-'||i,?,'public' FROM n").bind(now).run();
  const attempts = await Promise.allSettled(Array.from({length:12},(_,i)=>resolveOwnerPrincipal(env,"customer-"+i,now)));
  assert.equal(attempts.filter(x=>x.status==="fulfilled").length,12);
  assert.equal(await db.prepare("SELECT count(*) n FROM principals").first("n"),13);
  assert.deepEqual(await resolveOwnerPrincipal(denied,"owner",now),original);
  const repeated = await Promise.all(Array.from({length:5},()=>resolveOwnerPrincipal(env,"same",now,"ps_receipts_20261229")));
  assert.equal(new Set(repeated.map(x=>x.workspace)).size,1);
  await resolveOwnerPrincipal(env,"owner",now,"ps_receipts_20261229");
  assert.deepEqual((await db.prepare("SELECT workspace FROM workspace_campaigns").all()).results,[{workspace:repeated[0].workspace}]);
  assert.equal(await db.prepare("SELECT count(*) n FROM workspace_admissions WHERE admission_mode='public'").first("n"),114);
  assert.deepEqual(await resolveOwnerPrincipal(env,"owner",now+7200000),original);
});

test("the public Worker renders both GBP prices and keeps the restricted offer separate", async t => {
  const { mf, reconfigure } = await runtime(undefined, config as unknown as Record<string,string>, 10,
    path => readFileSync(path.startsWith("/terms") ? "public/terms.html" : "public/index.html", "utf8"));
  t.after(() => mf.dispose());
  async function page(path: string) {
    const response = await mf.dispatchFetch(config.PUBLIC_ORIGIN+path,{headers:{accept:"text/html"}});
    assert.equal(response.status,200);
    return response.text();
  }
  const home = await page("/");
  assert.match(home,/Professional \u00b7 \u00a312 per month/);
  assert.match(home,/Autonomous \u00b7 \u00a329 per month/);
  assert.doesNotMatch(home,/Registration is restricted|UNDER REVIEW|Proposed limits/);
  assert.match(await page("/terms"), /Professional costs \u00a312 and Autonomous costs \u00a329/);
  await reconfigure({SIGNUP_MODE:"restricted"});
  assert.match(await page("/"),/Registration is restricted/);
});

import { createHmac } from "node:crypto";
import { stripeWebhook } from "../src/billing.ts";

test("shared live merchant ignores other products and reconciles only PostSteward workspaces", async t => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const workspace = crypto.randomUUID();
  await db.prepare("INSERT INTO principals(subject,workspace,created_at) VALUES(?,?,1)").bind("owner",workspace).run();
  await db.prepare("INSERT INTO stripe_customers(customer,workspace) VALUES(?,?)").bind("cus_here",workspace).run();
  const calls:string[] = [];
  const env = {...config,IDENTITY:db,WORKSPACES:{
    idFromName:(id:string)=>id, get:(id:string)=>({fetch:async()=>{calls.push(id);return new Response("ok");}})
  }} as unknown as Env;
  async function deliver(id:string,type:string,object:unknown) {
    const now = Math.floor(Date.now()/1000);
    const body = JSON.stringify({id,type,livemode:true,data:{object}});
    const signature = createHmac("sha256",config.STRIPE_WEBHOOK_SECRET!).update(now+"."+body).digest("hex");
    const result = await stripeWebhook(new Request("https://app.poststeward.com/webhooks/stripe",{
      method:"POST",body,headers:{"stripe-signature":"t="+now+",v1="+signature}
    }),env);
    return await result.json() as {matched?:boolean, duplicate?:boolean};
  }
  const checkout={object:"checkout.session",client_reference_id:workspace,metadata:{workspace,quote:"q"}};
  const tag={...checkout.metadata,application:"poststeward"};
  const completed="checkout.session.completed";
  assert.equal((await deliver("evt_other",completed,checkout)).matched,false);
  assert.equal((await deliver("evt_order",completed,{...checkout,metadata:{...tag,usage_order:"other"}})).matched,false);
  assert.equal((await deliver("evt_unbound",completed,{...checkout,metadata:tag,client_reference_id:"other"})).matched,false);
  assert.equal((await deliver("evt_foreign","invoice.paid",{object:"invoice",customer:"cus_other",metadata:{workspace}})).matched,false);
  assert.equal((await deliver("evt_unpaid","charge.refunded",{object:"charge",id:"ch_other",customer:"cus_other"})).matched,false);
  assert.equal(await db.prepare("SELECT count(*) n FROM payment_blocks").first("n"),0);
  assert.equal(await db.prepare("SELECT count(*) n FROM stripe_events").first("n"),0);
  assert.equal(calls.length,0);
  await deliver("evt_ours",completed,{...checkout,metadata:tag});
  assert.equal((await deliver("evt_ours",completed,{...checkout,metadata:tag})).duplicate,true);
  await deliver("evt_renew","invoice.paid",{object:"invoice",customer:"cus_here"});
  await deliver("evt_refund","charge.refunded",{object:"charge",id:"ch_here",customer:"cus_here"});
  assert.deepEqual(calls,[workspace,workspace,workspace]);
  assert.equal(await db.prepare("SELECT charge FROM payment_blocks").first("charge"),"ch_here");
});
