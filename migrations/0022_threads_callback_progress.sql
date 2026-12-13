-- Persist one cursor and one confirmation per authenticated provider event.
CREATE TABLE threads_callback_progress (
 request_id TEXT PRIMARY KEY,
 confirmation_code TEXT NOT NULL UNIQUE,
 requested_at INTEGER NOT NULL,
 cursor TEXT NOT NULL DEFAULT '',
 pending_workspace TEXT,
 matched INTEGER NOT NULL DEFAULT 0 CHECK(matched >= 0),
 completed_at INTEGER
);
