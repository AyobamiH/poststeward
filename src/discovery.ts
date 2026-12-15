import { catalog, describe, plans } from "./operations/catalog.ts";
import { billingPrice, professionalPrice } from "./billing-mode.ts";
import type { Env } from "./types.ts";
export function help(
  env: Pick<
    Env,
    | "ADVANCED_ENABLED"
    | "MPP_ENABLED"
    | "RELEASE_SHA"
    | "WORKSPACE_REQUEST_LIMIT"
    | "STRIPE_SANDBOX_ENABLED"
    | "STRIPE_SANDBOX_GBP"
    | "DEPLOY_ENV"
    | "ADVANCED_PRICE_AMOUNT_PENCE"
    | "STRIPE_PRICE_ID"
    | "COMMERCIAL_CONTROLS"
    | "PROFESSIONAL_PRICE_ID"
    | "PROFESSIONAL_PRICE_AMOUNT_PENCE"
  >,
  scope?: string,
) {
  return {
    name: "PostSteward",
    version: "0.1.0",
    release: env.RELEASE_SHA,
    authentication: {
      owner: "/auth/login",
      agent: "Owner-issued scoped Bearer token; create it in /app.",
      browser: "HttpOnly session with CSRF protection.",
      mcpOAuth: "ChatGPT via OAuth 2.1 with PKCE and CIMD. See /chatgpt-setup.",
    },
    transports: {
      http: "/api/operations/{name}",
      mcp: "/mcp",
      webmcp: {
        page: "/app",
        api: "document.modelContext",
        availability: "Requires a browser with WebMCP enabled.",
      },
    },
    localExecutor: {
      inspect: "runtime_inspect",
      schedule: "runtime_schedule_create",
      cancel: "runtime_schedule_cancel",
      receipt: "runtime_command_get",
      polling:
        "Paired local runtime polls outbound; no inbound machine port is needed.",
      authority:
        "Commands bind the current installation/generation and original grant. Claimed commands are never automatically replayed.",
    },
    plans: { ...plans, currency: billingPrice(env).currency,
      professional: { ...plans.professional, amount: professionalPrice(env).amount,
        priceStatus: professionalPrice(env).configured ? "configured" : "not_configured" },
      advanced: { ...plans.advanced, amount: billingPrice(env).amount, priceStatus: billingPrice(env).configured ? "configured" : "not_configured" } },
    operations: catalog
      .filter((o) => !scope || o.name.startsWith(scope))
      .map((o) => ({
        ...describe(o),
        availability:
          o.tier === "advanced" && env.ADVANCED_ENABLED !== "true"
            ? "disabled_pending_validation"
            : "implemented",
      })),
    payment: {
      machineEndpoint: "/payments/{quote}",
      authentication: "Authorization: Bearer <agent token>",
      paymentCredential: "Payment-Authorization: Payment <credential>",
      enabled: env.MPP_ENABLED === "true",
    },
    limitsEndpoint: "/api/operations/workspace_status",
    requestLimits: {
      workspacePerMinute: Number(env.WORKSPACE_REQUEST_LIMIT),
      retry:
        "HTTP 429 includes Retry-After. Inspect prior consequential operations and retain the original idempotency key.",
    },
    evidence:
      "A returned reservation is not publication proof. Read each receipt.",
  };
}
export function openapi() {
  return {
    openapi: "3.1.0",
    info: {
      title: "PostSteward",
      version: "0.1.0",
      description:
        "The free preview uses sample data. Professional covers reviewed publishing and explicit scheduling. Autonomous adds continuing operation. Live access requires an eligible workspace and provider authorisation. X usage needs separate customer funding. Inspect billing_status before requesting an exact quote.",
    },
    paths: Object.fromEntries(
      catalog.map((o) => [
        "/api/operations/" + o.name,
        {
          post: {
            operationId: o.name,
            summary: o.description,
            security: [{ agentToken: [] }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: describe(o).inputSchema,
                  example: o.example,
                },
              },
            },
            responses: {
              "200": {
                description:
                  "Operation result; inspect delivery status for publication evidence.",
              },
              "400": { description: "Invalid input." },
              "401": { description: "Authentication required." },
              "403": { description: "Scope or allowed origin required." },
              "408": { description: "Request body deadline exceeded." },
              "413": {
                description: "Request body exceeds the endpoint limit.",
              },
              "415": { description: "JSON content type required." },
              "429": {
                description:
                  "Request admission limited; wait for Retry-After before retrying.",
              },
              "402": { description: "Advanced entitlement required." },
              "409": {
                description: "Authority, quote or idempotency conflict.",
              },
            },
          },
        },
      ]),
    ),
    components: {
      securitySchemes: { agentToken: { type: "http", scheme: "bearer" } },
    },
  };
}
