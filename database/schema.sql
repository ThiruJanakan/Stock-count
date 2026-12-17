-- ============================================================================
-- LINA MANUFACTURING · ENTERPRISE STOCK VERIFICATION CLOUD
-- PRODUCTION RELATIONAL DATABASE SCHEMA (PostgreSQL / SQLite Compatible)
-- ============================================================================

-- 1. USERS & ACCESS CONTROL TABLE
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    username VARCHAR(64) UNIQUE NOT NULL,
    full_name VARCHAR(128) NOT NULL,
    role VARCHAR(32) NOT NULL CHECK (role IN ('ADMIN', 'EXECUTIVE', 'SUPERVISOR', 'MANAGER', 'COUNTER')),
    password_salt VARCHAR(64) NOT NULL,
    password_hash VARCHAR(128) NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 2. STOCK COUNT SESSIONS TABLE
CREATE TABLE IF NOT EXISTS count_sessions (
    id VARCHAR(64) PRIMARY KEY,
    session_code VARCHAR(64) UNIQUE NOT NULL,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    count_type VARCHAR(32) NOT NULL DEFAULT 'BLIND_COUNT' CHECK (count_type IN ('BLIND_COUNT', 'SUPERVISED_COUNT', 'DOUBLE_BLIND')),
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED', 'LOCKED')),
    total_items INTEGER NOT NULL DEFAULT 0,
    counted_items INTEGER NOT NULL DEFAULT 0,
    progress_percent INTEGER NOT NULL DEFAULT 0,
    executive_report_approved INTEGER NOT NULL DEFAULT 0 CHECK (executive_report_approved IN (0, 1)),
    first_count_frozen INTEGER NOT NULL DEFAULT 0 CHECK (first_count_frozen IN (0, 1)),
    reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED' CHECK (reconciliation_status IN ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED')),
    reconciliation_started_at TIMESTAMP WITH TIME ZONE,
    reconciliation_started_by VARCHAR(64),
    reconciliation_completed_at TIMESTAMP WITH TIME ZONE,
    reconciliation_completed_by VARCHAR(64),
    reconciliation_force_completed INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_force_completed IN (0, 1)),
    reconciliation_force_reason TEXT DEFAULT '',
    reconciliation_tolerance NUMERIC(12, 4) NOT NULL DEFAULT 0,
    assigned_all INTEGER NOT NULL DEFAULT 1 CHECK (assigned_all IN (0, 1)),
    assigned_user_ids TEXT NOT NULL DEFAULT '[]',
    recount_show_qtys INTEGER NOT NULL DEFAULT 0 CHECK (recount_show_qtys IN (0, 1)),
    created_by VARCHAR(64) REFERENCES users(id),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMP WITH TIME ZONE
);

-- 3. MASTER INVENTORY ITEMS TABLE
CREATE TABLE IF NOT EXISTS stock_items (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
    sku VARCHAR(128) NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    barcode VARCHAR(128),
    batch_no VARCHAR(128),
    expiry_date VARCHAR(32),
    zone_location VARCHAR(128),
    system_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (system_qty >= 0),
    total_counted_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (total_counted_qty >= 0),
    variance_qty NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    uom VARCHAR(32) NOT NULL DEFAULT 'PCS',
    is_unlisted INTEGER NOT NULL DEFAULT 0 CHECK (is_unlisted IN (0, 1)),
    is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0, 1)),
    last_counted_by VARCHAR(128) DEFAULT '',
    last_counted_at TIMESTAMP WITH TIME ZONE,
    first_counted_qty NUMERIC(12, 2),
    first_counted_by VARCHAR(128) DEFAULT '',
    first_counted_at TIMESTAMP WITH TIME ZONE,
    first_count_frozen INTEGER NOT NULL DEFAULT 0 CHECK (first_count_frozen IN (0, 1)),
    remarks TEXT DEFAULT '',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 4. PHYSICAL COUNT TRANSACTION LOGS (Append-Only)
CREATE TABLE IF NOT EXISTS count_logs (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
    item_id VARCHAR(64) REFERENCES stock_items(id),
    sku VARCHAR(128) NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    batch_no VARCHAR(128),
    location VARCHAR(128),
    qty_counted NUMERIC(12, 2) NOT NULL CHECK (qty_counted >= 0),
    counted_by VARCHAR(64) NOT NULL,
    remarks TEXT DEFAULT '',
    timestamp TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 5. RECONCILIATION VARIANCE CASES TABLE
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
    assigned_to_user_ids TEXT NOT NULL DEFAULT '[]',
    assigned_to_name VARCHAR(255) DEFAULT '',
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

-- 6. APPEND-ONLY COUNT ENTRIES (FIRST | RECOUNT | FINAL)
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

-- 7. CRYPTOGRAPHIC TAMPER-EVIDENT AUDIT LEDGER (Immutable Chain)
CREATE TABLE IF NOT EXISTS audit_trails (
    id VARCHAR(64) PRIMARY KEY,
    timestamp TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    user_id VARCHAR(64) NOT NULL,
    username VARCHAR(64) NOT NULL,
    role VARCHAR(32) NOT NULL,
    action VARCHAR(64) NOT NULL,
    category VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
    details TEXT NOT NULL,
    target VARCHAR(128),
    prev_hash VARCHAR(64) NOT NULL,
    event_hash VARCHAR(64) NOT NULL
);

-- ============================================================================
-- HIGH-PERFORMANCE QUERY INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_stock_items_session ON stock_items(session_id);
CREATE INDEX IF NOT EXISTS idx_stock_items_sku ON stock_items(sku);
CREATE INDEX IF NOT EXISTS idx_stock_items_barcode ON stock_items(barcode);
CREATE INDEX IF NOT EXISTS idx_stock_items_batch ON stock_items(batch_no);
CREATE INDEX IF NOT EXISTS idx_stock_items_expiry ON stock_items(expiry_date);
CREATE INDEX IF NOT EXISTS idx_count_logs_session ON count_logs(session_id);
CREATE INDEX IF NOT EXISTS idx_count_logs_timestamp ON count_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_recon_cases_session ON reconciliation_cases(session_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_status ON reconciliation_cases(status);
CREATE INDEX IF NOT EXISTS idx_recon_cases_assigned ON reconciliation_cases(assigned_to_user_id);
CREATE INDEX IF NOT EXISTS idx_recon_cases_fixed ON reconciliation_cases(variance_fixed);
CREATE INDEX IF NOT EXISTS idx_recon_cases_zone ON reconciliation_cases(zone_location);
CREATE INDEX IF NOT EXISTS idx_count_entries_session ON count_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_item ON count_entries(session_item_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_case ON count_entries(reconciliation_case_id);
CREATE INDEX IF NOT EXISTS idx_count_entries_idem ON count_entries(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_audit_trails_timestamp ON audit_trails(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_trails_event_hash ON audit_trails(event_hash);
