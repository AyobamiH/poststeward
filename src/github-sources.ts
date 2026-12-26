import * as oauth from "oauth4webapi";
import { digest, Fault, json, requireValue } from "./common.ts";
import { credentialRoots, seal, unseal } from "./crypto.ts";
import type { OwnerAuthority } from "./owner-proof.ts";
import type { Env, Profile } from "./types.ts";
import type { Evidence, Selection } from "./preparation-contracts.ts";

const API_VERSION = "2026-03-10";
const STATE_COOKIE = "__Host-github-source";
const STATE_TTL = 10 * 60 * 1000;
const MAX_PENDING_STATES = 5;
const MAX_LINKED_REPOSITORIES = 50;
const REQUEST_TIMEOUT = 10_000;
const REFRESH_SKEW = 5 * 60 * 1000;
const REFRESH_LEASE_TTL = 30_000;
const USER_INSTALLATION_PAGES = 10;

type Send = typeof fetch;

// Keep untrusted GitHub bodies, request paths and credentials out of durable
// errors. Only a confirmed throttle carries a retry floor for this source.
async function sourceFailure(
  response: Response,
  resource: string,
  linked: boolean,
  now: number,
): Promise<never> {
  const { status, headers } = response;
  const mode = linked ? "linked" : "anonymous";
  const prefix = `GitHub ${mode} ${resource} read returned HTTP ${status}.`;
  const unavailable = "PREPARATION_SOURCE_UNAVAILABLE";
  if (status === 403 || status === 429) {
    const exhausted = headers.get("x-ratelimit-remaining") === "0";
    const delay = headers.get("retry-after") ?? "";
    const reset = headers.get("x-ratelimit-reset") ?? "";
    let limited = status === 429 || exhausted || /^\d+$/.test(delay);
    if (!limited) {
      try {
        const data = await boundedJson(response, 16384);
        limited =
          typeof data?.message === "string" &&
          /secondary rate limit|API rate limit exceeded/i.test(data.message);
      } catch {
        // A non-JSON refusal or oversized body is not proof of throttling.
      }
    }
    if (limited) {
      const retryAt = Math.max(
        now + 60000,
        /^\d{1,10}$/.test(delay) ? now + Number(delay) * 1000 : 0,
        exhausted && /^\d{1,10}$/.test(reset) ? Number(reset) * 1000 : 0,
      );
      throw new Fault(
        unavailable,
        `${prefix} Rate limited. Retry no earlier than ${new Date(retryAt).toISOString()}.`,
        429,
        { retryAt },
      );
    }
    const action = linked
      ? "Check the selected repository and GitHub App permissions."
      : "Check public access or link this repository in the workspace.";
    throw new Fault(unavailable, `${prefix} ${action}`, 502);
  }
  throw new Fault(unavailable, prefix, 502);
}

/** Explicit owner-selected release snapshot. No arbitrary hosts, draft discovery,
 * secret files or unbounded repository traversal. Private data needs separate
 * owner disclosure consent and the existing workspace-linked GitHub authority.
 */
export async function readPreparationEvidence(
  selection: Selection,
  env: Env,
  workspace: string,
  send: Send = fetch,
  now = Date.now(),
) {
  const link = await linkedRepository(env, workspace, selection.repository);
  const checkVisibility = (isPrivate: boolean) =>
    requireValue(
      !isPrivate || selection.allowPrivate,
      "PRIVATE_SOURCE_REVIEW_REQUIRED",
      "Approve disclosure of this selected private source to the configured producer first.",
      403,
    );
  let token: string | undefined;
  if (link) {
    checkVisibility(!!link.private);
    const credential = await activeCredential(env, link, send, now);
    const current = await verifyLinkedRepositoryStillAccessible(
      env,
      link,
      credential,
      send,
      now,
    );
    // Access to a newly private repository does not authorise disclosure.
    checkVisibility(current.private);
    token = credential.accessToken;
  }
  const base = `https://api.github.com/repos/${selection.repository.split("/").map(encodeURIComponent).join("/")}`;
  const get = async (suffix: string) => {
    const response = await apiGet(new URL(base + suffix), token, send);
    if (!response.ok) {
      const resource = suffix.startsWith("/contents/")
        ? "document"
        : suffix.startsWith("/commits/")
          ? "commit"
          : suffix.startsWith("/compare/")
            ? "comparison"
            : "release";
      return sourceFailure(response, resource, !!link, Date.now());
    }
    return boundedJson(response, 512000);
  };
  const repositoryOnly = selection.sourceKind === "repository";
  requireValue(
    !repositoryOnly ||
      (!selection.previousTag && selection.documentationPaths.length > 0),
    "PREPARATION_DOCUMENT_SELECTION_REQUIRED",
    "Select one to three documentation paths for a repository snapshot; release comparisons do not apply.",
    422,
  );
  let release: any;
  if (!repositoryOnly) {
    release = await get(
      `/releases/tags/${encodeURIComponent(selection.releaseTag)}`,
    );
    requireValue(
      release.tag_name === selection.releaseTag &&
        typeof release.body === "string",
      "PREPARATION_RELEASE_INVALID",
      "The selected release has no valid release notes.",
      422,
    );
    requireValue(
      selection.allowUnreleased ||
        (!release.draft &&
          release.published_at &&
          Date.parse(release.published_at) <= now),
      "UNRELEASED_SOURCE_REVIEW_REQUIRED",
      "Unreleased source details need explicit owner disclosure approval.",
      403,
    );
  }
  const commit = await get(
    `/commits/${encodeURIComponent(selection.releaseTag)}`,
  );
  requireValue(
    /^[a-f0-9]{40}$/.test(commit.sha),
    "PREPARATION_COMMIT_INVALID",
    "The release could not be pinned to an exact commit.",
    422,
  );
  const evidence: Evidence[] = [];
  const gaps: string[] = [];
  let remaining = 24000;
  const unsafe =
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,})\b|Bearer\s+[A-Za-z0-9._-]{16,}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/;
  const add = (
    id: string,
    kind: Evidence["kind"],
    text: string,
    url: string,
    limit = 12000,
  ) => {
    if (unsafe.test(text)) {
      gaps.push(
        `${id}: credential/personal-data pattern excluded; review the original privately.`,
      );
      return;
    }
    const clipped = text.slice(0, Math.min(remaining, limit, 12000));
    if (clipped.length < text.length)
      gaps.push(`${id}: truncated; omitted text is not evidence.`);
    if (clipped.trim()) {
      evidence.push({ id, kind, text: clipped, url });
      remaining -= clipped.length;
    }
  };
  const origin = `https://github.com/${selection.repository}`;
  const sensitivePath =
    /(?:^|\/)(?:\.[^/]+|[^/]*(?:secret|credential|token|customer|private)[^/]*)/i;
  if (!repositoryOnly) {
    add(
      "release",
      "release",
      release.body,
      `${origin}/releases/tag/${encodeURIComponent(selection.releaseTag)}`,
    );
    add(
      "commit",
      "commit",
      String(commit.commit?.message || ""),
      `${origin}/commit/${commit.sha}`,
    );
    let files = Array.isArray(commit.files) ? commit.files : [];
    if (selection.previousTag) {
      const comparison = await get(
        `/compare/${encodeURIComponent(selection.previousTag)}...${commit.sha}?per_page=30`,
      );
      requireValue(
        ["ahead", "identical"].includes(comparison.status),
        "PREPARATION_BASE_INVALID",
        "Choose a previous release that is an ancestor of this release. Diverged comparisons need separate review.",
        422,
      );
      const commits = Array.isArray(comparison.commits)
        ? comparison.commits
        : [];
      for (const [index, entry] of commits.slice(0, 12).entries()) {
        if (/^[a-f0-9]{40}$/.test(entry.sha))
          add(
            `commit-${index}`,
            "commit",
            String(entry.commit?.message || ""),
            `${origin}/commit/${entry.sha}`,
          );
      }
      if (comparison.total_commits > 12)
        gaps.push(
          "Only twelve commit messages are included from the release comparison; omitted commits need owner review.",
        );
      files = Array.isArray(comparison.files) ? comparison.files : [];
    } else
      gaps.push(
        "No previous release selected: patches cover the tag commit, not the complete release diff. Release notes and pinned documents can still support a campaign about their explicit facts; comparison claims need a selected baseline.",
      );
    for (const [index, file] of files.slice(0, 8).entries()) {
      if (
        typeof file.filename !== "string" ||
        sensitivePath.test(file.filename) ||
        typeof file.patch !== "string"
      ) {
        gaps.push(
          `diff-${index}: sensitive, binary or unavailable patch excluded.`,
        );
        continue;
      }
      add(
        `diff-${index}`,
        "diff",
        `File: ${file.filename}\n${file.patch}`,
        `${origin}/commit/${commit.sha}`,
      );
    }
    if (files.length > 8 || commit.stats?.total > 1000)
      gaps.push(
        "Large release: only the release notes, selected commit and bounded patches are included. Narrow the campaign or review omitted commits/files.",
      );
  }
  const documents: { id: string; text: string; url: string; limit: number }[] =
    [];
  for (const [index, path] of selection.documentationPaths.entries()) {
    requireValue(
      !sensitivePath.test(path),
      "SENSITIVE_DOCUMENT_PATH",
      "Secret/customer/hidden/private file paths cannot be selected for preparation.",
      403,
    );
    const doc = await get(
      `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit.sha}`,
    );
    requireValue(
      doc.type === "file" &&
        doc.encoding === "base64" &&
        typeof doc.content === "string",
      "PREPARATION_DOCUMENT_INVALID",
      "Selected documentation is not a bounded plain text file.",
      422,
    );
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(atob(doc.content.replace(/\s/g, "")), (c) =>
          c.charCodeAt(0),
        ),
      );
    } catch {
      throw new Fault(
        "PREPARATION_DOCUMENT_INVALID",
        "Selected documentation is not valid UTF-8 text.",
        422,
      );
    }
    documents.push({
      id: `doc-${index}`,
      text,
      url: `${origin}/blob/${commit.sha}/${path.split("/").map(encodeURIComponent).join("/")}`,
      limit: 12000,
    });
  }
  // Share bounded repository evidence across all usable paths. Allocate short
  // documents first, then emit in the original selection order for stable IDs.
  if (repositoryOnly) {
    const usable = documents
      .filter(({ text }) => text.trim() && !unsafe.test(text))
      .sort((a, b) => a.text.length - b.text.length);
    let budget = remaining;
    for (const [index, doc] of usable.entries()) {
      doc.limit = Math.min(
        doc.limit,
        doc.text.length,
        Math.floor(budget / (usable.length - index)),
      );
      budget -= doc.limit;
    }
  }
  for (const doc of documents)
    add(doc.id, "documentation", doc.text, doc.url, doc.limit);
  requireValue(
    repositoryOnly
      ? evidence.some((item) => item.kind === "documentation")
      : evidence.some((item) => item.id === "release"),
    "PREPARATION_EVIDENCE_INSUFFICIENT",
    "Selected source evidence was empty or excluded. Choose usable documentation or release notes with no sensitive data.",
    422,
  );
  return {
    sha: commit.sha as string,
    evidence,
    gaps,
    fetchedAt: now,
    coverage: repositoryOnly
      ? "Selected project documentation pinned to one repository commit. This is documented capability evidence, not proof of release, deployment, adoption or outcomes."
      : "Selected release notes, a pinned tag commit, up to twelve comparison commit messages, eight patches and three selected documentation files. Omitted data is not evidence.",
  };
}

type GitHubCredential = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt: number;
};

type GitHubRepository = {
  id: number;
  fullName: string;
  private: boolean;
};

type InstallationRow = {
  workspace: string;
  installation_id: number;
  account_id: number;
  account_login: string;
  account_type: string;
  user_id: number;
  user_login: string;
  repository_selection: "all" | "selected";
  status: "linked" | "stale";
  last_error?: string | null;
  credential: string;
  credential_revision: number;
  refresh_lease: string | null;
  refresh_lease_until: number | null;
  token_expires_at: number;
  refresh_expires_at: number;
  linked_at: number;
  last_verified_at: number;
  updated_at: number;
};

type RepositoryLink = {
  workspace: string;
  repository_id: number;
  installation_id: number;
  full_name: string;
  private: number;
  linked_at: number;
  verified_at: number;
};

function appConfig(env: Env) {
  const clientId = (env.GITHUB_APP_CLIENT_ID || "").trim();
  const clientSecret = (env.GITHUB_APP_CLIENT_SECRET || "").trim();
  const slug = (env.GITHUB_APP_SLUG || "").trim();
  const any = Boolean(clientId || clientSecret || slug);
  const available = Boolean(clientId && clientSecret && slug);
  if (any) {
    requireValue(
      available &&
        clientId.length <= 200 &&
        !/[\s\x00-\x1f]/.test(clientId) &&
        clientSecret.length >= 8 &&
        clientSecret.length <= 4096 &&
        /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(slug),
      "GITHUB_APP_MISCONFIGURED",
      "GitHub source access is partially or incorrectly configured.",
      503,
    );
  }
  return { available, clientId, clientSecret, slug };
}

export function githubSourceConfiguration(env: Env) {
  const config = appConfig(env);
  return {
    available: config.available,
    ownerOnly: true,
    repositorySelection: "selected_only",
    maxRepositories: MAX_LINKED_REPOSITORIES,
    setupPath: "/sources/github/setup",
    callbackPath: "/sources/github/callback",
  };
}

function requireApp(env: Env) {
  const config = appConfig(env);
  requireValue(
    config.available,
    "GITHUB_APP_UNCONFIGURED",
    "Private GitHub source access is not configured for this deployment.",
    503,
  );
  return config;
}

function requestCookie(request: Request, name: string) {
  return request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))
    ?.slice(name.length + 1);
}

function stateCookie(value: string, maxAge: number) {
  return `${STATE_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function githubHeaders(token?: string) {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "poststeward",
    "X-GitHub-Api-Version": API_VERSION,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function boundedJson(response: Response, maxBytes: number) {
  requireValue(
    response.body,
    "GITHUB_RESPONSE_INVALID",
    "GitHub returned an empty response.",
    502,
  );
  const declared = Number(response.headers.get("content-length") || 0);
  requireValue(
    !declared || declared <= maxBytes,
    "GITHUB_RESPONSE_TOO_LARGE",
    "GitHub returned an unexpectedly large response.",
    502,
  );
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireValue(
        size <= maxBytes,
        "GITHUB_RESPONSE_TOO_LARGE",
        "GitHub returned an unexpectedly large response.",
        502,
      );
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as any;
  } catch {
    throw new Fault(
      "GITHUB_RESPONSE_INVALID",
      "GitHub returned an invalid response.",
      502,
    );
  }
}

async function apiGet(url: URL, token: string | undefined, send: Send) {
  requireValue(
    url.protocol === "https:" && url.hostname === "api.github.com",
    "GITHUB_HOST_INVALID",
    "GitHub API host is invalid.",
    500,
  );
  const response = await send(url, {
    method: "GET",
    headers: githubHeaders(token),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  }).catch(() => {
    throw new Fault(
      "SOURCE_UNAVAILABLE",
      "GitHub source request did not complete.",
      502,
    );
  });
  return response;
}

function installationId(value: string | null) {
  requireValue(
    value && /^\d{1,16}$/.test(value),
    "GITHUB_INSTALLATION_INVALID",
    "GitHub did not return a valid installation identifier.",
    400,
  );
  const id = Number(value);
  requireValue(
    Number.isSafeInteger(id) && id > 0,
    "GITHUB_INSTALLATION_INVALID",
    "GitHub did not return a valid installation identifier.",
    400,
  );
  return id;
}

function credentialFromTokenResponse(data: any, now: number): GitHubCredential {
  requireValue(
    typeof data?.access_token === "string" &&
      data.access_token.length >= 20 &&
      data.access_token.length <= 4096 &&
      typeof data?.refresh_token === "string" &&
      data.refresh_token.length >= 20 &&
      data.refresh_token.length <= 4096 &&
      Number.isInteger(data?.expires_in) &&
      data.expires_in >= 300 &&
      data.expires_in <= 86_400 &&
      Number.isInteger(data?.refresh_token_expires_in) &&
      data.refresh_token_expires_in > data.expires_in &&
      data.refresh_token_expires_in <= 400 * 24 * 60 * 60,
    "GITHUB_TOKEN_INVALID",
    "GitHub did not return an expiring, refreshable user credential.",
    502,
  );
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: now + data.expires_in * 1000,
    refreshExpiresAt: now + data.refresh_token_expires_in * 1000,
  };
}

async function exchangeCode(
  env: Env,
  code: string,
  verifier: string,
  send: Send,
  now: number,
) {
  const config = requireApp(env);
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    redirect_uri: env.PUBLIC_ORIGIN + "/sources/github/callback",
    code_verifier: verifier,
  });
  const response = await send("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "poststeward",
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  }).catch(() => {
    throw new Fault(
      "GITHUB_AUTH_UNAVAILABLE",
      "GitHub authorization did not complete.",
      502,
    );
  });
  requireValue(
    response.ok,
    "GITHUB_AUTH_FAILED",
    `GitHub authorization returned HTTP ${response.status}.`,
    502,
  );
  const data = await boundedJson(response, 64 * 1024);
  requireValue(
    !data?.error,
    "GITHUB_AUTH_FAILED",
    "GitHub authorization was rejected. Restart repository connection.",
    409,
  );
  return credentialFromTokenResponse(data, now);
}

async function refreshToken(
  env: Env,
  refreshToken: string,
  send: Send,
  now: number,
) {
  const config = requireApp(env);
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const response = await send("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "poststeward",
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  }).catch(() => {
    throw new Fault(
      "SOURCE_UNAVAILABLE",
      "GitHub credential refresh did not complete.",
      502,
    );
  });
  if (response.status >= 500)
    throw new Fault(
      "SOURCE_UNAVAILABLE",
      "GitHub credential refresh is temporarily unavailable.",
      502,
    );
  requireValue(
    response.ok,
    "GITHUB_REAUTH_REQUIRED",
    "GitHub repository authorization expired or was revoked. Reconnect GitHub.",
    409,
  );
  const data = await boundedJson(response, 64 * 1024);
  requireValue(
    !data?.error,
    "GITHUB_REAUTH_REQUIRED",
    "GitHub repository authorization expired or was revoked. Reconnect GitHub.",
    409,
  );
  return credentialFromTokenResponse(data, now);
}

async function markInstallationStale(
  env: Env,
  row: InstallationRow,
  code: string,
  now: number,
) {
  // A response using old authority must not poison a reconnect or a refresh.
  await env.IDENTITY.prepare(
    "UPDATE github_installations SET status='stale',last_error=?,updated_at=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND refresh_lease IS NULL AND status='linked'",
  )
    .bind(
      code.slice(0, 100),
      now,
      row.workspace,
      row.installation_id,
      row.credential_revision,
      row.credential,
    )
    .run();
}

async function readInstallation(
  env: Env,
  workspace: string,
  id: number,
): Promise<InstallationRow | undefined> {
  return (
    (await env.IDENTITY.prepare(
      "SELECT * FROM github_installations WHERE workspace=? AND installation_id=?",
    )
      .bind(workspace, id)
      .first<InstallationRow>()) || undefined
  );
}

async function refreshInProgress(env: Env, row: InstallationRow, now: number) {
  if (!row.refresh_lease) return;
  if ((row.refresh_lease_until || 0) <= now) {
    // Never reclaim an abandoned rotating token: GitHub may have consumed it.
    await env.IDENTITY.prepare(
      "UPDATE github_installations SET status='stale',last_error='GITHUB_REFRESH_UNCERTAIN',updated_at=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND refresh_lease=? AND refresh_lease_until<=? AND status='linked'",
    )
      .bind(
        now,
        row.workspace,
        row.installation_id,
        row.credential_revision,
        row.credential,
        row.refresh_lease,
        now,
      )
      .run();
    throw new Fault(
      "GITHUB_REAUTH_REQUIRED",
      "GitHub credential refresh was interrupted. Reconnect GitHub.",
      409,
    );
  }
  throw new Fault(
    "GITHUB_REFRESH_IN_PROGRESS",
    "GitHub credentials are being refreshed. Retry this source check shortly.",
    503,
  );
}

async function activeCredential(
  env: Env,
  row: InstallationRow,
  send: Send,
  now: number,
): Promise<GitHubCredential> {
  requireValue(
    row.status === "linked",
    "GITHUB_REAUTH_REQUIRED",
    "GitHub repository authorization is stale. Reconnect GitHub.",
    409,
  );
  await refreshInProgress(env, row, now);
  const context = `${row.workspace}:github:${row.installation_id}`;
  const current = await unseal<GitHubCredential>(
    row.credential,
    credentialRoots(env),
    context,
  );
  if (current.expiresAt > now + REFRESH_SKEW) return current;
  if (current.refreshExpiresAt <= now + REFRESH_SKEW) {
    await markInstallationStale(env, row, "GITHUB_REAUTH_REQUIRED", now);
    throw new Fault(
      "GITHUB_REAUTH_REQUIRED",
      "GitHub repository authorization must be renewed.",
      409,
    );
  }

  const lease = crypto.randomUUID();
  const started = Date.now();
  const claimed = await env.IDENTITY.prepare(
    "UPDATE github_installations SET refresh_lease=?,refresh_lease_until=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND status='linked' AND refresh_lease IS NULL",
  )
    .bind(
      lease,
      now + REFRESH_LEASE_TTL,
      row.workspace,
      row.installation_id,
      row.credential_revision,
      row.credential,
    )
    .run();
  if (claimed.meta.changes !== 1) {
    const latest = await readInstallation(
      env,
      row.workspace,
      row.installation_id,
    );
    requireValue(
      latest?.status === "linked",
      "GITHUB_REAUTH_REQUIRED",
      "GitHub repository authorization changed. Reconnect GitHub.",
      409,
    );
    await refreshInProgress(env, latest, now);
    requireValue(
      latest.credential !== row.credential &&
        latest.token_expires_at > now + REFRESH_SKEW,
      "GITHUB_REFRESH_IN_PROGRESS",
      "GitHub credentials changed. Retry this source check shortly.",
      503,
    );
    Object.assign(row, latest);
    return unseal<GitHubCredential>(
      latest.credential,
      credentialRoots(env),
      context,
    );
  }

  // Only the lease holder may send this single-use refresh token.
  let refreshed: GitHubCredential;
  let encrypted: string;
  try {
    refreshed = await refreshToken(env, current.refreshToken, send, now);
    encrypted = await seal(
      refreshed,
      credentialRoots(env),
      context,
      env.ENCRYPTION_KEY_VERSION,
    );
  } catch (error) {
    // An HTTP error/timeout can occur after token consumption. Do not replay it.
    const code =
      error instanceof Fault && error.code === "GITHUB_REAUTH_REQUIRED"
        ? error.code
        : "GITHUB_REFRESH_UNCERTAIN";
    await env.IDENTITY.prepare(
      "UPDATE github_installations SET status='stale',last_error=?,updated_at=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND refresh_lease=? AND status='linked'",
    )
      .bind(
        code,
        now,
        row.workspace,
        row.installation_id,
        row.credential_revision,
        row.credential,
        lease,
      )
      .run();
    throw new Fault(
      "GITHUB_REAUTH_REQUIRED",
      "GitHub credential refresh could not be confirmed. Reconnect GitHub.",
      409,
    );
  }

  const completedAt = now + Math.max(0, Date.now() - started);
  const updated = await env.IDENTITY.prepare(
    "UPDATE github_installations SET credential=?,credential_revision=credential_revision+1,token_expires_at=?,refresh_expires_at=?,refresh_lease=NULL,refresh_lease_until=NULL,last_error=NULL,updated_at=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND refresh_lease=? AND refresh_lease_until>? AND status='linked'",
  )
    .bind(
      encrypted,
      refreshed.expiresAt,
      refreshed.refreshExpiresAt,
      completedAt,
      row.workspace,
      row.installation_id,
      row.credential_revision,
      row.credential,
      lease,
      completedAt,
    )
    .run();
  requireValue(
    updated.meta.changes === 1,
    "GITHUB_REAUTH_REQUIRED",
    "GitHub repository authorization changed during refresh. Retry or reconnect GitHub.",
    409,
  );
  Object.assign(row, {
    credential: encrypted,
    credential_revision: row.credential_revision + 1,
    token_expires_at: refreshed.expiresAt,
    refresh_expires_at: refreshed.refreshExpiresAt,
    refresh_lease: null,
    refresh_lease_until: null,
  });
  return refreshed;
}

async function accessibleInstallation(
  token: string,
  candidate: number,
  expectedSlug: string,
  send: Send,
) {
  for (let page = 1; page <= USER_INSTALLATION_PAGES; page++) {
    const url = new URL("https://api.github.com/user/installations");
    url.search = new URLSearchParams({
      per_page: "100",
      page: String(page),
    }).toString();
    const response = await apiGet(url, token, send);
    if (response.status === 401)
      throw new Fault(
        "GITHUB_REAUTH_REQUIRED",
        "GitHub repository authorization expired or was revoked. Reconnect GitHub.",
        409,
      );
    if (response.status === 403)
      throw new Fault(
        "GITHUB_ACCESS_REVOKED",
        "The signed-in GitHub user can no longer inspect this installation.",
        409,
      );
    requireValue(
      response.ok,
      "GITHUB_INSTALLATION_VERIFY_FAILED",
      `GitHub installation verification returned HTTP ${response.status}.`,
      502,
    );
    const data = await boundedJson(response, 1024 * 1024);
    const installations = Array.isArray(data?.installations)
      ? data.installations
      : [];
    const found = installations.find(
      (installation: any) => installation?.id === candidate,
    );
    if (found) {
      requireValue(
        found.app_slug === expectedSlug && found.suspended_at == null,
        "GITHUB_INSTALLATION_INVALID",
        "The selected GitHub App installation is not active for this application.",
        409,
      );
      requireValue(
        found.repository_selection === "selected",
        "GITHUB_REPOSITORY_SCOPE_TOO_BROAD",
        "Reconnect the GitHub App with only selected repositories.",
        409,
      );
      const permissions = found.permissions || {};
      const activePermissions = Object.entries(permissions).filter(
        ([, level]) => level && level !== "none",
      );
      requireValue(
        permissions.contents === "read" &&
          activePermissions.every(
            ([name, level]) =>
              ["contents", "metadata"].includes(name) && level === "read",
          ),
        "GITHUB_APP_PERMISSION_TOO_BROAD",
        "The GitHub App must have read-only Contents access and no write permissions.",
        409,
      );
      return found;
    }
    if (installations.length < 100) break;
  }
  throw new Fault(
    "GITHUB_INSTALLATION_NOT_AUTHORISED",
    "The signed-in GitHub user cannot access that installation.",
    403,
  );
}

async function accessibleRepositories(
  token: string,
  id: number,
  send: Send,
): Promise<GitHubRepository[]> {
  const url = new URL(
    `https://api.github.com/user/installations/${id}/repositories`,
  );
  url.search = new URLSearchParams({ per_page: "100", page: "1" }).toString();
  const response = await apiGet(url, token, send);
  if (response.status === 401)
    throw new Fault(
      "GITHUB_REAUTH_REQUIRED",
      "GitHub repository authorization expired or was revoked. Reconnect GitHub.",
      409,
    );
  if (response.status === 403)
    throw new Fault(
      "GITHUB_ACCESS_REVOKED",
      "GitHub repository access is no longer authorised. Reconnect GitHub.",
      409,
    );
  requireValue(
    response.ok,
    "GITHUB_REPOSITORY_VERIFY_FAILED",
    `GitHub repository verification returned HTTP ${response.status}.`,
    502,
  );
  const data = await boundedJson(response, 2 * 1024 * 1024);
  const repositories = Array.isArray(data?.repositories)
    ? data.repositories
    : [];
  requireValue(
    Number.isInteger(data?.total_count) &&
      data.total_count > 0 &&
      data.total_count <= MAX_LINKED_REPOSITORIES &&
      repositories.length === data.total_count,
    "GITHUB_REPOSITORY_SCOPE_TOO_BROAD",
    `Select between 1 and ${MAX_LINKED_REPOSITORIES} repositories for PostSteward.`,
    409,
  );
  const seen = new Set<number>();
  return repositories.map((repository: any): GitHubRepository => {
    requireValue(
      Number.isSafeInteger(repository?.id) &&
        repository.id > 0 &&
        typeof repository?.full_name === "string" &&
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.full_name) &&
        typeof repository?.private === "boolean" &&
        !seen.has(repository.id),
      "GITHUB_REPOSITORY_INVALID",
      "GitHub returned invalid repository metadata.",
      502,
    );
    seen.add(repository.id);
    return {
      id: repository.id as number,
      fullName: repository.full_name as string,
      private: repository.private as boolean,
    };
  });
}

async function githubUser(token: string, send: Send) {
  const response = await apiGet(
    new URL("https://api.github.com/user"),
    token,
    send,
  );
  requireValue(
    response.ok,
    "GITHUB_USER_VERIFY_FAILED",
    `GitHub user verification returned HTTP ${response.status}.`,
    502,
  );
  const data = await boundedJson(response, 256 * 1024);
  requireValue(
    Number.isSafeInteger(data?.id) &&
      data.id > 0 &&
      typeof data?.login === "string" &&
      data.login.length > 0 &&
      data.login.length <= 100,
    "GITHUB_USER_INVALID",
    "GitHub returned invalid user identity metadata.",
    502,
  );
  return { id: data.id as number, login: data.login as string };
}

async function githubAuthorization(env: Env, state: string, verifier: string) {
  const authorizationUrl = new URL("https://github.com/login/oauth/authorize");
  authorizationUrl.search = new URLSearchParams({
    client_id: requireApp(env).clientId,
    redirect_uri: env.PUBLIC_ORIGIN + "/sources/github/callback",
    state,
    code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  return authorizationUrl;
}

export async function startGitHubSourceLink(
  env: Env,
  owner: OwnerAuthority,
  now = Date.now(),
  existingInstallation?: number,
) {
  const config = requireApp(env);
  if (existingInstallation !== undefined) {
    const linked = await env.IDENTITY.prepare(
      "SELECT 1 FROM github_installations WHERE workspace=? AND installation_id=? AND repository_selection='selected'",
    ).bind(owner.proof.workspace, existingInstallation).first();
    requireValue(linked, "GITHUB_INSTALLATION_NOT_LINKED", "Select an installation linked to this workspace.", 404);
  }
  const state = oauth.generateRandomState();
  const verifier = oauth.generateRandomCodeVerifier();
  const stateHash = await digest(state);
  const expiresAt = now + STATE_TTL;
  await env.IDENTITY.prepare(
    "DELETE FROM github_install_states WHERE expires_at<=?",
  )
    .bind(now)
    .run();
  const inserted = await env.IDENTITY.prepare(
    "INSERT INTO github_install_states(state_hash,session_hash,workspace,actor,verifier,installation_id,expires_at,created_at) SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM github_install_states WHERE session_hash=? AND expires_at>?)<?",
  )
    .bind(
      stateHash,
      owner.sessionHash,
      owner.proof.workspace,
      owner.proof.subject,
      verifier,
      existingInstallation ?? null,
      expiresAt,
      now,
      owner.sessionHash,
      now,
      MAX_PENDING_STATES,
    )
    .run();
  requireValue(
    inserted.meta.changes === 1,
    "GITHUB_LINK_CAPACITY",
    "Too many GitHub repository connection attempts are already pending.",
    429,
  );
  if (existingInstallation !== undefined) {
    const authorizationUrl = await githubAuthorization(env, state, verifier);
    return json({ installationUrl: authorizationUrl.href, expiresAt }, 200, {
      "Set-Cookie": stateCookie(state, STATE_TTL / 1000),
    });
  }
  const installationUrl = new URL(
    `https://github.com/apps/${config.slug}/installations/new`,
  );
  installationUrl.searchParams.set("state", state);
  return json({ installationUrl: installationUrl.href, expiresAt }, 200, {
    "Set-Cookie": stateCookie(state, STATE_TTL / 1000),
  });
}

export async function continueGitHubSourceSetup(
  request: Request,
  env: Env,
  owner: OwnerAuthority,
  now = Date.now(),
) {
  requireApp(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  requireValue(
    state &&
      state.length <= 512 &&
      requestCookie(request, STATE_COOKIE) === state,
    "GITHUB_LINK_STATE_INVALID",
    "GitHub repository connection state is invalid. Restart connection.",
    400,
  );
  const candidate = installationId(url.searchParams.get("installation_id"));
  const stateHash = await digest(state);
  const updated = await env.IDENTITY.prepare(
    "UPDATE github_install_states SET installation_id=? WHERE state_hash=? AND session_hash=? AND workspace=? AND actor=? AND expires_at>? AND (installation_id IS NULL OR installation_id=?)",
  )
    .bind(
      candidate,
      stateHash,
      owner.sessionHash,
      owner.proof.workspace,
      owner.proof.subject,
      now,
      candidate,
    )
    .run();
  requireValue(
    updated.meta.changes === 1,
    "GITHUB_LINK_STATE_INVALID",
    "GitHub repository connection state expired or changed. Restart connection.",
    400,
  );
  const pending = await env.IDENTITY.prepare(
    "SELECT verifier FROM github_install_states WHERE state_hash=? AND session_hash=?",
  )
    .bind(stateHash, owner.sessionHash)
    .first<{ verifier: string }>();
  requireValue(
    pending,
    "GITHUB_LINK_STATE_INVALID",
    "GitHub repository connection state is unavailable. Restart connection.",
    400,
  );
  const authorizationUrl = await githubAuthorization(env, state, pending.verifier);
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizationUrl.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function completeGitHubSourceLink(
  request: Request,
  env: Env,
  owner: OwnerAuthority,
  send: Send = fetch,
  now = Date.now(),
) {
  const config = requireApp(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  requireValue(
    state &&
      state.length <= 512 &&
      requestCookie(request, STATE_COOKIE) === state,
    "GITHUB_LINK_STATE_INVALID",
    "GitHub repository connection state is invalid. Restart connection.",
    400,
  );
  const stateHash = await digest(state);
  if (url.searchParams.get("error")) {
    await env.IDENTITY.prepare(
      "DELETE FROM github_install_states WHERE state_hash=? AND session_hash=? AND workspace=? AND actor=?",
    )
      .bind(
        stateHash,
        owner.sessionHash,
        owner.proof.workspace,
        owner.proof.subject,
      )
      .run();
    return new Response(null, {
      status: 302,
      headers: {
        Location: env.PUBLIC_ORIGIN + "/app?github=cancelled",
        "Set-Cookie": stateCookie("", 0),
        "Cache-Control": "no-store",
      },
    });
  }
  const code = url.searchParams.get("code");
  requireValue(
    code && code.length <= 1024,
    "GITHUB_AUTH_CODE_MISSING",
    "GitHub returned no authorization code. Restart connection.",
    400,
  );
  const pending = await env.IDENTITY.prepare(
    "DELETE FROM github_install_states WHERE state_hash=? AND session_hash=? AND workspace=? AND actor=? AND expires_at>? AND installation_id IS NOT NULL RETURNING verifier,installation_id",
  )
    .bind(
      stateHash,
      owner.sessionHash,
      owner.proof.workspace,
      owner.proof.subject,
      now,
    )
    .first<{ verifier: string; installation_id: number }>();
  requireValue(
    pending && Number.isSafeInteger(pending.installation_id),
    "GITHUB_LINK_STATE_EXPIRED",
    "GitHub repository connection expired or was already consumed. Restart connection.",
    400,
  );

  const credential = await exchangeCode(env, code, pending.verifier, send, now);
  const user = await githubUser(credential.accessToken, send);
  const installation = await accessibleInstallation(
    credential.accessToken,
    pending.installation_id,
    config.slug,
    send,
  );
  const repositories = await accessibleRepositories(
    credential.accessToken,
    pending.installation_id,
    send,
  );
  const account = installation.account || {};
  requireValue(
    Number.isSafeInteger(account.id) &&
      account.id > 0 &&
      typeof account.login === "string" &&
      account.login.length > 0 &&
      account.login.length <= 100 &&
      ["User", "Organization"].includes(account.type),
    "GITHUB_INSTALLATION_INVALID",
    "GitHub returned invalid installation account metadata.",
    502,
  );
  const encrypted = await seal(
    credential,
    credentialRoots(env),
    `${owner.proof.workspace}:github:${pending.installation_id}`,
    env.ENCRYPTION_KEY_VERSION,
  );
  const statements = [
    env.IDENTITY.prepare(
      "INSERT INTO github_installations(workspace,installation_id,account_id,account_login,account_type,user_id,user_login,repository_selection,status,last_error,credential,credential_revision,token_expires_at,refresh_expires_at,linked_at,last_verified_at,updated_at) SELECT ?,?,?,?,?,?,?,'selected','linked',NULL,?,1,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM sessions WHERE token_hash=? AND workspace=? AND actor=? AND expires_at>?) AND NOT EXISTS (SELECT 1 FROM workspace_deletions WHERE workspace=?) ON CONFLICT(workspace,installation_id) DO UPDATE SET account_id=excluded.account_id,account_login=excluded.account_login,account_type=excluded.account_type,user_id=excluded.user_id,user_login=excluded.user_login,repository_selection='selected',status='linked',last_error=NULL,credential=excluded.credential,credential_revision=github_installations.credential_revision+1,refresh_lease=NULL,refresh_lease_until=NULL,token_expires_at=excluded.token_expires_at,refresh_expires_at=excluded.refresh_expires_at,last_verified_at=excluded.last_verified_at,updated_at=excluded.updated_at",
    ).bind(
      owner.proof.workspace,
      pending.installation_id,
      account.id,
      account.login,
      account.type,
      user.id,
      user.login,
      encrypted,
      credential.expiresAt,
      credential.refreshExpiresAt,
      now,
      now,
      now,
      owner.sessionHash,
      owner.proof.workspace,
      owner.proof.subject,
      Math.max(now, Date.now()),
      owner.proof.workspace,
    ),
    env.IDENTITY.prepare(
      "DELETE FROM github_repository_links WHERE workspace=? AND installation_id=? AND EXISTS (SELECT 1 FROM github_installations WHERE workspace=? AND installation_id=? AND credential=?)",
    ).bind(
      owner.proof.workspace,
      pending.installation_id,
      owner.proof.workspace,
      pending.installation_id,
      encrypted,
    ),
    ...repositories.map((repository: GitHubRepository) =>
      env.IDENTITY.prepare(
        "INSERT INTO github_repository_links(workspace,repository_id,installation_id,full_name,private,linked_at,verified_at) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM github_installations WHERE workspace=? AND installation_id=? AND credential=?)",
      ).bind(
        owner.proof.workspace,
        repository.id,
        pending.installation_id,
        repository.fullName,
        repository.private ? 1 : 0,
        now,
        now,
        owner.proof.workspace,
        pending.installation_id,
        encrypted,
      ),
    ),
  ];
  const committed = await env.IDENTITY.batch(statements);
  requireValue(
    committed[0]?.meta.changes === 1,
    "GITHUB_LINK_AUTHORITY_CHANGED",
    "The owner session or workspace changed during GitHub connection. Sign in again.",
    409,
  );
  return new Response(null, {
    status: 302,
    headers: {
      Location: env.PUBLIC_ORIGIN + "/app?github=linked",
      "Set-Cookie": stateCookie("", 0),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function githubSourceStatus(env: Env, workspace: string) {
  const configuration = githubSourceConfiguration(env);
  const installations = await env.IDENTITY.prepare(
    "SELECT installation_id,account_id,account_login,account_type,user_id,user_login,repository_selection,status,last_error,token_expires_at,refresh_expires_at,linked_at,last_verified_at,updated_at FROM github_installations WHERE workspace=? ORDER BY linked_at DESC",
  )
    .bind(workspace)
    .all<any>();
  const repositories = await env.IDENTITY.prepare(
    "SELECT repository_id,installation_id,full_name,private,linked_at,verified_at FROM github_repository_links WHERE workspace=? ORDER BY full_name",
  )
    .bind(workspace)
    .all<any>();
  return {
    configuration,
    installations: installations.results || [],
    repositories: repositories.results || [],
  };
}

export async function unlinkGitHubSource(
  env: Env,
  workspace: string,
  id: number,
) {
  requireValue(
    Number.isSafeInteger(id) && id > 0,
    "GITHUB_INSTALLATION_INVALID",
    "Choose a valid linked GitHub installation.",
  );
  const results = await env.IDENTITY.batch([
    env.IDENTITY.prepare(
      "DELETE FROM github_repository_links WHERE workspace=? AND installation_id=?",
    ).bind(workspace, id),
    env.IDENTITY.prepare(
      "DELETE FROM github_installations WHERE workspace=? AND installation_id=?",
    ).bind(workspace, id),
  ]);
  return { installationId: id, unlinked: results[1]?.meta.changes === 1 };
}

async function linkedRepository(
  env: Env,
  workspace: string,
  fullName: string,
): Promise<(RepositoryLink & InstallationRow) | undefined> {
  return (
    (await env.IDENTITY.prepare(
      "SELECT r.workspace,r.repository_id,r.installation_id,r.full_name,r.private,r.linked_at,r.verified_at,i.account_id,i.account_login,i.account_type,i.user_id,i.user_login,i.repository_selection,i.status,i.last_error,i.credential,i.credential_revision,i.refresh_lease,i.refresh_lease_until,i.token_expires_at,i.refresh_expires_at,i.last_verified_at,i.updated_at FROM github_repository_links r JOIN github_installations i ON i.workspace=r.workspace AND i.installation_id=r.installation_id WHERE r.workspace=? AND r.full_name=?",
    )
      .bind(workspace, fullName)
      .first<any>()) || undefined
  );
}

async function verifyLinkedRepositoryStillAccessible(
  env: Env,
  link: RepositoryLink & InstallationRow,
  credential: GitHubCredential,
  send: Send,
  now: number,
) {
  const config = requireApp(env);
  try {
    await accessibleInstallation(
      credential.accessToken,
      link.installation_id,
      config.slug,
      send,
    );
  } catch (error) {
    if (
      error instanceof Fault &&
      [
        "GITHUB_REAUTH_REQUIRED",
        "GITHUB_ACCESS_REVOKED",
        "GITHUB_INSTALLATION_NOT_AUTHORISED",
        "GITHUB_INSTALLATION_INVALID",
        "GITHUB_REPOSITORY_SCOPE_TOO_BROAD",
        "GITHUB_APP_PERMISSION_TOO_BROAD",
      ].includes(error.code)
    )
      await markInstallationStale(env, link, error.code, now);
    throw error;
  }

  let repositories: GitHubRepository[];
  try {
    repositories = await accessibleRepositories(
      credential.accessToken,
      link.installation_id,
      send,
    );
  } catch (error) {
    if (
      error instanceof Fault &&
      [
        "GITHUB_REAUTH_REQUIRED",
        "GITHUB_ACCESS_REVOKED",
        "GITHUB_REPOSITORY_SCOPE_TOO_BROAD",
      ].includes(error.code)
    )
      await markInstallationStale(env, link, error.code, now);
    throw error;
  }
  const current = repositories.find(
    (repository: GitHubRepository) => repository.id === link.repository_id,
  );
  if (!current) {
    await markInstallationStale(
      env,
      link,
      "GITHUB_REPOSITORY_ACCESS_REVOKED",
      now,
    );
    throw new Fault(
      "GITHUB_REPOSITORY_ACCESS_REVOKED",
      "This repository is no longer available through the linked GitHub installation.",
      409,
    );
  }
  if (current.fullName !== link.full_name) {
    await markInstallationStale(env, link, "GITHUB_REPOSITORY_RENAMED", now);
    throw new Fault(
      "GITHUB_REPOSITORY_RENAMED",
      "The linked GitHub repository was renamed. Review and update the automation profile.",
      409,
    );
  }
  await env.IDENTITY.batch([
    env.IDENTITY.prepare(
      "UPDATE github_repository_links SET private=?,verified_at=? WHERE workspace=? AND repository_id=?",
    ).bind(current.private ? 1 : 0, now, link.workspace, link.repository_id),
    env.IDENTITY.prepare(
      "UPDATE github_installations SET last_verified_at=?,updated_at=? WHERE workspace=? AND installation_id=? AND credential_revision=? AND credential=? AND refresh_lease IS NULL AND status='linked'",
    ).bind(
      now,
      now,
      link.workspace,
      link.installation_id,
      link.credential_revision,
      link.credential,
    ),
  ]);
  return current;
}

type SourceSelection = Pick<Profile, "repository" | "branch" | "path">;

async function commitSnapshot(
  profile: SourceSelection,
  token: string | undefined,
  send: Send,
) {
  const url = new URL(
    `https://api.github.com/repos/${profile.repository}/commits`,
  );
  url.search = new URLSearchParams({
    sha: profile.branch,
    path: profile.path,
    per_page: "1",
  }).toString();
  const response = await apiGet(url, token, send);
  if (
    response.status === 429 ||
    response.headers.get("x-ratelimit-remaining") === "0"
  )
    throw new Fault(
      "GITHUB_RATE_LIMITED",
      "GitHub source checks are temporarily rate limited.",
      429,
    );
  return response;
}

export async function readGitHubSource(
  profile: SourceSelection,
  env: Env,
  workspace: string,
  send: Send = fetch,
  now = Date.now(),
  privateOnly = false,
) {
  const link = await linkedRepository(env, workspace, profile.repository);
  if (privateOnly)
    requireValue(
      link && link.private === 1,
      "GITHUB_PRIVATE_LINK_REQUIRED",
      "Choose a private repository already linked to this workspace.",
      409,
    );
  if (!link) {
    const response = await commitSnapshot(profile, undefined, send);
    requireValue(
      response.ok,
      "SOURCE_UNAVAILABLE",
      `Repository source returned HTTP ${response.status}.`,
      502,
    );
    const data = await boundedJson(response, 512 * 1024);
    requireValue(
      Array.isArray(data) && /^[a-f0-9]{40}$/.test(data[0]?.sha),
      "SOURCE_INVALID",
      "No valid source snapshot was returned.",
      502,
    );
    return { sha: data[0].sha as string };
  }

  const credential = await activeCredential(env, link, send, now);
  const repository = await verifyLinkedRepositoryStillAccessible(
    env,
    link,
    credential,
    send,
    now,
  );
  if (privateOnly)
    requireValue(
      repository.private,
      "GITHUB_PRIVATE_LINK_REQUIRED",
      "This repository is no longer private; private source acceptance requires a private repository.",
      409,
    );
  const response = await commitSnapshot(profile, credential.accessToken, send);
  if (response.status === 401) {
    await markInstallationStale(env, link, "GITHUB_REAUTH_REQUIRED", now);
    throw new Fault(
      "GITHUB_REAUTH_REQUIRED",
      "GitHub repository authorization was revoked. Reconnect GitHub.",
      409,
    );
  }
  if (response.status === 403) {
    await markInstallationStale(env, link, "GITHUB_ACCESS_REVOKED", now);
    throw new Fault(
      "GITHUB_ACCESS_REVOKED",
      "GitHub repository access is no longer authorised. Reconnect GitHub.",
      409,
    );
  }
  requireValue(
    response.ok,
    "SOURCE_UNAVAILABLE",
    `Repository source returned HTTP ${response.status}.`,
    502,
  );
  const data = await boundedJson(response, 512 * 1024);
  requireValue(
    Array.isArray(data) && /^[a-f0-9]{40}$/.test(data[0]?.sha),
    "SOURCE_INVALID",
    "No valid source snapshot was returned.",
    502,
  );
  return { sha: data[0].sha as string };
}
