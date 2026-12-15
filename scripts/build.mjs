#!/usr/bin/env node
// AccessWeave static-site build.
//
// The site is a resource finder: verified listings + a rules-based matcher,
// all rendered ahead of time into public/ so it is fast, cheap and works
// without a database. The Worker only handles listing-correction reports.
//
//   node scripts/build.mjs

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'public');
const BASE = 'https://accessweave.org';
// Freshness is judged against the build date, so badges age honestly
// between builds instead of claiming a fixed "checked" recency forever.
const TODAY = new Date().toISOString().slice(0, 10);
const BUILT = new Set();

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function write(rel, body) {
  const file = join(OUT, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
  BUILT.add(rel.replace(/\\/g, '/'));
}

const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

const resources = readJson('data/resources.json');
const diy = readJson('data/diy.json');
const tech = readJson('data/technology.json');
const categories = readJson('data/categories.json');
const states = readJson('data/states.json');

const categoryById = new Map(categories.map((c) => [c.id, c]));
const allEntries = [
  ...resources.map((r) => ({ ...r, kind: 'service', url: `/resources/${r.id}/` })),
  ...diy.map((r) => ({ ...r, kind: 'diy', category: 'diy', url: `/diy/${r.id}/` })),
  ...tech.map((r) => ({ ...r, kind: 'at', category: 'at', url: `/technology/${r.id}/` })),
];

// Every listing must carry its provenance. Fail the build rather than ship a
// page that looks authoritative with no source behind it.
for (const entry of allEntries) {
  if (!entry.id || !entry.name || !entry.summary) throw new Error(`listing missing id/name/summary: ${JSON.stringify(entry).slice(0, 120)}`);
  if (!entry.source?.name || !entry.source?.url) throw new Error(`listing ${entry.id} has no source`);
  if (!entry.verification?.level) throw new Error(`listing ${entry.id} has no verification level`);
  if (entry.kind === 'service' && !categoryById.has(entry.category)) throw new Error(`listing ${entry.id} has unknown category ${entry.category}`);
}

const VERIFY_LABEL = {
  official: 'Official source',
  directory: 'Official directory',
  community: 'Community submission',
  experimental: 'Experimental project',
};

// ------------------------------------------------------------------ template

const mark = `<svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M3 17c4-9 7-9 11 0s7 9 11 0" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="14" cy="9" r="2" fill="currentColor"/></svg>`;

function layout({ title, description, canonical, body, current = '', noindex = false }) {
  const nav = [
    ['/resources/', 'Find help', 'resources'],
    ['/diy/', 'DIY & tech', 'diy'],
    ['/sources/', 'Data & sources', 'sources'],
    ['/about/', 'About', 'about'],
  ].map(([href, label, id]) => `<a href="${href}"${current === id ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${esc(canonical)}">`}
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(canonical)}">
<meta name="theme-color" content="#fbfaf7">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<header class="site-header">
  <div class="wrap header-inner">
    <a class="brand" href="/">${mark}<span>AccessWeave</span></a>
    <nav class="main-nav" aria-label="Main">${nav}</nav>
  </div>
</header>
<main id="main">
${body}
</main>
<footer class="site-footer">
  <div class="wrap footer-grid">
    <div>
      <a class="brand" href="/">${mark}<span>AccessWeave</span></a>
      <p>Find practical assistance, services, equipment and technology. Free to browse, no account needed.</p>
    </div>
    <nav aria-label="Explore">
      <h2>Explore</h2>
      <a href="/resources/">All resources</a>
      <a href="/finder/">Resource finder</a>
      <a href="/diy/">DIY projects</a>
      <a href="/technology/">Assistive technology</a>
    </nav>
    <nav aria-label="Trust">
      <h2>Trust</h2>
      <a href="/sources/">Data &amp; verification</a>
      <a href="/about/">About this project</a>
      <a href="/privacy/">Privacy</a>
      <a href="https://webmendr.com/">Learn at WebMendr</a>
    </nav>
  </div>
  <div class="wrap footer-note">
    <p>AccessWeave is not a medical provider and does not guarantee eligibility, cost or availability. Confirm details with each program before relying on them. If this is an emergency, call 911 (US) or 988 for crisis support.</p>
  </div>
</footer>
<script src="/app.js" defer></script>
</body>
</html>`;
}

/** Freshness band for a listing's verification date: current (<=180d),
 * aging (<=365d), stale (>365d), or never rechecked. A working URL alone
 * never makes a listing "current" — see scripts/recheck.mjs. */
function freshnessOf(verification) {
  const checkedAt = verification?.checkedAt || null;
  if (!checkedAt) return 'not-rechecked';
  const days = Math.floor((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${checkedAt}T00:00:00Z`)) / 864e5);
  if (!Number.isFinite(days) || days <= 180) return 'current';
  if (days <= 365) return 'aging';
  return 'stale';
}

function badge(verification) {
  const level = verification?.level || 'community';
  const fresh = freshnessOf(verification);
  let checked = verification?.checkedAt ? ` &middot; checked ${esc(verification.checkedAt)}` : ' &middot; not rechecked';
  if (fresh === 'aging') checked += ' — recheck due soon';
  if (fresh === 'stale') checked += ' — needs recheck';
  const uc = verification?.urlCheck;
  const urlNote = uc?.at ? ` &middot; website ${esc(uc.status === 'reachable' ? 'reachable' : uc.status)} (auto-check ${esc(uc.at)})` : '';
  return `<span class="verify verify-${esc(level)}${fresh === 'stale' ? ' verify-stale' : ''}">${esc(VERIFY_LABEL[level] || level)}${checked}${urlNote}</span>`;
}

function card(entry) {
  const cat = categoryById.get(entry.category);
  const label = cat?.name || (entry.kind === 'diy' ? 'DIY & open source' : entry.kind === 'at' ? 'Assistive technology' : 'Resource');
  return `<article class="card">
  <p class="kicker">${esc(label)}</p>
  <h3><a href="${entry.url}">${esc(entry.name)}</a></h3>
  <p>${esc(entry.summary)}</p>
  <p class="card-meta">${badge(entry.verification)}${entry.cost ? `<span class="cost">${esc(entry.cost)}</span>` : ''}</p>
</article>`;
}

function grid(entries, empty = 'Nothing listed here yet.') {
  if (!entries.length) return `<p class="empty">${esc(empty)}</p>`;
  return `<div class="card-grid">${entries.map(card).join('\n')}</div>`;
}

function stateOptions(selected = '') {
  return `<option value="">Anywhere in the US</option>${states.map((s) => `<option value="${esc(s.code)}"${selected === s.code ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}`;
}

// --------------------------------------------------------------------- pages

function buildHome() {
  const featured = [
    ...resources.filter((r) => ['hrsa-health-centers', 'dental-lifeline', '211', 'at3-center', 'needymeds'].includes(r.id)),
    ...diy.filter((r) => r.id === 'makers-making-change'),
  ].slice(0, 6);
  const body = `
<section class="hero">
  <div class="wrap narrow">
    <p class="kicker">Free resource discovery</p>
    <h1>Find help that actually exists.</h1>
    <p class="lede">Describe what you need in ordinary words. AccessWeave points you to healthcare, dental care, prescription help, benefits, housing, transportation, equipment and open-source assistive technology &mdash; with the source and verification status on every listing.</p>
    <form class="finder-form" action="/finder/" method="get">
      <label for="home-need">What do you need help with?</label>
      <textarea id="home-need" name="q" rows="3" placeholder="I need dental work but I have very little money."></textarea>
      <div class="finder-row">
        <div class="field"><label for="home-state">Your state (optional — nationwide programs always shown)</label><select id="home-state" name="state">${stateOptions()}</select></div>
        <button class="button" type="submit">Find resources</button>
      </div>
    </form>
    <p class="small">No account. No diagnosis required. Your search runs in your browser and is not saved.</p>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="section-head"><h2>Browse by need</h2><p>Every category links to real programs or projects, not ads.</p></div>
    <div class="topic-grid">
      ${categories.map((c) => `<a class="topic" href="/resources/?category=${esc(c.id)}"><h3>${esc(c.name)}</h3><p>${esc(c.short)}</p></a>`).join('\n')}
    </div>
  </div>
</section>

<section class="section alt">
  <div class="wrap">
    <div class="section-head"><h2>A few places to start</h2><p>These are national programs or directories that serve people in every state.</p></div>
    ${grid(featured)}
    <p class="more"><a href="/resources/">See all ${resources.length} service listings &rarr;</a></p>
  </div>
</section>

<section class="section">
  <div class="wrap two-col">
    <div>
      <h2>How to use this site</h2>
      <ol class="steps-list">
        <li><strong>Describe the problem</strong> in your own words, or browse a category.</li>
        <li><strong>Check the source</strong> on each listing. We show where the information came from and when it was last checked.</li>
        <li><strong>Call or visit the official page</strong> before traveling. Hours, waitlists and eligibility change.</li>
        <li><strong>Tell us what is wrong</strong> if a listing is outdated. The correction form is on every listing.</li>
      </ol>
    </div>
    <div class="callout">
      <h3>What this site will not do</h3>
      <ul>
        <li>It will not decide whether you qualify for a program.</li>
        <li>It will not ask for your diagnosis or medical records.</li>
        <li>It will not sell your information or rank providers by who paid.</li>
        <li>It will not claim a clinic is accepting patients unless that has been confirmed.</li>
      </ul>
    </div>
  </div>
</section>

<section class="section alt">
  <div class="wrap narrow prose">
    <h2>Need to understand something first?</h2>
    <p>AccessWeave is for finding help. If you want to understand a condition, a piece of equipment, or how to ask for an accommodation, our sibling site <a href="https://webmendr.com/">WebMendr</a> has free, plain-language guides. It is education, not a directory; this is a directory, not medical advice.</p>
  </div>
</section>`;
  write('index.html', layout({
    title: 'AccessWeave — find assistance, services, equipment and assistive technology',
    description: 'Free resource finder for healthcare, dental care, prescriptions, benefits, housing, transportation, equipment and open-source assistive technology. No account needed.',
    canonical: `${BASE}/`,
    body,
    current: 'home',
  }));
}

function buildFinder() {
  const body = `<section class="section"><div class="wrap narrow">
    <p class="kicker">Resource finder</p>
    <h1>What do you need?</h1>
    <p class="lede">Plain language is fine. You do not need to know the name of a program or a diagnosis. The finder matches your words against the tags and descriptions of every listing, then groups what it finds.</p>
    <form class="finder-form" id="finder-form">
      <label for="need">Describe what would help</label>
      <textarea id="need" name="q" rows="4" placeholder="I need something to help me open jars because I have trouble gripping things."></textarea>
      <div class="finder-row">
        <div class="field"><label for="state">Your state (optional — nationwide programs always shown)</label><select id="state" name="state">${stateOptions()}</select></div>
        <div class="field"><label for="budget">Budget</label><select id="budget" name="budget"><option value="">Any</option><option value="free">Free</option><option value="low">Low cost</option><option value="insurance">Insurance / benefits</option></select></div>
        <div class="field"><label for="urgency">Urgency</label><select id="urgency" name="urgency"><option value="">Not sure</option><option value="urgent">Urgent</option></select></div>
        <button class="button" type="submit">Find matches</button>
        <button class="button secondary" type="button" id="finder-saved-toggle" aria-pressed="false">Saved only</button>
      </div>
      <p class="small">Runs entirely in your browser. Nothing you type is sent to a server or stored. For a crisis, call 988 (US) or 911.</p>
    </form>
    <p id="finder-status" class="finder-status" role="status" aria-live="polite"></p>
    <div id="finder-results" class="finder-results"></div>
    <div id="finder-details" hidden></div>
  </div></section>`;
  write('finder/index.html', layout({
    title: 'Resource finder — AccessWeave',
    description: 'Describe what you need in plain language and find matching assistance, services, equipment and assistive technology.',
    canonical: `${BASE}/finder/`,
    body,
    current: 'resources',
  }));
}

function buildDirectory() {
  const body = `<section class="section"><div class="wrap">
    <p class="kicker">Directory</p>
    <h1>All service listings</h1>
    <p class="lede">${resources.length} national programs and directories, each with a source and a verification note. Use the filters to narrow by need or state.</p>
    <form class="filter-form" id="directory-form" role="search">
      <div class="field"><label for="dir-q">Search</label><input id="dir-q" name="q" type="search" placeholder="dental, housing, wheelchair…"></div>
      <div class="field"><label for="dir-category">Need</label><select id="dir-category" name="category"><option value="">All categories</option>${categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="dir-state">Your state (nationwide always shown)</label><select id="dir-state" name="state">${stateOptions()}</select></div>
      <div class="field"><label for="dir-cost">Cost</label><select id="dir-cost" name="cost"><option value="">Any</option><option value="free">Free</option><option value="sliding">Sliding scale</option><option value="varies">Varies</option></select></div>
      <button class="button" type="submit">Apply filters</button>
      <button class="button secondary" type="button" id="dir-saved-toggle" aria-pressed="false">Saved only</button>
    </form>
    <p id="directory-status" class="finder-status" role="status" aria-live="polite"></p>
    <div id="directory-results">${grid(resources)}</div>
    <section class="detail-block" style="margin-top:32px">
      <h2>Suggest a resource</h2>
      <p>Know a free or low-cost program, service or tool we are missing? Suggest it below. Suggestions are reviewed by a person before anything is published &mdash; we check the source, who it helps, what it costs, and where it operates. Please do not include personal or medical details.</p>
      <form class="suggest-form">
        <div class="field"><label>Resource name <input name="name" required minlength="3" maxlength="120"></label></div>
        <div class="field"><label>Official website (https://…) <input name="url" type="url" required placeholder="https://example.org/program"></label></div>
        <div class="field"><label>Category (optional) <input name="category" maxlength="60" placeholder="e.g. dental care, food, housing"></label></div>
        <div class="field"><label>What does it offer, who does it help, and what does it cost? <textarea name="description" rows="3" required minlength="20"></textarea></label></div>
        <div class="field"><label>Your email (optional, only if we need to ask a question) <input name="email" type="email"></label></div>
        <p class="form-status" role="status" aria-live="polite"></p>
        <button class="button" type="submit">Send suggestion for review</button>
      </form>
    </section>
  </div></section>`;
  write('resources/index.html', layout({
    title: `All service listings (${resources.length}) — AccessWeave`,
    description: 'Browse assistance programs and official directories for healthcare, dental, prescriptions, benefits, housing, transportation, employment, equipment and legal rights.',
    canonical: `${BASE}/resources/`,
    body,
    current: 'resources',
  }));
}

function detailPage(entry, kind) {
  const cat = kind === 'service' ? categoryById.get(entry.category) : null;
  const label = cat?.name || (kind === 'diy' ? 'DIY & open source' : 'Assistive technology');
  const facts = [];
  if (entry.cost) facts.push(['Cost', entry.cost]);
  if (entry.eligibility) facts.push(['Who may qualify', entry.eligibility]);
  if (entry.geography) facts.push(['Where it serves', entry.geography]);
  if (entry.platforms) facts.push(['Platforms', entry.platforms.join(', ')]);
  if (entry.difficulty) facts.push(['Difficulty', entry.difficulty]);
  if (entry.estimatedCost) facts.push(['Estimated materials cost', entry.estimatedCost]);
  if (entry.tools?.length) facts.push(['Tools needed', entry.tools.join(', ')]);
  if (entry.materials?.length) facts.push(['Materials', entry.materials.join(', ')]);
  if (entry.access) facts.push(['How to use it', entry.access]);

  const services = entry.services?.length
    ? `<section class="detail-block"><h2>What it offers</h2><ul>${entry.services.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>` : '';
  const features = entry.features?.length
    ? `<section class="detail-block"><h2>Notable features</h2><ul>${entry.features.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>` : '';
  const who = entry.whoItHelps ? `<section class="detail-block"><h2>Who it can help</h2><p>${esc(entry.whoItHelps)}</p></section>` : '';
  const safety = entry.safety ? `<section class="detail-block safety"><h2>Safety and limits</h2><p>${esc(entry.safety)}</p></section>` : '';
  const files = entry.files ? `<section class="detail-block"><h2>Files and instructions</h2><p>${esc(entry.files)}</p></section>` : '';
  const related = (entry.relatedGuides || []).length
    ? `<section class="detail-block"><h2>Learn more</h2><ul>${entry.relatedGuides.map((g) => `<li><a href="https://webmendr.com/guides/${esc(g)}/">${esc(g.replace(/-/g, ' '))}</a> (WebMendr guide)</li>`).join('')}</ul></section>` : '';

  const body = `<section class="section"><div class="wrap detail-wrap">
    <nav class="breadcrumbs" aria-label="Breadcrumb"><a href="/">Home</a> <span aria-hidden="true">/</span> ${kind === 'service' ? `<a href="/resources/">Directory</a>` : kind === 'diy' ? `<a href="/diy/">DIY &amp; tech</a>` : `<a href="/technology/">Assistive technology</a>`}</nav>
    <header class="detail-head">
      <p class="kicker">${esc(label)}</p>
      <h1>${esc(entry.name)}</h1>
      <p class="lede">${esc(entry.summary)}</p>
      <p>${badge(entry.verification)}</p>
    </header>
    <div class="notice" role="note"><strong>Confirm before you rely on it.</strong> AccessWeave summarizes official information. It cannot confirm current hours, waitlists, prices or whether a program is accepting new people. Call or check the official page.</div>
    <div class="prose"><p>${esc(entry.description)}</p></div>
    ${facts.length ? `<section class="detail-block"><h2>Key facts</h2><dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></section>` : ''}
    ${services}${features}${who}${safety}${files}
    <section class="detail-block contact-block">
      <h2>Get started</h2>
      <p><a class="button" href="${esc(entry.contact?.url || entry.source.url)}" rel="noopener">Open the official page</a></p>
      ${entry.contact?.phone ? `<p>Phone: <a href="tel:${esc(entry.contact.phone.replace(/[^0-9+]/g, ''))}">${esc(entry.contact.phone)}</a></p>` : ''}
      <p class="small">Source: <a href="${esc(entry.source.url)}" rel="noopener">${esc(entry.source.name)}</a>${entry.source.note ? ` &mdash; ${esc(entry.source.note)}` : ''}</p>
    </section>
    ${related}
    <section class="detail-block report-block">
      <h2>Is something here wrong or outdated?</h2>
      <p>Tell us what changed. Please do not include medical details, diagnoses or records.</p>
      <form class="report-form" data-resource-id="${esc(entry.id)}" data-resource-name="${esc(entry.name)}">
        <div class="field"><label for="problem-${esc(entry.id)}">What is wrong?</label>
          <select id="problem-${esc(entry.id)}" name="problem" required>
            <option value="">Choose one</option>
            <option value="outdated">Information is outdated</option>
            <option value="wrong-url">Link no longer works</option>
            <option value="wrong-details">Cost, eligibility or service is wrong</option>
            <option value="closed">Program appears closed</option>
            <option value="accessibility">This page is hard to use</option>
            <option value="other">Something else</option>
          </select>
        </div>
        <div class="field"><label for="details-${esc(entry.id)}">What should change?</label><textarea id="details-${esc(entry.id)}" name="details" rows="3" maxlength="2000" required></textarea></div>
        <div class="field"><label for="email-${esc(entry.id)}">Email (optional, so we can follow up)</label><input id="email-${esc(entry.id)}" name="email" type="email" maxlength="254" autocomplete="email"></div>
        <button class="button" type="submit">Send correction</button>
        <p class="form-status" role="status" aria-live="polite"></p>
      </form>
    </section>
  </div></section>`;
  write(`${kind === 'service' ? 'resources' : kind === 'diy' ? 'diy' : 'technology'}/${entry.id}/index.html`, layout({
    title: `${entry.name} — AccessWeave`,
    description: entry.summary,
    canonical: `${BASE}${entry.url}`,
    body,
  }));
}

function buildDiyIndex() {
  const body = `<section class="section"><div class="wrap">
    <p class="kicker">DIY &amp; open source</p>
    <h1>Build, adapt, or make it yourself</h1>
    <p class="lede">Open-source assistive technology and maker projects. Many are free designs; some need a 3D printer, a sewing machine, or basic tools. Check the project's own license and safety notes before building.</p>
    <div class="notice" role="note"><strong>Not medical devices unless stated.</strong> A homemade or 3D-printed device is not a substitute for professional assessment or clinically fitted equipment. For anything that bears weight or touches your body, talk to an appropriate clinician first.</div>
    ${grid(diy)}
  </div></section>`;
  write('diy/index.html', layout({
    title: 'DIY and open-source assistive technology — AccessWeave',
    description: 'Affordable, open-source and 3D-printable assistive technology projects for grip, mobility, communication, gaming and home access.',
    canonical: `${BASE}/diy/`,
    body,
    current: 'diy',
  }));
}

function buildTechIndex() {
  const body = `<section class="section"><div class="wrap">
    <p class="kicker">Assistive technology</p>
    <h1>Free and low-cost technology</h1>
    <p class="lede">Software and tools that are free, open source, or built into devices you may already own. Try free options before buying anything.</p>
    ${grid(tech)}
  </div></section>`;
  write('technology/index.html', layout({
    title: 'Free and low-cost assistive technology — AccessWeave',
    description: 'Screen readers, AAC apps, text-to-speech, speech recognition, symbol libraries and adaptive gaming resources, prioritizing free and open-source tools.',
    canonical: `${BASE}/technology/`,
    body,
    current: 'diy',
  }));
}

function buildSources() {
  const domains = [...new Set(allEntries.flatMap((e) => {
    try { return [new URL(e.source.url).hostname.replace(/^www\./, '')]; } catch { return []; }
  }))].sort();
  const body = `<section class="section"><div class="wrap narrow prose">
    <h1>Data, sources and verification</h1>
    <p>Trust is the whole product. Every listing carries where it came from and how confident we are.</p>
    <h2>What the badges mean</h2>
    <ul class="badge-list">
      <li>${badge({ level: 'official', checkedAt: TODAY })} <strong>Official source</strong> &mdash; the listing is based on the program's own government or nonprofit page, and the URL was checked on the date shown. Details may still change.</li>
      <li>${badge({ level: 'directory', checkedAt: TODAY })} <strong>Official directory</strong> &mdash; the program is listed in an official directory, but we have not independently confirmed every service.</li>
      <li>${badge({ level: 'community', checkedAt: null })} <strong>Community submission</strong> &mdash; supplied by a visitor or community member and not independently verified. Treat as a lead, not a fact.</li>
      <li>${badge({ level: 'experimental', checkedAt: TODAY })} <strong>Experimental project</strong> &mdash; a DIY or open-source design that is not clinically validated equipment.</li>
    </ul>
    <h2>How fresh each badge is</h2>
    <p>Badges age honestly. A listing checked within the last 180 days shows no extra marker; after that it is labelled <strong>&ldquo;recheck due soon&rdquo;</strong> (up to a year), then <strong>&ldquo;needs recheck&rdquo;</strong>. Listings never rechecked say so. Right now ${allEntries.filter((e) => ['stale', 'not-rechecked'].includes(freshnessOf(e.verification))).length} of ${allEntries.length} listings are due for recheck &mdash; we prioritize those, plus anything visitors report as wrong.</p>
    <p>We also run automated website checks (see <code>scripts/recheck.mjs</code> in the repository): they only tell us whether a source page still responds and where it redirects. A reachable website is <strong>not</strong> verification that services, hours, eligibility or costs are still accurate &mdash; that still needs a human checking the source. Badges distinguish the two.</p>
    <h2>What we do not claim</h2>
    <p>We do not claim that a provider is accepting patients, that funding is available, or that you will qualify for anything. Those facts change daily and can only be confirmed by the program.</p>
    <h2>Primary source domains used</h2>
    <p class="small">${domains.map(esc).join(' &middot; ')}</p>
    <h2>Corrections</h2>
    <p>Every listing has a correction form. You can also email <a href="mailto:hello@accessweave.org">hello@accessweave.org</a>. We review reports and mark listings as unverified rather than leaving wrong details up.</p>
    <h2>What we do not collect</h2>
    <p>No diagnoses, medical records, or search history. Location is optional and your finder search runs in your browser. See <a href="/privacy/">Privacy</a>.</p>
  </div></section>`;
  write('sources/index.html', layout({
    title: 'Data and verification — AccessWeave',
    description: 'Where AccessWeave listings come from, what verification badges mean, and how to report incorrect information.',
    canonical: `${BASE}/sources/`,
    body,
    current: 'sources',
  }));
}

function buildAbout() {
  const body = `<section class="section"><div class="wrap narrow prose">
    <h1>About AccessWeave</h1>
    <p>AccessWeave is a free resource-discovery platform. It helps people find healthcare, dental care, prescription assistance, benefits, housing, food and utility help, transportation, employment support, equipment funding, legal rights help, and open-source assistive technology.</p>
    <p>It is for people with disabilities, older adults, low-income households, caregivers, and anyone who needs practical assistance but does not know where to start.</p>
    <h2>What is different here</h2>
    <ul>
      <li><strong>No account required.</strong> Browsing and searching never require a login.</li>
      <li><strong>No diagnosis required.</strong> You can search for "help paying for dental work" without telling us anything about your health.</li>
      <li><strong>Sources shown.</strong> Every listing names its source and whether it was checked.</li>
      <li><strong>No paid ranking.</strong> Listings are ordered by category and relevance, never by who paid.</li>
      <li><strong>Low bandwidth.</strong> Static pages, no trackers, no autoplay, no heavy framework.</li>
    </ul>
    <h2>Not medical, legal or financial advice</h2>
    <p>We provide general information and links. Eligibility, costs, availability and legal outcomes depend on your situation and must be confirmed with the program or a qualified professional. In an emergency, call 911 (US). For a mental-health crisis, call or text 988 (US).</p>
    <h2>Accessibility</h2>
    <p>This site is built to be usable with a keyboard and a screen reader: semantic headings, visible focus, large touch targets, high contrast, no animation, and text that respects browser zoom. If something is hard to use, use the correction form or email <a href="mailto:hello@accessweave.org">hello@accessweave.org</a>.</p>
    <h2>Part of a wider project</h2>
    <p><a href="https://webmendr.com/">WebMendr</a> explains disability, accessibility and independent living in plain language. <a href="https://siteserf.com/">SiteSerf</a> checks and monitors websites for accessibility, SEO, performance and security problems. AccessWeave helps you find the actual resource.</p>
    <h2>Open and independent</h2>
    <p>The site runs on Cloudflare Workers with static pages and a small D1 database used only for correction reports. It is not funded by referral fees from the providers listed.</p>
  </div></section>`;
  write('about/index.html', layout({
    title: 'About AccessWeave',
    description: 'A free resource-discovery platform for assistance, services, equipment and assistive technology, built around verified sources and privacy.',
    canonical: `${BASE}/about/`,
    body,
    current: 'about',
  }));
}

function buildPrivacy() {
  const body = `<section class="section"><div class="wrap narrow prose">
    <h1>Privacy</h1>
    <p class="small">Last updated ${TODAY}</p>
    <h2>The short version</h2>
    <p>No account is needed. We do not ask for your diagnosis. Finder searches happen in your browser and are not sent to us. We do not run advertising trackers or sell personal information.</p>
    <h2>What the server sees</h2>
    <p>Like any website, the server receives technical request data (IP address, browser type, page requested) to deliver pages and protect against abuse. We use the IP address only for short-lived rate limiting on the correction form, and we do not use it to build a profile.</p>
    <h2>Correction reports</h2>
    <p>If you send a correction, we store the listing ID, the problem type, your description, the optional email you provide, and a timestamp. We use it to fix listings. Please do not include medical information. Reports are kept while we resolve them and may be retained for a short period afterward.</p>
    <h2>Location</h2>
    <p>Location is optional. It is used in your browser to filter listings and is not stored. We do not request GPS access.</p>
    <h2>Cookies and analytics</h2>
    <p>We do not use advertising cookies or third-party analytics. Your browser may store your text-size preference locally; that stays on your device.</p>
    <h2>Third-party links</h2>
    <p>Listings link to other organizations. Their privacy practices are their own. We do not send your search to them.</p>
    <h2>Contact</h2>
    <p>Questions or a data request: <a href="mailto:hello@accessweave.org">hello@accessweave.org</a>.</p>
  </div></section>`;
  write('privacy/index.html', layout({
    title: 'Privacy — AccessWeave',
    description: 'What AccessWeave does and does not collect: no account, no diagnosis, no search history, no ad trackers.',
    canonical: `${BASE}/privacy/`,
    body,
  }));
}

function build404() {
  write('404.html', layout({
    title: 'Page not found — AccessWeave',
    description: 'That page does not exist.',
    canonical: `${BASE}/404.html`,
    noindex: true,
    body: `<section class="section"><div class="wrap narrow"><h1>That page is not here</h1><p class="lede">The link may be old or the listing may have moved.</p><p><a class="button" href="/resources/">Browse all resources</a> <a class="button ghost" href="/finder/">Use the finder</a></p></div></section>`,
  }));
}

function buildSearchIndex() {
  const index = allEntries.map((e) => ({
    id: e.id,
    kind: e.kind,
    name: e.name,
    summary: e.summary,
    category: e.category,
    categoryName: categoryById.get(e.category)?.name || (e.kind === 'diy' ? 'DIY & open source' : e.kind === 'at' ? 'Assistive technology' : e.category),
    tags: e.tags || [],
    url: e.url,
    cost: e.cost || e.estimatedCost || '',
    costLevel: e.costLevel || '',
    states: e.states || [],
    whoItHelps: e.whoItHelps || '',
    services: e.services || [],
    difficulty: e.difficulty || '',
    platforms: e.platforms || [],
    verification: e.verification?.level || 'community',
    checkedAt: e.verification?.checkedAt || null,
    freshness: freshnessOf(e.verification),
    urlCheckAt: e.verification?.urlCheck?.at || null,
    urlStatus: e.verification?.urlCheck?.status || null,
    geography: e.geography || '',
    text: [e.summary, e.description, e.whoItHelps, ...(e.services || []), ...(e.tags || [])].join(' ').toLowerCase(),
  }));
  write('search-index.json', JSON.stringify(index));
}

function buildSitemap() {
  const urls = ['/', '/finder/', '/resources/', '/diy/', '/technology/', '/sources/', '/about/', '/privacy/',
    ...resources.map((r) => `/resources/${r.id}/`),
    ...diy.map((r) => `/diy/${r.id}/`),
    ...tech.map((r) => `/technology/${r.id}/`)];
  write('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${BASE}${u}</loc></url>`).join('\n')}\n</urlset>\n`);
  write('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${BASE}/sitemap.xml\n`);
}

// Generated trees are rebuilt wholesale; static assets stay.
for (const dir of ['resources', 'diy', 'technology', 'finder', 'sources', 'about', 'privacy']) {
  rmSync(join(OUT, dir), { recursive: true, force: true });
}

buildHome();
buildFinder();
buildDirectory();
for (const r of resources) detailPage({ ...r, url: `/resources/${r.id}/` }, 'service');
for (const r of diy) detailPage({ ...r, url: `/diy/${r.id}/` }, 'diy');
for (const r of tech) detailPage({ ...r, url: `/technology/${r.id}/` }, 'at');
buildDiyIndex();
buildTechIndex();
buildSources();
buildAbout();
buildPrivacy();
build404();
buildSearchIndex();
buildSitemap();

console.log(`AccessWeave built: ${BUILT.size} files, ${resources.length} services, ${diy.length} DIY projects, ${tech.length} AT tools.`);
