/* AccessWeave frontend: scan form + results rendering (all dynamic text via textContent). */
(function () {
  var form = document.getElementById('scanForm');
  var input = document.getElementById('scanUrl');
  var btn = document.getElementById('scanBtn');
  var status = document.getElementById('scanStatus');
  var results = document.getElementById('results');
  var sampleBtn = document.getElementById('sampleBtn');
  document.getElementById('year').textContent = new Date().getFullYear();
  if (sampleBtn) sampleBtn.addEventListener('click', function () { input.value = 'example.com'; input.focus(); });

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function renderError(message) {
    results.hidden = false;
    results.textContent = '';
    var card = el('div', 'result-card error');
    card.append(el('h2', null, 'Scan failed'));
    card.append(el('p', null, message));
    results.append(card);
  }
  var lastScannedUrl = '';
  function render(data) {
    results.hidden = false;
    results.textContent = '';
    var card = el('div', 'result-card');
    var head = el('div', 'result-head');
    var s = data.summary;
    var verdict = s.errors === 0 && s.warnings === 0 ? 'Clean structural scan' : (s.errors ? s.errors + ' problem' + (s.errors > 1 ? 's' : '') + ' found' : 'No blockers — ' + s.warnings + ' warning' + (s.warnings > 1 ? 's' : ''));
    head.append(el('h2', null, verdict));
    head.append(el('p', 'result-meta', 'HTTP ' + data.status + ' · ' + data.timingMs + ' ms · ' + s.passed + '/' + s.total + ' checks passed · ' + data.checkedUrl));
    card.append(head);
    var list = el('ul', 'check-list');
    data.checks.forEach(function (c) {
      var li = el('li', 'check ' + c.status);
      var badge = el('span', 'badge', c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FIX');
      badge.setAttribute('aria-label', c.status === 'pass' ? 'passed' : c.status === 'warn' ? 'warning' : 'needs fix');
      var body = el('span', 'check-body');
      body.append(el('strong', null, c.label + ' '));
      var d = el('span', 'detail', c.detail);
      body.append(d);
      if (c.fix) body.append(el('span', 'fix', 'Fix: ' + c.fix));
      if (c.wcag) body.append(el('span', 'wcag', 'WCAG: ' + c.wcag));
      li.append(badge, body);
      list.append(li);
    });
    card.append(list);
    card.append(el('p', 'note', data.note));
    var cta = el('p', 'note');
    cta.textContent = 'Found issues worth fixing properly? That’s exactly the kind of upkeep we track over time — re-scan after each fix to watch the list shrink.';
    card.append(cta);
    var saveRow = el('div', 'save-row');
    var saveBtn = el('button', 'save-btn', 'Save shareable report');
    saveBtn.type = 'button';
    var saveNote = el('span', 'note', 'Saved reports expire after 90 days.');
    saveBtn.addEventListener('click', async function () {
      saveBtn.disabled = true;
      try {
        var r = await fetch('/api/scan?save=1&url=' + encodeURIComponent(lastScannedUrl));
        var d = await r.json().catch(function () { return {}; });
        if (!r.ok || !d.reportUrl) throw new Error(d.error || 'Could not save the report.');
        saveNote.textContent = 'Report saved: ' + d.reportUrl;
        var link = el('a', null, 'Open report');
        link.href = d.reportUrl;
        saveRow.append(link);
      } catch (err) {
        saveNote.textContent = err.message;
      } finally {
        saveBtn.disabled = false;
      }
    });
    saveRow.append(saveBtn, saveNote);
    card.append(saveRow);
    results.append(card);
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  if (!form) return;
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var url = input.value.trim();
    if (!url) return;
    btn.disabled = true;
    var old = btn.textContent;
    btn.textContent = 'Scanning…';
    status.textContent = 'Fetching and scanning ' + url + ' …';
    try {
      var r = await fetch('/api/scan?url=' + encodeURIComponent(url));
      var data = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(data.error || 'The scan failed. Try again.');
      status.textContent = '';
      lastScannedUrl = url;
      render(data);
    } catch (err) {
      status.textContent = '';
      renderError(err.message === 'Failed to fetch' ? 'The scanner is not reachable right now. Please try again in a moment.' : err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
})();
