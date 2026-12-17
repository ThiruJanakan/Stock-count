-- ============================================================================
-- LINA MANUFACTURING · SESSION STAFF ASSIGNMENT MIGRATION (SQLite)
-- Non-destructive: existing sessions default to assigned_all = 1 (visible to all Counters).
-- Note: dev-server.js also applies these columns automatically on startup.
-- ============================================================================
ALTER TABLE count_sessions ADD COLUMN assigned_all INTEGER NOT NULL DEFAULT 1;
ALTER TABLE count_sessions ADD COLUMN assigned_user_ids TEXT NOT NULL DEFAULT '[]';
