// Migration sequence test against a real (in-memory) SQLite database.
// Applies migrations/*.sql in order the way D1 would, and verifies the
// additive 0004/0005 tables land without disturbing pre-existing rows —
// the exact properties the production migration must have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

function statements(sql) {
  return sql
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function applyFile(db, name) {
  for (const stmt of statements(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'))) {
    db.exec(stmt);
  }
}

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
}

test('full migration sequence 0001..0005 applies cleanly to a fresh database', () => {
  const db = new DatabaseSync(':memory:');
  for (const f of migrationFiles()) applyFile(db, f);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name);
  for (const t of ['resource_reports', 'resource_suggestions', 'rate_limits']) {
    assert.ok(tables.includes(t), `table ${t} exists`);
  }
  const idx = db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='resource_reports'").all().map((r) => r.name);
  assert.ok(idx.includes('idx_resource_reports_status'));
  db.close();
});

test('0004+0005 are additive: pre-existing rows survive, new tables accept worker-shaped inserts', () => {
  const db = new DatabaseSync(':memory:');
  const files = migrationFiles();
  const pre = files.filter((f) => !f.startsWith('0004') && !f.startsWith('0005'));
  for (const f of pre) applyFile(db, f);

  // Seed a pre-existing legacy row that must survive (rate_limits shape from 0003 usage).
  const cols = db.prepare("PRAGMA table_info(rate_limits)").all().map((r) => r.name);
  assert.ok(cols.length >= 2, 'rate_limits exists from earlier migrations');
  db.prepare('INSERT INTO rate_limits (key, count, reset_at) VALUES (?, ?, ?)').run('report:203.0.113.1', 2, '2999-01-01T00:00:00.000Z');

  for (const f of files.filter((x) => x.startsWith('0004') || x.startsWith('0005'))) applyFile(db, f);

  const surviving = db.prepare('SELECT count FROM rate_limits WHERE key = ?').get('report:203.0.113.1');
  assert.equal(surviving.count, 2, 'pre-existing rows preserved');

  // Worker-shaped inserts (src/index.js handleReport / handleSuggest).
  db.prepare('INSERT INTO resource_reports (id, resource_id, resource_name, problem, details, email, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('rr_test1', '211', '211', 'outdated', 'Phone number changed.', null, 'open', '2026-12-15T00:00:00.000Z');
  db.prepare('INSERT INTO resource_suggestions (id, name, url, category, description, contact_email, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('sug_test1', 'Example Pantry', 'https://example.org/pantry', 'food', 'Free groceries Saturdays.', null, 'open', '2026-12-15T00:00:00.000Z');
  const rep = db.prepare('SELECT status FROM resource_reports WHERE id = ?').get('rr_test1');
  assert.equal(rep.status, 'open');
  const sug = db.prepare('SELECT name FROM resource_suggestions WHERE id = ?').get('sug_test1');
  assert.equal(sug.name, 'Example Pantry');
  db.close();
});
