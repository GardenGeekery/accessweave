import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { validateSuggestion } from '../src/index.js';

function fakeDb() {
  const limits = new Map();
  const suggestions = [];
  return {
    suggestions,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async run() {
          if (sql.includes('INTO rate_limits')) {
            limits.set(args[0], (limits.get(args[0]) || 0) + 1);
            return { success: true };
          }
          if (sql.includes('INTO resource_suggestions')) {
            suggestions.push({ id: args[0], name: args[1], url: args[2], category: args[3], description: args[4], contact_email: args[5], status: 'open', created_at: args[6] });
            return { success: true };
          }
          if (sql.includes('UPDATE resource_suggestions')) {
            const row = suggestions.find((s) => s.id === args[1]);
            if (row) row.status = args[0];
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          return { success: true };
        },
        async first() {
          if (sql.includes('FROM rate_limits')) return { count: limits.get(args[0]) || 0 };
          if (sql.includes('FROM resource_suggestions') && sql.includes('WHERE id')) return suggestions.find((s) => s.id === args[0]) || null;
          return null;
        },
        async all() {
          if (sql.includes('FROM resource_suggestions')) {
            return { results: suggestions.filter((s) => s.status === args[0]).slice(0, args[1] || 50) };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  };
}

const assets = { fetch: async () => new Response('static', { status: 200 }) };
const good = {
  name: 'Example Pantry',
  url: 'https://example.org/pantry',
  category: 'food',
  description: 'Free groceries every Saturday for households in the county.',
};

test('validateSuggestion accepts a normal suggestion, rejects http/short/bad-email', () => {
  assert.equal(validateSuggestion(good).ok, true);
  assert.equal(validateSuggestion({ ...good, url: 'http://example.org/x' }).error, 'invalid_url');
  assert.equal(validateSuggestion({ ...good, url: 'https://user:pass@example.org/x' }).error, 'invalid_url');
  assert.equal(validateSuggestion({ ...good, description: 'Too short.' }).error, 'details_too_short');
  assert.equal(validateSuggestion({ ...good, contactEmail: 'nope' }).error, 'invalid_email');
  assert.equal(validateSuggestion({ ...good, name: 'ab' }).error, 'invalid_name');
});

test('POST /api/suggest stores for review; admin lists and updates', async () => {
  const db = fakeDb();
  const env = { DB: db, ASSETS: assets, ADMIN_TOKEN: 'secret-token' };
  const res = await worker.fetch(new Request('https://accessweave.org/api/suggest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.5' },
    body: JSON.stringify(good),
  }), env);
  assert.equal(res.status, 201);
  assert.equal(db.suggestions.length, 1);
  assert.equal(db.suggestions[0].status, 'open');
  const id = db.suggestions[0].id;

  const unauth = await worker.fetch(new Request('https://accessweave.org/api/admin/suggestions'), env);
  assert.equal(unauth.status, 401);
  const list = await worker.fetch(new Request('https://accessweave.org/api/admin/suggestions', { headers: { authorization: 'Bearer secret-token' } }), env);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).count, 1);

  const upd = await worker.fetch(new Request(`https://accessweave.org/api/admin/suggestions/${id}`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'reviewed' }),
  }), env);
  assert.equal(upd.status, 200);
  assert.equal((await upd.json()).suggestion.status, 'reviewed');

  const badStatus = await worker.fetch(new Request(`https://accessweave.org/api/admin/suggestions/${id}`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'hacked' }),
  }), env);
  assert.equal(badStatus.status, 400);

  const missing = await worker.fetch(new Request('https://accessweave.org/api/admin/suggestions/sug_missing', {
    method: 'PATCH',
    headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'approved' }),
  }), env);
  assert.equal(missing.status, 404);
});
