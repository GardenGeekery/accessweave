import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const json = (p) => JSON.parse(read(p));

const resources = json('data/resources.json');
const diy = json('data/diy.json');
const tech = json('data/technology.json');
const categories = json('data/categories.json');
const all = [...resources, ...diy, ...tech];

test('every listing has provenance and a verification level', () => {
  const ids = new Set();
  for (const entry of all) {
    assert.ok(entry.id && /^[a-z0-9-]+$/.test(entry.id), `bad id ${entry.id}`);
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.name && entry.summary && entry.description, `${entry.id} incomplete`);
    assert.match(entry.source.url, /^https:\/\//, `${entry.id} source must be https`);
    assert.match(entry.source.name, /\S/, `${entry.id} source name`);
    assert.ok(['official', 'directory', 'community', 'experimental'].includes(entry.verification.level), `${entry.id} verification`);
    assert.ok(Array.isArray(entry.tags) && entry.tags.length, `${entry.id} tags`);
  }
  assert.ok(all.length >= 40, 'expected a substantial directory');
});

test('service listings use a known category and never claim live availability', () => {
  const known = new Set(categories.map((c) => c.id));
  for (const entry of resources) {
    assert.ok(known.has(entry.category), `${entry.id} category ${entry.category}`);
    assert.ok(entry.contact?.url, `${entry.id} needs a contact URL`);
    assert.ok(entry.cost, `${entry.id} needs a cost statement`);
    const text = JSON.stringify(entry).toLowerCase();
    for (const bad of ['accepting patients', 'accepting new patients', 'guaranteed', 'guarantee you']) {
      assert.ok(!text.includes(bad), `${entry.id} makes an unverified claim: ${bad}`);
    }
  }
});

test('DIY and AT listings carry safety or platform information', () => {
  for (const entry of diy) {
    assert.ok(entry.safety, `${entry.id} needs safety notes`);
    assert.ok(entry.difficulty, `${entry.id} needs a difficulty`);
  }
  for (const entry of tech) {
    assert.ok(Array.isArray(entry.platforms) && entry.platforms.length, `${entry.id} platforms`);
    assert.ok(entry.cost, `${entry.id} cost`);
  }
});

test('no placeholder or fabricated marketing text in data', () => {
  const text = JSON.stringify(all).toLowerCase();
  for (const bad of ['lorem ipsum', 'testimonial', 'trusted by millions', 'placeholder clinic']) {
    assert.ok(!text.includes(bad), `found ${bad}`);
  }
});

test('the built site exists with pages for every listing', () => {
  for (const entry of resources) assert.ok(existsSync(join(root, `public/resources/${entry.id}/index.html`)), `missing page ${entry.id}`);
  for (const entry of diy) assert.ok(existsSync(join(root, `public/diy/${entry.id}/index.html`)), `missing page ${entry.id}`);
  for (const entry of tech) assert.ok(existsSync(join(root, `public/technology/${entry.id}/index.html`)), `missing page ${entry.id}`);
  for (const page of ['public/index.html', 'public/finder/index.html', 'public/resources/index.html', 'public/sources/index.html', 'public/privacy/index.html', 'public/search-index.json', 'public/sitemap.xml']) {
    assert.ok(existsSync(join(root, page)), `missing ${page}`);
  }
});

test('built pages are accessible-first and link only to real listings', () => {
  const known = new Set(all.map((e) => e.id));
  const pages = ['public/index.html', 'public/finder/index.html', 'public/resources/index.html', ...resources.map((r) => `public/resources/${r.id}/index.html`)];
  for (const page of pages) {
    const html = read(page);
    assert.match(html, /<html lang="en">/, `${page} lang`);
    assert.match(html, /<h1[ >]/, `${page} h1`);
    assert.match(html, /class="skip-link"/, `${page} skip link`);
    assert.match(html, /<main id="main">/, `${page} main`);
    assert.ok(!/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/.test(html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '')), `${page} has inline script`);
    for (const match of html.matchAll(/href="\/(resources|diy|technology)\/([a-z0-9-]+)\/"/g)) {
      assert.ok(known.has(match[2]), `${page} links to missing listing ${match[2]}`);
    }
  }
});

test('search index covers every listing exactly once', () => {
  const index = json('public/search-index.json');
  assert.equal(index.length, all.length);
  assert.equal(new Set(index.map((e) => e.id)).size, all.length);
  for (const entry of index) {
    assert.ok(entry.url.startsWith('/'));
    assert.ok(entry.categoryName);
  }
});
