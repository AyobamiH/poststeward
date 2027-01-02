# Time-limited external publishing

A sponsorship funds one existing Threads connection and one delegated producer.
It confers no paid subscription, workspace model use or owner rights. The
owner must still configure the project and standing authority. A workspace
cannot issue a sponsorship to itself.

## Before activation

1. Apply the reviewed migration through the separate D1 release process. Check
   both the migration ledger and the deployed revision in each environment.
2. Read the connection actor from the native autonomy list or workspace status.
   Match that actor to exactly one active redeemed grant in the intended
   workspace. Confirm the hosted executor, Threads identity, binding version,
   account alias, repository and approval. Never select a grant by timestamp.
3. Use the parameterised issue statement in scripts/issue-sponsored-autonomy.sql
   against the intended database. Bind the eight values in the documented order.
   Use the stable grant identifier, never an access or refresh token. Retain the
   returned start and end times privately. A missing result requires readback.
   A retry cannot replace or extend an existing row.
4. Configure one external producer through the owner interface. Use a stock
   floor of one by default, a duration of at most 168 hours, a maximum of two single posts
   per UTC day and a total of at most fourteen. The earlier expiry wins.

## Cover a missed producer day

For a fresh sponsorship only, the owner can choose a stock floor of three
with a 720-minute interval and a public repository snapshot pinned to a full
lowercase commit SHA. Keep both private and unreleased sources disabled.
This schedules up to three separate single posts ahead. They consume the
same daily and total limits. It does not let the producer change the policy.
Do not reconfigure an active run to change the queue or recover slots.

The owner must explicitly approve advance reservations. A daily delivery
cap applies to each scheduled UTC date. An instruction to stop all requests
once today's slots are full also prevents preparation for tomorrow. Honour
that instruction if present and report the coverage gap. Never carry old
permissions or producer grants into a fresh window.

After the first verification, fill each remaining deficit with a distinct,
checked submission. Check pending effects and the current receipt before
each request. Stop on a hold, uncertain effect or unverified earlier post.
Reconcile the scheduled receipt after each submission. A full queue allows
the hosted executor to continue while the producer misses a day. Coverage
depends on the actual times of the queued posts. A short queue, a source
failure or an unresolved delivery can still interrupt publication. The
dispatcher checks the selected source and authority again at execution.
An unverified predecessor blocks the next buffered post.

## Operation and evidence

An external agent must initiate each request on its own schedule. PostSteward
does not wake ChatGPT. A Durable Object alarm checks and reserves submitted
work, dispatches due deliveries, and verifies provider readback. Losing a reply
does not authorise a second publication. Reconcile the original operation and
receipt before retrying with the original key. Treat uncertain writes as used
capacity. Allow a Threads container to finish before requesting more stock.

Keep the agent run identifier, trigger time, source revision, preparation and
receipt identifiers, provider result, intervention and recovery outcome for
each cycle outside the agent transcript. Record missing cycles as gaps.
A sequence of simulated ticks cannot demonstrate unattended customer use.

## Recover a recorded Threads post

If the acknowledgement is lost, inspect the original operation and receipt
before taking further action. Wait for an active readback claim to finish.
For a terminal `published_unverified` receipt with a stored provider ID,
the same producer or owner can call `receipt_recheck` for that delivery.
A recheck reads the recorded post. It never submits a second publication.

Use one idempotency key per recovery attempt. Reuse it if the response is
lost. A later attempt needs a fresh key and at least sixty seconds between
attempts. Stop after eight attempts or when capacity, identity or authority
changes. The sponsor covers only its own single-post deliveries on the
recorded route. Requests and provider reads consume their respective limits.
Inspect `receipt_get` for the outcome. If no provider ID exists or the write
is ambiguous, preserve the original evidence and stop for reconciliation.
Only `published_verified` permits replenishment in the controlled trial.

## Revocation

Use scripts/revoke-sponsored-autonomy.sql with the original workspace,
project, producer identifier and exact start time. Independently read back
the revocation timestamp and final counters. Check that workspace status no
longer reports sponsorship, the prior receipt remains readable and further
sponsored requests cannot reserve capacity. Expiry alone does not prove
explicit revocation. Never remove receipts to free slots.
