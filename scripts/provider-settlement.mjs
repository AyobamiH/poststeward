// Offline, non-authorising reconciliation. Include every purchase in the
// settlement export, including unused ones, and the full lifetime of its holds.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const key = z.string().trim().min(1).max(160);
const money = z.number().int().nonnegative().max(1e9);
const identity = { workspace: key, allocation: key };
const order = z.strictObject({
  ...identity, charge: key, transaction: key, currency: z.literal("usd"),
  grossCents: money.positive(), taxCents: money, feeCents: money,
  netCents: money, reversedCents: money, fundedMicros: money.positive(),
  state: z.enum(["open","stopped","expired","disputed"]),
});
const attempt = z.strictObject({
  ...identity, attempt: key, reservedMicros: money.positive(),
});
const bill = z.strictObject({
  ...identity, attempt: key, line: key, actualMicros: money,
});
const data = z.strictObject({
  references: z.strictObject({ processor:key, orders:key, reservations:key, provider:key }),
  orders: z.array(order).min(1).max(100000),
  holds: z.array(attempt).max(100000),
  bills: z.array(bill).max(100000),
});
function index(rows, field) {
  const result = new Map(rows.map(row => [row[field],row]));
  if (result.size !== rows.length) throw Error("Duplicate " + field);
  return result;
}
export function reconcileSettlement(input) {
  const {orders,holds,bills} = data.parse(input);
  index(orders,"transaction");
  index(orders,"charge");
  index(bills,"line");
  index(holds,"attempt");
  const charges = index(bills,"attempt");
  const rows = new Map();
  for (const [allocation,o] of index(orders,"allocation")) {
    if (o.grossCents - o.feeCents !== o.netCents || o.reversedCents > o.grossCents)
      throw Error("Inconsistent settlement");
    const clearedMicros = (o.netCents - o.taxCents - o.reversedCents) * 10000;
    rows.set(allocation, {allocation,workspace:o.workspace,state:o.state,clearedMicros,
      fundedMicros:o.fundedMicros,reservedMicros:0,unresolvedMicros:0,billedMicros:0,
      review: o.reversedCents || o.state==="disputed" ? ["payment-review"] : []});
  }
  for (const h of holds) {
    const r = rows.get(h.allocation);
    if (r?.workspace !== h.workspace) throw Error("Unmatched allocation owner");
    r.reservedMicros += h.reservedMicros;
    const b = charges.get(h.attempt);
    if (!b || b.workspace!==h.workspace || b.allocation!==h.allocation) {
      r.unresolvedMicros += h.reservedMicros;
      continue;
    }
    charges.delete(h.attempt);
    r.billedMicros += b.actualMicros;
    if (b.actualMicros>h.reservedMicros) r.review.push("provider-overrun");
  }
  const results = Array.from(rows.values(), r => {
    const unreservedMicros = r.fundedMicros-r.reservedMicros;
    const unusedMicros = r.fundedMicros-r.billedMicros-r.unresolvedMicros;
    if (r.unresolvedMicros) r.review.push("unresolved-hold");
    if (unreservedMicros<0 || unusedMicros<0 || r.clearedMicros<r.fundedMicros)
      r.review.push("funding-gap");
    if (r.state!=="open" && unusedMicros>0) r.review.push("unused-at-close");
    return {...r,unreservedMicros,unusedMicros,review:[...new Set(r.review)]};
  });
  return {results, unmatchedBills:charges.size,
    needsReview:charges.size>0 || results.some(r=>r.review.length>0),
    refundAuthorised:false, spendingAuthorised:false};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length!==3) throw Error();
    const report=reconcileSettlement(JSON.parse(readFileSync(process.argv[2],"utf8")));
    console.log(JSON.stringify(report,null,2));
    if (report.needsReview) process.exitCode=2;
  } catch {
    console.error("Invalid settlement evidence. Check redacted references, ownership, IDs and totals.");
    process.exitCode=1;
  }
}
