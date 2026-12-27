export const secretNames = [
  "ENCRYPTION_KEY",
  "OIDC_CLIENT_SECRET",
  "ALLOWED_OWNER_EMAILS",
];
export const providerSecretPairs = [
  ["X_OAUTH_CLIENT_ID", "X_OAUTH_CLIENT_SECRET"],
  ["THREADS_OAUTH_CLIENT_ID", "THREADS_OAUTH_CLIENT_SECRET"],
  ["LINKEDIN_OAUTH_CLIENT_ID", "LINKEDIN_OAUTH_CLIENT_SECRET"],
  [
    "LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID",
    "LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET",
  ],
];
export function demand(condition, message) {
  if (!condition) throw new Error(message);
}
export async function resolveCloudflareConfiguration(env, send = fetch) {
  demand(
    /^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID || "") &&
      env.CLOUDFLARE_API_TOKEN,
    "Cloudflare account and deployment token are required for configuration discovery.",
  );
  const pinnedSubdomain =
    env.DEPLOY_ENV === "production" ? env.WORKERS_SUBDOMAIN || "" : "";
  if (pinnedSubdomain) {
    demand(
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(pinnedSubdomain),
      "Configure a valid pinned production WORKERS_SUBDOMAIN.",
    );
    return {
      ...env,
      WORKERS_SUBDOMAIN: pinnedSubdomain,
      WORKERS_SUBDOMAIN_SOURCE: "pinned_production_variable",
    };
  }
  const response = await send(
    `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/subdomain`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    },
  ).catch(() => {
    throw new Error("Cloudflare subdomain discovery request failed.");
  });
  demand(
    response.ok,
    `Cloudflare subdomain discovery failed (HTTP ${response.status}).`,
  );
  const data = await response.json().catch(() => {
    throw new Error("Cloudflare subdomain discovery response was invalid.");
  });
  const subdomain = data.result?.subdomain;
  demand(
    data.success &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain || ""),
    "Cloudflare did not return a valid Workers subdomain.",
  );
  return {
    ...env,
    WORKERS_SUBDOMAIN: subdomain,
    WORKERS_SUBDOMAIN_SOURCE: "cloudflare_discovery",
  };
}
export function httpsUrl(value, originOnly = false) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error("Configure a valid HTTPS URL.");
  }
  demand(
    u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !u.port &&
      u.hostname.includes(".") &&
      !u.hostname.endsWith(".invalid") &&
      u.hostname !== "localhost" &&
      !/^[\d.]+$/.test(u.hostname) &&
      !u.hostname.includes(":"),
    "Use a public HTTPS hostname without credentials, ports, query or fragment.",
  );
  demand(
    !originOnly || value === u.origin,
    "APP_ORIGIN must be an exact origin without a trailing slash or path.",
  );
  return u;
}
function providerClientId(value, name) {
  const result = value || "";
  demand(
    typeof result === "string" &&
      result.length <= 512 &&
      !/[\s\x00-\x1f]/.test(result),
    `${name} must be a bounded non-secret client identifier without whitespace.`,
  );
  return result;
}
function githubAppPublic(clientIdValue, slugValue) {
  const clientId = clientIdValue || "";
  const slug = slugValue || "";
  demand(
    (!clientId && !slug) || (clientId && slug),
    "GITHUB_APP_CLIENT_ID and GITHUB_APP_SLUG must be configured together.",
  );
  demand(
    typeof clientId === "string" &&
      clientId.length <= 200 &&
      !/[\s\x00-\x1f]/.test(clientId),
    "GITHUB_APP_CLIENT_ID must be a bounded non-secret client identifier without whitespace.",
  );
  demand(
    typeof slug === "string" &&
      (!slug || /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(slug)),
    "GITHUB_APP_SLUG must be the exact lowercase GitHub App slug.",
  );
  return { clientId, slug };
}
function advancedRolloutValues(env) {
  return {
    enabled: env.ADVANCED_ENABLED === "true" ? "true" : "false",
    mode: env.ADVANCED_ROLLOUT_MODE || "disabled",
    bps: String(env.ADVANCED_CANARY_BPS || "0"),
    seed: env.ADVANCED_CANARY_SEED || "",
  };
}
export function buildConfiguration(base, env) {
  demand(
    ["staging", "production"].includes(env.DEPLOY_ENV),
    "DEPLOY_ENV must be staging or production.",
  );
  demand(
    /^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID || ""),
    "Configure CLOUDFLARE_ACCOUNT_ID.",
  );
  demand(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(env.D1_ID || "") &&
      !env.D1_ID.startsWith("00000000"),
    "Configure the dedicated environment D1_ID.",
  );
  demand(
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || ""),
    "GITHUB_SHA must identify the reviewed commit.",
  );
  demand(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(env.WORKERS_SUBDOMAIN || ""),
    "Configure WORKERS_SUBDOMAIN from the Cloudflare Workers dashboard.",
  );
  httpsUrl(env.OIDC_ISSUER);
  demand(
    typeof env.OIDC_CLIENT_ID === "string" && env.OIDC_CLIENT_ID.length > 0,
    "Configure OIDC_CLIENT_ID.",
  );
  const github = githubAppPublic(env.GITHUB_APP_CLIENT_ID, env.GITHUB_APP_SLUG);
  const advanced = advancedRolloutValues(env);
  const c = structuredClone(base);
  c.name = env.DEPLOY_ENV === "staging" ? "poststeward-staging" : "poststeward";
  c.account_id = env.CLOUDFLARE_ACCOUNT_ID;
  c.d1_databases[0].database_id = env.D1_ID;
  c.d1_databases[0].database_name = `poststeward-identity-${env.DEPLOY_ENV}`;
  const workerOrigin = `https://${c.name}.${env.WORKERS_SUBDOMAIN}.workers.dev`;
  const origin = env.APP_ORIGIN || workerOrigin;
  const url = httpsUrl(origin, true);
  demand(
    !url.hostname.endsWith(".workers.dev") || origin === workerOrigin,
    "Workers origin must match this environment's Worker and account subdomain.",
  );
  c.workers_dev = origin === workerOrigin;
  c.preview_urls = false;
  c.routes = c.workers_dev
    ? []
    : [{ pattern: url.hostname, custom_domain: true }];
  c.ratelimits.forEach((r, i) => {
    r.namespace_id = String((env.DEPLOY_ENV === "staging" ? 51001 : 52001) + i);
  });
  Object.assign(c.vars, {
    PUBLIC_ORIGIN: origin,
    RELEASE_SHA: env.GITHUB_SHA,
    OIDC_ISSUER: env.OIDC_ISSUER,
    OIDC_CLIENT_ID: env.OIDC_CLIENT_ID,
    DEPLOY_ENV: env.DEPLOY_ENV,
    ENCRYPTION_ROOT_WRITE: env.ENCRYPTION_ROOT_WRITE || "legacy",
    SIGNUP_MODE: env.SIGNUP_MODE === "public" ? "public" : "restricted",
    PUBLIC_WORKSPACE_LIMIT: String(env.PUBLIC_WORKSPACE_LIMIT || "100"),
    PUBLIC_SIGNUPS_PER_HOUR: String(env.PUBLIC_SIGNUPS_PER_HOUR || "10"),
    STRIPE_SANDBOX_GBP: env.STRIPE_SANDBOX_GBP || "false",
    STRIPE_SANDBOX_ENABLED: env.STRIPE_SANDBOX_ENABLED || "false",
    STRIPE_PRICE_ID:
      env.STRIPE_SANDBOX_ENABLED === "true"
        ? env.STRIPE_SANDBOX_PRICE_ID || ""
        : env.DEPLOY_ENV === "production" ? env.STRIPE_PRICE_ID || "" : "",
    ADVANCED_PRICE_AMOUNT_PENCE: env.ADVANCED_PRICE_AMOUNT_PENCE || "",
    COMMERCIAL_CONTROLS: "enforced",
    PUBLIC_LAUNCH_RELEASE: env.DEPLOY_ENV === "production" && env.SIGNUP_MODE === "public"
      ? env.PUBLIC_LAUNCH_RELEASE || "" : "",
    PROFESSIONAL_PRICE_AMOUNT_PENCE: env.PROFESSIONAL_PRICE_AMOUNT_PENCE || "",
    PROFESSIONAL_PRICE_ID: env.PROFESSIONAL_PRICE_ID || "",
    X_ALLOWANCE_PRICE_ID: env.X_ALLOWANCE_PRICE_ID || "",
    X_ALLOWANCE_CENTS: env.X_ALLOWANCE_CENTS || "",
    X_ALLOWANCE_MICROS: env.X_ALLOWANCE_MICROS || "",
    ADVANCED_ENABLED: advanced.enabled,
    ADVANCED_ROLLOUT_MODE: advanced.mode,
    ...(advanced.mode === "workspace" ? { STAGING_WORKSPACE_SCOPE: env.STAGING_WORKSPACE_SCOPE || "" } : {}),
    ADVANCED_CANARY_BPS: advanced.bps,
    ADVANCED_CANARY_SEED: advanced.seed,
    MPP_ENABLED: "false",
    GITHUB_APP_CLIENT_ID: github.clientId,
    GITHUB_APP_SLUG: github.slug,
    X_OAUTH_CLIENT_ID: providerClientId(
      env.X_OAUTH_CLIENT_ID,
      "X_OAUTH_CLIENT_ID",
    ),
    THREADS_OAUTH_CLIENT_ID: providerClientId(
      env.THREADS_OAUTH_CLIENT_ID,
      "THREADS_OAUTH_CLIENT_ID",
    ),
    LINKEDIN_OAUTH_CLIENT_ID: providerClientId(
      env.LINKEDIN_OAUTH_CLIENT_ID,
      "LINKEDIN_OAUTH_CLIENT_ID",
    ),
    LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID: providerClientId(
      env.LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID,
      "LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID",
    ),
    LINKEDIN_MEMBER_READBACK:
      env.LINKEDIN_MEMBER_READBACK === "true" ? "true" : "false",
  });
  validateConfiguration(c);
  return c;
}
export function validateConfiguration(c) {
  demand(
    ["legacy", "next"].includes(c.vars?.ENCRYPTION_ROOT_WRITE || "legacy"),
    "ENCRYPTION_ROOT_WRITE must be legacy or next.",
  );
  demand(
    c.vars?.ENCRYPTION_ROOT_WRITE !== "next" ||
      c.vars?.DEPLOY_ENV === "staging",
    "Root cutover is currently restricted to staging.",
  );
  httpsUrl(c.vars?.PUBLIC_ORIGIN, true);
  httpsUrl(c.vars?.OIDC_ISSUER);
  demand(
    c.vars?.OIDC_CLIENT_ID && /^[a-f0-9]{40}$/.test(c.vars.RELEASE_SHA || ""),
    "Configure owner OIDC and a full release SHA.",
  );
  const environment = c.vars.DEPLOY_ENV;
  demand(
    ["staging", "production"].includes(environment),
    "An explicit deployment environment is required.",
  );
  demand(
    c.name ===
      (environment === "staging" ? "poststeward-staging" : "poststeward"),
    "Worker name must match the environment.",
  );
  demand(
    /^[a-f0-9]{32}$/.test(c.account_id || ""),
    "A concrete Cloudflare account is required.",
  );
  const db = c.d1_databases?.[0];
  demand(
    c.d1_databases?.length === 1 &&
      db.binding === "IDENTITY" &&
      db.database_name === `poststeward-identity-${environment}` &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
        db.database_id || "",
      ) &&
      !db.database_id.startsWith("00000000"),
    "Use a dedicated, correctly named D1 database.",
  );
  demand(
    c.preview_urls === false &&
      c.limits?.cpu_ms <= 10000 &&
      c.limits.cpu_ms > 0,
    "Disable preview URLs and bound CPU time.",
  );
  demand(
    c.secrets?.required?.length === secretNames.length &&
      secretNames.every((name) => c.secrets.required.includes(name)),
    "Declare every required Worker secret.",
  );
  demand(
    c.observability?.logs?.invocation_logs === false &&
      c.observability?.traces?.enabled === false,
    "Automatic request logs and traces must not capture authentication URLs.",
  );
  demand(
    ["EDGE_LIMITER", "LOGIN_LIMITER"].every((name) =>
      c.ratelimits?.some(
        (r) =>
          r.name === name &&
          r.simple.period === 60 &&
          r.simple.limit > 0 &&
          r.simple.limit <= (name === "LOGIN_LIMITER" ? 10 : 120),
      ),
    ),
    "Request rate bindings are required.",
  );
  demand(
    ["restricted", "public"].includes(c.vars.SIGNUP_MODE),
    "SIGNUP_MODE must be restricted or public.",
  );
  const publicWorkspaceLimit = Number(c.vars.PUBLIC_WORKSPACE_LIMIT);
  const publicSignupsPerHour = Number(c.vars.PUBLIC_SIGNUPS_PER_HOUR);
  demand(
    (c.vars.SIGNUP_MODE === "public" && environment === "production" &&
      c.vars.PUBLIC_WORKSPACE_LIMIT === "unlimited" && c.vars.PUBLIC_SIGNUPS_PER_HOUR === "unlimited") ||
    (Number.isInteger(publicWorkspaceLimit) &&
      publicWorkspaceLimit === 100 &&
      Number.isInteger(publicSignupsPerHour) &&
      publicSignupsPerHour === 10),
    "Use unlimited production signup or the legacy first-100 and 10-per-hour configuration.",
  );
  if (c.vars.SIGNUP_MODE === "public")
    demand(
      environment === "production" &&
        c.workers_dev === false &&
        c.vars.MPP_ENABLED === "false",
      "Public signup is allowed only on the custom production origin with MPP disabled.",
    );
  const advancedEnabled = c.vars.ADVANCED_ENABLED === "true";
  const rolloutMode = c.vars.ADVANCED_ROLLOUT_MODE;
  const canaryBps = Number(c.vars.ADVANCED_CANARY_BPS);
  const canarySeed = c.vars.ADVANCED_CANARY_SEED || "";
  demand(
    ["true", "false"].includes(c.vars.ADVANCED_ENABLED) &&
      ["disabled", "canary", "global", "workspace"].includes(rolloutMode) &&
      Number.isInteger(canaryBps) &&
      canaryBps >= 0 &&
      canaryBps <= 10000 &&
      typeof canarySeed === "string" &&
      canarySeed.length <= 128 &&
      !/[\s\x00-\x1f]/.test(canarySeed),
    "Advanced rollout configuration is invalid.",
  );
  const scope = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}:([0-9]{13})$/.exec(c.vars.STAGING_WORKSPACE_SCOPE || "");
  const scoped = rolloutMode === "workspace" && advancedEnabled && environment === "staging" &&
    c.vars.SIGNUP_MODE === "restricted" && c.vars.STRIPE_SANDBOX_ENABLED === "true" &&
    c.vars.STRIPE_SANDBOX_GBP === "true" && c.vars.COMMERCIAL_CONTROLS === "enforced" &&
    canaryBps === 0 && !canarySeed && scope && Number(scope[1]) > Date.now() &&
    Number(scope[1]) <= Date.now() + 6 * 3600000;
  demand(scoped || (!c.vars.STAGING_WORKSPACE_SCOPE && rolloutMode !== "workspace"),
    "Workspace rollout requires exactly one restricted GBP sandbox workspace for at most six hours.");
  if (!advancedEnabled)
    demand(
      rolloutMode === "disabled" && canaryBps === 0,
      "Disabled Advanced must have a zero, disabled rollout.",
    );
  else
    demand(
      scoped || (environment === "production" && rolloutMode === "global" && canaryBps === 0 && c.workers_dev === false) ||
      (environment === "staging" &&
        rolloutMode === "canary" &&
        canaryBps >= 1 &&
        canaryBps <= 1000 &&
        canarySeed.length >= 8),
      "Advanced requires a bounded staging canary of at most ten percent or reviewed global production on a custom origin.",
    );
  const price = c.vars.ADVANCED_PRICE_AMOUNT_PENCE || "";
  demand(["true","false"].includes(c.vars.STRIPE_SANDBOX_GBP || "false") &&
    (c.vars.STRIPE_SANDBOX_GBP !== "true" ||
      (environment === "staging" && c.vars.STRIPE_SANDBOX_ENABLED === "true" &&
        c.vars.SIGNUP_MODE === "restricted" && (c.vars.ADVANCED_ENABLED === "false" || scoped))),
    "GBP sandbox requires restricted staging with automation off or one expiring workspace.");
  if(c.vars.STRIPE_SANDBOX_GBP==="true" || c.vars.PROFESSIONAL_PRICE_ID || c.vars.PROFESSIONAL_PRICE_AMOUNT_PENCE) {
    demand((environment==="production" || c.vars.STRIPE_SANDBOX_GBP==="true") &&
      /^[1-9][0-9]{0,6}$/.test(price) && /^[1-9][0-9]{0,6}$/.test(c.vars.PROFESSIONAL_PRICE_AMOUNT_PENCE || "") &&
      /^price_[A-Za-z0-9_]+$/.test(c.vars.PROFESSIONAL_PRICE_ID || "") && c.vars.PROFESSIONAL_PRICE_ID!==c.vars.STRIPE_PRICE_ID &&
      /^price_[A-Za-z0-9_]+$/.test(c.vars.STRIPE_PRICE_ID || ""),
      "Two distinct GBP Price identifiers and exact amounts are required.");
  }
  if (environment === "production") demand(
    (!price && !c.vars.STRIPE_PRICE_ID) || (/^[1-9][0-9]{0,6}$/.test(price) && /^price_[A-Za-z0-9_]+$/.test(c.vars.STRIPE_PRICE_ID || "")),
    "GBP amount in pence and Stripe Price must be configured together; no default launch price.",
  );
  demand(
    c.vars.MPP_ENABLED === "false",
    "Purchases remain disabled pending product and payment acceptance.",
  );
  demand(
    ["true", "false"].includes(c.vars.STRIPE_SANDBOX_ENABLED) &&
      (c.vars.STRIPE_SANDBOX_ENABLED !== "true" ||
        (environment === "staging" &&
          /^price_[A-Za-z0-9_]+$/.test(c.vars.STRIPE_PRICE_ID || ""))),
    "Stripe sandbox requires restricted staging and a sandbox Price identifier.",
  );
  githubAppPublic(c.vars.GITHUB_APP_CLIENT_ID, c.vars.GITHUB_APP_SLUG);
  for (const [clientId] of providerSecretPairs)
    providerClientId(c.vars[clientId], clientId);
  demand(
    ["true", "false"].includes(c.vars.LINKEDIN_MEMBER_READBACK),
    "LINKEDIN_MEMBER_READBACK must be explicitly true or false.",
  );
  demand(
    c.vars.LINKEDIN_MEMBER_READBACK !== "true" ||
      !!c.vars.LINKEDIN_OAUTH_CLIENT_ID,
    "LinkedIn member readback cannot be enabled without a LinkedIn OAuth application.",
  );
}
export function deploymentSecrets(env) {
  const values = Object.fromEntries(
    secretNames.map((name) => [name, env[name]]),
  );
  const key = values.ENCRYPTION_KEY;
  demand(
    typeof key === "string" &&
      /^[A-Za-z0-9+/]{43}=$/.test(key) &&
      Buffer.from(key, "base64").length === 32 &&
      Buffer.from(key, "base64").toString("base64") === key,
    "ENCRYPTION_KEY must be a base64-encoded random 32-byte key, generated once and backed up.",
  );
  demand(
    typeof values.OIDC_CLIENT_SECRET === "string" &&
      values.OIDC_CLIENT_SECRET.trim().length >= 8,
    "Set OIDC_CLIENT_SECRET in this GitHub environment.",
  );
  const next = env.ENCRYPTION_KEY_NEXT;
  if (next) {
    demand(
      /^[A-Za-z0-9+/]{43}=$/.test(next) &&
        Buffer.from(next, "base64").length === 32 &&
        Buffer.from(next, "base64").toString("base64") === next &&
        next !== key,
      "ENCRYPTION_KEY_NEXT must be a distinct backed-up random 32-byte root.",
    );
    values.ENCRYPTION_KEY_NEXT = next;
  }
  demand(
    env.ENCRYPTION_ROOT_WRITE !== "next" ||
      (env.DEPLOY_ENV === "staging" && next),
    "Next-root writes require staging and ENCRYPTION_KEY_NEXT.",
  );
  demand(
    typeof values.ALLOWED_OWNER_EMAILS === "string" &&
      values.ALLOWED_OWNER_EMAILS.split(",").every((v) =>
        /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(v.trim()),
      ),
    "Set ALLOWED_OWNER_EMAILS to verified, invited owner addresses.",
  );
  // Preserve existing invitations, including owners unknown to the caller.
  if (env.DEPLOY_ENV === "staging" && env.STAGING_ADDITIONAL_OWNER_EMAILS) {
    const owners = values.ALLOWED_OWNER_EMAILS.split(",");
    const known = new Set(owners.map((email) => email.trim().toLowerCase()));
    for (const entry of env.STAGING_ADDITIONAL_OWNER_EMAILS.split(",")) {
      const email = entry.trim().toLowerCase();
      demand(
        /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email),
        "Invalid additional staging owner address.",
      );
      if (!known.has(email)) owners.push(email);
      known.add(email);
    }
    values.ALLOWED_OWNER_EMAILS = owners.join(",");
  }
  const github = githubAppPublic(env.GITHUB_APP_CLIENT_ID, env.GITHUB_APP_SLUG);
  const githubSecret = env.GITHUB_APP_CLIENT_SECRET || "";
  demand(
    (!github.clientId && !githubSecret) ||
      (github.clientId &&
        github.slug &&
        typeof githubSecret === "string" &&
        githubSecret.trim().length >= 8 &&
        githubSecret.length <= 4096),
    "GITHUB_APP_CLIENT_ID, GITHUB_APP_SLUG and GITHUB_APP_CLIENT_SECRET must be configured together.",
  );
  if (github.clientId) values.GITHUB_APP_CLIENT_SECRET = githubSecret;
  for (const [clientId, clientSecret] of providerSecretPairs) {
    const id = env[clientId] || "";
    const secret = env[clientSecret] || "";
    demand(
      (!id && !secret) || (id && secret),
      `${clientId} and ${clientSecret} must be configured as a pair.`,
    );
    if (id) {
      providerClientId(id, clientId);
      demand(
        typeof secret === "string" &&
          secret.trim().length >= 8 &&
          secret.length <= 4096,
        `${clientSecret} is not a usable provider application secret.`,
      );
      values[clientSecret] = secret;
    }
  }
  demand(
    env.LINKEDIN_MEMBER_READBACK !== "true" ||
      (env.LINKEDIN_OAUTH_CLIENT_ID && env.LINKEDIN_OAUTH_CLIENT_SECRET),
    "LinkedIn member readback requires a configured LinkedIn OAuth application.",
  );
  if (env.STRIPE_SANDBOX_ENABLED === "true") {
    demand(
      env.DEPLOY_ENV === "staging" &&
        /^(sk|rk)_test_[A-Za-z0-9_]+$/.test(
          env.STRIPE_SANDBOX_SECRET_KEY || "",
        ) &&
        /^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_SANDBOX_WEBHOOK_SECRET || "") &&
        /^price_[A-Za-z0-9_]+$/.test(env.STRIPE_SANDBOX_PRICE_ID || ""),
      "Stripe sandbox requires staging, test-only credentials, a webhook signing secret and a Price.",
    );
    values.STRIPE_SECRET_KEY = env.STRIPE_SANDBOX_SECRET_KEY;
    values.STRIPE_WEBHOOK_SECRET = env.STRIPE_SANDBOX_WEBHOOK_SECRET;
  }
  if (env.DEPLOY_ENV === "production" && env.STRIPE_PRICE_ID) {
    demand(/^(sk|rk)_live_[A-Za-z0-9_]+$/.test(env.STRIPE_SECRET_KEY || "") &&
      /^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET || "") &&
      /^[1-9][0-9]{0,6}$/.test(env.ADVANCED_PRICE_AMOUNT_PENCE || ""),
      "GBP production billing requires a live Stripe key, webhook signing secret and exact amount in pence.");
    values.STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY;
    values.STRIPE_WEBHOOK_SECRET = env.STRIPE_WEBHOOK_SECRET;
  }
  return values;
}

async function verifyProfessionalPrice(env, send, key, live) {
  const id=env.PROFESSIONAL_PRICE_ID;
  demand(/^price_[a-zA-Z0-9_]+$/.test(id||"") && id!==(live?env.STRIPE_PRICE_ID:env.STRIPE_SANDBOX_PRICE_ID) &&
    /^[1-9][0-9]{0,6}$/.test(env.PROFESSIONAL_PRICE_AMOUNT_PENCE||""),
    "Professional requires a separate GBP Price.");
  const response=await send("https://api.stripe.com/v1/prices/"+encodeURIComponent(id),{
    headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(15000)
  });
  const price=response.ok && await response.json();
  demand(price && price.id===id && price.active===true && price.livemode===live &&
    price.currency==="gbp" && price.unit_amount===Number(env.PROFESSIONAL_PRICE_AMOUNT_PENCE) &&
    price.tax_behavior==="inclusive" && price.recurring?.interval==="month" && price.recurring.interval_count===1,
    "Professional must match the configured mode and inclusive GBP monthly price.");
}

export async function verifyProductionPrice(env, send = fetch) {
  if (env.DEPLOY_ENV !== "production" || !env.STRIPE_PRICE_ID) return { enabled: false, reason: "GBP price not configured" };
  const secrets = deploymentSecrets(env);
  const response = await send("https://api.stripe.com/v1/prices/" + encodeURIComponent(env.STRIPE_PRICE_ID), {
    headers: { Authorization: "Bearer " + secrets.STRIPE_SECRET_KEY }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  demand(response.ok, "Live GBP Stripe Price verification refused; no deployment performed.");
  const price = await response.json();
  demand(price.id === env.STRIPE_PRICE_ID && price.active === true && price.livemode === true &&
    price.currency === "gbp" && price.unit_amount === Number(env.ADVANCED_PRICE_AMOUNT_PENCE) &&
    price.tax_behavior === "inclusive" && price.recurring?.interval === "month" && price.recurring.interval_count === 1,
    "Live Stripe Price must match the exact configured GBP monthly tax-inclusive total.");
  if(env.PROFESSIONAL_PRICE_ID) await verifyProfessionalPrice(env,send,secrets.STRIPE_SECRET_KEY,true);
  return { enabled: true, priceVerified: true, livemode: true, currency: "gbp", amount: price.unit_amount };
}

export async function verifySandboxPrice(env, send = fetch) {
  if (env.STRIPE_SANDBOX_ENABLED !== "true") return { enabled: false };
  // Validate the complete configuration before sending even a read-only request.
  const secrets = deploymentSecrets(env);
  const response = await send(
    "https://api.stripe.com/v1/prices/" +
      encodeURIComponent(env.STRIPE_SANDBOX_PRICE_ID),
    {
      headers: { Authorization: "Bearer " + secrets.STRIPE_SECRET_KEY },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    },
  ).catch(() => {
    throw new Error("Stripe sandbox Price verification request failed.");
  });
  demand(
    response.ok,
    "Stripe sandbox Price verification was refused. No deployment performed.",
  );
  const price = await response.json().catch(() => null);
  demand(
    price &&
      price.id === env.STRIPE_SANDBOX_PRICE_ID &&
      price.livemode === false &&
      price.active === true &&
      (env.STRIPE_SANDBOX_GBP==="true"
        ? price.currency==="gbp" && price.tax_behavior==="inclusive" &&
          /^[1-9][0-9]{0,6}$/.test(env.ADVANCED_PRICE_AMOUNT_PENCE||"") &&
          price.unit_amount===Number(env.ADVANCED_PRICE_AMOUNT_PENCE)
        : price.currency === "usd" && price.unit_amount === 500) &&
      price.recurring?.interval === "month" &&
      price.recurring.interval_count === 1,
    env.STRIPE_SANDBOX_GBP==="true" ? "Expected active test-mode inclusive GBP monthly price." : "Stripe sandbox Price must be active, test-mode, USD 5 per month.",
  );
  if(env.STRIPE_SANDBOX_GBP==="true")await verifyProfessionalPrice(env,send,secrets.STRIPE_SECRET_KEY,false);
  return { enabled: true, priceVerified: true, livemode: false };
}
