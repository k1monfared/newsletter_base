-- subscribe-proxy D1 schema.
-- Apply with: npx wrangler d1 execute subscribe-audit --remote --file=./schema.sql
--
-- Re-running is safe: all DDL uses IF NOT EXISTS.
--
-- The schema supports both deployment modes of the worker:
--
--   1. "resend" mode (default). Only `subscribe_logs` is read/written.
--      Subscribers live in Resend audiences; nothing else here.
--
--   2. "d1" mode (new). `subscribe_logs` is still the audit trail.
--      `subscribers` is the private subscriber list.
--      `sends`       is a per-day dedup ledger: one row per (recipient,
--                    list, UTC day) so a subscriber never receives the
--                    same list's email twice in one day even if the
--                    pipeline retries.
--
-- Unused tables are harmless in either mode.

-- 1. Audit log: one row per subscribe/confirm/block/unsubscribe/broadcast attempt.
CREATE TABLE IF NOT EXISTS subscribe_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,                     -- ISO 8601 UTC
  event TEXT NOT NULL,                  -- 'subscribe_attempt' | 'confirm_attempt'
                                        -- | 'block_attempt' | 'unsubscribe_attempt'
                                        -- | 'broadcast_attempt'
  outcome TEXT NOT NULL,                -- see outcomes list in the worker source
  email TEXT,                           -- lowercased; null when rejected before parsing
  list TEXT,                            -- list name (e.g. 'en', 'fa', 'ca', 'us')
  ip TEXT,                              -- from CF-Connecting-IP
  country TEXT,                         -- from request.cf.country
  user_agent TEXT,
  referer TEXT,
  token_prefix TEXT                     -- first 8 hex chars of token, for correlation
);

CREATE INDEX IF NOT EXISTS idx_logs_ts      ON subscribe_logs(ts);
CREATE INDEX IF NOT EXISTS idx_logs_email   ON subscribe_logs(email);
CREATE INDEX IF NOT EXISTS idx_logs_ip      ON subscribe_logs(ip);
CREATE INDEX IF NOT EXISTS idx_logs_outcome ON subscribe_logs(outcome);

-- 2. D1-mode only: confirmed subscribers, never exposed via any worker endpoint.
--    Readable only via `wrangler d1 execute` (authenticated as the account owner).
--    Each row carries a unique unsub_token used in every broadcast email's
--    List-Unsubscribe header.
CREATE TABLE IF NOT EXISTS subscribers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT NOT NULL,
  list         TEXT NOT NULL,          -- which mailing list this row belongs to
  confirmed_at TEXT NOT NULL,          -- ISO 8601 UTC
  unsub_token  TEXT NOT NULL,          -- 64-char hex, unique per row
  UNIQUE(email, list)
);
CREATE INDEX IF NOT EXISTS idx_subs_list  ON subscribers(list);
CREATE INDEX IF NOT EXISTS idx_subs_token ON subscribers(unsub_token);

-- 3. D1-mode only: per-day send dedup. /broadcast does INSERT OR IGNORE here
--    before each recipient and only sends to rows where the insert created
--    a new row (i.e. SQLite changes() == 1). Guarantees "no more than one
--    email per subscriber per list per UTC day" regardless of retries.
CREATE TABLE IF NOT EXISTS sends (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL,
  list       TEXT NOT NULL,
  date_sent  TEXT NOT NULL,            -- 'YYYY-MM-DD' UTC
  UNIQUE(email, list, date_sent)
);
CREATE INDEX IF NOT EXISTS idx_sends_date ON sends(date_sent);
