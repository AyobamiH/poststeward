import { destinationLimit } from "./commercial.ts";
import { digest, Fault, json, requireValue, uid } from "./common.ts";
import { recordAdvancedSloEvent } from "./slo-telemetry.ts";
import { credentialRoots, seal, unseal } from "./crypto.ts";
import {
  booleanCapabilities,
  negotiatedProviderCapabilities,
  providerApplicationCapabilities,
  type ProviderCapabilitySet,
} from "./provider-capabilities.ts";
import {
  readProviderBody,
  type Credential,
  type ProviderAPI,
} from "./providers.ts";
import type { Account, Actor, Env, Provider, Store } from "./types.ts";

const providerNames = ["x", "threads", "linkedin"] as const;
type OAuthProvider = (typeof providerNames)[number];
type OAuthReturnPath = "/pilot" | "/app";
type ScopeEvidence = "provider" | "request_assumed";
const aliasPattern = /^[A-Za-z0-9_-]{1,100}$/;
const tokenLimit = 8192;
const stateCookieName = "__Host-provider-oauth";

export interface OAuthTokenSet {
  provider: OAuthProvider;
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
  scopes: string[];
  scopeEvidence?: ScopeEvidence;
  obtainedAt: number;
}
interface OAuthMeta {
  alias: string;
  provider: OAuthProvider;
  actorUrn?: string;
  scopes: string[];
  scopeEvidence: ScopeEvidence;
  capabilities: ProviderCapabilitySet;
  strategy: "refresh_token" | "threads_long_lived" | "reauthorize";
  accessExpiresAt: number;
  refreshExpiresAt?: number;
  nextRefreshAt?: number;
  status:
    | "healthy"
    | "refresh_failed"
    | "reauthorization_required"
    | "identity_drift"
    | "expired";
  secret?: string;
  lastRefreshAt?: number;
  lastError?: string;
}
interface OAuthStateRow {
  session_hash: string;
  workspace: string;
  actor: string;
  provider: OAuthProvider;
  alias: string;
  verifier?: string;
  actor_urn?: string | null;
  return_path: OAuthReturnPath;
  expires_at: number;
}
interface BrowserAuth {
  actor: Actor;
  browser: boolean;
}
interface ProviderConfig {
  provider: OAuthProvider;
  clientId: string;
  clientSecret: string;
  callback: string;
  scopes: string[];
  requiredScopes: string[];
  optionalScopes: string[];
  authorizationEndpoint: string;
}

type HttpClient = typeof fetch;

function cookie(request: Request, name: string) {
  return request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))
    ?.slice(name.length + 1);
}
function stateCookie(value: string, maxAge: number) {
  return `${stateCookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function returnPath(value: unknown): OAuthReturnPath {
  requireValue(
    value === undefined || value === "/pilot" || value === "/app",
    "OAUTH_RETURN_NOT_ALLOWED",
    "Provider authorization can return only to the workspace or controlled-publication page.",
    400,
  );
  return value === "/app" ? "/app" : "/pilot";
}
function providerRedirect(path: OAuthReturnPath, query: string) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${path}?${query}`,
      "Set-Cookie": stateCookie("", 0),
      "Cache-Control": "no-store",
    },
  });
}
function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/g, "");
}
function base64Utf8(value: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}
function randomSecret(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function challenge(verifier: string) {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  );
}
function parseScopes(value: unknown): string[] {
  const parts = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  return [
    ...new Set(
      parts
        .map(String)
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ].sort();
}
function demandToken(value: unknown, name = "access token") {
  requireValue(
    typeof value === "string" &&
      value.length >= 10 &&
      value.length <= tokenLimit,
    "OAUTH_TOKEN_INVALID",
    `Provider returned no usable ${name}.`,
    502,
  );
  return value;
}
function demandExpiry(value: unknown, now: number) {
  const seconds = Number(value);
  requireValue(
    Number.isFinite(seconds) && seconds >= 60 && seconds <= 370 * 86400,
    "OAUTH_TOKEN_INVALID",
    "Provider returned an invalid token lifetime.",
    502,
  );
  return now + seconds * 1000;
}
function linkedinActor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized =
    typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value.trim())
      ? `urn:li:organization:${value.trim()}`
      : value;
  requireValue(
    typeof normalized === "string" &&
      /^urn:li:(?:organization|organizationBrand):[1-9][0-9]{0,29}$/.test(
        normalized,
      ),
    "LINKEDIN_ACTOR_INVALID",
    "LinkedIn Page must be a numeric Page ID or an organization/organizationBrand URN.",
    400,
  );
  return normalized;
}

function config(
  env: Env,
  provider: OAuthProvider,
  actorUrn?: string,
): ProviderConfig {
  const organizationActor =
    provider === "linkedin" ? linkedinActor(actorUrn) : undefined;
  const values = {
    x: {
      clientId: env.X_OAUTH_CLIENT_ID || "",
      clientSecret: env.X_OAUTH_CLIENT_SECRET || "",
      authorizationEndpoint: "https://x.com/i/oauth2/authorize",
      requiredScopes: [
        "tweet.read",
        "tweet.write",
        "users.read",
        "offline.access",
      ],
      optionalScopes: [],
    },
    threads: {
      clientId: env.THREADS_OAUTH_CLIENT_ID || "",
      clientSecret: env.THREADS_OAUTH_CLIENT_SECRET || "",
      authorizationEndpoint: "https://threads.net/oauth/authorize",
      requiredScopes: ["threads_basic", "threads_content_publish"],
      optionalScopes: ["threads_manage_insights"],
    },
    linkedin: {
      // LinkedIn requires Community Management to be the only product on its
      // application. Keep Page authority on a dedicated application instead
      // of mixing organization scopes with the member/OpenID application.
      clientId: organizationActor
        ? env.LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID || ""
        : env.LINKEDIN_OAUTH_CLIENT_ID || "",
      clientSecret: organizationActor
        ? env.LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET || ""
        : env.LINKEDIN_OAUTH_CLIENT_SECRET || "",
      authorizationEndpoint: "https://www.linkedin.com/oauth/v2/authorization",
      requiredScopes: organizationActor
        ? ["w_organization_social", "r_organization_social"]
        : ["openid", "profile", "w_member_social"],
      optionalScopes: organizationActor
        ? []
        : env.LINKEDIN_MEMBER_READBACK === "true"
          ? ["r_member_social"]
          : [],
    },
  }[provider];
  return {
    provider,
    ...values,
    scopes: [...values.requiredScopes, ...values.optionalScopes],
    callback: `${env.PUBLIC_ORIGIN}/connections/oauth/${provider}/callback`,
  };
}
function configured(c: ProviderConfig) {
  return c.clientId.length > 0 && c.clientSecret.length > 0;
}
export function oauthConfiguration(env: Env) {
  return Object.fromEntries(
    providerNames.map((provider) => {
      const c = config(env, provider);
      const memberAvailable = configured(c);
      const organization =
        provider === "linkedin"
          ? config(env, provider, "urn:li:organization:1")
          : undefined;
      const organizationAvailable = Boolean(
        organization && configured(organization),
      );
      const available =
        provider === "linkedin"
          ? memberAvailable || organizationAvailable
          : memberAvailable;
      return [
        provider,
        {
          available,
          callback: c.callback,
          scopes: c.scopes,
          requiredScopes: c.requiredScopes,
          optionalScopes: c.optionalScopes,
          ...(provider === "linkedin"
            ? {
                memberAvailable,
                organizationAvailable,
                organizationConnection: {
                  model: "poststeward_managed",
                  customerAppRequired: false,
                  customerRequirement: "eligible_page_role",
                  actorSelection: "page_id_or_urn",
                },
              }
            : {}),
          readback:
            provider !== "linkedin" ||
            c.optionalScopes.includes("r_member_social"),
          capabilities: providerApplicationCapabilities(
            provider,
            provider === "linkedin" ? memberAvailable : available,
            {
              linkedinMemberReadbackApproved:
                c.optionalScopes.includes("r_member_social"),
            },
          ),
          ...(organization
            ? {
                organizationScopes: organization.scopes,
                organizationCapabilities: providerApplicationCapabilities(
                  "linkedin",
                  organizationAvailable,
                  {
                    linkedinMemberReadbackApproved: false,
                    linkedinOrganizationActor: true,
                  },
                ),
              }
            : {}),
          reason: available ? undefined : "provider_app_not_configured",
        },
      ];
    }),
  );
}
async function providerJson(
  url: string,
  init: RequestInit = {},
  http: HttpClient = fetch,
) {
  const signal = AbortSignal.timeout(15000);
  let response: Response;
  try {
    response = await http(url, { ...init, redirect: "manual", signal });
  } catch {
    throw new Fault(
      "OAUTH_PROVIDER_UNAVAILABLE",
      "Provider authorization service could not be reached.",
      502,
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Fault(
      `OAUTH_PROVIDER_HTTP_${response.status}`,
      "Provider authorization was not accepted.",
      502,
    );
  }
  try {
    const raw = await readProviderBody(response, signal);
    const data = raw ? JSON.parse(raw) : {};
    requireValue(
      data && typeof data === "object" && !Array.isArray(data),
      "OAUTH_PROVIDER_INVALID_RESPONSE",
      "Provider authorization returned invalid evidence.",
      502,
    );
    return data as Record<string, any>;
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault(
      "OAUTH_PROVIDER_INVALID_RESPONSE",
      "Provider authorization returned incomplete evidence.",
      502,
    );
  }
}
function requireScopes(actual: string[], required: string[]) {
  requireValue(
    required.every((scope) => actual.includes(scope)),
    "OAUTH_SCOPE_MISSING",
    "Provider did not grant every required permission.",
    403,
  );
}
async function assertOAuthRecoveryAllowsExchange(env: Env, workspace: string) {
  const row = await env.IDENTITY.prepare(
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?1) OR EXISTS (SELECT 1 FROM workspace_controls WHERE workspace=?1 AND publishing_quarantined=1) OR EXISTS (SELECT 1 FROM workspace_recovery_plans WHERE workspace=? AND state IN ('prepared','armed')) THEN 1 ELSE 0 END AS blocked",
  )
    .bind(workspace, workspace)
    .first<{ blocked: number }>();
  requireValue(
    row?.blocked === 0,
    "RECOVERY_QUARANTINED",
    "Provider OAuth is unavailable until workspace recovery is reconciled.",
    409,
  );
}

async function exchangeCode(
  env: Env,
  provider: OAuthProvider,
  workspace: string,
  code: string,
  verifier?: string,
  now = Date.now(),
  http: HttpClient = fetch,
  actorUrn?: string,
): Promise<OAuthTokenSet> {
  const c = config(env, provider, actorUrn);
  requireValue(
    configured(c),
    "OAUTH_NOT_CONFIGURED",
    "This provider OAuth connection is not configured.",
    503,
  );
  if (provider === "x") {
    requireValue(
      verifier,
      "OAUTH_STATE_INVALID",
      "PKCE verifier is missing.",
      400,
    );
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: c.callback,
      code_verifier: verifier,
      client_id: c.clientId,
    });
    await assertOAuthRecoveryAllowsExchange(env, workspace);
    const data = await providerJson(
      "https://api.x.com/2/oauth2/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${base64Utf8(`${c.clientId}:${c.clientSecret}`)}`,
        },
        body,
      },
      http,
    );
    const actualScopes = parseScopes(data.scope);
    requireScopes(actualScopes, c.requiredScopes);
    return {
      provider,
      accessToken: demandToken(data.access_token),
      refreshToken: demandToken(data.refresh_token, "refresh token"),
      expiresAt: demandExpiry(data.expires_in, now),
      scopes: actualScopes,
      scopeEvidence: "provider",
      obtainedAt: now,
    };
  }
  if (provider === "threads") {
    const exchange = new URL("https://graph.threads.net/oauth/access_token");
    exchange.search = new URLSearchParams({
      client_id: c.clientId,
      client_secret: c.clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: c.callback,
    }).toString();
    await assertOAuthRecoveryAllowsExchange(env, workspace);
    const short = await providerJson(exchange.href, { method: "POST" }, http);
    const shortToken = demandToken(short.access_token);
    const long = new URL("https://graph.threads.net/access_token");
    long.search = new URLSearchParams({
      grant_type: "th_exchange_token",
      client_secret: c.clientSecret,
      access_token: shortToken,
    }).toString();
    await assertOAuthRecoveryAllowsExchange(env, workspace);
    const data = await providerJson(long.href, {}, http);
    const scopeValue = data.scope || short.scope;
    const actualScopes = scopeValue
      ? parseScopes(scopeValue)
      : [...c.requiredScopes];
    requireScopes(actualScopes, c.requiredScopes);
    return {
      provider,
      accessToken: demandToken(data.access_token),
      expiresAt: demandExpiry(data.expires_in, now),
      // Never infer optional insights authority when the provider omits scope
      // echoing. Required publishing scopes remain requested but unconfirmed.
      scopes: actualScopes,
      scopeEvidence: scopeValue ? "provider" : "request_assumed",
      obtainedAt: now,
    };
  }
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: c.callback,
    client_id: c.clientId,
    client_secret: c.clientSecret,
  });
  await assertOAuthRecoveryAllowsExchange(env, workspace);
  const data = await providerJson(
    "https://www.linkedin.com/oauth/v2/accessToken",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
    http,
  );
  const scopeValue = data.scope;
  const actualScopes = scopeValue
    ? parseScopes(scopeValue)
    : [...c.requiredScopes];
  requireScopes(actualScopes, c.requiredScopes);
  return {
    provider,
    accessToken: demandToken(data.access_token),
    ...(data.refresh_token
      ? { refreshToken: demandToken(data.refresh_token, "refresh token") }
      : {}),
    expiresAt: demandExpiry(data.expires_in, now),
    ...(data.refresh_token_expires_in
      ? { refreshExpiresAt: demandExpiry(data.refresh_token_expires_in, now) }
      : {}),
    // Optional r_member_social is never inferred from the request. It becomes
    // readback authority only when LinkedIn explicitly echoes the grant.
    scopes: actualScopes,
    scopeEvidence: scopeValue ? "provider" : "request_assumed",
    obtainedAt: now,
  };
}
async function refreshToken(
  env: Env,
  meta: OAuthMeta,
  current: Credential,
  refreshSecret: { refreshToken?: string },
  now: number,
  http: HttpClient,
): Promise<OAuthTokenSet> {
  const c = config(env, meta.provider, meta.actorUrn);
  requireValue(
    configured(c),
    "OAUTH_NOT_CONFIGURED",
    "Provider application configuration is unavailable.",
    503,
  );
  if (meta.provider === "threads") {
    const url = new URL("https://graph.threads.net/refresh_access_token");
    url.search = new URLSearchParams({
      grant_type: "th_refresh_token",
      access_token: current.accessToken,
    }).toString();
    const data = await providerJson(url.href, {}, http);
    return {
      provider: "threads",
      accessToken: demandToken(data.access_token),
      expiresAt: demandExpiry(data.expires_in, now),
      scopes: meta.scopes,
      scopeEvidence: meta.scopeEvidence,
      obtainedAt: now,
    };
  }
  requireValue(
    refreshSecret.refreshToken,
    "OAUTH_REAUTHORIZE_REQUIRED",
    "Reconnect this provider before the access token expires.",
    409,
  );
  const endpoint =
    meta.provider === "x"
      ? "https://api.x.com/2/oauth2/token"
      : "https://www.linkedin.com/oauth/v2/accessToken";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshSecret.refreshToken,
    ...(meta.provider === "x"
      ? { client_id: c.clientId }
      : {
          client_id: c.clientId,
          client_secret: c.clientSecret,
        }),
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (meta.provider === "x")
    headers.Authorization = `Basic ${base64Utf8(`${c.clientId}:${c.clientSecret}`)}`;
  const data = await providerJson(
    endpoint,
    { method: "POST", headers, body },
    http,
  );
  const scopeValue = data.scope;
  const actualScopes = scopeValue ? parseScopes(scopeValue) : meta.scopes;
  requireScopes(actualScopes, c.requiredScopes);
  return {
    provider: meta.provider,
    accessToken: demandToken(data.access_token),
    refreshToken: data.refresh_token
      ? demandToken(data.refresh_token, "refresh token")
      : refreshSecret.refreshToken,
    expiresAt: demandExpiry(data.expires_in, now),
    ...(data.refresh_token_expires_in
      ? { refreshExpiresAt: demandExpiry(data.refresh_token_expires_in, now) }
      : meta.refreshExpiresAt
        ? { refreshExpiresAt: meta.refreshExpiresAt }
        : {}),
    scopes: actualScopes,
    scopeEvidence: scopeValue ? "provider" : meta.scopeEvidence,
    obtainedAt: now,
  };
}
function nextRefresh(token: OAuthTokenSet) {
  const ttl = token.expiresAt - token.obtainedAt;
  if (token.provider === "threads")
    return Math.max(
      token.obtainedAt + 24 * 3600000,
      token.expiresAt - 14 * 86400000,
    );
  if (token.provider === "linkedin" && !token.refreshToken)
    return token.expiresAt - 7 * 86400000;
  return token.obtainedAt + Math.max(5 * 60000, Math.floor(ttl * 0.7));
}
function publicAccount(account: Account) {
  const { secret, ...result } = account;
  return result;
}

export class ProviderOAuthConnections {
  constructor(
    private store: Store,
    private env: Env,
    private api: ProviderAPI,
    private now: () => number = Date.now,
    private http: HttpClient = fetch,
    private refreshApi?: (account: Account) => ProviderAPI,
  ) {}
  private workspace() {
    return this.store.get<string>("workspace")!;
  }
  private account(alias: string) {
    return this.store.get<Account>("account:" + alias);
  }
  // Snapshot both routing and credentials: a token rotation need not change the
  // routing version, but must still invalidate older asynchronous work.
  private snapshot(alias: string) {
    return JSON.stringify([
      this.account(alias),
      this.store.get("oauth:" + alias),
    ]);
  }
  private commitCurrent(alias: string, expected: string, commit: () => void) {
    return this.store.tx(() => {
      if (this.snapshot(alias) !== expected) return false;
      commit();
      return true;
    });
  }
  private async accountCredential(account: Account) {
    return unseal<Credential>(
      account.secret,
      credentialRoots(this.env),
      this.workspace() + ":" + account.alias,
    );
  }
  private async metaSecret(meta: OAuthMeta) {
    return meta.secret
      ? unseal<{ refreshToken?: string }>(
          meta.secret,
          credentialRoots(this.env),
          this.workspace() + ":oauth:" + meta.alias,
        )
      : {};
  }
  private async metadata(
    alias: string,
    token: OAuthTokenSet,
    actorUrn?: string,
  ): Promise<OAuthMeta> {
    const strategy =
      token.provider === "threads"
        ? "threads_long_lived"
        : token.refreshToken
          ? "refresh_token"
          : "reauthorize";
    const scopeEvidence = token.scopeEvidence || "provider";
    return {
      alias,
      provider: token.provider,
      ...(actorUrn ? { actorUrn } : {}),
      scopes: token.scopes,
      scopeEvidence,
      capabilities: negotiatedProviderCapabilities(
        token.provider,
        token.scopes,
        {
          refreshable: strategy !== "reauthorize",
          scopeEvidence,
          identityVerified: true,
          linkedinOrganizationActor:
            token.provider === "linkedin" && Boolean(actorUrn),
        },
      ),
      strategy,
      accessExpiresAt: token.expiresAt,
      ...(token.refreshExpiresAt
        ? { refreshExpiresAt: token.refreshExpiresAt }
        : {}),
      nextRefreshAt: nextRefresh(token),
      status: "healthy",
      ...(token.refreshToken
        ? {
            secret: await seal(
              { refreshToken: token.refreshToken },
              credentialRoots(this.env),
              this.workspace() + ":oauth:" + alias,
              this.env.ENCRYPTION_KEY_VERSION,
            ),
          }
        : {}),
    };
  }
  async connect(
    actor: Actor,
    input: {
      alias: string;
      token: OAuthTokenSet;
      actorUrn?: string;
      attempt?: string;
    },
  ) {
    requireValue(
      actor.workspace === this.workspace() &&
        !actor.grant &&
        actor.scopes.includes("admin") &&
        aliasPattern.test(input.alias),
      "OWNER_CONNECTION_REQUIRED",
      "A signed-in workspace owner must complete provider OAuth.",
      403,
    );
    const attemptKey = "oauth-attempt:" + input.alias;
    const checkAttempt = () => {
      const pending = this.store.get<{ hash: string; expires: number }>(
        attemptKey,
      );
      requireValue(
        input.attempt === undefined
          ? !pending
          : !!pending &&
              pending.hash === input.attempt &&
              pending.expires > this.now(),
        "OAUTH_ATTEMPT_SUPERSEDED",
        "Start a new connection. This authorisation attempt has expired or was replaced.",
        409,
      );
    };
    checkAttempt();
    const actorUrn =
      input.token.provider === "linkedin"
        ? linkedinActor(input.actorUrn)
        : undefined;
    requireValue(
      input.token.provider === "linkedin" || !input.actorUrn,
      "LINKEDIN_ACTOR_INVALID",
      "Only LinkedIn connections accept an actor URN.",
      400,
    );
    const c = config(this.env, input.token.provider, actorUrn);
    requireValue(
      configured(c),
      "OAUTH_NOT_CONFIGURED",
      "Provider OAuth is unavailable.",
      503,
    );
    requireScopes(input.token.scopes, c.requiredScopes);
    requireValue(
      input.token.expiresAt > this.now() + 30000,
      "OAUTH_TOKEN_INVALID",
      "Provider token expires too soon.",
      409,
    );
    destinationLimit(this.env,this.store,input.alias,this.now());
    const expected = this.snapshot(input.alias);
    const identity = await this.api.identity(
      input.token.provider,
      {
        accessToken: input.token.accessToken,
        expiresAt: input.token.expiresAt,
        ...(input.token.provider === "x"
          ? { funding: "service_app" as const }
          : {}),
      },
      actorUrn,
    );
    const encrypted = await seal(
      {
        accessToken: input.token.accessToken,
        expiresAt: input.token.expiresAt,
        ...(input.token.provider === "x"
          ? { funding: "service_app" as const }
          : {}),
      },
      credentialRoots(this.env),
      actor.workspace + ":" + input.alias,
      this.env.ENCRYPTION_KEY_VERSION,
    );
    const meta = await this.metadata(input.alias, input.token, actorUrn);
    const old = this.account(input.alias);
    const account: Account = {
      alias: input.alias,
      provider: input.token.provider,
      identity,
      version: (old?.version || 0) + 1,
      secret: encrypted,
      active: true,
      verifiedAt: this.now(),
      capabilities: booleanCapabilities(
        input.token.provider,
        meta.capabilities,
      ),
    };
    requireValue(
      this.commitCurrent(input.alias, expected, () => {
        requireValue(
          input.token.expiresAt > this.now() + 30000,
          "OAUTH_TOKEN_INVALID",
          "Provider token expires too soon.",
          409,
        );
        destinationLimit(this.env,this.store,input.alias,this.now());
        checkAttempt();
        this.store.delete(attemptKey);
        this.store.put("account:" + input.alias, account);
        this.store.put("oauth:" + input.alias, meta);
      }),
      "OAUTH_CONNECTION_CHANGED",
      "Connection changed during verification. Review the current connection and reconnect if needed.",
      409,
    );
    return { account: publicAccount(account), oauth: this.publicMeta(meta) };
  }
  private publicMeta(meta: OAuthMeta) {
    const { secret, ...result } = meta;
    return {
      ...result,
      needsReauthorization:
        result.strategy === "reauthorize" &&
        (result.status === "reauthorization_required" ||
          result.accessExpiresAt - this.now() <= 7 * 86400000),
    };
  }
  status() {
    return this.store
      .list<OAuthMeta>("oauth:")
      .sort((a, b) => a.alias.localeCompare(b.alias))
      .map((meta) => this.publicMeta(meta));
  }
  nextWake() {
    const times = this.store
      .list<OAuthMeta>("oauth:")
      .filter((meta) => this.account(meta.alias)?.active)
      .flatMap((meta) =>
        meta.strategy === "reauthorize"
          ? [meta.nextRefreshAt || meta.accessExpiresAt]
          : meta.nextRefreshAt
            ? [meta.nextRefreshAt]
            : [],
      );
    return times.length ? Math.min(...times) : undefined;
  }
  private deactivate(
    account: Account,
    meta: OAuthMeta,
    status: OAuthMeta["status"],
    reason: string,
    expected?: string,
  ) {
    if (expected !== undefined && this.snapshot(meta.alias) !== expected)
      return;
    account.active = false;
    account.version++;
    meta.status = status;
    meta.lastError = reason;
    meta.nextRefreshAt = undefined;
    this.store.tx(() => {
      this.store.put("account:" + account.alias, account);
      this.store.put("oauth:" + meta.alias, meta);
    });
  }
  async refreshDue(limit = 10) {
    const now = this.now();
    const due = this.store
      .list<OAuthMeta>("oauth:")
      .filter((meta) => this.account(meta.alias)?.active)
      .filter((meta) => (meta.nextRefreshAt || Infinity) <= now)
      .sort(
        (a, b) =>
          (a.nextRefreshAt || a.accessExpiresAt) -
          (b.nextRefreshAt || b.accessExpiresAt),
      )
      .slice(0, limit);
    for (const meta of due) {
      const account = this.account(meta.alias);
      if (
        !account?.active ||
        JSON.stringify(this.store.get("oauth:" + meta.alias)) !==
          JSON.stringify(meta)
      )
        continue;
      if (meta.strategy === "reauthorize") {
        if (meta.accessExpiresAt <= now + 30000) {
          this.deactivate(
            account,
            meta,
            "expired",
            "OAUTH_REAUTHORIZE_REQUIRED",
          );
        } else {
          meta.status = "reauthorization_required";
          meta.lastError = "OAUTH_REAUTHORIZE_REQUIRED";
          meta.nextRefreshAt = meta.accessExpiresAt;
          this.store.put("oauth:" + meta.alias, meta);
        }
        continue;
      }
      meta.nextRefreshAt = now + 60000;
      this.store.put("oauth:" + meta.alias, meta);
      const expected = this.snapshot(meta.alias);
      // Capture the attempt at effect-time, before invoking the provider.
      // Failure, identity drift and crashes never receive a success event.
      const refreshReceipt = `${meta.provider}:${meta.alias}:${now}`;
      let telemetryWorkspace: string | undefined;
      try {
        telemetryWorkspace = this.workspace();
      } catch {
        // Telemetry cannot affect a provider refresh.
      }
      if (telemetryWorkspace)
        await recordAdvancedSloEvent(
          this.env,
          telemetryWorkspace,
          "oauth_refresh_attempt",
          {
            dedupeKey: refreshReceipt,
            evidenceOrigin: "oauth_attempt",
            evidenceOutcome: "attempted",
          },
          now,
        );
      try {
        const current = await this.accountCredential(account);
        const refreshSecret = await this.metaSecret(meta);
        if (this.snapshot(meta.alias) !== expected) continue;
        const api = this.refreshApi?.(account) ?? this.api;
        const fresh = await refreshToken(
          this.env,
          meta,
          current,
          refreshSecret,
          now,
          this.http,
        );
        if (this.snapshot(meta.alias) !== expected) continue;
        const identity = await api.identity(
          meta.provider,
          {
            accessToken: fresh.accessToken,
            expiresAt: fresh.expiresAt,
            ...(meta.provider === "x"
              ? { funding: "service_app" as const }
              : {}),
          },
          meta.actorUrn,
        );
        if (identity.id !== account.identity.id) {
          this.deactivate(
            account,
            meta,
            "identity_drift",
            "ACCOUNT_DRIFT",
            expected,
          );
          continue;
        }
        const updatedMeta = await this.metadata(
          meta.alias,
          fresh,
          meta.actorUrn,
        );
        updatedMeta.lastRefreshAt = now;
        const updatedCapabilities = booleanCapabilities(
          meta.provider,
          updatedMeta.capabilities,
        );
        const capabilityChanged =
          account.capabilities?.readback !== updatedCapabilities.readback ||
          account.capabilities?.refresh !== updatedCapabilities.refresh ||
          account.capabilities?.oauth !== updatedCapabilities.oauth ||
          account.capabilities?.metrics !== updatedCapabilities.metrics;
        account.secret = await seal(
          {
            accessToken: fresh.accessToken,
            expiresAt: fresh.expiresAt,
            ...(meta.provider === "x"
              ? { funding: "service_app" as const }
              : {}),
          },
          credentialRoots(this.env),
          this.workspace() + ":" + account.alias,
          this.env.ENCRYPTION_KEY_VERSION,
        );
        account.verifiedAt = now;
        account.capabilities = updatedCapabilities;
        if (capabilityChanged) account.version++;
        const committed = this.commitCurrent(meta.alias, expected, () => {
          this.store.put("account:" + account.alias, account);
          this.store.put("oauth:" + meta.alias, updatedMeta);
        });
        if (committed && telemetryWorkspace)
          await recordAdvancedSloEvent(
            this.env,
            telemetryWorkspace,
            "oauth_refresh_success",
            {
              dedupeKey: refreshReceipt,
              evidenceOrigin: "oauth_success",
              evidenceOutcome: "succeeded",
            },
            now,
          );
      } catch (error) {
        if (this.snapshot(meta.alias) !== expected) continue;
        meta.status = "refresh_failed";
        meta.lastError =
          error instanceof Fault ? error.code : "OAUTH_REFRESH_FAILED";
        if (meta.accessExpiresAt <= now + 90000) {
          this.deactivate(account, meta, "expired", meta.lastError);
          continue;
        }
        meta.nextRefreshAt = Math.min(
          now + 15 * 60000,
          Math.max(now + 60000, meta.accessExpiresAt - 30000),
        );
        this.store.put("oauth:" + meta.alias, meta);
      }
    }
    return this.status();
  }
  async afterDisconnect(alias: string) {
    const account = this.account(alias);
    if (!account || account.active) return;
    const expected = this.snapshot(alias);
    const meta = this.store.get<OAuthMeta>("oauth:" + alias);
    if (meta?.provider === "x") {
      try {
        const c = config(this.env, "x");
        const credential = await this.accountCredential(account);
        if (
          this.snapshot(alias) === expected &&
          configured(c) &&
          credential.accessToken &&
          credential.accessToken !== "disconnected"
        ) {
          const body = new URLSearchParams({
            token: credential.accessToken,
            client_id: c.clientId,
          });
          await providerJson(
            "https://api.x.com/2/oauth2/revoke",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Authorization: `Basic ${base64Utf8(`${c.clientId}:${c.clientSecret}`)}`,
              },
              body,
            },
            this.http,
          );
        }
      } catch {
        // Local revocation is authoritative for PostSteward. Provider-side
        // revocation is best-effort and never keeps a disconnected token locally.
      }
    }
    account.secret = await seal(
      { accessToken: "disconnected", expiresAt: 0 },
      credentialRoots(this.env),
      this.workspace() + ":" + alias,
      this.env.ENCRYPTION_KEY_VERSION,
    );
    this.commitCurrent(alias, expected, () => {
      this.store.put("account:" + alias, account);
      this.store.delete("oauth:" + alias);
    });
  }
}

export async function startProviderOAuth(
  request: Request,
  env: Env,
  auth: BrowserAuth,
  provider: OAuthProvider,
  reserve: (alias: string, hash: string, expires: number) => Promise<void>,
) {
  requireValue(
    auth.browser && !auth.actor.grant && auth.actor.scopes.includes("admin"),
    "OWNER_CONNECTION_REQUIRED",
    "Start provider OAuth from the signed-in owner browser.",
    403,
  );
  const rawInput = (await request.clone().json()) as {
    alias?: unknown;
    returnPath?: unknown;
    actorUrn?: unknown;
  };
  const actorUrn =
    provider === "linkedin" ? linkedinActor(rawInput.actorUrn) : undefined;
  requireValue(
    provider === "linkedin" || rawInput.actorUrn === undefined,
    "LINKEDIN_ACTOR_INVALID",
    "Only LinkedIn connections accept an actor URN.",
    400,
  );
  const c = config(env, provider, actorUrn);
  requireValue(
    configured(c),
    "OAUTH_NOT_CONFIGURED",
    "This provider connection is not configured yet.",
    503,
  );
  const input = rawInput;
  const destination = returnPath(input.returnPath);
  requireValue(
    typeof input.alias === "string" && aliasPattern.test(input.alias),
    "INVALID_CONNECTION",
    "Choose a short account alias using letters, numbers, underscore or hyphen.",
    400,
  );
  const session = cookie(request, "__Host-session");
  requireValue(
    session && session.length <= 512,
    "OWNER_SESSION_REQUIRED",
    "Owner session is required.",
    401,
  );
  const state = `${uid()}.${randomSecret(24)}`;
  const verifier = provider === "x" ? randomSecret(48) : undefined;
  const stateHash = await digest(state);
  const expires = Date.now() + 600000;
  const inserted = await env.IDENTITY.prepare(
    "INSERT INTO provider_oauth_states(state_hash,session_hash,workspace,actor,provider,alias,verifier,actor_urn,return_path,expires_at,created_at) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM provider_oauth_states) < 10000",
  )
    .bind(
      stateHash,
      await digest(session),
      auth.actor.workspace,
      auth.actor.id,
      provider,
      input.alias,
      verifier || null,
      actorUrn || null,
      destination,
      expires,
      Date.now(),
    )
    .run();
  requireValue(
    inserted.meta.changes === 1,
    "OAUTH_CAPACITY",
    "Provider sign-in is temporarily at capacity.",
    503,
  );
  await reserve(input.alias, stateHash, expires);
  const url = new URL(c.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: c.clientId,
    redirect_uri: c.callback,
    scope: provider === "threads" ? c.scopes.join(",") : c.scopes.join(" "),
    state,
  };
  if (verifier) {
    params.code_challenge = await challenge(verifier);
    params.code_challenge_method = "S256";
  }
  url.search = new URLSearchParams(params).toString();
  return json(
    {
      provider,
      alias: input.alias,
      authorizationUrl: url.href,
      callback: c.callback,
      scopes: c.scopes,
      requiredScopes: c.requiredScopes,
      optionalScopes: c.optionalScopes,
      ...(actorUrn ? { actorUrn } : {}),
      capabilities: providerApplicationCapabilities(provider, true, {
        linkedinMemberReadbackApproved:
          c.optionalScopes.includes("r_member_social"),
        linkedinOrganizationActor: Boolean(actorUrn),
      }),
      returnPath: destination,
    },
    200,
    { "Set-Cookie": stateCookie(state, 600) },
  );
}

export async function completeProviderOAuth(
  request: Request,
  env: Env,
  auth: BrowserAuth,
  provider: OAuthProvider,
): Promise<{
  alias: string;
  returnPath: OAuthReturnPath;
  actorUrn?: string;
  attempt?: string;
  token?: OAuthTokenSet;
  response?: Response;
}> {
  requireValue(
    auth.browser && !auth.actor.grant,
    "OWNER_CONNECTION_REQUIRED",
    "Complete provider OAuth in the same signed-in browser.",
    403,
  );
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  requireValue(
    state && cookie(request, stateCookieName) === state,
    "OAUTH_STATE_INVALID",
    "Provider connection state is invalid or belongs to another browser.",
    400,
  );
  const session = cookie(request, "__Host-session");
  requireValue(
    session,
    "OWNER_SESSION_REQUIRED",
    "Owner session expired during provider connection.",
    401,
  );
  const stateHash = await digest(state);
  const sessionHash = await digest(session);
  const row = await env.IDENTITY.prepare(
    "DELETE FROM provider_oauth_states WHERE state_hash=? AND expires_at>? AND provider=? AND workspace=? AND actor=? AND session_hash=? AND NOT EXISTS (SELECT 1 FROM workspace_deletions d WHERE d.workspace=provider_oauth_states.workspace) AND NOT EXISTS (SELECT 1 FROM workspace_controls c WHERE c.workspace=provider_oauth_states.workspace AND c.publishing_quarantined=1) AND NOT EXISTS (SELECT 1 FROM workspace_recovery_plans p WHERE p.workspace=provider_oauth_states.workspace AND p.state IN ('prepared','armed')) RETURNING *",
  )
    .bind(
      stateHash,
      Date.now(),
      provider,
      auth.actor.workspace,
      auth.actor.id,
      sessionHash,
    )
    .first<OAuthStateRow>();
  requireValue(
    row,
    "OAUTH_STATE_EXPIRED",
    "Restart the provider connection.",
    400,
  );
  requireValue(
    row.provider === provider &&
      row.workspace === auth.actor.workspace &&
      row.actor === auth.actor.id &&
      row.session_hash === (await digest(session)) &&
      aliasPattern.test(row.alias),
    "OAUTH_STATE_INVALID",
    "Provider connection state no longer matches this owner session.",
    403,
  );
  const destination = returnPath(row.return_path);
  if (url.searchParams.has("error"))
    return {
      alias: row.alias,
      returnPath: destination,
      response: providerRedirect(destination, "connection=denied"),
    };
  const code = url.searchParams.get("code");
  requireValue(
    code && code.length <= 4096,
    "OAUTH_CODE_MISSING",
    "Provider returned no authorization code.",
    400,
  );
  const actorUrn =
    provider === "linkedin" ? linkedinActor(row.actor_urn) : undefined;
  return {
    alias: row.alias,
    returnPath: destination,
    ...(actorUrn ? { actorUrn } : {}),
    attempt: stateHash,
    token: await exchangeCode(
      env,
      provider,
      auth.actor.workspace,
      code,
      row.verifier,
      Date.now(),
      fetch,
      actorUrn,
    ),
  };
}

export function providerOAuthSuccess(
  provider: OAuthProvider,
  destination: OAuthReturnPath = "/pilot",
) {
  return providerRedirect(returnPath(destination), `connected=${provider}`);
}
