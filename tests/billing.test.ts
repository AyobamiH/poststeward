import Stripe from "stripe";
import { help } from "../src/discovery.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Billing, stripeWebhook } from "../src/billing.ts";
import { MemoryStore, environment, owner } from "./helpers.ts";
import type { Entitlement } from "../src/types.ts";
import { Challenge, Credential } from "mppx";
function setup() {
  const store = new MemoryStore(),
    env = {
      ...environment,
      ADVANCED_ENABLED: "true",
      MPP_ENABLED: "true",
      MPP_SECRET: "test-secret-".repeat(5),
      STRIPE_SECRET_KEY: "sk_test_not_real",
      STRIPE_PROFILE_ID: "profile_test_not_real",
      STRIPE_PRICE_ID: "price_test",
      ADVANCED_PRICE_AMOUNT_PENCE: "500",
      STRIPE_WEBHOOK_SECRET: "whsec_test_only",
    };
  const calls: any[] = [];
  const client: any = {
    rawRequest: async () => {
      throw new Error("Unexpected Stripe network request");
    },
    prices: {
      retrieve: async () => ({
        id: "price_test",
        livemode: false,
        active: true,
        tax_behavior: "inclusive",
        currency: "gbp",
        unit_amount: 500,
        recurring: { interval: "month", interval_count: 1 },
      }),
    },
    checkout: {
      sessions: {
        create: async (p: any, o: any) => {
          calls.push({ p, o });
          return { id: "cs_test", url: "https://checkout.stripe.com/test", livemode: false };
        },
        retrieve: async () => ({
          id: "cs_test",
          client_reference_id: owner.workspace,
          metadata: { quote: store.get<any>("billing:attempt").quote },
          livemode: false,
          status: "open",
          subscription: null,
        }),
      },
    },
    paymentIntents: {
      search: async () => ({ data: [] }),
      retrieve: async () => null,
    },
  };
  return {
    store,
    env,
    client,
    calls,
    billing: new Billing(store, env, owner.workspace, client),
  };
}
test("SDK payment verification grants one exact month and replay creates no second charge", async () => {
  const h = setup();
  let charges = 0;
  let paid: any;
  h.client.paymentIntents.create = async (params: any, options: any) => {
    charges++;
    assert.equal(params.amount, 500);
    assert.match(options.idempotencyKey, /^mpp-pass:/);
    paid = {
      ...params,
      id: "pi_simulated",
      status: "succeeded",
      livemode: false,
      latest_charge: { refunded: false, amount_refunded: 0, disputed: false },
    };
    return paid;
  };
  h.client.paymentIntents.retrieve = async () => paid;
  const quote = await h.billing.quote({ mode: "pass" }, owner);
  const url = "https://publish.example/payments/" + quote.id;
  const response = await h.billing.machinePayment(
    new Request(url, { method: "POST", body: "{}" }),
    owner,
    quote.id,
  );
  const challenge = Challenge.fromResponse(response);
  const header = Credential.serialize({
    challenge,
    payload: { spt: "spt_simulated", externalId: quote.id },
  });
  const purchase = () =>
    h.billing.machinePayment(
      new Request(url, {
        method: "POST",
        headers: { "Payment-Authorization": header },
        body: "{}",
      }),
      owner,
      quote.id,
    );
  assert.equal((await purchase()).status, 200);
  assert.equal(h.store.get<Entitlement>("entitlement")?.until, quote.end);
  assert.equal((await purchase()).status, 200);
  assert.equal(charges, 1);
  paid.latest_charge.refunded = true;
  await h.billing.reconcile();
  assert.equal(h.store.get<Entitlement>("entitlement")?.revoked, true);
});
test("altering an SDK payment challenge never reaches Stripe", async () => {
  const h = setup();
  let charges = 0;
  h.client.paymentIntents.create = async () => {
    charges++;
    throw new Error("Must not charge");
  };
  const quote = await h.billing.quote({ mode: "pass" }, owner);
  const url = "https://publish.example/payments/" + quote.id;
  const response = await h.billing.machinePayment(
    new Request(url, { method: "POST", body: "{}" }),
    owner,
    quote.id,
  );
  const challenge = Challenge.fromResponse(response);
  (challenge.request as any).amount = "1";
  const header = Credential.serialize({
    challenge,
    payload: { spt: "spt_simulated", externalId: quote.id },
  });
  const result = await h.billing.machinePayment(
    new Request(url, {
      method: "POST",
      headers: { "Payment-Authorization": header },
      body: "{}",
    }),
    owner,
    quote.id,
  );
  assert.equal(result.status, 402);
  assert.equal(charges, 0);
  assert.equal(h.store.get("entitlement"), undefined);
});
test("disabled deployment cannot quote or charge for incomplete Advanced", async () => {
  const store = new MemoryStore(),
    billing = new Billing(store, environment, owner.workspace);
  await assert.rejects(billing.quote({ mode: "subscription" }, owner), {
    code: "BILLING_UNAVAILABLE",
  });
});
test("quote fixes configured GBP amount and one-time access does not auto-renew", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "pass" }, owner);
  assert.equal(q.amount, 500);
  assert.equal(q.currency, "gbp");
  assert.equal(q.autoRenew, false);
  assert.equal(q.workspace, owner.workspace);
  assert.ok(q.end > q.start + 27 * 86400000);
});
test("cross-workspace or cross-actor checkout cannot charge", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  await assert.rejects(
    h.billing.checkout({ quote: q.id }, { ...owner, id: "other" }),
    { code: "INVALID_QUOTE" },
  );
  await assert.rejects(
    h.billing.checkout({ quote: q.id }, { ...owner, workspace: "other" }),
    { code: "INVALID_QUOTE" },
  );
  assert.equal(h.calls.length, 0);
});
test("duplicate checkout retrieves the stored attempt and never grants on session creation", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  const one = await h.billing.checkout({ quote: q.id }, owner),
    two = await h.billing.checkout({ quote: q.id }, owner);
  assert.equal(one.url, two.url);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get("entitlement"), undefined);
  assert.match(h.calls[0].o.idempotencyKey, /^checkout:/);
  assert.equal(h.calls[0].p.line_items[0].price, "price_test");
});
test("price mismatch fails before any checkout session is created", async () => {
  const h = setup();
  h.client.prices.retrieve = async () => ({
    id: "wrong",
    active: true,
    unit_amount: 5000,
    currency: "gbp",
    recurring: { interval: "month" },
  });
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  await assert.rejects(h.billing.checkout({ quote: q.id }, owner), {
    code: "PRICE_MISMATCH",
  });
  assert.equal(h.calls.length, 0);
});
test("active coverage blocks subscription and machine-payment overlap", async () => {
  const h = setup();
  h.store.put("entitlement", {
    kind: "subscription",
    until: Date.now() + 86400000,
    reference: "sub_test",
  } satisfies Entitlement);
  await assert.rejects(h.billing.quote({ mode: "pass" }, owner), {
    code: "ALREADY_COVERED",
  });
  await assert.rejects(h.billing.quote({ mode: "subscription" }, owner), {
    code: "ALREADY_COVERED",
  });
});
test("MPP challenge is generated by the installed SDK without charging", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "pass" }, owner);
  const response = await h.billing.machinePayment(
    new Request("https://publish.example/payments/" + q.id, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: "{}",
    }),
    owner,
    q.id,
  );
  assert.equal(response.status, 402);
  const header = response.headers.get("www-authenticate");
  assert.ok(header?.includes("Payment"));
  assert.equal(h.store.get("entitlement"), undefined);
  assert.equal(h.calls.length, 0);
});
test("invalid MPP credential grants nothing", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "pass" }, owner);
  const response = await h.billing.machinePayment(
    new Request("https://publish.example/payments/" + q.id, {
      method: "POST",
      headers: {
        "Payment-Authorization": "Payment invalid",
        Accept: "application/json",
      },
      body: "{}",
    }),
    owner,
    q.id,
  );
  assert.equal(response.status, 402);
  assert.equal(h.store.get("entitlement"), undefined);
});
test("forged Stripe webhook never reaches a workspace or grants access", async () => {
  const h = setup();
  await assert.rejects(
    stripeWebhook(
      new Request("https://publish.example/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=fake" },
        body: JSON.stringify({
          type: "invoice.paid",
          data: { object: { metadata: { workspace: owner.workspace } } },
        }),
      }),
      { ...h.env, STRIPE_WEBHOOK_SECRET: "whsec_test_only" },
    ),
    { code: "INVALID_SIGNATURE" },
  );
});

test("staging sandbox Checkout does not require or enable Advanced or MPP", async () => {
  const h = setup();
  Object.assign(h.env, {
    DEPLOY_ENV: "staging", SIGNUP_MODE: "restricted",
    ADVANCED_ENABLED: "false", MPP_ENABLED: "false",
    STRIPE_SANDBOX_ENABLED: "true", STRIPE_WEBHOOK_SECRET: "whsec_sandbox",
  });
  h.client.prices.retrieve = async () => ({ id:"price_test", active:true, livemode:false, currency:"usd", unit_amount:500, recurring:{interval:"month",interval_count:1} });
  assert.equal((await h.billing.status()).sandbox, true);
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  await h.billing.checkout({ quote: q.id }, owner);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get("entitlement"), undefined);
  await assert.rejects(h.billing.quote({ mode: "pass" }, owner), { code: "MPP_UNAVAILABLE" });
  assert.equal(h.env.ADVANCED_ENABLED, "false");
});
test("sandbox enablement refuses production, public signup, missing webhook and live keys", async () => {
  for (const changed of [
    { DEPLOY_ENV: "production" }, { SIGNUP_MODE: "public" },
    { STRIPE_WEBHOOK_SECRET: "" }, { STRIPE_SECRET_KEY: "sk_live_not_real" },
  ]) {
    const h = setup();
    Object.assign(h.env, {
      DEPLOY_ENV: "staging", SIGNUP_MODE: "restricted",
      ADVANCED_ENABLED: "false", MPP_ENABLED: "false",
      STRIPE_SANDBOX_ENABLED: "true", STRIPE_WEBHOOK_SECRET: "whsec_sandbox",
    }, changed);
    await assert.rejects(h.billing.quote({ mode: "subscription" }, owner), { code: "BILLING_UNAVAILABLE" });
    assert.equal(h.calls.length, 0);
  }
});
test("a live Stripe Price is refused before reservation and sandbox price can then be retried", async () => {
  const h = setup();
  const retrieve = h.client.prices.retrieve;
  h.client.prices.retrieve = async () => ({ ...await retrieve(), livemode: true });
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  await assert.rejects(h.billing.checkout({ quote: q.id }, owner), { code: "PRICE_MISMATCH" });
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.get("billing:attempt"), undefined);
  h.client.prices.retrieve = retrieve;
  await h.billing.checkout({ quote: q.id }, owner);
  assert.equal(h.calls.length, 1);
});

test("subscription settlement reconciles once and later refund or dispute revokes confirmed coverage", async () => {
  for (const outcome of ["refund", "dispute"]) {
    const h = setup();
    const q = await h.billing.quote({ mode: "subscription" }, owner);
    await h.billing.checkout({ quote: q.id }, owner);
    h.client.checkout.sessions.retrieve = async () => ({
      id: "cs_test", client_reference_id: owner.workspace,
      metadata: { quote: q.id }, livemode: false, status: "complete",
      subscription: "sub_test",
    });
    const charge = { refunded: false, amount_refunded: 0, disputed: false };
    const until = Math.floor(Date.now() / 1000) + 86400;
    h.client.subscriptions = { retrieve: async (_id: string, params: any) => {
      assert.deepEqual(params.expand, ["latest_invoice.payments"]);
      return ({
      id: "sub_test", status: "active", customer: "cus_test", metadata: { workspace: owner.workspace },
      items: { data: [{ quantity: 1, current_period_end: until,
        price: { id: "price_test", unit_amount: 500, currency: "gbp" } }] },
      latest_invoice: { status: "paid", currency: "gbp", amount_paid: 500,
        payments: { has_more: false, data: [{ payment: { payment_intent: "pi_test" } }] } },
    }); } };
    h.client.paymentIntents.retrieve = async (id: string, params: any) => {
      assert.equal(id, "pi_test");
      assert.deepEqual(params.expand, ["latest_charge"]);
      return { id, livemode: false, status: "succeeded", currency: "gbp", latest_charge: charge };
    };
    const retrievePayment = h.client.paymentIntents.retrieve;
    h.client.paymentIntents.retrieve = async () => { throw new Error("Provider unavailable"); };
    await assert.rejects(h.billing.reconcile(), /Provider unavailable/);
    assert.equal(h.store.get("entitlement"), undefined);
    assert.equal(h.store.get<any>("billing:attempt").status, "pending");
    h.client.paymentIntents.retrieve = retrievePayment;
    await h.billing.reconcile();
    await h.billing.reconcile();
    assert.equal(h.store.get<Entitlement>("entitlement")?.until, until * 1000);
    assert.equal(h.calls.length, 1);
    if (outcome === "refund") charge.amount_refunded = 500;
    else charge.disputed = true;
    await h.billing.reconcile();
    assert.equal(h.store.get<Entitlement>("entitlement")?.revoked, true);
    assert.equal(h.calls.length, 1);
  }
});

test("interrupted Checkout retries preserve the integration identifier across worker reconstruction", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  const attempts: any[] = [];
  h.client.checkout.sessions.create = async (params: any, options: any) => {
    attempts.push({ params, options });
    if (attempts.length === 1) throw new Error("Simulated lost Stripe response");
    return { id: "cs_test", url: "https://checkout.stripe.com/test", livemode: false };
  };
  await assert.rejects(h.billing.checkout({ quote: q.id }, owner), {
    code: "CHECKOUT_PENDING_RECONCILIATION",
  });
  const restarted = new Billing(h.store, h.env, owner.workspace, h.client);
  await restarted.checkout({ quote: q.id }, owner);
  assert.equal(attempts.length, 2);
  assert.match(attempts[0].params.integration_identifier, /^poststeward_checkout_[a-z]{8}$/);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(h.store.get("entitlement"), undefined);
});

test("pre-upgrade quotes keep their original Checkout parameters on retry", async () => {
  const h = setup();
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  const legacy: any = h.store.get("quote:" + q.id);
  delete legacy.integrationIdentifier;
  delete legacy.priceId;
  legacy.currency="usd"; legacy.version="advanced-v1";
  h.client.prices.retrieve=async()=>({id:"price_test",active:true,livemode:false,currency:"usd",unit_amount:500,recurring:{interval:"month",interval_count:1}});
  h.store.put("quote:" + q.id, legacy);
  h.store.put("billing:attempt", {
    quote: q.id, mode: "subscription", startedAt: Date.now(), status: "pending",
  });
  await h.billing.checkout({ quote: q.id }, owner);
  assert.equal(h.calls.length, 1);
  assert.equal(Object.hasOwn(h.calls[0].p, "integration_identifier"), false);
  assert.equal(Object.hasOwn(h.calls[0].p, "custom_text"), false);
  assert.equal(h.calls[0].o.idempotencyKey, "checkout:" + owner.workspace + ":" + q.id);
});

test("billing evidence reads only this workspace and precedes status reconciliation", async () => {
  const h = setup();
  const order: string[] = [];
  h.env.IDENTITY = { prepare(sql: string) {
    assert.match(sql, /WHERE workspace=\? ORDER BY received_at DESC, id DESC LIMIT 20/);
    return { bind(workspace: string) {
      assert.equal(workspace, owner.workspace);
      return { async all() {
        order.push("ledger");
        return { success: true, results: [
          { id: "evt_complete", received_at: 100, completed_at: 200, private: "omit" },
          { id: "evt_pending", received_at: 300, completed_at: null },
        ] };
      } };
    } };
  } } as any;
  h.store.put("billing:attempt", { status: "pending" });
  h.billing.reconcile = async () => { order.push("reconcile"); };
  const result = await h.billing.status();
  assert.deepEqual(order, ["ledger", "reconcile"]);
  assert.equal(result.webhookEvidence.available, true);
  assert.deepEqual(result.webhookEvidence.events, [
    { id: "evt_complete", receivedAt: 100, completedAt: 200 },
    { id: "evt_pending", receivedAt: 300, completedAt: null },
  ]);
});
test("unavailable webhook ledger is not reported as a successful empty inventory", async () => {
  const h = setup();
  const result = await h.billing.status();
  assert.equal(result.webhookEvidence.available, false);
  assert.deepEqual(result.webhookEvidence.events, []);
});

function deletionSetup(subscriptions: any[] = []) {
  const h = setup();
  h.env.IDENTITY = { prepare: () => ({ bind: () => ({ first: async () => ({ customer: "cus_delete" }) }) }) } as any;
  let cancelCalls = 0;
  h.client.subscriptions = {
    list: async () => ({ has_more: false, data: subscriptions }),
    cancel: async (id: string, params: any) => {
      cancelCalls++;
      assert.deepEqual(params, { invoice_now: false, prorate: false });
      subscriptions.find(s => s.id === id).status = "canceled";
    },
    retrieve: async (id: string) => subscriptions.find(s => s.id === id),
  };
  return { ...h, cancelCalls: () => cancelCalls };
}
const deletionSubscription = () => ({ id: "sub_delete", customer: "cus_delete", livemode: false, metadata: { workspace: owner.workspace }, status: "active" });

test("deletion confirms workspace subscription cancellation and retries without another cancellation", async () => {
  const h = deletionSetup([deletionSubscription()]);
  assert.equal((await h.billing.clearForDeletion()).cleared, true);
  assert.equal(h.cancelCalls(), 1);
  await h.billing.clearForDeletion();
  assert.equal(h.cancelCalls(), 1);
  assert.equal(h.store.get("lifecycle:deleting"), true);
});

test("deletion rejects incomplete or cross-workspace inventory before cancellation", async () => {
  const h = deletionSetup([{ ...deletionSubscription(), metadata: { workspace: "another-workspace" } }]);
  await assert.rejects(h.billing.clearForDeletion(), { code: "BILLING_MAPPING_MISMATCH" });
  assert.equal(h.cancelCalls(), 0);
  h.client.subscriptions.list = async () => ({ data: [deletionSubscription()], has_more: true });
  await assert.rejects(h.billing.clearForDeletion(), { code: "BILLING_DELETE_PENDING" });
  assert.equal(h.cancelCalls(), 0);
});

test("deletion retains an unresolved Checkout attempt and fences an overlapping purchase claim", async () => {
  const h = deletionSetup();
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  h.store.put("billing:attempt", { quote: q.id, mode: "subscription", status: "pending", startedAt: Date.now() });
  await assert.rejects(h.billing.clearForDeletion(), { code: "BILLING_DELETE_PENDING" });
  assert.equal(h.store.get<any>("billing:attempt")?.quote, q.id);
  await assert.rejects(h.billing.checkout({ quote: q.id }, owner), { code: "WORKSPACE_DELETION_IN_PROGRESS" });
  assert.equal(h.calls.length, 0);
});

test("deletion blocks erasure when cancellation readback is not terminal", async () => {
  const h = deletionSetup([deletionSubscription()]);
  h.client.subscriptions.cancel = async () => ({ status: "canceled" });
  await assert.rejects(h.billing.clearForDeletion(), { code: "BILLING_DELETE_PENDING" });
});

test("deletion expires pending Checkout before cancelling its subscription", async () => {
  const h = deletionSetup([deletionSubscription()]);
  h.store.put("billing:attempt", { quote: "q_delete", mode: "subscription", status: "pending", session: "cs_delete" });
  let expired = false;
  h.client.checkout.sessions.retrieve = async () => ({ id: "cs_delete", status: expired ? "expired" : "open", client_reference_id: owner.workspace, metadata: { quote: "q_delete" }, livemode: false, customer: "cus_delete" });
  h.client.checkout.sessions.expire = async () => { expired = true; };
  await h.billing.clearForDeletion();
  assert.equal(expired, true);
  assert.equal(h.cancelCalls(), 1);
});

function recoverySetup() {
  const h = setup();
  h.env.MPP_ENABLED = "false";
  h.env.IDENTITY = { prepare: () => ({ bind: () => ({ first: async () => ({ customer: "cus_recover" }), run: async () => ({ success: true, meta: { changes: 1 } }) }) }) } as any;
  h.store.put("recovery:authority-invalidated", { at: Date.now() });
  const session: any = { id: "cs_recover", created: Math.floor(Date.now() / 1000), client_reference_id: owner.workspace,
    metadata: { workspace: owner.workspace, quote: "recovered-quote" }, livemode: false, mode: "subscription", status: "complete", customer: "cus_recover", subscription: "sub_recover" };
  const sub: any = { id: "sub_recover", customer: "cus_recover", metadata: { workspace: owner.workspace }, livemode: false, status: "active",
    items: { data: [{ quantity: 1, current_period_end: Math.floor(Date.now() / 1000) + 86400, price: { id: "price_test", unit_amount: 500, currency: "usd" } }] },
    latest_invoice: { status: "paid", currency: "usd", amount_paid: 500, payments: { has_more: false, data: [{ payment: { payment_intent: "pi_recover" } }] } } };
  h.client.checkout.sessions.list = async (params: any) => { assert.equal(params.customer, "cus_recover"); return { has_more: false, data: [session] }; };
  h.client.checkout.sessions.retrieve = async () => session;
  h.client.subscriptions = { list: async () => ({ has_more: false, data: [sub] }), retrieve: async () => sub };
  h.client.paymentIntents.retrieve = async () => ({ id: "pi_recover", livemode: false, status: "succeeded", currency: "usd", latest_charge: { refunded: false, amount_refunded: 0, disputed: false } });
  h.client.billingPortal = { sessions: { create: async (params: any) => { assert.equal(params.customer, "cus_recover"); return { url: "https://billing.stripe.com/test-recovery" }; } } };
  return { ...h, session, sub };
}

test("restore recovers existing subscription, coverage and Portal without a new Checkout", async () => {
  const h = recoverySetup();
  await h.billing.reconcile();
  assert.equal(h.store.get<any>("billing:attempt").session, "cs_recover");
  assert.equal(h.store.get<Entitlement>("entitlement")?.reference, "sub_recover");
  assert.equal(h.store.get("billing:customer"), "cus_recover");
  const portal = await h.billing.portal({ idempotencyKey: "recovered-portal" }, owner);
  assert.match(portal.url!, /^https:\/\/billing.stripe.com/);
  await assert.rejects(h.billing.quote({ mode: "subscription" }, owner), { code: "ALREADY_COVERED" });
  assert.equal(h.calls.length, 0);
});

test("incomplete recovery inventory blocks purchase and grants no access", async () => {
  const h = recoverySetup();
  h.client.checkout.sessions.list = async () => ({ has_more: true, data: [h.session] });
  await assert.rejects(h.billing.quote({ mode: "subscription" }, owner), { code: "BILLING_RECOVERY_PENDING" });
  assert.equal(h.store.get("entitlement"), undefined);
  assert.equal(h.store.get("billing:attempt"), undefined);
  assert.equal((await h.billing.status()).recoveryPending, true);
  assert.equal(h.calls.length, 0);
});

test("recovery rejects mismatched sessions and multiple open subscriptions", async () => {
  const h = recoverySetup();
  h.session.metadata.workspace = "another-workspace";
  await assert.rejects(h.billing.reconcile(), { code: "BILLING_MAPPING_MISMATCH" });
  h.session.metadata.workspace = owner.workspace;
  h.client.subscriptions.list = async () => ({ has_more: false, data: [h.sub, { ...h.sub, id: "sub_other" }] });
  await assert.rejects(h.billing.reconcile(), { code: "BILLING_RECOVERY_PENDING" });
  assert.equal(h.store.get("entitlement"), undefined);
  assert.equal(h.calls.length, 0);
});

test("recovery still verifies refund evidence and never grants from a subscription label", async () => {
  const h = recoverySetup();
  h.client.paymentIntents.retrieve = async () => ({ id: "pi_recover", livemode: false, status: "succeeded", currency: "usd", latest_charge: { refunded: true, amount_refunded: 500, disputed: false } });
  await h.billing.reconcile();
  assert.equal(h.store.get("entitlement"), undefined);
  assert.equal(h.store.get("billing:renewing"), true);
  const q = await h.billing.quote({ mode: "subscription" }, owner);
  await assert.rejects(h.billing.checkout({ quote: q.id }, owner), { code: "SUBSCRIPTION_STILL_OPEN" });
  assert.equal(h.calls.length, 0);
});

test("undecided GBP price fails before creating a quote or Checkout", async () => {
  const h = setup(); h.env.ADVANCED_PRICE_AMOUNT_PENCE = "";
  const status = await h.billing.status();
  assert.equal(status.price.currency, "gbp"); assert.equal(status.price.amount, null);
  assert.equal(status.methods.checkout.available, false);
  await assert.rejects(h.billing.quote({mode:"subscription"}, owner), {code:"BILLING_UNAVAILABLE"});
  assert.equal(h.store.list("quote:").length,0); assert.equal(h.calls.length,0);
});
test("quote locks its GBP price and receipt after the launch amount changes", async () => {
  const h = setup(); const q = await h.billing.quote({mode:"subscription"},owner);
  h.env.ADVANCED_PRICE_AMOUNT_PENCE = "1099"; h.env.STRIPE_PRICE_ID = "price_new";
  let retrieved; h.client.prices.retrieve = async (id:any) => { retrieved=id; return {id,active:true,livemode:false,currency:"gbp",unit_amount:500,tax_behavior:"inclusive",recurring:{interval:"month",interval_count:1}}; };
  await h.billing.checkout({quote:q.id},owner);
  assert.equal(retrieved,"price_test"); assert.equal(h.calls[0].p.line_items[0].price,"price_test");
  assert.equal(h.store.get<any>("quote:"+q.id).amount,500);
});
test("GBP exclusive-tax and USD prices cannot create Checkout", async () => {
  for (const override of [{tax_behavior:"exclusive"},{currency:"usd"},{unit_amount:1099}]) {
    const h=setup(); const q=await h.billing.quote({mode:"subscription"},owner);
    h.client.prices.retrieve=async()=>({id:"price_test",active:true,livemode:false,currency:"gbp",unit_amount:500,tax_behavior:"inclusive",recurring:{interval:"month",interval_count:1},...override});
    await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"PRICE_MISMATCH"});
    assert.equal(h.calls.length,0); assert.equal(h.store.get("billing:attempt"),undefined);
  }
});
test("production test keys cannot create a GBP purchase", async()=>{
  const h=setup(); h.env.DEPLOY_ENV="production";
  assert.equal((await h.billing.status()).methods.checkout.available,false);
  await assert.rejects(h.billing.quote({mode:"subscription"},owner),{code:"BILLING_UNAVAILABLE"});
});

test("GBP machine payment uses a non-default immutable total with expanded charge evidence", async()=>{
  const h=setup(); h.env.ADVANCED_PRICE_AMOUNT_PENCE="1234";
  let charges=0;
  h.client.paymentIntents.create=async(params:any)=>{
    charges++; assert.equal(params.amount,1234); assert.equal(params.currency,"gbp"); assert.ok(params.expand.includes("latest_charge"));
    return {...params,id:"pi_gbp_exact",livemode:false,status:"succeeded",latest_charge:{refunded:false,amount_refunded:0,disputed:false}};
  };
  const q=await h.billing.quote({mode:"pass"},owner); const url="https://publish.example/payments/"+q.id;
  const challenge=Challenge.fromResponse(await h.billing.machinePayment(new Request(url,{method:"POST"}),owner,q.id));
  const header=Credential.serialize({challenge,payload:{spt:"spt_synthetic",externalId:q.id}});
  const response=await h.billing.machinePayment(new Request(url,{method:"POST",headers:{"Payment-Authorization":header}}),owner,q.id);
  assert.equal(response.status,200);assert.equal(charges,1);assert.equal(h.store.get<Entitlement>("entitlement")?.until,q.end);
});


function staleSandbox() {
  const h = setup();
  const customer = "cus_example";
  Object.assign(h.env, {
    DEPLOY_ENV: "staging", SIGNUP_MODE: "restricted", ADVANCED_ENABLED: "false",
    STRIPE_SANDBOX_ENABLED: "true", STRIPE_SANDBOX_GBP: "true", MPP_ENABLED: "false",
    IDENTITY: { prepare: () => ({ bind: () => ({ first: async () => ({customer}) }) }) },
  });
  const now = Date.now();
  h.store.put("billing:customer", customer);
  h.store.put("billing:attempt", { mode: "subscription", status: "pending", quote: "old", startedAt: now - 1100000 });
  h.store.put("quote:old", { mode: "subscription", workspace: owner.workspace, actor: owner.id,
    id: "old", start: now - 1200000, expires: now - 600000, automaticTax: true });
  h.client.checkout.sessions.list = async () => ({ data: [], has_more: false });
  h.client.subscriptions = { list: async () => ({ data: [], has_more: false }) };
  return h;
}
test("expired sandbox quote with complete negative inventory unlocks a new quote without making a purchase", async () => {
  const h = staleSandbox();
  await h.billing.reconcile();
  assert.equal(h.store.get<any>("billing:attempt").status, "failed");
  assert.equal(h.calls.length, 0);
  await assert.rejects(h.billing.checkout({quote:"old"},owner),{code:"QUOTE_EXPIRED"});
  const q = await h.billing.quote({ mode:"subscription" },owner);
  await h.billing.checkout({quote:q.id},owner);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get<any>("billing:history:old").status,"failed");
});
test("live, truncated, inconsistent, or unresolved purchases stay fenced", async () => {
  for (const change of [
    (h:any) => {h.env.STRIPE_SANDBOX_ENABLED = "false";},
    (h:any) => {h.client.checkout.sessions.list = async () => ({data:[],has_more:true});},
    (h:any) => {h.client.checkout.sessions.list = async () => ({data:[{client_reference_id:owner.workspace}],has_more:false});},
    (h:any) => {h.client.subscriptions.list = async () => ({data:[],has_more:true});},
    (h:any) => {h.client.subscriptions.list = async () => ({data:[{status:"active",customer:"cus_example",livemode:false}],has_more:false});},
    (h:any) => {h.store.put("billing:customer","cus_wrong");},
    (h:any) => {h.store.put("billing:renewing",true);},
    (h:any) => {h.store.put("quote:old",{...h.store.get("quote:old"),expires:Date.now()+10000});},
    (h:any) => {h.store.delete("quote:old");},
    (h:any) => {h.client.subscriptions.list = async () => {
      h.store.put("billing:attempt",{...h.store.get("billing:attempt"),session:"cs_concurrent"});
      return {data:[],has_more:false};
    };},
  ]) {
    const h = staleSandbox();
    change(h);
    await h.billing.reconcile();
    assert.equal(h.store.get<any>("billing:attempt").status,"pending");
    assert.equal(h.calls.length,0);
  }
});
test("Professional discovery, status and checkout agree about the configured price", async () => {
  for (const [amount, id, valid] of [
    ["1200","price_pro",true], ["0","price_pro",false], ["12000000","price_pro",false],
    ["1200","price_test",false], ["1200","malformed",false], [" 1200","price_pro",false],
  ] as const) {
    const h=setup();
    Object.assign(h.env,{COMMERCIAL_CONTROLS:"enforced", PROFESSIONAL_PRICE_ID:id, PROFESSIONAL_PRICE_AMOUNT_PENCE:amount});
    const status=await h.billing.status();
    assert.equal(status.professionalAvailable,valid);
    assert.equal(help(h.env).plans.professional.amount, valid ? 1200 : null);
    const q=h.billing.quote({mode:"subscription",plan:"professional"},owner);
    if(valid) assert.equal((await q).amount,1200);
    else await assert.rejects(q,{code:"PLAN_UNAVAILABLE"});
  }
});

test("a confirmed first Stripe rejection retires the quote, never another outstanding purchase", async () => {
  const h = setup();
  const q = await h.billing.quote({mode:"subscription"}, owner);
  h.client.checkout.sessions.create = async () => {
    throw new Stripe.errors.StripeInvalidRequestError({
      type:"invalid_request_error", statusCode:400, requestId:"req_fixture", message:"invalid configuration",
    });
  };
  await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"CHECKOUT_REJECTED"});
  assert.equal(h.store.get<any>("billing:attempt").status,"failed");
  await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"QUOTE_EXPIRED"});
  const next = await h.billing.quote({mode:"subscription"},owner);
  await assert.rejects(h.billing.checkout({quote:next.id},owner),{code:"CHECKOUT_REJECTED"});
  await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"QUOTE_EXPIRED"});
});
test("an ambiguous first submission remains pending through an invalid-request retry",async () => {
  const h=setup();
  const q=await h.billing.quote({mode:"subscription"},owner);
  h.client.checkout.sessions.create = async () => {throw new Error("timeout");};
  await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"CHECKOUT_PENDING_RECONCILIATION"});
  h.client.checkout.sessions.create = async () => {
    throw new Stripe.errors.StripeInvalidRequestError({
      type:"invalid_request_error", statusCode:400, requestId:"req_fixture", message:"invalid configuration",
    });
  };
  await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"CHECKOUT_PENDING_RECONCILIATION"});
  assert.equal(h.store.get<any>("billing:attempt").status,"pending");
});

test("both live plans disclose the invoice name and card descriptor before payment and across retries", async () => {
  for (const plan of ["professional","autonomous"]) {
    const h = setup();
    Object.assign(h.env, {
      DEPLOY_ENV:"production", COMMERCIAL_CONTROLS:"enforced", MPP_ENABLED:"false",
      STRIPE_SECRET_KEY:["rk","live","fixture"].join("_"), STRIPE_SANDBOX_ENABLED:"false",
      PROFESSIONAL_PRICE_AMOUNT_PENCE:"1200", PROFESSIONAL_PRICE_ID:"price_professional",
      ADVANCED_PRICE_AMOUNT_PENCE:"2900",
    });
    const q = await h.billing.quote({mode:"subscription",plan},owner);
    assert.match(q.merchantNotice!,/websites-design-factory-on-the-web\.com/);
    assert.match(q.merchantNotice!,/TAILWAGGINGWEBDESIGN/);
    h.client.prices.retrieve = async () => ({ id:q.priceId, active:true, livemode:true,
      currency:"gbp", unit_amount:q.amount, tax_behavior:"inclusive", recurring:{interval:"month",interval_count:1} });
    h.client.checkout.sessions.create = async (p:any,o:any) => {
      h.calls.push({p,o});
      if (h.calls.length === 1) throw new Error("Simulated lost Stripe response");
      return {livemode:true,id:"session",url:"https://checkout.stripe.com/example"};
    };
    await assert.rejects(h.billing.checkout({quote:q.id},owner),{code:"CHECKOUT_PENDING_RECONCILIATION"});
    const restarted = new Billing(h.store,h.env,owner.workspace,h.client);
    await restarted.checkout({quote:q.id},owner);
    assert.equal(h.calls[0].p.custom_text.submit.message,q.merchantNotice);
    assert.equal(h.calls[0].p.metadata.application,"poststeward");
    assert.deepEqual(h.calls[0].p.subscription_data.metadata,h.calls[0].p.metadata);
    assert.equal(h.calls[0].p.automatic_tax.enabled,true);
    assert.deepEqual(h.calls[1],h.calls[0]);
  }
});
