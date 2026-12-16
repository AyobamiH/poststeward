import { digest, json, requireValue, uid } from "./common.ts";
import type { Env } from "./types.ts";

// This login can issue only a short, single-use consent ticket. It never
// signs a browser into a customer account or creates owner authority.
export const reviewWorkspace = "poststeward-sample-directory";
const verifier =
  "4cc98c8415657a46f7a8300e3f88aa0e87643878943c1977b7ce52c21894c315";
const marker = "directory-sample-v1";
const cookie = "__Host-ps-directory";
const key = (value: string) => digest({ purpose: marker, value });
export function reviewerPage() {
  return new Response(
    `<!doctype html><html lang="en-GB"><meta charset="utf-8">
 <meta name="viewport" content="width=device-width, initial-scale=1">
 <title>Reviewer sign-in | PostSteward</title><link rel="stylesheet" href="/chatgpt.css">
 <main><p>PostSteward</p><h1>Reviewer sign-in</h1>
 <p>This account contains sample projects and receipts. It cannot access customer data, make purchases or publish real posts.</p>
 <form id="review-login" method="post" action="/oauth/reviewer">
 <p><label>Username <input name="username" autocomplete="username" required></label></p>
 <p><label>Password <input name="password" type="password" autocomplete="current-password" required></label></p>
 <button>Sign in to sample workspace</button></form><p role="status" id="status"></p>
 </main><script src="/directory-login.js"></script></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}
export async function reviewerLogin(request: Request, env: Env) {
  requireValue(
    request.headers.get("origin") === env.PUBLIC_ORIGIN &&
      request.headers.get("content-type")?.split(";")[0] === "application/json",
    "REVIEW_ORIGIN",
    "Use the reviewer sign-in form.",
    403,
  );
  const input = await request.json<{ username: string; password: string }>();
  // A 256-bit random password is held separately in the publisher's vault.
  requireValue(
    input?.username === "openai-review" &&
      typeof input.password === "string" &&
      /^[a-f0-9]{64}$/.test(input.password) &&
      (await digest("poststeward-review-v1:" + input.password)) === verifier,
    "REVIEW_LOGIN",
    "Check the reviewer credentials.",
    403,
  );
  const token = uid() + uid();
  const ticket = await env.IDENTITY.prepare(
    "INSERT INTO login_states (state_hash,verifier,nonce,expires_at) SELECT ?,?,?,? WHERE (SELECT count(*) FROM login_states WHERE verifier=? AND expires_at>?) < 30",
  )
    .bind(
      await key(token),
      marker,
      uid(),
      Date.now() + 600000,
      marker,
      Date.now(),
    )
    .run();
  requireValue(
    ticket.meta.changes === 1,
    "REVIEW_LIMIT",
    "Wait before signing in again.",
    429,
  );
  return json({ workspace: reviewWorkspace }, 200, {
    "Set-Cookie":
      cookie +
      "=" +
      token +
      "; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax",
  });
}
export async function reviewTicket(
  request: Request,
  env: Env,
  consume: boolean,
) {
  const value = request.headers
    .get("cookie")
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(cookie + "="))
    ?.slice(cookie.length + 1);
  if (!value || !/^[a-f0-9-]{72}$/.test(value)) return false;
  if (consume && request.headers.get("origin") !== env.PUBLIC_ORIGIN)
    return false;
  const statement = consume
    ? "DELETE FROM login_states WHERE state_hash=? AND verifier=? AND expires_at>? RETURNING nonce"
    : "SELECT nonce FROM login_states WHERE state_hash=? AND verifier=? AND expires_at>?";
  return !!(await env.IDENTITY.prepare(statement)
    .bind(await key(value), marker, Date.now())
    .first());
}
