-- Only the issuance instant can change. The immutable asset determines all
-- release fields and the fixed lifetime. A new build has a different key.
CREATE TABLE IF NOT EXISTS release_freshness (
  asset_sha256 TEXT PRIMARY KEY NOT NULL CHECK(length(asset_sha256)=64),
  issued_ms INTEGER NOT NULL CHECK(typeof(issued_ms)='integer' AND issued_ms>0),
  previous_ms INTEGER NOT NULL CHECK(previous_ms<issued_ms),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK(confirmations>=0)
);
