// Offline, redacted exports only. Never modifies balances or enables sales.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const amount = z.number().int().nonnegative().max(1e12);
const day = z.iso.date();
const row = z.strictObject({
  workspace: id,
  cohort: z.enum(["light", "typical", "high"]),
  invoice: id,
  grossPence: amount,
  vatPence: amount,
  refundsPence: amount,
  processorPence: amount,
  infrastructurePence: amount,
  supportPence: amount,
  otherPence: amount,
});
const hold = z.strictObject({
  workspace: id, attempt: id, allocation: id,
  reserved_usd_micros: amount.positive(),
});
const actual = hold.omit({ reserved_usd_micros: true }).extend({
  line: id, billed_usd_micros: amount,
});
const report = z.strictObject({
  start: day, endExclusive: day,
  sources: z.strictObject({
    service: id, cloud: id, support: id, reservations: id, provider: id,
  }),
  workspaces: z.array(row).min(1).max(1000),
  reservations: z.array(hold).max(100000),
  statement: z.array(actual).max(100000),
});
function unique(rows, key) {
  const index = new Map(rows.map(r => [r[key], r]));
  if (index.size !== rows.length) throw Error("Duplicate " + key);
  return index;
}
export function reconcile(input, now = Date.now()) {
  const { start, endExclusive, workspaces, reservations, statement } = report.parse(input);
  const end = Date.parse(endExclusive);
  if (end > now || end - Date.parse(start) !== 30 * 86400000)
    throw Error("Require 30 complete UTC days");
  const owners = unique(workspaces, "workspace");
  unique(workspaces, "invoice");
  const holds = unique(reservations, "attempt");
  unique(statement, "line");
  const costs = unique(statement, "attempt");
  const gaps = [];
  for (const cohort of ["light", "typical", "high"])
    if (!workspaces.some(w => w.cohort === cohort)) gaps.push("missing-" + cohort);
  const results = workspaces.map(w => {
    const marginPence = w.grossPence - w.vatPence - w.refundsPence - w.processorPence
      - w.infrastructurePence - w.supportPence - w.otherPence;
    if (marginPence <= 0) gaps.push("non-positive-margin");
    return { workspace: w.workspace, cohort: w.cohort, marginPence,
      matched: 0, heldMicros: 0, billedMicros: 0, unresolvedMicros: 0 };
  });
  const totals = unique(results, "workspace");
  const allocations = new Map();
  for (const h of holds.values()) {
    if (!owners.has(h.workspace) || (allocations.has(h.allocation) && allocations.get(h.allocation) !== h.workspace))
      throw Error("Reservation ownership mismatch");
    allocations.set(h.allocation, h.workspace);
    const r = totals.get(h.workspace);
    r.heldMicros += h.reserved_usd_micros;
    const bill = costs.get(h.attempt);
    if (!bill || bill.allocation !== h.allocation || bill.workspace !== h.workspace) {
      r.unresolvedMicros += h.reserved_usd_micros;
      gaps.push("unreconciled-hold");
      continue;
    }
    costs.delete(h.attempt);
    if (bill.billed_usd_micros > h.reserved_usd_micros) gaps.push("provider-overrun");
    r.billedMicros += bill.billed_usd_micros;
    r.matched++;
  }
  if (costs.size) gaps.push("unmatched-statement");
  if (results.some(r => !r.matched || !r.billedMicros)) gaps.push("insufficient-activity");
  for (const r of results)
    if (!Object.values(r).filter(v => typeof v === "number").every(Number.isSafeInteger))
      throw Error("Unsafe total");
  return { start, endExclusive, results, unmatchedLines: costs.size,
    gaps: [...new Set(gaps)], salesAuthorised: false };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error();
    const output = reconcile(JSON.parse(readFileSync(process.argv[2], "utf8")));
    console.log(JSON.stringify(output, null, 2));
    if (output.gaps.length) process.exitCode = 2;
  } catch {
    console.error("Invalid commercial input. Check redacted exports, dates, unique IDs and amounts.");
    process.exitCode = 1;
  }
}
