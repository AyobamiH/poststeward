# Commercial controls under review · 13 December 2026

Based on signed V6 `442f94382502bdfc620cea6973fbeae48365c178`. This branch is separate from release renewal. Keep admission restricted. Includes the runtime retry correction from signed V6 head `e384e1f`. Migrations 0025 and 0026 create **no spending authority**. Deploying without paid service periods and independent X funding will also stop current owner workflows. Never apply it as a renewal hotfix.

## Why the registration cap is insufficient

The [September capacity observation](capacity-cost-live-evidence-2026-09-19.md) sampled one production workspace and four staging workspaces. It projected 108,000 Worker requests, 976,860 ms of CPU, about 85,137 D1 reads and 16,237 writes per month for 100 production workspaces. That projection covered a narrow hosting workload. It excluded a realistic mix of agents, provider charges, model calls, recovery, support, refunds and current code. A limit of 100 admissions and ten per hour controls sign-up velocity. An admitted agent can act for months.

The [GBP decision](advanced-gbp-launch-2026-09-30.md) left the amount open. Retain the existing monthly workspace entitlement and validated Price. The USD 5 test price has no production authority. Free and Advanced are the two existing catalogue tiers. The review branch adds Professional and uses the Advanced engine for Autonomous. Prices remain provisional.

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

A single D1 conditional insert reads the latest indexed cumulative total and reserves integer micro-USD. One authorisation lasts at most 31 days. No automatic renewal of spending consent. Only an authenticated owner with fresh proof can initiate a fixed one-off checkout. There is no transferable balance. The approved ceiling is reserved on every attempt, including failed calls. This can deliberately overreserve. A linked or plain X post reserves $0.20, a single user lookup $0.01 and a single post read $0.005 at the [reviewed tariff](https://docs.x.com/x-api/getting-started/pricing). A reservation is not an invoice. A known pre-send refusal clears only the pending effect intent. An ambiguous send preserves both the reservation and existing effect fence. Never blindly replay. Pending deletion prevents new reservations and final erasure removes operational records.

## Pilot controls in this branch

| Monthly workspace capacity | Professional | Autonomous |
| --- | ---: | ---: |
| Price hypothesis including any applicable tax | £12 | £29 |
| Connected destinations | 3 | 5 |
| Metered workspace actions | 5,000 | 15,000 |
| Delivery attempts | 100 | 300 |
| Provider calls | 1,500 | 4,500 |
| Source checks | 100 | 600 |
| Model attempts with a customer account | 125 | 500 |
| Runtime heartbeats | 50,000 | 50,000 |
| Enabled automation profiles | 0 | 2 with a minimum four-hour interval |

These are trial caps. The service cannot infer margin from them. The public sample uses static HTML. Inspection, export, cancellation and billing remain accessible when the action balance is exhausted. Calls that fail later checks can count towards limits. Counters track attempts and exclude exempt reads. They are not raw request, storage or CPU measurements.

Use the owner spending view to lower caps, including to zero. Caps persist across billing periods. The view shows an 80% warning on inspection. Increases cannot exceed the plan's allowance. Agent scopes, local pairing and provider permissions still apply. X spending requires an additional manual one-time payment specific to a principal and operation. A paid invoice cannot create a provider allowance.

Service reconciliation requires the exact monthly GBP amount, tax-inclusive Stripe price, workspace, subscription and paid charge. X usage requires a separate USD one-time price. Signed webhook processing and the existing reconciliation alarm refresh the payment evidence. An unresolved purchase blocks a replacement for the same permission until reconciled. Stopping a purchase revokes spending locally and requests expiry of an open Stripe checkout. After an interrupted response, identify the unique session from complete customer inventory. Without a matching session, wait at least one hour before closure. Ambiguous or incomplete inventory keeps the hold. Revocation blocks new reservations. A payment reversal received before settlement blocks later funding. Evidence older than two hours fails closed. No retry may automatically return funds from an uncertain provider attempt.

## Tax-inclusive checkout

New commercial GBP quotes pin automatic tax and require a billing address. Checkout uses the same currency and total as the reviewed quote. A returning buyer updates the billing address held by Stripe. Failed or incomplete automatic tax evidence cannot issue new capacity. Check the original subscription, invoice and charge after a reversal. Keep existing legacy payment sessions separate. Enabling tax for new purchases does not change previously created Stripe objects.

On 13 December 2026 two unpaid test checkouts used the existing staging product with inline, inclusive GBP pricing. Stripe returned £12 and £29 per month with automatic tax enabled. An independent sandbox calculation used a synthetic UK address and the same product. Before adding a test registration, Stripe returned `not_collecting`. With the temporary UK registration, it returned `standard_rated` at 20%.

| Scenario | Total | VAT in the test | Net before fees |
| --- | ---: | ---: | ---: |
| Professional | £12.00 | £2.00 | £10.00 |
| Autonomous | £29.00 | £4.83 | £24.17 |

The temporary sandbox registration was expired and its status read back. No customer paid. These observations establish checkout configuration and a separate calculation. They do not establish customer-specific tax treatment, settlement, filing, live checkout, the final classification of a future product or a full hosted integration. Verify them again on the approved merchant, catalogue and deployed version. See [Stripe Tax testing](https://docs.stripe.com/tax/testing).

## Deployment and verification

Production enforces the controls independently of the optional test flag. The generated deployment configuration enables them in staging. Keep sign-up restricted and paid rollout stopped. Set no live prices during validation. The existing USD 5 staging instrument does not prove a GBP subscription. For a separate GBP staging run, require restricted admission with automation off, STRIPE_SANDBOX_ENABLED and STRIPE_SANDBOX_GBP set to true, test credentials and two distinct test Price IDs. The existing sandbox Price variable then selects Autonomous. The preflight checks both configured amounts, mode, billing interval and inclusive pricing. The default sandbox still expects the USD 5 fixture. Never place test IDs in production.

The manually dispatched workflow reads PROFESSIONAL_PRICE_ID and PROFESSIONAL_PRICE_AMOUNT_PENCE alongside the existing Advanced variables for Autonomous. X_ALLOWANCE_PRICE_ID, X_ALLOWANCE_CENTS and X_ALLOWANCE_MICROS specify a fixed offer. Leave all three unset pending provider and margin validation. Allocation capacity uses micro-USD. A gross payment ceiling alone cannot cover fees, tax, currency movement or refunds.

Before release, reconcile at least 30 days of attributable X statements, platform usage, support, refunds and processor fees across light, typical and high-use workspaces. The [13 December cost observation](https://github.com/AyobamiH/poststeward/actions/runs/49086037726) projected zero workload. It cannot validate prices. The shared Cloudflare invoice cannot be assigned wholly to this product.

Before an X post, one D1 batch reserves the write, first readback, delivery attempt and both provider calls. Only the matching effect and actor can use the reserved read. Further reads require new capacity. A reservation measures committed capacity. It cannot establish the provider's actual bill. A usage purchase must settle in USD with enough net proceeds after actual fees and tax. Unsettled, converted or insufficient proceeds require review and cannot authorise spending.

### Reconcile a completed 30-day period

Run `node scripts/commercial-reconcile.mjs /private/redacted-period.json` outside the repository. Use pseudonymous identifiers only. The exact input shape is exercised in `tests/commercial-reconcile.test.mjs`. Include start and exclusive end UTC dates and references to the underlying service, cloud, support, reservation and provider records. Retain evidence privately. Never commit statements, cookies, access tokens or personal data.

Supply one service invoice per workspace covering the window. Report GBP pence after attributing shared idle, storage, platform, non-X and support costs. Use net VAT and processor expenses after adjustments alongside gross refunds. Keep X costs separate in micro-USD. Join provider reservations to allocations for workspace identity and match each provider statement line to a single attempt using independent request evidence. Never distribute aggregate charges across guessed attempts. If the provider offers only totals, leave that reconciliation outstanding.

Exit 1 indicates invalid input. Exit 2 flags unresolved holds, unmatched bills, overspending, unprofitable service, missing cohorts or inadequate activity. Exit 0 describes arithmetic on the supplied records only. It cannot authenticate statements, release a hold, approve prices or enable sales.

Outstanding commercial acceptance includes real cost attribution, settlement discrepancies and unused balances, provider resale terms, future scheduling capacity, migration for existing owners and two independent staging workspaces with verified callbacks. Keep purchases off pending evidence.

For rollback, stop purchases and new effects, retain the ledger, protect previously dispatched attempts and reconcile outstanding payments. Never restore a pre-ledger snapshot to restart spending. Use a reviewed compatible release with admission still restricted.

Run `npm run verify` and `node tools/browser/verify.mjs`. The D1 tests use local workerd with fixture providers. The browser checks use synthetic identities. The scenario calculator in `scripts/commercial-scenario.mjs` has no billing or deployment path.

## Admission, cancellation and reconciliation

A schedule checks its current paid period, expiry of delegated authority, executor identity and remaining capacity before queuing. For X the check covers both the write and readback for the selected payer and principal. Replacing a schedule makes the same check before changing the original. Authorisation checks run again before a local schedule executes. This prospective check cannot promise funds in the future. Other authorised work can consume capacity. The dispatch transaction is still decisive. No subscription, refund or schedule implicitly creates X spending permission.

A local executor can collect an authorised cancellation even after losing paid capacity. The fallback cannot collect creation commands. It retains the executor lease, generation, one-time claim and original grant checks.

Run `node scripts/provider-settlement.mjs /private/settlement.json` with complete, pseudonymous lifetime order records. See `tests/provider-settlement.test.mjs` for the input. Use USD processor totals in cents and provider measurements in micro-USD. A reservation without an independently matched bill stays held. A low bill does not replenish capacity. Exit 2 means review is required, for example for unmatched bills, reversed payments, overrun or unused funds on a closed order. Exit 1 indicates invalid evidence. The report cannot release funds, issue credits or refunds, or enable a purchase. Keep the underlying records and decisions in private custody.

Before migrating an existing workspace, inspect its outstanding deliveries, commands, connected accounts, executor, support requirements and settlement history. Preserve cancellation, recovery, billing and export. Identify the owner and agree the transition for any active operation. Do not manufacture a paid invoice, grandfather delegated spending or open X purchases to avoid a hold. Keep the previous application in service until the transition is accepted. Apply additive migrations in staging first. Reconcile both independent test owners there, including callback and cross-workspace denial evidence, before any production switch.
