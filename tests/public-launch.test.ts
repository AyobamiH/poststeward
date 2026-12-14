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
  PUBLIC_WORKSPACE_LIMIT: "100", PUBLIC_SIGNUPS_PER_HOUR: "10",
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

test("D1 bounds new production admissions and preserves the original owner on hold", async t => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const env = {...config, IDENTITY:db} as Env;
  const now = Date.now();
  const denied = {...env,PUBLIC_LAUNCH_RELEASE:""};
  await assert.rejects(resolveOwnerPrincipal(denied,"owner",now),{code:"PUBLIC_ADMISSION_ON_HOLD"});
  const original = await resolveOwnerPrincipal(env,"owner",now);
  const attempts = await Promise.allSettled(Array.from({length:12},(_,i)=>resolveOwnerPrincipal(env,"customer-"+i,now)));
  assert.equal(attempts.filter(x=>x.status==="fulfilled").length,9);
  assert.equal(await db.prepare("SELECT count(*) n FROM principals").first("n"),10);
  assert.deepEqual(await resolveOwnerPrincipal(denied,"owner",now),original);
  await db.prepare("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<90) INSERT INTO workspace_admissions(workspace,created_at,admission_mode) SELECT 'old-'||i,1,'public' FROM n").run();
  await assert.rejects(resolveOwnerPrincipal(env,"overflow",now+7200000), {code:"PUBLIC_WORKSPACE_LIMIT_REACHED"});
  assert.equal(await db.prepare("SELECT count(*) n FROM workspace_admissions").first("n"),100);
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
