import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafePublicUrl, dueListings, applyResult, checkUrl, freshnessOf } from '../scripts/recheck.mjs';

test('isSafePublicUrl allows public https and rejects private/credential/non-https', () => {
  assert.equal(isSafePublicUrl('https://findahealthcenter.hrsa.gov/'), true);
  assert.equal(isSafePublicUrl('https://www.example.org/path?q=1'), true);
  assert.equal(isSafePublicUrl('http://example.org/'), false);
  assert.equal(isSafePublicUrl('https://localhost/admin'), false);
  assert.equal(isSafePublicUrl('https://127.0.0.1/'), false);
  assert.equal(isSafePublicUrl('https://10.0.0.5/'), false);
  assert.equal(isSafePublicUrl('https://192.168.1.1/'), false);
  assert.equal(isSafePublicUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafePublicUrl('https://user:pass@example.org/'), false);
  assert.equal(isSafePublicUrl('https://printer.local/'), false);
  assert.equal(isSafePublicUrl('not a url'), false);
});

test('freshnessOf bands by age', () => {
  const today = '2026-12-15';
  assert.equal(freshnessOf(null, today), 'not-rechecked');
  assert.equal(freshnessOf({}, today), 'not-rechecked');
  assert.equal(freshnessOf({ checkedAt: '2026-12-01' }, today), 'current');
  assert.equal(freshnessOf({ checkedAt: '2026-01-01' }, today), 'aging');
  assert.equal(freshnessOf({ checkedAt: '2025-01-01' }, today), 'stale');
});

test('dueListings prioritizes never-rechecked, then stalest', () => {
  const today = '2026-12-15';
  const mk = (id, verification) => ({ id, source: { url: 'https://example.org/' }, verification });
  const entries = [
    mk('current', { level: 'official', checkedAt: '2026-12-01', urlCheck: { at: '2026-12-10', status: 'reachable' } }),
    mk('stale', { level: 'official', checkedAt: '2025-01-01', urlCheck: { at: '2026-12-10', status: 'reachable' } }),
    mk('never', { level: 'official', checkedAt: null }),
    mk('aging-url-stale', { level: 'official', checkedAt: '2026-06-01', urlCheck: { at: '2026-01-01', status: 'reachable' } }),
  ];
  const due = dueListings(entries, { today }).map((e) => e.id);
  assert.equal(due[0], 'never');
  assert.ok(due.includes('stale'));
  assert.ok(due.includes('aging-url-stale'), 'stale URL check also makes it due');
  assert.ok(!due.includes('current'));
});

test('applyResult stamps urlCheck without touching human verification', () => {
  const before = { level: 'official', checkedAt: '2026-12-14', note: 'Official.' };
  const after = applyResult(before, { status: 'reachable', finalUrl: 'https://example.org/' }, '2026-12-15');
  assert.equal(after.level, 'official');
  assert.equal(after.checkedAt, '2026-12-14');
  assert.deepEqual(after.urlCheck, { at: '2026-12-15', status: 'reachable', finalUrl: 'https://example.org/' });
  assert.equal(before.urlCheck, undefined, 'original object untouched');
});

test('checkUrl: reachable, redirect-to-private blocked, 404 unreachable, redirect cap', async () => {
  const fetchOk = async () => ({ status: 200, headers: { get: () => null }, body: null });
  assert.equal((await checkUrl('https://example.org/', { fetchImpl: fetchOk })).status, 'reachable');

  const fetchRedirectPrivate = async () => ({ status: 302, headers: { get: (h) => (h === 'location' ? 'https://127.0.0.1/admin' : null) }, body: null });
  const blocked = await checkUrl('https://example.org/', { fetchImpl: fetchRedirectPrivate });
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.reason, 'unsafe-url');

  const fetch404 = async () => ({ status: 404, headers: { get: () => null }, body: null });
  assert.equal((await checkUrl('https://example.org/gone', { fetchImpl: fetch404 })).status, 'unreachable');

  const fetchLoop = async () => ({ status: 302, headers: { get: (h) => (h === 'location' ? 'https://example.org/loop' : null) }, body: null });
  assert.equal((await checkUrl('https://example.org/loop', { fetchImpl: fetchLoop, maxRedirects: 2 })).status, 'redirect');

  const fetchThrow = async () => { throw new TypeError('fetch failed'); };
  assert.equal((await checkUrl('https://example.org/', { fetchImpl: fetchThrow })).status, 'error');
});
