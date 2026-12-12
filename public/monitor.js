/* AccessWeave S24: monitoring signup + token-based management. */
(function () {
  var form = document.getElementById('monitorForm');
  var status = document.getElementById('monitorStatus');
  if (form) {
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var btn = document.getElementById('monitorBtn');
      btn.disabled = true;
      var old = btn.textContent;
      btn.textContent = 'Joining…';
      try {
        var r = await fetch('/api/monitors', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: document.getElementById('monitorUrl').value.trim(),
            email: document.getElementById('monitorEmail').value.trim(),
          }),
        });
        var data = await r.json().catch(function () { return {}; });
        if (!r.ok) throw new Error(data.error || 'Could not join the list.');
        status.textContent = data.status === 'confirmation_sent'
          ? 'Check your inbox — we sent a confirmation link to activate monitoring.'
          : 'You’re on the monitoring list. Email alerts activate when delivery is switched on — we’ll confirm your address then.';
        form.reset();
      } catch (err) {
        status.textContent = err.message === 'Failed to fetch' ? 'Could not reach AccessWeave. Try again in a moment.' : err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    });
  }

  var loadBtn = document.getElementById('manageLoadBtn');
  var tokenInput = document.getElementById('manageToken');
  var listBox = document.getElementById('manageList');
  function token() { return (tokenInput.value || '').trim(); }
  async function act(id, action) {
    var opts = { headers: { authorization: 'Bearer ' + token() } };
    if (action === 'delete') opts.method = 'DELETE';
    else { opts.method = 'POST'; opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify({ action: action }); }
    var r = await fetch('/api/monitors/' + encodeURIComponent(id), opts);
    if (!r.ok) { var d = await r.json().catch(function () { return {}; }); throw new Error(d.error || 'Action failed.'); }
    load();
  }
  async function load() {
    listBox.textContent = '';
    if (!token()) { listBox.textContent = 'Paste your manage token first.'; return; }
    try {
      var r = await fetch('/api/monitors', { headers: { authorization: 'Bearer ' + token() } });
      var data = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(data.error || 'Could not load monitors.');
      if (!data.monitors || !data.monitors.length) { listBox.textContent = 'No monitors for this token yet.'; return; }
      data.monitors.forEach(function (m) {
        var row = document.createElement('div');
        row.className = 'monitor-row';
        var label = document.createElement('span');
        label.textContent = m.url + ' — ' + m.status + (m.last_run_at ? ' · last scanned ' + m.last_run_at : ' · not scanned yet');
        var actions = document.createElement('span');
        var toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'mini';
        toggle.textContent = m.status === 'paused' ? 'Resume' : 'Pause';
        toggle.addEventListener('click', function () { act(m.id, m.status === 'paused' ? 'resume' : 'pause').catch(function (e) { listBox.textContent = e.message; }); });
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'mini';
        del.textContent = 'Delete';
        del.addEventListener('click', function () { act(m.id, 'delete').catch(function (e) { listBox.textContent = e.message; }); });
        actions.append(toggle, ' ');
        actions.append(del);
        row.append(label, actions);
        listBox.append(row);
      });
    } catch (err) {
      listBox.textContent = err.message === 'Failed to fetch' ? 'Could not reach AccessWeave.' : err.message;
    }
  }
  if (loadBtn) loadBtn.addEventListener('click', load);
})();
