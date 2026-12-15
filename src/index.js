// AccessWeave Worker: static site (ASSETS) plus a small correction-report API.
//
// The site itself is pre-rendered by scripts/build.mjs. This Worker only
// handles what a static page cannot: accepting a listing correction into D1.
// It deliberately has no accounts, no scanning, no billing and no cron.

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'geolocation=(), camera=(), microphone=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};

const PROBLEMS = new Set(['outdated', 'wrong-url', 'wrong-details', 'closed', 'accessibility', 'other']);
const REPORT_STATUSES = new Set(['open', 'reviewed', 'resolved', 'dismissed']);

/** Constant-time string comparison (length-normalized). */
function tokenEquals(a, b) {
  const sa = String(a || ''); const sb = String(b || '');
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  return diff === 0 && sa.length > 0;
}

/** Gate for admin routes. 503 when ADMIN_TOKEN is not configured, 401 on mismatch. */
function requireAdmin(request, env) {
  if (!env.ADMIN_TOKEN) return fail(503, 'admin_not_configured', 'Admin access is not configured on this deployment.');
  const header = request.headers.get('authorization') || '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const provided = bearer || request.headers.get('x-admin-token') || '';
  if (!tokenEquals(provided, env.ADMIN_TOKEN)) return fail(401, 'unauthorized', 'Invalid admin token.');
  return null;
}

async function handleAdminList(request, env, url) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env.DB) return fail(503, 'database_unavailable', 'The reports database is not bound.');
  const status = url.searchParams.get('status') || 'open';
  if (!REPORT_STATUSES.has(status)) return fail(400, 'invalid_status', 'Status must be one of: open, reviewed, resolved, dismissed.');
  const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  try {
    const { results } = await env.DB.prepare(
      'SELECT id, resource_id, resource_name, problem, details, email, status, created_at FROM resource_reports WHERE status = ? ORDER BY created_at DESC LIMIT ?',
    ).bind(status, limit).all();
    return json({ reports: results || [], status, count: (results || []).length });
  } catch {
    return fail(503, 'database_unavailable', 'The reports table is unavailable (migration 0004_resource_reports may not be applied).');
  }
}

async function handleAdminUpdate(request, env, reportId) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env.DB) return fail(503, 'database_unavailable', 'The reports database is not bound.');
  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(contentType)) return fail(415, 'unsupported_media_type', 'Send JSON.');
  let body;
  try { body = JSON.parse(await request.text()); } catch { return fail(400, 'invalid_json', 'That update was not valid JSON.'); }
  const status = String((body && body.status) || '').trim();
  if (!REPORT_STATUSES.has(status)) return fail(400, 'invalid_status', 'Status must be one of: open, reviewed, resolved, dismissed.');
  try {
    const res = await env.DB.prepare('UPDATE resource_reports SET status = ? WHERE id = ?').bind(status, reportId).run();
    const changes = res && res.meta ? Number(res.meta.changes || 0) : 0;
    if (!changes) return fail(404, 'not_found', 'No such report.');
    const row = await env.DB.prepare('SELECT id, resource_id, resource_name, problem, details, email, status, created_at FROM resource_reports WHERE id = ?').bind(reportId).first();
    return json({ ok: true, report: row || null });
  } catch {
    return fail(503, 'database_unavailable', 'The reports table is unavailable (migration 0004_resource_reports may not be applied).');
  }
}
const MAX_BODY_BYTES = 12_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function fail(status, code, message) {
  return json({ error: { code, message } }, status);
}

/** Validate a correction payload without touching the database. */
export function validateReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_body', message: 'Send a JSON object.' };
  }
  const resourceId = String(body.resourceId || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{1,79}$/.test(resourceId)) {
    return { ok: false, error: 'invalid_resource', message: 'That listing could not be identified.' };
  }
  const problem = String(body.problem || '').trim();
  if (!PROBLEMS.has(problem)) {
    return { ok: false, error: 'invalid_problem', message: 'Choose what is wrong from the list.' };
  }
  const details = String(body.details || '').trim();
  if (details.length < 10) {
    return { ok: false, error: 'details_too_short', message: 'Please add at least a sentence of detail.' };
  }
  if (details.length > 2000) {
    return { ok: false, error: 'details_too_long', message: 'Please keep the description under 2,000 characters.' };
  }
  const resourceName = String(body.resourceName || '').trim().slice(0, 200);
  let email = null;
  if (body.email != null && String(body.email).trim() !== '') {
    email = String(body.email).trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: 'invalid_email', message: 'That email address does not look valid.' };
    }
  }
  return { ok: true, value: { resourceId, resourceName, problem, details, email } };
}

/** Fixed-window rate limit backed by the existing rate_limits table. */
export async function rateLimitHit(db, key, limit, windowMs) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const resetIso = new Date(now + windowMs).toISOString();
  await db.prepare(
    `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END`,
  ).bind(key, resetIso, nowIso, nowIso, resetIso).run();
  const row = await db.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(key).first();
  return !row || Number(row.count) <= limit;
}

async function handleReport(request, env) {
  if (!env.DB) return fail(503, 'database_unavailable', 'Correction reports are temporarily unavailable.');
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  try {
    const allowed = await rateLimitHit(env.DB, `report:${ip}`, 5, 3_600_000);
    if (!allowed) return fail(429, 'rate_limited', 'Too many reports from this address. Try again later.');
  } catch {
    // If the limiter itself fails, continue: storing the report still has value.
  }

  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(contentType)) {
    return fail(415, 'unsupported_media_type', 'Send JSON.');
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, 'body_too_large', 'That report is too large.');
  let body;
  try { body = JSON.parse(raw); } catch { return fail(400, 'invalid_json', 'That report was not valid JSON.'); }

  const checked = validateReport(body);
  if (!checked.ok) return fail(400, checked.error, checked.message);
  const { resourceId, resourceName, problem, details, email } = checked.value;

  const id = `rr_${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO resource_reports (id, resource_id, resource_name, problem, details, email, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).bind(id, resourceId, resourceName || null, problem, details, email, createdAt).run();
  } catch {
    return fail(500, 'store_failed', 'The report could not be saved. Please try again.');
  }
  return json({ ok: true }, 201);
}

const SUGGESTION_STATUSES = new Set(['open', 'reviewed', 'approved', 'rejected']);

/** Validate a suggested-resource payload. Suggestions are held for review;
 * they are never published automatically. */
export function validateSuggestion(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_body', message: 'Send a JSON object.' };
  }
  const name = String(body.name || '').trim();
  if (name.length < 3 || name.length > 120) {
    return { ok: false, error: 'invalid_name', message: 'Give the resource a short name (3–120 characters).' };
  }
  const urlRaw = String(body.url || '').trim();
  let parsed;
  try { parsed = new URL(urlRaw); } catch { return { ok: false, error: 'invalid_url', message: 'That website address is not valid.' }; }
  if (parsed.protocol !== 'https:' || !parsed.hostname.includes('.') || parsed.username || parsed.password) {
    return { ok: false, error: 'invalid_url', message: 'Please give the official https:// website address.' };
  }
  if (urlRaw.length > 500) return { ok: false, error: 'invalid_url', message: 'That website address is too long.' };
  const category = String(body.category || '').trim().slice(0, 60);
  const description = String(body.description || '').trim();
  if (description.length < 20) {
    return { ok: false, error: 'details_too_short', message: 'Please describe what it offers in at least a sentence or two.' };
  }
  if (description.length > 2000) {
    return { ok: false, error: 'details_too_long', message: 'Please keep the description under 2,000 characters.' };
  }
  let contactEmail = null;
  if (body.contactEmail != null && String(body.contactEmail).trim() !== '') {
    contactEmail = String(body.contactEmail).trim().toLowerCase();
    if (contactEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      return { ok: false, error: 'invalid_email', message: 'That email address does not look valid.' };
    }
  }
  return { ok: true, value: { name, url: parsed.href, category, description, contactEmail } };
}

async function handleSuggest(request, env) {
  if (!env.DB) return fail(503, 'database_unavailable', 'Suggestions are temporarily unavailable.');
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  try {
    const allowed = await rateLimitHit(env.DB, `suggest:${ip}`, 5, 3_600_000);
    if (!allowed) return fail(429, 'rate_limited', 'Too many suggestions from this address. Try again later.');
  } catch { /* limiter failure should not block a genuine suggestion */ }
  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(contentType)) return fail(415, 'unsupported_media_type', 'Send JSON.');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, 'body_too_large', 'That suggestion is too large.');
  let body;
  try { body = JSON.parse(raw); } catch { return fail(400, 'invalid_json', 'That suggestion was not valid JSON.'); }
  const checked = validateSuggestion(body);
  if (!checked.ok) return fail(400, checked.error, checked.message);
  const { name, url, category, description, contactEmail } = checked.value;
  const id = `sug_${crypto.randomUUID()}`;
  try {
    await env.DB.prepare(
      `INSERT INTO resource_suggestions (id, name, url, category, description, contact_email, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).bind(id, name, url, category || null, description, contactEmail, new Date().toISOString()).run();
  } catch {
    return fail(500, 'store_failed', 'The suggestion could not be saved. Please try again.');
  }
  return json({ ok: true }, 201);
}

async function handleAdminSuggestions(request, env, url) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env.DB) return fail(503, 'database_unavailable', 'The suggestions database is not bound.');
  const status = url.searchParams.get('status') || 'open';
  if (!SUGGESTION_STATUSES.has(status)) return fail(400, 'invalid_status', 'Status must be one of: open, reviewed, approved, rejected.');
  const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  try {
    const { results } = await env.DB.prepare(
      'SELECT id, name, url, category, description, contact_email, status, created_at FROM resource_suggestions WHERE status = ? ORDER BY created_at DESC LIMIT ?',
    ).bind(status, limit).all();
    return json({ suggestions: results || [], status, count: (results || []).length });
  } catch {
    return fail(503, 'database_unavailable', 'The suggestions table is unavailable (migration 0005_resource_suggestions may not be applied).');
  }
}

async function handleAdminSuggestionUpdate(request, env, suggestionId) {
  const denied = requireAdmin(request, env);
  if (denied) return denied;
  if (!env.DB) return fail(503, 'database_unavailable', 'The suggestions database is not bound.');
  const contentType = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(contentType)) return fail(415, 'unsupported_media_type', 'Send JSON.');
  let body;
  try { body = JSON.parse(await request.text()); } catch { return fail(400, 'invalid_json', 'That update was not valid JSON.'); }
  const status = String((body && body.status) || '').trim();
  if (!SUGGESTION_STATUSES.has(status)) return fail(400, 'invalid_status', 'Status must be one of: open, reviewed, approved, rejected.');
  try {
    const res = await env.DB.prepare('UPDATE resource_suggestions SET status = ? WHERE id = ?').bind(status, suggestionId).run();
    const changes = res && res.meta ? Number(res.meta.changes || 0) : 0;
    if (!changes) return fail(404, 'not_found', 'No such suggestion.');
    const row = await env.DB.prepare('SELECT id, name, url, category, description, contact_email, status, created_at FROM resource_suggestions WHERE id = ?').bind(suggestionId).first();
    return json({ ok: true, suggestion: row || null });
  } catch {
    return fail(503, 'database_unavailable', 'The suggestions table is unavailable (migration 0005_resource_suggestions may not be applied).');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      if (request.method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
      return json({ ok: true, service: 'accessweave', database: Boolean(env.DB) });
    }

    if (url.pathname === '/api/report') {
      if (request.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
      return handleReport(request, env);
    }

    if (url.pathname === '/api/admin/reports') {
      if (request.method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
      return handleAdminList(request, env, url);
    }

    const adminReportMatch = url.pathname.match(/^\/api\/admin\/reports\/([^/]+)$/);
    if (adminReportMatch) {
      if (request.method !== 'PATCH') return fail(405, 'method_not_allowed', 'Use PATCH.');
      return handleAdminUpdate(request, env, decodeURIComponent(adminReportMatch[1]));
    }

    if (url.pathname === '/api/suggest') {
      if (request.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
      return handleSuggest(request, env);
    }

    if (url.pathname === '/api/admin/suggestions') {
      if (request.method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
      return handleAdminSuggestions(request, env, url);
    }

    const adminSuggestionMatch = url.pathname.match(/^\/api\/admin\/suggestions\/([^/]+)$/);
    if (adminSuggestionMatch) {
      if (request.method !== 'PATCH') return fail(405, 'method_not_allowed', 'Use PATCH.');
      return handleAdminSuggestionUpdate(request, env, decodeURIComponent(adminSuggestionMatch[1]));
    }

    if (url.pathname.startsWith('/api/')) {
      return fail(404, 'not_found', 'No such API route.');
    }

    return env.ASSETS.fetch(request);
  },
};
