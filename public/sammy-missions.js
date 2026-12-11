// Missions — list + workspace for every goal Sammy has worked on. Real records only (/api/missions).
// The verdict is derived from the record and never softer than the evidence:
//   any failed step            -> "Did not finish"
//   completed, every step verified -> "Completed and verified"
//   completed, some unverified -> "Completed, N steps could not be verified"
//   stale EXECUTING / WAITING  -> says it stopped, and where
(() => {
  const P = typeof Panels !== 'undefined' ? Panels : null; if (!P) return;
  const { el, ago } = P;
  const t = (x) => { const v = Date.parse(x); return Number.isFinite(v) ? v : 0; };
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const STALE = 30 * 60 * 1000;
  const EFFECT = { local_reversible: 'Reversible', local_irreversible: 'Cannot be undone', external: 'Affects something outside this PC', read_only: 'Read-only', financial: 'Involves money', destructive: 'Destructive' };

  function verdict(m) {
    const s = String(m.status || '').toUpperCase(), plan = m.plan || [], done = m.completedSteps || [], failed = m.failedSteps || [];
    const verified = done.filter((x) => x.verification === 'verified').length, unverified = done.filter((x) => x.ok !== false && x.verification !== 'verified').length;
    const idle = Date.now() - t(m.updatedAt || m.createdAt) > STALE;
    const where = `step ${Math.min(plan.length, (m.currentStep ?? done.length) + 1)} of ${plan.length || '?'}`;
    if (failed.length) return { key: 'failed', label: 'Did not finish', tone: 'bad', line: `${failed.length} step${failed.length === 1 ? '' : 's'} failed${done.length ? `; ${done.length} earlier step${done.length === 1 ? '' : 's'} completed` : ''}.` };
    if (/^(COMPLETED|DONE|SUCCEEDED)$/.test(s)) {
      if (unverified) return { key: 'done', label: 'Completed, not fully verified', tone: 'warn', line: `${unverified} step${unverified === 1 ? '' : 's'} could not be verified${verified ? `; ${verified} verified` : ''}.` };
      return { key: 'done', label: 'Completed and verified', tone: 'ok', line: plan.length ? `All ${plan.length} step${plan.length === 1 ? '' : 's'} verified.` : 'Verified.' };
    }
    if (/FAIL|ERROR|CANCEL|ABORT/.test(s)) return { key: 'failed', label: /CANCEL|ABORT/.test(s) ? 'Stopped' : 'Did not finish', tone: 'bad', line: `Stopped at ${where}.` };
    if (s === 'WAITING_FOR_USER') return idle ? { key: 'stopped', label: 'Never approved', tone: 'warn', line: `Waiting for an approval at ${where} that was never given.` } : { key: 'attention', label: 'Needs your OK', tone: 'warn', line: `Waiting for your approval at ${where}.` };
    if (/EXECUT|PLANN|RUNNING|UNDERSTAND|VERIF|CREATED/.test(s)) return idle ? { key: 'stopped', label: 'Stopped before finishing', tone: 'bad', line: `No progress since ${ago(t(m.updatedAt || m.createdAt))}, at ${where}.` } : { key: 'running', label: 'In progress', tone: 'blue', line: `Working on ${where}.` };
    return { key: 'other', label: s ? s.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Ended', tone: '', line: '' };
  }

  const FILTERS = [['all', 'All'], ['attention', 'Needs attention'], ['running', 'In progress'], ['done', 'Completed'], ['failed', 'Failed'], ['stopped', 'Stopped']];
  const pill = (v) => el('span', 'pill ' + v.tone, v.label);

  function stepIcon(kind) { const s = el('span', 'mstep-ic ' + kind); s.setAttribute('aria-hidden', 'true'); s.textContent = { verified: '✓', unverified: '?', failed: '✕', current: '●', pending: '' }[kind] || ''; return s; }

  function detail(m, host) {
    host.replaceChildren();
    const v = verdict(m), plan = m.plan || [], done = new Map((m.completedSteps || []).map((x) => [x.index, x])), failed = new Map((m.failedSteps || []).map((x) => [x.index, x]));
    const head = el('header', 'mhead');
    head.append(el('h2', 'mtitle', m.goal || 'Mission'));
    const meta = el('div', 'mmeta'); meta.append(pill(v), el('span', null, `Started ${ago(t(m.createdAt))}`), el('span', null, `Last activity ${ago(t(m.updatedAt || m.createdAt))}`));
    head.append(meta);
    if (v.line) head.append(el('p', 'mline', v.line));
    const act = el('div', 'mact'); const again = el('button', 'btn ghost sm', 'Run again in Ask Sammy'); again.type = 'button'; again.onclick = () => P.runGoal(m.goal); act.append(again);
    head.append(act); host.append(head);

    if (m.pendingConfirmation && v.key !== 'attention') {
      host.append(el('p', 'mfine', 'An approval was requested for this mission but never given, so it is no longer waiting.'));
    } else if (m.pendingConfirmation) {
      const pc = m.pendingConfirmation; const card = el('section', 'mcard warn');
      card.append(el('h3', null, 'Approval needed'), el('p', null, clip(pc.explain || pc.message || pc.description || pc.reason || 'This step needs your approval before it can continue.', 300)));
      if (pc.effect) card.append(el('p', 'mfine', 'Effect: ' + (EFFECT[pc.effect] || pc.effect)));
      host.append(card);
    }

    const sec = el('section', 'msec'); sec.append(el('h3', null, `Steps${plan.length ? ` (${plan.length})` : ''}`));
    if (!plan.length) sec.append(el('p', 'mfine', 'This mission has no recorded plan.'));
    const list = el('ol', 'msteps');
    plan.forEach((p, i) => {
      const d = done.get(p.index ?? i), f = failed.get(p.index ?? i);
      const kind = f ? 'failed' : d ? (d.ok !== false && d.verification === 'verified' ? 'verified' : 'unverified') : ((m.currentStep ?? 0) === i && v.key === 'running' ? 'current' : 'pending');
      const li = el('li', 'mstep ' + kind); const row = el('button', 'mstep-row'); row.type = 'button'; row.setAttribute('aria-expanded', 'false');
      const label = f ? 'Failed' : d ? (kind === 'verified' ? 'Verified' : 'Done, not verified') : kind === 'current' ? 'In progress' : 'Not reached';
      row.append(stepIcon(kind), el('span', 'mstep-t', p.description || `Step ${i + 1}`), el('span', 'mstep-s', label));
      const more = el('div', 'mstep-more'); more.hidden = true;
      const kv = (k, val) => { if (val == null || val === '') return; const r = el('div', 'kv'); r.append(el('span', 'k', k), el('span', 'v mono', String(val))); more.append(r); };
      kv('Action', p.actionId); kv('Effect', EFFECT[p.effect] || p.effect);
      if (d) { kv('Result', d.message); kv('Evidence', d.evidence); kv('Verification', d.verification); kv('Finished', d.at ? new Date(d.at).toLocaleString() : ''); }
      if (f) { kv('Error', f.error || f.message || f.reason); kv('Failed at', f.at ? new Date(f.at).toLocaleString() : ''); }
      if (!d && !f) more.append(el('p', 'mfine', 'Nothing was recorded for this step.'));
      row.onclick = () => { const open = more.hidden; more.hidden = !open; row.setAttribute('aria-expanded', String(open)); li.classList.toggle('open', open); };
      li.append(row, more); list.append(li);
    });
    sec.append(list); host.append(sec);

    const extra = el('section', 'msec'); extra.append(el('h3', null, 'Details'));
    const rc = m.requiredCapabilities || []; const rec = m.recoveryHistory || [];
    const kv2 = (k, val) => { const r = el('div', 'kv'); r.append(el('span', 'k', k), el('span', 'v', val)); extra.append(r); };
    kv2('Overall verification', m.verification ? String(m.verification) : 'not recorded'); kv2('Evidence items', String((m.evidence || []).length)); kv2('Capabilities used', rc.length ? rc.join(', ') : 'none recorded'); kv2('Recovery attempts', String(rec.length));
    kv2('Mission id', m.missionId); host.append(extra);
  }

  async function missions(host) {
    const wrap = el('div', 'missions'); host.append(wrap);
    const left = el('aside', 'mlist'), right = el('section', 'mdetail'); wrap.append(left, right);
    right.append(el('div', 'hempty', 'Choose a mission to see what happened, step by step.'));
    left.append(el('div', 'hempty', 'Loading…'));
    const r = await P.get('/api/missions').catch(() => null);
    left.replaceChildren();
    const all = (r?.missions || []).slice().sort((a, b) => t(b.createdAt) - t(a.createdAt));
    if (!all.length) {
      left.append(el('div', 'hempty', 'No missions yet. Give Sammy a task in Ask Sammy and it will be recorded here, step by step.'));
      right.replaceChildren(); return;
    }
    const withV = all.map((m) => ({ m, v: verdict(m) }));
    let filter = 'all', q = '', selected = null;
    const bar = el('div', 'mbar'); const search = el('input'); search.type = 'search'; search.placeholder = 'Search missions'; search.setAttribute('aria-label', 'Search missions');
    const chips = el('div', 'mchips'); chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', 'Filter missions');
    const count = (k) => withV.filter((x) => k === 'all' || x.v.key === k).length;
    const chipEls = FILTERS.map(([k, label]) => { const b = el('button', 'mchip'); b.type = 'button'; b.dataset.k = k; b.append(label, el('span', 'n', String(count(k)))); b.onclick = () => { filter = k; draw(); }; chips.append(b); return b; });
    const ul = el('div', 'mrows'); bar.append(search); left.append(bar, chips, ul);
    function draw() {
      chipEls.forEach((b) => { const on = b.dataset.k === filter; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.hidden = b.dataset.k !== 'all' && count(b.dataset.k) === 0 && filter !== b.dataset.k; });
      ul.replaceChildren();
      const rows = withV.filter((x) => (filter === 'all' || x.v.key === filter) && (!q || (x.m.goal || '').toLowerCase().includes(q)));
      if (!rows.length) ul.append(el('div', 'hempty', 'No missions match.'));
      for (const { m, v } of rows) {
        const b = el('button', 'mrow' + (selected === m.missionId ? ' on' : '')); b.type = 'button';
        const main = el('div', 'mrow-main'); main.append(el('div', 'mrow-t', clip(m.goal, 90)), el('div', 'mrow-m', `${ago(t(m.createdAt))} · ${(m.plan || []).length} step${(m.plan || []).length === 1 ? '' : 's'}`));
        b.append(main, pill(v)); b.onclick = () => { selected = m.missionId; draw(); detail(m, right); wrap.classList.add('has-detail'); };
        ul.append(b);
      }
    }
    search.addEventListener('input', () => { q = search.value.trim().toLowerCase(); draw(); });
    draw();
    const first = withV.find((x) => x.v.key === 'attention' || x.v.key === 'running') || withV[0]; selected = first.m.missionId; draw(); detail(first.m, right);
    const back = el('button', 'btn ghost sm mback', '← All missions'); back.type = 'button'; back.onclick = () => wrap.classList.remove('has-detail'); right.prepend(back);
  }
  P.missions = missions;
})();
