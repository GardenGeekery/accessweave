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
  const inputs = [...h.matchAll(/<(input|textarea|select)\b[^>]*>/gi)].map((m) => {
    const tag = m[0];
    const type = (attr(tag, "type") || (m[1].toLowerCase() === "input" ? "text" : m[1].toLowerCase())).toLowerCase();
    return {
      tag: m[1].toLowerCase(), type,
      id: attr(tag, "id"),
      labelled: Boolean(attr(tag, "aria-label") || attr(tag, "aria-labelledby") || attr(tag, "title") || (attr(tag, "id") && labelFors.has(attr(tag, "id")))),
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

async function handleScan(request) {
  const { searchParams } = new URL(request.url);
  try {
    const result = await scanUrl(searchParams.get("url"));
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
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/scan" && request.method === "GET") return await handleScan(request);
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
