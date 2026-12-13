import Stripe from "stripe";
import { z } from "zod";
import { digest, requireValue } from "./common.ts";
import { stripeCredentialAllowed } from "./billing-mode.ts";
import { currentPeriod, revokeCharge } from "./commercial.ts";
import { tariff } from "./provider-funding.ts";
import type { Env } from "./types.ts";

const orderInput = z.strictObject({
  id: z.uuid(),
  operation: z.enum(["x.create", "x.identity", "x.metrics", "x.verify"]),
  executor: z.enum(["owner", "background", "grant", "runtime", "runtimeGrant"]),
  grant: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  installation: z.uuid().optional(),
  amount: z.number().int().positive(),
  capacity: z.number().int().positive(),
  accept: z.literal(true),
});
export function offer(env: Env) {
  const amount = Number(env.X_ALLOWANCE_CENTS),
    capacity = Number(env.X_ALLOWANCE_MICROS);
  if (
    !env.X_ALLOWANCE_PRICE_ID ||
    !stripeCredentialAllowed(env) ||
    !env.STRIPE_WEBHOOK_SECRET ||
    !Number.isSafeInteger(amount) ||
    amount < 50 ||
    amount > 100000 ||
    !Number.isSafeInteger(capacity) ||
    capacity < 200000 ||
    capacity > amount * 10000
  )
    return null;
  return { amount, capacity, currency: "usd", tariff };
}
type Order = {
  id: string;
  workspace: string;
  customer: string;
  subject: string;
  operation: string;
  tariff: string;
  price: string;
  amount_cents: number;
  capacity: number;
  created: number;
  expires: number;
  checkout: string | null;
  payment: string | null;
  charge: string | null;
  revoked: number | null;
};
const stripeClient = (env: Env) =>
  new Stripe(env.STRIPE_SECRET_KEY!, {
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 0,
    timeout: 15000,
  });
export async function checkoutAllowance(
  env: Env,
  workspace: string,
  input: unknown,
  client?: Stripe,
) {
  const quote = offer(env),
    parsed = orderInput.safeParse(input);
  requireValue(
    quote &&
      parsed.success &&
      parsed.data.amount === quote.amount &&
      parsed.data.capacity === quote.capacity,
    "ALLOWANCE_OFFER_CHANGED",
    "Refresh the exact usage offer before accepting.",
    409,
  );
  const data = parsed.data,
    db = env.IDENTITY;
  const period = await db
    .prepare(currentPeriod)
    .bind(workspace)
    .first<{ customer: string; ends: number }>();
  requireValue(
    period && period.ends > Date.now() + 3600000,
    "SERVICE_REQUIRED",
    "An active subscription with at least one hour remaining is required.",
    402,
  );
  const local = data.executor === "runtime" || data.executor === "runtimeGrant",
    agent = data.executor === "grant" || data.executor === "runtimeGrant";
  requireValue(
    local === !!data.installation && agent === !!data.grant,
    "INVALID_PRINCIPAL",
    "Select the exact executor.",
    400,
  );
  if (data.grant)
    requireValue(
      await db
        .prepare(
          "SELECT 1 FROM grants WHERE token_hash=? AND workspace=? AND revoked_at IS NULL AND expires_at>?",
        )
        .bind(data.grant, workspace, Date.now())
        .first(),
      "INVALID_GRANT",
      "Choose a current grant.",
      409,
    );
  if (data.installation)
    requireValue(
      await db
        .prepare(
          "SELECT 1 FROM runtime_installations WHERE installation_id=? AND workspace=? AND status='active' AND token_expires_at>?",
        )
        .bind(data.installation, workspace, Date.now())
        .first(),
      "INVALID_INSTALLATION",
      "Choose a paired installation.",
      409,
    );
  const subject = await digest([
    ...(local ? ["runtime", data.installation] : []),
    ...(agent ? ["grant", data.grant] : []),
    ...(!local && !agent ? [data.executor] : []),
  ]);
  const stripe = client ?? stripeClient(env);
  const price = await stripe.prices.retrieve(env.X_ALLOWANCE_PRICE_ID!);
  requireValue(
    price.active &&
      price.id === env.X_ALLOWANCE_PRICE_ID &&
      price.livemode === env.STRIPE_SECRET_KEY!.includes("_live_") &&
      price.currency === "usd" &&
      price.unit_amount === quote.amount &&
      price.type === "one_time" &&
      price.tax_behavior === "inclusive",
    "ALLOWANCE_PRICE_MISMATCH",
    "The protected usage price is unavailable.",
    409,
  );
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO provider_orders(id,workspace,customer,subject,operation,tariff,price,amount_cents,capacity,created,expires)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11 WHERE NOT EXISTS(
 SELECT 1 FROM provider_orders WHERE workspace=?2 AND subject=?4 AND operation=?5 AND payment IS NULL AND created>?10-3600000
 ) AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?2)
 ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      data.id,
      workspace,
      period.customer,
      subject,
      data.operation,
      tariff,
      price.id,
      quote.amount,
      quote.capacity,
      now,
      Math.min(period.ends, now + 30 * 86400000),
    )
    .run();
  const o = await db
    .prepare("SELECT * FROM provider_orders WHERE workspace=? AND id=?")
    .bind(workspace, data.id)
    .first<Order>();
  requireValue(
    o &&
      o.customer === period.customer &&
      o.subject === subject &&
      o.operation === data.operation &&
      o.tariff === tariff &&
      o.price === price.id &&
      o.amount_cents === quote.amount &&
      o.capacity === quote.capacity &&
      !o.revoked &&
      !o.payment &&
      o.created > now - 10 * 60000,
    "ALLOWANCE_ORDER_CONFLICT",
    "Check your recent orders. A second checkout for the same permission is blocked for one hour while payment is unresolved.",
    409,
  );
  const metadata = { workspace, usage_order: o.id };
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      automatic_tax: { enabled: true },
      adaptive_pricing: { enabled: false },
      billing_address_collection: "required",
      customer_update: { address: "auto" },
      customer: o.customer,
      client_reference_id: "usage-" + o.id,
      metadata,
      payment_intent_data: { metadata },
      line_items: [{ price: o.price, quantity: 1 }],
      expires_at: Math.floor(o.created / 1000) + 3000,
      success_url: env.PUBLIC_ORIGIN + "/app",
      cancel_url: env.PUBLIC_ORIGIN + "/app",
    },
    { idempotencyKey: "poststeward-usage-" + o.id },
  );
  requireValue(
    session.url &&
      new URL(session.url).origin === "https://checkout.stripe.com" &&
      session.livemode === price.livemode,
    "ALLOWANCE_CHECKOUT_UNKNOWN",
    "Reconcile the existing order.",
    503,
  );
  const result = await db
    .prepare(
      "UPDATE provider_orders SET checkout=? WHERE workspace=? AND id=? AND revoked IS NULL AND (checkout IS NULL OR checkout=?)",
    )
    .bind(session.id, workspace, o.id, session.id)
    .run();
  requireValue(
    result.meta.changes === 1,
    "ALLOWANCE_CHECKOUT_UNKNOWN",
    "Reconcile the existing order.",
    503,
  );
  return { url: session.url };
}

export async function reconcileAllowance(
  db: D1Database,
  stripe: Stripe,
  workspace: string,
  id: string,
  live: boolean,
  sessionId?: string,
) {
  const order = await db
    .prepare("SELECT * FROM provider_orders WHERE workspace=? AND id=?")
    .bind(workspace, id)
    .first<Order>();
  if (!order || order.revoked !== null) return;
  const session = order.checkout || sessionId;
  requireValue(
    session && (!sessionId || sessionId === session),
    "ALLOWANCE_SESSION_PENDING",
    "Awaiting verified checkout.",
    503,
  );
  const s = await stripe.checkout.sessions.retrieve(session, {
    expand: ["payment_intent.latest_charge", "line_items"],
  });
  const pi = s.payment_intent as Stripe.PaymentIntent,
    charge = pi?.latest_charge as Stripe.Charge;
  requireValue(
    s.id === session &&
      s.customer === order.customer &&
      s.livemode === live &&
      s.mode === "payment" &&
      s.metadata?.workspace === workspace &&
      s.metadata?.usage_order === id &&
      s.client_reference_id === "usage-" + id,
    "ALLOWANCE_SCOPE",
    "Checkout mapping mismatch.",
    409,
  );
  if (s.status === "expired") {
    await db
      .prepare(
        "UPDATE provider_orders SET revoked=? WHERE id=? AND workspace=? AND payment IS NULL",
      )
      .bind(Date.now(), id, workspace)
      .run();
    return;
  }
  if (s.payment_status !== "paid" || s.status !== "complete") {
    await db
      .prepare(
        "UPDATE provider_orders SET checked=? WHERE id=? AND workspace=? AND payment IS NULL",
      )
      .bind(Date.now(), id, workspace)
      .run();
    return;
  }
  if (
    charge?.id &&
    charge.customer === order.customer &&
    charge.livemode === live &&
    charge.payment_intent === pi.id &&
    (charge.refunded || charge.disputed || charge.amount_refunded > 0)
  ) {
    await revokeCharge(db, charge.id);
    await db
      .prepare(
        "UPDATE provider_orders SET revoked=? WHERE workspace=? AND id=?",
      )
      .bind(Date.now(), workspace, id)
      .run();
    return;
  }
  const item = s.line_items?.data[0];
  requireValue(
    s.automatic_tax?.enabled === true &&
      s.automatic_tax.status === "complete" &&
      s.amount_total === order.amount_cents &&
      s.currency === "usd" &&
      s.line_items?.has_more === false &&
      s.line_items.data.length === 1 &&
      item?.price?.id === order.price &&
      item.quantity === 1 &&
      pi?.status === "succeeded" &&
      pi.livemode === live &&
      pi.currency === "usd" &&
      pi.amount_received === order.amount_cents &&
      pi.customer === order.customer &&
      pi.metadata.workspace === workspace &&
      pi.metadata.usage_order === id &&
      charge?.payment_intent === pi.id &&
      charge.customer === order.customer &&
      charge.currency === "usd" &&
      charge.amount_captured === order.amount_cents &&
      charge.paid === true &&
      charge.captured === true &&
      charge.livemode === live &&
      charge.refunded === false &&
      charge.amount_refunded === 0 &&
      charge.disputed === false,
    "ALLOWANCE_PAYMENT_PENDING",
    "Verified one-off payment required.",
    503,
  );
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `UPDATE provider_orders SET checkout=?,payment=?,charge=?,checked=? WHERE id=? AND workspace=? AND revoked IS NULL AND (payment IS NULL OR payment=?) AND (checkout IS NULL OR checkout=?) AND (charge IS NULL OR charge=?)`,
      )
      .bind(
        session,
        pi.id,
        charge.id,
        now,
        id,
        workspace,
        pi.id,
        session,
        charge.id,
      ),
    db
      .prepare(
        `INSERT INTO provider_allocations(allocation,payer_ref,consent_ref,workspace,principal_digest,operation,tariff,funded_usd_micros,starts_at,expires_at)
 SELECT id,customer,payment,workspace,subject,operation,tariff,capacity,created,expires FROM provider_orders o
 WHERE id=? AND workspace=? AND charge=? AND payment=? AND revoked IS NULL AND expires>? AND tariff=?
 AND NOT EXISTS(SELECT 1 FROM payment_blocks b WHERE b.charge=o.charge)
 AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.workspace=o.workspace)
 ON CONFLICT(allocation) DO NOTHING`,
      )
      .bind(id, workspace, charge.id, pi.id, now, tariff),
  ]);
}

// Also refresh independently of webhook delivery. An inaccessible order
// cannot keep older orders from being checked or extend its spending window.
export async function refreshAllowances(
  env: Env,
  stripe: Stripe,
  workspace: string,
) {
  const now = Date.now(),
    db = env.IDENTITY;
  const rows = await db
    .prepare(
      `SELECT id FROM provider_orders WHERE workspace=? AND checkout IS NOT NULL
    AND revoked IS NULL AND expires>? AND (checked IS NULL OR checked<?)
    ORDER BY coalesce(checked,0),created LIMIT 12`,
    )
    .bind(workspace, now, now - 1800000)
    .all<{ id: string }>();
  let failed = false;
  for (const { id } of rows.results) {
    try {
      await reconcileAllowance(
        db,
        stripe,
        workspace,
        id,
        env.STRIPE_SECRET_KEY!.includes("_live_"),
      );
    } catch {
      failed = true;
    }
  }
  if (failed || rows.results.length === 12)
    throw new Error("Usage reconciliation pending");
}
