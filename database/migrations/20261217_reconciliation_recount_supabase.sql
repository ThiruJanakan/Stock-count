-- ============================================================================
-- LINA MANUFACTURING · RECONCILIATION RECOUNT NON-DESTRUCTIVE MIGRATION (Supabase / PostgreSQL)
-- Idempotent & non-destructive: run in Supabase SQL Editor on existing databases.
-- Preserves all existing users, sessions, stock_items, count_logs, and audit_trails.
-- ============================================================================

-- 1. Extend public.count_sessions
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS executive_report_approved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS first_count_frozen BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_status TEXT NOT NULL DEFAULT 'NOT_STARTED';
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_started_at TIMESTAMPTZ;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_started_by TEXT;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_completed_at TIMESTAMPTZ;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_completed_by TEXT;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_force_completed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_force_reason TEXT DEFAULT '';
ALTER TABLE public.count_sessions ADD COLUMN IF NOT EXISTS reconciliation_tolerance NUMERIC(12, 4) NOT NULL DEFAULT 0;

-- 2. Extend public.stock_items
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS last_counted_by TEXT DEFAULT '';
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS last_counted_at TIMESTAMPTZ;
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS first_counted_qty NUMERIC(12, 2);
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS first_counted_by TEXT DEFAULT '';
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS first_counted_at TIMESTAMPTZ;
ALTER TABLE public.stock_items ADD COLUMN IF NOT EXISTS first_count_frozen BOOLEAN NOT NULL DEFAULT false;

-- 3. Create public.reconciliation_cases
CREATE TABLE IF NOT EXISTS public.reconciliation_cases (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES public.count_sessions(id) ON DELETE CASCADE,
    session_item_id TEXT NOT NULL REFERENCES public.stock_items(id) ON DELETE CASCADE,
    sku TEXT NOT NULL,
    item_name TEXT NOT NULL,
    barcode TEXT DEFAULT '',
    batch_no TEXT DEFAULT '',
    zone_location TEXT DEFAULT 'General',
    uom TEXT NOT NULL DEFAULT 'PCS',
    expiry_date VARCHAR(32),
    book_qty_snapshot NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    first_count_qty_snapshot NUMERIC(12, 2),
    first_variance NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    first_counter_user_id TEXT,
    first_counter_name TEXT DEFAULT '',
    first_count_date TIMESTAMPTZ,
    case_type TEXT NOT NULL CHECK (case_type IN ('SHORTAGE', 'SURPLUS', 'UNLISTED', 'UNCOUNTED')),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ASSIGNED', 'RECOUNTED', 'PENDING_APPROVAL', 'CLOSED')),
    assigned_to_user_id TEXT,
    assigned_to_name TEXT DEFAULT '',
    assigned_by_user_id TEXT,
    assigned_by_name TEXT DEFAULT '',
    assigned_at TIMESTAMPTZ,
    same_counter_override BOOLEAN NOT NULL DEFAULT false,
    same_counter_override_reason TEXT DEFAULT '',
    recount_qty NUMERIC(12, 2),
    recounted_by_user_id TEXT,
    recounted_by_name TEXT DEFAULT '',
    recounted_at TIMESTAMPTZ,
    final_count_qty NUMERIC(12, 2),
    final_counted_by_user_id TEXT,
    final_counted_by_name TEXT DEFAULT '',
    final_counted_at TIMESTAMPTZ,
    comparison_flag TEXT DEFAULT '',
    suggested_fixed TEXT,
    suggested_reason TEXT DEFAULT '',
    final_accepted_qty NUMERIC(12, 2),
    variance_fixed TEXT CHECK (variance_fixed IS NULL OR variance_fixed IN ('YES', 'NO')),
    reason_code TEXT DEFAULT '',
    remarks TEXT DEFAULT '',
    approved_by_user_id TEXT,
    approved_by_name TEXT DEFAULT '',
    approved_at TIMESTAMPTZ,
    closed_at TIMESTAMPTZ,
    reopened_by_user_id TEXT,
    reopened_by_name TEXT DEFAULT '',
    reopened_at TIMESTAMPTZ,
    reopen_reason TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (session_id, session_item_id)
);

-- 4. Create public.count_entries (Append-Only)
CREATE TABLE IF NOT EXISTS public.count_entries (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES public.count_sessions(id) ON DELETE CASCADE,
    session_item_id TEXT NOT NULL REFERENCES public.stock_items(id) ON DELETE CASCADE,
    reconciliation_case_id TEXT REFERENCES public.reconciliation_cases(id) ON DELETE SET NULL,
    count_type TEXT NOT NULL CHECK (count_type IN ('FIRST', 'RECOUNT', 'FINAL')),
    counted_qty NUMERIC(12, 2) NOT NULL CHECK (counted_qty >= 0),
    counted_by_user_id TEXT,
    counted_by_name TEXT NOT NULL,
    counted_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    device_platform TEXT DEFAULT 'WEB',
    note TEXT DEFAULT '',
    idempotency_key TEXT UNIQUE,
    is_voided BOOLEAN NOT NULL DEFAULT false,
    void_reason TEXT DEFAULT '',
    voided_by_user_id TEXT,
    voided_by_name TEXT DEFAULT '',
    voided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- 5. Indexes
CREATE INDEX IF NOT EXISTS idx_recon_cases_session ON public.reconciliation_cases(session_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_status ON public.reconciliation_cases(status);
CREATE INDEX IF NOT EXISTS idx_recon_cases_assigned ON public.reconciliation_cases(assigned_to_user_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_fixed ON public.reconciliation_cases(variance_fixed);
CREATE INDEX IF NOT EXISTS idx_recon_cases_zone ON public.reconciliation_cases(zone_location);
CREATE INDEX IF NOT EXISTS idx_count_entries_session ON public.count_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_item ON public.count_entries(session_item_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_case ON public.count_entries(reconciliation_case_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_idem ON public.count_entries(idempotency_key);

-- 6. Zero-Trust Row-Level Security & Least-Privilege Grants (API server uses service_role)
ALTER TABLE public.reconciliation_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.count_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Deny anon access to reconciliation_cases" ON public.reconciliation_cases;
CREATE POLICY "Deny anon access to reconciliation_cases" ON public.reconciliation_cases FOR ALL TO anon, authenticated USING (false);
DROP POLICY IF EXISTS "Allow service_role full reconciliation_cases" ON public.reconciliation_cases;
CREATE POLICY "Allow service_role full reconciliation_cases" ON public.reconciliation_cases FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Deny anon access to count_entries" ON public.count_entries;
CREATE POLICY "Deny anon access to count_entries" ON public.count_entries FOR ALL TO anon, authenticated USING (false);
DROP POLICY IF EXISTS "Allow service_role full count_entries" ON public.count_entries;
CREATE POLICY "Allow service_role full count_entries" ON public.count_entries FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.reconciliation_cases FROM anon, authenticated;
REVOKE ALL ON TABLE public.count_entries FROM anon, authenticated;
GRANT ALL ON TABLE public.reconciliation_cases TO service_role;
GRANT ALL ON TABLE public.count_entries TO service_role;
