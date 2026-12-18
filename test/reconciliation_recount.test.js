/**
 * Lina Manufacturing · Reconciliation & Blind Recount Test Suite
 *
 * Covers all 15 requirements in an isolated child server backed by a temporary SQLite database
 * (SKIP_SUPABASE=true) plus pure unit tests for lib/reconciliation.js & lib/security.js and UI contract checks.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const XLSX = require('../vendor/xlsx.full.min.js');

const {
  RECONCILIATION_REASONS,
  POWERBI_RECON_HEADERS,
  computeRecountComparison,
  validateCloseDecisionPayload,
  sanitizeReconciliationCaseForRole
} = require('../lib/reconciliation');

let serverProc = null;
let tmpDir = null;
let baseUrl = '';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function apiRequest(urlPath, { method = 'GET', token = '', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlPath, baseUrl);
    const reqHeaders = {
      'User-Agent': 'Lina-Reconciliation-TestSuite/1.0',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    };
    let payloadStr = null;
    if (body !== null && body !== undefined) {
      payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payloadStr);
    }

    const req = http.request(target, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text, json });
      });
    });
    req.on('error', reject);
    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

async function waitForServerReady(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await apiRequest('/api/health');
      if (res.status === 200) return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Isolated test server did not become ready in time');
}

async function loginAs(username, password) {
  const res = await apiRequest('/api/auth/login', {
    method: 'POST',
    body: { username, password }
  });
  assert.strictEqual(res.status, 200, `Expected login success for ${username}, got ${res.status}: ${res.text}`);
  return { token: res.json.token, user: res.json.user };
}

describe('Lina Stock Count · Reconciliation & Blind Recount Suite', () => {
  let adminAuth;
  let execAuth;
  let managerAuth;
  let counter1Auth;
  let counter2Auth;

  const ses1Id = 'ses-recon-test-1';
  const ses2Id = 'ses-recon-test-2';
  const itemMatchId = 'itm-rec-match';
  const itemShortId = 'itm-rec-short';
  const itemSurplusId = 'itm-rec-surplus';
  const itemUncountedId = 'itm-rec-uncounted';
  const itemOtherSesId = 'itm-rec-other-ses';

  let caseShortId;
  let caseSurplusId;
  let caseUncountedId;
  let caseUnlistedId;
  let caseOtherSesId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lina-recon-test-'));
    const dbFile = path.join(tmpDir, 'reconciliation_test.db');
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;

    serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'dev-server.js')], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        SKIP_SUPABASE: 'true',
        DATABASE_FILE: dbFile,
        SESSION_SECRET: 'isolated-test-secret-key-2026-reconciliation'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await waitForServerReady();

    adminAuth = await loginAs('Chinthaka', 'admin123');
    execAuth = await loginAs('Ayeshika', 'super123');
    counter1Auth = await loginAs('Navod', 'NavodS00');

    // Create dedicated MANAGER and second COUNTER in isolated test DB
    const mgrCreate = await apiRequest('/api/auth/users', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        action: 'CREATE',
        username: 'mgr_recon',
        full_name: 'Warehouse Manager Test',
        role: 'MANAGER',
        password: 'MgrPassword#2026'
      }
    });
    assert.strictEqual(mgrCreate.status, 200, `Create manager failed: ${mgrCreate.text}`);
    managerAuth = await loginAs('mgr_recon', 'MgrPassword#2026');

    const c2Create = await apiRequest('/api/auth/users', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        action: 'CREATE',
        username: 'cnt_two',
        full_name: 'Second Counter Test',
        role: 'COUNTER',
        password: 'CntTwoPass#2026'
      }
    });
    assert.strictEqual(c2Create.status, 200, `Create counter2 failed: ${c2Create.text}`);
    counter2Auth = await loginAs('cnt_two', 'CntTwoPass#2026');

    // Create Session 1 with 4 master items across ZONE-A and ZONE-B
    const ses1Res = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: ses1Id,
          session_code: 'SC-RECON-01',
          title: 'Q4 Reconciliation Test Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE'
        },
        items: [
          {
            id: itemMatchId,
            sku: 'SKU-MATCH-01',
            item_name: 'Matched Capsule 10mg',
            barcode: 'BC-MATCH-01',
            batch_no: 'B01',
            expiry_date: '2027-06-30',
            zone_location: 'ZONE-A',
            system_qty: 10,
            total_counted_qty: 0,
            uom: 'BOX'
          },
          {
            id: itemShortId,
            sku: 'SKU-SHORT-02',
            item_name: 'Shortage Syrup 100ml',
            barcode: 'BC-SHORT-02',
            batch_no: 'B02',
            expiry_date: '2027-09-15',
            zone_location: 'ZONE-A',
            system_qty: 20,
            total_counted_qty: 0,
            uom: 'BTL'
          },
          {
            id: itemSurplusId,
            sku: 'SKU-SURP-03',
            item_name: 'Surplus Vial 5ml',
            barcode: 'BC-SURP-03',
            batch_no: 'B03',
            expiry_date: '2028-01-10',
            zone_location: 'ZONE-B',
            system_qty: 10,
            total_counted_qty: 0,
            uom: 'VIAL'
          },
          {
            id: itemUncountedId,
            sku: 'SKU-UNC-04',
            item_name: 'Uncounted Tablet 50mg',
            barcode: 'BC-UNC-04',
            batch_no: 'B04',
            expiry_date: '2027-12-31',
            zone_location: 'ZONE-B',
            system_qty: 8,
            total_counted_qty: 0,
            uom: 'PACK'
          }
        ]
      }
    });
    assert.strictEqual(ses1Res.status, 201, `Create session 1 failed: ${ses1Res.text}`);

    // Create Session 2 (for IDOR & unapproved executive export testing)
    const ses2Res = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: ses2Id,
          session_code: 'SC-RECON-02',
          title: 'Separate Isolated Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE'
        },
        items: [
          {
            id: itemOtherSesId,
            sku: 'SKU-OTHER-99',
            item_name: 'Separate Session Item',
            barcode: 'BC-OTHER-99',
            batch_no: 'B99',
            expiry_date: '2028-03-01',
            zone_location: 'ZONE-C',
            system_qty: 30,
            total_counted_qty: 0,
            uom: 'PCS'
          }
        ]
      }
    });
    assert.strictEqual(ses2Res.status, 201);

    // Record First Counts by Counter 1 (Navod)
    for (const entry of [
      { item_id: itemMatchId, sku: 'SKU-MATCH-01', counted_qty: 10, location: 'ZONE-A', batch_no: 'B01' },
      { item_id: itemShortId, sku: 'SKU-SHORT-02', counted_qty: 15, location: 'ZONE-A', batch_no: 'B02' },
      { item_id: itemSurplusId, sku: 'SKU-SURP-03', counted_qty: 14, location: 'ZONE-B', batch_no: 'B03' },
      // Unlisted floor item added during first count
      { sku: 'SKU-UNLIST-05', item_name: 'Unlisted Glove Pack', counted_qty: 6, location: 'ZONE-B', batch_no: 'BUNL', uom: 'BOX' }
    ]) {
      const cRes = await apiRequest('/api/stock/count', {
        method: 'POST',
        token: counter1Auth.token,
        body: { session_id: ses1Id, mode: 'REPLACE', ...entry }
      });
      assert.strictEqual(cRes.status, 200, `First count failed for ${entry.sku}: ${cRes.text}`);
    }

    // Start reconciliation on Session 2 as well for multi-session checks
    const start2 = await apiRequest(`/api/sessions/${ses2Id}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(start2.status, 200);
    caseOtherSesId = start2.json.cases[0].id;
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  test('TST-REC-01: Start Reconciliation auto-creates variance cases, excludes matched items, regenerates idempotently & freezes first count', async () => {
    // Non-admin/counter cannot start
    const counterStart = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/start`, {
      method: 'POST',
      token: counter1Auth.token,
      body: {}
    });
    assert.strictEqual(counterStart.status, 403);

    // Admin starts reconciliation
    const startRes = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(startRes.status, 200, startRes.text);
    assert.strictEqual(startRes.json.created_cases_count, 4, 'Matched item must NOT generate a variance case');
    assert.strictEqual(startRes.json.session.first_count_frozen, true);
    assert.strictEqual(startRes.json.session.reconciliation_status, 'IN_PROGRESS');

    const cases = startRes.json.cases;
    const bySku = new Map(cases.map(c => [c.sku, c]));
    assert.strictEqual(bySku.has('SKU-MATCH-01'), false, 'Matched SKU must not have a case');

    const shortCase = bySku.get('SKU-SHORT-02');
    const surpCase = bySku.get('SKU-SURP-03');
    const uncCase = bySku.get('SKU-UNC-04');
    const unlCase = bySku.get('SKU-UNLIST-05');

    assert.ok(shortCase && surpCase && uncCase && unlCase);
    assert.strictEqual(shortCase.case_type, 'SHORTAGE');
    assert.strictEqual(surpCase.case_type, 'SURPLUS');
    assert.strictEqual(uncCase.case_type, 'UNCOUNTED');
    assert.strictEqual(unlCase.case_type, 'UNLISTED');

    // Empty Fixed until decision is made
    for (const c of cases) {
      assert.strictEqual(c.status, 'OPEN');
      assert.strictEqual(c.variance_fixed, null, `variance_fixed must be null until closed on ${c.sku}`);
    }

    caseShortId = shortCase.id;
    caseSurplusId = surpCase.id;
    caseUncountedId = uncCase.id;
    caseUnlistedId = unlCase.id;

    assert.strictEqual(shortCase.book_qty_snapshot, 20);
    assert.strictEqual(shortCase.first_count_qty_snapshot, 15);
    assert.strictEqual(shortCase.first_variance, -5);
    assert.strictEqual(shortCase.first_counter_name, 'Navod Sanjana');

    // Verify first count is frozen against new counts, edits, deletes & session unlock
    const postCountFrozen = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { session_id: ses1Id, item_id: itemShortId, sku: 'SKU-SHORT-02', counted_qty: 99, mode: 'REPLACE' }
    });
    assert.strictEqual(postCountFrozen.status, 400, 'Count submission must be blocked after freeze');
    assert.match(postCountFrozen.json.error || '', /frozen/i);

    const editFrozen = await apiRequest(`/api/stock/item/${itemShortId}`, {
      method: 'PATCH',
      token: adminAuth.token,
      body: { total_counted_qty: 99 }
    });
    assert.strictEqual(editFrozen.status, 400, 'Admin item edit must be blocked after freeze');
    assert.match(editFrozen.json.error || '', /frozen/i);

    const unlockFrozen = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: adminAuth.token,
      body: { id: ses1Id, status: 'ACTIVE' }
    });
    assert.strictEqual(unlockFrozen.status, 409, 'Cannot reopen counting once first count is frozen');

    // Assign 1 case and regenerate -> must not duplicate cases or reset assigned status
    const assignOne = await apiRequest(`/api/reconciliation/cases/${caseShortId}/assign`, {
      method: 'POST',
      token: managerAuth.token,
      body: { assigned_to_user_id: counter2Auth.user.id }
    });
    assert.strictEqual(assignOne.status, 200);

    const regenRes = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/regenerate`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(regenRes.status, 200);
    assert.strictEqual(regenRes.json.created_cases_count, 0, 'Regenerate must not duplicate existing cases');
    assert.strictEqual(regenRes.json.total_cases, 4);
    const refreshedShort = regenRes.json.cases.find(c => c.id === caseShortId);
    assert.strictEqual(refreshedShort.status, 'ASSIGNED', 'Regenerate must preserve ASSIGNED status');
  });

  test('TST-REC-02: Same-counter warning, Admin override audit, and bulk/zone assign', async () => {
    // Executive cannot assign shortage case back to first counter (Navod)
    const execSame = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/assign`, {
      method: 'POST',
      token: execAuth.token,
      body: { assigned_to_user_id: counter1Auth.user.id }
    });
    assert.strictEqual(execSame.status, 403);
    assert.strictEqual(execSame.json.same_counter_conflict, true);

    // Admin without override reason gets 409 conflict warning
    const adminNoReason = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/assign`, {
      method: 'POST',
      token: adminAuth.token,
      body: { assigned_to_user_id: counter1Auth.user.id }
    });
    assert.strictEqual(adminNoReason.status, 409);
    assert.strictEqual(adminNoReason.json.requires_override, true);

    // Admin WITH override reason succeeds and records same_counter_override
    const adminOverride = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/assign`, {
      method: 'POST',
      token: adminAuth.token,
      body: {
        assigned_to_user_id: counter1Auth.user.id,
        override_same_counter: true,
        override_reason: 'Supervisor verified only Navod available for Zone-B night count'
      }
    });
    assert.strictEqual(adminOverride.status, 200);
    assert.strictEqual(adminOverride.json.case.same_counter_override, true);

    // Zone bulk assign: assign all ZONE-B open/assigned cases to counter2 cleanly
    const zoneBulk = await apiRequest('/api/reconciliation/cases/bulk-assign', {
      method: 'POST',
      token: managerAuth.token,
      body: {
        session_id: ses1Id,
        zone: 'ZONE-B',
        assigned_to_user_id: counter2Auth.user.id
      }
    });
    assert.strictEqual(zoneBulk.status, 200, zoneBulk.text);
    assert.strictEqual(zoneBulk.json.assigned_count, 3, 'ZONE-B contains Surplus, Uncounted, Unlisted');
  });

  test('TST-REC-03: Blind recount server stripping, counter isolation & IDOR protection', async () => {
    // Counter 2 fetches my-tasks
    const tasksRes = await apiRequest('/api/reconciliation/my-tasks', {
      token: counter2Auth.token
    });
    assert.strictEqual(tasksRes.status, 200);
    assert.strictEqual(tasksRes.json.tasks.length, 4, 'Counter 2 should only see their 4 assigned tasks in Session 1');

    for (const t of tasksRes.json.tasks) {
      assert.strictEqual(t.book_qty_snapshot, undefined, 'Book Qty MUST NOT be sent to blind counter');
      assert.strictEqual(t.first_count_qty_snapshot, undefined, 'First Count Qty MUST NOT be sent to blind counter');
      assert.strictEqual(t.first_variance, undefined, 'Variance MUST NOT be sent to blind counter');
      assert.strictEqual(t.first_counter_name, undefined, 'First counter name MUST NOT be sent to blind counter');
      assert.strictEqual(t.suggested_fixed, undefined, 'Suggestions MUST NOT be sent to blind counter');
      assert.ok(t.sku && t.item_name && t.uom, 'Blind item info must still be present');
    }

    // Counter fetching /api/stock/db also receives zero book/first/variance in my_recount_tasks and empty reconciliation_cases
    const dbCounter = await apiRequest('/api/stock/db', { token: counter2Auth.token });
    assert.strictEqual(dbCounter.status, 200);
    assert.strictEqual(dbCounter.json.reconciliation_cases.length, 0);
    assert.ok(dbCounter.json.my_recount_tasks.length >= 4);
    for (const t of dbCounter.json.my_recount_tasks) {
      assert.strictEqual(t.book_qty_snapshot, undefined);
      assert.strictEqual(t.first_count_qty_snapshot, undefined);
      assert.strictEqual(t.first_variance, undefined);
    }

    // Counter cannot open worklist or another case or tamper with session_id
    const blockedWorklist = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/cases`, { token: counter2Auth.token });
    assert.strictEqual(blockedWorklist.status, 403);

    const ownDetailBlind = await apiRequest(`/api/reconciliation/cases/${caseShortId}`, { token: counter2Auth.token });
    assert.strictEqual(ownDetailBlind.status, 200);
    assert.strictEqual(ownDetailBlind.json.case.book_qty_snapshot, undefined, 'Own case detail must strip book_qty_snapshot for Counter');
    assert.strictEqual(ownDetailBlind.json.case.first_count_qty_snapshot, undefined, 'Own case detail must strip first_count_qty_snapshot for Counter');
    assert.strictEqual(ownDetailBlind.json.case.first_variance, undefined, 'Own case detail must strip first_variance for Counter');
    assert.strictEqual(ownDetailBlind.json.entries.some(e => e.count_type === 'FIRST'), false, 'Counter must never see FIRST entries');

    const blockedCrossSessionId = await apiRequest(`/api/reconciliation/cases/${caseShortId}?session_id=${ses2Id}`, { token: counter2Auth.token });
    assert.strictEqual(blockedCrossSessionId.status, 403);

    const blockedOtherSession = await apiRequest(`/api/reconciliation/cases/${caseOtherSesId}`, { token: counter2Auth.token });
    assert.strictEqual(blockedOtherSession.status, 403);

    const blockedAssign = await apiRequest(`/api/reconciliation/cases/${caseShortId}/assign`, {
      method: 'POST', token: counter2Auth.token, body: { assigned_to_user_id: counter2Auth.user.id }
    });
    assert.strictEqual(blockedAssign.status, 403);

    const blockedClose = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST', token: counter2Auth.token, body: { variance_fixed: 'YES', reason_code: 'COUNTING_ERROR', final_accepted_qty: 20 }
    });
    assert.strictEqual(blockedClose.status, 403);

    const blockedExport = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/export?format=csv`, { token: counter2Auth.token });
    assert.strictEqual(blockedExport.status, 403);

    // Counter 1 cannot submit recount on Counter 2's assigned case (IDOR / assignment check)
    const wrongCounterRecount = await apiRequest(`/api/reconciliation/cases/${caseShortId}/recount`, {
      method: 'POST',
      token: counter1Auth.token,
      body: { counted_qty: 20, idempotency_key: 'idem-wrong-user-01' }
    });
    assert.strictEqual(wrongCounterRecount.status, 403);
  });

  test('TST-REC-04: Append-only RECOUNT, idempotency deduplication, comparison suggestions, Void & FINAL 3rd count', async () => {
    // 1. Submit blind recount matching Book Qty (20)
    const idemShort = 'idem-short-recount-001';
    const rec1 = await apiRequest(`/api/reconciliation/cases/${caseShortId}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 20, note: 'Found extra box behind shelf', idempotency_key: idemShort }
    });
    assert.strictEqual(rec1.status, 201);
    assert.strictEqual(rec1.json.deduplicated, false);
    assert.strictEqual(rec1.json.case.book_qty_snapshot, undefined, 'Recount response for Counter must still strip book_qty');

    // Duplicate retry with identical idempotency_key must deduplicate without creating another entry
    const rec1Retry = await apiRequest(`/api/reconciliation/cases/${caseShortId}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 20, note: 'Found extra box behind shelf', idempotency_key: idemShort }
    });
    assert.strictEqual(rec1Retry.status, 200);
    assert.strictEqual(rec1Retry.json.deduplicated, true);

    // Verify Manager sees suggestion WITHOUT auto-closing & first count untouched
    const shortDetail = await apiRequest(`/api/reconciliation/cases/${caseShortId}`, { token: managerAuth.token });
    assert.strictEqual(shortDetail.status, 200);
    const sc = shortDetail.json.case;
    assert.strictEqual(sc.first_count_qty_snapshot, 15, 'Recount must NEVER overwrite first count');
    assert.strictEqual(sc.first_counter_name, 'Navod Sanjana');
    assert.strictEqual(sc.recount_qty, 20);
    assert.strictEqual(sc.comparison_flag, 'MATCHED_BOOK');
    assert.strictEqual(sc.suggested_fixed, 'YES');
    assert.strictEqual(sc.suggested_reason, 'COUNTING_ERROR');
    assert.notStrictEqual(sc.status, 'CLOSED', 'System must NEVER auto-close case');
    assert.strictEqual(sc.variance_fixed, null);

    // Count entries strictly preserved: 1 FIRST + 1 RECOUNT (no duplicates from retry)
    const activeEntriesShort = shortDetail.json.entries.filter(e => !e.is_voided);
    assert.strictEqual(activeEntriesShort.filter(e => e.count_type === 'RECOUNT').length, 1);
    const firstEntryShort = shortDetail.json.entries.find(e => e.count_type === 'FIRST');
    assert.ok(firstEntryShort && firstEntryShort.counted_qty === 15);

    // FIRST entry can NEVER be voided
    const voidFirstTry = await apiRequest(`/api/reconciliation/cases/${caseShortId}/void-recount`, {
      method: 'POST',
      token: adminAuth.token,
      body: { entry_id: firstEntryShort.id, reason: 'Try voiding first' }
    });
    assert.strictEqual(voidFirstTry.status, 400);

    // 2. Surplus item: wrong recount (99) -> voided with reason (stays in history!) -> new recount (12) -> THIRD_COUNT_REQUIRED -> FINAL 3rd count (14)
    const wrongRec = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 99, idempotency_key: 'idem-surp-wrong-99' }
    });
    assert.strictEqual(wrongRec.status, 201);

    const voidRes = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/void-recount`, {
      method: 'POST',
      token: execAuth.token,
      body: { reason: 'Entered carton quantity instead of vials' }
    });
    assert.strictEqual(voidRes.status, 200);

    const newRec = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 12, idempotency_key: 'idem-surp-recount-12' }
    });
    assert.strictEqual(newRec.status, 201);

    const surpDetailBeforeFinal = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}`, { token: execAuth.token });
    assert.strictEqual(surpDetailBeforeFinal.json.case.comparison_flag, 'THIRD_COUNT_REQUIRED');
    assert.strictEqual(surpDetailBeforeFinal.json.case.status, 'PENDING_APPROVAL');

    // Submit supervisor FINAL (3rd) count = 14
    const finalRes = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/final-count`, {
      method: 'POST',
      token: managerAuth.token,
      body: { counted_qty: 14, note: 'Verified shelf + cold room', idempotency_key: 'idem-surp-final-14' }
    });
    assert.strictEqual(finalRes.status, 201);

    const surpDetailAfterFinal = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}`, { token: managerAuth.token });
    const surpEntries = surpDetailAfterFinal.json.entries;
    assert.ok(surpEntries.some(e => e.count_type === 'FIRST' && e.counted_qty === 14));
    assert.ok(surpEntries.some(e => e.count_type === 'RECOUNT' && e.counted_qty === 99 && e.is_voided === true), 'Voided recount must remain in history');
    assert.ok(surpEntries.some(e => e.count_type === 'RECOUNT' && e.counted_qty === 12 && !e.is_voided));
    assert.ok(surpEntries.some(e => e.count_type === 'FINAL' && e.counted_qty === 14 && !e.is_voided));
  });

  test('TST-REC-05: Close decision validation, all 12 reasons, read-only locked closure & Admin-only reopen', async () => {
    // Missing variance_fixed -> 400
    const badNoFixed = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST',
      token: managerAuth.token,
      body: { reason_code: 'COUNTING_ERROR', final_accepted_qty: 20 }
    });
    assert.strictEqual(badNoFixed.status, 400);

    // Missing reason -> 400
    const badNoReason = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST',
      token: managerAuth.token,
      body: { variance_fixed: 'YES', final_accepted_qty: 20 }
    });
    assert.strictEqual(badNoReason.status, 400);

    // Fixed = NO without remarks -> 400
    const badNoRemarks = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/close`, {
      method: 'POST',
      token: managerAuth.token,
      body: { variance_fixed: 'NO', reason_code: 'ACTUAL_SURPLUS', final_accepted_qty: 14 }
    });
    assert.strictEqual(badNoRemarks.status, 400);

    // Reason = OTHER without remarks -> 400
    const badOtherNoRemarks = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/close`, {
      method: 'POST',
      token: managerAuth.token,
      body: { variance_fixed: 'YES', reason_code: 'OTHER', final_accepted_qty: 10 }
    });
    assert.strictEqual(badOtherNoRemarks.status, 400);

    // Close SKU-SHORT with Fixed YES
    const closeShort = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST',
      token: managerAuth.token,
      body: { variance_fixed: 'YES', reason_code: 'COUNTING_ERROR', final_accepted_qty: 20, remarks: 'Recount matched book stock' }
    });
    assert.strictEqual(closeShort.status, 200);
    assert.strictEqual(closeShort.json.case.status, 'CLOSED');
    assert.strictEqual(closeShort.json.case.variance_fixed, 'YES');
    assert.strictEqual(closeShort.json.case.final_accepted_qty, 20);
    assert.strictEqual(closeShort.json.case.book_qty_snapshot, 20);
    assert.strictEqual(closeShort.json.case.first_count_qty_snapshot, 15, 'First count remains preserved');

    // Closed case becomes read-only
    const closedCloseRetry = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST',
      token: adminAuth.token,
      body: { variance_fixed: 'NO', reason_code: 'ACTUAL_SHORTAGE', final_accepted_qty: 15, remarks: 'Try mutate' }
    });
    assert.strictEqual(closedCloseRetry.status, 400);

    // Manager CANNOT reopen closed case; only ADMIN can
    const mgrReopen = await apiRequest(`/api/reconciliation/cases/${caseShortId}/reopen`, {
      method: 'POST',
      token: managerAuth.token,
      body: { reason: 'Trying as manager' }
    });
    assert.strictEqual(mgrReopen.status, 403);

    // Admin cannot reopen without reason
    const adminNoReasonReopen = await apiRequest(`/api/reconciliation/cases/${caseShortId}/reopen`, {
      method: 'POST',
      token: adminAuth.token,
      body: { reason: '' }
    });
    assert.strictEqual(adminNoReasonReopen.status, 400);

    // Admin reopens then closes back with Fixed YES
    const adminReopen = await apiRequest(`/api/reconciliation/cases/${caseShortId}/reopen`, {
      method: 'POST',
      token: adminAuth.token,
      body: { reason: 'Verify supervisor signature note' }
    });
    assert.strictEqual(adminReopen.status, 200);
    assert.strictEqual(adminReopen.json.case.status, 'PENDING_APPROVAL');
    assert.strictEqual(adminReopen.json.case.variance_fixed, null);

    const reCloseShort = await apiRequest(`/api/reconciliation/cases/${caseShortId}/close`, {
      method: 'POST',
      token: adminAuth.token,
      body: { variance_fixed: 'YES', reason_code: 'COUNTING_ERROR', final_accepted_qty: 20, remarks: 'Re-approved after verification' }
    });
    assert.strictEqual(reCloseShort.status, 200);

    // Executive closes SKU-SURP with Fixed NO
    const closeSurp = await apiRequest(`/api/reconciliation/cases/${caseSurplusId}/close`, {
      method: 'POST',
      token: execAuth.token,
      body: { variance_fixed: 'NO', reason_code: 'UNRECORDED_RECEIPT', final_accepted_qty: 14, remarks: 'GRN #442 pending ERP entry' }
    });
    assert.strictEqual(closeSurp.status, 200);
    assert.strictEqual(closeSurp.json.case.variance_fixed, 'NO');
  });

  test('TST-REC-06: Executive export gating & Power BI Excel/CSV 22-column exact Yes/No/Pending output', async () => {
    // Executive blocked before Admin approves export for ses1Id
    const execDeniedCsv = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/export?format=csv`, {
      token: execAuth.token
    });
    assert.strictEqual(execDeniedCsv.status, 403);

    // Admin approves Executive export on ses1Id (but NOT on ses2Id!)
    const approveRes = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: adminAuth.token,
      body: { id: ses1Id, executive_report_approved: true }
    });
    assert.strictEqual(approveRes.status, 200);

    // Executive still denied on ses2Id
    const execDeniedSes2 = await apiRequest(`/api/sessions/${ses2Id}/reconciliation/export?format=csv`, {
      token: execAuth.token
    });
    assert.strictEqual(execDeniedSes2.status, 403);

    // Executive succeeds on ses1Id CSV + XLSX
    const csvRes = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/export?format=csv`, {
      token: execAuth.token
    });
    assert.strictEqual(csvRes.status, 200);
    const lines = csvRes.text.trim().split(/\r?\n/);
    assert.strictEqual(lines.length, 5, 'Header + 4 variance rows');
    assert.strictEqual(lines[0], POWERBI_RECON_HEADERS.join(','));

    const xlsxRes = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/export?format=xlsx`, {
      token: adminAuth.token
    });
    assert.strictEqual(xlsxRes.status, 200);
    const wb = XLSX.read(xlsxRes.buffer, { type: 'buffer' });
    assert.ok(wb.Sheets['Reconciliation Cases'], 'Missing Reconciliation Cases worksheet');
    assert.ok(wb.Sheets['All Session Items'], 'Missing All Session Items worksheet');
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Reconciliation Cases'], { defval: '' });
    assert.strictEqual(rows.length, 4);
    assert.deepStrictEqual(Object.keys(rows[0]), POWERBI_RECON_HEADERS);

    const rowMap = new Map(rows.map(r => [r.SKU, r]));
    assert.strictEqual(rowMap.get('SKU-SHORT-02')['Variance Fixed'], 'Yes');
    assert.strictEqual(rowMap.get('SKU-SHORT-02')['Final Accepted Qty'], 20);
    assert.strictEqual(rowMap.get('SKU-SURP-03')['Variance Fixed'], 'No');
    assert.strictEqual(rowMap.get('SKU-SURP-03')['Final Accepted Qty'], 14);
    assert.strictEqual(rowMap.get('SKU-UNC-04')['Variance Fixed'], 'Pending');
    assert.strictEqual(rowMap.get('SKU-UNLIST-05')['Variance Fixed'], 'Pending');
  });

  test('TST-REC-07: Completion check, Admin force complete & tamper-evident Audit Trail', async () => {
    // Cannot complete while 2 cases are still open
    const prematureComplete = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/complete`, {
      method: 'POST',
      token: managerAuth.token,
      body: {}
    });
    assert.strictEqual(prematureComplete.status, 400);

    // Manager cannot force complete (Admin only)
    const mgrForce = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/complete`, {
      method: 'POST',
      token: managerAuth.token,
      body: { force: true, reason: 'Manager attempt' }
    });
    assert.strictEqual(mgrForce.status, 403);

    // Admin cannot force complete without reason
    const adminNoReason = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/complete`, {
      method: 'POST',
      token: adminAuth.token,
      body: { force: true, reason: '' }
    });
    assert.strictEqual(adminNoReason.status, 400);

    // Admin force completes with written reason
    const forceRes = await apiRequest(`/api/sessions/${ses1Id}/reconciliation/complete`, {
      method: 'POST',
      token: adminAuth.token,
      body: { force: true, reason: 'Month-end cutoff approved by Finance Director' }
    });
    assert.strictEqual(forceRes.status, 200);
    assert.strictEqual(forceRes.json.session.reconciliation_status, 'COMPLETED');
    assert.strictEqual(forceRes.json.session.reconciliation_force_completed, true);

    // Normal completion succeeds on Session 2 once its single case is closed
    const s2Assign = await apiRequest(`/api/reconciliation/cases/${caseOtherSesId}/assign`, {
      method: 'POST', token: managerAuth.token, body: { assigned_to_user_id: counter2Auth.user.id }
    });
    assert.strictEqual(s2Assign.status, 200);
    const s2Rec = await apiRequest(`/api/reconciliation/cases/${caseOtherSesId}/recount`, {
      method: 'POST', token: counter2Auth.token, body: { counted_qty: 30, idempotency_key: 'idem-ses2-001' }
    });
    assert.strictEqual(s2Rec.status, 201);
    const s2Close = await apiRequest(`/api/reconciliation/cases/${caseOtherSesId}/close`, {
      method: 'POST', token: managerAuth.token, body: { variance_fixed: 'YES', reason_code: 'COUNTING_ERROR', final_accepted_qty: 30 }
    });
    assert.strictEqual(s2Close.status, 200);
    const s2Complete = await apiRequest(`/api/sessions/${ses2Id}/reconciliation/complete`, {
      method: 'POST', token: managerAuth.token, body: {}
    });
    assert.strictEqual(s2Complete.status, 200);
    assert.strictEqual(s2Complete.json.session.reconciliation_status, 'COMPLETED');
    assert.strictEqual(s2Complete.json.session.reconciliation_force_completed, false);

    // Audit trail verification
    const auditRes = await apiRequest('/api/audit', { token: adminAuth.token });
    assert.strictEqual(auditRes.status, 200);
    const actions = new Set((auditRes.json.audit_trails || []).map(a => a.action));
    for (const expectedAction of [
      'RECONCILIATION_STARTED',
      'CASES_GENERATED',
      'CASE_ASSIGNED',
      'CASE_ASSIGNED_OVERRIDE',
      'RECOUNT_SUBMITTED',
      'RECOUNT_VOIDED',
      'FINAL_COUNT_SUBMITTED',
      'CASE_CLOSED',
      'CASE_REOPENED',
      'RECONCILIATION_EXPORT_DOWNLOADED',
      'RECONCILIATION_FORCE_COMPLETED'
    ]) {
      assert.ok(actions.has(expectedAction), `Missing audit action: ${expectedAction}`);
    }
  });

  test('TST-REC-08: Pure domain rules, all 13 reason codes & synced UI contracts', async () => {
    assert.strictEqual(RECONCILIATION_REASONS.length, 13);
    assert.ok(RECONCILIATION_REASONS.some(r => r.code === 'SAMPLE' && r.label === 'Sample'), 'Expected SAMPLE reason option');
    const valSampleYes = validateCloseDecisionPayload({ variance_fixed: 'YES', reason_code: 'SAMPLE', final_accepted_qty: 10, remarks: '' }, { status: 'RECOUNTED', recount_qty: 10 });
    assert.strictEqual(valSampleYes.valid, true, 'SAMPLE reason should be accepted by validation');
    const compMatchBook = computeRecountComparison({ book_qty_snapshot: 50, first_count_qty_snapshot: 45, case_type: 'SHORTAGE' }, 50, 0);
    assert.strictEqual(compMatchBook.suggested_fixed, 'YES');
    assert.strictEqual(compMatchBook.suggested_reason, 'COUNTING_ERROR');

    const compMatchFirst = computeRecountComparison({ book_qty_snapshot: 50, first_count_qty_snapshot: 45, case_type: 'SHORTAGE' }, 45, 0);
    assert.strictEqual(compMatchFirst.comparison_flag, 'CONFIRMED_VARIANCE');
    assert.strictEqual(compMatchFirst.suggested_fixed, 'NO');
    assert.strictEqual(compMatchFirst.suggested_reason, 'ACTUAL_SHORTAGE');

    const compDiff = computeRecountComparison({ book_qty_snapshot: 50, first_count_qty_snapshot: 45, case_type: 'SHORTAGE' }, 47, 0);
    assert.strictEqual(compDiff.comparison_flag, 'THIRD_COUNT_REQUIRED');

    const valBad = validateCloseDecisionPayload({ variance_fixed: 'NO', reason_code: 'DAMAGE', final_accepted_qty: 10, remarks: '' }, { status: 'PENDING_APPROVAL' });
    assert.strictEqual(valBad.valid, false);

    const stripped = sanitizeReconciliationCaseForRole({
      id: 'c1', sku: 'S1', book_qty_snapshot: 100, first_count_qty_snapshot: 80, first_variance: -20
    }, { id: 'u-c1', role: 'COUNTER' });
    assert.strictEqual(stripped.book_qty_snapshot, undefined);
    assert.strictEqual(stripped.first_count_qty_snapshot, undefined);
    assert.strictEqual(stripped.first_variance, undefined);

    // Double-start protection & large-session batch freeze speed check (500 items)
    const largeSesId = 'ses-recon-large-500';
    const largeItems = Array.from({ length: 500 }, (_, idx) => ({
      id: `itm-large-${idx}`,
      sku: `SKU-L-${idx}`,
      item_name: `Batch Item ${idx}`,
      barcode: `BC-L-${idx}`,
      batch_no: 'BL',
      zone_location: idx % 2 === 0 ? 'ZONE-X' : 'ZONE-Y',
      system_qty: 10,
      total_counted_qty: idx % 10 === 0 ? 8 : 10,
      is_verified: true,
      uom: 'PCS'
    }));
    const createLarge = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: { session: { id: largeSesId, session_code: 'SC-LARGE-500', title: 'Large Batch Test', count_type: 'BLIND_COUNT', status: 'ACTIVE' }, items: largeItems }
    });
    assert.strictEqual(createLarge.status, 201);
    const t0 = Date.now();
    const startLarge = await apiRequest(`/api/sessions/${largeSesId}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    const elapsedMs = Date.now() - t0;
    assert.strictEqual(startLarge.status, 200, `500-item start failed: ${startLarge.text}`);
    assert.strictEqual(startLarge.json.created_cases_count, 50);
    assert.ok(elapsedMs < 5000, `Expected 500-item batch freeze under 5000ms, took ${elapsedMs}ms`);

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const marker of [
      'id="view-recount-tasks"',
      'id="reconWorklistTable"',
      'id="blindRecountModalBackdrop"',
      'id="assignRecountModalBackdrop"',
      'id="reconDecisionModalBackdrop"',
      'id="forceCompleteReconModalBackdrop"',
      'LINA_PENDING_RECOUNT_QUEUE',
      'downloadReconciliationPowerBi',
      'COUNTING_ERROR',
      'FOUND_OTHER_LOCATION',
      'BATCH_MIXUP',
      'LOCATION_MIXUP',
      'SYSTEM_POSTING_ERROR',
      'UNRECORDED_ISSUE',
      'UNRECORDED_RECEIPT',
      'SAMPLE'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing expected marker: ${marker}`);
    }
  });

  test('TST-REC-09: Session staff assignment (multi-staff, Assign All, counter isolation & Executive ongoing reassignment)', async () => {
    const sesMultiId = 'ses-staff-multi';
    const sesC1OnlyId = 'ses-staff-c1-only';
    const sesAllId = 'ses-staff-all';

    // 1. Create session assigned to MULTIPLE counters (counter1 + counter2)
    const createMulti = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session: {
          id: sesMultiId,
          session_code: 'SC-STAFF-MULTI',
          title: 'Multi-Counter Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: false,
          assigned_user_ids: [counter1Auth.user.id, counter2Auth.user.id]
        },
        items: [{
          id: 'itm-staff-multi',
          sku: 'STF-M1',
          item_name: 'Multi Staff Item',
          barcode: 'BC-STF-M1',
          zone_location: 'ZONE-A',
          system_qty: 20,
          total_counted_qty: 0
        }]
      }
    });
    assert.strictEqual(createMulti.status, 201);

    // 2. Create second session assigned ONLY to counter1 (tests counter1 assigned to >1 session & counter2 blocked)
    const createC1Only = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: sesC1OnlyId,
          session_code: 'SC-STAFF-C1',
          title: 'Counter1 Exclusive Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: false,
          assigned_user_ids: [counter1Auth.user.id]
        },
        items: [{
          id: 'itm-staff-c1',
          sku: 'STF-C1',
          item_name: 'Counter1 Exclusive Item',
          barcode: 'BC-STF-C1',
          zone_location: 'ZONE-B',
          system_qty: 15,
          total_counted_qty: 0
        }]
      }
    });
    assert.strictEqual(createC1Only.status, 201);

    // 3. Create session with Assign All option (assigned_all: true)
    const createAll = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session: {
          id: sesAllId,
          session_code: 'SC-STAFF-ALL',
          title: 'Assign All Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: true,
          assigned_user_ids: []
        },
        items: [{
          id: 'itm-staff-all',
          sku: 'STF-ALL',
          item_name: 'All Staff Item',
          barcode: 'BC-STF-ALL',
          zone_location: 'ZONE-C',
          system_qty: 10,
          total_counted_qty: 0
        }]
      }
    });
    assert.strictEqual(createAll.status, 201);

    // Validation: assigned_all: false with empty array is rejected (400)
    const badCreate = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session: {
          id: 'ses-staff-invalid',
          session_code: 'SC-STAFF-BAD',
          title: 'No Staff Selected',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: false,
          assigned_user_ids: []
        },
        items: []
      }
    });
    assert.strictEqual(badCreate.status, 400);

    // Visibility check in GET /api/stock/db:
    // counter1 sees ALL three sessions (>1 session allowed for one counter)
    const dbC1 = await apiRequest('/api/stock/db', { token: counter1Auth.token });
    assert.strictEqual(dbC1.status, 200);
    const c1SesIds = new Set((dbC1.json.sessions || []).map(s => s.id));
    assert.ok(c1SesIds.has(sesMultiId), 'Counter 1 should see multi-counter session');
    assert.ok(c1SesIds.has(sesC1OnlyId), 'Counter 1 should also see second assigned session');
    assert.ok(c1SesIds.has(sesAllId), 'Counter 1 should see Assign All session');

    // counter2 sees multi-counter + Assign All, NEVER counter1-only session or its items
    const dbC2 = await apiRequest('/api/stock/db', { token: counter2Auth.token });
    assert.strictEqual(dbC2.status, 200);
    const c2SesIds = new Set((dbC2.json.sessions || []).map(s => s.id));
    const c2ItemIds = new Set((dbC2.json.items || []).map(i => i.id));
    assert.ok(c2SesIds.has(sesMultiId), 'Counter 2 should see multi-counter session');
    assert.ok(c2SesIds.has(sesAllId), 'Counter 2 should see Assign All session');
    assert.ok(!c2SesIds.has(sesC1OnlyId), 'Counter 2 must NOT see unassigned session');
    assert.ok(!c2ItemIds.has('itm-staff-c1'), 'Counter 2 must NOT receive items from unassigned session');

    // Executive, Manager, and Admin ALWAYS see all sessions regardless of staff assignment
    for (const privAuth of [execAuth, managerAuth, adminAuth]) {
      const dbPriv = await apiRequest('/api/stock/db', { token: privAuth.token });
      assert.strictEqual(dbPriv.status, 200);
      const privSesIds = new Set((dbPriv.json.sessions || []).map(s => s.id));
      assert.ok(privSesIds.has(sesMultiId) && privSesIds.has(sesC1OnlyId) && privSesIds.has(sesAllId),
        `${privAuth.user.role} must see all sessions regardless of staff assignment`);
    }

    // Server-side guard: Unassigned counter2 gets 403 on holds, count submit, and item edit
    const c2HoldDenied = await apiRequest('/api/stock/holds', {
      method: 'POST',
      token: counter2Auth.token,
      body: { action: 'ACQUIRE', itemId: 'itm-staff-c1', session_id: sesC1OnlyId, sku: 'STF-C1' }
    });
    assert.strictEqual(c2HoldDenied.status, 403);

    const c2CountDenied = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter2Auth.token,
      body: { sku: 'STF-C1', counted_qty: 12, location: 'ZONE-B', session_id: sesC1OnlyId }
    });
    assert.strictEqual(c2CountDenied.status, 403);

    const c2EditDenied = await apiRequest('/api/stock/item', {
      method: 'PATCH',
      token: counter2Auth.token,
      body: { id: 'itm-staff-c1', batch_no: 'B99' }
    });
    assert.strictEqual(c2EditDenied.status, 403);

    // Assigned counter1 CAN count across BOTH assigned sessions
    const c1CountMulti = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { sku: 'STF-M1', counted_qty: 20, location: 'ZONE-A', session_id: sesMultiId }
    });
    assert.strictEqual(c1CountMulti.status, 200);

    const c1CountSingle = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { sku: 'STF-C1', counted_qty: 14, location: 'ZONE-B', session_id: sesC1OnlyId }
    });
    assert.strictEqual(c1CountSingle.status, 200);

    // Executive reassigns ongoing session from their end -> switch sesC1OnlyId to counter2 only
    const badExecPatch = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: execAuth.token,
      body: { id: sesC1OnlyId, assigned_all: false, assigned_user_ids: [] }
    });
    assert.strictEqual(badExecPatch.status, 400);

    const execReassign = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: execAuth.token,
      body: { id: sesC1OnlyId, assigned_all: false, assigned_user_ids: [counter2Auth.user.id] }
    });
    assert.strictEqual(execReassign.status, 200);
    assert.strictEqual(execReassign.json.updated.assigned_all, false);
    assert.deepStrictEqual(execReassign.json.updated.assigned_user_ids, [counter2Auth.user.id]);

    // After reassignment: counter2 now sees and counts it; counter1 no longer sees it and gets 403
    const dbC2After = await apiRequest('/api/stock/db', { token: counter2Auth.token });
    assert.ok((dbC2After.json.sessions || []).some(s => s.id === sesC1OnlyId), 'Counter 2 should see reassigned session');
    const c2CountNow = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter2Auth.token,
      body: { sku: 'STF-C1', counted_qty: 15, location: 'ZONE-B', session_id: sesC1OnlyId }
    });
    assert.strictEqual(c2CountNow.status, 200);

    const dbC1After = await apiRequest('/api/stock/db', { token: counter1Auth.token });
    assert.ok(!(dbC1After.json.sessions || []).some(s => s.id === sesC1OnlyId), 'Counter 1 should no longer see session after reassignment');
    const c1CountNowDenied = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { sku: 'STF-C1', counted_qty: 16, location: 'ZONE-B', session_id: sesC1OnlyId }
    });
    assert.strictEqual(c1CountNowDenied.status, 403);

    // Executive restores Assign All on ongoing session
    const execAssignAll = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: execAuth.token,
      body: { id: sesC1OnlyId, assigned_all: true, assigned_user_ids: [] }
    });
    assert.strictEqual(execAssignAll.status, 200);
    const dbC1Restored = await apiRequest('/api/stock/db', { token: counter1Auth.token });
    assert.ok((dbC1Restored.json.sessions || []).some(s => s.id === sesC1OnlyId), 'Counter 1 should see session again after Assign All');

    // Audit action logged
    const auditRes = await apiRequest('/api/audit', { token: adminAuth.token });
    assert.strictEqual(auditRes.status, 200);
    const actions = new Set((auditRes.json.audit_trails || []).map(a => a.action));
    assert.ok(actions.has('SESSION_STAFF_ASSIGNED'), 'Expected SESSION_STAFF_ASSIGNED audit entry');

    // Counter username / display name preserves exact casing on creation & retrieval
    const caseUserRes = await apiRequest('/api/auth/users', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        username: 'Counter_Kasun1',
        full_name: 'Kasun Perera',
        role: 'COUNTER',
        password: 'K@sunPerm94!x'
      }
    });
    assert.ok(caseUserRes.status === 200 || caseUserRes.status === 201, `Expected 200/201 creating mixed-case counter, got ${caseUserRes.text}`);
    assert.strictEqual(caseUserRes.json.user.username, 'Counter_Kasun1');
    const caseLogin = await loginAs('counter_kasun1', 'K@sunPerm94!x');
    assert.strictEqual(caseLogin.user.username, 'Counter_Kasun1');
    assert.strictEqual(caseLogin.user.full_name, 'Kasun Perera');

    // Synced UI markers check in public/index.html
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const marker of [
      'id="uploadSessionAssignAll"',
      'id="newSessionAssignAll"',
      'id="assignSessionStaffModalBackdrop"',
      'id="bannerAssignStaffBtn"',
      'id="bannerMoreMenuBtn"',
      'id="reconLiveRecounterStrip"',
      'id="dashReconRecounterStrip"',
      'openAssignSessionStaffModal',
      'submitAssignSessionStaffForm',
      'findSameCounterConflicts',
      'autoFitSelectWidth',
      'toggleSessionRowActionMenu',
      'toggleBannerMoreMenu',
      'badge-preserve-case',
      'counter-name-exact'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing expected marker: ${marker}`);
    }
  });

  test('TST-REC-10: Per-session recount qty visibility toggle & multi-session grouping support', async () => {
    const sesVisA = 'ses-recvis-a';
    const sesVisB = 'ses-recvis-b';
    const sesVisStrict = 'ses-recvis-strict';

    const mkSesA = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: sesVisA,
          session_code: 'SC-VIS-A',
          title: 'Visibility Session A',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: true
        },
        items: [{
          id: 'itm-vis-a',
          sku: 'SKU-VIS-A',
          item_name: 'Visibility Alpha Tablet',
          barcode: 'BC-VIS-A',
          batch_no: 'BVA1',
          zone_location: 'ZONE-V1',
          system_qty: 40,
          total_counted_qty: 0,
          uom: 'BOX'
        }]
      }
    });
    assert.strictEqual(mkSesA.status, 201, mkSesA.text);

    const mkSesB = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: sesVisB,
          session_code: 'SC-VIS-B',
          title: 'Visibility Session B',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: true
        },
        items: [{
          id: 'itm-vis-b',
          sku: 'SKU-VIS-B',
          item_name: 'Visibility Beta Vial',
          barcode: 'BC-VIS-B',
          batch_no: 'BVB1',
          zone_location: 'ZONE-V2',
          system_qty: 25,
          total_counted_qty: 0,
          uom: 'VIAL'
        }]
      }
    });
    assert.strictEqual(mkSesB.status, 201, mkSesB.text);

    const mkSesStrict = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: sesVisStrict,
          session_code: 'SC-VIS-STRICT',
          title: 'Pre-Recon Strict Blind Session',
          count_type: 'BLIND_ALL',
          status: 'ACTIVE',
          assigned_all: true
        },
        items: []
      }
    });
    assert.strictEqual(mkSesStrict.status, 201, mkSesStrict.text);

    // Log 1st counts by counter1 on both sessions to produce variance cases
    const cntA = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { session_id: sesVisA, item_id: 'itm-vis-a', sku: 'SKU-VIS-A', counted_qty: 35, mode: 'REPLACE' }
    });
    assert.strictEqual(cntA.status, 200, cntA.text);
    const cntB = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { session_id: sesVisB, item_id: 'itm-vis-b', sku: 'SKU-VIS-B', counted_qty: 20, mode: 'REPLACE' }
    });
    assert.strictEqual(cntB.status, 200, cntB.text);

    // Start reconciliation on both sessions
    const startA = await apiRequest(`/api/sessions/${sesVisA}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(startA.status, 200, startA.text);
    const caseVisA = (startA.json.cases || []).find(c => c.sku === 'SKU-VIS-A');
    assert.ok(caseVisA, 'Expected variance case on Session A');

    const startB = await apiRequest(`/api/sessions/${sesVisB}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(startB.status, 200, startB.text);
    const caseVisB = (startB.json.cases || []).find(c => c.sku === 'SKU-VIS-B');
    assert.ok(caseVisB, 'Expected variance case on Session B');

    // Assign both cases to counter2 (two different sessions for same counter)
    for (const cid of [caseVisA.id, caseVisB.id]) {
      const asg = await apiRequest(`/api/reconciliation/cases/${cid}/assign`, {
        method: 'POST',
        token: execAuth.token,
        body: { assigned_to_user_id: counter2Auth.user.id }
      });
      assert.strictEqual(asg.status, 200, asg.text);
    }

    // Default must remain Strict Blind (recount_show_qtys = false) for both sessions
    const myTasksDefault = await apiRequest('/api/reconciliation/my-tasks', { token: counter2Auth.token });
    assert.strictEqual(myTasksDefault.status, 200);
    const defA = (myTasksDefault.json.tasks || []).find(t => t.id === caseVisA.id);
    const defB = (myTasksDefault.json.tasks || []).find(t => t.id === caseVisB.id);
    assert.ok(defA && defB, 'Counter2 should receive assigned tasks from both sessions');
    assert.strictEqual(defA.recount_show_qtys, false);
    assert.strictEqual(defA.book_qty_snapshot, undefined);
    assert.strictEqual(defA.first_count_qty_snapshot, undefined);
    assert.strictEqual(defB.recount_show_qtys, false);
    assert.strictEqual(defB.book_qty_snapshot, undefined);
    assert.strictEqual(defB.first_count_qty_snapshot, undefined);

    // Security guards:
    // 1. Counter cannot toggle recount_show_qtys
    const counterToggleDenied = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: counter2Auth.token,
      body: { id: sesVisA, recount_show_qtys: true }
    });
    assert.strictEqual(counterToggleDenied.status, 403);

    // 2. Executive cannot reveal quantities on BLIND_ALL before reconciliation/freeze
    const execStrictDenied = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: execAuth.token,
      body: { id: sesVisStrict, recount_show_qtys: true }
    });
    assert.strictEqual(execStrictDenied.status, 403);

    // Executive enables System & 1st Qty visibility ONLY for Session A (Session B stays Blind)
    const execEnableA = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: execAuth.token,
      body: { id: sesVisA, recount_show_qtys: true }
    });
    assert.strictEqual(execEnableA.status, 200, execEnableA.text);
    assert.strictEqual(execEnableA.json.updated.recount_show_qtys, true);

    // Verify GET /api/reconciliation/my-tasks reveals System & 1st Qty ONLY on Session A
    const myTasksSplit = await apiRequest('/api/reconciliation/my-tasks', { token: counter2Auth.token });
    assert.strictEqual(myTasksSplit.status, 200);
    const taskAOn = (myTasksSplit.json.tasks || []).find(t => t.id === caseVisA.id);
    const taskBOff = (myTasksSplit.json.tasks || []).find(t => t.id === caseVisB.id);
    assert.strictEqual(taskAOn.session_code, 'SC-VIS-A');
    assert.strictEqual(taskAOn.session_title, 'Visibility Session A');
    assert.strictEqual(taskAOn.recount_show_qtys, true);
    assert.strictEqual(taskAOn.book_qty_snapshot, 40);
    assert.strictEqual(taskAOn.first_count_qty_snapshot, 35);
    assert.strictEqual(taskAOn.first_variance, undefined, 'Variance must remain hidden from counter');
    assert.strictEqual(taskAOn.first_counter_name, undefined, 'First counter identity must remain hidden from counter');
    assert.strictEqual(taskAOn.suggested_reason, undefined, 'System suggestion must remain hidden from counter');

    assert.strictEqual(taskBOff.recount_show_qtys, false);
    assert.strictEqual(taskBOff.book_qty_snapshot, undefined, 'Session B must remain strictly blind');
    assert.strictEqual(taskBOff.first_count_qty_snapshot, undefined);

    // Verify GET /api/stock/db carries per-session recount_show_qtys on my_recount_tasks
    const dbC2Vis = await apiRequest('/api/stock/db', { token: counter2Auth.token });
    assert.strictEqual(dbC2Vis.status, 200);
    const dbTaskA = (dbC2Vis.json.my_recount_tasks || []).find(t => t.id === caseVisA.id);
    const dbTaskB = (dbC2Vis.json.my_recount_tasks || []).find(t => t.id === caseVisB.id);
    assert.strictEqual(dbTaskA.recount_show_qtys, true);
    assert.strictEqual(dbTaskA.book_qty_snapshot, 40);
    assert.strictEqual(dbTaskA.first_count_qty_snapshot, 35);
    assert.strictEqual(dbTaskB.recount_show_qtys, false);
    assert.strictEqual(dbTaskB.book_qty_snapshot, undefined);
    assert.strictEqual(dbTaskB.first_count_qty_snapshot, undefined);

    // Verify GET /api/reconciliation/cases/:id respects per-session toggle for counter
    const detailA = await apiRequest(`/api/reconciliation/cases/${caseVisA.id}`, { token: counter2Auth.token });
    assert.strictEqual(detailA.status, 200);
    assert.strictEqual(detailA.json.case.book_qty_snapshot, 40);
    assert.strictEqual(detailA.json.case.first_count_qty_snapshot, 35);
    assert.strictEqual(detailA.json.case.first_variance, undefined);

    const detailB = await apiRequest(`/api/reconciliation/cases/${caseVisB.id}`, { token: counter2Auth.token });
    assert.strictEqual(detailB.status, 200);
    assert.strictEqual(detailB.json.case.book_qty_snapshot, undefined);
    assert.strictEqual(detailB.json.case.first_count_qty_snapshot, undefined);

    // Admin disables visibility back to Blind on Session A -> quantities immediately hidden again
    const adminDisableA = await apiRequest('/api/stock/session', {
      method: 'PATCH',
      token: adminAuth.token,
      body: { id: sesVisA, recount_show_qtys: false }
    });
    assert.strictEqual(adminDisableA.status, 200);
    assert.strictEqual(adminDisableA.json.updated.recount_show_qtys, false);

    const myTasksAfterOff = await apiRequest('/api/reconciliation/my-tasks', { token: counter2Auth.token });
    const taskAOff = (myTasksAfterOff.json.tasks || []).find(t => t.id === caseVisA.id);
    assert.strictEqual(taskAOff.recount_show_qtys, false);
    assert.strictEqual(taskAOff.book_qty_snapshot, undefined);
    assert.strictEqual(taskAOff.first_count_qty_snapshot, undefined);

    // Verify RECOUNT_VISIBILITY_UPDATED audit entry logged
    const auditVisRes = await apiRequest('/api/audit', { token: adminAuth.token });
    assert.strictEqual(auditVisRes.status, 200);
    const visActions = new Set((auditVisRes.json.audit_trails || []).map(a => a.action));
    assert.ok(visActions.has('RECOUNT_VISIBILITY_UPDATED'), 'Expected RECOUNT_VISIBILITY_UPDATED audit log');

    // Verify synced UI markers for session-grouped recount & toggle exist in public/index.html
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const marker of [
      'id="reconQtyVisControlWrap"',
      'id="reconShowQtysToggle"',
      'id="reconShowQtysStatusPill"',
      'id="myRecountSessionNavBar"',
      'id="blindRecountRefQtyBox"',
      'openRecountTaskSession',
      'closeRecountTaskSession',
      'toggleSessionRecountQtyVisibility'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing recount visibility marker: ${marker}`);
    }
  });

  test('TST-REC-11: Multi-person recount allocation per item, blind peer isolation & fast batch assignment', async () => {
    // Create a 3rd counter so we test 2 co-assigned counters + 1 unassigned counter
    const c3Create = await apiRequest('/api/auth/users', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        action: 'CREATE',
        username: 'cnt_three',
        full_name: 'Third Counter Test',
        role: 'COUNTER',
        password: 'CntThreePass#2026'
      }
    });
    assert.ok(c3Create.status === 200 || c3Create.status === 201, `Create counter3 failed: ${c3Create.text}`);
    const counter3Auth = await loginAs('cnt_three', 'CntThreePass#2026');

    const sesMultiRecId = 'ses-multi-recounter';
    const items = [];
    for (let i = 1; i <= 25; i++) {
      const code = String(i).padStart(2, '0');
      items.push({
        id: `itm-mr-${code}`,
        sku: `SKU-MR-${code}`,
        item_name: `Multi Recount Item ${code}`,
        barcode: `BC-MR-${code}`,
        batch_no: `BMR${code}`,
        zone_location: i <= 15 ? 'ZONE-M1' : 'ZONE-M2',
        system_qty: 20,
        total_counted_qty: 0,
        uom: 'PCS'
      });
    }

    const mkSes = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        session: {
          id: sesMultiRecId,
          session_code: 'SC-MULTI-REC',
          title: 'Multi-Recounter Batch Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: true
        },
        items
      }
    });
    assert.strictEqual(mkSes.status, 201, mkSes.text);

    // Log 1st count by counter1 on first item (so item 01 has counter1 as 1st counter)
    const cnt1 = await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { session_id: sesMultiRecId, item_id: 'itm-mr-01', sku: 'SKU-MR-01', counted_qty: 16, mode: 'REPLACE' }
    });
    assert.strictEqual(cnt1.status, 200, cnt1.text);

    // Start reconciliation (25 variance cases: 1 shortage + 24 uncounted)
    const startRes = await apiRequest(`/api/sessions/${sesMultiRecId}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(startRes.status, 200, startRes.text);
    assert.strictEqual(startRes.json.cases.length, 25);
    const case01 = startRes.json.cases.find(c => c.sku === 'SKU-MR-01');
    assert.ok(case01);

    // 1. Segregation warning must trigger even when assigning multiple people if ONE of them was 1st counter
    const conflictMultiExec = await apiRequest(`/api/reconciliation/cases/${case01.id}/assign`, {
      method: 'POST',
      token: execAuth.token,
      body: { assigned_to_user_ids: [counter2Auth.user.id, counter1Auth.user.id] }
    });
    assert.strictEqual(conflictMultiExec.status, 403);

    // 2. Single-case multi-person assignment (Counter 2 + Counter 3) succeeds cleanly
    const assignDual = await apiRequest(`/api/reconciliation/cases/${case01.id}/assign`, {
      method: 'POST',
      token: execAuth.token,
      body: { assigned_to_user_ids: [counter2Auth.user.id, counter3Auth.user.id] }
    });
    assert.strictEqual(assignDual.status, 200, assignDual.text);
    assert.deepStrictEqual(assignDual.json.case.assigned_to_user_ids, [counter2Auth.user.id, counter3Auth.user.id]);
    assert.ok(assignDual.json.case.assigned_to_name.includes('Second Counter Test'));
    assert.ok(assignDual.json.case.assigned_to_name.includes('Third Counter Test'));

    // 3. Fast batch bulk-assign across 24 remaining cases for BOTH counters in 1 batched call
    const otherCaseIds = startRes.json.cases.filter(c => c.id !== case01.id).map(c => c.id);
    const t0 = Date.now();
    const bulkDual = await apiRequest('/api/reconciliation/cases/bulk-assign', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session_id: sesMultiRecId,
        case_ids: otherCaseIds,
        assigned_to_user_ids: [counter2Auth.user.id, counter3Auth.user.id]
      }
    });
    const elapsedMs = Date.now() - t0;
    assert.strictEqual(bulkDual.status, 200, bulkDual.text);
    assert.strictEqual(bulkDual.json.assigned_count, 24);
    assert.ok(elapsedMs < 3000, `Expected fast batch assign (<3000ms), took ${elapsedMs}ms`);

    // 4. Both Counter 2 AND Counter 3 see case01 in my-tasks and /api/stock/db; Counter 1 does NOT (403)
    const [tasksC2Before, tasksC3Before, dbC3Before] = await Promise.all([
      apiRequest('/api/reconciliation/my-tasks', { token: counter2Auth.token }),
      apiRequest('/api/reconciliation/my-tasks', { token: counter3Auth.token }),
      apiRequest('/api/stock/db', { token: counter3Auth.token })
    ]);
    assert.ok(tasksC2Before.json.tasks.some(t => t.id === case01.id), 'Counter 2 should receive shared case01');
    assert.ok(tasksC3Before.json.tasks.some(t => t.id === case01.id), 'Counter 3 should receive shared case01');
    assert.ok((dbC3Before.json.my_recount_tasks || []).some(t => t.id === case01.id), 'Counter 3 stock/db should include shared case01');

    const c1Denied = await apiRequest(`/api/reconciliation/cases/${case01.id}/recount`, {
      method: 'POST',
      token: counter1Auth.token,
      body: { counted_qty: 20, idempotency_key: 'idem-mr-unassigned-c1' }
    });
    assert.strictEqual(c1Denied.status, 403);

    // 5. Counter 2 submits recount (18) -> Counter 2 sees own recount, while Counter 3 MUST NOT see Counter 2's recount and CAN submit their own (19)!
    const recC2 = await apiRequest(`/api/reconciliation/cases/${case01.id}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 18, note: 'C2 physical shelf check', idempotency_key: 'idem-mr-c2-001' }
    });
    assert.strictEqual(recC2.status, 201, recC2.text);

    // Same counter cannot duplicate without void
    const recC2Dup = await apiRequest(`/api/reconciliation/cases/${case01.id}/recount`, {
      method: 'POST',
      token: counter2Auth.token,
      body: { counted_qty: 19, idempotency_key: 'idem-mr-c2-002' }
    });
    assert.strictEqual(recC2Dup.status, 409);

    // Blind peer isolation: Counter 3 does NOT see Counter 2's recount_qty on my-tasks or stock/db
    const [tasksC2After, tasksC3StillPending, dbC3StillPending] = await Promise.all([
      apiRequest('/api/reconciliation/my-tasks', { token: counter2Auth.token }),
      apiRequest('/api/reconciliation/my-tasks', { token: counter3Auth.token }),
      apiRequest('/api/stock/db', { token: counter3Auth.token })
    ]);
    const t2View = tasksC2After.json.tasks.find(t => t.id === case01.id);
    const t3View = tasksC3StillPending.json.tasks.find(t => t.id === case01.id);
    const t3DbView = (dbC3StillPending.json.my_recount_tasks || []).find(t => t.id === case01.id);
    assert.strictEqual(t2View.my_recount_qty, 18);
    assert.strictEqual(t3View.my_recount_qty, null, 'Counter 3 must not see Counter 2 recount qty');
    assert.strictEqual(t3View.recount_qty, null, 'Counter 3 must see pending recount_qty before submitting');
    assert.strictEqual(t3DbView.recount_qty, null);

    // Counter 3 submits independent recount (20) on same case01!
    const recC3 = await apiRequest(`/api/reconciliation/cases/${case01.id}/recount`, {
      method: 'POST',
      token: counter3Auth.token,
      body: { counted_qty: 20, note: 'C3 found 2nd carton', idempotency_key: 'idem-mr-c3-001' }
    });
    assert.strictEqual(recC3.status, 201, recC3.text);

    // Manager inspects case01 -> BOTH append-only RECOUNT entries preserved with both recounter names
    const mgrView = await apiRequest(`/api/reconciliation/cases/${case01.id}`, { token: managerAuth.token });
    assert.strictEqual(mgrView.status, 200);
    const activeRecs = mgrView.json.entries.filter(e => e.count_type === 'RECOUNT' && !e.is_voided);
    assert.strictEqual(activeRecs.length, 2, 'Expected both co-recounters independent RECOUNT entries');
    assert.ok(activeRecs.some(e => e.counted_by_user_id === counter2Auth.user.id && e.counted_qty === 18));
    assert.ok(activeRecs.some(e => e.counted_by_user_id === counter3Auth.user.id && e.counted_qty === 20));
    assert.ok(mgrView.json.case.recounted_by_name.includes('Second Counter Test'));
    assert.ok(mgrView.json.case.recounted_by_name.includes('Third Counter Test'));

    // Verify synced UI markers for multi-assignee picker exist in public/index.html
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const marker of [
      'id="assignTargetUsersList"',
      'id="assignUserSearchInput"',
      'id="assignSelectedUsersBadge"',
      'toggleAssignRecountUser',
      'selectAllCountersInAssignModal'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing multi-assignee marker: ${marker}`);
    }
  });

  test('TST-REC-12: Bulk ADD assign mode, Session PDF report & Recount-aware Excel export', async () => {
    const vm = require('node:vm');

    // 1. Verify bulk-assign with assign_mode = 'ADD' keeps existing assignee and adds another counter
    const sesAddId = 'ses-add-mode-01';
    const mkAdd = await apiRequest('/api/stock/session', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session: {
          id: sesAddId,
          session_code: 'SC-ADD-01',
          title: 'Additional Assign Session',
          count_type: 'BLIND_COUNT',
          status: 'ACTIVE',
          assigned_all: true
        },
        items: [{
          id: 'itm-add-01',
          sku: 'SKU-ADD-01',
          item_name: 'Add Mode Vial',
          barcode: 'BC-ADD-01',
          batch_no: 'BADD1',
          zone_location: 'ZONE-ADD',
          system_qty: 30,
          total_counted_qty: 0,
          uom: 'VIAL'
        }]
      }
    });
    assert.strictEqual(mkAdd.status, 201, mkAdd.text);

    await apiRequest('/api/stock/count', {
      method: 'POST',
      token: counter1Auth.token,
      body: { session_id: sesAddId, item_id: 'itm-add-01', sku: 'SKU-ADD-01', counted_qty: 28, location: 'ZONE-ADD', mode: 'REPLACE' }
    });
    const startAdd = await apiRequest(`/api/sessions/${sesAddId}/reconciliation/start`, {
      method: 'POST',
      token: adminAuth.token,
      body: {}
    });
    assert.strictEqual(startAdd.status, 200);
    const caseAddId = startAdd.json.cases[0].id;

    // Assign Counter 2 first
    const initAssign = await apiRequest(`/api/reconciliation/cases/${caseAddId}/assign`, {
      method: 'POST',
      token: execAuth.token,
      body: { assigned_to_user_ids: [counter2Auth.user.id] }
    });
    assert.strictEqual(initAssign.status, 200);
    assert.deepStrictEqual(initAssign.json.case.assigned_to_user_ids, [counter2Auth.user.id]);

    // Create self-contained dedicated extra counter so TST-REC-12 runs standalone or in suite
    const addUserCreate = await apiRequest('/api/auth/users', {
      method: 'POST',
      token: adminAuth.token,
      body: {
        action: 'CREATE',
        username: 'cnt_addtest',
        full_name: 'Third Counter Test',
        role: 'COUNTER',
        password: 'CntAddPass#2026'
      }
    });
    assert.ok(addUserCreate.status === 200 || addUserCreate.status === 201, addUserCreate.text);
    const c3Auth = await loginAs('cnt_addtest', 'CntAddPass#2026');
    const c3User = c3Auth.user;

    // Now bulk-assign with assign_mode = 'ADD' adding Counter 3 -> BOTH Counter 2 and Counter 3 must remain assigned!
    const addBulkRes = await apiRequest('/api/reconciliation/cases/bulk-assign', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session_id: sesAddId,
        zone: 'ZONE-ADD',
        assign_mode: 'ADD',
        assigned_to_user_ids: [c3User.id]
      }
    });
    assert.strictEqual(addBulkRes.status, 200, `${addBulkRes.text} | case0=${JSON.stringify(startAdd.json.cases[0])}`);
    assert.deepStrictEqual(addBulkRes.json.cases[0].assigned_to_user_ids, [counter2Auth.user.id, c3User.id]);
    assert.ok(addBulkRes.json.cases[0].assigned_to_name.includes('Second Counter Test'));
    assert.ok(addBulkRes.json.cases[0].assigned_to_name.includes('Third Counter Test'));

    // Replace mode overwrites cleanly to only Counter 3
    const repBulkRes = await apiRequest('/api/reconciliation/cases/bulk-assign', {
      method: 'POST',
      token: execAuth.token,
      body: {
        session_id: sesAddId,
        zone: 'ZONE-ADD',
        assign_mode: 'REPLACE',
        assigned_to_user_ids: [c3User.id]
      }
    });
    assert.strictEqual(repBulkRes.status, 200);
    assert.deepStrictEqual(repBulkRes.json.cases[0].assigned_to_user_ids, [c3User.id]);

    // 2. Evaluate Session PDF & Recount-Aware 6-Sheet Excel builder directly from public/index.html
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const expStart = html.indexOf('async function saveFileCrossPlatform');
    const expEnd = html.indexOf('function openPowerBiExportModal');
    assert.ok(expStart > 0 && expEnd > expStart, 'Export block must exist in public/index.html');

    const savedFiles = [];
    const mockDb = {
      users: [
        { id: 'u1', username: 'Chinthaka', full_name: 'Chinthaka Admin', role: 'ADMIN' },
        { id: 'u2', username: 'Ayeshika', full_name: 'Ayeshika Exec', role: 'EXECUTIVE' },
        { id: 'u3', username: 'Navod', full_name: 'Navod Sanjana', role: 'COUNTER' },
        { id: 'u4', username: 'Kasun_Rec', full_name: 'Kasun Perera', role: 'COUNTER' }
      ],
      sessions: [
        {
          id: 'ses-pdf-rec',
          session_code: 'SES-PDF-RECON',
          title: 'PDF & Excel With Recount Session',
          status: 'CLOSED',
          count_type: 'BLIND_COUNT',
          executive_report_approved: true,
          first_count_frozen: true,
          reconciliation_status: 'COMPLETED',
          reconciliation_started_at: '2026-12-17T08:00:00.000Z',
          reconciliation_started_by: 'Chinthaka Admin',
          reconciliation_completed_at: '2026-12-17T10:30:00.000Z',
          reconciliation_completed_by: 'Ayeshika Exec',
          created_at: '2026-12-17T06:00:00.000Z',
          closed_at: '2026-12-17T10:30:00.000Z',
          closed_by: 'Ayeshika Exec'
        },
        {
          id: 'ses-pdf-norec',
          session_code: 'SES-PDF-PURE',
          title: 'PDF Without Recount Session',
          status: 'CLOSED',
          count_type: 'BLIND_COUNT',
          executive_report_approved: true,
          created_at: '2026-12-17T07:00:00.000Z',
          closed_at: '2026-12-17T09:00:00.000Z'
        }
      ],
      items: [
        {
          id: 'itm-pdf-1',
          session_id: 'ses-pdf-rec',
          sku: 'SKU-PDF-01',
          item_name: 'Amoxicillin 500mg Box',
          barcode: 'BC-PDF-01',
          batch_no: 'BPDF1',
          zone_location: 'Cold Room A',
          uom: 'BOX',
          system_qty: 100,
          first_counted_qty: 95,
          total_counted_qty: 95,
          is_verified: true,
          first_counted_by: 'Navod Sanjana',
          last_counted_by: 'Navod Sanjana',
          last_counted_at: '2026-12-17T07:15:00.000Z',
          remarks: 'Outer seal checked'
        },
        {
          id: 'itm-pdf-2',
          session_id: 'ses-pdf-norec',
          sku: 'SKU-NO-REC',
          item_name: 'Pure Matched Item',
          batch_no: 'BNR1',
          zone_location: 'Rack B',
          uom: 'PCS',
          system_qty: 50,
          total_counted_qty: 50,
          is_verified: true,
          last_counted_by: 'Navod Sanjana',
          last_counted_at: '2026-12-17T08:00:00.000Z',
          remarks: 'All fine'
        }
      ],
      logs: [],
      reconciliation_cases: [
        {
          id: 'rc-pdf-1',
          session_id: 'ses-pdf-rec',
          session_item_id: 'itm-pdf-1',
          sku: 'SKU-PDF-01',
          first_counter_user_id: 'u3',
          first_counter_name: 'Navod Sanjana',
          recount_qty: 100,
          recounted_by_user_id: 'u4',
          recounted_by_name: 'Kasun Perera',
          final_accepted_qty: 100,
          variance_fixed: 'YES',
          reason_code: 'COUNTING_ERROR',
          remarks: 'Found 5 boxes on upper rack',
          approved_by_user_id: 'u2',
          approved_by_name: 'Ayeshika Exec',
          status: 'CLOSED'
        }
      ],
      count_entries: [
        {
          id: 'ent-pdf-rec-1',
          session_id: 'ses-pdf-rec',
          session_item_id: 'itm-pdf-1',
          reconciliation_case_id: 'rc-pdf-1',
          count_type: 'RECOUNT',
          counted_qty: 100,
          counted_by_user_id: 'u4',
          counted_by_name: 'Kasun Perera',
          counted_at: '2026-12-17T09:10:00.000Z',
          note: 'Reverified top shelf pallet',
          is_voided: false
        }
      ]
    };

    const sandbox = {
      XLSX,
      Uint8Array, ArrayBuffer, TextEncoder, TextDecoder,
      Map, Set, Math, Date, Number, String, Array, Object, Intl, console,
      setTimeout: () => {},
      navigator: { userAgent: 'node' },
      window: { AndroidStockStorage: null, matchMedia: () => ({ matches: false }), navigator: {} },
      document: {
        getElementById: () => null,
        createElement: () => ({ href: '', download: '', rel: '', style: {}, click: () => {} }),
        body: { appendChild: () => {}, removeChild: () => {} }
      },
      Blob: class FakeBlob { constructor(parts, opts) { this.bytes = parts[0]; this.type = opts && opts.type; } },
      URL: {
        createObjectURL: (blob) => { savedFiles.push({ bytes: blob.bytes, type: blob.type }); return 'blob:ok'; },
        revokeObjectURL: () => {}
      },
      currentUser: { id: 'u2', username: 'Ayeshika', full_name: 'Ayeshika Exec', role: 'EXECUTIVE' },
      activeSession: mockDb.sessions[0],
      appDb: mockDb,
      loadDatabase: () => mockDb,
      isExecutive: (u) => Boolean(u && (u.role === 'EXECUTIVE' || u.role === 'SUPERVISOR')),
      isSessionLocked: (s) => Boolean(s && (s.status === 'CLOSED' || s.status === 'LOCKED')),
      isItemCounted: (item) => Boolean(item && (item.is_verified || item.last_counted_at || item.last_counted_by || Number(item.total_counted_qty) > 0 || item.is_unlisted)),
      escapeCsvFormula: (v) => String(v ?? ''),
      getSessionProgressStatsMap: () => new Map([['ses-pdf-rec', { total: 1, counted: 1, progress: 100 }], ['ses-pdf-norec', { total: 1, counted: 1, progress: 100 }]]),
      showToast: (msg, type) => { if (type === 'error') throw new Error('Toast error: ' + msg); },
      playBeep: () => {},
      logAuditEvent: () => {}
    };
    vm.runInNewContext(html.slice(expStart, expEnd), sandbox);

    // Executive downloads Session PDF with recounts
    await sandbox.exportSessionAuditPdf('ses-pdf-rec');
    assert.strictEqual(savedFiles.length, 1);
    assert.strictEqual(savedFiles[0].type, 'application/pdf');
    const pdfRecText = Buffer.from(savedFiles[0].bytes).toString('latin1');
    assert.ok(pdfRecText.startsWith('%PDF-1.4\n'), 'PDF must start with %PDF-1.4');
    assert.ok(pdfRecText.trimEnd().endsWith('%%EOF'), 'PDF must end cleanly with %%EOF');
    assert.ok(pdfRecText.includes('xref') && pdfRecText.includes('startxref'), 'PDF must include valid xref table');
    // Top metadata: who counted, who did recount, who reviewed, started, finished
    assert.ok(pdfRecText.includes('Counted By:'), 'PDF header must include Counted By');
    assert.ok(pdfRecText.includes('Navod Sanjana'), 'PDF must list who counted');
    assert.ok(pdfRecText.includes('Recounted By:'), 'PDF header must include Recounted By');
    assert.ok(pdfRecText.includes('Kasun Perera'), 'PDF must list who did recount');
    assert.ok(pdfRecText.includes('Reviewed By:'), 'PDF header must include Reviewed By');
    assert.ok(pdfRecText.includes('Ayeshika Exec'), 'PDF must list who reviewed');
    assert.ok(pdfRecText.includes('Started:') && pdfRecText.includes('Finished:'), 'PDF must include start and finish timestamps');
    // Detail columns + values including Recount & combined Remarks
    for (const colLabel of ['Item Code', 'Description', 'Batch', 'Location', 'System Qty', 'First Count', 'Recount', 'Remarks']) {
      assert.ok(pdfRecText.includes(`(${colLabel})`), `PDF missing column header: ${colLabel}`);
    }
    const pdfRecJoined = Array.from(pdfRecText.matchAll(/\(([^()]*)\)\s*Tj/g))
      .map(m => m[1])
      .join(' ');
    assert.ok(pdfRecJoined.includes('SKU-PDF-01') && pdfRecJoined.includes('Amoxicillin 500mg Box') && pdfRecJoined.includes('Cold Room A'));
    assert.ok(pdfRecJoined.includes('Outer seal checked') && pdfRecJoined.includes('Reverified top shelf pallet') && pdfRecJoined.includes('Found 5 boxes on upper rack'));

    // Session WITHOUT recount cleanly omits the Recount column ("if only done")
    await sandbox.exportSessionAuditPdf('ses-pdf-norec');
    assert.strictEqual(savedFiles.length, 2);
    const pdfNoRecText = Buffer.from(savedFiles[1].bytes).toString('latin1');
    assert.ok(pdfNoRecText.includes('(First Count)') && pdfNoRecText.includes('(Remarks)'));
    assert.ok(!pdfNoRecText.includes('(Recount) Tj'), 'PDF without any recounts must not show Recount column');

    // Excel 6-sheet audit report incorporates Recount Qty, Recounter, Final Accepted Qty & combined Remarks when recounts exist
    await sandbox.exportSessionAuditExcel('ses-pdf-rec');
    assert.strictEqual(savedFiles.length, 3);
    const wbRec = XLSX.read(savedFiles[2].bytes, { type: 'array' });
    assert.deepStrictEqual(wbRec.SheetNames, [
      'Executive Summary', 'Zone Performance', 'Complete Master Audit',
      'Discrepancies & Variances', 'Batch & Expiry Watch', 'Operator Scan Logs'
    ]);
    const masterSheetAoa = XLSX.utils.sheet_to_json(wbRec.Sheets['Complete Master Audit'], { header: 1 });
    const masterHeaderRow = masterSheetAoa[3];
    assert.ok(masterHeaderRow.includes('Recount Qty') && masterHeaderRow.includes('Recounter') && masterHeaderRow.includes('Final Accepted Qty'));
    const masterItemRow = masterSheetAoa[4];
    const recColIdx = masterHeaderRow.indexOf('Recount Qty');
    const recWhoIdx = masterHeaderRow.indexOf('Recounter');
    const remColIdx = masterHeaderRow.indexOf('Remarks / Audit Notes');
    assert.strictEqual(masterItemRow[recColIdx], '100');
    assert.strictEqual(masterItemRow[recWhoIdx], 'Kasun Perera');
    assert.ok(String(masterItemRow[remColIdx]).includes('Reverified top shelf pallet'));
    assert.ok(String(masterItemRow[remColIdx]).includes('Found 5 boxes on upper rack'));

    // Counters are denied Session PDF export
    sandbox.currentUser = { id: 'u3', username: 'Navod', role: 'COUNTER' };
    await assert.rejects(() => sandbox.exportSessionAuditPdf('ses-pdf-rec'), /Access Denied/);

    // Verify synced UI markers exist in public/index.html
    for (const marker of [
      'id="assignModeBehaviorWrap"',
      'id="btnReconSessionPdf"',
      'id="bannerExportPdfBtn"',
      'id="bannerRecountQtyVisBtn"',
      'id="myRecountActiveSessionMeta"',
      'exportSessionAuditPdf',
      'buildSessionPdfReportBytes'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing expected PDF/ADD marker: ${marker}`);
    }
  });

  test('TST-REC-13: Vercel api/index.js ?lite=1 loads all active sessions assigned to counter even past top 2', async () => {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const { signSessionToken } = require('../lib/security');
    const apiModulePath = require.resolve('../api/index.js');

    const prevSkip = process.env.SKIP_SUPABASE;
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    const origHttpsRequest = https.request;

    const mockUsers = [
      { id: 'u-c1', username: 'CounterOne', full_name: 'Counter One', role: 'COUNTER', is_active: true, created_at: '2026-12-01T00:00:00Z' },
      { id: 'u-c2', username: 'CounterTwo', full_name: 'Counter Two', role: 'COUNTER', is_active: true, created_at: '2026-12-01T00:00:00Z' },
      { id: 'u-c3', username: 'CounterZero', full_name: 'Counter Zero', role: 'COUNTER', is_active: true, created_at: '2026-12-01T00:00:00Z' }
    ];
    const mockSessions = [
      { id: 'ses-other-1', session_code: 'SES-O1', title: 'Other Counter 1', status: 'ACTIVE', count_type: 'BLIND_ALL', assigned_all: false, assigned_user_ids: ['u-c2'], created_at: '2026-12-10T05:00:00Z' },
      { id: 'ses-other-2', session_code: 'SES-O2', title: 'Other Counter 2', status: 'ACTIVE', count_type: 'BLIND_ALL', assigned_all: false, assigned_user_ids: ['u-c2'], created_at: '2026-12-10T04:00:00Z' },
      { id: 'ses-c1-a', session_code: 'SES-C1A', title: 'Counter 1 Ses A', status: 'ACTIVE', count_type: 'BLIND_ALL', assigned_all: false, assigned_user_ids: ['u-c1'], created_at: '2026-12-10T03:00:00Z' },
      { id: 'ses-c1-b', session_code: 'SES-C1B', title: 'Counter 1+2 Shared', status: 'ACTIVE', count_type: 'BLIND_ALL', assigned_all: false, assigned_user_ids: ['u-c1', 'u-c2'], created_at: '2026-12-10T02:00:00Z' },
      { id: 'ses-c1-c', session_code: 'SES-C1C', title: 'All Counters Ses C', status: 'ACTIVE', count_type: 'BLIND_ALL', assigned_all: true, assigned_user_ids: [], created_at: '2026-12-10T01:00:00Z' },
      { id: 'ses-locked-rec', session_code: 'SES-LREC', title: 'Locked Recon Ses', status: 'LOCKED', count_type: 'BLIND_ALL', assigned_all: false, assigned_user_ids: ['u-c2'], recount_show_qtys: true, created_at: '2026-12-09T01:00:00Z' }
    ];
    const mockItems = [
      { id: 'it-o1', session_id: 'ses-other-1', sku: 'SKU-O1', item_name: 'Other Item 1', system_qty: 10, total_counted_qty: 0, variance_qty: -10 },
      { id: 'it-o2', session_id: 'ses-other-2', sku: 'SKU-O2', item_name: 'Other Item 2', system_qty: 10, total_counted_qty: 0, variance_qty: -10 },
      { id: 'it-1a', session_id: 'ses-c1-a', sku: 'SKU-1A', item_name: 'Item 1A', system_qty: 20, total_counted_qty: 0, variance_qty: -20 },
      { id: 'it-1b', session_id: 'ses-c1-b', sku: 'SKU-1B', item_name: 'Item 1B', system_qty: 30, total_counted_qty: 0, variance_qty: -30 },
      { id: 'it-1c', session_id: 'ses-c1-c', sku: 'SKU-1C', item_name: 'Item 1C', system_qty: 40, total_counted_qty: 0, variance_qty: -40 }
    ];
    const mockCases = [
      { id: 'rc-shared-1', session_id: 'ses-locked-rec', sku: 'SKU-RC1', item_name: 'Co-Assigned Item', case_type: 'SHORTAGE', status: 'ASSIGNED', assigned_to_user_id: 'u-c2', assigned_to_user_ids: ['u-c2', 'u-c1'], book_qty_snapshot: 50, first_count_qty: 40, variance_qty: -10, updated_at: '2026-12-10T06:00:00Z' },
      { id: 'rc-other-c2', session_id: 'ses-c1-a', sku: 'SKU-RC2', item_name: 'Only C2 Item', case_type: 'SHORTAGE', status: 'ASSIGNED', assigned_to_user_id: 'u-c2', assigned_to_user_ids: ['u-c2'], book_qty_snapshot: 15, first_count_qty: 12, variance_qty: -3, updated_at: '2026-12-10T06:00:00Z' }
    ];

    const requestedPaths = [];
    try {
      process.env.SKIP_SUPABASE = 'false';
      process.env.SUPABASE_URL = 'https://mock.supabase.local';
      process.env.SUPABASE_SECRET_KEY = 'mock-secret-key';

      https.request = (opts, cb) => {
        const reqEmitter = new EventEmitter();
        reqEmitter.write = () => {};
        reqEmitter.end = () => {
          const reqPath = String(opts.path || '');
          requestedPaths.push(reqPath);
          let payload = [];
          if (reqPath.includes('/stock_users')) payload = mockUsers;
          else if (reqPath.includes('/count_sessions')) payload = mockSessions;
          else if (reqPath.includes('/stock_items')) {
            const m = reqPath.match(/session_id=in\.\(([^)]+)\)/);
            const wanted = m ? decodeURIComponent(m[1]).split(',') : null;
            payload = wanted ? mockItems.filter(it => wanted.includes(it.session_id)) : mockItems;
          } else if (reqPath.includes('/reconciliation_cases')) {
            payload = reqPath.includes('u-c1')
              ? mockCases.filter(c => c.assigned_to_user_id === 'u-c1' || (Array.isArray(c.assigned_to_user_ids) && c.assigned_to_user_ids.includes('u-c1')))
              : [];
          } else if (reqPath.includes('/count_logs') || reqPath.includes('/audit_trails') || reqPath.includes('/count_entries')) {
            payload = [];
          }
          const resEmitter = new EventEmitter();
          resEmitter.statusCode = 200;
          process.nextTick(() => {
            cb(resEmitter);
            resEmitter.emit('data', JSON.stringify(payload));
            resEmitter.emit('end');
          });
        };
        return reqEmitter;
      };

      delete require.cache[apiModulePath];
      const vercelHandler = require('../api/index.js');

      async function invokeLite(userObj) {
        const token = signSessionToken(userObj);
        const fakeReq = new EventEmitter();
        fakeReq.url = '/api/stock/db?lite=1';
        fakeReq.method = 'GET';
        fakeReq.headers = { host: 'localhost', authorization: `Bearer ${token}` };
        fakeReq.socket = { remoteAddress: '127.0.0.1' };
        let statusCode = 0;
        let body = '';
        await new Promise((resolve) => {
          const fakeRes = {
            setHeader: () => {},
            writeHead: (code) => { statusCode = code; },
            end: (chunk) => { body = String(chunk || ''); resolve(); }
          };
          vercelHandler(fakeReq, fakeRes).catch((err) => { statusCode = 500; body = String(err); resolve(); });
        });
        return { statusCode, data: JSON.parse(body) };
      }

      // 1) CounterOne has 3 assigned active sessions ranked #3, #4, #5 after 2 unassigned newer active sessions
      const c1Res = await invokeLite(mockUsers[0]);
      assert.strictEqual(c1Res.statusCode, 200);
      assert.strictEqual(c1Res.data.partial, true);
      assert.deepStrictEqual(
        c1Res.data.sessions.map(s => s.id),
        ['ses-c1-a', 'ses-c1-b', 'ses-c1-c'],
        'CounterOne must see all 3 assigned active sessions and exclude unassigned/locked sessions'
      );
      assert.deepStrictEqual(
        c1Res.data.items.map(i => i.sku).sort(),
        ['SKU-1A', 'SKU-1B', 'SKU-1C'],
        'CounterOne ?lite=1 must load items for all 3 assigned sessions even past top 2 overall active sessions'
      );
      assert.ok(c1Res.data.items.every(i => i.system_qty === undefined && i.variance_qty === undefined), 'Counter blind rule enforced in ?lite=1');
      assert.strictEqual(c1Res.data.my_recount_tasks.length, 1, 'CounterOne receives co-assigned recount task from locked session');
      assert.strictEqual(c1Res.data.my_recount_tasks[0].id, 'rc-shared-1');
      assert.strictEqual(c1Res.data.my_recount_tasks[0].recount_show_qtys, true);
      assert.strictEqual(c1Res.data.my_recount_tasks[0].book_qty_snapshot, 50, 'Per-session recount_show_qtys reveals snapshots when enabled');

      // 2) CounterZero sees only the All-Counters session initially, then 0 sessions once assigned_all is false
      const c0Shared = await invokeLite(mockUsers[2]);
      assert.strictEqual(c0Shared.statusCode, 200);
      assert.deepStrictEqual(c0Shared.data.sessions.map(s => s.id), ['ses-c1-c']);

      mockSessions[4].assigned_all = false;
      mockSessions[4].assigned_user_ids = ['u-c1'];
      const pathsBeforeZero = requestedPaths.length;
      const c0Res = await invokeLite(mockUsers[2]);
      assert.strictEqual(c0Res.statusCode, 200);
      assert.deepStrictEqual(c0Res.data.sessions, []);
      assert.deepStrictEqual(c0Res.data.items, []);
      const c0Paths = requestedPaths.slice(pathsBeforeZero);
      assert.ok(!c0Paths.some(p => p.includes('/stock_items')), 'Counter with 0 assigned active sessions must skip stock_items query in ?lite=1');
    } finally {
      https.request = origHttpsRequest;
      delete require.cache[apiModulePath];
      if (prevSkip === undefined) delete process.env.SKIP_SUPABASE; else process.env.SKIP_SUPABASE = prevSkip;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = prevKey;
    }
  });

  test('TST-REC-14: Vercel bulk-assign 98 cases uses minimal Prefer headers, parallel reads/writes, and Server-Timing', async () => {
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const { signSessionToken } = require('../lib/security');
    const apiModulePath = require.resolve('../api/index.js');

    const prevSkip = process.env.SKIP_SUPABASE;
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    const origHttpsRequest = https.request;

    const adminUser = { id: 'u-admin', username: 'Chinthaka', full_name: 'Central Admin', role: 'ADMIN', is_active: true };
    const c1User = { id: 'u-c1', username: 'Indunil', full_name: 'Indunil Buddhika', role: 'COUNTER', is_active: true };
    const mockCases = Array.from({ length: 98 }, (_, idx) => ({
      id: `rc-fast-${String(idx + 1).padStart(3, '0')}`,
      session_id: 'ses-fast-98',
      sku: `PM/CAP/${String(idx + 1).padStart(3, '0')}`,
      item_name: `Cap Item ${idx + 1}`,
      zone_location: 'Warehouse A',
      status: 'OPEN',
      first_counter_user_id: 'u-c1',
      first_counter_name: 'Indunil Buddhika',
      book_qty_snapshot: 100,
      first_count_qty_snapshot: 95,
      first_variance: -5,
      assigned_to_user_ids: []
    }));

    const sbCalls = [];
    try {
      process.env.SKIP_SUPABASE = 'false';
      process.env.SUPABASE_URL = 'https://mock.supabase.local';
      process.env.SUPABASE_SECRET_KEY = 'mock-secret-key';

      https.request = (opts, cb) => {
        const reqEmitter = new EventEmitter();
        reqEmitter.write = () => {};
        reqEmitter.end = () => {
          const reqPath = String(opts.path || '');
          const method = String(opts.method || 'GET').toUpperCase();
          sbCalls.push({ method, path: reqPath, prefer: opts.headers && opts.headers.Prefer });
          let payload = [];
          if (reqPath.includes('/stock_users')) {
            payload = reqPath.includes('id=eq.u-c1') ? [c1User] : [adminUser, c1User];
          }
          else if (reqPath.includes('/reconciliation_cases') && method === 'GET') payload = mockCases;
          else if (reqPath.includes('/audit_trails') && method === 'GET') payload = [{ event_hash: 'prev-hash-999' }];
          const resEmitter = new EventEmitter();
          resEmitter.statusCode = 200;
          process.nextTick(() => {
            cb(resEmitter);
            resEmitter.emit('data', JSON.stringify(payload));
            resEmitter.emit('end');
          });
        };
        return reqEmitter;
      };

      delete require.cache[apiModulePath];
      const vercelHandler = require('../api/index.js');
      const token = signSessionToken(adminUser);

      const reqBody = JSON.stringify({
        session_id: 'ses-fast-98',
        case_ids: mockCases.map(c => c.id),
        assigned_to_user_ids: ['u-c1'],
        override_same_counter: true,
        override_reason: 'Authorized recount'
      });

      const fakeReq = new EventEmitter();
      fakeReq.url = '/api/reconciliation/cases/bulk-assign';
      fakeReq.method = 'POST';
      fakeReq.headers = { host: 'localhost', authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      fakeReq.socket = { remoteAddress: '127.0.0.1' };
      let statusCode = 0;
      let resHeaders = {};
      let body = '';
      await new Promise((resolve) => {
        const fakeRes = {
          setHeader: () => {},
          writeHead: (code, hdrs) => { statusCode = code; resHeaders = hdrs || {}; },
          end: (chunk) => { body = String(chunk || ''); resolve(); }
        };
        vercelHandler(fakeReq, fakeRes).catch((err) => { statusCode = 500; body = String(err); resolve(); });
        process.nextTick(() => {
          fakeReq.emit('data', reqBody);
          fakeReq.emit('end');
        });
      });

      assert.strictEqual(statusCode, 200, body);
      const parsed = JSON.parse(body);
      assert.strictEqual(parsed.assigned_count, 98);
      assert.ok(String(resHeaders['Server-Timing'] || '').includes('db-read;dur='), 'Must expose Server-Timing header');
      assert.ok(String(resHeaders['Server-Timing'] || '').includes('db-write;dur='), 'Must expose Server-Timing write duration');

      // Ensure 1 user read + 1 case read + 1 audit-head read + 1 PATCH (return=minimal) + 1 audit POST (return=minimal) = 5 total calls across 2 RTT waves
      assert.strictEqual(sbCalls.length, 5, `Expected exactly 5 Supabase calls across 2 parallel RTT waves, got ${sbCalls.length}`);
      const patchCall = sbCalls.find(c => c.method === 'PATCH' && c.path.includes('/reconciliation_cases'));
      const auditPostCall = sbCalls.find(c => c.method === 'POST' && c.path.includes('/audit_trails'));
      assert.strictEqual(patchCall.prefer, 'return=minimal', 'Bulk PATCH must request return=minimal to avoid echoing 98 rows');
      assert.strictEqual(auditPostCall.prefer, 'return=minimal', 'Bulk audit POST must request return=minimal');
    } finally {
      https.request = origHttpsRequest;
      delete require.cache[apiModulePath];
      if (prevSkip === undefined) delete process.env.SKIP_SUPABASE; else process.env.SKIP_SUPABASE = prevSkip;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = prevKey;
    }
  });

  test('TST-REC-15: Multi-tab auth/storage isolation prevents Chrome concurrent Admin + Counter session bleed', async () => {
    const vm = require('node:vm');

    // 1. Live dev-server: Bearer token beats conflicting LINA_AUTH_SESSION cookie and stamps authenticated_user
    const pawanTemp = await loginAs('cnt_two', 'CntTwoPass#2026');
    const adminRes = await apiRequest('/api/stock/db', {
      token: adminAuth.token,
      headers: { Cookie: `LINA_AUTH_SESSION=${pawanTemp.token}` }
    });
    assert.strictEqual(adminRes.status, 200);
    assert.ok(adminRes.json.authenticated_user, 'Server /api/stock/db must stamp authenticated_user');
    assert.strictEqual(adminRes.json.authenticated_user.id, adminAuth.user.id);
    assert.strictEqual(adminRes.json.authenticated_user.role, 'ADMIN');
    assert.ok(Array.isArray(adminRes.json.reconciliation_cases) && adminRes.json.reconciliation_cases.length > 0, 'Admin request with Pawan cookie must still return Admin reconciliation_cases');

    // 2. Logout with Bearer token revokes only Pawan's token and does NOT expire Admin's cookie
    const logoutRes = await apiRequest('/api/auth/logout', {
      method: 'POST',
      token: pawanTemp.token,
      headers: { Cookie: `LINA_AUTH_SESSION=${adminAuth.token}` }
    });
    assert.strictEqual(logoutRes.status, 200);
    const setCookieHeader = String((logoutRes.headers && logoutRes.headers['set-cookie']) || '');
    assert.ok(!setCookieHeader.includes('Max-Age=0'), 'Logging out Bearer user must not clear another user cookie');

    const pawanRevokedCheck = await apiRequest('/api/auth/session', { token: pawanTemp.token });
    assert.strictEqual(pawanRevokedCheck.status, 401, 'Logged-out Pawan token must be revoked');
    const adminStillValid = await apiRequest('/api/auth/session', { token: adminAuth.token });
    assert.strictEqual(adminStillValid.status, 200, 'Admin session must stay active after Pawan logs out');

    // 3. Frontend synced public/index.html isolates per-tab sessionStorage + per-user DB key + rejects mismatched authenticated_user merge
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('const TAB_AUTH_KEY = "LINA_TAB_AUTH_USER";'), 'Frontend must isolate active tab auth in sessionStorage');
    assert.ok(html.includes('String(serverDb.authenticated_user.id) !== String(currentUser.id)'), 'safeMergeServerDatabase must reject mismatched server user snapshots');
    assert.ok(html.includes("fetch('/api/stock/holds', {"), 'fetchServerHolds must pass per-tab Bearer header');

    const tabBlockStart = html.indexOf('const DB_KEY = "LINA_STOCK_CENTRAL_DB_V2";');
    const tabBlockEnd = html.indexOf('const DEFAULT_CHATBOT_SETTINGS');
    assert.ok(tabBlockStart !== -1 && tabBlockEnd > tabBlockStart);

    const sharedLocal = new Map();
    const makeLocalStorage = () => ({
      getItem: (k) => (sharedLocal.has(k) ? sharedLocal.get(k) : null),
      setItem: (k, v) => sharedLocal.set(k, String(v)),
      removeItem: (k) => sharedLocal.delete(k)
    });
    const makeSessionStorage = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: (k) => m.delete(k)
      };
    };
    const fnAuthTokStart = html.indexOf('function getAuthToken()');
    const fnAuthTokEnd = html.indexOf('const _syncedSessionCache = new Set();');
    const sliceCode = html.slice(tabBlockStart, tabBlockEnd) + '\n' + html.slice(fnAuthTokStart, fnAuthTokEnd);

    const tabAdmin = { currentUser: null, localStorage: makeLocalStorage(), sessionStorage: makeSessionStorage() };
    const tabPawan = { currentUser: null, localStorage: makeLocalStorage(), sessionStorage: makeSessionStorage() };
    vm.runInNewContext(sliceCode, tabAdmin);
    vm.runInNewContext(sliceCode, tabPawan);

    // Tab 1 signs in as Admin
    tabAdmin.currentUser = { id: 'u-admin', username: 'Chinthaka', role: 'ADMIN' };
    tabAdmin.setTabAuthSession({ id: 'u-admin', username: 'Chinthaka', role: 'ADMIN', token: 'tok-admin-1' }, true);

    // Tab 2 signs in as Pawan in the SAME Chrome browser (overwrites shared localStorage['LINA_AUTH_USER'])
    tabPawan.currentUser = { id: 'u-c2', username: 'Pawan', role: 'COUNTER' };
    tabPawan.setTabAuthSession({ id: 'u-c2', username: 'Pawan', role: 'COUNTER', token: 'tok-pawan-2' }, true);

    assert.strictEqual(tabAdmin.getAuthToken(), 'tok-admin-1', 'Tab 1 Admin MUST keep Admin Bearer token even after Pawan logs in on Tab 2');
    assert.strictEqual(tabPawan.getAuthToken(), 'tok-pawan-2', 'Tab 2 Pawan MUST use Pawan Bearer token');
    assert.strictEqual(tabAdmin.getActiveDbKey(), 'LINA_STOCK_CENTRAL_DB_V2::u-admin', 'Admin DB cache key isolated per user');
    assert.strictEqual(tabPawan.getActiveDbKey(), 'LINA_STOCK_CENTRAL_DB_V2::u-c2', 'Pawan DB cache key isolated per user');
    assert.strictEqual(tabAdmin.getActiveSessionStorageKey(), 'LINA_ACTIVE_SESSION_ID::u-admin');
    assert.strictEqual(tabPawan.getActiveSessionStorageKey(), 'LINA_ACTIVE_SESSION_ID::u-c2');
  });

  test('TST-REC-16: Recount Prev/Next skip navigation, Recounted/Pending & Excess/Shortage filters, and Variance display', async () => {
    const vm = require('node:vm');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    for (const marker of [
      'id="blindRecountPrevBtn"',
      'id="blindRecountNextBtn"',
      'id="blindRecountPosLabel"',
      'id="blindRecountSkippedPill"',
      'id="blindRecountVariance"',
      'id="myRecountStatusFilter"',
      'id="myRecountVarianceFilter"',
      'id="reconWorklistVarianceFilter"',
      'navigateBlindRecountTask',
      'resolveRecountTaskVariance'
    ]) {
      assert.ok(html.includes(marker), `public/index.html missing expected recount nav/filter marker: ${marker}`);
    }

    const badgeFnStart = html.indexOf('function updateMyRecountBadges()');
    const badgeFnEnd = html.indexOf('function onReconWorklistSessionSelectChange');
    const startIdx = html.indexOf('function resetMyRecountTaskFilters(clearSkipped = true)');
    const endIdx = html.indexOf('async function openReconDecisionModal(caseId)');
    assert.ok(badgeFnStart !== -1 && badgeFnEnd > badgeFnStart && startIdx !== -1 && endIdx > startIdx, 'Must locate badge and recount navigation blocks');

    const mockTasks = [
      { id: 'c1', session_id: 'ses-rec-nav', session_code: 'SC-NAV', sku: 'SKU-1', item_name: 'Item One (Shortage)', zone_location: 'Z1', uom: 'kg', status: 'ASSIGNED', recount_show_qtys: true, book_qty_snapshot: 91.06, first_count_qty_snapshot: 29.56, my_recount_qty: null, recount_qty: null },
      { id: 'c2', session_id: 'ses-rec-nav', session_code: 'SC-NAV', sku: 'SKU-2', item_name: 'Item Two (Excess)', zone_location: 'Z1', uom: 'PCS', status: 'ASSIGNED', recount_show_qtys: true, book_qty_snapshot: 10, first_count_qty_snapshot: 15, my_recount_qty: null, recount_qty: null },
      { id: 'c3', session_id: 'ses-rec-nav', session_code: 'SC-NAV', sku: 'SKU-3', item_name: 'Item Three (Shortage)', zone_location: 'Z2', uom: 'PCS', status: 'ASSIGNED', recount_show_qtys: true, book_qty_snapshot: 30, first_count_qty_snapshot: 20, my_recount_qty: null, recount_qty: null },
      { id: 'c4', session_id: 'ses-rec-nav', session_code: 'SC-NAV', sku: 'SKU-4', item_name: 'Item Four (Recounted Excess)', zone_location: 'Z2', uom: 'PCS', status: 'PENDING_APPROVAL', recount_show_qtys: true, book_qty_snapshot: 5, first_count_qty_snapshot: 8, my_recount_qty: 8, recount_qty: 8, recounted_by_user_id: 'u-c2' },
      { id: 'c5-blind', session_id: 'ses-rec-blind', session_code: 'SC-BLIND', sku: 'SKU-5', item_name: 'Blind Item', zone_location: 'Z1', uom: 'PCS', status: 'ASSIGNED', recount_show_qtys: false, my_recount_qty: null, recount_qty: null }
    ];
    const mockDb = {
      sessions: [
        { id: 'ses-rec-nav', session_code: 'SC-NAV', title: 'Visible Nav Ses', recount_show_qtys: true },
        { id: 'ses-rec-blind', session_code: 'SC-BLIND', title: 'Blind Ses', recount_show_qtys: false }
      ],
      my_recount_tasks: mockTasks,
      reconciliation_cases: []
    };

    const elStore = new Map();
    const getEl = (id) => {
      if (!elStore.has(id)) {
        elStore.set(id, { id, value: '', innerHTML: '', textContent: '', checked: false, disabled: false, style: {} });
      }
      return elStore.get(id);
    };
    getEl('myRecountStatusFilter').value = 'ALL';
    getEl('myRecountVarianceFilter').value = 'ALL';
    getEl('myRecountZoneFilter').value = 'ALL';
    getEl('blindRecountNextCheck').checked = true;

    const toasts = [];
    const sandbox = {
      window: {},
      appDb: mockDb,
      currentUser: { id: 'u-c2', username: 'Pawan', role: 'COUNTER' },
      _activeBlindRecountTask: null,
      _activeRecountTaskSessionId: 'ses-rec-nav',
      _recountModalQueue: [],
      _skippedRecountCaseIds: new Set(),
      document: { getElementById: getEl },
      escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      loadDatabase: () => mockDb,
      saveDatabase: () => {},
      getPendingRecountQueue: () => [],
      refreshLucideIcons: () => {},
      renderReconciliationWorklist: () => {},
      getCaseAssignedUserIdsClient: () => ['u-c2'],
      getReconStatusBadgeHtml: (st) => `<span class="badge">${st}</span>`,
      generateRecountIdempotencyKey: (cid) => 'idem-' + cid,
      enqueuePendingRecountSync: () => {},
      removePendingRecountSync: () => {},
      postSingleRecountToCloud: async () => ({ ok: true }),
      backgroundSyncCloudDb: async () => {},
      showToast: (msg, type) => toasts.push({ msg, type }),
      setTimeout: () => {}
    };

    vm.runInNewContext(html.slice(badgeFnStart, badgeFnEnd) + '\n' + html.slice(startIdx, endIdx), sandbox);

    // 0. Pending nav badge must count ONLY un-recounted open tasks (4 pending out of 5 total, since c4 is already recounted!)
    sandbox.updateMyRecountBadges();
    assert.strictEqual(getEl('myRecountTasksBadge').textContent, 4, 'Top nav badge must exclude already recounted c4');
    assert.strictEqual(getEl('mobileRecountTasksBadge').textContent, 4);
    assert.strictEqual(getEl('bottomRecountBadge').textContent, 4);

    // 1. Variance calculation (visible vs blind)
    assert.ok(html.includes('id="blindRecountLiveVarPreview"'), 'Modal must render live variance preview element');
    assert.strictEqual(sandbox.resolveRecountTaskVariance(mockTasks[0]), -61.5);
    assert.strictEqual(sandbox.resolveRecountTaskVariance(mockTasks[1]), 5);
    assert.strictEqual(sandbox.resolveRecountTaskVariance(mockTasks[4]), null, 'Blind task must yield null variance');

    // 2. Render session view & check Excess / Shortage + Pending / Recounted filters
    sandbox.renderMyRecountTasks();
    assert.strictEqual(getEl('myRecountVarianceFilter').style.display, '', 'Variance filter shown when recount_show_qtys=true');
    assert.ok(getEl('myRecountTasksContainer').innerHTML.includes('-61.5 kg (Shortage)'), 'Card renders signed variance label');

    getEl('myRecountStatusFilter').value = 'RECOUNTED';
    sandbox.renderMyRecountTasks();
    assert.ok(getEl('myRecountTasksContainer').innerHTML.includes('SKU-4') && !getEl('myRecountTasksContainer').innerHTML.includes('SKU-1'), 'RECOUNTED filter shows only recounted item');

    getEl('myRecountStatusFilter').value = 'PENDING';
    getEl('myRecountVarianceFilter').value = 'EXCESS';
    sandbox.renderMyRecountTasks();
    assert.ok(getEl('myRecountTasksContainer').innerHTML.includes('SKU-2') && !getEl('myRecountTasksContainer').innerHTML.includes('SKU-1') && !getEl('myRecountTasksContainer').innerHTML.includes('SKU-4'), 'PENDING + EXCESS filter shows only c2');

    // 3. Open item #1 (c1), skip to #2 (c2) via Next -> verify Variance shown in modal -> go Before to #1 then Next back to #2 -> submit #2 -> MUST go to #3 (c3), and after #3 MUST NOT go back to skipped #1!
    getEl('myRecountStatusFilter').value = 'ALL';
    getEl('myRecountVarianceFilter').value = 'ALL';
    sandbox.renderMyRecountTasks();

    sandbox.openBlindRecountModal('c1');
    assert.strictEqual(getEl('blindRecountPosLabel').textContent, '1 / 4');
    assert.strictEqual(getEl('blindRecountPrevBtn').disabled, true);
    assert.ok(getEl('blindRecountVariance').innerHTML.includes('-61.5 kg (Shortage)'));

    // Live System Qty vs Recount Qty variance preview updates on input
    getEl('blindRecountQtyInput').value = '91.06';
    sandbox.updateBlindRecountLiveVariance();
    assert.ok(getEl('blindRecountLiveVarPreview').innerHTML.includes('Matches System Qty') && getEl('blindRecountLiveVarPreview').innerHTML.includes('0 kg'));

    getEl('blindRecountQtyInput').value = '100';
    sandbox.updateBlindRecountLiveVariance();
    assert.ok(getEl('blindRecountLiveVarPreview').innerHTML.includes('+8.94 kg (Excess)'));

    getEl('blindRecountQtyInput').value = '29.56';
    sandbox.updateBlindRecountLiveVariance();
    assert.ok(getEl('blindRecountLiveVarPreview').innerHTML.includes('-61.5 kg (Shortage)'));

    // Blind item must hide live variance preview strictly
    sandbox.openBlindRecountModal('c5-blind');
    getEl('blindRecountQtyInput').value = '50';
    sandbox.updateBlindRecountLiveVariance();
    assert.strictEqual(getEl('blindRecountLiveVarPreview').style.display, 'none');
    assert.strictEqual(getEl('blindRecountLiveVarPreview').innerHTML, '');
    sandbox.closeBlindRecountModal();
    sandbox.renderMyRecountTasks();
    sandbox.openBlindRecountModal('c1');

    // Skip c1 via Next ->
    sandbox.navigateBlindRecountTask(1);
    assert.strictEqual(getEl('blindRecountCaseId').value, 'c2');
    assert.strictEqual(getEl('blindRecountPosLabel').textContent, '2 / 4');
    assert.strictEqual(sandbox._skippedRecountCaseIds.has('c1'), true, 'Pressing Next on pending c1 marks it skipped');

    // Check Before arrow navigates back cleanly to skipped c1
    sandbox.navigateBlindRecountTask(-1);
    assert.strictEqual(getEl('blindRecountCaseId').value, 'c1');
    assert.strictEqual(getEl('blindRecountSkippedPill').style.display, '');

    // Jump forward to c2 and submit with Submit & open next task enabled
    sandbox.navigateBlindRecountTask(1);
    assert.strictEqual(getEl('blindRecountCaseId').value, 'c2');
    getEl('blindRecountQtyInput').value = '10';
    await sandbox.submitBlindRecountForm({ preventDefault: () => {} });
    assert.strictEqual(getEl('blindRecountCaseId').value, 'c3', 'After submitting c2, must advance to unskipped c3 (not skipped c1)');

    // Submit c3 -> c4 is already recounted, c1 is skipped -> modal must close cleanly & NOT jump back to skipped c1!
    getEl('blindRecountQtyInput').value = '20';
    await sandbox.submitBlindRecountForm({ preventDefault: () => {} });
    assert.strictEqual(getEl('blindRecountModalBackdrop').style.display, 'none', 'Must NOT go back to skipped c1 once forward unskipped items are done');
    assert.ok(toasts.some(t => t.msg.includes('1 skipped item(s)')), 'Toast informs counter of skipped item without reopening it');
    assert.strictEqual(getEl('myRecountTasksBadge').textContent, 2, 'Nav badge must decrease live to 2 pending after submitting c2 & c3');
  });
});
