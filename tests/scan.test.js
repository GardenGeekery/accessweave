import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFacts, runChecks, parseTarget, isPrivateIp, scanUrl } from '../src/index.js';

const GOOD = `<!doctype html><html lang="en"><head><title>Example Bakery — Fresh bread daily</title>
<meta name="description" content="A neighbourhood bakery"><meta name="viewport" content="width=device-width, initial-scale=1">
</head><body><header><nav><a href="/menu">Our menu</a></nav></header><main>
<h1>Welcome to the bakery</h1><h2>Today's specials</h2><p>Fresh loaves every morning.</p>
<img src="/loaf.jpg" alt="A crusty sourdough loaf on a wooden board">
<form action="/order" method="post"><label for="name">Your name</label><input id="name" type="text">
<label for="qty">How many loaves</label><input id="qty" type="number">
<button type="submit">Place order</button></form>
<table><tr><th>Item</th><th>Price</th></tr><tr><td>Sourdough</td><td>$6</td></tr></table>
</main><footer><p>Open daily</p></footer></body></html>`;

const BAD = `<!doctype html><html><head><title>x</title><meta name="viewport" content="width=device-width, user-scalable=no"></head>
<body><h1>First</h1><h3>Skipped</h3><h1>Second H1</h1>
<img src="a.jpg"><img src="b.jpg" alt="">
<a href="/x"></a><a href="/y">click here</a>
<button type="button"></button>
<input type="email" placeholder="Email">
<iframe src="/widget"></iframe>
<div id="dup"></div><span id="dup"></span>
<p tabindex="3">Keyboard trap</p>
<table><tr><td>no headers</td></tr></table>
</body></html>`;

test('good page produces zero fail-level checks', () => {
  const checks = runChecks(extractFacts(GOOD));
  const fails = checks.filter((c) => c.status === 'fail');
  assert.deepEqual(fails.map((f) => f.id), [], `unexpected fails: ${JSON.stringify(fails)}`);
});

test('bad page is caught on the expected checks', () => {
  const byId = Object.fromEntries(runChecks(extractFacts(BAD)).map((c) => [c.id, c]));
  assert.equal(byId.lang.status, 'fail');
  assert.equal(byId.title.status, 'fail');
  assert.equal(byId.viewport.status, 'fail');
  assert.equal(byId['img-alt'].status, 'fail');
  assert.equal(byId['link-text'].status, 'fail');
  assert.equal(byId['button-name'].status, 'fail');
  assert.equal(byId['input-label'].status, 'fail');
  assert.equal(byId['iframe-title'].status, 'fail');
  assert.equal(byId['duplicate-ids'].status, 'fail');
  assert.equal(byId['one-h1'].status, 'warn'); // two H1s
  assert.equal(byId['heading-order'].status, 'warn'); // h1 -> h3 skip
  assert.equal(byId['table-headers'].status, 'warn');
  assert.equal(byId.tabindex.status, 'warn');
  assert.equal(byId.landmarks.status, 'warn'); // no <main>
});

test('parseTarget guards hold', () => {
  assert.equal(parseTarget('example.com').href, 'https://example.com/');
  for (const bad of ['ftp://x.com', 'https://u:p@x.com', 'http://localhost', 'http://127.0.0.1', 'http://169.254.169.254', 'http://[::1]']) {
    assert.throws(() => parseTarget(bad), undefined, bad);
  }
});

test('isPrivateIp table', () => {
  for (const ip of ['10.0.0.1', '172.16.5.4', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34']) assert.equal(isPrivateIp(ip), false, ip);
});

test('scanUrl runs end-to-end against a mocked fetch', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('cloudflare-dns.com')) {
      return Response.json({ Answer: u.includes('type=AAAA') ? [] : [{ type: 1, data: '93.184.216.34' }] });
    }
    return new Response(GOOD, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  try {
    const result = await scanUrl('example.com');
    assert.equal(result.ok, true);
    assert.equal(result.summary.errors, 0);
    assert.equal(result.facts.images, 1);
    assert.ok(result.checks.length >= 14);
  } finally { globalThis.fetch = realFetch; }
});

test('scanUrl refuses private DNS answers', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('cloudflare-dns.com')) return Response.json({ Answer: [{ type: 1, data: '10.1.2.3' }] });
    return new Response(GOOD, { status: 200 });
  };
  try {
    await assert.rejects(() => scanUrl('https://sneaky.example.com'), /public website/);
  } finally { globalThis.fetch = realFetch; }
});
