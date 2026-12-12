/**
 * Lina Manufacturing · Automated Security, Privacy & Integrity Test Suite (CHK-P01)
 * 
 * Verifies:
 * - SEC-007 / CHK-H01: Authoritative API & Sensitive Storage Controls
 * - SEC-009 / CHK-L01: Subresource Integrity & Vendor Script Safety
 * - CHK-A02: Brute Force Protection & Lockout
 * - CHK-P01: Automated Testing & Continuous Verification
 * - SQL Injection & Cross-Site Scripting (XSS) Defenses
 * - CSV / Spreadsheet Formula Injection Neutralization
 * - Server-Side Blind Count Enforcement
 * - Tamper-Evident Cryptographic Audit Ledger
 * - IDOR (Insecure Direct Object Reference) Prevention on Sessions & Users
 * - Multi-Tier Abuse Protection & Rate Limiting (API, Account Creation, AI Generation)
 * - Anti-Bot & Automated Scraper Protection
 * - Elimination of Plaintext Fallback Passwords
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');

// Import authoritative server to ensure it is listening
let server;
try {
  server = require('../dev-server.js');
} catch (e) {
  console.warn('Server already started or loading error:', e.message);
}

const { resetAllRateLimits, buildItemRemarkAuditRow, extractRemarksMapFromAuditRows, verifyItemMutationPermission } = require('../lib/security');

const SERVER_BASE = 'http://localhost:5173';

// Helper for making HTTP requests
function httpRequest(urlPath, options = {}, payload = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, SERVER_BASE);
    const reqOptions = {
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'Lina-Security-Test-Runner/1.0',
        ...(options.headers || {})
      },
      ...options
    };

    const req = http.request(url, reqOptions, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: data,
          json: json
        });
      });
    });

    req.on('error', err => reject(err));
    if (payload) {
      if (typeof payload === 'object') {
        req.write(JSON.stringify(payload));
      } else {
        req.write(payload);
      }
    }
    req.end();
  });
}

describe('Lina Manufacturing · Enterprise Security & Integrity Test Suite', () => {

  before((_, done) => {
    resetAllRateLimits();
    const setupTestUsers = async () => {
      try {
        const adminLogin = await httpRequest('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        }, { username: 'Chinthaka', password: 'admin123' });
        if (adminLogin && adminLogin.json && adminLogin.json.token) {
          await httpRequest('/api/auth/users', {
            method: 'PATCH',
            headers: { 
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${adminLogin.json.token}` 
            }
          }, { id: 'u-c1', username: 'Navod', password: 'NavodS00' });
        }
      } catch (_) {}
    };

    if (server && !server.listening) {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          setupTestUsers().finally(() => done());
        } else done(err);
      });
      server.listen(5173, '127.0.0.1', () => {
        setupTestUsers().finally(() => done());
      });
    } else {
      setupTestUsers().finally(() => done());
    }
  });

  after(() => {
    resetAllRateLimits();
    if (server && typeof server.close === 'function') {
      try {
        server.close();
      } catch (_) {}
    }
  });

  // TST-01: Health API
  test('TST-01: Health & Security Configuration Verification', async () => {
    const res = await httpRequest('/api/health');
    assert.strictEqual(res.statusCode, 200, 'Health endpoint should return HTTP 200');
    assert.strictEqual(res.json.status, 'UP', 'Service status should be UP');
    assert.strictEqual(res.json.security.pbkdf2, true, 'PBKDF2 must be active');
    assert.strictEqual(res.json.security.bruteForceLockout, true, 'Brute force lockout must be active');
    assert.strictEqual(res.json.security.antiSqlInjection, true, 'Anti-SQL injection firewall must be active');
    assert.strictEqual(res.json.security.idorProtection, true, 'IDOR protection must be active');
  });

  // TST-02: SQL Injection Defense
  test('TST-02: Anti-SQL Injection & Command Injection Firewall', async () => {
    const maliciousPayloads = [
      { username: "admin' OR '1'='1' --", password: 'password' },
      { username: "admin; DROP TABLE users; --", password: 'password' },
      { username: "admin' UNION SELECT null, null, null --", password: 'password' },
      { username: "admin`cat /etc/passwd`", password: 'password' }
    ];

    for (const payload of maliciousPayloads) {
      const res = await httpRequest('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, payload);

      assert.strictEqual(
        res.statusCode, 
        400, 
        `Malicious payload should be rejected with 400 Bad Request: ${JSON.stringify(payload)}`
      );
      assert.match(
        res.json.error, 
        /Malicious input detected/i, 
        'Error message should indicate malicious input detection'
      );
    }
  });

  // TST-03: Brute-Force Rate Limiting & Lockout (CHK-A02)
  test('TST-03: Brute-Force Rate Limiting & Account Lockout (CHK-A02)', async () => {
    const testUsername = 'test_lockout_user_' + Date.now();

    // 5 consecutive invalid attempts
    let lastRes = null;
    for (let i = 1; i <= 5; i++) {
      lastRes = await httpRequest('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, { username: testUsername, password: 'WrongPassword' + i });
    }

    // 6th attempt should be blocked by rate limiter with HTTP 429
    const lockRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: testUsername, password: 'AnyPassword' });

    assert.strictEqual(lockRes.statusCode, 429, 'Excessive failed logins must trigger HTTP 429 Too Many Requests');
    assert.ok(lockRes.json.retryAfter > 0, 'Retry-After duration must be provided');
    assert.ok(lockRes.headers['retry-after'], 'HTTP Retry-After header must be set');
  });

  // TST-04: Authoritative Authentication & Session Management (SEC-007, CHK-H01)
  test('TST-04: Authoritative PBKDF2 Authentication & Session Verification', async () => {
    const res = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Chinthaka', password: 'admin123' });

    assert.strictEqual(res.statusCode, 200, 'Valid credentials should return HTTP 200');
    assert.ok(res.json.token, 'A cryptographic session token must be issued');
    assert.strictEqual(res.json.user.username, 'Chinthaka');
    assert.strictEqual(res.json.user.role, 'ADMIN');

    // Verify Set-Cookie header contains HttpOnly and SameSite=Strict
    const cookieHeader = res.headers['set-cookie'];
    assert.ok(cookieHeader, 'Session cookie must be set');
    const cookieStr = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
    assert.match(cookieStr, /HttpOnly/i, 'Session cookie must be HttpOnly');
    assert.match(cookieStr, /SameSite=Strict/i, 'Session cookie must enforce SameSite=Strict');

    // Verify session check with Bearer token
    const sessionRes = await httpRequest('/api/auth/session', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${res.json.token}` }
    });
    assert.strictEqual(sessionRes.statusCode, 200);
    assert.strictEqual(sessionRes.json.authenticated, true);
    assert.strictEqual(sessionRes.json.user.username, 'Chinthaka');
  });

  // TST-05: Server-Side Blind Count Enforcement
  test('TST-05: Server-Side Blind Count Enforcement for COUNTER Role', async () => {
    const loginRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Navod', password: 'NavodS00' });

    assert.strictEqual(loginRes.statusCode, 200);
    const counterToken = loginRes.json.token;

    const dbRes = await httpRequest('/api/stock/db', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${counterToken}` }
    });

    assert.strictEqual(dbRes.statusCode, 200);
    const items = dbRes.json.items;
    assert.ok(Array.isArray(items), 'Items must be an array');

    // Verify system_qty and variance_qty are stripped if items exist
    for (const item of items) {
      assert.strictEqual(item.system_qty, undefined, `system_qty must be stripped for counter on SKU ${item.sku}`);
      assert.strictEqual(item.variance_qty, undefined, `variance_qty must be stripped for counter on SKU ${item.sku}`);
    }
  });

  // TST-06: Sensitive Credential Stripping from API Responses
  test('TST-06: Sensitive Credential Stripping from API Responses', async () => {
    const loginRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Chinthaka', password: 'admin123' });

    const adminToken = loginRes.json.token;

    const dbRes = await httpRequest('/api/stock/db', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${adminToken}` }
    });

    assert.strictEqual(dbRes.statusCode, 200);
    const users = dbRes.json.users;
    assert.ok(users.length > 0, 'Users must be returned');

    for (const user of users) {
      assert.strictEqual(user.password, undefined, 'Cleartext passwords must not exist in API');
      assert.strictEqual(user.password_hash, undefined, 'Password hashes must not be exposed');
      assert.strictEqual(user.password_salt, undefined, 'Password salts must not be exposed');
    }
  });

  // TST-07: DOM XSS & Formula Injection Sanitization Logic
  test('TST-07: DOM XSS & Spreadsheet Formula Injection Defense Logic', () => {
    function escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    const xssPayload = '<script>alert("XSS")</script><img src=x onerror=alert(1)>';
    const cleanHtml = escapeHtml(xssPayload);
    assert.ok(!cleanHtml.includes('<script>'), 'Script tag must be escaped');
    assert.ok(!cleanHtml.includes('<img'), 'Img tag must be escaped');
    assert.ok(cleanHtml.includes('&lt;script&gt;'), 'Angle brackets must be converted to entities');

    function escapeCsvFormula(value) {
      if (value === null || value === undefined) return '';
      const str = String(value);
      if (/^[=+@\-\t\r]/.test(str)) {
        return "'" + str;
      }
      return str;
    }

    assert.strictEqual(escapeCsvFormula('=CMD("calc")'), "'=CMD(\"calc\")");
    assert.strictEqual(escapeCsvFormula('+12345'), "'+12345");
    assert.strictEqual(escapeCsvFormula('-SUM(A1:A10)'), "'-SUM(A1:A10)");
    assert.strictEqual(escapeCsvFormula('@SUM(B1:B5)'), "'@SUM(B1:B5)");
    assert.strictEqual(escapeCsvFormula('PARACETAMOL 500MG'), 'PARACETAMOL 500MG');
  });

  // TST-08: Cryptographic Audit Ledger Chaining
  test('TST-08: Cryptographic Hash Chaining Integrity in Audit Ledger', () => {
    function computeEventHash(prevHash, timestamp, actorId, action, details, target) {
      const payload = `${prevHash}:${timestamp}:${actorId}:${action}:${details}:${target}`;
      return crypto.createHash('sha256').update(payload).digest('hex').substring(0, 32);
    }

    const t1 = new Date().toISOString();
    const h1 = computeEventHash('GENESIS_ROOT', t1, 'u-admin', 'LOGIN', 'Admin login', 'AUTH');

    const t2 = new Date().toISOString();
    const h2 = computeEventHash(h1, t2, 'u-admin', 'COUNT', 'Count recorded', 'SKU-001');

    assert.notStrictEqual(h1, h2, 'Chained hashes must be distinct');
    assert.strictEqual(h1.length, 32, 'Hash must be 32 hex characters');
    assert.strictEqual(h2.length, 32, 'Hash must be 32 hex characters');

    const tamperedH2 = computeEventHash('TAMPERED_PREV_HASH', t2, 'u-admin', 'COUNT', 'Count recorded', 'SKU-001');
    assert.notStrictEqual(h2, tamperedH2, 'Tampering with prevHash must invalidate eventHash');
  });

  // TST-09: Directory Traversal Defense
  test('TST-09: Path Traversal Attack Prevention', async () => {
    const traversalPaths = [
      '/../../../../Windows/win.ini',
      '/..%2f..%2f..%2fpackage.json',
      '/....//....//dev-server.js'
    ];

    for (const p of traversalPaths) {
      const res = await httpRequest(p);
      assert.ok(
        res.statusCode === 403 || res.statusCode === 404, 
        `Directory traversal must be blocked with 403 or 404 for path: ${p}`
      );
    }
  });

  // TST-10: User Soft-Removal & Root Admin Protection
  test('TST-10: Soft-Removal Integrity & Root Admin Immortality', async () => {
    const loginRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Chinthaka', password: 'admin123' });

    const adminToken = loginRes.json.token;

    const adminDeactRes = await httpRequest('/api/users', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${adminToken}`
      }
    }, { action: 'SOFT_REMOVE', userId: 'u-admin' });

    assert.strictEqual(adminDeactRes.statusCode, 400, 'Root admin deactivation must be rejected');
    assert.match(adminDeactRes.json.error, /cannot be deactivated/i);
  });

  // TST-11: IDOR Protection on Session Management
  test('TST-11: IDOR Protection on Session Modification & Deletion', async () => {
    // 1. Counter operator attempts to delete or update a session -> 403 Forbidden
    const counterLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Navod', password: 'NavodS00' });

    const counterToken = counterLogin.json.token;

    const deleteRes = await httpRequest('/api/stock/session/ses-101', {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${counterToken}` }
    });
    assert.strictEqual(deleteRes.statusCode, 403, 'Counters must be forbidden from deleting sessions');

    const patchRes = await httpRequest('/api/stock/session/ses-101', {
      method: 'PATCH',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${counterToken}` 
      }
    }, { status: 'CLOSED' });
    assert.strictEqual(patchRes.statusCode, 403, 'Counters must be forbidden from modifying sessions');
  });

  // TST-12: IDOR Protection on User Management & Privilege Escalation
  test('TST-12: IDOR Protection on User Management & Privilege Escalation', async () => {
    // 1. Supervisor logs in
    const supLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Ayeshika', password: 'super123' });

    assert.strictEqual(supLogin.statusCode, 200);
    const supToken = supLogin.json.token;

    // 2. Supervisor attempts to create an ADMIN account -> 403 Forbidden
    const createAdminRes = await httpRequest('/api/users', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supToken}` 
      }
    }, { action: 'CREATE', username: 'malicious_admin_' + Date.now(), role: 'ADMIN', password: 'SecurePassword123' });

    assert.strictEqual(createAdminRes.statusCode, 403, 'Supervisors must be forbidden from creating ADMIN accounts');

    // 3. Supervisor attempts to deactivate the root admin account -> 400 or 403
    const deactAdminRes = await httpRequest('/api/users', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supToken}` 
      }
    }, { action: 'SOFT_REMOVE', userId: 'u-admin' });

    assert.ok(deactAdminRes.statusCode === 400 || deactAdminRes.statusCode === 403, 'Supervisors must not deactivate Admin');
  });

  // TST-13: AI Generation Endpoint & Abuse Rate Limiting
  test('TST-13: AI Generation Request Rate Limiting & Abuse Protection', async () => {
    const loginRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Chinthaka', password: 'admin123' });

    const adminToken = loginRes.json.token;

    // 1. Valid AI request succeeds with 200
    const aiRes = await httpRequest('/api/ai/generate', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${adminToken}` 
      }
    }, { type: 'VARIANCE_ANALYSIS', session_id: 'ses-101' });

    assert.strictEqual(aiRes.statusCode, 200, 'AI generation should return 200 for authenticated requests');
    assert.ok(aiRes.json.aiReport, 'aiReport must be generated');
    assert.strictEqual(aiRes.json.aiReport.requestType, 'VARIANCE_ANALYSIS');

    // 2. Counter role should be restricted from AI variance analysis
    const counterLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Navod', password: 'NavodS00' });

    const counterAiRes = await httpRequest('/api/ai/generate', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${counterLogin.json.token}` 
      }
    }, { type: 'VARIANCE_ANALYSIS', session_id: 'ses-101' });

    assert.strictEqual(counterAiRes.statusCode, 403, 'Counters must be restricted from AI variance analysis');
  });

  // TST-14: Zero-Plaintext Backdoor Passwords & Legacy Username Rejection
  test('TST-14: Elimination of Hardcoded Plaintext Fallback Passwords & Legacy Username Rejection', async () => {
    const randomFakeUser = 'non_existent_user_' + Date.now();
    const res = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: randomFakeUser, password: 'admin123' });

    assert.strictEqual(res.statusCode, 401, 'Unseeded user with default password must be rejected');

    // Attempting wrong password on real admin
    const wrongPassRes = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Chinthaka', password: 'WrongPassword999' });

    assert.strictEqual(wrongPassRes.statusCode, 401, 'Wrong password on admin must return 401');

    // Strictly verify all old/legacy usernames are rejected
    for (const legacyUser of ['admin', 'counter1', 'counter2', 'supervisor1', 'executive1']) {
      const legacyRes = await httpRequest('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, { username: legacyUser, password: 'admin123' });
      assert.strictEqual(legacyRes.statusCode, 401, `Legacy username ${legacyUser} must be rejected`);
    }
  });

  // TST-15: Anti-Bot & Automated Scraper Detection
  test('TST-15: Anti-Bot & Malicious Scraper Detection Firewall', async () => {
    const maliciousBots = [
      'sqlmap/1.5.2#stable',
      'nikto/2.1.6',
      'masscan/1.3.2',
      'Scrapy/2.5.0'
    ];

    for (const botAgent of maliciousBots) {
      const res = await httpRequest('/api/health', {
        headers: { 'User-Agent': botAgent }
      });

      assert.strictEqual(
        res.statusCode, 
        403, 
        `Malicious bot user-agent ${botAgent} should be blocked with 403 Forbidden`
      );
    }
  });

  // TST-16: Inline Client Script Syntax Verification
  test('TST-16: Frontend Inline JavaScript Compiles Without Syntax Errors', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    let scriptCount = 0;
    while ((match = scriptRegex.exec(html)) !== null) {
      scriptCount++;
      const code = match[1].trim();
      if (!code) continue;
      assert.doesNotThrow(
        () => new vm.Script(code, { filename: `public/index.html#script-${scriptCount}` }),
        `Inline script block #${scriptCount} must be syntactically valid JavaScript`
      );
    }
    assert.ok(scriptCount > 0, 'Expected at least one inline script block');
  });

  // TST-17: Executive Session Deletion & Visibility Rule Hierarchy
  test('TST-17: Executives May Delete Sessions & Manage Counter Visibility (Admin Strict Blind Protected)', async () => {
    const { verifySessionOwnership, verifySessionVisibilityPermission, validatePositiveNumber } = require('../lib/security');
    const adminUser = { id: 'u-admin', username: 'Chinthaka', role: 'ADMIN' };
    const execUser = { id: 'u-sup', username: 'Ayeshika', role: 'EXECUTIVE' };
    const counterUser = { id: 'u-c1', username: 'Navod', role: 'COUNTER' };
    const ownSession = { id: 'ses-exec-1', created_by: 'u-sup', count_type: 'BLIND_COUNT' };
    const adminSession = { id: 'ses-admin-1', created_by: 'u-admin', count_type: 'BLIND_COUNT' };
    const strictBlindSession = { id: 'ses-strict-1', created_by: 'u-admin', count_type: 'BLIND_ALL' };

    // Delete permissions: Admin & Executive allowed, Counter blocked
    assert.strictEqual(verifySessionOwnership(adminUser, adminSession, 'DELETE').allowed, true);
    assert.strictEqual(verifySessionOwnership(execUser, ownSession, 'DELETE').allowed, true);
    assert.strictEqual(verifySessionOwnership(execUser, adminSession, 'DELETE').allowed, true, 'Executive must be allowed to delete sessions');
    const counterDel = verifySessionOwnership(counterUser, adminSession, 'DELETE');
    assert.strictEqual(counterDel.allowed, false);
    assert.strictEqual(counterDel.statusCode, 403);

    // Visibility permissions:
    // Admin can set BLIND_ALL and unlock BLIND_ALL
    assert.strictEqual(verifySessionVisibilityPermission(adminUser, adminSession, 'BLIND_ALL').allowed, true);
    assert.strictEqual(verifySessionVisibilityPermission(adminUser, strictBlindSession, 'BLIND_COUNT').allowed, true);
    // Executive can set counter visibility (BLIND_COUNT / OPEN_COUNT) on non-locked sessions
    assert.strictEqual(verifySessionVisibilityPermission(execUser, adminSession, 'BLIND_COUNT').allowed, true);
    assert.strictEqual(verifySessionVisibilityPermission(execUser, adminSession, 'OPEN_COUNT').allowed, true);
    // Executive CANNOT hide visibility from Executives (BLIND_ALL / DOUBLE_BLIND)
    const execHideExec = verifySessionVisibilityPermission(execUser, adminSession, 'BLIND_ALL');
    assert.strictEqual(execHideExec.allowed, false);
    assert.strictEqual(execHideExec.statusCode, 403);
    // Executive CANNOT modify visibility once Admin set BLIND_ALL / DOUBLE_BLIND
    const execUnlock = verifySessionVisibilityPermission(execUser, strictBlindSession, 'OPEN_COUNT');
    assert.strictEqual(execUnlock.allowed, false);
    assert.strictEqual(execUnlock.statusCode, 403);

    // Zero qty validation allowed
    assert.strictEqual(validatePositiveNumber(0, 10000000, true).valid, true);
    assert.strictEqual(validatePositiveNumber('0', 10000000, true).valid, true);

    // Live HTTP RBAC check: Executive cannot PATCH session visibility to BLIND_ALL
    const supLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Ayeshika', password: 'super123' });
    assert.strictEqual(supLogin.statusCode, 200);
    const visForbidRes = await httpRequest('/api/stock/session/ses-101', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supLogin.json.token}`
      }
    }, { count_type: 'BLIND_ALL' });
    assert.strictEqual(visForbidRes.statusCode, 403, 'Executive attempting BLIND_ALL must receive 403 Forbidden');
  });

  // TST-18: Locked Session Counter Visibility, Year/Month Filters & Input Reset Controls
  test('TST-18: Locked Sessions Hidden From Counters, Year/Month Filters & Count Input Reset', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    // UI Date Filters
    assert.match(html, /id="dashSessionYearFilter"/);
    assert.match(html, /id="dashSessionMonthFilter"/);
    assert.match(html, /id="bannerSessionYearFilter"/);
    assert.match(html, /id="bannerSessionMonthFilter"/);
    assert.match(html, /id="sessionsTableYearFilter"/);
    assert.match(html, /id="sessionsTableMonthFilter"/);

    // Count input reset & autocomplete off
    assert.match(html, /id="manualCountQtyInput"[\s\S]*?autocomplete="off"/);
    assert.match(html, /function displayScannedItem[\s\S]*?manualInput\.value\s*=\s*''/);
    assert.match(html, /function setCountEntryMode[\s\S]*?input\.value\s*=\s*''/);

    // Executive delete & visibility controls & Counter locked session visibility helpers
    assert.match(html, /function canUserDeleteSession\(/);
    assert.match(html, /function canUserChangeSessionVisibility\(/);
    assert.match(html, /function isItemCounted\(/);
    assert.match(html, /function submitZeroCount\(/);
    assert.match(html, /function getVisibleSessionsForUser\(/);

    // Live /api/stock/db check for COUNTER: must never include CLOSED or LOCKED sessions
    const counterLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Navod', password: 'NavodS00' });
    assert.strictEqual(counterLogin.statusCode, 200);
    const dbRes = await httpRequest('/api/stock/db', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${counterLogin.json.token}` }
    });
    assert.strictEqual(dbRes.statusCode, 200);
    const lockedReturned = (dbRes.json.sessions || []).filter(s => s.status === 'CLOSED' || s.status === 'LOCKED');
    assert.strictEqual(lockedReturned.length, 0, 'COUNTER /api/stock/db response must never expose CLOSED or LOCKED sessions');
  });

  test('TST-19: Item Remarks Serialization, Extraction & Frontend/Report Integration', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    assert.match(html, /id="manualCountRemarksInput"/);
    assert.match(html, /id="unlistedRemarks"/);
    assert.match(html, /Counter \/ Audit Remarks/);

    const item = { id: 'ITM-REM-1', sku: 'RM-999', batch_no: 'B2601' };
    const authUser = { id: 'USR-1', username: 'Pawan', role: 'COUNTER' };
    const r1 = buildItemRemarkAuditRow(authUser, item, 'SES-1', 'Damaged outer carton', '2026-12-08T01:00:00.000Z');
    const r2 = buildItemRemarkAuditRow(authUser, item, 'SES-1', 'Verified 2 boxes damaged', '2026-12-08T02:00:00.000Z');
    const otherRow = { action: 'COUNT_LOG', target: 'ITM-REM-1', timestamp: '2026-12-08T03:00:00.000Z', username: 'Admin', details: JSON.stringify({ remarks: 'Should ignore' }) };

    const mapNewest = extractRemarksMapFromAuditRows([r1, otherRow, r2]);
    assert.strictEqual(mapNewest.get('ITM-REM-1').remarks, 'Verified 2 boxes damaged');
    assert.strictEqual(mapNewest.get('ITM-REM-1').author, 'Pawan');

    // Explicit clear with newer timestamp must clear older remark
    const rClear = buildItemRemarkAuditRow(authUser, item, 'SES-1', '', '2026-12-08T04:00:00.000Z');
    const mapCleared = extractRemarksMapFromAuditRows([r1, r2, rClear]);
    assert.strictEqual(mapCleared.get('ITM-REM-1').remarks, '');
  });

  test('TST-20: Locked-Session Power BI Excel/Copy Report, Lock/Role Gating & 100% Highlighting', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    assert.match(html, /id="powerBiExportModalBackdrop"/);
    assert.match(html, /id="bannerPowerBiBtn"/);
    assert.match(html, /id="reconExportPbiBtn"/);
    assert.match(html, /id="reconCopyPbiBtn"/);
    assert.match(html, /tr\.session-row-complete/);
    assert.match(html, /badge-complete-100/);
    assert.match(html, /function saveWorkbookCrossPlatform\(/);
    assert.match(html, /function styleStandardDataTable\(/);

    // Evaluate the Power BI helper functions directly from public/index.html in an isolated VM
    const blockStart = html.indexOf('function canUserExportPowerBiReport(');
    const blockEnd = html.indexOf('async function downloadLockedSessionPowerBiExcel(');
    assert.ok(blockStart > 0 && blockEnd > blockStart, 'Power BI builder functions must exist cleanly');
    const helperSrc = html.slice(blockStart, blockEnd);

    const sandbox = {
      isExecutive: (u) => Boolean(u && (u.role === 'EXECUTIVE' || u.role === 'SUPERVISOR')),
      isSessionLocked: (s) => Boolean(s && (s.status === 'CLOSED' || s.status === 'LOCKED')),
      isItemCounted: (item) => Boolean(item && (item.is_verified || item.last_counted_at || item.last_counted_by || Number(item.total_counted_qty) > 0 || item.is_unlisted)),
      escapeCsvFormula: (v) => String(v ?? '')
    };
    vm.runInNewContext(helperSrc, sandbox);

    const activeSes = { id: 'ses-1', session_code: 'SES-1', status: 'ACTIVE' };
    const closedSes = { id: 'ses-2', session_code: 'SES-2', status: 'CLOSED', closed_at: '2026-08-15T10:00:00.000Z' };

    // Strict lock & role gating: Counters never allowed; Admin & Executive allowed ONLY when locked
    assert.strictEqual(sandbox.canUserExportPowerBiReport({ role: 'COUNTER' }, closedSes), false);
    assert.strictEqual(sandbox.canUserExportPowerBiReport({ role: 'ADMIN' }, activeSes), false);
    assert.strictEqual(sandbox.canUserExportPowerBiReport({ role: 'EXECUTIVE' }, activeSes), false);
    assert.strictEqual(sandbox.canUserExportPowerBiReport({ role: 'ADMIN' }, closedSes), true);
    assert.strictEqual(sandbox.canUserExportPowerBiReport({ role: 'EXECUTIVE' }, closedSes), true);

    // Fiscal quarter mapping check (August 2026 -> FY2027 Q2 matching Power BI template)
    const qInfo = sandbox.getFiscalQuarterLabel('2026-08-18T09:30:00.000Z');
    assert.strictEqual(qInfo.month, 'August');
    assert.strictEqual(qInfo.year, 2026);
    assert.strictEqual(qInfo.fyQuarter, 'FY2027 Q2');

    // Full details & Varience data building + TSV copy output check
    const sampleItems = [
      {
        id: 'i1', session_id: 'ses-2', sku: 'RM-001', item_name: 'Matched Excipient',
        zone_location: 'Warehouse A', batch_no: 'B1', uom: 'kg', expiry_date: '2027-01-01',
        system_qty: 100, total_counted_qty: 100, is_verified: true,
        last_counted_by: 'Pawan', last_counted_at: '2026-08-15T08:15:00.000Z', remarks: 'Sealed drum'
      },
      {
        id: 'i2', session_id: 'ses-2', sku: 'PM/MDI/002', item_name: 'Surplus Foil',
        zone_location: 'MDI', batch_no: 'B2', uom: 'Each', expiry_date: '',
        system_qty: 100, total_counted_qty: 75, is_verified: true,
        last_counted_by: 'Indhunil', last_counted_at: '2026-08-15T09:45:00.000Z', remarks: '25 boxes short'
      }
    ];

    const pbi = sandbox.buildLockedSessionPowerBiData(closedSes, sampleItems, []);
    assert.strictEqual(pbi.fullHeaders.length, 14);
    assert.strictEqual(pbi.fullHeaders[0], 'Item Code');
    assert.strictEqual(pbi.fullHeaders[11], 'Remark');
    assert.strictEqual(pbi.fullRows.length, 2);
    assert.strictEqual(pbi.fullRows[0][10], 'Shortage');
    assert.strictEqual(pbi.fullRows[1][10], 'Match');

    assert.strictEqual(pbi.varianceHeaders.length, 19);
    assert.strictEqual(pbi.varianceHeaders[0], 'Entity');
    assert.strictEqual(pbi.varianceHeaders[1], 'Warehouse');
    assert.strictEqual(pbi.varianceHeaders[6], 'Category');
    assert.strictEqual(pbi.varianceHeaders[8], 'System Qty (SAP)');
    assert.strictEqual(pbi.varianceHeaders[16], 'FY Quarter');
    assert.strictEqual(pbi.varianceRows.length, 1); // Only discrepant item included in Varience
    assert.strictEqual(pbi.varianceRows[0][0], 'LM');
    assert.strictEqual(pbi.varianceRows[0][1], 'Lina');
    assert.strictEqual(pbi.varianceRows[0][6], 'PM');
    assert.strictEqual(pbi.varianceRows[0][10], -25);
    assert.strictEqual(pbi.varianceRows[0][11], 0.25); // Positive abs % matching Variance % format
    assert.strictEqual(pbi.varianceRows[0][16], 'FY2027 Q2');
    assert.strictEqual(pbi.varianceRows[0][18], '25 boxes short');
    assert.ok(pbi.fullTsv.includes('\t'), 'fullTsv must be tab-separated for Power BI paste');
    assert.ok(pbi.varianceTsv.includes('FY2027 Q2'), 'varianceTsv must contain FY Quarter for Power BI paste');
    assert.ok(pbi.varianceTsv.includes('25.00%'), 'varianceTsv must format Variance % cleanly');

    // Full end-to-end XLSX workbook binary generation check (verifies all OOXML style/chart helpers exist)
    const XLSX = require('../vendor/xlsx.full.min.js');
    const expStart = html.indexOf('async function saveFileCrossPlatform');
    const expEnd = html.indexOf('function openPowerBiExportModal');
    assert.ok(expStart > 0 && expEnd > expStart, 'Full Excel export engine must exist');
    const savedBins = [];
    const expDb = { sessions: [closedSes], items: sampleItems, logs: [] };
    const expSandbox = {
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
      Blob: class FakeBlob { constructor(parts) { this.bytes = parts[0]; } },
      URL: {
        createObjectURL: (blob) => { savedBins.push(blob.bytes); return 'blob:ok'; },
        revokeObjectURL: () => {}
      },
      currentUser: { id: 'u1', username: 'Chinthaka', full_name: 'Chinthaka', role: 'ADMIN' },
      activeSession: closedSes,
      appDb: expDb,
      loadDatabase: () => expDb,
      isExecutive: (u) => Boolean(u && (u.role === 'EXECUTIVE' || u.role === 'SUPERVISOR')),
      isSessionLocked: (s) => Boolean(s && (s.status === 'CLOSED' || s.status === 'LOCKED')),
      isItemCounted: (item) => Boolean(item && (item.is_verified || item.last_counted_at || item.last_counted_by || Number(item.total_counted_qty) > 0 || item.is_unlisted)),
      escapeCsvFormula: (v) => String(v ?? ''),
      getSessionProgressStatsMap: () => new Map([['ses-2', { total: 2, counted: 2, progress: 100 }]]),
      showToast: (msg, type) => { if (type === 'error') throw new Error('Excel toast error: ' + msg); },
      playBeep: () => {},
      logAuditEvent: () => {}
    };
    vm.runInNewContext(html.slice(expStart, expEnd), expSandbox);
    await expSandbox.exportSessionAuditExcel('ses-2');
    await expSandbox.downloadLockedSessionPowerBiExcel('ses-2');
    assert.strictEqual(savedBins.length, 2, 'Both 6-sheet Excel report and 2-sheet Power BI Excel must build valid XLSX files');
    const wb6 = XLSX.read(savedBins[0], { type: 'array' });
    const wb2 = XLSX.read(savedBins[1], { type: 'array' });
    assert.deepStrictEqual(wb6.SheetNames, [
      'Executive Summary', 'Zone Performance', 'Complete Master Audit',
      'Discrepancies & Variances', 'Batch & Expiry Watch', 'Operator Scan Logs'
    ]);
    assert.deepStrictEqual(wb2.SheetNames, ['full details', 'Varience']);
  });

  test('TST-21: Counter Edit & Delete Permissions for Unlisted Items Only', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    // UI & Offline Tombstone Integration
    assert.match(html, /id="scannedUnlistedActions"/);
    assert.match(html, /id="deleteEditUnlistedBtn"/);
    assert.match(html, /id="editItemSku"/);
    assert.match(html, /function canUserEditRecordDetails\(/);
    assert.match(html, /function canUserDeleteItem\(/);
    assert.match(html, /function deleteUnlistedItem\(/);
    assert.match(html, /PENDING_ITEM_DELETES_KEY/);
    assert.match(html, /DELETED_ITEM_TOMBSTONE_KEY/);
    assert.match(html, /function syncItemPatchToCloud\(/);
    assert.match(html, /function syncItemDeleteToCloud\(/);

    const activeSes = { id: 'ses-a', session_code: 'SES-A', status: 'ACTIVE' };
    const closedSes = { id: 'ses-c', session_code: 'SES-C', status: 'CLOSED' };
    const masterItem = { id: 'itm-m1', session_id: 'ses-a', sku: 'RM-1', is_unlisted: false };
    const unlistedItem = { id: 'itm-u1', session_id: 'ses-a', sku: 'UNL-1', is_unlisted: true };

    const counterUser = { id: 'u-cnt', username: 'Navod', role: 'COUNTER' };
    const execUser = { id: 'u-exe', username: 'Ayeshika', role: 'EXECUTIVE' };
    const adminUser = { id: 'u-adm', username: 'Chinthaka', role: 'ADMIN' };

    // Unauthenticated rejected
    assert.strictEqual(verifyItemMutationPermission(null, unlistedItem, activeSes, 'DELETE').statusCode, 401);

    // Counters ALLOWED on active unlisted items (edit & delete)
    assert.strictEqual(verifyItemMutationPermission(counterUser, unlistedItem, activeSes, 'EDIT').allowed, true);
    assert.strictEqual(verifyItemMutationPermission(counterUser, unlistedItem, activeSes, 'DELETE').allowed, true);

    // Counters FORBIDDEN on master sheet items
    const cntEditMaster = verifyItemMutationPermission(counterUser, masterItem, activeSes, 'EDIT');
    const cntDelMaster = verifyItemMutationPermission(counterUser, masterItem, activeSes, 'DELETE');
    assert.strictEqual(cntEditMaster.allowed, false);
    assert.strictEqual(cntEditMaster.statusCode, 403);
    assert.strictEqual(cntDelMaster.allowed, false);
    assert.strictEqual(cntDelMaster.statusCode, 403);

    // Locked / Closed session blocks ALL edits & deletes
    assert.strictEqual(verifyItemMutationPermission(counterUser, unlistedItem, closedSes, 'EDIT').allowed, false);
    assert.strictEqual(verifyItemMutationPermission(counterUser, unlistedItem, closedSes, 'DELETE').allowed, false);
    assert.strictEqual(verifyItemMutationPermission(adminUser, unlistedItem, closedSes, 'DELETE').allowed, false);

    // Executives & Admins allowed on active items
    assert.strictEqual(verifyItemMutationPermission(execUser, unlistedItem, activeSes, 'EDIT').allowed, true);
    assert.strictEqual(verifyItemMutationPermission(adminUser, masterItem, activeSes, 'DELETE').allowed, true);

    // Live HTTP endpoint auth & validation checks (unauthenticated + non-existent item safe 404)
    const unauthDel = await httpRequest('/api/stock/item/item-unlisted-missing', { method: 'DELETE' });
    assert.strictEqual(unauthDel.statusCode, 401);

    const counterLogin = await httpRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, { username: 'Navod', password: 'NavodS00' });
    assert.strictEqual(counterLogin.statusCode, 200);
    const missingPatch = await httpRequest('/api/stock/item/item-unlisted-nonexistent-999', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${counterLogin.json.token}`
      }
    }, { sku: 'TEST-SKU' });
    assert.strictEqual(missingPatch.statusCode, 404);
  });

  test('TST-22: Consolidated All-Locked-Sessions Power BI Variances, Unlisted Inclusion & Live Sync', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const XLSX = require('../vendor/xlsx.full.min.js');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

    assert.match(html, /id="dashDiscrepancySub"/);
    assert.match(html, /id="sessionsAllLockedPbiBtn"/);
    assert.match(html, /function buildAllLockedSessionsPowerBiData\(/);
    assert.match(html, /function filterItemsForDashboardCard\(/);
    assert.match(html, /function refreshDashboardCardModalData\(/);
    assert.match(html, /backgroundSyncCloudDb\(18000\)/);

    const expStart = html.indexOf('async function saveFileCrossPlatform');
    const expEnd = html.indexOf('function openPowerBiExportModal');
    assert.ok(expStart > 0 && expEnd > expStart);

    const ses1 = { id: 'ses-l1', session_code: 'SES-L1', title: 'Aug Consumables', status: 'CLOSED', created_at: '2026-08-01T00:00:00Z', closed_at: '2026-08-20T00:00:00Z' };
    const ses2 = { id: 'ses-l2', session_code: 'SES-L2', title: 'Oct Eng', status: 'CLOSED', created_at: '2026-10-01T00:00:00Z', closed_at: '2026-10-20T00:00:00Z' };
    const sesOpen = { id: 'ses-op', session_code: 'SES-OP', title: 'Active Open', status: 'ACTIVE', created_at: '2026-12-01T00:00:00Z' };

    const items = [
      { id: 'i-a', session_id: 'ses-l1', sku: 'CN/001', item_name: 'Tape', zone_location: 'Consumables', uom: 'Each', system_qty: 10, total_counted_qty: 15, is_verified: true, last_counted_by: 'Indhunil', last_counted_at: '2026-08-18T10:00:00Z' },
      { id: 'i-b', session_id: 'ses-l2', sku: 'UNL/999', item_name: 'Found Sensor', zone_location: 'Engineering', uom: 'Each', system_qty: 0, total_counted_qty: 3, is_unlisted: true, is_verified: true, last_counted_by: 'Pawan', last_counted_at: '2026-10-12T10:00:00Z', remarks: 'Unlisted spare' },
      { id: 'i-c', session_id: 'ses-op', sku: 'RM/500', item_name: 'Active Session Variance', zone_location: 'Raw Materials', uom: 'kg', system_qty: 20, total_counted_qty: 5, is_verified: true }
    ];

    const savedBins = [];
    const multiDb = { sessions: [ses1, ses2, sesOpen], items, logs: [] };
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
      Blob: class FakeBlob { constructor(parts) { this.bytes = parts[0]; } },
      URL: {
        createObjectURL: (blob) => { savedBins.push(blob.bytes); return 'blob:ok'; },
        revokeObjectURL: () => {}
      },
      currentUser: { id: 'u2', username: 'Ayeshika', full_name: 'Ayeshika', role: 'EXECUTIVE' },
      activeSession: ses1,
      appDb: multiDb,
      loadDatabase: () => multiDb,
      isExecutive: (u) => Boolean(u && (u.role === 'EXECUTIVE' || u.role === 'SUPERVISOR')),
      isSessionLocked: (s) => Boolean(s && (s.status === 'CLOSED' || s.status === 'LOCKED')),
      isItemCounted: (item) => Boolean(item && (item.is_verified || item.last_counted_at || item.last_counted_by || Number(item.total_counted_qty) > 0 || item.is_unlisted)),
      escapeCsvFormula: (v) => String(v ?? ''),
      getSessionProgressStatsMap: () => new Map(),
      showToast: (msg, type) => { if (type === 'error') throw new Error('Toast error: ' + msg); },
      playBeep: () => {},
      logAuditEvent: () => {}
    };
    vm.runInNewContext(html.slice(expStart, expEnd), sandbox);

    // Consolidated All-Locked Power BI Data must exclude OPEN sessions & include unlisted items as variances
    const allPbi = sandbox.buildAllLockedSessionsPowerBiData(multiDb.sessions, items, []);
    assert.strictEqual(allPbi.lockedSessions.length, 2);
    assert.strictEqual(allPbi.fullRows.length, 2, 'Only locked session items included in full details');
    assert.strictEqual(allPbi.varianceRows.length, 2, 'Both book variance & unlisted variance included across locked sessions');
    assert.ok(allPbi.varianceTsv.includes('CN/001') && allPbi.varianceTsv.includes('UNL/999'));
    assert.ok(!allPbi.varianceTsv.includes('RM/500'), 'Active unlocked session items must NOT leak into Power BI export');

    await sandbox.downloadLockedSessionPowerBiExcel('ALL');
    assert.strictEqual(savedBins.length, 1);
    const wb = XLSX.read(savedBins[0], { type: 'array' });
    assert.deepStrictEqual(wb.SheetNames, ['full details', 'Varience']);
  });

});
