import { activationCandidate, type ActivationContext } from "./activation.ts";
import { currentPeriod } from "./commercial.ts";
import { Fault, requireValue, digest } from "./common.ts";
import type {
  Credential,
  ProviderAPI,
  PublicationContext,
  Published,
} from "./providers.ts";
import type { Actor, Delivery, Identity, Provider } from "./types.ts";

export type EffectStatus =
  "intent" | "uncertain" | "created" | "verified" | "unverified";
type ContainerEffectStatus = "intent" | "uncertain" | "created";

interface EffectRow {
  workspace: string;
  fingerprint: string;
  delivery_id: string;
  binding_digest?: string;
  provider: Provider;
  text_digest: string;
  status: EffectStatus;
  claim_id?: string;
  post_id?: string;
  url?: string;
  reason?: string;
  created_at: number;
  updated_at: number;
}
interface ContainerEffectRow {
  workspace: string;
  fingerprint: string;
  delivery_id: string;
  binding_digest?: string;
  status: ContainerEffectStatus;
  container_id?: string;
  reason?: string;
  created_at: number;
  updated_at: number;
}

export function deliveryBinding(d: Delivery) {
  return digest({
    delivery: d.id,
    provider: d.provider,
    account: d.account,
    binding: d.binding,
    identity: d.identity.id,
    text: d.text,
    textDigest: d.digest,
    fingerprint: d.fingerprint,
  });
}

function demandFrozenText(delivery: Delivery, context?: PublicationContext) {
  requireValue(
    !context || context.text === delivery.text,
    "EXTERNAL_EFFECT_FENCE_MISMATCH",
    "Provider content differs from the frozen publication.",
    409,
  );
}

function knownNoEffect(error: unknown) {
  // A write receiving 429 may already have reached the provider. Unlike a
  // definite validation rejection, it cannot release the durable effect fence.
  // Keep it uncertain until independent readback resolves the consequence.
  return (
    error instanceof Fault &&
    (error.code === "CONTAINER_REQUIRED" ||
      [
        "SERVICE_LIMIT",
        // Only the pre-fetch sponsor reservation raises these faults.
        "SPONSOR_SCOPE",
        "SPONSOR_LIMIT",
        "PROVIDER_FUNDING_REQUIRED",
        "PROVIDER_FUNDING_UNAVAILABLE",
        "PROVIDER_TARIFF_UNKNOWN",
        "PROVIDER_AUTHORITY_INVALID",
      ].includes(error.code) ||
      /^PROVIDER_HTTP_(400|401|403|404|422)$/.test(error.code))
  );
}
function safeReason(error: unknown) {
  return error instanceof Fault ? error.code : "UNKNOWN_AFTER_WRITE_FENCE";
}
function event(name: string, fields: Record<string, unknown>) {
  console.warn(JSON.stringify({ event: name, ...fields }));
}

export async function workspaceQuarantined(db: D1Database, workspace: string) {
  const row = await db
    .prepare(
      `SELECT CASE WHEN c.publishing_quarantined=1 OR
       EXISTS(SELECT 1 FROM workspace_recovery_plans WHERE workspace=?1 AND state IN ('prepared','armed')) OR
       EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?1)
       THEN 1 ELSE 0 END AS publishing_quarantined,c.reason,c.quarantined_at,c.updated_at
       FROM (SELECT ?1 AS workspace) w LEFT JOIN workspace_controls c ON c.workspace=w.workspace`,
    )
    .bind(workspace)
    .first<{
      publishing_quarantined: number;
      reason?: string;
      quarantined_at?: number;
      updated_at: number;
    }>();
  return {
    quarantined: row?.publishing_quarantined === 1,
    reason: row?.reason || undefined,
    quarantinedAt: row?.quarantined_at || undefined,
    updatedAt: row?.updated_at || undefined,
  };
}

export async function setWorkspaceQuarantine(
  db: D1Database,
  workspace: string,
  quarantined: boolean,
  reason: string,
  now = Date.now(),
) {
  requireValue(
    typeof reason === "string" &&
      reason.trim().length >= 3 &&
      reason.length <= 240,
    "RECOVERY_REASON_REQUIRED",
    "Supply a concise recovery reason.",
    400,
  );
  const nonce = crypto.randomUUID();
  await db
    .prepare(
      "INSERT INTO workspace_controls(workspace,publishing_quarantined,reason,quarantined_at,updated_at,gate_nonce) VALUES (?,?,?,?,?,?) ON CONFLICT(workspace) DO UPDATE SET gate_nonce=excluded.gate_nonce,publishing_quarantined=excluded.publishing_quarantined,reason=excluded.reason,quarantined_at=excluded.quarantined_at,updated_at=excluded.updated_at",
    )
    .bind(
      workspace,
      quarantined ? 1 : 0,
      reason.trim(),
      quarantined ? now : null,
      now,
      nonce,
    )
    .run();
  event(
    quarantined
      ? "workspace_recovery_quarantined"
      : "workspace_recovery_resumed",
    {
      workspace,
      at: now,
    },
  );
  return { ...(await workspaceQuarantined(db, workspace)), nonce };
}

export async function effectSummary(db: D1Database, workspace: string) {
  const [rows, containers] = await Promise.all([
    db
      .prepare(
        "SELECT status,count(*) AS count FROM external_effects WHERE workspace=? GROUP BY status",
      )
      .bind(workspace)
      .all<{ status: EffectStatus; count: number }>(),
    db
      .prepare(
        "SELECT status,count(*) AS count FROM external_containers WHERE workspace=? GROUP BY status",
      )
      .bind(workspace)
      .all<{ status: ContainerEffectStatus; count: number }>(),
  ]);
  const counts: Record<EffectStatus, number> = {
    intent: 0,
    uncertain: 0,
    created: 0,
    verified: 0,
    unverified: 0,
  };
  const containerCounts: Record<ContainerEffectStatus, number> = {
    intent: 0,
    uncertain: 0,
    created: 0,
  };
  for (const row of rows.results || [])
    counts[row.status] = Number(row.count || 0);
  for (const row of containers.results || [])
    containerCounts[row.status] = Number(row.count || 0);
  return {
    ...counts,
    containerIntent: containerCounts.intent,
    containerUncertain: containerCounts.uncertain,
    containerCreated: containerCounts.created,
  };
}

/**
 * External-effect fences live in D1 rather than inside a workspace Durable
 * Object. Restoring workspace state therefore cannot erase knowledge of a
 * Threads container or a provider publication and silently replay either.
 */
export class EffectLedgerProviders implements ProviderAPI {
  constructor(
    private inner: ProviderAPI,
    private db: D1Database,
    private workspace: string,
    private now: () => number = Date.now,
    private activation: ActivationContext = {},
  ) {}

  identity(
    provider: Provider,
    credential: Credential,
    actorUrn?: string,
    initiator?: Actor,
  ): Promise<Identity> {
    return this.inner.identity(provider, credential, actorUrn, initiator);
  }
  containerStatus(id: string, credential: Credential): Promise<string> {
    return this.inner.containerStatus(id, credential);
  }
  metrics(delivery: Delivery, credential: Credential): Promise<unknown> {
    return this.inner.metrics(delivery, credential);
  }

  private existing(delivery: Delivery) {
    return this.db
      .prepare(
        "SELECT * FROM external_effects WHERE workspace=? AND fingerprint=?",
      )
      .bind(this.workspace, delivery.fingerprint)
      .first<EffectRow>();
  }
  private existingContainer(delivery: Delivery) {
    return this.db
      .prepare(
        "SELECT * FROM external_containers WHERE workspace=? AND fingerprint=?",
      )
      .bind(this.workspace, delivery.fingerprint)
      .first<ContainerEffectRow>();
  }
  private async assertNotQuarantined() {
    const control = await workspaceQuarantined(this.db, this.workspace);
    requireValue(
      !control.quarantined,
      "RECOVERY_QUARANTINED",
      "Workspace is in recovery quarantine; provider writes are disabled.",
      409,
    );
  }

  async createContainer(
    delivery: Delivery,
    credential: Credential,
    context?: PublicationContext,
  ): Promise<string> {
    demandFrozenText(delivery, context);
    await this.assertNotQuarantined();
    const binding = await deliveryBinding(delivery);
    const now = this.now();
    const inserted = await this.db
      .prepare(
        "INSERT INTO external_containers(workspace,fingerprint,delivery_id,binding_digest,status,created_at,updated_at) SELECT ?,?,?,?,'intent',?,? WHERE COALESCE((SELECT publishing_quarantined FROM workspace_controls WHERE workspace=?),0)=0 AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?) AND NOT EXISTS (SELECT 1 FROM workspace_recovery_plans WHERE workspace=? AND state IN ('prepared','armed')) ON CONFLICT(workspace,fingerprint) DO NOTHING",
      )
      .bind(
        this.workspace,
        delivery.fingerprint,
        delivery.id,
        binding,
        now,
        now,
        this.workspace,
        this.workspace,
        this.workspace,
      )
      .run();
    if (inserted.meta.changes !== 1) {
      const control = await workspaceQuarantined(this.db, this.workspace);
      requireValue(
        !control.quarantined,
        "RECOVERY_QUARANTINED",
        "Workspace entered recovery quarantine before the Threads container intent was acquired.",
        409,
      );
      const prior = await this.existingContainer(delivery);
      requireValue(
        prior &&
          prior.binding_digest === binding &&
          prior.delivery_id === delivery.id,
        "AMBIGUOUS_PROVIDER_WRITE",
        "Threads container fence exists but its evidence is unavailable. Do not recreate it.",
        502,
      );
      if (prior.container_id) return prior.container_id;
      throw new Fault(
        "AMBIGUOUS_PROVIDER_WRITE",
        "An earlier Threads container write is unresolved. Do not recreate it.",
        502,
      );
    }
    try {
      const containerId = await this.inner.createContainer(
        delivery,
        credential,
        context,
      );
      const settled = await this.db
        .prepare(
          "UPDATE external_containers SET status='created',container_id=?,reason=NULL,updated_at=? WHERE workspace=? AND fingerprint=? AND delivery_id=? AND binding_digest=? AND container_id IS NULL AND status IN ('intent','uncertain')",
        )
        .bind(
          containerId,
          this.now(),
          this.workspace,
          delivery.fingerprint,
          delivery.id,
          binding,
        )
        .run();
      requireValue(
        settled.meta.changes === 1,
        "AMBIGUOUS_PROVIDER_WRITE",
        "The provider returned but its durable receipt could not be confirmed. Do not resend.",
        502,
      );
      return containerId;
    } catch (error) {
      if (knownNoEffect(error)) {
        await this.db
          .prepare(
            "DELETE FROM external_containers WHERE workspace=? AND fingerprint=? AND status='intent' AND container_id IS NULL",
          )
          .bind(this.workspace, delivery.fingerprint)
          .run();
      } else {
        const reason = safeReason(error);
        await this.db
          .prepare(
            "UPDATE external_containers SET status='uncertain',reason=?,updated_at=? WHERE workspace=? AND fingerprint=? AND status='intent'",
          )
          .bind(reason, this.now(), this.workspace, delivery.fingerprint)
          .run();
        event("external_container_uncertain", {
          workspace: this.workspace,
          delivery: delivery.id,
          reason,
        });
      }
      throw error;
    }
  }

  async publish(
    delivery: Delivery,
    credential: Credential,
    context?: PublicationContext,
  ): Promise<Published> {
    demandFrozenText(delivery, context);
    await this.assertNotQuarantined();
    const binding = await deliveryBinding(delivery);
    if (delivery.provider === "threads") {
      const container = await this.existingContainer(delivery);
      requireValue(
        container &&
          container.status === "created" &&
          !!delivery.containerId &&
          container.container_id === delivery.containerId &&
          container.delivery_id === delivery.id &&
          container.binding_digest === binding,
        "EXTERNAL_CONTAINER_MISMATCH",
        "Threads publication requires this delivery's exact completed container.",
        409,
      );
    }
    // Use the entitlement clock for intent, provider acknowledgement and first readback.
    const inserted = await this.db
      .prepare(
        `INSERT INTO external_effects(workspace,fingerprint,delivery_id,provider,text_digest,binding_digest,status,claim_id,created_at,updated_at,published_at,
          activation_invoice,activation_release,activation_role,activation_proof)
        SELECT ?,?,?,?,?,?,'intent',?,CAST(unixepoch('subsec')*1000 AS INTEGER),CAST(unixepoch('subsec')*1000 AS INTEGER),NULL,
          CASE WHEN ?12 IS NOT 'sponsored' THEN (SELECT invoice FROM (${currentPeriod})) END,
          ?11, CASE WHEN ?12='owner' AND NOT EXISTS (
            SELECT 1 FROM principals WHERE workspace=?1 AND subject=?13
          ) THEN NULL ELSE ?12 END,
          CASE WHEN ?12 IN ('agent','external_producer') AND EXISTS (
            SELECT 1 FROM grants g WHERE g.workspace=?1 AND g.actor=?13 AND g.token_hash=?14
            AND g.revoked_at IS NULL AND g.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)
            AND (SELECT count(DISTINCT value) FROM json_each(CASE WHEN json_valid(g.scopes) THEN CASE WHEN json_type(g.scopes)='array' THEN g.scopes ELSE '[]' END
              ELSE '[]' END) WHERE value IN (SELECT value FROM json_each(?15)))=json_array_length(?15)
          ) THEN ?16 END
        WHERE COALESCE((SELECT publishing_quarantined FROM workspace_controls WHERE workspace=?8),0)=0
          AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?9)
          AND NOT EXISTS (SELECT 1 FROM workspace_recovery_plans WHERE workspace=?10 AND state IN ('prepared','armed'))
        ON CONFLICT(workspace,fingerprint) DO NOTHING`,
      )
      .bind(
        this.workspace,
        delivery.fingerprint,
        delivery.id,
        delivery.provider,
        delivery.digest,
        binding,
        delivery.claimId || null,
        this.workspace,
        this.workspace,
        this.workspace,
        ...(await activationCandidate(this.workspace, delivery, binding, this.activation)),
      )
      .run();
    if (inserted.meta.changes !== 1) {
      const control = await workspaceQuarantined(this.db, this.workspace);
      requireValue(
        !control.quarantined,
        "RECOVERY_QUARANTINED",
        "Workspace entered recovery quarantine before the publication intent was acquired.",
        409,
      );
      const prior = await this.existing(delivery);
      requireValue(
        prior &&
          prior.delivery_id === delivery.id &&
          prior.binding_digest === binding &&
          prior.provider === delivery.provider &&
          prior.text_digest === delivery.digest,
        "EXTERNAL_EFFECT_FENCE_MISMATCH",
        "External-effect fence exists but does not match this delivery. Do not resubmit.",
        409,
      );
      if (prior.post_id)
        return {
          id: prior.post_id,
          ...(prior.url ? { url: prior.url } : {}),
        };
      throw new Fault(
        "AMBIGUOUS_PROVIDER_WRITE",
        "An earlier provider-write fence exists without a durable provider ID. Do not resubmit.",
        502,
      );
    }
    try {
      const published = await this.inner.publish(delivery, credential, context);
      // This timestamp is persisted only after a provider-accepted write,
      // never at the earlier intent fence or after a later verification.
      const settled = await this.db
        .prepare(
          "UPDATE external_effects SET status='created',post_id=?,url=?,reason=NULL,published_at=CAST(unixepoch('subsec')*1000 AS INTEGER),updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE workspace=? AND fingerprint=? AND delivery_id=? AND binding_digest=? AND post_id IS NULL AND status IN ('intent','uncertain')",
        )
        .bind(
          published.id,
          published.url || null,
          this.workspace,
          delivery.fingerprint,
          delivery.id,
          binding,
        )
        .run();
      requireValue(
        settled.meta.changes === 1,
        "AMBIGUOUS_PROVIDER_WRITE",
        "The provider returned but its durable receipt could not be confirmed. Do not resend.",
        502,
      );
      return published;
    } catch (error) {
      if (knownNoEffect(error)) {
        await this.db
          .prepare(
            "DELETE FROM external_effects WHERE workspace=? AND fingerprint=? AND status='intent' AND post_id IS NULL",
          )
          .bind(this.workspace, delivery.fingerprint)
          .run();
      } else {
        const reason = safeReason(error);
        await this.db
          .prepare(
            "UPDATE external_effects SET status='uncertain',reason=?,updated_at=? WHERE workspace=? AND fingerprint=? AND status='intent'",
          )
          .bind(reason, this.now(), this.workspace, delivery.fingerprint)
          .run();
        event("external_effect_uncertain", {
          workspace: this.workspace,
          delivery: delivery.id,
          provider: delivery.provider,
          reason,
        });
      }
      throw error;
    }
  }

  async verify(delivery: Delivery, credential: Credential) {
    const prior = await this.existing(delivery);
    const binding = await deliveryBinding(delivery);
    if (prior)
      requireValue(
        prior.post_id &&
          prior.post_id === delivery.postId &&
          prior.provider === delivery.provider &&
          prior.delivery_id === delivery.id &&
          prior.text_digest === delivery.digest &&
          prior.binding_digest === binding,
        "EXTERNAL_EFFECT_FENCE_MISMATCH",
        "Readback does not match the immutable provider effect.",
        409,
      );
    const result = await this.inner.verify(delivery, credential);
    if (!prior) return result; // Independent read-only lookup has no linked ledger entry.
    const changed = await this.db
      .prepare(
        // Only the matching effect can be updated. A read begun before a
        // successful recovery may finish later, so protect that evidence in
        // the statement itself rather than trusting the pre-fetch snapshot.
        `UPDATE external_effects SET
          status=CASE WHEN status='verified' THEN status ELSE ? END,
          url=CASE WHEN status='verified' THEN url ELSE COALESCE(?,url) END,
          reason=CASE WHEN status='verified' THEN reason ELSE ? END,
          updated_at=CASE WHEN status='verified' THEN updated_at ELSE CAST(unixepoch('subsec')*1000 AS INTEGER) END,
          first_verified_at=COALESCE(first_verified_at,CASE WHEN ?=1 THEN CAST(unixepoch('subsec')*1000 AS INTEGER) END)
         WHERE workspace=? AND fingerprint=? AND delivery_id=? AND post_id=?
           AND provider=? AND text_digest=? AND binding_digest=?`,
      )
      .bind(
        result.verified ? "verified" : "unverified",
        result.url || null,
        result.verified ? null : "READBACK_NOT_MATCHED",
        result.verified ? 1 : 0,
        this.workspace,
        delivery.fingerprint,
        delivery.id,
        delivery.postId!,
        delivery.provider,
        delivery.digest,
        binding,
      )
      .run();
    requireValue(
      changed.meta.changes === 1,
      "EXTERNAL_EFFECT_FENCE_MISMATCH",
      "Effect changed during readback.",
      409,
    );
    return result;
  }
}
