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
    (env.ADVANCED_ENABLED !== "true" &&
      !(
        env.DEPLOY_ENV === "staging" &&
        env.STRIPE_SANDBOX_ENABLED === "true" &&
        env.STRIPE_SANDBOX_GBP === "true"
      )) ||
    !stripeCredentialAllowed(env) ||
    !env.STRIPE_WEBHOOK_SECRET ||
    !Number.isSafeInteger(amount) ||
    amount < 50 ||
    amount > 100000 ||
    !Number.isSafeInteger(capacity) ||
    capacity < 200000 ||
    capacity >= amount * 10000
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
  closed: number | null;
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
 SELECT 1 FROM provider_orders WHERE workspace=?2 AND subject=?4 AND operation=?5 AND payment IS NULL AND closed IS NULL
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
      !o.closed &&
      !o.revoked &&
      !o.payment &&
      o.created > now - 10 * 60000,
    "ALLOWANCE_ORDER_CONFLICT",
    "Check your recent orders. Finish or close the existing checkout before requesting another for this permission.",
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
  if (
    !order ||
    order.closed !== null ||
    (order.revoked !== null && order.payment)
  )
    return;
  let session = order.checkout || sessionId;
  if (!session) {
    // A connection can drop after Stripe accepted the request and before
    // its ID was saved. Recover from inventory, never by creating a new order.
    const sessions = await stripe.checkout.sessions.list({
      customer: order.customer,
      created: {
        gte: Math.floor(order.created / 1000) - 60,
        lte: Math.floor(order.created / 1000) + 3600,
      },
      limit: 100,
    });
    const matches = sessions.data.filter(
      (s) =>
        s.metadata?.usage_order === id && s.metadata.workspace === workspace,
    );
    requireValue(
      sessions.has_more === false && matches.length <= 1,
      "ALLOWANCE_RECONCILIATION_PENDING",
      "Checkout inventory is incomplete or ambiguous.",
      503,
    );
    session = matches[0]?.id;
    if (!session && Date.now() > order.created + 3600000) {
      await db
        .prepare(
          "UPDATE provider_orders SET closed=?,revoked=? WHERE workspace=? AND id=? AND payment IS NULL AND checkout IS NULL",
        )
        .bind(Date.now(), Date.now(), workspace, id)
        .run();
      return;
    }
  }
  requireValue(
    session && (!sessionId || sessionId === session),
    "ALLOWANCE_SESSION_PENDING",
    "Awaiting verified checkout.",
    503,
  );
  const s = await stripe.checkout.sessions.retrieve(session, {
    expand: ["payment_intent.latest_charge.balance_transaction", "line_items"],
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
  const linked = await db
    .prepare(
      "UPDATE provider_orders SET checkout=? WHERE id=? AND workspace=? AND closed IS NULL AND (checkout IS NULL OR checkout=?)",
    )
    .bind(session, id, workspace, session)
    .run();
  requireValue(
    linked.meta.changes === 1,
    "ALLOWANCE_SCOPE",
    "Checkout mapping changed.",
    409,
  );
  if (s.status === "open" && order.revoked !== null) {
    const ended = await stripe.checkout.sessions.expire(
      session,
      {},
      { idempotencyKey: "poststeward-stop-" + id },
    );
    requireValue(
      ended.id === session &&
        ended.status === "expired" &&
        ended.livemode === live,
      "ALLOWANCE_RECONCILIATION_PENDING",
      "Confirm cancellation with Stripe.",
      503,
    );
  }
  if (
    s.status === "expired" ||
    (s.status === "open" && order.revoked !== null)
  ) {
    await db
      .prepare(
        "UPDATE provider_orders SET closed=?1,revoked=coalesce(revoked,?1) WHERE id=?2 AND workspace=?3 AND payment IS NULL",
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
        "UPDATE provider_orders SET revoked=?1,closed=CASE WHEN payment IS NULL THEN ?1 ELSE closed END WHERE workspace=?2 AND id=?3",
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
  // Do not issue credit from gross revenue or estimated processor rates.
  // Keep uncertain, non-USD or insufficient settlement out of the spendable ledger.
  const transaction =
    charge.balance_transaction as Stripe.BalanceTransaction | null;
  const tax = s.total_details?.amount_tax;
  requireValue(
    transaction &&
      transaction.source === charge.id &&
      transaction.status === "available" &&
      transaction.currency === "usd" &&
      transaction.amount === order.amount_cents &&
      /^txn_[A-Za-z0-9_]+$/.test(transaction.id) &&
      Number.isSafeInteger(transaction.fee) &&
      transaction.fee >= 0 &&
      transaction.net === transaction.amount - transaction.fee &&
      typeof tax === "number" &&
      Number.isSafeInteger(tax) &&
      tax >= 0 &&
      (transaction.net - tax) * 10000 >= order.capacity,
    "ALLOWANCE_SETTLEMENT_PENDING",
    "Waiting for sufficient cleared funds after tax and processing fees.",
    503,
  );
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `UPDATE provider_orders SET checkout=?,payment=?,charge=?,checked=?,tax_cents=?,fee_cents=?,balance_ref=?
 WHERE id=? AND workspace=? AND closed IS NULL AND (payment IS NULL OR payment=?)
 AND checkout=? AND (charge IS NULL OR charge=?) AND (balance_ref IS NULL OR balance_ref=?)`,
      )
      .bind(
        session,
        pi.id,
        charge.id,
        now,
        tax,
        transaction.fee,
        transaction.id,
        id,
        workspace,
        pi.id,
        session,
        charge.id,
        transaction.id,
      ),
    db
      .prepare(
        `INSERT INTO provider_allocations(allocation,payer_ref,consent_ref,workspace,principal_digest,operation,tariff,funded_usd_micros,starts_at,expires_at)
 SELECT id,customer,payment,workspace,subject,operation,tariff,capacity,created,expires FROM provider_orders o
 WHERE id=? AND workspace=? AND charge=? AND payment=? AND revoked IS NULL AND closed IS NULL AND expires>? AND tariff=? AND balance_ref=?
 AND NOT EXISTS(SELECT 1 FROM payment_blocks b WHERE b.charge=o.charge)
 AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.workspace=o.workspace)
 ON CONFLICT(allocation) DO NOTHING`,
      )
      .bind(id, workspace, charge.id, pi.id, now, tariff, transaction.id),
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
      `SELECT id FROM provider_orders WHERE workspace=? AND closed IS NULL
    AND (payment IS NULL OR (revoked IS NULL AND expires>?))
    AND (checked IS NULL OR checked<? OR (revoked IS NOT NULL AND payment IS NULL))
    ORDER BY coalesce(polled,0),created LIMIT 12`,
    )
    .bind(workspace, now, now - 1800000)
    .all<{ id: string }>();
  let failed = false;
  for (const { id } of rows.results) {
    await db
      .prepare("UPDATE provider_orders SET polled=? WHERE id=? AND workspace=?")
      .bind(now, id, workspace)
      .run();
    try {
      await reconcileAllowance(
        db,
        stripe,
        workspace,
        id,
        env.STRIPE_SECRET_KEY!.includes("_live_"),
      );
    } catch {
      // Never refresh checked on failure. Only the independent poll time
      // advances so a single pending transfer cannot starve the next batch.
      failed = true;
    }
  }
  if (failed || rows.results.length === 12)
    throw new Error("Usage reconciliation pending");
}

// The local stop is durable even if the Stripe response is lost. A later
// reconciliation can only close this checkout or record a raced payment.
export async function closeStoppedOrder(
  env: Env,
  workspace: string,
  id: string,
  client?: Stripe,
) {
  if (!stripeCredentialAllowed(env)) return;
  const row = await env.IDENTITY.prepare(
    "SELECT 1 FROM provider_orders WHERE workspace=? AND id=? AND revoked IS NOT NULL AND payment IS NULL AND closed IS NULL",
  )
    .bind(workspace, id)
    .first();
  if (!row) return;
  await reconcileAllowance(
    env.IDENTITY,
    client ?? stripeClient(env),
    workspace,
    id,
    env.STRIPE_SECRET_KEY!.includes("_live_"),
  );
}
