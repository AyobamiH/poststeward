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
   floor of one, a duration of at most 168 hours, a maximum of two single posts
   per UTC day and a total of at most fourteen. The earlier expiry wins.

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

## Revocation

Use scripts/revoke-sponsored-autonomy.sql with the original workspace,
project, producer identifier and exact start time. Independently read back
the revocation timestamp and final counters. Check that workspace status no
longer reports sponsorship, the prior receipt remains readable and further
sponsored requests cannot reserve capacity. Expiry alone does not prove
explicit revocation. Never remove receipts to free slots.
