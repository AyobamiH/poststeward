import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertReleaseAdmission, recoveryPolicy, verifyServingPolicy } from "../scripts/release-admission.mjs";
import { verifyReleaseControl } from "../scripts/release-control-smoke.mjs";
import { recordStoppedBoundary } from "../scripts/advanced-canary-run.mjs";

const release = "a".repeat(40);
const changed = "b".repeat(40);
const origin = "https://poststeward-staging.example";
const reviewed = {
  GITHUB_REPOSITORY: "AyobamiH/poststeward",
  GITHUB_REF: "refs/heads/main",
  GITHUB_ACTOR: "AyobamiH",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_SHA: release,
  POSTSTEWARD_APPROVED_SHA: release,
  DEPLOY_ENV: "staging",
  POSTSTEWARD_CONFIGURED_ORIGIN: origin,
  POSTSTEWARD_ADVANCED_ROLLOUT_REQUEST: "start_500bps",
};
const stopped = { environment: "staging", release, signup: "restricted", enabled: false, mode: "disabled", bps: 0 };
const active = { ...stopped, enabled: true, mode: "canary", bps: 500 };
const headers = {
  "cache-control": "no-store",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
function readiness(expected, override = {}) {
  return {
    schemaVersion: 2, environment: expected.environment, release: expected.release,
    access: { signupMode: expected.signup, publicSignup: expected.signup === "public" },
    runtimeCapabilities: { policies: {
      signupMode: expected.signup, advancedEnabled: expected.enabled,
      advancedRolloutMode: expected.mode, advancedCanaryBps: expected.bps,
    } }, ...override,
  };
}
function config(expected) {
  return { name: "poststeward-staging", vars: {
    DEPLOY_ENV: expected.environment, RELEASE_SHA: expected.release, PUBLIC_ORIGIN: origin,
    SIGNUP_MODE: expected.signup, ADVANCED_ENABLED: String(expected.enabled),
    ADVANCED_ROLLOUT_MODE: expected.mode, ADVANCED_CANARY_BPS: String(expected.bps),
  } };
}

test("manual staging, production and manual reusable canary require independently approved exact source", () => {
  for (const environment of ["staging", "production"])
    assert.equal(assertReleaseAdmission({ ...reviewed, DEPLOY_ENV: environment }, release), release);
  for (const action of ["start_100bps", "start_500bps", "start_1000bps", "stop"])
    assert.equal(assertReleaseAdmission({ ...reviewed, POSTSTEWARD_ADVANCED_ROLLOUT_REQUEST: action }, release), release);
  for (const changes of [
    { POSTSTEWARD_APPROVED_SHA: "" }, { POSTSTEWARD_APPROVED_SHA: undefined },
    { POSTSTEWARD_APPROVED_SHA: "invalid" }, { POSTSTEWARD_APPROVED_SHA: changed },
    { GITHUB_SHA: changed }, { GITHUB_REF: "refs/tags/main" },
    { GITHUB_REF: "refs/heads/feature" }, { GITHUB_REPOSITORY: "another/repo" },
    { GITHUB_ACTOR: "someone-else" }, { GITHUB_EVENT_NAME: "workflow_call" },
  ]) assert.throws(() => assertReleaseAdmission({ ...reviewed, ...changes }, changes.GITHUB_SHA || release));
  assert.throws(() => assertReleaseAdmission(reviewed, changed));
});

test("both reviewed push callers remain eligible; arbitrary push callers are refused", () => {
  for (const name of ["deploy-staging-request.yml", "deploy-production-request.yml"]) {
    const env = { ...reviewed, GITHUB_EVENT_NAME: "push", POSTSTEWARD_APPROVED_SHA: "",
      GITHUB_WORKFLOW_REF: "AyobamiH/poststeward/.github/workflows/" + name + "@refs/heads/main" };
    assert.equal(assertReleaseAdmission(env, release), release);
    assert.throws(() => assertReleaseAdmission({ ...env, GITHUB_WORKFLOW_REF: "" }, release));
    assert.throws(() => assertReleaseAdmission({ ...env, GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace(name, "ci.yml") }, release));
  }
});

test("recovery binds original origin, staging, release, requested start and stopped configuration", () => {
  assert.deepEqual(recoveryPolicy(config(active), reviewed, "active"), active);
  assert.deepEqual(recoveryPolicy(config(stopped), reviewed, "stopped"), stopped);
  for (const patch of [
    { POSTSTEWARD_CONFIGURED_ORIGIN: "" }, { POSTSTEWARD_CONFIGURED_ORIGIN: "https://other.example" },
    { APP_ORIGIN: "https://wrong.example" }, { DEPLOY_ENV: "production" },
    { GITHUB_SHA: changed }, { POSTSTEWARD_ADVANCED_ROLLOUT_REQUEST: "start_100bps" },
  ]) assert.throws(() => recoveryPolicy(config(active), { ...reviewed, ...patch }, "active"));
  assert.throws(() => recoveryPolicy(config(active), reviewed, "stopped"));
  assert.throws(() => recoveryPolicy(config(stopped), reviewed, "active"));
  assert.throws(() => recoveryPolicy({ ...config(active), name: "poststeward" }, reviewed, "active"));
  const missingBps = config(stopped); delete missingBps.vars.ADVANCED_CANARY_BPS;
  assert.throws(() => recoveryPolicy(missingBps, reviewed, "stopped"));
});

test("readback rejects cross-environment, stale release, missing identity and ambiguous policy", async () => {
  for (const expected of [active, stopped]) {
    const send = async (url, options) => {
      assert.equal(url.href, origin + "/readiness.json");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      return Response.json(readiness(expected), { headers });
    };
    assert.equal((await verifyServingPolicy(origin, expected, send)).release, release);
    for (const override of [
      { environment: "production" }, { environment: undefined }, { release: changed },
      { access: { signupMode: "public", publicSignup: true } }, { access: undefined },
      { runtimeCapabilities: readiness(expected.enabled ? stopped : active).runtimeCapabilities },
    ]) await assert.rejects(verifyServingPolicy(origin, expected,
      async () => Response.json(readiness(expected, override), { headers })));
    await assert.rejects(verifyServingPolicy(origin, expected, async () => Response.json(readiness(expected))));
    await assert.rejects(verifyServingPolicy(origin, expected, async () => { throw new Error("transport lost"); }));
  }
  await assert.rejects(verifyServingPolicy(origin + "/unexpected", active, async () => { throw new Error("not reached"); }));
});

test("normal release-control verification cannot accept a different environment when one is specified", async () => {
  const full = readiness(stopped);
  full.policy = { healthy: true, violations: [] };
  full.gates = Object.fromEntries(["owner_google_signin","private_github_authority","stripe_sandbox_lifecycle","protected_root_cutover","exact_recovery_checkpoints","github_main_ruleset","capacity_cost_calibration","threads_oauth_callback"].map(id => [id,{state:"live_verified",blocking:false}]));
  full.gates.public_signup = {state:"disabled_policy",scope:"public_launch",blocking:true};
  full.gates.advanced_rollout = {state:"production_ready"};
  full.evidenceStillExternal = [];
  const ledger = {schemaVersion:1,gates:[...Object.entries(full.gates).map(([id,v])=>({id,...v})),
    {id:"approximate_timestamp_pitr",state:"blocked_external"},
    {id:"native_webmcp",state:"live_verified"}]};
  const send = async url => Response.json(url.pathname === "/readiness.json" ? full : ledger, {headers});
  assert.equal((await verifyReleaseControl(origin, release, send, stopped, "restricted", "staging")).passed,true);
  full.environment = "production";
  assert.equal((await verifyReleaseControl(origin, release, send, stopped, "restricted", "staging")).passed,false);
  delete full.environment;
  assert.equal((await verifyReleaseControl(origin, release, send, stopped, "restricted", "staging")).passed,false);
});

test("stopped ledger is written only after verified serving stop and independent receipt readback", async () => {
  const boundary = { state:"stopped", release, at:12345 };
  for (const scenario of ["good","initial-readback-fails","second-readback-fails","update-noop","wrong-closed-receipt"]) {
    const calls = [];
    let open = true, checks = 0;
    const verify = async () => {
      checks++; calls.push("readback");
      if (scenario === "initial-readback-fails" || (scenario === "second-readback-fails" && checks === 2))
        throw new Error("serving stop not verified");
    };
    const query = async (sql, params) => {
      if (sql.startsWith("UPDATE")) {
        calls.push("update"); assert.deepEqual(params,[boundary.at]);
        if (scenario !== "update-noop") open=false;
        return [];
      }
      if (sql.includes("WHERE id=")) return [{id:"run-a",stopped_at:scenario === "wrong-closed-receipt" ? 999 : boundary.at}];
      return open ? [{id:"run-a"}] : [];
    };
    if (scenario === "good") {
      assert.deepEqual(await recordStoppedBoundary(boundary,query,verify), {state:"stopped",release,closedRuns:1,observedAt:boundary.at});
      assert.deepEqual(calls,["readback","readback","update"]);
    } else {
      await assert.rejects(recordStoppedBoundary(boundary,query,verify));
      if (scenario.includes("readback-fails")) assert.equal(calls.includes("update"),false);
    }
  }
});

test("actual workflow gates manual caller, provider-attempt marker, recovery and durable ledger in order", () => {
  const workflow = readFileSync(".github/workflows/deploy.yml","utf8");
  const caller = readFileSync(".github/workflows/staging-advanced-canary.yml","utf8");
  const deploy = readFileSync("scripts/deploy-environment.mjs","utf8");
  const step = id => workflow.split("id: " + id + "\n")[1]?.split("      - name:")[0] || "";
  assert.match(workflow,/workflow_dispatch:[\s\S]*?approved_sha:[\s\S]*?required: true/);
  assert.match(caller,/approved_sha:[\s\S]*?required: true/);
  assert.ok(caller.includes("approved_sha: ${{ inputs.approved_sha }}"));
  assert.match(step("recovery_readback"),/steps\.admission\.outcome == 'success'/);
  assert.match(step("recovery_readback"),/steps\.deploy_attempt\.outputs\.attempted == 'true'/);
  assert.match(step("recovery_readback"),/inputs\.environment == 'staging'/);
  assert.match(step("recovery_readback"),/node scripts\/release-admission\.mjs active/);
  assert.match(step("recovery_stop"),/steps\.recovery_readback\.outcome == 'success'/);
  assert.match(step("recovery_deploy"),/steps\.recovery_stop\.outcome == 'success'/);
  assert.ok(step("recovery_deploy").indexOf("stopped-config") < step("recovery_deploy").indexOf("npm run deploy"));
  assert.match(step("recovery_verified"),/steps\.recovery_deploy\.outcome == 'success'/);
  assert.match(workflow,/if: failure\(\) && steps\.recovery_verified\.outcome == 'success'/);
  assert.ok(deploy.indexOf('appendFileSync(process.env.GITHUB_OUTPUT, "attempted=true') > deploy.indexOf("assertCompleteRemoteMigrations("));
  assert.ok(deploy.indexOf('appendFileSync(process.env.GITHUB_OUTPUT, "attempted=true') < deploy.indexOf('wrangler(["deploy"'));
});
