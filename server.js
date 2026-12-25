'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool } = require('pg');
const { load, initialState, pwHash } = require('./logic');

const env = (k, d = '') => (process.env[k] || d).trim();
const must = (k) => env(k) || (console.error('Missing environment variable ' + k), process.exit(1));
const PORT = +env('PORT', '3000'), DATABASE_URL = must('DATABASE_URL'), SECRET = must('APP_SECRET');
const APP_URL = (env('APP_URL') || env('RENDER_EXTERNAL_URL') || `http://localhost:${PORT}`).replace(/\/+$/, '');
const PS_SECRET = env('PAYSTACK_SECRET_KEY'), PS_PUBLIC = env('PAYSTACK_PUBLIC_KEY'), PS_API = env('PAYSTACK_API_URL', 'https://api.paystack.co');
const RESEND = env('RESEND_API_KEY'), MAIL_FROM = env('MAIL_FROM');
const run = load({ publicKey: PS_PUBLIC, storageCap: +env('STORAGE_CAP_MB', '500') * 1e6 });
const pool = new Pool({ connectionString: DATABASE_URL, ssl: env('DATABASE_SSL') === 'on' ? { rejectUnauthorized: true } : undefined, max: 5 });

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true, message });
const hmac = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* ---------- database ---------- */
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_state (id int PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS app_state_backup (day date PRIMARY KEY, data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS files (id text PRIMARY KEY, content_type text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS mail_queue (id bigserial PRIMARY KEY, to_email text NOT NULL, subject text NOT NULL, body text NOT NULL, attempts int NOT NULL DEFAULT 0, sent_at timestamptz);`);
  await pool.query('INSERT INTO app_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [JSON.stringify(initialState())]);
  const email = env('ADMIN_EMAIL').toLowerCase(), pass = env('ADMIN_PASSWORD');
  await withState(async (d) => {
    if (d.users.some((u) => u.role === 'super_admin')) return { save: false };
    if (!email || pass.length < 12) { console.warn('No Super Admin yet: set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters), then redeploy.'); return { save: false }; }
    if (d.users.some((u) => u.email === email)) { console.warn('ADMIN_EMAIL already belongs to a school account; choose another.'); return { save: false }; }
    d.users.push({ id: 'u-' + crypto.randomBytes(16).toString('hex'), email, name: 'Platform Owner', pw: await pwHash(pass), verified: true, role: 'super_admin', at: Date.now() });
    return { save: true };
  });
}

/** One request at a time works on the state: a row lock makes this safe even with two instances. */
async function withState(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT data FROM app_state WHERE id = 1 FOR UPDATE');
    const d = rows[0].data, out = await fn(d, c);
    if (out.save) {
      // queue new emails in the same transaction; verification tokens are not kept in the outbox
      for (const m of [...d.outbox].reverse()) {
        const link = m.token ? `\n\n${APP_URL}/${{ invite: 'accept?invite', reset: 'reset-password?token' }[m.kind] || 'verify-email?token'}=${m.token}` : '';
        await c.query('INSERT INTO mail_queue (to_email, subject, body) VALUES ($1,$2,$3)', [m.to, m.subject, m.text + link]);
      }
      d.outbox = [];
      await c.query('INSERT INTO app_state_backup (day, data) SELECT current_date, data FROM app_state WHERE id = 1 ON CONFLICT (day) DO NOTHING');
      await c.query("DELETE FROM app_state_backup WHERE day < current_date - 14");
      await c.query('UPDATE app_state SET data = $1, updated_at = now() WHERE id = 1', [JSON.stringify(d)]);
    }
    await c.query(out.save ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

let chain = Promise.resolve();
const serial = (f) => { const p = chain.then(f); chain = p.catch(() => {}); return p; };

/** Runs one API route against the stored state. */
function call(method, url, body, token, before, after) {
  return serial(async () => {
    let result, failure;
    await withState(async (d, c) => {
      d.sessionExp = d.sessionExp || {};
      for (const [k, t] of Object.entries(d.sessionExp)) if (t < Date.now()) { delete d.sessionExp[k]; delete d.sessions[k]; }
      try {
        if (before) await before(d, c);
        const r = await run(d, method, url, body, token);
        result = r.result;
        if (url === '/auth/login') d.sessionExp[result.accessToken] = Date.now() + 12 * 3600e3;
        if (after) await after(d, result, c);
        return { save: r.dirty };
      } catch (e) { failure = e; return { save: !!e.dirty && url === '/auth/login' }; }
    });
    if (failure) throw failure;
    return result === undefined ? {} : JSON.parse(JSON.stringify(result));
  });
}

/* ---------- Paystack ---------- */
async function paystack(method, url, body) {
  if (!PS_SECRET) throw httpError(503, 'Online payments are not set up yet.');
  const r = await fetch(PS_API + url, { method, headers: { Authorization: 'Bearer ' + PS_SECRET, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) }).catch(() => null);
  const j = r && await r.json().catch(() => null);
  if (!r || !r.ok || !j?.status) throw httpError(502, 'Paystack: ' + (j?.message || 'could not be reached'));
  return j.data;
}
/** Finds a payment this service created. The amount to expect always comes from our own records. */
function findPayment(d, ref) {
  const s = (d.payments || []).find((p) => p.reference === ref);
  if (s) return { kind: 'sub', amount: s.amount, status: s.status, pay: s, school: s.school };
  for (const [school, w] of Object.entries(d.sc || {})) { const f = (w.fee?.pays || []).find((p) => p.reference === ref); if (f) return { kind: 'fee', amount: f.amount, status: f.status, pay: f, school }; }
  return null;
}
/** Asks Paystack what really happened: "success", "failed" or "pending". The browser is never believed. */
async function outcome(ref, expected) {
  const v = await paystack('GET', '/transaction/verify/' + encodeURIComponent(ref));
  if (v.status === 'success') {
    if (v.currency !== 'NGN' || v.amount !== expected) { console.error(`Payment ${ref}: expected ${expected} NGN, Paystack reports ${v.amount} ${v.currency}`); throw httpError(409, 'The amount paid does not match. Contact support with reference ' + ref); }
    return 'success';
  }
  return v.status === 'failed' ? 'failed' : 'pending';
}
const snapshot = async () => (await pool.query('SELECT data FROM app_state WHERE id = 1')).rows[0].data;

/** Settles a payment from the webhook or the reconciliation job (no signed-in user). */
async function settle(ref) {
  const found = findPayment(await snapshot(), ref);
  if (!found || found.status === 'success') return;
  const result = await outcome(ref, found.amount);
  if (result === 'pending') return;
  await serial(() => withState(async (d) => {
    const f = findPayment(d, ref);
    if (!f || f.status === 'success') return { save: false };
    // run the normal verify route as the person who started the payment, using a one-off session
    let user = f.pay.by, url = '/billing/verify';
    if (f.kind === 'fee') { const w = d.sc[f.school]; user = w.parents.find((p) => p.student === f.pay.student && p.user)?.user; url = '/school/' + d.schools.find((s) => s.id === f.school).slug + '/my/verify'; f.pay.status = 'pending'; }
    else if (result === 'success') f.pay.status = 'pending';
    if (!user) return { save: false };
    const once = 'sys-' + crypto.randomBytes(24).toString('hex'); d.sessions[once] = user;
    try { await run(d, 'POST', url, { reference: ref, simulate: result === 'success' ? 'success' : 'failed' }, once); } finally { delete d.sessions[once]; }
    return { save: true };
  }));
}

async function reconcile() {
  const d = await snapshot(), old = Date.now() - 5 * 60e3, week = Date.now() - 7 * 864e5;
  const all = [...(d.payments || []), ...Object.values(d.sc || {}).flatMap((w) => w.fee?.pays || [])];
  for (const p of all.filter((p) => ['pending', 'abandoned'].includes(p.status) && p.at < old && p.at > week)) await settle(p.reference).catch(() => {});
}

/* ---------- email ---------- */
let mailing = false;
async function sendMail() {
  if (mailing) return; mailing = true;
  try {
    const { rows } = await pool.query('SELECT * FROM mail_queue WHERE sent_at IS NULL AND attempts < 5 ORDER BY id LIMIT 10');
    for (const m of rows) {
      let ok = true;
      if (RESEND && MAIL_FROM) {
        const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + RESEND, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: MAIL_FROM, to: [m.to_email], subject: m.subject, text: m.body }), signal: AbortSignal.timeout(15000) }).catch(() => null);
        ok = !!r?.ok; if (!ok) console.error('Email failed', m.id, r?.status);
      } else console.log(`EMAIL (no provider set, not sent)\nTo: ${m.to_email}\nSubject: ${m.subject}\n${m.body}\n`);
      await pool.query(ok ? 'UPDATE mail_queue SET sent_at = now(), body = $2 WHERE id = $1' : 'UPDATE mail_queue SET attempts = attempts + 1 WHERE id = $1', ok ? [m.id, '(sent)'] : [m.id]);
    }
  } finally { mailing = false; }
}

/* ---------- files ---------- */
const MAGIC = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP',
  'application/pdf': (b) => b.subarray(0, 5).toString() === '%PDF-',
};
/** Stored records hold /api/files/<id>; every response gets a signed link that expires. */
function signLinks(v) {
  if (typeof v === 'string' && /^\/api\/files\/f-[0-9a-f]+$/.test(v)) { const e = Math.floor(Date.now() / 1000) + 6 * 3600; return `${v}?e=${e}&s=${hmac('get|' + v.split('/').pop() + '|' + e)}`; }
  if (Array.isArray(v)) return v.map(signLinks);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, signLinks(x)]));
  return v;
}

/* ---------- HTTP ---------- */
const hits = new Map();
function limit(key, max, ms) {
  const n = Date.now(), h = hits.get(key);
  if (!h || h.until < n) hits.set(key, { n: 1, until: n + ms }); else if (++h.n > max) throw httpError(429, 'Too many attempts. Please wait and try again.');
}
setInterval(() => { for (const [k, h] of hits) if (h.until < Date.now()) hits.delete(k); }, 60e3).unref();

const readBody = (req, max) => new Promise((ok, no) => {
  const parts = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > max) { no(httpError(413, 'Too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
});

const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline' https://js.paystack.co", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:", "connect-src 'self' https://api.paystack.co https://*.paystack.co https://*.paystack.com", 'frame-src https://checkout.paystack.com https://js.paystack.co',
  "form-action 'self'", "base-uri 'self'", "object-src 'none'", "frame-ancestors 'none'"].join('; ');
function headers(res) {
  res.setHeader('Content-Security-Policy', CSP); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (APP_URL.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}
const send = (res, status, body, type = 'application/json', cache = 'no-store') => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };

async function api(req, res, url) {
  const p = url.pathname.slice(4), method = req.method, ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
  limit('all|' + ip, 600, 60e3);
  if (p === '/health') { await pool.query('SELECT 1'); return send(res, 200, { ok: true }); }
  let m;
  if (method === 'GET' && (m = p.match(/^\/files\/(f-[0-9a-f]+)$/))) {
    const e = url.searchParams.get('e');
    if (!(+e > Date.now() / 1000) || !same(url.searchParams.get('s'), hmac('get|' + m[1] + '|' + e))) throw httpError(403, 'This link has expired');
    const { rows } = await pool.query('SELECT content_type, data FROM files WHERE id = $1', [m[1]]);
    if (!rows[0]) throw httpError(404, 'Not found');
    return send(res, 200, rows[0].data, rows[0].content_type, 'private, max-age=3600');
  }
  if (method === 'PUT' && (m = p.match(/^\/upload\/(f-[0-9a-f]+)$/))) {
    if (!same(url.searchParams.get('s'), hmac('put|' + m[1]))) throw httpError(403, 'Forbidden');
    const buf = await readBody(req, 6e6);
    await serial(() => withState(async (d, c) => {
      const f = d.files?.[m[1]];
      if (!f || f.status !== 'pending' || f.data) throw httpError(404, 'Upload not found');
      if (buf.length !== f.size || req.headers['content-type'] !== f.type || !MAGIC[f.type]?.(buf)) throw httpError(422, 'The file does not match what was announced');
      await c.query('INSERT INTO files (id, content_type, data) VALUES ($1,$2,$3)', [m[1], f.type, buf]);
      f.data = '/api/files/' + m[1];
      return { save: true };
    }));
    return send(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/webhooks/paystack') {
    const raw = await readBody(req, 1e6);
    if (!PS_SECRET || !same(req.headers['x-paystack-signature'] || '', crypto.createHmac('sha512', PS_SECRET).update(raw).digest('hex'))) throw httpError(403, 'Forbidden');
    const ev = JSON.parse(raw.toString('utf8'));
    if (ev.event === 'charge.success') await settle(String(ev.data?.reference || ''));
    return send(res, 200, { ok: true });
  }
  if (!['GET', 'POST'].includes(method) || /^\/demo(\/|$)/.test(p)) throw httpError(404, 'Not found');

  let body = {};
  if (method === 'POST') {
    const raw = await readBody(req, 256e3);
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { throw httpError(400, 'Invalid request'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Invalid request');
    delete body.simulate;
  }
  const token = (req.headers.authorization || '').replace(/^Bearer /, '') || null;
  if (p === '/auth/login') { limit('login|' + ip, 20, 15 * 60e3); limit('login|' + String(body.email).toLowerCase(), 10, 15 * 60e3); }
  if (p === '/auth/forgot') { limit('forgot|' + ip, 10, 3600e3); limit('forgot|' + String(body.email).trim().toLowerCase(), 5, 3600e3); }
  if (p === '/auth/reset') limit('reset|' + ip, 20, 3600e3);
  if (method === 'POST' && /^\/(register|public|guardian|staff)\//.test(p)) limit('public|' + ip, 30, 3600e3);
  if (method === 'GET' && /\/applications\//.test(p)) limit('track|' + ip, 30, 3600e3);
  // checks the browser also makes, repeated here because a browser can be bypassed
  const isEmail = (s) => typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s), text = (s, max = 250) => typeof s === 'string' && s.trim() && s.length <= max;
  if (p === '/register/school') {
    if (!isEmail(body.adminEmail) || !text(body.schoolName, 120) || !text(body.adminName, 100) || !['elementary', 'basic', 'high_school', 'college'].includes(body.category) || !text(body.city, 60) || !text(body.state, 60)) throw httpError(400, 'Please complete every field correctly.');
  }
  if (p === '/register/resend-verification' && !isEmail(body.email)) throw httpError(400, 'Enter a valid email address.');
  const newPassword = p === '/register/school' || (/\/accept$/.test(p) && /^\/(guardian|staff)\//.test(p));
  if (newPassword && !(typeof body.password === 'string' && body.password.length >= 10 && body.password.length <= 128)) throw httpError(400, 'Use a password of 10 to 128 characters.');

  const query = p + url.search;
  let before, after, m2;
  // billing and fee verification: ask Paystack first, then tell the rules what really happened
  if (method === 'POST' && (p === '/billing/verify' || /^\/school\/[^/]+\/my\/verify$/.test(p))) {
    await call('GET', '/auth/me', undefined, token);
    const found = findPayment(await snapshot(), body.reference);
    if (!found) throw httpError(404, 'Unknown payment');
    if (found.status !== 'success') {
      const result = await outcome(body.reference, found.amount);
      if (result === 'pending') return send(res, 200, { status: 'pending' });
      body.simulate = result;
      before = (d) => { const f = findPayment(d, body.reference); if (result === 'success' && f.status !== 'success') f.pay.status = 'pending'; };
    }
  }
  // a school's bank account becomes a Paystack subaccount, so fees are paid to the school
  if (method === 'POST' && (m2 = p.match(/^\/school\/([^/]+)\/fees\/settings$/))) {
    await call('GET', `/school/${m2[1]}/fees/settings`, undefined, token);   // permission check before talking to Paystack
    if (!text(body.businessName, 100) || !/^\d{3,6}$/.test(body.bankCode) || !/^\d{10}$/.test(body.accountNumber)) throw httpError(400, 'Enter the business name, bank code and 10-digit account number.');
    const sub = await paystack('POST', '/subaccount', { business_name: body.businessName, settlement_bank: body.bankCode, account_number: body.accountNumber, percentage_charge: 0 });
    after = (d) => { const s = d.schools.find((x) => x.slug === m2[1]); d.sc[s.id].fee.settings.subaccount = sub.subaccount_code; };
  }
  let result = await call(method, query, body, token, before, after);
  if (method === 'POST' && (m2 = p.match(/^\/school\/([^/]+)\/my\/pay$/))) {
    const d = await snapshot(), school = d.schools.find((s) => s.slug === m2[1]), code = d.sc[school.id].fee.settings?.subaccount;
    if (!code) throw httpError(409, 'This school has not set up online payments yet.');
    const me = await call('GET', '/auth/me', undefined, token);
    const init = await paystack('POST', '/transaction/initialize', { email: me.email, amount: result.amountKobo, currency: 'NGN', reference: result.reference, subaccount: code, bearer: 'subaccount' });
    result.accessCode = init.access_code;
  }
  if (result?.uploadUrl?.startsWith('demo:')) { const id = result.uploadUrl.slice(5); result.uploadUrl = `${APP_URL}/api/upload/${id}?s=${hmac('put|' + id)}`; }
  send(res, 200, signLinks(result));
}

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const APP_ROUTES = /^\/(s\/[a-z0-9-]+|schools|accept|reset-password|verify-email|login|register|parent|school|admin|privacy|terms)?\/?$/;
function site(req, res, url) {
  if (url.pathname === '/config.js') return send(res, 200, `window.EDUPRO_API=${JSON.stringify(APP_URL + '/api')};window.EDUPRO_DEMO=false;window.EDUPRO_PHASE9=true;` + (PS_PUBLIC ? `window.EDUPRO_PAYSTACK_KEY=${JSON.stringify(PS_PUBLIC)};` : ''), TYPES['.js'], 'no-cache');
  if (APP_ROUTES.test(url.pathname)) return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), TYPES['.html'], 'no-cache');
  const name = url.pathname.slice(1), known = fs.readdirSync(PUBLIC).includes(name);   // flat folder, exact names only
  if (known) return send(res, 200, fs.readFileSync(path.join(PUBLIC, name)), TYPES[path.extname(name)] || 'application/octet-stream', 'no-cache');
  send(res, 404, fs.readFileSync(path.join(PUBLIC, '404.html')), TYPES['.html']);
}

const server = http.createServer(async (req, res) => {
  headers(res);
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) await api(req, res, url); else site(req, res, url);
  } catch (e) {
    const known = Number.isInteger(e.status) && e.status >= 400;
    if (!known) console.error(e);
    if (!res.headersSent) send(res, known ? e.status : 500, { message: known ? e.message : 'Something went wrong' }); else res.end();
  }
});

migrate().then(() => {
  server.listen(PORT, () => console.log('EduPro running at ' + APP_URL));
  setInterval(() => sendMail().catch((e) => console.error(e)), 5000);
  setInterval(() => reconcile().catch((e) => console.error(e)), 10 * 60e3);
  setInterval(() => call('GET', '/public/stats').catch(() => {}), 3600e3);
}).catch((e) => { console.error(e); process.exit(1); });
