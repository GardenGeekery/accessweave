/* AccessWeave billing UI (S25): checkout + portal via Stripe-hosted pages.
   When billing is not configured the API answers 503 and we say so plainly. */
(function () {
  var status = document.getElementById('billingStatus');
  var emailInput = document.getElementById('billingEmail');
  function setStatus(msg) { if (status) status.textContent = msg; }
  function email() { return (emailInput.value || '').trim(); }
  if (location.hash === '#billing-success') {
    setStatus('Thanks — your subscription is activating. A confirmation email is on its way; your monitors will switch to active shortly.');
  }
  document.querySelectorAll('.plan-btn').forEach(function (btn) {
    btn.addEventListener('click', async function () {
      var em = email();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { setStatus('Enter your email above first — it’s also where receipts go.'); emailInput.focus(); return; }
      btn.disabled = true;
      setStatus('Opening secure checkout…');
      try {
        var r = await fetch('/api/billing/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: em, tier: btn.dataset.tier }) });
        var data = await r.json().catch(function () { return {}; });
        if (!r.ok) {
          setStatus(data.code === 'BILLING_NOT_CONFIGURED' || data.code === 'PLAN_NOT_CONFIGURED'
            ? 'Billing launches soon — join the monitoring list above and we’ll email you the moment checkout opens.'
            : (data.error || 'Checkout could not start. Try again in a moment.'));
          return;
        }
        location.href = data.url;
      } catch (e) {
        setStatus('Could not reach billing. Try again in a moment.');
      } finally {
        btn.disabled = false;
      }
    });
  });
  var portalBtn = document.getElementById('portalBtn');
  if (portalBtn) portalBtn.addEventListener('click', async function () {
    var em = email();
    var tokenEl = document.getElementById('manageToken');
    var token = tokenEl ? tokenEl.value.trim() : '';
    if (!token) { setStatus('Paste your manage token (from your confirmation email) into the Monitoring → Manage box above first — it authorizes the billing portal.'); if (tokenEl) tokenEl.focus(); return; }
    portalBtn.disabled = true;
    setStatus('Opening billing portal…');
    try {
      var r = await fetch('/api/billing/portal', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ email: em }) });
      var data = await r.json().catch(function () { return {}; });
      if (!r.ok) { setStatus(data.error || 'No billing account found for that email yet.'); return; }
      location.href = data.url;
    } catch (e) {
      setStatus('Could not reach billing. Try again in a moment.');
    } finally {
      portalBtn.disabled = false;
    }
  });
})();
