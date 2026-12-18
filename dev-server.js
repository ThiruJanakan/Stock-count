/**
 * Lina Manufacturing · Enterprise Stock Verification Cloud
 * Production Authoritative Backend Server with Supabase Cloud & SQLite Hybrid Storage
 * 
 * Hardened Enterprise Security Controls:
 * - PBKDF2-HMAC-SHA256 Cryptographic Authentication & Zero-Plaintext Backdoor Policy
 * - Multi-Tier Rate Limiting (Login Lockout, API Throttling, Account Spam, AI Generation & Anti-Scraping)
 * - Insecure Direct Object Reference (IDOR) Ownership & Privilege Verification
 * - Server-Side Blind Count Enforcement & Anti-Credential Leakage Filter
 * - Anti-Bot & Automated Scraper Detection Firewall
 * - Cryptographically Chained Tamper-Evident Audit Ledger
 * - HTTPS Enforcement & Strict Security Headers (HSTS, CSP, Frame-Options)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
  validatePasswordStrength,
  generateSecureSalt,
  sanitizeUser,
  signSessionToken,
  verifySessionToken,
  revokeSessionToken,
  getAuthenticatedUser,
  parseCookies,
  checkLoginRateLimit,
  recordLoginFailure,
  recordLoginSuccess,
  generalApiLimiter,
  accountCreationLimiter,
  aiGenerationLimiter,
  dataScrapingLimiter,
  isMaliciousBotOrScraper,
  checkSqlInjection,
  checkScriptInjection,
  checkMaliciousInput,
  sanitizeString,
  sanitizeHtml,
  sanitizeFormulaInjection,
  validatePositiveNumber,
  validateEnum,
  validateIdentifier,
  validateFileUpload,
  validateAndSanitizeInput,
  hasPrototypePollution,
  deepScanPayload,
  verifySessionOwnership,
  verifySessionVisibilityPermission,
  verifyUserManagementAccess,
  verifyCountSubmission,
  verifyItemMutationPermission,
  verifyReconciliationPermission,
  parseAssignedUserIds,
  isCounterAssignedToSession,
  validateSessionStaffAssignmentPayload,
  logSecurityEvent,
  getSecurityHeaders,
  buildItemRemarkAuditRow,
  extractRemarksMapFromAuditRows
} = require('./lib/security');
const {
  isSessionFirstCountFrozen,
  isStrictBlindMode,
  sanitizeReconciliationCaseForRole,
  sanitizeCountEntryForRole,
  buildMyRecountTasksForUser,
  resolveItemFirstCountInfo,
  canUserSeeReconciliationNumbers
} = require('./lib/reconciliation');
const {
  createReconciliationStore,
  handleReconciliationRequest,
  normalizeSessionRow,
  normalizeCaseRow,
  normalizeEntryRow,
  isSupabaseMissingSchema
} = require('./lib/reconciliation_service');

// Load environment variables from .env file
const ROOT = process.cwd();
const ENV_FILE = path.join(ROOT, '.env');
if (fs.existsSync(ENV_FILE)) {
  const envContent = fs.readFileSync(ENV_FILE, 'utf-8');
  envContent.split(/\r?\n/).forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const idx = trimmed.indexOf('=');
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  });
}

let DatabaseSync;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch (e) {
  DatabaseSync = null;
}

const PORT = process.env.PORT || 5173;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(ROOT, 'data');
const DB_SQLITE_FILE = process.env.DATABASE_FILE
  ? path.resolve(process.env.DATABASE_FILE)
  : path.join(DATA_DIR, 'stock_count.db');

const SKIP_SUPABASE = process.env.SKIP_SUPABASE === 'true';
const SUPABASE_URL = SKIP_SUPABASE ? '' : (process.env.SUPABASE_URL || '');
const SUPABASE_SECRET_KEY = SKIP_SUPABASE ? '' : (process.env.SUPABASE_SECRET_KEY || '');

// In-Memory Soft Hold Registry for Concurrent Item Counting (auto-expires in 90 seconds)
const activeItemHolds = new Map();

function cleanExpiredHolds() {
  const now = Date.now();
  for (const [itemId, hold] of activeItemHolds.entries()) {
    if (hold.expiresAt <= now) {
      activeItemHolds.delete(itemId);
    }
  }
}
const SUPABASE_PUBLISHABLE_KEY = SKIP_SUPABASE ? '' : (process.env.SUPABASE_PUBLISHABLE_KEY || '');

// Parse hostname from SUPABASE_URL
let SUPABASE_HOST = '';
try {
  if (SUPABASE_URL) SUPABASE_HOST = new URL(SUPABASE_URL).hostname;
} catch (_) { }

try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const dbDir = path.dirname(DB_SQLITE_FILE);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
} catch (_) { }

// ============================================================================
// 1. SUPABASE REST API CLIENT HELPER
// ============================================================================
function supabaseRequest(endpointPath, method = 'GET', data = null, extraHeaders = {}) {
  if (!SUPABASE_HOST || !SUPABASE_SECRET_KEY) return Promise.resolve(null);

  return new Promise((resolve) => {
    const reqOptions = {
      hostname: SUPABASE_HOST,
      path: '/rest/v1/' + endpointPath,
      method: method,
      headers: {
        'apikey': SUPABASE_SECRET_KEY,
        'Authorization': `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': method === 'POST' || method === 'PATCH' ? 'return=representation' : '',
        ...extraHeaders
      }
    };

    const req = https.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body || 'null');
          resolve({ status: res.statusCode, data: parsed });
        } catch (_) {
          resolve({ status: res.statusCode, data: body });
        }
      });
    });

    req.on('error', (err) => {
      logSecurityEvent('SUPABASE_CLOUD_WARNING', err.message, null, { endpoint: endpointPath });
      resolve(null);
    });

    if (data) {
      req.write(JSON.stringify(data));
    }
    req.end();
  });
}

async function supabaseRequestAll(endpointPath, { pageSize = 1000, maxRows = 50000 } = {}) {
  if (!SUPABASE_HOST || !SUPABASE_SECRET_KEY) return null;
  const rows = [];
  let offset = 0;

  while (offset < maxRows) {
    const end = Math.min(offset + pageSize - 1, maxRows - 1);
    const res = await supabaseRequest(endpointPath, 'GET', null, {
      'Range': `${offset}-${end}`
    });
    if (!res) return null;
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      return res;
    }
    rows.push(...res.data);
    if (res.data.length < (end - offset + 1)) break;
    offset += res.data.length;
  }

  return { status: 200, data: rows };
}

// ============================================================================
// 2. LOCAL SQLITE RELATIONAL DATABASE
// ============================================================================
let sqliteDb = null;

function initSqliteDatabase() {
  if (!DatabaseSync) return null;

  try {
    const db = new DatabaseSync(DB_SQLITE_FILE);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA journal_mode = WAL;');

    const schemaFile = path.join(ROOT, 'database', 'schema.sql');
    if (fs.existsSync(schemaFile)) {
      const schemaSql = fs.readFileSync(schemaFile, 'utf-8');
      db.exec(schemaSql);
    }

    // Idempotent column migration for existing SQLite databases
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN executive_report_approved INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN first_count_frozen INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_status TEXT NOT NULL DEFAULT 'NOT_STARTED'"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_started_at TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_started_by TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_completed_at TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_completed_by TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_force_completed INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_force_reason TEXT DEFAULT ''"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN reconciliation_tolerance REAL NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN assigned_all INTEGER NOT NULL DEFAULT 1"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN assigned_user_ids TEXT NOT NULL DEFAULT '[]'"); } catch (_) { }
    try { db.exec("ALTER TABLE count_sessions ADD COLUMN recount_show_qtys INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE reconciliation_cases ADD COLUMN assigned_to_user_ids TEXT NOT NULL DEFAULT '[]'"); } catch (_) { }
    try {
      db.exec("UPDATE reconciliation_cases SET assigned_to_user_ids = json_array(assigned_to_user_id) WHERE assigned_to_user_id IS NOT NULL AND TRIM(assigned_to_user_id) != '' AND (assigned_to_user_ids IS NULL OR assigned_to_user_ids = '[]')");
    } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN last_counted_by TEXT DEFAULT ''"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN last_counted_at TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN first_counted_qty REAL"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN first_counted_by TEXT DEFAULT ''"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN first_counted_at TEXT"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN first_count_frozen INTEGER NOT NULL DEFAULT 0"); } catch (_) { }
    try { db.exec("ALTER TABLE stock_items ADD COLUMN remarks TEXT DEFAULT ''"); } catch (_) { }
    try { db.exec("ALTER TABLE count_logs ADD COLUMN remarks TEXT DEFAULT ''"); } catch (_) { }

    const userCount = db.prepare("SELECT COUNT(*) AS count FROM users").get();
    if (!userCount || userCount.count === 0) {
      const seedFile = path.join(ROOT, 'database', 'seed.sql');
      if (fs.existsSync(seedFile)) {
        const seedSql = fs.readFileSync(seedFile, 'utf-8');
        db.exec(seedSql);
      }
    }

    return db;
  } catch (err) {
    console.error('Failed to initialize local SQLite database:', err);
    return null;
  }
}

sqliteDb = initSqliteDatabase();

const reconStore = createReconciliationStore({
  supabaseRequest,
  supabaseRequestAll,
  sqliteDb,
  hasSupabase: () => Boolean(SUPABASE_HOST && SUPABASE_SECRET_KEY)
});

// In-memory active session cache for O(1) state lookup
const activeSessions = new Map();

function toDbCountType(mode) {
  if (mode === 'BLIND_ALL' || mode === 'DOUBLE_BLIND' || mode === 'STRICT_BLIND') return 'DOUBLE_BLIND';
  if (mode === 'OPEN_COUNT' || mode === 'SUPERVISED_COUNT' || mode === 'OPEN') return 'SUPERVISED_COUNT';
  return 'BLIND_COUNT';
}

function fromDbCountType(mode) {
  if (mode === 'DOUBLE_BLIND') return 'BLIND_ALL';
  if (mode === 'SUPERVISED_COUNT') return 'OPEN_COUNT';
  return mode || 'BLIND_COUNT';
}

// ============================================================================
// 3. HYBRID SUPABASE + SQLITE DATA ACCESS
// ============================================================================
async function dbGetUserByUsername(username) {
  if (!username) return null;
  const canonical = (username || '').trim();

  // 1. Try Supabase cloud first
  const query = `stock_users?or=(username.ilike.${encodeURIComponent(canonical)},full_name.ilike.${encodeURIComponent(canonical)})&select=*`;
  const sbRes = await supabaseRequest(query);
  if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
    return sbRes.data[0];
  }

  // 2. Fallback to local SQLite
  if (sqliteDb) {
    try {
      return sqliteDb.prepare("SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(full_name) = LOWER(?)").get(canonical, canonical);
    } catch (_) { }
  }
  return null;
}

async function dbGetSessionById(sessionId) {
  if (!sessionId) return null;
  // 1. Try Supabase cloud
  const sbRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}&select=*`);
  if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
    return sbRes.data[0];
  }

  // 2. Fallback to local SQLite
  if (sqliteDb) {
    try {
      return sqliteDb.prepare("SELECT * FROM count_sessions WHERE id = ?").get(sessionId);
    } catch (_) { }
  }
  return null;
}

async function dbGetItemById(itemId) {
  if (!itemId) return null;
  if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
    const sbRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}&select=*`);
    if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
      return sbRes.data[0];
    }
  }
  if (sqliteDb) {
    try {
      return sqliteDb.prepare("SELECT * FROM stock_items WHERE id = ?").get(itemId);
    } catch (_) { }
  }
  return null;
}

async function dbGetFullDatabase(authUser) {
  // 1. Try fetching live from Supabase Cloud (paginated past 1,000-row PostgREST cap)
  const [usersRes, sesRes, itemsRes, logsRes, auditRes, casesRes, entriesRes] = await Promise.all([
    supabaseRequestAll('stock_users?select=id,username,full_name,role,is_active,created_at&order=id.asc'),
    supabaseRequestAll('count_sessions?select=*&order=created_at.desc,id.asc'),
    supabaseRequestAll('stock_items?select=*&order=sku.asc,id.asc'),
    supabaseRequestAll('count_logs?select=*&order=timestamp.desc,id.asc', { maxRows: 10000 }),
    supabaseRequestAll('audit_trails?select=*&order=timestamp.desc,id.asc', { maxRows: 5000 }),
    SUPABASE_HOST && SUPABASE_SECRET_KEY ? supabaseRequestAll('reconciliation_cases?select=*&order=updated_at.desc,id.asc') : Promise.resolve(null),
    SUPABASE_HOST && SUPABASE_SECRET_KEY ? supabaseRequestAll('count_entries?select=*&order=counted_at.desc,id.asc', { maxRows: 20000 }) : Promise.resolve(null)
  ]);

  if (usersRes && usersRes.status === 200 && itemsRes && itemsRes.status === 200) {
    let items = (itemsRes.data || []).map(i => ({
      ...i,
      system_qty: Number(i.system_qty),
      total_counted_qty: Number(i.total_counted_qty),
      variance_qty: Number(i.variance_qty),
      first_counted_qty: (i.first_counted_qty !== null && i.first_counted_qty !== undefined && i.first_counted_qty !== '') ? Number(i.first_counted_qty) : null,
      first_count_frozen: Boolean(i.first_count_frozen)
    }));
    const isLockedStatus = (st) => st === 'CLOSED' || st === 'LOCKED';
    const rawSessions = (sesRes.data || []).map(normalizeSessionRow);
    const visibleSessions = (authUser && authUser.role === 'COUNTER')
      ? rawSessions.filter(s => !isLockedStatus(s.status) && isCounterAssignedToSession(authUser, s))
      : rawSessions;
    const sessionById = new Map(rawSessions.map(s => [s.id, s]));
    const allowedSessionIds = new Set(visibleSessions.map(s => s.id));
    if (authUser && authUser.role === 'COUNTER') {
      items = items.filter(item => allowedSessionIds.has(item.session_id));
    }

    // Server-Side Blind Count Enforcement
    if (authUser && authUser.role === 'COUNTER') {
      items = items.map(item => {
        const clone = { ...item };
        delete clone.system_qty;
        delete clone.variance_qty;
        return clone;
      });
    } else if (authUser && (authUser.role === 'SUPERVISOR' || authUser.role === 'EXECUTIVE')) {
      const strictBlindSessionIds = new Set(
        visibleSessions.filter(s => s.count_type === 'BLIND_ALL' || s.count_type === 'DOUBLE_BLIND').map(s => s.id)
      );
      if (strictBlindSessionIds.size > 0) {
        items = items.map(item => {
          if (strictBlindSessionIds.has(item.session_id)) {
            const clone = { ...item };
            delete clone.system_qty;
            delete clone.variance_qty;
            return clone;
          }
          return item;
        });
      }
    }

    // Strip sensitive hashes and salts
    const safeUsers = (usersRes.data || []).map(u => sanitizeUser({ ...u, is_active: Boolean(u.is_active) }));
    const rawLogs = logsRes.data || [];
    const visibleLogs = (authUser && authUser.role === 'COUNTER'
      ? rawLogs.filter(l => allowedSessionIds.has(l.session_id))
      : rawLogs
    ).map(l => ({
      ...l,
      operator_name: l.operator_name || l.counted_by || 'Floor Counter',
      counted_qty: Number(l.counted_qty ?? l.qty_counted ?? 0),
      recorded_at: l.recorded_at || l.timestamp || new Date().toISOString()
    }));

    const latestLogByItemId = new Map();
    for (const l of visibleLogs) {
      const k = l.item_id || (l.session_id && l.sku ? `${l.session_id}::${l.sku}` : null);
      if (!k || latestLogByItemId.has(k)) continue;
      latestLogByItemId.set(k, l);
    }

    const latestRemarkByItemId = extractRemarksMapFromAuditRows(auditRes ? auditRes.data : []);
    const sessionStatsMap = new Map();
    items = items.map(it => {
      const qty = parseFloat(it.total_counted_qty) || 0;
      const logMatch = latestLogByItemId.get(it.id) || latestLogByItemId.get(`${it.session_id}::${it.sku}`);
      const isCounted = Boolean(it.is_verified || it.last_counted_at || it.last_counted_by || qty > 0 || it.is_unlisted || logMatch);
      const remarkMatch = latestRemarkByItemId.get(String(it.id));
      const resolvedRemark = remarkMatch ? remarkMatch.remarks : (it.remarks || it.notes || '');
      const baseItem = isCounted ? {
        ...it,
        is_verified: true,
        last_counted_by: it.last_counted_by || (logMatch && logMatch.operator_name) || '',
        last_counted_at: it.last_counted_at || (logMatch && logMatch.recorded_at) || it.updated_at || ''
      } : it;
      const enriched = (resolvedRemark || remarkMatch) ? {
        ...baseItem,
        remarks: resolvedRemark,
        notes: resolvedRemark,
        remark_by: (remarkMatch && remarkMatch.author) || baseItem.remark_by || '',
        remark_at: (remarkMatch && remarkMatch.timestamp) || baseItem.remark_at || ''
      } : baseItem;

      let st = sessionStatsMap.get(enriched.session_id);
      if (!st) {
        st = { total: 0, counted: 0 };
        sessionStatsMap.set(enriched.session_id, st);
      }
      st.total++;
      if (isCounted) st.counted++;
      return enriched;
    });

    let allCasesRaw = [];
    if (casesRes && casesRes.status === 200 && Array.isArray(casesRes.data)) {
      allCasesRaw = casesRes.data.map(normalizeCaseRow);
    } else if (sqliteDb && (!casesRes || isSupabaseMissingSchema(casesRes))) {
      try {
        allCasesRaw = sqliteDb.prepare('SELECT * FROM reconciliation_cases ORDER BY updated_at DESC, id ASC').all().map(normalizeCaseRow);
      } catch (_) { }
    }

    let allEntriesRaw = [];
    if (entriesRes && entriesRes.status === 200 && Array.isArray(entriesRes.data)) {
      allEntriesRaw = entriesRes.data.map(normalizeEntryRow);
    } else if (sqliteDb && (!entriesRes || isSupabaseMissingSchema(entriesRes))) {
      try {
        allEntriesRaw = sqliteDb.prepare('SELECT * FROM count_entries ORDER BY counted_at DESC, id ASC').all().map(normalizeEntryRow);
      } catch (_) { }
    }

    const role = authUser ? String(authUser.role || '').toUpperCase() : '';
    const myRecountTasks = buildMyRecountTasksForUser(allCasesRaw, allEntriesRaw, sessionById, authUser);

    const reconciliationCases = (role === 'COUNTER')
      ? []
      : allCasesRaw.map(c => {
        const ses = sessionById.get(c.session_id) || null;
        return {
          ...sanitizeReconciliationCaseForRole(c, authUser, ses),
          session_code: ses ? ses.session_code : c.session_id,
          session_title: ses ? ses.title : '',
          recount_show_qtys: Boolean(ses && ses.recount_show_qtys)
        };
      });

    const sanitizedEntries = allEntriesRaw
      .map(e => sanitizeCountEntryForRole(e, authUser, sessionById.get(e.session_id) || null))
      .filter(Boolean);

    return {
      source: 'SUPABASE_CLOUD',
      authenticated_user: authUser ? {
        id: authUser.id,
        username: authUser.username,
        full_name: authUser.full_name || authUser.username,
        role: authUser.role
      } : null,
      users: safeUsers,
      sessions: visibleSessions.map(s => {
        const st = sessionStatsMap.get(s.id);
        const totalItems = st ? st.total : (Number(s.total_items) || 0);
        const countedItems = st ? st.counted : (Number(s.counted_items) || 0);
        const progressPct = totalItems > 0 ? Math.round((countedItems / totalItems) * 100) : 0;
        return {
          ...s,
          count_type: fromDbCountType(s.count_type),
          total_items: totalItems,
          counted_items: countedItems,
          progress_percent: progressPct
        };
      }),
      items,
      logs: visibleLogs,
      reconciliation_cases: reconciliationCases,
      my_recount_tasks: myRecountTasks,
      count_entries: sanitizedEntries,
      audit_trails: authUser && authUser.role === 'COUNTER' ? [] : (auditRes.data || [])
    };
  }

  // 2. Offline Fallback to Local SQLite
  if (!sqliteDb) return { users: [], sessions: [], items: [], logs: [], reconciliation_cases: [], my_recount_tasks: [], count_entries: [], audit_trails: [] };

  const usersRaw = sqliteDb.prepare("SELECT id, username, full_name, role, is_active, created_at FROM users").all();
  const isLockedStatus = (st) => st === 'CLOSED' || st === 'LOCKED';
  const sessionsAll = sqliteDb.prepare("SELECT * FROM count_sessions ORDER BY created_at DESC").all().map(normalizeSessionRow);
  const sessionsRaw = (authUser && authUser.role === 'COUNTER')
    ? sessionsAll.filter(s => !isLockedStatus(s.status) && isCounterAssignedToSession(authUser, s))
    : sessionsAll;
  const sessionById = new Map(sessionsAll.map(s => [s.id, s]));
  const allowedSqliteSessionIds = new Set(sessionsRaw.map(s => s.id));
  const itemsRaw = sqliteDb.prepare("SELECT * FROM stock_items ORDER BY sku ASC").all();
  const logsAll = sqliteDb.prepare("SELECT * FROM count_logs ORDER BY timestamp DESC LIMIT 10000").all();
  const logsRaw = (authUser && authUser.role === 'COUNTER')
    ? logsAll.filter(l => allowedSqliteSessionIds.has(l.session_id))
    : logsAll;
  const auditRaw = sqliteDb.prepare("SELECT * FROM audit_trails ORDER BY timestamp DESC LIMIT 5000").all();
  const sqliteRemarkMap = extractRemarksMapFromAuditRows(auditRaw);

  const latestSqliteLogByItem = new Map();
  for (const l of logsAll) {
    const k = l.item_id || (l.session_id && l.sku ? `${l.session_id}::${l.sku}` : null);
    if (!k || latestSqliteLogByItem.has(k)) continue;
    latestSqliteLogByItem.set(k, l);
  }

  let items = itemsRaw
    .filter(item => !(authUser && authUser.role === 'COUNTER') || allowedSqliteSessionIds.has(item.session_id))
    .map(item => {
      const rm = sqliteRemarkMap.get(String(item.id));
      const resolvedRem = rm ? rm.remarks : (item.remarks || '');
      const logMatch = latestSqliteLogByItem.get(item.id) || latestSqliteLogByItem.get(`${item.session_id}::${item.sku}`);
      const qty = Number(item.total_counted_qty || 0);
      const isCounted = Boolean(item.is_verified || item.last_counted_at || item.last_counted_by || qty > 0 || item.is_unlisted || logMatch);
      return {
        ...item,
        system_qty: Number(item.system_qty),
        total_counted_qty: qty,
        variance_qty: Number(item.variance_qty),
        first_counted_qty: (item.first_counted_qty !== null && item.first_counted_qty !== undefined && item.first_counted_qty !== '') ? Number(item.first_counted_qty) : null,
        first_count_frozen: Boolean(item.first_count_frozen),
        is_verified: isCounted,
        last_counted_by: item.last_counted_by || (logMatch && (logMatch.counted_by || logMatch.operator_name)) || '',
        last_counted_at: item.last_counted_at || (logMatch && (logMatch.timestamp || logMatch.recorded_at)) || (isCounted ? item.updated_at : '') || '',
        is_unlisted: Boolean(item.is_unlisted),
        remarks: resolvedRem,
        notes: resolvedRem,
        remark_by: (rm && rm.author) || '',
        remark_at: (rm && rm.timestamp) || ''
      };
    });

  if (authUser && authUser.role === 'COUNTER') {
    items = items.map(item => {
      const clone = { ...item };
      delete clone.system_qty;
      delete clone.variance_qty;
      return clone;
    });
  } else if (authUser && (authUser.role === 'SUPERVISOR' || authUser.role === 'EXECUTIVE')) {
    const strictBlindSessionIds = new Set(
      sessionsRaw.filter(s => s.count_type === 'BLIND_ALL' || s.count_type === 'DOUBLE_BLIND').map(s => s.id)
    );
    if (strictBlindSessionIds.size > 0) {
      items = items.map(item => {
        if (strictBlindSessionIds.has(item.session_id)) {
          const clone = { ...item };
          delete clone.system_qty;
          delete clone.variance_qty;
          return clone;
        }
        return item;
      });
    }
  }

  let sqliteCases = [];
  let sqliteEntries = [];
  try {
    sqliteCases = sqliteDb.prepare('SELECT * FROM reconciliation_cases ORDER BY updated_at DESC, id ASC').all().map(normalizeCaseRow);
    sqliteEntries = sqliteDb.prepare('SELECT * FROM count_entries ORDER BY counted_at DESC, id ASC').all().map(normalizeEntryRow);
  } catch (_) { }

  const role = authUser ? String(authUser.role || '').toUpperCase() : '';
  const myRecountTasks = buildMyRecountTasksForUser(sqliteCases, sqliteEntries, sessionById, authUser);

  const reconciliationCases = (role === 'COUNTER')
    ? []
    : sqliteCases.map(c => {
      const ses = sessionById.get(c.session_id) || null;
      return {
        ...sanitizeReconciliationCaseForRole(c, authUser, ses),
        session_code: ses ? ses.session_code : c.session_id,
        session_title: ses ? ses.title : ''
      };
    });

  const sanitizedEntries = sqliteEntries
    .map(e => sanitizeCountEntryForRole(e, authUser, sessionById.get(e.session_id) || null))
    .filter(Boolean);

  return {
    source: 'SQLITE_LOCAL',
    authenticated_user: authUser ? {
      id: authUser.id,
      username: authUser.username,
      full_name: authUser.full_name || authUser.username,
      role: authUser.role
    } : null,
    users: usersRaw.map(u => sanitizeUser({ ...u, is_active: Boolean(u.is_active) })),
    sessions: sessionsRaw.map(s => ({ ...s, count_type: fromDbCountType(s.count_type) })),
    items,
    logs: logsRaw,
    reconciliation_cases: reconciliationCases,
    my_recount_tasks: myRecountTasks,
    count_entries: sanitizedEntries,
    audit_trails: authUser && authUser.role === 'COUNTER' ? [] : auditRaw
  };
}

async function dbInsertCountRecord(authUser, sku, countedQty, batchNo, location, itemName, uom, mode = 'ADD', sessionId = null, itemId = null, remarksText = undefined, updateRemarks = false) {
  const now = new Date().toISOString();

  // 1. Fetch item from Supabase or SQLite (prefer exact itemId, then sku+session+batch)
  let item = null;
  let sbItemRes = null;
  if (itemId) {
    sbItemRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}&select=*`);
  }
  if (!sbItemRes || !Array.isArray(sbItemRes.data) || sbItemRes.data.length === 0) {
    let q = `stock_items?sku=eq.${encodeURIComponent(sku)}`;
    if (sessionId) q += `&session_id=eq.${encodeURIComponent(sessionId)}`;
    if (batchNo) q += `&batch_no=eq.${encodeURIComponent(batchNo)}`;
    q += '&select=*';
    sbItemRes = await supabaseRequest(q);
  }
  if (sbItemRes && sbItemRes.status === 200 && Array.isArray(sbItemRes.data) && sbItemRes.data.length > 0) {
    item = sbItemRes.data[0];
  } else if (sqliteDb) {
    if (itemId) {
      item = sqliteDb.prepare("SELECT * FROM stock_items WHERE id = ?").get(itemId);
    }
    if (!item && sessionId) {
      item = sqliteDb.prepare("SELECT * FROM stock_items WHERE session_id = ? AND (LOWER(sku) = LOWER(?) OR barcode = ?)").get(sessionId, sku, sku);
    }
    if (!item) {
      item = sqliteDb.prepare("SELECT * FROM stock_items WHERE LOWER(sku) = LOWER(?) OR barcode = ?").get(sku, sku);
    }
  }

  const isUnlisted = !item;
  let activeSesId = sessionId || (item ? item.session_id : null);
  if (!activeSesId && sqliteDb) {
    const activeSes = sqliteDb.prepare("SELECT id FROM count_sessions WHERE status = 'ACTIVE' LIMIT 1").get();
    if (activeSes) activeSesId = activeSes.id;
  }
  if (!activeSesId) activeSesId = 'ses-default';

  if (isUnlisted) {
    const newItemId = (itemId && /^item-/.test(itemId)) ? itemId : ('item-unlisted-' + Date.now());
    const newItem = {
      id: newItemId,
      session_id: activeSesId,
      sku: sku,
      item_name: itemName || `Unlisted Item (${sku})`,
      barcode: sku,
      batch_no: batchNo || 'UNLISTED',
      expiry_date: null,
      zone_location: location || 'FLOOR',
      system_qty: 0.0,
      total_counted_qty: countedQty,
      variance_qty: countedQty,
      uom: uom || 'PCS',
      is_unlisted: true,
      created_at: now,
      updated_at: now
    };

    // Save to Supabase Cloud
    await supabaseRequest('stock_items', 'POST', newItem);

    // Save to local SQLite
    if (sqliteDb) {
      sqliteDb.prepare(`
        INSERT INTO stock_items (id, session_id, sku, item_name, barcode, batch_no, expiry_date, zone_location, system_qty, total_counted_qty, variance_qty, uom, is_unlisted, remarks, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.0, ?, ?, ?, 1, ?, ?, ?)
      `).run(newItemId, activeSesId, sku, newItem.item_name, sku, newItem.batch_no, '', newItem.zone_location, countedQty, countedQty, newItem.uom, remarksText || '', now, now);
    }
    item = newItem;
  } else {
    const newCounted = mode === 'REPLACE' ? countedQty : (Number(item.total_counted_qty) + countedQty);
    const newVariance = newCounted - Number(item.system_qty);

    const actorDisplay = authUser.full_name || authUser.username;

    // Update in Supabase Cloud
    await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(item.id)}`, 'PATCH', {
      total_counted_qty: newCounted,
      variance_qty: newVariance,
      batch_no: batchNo || item.batch_no,
      zone_location: location || item.zone_location,
      updated_at: now
    });
    await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(item.id)}`, 'PATCH', {
      is_verified: true,
      last_counted_by: actorDisplay,
      last_counted_at: now
    }).catch(() => { });

    // Update in local SQLite
    if (sqliteDb) {
      const sqlRemVal = (remarksText !== undefined && (String(remarksText).length > 0 || updateRemarks)) ? String(remarksText) : null;
      sqliteDb.prepare(`
        UPDATE stock_items 
        SET total_counted_qty = ?, variance_qty = ?, is_verified = 1, last_counted_by = ?, last_counted_at = ?, batch_no = COALESCE(NULLIF(?, ''), batch_no), zone_location = COALESCE(NULLIF(?, ''), zone_location), remarks = COALESCE(?, remarks), updated_at = ?
        WHERE id = ?
      `).run(newCounted, newVariance, actorDisplay, now, batchNo || '', location || '', sqlRemVal, now, item.id);
    }
    item.total_counted_qty = newCounted;
    item.variance_qty = newVariance;
    item.is_verified = true;
    item.last_counted_by = actorDisplay;
    item.last_counted_at = now;
  }

  // Insert transaction log strictly bound to authUser
  const logId = 'log-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4);
  const logPayload = {
    id: logId,
    session_id: activeSesId,
    item_id: item.id,
    sku: item.sku,
    item_name: item.item_name,
    batch_no: item.batch_no || '',
    location: item.zone_location || '',
    qty_counted: countedQty,
    counted_by: authUser.username,
    timestamp: now
  };

  // Sync to Supabase & SQLite
  supabaseRequest('count_logs', 'POST', logPayload).catch(() => { });
  if (sqliteDb) {
    sqliteDb.prepare(`
      INSERT INTO count_logs (id, session_id, item_id, sku, item_name, batch_no, location, qty_counted, counted_by, remarks, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(logId, activeSesId, item.id, item.sku, item.item_name, item.batch_no || '', item.zone_location || '', countedQty, authUser.username, remarksText || '', now);
  }

  if (remarksText !== undefined && (String(remarksText).length > 0 || updateRemarks)) {
    const cleanRem = sanitizeFormulaInjection(String(remarksText));
    const remRow = buildItemRemarkAuditRow(authUser, item, activeSesId, cleanRem, now);
    item.remarks = cleanRem;
    item.notes = cleanRem;
    item.remark_by = remRow.username;
    item.remark_at = now;
    await supabaseRequest('audit_trails', 'POST', remRow);
    if (sqliteDb) {
      try {
        sqliteDb.prepare(`
          INSERT INTO audit_trails (id, timestamp, user_id, username, role, action, category, details, target, prev_hash, event_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(remRow.id, remRow.timestamp, remRow.user_id, remRow.username, remRow.role, remRow.action, remRow.category, remRow.details, remRow.target, remRow.prev_hash, remRow.event_hash);
      } catch (_) { }
    }
  }

  dbLogAuditEvent(authUser, 'COUNT_RECORDED', `Count recorded: ${countedQty} ${item.uom || 'units'} for SKU "${item.sku}" by ${authUser.username}`, item.sku, 'COUNT');

  return { item, logId };
}

function dbLogAuditEvent(user, action, details, target = '', category = 'SYSTEM') {
  const now = new Date().toISOString();
  let prevHash = 'GENESIS_ROOT';
  if (sqliteDb) {
    try {
      const lastEvent = sqliteDb.prepare("SELECT event_hash, id FROM audit_trails ORDER BY timestamp DESC LIMIT 1").get();
      if (lastEvent) prevHash = lastEvent.event_hash || lastEvent.id;
    } catch (_) { }
  }

  const actorId = user ? user.id : 'anonymous';
  const actorName = user ? (user.username || 'System') : 'System';
  const actorRole = user ? user.role : 'GUEST';

  const payload = `${prevHash}:${now}:${actorId}:${action}:${details}:${target}`;
  const eventHash = crypto.createHash('sha256').update(payload).digest('hex').substring(0, 32);

  const eventId = "adt-" + Date.now() + "-" + Math.random().toString(36).substr(2, 5);
  const auditRow = {
    id: eventId,
    timestamp: now,
    user_id: actorId,
    username: actorName,
    role: actorRole,
    action: action,
    category: category,
    details: details,
    target: target,
    prev_hash: prevHash,
    event_hash: eventHash
  };

  // Sync to Supabase & SQLite
  supabaseRequest('audit_trails', 'POST', auditRow).catch(() => { });
  if (sqliteDb) {
    try {
      sqliteDb.prepare(`
        INSERT INTO audit_trails (id, timestamp, user_id, username, role, action, category, details, target, prev_hash, event_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(eventId, now, actorId, actorName, actorRole, action, category, details, target, prevHash, eventHash);
    } catch (_) { }
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8'
};

function parseJsonBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) reject(new Error('Payload too large'));
      body += chunk;
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error('Invalid JSON format'));
      }
    });
    req.on('error', err => reject(err));
  });
}

// ============================================================================
// 4. APPLICATION HTTP SERVER WITH ENTERPRISE CONTROLS
// ============================================================================
const server = http.createServer(async (req, res) => {
  const clientIp = req.socket.remoteAddress || req.headers['x-forwarded-for'] || '127.0.0.1';
  const reqUrl = req.url.split('?')[0];
  const reqMethod = req.method.toUpperCase();

  // 1. Enforce HTTPS in Production Behind Reverse Proxy
  const proto = req.headers['x-forwarded-proto'];
  if (proto === 'http' && process.env.NODE_ENV === 'production') {
    const secureUrl = `https://${req.headers.host}${req.url}`;
    res.writeHead(301, { 'Location': secureUrl });
    return res.end();
  }

  function sendJson(statusCode, data, extraHeaders = {}) {
    const isHttps = proto === 'https' || req.socket.encrypted;
    const headers = getSecurityHeaders({
      'Access-Control-Allow-Origin': req.headers.origin || `http://localhost:${PORT}`,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      ...extraHeaders
    });
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(data));
  }

  // Universal Query Parameter Injection & Malicious Token Scanner
  let parsedUrl = null;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    for (const [paramName, paramVal] of parsedUrl.searchParams.entries()) {
      if (checkMaliciousInput(paramName) || checkMaliciousInput(paramVal)) {
        logSecurityEvent('QUERY_INJECTION_BLOCKED', `Malicious query param: ${paramName}=${paramVal}`, req);
        return sendJson(400, { error: 'Malicious query parameter detected. Request blocked by security firewall.' });
      }
    }
  } catch (_) { }

  if (reqMethod === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || `http://localhost:${PORT}`,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  // 2. Anti-Bot & Automated Scraper Detection
  const botCheck = isMaliciousBotOrScraper(req);
  if (botCheck.isBot) {
    logSecurityEvent('ABUSE_BOT_DETECTED', botCheck.reason, req);
    return sendJson(403, { error: 'Access Denied: Automated bot activity rejected by security firewall' });
  }

  // 3. Favicon Handler
  if (reqUrl === '/favicon.ico') {
    const iconPath = path.join(ROOT, 'lina-logo.png');
    if (fs.existsSync(iconPath)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream(iconPath).pipe(res);
    }
    res.writeHead(204);
    return res.end();
  }

  // ==========================================
  // REST API ROUTES
  // ==========================================
  if (reqUrl.startsWith('/api/')) {
    // General API Rate Limiting
    const apiLimit = generalApiLimiter.isAllowed(clientIp);
    if (!apiLimit.allowed) {
      logSecurityEvent('RATE_LIMIT_EXCEEDED', `General API rate limit exceeded by ${clientIp}`, req);
      return sendJson(429, { error: 'Too many requests. Please slow down.', retryAfter: apiLimit.retryAfter }, { 'Retry-After': String(apiLimit.retryAfter) });
    }

    // CSRF Protection for state-modifying requests
    if (reqMethod === 'POST' || reqMethod === 'PUT' || reqMethod === 'PATCH' || reqMethod === 'DELETE') {
      const origin = req.headers.origin || req.headers.referer || '';
      const isLocal = !origin || origin.includes(`localhost:${PORT}`) || origin.includes(`127.0.0.1:${PORT}`);
      const isAllowedDomain = origin.includes('linamanufacturing.com') || origin.includes('vercel.app');
      if (origin && !isLocal && !isAllowedDomain) {
        logSecurityEvent('CSRF_ATTEMPT_BLOCKED', `Untrusted cross-origin request from: ${origin}`, req);
        return sendJson(403, { error: 'CSRF Protection: Cross-origin request denied' });
      }
    }

    // ------------------------------------------------------------------------
    // API: Version & Health Verification
    // ------------------------------------------------------------------------
    const SYSTEM_APP_VERSION = '5.10.0';
    const SYSTEM_BUILD_DATE = '2026-12-17';
    if (reqUrl === '/api/version') {
      return sendJson(200, {
        version: SYSTEM_APP_VERSION,
        build: SYSTEM_BUILD_DATE,
        notes: 'Reconciliation & Blind Recount Workflow, Append-Only Count Entries, Case Governance, Power BI Reconciliation Export & Audit Compliance'
      }, { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
    }

    if (reqUrl === '/api/health') {
      return sendJson(200, {
        status: 'UP',
        version: SYSTEM_APP_VERSION,
        build: SYSTEM_BUILD_DATE,
        service: 'Lina Enterprise Stock Verification Cloud',
        timestamp: new Date().toISOString(),
        cloud: {
          provider: 'Supabase Cloud PostgreSQL',
          url: SUPABASE_URL,
          tables: ['stock_users', 'count_sessions', 'stock_items', 'count_logs', 'reconciliation_cases', 'count_entries', 'audit_trails'],
          status: SUPABASE_HOST ? 'CONNECTED' : 'DISCONNECTED'
        },
        local_db: {
          engine: sqliteDb ? 'SQLite Relational (node:sqlite)' : 'JSON Memory Cache',
          status: 'WAL Relational Online'
        },
        security: {
          pbkdf2: true,
          bruteForceLockout: true,
          antiSqlInjection: true,
          antiBotProtection: true,
          csrfProtection: true,
          idorProtection: true,
          sessionType: 'HttpOnly-Cryptographic-Signed',
          sessionExpiry: '8h-hard-2h-idle'
        }
      });
    }

    // ------------------------------------------------------------------------
    // API: Supabase Public Config (Protected from public scraping)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/supabase/config' && reqMethod === 'GET') {
      return sendJson(200, {
        supabaseUrl: SUPABASE_URL,
        publishableKey: SUPABASE_PUBLISHABLE_KEY
      });
    }

    // ------------------------------------------------------------------------
    // API: Authentication Login (Protected with Lockout Rate Limiter)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/auth/login' && reqMethod === 'POST') {
      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) {
          return sendJson(400, { error: 'Malicious payload detected' });
        }

        const rawUsername = typeof body.username === 'string' ? body.username.trim() : '';
        const rawPassword = typeof body.password === 'string' ? body.password.trim() : '';

        if (checkMaliciousInput(rawUsername) || checkMaliciousInput(rawPassword)) {
          logSecurityEvent('INJECTION_ATTEMPT', `Malicious SQL/Command input from IP: ${clientIp}`, req, { username: rawUsername });
          return sendJson(400, { error: 'Malicious input detected. Request blocked by security firewall.' });
        }

        const userCheck = validateAndSanitizeInput('USERNAME', rawUsername, { required: true });
        if (!userCheck.valid) {
          logSecurityEvent('INJECTION_ATTEMPT', `Invalid username input from IP: ${clientIp}`, req, { username: rawUsername });
          return sendJson(400, { error: userCheck.error });
        }
        const username = userCheck.value;

        if (!rawPassword || rawPassword.length > 128) {
          return sendJson(400, { error: 'Password is required (maximum 128 characters)' });
        }
        const password = rawPassword;

        // Check Lockout
        const lockCheck = checkLoginRateLimit(clientIp, username);
        if (lockCheck.locked) {
          logSecurityEvent('AUTH_LOCKOUT', `Brute-force lockout active for ${username} from ${clientIp}`, req);
          return sendJson(429, {
            error: lockCheck.error,
            retryAfter: lockCheck.retryAfter
          }, { 'Retry-After': String(lockCheck.retryAfter) });
        }

        const user = await dbGetUserByUsername(username);

        if (!user || !user.is_active) {
          const failureStats = recordLoginFailure(clientIp, username);
          dbLogAuditEvent(null, 'LOGIN_FAILED', `Failed login for unknown/inactive: "${username}" from IP: ${clientIp}`, username, 'AUTH');
          logSecurityEvent('AUTH_FAILURE', `Invalid user/inactive: ${username}`, req);

          if (failureStats.locked) {
            return sendJson(429, {
              error: 'Account locked due to excessive failed attempts.',
              retryAfter: 900
            }, { 'Retry-After': '900' });
          }

          return sendJson(401, {
            error: failureStats.remaining > 0 ? `Invalid credentials. ${failureStats.remaining} attempts remaining.` : 'Account locked due to excessive failed attempts.',
            attemptsRemaining: failureStats.remaining
          });
        }

        const verifyRes = await verifyPasswordPbkdf2(password, user.password_salt, user.password_hash);
        if (verifyRes === false) {
          const failureStats = recordLoginFailure(clientIp, username);
          dbLogAuditEvent(null, 'LOGIN_FAILED', `Invalid password for: "${username}" from IP: ${clientIp}`, username, 'AUTH');
          logSecurityEvent('AUTH_FAILURE', `Invalid password for: ${username}`, req);

          if (failureStats.locked) {
            return sendJson(429, {
              error: 'Account locked due to excessive failed attempts.',
              retryAfter: 900
            }, { 'Retry-After': '900' });
          }

          return sendJson(401, {
            error: failureStats.remaining > 0 ? `Invalid credentials. ${failureStats.remaining} attempts remaining.` : 'Account locked due to excessive failed attempts.',
            attemptsRemaining: failureStats.remaining
          });
        }

        // Successful authentication
        recordLoginSuccess(clientIp, username);

        const sessionToken = signSessionToken(user);
        activeSessions.set(sessionToken, {
          id: user.id,
          username: user.username,
          full_name: user.full_name,
          role: user.role,
          createdAt: Date.now(),
          expiresAt: Date.now() + 8 * 60 * 60 * 1000
        });

        dbLogAuditEvent(user, 'LOGIN_SUCCESS', `User ${user.full_name || user.username} (${user.role}) authenticated successfully`, user.username, 'AUTH');
        logSecurityEvent('AUTH_SUCCESS', `User ${user.username} authenticated successfully`, req);

        const cookieHeader = `LINA_AUTH_SESSION=${sessionToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800`;

        return sendJson(200, {
          success: true,
          token: sessionToken,
          user: sanitizeUser(user)
        }, { 'Set-Cookie': cookieHeader });

      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: 'Internal authentication server error' });
      }
    }

    // ------------------------------------------------------------------------
    // API: Session Check
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/auth/session' && reqMethod === 'GET') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { authenticated: false });
      return sendJson(200, { authenticated: true, user: sanitizeUser(authUser) });
    }

    // ------------------------------------------------------------------------
    // API: Logout
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/auth/logout' && reqMethod === 'POST') {
      const cookies = parseCookies(req);
      const authHeader = req.headers['authorization'] || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const cookieToken = cookies['LINA_AUTH_SESSION'] || '';
      const token = bearerToken || cookieToken;
      if (token) {
        revokeSessionToken(token);
        activeSessions.delete(token);
      }
      logSecurityEvent('AUTH_LOGOUT', 'User logged out', req);
      const shouldClearCookie = !bearerToken || !cookieToken || bearerToken === cookieToken;
      return sendJson(200, { success: true }, shouldClearCookie ? {
        'Set-Cookie': 'LINA_AUTH_SESSION=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
      } : {});
    }

    // ------------------------------------------------------------------------
    // API: Fetch Database (Supabase + Local SQLite with Blind Count & Anti-Scraping)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/stock/db' && reqMethod === 'GET') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Authentication required' });

      // Anti-scraping rate limit
      const scrapeLimit = dataScrapingLimiter.isAllowed(authUser.id || clientIp);
      if (!scrapeLimit.allowed) {
        logSecurityEvent('ABUSE_DATA_SCRAPING', `Data query limit exceeded by ${authUser.username}`, req);
        return sendJson(429, { error: 'Data export rate limit exceeded. Please wait.', retryAfter: scrapeLimit.retryAfter }, { 'Retry-After': String(scrapeLimit.retryAfter) });
      }

      const dbData = await dbGetFullDatabase(authUser);
      return sendJson(200, dbData);
    }

    // ------------------------------------------------------------------------
    // API: Create Stock Session (Protected)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/stock/session' && reqMethod === 'POST') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Authentication required' });
      if (authUser.role === 'COUNTER') return sendJson(403, { error: 'Forbidden: Counters cannot create sessions' });

      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) return sendJson(400, { error: 'Malicious payload detected' });

        const session = body.session;
        const items = Array.isArray(body.items) ? body.items : [];
        if (!session || !session.id || !session.title) return sendJson(400, { error: 'Valid session required' });

        const idCheck = validateIdentifier(session.id, 1, 64, 'Session ID');
        if (!idCheck.valid) return sendJson(400, { error: idCheck.error });

        const titleCheck = validateAndSanitizeInput('SESSION_TITLE', session.title, { required: true });
        if (!titleCheck.valid) return sendJson(400, { error: titleCheck.error });

        const codeCheck = validateAndSanitizeInput('SESSION_CODE', session.session_code || `SES-${Date.now()}`);
        if (!codeCheck.valid) return sendJson(400, { error: codeCheck.error });

        const descCheck = validateAndSanitizeInput('NOTES', session.description || '');
        if (!descCheck.valid) return sendJson(400, { error: descCheck.error });

        if (items.length > 50000) {
          return sendJson(400, { error: 'Batch items limit exceeded (maximum 50,000 items)' });
        }

        const staffCheck = validateSessionStaffAssignmentPayload(session.assigned_all, session.assigned_user_ids, null);
        if (!staffCheck.valid) return sendJson(400, { error: staffCheck.error });
        const assignedAll = staffCheck.assigned_all;
        const assignedUserIds = staffCheck.assigned_user_ids;

        const now = new Date().toISOString();
        const sessionRow = {
          id: idCheck.value,
          session_code: codeCheck.value,
          title: titleCheck.value,
          description: descCheck.value,
          count_type: toDbCountType(session.count_type),
          status: session.status || 'ACTIVE',
          total_items: items.length || session.total_items || 0,
          counted_items: session.counted_items || 0,
          progress_percent: session.progress_percent || 0,
          created_by: authUser.id,
          created_at: session.created_at || now,
          closed_at: session.status === 'CLOSED' ? (session.closed_at || now) : null
        };

        // IDOR & Visibility Rule Check
        const existingSes = await dbGetSessionById(session.id);
        if (existingSes) {
          const ownership = verifySessionOwnership(authUser, existingSes, 'OVERWRITE');
          if (!ownership.allowed) {
            logSecurityEvent('IDOR_PREVENTED', `${authUser.username} tried to overwrite session ${session.id}`, req);
            return sendJson(ownership.statusCode, { error: ownership.error });
          }
        }
        const visPerm = verifySessionVisibilityPermission(authUser, existingSes, session.count_type);
        if (!visPerm.allowed) {
          logSecurityEvent('VISIBILITY_FORBIDDEN', `${authUser.username} unauthorized visibility mode on ${session.id}`, req);
          return sendJson(visPerm.statusCode, { error: visPerm.error });
        }

        if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
          if (existingSes) {
            await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(session.id)}`, 'PATCH', sessionRow);
          } else {
            await supabaseRequest('count_sessions', 'POST', sessionRow);
          }
          const staffRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(session.id)}`, 'PATCH', {
            assigned_all: assignedAll,
            assigned_user_ids: assignedUserIds
          });
          if (staffRes && staffRes.status >= 400 && isSupabaseMissingSchema(staffRes) && !assignedAll) {
            return sendJson(503, {
              error: 'Session staff assignment columns are not yet initialized in Supabase. Run database/migrations/20261217_session_staff_assignment_supabase.sql first.'
            });
          }

          if (items.length > 0) {
            const chunkSize = 200;
            for (let i = 0; i < items.length; i += chunkSize) {
              const chunk = items.slice(i, i + chunkSize).map((it, idx) => {
                const sysQ = parseFloat(it.system_qty) || 0;
                const cntQ = parseFloat(it.total_counted_qty) || 0;
                const varQ = (it.variance_qty !== undefined && it.variance_qty !== null && !isNaN(parseFloat(it.variance_qty)))
                  ? parseFloat(it.variance_qty)
                  : (cntQ - sysQ);
                return {
                  id: it.id || `item-${session.id}-${i + idx}`,
                  session_id: session.id,
                  sku: String(it.sku || '').trim(),
                  item_name: String(it.item_name || '').trim(),
                  barcode: String(it.barcode || it.sku || '').trim(),
                  batch_no: String(it.batch_no || '').trim(),
                  expiry_date: it.expiry_date || null,
                  zone_location: String(it.zone_location || it.location || 'FLOOR').trim(),
                  system_qty: sysQ,
                  total_counted_qty: cntQ,
                  variance_qty: varQ,
                  uom: String(it.uom || 'PCS').trim(),
                  is_unlisted: Boolean(it.is_unlisted),
                  created_at: it.created_at || now,
                  updated_at: it.updated_at || now
                };
              });
              await supabaseRequest('stock_items', 'POST', chunk);
            }
          }
        }

        if (sqliteDb) {
          try {
            const insertSes = sqliteDb.prepare(`
              INSERT OR REPLACE INTO count_sessions (id, session_code, title, description, count_type, status, total_items, counted_items, progress_percent, assigned_all, assigned_user_ids, created_by, created_at, closed_at)
              VALUES (@id, @session_code, @title, @description, @count_type, @status, @total_items, @counted_items, @progress_percent, @assigned_all, @assigned_user_ids, @created_by, @created_at, @closed_at)
            `);
            insertSes.run({
              ...sessionRow,
              assigned_all: assignedAll ? 1 : 0,
              assigned_user_ids: JSON.stringify(assignedUserIds)
            });

            if (items.length > 0) {
              const insertItem = sqliteDb.prepare(`
                INSERT OR REPLACE INTO stock_items (id, session_id, sku, item_name, barcode, batch_no, expiry_date, zone_location, system_qty, total_counted_qty, variance_qty, uom, is_unlisted, created_at, updated_at)
                VALUES (@id, @session_id, @sku, @item_name, @barcode, @batch_no, @expiry_date, @zone_location, @system_qty, @total_counted_qty, @variance_qty, @uom, @is_unlisted, @created_at, @updated_at)
              `);
              sqliteDb.exec('BEGIN');
              try {
                for (const it of items) {
                  insertItem.run({
                    id: it.id || `item-${session.id}-${Math.random().toString(36).slice(2, 8)}`,
                    session_id: session.id,
                    sku: String(it.sku || '').trim(),
                    item_name: String(it.item_name || '').trim(),
                    barcode: String(it.barcode || it.sku || '').trim(),
                    batch_no: String(it.batch_no || '').trim(),
                    expiry_date: it.expiry_date || null,
                    zone_location: String(it.zone_location || it.location || 'FLOOR').trim(),
                    system_qty: parseFloat(it.system_qty) || 0,
                    total_counted_qty: parseFloat(it.total_counted_qty) || 0,
                    variance_qty: parseFloat(it.variance_qty) || -(parseFloat(it.system_qty) || 0),
                    uom: String(it.uom || 'PCS').trim(),
                    is_unlisted: it.is_unlisted ? 1 : 0,
                    created_at: it.created_at || now,
                    updated_at: it.updated_at || now
                  });
                }
                sqliteDb.exec('COMMIT');
              } catch (txErr) {
                try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
                throw txErr;
              }
            }
          } catch (e) {
            console.warn('[SQLite Insert Error]', e.message);
          }
        }

        dbLogAuditEvent(authUser, 'SESSION_CREATED', `Created session "${session.title}" (${session.id})`, session.id, 'SESSION');
        if (!assignedAll) {
          dbLogAuditEvent(authUser, 'SESSION_STAFF_ASSIGNED', `Assigned ${assignedUserIds.length} counter(s) to session ${sessionRow.session_code}`, session.id, 'SESSION');
        }
        return sendJson(201, {
          success: true,
          session: { ...sessionRow, assigned_all: assignedAll, assigned_user_ids: assignedUserIds },
          itemsCount: items.length
        });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: 'Failed to create session: ' + err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: Update Stock Session (Protected + IDOR Enforcement)
    // ------------------------------------------------------------------------
    if (reqUrl.includes('/api/stock/session') && reqMethod === 'PATCH') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser || authUser.role === 'COUNTER') return sendJson(403, { error: 'Forbidden' });

      try {
        const body = await parseJsonBody(req);
        const rawSessionId = body.id || (reqUrl.split('/api/stock/session/')[1] || '').trim();
        const idCheck = validateIdentifier(rawSessionId, 1, 64, 'Session ID');
        if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
        const sessionId = idCheck.value;

        // IDOR & Visibility Rule Verification
        const targetSession = await dbGetSessionById(sessionId);
        if (targetSession) {
          const ownership = verifySessionOwnership(authUser, targetSession, 'UPDATE');
          if (!ownership.allowed) {
            logSecurityEvent('IDOR_PREVENTED', `${authUser.username} attempted unauthorized session update on ${sessionId}`, req);
            return sendJson(ownership.statusCode, { error: ownership.error });
          }
        }
        if (body.count_type !== undefined) {
          const visPerm = verifySessionVisibilityPermission(authUser, targetSession, body.count_type);
          if (!visPerm.allowed) {
            logSecurityEvent('VISIBILITY_FORBIDDEN', `${authUser.username} attempted unauthorized visibility update on ${sessionId}`, req);
            return sendJson(visPerm.statusCode, { error: visPerm.error });
          }
        }

        const updateFields = {};
        if (body.status !== undefined) {
          const statusCheck = validateEnum(body.status, ['PLANNED', 'ACTIVE', 'PAUSED', 'CLOSED', 'LOCKED', 'COMPLETED', 'ARCHIVED'], 'Status');
          if (!statusCheck.valid) return sendJson(400, { error: statusCheck.error });
          if (statusCheck.value === 'ACTIVE' && targetSession && isSessionFirstCountFrozen(targetSession)) {
            return sendJson(409, { error: 'First count is frozen for reconciliation. Counting session cannot be unlocked.' });
          }
          updateFields.status = statusCheck.value;
        }
        if (body.count_type !== undefined) updateFields.count_type = toDbCountType(body.count_type);
        if (body.title !== undefined) {
          const titleCheck = validateAndSanitizeInput('SESSION_TITLE', body.title, { required: true });
          if (!titleCheck.valid) return sendJson(400, { error: titleCheck.error });
          updateFields.title = titleCheck.value;
        }
        if (body.executive_report_approved !== undefined) {
          if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
            return sendJson(403, { error: 'Forbidden: Only Admin or Manager can approve Executive report export.' });
          }
          updateFields.executive_report_approved = Boolean(body.executive_report_approved);
        }
        if (body.reconciliation_tolerance !== undefined) {
          if (authUser.role !== 'ADMIN' && authUser.role !== 'MANAGER') {
            return sendJson(403, { error: 'Forbidden: Only Admin or Manager can change reconciliation tolerance.' });
          }
          const tolCheck = validatePositiveNumber(body.reconciliation_tolerance, 1000000, true);
          if (!tolCheck.valid) return sendJson(400, { error: tolCheck.error });
          updateFields.reconciliation_tolerance = tolCheck.value;
        }
        if (body.recount_show_qtys !== undefined) {
          if (
            targetSession &&
            isStrictBlindMode(targetSession.count_type) &&
            !isSessionFirstCountFrozen(targetSession) &&
            authUser.role !== 'ADMIN' &&
            authUser.role !== 'MANAGER'
          ) {
            return sendJson(403, { error: 'Forbidden: Only Administrators or Managers can reveal quantities while Strict Blind is active before reconciliation starts.' });
          }
          updateFields.recount_show_qtys = (body.recount_show_qtys === true || body.recount_show_qtys === 1 || body.recount_show_qtys === '1' || body.recount_show_qtys === 'true');
        }
        const patchStaffCheck = validateSessionStaffAssignmentPayload(body.assigned_all, body.assigned_user_ids, targetSession);
        if (!patchStaffCheck.valid) return sendJson(400, { error: patchStaffCheck.error });
        if (patchStaffCheck.touched) {
          updateFields.assigned_all = patchStaffCheck.assigned_all;
          updateFields.assigned_user_ids = patchStaffCheck.assigned_user_ids;
        }
        if (body.status === 'CLOSED' || body.status === 'LOCKED') updateFields.closed_at = new Date().toISOString();
        if (body.status === 'ACTIVE') updateFields.closed_at = null;

        if (SUPABASE_HOST && SUPABASE_SECRET_KEY && Object.keys(updateFields).length > 0) {
          const coreFields = {};
          const reconFields = {};
          const staffFields = {};
          for (const [k, v] of Object.entries(updateFields)) {
            if (k === 'executive_report_approved' || k === 'reconciliation_tolerance') reconFields[k] = v;
            else if (k === 'assigned_all' || k === 'assigned_user_ids' || k === 'recount_show_qtys') staffFields[k] = v;
            else coreFields[k] = v;
          }
          if (Object.keys(coreFields).length > 0) {
            await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', coreFields);
          }
          if (Object.keys(reconFields).length > 0) {
            await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', reconFields).catch(() => { });
          }
          if (Object.keys(staffFields).length > 0) {
            const staffPatchRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', staffFields);
            if (staffPatchRes && staffPatchRes.status >= 400 && isSupabaseMissingSchema(staffPatchRes)) {
              const migHint = staffFields.recount_show_qtys !== undefined
                ? 'database/migrations/20261217_recount_qty_visibility_supabase.sql'
                : 'database/migrations/20261217_session_staff_assignment_supabase.sql';
              return sendJson(503, {
                error: `Session visibility / staff columns are not yet initialized in Supabase. Run ${migHint} first.`
              });
            }
          }
        }

        if (sqliteDb && Object.keys(updateFields).length > 0) {
          const sqliteFields = { ...updateFields };
          if (sqliteFields.executive_report_approved !== undefined) {
            sqliteFields.executive_report_approved = sqliteFields.executive_report_approved ? 1 : 0;
          }
          if (sqliteFields.assigned_all !== undefined) {
            sqliteFields.assigned_all = sqliteFields.assigned_all ? 1 : 0;
          }
          if (sqliteFields.assigned_user_ids !== undefined) {
            sqliteFields.assigned_user_ids = JSON.stringify(sqliteFields.assigned_user_ids);
          }
          if (sqliteFields.recount_show_qtys !== undefined) {
            sqliteFields.recount_show_qtys = sqliteFields.recount_show_qtys ? 1 : 0;
          }
          const sets = Object.keys(sqliteFields).map(k => `${k} = @${k}`).join(', ');
          sqliteDb.prepare(`UPDATE count_sessions SET ${sets} WHERE id = @id`).run({ ...sqliteFields, id: sessionId });
        }

        const auditAction = body.recount_show_qtys !== undefined
          ? 'RECOUNT_VISIBILITY_UPDATED'
          : ((body.assigned_all !== undefined || body.assigned_user_ids !== undefined)
            ? 'SESSION_STAFF_ASSIGNED'
            : (body.executive_report_approved !== undefined ? 'EXECUTIVE_EXPORT_APPROVAL' : 'SESSION_UPDATED'));
        const auditDetail = auditAction === 'RECOUNT_VISIBILITY_UPDATED'
          ? `Session ${sessionId} recount counter quantity visibility set to ${updateFields.recount_show_qtys ? 'VISIBLE (System & 1st Count Qty)' : 'BLIND (Hidden)'} by ${authUser.username}`
          : (auditAction === 'SESSION_STAFF_ASSIGNED'
            ? `Session ${sessionId} staff assignment updated (${updateFields.assigned_all ? 'Assign All' : (updateFields.assigned_user_ids || []).length + ' counter(s)'}) by ${authUser.username}`
            : `Updated session ${sessionId}`);
        dbLogAuditEvent(authUser, auditAction, auditDetail, sessionId, 'SESSION');
        return sendJson(200, { success: true, sessionId, updated: updateFields });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: Delete Stock Session (Protected + IDOR Enforcement)
    // ------------------------------------------------------------------------
    if (reqUrl.includes('/api/stock/session') && reqMethod === 'DELETE') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser || authUser.role === 'COUNTER') return sendJson(403, { error: 'Forbidden' });

      const rawSeg = (reqUrl.split('/api/stock/session/')[1] || '').split('?')[0].trim();
      let rawSessionId = rawSeg;
      try { rawSessionId = decodeURIComponent(rawSeg); } catch (_) { }
      const idCheck = validateIdentifier(rawSessionId, 1, 64, 'Session ID');
      if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
      const sessionId = idCheck.value;
      if (sessionId) {
        // IDOR Verification
        const targetSession = await dbGetSessionById(sessionId);
        if (targetSession) {
          const ownership = verifySessionOwnership(authUser, targetSession, 'DELETE');
          if (!ownership.allowed) {
            logSecurityEvent('IDOR_PREVENTED', `${authUser.username} attempted unauthorized session delete on ${sessionId}`, req);
            return sendJson(ownership.statusCode, { error: ownership.error });
          }
        }

        if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
          await supabaseRequest(`count_entries?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE').catch(() => { });
          await supabaseRequest(`reconciliation_cases?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE').catch(() => { });
          await supabaseRequest(`count_logs?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
          await supabaseRequest(`stock_items?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
          const delSesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
          if (!delSesRes || delSesRes.status < 200 || delSesRes.status >= 300) {
            return sendJson(502, { error: 'Cloud database failed to delete session. Please try again.' });
          }
        }
        if (sqliteDb) {
          try {
            sqliteDb.prepare("DELETE FROM count_entries WHERE session_id = ?").run(sessionId);
            sqliteDb.prepare("DELETE FROM reconciliation_cases WHERE session_id = ?").run(sessionId);
          } catch (_) { }
          try {
            sqliteDb.prepare("DELETE FROM count_logs WHERE session_id = ?").run(sessionId);
            sqliteDb.prepare("DELETE FROM stock_items WHERE session_id = ?").run(sessionId);
            sqliteDb.prepare("DELETE FROM count_sessions WHERE id = ?").run(sessionId);
          } catch (_) { }
        }
        dbLogAuditEvent(authUser, 'SESSION_DELETED', `Deleted session ${sessionId}`, sessionId, 'SESSION');
      }
      return sendJson(200, { success: true, sessionId });
    }

    // ------------------------------------------------------------------------
    // API: Soft Holds for Item Entry (Concurrent Counting Coordination)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/stock/holds' && reqMethod === 'GET') {
      cleanExpiredHolds();
      return sendJson(200, {
        success: true,
        holds: Array.from(activeItemHolds.values()).filter(h => h.expiresAt > Date.now())
      });
    }

    if (reqUrl === '/api/stock/holds' && reqMethod === 'POST') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Authentication required' });

      try {
        const body = await parseJsonBody(req);
        cleanExpiredHolds();

        const action = body.action || 'ACQUIRE';
        const itemId = String(body.itemId || body.item_id || '').trim();

        if (!itemId) {
          return sendJson(400, { error: 'Missing required itemId' });
        }

        if (action === 'RELEASE') {
          const existing = activeItemHolds.get(itemId);
          if (existing) {
            if (existing.userId === authUser.id || authUser.role === 'ADMIN' || body.force) {
              activeItemHolds.delete(itemId);
            }
          }
          return sendJson(200, { success: true, itemId, released: true });
        }

        if (action === 'HEARTBEAT') {
          const existing = activeItemHolds.get(itemId);
          if (existing && existing.userId === authUser.id) {
            existing.expiresAt = Date.now() + 90000;
            return sendJson(200, { success: true, hold: existing });
          }
        }

        // ACQUIRE
        if (authUser.role === 'COUNTER') {
          const holdSessionId = body.session_id ? String(body.session_id).trim() : '';
          let holdSes = holdSessionId ? await dbGetSessionById(holdSessionId) : null;
          if (!holdSes) {
            const holdItem = await dbGetItemById(itemId);
            if (holdItem && holdItem.session_id) holdSes = await dbGetSessionById(holdItem.session_id);
          }
          if (holdSes && !isCounterAssignedToSession(authUser, holdSes)) {
            return sendJson(403, { error: 'Forbidden: You are not assigned to this counting session.' });
          }
        }
        const now = Date.now();
        const existing = activeItemHolds.get(itemId);
        const isConflict = existing && existing.userId !== authUser.id && existing.expiresAt > now;

        if (isConflict && !body.forceTakeOver) {
          return sendJson(409, {
            success: false,
            conflict: true,
            message: `${existing.operatorName} is currently performing a count on this item`,
            hold: existing
          });
        }

        const hold = {
          itemId,
          sku: body.sku || '',
          userId: authUser.id,
          username: authUser.username,
          operatorName: authUser.full_name || authUser.username,
          heldAt: now,
          expiresAt: now + 90000
        };

        activeItemHolds.set(itemId, hold);
        return sendJson(200, { success: true, hold });
      } catch (err) {
        return sendJson(400, { error: 'Invalid JSON request' });
      }
    }

    // ------------------------------------------------------------------------
    // API: Record Stock Count (Protected + Session Status Verification)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/stock/count' && reqMethod === 'POST') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Authentication required' });

      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) {
          return sendJson(400, { error: 'Malicious payload rejected by security filter' });
        }

        const skuCheck = validateAndSanitizeInput('SKU', body.sku, { required: true });
        if (!skuCheck.valid) return sendJson(400, { error: skuCheck.error });
        const sku = skuCheck.value;

        const qtyCheck = validatePositiveNumber(body.counted_qty, 10000000, true);
        if (!qtyCheck.valid) return sendJson(400, { error: qtyCheck.error });
        const qty = qtyCheck.value;

        const locCheck = validateAndSanitizeInput('LOCATION', body.location || '');
        if (!locCheck.valid) return sendJson(400, { error: locCheck.error });
        const location = locCheck.value;

        const sesCheck = validateIdentifier(body.session_id, 1, 64, 'Session ID');
        if (!sesCheck.valid) return sendJson(400, { error: sesCheck.error });
        const sessionId = sesCheck.value;

        const rawBatch = sanitizeString(body.batch_no || '', 64);
        if (checkMaliciousInput(rawBatch)) {
          return sendJson(400, { error: 'Malicious characters detected in batch number' });
        }
        const batchNo = rawBatch;

        const rawItemName = sanitizeString(body.item_name || '', 128);
        if (checkMaliciousInput(rawItemName)) {
          return sendJson(400, { error: 'Malicious characters detected in item name' });
        }
        const itemName = rawItemName;

        const uom = sanitizeString(body.uom || 'PCS', 16).toUpperCase();
        const mode = body.mode === 'REPLACE' ? 'REPLACE' : 'ADD';

        // Verify target session is active
        const targetSession = await dbGetSessionById(sessionId);
        const countCheck = verifyCountSubmission(authUser, targetSession);
        if (!countCheck.allowed) {
          logSecurityEvent('COUNT_REJECTED', countCheck.error, req);
          return sendJson(countCheck.statusCode, { error: countCheck.error });
        }

        const rawItemId = sanitizeString(body.item_id || body.itemId || '', 96);
        if (checkMaliciousInput(rawItemId)) {
          return sendJson(400, { error: 'Malicious characters detected in item ID' });
        }
        const hasRemField = body.remarks !== undefined || body.notes !== undefined;
        let cleanRemarks;
        if (hasRemField) {
          const rawRemStr = String(body.remarks !== undefined ? body.remarks : (body.notes !== undefined ? body.notes : '')).trim();
          const remCheck = validateAndSanitizeInput('NOTES', rawRemStr);
          if (!remCheck.valid) return sendJson(400, { error: remCheck.error });
          cleanRemarks = sanitizeFormulaInjection(remCheck.value);
        }
        const result = await dbInsertCountRecord(authUser, sku, qty, batchNo, location, itemName, uom, mode, sessionId, rawItemId || null, cleanRemarks, body.update_remarks === true);
        if (result && result.item && result.item.id) activeItemHolds.delete(result.item.id);
        if (body.itemId || body.item_id) activeItemHolds.delete(body.itemId || body.item_id);
        return sendJson(200, { success: true, ...result });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: 'Failed to record count: ' + err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: Edit / Update Stock Item Details (Counters allowed ONLY on Unlisted Items)
    // ------------------------------------------------------------------------
    if ((reqUrl === '/api/stock/item' || reqUrl.startsWith('/api/stock/item/')) && (reqMethod === 'PATCH' || reqMethod === 'PUT')) {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Unauthorized: Authentication required' });

      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) {
          return sendJson(400, { error: 'Malicious payload rejected by security filter' });
        }

        const rawSeg = reqUrl.startsWith('/api/stock/item/') ? (reqUrl.split('/api/stock/item/')[1] || '').split('?')[0].trim() : '';
        let rawItemId = rawSeg || String(body.id || body.item_id || '').trim();
        try { rawItemId = decodeURIComponent(rawItemId); } catch (_) { }
        const idCheck = validateIdentifier(rawItemId, 1, 96, 'Item ID');
        if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
        const itemId = idCheck.value;

        const targetItem = await dbGetItemById(itemId);
        if (!targetItem) return sendJson(404, { error: 'Item not found' });

        const targetSession = targetItem.session_id ? await dbGetSessionById(targetItem.session_id) : null;
        const perm = verifyItemMutationPermission(authUser, targetItem, targetSession, 'EDIT');
        if (!perm.allowed) {
          logSecurityEvent('ITEM_EDIT_FORBIDDEN', `${authUser.username} (${authUser.role}) denied edit on item ${itemId}`, req);
          return sendJson(perm.statusCode, { error: perm.error });
        }

        const now = new Date().toISOString();
        const updateFields = { updated_at: now };

        if (body.sku !== undefined) {
          const skuCheck = validateAndSanitizeInput('SKU', body.sku, { required: true });
          if (!skuCheck.valid) return sendJson(400, { error: skuCheck.error });
          updateFields.sku = skuCheck.value;
        }
        if (body.item_name !== undefined) {
          if (checkMaliciousInput(String(body.item_name))) return sendJson(400, { error: 'Invalid characters in item name' });
          const cleanName = sanitizeString(body.item_name, 128);
          if (!cleanName) return sendJson(400, { error: 'Item Name is required' });
          updateFields.item_name = cleanName;
        }
        if (body.barcode !== undefined) {
          if (checkMaliciousInput(String(body.barcode))) return sendJson(400, { error: 'Invalid characters in barcode' });
          updateFields.barcode = sanitizeString(body.barcode, 64);
        }
        if (body.batch_no !== undefined) {
          if (checkMaliciousInput(String(body.batch_no))) return sendJson(400, { error: 'Invalid characters in batch number' });
          updateFields.batch_no = sanitizeString(body.batch_no, 64);
        }
        if (body.zone_location !== undefined || body.location !== undefined) {
          const locVal = body.zone_location !== undefined ? body.zone_location : body.location;
          const locCheck = validateAndSanitizeInput('LOCATION', locVal || '');
          if (!locCheck.valid) return sendJson(400, { error: locCheck.error });
          updateFields.zone_location = locCheck.value || 'General';
        }
        if (body.uom !== undefined) {
          if (checkMaliciousInput(String(body.uom))) return sendJson(400, { error: 'Invalid characters in UOM' });
          updateFields.uom = sanitizeString(body.uom || 'PCS', 16).toUpperCase();
        }

        let nextSysQty = Number(targetItem.system_qty || 0);
        if (body.system_qty !== undefined && authUser.role === 'ADMIN') {
          const sysCheck = validatePositiveNumber(body.system_qty, 10000000, true);
          if (!sysCheck.valid) return sendJson(400, { error: sysCheck.error });
          nextSysQty = sysCheck.value;
          updateFields.system_qty = nextSysQty;
        }

        let nextCountedQty = Number(targetItem.total_counted_qty || 0);
        const hasCountedUpdate = body.total_counted_qty !== undefined || body.counted_qty !== undefined;
        if (hasCountedUpdate) {
          const rawCountVal = body.total_counted_qty !== undefined ? body.total_counted_qty : body.counted_qty;
          const qtyCheck = validatePositiveNumber(rawCountVal, 10000000, true);
          if (!qtyCheck.valid) return sendJson(400, { error: qtyCheck.error });
          nextCountedQty = qtyCheck.value;
          updateFields.total_counted_qty = nextCountedQty;
        }
        updateFields.variance_qty = Number((nextCountedQty - nextSysQty).toFixed(4));

        const hasRemField = body.remarks !== undefined || body.notes !== undefined;
        let remarkRow = null;
        let cleanRemarks;
        if (hasRemField) {
          const rawRem = String(body.remarks !== undefined ? body.remarks : (body.notes !== undefined ? body.notes : '')).trim();
          const remCheck = validateAndSanitizeInput('NOTES', rawRem);
          if (!remCheck.valid) return sendJson(400, { error: remCheck.error });
          cleanRemarks = sanitizeFormulaInjection(remCheck.value);
          remarkRow = buildItemRemarkAuditRow(authUser, { ...targetItem, ...updateFields }, targetItem.session_id, cleanRemarks, now);
        }

        if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
          const [patchRes, remRes] = await Promise.all([
            supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}`, 'PATCH', updateFields),
            remarkRow ? supabaseRequest('audit_trails', 'POST', remarkRow) : Promise.resolve({ status: 200 })
          ]);
          if (!patchRes || patchRes.status < 200 || patchRes.status >= 300) {
            return sendJson(502, { error: 'Cloud database failed to update item.' });
          }
          if (remarkRow && (!remRes || remRes.status < 200 || remRes.status >= 300)) {
            return sendJson(502, { error: 'Cloud database failed to save item remark.' });
          }
        }

        if (sqliteDb) {
          const sqliteFields = { ...updateFields };
          if (hasRemField) sqliteFields.remarks = cleanRemarks;
          const sets = Object.keys(sqliteFields).map(k => `${k} = @${k}`).join(', ');
          sqliteDb.prepare(`UPDATE stock_items SET ${sets} WHERE id = @id`).run({ ...sqliteFields, id: itemId });
          if (remarkRow) {
            try {
              sqliteDb.prepare(`
                INSERT INTO audit_trails (id, timestamp, user_id, username, role, action, category, details, target, prev_hash, event_hash)
                VALUES (@id, @timestamp, @user_id, @username, @role, @action, @category, @details, @target, @prev_hash, @event_hash)
              `).run(remarkRow);
            } catch (_) { }
          }
        }

        activeItemHolds.delete(itemId);
        const updatedItem = {
          ...targetItem,
          ...updateFields,
          is_verified: true,
          ...(hasRemField ? { remarks: cleanRemarks, notes: cleanRemarks, remark_by: authUser.full_name || authUser.username, remark_at: now } : {})
        };
        dbLogAuditEvent(authUser, targetItem.is_unlisted ? 'UNLISTED_ITEM_UPDATED' : 'ITEM_UPDATED', `Updated item ${updatedItem.sku} (${itemId})`, itemId, 'INVENTORY');
        return sendJson(200, { success: true, item: updatedItem });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: Delete Stock Item (Counters allowed ONLY on Unlisted Items)
    // ------------------------------------------------------------------------
    if ((reqUrl === '/api/stock/item' || reqUrl.startsWith('/api/stock/item/')) && reqMethod === 'DELETE') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) return sendJson(401, { error: 'Unauthorized: Authentication required' });

      try {
        const rawSeg = reqUrl.startsWith('/api/stock/item/') ? (reqUrl.split('/api/stock/item/')[1] || '').split('?')[0].trim() : '';
        const parsedUrl = new URL(req.url, 'http://localhost');
        const qId = parsedUrl.searchParams.get('id') || '';
        let body = {};
        try { body = await parseBody(req); } catch (_) { }
        let rawItemId = rawSeg || qId || String(body.id || body.item_id || '').trim();
        try { rawItemId = decodeURIComponent(rawItemId); } catch (_) { }
        const idCheck = validateIdentifier(rawItemId, 1, 96, 'Item ID');
        if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
        const itemId = idCheck.value;

        const targetItem = await dbGetItemById(itemId);
        if (!targetItem) return sendJson(404, { error: 'Item not found' });

        const targetSession = targetItem.session_id ? await dbGetSessionById(targetItem.session_id) : null;
        const perm = verifyItemMutationPermission(authUser, targetItem, targetSession, 'DELETE');
        if (!perm.allowed) {
          logSecurityEvent('ITEM_DELETE_FORBIDDEN', `${authUser.username} (${authUser.role}) denied delete on item ${itemId}`, req);
          return sendJson(perm.statusCode, { error: perm.error });
        }

        if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
          await supabaseRequest(`count_logs?item_id=eq.${encodeURIComponent(itemId)}`, 'DELETE');
          const delRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}`, 'DELETE');
          if (!delRes || delRes.status < 200 || delRes.status >= 300) {
            return sendJson(502, { error: 'Cloud database failed to delete item. Please try again.' });
          }
        }
        if (sqliteDb) {
          try {
            sqliteDb.prepare("DELETE FROM count_logs WHERE item_id = ?").run(itemId);
            sqliteDb.prepare("DELETE FROM stock_items WHERE id = ?").run(itemId);
          } catch (_) { }
        }

        activeItemHolds.delete(itemId);
        dbLogAuditEvent(authUser, targetItem.is_unlisted ? 'UNLISTED_ITEM_DELETED' : 'ITEM_DELETED', `Deleted item ${targetItem.sku} (${itemId})`, itemId, 'INVENTORY');
        return sendJson(200, { success: true, itemId });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: User Management (Protected + IDOR Enforcement & Rate Limiting)
    // ------------------------------------------------------------------------
    if ((reqUrl === '/api/users' || reqUrl === '/api/auth/users' || reqUrl.startsWith('/api/auth/users/')) && (reqMethod === 'POST' || reqMethod === 'PATCH')) {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) {
        return sendJson(401, { error: 'Authentication required' });
      }

      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) {
          return sendJson(400, { error: 'Malicious payload detected' });
        }

        const action = body.action;

        if (reqMethod === 'PATCH' || action === 'UPDATE') {
          const rawUserId = body.id || body.userId || (reqUrl.split('/api/auth/users/')[1] || '').trim();
          let targetUser = (rawUserId && sqliteDb) ? sqliteDb.prepare("SELECT * FROM users WHERE id = ?").get(rawUserId) : null;
          if (!targetUser && body.username) {
            targetUser = await dbGetUserByUsername(body.username);
          }
          if (!targetUser && rawUserId && sqliteDb) {
            targetUser = sqliteDb.prepare("SELECT * FROM users WHERE username = ?").get(rawUserId);
          }
          if (!targetUser) return sendJson(404, { error: 'User not found' });

          const accessCheck = verifyUserManagementAccess(authUser, targetUser, body.role, 'MODIFY');
          if (!accessCheck.allowed) {
            logSecurityEvent('IDOR_PREVENTED', `${authUser.username} attempted unauthorized modification of user ${targetUser.username}`, req);
            return sendJson(accessCheck.statusCode, { error: accessCheck.error });
          }

          const now = new Date().toISOString();
          const updateFields = { updated_at: now };
          if (body.full_name !== undefined) updateFields.full_name = String(body.full_name).trim();
          if (body.role !== undefined && authUser.role === 'ADMIN') updateFields.role = body.role.toUpperCase();
          if (body.is_active !== undefined && targetUser.id !== 'u-admin' && targetUser.username.toLowerCase() !== 'admin' && targetUser.username.toLowerCase() !== 'chinthaka') updateFields.is_active = Boolean(body.is_active);

          if (body.password) {
            const passCheck = validatePasswordStrength(body.password);
            if (!passCheck.valid) return sendJson(400, { error: passCheck.error });
            const salt = generateSecureSalt(16);
            updateFields.password_salt = salt;
            updateFields.password_hash = await hashPasswordPbkdf2(body.password, salt);
          }

          await supabaseRequest(`stock_users?id=eq.${encodeURIComponent(targetUser.id)}`, 'PATCH', updateFields);

          if (sqliteDb) {
            const sets = [];
            const params = [];
            if (updateFields.full_name !== undefined) { sets.push("full_name = ?"); params.push(updateFields.full_name); }
            if (updateFields.role !== undefined) { sets.push("role = ?"); params.push(updateFields.role); }
            if (updateFields.is_active !== undefined) { sets.push("is_active = ?"); params.push(updateFields.is_active ? 1 : 0); }
            if (updateFields.password_salt) { sets.push("password_salt = ?", "password_hash = ?"); params.push(updateFields.password_salt, updateFields.password_hash); }
            sets.push("updated_at = ?"); params.push(now);
            params.push(targetUser.id);
            sqliteDb.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...params);
          }

          dbLogAuditEvent(authUser, 'USER_MODIFIED', `Updated details for ${targetUser.username}`, targetUser.username, 'USER');
          logSecurityEvent('USER_MODIFIED', `User ${targetUser.username} updated by ${authUser.username}`, req);

          return sendJson(200, { success: true, userId: targetUser.id, updated: updateFields });
        }

        if (action === 'CREATE' || (reqMethod === 'POST' && (reqUrl === '/api/auth/users' || reqUrl.startsWith('/api/auth/users/')) && !action)) {
          // Account creation rate limit
          const creationLimit = accountCreationLimiter.isAllowed(clientIp);
          if (!creationLimit.allowed) {
            logSecurityEvent('ABUSE_ACCOUNT_FLOOD', `Account creation rate limit exceeded by ${clientIp}`, req);
            return sendJson(429, { error: 'Account creation rate limit reached. Please wait.', retryAfter: creationLimit.retryAfter }, { 'Retry-After': String(creationLimit.retryAfter) });
          }

          const userCheck = validateAndSanitizeInput('USERNAME', body.username, { required: true });
          if (!userCheck.valid) return sendJson(400, { error: userCheck.error });
          const username = userCheck.value;

          const nameCheck = validateAndSanitizeInput('FULL_NAME', body.full_name || username, { required: true });
          if (!nameCheck.valid) return sendJson(400, { error: nameCheck.error });
          const fullName = nameCheck.value;

          const roleCheck = validateAndSanitizeInput('ROLE', body.role || 'COUNTER');
          if (!roleCheck.valid) return sendJson(400, { error: roleCheck.error });
          const newRole = roleCheck.value;

          const accessCheck = verifyUserManagementAccess(authUser, null, newRole, 'CREATE');
          if (!accessCheck.allowed) {
            logSecurityEvent('PRIVILEGE_ESCALATION_BLOCKED', `${authUser.username} attempted unauthorized account creation of role ${newRole}`, req);
            return sendJson(accessCheck.statusCode, { error: accessCheck.error });
          }

          const existing = await dbGetUserByUsername(username);
          if (existing) {
            return sendJson(400, { error: 'Username is already taken' });
          }

          const rawPass = body.password || 'counter123';
          const passCheck = validatePasswordStrength(rawPass);
          if (!passCheck.valid) {
            return sendJson(400, { error: passCheck.error });
          }

          const salt = generateSecureSalt(16);
          const hash = await hashPasswordPbkdf2(rawPass, salt);
          const userId = 'u-' + Date.now();
          const now = new Date().toISOString();

          // Sync to Supabase & SQLite
          await supabaseRequest('stock_users', 'POST', {
            id: userId,
            username,
            full_name: fullName,
            role: newRole,
            password_salt: salt,
            password_hash: hash,
            is_active: true,
            created_at: now,
            updated_at: now
          });

          if (sqliteDb) {
            sqliteDb.prepare(`
              INSERT INTO users (id, username, full_name, role, password_salt, password_hash, is_active, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
            `).run(userId, username, fullName, newRole, salt, hash, now, now);
          }

          dbLogAuditEvent(authUser, 'USER_CREATED', `Created user ${username} (${newRole})`, username, 'USER');
          logSecurityEvent('USER_CREATED', `User ${username} (${newRole}) created by ${authUser.username}`, req);

          return sendJson(200, { success: true, user: { id: userId, username, role: newRole } });
        }

        if (action === 'SOFT_REMOVE') {
          const rawUserId = body.userId || body.id;
          const rawUsername = body.username;
          if (rawUserId) {
            const uIdCheck = validateIdentifier(rawUserId, 1, 64, 'User ID');
            if (!uIdCheck.valid) return sendJson(400, { error: uIdCheck.error });
          }
          if (rawUsername) {
            const uNameCheck = validateAndSanitizeInput('USERNAME', rawUsername);
            if (!uNameCheck.valid) return sendJson(400, { error: uNameCheck.error });
          }
          const userId = rawUserId;
          const targetUser = await dbGetUserByUsername(body.username || '') || (sqliteDb ? sqliteDb.prepare("SELECT * FROM users WHERE id = ?").get(userId) : null);
          if (!targetUser) return sendJson(404, { error: 'User not found' });

          // IDOR Check
          const accessCheck = verifyUserManagementAccess(authUser, targetUser, targetUser.role, 'DEACTIVATE');
          if (!accessCheck.allowed) {
            logSecurityEvent('IDOR_PREVENTED', `${authUser.username} attempted unauthorized deactivation of user ${targetUser.username}`, req);
            return sendJson(accessCheck.statusCode, { error: accessCheck.error });
          }

          const newActive = !targetUser.is_active;

          // Update Supabase & SQLite
          await supabaseRequest(`stock_users?id=eq.${encodeURIComponent(targetUser.id)}`, 'PATCH', {
            is_active: newActive,
            updated_at: new Date().toISOString()
          });

          if (sqliteDb) {
            sqliteDb.prepare("UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?").run(newActive ? 1 : 0, new Date().toISOString(), targetUser.id);
          }

          dbLogAuditEvent(authUser, newActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED', `Toggled active state for ${targetUser.username}`, targetUser.username, 'USER');
          logSecurityEvent('USER_STATE_TOGGLED', `User ${targetUser.username} active status set to ${newActive}`, req);

          return sendJson(200, { success: true, is_active: newActive });
        }

        return sendJson(400, { error: 'Unknown user action' });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: AI Generation Requests (Protected + Dedicated AI Rate Limiting)
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/ai/generate' && reqMethod === 'POST') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser) {
        return sendJson(401, { error: 'Authentication required for AI generation requests' });
      }

      // Dedicated AI generation rate limiter
      const aiLimit = aiGenerationLimiter.isAllowed(authUser.id || clientIp);
      if (!aiLimit.allowed) {
        logSecurityEvent('ABUSE_AI_RATE_LIMIT', `AI rate limit exceeded by ${authUser.username}`, req);
        return sendJson(429, {
          error: 'AI generation request limit reached. Please wait before requesting additional AI insights.',
          retryAfter: aiLimit.retryAfter
        }, { 'Retry-After': String(aiLimit.retryAfter) });
      }

      try {
        const body = await parseJsonBody(req);
        if (deepScanPayload(body)) {
          return sendJson(400, { error: 'Malicious payload detected' });
        }

        const requestType = String(body.type || 'VARIANCE_ANALYSIS').toUpperCase();
        const sessionId = String(body.session_id || '').trim();

        // RBAC Enforcement: Floor counters are strictly restricted from variance analyses
        if (authUser.role === 'COUNTER' && requestType === 'VARIANCE_ANALYSIS') {
          return sendJson(403, { error: 'Counters are restricted from viewing AI variance analyses' });
        }

        // Check session ownership
        const session = await dbGetSessionById(sessionId);
        if (session) {
          const ownership = verifySessionOwnership(authUser, session, 'ANALYZE');
          if (!ownership.allowed && authUser.role === 'COUNTER') {
            return sendJson(403, { error: 'Counters are restricted from viewing AI variance analyses' });
          }
        }

        const items = sqliteDb
          ? (sessionId ? sqliteDb.prepare("SELECT * FROM stock_items WHERE session_id = ?").all(sessionId) : sqliteDb.prepare("SELECT * FROM stock_items").all())
          : [];

        const totalItems = items.length;
        const discrepancies = items.filter(it => Math.abs(Number(it.variance_qty)) > 0);
        const criticalDiscrepancies = discrepancies.filter(it => Math.abs(Number(it.variance_qty)) >= 5);

        const aiReport = {
          model: 'Lina-Enterprise-Inventory-Intelligence-Engine-v2',
          requestType,
          generatedAt: new Date().toISOString(),
          requestedBy: authUser.username,
          analysis: {
            totalEvaluatedItems: totalItems,
            discrepancyCount: discrepancies.length,
            criticalDiscrepanciesCount: criticalDiscrepancies.length,
            discrepancyRatePct: totalItems > 0 ? ((discrepancies.length / totalItems) * 100).toFixed(1) : 0,
            riskScore: criticalDiscrepancies.length > 3 ? 'HIGH' : (discrepancies.length > 0 ? 'MODERATE' : 'LOW'),
            recommendations: [
              'Perform secondary blind recount on SKUs with variance threshold > 5%',
              'Verify physical batch expiration dates against warehouse ERP ledger',
              'Lock completed zones to prevent recount duplication'
            ]
          }
        };

        dbLogAuditEvent(authUser, 'AI_ANALYSIS_GENERATED', `Generated AI inventory report (${requestType})`, sessionId || 'ALL', 'AI');
        logSecurityEvent('AI_GENERATION_SUCCESS', `AI analysis (${requestType}) generated for user ${authUser.username}`, req);

        return sendJson(200, { success: true, aiReport });
      } catch (err) {
        logSecurityEvent('API_ERROR', err.message, req);
        return sendJson(500, { error: 'Failed to generate AI analysis: ' + err.message });
      }
    }

    // ------------------------------------------------------------------------
    // API: Audit Trail
    // ------------------------------------------------------------------------
    if (reqUrl === '/api/audit' && reqMethod === 'GET') {
      const authUser = getAuthenticatedUser(req);
      if (!authUser || authUser.role === 'COUNTER') {
        return sendJson(403, { error: 'Audit trail access restricted to Supervisors and Administrators' });
      }

      const scrapeLimit = dataScrapingLimiter.isAllowed(authUser.id || clientIp);
      if (!scrapeLimit.allowed) {
        return sendJson(429, { error: 'Audit log query rate limit exceeded.', retryAfter: scrapeLimit.retryAfter }, { 'Retry-After': String(scrapeLimit.retryAfter) });
      }

      let queryLimit = 2000;
      if (parsedUrl) {
        const rawLimit = parsedUrl.searchParams.get('limit');
        if (rawLimit) {
          const numLimit = parseInt(rawLimit, 10);
          if (Number.isFinite(numLimit) && numLimit > 0 && numLimit <= 2000) {
            queryLimit = numLimit;
          } else {
            return sendJson(400, { error: 'Invalid query limit: must be a positive integer <= 2000' });
          }
        }
      }

      const sbAuditRes = await supabaseRequestAll(`audit_trails?select=*&order=timestamp.desc,id.asc`, { maxRows: queryLimit });
      if (sbAuditRes && sbAuditRes.status === 200) {
        return sendJson(200, { audit_trails: sbAuditRes.data });
      }

      const trails = sqliteDb ? sqliteDb.prepare(`SELECT * FROM audit_trails ORDER BY timestamp DESC LIMIT ${queryLimit}`).all() : [];
      return sendJson(200, { audit_trails: trails });
    }

    // ------------------------------------------------------------------------
    // API: Reconciliation & Blind Recount Engine
    // ------------------------------------------------------------------------
    const handledRecon = await handleReconciliationRequest({
      req,
      res,
      sendJson,
      parseBody: parseJsonBody,
      authUser: getAuthenticatedUser(req),
      clientIp,
      reqUrl,
      reqMethod,
      parsedUrl,
      store: reconStore
    });
    if (handledRecon) return;

    return sendJson(404, { error: 'API endpoint not found' });
  }

  // ==========================================
  // STATIC ASSET SERVING WITH PATH TRAVERSAL DEFENSE
  // ==========================================
  let reqPath = decodeURI(reqUrl);
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

  const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.resolve(ROOT, '.' + safePath);

  if (!filePath.startsWith(ROOT)) {
    logSecurityEvent('PATH_TRAVERSAL_BLOCKED', `Path traversal attempt on: ${reqUrl}`, req);
    res.writeHead(403, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
    return res.end('403 Forbidden');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      if (!path.extname(reqPath)) {
        const indexPath = path.join(ROOT, 'index.html');
        return fs.readFile(indexPath, (err2, content) => {
          if (err2) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
            return res.end('404 Not Found');
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'SAMEORIGIN',
            'Referrer-Policy': 'strict-origin-when-cross-origin'
          });
          res.end(content);
        });
      }
      const notFoundPage = path.join(ROOT, '404.html');
      if (fs.existsSync(notFoundPage) && String(req.headers.accept || '').includes('text/html')) {
        return fs.readFile(notFoundPage, (err404, html404) => {
          if (err404) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
            return res.end('404 Not Found: ' + reqPath);
          }
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          return res.end(html404);
        });
      }
      res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
      return res.end('404 Not Found: ' + reqPath);
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "default-src 'self' data: blob: https:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https://*.supabase.co wss://*.supabase.co ws: wss:; object-src 'none'; base-uri 'self';"
    });

    fs.createReadStream(filePath).pipe(res);
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('\n  ======================================================');
    console.log('  \x1b[36m%s\x1b[0m', '  Lina Manufacturing · Central Stock Count System');
    console.log('  \x1b[32m%s\x1b[0m', `  [CONNECTED] Supabase Cloud: ${SUPABASE_URL}`);
    console.log('  \x1b[32m%s\x1b[0m', `  [ACTIVE] Local SQLite Engine: ${sqliteDb ? 'ONLINE' : 'OFFLINE'}`);
    console.log('  \x1b[32m%s\x1b[0m', '  [ACTIVE] Multi-Tier Rate Limiting & IDOR Engine: ONLINE');
    console.log('  ======================================================');
    console.log(`  Local URL:   \x1b[32mhttp://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/\x1b[0m`);
    console.log(`  Health API:  \x1b[33mhttp://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/api/health\x1b[0m`);
    console.log(`  Stock API:   \x1b[33mhttp://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/api/stock/db\x1b[0m`);
    console.log('  ======================================================\n');
  });
}

function handler(req, res) {
  server.emit('request', req, res);
}
Object.assign(handler, server);
handler.listen = (...args) => server.listen(...args);
handler.close = (...args) => server.close(...args);
handler.on = (...args) => server.on(...args);
handler.once = (...args) => server.once(...args);
Object.defineProperty(handler, 'listening', {
  get: () => server.listening,
  configurable: true,
  enumerable: true
});

module.exports = handler;

