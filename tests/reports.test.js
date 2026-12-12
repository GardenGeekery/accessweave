import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFacts, runChecks, createMonitor, confirmMonitor, listMonitors, manageMonitor, saveReport, getReportRow } from '../src/index.js';

// In-memory D1 fake keyed by SQL shape.
function fakeDb() {
  const scans = new Map();
  const monitors = new Map();
  return {
    scans, monitors,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (sql.includes('FROM scans WHERE id')) { const r = scans.get(args[0]); return r ? { ...r } : null; }
          if (sql.includes('SELECT email FROM monitors WHERE token_hash')) {
            const r = [...monitors.values()].find((m) => m.token_hash === args[0]);
            return r ? { email: r.email } : null;
          }
          if (sql.includes('SELECT id, status FROM monitors WHERE token_hash')) {
            const r = [...monitors.values()].find((m) => m.token_hash === args[0]);
            return r ? { id: r.id, status: r.status } : null;
          }
          if (sql.includes('SELECT id, status FROM monitors WHERE id')) {
            const r = monitors.get(args[0]);
            return r && r.email === args[1] ? { id: r.id, status: r.status } : null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM monitors WHERE email')) {
            return { results: [...monitors.values()].filter((m) => m.email === args[0]).map((m) => ({ id: m.id, url: m.url, status: m.status, last_run_at: m.last_run_at, created_at: m.created_at })) };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes('INSERT INTO scans')) {
            const [id, url, summary, checks, created_at] = args;
            scans.set(id, { id, url, summary, checks, created_at });
          } else if (sql.includes('INSERT INTO monitors')) {
            const [id, url, email, token_hash, created_at] = args;
            monitors.set(id, { id, url, email, token_hash, status: 'pending', last_signature: null, last_run_at: null, created_at });
          } else if (sql.includes('UPDATE monitors SET status')) {
            if (sql.includes("'active'")) {
              const row = monitors.get(args[0]);
              if (row) row.status = 'active';
            } else {
              const row = monitors.get(args[1]);
              if (row) row.status = args[0];
            }
          } else if (sql.includes('DELETE FROM monitors')) {
            monitors.delete(args[0]);
          }
          return { success: true };
        }
      };
      return stmt;
    }
  };
}
const postReq = (body, headers = {}) => new Request('https://accessweave.org/api/monitors', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('wrapped <label> fields count as labelled (false-positive fix)', () => {
  const html = `<html lang="en"><head><title>Wrapped label test page</title></head><body><main>
  <h1>Form</h1>
  <form><label>Your name <input type="text" name="n"></label>
  <label>Email <input type="email" name="e"></label>
  <input type="search" placeholder="Search the site">
  </form></main></body></html>`;
  const facts = extractFacts(html);
  assert.equal(facts.inputs.total, 3);
  assert.equal(facts.inputs.unlabelled, 1); // only the placeholder-only search field
  const byId = Object.fromEntries(runChecks(facts).map((c) => [c.id, c]));
  assert.equal(byId['input-label'].status, 'fail');
  assert.match(byId['input-label'].detail, /1 without/);
});

test('new S24 checks fire on crafted markup', () => {
  const html = `<html lang="en"><head><title>New checks fixture page ok</title></head><body><main>
  <h1>Links</h1><h2></h2>
  <a href="https://example.org" target="_blank">External without noopener</a>
  <a href="#">Placeholder hash link</a>
  <img src="x.jpg" alt="${'word '.repeat(40)}">
  </main></body></html>`;
  const byId = Object.fromEntries(runChecks(extractFacts(html)).map((c) => [c.id, c]));
  assert.equal(byId['blank-target'].status, 'warn');
  assert.equal(byId['placeholder-links'].status, 'warn');
  assert.equal(byId['empty-headings'].status, 'warn');
  assert.equal(byId['alt-length'].status, 'warn');
  assert.equal(byId['skip-link'].status, 'warn'); // first link is the external one
});

test('save + fetch report roundtrip', async () => {
  const db = fakeDb();
  const result = { checkedUrl: 'https://example.com/', summary: { passed: 15, warnings: 0, errors: 0, total: 15 }, checks: [{ id: 'lang', label: 'Page language declared', status: 'pass', detail: 'ok', fix: null, wcag: '3.1.1' }] };
  const id = await saveReport({ DB: db }, result);
  assert.match(id, /^r[0-9a-f]+$/);
  const row = await getReportRow({ DB: db }, id);
  assert.equal(row.url, 'https://example.com/');
  assert.equal(JSON.parse(row.summary).passed, 15);
  assert.equal(await getReportRow({ DB: db }, 'rdeadbeef'), null);
});

test('monitor joins pending without mail; token never returned', async () => {
  const db = fakeDb();
  const res = await createMonitor(postReq({ url: 'example.com', email: 'Owner@Example.com' }), { DB: db });
  assert.equal(res.status, 201);
  const j = await res.json();
  assert.equal(j.status, 'pending');
  assert.equal(j.token, undefined);
  const [row] = db.monitors.values();
  assert.equal(row.email, 'owner@example.com');
  assert.equal(row.status, 'pending');
  assert.ok(row.token_hash.length === 64); // sha256 hex, raw token not stored
});

test('monitor validation rejects bad email and private targets', async () => {
  const db = fakeDb();
  assert.equal((await createMonitor(postReq({ url: 'example.com', email: 'nope' }), { DB: db })).status, 400);
  assert.equal((await createMonitor(postReq({ url: 'http://127.0.0.1', email: 'a@b.co' }), { DB: db })).status, 400);
});

test('confirm activates; manage list/pause/delete are token-scoped', async () => {
  const db = fakeDb();
  // Seed via createMonitor but recover the token hash → we need raw token:
  // createMonitor doesn't return it, so seed a row directly with a known token hash.
  const crypto = await import('node:crypto');
  const token = 'test-token-1234567890';
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  db.monitors.set('m-test-1', { id: 'm-test-1', url: 'https://example.com/', email: 'owner@example.com', token_hash: hash, status: 'pending', last_signature: null, last_run_at: null, created_at: new Date().toISOString() });

  const bad = await listMonitors(new Request('https://accessweave.org/api/monitors'), { DB: db });
  assert.equal(bad.status, 401);

  const confirmRes = await confirmMonitor(new Request('https://accessweave.org/api/monitors/confirm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) }), { DB: db });
  assert.equal(confirmRes.status, 200);
  assert.equal(db.monitors.get('m-test-1').status, 'active');

  const listRes = await listMonitors(new Request('https://accessweave.org/api/monitors', { headers: { authorization: 'Bearer ' + token } }), { DB: db });
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.equal(list.monitors.length, 1);
  assert.equal(list.monitors[0].status, 'active');

  const pause = await manageMonitor(new Request('https://accessweave.org/api/monitors/m-test-1', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pause' }) }), { DB: db }, 'm-test-1');
  assert.equal(pause.status, 200);
  assert.equal(db.monitors.get('m-test-1').status, 'paused');

  const del = await manageMonitor(new Request('https://accessweave.org/api/monitors/m-test-1', { method: 'DELETE', headers: { authorization: 'Bearer ' + token } }), { DB: db }, 'm-test-1');
  assert.equal(del.status, 200);
  assert.equal(db.monitors.size, 0);
});
