import type { Env } from "./types.ts";

const day = 86400000,
  lifetime = 30 * day,
  lead = 7 * day,
  activationDelay = 3600000;
const repo = "AyobamiH/poststeward";
const publicHosts = ["https://poststeward.com", "https://www.poststeward.com"];
type Runtime = Pick<
  Env,
  "ASSETS" | "IDENTITY" | "DEPLOY_ENV" | "RELEASE_SHA" | "PUBLIC_ORIGIN"
>;
type Send = (url: string, init: RequestInit) => Promise<Response>;

function channelFor(env: Runtime) {
  if (env.DEPLOY_ENV === "production") return "stable";
  if (env.DEPLOY_ENV === "staging") return "beta";
  throw Error("unknown environment");
}
async function bounded(res: Response) {
  if (res.status !== 200 || res.redirected || !res.body)
    throw Error("missing release evidence");
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    result = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return result + decoder.decode();
      if ((size += value.length) > 131072)
        throw Error("release evidence too large");
      result += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
function asset(env: Runtime, path: string) {
  return boundedPromise(
    env.ASSETS.fetch(new Request(new URL(path, env.PUBLIC_ORIGIN))),
  );
}
async function boundedPromise(res: Promise<Response>) {
  return bounded(await res);
}

async function snapshot(env: Runtime, now: number) {
  const channel = channelFor(env),
    path = "/releases/" + channel + ".json";
  const raw = await asset(env, path),
    m = JSON.parse(raw);
  const base = Date.parse(m.generated_at);
  if (
    m.product !== "poststeward" ||
    m.schema_version !== 1 ||
    m.channel !== channel ||
    m.revision !== env.RELEASE_SHA ||
    !/^[a-f0-9]{40}$/.test(m.revision) ||
    !/^[a-f0-9]{40}$/.test(m.runtime_git_tree) ||
    !/^[a-f0-9]{64}$/.test(m.runtime_tree_sha256) ||
    m.archive !==
      "https://github.com/" + repo + "/archive/" + m.revision + ".tar.gz" ||
    !Number.isSafeInteger(base) ||
    base > now ||
    base + lifetime !== Date.parse(m.expires_at) ||
    raw !== JSON.stringify(m, null, 2) + "\n"
  )
    throw Error("release asset mismatch");
  const key = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
    ),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
  const row = await env.IDENTITY.prepare(
    "SELECT issued_ms,previous_ms,confirmations FROM release_freshness WHERE asset_sha256=?",
  )
    .bind(key)
    .first<{ issued_ms: number; previous_ms: number; confirmations: number }>();
  const issued = row ? row.issued_ms : base;
  if (
    !Number.isSafeInteger(issued) ||
    issued < base ||
    issued > now ||
    issued + lifetime <= now ||
    (row &&
      (row.previous_ms < base ||
        issued - row.previous_ms <
          (row.previous_ms === base ? activationDelay : lifetime - lead) ||
        issued - row.previous_ms >= lifetime))
  )
    throw Error("invalid or expired release authority");
  m.generated_at = new Date(issued).toISOString();
  m.expires_at = new Date(issued + lifetime).toISOString();
  return {
    path,
    key,
    issued,
    base,
    m,
    bytes: JSON.stringify(m, null, 2) + "\n",
    pending: row?.confirmations === 0,
  };
}

export async function releaseResponse(request: Request, env: Runtime) {
  if (
    !["production", "staging"].includes(env.DEPLOY_ENV || "") ||
    new URL(request.url).pathname !== "/releases/" + channelFor(env) + ".json"
  )
    return null;
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
  };
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers });
  try {
    const state = await snapshot(env, Date.now());
    return new Response(request.method === "HEAD" ? null : state.bytes, {
      headers,
    });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export async function maintainRelease(
  env: Runtime,
  send: Send = fetch,
  clock = Date.now,
) {
  const state = await snapshot(env, clock());
  const { issued, base, key, m, path, bytes, pending } = state;
  // The first installation of maintenance in each environment must prove the
  // real write path. Never infer first use from a changed build fingerprint.
  if (!pending && clock() < issued + activationDelay) return "current";
  const initial =
    !pending &&
    issued === base &&
    clock() < issued + lifetime - lead &&
    !(await env.IDENTITY.prepare(
      "SELECT 1 AS present FROM release_freshness LIMIT 1",
    ).first());
  const delay = initial ? activationDelay : lifetime - lead;
  if (!pending && clock() < issued + delay) return "current";
  const get = (url: string) =>
    boundedPromise(
      send(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: {
          "User-Agent": "PostSteward-release-check",
          "Cache-Control": "no-cache",
        },
      }),
    );
  async function confirm(expected: string) {
    for (const host of publicHosts)
      if ((await get(host + path)) !== expected)
        throw Error("public channel mismatch");
  }
  await confirm(bytes);
  if (pending) {
    await env.IDENTITY.prepare(
      "UPDATE release_freshness SET confirmations=1 WHERE asset_sha256=? AND issued_ms=?",
    )
      .bind(key, issued)
      .run();
    return "confirmed";
  }
  const installer = await asset(env, "/install.sh");
  if (
    !installer.startsWith("#!/usr/bin/env bash\n") ||
    (await get(
      "https://raw.githubusercontent.com/" +
        repo +
        "/" +
        m.revision +
        "/public/install.sh",
    )) !== installer
  )
    throw Error("canonical installer mismatch");
  for (const host of publicHosts)
    if ((await get(host + "/install.sh")) !== installer)
      throw Error("public installer mismatch");
  const git = "https://api.github.com/repos/" + repo + "/git/";
  const commit = JSON.parse(await get(git + "commits/" + m.revision));
  if (commit.sha !== m.revision || !/^[a-f0-9]{40}$/.test(commit.tree?.sha))
    throw Error("commit mismatch");
  const root = JSON.parse(await get(git + "trees/" + commit.tree.sha));
  if (
    root.sha !== commit.tree.sha ||
    root.truncated !== false ||
    !Array.isArray(root.tree) ||
    !root.tree.some(
      (t: { path: string; type: string; sha: string }) =>
        t.path === "runtime" &&
        t.type === "tree" &&
        t.sha === m.runtime_git_tree,
    )
  )
    throw Error("runtime tree mismatch");
  await confirm(bytes);
  const next = clock();
  if (next < issued + delay || next >= issued + lifetime)
    throw Error("renewal window closed");
  // Compare-and-swap the observed predecessor. The database clock also gates
  // delayed writes. Lost replies and overlapping ticks cannot extend twice.
  const result = await env.IDENTITY.prepare(
    `
    INSERT INTO release_freshness(asset_sha256,issued_ms,previous_ms)
    SELECT ?1,?2,?3 WHERE (?3=?4 OR EXISTS(
      SELECT 1 FROM release_freshness WHERE asset_sha256=?1 AND issued_ms=?3 AND confirmations=1))
      AND (?5=0 OR (?3=?4 AND NOT EXISTS(SELECT 1 FROM release_freshness)))
      AND unixepoch('subsec')*1000 >= ?3+CASE WHEN ?5=1 THEN 3600000 ELSE 1987200000 END
      AND unixepoch('subsec')*1000 < ?3+2592000000
      AND abs(unixepoch('subsec')*1000-?2)<60000
    ON CONFLICT(asset_sha256) DO UPDATE SET issued_ms=excluded.issued_ms,
      previous_ms=excluded.previous_ms, confirmations=0
      WHERE release_freshness.issued_ms=excluded.previous_ms AND release_freshness.confirmations=1
  `,
  )
    .bind(key, next, issued, base, initial ? 1 : 0)
    .run();
  const observed = await snapshot(env, clock());
  if (observed.issued <= issued) throw Error("renewal not established");
  await confirm(observed.bytes);
  await env.IDENTITY.prepare(
    "UPDATE release_freshness SET confirmations=1 WHERE asset_sha256=? AND issued_ms=?",
  )
    .bind(key, observed.issued)
    .run();
  return result.meta.changes === 1 ? "renewed" : "converged";
}
