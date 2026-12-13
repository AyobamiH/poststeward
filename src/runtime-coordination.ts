import { assertWorkspaceNotDeleted } from "./lifecycle.ts";
import { digest, Fault, requireValue, uid } from "./common.ts";

export interface RuntimePairingInput {
  installationId: string;
  label: string;
  platform: string;
  runtimeVersion: string;
  sourceRevision?: string;
}
export interface RuntimeAuth {
  workspace: string;
  installationId: string;
  tokenHash: string;
}
export interface ExecutorState {
  workspace: string;
  executorMode: "hosted" | "local";
  executorStatus: "active" | "inactive" | "recovery_review";
  activeInstallationId?: string;
  authorityGeneration: number;
  leaseExpiresAt?: number;
  updatedAt: number;
  reason?: string;
  transition?: {
    purpose: "migrate" | "recover";
    sourceInstallationId: string;
    reviewSha256: string;
  };
}

const PAIRING_TTL_MS = 10 * 60_000;
const RUNTIME_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
export const EXECUTOR_LEASE_MS = 90_000;
const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomToken(bytes = 32) {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/g, "");
}
function randomCode(length = 8) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes]
    .map((value) => codeAlphabet[value % codeAlphabet.length])
    .join("");
}
function cleanLabel(value: unknown, name: string, max = 120) {
  requireValue(
    typeof value === "string" &&
      value.trim().length >= 1 &&
      value.trim().length <= max &&
      !/[\u0000-\u001f\u007f]/.test(value),
    "RUNTIME_PAIRING_INPUT_INVALID",
    `${name} is invalid.`,
    400,
  );
  return value.trim();
}
function installationId(value: unknown) {
  requireValue(
    typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      ),
    "RUNTIME_INSTALLATION_ID_INVALID",
    "Installation identity must be a UUIDv4.",
    400,
  );
  return value.toLowerCase();
}
function bearer(request: Request) {
  const value = request.headers.get("authorization");
  requireValue(
    value !== null && /^Bearer [A-Za-z0-9_-]{32,512}$/.test(value),
    "RUNTIME_UNAUTHENTICATED",
    "Supply the runtime Bearer token.",
    401,
  );
  return value.slice(7);
}

export async function startRuntimePairing(
  db: D1Database,
  origin: string,
  input: RuntimePairingInput,
  now = Date.now(),
) {
  const id = uid();
  const pollToken = randomToken();
  const userCode = randomCode();
  const installation = installationId(input.installationId);
  const label = cleanLabel(input.label, "Installation label");
  const platform = cleanLabel(input.platform, "Platform", 160);
  const runtimeVersion = cleanLabel(
    input.runtimeVersion,
    "Runtime version",
    80,
  );
  const sourceRevision = input.sourceRevision
    ? cleanLabel(input.sourceRevision, "Source revision", 120)
    : null;
  const expiresAt = now + PAIRING_TTL_MS;

  await db.batch([
    db
      .prepare(
        "DELETE FROM runtime_pairings WHERE expires_at<=? AND status IN ('pending','approved','expired')",
      )
      .bind(now),
    db
      .prepare(
        `INSERT INTO runtime_pairings
         (id,poll_token_hash,user_code_hash,installation_id,label,platform,runtime_version,source_revision,status,workspace,approved_by,created_at,expires_at,approved_at,claimed_at)
         VALUES (?,?,?,?,?,?,?,?,'pending',NULL,NULL,?,?,NULL,NULL)`,
      )
      .bind(
        id,
        await digest(pollToken),
        await digest(userCode),
        installation,
        label,
        platform,
        runtimeVersion,
        sourceRevision,
        now,
        expiresAt,
      ),
  ]);

  return {
    schemaVersion: 1,
    pairingId: id,
    pollToken,
    userCode,
    expiresAt,
    pollAfterMs: 3000,
    verificationUrl: `${origin}/app?runtime_pairing=${encodeURIComponent(id)}&code=${encodeURIComponent(userCode)}`,
    boundary:
      "This is a short-lived bootstrap credential only. It is not provider, admin or publishing authority.",
  };
}

export async function claimRuntimePairing(
  db: D1Database,
  request: Request,
  pairingId: string,
  now = Date.now(),
) {
  const token = bearer(request);
  const row = await db
    .prepare("SELECT * FROM runtime_pairings WHERE id=? AND poll_token_hash=?")
    .bind(pairingId, await digest(token))
    .first<any>();
  requireValue(
    row,
    "RUNTIME_PAIRING_UNKNOWN",
    "Pairing request is unknown.",
    404,
  );

  // The same owner-poll credential and private client-generated token
  // can recover an already-committed claim after a lost HTTP acknowledgement.
  const runtimeCandidate = request.headers.get(
    "x-poststeward-runtime-candidate",
  );
  if (runtimeCandidate !== null)
    requireValue(
      /^[A-Za-z0-9_-]{64,128}$/.test(runtimeCandidate),
      "RUNTIME_PAIRING_CANDIDATE_INVALID",
      "Invalid precommitted runtime claim credential.",
      400,
    );
  if (row.status === "claimed") {
    requireValue(
      runtimeCandidate !== null,
      "RUNTIME_PAIRING_ALREADY_CONSUMED",
      "Pairing bootstrap has already been consumed or revoked.",
      409,
    );
    const installed = await db
      .prepare(
        `SELECT workspace,token_expires_at FROM runtime_installations
       WHERE installation_id=? AND token_hash=? AND status='active' AND token_expires_at>?`,
      )
      .bind(row.installation_id, await digest(runtimeCandidate), now)
      .first<any>();
    requireValue(
      installed && installed.workspace === row.workspace,
      "RUNTIME_PAIRING_ALREADY_CONSUMED",
      "Pairing bootstrap has already been consumed or revoked.",
      409,
    );
    return {
      schemaVersion: 1,
      status: "paired",
      workspace: row.workspace,
      installationId: row.installation_id,
      candidateAccepted: true,
      tokenExpiresAt: installed.token_expires_at,
      executor: await executorStatus(db, row.workspace, now),
    };
  }

  if (row.expires_at <= now && row.status !== "claimed") {
    await db
      .prepare(
        "UPDATE runtime_pairings SET status='expired' WHERE id=? AND status IN ('pending','approved')",
      )
      .bind(pairingId)
      .run();
    throw new Fault(
      "RUNTIME_PAIRING_EXPIRED",
      "Pairing request expired. Start again.",
      410,
    );
  }
  if (row.status === "pending")
    return {
      schemaVersion: 1,
      status: "pending",
      pollAfterMs: 3000,
      expiresAt: row.expires_at,
    };
  requireValue(
    row.status === "approved",
    "RUNTIME_PAIRING_ALREADY_CONSUMED",
    "Pairing bootstrap has already been consumed or revoked.",
    409,
  );

  // Reuse the exact installation only after a fresh approval by the *same*
  // owner workspace and expiration of its former active credential. Never
  // revive a revoked device, transfer it between workspaces or rotate a
  // currently valid token behind an active executor's back.
  const previous = await db
    .prepare(
      "SELECT workspace,status,token_expires_at FROM runtime_installations WHERE installation_id=?",
    )
    .bind(row.installation_id)
    .first<any>();
  requireValue(
    !previous ||
      (previous.workspace === row.workspace &&
        previous.status === "active" &&
        previous.token_expires_at <= now),
    "RUNTIME_PAIRING_INSTALLATION_CONFLICT",
    "Installation belongs to another workspace, was revoked or still has an active token.",
    409,
  );

  const runtimeToken = runtimeCandidate ?? randomToken(48);
  const runtimeTokenHash = await digest(runtimeToken);
  const tokenExpiresAt = now + RUNTIME_TOKEN_TTL_MS;

  // Revalidate short-lived owner approval when the D1 claim is committed.
  // A denied claim must not provision executor state: executorStatus() creates
  // the default hosted record only after both credential CAS statements pass.
  const result = await db.batch([
    db
      .prepare(
        `INSERT INTO runtime_installations
         (installation_id,workspace,label,platform,runtime_version,source_revision,token_hash,status,created_at,approved_at,token_expires_at,last_seen_at,revoked_at)
         SELECT ?,?,?,?,?,?,?,'active',?,?,?,?,NULL
         WHERE EXISTS(
           SELECT 1 FROM runtime_pairings
           WHERE id=? AND status='approved'
             AND workspace=? AND installation_id=? AND expires_at>?
             -- D1 decides at execution, not at an earlier Worker SELECT.
             AND expires_at>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
         )
         ON CONFLICT(installation_id) DO UPDATE SET
           label=excluded.label,
           platform=excluded.platform,
           runtime_version=excluded.runtime_version,
           source_revision=excluded.source_revision,
           token_hash=excluded.token_hash,
           status='active',
           approved_at=excluded.approved_at,
           token_expires_at=excluded.token_expires_at,
           last_seen_at=excluded.last_seen_at,
           revoked_at=NULL
         WHERE runtime_installations.workspace=excluded.workspace
           AND runtime_installations.status='active'
           AND runtime_installations.token_expires_at<=?`,
      )
      .bind(
        row.installation_id,
        row.workspace,
        row.label,
        row.platform,
        row.runtime_version,
        row.source_revision,
        runtimeTokenHash,
        row.created_at,
        row.approved_at || now,
        tokenExpiresAt,
        now,
        pairingId,
        row.workspace,
        row.installation_id,
        now, // Owner approval must still be in its permitted claim window.
        now, // Existing installation may rotate only after its own token expires.
      ),
    db
      .prepare(
        `UPDATE runtime_pairings SET status='claimed',claimed_at=?
         WHERE id=? AND status='approved'
           AND EXISTS(
             SELECT 1 FROM runtime_installations
             WHERE installation_id=? AND workspace=? AND token_hash=?
               AND status='active' AND token_expires_at>?
           )`,
      )
      .bind(
        now,
        pairingId,
        row.installation_id,
        row.workspace,
        runtimeTokenHash,
        now,
      ),
  ]);
  requireValue(
    result[0].meta.changes === 1 && result[1].meta.changes === 1,
    "RUNTIME_PAIRING_RACE",
    "Pairing state changed before the runtime token was claimed. Start again.",
    409,
  );

  return {
    schemaVersion: 1,
    status: "paired",
    workspace: row.workspace,
    installationId: row.installation_id,
    ...(runtimeCandidate === null
      ? { runtimeToken }
      : { candidateAccepted: true }),
    tokenExpiresAt,
    executor: await executorStatus(db, row.workspace, now),
    notice:
      runtimeCandidate === null
        ? "Runtime token is shown once. Store it with user-only permissions."
        : "Approved runtime credential retained only by the local client.",
  };
}

export async function inspectRuntimePairing(
  db: D1Database,
  input: { pairingId?: unknown; userCode?: unknown },
  now = Date.now(),
) {
  requireValue(
    typeof input.pairingId === "string",
    "RUNTIME_PAIRING_ID_REQUIRED",
    "Pairing ID is required.",
  );
  requireValue(
    typeof input.userCode === "string",
    "RUNTIME_PAIRING_CODE_REQUIRED",
    "Pairing code is required.",
  );
  const code = input.userCode.trim().toUpperCase();
  requireValue(
    /^[A-Z2-9]{8}$/.test(code),
    "RUNTIME_PAIRING_CODE_INVALID",
    "Pairing code is invalid.",
  );
  const row = await db
    .prepare("SELECT * FROM runtime_pairings WHERE id=?")
    .bind(input.pairingId)
    .first<any>();
  requireValue(
    row,
    "RUNTIME_PAIRING_UNKNOWN",
    "Pairing request is unknown.",
    404,
  );
  requireValue(
    row.status === "pending",
    "RUNTIME_PAIRING_NOT_PENDING",
    "Pairing request is not pending.",
    409,
  );
  requireValue(
    row.expires_at > now,
    "RUNTIME_PAIRING_EXPIRED",
    "Pairing request expired. Start again.",
    410,
  );
  requireValue(
    row.user_code_hash === (await digest(code)),
    "RUNTIME_PAIRING_CODE_MISMATCH",
    "Pairing code does not match this installation.",
    403,
  );
  return {
    schemaVersion: 1,
    status: "pending",
    pairingId: row.id,
    installationId: row.installation_id,
    label: row.label,
    platform: row.platform,
    runtimeVersion: row.runtime_version,
    sourceRevision: row.source_revision || null,
    expiresAt: row.expires_at,
  };
}

export async function approveRuntimePairing(
  db: D1Database,
  workspace: string,
  ownerActor: string,
  input: { pairingId?: unknown; userCode?: unknown },
  now = Date.now(),
) {
  requireValue(
    typeof input.pairingId === "string",
    "RUNTIME_PAIRING_ID_REQUIRED",
    "Pairing ID is required.",
  );
  requireValue(
    typeof input.userCode === "string",
    "RUNTIME_PAIRING_CODE_REQUIRED",
    "Pairing code is required.",
  );
  const code = input.userCode.trim().toUpperCase();
  requireValue(
    /^[A-Z2-9]{8}$/.test(code),
    "RUNTIME_PAIRING_CODE_INVALID",
    "Pairing code is invalid.",
  );

  const row = await db
    .prepare("SELECT * FROM runtime_pairings WHERE id=?")
    .bind(input.pairingId)
    .first<any>();
  requireValue(
    row,
    "RUNTIME_PAIRING_UNKNOWN",
    "Pairing request is unknown.",
    404,
  );
  requireValue(
    row.status === "pending",
    "RUNTIME_PAIRING_NOT_PENDING",
    "Pairing request is not pending.",
    409,
  );
  requireValue(
    row.expires_at > now,
    "RUNTIME_PAIRING_EXPIRED",
    "Pairing request expired. Start again.",
    410,
  );
  requireValue(
    row.user_code_hash === (await digest(code)),
    "RUNTIME_PAIRING_CODE_MISMATCH",
    "Pairing code does not match this installation.",
    403,
  );

  const updated = await db
    .prepare(
      `UPDATE runtime_pairings
       SET status='approved',workspace=?,approved_by=?,approved_at=?
       WHERE id=? AND status='pending' AND expires_at>?`,
    )
    .bind(workspace, ownerActor, now, input.pairingId, now)
    .run();
  requireValue(
    updated.meta.changes === 1,
    "RUNTIME_PAIRING_RACE",
    "Pairing request changed before approval.",
    409,
  );
  return {
    schemaVersion: 1,
    status: "approved",
    pairingId: input.pairingId,
    installationId: row.installation_id,
    label: row.label,
    platform: row.platform,
    runtimeVersion: row.runtime_version,
  };
}

export async function authenticateRuntime(
  request: Request,
  db: D1Database,
  now = Date.now(),
): Promise<RuntimeAuth> {
  const raw = bearer(request);
  const tokenHash = await digest(raw);
  const row = await db
    .prepare(
      `SELECT workspace,installation_id,status,token_expires_at
       FROM runtime_installations WHERE token_hash=?`,
    )
    .bind(tokenHash)
    .first<any>();
  requireValue(
    row && row.status === "active" && row.token_expires_at > now,
    "RUNTIME_UNAUTHENTICATED",
    "Runtime token is invalid, expired or revoked.",
    401,
  );
  await assertWorkspaceNotDeleted(db, row.workspace);
  await db
    .prepare(
      "UPDATE runtime_installations SET last_seen_at=? WHERE token_hash=?",
    )
    .bind(now, tokenHash)
    .run();
  return {
    workspace: row.workspace,
    installationId: row.installation_id,
    tokenHash,
  };
}

export async function listRuntimeInstallations(
  db: D1Database,
  workspace: string,
) {
  const rows = await db
    .prepare(
      `SELECT installation_id,label,platform,runtime_version,source_revision,status,
              created_at,approved_at,token_expires_at,last_seen_at,revoked_at
       FROM runtime_installations WHERE workspace=? ORDER BY approved_at DESC`,
    )
    .bind(workspace)
    .all();
  return rows.results;
}

export async function revokeRuntimeInstallation(
  db: D1Database,
  workspace: string,
  installation: string,
  now = Date.now(),
) {
  const id = installationId(installation);
  const executor = await executorStatus(db, workspace, now);
  requireValue(
    executor.activeInstallationId !== id,
    "RUNTIME_EXECUTOR_ACTIVE",
    "Deactivate or move executor authority before revoking the active installation.",
    409,
  );
  const result = await db
    .prepare(
      `UPDATE runtime_installations SET status='revoked',revoked_at=?
       WHERE workspace=? AND installation_id=? AND status='active'
         AND NOT EXISTS (SELECT 1 FROM workspace_executors e
           WHERE e.workspace=runtime_installations.workspace
             AND e.active_installation_id=runtime_installations.installation_id)`,
    )
    .bind(now, workspace, id)
    .run();
  if (
    !result.meta.changes &&
    (await executorStatus(db, workspace)).activeInstallationId === id
  )
    throw new Fault(
      "RUNTIME_EXECUTOR_ACTIVE",
      "Executor authority changed before revocation. Review again.",
      409,
    );
  requireValue(
    result.meta.changes === 1,
    "RUNTIME_INSTALLATION_NOT_ACTIVE",
    "Installation is not active.",
    404,
  );
  return { revoked: true, installationId: id };
}

export async function executorStatus(
  db: D1Database,
  workspace: string,
  now = Date.now(),
): Promise<ExecutorState> {
  await db
    .prepare(
      `INSERT INTO workspace_executors
       (workspace,executor_mode,active_installation_id,authority_generation,lease_expires_at,updated_at,reason)
       VALUES (?,'hosted',NULL,1,NULL,?,'default hosted executor')
       ON CONFLICT(workspace) DO NOTHING`,
    )
    .bind(workspace, now)
    .run();
  const row = await db
    .prepare("SELECT * FROM workspace_executors WHERE workspace=?")
    .bind(workspace)
    .first<any>();
  requireValue(
    row,
    "RUNTIME_EXECUTOR_STATE_MISSING",
    "Executor state is unavailable.",
    500,
  );
  const transition = await db
    .prepare(
      "SELECT purpose,source_installation_id,review_sha256 FROM runtime_transitions WHERE workspace=? AND generation=? AND installation_id=?",
    )
    .bind(
      workspace,
      Number(row.authority_generation),
      row.active_installation_id || "",
    )
    .first<{
      purpose: "migrate" | "recover";
      source_installation_id: string;
      review_sha256: string;
    }>();
  return {
    ...(transition
      ? {
          transition: {
            purpose: transition.purpose,
            sourceInstallationId: transition.source_installation_id,
            reviewSha256: transition.review_sha256,
          },
        }
      : {}),
    workspace,
    executorMode: row.executor_mode,
    executorStatus: row.executor_status || "active",
    ...(row.active_installation_id
      ? { activeInstallationId: row.active_installation_id }
      : {}),
    authorityGeneration: Number(row.authority_generation),
    ...(row.lease_expires_at
      ? { leaseExpiresAt: Number(row.lease_expires_at) }
      : {}),
    updatedAt: Number(row.updated_at),
    ...(row.reason ? { reason: String(row.reason) } : {}),
  };
}

export async function executorExternalBlockers(
  db: D1Database,
  workspace: string,
) {
  const [effects, containers, quarantine] = await Promise.all([
    db
      .prepare(
        "SELECT status,count(*) AS count FROM external_effects WHERE workspace=? AND status IN ('intent','uncertain') GROUP BY status",
      )
      .bind(workspace)
      .all<{ status: string; count: number }>(),
    db
      .prepare(
        "SELECT status,count(*) AS count FROM external_containers WHERE workspace=? AND status IN ('intent','uncertain') GROUP BY status",
      )
      .bind(workspace)
      .all<{ status: string; count: number }>(),
    db
      .prepare(
        "SELECT publishing_quarantined FROM workspace_controls WHERE workspace=?",
      )
      .bind(workspace)
      .first<{ publishing_quarantined: number }>(),
  ]);
  const blockers: string[] = [];
  if (quarantine?.publishing_quarantined === 1)
    blockers.push("workspace_recovery_quarantined");
  for (const row of effects.results || [])
    if (Number(row.count || 0) > 0)
      blockers.push(`external_effect_${row.status}`);
  for (const row of containers.results || [])
    if (Number(row.count || 0) > 0)
      blockers.push(`external_container_${row.status}`);
  return [...new Set(blockers)].sort();
}

export async function setExecutor(
  db: D1Database,
  workspace: string,
  input: {
    mode: "hosted" | "local";
    installationId?: string;
    reason: string;
    purpose?: "handoff" | "migrate" | "recover";
    sourceInstallationId?: string;
    recoveryReviewSha256?: string;
  },
  now = Date.now(),
  reviewedGeneration?: number,
) {
  const current = await executorStatus(db, workspace, now);
  requireValue(
    reviewedGeneration === undefined ||
      (Number.isSafeInteger(reviewedGeneration) &&
        reviewedGeneration >= 1 &&
        reviewedGeneration === current.authorityGeneration),
    "RUNTIME_EXECUTOR_REVIEW_CHANGED",
    "Executor authority changed after review. Preview again.",
    409,
  );
  const reason = cleanLabel(input.reason, "Executor transition reason", 240);
  requireValue(
    !(
      current.executorMode === "local" &&
      current.executorStatus === "active" &&
      Number(current.leaseExpiresAt || 0) > now &&
      (input.mode !== "local" ||
        input.installationId?.toLowerCase() !== current.activeInstallationId)
    ),
    "RUNTIME_EXECUTOR_DEACTIVATION_REQUIRED",
    "The active local runtime must self-fence or let its lease expire before executor authority can move.",
    409,
  );
  let targetInstallation: string | null = null;
  if (input.mode === "local") {
    targetInstallation = installationId(input.installationId);
    const installation = await db
      .prepare(
        "SELECT installation_id FROM runtime_installations WHERE workspace=? AND installation_id=? AND status='active' AND token_expires_at>?",
      )
      .bind(workspace, targetInstallation, now)
      .first();
    requireValue(
      installation,
      "RUNTIME_INSTALLATION_NOT_READY",
      "Target runtime installation is not active.",
      409,
    );
  }

  const recovery = input.purpose === "migrate" || input.purpose === "recover";
  if (recovery) {
    requireValue(
      input.mode === "local" &&
        input.sourceInstallationId &&
        installationId(input.sourceInstallationId) !== targetInstallation &&
        /^[a-f0-9]{64}$/.test(input.recoveryReviewSha256 || ""),
      "RUNTIME_RECOVERY_REVIEW_REQUIRED",
      "Recovery/migration requires a newly paired target, source installation and exact local review digest.",
      409,
    );
    const source = await db
      .prepare(
        "SELECT installation_id FROM runtime_installations WHERE workspace=? AND installation_id=?",
      )
      .bind(workspace, installationId(input.sourceInstallationId))
      .first();
    requireValue(
      source &&
        (!current.activeInstallationId ||
          current.activeInstallationId === input.sourceInstallationId),
      "RUNTIME_RECOVERY_SOURCE_MISMATCH",
      "Recovery source does not match the workspace's prior executor.",
      409,
    );
  }
  const nextGeneration = current.authorityGeneration + 1;
  // Evaluate the deadline and installation at mutation time, including the time spent in the D1 queue.
  const statement = db
    .prepare(
      `UPDATE workspace_executors
       SET executor_mode=?, active_installation_id=?, authority_generation=?,
           lease_expires_at=CASE WHEN ? IS NULL THEN NULL ELSE MIN(?,(
             SELECT token_expires_at FROM runtime_installations i
             WHERE i.workspace=workspace_executors.workspace AND i.installation_id=?)) END,
           updated_at=?, reason=?, executor_status='active'
       WHERE workspace=? AND authority_generation=?
         AND NOT (executor_mode='local' AND executor_status='active' AND
           COALESCE(lease_expires_at,0)>? AND (?<>'local' OR active_installation_id IS NOT ?))
         AND (?<>'local' OR (? > unixepoch('subsec')*1000 AND EXISTS(
            SELECT 1 FROM runtime_installations i WHERE i.workspace=workspace_executors.workspace
              AND i.installation_id=? AND i.status='active'
              AND i.token_expires_at>MAX(?,unixepoch('subsec')*1000))))
         AND NOT EXISTS (SELECT 1 FROM runtime_transitions t WHERE t.workspace=workspace_executors.workspace
              AND t.generation=?)`,
    )
    .bind(
      input.mode,
      targetInstallation,
      nextGeneration,
      targetInstallation,
      now + EXECUTOR_LEASE_MS,
      targetInstallation,
      now,
      reason,
      workspace,
      current.authorityGeneration,
      now,
      input.mode,
      targetInstallation,
      input.mode,
      now + EXECUTOR_LEASE_MS,
      targetInstallation,
      now,
      nextGeneration,
    );
  const statements = [statement];
  // Only this batch's winning UPDATE may produce a transition. An insert failure must abort it.
  if (recovery)
    statements.push(
      db
        .prepare(
          `INSERT INTO runtime_transitions
       (workspace,generation,installation_id,source_installation_id,purpose,review_sha256,reviewed_at)
     SELECT ?,?,?,?,?,?,? WHERE changes()=1`,
        )
        .bind(
          workspace,
          nextGeneration,
          targetInstallation,
          installationId(input.sourceInstallationId),
          input.purpose!,
          input.recoveryReviewSha256!,
          now,
        ),
    );
  const results = await db.batch(statements);
  requireValue(
    results[0].meta.changes === 1 &&
      (!recovery || results[1].meta.changes === 1),
    "RUNTIME_EXECUTOR_TRANSITION_RACE",
    "Executor authority changed concurrently. Inspect current status and review again.",
    409,
  );
  const observed = await committedExecutor(
    db,
    workspace,
    nextGeneration,
    targetInstallation,
  );
  requireValue(
    recovery
      ? observed.transition?.purpose === input.purpose &&
          observed.transition?.sourceInstallationId ===
            installationId(input.sourceInstallationId) &&
          observed.transition?.reviewSha256 === input.recoveryReviewSha256
      : !observed.transition,
    "RUNTIME_EXECUTOR_COMMITTED_READBACK_CHANGED",
    "Committed transition evidence changed. Inspect current status before continuing.",
    409,
  );
  return observed;
}

// One joined read avoids mixing a superseded executor with a later credential or receipt.
async function committedExecutor(
  db: D1Database,
  workspace: string,
  generation: number,
  target: string | null,
  tokenHash?: string,
): Promise<ExecutorState> {
  const row = await db
    .prepare(
      `SELECT e.*, t.purpose,t.source_installation_id,t.review_sha256
     FROM workspace_executors e
     LEFT JOIN runtime_installations i ON i.workspace=e.workspace AND i.installation_id=e.active_installation_id
     LEFT JOIN runtime_transitions t ON t.workspace=e.workspace AND t.generation=e.authority_generation
       AND t.installation_id=e.active_installation_id
     WHERE e.workspace=? AND e.authority_generation=? AND e.executor_mode=?
       AND e.active_installation_id IS ? AND e.executor_status='active'
       AND (e.executor_mode='hosted' OR (i.status='active' AND (? IS NULL OR i.token_hash=?)
       AND e.lease_expires_at<=i.token_expires_at AND e.lease_expires_at>unixepoch('subsec')*1000))`,
    )
    .bind(
      workspace,
      generation,
      target ? "local" : "hosted",
      target,
      tokenHash ?? null,
      tokenHash ?? null,
    )
    .first<any>()
    .catch(() => {
      throw new Fault(
        "RUNTIME_EXECUTOR_COMMITTED_READBACK_UNAVAILABLE",
        "The update committed. Inspect current authority before continuing.",
        409,
      );
    });
  requireValue(
    row,
    "RUNTIME_EXECUTOR_COMMITTED_READBACK_CHANGED",
    "The committed executor is no longer current. Inspect status before continuing.",
    409,
  );
  return {
    workspace,
    executorMode: row.executor_mode,
    executorStatus: row.executor_status,
    authorityGeneration: generation,
    updatedAt: row.updated_at,
    reason: row.reason,
    ...(target
      ? { activeInstallationId: target, leaseExpiresAt: row.lease_expires_at }
      : {}),
    ...(row.purpose
      ? {
          transition: {
            purpose: row.purpose,
            sourceInstallationId: row.source_installation_id,
            reviewSha256: row.review_sha256,
          },
        }
      : {}),
  };
}

export async function renewExecutorLease(
  db: D1Database,
  auth: RuntimeAuth,
  generation: number,
  now = Date.now(),
) {
  requireValue(
    Number.isInteger(generation) && generation >= 1,
    "RUNTIME_GENERATION_INVALID",
    "Authority generation is invalid.",
  );
  const result = await db
    .prepare(
      `UPDATE workspace_executors
       SET lease_expires_at=MIN(MAX(COALESCE(lease_expires_at,0),?),(
          SELECT token_expires_at FROM runtime_installations i WHERE i.workspace=workspace_executors.workspace
          AND i.installation_id=workspace_executors.active_installation_id)),
           updated_at=MAX(updated_at,?)
       WHERE workspace=? AND executor_mode='local' AND executor_status='active'
         AND active_installation_id=? AND authority_generation=? AND ?>unixepoch('subsec')*1000
         AND EXISTS(SELECT 1 FROM runtime_installations i WHERE i.workspace=workspace_executors.workspace
            AND i.installation_id=workspace_executors.active_installation_id AND i.status='active'
            AND i.token_hash=? AND i.token_expires_at>MAX(?,unixepoch('subsec')*1000))`,
    )
    .bind(
      now + EXECUTOR_LEASE_MS,
      now,
      auth.workspace,
      auth.installationId,
      generation,
      now + EXECUTOR_LEASE_MS,
      auth.tokenHash,
      now,
    )
    .run();
  requireValue(
    result.meta.changes === 1,
    "RUNTIME_EXECUTOR_FENCED",
    "This installation no longer owns the current executor generation.",
    409,
  );
  return committedExecutor(
    db,
    auth.workspace,
    generation,
    auth.installationId,
    auth.tokenHash,
  );
}

export async function requireLocalExecutor(
  db: D1Database,
  auth: RuntimeAuth,
  generation: number,
  now = Date.now(),
) {
  const executor = await executorStatus(db, auth.workspace, now);
  requireValue(
    executor.executorMode === "local" &&
      executor.executorStatus === "active" &&
      executor.activeInstallationId === auth.installationId &&
      executor.authorityGeneration === generation &&
      Number(executor.leaseExpiresAt || 0) > now,
    "RUNTIME_EXECUTOR_FENCED",
    "This runtime is not the current leased executor. No provider effect was attempted.",
    409,
  );
  return executor;
}

export async function selfFenceLocalExecutor(
  db: D1Database,
  auth: RuntimeAuth,
  generation: number,
  reasonValue: string,
  now = Date.now(),
) {
  requireValue(
    Number.isInteger(generation) && generation >= 1,
    "RUNTIME_GENERATION_INVALID",
    "Authority generation is invalid.",
  );
  const reason = cleanLabel(reasonValue, "Executor deactivation reason", 240);
  const current = await executorStatus(db, auth.workspace, now);
  requireValue(
    current.executorMode === "local" &&
      current.executorStatus === "active" &&
      current.activeInstallationId === auth.installationId &&
      current.authorityGeneration === generation,
    "RUNTIME_EXECUTOR_FENCED",
    "This installation no longer owns the current active executor generation.",
    409,
  );
  const nextGeneration = current.authorityGeneration + 1;
  const updated = await db
    .prepare(
      `UPDATE workspace_executors
       SET executor_status='inactive',authority_generation=?,lease_expires_at=NULL,
           updated_at=?,reason=?
       WHERE workspace=? AND executor_mode='local' AND executor_status='active'
         AND active_installation_id=? AND authority_generation=?`,
    )
    .bind(
      nextGeneration,
      now,
      reason,
      auth.workspace,
      auth.installationId,
      current.authorityGeneration,
    )
    .run();
  requireValue(
    updated.meta.changes === 1,
    "RUNTIME_EXECUTOR_TRANSITION_RACE",
    "Executor authority changed concurrently. Inspect status before continuing.",
    409,
  );
  return executorStatus(db, auth.workspace, now);
}

export async function requireHostedExecutor(
  db: D1Database,
  workspace: string,
  now = Date.now(),
) {
  const executor = await executorStatus(db, workspace, now);
  requireValue(
    executor.executorMode === "hosted" && executor.executorStatus === "active",
    "LOCAL_RUNTIME_EXECUTOR_ACTIVE",
    "This workspace is owned by a local PostSteward runtime. Hosted consequence operations are fenced.",
    409,
  );
  return executor;
}
