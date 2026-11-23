const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../db');
const { seedIfEmpty } = require('../seed');
const { createApp } = require('../server');

async function start() {
  const db = openDb(':memory:');
  seedIfEmpty(db);
  const app = createApp(db, { loginMax: 1000, registerMax: 1000 });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, base, close: () => new Promise((r) => server.close(r)) };
}

// A tiny browser: remembers the session cookie between calls.
function client(base) {
  let cookie = '';
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].startsWith('sid=') && set.split(';')[0] !== 'sid=' ? set.split(';')[0] : '';
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  };
}

const route = {
  destination: 'Test Town', fare_rands: 20, first_taxi: '05:00', last_taxi: '18:00',
  ride_minutes: 30, peak_start: '06:00', peak_end: '08:00', peak_wait_min: 15,
};

test('public can search without logging in; results are flagged as sample data', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const r = await call('GET', '/api/search?destination=rosebank');
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.results.length >= 1);
    assert.strictEqual(r.json.results[0].is_sample, 1);
    // partial, case-insensitive match
    const r2 = await call('GET', '/api/search?destination=ROSE');
    assert.ok(r2.json.results.length >= 1);
  } finally { await close(); }
});

test('hostile search text is treated as plain text, not code', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const r = await call('GET', '/api/search?destination=' + encodeURIComponent("'; DROP TABLE routes; --"));
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.results, []);
    const again = await call('GET', '/api/search?destination=rosebank');
    assert.ok(again.json.results.length >= 1); // table still there
  } finally { await close(); }
});

test('login: right password works, wrong password and unknown user give the same error', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const bad = await call('POST', '/api/login', { username: 'commuter1', password: 'nope' });
    const unknown = await call('POST', '/api/login', { username: 'ghost', password: 'nope' });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(unknown.status, 401);
    assert.strictEqual(bad.json.error, unknown.json.error);
    const ok = await call('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.user.role, 'commuter');
    const me = await call('GET', '/api/me');
    assert.strictEqual(me.json.user.username, 'commuter1');
    await call('POST', '/api/logout', {});
    assert.strictEqual((await call('GET', '/api/me')).json.user, null);
  } finally { await close(); }
});

test('registration validates input, creates commuters only, rejects duplicates', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    assert.strictEqual((await call('POST', '/api/register', { username: 'ab', password: 'longenough1' })).status, 400);
    assert.strictEqual((await call('POST', '/api/register', { username: 'newperson', password: 'short' })).status, 400);
    const ok = await call('POST', '/api/register', { username: 'newperson', password: 'longenough1', role: 'admin' });
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(ok.json.user.role, 'commuter'); // cannot self-assign a role
    const dup = await call('POST', '/api/register', { username: 'NEWPERSON', password: 'longenough1' });
    assert.strictEqual(dup.status, 409);
  } finally { await close(); }
});

test('queue reports need login, are rate limited, and summarise across different people', async () => {
  const { base, close } = await start();
  try {
    const anon = client(base);
    assert.strictEqual((await anon('POST', '/api/ranks/1/queue-report', { level: 'long' })).status, 401);

    const a = client(base), b = client(base);
    await a('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    await b('POST', '/api/register', { username: 'second_user', password: 'longenough1' });

    assert.strictEqual((await a('POST', '/api/ranks/1/queue-report', { level: 'banana' })).status, 400);
    const first = await a('POST', '/api/ranks/1/queue-report', { level: 'long' });
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.json.live.level, 'long');
    assert.strictEqual((await a('POST', '/api/ranks/1/queue-report', { level: 'short' })).status, 429); // cooldown

    const second = await b('POST', '/api/ranks/1/queue-report', { level: 'long' });
    assert.strictEqual(second.json.live.count, 2);
    assert.strictEqual(second.json.live.agree, 2);

    const rank = await anon('GET', '/api/ranks/1');
    assert.strictEqual(rank.json.rank.live.level, 'long');
    assert.strictEqual(rank.json.routes[0].live.level, 'long');
  } finally { await close(); }
});

test('"still true" confirmations count once per person per day', async () => {
  const { base, close } = await start();
  try {
    const a = client(base);
    await a('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    const first = await a('POST', '/api/routes/1/confirm', {});
    assert.strictEqual(first.json.already_confirmed_today, false);
    assert.strictEqual(first.json.confirmations_30d, 1);
    const again = await a('POST', '/api/routes/1/confirm', {});
    assert.strictEqual(again.json.already_confirmed_today, true);
    assert.strictEqual(again.json.confirmations_30d, 1);
  } finally { await close(); }
});

test('roles: commuter cannot contribute, contributor cannot approve, admin can', async () => {
  const { base, close } = await start();
  try {
    const commuter = client(base), contributor = client(base), admin = client(base), anon = client(base);
    await commuter('POST', '/api/login', { username: 'commuter1', password: 'Commuter#2026' });
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    assert.strictEqual((await commuter('POST', '/api/ranks', { name: 'Hack Rank', area: 'Nowhere' })).status, 403);
    assert.strictEqual((await anon('POST', '/api/ranks', { name: 'Hack Rank', area: 'Nowhere' })).status, 401);

    const made = await contributor('POST', '/api/ranks', { name: 'Test Rank Z', area: 'Test Area', route });
    assert.strictEqual(made.status, 201);
    assert.strictEqual(made.json.status, 'pending');

    // Pending items are invisible to the public.
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 0);
    assert.ok(!(await anon('GET', '/api/ranks')).json.ranks.some((r) => r.name === 'Test Rank Z'));
    assert.strictEqual((await anon('GET', `/api/ranks/${made.json.rank_id}`)).status, 404);

    // Contributors cannot see the admin queue or approve.
    assert.strictEqual((await contributor('GET', '/api/admin/pending')).status, 403);
    assert.strictEqual((await contributor('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'approve' })).status, 403);

    const pending = await admin('GET', '/api/admin/pending');
    assert.strictEqual(pending.json.ranks.length, 1);
    assert.strictEqual(pending.json.ranks[0].routes.length, 1);

    assert.strictEqual((await admin('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'maybe' })).status, 400);
    const ok = await admin('POST', `/api/admin/ranks/${made.json.rank_id}/review`, { decision: 'approve' });
    assert.strictEqual(ok.json.status, 'approved');

    // Now it is public, including its route.
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 1);

    const mine = await contributor('GET', '/api/my-submissions');
    assert.strictEqual(mine.json.ranks[0].status, 'approved');
  } finally { await close(); }
});

test('contributor adds a route to an existing rank; duplicates and bad times are rejected; rejection hides it', async () => {
  const { base, close } = await start();
  try {
    const contributor = client(base), admin = client(base), anon = client(base);
    await contributor('POST', '/api/login', { username: 'contributor1', password: 'Contrib#2026' });
    await admin('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });

    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', { ...route, first_taxi: '19:00', last_taxi: '05:00' })).status, 400);
    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', { ...route, ride_minutes: 'abc' })).status, 400);
    const added = await contributor('POST', '/api/ranks/1/routes', route);
    assert.strictEqual(added.status, 201);
    assert.strictEqual((await contributor('POST', '/api/ranks/1/routes', route)).status, 409);

    await admin('POST', `/api/admin/routes/${added.json.route_id}/review`, { decision: 'reject' });
    assert.strictEqual((await anon('GET', '/api/search?destination=test%20town')).json.results.length, 0);
  } finally { await close(); }
});

test('plan endpoint returns a leave-home time and validates input', async () => {
  const { base, close } = await start();
  try {
    const call = client(base);
    const search = await call('GET', '/api/search?destination=rosebank');
    const id = search.json.results[0].id;
    const ok = await call('GET', `/api/plan?route_id=${id}&arrive_by=08:00&walk=10`);
    assert.strictEqual(ok.status, 200);
    assert.match(ok.json.plan.leaveHome, /^\d\d:\d\d$/);
    assert.ok(['live', 'busy_window', 'default'].includes(ok.json.plan.waitSource));
    assert.strictEqual((await call('GET', `/api/plan?route_id=${id}&arrive_by=banana`)).status, 400);
    assert.strictEqual((await call('GET', `/api/plan?route_id=${id}&arrive_by=08:00&walk=9999`)).status, 400);
    assert.strictEqual((await call('GET', '/api/plan?route_id=99999&arrive_by=08:00')).status, 404);
  } finally { await close(); }
});

test('writes must be JSON, and nothing sensitive leaks from the API', async () => {
  const { base, close } = await start();
  try {
    const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.strictEqual(res.status, 415);
    const call = client(base);
    await call('POST', '/api/login', { username: 'admin1', password: 'Admin#2026' });
    const me = JSON.stringify((await call('GET', '/api/me')).json);
    assert.ok(!/password|salt|hash/i.test(me));
    const health = await fetch(base + '/api/health');
    assert.ok(health.headers.get('content-security-policy'));
    assert.strictEqual(health.headers.get('x-powered-by'), null);
  } finally { await close(); }
});
