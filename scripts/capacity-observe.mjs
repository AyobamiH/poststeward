import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { evaluateCapacity } from "./capacity-calibration.mjs";
import { exactOrigin } from "./promotion-evidence.mjs";
import { fetchMonitorReadiness } from "./monitor-readiness.mjs";

function demand(condition, message) {
  if (!condition) throw new Error(message);
}

function boundedInteger(value, name) {
  const number = Number(value);
  demand(Number.isInteger(number) && number >= 0, `${name} must be a non-negative integer.`);
  return number;
}

function d1Rows(response) {
  const batches = Array.isArray(response?.result) ? response.result : [];
  return batches.flatMap((batch) => (Array.isArray(batch?.results) ? batch.results : []));
}

// Used only for the SELECT and analytics query requests below; never mutations.
export async function cloudflareJson(url, token, init = {}, {
  send = fetch,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  record = (entry) => console.error("POSTSTEWARD_CAPACITY_READ_ATTEMPT " + JSON.stringify(entry)),
} = {}) {
  const codes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN",
    "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
  for (let attempt = 1; attempt <= 3; attempt++) {
    let response, value;
    try {
      response = await send(url, {
        ...init,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers || {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if ([502, 503, 504].includes(response.status)) {
        // Release the body before retrying, without logging provider material.
        await response.body?.cancel();
        record({ attempt, status: response.status, retrying: attempt < 3 });
        if (attempt < 3) { await wait(attempt * 1000); continue; }
      }
      demand(response.ok, `Cloudflare observation failed with HTTP ${response.status}.`);
      value = await response.json();
    } catch (error) {
      const rawCode = error?.cause?.code ?? error?.code;
      const code = error?.name === "TimeoutError" ? "timeout" : codes.has(rawCode) ? rawCode : null;
      const retrying = code !== null && attempt < 3;
      record({ attempt, code: code ?? "non_retryable_error", retrying });
      if (!retrying) throw error;
      await wait(attempt * 1000);
      continue;
    }
    demand(value && typeof value === "object" && value.success !== false,
      `Cloudflare observation failed with HTTP ${response.status}.`);
    return value;
  }
}

async function queryD1(accountId, databaseId, token, sql, params = []) {
  const value = await cloudflareJson(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    token,
    { method: "POST", body: JSON.stringify({ sql, params }) },
  );
  return d1Rows(value);
}

export function capacityAnalyticsRequest(accountId, scriptName, databaseId, start, end) {
  const dateStart = String(start).slice(0, 10);
  const dateEnd = String(end).slice(0, 10);
  demand(/^\d{4}-\d{2}-\d{2}$/.test(dateStart) && /^\d{4}-\d{2}-\d{2}$/.test(dateEnd),
    "Capacity analytics dates are invalid.");
  const query = `query Capacity($accountTag: string, $scriptName: string, $databaseId: string, $start: string, $end: string, $dateStart: Date, $dateEnd: Date) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        workersInvocationsAdaptive(limit: 10000, filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }) {
          sum { requests subrequests errors }
          quantiles { cpuTimeP50 cpuTimeP99 }
        }
        d1AnalyticsAdaptiveGroups(limit: 10000, filter: { databaseId: $databaseId, date_geq: $dateStart, date_leq: $dateEnd }) {
          sum { readQueries writeQueries rowsRead rowsWritten queryBatchResponseBytes }
          quantiles { queryBatchTimeMsP90 }
        }
      }
    }
  }`;
  return {
    query,
    variables: { accountTag: accountId, scriptName, databaseId, start, end, dateStart, dateEnd },
  };
}

async function queryGraphql(accountId, scriptName, databaseId, token, start, end) {
  const value = await cloudflareJson(
    "https://api.cloudflare.com/client/v4/graphql",
    token,
    {
      method: "POST",
      body: JSON.stringify(capacityAnalyticsRequest(accountId, scriptName, databaseId, start, end)),
    },
  );
  demand(!value.errors?.length, "Cloudflare GraphQL capacity query returned errors.");
  const account = value?.data?.viewer?.accounts?.[0];
  demand(account, "Cloudflare GraphQL returned no matching account analytics.");
  return account;
}

function sumGroups(groups, fields) {
  return Object.fromEntries(fields.map((field) => [field,
    (groups || []).reduce((sum, group) => sum + Number(group?.sum?.[field] || 0), 0),
  ]));
}
function maxGroups(groups, fields) {
  return Object.fromEntries(fields.map((field) => [field,
    Math.max(0, ...(groups || []).map((group) => Number(group?.quantiles?.[field] || 0))),
  ]));
}

export function capacityFailureCode(error) {
  const message = error instanceof Error ? error.message : "";
  const http = /^Cloudflare observation failed with HTTP ([1-5][0-9]{2})\.$/.exec(
    message,
  );
  if (http) return `cloudflare_http_${http[1]}`;
  if (message === "Cloudflare GraphQL capacity query returned errors.")
    return "cloudflare_graphql_query_rejected";
  if (message === "Cloudflare GraphQL returned no matching account analytics.")
    return "cloudflare_graphql_account_unavailable";
  if (error instanceof DOMException && error.name === "TimeoutError")
    return "cloudflare_request_timeout";
  if (error instanceof TypeError && /fetch failed/i.test(message)) return "cloudflare_transport_failure";
  if (error instanceof Error && error.name === "AbortError") return "cloudflare_request_aborted";
  return "invalid_input_or_observation";
}

export function buildCapacityObservation({ highWater, workerAnalytics, d1Analytics,
  providerQuota, pricing, windowDays, targetWorkspaces }) {
  const sampledWorkspaces = boundedInteger(highWater.workspaces, "workspaces");
  const projectedWorkspaces = targetWorkspaces == null
    ? sampledWorkspaces
    : boundedInteger(targetWorkspaces, "targetWorkspaces");
  demand(projectedWorkspaces >= sampledWorkspaces,
    "targetWorkspaces cannot be smaller than the hosted sample.");
  const observation = {
    workspaces: projectedWorkspaces,
    peakRecordsPerWorkspace: boundedInteger(highWater.peakRecordsPerWorkspace, "peakRecordsPerWorkspace"),
    peakBytesPerWorkspace: boundedInteger(highWater.peakBytesPerWorkspace, "peakBytesPerWorkspace"),
    maxValueBytes: boundedInteger(highWater.maxValueBytes, "maxValueBytes"),
    peakDailyDeliveries: boundedInteger(highWater.peakDailyDeliveries, "peakDailyDeliveries"),
    peakActiveSchedules: boundedInteger(highWater.peakActiveSchedules, "peakActiveSchedules"),
    peakProfiles: boundedInteger(highWater.peakProfiles, "peakProfiles"),
    requestsPerWorkspaceDay: boundedInteger(highWater.requestsPerWorkspaceDay, "requestsPerWorkspaceDay"),
    providerPollsPerWorkspaceDay: boundedInteger(highWater.alarmCyclesPerWorkspaceDay, "alarmCyclesPerWorkspaceDay"),
  };
  const calibrated = evaluateCapacity(observation);
  const providerQuotaObserved =
    providerQuota?.evidenceClass === "provider_observation" &&
    Number.isFinite(providerQuota?.observedAt) &&
    Array.isArray(providerQuota?.providers) && providerQuota.providers.length > 0;
  const providerQuotaHeadroomSatisfied =
    providerQuotaObserved &&
    providerQuota.providers.every((entry) => {
      const total = Number(entry?.quotaTotalPerUser);
      const ceiling = Number(entry?.poststewardDailyDeliveryCeilingPerWorkspace);
      return Number.isFinite(total) && total > 0 &&
        Number.isFinite(ceiling) && ceiling >= 0 &&
        1 - ceiling / total >= 0.3;
    });
  const pricingObserved = pricing?.evidenceClass === "reviewed_pricing" &&
    Number.isFinite(pricing?.monthlyEstimate) && pricing.monthlyEstimate >= 0;
  const projectedMonthlyRequests = calibrated.projectedDailyRequests * 30;
  const observedWorkerRequests = Number(workerAnalytics?.requests || 0);
  const observedWorkerCpuP99Us = Number(workerAnalytics?.cpuTimeP99Us || 0);
  const requestScale = observedWorkerRequests > 0
    ? projectedMonthlyRequests / observedWorkerRequests
    : Infinity;
  const projectedUsage = {
    workerRequests: projectedMonthlyRequests,
    workerCpuMsAtObservedP99:
      Number.isFinite(observedWorkerCpuP99Us) && observedWorkerCpuP99Us >= 0
        ? projectedMonthlyRequests * observedWorkerCpuP99Us / 1000
        : Infinity,
    d1RowsRead:
      Number.isFinite(requestScale) ? Number(d1Analytics?.rowsRead || 0) * requestScale : Infinity,
    d1RowsWritten:
      Number.isFinite(requestScale) ? Number(d1Analytics?.rowsWritten || 0) * requestScale : Infinity,
  };
  const model = pricing?.model || {};
  const pricingEnvelopeSatisfied =
    pricingObserved &&
    projectedMonthlyRequests > 0 &&
    observedWorkerRequests > 0 &&
    Number.isFinite(Number(model.includedWorkerRequestsPerMonth)) &&
    Number.isFinite(Number(model.includedWorkerCpuMsPerMonth)) &&
    Number.isFinite(Number(model.includedD1RowsReadPerMonth)) &&
    Number.isFinite(Number(model.includedD1RowsWrittenPerMonth)) &&
    projectedUsage.workerRequests <= Number(model.includedWorkerRequestsPerMonth) &&
    projectedUsage.workerCpuMsAtObservedP99 <= Number(model.includedWorkerCpuMsPerMonth) &&
    projectedUsage.d1RowsRead <= Number(model.includedD1RowsReadPerMonth) &&
    projectedUsage.d1RowsWritten <= Number(model.includedD1RowsWrittenPerMonth);
  const costEvidence = {
    cloudflareObserved: true,
    pricingBasis: "infrastructure_projection_only",
    commerciallyValidated: false,
    providerQuotaObserved,
    providerQuotaHeadroomSatisfied,
    alarmWebhookVolumeObserved: true,
    estimateRecorded: pricingObserved,
    pricingEnvelopeSatisfied,
    monthlyEstimate: pricingObserved && pricingEnvelopeSatisfied
      ? pricing.monthlyEstimate
      : null,
    projectedUsage,
  };
  return {
    schemaVersion: 1, evidenceClass: "hosted_observation", windowDays, ...observation,
    sampledWorkspaces,
    projection: {
      targetWorkspaces: projectedWorkspaces,
      method: projectedWorkspaces === sampledWorkspaces
        ? "hosted_sample"
        : "hosted_per_workspace_high_water_projected_to_target",
    },
    providerPollObservation: {
      method: "workspace_alarm_cycles_upper_bound",
      note: "Alarm cycles are a conservative upper-bound proxy for provider polling cycles; they never understate scheduler wake frequency.",
    },
    calibration: calibrated,
    cloudflare: { worker: workerAnalytics, d1: d1Analytics },
    providerQuota: providerQuotaObserved ? providerQuota : null,
    pricing: pricingObserved ? pricing : null,
    costEvidence,
    ready: calibrated.verdict === "calibrated_with_30pct_headroom" &&
      costEvidence.cloudflareObserved &&
      costEvidence.providerQuotaObserved &&
      costEvidence.providerQuotaHeadroomSatisfied &&
      costEvidence.alarmWebhookVolumeObserved &&
      costEvidence.estimateRecorded &&
      costEvidence.pricingEnvelopeSatisfied,
  };
}

export async function readCapacityRuntime(origin, expectedRelease, send = fetch) {
  exactOrigin(origin);
  demand(/^[a-f0-9]{40}$/.test(expectedRelease || ""), "Capacity observation requires the expected release SHA.");
  const response = await fetchMonitorReadiness(origin, { send });
  demand(response.status === 200, "Capacity runtime readiness is unavailable.");
  const value = await response.json();
  demand(value?.release === expectedRelease && ["staging", "production"].includes(value?.environment) &&
    Number.isInteger(value?.schemaVersion) && value.schemaVersion >= 2 &&
    value?.policy?.healthy === true && Array.isArray(value?.policy?.violations) && value.policy.violations.length === 0,
    "Capacity runtime does not match the exact healthy release.");
  return { release: value.release, environment: value.environment, origin,
    policy: value.policy, gates: value.gates, runtimeCapabilities: value.runtimeCapabilities };
}

export function capacityWorkerName(environment) {
  demand(["staging", "production"].includes(environment), "Capacity environment is invalid.");
  return environment === "staging" ? "poststeward-staging" : "poststeward";
}

export function bindCapacityObservation(report, context, highWater, collectedAt = Date.now()) {
  const first = Number(highWater.firstObservedAt);
  const last = Number(highWater.lastObservedAt);
  demand(Number.isFinite(first) && first > 0 && Number.isFinite(last) && last >= first &&
    Number.isFinite(collectedAt) && collectedAt >= last,
    "Capacity sample timestamps are missing or invalid.");
  return {
    ...report, release: context.release, environment: context.environment, origin: context.origin,
    observedAt: last, collectedAt,
    sampleWindow: { firstObservedAt: first, lastObservedAt: last },
    provenanceBoundary: "High-water rows last observed on the named release; daily maxima and Cloudflare analytics may include earlier revisions within the reported window. This is not an isolated per-release load test.",
  };
}

export function classifyCapacitySampleAbsence(context, diagnostics = {}) {
  const registeredWorkspaces = boundedInteger(
    diagnostics.registeredWorkspaces || 0,
    "registeredWorkspaces",
  );
  const totalObservationRows = boundedInteger(
    diagnostics.totalObservationRows || 0,
    "totalObservationRows",
  );
  const latestObservedAt = diagnostics.latestObservedAt == null
    ? null
    : boundedInteger(diagnostics.latestObservedAt, "latestObservedAt");
  const latestRelease = /^[a-f0-9]{40}$/.test(diagnostics.latestRelease || "")
    ? diagnostics.latestRelease
    : null;

  let blocker = "no_hosted_workspace_capacity_samples_for_release";
  if (registeredWorkspaces === 0)
    blocker = "no_registered_workspaces_for_capacity_observation";
  else if (totalObservationRows === 0)
    blocker = "no_capacity_sweep_rows_despite_registered_workspaces";
  else if (latestRelease && latestRelease !== context.release)
    blocker = "capacity_rows_only_for_older_release";
  else
    blocker = "no_current_release_capacity_samples_in_window";

  return {
    registeredWorkspaces,
    totalObservationRows,
    latestObservedAt,
    latestRelease,
    blocker,
  };
}

export function insufficientCapacityObservation(
  context,
  diagnostics = {},
  collectedAt = Date.now(),
) {
  const classified = classifyCapacitySampleAbsence(context, diagnostics);
  return {
    schemaVersion: 1,
    evidenceClass: "insufficient_observation",
    release: context.release,
    environment: context.environment,
    origin: context.origin,
    observedAt: classified.latestObservedAt,
    collectedAt,
    workspaces: 0,
    diagnostics: {
      registeredWorkspaces: classified.registeredWorkspaces,
      totalObservationRows: classified.totalObservationRows,
      latestObservedAt: classified.latestObservedAt,
      latestRelease: classified.latestRelease,
    },
    blockers: [classified.blocker],
    ready: false,
  };
}

function optionalJson(path, label) {
  if (!path) return null;
  const value = JSON.parse(readFileSync(path, "utf8"));
  demand(value && typeof value === "object", `${label} evidence must be JSON object.`);
  return value;
}

function emit(report) {
  const serialized = JSON.stringify(report);
  if (process.env.POSTSTEWARD_CAPACITY_OUTPUT)
    writeFileSync(process.env.POSTSTEWARD_CAPACITY_OUTPUT, serialized + "\n", "utf8");
  console.log("POSTSTEWARD_CAPACITY_OBSERVATION " + serialized);
  return serialized;
}

async function capacityAbsenceDiagnostics(accountId, databaseId, token) {
  const registeredRows = await queryD1(
    accountId,
    databaseId,
    token,
    "SELECT count(*) AS registeredWorkspaces FROM workspace_registry",
  );
  const totalRows = await queryD1(
    accountId,
    databaseId,
    token,
    "SELECT count(*) AS totalObservationRows FROM workspace_capacity_observations",
  );
  const latestRows = await queryD1(
    accountId,
    databaseId,
    token,
    "SELECT release,observed_at FROM workspace_capacity_observations ORDER BY observed_at DESC LIMIT 1",
  );
  return {
    registeredWorkspaces: Number(registeredRows[0]?.registeredWorkspaces || 0),
    totalObservationRows: Number(totalRows[0]?.totalObservationRows || 0),
    latestObservedAt: latestRows[0]?.observed_at == null
      ? null
      : Number(latestRows[0].observed_at),
    latestRelease: latestRows[0]?.release || null,
  };
}

let capacityPhase = "initialisation";
async function main() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || "";
  const databaseId = process.env.D1_ID || "";
  const scriptName = process.env.POSTSTEWARD_WORKER_NAME || "poststeward-staging";
  const token = process.env.CLOUDFLARE_API_TOKEN || "";
  const windowDays = Number(process.env.POSTSTEWARD_CAPACITY_WINDOW_DAYS || "7");
  demand(Number.isInteger(windowDays) && windowDays >= 1 && windowDays <= 30, "Capacity window must be 1 to 30 whole days.");
  demand(/^[a-f0-9]{32}$/.test(accountId), "CLOUDFLARE_ACCOUNT_ID is required.");
  demand(/^[a-f0-9-]{36}$/.test(databaseId), "D1_ID is required.");
  demand(token.length >= 20, "Read-authorised CLOUDFLARE_API_TOKEN is required.");
  demand(/^[a-z0-9-]{1,100}$/.test(scriptName), "POSTSTEWARD_WORKER_NAME is invalid.");
  const origin = process.env.POSTSTEWARD_ORIGIN || "https://poststeward-staging.woeinvests.workers.dev";
  const expectedRelease = process.env.POSTSTEWARD_EXPECTED_RELEASE ?? process.env.GITHUB_SHA;
  capacityPhase = "readiness";
  const context = await readCapacityRuntime(origin, expectedRelease);
  demand(scriptName === capacityWorkerName(context.environment), "Capacity Worker name and runtime environment differ.");

  const end = new Date();
  const start = new Date(end.getTime() - windowDays * 86400000);
  const cutoff = start.toISOString().slice(0, 10);
  capacityPhase = "d1_high_water";
  const highRows = await queryD1(accountId, databaseId, token,
    `SELECT count(DISTINCT workspace_fingerprint) AS workspaces,
       min(observed_at) AS firstObservedAt, max(observed_at) AS lastObservedAt,
       max(records) AS peakRecordsPerWorkspace,
       max(bytes) AS peakBytesPerWorkspace,
       max(max_value_bytes) AS maxValueBytes,
       max(daily_deliveries) AS peakDailyDeliveries,
       max(active_schedules) AS peakActiveSchedules,
       max(source_profiles) AS peakProfiles,
       max(workspace_requests) AS requestsPerWorkspaceDay,
       max(alarm_cycles) AS alarmCyclesPerWorkspaceDay
     FROM workspace_capacity_observations
     WHERE observation_date >= ? AND release = ?`,
    [cutoff, context.release]);
  const highWater = highRows[0] || {};
  if (Number(highWater.workspaces || 0) <= 0) {
    capacityPhase = "d1_absence_diagnostics";
    const diagnostics = await capacityAbsenceDiagnostics(
      accountId,
      databaseId,
      token,
    );
    const report = insufficientCapacityObservation(context, diagnostics);
    const serialized = emit(report);
    demand(!serialized.includes(token), "Capacity observation attempted to emit protected material.");
    process.exitCode = 2;
    return;
  }

  capacityPhase = "cloudflare_graphql";
  const graphql = await queryGraphql(accountId, scriptName, databaseId, token, start.toISOString(), end.toISOString());
  const workerCpuUs = maxGroups(
    graphql.workersInvocationsAdaptive,
    ["cpuTimeP50", "cpuTimeP99"],
  );
  const worker = {
    ...sumGroups(graphql.workersInvocationsAdaptive, ["requests", "subrequests", "errors"]),
    cpuTimeP50Us: workerCpuUs.cpuTimeP50,
    cpuTimeP99Us: workerCpuUs.cpuTimeP99,
  };
  const d1 = {
    ...sumGroups(graphql.d1AnalyticsAdaptiveGroups, [
      "readQueries", "writeQueries", "rowsRead", "rowsWritten", "queryBatchResponseBytes",
    ]),
    ...maxGroups(graphql.d1AnalyticsAdaptiveGroups, ["queryBatchTimeMsP90"]),
  };
  capacityPhase = "d1_alerts";
  const alertRows = await queryD1(accountId, databaseId, token,
    `SELECT count(*) AS total,
      sum(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS sent,
      sum(CASE WHEN status='dead' THEN 1 ELSE 0 END) AS dead
     FROM operational_alerts WHERE created_at >= ?`, [start.getTime()]);
  worker.alertVolume = alertRows[0] || { total: 0, sent: 0, dead: 0 };

  const targetWorkspaces = Number(process.env.POSTSTEWARD_CAPACITY_TARGET_WORKSPACES || highWater.workspaces);
  capacityPhase = "evaluation";
  const evaluated = buildCapacityObservation({ highWater, workerAnalytics: worker, d1Analytics: d1,
    providerQuota: optionalJson(process.env.POSTSTEWARD_PROVIDER_QUOTA_EVIDENCE, "provider quota"),
    pricing: optionalJson(process.env.POSTSTEWARD_PRICING_EVIDENCE, "pricing"), windowDays,
    targetWorkspaces });
  capacityPhase = "final_release_readback";
  demand(isDeepStrictEqual(context, await readCapacityRuntime(origin, expectedRelease)),
    "Capacity runtime changed while collecting evidence.");
  capacityPhase = "receipt";
  const report = bindCapacityObservation(evaluated, context, highWater);
  const serialized = emit(report);
  demand(!serialized.includes(token), "Capacity observation attempted to emit protected material.");
  if (!report.ready) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(`POSTSTEWARD_CAPACITY_OBSERVATION_FAILED phase=${capacityPhase} code=${capacityFailureCode(error)}`);
    process.exitCode = 1;
  });
