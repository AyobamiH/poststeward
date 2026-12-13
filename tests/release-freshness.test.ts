import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { maintainRelease, releaseResponse } from "../src/release-freshness.ts";

const day = 86400000,
  revision = "a".repeat(40),
  runtime = "c".repeat(40),
  tree = "d".repeat(40);
const installer = "#!/usr/bin/env bash\nfixture";
async function fixture(channel = "stable", age = 25) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response('ok')}}",
      compatibilityDate: "2026-09-09",
      d1Databases: { IDENTITY: crypto.randomUUID() },
      d1Persist: false,
    }),
  );
  const db = await mf.getD1Database("IDENTITY");
  await db
    .prepare(readFileSync("migrations/0024_release_freshness.sql", "utf8"))
    .run();
  const base = Date.now() - age * day;
  const manifest = {
    schema_version: 1,
    product: "poststeward",
    channel,
    revision,
    runtime_git_tree: runtime,
    runtime_tree_sha256: "b".repeat(64),
    archive:
      "https://github.com/AyobamiH/poststeward/archive/" + revision + ".tar.gz",
    generated_at: new Date(base).toISOString(),
    expires_at: new Date(base + 30 * day).toISOString(),
  };
  const raw = JSON.stringify(manifest, null, 2) + "\n";
  const env = {
    IDENTITY: db as unknown as D1Database,
    ASSETS: {
      fetch: async (req: Request) =>
        new Response(req.url.endsWith("install.sh") ? installer : raw),
    } as unknown as Fetcher,
    PUBLIC_ORIGIN: "https://fixture.example",
    RELEASE_SHA: revision,
    DEPLOY_ENV: channel === "stable" ? "production" : "staging",
  };
  const read = async () =>
    (await releaseResponse(
      new Request(env.PUBLIC_ORIGIN + "/releases/" + channel + ".json"),
      env,
    ))!;
  const send = async (url: string) => {
    if (url.includes("/releases/")) return read();
    if (url.endsWith("/install.sh")) return new Response(installer);
    if (url.endsWith("/commits/" + revision))
      return Response.json({ sha: revision, tree: { sha: tree } });
    if (url.endsWith("/trees/" + tree))
      return Response.json({
        sha: tree,
        truncated: false,
        tree: [{ path: "runtime", type: "tree", sha: runtime }],
      });
    throw Error("unexpected fetch");
  };
  return { env, read, raw, send, db, close: () => mf.dispose() };
}
for (const channel of ["beta", "stable"])
  test(
    channel + " concurrent renewal changes only timestamps once",
    async (t) => {
      const f = await fixture(channel);
      t.after(f.close);
      const before = JSON.parse(f.raw);
      const results = await Promise.allSettled([
        maintainRelease(f.env, f.send),
        maintainRelease(f.env, f.send),
      ]);
      assert.equal(
        results.filter((r) => r.status === "fulfilled" && r.value === "renewed")
          .length,
        1,
      );
      const after = JSON.parse(await (await f.read()).text());
      assert.deepEqual(
        {
          ...after,
          generated_at: before.generated_at,
          expires_at: before.expires_at,
        },
        before,
      );
      assert.ok(after.generated_at > before.generated_at);
      assert.equal(
        Date.parse(after.expires_at) - Date.parse(after.generated_at),
        30 * day,
      );
      assert.equal(await maintainRelease(f.env, f.send), "current");
    },
  );
test("loss after write resumes confirmation without extending twice", async (t) => {
  const f = await fixture();
  t.after(f.close);
  await assert.rejects(
    maintainRelease(f.env, async (url) => {
      const res = await f.send(url);
      if (url.includes("/releases/") && (await res.clone().text()) !== f.raw)
        throw Error("disconnected");
      return res;
    }),
    /disconnected/,
  );
  const saved = await (await f.read()).text();
  assert.equal(await maintainRelease(f.env, f.send), "confirmed");
  assert.equal(await (await f.read()).text(), saved);
});
test("drift, stale git evidence, redirects and missing installer cannot renew", async (t) => {
  const f = await fixture();
  t.after(f.close);
  for (const part of [
    "www.",
    "raw.githubusercontent",
    "/commits/",
    "/trees/",
    "com/install.sh",
  ]) {
    await assert.rejects(
      maintainRelease(f.env, async (url) =>
        url.includes(part)
          ? new Response("{}", { status: part.includes("raw.") ? 302 : 200 })
          : f.send(url),
      ),
    );
    assert.equal(await (await f.read()).text(), f.raw);
  }
  await assert.rejects(
    maintainRelease({ ...f.env, RELEASE_SHA: tree }, f.send),
  );
  assert.equal(
    await f.db
      .prepare("SELECT COUNT(*) AS n FROM release_freshness")
      .first("n"),
    0,
  );
});
test("expired release fails closed before network", async (t) => {
  const f = await fixture("beta", 31);
  t.after(f.close);
  await assert.rejects(
    maintainRelease(f.env, async () => {
      throw Error("unexpected probe");
    }),
    /expired/,
  );
  assert.equal((await f.read()).status, 503);
});
test("no network or write before the renewal window", async (t) => {
  const f = await fixture("stable", 0.01);
  t.after(f.close);
  assert.equal(
    await maintainRelease(f.env, async () => {
      throw Error("unexpected probe");
    }),
    "current",
  );
  assert.equal(await (await f.read()).text(), f.raw);
});

test("second renewal continues a confirmed predecessor past original asset expiry", async (t) => {
  const f = await fixture("stable", 50);
  t.after(f.close);
  const key = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(f.raw)),
  ).toString("hex");
  const base = Date.parse(JSON.parse(f.raw).generated_at);
  await f.db
    .prepare(
      "INSERT INTO release_freshness(asset_sha256,issued_ms,previous_ms,confirmations) VALUES(?,?,?,1)",
    )
    .bind(key, base + 25 * day, base)
    .run();
  assert.equal(await maintainRelease(f.env, f.send), "renewed");
  const current = JSON.parse(await (await f.read()).text());
  assert.ok(Date.parse(current.expires_at) > Date.now() + 29 * day);
  assert.equal(await maintainRelease(f.env, f.send), "current");
});

test("first hourly activation is exclusive and a later release cannot restart it", async (t) => {
  const f = await fixture("beta", 0.1);
  t.after(f.close);
  const alt = JSON.parse(f.raw);
  alt.runtime_version = "next";
  const other = {
    ...f.env,
    ASSETS: {
      fetch: async () => new Response(JSON.stringify(alt, null, 2) + "\n"),
    } as unknown as Fetcher,
  };
  assert.equal(await maintainRelease(f.env, f.send), "renewed");
  assert.equal(await maintainRelease(f.env, f.send), "current");
  assert.equal(
    await maintainRelease(other, async () => {
      throw Error("unexpected probe");
    }),
    "current",
  );
  assert.equal(
    await f.db
      .prepare("SELECT COUNT(*) AS n FROM release_freshness")
      .first("n"),
    1,
  );
});
test("a different concurrent activation fencing the initial write cannot be overwritten", async (t) => {
  const f = await fixture("stable", 0.2);
  t.after(f.close);
  let taken = false;
  await assert.rejects(
    maintainRelease(f.env, async (url) => {
      if (!taken) {
        taken = true;
        await f.db
          .prepare(
            "INSERT INTO release_freshness(asset_sha256,issued_ms,previous_ms,confirmations) VALUES(?,?,?,1)",
          )
          .bind("f".repeat(64), Date.now(), Date.now() - day)
          .run();
      }
      return f.send(url);
    }),
    /not established/,
  );
  assert.equal(await (await f.read()).text(), f.raw);
});
