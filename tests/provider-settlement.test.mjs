import test from "node:test";
import assert from "node:assert/strict";
import {reconcileSettlement as reconcile} from "../scripts/provider-settlement.mjs";
function sample() {
  const who={workspace:"one",allocation:"only"};
  return {references:{processor:"p",orders:"o",reservations:"h",provider:"x"},
    orders:[{...who,charge:"ch1",transaction:"txn1",currency:"usd",grossCents:500,
      taxCents:60,feeCents:25,netCents:475,reversedCents:0,fundedMicros:4000000,state:"open"}],
    holds:[{...who,attempt:"a",reservedMicros:200000}],
    bills:[{...who,attempt:"a",line:"l1",actualMicros:15000}]};
}
test("a lower bill does not release the original hold or authorise a refund",()=>{
  const r=reconcile(sample());
  assert.equal(r.needsReview,false);
  assert.equal(r.results[0].unreservedMicros,3800000);
  assert.equal(r.results[0].unusedMicros,3985000);
  assert.equal(r.spendingAuthorised,false);
  assert.equal(r.refundAuthorised,false);
});
test("a stopped order with no usage, partial reversal and excess bills require review",()=>{
  const s=sample();
  s.holds=[];s.bills=[];s.orders[0].state="stopped";
  assert.deepEqual(reconcile(s).results[0].review,["unused-at-close"]);
  const t=sample();
  t.orders[0].reversedCents=50;t.bills[0].actualMicros=200001;
  assert.deepEqual(reconcile(t).results[0].review,["payment-review","provider-overrun","funding-gap"]);
});
test("cross-workspace bills leave the original reservation unresolved",()=>{
  const s=sample();s.bills[0].workspace="other";
  const r=reconcile(s);
  assert.equal(r.unmatchedBills,1);
  assert.equal(r.results[0].unresolvedMicros,200000);
  assert.equal(r.results[0].unusedMicros,3800000);
  assert.equal(r.needsReview,true);
});
test("duplicate processor evidence and invalid net proceeds fail closed",()=>{
  const s=sample();
  s.orders.push({...s.orders[0],charge:"different",allocation:"second"});
  assert.throws(()=>reconcile(s),/Duplicate transaction/);
  const t=sample(); t.orders[0].netCents=500;
  assert.throws(()=>reconcile(t),/Inconsistent settlement/);
});
