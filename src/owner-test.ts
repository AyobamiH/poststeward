import { digest, requireValue } from "./common.ts";
import { Engine } from "./engine.ts";
import type { EngineOptions } from "./engine.ts";
import { isAuthorized } from "./auth.ts";
import { workspaceQuarantined, EffectLedgerProviders } from "./effects.ts";
import { requireHostedExecutor } from "./runtime-coordination.ts";

import { SocialProviders } from "./providers.ts";
import type { Account, Actor, Delivery, Env, Store } from "./types.ts";

export const testActor = "owner-threads-acceptance-20261215";
export const nativeTestActor = "ChatGPT-Threads-acceptance-20261215";
const sunset = Date.parse("2026-12-16T12:00:00Z");
const duration = 3 * 60 * 60 * 1000;
const workspacePin =
  "9187719f7bc5ecf2260b7fbf7d615c363d1dcc553c8c33132901f31a7b62b28f";

const alias = "poststeward";
const project = "owner_threads_test";
export const trialOperations = new Set([
  "autonomy_list",
  "autonomy_request",
  "autonomy_submit",
  "preparation_export",
  "receipts_list",
  "receipt_get",
  "receipt_recheck",
]);
type Approval = {
  hash: string;
  until: number;
  binding: number;
  identity: string;
  owner: Actor;
  release: string;
};
function demand(ok: unknown): asserts ok {
  requireValue(
    ok,
    "OWNER_TEST_RESTRICTED",
    "This one-time Threads acceptance is unavailable or exceeds its authority.",
    403,
  );
}
// This one fixed public document ships in the signed release. Re-read its
// exact bytes at preparation, admission and dispatch, without anonymous GitHub
// API capacity. Never apply this path to a customer repository.
export async function deployedGuide(
  env: Pick<Env, "ASSETS" | "PUBLIC_ORIGIN" | "RELEASE_SHA">,
) {
  demand(/^[a-f0-9]{40}$/.test(env.RELEASE_SHA));
  const response = await env.ASSETS.fetch(
    new Request(new URL("/docs/agent-guide.md", env.PUBLIC_ORIGIN), {
      redirect: "manual",
    }),
  );
  demand(response.status === 200);
  const bytes = await response.arrayBuffer();
  const pin = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  demand(
    pin === "67a4e722317dd25d7abf6f4b2ae529a7722372b3f10518d2f71c296fe8579a83",
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return {
    sha: env.RELEASE_SHA,
    evidence: [
      {
        id: "doc-0",
        kind: "documentation" as const,
        text: text.slice(0, 12000),
        url:
          "https://github.com/AyobamiH/poststeward/blob/" +
          env.RELEASE_SHA +
          "/public/docs/agent-guide.md",
      },
    ],
    gaps:
      text.length > 12000
        ? ["doc-0: truncated; omitted text is not evidence."]
        : [],
    fetchedAt: Date.now(),
    coverage:
      "Public agent guide pinned to this release. Documentation does not prove adoption or outcomes.",
  };
}
export function mayResumeGuide(store: Store) {
  const jobs = store.list<{
    stage: string;
    status: string;
    error?: { code: string };
    campaign?: string;
    submittedDigest?: string;
  }>("preparation:");
  return (
    !store.list("delivery:").length &&
    !store.list("campaign:").length &&
    !store.get("writes") &&
    !store.get("containers") &&
    jobs.length === 1 &&
    jobs[0].stage === "source" &&
    jobs[0].status === "failed" &&
    jobs[0].error?.code === "PREPARATION_SOURCE_UNAVAILABLE" &&
    !jobs[0].campaign &&
    !jobs[0].submittedDigest
  );
}
export function trialStore(root: Store, native = false): Store {
  const prefix = (native ? nativeTestActor : testActor) + ":";
  return {
    get: <T>(key: string) =>
      root.get<T>(
        ["workspace", "paused", "account:" + alias].includes(key)
          ? key
          : prefix + key,
      ),
    put: (key, value) => root.put(prefix + key, value),
    delete: (key) => root.delete(prefix + key),
    list: <T>(key: string) => root.list<T>(prefix + key),
    tx: <T>(fn: () => T) => root.tx(fn),
  };
}
export function testDestination(account?: Account) {
  demand(
    account?.active &&
      account.provider === "threads" &&
      account.alias === alias &&
      account.identity.username.toLowerCase() === alias &&
      /^\d+$/.test(account.identity.id),
  );
  return account;
}
export function testCapacity(
  deliveries: Delivery[],
  at: number,
  until: number,
) {
  demand(
    at + 60000 < Math.min(until, sunset) &&
      deliveries.length < 2 &&
      deliveries.every(
        (d) =>
          d.status === "published_verified" &&
          d.postId &&
          d.verifiedParts === 1 &&
          d.account === alias &&
          d.provider === "threads",
      ),
  );
}
export function testOperation(name: string, input: any) {
  demand(trialOperations.has(name));
  if (name === "autonomy_submit") {
    const draft = input?.drafts?.[0];
    demand(
      input?.drafts?.length === 1 &&
        draft?.alias === alias &&
        typeof draft.text === "string" &&
        draft.text.length <= 450 &&
        !/https?:|@|www\./i.test(draft.text),
    );
  }
}
export function trialActive(root: Store, native = false) {
  const prefix = (native ? nativeTestActor : testActor) + ":";
  const saved = root.get<Approval>(prefix + "approval");
  return (
    !!saved &&
    Date.now() < Math.min(saved.until, sunset) &&
    !root.get(prefix + "stopped")
  );
}
// Narrow an already redeemed ChatGPT grant in place. One slot per pinned
// workspace, including stopped or expired grants. Refresh cannot extend it.
export async function narrowChatGPTGrant(
  env: Pick<Env, "IDENTITY" | "PUBLIC_ORIGIN">,
  workspace: string,
  hash: string,
  until: number,
  now = Date.now(),
) {
  demand(until > now && until <= now + duration && until < sunset);
  return env.IDENTITY.prepare(
    "UPDATE grants SET actor=?,scopes='[]',expires_at=? WHERE workspace=? AND token_hash=? AND actor GLOB 'ChatGPT-????????-????-????-????-????????????' AND expires_at>? AND revoked_at IS NULL " +
      "AND EXISTS(SELECT 1 FROM chatgpt_oauth WHERE grant_id=? AND resource=? AND code_hash IS NULL AND access_until>?) " +
      "AND NOT EXISTS(SELECT 1 FROM grants WHERE workspace=? AND actor=?)",
  )
    .bind(
      nativeTestActor,
      until,
      workspace,
      hash,
      until,
      hash,
      env.PUBLIC_ORIGIN + "/mcp",
      now,
      workspace,
      nativeTestActor,
    )
    .run();
}

export async function ownerTest(
  root: Store,
  env: Env,
  workspace: string,
  options: Pick<EngineOptions, "billing" | "wake">,
  call?: { actor: Actor; name: string; input: any },
  native = false,
) {
  demand(
    env.DEPLOY_ENV === "production" &&
      env.PUBLIC_ORIGIN === "https://app.poststeward.com" &&
      (await digest(workspace)) === workspacePin,
  );
  const principal = native ? nativeTestActor : testActor;
  const store = trialStore(root, native);
  let saved = store.get<Approval>("approval");
  if (call && !call.actor.grant) {
    demand(
      call.actor.workspace === workspace &&
        call.actor.scopes.includes("admin") &&
        (await isAuthorized(call.actor, env)),
    );
    if (call.name === "stop") {
      store.put("stopped", true);
      await env.IDENTITY.prepare(
        "UPDATE grants SET revoked_at=? WHERE workspace=? AND actor=? AND revoked_at IS NULL",
      )
        .bind(Date.now(), workspace, principal)
        .run();
      return { stopped: true };
    }
    demand(
      call.name === "approve" &&
        typeof call.input?.hash === "string" &&
        /^[a-f0-9]{64}$/.test(call.input.hash),
    );
    if (saved)
      demand(
        saved.hash === call.input.hash && saved.owner.id === call.actor.id,
      );
  } else if (call) {
    demand(
      call.actor.workspace === workspace &&
        call.actor.id === principal &&
        call.actor.grant === saved?.hash,
    );
    testOperation(call.name, call.input);
  }
  const open = () =>
    env.ADVANCED_ENABLED === "true" &&
    env.PUBLISHING_PAUSED !== "true" &&
    !root.get("paused") &&
    !store.get("stopped") &&
    Date.now() < sunset;
  demand(
    open() &&
      !(await workspaceQuarantined(env.IDENTITY, workspace)).quarantined,
  );
  await requireHostedExecutor(env.IDENTITY, workspace);
  const account = testDestination(store.get<Account>("account:" + alias));
  if (!saved) {
    demand(
      call &&
        !call.actor.grant &&
        call.name === "approve" &&
        Date.now() + duration < sunset,
    );
    const hash = call.input.hash,
      until = Date.now() + duration;
    // Empty ordinary scopes. D1 survives an object rollback; no replacement or renewal.
    const result = native
      ? await narrowChatGPTGrant(env, workspace, hash, until)
      : await env.IDENTITY.prepare(
          "INSERT INTO grants (token_hash,workspace,actor,scopes,expires_at,revoked_at) SELECT ?,?,?,'[]',?,NULL WHERE NOT EXISTS (SELECT 1 FROM grants WHERE workspace=? AND actor=?)",
        )
          .bind(hash, workspace, principal, until, workspace, principal)
          .run();
    demand(result.meta.changes === 1);
    saved = {
      hash,
      until,
      owner: call.actor,
      identity: account.identity.id,
      binding: account.version,
      release: env.RELEASE_SHA,
    };
    store.tx(() => {
      store.put("approval", saved);
      store.put("project:" + project, {
        id: project,
        name: "Owner Threads acceptance",
        accounts: [alias],
      });
    });
  }
  // The same signed-in owner must re-confirm the original grant after the
  // source-only failure. No new key, time, permissions or delivery capacity.
  if (
    saved.release !== env.RELEASE_SHA &&
    call &&
    !call.actor.grant &&
    call.name === "approve"
  ) {
    demand(
      saved.release === "de1fc8522d12b145c2163eb77979fb8cd9693660" &&
        saved.until > Date.now() &&
        saved.binding === account.version &&
        saved.identity === account.identity.id,
    );
    await deployedGuide(env);
    demand(
      await isAuthorized(
        { workspace, id: principal, grant: saved.hash, scopes: [] },
        env,
      ),
    );
    demand(open() && mayResumeGuide(store));
    saved = { ...saved, release: env.RELEASE_SHA };
    store.put("approval", saved);
  }
  const approval = saved;
  const producer: Actor = {
    workspace,
    id: principal,
    grant: approval.hash,
    scopes: ["read", "campaign:write", "publish", "schedule"],
  };
  const active = () => {
    const current = store.get<Account>("account:" + alias);
    return (
      open() &&
      Date.now() < approval.until &&
      approval.release === env.RELEASE_SHA &&
      current?.version === approval.binding &&
      testDestination(current).identity.id === approval.identity
    );
  };
  const authorised = async () =>
    active() &&
    (await isAuthorized(producer, env)) &&
    (await isAuthorized(approval.owner, env)) &&
    active();
  demand(await authorised());
  const deliveries = () => store.list<Delivery>("delivery:");
  const charge = (key: string, limit: number) =>
    store.tx(() => {
      const count = store.get<number>(key) ?? 0;
      demand(active() && count < limit);
      store.put(key, count + 1);
    });
  const providers = new SocialProviders(
    fetch,
    env.LINKEDIN_VERSION,
    async (url, method) => {
      const target = new URL(url);
      demand(
        target.origin === "https://graph.threads.net" && (await authorised()),
      );
      await requireHostedExecutor(env.IDENTITY, workspace);
      demand(
        !(await workspaceQuarantined(env.IDENTITY, workspace)).quarantined,
      );
      if (method !== "GET") {
        const path = "/v1.0/" + approval.identity + "/threads";
        demand(
          method === "POST" &&
            (target.pathname === path || target.pathname === path + "_publish"),
        );
        if (target.pathname === path + "_publish") {
          // The standard ledger already acquired this intent. Count it as spent even
          // if the HTTP response is lost or the workspace is restored from backup.
          const counts = await env.IDENTITY.prepare(
            "SELECT count(*) AS n, count(CASE WHEN status='verified' THEN 1 END) AS verified FROM external_effects WHERE workspace=? AND provider='threads' AND created_at>=?",
          )
            .bind(workspace, approval.until - duration)
            .first<{ n: number; verified: number }>();
          demand(
            counts &&
              counts.n >= 1 &&
              counts.n <= 2 &&
              counts.verified === counts.n - 1,
          );
          charge("writes", 2);
        } else charge("containers", 2);
      }
      charge("calls", 80);
    },
  );
  const identity = providers.identity.bind(providers);
  providers.identity = async (...args) => {
    demand(args[0] === "threads");
    const live = await identity(...args);
    demand(
      live.id === approval.identity && live.username.toLowerCase() === alias,
    );
    return live;
  };
  const engine = new Engine(
    store,
    env,
    new EffectLedgerProviders(providers, env.IDENTITY, workspace),
    {
      ...options,
      ownerTest: {
        active,
        capacity: (at, targets) => {
          demand(active() && targets.length === 1 && targets[0] === alias);
          testCapacity(deliveries(), at, approval.until);
        },
      },
      authorized: async (actor) =>
        actor.workspace === workspace &&
        (actor.grant
          ? actor.grant === producer.grant && actor.id === principal
          : actor.id === approval.owner.id) &&
        (await authorised()),
      resolveProducerGrant: async (hash, ws) =>
        ws === workspace && hash === approval.hash ? producer : undefined,
      source: async () => {
        throw new Error("No profile source in acceptance");
      },
      preparationEvidence: async (selection) => {
        demand(
          selection.repository === "AyobamiH/poststeward" &&
            !selection.allowPrivate &&
            (await authorised()),
        );
        charge("sources", 20);
        demand(
          selection.sourceKind === "repository" &&
            selection.releaseTag === "main" &&
            !selection.allowUnreleased &&
            !selection.previousTag &&
            selection.documentationPaths.length === 1 &&
            selection.documentationPaths[0] === "public/docs/agent-guide.md",
        );
        return deployedGuide(env);
      },
    },
  );
  let result: unknown;
  if (!call) {
    await engine.tick();
    await engine.preparation.tick();
  } else if (call.actor.grant) {
    if (call.name === "autonomy_request")
      testCapacity(deliveries(), Date.now(), approval.until);
    result = await engine.run(call.name, call.input, producer);
  } else {
    if (!store.get("autonomy:" + project)) {
      await engine.run(
        "autonomy_configure",
        {
          project,
          selection: {
            sourceKind: "repository",
            repository: "AyobamiH/poststeward",
            releaseTag: "main",
            documentationPaths: ["public/docs/agent-guide.md"],
            allowPrivate: false,
            allowUnreleased: false,
          },
          context: {
            audience: "Software engineers running publishing agents",
            objective:
              "Help operators make publishing and retry decisions from evidence",
            brandVoice: "Practical, concise British English",
            productContext:
              "PostSteward documents scoped publishing and provider verification",
            exclusions:
              "No personal data, private details, promotions or outcome guarantees",
            callToAction: "Offer one practical check",
          },
          enabled: true,
          intervalMinutes: 15,
          stockFloor: 1,
          maxDailyDeliveries: 2,
          producer: { kind: "external_agent", grant: approval.hash },
          idempotencyKey: principal,
        },
        approval.owner,
      );
    }
    result = {
      project,
      until: new Date(approval.until).toISOString(),
      destination: "@poststeward",
      limit: 2,
    };
  }
  await engine.scheduleNext();
  await engine.preparation.scheduleNext();
  return result;
}
