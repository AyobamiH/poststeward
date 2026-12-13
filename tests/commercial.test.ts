import { test } from "node:test";
import assert from "node:assert/strict";
import { runtime } from "./runtime-fixture.ts";
import {
  destinationLimit,
  automationLimit,
  meter,
  spending,
  recordPeriod,
  revokeCharge,
} from "../src/commercial.ts";
import {
  checkoutAllowance,
  reconcileAllowance,
  refreshAllowances,
} from "../src/allowance.ts";
import { fundingGuard } from "../src/provider-funding.ts";
import { digest } from "../src/common.ts";
import { Billing } from "../src/billing.ts";
import { MemoryStore, environment } from "./helpers.ts";
import type { Env } from "../src/types.ts";
const w = "00000000-0000-4000-8000-000000000001",
  owner = { id: "owner", workspace: w, scopes: ["admin" as const] };
const now = Math.floor(Date.now() / 1000);
const item = {
  quantity: 1,
  current_period_start: now - 60,
  current_period_end: now + 864000,
  price: {
    id: "price_pro",
    unit_amount: 1200,
    currency: "gbp",
    tax_behavior: "inclusive",
    recurring: { interval: "month", interval_count: 1 },
  },
};
const charge = {
  id: "ch_service",
  amount_captured: 1200,
  captured: true,
  customer: "cus_customer",
  paid: true,
  currency: "gbp",
  payment_intent: "pi_service",
  amount_refunded: 0,
  refunded: false,
  disputed: false,
  livemode: false,
};
const intent = {
  id: "pi_service",
  customer: charge.customer,
  latest_charge: charge,
  amount_received: 1200,
  currency: "gbp",
  status: "succeeded",
  livemode: false,
};
const invoice = {
  id: "in_period1",
  total: 1200,
  automatic_tax: { enabled: true, status: "complete" },
  customer: charge.customer,
  amount_paid: 1200,
  currency: "gbp",
  status: "paid",
  livemode: false,
  payments: {
    has_more: false,
    data: [{ payment: { payment_intent: intent.id } }],
  },
};
const sub = {
  id: "sub_test",
  automatic_tax: { enabled: true },
  status: "active",
  latest_invoice: invoice,
  items: { data: [item] },
  metadata: { workspace: w, quote: "approved" },
  customer: charge.customer,
  livemode: false,
};
const period = (db: D1Database) =>
  recordPeriod(
    db,
    w,
    "professional",
    sub,
    charge.customer,
    item,
    [intent],
    1200,
  );
const env = (db: D1Database) =>
  ({
    ...environment,
    IDENTITY: db,
    COMMERCIAL_CONTROLS: "enforced",
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
    STRIPE_PRICE_ID: "price_auto",
    ADVANCED_PRICE_AMOUNT_PENCE: "2900",
    ADVANCED_ENABLED: "true",
    PROFESSIONAL_PRICE_AMOUNT_PENCE: "1200",
    PROFESSIONAL_PRICE_ID: "price_pro",
    X_ALLOWANCE_PRICE_ID: "price_x",
    X_ALLOWANCE_CENTS: "500",
    X_ALLOWANCE_MICROS: "4000000",
  }) as Env;
const denied = { code: "SERVICE_LIMIT" };
test("service payments bind the actual customer, charge and workspace. Replaying an invoice cannot refill a depleted period", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await assert.rejects(meter(env(db), w, "requests"), denied);
  await assert.rejects(
    recordPeriod(db, w, "professional", sub, "other", item, [intent], 1200),
    { code: "SERVICE_PAYMENT_UNVERIFIED" },
  );
  await period(db);
  await spending(env(db), w, { action: "limit", meter: "deliveries", cap: 2 });
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () => meter(env(db), w, "deliveries")),
  );
  assert.equal(
    results.filter((r) => r.status === "fulfilled").length,
    2,
    JSON.stringify(results),
  );
  await period(db);
  await assert.rejects(meter(env(db), w, "deliveries"), denied);
  await assert.rejects(meter(env(db), "unrelated", "source"), denied);
  const status = await spending(env(db), w);
  assert.equal(status.plan, "professional");
  assert.equal(
    status.allowances.find((x) => x.meter === "deliveries")?.remaining,
    0,
  );
  await revokeCharge(db, "ch_service");
  await assert.rejects(meter(env(db), w, "provider"), denied);
  await assert.rejects(period(db), { code: "SERVICE_PAYMENT_BLOCKED" });
});
test("charge cannot fund a second invoice, a refund arriving first wins and stale capacity fails closed", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await period(db);
  const second = { ...sub, latest_invoice: { ...invoice, id: "in_other" } };
  await assert.rejects(
    recordPeriod(
      db,
      w,
      "professional",
      second,
      charge.customer,
      { ...item, current_period_start: now - 100 },
      [intent],
      1200,
    ),
    { code: "SERVICE_PAYMENT_BLOCKED" },
  );
  await db.prepare("UPDATE service_periods SET checked=1").run();
  await assert.rejects(meter(env(db), w, "requests"), denied);
  await revokeCharge(db, "ch_late");
  await assert.rejects(
    recordPeriod(
      db,
      w,
      "professional",
      second,
      charge.customer,
      item,
      [{ ...intent, latest_charge: { ...charge, id: "ch_late" } }],
      1200,
    ),
    { code: "SERVICE_PAYMENT_BLOCKED" },
  );
});
test("subscription reconciliation grants Professional only from paid evidence and revokes after partial refund", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const store = new MemoryStore();
  const client: any = {
    checkout: {
      sessions: {
        retrieve: async () => ({
          id: "cs_test",
          currency: "gbp",
          amount_total: 1200,
          automatic_tax: { enabled: true, status: "complete" },
          mode: "subscription",
          status: "complete",
          payment_status: "paid",
          customer: charge.customer,
          client_reference_id: w,
          subscription: sub.id,
          metadata: { quote: "approved" },
          livemode: false,
        }),
      },
    },
    subscriptions: { retrieve: async () => sub },
    paymentIntents: { retrieve: async () => intent },
  };
  const billing = new Billing(store, env(db), w, client);
  const q = await billing.quote(
    { mode: "subscription", plan: "professional" },
    owner,
  );
  assert.equal(q.amount, 1200);
  store.put("quote:approved", { ...q, id: "approved" });
  store.put("billing:attempt", {
    mode: "subscription",
    session: "cs_test",
    quote: "approved",
    status: "pending",
  });
  client.subscriptions.retrieve = async () => ({
    ...sub,
    latest_invoice: {
      ...invoice,
      automatic_tax: { enabled: true, status: "failed" },
    },
  });
  await assert.rejects(billing.reconcile(), { code: "TAX_UNVERIFIED" });
  await assert.rejects(meter(env(db), w, "requests"), denied);
  client.subscriptions.retrieve = async () => sub;
  await billing.reconcile();
  assert.equal(store.get<any>("entitlement").plan, "professional");
  await meter(env(db), w, "model");
  client.paymentIntents.retrieve = async () => ({
    ...intent,
    latest_charge: { ...charge, amount_refunded: 1 },
  });
  await billing.reconcile();
  assert.equal(store.get<any>("entitlement").revoked, true);
  await assert.rejects(meter(env(db), w, "source"), denied);
});
test("a one-off paid usage order funds exactly one scoped allowance, never from a redirect, duplicate event or reversal", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await period(db);
  const e = env(db),
    id = crypto.randomUUID(),
    input = {
      id,
      operation: "x.create",
      executor: "owner",
      accept: true,
      amount: 500,
      capacity: 4000000,
    };
  const metadata = { usage_order: id, workspace: w };
  const session: any = {
    id: "cs_order",
    mode: "payment",
    payment_status: "unpaid",
    status: "open",
    client_reference_id: "usage-" + id,
    metadata,
    livemode: false,
    customer: charge.customer,
    currency: "usd",
    amount_total: 500,
    automatic_tax: { enabled: true, status: "requires_location_inputs" },
    line_items: {
      data: [{ price: { id: "price_x" }, quantity: 1 }],
      has_more: false,
    },
    payment_intent: {
      ...intent,
      id: "pi_usage",
      metadata,
      currency: "usd",
      amount_received: 500,
      latest_charge: {
        ...charge,
        id: "ch_usage",
        payment_intent: "pi_usage",
        amount_captured: 500,
        currency: "usd",
      },
    },
  };
  const client: any = {
    prices: {
      retrieve: async () => ({
        active: true,
        id: "price_x",
        unit_amount: 500,
        currency: "usd",
        tax_behavior: "inclusive",
        type: "one_time",
        livemode: false,
      }),
    },
    checkout: {
      sessions: {
        create: async (_: any, opts: any) => {
          assert.deepEqual(_.automatic_tax, { enabled: true });
          assert.equal(_.billing_address_collection, "required");
          assert.equal(opts.idempotencyKey, "poststeward-usage-" + id);
          return {
            id: session.id,
            url: "https://checkout.stripe.com/c/pay/fixture",
            livemode: false,
          };
        },
        retrieve: async () => session,
      },
    },
  };
  const reserve = fundingGuard(db, w, { kind: "interactive", actor: owner }, e);
  const send = () => reserve("https://api.x.com/2/tweets", "POST");
  await assert.rejects(
    checkoutAllowance(e, w, { ...input, capacity: 9000000 }, client),
    { code: "ALLOWANCE_OFFER_CHANGED" },
  );
  await checkoutAllowance(e, w, input, client);
  await assert.rejects(
    checkoutAllowance(e, w, { ...input, id: crypto.randomUUID() }, client),
    { code: "ALLOWANCE_ORDER_CONFLICT" },
  );
  const reconcile = () =>
    reconcileAllowance(db, client, w, id, false, session.id);
  await reconcile();
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  session.status = "complete";
  session.payment_status = "paid";
  await assert.rejects(reconcile(), { code: "ALLOWANCE_PAYMENT_PENDING" });
  session.automatic_tax.status = "complete";
  session.payment_intent.amount_received = 499;
  await assert.rejects(reconcile(), { code: "ALLOWANCE_PAYMENT_PENDING" });
  session.payment_intent.amount_received = 500;
  await Promise.all([reconcile(), reconcile()]);
  await send();
  await assert.rejects(
    fundingGuard(
      db,
      w,
      { kind: "background" },
      e,
    )("https://api.x.com/2/tweets", "POST"),
    { code: "PROVIDER_FUNDING_REQUIRED" },
  );
  await reconcile();
  assert.equal(
    await db.prepare("SELECT count(*) n FROM provider_allocations").first("n"),
    1,
  );
  assert.equal(
    await db
      .prepare("SELECT max(cumulative_usd_micros) n FROM provider_reservations")
      .first("n"),
    200000,
  );
  await db.prepare("UPDATE provider_orders SET checked=0").run();
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  session.payment_intent.latest_charge.amount_refunded = 1;
  await refreshAllowances(e, client, w);
  assert.ok(
    await db.prepare("SELECT revoked FROM provider_orders").first("revoked"),
  );
  session.payment_intent.latest_charge.amount_refunded = 0;
  await revokeCharge(db, "ch_usage");
  await reconcile();
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  await meter(e, w, "source");
});
test("real Worker requires a current owner proof, denies agents and cross-site writes, and still allows a zero limit", async (t) => {
  const { mf, db } = await runtime(undefined, {
    COMMERCIAL_CONTROLS: "enforced",
    OIDC_ISSUER: "https://accounts.google.com",
  });
  t.after(() => mf.dispose());
  const session = await digest("owner-cookie");
  await db
    .prepare("INSERT INTO principals VALUES(?,?,?)")
    .bind(owner.id, w, Date.now())
    .run();
  await db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?,?)")
    .bind(session, w, owner.id, Date.now() + 60000, "csrf")
    .run();
  await db
    .prepare("INSERT INTO owner_proofs VALUES(?,?,?,?,?,?,?,?)")
    .bind(
      session,
      "proof",
      "https://accounts.google.com",
      "poststeward-test",
      await digest("owner@example.com"),
      1,
      Date.now(),
      "test",
    )
    .run();
  await db
    .prepare("INSERT INTO grants VALUES(?,?,?,?,?,NULL)")
    .bind(
      await digest("agent"),
      w,
      "worker",
      '["admin","billing"]',
      Date.now() + 60000,
    )
    .run();
  await period(db);
  const url = environment.PUBLIC_ORIGIN + "/api/spending",
    headers = {
      Cookie: "__Host-session=owner-cookie",
      Origin: environment.PUBLIC_ORIGIN,
      "X-CSRF-Token": "csrf",
      "Content-Type": "application/json",
    };
  const set = (extra: Record<string, string>) =>
    mf.dispatchFetch(url, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ action: "limit", meter: "requests", cap: 0 }),
    });
  assert.equal((await set({ Authorization: "Bearer agent" })).status, 403);
  assert.equal((await set({ Origin: "https://foreign.example" })).status, 403);
  const response = await set({});
  assert.equal(response.status, 200, await response.clone().text());
  await assert.rejects(meter(env(db), w, "requests"), denied);
  const status = await mf.dispatchFetch(url, { headers });
  assert.equal(status.status, 200);
});

test("preview, plan destination counts, reconnection, source cadence and pause", () => {
  const s = new MemoryStore(),
    e = env({} as D1Database);
  const add = (alias: string) => destinationLimit(e, s, alias, Date.now());
  assert.throws(() => add("new"), { code: "SERVICE_REQUIRED" });
  s.put("entitlement", {
    plan: "professional",
    kind: "subscription",
    until: Date.now() + 3600000,
  });
  for (const alias of ["a", "b", "c"])
    s.put("account:" + alias, { alias, active: true });
  add("b");
  assert.throws(() => add("new"), { code: "DESTINATION_LIMIT" });
  s.put("entitlement", {
    plan: "autonomous",
    kind: "subscription",
    until: Date.now() + 3600000,
  });
  add("new");
  for (const alias of ["d", "e"])
    s.put("account:" + alias, { alias, active: true });
  assert.throws(() => add("new"), { code: "DESTINATION_LIMIT" });
  const allow = (intervalMinutes: number) =>
    automationLimit(e, s, { id: "new", intervalMinutes });
  assert.throws(() => allow(239), { code: "AUTOMATION_INTERVAL" });
  for (const id of ["first", "second"])
    s.put("profile:" + id, { id, enabled: true });
  assert.throws(() => allow(240), { code: "AUTOMATION_LIMIT" });
  s.put("profile:first", { id: "first", enabled: false });
  allow(240);
});

test("commercial checkout pins both GBP totals, inclusive automatic tax and billing location for new and returning customers", async () => {
  for (const plan of ["professional", "autonomous"]) {
    const store = new MemoryStore(),
      known = plan === "autonomous";
    if (known) store.put("billing:customer", "cus_current");
    const expected = known ? 2900 : 1200,
      priceId = known ? "price_auto" : "price_pro";
    const calls: any[] = [];
    const stripe: any = {
      prices: {
        retrieve: async (id: string) => ({
          ...item.price,
          id,
          active: true,
          livemode: false,
          unit_amount: expected,
        }),
      },
      checkout: {
        sessions: {
          create: async (params: any) => {
            calls.push(params);
            return {
              id: "cs_checkout",
              livemode: false,
              url: "https://checkout.stripe.com/c/pay/fixture",
            };
          },
        },
      },
    };
    const billing = new Billing(store, env({} as D1Database), w, stripe);
    const quote = await billing.quote({ mode: "subscription", plan }, owner);
    assert.equal(quote.amount, expected);
    assert.equal(quote.automaticTax, true);
    await billing.checkout({ quote: quote.id }, owner);
    await billing.checkout({ quote: quote.id }, owner);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].automatic_tax, { enabled: true });
    assert.equal(calls[0].billing_address_collection, "required");
    assert.equal(calls[0].line_items[0].price, priceId);
    assert.equal(calls[0].customer_update?.address, known ? "auto" : undefined);
    assert.equal(calls[0].adaptive_pricing.enabled, false);
  }
});
