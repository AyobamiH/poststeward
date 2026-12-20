import { Fault, requireValue } from "./common.ts";
import type { Env, Store, Entitlement, Account, Profile } from "./types.ts";
import { z } from "zod";

export const plans = {
  professional: {
    requests: 5000,
    deliveries: 100,
    provider: 1500,
    source: 100,
    model: 125,
    heartbeat: 50000,
  },
  autonomous: {
    requests: 15000,
    deliveries: 300,
    provider: 4500,
    source: 600,
    model: 500,
    heartbeat: 50000,
  },
} as const;
export type Plan = keyof typeof plans;
export type Meter = keyof typeof plans.professional;
export const enforced = (env: Env) =>
  env.DEPLOY_ENV === "production" || env.COMMERCIAL_CONTROLS === "enforced";
const clock = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
export const currentPeriod = `SELECT p.* FROM service_periods p
 WHERE p.workspace=?1 AND p.starts<=${clock} AND p.ends>${clock} AND p.revoked IS NULL
 AND p.checked BETWEEN ${clock}-7200000 AND ${clock}+60000
 AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.workspace=p.workspace)
 AND 1=(SELECT count(*) FROM service_charges sc WHERE sc.invoice=p.invoice)
 AND NOT EXISTS(SELECT 1 FROM service_charges sc JOIN payment_blocks b USING(charge) WHERE sc.invoice=p.invoice)
 ORDER BY p.starts DESC LIMIT 1`;

// The equality and increment are part of one statement on the D1 primary.
// Failure consumes no capacity. A later timeout does not refund a dispatched attempt.
export async function meter(env: Env, workspace: string, name: Meter) {
  if (!enforced(env)) return;
  const result = await env.IDENTITY.prepare(
    `WITH active AS (${currentPeriod}), allowance AS (
 SELECT invoice, min(CASE plan WHEN 'professional' THEN ?3 ELSE ?4 END,
 coalesce((SELECT cap FROM service_limits WHERE workspace=?1 AND meter=?2),?4)) AS maximum FROM active)
 INSERT INTO service_usage(invoice,meter,used)
 SELECT invoice,?2,1 FROM allowance WHERE maximum>0
 ON CONFLICT(invoice,meter) DO UPDATE SET used=used+1 WHERE used<(SELECT maximum FROM allowance)`,
  )
    .bind(workspace, name, plans.professional[name], plans.autonomous[name])
    .run();
  requireValue(
    result.success && result.meta.changes === 1,
    "SERVICE_LIMIT",
    "No active paid capacity for " +
      name +
      ". Check billing and spending limits.",
    402,
  );
}
export async function revokeCharge(db: D1Database, charge: string) {
  requireValue(
    /^ch_[a-zA-Z0-9_]+$/.test(charge),
    "INVALID_CHARGE",
    "Charge ID required.",
    400,
  );
  await db.batch([
    db
      .prepare("INSERT INTO payment_blocks VALUES(?,?) ON CONFLICT DO NOTHING")
      .bind(charge, Date.now()),
    db
      .prepare(
        "UPDATE service_periods SET revoked=? WHERE invoice IN (SELECT invoice FROM service_charges WHERE charge=?)",
      )
      .bind(Date.now(), charge),
    db
      .prepare("UPDATE provider_orders SET revoked=? WHERE charge=?")
      .bind(Date.now(), charge),
    db
      .prepare(
        "UPDATE provider_allocations SET revoked_at=? WHERE allocation IN (SELECT id FROM provider_orders WHERE charge=?)",
      )
      .bind(Date.now(), charge),
  ]);
}

export async function recordPeriod(
  db: D1Database,
  workspace: string,
  plan: Plan,
  sub: any,
  customer: string,
  item: any,
  intents: any[],
  amount: number,
) {
  const invoice = sub.latest_invoice;
  const starts = item.current_period_start * 1000,
    ends = item.current_period_end * 1000;
  const now = Date.now();
  const id = (v: any) => (typeof v === "string" ? v : v?.id);
  const valid =
    typeof customer === "string" &&
    customer.length > 0 &&
    id(sub.customer) === customer &&
    id(invoice.customer) === customer &&
    typeof sub.id === "string" &&
    typeof invoice.id === "string" &&
    invoice.id.startsWith("in_") &&
    invoice.status === "paid" &&
    Number.isSafeInteger(starts) &&
    Number.isSafeInteger(ends) &&
    starts <= now &&
    ends > now &&
    invoice.amount_paid === amount &&
    invoice.currency === "gbp" &&
    sub.items.data.length === 1 &&
    item.quantity === 1 &&
    item.price.unit_amount === amount &&
    item.price.currency === "gbp" &&
    item.price.tax_behavior === "inclusive" &&
    item.price.recurring?.interval === "month" &&
    item.price.recurring?.interval_count === 1 &&
    sub.metadata?.workspace === workspace &&
    ["active", "canceled"].includes(sub.status) &&
    intents.length === 1 &&
    intents.every(
      (p) =>
        p.status === "succeeded" &&
        id(p.customer) === customer &&
        p.amount_received === amount &&
        p.currency === "gbp" &&
        p.latest_charge?.paid === true &&
        p.latest_charge.captured === true &&
        p.latest_charge.amount_captured === amount &&
        p.latest_charge.currency === "gbp" &&
        p.latest_charge.payment_intent === p.id &&
        p.latest_charge.livemode === p.livemode &&
        id(p.latest_charge.customer) === customer &&
        !p.latest_charge.refunded &&
        p.latest_charge.amount_refunded === 0 &&
        !p.latest_charge.disputed &&
        /^ch_[a-zA-Z0-9_]+$/.test(p.latest_charge.id),
    );
  requireValue(
    valid,
    "SERVICE_PAYMENT_UNVERIFIED",
    "A complete matching paid service period is required.",
    409,
  );
  const charge = intents[0].latest_charge.id;
  const out = await db.batch([
    db
      .prepare(
        `INSERT INTO service_periods(invoice,workspace,subscription,customer,plan,starts,ends,checked)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE NOT EXISTS(SELECT 1 FROM payment_blocks WHERE charge=?9)
 AND NOT EXISTS(SELECT 1 FROM service_charges WHERE charge=?9 AND invoice<>?1)
 AND NOT EXISTS(SELECT 1 FROM service_charges WHERE invoice=?1 AND charge<>?9)
 AND NOT EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?2)
 AND NOT EXISTS(SELECT 1 FROM workspace_controls WHERE workspace=?2 AND publishing_quarantined=1)
 AND NOT EXISTS(SELECT 1 FROM workspace_recovery_plans WHERE workspace=?2 AND state IN ('prepared','armed'))
 ON CONFLICT(invoice) DO UPDATE SET checked=excluded.checked WHERE revoked IS NULL
 AND workspace=excluded.workspace AND subscription=excluded.subscription AND customer=excluded.customer
 AND plan=excluded.plan AND starts=excluded.starts AND ends=excluded.ends
 AND EXISTS(SELECT 1 FROM service_charges WHERE charge=?9 AND invoice=?1)`,
      )
      .bind(
        invoice.id,
        workspace,
        sub.id,
        customer,
        plan,
        starts,
        ends,
        now,
        charge,
      ),
    db
      .prepare(
        `INSERT INTO service_charges SELECT ?1,?2 WHERE changes()=1
 AND EXISTS(SELECT 1 FROM service_periods WHERE invoice=?2 AND workspace=?3 AND revoked IS NULL)
 AND NOT EXISTS(SELECT 1 FROM payment_blocks WHERE charge=?1)
 AND NOT EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?3)
 AND NOT EXISTS(SELECT 1 FROM service_charges WHERE invoice=?2 AND charge<>?1)
 ON CONFLICT(charge) DO NOTHING`,
      )
      .bind(charge, invoice.id, workspace),
    // Transaction assertion: an orphaned period must cause an SQL constraint
    // error before D1 commits. The NULL insert is unreachable for valid data.
    db.prepare(
      "INSERT INTO service_charges(charge,invoice) SELECT NULL,?1 WHERE EXISTS(SELECT 1 FROM service_periods WHERE invoice=?1) AND NOT EXISTS(SELECT 1 FROM service_charges WHERE invoice=?1)",
    ).bind(invoice.id),
  ]);
  requireValue(
    out.length === 3 && out.every(x => x.success) && out[0].meta.changes === 1 && out[2].meta.changes === 0,
    "SERVICE_PAYMENT_BLOCKED",
    "Payment is blocked or already assigned.",
    409,
  );
}

export const control = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("limit"),
    meter: z.enum([
      "requests",
      "provider",
      "deliveries",
      "source",
      "model",
      "heartbeat",
    ]),
    cap: z.number().int().min(0).max(50000),
  }),
  z.strictObject({ action: z.literal("revoke"), id: z.uuid() }),
]);
export async function spending(env: Env, workspace: string, input?: unknown) {
  const db = env.IDENTITY;
  if (input !== undefined) {
    const data = control.safeParse(input);
    if (!data.success)
      throw new Fault("SPENDING_INPUT", "Invalid spending control.", 400);
    const x = data.data;
    if (x.action === "limit")
      await db
        .prepare(
          "INSERT INTO service_limits VALUES(?,?,?) ON CONFLICT(workspace,meter) DO UPDATE SET cap=excluded.cap",
        )
        .bind(workspace, x.meter, x.cap)
        .run();
    else
      await db.batch([
        db
          .prepare(
            "UPDATE provider_orders SET revoked=? WHERE workspace=? AND id=?",
          )
          .bind(Date.now(), workspace, x.id),
        db
          .prepare(
            "UPDATE provider_allocations SET revoked_at=? WHERE workspace=? AND allocation=?",
          )
          .bind(Date.now(), workspace, x.id),
      ]);
  }
  const current = await db
    .prepare(currentPeriod)
    .bind(workspace)
    .first<{ plan: Plan; ends: number; invoice: string }>();
  const rows = (
    await db
      .prepare("SELECT meter,cap FROM service_limits WHERE workspace=?")
      .bind(workspace)
      .all<{ meter: Meter; cap: number }>()
  ).results;
  const usage = (
    await db
      .prepare("SELECT meter,used FROM service_usage WHERE invoice=?")
      .bind(current?.invoice ?? "")
      .all<{ meter: Meter; used: number }>()
  ).results;
  const allowances = Object.keys(plans.professional).map((k) => {
    const meter = k as Meter,
      max = current ? plans[current.plan][meter] : 0;
    const cap = Math.min(max, rows.find((r) => r.meter === meter)?.cap ?? max);
    const used = usage.find((r) => r.meter === meter)?.used ?? 0;
    return {
      meter,
      used,
      cap,
      max,
      warning: used * 5 >= cap * 4,
      remaining: Math.max(0, cap - used),
    };
  });
  const providers = (
    await db
      .prepare(
        `SELECT o.id,o.operation,o.expires,o.capacity,o.revoked,o.closed,o.payment IS NOT NULL AS settled,
 EXISTS(SELECT 1 FROM current_provider_funds a WHERE a.allocation=o.id) AS available,
 coalesce((SELECT max(cumulative_usd_micros) FROM provider_reservations WHERE allocation=o.id),0) reserved
 FROM provider_orders o WHERE o.workspace=? ORDER BY created DESC LIMIT 100`,
      )
      .bind(workspace)
      .all()
  ).results;
  const agents = (
    await db
      .prepare(
        "SELECT token_hash AS id,actor AS name FROM grants WHERE workspace=? AND revoked_at IS NULL AND expires_at>? LIMIT 100",
      )
      .bind(workspace, Date.now())
      .all()
  ).results;
  const machines = (
    await db
      .prepare(
        "SELECT installation_id AS id,label AS name FROM runtime_installations WHERE workspace=? AND status='active' AND token_expires_at>? LIMIT 20",
      )
      .bind(workspace, Date.now())
      .all()
  ).results;
  return {
    agents,
    machines,
    plan: current?.plan ?? "preview",
    until: current?.ends ?? null,
    allowances,
    providers,
  };
}

export function destinationLimit(
  env: Env,
  store: Store,
  alias: string,
  now: number,
) {
  if (!enforced(env)) return;
  const e = store.get<Entitlement>("entitlement");
  requireValue(
    e && e.kind === "subscription" && !e.revoked && e.until > now,
    "SERVICE_REQUIRED",
    "A paid workspace is required to connect destinations.",
    402,
  );
  const cap = e.plan === "professional" ? 3 : 5;
  const count = store
    .list<Account>("account:")
    .filter((a) => a.active && a.alias !== alias).length;
  requireValue(
    count < cap,
    "DESTINATION_LIMIT",
    "Disconnect an active destination before adding another.",
    409,
  );
}
export function automationLimit(
  env: Env,
  store: Store,
  profile: Pick<Profile, "id" | "intervalMinutes">,
) {
  if (!enforced(env)) return;
  requireValue(
    profile.intervalMinutes >= 240,
    "AUTOMATION_INTERVAL",
    "Source checks must be at least four hours apart.",
    409,
  );
  requireValue(
    store
      .list<Profile>("profile:")
      .filter((p) => p.enabled && p.id !== profile.id).length < 2,
    "AUTOMATION_LIMIT",
    "Pause another profile first. Two monitored sources are included.",
    409,
  );
}
