import test from "node:test";
import assert from "node:assert/strict";
import {
  nativeTestActor,
  narrowChatGPTGrant,
  trialStore,
} from "../src/owner-test.ts";
import { runtime } from "./runtime-fixture.ts";
import { MemoryStore } from "./helpers.ts";
import { digest } from "../src/common.ts";
import type { Env } from "../src/types.ts";

test("ChatGPT acceptance isolates both queues and only narrows one redeemed grant", async (t) => {
  const root = new MemoryStore();
  trialStore(root).put("stopped", true);
  trialStore(root).put("delivery:1", { postId: "first" });
  const native = trialStore(root, true);
  assert.equal(native.get("stopped"), undefined);
  assert.deepEqual(native.list("delivery:"), []);
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  const origin = "https://publish.example",
    now = Date.parse("2026-12-15T18:00:00Z"),
    until = now + 10800000;
  const env = {
    IDENTITY: db as unknown as Env["IDENTITY"],
    PUBLIC_ORIGIN: origin,
  };
  const shrink = async (id: string, ws = "one") =>
    (await narrowChatGPTGrant(env, ws, id, until, now)).meta.changes;
  for (const id of ["a", "b"]) {
    await db
      .prepare("INSERT INTO grants VALUES (?,?,?,?,?,NULL)")
      .bind(
        id,
        "one",
        "ChatGPT-" + crypto.randomUUID(),
        '["read"]',
        until + 86400000,
      )
      .run();
    assert.equal(await shrink(id), 0);
    await db
      .prepare(
        "INSERT INTO chatgpt_oauth(grant_id,resource,scope,challenge,code_until,access_hash,access_until) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        id,
        origin + "/mcp",
        "poststeward.agent",
        "test",
        now,
        await digest("pst_mcp_" + id),
        now + 60000,
      )
      .run();
  }
  assert.equal(await shrink("a", "two"), 0);
  assert.equal(await shrink("a"), 1);
  const row = await db
    .prepare("SELECT actor,scopes,expires_at FROM grants WHERE token_hash='a'")
    .first();
  assert.deepEqual(row, {
    actor: nativeTestActor,
    scopes: "[]",
    expires_at: until,
  });
  assert.equal(await shrink("b"), 0);
  await db
    .prepare("UPDATE grants SET revoked_at=? WHERE token_hash='a'")
    .bind(now + 1)
    .run();
  assert.equal(await shrink("b"), 0);
  await assert.rejects(narrowChatGPTGrant(env, "one", "b", until + 1, now));
});
