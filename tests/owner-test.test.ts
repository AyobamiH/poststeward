import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, owner, environment } from "./helpers.ts";
import {
  trialStore,
  trialActive,
  testOperation,
  testDestination,
  testCapacity,
  ownerTest,
} from "../src/owner-test.ts";
import type { Delivery, Account } from "../src/types.ts";

test("acceptance can only read one live destination and cannot mutate customer records", () => {
  const root = new MemoryStore();
  const trial = trialStore(root);
  root.put("workspace", owner.workspace);
  root.put("account:poststeward", { version: 1 });
  root.put("account:other", { version: 2 });
  root.put("delivery:1", { private: true });
  root.put("entitlement", { plan: "professional" });
  assert.equal(trial.get("workspace"), owner.workspace);
  assert.equal(trial.get("account:other"), undefined);
  assert.equal(trial.get("entitlement"), undefined);
  assert.deepEqual(trial.list("delivery:"), []);
  trial.put("delivery:1", { private: false });
  assert.deepEqual(root.list("delivery:"), [{ private: true }]);
  root.put("paused", true);
  assert.equal(trial.get("paused"), true);
  root.put("account:poststeward", { version: 3 });
  assert.deepEqual(trial.get("account:poststeward"), { version: 3 });
  trial.put("approval", { until: 0 });
  assert.equal(trialActive(root), false);
});
test("only the approved alias and exact Threads username qualify", () => {
  const a = {
    alias: "poststeward",
    provider: "threads",
    identity: { id: "123", username: "PostSteward" },
    active: true,
  } as Account;
  assert.equal(testDestination(a), a);
  for (const change of [
    { alias: "unrelated" },
    { provider: "x" },
    { active: false },
    { identity: { id: "123", username: "other" } },
  ] as Partial<Account>[])
    assert.throws(() => testDestination({ ...a, ...change }));
});
test("trial producer cannot choose another channel, reconfigure authority, access billing or send multipart copy", () => {
  for (const op of [
    "campaign_create",
    "autonomy_configure",
    "workspace_export",
    "billing_checkout",
    "publish",
    "schedule_create",
    "project_put",
    "account_connect",
    "stop",
    "approve",
  ])
    assert.throws(() => testOperation(op, {}));
  const d = { alias: "poststeward", text: "One short post" };
  testOperation("autonomy_submit", { drafts: [d] });
  for (const drafts of [
    [d, d],
    [{ ...d, alias: "other" }],
    [{ ...d, text: "a".repeat(451) }],
    [{ ...d, text: "@other" }],
  ])
    assert.throws(() => testOperation("autonomy_submit", { drafts }));
});
test("replenishment needs first exact readback, expires and stops at two even across UTC dates", () => {
  const at = Date.UTC(2026, 11, 15, 23, 59),
    until = at + 3600000;
  const first = {
    account: "poststeward",
    provider: "threads",
    postId: "123",
    status: "published_verified",
    verifiedParts: 1,
  } as Delivery;
  testCapacity([], at, until);
  testCapacity([first], at + 900000, until);
  for (const change of [
    { status: "published_unverified" },
    { status: "ambiguous_effect" },
    { status: "waiting_container" },
    { verifiedParts: 0 },
    { postId: undefined },
  ] as Partial<Delivery>[])
    assert.throws(() => testCapacity([{ ...first, ...change }], at, until));
  assert.throws(() => testCapacity([first, first], at, until));
  assert.throws(() => testCapacity([], until, until));
});
test("ordinary workspaces cannot enable owner acceptance even with the production origin", async () => {
  for (const DEPLOY_ENV of ["production", "staging"] as const)
    await assert.rejects(
      () =>
        ownerTest(
          new MemoryStore(),
          {
            ...environment,
            DEPLOY_ENV,
            PUBLIC_ORIGIN: "https://app.poststeward.com",
          },
          owner.workspace,
          {} as never,
          { actor: owner, name: "approve", input: { hash: "a".repeat(64) } },
        ),
      /one-time Threads/,
    );
});

import { readFileSync } from "node:fs";
import { deployedGuide, mayResumeGuide } from "../src/owner-test.ts";
import type { Env } from "../src/types.ts";

test("owner guide is byte pinned, release identified and fails closed on replacement", async () => {
  const guide = readFileSync("public/docs/agent-guide.md", "utf8");
  let body = guide;
  const env = {
    RELEASE_SHA: "a".repeat(40),
    PUBLIC_ORIGIN: "https://app.poststeward.com",
    ASSETS: {
      fetch: async (req: Request) => {
        assert.equal(
          req.url,
          "https://app.poststeward.com/docs/agent-guide.md",
        );
        return new Response(body);
      },
    } as unknown as Env["ASSETS"],
  };
  const snapshot = await deployedGuide(env);
  assert.equal(snapshot.sha, env.RELEASE_SHA);
  assert.equal(snapshot.evidence[0].text, guide.slice(0, 12000));
  assert.ok(snapshot.evidence[0].url.includes(env.RELEASE_SHA));
  body += " ";
  await assert.rejects(() => deployedGuide(env));
});
test("owner can resume only the failed source before submission, reservation or provider effects", () => {
  const store = new MemoryStore();
  const failed = {
    stage: "source",
    status: "failed",
    error: { code: "PREPARATION_SOURCE_UNAVAILABLE" },
  };
  assert.equal(mayResumeGuide(store), false);
  store.put("preparation:job", failed);
  assert.equal(mayResumeGuide(store), true);
  for (const key of [
    "writes",
    "containers",
    "delivery:1",
    "campaign:1",
    "preparation:extra",
  ]) {
    store.put(key, 1);
    assert.equal(mayResumeGuide(store), false);
    store.delete(key);
  }
  for (const delta of [
    { submittedDigest: "saved" },
    { campaign: "campaign" },
    { status: "running" },
    { stage: "review" },
    { error: { code: "other" } },
  ]) {
    store.put("preparation:job", { ...failed, ...delta });
    assert.equal(mayResumeGuide(store), false);
  }
});
