/**
 * Lina Manufacturing · Reconciliation & Blind Recount Domain Kernel
 * Pure, authoritative business rules shared by Vercel Serverless API (api/index.js)
 * and the Local Authoritative Server (dev-server.js).
 */

const crypto = require('crypto');
const path = require('path');
const {
  sanitizeString,
  sanitizeFormulaInjection,
  validatePositiveNumber,
  validateEnum,
  checkMaliciousInput,
  checkScriptInjection,
  getCaseAssignedUserIds,
  isUserAssignedToCase
} = require('./security');

const RECONCILIATION_REASONS = [
  { code: 'COUNTING_ERROR', label: 'Counting Error' },
  { code: 'FOUND_OTHER_LOCATION', label: 'Found in Another Location' },
  { code: 'BATCH_MIXUP', label: 'Batch Mix-Up' },
  { code: 'LOCATION_MIXUP', label: 'Location Mix-Up' },
  { code: 'DAMAGE', label: 'Damage' },
  { code: 'EXPIRED', label: 'Expired' },
  { code: 'SYSTEM_POSTING_ERROR', label: 'System Posting Error' },
  { code: 'UNRECORDED_ISSUE', label: 'Unrecorded Issue' },
  { code: 'UNRECORDED_RECEIPT', label: 'Unrecorded Receipt' },
  { code: 'ACTUAL_SHORTAGE', label: 'Actual Shortage' },
  { code: 'ACTUAL_SURPLUS', label: 'Actual Surplus' },
  { code: 'SAMPLE', label: 'Sample' },
  { code: 'OTHER', label: 'Other' }
];

const REASON_LABEL_BY_CODE = Object.fromEntries(RECONCILIATION_REASONS.map(r => [r.code, r.label]));
const ALLOWED_REASON_CODES = RECONCILIATION_REASONS.map(r => r.code);
const CASE_TYPES = ['SHORTAGE', 'SURPLUS', 'UNLISTED', 'UNCOUNTED'];
const CASE_STATUSES = ['OPEN', 'ASSIGNED', 'RECOUNTED', 'PENDING_APPROVAL', 'CLOSED'];
const COUNT_ENTRY_TYPES = ['FIRST', 'RECOUNT', 'FINAL'];

const POWERBI_RECON_HEADERS = [
  'Session',
  'SKU',
  'Item Name',
  'Batch',
  'Zone or Location',
  'UOM',
  'Expiry Date',
  'Book Qty',
  'First Count Qty',
  'Variance',
  'Recount Qty',
  'Final Accepted Qty',
  'Variance Fixed',
  'Reason',
  'Remarks',
  'Status',
  'First Counter',
  'Recounter',
  'Approved By',
  'First Count Date',
  'Recount Date',
  'Closed Date'
];

function isSessionFirstCountFrozen(session) {
  if (!session) return false;
  return Boolean(
    session.first_count_frozen === true ||
    session.first_count_frozen === 1 ||
    session.reconciliation_status === 'IN_PROGRESS' ||
    session.reconciliation_status === 'COMPLETED'
  );
}

function isStrictBlindMode(countType) {
  const up = String(countType || '').trim().toUpperCase();
  return up === 'BLIND_ALL' || up === 'DOUBLE_BLIND' || up === 'STRICT_BLIND';
}

/**
 * Determines whether the authenticated user may view Book Qty, First Count Qty, and Variance
 * on reconciliation cases for a given session.
 * - COUNTER: ALWAYS false (recounts are strictly blind at all times)
 * - ADMIN / MANAGER: ALWAYS true
 * - EXECUTIVE / SUPERVISOR: true unless session is BLIND_ALL and reconciliation has not started
 */
function canUserSeeReconciliationNumbers(authUser, session) {
  if (!authUser) return false;
  const role = String(authUser.role || '').toUpperCase();
  if (role === 'COUNTER') return false;
  if (role === 'ADMIN' || role === 'MANAGER') return true;
  if (role === 'EXECUTIVE' || role === 'SUPERVISOR') {
    if (session && isStrictBlindMode(session.count_type)) {
      return isSessionFirstCountFrozen(session) || session.status === 'CLOSED' || session.status === 'LOCKED';
    }
    return true;
  }
  return false;
}

function isRecountQtyVisibleToCounter(session) {
  if (!session) return false;
  return session.recount_show_qtys === true ||
    session.recount_show_qtys === 1 ||
    String(session.recount_show_qtys || '').toLowerCase() === 'true';
}

/**
 * Server-side blind count enforcement on reconciliation case objects.
 * By default (recount_show_qtys = false), strictly strips book qty, first count qty, variance, and suggestions for COUNTER.
 * When Executive/Manager/Admin explicitly enables recount_show_qtys for a session, Counter may view book_qty_snapshot and first_count_qty_snapshot only.
 */
function sanitizeReconciliationCaseForRole(caseRow, authUser, session = null) {
  if (!caseRow || typeof caseRow !== 'object') return null;
  const role = authUser ? String(authUser.role || '').toUpperCase() : 'COUNTER';
  const showRefQtys = isRecountQtyVisibleToCounter(session);
  const assignedIds = getCaseAssignedUserIds(caseRow);
  const clone = {
    ...caseRow,
    assigned_to_user_ids: assignedIds,
    assigned_to_user_id: caseRow.assigned_to_user_id || assignedIds[0] || null,
    recount_show_qtys: showRefQtys
  };

  if (role === 'COUNTER') {
    if (!showRefQtys) {
      delete clone.book_qty_snapshot;
      delete clone.first_count_qty_snapshot;
    }
    delete clone.first_variance;
    delete clone.first_counter_user_id;
    delete clone.first_counter_name;
    delete clone.first_count_date;
    delete clone.case_type;
    delete clone.comparison_flag;
    delete clone.suggested_fixed;
    delete clone.suggested_reason;
    delete clone.final_accepted_qty;
    delete clone.variance_fixed;
    delete clone.reason_code;
    delete clone.remarks;
    delete clone.approved_by_user_id;
    delete clone.approved_by_name;
    delete clone.approved_at;
    delete clone.final_count_qty;
    delete clone.final_counted_by_user_id;
    delete clone.final_counted_by_name;
    delete clone.final_counted_at;
    delete clone.same_counter_override;
    delete clone.same_counter_override_reason;
    return clone;
  }

  if (!canUserSeeReconciliationNumbers(authUser, session)) {
    delete clone.book_qty_snapshot;
    delete clone.first_count_qty_snapshot;
    delete clone.first_variance;
    delete clone.comparison_flag;
    delete clone.suggested_fixed;
    delete clone.suggested_reason;
  }

  return clone;
}

/**
 * Builds the task list returned to an assigned user (my-tasks / my_recount_tasks),
 * supporting multiple assignees per case while keeping each counter's submitted recount isolated.
 */
function buildMyRecountTasksForUser(casesList, entriesList, sessionById, authUser, { includeClosed = false } = {}) {
  if (!authUser || !authUser.id) return [];
  const uid = String(authUser.id).trim();
  const isCounterRole = String(authUser.role || '').toUpperCase() === 'COUNTER';
  const myEntryByCaseId = new Map();
  for (const e of (Array.isArray(entriesList) ? entriesList : [])) {
    if (
      e &&
      e.reconciliation_case_id &&
      !e.is_voided &&
      e.count_type === 'RECOUNT' &&
      String(e.counted_by_user_id || '') === uid &&
      !myEntryByCaseId.has(e.reconciliation_case_id)
    ) {
      myEntryByCaseId.set(e.reconciliation_case_id, e);
    }
  }
  return (Array.isArray(casesList) ? casesList : [])
    .filter(c => c && (includeClosed || c.status !== 'CLOSED') && isUserAssignedToCase(c, uid))
    .map(c => {
      const ses = (sessionById && sessionById.get(c.session_id)) || null;
      const sanitized = sanitizeReconciliationCaseForRole(c, authUser, ses);
      const myEntry = myEntryByCaseId.get(c.id) || null;
      const ownQty = myEntry ? myEntry.counted_qty : null;
      const ownAt = myEntry ? myEntry.counted_at : null;
      if (isCounterRole) {
        sanitized.recount_qty = ownQty;
        sanitized.recounted_by_user_id = myEntry ? myEntry.counted_by_user_id : null;
        sanitized.recounted_by_name = myEntry ? myEntry.counted_by_name : '';
        sanitized.recounted_at = ownAt;
      }
      return {
        ...sanitized,
        my_recount_qty: ownQty,
        my_recounted_at: ownAt,
        session_code: ses ? ses.session_code : c.session_id,
        session_title: ses ? ses.title : '',
        reconciliation_status: ses ? (ses.reconciliation_status || 'IN_PROGRESS') : 'IN_PROGRESS',
        recount_show_qtys: Boolean(ses && ses.recount_show_qtys)
      };
    });
}

/**
 * Filters count_entries for role safety.
 * COUNTER only sees their own non-FIRST entries (never FIRST entries!).
 */
function sanitizeCountEntryForRole(entryRow, authUser) {
  if (!entryRow || typeof entryRow !== 'object') return null;
  const role = authUser ? String(authUser.role || '').toUpperCase() : 'COUNTER';
  if (role === 'COUNTER') {
    if (entryRow.count_type === 'FIRST') return null;
    if (String(entryRow.counted_by_user_id || '') !== String(authUser.id || '')) return null;
  }
  return { ...entryRow };
}

/**
 * Resolves first-count status, qty, counter attribution, variance, and case type for a stock_item.
 */
function resolveItemFirstCountInfo(item, sessionLogs = [], usersList = []) {
  const bookQty = Number(item.system_qty || 0);
  const matchingLogs = (Array.isArray(sessionLogs) ? sessionLogs : [])
    .filter(l => (l.item_id && l.item_id === item.id) || (l.session_id === item.session_id && l.sku === item.sku && (!item.batch_no || !l.batch_no || l.batch_no === item.batch_no)))
    .sort((a, b) => new Date(b.recorded_at || b.timestamp || 0) - new Date(a.recorded_at || a.timestamp || 0));
  const latestLog = matchingLogs[0] || null;

  const rawQty = item.first_counted_qty !== undefined && item.first_counted_qty !== null
    ? Number(item.first_counted_qty)
    : Number(item.total_counted_qty || 0);

  const isCounted = Boolean(
    item.is_unlisted ||
    item.is_verified ||
    item.first_counted_at ||
    item.last_counted_at ||
    item.last_counted_by ||
    rawQty > 0 ||
    latestLog
  );

  const firstCountQty = isCounted ? Number(rawQty.toFixed(4)) : null;
  let firstCounterName = isCounted
    ? String(item.first_counted_by || item.last_counted_by || (latestLog && (latestLog.operator_name || latestLog.counted_by)) || 'Floor Operator').trim()
    : '';
  const firstCountDate = isCounted
    ? (item.first_counted_at || item.last_counted_at || (latestLog && (latestLog.recorded_at || latestLog.timestamp)) || item.updated_at || new Date().toISOString())
    : null;

  const isAdj = /\s*\(Adj\)\s*$/i.test(firstCounterName);
  let firstCounterUserId = null;
  if (firstCounterName && Array.isArray(usersList) && usersList.length > 0) {
    const cleanActor = firstCounterName.replace(/\s*\(Adj\)\s*$/i, '').trim().toLowerCase();
    const matchedUser = usersList.find(u =>
      (u.username && u.username.toLowerCase() === cleanActor) ||
      (u.full_name && u.full_name.toLowerCase() === cleanActor)
    );
    if (matchedUser) {
      firstCounterUserId = matchedUser.id;
      if (!isAdj) {
        firstCounterName = String(matchedUser.full_name || matchedUser.username).trim();
      }
    }
  }

  let caseType = null;
  let firstVariance = 0;
  if (Boolean(item.is_unlisted)) {
    caseType = 'UNLISTED';
    firstVariance = Number(((firstCountQty ?? 0) - bookQty).toFixed(4));
  } else if (!isCounted) {
    caseType = 'UNCOUNTED';
    firstVariance = Number((0 - bookQty).toFixed(4));
  } else {
    firstVariance = Number((firstCountQty - bookQty).toFixed(4));
    if (firstCountQty < bookQty) caseType = 'SHORTAGE';
    else if (firstCountQty > bookQty) caseType = 'SURPLUS';
    else caseType = null; // Matched exactly -> no case created
  }

  return {
    isCounted,
    bookQty,
    firstCountQty,
    firstVariance,
    firstCounterName,
    firstCounterUserId,
    firstCountDate,
    caseType
  };
}

/**
 * Compares Book Qty, First Count Qty, and Recount Qty after a recount submission.
 * Returns suggestion metadata only — NEVER auto-closes a case.
 */
function computeRecountComparison(caseRecord, recountQty, tolerance = 0) {
  const book = Number(caseRecord.book_qty_snapshot || 0);
  const first = (caseRecord.first_count_qty_snapshot !== null && caseRecord.first_count_qty_snapshot !== undefined && caseRecord.first_count_qty_snapshot !== '')
    ? Number(caseRecord.first_count_qty_snapshot)
    : null;
  const recount = Number(recountQty);
  const tol = Math.max(0, Number(tolerance) || 0);

  const matches = (a, b) => a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;

  if (caseRecord.case_type === 'UNCOUNTED') {
    if (matches(recount, book)) {
      return {
        comparison_flag: 'MATCHED_BOOK',
        suggested_fixed: 'YES',
        suggested_reason: 'COUNTING_ERROR',
        suggestion_message: 'Uncounted item verified during recount and matches Book Qty. Suggest Fixed = Yes, Reason = Counting Error.',
        recommended_status: 'RECOUNTED'
      };
    }
    return {
      comparison_flag: 'UNCOUNTED_RECOUNTED',
      suggested_fixed: 'NO',
      suggested_reason: recount < book ? 'ACTUAL_SHORTAGE' : 'ACTUAL_SURPLUS',
      suggestion_message: 'Uncounted item physical qty differs from Book Qty. Supervisor decision required.',
      recommended_status: 'PENDING_APPROVAL'
    };
  }

  if (matches(recount, book)) {
    return {
      comparison_flag: 'MATCHED_BOOK',
      suggested_fixed: 'YES',
      suggested_reason: 'COUNTING_ERROR',
      suggestion_message: 'Recount equals Book Qty. Suggest Variance Fixed = Yes, Reason = Counting Error.',
      recommended_status: 'RECOUNTED'
    };
  }

  if (first !== null && matches(recount, first)) {
    const reason = recount < book ? 'ACTUAL_SHORTAGE' : 'ACTUAL_SURPLUS';
    return {
      comparison_flag: 'CONFIRMED_VARIANCE',
      suggested_fixed: 'NO',
      suggested_reason: reason,
      suggestion_message: `Recount equals First Count (${first}). Suggest Variance Fixed = No, Reason = ${REASON_LABEL_BY_CODE[reason]}.`,
      recommended_status: 'RECOUNTED'
    };
  }

  return {
    comparison_flag: 'THIRD_COUNT_REQUIRED',
    suggested_fixed: null,
    suggested_reason: '',
    suggestion_message: 'Recount differs from both Book Qty and First Count. Third count (FINAL) or supervisor decision required.',
    recommended_status: 'PENDING_APPROVAL'
  };
}

/**
 * Validates payload for closing a reconciliation case.
 */
function validateCloseDecisionPayload(body, caseRecord, authUser) {
  if (!caseRecord) {
    return { valid: false, statusCode: 404, error: 'Reconciliation case not found' };
  }
  if (caseRecord.status === 'CLOSED') {
    return { valid: false, statusCode: 400, error: 'Case is already CLOSED and read-only. Only Admin can reopen it.' };
  }

  const hasRecount = (caseRecord.recount_qty !== null && caseRecord.recount_qty !== undefined) ||
    (caseRecord.final_count_qty !== null && caseRecord.final_count_qty !== undefined);
  const role = String((authUser && authUser.role) || '').toUpperCase();
  if (!hasRecount && !(role === 'ADMIN' && body.override_without_recount === true)) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Cannot close an unrecounted case without a recount (or Administrator override with remarks).'
    };
  }

  const rawFixed = String(body.variance_fixed ?? '').trim().toUpperCase();
  if (rawFixed !== 'YES' && rawFixed !== 'NO') {
    return { valid: false, statusCode: 400, error: 'Variance Fixed must be explicitly selected as Yes or No.' };
  }

  const reasonCheck = validateEnum(String(body.reason_code || '').trim().toUpperCase(), ALLOWED_REASON_CODES, 'Reason');
  if (!reasonCheck.valid) {
    return { valid: false, statusCode: 400, error: reasonCheck.error };
  }

  const qtyCheck = validatePositiveNumber(body.final_accepted_qty, 10000000, true);
  if (!qtyCheck.valid) {
    return { valid: false, statusCode: 400, error: 'Final Accepted Qty is required and must be >= 0: ' + qtyCheck.error };
  }

  const rawRemarks = String(body.remarks ?? '').trim();
  if (checkScriptInjection(rawRemarks) || checkMaliciousInput(rawRemarks)) {
    return { valid: false, statusCode: 400, error: 'Invalid characters detected in remarks.' };
  }
  if (rawRemarks.length > 1000) {
    return { valid: false, statusCode: 400, error: 'Remarks cannot exceed 1000 characters.' };
  }

  if ((rawFixed === 'NO' || reasonCheck.value === 'OTHER') && rawRemarks.length === 0) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Remarks are mandatory when Variance Fixed is No or Reason is Other.'
    };
  }
  if (!hasRecount && rawRemarks.length === 0) {
    return {
      valid: false,
      statusCode: 400,
      error: 'Remarks are mandatory when closing a case without recount via Admin override.'
    };
  }

  return {
    valid: true,
    variance_fixed: rawFixed,
    reason_code: reasonCheck.value,
    final_accepted_qty: qtyCheck.value,
    remarks: sanitizeFormulaInjection(sanitizeString(rawRemarks, 1000))
  };
}

function isSameUserAsFirstCounter(caseRecord, targetUser) {
  if (!caseRecord || !targetUser) return false;
  if (caseRecord.first_counter_user_id && targetUser.id && String(caseRecord.first_counter_user_id) === String(targetUser.id)) {
    return true;
  }
  const firstName = String(caseRecord.first_counter_name || '').replace(/\s*\(Adj\)\s*$/i, '').trim().toLowerCase();
  if (!firstName) return false;
  const uName = String(targetUser.username || '').trim().toLowerCase();
  const fName = String(targetUser.full_name || '').trim().toLowerCase();
  return Boolean((uName && firstName === uName) || (fName && firstName === fName));
}

function computeReconciliationSummary(cases = [], session = null, sessionItems = []) {
  const arr = Array.isArray(cases) ? cases : [];
  let openCases = 0;
  let assignedCases = 0;
  let recountedCases = 0;
  let pendingApprovalCases = 0;
  let closedCases = 0;
  let fixedYesCases = 0;
  let fixedNoCases = 0;

  for (const c of arr) {
    const st = c.status || 'OPEN';
    if (st === 'OPEN') openCases++;
    else if (st === 'ASSIGNED') assignedCases++;
    else if (st === 'RECOUNTED') recountedCases++;
    else if (st === 'PENDING_APPROVAL') pendingApprovalCases++;
    else if (st === 'CLOSED') {
      closedCases++;
      if (c.variance_fixed === 'YES') fixedYesCases++;
      else if (c.variance_fixed === 'NO') fixedNoCases++;
    }
  }

  const totalCases = arr.length;
  const stillPendingCases = totalCases - closedCases;
  const progressPercent = totalCases > 0
    ? Math.round((closedCases / totalCases) * 100)
    : (session && (session.reconciliation_status === 'IN_PROGRESS' || session.reconciliation_status === 'COMPLETED') ? 100 : 0);

  let totalItems = 0;
  let matchedFirstTime = 0;
  if (Array.isArray(sessionItems) && sessionItems.length > 0) {
    totalItems = sessionItems.length;
    const caseItemIds = new Set(arr.map(c => c.session_item_id));
    for (const it of sessionItems) {
      if (!caseItemIds.has(it.id)) {
        const sys = Number(it.system_qty || 0);
        const cnt = Number(it.first_counted_qty ?? it.total_counted_qty ?? 0);
        const counted = Boolean(it.is_verified || it.first_counted_at || it.last_counted_at || it.last_counted_by || cnt > 0);
        if (!it.is_unlisted && counted && sys === cnt) matchedFirstTime++;
      }
    }
  }

  return {
    session_id: session ? session.id : 'ALL',
    session_code: session ? session.session_code : 'ALL',
    first_count_frozen: session ? isSessionFirstCountFrozen(session) : false,
    reconciliation_status: session ? (session.reconciliation_status || 'NOT_STARTED') : 'IN_PROGRESS',
    reconciliation_tolerance: session ? Number(session.reconciliation_tolerance || 0) : 0,
    executive_report_approved: session ? Boolean(session.executive_report_approved) : false,
    total_cases: totalCases,
    open_cases: openCases,
    assigned_cases: assignedCases,
    recounted_cases: recountedCases,
    pending_approval_cases: pendingApprovalCases,
    closed_cases: closedCases,
    still_pending_cases: stillPendingCases,
    fixed_yes_cases: fixedYesCases,
    fixed_no_cases: fixedNoCases,
    progress_percent: progressPercent,
    total_items: totalItems,
    matched_first_time: matchedFirstTime
  };
}

function filterReconciliationCases(cases = [], query = {}, currentUserId = null) {
  const arr = Array.isArray(cases) ? cases : [];
  const status = String(query.status || 'ALL').toUpperCase();
  const caseType = String(query.case_type || 'ALL').toUpperCase();
  const zone = String(query.zone || 'ALL');
  const fixed = String(query.variance_fixed || 'ALL').toUpperCase();
  const assigned = String(query.assigned || 'ALL');
  const search = String(query.search || '').trim().toLowerCase();

  return arr.filter(c => {
    if (status !== 'ALL' && String(c.status || '').toUpperCase() !== status) return false;
    if (caseType !== 'ALL' && String(c.case_type || '').toUpperCase() !== caseType) return false;
    if (zone !== 'ALL' && String(c.zone_location || 'General') !== zone) return false;
    if (fixed === 'YES' && c.variance_fixed !== 'YES') return false;
    if (fixed === 'NO' && c.variance_fixed !== 'NO') return false;
    if (fixed === 'PENDING' && (c.variance_fixed === 'YES' || c.variance_fixed === 'NO')) return false;
    if (assigned === 'ME' && currentUserId && !isUserAssignedToCase(c, currentUserId)) return false;
    if (assigned === 'UNASSIGNED' && getCaseAssignedUserIds(c).length > 0) return false;
    if (assigned === 'ASSIGNED' && getCaseAssignedUserIds(c).length === 0) return false;
    if (assigned !== 'ALL' && assigned !== 'ME' && assigned !== 'UNASSIGNED' && assigned !== 'ASSIGNED') {
      if (!isUserAssignedToCase(c, assigned)) return false;
    }
    if (search) {
      const hay = [
        c.sku, c.item_name, c.batch_no, c.zone_location, c.barcode,
        c.first_counter_name, c.recounted_by_name, c.assigned_to_name, c.reason_code, c.remarks
      ].map(x => String(x || '').toLowerCase()).join(' ');
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

function formatPowerBiExportDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return String(ts);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function formatVarianceFixedLabel(c) {
  if (c && c.status === 'CLOSED') {
    if (c.variance_fixed === 'YES') return 'Yes';
    if (c.variance_fixed === 'NO') return 'No';
  }
  return 'Pending';
}

function buildPowerBiReconciliationExportData(cases = [], sessionsMap = new Map(), allItems = []) {
  const sortedCases = (Array.isArray(cases) ? cases : []).slice().sort((a, b) => {
    const scA = (sessionsMap.get(a.session_id)?.session_code || a.session_id || '');
    const scB = (sessionsMap.get(b.session_id)?.session_code || b.session_id || '');
    const sCmp = scA.localeCompare(scB);
    if (sCmp !== 0) return sCmp;
    const zCmp = String(a.zone_location || '').localeCompare(String(b.zone_location || ''));
    if (zCmp !== 0) return zCmp;
    return String(a.sku || '').localeCompare(String(b.sku || ''));
  });

  const rows = sortedCases.map(c => {
    const ses = sessionsMap.get(c.session_id);
    const sesCode = ses ? (ses.session_code || ses.title || ses.id) : (c.session_id || '');
    const reasonLabel = REASON_LABEL_BY_CODE[c.reason_code] || c.reason_code || '';
    const firstQtyVal = (c.first_count_qty_snapshot !== null && c.first_count_qty_snapshot !== undefined && c.first_count_qty_snapshot !== '')
      ? Number(c.first_count_qty_snapshot)
      : '';
    const recountQtyVal = (c.recount_qty !== null && c.recount_qty !== undefined && c.recount_qty !== '')
      ? Number(c.recount_qty)
      : '';
    const finalAccVal = (c.final_accepted_qty !== null && c.final_accepted_qty !== undefined && c.final_accepted_qty !== '')
      ? Number(c.final_accepted_qty)
      : '';

    return [
      sanitizeFormulaInjection(sesCode),
      sanitizeFormulaInjection(c.sku || ''),
      sanitizeFormulaInjection(c.item_name || ''),
      sanitizeFormulaInjection(c.batch_no || ''),
      sanitizeFormulaInjection(c.zone_location || 'General'),
      sanitizeFormulaInjection(c.uom || 'PCS'),
      sanitizeFormulaInjection(c.expiry_date || ''),
      Number(c.book_qty_snapshot ?? 0),
      firstQtyVal,
      Number(c.first_variance ?? 0),
      recountQtyVal,
      finalAccVal,
      formatVarianceFixedLabel(c),
      sanitizeFormulaInjection(reasonLabel),
      sanitizeFormulaInjection(c.remarks || ''),
      sanitizeFormulaInjection(c.status || 'OPEN'),
      sanitizeFormulaInjection(c.first_counter_name || ''),
      sanitizeFormulaInjection(c.recounted_by_name || ''),
      sanitizeFormulaInjection(c.approved_by_name || ''),
      formatPowerBiExportDate(c.first_count_date),
      formatPowerBiExportDate(c.recounted_at),
      formatPowerBiExportDate(c.closed_at)
    ];
  });

  // Optional 2nd sheet: All Session Items (denominator including matched-first-time items)
  const caseByItemId = new Map(sortedCases.map(c => [c.session_item_id, c]));
  const allItemsHeaders = [
    'Session', 'SKU', 'Item Name', 'Batch', 'Zone or Location', 'UOM', 'Expiry Date',
    'Book Qty', 'First Count Qty', 'Variance', 'Matched First Time', 'Case Status', 'Variance Fixed', 'Final Accepted Qty'
  ];
  const allItemsRows = (Array.isArray(allItems) ? allItems : []).map(it => {
    const ses = sessionsMap.get(it.session_id);
    const sesCode = ses ? (ses.session_code || ses.id) : (it.session_id || '');
    const c = caseByItemId.get(it.id);
    const book = c ? Number(c.book_qty_snapshot ?? 0) : Number(it.system_qty ?? 0);
    const first = c
      ? (c.first_count_qty_snapshot !== null && c.first_count_qty_snapshot !== undefined ? Number(c.first_count_qty_snapshot) : '')
      : Number(it.first_counted_qty ?? it.total_counted_qty ?? 0);
    const variance = c ? Number(c.first_variance ?? 0) : Number(((typeof first === 'number' ? first : 0) - book).toFixed(4));
    const matchedFirst = !c && !it.is_unlisted && Boolean(it.is_verified || it.first_counted_at || it.last_counted_at || it.last_counted_by || Number(it.total_counted_qty) > 0) && variance === 0;
    return [
      sanitizeFormulaInjection(sesCode),
      sanitizeFormulaInjection(it.sku || ''),
      sanitizeFormulaInjection(it.item_name || ''),
      sanitizeFormulaInjection(it.batch_no || ''),
      sanitizeFormulaInjection(it.zone_location || 'General'),
      sanitizeFormulaInjection(it.uom || 'PCS'),
      sanitizeFormulaInjection(it.expiry_date || ''),
      book,
      first,
      variance,
      matchedFirst ? 'Yes' : 'No',
      c ? c.status : (matchedFirst ? 'MATCHED' : 'UNCOUNTED'),
      c ? formatVarianceFixedLabel(c) : (matchedFirst ? 'Yes' : 'Pending'),
      c && c.final_accepted_qty !== null && c.final_accepted_qty !== undefined ? Number(c.final_accepted_qty) : (matchedFirst ? first : '')
    ];
  });

  return {
    headers: POWERBI_RECON_HEADERS,
    rows,
    allItemsHeaders,
    allItemsRows
  };
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildPowerBiReconciliationCsv(exportData) {
  const lines = [exportData.headers.map(escapeCsvCell).join(',')];
  for (const row of exportData.rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

function buildPowerBiReconciliationWorkbookBuffer(exportData) {
  const XLSX = require(path.join(__dirname, '..', 'vendor', 'xlsx.full.min.js'));
  const wb = XLSX.utils.book_new();
  const wsCases = XLSX.utils.aoa_to_sheet([exportData.headers, ...exportData.rows]);
  wsCases['!cols'] = [
    { wch: 18 }, { wch: 18 }, { wch: 36 }, { wch: 16 }, { wch: 20 }, { wch: 8 }, { wch: 12 },
    { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 14 },
    { wch: 22 }, { wch: 30 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 18 },
    { wch: 20 }, { wch: 20 }, { wch: 20 }
  ];
  wsCases['!autofilter'] = { ref: `A1:V${Math.max(1, exportData.rows.length + 1)}` };
  XLSX.utils.book_append_sheet(wb, wsCases, 'Reconciliation Cases');

  if (exportData.allItemsRows && exportData.allItemsRows.length > 0) {
    const wsAll = XLSX.utils.aoa_to_sheet([exportData.allItemsHeaders, ...exportData.allItemsRows]);
    wsAll['!autofilter'] = { ref: `A1:N${Math.max(1, exportData.allItemsRows.length + 1)}` };
    XLSX.utils.book_append_sheet(wb, wsAll, 'All Session Items');
  }

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function buildReconciliationAuditEntry(authUser, {
  action,
  session = null,
  caseRecord = null,
  item = null,
  oldStatus = null,
  newStatus = null,
  reason = '',
  remarks = '',
  summary = '',
  extra = {},
  prevHash = 'GENESIS_ROOT'
}) {
  const now = new Date().toISOString();
  const actorId = authUser && authUser.id ? String(authUser.id) : 'system';
  const actorName = authUser ? String(authUser.full_name || authUser.username || 'System') : 'System';
  const actorRole = authUser && authUser.role ? String(authUser.role) : 'SYSTEM';
  const sessionCode = (session && (session.session_code || session.id)) || (caseRecord && caseRecord.session_id) || '';
  const itemRef = (caseRecord && (caseRecord.sku || caseRecord.id)) || (item && (item.sku || item.id)) || sessionCode || 'RECONCILIATION';

  const detailsObj = {
    summary: summary || action,
    user: actorName,
    username: authUser ? authUser.username : 'system',
    role: actorRole,
    session_id: (session && session.id) || (caseRecord && caseRecord.session_id) || '',
    session: sessionCode,
    case_id: caseRecord ? caseRecord.id : '',
    item_id: (caseRecord && caseRecord.session_item_id) || (item && item.id) || '',
    item: (caseRecord && caseRecord.sku) || (item && item.sku) || '',
    old_status: oldStatus,
    new_status: newStatus,
    reason: reason || '',
    remarks: remarks || '',
    time: now,
    ...extra
  };
  const detailsJson = JSON.stringify(detailsObj);
  const payload = `${prevHash}:${now}:${actorId}:${action}:${detailsJson}:${itemRef}`;
  const eventHash = crypto.createHash('sha256').update(payload).digest('hex').substring(0, 32);

  return {
    id: 'adt-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
    timestamp: now,
    user_id: actorId,
    username: authUser ? (authUser.username || actorName) : 'System',
    role: actorRole,
    action,
    category: 'RECONCILIATION',
    details: detailsJson,
    target: String(itemRef).slice(0, 128),
    prev_hash: prevHash,
    event_hash: eventHash
  };
}

module.exports = {
  RECONCILIATION_REASONS,
  REASON_LABEL_BY_CODE,
  ALLOWED_REASON_CODES,
  CASE_TYPES,
  CASE_STATUSES,
  COUNT_ENTRY_TYPES,
  POWERBI_RECON_HEADERS,
  isSessionFirstCountFrozen,
  isStrictBlindMode,
  isRecountQtyVisibleToCounter,
  getCaseAssignedUserIds,
  isUserAssignedToCase,
  canUserSeeReconciliationNumbers,
  sanitizeReconciliationCaseForRole,
  sanitizeCountEntryForRole,
  buildMyRecountTasksForUser,
  resolveItemFirstCountInfo,
  computeRecountComparison,
  validateCloseDecisionPayload,
  isSameUserAsFirstCounter,
  computeReconciliationSummary,
  filterReconciliationCases,
  formatPowerBiExportDate,
  formatVarianceFixedLabel,
  buildPowerBiReconciliationExportData,
  buildPowerBiReconciliationCsv,
  buildPowerBiReconciliationWorkbookBuffer,
  buildReconciliationAuditEntry
};
