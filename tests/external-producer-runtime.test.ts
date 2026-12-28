import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { Response as RuntimeResponse } from "miniflare";
import { runtime } from "./runtime-fixture.ts";
import { fund } from "./funding-fixture.ts";
import { digest } from "../src/common.ts";
import { owner } from "./helpers.ts";

import { connectChatGPT } from "./chatgpt-fixture.ts";

for (const native of [false,true]) test(
  (native ? "ChatGPT OAuth" : "Bearer") + " real Workers HTTP/MCP admits external content through database-backed standing authority without model calls or copy approval",
  { timeout: 45_000 },
  async (t) => {
    const secondWorkspace = "00000000-0000-4000-8000-000000000002";
    const quoteText =
      "Records delivery failures and recovery steps in a diagnostic timeline.";
    const copy =
      "The diagnostic timeline records delivery failures and recovery steps. Its documentation gives operators a concrete record to consult during an investigation.";
    const now = Math.floor(Date.now() / 1000);
    const sourceSha = "a".repeat(40);
    const posts: { id: string; text: string }[] = [];
    const outbound: string[] = [];
    let checkout: any;
    let ownerMutations = 0;
    const stripePrice = {
      id: "price_auto",
      active: true,
      livemode: false,
      unit_amount: 2900,
      currency: "gbp",
      tax_behavior: "inclusive",
      recurring: { interval: "month", interval_count: 1 },
    };
    const item = {
      quantity: 1,
      current_period_start: now - 60,
      current_period_end: now + 86400,
      price: stripePrice,
    };
    const charge = {
      id: "ch_external",
      customer: "cus_external",
      payment_intent: "pi_external",
      paid: true,
      captured: true,
      amount_captured: 2900,
      amount_refunded: 0,
      refunded: false,
      disputed: false,
      currency: "gbp",
      livemode: false,
    };
    const intent = {
      id: "pi_external",
      customer: charge.customer,
      latest_charge: charge,
      amount_received: 2900,
      currency: "gbp",
      status: "succeeded",
      livemode: false,
    };
    const invoice = {
      id: "in_external",
      customer: charge.customer,
      total: 2900,
      amount_paid: 2900,
      currency: "gbp",
      status: "paid",
      livemode: false,
      automatic_tax: { enabled: true, status: "complete" },
      payments: {
        has_more: false,
        data: [{ payment: { payment_intent: intent.id } }],
      },
    };
    const subscription = () => ({
      id: "sub_external",
      customer: charge.customer,
      status: "active",
      livemode: false,
      metadata: { workspace: owner.workspace, quote: checkout.metadata.quote },
      automatic_tax: { enabled: true },
      latest_invoice: invoice,
      items: { data: [item] },
    });
    const { mf, db } = await runtime(
      async (request) => {
        const url = new URL(request.url);
        outbound.push(url.origin + url.pathname);
        if (url.hostname === "api.stripe.com") {
          if (
            url.pathname === "/v1/checkout/sessions" &&
            request.method === "POST"
          ) {
            const form = new URLSearchParams(await request.text());
            checkout = {
              id: "cs_external",
              object: "checkout.session",
              url: "https://checkout.stripe.com/test_fixture",
              client_reference_id: owner.workspace,
              metadata: {
                workspace: owner.workspace,
                quote: form.get("metadata[quote]"),
              },
              customer: charge.customer,
              subscription: "sub_external",
              mode: "subscription",
              status: "complete",
              payment_status: "paid",
              livemode: false,
              amount_total: 2900,
              currency: "gbp",
              automatic_tax: { enabled: true, status: "complete" },
            };
            return RuntimeResponse.json(checkout);
          }
          if (url.pathname === "/v1/checkout/sessions/cs_external")
            return RuntimeResponse.json(checkout);
          if (url.pathname === "/v1/checkout/sessions")
            return RuntimeResponse.json({
              data: checkout ? [checkout] : [],
              has_more: false,
            });
          if (url.pathname === "/v1/subscriptions/sub_external")
            return RuntimeResponse.json(subscription());
          if (url.pathname === "/v1/subscriptions")
            return RuntimeResponse.json({
              data: checkout ? [subscription()] : [],
              has_more: false,
            });
          if (url.pathname === "/v1/payment_intents/pi_external")
            return RuntimeResponse.json(intent);
          if (url.pathname === "/v1/prices/price_auto")
            return RuntimeResponse.json(stripePrice);
          if (url.pathname === "/v1/customers/cus_external")
            return RuntimeResponse.json({
              id: charge.customer,
              livemode: false,
            });
        }
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/repos/example/product/commits/main")
            return RuntimeResponse.json({ sha: sourceSha });
          if (
            url.pathname === "/repos/example/product/contents/README.md" &&
            url.searchParams.get("ref") === sourceSha
          )
            return RuntimeResponse.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from(quoteText).toString("base64"),
            });
        }
        if (url.hostname === "api.x.com") {
          if (url.pathname === "/2/users/me")
            return RuntimeResponse.json({
              data: { id: "external-author", username: "external_fixture" },
            });
          if (url.pathname === "/2/tweets" && request.method === "POST") {
            const body = (await request.json()) as { text: string };
            const post = { id: String(900001 + posts.length), text: body.text };
            posts.push(post);
            return RuntimeResponse.json({ data: { id: post.id } });
          }
          const post = posts.find(
            (entry) => url.pathname === "/2/tweets/" + entry.id,
          );
          if (post)
            return RuntimeResponse.json({
              data: { ...post, author_id: "external-author" },
            });
        }
        throw new Error(
          "Unexpected fixture outbound request: " + url.origin + url.pathname,
        );
      },
      {
        OIDC_ISSUER:"https://accounts.google.com",
        DEPLOY_ENV: "staging",
        RELEASE_SHA: "a".repeat(40),
        ADVANCED_ENABLED: "true",
        ADVANCED_ROLLOUT_MODE: "global",
        COMMERCIAL_CONTROLS: "enforced",
        STRIPE_SANDBOX_ENABLED: "false",
        STRIPE_SECRET_KEY: "sk_test_external_fixture",
        STRIPE_WEBHOOK_SECRET: "whsec_external_fixture",
        STRIPE_PRICE_ID: "price_auto",
        ADVANCED_PRICE_AMOUNT_PENCE: "2900",
        PROFESSIONAL_PRICE_ID: "price_pro",
        PROFESSIONAL_PRICE_AMOUNT_PENCE: "1200",
        MPP_ENABLED: "false",
      },
    );
    t.after(() => mf.dispose());
    await db
      .prepare("INSERT INTO principals VALUES (?,?,?)")
      .bind(owner.id, owner.workspace, Date.now())
      .run();
    await db
      .prepare("INSERT INTO sessions VALUES (?,?,?,?,?)")
      .bind(
        await digest("external-owner-session"),
        owner.workspace,
        owner.id,
        Date.now() + 3600000,
        "external-owner-csrf",
      )
      .run();
    const ownerRequest = async (path: string, input: unknown) => {
      ownerMutations++;
      return mf.dispatchFetch("https://publish.example" + path, {
        method: "POST",
        headers: {
          Cookie: "__Host-session=external-owner-session",
          Origin: "https://publish.example",
          "X-CSRF-Token": "external-owner-csrf",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
      });
    };
    const parsed = async (response: {
      status: number;
      json(): Promise<unknown>;
    }) => {
      const body = (await response.json()) as any;
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    // Local synthetic payment evidence exercises the real commercial route.
    const quote = await parsed(
      await ownerRequest("/api/operations/billing_quote", {
        mode: "subscription",
        plan: "autonomous",
        idempotencyKey: "external-quote-001",
      }),
    );
    assert.equal(quote.amount, 2900);
    await parsed(
      await ownerRequest("/api/operations/billing_checkout", {
        quote: quote.id,
        idempotencyKey: "external-checkout-001",
      }),
    );
    const event = JSON.stringify({
      id: "evt_external",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: checkout },
    });
    const signedAt = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", "whsec_external_fixture")
      .update(signedAt + "." + event)
      .digest("hex");
    await parsed(
      await mf.dispatchFetch("https://publish.example/webhooks/stripe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": "t=" + signedAt + ",v1=" + signature,
        },
        body: event,
      }),
    );
    const grantResponse = await ownerRequest("/api/grants", {
      scopes: ["read", "campaign:write", "publish", "schedule"],
      hours: 1,
    });
    assert.equal(grantResponse.status, 201);
    const setupGrant = (await grantResponse.json()) as any;
    const chat = native ? await connectChatGPT({mf,db}) : undefined;
    const grant = chat || setupGrant;
    const secondToken = "external-other-tenant";
    await db
      .prepare("INSERT INTO grants VALUES (?,?,?,?,?,NULL)")
      .bind(
        await digest(secondToken),
        secondWorkspace,
        "other-agent",
        JSON.stringify(["read", "campaign:write", "publish", "schedule"]),
        Date.now() + 3600000,
      )
      .run();
    await fund(db, owner.workspace, [
      ["grant", grant.id],
      ["owner"],
      ["background"],
    ]);
    // Synthetic settled provider funding exercises the enforced reservation guard.
    await db
      .prepare("UPDATE provider_allocations SET payer_ref=? WHERE workspace=?")
      .bind(charge.customer, owner.workspace)
      .run();
    await db
      .prepare(
        `INSERT INTO provider_orders
      (id,workspace,customer,subject,operation,tariff,price,amount_cents,capacity,
       created,expires,payment,charge,checked,tax_cents,fee_cents,balance_ref)
      SELECT allocation,workspace,payer_ref,principal_digest,operation,tariff,
        'price_x_fixture',2000,funded_usd_micros,starts_at,expires_at,consent_ref,
        'ch_' || allocation,?,0,25,'txn_' || allocation
      FROM provider_allocations WHERE workspace=?`,
      )
      .bind(Date.now(), owner.workspace)
      .run();
    const call = async (
      name: string,
      input: unknown = {},
      token = setupGrant.token,
    ) =>
      parsed(
        await mf.dispatchFetch(
          "https://publish.example/api/operations/" + name,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(input),
          },
        ),
      );
    const mcp = async (name: string, input: unknown, key: number) => {
      const body = await parsed(
        await mf.dispatchFetch("https://publish.example/mcp", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + grant.token,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: key,
            method: "tools/call",
            params: { name, arguments: input },
          }),
        }),
      );
      assert.ok(!body.result?.isError && !body.error, JSON.stringify(body));
      return body.result.structuredContent.result;
    };
    await parsed(
      await ownerRequest("/api/connections/import", {
        alias: "external_account",
        provider: "x",
        accessToken: "external-provider-fixture",
        funding: "customer_app",
      }),
    );
    await call("project_put", {
      id: "external_project",
      name: "External producer fixture",
      accounts: ["external_account"],
      idempotencyKey: "external-project-001",
    });
    assert.equal((await call("workspace_status")).plan, "advanced");
    assert.equal((await call("model_status")).configured, false);
    const selection = {
      sourceKind: "repository",
      repository: "example/product",
      releaseTag: "main",
      documentationPaths: ["README.md"],
      allowPrivate: false,
      allowUnreleased: false,
    };
    const context = {
      audience: "Operators investigating delivery incidents",
      objective:
        "Explain documented diagnostic records with bounded source claims",
      brandVoice: "Specific British English",
      productContext:
        "A tool that records delivery failures and recovery steps",
      exclusions: "No outcome guarantees",
      callToAction: "Read the documentation",
    };
    const config = {
      project: "external_project",
      selection,
      context,
      enabled: true,
      intervalMinutes: 15,
      stockFloor: 1,
      maxDailyDeliveries: 2,
      producer: { kind: "external_agent", grant: grant.id },
    };
    const foreignConfig = await ownerRequest(
      "/api/operations/autonomy_configure",
      {
        ...config,
        producer: { kind: "external_agent", grant: await digest(secondToken) },
        idempotencyKey: "foreign-producer-001",
      },
    );
    assert.equal(foreignConfig.status, 403, await foreignConfig.text());
    await parsed(
      await ownerRequest("/api/operations/autonomy_configure", {
        ...config,
        idempotencyKey: "external-configure-001",
      }),
    );
    let requestNumber = 100;
    const inspect = (name:string,input:unknown={}) => native ? mcp(name,input,++requestNumber) : call(name,input);
    if(chat){
      const status=await inspect("workspace_status");
      assert.equal(status.connection.grant,chat.id);
      assert.equal(status.connection.executor,"hosted");
      assert.ok(!("entitlement" in status));
    }
    const initialOwnerMutations = ownerMutations;
    await mcp(
      "autonomy_request",
      { project: config.project, idempotencyKey: "external-request-001" },
      1,
    );
    let preparation: any;
    for (let attempt = 0; attempt < 40; attempt++) {
      const policy = (await inspect("autonomy_list"))[0];
      if (policy.job)
        preparation = (await inspect("preparation_export", { id: policy.job }))
          .preparation;
      if (preparation?.status === "awaiting_submission") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      preparation?.status,
      "awaiting_submission",
      JSON.stringify(preparation),
    );
    assert.equal(preparation.producer, "external_agent");
    assert.equal(preparation.modelRevision, undefined);
    const reference = { evidence: "doc-0", quote: quoteText };
    const submission = {
      project: config.project,
      preparation: preparation.id,
      revision: preparation.revision,
      sourceDigest: preparation.sourceDigest,
      strategy: {
        changes: [
          {
            fact: quoteText,
            sources: [reference],
            audienceProblem: "An operator needs recorded incident detail",
            implication:
              "Explain where the documented record can inform an investigation",
          },
        ],
        positioning:
          "Explain documented investigation support without outcome guarantees",
        objective: context.objective,
        audience: context.audience,
        channelApproach:
          "A concise source-qualified explanation for the configured destination",
        missingContext: [],
        risks: ["No efficiency or commercial guarantees"],
      },
      drafts: [
        {
          alias: "external_account",
          text: copy,
          claims: [{ claim: quoteText, sources: [reference] }],
          rationale:
            "Explain the documented capability to the intended operators",
        },
      ],
      idempotencyKey: "external-submit-001",
    };
    await chat?.refresh();
    await mcp("autonomy_submit", submission, 2);
    await mcp("autonomy_submit", submission, 3);
    const otherTenantRead = await mf.dispatchFetch(
      "https://publish.example/api/operations/preparation_export",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + secondToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id: preparation.id }),
      },
    );
    assert.equal(otherTenantRead.status, 404);
    let receipts: any[] = [];
    for (let attempt = 0; attempt < 40; attempt++) {
      receipts = await inspect("receipts_list");
      if (receipts.some((receipt) => receipt.status === "published_verified"))
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      receipts.length,
      1,
      JSON.stringify({
        receipts,
        policies: await inspect("autonomy_list"),
        preparation: await inspect("preparation_export", { id: preparation.id }),
        outbound,
      }),
    );
    assert.equal(
      receipts[0].status,
      "published_verified",
      JSON.stringify(receipts),
    );
    assert.equal(receipts[0].approval, undefined);
    assert.equal(receipts[0].actor, undefined);
    const attribution = await db.prepare("SELECT activation_role, length(activation_proof) AS proof, activation_invoice FROM external_effects WHERE delivery_id=? AND post_id=?").bind(receipts[0].id,posts[0].id).first();
    assert.equal(attribution?.activation_role,"external_producer");
    assert.equal(attribution?.proof,64);
    assert.ok(attribution?.activation_invoice);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, copy);
    assert.equal(
      ownerMutations,
      initialOwnerMutations,
      "Routine external publication must not return to the owner",
    );
    assert.ok(
      !outbound.some((url) => /openai|cloudflare.*\/ai\//.test(url)),
      "No inference provider should be called",
    );
    if (chat) {
      const verified = await inspect("receipt_get", {delivery:receipts[0].id});
      assert.equal(verified.status,"published_verified");
      assert.equal(verified.postId,posts[0].id);
      assert.ok(outbound.includes("https://api.x.com/2/tweets/"+verified.postId));
      assert.equal((await inspect("autonomy_list"))[0].stock[0].deficit,1);
      const next = await inspect("autonomy_request",{project:config.project,idempotencyKey:"native-second-request"});
      assert.notEqual(next.preparation,preparation.id);
      let refill:any;
      for (let i=0;i<70;i++) {
        refill=(await inspect("preparation_export",{id:next.preparation})).preparation;
        if(refill.status==="awaiting_submission") break;
        await new Promise(resolve=>setTimeout(resolve,125));
      }
      assert.ok(refill.priorPublications.includes(copy));
      assert.equal(refill.status,"awaiting_submission");
      const replacement = {...submission, preparation:refill.id,revision:refill.revision,sourceDigest:refill.sourceDigest,
        drafts:[{...submission.drafts[0],text:"Investigating a failed delivery? Check the diagnostic timeline for the recorded recovery steps before deciding what to do next."}],
        idempotencyKey:"native-replenish-002"};
      await inspect("autonomy_submit",replacement);
      let stock:any;
      for(let i=0;i<70;i++){
        stock=(await inspect("autonomy_list"))[0];
        if(stock.stock[0].available===1) break;
        await new Promise(resolve=>setTimeout(resolve,125));
      }
      assert.equal(stock.stock[0].deficit,0,JSON.stringify(stock));
      const replenished = await inspect("receipts_list");
      assert.equal(replenished.length,2);
      assert.equal(replenished[0].status,"scheduled");
      assert.equal(posts.length,1,"Respect the 15-minute destination interval");
      assert.equal(ownerMutations,initialOwnerMutations);
    }
    const models = await call("model_status");
    assert.equal(models.configured, false);
    if(chat){
      const revoked=await mf.dispatchFetch("https://publish.example/api/grants",{
        method:"DELETE",headers:{Cookie:"__Host-session=external-owner-session",Origin:"https://publish.example","X-CSRF-Token":"external-owner-csrf","Content-Type":"application/json"},
        body:JSON.stringify({id:chat.id})
      });
      assert.equal(revoked.status,200);
      await chat.verifyRevoked();
    }
  },
);
