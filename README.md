# PostSteward

PostSteward lets people and AI agents publish to connected social accounts, schedule posts and inspect delivery receipts. Use the Cloudflare-hosted service or pair an installable local runtime derived from Post-Once.

Professional costs £12 per month. Autonomous costs £29 per month and lets an owner delegate recurring publishing to a named agent within a project policy. The [agent guide](public/docs/agent-guide.md#external-producer-cycle) explains how to supply exact copy, recover requests and check publication.

Check the deployed service’s `/readiness.json` and workspace status for current signup, billing, provider and automation availability. Staging and production have separate controls.

Staging is live at [poststeward-staging.woeinvests.workers.dev](https://poststeward-staging.woeinvests.workers.dev). The current authoritative generated ledger is [current release gates](docs/current-readiness.md). The dated [live external gates](docs/live-external-gates-2026-09-13.md) and other historical receipts remain useful evidence, but must not be used to repeat already accepted external effects.

## ChatGPT connection

Add the production MCP URL `https://app.poststeward.com/mcp` in a supported ChatGPT web workspace using OAuth and CIMD. See [connection and consent](public/chatgpt-setup.html). Each supported ChatGPT client is pinned to its own exact callback. The sample workspace offers seven read operations. If consent is interrupted, inspect existing grants in PostSteward before starting a fresh connection in ChatGPT. Existing bearer clients keep their own transport.

The connection offers a limited hosted producer toolset. Check `workspace_status` for grant identity, expiry, executor and plan. Select the matching external producer under the project policy. A connection alone grants no standing authority. PostSteward schedules admitted work independently. The client must run again to research and supply new material. Host confirmations can still apply.

Verify the full migration ledger before deployment. OAuth uses migration 0029 and [restricted sponsorship](docs/sponsored-autonomy.md) uses 0030. Both are separately applied additive migrations. Neither migration issues a grant. Parent grant expiry, revocation and workspace deletion govern the OAuth records. Replayed refresh tokens revoke the family.

## What runs

- TypeScript Cloudflare Worker, D1 identity and one SQLite-backed Durable Object per workspace.
- Google OIDC code/PKCE owner sign-in, browser sessions, CSRF and revocable scoped agent tokens. Admin authority cannot be delegated through the grant endpoint.
- X, Threads and LinkedIn provider adapters with stable identity checks. Threads uses long-lived token refresh handling. LinkedIn supports member identities plus explicitly reviewed organization/page actors; controlled readback is capability-gated.
- One generated operation catalogue shared by HTTP, remote MCP and native browser WebMCP. Owner acceptance, provider OAuth, private-source, recovery and lifecycle APIs remain owner-browser controls rather than delegated agent tools.
- Owner-controlled `/pilot`: fresh provider identity, expiring immutable review, explicit approval, thirty-second cancellation boundary, session/account/release fencing and bounded independent readback.
- Fingerprint dedupe, operation idempotency, stale-claim recovery and ambiguous-effect preservation. A lost or uncertain write is inspected, never blindly retried with a fresh key.
- Private GitHub source-path monitoring with owner-authorised selected-repository access, read-only Contents/Metadata authority, encrypted rotating user credentials and per-read revalidation. Its real staging grant/read/revoke path is accepted; do not reconnect merely to repeat evidence.
- Owner-only PITR coordination, quarantine, reconciliation and undo fencing. The current hosted blocker is Cloudflare target-bookmark resolution, not missing PostSteward recovery state-machine code.
- Advanced source monitoring, deterministic reviewed templates, first-observation baselines, stale-work withdrawal, bounded replenishment/spacing and independently scheduled metrics.
- Owner Advanced inventory view at `/advanced-inventory.html`. The reviewed profile `family` is the category identity; the view groups categories, source snapshots, reserved automatic deliveries and metric evidence without a second drifting category store.
- Stripe recurring Checkout, Portal and signed-webhook reconciliation plus a separately disabled MPP foundation. The staging sandbox lifecycle is accepted; that does not by itself enable paid production automation.
- Protected mixed-root credential reads and bounded rewrap/cutover support. The active staging writer is `next`; the legacy root is deliberately retained for recovery and must not be retired merely for another receipt.

## Professional and Autonomous

Professional is £12 per month and Autonomous is £29 per month. The free preview uses sample data; live destinations and publishing require a paid workspace. Provider access and customer-funded model generation have separate permissions and allowances. See [commercial controls](docs/commercial-controls.md).

Both plans support scoped agent access, verified account routing, immutable campaigns, explicit publishing and scheduling, cancellation, durable receipts, export and available on-demand metrics. Direct agent-created deliveries use the owner-review route. Autonomous additionally supports standing-authority production, replenishment, paced allocation and the supported scheduled observation paths.

Signup and Autonomous rollout are environment-specific. Inspect `/readiness.json` and the authenticated workspace status for current availability, entitlement, executor and provider permissions. The internal `advanced` tier names Autonomous; it is separate from funding and standing publishing authority. MPP remains optional.

## Autonomous publishing

Hosted PostSteward can run without installing the local runtime. Connect destinations,
then choose a producer under **Run this project autonomously**: a bounded workspace
model or an existing delegated external agent. Set sources, audience, voice,
exclusions and cadence once. The selected external agent needs read, campaign-write,
publish and schedule scopes; its content does not require a workspace model key.

Agents inspect stock with `autonomy_list` and request an actual deficit with
`autonomy_request`. For an external producer, `preparation_export` returns the pinned
evidence, context, destination bindings, request revision and source digest. The
agent supplies its own strategy, exact channel text and evidence references through
`autonomy_submit`. Server checks bind the immutable contribution to current standing
authority before the existing publisher schedules it. The agent can disconnect,
inspect receipts later and fulfil subsequent stock requests without per-copy owner
review. Revoking the grant or pausing the policy fences further writes.

Autonomous access is required. The workspace-model producer retains its independent
model connection and spending controls. Ordinary direct, unadmitted agent submissions
retain their existing review route. See the [agent guide](public/docs/agent-guide.md)
for the external submission and retry contract.

Both hosted delivery and the local runtime remain supported. The local runtime
adopts Post-Once's bounded rolling supply recovery and post-consumption refill
signal while retaining cloud lease and single-executor fences. See
[the implementation contract](docs/POST_ONCE_AUTONOMY_ALIGNMENT_2026-10-03.md).

## Agent contract

Supported ChatGPT clients use [OAuth with PKCE and CIMD](#chatgpt-connection). Each client must use its registered callback and obtain owner consent. Discovery alone grants no access. Other remote agents use scoped, expiring bearer tokens that the owner can revoke. HTTP and remote MCP share the same workspace authority checks. Each client sees only the operations available to it.

PostSteward also installs a real local publishing runtime rather than a thin API
wrapper. The runtime is the A–K-proven Post-Once-derived engine adopted into this
repository: local projects/campaigns, portfolio/replenishment, schedules, receipts,
Setup & Recovery, activation/deactivation, upgrade/rollback and deterministic JSON
interfaces all remain local capabilities.

```sh
curl -fsSL --proto '=https' --tlsv1.2 https://poststeward.com/install.sh | bash
poststeward onboard
poststeward doctor
```

The cloud and local runtime have deliberately separate authority. PostSteward Cloud
owns owner identity, X/Threads/LinkedIn OAuth secrets, machine pairing, executor
generation/lease, remote MCP and the final provider relay. The active local runtime
owns local scheduling/planning and sends exact generation-fenced effects through that
relay. The existing D1 effect ledger remains the one external-write fence, so hosted
and local schedulers cannot both publish the same authority generation.

See [final architecture](docs/ARCHITECTURE.md), [implementation plan](docs/IMPLEMENTATION_PLAN.md)
and [install](public/docs/install.md).

Generated operation documentation comes from `src/operations/catalog.ts`:

- [Agent guide](public/docs/agent-guide.md)
- [Operation reference](docs/operations.md)
- `/help.json`
- `/openapi.json`
- remote `/mcp`

## Develop and verify

Use Node 24. Dependencies and the Workers runtime are pinned in `package-lock.json`.

```sh
npm ci
npm run verify
```

`verify` checks TypeScript, generated documentation, deployment bundling and unit/integration scenarios. Runtime tests use actual Workers/D1/SQLite/Assets execution under Miniflare while Google, GitHub, Stripe and social-provider responses are simulated. Fixtures prove code paths, not real external acceptance.

Automatic CI/deploy is deliberately non-destructive. It must not sign in, publish, grant/revoke owner authority, execute PITR, erase a customer workspace, rotate a protected root secret or settle a payment.

## Hosted acceptance helpers

Read-only staging readiness:

```sh
POSTSTEWARD_ORIGIN=https://poststeward-staging.woeinvests.workers.dev \
  node scripts/hosted-acceptance.mjs readiness
```

The historical Inspect-only HTTP/remote-MCP grant/revoke proof is already accepted. Do not issue another token merely to repeat it. Production-side read-only helpers cover capacity observations, hosted cross-tenant isolation, Cloudflare DNS/TLS/WAF/rate evidence and GitHub main-ruleset state; see [production readiness acceptance](docs/production-readiness-acceptance.md).

## Repository and deployment

[AyobamiH/poststeward](https://github.com/AyobamiH/poststeward) is the standalone product repository with its own deployment lifecycle and public installer. The owner's historical Post-Once runtime remains separate; its proven safety ideas may be deliberately reused, but hosted PostSteward keeps one authoritative provider-effect ledger.

See [deployment](docs/deployment.md), [private GitHub source authority](docs/private-github-sources.md), [provenance](docs/provenance.md), [operating runbook](docs/operations-runbook.md), [security model](docs/security.md), the [provider connection audit](docs/provider-connection-audit-2026-09-19.md) and the generated [current release gates](docs/current-readiness.md).

## Release and acceptance boundaries

1. Check the signed source, deployment workflow and live readiness for each environment. The production request stages the exact revision first. Public signup and both GBP offers are configured in production. Restricted staging uses separate credentials and sandbox payments. Verify actual workspace entitlement and provider funding before a live action.
2. Preserve prior receipts. Do not repeat sign-in, publication, subscription, source, recovery or revocation effects solely to refresh evidence. Distinguish a provider acknowledgement from verified content, author and destination.
3. Confirm Professional review and scheduling separately from Autonomous replenishment, automatic execution, metrics, pause and recovery. Test unattended supply with a real external producer and independent trigger evidence. A running alarm only demonstrates scheduling of supplied work.
4. Keep LinkedIn member publishing, restricted readback and organisation approval separate. An unavailable Page capability does not prevent authorised member publishing. X usage requires customer funding. MPP remains disabled.
5. Follow [customer acceptance #197](https://github.com/AyobamiH/poststeward/issues/197) for actual customer onboarding, installation, rollback, operational evidence and unresolved support obligations. Check both public release channels and the agent catalogue after each deployment.
