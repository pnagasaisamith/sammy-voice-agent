// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/widgets.js — USER-CHOSEN DASHBOARD WIDGETS.
//
// The dashboard's stat/panel layout is fixed (what Sammy can do, right now).
// This is the SEPARATE, user-editable strip: pick which live-data categories
// (weather, crypto, news, cricket, a stock) show up, add/remove any time from
// Settings, each backed by the exact same real API calls agent/v3/liveData.js
// already makes for chat — never a second, decorative data source.
// ─────────────────────────────────────────────────────────────────────────────

import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const STORE_KEY = 'v3-dashboard-widgets';

export const CATALOG = Object.freeze([
  { id: 'weather', label: 'Weather', configurable: 'place', hint: 'Leave blank for your own location' },
  { id: 'crypto', label: 'Crypto prices', configurable: 'query', hint: 'Comma-separated coin ids, e.g. bitcoin,ethereum', default: 'bitcoin,ethereum,solana' },
  { id: 'news', label: 'News headlines', configurable: 'select', hint: 'Pick a topic, or leave general',
    // Real, documented Currents API v1 category values (verified against
    // currentsapi.services/en/docs/search) — "gold" isn't a news category on
    // any provider, so it's offered as a business/markets feed instead of a
    // fabricated one.
    options: [
      { value: '', label: 'General' },
      { value: 'technology', label: 'AI & Technology' },
      { value: 'sports', label: 'Sports' },
      { value: 'business', label: 'Business & Markets' },
      { value: 'politics', label: 'Politics' },
      { value: 'science', label: 'Science' },
      { value: 'world', label: 'World' },
      { value: 'entertainment', label: 'Entertainment' },
    ] },
  { id: 'cricket', label: 'Live cricket', configurable: null },
  { id: 'stock', label: 'A stock price', configurable: 'query', hint: 'Symbol or company name', default: 'AAPL' },
  { id: 'forex', label: 'Currency rate', configurable: 'query', hint: 'BASE/QUOTE, e.g. USD/INR', default: 'USD/INR' },
]);

export async function getWidgets(storageKey) {
  const saved = await getUserStore(storageKey, STORE_KEY).catch(() => null);
  return Array.isArray(saved?.widgets) ? saved.widgets : [];
}

export async function addWidget(storageKey, id, config) {
  const meta = CATALOG.find((w) => w.id === id);
  if (!meta) throw new Error(`unknown widget "${id}"`);
  const widgets = await getWidgets(storageKey);
  const instanceId = `${id}:${Date.now().toString(36)}`;
  widgets.push({ instanceId, id, config: config || meta.default || null, addedAt: new Date().toISOString() });
  await setUserStore(storageKey, STORE_KEY, { widgets });
  return { ok: true, instanceId, widgets };
}

export async function removeWidget(storageKey, instanceId) {
  const widgets = (await getWidgets(storageKey)).filter((w) => w.instanceId !== instanceId);
  await setUserStore(storageKey, STORE_KEY, { widgets });
  return { ok: true, widgets };
}
