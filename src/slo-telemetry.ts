import { advancedRolloutDecision } from "./advanced-rollout.ts";
import type { Env } from "./types.ts";

export type AdvancedSloEventType =
  | "advanced_operation"
  | "source_change"
  | "inventory_snapshot"
  | "spaced_allocation"
  | "publication_eligible"
  | "verified_readback"
  | "schedule_observation"
  | "provider_reconciliation"
  | "oauth_refresh_attempt"
  | "oauth_refresh_success"
  | "scheduled_metrics_capture"
  | "webhook_reconciliation";

const allowed = new Set<AdvancedSloEventType>([
  "advanced_operation",
  "source_change",
  "inventory_snapshot",
  "spaced_allocation",
  "publication_eligible",
  "verified_readback",
  "schedule_observation",
  "provider_reconciliation",
  "oauth_refresh_attempt",
  "oauth_refresh_success",
  "scheduled_metrics_capture",
  "webhook_reconciliation",
]);

async function sha256(value: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function advancedCanaryTelemetryContext(env: Env, workspace: string) {
  if (
    env.DEPLOY_ENV !== "staging" ||
    env.PUBLIC_ORIGIN !==
      "https://poststeward-staging.woeinvests.workers.dev" ||
    !workspace ||
    !/^[a-f0-9]{40}$/.test(env.RELEASE_SHA || "")
  )
    return undefined;
  const decision = advancedRolloutDecision(env, workspace);
  if (
    !decision.masterEnabled ||
    decision.mode !== "canary" ||
    !decision.eligible ||
    decision.canaryBps < 1 ||
    decision.canaryBps > 1000
  )
    return undefined;
  return {
    release: env.RELEASE_SHA,
    canaryBps: decision.canaryBps,
  };
}

/**
 * SLO telemetry is evidence only. It must never make a product operation fail.
 * Stable dedupe keys are hashed with the workspace and evidence family before they
 * reach D1; raw provider IDs, access tokens, content and seed values are never
 * stored in this ledger.
 */
export async function recordAdvancedSloEvent(
  env: Env,
  workspace: string,
  eventType: AdvancedSloEventType,
  options: {
    startedAt?: number;
    value?: number;
    durationMs?: number;
    dedupeKey?: string;
    evidenceOrigin?: string;
    evidenceOutcome?: string;
  } = {},
  now = Date.now(),
) {
  try {
    const startedAt = options.startedAt ?? now;
    if (
      !allowed.has(eventType) ||
      !Number.isSafeInteger(startedAt) ||
      startedAt < 1 ||
      startedAt > now
    )
      return false;
    const context = advancedCanaryTelemetryContext(env, workspace);
    if (!context) return false;
    // Fail closed on missing or mislabelled provenance for every metric.
    // Retrospectively discovered product rows are observations, not a
    // completed operation, provider readback or OAuth refresh.
    const trusted: Record<AdvancedSloEventType, [string, string]> = {
      advanced_operation: ["completed_operation", "succeeded"],
      source_change: ["observed_campaign", "observed"],
      inventory_snapshot: ["observed_campaign", "observed"],
      spaced_allocation: ["observed_allocation", "observed"],
      publication_eligible: ["due_delivery", "eligible"],
      verified_readback: ["provider_verified", "verified"],
      schedule_observation: ["provider_write_completed", "succeeded"],
      provider_reconciliation: ["provider_verified", "verified"],
      oauth_refresh_attempt: ["oauth_attempt", "attempted"],
      oauth_refresh_success: ["oauth_success", "succeeded"],
      scheduled_metrics_capture: ["observed_metrics", "observed"],
      webhook_reconciliation: ["webhook_confirmed", "verified"],
    };
    const [requiredOrigin, requiredOutcome] = trusted[eventType];
    if (
      !options.dedupeKey ||
      options.evidenceOrigin !== requiredOrigin ||
      options.evidenceOutcome !== requiredOutcome
    )
      return false;
    const seedHash = await sha256(String(env.ADVANCED_CANARY_SEED || ""));
    const value =
      Number.isInteger(options.value) && Number(options.value) >= 0
        ? Number(options.value)
        : 1;
    const durationMs =
      options.durationMs === undefined
        ? null
        : Number.isFinite(options.durationMs) && Number(options.durationMs) >= 0
          ? Math.round(Number(options.durationMs))
          : null;
    // Correlate receipts across stages, with the event type still in the unique index.
    const family = [
      "spaced_allocation",
      "publication_eligible",
      "schedule_observation",
      "verified_readback",
      "provider_reconciliation",
    ].includes(eventType)
      ? "delivery"
      : eventType.startsWith("oauth_refresh_")
        ? "oauth"
        : ["source_change", "inventory_snapshot"].includes(eventType)
          ? "campaign"
          : eventType;
    const referenceHash = options.dedupeKey
      ? await sha256(`${workspace}\0${family}\0${options.dedupeKey}`)
      : null;
    const origin = options.evidenceOrigin || "legacy_unverified";
    const outcome = options.evidenceOutcome || "unverified";
    // The matching active run ID, release, bps and reviewed seed are all
    // required by the same atomic D1 INSERT. No run = no new SLO evidence.
    // Unique(run,workspace,type,reference) keeps safe retry deduplication
    // while allowing a later *distinct* run with the same release/seed.
    const result = await env.IDENTITY.prepare(
      `INSERT INTO advanced_slo_events(
        id,workspace,event_type,observed_at,value,duration_ms,release,canary_bps,
        canary_run_id,evidence_origin,evidence_outcome,reference_hash
      )
      SELECT ?,?,?,?,?,?,?,?,r.id,?,?,?
      FROM advanced_canary_runs r
      WHERE r.stopped_at IS NULL AND r.release=?
        AND r.canary_bps=? AND r.seed_hash=? AND r.started_at<=?
        AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?2)
        AND (SELECT COUNT(*) FROM advanced_canary_runs WHERE stopped_at IS NULL)=1
      ORDER BY r.started_at DESC LIMIT 1
      ON CONFLICT DO NOTHING`,
    )
      .bind(
        crypto.randomUUID(),
        workspace,
        eventType,
        now,
        value,
        durationMs,
        context.release,
        context.canaryBps,
        origin,
        outcome,
        referenceHash,
        context.release,
        context.canaryBps,
        seedHash,
        startedAt,
      )
      .run();
    return result?.meta?.changes === 1;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "advanced_slo_telemetry_failed",
        eventType,
        release: env.RELEASE_SHA,
        code: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return false;
  }
}

export async function pruneAdvancedSloTelemetry(
  env: Env,
  now = Date.now(),
  retainedDays = 31,
) {
  try {
    const cutoff = now - retainedDays * 86400000;
    await env.IDENTITY.prepare(
      "DELETE FROM advanced_slo_events WHERE id IN (SELECT id FROM advanced_slo_events WHERE observed_at < ? ORDER BY observed_at LIMIT 500)",
    )
      .bind(cutoff)
      .run();
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "advanced_slo_telemetry_prune_failed",
        release: env.RELEASE_SHA,
        code: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return false;
  }
}
