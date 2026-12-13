-- Each allocation is a distinct, independently funded slice. No Worker route
-- issues allocations. The protected issuer owns proof, settlement and revocation.
CREATE TABLE provider_allocations (
  allocation TEXT PRIMARY KEY NOT NULL CHECK(length(trim(allocation)) BETWEEN 1 AND 128),
  payer_ref TEXT NOT NULL CHECK(length(trim(payer_ref)) BETWEEN 1 AND 128),
  consent_ref TEXT NOT NULL UNIQUE CHECK(length(trim(consent_ref)) BETWEEN 1 AND 128),
  workspace TEXT NOT NULL,
  principal_digest TEXT NOT NULL CHECK(length(principal_digest)=64),
  operation TEXT NOT NULL CHECK(operation IN ('x.identity','x.create','x.verify','x.metrics')),
  tariff TEXT NOT NULL,
  funded_usd_micros INTEGER NOT NULL CHECK(funded_usd_micros BETWEEN 1 AND 1000000000),
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > starts_at AND expires_at-starts_at <= 2678400000),
  revoked_at INTEGER
) STRICT;
CREATE INDEX provider_allocation_lookup ON provider_allocations(workspace,principal_digest,operation,tariff,expires_at) WHERE revoked_at IS NULL;
CREATE TABLE provider_reservations (
  attempt TEXT PRIMARY KEY NOT NULL,
  allocation TEXT NOT NULL REFERENCES provider_allocations(allocation),
  reserved_usd_micros INTEGER NOT NULL CHECK(reserved_usd_micros > 0),
  cumulative_usd_micros INTEGER NOT NULL CHECK(cumulative_usd_micros >= reserved_usd_micros),
  reserved_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX provider_reservation_total ON provider_reservations(allocation,cumulative_usd_micros);
