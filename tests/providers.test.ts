import { test } from "node:test";
import assert from "node:assert/strict";
import { SocialProviders, validateText } from "../src/providers.ts";
// These transport unit tests use inert HTTP and an explicit fixture authorisation.
function fixtureProvider(http: typeof fetch, version?: string) {
  return new SocialProviders(http, version, async () => {});
}
import type { Delivery } from "../src/types.ts";
const delivery = {
  provider: "x",
  identity: { id: "123", username: "me" },
  text: "Approved text",
  postId: "99",
} as Delivery;
const credential = { accessToken: "test-only-token" };
test("provider network errors and 5xx are ambiguous after the write boundary", async () => {
  for (const http of [
    async () => {
      throw new Error("timeout");
    },
    async () => new Response("{}", { status: 503 }),
  ]) {
    const p = fixtureProvider(http as typeof fetch);
    await assert.rejects(p.publish(delivery, credential), {
      code: "AMBIGUOUS_PROVIDER_WRITE",
    });
  }
});
test("a successful response without a creation ID cannot be called failed or retried", async () => {
  const p = fixtureProvider((async () =>
    Response.json({ data: {} })) as typeof fetch);
  await assert.rejects(p.publish(delivery, credential), {
    code: "AMBIGUOUS_PROVIDER_WRITE",
  });
});
test("X multipart context creates a reply without changing the frozen part text", async () => {
  let body: any;
  const p = fixtureProvider((async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ data: { id: "101" } });
  }) as typeof fetch);
  await p.publish(delivery, credential, {
    text: "Second exact part",
    replyToId: "100",
  });
  assert.deepEqual(body, {
    text: "Second exact part",
    reply: { in_reply_to_tweet_id: "100" },
  });
});
test("Threads multipart context binds the next container to the prior post", async () => {
  let body: URLSearchParams | undefined;
  const p = fixtureProvider((async (_url, init) => {
    body = init?.body as URLSearchParams;
    return Response.json({ id: "container-2" });
  }) as typeof fetch);
  const threads = {
    ...delivery,
    provider: "threads",
    identity: { id: "42", username: "me" },
  } as Delivery;
  await p.createContainer(threads, credential, {
    text: "Second exact part",
    replyToId: "thread-1",
  });
  assert.equal(body?.get("media_type"), "TEXT");
  assert.equal(body?.get("text"), "Second exact part");
  assert.equal(body?.get("reply_to_id"), "thread-1");
  assert.equal(body?.get("auto_publish_text"), "false");
});
test("LinkedIn organization identity verifies exact page author access without OpenID", async () => {
  const actor = "urn:li:organization:146607525";
  const seen: string[] = [];
  const p = fixtureProvider((async (url, init) => {
    seen.push(String(url));
    const parsed = new URL(String(url));
    assert.equal(
      parsed.origin + parsed.pathname,
      "https://api.linkedin.com/rest/posts",
    );
    assert.equal(parsed.searchParams.get("author"), actor);
    assert.equal(parsed.searchParams.get("q"), "author");
    assert.equal(parsed.searchParams.get("count"), "1");
    assert.equal(parsed.searchParams.get("viewContext"), "AUTHOR");
    assert.equal(new Headers(init?.headers).get("X-RestLi-Method"), "FINDER");
    assert.equal(new Headers(init?.headers).get("LinkedIn-Version"), "202608");
    return Response.json({
      paging: { start: 0, count: 1, links: [] },
      elements: [],
    });
  }) as typeof fetch);
  const identity = await p.identity("linkedin", credential, actor);
  assert.deepEqual(identity, { id: actor, username: actor });
  assert.equal(seen.length, 1);
});

test("LinkedIn organization identity keeps denied page access distinct from member identity", async () => {
  const actor = "urn:li:organization:146607525";
  const p = fixtureProvider(
    (async () => new Response("{}", { status: 403 })) as typeof fetch,
  );
  await assert.rejects(p.identity("linkedin", credential, actor), {
    code: "PROVIDER_HTTP_403",
  });
});

test("LinkedIn organization identity rejects contradictory page-author evidence", async () => {
  const actor = "urn:li:organization:146607525";
  const p = fixtureProvider((async () =>
    Response.json({
      paging: { start: 0, count: 1, links: [] },
      elements: [{ author: "urn:li:organization:999" }],
    })) as typeof fetch);
  await assert.rejects(p.identity("linkedin", credential, actor), {
    code: "IDENTITY_UNVERIFIED",
  });
});

test("LinkedIn member identity still uses the separate OpenID userinfo path", async () => {
  const p = fixtureProvider((async (url) => {
    assert.equal(String(url), "https://api.linkedin.com/v2/userinfo");
    return Response.json({ sub: "member-123", name: "Owner" });
  }) as typeof fetch);
  assert.deepEqual(await p.identity("linkedin", credential), {
    id: "urn:li:person:member-123",
    username: "Owner",
  });
});

test("LinkedIn preserves the creation URN and independently reads back exact author and commentary", async () => {
  let payload: any;
  let writes = 0;
  let reads = 0;
  const p = fixtureProvider((async (url, init) => {
    if (init?.method === "POST") {
      writes++;
      payload = JSON.parse(init.body as string);
      return new Response(null, {
        status: 201,
        headers: { "x-restli-id": "urn:li:share:123" },
      });
    }
    reads++;
    assert.match(
      String(url),
      /\/rest\/posts\/urn%3Ali%3Ashare%3A123\?viewContext=AUTHOR$/,
    );
    assert.equal(new Headers(init?.headers).get("LinkedIn-Version"), "202608");
    return Response.json({
      id: "urn:li:share:123",
      author: "urn:li:person:42",
      commentary: "Approved text",
      lifecycleState: "PUBLISHED",
    });
  }) as typeof fetch);
  const d = {
    ...delivery,
    provider: "linkedin",
    identity: { id: "urn:li:person:42", username: "Person" },
  } as Delivery;
  const result = await p.publish(d, credential);
  d.postId = result.id;
  d.url = result.url;
  assert.equal(result.id, "urn:li:share:123");
  assert.equal(payload.author, "urn:li:person:42");
  assert.equal(payload.commentary, "Approved text");
  const evidence = await p.verify(d, credential);
  assert.equal(evidence.verified, true);
  assert.equal(
    evidence.url,
    "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A123/",
  );
  assert.equal(writes, 1);
  assert.equal(reads, 1);
});
test("LinkedIn readback rejects wrong author, text, lifecycle or post ID", async () => {
  const base = {
    ...delivery,
    provider: "linkedin",
    postId: "urn:li:share:123",
    identity: { id: "urn:li:person:42", username: "Person" },
  } as Delivery;
  const samples = [
    {
      id: "urn:li:share:999",
      author: base.identity.id,
      commentary: base.text,
      lifecycleState: "PUBLISHED",
    },
    {
      id: base.postId,
      author: "urn:li:person:attacker",
      commentary: base.text,
      lifecycleState: "PUBLISHED",
    },
    {
      id: base.postId,
      author: base.identity.id,
      commentary: "Changed",
      lifecycleState: "PUBLISHED",
    },
    {
      id: base.postId,
      author: base.identity.id,
      commentary: base.text,
      lifecycleState: "DRAFT",
    },
  ];
  for (const sample of samples) {
    const p = fixtureProvider((async () =>
      Response.json(sample)) as typeof fetch);
    assert.equal((await p.verify(base, credential)).verified, false);
  }
});
test("LinkedIn readback permission denial is not converted into a verified receipt", async () => {
  const p = fixtureProvider(
    (async () => new Response("{}", { status: 403 })) as typeof fetch,
  );
  const d = {
    ...delivery,
    provider: "linkedin",
    postId: "urn:li:share:123",
    identity: { id: "urn:li:person:42", username: "Person" },
  } as Delivery;
  await assert.rejects(p.verify(d, credential), { code: "PROVIDER_HTTP_403" });
});
test("Threads readiness 404 remains transient before any publish request", async () => {
  const p = fixtureProvider(
    (async () => new Response("{}", { status: 404 })) as typeof fetch,
  );
  assert.equal(await p.containerStatus("container", credential), "NOT_VISIBLE");
});
test("X weighted length accepts URL handling and rejects oversized emoji payloads unchanged", () => {
  assert.doesNotThrow(() =>
    validateText("x", "Read " + "https://example.com/" + "a".repeat(300)),
  );
  assert.throws(() => validateText("x", "😀".repeat(141)), {
    code: "CONTENT_TOO_LONG",
  });
});
test("metrics failure is unavailable rather than a zero snapshot", async () => {
  const p = fixtureProvider(
    (async () => new Response("{}", { status: 403 })) as typeof fetch,
  );
  const metrics: any = await p.metrics(delivery, credential);
  assert.equal(metrics.availability, "unavailable");
  assert.equal(metrics.values, undefined);
});

// X, LinkedIn member and LinkedIn Page share an evidence contract, but never
// share tokens, actor identities or permission assumptions.
for (const scenario of [
  { provider: "x", id: "123", postId: "99", response: { data: { id: "99", author_id: "123", text: "Approved text" } } },
  { provider: "linkedin", id: "urn:li:person:123", postId: "urn:li:share:99", response: { id: "urn:li:share:99", author: "urn:li:person:123", commentary: "Approved text", lifecycleState: "PUBLISHED" } },
  { provider: "linkedin", id: "urn:li:organization:123", postId: "urn:li:share:99", response: { id: "urn:li:share:99", author: "urn:li:organization:123", commentary: "Approved text", lifecycleState: "PUBLISHED" } },
] as const) {
  test(`${scenario.provider} ${scenario.id} verifies exact provider ID, author and text`, async () => {
    const target = { ...delivery, provider: scenario.provider, identity: { id: scenario.id, username: "test" }, postId: scenario.postId } as Delivery;
    const p = fixtureProvider((async () => Response.json(scenario.response)) as typeof fetch);
    assert.equal((await p.verify(target, credential)).verified, true);
    const altered = { ...target, text: "Different text" };
    assert.equal((await p.verify(altered, credential)).verified, false);
    const wrongActor = { ...target, identity: { id: "another-account", username: "test" } };
    assert.equal((await p.verify(wrongActor, credential)).verified, false);
  });
  test(`${scenario.provider} ${scenario.id} denied readback does not imply failed publication`, async () => {
    const target = { ...delivery, provider: scenario.provider, identity: { id: scenario.id, username: "test" }, postId: scenario.postId } as Delivery;
    const p = fixtureProvider((async () => new Response("{}", { status: 403 })) as typeof fetch);
    await assert.rejects(p.verify(target, credential), { code: "PROVIDER_HTTP_403" });
  });
  test(`${scenario.provider} ${scenario.id} uncertain POST response cannot be retried as known failure`, async () => {
    const target = { ...delivery, provider: scenario.provider, identity: { id: scenario.id, username: "test" }, postId: undefined } as Delivery;
    const p = fixtureProvider((async () => new Response("{}", { status: 503 })) as typeof fetch);
    await assert.rejects(p.publish(target, credential), { code: "AMBIGUOUS_PROVIDER_WRITE" });
  });
}
