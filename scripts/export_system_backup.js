/**
 * Lina Manufacturing · Enterprise Stock Verification Cloud
 * Full System Backup Exporter (Supabase Cloud Paginated Snapshot)
 *
 * Exports:
 *  1. Restore-compatible sanitized JSON backup (Lina_Manufacturing_Full_System_Backup_<ts>.json)
 *  2. Multi-sheet consolidated Excel workbook (Lina_Complete_Master_Workbook_<ts>.xlsx)
 *  3. Individual sanitized CSV tables (csv/*.csv)
 *  4. Single compressed archive bundle (Lina_System_Backup_<ts>.zip)
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const XLSX = require(path.join(__dirname, '..', 'vendor', 'xlsx.full.min.js'));

const ROOT = path.join(__dirname, '..');


function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  const env = { ...process.env };
  if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
      const t = line.trim();
      if (t && !t.startsWith('#') && t.includes('=')) {
        const i = t.indexOf('=');
        const key = t.slice(0, i).trim();
        let val = t.slice(i + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!env[key]) env[key] = val;
      }
    });
  }
  return env;
}

const envLoaded = loadEnv();
for (const [k, v] of Object.entries(envLoaded)) {
  if (!process.env[k]) process.env[k] = v;
}
const { sanitizeUser, sanitizeFormulaInjection } = require(path.join(__dirname, '..', 'lib', 'security'));

function fromDbCountType(mode) {
  if (mode === 'DOUBLE_BLIND') return 'BLIND_ALL';
  if (mode === 'SUPERVISED_COUNT') return 'OPEN_COUNT';
  return mode || 'BLIND_COUNT';
}

async function fetchAllSupabaseTable(supabaseUrl, secretKey, table, orderClause = '') {
  const host = new URL(supabaseUrl).hostname;
  const rows = [];
  let offset = 0;
  const pageSize = 1000;

  while (true) {
    const queryPath = `/rest/v1/${table}?select=*${orderClause ? '&order=' + encodeURIComponent(orderClause) : ''}`;
    const res = await new Promise((resolve) => {
      const req = https.request({
        hostname: host,
        port: 443,
        path: queryPath,
        method: 'GET',
        headers: {
          apikey: secretKey,
          Authorization: `Bearer ${secretKey}`,
          Range: `${offset}-${offset + pageSize - 1}`
        }
      }, r => {
        let body = '';
        r.on('data', chunk => body += chunk);
        r.on('end', () => resolve({ status: r.statusCode, body }));
      });
      req.on('error', err => resolve({ status: 0, error: err.message, body: '' }));
      req.end();
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Supabase fetch failed for ${table}: ${res.error || ('HTTP ' + res.status + ' ' + res.body.slice(0, 200))}`);
    }

    const chunk = JSON.parse(res.body || '[]');
    rows.push(...chunk);
    if (chunk.length < pageSize) break;
    offset += pageSize;
  }

  return rows;
}

function sanitizeSheetRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    out[k] = typeof v === 'string' ? sanitizeFormulaInjection(v) : v;
  }
  return out;
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = sanitizeFormulaInjection(String(val));
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function writeCsvFile(filePath, rows, preferredHeaders) {
  const headers = preferredHeaders && preferredHeaders.length
    ? preferredHeaders
    : (rows.length ? Object.keys(rows[0]) : []);
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map(h => escapeCsvCell(row[h])).join(','));
  }
  fs.writeFileSync(filePath, '\uFEFF' + lines.join('\r\n'), 'utf8');
}

function safeSheetName(raw, usedNames) {
  let clean = String(raw || 'Sheet').replace(/[\[\]:*?/\\]/g, '_').trim() || 'Sheet';
  clean = clean.slice(0, 31);
  let candidate = clean;
  let n = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = `_${n++}`;
    candidate = clean.slice(0, 31 - suffix.length) + suffix;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

async function main() {
  const env = loadEnv();
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new Error('SUPABASE_URL or SUPABASE_SECRET_KEY is not configured in .env');
  }

  console.log('Fetching live data from Supabase Cloud (paginated full scan)...');
  const [rawUsers, rawSessions, rawItems, rawLogs, rawAudits] = await Promise.all([
    fetchAllSupabaseTable(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, 'stock_users', 'username.asc'),
    fetchAllSupabaseTable(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, 'count_sessions', 'created_at.desc'),
    fetchAllSupabaseTable(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, 'stock_items', 'session_id.asc,sku.asc'),
    fetchAllSupabaseTable(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, 'count_logs', 'timestamp.desc'),
    fetchAllSupabaseTable(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, 'audit_trails', 'timestamp.desc')
  ]);

  const sanitizedUsers = rawUsers.map(u => sanitizeUser(u));
  const normalizedSessions = rawSessions.map(s => ({
    ...s,
    count_type: fromDbCountType(s.count_type)
  }));

  const nowIso = new Date().toISOString();
  const stamp = nowIso.slice(0, 19).replace(/[:T]/g, '-');

  const backupsRoot = path.join(ROOT, 'data', 'backups');
  const bundleDir = path.join(backupsRoot, `Lina_System_Backup_${stamp}`);
  const csvDir = path.join(bundleDir, 'csv');
  fs.mkdirSync(csvDir, { recursive: true });

  // 1. UI Restore-Compatible Full JSON Backup (Sanitized)
  const jsonFileName = `Lina_Manufacturing_Full_System_Backup_${stamp}.json`;
  const jsonPath = path.join(bundleDir, jsonFileName);
  const backupPayload = {
    backup_metadata: {
      app: 'Lina Manufacturing · Enterprise Stock Verification Cloud',
      version: '5.2.0-SECURED',
      source: 'SUPABASE_CLOUD_FULL_PAGINATED',
      exported_at: nowIso,
      exported_by: 'SYSTEM_BACKUP_EXPORTER',
      actor_role: 'ADMIN',
      counts: {
        users: sanitizedUsers.length,
        sessions: normalizedSessions.length,
        items: rawItems.length,
        scan_logs: rawLogs.length,
        audit_trails: rawAudits.length
      }
    },
    database: {
      users: sanitizedUsers,
      sessions: normalizedSessions,
      items: rawItems,
      logs: rawLogs,
      audit_trails: rawAudits
    }
  };
  fs.writeFileSync(jsonPath, JSON.stringify(backupPayload, null, 2), 'utf8');

  // 2. Consolidated Multi-Sheet Excel Workbook (.xlsx)
  const wb = XLSX.utils.book_new();
  const usedSheetNames = new Set();

  const summaryRows = [
    { Metric: 'Application', Value: backupPayload.backup_metadata.app },
    { Metric: 'Exported At (UTC)', Value: nowIso },
    { Metric: 'Data Source', Value: 'Supabase Cloud PostgreSQL (Full Paginated Export)' },
    { Metric: 'Total Users (Sanitized)', Value: sanitizedUsers.length },
    { Metric: 'Total Count Sessions', Value: normalizedSessions.length },
    { Metric: 'Total Stock Items', Value: rawItems.length },
    { Metric: 'Total Physical Scan Logs', Value: rawLogs.length },
    { Metric: 'Total Audit Ledger Trails', Value: rawAudits.length },
    { Metric: '', Value: '' },
    { Metric: 'SESSION BREAKDOWN', Value: 'Items / Counted Items / Unlisted' },
    ...normalizedSessions.map(s => {
      const sesItems = rawItems.filter(it => it.session_id === s.id);
      const counted = sesItems.filter(it => Number(it.total_counted_qty || 0) > 0).length;
      const unlisted = sesItems.filter(it => Boolean(it.is_unlisted)).length;
      return {
        Metric: `${s.session_code} — ${s.title}`,
        Value: `${sesItems.length} items (${counted} counted, ${unlisted} unlisted) | Mode: ${s.count_type} | Status: ${s.status}`
      };
    })
  ];

  const appendSheet = (name, rows) => {
    const safeRows = (rows || []).map(sanitizeSheetRow);
    const ws = XLSX.utils.json_to_sheet(safeRows.length ? safeRows : [{ Info: 'No records' }]);
    XLSX.utils.book_append_sheet(wb, ws, safeSheetName(name, usedSheetNames));
  };

  appendSheet('Summary', summaryRows);
  appendSheet('Count_Sessions', normalizedSessions);
  appendSheet('All_Stock_Items', rawItems);
  appendSheet('Physical_Scan_Logs', rawLogs);
  appendSheet('Audit_Trails', rawAudits);
  appendSheet('Users_Sanitized', sanitizedUsers);

  for (const s of normalizedSessions) {
    const sesItems = rawItems.filter(it => it.session_id === s.id);
    appendSheet(s.session_code || s.id, sesItems);
  }

  const xlsxFileName = `Lina_Complete_Master_Workbook_${stamp}.xlsx`;
  const xlsxPath = path.join(bundleDir, xlsxFileName);
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  fs.writeFileSync(xlsxPath, xlsxBuf);

  // 3. Individual Sanitized CSV Tables
  writeCsvFile(path.join(csvDir, 'stock_users_sanitized.csv'), sanitizedUsers);
  writeCsvFile(path.join(csvDir, 'count_sessions.csv'), normalizedSessions);
  writeCsvFile(path.join(csvDir, 'stock_items.csv'), rawItems);
  writeCsvFile(path.join(csvDir, 'count_logs.csv'), rawLogs);
  writeCsvFile(path.join(csvDir, 'audit_trails.csv'), rawAudits);

  // 4. Single ZIP Archive Bundle
  const zipFileName = `Lina_System_Backup_${stamp}.zip`;
  const zipPath = path.join(backupsRoot, zipFileName);
  execFileSync('powershell', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${bundleDir}\\*' -DestinationPath '${zipPath}' -Force`
  ], { stdio: 'inherit' });

  console.log('Backup completed successfully:');
  console.log('  JSON (UI Restore-Ready):', jsonPath);
  console.log('  Excel Master Workbook:  ', xlsxPath);
  console.log('  CSV Folder:             ', csvDir);
  console.log('  ZIP Bundle:             ', zipPath);
  console.log('  Counts:', JSON.stringify(backupPayload.backup_metadata.counts));
}

main().catch(err => {
  console.error('Backup failed:', err.message);
  process.exit(1);
});
