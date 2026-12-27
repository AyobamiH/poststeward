import {enforced,recordPeriod,revokeCharge,type Plan} from "./commercial.ts";
import {reconcileAllowance,refreshAllowances} from "./allowance.ts";
import Stripe from "stripe";
import { billingConfigured, billingPrice, professionalPrice, sandboxBillingEnabled, stripeCredentialAllowed } from "./billing-mode.ts";
import { Mppx, stripe as machineStripe } from "mppx/server";
import { addMonth, digest, Fault, json, requireValue, uid } from "./common.ts";
import type { Actor, Entitlement, Env, Store } from "./types.ts";
import type { BillingPort } from "./engine.ts";
export interface Quote {
  plan?:Plan;
  id: string;
  workspace: string;
  actor: string;
  mode: "subscription" | "pass";
  amount: number;
  currency: "usd" | "gbp";
  version: "advanced-v1" | "advanced-gbp-v1";
  priceId?: string;
  start: number;
  end: number;
  expires: number;
  autoRenew: boolean;
  // Persisted with new quotes so interrupted Checkout retries keep identical parameters.
  integrationIdentifier?: string;
  // Persist the tax contract so a checkout retry never silently changes its parameters.
  automaticTax?: true;
  merchantNotice?: string;
}
type Attempt = {
  quote: string;
  mode: "subscription" | "pass";
  startedAt: number;
  status: "pending" | "paid" | "failed";
  session?: string;
  url?: string;
  paymentIntent?: string;
  credentialHash?: string;
  retried?: boolean;
};
// A restore can replace the workspace without changing its public identifier.
// Capture the durable restore nonce and retain compatibility with older markers.
export function billingLifecycle(store: Store) {
  const workspace = store.get("workspace");
  const generation = () => JSON.stringify([
    store.get("billing:recovery-generation"),
    store.get("recovery:authority-invalidated"),
  ]);
  const original = generation();
  return () => !store.get("lifecycle:deleting") &&
    store.get("workspace") === workspace && generation() === original;
}

// A paid workspace can have no other scheduled work after Checkout.
// Bootstrap the same reconciliation loop used by the durable alarm.
export function subscriptionWake(store: Store, now = Date.now()) {
  const attempt = store.get<Attempt>("billing:attempt");
  const entitlement = store.get<Entitlement>("entitlement");
  if (attempt?.mode !== "subscription" || attempt.status !== "paid" ||
      !attempt.session || entitlement?.kind !== "subscription" ||
      entitlement.revoked || !(entitlement.until > now)) return;
  const next = store.get<number>("billing:next");
  return next && next > now ? Math.min(next, now + 3600000) : now + 60000;
}

export class Billing implements BillingPort {
  private stripe?: Stripe;
  constructor(
    private store: Store,
    private env: Env,
    private workspace: string,
    client?: Stripe,
    private exclusive: (commit: () => Promise<void>) => Promise<void> = commit => commit(),
  ) {
    if (client) this.stripe = client;
    else if (env.STRIPE_SECRET_KEY)
      this.stripe = new Stripe(env.STRIPE_SECRET_KEY, {
        httpClient: Stripe.createFetchHttpClient(),
        maxNetworkRetries: 0,
        timeout: 15000,
      });
  }
  private available() {
    return (
      (this.env.ADVANCED_ENABLED === "true" || sandboxBillingEnabled(this.env)) &&
      stripeCredentialAllowed(this.env) &&
      !!this.stripe &&
      billingConfigured(this.env)
    );
  }
  private requireAvailable() {
    requireValue(
      this.available(),
      "BILLING_UNAVAILABLE",
      "Advanced purchases are not enabled for this deployment.",
      503,
    );
    return this.stripe!;
  }
  private async sandboxPortalConfiguration(stripe: Stripe) {
    if (!sandboxBillingEnabled(this.env)) return undefined;
    const configurations = await stripe.billingPortal.configurations.list({
      active: true,
      limit: 100,
    });
    requireValue(
      configurations.has_more !== true,
      "PORTAL_CONFIGURATION_INVALID",
      "Stripe portal inventory is incomplete; refuse selection until all configurations are reviewed.",
      503,
    );
    const matches = configurations.data.filter(
      (configuration: any) =>
        configuration?.livemode === false &&
        configuration?.metadata?.application === "poststeward" &&
        configuration?.metadata?.environment === "staging",
    );
    requireValue(
      matches.length === 1,
      "PORTAL_CONFIGURATION_INVALID",
      "Stripe staging must have exactly one active PostSteward Billing Portal configuration.",
      503,
    );
    const configuration: any = matches[0];
    const allowedUpdates = new Set(
      configuration.features?.customer_update?.allowed_updates || [],
    );
    requireValue(
      configuration.default_return_url === this.env.PUBLIC_ORIGIN + "/app" &&
        configuration.features?.customer_update?.enabled === true &&
        allowedUpdates.has("email") &&
        allowedUpdates.has("name") &&
        configuration.features?.invoice_history?.enabled === true &&
        configuration.features?.payment_method_update?.enabled === true &&
        configuration.features?.subscription_cancel?.enabled === true &&
        configuration.features?.subscription_cancel?.mode === "at_period_end" &&
        configuration.features?.subscription_cancel?.proration_behavior === "none" &&
        configuration.features?.subscription_update?.enabled === false,
      "PORTAL_CONFIGURATION_INVALID",
      "Stripe staging Billing Portal configuration does not match the reviewed PostSteward contract.",
      503,
    );
    return configuration.id as string;
  }
  async clearForDeletion() {
    // This durable marker also fences a Checkout call already waiting on a price
    // lookup. A claimed but unresolved provider request prevents erasure below.
    this.store.put("lifecycle:deleting", true);
    const attempt = this.store.get<Attempt>("billing:attempt");
    const mapping = await this.env.IDENTITY.prepare(
      "SELECT customer FROM stripe_customers WHERE workspace=?",
    ).bind(this.workspace).first<{ customer: string }>();
    let customer = mapping?.customer || this.store.get<string>("billing:customer");
    const localCustomer = this.store.get<string>("billing:customer");
    requireValue(!mapping || !localCustomer || mapping.customer === localCustomer,
      "BILLING_MAPPING_MISMATCH", "Billing customer mapping requires reconciliation before erasure.", 409);
    const entitlement = this.store.get<Entitlement>("entitlement");
    let checkoutSubscription: string | undefined;
    if (enforced(this.env)) {
      const pending = await this.env.IDENTITY.prepare(
        "SELECT 1 FROM provider_orders WHERE workspace=? AND payment IS NULL AND closed IS NULL LIMIT 1",
      ).bind(this.workspace).first();
      requireValue(!pending,"BILLING_DELETE_PENDING","Allow the open usage checkout to expire or settle before erasure.",409);
    }
    if (!attempt && !customer && !entitlement) return { cleared: true, subscriptions: 0 };
    requireValue(this.stripe && stripeCredentialAllowed(this.env),
      "BILLING_DELETE_PENDING", "Stripe verification is required before billing records can be erased.", 503);
    const stripe = this.stripe!;
    const livemode = !this.env.STRIPE_SECRET_KEY!.includes("_test_");
    if (attempt?.mode === "subscription") {
      requireValue(attempt.session, "BILLING_DELETE_PENDING", "Checkout creation is unresolved. Retain billing records and retry deletion after reconciliation.", 409);
      let session = await stripe.checkout.sessions.retrieve(attempt.session!);
      requireValue(session.client_reference_id === this.workspace && session.metadata?.quote === attempt.quote && session.livemode === livemode,
        "BILLING_MAPPING_MISMATCH", "Checkout does not match this workspace and environment.", 409);
      if (session.status === "open") {
        await stripe.checkout.sessions.expire(session.id);
        session = await stripe.checkout.sessions.retrieve(session.id);
      }
      requireValue(session.status === "expired" || session.status === "complete",
        "BILLING_DELETE_PENDING", "Checkout can still accept payment; erasure is blocked.", 409);
      const sessionCustomer = typeof session.customer === "string" ? session.customer : session.customer?.id;
      requireValue(!customer || !sessionCustomer || customer === sessionCustomer,
        "BILLING_MAPPING_MISMATCH", "Checkout customer differs from the retained billing mapping.", 409);
      customer ||= sessionCustomer;
      checkoutSubscription = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      requireValue(session.status !== "complete" || (customer && checkoutSubscription),
        "BILLING_DELETE_PENDING", "Completed Checkout requires a verified customer before erasure.", 409);
    }
    requireValue(attempt?.mode !== "pass" || attempt.status !== "pending",
      "BILLING_DELETE_PENDING", "A machine payment remains unresolved; billing records must be retained.", 409);
    requireValue(customer || entitlement?.kind !== "subscription",
      "BILLING_DELETE_PENDING", "Subscription customer mapping is missing; erasure is blocked.", 409);
    if (!customer) return { cleared: true, subscriptions: 0 };
    const subscriptions = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    requireValue(subscriptions.has_more === false,
      "BILLING_DELETE_PENDING", "Subscription inventory is incomplete; erasure is blocked.", 409);
    requireValue(!checkoutSubscription || subscriptions.data.some(sub => sub.id === checkoutSubscription),
      "BILLING_DELETE_PENDING", "Checkout subscription is absent from the current inventory; erasure is blocked.", 409);
    for (const sub of subscriptions.data) {
      requireValue(sub.livemode === livemode && sub.metadata?.workspace === this.workspace &&
        (typeof sub.customer === "string" ? sub.customer : sub.customer.id) === customer,
        "BILLING_MAPPING_MISMATCH", "Subscription inventory includes an unverified workspace association.", 409);
    }
    for (const sub of subscriptions.data) {
      if (["canceled", "incomplete_expired"].includes(sub.status)) continue;
      await stripe.subscriptions.cancel(sub.id, { invoice_now: false, prorate: false });
      const confirmed = await stripe.subscriptions.retrieve(sub.id);
      requireValue(confirmed.id === sub.id && confirmed.livemode === livemode && confirmed.metadata?.workspace === this.workspace && confirmed.status === "canceled",
        "BILLING_DELETE_PENDING", "Subscription cancellation has not been confirmed; retry deletion.", 409);
    }
    return { cleared: true, subscriptions: subscriptions.data.length };
  }
  private recoveryRequired() {
    return Boolean((this.store.get("billing:recovery-generation") || this.store.get("recovery:authority-invalidated")) &&
      !this.store.get("billing:recovery-complete"));
  }
  private async recoverCheckout() {
    if (!this.recoveryRequired() || this.store.get("billing:attempt")) return;
    requireValue(this.env.MPP_ENABLED !== "true", "BILLING_RECOVERY_PENDING", "Machine-payment inventory requires separate recovery evidence before another purchase.", 409);
    requireValue(this.stripe && stripeCredentialAllowed(this.env), "BILLING_RECOVERY_PENDING", "Current Stripe evidence is required before another purchase.", 503);
    const current = billingLifecycle(this.store);
    const demandRecovery = () => requireValue(
      current() && this.recoveryRequired(),
      "BILLING_RECOVERY_CHANGED", "Workspace recovery changed during Stripe inspection.", 409);
    const mapping = await this.env.IDENTITY.prepare("SELECT customer FROM stripe_customers WHERE workspace=?")
      .bind(this.workspace).first<{ customer: string }>();
    const stripe = this.stripe!;
    const sessions = await stripe.checkout.sessions.list({ limit: 100, ...(mapping ? { customer: mapping.customer } : {}) });
    requireValue(sessions.has_more === false, "BILLING_RECOVERY_PENDING", "Checkout inventory is incomplete. Billing recovery must finish before another purchase.", 409);
    const livemode = !this.env.STRIPE_SECRET_KEY!.includes("_test_");
    const matches = sessions.data.filter(s => s.client_reference_id === this.workspace);
    requireValue(matches.every(s => s.livemode === livemode && s.mode === "subscription" && s.metadata?.workspace === this.workspace && s.metadata?.quote),
      "BILLING_MAPPING_MISMATCH", "Recovered Checkout metadata does not match this workspace and environment.", 409);
    let customer = mapping?.customer;
    const customers = new Set(matches.map(s => typeof s.customer === "string" ? s.customer : s.customer?.id).filter(Boolean));
    requireValue(customers.size <= 1 && (!customer || [...customers].every(id => id === customer)),
      "BILLING_RECOVERY_PENDING", "Multiple billing customers require reconciliation before another purchase.", 409);
    customer ||= [...customers][0];
    let activeSubscription: string | undefined;
    if (customer) {
      // D1 mapping survives the workspace restore; checked session evidence can
      // recover a mapping that was never committed before the interruption.
      demandRecovery();
      this.store.put("billing:customer", customer);
      const subscriptions = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
      requireValue(subscriptions.has_more === false && subscriptions.data.every(sub => sub.livemode === livemode && sub.metadata?.workspace === this.workspace &&
        (typeof sub.customer === "string" ? sub.customer : sub.customer.id) === customer),
        "BILLING_RECOVERY_PENDING", "Subscription inventory is incomplete or mismatched.", 409);
      const active = subscriptions.data.filter(sub => !["canceled", "incomplete_expired"].includes(sub.status));
      requireValue(active.length <= 1, "BILLING_RECOVERY_PENDING", "Multiple open subscriptions require owner reconciliation.", 409);
      activeSubscription = active[0]?.id;
    }
    const subscriptionId = (s: Stripe.Checkout.Session) => typeof s.subscription === "string" ? s.subscription : s.subscription?.id;
    const open = matches.filter(s => s.status === "open");
    requireValue(open.length <= 1 && !(open.length && activeSubscription), "BILLING_RECOVERY_PENDING", "An open Checkout overlaps existing subscription authority.", 409);
    const selected = activeSubscription
      ? matches.find(s => subscriptionId(s) === activeSubscription)
      : open[0] || matches.filter(s => s.status === "complete").sort((a, b) => b.created - a.created)[0];
    requireValue(!activeSubscription || selected, "BILLING_RECOVERY_PENDING", "The current subscription has no matching Checkout receipt.", 409);
    this.store.tx(() => {
      demandRecovery();
      if (this.store.get("billing:attempt")) return;
      if (selected) this.store.put("billing:attempt", {
        quote: selected.metadata!.quote, mode: "subscription", startedAt: selected.created * 1000,
        status: "pending", session: selected.id,
      } satisfies Attempt);
      this.store.put("billing:renewing", Boolean(activeSubscription));
      this.store.put("billing:recovery-complete", { at: Date.now(), source: "stripe_inventory" });
    });
  }
  private covered() {
    const e = this.store.get<Entitlement>("entitlement");
    return e && !e.revoked && e.until > Date.now();
  }
  async status() {
    // Capture persisted webhook completion before this status read can reconcile.
    const webhookEvidence: {
      available: boolean;
      observedAt: number;
      events: Array<{ id: string; receivedAt: number; completedAt: number | null }>;
    } = { available: false, observedAt: Date.now(), events: [] };
    try {
      const rows = await this.env.IDENTITY.prepare(
        "SELECT id, received_at, completed_at FROM stripe_events WHERE workspace=? ORDER BY received_at DESC, id DESC LIMIT 20",
      ).bind(this.workspace).all<{ id: string; received_at: number; completed_at: number | null }>();
      if (rows.success) {
        webhookEvidence.available = true;
        webhookEvidence.events = rows.results.map((row) => ({
          id: row.id, receivedAt: row.received_at, completedAt: row.completed_at,
        }));
      }
    } catch {
      // A missing ledger is unavailable evidence, never evidence of zero events.
    }
    if (this.stripe && (this.store.get("billing:attempt") || this.recoveryRequired())) {
      try {
        await this.reconcile();
      } catch {
        /* Preserve last confirmed coverage; never extend on reconciliation failure. */
      }
    }
    return {
      sandbox: sandboxBillingEnabled(this.env),
      webhookEvidence,
      recoveryPending: this.recoveryRequired(),
      portalAvailable: Boolean(this.stripe && stripeCredentialAllowed(this.env) && this.store.get("billing:customer")),
      entitlement: this.store.get<Entitlement>("entitlement") || null,
      attempt: this.store.get<Attempt>("billing:attempt") || null,
      professionalAvailable: professionalPrice(this.env).configured,
      professionalPrice: professionalPrice(this.env),
      price: billingPrice(this.env),
      methods: {
        checkout: { available: this.available() && !this.recoveryRequired() },
        mpp: {
          available:
            this.available() &&
            this.env.MPP_ENABLED === "true" &&
            !!this.env.STRIPE_PROFILE_ID &&
            !!this.env.MPP_SECRET,
          autoRenew: false,
          reason:
            this.env.MPP_ENABLED === "true"
              ? "Merchant and agent wallet eligibility must both be satisfied."
              : "Machine payments await merchant sandbox validation.",
        },
      },
    };
  }
  async quote(input: any, actor: Actor) {
    this.requireAvailable();
    if (this.recoveryRequired()) await this.reconcile();
    requireValue(!this.recoveryRequired(), "BILLING_RECOVERY_PENDING", "Complete billing reconciliation before another purchase.", 409);
    requireValue(
      !this.covered(),
      "ALREADY_COVERED",
      "Advanced access is already active. Inspect billing status or renewal in the portal.",
      409,
    );
    requireValue(
      input.mode !== "pass" || this.env.MPP_ENABLED === "true",
      "MPP_UNAVAILABLE",
      "Direct agent payment is not enabled; use subscription checkout.",
      503,
    );
    const now = Date.now();
    const professional=input.plan==="professional";
    const price = professional ? professionalPrice(this.env) : billingPrice(this.env);
    requireValue(!professional||(enforced(this.env)&&input.mode==="subscription"&&price.currency==="gbp"&&price.configured&&this.env.PROFESSIONAL_PRICE_ID!==this.env.STRIPE_PRICE_ID),"PLAN_UNAVAILABLE","Professional checkout is not configured.",409);
    const quote: Quote = {
      id: uid(),
      workspace: this.workspace,
      actor: actor.id,
      mode: input.mode,
      ...(professional?{plan:"professional" as const}:{}),
      amount: price.amount!,
      currency: price.currency as Quote["currency"],
      version: price.currency === "gbp" ? "advanced-gbp-v1" : "advanced-v1",
      priceId: professional?this.env.PROFESSIONAL_PRICE_ID:this.env.STRIPE_PRICE_ID,
      start: now,
      end: addMonth(now),
      expires: now + 600000,
      autoRenew: input.mode === "subscription",
      // Freeze the customer-facing wording for Stripe idempotent retries.
      ...(input.mode === "subscription" && this.env.DEPLOY_ENV === "production"
        ? { merchantNotice: "Your Stripe receipt may show websites-design-factory-on-the-web.com. Your bank statement may show TAILWAGGINGWEBDESIGN." } : {}),
      ...(input.mode === "subscription" && enforced(this.env) && price.currency === "gbp"
        ? { automaticTax: true as const } : {}),
      ...(input.mode === "subscription"
        ? {
            integrationIdentifier:
              "poststeward_checkout_" +
              Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) =>
                String.fromCharCode(97 + (value % 26)),
              ).join(""),
          }
        : {}),
    };
    this.store.put("quote:" + quote.id, quote);
    return {
      ...quote,
      tax: quote.automaticTax
        ? "Stripe calculates applicable tax within this total using your billing address. It saves this address for renewals."
        : `Total ${quote.currency.toUpperCase()} ${(quote.amount / 100).toFixed(2)}; no additional PostSteward checkout tax or fees.`,
      paymentPath: input.mode === "pass" ? "/payments/" + quote.id : null,
    };
  }
  private getQuote(id: string, actor: Actor, mode: Quote["mode"]) {
    const q = this.store.get<Quote>("quote:" + id);
    requireValue(
      q &&
        q.workspace === actor.workspace &&
        q.actor === actor.id &&
        q.mode === mode,
      "INVALID_QUOTE",
      "Quote does not belong to this actor, workspace or payment mode.",
      403,
    );
    requireValue(
      q.expires > Date.now(),
      "QUOTE_EXPIRED",
      "Create a fresh quote; this quote can no longer start a payment.",
      409,
    );
    return q;
  }
  private claim(q: Quote) {
    return this.store.tx(() => {
      requireValue(!this.store.get("lifecycle:deleting"), "WORKSPACE_DELETION_IN_PROGRESS", "Workspace deletion blocks new purchases.", 410);
      requireValue(!this.recoveryRequired(), "BILLING_RECOVERY_PENDING", "Complete billing reconciliation before another purchase.", 409);
      requireValue(
        !this.covered(),
        "ALREADY_COVERED",
        "Workspace already has Advanced coverage.",
        409,
      );
      const old = this.store.get<Attempt>("billing:attempt");
      requireValue(
        !this.store.get<boolean>("billing:renewing") || old?.quote === q.id,
        "SUBSCRIPTION_STILL_OPEN",
        "Manage the existing subscription in Stripe before starting a different purchase.",
        409,
      );
      requireValue(
        !old ||
          old.status === "failed" ||
          (old.status === "paid" && !this.covered()) ||
          old.quote === q.id,
        "PURCHASE_IN_PROGRESS",
        "Another purchase is pending. Inspect billing status; do not pay again.",
        409,
      );
      if (q.mode === "subscription") {
        requireValue(!this.store.get("billing:history:" + q.id) &&
          !(old?.quote === q.id && old.status === "failed"),
          "QUOTE_EXPIRED", "Request a new subscription quote.", 409);
        if (old?.quote === q.id) {
          const retry = { ...old, retried: true };
          this.store.put("billing:attempt", retry);
          return retry;
        }
      }
      if (old?.quote === q.id) return old;
      if (old) this.store.put("billing:history:" + old.quote, old);
      const attempt: Attempt = {
        quote: q.id,
        mode: q.mode,
        startedAt: Date.now(),
        status: "pending",
      };
      this.store.put("billing:attempt", attempt);
      return attempt;
    });
  }
  async checkout(input: any, actor: Actor) {
    const stripe = this.requireAvailable(),
      q = this.getQuote(input.quote, actor, "subscription");
    const existing = this.store.get<Attempt>("billing:attempt");
    if (existing?.quote === q.id && existing.url)
      return {
        url: existing.url,
        session: existing.session,
        status: existing.status,
      };
    requireValue(
      !enforced(this.env) || q.currency !== "gbp" || q.automaticTax,
      "QUOTE_EXPIRED", "Request a new tax-inclusive quote.", 409,
    );
    // All callers, including interrupted retries, use the same Stripe key and parameters.
    const price = await stripe.prices.retrieve(q.priceId || this.env.STRIPE_PRICE_ID!);
    requireValue(
      price.id === (q.priceId || this.env.STRIPE_PRICE_ID) &&
        price.active &&
        price.livemode === !this.env.STRIPE_SECRET_KEY!.includes("_test_") &&
        price.currency === q.currency &&
        price.unit_amount === q.amount &&
        (q.currency !== "gbp" || price.tax_behavior === "inclusive") &&
        price.recurring?.interval === "month" &&
        price.recurring.interval_count === 1,
      "PRICE_MISMATCH",
      "Stripe Price must match the exact quoted currency and monthly total; GBP prices must include tax.",
      503,
    );
    // A delayed price lookup must never start a purchase after the quote expires.
    this.getQuote(q.id, actor, "subscription");
    const attempt = this.claim(q);
    const knownCustomer = this.store.get<string>("billing:customer");
    try {
      const session = await stripe.checkout.sessions.create(
        {
          mode: "subscription",
          // Legacy quotes omit the new parameter, including retries of pre-upgrade requests.
          ...(q.integrationIdentifier
            ? { integration_identifier: q.integrationIdentifier }
            : {}),
          line_items: [{ price: price.id, quantity: 1 }],
          ...(q.merchantNotice ? { custom_text: { submit: { message: q.merchantNotice } } } : {}),
          ...(knownCustomer ? { customer: knownCustomer } : {}),
          client_reference_id: this.workspace,
          metadata: { workspace: this.workspace, quote: q.id, ...(q.merchantNotice ? {application:"poststeward"} : {}) },
          subscription_data: {
            metadata: { workspace: this.workspace, quote: q.id, ...(q.merchantNotice ? {application:"poststeward"} : {}) },
          },
          success_url: this.env.PUBLIC_ORIGIN + "/app?checkout=returned",
          cancel_url: this.env.PUBLIC_ORIGIN + "/app?checkout=cancelled",
          allow_promotion_codes: false,
          automatic_tax: { enabled: q.automaticTax === true },
          ...(q.automaticTax ? {
            adaptive_pricing: { enabled: false },
            billing_address_collection: "required" as const,
            ...(knownCustomer ? { customer_update: { address: "auto" as const } } : {}),
          } : {}),
        },
        { idempotencyKey: "checkout:" + this.workspace + ":" + q.id },
      );
      requireValue(
        session.livemode === !this.env.STRIPE_SECRET_KEY!.includes("_test_"),
        "BILLING_MODE_MISMATCH", "Stripe Checkout environment mismatch.", 409,
      );
      attempt.session = session.id;
      attempt.url = session.url || undefined;
      this.store.put("billing:attempt", attempt);
      return { url: session.url, status: "pending", quote: q };
    } catch (error) {
      // Only a definitive first-request rejection can clear the purchase fence.
      // Never interpret a transport error or a failed retry as evidence of no session.
      if (error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.statusCode === 400 && error.requestId && !attempt.retried) {
        const rejected = this.store.tx(() => {
          const current = this.store.get<Attempt>("billing:attempt");
          if (current?.quote !== q.id || current.status !== "pending" || current.retried ||
              current.session || current.url || current.paymentIntent) return false;
          this.store.put("billing:attempt", { ...current, status: "failed" });
          return true;
        });
        if (rejected) throw new Fault(
          "CHECKOUT_REJECTED", "Stripe rejected the checkout request. Contact support before requesting a new quote.", 502,
        );
      }
      throw new Fault(
        "CHECKOUT_PENDING_RECONCILIATION",
        "Checkout creation did not return a confirmed result. Inspect billing status before creating another purchase.",
        502,
      );
    }
  }
  async portal(input: any, actor: Actor) {
    requireValue(this.stripe && stripeCredentialAllowed(this.env), "BILLING_UNAVAILABLE", "Billing management requires current Stripe credentials.", 503);
    const stripe = this.stripe!;
    if (!this.store.get("billing:customer") && this.recoveryRequired()) await this.recoverCheckout();
    const customer = this.store.get<string>("billing:customer");
    requireValue(
      customer,
      "NO_BILLING_CUSTOMER",
      "There is no Stripe customer for this workspace.",
      409,
    );
    const configuration = await this.sandboxPortalConfiguration(stripe);
    const session = await stripe.billingPortal.sessions.create(
      {
        customer,
        return_url: this.env.PUBLIC_ORIGIN + "/app",
        ...(configuration ? { configuration } : {}),
      },
      {
        idempotencyKey: "portal:" + this.workspace + ":" + input.idempotencyKey,
      },
    );
    return { url: session.url };
  }
  private async reconcileUnsubmittedSandboxAttempt(a: Attempt) {
    // Restricted test accounts only. Never release a live purchase on negative evidence.
    if (!this.stripe || !sandboxBillingEnabled(this.env) || a.mode !== "subscription" ||
        a.session || a.url || a.paymentIntent || !Number.isSafeInteger(a.startedAt)) return;
    const q = this.store.get<Quote>("quote:" + a.quote);
    const customer = this.store.get<string>("billing:customer");
    if (!customer || !q || q.workspace !== this.workspace || q.id !== a.quote ||
        q.mode !== a.mode || q.automaticTax !== true || !Number.isSafeInteger(q.expires) ||
        !Number.isSafeInteger(q.start) || a.startedAt < q.start || a.startedAt >= q.expires ||
        Date.now() < q.expires + 5 * 60_000) return;
    const mapping = await this.env.IDENTITY.prepare(
      "SELECT customer FROM stripe_customers WHERE workspace=?",
    ).bind(this.workspace).first<{customer: string}>();
    if (mapping?.customer !== customer) return;
    const subscriptions = await this.stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    if (subscriptions.has_more !== false || subscriptions.data.some((sub) =>
      sub.customer !== customer || sub.livemode !== false ||
      !["canceled", "incomplete_expired"].includes(sub.status) ||
      !Number.isSafeInteger(sub.created) || sub.created >= Math.floor(a.startedAt / 1000) - 60)) return;
    this.store.tx(() => {
      const current = this.store.get<Attempt>("billing:attempt");
      if (current?.quote !== a.quote || current.status !== "pending" ||
          current.startedAt !== a.startedAt || current.session || current.url || current.paymentIntent ||
          this.store.get("billing:customer") !== customer || this.store.get("billing:renewing") ||
          this.store.get("lifecycle:deleting") || this.recoveryRequired() || this.covered()) return;
      this.store.put("billing:attempt", { ...current, status: "failed" });
    });
  }

  async reconcile() {
    const current = billingLifecycle(this.store);
    const demandCurrent = () => requireValue(current(), "BILLING_RECOVERY_CHANGED",
      "Workspace changed during billing reconciliation.", 409);
    demandCurrent();
    await this.reconcileService(demandCurrent);
    demandCurrent();
    if (this.stripe && enforced(this.env)) {
      await refreshAllowances(this.env,this.stripe,this.workspace);
      demandCurrent();
    }
  }
  private async reconcileService(demandCurrent: () => void) {
    if (!this.stripe) return;
    requireValue(stripeCredentialAllowed(this.env), "BILLING_MODE_MISMATCH",
      "Stripe credentials do not match this deployment.", 409);
    await this.recoverCheckout();
    demandCurrent();
    const a = this.store.get<Attempt>("billing:attempt");
    if (!a) return;
    const entitlement = JSON.stringify(this.store.get("entitlement"));
    // Re-read after each asynchronous boundary. Compare the entire attempt so
    // a late result cannot undo a retry, a newer session or a refund.
    const demandAttempt = () => {
      demandCurrent();
      requireValue(JSON.stringify(this.store.get("billing:attempt")) === JSON.stringify(a) &&
        JSON.stringify(this.store.get("entitlement")) === entitlement,
        "BILLING_ATTEMPT_CHANGED", "Billing evidence changed. Inspect the current purchase.", 409);
    };
    if (a.mode === "pass") {
      if (!a.paymentIntent) {
        const found = await this.stripe.paymentIntents.search({
          query: `metadata['workspace']:'${this.workspace}' AND metadata['quote']:'${a.quote}'`,
          limit: 2,
        });
        demandAttempt();
        if (found.data.length === 1) a.paymentIntent = found.data[0].id;
        else return;
        this.store.put("billing:attempt", a);
      }
      const pi = await this.stripe.paymentIntents.retrieve(a.paymentIntent, {
        expand: ["latest_charge"],
      });
      demandAttempt();
      await this.grantPass(pi, a);
      return;
    }
    if (!a.session) {
      const sessions = await this.stripe.checkout.sessions.list({
        limit: 100,
        created: { gte: Math.floor(a.startedAt / 1000) - 60 },
      });
      demandAttempt();
      const match = sessions.data.find(
        (s) =>
          s.client_reference_id === this.workspace &&
          s.metadata?.quote === a.quote,
      );
      if (!match) {
        // A missing session on one page is not evidence of rejection.
        if (a.status === "pending" && sessions.has_more === false &&
            !sessions.data.some((s) => s.client_reference_id === this.workspace ||
              s.metadata?.workspace === this.workspace || s.metadata?.quote === a.quote)) {
          await this.reconcileUnsubmittedSandboxAttempt(a);
        }
        return;
      }
      a.session = match.id;
      this.store.put("billing:attempt", a);
    }
    const session = await this.stripe.checkout.sessions.retrieve(a.session);
    demandAttempt();
    requireValue(
      session.client_reference_id === this.workspace &&
        session.metadata?.quote === a.quote,
      "BILLING_MAPPING_MISMATCH",
      "Checkout does not belong to this workspace.",
      409,
    );
    requireValue(
      session.livemode === !this.env.STRIPE_SECRET_KEY!.includes("_test_"),
      "BILLING_MODE_MISMATCH",
      "Stripe environment mismatch.",
      409,
    );
    if (session.status === "expired") {
      a.status = "failed";
      this.store.put("billing:attempt", a);
      return;
    }
    if (typeof session.customer === "string") {
      const customer = session.customer;
      const known = this.store.get<string>("billing:customer");
      requireValue(!known || known === customer, "BILLING_MAPPING_MISMATCH",
        "Checkout customer changed during reconciliation.", 409);
      // Only the D1 commit runs inside the workspace gate, never Stripe I/O.
      await this.exclusive(async () => {
        demandAttempt();
        const result = await this.env.IDENTITY.prepare(
          `INSERT INTO stripe_customers(customer,workspace)
           SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?2)
           AND NOT EXISTS(SELECT 1 FROM workspace_controls WHERE workspace=?2 AND publishing_quarantined=1)
           AND NOT EXISTS(SELECT 1 FROM workspace_recovery_plans WHERE workspace=?2 AND state IN ('prepared','armed'))
           ON CONFLICT(workspace) DO UPDATE SET customer=excluded.customer
           WHERE stripe_customers.customer=excluded.customer`,
        ).bind(customer, this.workspace).run();
        demandAttempt();
        requireValue(result.success && result.meta.changes === 1, "BILLING_RECOVERY_CHANGED",
          "Workspace cannot accept a billing mapping.", 409);
        this.store.put("billing:customer", customer);
      });
      demandAttempt();
    }
    if (!session.subscription) return;
    const sub: any = await this.stripe.subscriptions.retrieve(
      typeof session.subscription === "string"
        ? session.subscription
        : session.subscription.id,
      {
        expand: [
          "latest_invoice.payments",
        ],
      },
    );
    demandAttempt();
    requireValue(
      sub.metadata.workspace === this.workspace,
      "BILLING_MAPPING_MISMATCH",
      "Subscription workspace mismatch.",
      409,
    );
    this.store.put(
      "billing:renewing",
      !["canceled", "incomplete_expired"].includes(sub.status),
    );
    // Persisted quotes retain their original price after configuration changes.
    // A restore intentionally removes purchasable quotes. Reconstruct only
    // the settlement constraints from the recovered session and the single
    // configured subscription price. Never persist checkout authority here.
    type Settlement = Pick<Quote, "id" | "plan" | "amount" | "currency" | "priceId" | "automaticTax">;
    let quoted: Settlement | undefined = this.store.get<Quote>("quote:" + a.quote);
    if (!quoted && enforced(this.env) && session.currency === "gbp") {
      const priceId = sub.items?.data?.[0]?.price?.id;
      const professional = priceId === this.env.PROFESSIONAL_PRICE_ID;
      const price = professional ? professionalPrice(this.env) : billingPrice(this.env);
      requireValue(
        this.store.get<{source:string}>("billing:recovery-complete")?.source === "stripe_inventory" &&
        session.id === a.session && session.metadata?.workspace === this.workspace &&
        session.customer === this.store.get("billing:customer") &&
        sub.id === (typeof session.subscription === "string" ? session.subscription : session.subscription.id) &&
        sub.metadata.quote === a.quote && sub.customer === session.customer &&
        sub.items?.data?.length === 1 && sub.items.has_more === false &&
        priceId && priceId === (professional ? this.env.PROFESSIONAL_PRICE_ID : this.env.STRIPE_PRICE_ID) &&
        this.env.STRIPE_PRICE_ID !== this.env.PROFESSIONAL_PRICE_ID &&
        price.configured && price.amount && price.currency === "gbp",
        "BILLING_RECOVERY_PENDING", "The recovered subscription needs one verified GBP plan.", 409,
      );
      quoted = { id:a.quote, plan:professional ? "professional" : "autonomous",
        amount:price.amount!, currency:"gbp", priceId, automaticTax:true };
    }
    const expected = quoted || { amount: 500, currency: "usd", priceId: this.env.STRIPE_PRICE_ID };
    const item = sub.items.data.find(
      (i: any) =>
        i.price.id === (expected.priceId || this.env.STRIPE_PRICE_ID) &&
        i.price.unit_amount === expected.amount &&
        i.price.currency === expected.currency &&
        i.quantity === 1,
    );
    const invoice = sub.latest_invoice;
    const payments = invoice?.payments;
    requireValue(payments && payments.has_more === false && payments.data.length > 0,
      "BILLING_RECONCILIATION_PENDING", "Invoice payment evidence is incomplete.", 503);
    const paymentIntents: any[] = [];
    for (const payment of payments.data) {
      const reference = payment.payment?.payment_intent;
      const id = typeof reference === "string" ? reference : reference?.id;
      requireValue(id, "BILLING_RECONCILIATION_PENDING", "Invoice payment requires verification.", 503);
      const intent = await this.stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] });
      demandAttempt();
      requireValue(intent.id === id && intent.livemode === session.livemode &&
        intent.status === "succeeded" && intent.currency === expected.currency &&
        intent.latest_charge && typeof intent.latest_charge === "object",
        "BILLING_RECONCILIATION_PENDING", "Payment and charge evidence is incomplete.", 503);
      paymentIntents.push(intent);
    }
    const invalid = paymentIntents.some(
      (p: any) =>
        p.latest_charge?.refunded ||
        p.latest_charge?.amount_refunded > 0 ||
        p.latest_charge?.disputed,
    );
    // Invoice and payment are checked server-side. A subscription label or success URL alone grants nothing.
    if (
      item &&
      invoice?.status === "paid" &&
      invoice.currency === expected.currency &&
      invoice.amount_paid >= expected.amount &&
      !invalid &&
      ["active", "past_due", "canceled"].includes(sub.status)
    ) {
      // The original USD 5 portal fixture never mints paid service capacity.
      if (enforced(this.env) && sandboxBillingEnabled(this.env) && expected.currency === "usd") {
        a.status = "paid";
        this.store.put("billing:attempt", a);
        return;
      }
      if(enforced(this.env)){
        requireValue(quoted && sub.metadata.quote===quoted.id && session.customer===sub.customer && invoice.livemode===session.livemode && sub.livemode===session.livemode && session.mode==="subscription" && session.status==="complete" && session.payment_status==="paid","SERVICE_PAYMENT_UNVERIFIED","Lineage of paid workspace could not be confirmed.",409);
        requireValue(
          quoted.automaticTax && session.automatic_tax?.enabled === true &&
          session.automatic_tax.status === "complete" &&
          session.amount_total === quoted.amount && session.currency === quoted.currency &&
          sub.automatic_tax?.enabled === true && invoice.automatic_tax?.enabled === true &&
          invoice.automatic_tax.status === "complete" && invoice.total === quoted.amount,
          "TAX_UNVERIFIED", "Subscription tax or the inclusive total needs reconciliation.", 409,
        );
        await this.exclusive(async () => {
          demandAttempt();
          await recordPeriod(this.env.IDENTITY,this.workspace,quoted.plan??"autonomous",sub,sub.customer,item,paymentIntents,quoted.amount);
        });
        demandAttempt();
      }
      const until = Number(item.current_period_end) * 1000;
      if (Number.isFinite(until))
        this.store.put("entitlement", {
          kind: "subscription",
          ...(quoted?.plan?{plan:quoted.plan}:{}),
          until,
          reference: sub.id,
          customer:
            typeof sub.customer === "string" ? sub.customer : sub.customer.id,
        } satisfies Entitlement);
      a.status = "paid";
      this.store.put("billing:attempt", a);
    } else if (invalid) {
      if(enforced(this.env))for(const pi of paymentIntents)await revokeCharge(this.env.IDENTITY,pi.latest_charge.id);
      demandAttempt();
      const e = this.store.get<Entitlement>("entitlement");
      if (e && e.reference === sub.id) {
        e.revoked = true;
        this.store.put("entitlement", e);
      }
    }
  }
  private async grantPass(pi: any, a: Attempt) {
    const q = this.store.get<Quote>("quote:" + a.quote);
    requireValue(
      q &&
        pi.metadata?.workspace === this.workspace &&
        pi.metadata?.quote === a.quote &&
        pi.amount === q.amount &&
        pi.currency === q.currency &&
        pi.livemode === !this.env.STRIPE_SECRET_KEY!.includes("_test_"),
      "PAYMENT_MISMATCH",
      "Payment does not match the server quote.",
      409,
    );
    const charge = pi.latest_charge;
    const invalid =
      typeof charge === "object" &&
      charge &&
      (charge.refunded || charge.amount_refunded > 0 || charge.disputed);
    requireValue(pi.status !== "succeeded" || (charge && typeof charge === "object"), "BILLING_RECONCILIATION_PENDING", "Expanded charge evidence is required before granting paid access.", 503);
    if (pi.status === "succeeded" && !invalid) {
      this.store.put("entitlement", {
        kind: "pass",
        until: q.end,
        reference: pi.id,
      } satisfies Entitlement);
      a.status = "paid";
      a.paymentIntent = pi.id;
      this.store.put("billing:attempt", a);
    } else if (invalid) {
      const e = this.store.get<Entitlement>("entitlement");
      if (e && e.reference === pi.id) {
        e.revoked = true;
        this.store.put("entitlement", e);
      }
    }
  }
  async machinePayment(
    request: Request,
    actor: Actor,
    quoteId: string,
  ): Promise<Response> {
    const stripe = this.requireAvailable();
    requireValue(
      this.env.MPP_ENABLED === "true" &&
        this.env.MPP_SECRET &&
        this.env.STRIPE_PROFILE_ID,
      "MPP_UNAVAILABLE",
      "Machine payments await merchant validation. Subscription checkout remains available.",
      503,
    );
    requireValue(
      actor.scopes.includes("billing") || actor.scopes.includes("admin"),
      "INSUFFICIENT_SCOPE",
      "Billing authority is required.",
      403,
    );
    const old = this.store.get<Attempt>("billing:attempt");
    if (old?.quote === quoteId && old.status === "paid")
      return json(await this.status());
    const q = this.getQuote(quoteId, actor, "pass");
    if (this.covered()) return json(await this.status());
    const credential = request.headers.get("payment-authorization");
    if (credential) {
      const a = this.claim(q);
      if (a.credentialHash) {
        await this.reconcile();
        const status = this.store.get<Attempt>("billing:attempt")?.status;
        return json(
          {
            status: status === "paid" ? "paid" : "pending_reconciliation",
            billing: await this.status(),
          },
          status === "paid" ? 200 : 202,
        );
      }
      a.credentialHash = await digest(credential);
      this.store.put("billing:attempt", a);
    }
    let attempted = false;
    const wrappedClient = {
      rawRequest: stripe.rawRequest?.bind(stripe),
      paymentIntents: {
        create: async (params: any, options: any) => {
          attempted = true;
          const a = this.claim(q);
          const pi = await stripe.paymentIntents.create(
            {
              ...params,
              expand: [...new Set([...(params.expand || []), "latest_charge"])],
              metadata: {
                ...params.metadata,
                workspace: this.workspace,
                quote: q.id,
              },
            },
            {
              ...options,
              idempotencyKey: "mpp-pass:" + this.workspace + ":" + q.id,
            },
          );
          a.paymentIntent = pi.id;
          this.store.put("billing:attempt", a);
          await this.grantPass(pi, a);
          return pi;
        },
      },
    };
    const methods = machineStripe
      .create({
        client: wrappedClient,
        networkId: this.env.STRIPE_PROFILE_ID,
        livemode: !this.env.STRIPE_SECRET_KEY!.includes("_test_"),
      })
      .spt.charge();
    const mppx = Mppx.create({
      methods: [methods],
      requiresAuth: true,
      secretKey: this.env.MPP_SECRET,
      realm: new URL(this.env.PUBLIC_ORIGIN).host,
    });
    const outcome = await mppx.charge({
      amount: (q.amount / 100).toFixed(2),
      currency: q.currency,
      externalId: q.id,
      metadata: { workspace: this.workspace, quote: q.id },
      scope: this.workspace + ":" + actor.id + ":" + q.id,
      expires: new Date(q.expires).toISOString(),
    })(request);
    if (outcome.status === 402) {
      if (credential && !attempted) {
        const a = this.store.get<Attempt>("billing:attempt");
        if (a?.quote === q.id) {
          delete a.credentialHash;
          a.status = "failed"; // SDK rejected the credential before a financial request.
          this.store.put("billing:attempt", a);
        }
      }
      return outcome.challenge;
    }
    return outcome.withReceipt(
      json({
        entitlement: this.store.get("entitlement"),
        quote: q,
        autoRenew: false,
      }),
    );
  }
}
// Stripe delivers account-wide events. A client_reference_id or generic
// workspace field from another product is never a PostSteward identity.
async function sharedMerchantWorkspace(env: Env, object: any, stripe: Stripe) {
  if (object.object === "checkout.session" || object.object === "subscription") {
    if (object.metadata?.application !== "poststeward" || !object.metadata.quote ||
        !object.metadata.workspace || object.metadata.usage_order) return;
    if (object.object === "checkout.session" &&
        object.client_reference_id !== object.metadata.workspace) return;
    return (await env.IDENTITY.prepare("SELECT workspace FROM principals WHERE workspace=?")
      .bind(object.metadata.workspace).first<{workspace:string}>())?.workspace;
  }
  let customer = object.customer;
  if (["charge","dispute","refund"].includes(object.object)) {
    const charge = object.object === "charge" ? object.id : object.charge;
    if (typeof charge !== "string") return;
    // A later checkout may have replaced the current customer mapping.
    const paid = await env.IDENTITY.prepare(
      "SELECT workspace FROM service_charges JOIN service_periods USING(invoice) WHERE service_charges.charge=? UNION ALL SELECT workspace FROM provider_orders WHERE charge=? LIMIT 1"
    ).bind(charge,charge).first<{workspace:string}>();
    if (paid) return paid.workspace;
    // Reversals can arrive before the period record is written.
    if (!customer) {
      const resolved = await stripe.charges.retrieve(charge);
      requireValue(resolved.livemode && resolved.id === charge,
        "BILLING_MODE_MISMATCH", "Wrong Stripe charge.", 400);
      customer = resolved.customer;
    }
  } else if (object.object !== "invoice") return;
  if (typeof customer !== "string") return;
  return (await env.IDENTITY.prepare("SELECT workspace FROM stripe_customers WHERE customer=?")
    .bind(customer).first<{workspace:string}>())?.workspace;
}

export async function stripeWebhook(
  request: Request,
  env: Env,
): Promise<Response> {
  requireValue(
    env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && stripeCredentialAllowed(env),
    "WEBHOOK_UNCONFIGURED",
    "Webhook is not configured.",
    503,
  );
  const signature = request.headers.get("stripe-signature");
  requireValue(
    signature,
    "INVALID_SIGNATURE",
    "Missing Stripe signature.",
    400,
  );
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 0,
    timeout: 15000,
  });
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      signature,
      env.STRIPE_WEBHOOK_SECRET,
      300,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    throw new Fault(
      "INVALID_SIGNATURE",
      "Stripe signature did not verify.",
      400,
    );
  }
  requireValue(
    event.livemode === !env.STRIPE_SECRET_KEY.includes("_test_"),
    "BILLING_MODE_MISMATCH",
    "Wrong Stripe environment.",
    400,
  );
  const object = event.data.object as any;
  const shared = env.DEPLOY_ENV === "production";
  const matched = shared ? await sharedMerchantWorkspace(env, object, stripe) : undefined;
  if (shared && !matched) return json({ received: true, matched: false });
  // Persist scoped reversals before reconciliation, including older periods.
  if(enforced(env)&&["charge.refunded","charge.dispute.created","charge.dispute.funds_withdrawn","refund.created","refund.updated"].includes(event.type)){
    const charge=object.object==="charge"?object.id:object.charge;
    if(typeof charge==="string")await revokeCharge(env.IDENTITY,charge);
  }
  if(!shared && object.metadata?.usage_order && object.object==="checkout.session"){
    await reconcileAllowance(env.IDENTITY,stripe,object.metadata.workspace,object.metadata.usage_order,event.livemode,object.id);
    return json({received:true});
  }
  let workspace = shared ? matched : object.metadata?.workspace || object.client_reference_id;
  let customer = typeof object.customer === "string" ? object.customer : undefined;
  // Dispute/refund objects can carry only a charge ID, with no customer or workspace.
  // Resolve that signed reference before acknowledging; a failed lookup must be retried.
  if (
    !workspace &&
    !customer &&
    ["dispute", "refund"].includes(object.object) &&
    typeof object.charge === "string"
  ) {
    let charge: Stripe.Charge;
    try {
      charge = await stripe.charges.retrieve(object.charge);
    } catch {
      throw new Fault(
        "BILLING_RECONCILIATION_PENDING",
        "Stripe charge lookup awaits retry.",
        503,
      );
    }
    requireValue(
      charge.id === object.charge && charge.livemode === event.livemode,
      "BILLING_MODE_MISMATCH",
      "Stripe charge does not match the signed event.",
      400,
    );
    workspace = charge.metadata?.workspace;
    customer = typeof charge.customer === "string" ? charge.customer : undefined;
  }
  if (!workspace && customer)
    workspace = (
      await env.IDENTITY.prepare(
        "SELECT workspace FROM stripe_customers WHERE customer=?",
      )
        .bind(customer)
        .first<{ workspace: string }>()
    )?.workspace;
  if (!workspace) return json({ received: true, matched: false });
  requireValue(
    /^[a-f0-9-]{36}$/.test(workspace),
    "INVALID_WORKSPACE",
    "Invalid workspace mapping.",
    400,
  );
  // Store before acknowledgement. Failed reconciliation returns non-2xx for Stripe retry.
  await env.IDENTITY.prepare(
    "INSERT INTO stripe_events(id,workspace,received_at) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING",
  )
    .bind(event.id, workspace, Date.now())
    .run();
  const row = await env.IDENTITY.prepare(
    "SELECT completed_at FROM stripe_events WHERE id=?",
  )
    .bind(event.id)
    .first<any>();
  if (row?.completed_at) return json({ received: true, duplicate: true });
  const response = await env.WORKSPACES.get(
    env.WORKSPACES.idFromName(workspace),
  ).fetch("https://workspace.internal/billing/reconcile", {
    method: "POST",
    body: JSON.stringify({ workspace }),
  });
  requireValue(
    response.ok,
    "BILLING_RECONCILIATION_PENDING",
    "Payment event is stored and awaits reconciliation.",
    503,
  );
  await env.IDENTITY.prepare(
    "UPDATE stripe_events SET completed_at=? WHERE id=?",
  )
    .bind(Date.now(), event.id)
    .run();
  return json({ received: true });
}

// Previously idle subscriptions may have no alarm at all. The hourly sweep
// only requests a wake. Only normal Stripe reconciliation can refresh capacity.
export async function recoverIdleSubscriptions(env: Env) {
  if (!enforced(env) || !billingConfigured(env)) return;
  const now = Date.now();
  const rows = await env.IDENTITY.prepare(`
    SELECT DISTINCT p.workspace FROM service_periods p
    WHERE p.starts<=?1 AND p.ends>?1 AND p.revoked IS NULL AND p.checked<=?2
    AND NOT EXISTS (SELECT 1 FROM workspace_deletions d WHERE d.workspace=p.workspace)
    AND NOT EXISTS (SELECT 1 FROM workspace_controls c WHERE c.workspace=p.workspace AND c.publishing_quarantined=1)
    AND (SELECT COUNT(*) FROM service_charges s WHERE s.invoice=p.invoice)=1
    AND NOT EXISTS (SELECT 1 FROM service_charges s JOIN payment_blocks b USING(charge) WHERE s.invoice=p.invoice)
    ORDER BY random() LIMIT 8`).bind(now, now - 90 * 60000).all<{workspace:string}>();
  for (const {workspace} of rows.results) {
    try {
      const response = await env.WORKSPACES.get(env.WORKSPACES.idFromName(workspace))
        .fetch("https://workspace.internal/billing/wake", {
          method: "POST", body: JSON.stringify({ workspace }),
        });
      if (!response.ok) throw Error("Wake rejected");
    } catch {
      console.warn("billing_wake_deferred");
    }
  }
}
