import { renderSpending } from "./spending.js";
import { renderOwnerSnapshot, showFeedback } from "./owner-ui.js";
import { renderWorkspaceTask } from "./workspace-guidance.js";
import { mountPreparation } from "./preparation-ui.js";
import { mountWorkspaceLayout } from "./workspace-layout.js";
import { registerWebMCP, checkNativeWebMCP } from "./webmcp.js";
import {
  linkedinConnectionPlan,
  oauthHosts,
  providerPostHosts,
  trustedExternal,
} from "./app-client.js";
const $ = (id) => document.getElementById(id);
const workspaceLayout = mountWorkspaceLayout();
let session,
  sessionExpired = false,
  selectedCampaign,
  campaignDraftRevision = 0,
  paused = false,
  oauthInfo,
  recovery,
  runtimeInstallations = [],
  sponsoredProject,
  runtimeExecutor;
const key = () => crypto.randomUUID();
document.addEventListener("input", (event) => {
  if (event.target.form?.id !== "campaign") return;
  campaignDraftRevision++;
  selectedCampaign = undefined;
  $("delivery").hidden = true;
  $("campaign-preview").hidden = true;
});
async function api(path, input, method = input === undefined ? "GET" : "POST") {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
      headers: {
        "Content-Type": "application/json",
        ...(session?.csrf ? { "X-CSRF-Token": session.csrf } : {}),
      },
      ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
    });
  } catch {
    throw new Error(
      "No response was received. Inspect existing records before repeating an action; use Refresh to check current workspace state.",
    );
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(
      "The response was incomplete. Inspect the existing receipt before retrying.",
    );
  }
  if (!response.ok) {
    const error = new Error(data.error?.message || "Request failed.");
    error.code = data.error?.code;
    error.status = response.status;
    if (response.status === 401) {
      sessionExpired = Boolean(session) || sessionExpired;
      session = undefined;
      $("workspace-content").hidden = true;
      $("workspace-next-step").hidden = true;
      $("pause").hidden = true;
      $("session-notice").textContent =
        "Your session expired. Sign in again to inspect current workspace state.";
    }
    throw error;
  }
  return data;
}
const invoke = (name, input = {}) => api("/api/operations/" + name, input);
const preparationUI = mountPreparation({
  invoke,
  action,
  show,
  onHandoff: async (job) => {
    const executor = await api("/api/runtime/executor");
    if (executor.executorMode === "local") {
      selectedCampaign = undefined;
      $("campaign-preview").hidden = false;
      $("campaign-preview").textContent = job.drafts
        .map((d) => `${d.alias}\n${d.text}`)
        .join("\n\n");
      $("delivery").hidden = true;
      show(
        "Exact copy approved. Download its private preparation export, then run poststeward preparation import on your paired machine with explicit local project, campaign, variant and account. Preview and apply its returned digest; local scheduling remains a separate action. See the installation guide for exact commands.",
      );
      return;
    }
    selectedCampaign = await invoke("campaign_get", { campaign: job.campaign });
    await invoke("campaign_validate", { campaign: job.campaign });
    $("campaign-preview").hidden = false;
    $("campaign-preview").textContent = Object.entries(selectedCampaign.text)
      .map(([alias, text]) => `${alias}\n${text}`)
      .join("\n\n");
    $("delivery").hidden = false;
    show(
      "Exact owner-approved campaign stored. Review the existing delivery controls to schedule or publish explicitly.",
    );
    workspaceLayout.openDelivery();
  },
});
let feedbackTarget,
  actionInProgress = false;
function show(data, error = false) {
  showFeedback(data, error, feedbackTarget);
}
async function action(fn) {
  if (actionInProgress) return;
  actionInProgress = true;
  feedbackTarget =
    document.activeElement?.closest("form, .work-pane, .work-zone") ||
    undefined;
  feedbackTarget?.setAttribute("aria-busy", "true");
  const control = document.activeElement?.closest("button");
  control?.setAttribute("aria-disabled", "true");
  try {
    await fn();
  } catch (e) {
    show(e.message, true);
    if (e.status === 401) signInNotice("Your session expired. ");
  } finally {
    feedbackTarget?.removeAttribute("aria-busy");
    control?.removeAttribute("aria-disabled");
    feedbackTarget = undefined;
    actionInProgress = false;
  }
}
function records(id, items, render) {
  const root = $(id);
  root.replaceChildren();
  if (!items.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Nothing here yet.";
    root.append(p);
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "record";
    render(row, item);
    root.append(row);
  }
}
function line(row, value, strong = false) {
  const e = document.createElement(strong ? "strong" : "span");
  e.textContent = value;
  row.append(e);
}
function button(row, label, fn, disabled = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.disabled = disabled;
  b.onclick = () => action(fn);
  row.append(b);
}
function navigateExternal(value, hosts) {
  const destination = trustedExternal(value, hosts);
  if (!destination)
    throw new Error(
      "The external destination was not on the expected provider host.",
    );
  location.assign(destination);
}
function runtimePairingParams() {
  const params = new URL(location.href).searchParams;
  const pairingId = params.get("runtime_pairing");
  const code = params.get("code");
  return pairingId && code ? { pairingId, userCode: code } : null;
}
function clearRuntimePairingParams() {
  const url = new URL(location.href);
  url.searchParams.delete("runtime_pairing");
  url.searchParams.delete("code");
  history.replaceState(null, "", url.pathname + (url.search ? url.search : ""));
}
async function prepareRuntimePairing() {
  const pairing = runtimePairingParams();
  const panel = $("runtime-pairing-panel");
  if (!pairing || !panel) return;
  let details;
  try {
    details = await api("/api/runtime/pairing/inspect", pairing);
  } catch (error) {
    if (!["RUNTIME_PAIRING_EXPIRED", "RUNTIME_PAIRING_NOT_PENDING"].includes(error.code))
      throw error;
    panel.hidden = true;
    clearRuntimePairingParams();
    show("This pairing request has ended. Run poststeward onboard on the intended machine and open the new link.", true);
    return;
  }
  $("runtime-pairing-copy").textContent =
    "Compare this installation with the terminal that displayed the pairing code before approving it.";
  $("runtime-pairing-details").textContent = JSON.stringify(
    {
      pairingCode: pairing.userCode.toUpperCase(),
      installationId: details.installationId,
      label: details.label,
      platform: details.platform,
      runtimeVersion: details.runtimeVersion,
      sourceRevision: details.sourceRevision,
      expiresAt: new Date(details.expiresAt).toISOString(),
    },
    null,
    2,
  );
  panel.hidden = false;
  $("runtime-pairing-approve").onclick = () =>
    action(async () => {
      const approved = await api("/api/runtime/pairing/approve", pairing);
      show(
        `Approved PostSteward installation ${approved.label}. Return to the terminal; the one-time bootstrap will finish there.`,
      );
      panel.hidden = true;
      clearRuntimePairingParams();
      await refresh();
    });
  $("runtime-pairing-dismiss").onclick = () => {
    panel.hidden = true;
    clearRuntimePairingParams();
    show("Runtime pairing was not approved. No machine authority changed.");
  };
}

function renderRuntimeAuthority() {
  const select = $("runtime-installation-select");
  const active = runtimeInstallations.filter((row) => row.status === "active");
  select.replaceChildren(
    ...active.map(
      (row) =>
        new Option(
          `${row.label} · ${row.platform} · ${String(row.installation_id).slice(0, 8)}`,
          row.installation_id,
        ),
    ),
  );
  const mode = runtimeExecutor?.executorMode || "unknown";
  const activeId = runtimeExecutor?.activeInstallationId;
  const generation = runtimeExecutor?.authorityGeneration;
  const lease =
    Number.isFinite(runtimeExecutor?.leaseExpiresAt) &&
    runtimeExecutor.leaseExpiresAt > Date.now()
      ? ` · lease until ${new Date(runtimeExecutor.leaseExpiresAt).toLocaleTimeString()}`
      : "";
  $("runtime-executor-status").textContent =
    `Executor ${mode} · generation ${generation ?? "unknown"}${activeId ? ` · installation ${activeId}` : ""}${lease}`;
  $("runtime-use-local").disabled = active.length === 0;
  $("runtime-use-hosted").disabled = mode === "hosted";
  records(
    "runtime-installations",
    runtimeInstallations,
    (row, installation) => {
      const selected = installation.installation_id === activeId;
      line(
        row,
        `${installation.label} · ${installation.status}${selected ? " · ACTIVE EXECUTOR" : ""}`,
        true,
      );
      line(
        row,
        `${installation.platform} · runtime ${installation.runtime_version} · ${installation.installation_id}`,
      );
      if (installation.status === "active" && !selected)
        button(row, "Revoke installation", async () => {
          const ok = window.confirm(
            `Revoke ${installation.label}? Its runtime token will stop working.`,
          );
          if (!ok) return;
          show(
            await api("/api/runtime/installations/revoke", {
              installationId: installation.installation_id,
            }),
          );
          await refresh();
        });
    },
  );
}
async function loadRuntimeAuthority() {
  try {
    [runtimeInstallations, runtimeExecutor] = await Promise.all([
      api("/api/runtime/installations"),
      api("/api/runtime/executor"),
    ]);
  } catch {
    runtimeInstallations = [];
    runtimeExecutor = undefined;
  }
  renderRuntimeAuthority();
}
async function transitionExecutor(mode) {
  const installationId =
    mode === "local" ? $("runtime-installation-select").value : undefined;
  if (mode === "local" && !installationId)
    throw new Error("Pair and select a local runtime first.");
  const reason =
    mode === "local"
      ? "Owner selected the paired PostSteward local runtime"
      : "Owner returned execution authority to hosted PostSteward";
  const purpose =
    mode === "local" ? $("runtime-transition-purpose").value : "handoff";
  const input = {
    mode,
    reason,
    ...(purpose !== "handoff"
      ? {
          purpose,
          sourceInstallationId: $("runtime-source-installation").value.trim(),
          recoveryReviewSha256: $("runtime-recovery-review").value.trim(),
        }
      : {}),
    ...(installationId ? { installationId } : {}),
  };
  const review = await api("/api/runtime/executor/preview", input);
  if (review.status !== "preview") {
    const blockers = Array.isArray(review.blockers)
      ? review.blockers.join(", ")
      : "unknown blocker";
    throw new Error(`Executor transition is blocked: ${blockers}`);
  }
  const target =
    mode === "local" ? `local runtime ${installationId}` : "hosted PostSteward";
  const ok = window.confirm(
    `Move publishing execution to ${target} (${purpose})? This advances the authority generation and fences stale executors.`,
  );
  if (!ok) return;
  const applied = await api("/api/runtime/executor/apply", {
    ...input,
    expectedSha256: review.reviewSha256,
  });
  show(applied);
  await refresh();
}

function renderOAuth() {
  const form = $("oauth");
  const linkedin = linkedinConnectionPlan(
    form.elements.linkedinDestination?.value,
    form.elements.actorUrn?.value,
    oauthInfo?.providers?.linkedin,
  );
  form.elements.actorUrn.disabled = linkedin.actorDisabled;
  form.elements.actorUrn.required = linkedin.actorRequired;
  $("linkedin-actor-field").hidden = linkedin.actorDisabled;
  $("linkedin-connection-help").textContent = linkedin.help;
  for (const b of $("oauth-buttons").querySelectorAll(
    "button[data-provider]",
  )) {
    const configuration = oauthInfo?.providers?.[b.dataset.provider];
    b.disabled =
      b.dataset.provider === "linkedin"
        ? !linkedin.enabled
        : configuration?.available !== true;
    if (b.dataset.provider === "linkedin") b.textContent = linkedin.label;
  }
  $("oauth-status").textContent = oauthInfo
    ? `Provider status loaded.${oauthInfo.providers?.linkedin ? ` LinkedIn member app ${oauthInfo.providers.linkedin.memberAvailable ? "configured" : "not configured"}; PostSteward-managed Page app ${oauthInfo.providers.linkedin.organizationAvailable ? "configured" : "awaiting approval or configuration"}.` : ""}`
    : "Provider status unavailable. No connection capability is inferred.";
}
function renderRecovery() {
  const plan = recovery?.plan;
  $("recovery-status").textContent = recovery
    ? "Recovery status loaded."
    : "Recovery status unavailable.";
  $("recovery-actions").hidden = !plan;
  for (const id of [
    "recovery-execute",
    "recovery-reconcile",
    "recovery-resume",
    "recovery-undo",
    "recovery-cancel",
  ])
    $(id).disabled = true;
  let instruction = "";
  if (plan?.state === "prepared") {
    $("recovery-execute").disabled = false;
    $("recovery-cancel").disabled = false;
    instruction = `To restore, type RESTORE ${session.workspace}.`;
  }
  if (plan?.state === "armed") {
    $("recovery-reconcile").disabled = false;
    instruction =
      "The object restart must reconcile restored authority before any resume.";
  }
  if (plan?.state === "reconciled") {
    $("recovery-resume").disabled = false;
    if (plan.undoAvailable) $("recovery-undo").disabled = false;
    instruction = `To resume type RESUME ${session.workspace}. To undo type UNDO ${session.workspace}.`;
  }
  $("recovery-instruction").textContent = instruction;
}
async function refresh() {
  const status = await invoke("workspace_status");
  const local = status.executor?.executorMode === "local";
  const [
    accounts,
    projects,
    receipts,
    billing,
    profiles,
    grants,
    readiness,
    capabilities,
  ] = await Promise.all([
    invoke("accounts_list"),
    local
      ? Promise.resolve(status.preparationProjects || [])
      : invoke("projects_list"),
    local ? Promise.resolve([]) : invoke("receipts_list", { limit: 50 }),
    invoke("billing_status"),
    local ? Promise.resolve({ profiles: [] }) : invoke("automation_inspect"),
    api("/api/grants"),
    api("/readiness.json"),
    invoke("publishing_capabilities"),
  ]);
  sponsoredProject = status.sponsoredAutonomy?.project;
  paused = status.publishingPaused;
  $("local-delivery-note").hidden = !local;
  $("receipts").hidden = local;
  $("profiles").hidden = local;
  $("campaign").hidden = local;
  $("profile").hidden = local;
  $("publishing-heading").textContent = local
    ? "2. Create cloud editorial context"
    : "2. Create a publishing project";
  $("plan").textContent = "Your publishing workspace";
  $("workspace-plan").textContent =
    status.sponsoredAutonomy
      ? "No-charge Autonomous access for " + status.sponsoredAutonomy.project +
        " until " + new Date(status.sponsoredAutonomy.endsAt).toISOString()
    : status.plan === "advanced"
      ? "Autonomous workspace · reviewed automation and direct publishing"
      : status.plan === "professional" ? "Professional workspace · reviewed publishing and scheduling" : "Preview · check billing before connecting or publishing";
  $("pause").textContent = paused ? "Resume publishing" : "Pause publishing";
  const activeAccounts = accounts.filter((account) => account.active === true);
  const connectedProviders = new Set(
    activeAccounts.map((account) => account.provider),
  ).size;
  $("readiness").textContent =
    `You have ${activeAccounts.length} connected account(s) across ${connectedProviders} provider(s). Review your destination and exact copy before publishing.`;
  $("publishing-capabilities").textContent = JSON.stringify(
    capabilities,
    null,
    2,
  );
  try {
    oauthInfo = await api("/api/connections/oauth/status");
  } catch {
    oauthInfo = undefined;
  }
  try {
    recovery = await api("/api/recovery/status");
  } catch {
    recovery = undefined;
  }
  if (!session) {
    signInNotice("Your session expired. ");
    return;
  }
  renderOAuth();
  renderRecovery();
  await loadRuntimeAuthority();
  records("accounts", accounts, (r, a) => {
    line(r, `${a.alias} · ${a.provider}`, true);
    line(
      r,
      `${a.identity.username} · stable ${a.identity.id} · ${a.active ? "Connected" : "Disconnected"}${a.capabilities?.oauth ? " · OAuth" : " · manual"}${a.capabilities?.refresh ? " · refresh" : ""}${a.capabilities?.readback ? " · readback" : ""}`,
    );
    if (a.active)
      button(r, "Disconnect", async () => {
        show(
          await invoke("account_disconnect", {
            alias: a.alias,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      });
  });
  records("projects", projects, (r, p) => {
    line(r, p.name, true);
    line(r, p.accounts.join(", "));
  });
  preparationUI.setProjects(projects);
  preparationUI.setGrants(grants);
  preparationUI.setExecutor(local ? "local" : "hosted");
  for (const id of ["project-select", "profile-project"]) {
    const previous = $(id).value;
    $(id).replaceChildren(...projects.map((p) => new Option(p.name, p.id)));
    if (projects.some((p) => p.id === previous)) $(id).value = previous;
  }
  for (const id of ["account-select", "profile-account"]) {
    const previous = $(id).value;
    $(id).replaceChildren(
      ...accounts
        .filter((a) => a.active)
        .map((a) => new Option(`${a.alias} · ${a.provider}`, a.alias)),
    );
    if (accounts.some((a) => a.active && a.alias === previous))
      $(id).value = previous;
  }
  records("receipts", receipts, (r, d) => {
    line(r, `${d.provider} · ${d.account} · ${d.status}`, true);
    const partCount = d.publication?.parts?.length || 1;
    const completedParts = d.partIds?.length || (d.postId ? 1 : 0);
    line(
      r,
      `${new Date(d.dueAt).toLocaleString()} · ${d.publication?.type || "single"} ${completedParts}/${partCount} part${partCount === 1 ? "" : "s"} · ${d.reason || ""}`,
    );
    const copy = document.createElement("p");
    copy.textContent = d.text;
    r.append(copy);
    const providerUrl = d.url
      ? trustedExternal(d.url, providerPostHosts(d.provider))
      : undefined;
    if (providerUrl) {
      const link = document.createElement("a");
      link.href = providerUrl;
      link.textContent = "Provider post";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      r.append(link);
    }
    if (d.status === "pending_approval") {
      button(r, "Approve agent delivery", async () => {
        show(
          await invoke("delivery_approve", {
            delivery: d.id,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      });
      button(r, "Reject", async () => {
        show(
          await invoke("delivery_reject", {
            delivery: d.id,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      });
    }
    if (["scheduled", "waiting_container"].includes(d.status))
      button(r, "Cancel", async () => {
        show(
          await invoke("schedule_cancel", {
            delivery: d.id,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      });
    if (d.postId && d.status === "published_unverified")
      button(r, "Read back existing post", async () => {
        show(
          await invoke("receipt_recheck", {
            delivery: d.id,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      });
    if (d.postId)
      button(r, "Capture metrics", async () =>
        show(
          await invoke("metrics_capture", {
            delivery: d.id,
            idempotencyKey: key(),
          }),
        ),
      );
  });
  const billingRoot = $("billing-status");
  billingRoot.replaceChildren();
  if (billing.sandbox)
    line(
      billingRoot,
      "Stripe sandbox only. Test payments do not enable Advanced automation.",
    );
  const priceHeading = $("advanced-heading");
  const choice = $("plan-choice");
  function renderPrice() {
    if (!priceHeading) return;
    const professional = billing.professionalAvailable && choice?.value === "professional";
    const price = professional ? billing.professionalPrice : billing.price;
    priceHeading.textContent = (professional ? "Professional" : "Autonomous") + " · " +
      (price?.amount == null ? "GBP price to be confirmed" :
        new Intl.NumberFormat("en-GB", { style: "currency", currency: price.currency.toUpperCase() })
          .format(price.amount / 100) + " per month");
    const description = priceHeading.nextElementSibling;
    if (description?.tagName === "P") {
      description.textContent = professional
        ? "Review content, schedule approved posts and inspect receipts. Payment never grants posting authority by itself."
        : "Add reviewed source monitoring, inventory replenishment and spaced future delivery. Payment never grants posting authority by itself.";
    }
  }
  if (choice) {
    if (!billing.professionalAvailable) choice.value = "autonomous";
    else if (status.plan === "professional") choice.value = "professional";
    choice.onchange = () => {
      $("quote").hidden = true;
      $("quote").replaceChildren();
      renderPrice();
    };
  }
  renderPrice();
  const entitlement = billing.entitlement;
  const covered =
    !!entitlement && !entitlement.revoked && entitlement.until > Date.now();
  const paymentState = billing.attempt?.status;
  const summary = document.createElement("p");
  if (billing.recoveryPending)
    summary.textContent = "Billing recovery is pending. Refresh to reconcile existing Stripe records before another purchase.";
  else if (paymentState === "pending")
    summary.textContent = "Payment pending verification. Do not start another purchase.";
  else if (covered)
    summary.textContent = (billing.sandbox ? "Confirmed test access until " : "Confirmed access until ") +
      new Date(entitlement.until).toLocaleString();
  else if (paymentState === "failed")
    summary.textContent = "Payment was not completed. Inspect the existing payment before retrying.";
  else if (entitlement?.revoked)
    summary.textContent = "Access revoked. Manage the existing subscription before purchasing again.";
  else if (entitlement)
    summary.textContent = "The confirmed access period has ended.";
  else if (paymentState === "paid")
    summary.textContent = "Payment recorded. No current access period is confirmed.";
  else
    summary.textContent = billing.methods.checkout.available
      ? "No payment recorded. Subscription checkout is available."
      : "GBP price to be confirmed. New purchases are unavailable.";
  billingRoot.append(summary);
  if (billing.attempt || entitlement || billing.recoveryPending) {
    const receipt = {
      observedAt: new Date().toISOString(),
      sandbox: billing.sandbox,
      paymentStatus: paymentState || null,
      recoveryPending: !!billing.recoveryPending,
      quoteId: billing.attempt?.quote || null,
      checkoutSessionId: billing.attempt?.session || null,
      accessUntil: entitlement?.until || null,
      revoked: !!entitlement?.revoked,
      price: billing.price,
      webhookEvidence: billing.webhookEvidence || {
        available: false,
        events: [],
      },
      evidenceBoundary:
        "Payment state may be reconciled by refresh. Webhook events are a separate persisted ledger captured before that reconciliation; only non-null completedAt records completed processing. Latest 20 events only; replay is not established by this receipt.",
    };
    const details = document.createElement("details"),
      title = document.createElement("summary"),
      pre = document.createElement("pre");
    title.textContent = "Inspect billing receipt";
    pre.textContent = JSON.stringify(receipt, null, 2);
    details.append(title, pre);
    billingRoot.append(details);
  }
  $("subscribe").disabled =
    !billing.methods.checkout.available ||
    covered ||
    paymentState === "pending";
  $("portal").disabled = !billing.portalAvailable;
  if($("plan-choice")){
    $("plan-choice").hidden=!billing.professionalAvailable;
    $("spending-load").onclick=()=>action(()=>renderSpending($("spending-view"),api,action,navigateExternal));
  }
  $("profile-configure").disabled = status.plan !== "advanced";
  records("profiles", profiles.profiles, (r, p) => {
    line(r, p.id + " · " + (p.enabled ? "Running" : "Paused"), true);
    line(r, p.repository + " · " + (p.error || p.family));
    button(
      r,
      "Preview",
      async () => show(await invoke("automation_preview", { id: p.id })),
      status.plan !== "advanced",
    );
    button(
      r,
      p.enabled ? "Pause" : "Enable",
      async () => {
        show(
          await invoke(p.enabled ? "automation_pause" : "automation_enable", {
            id: p.id,
            idempotencyKey: key(),
          }),
        );
        await refresh();
      },
      !p.enabled && status.plan !== "advanced",
    );
  });
  records("grants", grants, (r, g) => {
    line(r, g.actor, true);
    line(r, (g.revoked_at ? "Revoked · " : "") + g.scopes);
    if (!g.revoked_at)
      button(r, "Revoke", async () => {
        await api("/api/grants", { id: g.id }, "DELETE");
        await refresh();
      });
  });
  renderOwnerSnapshot({
    accounts,
    receipts,
    profiles,
    grants,
    oauthInfo,
    recovery,
  });
  if (!session) {
    signInNotice("Your session expired. ");
    return;
  }
  renderWorkspaceTask({ accounts, projects, receipts, paused });
  if (local) {
    const guide = $("workspace-next-step");
    guide.querySelector("h2").textContent =
      "Your local machine owns publishing";
    guide.querySelector("p").textContent =
      "Prepare and review copy here, then import the approved variant on your paired machine. Inspect local schedules and receipts there; hosted controls do not represent local execution.";
    const link = guide.querySelector("a");
    link.href = "#release-preparation";
    link.textContent = "Prepare and review release copy";
  }
  const firstLoad = $("workspace-content").hidden;
  $("workspace-content").hidden = false;
  $("workspace-next-step").hidden = false;
  $("pause").hidden = false;
  $("session-notice").textContent = "Workspace data updated.";
  if (firstLoad) document.dispatchEvent(new Event("workspace-ready"));
  document.dispatchEvent(new Event("workspace-updated"));
}
for (const b of $("oauth-buttons").querySelectorAll("button[data-provider]"))
  b.onclick = () =>
    action(async () => {
      const form = new FormData($("oauth"));
      const alias = form.get("alias");
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(alias))
        throw new Error("Choose an account alias first.");
      const provider = b.dataset.provider;
      const linkedin = linkedinConnectionPlan(
        form.get("linkedinDestination"),
        form.get("actorUrn"),
        oauthInfo?.providers?.linkedin,
      );
      const started = await api(`/api/connections/oauth/${provider}/start`, {
        alias,
        returnPath: "/app",
        ...(provider === "linkedin" ? linkedin.payload : {}),
      });
      navigateExternal(started.authorizationUrl, oauthHosts(provider));
    });
$("oauth").elements.actorUrn.addEventListener("input", renderOAuth);
$("oauth").elements.linkedinDestination.addEventListener("change", renderOAuth);
for (const id of [
  "connection",
  "project",
  "campaign",
  "delivery",
  "grant",
  "profile",
  "recovery-prepare",
])
  $(id).onsubmit = (e) => {
    e.preventDefault();
    const form = e.currentTarget,
      fd = new FormData(form);
    action(async () => {
      if (id === "connection") {
        try {
          const input = {
            alias: fd.get("alias"),
            provider: fd.get("provider"),
            accessToken: fd.get("accessToken"),
            ...(fd.get("expiry")
              ? { expiresAt: new Date(fd.get("expiry")).getTime() }
              : {}),
            ...(fd.has("funding") ? { funding: "customer_app" } : {}),
          };
          show(await api("/api/connections/import", input));
          await refresh();
        } finally {
          form.elements.accessToken.value = "";
        }
      }
      if (id === "project") {
        show(
          await invoke(
            runtimeExecutor?.executorMode === "local" ||
            (sponsoredProject && sponsoredProject === fd.get("id"))
              ? "preparation_project_put"
              : "project_put",
            {
              id: fd.get("id"),
              name: fd.get("name"),
              accounts: fd
                .get("accounts")
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
              idempotencyKey: key(),
            },
          ),
        );
        await refresh();
      }
      if (id === "campaign") {
        const draftRevision = campaignDraftRevision;
        selectedCampaign = undefined;
        $("delivery").hidden = true;
        $("campaign-preview").hidden = true;
        const campaign = await invoke("campaign_create", {
          project: fd.get("project"),
          text: { [fd.get("alias")]: fd.get("text") },
          idempotencyKey: key(),
        });
        await invoke("campaign_validate", { campaign: campaign.id });
        if (draftRevision !== campaignDraftRevision) {
          show(
            "Your draft changed during validation. Validate the current copy before opening delivery review.",
          );
          return;
        }
        selectedCampaign = campaign;
        $("campaign-preview").hidden = false;
        $("campaign-preview").textContent = selectedCampaign.publications
          ? Object.entries(selectedCampaign.publications)
              .map(
                ([alias, publication]) =>
                  `${alias} · ${publication.type} · ${publication.parts.length} part${publication.parts.length === 1 ? "" : "s"}\n` +
                  publication.parts
                    .map(
                      (part) =>
                        `[${part.index}/${publication.parts.length}] ${part.text}`,
                    )
                    .join("\n\n"),
              )
              .join("\n\n")
          : Object.entries(selectedCampaign.text)
              .map(([alias, text]) => `${alias}\n${text}`)
              .join("\n\n");
        $("delivery").hidden = false;
        show(
          "Campaign stored and validated. Review the exact copy before submitting.",
        );
        workspaceLayout.openDelivery();
      }
      if (id === "delivery") {
        const at = fd.get("at");
        show(
          await invoke(at ? "schedule_create" : "publish_now", {
            campaign: selectedCampaign.id,
            idempotencyKey: key(),
            ...(at
              ? {
                  at,
                  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                }
              : {}),
          }),
        );
        await refresh();
      }
      if (id === "grant") {
        const grant = await api("/api/grants", {
          scopes: fd.getAll("scope"),
          hours: Number(fd.get("hours")),
        });
        $("token").hidden = false;
        $("token").textContent = grant.token;
        await refresh();
      }
      if (id === "profile") {
        show(
          await invoke("automation_configure", {
            id: fd.get("id"),
            project: fd.get("project"),
            repository: fd.get("repository"),
            branch: fd.get("branch"),
            path: fd.get("path"),
            templates: { [fd.get("alias")]: fd.get("template") },
            family: fd.get("family"),
            intervalMinutes: Number(fd.get("interval")),
            minSpacingMinutes: Number(fd.get("spacing")),
            idempotencyKey: key(),
          }),
        );
        await refresh();
      }
      if (id === "recovery-prepare") {
        const at = new Date(fd.get("at"));
        if (!Number.isFinite(at.getTime()))
          throw new Error("Choose a valid recovery target.");
        show(
          await api("/api/recovery/prepare", {
            at: at.toISOString(),
            reason: fd.get("reason"),
          }),
        );
        $("recovery-confirmation").value = "";
        await refresh();
      }
    });
  };
function currentPlan() {
  if (!recovery?.plan) throw new Error("No recovery plan is available.");
  return recovery.plan;
}
$("recovery-execute").onclick = () =>
  action(async () => {
    const p = currentPlan();
    show(
      await api("/api/recovery/execute", {
        id: p.id,
        digest: p.digest,
        execute: true,
        confirmation: $("recovery-confirmation").value,
      }),
    );
    await refresh();
  });
$("recovery-reconcile").onclick = () =>
  action(async () => {
    const p = currentPlan();
    show(
      await api("/api/recovery/reconcile", {
        id: p.id,
        digest: p.digest,
        reconcile: true,
      }),
    );
    await refresh();
  });
$("recovery-resume").onclick = () =>
  action(async () => {
    const p = currentPlan();
    show(
      await api("/api/recovery/resume", {
        id: p.id,
        digest: p.digest,
        resume: true,
        confirmation: $("recovery-confirmation").value,
      }),
    );
    await refresh();
  });
$("recovery-undo").onclick = () =>
  action(async () => {
    const p = currentPlan();
    show(
      await api("/api/recovery/undo", {
        id: p.id,
        digest: p.digest,
        undo: true,
        confirmation: $("recovery-confirmation").value,
      }),
    );
    await refresh();
  });
$("recovery-cancel").onclick = () =>
  action(async () => {
    const p = currentPlan();
    show(
      await api("/api/recovery/cancel", {
        id: p.id,
        digest: p.digest,
        cancel: true,
      }),
    );
    await refresh();
  });
$("refresh").onclick = () =>
  action(() => (session ? refresh() : openWorkspace()));
$("pause").onclick = () =>
  action(async () => {
    show(
      await invoke("publishing_pause", {
        paused: !paused,
        idempotencyKey: key(),
      }),
    );
    await refresh();
  });
$("signout").onclick = () =>
  action(async () => {
    await api("/auth/logout", {});
    location.assign("/");
  });
$("export").onclick = () =>
  action(async () => {
    const data = await invoke("workspace_export");
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "publishing-workspace.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
$("subscribe").onclick = () =>
  action(async () => {
    const selected = $("plan-choice")?.value;
    $("quote").hidden = true;
    $("quote").replaceChildren();
    const q = await invoke("billing_quote", {
      mode: "subscription",
      ...($("plan-choice")?.value==="professional" ? {plan:"professional"}:{}),
      idempotencyKey: key(),
    });
    if (selected !== $("plan-choice")?.value) return;
    $("quote").hidden = false;
    $("quote").replaceChildren(
      document.createTextNode(
        `${q.plan==="professional"?"Professional":"Autonomous"} · ${new Intl.NumberFormat("en-GB", { style: "currency", currency: q.currency.toUpperCase() }).format(q.amount / 100)} per workspace per month. Automatically renews. ${q.tax} Quote expires ${new Date(q.expires).toLocaleString("en-GB")}. `,
      ),
    );
    if (q.merchantNotice) {
      const notice = document.createElement("p");
      notice.textContent = q.merchantNotice;
      $("quote").append(notice);
    }
    button($("quote"), "Continue to Stripe", async () => {
      const checkout = await invoke("billing_checkout", {
        quote: q.id,
        idempotencyKey: key(),
      });
      navigateExternal(checkout.url, ["checkout.stripe.com"]);
    });
  });
$("portal").onclick = () =>
  action(async () => {
    const p = await invoke("billing_portal", { idempotencyKey: key() });
    navigateExternal(p.url, ["billing.stripe.com"]);
  });
$("runtime-use-local").onclick = () =>
  action(async () => transitionExecutor("local"));
$("runtime-use-hosted").onclick = () =>
  action(async () => transitionExecutor("hosted"));
$("webmcp-check").onclick = () =>
  action(async () => {
    $("webmcp-observation").hidden = true;
    const observation = await checkNativeWebMCP(session.workspace);
    $("webmcp-observation").textContent = JSON.stringify(observation, null, 2);
    $("webmcp-observation").hidden = false;
  });
$("webmcp-status").textContent = document.modelContext?.registerTool
  ? "This browser exposes WebMCP. Sign in to register and check workspace tools."
  : "Native WebMCP is not available in this browser.";
function signInNotice(prefix = "") {
  $("signout").hidden = true;
  $("session-notice").replaceChildren(document.createTextNode(prefix));
  const a = document.createElement("a");
  const returnPath = runtimePairingParams()
    ? location.pathname + location.search
    : "/app";
  a.href = "/auth/login?return=" + encodeURIComponent(returnPath);
  if (returnPath === "/app" && location.search === "?campaign=ps_receipts_20261229")
    a.href += "&campaign=ps_receipts_20261229";
  a.textContent = "Sign in to open your workspace";
  $("session-notice").append(a);
}
async function openWorkspace() {
  try {
    $("session-notice").textContent = "Loading workspace…";
    session = await api("/api/session");
    sessionExpired = false;
    $("signout").hidden = false;
    $("session-notice").textContent = "Workspace " + session.workspace;
    await prepareRuntimePairing();
    const help = await api("/help.json");
    try {
      const registered = await registerWebMCP(help, invoke, session.scopes);
      $("webmcp-status").textContent = registered.available
        ? `${registered.count} browser agent tools registered. Live execution has not yet been checked.`
        : "Remote MCP and HTTP are available. Native WebMCP is not available in this browser.";
      $("webmcp-check").disabled = !registered.available;
    } catch {
      $("webmcp-status").textContent =
        "Native WebMCP registration failed. Workspace controls remain available.";
    }
    await refresh();
    const params = new URL(location.href).searchParams;
    if (params.get("connected"))
      show(
        `${params.get("connected")} OAuth completed. Verify the stable account identity before publishing.`,
      );
    else if (params.get("connection") === "denied")
      show(
        "Provider authorisation was declined. No connection was created.",
        true,
      );
    if (params.has("connected") || params.has("connection"))
      history.replaceState(null, "", "/app");
  } catch (e) {
    $("session-notice").replaceChildren();
    if (e.status === 401 || sessionExpired)
      signInNotice(sessionExpired ? "Your session expired. " : "");
    else if (!session) {
      $("session-notice").textContent =
        "Workspace access could not be checked. Use Refresh to try again when your connection is available. ";
      signInNotice($("session-notice").textContent);
    } else
      $("session-notice").textContent =
        "Signed in, but workspace data could not be loaded. Refresh to inspect current state.";
    show(e.message, true);
  }
}
await openWorkspace();
