-- The parent is the stable, revocable authority. No bearer credential is stored.
CREATE TABLE chatgpt_oauth (
  grant_id TEXT PRIMARY KEY REFERENCES grants(token_hash) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  challenge TEXT NOT NULL,
  code_until INTEGER NOT NULL,
  access_hash TEXT UNIQUE,
  access_until INTEGER,
  refresh_hash TEXT UNIQUE
);
CREATE TABLE chatgpt_used_refresh (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES chatgpt_oauth(grant_id) ON DELETE CASCADE
);
CREATE INDEX chatgpt_refresh_family ON chatgpt_used_refresh(grant_id);
