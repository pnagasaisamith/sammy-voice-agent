// Downloads: live list from the browser's download manager. Pause/resume/cancel/retry/rename act on the real downloads.
(async () => {
  const { B, el, icon, hostOf, fmtBytes, boot, side, toast, confirm, offline, empty, debounce, searchBox, dayLabel } = SP;
  await boot(); side('downloads');
  const list = document.getElementById('list'), tools = document.getElementById('tools'), sub = document.getElementById('sub');
  if (!B) { offline(document.querySelector('.head')); list.append(empty('download', 'No downloads to show', 'Downloads appear here once this page is opened in Sammy Browser.')); return; }
  let all = [], q = '', filter = 'all'; const rowEls = new Map();
  const kind = (d) => d.state === 'completed' ? 'done' : d.state === 'progressing' ? (d.paused ? 'paused' : 'active') : 'failed';
  const FILTERS = [['all', 'All'], ['active', 'In progress'], ['paused', 'Paused'], ['done', 'Completed'], ['failed', 'Failed']];
  const sb = searchBox('Search downloads  ( / )', debounce((v) => { q = v; paint(); })); const chips = el('div', 'chips'); chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', 'Filter downloads');
  tools.append(sb.box, chips);
  const clearBtn = el('button', 'btn secondary', 'Clear finished'); clearBtn.type = 'button'; clearBtn.prepend(icon('trash-2', 'i xs')); document.getElementById('topActions').append(clearBtn);
  clearBtn.onclick = async () => { const n = all.filter((d) => kind(d) !== 'active' && kind(d) !== 'paused').length; if (!n) { toast('Nothing finished to clear.'); return; } if (await confirm('Clear finished downloads?', `${n} item${n === 1 ? '' : 's'} will be removed from this list. The files stay on your computer.`, 'Clear list')) { await B.downloadsClear(); await load(); toast('Download list cleared. Files were kept.', 'ok'); } };
  const iconFor = (name) => { const e = (String(name).split('.').pop() || '').toLowerCase(); return /^(png|jpe?g|gif|webp|svg|avif)$/.test(e) ? 'file-image' : /^(zip|rar|7z|tar|gz)$/.test(e) ? 'file-archive' : /^(mp4|mkv|mov|webm|avi)$/.test(e) ? 'file-video' : /^(mp3|wav|flac|m4a|ogg)$/.test(e) ? 'file-audio' : /^(xlsx|xls|csv)$/.test(e) ? 'file-spreadsheet' : /^(js|ts|json|html|css|py)$/.test(e) ? 'file-code' : /^(exe|msi)$/.test(e) ? 'package' : 'file-text'; };
  const act = async (id, a, extra) => { try { const r = await B.downloadAction(id, a, extra); if (r && r.ok === false) toast(r.error || 'That did not work.', 'bad'); } catch { toast('That did not work.', 'bad'); } await load(); };
  function statusText(d, k) { const pct = d.total ? Math.round((d.received / d.total) * 100) : 0; const from = hostOf(d.url); const f = from ? ` · ${from}` : '';
    return k === 'done' ? `${fmtBytes(d.received)}${f}` : k === 'active' ? `${pct}% · ${fmtBytes(d.received)}${d.total ? ' of ' + fmtBytes(d.total) : ''}${f}` : k === 'paused' ? `Paused at ${pct}% · ${fmtBytes(d.received)}${f}` : d.state === 'cancelled' ? `Cancelled${f}` : `Failed${f}. The server dropped the connection or the file could not be saved.`; }
  function buildRow(d) {
    const k = kind(d); const r = el('div', 'r ' + k); r.dataset.id = d.id; const fi = el('span', 'fi'); fi.append(icon(k === 'done' ? iconFor(d.name) : k === 'failed' ? 'circle-alert' : iconFor(d.name), 'i')); const m = el('div', 'main');
    const nm = el('div', 'ti', d.name); nm.title = d.path || d.name; const st = el('div', 'ur', statusText(d, k)); st.style.fontFamily = 'var(--font)'; m.append(nm, st);
    if (k === 'active' || k === 'paused') { const pr = el('div', 'progress'); pr.setAttribute('role', 'progressbar'); pr.setAttribute('aria-label', 'Download progress for ' + d.name); pr.setAttribute('aria-valuemin', '0'); pr.setAttribute('aria-valuemax', '100'); const i = el('i'); pr.append(i); m.append(pr); r.classList.toggle('paused', k === 'paused'); }
    const a = el('div', 'acts'); a.style.opacity = '1'; const ib = (n, l, fn, cls = '') => { const x = el('button', 'ico sm ' + cls); x.type = 'button'; x.title = l; x.setAttribute('aria-label', l + ' ' + d.name); x.append(icon(n, 'i xs')); x.onclick = fn; return x; };
    if (k === 'done') a.append(ib('external-link', 'Open', () => B.downloadOpen(d.id, false)), ib('folder-open', 'Show in folder', () => B.downloadOpen(d.id, true)), ib('pencil', 'Rename', () => rename(d, nm)));
    if (k === 'active') a.append(ib('pause', 'Pause', () => act(d.id, 'pause')), ib('x', 'Cancel', () => act(d.id, 'cancel')));
    if (k === 'paused') a.append(ib('play', 'Resume', () => act(d.id, 'resume')), ib('x', 'Cancel', () => act(d.id, 'cancel')));
    if (k === 'failed') a.append(ib('rotate-ccw', 'Retry', () => act(d.id, 'retry')));
    if (k !== 'active' && k !== 'paused') a.append(ib('trash-2', 'Remove from list', () => { r.classList.add('removing'); setTimeout(() => act(d.id, 'remove'), 160); }));
    r.append(fi, m, a); r._sig = k + '|' + d.name; return r;
  }
  function rename(d, nm) { const i = el('input', 'input'); i.value = d.name; i.setAttribute('aria-label', 'New file name'); i.style.height = '28px'; nm.replaceChildren(i); i.focus(); const dot = d.name.lastIndexOf('.'); i.setSelectionRange(0, dot > 0 ? dot : d.name.length); let done = false;
    const commit = async (save) => { if (done) return; done = true; const v = i.value.trim(); if (save && v && v !== d.name) await act(d.id, 'rename', v); else paint(true); }; i.onkeydown = (e) => { if (e.key === 'Enter') commit(true); else if (e.key === 'Escape') commit(false); }; i.onblur = () => commit(true); }
  function updateProgress(r, d) { const k = kind(d); const pr = r.querySelector('.progress i'); if (pr) { pr.style.width = (d.total ? Math.round((d.received / d.total) * 100) : 0) + '%'; r.querySelector('.progress').setAttribute('aria-valuenow', String(d.total ? Math.round((d.received / d.total) * 100) : 0)); } const st = r.querySelector('.ur'); if (st) st.textContent = statusText(d, k); }
  function paint(force) {
    const ql = q.toLowerCase(); const counts = Object.fromEntries(FILTERS.map(([k]) => [k, all.filter((d) => k === 'all' || kind(d) === k).length]));
    chips.replaceChildren(...FILTERS.map(([k, n]) => { const b = el('button', 'fchip', `${n} ${counts[k]}`); b.type = 'button'; b.setAttribute('aria-pressed', String(filter === k)); b.onclick = () => { filter = k; paint(true); }; return b; }));
    const act2 = counts.active + counts.paused; sub.textContent = all.length ? `${act2 ? act2 + ' in progress · ' : ''}${counts.done} completed${counts.failed ? ' · ' + counts.failed + ' failed' : ''}.` : 'Files saved by this browser.';
    const shown = all.filter((d) => (filter === 'all' || kind(d) === filter) && (!ql || d.name.toLowerCase().includes(ql) || (d.url || '').toLowerCase().includes(ql)));
    if (!shown.length) { rowEls.clear(); list.replaceChildren(all.length ? empty('search', 'No downloads match', 'Try another filter or search term.') : empty('download', 'No downloads yet', 'Files you download appear here, with progress, pause and retry.')); return; }
    let rows = list.querySelector('.rows'); if (!rows || force) { rows = el('div', 'rows'); list.replaceChildren(rows); rowEls.clear(); }
    const want = new Set(shown.map((d) => d.id)); for (const [id, r] of rowEls) if (!want.has(id)) { r.remove(); rowEls.delete(id); }
    shown.forEach((d, i) => { let r = rowEls.get(d.id); const sig = kind(d) + '|' + d.name; if (!r || r._sig !== sig) { const nr = buildRow(d); if (r) r.replaceWith(nr); r = nr; rowEls.set(d.id, r); } updateProgress(r, d); if (rows.children[i] !== r) rows.insertBefore(r, rows.children[i] || null); });
  }
  async function load() { try { all = await B.downloads(); } catch { all = []; } paint(); }
  await load(); setInterval(() => { if (!document.hidden && !document.querySelector('.r input')) load(); }, 1000);
})();
