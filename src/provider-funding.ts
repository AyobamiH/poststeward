import { digest, Fault } from "./common.ts";
import { meter, enforced } from "./commercial.ts";
import type { Actor, Env } from "./types.ts";

// Conservative single-resource ceilings, not invoices. Never infer link
// eligibility, read discounts or customer billing from submitted content.
export const tariff = "x-2026-12-13-usd-v1";
const ceilings = {
  "x.identity": 10000,
  "x.create": 200000,
  "x.verify": 5000,
  "x.metrics": 5000,
};
type Operation = keyof typeof ceilings;
export type Executor =
  | { kind: "interactive"; actor: Actor }
  | { kind: "runtime"; installation: string }
  | { kind: "background" };

export function principal(executor: Executor, initiator?: Actor) {
  if (executor.kind === "runtime")
    return initiator?.grant
      ? ["runtime", executor.installation, "grant", initiator.grant]
      : ["runtime", executor.installation];
  const actor = executor.kind === "interactive" ? executor.actor : initiator;
  if (actor?.grant) return ["grant", actor.grant];
  return [executor.kind === "interactive" ? "owner" : "background"];
}

function classify(url: string, method: string): Operation {
  const u = new URL(url);
  if (
    u.origin === "https://api.x.com" &&
    !u.username &&
    !u.password &&
    !u.hash
  ) {
    if (method === "POST" && u.pathname === "/2/tweets" && !u.search)
      return "x.create";
    if (method === "GET") {
      if (u.pathname === "/2/users/me" && !u.search) return "x.identity";
      if (/^\/2\/tweets\/[a-zA-Z0-9_-]+$/.test(u.pathname)) {
        if (u.search === "?tweet.fields=author_id") return "x.verify";
        if (u.search === "?tweet.fields=public_metrics") return "x.metrics";
      }
    }
  }
  throw new Fault(
    "PROVIDER_TARIFF_UNKNOWN",
    "No reviewed price for this request.",
    403,
  );
}

// One atomic D1 write. No read-before-write balance race or automatic release
// on a timeout. Only this caller may send once, immediately after its own insert.
export function fundingGuard(
  db: D1Database,
  workspace: string,
  executor: Executor,
  env?: Env,
) {
  return async (url: string, method: string, initiator?: Actor) => {
    const u = new URL(url);
    if (env && enforced(env)) {
      await meter(env, workspace, "provider");
      if (
        method === "POST" &&
        (u.pathname === "/2/tweets" ||
          u.pathname.endsWith("/threads_publish") ||
          u.pathname === "/rest/posts")
      )
        await meter(env, workspace, "deliveries");
    }
    if (u.hostname === "graph.threads.net" || u.hostname === "api.linkedin.com")
      return;
    const operation = classify(url, method);
    const actor = executor.kind === "interactive" ? executor.actor : initiator;
    if (
      !workspace ||
      (executor.kind === "interactive" && !actor) ||
      (actor &&
        (actor.workspace !== workspace ||
          !actor.id ||
          (actor.grant !== undefined && !actor.grant))) ||
      (executor.kind === "runtime" && !executor.installation)
    )
      throw new Fault(
        "PROVIDER_AUTHORITY_INVALID",
        "Spending authority does not match this workspace.",
        403,
      );
    const key = await digest(principal(executor, initiator));
    let changes;
    try {
      const result = await db
        .prepare(
          `
      WITH available AS (
      SELECT a.allocation,a.funded_usd_micros,a.expires_at,?2+coalesce((
        SELECT r.cumulative_usd_micros FROM provider_reservations r
        WHERE r.allocation=a.allocation ORDER BY r.cumulative_usd_micros DESC LIMIT 1
      ),0) AS next_total
      FROM provider_allocations a
      WHERE (?8=0 OR EXISTS(SELECT 1 FROM provider_orders o WHERE o.id=a.allocation AND o.workspace=a.workspace
        AND o.subject=a.principal_digest AND o.operation=a.operation AND o.tariff=a.tariff AND o.payment=a.consent_ref
        AND o.customer=a.payer_ref AND o.capacity=a.funded_usd_micros AND o.revoked IS NULL AND o.expires=a.expires_at
        AND o.checked BETWEEN CAST(unixepoch('subsec')*1000 AS INTEGER)-7200000 AND CAST(unixepoch('subsec')*1000 AS INTEGER)+60000
        AND o.charge IS NOT NULL AND NOT EXISTS(SELECT 1 FROM payment_blocks b WHERE b.charge=o.charge)))
        AND a.workspace=?3 AND a.principal_digest=?4 AND a.operation=?5 AND a.tariff=?6
        AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=a.workspace)
        AND a.revoked_at IS NULL AND a.starts_at<=unixepoch('subsec')*1000
        AND a.expires_at>unixepoch('subsec')*1000
        AND (?7 IS NULL OR EXISTS (
          SELECT 1 FROM grants g WHERE g.workspace=a.workspace AND g.token_hash=?7
          AND g.revoked_at IS NULL AND g.expires_at>unixepoch('subsec')*1000))
      )
      INSERT INTO provider_reservations(attempt,allocation,reserved_usd_micros,cumulative_usd_micros,reserved_at)
      SELECT ?1, allocation, ?2, next_total, CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM available WHERE funded_usd_micros>=next_total
      ORDER BY expires_at,allocation LIMIT 1`,
        )
        .bind(
          crypto.randomUUID(),
          ceilings[operation],
          workspace,
          key,
          operation,
          tariff,
          actor?.grant ?? null,
          env && enforced(env) ? 1 : 0,
        )
        .run();
      if (!result.success) throw new Error();
      changes = result.meta.changes;
    } catch {
      throw new Fault(
        "PROVIDER_FUNDING_UNAVAILABLE",
        "Cannot verify funding. No provider request sent.",
        503,
      );
    }
    if (changes !== 1)
      throw new Fault(
        "PROVIDER_FUNDING_REQUIRED",
        "No active funded allowance for this X operation. No provider request sent.",
        402,
      );
  };
}
