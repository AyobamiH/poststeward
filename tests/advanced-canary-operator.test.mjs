import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolveAdvancedRolloutRequest } from "../scripts/advanced-rollout-request.mjs";

const reviewed = {
  DEPLOY_ENV: "staging",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "AyobamiH/poststeward",
  GITHUB_ACTOR: "AyobamiH",
  ADVANCED_ENABLED: "false",
  ADVANCED_ROLLOUT_MODE: "disabled",
  ADVANCED_CANARY_BPS: "0",
  ADVANCED_CANARY_SEED: "advanced-v1-stable",
};

test("ordinary deployment preserves protected environment rollout values", () => {
  assert.deepEqual(resolveAdvancedRolloutRequest("environment", reviewed), {
    request: "environment",
    ADVANCED_ENABLED: "false",
    ADVANCED_ROLLOUT_MODE: "disabled",
    ADVANCED_CANARY_BPS: "0",
    ADVANCED_CANARY_SEED: "advanced-v1-stable",
  });
});

test("reviewed staging operator exposes only bounded 1, 5 and 10 percent starts", () => {
  for (const [request, bps] of [
    ["start_100bps", "100"],
    ["start_500bps", "500"],
    ["start_1000bps", "1000"],
  ]) {
    const value = resolveAdvancedRolloutRequest(request, reviewed);
    assert.equal(value.ADVANCED_ENABLED, "true");
    assert.equal(value.ADVANCED_ROLLOUT_MODE, "canary");
    assert.equal(value.ADVANCED_CANARY_BPS, bps);
    assert.equal(value.ADVANCED_CANARY_SEED, reviewed.ADVANCED_CANARY_SEED);
  }
  assert.throws(
    () => resolveAdvancedRolloutRequest("start_2500bps", reviewed),
    /reviewed bounded actions/,
  );
  assert.throws(
    () => resolveAdvancedRolloutRequest("global", reviewed),
    /reviewed bounded actions/,
  );
});

test("stop is a fail-closed kill path and preserves the stable cohort seed", () => {
  const value = resolveAdvancedRolloutRequest("stop", {
    ...reviewed,
    ADVANCED_ENABLED: "true",
    ADVANCED_ROLLOUT_MODE: "canary",
    ADVANCED_CANARY_BPS: "500",
  });
  assert.deepEqual(value, {
    request: "stop",
    ADVANCED_ENABLED: "false",
    ADVANCED_ROLLOUT_MODE: "disabled",
    ADVANCED_CANARY_BPS: "0",
    ADVANCED_CANARY_SEED: "advanced-v1-stable",
  });
});

test("canary changes are staging-main-owner only and starts require a stable seed", () => {
  for (const override of [
    { DEPLOY_ENV: "production" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_REPOSITORY: "someone/else" },
    { GITHUB_ACTOR: "other-maintainer" },
  ])
    assert.throws(
      () => resolveAdvancedRolloutRequest("start_100bps", { ...reviewed, ...override }),
      /staging-only|reviewed main/,
    );
  assert.throws(
    () =>
      resolveAdvancedRolloutRequest("start_100bps", {
        ...reviewed,
        ADVANCED_CANARY_SEED: "",
      }),
    /stable ADVANCED_CANARY_SEED/,
  );
});


test("restricted production stop is an owner-dispatched kill path, never a rollout start", () => {
  const production = {
    ...reviewed,
    DEPLOY_ENV: "production",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: "c".repeat(40),
    SIGNUP_MODE: "restricted",
    ADVANCED_ENABLED: "true",
    ADVANCED_ROLLOUT_MODE: "global",
    ADVANCED_CANARY_BPS: "0",
  };
  assert.deepEqual(resolveAdvancedRolloutRequest("stop", production), {
    request: "stop",
    ADVANCED_ENABLED: "false",
    ADVANCED_ROLLOUT_MODE: "disabled",
    ADVANCED_CANARY_BPS: "0",
    ADVANCED_CANARY_SEED: reviewed.ADVANCED_CANARY_SEED,
  });
  for (const action of ["start_100bps", "start_500bps", "start_1000bps"])
    assert.throws(() => resolveAdvancedRolloutRequest(action, production), /staging-only/);
});

test("production stop rejects unsafe actor, ref, repository, SHA, admission and event", () => {
  const production = {
    ...reviewed,
    DEPLOY_ENV: "production",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: "d".repeat(40),
    SIGNUP_MODE: "restricted",
  };
  for (const override of [
    { GITHUB_ACTOR: "another-owner" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_REPOSITORY: "another/repository" },
    { GITHUB_SHA: "" },
    { GITHUB_SHA: "not-a-reviewable-sha" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_EVENT_NAME: "workflow_call" },
    { SIGNUP_MODE: "public" },
    { SIGNUP_MODE: "" },
    { DEPLOY_ENV: "preview" },
  ])
    assert.throws(
      () => resolveAdvancedRolloutRequest("stop", { ...production, ...override }),
      /staging-only|reviewed main/,
    );
});

test("workflow has no global option and routes start-stop through the reviewed deploy", () => {
  const workflow = readFileSync(
    ".github/workflows/staging-advanced-canary.yml",
    "utf8",
  );
  const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");
  assert.match(workflow, /APPLY_ADVANCED_CANARY_CHANGE/);
  assert.match(workflow, /start_100bps/);
  assert.match(workflow, /start_500bps/);
  assert.match(workflow, /start_1000bps/);
  assert.match(workflow, /- stop/);
  assert.doesNotMatch(workflow, /- global/);
  assert.match(workflow, /github\.actor == 'AyobamiH'/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/deploy\.yml/);
  assert.match(workflow, /advanced_rollout_request: \$\{\{ inputs\.action \}\}/);
  assert.match(deploy, /advanced_rollout_request:/);
  const resolveAt = deploy.indexOf("Resolve bounded Advanced rollout request");
  const configureAt = deploy.indexOf("Configure isolated environment");
  assert.ok(resolveAt >= 0 && configureAt > resolveAt);
  assert.match(deploy, /node scripts\/advanced-rollout-request\.mjs/);
});

test("single workspace requires the staging workflow and supports a normal stop", () => {
  const env = {...reviewed, GITHUB_EVENT_NAME:"workflow_dispatch",
    GITHUB_WORKFLOW_REF:"AyobamiH/poststeward/.github/workflows/staging-advanced-canary.yml@refs/heads/main",
    SIGNUP_MODE:"restricted", STRIPE_SANDBOX_ENABLED:"true", STRIPE_SANDBOX_GBP:"true",
    STAGING_WORKSPACE_SCOPE:"00000000-0000-4000-8000-000000000001:"+(Date.now()+3600000)};
  const active = resolveAdvancedRolloutRequest("start_workspace",env);
  assert.equal(active.ADVANCED_ROLLOUT_MODE,"workspace");
  assert.equal(active.ADVANCED_CANARY_SEED,"");
  for (const change of [{GITHUB_EVENT_NAME:"push"},{GITHUB_WORKFLOW_REF:""},
    {SIGNUP_MODE:"public"},{DEPLOY_ENV:"production"},{STAGING_WORKSPACE_SCOPE:""}])
    assert.throws(()=>resolveAdvancedRolloutRequest("start_workspace",{...env,...change}));
  assert.equal(resolveAdvancedRolloutRequest("stop",{...env,...active}).ADVANCED_ENABLED,"false");
});
