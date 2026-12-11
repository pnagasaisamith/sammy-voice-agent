// Extensions: what is loaded from the extensions folder, with its real manifest details. Enabling/removing is not built yet and says so.
(async () => {
  const { B, el, icon, boot, side, toast, offline, empty } = SP;
  await boot(); side('extensions');
  const list = document.getElementById('list'), sub = document.getElementById('sub');
  const open = el('button', 'btn secondary', 'Open extensions folder'); open.type = 'button'; open.prepend(icon('folder-open', 'i xs')); document.getElementById('topActions').append(open);
  if (!B) { offline(document.querySelector('.head')); list.append(empty('puzzle', 'No extensions to show', 'Extensions appear here once this page is opened in Sammy Browser.')); open.disabled = true; return; }
  open.onclick = () => B.extensionsFolder();
  let exts = []; try { exts = await B.extensions(); } catch { exts = []; }
  const PERM = { tabs: 'Read your tabs', storage: 'Store data', activeTab: 'The tab you are on', cookies: 'Cookies', webRequest: 'See network requests', declarativeNetRequest: 'Block content', scripting: 'Run scripts on pages', history: 'Browsing history', bookmarks: 'Bookmarks', downloads: 'Downloads', notifications: 'Show notifications', clipboardWrite: 'Write to clipboard', contextMenus: 'Add menu items', alarms: 'Timers', identity: 'Account identity' };
  sub.textContent = exts.length ? `${exts.length} extension${exts.length === 1 ? '' : 's'} loaded. Sammy Browser supports a subset of Chrome extension features.` : 'Chrome extensions loaded from the extensions folder.';
  if (!exts.length) { const e = empty('puzzle', 'No extensions loaded', 'Put an unpacked Chrome extension folder in the extensions folder and restart Sammy Browser.'); const b = el('button', 'btn secondary', 'Open extensions folder'); b.type = 'button'; b.onclick = () => B.extensionsFolder(); e.append(b); list.append(e); }
  const cards = el('div', 'rows'); cards.style.gap = '0';
  for (const x of exts) {
    const r = el('div', 'r ext'); const ic = el('span', 'eico'); if (x.icon) { const im = el('img'); im.alt = ''; im.src = x.icon; im.onerror = () => { im.remove(); ic.append(icon('puzzle', 'i lg')); }; ic.append(im); } else ic.append(icon('puzzle', 'i lg'));
    const m = el('div'); const h = el('h3', null, x.name || 'Unnamed extension'); if (x.version) h.append(el('span', 'pill', 'v' + x.version)); h.append(x.error ? el('span', 'pill bad', 'Failed to load') : el('span', 'pill ok', 'Loaded')); m.append(h);
    m.append(el('p', null, x.error ? x.error : (x.description || 'No description provided by the extension.')));
    const perms = [...(x.permissions || []), ...((x.hostPermissions || []).length ? [`Sites: ${x.hostPermissions.slice(0, 2).join(', ')}${x.hostPermissions.length > 2 ? ` +${x.hostPermissions.length - 2}` : ''}`] : [])];
    if (perms.length) { const p = el('div', 'perms'); for (const k of perms.slice(0, 10)) { const pl = el('span', 'pill', PERM[k] || k); pl.title = k; p.append(pl); } m.append(p); } else if (!x.error) m.append(el('div', 'perms')).append(el('span', 'pill', 'Requests no special permissions'));
    const side2 = el('div', 'row'); side2.style.cssText = 'flex-direction:column;align-items:flex-end;gap:8px';
    const sw = el('label', 'switch'); const inp = el('input'); inp.type = 'checkbox'; inp.checked = !x.error; inp.disabled = true; inp.setAttribute('aria-label', 'Enabled: ' + (x.name || 'extension')); sw.append(inp, el('span', 'track')); sw.title = 'Turning extensions on and off is not built yet. Remove the folder and restart to disable one.';
    const rev = el('button', 'btn ghost sm', 'Show folder'); rev.type = 'button'; rev.prepend(icon('folder-open', 'i xs')); rev.onclick = () => B.extensionReveal(x.id); rev.title = x.path || '';
    side2.append(sw, rev); r.append(ic, m, side2); cards.append(r);
  }
  if (exts.length) { list.append(cards); const n = el('div', 'note'); n.append(el('b', null, 'Not built yet: '), document.createTextNode('turning an extension off, configuring it, or removing it from here. To disable or remove one today, take its folder out of the extensions folder and restart Sammy Browser.')); list.append(n); }
})();
