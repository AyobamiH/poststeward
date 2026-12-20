-- Operator-issued, single-project capacity. A grant never constitutes payment.
CREATE TABLE sponsored_autonomy (
  workspace TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  producer TEXT NOT NULL REFERENCES grants(token_hash) ON DELETE CASCADE,
  account TEXT NOT NULL,
  identity TEXT NOT NULL,
  binding INTEGER NOT NULL CHECK(binding>0),
  repository TEXT NOT NULL,
  starts INTEGER NOT NULL,
  ends INTEGER NOT NULL CHECK(ends>starts AND ends-starts<=604800000),
  revoked INTEGER,
  requests INTEGER NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND 200),
  source INTEGER NOT NULL DEFAULT 0 CHECK(source BETWEEN 0 AND 200),
  provider INTEGER NOT NULL DEFAULT 0 CHECK(provider BETWEEN 0 AND 500),
  deliveries INTEGER NOT NULL DEFAULT 0 CHECK(deliveries BETWEEN 0 AND 14),
  last_day INTEGER NOT NULL DEFAULT -1,
  day_used INTEGER NOT NULL DEFAULT 0 CHECK(day_used BETWEEN 0 AND 2)
) STRICT;
