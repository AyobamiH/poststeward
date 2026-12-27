import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = /^[a-f0-9]{40}$/;
function demand(condition, message) {
  if (!condition) throw new Error(message);
}

// Manual approval is independent of the triggering revision.
// Reviewed push callers still require merged-PR provenance in deploy.yml.
export function assertReleaseAdmission(env, checkoutSha) {
  demand(env.GITHUB_REPOSITORY === "AyobamiH/poststeward" &&
    env.GITHUB_REF === "refs/heads/main" && env.GITHUB_ACTOR === "AyobamiH" &&
    sha.test(env.GITHUB_SHA || "") && checkoutSha === env.GITHUB_SHA,
    "Release admission requires the owner, canonical main and exact checkout.");
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    demand(sha.test(env.POSTSTEWARD_APPROVED_SHA || "") &&
      env.POSTSTEWARD_APPROVED_SHA === env.GITHUB_SHA,
      "Manual release requires the independently approved exact revision.");
  } else {
    demand(env.GITHUB_EVENT_NAME === "push" &&
      ["AyobamiH/poststeward/.github/workflows/deploy-staging-request.yml@refs/heads/main",
       "AyobamiH/poststeward/.github/workflows/deploy-production-request.yml@refs/heads/main"].includes(env.GITHUB_WORKFLOW_REF),
      "Release requires a reviewed push caller or exact manual approval.");
  }
  return env.GITHUB_SHA;
}

export function matchesServingPolicy(value, expected) {
  const policy = value?.runtimeCapabilities?.policies;
  return value?.schemaVersion === 2 && value.environment === expected.environment &&
    value.release === expected.release && policy?.advancedEnabled === expected.enabled &&
    policy?.advancedRolloutMode === expected.mode &&
    policy?.advancedCanaryBps === expected.bps &&
    policy?.signupMode === expected.signup && value.access?.signupMode === expected.signup &&
    value.access?.publicSignup === (expected.signup === "public");
}

// Test serving identity and rollout, not unrelated customer acceptance gates.
export async function verifyServingPolicy(origin, expected, send = fetch) {
  const u = new URL(origin);
  demand(u.protocol === "https:" && u.origin === origin && !u.username && !u.password &&
    sha.test(expected.release) && ["staging", "production"].includes(expected.environment),
    "Release readback requires an exact HTTPS origin, environment and revision.");
  const response = await send(new URL("/readiness.json", origin), {
    redirect: "error", cache: "no-store",
    headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(15000),
  });
  demand(response.status === 200 &&
    response.headers.get("cache-control")?.includes("no-store") &&
    response.headers.get("strict-transport-security")?.includes("max-age=") &&
    response.headers.get("x-content-type-options") === "nosniff" &&
    response.headers.get("x-frame-options") === "DENY",
    "Release readback is unavailable or lacks required security headers.");
  demand(matchesServingPolicy(await response.json(), expected),
    "Serving release/environment/policy differs from the reviewed operation.");
  return { environment: expected.environment, release: expected.release,
    enabled: expected.enabled, mode: expected.mode, bps: expected.bps };
}

export function recoveryPolicy(config, env, phase) {
  const c = config?.vars || {};
  const bps = Number(c.ADVANCED_CANARY_BPS);
  const active = phase === "active";
  const scoped = active && env.POSTSTEWARD_ADVANCED_ROLLOUT_REQUEST === "start_workspace" &&
    c.ADVANCED_ROLLOUT_MODE === "workspace" && bps === 0 && c.STRIPE_SANDBOX_GBP === "true" &&
    c.STRIPE_SANDBOX_ENABLED === "true" && !!c.STAGING_WORKSPACE_SCOPE;
  demand(["active", "stopped"].includes(phase) &&
    env.DEPLOY_ENV === "staging" && config.name === "poststeward-staging" &&
    c.DEPLOY_ENV === "staging" && c.RELEASE_SHA === env.GITHUB_SHA &&
    typeof env.POSTSTEWARD_CONFIGURED_ORIGIN === "string" && env.POSTSTEWARD_CONFIGURED_ORIGIN.length > 0 &&
    c.PUBLIC_ORIGIN === env.POSTSTEWARD_CONFIGURED_ORIGIN && (!env.APP_ORIGIN || c.PUBLIC_ORIGIN === env.APP_ORIGIN) &&
    c.SIGNUP_MODE === "restricted" && c.ADVANCED_ENABLED === String(active) &&
    (scoped || (c.ADVANCED_ROLLOUT_MODE === (active ? "canary" : "disabled") &&
    (active ? [100, 500, 1000].includes(bps) &&
      env.POSTSTEWARD_ADVANCED_ROLLOUT_REQUEST === "start_" + bps + "bps" : c.ADVANCED_CANARY_BPS === "0"))),
    "Recovery must retain the reviewed exact restricted staging identity and bounded rollout.");
  return { environment: "staging", release: c.RELEASE_SHA, signup: "restricted",
    enabled: active, mode: scoped ? "workspace" : active ? "canary" : "disabled", bps };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[2];
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const release = assertReleaseAdmission(process.env, checkout);
    if (mode === "admit") {
      console.log("POSTSTEWARD_RELEASE_ADMITTED " + release);
    } else if (["active", "stopped-config", "stopped"].includes(mode)) {
      const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
      const expected = recoveryPolicy(config, process.env, mode === "active" ? "active" : "stopped");
      if (mode !== "stopped-config")
        console.log("POSTSTEWARD_RECOVERY_READBACK " + JSON.stringify(
          await verifyServingPolicy(config.vars.PUBLIC_ORIGIN, expected)));
    } else throw new Error("Unknown release admission action.");
  } catch {
    console.error("POSTSTEWARD_RELEASE_HOLD: exact admission or serving policy not verified; no automatic retry.");
    process.exitCode = 1;
  }
}
