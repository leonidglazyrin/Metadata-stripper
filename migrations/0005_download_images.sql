-- Download rows can be 'images' (the pictures of a post, picked on the page)
-- as well as 'video' and 'audio'. SQLite can't change a CHECK constraint in
-- place, so the table is rebuilt with the same rows. Nothing references
-- download_history, so dropping the old copy is safe.
--
-- Apply with:
--   npx wrangler d1 execute sharona --remote --file migrations/0005_download_images.sql
-- Safe to run again.

CREATE TABLE IF NOT EXISTS download_history_next (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  platform   TEXT NOT NULL CHECK (platform IN ('youtube', 'x', 'instagram', 'tiktok')),
  url        TEXT NOT NULL,
  mode       TEXT NOT NULL CHECK (mode IN ('video', 'audio', 'images')),
  name       TEXT,
  job_id     TEXT,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'error')),
  message    TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT OR REPLACE INTO download_history_next (id, user_id, platform, url, mode, name, job_id, status, message, created_at, updated_at)
  SELECT id, user_id, platform, url, mode, name, job_id, status, message, created_at, updated_at FROM download_history;

DROP TABLE download_history;
ALTER TABLE download_history_next RENAME TO download_history;
CREATE INDEX IF NOT EXISTS download_history_user_idx ON download_history (user_id, platform, created_at);
