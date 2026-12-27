import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { recoveryPolicy, verifyServingPolicy } from "./release-admission.mjs";

function demand(condition, message) {
  if (!condition) throw new Error(message);
}

export function classifyCanaryTransport(error) {
  const code = error?.cause?.code || error?.code || "UNKNOWN";
  const category = error?.name === "TimeoutError" || code === "ETIMEDOUT" ? "timeout"
    : ["ECONNRESET", "EPIPE"].includes(code) ? "connection_reset"
    : ["ENOTFOUND", "EAI_AGAIN"].includes(code) ? "dns"
    : ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code) ? "tls"
    : "transport";
  return { operation: "cloudflare_d1_canary_boundary", category, retryable: ["timeout", "connection_reset", "dns", "transport"].includes(category) };
}
async function cfJson(url, token, body) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const detail = classifyCanaryTransport(error);
    throw new Error(`Cloudflare D1 canary boundary ${detail.category} failure; operation=${detail.operation}; retryable=${detail.retryable}`, { cause: error });
  }
  const value = await response.json().catch(() => ({}));
  demand(
    response.ok && value?.success === true,
    `Cloudflare D1 canary boundary HTTP ${response.status}; operation=cloudflare_d1_canary_boundary; retryable=${[429, 502, 503, 504].includes(response.status)}.`,
  );
  return value;
}

function rows(value) {
  demand(value?.success === true && Array.isArray(value.result) && value.result.length === 1 &&
    value.result[0]?.success === true && Array.isArray(value.result[0].results),
    "Cloudflare D1 canary boundary result is incomplete.");
  return value.result[0].results;
}

async function query(accountId, databaseId, token, sql, params = []) {
  return rows(
    await cfJson(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
      token,
      { sql, params },
    ),
  );
}

export function canaryBoundaryFromConfig(config, now = Date.now()) {
  const vars = config?.vars || {};
  const release = String(vars.RELEASE_SHA || "");
  demand(/^[a-f0-9]{40}$/.test(release), "Canary boundary requires an exact release SHA.");
  const enabled = vars.ADVANCED_ENABLED === "true";
  const mode = String(vars.ADVANCED_ROLLOUT_MODE || "disabled");
  const bps = Number(vars.ADVANCED_CANARY_BPS || 0);
  const seed = String(vars.ADVANCED_CANARY_SEED || "");
  if (!enabled) {
    demand(mode === "disabled" && bps === 0, "Disabled Advanced rollout is contradictory.");
    return { state: "stopped", release, at: now };
  }
  demand(
    mode === "canary" && Number.isInteger(bps) && bps >= 1 && bps <= 1000,
    "Only bounded staging canaries can create SLO run boundaries.",
  );
  demand(/^[A-Za-z0-9._:-]{8,128}$/.test(seed), "Canary seed is not a reviewed stable value.");
  return {
    state: "active",
    release,
    bps,
    seedHash: createHash("sha256").update(seed).digest("hex"),
    at: now,
  };
}

export async function recordStoppedBoundary(boundary, sendQuery, verifyStopped) {
  demand(boundary.state === "stopped", "Only a verified stop may close canary runs.");
  await verifyStopped();
  const sql = "SELECT id,release,canary_bps,started_at FROM advanced_canary_runs WHERE stopped_at IS NULL ORDER BY started_at DESC";
  const active = await sendQuery(sql);
  demand(Array.isArray(active) && active.every(row => typeof row?.id === "string" && row.id.length > 0) &&
    new Set(active.map(row => row.id)).size === active.length, "Active canary rows are incomplete.");
  if (active.length) {
    // Reconfirm immediately before the ledger mutation, never close on upload alone.
    await verifyStopped();
    await sendQuery("UPDATE advanced_canary_runs SET stopped_at=? WHERE stopped_at IS NULL", [boundary.at]);
  }
  const remaining = await sendQuery(sql);
  demand(Array.isArray(remaining) && remaining.length === 0, "Stopped canary boundary was not independently confirmed.");
  for (const row of active) {
    const closed = await sendQuery("SELECT id,stopped_at FROM advanced_canary_runs WHERE id=?", [row.id]);
    demand(Array.isArray(closed) && closed.length === 1 && closed[0].id === row.id &&
      closed[0].stopped_at === boundary.at, "Stopped canary receipt differs from the attempted boundary.");
  }
  return { state: "stopped", release: boundary.release, closedRuns: active.length, observedAt: boundary.at };
}

export async function recordCanaryBoundary(env = process.env, sendQuery = query, send = fetch) {
  demand(env.DEPLOY_ENV === "staging", "Canary run boundaries are staging-only.");
  const accountId = env.CLOUDFLARE_ACCOUNT_ID || "";
  const databaseId = env.D1_ID || "";
  const token = env.CLOUDFLARE_API_TOKEN || "";
  demand(/^[a-f0-9]{32}$/.test(accountId), "CLOUDFLARE_ACCOUNT_ID is required.");
  demand(/^[a-f0-9-]{36}$/.test(databaseId), "D1_ID is required.");
  demand(token.length >= 20, "CLOUDFLARE_API_TOKEN is required.");
  const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
  if (config.vars?.ADVANCED_ROLLOUT_MODE === "workspace") {
    // This rollout must never be counted as a random cohort in SLO data.
    const policy = recoveryPolicy(config, env, "active");
    await verifyServingPolicy(config.vars.PUBLIC_ORIGIN, policy, send);
    const rows = await sendQuery(accountId, databaseId, token,
      "SELECT id FROM advanced_canary_runs WHERE stopped_at IS NULL LIMIT 1", []);
    demand(rows.length === 0, "Close the prior percentage cohort first.");
    return {state:"workspace",release:policy.release};
  }
  const boundary = canaryBoundaryFromConfig(config);

  if (boundary.state === "stopped") {
    const expected = recoveryPolicy(config, env, "stopped");
    return recordStoppedBoundary(boundary,
      (sql, params = []) => sendQuery(accountId, databaseId, token, sql, params),
      () => verifyServingPolicy(config.vars.PUBLIC_ORIGIN, expected, send));
  }

  const active = await sendQuery(
    accountId,
    databaseId,
    token,
    "SELECT id,release,canary_bps,seed_hash,started_at FROM advanced_canary_runs WHERE stopped_at IS NULL ORDER BY started_at DESC",
  );
  demand(active.length <= 1, "Multiple active Advanced canary runs require reconciliation.");
  const current = active[0];
  if (
    current &&
    current.release === boundary.release &&
    Number(current.canary_bps) === boundary.bps &&
    current.seed_hash === boundary.seedHash
  )
    return {
      state: "active",
      release: boundary.release,
      bps: boundary.bps,
      startedAt: Number(current.started_at),
      created: false,
    };

  if (current)
    await sendQuery(
      accountId,
      databaseId,
      token,
      "UPDATE advanced_canary_runs SET stopped_at=? WHERE id=? AND stopped_at IS NULL",
      [boundary.at, current.id],
    );
  const id = randomUUID();
  await sendQuery(
    accountId,
    databaseId,
    token,
    `INSERT INTO advanced_canary_runs(
      id,release,canary_bps,seed_hash,started_at,stopped_at,created_at
    ) VALUES (?,?,?,?,?,NULL,?)`,
    [id, boundary.release, boundary.bps, boundary.seedHash, boundary.at, boundary.at],
  );
  return {
    state: "active",
    release: boundary.release,
    bps: boundary.bps,
    startedAt: boundary.at,
    created: true,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  recordCanaryBoundary()
    .then((result) =>
      console.log("POSTSTEWARD_ADVANCED_CANARY_BOUNDARY " + JSON.stringify(result)),
    )
    .catch((error) => {
      console.error(
        "POSTSTEWARD_ADVANCED_CANARY_BOUNDARY_FAILED " +
          JSON.stringify({ message: error instanceof Error ? error.message : "Unknown failure." }),
      );
      process.exitCode = 1;
    });
}
