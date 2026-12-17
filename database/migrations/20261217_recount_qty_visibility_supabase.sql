-- ============================================================================
-- LINA MANUFACTURING · RECOUNT QUANTITY VISIBILITY TOGGLE MIGRATION (Supabase / PostgreSQL)
-- Non-destructive & idempotent: preserves all existing sessions and reconciliation cases.
-- Existing sessions default to recount_show_qtys = false (strict blind recount).
-- ============================================================================
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS recount_show_qtys BOOLEAN NOT NULL DEFAULT false;
