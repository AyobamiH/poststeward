import { currentPeriod, plans } from "./commercial.ts";
import { Fault, requireValue } from "./common.ts";
import type { Delivery } from "./types.ts";

type Effect = Pick<Delivery, "fingerprint" | "id" | "digest" | "postId">;
const clock = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
const limit = (name: "provider" | "deliveries") => `min(
  CASE p.plan WHEN 'professional' THEN ${plans.professional[name]} ELSE ${plans.autonomous[name]} END,
  coalesce((SELECT cap FROM service_limits WHERE workspace=p.workspace AND meter='${name}'),${plans.autonomous[name]}))`;
const used = (name: "provider" | "deliveries") =>
  `coalesce((SELECT used FROM service_usage WHERE invoice=p.invoice AND meter='${name}'),0)`;

// D1 batch is transactional. Only the winning insert can drive any of the
// four counter writes. An error rolls them all back before provider I/O.
export async function fundPublication(
  db: D1Database,
  workspace: string,
  effect: Effect,
  writeKey: string,
  readKey: string,
  grant: string | null,
  tariff: string,
  write: number,
  read: number,
) {
  const id = crypto.randomUUID();
  const available = (op: "create" | "verify", key: string, amount: string) => `(
 SELECT a.allocation FROM current_provider_funds a
 WHERE a.workspace=?1 AND a.payer_ref=p.customer AND a.operation='x.${op}'
 AND a.principal_digest=${key} AND a.tariff=?5 AND a.expires_at>${clock}+60000
 AND a.funded_usd_micros >= ${amount}+coalesce((SELECT max(cumulative_usd_micros)
 FROM provider_reservations WHERE allocation=a.allocation),0)
 ORDER BY a.expires_at,a.allocation LIMIT 1)`;
  const acquire = db
    .prepare(
      `WITH period AS (${currentPeriod}), choice AS (
 SELECT p.invoice,${available("create", "?3", "?6")} AS w,${available("verify", "?4", "?7")} AS r
 FROM period p WHERE p.ends>${clock}+60000 AND p.checked>${clock}-7140000
 AND ${used("provider")}+2<=${limit("provider")} AND ${used("deliveries")}+1<=${limit("deliveries")}
 AND (?8 IS NULL OR EXISTS(SELECT 1 FROM grants WHERE workspace=?1 AND token_hash=?8 AND revoked_at IS NULL AND expires_at>${clock}))
 AND EXISTS(SELECT 1 FROM external_effects WHERE workspace=?1 AND fingerprint=?9 AND delivery_id=?10
   AND text_digest=?11 AND provider='x' AND status='intent' AND post_id IS NULL)
 AND NOT EXISTS(SELECT 1 FROM workspace_controls WHERE workspace=?1 AND publishing_quarantined=1)
 AND NOT EXISTS(SELECT 1 FROM workspace_recovery_plans WHERE workspace=?1 AND state IN ('prepared','armed')))
 INSERT INTO funded_publications(id,workspace,fingerprint,invoice,write_allocation,read_allocation,created)
 SELECT ?2,?1,?9,invoice,w,r,${clock} FROM choice WHERE w IS NOT NULL AND r IS NOT NULL`,
    )
    .bind(
      workspace,
      id,
      writeKey,
      readKey,
      tariff,
      write,
      read,
      grant,
      effect.fingerprint,
      effect.id,
      effect.digest,
    );
  const reserve = (
    column: "write_allocation" | "read_allocation",
    amount: number,
  ) =>
    db
      .prepare(
        `
 INSERT INTO provider_reservations(attempt,allocation,reserved_usd_micros,cumulative_usd_micros,reserved_at)
 SELECT id||':${column}',${column},?2,?2+coalesce((SELECT max(cumulative_usd_micros)
 FROM provider_reservations WHERE allocation=f.${column}),0),created FROM funded_publications f WHERE id=?1`,
      )
      .bind(id, amount);
  const count = (name: string, n: number) =>
    db
      .prepare(
        `INSERT INTO service_usage(invoice,meter,used)
 SELECT invoice,?,? FROM funded_publications WHERE id=?
 ON CONFLICT(invoice,meter) DO UPDATE SET used=used+excluded.used`,
      )
      .bind(name, n, id);
  const result = await db.batch([
    acquire,
    reserve("write_allocation", write),
    reserve("read_allocation", read),
    count("provider", 2),
    count("deliveries", 1),
  ]);
  requireValue(
    result.length === 5 &&
      result.every((x) => x.success && x.meta.changes === 1),
    "PROVIDER_FUNDING_REQUIRED",
    "An X post needs active posting and readback permissions, two API calls and one delivery attempt.",
    402,
  );
}

export async function consumeReadback(
  db: D1Database,
  workspace: string,
  effect: Effect,
  readKey: string,
  grant: string | null,
  tariff: string,
) {
  if (!effect.postId) return false;
  const result = await db
    .prepare(
      `WITH period AS (${currentPeriod})
 UPDATE funded_publications SET read_started=${clock} WHERE id=(
 SELECT f.id FROM funded_publications f JOIN period p ON p.invoice=f.invoice
 JOIN current_provider_funds a ON a.allocation=f.read_allocation
 JOIN external_effects e ON e.workspace=f.workspace AND e.fingerprint=f.fingerprint
 WHERE f.workspace=?1 AND f.fingerprint=?2 AND e.delivery_id=?3 AND e.post_id=?4
 AND e.text_digest=?5 AND e.provider='x' AND f.read_started IS NULL
 AND a.workspace=?1 AND a.principal_digest=?6 AND a.operation='x.verify' AND a.tariff=?7
 AND (?8 IS NULL OR EXISTS(SELECT 1 FROM grants WHERE workspace=?1 AND token_hash=?8 AND revoked_at IS NULL AND expires_at>${clock}))
 AND ${limit("provider")}>0 AND ${used("provider")}<=${limit("provider")}
 ORDER BY f.created DESC LIMIT 1) AND read_started IS NULL`,
    )
    .bind(
      workspace,
      effect.fingerprint,
      effect.id,
      effect.postId,
      effect.digest,
      readKey,
      tariff,
      grant,
    )
    .run();
  if (!result.success)
    throw new Fault(
      "PROVIDER_FUNDING_UNAVAILABLE",
      "Cannot confirm readback funding.",
      503,
    );
  return result.meta.changes === 1;
}
