// History: date-grouped, searchable, filter by site, multi-select delete, clear all. Real data from the browser profile.
(async () => {
  const { B, el, icon, hostOf, time, dayLabel, favPh, boot, side, toast, confirm, offline, empty, debounce, searchBox } = SP;
  await boot(); side('history');
  const list = document.getElementById('list'), bulk = document.getElementById('bulk'), tools = document.getElementById('tools'), sub = document.getElementById('sub');
  if (!B) { offline(document.querySelector('.head')); list.append(empty('history', 'No history to show', 'History appears here once this page is opened in Sammy Browser.')); return; }
  let all = [], q = '', site = '', selected = new Set(), lastIdx = -1, shown = [];
  const sb = searchBox('Search history  ( / )', debounce((v) => { q = v; paint(); }));
  const dom = el('select', 'sel'); dom.setAttribute('aria-label', 'Filter by site'); dom.onchange = () => { site = dom.value; paint(); };
  const clear = el('button', 'btn danger', 'Clear browsing history'); clear.type = 'button'; clear.prepend(icon('trash-2', 'i xs'));
  tools.append(sb.box, dom); document.getElementById('topActions').append(clear);
  clear.onclick = async () => { if (!all.length) { toast('There is no history to clear.'); return; } if (await confirm('Clear all browsing history?', `${all.length} page${all.length === 1 ? '' : 's'} will be removed from this profile. Bookmarks and downloads are not affected.`, 'Clear history')) { await B.historyClear(); all = []; selected.clear(); paint(); toast('History cleared.', 'ok'); } };
  const load = async () => { try { all = await B.history(); } catch { all = []; } const counts = new Map(); for (const h of all) { const d = hostOf(h.url); counts.set(d, (counts.get(d) || 0) + 1); }
    dom.replaceChildren(Object.assign(el('option'), { value: '', textContent: 'All sites' }), ...[...counts].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([d, n]) => Object.assign(el('option'), { value: d, textContent: `${d} (${n})` }))); paint(); };
  function paintBulk() { bulk.replaceChildren(); if (!selected.size) return; const b = el('div', 'bulk'); b.setAttribute('role', 'region'); b.setAttribute('aria-label', 'Selected history items');
    const del = el('button', 'btn danger sm', 'Delete'); del.type = 'button'; del.prepend(icon('trash-2', 'i xs')); const cancel = el('button', 'btn ghost sm', 'Cancel'); cancel.type = 'button';
    del.onclick = async () => { const urls = [...selected]; if (urls.length > 10 && !(await confirm(`Delete ${urls.length} history items?`, 'They are removed from this profile.', 'Delete'))) return; for (const u of urls) await B.historyRemove(u); all = all.filter((h) => !selected.has(h.url)); selected.clear(); paint(); toast(`Deleted ${urls.length} item${urls.length === 1 ? '' : 's'}.`, 'ok'); };
    cancel.onclick = () => { selected.clear(); paint(); }; b.append(el('b', null, `${selected.size} selected`), el('span', 'grow'), del, cancel); b.querySelector('.grow').style.flex = '1'; bulk.append(b); }
  function paint() {
    const ql = q.toLowerCase(); shown = all.filter((h) => (!site || hostOf(h.url) === site) && (!ql || (h.title || '').toLowerCase().includes(ql) || h.url.toLowerCase().includes(ql)));
    sub.textContent = all.length ? `${all.length.toLocaleString()} page${all.length === 1 ? '' : 's'} in this profile${q || site ? ` · ${shown.length} match` : ''}.` : 'Pages you have visited in this profile. Stored on this computer only.';
    list.replaceChildren(); paintBulk();
    if (!shown.length) { list.append(all.length ? empty('search', 'No matches', 'Try a different word, or clear the site filter.') : empty('history', 'No history yet', 'Pages you visit show up here, grouped by day.')); return; }
    let cur = null, rows = null; const frag = document.createDocumentFragment();
    shown.forEach((h, idx) => { const d = dayLabel(h.at); if (d !== cur) { cur = d; const g = el('section', 'group'); g.append(el('h2', null, d)); rows = el('div', 'rows'); g.append(rows); frag.append(g); }
      const r = el('div', 'r' + (selected.has(h.url) ? ' sel' : '')); r.style.cssText = 'content-visibility:auto;contain-intrinsic-size:auto 52px';
      const cb = el('input', 'chk'); cb.type = 'checkbox'; cb.checked = selected.has(h.url); cb.setAttribute('aria-label', 'Select ' + (h.title || h.url));
      cb.onclick = (e) => { if (e.shiftKey && lastIdx >= 0) { const [a, z] = [Math.min(lastIdx, idx), Math.max(lastIdx, idx)]; for (let k = a; k <= z; k++) cb.checked ? selected.add(shown[k].url) : selected.delete(shown[k].url); } else cb.checked ? selected.add(h.url) : selected.delete(h.url); lastIdx = idx; paint(); };
      const fav = favPh(h.url); const m = el('div', 'main'); const ti = el('div', 'ti'); const a = el('a', null, h.title || h.url); a.href = h.url; ti.append(a); m.append(ti, el('div', 'ur', h.url.replace(/^https?:\/\//, '')));
      const when = el('span', 'when', time(h.at)); const acts = el('div', 'acts'); const rm = el('button', 'ico sm'); rm.type = 'button'; rm.title = 'Remove from history'; rm.setAttribute('aria-label', 'Remove ' + (h.title || h.url) + ' from history'); rm.append(icon('x', 'i xs'));
      rm.onclick = async () => { r.classList.add('removing'); await B.historyRemove(h.url); setTimeout(() => { all = all.filter((x) => x.url !== h.url); selected.delete(h.url); paint(); }, 170); };
      acts.append(rm); r.append(cb, fav, m, when, acts); rows.append(r); });
    list.append(frag);
  }
  document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && document.activeElement?.tagName !== 'INPUT') { e.preventDefault(); shown.forEach((h) => selected.add(h.url)); paint(); } if (e.key === 'Escape' && selected.size) { selected.clear(); paint(); } });
  load();
})();
