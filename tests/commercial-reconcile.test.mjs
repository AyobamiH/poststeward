import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcile } from "../scripts/commercial-reconcile.mjs";

function sample() {
  const workspaces = ["light", "typical", "high"].map(cohort => ({
    cohort, workspace: cohort, invoice: "i-"+cohort, grossPence: 1200,
    vatPence: 200, refundsPence: 20, processorPence: 50,
    infrastructurePence: 100, supportPence: 200, otherPence: 30,
  }));
  const reservations = workspaces.map(({workspace}) => ({
    workspace, attempt: "r-"+workspace, allocation: "a-"+workspace, reserved_usd_micros: 10000,
  }));
  const statement = reservations.map(({attempt, allocation, workspace}) => ({
    attempt, allocation, workspace, line: "l-"+attempt, billed_usd_micros: 9000,
  }));
  return { start: "2025-11-01", endExclusive: "2025-12-01",
    sources: { service: "s", cloud: "c", support: "t", reservations: "r", provider: "x" },
    workspaces, reservations, statement };
}

test("separate service margins and matched provider spend never authorise sales", () => {
  const r = reconcile(sample());
  assert.deepEqual(r.gaps, []);
  assert.equal(r.results[0].marginPence, 600);
  assert.equal(r.results[0].billedMicros, 9000);
  assert.equal(r.salesAuthorised, false);
});
test("missing evidence retains the full hold and flags unrelated charges", () => {
  const s = sample();
  s.statement[0].workspace = "typical";
  s.statement[1].billed_usd_micros = 10001;
  s.workspaces[2].supportPence = 1800;
  const r = reconcile(s);
  assert.equal(r.results[0].unresolvedMicros, 10000);
  assert.equal(r.unmatchedLines, 1);
  assert.ok(r.gaps.includes("provider-overrun"));
  assert.ok(r.gaps.includes("non-positive-margin"));
  assert.ok(reconcile({...sample(), statement:[], reservations:[]}).gaps.includes("insufficient-activity"));
});
test("reject incomplete intervals, absent costs and duplicate invoices or attempts", () => {
  for (const change of [
    s => s.endExclusive = "2025-11-30",
    s => delete s.workspaces[0].supportPence,
    s => s.workspaces[1].invoice = s.workspaces[0].invoice,
    s => s.statement.push(s.statement[0]),
    s => s.reservations.push(s.reservations[1]),
    s => s.reservations[0].allocation = s.reservations[1].allocation,
  ]) {
    const s = sample();
    change(s);
    assert.throws(() => reconcile(s));
  }
});
