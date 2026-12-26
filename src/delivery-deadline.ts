import type { Delivery } from "./types.ts";

// The publisher owns recovery timing. Supply checks run just after the
// publisher's next opportunity, including for rows written before upgrades.
export function deliveryDeadline(d: Delivery, now: number): number {
  const deadline = d.status === "waiting_container" ? d.nextCheck
    : d.status === "executing" ? d.claimUntil : d.dueAt;
  return typeof deadline === "number" && Number.isFinite(deadline) ? deadline : now;
}
