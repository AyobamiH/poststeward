import { requireValue, digest, Fault } from "./common.ts";

export interface WorkspaceDeletion {
  workspace: string;
  state: "pending" | "completed";
  requested_at: number;
  completed_at?: number;
  updated_at: number;
}

export async function workspaceDeletion(
  db: D1Database,
  workspace: string,
): Promise<WorkspaceDeletion | undefined> {
  return (
    (await db
      .prepare("SELECT * FROM workspace_deletions WHERE workspace=?")
      .bind(workspace)
      .first<WorkspaceDeletion>()) || undefined
  );
}

export async function assertWorkspaceNotDeleted(
  db: D1Database,
  workspace: string,
) {
  const row = await workspaceDeletion(db, workspace);
  requireValue(
    !row,
    "WORKSPACE_DELETION_IN_PROGRESS",
    row?.state === "completed"
      ? "This workspace was deleted and cannot be reactivated. Sign in again to create a new workspace."
      : "Workspace deletion is in progress. Only the deletion retry endpoint remains available.",
    410,
  );
}

/**
 * The tombstone and publication quarantine are one D1 batch. Effect-ledger
 * writes already condition their intent acquisition on workspace_controls, so
 * an alarm racing deletion cannot acquire new provider-write authority after
 * this commit. A pending tombstone is deliberately irreversible: retries may
 * continue erasure but ordinary product work cannot resume.
 */
export async function beginWorkspaceDeletion(
  db: D1Database,
  workspace: string,
  now = Date.now(),
) {
  const existing = await workspaceDeletion(db, workspace);
  requireValue(
    existing?.state !== "completed",
    "WORKSPACE_DELETED",
    "This workspace has already been deleted.",
    410,
  );
  if (existing) return existing;
  const results = await db.batch([
    db
      .prepare(
        "INSERT INTO workspace_deletions(workspace,state,requested_at,completed_at,updated_at) VALUES (?,'pending',?,NULL,?) ON CONFLICT(workspace) DO NOTHING",
      )
      .bind(workspace, now, now),
    db
      .prepare(
        "INSERT INTO workspace_controls(workspace,publishing_quarantined,reason,quarantined_at,updated_at) VALUES (?,1,'Workspace deletion in progress.',?,?) ON CONFLICT(workspace) DO UPDATE SET publishing_quarantined=1,reason='Workspace deletion in progress.',quarantined_at=excluded.quarantined_at,updated_at=excluded.updated_at",
      )
      .bind(workspace, now, now),
  ]);
  requireValue(
    results[0]?.meta.changes === 1,
    "WORKSPACE_DELETE_RACE",
    "Workspace deletion state changed. Inspect status before retrying.",
    409,
  );
  console.warn(
    JSON.stringify({ event: "workspace_deletion_started", workspace, at: now }),
  );
  return workspaceDeletion(db, workspace);
}

/**
 * D1 cleanup is one batch so a failed purge leaves the owner session available
 * to retry an already-pending deletion. The completed tombstone intentionally
 * remains outside the deleted Durable Object and is never removed by retention.
 */
const pendingEffects = `SELECT json_group_array(json_array(kind,fingerprint,status,updated_at)) AS snapshot
 FROM (SELECT 'post' AS kind,fingerprint,status,updated_at FROM external_effects
       WHERE workspace=?1 AND status IN ('intent','uncertain')
       UNION ALL SELECT 'container',fingerprint,status,updated_at FROM external_containers
       WHERE workspace=?1 AND status IN ('intent','uncertain') ORDER BY 1,2)`;

export async function reviewErasure(
  db: D1Database,
  workspace: string,
  disposition?: string,
) {
  const pending = await workspaceDeletion(db, workspace);
  requireValue(
    pending?.state === "pending",
    "WORKSPACE_DELETE_NOT_PENDING",
    "Workspace deletion is not pending.",
    409,
  );
  const snapshot = await db
    .prepare(pendingEffects)
    .bind(workspace)
    .first<string>("snapshot");
  requireValue(
    typeof snapshot === "string",
    "ERASURE_EVIDENCE_UNAVAILABLE",
    "Unable to check unresolved publications.",
    503,
  );
  const items = JSON.parse(snapshot);
  requireValue(
    !items.some((row: unknown[]) => row[2] === "intent"),
    "RECOVERY_EFFECTS_IN_FLIGHT",
    "Provider requests remain in flight. Check again before deletion.",
    409,
  );
  if (items.length) {
    const review = await digest({
      workspace,
      requestedAt: pending.requested_at,
      snapshot,
    });
    if (disposition !== review)
      throw new Fault(
        "ERASURE_REVIEW_REQUIRED",
        "Some provider requests have an unknown outcome. Deleting their records cannot undo a post. Check the provider first and never resend an uncertain post.",
        409,
        { review, unresolved: items.length },
      );
  }
  return snapshot;
}

export async function completeWorkspaceDeletion(
  db: D1Database,
  workspace: string,
  now = Date.now(),
  disposition?: string,
) {
  const row = await workspaceDeletion(db, workspace);
  requireValue(
    row?.state === "pending",
    "WORKSPACE_DELETE_NOT_PENDING",
    "Workspace deletion has not been started.",
    409,
  );
  const snapshot = await reviewErasure(db, workspace, disposition);
  const statements = [
    db
      .prepare(
        `INSERT INTO workspace_erasure_guards(workspace,ready) SELECT ?1, ((${pendingEffects})=?2 AND EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?1 AND state='pending'))`,
      )
      .bind(workspace, snapshot),
    db
      .prepare("DELETE FROM workspace_erasure_guards WHERE workspace=?")
      .bind(workspace),
    ...[
      "advanced_slo_events",
      "runtime_commands",
      "runtime_transitions",
      "runtime_pairings",
      "runtime_installations",
      "workspace_executors",
    ].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE workspace=?`).bind(workspace),
    ),
    db.prepare("DELETE FROM funded_publications WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM provider_reservations WHERE allocation IN (SELECT allocation FROM provider_allocations WHERE workspace=?)").bind(workspace),
    db.prepare("DELETE FROM service_usage WHERE invoice IN (SELECT invoice FROM service_periods WHERE workspace=?)").bind(workspace),
    db.prepare("DELETE FROM service_charges WHERE invoice IN (SELECT invoice FROM service_periods WHERE workspace=?)").bind(workspace),
    db.prepare("DELETE FROM service_periods WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM service_limits WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM provider_orders WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM provider_allocations WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM stripe_events WHERE workspace=?").bind(workspace),
    db
      .prepare("DELETE FROM stripe_customers WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM external_effects WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM external_containers WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM workspace_recovery_checkpoints WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM workspace_recovery_plans WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM workspace_controls WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM provider_oauth_states WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM provider_identity_bindings WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM github_repository_links WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM github_installations WHERE workspace=?")
      .bind(workspace),
    db
      .prepare("DELETE FROM github_install_states WHERE workspace=?")
      .bind(workspace),
    db.prepare("DELETE FROM grants WHERE workspace=?").bind(workspace),
    db
      .prepare(
        "DELETE FROM owner_proofs WHERE session_hash IN (SELECT token_hash FROM sessions WHERE workspace=?)",
      )
      .bind(workspace),
    db.prepare("DELETE FROM sessions WHERE workspace=?").bind(workspace),
    db.prepare("DELETE FROM principals WHERE workspace=?").bind(workspace),
    db
      .prepare(
        "UPDATE workspace_deletions SET state='completed',completed_at=?,updated_at=? WHERE workspace=? AND state='pending'",
      )
      .bind(now, now, workspace),
  ];
  const results = await db.batch(statements);
  requireValue(
    results.at(-1)?.meta.changes === 1,
    "WORKSPACE_DELETE_COMMIT_FAILED",
    "Workspace deletion did not reach its completed tombstone.",
    500,
  );
  console.warn(
    JSON.stringify({
      event: "workspace_deletion_completed",
      workspace,
      at: now,
    }),
  );
  return workspaceDeletion(db, workspace);
}
