"use strict";
const byId = (id) => document.getElementById(id);
let session,
  pending = false;
async function inspect() {
  if (pending) return;
  byId("actions").hidden = true;
  session = undefined;
  try {
    const review = await (
      await fetch("/oauth/reviewer/session", { cache: "no-store" })
    ).json();
    if (review.workspace) {
      session = review;
      byId("identity").textContent =
        "Sample workspace only. All records are synthetic. No real posting or purchases.";
      byId("login").hidden = true;
      byId("actions").hidden = false;
      byId("allow").textContent = "Connect sample workspace";
      return;
    }
    byId("allow").textContent = "Allow access";
    const response = await fetch("/api/session", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const current = await response.json();
    if (!current.csrf || !current.scopes.includes("admin")) throw new Error();
    session = current;
    byId("identity").textContent = "Workspace " + current.workspace;
    byId("login").hidden = true;
    byId("actions").hidden = false;
  } catch {
    byId("identity").textContent =
      "Sign in as the workspace owner to continue.";
    byId("login").hidden = false;
  }
}
async function decide(allow) {
  if (pending || !session) return;
  pending = true;
  byId("actions").hidden = true;
  try {
    const response = await fetch("/oauth/consent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": session.csrf || "",
      },
      body: JSON.stringify({
        allow,
        workspace: session.workspace,
        query: location.search,
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      byId("identity").textContent =
        data.error?.message || "Restart the connection in ChatGPT.";
      byId("login").hidden = false;
      return;
    }
    const redirect = new URL(data.redirect);
    if (
      redirect.origin !== "https://chatgpt.com" ||
      ![
        "/connector_platform_oauth_redirect",
        "/connector/oauth/AEU5sRUHqYh_",
      ].includes(redirect.pathname) ||
      redirect.origin + redirect.pathname !==
        new URLSearchParams(location.search).get("redirect_uri")
    )
      throw new Error();
    location.replace(redirect.href);
  } catch {
    byId("identity").textContent =
      "Connection interrupted. Check your agent grants before reconnecting.";
  } finally {
    pending = false;
  }
}
byId("allow").onclick = () => decide(true);
byId("deny").onclick = () => decide(false);
window.addEventListener("focus", inspect);
void inspect();
