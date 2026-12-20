import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function text(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("public marketing page carries truthful structured data and image semantics", async () => {
  const html = await text("public/index.html");
  assert.match(html, /alt="PostSteward"/);
  assert.match(html, /"@type": "Organization"/);
  assert.match(html, /"@type": "WebSite"/);
  assert.match(html, /"@type": "SoftwareApplication"/);
  assert.match(html, /"logo": "https:\/\/poststeward\.com\/icon-512\.png"/);
  assert.doesNotMatch(html, /"offers"/);
});

test("agent discovery keeps public and private boundaries explicit", async () => {
  const [robots, agents, llms] = await Promise.all([
    text("public/robots.txt"),
    text("public/agents.txt"),
    text("public/llms.txt"),
  ]);

  for (const crawler of [
    "OAI-SearchBot",
    "GPTBot",
    "Claude-SearchBot",
    "ClaudeBot",
    "PerplexityBot",
    "Googlebot",
    "bingbot",
    "Applebot",
  ]) {
    assert.match(robots, new RegExp(`User-agent: ${crawler.replace(/[.*+?^$()|[\\]{}]/g, "\\$&")}`));
  }
  assert.match(robots, /User-agent: \*/);
  for (const path of ["/api/", "/app", "/auth/", "/payments/", "/webhooks/"]) {
    assert.ok(robots.includes(`Disallow: ${path}`));
  }
  assert.match(robots, /Sitemap: https:\/\/poststeward\.com\/sitemap\.xml/);

  assert.match(agents, /Machine operation catalogue/);
  assert.match(agents, /Reservation and provider-request acceptance are not publication proof/);
  assert.match(agents, /Workspace data, credentials, receipts and authenticated routes are not public discovery data/);
  assert.match(llms, /Reservation IDs are not publication proof/);
});

test("production sitemap includes machine discovery paths", async () => {
  const source = await text("src/browser-presentation.ts");
  assert.match(source, /publicDiscoveryPaths/);
  for (const path of ["/agents.txt", "/llms.txt", "/help.json", "/openapi.json"]) {
    assert.ok(source.includes(`"${path}"`));
  }
  assert.match(source, /\.\.\.publicDiscoveryPaths/);
});

test("hosted discovery leads to the scoped ChatGPT producer journey", async () => {
  for (const path of ["public/index.html", "public/docs/index.html", "public/docs/agent-guide.html"]) {
    assert.match(await text(path), /href="\/chatgpt-setup"/, path);
  }
  const setup = await text("public/chatgpt-setup.html");
  assert.ok(setup.includes("https://app.poststeward.com/mcp"));
  for (const path of ["public/llms.txt", "public/agents.txt"]) {
    const discovery = await text(path);
    assert.match(discovery, /\/chatgpt-setup/, path);
    assert.match(discovery, /OAuth/, path);
    assert.match(discovery, /Bearer/, path);
  }
  const guide = await text("public/docs/agent-guide.html");
  const cycle = guide.split('id="external-producer"')[1]?.split("</section>")[0];
  assert.ok(cycle);
  const names = JSON.parse(await text("public/catalog.json")).map(op => op.name);
  for (const op of ["autonomy_list", "autonomy_request", "preparation_export", "autonomy_submit", "receipt_get"]) {
    assert.ok(names.includes(op) && cycle.includes(`<code>${op}</code>`), op);
  }
  assert.match(cycle, /does not wake a closed chat/);
});

test("docs use release-controlled pricing and direct owners to their quote", async () => {
  const docs = await text("public/docs/index.html");
  assert.match(docs, /id="subscription-terms"/);
  assert.match(docs, /href="\/plans\.json"/);
  assert.match(docs, /href="\/app#advanced"/);
  assert.doesNotMatch(docs, /purchases open when|price .*remains to be confirmed|New checkout is unavailable/i);
});
