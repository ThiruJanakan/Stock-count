-- ============================================================================
-- LINA MANUFACTURING · MULTI-ASSIGNEE RECOUNT ALLOCATION MIGRATION (Supabase / PostgreSQL)
-- Non-destructive & idempotent: backfills existing assigned_to_user_id values.
-- ============================================================================
ALTER TABLE public.reconciliation_cases
  ADD COLUMN IF NOT EXISTS assigned_to_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE public.reconciliation_cases
SET assigned_to_user_ids = jsonb_build_array(assigned_to_user_id)
WHERE assigned_to_user_id IS NOT NULL
  AND btrim(assigned_to_user_id) <> ''
  AND (assigned_to_user_ids IS NULL OR assigned_to_user_ids = '[]'::jsonb);

CREATE INDEX IF NOT EXISTS idx_recon_cases_assigned_user_ids
  ON public.reconciliation_cases USING GIN (assigned_to_user_ids);
