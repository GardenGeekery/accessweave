import { handleCheckout, handlePortal, handleWebhook, billingEnabled, getSubscriptionRow, limitForSubscription, rateLimitHit, fingerprintFor } from "./billing.js";

// AccessWeave Worker: static frontend (ASSETS) + GET /api/scan?url=...
// Accessibility scan of a public page's HTML: fetch (SSRF-guarded, same
// hardening pattern as SiteSerf's checker), extract structural facts,
// run WCAG-oriented checks, return plain-English results. Bodies are
// capped and never stored. Automation catches only part of WCAG — the
// API response and UI both say so.

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; media-src 'self' blob:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

function json(data, status = 200) {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers });
}
function fail(status, message, code) {
  return json({ error: message, code }, status);
}

// ---------- SSRF guards (pattern shared with SiteSerf checker) ----------
export function isPrivateIp(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (s.includes(":")) {
    if (s === "::1" || s === "::") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    if (s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb")) return true;
    if (s.startsWith("fc") || s.startsWith("fd")) return true;
    if (s.startsWith("ff")) return true;
    if (s.startsWith("2001:db8") || s.startsWith("2001:0db8")) return true;
    if (s.startsWith("100:") || s.startsWith("64:ff9b:")) return true;
    return false;
  }
  const parts = s.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return true;
  const [a, b] = parts.map(Number);
  if (parts.some((p) => Number(p) > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 51 || b === 18 || b === 19)) return true;
  if (a === 203 && b === 0) return true;
  if (a >= 224) return true;
  return false;
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home", ".lan", ".intranet", ".corp", ".private", ".invalid", ".test"];
const BLOCKED_HOSTS = new Set(["localhost", "broadcasthost"]);
export class TargetError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
export function parseTarget(raw) {
  let text = String(raw || "").trim();
  if (!text || text.length > 2048) throw new TargetError("Enter a website URL to scan.", "INVALID_URL");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text;
  let url;
  try { url = new URL(text); } catch { throw new TargetError("That does not look like a valid URL.", "INVALID_URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TargetError("Only http:// and https:// URLs can be scanned.", "INVALID_URL");
  }
  if (url.username || url.password) throw new TargetError("URLs with embedded credentials cannot be scanned.", "INVALID_URL");
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[/, "").replace(/\]$/, "");
  if (!host) throw new TargetError("Enter a website URL to scan.", "INVALID_URL");
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((sfx) => host.endsWith(sfx))) {
    throw new TargetError("That address is not a public website.", "PRIVATE_TARGET");
  }
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  if (isIp && isPrivateIp(host)) throw new TargetError("That address is not a public website.", "PRIVATE_TARGET");
  url.hash = "";
  return url;
}

async function dohAnswers(hostname, type) {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return (data.Answer || []).filter((a) => a.type === (type === "AAAA" ? 28 : 1)).map((a) => a.data);
}
async function hostResolvesPublic(hostname) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":")) return !isPrivateIp(hostname);
  try {
    const [a, aaaa] = await Promise.all([dohAnswers(hostname, "A"), dohAnswers(hostname, "AAAA")]);
    const all = [...a, ...aaaa];
    if (!all.length) return false;
    return all.every((ip) => !isPrivateIp(ip));
  } catch {
    return false;
  }
}

// ---------- HTML fact extraction (static markup only; no JS execution) ----------
const stripTags = (s) => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[2] ?? m[3] ?? m[4] ?? "") : null;
};
const hasAttr = (tag, name) => new RegExp(`\\b${name}(\\s*=|\\s|>)`, "i").test(tag);

export function extractFacts(html) {
  const h = String(html || "");
  const htmlTag = (h.match(/<html\b[^>]*>/i) || [""])[0];
  const title = stripTags((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  const metaDesc = attr((h.match(/<meta\b[^>]*name=["']description["'][^>]*>/i) || [""])[0], "content");
  const viewportTag = (h.match(/<meta\b[^>]*name=["']viewport["'][^>]*>/i) || [""])[0];
  const viewport = attr(viewportTag, "content") || "";

  const imgs = [...h.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  const headings = [...h.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => ({ level: Number(m[1]), text: stripTags(m[2]).slice(0, 80) }));
  const links = [...h.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => {
    const open = m[0].slice(0, m[0].indexOf(">") + 1);
    return { href: attr(open, "href") || "", text: stripTags(m[1]), ariaLabel: attr(open, "aria-label") };
  });
  const buttons = [...h.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)].map((m) => {
    const open = m[0].slice(0, m[0].indexOf(">") + 1);
    return { text: stripTags(m[1]), ariaLabel: attr(open, "aria-label") || attr(open, "title") };
  });
  const labelFors = new Set([...h.matchAll(/<label\b[^>]*\bfor\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]));
  // Fields wrapped inside a <label>…</label> element are labelled too
  // (common pattern that naive for/id checks miss — a false-positive source).
  const labelRanges = [...h.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)].map((m) => [m.index, m.index + m[0].length]);
  const inputs = [...h.matchAll(/<(input|textarea|select)\b[^>]*>/gi)].map((m) => {
    const tag = m[0];
    const type = (attr(tag, "type") || (m[1].toLowerCase() === "input" ? "text" : m[1].toLowerCase())).toLowerCase();
    const wrapped = labelRanges.some(([a, b]) => m.index > a && m.index < b);
    return {
      tag: m[1].toLowerCase(), type,
      id: attr(tag, "id"),
      labelled: Boolean(attr(tag, "aria-label") || attr(tag, "aria-labelledby") || attr(tag, "title") || wrapped || (attr(tag, "id") && labelFors.has(attr(tag, "id")))),
    };
  }).filter((i) => !["hidden", "submit", "button", "image", "reset"].includes(i.type));
  const iframes = [...h.matchAll(/<iframe\b[^>]*>/gi)].map((m) => ({ title: attr(m[0], "title") }));
  const ids = [...h.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  const dupIds = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  const tables = [...h.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].map((m) => ({ hasTh: /<th\b/i.test(m[1]) }));
  const positiveTabindex = [...h.matchAll(/\btabindex\s*=\s*["']?(\d+)/gi)].filter((m) => Number(m[1]) > 0).length;
  const landmarks = {
    header: /<header\b/i.test(h), nav: /<nav\b/i.test(h), main: /<main\b/i.test(h), footer: /<footer\b/i.test(h),
  };
  const blankTargets = [...h.matchAll(/<a\b[^>]*\btarget\s*=\s*["']?_blank["']?[^>]*>/gi)].filter((m) => {
    const rel = (attr(m[0], "rel") || "").toLowerCase();
    return !rel.includes("noopener");
  }).length;
  const placeholderLinks = links.filter((l) => !l.href || l.href === "#" || /^javascript:/i.test(l.href)).length;
  const emptyHeadings = headings.filter((x) => !x.text).length;
  const altTooLong = imgs.filter((t) => (attr(t, "alt") || "").length > 150).length;
  const firstLinkHref = (links[0] || {}).href || "";
  const hasSkipLink = /^#/.test(firstLinkHref);
  return {
    lang: attr(htmlTag, "lang"),
    title,
    hasMetaDescription: Boolean(metaDesc),
    viewport,
    images: { total: imgs.length, missingAlt: imgs.filter((t) => !hasAttr(t, "alt")).length, emptyAlt: imgs.filter((t) => hasAttr(t, "alt") && (attr(t, "alt") || "") === "").length },
    headings,
    links: { total: links.length, emptyText: links.filter((l) => !l.text && !l.ariaLabel).length, generic: links.filter((l) => /^(click here|here|read more|more|link)(\.|!)?$/i.test(l.text)).length },
    buttons: { total: buttons.length, unlabelled: buttons.filter((b) => !b.text && !b.ariaLabel).length },
    inputs: { total: inputs.length, unlabelled: inputs.filter((i) => !i.labelled).length },
    iframes: { total: iframes.length, untitled: iframes.filter((f) => !f.title).length },
    duplicateIds: dupIds,
    tablesWithoutHeaders: tables.filter((t) => !t.hasTh).length,
    positiveTabindex,
    landmarks,
    blankTargets,
    placeholderLinks,
    emptyHeadings,
    altTooLong,
    hasSkipLink,
  };
}

const GENERIC_LINK_FIX = "Give links descriptive text (say where they go) instead of “click here”.";
export function runChecks(f) {
  const checks = [];
  const add = (id, label, pass, detail, fix, wcag, level = "fail") =>
    checks.push({ id, label, status: pass ? "pass" : level, detail, fix: pass ? null : fix, wcag });
  add("lang", "Page language declared", Boolean(f.lang), f.lang ? `<html lang="${f.lang}"> is set.` : "No lang attribute on <html>.", "Add lang=\"en\" (or your language) to the <html> tag so screen readers pronounce text correctly.", "3.1.1 Language of Page");
  add("title", "Descriptive page title", f.title.length >= 10, f.title ? `Title: “${f.title.slice(0, 90)}”` : "No <title> found.", "Add a unique, descriptive <title> (10+ characters) for every page.", "2.4.2 Page Titled");
  add("viewport", "Zoom not disabled", !/user-scalable\s*=\s*no/i.test(f.viewport) && !(/maximum-scale\s*=\s*([12](\.\d+)?)([,\s]|$)/.test(f.viewport) && parseFloat((f.viewport.match(/maximum-scale\s*=\s*([0-9.]+)/i) || [])[1]) < 2),
    f.viewport ? (/(user-scalable\s*=\s*no|maximum-scale\s*=\s*[12](\D|$))/i.test(f.viewport) ? "Viewport restricts zooming." : "Viewport allows zooming.") : "No viewport meta (fine for desktop-only pages; mobile pages should allow zoom).",
    "Remove user-scalable=no and maximum-scale below 2 so low-vision users can zoom.", "1.4.4 Resize Text");
  add("img-alt", "Images have alt text", f.images.missingAlt === 0,
    f.images.total === 0 ? "No <img> elements found." : `${f.images.total} image(s), ${f.images.missingAlt} missing alt text${f.images.emptyAlt ? `, ${f.images.emptyAlt} marked decorative (alt="")` : ""}.`,
    "Add alt text describing each meaningful image; use alt=\"\" only for purely decorative ones.", "1.1.1 Non-text Content");
  const h1s = f.headings.filter((x) => x.level === 1).length;
  add("one-h1", "Exactly one H1 heading", h1s === 1, h1s === 1 ? `H1: “${f.headings[0].text}”` : h1s === 0 ? "No H1 heading found." : `${h1s} H1 headings found.`,
    "Use exactly one H1 per page — the main topic — and demote the rest.", "1.3.1 Info and Relationships", h1s === 0 ? "fail" : "warn");
  let skip = null;
  for (let i = 1; i < f.headings.length; i++) {
    if (f.headings[i].level > f.headings[i - 1].level + 1) { skip = `H${f.headings[i - 1].level} → H${f.headings[i].level} at “${f.headings[i].text}”`; break; }
  }
  add("heading-order", "Headings don't skip levels", !skip, skip ? `Heading level skipped: ${skip}` : f.headings.length ? "Heading levels descend in order." : "No headings found.",
    "Nest headings one level at a time (H2 under H1, H3 under H2) to mirror the page outline.", "1.3.1 Info and Relationships", "warn");
  add("link-text", "Links have discernible text", f.links.emptyText === 0,
    f.links.total === 0 ? "No links found." : `${f.links.total} link(s), ${f.links.emptyText} with no text or aria-label.`,
    "Give every link visible text (or an aria-label) saying where it leads.", "2.4.4 Link Purpose", "fail");
  add("link-generic", "No generic link wording", f.links.generic === 0,
    f.links.generic ? `${f.links.generic} link(s) say things like “click here” or “read more”.` : "No generic link phrases found.",
    GENERIC_LINK_FIX, "2.4.4 Link Purpose", "warn");
  add("button-name", "Buttons have accessible names", f.buttons.unlabelled === 0,
    f.buttons.total === 0 ? "No <button> elements found." : `${f.buttons.total} button(s), ${f.buttons.unlabelled} with no text or label.`,
    "Put a short text label (or aria-label) on every button.", "4.1.2 Name, Role, Value");
  add("input-label", "Form fields are labelled", f.inputs.unlabelled === 0,
    f.inputs.total === 0 ? "No form fields found." : `${f.inputs.total} field(s), ${f.inputs.unlabelled} without a <label>, aria-label, or title.`,
    "Associate a <label for=\"…\"> with every field, or add an aria-label.", "1.3.1 Info and Relationships");
  add("iframe-title", "Frames are titled", f.iframes.untitled === 0,
    f.iframes.total === 0 ? "No iframes found." : `${f.iframes.total} iframe(s), ${f.iframes.untitled} without a title.`,
    "Add a title attribute to each iframe describing its contents.", "4.1.2 Name, Role, Value");
  add("duplicate-ids", "IDs are unique", f.duplicateIds.length === 0,
    f.duplicateIds.length ? `Duplicate id(s): ${f.duplicateIds.slice(0, 5).join(", ")}.` : "No duplicate IDs found.",
    "Ensure every id appears once — duplicates break label and ARIA references.", "4.1.1 Parsing");
  add("tabindex", "No positive tabindex", f.positiveTabindex === 0,
    f.positiveTabindex ? `${f.positiveTabindex} element(s) use tabindex=\"1\" or higher.` : "No positive tabindex values.",
    "Remove positive tabindex values; use natural tab order (or tabindex=\"0\"/-1 only).", "2.4.3 Focus Order", "warn");
  add("table-headers", "Data tables have header cells", f.tablesWithoutHeaders === 0,
    f.tablesWithoutHeaders ? `${f.tablesWithoutHeaders} table(s) have no <th> cells.` : "Tables use header cells (or none found).",
    "Mark column/row headers with <th> so screen readers can announce them.", "1.3.1 Info and Relationships", "warn");
  add("blank-target", "New-tab links are safe", f.blankTargets === 0,
    f.blankTargets ? `${f.blankTargets} link(s) open a new tab without rel="noopener".` : "No unsafe target=_blank links found.",
    "Add rel=\"noopener\" to target=\"_blank\" links so the new page can't script-control yours.", "4.1.2 Name, Role, Value", "warn");
  add("placeholder-links", "No placeholder links", f.placeholderLinks === 0,
    f.placeholderLinks ? `${f.placeholderLinks} link(s) point to "#" or javascript:.` : "No placeholder links found.",
    "Point placeholder links at real destinations (or render them as disabled buttons).", "2.4.4 Link Purpose", "warn");
  add("empty-headings", "No empty headings", f.emptyHeadings === 0,
    f.emptyHeadings ? `${f.emptyHeadings} heading(s) have no text.` : "Every heading has text.",
    "Give each heading real text or remove it — empty headings confuse navigation.", "1.3.1 Info and Relationships", "warn");
  add("alt-length", "Alt text isn't overlong", f.altTooLong === 0,
    f.altTooLong ? `${f.altTooLong} image(s) use alt text over 150 characters.` : "Alt texts are concise.",
    "Keep alt text short; put long descriptions in nearby page text instead.", "1.1.1 Non-text Content", "warn");
  add("skip-link", "Skip link present", f.hasSkipLink,
    f.hasSkipLink ? "First link jumps into the page (skip link pattern)." : "No skip-to-content link found as the first link.",
    "Add a visually-hidden 'Skip to main content' link as the first focusable element.", "2.4.1 Bypass Blocks", "warn");
  add("landmarks", "Landmark regions present", f.landmarks.main,
    `header:${f.landmarks.header ? "✓" : "—"} nav:${f.landmarks.nav ? "✓" : "—"} main:${f.landmarks.main ? "✓" : "—"} footer:${f.landmarks.footer ? "✓" : "—"}`,
    "Wrap primary content in <main> (and use <header>/<nav>/<footer>) so assistive tech can jump by region.", "1.3.1 Info and Relationships", "warn");
  return checks;
}

// ---------- Scan handler ----------
const MAX_BYTES = 2_000_000;
async function fetchHtmlText(url) {
  const res = await fetch(url.href, {
    method: "GET",
    redirect: "follow",
    headers: { "user-agent": "AccessWeave/1.0 (+https://accessweave.org/)", accept: "text/html,*/*" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok && res.status !== 200) {
    // Still scan error pages' markup if any? No — report the status plainly.
    throw new TargetError(`That URL responded with HTTP ${res.status}.`, "BAD_STATUS");
  }
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_BYTES) throw new TargetError("That page is too large for a quick scan (over 2 MB).", "TOO_LARGE");
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) { try { await reader.cancel(); } catch {} throw new TargetError("That page is too large for a quick scan (over 2 MB).", "TOO_LARGE"); }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    return { text: new TextDecoder().decode(buf), finalUrl: res.url || url.href, status: res.status };
  }
  return { text: await res.text(), finalUrl: res.url || url.href, status: res.status };
}

export async function scanUrl(rawUrl) {
  const started = Date.now();
  const target = parseTarget(rawUrl);
  if (!(await hostResolvesPublic(target.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[/, "").replace(/\]$/, "")))) {
    throw new TargetError("That address does not resolve to a public website.", "PRIVATE_TARGET");
  }
  const { text, finalUrl, status } = await fetchHtmlText(target);
  const facts = extractFacts(text);
  const checks = runChecks(facts);
  const errors = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  const passed = checks.filter((c) => c.status === "pass").length;
  return {
    ok: true,
    checkedUrl: finalUrl,
    status,
    timingMs: Date.now() - started,
    summary: { passed, warnings, errors, total: checks.length },
    facts: {
      headings: facts.headings.length,
      images: facts.images.total,
      links: facts.links.total,
      formFields: facts.inputs.total,
    },
    checks,
    note: "Automated checks catch only part of WCAG. Contrast, keyboard paths, and screen-reader behavior still need manual testing.",
  };
}

// ---------- Saved reports + monitors (Session 24) ----------
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken(n = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomId(prefix = "") {
  return prefix + randomToken(6);
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[m]));
function pageResponse(html, status = 200) {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "public, max-age=300");
  return new Response(html, { status, headers });
}
function mailConfigured(env) {
  return Boolean(env.RESEND_API_KEY && env.MAIL_FROM);
}
async function sendMail(env, { to, subject, text }) {
  if (!mailConfigured(env)) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch {
    return false;
  }
}
export async function saveReport(env, result) {
  const id = randomId("r");
  await env.DB.prepare("INSERT INTO scans (id, url, summary, checks, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, result.checkedUrl, JSON.stringify(result.summary), JSON.stringify(result.checks), new Date().toISOString()).run();
  return id;
}
export async function getReportRow(env, id) {
  if (!/^r[0-9a-f]{6,24}$/.test(id)) return null;
  return env.DB.prepare("SELECT id, url, summary, checks, created_at FROM scans WHERE id = ?").bind(id).first();
}
function reportPage(row) {
  let summary = {}, checks = [];
  try { summary = JSON.parse(row.summary); checks = JSON.parse(row.checks); } catch {}
  const rows = checks.map((c) => `<li class="check ${esc(c.status)}"><span class="badge">${c.status === "pass" ? "PASS" : c.status === "warn" ? "WARN" : "FIX"}</span><span><strong>${esc(c.label)}</strong><span class="detail">${esc(c.detail)}</span>${c.fix ? `<span class="fix">Fix: ${esc(c.fix)}</span>` : ""}<span class="wcag">WCAG: ${esc(c.wcag || "")}</span></span></li>`).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Accessibility report — ${esc(row.url)}</title><meta name="robots" content="noindex">
<style>body{font-family:system-ui,sans-serif;color:#10231f;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.6}h1{font-size:26px;word-break:break-all}.meta{color:#4c625c}.check-list{list-style:none;padding:0}.check{display:flex;gap:12px;padding:12px 0;border-top:1px solid #d8e6e1}.badge{font-size:11px;font-weight:800;padding:4px 9px;border-radius:999px;height:fit-content;min-width:52px;text-align:center}.pass .badge{background:#e7f4f1;color:#0b6e63}.warn .badge{background:#fff8e6;color:#9a6b00}.fail .badge{background:#fdf0ef;color:#b3261e}.detail,.fix,.wcag{display:block;font-size:14px}.detail{color:#4c625c}@media print{body{margin:0}}</style></head>
<body><p><a href="https://accessweave.org/">AccessWeave</a> report</p><h1>${esc(row.url)}</h1>
<p class="meta">Scanned ${esc(row.created_at)} · ${summary.passed ?? "?"} passed · ${summary.warnings ?? "?"} warnings · ${summary.errors ?? "?"} fixes needed</p>
<ul class="check-list">${rows}</ul>
<p>Automated scans catch only part of WCAG — contrast, keyboard paths, and screen-reader behavior need manual testing.</p>
<p><a href="https://accessweave.org/">Run your own scan at accessweave.org</a></p></body></html>`;
  return pageResponse(html);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export async function createMonitor(request, env) {
  let body;
  try { body = await request.json(); } catch { return fail(400, "Invalid JSON body.", "INVALID_JSON"); }
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(400, "Enter a valid email address.", "INVALID_EMAIL");
  let target;
  try { target = parseTarget(body.url); } catch (e) { return fail(400, e.message, e.code || "INVALID_URL"); }
  const fp = await fingerprintFor(request, "monitor-create");
  if (!(await rateLimitHit(env.DB, `monitor:${fp}`, 10, 3600 * 1000))) {
    return fail(429, "You're adding monitors faster than we can confirm them — try again in a bit.", "RATE_LIMITED");
  }
  // Entitlement (Session 25): billing on → active subscription activates
  // immediately (plan site limit applies); everyone else queues as pending
  // (1 free pending slot when billing is on, 3 while it's off — S24 behavior).
  let status = "pending";
  let cap = 3;
  if (billingEnabled(env)) {
    const sub = await getSubscriptionRow(env.DB, email);
    const lim = limitForSubscription(sub);
    if (lim > 0) { cap = lim; status = "active"; } else { cap = 1; }
  }
  const existing = await env.DB.prepare("SELECT COUNT(*) AS n FROM monitors WHERE email = ?").bind(email).first().catch(() => null);
  if ((existing?.n || 0) >= cap) {
    return fail(402, status === "active" ? "Your plan's site limit is reached — upgrade or remove a monitor." : "Free monitors are limited to one pending site. Subscribe to monitor more.", "PLAN_LIMIT");
  }
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const id = randomId("m");
  await env.DB.prepare("INSERT INTO monitors (id, url, email, token_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, target.href, email, tokenHash, status, new Date().toISOString()).run();
  if (status === "active") {
    return json({ ok: true, status: "active", message: "Monitoring active on your plan." }, 201);
  }
  if (mailConfigured(env)) {
    const confirmUrl = `https://accessweave.org/confirm.html#token=${token}`;
    await sendMail(env, {
      to: email,
      subject: "Confirm your AccessWeave monitor",
      text: `Confirm monitoring for ${target.href}:\n${confirmUrl}\n\nYou'll get an email when the accessibility summary changes. Unsubscribe anytime from the manage link in alert emails.`,
    });
    return json({ ok: true, status: "confirmation_sent" }, 201);
  }
  // Mail not switched on yet (owner adds RESEND_API_KEY + MAIL_FROM): the
  // monitor is stored pending; we never return the raw token — it only
  // ever travels by email once delivery is configured.
  return json({ ok: true, status: "pending", message: "You're on the list. Email alerts activate when monitoring launches — we'll confirm your address then." }, 201);
}
export async function listMonitors(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return fail(401, "Missing monitor token.", "UNAUTHORIZED");
  const hash = await sha256Hex(token);
  const me = await env.DB.prepare("SELECT email FROM monitors WHERE token_hash = ? LIMIT 1").bind(hash).first();
  if (!me) return fail(401, "Unknown token.", "UNAUTHORIZED");
  const rows = await env.DB.prepare("SELECT id, url, status, last_run_at, created_at FROM monitors WHERE email = ? ORDER BY created_at DESC").bind(me.email).all();
  return json({ ok: true, email: me.email, monitors: rows.results || [] });
}
export async function manageMonitor(request, env, id) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return fail(401, "Missing monitor token.", "UNAUTHORIZED");
  const hash = await sha256Hex(token);
  const me = await env.DB.prepare("SELECT email FROM monitors WHERE token_hash = ? LIMIT 1").bind(hash).first();
  if (!me) return fail(401, "Unknown token.", "UNAUTHORIZED");
  const row = await env.DB.prepare("SELECT id, status FROM monitors WHERE id = ? AND email = ?").bind(id, me.email).first();
  if (!row) return fail(404, "Monitor not found.", "NOT_FOUND");
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM monitors WHERE id = ?").bind(id).run();
    return json({ ok: true, deleted: true });
  }
  let body = {};
  try { body = await request.json(); } catch {}
  const next = body.action === "pause" ? "paused" : body.action === "resume" ? "active" : null;
  if (!next) return fail(400, "action must be pause or resume.", "INVALID_ACTION");
  await env.DB.prepare("UPDATE monitors SET status = ? WHERE id = ?").bind(next, id).run();
  return json({ ok: true, id, status: next });
}
// Confirmation tokens arrive in the URL FRAGMENT (#token=…) and are POSTed
// in the body by the static /confirm.html page — tokens never appear in
// request URLs, server logs, referrers, or browser history entries a
// third party could read. (S30 leakage fix; GET ?token= is not accepted.)
export async function confirmMonitor(request, env) {
  let body = {};
  try { body = await request.json(); } catch { return fail(400, "Invalid JSON body.", "INVALID_JSON"); }
  const token = String(body.token || "");
  if (!token) return fail(400, "Missing token. Use the full confirmation link from your email.", "MISSING_TOKEN");
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT id, status FROM monitors WHERE token_hash = ?").bind(hash).first();
  if (!row) return fail(404, "This confirmation link is unknown or already used.", "NOT_FOUND");
  await env.DB.prepare("UPDATE monitors SET status = 'active' WHERE id = ?").bind(row.id).run();
  return json({ ok: true, status: "active" });
}
async function runDueMonitors(env) {
  const cutoff = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
  const due = await env.DB.prepare(
    "SELECT id, url, email, last_signature FROM monitors WHERE status = 'active' AND (last_run_at IS NULL OR last_run_at < ?) ORDER BY last_run_at ASC LIMIT 20"
  ).bind(cutoff).all();
  for (const m of due.results || []) {
    let signature = null;
    try {
      const result = await scanUrl(m.url);
      signature = `${result.summary.errors}/${result.summary.warnings}/${result.summary.passed}`;
      if (m.last_signature && m.last_signature !== signature && mailConfigured(env)) {
        await sendMail(env, {
          to: m.email,
          subject: `Accessibility summary changed: ${m.url}`,
          text: `Your monitored page ${m.url} changed since the last scan.\nBefore: errors/warnings/passed ${m.last_signature}\nNow: ${signature}\n\nRun a fresh scan: https://accessweave.org/#checker`,
        });
      }
    } catch {}
    await env.DB.prepare("UPDATE monitors SET last_run_at = ?, last_signature = ? WHERE id = ?")
      .bind(new Date().toISOString(), signature || m.last_signature, m.id).run();
  }
  // Retention: saved reports older than 90 days are deleted.
  const old = new Date(Date.now() - 90 * 86400000).toISOString();
  await env.DB.prepare("DELETE FROM scans WHERE id IN (SELECT id FROM scans WHERE created_at < ? LIMIT 500)").bind(old).run().catch(() => {});
}

async function handleScan(request, env) {
  const { searchParams } = new URL(request.url);
  try {
    const result = await scanUrl(searchParams.get("url"));
    if (searchParams.get("save") === "1" && env?.DB) {
      try {
        const reportId = await saveReport(env, result);
        result.reportId = reportId;
        result.reportUrl = `https://accessweave.org/r/${reportId}`;
      } catch {}
    }
    return json(result);
  } catch (e) {
    if (e instanceof TargetError) {
      const status = e.code === "BAD_STATUS" ? 502 : 400;
      return fail(status, e.message, e.code);
    }
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return fail(504, "That site took too long to respond.", "TIMEOUT");
    return fail(502, "Could not reach that URL. Check the address and try again.", "FETCH_FAILED");
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDueMonitors(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/scan" && request.method === "GET") return await handleScan(request, env);
      if (url.pathname === "/api/billing/checkout" && request.method === "POST") return await handleCheckout(request, env);
      if (url.pathname === "/api/billing/portal" && request.method === "POST") return await handlePortal(request, env);
      if (url.pathname === "/api/billing/webhook" && request.method === "POST") return await handleWebhook(request, env, { sendMail });
      if (url.pathname === "/api/monitors/confirm" && request.method === "POST") return await confirmMonitor(request, env);
      if (url.pathname === "/api/monitors" && request.method === "POST") return await createMonitor(request, env);
      if (url.pathname === "/api/monitors" && request.method === "GET") return await listMonitors(request, env);
      const monMatch = /^\/api\/monitors\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (monMatch && (request.method === "POST" || request.method === "DELETE")) {
        return await manageMonitor(request, env, decodeURIComponent(monMatch[1]));
      }
      const repMatch = /^\/api\/reports\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (repMatch && request.method === "GET") {
        const row = await getReportRow(env, decodeURIComponent(repMatch[1]));
        if (!row) return fail(404, "Report not found (they expire after 90 days).", "NOT_FOUND");
        return json({ ok: true, id: row.id, url: row.url, summary: JSON.parse(row.summary), checks: JSON.parse(row.checks), createdAt: row.created_at });
      }
      const pageMatch = /^\/r\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (pageMatch && request.method === "GET") {
        const row = await getReportRow(env, decodeURIComponent(pageMatch[1]));
        if (!row) return pageResponse("<h1>Report not found</h1><p>Saved reports expire after 90 days.</p>", 404);
        return reportPage(row);
      }
      if (!url.pathname.startsWith("/api/")) {
        if (!env.ASSETS) return json({ error: "Not found", code: "NOT_FOUND" }, 404);
        let assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status === 404 && request.method === "GET" && !url.pathname.includes(".")) {
          assetRes = await env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), request));
        }
        const headers = new Headers(assetRes.headers);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
        return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers });
      }
      return fail(404, "Not found.", "NOT_FOUND");
    } catch (e) {
      console.error("accessweave error", e);
      return fail(500, "Internal server error.", "INTERNAL");
    }
  },
};
