import { Engine } from "./engine.ts";
import { requireValue } from "./common.ts";
import type { Actor, Env, Store } from "./types.ts";
import { reviewWorkspace } from "./directory-login.ts";

export const sampleReadTools: ReadonlySet<string> = new Set([
  "accounts_list",
  "projects_list",
  "autonomy_list",
  "receipts_list",
  "receipt_get",
  "workspace_status",
  "publishing_capabilities",
]);
function blocked(): never {
  throw new Error(
    "This sample workspace does not allow publication, billing or external requests.",
  );
}

// Run the normal operation schemas, selection, stock and receipt handlers
// over a fixed sample. There is no customer store, scheduler or provider.
export async function sampleRead(
  env: Env,
  actor: Actor,
  name: string,
  input: unknown,
) {
  requireValue(
    actor.workspace === reviewWorkspace &&
      actor.id.startsWith("ChatGPT-Sample-") &&
      actor.grant &&
      actor.scopes.includes("read") &&
      sampleReadTools.has(name),
    "SAMPLE_ONLY",
    "Only sample workspace, stock and delivery inspection are available.",
    403,
  );
  const identity = { username: "sample_updates", id: "sample-identity" };
  const account = "sample_updates",
    project = "sample_release";
  const data = new Map<string, unknown>([
    ["workspace", reviewWorkspace],
    ["paused", true],
    [
      "account:" + account,
      {
        alias: account,
        identity,
        provider: "threads",
        version: 1,
        active: true,
        sample: true,
      },
    ],
    [
      "project:" + project,
      {
        id: project,
        name: "Sample release notes",
        accounts: [account],
        sample: true,
      },
    ],
    [
      "autonomy:" + project,
      {
        project,
        enabled: false,
        revision: 1,
        accounts: [{ alias: account, binding: 1, identity: identity.id }],
        stockFloor: 2,
        maxDailyDeliveries: 2,
        intervalMinutes: 60,
        sample: true,
      },
    ],
  ]);
  const records = [
    [
      "sample_verified",
      "published_verified",
      "The example release now supports CSV exports.",
    ],
    ["sample_queued", "scheduled", "A preview of the next sample release."],
    [
      "sample_uncertain",
      "ambiguous_effect",
      "Example maintenance notice. Check the provider before retrying.",
    ],
  ];
  for (const [index, [id, status, text]] of records.entries()) {
    const at = Date.UTC(2026, 8, 1, 10 + index);
    data.set("delivery:" + id, {
      id,
      account,
      identity,
      project,
      provider: "threads",
      binding: 1,
      status,
      text,
      createdAt: at,
      updatedAt: at,
      sample: true,
      ...(status === "published_verified"
        ? {
            postId: "sample-post-id",
            verifiedParts: 1,
            partIds: ["sample-post-id"],
          }
        : status === "ambiguous_effect"
          ? { reason: "Sample acknowledgement was lost. Do not retry blindly." }
          : { dueAt: Date.now() + 3600000 }),
    });
  }
  const store: Store = {
    get: <T>(id: string) => structuredClone(data.get(id)) as T | undefined,
    list: <T>(prefix: string) =>
      [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([, v]) => structuredClone(v) as T),
    put: blocked,
    delete: blocked,
    tx: blocked,
  };
  const engine = new Engine(
    store,
    env,
    {
      identity: blocked,
      createContainer: blocked,
      containerStatus: blocked,
      publish: blocked,
      verify: blocked,
      metrics: blocked,
    },
    {
      wake: blocked,
      authorized: blocked,
      resolveProducerGrant: blocked,
      source: blocked,
      billing: {
        status: blocked,
        quote: blocked,
        checkout: blocked,
        portal: blocked,
      },
    },
  );
  const result = await engine.run(name, input, actor);
  return Array.isArray(result)
    ? result
    : { ...(result as Record<string, unknown>), sample: true };
}
