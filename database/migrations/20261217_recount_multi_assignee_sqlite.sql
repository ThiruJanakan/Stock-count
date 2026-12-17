-- ============================================================================
-- LINA MANUFACTURING · MULTI-ASSIGNEE RECOUNT ALLOCATION MIGRATION (SQLite)
-- Enables assigning more than one recounter to the same reconciliation case.
-- Existing rows preserve assigned_to_user_id inside assigned_to_user_ids JSON.
-- ============================================================================
ALTER TABLE reconciliation_cases ADD COLUMN assigned_to_user_ids TEXT NOT NULL DEFAULT '[]';
UPDATE reconciliation_cases
SET assigned_to_user_ids = json_array(assigned_to_user_id)
WHERE assigned_to_user_id IS NOT NULL
  AND TRIM(assigned_to_user_id) != ''
  AND (assigned_to_user_ids IS NULL OR assigned_to_user_ids = '[]');
