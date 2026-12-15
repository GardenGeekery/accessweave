import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { validateReport, rateLimitHit } from '../src/index.js';

function fakeDb() {
  const limits = new Map();
  const reports = [];
  const reportObjects = [];
  return {
    reports,
    reportObjects,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes('INTO rate_limits')) {
                const key = args[0];
                limits.set(key, (limits.get(key) || 0) + 1);
                return { success: true };
              } else if (sql.includes('INTO resource_reports')) {
                reports.push(args);
                reportObjects.push({ id: args[0], resource_id: args[1], resource_name: args[2], problem: args[3], details: args[4], email: args[5], status: 'open', created_at: args[6] });
                return { success: true };
              } else if (sql.includes('UPDATE resource_reports')) {
                const row = reportObjects.find((r) => r.id === args[1]);
                if (row) row.status = args[0];
                return { success: true, meta: { changes: row ? 1 : 0 } };
              }
              return { success: true };
            },
            async first() {
              if (sql.includes('FROM rate_limits')) return { count: limits.get(args[0]) || 0 };
              if (sql.includes('FROM resource_reports') && sql.includes('WHERE id')) return reportObjects.find((r) => r.id === args[0]) || null;
              return null;
            },
            async all() {
              if (sql.includes('FROM resource_reports')) {
                const rows = reportObjects.filter((r) => r.status === args[0]).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, args[1] || 50);
                return { results: rows };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

const assets = { fetch: async () => new Response('static asset', { status: 200 }) };

test('validateReport accepts a normal correction and trims it', () => {
  const out = validateReport({
    resourceId: 'dental-lifeline',
    resourceName: 'Dental Lifeline Network',
    problem: 'outdated',
    details: 'The phone number changed this month.',
    email: ' Person@Example.COM ',
  });
  assert.equal(out.ok, true);
  assert.equal(out.value.email, 'person@example.com');
  assert.equal(out.value.resourceId, 'dental-lifeline');
});

test('validateReport rejects bad ids, problems, short details, oversized details and bad email', () => {
  const base = { resourceId: 'dental-lifeline', problem: 'outdated', details: 'Enough detail here.' };
  assert.equal(validateReport(null).error, 'invalid_body');
  assert.equal(validateReport({ ...base, resourceId: '../etc/passwd' }).error, 'invalid_resource');
  assert.equal(validateReport({ ...base, problem: 'hacked' }).error, 'invalid_problem');
  assert.equal(validateReport({ ...base, details: 'short' }).error, 'details_too_short');
  assert.equal(validateReport({ ...base, details: 'x'.repeat(2001) }).error, 'details_too_long');
  assert.equal(validateReport({ ...base, email: 'not-an-email' }).error, 'invalid_email');
});

test('rateLimitHit allows up to the limit and then refuses', async () => {
  const db = fakeDb();
  for (let i = 0; i < 3; i++) assert.equal(await rateLimitHit(db, 'k', 3, 60_000), true);
  assert.equal(await rateLimitHit(db, 'k', 3, 60_000), false);
});

test('POST /api/report stores a valid report', async () => {
  const db = fakeDb();
  const req = new Request('https://accessweave.org/api/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
    body: JSON.stringify({ resourceId: '211', problem: 'wrong-url', details: 'The link now redirects somewhere else.' }),
  });
  const res = await worker.fetch(req, { DB: db, ASSETS: assets });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).ok, true);
  assert.equal(db.reports.length, 1);
  assert.equal(db.reports[0][1], '211');
});

test('POST /api/report rejects invalid payloads and enforces the IP limit', async () => {
  const db = fakeDb();
  const make = (body, ip = '198.51.100.4') => new Request('https://accessweave.org/api/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify(body),
  });
  const bad = await worker.fetch(make({ resourceId: '211', problem: 'nope', details: 'Long enough details.' }), { DB: db, ASSETS: assets });
  assert.equal(bad.status, 400);

  // The limiter runs before validation, so the rejected attempt also counts.
  const good = { resourceId: '211', problem: 'outdated', details: 'Hours changed for the winter.' };
  for (let i = 0; i < 4; i++) {
    const res = await worker.fetch(make(good), { DB: db, ASSETS: assets });
    assert.equal(res.status, 201, `attempt ${i + 1}`);
  }
  const limited = await worker.fetch(make(good), { DB: db, ASSETS: assets });
  assert.equal(limited.status, 429);
});

test('admin reports: token gating, list, status update', async () => {
  const db = fakeDb();
  const assets2 = { fetch: async () => new Response('static', { status: 200 }) };
  // seed one report through the public endpoint
  const post = await worker.fetch(new Request('https://accessweave.org/api/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
    body: JSON.stringify({ resourceId: '211', problem: 'outdated', details: 'Phone number changed this month.' }),
  }), { DB: db, ASSETS: assets2 });
  assert.equal(post.status, 201);
  const id = db.reportObjects[0].id;

  const noCfg = await worker.fetch(new Request('https://accessweave.org/api/admin/reports'), { DB: db, ASSETS: assets2 });
  assert.equal(noCfg.status, 503, 'unconfigured admin -> 503');

  const wrong = await worker.fetch(new Request('https://accessweave.org/api/admin/reports', { headers: { authorization: 'Bearer nope' } }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal(wrong.status, 401);

  const list = await worker.fetch(new Request('https://accessweave.org/api/admin/reports'), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  // token header missing entirely -> 401 (covered above by wrong token); with token:
  const listOk = await worker.fetch(new Request('https://accessweave.org/api/admin/reports', { headers: { authorization: 'Bearer secret-token' } }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal(listOk.status, 200);
  const listBody = await listOk.json();
  assert.equal(listBody.count, 1);
  assert.equal(listBody.reports[0].id, id);

  const badStatus = await worker.fetch(new Request(`https://accessweave.org/api/admin/reports/${id}`, {
    method: 'PATCH', headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' }, body: JSON.stringify({ status: 'hacked' }),
  }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal(badStatus.status, 400);

  const missing = await worker.fetch(new Request('https://accessweave.org/api/admin/reports/rr_missing', {
    method: 'PATCH', headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }),
  }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal(missing.status, 404);

  const upd = await worker.fetch(new Request(`https://accessweave.org/api/admin/reports/${id}`, {
    method: 'PATCH', headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }),
  }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal(upd.status, 200);
  assert.equal((await upd.json()).report.status, 'resolved');

  const listResolved = await worker.fetch(new Request('https://accessweave.org/api/admin/reports?status=resolved', { headers: { 'x-admin-token': 'secret-token' } }), { DB: db, ADMIN_TOKEN: 'secret-token', ASSETS: assets2 });
  assert.equal((await listResolved.json()).count, 1);
});

test('routing: health, method checks, unknown API and static fallback', async () => {
  const env = { DB: fakeDb(), ASSETS: assets };
  const health = await worker.fetch(new Request('https://accessweave.org/api/health'), env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const wrongMethod = await worker.fetch(new Request('https://accessweave.org/api/report'), env);
  assert.equal(wrongMethod.status, 405);

  const missing = await worker.fetch(new Request('https://accessweave.org/api/nope'), env);
  assert.equal(missing.status, 404);

  const page = await worker.fetch(new Request('https://accessweave.org/resources/'), env);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'static asset');
});
