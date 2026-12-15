// AccessWeave client: rules-based resource finder, directory filters and
// listing-correction forms. Everything runs in the browser; the only network
// request is fetching our own static index, plus posting a correction.
(() => {
  'use strict';

  const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'have', 'has', 'need', 'needs', 'want', 'help', 'can', 'could', 'would', 'please', 'looking', 'find', 'something', 'very', 'but', 'not', 'you', 'your', 'are', 'about', 'from', 'they', 'them', 'there', 'what', 'when', 'where', 'how', 'who', 'why', 'all', 'any', 'some', 'little', 'lot', 'really', 'just', 'like']);

  // Each concept links everyday words to the vocabulary used in listings.
  const CONCEPTS = [
    { label: 'dental', triggers: ['dental', 'dentist', 'tooth', 'teeth', 'cavity', 'cleaning', 'filling', 'denture'], terms: ['dental', 'dentist'] },
    { label: 'vision', triggers: ['eye', 'eyes', 'vision', 'blind', 'sight', 'glasses', 'optical', 'cataract'], terms: ['vision', 'eye', 'blind', 'screen reader'] },
    { label: 'hearing', triggers: ['hearing', 'deaf', 'ear', 'ears', 'tinnitus', 'caption'], terms: ['hearing', 'deaf', 'caption'] },
    { label: 'prescriptions', triggers: ['prescription', 'medicine', 'medication', 'meds', 'pharmacy', 'copay', 'drug'], terms: ['prescription', 'medication', 'copay'] },
    { label: 'mental health', triggers: ['mental', 'depression', 'anxiety', 'counseling', 'therapy', 'crisis', 'suicide', 'grief'], terms: ['mental health', 'crisis', 'counseling'] },
    { label: 'mobility', triggers: ['wheelchair', 'walker', 'cane', 'mobility', 'scooter', 'transfer', 'walk', 'balance'], terms: ['mobility', 'wheelchair', 'walker', 'balance'] },
    { label: 'grip & dexterity', triggers: ['grip', 'jar', 'hold', 'open', 'utensil', 'arthritis', 'dexterity', 'tremor', 'hand'], terms: ['grip', 'dexterity', 'utensil', 'adaptive'] },
    { label: 'transportation', triggers: ['ride', 'rides', 'transport', 'transportation', 'bus', 'drive', 'travel', 'paratransit'], terms: ['transportation', 'paratransit', 'ride'] },
    { label: 'housing', triggers: ['housing', 'rent', 'eviction', 'apartment', 'homeless', 'ramp', 'repair'], terms: ['housing', 'rent', 'home repair', 'ramp'] },
    { label: 'money & benefits', triggers: ['money', 'afford', 'poor', 'cost', 'pay', 'funding', 'grant', 'financial', 'benefit', 'benefits', 'ssi', 'ssdi', 'insurance'], terms: ['financial', 'funding', 'low income', 'benefit', 'insurance', 'cost'] },
    { label: 'food', triggers: ['food', 'eat', 'hungry', 'groceries', 'pantry'], terms: ['food', 'snap', 'pantry'] },
    { label: 'utilities', triggers: ['electric', 'electricity', 'utility', 'utilities', 'heat', 'heating', 'bill'], terms: ['utilities', 'energy', 'liheap'] },
    { label: 'communication', triggers: ['speech', 'talk', 'communicate', 'aac', 'voice', 'communication'], terms: ['aac', 'communication', 'speech'] },
    { label: 'computer access', triggers: ['computer', 'screen', 'read', 'reading', 'blind', 'keyboard', 'mouse'], terms: ['screen reader', 'text-to-speech', 'computer', 'keyboard'] },
    { label: 'gaming', triggers: ['game', 'gaming', 'controller', 'play'], terms: ['gaming', 'controller'] },
    { label: 'work', triggers: ['job', 'work', 'employment', 'training', 'career', 'resume'], terms: ['employment', 'job', 'training', 'accommodation'] },
    { label: 'legal rights', triggers: ['legal', 'rights', 'discrimination', 'accommodation', 'attorney', 'lawyer'], terms: ['legal', 'rights', 'advocacy', 'accommodation'] },
    { label: 'caregiving', triggers: ['caregiver', 'care', 'respite', 'family', 'aging', 'elderly'], terms: ['caregiver', 'respite', 'aging', 'older adults'] },
    { id: 'diy', label: 'DIY & open source', triggers: ['diy', 'build', 'make', '3d print', 'printable', 'open source'], terms: ['diy', 'open source', '3d printing'] },
  ];

  // Need-based pathways: after a first match, suggest the practical sequence
  // (alternatives + the surrounding help people usually also need).
  const PATHWAYS = [
    { concept: 'dental', title: 'A practical path to affordable dental care', steps: [['Find sliding-scale community clinics', 'dental clinic sliding scale'], ['Ask a dental school about supervised student clinics', 'dental school clinic'], ['Check insurance or benefits help for coverage', 'dental insurance assistance'], ['Arrange transport if you need a ride', 'transportation rides medical appointments']] },
    { concept: 'food', title: 'Food help, step by step', steps: [['Find a local food pantry or call 211', 'food pantry'], ['Check SNAP food benefits', 'SNAP food benefits'], ['Look for school or senior meal programs', 'free meals']] },
    { concept: 'housing', title: 'Housing help, step by step', steps: [['Search housing assistance programs', 'housing assistance'], ['Check utility help so you can keep the lights on', 'utility assistance heating bill'], ['Know your tenant rights', 'tenant rights legal aid']] },
    { concept: 'utilities', title: 'Help with utility bills', steps: [['Check LIHEAP and state energy assistance', 'LIHEAP energy assistance bill'], ['Ask your utility about payment plans and medical protections', 'utility payment plan assistance'], ['Find 211 local emergency help', '211 emergency assistance']] },
    { concept: 'prescriptions', title: 'Lower-cost prescriptions, step by step', steps: [['Look for prescription assistance programs', 'prescription assistance medication cost'], ['Compare discount and 340B pharmacy options', 'discount pharmacy medication'], ['Check insurance or benefits help', 'insurance assistance benefits']] },
    { concept: 'mental health', title: 'Mental health support, step by step', steps: [['For crisis support, call or text 988 (US) any time', 'mental health crisis 988'], ['Find sliding-scale counseling', 'sliding scale counseling therapy'], ['Find community health centers with behavioral health', 'community health center mental health']] },
    { concept: 'legal rights', title: 'Legal help, step by step', steps: [['Find free legal aid in your state', 'free legal aid'], ['Check consumer protection and complaint routes', 'consumer protection help'], ['Get benefits-navigation support', 'benefits help navigator']] },
  ];

  const savedSet = () => { try { return new Set(JSON.parse(localStorage.getItem('accessweave:saved') || '[]')); } catch { return new Set(); } };
  const saveSet = (s) => { try { localStorage.setItem('accessweave:saved', JSON.stringify([...s])); } catch {} };
  function coverageText(entry) {
    if (entry.states && entry.states.length) return entry.states.join(', ');
    return entry.geography || 'Nationwide (US)';
  }

  const state = { index: null, promise: null };

  function loadIndex() {
    if (!state.promise) {
      state.promise = fetch('/search-index.json')
        .then((res) => { if (!res.ok) throw new Error('index'); return res.json(); })
        .then((data) => { state.index = data; return data; })
        .catch(() => { state.promise = null; return []; });
    }
    return state.promise;
  }

  function tokens(query) {
    let words = (query.toLowerCase().match(/[a-z0-9']+/g) || []).filter((t) => t.length > 2 && !STOP.has(t));
    // "open jars" is an action; "open source" is a kind of project. Only keep
    // "open" when it is part of the latter, otherwise every open-source tool
    // matches every "how do I open…" question.
    if (words.includes('open') && !words.includes('source')) words = words.filter((w) => w !== 'open');
    // "dental work", "eye work" etc. mean treatment, not employment. Drop the
    // ambiguous word when a care word is present so the finder does not return
    // job-training programs for a dental query.
    const care = new Set(['dental', 'dentist', 'tooth', 'teeth', 'eye', 'vision', 'hearing', 'medical', 'surgery', 'blood']);
    if (words.includes('work') && words.some((w) => care.has(w))) {
      words = words.filter((w) => w !== 'work');
    }
    return words;
  }

  function conceptsFor(words) {
    const q = ` ${words.join(' ')} `;
    return CONCEPTS.filter((c) => c.triggers.some((t) => q.includes(` ${t} `) || q.includes(` ${t}s `)));
  }

  function prepare(query) {
    const words = tokens(query);
    return { words, concepts: conceptsFor(words) };
  }

  function scoreEntry(entry, words, concepts) {
    const name = entry.name.toLowerCase();
    const tags = (entry.tags || []).join(' ').toLowerCase();
    const summary = entry.summary.toLowerCase();
    const text = entry.text || `${summary} ${tags}`;
    let score = 0;
    let strong = false;
    const reasons = new Set();

    for (const word of words) {
      if (name.includes(word)) { score += 8; strong = true; reasons.add(word); }
      else if (tags.includes(word)) { score += 6; strong = true; reasons.add(word); }
      else if (summary.includes(word)) { score += 3; reasons.add(word); }
      else if (text.includes(word)) score += 1;
    }
    for (const concept of concepts) {
      // Concepts only count when the listing itself (name/tags) is about them.
      // Summary/full-text matches produced too many generic hits.
      if (concept.terms.some((term) => name.includes(term) || tags.includes(term))) {
        score += 6;
        strong = true;
        reasons.add(concept.label);
      }
    }
    if (entry.verification === 'official') score += 1;
    return { score, strong, reasons: [...reasons].slice(0, 5) };
  }

  function matchesState(entry, code) {
    if (!code) return true;
    if (!entry.states || entry.states.length === 0) return true;
    return entry.states.includes(code);
  }

  function matchesBudget(entry, budget) {
    if (!budget) return true;
    const level = entry.costLevel || '';
    if (budget === 'free') return level === 'free' || /free/i.test(entry.cost || '');
    if (budget === 'low') return ['free', 'sliding', 'varies'].includes(level);
    if (budget === 'insurance') return ['insurance', 'varies', 'sliding'].includes(level);
    return true;
  }

  function el(tag, attrs = {}, text = null) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'class') node.className = value;
      else node.setAttribute(key, value);
    }
    if (text != null) node.textContent = text;
    return node;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function resultCard(entry, reasons) {
    const card = el('article', { class: 'card' });
    card.append(el('p', { class: 'kicker' }, entry.categoryName || entry.kind));
    const h = el('h3');
    h.append(el('a', { href: entry.url }, entry.name));
    card.append(h, el('p', {}, entry.summary));
    if (reasons && reasons.length) {
      const chips = el('div', { class: 'reason-chips' });
      chips.append(el('span', { class: 'small' }, 'Matched:'));
      for (const reason of reasons) chips.append(el('span', { class: 'reason' }, reason));
      card.append(chips);
    }
    const meta = el('p', { class: 'card-meta' });
    const verify = el('span', { class: `verify verify-${entry.verification}` }, entry.verification === 'official' ? 'Official source' : entry.verification === 'directory' ? 'Official directory' : entry.verification === 'experimental' ? 'Experimental project' : 'Community submission');
    meta.append(verify);
    if (entry.checkedAt) meta.append(el('span', { class: 'cost' }, `Checked ${entry.checkedAt}`));
    if (entry.freshness === 'stale' || entry.freshness === 'not-rechecked') {
      meta.append(el('span', { class: 'verify verify-stale' }, entry.freshness === 'stale' ? 'Needs recheck' : 'Not rechecked'));
    }
    meta.append(el('span', { class: 'cost' }, coverageText(entry)));
    if (entry.cost) meta.append(el('span', { class: 'cost' }, entry.cost));
    card.append(meta);
    const saveBtn = el('button', { class: 'button secondary save-btn', type: 'button', 'data-save': entry.id, 'aria-pressed': String(savedSet().has(entry.id)) }, savedSet().has(entry.id) ? 'Saved ✓' : 'Save');
    saveBtn.addEventListener('click', () => {
      const s = savedSet();
      if (s.has(entry.id)) s.delete(entry.id); else s.add(entry.id);
      saveSet(s);
      const nowSaved = s.has(entry.id);
      saveBtn.textContent = nowSaved ? 'Saved ✓' : 'Save';
      saveBtn.setAttribute('aria-pressed', String(nowSaved));
    });
    card.append(saveBtn);
    return card;
  }

  // ------------------------------------------------------------------ finder

  const finderForm = document.getElementById('finder-form');
  if (finderForm && document.getElementById('finder-results')) {
    const need = document.getElementById('need');
    const stateSelect = document.getElementById('state');
    const budget = document.getElementById('budget');
    const urgency = document.getElementById('urgency');
    const savedToggle = document.getElementById('finder-saved-toggle');
    let savedOnlyFinder = false;
    savedToggle?.addEventListener('click', () => { savedOnlyFinder = !savedOnlyFinder; savedToggle.setAttribute('aria-pressed', String(savedOnlyFinder)); runFinder(); });
    const status = document.getElementById('finder-status');
    const results = document.getElementById('finder-results');
    const params = new URLSearchParams(location.search);
    if (params.get('q')) need.value = params.get('q');
    if (params.get('state')) stateSelect.value = params.get('state');

    async function runFinder() {
      const query = need.value.trim();
      const stateCode = stateSelect.value;
      const budgetValue = budget.value;
      const urgent = urgency.value === 'urgent';
      clear(results);
      if (!query) {
        status.textContent = 'Describe what you need, or browse the directory.';
        return;
      }
      status.textContent = 'Matching…';
      const index = await loadIndex();
      const { words, concepts } = prepare(query);

      if (urgent) {
        const crisis = el('div', { class: 'crisis-box' });
        crisis.append(el('h2', {}, 'If this is urgent'));
        crisis.append(el('p', {}, 'For a mental-health crisis, call or text 988 (US). For a medical emergency or immediate danger, call 911. For local emergency help, 211 can connect you to crisis and shelter services.'));
        crisis.append(el('p', {}, 'These lines are free and available 24/7.'));
        results.append(crisis);
      }

      const scored = index
        .filter((entry) => matchesState(entry, stateCode) && matchesBudget(entry, budgetValue))
        .filter((entry) => !savedOnlyFinder || savedSet().has(entry.id))
        .map((entry) => ({ entry, ...scoreEntry(entry, words, concepts) }))
        .filter((m) => m.strong && m.score >= 5)
        .sort((a, b) => b.score - a.score);

      if (urgent) {
        for (const item of scored) {
          if (/(crisis|food|housing|health|benefit)/.test(`${item.entry.categoryName} ${item.entry.tags.join(' ')}`.toLowerCase())) item.score += 3;
        }
        scored.sort((a, b) => b.score - a.score);
      }

      const groups = [
        ['service', 'Services & assistance'],
        ['at', 'Assistive technology'],
        ['diy', 'DIY & open-source projects'],
      ];

      if (!scored.length) {
        status.textContent = 'No listing matched all of those words. Try fewer words, or browse a category.';
        const tip = el('div', { class: 'callout' });
        tip.append(el('p', {}, 'For example: “dental help”, “wheelchair ramp”, “jar grip”, “ride to appointments” or “hearing aid”.'));
        results.append(tip);
        return;
      }

      status.textContent = `${scored.length} listing${scored.length === 1 ? '' : 's'} matched${stateCode ? ` for ${stateCode} (national programs included)` : ''}. Start with the first group, then call the program to confirm.`;
      const pathway = PATHWAYS.find((p) => concepts.some((c) => c.label === p.concept));
      if (pathway) {
        const box = el('div', { class: 'pathway-box' });
        box.append(el('h2', {}, pathway.title));
        const ol = el('ol');
        for (const [label, q] of pathway.steps) {
          const li = el('li');
          const b = el('button', { class: 'button secondary', type: 'button' }, label);
          b.addEventListener('click', () => { need.value = q; runFinder(); });
          li.append(b); ol.append(li);
        }
        box.append(ol);
        results.append(box);
      }
      let shown = 0;
      for (const [kind, label] of groups) {
        const items = scored.filter((m) => m.entry.kind === kind).slice(0, 8);
        if (!items.length) continue;
        const group = el('section', { class: 'result-group' });
        group.append(el('h2', {}, label));
        const grid = el('div', { class: 'card-grid' });
        for (const item of items) grid.append(resultCard(item.entry, item.reasons));
        group.append(grid);
        results.append(group);
        shown += items.length;
      }
      if (shown < scored.length) {
        results.append(el('p', { class: 'small' }, `Showing ${shown} of ${scored.length}. Narrow your words or use the directory for everything.`));
      }
      const note = el('div', { class: 'callout' });
      note.append(el('p', {}, 'The finder is a matching tool, not an eligibility decision. Listings can be outdated; confirm details with the program and use the correction form if something is wrong.'));
      results.append(note);
    }

    finderForm.addEventListener('submit', (event) => { event.preventDefault(); runFinder(); });
    if (need.value) runFinder();
  }

  // --------------------------------------------------------------- directory

  const directoryForm = document.getElementById('directory-form');
  if (directoryForm && document.getElementById('directory-results')) {
    const q = document.getElementById('dir-q');
    const category = document.getElementById('dir-category');
    const stateSelect = document.getElementById('dir-state');
    const cost = document.getElementById('dir-cost');
    const status = document.getElementById('directory-status');
    const results = document.getElementById('directory-results');
    let savedOnlyDir = false;
    const params = new URLSearchParams(location.search);
    if (params.get('q')) q.value = params.get('q');
    if (params.get('category')) category.value = params.get('category');
    if (params.get('state')) stateSelect.value = params.get('state');
    if (params.get('cost')) cost.value = params.get('cost');

    async function runDirectory() {
      const index = await loadIndex();
      const { words, concepts } = prepare(q.value);
      const filtered = index
        .filter((entry) => entry.kind === 'service')
        .filter((entry) => !category.value || entry.category === category.value)
        .filter((entry) => matchesState(entry, stateSelect.value))
        .filter((entry) => matchesBudget(entry, cost.value))
        .filter((entry) => !savedOnlyDir || savedSet().has(entry.id))
        .map((entry) => ({ entry, ...(words.length ? scoreEntry(entry, words, concepts) : { score: 0, reasons: [] }) }))
        .filter((m) => !words.length || (m.strong && m.score >= 5))
        .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));

      clear(results);
      if (!filtered.length) {
        status.textContent = 'No listings match those filters. Try clearing one.';
        results.append(el('p', { class: 'empty' }, 'Nothing matched.'));
        return;
      }
      status.textContent = `${filtered.length} listing${filtered.length === 1 ? '' : 's'}. National programs appear for every state.`;
      const grid = el('div', { class: 'card-grid' });
      for (const item of filtered) grid.append(resultCard(item.entry, item.reasons));
      results.append(grid);
    }

    const dirSavedToggle = document.getElementById('dir-saved-toggle');
    dirSavedToggle?.addEventListener('click', () => { savedOnlyDir = !savedOnlyDir; dirSavedToggle.setAttribute('aria-pressed', String(savedOnlyDir)); runDirectory(); });
    directoryForm.addEventListener('submit', (event) => { event.preventDefault(); runDirectory(); });
    if (params.get('category') || params.get('q') || params.get('state') || params.get('cost')) runDirectory();
  }

  // ---------------------------------------------------------- report forms

  for (const form of document.querySelectorAll('.report-form')) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const status = form.querySelector('.form-status');
      const button = form.querySelector('button[type="submit"]');
      const problem = form.querySelector('select[name="problem"]');
      const details = form.querySelector('textarea[name="details"]');
      const email = form.querySelector('input[name="email"]');
      status.dataset.state = '';
      status.textContent = '';

      if (!problem.value) { status.dataset.state = 'error'; status.textContent = 'Choose what is wrong.'; problem.focus(); return; }
      if (details.value.trim().length < 10) { status.dataset.state = 'error'; status.textContent = 'Please add a little detail (at least 10 characters).'; details.focus(); return; }

      button.disabled = true;
      status.textContent = 'Sending…';
      try {
        const res = await fetch('/api/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            resourceId: form.dataset.resourceId,
            resourceName: form.dataset.resourceName,
            problem: problem.value,
            details: details.value.trim(),
            email: email.value.trim() || undefined,
          }),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          status.dataset.state = 'error';
          status.textContent = (body && body.error && body.error.message) || 'That could not be sent. Please try again later.';
          return;
        }
        status.dataset.state = 'ok';
        status.textContent = 'Thank you. The report was received and will be reviewed.';
        form.reset();
      } catch {
        status.dataset.state = 'error';
        status.textContent = 'That could not be sent. Check your connection and try again.';
      } finally {
        button.disabled = false;
      }
    });
  }

  // ---------------------------------------------------------- suggest forms

  for (const form of document.querySelectorAll('.suggest-form')) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const status = form.querySelector('.form-status');
      const button = form.querySelector('button[type="submit"]');
      const f = new FormData(form);
      status.dataset.state = '';
      status.textContent = '';
      button.disabled = true;
      status.textContent = 'Sending…';
      try {
        const res = await fetch('/api/suggest', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            name: String(f.get('name') || '').trim(),
            url: String(f.get('url') || '').trim(),
            category: String(f.get('category') || '').trim(),
            description: String(f.get('description') || '').trim(),
            contactEmail: String(f.get('email') || '').trim() || undefined,
          }),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          status.dataset.state = 'error';
          status.textContent = (body && body.error && body.error.message) || 'That could not be sent. Please try again later.';
          return;
        }
        status.dataset.state = 'ok';
        status.textContent = 'Thank you. A person will review your suggestion before anything is published.';
        form.reset();
      } catch {
        status.dataset.state = 'error';
        status.textContent = 'That could not be sent. Check your connection and try again.';
      } finally {
        button.disabled = false;
      }
    });
  }
})();
