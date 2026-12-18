/**
 * Lina Manufacturing · Enterprise Stock Verification Cloud
 * Vercel Serverless Function API Entrypoint
 * 
 * Powered by Supabase Cloud PostgreSQL with Authoritative Security Kernel
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load local .env fallback BEFORE requiring security kernel so SESSION_SECRET / SUPABASE_SECRET_KEY are visible
try {
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split(/\r?\n/).forEach(line => {
      line = line.trim();
      if (!line || line.startsWith('#')) return;
      const idx = line.indexOf('=');
      if (idx !== -1) {
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[key]) process.env[key] = val;
      }
    });
  }
} catch (_) { }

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
} = require('../lib/security');
const {
  isSessionFirstCountFrozen,
  isStrictBlindMode,
  sanitizeReconciliationCaseForRole,
  sanitizeCountEntryForRole,
  buildMyRecountTasksForUser
} = require('../lib/reconciliation');
const {
  createReconciliationStore,
  handleReconciliationRequest,
  normalizeSessionRow,
  normalizeCaseRow,
  normalizeEntryRow,
  isSupabaseMissingSchema
} = require('../lib/reconciliation_service');

const SKIP_SUPABASE = process.env.SKIP_SUPABASE === 'true';
const SUPABASE_URL = SKIP_SUPABASE ? '' : (process.env.SUPABASE_URL || '');
const SUPABASE_SECRET_KEY = SKIP_SUPABASE ? '' : (process.env.SUPABASE_SECRET_KEY || '');
const SUPABASE_PUBLISHABLE_KEY = SKIP_SUPABASE ? '' : (process.env.SUPABASE_PUBLISHABLE_KEY || '');

let SUPABASE_HOST = '';
try {
  SUPABASE_HOST = new URL(SUPABASE_URL).hostname;
} catch (_) { }

// Active Soft Holds Registry for Concurrent Item Counting (auto-expires in 90 seconds)
const activeItemHolds = new Map();

function cleanExpiredHolds() {
  const now = Date.now();
  for (const [itemId, hold] of activeItemHolds.entries()) {
    if (hold.expiresAt <= now) {
      activeItemHolds.delete(itemId);
    }
  }
}

const SUPABASE_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16 });

function supabaseRequest(endpointPath, method = 'GET', data = null, extraHeaders = {}) {
  if (!SUPABASE_HOST || !SUPABASE_SECRET_KEY) return Promise.resolve(null);

  return new Promise((resolve) => {
    const reqOptions = {
      hostname: SUPABASE_HOST,
      path: '/rest/v1/' + endpointPath,
      method: method,
      agent: SUPABASE_HTTPS_AGENT,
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
      logSecurityEvent('SUPABASE_REQUEST_ERROR', err.message, null, { endpoint: endpointPath });
      resolve(null);
    });

    if (data) req.write(JSON.stringify(data));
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

// Seed Users with pre-hashed PBKDF2 credentials (Zero plaintext fallback credentials)
const SECURE_SEEDED_USERS = [
  {
    id: 'u-admin',
    username: 'Chinthaka',
    full_name: 'Central Admin',
    role: 'ADMIN',
    password_salt: '62110c36ea51bb8f9c142319e11f5bd9',
    password_hash: 'pbkdf2$edb40df19185e1bf38de553226cb06460f0c2f4351fec585ff2f7d8c5b43b770', // admin123
    is_active: true
  },
  {
    id: 'u-sup',
    username: 'Ayeshika',
    full_name: 'Ayeshika Kumari',
    role: 'EXECUTIVE',
    password_salt: '2543f414bc50663be86cbc8a185928f6',
    password_hash: 'pbkdf2$51398bcf3c18e994eb4488e6d1d1500429e168dde0b8d9519ed77f13b941b39f', // super123
    is_active: true
  },
  {
    id: 'u-c1',
    username: 'Navod',
    full_name: 'Navod Sanjana',
    role: 'COUNTER',
    password_salt: 'd7ebd06977f615f3ab7da90a17d5f6ab',
    password_hash: 'pbkdf2$a92990a77ffa1b001b0c392f751ec9f79472aca49fe575138763ff7d3d60d82d', // NavodS00
    is_active: true
  },
  {
    id: 'u-c2',
    username: 'Pawan',
    full_name: 'Pawan Munasinghe',
    role: 'COUNTER',
    password_salt: '2e6edaad57aadd3d5f745ff9e4bc4c16',
    password_hash: 'pbkdf2$65a2f27042eadb048f8dd0421ee59965b0f34f60fa5af01be0e903a3a707e294', // PawanM12
    is_active: true
  },
  {
    id: 'u-indunil',
    username: 'Indunil',
    full_name: 'Indunil Buddhika',
    role: 'COUNTER',
    password_salt: '4b2e4da5bb01817af14f3f39d7806127',
    password_hash: 'pbkdf2$d3e01b882668eae7f9897668bdeb6d4bb04cafb62275ba913cf99575b7ae2c59', // InduB09
    is_active: true
  },
  {
    id: 'u-nethinu',
    username: 'nethinu',
    full_name: 'Methinu',
    role: 'COUNTER',
    password_salt: '9893fdbd98261d7312edc79ee52a7915',
    password_hash: 'pbkdf2$d520e7437f1c7d166f24b63383c645f9e44598e3538b15f837c5bc6692e19f17', // Methinu67
    is_active: true
  },
  {
    id: 'u-avishka',
    username: 'avishka',
    full_name: 'Avishka',
    role: 'COUNTER',
    password_salt: 'b2fdf21a811967374a8fc754ef9a69a3',
    password_hash: 'pbkdf2$9f63174e9fd3a40c80cdb3b4a2c2e69e3e28496810ddde481a70daee97a5a3c9', // Avishka2787
    is_active: true
  },
  {
    id: 'u-arulraj',
    username: 'arulraj',
    full_name: 'Arul',
    role: 'COUNTER',
    password_salt: '65e177b1b70b1411d3e5340767dbb873',
    password_hash: 'pbkdf2$fa2d4965f6121465e17499bbd5f87c644f7704e270817f4bbcd1c65aef77e9e6', // Arul2255
    is_active: true
  },
  {
    id: 'u-samith',
    username: 'Samith',
    full_name: 'Samith Priyakelum',
    role: 'EXECUTIVE',
    password_salt: 'af268a4fa011992ad5d18f6562024fc0',
    password_hash: 'pbkdf2$80679663691a6f351496f5e37c72056a5aaf32a5e4c8acae460eca835f6398ec', // Samith1223
    is_active: true
  },
  {
    id: 'u-indika',
    username: 'Indika',
    full_name: 'Indika Ruwansiri',
    role: 'EXECUTIVE',
    password_salt: 'ae9b61d267ac28e818ae132670a9720d',
    password_hash: 'pbkdf2$22d8ebc020d9fa324059d65bab259a70bf720301212da5a5e8ec26ecf4697a31', // Indika1556
    is_active: true
  },
  {
    id: 'u-tenith',
    username: 'Tenith',
    full_name: 'Tenith',
    role: 'COUNTER',
    password_salt: '2e67d415484d4208f463ac101036c8d7',
    password_hash: 'pbkdf2$afe342886784e0ad0d81e33194c414a6209bfa5e50e2366bdcd098202c053072', // Tenith9911
    is_active: true
  },
  {
    id: 'u-enosh',
    username: 'Enosh',
    full_name: 'Enosh',
    role: 'COUNTER',
    password_salt: '6a70c87237585a15b4ea2bc2864c3583',
    password_hash: 'pbkdf2$a01b3ae23202ba3eefd7ca1e2a4470940b285f4155c6954e12109315e6ed3c8e', // Enosh8998
    is_active: true
  }
];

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

function parseBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') {
      return resolve(req.body);
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (_) {
        resolve({});
      }
    });
  });
}

const reconStore = createReconciliationStore({
  supabaseRequest,
  supabaseRequestAll,
  sqliteDb: null,
  hasSupabase: () => Boolean(SUPABASE_HOST && SUPABASE_SECRET_KEY)
});

module.exports = async function handler(req, res) {
  const clientIp = req.socket?.remoteAddress || req.headers['x-forwarded-for'] || '127.0.0.1';
  const reqUrl = (req.url || '').split('?')[0];
  const reqMethod = (req.method || 'GET').toUpperCase();

  // 1. Enforce HTTPS in Production Deployments
  const proto = req.headers['x-forwarded-proto'];
  if (proto === 'http' && process.env.NODE_ENV === 'production') {
    const secureUrl = `https://${req.headers.host}${req.url}`;
    res.writeHead(301, { 'Location': secureUrl });
    return res.end();
  }

  function sendJson(statusCode, data, extraHeaders = {}) {
    const headers = getSecurityHeaders({
      'Access-Control-Allow-Origin': req.headers.origin || '*',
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
        return sendJson(400, { error: 'Malicious query parameter detected. Request rejected by security filter.' });
      }
    }
  } catch (_) { }

  if (reqMethod === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400'
    });
    return res.end();
  }

  // 2. Static App Shell & Asset Streaming Handlers (Zero-failure serving on Vercel)
  if (reqUrl === '/' || reqUrl === '/index.html' || reqUrl === '' || reqUrl === '/Stock_Count_System_V5.html') {
    const candidatePaths = [
      path.join(__dirname, '..', 'public', 'index.html'),
      path.join(__dirname, '..', 'index.html'),
      path.join(__dirname, '..', 'Stock_Count_System_V5.html')
    ];
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(p));
      }
    }
  }

  if (reqUrl === '/favicon.ico') {
    const logoCandidate = [
      path.join(__dirname, '..', 'public', 'lina-logo.png'),
      path.join(__dirname, '..', 'lina-logo.png')
    ];
    for (const p of logoCandidate) {
      if (fs.existsSync(p)) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(p));
      }
    }
    res.writeHead(204);
    return res.end();
  }

  if (reqUrl === '/sw.js' || reqUrl.endsWith('/sw.js')) {
    const swCandidate = [
      path.join(__dirname, '..', 'public', 'sw.js'),
      path.join(__dirname, '..', 'sw.js')
    ];
    for (const swPath of swCandidate) {
      if (fs.existsSync(swPath)) {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Service-Worker-Allowed': '/',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(swPath));
      }
    }
  }

  if (reqUrl === '/manifest.webmanifest' || reqUrl.endsWith('/manifest.webmanifest') || reqUrl === '/manifest.json' || reqUrl.endsWith('/manifest.json')) {
    const mfCandidate = [
      path.join(__dirname, '..', 'public', 'manifest.json'),
      path.join(__dirname, '..', 'manifest.json')
    ];
    for (const mfPath of mfCandidate) {
      if (fs.existsSync(mfPath)) {
        res.writeHead(200, {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache'
        });
        return res.end(fs.readFileSync(mfPath));
      }
    }
  }

  if (reqUrl === '/lina-logo.png' || reqUrl.endsWith('/lina-logo.png')) {
    const logoCandidate = [
      path.join(__dirname, '..', 'public', 'lina-logo.png'),
      path.join(__dirname, '..', 'lina-logo.png')
    ];
    for (const logoPath of logoCandidate) {
      if (fs.existsSync(logoPath)) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(logoPath));
      }
    }
  }

  if (reqUrl === '/lina-stock-count.apk' || reqUrl.endsWith('/lina-stock-count.apk')) {
    const apkCandidate = [
      path.join(__dirname, '..', 'public', 'lina-stock-count.apk'),
      path.join(__dirname, '..', 'lina-stock-count.apk')
    ];
    for (const apkPath of apkCandidate) {
      if (fs.existsSync(apkPath)) {
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="lina-stock-count.apk"',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(apkPath));
      }
    }
  }

  if (reqUrl.startsWith('/vendor/') || reqUrl.startsWith('/assets/')) {
    const assetCandidate = [
      path.join(__dirname, '..', 'public', reqUrl),
      path.join(__dirname, '..', reqUrl)
    ];
    for (const target of assetCandidate) {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        const mimeTypes = {
          '.js': 'application/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.svg': 'image/svg+xml',
          '.json': 'application/json'
        };
        res.writeHead(200, {
          'Content-Type': mimeTypes[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(fs.readFileSync(target));
      }
    }
  }

  // 3. API Endpoints Abuse Defense & Anti-Bot Firewall
  if (reqUrl.startsWith('/api/')) {
    const botCheck = isMaliciousBotOrScraper(req);
    if (botCheck.isBot) {
      logSecurityEvent('ABUSE_BOT_DETECTED', botCheck.reason, req);
      return sendJson(403, { error: 'Access Denied: Automated scraping or malicious traffic pattern detected' });
    }

    const apiLimit = generalApiLimiter.isAllowed(clientIp);
    if (!apiLimit.allowed) {
      logSecurityEvent('RATE_LIMIT_EXCEEDED', `General API limit exceeded by ${clientIp}`, req);
      return sendJson(429, {
        error: 'Too many requests. Please slow down.',
        retryAfter: apiLimit.retryAfter
      }, { 'Retry-After': String(apiLimit.retryAfter) });
    }
  }

  // --------------------------------------------------------------------------
  // API Route: Version & Update Check (Public, No-Store)
  // --------------------------------------------------------------------------
  const SYSTEM_APP_VERSION = '5.10.0';
  const SYSTEM_BUILD_DATE = '2026-12-17';
  if (reqUrl.endsWith('/api/version') || reqUrl === '/api/version') {
    return sendJson(200, {
      version: SYSTEM_APP_VERSION,
      build: SYSTEM_BUILD_DATE,
      notes: 'Reconciliation & Blind Recount Workflow, Append-Only Count Entries, Case Governance, Power BI Reconciliation Export & Audit Compliance'
    }, { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  }

  // --------------------------------------------------------------------------
  // API Route: Health & Diagnostics
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/health') || reqUrl === '/api/health') {
    return sendJson(200, {
      status: 'UP',
      version: SYSTEM_APP_VERSION,
      build: SYSTEM_BUILD_DATE,
      service: 'Lina Enterprise Stock Verification Cloud (Vercel Serverless)',
      timestamp: new Date().toISOString(),
      security: {
        pbkdf2: true,
        sessionExpiry: '8h-hard-2h-idle',
        rateLimiting: true,
        antiBotProtection: true,
        idorProtection: true,
        httpsEnforced: true,
        noPlaintextFallbacks: true
      },
      cloud: {
        provider: 'Supabase Cloud PostgreSQL',
        status: SUPABASE_HOST && SUPABASE_SECRET_KEY ? 'CONNECTED' : 'DISCONNECTED'
      }
    });
  }

  // --------------------------------------------------------------------------
  // API Route: Supabase Public Config
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/supabase/config')) {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Authentication required to retrieve cloud connection parameters' });
    }
    return sendJson(200, {
      supabaseUrl: SUPABASE_URL,
      publishableKey: SUPABASE_PUBLISHABLE_KEY
    });
  }

  // --------------------------------------------------------------------------
  // API Route: Authentication Login (Protected with Lockout Rate Limiter)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/auth/login') && reqMethod === 'POST') {
    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      return sendJson(400, { error: 'Malicious payload detected' });
    }

    const rawUsername = typeof body.username === 'string' ? body.username.trim() : '';
    const rawPassword = typeof body.password === 'string' ? body.password.trim() : '';

    if (checkMaliciousInput(rawUsername) || checkMaliciousInput(rawPassword)) {
      logSecurityEvent('INJECTION_ATTEMPT', `Malicious SQL/Command input from IP: ${clientIp}`, req, { username: rawUsername });
      return sendJson(400, { error: 'Malicious input detected. Request rejected by security filter.' });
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

    // Rate Limiting & Lockout Check
    const lockCheck = checkLoginRateLimit(clientIp, username);
    if (lockCheck.locked) {
      logSecurityEvent('AUTH_LOCKOUT', `Brute-force lockout active for user: ${username} from ${clientIp}`, req);
      return sendJson(429, {
        error: lockCheck.error,
        retryAfter: lockCheck.retryAfter
      }, { 'Retry-After': String(lockCheck.retryAfter) });
    }

    let user = null;
    let isValid = false;

    // 1. Query live Supabase database
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const canonical = username.trim();
      const sbRes = await supabaseRequest(`stock_users?or=(username.ilike.${encodeURIComponent(canonical)},full_name.ilike.${encodeURIComponent(canonical)})&select=*`);
      if (sbRes && sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
        user = sbRes.data[0];
        if (!user.is_active) {
          logSecurityEvent('AUTH_INACTIVE_LOGIN', `Login attempted on deactivated account: ${username}`, req);
          return sendJson(401, { error: 'Account is deactivated. Contact Administrator.' });
        }
        isValid = await verifyPasswordPbkdf2(password, user.password_salt, user.password_hash);
      }
    }

    // 2. Cryptographic Offline Seed Fallback (Evaluates pre-hashed PBKDF2 only, NO plaintext comparisons)
    if (!user && !isValid) {
      const uLower = username.toLowerCase();
      const seedUser = SECURE_SEEDED_USERS.find(s => s.username.toLowerCase() === uLower || (s.full_name && s.full_name.toLowerCase() === uLower));
      if (seedUser) {
        const seedValid = await verifyPasswordPbkdf2(password, seedUser.password_salt, seedUser.password_hash);
        if (seedValid) {
          user = { ...seedUser };
          isValid = true;
        }
      }
    }

    if (!user || !isValid) {
      const failureStats = recordLoginFailure(clientIp, username);
      logSecurityEvent('AUTH_FAILURE', `Invalid credentials for user: ${username} from IP: ${clientIp}`, req, {
        attempts: failureStats.attempts,
        remaining: failureStats.remaining
      });

      if (failureStats.locked) {
        return sendJson(429, {
          error: 'Account locked due to excessive failed attempts. Please retry in 900 seconds.',
          retryAfter: 900
        }, { 'Retry-After': '900' });
      }

      return sendJson(401, {
        error: failureStats.remaining > 0
          ? `Invalid credentials. ${failureStats.remaining} attempt(s) remaining.`
          : 'Account locked due to excessive failed attempts.',
        attemptsRemaining: failureStats.remaining
      });
    }

    // Successful Login
    recordLoginSuccess(clientIp, username);
    const token = signSessionToken(user);
    const cookieHeader = `LINA_AUTH_SESSION=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800; Secure`;

    logSecurityEvent('AUTH_SUCCESS', `User ${user.username} (${user.role}) authenticated successfully`, req);

    return sendJson(200, {
      success: true,
      token,
      user: sanitizeUser(user)
    }, { 'Set-Cookie': cookieHeader });
  }

  // --------------------------------------------------------------------------
  // API Route: Session Check
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/auth/session') && reqMethod === 'GET') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { authenticated: false, error: 'Session expired or invalid' });
    }
    return sendJson(200, { authenticated: true, user: sanitizeUser(authUser) });
  }

  // --------------------------------------------------------------------------
  // API Route: Logout
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/auth/logout') && reqMethod === 'POST') {
    const cookies = parseCookies(req);
    const authHeader = req.headers['authorization'] || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieToken = cookies['LINA_AUTH_SESSION'] || '';
    const token = bearerToken || cookieToken;
    if (token) {
      revokeSessionToken(token);
    }
    logSecurityEvent('AUTH_LOGOUT', 'User logged out and session revoked', req);
    const shouldClearCookie = !bearerToken || !cookieToken || bearerToken === cookieToken;
    return sendJson(200, { success: true }, shouldClearCookie ? {
      'Set-Cookie': 'LINA_AUTH_SESSION=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure'
    } : {});
  }

  // --------------------------------------------------------------------------
  // API Route: Stock Database Fetch (Protected + Anti-Scraping Rate Limited)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/stock/db') && reqMethod === 'GET') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required' });
    }

    const scrapeCheck = dataScrapingLimiter.isAllowed(authUser.id || clientIp);
    if (!scrapeCheck.allowed) {
      logSecurityEvent('ABUSE_DATA_SCRAPE_EXCEEDED', `Bulk data export rate limit exceeded by ${authUser.username}`, req);
      return sendJson(429, { error: 'Data query rate limit exceeded. Please wait before refreshing.', retryAfter: scrapeCheck.retryAfter }, { 'Retry-After': String(scrapeCheck.retryAfter) });
    }

    const isLiteMode = parsedUrl && parsedUrl.searchParams.get('lite') === '1';
    const isAdminUser = authUser.role === 'ADMIN';
    const isLockedStatus = (st) => st === 'CLOSED' || st === 'LOCKED';

    let usersRes, sesRes, itemsRes, logsRes, auditRes, remarksRes, casesRes, entriesRes;
    let preNormalizedSessions = null;
    if (isLiteMode) {
      // Fast initial dashboard load: fetch users + sessions first, then relevant active session items, logs & remarks
      [usersRes, sesRes] = await Promise.all([
        supabaseRequestAll('stock_users?select=id,username,full_name,role,is_active,created_at&order=id.asc'),
        supabaseRequestAll('count_sessions?select=*&order=created_at.desc,id.asc')
      ]);
      preNormalizedSessions = (sesRes && sesRes.data ? sesRes.data : []).map(normalizeSessionRow);
      // Filter active sessions BEFORE slicing so Counters assigned to >2 sessions or older active sessions load every assigned session on ?lite=1
      const activePool = preNormalizedSessions.filter(s => {
        if (isLockedStatus(s.status)) return false;
        if (authUser.role === 'COUNTER') return isCounterAssignedToSession(authUser, s);
        return true;
      });
      const activeIds = (authUser.role === 'COUNTER' ? activePool : activePool.slice(0, 6)).map(s => s.id);
      const targetIds = activeIds.length > 0
        ? activeIds
        : (authUser.role === 'COUNTER' ? [] : preNormalizedSessions.slice(0, 1).map(s => s.id));
      const inList = targetIds.map(id => encodeURIComponent(id)).join(',');
      const uidEnc = encodeURIComponent(authUser.id);
      const orFilter = `(assigned_to_user_id.eq.${uidEnc},assigned_to_user_ids.cs.${encodeURIComponent(JSON.stringify([String(authUser.id)]))})`;
      const casesQuery = authUser.role === 'COUNTER'
        ? `reconciliation_cases?or=${orFilter}&select=*&order=updated_at.desc,id.asc`
        : 'reconciliation_cases?select=*&order=updated_at.desc,id.asc';
      const myEntriesQuery = authUser.role === 'COUNTER'
        ? `count_entries?counted_by_user_id=eq.${uidEnc}&count_type=eq.RECOUNT&is_voided=eq.false&select=*&order=counted_at.desc,id.asc`
        : null;
      [itemsRes, logsRes, remarksRes, casesRes, entriesRes] = await Promise.all([
        targetIds.length > 0
          ? supabaseRequestAll(`stock_items?session_id=in.(${inList})&select=*&order=sku.asc,id.asc`, { maxRows: 5000 })
          : Promise.resolve({ status: 200, data: [] }),
        targetIds.length > 0
          ? supabaseRequest(`count_logs?session_id=in.(${inList})&select=*&order=timestamp.desc,id.asc&limit=1000`, 'GET')
          : Promise.resolve({ status: 200, data: [] }),
        supabaseRequest('audit_trails?action=eq.ITEM_REMARK&select=id,timestamp,username,action,target,details&order=timestamp.desc,id.asc&limit=1000', 'GET'),
        supabaseRequestAll(casesQuery, { maxRows: 5000 }),
        myEntriesQuery ? supabaseRequestAll(myEntriesQuery, { maxRows: 5000 }) : Promise.resolve({ status: 200, data: [] })
      ]);
      if (authUser.role === 'COUNTER' && casesRes && casesRes.status >= 400 && isSupabaseMissingSchema(casesRes)) {
        casesRes = await supabaseRequestAll(
          `reconciliation_cases?assigned_to_user_id=eq.${uidEnc}&select=*&order=updated_at.desc,id.asc`,
          { maxRows: 5000 }
        );
      }
      auditRes = { data: [] };
    } else {
      [usersRes, sesRes, itemsRes, logsRes, auditRes, remarksRes, casesRes, entriesRes] = await Promise.all([
        supabaseRequestAll('stock_users?select=id,username,full_name,role,is_active,created_at&order=id.asc'),
        supabaseRequestAll('count_sessions?select=*&order=created_at.desc,id.asc'),
        supabaseRequestAll('stock_items?select=*&order=sku.asc,id.asc'),
        supabaseRequestAll('count_logs?select=*&order=timestamp.desc,id.asc', { maxRows: 2500 }),
        isAdminUser
          ? supabaseRequestAll('audit_trails?select=*&order=timestamp.desc,id.asc', { maxRows: 1500 })
          : Promise.resolve({ data: [] }),
        supabaseRequestAll('audit_trails?action=eq.ITEM_REMARK&select=id,timestamp,username,action,target,details&order=timestamp.desc,id.asc', { maxRows: 3000 }),
        supabaseRequestAll('reconciliation_cases?select=*&order=updated_at.desc,id.asc', { maxRows: 10000 }),
        supabaseRequestAll('count_entries?select=*&order=counted_at.desc,id.asc', { maxRows: 15000 })
      ]);
    }

    let items = (itemsRes && itemsRes.data ? itemsRes.data : []).map(it => ({
      ...it,
      system_qty: Number(it.system_qty || 0),
      total_counted_qty: Number(it.total_counted_qty || 0),
      variance_qty: Number(it.variance_qty || 0),
      first_counted_qty: (it.first_counted_qty !== null && it.first_counted_qty !== undefined && it.first_counted_qty !== '') ? Number(it.first_counted_qty) : null,
      first_count_frozen: Boolean(it.first_count_frozen)
    }));
    const sessionsList = preNormalizedSessions || (sesRes && sesRes.data ? sesRes.data : []).map(normalizeSessionRow);
    const sessionById = new Map(sessionsList.map(s => [s.id, s]));

    // Hide locked/closed & unassigned sessions + their items/logs from Counter operators
    let visibleSessions = sessionsList;
    if (authUser.role === 'COUNTER') {
      visibleSessions = sessionsList.filter(s => !isLockedStatus(s.status) && isCounterAssignedToSession(authUser, s));
      const allowedIds = new Set(visibleSessions.map(s => s.id));
      items = items.filter(item => allowedIds.has(item.session_id));
    }

    // Server-Side Blind Count Enforcement
    if (authUser.role === 'COUNTER') {
      items = items.map(item => {
        const clean = { ...item };
        delete clean.system_qty;
        delete clean.variance_qty;
        return clean;
      });
    } else if (authUser.role === 'SUPERVISOR' || authUser.role === 'EXECUTIVE') {
      const strictBlindSessionIds = new Set(
        visibleSessions.filter(s => s.count_type === 'BLIND_ALL' || s.count_type === 'DOUBLE_BLIND').map(s => s.id)
      );
      if (strictBlindSessionIds.size > 0) {
        items = items.map(item => {
          if (strictBlindSessionIds.has(item.session_id)) {
            const clean = { ...item };
            delete clean.system_qty;
            delete clean.variance_qty;
            return clean;
          }
          return item;
        });
      }
    }

    // Ensure all user objects have sensitive hashes and salts stripped
    const safeUsers = (usersRes && usersRes.data ? usersRes.data : []).map(u => sanitizeUser(u));
    const allowedSessionIds = new Set(visibleSessions.map(s => s.id));
    const rawLogs = logsRes && logsRes.data ? logsRes.data : [];
    const visibleLogs = (authUser.role === 'COUNTER'
      ? rawLogs.filter(l => allowedSessionIds.has(l.session_id))
      : rawLogs
    ).map(l => ({
      ...l,
      operator_name: l.operator_name || l.counted_by || 'Floor Counter',
      counted_qty: Number(l.counted_qty ?? l.qty_counted ?? 0),
      recorded_at: l.recorded_at || l.timestamp || new Date().toISOString()
    }));

    // Index latest count log per item so zero-qty verified counts & operator attribution always survive reloads
    const latestLogByItemId = new Map();
    for (const l of visibleLogs) {
      const k = l.item_id || (l.session_id && l.sku ? `${l.session_id}::${l.sku}` : null);
      if (!k || latestLogByItemId.has(k)) continue;
      latestLogByItemId.set(k, l);
    }

    // Index latest item remarks from ITEM_REMARK audit rows (works safely even when stock_items has no remarks column)
    const remarkRows = (remarksRes && Array.isArray(remarksRes.data) && remarksRes.data.length > 0)
      ? remarksRes.data
      : (auditRes && Array.isArray(auditRes.data) ? auditRes.data : []);
    const latestRemarkByItemId = extractRemarksMapFromAuditRows(remarkRows);

    // Compute accurate live progress per session from all fetched stock_items (single O(N) pass)
    const sessionStatsMap = new Map();
    items = items.map(it => {
      const qty = parseFloat(it.total_counted_qty) || 0;
      const logMatch = latestLogByItemId.get(it.id) || latestLogByItemId.get(`${it.session_id}::${it.sku}`);
      const hasLog = Boolean(logMatch);
      const isCounted = Boolean(it.is_verified || it.last_counted_at || it.last_counted_by || qty > 0 || it.is_unlisted || hasLog);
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

    const enrichedSessions = visibleSessions.map(s => {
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
    });

    const rawCasesList = (casesRes && casesRes.status === 200 && Array.isArray(casesRes.data))
      ? casesRes.data.map(normalizeCaseRow)
      : [];
    const rawEntriesList = (entriesRes && entriesRes.status === 200 && Array.isArray(entriesRes.data))
      ? entriesRes.data.map(normalizeEntryRow)
      : [];

    const myRecountTasks = buildMyRecountTasksForUser(rawCasesList, rawEntriesList, sessionById, authUser);

    const reconciliationCases = (authUser.role === 'COUNTER')
      ? []
      : rawCasesList.map(c => {
        const ses = sessionById.get(c.session_id) || null;
        return {
          ...sanitizeReconciliationCaseForRole(c, authUser, ses),
          session_code: ses ? ses.session_code : c.session_id,
          session_title: ses ? ses.title : '',
          recount_show_qtys: Boolean(ses && ses.recount_show_qtys)
        };
      });

    const sanitizedEntries = rawEntriesList
      .map(e => sanitizeCountEntryForRole(e, authUser, sessionById.get(e.session_id) || null))
      .filter(Boolean);

    return sendJson(200, {
      source: 'SUPABASE_CLOUD',
      partial: Boolean(isLiteMode),
      authenticated_user: {
        id: authUser.id,
        username: authUser.username,
        full_name: authUser.full_name || authUser.username,
        role: authUser.role
      },
      users: safeUsers,
      sessions: enrichedSessions,
      items: items,
      logs: visibleLogs,
      reconciliation_cases: reconciliationCases,
      my_recount_tasks: myRecountTasks,
      count_entries: sanitizedEntries,
      audit_trails: isAdminUser && auditRes && auditRes.data ? auditRes.data : []
    });
  }

  // --------------------------------------------------------------------------
  // API Route: Stock Session Creation (Protected)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/stock/session') && reqMethod === 'POST') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required' });
    }
    if (authUser.role === 'COUNTER') {
      return sendJson(403, { error: 'Forbidden: Counter operators cannot create sessions' });
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      return sendJson(400, { error: 'Malicious payload rejected by security filter' });
    }

    const session = body.session;
    const items = Array.isArray(body.items) ? body.items : [];
    if (!session || !session.id || !session.title) {
      return sendJson(400, { error: 'Valid session object required with id and title' });
    }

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

    const hasAssignedAllFlag = session.assigned_all !== undefined && session.assigned_all !== null;
    const assignedAll = hasAssignedAllFlag
      ? (session.assigned_all === true || session.assigned_all === 1 || session.assigned_all === '1' || session.assigned_all === 'true')
      : true;
    const assignedUserIds = assignedAll ? [] : parseAssignedUserIds(session.assigned_user_ids).slice(0, 500);
    if (!assignedAll && assignedUserIds.length === 0) {
      return sendJson(400, { error: 'Select at least one counting staff member or enable Assign All.' });
    }
    for (const uid of assignedUserIds) {
      const uCheck = validateIdentifier(uid, 1, 64, 'Assigned Staff ID');
      if (!uCheck.valid) return sendJson(400, { error: uCheck.error });
    }

    // Enforce ownership: assign session creator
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

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const existCheck = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(session.id)}&select=id,created_by,count_type`);
      const existingSession = (existCheck && existCheck.status === 200 && Array.isArray(existCheck.data) && existCheck.data.length > 0) ? existCheck.data[0] : null;
      if (existingSession) {
        const ownership = verifySessionOwnership(authUser, existingSession, 'OVERWRITE');
        if (!ownership.allowed) {
          logSecurityEvent('IDOR_PREVENTED', `User ${authUser.username} tried to overwrite session ${session.id}`, req);
          return sendJson(ownership.statusCode, { error: ownership.error });
        }
      }
      const visPerm = verifySessionVisibilityPermission(authUser, existingSession, session.count_type);
      if (!visPerm.allowed) {
        logSecurityEvent('VISIBILITY_FORBIDDEN', `User ${authUser.username} unauthorized visibility mode on ${session.id}`, req);
        return sendJson(visPerm.statusCode, { error: visPerm.error });
      }
      if (existingSession) {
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
    } else {
      const visPerm = verifySessionVisibilityPermission(authUser, null, session.count_type);
      if (!visPerm.allowed) {
        logSecurityEvent('VISIBILITY_FORBIDDEN', `User ${authUser.username} unauthorized visibility mode on ${session.id}`, req);
        return sendJson(visPerm.statusCode, { error: visPerm.error });
      }
    }

    logSecurityEvent('SESSION_CREATED', `Session ${session.id} created by ${authUser.username}`, req);
    return sendJson(201, { success: true, session: sessionRow, itemsCount: items.length });
  }

  // --------------------------------------------------------------------------
  // API Route: Stock Session Update (Protected + IDOR Ownership Enforcement)
  // --------------------------------------------------------------------------
  if (reqUrl.includes('/api/stock/session') && reqMethod === 'PATCH') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser || authUser.role === 'COUNTER') {
      return sendJson(403, { error: 'Forbidden' });
    }

    const body = await parseBody(req);
    const sessionId = body.id || (reqUrl.split('/api/stock/session/')[1] || '').trim();
    if (!sessionId) return sendJson(400, { error: 'Session ID required' });

    // IDOR & Visibility Rule Check
    let targetSession = null;
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}&select=*`);
      if (sesRes && sesRes.status === 200 && Array.isArray(sesRes.data) && sesRes.data.length > 0) {
        targetSession = sesRes.data[0];
        const ownership = verifySessionOwnership(authUser, targetSession, 'UPDATE');
        if (!ownership.allowed) {
          logSecurityEvent('IDOR_PREVENTED', `User ${authUser.username} unauthorized session update on ${sessionId}`, req);
          return sendJson(ownership.statusCode, { error: ownership.error });
        }
      }
    }

    if (body.count_type !== undefined) {
      const visPerm = verifySessionVisibilityPermission(authUser, targetSession, body.count_type);
      if (!visPerm.allowed) {
        logSecurityEvent('VISIBILITY_FORBIDDEN', `User ${authUser.username} unauthorized visibility update on ${sessionId}`, req);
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
    if (body.title !== undefined) updateFields.title = body.title;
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
      const patchTasks = [];
      if (Object.keys(coreFields).length > 0) {
        patchTasks.push(supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', coreFields, { 'Prefer': 'return=minimal' }));
      }
      if (Object.keys(reconFields).length > 0) {
        patchTasks.push(supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', reconFields, { 'Prefer': 'return=minimal' }).catch(() => { }));
      }
      let staffPatchPromise = null;
      if (Object.keys(staffFields).length > 0) {
        staffPatchPromise = supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'PATCH', staffFields, { 'Prefer': 'return=minimal' });
        patchTasks.push(staffPatchPromise);
      }
      if (patchTasks.length > 0) {
        await Promise.all(patchTasks);
        if (staffPatchPromise) {
          const staffPatchRes = await staffPatchPromise;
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
    }

    logSecurityEvent(
      body.recount_show_qtys !== undefined
        ? 'RECOUNT_VISIBILITY_UPDATED'
        : ((body.assigned_all !== undefined || body.assigned_user_ids !== undefined) ? 'SESSION_STAFF_ASSIGNED' : 'SESSION_UPDATED'),
      `Session ${sessionId} updated by ${authUser.username}`,
      req,
      { fields: Object.keys(updateFields) }
    );
    return sendJson(200, { success: true, sessionId, updated: updateFields });
  }

  // --------------------------------------------------------------------------
  // API Route: Stock Session Deletion (Protected + IDOR Ownership Enforcement)
  // --------------------------------------------------------------------------
  if (reqUrl.includes('/api/stock/session') && reqMethod === 'DELETE') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser || authUser.role === 'COUNTER') {
      return sendJson(403, { error: 'Forbidden' });
    }

    const rawSeg = (reqUrl.split('/api/stock/session/')[1] || '').split('?')[0].trim();
    let sessionId = rawSeg;
    try { sessionId = decodeURIComponent(rawSeg); } catch (_) { }
    if (!sessionId) return sendJson(400, { error: 'Session ID required' });

    // IDOR Check: verify ownership before deletion
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}&select=*`);
      if (sesRes && sesRes.status === 200 && Array.isArray(sesRes.data) && sesRes.data.length > 0) {
        const targetSession = sesRes.data[0];
        const ownership = verifySessionOwnership(authUser, targetSession, 'DELETE');
        if (!ownership.allowed) {
          logSecurityEvent('IDOR_PREVENTED', `User ${authUser.username} attempted unauthorized delete of session ${sessionId}`, req);
          return sendJson(ownership.statusCode, { error: ownership.error });
        }
      }

      await supabaseRequest(`count_entries?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE').catch(() => { });
      await supabaseRequest(`reconciliation_cases?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE').catch(() => { });
      const delLogsRes = await supabaseRequest(`count_logs?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
      const delItemsRes = await supabaseRequest(`stock_items?session_id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
      const delSesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}`, 'DELETE');
      if (!delSesRes || delSesRes.status < 200 || delSesRes.status >= 300) {
        logSecurityEvent('SESSION_DELETE_FAILED', `Failed deleting session ${sessionId}: HTTP ${delSesRes ? delSesRes.status : 'NO_RESPONSE'} (items=${delItemsRes ? delItemsRes.status : '?'}, logs=${delLogsRes ? delLogsRes.status : '?'})`, req);
        return sendJson(502, { error: 'Cloud database failed to delete session. Please try again.' });
      }
    }

    logSecurityEvent('SESSION_DELETED', `Session ${sessionId} deleted by ${authUser.username}`, req);
    return sendJson(200, { success: true, sessionId });
  }

  // --------------------------------------------------------------------------
  // API Route: User Management - Create User (Rate Limited + Access Control)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/auth/users') && reqMethod === 'POST') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required' });
    }

    // Rate Limit Account Creation (Mitigate Automated Spam Accounts)
    const creationLimit = accountCreationLimiter.isAllowed(clientIp);
    if (!creationLimit.allowed) {
      logSecurityEvent('ABUSE_ACCOUNT_FLOOD', `Account creation rate limit exceeded by ${clientIp}`, req);
      return sendJson(429, { error: 'Account creation rate limit exceeded. Please wait.', retryAfter: creationLimit.retryAfter }, { 'Retry-After': String(creationLimit.retryAfter) });
    }

    const body = await parseBody(req);
    if (hasPrototypePollution(body)) {
      return sendJson(400, { error: 'Malicious payload detected' });
    }

    const { id, username, full_name, role, password } = body;
    if (!username || !role) {
      return sendJson(400, { error: 'Username and role are required' });
    }

    // IDOR / Privilege Escalation Check
    const accessCheck = verifyUserManagementAccess(authUser, null, role.toUpperCase(), 'CREATE');
    if (!accessCheck.allowed) {
      logSecurityEvent('PRIVILEGE_ESCALATION_BLOCKED', `${authUser.username} attempted unauthorized account creation of role ${role}`, req);
      return sendJson(accessCheck.statusCode, { error: accessCheck.error });
    }

    // Password Validation
    const rawPass = password || 'counter123';
    const strengthCheck = validatePasswordStrength(rawPass);
    if (!strengthCheck.valid) {
      return sendJson(400, { error: strengthCheck.error });
    }

    const userId = id || ('u-' + Date.now());
    const salt = generateSecureSalt(16);
    const hash = await hashPasswordPbkdf2(rawPass, salt);

    const userCheck = validateAndSanitizeInput('USERNAME', username, { required: true });
    if (!userCheck.valid) return sendJson(400, { error: userCheck.error });
    const nameCheck = validateAndSanitizeInput('FULL_NAME', full_name || userCheck.value, { required: true });
    if (!nameCheck.valid) return sendJson(400, { error: nameCheck.error });

    const userRow = {
      id: userId,
      username: userCheck.value,
      full_name: nameCheck.value,
      role: role.toUpperCase(),
      password_salt: salt,
      password_hash: hash,
      is_active: body.is_active !== undefined ? Boolean(body.is_active) : true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const existCheck = await supabaseRequest('stock_users?username=ilike.' + encodeURIComponent(userRow.username) + '&select=id');
      if (existCheck && existCheck.status === 200 && Array.isArray(existCheck.data) && existCheck.data.length > 0) {
        return sendJson(400, { error: 'Username is already taken' });
      }
      await supabaseRequest('stock_users', 'POST', userRow);
    }

    logSecurityEvent('USER_CREATED', `Account ${userRow.username} (${userRow.role}) created by ${authUser.username}`, req);
    return sendJson(201, { success: true, user: sanitizeUser(userRow) });
  }

  // --------------------------------------------------------------------------
  // API Route: User Management - Update User (Protected + IDOR Enforcement)
  // --------------------------------------------------------------------------
  if (reqUrl.includes('/api/auth/users') && reqMethod === 'PATCH') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized' });
    }

    const body = await parseBody(req);
    if (hasPrototypePollution(body)) {
      return sendJson(400, { error: 'Malicious payload detected' });
    }

    const userId = body.id || (reqUrl.split('/api/auth/users/')[1] || '').trim();
    if (!userId) {
      return sendJson(400, { error: 'User ID is required' });
    }

    // IDOR Check: fetch target user to verify authority
    let targetUser = null;
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      const targetRes = await supabaseRequest('stock_users?id=eq.' + encodeURIComponent(userId) + '&select=*');
      if (targetRes && targetRes.data && targetRes.data[0]) {
        targetUser = targetRes.data[0];
      }
    }
    if (!targetUser) {
      targetUser = SECURE_SEEDED_USERS.find(s => s.id === userId || s.username === userId || s.username === body.username);
    }

    const accessCheck = verifyUserManagementAccess(authUser, targetUser, body.role, 'MODIFY');
    if (!accessCheck.allowed) {
      logSecurityEvent('IDOR_PREVENTED', `${authUser.username} unauthorized attempt to modify user ${userId}`, req);
      return sendJson(accessCheck.statusCode, { error: accessCheck.error });
    }

    const updateFields = { updated_at: new Date().toISOString() };
    if (body.full_name !== undefined) updateFields.full_name = String(body.full_name).trim();
    if (body.role !== undefined && authUser.role === 'ADMIN') updateFields.role = body.role.toUpperCase();
    if (body.is_active !== undefined) updateFields.is_active = Boolean(body.is_active);

    if (body.password) {
      const strengthCheck = validatePasswordStrength(body.password);
      if (!strengthCheck.valid) {
        return sendJson(400, { error: strengthCheck.error });
      }
      const salt = generateSecureSalt(16);
      updateFields.password_salt = salt;
      updateFields.password_hash = await hashPasswordPbkdf2(body.password, salt);
    }

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      await supabaseRequest('stock_users?id=eq.' + encodeURIComponent(userId), 'PATCH', updateFields);
    }

    const seedMatch = SECURE_SEEDED_USERS.find(s => s.id === userId || s.username === userId || (targetUser && s.username === targetUser.username));
    if (seedMatch) {
      Object.assign(seedMatch, updateFields);
    }

    logSecurityEvent('USER_MODIFIED', `User ${userId} modified by ${authUser.username}`, req, { fields: Object.keys(updateFields) });
    return sendJson(200, { success: true, userId, updated: sanitizeUser(updateFields) });
  }

  // --------------------------------------------------------------------------
  // API Route: Soft Holds for Item Entry (Concurrent Counting Coordination)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/stock/holds') && reqMethod === 'GET') {
    cleanExpiredHolds();
    return sendJson(200, {
      success: true,
      holds: Array.from(activeItemHolds.values()).filter(h => h.expiresAt > Date.now())
    });
  }

  if (reqUrl.endsWith('/api/stock/holds') && reqMethod === 'POST') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required for item hold management' });
    }

    const body = await parseBody(req);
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
    if (authUser.role === 'COUNTER' && SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      let holdSesId = body.session_id ? String(body.session_id).trim() : '';
      if (!holdSesId) {
        const itemRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}&select=session_id`);
        if (itemRes && itemRes.status === 200 && Array.isArray(itemRes.data) && itemRes.data[0]) {
          holdSesId = itemRes.data[0].session_id || '';
        }
      }
      if (holdSesId) {
        const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(holdSesId)}&select=*`);
        const holdSes = sesRes && sesRes.status === 200 && Array.isArray(sesRes.data) ? sesRes.data[0] : null;
        if (holdSes && !isCounterAssignedToSession(authUser, holdSes)) {
          return sendJson(403, { error: 'Forbidden: You are not assigned to this counting session.' });
        }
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
  }

  // --------------------------------------------------------------------------
  // API Route: Record Stock Count (Protected + Session Verification)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/stock/count') && reqMethod === 'POST') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required to submit inventory counts' });
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      return sendJson(400, { error: 'Malicious payload detected' });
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

    const hasRemarkField = body.remarks !== undefined || body.notes !== undefined;
    let cleanRemarks = '';
    if (hasRemarkField) {
      const rawRemStr = String(body.remarks !== undefined ? body.remarks : (body.notes !== undefined ? body.notes : '')).trim();
      const remCheck = validateAndSanitizeInput('NOTES', rawRemStr);
      if (!remCheck.valid) return sendJson(400, { error: remCheck.error });
      cleanRemarks = sanitizeFormulaInjection(remCheck.value);
    }

    const sesCheck = body.session_id ? validateIdentifier(body.session_id, 1, 64, 'Session ID') : { valid: true };
    if (!sesCheck.valid) return sendJson(400, { error: sesCheck.error });
    let targetSessionId = body.session_id || '';
    let targetSession = null;

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      if (targetSessionId) {
        const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(targetSessionId)}&select=*`);
        if (sesRes && sesRes.data && sesRes.data[0]) {
          targetSession = sesRes.data[0];
        }
      } else {
        const activeSesRes = await supabaseRequest('count_sessions?status=eq.ACTIVE&limit=1&select=*');
        if (activeSesRes && activeSesRes.data && activeSesRes.data[0]) {
          targetSession = activeSesRes.data[0];
          targetSessionId = targetSession.id;
        }
      }
    }

    const countCheck = verifyCountSubmission(authUser, targetSession);
    if (!countCheck.allowed) {
      logSecurityEvent('COUNT_REJECTED', countCheck.error, req);
      return sendJson(countCheck.statusCode, { error: countCheck.error });
    }

    const now = new Date().toISOString();
    let item = null;
    const rawItemId = body.item_id || body.itemId || '';
    const itemIdCheck = rawItemId ? validateIdentifier(rawItemId, 1, 96, 'Item ID') : { valid: true };
    if (!itemIdCheck.valid) return sendJson(400, { error: itemIdCheck.error });
    const reqBatchNo = sanitizeString(body.batch_no || '', 64);

    let sbItemRes = null;
    if (rawItemId) {
      sbItemRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(rawItemId)}&select=*`);
    }
    if (!sbItemRes || !Array.isArray(sbItemRes.data) || sbItemRes.data.length === 0) {
      let itemQuery = `stock_items?sku=eq.${encodeURIComponent(sku)}`;
      if (targetSessionId) itemQuery += `&session_id=eq.${encodeURIComponent(targetSessionId)}`;
      if (reqBatchNo) itemQuery += `&batch_no=eq.${encodeURIComponent(reqBatchNo)}`;
      itemQuery += '&select=*';
      sbItemRes = await supabaseRequest(itemQuery);
    }

    let writePromise = null;
    if (sbItemRes && sbItemRes.status === 200 && Array.isArray(sbItemRes.data) && sbItemRes.data.length > 0) {
      item = sbItemRes.data[0];
      const isReplace = body.mode === 'REPLACE';
      const newCounted = isReplace ? qty : (Number(item.total_counted_qty || 0) + qty);
      const newVariance = newCounted - Number(item.system_qty || 0);

      writePromise = supabaseRequest(`stock_items?id=eq.${encodeURIComponent(item.id)}`, 'PATCH', {
        total_counted_qty: newCounted,
        variance_qty: newVariance,
        updated_at: now
      });
      item.total_counted_qty = newCounted;
      item.variance_qty = newVariance;
      item.is_verified = true;
      item.last_counted_by = authUser.full_name || authUser.username;
      item.last_counted_at = now;
      item.updated_at = now;
    } else {
      const generatedId = (rawItemId && /^item-/.test(rawItemId)) ? rawItemId : ('item-unlisted-' + Date.now());
      const newItem = {
        id: generatedId,
        session_id: targetSessionId || 'ses-default',
        sku: sku,
        item_name: sanitizeString(body.item_name || `Unlisted Item (${sku})`, 128),
        barcode: sanitizeString(body.barcode || sku, 64),
        batch_no: reqBatchNo || 'UNLISTED',
        expiry_date: null,
        zone_location: location || 'FLOOR',
        system_qty: 0.0,
        total_counted_qty: qty,
        variance_qty: qty,
        uom: sanitizeString(body.uom || 'PCS', 16).toUpperCase(),
        is_unlisted: true,
        created_at: now,
        updated_at: now
      };
      writePromise = supabaseRequest('stock_items', 'POST', newItem);
      item = {
        ...newItem,
        is_verified: true,
        last_counted_by: authUser.full_name || authUser.username,
        last_counted_at: now
      };
    }

    // Insert count transaction log (and optional remark audit record) in parallel with stock_items update
    const shouldSaveRemark = hasRemarkField && (cleanRemarks.length > 0 || body.update_remarks === true);
    const logId = 'log-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const remarkRow = shouldSaveRemark
      ? buildItemRemarkAuditRow(authUser, item, targetSessionId || item.session_id || 'ses-default', cleanRemarks, now)
      : null;
    if (shouldSaveRemark) {
      item.remarks = cleanRemarks;
      item.notes = cleanRemarks;
      item.remark_by = authUser.full_name || authUser.username;
      item.remark_at = now;
    }

    const [writeRes, logRes, remRes] = await Promise.all([
      writePromise,
      supabaseRequest('count_logs', 'POST', {
        id: logId,
        session_id: targetSessionId || item.session_id || 'ses-default',
        item_id: item.id,
        sku: item.sku,
        item_name: item.item_name,
        batch_no: item.batch_no || '',
        location: item.zone_location || '',
        qty_counted: qty,
        counted_by: authUser.full_name || authUser.username
      }),
      remarkRow ? supabaseRequest('audit_trails', 'POST', remarkRow) : Promise.resolve({ status: 200 })
    ]);

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY && (!writeRes || writeRes.status < 200 || writeRes.status >= 300)) {
      logSecurityEvent('COUNT_DB_WRITE_FAILED', `Failed saving stock count for ${item.sku}: HTTP ${writeRes ? writeRes.status : 'NO_RESPONSE'}`, req);
      return sendJson(502, { error: 'Cloud database rejected or failed to save count entry. Queued for retry.' });
    }
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY && remarkRow && (!remRes || remRes.status < 200 || remRes.status >= 300)) {
      logSecurityEvent('REMARK_DB_WRITE_FAILED', `Failed saving remark for ${item.sku}: HTTP ${remRes ? remRes.status : 'NO_RESPONSE'}`, req);
      return sendJson(502, { error: 'Cloud database failed to save item remark. Queued for retry.' });
    }

    // Automatically release any soft hold on this item
    if (item && item.id) activeItemHolds.delete(item.id);
    if (body.item_id) activeItemHolds.delete(body.item_id);

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY && item && item.id) {
      await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(item.id)}`, 'PATCH', {
        is_verified: true,
        last_counted_by: authUser.full_name || authUser.username,
        last_counted_at: now
      }).catch(() => { });
    }

    return sendJson(200, { success: true, item });
  }

  // --------------------------------------------------------------------------
  // API Route: Edit / Update Stock Item Details (Counters allowed ONLY on Unlisted Items)
  // --------------------------------------------------------------------------
  if ((reqUrl.endsWith('/api/stock/item') || reqUrl.includes('/api/stock/item/')) && (reqMethod === 'PATCH' || reqMethod === 'PUT')) {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required' });
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      return sendJson(400, { error: 'Malicious payload rejected by security firewall' });
    }

    const rawSeg = reqUrl.includes('/api/stock/item/') ? (reqUrl.split('/api/stock/item/')[1] || '').split('?')[0].trim() : '';
    let rawItemId = rawSeg || String(body.id || body.item_id || '').trim();
    try { rawItemId = decodeURIComponent(rawItemId); } catch (_) { }
    const idCheck = validateIdentifier(rawItemId, 1, 96, 'Item ID');
    if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
    const itemId = idCheck.value;

    const sbItemRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}&select=*`);
    const targetItem = (sbItemRes && sbItemRes.status === 200 && Array.isArray(sbItemRes.data) && sbItemRes.data.length > 0)
      ? sbItemRes.data[0] : null;
    if (!targetItem) {
      return sendJson(404, { error: 'Item not found in cloud database' });
    }

    let targetSession = null;
    if (targetItem.session_id) {
      const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(targetItem.session_id)}&select=*`);
      if (sesRes && sesRes.status === 200 && Array.isArray(sesRes.data) && sesRes.data.length > 0) {
        targetSession = sesRes.data[0];
      }
    }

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

    const [patchRes, remRes] = await Promise.all([
      supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}`, 'PATCH', updateFields),
      remarkRow ? supabaseRequest('audit_trails', 'POST', remarkRow) : Promise.resolve({ status: 200 })
    ]);

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY && (!patchRes || patchRes.status < 200 || patchRes.status >= 300)) {
      logSecurityEvent('ITEM_UPDATE_FAILED', `Failed updating item ${itemId}: HTTP ${patchRes ? patchRes.status : 'NO_RESPONSE'}`, req);
      return sendJson(502, { error: 'Cloud database failed to update item.' });
    }
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY && remarkRow && (!remRes || remRes.status < 200 || remRes.status >= 300)) {
      logSecurityEvent('REMARK_DB_WRITE_FAILED', `Failed saving remark for ${itemId}: HTTP ${remRes ? remRes.status : 'NO_RESPONSE'}`, req);
      return sendJson(502, { error: 'Cloud database failed to save item remark.' });
    }

    activeItemHolds.delete(itemId);
    const updatedItem = {
      ...targetItem,
      ...updateFields,
      is_verified: true,
      ...(hasRemField ? { remarks: cleanRemarks, notes: cleanRemarks, remark_by: authUser.full_name || authUser.username, remark_at: now } : {})
    };
    logSecurityEvent(targetItem.is_unlisted ? 'UNLISTED_ITEM_UPDATED' : 'ITEM_UPDATED', `Item ${updatedItem.sku} (${itemId}) updated by ${authUser.username}`, req);
    return sendJson(200, { success: true, item: updatedItem });
  }

  // --------------------------------------------------------------------------
  // API Route: Delete Stock Item (Counters allowed ONLY on Unlisted Items)
  // --------------------------------------------------------------------------
  if ((reqUrl.endsWith('/api/stock/item') || reqUrl.includes('/api/stock/item/')) && reqMethod === 'DELETE') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required' });
    }

    const rawSeg = reqUrl.includes('/api/stock/item/') ? (reqUrl.split('/api/stock/item/')[1] || '').split('?')[0].trim() : '';
    const parsedUrl = new URL(req.url, 'http://localhost');
    const qId = parsedUrl.searchParams.get('id') || '';
    const body = await parseBody(req);
    let rawItemId = rawSeg || qId || String(body.id || body.item_id || '').trim();
    try { rawItemId = decodeURIComponent(rawItemId); } catch (_) { }
    const idCheck = validateIdentifier(rawItemId, 1, 96, 'Item ID');
    if (!idCheck.valid) return sendJson(400, { error: idCheck.error });
    const itemId = idCheck.value;

    const sbItemRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}&select=*`);
    const targetItem = (sbItemRes && sbItemRes.status === 200 && Array.isArray(sbItemRes.data) && sbItemRes.data.length > 0)
      ? sbItemRes.data[0] : null;
    if (!targetItem) {
      return sendJson(404, { error: 'Item not found' });
    }

    let targetSession = null;
    if (targetItem.session_id) {
      const sesRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(targetItem.session_id)}&select=*`);
      if (sesRes && sesRes.status === 200 && Array.isArray(sesRes.data) && sesRes.data.length > 0) {
        targetSession = sesRes.data[0];
      }
    }

    const perm = verifyItemMutationPermission(authUser, targetItem, targetSession, 'DELETE');
    if (!perm.allowed) {
      logSecurityEvent('ITEM_DELETE_FORBIDDEN', `${authUser.username} (${authUser.role}) denied delete on item ${itemId}`, req);
      return sendJson(perm.statusCode, { error: perm.error });
    }

    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      await supabaseRequest(`count_logs?item_id=eq.${encodeURIComponent(itemId)}`, 'DELETE');
      const delRes = await supabaseRequest(`stock_items?id=eq.${encodeURIComponent(itemId)}`, 'DELETE');
      if (!delRes || delRes.status < 200 || delRes.status >= 300) {
        logSecurityEvent('ITEM_DELETE_FAILED', `Failed deleting item ${itemId}: HTTP ${delRes ? delRes.status : 'NO_RESPONSE'}`, req);
        return sendJson(502, { error: 'Cloud database failed to delete item. Please try again.' });
      }
    }

    activeItemHolds.delete(itemId);
    logSecurityEvent(targetItem.is_unlisted ? 'UNLISTED_ITEM_DELETED' : 'ITEM_DELETED', `Item ${targetItem.sku} (${itemId}) deleted by ${authUser.username}`, req);
    return sendJson(200, { success: true, itemId });
  }

  // --------------------------------------------------------------------------
  // API Route: AI Generation Requests (Protected + Dedicated AI Rate Limiting)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/ai/generate') && reqMethod === 'POST') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser) {
      return sendJson(401, { error: 'Unauthorized: Authentication required for AI inventory generation' });
    }

    // Dedicated AI Rate Limiter (Protects against compute exhaustion and prompt scraping)
    const aiLimit = aiGenerationLimiter.isAllowed(authUser.id || clientIp);
    if (!aiLimit.allowed) {
      logSecurityEvent('ABUSE_AI_RATE_LIMIT', `AI generation rate limit exceeded by ${authUser.username} (${clientIp})`, req);
      return sendJson(429, {
        error: 'AI generation request limit reached. Please wait before requesting additional AI insights.',
        retryAfter: aiLimit.retryAfter
      }, { 'Retry-After': String(aiLimit.retryAfter) });
    }

    const body = await parseBody(req);
    if (deepScanPayload(body)) {
      return sendJson(400, { error: 'Malicious payload detected' });
    }

    const requestType = String(body.type || 'VARIANCE_ANALYSIS').toUpperCase();
    const sessionId = String(body.session_id || '').trim();

    // RBAC Enforcement: Floor counters are strictly restricted from variance analyses
    if (authUser.role === 'COUNTER' && requestType === 'VARIANCE_ANALYSIS') {
      return sendJson(403, { error: 'Counters are restricted from viewing AI variance analyses' });
    }

    // Verify session existence and user access
    let session = null;
    let items = [];
    if (SUPABASE_HOST && SUPABASE_SECRET_KEY) {
      if (sessionId) {
        const sRes = await supabaseRequest(`count_sessions?id=eq.${encodeURIComponent(sessionId)}&select=*`);
        if (sRes && sRes.data && sRes.data[0]) session = sRes.data[0];
        const iRes = await supabaseRequestAll(`stock_items?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=id.asc`);
        if (iRes && iRes.data) items = iRes.data;
      } else {
        const sRes = await supabaseRequest('count_sessions?status=eq.ACTIVE&limit=1&select=*');
        if (sRes && sRes.data && sRes.data[0]) session = sRes.data[0];
      }
    }

    // Ownership check on AI analysis
    if (session) {
      const ownership = verifySessionOwnership(authUser, session, 'ANALYZE');
      if (!ownership.allowed && authUser.role === 'COUNTER') {
        return sendJson(403, { error: 'Counters are restricted from viewing AI variance analyses' });
      }
    }

    // Synthesize structured AI inventory analytics response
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
          'Lock completed zones to prevent accidental recount duplication'
        ]
      }
    };

    logSecurityEvent('AI_GENERATION_SUCCESS', `AI analysis (${requestType}) generated for user ${authUser.username}`, req);
    return sendJson(200, { success: true, aiReport });
  }

  // --------------------------------------------------------------------------
  // API Route: Audit Trails (Protected + Restricted Strictly to Admin Only)
  // --------------------------------------------------------------------------
  if (reqUrl.endsWith('/api/audit') && reqMethod === 'GET') {
    const authUser = getAuthenticatedUser(req);
    if (!authUser || authUser.role !== 'ADMIN') {
      return sendJson(403, { error: 'Forbidden: Audit trail access restricted to Administrators only' });
    }

    const scrapeCheck = dataScrapingLimiter.isAllowed(authUser.id || clientIp);
    if (!scrapeCheck.allowed) {
      return sendJson(429, { error: 'Audit log query rate limit exceeded.', retryAfter: scrapeCheck.retryAfter }, { 'Retry-After': String(scrapeCheck.retryAfter) });
    }

    const sbAuditRes = await supabaseRequestAll('audit_trails?select=*&order=timestamp.desc,id.asc', { maxRows: 5000 });
    return sendJson(200, { audit_trails: sbAuditRes && sbAuditRes.data ? sbAuditRes.data : [] });
  }

  // --------------------------------------------------------------------------
  // API Routes: Reconciliation & Blind Recount Engine
  // --------------------------------------------------------------------------
  const handledRecon = await handleReconciliationRequest({
    req,
    res,
    sendJson,
    parseBody,
    authUser: getAuthenticatedUser(req),
    clientIp,
    reqUrl,
    reqMethod,
    parsedUrl,
    store: reconStore
  });
  if (handledRecon) return;

  return sendJson(404, { error: 'Endpoint not found' });
};
