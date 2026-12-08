'use strict';
// Career pipeline CRM, self hosted. No external dependencies; needs Node 20 or newer.
// Configuration comes from environment variables, see README.md.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = process.env.CRM_DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PUBLIC = path.join(ROOT, 'public');

const PASSWORD_HASH = process.env.CRM_PASSWORD_HASH || '';   // from tools/hash-password.js
const SECRET = process.env.CRM_SECRET || '';                 // long random string, signs the login cookie
const API_TOKEN = process.env.CRM_API_TOKEN || '';           // for the scheduled research and sync tasks
const MISTRAL_KEY = process.env.MISTRAL_API_KEY || '';
const MISTRAL_URL = process.env.MISTRAL_URL || 'https://api.mistral.ai/v1/chat/completions';
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'mistral-large-latest';
const MISTRAL_MODEL_FAST = process.env.MISTRAL_MODEL_FAST || 'mistral-small-latest';
const SESSION_DAYS = 180;

if (!PASSWORD_HASH || SECRET.length < 32) {
  console.error('Set CRM_PASSWORD_HASH and CRM_SECRET (at least 32 characters) before starting.');
  process.exit(1);
}

fs.mkdirSync(BLOB_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

/* ---------- storage: one JSON file, written atomically ---------- */

let store = { rev: 0, docs: {} };
if (fs.existsSync(DB_FILE)) store = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, DB_FILE);
  }, 50);
}
function dailyBackup() {
  const day = new Date().toISOString().slice(0, 10);
  const f = path.join(BACKUP_DIR, `db-${day}.json`);
  if (!fs.existsSync(f) && fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, f);
  const files = fs.readdirSync(BACKUP_DIR).filter(n => n.startsWith('db-')).sort();
  while (files.length > 30) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
}
dailyBackup();
setInterval(dailyBackup, 3600e3).unref();

const SEG = /^[A-Za-z0-9_.@-]{1,200}$/;
function checkPath(p, wantDoc) {
  if (typeof p !== 'string') return false;
  const parts = p.split('/');
  if (!parts.every(s => SEG.test(s) && s !== '.' && s !== '..')) return false;
  return wantDoc ? parts.length % 2 === 0 : parts.length % 2 === 1;
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function deepMerge(a, b) {
  const out = isObj(a) ? { ...a } : {};
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
  return out;
}
function setDotted(obj, key, val) {
  const ks = key.split('.');
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) { if (!isObj(o[ks[i]])) o[ks[i]] = {}; o = o[ks[i]]; }
  o[ks[ks.length - 1]] = val;
}
function applyFields(base, fields) {
  const out = structuredClone(base || {});
  for (const [k, v] of Object.entries(fields)) {
    if (k.includes('.')) setDotted(out, k, v);
    else out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}
function listCollection(col) {
  const prefix = col + '/';
  const out = [];
  for (const [p, d] of Object.entries(store.docs)) {
    if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) out.push({ id: p.slice(prefix.length), ...d });
  }
  return out;
}
function write(p, op, data, ifVersion) {
  const cur = store.docs[p];
  if (ifVersion !== undefined && ifVersion !== null && (!cur || cur.version !== ifVersion)) {
    const e = new Error('version conflict'); e.status = 409; throw e;
  }
  if (op === 'delete') {
    delete store.docs[p];
  } else {
    if (!isObj(data)) { const e = new Error('data must be an object'); e.status = 400; throw e; }
    let next;
    if (op === 'set') next = data;
    else if (op === 'merge') next = applyFields(cur ? cur.data : {}, data);
    else if (op === 'update') {
      if (!cur) { const e = new Error('not found'); e.status = 404; throw e; }
      next = applyFields(cur.data, data);
    } else { const e = new Error('unknown op'); e.status = 400; throw e; }
    store.docs[p] = { data: next, version: (cur ? cur.version : 0) + 1, updatedAt: new Date().toISOString() };
  }
  store.rev++;
  persist();
  return store.docs[p] || null;
}

/* ---------- auth ---------- */

function verifyPassword(pw) {
  // format: pbkdf2:iterations:saltB64:hashB64 (PBKDF2 with SHA 256)
  const [alg, iter, salt, hash] = PASSWORD_HASH.split(':');
  if (alg !== 'pbkdf2' || !(+iter >= 100000)) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.pbkdf2Sync(String(pw), Buffer.from(salt, 'base64'), +iter, want.length, 'sha256');
  return crypto.timingSafeEqual(want, got);
}
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeSession() {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const v = `${exp}.${crypto.randomBytes(12).toString('base64url')}`;
  return `${v}.${sign(v)}`;
}
function validSession(tok) {
  if (!tok) return false;
  const i = tok.lastIndexOf('.');
  const v = tok.slice(0, i), s = tok.slice(i + 1);
  const want = sign(v);
  if (s.length !== want.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want))) return false;
  return +v.split('.')[0] > Date.now();
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = c.slice(i + 1).trim(); });
  return out;
}
function authed(req) {
  const h = req.headers.authorization || '';
  if (API_TOKEN && h.startsWith('Bearer ')) {
    const t = Buffer.from(h.slice(7)), w = Buffer.from(API_TOKEN);
    if (t.length === w.length && crypto.timingSafeEqual(t, w)) return 'token';
  }
  return validSession(cookies(req).crm_session) ? 'user' : null;
}
const failures = new Map();
function rateLimited(ip) {
  const f = failures.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 15 * 60e3) { failures.delete(ip); return false; }
  return f.n >= 10;
}
function noteFailure(ip) {
  const f = failures.get(ip) || { n: 0, t: Date.now() };
  f.n++; failures.set(ip, f);
}

/* ---------- http helpers ---------- */

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};
function send(res, status, body, type = 'application/json', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(type === 'application/json' ? JSON.stringify(body) : String(body));
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra });
  res.end(buf);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit = 2e6) {
  const b = await readBody(req, limit);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function serveStatic(res, file) {
  const p = path.join(PUBLIC, file);
  if (!p.startsWith(PUBLIC + path.sep) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
  const cache = file.startsWith('fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  send(res, 200, fs.readFileSync(p), TYPES[path.extname(p)] || 'application/octet-stream', { 'Cache-Control': cache });
}

/* ---------- AI drafting via Mistral (EU) ---------- */

async function sample(prompt, tier) {
  if (!MISTRAL_KEY) return { status: 503, body: { code: 'sampling_disabled', message: 'No Mistral key configured' } };
  const r = await fetch(MISTRAL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MISTRAL_KEY}` },
    body: JSON.stringify({ model: tier === 'complex' ? MISTRAL_MODEL : MISTRAL_MODEL_FAST, messages: [{ role: 'user', content: prompt }], max_tokens: 8000, temperature: 0.4 })
  });
  if (r.status === 429) return { status: 429, body: { code: 'rate_limited', message: 'Mistral rate limit' } };
  if (!r.ok) return { status: 502, body: { code: 'upstream_error', message: `Mistral answered ${r.status}` } };
  const j = await r.json();
  const c = j.choices && j.choices[0];
  return { status: 200, body: { text: (c && c.message && c.message.content) || '', truncated: !!(c && c.finish_reason === 'length') } };
}

/* ---------- routes ---------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
  try {
    if (p === '/api/login' && req.method === 'POST') {
      if (rateLimited(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const { password } = await readJson(req, 4096);
      if (!verifyPassword(password || '')) { noteFailure(ip); return send(res, 401, { error: 'Wrong password' }); }
      failures.delete(ip);
      return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': `crm_session=${makeSession()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}` });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': 'crm_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (p === '/login' || p === '/login.html') return serveStatic(res, 'login.html');
    if (p.startsWith('/fonts/') || p === '/manifest.webmanifest' || p === '/icon.png') return serveStatic(res, p.slice(1));
    if (p === '/favicon.ico') return serveStatic(res, 'icon.png');

    const who = authed(req);
    if (!who) {
      if (p.startsWith('/api/') || p.startsWith('/_blob/')) return send(res, 401, { error: 'Sign in first' });
      res.writeHead(302, { Location: '/login', ...SEC_HEADERS }); return res.end();
    }
    // a browser session must send this header on writes, which blocks cross site form posts
    if (who === 'user' && req.method !== 'GET' && req.headers['x-crm'] !== '1') return send(res, 403, { error: 'Missing header' });

    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    if (p === '/shim.js') return serveStatic(res, 'shim.js');

    if (p === '/api/rev' && req.method === 'GET') return send(res, 200, { rev: store.rev, ai: !!MISTRAL_KEY });

    if (p === '/api/col' && req.method === 'GET') {
      const col = url.searchParams.get('path');
      if (!checkPath(col, false)) return send(res, 400, { error: 'bad collection path' });
      return send(res, 200, { rev: store.rev, docs: listCollection(col) });
    }
    if (p === '/api/doc' && req.method === 'GET') {
      const dp = url.searchParams.get('path');
      if (!checkPath(dp, true)) return send(res, 400, { error: 'bad document path' });
      const d = store.docs[dp];
      return send(res, 200, d ? { exists: true, ...d } : { exists: false });
    }
    if (p === '/api/doc' && req.method === 'POST') {
      const { path: dp, op, data, ifVersion } = await readJson(req);
      if (!checkPath(dp, true)) return send(res, 400, { error: 'bad document path' });
      const d = write(dp, op, data, ifVersion);
      return send(res, 200, { ok: true, version: d ? d.version : null });
    }
    if (p === '/api/add' && req.method === 'POST') {
      const { path: col, data } = await readJson(req);
      if (!checkPath(col, false)) return send(res, 400, { error: 'bad collection path' });
      const id = crypto.randomBytes(10).toString('base64url').replace(/[-_]/g, 'x');
      write(`${col}/${id}`, 'set', data);
      return send(res, 200, { ok: true, id });
    }
    if (p === '/api/export' && req.method === 'GET') {
      const blobs = {};
      for (const f of fs.readdirSync(BLOB_DIR).filter(n => !n.endsWith('.json'))) {
        const meta = fs.existsSync(path.join(BLOB_DIR, f + '.json')) ? JSON.parse(fs.readFileSync(path.join(BLOB_DIR, f + '.json'), 'utf8')) : {};
        blobs[f] = { ...meta, data: fs.readFileSync(path.join(BLOB_DIR, f)).toString('base64') };
      }
      const docs = Object.fromEntries(Object.entries(store.docs).map(([k, v]) => [k, v.data]));
      return send(res, 200, { format: 'career-crm-export', version: 1, exported: new Date().toISOString(), count: Object.keys(docs).length, docs, blobs }, 'application/json',
        { 'Content-Disposition': `attachment; filename="career-crm-export-${new Date().toISOString().slice(0, 10)}.json"` });
    }
    if (p === '/api/import' && req.method === 'POST') {
      if (who !== 'user') return send(res, 403, { error: 'Import only from the signed in page' });
      const j = await readJson(req, 60e6);
      if (j.format !== 'career-crm-export' || !isObj(j.docs)) return send(res, 400, { error: 'Not a CRM export file' });
      if (Object.keys(store.docs).length && url.searchParams.get('replace') !== '1') return send(res, 409, { error: 'The CRM already has data' });
      if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, path.join(BACKUP_DIR, `before-import-${Date.now()}.json`));
      const now = new Date().toISOString();
      store = { rev: store.rev + 1, docs: {} };
      for (const [k, v] of Object.entries(j.docs)) if (checkPath(k, true) && isObj(v)) store.docs[k] = { data: v, version: 1, updatedAt: now };
      let blobs = 0;
      for (const [id, b] of Object.entries(j.blobs || {})) {
        if (!SEG.test(id) || !b || !b.data) continue;
        fs.writeFileSync(path.join(BLOB_DIR, id), Buffer.from(b.data, 'base64'));
        fs.writeFileSync(path.join(BLOB_DIR, id + '.json'), JSON.stringify({ type: b.type || 'application/octet-stream', name: b.name || '' }));
        blobs++;
      }
      persist();
      return send(res, 200, { ok: true, docs: Object.keys(store.docs).length, blobs });
    }
    if (p === '/api/sample' && req.method === 'POST') {
      const { prompt, tier } = await readJson(req, 400e3);
      if (typeof prompt !== 'string' || !prompt) return send(res, 400, { code: 'invalid_request' });
      const r = await sample(prompt, tier);
      return send(res, r.status, r.body);
    }
    if (p === '/api/upload' && req.method === 'POST') {
      const buf = await readBody(req, 25e6);
      const id = crypto.randomBytes(12).toString('hex');
      fs.writeFileSync(path.join(BLOB_DIR, id), buf);
      fs.writeFileSync(path.join(BLOB_DIR, id + '.json'), JSON.stringify({ type: String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), name: decodeURIComponent(String(req.headers['x-filename'] || '')).slice(0, 200) }));
      return send(res, 200, { ok: true, id });
    }
    if (p.startsWith('/_blob/') && req.method === 'GET') {
      const id = p.slice(7);
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || !fs.existsSync(path.join(BLOB_DIR, id))) return send(res, 404, 'Not found', 'text/plain');
      const meta = fs.existsSync(path.join(BLOB_DIR, id + '.json')) ? JSON.parse(fs.readFileSync(path.join(BLOB_DIR, id + '.json'), 'utf8')) : {};
      const safeName = String(meta.name || id).replace(/[^\w. -]/g, '_');
      return send(res, 200, fs.readFileSync(path.join(BLOB_DIR, id)), 'application/octet-stream', { 'Content-Disposition': `attachment; filename="${safeName}"`, 'X-Original-Type': String(meta.type || '') });
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    return send(res, status, { error: status === 500 ? 'Server error' : e.message });
  }
});

const PORT = +(process.env.PORT || 8100);
const HOST = process.env.IP || process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => console.log(`CRM listening on ${HOST}:${PORT}`));
process.on('SIGTERM', () => { clearTimeout(saveTimer); fs.writeFileSync(DB_FILE, JSON.stringify(store)); process.exit(0); });
