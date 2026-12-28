import { digest } from "./common.ts";
import type { Delivery, Scope } from "./types.ts";

export interface ActivationContext {
  release?: string;
  sponsored?: boolean;
}

// Only the winning intent gets this snapshot. Never persist the bearer, grant
// lookup key or subject in the effect record, or project them into a receipt.
export async function activationCandidate(
  workspace: string,
  d: Delivery,
  binding: string,
  context: ActivationContext,
) {
  const release =
    context.release && /^[a-f0-9]{40}$/.test(context.release)
      ? context.release
      : null;
  const empty = [release, null, null, null, "[]", null];
  if (context.sponsored) return [release, "sponsored", ...empty.slice(2)];
  const authority = d.actor;
  if (
    !release ||
    authority?.workspace !== workspace ||
    !authority.deliveryScope
  )
    return empty;
  const producer = authority.deliveryProducer;
  const actor = producer ?? authority;
  if (actor.workspace !== workspace || !actor.id) return empty;
  if (!actor.grant)
    return producer ? empty : [release, "owner", actor.id, null, "[]", null];
  const scopes: Scope[] = producer
    ? ["read", "campaign:write", "publish", "schedule"]
    : [authority.deliveryScope];
  if (!scopes.every((scope) => actor.scopes.includes(scope))) return empty;
  const role = producer ? "external_producer" : "agent";
  const proof = await digest({
    workspace,
    binding,
    release,
    role,
    scopes,
    actor: actor.id,
    grant: actor.grant,
    authority: authority.id,
    authorityGrant: authority.grant ?? null,
    scope: authority.deliveryScope,
  });
  return [release, role, actor.id, actor.grant, JSON.stringify(scopes), proof];
}
