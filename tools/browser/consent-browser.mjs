// Exercise the actual consent document and script, with synthetic sessions
// and controlled network ordering. Never follow a real OAuth callback.
export async function consentChecks({ browser, check, origin }) {
  await check("ChatGPT setup keeps the complete MCP address readable at 320px", async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 680 } });
    try {
      await page.goto(origin + "/chatgpt-setup");
      assert.equal(await page.locator("main code").first().innerText(), "https://app.poststeward.com/mcp");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    } finally {
      await page.close();
    }
  });
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const query = new URLSearchParams({
    client_id: "https://chatgpt.com/oauth/client.json",
    redirect_uri,
    response_type: "code",
    state: "browser-transaction",
    resource: "https://publish.example/mcp",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  });
  const focus = (page) =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const owner = { workspace: "owner-1", csrf: "test-only", scopes: ["admin"] };
  const sample = { workspace: "poststeward-sample-directory" };
  const inspect = async (page, label) => {
    await page.locator("#actions").waitFor({ state: "visible", timeout: 4000 });
    assert.equal(await page.locator("#allow").textContent(), label);
  };
  for (const late of ["success", "failure"]) {
    await check("ChatGPT consent ignores late owner " + late, async () => {
      const page = await browser.newPage();
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      let inspections = 0;
      const posts = [];
      try {
        await page.route("**/oauth/reviewer/session", (route) =>
          route.fulfill({
            json: ++inspections === 1 ? { workspace: null } : sample,
          }),
        );
        await page.route("**/api/session", async (route) => {
          held.resolve();
          await release.promise;
          await route.fulfill({
            status: late === "success" ? 200 : 403,
            json: owner,
          });
        });
        await page.route("**/oauth/consent", (route) => {
          posts.push([
            route.request().postDataJSON(),
            route.request().headers()["x-csrf-token"],
          ]);
          return route.fulfill({
            status: 503,
            json: { error: { message: "unknown" } },
          });
        });
        await page.goto(origin + "/oauth/authorize?" + query);
        await Promise.race([
          held.promise,
          page.waitForTimeout(4000).then(() => {
            throw new Error("owner request missing");
          }),
        ]);
        await focus(page);
        await inspect(page, "Connect sample workspace");
        const done = page.waitForResponse(
          (r) => r.url().endsWith("/api/session"),
          { timeout: 4000 },
        );
        release.resolve();
        await (await done).finished();
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        await inspect(page, "Connect sample workspace");
        assert.match(
          await page.locator("#identity").textContent(),
          /Sample workspace only/,
        );
        assert.equal(await page.locator("#login").isHidden(), true);
        await page.locator("#allow").click();
        await page
          .getByText(/Connection interrupted/)
          .waitFor({ timeout: 3000 });
        await focus(page);
        await page.evaluate(() => document.querySelector("#allow").click());
        assert.equal(await page.locator("#actions").isHidden(), true);
        assert.deepEqual(posts, [
          [
            { allow: true, workspace: sample.workspace, query: "?" + query },
            "",
          ],
        ]);
      } finally {
        release.resolve();
        await page.close();
      }
    });
  }
  await check(
    "ChatGPT consent recovers CSRF but holds a lost acknowledgement",
    async () => {
      const page = await browser.newPage();
      const posts = [];
      try {
        await page.route("**/oauth/reviewer/session", (route) =>
          route.fulfill({ json: { workspace: null } }),
        );
        await page.route("**/api/session", (route) =>
          route.fulfill({
            json: { ...owner, csrf: posts.length ? "fresh" : "old" },
          }),
        );
        await page.route("**/oauth/consent", (route) => {
          posts.push([
            route.request().postDataJSON().workspace,
            route.request().headers()["x-csrf-token"],
          ]);
          if (posts.length === 1)
            return route.fulfill({
              status: 403,
              json: { error: { code: "CSRF_REJECTED" } },
            });
          return route.abort();
        });
        await page.goto(origin + "/oauth/authorize?" + query);
        await inspect(page, "Allow access");
        await page.locator("#allow").click();
        await page.getByText(/Your session changed/).waitFor({ timeout: 3000 });
        await focus(page);
        await inspect(page, "Allow access");
        await page.locator("#allow").click();
        await page
          .getByText(/Connection interrupted/)
          .waitFor({ timeout: 3000 });
        await focus(page);
        await page.evaluate(() => document.querySelector("#allow").click());
        assert.equal(await page.locator("#actions").isHidden(), true);
        assert.deepEqual(posts, [
          ["owner-1", "old"],
          ["owner-1", "fresh"],
        ]);
      } finally {
        await page.close();
      }
    },
  );
}
import assert from "node:assert/strict";
