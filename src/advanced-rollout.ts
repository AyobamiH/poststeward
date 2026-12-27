import type { Env } from "./types.ts";

export type AdvancedRolloutMode = "disabled" | "canary" | "global" | "workspace";

export interface AdvancedRolloutDecision {
  masterEnabled: boolean;
  mode: AdvancedRolloutMode;
  canaryBps: number;
  eligible: boolean;
}

function fnv1a32(value: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function advancedCanaryBucket(workspace: string, seed: string) {
  return fnv1a32(`${seed}\0${workspace}`) % 10000;
}

function mode(env: Env): AdvancedRolloutMode {
  return ["disabled", "canary", "global", "workspace"].includes(
    env.ADVANCED_ROLLOUT_MODE || "disabled",
  )
    ? (env.ADVANCED_ROLLOUT_MODE as AdvancedRolloutMode)
    : "disabled";
}

function canaryBps(env: Env) {
  const value = Number(env.ADVANCED_CANARY_BPS || "0");
  return Number.isInteger(value) && value >= 0 && value <= 10000 ? value : 0;
}

// A temporary, single-workspace release is separate from percentage cohorts.
// The normal paid entitlement, grant and provider checks still apply.
export function scopedWorkspace(env: Env, now = Date.now()) {
  const scope = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):([0-9]{13})$/.exec(env.STAGING_WORKSPACE_SCOPE || "");
  if (!scope || env.ADVANCED_CANARY_SEED || env.DEPLOY_ENV !== "staging" || env.SIGNUP_MODE !== "restricted" ||
      env.STRIPE_SANDBOX_ENABLED !== "true" || env.STRIPE_SANDBOX_GBP !== "true" ||
      env.MPP_ENABLED !== "false" || env.COMMERCIAL_CONTROLS !== "enforced" ||
      env.ADVANCED_ROLLOUT_MODE !== "workspace" || env.ADVANCED_CANARY_BPS !== "0" ||
      Number(scope[2]) <= now || Number(scope[2]) > now + 6 * 3600000) return;
  return scope[1];
}

export function advancedRolloutDecision(
  env: Env,
  workspace: string,
): AdvancedRolloutDecision {
  const masterEnabled = env.ADVANCED_ENABLED === "true";
  const rolloutMode = mode(env);
  const bps = canaryBps(env);

  if (!masterEnabled || rolloutMode === "disabled")
    return {
      masterEnabled,
      mode: rolloutMode,
      canaryBps: bps,
      eligible: false,
    };

  if (rolloutMode === "workspace" || env.STAGING_WORKSPACE_SCOPE)
    return { masterEnabled, mode: rolloutMode, canaryBps: bps,
      eligible: scopedWorkspace(env) === workspace && !!workspace };
  if (rolloutMode === "global")
    return {
      masterEnabled,
      mode: rolloutMode,
      canaryBps: bps,
      eligible: true,
    };

  const seed = env.ADVANCED_CANARY_SEED || "";
  const eligible =
    bps > 0 && seed.length >= 8 && advancedCanaryBucket(workspace, seed) < bps;
  return {
    masterEnabled,
    mode: rolloutMode,
    canaryBps: bps,
    eligible,
  };
}
