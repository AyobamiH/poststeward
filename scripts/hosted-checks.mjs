import catalogue from "../public/catalog.json" with { type: "json" };
const expectedOperationNames = catalogue
  .map((operation) => operation.name)
  .sort();

import { setTimeout as delay } from "node:timers/promises";
import { demand, httpsUrl } from "./deployment-config.mjs";

export async function waitForRevision(
  origin,
  release,
  { send = fetch, sleep = delay, attempts = 12 } = {},
) {
  httpsUrl(origin, true);
  demand(/^[a-f0-9]{40}$/.test(release), "An exact release SHA is required.");
  demand(
    Number.isInteger(attempts) && attempts > 0 && attempts <= 12,
    "Readiness attempts must be bounded.",
  );
  let lastStatus = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await send(new URL("/health", origin), {
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: { "Cache-Control": "no-cache" },
      });
      lastStatus = response.status;
    } catch {
      // A new workers.dev hostname may not yet resolve. Never print network exception bodies.
      lastStatus = 0;
    }
    if (response) {
      demand(
        ![301, 302, 303, 307, 308, 401, 403].includes(response.status),
        "Readiness redirected or rejected access; not retrying.",
      );
      const body = await response.json().catch(() => null);
      if (
        response.status === 200 &&
        body?.status === "ok" &&
        body.release === release
      )
        return { attempts: attempt, status: 200 };
    }
    if (attempt < attempts) await sleep(2000);
  }
  throw new Error(
    `Expected revision did not become ready within the bounded checks (last HTTP status ${lastStatus}).`,
  );
}

export async function verifyHosted(c, { send = fetch, sleep = delay } = {}) {
  const origin = c.vars.PUBLIC_ORIGIN;
  const release = c.vars.RELEASE_SHA;
  const expectedAdvanced = {
    enabled: c.vars.ADVANCED_ENABLED === "true",
    mode: c.vars.ADVANCED_ROLLOUT_MODE || "disabled",
    bps: Number(c.vars.ADVANCED_CANARY_BPS || "0"),
    seedConfigured: Boolean(
      c.vars.ADVANCED_CANARY_SEED && c.vars.ADVANCED_CANARY_SEED.length >= 8,
    ),
  };
  const readiness = await waitForRevision(origin, release, { send, sleep });
  const checks = [];
  let configuredCapabilities = null;
  async function check(
    name,
    path,
    expected,
    options = {},
    predicate = () => true,
    retrySafe = false,
    transportOnly = false,
  ) {
    let status = 0,
      passed = false,
      attempts = 0;
    const limit = retrySafe ? 5 : 1;
    while (attempts < limit) {
      attempts++;
      let response;
      // A parsed or rejected HTTP response is NOT a transport loss.
      // Do not replay checks after the server may already have answered.
      let responseReceived = false;
      try {
        response = await send(new URL(path, origin), {
          ...options,
          headers: retrySafe
            ? { "Cache-Control": "no-cache", ...(options.headers || {}) }
            : options.headers,
          redirect: "manual",
          signal: AbortSignal.timeout(10000),
        });
        responseReceived = true;
        status = response.status;
        passed = status === expected && Boolean(await predicate(response));
        if (response.body && !response.bodyUsed) await response.body.cancel();
      } catch {
        // Store only fixed check names/status. No response bodies, cookies, state or exception data.
        status = 0;
      }
      // Only retry transport failures on explicitly marked non-effect checks.
      // Never replay a response-bearing POST, even after a denial or mismatch.
      if (
        passed ||
        !retrySafe ||
        (transportOnly
          ? responseReceived || status !== 0
          : status !== 0 && ![200, 404].includes(status))
      ) break;
      if (attempts < limit) await sleep(2000);
    }
    checks.push({ name, status, expected, attempts, passed });
  }
  const secure = (r) =>
    r.headers.get("strict-transport-security")?.includes("max-age=") &&
    r.headers.get("x-content-type-options") === "nosniff" &&
    r.headers.get("x-frame-options") === "DENY";
  await check(
    "exact healthy revision; reviewed Advanced policy",
    "/health",
    200,
    {},
    async (r) => {
      const b = await r.json();
      return (
        secure(r) &&
        b.status === "ok" &&
        b.release === release &&
        b.advancedEnabled === expectedAdvanced.enabled
      );
    },
    true,
  );
  await check(
    "exact catalogue revision and operation names; payments disabled",
    "/help.json",
    200,
    {},
    async (r) => {
      const b = await r.json();
      return (
        secure(r) &&
        b.release === release &&
        Array.isArray(b.operations) &&
        JSON.stringify(
          b.operations.map((operation) => operation.name).sort(),
        ) === JSON.stringify(expectedOperationNames) &&
        b.payment?.enabled === false
      );
    },
    true,
  );
  await check(
    "release readiness is fail-closed and exact-revision",
    "/readiness.json",
    200,
    {},
    async (r) => {
      const b = await r.json();
      configuredCapabilities = {
        stripeSandbox:
          typeof b.payments?.sandboxEnabled === "boolean"
            ? b.payments.sandboxEnabled
            : null,
        githubPrivateSources:
          typeof b.sources?.github?.privateRepositories === "boolean"
            ? b.sources.github.privateRepositories
            : null,
        providerOAuth: Object.fromEntries(
          ["x", "threads", "linkedin"].map((name) => [
            name,
            typeof b.providers?.[name]?.oauth === "boolean"
              ? b.providers[name].oauth
              : null,
          ]),
        ),
      };
      return (
        secure(r) &&
        r.headers.get("cache-control")?.includes("no-store") &&
        b.release === release &&
        b.access?.signupMode === (c.vars.SIGNUP_MODE || "restricted") &&
        b.access?.publicSignup === (c.vars.SIGNUP_MODE === "public") &&
        b.payments?.sandboxEnabled ===
          (c.vars.STRIPE_SANDBOX_ENABLED === "true" &&
            (!expectedAdvanced.enabled || expectedAdvanced.mode === "workspace")) &&
        b.payments?.advancedEnabled === expectedAdvanced.enabled &&
        b.payments?.mppEnabled === false &&
        b.runtimeCapabilities?.policies?.advancedEnabled ===
          expectedAdvanced.enabled &&
        b.runtimeCapabilities?.policies?.advancedRolloutMode ===
          expectedAdvanced.mode &&
        b.runtimeCapabilities?.policies?.advancedCanaryBps ===
          expectedAdvanced.bps &&
        b.runtimeCapabilities?.policies?.advancedCanarySeedConfigured ===
          expectedAdvanced.seedConfigured &&
        typeof b.sources?.github?.privateRepositories === "boolean" &&
        b.sources?.github?.ownerOnly === true &&
        b.sources?.github?.repositorySelection === "selected_only" &&
        b.sources?.github?.maxRepositories === 50 &&
        b.recovery?.externalEffectLedger === true &&
        b.recovery?.ownerPitr === true
      );
    },
    true,
  );
  for (const path of ["/", "/app"])
    await check(
      `HTML serves without a redirect: ${path}`,
      path,
      200,
      {},
      async (r) =>
        secure(r) &&
        r.headers.get("content-type")?.includes("text/html") &&
        (await r.text()).includes("PostSteward"),
    );
  for (const path of [
    "/style.css",
    "/app.js",
    "/app-client.js",
    "/github-sources-ui.js",
    "/webmcp.js",
    "/docs/agent-guide.md",
    "/llms.txt",
    "/openapi.json",
    "/plans.json",
  ])
    // These are explicitly enumerated, effect-free static GETs. Retry only
    // when transport failed before any HTTP response; never retry a denial,
    // redirect, security-header mismatch or response parsing failure.
    await check(`public resource: ${path}`, path, 200, {}, secure, true, true);
  await check(
    "Threads uninstall callback route exists without side effects",
    "/connections/oauth/threads/uninstall",
    405,
    {},
    async (r) => (await r.json()).error?.code === "METHOD_NOT_ALLOWED",
  );
  await check(
    "Threads deletion callback route exists without side effects",
    "/connections/oauth/threads/delete",
    405,
    {},
    async (r) => (await r.json()).error?.code === "METHOD_NOT_ALLOWED",
  );
  await check(
    "unauthenticated session rejected without caching",
    "/api/session",
    401,
    {},
    (r) => r.headers.get("cache-control")?.includes("no-store"),
  );
  await check(
    "forged bearer rejected through D1",
    "/api/session",
    401,
    { headers: { Authorization: "Bearer invalid-deployment-probe" } },
    async (r) => (await r.json()).error?.code === "UNAUTHENTICATED",
  );
  await check("cross-origin session rejected", "/api/session", 403, {
    headers: { Origin: "https://untrusted.example" },
  });
  await check("unauthenticated MCP rejected", "/mcp", 401, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const unauthenticated = async (r) =>
    r.headers.get("cache-control")?.includes("no-store") &&
    (await r.json()).error?.code === "UNAUTHENTICATED";
  await check(
    "unauthenticated GitHub source status rejected",
    "/api/sources/github/status",
    401,
    {},
    unauthenticated,
  );
  await check(
    "unauthenticated GitHub source start rejected",
    "/api/sources/github/start",
    401,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
    unauthenticated,
  );
  await check(
    "unauthenticated private source probe rejected",
    "/api/sources/github/probe",
    401,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repository: "probe/denied",
        branch: "main",
        path: "README.md",
      }),
    },
    unauthenticated,
    true, // Unauthenticated probe is guaranteed to reject before any provider effect.
    true, // Only retry when no HTTP response was received.
  );
  await check(
    "unauthenticated GitHub source unlink rejected",
    "/api/sources/github/unlink",
    401,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ installationId: 1 }),
    },
    unauthenticated,
  );
  await check(
    "GitHub setup cannot start without an owner session",
    "/sources/github/setup?state=invalid&installation_id=1",
    401,
    {},
    unauthenticated,
  );
  await check(
    "GitHub callback cannot complete without an owner session",
    "/sources/github/callback?state=invalid&code=invalid",
    401,
    {},
    unauthenticated,
  );
  await check(
    "callback without login state rejected",
    "/auth/callback",
    400,
    {},
    async (r) => (await r.json()).error?.code === "LOGIN_STATE_INVALID",
  );
  await check(
    "OIDC login initiation, PKCE, nonce and secure state cookie",
    "/auth/login",
    302,
    {},
    (r) => {
      const url = new URL(r.headers.get("location"));
      const q = url.searchParams,
        cookie = r.headers.get("set-cookie") || "";
      return (
        url.protocol === "https:" &&
        (c.vars.OIDC_ISSUER !== "https://accounts.google.com" ||
          url.hostname === "accounts.google.com") &&
        q.get("client_id") === c.vars.OIDC_CLIENT_ID &&
        q.get("redirect_uri") === origin + "/auth/callback" &&
        q.get("response_type") === "code" &&
        q.get("scope") === "openid profile email" &&
        q.get("code_challenge_method") === "S256" &&
        Boolean(q.get("state") && q.get("nonce") && q.get("code_challenge")) &&
        cookie.includes("__Host-login=") &&
        cookie.includes("HttpOnly") &&
        cookie.includes("Secure") &&
        cookie.includes("SameSite=Lax") &&
        cookie.includes("Path=/") &&
        r.headers.get("cache-control")?.includes("no-store")
      );
    },
  );
  return {
    origin,
    release,
    observedAt: new Date().toISOString(),
    readiness,
    configuredCapabilities,
    checks,
    passed: checks.every((x) => x.passed),
    notVerified: [
      "completed owner sign-in",
      "private GitHub source installation",
      "live social publication",
      "native browser WebMCP",
      "restore",
      "payment settlement",
    ],
  };
}
