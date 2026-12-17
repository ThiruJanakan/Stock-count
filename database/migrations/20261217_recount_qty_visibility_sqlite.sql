-- ============================================================================
-- LINA MANUFACTURING · RECOUNT QUANTITY VISIBILITY TOGGLE MIGRATION (SQLite)
-- Non-destructive: existing sessions default to recount_show_qtys = 0 (strict blind recount).
-- Note: dev-server.js also applies this column automatically on startup.
-- ============================================================================
ALTER TABLE count_sessions ADD COLUMN recount_show_qtys INTEGER NOT NULL DEFAULT 0;
