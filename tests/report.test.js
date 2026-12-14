import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { validateReport, rateLimitHit } from '../src/index.js';

function fakeDb() {
  const limits = new Map();
  const reports = [];
  return {
    reports,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes('INTO rate_limits')) {
                const key = args[0];
                limits.set(key, (limits.get(key) || 0) + 1);
              } else if (sql.includes('INTO resource_reports')) {
                reports.push(args);
              }
              return { success: true };
            },
            async first() {
              if (sql.includes('FROM rate_limits')) return { count: limits.get(args[0]) || 0 };
              return null;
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
