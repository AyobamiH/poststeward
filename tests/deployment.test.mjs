import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildConfiguration,
  deploymentSecrets,
  validateConfiguration,
  verifySandboxPrice,
  verifyProductionPrice,
} from "../scripts/deployment-config.mjs";
const base = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const environment = {
  DEPLOY_ENV: "staging",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  D1_ID: "11111111-1111-4111-8111-111111111111",
  GITHUB_SHA: "b".repeat(40),
  WORKERS_SUBDOMAIN: "example-account",
  OIDC_ISSUER: "https://identity.example",
  OIDC_CLIENT_ID: "poststeward-staging",
};
test("next-root cutover is explicit, staging-only and requires a distinct canonical root", () => {
  const secrets = {
    ...environment,
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "test-owner-secret",
    ALLOWED_OWNER_EMAILS: "owner@example.com",
  };
  assert.equal(
    buildConfiguration(base, environment).vars.ENCRYPTION_ROOT_WRITE,
    "legacy",
  );
  assert.throws(
    () => deploymentSecrets({ ...secrets, ENCRYPTION_ROOT_WRITE: "next" }),
    /Next-root/,
  );
  assert.throws(
    () =>
      deploymentSecrets({
        ...secrets,
        ENCRYPTION_KEY_NEXT: secrets.ENCRYPTION_KEY,
      }),
    /distinct/,
  );
  assert.throws(
    () => deploymentSecrets({ ...secrets, ENCRYPTION_KEY_NEXT: "invalid" }),
    /32-byte/,
  );
  const next = Buffer.alloc(32, 23).toString("base64");
  assert.equal(
    deploymentSecrets({
      ...secrets,
      ENCRYPTION_KEY_NEXT: next,
      ENCRYPTION_ROOT_WRITE: "next",
    }).ENCRYPTION_KEY_NEXT,
    next,
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        DEPLOY_ENV: "production",
        ENCRYPTION_ROOT_WRITE: "next",
      }),
    /staging/,
  );
});
test("deployment environments have separate Worker names, D1 names, origins and rate namespaces", () => {
  const staging = buildConfiguration(base, environment);
  const production = buildConfiguration(base, {
    ...environment,
    DEPLOY_ENV: "production",
    D1_ID: "22222222-2222-4222-8222-222222222222",
  });
  for (const pick of [
    (c) => c.name,
    (c) => c.d1_databases[0].database_id,
    (c) => c.d1_databases[0].database_name,
    (c) => c.vars.PUBLIC_ORIGIN,
    (c) => c.ratelimits[0].namespace_id,
  ])
    assert.notEqual(pick(staging), pick(production));
  assert.equal(staging.preview_urls, false);
  assert.equal(staging.vars.ADVANCED_ENABLED, "false");
  assert.equal(staging.vars.SIGNUP_MODE, "restricted");
  assert.equal(staging.vars.GITHUB_APP_CLIENT_ID, "");
  assert.equal(staging.vars.GITHUB_APP_SLUG, "");
  assert.equal(staging.vars.X_OAUTH_CLIENT_ID, "");
  assert.equal(staging.vars.THREADS_OAUTH_CLIENT_ID, "");
  assert.equal(staging.vars.LINKEDIN_OAUTH_CLIENT_ID, "");
  assert.equal(staging.vars.LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID, "");
  assert.equal(staging.vars.LINKEDIN_MEMBER_READBACK, "false");
  assert.equal(base.name, "poststeward");
});
test("deployment rejects hostile and ambiguous configuration before touching Cloudflare", () => {
  for (const APP_ORIGIN of [
    "https://user:secret@example.com",
    "http://example.com",
    "https://example.com/path",
    "https://example.com/",
    "https://example.com?secret=value",
    "https://127.0.0.1",
    "https://localhost",
    "https://other.example-account.workers.dev",
    "https://configure.invalid",
  ])
    assert.throws(() =>
      buildConfiguration(base, { ...environment, APP_ORIGIN }),
    );
  assert.throws(() =>
    buildConfiguration(base, { ...environment, DEPLOY_ENV: "preview" }),
  );
  assert.throws(() =>
    buildConfiguration(base, {
      ...environment,
      D1_ID: "00000000-0000-0000-0000-000000000000",
    }),
  );
  assert.throws(() =>
    buildConfiguration(base, { ...environment, GITHUB_SHA: "main" }),
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        GITHUB_APP_CLIENT_ID: "client-only",
      }),
    /configured together/,
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        GITHUB_APP_SLUG: "slug-only",
      }),
    /configured together/,
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        X_OAUTH_CLIENT_ID: "invalid client id",
      }),
    /X_OAUTH_CLIENT_ID/,
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        LINKEDIN_MEMBER_READBACK: "true",
      }),
    /LinkedIn member readback/,
  );
  const unsafe = buildConfiguration(base, environment);
  unsafe.vars.MPP_ENABLED = "true";
  assert.throws(() => validateConfiguration(unsafe), /Purchases/);
});
test("public admission is production-only, custom-domain-only and rejects mixed limits", () => {
  const publicProduction = buildConfiguration(base, {
    ...environment,
    DEPLOY_ENV: "production",
    D1_ID: "22222222-2222-4222-8222-222222222222",
    APP_ORIGIN: "https://app.poststeward.com",
    SIGNUP_MODE: "public",
    PUBLIC_WORKSPACE_LIMIT: "100",
    PUBLIC_SIGNUPS_PER_HOUR: "10",
  });
  assert.equal(publicProduction.vars.SIGNUP_MODE, "public");
  assert.equal(publicProduction.vars.PUBLIC_WORKSPACE_LIMIT, "100");
  assert.equal(publicProduction.vars.PUBLIC_SIGNUPS_PER_HOUR, "10");
  assert.equal(publicProduction.workers_dev, false);
  const open = {
    ...environment, DEPLOY_ENV: "production", D1_ID: "22222222-2222-4222-8222-222222222222",
    APP_ORIGIN: "https://app.poststeward.com", SIGNUP_MODE: "public",
    PUBLIC_WORKSPACE_LIMIT: "unlimited", PUBLIC_SIGNUPS_PER_HOUR: "unlimited",
  };
  const uncapped = buildConfiguration(base,open);
  assert.equal(uncapped.vars.PUBLIC_WORKSPACE_LIMIT, "unlimited");
  assert.equal(uncapped.vars.PUBLIC_SIGNUPS_PER_HOUR, "unlimited");
  assert.throws(()=>buildConfiguration(base,{...open,PUBLIC_SIGNUPS_PER_HOUR:"10"}),/unlimited/);
  assert.throws(()=>buildConfiguration(base,{...open,PUBLIC_WORKSPACE_LIMIT:"100"}),/unlimited/);

  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        SIGNUP_MODE: "public",
        PUBLIC_WORKSPACE_LIMIT: "100",
        PUBLIC_SIGNUPS_PER_HOUR: "10",
      }),
    /Public signup is allowed only/,
  );
  assert.throws(
    () =>
      buildConfiguration(base, {
        ...environment,
        DEPLOY_ENV: "production",
        D1_ID: "22222222-2222-4222-8222-222222222222",
        APP_ORIGIN: "https://app.poststeward.com",
        SIGNUP_MODE: "public",
        PUBLIC_WORKSPACE_LIMIT: "101",
        PUBLIC_SIGNUPS_PER_HOUR: "10",
      }),
    /first-100/,
  );
});

test("custom domains disable workers.dev and only route the exact chosen hostname", () => {
  const config = buildConfiguration(base, {
    ...environment,
    APP_ORIGIN: "https://publish.example.com",
  });
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.routes, [
    { pattern: "publish.example.com", custom_domain: true },
  ]);
});
test("deployment validates mandatory secret material and never includes the Cloudflare token", () => {
  const input = {
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "test-secret-not-real",
    ALLOWED_OWNER_EMAILS: "owner@example.com",
    CLOUDFLARE_API_TOKEN: "deployment-only",
  };
  assert.deepEqual(Object.keys(deploymentSecrets(input)).sort(), [
    "ALLOWED_OWNER_EMAILS",
    "ENCRYPTION_KEY",
    "OIDC_CLIENT_SECRET",
  ]);
  assert.throws(
    () => deploymentSecrets({ ...input, ENCRYPTION_KEY: "not-a-key" }),
    /32-byte/,
  );
  assert.throws(
    () => deploymentSecrets({ ...input, ALLOWED_OWNER_EMAILS: "" }),
    /invited/,
  );
});
test("GitHub App source credentials are optional, all-or-nothing and secret-minimised", () => {
  const mandatory = {
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "test-secret-not-real",
    ALLOWED_OWNER_EMAILS: "owner@example.com",
  };
  const configuredEnvironment = {
    ...environment,
    GITHUB_APP_CLIENT_ID: "Iv1.test-client",
    GITHUB_APP_SLUG: "poststeward-test",
  };
  const config = buildConfiguration(base, configuredEnvironment);
  assert.equal(config.vars.GITHUB_APP_CLIENT_ID, "Iv1.test-client");
  assert.equal(config.vars.GITHUB_APP_SLUG, "poststeward-test");
  assert.ok(!("GITHUB_APP_CLIENT_SECRET" in config.vars));
  const secrets = deploymentSecrets({
    ...mandatory,
    ...configuredEnvironment,
    GITHUB_APP_CLIENT_SECRET: "github-client-secret",
  });
  assert.deepEqual(Object.keys(secrets).sort(), [
    "ALLOWED_OWNER_EMAILS",
    "ENCRYPTION_KEY",
    "GITHUB_APP_CLIENT_SECRET",
    "OIDC_CLIENT_SECRET",
  ]);
  assert.throws(
    () =>
      deploymentSecrets({
        ...mandatory,
        GITHUB_APP_CLIENT_ID: "Iv1.test-client",
        GITHUB_APP_SLUG: "poststeward-test",
      }),
    /configured together/,
  );
  assert.throws(
    () =>
      deploymentSecrets({
        ...mandatory,
        GITHUB_APP_CLIENT_SECRET: "orphan-github-secret",
      }),
    /configured together/,
  );
});
test("provider application secrets are optional but fail closed unless paired with their client ID", () => {
  const mandatory = {
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "test-secret-not-real",
    ALLOWED_OWNER_EMAILS: "owner@example.com",
  };
  const configured = deploymentSecrets({
    ...mandatory,
    X_OAUTH_CLIENT_ID: "x-client",
    X_OAUTH_CLIENT_SECRET: "x-client-secret",
    THREADS_OAUTH_CLIENT_ID: "threads-client",
    THREADS_OAUTH_CLIENT_SECRET: "threads-client-secret",
    LINKEDIN_OAUTH_CLIENT_ID: "linkedin-client",
    LINKEDIN_OAUTH_CLIENT_SECRET: "linkedin-client-secret",
    LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID: "linkedin-organization-client",
    LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET:
      "linkedin-organization-client-secret",
    LINKEDIN_MEMBER_READBACK: "true",
  });
  assert.deepEqual(Object.keys(configured).sort(), [
    "ALLOWED_OWNER_EMAILS",
    "ENCRYPTION_KEY",
    "LINKEDIN_OAUTH_CLIENT_SECRET",
    "LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET",
    "OIDC_CLIENT_SECRET",
    "THREADS_OAUTH_CLIENT_SECRET",
    "X_OAUTH_CLIENT_SECRET",
  ]);
  assert.throws(
    () => deploymentSecrets({ ...mandatory, X_OAUTH_CLIENT_ID: "x-client" }),
    /configured as a pair/,
  );
  assert.throws(
    () =>
      deploymentSecrets({
        ...mandatory,
        X_OAUTH_CLIENT_SECRET: "orphan-secret",
      }),
    /configured as a pair/,
  );
  assert.throws(
    () =>
      deploymentSecrets({
        ...mandatory,
        LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID: "linkedin-organization-client",
      }),
    /configured as a pair/,
  );
  assert.throws(
    () => deploymentSecrets({ ...mandatory, LINKEDIN_MEMBER_READBACK: "true" }),
    /LinkedIn member readback/,
  );
});

test("sandbox deployment is explicit, staging-only, and keeps paid automation disabled", () => {
  const sandbox = {
    ...environment,
    STRIPE_SANDBOX_ENABLED: "true",
    STRIPE_SANDBOX_PRICE_ID: "price_sandbox",
  };
  const c = buildConfiguration(base, sandbox);
  assert.equal(c.vars.STRIPE_SANDBOX_ENABLED, "true");
  assert.equal(c.vars.STRIPE_PRICE_ID, "price_sandbox");
  assert.equal(c.vars.ADVANCED_ENABLED, "false");
  assert.equal(c.vars.MPP_ENABLED, "false");
  assert.throws(
    () => buildConfiguration(base, { ...sandbox, DEPLOY_ENV: "production" }),
    /GBP|sandbox/,
  );
  assert.throws(
    () => buildConfiguration(base, { ...sandbox, STRIPE_SANDBOX_PRICE_ID: "" }),
    /sandbox/,
  );
});
test("sandbox preflight rejects live keys before network and rejects live or wrong-price objects", async () => {
  const env = {
    ...environment,
    STRIPE_SANDBOX_ENABLED: "true",
    STRIPE_SANDBOX_PRICE_ID: "price_sandbox",
    STRIPE_SANDBOX_SECRET_KEY: "sk_test_placeholder",
    STRIPE_SANDBOX_WEBHOOK_SECRET: "whsec_placeholder",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "test-secret-not-real",
    ALLOWED_OWNER_EMAILS: "owner@example.com",
  };
  let calls = 0;
  let price = {
    id: "price_sandbox",
    livemode: false,
    active: true,
    currency: "usd",
    unit_amount: 500,
    recurring: { interval: "month", interval_count: 1 },
  };
  const send = async (url, init) => {
    calls++;
    assert.equal(url, "https://api.stripe.com/v1/prices/price_sandbox");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer sk_test_placeholder");
    return Response.json(price);
  };
  await assert.rejects(
    verifySandboxPrice(
      { ...env, STRIPE_SANDBOX_SECRET_KEY: "sk_live_placeholder" },
      send,
    ),
    /test-only/,
  );
  assert.equal(calls, 0);
  assert.deepEqual(await verifySandboxPrice(env, send), {
    enabled: true,
    priceVerified: true,
    livemode: false,
  });
  price = { ...price, livemode: true };
  await assert.rejects(verifySandboxPrice(env, send), /test-mode/);
  price = { ...price, livemode: false, unit_amount: 5000 };
  await assert.rejects(verifySandboxPrice(env, send), /USD 5/);
  const pilot = {...env, STRIPE_SANDBOX_GBP:"true", ADVANCED_PRICE_AMOUNT_PENCE:"2900",
    PROFESSIONAL_PRICE_ID:"price_professional", PROFESSIONAL_PRICE_AMOUNT_PENCE:"1200"};
  const prices = (wrong={})=> async url=>{
    const id=url.split("/").at(-1);
    const pro=id===pilot.PROFESSIONAL_PRICE_ID;
    return Response.json({...price,id,unit_amount:pro?1200:2900,currency:"gbp",tax_behavior:"inclusive",...(pro?wrong:{})});
  };
  assert.equal((await verifySandboxPrice(pilot,prices())).priceVerified,true);
  for(const mismatch of [{currency:"usd"},{livemode:true},{unit_amount:2900},{tax_behavior:"exclusive"}])
    await assert.rejects(verifySandboxPrice(pilot,prices(mismatch)),/Professional/);
  await assert.rejects(verifySandboxPrice({...pilot,PROFESSIONAL_PRICE_ID:pilot.STRIPE_SANDBOX_PRICE_ID},prices()),/separate GBP/);
  const values = deploymentSecrets(env);
  assert.equal(values.STRIPE_SECRET_KEY, env.STRIPE_SANDBOX_SECRET_KEY);
  assert.equal(values.STRIPE_WEBHOOK_SECRET, env.STRIPE_SANDBOX_WEBHOOK_SECRET);
  assert.equal(values.STRIPE_SANDBOX_SECRET_KEY, undefined);
});

test("live GBP deployment verifies exact tax-inclusive monthly Price before any write", async()=>{
 const env={...environment,DEPLOY_ENV:"production",STRIPE_PRICE_ID:"price_gbp",ADVANCED_PRICE_AMOUNT_PENCE:"1099",STRIPE_SECRET_KEY:"sk_live_synthetic",STRIPE_WEBHOOK_SECRET:"whsec_synthetic",ENCRYPTION_KEY:Buffer.alloc(32,7).toString("base64"),OIDC_CLIENT_SECRET:"synthetic-owner-secret",ALLOWED_OWNER_EMAILS:"owner@example.com"};
 const price={id:"price_gbp",livemode:true,active:true,currency:"gbp",unit_amount:1099,tax_behavior:"inclusive",recurring:{interval:"month",interval_count:1}};
 const send=async(url,options)=>{ assert.equal(options.method,undefined); assert.match(url,/prices\/price_gbp$/); return Response.json(price); };
 assert.equal((await verifyProductionPrice(env,send)).amount,1099);
 for(const [field,bad] of [["currency","usd"],["unit_amount",500],["livemode",false],["tax_behavior","exclusive"]]){
  await assert.rejects(verifyProductionPrice(env,async()=>Response.json({...price,[field]:bad})),/exact configured GBP/);
 }
 assert.deepEqual(await verifyProductionPrice({...env,STRIPE_PRICE_ID:""},send),{enabled:false,reason:"GBP price not configured"});
});

test("staging adds invited owners once and keeps the protected base list", () => {
  const input = {
    DEPLOY_ENV: "staging",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_CLIENT_SECRET: "synthetic-test-only",
    ALLOWED_OWNER_EMAILS: "First@example.com,other@example.org",
    STAGING_ADDITIONAL_OWNER_EMAILS: "first@example.com, New@example.net,NEW@example.net",
  };
  const result = deploymentSecrets(input);
  assert.equal(result.ALLOWED_OWNER_EMAILS, "First@example.com,other@example.org,new@example.net");
  assert.equal(input.ALLOWED_OWNER_EMAILS, "First@example.com,other@example.org");
  assert.equal("STAGING_ADDITIONAL_OWNER_EMAILS" in result, false);
  for (const DEPLOY_ENV of ["production", undefined]) {
    assert.equal(deploymentSecrets({ ...input, DEPLOY_ENV }).ALLOWED_OWNER_EMAILS, input.ALLOWED_OWNER_EMAILS);
  }
  assert.equal(deploymentSecrets({ ...input, STAGING_ADDITIONAL_OWNER_EMAILS: "" }).ALLOWED_OWNER_EMAILS, input.ALLOWED_OWNER_EMAILS);
  assert.throws(() => deploymentSecrets({ ...input, ALLOWED_OWNER_EMAILS: "" }), /invited/);
  for (const invalid of ["*", "a@example.com,", "wrong", "a@example.com b@example.com"]) {
    assert.throws(() => deploymentSecrets({ ...input, STAGING_ADDITIONAL_OWNER_EMAILS: invalid }), /Invalid additional/);
  }
});

test("only staging deploy and rollback steps can receive extra invitations", () => {
  const workflow = readFileSync(".github/workflows/deploy.yml", "utf8");
  const entry = "STAGING_ADDITIONAL_OWNER_EMAILS: ${{ inputs.environment == 'staging' && secrets.STAGING_ADDITIONAL_OWNER_EMAILS || '' }}";
  const steps = workflow.split("\n      - name: ").filter((step) => step.includes("secrets.STAGING_ADDITIONAL_OWNER_EMAILS"));
  assert.equal(steps.length, 2);
  assert.ok(steps[0].includes("id: deploy_attempt"));
  assert.ok(steps[1].includes("id: recovery_deploy"));
  for (const step of steps) assert.ok(step.includes(entry));
});

test("GBP staging scope is bounded and removed on stop", () => {
  const e = {...environment,SIGNUP_MODE:"restricted",ADVANCED_ENABLED:"true",
    ADVANCED_ROLLOUT_MODE:"workspace",ADVANCED_CANARY_BPS:"0",STRIPE_SANDBOX_ENABLED:"true",
    STRIPE_SANDBOX_GBP:"true",STRIPE_SANDBOX_PRICE_ID:"price_auto",ADVANCED_PRICE_AMOUNT_PENCE:"2900",
    PROFESSIONAL_PRICE_ID:"price_pro",PROFESSIONAL_PRICE_AMOUNT_PENCE:"1200",
    STAGING_WORKSPACE_SCOPE:"00000000-0000-4000-8000-000000000001:"+(Date.now()+3600000)};
  const config = buildConfiguration(base,e);
  validateConfiguration(config);
  assert.equal(config.vars.STAGING_WORKSPACE_SCOPE,e.STAGING_WORKSPACE_SCOPE);
  for(const scope of ["","invalid",e.STAGING_WORKSPACE_SCOPE.slice(0,37)+Date.now()])
    assert.throws(()=>buildConfiguration(base,{...e,STAGING_WORKSPACE_SCOPE:scope}));
  assert.throws(()=>buildConfiguration(base,{...e,DEPLOY_ENV:"production"}));
  const stopped = buildConfiguration(base,{...e,ADVANCED_ENABLED:"false",ADVANCED_ROLLOUT_MODE:"disabled"});
  assert.equal(stopped.vars.STAGING_WORKSPACE_SCOPE,undefined);
});
