import assert from "node:assert/strict";
import test from "node:test";
import { runtime } from "./runtime-fixture.ts";
import {
  setExecutor,
  executorStatus,
  renewExecutorLease,
  revokeRuntimeInstallation,
} from "../src/runtime-coordination.ts";

const ws = "race-test",
  a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const review = {
  mode: "local",
  installationId: b,
  purpose: "recover",
  sourceInstallationId: a,
  recoveryReviewSha256: "b".repeat(64),
  reason: "reviewed recovery",
} as const;
const ordinary = {
  mode: "local",
  installationId: b,
  reason: "ordinary",
} as const;
const auth = { workspace: ws, installationId: b, tokenHash: "inert-" + b };
function interpose(
  db: D1Database,
  before: () => Promise<unknown>,
  after?: () => Promise<unknown>,
): D1Database {
  return new Proxy(db, {
    get(target, k) {
      if (k === "batch")
        return async (statements: D1PreparedStatement[]) => {
          await before();
          const value = await target.batch(statements);
          await after?.();
          return value;
        };
      const value = Reflect.get(target, k);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
test("D1 executor transition, causal receipt and renewal", async (t) => {
  const { mf, db } = await runtime();
  const q = (sql: string, ...args: unknown[]) =>
    args.length ? db.prepare(sql).bind(...args) : db.prepare(sql);
  async function reset() {
    for (const name of [
      "runtime_transitions",
      "workspace_executors",
      "runtime_installations",
    ])
      await q("DELETE FROM " + name).run();
    await executorStatus(db, ws);
    for (const id of [a, b])
      await q(
        "INSERT INTO runtime_installations(installation_id,workspace,label,platform,runtime_version,token_hash,status,created_at,approved_at,token_expires_at) VALUES (?,?,'test','Linux','test',?,'active',1,1,?)",
        id,
        ws,
        "inert-" + id,
        Date.now() + 300000,
      ).run();
    const count = await q(
      "SELECT count(*) n,count(DISTINCT token_hash) tokens FROM runtime_installations",
    ).first<any>();
    assert.equal(count.n, 2);
    assert.equal(count.tokens, 2);
  }
  const receipts = () =>
    q("SELECT review_sha256 FROM runtime_transitions")
      .all<any>()
      .then((x) => x.results.map((r) => r.review_sha256));
  const state = () => executorStatus(db, ws);
  const one = (name: string, fn: () => Promise<void>) =>
    t.test(name, async () => {
      await reset();
      await fn();
    });
  try {
    await one("winning recovery binds exact review", async () => {
      const x = await setExecutor(db, ws, review);
      assert.equal(x.authorityGeneration, 2);
      assert.deepEqual(await receipts(), [review.recoveryReviewSha256]);
      assert.equal(x.transition?.sourceInstallationId, a);
    });
    await one(
      "losing recovery cannot attribute an ordinary winner",
      async () => {
        const raced = interpose(db, () => setExecutor(db, ws, ordinary));
        await assert.rejects(setExecutor(raced, ws, review), { status: 409 });
        assert.deepEqual(await receipts(), []);
        assert.equal((await state()).authorityGeneration, 2);
      },
    );
    await one("only the winning recovery receives credit", async () => {
      const digest = "d".repeat(64);
      const raced = interpose(db, () =>
        setExecutor(db, ws, { ...review, recoveryReviewSha256: digest }),
      );
      await assert.rejects(setExecutor(raced, ws, review), { status: 409 });
      assert.deepEqual(await receipts(), [digest]);
    });
    await one(
      "conflicting receipt rolls back generation and maps to conflict",
      async () => {
        await q(
          "INSERT INTO runtime_transitions VALUES (?,2,?,?,'recover',?,0)",
          ws,
          b,
          a,
          "f".repeat(64),
        ).run();
        await assert.rejects(setExecutor(db, ws, review), { status: 409 });
        assert.equal((await state()).authorityGeneration, 1);
        assert.deepEqual(await receipts(), ["f".repeat(64)]);
      },
    );
    await one("revocation invalidates reviewed target", async () => {
      const raced = interpose(db, () => revokeRuntimeInstallation(db, ws, b));
      await assert.rejects(setExecutor(raced, ws, review), { status: 409 });
      assert.equal((await state()).authorityGeneration, 1);
      assert.deepEqual(await receipts(), []);
    });
    await one(
      "renewal of expired source before mutation blocks takeover",
      async () => {
        await setExecutor(db, ws, { ...ordinary, installationId: a });
        await q("UPDATE workspace_executors SET lease_expires_at=0").run();
        const raced = interpose(db, () =>
          renewExecutorLease(
            db,
            { ...auth, installationId: a, tokenHash: "inert-" + a },
            2,
          ),
        );
        await assert.rejects(setExecutor(raced, ws, review), { status: 409 });
        assert.equal((await state()).activeInstallationId, a);
        assert.deepEqual(await receipts(), []);
      },
    );
    await one("real trigger abort rolls back whole batch", async () => {
      await q(
        "CREATE TRIGGER abort_receipt BEFORE INSERT ON runtime_transitions BEGIN SELECT RAISE(ABORT,'injected receipt fault'); END",
      ).run();
      try {
        await assert.rejects(
          setExecutor(db, ws, review),
          /injected receipt fault/,
        );
        assert.equal((await state()).authorityGeneration, 1);
        assert.deepEqual(await receipts(), []);
      } finally {
        await q("DROP TRIGGER abort_receipt").run();
      }
    });
    await one(
      "credential expires at mutation despite an earlier snapshot",
      async () => {
        const start = Date.now() - 30000;
        await q(
          "UPDATE runtime_installations SET token_expires_at=?",
          Date.now() - 1000,
        ).run();
        await assert.rejects(setExecutor(db, ws, review, start), {
          status: 409,
        });
        assert.equal((await state()).authorityGeneration, 1);
        assert.deepEqual(await receipts(), []);
      },
    );
    await one(
      "failed postcommit attribution never returns later authority as success",
      async () => {
        const raced = interpose(
          db,
          async () => {},
          () =>
            q("UPDATE workspace_executors SET authority_generation=3").run(),
        );
        await assert.rejects(setExecutor(raced, ws, review), { status: 409 });
        assert.equal((await state()).authorityGeneration, 3);
      },
    );
    await one(
      "initial lease and renewal bounded by installation lifetime",
      async () => {
        const end = Date.now() + 25000;
        await q(
          "UPDATE runtime_installations SET token_expires_at=?",
          end,
        ).run();
        const x = await setExecutor(db, ws, ordinary);
        assert.equal(x.leaseExpiresAt, end);
        assert.equal(
          (await renewExecutorLease(db, auth, 2)).leaseExpiresAt,
          end,
        );
      },
    );
    await one("renewal refuses replaced credential", async () => {
      const x = await setExecutor(db, ws, ordinary);
      await q(
        "UPDATE runtime_installations SET token_hash='changed' WHERE installation_id=?",
        b,
      ).run();
      await assert.rejects(renewExecutorLease(db, auth, 2), { status: 409 });
      assert.equal((await state()).leaseExpiresAt, x.leaseExpiresAt);
    });
    await one("delayed renewal never shortens newer lease", async () => {
      const x = await setExecutor(db, ws, ordinary);
      const y = await renewExecutorLease(db, auth, 2, Date.now() - 5000);
      assert.ok(y.leaseExpiresAt! >= x.leaseExpiresAt!);
    });
    await one("reviewed authority generation required on apply", async () => {
      await setExecutor(db, ws, ordinary);
      await assert.rejects(setExecutor(db, ws, ordinary, Date.now(), 1), {
        status: 409,
      });
      assert.equal((await state()).authorityGeneration, 2);
    });
  } finally {
    await mf.dispose();
  }
});
