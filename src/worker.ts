import { assertSponsoredReadback, currentSponsor, permits, sponsorMeter, matchesRefresh, matchesSource, matchesDelivery, matchesPolicy, type Sponsorship } from "./sponsored.ts";
import { chatGPTAuth } from "./chatgpt.ts";
import { ownerTest, trialActive, testActor, nativeTestActor } from "./owner-test.ts";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  authenticate,
  callback,
  grants,
  isAuthorized,
  login,
  logout,
} from "./auth.ts";
import {enforced,meter,spending} from "./commercial.ts";
import {checkoutAllowance,offer,closeStoppedOrder} from "./allowance.ts";
import { Billing, billingLifecycle, stripeWebhook, subscriptionWake, recoverIdleSubscriptions } from "./billing.ts";
import {
  digest,
  errorResponse,
  explicitTime,
  Fault,
  json,
  requireValue,
} from "./common.ts";
import { help, openapi } from "./discovery.ts";
import {
  EffectLedgerProviders,
  setWorkspaceQuarantine,
  workspaceQuarantined,
} from "./effects.ts";
import { Engine } from "./engine.ts";
import { threadsReplyReader } from "./threads-reply-reader.ts";
import { credentialRoots, unseal } from "./crypto.ts";
import type { Credential } from "./providers.ts";
import { readGitHubSource, readPreparationEvidence } from "./github-sources.ts";
import { byName } from "./operations/catalog.ts";
import { fundingGuard } from "./provider-funding.ts";
import { SocialProviders } from "./providers.ts";
import {
  completeProviderOAuth,
  oauthConfiguration,
  ProviderOAuthConnections,
  providerOAuthSuccess,
  startProviderOAuth,
} from "./provider-oauth.ts";
import { demandFreshOwner, ownerAuthority } from "./owner-proof.ts";
import { Pilot } from "./pilot.ts";
import { invalidateRestoredAuthority } from "./recovery-local.ts";
import { captureRecoveryBookmarks } from "./recovery-pitr.ts";
import {
  armRecoveryPlan,
  releaseRecoveryGate,
  assertRecoveryCanResume,
  prepareRecoveryPlan,
  rearmRecoveryPlanForUndo,
  reconcileRecoveryPlan,
  recoveryStatus,
  requireRecoveryPlan,
} from "./recovery.ts";
import { mcp } from "./mcp.ts";
import { releaseReadiness } from "./readiness.ts";
import { demandRecoveryConfirmation } from "./recovery-confirmation.ts";
import { SQLiteStore } from "./store.ts";
import {
  boundedBody,
  expireIdentity,
  limitEdge,
  limitWorkspace,
} from "./security.ts";
import type { Account, Actor, Delivery, Env } from "./types.ts";
import {
  registerProviderIdentity,
  threadsDeleteCallback,
  threadsDeleteStatus,
  threadsUninstallCallback,
} from "./threads-callbacks.ts";
import { handleRuntimeRelay } from "./runtime-relay.ts";
import {
  approveRuntimePairing,
  authenticateRuntime,
  claimRuntimePairing,
  executorExternalBlockers,
  executorStatus,
  inspectRuntimePairing,
  listRuntimeInstallations,
  renewExecutorLease,
  requireHostedExecutor,
  revokeRuntimeInstallation,
  selfFenceLocalExecutor,
  setExecutor,
  startRuntimePairing,
} from "./runtime-coordination.ts";

import {
  bridgeOperation,
  claimCommand,
  authorizeCommand,
  completeCommand,
  commandCompletionSchema,
  runtimeOperations,
  hostedRuntimeOperations,
} from "./runtime-bridge.ts";

const runtimePairingStartSchema = z.strictObject({
  installationId: z.uuid(),
  label: z.string().min(1).max(120),
  platform: z.string().min(1).max(160),
  runtimeVersion: z.string().min(1).max(80),
  sourceRevision: z.string().min(1).max(120).optional(),
});
const runtimePairingApproveSchema = z.strictObject({
  pairingId: z.uuid(),
  userCode: z.string().regex(/^[A-Za-z2-9]{8}$/),
});
const runtimeHeartbeatSchema = z.strictObject({
  authorityGeneration: z.number().int().min(1),
});
const runtimeSelfFenceSchema = z.strictObject({
  authorityGeneration: z.number().int().min(1),
  reason: z.string().min(3).max(240),
});
const runtimeExecutorSchema = z.strictObject({
  mode: z.enum(["hosted", "local"]),
  installationId: z.uuid().optional(),
  reason: z.string().min(3).max(240),
  purpose: z.enum(["handoff", "migrate", "recover"]).optional(),
  sourceInstallationId: z.uuid().optional(),
  recoveryReviewSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const runtimeExecutorApplySchema = runtimeExecutorSchema.extend({
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const runtimeRevokeSchema = z.strictObject({
  installationId: z.uuid(),
});
const runtimeRelaySchema = z.strictObject({
  action: z.enum([
    "account",
    "container_create",
    "container_status",
    "publish",
    "verify",
    "metrics",
  ]),
  authorityGeneration: z.number().int().min(1).optional(),
  bridgeCommandId: z.uuid().optional(),
  provider: z.enum(["x", "threads", "linkedin"]),
  accountId: z.string().min(1).max(256),
  accountAlias: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,100}$/)
    .optional(),
  bindingVersion: z.number().int().positive().optional(),
  effectId: z.string().min(8).max(180).optional(),
  campaign: z.string().min(1).max(160).optional(),
  text: z.string().min(1).max(12500).optional(),
  textDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  replyToId: z.string().min(1).max(256).optional(),
  containerId: z.string().min(1).max(256).optional(),
  postId: z.string().min(1).max(256).optional(),
});

const connectionSchema = z.strictObject({
  alias: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  provider: z.enum(["x", "threads", "linkedin"]),
  accessToken: z.string().min(10).max(4096),
  expiresAt: z.number().optional(),
  funding: z.literal("customer_app").optional(),
});
const recoveryPrepareSchema = z.strictObject({
  at: z.string().max(80),
  reason: z.string().min(3).max(240),
});
const recoveryActionBase = {
  id: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
};
const recoveryExecuteSchema = z.strictObject({
  ...recoveryActionBase,
  execute: z.literal(true),
  confirmation: z.string().max(200),
});
const recoveryReconcileSchema = z.strictObject({
  ...recoveryActionBase,
  reconcile: z.literal(true),
});
const recoveryResumeSchema = z.strictObject({
  ...recoveryActionBase,
  resume: z.literal(true),
  confirmation: z.string().max(200),
});
const recoveryUndoSchema = z.strictObject({
  ...recoveryActionBase,
  undo: z.literal(true),
  confirmation: z.string().max(200),
});
const recoveryCancelSchema = z.strictObject({
  ...recoveryActionBase,
  cancel: z.literal(true),
});
const riskReducingOperations = new Set([
  "account_disconnect",
  "schedule_cancel",
  "publishing_pause",
  "automation_pause",
  "autonomy_pause",
  "model_disconnect",
  "preparation_reject",
]);

type PitrStorage = DurableObjectStorage & {
  getCurrentBookmark?: () => Promise<string>;
  getBookmarkForTime?: (timestamp: number | Date) => Promise<string>;
  onNextSessionRestoreBookmark?: (bookmark: string) => Promise<string>;
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  requireValue(
    result.success,
    "INVALID_INPUT",
    "Inputs do not match the documented recovery form.",
  );
  return result.data;
}

export class Workspace extends DurableObject<Env> {
  private store: SQLiteStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new SQLiteStore(ctx.storage);
  }
  // Serialise the final local read and the index write, never provider I/O.
  // Catch inside the gate so an unavailable index does not reset the object.
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        return { ok: true as const, value: await fn() };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  private async indexCurrent(workspace: string, alias: string) {
    await this.exclusive(async () => {
      const current = this.store.get<Account>("account:" + alias);
      if (current?.active)
        await registerProviderIdentity(this.env.IDENTITY, {
          provider: current.provider,
          identityId: current.identity.id,
          workspace,
          alias,
        });
      else
        await this.env.IDENTITY.prepare(
          "DELETE FROM provider_identity_bindings WHERE workspace=? AND alias=?",
        )
          .bind(workspace, alias)
          .run();
    });
  }
  private async wake(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }
  private pitr(requireRestore = false) {
    const storage = this.ctx.storage as PitrStorage;
    requireValue(
      typeof storage.getCurrentBookmark === "function" &&
        typeof storage.getBookmarkForTime === "function" &&
        (!requireRestore ||
          typeof storage.onNextSessionRestoreBookmark === "function"),
      "RECOVERY_PITR_UNAVAILABLE",
      "Point-in-time recovery is unavailable in this Durable Object runtime.",
      501,
    );
    return storage;
  }
  private services(workspace: string, actor?: Actor, sponsor?: Sponsorship | null, recheckId?: string) {
    const known = this.store.get<string>("workspace");
    requireValue(
      !known || known === workspace,
      "WORKSPACE_MISMATCH",
      "Object identity mismatch.",
      403,
    );
    if (!known) this.store.put("workspace", workspace);
    const billing = new Billing(this.store, this.env, workspace, undefined,
      commit => this.exclusive(commit));
    const standardFunding = fundingGuard(
        this.env.IDENTITY,
        workspace,
        actor ? { kind: "interactive", actor } : { kind: "background" },this.env,
      );
    const baseProviders = new SocialProviders(fetch, this.env.LINKEDIN_VERSION, standardFunding);
    // No workspace-wide subsidy. Only an exact delivery or bound OAuth refresh
    // may opt in. All other work retains the ordinary provider funding guard.
    const scopedProviders = sponsor && new SocialProviders(fetch,this.env.LINKEDIN_VERSION,
      async (url,method,initiator,effect) => {
        const target=new URL(url);
        if(sponsor && target.hostname==="graph.threads.net" &&
          (method==="POST" || (method==="GET" && /^\/v1\.0\/(me|[0-9]+)$/.test(target.pathname)))){
          if(method==="POST"){
            const policy=this.store.get<import("./autonomy.ts").StandingAuthority>("autonomy:"+sponsor.project);
            requireValue(policy?.enabled && policy.sponsoredStart===sponsor.starts && matchesPolicy(sponsor,policy) &&
              matchesDelivery(sponsor,effect) && policy.revision===effect?.standing?.revision &&
              (target.pathname==="/v1.0/"+sponsor.identity+"/threads" ||
               target.pathname==="/v1.0/"+sponsor.identity+"/threads_publish"),
              "SPONSOR_SCOPE","The publication does not match this sponsored run.",403);
          }
          await sponsorMeter(this.env,sponsor,"provider");
          // The standing policy can change during a credential read or D1 reservation.
          // This scope belongs only to receipt recovery, never the original alarm.
          if (recheckId !== undefined && method === "GET") {
            const receipt = assertSponsoredReadback(sponsor, this.store, recheckId);
            requireValue(target.pathname === "/v1.0/" + receipt.postId,
              "SPONSOR_SCOPE", "The recorded post has changed.", 403);
          }
          if(method==="POST" && target.pathname.endsWith("/threads_publish")){
            await sponsorMeter(this.env,sponsor,"deliveries");
            const current=this.store.get<import("./autonomy.ts").StandingAuthority>("autonomy:"+sponsor.project);
            requireValue(current?.enabled && current.revision===effect?.standing?.revision &&
              current.window && Date.now()<current.window.endsAt &&
              !this.store.get("paused") && this.env.PUBLISHING_PAUSED!=="true",
              "SPONSOR_SCOPE","Standing authority ended before publication.",403);
          }
          return;
        }
        await standardFunding(url,method,initiator,effect);
      });
    const providers = new EffectLedgerProviders(
      baseProviders,
      this.env.IDENTITY,
      workspace,
      Date.now,
      { release: this.env.RELEASE_SHA },
    );
    const authorized = (actor: Actor) => isAuthorized(actor, this.env);
    const engine = new Engine(this.store, this.env, providers, {
      sponsor,
      sponsoredProviders: scopedProviders
        ? new EffectLedgerProviders(scopedProviders, this.env.IDENTITY, workspace, Date.now,
            { release: this.env.RELEASE_SHA, sponsored: true })
        : undefined,
      wake: (at) => this.wake(at),
      authorized,
      source: async (profile) => {await meter(this.env,workspace,"source");return readGitHubSource(profile, this.env, workspace)},
      preparationEvidence: async (selection, job) => {
        if (sponsor && selection.repository === sponsor.repository && matchesSource(sponsor, this.store, job))
          await sponsorMeter(this.env, sponsor, "source");
        else await meter(this.env,workspace,"source");
        return readPreparationEvidence(selection, this.env, workspace)},
      beforeModel:()=>meter(this.env,workspace,"model"),
      billing,
      engagementReader: threadsReplyReader(async (alias) => {
        const account = this.store.get<Account>("account:" + alias);
        requireValue(
          account?.active &&
            account.provider === "threads" &&
            account.capabilities?.readback === true,
          "THREADS_READ_AUTHORITY_REQUIRED",
          "Account has no active Threads read authority.",
          403,
        );
        const sealed = await unseal<Credential>(
          account.secret,
          credentialRoots(this.env),
          workspace + ":" + alias,
        );
        requireValue(
          typeof sealed.accessToken === "string" &&
            sealed.accessToken.length > 0,
          "THREADS_READ_AUTHORITY_REQUIRED",
          "Threads token unavailable.",
          403,
        );
        await meter(this.env,workspace,"provider");
        return sealed.accessToken;
      }),
    });
    const pilot = new Pilot(
      this.store,
      this.env,
      engine,
      providers,
      authorized,
    );
    const oauth = new ProviderOAuthConnections(
      this.store,
      this.env,
      baseProviders,
      Date.now,
      fetch,
      (account) => {
        if (!sponsor || !scopedProviders || account.provider !== "threads") return baseProviders;
        // Active sponsorship excludes a paid period. Do not rotate another
        // Threads credential when its identity probe has no funding.
        requireValue(matchesRefresh(sponsor, this.store, account),
          "SERVICE_LIMIT", "No active paid capacity for this connection.", 402);
        return scopedProviders;
      },
    );
    return { billing, engine, pilot, oauth };
  }
  private async schedule(engine: Engine, oauth: ProviderOAuthConnections) {
    const workspace = this.store.get<string>("workspace");
    const current = billingLifecycle(this.store);
    if (!workspace || !current()) return;
    const executor = await executorStatus(this.env.IDENTITY, workspace);
    if (!current()) return;
    const refresh = subscriptionWake(this.store);
    if (refresh !== undefined) await this.wake(refresh);
    if (!current()) return;
    if (executor.executorMode === "hosted") await engine.scheduleNext();
    if (!current()) return;
    const nextOAuth = oauth.nextWake();
    // Preparation is cloud editorial work, independent of the publishing executor.
    await engine.preparation.scheduleNext();
    if (current() && nextOAuth !== undefined)
      await this.wake(Math.max(Date.now() + 1000, nextOAuth));
  }
  private ownerOnly(actor: Actor) {
    requireValue(
      !actor.grant && actor.scopes.includes("admin"),
      "OWNER_SESSION_REQUIRED",
      "Workspace recovery is restricted to the signed-in owner.",
      403,
    );
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const data = (await request.json()) as {
        workspace: string;
        actor: Actor;
        name: string;
        input: unknown;
        readbackSponsor?: number | null;
        payment?: { url: string; headers: Record<string, string> };
        runtime?: {
          workspace: string;
          installationId: string;
          tokenHash: string;
        };
      };
      requireValue(
        typeof data.workspace === "string",
        "WORKSPACE_REQUIRED",
        "Workspace is required.",
        400,
      );
      const path = new URL(request.url).pathname;
      if (path === "/runtime/relay") {
        requireValue(
          data.runtime &&
            data.runtime.workspace === data.workspace &&
            typeof data.runtime.installationId === "string",
          "RUNTIME_INTERNAL_AUTH_REQUIRED",
          "Authenticated runtime context is required.",
          403,
        );
        return json(
          await handleRuntimeRelay(
            this.store,
            this.env,
            data.workspace,
            data.runtime,
            data.input as any,
          ),
        );
      }
      if (path === "/runtime/bindings") {
        const accounts = this.store
          .list<Account>("account:")
          .filter((account) => account.active)
          .map(({ secret, ...account }) => account);
        return json({
          schemaVersion: 1,
          accounts,
          boundary:
            "Non-secret verified account bindings only. Provider credentials are never returned to a local runtime.",
        });
      }
      if (path === "/runtime/executor/preflight") {
        this.ownerOnly(data.actor);
        const input = data.input as { mode?: unknown };
        const actionable = this.store
          .list<Delivery>("delivery:")
          .filter((delivery) =>
            [
              "pending_approval",
              "scheduled",
              "executing",
              "waiting_container",
            ].includes(delivery.status),
          );
        const enabledProfiles = this.store
          .list<any>("profile:")
          .filter((profile) => profile?.enabled === true);
        const enabledAutonomy = this.store
          .list<any>("autonomy:")
          .filter((policy) => policy?.enabled === true);
        const blockers =
          input.mode === "local"
            ? [
                ...(actionable.length ? ["hosted_actionable_deliveries"] : []),
                ...(enabledProfiles.length
                  ? ["hosted_advanced_profiles_enabled"]
                  : []),
                ...(enabledAutonomy.length
                  ? ["hosted_autonomous_projects_enabled"]
                  : []),
              ]
            : [];
        return json({
          schemaVersion: 1,
          ready: blockers.length === 0,
          blockers,
          actionableDeliveryCount: actionable.length,
          enabledAdvancedProfileCount: enabledProfiles.length,
          enabledAutonomousProjectCount: enabledAutonomy.length,
          boundary:
            "Read-only executor-transition preflight. No provider, schedule or authority mutation occurs.",
        });
      }
      // Stripe reaches this only through the Worker's verified webhook route.
      // It intentionally has no user Actor envelope, so preserve the original
      // actorless internal reconciliation contract. A quarantined event stays
      // incomplete in D1 and receives non-2xx so Stripe can retry it later.
      if (path === "/billing/reconcile" || path === "/billing/wake") {
        const current = billingLifecycle(this.store);
        const control = await workspaceQuarantined(
          this.env.IDENTITY,
          data.workspace,
        );
        if (!current() || control.quarantined)
          return json(
            {
              error: {
                code: "RECOVERY_QUARANTINED",
                message:
                  "Billing reconciliation waits until recovery quarantine clears.",
              },
            },
            503,
          );
        if (path === "/billing/wake") {
          const eligible = this.store.get("workspace") === data.workspace &&
            subscriptionWake(this.store) !== undefined;
          if (eligible) await this.wake(Date.now() + 60000);
          return json({ eligible });
        }
        const { engine, billing, oauth } = this.services(data.workspace);
        const active = billingLifecycle(this.store);
        await billing.reconcile();
        requireValue(active(), "BILLING_RECOVERY_CHANGED", "Workspace changed during reconciliation.", 409);
        await this.schedule(engine, oauth);
        return json({ reconciled: true });
      }
      if (path === "/provider/threads-callback") {
        const input = data.input as {
          provider?: unknown;
          identityId?: unknown;
          action?: unknown;
          alias?: unknown;
          requestId: string;
        };
        requireValue(
          /^[a-f0-9]{64}$/.test(input.requestId) &&
            input.provider === "threads" &&
            typeof input.identityId === "string" &&
            input.identityId.length >= 1 &&
            input.identityId.length <= 256 &&
            ["uninstall", "delete"].includes(String(input.action)) &&
            (input.alias === undefined ||
              (typeof input.alias === "string" &&
                /^[A-Za-z0-9_-]{1,100}$/.test(input.alias))),
          "THREADS_CALLBACK_INVALID",
          "Threads callback request is invalid.",
          400,
        );
        return await this.exclusive(async () => {
          const key = "threads-callback:" + input.requestId;
          const saved = this.store.get<{
            aliases: string[];
            complete: boolean;
          }>(key);
          if (saved?.complete)
            return json({
              matched: saved.aliases.length,
              aliases: saved.aliases,
            });
          const possible = this.store
            .list<Account>("account:")
            .filter(
              (a) =>
                a.provider === "threads" && a.identity.id === input.identityId,
            );
          const targets = saved?.aliases ?? possible.map((a) => a.alias);
          if (!saved && targets.length)
            this.store.put(key, { aliases: targets, complete: false });
          const accounts = possible.filter((a) => targets.includes(a.alias));
          if (accounts.length) {
            const { engine, oauth } = this.services(data.workspace);

            for (const account of accounts) {
              const actor: Actor = {
                workspace: data.workspace,
                id: "threads-meta-callback",
                scopes: ["admin"],
              };
              if (account.active)
                await engine.run(
                  "account_disconnect",
                  {
                    alias: account.alias,
                    idempotencyKey:
                      "threads-meta-" +
                      (
                        await digest({
                          requestId: input.requestId,
                          action: input.action,
                          identity: input.identityId,
                          alias: account.alias,
                        })
                      ).slice(0, 32),
                  },
                  actor,
                );
              this.store.delete("oauth-attempt:" + account.alias);
              await oauth.afterDisconnect(account.alias);

              if (input.action === "delete") {
                const tombstone =
                  "deleted:" +
                  (
                    await digest({
                      provider: "threads",
                      identity: input.identityId,
                    })
                  ).slice(0, 24);
                const current = this.store.get<Account>(
                  "account:" + account.alias,
                );
                if (current) {
                  current.identity = { id: tombstone, username: "deleted" };
                  this.store.put("account:" + account.alias, current);
                }
                for (const entry of this.store.entries("delivery:")) {
                  const delivery = entry.value as Delivery;
                  if (
                    delivery.provider === "threads" &&
                    delivery.account === account.alias &&
                    delivery.identity.id === input.identityId
                  ) {
                    delivery.identity = { id: tombstone, username: "deleted" };
                    delete delivery.metrics;
                    delete delivery.postId;
                    delete delivery.url;
                    this.store.put(entry.key, delivery);
                  }
                }
              }
            }
          }
          // Conditional removal protects an alias now owned by a different identity.
          await this.env.IDENTITY.prepare(
            "DELETE FROM provider_identity_bindings WHERE provider='threads' AND identity_id=? AND workspace=?",
          )
            .bind(input.identityId, data.workspace)
            .run();
          if (targets.length)
            this.store.put(key, { aliases: targets, complete: true });
          return json({ matched: targets.length, aliases: targets });
        });
      }

      requireValue(
        data.actor?.workspace === data.workspace,
        "WORKSPACE_MISMATCH",
        "Authenticated workspace is required.",
        403,
      );
      const known = this.store.get<string>("workspace");
      limitWorkspace(this.store, this.env.WORKSPACE_REQUEST_LIMIT);

      if (path === "/recovery/bookmarks") {
        this.ownerOnly(data.actor);
        requireValue(
          known === data.workspace,
          "RECOVERY_WORKSPACE_UNINITIALIZED",
          "Recovery requires an existing initialized workspace.",
          409,
        );
        const control = await workspaceQuarantined(
          this.env.IDENTITY,
          data.workspace,
        );
        requireValue(
          control.quarantined,
          "RECOVERY_NOT_QUARANTINED",
          "Quarantine the workspace before reading recovery bookmarks.",
          409,
        );
        const targetTime = (data.input as { targetTime?: unknown })?.targetTime;
        requireValue(
          typeof targetTime === "number" && Number.isFinite(targetTime),
          "RECOVERY_TARGET_INVALID",
          "Recovery target is invalid.",
        );
        const storage = this.pitr();
        const { preRestoreBookmark, targetBookmark } =
          await captureRecoveryBookmarks(storage, targetTime);
        return json({ preRestoreBookmark, targetBookmark });
      }
      if (path === "/recovery/restore") {
        this.ownerOnly(data.actor);
        requireValue(
          known === data.workspace,
          "RECOVERY_WORKSPACE_UNINITIALIZED",
          "Recovery requires an existing initialized workspace.",
          409,
        );
        const input = data.input as { id?: string; digest?: string };
        const plan = await requireRecoveryPlan(this.env.IDENTITY, {
          id: input.id || "",
          digest: input.digest || "",
          workspace: data.workspace,
          actor: data.actor.id,
          states: ["prepared"],
        });
        const control = await workspaceQuarantined(
          this.env.IDENTITY,
          data.workspace,
        );
        requireValue(
          control.quarantined,
          "RECOVERY_NOT_QUARANTINED",
          "Recovery quarantine changed before restore.",
          409,
        );
        const storage = this.pitr(true);
        const restoreNonce = crypto.randomUUID();
        this.store.put("recovery:before:" + restoreNonce, true);
        const undoBookmark = await storage.onNextSessionRestoreBookmark!(
          plan.target_bookmark,
        );
        await armRecoveryPlan(
          this.env.IDENTITY,
          plan,
          undoBookmark,
          Date.now(),
          restoreNonce,
        );
        this.ctx.abort("Workspace point-in-time recovery armed", {
          retryAlarm: false,
        });
      }
      if (path === "/recovery/undo") {
        this.ownerOnly(data.actor);
        requireValue(
          known === data.workspace,
          "RECOVERY_WORKSPACE_UNINITIALIZED",
          "Recovery undo requires an initialized workspace.",
          409,
        );
        const input = data.input as { id?: string; digest?: string };
        const plan = await requireRecoveryPlan(this.env.IDENTITY, {
          id: input.id || "",
          digest: input.digest || "",
          workspace: data.workspace,
          actor: data.actor.id,
          states: ["reconciled"],
        });
        requireValue(
          plan.undo_bookmark,
          "RECOVERY_UNDO_UNAVAILABLE",
          "This recovery plan has no undo bookmark.",
          409,
        );
        const control = await workspaceQuarantined(
          this.env.IDENTITY,
          data.workspace,
        );
        requireValue(
          control.quarantined,
          "RECOVERY_NOT_QUARANTINED",
          "Recovery undo requires quarantine.",
          409,
        );
        const storage = this.pitr(true);
        const restoreNonce = crypto.randomUUID();
        this.store.put("recovery:before:" + restoreNonce, true);
        const redoBookmark = await storage.onNextSessionRestoreBookmark!(
          plan.undo_bookmark,
        );
        await rearmRecoveryPlanForUndo(
          this.env.IDENTITY,
          plan,
          redoBookmark,
          Date.now(),
          restoreNonce,
        );
        this.ctx.abort("Workspace point-in-time recovery undo armed", {
          retryAlarm: false,
        });
      }
      if (path === "/recovery/probe") {
        this.ownerOnly(data.actor);
        requireValue(
          known === data.workspace,
          "RECOVERY_RESTORE_NOT_READY",
          "Recovered workspace marker is not present.",
          409,
        );
        const storage = this.pitr();
        const proof = data.input as {
          id: string;
          digest: string;
          restoreNonce: string;
        };
        const armed = await requireRecoveryPlan(this.env.IDENTITY, {
          workspace: data.workspace,
          actor: data.actor.id,
          id: proof.id,
          digest: proof.digest,
          states: ["armed"],
        });
        requireValue(
          armed.restore_nonce &&
            proof.restoreNonce === armed.restore_nonce &&
            !this.store.get("recovery:before:" + proof.restoreNonce),
          "RECOVERY_RESTORE_NOT_READY",
          "The pre-restore marker has not been superseded.",
          409,
        );
        const invalidated = await invalidateRestoredAuthority(
          this.store,
          this.env,
          data.workspace,
          Date.now(),
          proof.restoreNonce,
        );
        return json({
          restoreNonce: proof.restoreNonce,
          workspacePresent: true,
          currentBookmark: await storage.getCurrentBookmark!(),
          authorityInvalidated: {
            accounts: invalidated.accounts.length,
            profiles: invalidated.profiles.length,
            deliveries: invalidated.deliveries.length,
            billingReset: invalidated.billingReset,
          },
        });
      }
      if (path === "/recovery/resume") {
        this.ownerOnly(data.actor);
        requireValue(
          known === data.workspace,
          "RECOVERY_RESTORE_NOT_READY",
          "Recovered workspace is not ready to resume.",
          409,
        );
        const { engine, oauth } = this.services(data.workspace);
        await this.schedule(engine, oauth);
        return json({ resumed: true });
      }

      const control = await workspaceQuarantined(
        this.env.IDENTITY,
        data.workspace,
      );
      const sponsor = ["/operation","/hosted-inspection"].includes(path) && enforced(this.env)
        ? await currentSponsor(this.env, data.workspace) : null;
      const recheck = path === "/operation" && data.name === "receipt_recheck";
      // Only the Worker sets this internal stamp. Never switch funding after admission.
      if (recheck) requireValue(
        (data.readbackSponsor ?? null) === (sponsor?.starts ?? null),
        "READBACK_FUNDING_CHANGED", "Funding changed. Inspect the receipt before retrying.", 409,
      );
      const { engine, billing, pilot, oauth } = this.services(
        data.workspace,
        data.actor,
        sponsor,
        recheck
          ? (data.input as { delivery?: string } | null)?.delivery : undefined,
      );
      if (path === "/owner-test" || path === "/native-test") {
        return json(await ownerTest(this.store, this.env, data.workspace,
          { billing, wake: (at) => this.wake(at) }, data, path === "/native-test"));
      }
      let result: unknown;
      if (path.startsWith("/pilot/")) {
        const action = path.slice("/pilot/".length);
        requireValue(
          !control.quarantined ||
            ["status", "cancel", "recheck"].includes(action),
          "RECOVERY_QUARANTINED",
          "Recovery quarantine blocks new owner publication authority.",
          409,
        );
        // This envelope is constructed by the authenticated Worker, never by
        // a public JSON body. The Durable Object has no public internet route.
        const envelope = data.input as {
          input: unknown;
          owner: Awaited<ReturnType<typeof ownerAuthority>>;
        };
        result = await pilot.run(
          action,
          envelope.input,
          data.actor,
          envelope.owner,
        );
      } else if (path === "/connect") {
        requireValue(
          !control.quarantined,
          "RECOVERY_QUARANTINED",
          "Recovery quarantine blocks connection mutation.",
          409,
        );
        const parsed = connectionSchema.safeParse(data.input);
        requireValue(
          parsed.success,
          "INVALID_CONNECTION",
          "Invalid connection inputs.",
        );
        result = await engine.connect(data.actor, parsed.data);
        await this.indexCurrent(data.workspace, parsed.data.alias);
      } else if (path === "/oauth/reserve") {
        this.ownerOnly(data.actor);
        const pending = data.input as {
          alias: string;
          hash: string;
          expires: number;
        };
        requireValue(
          !control.quarantined &&
            /^[A-Za-z0-9_-]{1,100}$/.test(pending.alias) &&
            /^[a-f0-9]{64}$/.test(pending.hash) &&
            Number.isSafeInteger(pending.expires) &&
            pending.expires > Date.now(),
          "OAUTH_RESERVATION_INVALID",
          "Could not reserve this connection.",
          409,
        );
        this.store.put("oauth-attempt:" + pending.alias, {
          hash: pending.hash,
          expires: pending.expires,
        });
        result = { reserved: true };
      } else if (path === "/oauth/connect") {
        requireValue(
          !control.quarantined,
          "RECOVERY_QUARANTINED",
          "Recovery quarantine blocks connection mutation.",
          409,
        );
        const input = data.input as Parameters<
          ProviderOAuthConnections["connect"]
        >[1];
        requireValue(
          typeof input.attempt === "string" &&
            /^[a-f0-9]{64}$/.test(input.attempt),
          "OAUTH_STATE_INVALID",
          "Missing authorisation attempt.",
          409,
        );
        result = await oauth.connect(data.actor, input);
        await this.indexCurrent(data.workspace, input.alias);
      } else if (path === "/oauth/status") {
        requireValue(
          !data.actor.grant && data.actor.scopes.includes("admin"),
          "OWNER_CONNECTION_REQUIRED",
          "Provider connection status is restricted to the signed-in owner.",
          403,
        );
        result = oauth.status();
      } else if (path === "/payment") {
        requireValue(
          !control.quarantined,
          "RECOVERY_QUARANTINED",
          "Recovery quarantine blocks financial mutations until state is reconciled.",
          409,
        );
        requireValue(
          data.payment,
          "INVALID_PAYMENT",
          "Payment request is required.",
        );
        return billing.machinePayment(
          new Request(data.payment.url, {
            method: "POST",
            headers: data.payment.headers,
            body: "{}",
          }),
          data.actor,
          data.name,
        );
      } else {
        if (control.quarantined) {
          const operation = byName.get(data.name);
          const readOnly = operation?.effects.every(
            (effect) => effect === "READ_ONLY",
          );
          requireValue(
            readOnly || riskReducingOperations.has(data.name),
            "RECOVERY_QUARANTINED",
            "Recovery quarantine permits only inspection and risk-reducing operations.",
            409,
          );
        }
        const operation = byName.get(data.name);
        const hostedConsequence =
          operation?.effects.some((effect) =>
            ["EXTERNAL_PROVIDER_EFFECT", "FUTURE_CONSEQUENCE"].includes(effect),
          ) === true;
        if (hostedConsequence && !riskReducingOperations.has(data.name))
          await requireHostedExecutor(this.env.IDENTITY, data.workspace);
        result = await engine.run(data.name, data.input, data.actor);
        if (data.name === "account_disconnect") {
          const alias = (data.input as { alias?: unknown })?.alias;
          if (typeof alias === "string") {
            await oauth.afterDisconnect(alias);
            await this.indexCurrent(data.workspace, alias);
          }
        }
        if (data.name === "schedule_cancel") {
          const cancellation = result as {
            delivery?: import("./types.ts").Delivery;
          };
          if (cancellation.delivery)
            result = {
              ...cancellation,
              delivery: engine.publicDelivery(cancellation.delivery),
            };
        }
      }
      await this.schedule(engine, oauth);
      return json(result);
    } catch (e) {
      return errorResponse(e);
    }
  }
  async alarm() {
    const workspace = this.store.get<string>("workspace");
    if (!workspace) return;
    const current = billingLifecycle(this.store);
    const control = await workspaceQuarantined(this.env.IDENTITY, workspace);
    if (!current()) return;
    if (control.quarantined) {
      await this.ctx.storage.deleteAlarm();
      console.warn(
        JSON.stringify({
          event: "workspace_alarm_suppressed_for_recovery",
          workspace,
        }),
      );
      return;
    }
    const sponsor = enforced(this.env) ? await currentSponsor(this.env,workspace) : null;
    if (!current()) return;
    const { engine, billing, oauth } = this.services(workspace, undefined, sponsor);
    // A watchdog survives interruption during provider I/O and reclaims only according to receipt phase.
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    try {
      // Provider token rotation happens in the durable background path, not on
      // unrelated customer reads. Manual publications are reserved first and
      // therefore reach this alarm before their provider write.
      await oauth.refreshDue();
      if (!current()) return;
      const next = this.store.get<number>("billing:next") || 0;
      if (next <= Date.now()) {
        try {
          await billing.reconcile();
          if (!current()) return;
          this.store.put("billing:next", Date.now() + 3600000);
        } catch {
          // Stripe availability must not block unrelated maintenance.
          if (!current()) return;
          this.store.put("billing:next", Date.now() + 60000);
        }
      }
      const executor = await executorStatus(this.env.IDENTITY, workspace);
      if (!current()) return;
      if (executor.executorMode === "hosted") {
        await engine.tick();
      } else {
        console.warn(
          JSON.stringify({
            event: "hosted_scheduler_fenced_by_local_runtime",
            workspace,
            installation: executor.activeInstallationId,
            generation: executor.authorityGeneration,
          }),
        );
      }
      // Existing due publication receives priority. At most one bounded
      // preparation phase runs; it cannot publish or alter executor authority.
      if (current()) await engine.preparation.tick();
    } finally {
      if (current()) await this.ctx.storage.deleteAlarm();
      try {
        if (current()) await this.schedule(engine, oauth);
      } catch (error) {
        // Deleting an alarm cancels platform retries. Preserve any earlier
        // delivery deadline and restore the watchdog on rescheduling failure.
        if (current()) await this.wake(Date.now() + 60000);
        throw error;
      }
      for (const native of [false,true]) if (current() && trialActive(this.store,native)) {
        try {
          await ownerTest(this.store, this.env, workspace, { billing, wake: (at) => this.wake(at) },undefined,native);
        } catch (error) {
          console.warn("owner_test_held", error instanceof Fault ? error.code : "unavailable");
          if (current() && trialActive(this.store,native)) await this.wake(Date.now() + 60000);
        }
      }
      if (current() && this.store.get("billing:attempt"))
        await this.wake(
          this.store.get<number>("billing:next") || Date.now() + 60000,
        );
    }
  }
}

async function invoke(
  env: Env,
  actor: Actor,
  name: string,
  input: unknown,
  path = "/operation",
  payment?: any,
) {
  let readbackSponsor: number | null | undefined;
  if (path === "/operation") {
    if(!riskReducingOperations.has(name)&&!["runtime_schedule_cancel","delivery_reject","projects_list","preparations_list","campaign_get","publishing_capabilities","workspace_status","workspace_export","receipt_get","receipts_list","preparation_export","billing_status","billing_portal","billing_quote","billing_checkout","runtime_inspect","runtime_command_get","accounts_list","model_status","automation_inspect","autonomy_list"].includes(name))
    {
      const sponsor=enforced(env) && ["preparation_project_put","autonomy_configure","autonomy_submit","autonomy_request","receipt_recheck"].includes(name)
        ? await currentSponsor(env,actor.workspace) : null;
      if (sponsor && permits(sponsor, name, input, actor)) {
        await sponsorMeter(env, sponsor, "requests");
        if (name === "receipt_recheck") readbackSponsor = sponsor.starts;
      } else {
        await meter(env, actor.workspace, "requests");
        if (name === "receipt_recheck") readbackSponsor = null;
      }
    }
    if (runtimeOperations.has(name) || name === "runtime_command_get")
      return json(await bridgeOperation(env, actor, name, input));
    const executor = await executorStatus(env.IDENTITY, actor.workspace);
    requireValue(
      !(executor.executorMode === "local" && hostedRuntimeOperations.has(name)),
      "RUNTIME_LOCAL_OPERATION_REQUIRED",
      "This workspace executes locally. Use runtime_inspect/runtime_schedule_create/runtime_schedule_cancel and inspect runtime_command_get.",
      409,
    );
    if (name === "workspace_status") {
      const response = await invoke(
        env,
        actor,
        name,
        input,
        "/hosted-inspection",
      );
      const value = await internalValue(response);
      return json({ ...value, executor });
    }
  }
  return env.WORKSPACES.get(env.WORKSPACES.idFromName(actor.workspace)).fetch(
    "https://workspace.internal" + path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace: actor.workspace,
        actor,
        name,
        input,
        readbackSponsor,
        payment,
      }),
    },
  );
}

async function internalValue(response: Response) {
  const value: any = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Fault(
      value.error?.code || "RECOVERY_INTERNAL_FAILED",
      value.error?.message || "Recovery coordination did not complete.",
      response.status,
    );
  return value;
}

async function executorTransitionReview(
  env: Env,
  actor: Actor,
  input: z.infer<typeof runtimeExecutorSchema>,
) {
  const current = await executorStatus(env.IDENTITY, actor.workspace);
  const external = await executorExternalBlockers(
    env.IDENTITY,
    actor.workspace,
  );
  const preflight = await internalValue(
    await invoke(
      env,
      actor,
      "",
      { mode: input.mode },
      "/runtime/executor/preflight",
    ),
  );
  const installations = await listRuntimeInstallations(
    env.IDENTITY,
    actor.workspace,
  );
  const targetReady =
    input.mode === "hosted" ||
    installations.some(
      (row: any) =>
        row.installation_id === input.installationId &&
        row.status === "active" &&
        Number(row.token_expires_at) > Date.now(),
    );
  const targetInstallation =
    input.mode === "local" ? input.installationId?.toLowerCase() : undefined;
  const liveLocalHandoffBlocked =
    current.executorMode === "local" &&
    current.executorStatus === "active" &&
    Number(current.leaseExpiresAt || 0) > Date.now() &&
    (input.mode !== "local" ||
      targetInstallation !== current.activeInstallationId);
  const recovery = input.purpose === "migrate" || input.purpose === "recover";
  const recoveryReady =
    !recovery ||
    (input.mode === "local" &&
      input.sourceInstallationId !== targetInstallation &&
      !!input.recoveryReviewSha256 &&
      installations.some(
        (row: any) => row.installation_id === input.sourceInstallationId,
      ) &&
      (!current.activeInstallationId ||
        current.activeInstallationId === input.sourceInstallationId));
  const blockers = [
    ...(!recoveryReady
      ? ["recovery_requires_new_pairing_source_and_review"]
      : []),
    ...external,
    ...((preflight.blockers as string[] | undefined) || []),
    ...(!targetReady ? ["target_runtime_installation_not_ready"] : []),
    ...(liveLocalHandoffBlocked
      ? ["active_local_executor_requires_self_fence"]
      : []),
  ].sort();
  const review = {
    schemaVersion: 1,
    workspace: actor.workspace,
    current: {
      executorMode: current.executorMode,
      executorStatus: current.executorStatus,
      activeInstallationId: current.activeInstallationId || null,
      authorityGeneration: current.authorityGeneration,
    },
    target: {
      mode: input.mode,
      installationId: input.mode === "local" ? input.installationId : null,
    },
    reason: input.reason,
    purpose: input.purpose || "handoff",
    sourceInstallationId: input.sourceInstallationId || null,
    recoveryReviewSha256: input.recoveryReviewSha256 || null,
    blockers,
    hostedPreflight: preflight,
  };
  return {
    ...review,
    status: blockers.length ? "blocked" : "preview",
    reviewSha256: await digest(review),
    boundary:
      "Executor transition review only. No provider, schedule or executor authority mutation occurs.",
  };
}

async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname;
  if (request.headers.has("origin"))
    requireValue(
      request.headers.get("origin") === env.PUBLIC_ORIGIN,
      "ORIGIN_REJECTED",
      "Cross-origin requests are not allowed.",
      403,
    );
  requireValue(
    url.origin === env.PUBLIC_ORIGIN && !env.PUBLIC_ORIGIN.includes(".invalid"),
    "HOST_REJECTED",
    "This hostname is not configured.",
    403,
  );
  await limitEdge(request, env);
  if (
    request.body &&
    (path.startsWith("/api/") ||
      path === "/mcp" ||
      path.startsWith("/payments/"))
  )
    requireValue(
      /^application\/json(?:\s*;|$)/i.test(
        request.headers.get("content-type") || "",
      ),
      "JSON_REQUIRED",
      "Use application/json.",
      415,
    );
  request = await boundedBody(
    request,
    path === "/webhooks/stripe" ? 262144 : 32768,
  );
  const oauthResponse = await chatGPTAuth(request, env, url);
  if (oauthResponse) return oauthResponse;
  if (path === "/health" && request.method === "GET")
    return json({
      status: "ok",
      release: env.RELEASE_SHA,
      advancedEnabled: env.ADVANCED_ENABLED === "true",
      providerOAuth: Object.fromEntries(
        Object.entries(oauthConfiguration(env)).map(([provider, value]) => [
          provider,
          (value as { available: boolean }).available,
        ]),
      ),
    });
  if (path === "/readiness.json" && request.method === "GET")
    return json(releaseReadiness(env), 200, { "Cache-Control": "no-store" });
  if (path === "/help.json" && request.method === "GET")
    return json(help(env, url.searchParams.get("scope") || undefined), 200, {
      "Cache-Control": "public, max-age=60",
    });
  if (path === "/openapi.json" && request.method === "GET")
    return json(openapi(), 200, { "Cache-Control": "public, max-age=300" });
  if (path === "/plans.json" && request.method === "GET")
    return json(help(env).plans);
  if (path === "/sitemap.xml" && request.method === "GET")
    return new Response(
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${env.PUBLIC_ORIGIN}/</loc></url><url><loc>${env.PUBLIC_ORIGIN}/docs/agent-guide.md</loc></url></urlset>`,
      { headers: { "Content-Type": "application/xml" } },
    );
  if (path === "/auth/login" && request.method === "GET")
    return login(request, env);
  if (path === "/auth/callback" && request.method === "GET")
    return callback(request, env);
  if (path === "/webhooks/stripe" && request.method === "POST")
    return stripeWebhook(request, env);
  if (path === "/connections/oauth/threads/uninstall") {
    requireValue(
      request.method === "POST",
      "METHOD_NOT_ALLOWED",
      "Threads uninstall callback requires POST.",
      405,
    );
    return threadsUninstallCallback(request, env);
  }
  if (path === "/connections/oauth/threads/delete") {
    requireValue(
      request.method === "POST",
      "METHOD_NOT_ALLOWED",
      "Threads deletion callback requires POST.",
      405,
    );
    return threadsDeleteCallback(request, env);
  }
  if (path === "/connections/oauth/threads/delete/status") {
    requireValue(
      request.method === "GET",
      "METHOD_NOT_ALLOWED",
      "Threads deletion status requires GET.",
      405,
    );
    return threadsDeleteStatus(request, env);
  }

  const providerCallback =
    /^\/connections\/oauth\/(x|threads|linkedin)\/callback$/.exec(path);
  if (providerCallback && request.method === "GET") {
    const provider = providerCallback[1] as "x" | "threads" | "linkedin";
    const auth = await authenticate(request, env);
    // The state was created by an owner-proof-bearing session. Recheck the
    // proof/allowlist before accepting provider credentials.
    await ownerAuthority(request, env, auth);
    const completed = await completeProviderOAuth(request, env, auth, provider);
    if (completed.response) return completed.response;
    const response = await invoke(
      env,
      auth.actor,
      "",
      {
        alias: completed.alias,
        attempt: completed.attempt,
        token: completed.token,
        ...(completed.actorUrn ? { actorUrn: completed.actorUrn } : {}),
      },
      "/oauth/connect",
    );
    const value: any = await response.json();
    if (!response.ok) {
      return json(
        {
          error: {
            code: value.error?.code || "OAUTH_CONNECTION_FAILED",
            message:
              value.error?.message ||
              "Provider connection could not be completed.",
          },
        },
        response.status,
        {
          "Set-Cookie":
            "__Host-provider-oauth=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
        },
      );
    }
    return providerOAuthSuccess(provider, completed.returnPath);
  }
  if (path === "/api/runtime/pairing/start" && request.method === "POST") {
    const input = parse(runtimePairingStartSchema, await request.json());
    return json(
      await startRuntimePairing(env.IDENTITY, env.PUBLIC_ORIGIN, input),
      201,
    );
  }
  if (path === "/api/runtime/pairing/status" && request.method === "GET") {
    const pairingId = url.searchParams.get("pairing_id");
    requireValue(
      pairingId && /^[0-9a-f-]{36}$/i.test(pairingId),
      "RUNTIME_PAIRING_ID_REQUIRED",
      "Pairing ID is required.",
      400,
    );
    const value = await claimRuntimePairing(env.IDENTITY, request, pairingId);
    return json(value, value.status === "pending" ? 202 : 200);
  }
  if (path === "/api/runtime/commands/claim" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const input = parse(runtimeHeartbeatSchema, await request.json());
    try {
      await meter(env, runtime.workspace, "heartbeat");
    } catch (error) {
      if (!(error instanceof Fault && error.code === "SERVICE_LIMIT")) throw error;
      // Retain executor, generation and actor checks. No paid command may use this route.
      const cancellation = await claimCommand(env, runtime, input.authorityGeneration, true);
      if (cancellation.command) return json(cancellation);
      throw error;
    }
    return json(await claimCommand(env, runtime, input.authorityGeneration));
  }
  if (path === "/api/runtime/commands/authorize" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const input = parse(
      z.strictObject({
        commandId: z.uuid(),
        authorityGeneration: z.number().int().min(1),
      }),
      await request.json(),
    );
    return json(
      await authorizeCommand(
        env,
        runtime,
        input.authorityGeneration,
        input.commandId,
      ),
    );
  }
  if (path === "/api/runtime/commands/complete" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    return json(
      await completeCommand(
        env,
        runtime,
        parse(commandCompletionSchema, await request.json()),
      ),
    );
  }
  if (path === "/api/runtime/heartbeat" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const input = parse(runtimeHeartbeatSchema, await request.json());
    return json(
      await renewExecutorLease(
        env.IDENTITY,
        runtime,
        input.authorityGeneration,
      ),
    );
  }
  if (path === "/api/runtime/executor/fence" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const input = parse(runtimeSelfFenceSchema, await request.json());
    return json(
      await selfFenceLocalExecutor(
        env.IDENTITY,
        runtime,
        input.authorityGeneration,
        input.reason,
      ),
    );
  }
  if (path === "/api/runtime/relay" && request.method === "POST") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const input = parse(runtimeRelaySchema, await request.json());
    const response = await env.WORKSPACES.get(
      env.WORKSPACES.idFromName(runtime.workspace),
    ).fetch("https://workspace.internal/runtime/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace: runtime.workspace,
        runtime,
        actor: {
          workspace: runtime.workspace,
          id: `runtime:${runtime.installationId}`,
          scopes: ["publish"],
        },
        name: "",
        input,
      }),
    });
    return response;
  }
  if (path === "/api/runtime/bindings" && request.method === "GET") {
    const runtime = await authenticateRuntime(request, env.IDENTITY);
    const response = await env.WORKSPACES.get(
      env.WORKSPACES.idFromName(runtime.workspace),
    ).fetch("https://workspace.internal/runtime/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace: runtime.workspace,
        actor: {
          workspace: runtime.workspace,
          id: `runtime:${runtime.installationId}`,
          scopes: ["read"],
        },
        name: "",
        input: {},
      }),
    });
    const bindings = await internalValue(response);
    return json({
      schemaVersion: 1,
      workspace: runtime.workspace,
      installationId: runtime.installationId,
      executor: await executorStatus(env.IDENTITY, runtime.workspace),
      release: env.RELEASE_SHA,
      providerApplications: oauthConfiguration(env),
      accounts: bindings.accounts || [],
      boundary: bindings.boundary,
    });
  }

  if (
    path.startsWith("/api/") ||
    path === "/mcp" ||
    path.startsWith("/payments/") ||
    path === "/auth/logout"
  ) {
    const auth = await authenticate(request, env);

    if (auth.actor.grant && auth.actor.id === testActor) {
      requireValue(path.startsWith("/api/operations/") && request.method === "POST",
        "OWNER_TEST_RESTRICTED", "Only owner acceptance operations are available.", 403);
      return invoke(env, auth.actor, path.slice("/api/operations/".length), await request.json(), "/owner-test");
    }
    if (path === "/api/owner-test" && request.method === "POST") {
      await ownerAuthority(request, env, auth);
      const body = await request.json() as { action: string; hash?: string; native?:boolean };
      return invoke(env, auth.actor, body.action, body, body.native === true ? "/native-test" : "/owner-test");
    }
    if (path === "/api/spending"||path==="/api/spending/checkout"){
      requireValue(auth.browser&&!auth.actor.grant&&auth.actor.scopes.includes("admin"),"OWNER_SESSION_REQUIRED","The workspace owner must approve spending.",403);
      const ws=auth.actor.workspace;
      if(request.method==="POST")demandFreshOwner(await ownerAuthority(request,env,auth),Date.now());
      if(path.endsWith("/checkout")){
        requireValue(request.method==="POST"&&enforced(env)&&!(await workspaceQuarantined(env.IDENTITY,ws)).quarantined,"ALLOWANCE_UNAVAILABLE","Purchases are unavailable.",409);
        return json(await checkoutAllowance(env,ws,await request.json()));
      }
      requireValue(["GET","POST"].includes(request.method),"METHOD_NOT_ALLOWED","Use GET or POST.",405);
      const input = request.method==="POST" ? await request.json<{action?:string;id?:string}>() : undefined;
      let state = await spending(env,ws,input);
      if(input?.action==="revoke" && input.id && enforced(env)) {
        try {
          await closeStoppedOrder(env,ws,input.id);
          state = await spending(env,ws);
        } catch {
          // Preserve the visible pending state. The reconciliation alarm retries.
        }
      }
      return json({...state,offer:enforced(env)?offer(env):null});
    }
    if (path === "/api/runtime/pairing/inspect" && request.method === "POST") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Inspect runtime pairing from the signed-in owner workspace.",
        403,
      );
      const input = parse(runtimePairingApproveSchema, await request.json());
      return json(await inspectRuntimePairing(env.IDENTITY, input));
    }
    if (path === "/api/runtime/pairing/approve" && request.method === "POST") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Approve runtime pairing from the signed-in owner workspace.",
        403,
      );
      const owner = await ownerAuthority(request, env, auth);
      demandFreshOwner(owner, Date.now());
      const input = parse(runtimePairingApproveSchema, await request.json());
      return json(
        await approveRuntimePairing(
          env.IDENTITY,
          auth.actor.workspace,
          auth.actor.id,
          input,
        ),
      );
    }
    if (path === "/api/runtime/installations" && request.method === "GET") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Runtime installations are visible only to the signed-in owner.",
        403,
      );
      return json(
        await listRuntimeInstallations(env.IDENTITY, auth.actor.workspace),
      );
    }
    if (
      path === "/api/runtime/installations/revoke" &&
      request.method === "POST"
    ) {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Revoke runtime installations from the signed-in owner workspace.",
        403,
      );
      const owner = await ownerAuthority(request, env, auth);
      demandFreshOwner(owner, Date.now());
      const input = parse(runtimeRevokeSchema, await request.json());
      return json(
        await revokeRuntimeInstallation(
          env.IDENTITY,
          auth.actor.workspace,
          input.installationId,
        ),
      );
    }
    if (path === "/api/runtime/executor" && request.method === "GET") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Executor authority is visible only to the signed-in owner.",
        403,
      );
      return json(await executorStatus(env.IDENTITY, auth.actor.workspace));
    }
    if (path === "/api/runtime/executor/preview" && request.method === "POST") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Review executor transitions from the signed-in owner workspace.",
        403,
      );
      const input = parse(runtimeExecutorSchema, await request.json());
      return json(await executorTransitionReview(env, auth.actor, input));
    }
    if (path === "/api/runtime/executor/apply" && request.method === "POST") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Apply executor transitions from the signed-in owner workspace.",
        403,
      );
      const owner = await ownerAuthority(request, env, auth);
      demandFreshOwner(owner, Date.now());
      const input = parse(runtimeExecutorApplySchema, await request.json());
      const review = await executorTransitionReview(env, auth.actor, input);
      requireValue(
        review.status === "preview",
        "RUNTIME_EXECUTOR_TRANSITION_BLOCKED",
        "Executor transition is blocked. Resolve the review blockers first.",
        409,
      );
      requireValue(
        review.reviewSha256 === input.expectedSha256,
        "RUNTIME_EXECUTOR_REVIEW_CHANGED",
        "Executor transition review changed. Preview again.",
        409,
      );
      return json({
        status: "applied",
        reviewSha256: review.reviewSha256,
        executor: await setExecutor(
          env.IDENTITY,
          auth.actor.workspace,
          input,
          Date.now(),
          review.current.authorityGeneration,
        ),
      });
    }

    if (path.startsWith("/api/recovery/")) {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_SESSION_REQUIRED",
        "Workspace recovery is available only in the signed-in owner browser.",
        403,
      );
      const owner = await ownerAuthority(request, env, auth);
      if (path === "/api/recovery/status" && request.method === "GET")
        return json(await recoveryStatus(env.IDENTITY, auth.actor.workspace));
      if (path === "/api/recovery/prepare" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryPrepareSchema, await request.json());
        const targetTime = explicitTime(input.at);
        requireValue(
          targetTime <= Date.now(),
          "RECOVERY_TARGET_INVALID",
          "Recovery target must be in the past.",
          400,
        );
        const gate = await setWorkspaceQuarantine(
          env.IDENTITY,
          auth.actor.workspace,
          true,
          input.reason,
        );
        try {
          const bookmarks = await internalValue(
            await invoke(
              env,
              auth.actor,
              "",
              { targetTime },
              "/recovery/bookmarks",
            ),
          );
          const plan = await prepareRecoveryPlan(env.IDENTITY, {
            workspace: auth.actor.workspace,
            actor: auth.actor.id,
            gateNonce: gate.nonce,
            targetTime,
            targetBookmark: bookmarks.targetBookmark,
            preRestoreBookmark: bookmarks.preRestoreBookmark,
            reason: input.reason,
          });
          return json({
            plan,
            status: await recoveryStatus(env.IDENTITY, auth.actor.workspace),
          });
        } catch (error) {
          // Preparation has not called the destructive restore primitive yet.
          // Release quarantine only if no concurrent/previous recovery is now
          // prepared or armed and no provider-write fence is unresolved.
          try {
            await assertRecoveryCanResume(env.IDENTITY, auth.actor.workspace);
            const status = await recoveryStatus(
              env.IDENTITY,
              auth.actor.workspace,
            );
            if (
              !status.plan ||
              !["prepared", "armed"].includes(status.plan.state)
            )
              await releaseRecoveryGate(
                env.IDENTITY,
                auth.actor.workspace,
                gate.nonce,
                "Recovery preparation failed before restore was armed.",
              );
          } catch {
            // Fail closed: keep quarantine if safety cannot be proven.
          }
          throw error;
        }
      }
      if (path === "/api/recovery/execute" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryExecuteSchema, await request.json());
        demandRecoveryConfirmation(
          "RESTORE",
          auth.actor.workspace,
          input.confirmation,
        );
        await requireRecoveryPlan(env.IDENTITY, {
          id: input.id,
          digest: input.digest,
          workspace: auth.actor.workspace,
          actor: auth.actor.id,
          states: ["prepared"],
        });
        // A provider write may have crossed its D1 fence just before quarantine.
        // Never arm PITR while that bounded write window can still be live.
        await assertRecoveryCanResume(env.IDENTITY, auth.actor.workspace);
        let returned = false;
        try {
          const response = await invoke(
            env,
            auth.actor,
            "",
            { id: input.id, digest: input.digest },
            "/recovery/restore",
          );
          returned = true;
          await internalValue(response);
        } catch {
          // ctx.abort() deliberately terminates the Durable Object request.
          // The D1 plan is the authority for whether restore was safely armed.
        }
        const status = await recoveryStatus(env.IDENTITY, auth.actor.workspace);
        requireValue(
          status.plan?.id === input.id && status.plan.state === "armed",
          "RECOVERY_EXECUTE_FAILED",
          returned
            ? "Recovery restore returned without entering the armed state."
            : "Recovery restore did not persist an armed plan before restart.",
          502,
        );
        return json({ accepted: true, restartInProgress: true, status }, 202);
      }
      if (path === "/api/recovery/reconcile" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryReconcileSchema, await request.json());
        const plan = await requireRecoveryPlan(env.IDENTITY, {
          id: input.id,
          digest: input.digest,
          workspace: auth.actor.workspace,
          actor: auth.actor.id,
          states: ["armed"],
        });
        const probe = await internalValue(
          await invoke(
            env,
            auth.actor,
            "",
            {
              id: plan.id,
              digest: plan.digest,
              restoreNonce: plan.restore_nonce,
            },
            "/recovery/probe",
          ),
        );
        requireValue(
          !!plan.restore_nonce &&
            probe.restoreNonce === plan.restore_nonce &&
            probe.workspacePresent === true &&
            typeof probe.currentBookmark === "string",
          "RECOVERY_RESTORE_NOT_READY",
          "Recovered workspace is not yet ready for reconciliation.",
          409,
        );
        const status = await reconcileRecoveryPlan(env.IDENTITY, plan);
        return json({
          reconciled: true,
          currentBookmarkCaptured: true,
          status,
        });
      }
      if (path === "/api/recovery/resume" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryResumeSchema, await request.json());
        demandRecoveryConfirmation(
          "RESUME",
          auth.actor.workspace,
          input.confirmation,
        );
        const plan = await requireRecoveryPlan(env.IDENTITY, {
          id: input.id,
          digest: input.digest,
          workspace: auth.actor.workspace,
          actor: auth.actor.id,
          states: ["reconciled"],
        });
        await assertRecoveryCanResume(env.IDENTITY, auth.actor.workspace);
        await internalValue(
          await invoke(env, auth.actor, "", {}, "/recovery/resume"),
        );
        await releaseRecoveryGate(
          env.IDENTITY,
          auth.actor.workspace,
          plan.gate_nonce,
          "Recovery reconciled and owner resumed publication.",
          { id: plan.id, digest: plan.digest, state: "reconciled" },
        );
        return json({
          resumed: true,
          status: await recoveryStatus(env.IDENTITY, auth.actor.workspace),
        });
      }
      if (path === "/api/recovery/undo" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryUndoSchema, await request.json());
        demandRecoveryConfirmation(
          "UNDO",
          auth.actor.workspace,
          input.confirmation,
        );
        const plan = await requireRecoveryPlan(env.IDENTITY, {
          id: input.id,
          digest: input.digest,
          workspace: auth.actor.workspace,
          actor: auth.actor.id,
          states: ["reconciled"],
        });
        requireValue(
          plan.undo_bookmark,
          "RECOVERY_UNDO_UNAVAILABLE",
          "This recovery plan has no undo bookmark.",
          409,
        );
        await setWorkspaceQuarantine(
          env.IDENTITY,
          auth.actor.workspace,
          true,
          "Owner requested exact recovery undo.",
        );
        try {
          const response = await invoke(
            env,
            auth.actor,
            "",
            { id: input.id, digest: input.digest },
            "/recovery/undo",
          );
          await internalValue(response);
        } catch {
          // Expected when the Durable Object aborts after persisting D1 state.
        }
        const status = await recoveryStatus(env.IDENTITY, auth.actor.workspace);
        requireValue(
          status.plan?.id === input.id && status.plan.state === "armed",
          "RECOVERY_UNDO_FAILED",
          "Recovery undo did not persist its armed state before restart.",
          502,
        );
        return json({ accepted: true, restartInProgress: true, status }, 202);
      }
      if (path === "/api/recovery/cancel" && request.method === "POST") {
        demandFreshOwner(owner, Date.now());
        const input = parse(recoveryCancelSchema, await request.json());
        const plan = await requireRecoveryPlan(env.IDENTITY, {
          id: input.id,
          digest: input.digest,
          workspace: auth.actor.workspace,
          actor: auth.actor.id,
          states: ["prepared"],
          allowExpiredPrepared: true,
        });
        await assertRecoveryCanResume(env.IDENTITY, auth.actor.workspace);
        await internalValue(
          await invoke(env, auth.actor, "", {}, "/recovery/resume"),
        );
        const cancelled = await env.IDENTITY.prepare(
          "UPDATE workspace_recovery_plans SET state='cancelled',updated_at=? WHERE id=? AND workspace=? AND digest=? AND state='prepared'",
        )
          .bind(Date.now(), input.id, auth.actor.workspace, input.digest)
          .run();
        requireValue(
          cancelled.meta.changes === 1,
          "RECOVERY_PLAN_CHANGED",
          "Recovery plan changed before cancellation completed.",
          409,
        );
        await releaseRecoveryGate(
          env.IDENTITY,
          auth.actor.workspace,
          plan.gate_nonce,
          "Prepared recovery cancelled by owner before restore.",
          { id: plan.id, digest: plan.digest, state: "cancelled" },
        );
        return json({
          cancelled: true,
          status: await recoveryStatus(env.IDENTITY, auth.actor.workspace),
        });
      }
      return json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Unknown recovery route or HTTP method.",
          },
        },
        404,
      );
    }

    const oauthStart =
      /^\/api\/connections\/oauth\/(x|threads|linkedin)\/start$/.exec(path);
    if (oauthStart) {
      requireValue(
        request.method === "POST",
        "METHOD_NOT_ALLOWED",
        "Start provider OAuth with POST.",
        405,
      );
      await ownerAuthority(request, env, auth);
      return startProviderOAuth(
        request,
        env,
        auth,
        oauthStart[1] as "x" | "threads" | "linkedin",
        async (alias, hash, expires) => {
          await internalValue(
            await invoke(
              env,
              auth.actor,
              "",
              { alias, hash, expires },
              "/oauth/reserve",
            ),
          );
        },
      );
    }
    if (path === "/api/connections/oauth/status" && request.method === "GET") {
      requireValue(
        auth.browser &&
          !auth.actor.grant &&
          auth.actor.scopes.includes("admin"),
        "OWNER_CONNECTION_REQUIRED",
        "Provider connection status is restricted to the signed-in owner.",
        403,
      );
      const response = await invoke(env, auth.actor, "", {}, "/oauth/status");
      const connections = await response.json();
      return json(
        {
          providers: oauthConfiguration(env),
          connections: response.ok ? connections : [],
        },
        response.ok ? 200 : response.status,
      );
    }
    if (path.startsWith("/api/pilot/")) {
      requireValue(
        env.SIGNUP_MODE === "restricted",
        "PILOT_RESTRICTED_ONLY",
        "Controlled acceptance is available only in restricted staging.",
        403,
      );
      const action = path.slice("/api/pilot/".length);
      requireValue(
        ["status", "prepare", "confirm", "cancel", "recheck"].includes(action),
        "NOT_FOUND",
        "Unknown acceptance operation.",
        404,
      );
      requireValue(
        request.method === (action === "status" ? "GET" : "POST"),
        "METHOD_NOT_ALLOWED",
        "Use the documented acceptance method.",
        405,
      );
      const owner = await ownerAuthority(request, env, auth);
      const input = action === "status" ? {} : await request.json();
      const response = await invoke(
        env,
        auth.actor,
        "",
        { input, owner },
        "/pilot/" + action,
      );
      const result = (await response.json()) as Record<string, unknown>;
      return json(
        { ...result, ...(response.ok ? { owner: owner.proof } : {}) },
        response.status,
      );
    }
    if (path === "/api/session" && request.method === "GET")
      return json({
        workspace: auth.actor.workspace,
        actor: auth.actor.id,
        scopes: auth.actor.scopes,
        csrf: auth.csrf,
      });
    if (
      path === "/api/grants" &&
      ["GET", "POST", "DELETE"].includes(request.method)
    )
      return grants(request, env, auth);
    if (path === "/auth/logout" && request.method === "POST")
      return logout(request, env);
    if (path === "/api/connections/import" && request.method === "POST") {
      const response = await invoke(
        env,
        auth.actor,
        "",
        await request.json(),
        "/connect",
      );
      const value: any = await response.json();
      return json(value, response.status);
    }
    if (path === "/mcp")
      return mcp(request, env, auth.actor, async (name, input) => {
        const response = await invoke(env, auth.actor, name, input, auth.actor.id === nativeTestActor ? "/native-test" : "/operation");
        const value: any = await response.json();
        if (!response.ok)
          throw new Fault(
            value.error?.code || "OPERATION_FAILED",
            value.error?.message || "Operation failed.",
            response.status,
          );
        return value;
      });
    if (path.startsWith("/payments/") && request.method === "POST")
      return invoke(
        env,
        auth.actor,
        path.slice("/payments/".length),
        {},
        "/payment",
        {
          url: request.url,
          headers: Object.fromEntries(
            [...request.headers].filter(([key]) =>
              ["payment-authorization", "accept", "content-type"].includes(key),
            ),
          ),
        },
      );
    if (path.startsWith("/api/operations/") && request.method === "POST") {
      const operation = path.slice("/api/operations/".length);
      const input = await request.json();
      const response = await invoke(env, auth.actor, operation, input);
      return response;
    }
    return json(
      {
        error: { code: "NOT_FOUND", message: "Unknown route or HTTP method." },
      },
      404,
    );
  }
  if (!["GET", "HEAD"].includes(request.method))
    return json(
      {
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Use a documented endpoint.",
        },
      },
      405,
    );
  // Assets already resolves /app and /pilot to their HTML files. Rewriting to
  // .html here would create a canonical redirect loop.
  return env.ASSETS.fetch(request);
}

export default {
  async scheduled(_controller: ScheduledController, env: Env) {
    await expireIdentity(env);
    await recoverIdleSubscriptions(env);
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const requestId = crypto.randomUUID();
    let response: Response;
    try {
      response = await route(request, env, ctx);
    } catch (e) {
      response = errorResponse(e);
    }
    if (response.status >= 500)
      console.error(
        JSON.stringify({
          event: "request_failed",
          requestId,
          status: response.status,
          release: env.RELEASE_SHA,
        }),
      );
    const headers = new Headers(response.headers);
    headers.set("X-Request-ID", requestId);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Strict-Transport-Security", "max-age=31536000");
    headers.set("X-Frame-Options", "DENY");
    if (response.status === 429) headers.set("Retry-After", "60");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Origin-Agent-Cluster", "?1");
    headers.set("Permissions-Policy", "tools=(self)");
    headers.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    if (response.status === 401)
      headers.set("WWW-Authenticate", new URL(request.url).pathname === "/mcp" ? `Bearer resource_metadata="${env.PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="poststeward.agent"` : 'Bearer realm="poststeward"');
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<Env>;
