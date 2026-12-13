import { createRequire } from "node:module";
import {
  readFileSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import test from "node:test";
const require = createRequire(new URL("../package.json", import.meta.url));
const {
  Miniflare,
  convertV4MiniflareOptions,
  Response: WorkResponse,
} = require("miniflare");

const day = 86400000;
const installer = readFileSync("public/install.sh", "utf8");
for (const channel of ["stable", "beta"])
  test(
    "scheduled Worker renews " +
      channel +
      " through real Workers Assets and D1",
    async () => {
      const origin =
        channel === "stable"
          ? "https://app.poststeward.com"
          : "https://poststeward-staging.woeinvests.workers.dev";
      const root = mkdtempSync(tmpdir() + "/ps-refresh-");
      const revision = "a".repeat(40);
      const m = {
        schema_version: 1,
        product: "poststeward",
        revision,
        channel,
        runtime_git_tree: "b".repeat(40),
        runtime_tree_sha256: "c".repeat(64),
        archive:
          "https://github.com/AyobamiH/poststeward/archive/" +
          revision +
          ".tar.gz",
        generated_at: new Date(Date.now() - 2 * 3600000).toISOString(),
      };
      m.expires_at = new Date(
        Date.parse(m.generated_at) + 30 * day,
      ).toISOString();
      const raw = JSON.stringify(m, null, 2) + "\n";
      const path = "/releases/" + channel + ".json";
      mkdirSync(root + "/releases");
      writeFileSync(root + path, raw);
      writeFileSync(root + "/install.sh", installer);
      const history = [];
      // Outbound origins are fixtures. The cron, assets, compiled Worker and D1 are real.
      const site = async (url) => {
        assert.ok(
          ["poststeward.com", "www.poststeward.com"].includes(
            new URL(url).hostname,
          ),
        );
        return mf.dispatchFetch(origin + path);
      };
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          scriptPath: "dist/presented-edge.js",
          compatibilityDate: "2026-09-09",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            DEPLOY_ENV: channel === "stable" ? "production" : "staging",
            PUBLIC_ORIGIN: origin,
            RELEASE_SHA: m.revision,
            ADVANCED_ENABLED: "false",
            SIGNUP_MODE: "restricted",
          },
          d1Databases: { IDENTITY: crypto.randomUUID() },
          d1Persist: false,
          durableObjects: {
            WORKSPACES: { className: "Workspace", useSQLite: true },
          },
          assets: {
            directory: root,
            binding: "ASSETS",
            routerConfig: {
              has_user_worker: true,
              invoke_user_worker_ahead_of_assets: true,
            },
          },
          outboundService: async (req) => {
            const u = new URL(req.url);
            history.push(u.hostname + u.pathname);
            if (
              u.pathname === "/install.sh" ||
              u.hostname === "raw.githubusercontent.com"
            )
              return new WorkResponse(installer);
            if (u.pathname === path) {
              const result = await site(u.href);
              return new WorkResponse(await result.text(), {
                status: result.status,
              });
            }
            if (u.pathname.endsWith("/commits/" + m.revision))
              return WorkResponse.json({
                sha: m.revision,
                tree: { sha: "f".repeat(40) },
              });
            if (u.pathname.endsWith("/trees/" + "f".repeat(40)))
              return WorkResponse.json({
                sha: "f".repeat(40),
                truncated: false,
                tree: [
                  { path: "runtime", type: "tree", sha: m.runtime_git_tree },
                ],
              });
            throw Error("unexpected outbound");
          },
        }),
      );
      try {
        const db = await mf.getD1Database("IDENTITY");
        for (const name of readdirSync("migrations")
          .filter((n) => n.endsWith(".sql"))
          .sort())
          for (const statement of readFileSync("migrations/" + name, "utf8")
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean))
            await db.prepare(statement).run();
        assert.equal(await (await mf.dispatchFetch(origin + path)).text(), raw);
        const w = await mf.getWorker();
        const r = await w.scheduled({
          cron: "17 * * * *",
          scheduledTime: Date.now(),
        });
        assert.equal(r.outcome, "ok");
        assert.equal(history.length, 11);
        const issued = await db
          .prepare("SELECT issued_ms,confirmations FROM release_freshness")
          .first();
        assert.equal(issued?.confirmations, 1);
        const renewed = await (await mf.dispatchFetch(origin + path)).text();
        assert.notEqual(renewed, raw);
        for (const host of ["poststeward.com", "www.poststeward.com"])
          assert.equal(
            await (await site("https://" + host + path)).text(),
            renewed,
          );
        assert.deepEqual(
          {
            ...JSON.parse(renewed),
            generated_at: m.generated_at,
            expires_at: m.expires_at,
          },
          m,
        );
        await w.scheduled({ cron: "17 * * * *", scheduledTime: Date.now() });
        assert.equal(
          await (await mf.dispatchFetch(origin + path)).text(),
          renewed,
        );
        assert.equal(history.length, 11);
      } finally {
        await mf.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
