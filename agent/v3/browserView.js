// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/browserView.js — THE SAMMY BROWSER, SEEN AND DRIVEN FROM THE APP.
//
// What this is, stated exactly: Sammy's browser is a real, separate Chromium
// process with its own profile (agent/v3/browser.js). This module lets the
// dashboard SHOW that browser live and DRIVE it — tabs, address bar, back /
// forward / reload, clicks, scrolling and typing — over the same CDP
// connection the agent uses. The picture in the app is the real page, captured
// from the real tab; a click on the picture is delivered to that page as a real
// pointer event at the same spot.
//
// It is not a second browser and not a re-rendering of extracted text. The
// user and the agent are looking at, and acting on, one and the same tab —
// which is the point: you can watch a mission work and take over mid-way.
//
// The user's own Chrome is never touched from here. This only ever attaches to
// the dedicated instance on Sammy's CDP port.
// ─────────────────────────────────────────────────────────────────────────────

import * as B from './browser.js';
import { cdpAvailable, cdpListTabs, cdpPage, cdpEvaluate, cdpNavigate, cdpBack } from '../computer/cdpAutomation.js';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const ENGINES = {
  duckduckgo: { label: 'DuckDuckGo', url: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}` },
  google: { label: 'Google', url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  bing: { label: 'Bing', url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
  brave: { label: 'Brave Search', url: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}` },
};
const ENGINE_KEY = 'v3-browser-search-engine';

export async function getEngine(storageKey) {
  const v = await getUserStore(storageKey, ENGINE_KEY).catch(() => null);
  return ENGINES[v?.id] ? v.id : 'duckduckgo';
}
export async function setEngine(storageKey, id) {
  if (!ENGINES[id]) return { ok: false, error: 'unknown_engine', known: Object.keys(ENGINES) };
  await setUserStore(storageKey, ENGINE_KEY, { id });
  return { ok: true, engine: id };
}

/**
 * Address bar input → a URL. A thing with a scheme or that looks like a host
 * is an address; anything else is a search. Only http(s) is ever navigated to.
 */
export function resolveAddress(input, engineId = 'duckduckgo') {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, error: 'empty' };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw) && !/^localhost:\d+/i.test(raw) && !/^[\w.-]+:\d+(\/|$)/.test(raw)) {
    return { ok: false, error: 'unsupported_scheme', explain: 'Only http and https pages can be opened here.' };
  }
  if (/^https?:\/\//i.test(raw)) return { ok: true, kind: 'url', url: raw };
  const hostLike = /^(localhost|(\d{1,3}\.){3}\d{1,3}|([a-z0-9-]+\.)+[a-z]{2,})(:\d+)?(\/\S*)?$/i.test(raw) && !/\s/.test(raw);
  if (hostLike) return { ok: true, kind: 'url', url: (/^(localhost|(\d{1,3}\.){3}\d{1,3})/i.test(raw) ? 'http://' : 'https://') + raw };
  return { ok: true, kind: 'search', url: (ENGINES[engineId] || ENGINES.duckduckgo).url(raw), query: raw };
}

// The browser's tab list reports titles HTML-escaped ("World&#39;s"); a tab
// strip is plain text, so they are decoded once here.
const unescapeTitle = (s) => String(s || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function historyState() {
  try {
    const h = await cdpPage('Page.getNavigationHistory');
    return { canBack: h.currentIndex > 0, canForward: h.currentIndex < h.entries.length - 1, entries: h.entries, index: h.currentIndex };
  } catch { return { canBack: false, canForward: false, entries: [], index: 0 }; }
}

/** Everything the browser chrome needs to draw itself. */
export async function state(storageKey) {
  const engine = await getEngine(storageKey);
  const engines = Object.entries(ENGINES).map(([id, e]) => ({ id, label: e.label }));
  if (!(await cdpAvailable())) return { ok: true, open: false, engine, engines, tabs: [] };
  const tabs = await cdpListTabs().catch(() => []);
  let active = tabs.find((t) => t.active) || tabs[0] || null;
  let page = null;
  try {
    page = await cdpEvaluate('() => ({ url: location.href, title: document.title, w: window.innerWidth, h: window.innerHeight, loading: document.readyState !== "complete", secure: location.protocol === "https:" })');
  } catch { /* a tab mid-navigation has no page context for a moment */ }
  if (page && active) active = { ...active, url: page.url, title: page.title || active.title };
  const hist = await historyState();
  const owner = B.listBrowsers().find((b) => b.controllable) || null;
  return {
    ok: true, open: true, engine, engines,
    profile: 'isolated — separate from your own browser',
    tabs: tabs.map((t) => ({ index: t.index, id: t.id, title: unescapeTitle(t.title) || t.url || 'New tab', url: t.url, active: active ? t.id === active.id : false })),
    active: active ? { id: active.id, url: active.url, title: active.title } : null,
    viewport: page ? { width: page.w, height: page.h } : null,
    loading: Boolean(page?.loading), secure: Boolean(page?.secure),
    canBack: hist.canBack, canForward: hist.canForward,
    anyBrowserFound: Boolean(owner),
  };
}

/** One live frame of the active tab, as JPEG. */
export async function frame({ quality = 60 } = {}) {
  if (!(await cdpAvailable())) return { ok: false, error: 'browser_closed' };
  try {
    // A window hidden behind others stops painting, and a capture then waits
    // for a frame that is not coming (measured: 9.7s for one frame, vs ~300ms
    // once the tab is active). Focus emulation keeps the tab rendering as if it
    // were in front, without moving any window on the user's screen.
    await cdpPage('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await cdpPage('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    const r = await cdpPage('Page.captureScreenshot', { format: 'jpeg', quality: Math.min(90, Math.max(20, quality | 0)), optimizeForSpeed: true });
    if (!r?.data) return { ok: false, error: 'no_frame' };
    return { ok: true, jpeg: Buffer.from(r.data, 'base64') };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 120) };
  }
}

const KEYS = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

/** One user action on the browser chrome or the page. */
export async function act(storageKey, a = {}) {
  const type = String(a.type || '');

  if (type === 'open') {
    const o = await B.openBrowser({ storageKey, front: false });
    return o.ok ? { ok: true, opened: true } : o;
  }
  if (type === 'engine') return setEngine(storageKey, String(a.engine || ''));

  if (!(await cdpAvailable())) return { ok: false, error: 'browser_closed', explain: 'Sammy\'s browser is not open.' };

  switch (type) {
    case 'go': {
      const r = resolveAddress(a.input, await getEngine(storageKey));
      if (!r.ok) return r;
      await cdpNavigate(r.url);
      return { ok: true, kind: r.kind, url: r.url };
    }
    case 'back': return cdpBack();
    case 'forward': {
      const h = await historyState();
      if (!h.canForward) return { ok: false, error: 'nothing_forward' };
      await cdpPage('Page.navigateToHistoryEntry', { entryId: h.entries[h.index + 1].id });
      return { ok: true };
    }
    case 'reload': await cdpPage('Page.reload'); return { ok: true };
    case 'stop': await cdpPage('Page.stopLoading'); return { ok: true };
    case 'newTab': {
      const r = a.input ? resolveAddress(a.input, await getEngine(storageKey)) : { ok: true, url: 'about:blank' };
      if (!r.ok) return r;
      await B.newTab(r.url);
      return { ok: true, url: r.url };
    }
    case 'switchTab': { const r = await B.switchTab(String(a.id || '')); return { ok: true, url: r.url, title: r.title }; }
    case 'closeTab': {
      const tabs = await cdpListTabs();
      if (tabs.length <= 1) return { ok: false, error: 'last_tab', explain: 'That is the only tab.' };
      await B.closeTab(a.id || undefined);
      const left = (await cdpListTabs())[0];
      if (left) await B.switchTab(left.id).catch(() => {});
      return { ok: true };
    }
    case 'click': {
      const x = Number(a.x); const y = Number(a.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return { ok: false, error: 'bad_point' };
      const base = { x, y, button: 'left', clickCount: a.double ? 2 : 1 };
      await cdpPage('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdpPage('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
      await cdpPage('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
      return { ok: true };
    }
    case 'scroll': {
      const dy = Math.max(-4000, Math.min(4000, Number(a.dy) || 0));
      const x = Number(a.x) || 100; const y = Number(a.y) || 100;
      await cdpPage('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy });
      return { ok: true };
    }
    case 'text': {
      const t = String(a.text || '').slice(0, 2000);
      if (!t) return { ok: false, error: 'no_text' };
      await cdpPage('Input.insertText', { text: t });
      return { ok: true };
    }
    case 'key': {
      const code = KEYS[a.key];
      if (!code) return { ok: false, error: 'unsupported_key' };
      const ev = { windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, key: a.key, code: a.key };
      await cdpPage('Input.dispatchKeyEvent', { type: 'keyDown', ...ev, ...(a.key === 'Enter' ? { text: '\r' } : {}) });
      await cdpPage('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
      return { ok: true };
    }
    case 'show': return { ok: true, shown: await B.showBrowser(storageKey) };
    default: return { ok: false, error: 'unknown_action' };
  }
}
