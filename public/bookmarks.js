// Bookmarks: folders, search, add / edit / delete, drag to reorder or drop onto a folder.
(async () => {
  const { B, el, icon, hostOf, favPh, boot, side, toast, confirm, offline, empty, debounce, searchBox } = SP;
  await boot(); side('bookmarks');
  const list = document.getElementById('list'), tools = document.getElementById('tools'), sub = document.getElementById('sub');
  if (!B) { offline(document.querySelector('.head')); list.append(empty('bookmark', 'No bookmarks to show', 'Bookmarks appear here once this page is opened in Sammy Browser.')); return; }
  let all = [], q = '', folder = null;                       // folder: null = all, '' = unfiled, string = named
  const sb = searchBox('Search bookmarks  ( / )', debounce((v) => { q = v; paint(); })); tools.append(sb.box);
  const add = el('button', 'btn primary', 'New bookmark'); add.type = 'button'; add.prepend(icon('plus', 'i xs')); document.getElementById('topActions').append(add);
  const body = el('div', 'layout2'); const aside = el('aside'); aside.setAttribute('aria-label', 'Folders'); const col = el('div'); body.append(aside, col); list.append(body);
  const folders = () => [...new Set(all.map((b) => b.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const load = async () => { try { all = await B.bookmarks(); } catch { all = []; } paint(); };
  const persistOrder = async () => { try { await B.bookmarkReorder(all.map((b) => b.url)); } catch { toast('Could not save the new order.', 'bad'); } };
  function folderBtn(label, ic, val, n) { const b = el('button', 'folder'); b.type = 'button'; b.setAttribute('aria-current', String(folder === val)); b.append(icon(ic, 'i sm'), el('span', null, label), el('span', 'n', String(n))); b.onclick = () => { folder = val; paint(); };
    b.ondragover = (e) => { if (val === null) return; e.preventDefault(); b.classList.add('drop-target'); }; b.ondragleave = () => b.classList.remove('drop-target');
    b.ondrop = async (e) => { e.preventDefault(); b.classList.remove('drop-target'); const url = e.dataTransfer.getData('text/plain'); const bm = all.find((x) => x.url === url); if (!bm || val === null) return; bm.folder = val || undefined; await B.bookmarkUpdate(url, { folder: val }); toast(val ? `Moved to ${val}.` : 'Moved out of its folder.', 'ok'); paint(); }; return b; }
  function editor(bm) {
    const sc = el('div', 'scrim'); const m = el('form', 'modal'); m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', bm ? 'Edit bookmark' : 'New bookmark'); m.append(el('h2', null, bm ? 'Edit bookmark' : 'New bookmark'));
    const f = el('div', 'form'); const mk = (label, val, ph, type = 'text') => { const l = el('label', null, label); const i = el('input', 'input'); i.type = type; i.value = val || ''; i.placeholder = ph || ''; l.append(i); f.append(l); return i; };
    const t = mk('Name', bm?.title, 'Page title'); const u = mk('Address', bm?.url, 'https://', 'url'); const fo = mk('Folder', bm?.folder, 'No folder'); fo.setAttribute('list', 'folderList'); const dl = el('datalist'); dl.id = 'folderList'; dl.append(...folders().map((x) => Object.assign(el('option'), { value: x }))); f.append(dl);
    const err = el('p', null, ''); err.style.color = 'var(--red-hi)'; err.style.minHeight = '0'; const a = el('div', 'actions'); const no = el('button', 'btn ghost', 'Cancel'); no.type = 'button'; const ok = el('button', 'btn primary', 'Save'); ok.type = 'submit';
    const close = () => { sc.classList.add('out'); setTimeout(() => sc.remove(), 150); add.focus(); }; no.onclick = close; sc.onclick = (e) => { if (e.target === sc) close(); }; sc.onkeydown = (e) => { if (e.key === 'Escape') close(); };
    m.onsubmit = async (e) => { e.preventDefault(); let url = u.value.trim(); if (!/^https?:\/\//i.test(url)) url = 'https://' + url; try { const h = new URL(url).hostname; if (/\s/.test(url) || !(h.includes('.') || h === 'localhost')) throw 0; } catch { err.textContent = 'Enter a valid web address, like example.com.'; return; }
      if (!bm && all.some((x) => x.url === url)) { err.textContent = 'That page is already bookmarked.'; return; }
      ok.setAttribute('aria-busy', 'true'); try { if (bm) await B.bookmarkUpdate(bm.url, { title: t.value.trim() || url, url, folder: fo.value.trim() }); else await B.bookmarkAdd({ title: t.value.trim() || hostOf(url), url, folder: fo.value.trim() }); close(); toast(bm ? 'Bookmark updated.' : 'Bookmark added.', 'ok'); load(); } catch { err.textContent = 'Could not save. Try again.'; ok.removeAttribute('aria-busy'); } };
    a.append(no, ok); m.append(f, err, a); sc.append(m); document.body.append(sc); t.focus();
  }
  add.onclick = () => editor(null);
  function paint() {
    const ql = q.toLowerCase(); const inF = (b) => folder === null || (folder === '' ? !b.folder : b.folder === folder);
    const shown = all.filter((b) => inF(b) && (!ql || (b.title || '').toLowerCase().includes(ql) || b.url.toLowerCase().includes(ql)));
    sub.textContent = all.length ? `${all.length} bookmark${all.length === 1 ? '' : 's'}${folders().length ? ` in ${folders().length} folder${folders().length === 1 ? '' : 's'}` : ''}.` : 'Pages you have saved in this profile.';
    aside.replaceChildren(folderBtn('All bookmarks', 'bookmark', null, all.length), folderBtn('No folder', 'file', '', all.filter((b) => !b.folder).length), ...folders().map((f) => folderBtn(f, 'folder', f, all.filter((b) => b.folder === f).length)));
    col.replaceChildren();
    if (!shown.length) { col.append(all.length ? empty('search', 'Nothing here', q ? 'No bookmarks match your search.' : 'This folder is empty. Drag a bookmark onto it from the list.') : empty('bookmark', 'No bookmarks yet', 'Press Ctrl+D on any page, or add one here.')); return; }
    const rows = el('div', 'rows'); const reorder = folder === null && !ql;
    shown.forEach((b) => { const r = el('div', 'r'); r.draggable = true; r.dataset.url = b.url;
      const grip = el('span', 'grip'); grip.append(icon('grip-vertical', 'i sm')); grip.title = reorder ? 'Drag to reorder' : 'Drag onto a folder'; grip.setAttribute('aria-hidden', 'true');
      const m = el('div', 'main'); const ti = el('div', 'ti'); const a = el('a', null, b.title || b.url); a.href = b.url; ti.append(a); const ur = el('div', 'ur', b.url.replace(/^https?:\/\//, '')); m.append(ti, ur);
      if (b.folder && folder === null) { const p = el('span', 'pill', b.folder); r.append(grip, favPh(b.url), m, p); } else r.append(grip, favPh(b.url), m);
      const acts = el('div', 'acts'); acts.style.opacity = ''; const ib = (n, l, fn) => { const x = el('button', 'ico sm'); x.type = 'button'; x.title = l; x.setAttribute('aria-label', l + ' ' + (b.title || b.url)); x.append(icon(n, 'i xs')); x.onclick = fn; return x; };
      acts.append(ib('pencil', 'Edit', () => editor(b)), ib('trash-2', 'Delete', async () => { r.classList.add('removing'); const copy = { ...b }; await B.bookmarkRemove(b.url); setTimeout(() => { all = all.filter((x) => x.url !== b.url); paint(); }, 170); toast('Bookmark deleted.', '', async () => { await B.bookmarkAdd(copy); load(); }); }));
      r.append(acts); rows.append(r);
      r.ondragstart = (e) => { e.dataTransfer.setData('text/plain', b.url); e.dataTransfer.effectAllowed = 'move'; r.classList.add('dragging'); document.body.classList.add('cur-drag'); };
      r.ondragend = () => { r.classList.remove('dragging'); document.body.classList.remove('cur-drag'); rows.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop')); };
      r.ondragover = (e) => { if (!reorder) return; e.preventDefault(); rows.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop')); r.classList.add('drop'); };
      r.ondrop = async (e) => { if (!reorder) return; e.preventDefault(); const url = e.dataTransfer.getData('text/plain'); if (!url || url === b.url) return; const from = all.findIndex((x) => x.url === url); const [it] = all.splice(from, 1); const to = all.findIndex((x) => x.url === b.url); all.splice(to, 0, it); paint(); persistOrder(); };
    });
    col.append(rows);
  }
  load();
})();
