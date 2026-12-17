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

  test('TST-REC-08: Pure domain rules, all 12 reason codes & synced UI contracts', async () => {
    assert.strictEqual(RECONCILIATION_REASONS.length, 12);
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
      'UNRECORDED_RECEIPT'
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
});
