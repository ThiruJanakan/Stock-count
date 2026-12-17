-- ============================================================================
-- LINA MANUFACTURING · RECONCILIATION RECOUNT NON-DESTRUCTIVE MIGRATION (SQLite)
-- Safe for existing local SQLite databases (preserves all existing counts).
-- Note: dev-server.js applies column/table migrations automatically on startup.
-- If running manually against an older DB where ALTER columns already exist,
-- run only the missing ALTER statements or let dev-server.js apply them safely.
-- ============================================================================

-- 1. Extend count_sessions for freeze, reconciliation lifecycle, tolerance, and exec export approval
ALTER TABLE count_sessions ADD COLUMN executive_report_approved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE count_sessions ADD COLUMN first_count_frozen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE count_sessions ADD COLUMN reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED';
ALTER TABLE count_sessions ADD COLUMN reconciliation_started_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE count_sessions ADD COLUMN reconciliation_started_by VARCHAR(64);
ALTER TABLE count_sessions ADD COLUMN reconciliation_completed_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE count_sessions ADD COLUMN reconciliation_completed_by VARCHAR(64);
ALTER TABLE count_sessions ADD COLUMN reconciliation_force_completed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE count_sessions ADD COLUMN reconciliation_force_reason TEXT DEFAULT '';
ALTER TABLE count_sessions ADD COLUMN reconciliation_tolerance NUMERIC(12, 4) NOT NULL DEFAULT 0;

-- 2. Extend stock_items for immutable first-count snapshots
ALTER TABLE stock_items ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stock_items ADD COLUMN last_counted_by VARCHAR(128) DEFAULT '';
ALTER TABLE stock_items ADD COLUMN last_counted_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE stock_items ADD COLUMN first_counted_qty NUMERIC(12, 2);
ALTER TABLE stock_items ADD COLUMN first_counted_by VARCHAR(128) DEFAULT '';
ALTER TABLE stock_items ADD COLUMN first_counted_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE stock_items ADD COLUMN first_count_frozen INTEGER NOT NULL DEFAULT 0;

-- 3. Create reconciliation_cases table
CREATE TABLE IF NOT EXISTS reconciliation_cases (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
    session_item_id VARCHAR(64) NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
    sku VARCHAR(128) NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    barcode VARCHAR(128) DEFAULT '',
    batch_no VARCHAR(128) DEFAULT '',
    zone_location VARCHAR(128) DEFAULT 'General',
    uom VARCHAR(32) NOT NULL DEFAULT 'PCS',
    expiry_date VARCHAR(32),
    book_qty_snapshot NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    first_count_qty_snapshot NUMERIC(12, 2),
    first_variance NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    first_counter_user_id VARCHAR(64),
    first_counter_name VARCHAR(128) DEFAULT '',
    first_count_date TIMESTAMP WITH TIME ZONE,
    case_type VARCHAR(32) NOT NULL CHECK (case_type IN ('SHORTAGE', 'SURPLUS', 'UNLISTED', 'UNCOUNTED')),
    status VARCHAR(32) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ASSIGNED', 'RECOUNTED', 'PENDING_APPROVAL', 'CLOSED')),
    assigned_to_user_id VARCHAR(64),
    assigned_to_name VARCHAR(128) DEFAULT '',
    assigned_by_user_id VARCHAR(64),
    assigned_by_name VARCHAR(128) DEFAULT '',
    assigned_at TIMESTAMP WITH TIME ZONE,
    same_counter_override INTEGER NOT NULL DEFAULT 0 CHECK (same_counter_override IN (0, 1)),
    same_counter_override_reason TEXT DEFAULT '',
    recount_qty NUMERIC(12, 2),
    recounted_by_user_id VARCHAR(64),
    recounted_by_name VARCHAR(128) DEFAULT '',
    recounted_at TIMESTAMP WITH TIME ZONE,
    final_count_qty NUMERIC(12, 2),
    final_counted_by_user_id VARCHAR(64),
    final_counted_by_name VARCHAR(128) DEFAULT '',
    final_counted_at TIMESTAMP WITH TIME ZONE,
    comparison_flag VARCHAR(64) DEFAULT '',
    suggested_fixed VARCHAR(16),
    suggested_reason VARCHAR(64) DEFAULT '',
    final_accepted_qty NUMERIC(12, 2),
    variance_fixed VARCHAR(16) CHECK (variance_fixed IS NULL OR variance_fixed IN ('YES', 'NO')),
    reason_code VARCHAR(64) DEFAULT '',
    remarks TEXT DEFAULT '',
    approved_by_user_id VARCHAR(64),
    approved_by_name VARCHAR(128) DEFAULT '',
    approved_at TIMESTAMP WITH TIME ZONE,
    closed_at TIMESTAMP WITH TIME ZONE,
    reopened_by_user_id VARCHAR(64),
    reopened_by_name VARCHAR(128) DEFAULT '',
    reopened_at TIMESTAMP WITH TIME ZONE,
    reopen_reason TEXT DEFAULT '',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (session_id, session_item_id)
);

-- 4. Create append-only count_entries table
CREATE TABLE IF NOT EXISTS count_entries (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
    session_item_id VARCHAR(64) NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
    reconciliation_case_id VARCHAR(64) REFERENCES reconciliation_cases(id) ON DELETE SET NULL,
    count_type VARCHAR(16) NOT NULL CHECK (count_type IN ('FIRST', 'RECOUNT', 'FINAL')),
    counted_qty NUMERIC(12, 2) NOT NULL CHECK (counted_qty >= 0),
    counted_by_user_id VARCHAR(64),
    counted_by_name VARCHAR(128) NOT NULL,
    counted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    device_platform VARCHAR(32) DEFAULT 'WEB',
    note TEXT DEFAULT '',
    idempotency_key VARCHAR(128) UNIQUE,
    is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
    void_reason TEXT DEFAULT '',
    voided_by_user_id VARCHAR(64),
    voided_by_name VARCHAR(128) DEFAULT '',
    voided_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 5. Indexes
CREATE INDEX IF NOT EXISTS idx_recon_cases_session ON reconciliation_cases(session_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_status ON reconciliation_cases(status);
CREATE INDEX IF NOT EXISTS idx_recon_cases_assigned ON reconciliation_cases(assigned_to_user_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_fixed ON reconciliation_cases(variance_fixed);
CREATE INDEX IF NOT EXISTS idx_recon_cases_zone ON reconciliation_cases(zone_location);
CREATE INDEX IF NOT EXISTS idx_count_entries_session ON count_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_item ON count_entries(session_item_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_case ON count_entries(reconciliation_case_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_idem ON count_entries(idempotency_key);
