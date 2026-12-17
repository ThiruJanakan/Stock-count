-- ============================================================================
-- LINA MANUFACTURING · SESSION STAFF ASSIGNMENT MIGRATION (Supabase / PostgreSQL)
-- Non-destructive & idempotent: preserves all existing sessions and counts.
-- Existing sessions default to assigned_all = true (all Counters can access).
-- ============================================================================
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS assigned_all BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS assigned_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_count_sessions_assigned_user_ids
  ON public.count_sessions USING GIN (assigned_user_ids);
