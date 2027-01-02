import { requireValue } from "./common.ts";
import type { Actor, Account, Env, Store, Project, Delivery } from "./types.ts";
import type { PreparationJob } from "./preparation.ts";
import type { StandingAuthority } from "./autonomy.ts";

export type Sponsorship = {
  workspace: string;
  project: string;
  producer: string;
  account: string;
  identity: string;
  binding: number;
  repository: string;
  starts: number;
  ends: number;
};
const now = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
const day = "CAST(unixepoch()/86400 AS INTEGER)";
const active = `workspace=?1 AND revoked IS NULL AND starts<=${now} AND ends>${now}
  AND EXISTS(SELECT 1 FROM grants g WHERE g.workspace=?1 AND g.token_hash=sponsored_autonomy.producer
    AND g.revoked_at IS NULL AND g.expires_at>${now})
  AND NOT EXISTS(SELECT 1 FROM service_periods p WHERE p.workspace=?1 AND p.revoked IS NULL AND p.starts<=${now} AND p.ends>${now})
  AND NOT EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?1)`;
export async function currentSponsor(env: Env, workspace: string) {
  if (env.ADVANCED_ENABLED !== "true") return null;
  return env.IDENTITY.prepare(
    `SELECT workspace,project,producer,account,identity,binding,repository,starts,ends
    FROM sponsored_autonomy WHERE ${active}`,
  )
    .bind(workspace)
    .first<Sponsorship>();
}
export function matchesRoute(s: Sponsorship, store: Store) {
  const a = store.get<Account>("account:" + s.account);
  return (
    a?.active &&
    a.provider === "threads" &&
    a.version === s.binding &&
    a.identity.id === s.identity &&
    a.identity.username.toLowerCase() === s.account.toLowerCase()
  );
}
// Buffering is opt-in at owner configuration, never inferred from a deficit.
// Keep the existing single-item contract for all unpinned projects.
function permittedStock(p: Pick<StandingAuthority, "stockFloor" | "intervalMinutes" | "selection">) {
  if (p.stockFloor === 1) return true;
  return p.stockFloor === 3 && p.intervalMinutes === 720 &&
    p.selection?.sourceKind === "repository" &&
    /^[0-9a-f]{40}$/.test(p.selection.releaseTag) &&
    p.selection.allowPrivate === false && p.selection.allowUnreleased === false;
}

export function matchesPolicy(s: Sponsorship, p: StandingAuthority) {
  return (
    p.project === s.project &&
    p.producer?.kind === "external_agent" &&
    p.producer.grant === s.producer &&
    p.accounts.length === 1 &&
    p.accounts[0].alias === s.account &&
    p.accounts[0].identity === s.identity &&
    p.accounts[0].binding === s.binding &&
    p.selection.repository === s.repository &&
    p.window &&
    p.window.endsAt <= s.ends &&
    p.window.maxPosts <= 14 &&
    p.maxDailyDeliveries <= 2 &&
    permittedStock(p)
  );
}
export function matchesRefresh(s: Sponsorship, store: Store, account: Account) {
  return account.active && account.provider === "threads" &&
    account.alias === s.account && account.identity.id === s.identity &&
    account.version === s.binding && !!matchesRoute(s, store);
}
export function matchesSource(
  s: Sponsorship, store: Store,
  job: Pick<PreparationJob, "actor" | "producer" | "project" | "standingRevision">,
) {
  const policy = store.get<StandingAuthority>("autonomy:" + s.project);
  return job.actor.workspace === s.workspace && job.actor.grant === s.producer &&
    job.producer === "external_agent" && job.project === s.project &&
    policy?.enabled && policy.sponsoredStart === s.starts &&
    policy.revision === job.standingRevision && !!matchesPolicy(s, policy) &&
    !!matchesRoute(s, store);
}
export function permits(
  s: Sponsorship,
  name: string,
  input: any,
  actor: Actor,
) {
  if (actor.workspace !== s.workspace || !input) return false;
  // The edge can admit a metered request, but only the workspace owns the
  // immutable delivery. Check it there before idempotency replay or provider I/O.
  if (name === "receipt_recheck")
    return (
      typeof input.delivery === "string" &&
      (actor.grant
        ? actor.grant === s.producer && actor.scopes.includes("read")
        : actor.scopes.includes("admin"))
    );
  if (actor.grant)
    return (
      actor.grant === s.producer &&
      input.project === s.project &&
      ["autonomy_request", "autonomy_submit"].includes(name)
    );
  if (!actor.scopes.includes("admin")) return false;
  if (name === "preparation_project_put")
    return (
      input.id === s.project &&
      input.accounts?.length === 1 &&
      input.accounts[0] === s.account
    );
  return (
    name === "autonomy_configure" &&
    input.project === s.project &&
    input.producer?.kind === "external_agent" &&
    input.producer.grant === s.producer &&
    input.selection?.repository === s.repository &&
    input.window?.maxPosts <= 14 &&
    input.window?.durationHours <= 168 &&
    input.maxDailyDeliveries <= 2 &&
    permittedStock(input)
  );
}
export function assertSponsorRoute(s: Sponsorship, store: Store) {
  const p = store.get<Project>("project:" + s.project);
  requireValue(
    matchesRoute(s, store) &&
      p?.accounts.length === 1 &&
      p.accounts[0] === s.account,
    "SPONSOR_ROUTE_CHANGED",
    "The sponsored destination has changed.",
    403,
  );
}
export function matchesDelivery(s: Sponsorship, d?: Delivery) {
  return (
    d?.project === s.project &&
    d.standing &&
    d.provider === "threads" &&
    d.identity.id === s.identity &&
    d.account === s.account &&
    d.binding === s.binding &&
    d.publication?.parts.length === 1 &&
    d.dueAt >= s.starts &&
    d.dueAt < s.ends
  );
}
export function assertSponsoredReadback(
  s: Sponsorship,
  store: Store,
  id: string,
) {
  assertSponsorRoute(s, store);
  const d = store.get<Delivery>("delivery:" + id);
  const policy = store.get<StandingAuthority>("autonomy:" + s.project);
  requireValue(
    d?.id === id &&
      matchesDelivery(s, d) &&
      policy?.enabled && policy.sponsoredStart === s.starts &&
      policy.revision === d.standing?.revision &&
      matchesPolicy(s, policy) &&
      (d.status === "published_unverified" || d.status === "published_verified") &&
      d.postId && /^[0-9]+$/.test(d.postId) &&
      d.partIds?.length === 1 && d.partIds[0] === d.postId,
    "SPONSOR_SCOPE",
    "Only a recorded single post from this sponsored run can be rechecked.",
    403,
  );
  requireValue(
    !d.claimUntil || d.claimUntil <= Date.now(),
    "READBACK_IN_PROGRESS",
    "Wait for the initial verification to finish before rechecking.",
    409,
  );
  return d;
}
const limits = {
  requests: 200,
  source: 200,
  provider: 500,
  deliveries: 14,
} as const;
export async function sponsorMeter(
  env: Env,
  s: Sponsorship,
  meter: keyof typeof limits,
) {
  const writes = meter === "deliveries";
  const result = await env.IDENTITY.prepare(
    `UPDATE sponsored_autonomy
    SET ${meter}=${meter}+1 ${writes ? `,day_used=CASE WHEN last_day=${day} THEN day_used+1 ELSE 1 END,last_day=${day}` : ""}
    WHERE ${active} AND producer=?2 AND project=?3 AND account=?4 AND identity=?5
    AND binding=?6 AND repository=?7 AND starts=?8 AND ends=?9
    AND ${meter}<min(?10,coalesce((SELECT cap FROM service_limits WHERE workspace=?1 AND meter=?11),?10))
    ${writes ? `AND (last_day<${day} OR (last_day=${day} AND day_used<2))` : ""}`,
  )
    .bind(
      s.workspace,
      s.producer,
      s.project,
      s.account,
      s.identity,
      s.binding,
      s.repository,
      s.starts,
      s.ends,
      limits[meter],
      meter,
    )
    .run();
  requireValue(
    result.meta.changes === 1,
    "SPONSOR_LIMIT",
    "Sponsored capacity expired, changed or reached its limit.",
    402,
  );
}

export async function checkSponsoredSchedule(
  env: Env,
  s: Sponsorship,
  at: number,
  aliases: string[],
) {
  const row = await env.IDENTITY.prepare(
    `SELECT 1 FROM sponsored_autonomy
    WHERE ${active} AND producer=?2 AND starts=?3 AND ends=?4 AND ends>?5 AND deliveries<14
    AND provider<500 AND EXISTS(SELECT 1 FROM grants WHERE token_hash=?2 AND expires_at>?5)
    AND NOT EXISTS(SELECT 1 FROM service_limits WHERE workspace=?1 AND
    ((meter='deliveries' AND cap<=deliveries) OR (meter='provider' AND cap<=provider)))`,
  )
    .bind(
      s.workspace,
      s.producer,
      s.starts,
      s.ends,
      Math.max(Date.now(), at) + 60000,
    )
    .first();
  requireValue(
    row && aliases.length === 1 && aliases[0] === s.account,
    "SPONSOR_SCHEDULE",
    "No sponsored capacity through the requested slot.",
    402,
  );
}
