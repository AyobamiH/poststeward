# Commercial controls under review · 13 December 2026

Based on signed V6 `442f94382502bdfc620cea6973fbeae48365c178`. This branch is separate from release renewal. Keep admission restricted. Applying migration 0025 creates **no spending authority**. Deploying this branch without a funding issuer would stop X identity checks, posting, readback and metrics for existing owners too. Never apply it as a renewal hotfix.

## Why the registration cap is insufficient

The [September capacity observation](capacity-cost-live-evidence-2026-09-19.md) sampled one production workspace and four staging workspaces. It projected 108,000 Worker requests, 976,860 ms of CPU, about 85,137 D1 reads and 16,237 writes per month for 100 production workspaces. That projection covered a narrow hosting workload. It excluded a realistic mix of agents, provider charges, model calls, recovery, support, refunds and current code. A limit of 100 admissions and ten per hour controls sign-up velocity. An admitted agent can act for months.

The [GBP decision](advanced-gbp-launch-2026-09-30.md) left the amount open. Retain the existing monthly workspace entitlement and validated Price. The USD 5 test price has no production authority. Free and Advanced are the two existing catalogue tiers. Product proposals below require a separate decision and implementation.

## Cost and authority map

Every public operation uses shared Worker capacity. The following covers all 51 operations in [the catalogue](../src/operations/catalog.ts), grouped by the cost they can initiate. The current tier can be less restrictive than the proposed commercial treatment.

| Operations | Who incurs cost today | Recommended funding and limit |
| --- | --- | --- |
| workspace_status, publishing_capabilities, accounts_list, projects_list, campaign_get, campaign_validate, receipt_get, receipts_list, preparations_list, autonomy_list, automation_inspect, runtime_inspect, runtime_command_get, model_status | Company Worker, session/grant checks, D1 and Durable Object access | Subscription request allowance per workspace and grant. Cache immutable receipts. Keep safety and billing views accessible. |
| project_put, preparation_project_put, campaign_create, preparation_edit, preparation_archive, preparation_reject, preparation_approve | Company writes, stored content, evidence and potential source refresh | Subscription storage, revisions and source checks. Enforce byte limits and retention. |
| workspace_export, preparation_export | Company reads, serialisation, transfer | Bound export size and concurrency. Preserve a recovery export when paid work pauses. |
| model_connect, preparation_create, preparation_regenerate | Workspace credentials and quotas. Company orchestrates validation, source access, jobs and retries | Customer pays inference directly. Require owner budget, explicit agent permission, capped jobs, tokens and money. Budget fallback independently. |
| publish_now, schedule_create, schedule_replace, delivery_approve, runtime_schedule_create | Company alarms, checks and effect ledger. OAuth X app may incur charges even via local execution | Subscription for scheduling plus separately funded provider actions. Quote parts, replies and readback. Check again at dispatch. |
| receipt_recheck, metrics_capture, engagement_inspect | A read scope can initiate network traffic. Provider reads, pagination, processing and storage can cost money | Separate funded reads. Bound frequency, pages and resources. Never infer payment from read scope. |
| automation_configure, automation_preview, automation_enable, autonomy_configure, autonomy_request | Advanced source reads, polling, allocation, stock, jobs, metrics, model and provider activity | Subscription limits on projects, cadence and work. Recheck owner, grant, entitlement and outside funding before each recurring effect. |
| account_disconnect, model_disconnect, schedule_cancel, delivery_reject, publishing_pause, automation_pause, autonomy_pause, runtime_schedule_cancel | Small company control costs, including possible credential revocation | Keep risk-reducing controls usable when budgets expire. Stop future expenditure. |
| billing_status, billing_quote, billing_checkout, billing_portal | Company processing, Stripe fees, reconciliation and disputes | Recover from subscription. A billing grant may request a checkout. Only payer consent and verified payment can create entitlement. |

### Costs outside the catalogue

| Path | Credentials and exposure | Treatment |
| --- | --- | --- |
| Browser sign-in, pairing, heartbeats, HTTP, MCP, WebMCP | Company identity and Cloudflare resources, owner sessions and scoped grants | Rate limits help abuse control. Meter aggregate workspace volume across grants and installations. Creating extra tokens must never multiply capacity. |
| X OAuth and manual imports | OAuth uses the service app. A manual customer_app declaration alone proves no billing relationship | Apply funding to both. Token exchange, refresh and revocation are separate OAuth control calls. Confirm actual payer and tariff with provider evidence before enabling a funded route. |
| Threads, LinkedIn, replies, polling and container status | App quotas, refresh, identity, readbacks and platform costs remain shared. LinkedIn approval is separate | No assumption of zero marginal cost. Confirm terms, scopes and attribution, enforce per-workspace quota and weighted polling. Hold any chargeable route without funding. |
| GitHub, private repositories, inbound webhooks | Owner grants repository access. Company processes signatures, callbacks, snapshots, evidence and retries | Meter checks, bytes, retention and backlogs. Respect provider quotas and customer permissions. |
| AI preparation and autonomy | Customer OpenAI, Workers AI or Unified Billing as described in [model routing](MODEL_ROUTING.md). Company runs scheduling and storage | Keep provider secrets private. No shared inference fallback. Require current price and payer evidence. Existing optional monetary caps and connection proof alone are insufficient for a universal guarantee. |
| Local executor, hosted executor, unattended alarms | Customer operates their machine. Cloud continues to handle relay, credentials, durable receipts, reconciliation and readback | Single executor. Subscription must cover remaining Cloud usage. A local installation does not transfer provider billing. |
| Retention, backups, deletion, recovery, alerts and audit | Company D1, Durable Objects, logs and operational work | Allocate operating costs across subscriptions. Bound retention and retries. Protect revocation and deletion. Keep financial reconciliation records separate from workspace credentials. |
| Distribution, renewal, signing, CI, security and idle service | Company baseline, shared across the fleet | Recover through subscription margin. No customer action or agent permission may enable paid CI or change release approval. |

## Review branch behaviour

The production deployment script refuses public registration. In production the principal resolver also refuses a new public workspace, even if the switch is changed. Existing principal lookup and verified invited-owner access remain available. No current deployment changes.

The X data adapter requires an explicit reservation before HTTP. An unrecognised endpoint, missing guard, missing allocation, failed database or exhausted budget refuses dispatch. Allocation identity includes workspace, executor or exact grant, operation and tariff. Each allocation represents a distinct prepaid slice with its own opaque payer and consent references. An owner allowance cannot fund an agent. A local bridged publication uses installation plus the verified scheduling grant. Independent runtime reads use installation funding. A hosted job with a saved grant uses that grant and checks it again. Unattributed background work needs separate authority.

A single D1 conditional insert reads the latest indexed cumulative total and reserves integer micro-USD. One authorisation lasts at most 31 days. No automatic renewal of spending consent. There is no client-facing allocator or wallet. The approved ceiling is reserved on every attempt, including failed calls. This can deliberately overreserve. A linked or plain X post reserves $0.20, a single user lookup $0.01 and a single post read $0.005 at the [reviewed tariff](https://docs.x.com/x-api/getting-started/pricing). A reservation is not an invoice. A known pre-send refusal clears only the pending effect intent. An ambiguous send preserves both the reservation and existing effect fence. Never blindly replay. Pending deletion prevents new reservations and final erasure removes operational records.

## Conditions before launch

1. Prove payer attribution with provider evidence, including third-party rules and any customer-owned routes. For service-app usage, reconcile payment, provider permissions and actual costs before issuing customer-funded allowances. Default to unavailable where evidence is missing.
2. A protected issuer must reconcile cleared funds, FX, fees, consent, workspace, grant, expiry and authorised sublimits. Allocate once per unique payment slice under a shared parent balance. An allocation row alone cannot verify a payment. No customer or agent may mint credit, increase limits, switch payer, turn on fallback or accept automatic top-ups. Never recycle an allocation after erasure or restore.
3. Link authorised amounts to actual attempts and provider statements. Reconcile excess holds from independent evidence. Stop on tariff drift. Audit refunds, disputes and cancellations. Revoke future spend immediately on lost funding. Retain evidence for unresolved effects. Stripe subscription revocation alone does not revoke these separate allocations yet.
4. Meter storage, CPU, requests, autonomous work, local relay overhead and non-X routes across the whole workspace. Add owner controls for balances, estimates, alerts and explicit renewals. Reserve the full planned journey before accepting a schedule, with separate readback capacity. This branch checks individual X requests only. Insufficient later funding can leave a sent post awaiting verification.
5. Keep trials to sample previews or explicitly prepaid capacity. Do not promise provider-backed live Free. Retain safety, inspection, export and cancellation controls. Test in staging with two tenants, simultaneous grants, revocation in flight, interrupted operation, quota exhaustion, ledger recovery and settlement. Then independently verify an authorised paid customer journey before opening registration.

Use `npm run verify` for the cumulative Worker checks. The D1 tests use local workerd with fixture providers. The scenario calculator in `scripts/commercial-scenario.mjs` has no billing or deployment path.
