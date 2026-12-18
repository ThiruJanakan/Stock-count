/**
 * Lina Manufacturing · Reconciliation & Blind Recount HTTP Route Handler + Persistence Adapter
 * Shared by both dev-server.js (SQLite + Supabase Hybrid) and api/index.js (Vercel + Supabase).
 */

const crypto = require('crypto');
const {
  validateIdentifier,
  validatePositiveNumber,
  validateEnum,
  sanitizeString,
  sanitizeFormulaInjection,
  checkMaliciousInput,
  checkScriptInjection,
  deepScanPayload,
  verifyReconciliationPermission,
  parseAssignedUserIds,
  getCaseAssignedUserIds,
  isUserAssignedToCase,
  isCounterAssignedToSession,
  logSecurityEvent,
  dataScrapingLimiter
} = require('./security');

const {
  RECONCILIATION_REASONS,
  REASON_LABEL_BY_CODE,
  isSessionFirstCountFrozen,
  sanitizeReconciliationCaseForRole,
  sanitizeCountEntryForRole,
  buildMyRecountTasksForUser,
  resolveItemFirstCountInfo,
  computeRecountComparison,
  validateCloseDecisionPayload,
  isSameUserAsFirstCounter,
  computeReconciliationSummary,
  filterReconciliationCases,
  buildPowerBiReconciliationExportData,
  buildPowerBiReconciliationCsv,
  buildPowerBiReconciliationWorkbookBuffer,
  buildReconciliationAuditEntry
} = require('./reconciliation');

function normalizeBoolean(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function normalizeSessionRow(s) {
  if (!s) return null;
  const hasAssignedAll = s.assigned_all !== undefined && s.assigned_all !== null;
  return {
    ...s,
    executive_report_approved: normalizeBoolean(s.executive_report_approved),
    first_count_frozen: normalizeBoolean(s.first_count_frozen),
    reconciliation_force_completed: normalizeBoolean(s.reconciliation_force_completed),
    reconciliation_status: s.reconciliation_status || 'NOT_STARTED',
    reconciliation_tolerance: Number(s.reconciliation_tolerance || 0),
    assigned_all: hasAssignedAll ? normalizeBoolean(s.assigned_all) : true,
    assigned_user_ids: parseAssignedUserIds(s.assigned_user_ids),
    recount_show_qtys: normalizeBoolean(s.recount_show_qtys)
  };
}

function normalizeCaseRow(c) {
  if (!c) return null;
  const assignedIds = getCaseAssignedUserIds(c);
  return {
    ...c,
    assigned_to_user_id: c.assigned_to_user_id || assignedIds[0] || null,
    assigned_to_user_ids: assignedIds,
    book_qty_snapshot: Number(c.book_qty_snapshot || 0),
    first_count_qty_snapshot: (c.first_count_qty_snapshot !== null && c.first_count_qty_snapshot !== undefined && c.first_count_qty_snapshot !== '')
      ? Number(c.first_count_qty_snapshot) : null,
    first_variance: Number(c.first_variance || 0),
    recount_qty: (c.recount_qty !== null && c.recount_qty !== undefined && c.recount_qty !== '')
      ? Number(c.recount_qty) : null,
    final_count_qty: (c.final_count_qty !== null && c.final_count_qty !== undefined && c.final_count_qty !== '')
      ? Number(c.final_count_qty) : null,
    final_accepted_qty: (c.final_accepted_qty !== null && c.final_accepted_qty !== undefined && c.final_accepted_qty !== '')
      ? Number(c.final_accepted_qty) : null,
    same_counter_override: normalizeBoolean(c.same_counter_override)
  };
}

function normalizeEntryRow(e) {
  if (!e) return null;
  return {
    ...e,
    counted_qty: Number(e.counted_qty || 0),
    is_voided: normalizeBoolean(e.is_voided)
  };
}

function isSupabaseMissingSchema(res) {
  if (!res) return false;
  const msg = typeof res.data === 'string'
    ? res.data
    : (res.data && (res.data.message || res.data.hint || res.data.code || JSON.stringify(res.data))) || '';
  return res.status === 404 ||
    msg.includes('PGRST205') ||
    msg.includes('PGRST204') ||
    msg.includes('Could not find the table') ||
    msg.includes('does not exist');
}

/**
 * Creates a hybrid persistence store that works cleanly with:
 * - Local SQLite only (offline or tests)
 * - Supabase only (Vercel serverless)
 * - Hybrid Supabase + SQLite (dev-server.js)
 */
function createReconciliationStore({ supabaseRequest, supabaseRequestAll, sqliteDb, hasSupabase }) {
  const sbEnabled = () => Boolean(hasSupabase && hasSupabase());

  async function safeSupabasePatch(pathWithQuery, fields) {
    if (!sbEnabled()) return null;
    const res = await supabaseRequest(pathWithQuery, 'PATCH', fields);
    if (res && res.status === 400 && isSupabaseMissingSchema(res)) {
      return { status: 400, schemaMissing: true, data: res.data };
    }
    return res;
  }

  async function getAllUsers() {
    if (sbEnabled()) {
      const sbRes = await supabaseRequestAll('stock_users?select=id,username,full_name,role,is_active&order=id.asc');
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return sbRes.data.map(u => ({ ...u, is_active: normalizeBoolean(u.is_active) }));
      }
    }
    if (sqliteDb) {
      return sqliteDb.prepare('SELECT id, username, full_name, role, is_active FROM users ORDER BY id ASC').all()
        .map(u => ({ ...u, is_active: normalizeBoolean(u.is_active) }));
    }
    return [];
  }

  async function getUserById(userId) {
    if (!userId) return null;
    if (sbEnabled()) {
      const sbRes = await supabaseRequest(`stock_users?id=eq.${encodeURIComponent(userId)}&select=id,username,full_name,role,is_active`);
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data[0]) {
        const u = sbRes.data[0];
        return { ...u, is_active: normalizeBoolean(u.is_active) };
      }
    }
    if (sqliteDb) {
      const u = sqliteDb.prepare('SELECT id, username, full_name, role, is_active FROM users WHERE id = ?').get(userId);
      if (u) return { ...u, is_active: normalizeBoolean(u.is_active) };
    }
    return null;
  }

  async function getUsersByIds(userIds = []) {
    const cleanIds = Array.from(new Set((Array.isArray(userIds) ? userIds : []).map(v => String(v || '').trim()).filter(Boolean)));
    if (cleanIds.length === 0) return [];
    if (cleanIds.length === 1) {
      const one = await getUserById(cleanIds[0]);
      return one ? [one] : [];
    }
    if (sbEnabled()) {
      const results = [];
      const chunkSize = 150;
      for (let i = 0; i < cleanIds.length; i += chunkSize) {
        const chunk = cleanIds.slice(i, i + chunkSize);
        const inList = chunk.map(id => encodeURIComponent(id)).join(',');
        const sbRes = await supabaseRequest(`stock_users?id=in.(${inList})&select=id,username,full_name,role,is_active`);
        if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
          sbRes.data.forEach(u => results.push({ ...u, is_active: normalizeBoolean(u.is_active) }));
        }
      }
      if (results.length > 0) return results;
    }
    if (sqliteDb) {
      const placeholders = cleanIds.map(() => '?').join(',');
      return sqliteDb.prepare(`SELECT id, username, full_name, role, is_active FROM users WHERE id IN (${placeholders})`).all(...cleanIds)
        .map(u => ({ ...u, is_active: normalizeBoolean(u.is_active) }));
    }
    return [];
  }

  async function getAllSessions() {
    if (sbEnabled()) {
      const sbRes = await supabaseRequestAll('count_sessions?select=*&order=created_at.desc,id.asc');
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return sbRes.data.map(normalizeSessionRow);
      }
    }
    if (sqliteDb) {
      return sqliteDb.prepare('SELECT * FROM count_sessions ORDER BY created_at DESC, id ASC').all().map(normalizeSessionRow);
    }
    return [];
  }

  async function getSessionById(sessionId) {
    if (!sessionId) return null;
    if (sbEnabled()) {
      const sbRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}&select=*`);
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data[0]) {
        return normalizeSessionRow(sbRes.data[0]);
      }
    }
    if (sqliteDb) {
      const row = sqliteDb.prepare('SELECT * FROM count_sessions WHERE id = ?').get(sessionId);
      if (row) return normalizeSessionRow(row);
    }
    return null;
  }

  async function updateSession(sessionId, fields) {
    if (sbEnabled()) {
      await safeSupabasePatch(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, fields);
    }
    if (sqliteDb && Object.keys(fields).length > 0) {
      const sqlFields = {};
      for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'boolean') sqlFields[k] = v ? 1 : 0;
        else sqlFields[k] = v;
      }
      const sets = Object.keys(sqlFields).map(k => `${k} = @${k}`).join(', ');
      sqliteDb.prepare(`UPDATE count_sessions SET ${sets} WHERE id = @id`).run({ ...sqlFields, id: sessionId });
    }
  }

  async function getItemsBySession(sessionId) {
    if (sbEnabled()) {
      const q = sessionId && sessionId !== 'ALL'
        ? `stock_items?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=sku.asc,id.asc`
        : 'stock_items?select=*&order=sku.asc,id.asc';
      const sbRes = await supabaseRequestAll(q, { maxRows: 50000 });
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return sbRes.data.map(i => ({
          ...i,
          system_qty: Number(i.system_qty || 0),
          total_counted_qty: Number(i.total_counted_qty || 0),
          variance_qty: Number(i.variance_qty || 0),
          is_unlisted: normalizeBoolean(i.is_unlisted),
          is_verified: normalizeBoolean(i.is_verified),
          first_count_frozen: normalizeBoolean(i.first_count_frozen)
        }));
      }
    }
    if (sqliteDb) {
      const rows = (sessionId && sessionId !== 'ALL')
        ? sqliteDb.prepare('SELECT * FROM stock_items WHERE session_id = ? ORDER BY sku ASC, id ASC').all(sessionId)
        : sqliteDb.prepare('SELECT * FROM stock_items ORDER BY sku ASC, id ASC').all();
      return rows.map(i => ({
        ...i,
        system_qty: Number(i.system_qty || 0),
        total_counted_qty: Number(i.total_counted_qty || 0),
        variance_qty: Number(i.variance_qty || 0),
        is_unlisted: normalizeBoolean(i.is_unlisted),
        is_verified: normalizeBoolean(i.is_verified),
        first_count_frozen: normalizeBoolean(i.first_count_frozen)
      }));
    }
    return [];
  }

  async function getLogsBySession(sessionId) {
    if (sbEnabled()) {
      const q = sessionId && sessionId !== 'ALL'
        ? `count_logs?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=timestamp.desc,id.asc`
        : 'count_logs?select=*&order=timestamp.desc,id.asc';
      const sbRes = await supabaseRequestAll(q, { maxRows: 10000 });
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return sbRes.data;
      }
    }
    if (sqliteDb) {
      return (sessionId && sessionId !== 'ALL')
        ? sqliteDb.prepare('SELECT * FROM count_logs WHERE session_id = ? ORDER BY timestamp DESC, id ASC').all(sessionId)
        : sqliteDb.prepare('SELECT * FROM count_logs ORDER BY timestamp DESC, id ASC LIMIT 10000').all();
    }
    return [];
  }

  async function freezeItemFirstCount(itemId, fields) {
    if (sbEnabled()) {
      await safeSupabasePatch(`stock_items?id=eq.${encodeURIComponent(itemId)}`, fields);
    }
    if (sqliteDb) {
      const sqlFields = {
        first_counted_qty: fields.first_counted_qty,
        first_counted_by: fields.first_counted_by || '',
        first_counted_at: fields.first_counted_at || null,
        first_count_frozen: fields.first_count_frozen ? 1 : 0,
        is_verified: fields.is_verified ? 1 : 0
      };
      sqliteDb.prepare(`
        UPDATE stock_items
        SET first_counted_qty = @first_counted_qty,
            first_counted_by = @first_counted_by,
            first_counted_at = @first_counted_at,
            first_count_frozen = @first_count_frozen,
            is_verified = CASE WHEN is_verified = 1 THEN 1 ELSE @is_verified END
        WHERE id = @id
      `).run({ ...sqlFields, id: itemId });
    }
  }

  async function freezeItemsBatch(sessionId, freezeUpdates) {
    if (!Array.isArray(freezeUpdates) || freezeUpdates.length === 0) return;

    if (sbEnabled()) {
      // 1. Single round-trip session-wide freeze lock
      await safeSupabasePatch(
        `stock_items?session_id=eq.${encodeURIComponent(sessionId)}&first_count_frozen=eq.false`,
        { first_count_frozen: true }
      );

      // 2. Bulk upsert first-count snapshot fields in 200-row chunks (avoids N sequential HTTP calls & 503 timeouts)
      const upsertRows = freezeUpdates.map(u => {
        const it = u.item;
        const f = u.fields;
        return {
          id: it.id,
          session_id: it.session_id || sessionId,
          sku: String(it.sku || ''),
          item_name: String(it.item_name || ''),
          barcode: it.barcode || '',
          batch_no: it.batch_no || '',
          expiry_date: it.expiry_date || null,
          zone_location: it.zone_location || 'General',
          system_qty: Number(it.system_qty || 0),
          total_counted_qty: Number(it.total_counted_qty || 0),
          variance_qty: Number(it.variance_qty || 0),
          uom: it.uom || 'PCS',
          is_unlisted: Boolean(it.is_unlisted),
          is_verified: Boolean(it.is_verified || f.is_verified),
          first_counted_qty: f.first_counted_qty,
          first_counted_by: f.first_counted_by || '',
          first_counted_at: f.first_counted_at || null,
          first_count_frozen: true
        };
      });

      let bulkOk = true;
      const chunkSize = 200;
      for (let i = 0; i < upsertRows.length; i += chunkSize) {
        const chunk = upsertRows.slice(i, i + chunkSize);
        const res = await supabaseRequest(
          'stock_items?on_conflict=id',
          'POST',
          chunk,
          { 'Prefer': 'resolution=merge-duplicates,return=minimal' }
        );
        if (!res || res.status < 200 || res.status >= 300) {
          bulkOk = false;
          break;
        }
      }

      // Fallback concurrent worker pool if bulk upsert was rejected
      if (!bulkOk) {
        const countedOnly = freezeUpdates.filter(u => u.fields.is_verified || u.fields.first_counted_qty !== null);
        const concurrency = 20;
        let idx = 0;
        async function worker() {
          while (idx < countedOnly.length) {
            const cur = countedOnly[idx++];
            await safeSupabasePatch(`stock_items?id=eq.${encodeURIComponent(cur.item.id)}`, cur.fields);
          }
        }
        await Promise.all(Array.from({ length: Math.min(concurrency, countedOnly.length || 1) }, () => worker()));
      }
    }

    if (sqliteDb) {
      const stmt = sqliteDb.prepare(`
        UPDATE stock_items
        SET first_counted_qty = @first_counted_qty,
            first_counted_by = @first_counted_by,
            first_counted_at = @first_counted_at,
            first_count_frozen = 1,
            is_verified = CASE WHEN is_verified = 1 THEN 1 ELSE @is_verified END
        WHERE id = @id
      `);
      sqliteDb.exec('BEGIN');
      try {
        for (const u of freezeUpdates) {
          stmt.run({
            id: u.item.id,
            first_counted_qty: u.fields.first_counted_qty,
            first_counted_by: u.fields.first_counted_by || '',
            first_counted_at: u.fields.first_counted_at || null,
            is_verified: u.fields.is_verified ? 1 : 0
          });
        }
        sqliteDb.exec('COMMIT');
      } catch (txErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
        throw txErr;
      }
    }
  }

  async function getCasesBySession(sessionId, { excludeClosed = false } = {}) {
    if (sbEnabled()) {
      const filters = [];
      if (sessionId && sessionId !== 'ALL') filters.push(`session_id=eq.${encodeURIComponent(sessionId)}`);
      if (excludeClosed) filters.push('status=neq.CLOSED');
      const filterStr = filters.length > 0 ? `${filters.join('&')}&` : '';
      const q = `reconciliation_cases?${filterStr}select=*&order=created_at.asc,id.asc`;
      const sbRes = await supabaseRequestAll(q, { maxRows: 50000 });
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return { rows: sbRes.data.map(normalizeCaseRow), schemaMissing: false };
      }
      if (isSupabaseMissingSchema(sbRes)) {
        if (sqliteDb) {
          const whereParts = [];
          const params = [];
          if (sessionId && sessionId !== 'ALL') {
            whereParts.push('session_id = ?');
            params.push(sessionId);
          }
          if (excludeClosed) {
            whereParts.push("status <> 'CLOSED'");
          }
          const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')} ` : '';
          const rows = sqliteDb.prepare(`SELECT * FROM reconciliation_cases ${whereSql}ORDER BY created_at ASC, id ASC`).all(...params);
          return { rows: rows.map(normalizeCaseRow), schemaMissing: false };
        }
        return { rows: [], schemaMissing: true };
      }
    }
    if (sqliteDb) {
      const whereParts = [];
      const params = [];
      if (sessionId && sessionId !== 'ALL') {
        whereParts.push('session_id = ?');
        params.push(sessionId);
      }
      if (excludeClosed) {
        whereParts.push("status <> 'CLOSED'");
      }
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')} ` : '';
      const rows = sqliteDb.prepare(`SELECT * FROM reconciliation_cases ${whereSql}ORDER BY created_at ASC, id ASC`).all(...params);
      return { rows: rows.map(normalizeCaseRow), schemaMissing: false };
    }
    return { rows: [], schemaMissing: false };
  }

  async function getCaseById(caseId) {
    if (!caseId) return { row: null, schemaMissing: false };
    if (sbEnabled()) {
      const sbRes = await supabaseRequest(`reconciliation_cases?id=eq.${encodeURIComponent(caseId)}&select=*`);
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return { row: sbRes.data[0] ? normalizeCaseRow(sbRes.data[0]) : null, schemaMissing: false };
      }
      if (isSupabaseMissingSchema(sbRes)) {
        if (sqliteDb) {
          const row = sqliteDb.prepare('SELECT * FROM reconciliation_cases WHERE id = ?').get(caseId);
          return { row: row ? normalizeCaseRow(row) : null, schemaMissing: false };
        }
        return { row: null, schemaMissing: true };
      }
    }
    if (sqliteDb) {
      const row = sqliteDb.prepare('SELECT * FROM reconciliation_cases WHERE id = ?').get(caseId);
      return { row: row ? normalizeCaseRow(row) : null, schemaMissing: false };
    }
    return { row: null, schemaMissing: false };
  }

  async function getCasesByIds(caseIds = []) {
    const cleanIds = Array.from(new Set((Array.isArray(caseIds) ? caseIds : []).map(v => String(v || '').trim()).filter(Boolean)));
    if (cleanIds.length === 0) return { rows: [], schemaMissing: false };
    if (sbEnabled()) {
      const rows = [];
      const chunkSize = 150;
      const chunks = [];
      for (let i = 0; i < cleanIds.length; i += chunkSize) {
        chunks.push(cleanIds.slice(i, i + chunkSize));
      }
      const chunkResponses = await Promise.all(chunks.map(chunk => {
        const inList = chunk.map(id => encodeURIComponent(id)).join(',');
        return supabaseRequest(`reconciliation_cases?id=in.(${inList})&select=*`);
      }));
      let missingSchema = false;
      for (const sbRes of chunkResponses) {
        if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
          sbRes.data.forEach(r => rows.push(normalizeCaseRow(r)));
        } else if (isSupabaseMissingSchema(sbRes)) {
          missingSchema = true;
          break;
        }
      }
      if (!missingSchema) return { rows, schemaMissing: false };
      if (!sqliteDb) return { rows: [], schemaMissing: true };
    }
    if (sqliteDb) {
      const placeholders = cleanIds.map(() => '?').join(',');
      const rows = sqliteDb.prepare(`SELECT * FROM reconciliation_cases WHERE id IN (${placeholders})`).all(...cleanIds);
      return { rows: rows.map(normalizeCaseRow), schemaMissing: false };
    }
    return { rows: [], schemaMissing: false };
  }

  async function getCasesByAssignedUser(userId) {
    if (!userId) return { rows: [], schemaMissing: false };
    const uid = String(userId).trim();
    if (sbEnabled()) {
      const jsonContains = JSON.stringify([uid]);
      const orFilter = `(assigned_to_user_id.eq.${encodeURIComponent(uid)},assigned_to_user_ids.cs.${encodeURIComponent(jsonContains)})`;
      let sbRes = await supabaseRequestAll(`reconciliation_cases?or=${orFilter}&select=*&order=assigned_at.desc,created_at.asc`, { maxRows: 5000 });
      if (sbRes && sbRes.status >= 400 && isSupabaseMissingSchema(sbRes)) {
        sbRes = await supabaseRequestAll(`reconciliation_cases?assigned_to_user_id=eq.${encodeURIComponent(uid)}&select=*&order=assigned_at.desc,created_at.asc`, { maxRows: 5000 });
      }
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return { rows: sbRes.data.map(normalizeCaseRow).filter(r => isUserAssignedToCase(r, uid)), schemaMissing: false };
      }
      if (isSupabaseMissingSchema(sbRes)) {
        if (sqliteDb) {
          const rows = sqliteDb.prepare('SELECT * FROM reconciliation_cases WHERE assigned_to_user_id = ? OR assigned_to_user_ids LIKE ? ORDER BY assigned_at DESC, created_at ASC').all(uid, `%"${uid}"%`);
          return { rows: rows.map(normalizeCaseRow).filter(r => isUserAssignedToCase(r, uid)), schemaMissing: false };
        }
        return { rows: [], schemaMissing: true };
      }
    }
    if (sqliteDb) {
      const rows = sqliteDb.prepare('SELECT * FROM reconciliation_cases WHERE assigned_to_user_id = ? OR assigned_to_user_ids LIKE ? ORDER BY assigned_at DESC, created_at ASC').all(uid, `%"${uid}"%`);
      return { rows: rows.map(normalizeCaseRow).filter(r => isUserAssignedToCase(r, uid)), schemaMissing: false };
    }
    return { rows: [], schemaMissing: false };
  }

  async function getRecountEntriesByUser(userId) {
    if (!userId) return [];
    const uid = String(userId).trim();
    if (sbEnabled()) {
      const sbRes = await supabaseRequestAll(
        `count_entries?counted_by_user_id=eq.${encodeURIComponent(uid)}&count_type=eq.RECOUNT&is_voided=eq.false&select=*&order=counted_at.desc,id.asc`,
        { maxRows: 5000 }
      );
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return sbRes.data.map(normalizeEntryRow);
      }
    }
    if (sqliteDb) {
      try {
        return sqliteDb.prepare("SELECT * FROM count_entries WHERE counted_by_user_id = ? AND count_type = 'RECOUNT' AND is_voided = 0 ORDER BY counted_at DESC, id ASC").all(uid)
          .map(normalizeEntryRow);
      } catch (_) { }
    }
    return [];
  }

  async function insertCases(caseRows) {
    if (!Array.isArray(caseRows) || caseRows.length === 0) return { ok: true, schemaMissing: false };
    if (sbEnabled()) {
      const chunkSize = 200;
      for (let i = 0; i < caseRows.length; i += chunkSize) {
        const chunk = caseRows.slice(i, i + chunkSize);
        const sbRes = await supabaseRequest(
          'reconciliation_cases?on_conflict=session_id,session_item_id',
          'POST',
          chunk,
          { 'Prefer': 'resolution=ignore-duplicates,return=representation' }
        );
        if (isSupabaseMissingSchema(sbRes)) {
          if (!sqliteDb) return { ok: false, schemaMissing: true };
          break;
        }
      }
    }
    if (sqliteDb) {
      const stmt = sqliteDb.prepare(`
        INSERT OR IGNORE INTO reconciliation_cases (
          id, session_id, session_item_id, sku, item_name, barcode, batch_no, zone_location, uom, expiry_date,
          book_qty_snapshot, first_count_qty_snapshot, first_variance, first_counter_user_id, first_counter_name, first_count_date,
          case_type, status, variance_fixed, created_at, updated_at
        ) VALUES (
          @id, @session_id, @session_item_id, @sku, @item_name, @barcode, @batch_no, @zone_location, @uom, @expiry_date,
          @book_qty_snapshot, @first_count_qty_snapshot, @first_variance, @first_counter_user_id, @first_counter_name, @first_count_date,
          @case_type, @status, @variance_fixed, @created_at, @updated_at
        )
      `);
      sqliteDb.exec('BEGIN');
      try {
        for (const c of caseRows) {
          stmt.run({
            ...c,
            book_qty_snapshot: Number(c.book_qty_snapshot || 0),
            first_count_qty_snapshot: c.first_count_qty_snapshot !== undefined ? c.first_count_qty_snapshot : null,
            first_variance: Number(c.first_variance || 0),
            first_counter_user_id: c.first_counter_user_id || null,
            first_counter_name: c.first_counter_name || '',
            first_count_date: c.first_count_date || null,
            variance_fixed: c.variance_fixed || null
          });
        }
        sqliteDb.exec('COMMIT');
      } catch (txErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
        throw txErr;
      }
    }
    return { ok: true, schemaMissing: false };
  }

  function serializeCaseFieldsForSqlite(fields) {
    const sqlFields = {};
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v === 'boolean') sqlFields[k] = v ? 1 : 0;
      else if (k === 'assigned_to_user_ids' && Array.isArray(v)) sqlFields[k] = JSON.stringify(v);
      else sqlFields[k] = v;
    }
    return sqlFields;
  }

  async function patchSupabaseCaseIds(ids, fields) {
    const chunkSize = 150;
    const chunks = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      chunks.push(ids.slice(i, i + chunkSize));
    }
    const patchChunk = async (chunk) => {
      const query = chunk.length === 1
        ? `reconciliation_cases?id=eq.${encodeURIComponent(chunk[0])}`
        : `reconciliation_cases?id=in.(${chunk.map(id => encodeURIComponent(id)).join(',')})`;
      const sbRes = await supabaseRequest(query, 'PATCH', fields, { 'Prefer': 'return=minimal' });
      if (sbRes && sbRes.status >= 400 && isSupabaseMissingSchema(sbRes)) {
        if (fields.assigned_to_user_ids !== undefined) {
          if (Array.isArray(fields.assigned_to_user_ids) && fields.assigned_to_user_ids.length > 1) {
            return { ok: false, schemaMissing: true, missingMultiAssigneeColumn: true };
          }
          const fallbackFields = { ...fields };
          delete fallbackFields.assigned_to_user_ids;
          const retryRes = await supabaseRequest(query, 'PATCH', fallbackFields, { 'Prefer': 'return=minimal' });
          if (retryRes && retryRes.status >= 400 && isSupabaseMissingSchema(retryRes)) {
            return { ok: false, schemaMissing: true };
          }
        } else {
          return { ok: false, schemaMissing: true };
        }
      }
      return { ok: true, schemaMissing: false };
    };
    const results = await Promise.all(chunks.map(patchChunk));
    return results.find(r => !r.ok) || { ok: true, schemaMissing: false };
  }

  async function updateCasesBatch(caseUpdates = []) {
    if (!Array.isArray(caseUpdates) || caseUpdates.length === 0) return { ok: true, schemaMissing: false };
    if (sbEnabled()) {
      const groups = new Map();
      for (const u of caseUpdates) {
        if (!u || !u.caseId || !u.fields || Object.keys(u.fields).length === 0) continue;
        const sig = JSON.stringify(u.fields);
        if (!groups.has(sig)) groups.set(sig, { fields: u.fields, ids: [] });
        groups.get(sig).ids.push(u.caseId);
      }
      const resList = await Promise.all(
        Array.from(groups.values()).map(g => patchSupabaseCaseIds(g.ids, g.fields))
      );
      const blocked = resList.find(r => !r.ok);
      if (blocked && (!sqliteDb || blocked.missingMultiAssigneeColumn)) {
        return blocked;
      }
    }
    if (sqliteDb) {
      const stmtCache = new Map();
      sqliteDb.exec('BEGIN');
      try {
        for (const u of caseUpdates) {
          if (!u || !u.caseId || !u.fields || Object.keys(u.fields).length === 0) continue;
          const sqlFields = serializeCaseFieldsForSqlite(u.fields);
          const keys = Object.keys(sqlFields);
          const sig = keys.join(',');
          let stmt = stmtCache.get(sig);
          if (!stmt) {
            const sets = keys.map(k => `${k} = @${k}`).join(', ');
            stmt = sqliteDb.prepare(`UPDATE reconciliation_cases SET ${sets} WHERE id = @id`);
            stmtCache.set(sig, stmt);
          }
          stmt.run({ ...sqlFields, id: u.caseId });
        }
        sqliteDb.exec('COMMIT');
      } catch (txErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
        throw txErr;
      }
    }
    return { ok: true, schemaMissing: false };
  }

  async function updateCase(caseId, fields) {
    return updateCasesBatch([{ caseId, fields }]);
  }

  async function getEntriesBySession(sessionId) {
    if (sbEnabled()) {
      const q = sessionId && sessionId !== 'ALL'
        ? `count_entries?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=counted_at.desc,id.asc`
        : 'count_entries?select=*&order=counted_at.desc,id.asc';
      const sbRes = await supabaseRequestAll(q, { maxRows: 50000 });
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return { rows: sbRes.data.map(normalizeEntryRow), schemaMissing: false };
      }
      if (isSupabaseMissingSchema(sbRes)) {
        if (sqliteDb) {
          const rows = (sessionId && sessionId !== 'ALL')
            ? sqliteDb.prepare('SELECT * FROM count_entries WHERE session_id = ? ORDER BY counted_at DESC, id ASC').all(sessionId)
            : sqliteDb.prepare('SELECT * FROM count_entries ORDER BY counted_at DESC, id ASC LIMIT 50000').all();
          return { rows: rows.map(normalizeEntryRow), schemaMissing: false };
        }
        return { rows: [], schemaMissing: true };
      }
    }
    if (sqliteDb) {
      const rows = (sessionId && sessionId !== 'ALL')
        ? sqliteDb.prepare('SELECT * FROM count_entries WHERE session_id = ? ORDER BY counted_at DESC, id ASC').all(sessionId)
        : sqliteDb.prepare('SELECT * FROM count_entries ORDER BY counted_at DESC, id ASC LIMIT 50000').all();
      return { rows: rows.map(normalizeEntryRow), schemaMissing: false };
    }
    return { rows: [], schemaMissing: false };
  }

  async function getEntriesByCase(caseId, sessionItemId = null) {
    if (sbEnabled()) {
      const q = sessionItemId
        ? `count_entries?or=(reconciliation_case_id.eq.${encodeURIComponent(caseId)},session_item_id.eq.${encodeURIComponent(sessionItemId)})&select=*&order=counted_at.asc,id.asc`
        : `count_entries?reconciliation_case_id=eq.${encodeURIComponent(caseId)}&select=*&order=counted_at.asc,id.asc`;
      const sbRes = await supabaseRequestAll(q, { maxRows: 1000 });
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data)) {
        return { rows: sbRes.data.map(normalizeEntryRow), schemaMissing: false };
      }
      if (isSupabaseMissingSchema(sbRes)) {
        if (sqliteDb) {
          const rows = sessionItemId
            ? sqliteDb.prepare('SELECT * FROM count_entries WHERE reconciliation_case_id = ? OR session_item_id = ? ORDER BY counted_at ASC, id ASC').all(caseId, sessionItemId)
            : sqliteDb.prepare('SELECT * FROM count_entries WHERE reconciliation_case_id = ? ORDER BY counted_at ASC, id ASC').all(caseId);
          return { rows: rows.map(normalizeEntryRow), schemaMissing: false };
        }
        return { rows: [], schemaMissing: true };
      }
    }
    if (sqliteDb) {
      const rows = sessionItemId
        ? sqliteDb.prepare('SELECT * FROM count_entries WHERE reconciliation_case_id = ? OR session_item_id = ? ORDER BY counted_at ASC, id ASC').all(caseId, sessionItemId)
        : sqliteDb.prepare('SELECT * FROM count_entries WHERE reconciliation_case_id = ? ORDER BY counted_at ASC, id ASC').all(caseId);
      return { rows: rows.map(normalizeEntryRow), schemaMissing: false };
    }
    return { rows: [], schemaMissing: false };
  }

  async function getEntryByIdempotencyKey(key) {
    if (!key) return null;
    if (sbEnabled()) {
      const sbRes = await supabaseRequest(`count_entries?idempotency_key=eq.${encodeURIComponent(key)}&select=*`);
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data[0]) {
        return normalizeEntryRow(sbRes.data[0]);
      }
    }
    if (sqliteDb) {
      const row = sqliteDb.prepare('SELECT * FROM count_entries WHERE idempotency_key = ?').get(key);
      if (row) return normalizeEntryRow(row);
    }
    return null;
  }

  async function insertCountEntries(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return { ok: true, schemaMissing: false };
    if (sbEnabled()) {
      const chunkSize = 200;
      for (let i = 0; i < entries.length; i += chunkSize) {
        const chunk = entries.slice(i, i + chunkSize);
        const sbRes = await supabaseRequest(
          'count_entries?on_conflict=idempotency_key',
          'POST',
          chunk,
          { 'Prefer': 'resolution=ignore-duplicates,return=representation' }
        );
        if (isSupabaseMissingSchema(sbRes)) {
          if (!sqliteDb) return { ok: false, schemaMissing: true };
          break;
        }
      }
    }
    if (sqliteDb) {
      const stmt = sqliteDb.prepare(`
        INSERT OR IGNORE INTO count_entries (
          id, session_id, session_item_id, reconciliation_case_id, count_type, counted_qty,
          counted_by_user_id, counted_by_name, counted_at, device_platform, note, idempotency_key,
          is_voided, void_reason, voided_by_user_id, voided_by_name, voided_at, created_at
        ) VALUES (
          @id, @session_id, @session_item_id, @reconciliation_case_id, @count_type, @counted_qty,
          @counted_by_user_id, @counted_by_name, @counted_at, @device_platform, @note, @idempotency_key,
          @is_voided, @void_reason, @voided_by_user_id, @voided_by_name, @voided_at, @created_at
        )
      `);
      sqliteDb.exec('BEGIN');
      try {
        for (const e of entries) {
          stmt.run({
            ...e,
            counted_by_user_id: e.counted_by_user_id || null,
            reconciliation_case_id: e.reconciliation_case_id || null,
            voided_by_user_id: e.voided_by_user_id || null,
            voided_at: e.voided_at || null,
            is_voided: e.is_voided ? 1 : 0
          });
        }
        sqliteDb.exec('COMMIT');
      } catch (txErr) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
        throw txErr;
      }
    }
    return { ok: true, schemaMissing: false };
  }

  async function voidCountEntry(entryId, fields) {
    if (sbEnabled()) {
      const sbRes = await supabaseRequest(`count_entries?id=eq.${encodeURIComponent(entryId)}`, 'PATCH', {
        is_voided: true,
        void_reason: fields.void_reason,
        voided_by_user_id: fields.voided_by_user_id,
        voided_by_name: fields.voided_by_name,
        voided_at: fields.voided_at
      });
      if (isSupabaseMissingSchema(sbRes) && !sqliteDb) {
        return { ok: false, schemaMissing: true };
      }
    }
    if (sqliteDb) {
      sqliteDb.prepare(`
        UPDATE count_entries
        SET is_voided = 1,
            void_reason = @void_reason,
            voided_by_user_id = @voided_by_user_id,
            voided_by_name = @voided_by_name,
            voided_at = @voided_at
        WHERE id = @id
      `).run({ ...fields, id: entryId });
    }
    return { ok: true, schemaMissing: false };
  }

  async function getLatestAuditHash() {
    if (sqliteDb) {
      try {
        const last = sqliteDb.prepare('SELECT event_hash, id FROM audit_trails ORDER BY timestamp DESC LIMIT 1').get();
        if (last) return last.event_hash || last.id;
      } catch (_) { }
    }
    if (sbEnabled()) {
      const sbRes = await supabaseRequest('audit_trails?select=event_hash,id&order=timestamp.desc&limit=1');
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data[0]) {
        return sbRes.data[0].event_hash || sbRes.data[0].id;
      }
    }
    return 'GENESIS_ROOT';
  }

  async function appendAuditEntriesBatch(authUser, paramsList = [], { prevHash: preloadedPrevHash = null } = {}) {
    if (!Array.isArray(paramsList) || paramsList.length === 0) return [];
    let prevHash = preloadedPrevHash || await getLatestAuditHash();
    const rows = [];
    for (const params of paramsList) {
      const row = buildReconciliationAuditEntry(authUser, { ...params, prevHash });
      prevHash = row.event_hash;
      rows.push(row);
    }
    if (sbEnabled()) {
      const chunkSize = 200;
      const postTasks = [];
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        postTasks.push(
          supabaseRequest(
            'audit_trails',
            'POST',
            chunk.length === 1 ? chunk[0] : chunk,
            { 'Prefer': 'return=minimal' }
          ).catch(() => { })
        );
      }
      await Promise.all(postTasks);
    }
    if (sqliteDb) {
      try {
        const stmt = sqliteDb.prepare(`
          INSERT INTO audit_trails (id, timestamp, user_id, username, role, action, category, details, target, prev_hash, event_hash)
          VALUES (@id, @timestamp, @user_id, @username, @role, @action, @category, @details, @target, @prev_hash, @event_hash)
        `);
        sqliteDb.exec('BEGIN');
        try {
          for (const row of rows) stmt.run(row);
          sqliteDb.exec('COMMIT');
        } catch (txErr) {
          try { sqliteDb.exec('ROLLBACK'); } catch (_) { }
        }
      } catch (_) { }
    }
    return rows;
  }

  async function appendAuditEntry(authUser, params, options = {}) {
    const rows = await appendAuditEntriesBatch(authUser, [params], options);
    return rows[0] || null;
  }

  return {
    getAllUsers,
    getUserById,
    getUsersByIds,
    getLatestAuditHash,
    getAllSessions,
    getSessionById,
    updateSession,
    getItemsBySession,
    getLogsBySession,
    freezeItemFirstCount,
    freezeItemsBatch,
    getCasesBySession,
    getCasesByIds,
    getCaseById,
    getCasesByAssignedUser,
    insertCases,
    updateCase,
    updateCasesBatch,
    getEntriesBySession,
    getEntriesByCase,
    getRecountEntriesByUser,
    getEntryByIdempotencyKey,
    insertCountEntries,
    voidCountEntry,
    appendAuditEntry,
    appendAuditEntriesBatch
  };
}

/**
 * Generates missing FIRST count_entries and reconciliation_cases for a session.
 * Idempotent: never duplicates cases and never overwrites existing cases.
 */
async function generateCasesAndFreezeSession(store, session, authUser, { isRegenerate = false } = {}) {
  const now = new Date().toISOString();
  const [items, logs, users, existingEntriesRes, existingCasesRes] = await Promise.all([
    store.getItemsBySession(session.id),
    store.getLogsBySession(session.id),
    store.getAllUsers(),
    store.getEntriesBySession(session.id),
    store.getCasesBySession(session.id)
  ]);

  if (existingCasesRes.schemaMissing || existingEntriesRes.schemaMissing) {
    return { schemaMissing: true };
  }

  const existingFirstEntryItemIds = new Set(
    (existingEntriesRes.rows || [])
      .filter(e => e.count_type === 'FIRST' && !e.is_voided)
      .map(e => e.session_item_id)
  );
  const existingCaseItemIds = new Set(
    (existingCasesRes.rows || []).map(c => c.session_item_id)
  );

  const newFirstEntries = [];
  const newCases = [];
  const freezeUpdates = [];

  for (const item of items) {
    const info = resolveItemFirstCountInfo(item, logs, users);

    // Collect unfrozen items for fast single-batch freeze
    if (!item.first_count_frozen) {
      freezeUpdates.push({
        item,
        fields: {
          first_counted_qty: info.firstCountQty,
          first_counted_by: info.firstCounterName || '',
          first_counted_at: info.firstCountDate || null,
          first_count_frozen: true,
          is_verified: info.isCounted
        }
      });
    }

    // Create append-only FIRST entry if counted and not yet snapshotted in count_entries
    if (info.isCounted && !existingFirstEntryItemIds.has(item.id)) {
      newFirstEntries.push({
        id: `ent-first-${item.id}-${crypto.randomBytes(3).toString('hex')}`,
        session_id: session.id,
        session_item_id: item.id,
        reconciliation_case_id: null,
        count_type: 'FIRST',
        counted_qty: info.firstCountQty,
        counted_by_user_id: info.firstCounterUserId,
        counted_by_name: info.firstCounterName || 'Floor Operator',
        counted_at: info.firstCountDate || now,
        device_platform: 'SYSTEM_FREEZE',
        note: item.remarks || 'Frozen first count snapshot',
        idempotency_key: `first-freeze-${session.id}-${item.id}`,
        is_voided: false,
        void_reason: '',
        voided_by_user_id: null,
        voided_by_name: '',
        voided_at: null,
        created_at: now
      });
      existingFirstEntryItemIds.add(item.id);
    }

    // Auto-create variance case for SHORTAGE, SURPLUS, UNLISTED, UNCOUNTED (skip MATCHED and already-existing)
    if (info.caseType && !existingCaseItemIds.has(item.id)) {
      newCases.push({
        id: `rc-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
        session_id: session.id,
        session_item_id: item.id,
        sku: String(item.sku || ''),
        item_name: String(item.item_name || ''),
        barcode: String(item.barcode || ''),
        batch_no: String(item.batch_no || ''),
        zone_location: String(item.zone_location || 'General'),
        uom: String(item.uom || 'PCS'),
        expiry_date: item.expiry_date || null,
        book_qty_snapshot: info.bookQty,
        first_count_qty_snapshot: info.firstCountQty,
        first_variance: info.firstVariance,
        first_counter_user_id: info.firstCounterUserId,
        first_counter_name: info.firstCounterName || '',
        first_count_date: info.firstCountDate || null,
        case_type: info.caseType,
        status: 'OPEN',
        variance_fixed: null,
        created_at: now,
        updated_at: now
      });
      existingCaseItemIds.add(item.id);
    }
  }

  if (freezeUpdates.length > 0) {
    if (typeof store.freezeItemsBatch === 'function') {
      await store.freezeItemsBatch(session.id, freezeUpdates);
    } else {
      for (const u of freezeUpdates) {
        await store.freezeItemFirstCount(u.item.id, u.fields);
      }
    }
  }

  if (newFirstEntries.length > 0) {
    const entRes = await store.insertCountEntries(newFirstEntries);
    if (entRes.schemaMissing) return { schemaMissing: true };
  }
  if (newCases.length > 0) {
    const caseRes = await store.insertCases(newCases);
    if (caseRes.schemaMissing) return { schemaMissing: true };
  }

  const prevReconStatus = session.reconciliation_status || 'NOT_STARTED';
  const sessionUpdate = {
    first_count_frozen: true
  };
  if (session.status === 'ACTIVE') {
    sessionUpdate.status = 'LOCKED';
  }
  if (!session.reconciliation_status || session.reconciliation_status === 'NOT_STARTED') {
    sessionUpdate.reconciliation_status = 'IN_PROGRESS';
    sessionUpdate.reconciliation_started_at = now;
    sessionUpdate.reconciliation_started_by = authUser.full_name || authUser.username;
  } else if (session.reconciliation_status === 'COMPLETED' && newCases.length > 0) {
    sessionUpdate.reconciliation_status = 'IN_PROGRESS';
    sessionUpdate.reconciliation_completed_at = null;
    sessionUpdate.reconciliation_completed_by = null;
  }
  await store.updateSession(session.id, sessionUpdate);

  const [updatedSession, allCasesRes] = await Promise.all([
    store.getSessionById(session.id),
    store.getCasesBySession(session.id)
  ]);
  const allCases = allCasesRes.rows || [];

  if (!isRegenerate && prevReconStatus === 'NOT_STARTED') {
    await store.appendAuditEntry(authUser, {
      action: 'RECONCILIATION_STARTED',
      session: updatedSession || session,
      oldStatus: session.reconciliation_status || 'NOT_STARTED',
      newStatus: 'IN_PROGRESS',
      summary: `Reconciliation started and first count frozen for session ${(updatedSession || session).session_code}`
    });
  }

  await store.appendAuditEntry(authUser, {
    action: 'CASES_GENERATED',
    session: updatedSession || session,
    oldStatus: String(allCases.length - newCases.length),
    newStatus: String(allCases.length),
    summary: `${isRegenerate ? 'Regenerated' : 'Generated'} ${newCases.length} reconciliation case(s) (Total: ${allCases.length}, First Entries Snapshotted: ${newFirstEntries.length})`,
    extra: {
      created_count: newCases.length,
      total_cases: allCases.length,
      first_entries_created: newFirstEntries.length
    }
  });

  return {
    schemaMissing: false,
    session: updatedSession || { ...session, ...sessionUpdate },
    created_cases_count: newCases.length,
    first_entries_created: newFirstEntries.length,
    total_cases: allCases.length,
    cases: allCases,
    summary: computeReconciliationSummary(allCases, updatedSession || session, items)
  };
}

function extractAssigneeUserIdsFromBody(body) {
  const rawList = [];
  if (Array.isArray(body && body.assigned_to_user_ids)) {
    rawList.push(...body.assigned_to_user_ids);
  }
  if (body && body.assigned_to_user_id !== undefined && body.assigned_to_user_id !== null) {
    const single = String(body.assigned_to_user_id).trim();
    if (single) rawList.push(single);
  }
  const deduped = [];
  for (const val of rawList) {
    const s = String(val || '').trim();
    if (s && !deduped.includes(s)) deduped.push(s);
  }
  return deduped;
}

/**
 * Handles all /api/sessions/:id/reconciliation/* and /api/reconciliation/* routes.
 * Returns true if the request matched a reconciliation route (and responded), false otherwise.
 */
async function handleReconciliationRequest({
  req,
  res,
  sendJson,
  parseBody,
  authUser,
  clientIp,
  reqUrl,
  reqMethod,
  parsedUrl,
  store
}) {
  // Match /api/sessions/:id/reconciliation/...
  const sessionReconMatch = reqUrl.match(/^\/api\/sessions\/([^/]+)\/reconciliation\/([a-z-]+)$/i);
  // Match /api/reconciliation/...
  const isMyTasks = reqUrl === '/api/reconciliation/my-tasks' && reqMethod === 'GET';
  const isBulkAssign = reqUrl === '/api/reconciliation/cases/bulk-assign' && reqMethod === 'POST';
  const caseActionMatch = reqUrl.match(/^\/api\/reconciliation\/cases\/([^/]+)(?:\/([a-z-]+))?$/i);

  if (!sessionReconMatch && !isMyTasks && !isBulkAssign && !caseActionMatch) {
    return false;
  }

  if (!authUser) {
    sendJson(401, { error: 'Unauthorized: Authentication required' });
    return true;
  }

  const sendSchemaMigrationError = () => sendJson(503, {
    error: 'Reconciliation database schema is not yet initialized in Supabase. Run database/migrations/20261217_reconciliation_recount_supabase.sql first.'
  });

  // --------------------------------------------------------------------------
  // 1. GET /api/reconciliation/my-tasks (Any authenticated user — strictly own assigned tasks, blind-stripped for COUNTER)
  // --------------------------------------------------------------------------
  if (isMyTasks) {
    const perm = verifyReconciliationPermission(authUser, 'MY_TASKS');
    if (!perm.allowed) {
      sendJson(perm.statusCode, { error: perm.error });
      return true;
    }

    const [casesRes, sessions, myRecountEntries] = await Promise.all([
      store.getCasesByAssignedUser(authUser.id),
      store.getAllSessions(),
      store.getRecountEntriesByUser(authUser.id)
    ]);
    if (casesRes.schemaMissing) {
      sendSchemaMigrationError();
      return true;
    }

    const sessionMap = new Map(sessions.map(s => [s.id, s]));
    const tasks = buildMyRecountTasksForUser(casesRes.rows || [], myRecountEntries || [], sessionMap, authUser, { includeClosed: true });

    sendJson(200, { success: true, tasks });
    return true;
  }

  // --------------------------------------------------------------------------
  // 2. POST /api/reconciliation/cases/bulk-assign
  // --------------------------------------------------------------------------
  if (isBulkAssign) {
    const tReqStart = Date.now();
    const perm = verifyReconciliationPermission(authUser, 'ASSIGN');
    if (!perm.allowed) {
      sendJson(perm.statusCode, { error: perm.error });
      return true;
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      sendJson(400, { error: 'Malicious payload detected' });
      return true;
    }

    const assigneeIds = extractAssigneeUserIdsFromBody(body);
    if (assigneeIds.length === 0) {
      sendJson(400, { error: 'Select at least one recounter to assign.' });
      return true;
    }
    for (const uid of assigneeIds) {
      const idCheck = validateIdentifier(uid, 1, 64, 'Assigned User ID');
      if (!idCheck.valid) {
        sendJson(400, { error: idCheck.error });
        return true;
      }
    }

    const rawCaseIds = Array.isArray(body.case_ids) ? body.case_ids : [];
    const rawSessionId = body.session_id ? String(body.session_id).trim() : '';
    const rawZone = (body.zone_location || body.zone) ? String(body.zone_location || body.zone).trim() : '';

    let cleanCaseIds = [];
    if (rawCaseIds.length > 0) {
      for (const cid of rawCaseIds) {
        const cCheck = validateIdentifier(String(cid || ''), 1, 64, 'Case ID');
        if (!cCheck.valid) {
          sendJson(400, { error: cCheck.error });
          return true;
        }
        if (!cleanCaseIds.includes(cCheck.value)) cleanCaseIds.push(cCheck.value);
      }
    } else if (!rawZone) {
      sendJson(400, { error: 'Provide either case_ids array or zone_location for bulk assignment' });
      return true;
    }

    const assignMode = String(body.assign_mode || 'REPLACE').trim().toUpperCase() === 'ADD' ? 'ADD' : 'REPLACE';
    const tReadStart = Date.now();
    // Single parallel read RTT: load users (full list on ADD mode eliminates a second user round-trip), target cases & audit chain head together
    const [fetchedUsers, cRes, preloadedPrevHash] = await Promise.all([
      assignMode === 'ADD' ? store.getAllUsers() : store.getUsersByIds(assigneeIds),
      cleanCaseIds.length > 0
        ? store.getCasesByIds(cleanCaseIds)
        : store.getCasesBySession(rawSessionId || 'ALL', { excludeClosed: true }),
      typeof store.getLatestAuditHash === 'function' ? store.getLatestAuditHash() : Promise.resolve('GENESIS_ROOT')
    ]);
    const readMs = Date.now() - tReadStart;

    const userMap = new Map(fetchedUsers.map(u => [String(u.id), u]));
    const targetUsers = [];
    for (const uid of assigneeIds) {
      const u = userMap.get(String(uid));
      if (!u || !u.is_active) {
        sendJson(404, { error: 'One or more target assignee users not found or inactive' });
        return true;
      }
      targetUsers.push(u);
    }

    if (cRes.schemaMissing) {
      sendSchemaMigrationError();
      return true;
    }

    let targetCases = [];
    if (cleanCaseIds.length > 0) {
      const byId = new Map((cRes.rows || []).map(r => [r.id, r]));
      for (const cid of cleanCaseIds) {
        const row = byId.get(cid);
        if (!row) continue;
        if (rawSessionId && rawSessionId !== 'ALL' && row.session_id !== rawSessionId) {
          sendJson(403, { error: 'Forbidden (IDOR Protection): Case does not belong to specified session' });
          return true;
        }
        targetCases.push(row);
      }
    } else {
      targetCases = (cRes.rows || []).filter(c =>
        c.status !== 'CLOSED' &&
        String(c.zone_location || 'General').trim().toLowerCase() === rawZone.toLowerCase() &&
        (!body.only_unassigned || getCaseAssignedUserIds(c).length === 0)
      );
    }

    // Filter out closed cases
    const assignableCases = targetCases.filter(c => c.status !== 'CLOSED');
    if (assignableCases.length === 0) {
      sendJson(400, { error: 'No open/non-closed reconciliation cases matched for assignment' });
      return true;
    }

    // Check segregation of duties across all (selected counters x selected cases)
    const conflicts = assignableCases.filter(c => targetUsers.some(u => isSameUserAsFirstCounter(c, u)));
    const conflictingUsers = targetUsers.filter(u => assignableCases.some(c => isSameUserAsFirstCounter(c, u)));
    const overrideRequested = body.override_same_counter === true;
    const rawOverrideReason = sanitizeString(body.override_reason || '', 500);
    if (checkMaliciousInput(rawOverrideReason) || checkScriptInjection(rawOverrideReason)) {
      sendJson(400, { error: 'Invalid characters in override reason' });
      return true;
    }

    const conflictActorNames = conflictingUsers.map(u => u.full_name || u.username).join(', ');
    if (conflicts.length > 0) {
      if (authUser.role !== 'ADMIN') {
        sendJson(403, {
          error: `Segregation of Duties Warning: ${conflictActorNames} performed the first count for ${conflicts.length} selected SKU(s) (${conflicts.slice(0, 3).map(x => x.sku).join(', ')}). Only Administrator can override.`,
          same_counter_conflict: true,
          conflicting_skus: conflicts.map(c => c.sku)
        });
        return true;
      }
      if (!overrideRequested || !rawOverrideReason) {
        sendJson(409, {
          error: `Segregation of Duties Warning: ${conflictActorNames} performed the first count for ${conflicts.length} selected SKU(s). Provide Admin override confirmation and reason to proceed.`,
          requires_override: true,
          same_counter_conflict: true,
          conflicting_skus: conflicts.map(c => c.sku)
        });
        return true;
      }
    }

    const now = new Date().toISOString();
    const newSelectedIds = targetUsers.map(u => String(u.id));
    const actorName = authUser.full_name || authUser.username;
    const updatedCases = [];
    const caseUpdates = [];
    const auditParamsList = [];
    let maxAssignedCount = 0;

    for (const c of assignableCases) {
      const oldStatus = c.status;
      const newStatus = 'ASSIGNED';
      const caseAssignedIds = assignMode === 'ADD'
        ? Array.from(new Set([...getCaseAssignedUserIds(c), ...newSelectedIds]))
        : newSelectedIds;
      if (caseAssignedIds.length > maxAssignedCount) maxAssignedCount = caseAssignedIds.length;
      const primaryUserId = caseAssignedIds[0] || null;
      const caseAssigneeNames = caseAssignedIds.map(uid => {
        const u = userMap.get(String(uid));
        return u ? (u.full_name || u.username) : String(uid);
      }).join(', ');
      const isConflict = targetUsers.some(u => isSameUserAsFirstCounter(c, u));
      const patch = {
        assigned_to_user_id: primaryUserId,
        assigned_to_user_ids: caseAssignedIds,
        assigned_to_name: caseAssigneeNames,
        assigned_by_user_id: authUser.id,
        assigned_by_name: actorName,
        assigned_at: now,
        status: newStatus,
        same_counter_override: isConflict,
        same_counter_override_reason: isConflict ? sanitizeFormulaInjection(rawOverrideReason) : '',
        updated_at: now
      };
      caseUpdates.push({ caseId: c.id, fields: patch });
      const updated = { ...c, ...patch };
      updatedCases.push(updated);

      auditParamsList.push({
        action: isConflict ? 'CASE_ASSIGNED_OVERRIDE' : 'CASE_ASSIGNED',
        caseRecord: updated,
        oldStatus,
        newStatus,
        reason: isConflict
          ? `SAME_COUNTER_OVERRIDE: ${rawOverrideReason}`
          : (rawZone ? `ZONE_BULK_${assignMode}: ${rawZone}` : `BULK_${assignMode}`),
        summary: `Case ${c.sku} assigned (${assignMode}) to ${caseAssigneeNames} by ${actorName}${isConflict ? ' (Admin same-counter override)' : ''}`
      });
    }

    const tWriteStart = Date.now();
    // When <= 1 assignee per case, legacy column retry applies so we can run case update + audit write in 1 parallel RTT
    if (maxAssignedCount <= 1) {
      await Promise.all([
        store.updateCasesBatch(caseUpdates),
        store.appendAuditEntriesBatch(authUser, auditParamsList, { prevHash: preloadedPrevHash })
      ]);
    } else {
      const updRes = await store.updateCasesBatch(caseUpdates);
      if (updRes && updRes.missingMultiAssigneeColumn) {
        sendJson(503, {
          error: 'Multi-assignee recount column (assigned_to_user_ids) is not yet initialized in Supabase. Run database/migrations/20261217_recount_multi_assignee_supabase.sql first.'
        });
        return true;
      }
      await store.appendAuditEntriesBatch(authUser, auditParamsList, { prevHash: preloadedPrevHash });
    }
    const writeMs = Date.now() - tWriteStart;
    const totalMs = Date.now() - tReqStart;

    sendJson(200, {
      success: true,
      assigned_count: updatedCases.length,
      cases: updatedCases
    }, {
      'Server-Timing': `db-read;dur=${readMs}, db-write;dur=${writeMs}, total;dur=${totalMs}`
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // 3. Session-level reconciliation routes: /api/sessions/:id/reconciliation/:action
  // --------------------------------------------------------------------------
  if (sessionReconMatch) {
    let rawSessionId = sessionReconMatch[1];
    try { rawSessionId = decodeURIComponent(rawSessionId); } catch (_) { }
    const action = sessionReconMatch[2].toLowerCase();

    const isAllScope = rawSessionId === 'ALL';
    if (!isAllScope) {
      const sCheck = validateIdentifier(rawSessionId, 1, 64, 'Session ID');
      if (!sCheck.valid) {
        sendJson(400, { error: sCheck.error });
        return true;
      }
      rawSessionId = sCheck.value;
    }

    let session = null;
    if (!isAllScope) {
      session = await store.getSessionById(rawSessionId);
      if (!session) {
        sendJson(404, { error: 'Count session not found' });
        return true;
      }
    }

    // POST /api/sessions/:id/reconciliation/start or /regenerate
    if ((action === 'start' || action === 'regenerate') && reqMethod === 'POST') {
      if (isAllScope) {
        sendJson(400, { error: 'Select a specific session to start or regenerate reconciliation' });
        return true;
      }
      const perm = verifyReconciliationPermission(authUser, 'START_RECON');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      const result = await generateCasesAndFreezeSession(store, session, authUser, { isRegenerate: action === 'regenerate' });
      if (result.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }
      sendJson(200, { success: true, ...result });
      return true;
    }

    // PATCH /api/sessions/:id/reconciliation/settings
    if (action === 'settings' && (reqMethod === 'PATCH' || reqMethod === 'POST')) {
      if (isAllScope) {
        sendJson(400, { error: 'Select a specific session to update reconciliation settings' });
        return true;
      }
      const perm = verifyReconciliationPermission(authUser, 'CONFIG_RECON');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      const body = await parseBody(req);
      if (deepScanPayload(body)) {
        sendJson(400, { error: 'Malicious payload detected' });
        return true;
      }
      const updateFields = {};
      if (body.reconciliation_tolerance !== undefined) {
        const tolCheck = validatePositiveNumber(body.reconciliation_tolerance, 100000, true);
        if (!tolCheck.valid) {
          sendJson(400, { error: 'Invalid tolerance: ' + tolCheck.error });
          return true;
        }
        updateFields.reconciliation_tolerance = tolCheck.value;
      }
      if (body.executive_report_approved !== undefined) {
        updateFields.executive_report_approved = Boolean(body.executive_report_approved);
      }
      if (Object.keys(updateFields).length > 0) {
        await store.updateSession(session.id, updateFields);
        await store.appendAuditEntry(authUser, {
          action: 'RECONCILIATION_SETTINGS_UPDATED',
          session,
          oldStatus: session.reconciliation_status,
          newStatus: session.reconciliation_status,
          summary: `Updated reconciliation settings for ${session.session_code}: ${JSON.stringify(updateFields)}`
        });
      }
      const updated = await store.getSessionById(session.id);
      sendJson(200, { success: true, session: updated });
      return true;
    }

    // POST /api/sessions/:id/reconciliation/complete or /force-complete
    if ((action === 'complete' || action === 'force-complete') && reqMethod === 'POST') {
      if (isAllScope) {
        sendJson(400, { error: 'Select a specific session to complete reconciliation' });
        return true;
      }
      const body = await parseBody(req);
      if (deepScanPayload(body)) {
        sendJson(400, { error: 'Malicious payload detected' });
        return true;
      }
      const isForce = action === 'force-complete' || body.force === true;
      const perm = verifyReconciliationPermission(authUser, isForce ? 'ADMIN_ONLY' : 'COMPLETE_RECON');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      if (!isSessionFirstCountFrozen(session)) {
        sendJson(400, { error: 'Reconciliation has not started for this session yet.' });
        return true;
      }

      const casesRes = await store.getCasesBySession(session.id);
      if (casesRes.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }
      const allCases = casesRes.rows || [];
      const openCases = allCases.filter(c => c.status !== 'CLOSED');

      if (openCases.length > 0 && !isForce) {
        sendJson(400, {
          error: `Cannot mark reconciliation completed: ${openCases.length} of ${allCases.length} case(s) are still unclosed. Close all cases first or use Admin Force Complete with a written reason.`,
          open_cases_count: openCases.length
        });
        return true;
      }

      let cleanReason = '';
      if (isForce && openCases.length > 0) {
        cleanReason = sanitizeString(body.reason || body.force_reason || '', 1000);
        if (checkScriptInjection(cleanReason) || checkMaliciousInput(cleanReason)) {
          sendJson(400, { error: 'Invalid characters detected in force-complete reason.' });
          return true;
        }
        if (cleanReason.length < 3) {
          sendJson(400, { error: 'A written reason is mandatory for Admin Force Complete.' });
          return true;
        }
      }

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const oldStatus = session.reconciliation_status || 'IN_PROGRESS';
      await store.updateSession(session.id, {
        reconciliation_status: 'COMPLETED',
        reconciliation_completed_at: now,
        reconciliation_completed_by: actorName,
        reconciliation_force_completed: Boolean(isForce && openCases.length > 0),
        reconciliation_force_reason: cleanReason ? sanitizeFormulaInjection(cleanReason) : ''
      });

      const updatedSession = await store.getSessionById(session.id);
      await store.appendAuditEntry(authUser, {
        action: (isForce && openCases.length > 0) ? 'RECONCILIATION_FORCE_COMPLETED' : 'RECONCILIATION_COMPLETED',
        session: updatedSession || session,
        oldStatus,
        newStatus: 'COMPLETED',
        reason: cleanReason,
        remarks: openCases.length > 0 ? `Remaining open SKUs: ${openCases.slice(0, 20).map(c => c.sku).join(', ')}` : 'All variance cases closed',
        summary: (isForce && openCases.length > 0)
          ? `Admin force-completed reconciliation for ${session.session_code} with ${openCases.length} open case(s). Reason: ${cleanReason}`
          : `Reconciliation completed for ${session.session_code} (${allCases.length} cases closed)`
      });

      sendJson(200, {
        success: true,
        session: updatedSession,
        summary: computeReconciliationSummary(allCases, updatedSession || session)
      });
      return true;
    }

    // GET /api/sessions/:id/reconciliation/summary
    if (action === 'summary' && reqMethod === 'GET') {
      const perm = verifyReconciliationPermission(authUser, 'WORKLIST');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      const [casesRes, items] = await Promise.all([
        store.getCasesBySession(rawSessionId),
        store.getItemsBySession(rawSessionId)
      ]);
      if (casesRes.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }
      const summary = computeReconciliationSummary(casesRes.rows || [], session, items);
      sendJson(200, { success: true, summary });
      return true;
    }

    // GET /api/sessions/:id/reconciliation/cases
    if (action === 'cases' && reqMethod === 'GET') {
      const perm = verifyReconciliationPermission(authUser, 'WORKLIST');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }

      const [casesRes, entriesRes, sessionsList, items] = await Promise.all([
        store.getCasesBySession(rawSessionId),
        store.getEntriesBySession(rawSessionId),
        store.getAllSessions(),
        store.getItemsBySession(rawSessionId)
      ]);
      if (casesRes.schemaMissing || entriesRes.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }

      const sessionsMap = new Map(sessionsList.map(s => [s.id, s]));
      const queryObj = parsedUrl ? Object.fromEntries(parsedUrl.searchParams.entries()) : {};
      const allCases = casesRes.rows || [];
      const filtered = filterReconciliationCases(allCases, queryObj, authUser.id);

      const page = Math.max(1, parseInt(queryObj.page || '1', 10) || 1);
      const limit = Math.min(5000, Math.max(1, parseInt(queryObj.limit || '1000', 10) || 1000));
      const offset = (page - 1) * limit;
      const paged = filtered.slice(offset, offset + limit);

      const sanitizedCases = paged.map(c => {
        const ses = sessionsMap.get(c.session_id) || session;
        const clean = sanitizeReconciliationCaseForRole(c, authUser, ses);
        return {
          ...clean,
          session_code: ses ? ses.session_code : c.session_id,
          session_title: ses ? ses.title : ''
        };
      });

      const entriesByCase = {};
      for (const e of (entriesRes.rows || [])) {
        const ses = sessionsMap.get(e.session_id) || session;
        const cleanEntry = sanitizeCountEntryForRole(e, authUser, ses);
        if (!cleanEntry) continue;
        const key = cleanEntry.reconciliation_case_id || cleanEntry.session_item_id;
        if (!entriesByCase[key]) entriesByCase[key] = [];
        entriesByCase[key].push(cleanEntry);
      }

      sendJson(200, {
        success: true,
        total: filtered.length,
        page,
        limit,
        cases: sanitizedCases,
        entries_by_case: entriesByCase,
        summary: computeReconciliationSummary(allCases, session, items)
      });
      return true;
    }

    // GET /api/sessions/:id/reconciliation/export?format=xlsx|csv
    if (action === 'export' && reqMethod === 'GET') {
      const scrapeCheck = dataScrapingLimiter.isAllowed(authUser.id || clientIp);
      if (!scrapeCheck.allowed) {
        sendJson(429, { error: 'Export rate limit exceeded. Please wait.', retryAfter: scrapeCheck.retryAfter }, { 'Retry-After': String(scrapeCheck.retryAfter) });
        return true;
      }

      const perm = verifyReconciliationPermission(authUser, 'EXPORT', {
        session,
        isAllSessions: isAllScope
      });
      if (!perm.allowed) {
        logSecurityEvent('RECON_EXPORT_FORBIDDEN', `${authUser.username} (${authUser.role}) denied reconciliation export on ${rawSessionId}`, req);
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }

      const [casesRes, sessionsList, items] = await Promise.all([
        store.getCasesBySession(rawSessionId),
        store.getAllSessions(),
        store.getItemsBySession(rawSessionId)
      ]);
      if (casesRes.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }

      const sessionsMap = new Map(sessionsList.map(s => [s.id, s]));
      let exportCases = casesRes.rows || [];
      let exportItems = items || [];

      if (isAllScope && (authUser.role === 'EXECUTIVE' || authUser.role === 'SUPERVISOR')) {
        const approvedSessionIds = new Set(
          sessionsList.filter(s => s.executive_report_approved).map(s => s.id)
        );
        if (approvedSessionIds.size === 0) {
          sendJson(403, { error: 'Forbidden: No sessions have Executive export approved by Administrator' });
          return true;
        }
        exportCases = exportCases.filter(c => approvedSessionIds.has(c.session_id));
        exportItems = exportItems.filter(it => approvedSessionIds.has(it.session_id));
      }

      const format = String((parsedUrl && parsedUrl.searchParams.get('format')) || 'xlsx').toLowerCase();
      if (format !== 'xlsx' && format !== 'csv') {
        sendJson(400, { error: 'Invalid export format. Use format=xlsx or format=csv.' });
        return true;
      }

      const exportData = buildPowerBiReconciliationExportData(exportCases, sessionsMap, exportItems);
      const dateStr = new Date().toISOString().slice(0, 10);
      const sesLabel = isAllScope
        ? 'ALL_SESSIONS'
        : String((session && session.session_code) || rawSessionId).replace(/[^a-zA-Z0-9_-]+/g, '_');

      await store.appendAuditEntry(authUser, {
        action: 'RECONCILIATION_EXPORT_DOWNLOADED',
        session: session || { id: 'ALL', session_code: 'ALL_SESSIONS' },
        oldStatus: format.toUpperCase(),
        newStatus: String(exportCases.length),
        summary: `Power BI reconciliation ${format.toUpperCase()} export downloaded for ${sesLabel} (${exportCases.length} cases) by ${authUser.username}`
      });

      if (format === 'csv') {
        const csvStr = buildPowerBiReconciliationCsv(exportData);
        const filename = `Lina_Reconciliation_PowerBI_${sesLabel}_${dateStr}.csv`;
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(csvStr);
        return true;
      }

      const xlsxBuffer = buildPowerBiReconciliationWorkbookBuffer(exportData);
      const filename = `Lina_Reconciliation_PowerBI_${sesLabel}_${dateStr}.xlsx`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(xlsxBuffer);
      return true;
    }

    sendJson(404, { error: 'Reconciliation session endpoint not found' });
    return true;
  }

  // --------------------------------------------------------------------------
  // 4. Case-level reconciliation routes: /api/reconciliation/cases/:id/:action
  // --------------------------------------------------------------------------
  if (caseActionMatch) {
    let rawCaseId = caseActionMatch[1];
    try { rawCaseId = decodeURIComponent(rawCaseId); } catch (_) { }
    const action = (caseActionMatch[2] || '').toLowerCase();

    const idCheck = validateIdentifier(rawCaseId, 1, 64, 'Case ID');
    if (!idCheck.valid) {
      sendJson(400, { error: idCheck.error });
      return true;
    }
    const caseId = idCheck.value;

    // Fast-path for POST /api/reconciliation/cases/:id/assign (collapses 6 sequential DB RTTs to 2-3)
    if (action === 'assign' && reqMethod === 'POST') {
      const tAssignStart = Date.now();
      const perm = verifyReconciliationPermission(authUser, 'ASSIGN');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      const body = await parseBody(req);
      if (deepScanPayload(body)) {
        sendJson(400, { error: 'Malicious payload detected' });
        return true;
      }
      const assigneeIds = extractAssigneeUserIdsFromBody(body);
      if (assigneeIds.length === 0) {
        sendJson(400, { error: 'Select at least one recounter to assign.' });
        return true;
      }
      for (const uid of assigneeIds) {
        const userIdCheck = validateIdentifier(uid, 1, 64, 'Assigned User ID');
        if (!userIdCheck.valid) {
          sendJson(400, { error: userIdCheck.error });
          return true;
        }
      }
      const rawOverrideReason = sanitizeString(body.override_reason || '', 500);
      if (checkMaliciousInput(rawOverrideReason) || checkScriptInjection(rawOverrideReason)) {
        sendJson(400, { error: 'Invalid characters in override reason' });
        return true;
      }

      const [caseLookup, fetchedUsers, preloadedPrevHash] = await Promise.all([
        store.getCaseById(caseId),
        store.getUsersByIds(assigneeIds),
        typeof store.getLatestAuditHash === 'function' ? store.getLatestAuditHash() : Promise.resolve('GENESIS_ROOT')
      ]);
      if (caseLookup.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }
      const caseRecord = caseLookup.row;
      if (!caseRecord) {
        sendJson(404, { error: 'Reconciliation case not found' });
        return true;
      }
      if (body.session_id && String(body.session_id) !== String(caseRecord.session_id)) {
        sendJson(403, { error: 'Forbidden (IDOR Protection): Session ID mismatch on reconciliation case' });
        return true;
      }
      if (caseRecord.status === 'CLOSED') {
        sendJson(400, { error: 'Closed case is read-only. Reopen case first before assigning.' });
        return true;
      }

      const userMap = new Map(fetchedUsers.map(u => [String(u.id), u]));
      const targetUsers = [];
      for (const uid of assigneeIds) {
        const u = userMap.get(String(uid));
        if (!u || !u.is_active) {
          sendJson(404, { error: 'One or more assignee users not found or inactive' });
          return true;
        }
        targetUsers.push(u);
      }

      const conflictUsers = targetUsers.filter(u => isSameUserAsFirstCounter(caseRecord, u));
      const sameCounter = conflictUsers.length > 0;
      const overrideRequested = body.override_same_counter === true;
      const conflictNames = conflictUsers.map(u => u.full_name || u.username).join(', ');
      if (sameCounter) {
        if (authUser.role !== 'ADMIN') {
          sendJson(403, {
            error: `Segregation of Duties Warning: ${conflictNames} performed the first count on SKU ${caseRecord.sku}. Only an Administrator can override this restriction.`,
            same_counter_conflict: true
          });
          return true;
        }
        if (!overrideRequested || !rawOverrideReason) {
          sendJson(409, {
            error: `Segregation of Duties Warning: ${conflictNames} performed the first count on SKU ${caseRecord.sku}. Admin override confirmation and written reason required.`,
            requires_override: true,
            same_counter_conflict: true
          });
          return true;
        }
      }

      const now = new Date().toISOString();
      const assignedIds = targetUsers.map(u => String(u.id));
      const primaryUserId = assignedIds[0] || null;
      const assigneeNames = targetUsers.map(u => u.full_name || u.username).join(', ');
      const actorName = authUser.full_name || authUser.username;
      const oldStatus = caseRecord.status;
      const newStatus = 'ASSIGNED';
      const hadPriorAssignee = getCaseAssignedUserIds(caseRecord).length > 0;

      const patch = {
        assigned_to_user_id: primaryUserId,
        assigned_to_user_ids: assignedIds,
        assigned_to_name: assigneeNames,
        assigned_by_user_id: authUser.id,
        assigned_by_name: actorName,
        assigned_at: now,
        status: newStatus,
        same_counter_override: sameCounter,
        same_counter_override_reason: sameCounter ? sanitizeFormulaInjection(rawOverrideReason) : '',
        updated_at: now
      };
      const [session, updRes] = await Promise.all([
        store.getSessionById(caseRecord.session_id),
        store.updateCase(caseId, patch)
      ]);
      if (updRes && updRes.missingMultiAssigneeColumn) {
        sendJson(503, {
          error: 'Multi-assignee recount column (assigned_to_user_ids) is not yet initialized in Supabase. Run database/migrations/20261217_recount_multi_assignee_supabase.sql first.'
        });
        return true;
      }
      const updated = { ...caseRecord, ...patch };

      await store.appendAuditEntry(authUser, {
        action: sameCounter ? 'CASE_ASSIGNED_OVERRIDE' : 'CASE_ASSIGNED',
        session,
        caseRecord: updated,
        oldStatus,
        newStatus,
        reason: sameCounter ? `SAME_COUNTER_OVERRIDE: ${rawOverrideReason}` : (hadPriorAssignee ? 'REASSIGNED' : 'ASSIGNED'),
        summary: `Assigned recount for SKU ${caseRecord.sku} to ${assigneeNames} by ${actorName}${sameCounter ? ' (Admin same-counter override)' : ''}`
      }, { prevHash: preloadedPrevHash });

      sendJson(200, {
        success: true,
        warning: sameCounter ? 'Admin override applied: same person as first counter.' : null,
        case: sanitizeReconciliationCaseForRole(updated, authUser, session)
      }, {
        'Server-Timing': `total;dur=${Date.now() - tAssignStart}`
      });
      return true;
    }

    const caseLookup = await store.getCaseById(caseId);
    if (caseLookup.schemaMissing) {
      sendSchemaMigrationError();
      return true;
    }
    const caseRecord = caseLookup.row;
    if (!caseRecord) {
      sendJson(404, { error: 'Reconciliation case not found' });
      return true;
    }

    const session = await store.getSessionById(caseRecord.session_id);
    const reqSessionId = (parsedUrl && parsedUrl.searchParams.get('session_id')) || '';
    if (reqSessionId && reqSessionId !== caseRecord.session_id) {
      sendJson(403, { error: 'Forbidden (IDOR Protection): Case does not belong to requested session' });
      return true;
    }

    // GET /api/reconciliation/cases/:id
    if (!action && reqMethod === 'GET') {
      const perm = verifyReconciliationPermission(authUser, 'VIEW_CASE', { caseRecord });
      if (!perm.allowed) {
        logSecurityEvent('IDOR_PREVENTED', `${authUser.username} denied access to case ${caseId}`, req);
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      const entriesRes = await store.getEntriesByCase(caseId, caseRecord.session_item_id);
      const entries = (entriesRes.rows || [])
        .map(e => sanitizeCountEntryForRole(e, authUser))
        .filter(Boolean);
      sendJson(200, {
        success: true,
        case: sanitizeReconciliationCaseForRole(caseRecord, authUser, session),
        entries
      });
      return true;
    }

    if (reqMethod !== 'POST') {
      sendJson(405, { error: 'Method not allowed' });
      return true;
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      sendJson(400, { error: 'Malicious payload detected' });
      return true;
    }
    if (body.session_id && String(body.session_id) !== String(caseRecord.session_id)) {
      sendJson(403, { error: 'Forbidden (IDOR Protection): Session ID mismatch on reconciliation case' });
      return true;
    }

    // POST /api/reconciliation/cases/:id/recount
    if (action === 'recount') {
      const perm = verifyReconciliationPermission(authUser, 'RECOUNT', { caseRecord });
      if (!perm.allowed) {
        logSecurityEvent('RECOUNT_IDOR_BLOCKED', `${authUser.username} denied recount on case ${caseId}`, req);
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      if (caseRecord.status === 'CLOSED') {
        sendJson(400, { error: 'Closed case cannot be recounted. An Administrator must reopen the case first.' });
        return true;
      }

      const rawIdemKey = String(body.idempotency_key || '').trim();
      const idemCheck = validateIdentifier(rawIdemKey, 8, 96, 'Idempotency Key');
      if (!idemCheck.valid) {
        sendJson(400, { error: 'Valid idempotency_key (8-96 alphanumeric/dash chars) is required: ' + idemCheck.error });
        return true;
      }
      const idempotencyKey = idemCheck.value;

      // Idempotent duplicate check (offline retry protection)
      const existingEntry = await store.getEntryByIdempotencyKey(idempotencyKey);
      if (existingEntry) {
        sendJson(200, {
          success: true,
          deduplicated: true,
          entry: sanitizeCountEntryForRole(existingEntry, authUser),
          case: sanitizeReconciliationCaseForRole(caseRecord, authUser, session)
        });
        return true;
      }

      const qtyCheck = validatePositiveNumber(body.counted_qty, 10000000, true);
      if (!qtyCheck.valid) {
        sendJson(400, { error: 'Recount quantity is invalid: ' + qtyCheck.error });
        return true;
      }
      const recountQty = qtyCheck.value;

      const rawNote = String(body.note || '').trim();
      if (rawNote.length > 500 || checkScriptInjection(rawNote) || checkMaliciousInput(rawNote)) {
        sendJson(400, { error: 'Invalid note or exceeds 500 characters' });
        return true;
      }
      const cleanNote = rawNote ? sanitizeFormulaInjection(sanitizeString(rawNote, 500)) : '';

      // Allow each assigned recounter 1 active non-voided RECOUNT entry on this case (block same user's duplicate unless voided first)
      const entriesRes = await store.getEntriesByCase(caseId, caseRecord.session_item_id);
      const activeRecounts = (entriesRes.rows || []).filter(e =>
        e.reconciliation_case_id === caseId && e.count_type === 'RECOUNT' && !e.is_voided
      );
      const myActiveRecounts = activeRecounts.filter(e =>
        String(e.counted_by_user_id || '') === String(authUser.id || '')
      );
      if (myActiveRecounts.length > 0 && authUser.role === 'COUNTER') {
        sendJson(409, {
          error: 'You have already submitted a recount for this case. Contact an Executive or Admin to void your recount with a reason before recounting again.'
        });
        return true;
      }
      if (myActiveRecounts.length > 0 && authUser.role !== 'COUNTER') {
        sendJson(409, {
          error: 'You already have an active recount entry on this case. Void it with a reason first, or submit a supervisor FINAL count.'
        });
        return true;
      }

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const platform = sanitizeString(body.device_platform || 'WEB', 24).toUpperCase();
      const entryRow = {
        id: `ent-rc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        session_id: caseRecord.session_id,
        session_item_id: caseRecord.session_item_id,
        reconciliation_case_id: caseId,
        count_type: 'RECOUNT',
        counted_qty: recountQty,
        counted_by_user_id: authUser.id,
        counted_by_name: actorName,
        counted_at: now,
        device_platform: platform || 'WEB',
        note: cleanNote,
        idempotency_key: idempotencyKey,
        is_voided: false,
        void_reason: '',
        voided_by_user_id: null,
        voided_by_name: '',
        voided_at: null,
        created_at: now
      };

      const insertRes = await store.insertCountEntries([entryRow]);
      if (insertRes.schemaMissing) {
        sendSchemaMigrationError();
        return true;
      }

      const tolerance = session ? Number(session.reconciliation_tolerance || 0) : 0;
      const comparison = computeRecountComparison(caseRecord, recountQty, tolerance);
      const oldStatus = caseRecord.status;
      const newStatus = comparison.recommended_status; // RECOUNTED or PENDING_APPROVAL

      const combinedRecounterNames = Array.from(new Set(
        [...activeRecounts.map(e => e.counted_by_name), actorName].filter(Boolean)
      )).join(', ');
      const patch = {
        recount_qty: recountQty,
        recounted_by_user_id: authUser.id,
        recounted_by_name: combinedRecounterNames,
        recounted_at: now,
        comparison_flag: comparison.comparison_flag,
        suggested_fixed: comparison.suggested_fixed,
        suggested_reason: comparison.suggested_reason,
        status: newStatus,
        updated_at: now
      };
      await store.updateCase(caseId, patch);
      const updatedCase = { ...caseRecord, ...patch };

      await store.appendAuditEntry(authUser, {
        action: 'RECOUNT_SUBMITTED',
        session,
        caseRecord: updatedCase,
        oldStatus,
        newStatus,
        remarks: cleanNote,
        summary: `Blind recount (${recountQty}) submitted for SKU ${caseRecord.sku} by ${actorName}. Comparison: ${comparison.comparison_flag}`
      });

      sendJson(201, {
        success: true,
        deduplicated: false,
        entry: sanitizeCountEntryForRole(entryRow, authUser),
        case: sanitizeReconciliationCaseForRole(updatedCase, authUser, session)
      });
      return true;
    }

    // POST /api/reconciliation/cases/:id/final-count (Executive / Manager / Admin supervisor 3rd count)
    if (action === 'final-count') {
      const perm = verifyReconciliationPermission(authUser, 'FINAL_COUNT');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      if (caseRecord.status === 'CLOSED') {
        sendJson(400, { error: 'Closed case is read-only. Reopen case first before adding a final count.' });
        return true;
      }

      const qtyCheck = validatePositiveNumber(body.counted_qty, 10000000, true);
      if (!qtyCheck.valid) {
        sendJson(400, { error: 'Final count quantity is invalid: ' + qtyCheck.error });
        return true;
      }
      const finalQty = qtyCheck.value;

      const rawIdemKey = String(body.idempotency_key || `final-${caseId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`).trim();
      const idemCheck = validateIdentifier(rawIdemKey, 8, 96, 'Idempotency Key');
      if (!idemCheck.valid) {
        sendJson(400, { error: idemCheck.error });
        return true;
      }

      const existingEntry = await store.getEntryByIdempotencyKey(idemCheck.value);
      if (existingEntry) {
        sendJson(200, {
          success: true,
          deduplicated: true,
          entry: existingEntry,
          case: sanitizeReconciliationCaseForRole(caseRecord, authUser, session)
        });
        return true;
      }

      const rawNote = String(body.note || '').trim();
      if (rawNote.length > 500 || checkScriptInjection(rawNote) || checkMaliciousInput(rawNote)) {
        sendJson(400, { error: 'Invalid note or exceeds 500 characters' });
        return true;
      }
      const cleanNote = rawNote ? sanitizeFormulaInjection(sanitizeString(rawNote, 500)) : '';

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const entryRow = {
        id: `ent-fin-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        session_id: caseRecord.session_id,
        session_item_id: caseRecord.session_item_id,
        reconciliation_case_id: caseId,
        count_type: 'FINAL',
        counted_qty: finalQty,
        counted_by_user_id: authUser.id,
        counted_by_name: actorName,
        counted_at: now,
        device_platform: sanitizeString(body.device_platform || 'WEB', 24).toUpperCase(),
        note: cleanNote,
        idempotency_key: idemCheck.value,
        is_voided: false,
        void_reason: '',
        voided_by_user_id: null,
        voided_by_name: '',
        voided_at: null,
        created_at: now
      };

      await store.insertCountEntries([entryRow]);

      const oldStatus = caseRecord.status;
      const newStatus = 'PENDING_APPROVAL';
      const patch = {
        final_count_qty: finalQty,
        final_counted_by_user_id: authUser.id,
        final_counted_by_name: actorName,
        final_counted_at: now,
        status: newStatus,
        updated_at: now
      };
      await store.updateCase(caseId, patch);
      const updatedCase = { ...caseRecord, ...patch };

      await store.appendAuditEntry(authUser, {
        action: 'FINAL_COUNT_SUBMITTED',
        session,
        caseRecord: updatedCase,
        oldStatus,
        newStatus,
        remarks: cleanNote,
        summary: `Supervisor FINAL third count (${finalQty}) submitted for SKU ${caseRecord.sku} by ${actorName}`
      });

      sendJson(201, {
        success: true,
        entry: entryRow,
        case: sanitizeReconciliationCaseForRole(updatedCase, authUser, session)
      });
      return true;
    }

    // POST /api/reconciliation/cases/:id/void-recount (Executive / Manager / Admin — keeps record in history)
    if (action === 'void-recount') {
      const perm = verifyReconciliationPermission(authUser, 'VOID_RECOUNT');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      if (caseRecord.status === 'CLOSED') {
        sendJson(400, { error: 'Cannot void recount on a CLOSED case. Admin must reopen the case first.' });
        return true;
      }

      const reason = sanitizeString(body.reason || '', 500);
      if (checkScriptInjection(reason) || checkMaliciousInput(reason)) {
        sendJson(400, { error: 'Invalid characters detected in void reason' });
        return true;
      }
      if (reason.length < 3) {
        sendJson(400, { error: 'A mandatory void reason is required to void a recount entry.' });
        return true;
      }

      const entriesRes = await store.getEntriesByCase(caseId, caseRecord.session_item_id);
      const caseEntries = (entriesRes.rows || []).filter(e => e.reconciliation_case_id === caseId || e.session_item_id === caseRecord.session_item_id);
      const targetEntryId = body.entry_id ? String(body.entry_id).trim() : null;

      let entryToVoid = null;
      if (targetEntryId) {
        entryToVoid = caseEntries.find(e => e.id === targetEntryId);
      } else {
        // Void latest non-voided RECOUNT (or FINAL if requested)
        const nonVoidedRecounts = caseEntries.filter(e => e.count_type === 'RECOUNT' && !e.is_voided);
        entryToVoid = nonVoidedRecounts[nonVoidedRecounts.length - 1] || null;
      }

      if (!entryToVoid) {
        sendJson(404, { error: 'No active recount entry found to void on this case' });
        return true;
      }
      if (entryToVoid.count_type === 'FIRST') {
        sendJson(400, { error: 'First count (FIRST) entries are immutable evidence and can never be voided.' });
        return true;
      }
      if (entryToVoid.is_voided) {
        sendJson(400, { error: 'This count entry has already been voided.' });
        return true;
      }

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const cleanReason = sanitizeFormulaInjection(reason);
      await store.voidCountEntry(entryToVoid.id, {
        void_reason: cleanReason,
        voided_by_user_id: authUser.id,
        voided_by_name: actorName,
        voided_at: now
      });

      const remainingRecounts = caseEntries.filter(e => e.id !== entryToVoid.id && e.count_type === 'RECOUNT' && !e.is_voided);
      const latestRecount = remainingRecounts.length > 0 ? remainingRecounts[remainingRecounts.length - 1] : null;
      const remainingFinals = caseEntries.filter(e => e.id !== entryToVoid.id && e.count_type === 'FINAL' && !e.is_voided);
      const latestFinal = remainingFinals.length > 0 ? remainingFinals[remainingFinals.length - 1] : null;

      const oldStatus = caseRecord.status;
      let newStatus = getCaseAssignedUserIds(caseRecord).length > 0 ? 'ASSIGNED' : 'OPEN';
      let comp = { comparison_flag: '', suggested_fixed: null, suggested_reason: '' };
      if (latestRecount) {
        const tolerance = session ? Number(session.reconciliation_tolerance || 0) : 0;
        comp = computeRecountComparison(caseRecord, latestRecount.counted_qty, tolerance);
        newStatus = comp.recommended_status;
      } else if (latestFinal) {
        newStatus = 'PENDING_APPROVAL';
      }

      const remainingRecounterNames = Array.from(new Set(
        remainingRecounts.map(e => e.counted_by_name).filter(Boolean)
      )).join(', ');
      const patch = {
        recount_qty: latestRecount ? latestRecount.counted_qty : null,
        recounted_by_user_id: latestRecount ? latestRecount.counted_by_user_id : null,
        recounted_by_name: remainingRecounterNames,
        recounted_at: latestRecount ? latestRecount.counted_at : null,
        final_count_qty: latestFinal ? latestFinal.counted_qty : null,
        final_counted_by_user_id: latestFinal ? latestFinal.counted_by_user_id : null,
        final_counted_by_name: latestFinal ? latestFinal.counted_by_name : '',
        final_counted_at: latestFinal ? latestFinal.counted_at : null,
        comparison_flag: comp.comparison_flag,
        suggested_fixed: comp.suggested_fixed,
        suggested_reason: comp.suggested_reason,
        status: newStatus,
        updated_at: now
      };
      await store.updateCase(caseId, patch);
      const updatedCase = { ...caseRecord, ...patch };

      await store.appendAuditEntry(authUser, {
        action: 'RECOUNT_VOIDED',
        session,
        caseRecord: updatedCase,
        oldStatus,
        newStatus,
        reason: cleanReason,
        summary: `Voided ${entryToVoid.count_type} entry (${entryToVoid.counted_qty}) on SKU ${caseRecord.sku} by ${actorName}. Reason: ${cleanReason}`
      });

      sendJson(200, {
        success: true,
        voided_entry_id: entryToVoid.id,
        case: sanitizeReconciliationCaseForRole(updatedCase, authUser, session)
      });
      return true;
    }

    // POST /api/reconciliation/cases/:id/close
    if (action === 'close') {
      const perm = verifyReconciliationPermission(authUser, 'CLOSE_CASE');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }

      const decision = validateCloseDecisionPayload(body, caseRecord, authUser);
      if (!decision.valid) {
        sendJson(decision.statusCode, { error: decision.error });
        return true;
      }

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const oldStatus = caseRecord.status;
      const patch = {
        variance_fixed: decision.variance_fixed,
        reason_code: decision.reason_code,
        remarks: decision.remarks,
        final_accepted_qty: decision.final_accepted_qty,
        approved_by_user_id: authUser.id,
        approved_by_name: actorName,
        approved_at: now,
        closed_at: now,
        status: 'CLOSED',
        updated_at: now
      };
      await store.updateCase(caseId, patch);
      const updatedCase = { ...caseRecord, ...patch };

      await store.appendAuditEntry(authUser, {
        action: 'CASE_CLOSED',
        session,
        caseRecord: updatedCase,
        oldStatus,
        newStatus: 'CLOSED',
        reason: `${decision.variance_fixed === 'YES' ? 'Fixed=Yes' : 'Fixed=No'} | ${REASON_LABEL_BY_CODE[decision.reason_code] || decision.reason_code}`,
        remarks: decision.remarks,
        summary: `Closed case ${caseRecord.sku} with Fixed=${decision.variance_fixed === 'YES' ? 'Yes' : 'No'}, Final Accepted=${decision.final_accepted_qty}, Reason=${decision.reason_code} by ${actorName}`,
        extra: {
          variance_fixed: decision.variance_fixed,
          final_accepted_qty: decision.final_accepted_qty
        }
      });

      sendJson(200, {
        success: true,
        case: sanitizeReconciliationCaseForRole(updatedCase, authUser, session)
      });
      return true;
    }

    // POST /api/reconciliation/cases/:id/reopen (Admin ONLY)
    if (action === 'reopen') {
      const perm = verifyReconciliationPermission(authUser, 'ADMIN_ONLY');
      if (!perm.allowed) {
        sendJson(perm.statusCode, { error: perm.error });
        return true;
      }
      if (caseRecord.status !== 'CLOSED') {
        sendJson(400, { error: 'Only CLOSED cases can be reopened.' });
        return true;
      }

      const reason = sanitizeString(body.reason || '', 500);
      if (checkScriptInjection(reason) || checkMaliciousInput(reason)) {
        sendJson(400, { error: 'Invalid characters detected in reopen reason' });
        return true;
      }
      if (reason.length < 3) {
        sendJson(400, { error: 'A mandatory reason is required to reopen a closed case.' });
        return true;
      }

      const now = new Date().toISOString();
      const actorName = authUser.full_name || authUser.username;
      const cleanReason = sanitizeFormulaInjection(reason);
      const patch = {
        status: 'PENDING_APPROVAL',
        variance_fixed: null,
        closed_at: null,
        reopened_by_user_id: authUser.id,
        reopened_by_name: actorName,
        reopened_at: now,
        reopen_reason: cleanReason,
        updated_at: now
      };
      await store.updateCase(caseId, patch);
      const updatedCase = { ...caseRecord, ...patch };

      // If session was marked COMPLETED, move back to IN_PROGRESS
      if (session && session.reconciliation_status === 'COMPLETED') {
        await store.updateSession(session.id, {
          reconciliation_status: 'IN_PROGRESS',
          reconciliation_completed_at: null,
          reconciliation_completed_by: null
        });
      }

      await store.appendAuditEntry(authUser, {
        action: 'CASE_REOPENED',
        session,
        caseRecord: updatedCase,
        oldStatus: 'CLOSED',
        newStatus: 'PENDING_APPROVAL',
        reason: cleanReason,
        summary: `Admin ${actorName} reopened closed case ${caseRecord.sku}. Reason: ${cleanReason}`
      });

      sendJson(200, {
        success: true,
        case: sanitizeReconciliationCaseForRole(updatedCase, authUser, session)
      });
      return true;
    }

    sendJson(404, { error: 'Reconciliation case action not found' });
    return true;
  }

  return false;
}

module.exports = {
  createReconciliationStore,
  handleReconciliationRequest,
  generateCasesAndFreezeSession,
  normalizeSessionRow,
  normalizeCaseRow,
  normalizeEntryRow,
  isSupabaseMissingSchema
};
