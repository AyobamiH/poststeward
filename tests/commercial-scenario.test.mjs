import { scenario } from "../scripts/commercial-scenario.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const base = { workspaces: 100, grossGBP: 12, serviceGBP: 2, fixedGBP: 50 };
test("URL volume, readbacks, tax and processing move the economics independently", () => {
  const s = scenario({ ...base, linked: 600 });
  assert.equal(s.xUSD, 120);
  assert.equal(s.customerFunded.toFixed(3), "7.036");
  assert.equal(s.monthlyContributionWithX.toFixed(2), "-8896.40");
  assert.equal(scenario({ ...base, plain: 600 }).xUSD, 9);
  assert.equal(
    scenario({ ...base, readbacks: 600, identities: 600, metrics: 600 }).xUSD,
    12,
  );
  assert.equal(
    scenario({ ...base, grossGBP: s.grossAtTarget }).margin.toFixed(2),
    "0.70",
  );
});
test("free has no processor fee or computable margin, and still consumes resources", () => {
  const s = scenario({ ...base, grossGBP: 0 });
  assert.equal(s.fees, 0);
  assert.equal(s.margin, null);
  assert.equal(s.monthlyContribution, -250);
  for (const update of [
    { workspaces: 0 },
    { plain: 1.5 },
    { linked: -1 },
    { gbpPerUSD: 0 },
    { grossGBP: NaN },
  ]) {
    assert.throws(() => scenario({ ...base, ...update }), RangeError);
  }
});
