import { digest, requireValue } from "./common.ts";
import { currentPeriod, enforced, plans } from "./commercial.ts";
import { ceilings, principal, tariff } from "./provider-funding.ts";
import type { Actor, Env, Provider } from "./types.ts";

// A prospective check, never a debit. Dispatch still needs fresh authority
// and the atomic effect, service and provider reservations.
export async function checkScheduleCapacity(
  env: Env,
  actor: Actor,
  due: number,
  providers: Provider[],
  installation?: string,
) {
  if (!enforced(env)) return;
  const db = env.IDENTITY;
  const workspace = actor.workspace;
  const deadline = Math.max(Date.now(), due) + 60_000;
  requireValue(Number.isSafeInteger(deadline) && providers.length > 0,
    "SCHEDULE_INPUT", "A valid delivery date and destinations are required.", 400);
  const period = await db.prepare(
    `WITH period AS (${currentPeriod})
     SELECT invoice,plan,customer FROM period WHERE ends>?2
     AND (?3 IS NULL OR EXISTS (SELECT 1 FROM grants
       WHERE token_hash=?3 AND workspace=?1 AND revoked_at IS NULL AND expires_at>?2))
     AND (?4 IS NULL OR EXISTS (SELECT 1 FROM runtime_installations
       WHERE installation_id=?4 AND workspace=?1 AND status='active' AND token_expires_at>?2))`,
  ).bind(workspace, deadline, actor.grant ?? null, installation ?? null)
    .first<{invoice: string; plan: keyof typeof plans; customer: string}>();
  requireValue(period, "SCHEDULE_PERIOD",
    "Choose a time within the paid period and current executor and grant authority.", 402);
  const writes = providers.filter(p => p === "x").length;
  const minimum = { deliveries: providers.length, provider: providers.length + writes };
  for (const meter of ["deliveries", "provider"] as const) {
    const remaining = await db.prepare(
      `SELECT min(?1,coalesce((SELECT cap FROM service_limits WHERE workspace=?2 AND meter=?3),?1))
       - coalesce((SELECT used FROM service_usage WHERE invoice=?4 AND meter=?3),0) AS remaining`,
    ).bind(plans[period.plan][meter], workspace, meter, period.invoice).first<number>("remaining");
    requireValue(remaining !== null && remaining >= minimum[meter], "SCHEDULE_LIMIT",
      "Insufficient delivery or provider capacity for the requested destinations.", 402);
  }
  if (!writes) return;
  const executor = installation ? {kind: "runtime" as const, installation} : {kind: "background" as const};
  for (const op of ["x.create", "x.verify"] as const) {
    const key = await digest(principal(executor, installation && op === "x.verify" ? undefined : actor));
    const available = await db.prepare(
      `SELECT coalesce(sum(CAST((a.funded_usd_micros - coalesce((
         SELECT max(cumulative_usd_micros) FROM provider_reservations WHERE allocation=a.allocation
       ),0)) / ?1 AS INTEGER)),0) AS available
       FROM current_provider_funds a WHERE a.workspace=?2 AND a.payer_ref=?3
       AND a.operation=?4 AND a.principal_digest=?5 AND a.tariff=?6 AND a.expires_at>?7`,
    ).bind(ceilings[op], workspace, period.customer, op, key, tariff, deadline).first<number>("available");
    requireValue(available !== null && available >= writes, "SCHEDULE_FUNDING",
      "The selected executor needs funded X publication and readback through the scheduled time.", 402);
  }
}
