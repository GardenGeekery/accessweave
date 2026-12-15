#!/usr/bin/env node
// AccessWeave automated URL rechecker.
//
// Checks that listing SOURCE urls still respond, and records the outcome as
// verification.urlCheck {at, status} in data/*.json. This is deliberately NOT
// verification of contents: a reachable page does not confirm services,
// eligibility, hours or costs. Human-verified fields (level, checkedAt) are
// never touched by this script — it only adds freshness evidence about the
// URL itself, and the site badges say exactly that.
//
// Usage:
//   node scripts/recheck.mjs [--limit N] [--write] [--max-age-days 180]
// Default is a dry report. --write persists urlCheck stamps to data/*.json.
// Requests are sequential with a delay, identify as AccessWeaveBot, follow
// at most 3 redirects re-validating every hop, and only ever touch https
// public hosts (no credentials, localhost, or private/documentation IPs).

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['resources.json', 'technology.json', 'diy.json'];

function isPrivateIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + TEST-NET-1 (192.0.2)
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking + TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3 (203.0.113)
  if (a >= 224) return true; // multicast/reserved
  return false;
}

export function isSafePublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (isPrivateIpv4(host)) return false;
  if (host.startsWith('[') || host.includes(':')) {
    const v6 = host.replace(/^\[|\]$/g, '');
    if (v6 === '::1' || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('fc') || v6.startsWith('fd')) return false;
  }
  return true;
}

export function daysSince(iso, today) {
  if (!iso) return Infinity;
  const d = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${iso}T00:00:00Z`)) / 864e5);
  return Number.isFinite(d) ? d : Infinity;
}

export function freshnessOf(verification, today) {
  if (!verification?.checkedAt) return 'not-rechecked';
  const days = daysSince(verification.checkedAt, today);
  if (days <= 180) return 'current';
  if (days <= 365) return 'aging';
  return 'stale';
}

/** Listings due for a URL recheck, most urgent first:
 *  never-rechecked, then stalest verification, then stalest URL check. */
export function dueListings(entries, { today = new Date().toISOString().slice(0, 10), maxAgeDays = 180, urlMaxAgeDays = 30 } = {}) {
  return entries
    .filter((e) => isSafePublicUrl(e.source?.url))
    .filter((e) => {
      const fresh = freshnessOf(e.verification, today);
      const urlAge = daysSince(e.verification?.urlCheck?.at, today);
      return fresh === 'not-rechecked' || fresh === 'stale' || fresh === 'aging'
        || !Number.isFinite(urlAge) || urlAge > urlMaxAgeDays;
    })
    .sort((a, b) => {
      const rank = (e) => ({ 'not-rechecked': 0, stale: 1, aging: 2, current: 3 })[freshnessOf(e.verification, today)];
      return (rank(a) - rank(b))
        || (daysSince(b.verification?.checkedAt, today) - daysSince(a.verification?.checkedAt, today))
        || (daysSince(b.verification?.urlCheck?.at, today) - daysSince(a.verification?.urlCheck?.at, today));
    });
}

/** Return a NEW verification object with the URL-check stamp applied.
 *  Level and checkedAt (human verification) are never modified. */
export function applyResult(verification, result, today) {
  const urlCheck = { at: today, status: result.status };
  if (result.finalUrl && result.finalUrl !== verification?.urlCheck?.finalUrl) urlCheck.finalUrl = result.finalUrl;
  return { ...(verification || {}), urlCheck };
}

export async function checkUrl(startUrl, { fetchImpl = fetch, timeoutMs = 10_000, maxRedirects = 3 } = {}) {
  let current = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafePublicUrl(current)) return { status: 'error', finalUrl: current, reason: 'unsafe-url' };
    let res;
    try {
      res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': 'AccessWeaveBot/1.0 (+https://accessweave.org/sources/)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      return { status: 'error', finalUrl: current, reason: String(e?.name || e) };
    }
    try { await res.body?.cancel(); } catch { /* headers are all we need */ }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { status: 'error', finalUrl: current, httpStatus: res.status };
      if (hop === maxRedirects) return { status: 'redirect', finalUrl: current, httpStatus: res.status };
      current = new URL(loc, current).href;
      continue;
    }
    if (res.status === 404 || res.status === 410) return { status: 'unreachable', finalUrl: current, httpStatus: res.status };
    if (res.status >= 200 && res.status < 300) return { status: 'reachable', finalUrl: current, httpStatus: res.status };
    return { status: 'error', finalUrl: current, httpStatus: res.status };
  }
  return { status: 'redirect', finalUrl: current };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const limit = Math.max(1, Number.parseInt(opt('--limit', '10'), 10) || 10);
  const maxAgeDays = Math.max(1, Number.parseInt(opt('--max-age-days', '180'), 10) || 180);
  const write = args.includes('--write');
  const dataDir = opt('--data-dir', join(ROOT, 'data'));
  const today = new Date().toISOString().slice(0, 10);

  const files = {};
  const entries = [];
  for (const f of FILES) {
    const arr = JSON.parse(readFileSync(join(dataDir, f), 'utf8'));
    files[f] = arr;
    arr.forEach((entry, index) => entries.push({ entry, file: f, index }));
  }
  const due = dueListings(entries.map((x) => x.entry), { today, maxAgeDays }).slice(0, limit);
  const byId = new Map(entries.map((x) => [x.entry.id, x]));
  console.log(`AccessWeave recheck ${today}: ${due.length} due listing(s)${write ? ' (writing urlCheck stamps)' : ' (dry run — pass --write to save)'}`);
  for (const entry of due) {
    const result = await checkUrl(entry.source.url);
    const ref = byId.get(entry.id);
    console.log(`- ${entry.id}: ${result.status}${result.httpStatus ? ` (HTTP ${result.httpStatus})` : ''} ${result.finalUrl}`);
    if (write && ref) {
      ref.entry.verification = applyResult(ref.entry.verification, result, today);
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  if (write) {
    for (const [f, arr] of Object.entries(files)) {
      writeFileSync(join(dataDir, f), JSON.stringify(arr, null, 2) + '\n', 'utf8');
    }
    console.log('updated:', Object.keys(files).join(', '));
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
