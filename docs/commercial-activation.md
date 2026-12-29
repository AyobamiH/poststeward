# Paid activation evidence

Run the read-only query in scripts/commercial-activation.sql against the
selected IDENTITY database after 0032. Record environment, observation time
and deployed revision alongside the aggregate. Keep staging and production
separate. Sandbox subscriptions are exercises only.

    npx wrangler d1 execute IDENTITY --remote --config "$CONFIG" --command "$(cat scripts/commercial-activation.sql)"

Each column counts distinct workspaces per plan over retained history.
Renewals do not add activations. A switch can qualify on both plans.
Columns overlap when different deliveries have different outcomes.
The denominator requires a non-revoked service period with one unblocked
charge. Refunds, payment blocks and deletion can reduce these counts.

The first successful intent stores the current invoice, release and a private
commitment over the exact delivery binding, actor, grant, authority and scopes.
The grant must match at dispatch. Rotation or revocation after dispatch cannot
rewrite this snapshot. A retry cannot replace it. Agent includes an approved
agent request. Standing producer is the subset with an external preparation
actor under standing authority. Neither metric proves uninterrupted autonomy.

Count only a provider-confirmed post with a matching first readback, published
inside that exact paid period. A readback after period end can qualify.
Unconfirmed creations and failed reads are reported separately. Owner writes,
sponsored activity and missing proof cannot qualify. Older verified effects
with only a temporal association are unknown. Effects without a publication
time cannot be assigned to a period. Never backfill from current grants.

Public admission is a cohort, not evidence of independent buyer identity.
Exclude known internal exercises before making acquisition claims. No rows or
zero qualifying workspaces cannot establish an absence of usage. No public
receipt or analytics export needs customer identifiers or grant material.

Roll back the Worker through the existing release controls if needed.
Leave the additive nullable columns intact. Older writers omit these fields.

## Founder LinkedIn campaign (0032)

The published link has source linkedin, medium organic_social and campaign
ps_receipts_20261229. The website passes only the label to /app and
/auth/login. The login state owns the temporary label. Only a successful
new public registration can inherit it. Expiry, replay, restricted access,
existing accounts and erasure cannot establish a new attribution.

In the same aggregate report, campaign_signups_all_plans repeats the total
on both rows. Never add those values together. campaign_paid counts distinct
tagged workspaces per eligible plan. campaign_first_verified counts each
workspace on the plan of its earliest eligible provider confirmation across
both plans, including confirmed owner deliveries. campaign_agent_verified
counts verified agent delivery separately per plan. A later refund, block or
erasure can change cohort membership. Query after 0032 only.

The tag identifies a link cohort. A copied link can be shared outside
LinkedIn. The untagged preview card, earlier visits, OAuth abandonment and
indirect visits are unattributed. Never infer a specific person or sale from
timing, impressions or another workspace's receipt. The application stores
no click identifier. Intent, acceptance and readback timestamps for new
publications use the database clock that checks the service period.
