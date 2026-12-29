-- No backfill. Both records expire with their existing parent.
CREATE TABLE login_campaigns (
  state_hash TEXT PRIMARY KEY NOT NULL REFERENCES login_states(state_hash) ON DELETE CASCADE,
  campaign TEXT NOT NULL CHECK(campaign='ps_receipts_20261229')
) STRICT;
CREATE TABLE workspace_campaigns (
  workspace TEXT PRIMARY KEY NOT NULL REFERENCES principals(workspace) ON DELETE CASCADE,
  campaign TEXT NOT NULL CHECK(campaign='ps_receipts_20261229')
) STRICT;
