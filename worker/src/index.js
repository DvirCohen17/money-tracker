// MoneyTracker API on Cloudflare Workers + D1.
// Static files are served by the Workers "assets" feature (free, not counted as Worker requests);
// only /api/* reaches this script (see wrangler.toml: run_worker_first).
//
// Auth: email + password, PBKDF2-SHA256 (Web Crypto), HS256 JWT bearer tokens (no cookies).
// Data: one JSON budget document per account, stored in D1. Last write wins.

import { subscriptionCatalog } from './catalog.js';

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const MAX_STATE_CHARS = 1_800_000;            // D1 limits a row to 2 MB
const TOKEN_TTL_SECONDS = 30 * 24 * 3600;
const DEFAULT_PBKDF2_ITERATIONS = 100_000;    // Workers' maximum for PBKDF2
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const enc = new TextEncoder();

class HttpError extends Error {
  constructor(status, message, headers) { super(message); this.status = status; this.headers = headers; }
}

/* ---------- small helpers ---------- */
const b64 = {
  enc: (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); },
  dec: (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0)),
};
const b64u = {
  enc: (buf) => b64.enc(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (str) => b64.dec(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)),
  encStr: (s) => b64u.enc(enc.encode(s)),
};
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
const nowIso = () => new Date().toISOString();

function iterationsFor(env) {
  const n = Number(env.PBKDF2_ITERATIONS);
  return Number.isInteger(n) && n >= 1000 && n <= 100_000 ? n : DEFAULT_PBKDF2_ITERATIONS;
}

/* ---------- passwords ---------- */
async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}
async function hashPassword(password, env) {
  const iterations = iterationsFor(env);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$${iterations}$${b64.enc(salt)}$${b64.enc(hash)}`;
}
async function verifyPassword(password, stored, env) {
  // A missing user is verified against a dummy hash so timing does not reveal which emails exist.
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') {
    await pbkdf2(password, new Uint8Array(16), iterationsFor(env));
    return false;
  }
  const iterations = Math.min(Number(parts[1]) || DEFAULT_PBKDF2_ITERATIONS, 100_000);
  const expected = b64.dec(parts[3]);
  const actual = await pbkdf2(password, b64.dec(parts[2]), iterations);
  return timingSafeEqual(actual, expected);
}

/* ---------- JWT (HS256) ---------- */
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signJwt(payload, env) {
  const iat = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat, exp: iat + TOKEN_TTL_SECONDS };
  const head = b64u.encStr(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = `${head}.${b64u.encStr(JSON.stringify(body))}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env.JWT_SECRET), enc.encode(data));
  return `${data}.${b64u.enc(sig)}`;
}
async function verifyJwt(token, env) {
  const [h, p, s] = String(token || '').split('.');
  if (!h || !p || !s) throw new Error('malformed');
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env.JWT_SECRET), b64u.dec(s), enc.encode(`${h}.${p}`));
  if (!ok) throw new Error('bad signature');
  const header = JSON.parse(new TextDecoder().decode(b64u.dec(h)));
  if (header.alg !== 'HS256') throw new Error('bad alg');
  const payload = JSON.parse(new TextDecoder().decode(b64u.dec(p)));
  if (!payload.exp || payload.exp < Date.now() / 1000) throw new Error('expired');
  return payload;
}

/* ---------- responses ---------- */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extra },
  });
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
async function readJson(request, limit = 2_000_000) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > limit) throw new HttpError(413, 'payload too large');
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, 'payload too large');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'invalid json'); }
}

/* ---------- rate limiting (D1-backed fixed window) ---------- */
async function rateLimit(env, key, max, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(k,n,reset) VALUES(?,1,?)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN reset <= ? THEN 1 ELSE n + 1 END,
       reset = CASE WHEN reset <= ? THEN ? ELSE reset END
     RETURNING n, reset`,
  ).bind(key, now + windowSeconds, now, now, now + windowSeconds).first();
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM rate_limits WHERE reset <= ?').bind(now).run();
  if (row.n > max) {
    throw new HttpError(429, 'too many attempts, try again later', { 'Retry-After': String(Math.max(1, row.reset - now)) });
  }
}
const clientIp = (request) => request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
const authLimit = (request, env, scope) => rateLimit(env, `${scope}:${clientIp(request)}`, 30, 15 * 60);

/* ---------- validation ---------- */
function validateCredentials({ email, name, password }, { needName = false } = {}) {
  if (!EMAIL_RE.test(email) || email.length > 254) return 'invalid email';
  if (needName && (!name || name.length > 80)) return 'invalid name';
  if (password !== undefined && (String(password).length < MIN_PASSWORD || String(password).length > MAX_PASSWORD)) return 'password too short';
  return null;
}

/* ---------- data access ---------- */
const userView = (env, id) => env.DB.prepare('SELECT id,email,name,created_at AS createdAt FROM users WHERE id=?').bind(id).first();
async function householdView(env, householdId) {
  const { results } = await env.DB.prepare('SELECT id,name,role,created_at AS createdAt FROM household_members WHERE household_id=? ORDER BY id').bind(householdId).all();
  return results;
}
async function ensureHouseholdData(env, householdId) {
  const row = await env.DB.prepare('SELECT state_json,updated_at FROM household_data WHERE household_id=?').bind(householdId).first();
  if (row) return row;
  const now = nowIso();
  await env.DB.prepare('INSERT OR IGNORE INTO household_data(household_id,state_json,updated_at) VALUES(?,?,?)').bind(householdId, '{}', now).run();
  return { state_json: '{}', updated_at: now };
}
async function authenticate(request, env) {
  if (!env.JWT_SECRET) throw new HttpError(500, 'server is not configured');
  try {
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const payload = await verifyJwt(token, env);
    const h = await env.DB.prepare('SELECT id,owner_user_id FROM households WHERE id=?').bind(payload.householdId).first();
    if (!h || Number(h.owner_user_id) !== Number(payload.id)) throw new Error('invalid household');
    const u = await env.DB.prepare('SELECT password_changed_at FROM users WHERE id=?').bind(payload.id).first();
    if (!u) throw new Error('no user');
    if (u.password_changed_at && payload.iat * 1000 < Date.parse(u.password_changed_at) - 1000) throw new Error('token predates password change');
    return { user: payload, householdId: h.id };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(401, 'unauthorized');
  }
}
const tokenFor = (env, u, householdId) => signJwt({ id: u.id, name: u.name, email: u.email, householdId }, env);

/* ---------- handlers ---------- */
async function register(request, env) {
  if (!env.JWT_SECRET) throw new HttpError(500, 'server is not configured');
  await authLimit(request, env, 'register');
  const body = await readJson(request, 50_000);
  if (!body.email || !body.name || !body.password) throw new HttpError(400, 'missing fields');
  if (String(env.ALLOW_REGISTRATION) === 'false') throw new HttpError(403, 'registration is closed');
  const email = String(body.email).trim().toLowerCase();
  const name = String(body.name).trim();
  const password = String(body.password);
  const bad = validateCredentials({ email, name, password }, { needName: true });
  if (bad) throw new HttpError(400, bad);
  const now = nowIso();
  const hash = await hashPassword(password, env);
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users(email,name,password_hash,created_at) VALUES(?,?,?,?)').bind(email, name, hash, now),
      env.DB.prepare('INSERT INTO households(owner_user_id,created_at,updated_at) SELECT id,?,? FROM users WHERE email=?').bind(now, now, email),
      env.DB.prepare("INSERT INTO household_members(household_id,name,role,created_at) SELECT h.id,?,'owner',? FROM households h JOIN users u ON u.id=h.owner_user_id WHERE u.email=?").bind(name, now, email),
      env.DB.prepare("INSERT INTO household_data(household_id,state_json,updated_at) SELECT h.id,'{}',? FROM households h JOIN users u ON u.id=h.owner_user_id WHERE u.email=?").bind(now, email),
    ]);
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e.message || e))) throw new HttpError(409, 'email already exists');
    throw e;
  }
  const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  return json({ ok: true, user: await userView(env, u.id) }, 201);
}

async function login(request, env) {
  if (!env.JWT_SECRET) throw new HttpError(500, 'server is not configured');
  await authLimit(request, env, 'login');
  const { email, password } = await readJson(request, 50_000);
  const e = String(email || '').trim().toLowerCase();
  const u = await env.DB.prepare('SELECT id,name,email,password_hash FROM users WHERE email=?').bind(e).first();
  const ok = await verifyPassword(String(password || ''), u?.password_hash, env);
  if (!u || !ok) throw new HttpError(401, 'invalid credentials');
  let h = await env.DB.prepare('SELECT id FROM households WHERE owner_user_id=?').bind(u.id).first();
  if (!h) {
    const now = nowIso();
    await env.DB.prepare('INSERT OR IGNORE INTO households(owner_user_id,created_at,updated_at) VALUES(?,?,?)').bind(u.id, now, now).run();
    h = await env.DB.prepare('SELECT id FROM households WHERE owner_user_id=?').bind(u.id).first();
    await env.DB.prepare("INSERT OR IGNORE INTO household_members(household_id,name,role,created_at) VALUES(?,?,'owner',?)").bind(h.id, u.name, now).run();
    await ensureHouseholdData(env, h.id);
  }
  const token = await tokenFor(env, u, h.id);
  return json({ token, user: { ...(await userView(env, u.id)), householdId: h.id }, household: await householdView(env, h.id) });
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/api/health' && method === 'GET') {
    await env.DB.prepare('SELECT 1').first();
    return json({ ok: true, db: 'd1', persistent: true, configured: !!env.JWT_SECRET, registration: String(env.ALLOW_REGISTRATION) !== 'false' });
  }
  if (path === '/api/register' && method === 'POST') return register(request, env);
  if (path === '/api/login' && method === 'POST') return login(request, env);

  if (path === '/api/subscriptions/catalog' && method === 'GET') {
    return json({ country: 'IL', currency: 'ILS', catalog: subscriptionCatalog, updatedAt: nowIso(), updated: false, checkedMonth: nowIso().slice(0, 7) });
  }

  if (!path.startsWith('/api/')) throw new HttpError(404, 'not found');
  // Everything below requires a valid session.
  const { user, householdId } = await authenticate(request, env);

  if (path === '/api/me' && method === 'GET') return json({ ...(await userView(env, user.id)), householdId });

  if (path === '/api/me' && method === 'PUT') {
    const body = await readJson(request, 50_000);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    if (!name || !email) throw new HttpError(400, 'missing fields');
    const bad = validateCredentials({ email, name }, { needName: true });
    if (bad) throw new HttpError(400, bad);
    const now = nowIso();
    try {
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET name=?,email=? WHERE id=?').bind(name, email, user.id),
        env.DB.prepare("UPDATE household_members SET name=? WHERE household_id=? AND role='owner'").bind(name, householdId),
        env.DB.prepare('UPDATE households SET updated_at=? WHERE id=?').bind(now, householdId),
      ]);
    } catch (e) {
      if (/UNIQUE|constraint/i.test(String(e.message || e))) throw new HttpError(409, 'email already exists');
      throw e;
    }
    return json({ user: { ...(await userView(env, user.id)), householdId }, household: await householdView(env, householdId) });
  }

  if (path === '/api/me/password' && method === 'POST') {
    await authLimit(request, env, 'password');
    const body = await readJson(request, 50_000);
    const current = String(body.currentPassword || '');
    const next = String(body.newPassword || '');
    if (next.length < MIN_PASSWORD || next.length > MAX_PASSWORD) throw new HttpError(400, 'password too short');
    const u = await env.DB.prepare('SELECT id,name,email,password_hash FROM users WHERE id=?').bind(user.id).first();
    if (!u || !(await verifyPassword(current, u.password_hash, env))) throw new HttpError(403, 'wrong password');
    await env.DB.prepare('UPDATE users SET password_hash=?,password_changed_at=? WHERE id=?').bind(await hashPassword(next, env), nowIso(), u.id).run();
    return json({ ok: true, token: await tokenFor(env, u, householdId) });
  }

  if (path === '/api/me' && method === 'DELETE') {
    await authLimit(request, env, 'delete');
    const body = await readJson(request, 50_000);
    const u = await env.DB.prepare('SELECT password_hash FROM users WHERE id=?').bind(user.id).first();
    if (!u || !(await verifyPassword(String(body.password || ''), u.password_hash, env))) throw new HttpError(403, 'wrong password');
    await env.DB.prepare('DELETE FROM users WHERE id=?').bind(user.id).run();
    return json({ ok: true });
  }

  if (path === '/api/household' && method === 'GET') return json({ members: await householdView(env, householdId) });

  if (path === '/api/household/members' && method === 'POST') {
    const body = await readJson(request, 10_000);
    const name = String(body.name || '').trim();
    if (!name) throw new HttpError(400, 'name required');
    if (name.length > 80) throw new HttpError(400, 'name too long');
    try {
      await env.DB.prepare("INSERT INTO household_members(household_id,name,role,created_at) VALUES(?,?,'member',?)").bind(householdId, name, nowIso()).run();
    } catch (e) {
      if (/UNIQUE|constraint/i.test(String(e.message || e))) throw new HttpError(409, 'member already exists');
      throw e;
    }
    const member = await env.DB.prepare('SELECT id,name,role,created_at AS createdAt FROM household_members WHERE household_id=? AND name=?').bind(householdId, name).first();
    return json({ member, members: await householdView(env, householdId) }, 201);
  }

  const memberMatch = path.match(/^\/api\/household\/members\/(\d+)$/);
  if (memberMatch && method === 'PUT') {
    const id = Number(memberMatch[1]);
    const body = await readJson(request, 10_000);
    const name = String(body.name || '').trim();
    if (!name) throw new HttpError(400, 'name required');
    const member = await env.DB.prepare('SELECT id FROM household_members WHERE id=? AND household_id=?').bind(id, householdId).first();
    if (!member) throw new HttpError(404, 'member not found');
    try {
      await env.DB.prepare('UPDATE household_members SET name=? WHERE id=? AND household_id=?').bind(name, id, householdId).run();
    } catch (e) {
      if (/UNIQUE|constraint/i.test(String(e.message || e))) throw new HttpError(409, 'member already exists');
      throw e;
    }
    return json({ members: await householdView(env, householdId) });
  }
  if (memberMatch && method === 'DELETE') {
    const id = Number(memberMatch[1]);
    const member = await env.DB.prepare('SELECT role FROM household_members WHERE id=? AND household_id=?').bind(id, householdId).first();
    if (!member) throw new HttpError(404, 'member not found');
    if (member.role === 'owner') throw new HttpError(400, 'owner cannot be removed');
    await env.DB.prepare('DELETE FROM household_members WHERE id=? AND household_id=?').bind(id, householdId).run();
    return json({ members: await householdView(env, householdId) });
  }

  if (path === '/api/state' && method === 'GET') {
    const row = await ensureHouseholdData(env, householdId);
    return json({ state: JSON.parse(row.state_json || '{}'), updatedAt: row.updated_at });
  }
  if (path === '/api/state' && method === 'PUT') {
    const body = await readJson(request, MAX_STATE_CHARS + 10_000);
    const state = body.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new HttpError(400, 'invalid state');
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_STATE_CHARS) throw new HttpError(413, 'state too large');
    const current = await ensureHouseholdData(env, householdId);
    const now = nowIso();
    await env.DB.batch([
      env.DB.prepare('UPDATE household_data SET state_json=?,updated_at=? WHERE household_id=?').bind(serialized, now, householdId),
      env.DB.prepare('UPDATE households SET updated_at=? WHERE id=?').bind(now, householdId),
    ]);
    return json({ ok: true, updatedAt: now, previousUpdatedAt: current.updated_at, clientUpdatedAt: body.updatedAt ? String(body.updatedAt) : null });
  }

  throw new HttpError(404, 'not found');
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(request, env);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, { ...cors, ...(e.headers || {}) });
      console.error('unhandled', e && e.stack || e);
      return json({ error: 'server error' }, 500, cors);
    }
  },
};
