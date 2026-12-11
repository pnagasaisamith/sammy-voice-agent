// Instant, local commands for Sammy Browser. Sammy OWNS this browser, so everyday requests ("open Google", "new tab",
// "go back", "close this tab", "search for pizza") run right here in milliseconds: no speech-to-text round trip beyond
// the words themselves, no server, no AI planner. Anything not recognised returns null and goes on to the instant lane
// and then the planner exactly as before. Used by typed input and by Hey Sammy alike (browser-shell.js run()).
(() => {
  const SITES = {
    google: 'https://www.google.com', youtube: 'https://www.youtube.com', gmail: 'https://mail.google.com', 'google mail': 'https://mail.google.com',
    'google maps': 'https://maps.google.com', maps: 'https://maps.google.com', 'google drive': 'https://drive.google.com', drive: 'https://drive.google.com',
    'google docs': 'https://docs.google.com', docs: 'https://docs.google.com', 'google sheets': 'https://sheets.google.com', 'google calendar': 'https://calendar.google.com', calendar: 'https://calendar.google.com',
    'google meet': 'https://meet.google.com', meet: 'https://meet.google.com', 'google translate': 'https://translate.google.com', translate: 'https://translate.google.com',
    wikipedia: 'https://www.wikipedia.org', github: 'https://github.com', 'stack overflow': 'https://stackoverflow.com', stackoverflow: 'https://stackoverflow.com',
    chatgpt: 'https://chatgpt.com', claude: 'https://claude.ai', gemini: 'https://gemini.google.com', perplexity: 'https://www.perplexity.ai',
    whatsapp: 'https://web.whatsapp.com', 'whatsapp web': 'https://web.whatsapp.com', telegram: 'https://web.telegram.org', instagram: 'https://www.instagram.com',
    facebook: 'https://www.facebook.com', twitter: 'https://x.com', x: 'https://x.com', linkedin: 'https://www.linkedin.com', reddit: 'https://www.reddit.com',
    netflix: 'https://www.netflix.com', 'prime video': 'https://www.primevideo.com', hotstar: 'https://www.hotstar.com', spotify: 'https://open.spotify.com',
    amazon: 'https://www.amazon.in', flipkart: 'https://www.flipkart.com', outlook: 'https://outlook.live.com', 'microsoft teams': 'https://teams.microsoft.com', teams: 'https://teams.microsoft.com',
    notion: 'https://www.notion.so', figma: 'https://www.figma.com', canva: 'https://www.canva.com', vercel: 'https://vercel.com', npm: 'https://www.npmjs.com',
    '21st dev': 'https://21st.dev', '21st': 'https://21st.dev', 'twenty first dev': 'https://21st.dev', pinterest: 'https://www.pinterest.com', zoom: 'https://zoom.us', bing: 'https://www.bing.com', duckduckgo: 'https://duckduckgo.com',
  };
  const SEARCH = { google: 'https://www.google.com/search?q=', youtube: 'https://www.youtube.com/results?search_query=', wikipedia: 'https://en.wikipedia.org/w/index.php?search=', amazon: 'https://www.amazon.in/s?k=', bing: 'https://www.bing.com/search?q=', github: 'https://github.com/search?q=', maps: 'https://www.google.com/maps/search/' };
  const PAGES = { settings: 'settings', setting: 'settings', history: 'history', bookmarks: 'bookmarks', bookmark: 'bookmarks', profiles: 'profiles', profile: 'profiles' };

  const clean = (t) => String(t || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9.\/:+ -]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^(?:please|hey|ok|okay|can you|could you|would you|will you|just|sammy|now)\s+/g, '').replace(/^(?:please|can you|could you|just)\s+/g, '').replace(/\s+(?:please|for me|now|quickly|fast)$/g, '').trim();

  /** Pure: text -> an intent object, or null when this is not a local command. */
  function parse(text) {
    const t = clean(text); if (!t) return null;
    let m;
    // ── tabs & navigation ──
    if (/^(?:open |create |make |start )?(?:a )?new tab$/.test(t)) return { do: 'newtab' };
    if (/^(?:close|shut) (?:this |the current |current )?tab$/.test(t) || t === 'close tab') return { do: 'closetab' };
    if (/^(?:reopen|restore|bring back) (?:the )?(?:last |closed )?(?:closed )?tab$/.test(t)) return { do: 'reopen' };
    if (/^(?:next|right) tab$|^switch tab$|^go to (?:the )?next tab$/.test(t)) return { do: 'tabstep', n: 1 };
    if (/^(?:previous|prev|last|left) tab$|^go to (?:the )?previous tab$/.test(t)) return { do: 'tabstep', n: -1 };
    if ((m = t.match(/^(?:go to |switch to |show |open )?tab (?:number )?(\d{1,2})$/))) return { do: 'tabnum', n: Number(m[1]) };
    if ((m = t.match(/^(?:switch to|go to|show) (?:the )?(.+?) tab$/)) && !/^(?:next|previous|prev|last|new)$/.test(m[1])) return { do: 'tabtitle', q: m[1] };
    if (/^(?:go )?back$|^go back(?: a page)?$|^previous page$/.test(t)) return { do: 'nav', what: 'back' };
    if (/^(?:go )?forward$|^go forward$|^next page$/.test(t)) return { do: 'nav', what: 'forward' };
    if (/^(?:reload|refresh)(?: (?:this |the )?page)?$/.test(t)) return { do: 'nav', what: 'reload' };
    if (/^(?:stop loading|stop the page)$/.test(t)) return { do: 'nav', what: 'stop' };
    if (/^(?:go )?home$|^go to (?:the )?home ?page$|^home page$/.test(t)) return { do: 'nav', what: 'home' };
    if (/^(?:bookmark|star|save) (?:this )?(?:page|tab|site)$|^bookmark this$/.test(t)) return { do: 'bookmark' };
    if (/^(?:open|show|toggle) (?:the )?(?:sammy )?(?:side ?bar|panel|chat)$|^open sammy$/.test(t)) return { do: 'panel', open: true };
    if (/^(?:close|hide) (?:the )?(?:sammy )?(?:side ?bar|panel|chat)$|^close sammy$/.test(t)) return { do: 'panel', open: false };
    if ((m = t.match(/^(?:open|show|go to) (?:the |my )?(settings?|history|bookmarks?|profiles?)(?: page)?$/))) return { do: 'page', which: PAGES[m[1]] };
    if (/^(?:open|show) (?:the |my )?(?:tasks|task list|all tasks)$/.test(t)) return { do: 'tasks' };
    // ── search ──
    if ((m = t.match(/^(?:search|google|look up|lookup|search for|search up)\s+(?:for\s+)?(.+?)(?:\s+(?:on|in)\s+(google|youtube|wikipedia|amazon|bing|github|maps))?$/)) && m[1] && !/^(?:on|in)$/.test(m[1])) {
      let q = m[1], where = m[2] || 'google';
      const lead = q.match(/^(youtube|wikipedia|amazon|bing|github)\s+(?:for\s+)?(.+)$/); if (lead && !m[2]) { where = lead[1]; q = lead[2]; }
      return { do: 'url', url: SEARCH[where] + encodeURIComponent(q), label: `Searching ${where === 'google' ? '' : where + ' '}for “${q}”`, newTab: true };
    }
    // ── open a site / address ──
    if ((m = t.match(/^(?:open|go to|goto|launch|visit|take me to|show me|navigate to|load)\s+(.+)$/))) {
      let x = m[1].replace(/\s+(?:website|web site|site|page|app|webpage|homepage|home page|dot com)$/g, '').trim();
      let newTab = true;
      if (/\s+(?:here|in this tab|in the same tab|in current tab|in the current tab)$/.test(x)) { newTab = false; x = x.replace(/\s+(?:here|in this tab|in the same tab|in current tab|in the current tab)$/, ''); }
      x = x.replace(/\s+in (?:a |the )?new tab$/, '').replace(/^(?:the|my)\s+/, '').trim();
      if (SITES[x]) return { do: 'url', url: SITES[x], label: 'Opening ' + x.replace(/\b\w/g, (c) => c.toUpperCase()), newTab };
      if (/^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|in|org|net|io|dev|ai|app|co|edu|gov|tv|me|xyz)(?:\/\S*)?$/.test(x.replace(/\s+dot\s+/g, '.'))) {
        const u = x.replace(/\s+dot\s+/g, '.'); return { do: 'url', url: /^https?:/.test(u) ? u : 'https://' + u, label: 'Opening ' + u.replace(/^https?:\/\//, ''), newTab };
      }
      if (PAGES[x]) return { do: 'page', which: PAGES[x] };
    }
    return null;
  }

  /** Run an intent. Returns { ok, message }. Needs window.shell and the shell's state. */
  async function run(text, ctx = {}) {
    const it = parse(text); if (!it) return null;
    const sh = window.shell; const st = ctx.state || { tabs: [], active: null };
    const ids = st.tabs.map((x) => x.id); const i = ids.indexOf(st.active);
    switch (it.do) {
      case 'newtab': await sh.newTab(); return { ok: true, message: 'New tab.' };
      case 'closetab': if (st.active != null) await sh.close(st.active); return { ok: true, message: 'Closed the tab.' };
      case 'reopen': await sh.reopen(); return { ok: true, message: 'Reopened the last closed tab.' };
      case 'tabstep': if (ids.length < 2) return { ok: false, message: 'There is only one tab.' }; await sh.select(ids[(i + it.n + ids.length) % ids.length]); return { ok: true, message: 'Switched tab.' };
      case 'tabnum': { const id = ids[it.n - 1]; if (id == null) return { ok: false, message: `There is no tab ${it.n}.` }; await sh.select(id); return { ok: true, message: `Tab ${it.n}.` }; }
      case 'tabtitle': { const q = it.q; const hit = st.tabs.find((x) => (x.title + ' ' + x.url).toLowerCase().includes(q)); if (!hit) return null; await sh.select(hit.id); return { ok: true, message: `Switched to ${hit.title.slice(0, 40)}.` }; }
      case 'nav': await sh.nav(it.what); return { ok: true, message: { back: 'Back.', forward: 'Forward.', reload: 'Reloading.', stop: 'Stopped.', home: 'Home.' }[it.what] };
      case 'bookmark': { const on = await sh.bookmark(); return { ok: true, message: on ? 'Bookmarked this page.' : 'Removed the bookmark.' }; }
      case 'panel': await sh.panel(it.open); return { ok: true, message: it.open ? 'Sidebar open.' : 'Sidebar closed.' };
      case 'page': await sh.openPage(it.which); return { ok: true, message: `Opening ${it.which}.` };
      case 'tasks': await sh.panel(true); document.getElementById('tasksBtn')?.click(); return { ok: true, message: 'Here is everything Sammy is doing.' };
      case 'url': { const blank = (st.tabs.find((x) => x.id === st.active)?.url || '').match(/^$|about:blank|newtab\.html/); if (it.newTab && !blank) await sh.newTab(it.url); else await sh.go(it.url); return { ok: true, message: it.label + '.' }; }
    }
    return null;
  }
  window.sammyIntents = { parse, run };
})();
