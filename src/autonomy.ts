import { deliveryDeadline } from "./delivery-deadline.ts";
import { matchesPolicy, type Sponsorship } from "./sponsored.ts";
import { Fault, requireValue, uid } from "./common.ts";
import type { Context, Selection } from "./preparation-contracts.ts";
import type {
  ExternalPreparationSubmission,
  ExternalSourceRefresh,
  Preparation,
  PreparationJob,
} from "./preparation.ts";
import type {
  Account,
  Actor,
  Campaign,
  Delivery,
  Project,
  Store,
} from "./types.ts";

export type StandingProducer =
  { kind: "workspace_model" } | { kind: "external_agent"; grant: string };

export interface StandingAuthority {
  project: string;
  producer?: StandingProducer;
  producerAuthority?: Actor;
  revision: number;
  enabled: boolean;
  selection: Selection;
  context: Context;
  accounts: { alias: string; binding: number; identity: string }[];
  intervalMinutes: number;
  stockFloor: number;
  maxDailyDeliveries: number;
  sponsoredStart?: number;
  window?: { endsAt: number; maxPosts: number; reserved: number };
  authority: Actor;
  nextRun: number;
  job?: string;
  error?: string;
  deferred?: string;
}
export type StandingAdmission = {
  revision: number;
  preparation: string;
  digest: string;
};

/** One bounded supply controller. The existing engine remains the only publisher. */
export class Autonomy {
  constructor(
    private store: Store,
    private preparation: Preparation,
    private options: {
      now: () => number;
      wake: (at: number) => Promise<void>;
      authorized: (actor: Actor) => Promise<boolean>;
      resolveProducerGrant?: (
        grant: string,
        workspace: string,
      ) => Promise<Actor | undefined>;
      paid: (policy: StandingAuthority) => boolean;
      sponsor?: Sponsorship | null;
      paused: () => boolean;
      reserve: (
        campaign: string,
        at: number,
        actor: Actor,
        admission: StandingAdmission,
      ) => Promise<unknown>;
    },
  ) {}

  private policies() {
    return this.store.list<StandingAuthority>("autonomy:");
  }
  private activeStock(policy: StandingAuthority) {
    return this.store.list<Delivery>("delivery:").filter((d) => {
      if (d.project !== policy.project ||
          !policy.accounts.some((account) => account.alias === d.account)) return false;
      if (d.status === "executing" || d.status === "waiting_container") return true;
      if (d.status !== "scheduled") return false;
      // An untouched reservation from a superseded policy cannot dispatch.
      // Preserve its ledger entry for spacing, daily limits and audit. Treat
      // any possible provider work as occupied until reconciled.
      return !d.standing || d.standing.revision === policy.revision ||
        !!(d.claimId || d.claimUntil || d.containerId || d.postId || d.partIds?.length ||
          d.verifiedParts || d.failedPartIndex != null || d.containerChecks || d.nextCheck ||
          (d.phase && d.phase !== "identity"));
    });
  }
  private stock(policy: StandingAuthority, active = this.activeStock(policy)) {
    return policy.accounts.map(({ alias }) => {
      const available = active.filter(
        (delivery) => delivery.account === alias,
      ).length;
      return {
        alias,
        available,
        deficit: Math.max(0, policy.stockFloor - available),
      };
    });
  }
  private windowState(policy: StandingAuthority) {
    if (!policy.window) return undefined;
    if (this.options.now() >= policy.window.endsAt) return "expired";
    if (policy.window.reserved >= policy.window.maxPosts) return "exhausted";
    return "open";
  }
  private public(policy: StandingAuthority) {
    const { authority, producerAuthority, ...value } = policy;
    return {
      ...value,
      ...(policy.window ? {windowState: this.windowState(policy)} : {}),
      stock: this.stock(policy),
      request: policy.job
        ? {
            preparation: policy.job,
            status:
              this.store.get<PreparationJob>("preparation:" + policy.job)
                ?.status || "missing",
          }
        : null,
    };
  }
  list() {
    return this.policies().map((policy) => this.public(policy));
  }
  private owner(actor: Actor) {
    requireValue(
      !actor.grant && actor.scopes.includes("admin"),
      "OWNER_AUTHORITY_REQUIRED",
      "The workspace owner must choose standing publishing authority.",
      403,
    );
  }
  private async resolveProducer(grant: string, workspace: string) {
    requireValue(
      this.options.resolveProducerGrant,
      "AUTONOMY_PRODUCER_UNAVAILABLE",
      "External producer grant verification is unavailable.",
      503,
    );
    const actor = await this.options.resolveProducerGrant(grant, workspace);
    requireValue(
      actor?.grant === grant &&
        actor.workspace === workspace &&
        !!actor.id &&
        !actor.scopes.includes("admin") &&
        (["read", "campaign:write", "publish", "schedule"] as const).every(
          (scope) => actor.scopes.includes(scope),
        ),
      "AUTONOMY_PRODUCER_REQUIRED",
      "Choose an active grant in this workspace with read, campaign:write, publish and schedule authority.",
      403,
    );
    requireValue(
      await this.options.authorized(actor),
      "AUTONOMY_PRODUCER_REQUIRED",
      "The external producer grant expired or was revoked.",
      403,
    );
    return actor;
  }
  private async assertProducer(policy: StandingAuthority, actor?: Actor) {
    requireValue(
      policy.producer?.kind === "external_agent" && policy.producerAuthority,
      "AUTONOMY_PRODUCER_REQUIRED",
      "This project has no external producer authority.",
      403,
    );
    const current = await this.resolveProducer(
      policy.producer.grant,
      policy.authority.workspace,
    );
    requireValue(
      current.id === policy.producerAuthority.id &&
        current.grant === policy.producerAuthority.grant &&
        (!actor ||
          (actor.workspace === current.workspace &&
            actor.id === current.id &&
            actor.grant === current.grant &&
            (["read", "campaign:write", "publish", "schedule"] as const).every(
              (scope) => actor.scopes.includes(scope),
            ))),
      "AUTONOMY_PRODUCER_REQUIRED",
      "Only the owner-selected external producer can supply this project.",
      403,
    );
    return current;
  }
  private runnable(policy: StandingAuthority) {
    if (policy.window && this.windowState(policy) !== "open") return false;
    return (
      policy.producer?.kind !== "external_agent" ||
      (policy.job &&
        this.store.get<PreparationJob>("preparation:" + policy.job)?.status !==
          "awaiting_submission")
    );
  }
  async configure(input: any, actor: Actor) {
    this.owner(actor);
    requireValue(
      input.selection.sourceKind !== "repository" ||
        (!input.selection.previousTag &&
          input.selection.documentationPaths.length > 0),
      "PREPARATION_DOCUMENT_SELECTION_REQUIRED",
      "Select one to three project documentation paths; release comparisons do not apply to a repository snapshot.",
      422,
    );
    const project = this.store.get<Project>("project:" + input.project);
    requireValue(
      project && project.accounts.length <= 3,
      "AUTONOMY_PROJECT_REQUIRED",
      "Choose a project with one to three connected destinations.",
      409,
    );
    requireValue(!input.window || project.accounts.length === 1,
      "WINDOW_SINGLE_ACCOUNT", "Choose one destination for a limited run.", 422);
    const producer: StandingProducer = input.producer || {
      kind: "workspace_model",
    };
    const producerAuthority =
      producer.kind === "external_agent"
        ? await this.resolveProducer(producer.grant, actor.workspace)
        : undefined;
    if (producer.kind === "workspace_model")
      requireValue(
        this.preparation.status().configured,
        "MODEL_NOT_CONNECTED",
        "Connect your bounded workspace model account first.",
        409,
      );
    const accounts = project.accounts.map((alias) => {
      const account = this.store.get<Account>("account:" + alias);
      requireValue(
        account?.active,
        "ACCOUNT_NOT_CONNECTED",
        "Every selected destination must be connected.",
        409,
      );
      return { alias, binding: account.version, identity: account.identity.id };
    });
    const previous = this.store.get<StandingAuthority>(
      "autonomy:" + project.id,
    );
    const sponsor = this.options.sponsor;
    // A changed policy revision would invalidate queued deliveries and refund
    // local reservations. Never switch into or out of buffering mid-sponsorship.
    if (sponsor && previous?.sponsoredStart === sponsor.starts)
      requireValue(previous.stockFloor === 1 && input.stockFloor === 1,
        "SPONSOR_SCOPE", "Buffered runs require a fresh sponsorship.", 409);
    const policy: StandingAuthority = {
      ...(sponsor ? {sponsoredStart:sponsor.starts} : {}),
      project: project.id,
      producer,
      ...(producerAuthority ? { producerAuthority } : {}),
      revision: (previous?.revision || 0) + 1,
      enabled: input.enabled,
      selection: input.selection,
      context: input.context,
      intervalMinutes: input.intervalMinutes,
      stockFloor: input.stockFloor,
      maxDailyDeliveries: input.maxDailyDeliveries,
      ...(input.window ? {window: {
        endsAt: Math.min(sponsor?.ends ?? Infinity, this.options.now() + input.window.durationHours * 3600000),
        maxPosts: input.window.maxPosts, reserved: 0,
      }} : {}),
      accounts,
      authority: actor,
      nextRun: this.options.now(),
    };
    requireValue(!sponsor || (matchesPolicy(sponsor,policy) && this.options.paid(policy)),
      "SPONSOR_SCOPE","This configuration is outside the sponsored project.",403);
    this.store.put("autonomy:" + project.id, policy);
    return this.public(policy);
  }
  pause(project: string, actor: Actor) {
    this.owner(actor);
    const policy = this.store.get<StandingAuthority>("autonomy:" + project);
    requireValue(
      policy,
      "AUTONOMY_NOT_CONFIGURED",
      "This project has no standing authority.",
      404,
    );
    policy.enabled = false;
    policy.revision++;
    this.store.put("autonomy:" + project, policy);
    return this.public(policy);
  }
  assertCurrent(project: string, revision: number) {
    const policy = this.store.get<StandingAuthority>("autonomy:" + project);
    const routing = this.store.get<Project>("project:" + project);
    requireValue(
      policy?.enabled &&
        policy.revision === revision &&
        this.windowState(policy) !== "expired" &&
        this.options.paid(policy) &&
        !this.options.paused(),
      "STANDING_AUTHORITY_CHANGED",
      "Standing publishing authority is paused, expired or changed.",
      409,
    );
    requireValue(
      routing &&
        JSON.stringify([...routing.accounts].sort()) ===
          JSON.stringify(policy.accounts.map((a) => a.alias).sort()) &&
        policy.accounts.every((a) => {
          const current = this.store.get<Account>("account:" + a.alias);
          return (
            current?.active &&
            current.version === a.binding &&
            current.identity.id === a.identity
          );
        }),
      "STANDING_ACCOUNT_DRIFT",
      "Project or destination authority changed.",
      409,
    );
    return policy;
  }
  // Called inside the same transaction as the delivery and fingerprint.
  // Never free a slot on cancellation, timeout or an ambiguous write.
  commitReservation(prepared: Delivery[], admission: StandingAdmission) {
    const policy = this.assertCurrent(prepared[0].project, admission.revision);
    requireValue(policy.job === admission.preparation, "AUTONOMY_JOB_CHANGED",
      "The request has already been consumed or replaced.", 409);
    if (policy.window) {
      requireValue(this.windowState(policy) === "open" && prepared.length === 1 &&
        prepared[0].publication?.parts.length === 1 &&
        prepared[0].dueAt < policy.window.endsAt,
        "AUTONOMY_WINDOW_LIMIT", "Only a single post within the authorised run can be reserved.", 409);
      policy.window.reserved++;
    }
    policy.job = undefined;
    policy.nextRun = this.options.now() + 1000;
    this.store.put("autonomy:" + policy.project, policy);
  }
  async assertAdmission(campaign: Campaign, admission: StandingAdmission) {
    const policy = this.assertCurrent(campaign.project, admission.revision);
    requireValue(
      await this.options.authorized(policy.authority),
      "STANDING_AUTHORITY_EXPIRED",
      "The original standing authority was revoked.",
      403,
    );
    this.assertCurrent(campaign.project, admission.revision);
    if (policy.producer?.kind === "external_agent")
      await this.assertProducer(policy);
    this.assertCurrent(campaign.project, admission.revision);
    const job = this.store.get<PreparationJob>(
      "preparation:" + admission.preparation,
    );
    requireValue(
      job?.campaign === campaign.id &&
        job.digest === admission.digest &&
        job.standingRevision === admission.revision &&
        job.status === "handed_off" &&
        (policy.producer?.kind === "external_agent"
          ? job.producer === "external_agent" &&
            job.actor.grant === policy.producer.grant &&
            job.actor.id === policy.producerAuthority?.id &&
            job.actor.workspace === policy.authority.workspace
          : job.producer !== "external_agent"),
      "STANDING_ADMISSION_REQUIRED",
      "Only checked, immutable editorial supply admitted under this project policy can publish autonomously.",
      409,
    );
    requireValue(
      await this.options.authorized(job!.actor),
      "PREPARATION_AUTHORITY_EXPIRED",
      "Original editorial request authority expired.",
      403,
    );
    this.assertCurrent(campaign.project, admission.revision);
  }
  async freshSource(campaign: Campaign, admission: StandingAdmission, delivery: Delivery) {
    const policy = this.assertCurrent(campaign.project, admission.revision);
    if (policy.sponsoredStart !== undefined && policy.stockFloor > 1) {
      // Never let queued work overtake a blocked or uncertain provider effect.
      const earlier = this.store.list<Delivery>("delivery:").filter(d =>
        d.project === policy.project && d.standing?.revision === policy.revision &&
        d.id !== delivery.id && d.dueAt <= delivery.dueAt);
      requireValue(earlier.every(d => d.status === "published_verified" && !!d.postId),
        "STANDING_PREDECESSOR_UNVERIFIED", "An earlier delivery needs reconciliation.", 409);
    }
    await this.assertAdmission(campaign, admission);
    await this.preparation.assertSourceCurrent(admission.preparation);
    await this.assertAdmission(campaign, admission);
  }
  async scheduleNext() {
    const policies = this.policies().filter(
      (p) => p.enabled && !p.error && this.options.paid(p) && this.runnable(p),
    );
    if (policies.length && !this.options.paused())
      await this.options.wake(
        Math.max(
          this.options.now() + 1000,
          Math.min(...policies.map((p) => p.nextRun)),
        ),
      );
  }
  private hold(policy: StandingAuthority, error: unknown) {
    const code = error instanceof Fault ? error.code : "AUTONOMY_UNAVAILABLE";
    const unstarted =
      !policy.job || !this.store.get("preparation:" + policy.job);
    if (
      unstarted &&
      ["PREPARATION_DAILY_LIMIT", "PREPARATION_COST_LIMIT"].includes(code)
    ) {
      policy.job = undefined;
      policy.error = undefined;
      policy.deferred = code;
      const date = new Date(this.options.now()).toISOString().slice(0, 10);
      policy.nextRun = Date.parse(date + "T00:00:00Z") + 86400000 + 1000;
    } else policy.error = code;
    this.store.put("autonomy:" + policy.project, policy);
  }
  private async beginRequest(
    policy: StandingAuthority,
    actor: Actor,
  ): Promise<{ id: string; reused?: boolean }> {
    if (policy.producer?.kind === "external_agent")
      await this.assertProducer(policy, actor);
    else this.preparation.assertRequestAuthority(actor, policy.selection);
    policy = this.assertCurrent(policy.project, policy.revision);
    requireValue(this.windowState(policy) !== "exhausted", "AUTONOMY_WINDOW_LIMIT",
      "All slots for this run have been reserved.", 409);
    if (policy.job) return { id: policy.job, reused: true };
    const id = uid();
    const input = {
      id,
      project: policy.project,
      selection: policy.selection,
      context: policy.context,
    };
    this.preparation.trimConsumedStandingHistory();
    if (policy.producer?.kind === "external_agent") {
      const job = await this.preparation.createExternal(
        input,
        actor,
        policy.revision,
        () => {
          const current = this.assertCurrent(policy.project, policy.revision);
          if (current.job) return current.job;
          current.job = id;
          current.deferred = undefined;
          current.nextRun = this.options.now() + 1000;
          this.store.put("autonomy:" + current.project, current);
          return id;
        },
      );
      return { id: job.id, reused: job.reused };
    }
    policy.job = id;
    policy.deferred = undefined;
    policy.nextRun = this.options.now() + 1000;
    this.store.put("autonomy:" + policy.project, policy);
    try {
      const job = await this.preparation.create(input, actor, policy.revision);
      return { id: job.id };
    } catch (error) {
      if (
        this.store.get<StandingAuthority>("autonomy:" + policy.project)
          ?.revision === policy.revision
      ) {
        this.hold(policy, error);
      }
      throw error;
    }
  }
  async request(
    project: string,
    actor: Actor,
    refreshSource?: ExternalSourceRefresh,
  ) {
    const current = this.store.get<StandingAuthority>("autonomy:" + project);
    requireValue(
      current,
      "AUTONOMY_NOT_CONFIGURED",
      "The owner must configure standing authority first.",
      409,
    );
    const policy = this.assertCurrent(project, current.revision);
    if (actor.id.startsWith("ChatGPT-"))
      requireValue(policy.producer?.kind === "external_agent", "AUTONOMY_PRODUCER_REQUIRED",
        "Select this ChatGPT grant as the external producer before requesting work.", 403);
    if (refreshSource) return this.refreshSource(policy, refreshSource, actor);
    requireValue(
      !policy.error,
      "AUTONOMY_EDITORIAL_HOLD",
      "Inspect the existing editorial hold before requesting more work.",
      409,
    );
    requireValue(
      await this.options.authorized(actor),
      "PREPARATION_AUTHORITY_EXPIRED",
      "Requesting agent authority expired.",
      403,
    );
    this.assertCurrent(project, current.revision);
    if (policy.producer?.kind === "external_agent")
      await this.assertProducer(policy, actor);
    this.assertCurrent(project, current.revision);
    const latest = this.store.get<StandingAuthority>("autonomy:" + project)!;
    if (this.windowState(latest) === "exhausted") return { project, status: "exhausted" };
    if (latest.deferred && latest.nextRun > this.options.now())
      return { project, status: "budget_deferred", nextRun: latest.nextRun };
    if (latest.job) return { project, preparation: latest.job, reused: true };
    if (this.stock(latest).every((target) => target.deficit === 0))
      return { project, status: "stock_adequate" };
    const job = await this.beginRequest(latest, actor);
    return { project, preparation: job.id, reused: job.reused === true };
  }
  private async refreshSource(
    policy: StandingAuthority,
    input: ExternalSourceRefresh,
    actor: Actor,
  ) {
    await this.assertProducer(policy, actor);
    const current = this.assertCurrent(policy.project, policy.revision);
    const job = this.preparation.get(input.preparation);
    requireValue(
      current.job === job.id &&
        job.project === policy.project &&
        job.standingRevision === policy.revision &&
        job.producer === "external_agent" &&
        job.actor.workspace === actor.workspace &&
        job.actor.id === actor.id &&
        job.actor.grant === actor.grant,
      "STANDING_ADMISSION_REQUIRED",
      "Refresh only the current source request for this project and producer.",
      409,
    );
    return this.preparation.refreshExternalSource(input, actor, () => {
      const latest = this.assertCurrent(policy.project, policy.revision);
      requireValue(
        latest.job === job.id,
        "STANDING_ADMISSION_CHANGED",
        "The source request changed before refresh.",
        409,
      );
      latest.error = undefined;
      latest.deferred = undefined;
      latest.nextRun = this.options.now();
      this.store.put("autonomy:" + policy.project, latest);
    });
  }
  async submit(input: ExternalPreparationSubmission, actor: Actor) {
    const saved = this.store.get<StandingAuthority>(
      "autonomy:" + input.project,
    );
    requireValue(
      saved?.producer?.kind === "external_agent",
      "AUTONOMY_PRODUCER_REQUIRED",
      "Configure this project for its named external producer first.",
      403,
    );
    const policy = this.assertCurrent(input.project, saved.revision);
    await this.assertProducer(policy, actor);
    this.assertCurrent(input.project, saved.revision);
    const job = this.preparation.get(input.preparation);
    requireValue(
      job.project === input.project &&
        job.standingRevision === policy.revision &&
        job.producer === "external_agent" &&
        job.actor.workspace === actor.workspace &&
        job.actor.id === actor.id &&
        job.actor.grant === actor.grant &&
        (policy.job === job.id || job.status === "handed_off"),
      "STANDING_ADMISSION_REQUIRED",
      "Submit only the current immutable source request for this project and producer.",
      409,
    );
    return this.preparation.submitExternal(input, actor, () => {
      const current = this.assertCurrent(input.project, policy.revision);
      requireValue(
        current.job === job.id,
        "STANDING_ADMISSION_CHANGED",
        "The standing request changed during submission.",
        409,
      );
      current.error = undefined;
      current.nextRun = this.options.now();
      this.store.put("autonomy:" + input.project, current);
    });
  }
  async tick() {
    if (this.options.paused()) return;
    // Fair round-robin by due time, at most one project per alarm.
    const policy = this.policies()
      .filter(
        (p) =>
          p.enabled && this.options.paid(p) &&
          !p.error &&
          this.runnable(p) &&
          p.nextRun <= this.options.now(),
      )
      .sort((a, b) => a.nextRun - b.nextRun)[0];
    if (!policy) return;
    const revision = policy.revision;
    const requestId = policy.job;
    let preparationRevision: number | undefined;
    const currentRequest = () => {
      const current = this.store.get<StandingAuthority>(
        "autonomy:" + policy.project,
      );
      return (
        current?.revision === revision &&
        (!requestId ||
          (current.job === requestId &&
            (preparationRevision === undefined ||
              this.store.get<PreparationJob>("preparation:" + requestId)
                ?.revision === preparationRevision)))
      );
    };
    try {
      this.assertCurrent(policy.project, revision);
      requireValue(
        await this.options.authorized(policy.authority),
        "STANDING_AUTHORITY_EXPIRED",
        "Standing authority was revoked.",
        403,
      );
      this.assertCurrent(policy.project, revision);
      if (!currentRequest()) return;
      if (policy.job) {
        const job = this.store.get<PreparationJob>("preparation:" + policy.job);
        requireValue(
          job,
          "AUTONOMY_JOB_MISSING",
          "The durable editorial request is unavailable.",
          409,
        );
        preparationRevision = job.revision;
        if (["queued", "running"].includes(job.status)) {
          policy.nextRun = this.options.now() + 60000;
        } else {
          requireValue(
            ["review", "approved", "handed_off"].includes(job.status),
            "AUTONOMY_EDITORIAL_HOLD",
            job.error?.message ||
              "Editorial supply needs attention; no automatic model retry.",
            409,
          );
          requireValue(
            JSON.stringify(job.selection) ===
              JSON.stringify(policy.selection) &&
              JSON.stringify(job.context) === JSON.stringify(policy.context),
            "AUTONOMY_CONTEXT_DRIFT",
            "Source or editorial context changed outside standing authority.",
            409,
          );
          const result = await this.preparation.admitStanding(
            job.id,
            revision,
            policy.authority,
          );
          this.assertCurrent(policy.project, revision);
          const campaign = this.store.get<Campaign>(
            "campaign:" + result.campaign,
          )!;
          const deliveries = this.store
            .list<Delivery>("delivery:")
            .filter((d) => d.project === policy.project);
          // Pace each destination after its last reservation; ambiguous effects consume capacity.
          const latest = Math.max(
            this.options.now(),
            ...deliveries
              .filter((d) => d.status !== "cancelled")
              .map((d) => d.dueAt + policy.intervalMinutes * 60000),
          );
          let at = latest;
          for (let day = 0; day < 8; day++) {
            const date = new Date(at).toISOString().slice(0, 10);
            if (
              policy.accounts.every(
                (a) =>
                  deliveries.filter(
                    (d) =>
                      d.account === a.alias &&
                      d.status !== "cancelled" &&
                      new Date(d.dueAt).toISOString().slice(0, 10) === date,
                  ).length < policy.maxDailyDeliveries,
              )
            )
              break;
            at = Date.parse(date + "T00:00:00Z") + 86400000;
          }
          const allocationDay = new Date(at).toISOString().slice(0, 10);
          requireValue(
            policy.accounts.every(
              (a) =>
                deliveries.filter(
                  (d) =>
                    d.account === a.alias &&
                    d.status !== "cancelled" &&
                    new Date(d.dueAt).toISOString().slice(0, 10) ===
                      allocationDay,
                ).length < policy.maxDailyDeliveries,
            ),
            "AUTONOMY_CAPACITY_HOLD",
            "No authorised daily slot exists in the bounded allocation horizon.",
            409,
          );
          await this.options.reserve(campaign.id, at, {
            ...policy.authority,
            deliveryScope: "automation",
            ...(job.producer === "external_agent" ? { deliveryProducer: job.actor } : {}),
          }, {
            revision,
            preparation: job.id,
            digest: result.digest!,
          });
          // reserve has atomically consumed this job. Never write the stale policy back.
          return;
        }
      } else {
        const active = this.activeStock(policy);
        if (this.stock(policy, active).some((target) => target.deficit > 0)) {
          const result = await this.beginRequest(policy, policy.authority);
          policy.job = result.id;
          policy.nextRun = this.options.now() + 1000;
        } else policy.nextRun = Math.min(...active.map((d) => deliveryDeadline(d, this.options.now()) + 1000));
      }
      if (currentRequest())
        this.store.put("autonomy:" + policy.project, policy);
    } catch (error) {
      // A source refresh or edit can invalidate an admission while its reads
      // are in flight. Its stale failure must not hold the newer request.
      if (!currentRequest()) return;
      this.hold(policy, error);
    }
  }
}
