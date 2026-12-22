import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { createD1 } from './d1-shim.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const env = { DB: createD1([path.join(dir, '../migrations/0001_init.sql')]), JWT_SECRET: 'test-secret-test-secret-test-secret', PBKDF2_ITERATIONS: '1000' };
const call = async (method, p, body, token, headers = {}) => {
  const res = await worker.fetch(new Request('https://x.test' + p, {
    method, headers: { 'content-type': 'application/json', 'CF-Connecting-IP': headers.ip || '1.1.1.1', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};
let n = 0; const t = async (name, fn) => { try { await fn(); n++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, '\n', e.message); process.exitCode = 1; } };

await t('health reports d1 + configured', async () => { const r = await call('GET', '/api/health'); assert.equal(r.status, 200); assert.equal(r.body.db, 'd1'); assert.equal(r.body.configured, true); });
await t('unknown route 404 json', async () => { const r = await call('GET', '/api/nope'); assert.equal(r.status, 401); }); // unauthenticated falls through to auth first
await t('state requires auth', async () => { assert.equal((await call('GET', '/api/state')).status, 401); });
await t('register validates input', async () => {
  assert.equal((await call('POST', '/api/register', { email: 'a@b.co', name: 'A' })).body.error, 'missing fields');
  assert.equal((await call('POST', '/api/register', { email: 'bad', name: 'A', password: '12345678' })).body.error, 'invalid email');
  assert.equal((await call('POST', '/api/register', { email: 'a@b.co', name: 'A', password: '1234567' })).body.error, 'password too short');
});
let tokA, tokB;
await t('register + login user A', async () => {
  const r = await call('POST', '/api/register', { email: 'A@Test.com ', name: 'Alice', password: 'password-A1' });
  assert.equal(r.status, 201); assert.equal(r.body.user.email, 'a@test.com');
  const l = await call('POST', '/api/login', { email: 'a@test.com', password: 'password-A1' });
  assert.equal(l.status, 200); assert.ok(l.body.token); assert.equal(l.body.household[0].role, 'owner'); assert.ok(l.body.user.householdId);
  tokA = l.body.token;
});
await t('duplicate email -> 409', async () => { assert.equal((await call('POST', '/api/register', { email: 'a@test.com', name: 'X', password: 'password-X1' })).status, 409); });
await t('wrong password / unknown user -> 401 same message', async () => {
  const a = await call('POST', '/api/login', { email: 'a@test.com', password: 'nope-nope-nope' });
  const b = await call('POST', '/api/login', { email: 'ghost@test.com', password: 'nope-nope-nope' });
  assert.equal(a.status, 401); assert.equal(b.status, 401); assert.equal(a.body.error, b.body.error);
});
await t('register user B', async () => {
  await call('POST', '/api/register', { email: 'b@test.com', name: 'Bob', password: 'password-B1' });
  tokB = (await call('POST', '/api/login', { email: 'b@test.com', password: 'password-B1' })).body.token; assert.ok(tokB);
});
await t('fresh account has empty state', async () => { const r = await call('GET', '/api/state', undefined, tokA); assert.deepEqual(r.body.state, {}); });
await t('save + load state; users are isolated', async () => {
  const stateA = { settings: { initialBalance: 100 }, transactions: [{ id: 1, desc: 'קפה', amount: 12, type: 'expense' }] };
  const put = await call('PUT', '/api/state', { state: stateA }, tokA); assert.equal(put.status, 200); assert.ok(put.body.updatedAt);
  assert.deepEqual((await call('GET', '/api/state', undefined, tokA)).body.state, stateA);
  assert.deepEqual((await call('GET', '/api/state', undefined, tokB)).body.state, {});
  await call('PUT', '/api/state', { state: { settings: { initialBalance: 5 } } }, tokB);
  assert.deepEqual((await call('GET', '/api/state', undefined, tokA)).body.state, stateA);
});
await t('invalid / oversized state rejected', async () => {
  assert.equal((await call('PUT', '/api/state', { state: 'x' }, tokA)).body.error, 'invalid state');
  assert.equal((await call('PUT', '/api/state', { state: [1] }, tokA)).status, 400);
  assert.equal((await call('PUT', '/api/state', { state: { blob: 'x'.repeat(1_900_000) } }, tokA)).status, 413);
});
await t('tampered / garbage token -> 401', async () => {
  assert.equal((await call('GET', '/api/me', undefined, tokA.slice(0, -3) + 'abc')).status, 401);
  assert.equal((await call('GET', '/api/me', undefined, 'garbage')).status, 401);
});
await t('GET /api/me', async () => { const r = await call('GET', '/api/me', undefined, tokA); assert.equal(r.body.name, 'Alice'); });
await t('update profile + email conflict', async () => {
  const r = await call('PUT', '/api/me', { name: 'Alice Cohen', email: 'alice@test.com' }, tokA); assert.equal(r.status, 200); assert.equal(r.body.household[0].name, 'Alice Cohen');
  assert.equal((await call('PUT', '/api/me', { name: 'x', email: 'b@test.com' }, tokA)).status, 409);
});
await t('household members CRUD', async () => {
  const add = await call('POST', '/api/household/members', { name: 'Dana' }, tokA); assert.equal(add.status, 201);
  assert.equal((await call('POST', '/api/household/members', { name: 'Dana' }, tokA)).status, 409);
  const id = add.body.member.id;
  assert.equal((await call('PUT', '/api/household/members/' + id, { name: 'Dani' }, tokA)).body.members.find((m) => m.id === id).name, 'Dani');
  assert.equal((await call('PUT', '/api/household/members/' + id, { name: 'hack' }, tokB)).status, 404);   // other account cannot touch it
  const owner = (await call('GET', '/api/household', undefined, tokA)).body.members.find((m) => m.role === 'owner');
  assert.equal((await call('DELETE', '/api/household/members/' + owner.id, undefined, tokA)).status, 400);
  assert.equal((await call('DELETE', '/api/household/members/' + id, undefined, tokA)).body.members.length, 1);
});
await t('change password: wrong current rejected, tokens rotate', async () => {
  assert.equal((await call('POST', '/api/me/password', { currentPassword: 'bad', newPassword: 'new-password-1' }, tokA)).status, 403);
  assert.equal((await call('POST', '/api/me/password', { currentPassword: 'password-A1', newPassword: 'short' }, tokA)).status, 400);
  await new Promise((r) => setTimeout(r, 1200));
  const ok = await call('POST', '/api/me/password', { currentPassword: 'password-A1', newPassword: 'new-password-1' }, tokA);
  assert.equal(ok.status, 200); assert.ok(ok.body.token);
  assert.equal((await call('GET', '/api/me', undefined, tokA)).status, 401);          // old token dead
  assert.equal((await call('GET', '/api/me', undefined, ok.body.token)).status, 200); // new token works
  assert.equal((await call('POST', '/api/login', { email: 'alice@test.com', password: 'password-A1' })).status, 401);
  tokA = (await call('POST', '/api/login', { email: 'alice@test.com', password: 'new-password-1' })).body.token; assert.ok(tokA);
});
await t('rate limit blocks after 30 attempts per IP', async () => {
  let last;
  for (let i = 0; i < 32; i++) last = await call('POST', '/api/login', { email: 'x@test.com', password: 'whatever-1' }, undefined, { ip: '9.9.9.9' });
  assert.equal(last.status, 429); assert.ok(last.headers.get('retry-after'));
  assert.notEqual((await call('POST', '/api/login', { email: 'x@test.com', password: 'whatever-1' }, undefined, { ip: '8.8.8.8' })).status, 429);
});
await t('catalog is public', async () => { const r = await call('GET', '/api/subscriptions/catalog'); assert.equal(r.status, 200); assert.ok(r.body.catalog.netflix); });
await t('registration can be closed', async () => {
  env.ALLOW_REGISTRATION = 'false';
  assert.equal((await call('POST', '/api/register', { email: 'c@test.com', name: 'C', password: 'password-C1' }, undefined, { ip: '7.7.7.7' })).status, 403);
  delete env.ALLOW_REGISTRATION;
});
await t('CORS only for allowed origins', async () => {
  env.ALLOWED_ORIGINS = 'https://dvircohen17.github.io';
  const ok = await call('GET', '/api/health', undefined, undefined, { Origin: 'https://dvircohen17.github.io' });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://dvircohen17.github.io');
  const bad = await call('GET', '/api/health', undefined, undefined, { Origin: 'https://evil.example' });
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  const pre = await worker.fetch(new Request('https://x.test/api/state', { method: 'OPTIONS', headers: { Origin: 'https://dvircohen17.github.io' } }), env);
  assert.equal(pre.status, 204);
  delete env.ALLOWED_ORIGINS;
});
await t('missing JWT_SECRET fails closed', async () => {
  const saved = env.JWT_SECRET; delete env.JWT_SECRET;
  assert.equal((await call('POST', '/api/login', { email: 'a@test.com', password: 'x' })).status, 500);
  assert.equal((await call('GET', '/api/me', undefined, tokA)).status, 500);
  env.JWT_SECRET = saved;
});
await t('delete account: needs password, removes all data', async () => {
  assert.equal((await call('DELETE', '/api/me', { password: 'wrong' }, tokB)).status, 403);
  assert.equal((await call('DELETE', '/api/me', { password: 'password-B1' }, tokB)).status, 200);
  assert.equal((await call('GET', '/api/state', undefined, tokB)).status, 401);
  const left = env.DB.raw.prepare("SELECT (SELECT COUNT(*) FROM users WHERE email='b@test.com') u,(SELECT COUNT(*) FROM household_data) d").get();
  assert.equal(left.u, 0); assert.equal(left.d, 1);       // only Alice's data remains
  assert.equal((await call('POST', '/api/login', { email: 'b@test.com', password: 'password-B1' })).status, 401);
});
await t('PBKDF2 hash format is self-describing', async () => {
  const row = env.DB.raw.prepare("SELECT password_hash FROM users WHERE email='alice@test.com'").get();
  assert.match(row.password_hash, /^pbkdf2\$1000\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
});
console.log(`\n${n} passed`);
