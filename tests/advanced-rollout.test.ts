import assert from "node:assert/strict";
import test from "node:test";
import {
  advancedCanaryBucket,
  advancedRolloutDecision,
} from "../src/advanced-rollout.ts";

const workspace = "00000000-0000-4000-8000-000000000001";

function env(overrides: Record<string, string> = {}) {
  return {
    ADVANCED_ENABLED: "false",
    ADVANCED_ROLLOUT_MODE: "disabled",
    ADVANCED_CANARY_BPS: "0",
    ADVANCED_CANARY_SEED: "",
    ...overrides,
  } as any;
}

test("the master kill switch wins over every rollout mode", () => {
  assert.deepEqual(
    advancedRolloutDecision(
      env({
        ADVANCED_ROLLOUT_MODE: "global",
        ADVANCED_CANARY_BPS: "10000",
        ADVANCED_CANARY_SEED: "advanced-v1",
      }),
      workspace,
    ),
    {
      masterEnabled: false,
      mode: "global",
      canaryBps: 10000,
      eligible: false,
    },
  );
});

test("canary membership is deterministic and bounded by basis points", () => {
  const seed = "advanced-v1";
  const bucket = advancedCanaryBucket(workspace, seed);
  assert.equal(bucket, advancedCanaryBucket(workspace, seed));
  assert.ok(bucket >= 0 && bucket < 10000);

  const below = Math.max(0, bucket);
  const excluded = advancedRolloutDecision(
    env({
      ADVANCED_ENABLED: "true",
      ADVANCED_ROLLOUT_MODE: "canary",
      ADVANCED_CANARY_BPS: String(below),
      ADVANCED_CANARY_SEED: seed,
    }),
    workspace,
  );
  assert.equal(excluded.eligible, false);

  const included = advancedRolloutDecision(
    env({
      ADVANCED_ENABLED: "true",
      ADVANCED_ROLLOUT_MODE: "canary",
      ADVANCED_CANARY_BPS: String(Math.min(10000, bucket + 1)),
      ADVANCED_CANARY_SEED: seed,
    }),
    workspace,
  );
  assert.equal(included.eligible, true);
});

test("invalid or incomplete canary configuration fails closed at runtime", () => {
  for (const overrides of [
    { ADVANCED_CANARY_BPS: "not-a-number", ADVANCED_CANARY_SEED: "advanced-v1" },
    { ADVANCED_CANARY_BPS: "10001", ADVANCED_CANARY_SEED: "advanced-v1" },
    { ADVANCED_CANARY_BPS: "1000", ADVANCED_CANARY_SEED: "short" },
  ])
    assert.equal(
      advancedRolloutDecision(
        env({
          ADVANCED_ENABLED: "true",
          ADVANCED_ROLLOUT_MODE: "canary",
          ...overrides,
        }),
        workspace,
      ).eligible,
      false,
    );
});

test("global mode exists in runtime semantics but remains a deployment-policy concern", () => {
  assert.equal(
    advancedRolloutDecision(
      env({
        ADVANCED_ENABLED: "true",
        ADVANCED_ROLLOUT_MODE: "global",
      }),
      workspace,
    ).eligible,
    true,
  );
});

test("only the named staging workspace can execute before expiry", () => {
  const scoped = env({
    ADVANCED_ENABLED:"true", ADVANCED_ROLLOUT_MODE:"workspace", DEPLOY_ENV:"staging",
    SIGNUP_MODE:"restricted", STRIPE_SANDBOX_ENABLED:"true", STRIPE_SANDBOX_GBP:"true",
    MPP_ENABLED:"false", COMMERCIAL_CONTROLS:"enforced",
    STAGING_WORKSPACE_SCOPE:workspace + ":" + (Date.now()+3600000)
  });
  assert.equal(advancedRolloutDecision(scoped,workspace).eligible,true);
  assert.equal(advancedRolloutDecision(scoped,workspace.slice(0,-1)+"2").eligible,false);
  for(const change of [{ADVANCED_ENABLED:"false"},{ADVANCED_ROLLOUT_MODE:"global"},
    {DEPLOY_ENV:"production"},{SIGNUP_MODE:"public"},{ADVANCED_CANARY_BPS:"100"},
    {MPP_ENABLED:"true"},{STRIPE_SANDBOX_ENABLED:"false"},{STRIPE_SANDBOX_GBP:"false"},
    {STAGING_WORKSPACE_SCOPE:workspace+":"+Date.now()},
    {STAGING_WORKSPACE_SCOPE:workspace+":"+(Date.now()+7*3600000)},
    {STAGING_WORKSPACE_SCOPE:scoped.STAGING_WORKSPACE_SCOPE+","+workspace}])
    assert.equal(advancedRolloutDecision({...scoped,...change},workspace).eligible,false);
});
