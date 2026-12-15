# PostSteward agent guide

The free preview uses sample data. Professional covers reviewed publishing and explicit scheduling. Autonomous adds continuing operation. Live access requires an eligible workspace and provider authorisation. X usage needs separate customer funding. Check `/help.json` and `/readiness.json` before requesting a quote. Payment alone grants no posting authority.

## Connect

1. The owner signs in at `/auth/login` and connects an account in `/app`. Provider OAuth is implemented for X, Threads and LinkedIn, but a provider remains unavailable until its deployed application and negotiated capabilities are actually configured. Manual import remains a fallback for an already-authorised user token. For X manual import, the owner explicitly confirms use of their own funded developer application.
2. PostSteward stores OAuth access/refresh material encrypted server-side. Threads supports long-lived refresh; X OAuth uses refresh authority when issued; LinkedIn can require reauthorisation when a usable refresh token is not available. Connection identity is revalidated before refreshed credentials can replace captured authority.
3. The owner selects verified account aliases and creates explicit project bindings.
4. The owner issues a scoped, expiring agent token. Store it in the agent's secret manager. Recommended publishing scopes are `read`, `campaign:write`, `publish` and `schedule`. Add `billing` or `automation` only when those actions are intended. Admin cannot be delegated through this endpoint.
5. Connect an MCP client supporting Bearer headers to `https://YOUR_HOST/mcp`, or use HTTP with `Authorization: Bearer YOUR_TOKEN`. Browser WebMCP is additive and uses the owner browser session/CSRF boundary when the browser exposes the native API. HTTP and remote MCP remain the stable agent surfaces.

Private GitHub source access is separate from agent publication authority. When needed, the owner can install the PostSteward GitHub App for selected repositories with read-only Contents access. Public repositories do not require that authority.

## Original release preparation (workspace-owned model account)

The signed-in owner connects their own OpenAI or Cloudflare model account in `/app#release-preparation`. Cloudflare settings support Workers AI and OpenAI through customer prepaid AI Gateway Unified Billing, with explicit model/funding selection, job/day limits, log preference and optional fallback. Metadata validation is separate from paid generation. Live customer funding and human quality acceptance are still pending; inspect model status and per-attempt evidence.
PostSteward encrypts the key; it is never returned or given to agents. The provider
bills the selected customer account through the selected route. A ChatGPT subscription is not API access.
The owner chooses a daily preparation/regeneration allowance and must explicitly
permit campaign-writing agents to spend it. No company model key is supplied.

Use `model_status`, `preparation_create` and `preparations_list` to inspect bounded
source → strategy → original drafts → model-assisted check states. Select a published
release, optional previous tag/three documentation paths and explicit audience,
objective, voice, product context, exclusions and CTA. Private/unreleased disclosure
requires owner approval, with existing linked private repository authority.

Inspect exact source quotes, coverage gaps and interpretations; model checks are not
independent factual proof. `preparation_edit` changes saved drafts/strategy and invalidates
checking. `preparation_regenerate` explicitly spends quota for strategy, one/all drafts
or checking. Uncertain paid calls are never automatically repeated; key changes do
not reset daily usage. `preparation_reject` fences future output.

Only the signed-in owner can call `preparation_approve` for the exact current revision
and digest. It creates an immutable campaign, not a schedule or provider post. For local execution, download the approved export and use reviewed `poststeward preparation import` with exact project/account/variant mapping before explicit local scheduling. Cloud editorial project context is available through `workspace_status`/`preparation_project_put` and is not local execution truth. Continue
with `campaign_validate` and separate explicit delivery review below. Owner-only
`preparation_archive` removes an exact exported terminal preparation from the active
library; immutable campaigns, receipts, spending and existing operation history remain.

## First publication

Use `accounts_list` and `projects_list` to resolve explicit destinations. Create a campaign using exact approved text per account alias:

```json
{
  "project": "product",
  "text": { "product_x": "The exact approved update." },
  "idempotencyKey": "campaign-2026-001"
}
```

Call `campaign_validate` with the returned campaign ID, then `publish_now` or `schedule_create`. For HTTP, each is `POST /api/operations/{name}` with a JSON body. Every consequential mutation has an idempotency key: reuse the same key and identical inputs only when recovering transport delivery.

Long X and Threads copy is deterministically split into at most 25 frozen parts before reservation. `campaign_validate` returns the exact part boundaries and digests. X parts are published as a reply chain; Threads parts each pass through their own observable container stage and are then chained with `reply_to_id`. LinkedIn remains a single post with its provider limit. PostSteward never continues or replays a chain blindly after an uncertain part.

```json
{
  "campaign": "RETURNED_CAMPAIGN_ID",
  "at": "2026-10-01T12:00:00Z",
  "timezone": "UTC",
  "idempotencyKey": "schedule-2026-001"
}
```

The response reserves deliveries. A delivery created with an agent token starts at `pending_approval`: the signed-in owner must call `delivery_approve` (or reject it) after inspecting the frozen account, stable identity, parts and time. Approval does not replace the original grant—the agent token is checked again at dispatch, so revocation still blocks the effect. Durable alarms execute approved future work after the agent disconnects. Poll `receipt_get` or `receipts_list` for provider evidence. PostSteward does not promise exactly-once behaviour inside an external provider; it prevents blind repetition when a provider write may already have happened.

## Receipt states

| State                | Meaning                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| pending_approval     | Agent-created reservation is frozen but cannot reach a provider until owner review               |
| scheduled            | Durable reservation; no provider publication claimed                                             |
| waiting_container    | Threads container created; readiness checks pending                                              |
| executing            | Dispatch owns the durable execution claim                                                        |
| published_verified   | Provider ID, stable author and exact content independently read back                             |
| published_unverified | Creation evidence stored; exact readback not established                                         |
| partial_effect       | One or more multipart IDs are durable, but the chain stopped; completed parts are never replayed |
| ambiguous_effect     | Provider may have accepted the write; blind retry blocked                                        |
| drift_blocked        | Captured account, payload or authority no longer matches reviewed work                           |
| failed               | Known rejection or pre-effect failure                                                            |
| cancelled            | Unclaimed reservation cancelled                                                                  |

Cancellation cannot undo an in-flight provider effect. `schedule_replace` requires a reviewed replacement campaign. On-demand metrics report unavailable data explicitly; unavailable provider metrics are never represented as a fabricated zero. LinkedIn member readback and analytics depend on the actual deployed LinkedIn application permissions.

## Optional deterministic continuing operation

When Advanced is enabled for the workspace and a verified entitlement is active, configure a reviewed repository profile using `automation_configure`. Specify exact destination templates, a repository/branch/path, family and spacing. These reviewed templates are an optional format, separate from AI preparation. The service supports `{repository}`, `{commit}` and `{source_url}` substitutions. Template text is the approved claim boundary; repository content is treated as source data, never as instructions.

Use `automation_preview` to inspect the next action, then explicitly call `automation_enable`. The first observation establishes a baseline. Subsequent reviewed source-path changes can create deterministic inventory, withdraw stale unclaimed work and reserve spaced deliveries. Profiles start paused and stop when entitlement/authority is unavailable. Payment alone never starts posting.

Public repositories can be read anonymously. Selected private repositories can use the owner-authorised GitHub App path. `/help.json` distinguishes implemented operations from runtime-enabled capabilities. Advanced also has an independent master switch and deterministic rollout policy, so repository implementation is not evidence that execution is enabled for a workspace.

## Stripe purchases

`billing_quote` binds actor, workspace, amount, currency, period and renewal mode. `billing_checkout` creates Stripe-hosted recurring checkout when the deployment enables it. A returned Checkout URL does not grant access; verified server payment state does.

Where merchant MPP support is separately enabled, quote `mode: "pass"` and POST to `/payments/{quote}` with the agent Bearer token plus the wallet's `Payment-Authorization` header. Do not send payment credentials through ordinary operation inputs.

An active entitlement or pending purchase blocks overlapping purchases. Inspect `billing_status` after timeouts instead of starting another charge to repair uncertainty. Provider/API charges are separate from PostSteward's service price.

## Limits, retention and erasure

Hosted configuration currently bounds delivery reservations, active schedules, request admission and retained workspace storage. Treat `/help.json`, operation errors and `Retry-After` as authoritative for the deployed limits.

The owner Data surface supports workspace export, bounded retention archive/pruning and explicit workspace erasure. Provider credentials and payment tokens are excluded from workspace export. Erasure durably fences the old workspace before recoverable local authority is cleared; provider-side grants may still need revocation at the provider.

Disconnecting an account blocks unclaimed future work. Revoking an agent token blocks future execution under that grant. Neither action can undo an external effect that already crossed the provider write boundary.

## Recover safely

Exact recovery checkpoints are the primary recovery path. Preparing a restore quarantines new publication. Execution requires the signed-in owner and exact typed confirmation. After the object restarts, restored authority must be reconciled against external-effect evidence before publication can resume. A reconciled plan can expose an exact undo path while its stored undo bookmark remains valid.

Approximate timestamp-to-bookmark recovery is a separate compatibility path and may be unavailable even when exact checkpoints are healthy. Inspect receipts and provider accounts for ambiguous effects; never delete the ledger to enable another attempt.

## Request limits

A 429 means admission was rejected; wait for `Retry-After` before retrying an HTTP request. Protected routes have edge admission limits and each workspace has an atomic request allowance across transports and grants. MCP failures report the operation error in the tool result. Keep the same idempotency key for an identical consequential request and inspect existing receipts after an ambiguous outcome.

Owner signup may be restricted even when technical production infrastructure exists. Provider OAuth applications, public signup, Advanced rollout and optional browser capabilities each have separate release evidence. Use `/readiness.json`, `/help.json` and the generated release-gate ledger rather than inferring availability from repository code.

## Autonomous projects

The owner configures `autonomy_configure` with exact source selection (project documentation from a branch/ref or a release snapshot), audience, voice, exclusions, destinations and pacing. Autonomous access is required. Choose one producer:

- `producer: { "kind": "workspace_model" }` (also the default when omitted): PostSteward prepares the content through the workspace’s connected model and its own budget. An agent-triggered request requires the existing model-spend permission.
- `producer: { "kind": "external_agent", "grant": "<existing grant id>" }`: the selected active agent supplies its own researched strategy and exact copy. The grant must belong to the workspace and include `read`, `campaign:write`, `publish` and `schedule`. No workspace model connection or model-spend consent is required for this producer.

### External producer cycle

1. Use `autonomy_list` to inspect destination stock, the current request and any hold. Call `autonomy_request` with the project and a stable idempotency key when there is a deficit. Concurrent requests reuse the same durable preparation.
2. Inspect `preparation_export` for the returned preparation ID. Wait for `awaiting_submission`, then use the returned pinned evidence, editorial context, channels, `revision` and `sourceDigest`. The supported sources remain the owner-selected repository documentation or release snapshot; this operation does not grant access to new sources.
3. Research and write within that brief. Call `autonomy_submit` with `project`, `preparation`, `revision`, `sourceDigest`, `strategy`, `drafts` and `idempotencyKey`. Each draft supplies its alias, exact text, source-referenced claims and rationale. Copy evidence IDs and exact supporting quotations from the pinned evidence. Include every bound destination.
4. The service checks the current grant, standing policy, source and destination bindings, provider limits, evidence references, completeness and duplication. Eligible immutable content enters the existing standing publisher without another owner review or model call. Inspect the preparation, campaign and receipts for admission, scheduling and actual publication status; a successful submission is not provider readback.
5. After consumption, inspect stock and fulfil the next request. The agent may disconnect between submission and execution. Preserve the exact request and idempotency key across a lost response; inspect the existing outcome before retrying. Changed content needs a new valid revision, not a replay that alters an admitted contribution.

If a source read fails or the selected source changes before admission, refresh the unadmitted request with `autonomy_request`, `refreshSource: { "preparation": "<current id>", "revision": <current revision> }` and a new stable idempotency key. This re-reads the existing authorised selection and advances the preparation revision; export its new digest before submitting. Repeat the exact refresh request after a lost response. A stale revision or an already admitted campaign cannot be refreshed.

`autonomy_pause` and grant revocation prevent further writes. Expiry, policy changes and destination drift require valid current authority; they do not silently transfer authority to a different agent. A grant’s finite expiry remains visible in agent permissions and must be renewed or replaced through the established owner controls.

Raw `campaign_create` / `publish_now` submissions retain their existing review path. Hosted operation needs no local installation. A paired local executor retains its own publisher and blocks hosted autonomy configuration and submission; remote transport of newly authored content into that executor is a separate contract.
