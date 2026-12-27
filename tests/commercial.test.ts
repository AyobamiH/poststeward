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
import { SocialProviders } from "../src/providers.ts";
import { EffectLedgerProviders } from "../src/effects.ts";
import { digest } from "../src/common.ts";
import { stripeWebhook } from "../src/billing.ts";
import { createHmac } from "node:crypto";
import { closeStoppedOrder } from "../src/allowance.ts";
import { Billing } from "../src/billing.ts";
import { invalidateRestoredAuthority } from "../src/recovery-local.ts";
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
async function paidSubscription(db: D1Database) {
  const store = new MemoryStore();
  store.put("workspace", w);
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
  return { billing, client, store };
}

for (const [plan, amount, priceId] of [
  ["professional", 1200, "price_pro"],
  ["autonomous", 2900, "price_auto"],
] as const) test("Restore reconciles the paid GBP " + plan + " period without recreating a quote", async t => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const { billing, store, client } = await paidSubscription(db);
  await invalidateRestoredAuthority(store, env(db), w, Date.now(), "restore-GBP");
  const session = { ...await client.checkout.sessions.retrieve(), amount_total: amount,
    created: now, metadata: { workspace:w, quote:"approved" } };
  const subscription = { ...sub, items: { has_more:false, data: [
    {...item,price:{...item.price,id:String(priceId),unit_amount:amount}},
  ]}, latest_invoice:{...invoice, total:amount, amount_paid:amount} };
  client.checkout.sessions.list = async () => ({has_more:false, data:[session]});
  client.checkout.sessions.retrieve = async () => session;
  client.subscriptions.list = async () => ({has_more:false, data:[subscription]});
  client.subscriptions.retrieve = async () => subscription;
  client.paymentIntents.retrieve = async () => ({...intent, amount_received:amount,
    latest_charge:{...charge,amount_captured:amount}});
  assert.equal(store.get("quote:approved"),undefined);
  subscription.items.has_more=true;
  await assert.rejects(billing.reconcile(),{code:"BILLING_RECOVERY_PENDING"});
  subscription.items.has_more=false;
  subscription.items.data[0].price.id="price_unknown";
  await assert.rejects(billing.reconcile(),{code:"BILLING_RECOVERY_PENDING"});
  subscription.items.data[0].price.id=priceId;
  session.automatic_tax.status="failed";
  await assert.rejects(billing.reconcile(),{code:"TAX_UNVERIFIED"});
  assert.equal(await db.prepare("SELECT count(*) n FROM service_periods").first("n"),0);
  session.automatic_tax.status="complete";
  await billing.reconcile();
  await billing.reconcile();
  assert.equal(store.get("quote:approved"),undefined);
  assert.equal(store.get<any>("entitlement").plan,plan);
  assert.equal(await db.prepare("SELECT count(*) n FROM service_periods").first("n"),1);
  assert.equal(await db.prepare("SELECT plan FROM service_periods").first("plan"),plan);
});

test("stale Stripe replies cannot restore deleted billing state or replace a newer purchase", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const { billing, client, store } = await paidSubscription(db);
  const session = client.checkout.sessions.retrieve;
  client.checkout.sessions.retrieve = async () => {
    store.data.clear();
    return session();
  };
  await assert.rejects(billing.reconcile(), { code: "BILLING_RECOVERY_CHANGED" });
  assert.equal(store.data.size, 0);
  assert.equal(await db.prepare("SELECT count(*) n FROM stripe_customers").first("n"), 0);

  for (const restore of [false, true]) {
    const h = await paidSubscription(db);
    const replacement = { quote: "next", session: "cs_next", mode: "subscription", status: "pending" };
    h.client.paymentIntents.retrieve = async () => {
      if (restore) {
        // Same workspace and attempt after recovery, with a new restore nonce.
        const original = h.store.get("billing:attempt");
        await invalidateRestoredAuthority(h.store, env(db), w, Date.now(), "new-restore");
        h.store.put("billing:attempt", original);
        h.store.put("billing:recovery-complete", { at: Date.now() });
      } else h.store.put("billing:attempt", replacement);
      return intent;
    };
    await assert.rejects(h.billing.reconcile(), {
      code: restore ? "BILLING_RECOVERY_CHANGED" : "BILLING_ATTEMPT_CHANGED",
    });
    assert.equal(h.store.get("entitlement"), undefined);
    if (!restore) assert.deepEqual(h.store.get("billing:attempt"), replacement);
    assert.equal(await db.prepare("SELECT count(*) n FROM service_periods").first("n"), 0);
  }
});

test("D1 blocks stale customer mapping and paid capacity when recovery starts during Stripe I/O", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const { billing, client, store } = await paidSubscription(db);
  const session = client.checkout.sessions.retrieve;
  client.checkout.sessions.retrieve = async () => {
    await db.prepare("INSERT INTO workspace_controls(workspace,publishing_quarantined,reason,quarantined_at,updated_at) VALUES (?,1,'fixture',?,?)")
      .bind(w, Date.now(), Date.now()).run();
    return session();
  };
  await assert.rejects(billing.reconcile(), { code: "BILLING_RECOVERY_CHANGED" });
  assert.equal(store.get("billing:customer"), undefined);
  assert.equal(await db.prepare("SELECT count(*) n FROM stripe_customers").first("n"), 0);
  await assert.rejects(period(db), { code: "SERVICE_PAYMENT_BLOCKED" });
  assert.equal(await db.prepare("SELECT count(*) n FROM service_periods").first("n"), 0);
});

test("subscription reconciliation grants Professional only from paid evidence and revokes after partial refund", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const { billing, client, store } = await paidSubscription(db);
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
    total_details: { amount_tax: 60 },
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
        balance_transaction: {
          id: "txn_usage",
          source: "ch_usage",
          status: "available",
          currency: "usd",
          amount: 500,
          fee: 25,
          net: 475,
        },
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
  const attempts: string[] = [];
  const base = new SocialProviders(
    async (url) => {
      attempts.push(String(url));
      return Response.json({
        data: { id: "429", author_id: "author", text: "approved" },
      });
    },
    undefined,
    reserve,
  );
  const ledger = new EffectLedgerProviders(base, db, w);
  const delivery: any = {
    id: "delivery1",
    provider: "x",
    identity: { id: "author" },
    account: "my-account",
    binding: 1,
    fingerprint: "delivery1",
    text: "approved",
    digest: "post-digest",
    actor: owner,
  };
  const cred = { accessToken: "fixture" };
  const send = (d = delivery) => ledger.publish(d, cred);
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
  session.payment_intent.latest_charge.balance_transaction.status = "pending";
  await assert.rejects(reconcile(), { code: "ALLOWANCE_SETTLEMENT_PENDING" });
  session.payment_intent.latest_charge.balance_transaction.status = "available";
  session.total_details.amount_tax = 80;
  await assert.rejects(reconcile(), { code: "ALLOWANCE_SETTLEMENT_PENDING" });
  session.total_details.amount_tax = 60;
  await Promise.all([reconcile(), reconcile()]);
  // Paid writes alone cannot start a post. No partial holds or API quota debits.
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  assert.equal(attempts.length, 0);
  assert.equal(
    await db
      .prepare("SELECT count(*) FROM provider_reservations")
      .first("count(*)"),
    0,
  );
  assert.equal(
    await db.prepare("SELECT count(*) FROM service_usage").first("count(*)"),
    0,
  );
  const vid = crypto.randomUUID();
  const verifySession = structuredClone(session);
  verifySession.id = "cs_v";
  verifySession.metadata.usage_order = vid;
  verifySession.client_reference_id = "usage-" + vid;
  verifySession.payment_intent.metadata.usage_order = vid;
  verifySession.payment_intent.id =
    verifySession.payment_intent.latest_charge.payment_intent = "pi_v";
  verifySession.payment_intent.latest_charge.id = "ch_v";
  verifySession.payment_intent.latest_charge.balance_transaction.id =
    "txn_verify";
  verifySession.payment_intent.latest_charge.balance_transaction.source =
    "ch_v";
  const verifyClient: any = {
    ...client,
    checkout: {
      sessions: {
        create: async () => ({
          url: "https://checkout.stripe.com/c/pay/v",
          id: "cs_v",
          livemode: false,
        }),
        retrieve: async () => verifySession,
      },
    },
  };
  await checkoutAllowance(
    e,
    w,
    { ...input, id: vid, operation: "x.verify" },
    verifyClient,
  );
  await reconcileAllowance(db, verifyClient, w, vid, false, "cs_v");
  await spending(e, w, { action: "limit", meter: "provider", cap: 1 });
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  await spending(e, w, { action: "limit", meter: "provider", cap: 2 });
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) =>
      send({ ...delivery, fingerprint: "fp-" + i }),
    ),
  );
  assert.equal(
    results.filter((r) => r.status === "fulfilled").length,
    1,
    JSON.stringify(results),
  );
  assert.equal(attempts.length, 1);
  const winner = {
    ...delivery,
    fingerprint: "fp-" + results.findIndex((r) => r.status === "fulfilled"),
    postId: "429",
  };
  const reads = await Promise.allSettled([
    ledger.verify(winner, cred),
    ledger.verify(winner, cred),
  ]);
  assert.equal(
    reads.filter((r) => r.status === "fulfilled" && r.value.verified).length,
    1,
  );
  assert.equal(attempts.length, 2);
  assert.equal(
    await db
      .prepare(
        "SELECT sum(reserved_usd_micros) AS n FROM provider_reservations",
      )
      .first("n"),
    205000,
  );
  assert.equal(
    await db
      .prepare("SELECT used FROM service_usage WHERE meter='provider'")
      .first("used"),
    2,
  );
  assert.equal(
    await db
      .prepare("SELECT used FROM service_usage WHERE meter='deliveries'")
      .first("used"),
    1,
  );
  await spending(e, w, { action: "limit", meter: "provider", cap: 10 });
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
    2,
  );
  assert.equal(
    await db
      .prepare("SELECT max(cumulative_usd_micros) n FROM provider_reservations")
      .first("n"),
    200000,
  );
  await db
    .prepare("UPDATE provider_orders SET checked=0 WHERE id=?")
    .bind(id)
    .run();
  await assert.rejects(send(), { code: "PROVIDER_FUNDING_REQUIRED" });
  session.payment_intent.latest_charge.amount_refunded = 1;
  await refreshAllowances(e, client, w);
  assert.ok(
    await db
      .prepare("SELECT revoked FROM provider_orders WHERE id=?")
      .bind(id)
      .first("revoked"),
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

test("lost Checkout response, ambiguous inventory and owner stop reconcile without a second purchase", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await period(db);
  const e = env(db),
    id = crypto.randomUUID(),
    other = crypto.randomUUID();
  const request = {
    id,
    operation: "x.identity",
    executor: "owner",
    accept: true,
    amount: 500,
    capacity: 4000000,
  };
  const s: any = {
    id: "cs_lost",
    customer: charge.customer,
    metadata: { workspace: w, usage_order: id },
    mode: "payment",
    livemode: false,
    status: "open",
    client_reference_id: "usage-" + id,
    payment_status: "unpaid",
  };
  let created = 0,
    expired = 0,
    more = true;
  const stripe: any = {
    prices: {
      retrieve: async () => ({
        id: "price_x",
        active: true,
        livemode: false,
        currency: "usd",
        unit_amount: 500,
        type: "one_time",
        tax_behavior: "inclusive",
      }),
    },
    checkout: {
      sessions: {
        create: async () => {
          created++;
          throw Error("Response lost");
        },
        list: async (params: any) => {
          assert.equal(params.customer, charge.customer);
          return { data: [s], has_more: more };
        },
        retrieve: async (session: string) => {
          assert.equal(session, s.id);
          return s;
        },
        expire: async (session: string) => {
          assert.equal(session, s.id);
          expired++;
          s.status = "expired";
          throw Error("Acknowledgement lost");
        },
      },
    },
  };
  await assert.rejects(
    checkoutAllowance(e, w, request, stripe),
    /Response lost/,
  );
  const retry = () =>
    checkoutAllowance(e, w, { ...request, id: other }, stripe);
  await assert.rejects(retry(), { code: "ALLOWANCE_ORDER_CONFLICT" });
  await assert.rejects(reconcileAllowance(db, stripe, w, id, false), {
    code: "ALLOWANCE_RECONCILIATION_PENDING",
  });
  more = false;
  await reconcileAllowance(db, stripe, w, id, false);
  assert.equal(
    await db
      .prepare("SELECT checkout FROM provider_orders WHERE id=?")
      .bind(id)
      .first("checkout"),
    s.id,
  );
  await spending(e, "other-workspace", { action: "revoke", id });
  await closeStoppedOrder(e, "other-workspace", id, stripe);
  assert.equal(expired, 0);
  await spending(e, w, { action: "revoke", id });
  await assert.rejects(
    closeStoppedOrder(e, w, id, stripe),
    /Acknowledgement lost/,
  );
  await refreshAllowances(e, stripe, w);
  await closeStoppedOrder(e, w, id, stripe);
  assert.equal(created, 1);
  assert.equal(expired, 1);
  const row: any = (await spending(e, w)).providers[0];
  assert.ok(row.closed);
  assert.equal(row.available, 0);
  assert.equal(
    await db.prepare("SELECT COUNT(*) n FROM provider_allocations").first("n"),
    0,
  );
});
test("signed refund delivery is idempotent across workspaces and cannot be forged or sent from the wrong Stripe mode", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await period(db);
  const e = env(db);
  const req = (live = false, secret = e.STRIPE_WEBHOOK_SECRET!) => {
    const stamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      id: "evt_reversal",
      type: "charge.refunded",
      livemode: live,
      data: { object: { object: "charge", id: charge.id } },
    });
    const sig = createHmac("sha256", secret)
      .update(stamp + "." + body)
      .digest("hex");
    return new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=" + stamp + ",v1=" + sig },
      body,
    });
  };
  await assert.rejects(stripeWebhook(req(false, "wrong"), e), {
    code: "INVALID_SIGNATURE",
  });
  await assert.rejects(stripeWebhook(req(true), e), {
    code: "BILLING_MODE_MISMATCH",
  });
  await meter(e, w, "source");
  await Promise.all([stripeWebhook(req(), e), stripeWebhook(req(), e)]);
  await assert.rejects(meter(e, w, "source"), denied);
  assert.equal(
    await db.prepare("SELECT COUNT(*) n FROM payment_blocks").first("n"),
    1,
  );
});

test("agent discovery distinguishes a free sample from paid capabilities", async () => {
  const { plans } = await import("../src/operations/catalog.ts");
  const { openapi } = await import("../src/discovery.ts");
  assert.deepEqual(plans.free.features, ["sample_preview"]);
  assert.ok(plans.professional.features.includes("explicit_scheduling"));
  assert.equal(plans.advanced.includes, "professional");
  assert.match(openapi().info.description, /separate customer funding/);
});

test("future work checks exact workspace, period, principal and remaining capacity without debiting", async (t) => {
  const { checkScheduleCapacity } = await import("../src/schedule-capacity.ts");
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const e = env(db), due = Date.now() + 600_000;
  await period(db);
  const deniedPeriod = {code:"SCHEDULE_PERIOD"};
  await checkScheduleCapacity(e, owner, due, ["threads"]);
  await assert.rejects(checkScheduleCapacity(e, {...owner, workspace:"other"}, due, ["threads"]), deniedPeriod);
  await assert.rejects(checkScheduleCapacity(e, owner, item.current_period_end * 1000, ["linkedin"]), deniedPeriod);
  await assert.rejects(checkScheduleCapacity(e, {...owner, grant:"missing"}, due, ["threads"]), deniedPeriod);
  await assert.rejects(checkScheduleCapacity(e, owner, due, ["threads"], "other-installation"), deniedPeriod);
  await assert.rejects(checkScheduleCapacity(e, owner, due, ["x"]), {code:"SCHEDULE_FUNDING"});
  await spending(e, w, {action:"limit",meter:"deliveries",cap:1});
  await assert.rejects(checkScheduleCapacity(e, owner, due, ["threads","linkedin"]), {code:"SCHEDULE_LIMIT"});
  await checkScheduleCapacity(e, owner, due, ["threads"]);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM service_usage").first("n"),0);
  await meter(e,w,"deliveries");
  await assert.rejects(checkScheduleCapacity(e,owner,due,["threads"]),{code:"SCHEDULE_LIMIT"});
  await revokeCharge(db, charge.id);
  await assert.rejects(checkScheduleCapacity(e,owner,due,["threads"]),deniedPeriod);
});

test("a rejected replacement leaves the original schedule intact and cancellable", async (t) => {
  const {harness} = await import("./helpers.ts");
  const {db,mf} = await runtime();
  t.after(() => mf.dispose());
  const h = harness();
  await h.setup("linkedin");
  await period(db);
  const c = await h.campaign();
  const replacement = await h.campaign("Revised copy.");
  Object.assign(h.env, {IDENTITY:db, COMMERCIAL_CONTROLS:"enforced"});
  const first = await h.run("schedule_create", {
    campaign:c.id,at:new Date(Date.now()+300_000).toISOString(),timezone:"UTC",idempotencyKey:"before-stop",
  });
  const delivery = first.deliveries[0].id;
  await spending(env(db), w,{action:"limit",meter:"deliveries",cap:0});
  await assert.rejects(h.run("schedule_replace", {
    campaign:replacement.id,delivery,at:new Date(Date.now()+600_000).toISOString(),
    timezone:"UTC",idempotencyKey:"replace-stopped",
  }), {code:"SCHEDULE_LIMIT"});
  assert.equal(h.store.get<any>("delivery:"+delivery).status,"scheduled");
  assert.equal((await h.run("schedule_cancel",{delivery,idempotencyKey:"cancel-stopped"})).cancelled,true);
  assert.equal(h.calls.publish,0);
});

test("future X capacity binds both funded operations to the exact scheduler", async (t) => {
  const {checkScheduleCapacity} = await import("../src/schedule-capacity.ts");
  const {tariff} = await import("../src/provider-funding.ts");
  const {db,mf} = await runtime();
  t.after(() => mf.dispose());
  await period(db);
  const due = Date.now()+300_000;
  const admission = (n=1) => checkScheduleCapacity(env(db),owner,due,Array(n).fill("x"));
  const missing = {code:"SCHEDULE_FUNDING"};
  const allocate = async (operation:string, principal:string, capacity:number) => {
    const id = crypto.randomUUID(), key = await digest([principal]);
    const start = Date.now()-1000, end = due+120_000;
    await db.prepare(`INSERT INTO provider_orders
      (id,workspace,customer,subject,operation,tariff,price,amount_cents,capacity,created,expires,payment,charge,checked,tax_cents,fee_cents,balance_ref)
      VALUES (?,?,?,?,?,?,'price_x',500,?,?,?,?,?,?,0,25,?)`)
      .bind(id,w,charge.customer,key,operation,tariff,capacity,start,end,"pi_"+id,"ch_"+id,start,"txn_"+id).run();
    await db.prepare("INSERT INTO provider_allocations VALUES (?,?,?,?,?,?,?,?,?,?,NULL)")
      .bind(id,charge.customer,"pi_"+id,w,key,operation,tariff,capacity,start,end).run();
    return id;
  };
  await allocate("x.create","background",200000);
  await allocate("x.verify","owner",5000);
  await assert.rejects(admission(), missing);
  const id = await allocate("x.verify","background",5000);
  await admission();
  await assert.rejects(admission(2),missing);
  await spending(env(db),w,{action:"revoke",id});
  await assert.rejects(admission(),missing);
  assert.equal(await db.prepare("SELECT count(*) AS n FROM provider_reservations").first("n"),0);
});

async function invoiceSnapshot(db: D1Database) {
  return {
    period: await db
      .prepare("SELECT * FROM service_periods WHERE invoice=?")
      .bind(invoice.id)
      .first(),
    charges: (
      await db
        .prepare(
          "SELECT charge,invoice FROM service_charges WHERE invoice=? ORDER BY charge",
        )
        .bind(invoice.id)
        .all()
    ).results,
  };
}
const alternatePayment = {
  ...intent,
  id: "pi_alternate",
  latest_charge: {
    ...charge,
    id: "ch_alternate",
    payment_intent: "pi_alternate",
  },
};
const alternatePeriod = (db: D1Database) =>
  recordPeriod(
    db,
    w,
    "professional",
    sub,
    charge.customer,
    item,
    [alternatePayment],
    1200,
  );

for (const preblocked of [false, true]) {
  test(`rejected alternate charge leaves invoice unchanged (preblocked=${preblocked})`, async (t) => {
    const { db, mf } = await runtime();
    t.after(() => mf.dispose());
    await period(db);
    await meter(env(db), w, "requests");
    if (preblocked) await revokeCharge(db, "ch_alternate");
    const original = await invoiceSnapshot(db);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(alternatePeriod(db), {
        code: "SERVICE_PAYMENT_BLOCKED",
      });
      assert.deepEqual(await invoiceSnapshot(db), original);
    }
    if (!preblocked) await revokeCharge(db, "ch_alternate");
    await meter(env(db), w, "requests");
    await period(db);
    await revokeCharge(db, charge.id);
    await assert.rejects(meter(env(db), w, "requests"), denied);
  });
}

test("competing first charges leave exactly one valid invoice mapping", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const results = await Promise.allSettled([period(db), alternatePeriod(db)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.filter(
      (r) =>
        r.status === "rejected" && r.reason.code === "SERVICE_PAYMENT_BLOCKED",
    ).length,
    1,
  );
  assert.equal((await invoiceSnapshot(db)).charges.length, 1);
  await meter(env(db), w, "requests");
  const first = await db
    .prepare("SELECT charge FROM service_charges WHERE invoice=?")
    .bind(invoice.id)
    .first<{ charge: string }>();
  await (first?.charge === charge.id ? period(db) : alternatePeriod(db));
  assert.equal(
    await db
      .prepare(
        "SELECT used FROM service_usage WHERE invoice=? AND meter='requests'",
      )
      .bind(invoice.id)
      .first("used"),
    1,
  );
});

test("a preblocked original charge cannot create a service period", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await revokeCharge(db, charge.id);
  await assert.rejects(period(db), { code: "SERVICE_PAYMENT_BLOCKED" });
  assert.deepEqual(await invoiceSnapshot(db), { period: null, charges: [] });
});

test("transaction rolls back if a trigger ignores the invoice charge insertion", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  await db
    .prepare(
      "CREATE TRIGGER ignore_charge_insert BEFORE INSERT ON service_charges WHEN NEW.charge IS NOT NULL BEGIN SELECT RAISE(IGNORE); END",
    )
    .run();
  try {
    await assert.rejects(period(db));
    assert.deepEqual(await invoiceSnapshot(db), { period: null, charges: [] });
    await assert.rejects(meter(env(db), w, "requests"), denied);
  } finally {
    await db.prepare("DROP TRIGGER ignore_charge_insert").run();
  }
});

for (const duplicate of [false, true]) {
  test(`historical ${duplicate ? "duplicate" : "orphan"} invoice linkage fails closed without mutation`, async (t) => {
    const { db, mf } = await runtime();
    t.after(() => mf.dispose());
    await period(db);
    if (duplicate)
      await db
        .prepare("INSERT INTO service_charges VALUES(?,?)")
        .bind("ch_alternate", invoice.id)
        .run();
    else
      await db
        .prepare("DELETE FROM service_charges WHERE invoice=?")
        .bind(invoice.id)
        .run();
    const before = await invoiceSnapshot(db);
    if (duplicate)
      await assert.rejects(period(db), { code: "SERVICE_PAYMENT_BLOCKED" });
    else await assert.rejects(period(db));
    await assert.rejects(meter(env(db), w, "requests"), denied);
    assert.deepEqual(await invoiceSnapshot(db), before);
    assert.equal(
      await db
        .prepare("SELECT count(*) AS n FROM service_usage WHERE invoice=?")
        .bind(invoice.id)
        .first("n"),
      0,
    );
  });
}

test("invoice lineage lookup uses the additive non-unique index", async (t) => {
  const { db, mf } = await runtime();
  t.after(() => mf.dispose());
  const indexes = (
    await db
      .prepare("PRAGMA index_list('service_charges')")
      .all<{ name: string; unique: number }>()
  ).results;
  assert.ok(
    indexes.some(
      (i) => i.name === "service_charges_invoice_lookup" && i.unique === 0,
    ),
  );
  const plan = (
    await db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT count(*) FROM service_charges WHERE invoice=?",
      )
      .bind(invoice.id)
      .all<{ detail: string }>()
  ).results;
  assert.ok(
    plan.some((r) => r.detail.includes("service_charges_invoice_lookup")),
  );
});

test("idle recovery requests a wake without refreshing or reinstating paid capacity", async () => {
  const {recoverIdleSubscriptions} = await import("../src/billing.ts");
  const {mf,db} = await runtime();
  try {
    const calls: string[] = [];
    const local = env(db);
    local.WORKSPACES = {
      idFromName:(name:string)=>name,
      get:(name:string)=>({fetch:async(url:string)=>{
        assert.equal(url,"https://workspace.internal/billing/wake");
        calls.push(name);
        return new Response(null,{status:204});
      }}),
    } as unknown as Env["WORKSPACES"];
    await period(db);
    await recoverIdleSubscriptions(local);
    assert.deepEqual(calls,[]);
    await db.prepare("UPDATE service_periods SET checked=checked-9000000").run();
    await recoverIdleSubscriptions(local);
    assert.deepEqual(calls,[w]);
    await assert.rejects(meter(local,w,"requests"));
    await revokeCharge(db,charge.id);
    await recoverIdleSubscriptions(local);
    assert.deepEqual(calls,[w]);
  } finally {await mf.dispose();}
});
