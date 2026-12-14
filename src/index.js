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

    if (url.pathname.startsWith('/api/')) {
      return fail(404, 'not_found', 'No such API route.');
    }

    return env.ASSETS.fetch(request);
  },
};
