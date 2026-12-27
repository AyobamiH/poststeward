import { scopedWorkspace } from "./advanced-rollout.ts";
import type { Env } from "./types.ts";

export function stripeCredentialAllowed(env: Env) {
  const key = env.STRIPE_SECRET_KEY || "";
  return /^(sk|rk)_(test|live)_/.test(key) &&
    (env.DEPLOY_ENV !== "staging" || /^(sk|rk)_test_/.test(key)) &&
    (env.DEPLOY_ENV !== "production" || /^(sk|rk)_live_/.test(key)) &&
    (env.STRIPE_SANDBOX_ENABLED !== "true" ||
      (env.DEPLOY_ENV === "staging" && /^(sk|rk)_test_/.test(key)));
}

export function sandboxBillingEnabled(env: Env) {
  return env.STRIPE_SANDBOX_ENABLED === "true" &&
    env.DEPLOY_ENV === "staging" && env.SIGNUP_MODE === "restricted" &&
    (env.ADVANCED_ENABLED === "false" || !!scopedWorkspace(env)) && env.MPP_ENABLED === "false" &&
    stripeCredentialAllowed(env) &&
    Boolean(env.STRIPE_PRICE_ID && env.STRIPE_WEBHOOK_SECRET);
}

/** Public GBP launch price has no default; historical staging sandbox remains USD 5. */
export function billingPrice(env: Pick<Env, "STRIPE_SANDBOX_ENABLED" | "STRIPE_SANDBOX_GBP" | "DEPLOY_ENV" | "ADVANCED_PRICE_AMOUNT_PENCE" | "STRIPE_PRICE_ID">) {
  const sandbox = env.DEPLOY_ENV === "staging" && env.STRIPE_SANDBOX_ENABLED === "true" && env.STRIPE_SANDBOX_GBP !== "true";
  const raw = env.ADVANCED_PRICE_AMOUNT_PENCE || "";
  const amount = sandbox ? 500 : /^[1-9][0-9]{0,6}$/.test(raw) ? Number(raw) : null;
  return { amount, currency: sandbox ? "usd" : "gbp", interval: "month", configured: amount !== null && Boolean(env.STRIPE_PRICE_ID) };
}
export function professionalPrice(env: Parameters<typeof billingPrice>[0] &
  Pick<Env, "PROFESSIONAL_PRICE_ID" | "PROFESSIONAL_PRICE_AMOUNT_PENCE" | "COMMERCIAL_CONTROLS">) {
  const base = billingPrice(env);
  const price = billingPrice({ ...env, STRIPE_PRICE_ID: env.PROFESSIONAL_PRICE_ID,
    ADVANCED_PRICE_AMOUNT_PENCE: env.PROFESSIONAL_PRICE_AMOUNT_PENCE });
  const configured = (env.DEPLOY_ENV === "production" || env.COMMERCIAL_CONTROLS === "enforced") &&
    base.configured && price.configured && price.currency === "gbp" &&
    /^price_[A-Za-z0-9_]+$/.test(env.PROFESSIONAL_PRICE_ID || "") &&
    env.PROFESSIONAL_PRICE_ID !== env.STRIPE_PRICE_ID;
  return { ...price, configured, amount: configured ? price.amount : null };
}

export function billingConfigured(env: Env) {
  return billingPrice(env).configured && stripeCredentialAllowed(env) &&
    Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
}

/** The protected production approval is bound to one reviewed release.
 * The deployer separately retrieves both Prices from Stripe before uploading. */
export function approvedPublicLaunch(env: Env) {
  return env.DEPLOY_ENV === "production" && env.SIGNUP_MODE === "public" &&
    env.PUBLIC_ORIGIN === "https://app.poststeward.com" &&
    /^[a-f0-9]{40}$/.test(env.RELEASE_SHA || "") && env.PUBLIC_LAUNCH_RELEASE === env.RELEASE_SHA &&
    env.COMMERCIAL_CONTROLS === "enforced" && env.PUBLIC_WORKSPACE_LIMIT === "unlimited" &&
    env.PUBLIC_SIGNUPS_PER_HOUR === "unlimited" && env.OIDC_ISSUER === "https://accounts.google.com" &&
    env.ADVANCED_ENABLED === "true" && env.ADVANCED_ROLLOUT_MODE === "global" &&
    env.STRIPE_SANDBOX_ENABLED === "false" && env.MPP_ENABLED === "false" &&
    !env.X_ALLOWANCE_PRICE_ID && billingConfigured(env) &&
    /^whsec_[a-zA-Z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET || "") &&
    /^price_[a-zA-Z0-9_]+$/.test(env.STRIPE_PRICE_ID || "") &&
    professionalPrice(env).amount === 1200 && billingPrice(env).amount === 2900;
}
