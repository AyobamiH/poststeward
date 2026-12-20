"use strict";
const byId = (id) => document.getElementById(id);
let session,
  generation = 0,
  submitted = false;

async function inspect() {
  if (submitted) return;
  const current = ++generation;
  session = undefined;
  byId("actions").hidden = true;
  byId("login").hidden = true;
  byId("identity").textContent = "Checking your workspace…";
  try {
    const ticket = await fetch("/oauth/reviewer/session", {
      cache: "no-store",
    });
    if (!ticket.ok) throw new Error();
    const review = await ticket.json();
    if (current !== generation) return;
    const sample = Boolean(review.workspace);
    let candidate = review;
    if (!sample) {
      if (review.workspace !== null) throw new Error();
      const response = await fetch("/api/session", { cache: "no-store" });
      if (!response.ok) throw new Error();
      candidate = await response.json();
      if (!candidate.csrf || !candidate.scopes.includes("admin"))
        throw new Error();
    }
    if (current !== generation) return;
    if (typeof candidate.workspace !== "string" || !candidate.workspace)
      throw new Error();
    session = candidate;
    byId("identity").textContent = sample
      ? "Sample workspace only. All records are synthetic. No real posting or purchases."
      : "Workspace " + session.workspace;
    byId("allow").textContent = sample
      ? "Connect sample workspace"
      : "Allow access";
    byId("actions").hidden = false;
  } catch {
    if (current !== generation) return;
    byId("identity").textContent =
      "Sign in as the workspace owner to continue.";
    byId("login").hidden = false;
  }
}

async function decide(allow) {
  if (submitted || !session) return;
  // Consume this decision before the first await. Focus or a lost reply
  // cannot reopen a consent that may already have issued a grant.
  submitted = true;
  generation++;
  const decision = session;
  session = undefined;
  byId("actions").hidden = true;
  byId("review").hidden = true;
  byId("identity").textContent = "Returning to ChatGPT…";
  try {
    const response = await fetch("/oauth/consent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": decision.csrf || "",
      },
      body: JSON.stringify({
        allow,
        workspace: decision.workspace,
        query: location.search,
      }),
    });
    const data = await response.json();
    if (response.status === 403 && data?.error?.code === "CSRF_REJECTED") {
      // This structured rejection precedes issuance. A new inspection
      // must succeed before the owner can make another decision.
      submitted = false;
      byId("review").hidden = false;
      byId("identity").textContent =
        "Your session changed. Sign in and check the workspace again.";
      byId("login").hidden = false;
      return;
    }
    if (!response.ok) throw new Error();
    const redirect = new URL(data.redirect);
    if (
      redirect.origin !== "https://chatgpt.com" ||
      redirect.username ||
      redirect.password ||
      redirect.searchParams.get("state") !==
        new URLSearchParams(location.search).get("state") ||
      (allow
        ? !redirect.searchParams.get("code")
        : redirect.searchParams.get("error") !== "access_denied") ||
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
  }
}
byId("allow").onclick = () => decide(true);
byId("deny").onclick = () => decide(false);
window.addEventListener("focus", inspect);
void inspect();
