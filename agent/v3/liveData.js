// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/liveData.js — LIVE FACTS, WITHOUT GOING TO THE BROWSER FOR THEM.
//
// ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
//
// live/liveData.js already has real, working, cached sources for weather,
// location, cricket, crypto, stocks, forex and news — genuine APIs
// (Open-Meteo, ip-api, SportMonks, CoinGecko), not guesses. Before this file,
// the v3 loop had no way to reach any of it: asked "what's the India score",
// it would fall back to research_topic — a live web SEARCH for something a
// direct, cached API call already answers in under a second, and less
// reliably (a search result can be stale, an ad, or simply wrong about a
// live score).
//
// ── THE HONESTY RULE THIS ENFORCES ──────────────────────────────────────────
//
// getCricket() (and the rest) already returns null on a genuine "nothing is
// happening" — that is correct and this file does not relax it. What it fixes
// is the OTHER failure: a tool that exists but was never reachable is
// indistinguishable, from the model's point of view, from "no live data
// exists" — so a model that has never been given a real path to the live
// score has no way to avoid guessing or refusing. Wiring the real source in
// is what turns "I don't have a live score tool" into an actual live score
// when one exists, and an honest "no live match right now" when it does not.
// ─────────────────────────────────────────────────────────────────────────────

import {
  locationFromIP, geocodeCity, getWeather, getForecastTomorrow, getAirQuality,
  getCrypto, getStock, getForex, getNews, getSports, getCricket,
} from '../../live/liveData.js';

// Currency words people (and models) actually use -> ISO code. Data, extend freely.
const CURRENCY_WORDS = {
  usd: 'USD', dollar: 'USD', dollars: 'USD', '$': 'USD', buck: 'USD', bucks: 'USD',
  inr: 'INR', rupee: 'INR', rupees: 'INR', rs: 'INR', '₹': 'INR', rupaye: 'INR', rupiya: 'INR',
  eur: 'EUR', euro: 'EUR', euros: 'EUR', '€': 'EUR', gbp: 'GBP', pound: 'GBP', pounds: 'GBP', '£': 'GBP',
  jpy: 'JPY', yen: 'JPY', aed: 'AED', dirham: 'AED', dirhams: 'AED', sar: 'SAR', riyal: 'SAR', riyals: 'SAR',
  cad: 'CAD', aud: 'AUD', sgd: 'SGD', cny: 'CNY', yuan: 'CNY', rmb: 'CNY', chf: 'CHF', franc: 'CHF',
  pkr: 'PKR', bdt: 'BDT', taka: 'BDT', lkr: 'LKR', npr: 'NPR', myr: 'MYR', ringgit: 'MYR', thb: 'THB', baht: 'THB',
  krw: 'KRW', won: 'KRW', rub: 'RUB', ruble: 'RUB', rubles: 'RUB', kwd: 'KWD', qar: 'QAR', omr: 'OMR', bhd: 'BHD',
};
/** "USD to INR", "usd/inr", "dollars in rupees", "1 euro rupees", "INR" -> [base, quote]. Unknown pieces default to USD -> INR. */
// Ticker symbols and common names → CoinGecko ids (the price API only knows ids). Unknown words pass through lower-cased.
const COIN_IDS = { btc: 'bitcoin', xbt: 'bitcoin', eth: 'ethereum', ether: 'ethereum', sol: 'solana', doge: 'dogecoin', xrp: 'ripple', bnb: 'binancecoin',
  ada: 'cardano', usdt: 'tether', usdc: 'usd-coin', matic: 'matic-network', polygon: 'matic-network', ltc: 'litecoin', trx: 'tron', dot: 'polkadot',
  shib: 'shiba-inu', avax: 'avalanche-2', link: 'chainlink', ton: 'the-open-network', pepe: 'pepe' };
const NOT_COINS = new Set(['inr', 'usd', 'rupee', 'rupees', 'dollar', 'dollars', 'price', 'rate', 'today', 'now', 'in', 'to', 'of', 'the', 'and', 'crypto', 'coin', 'value', 'ka', 'kya', 'kitna', 'hai']);
export function coinIds(query) {
  const words = String(query || '').toLowerCase().split(/[\s,/]+/).filter((w) => w && !NOT_COINS.has(w));
  const ids = [...new Set(words.map((w) => COIN_IDS[w] || w))];
  return ids.length ? ids.join(',') : 'bitcoin,ethereum,solana';
}

const COIN_NAMES = new Set([...Object.keys(COIN_IDS), ...Object.values(COIN_IDS), 'bitcoin', 'ethereum', 'solana', 'dogecoin', 'cardano', 'litecoin']);
/** True when a query names a known cryptocurrency ("BTC to USD", "ethereum price"). */
export function namesCoin(query) {
  return String(query || '').toLowerCase().split(/[\s,/]+/).some((w) => COIN_NAMES.has(w));
}

export function parseCurrencyPair(text) {
  const found = [];
  for (const tok of String(text || '').toLowerCase().split(/[^a-z$₹€£]+|(?=[$₹€£])/).filter(Boolean)) {
    const code = CURRENCY_WORDS[tok];
    if (code && found[found.length - 1] !== code) found.push(code);
  }
  if (found.length >= 2) return [found[0], found[1]];
  if (found.length === 1) return found[0] === 'INR' ? ['USD', 'INR'] : [found[0], 'INR'];
  const codes = String(text || '').toUpperCase().match(/\b[A-Z]{3}\b/g) || [];
  return [codes[0] || 'USD', codes[1] || 'INR'];
}

/**
 * @param {object} o
 * @param {string} o.kind  'location' | 'weather' | 'cricket' | 'crypto' | 'stock' | 'forex' | 'news' | 'sports'
 * @param {string} [o.place]   a named place — resolved via geocoding, NOT the caller's IP
 * @param {string} [o.query]   symbol/name for stock, coin ids for crypto, base/quote for forex
 * @param {string} [o.ip]      the requester's IP, for IP-based location (never a model input)
 */
export async function getLiveData(o = {}) {
  let kind = String(o.kind || '').toLowerCase();
  // Found live: the model asked forex for "BTC to USD"; forex knows no BTC, parsed it as USD→INR and returned the rupee rate as
  // a success, so the answer quoted a made-up bitcoin price. A query naming a coin is a crypto query whatever kind was asked.
  if ((kind === 'forex' || kind === 'stock') && namesCoin(o.query)) kind = 'crypto';

  // Resolve WHERE this is about: a named place if one was given (the user
  // asking about somewhere they are not), otherwise the requester's own IP.
  async function resolveLoc() {
    if (o.place) {
      const g = await geocodeCity(o.place).catch(() => null);
      if (!g) return { ok: false, error: `could not find a place called "${o.place}"` };
      return { ok: true, loc: g, source: 'named place' };
    }
    const l = await locationFromIP(o.ip || '').catch(() => null);
    if (!l) return { ok: false, error: 'could not resolve a location from the network' };
    return { ok: true, loc: l, source: 'your network location' };
  }

  switch (kind) {
    case 'location': {
      const r = await resolveLoc();
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, kind, ...r.loc, resolvedFrom: r.source };
    }

    case 'weather': {
      const r = await resolveLoc();
      if (!r.ok) return { ok: false, error: r.error };
      const [now, tomorrow, air] = await Promise.all([
        getWeather(r.loc).catch(() => null),
        getForecastTomorrow(r.loc).catch(() => null),
        getAirQuality(r.loc).catch(() => null),
      ]);
      if (!now) return { ok: false, error: 'the weather service did not answer', place: r.loc.city };
      return { ok: true, kind, place: r.loc.city, country: r.loc.country, resolvedFrom: r.source, now, tomorrow, airQuality: air };
    }

    case 'cricket': {
      const m = await getCricket().catch(() => null);
      if (!m || !m.length) {
        // A GENUINE null. Never dressed up as a match — that is the exact
        // failure mode this file exists to prevent, just pointed the other way.
        return { ok: true, kind, live: false, matches: [], note: 'no live or nearby cricket match right now' };
      }
      const anyLive = m.some((x) => x.live);
      return { ok: true, kind, live: anyLive, matches: m,
        note: anyLive ? `${m.length} live match(es)` : `no live match — showing ${m.length} nearby fixture(s)` };
    }

    case 'sports': {
      const s = await getSports(o.query).catch(() => null);
      if (!s) return { ok: true, kind, events: [], note: 'no sports data available for that' };
      return { ok: true, kind, ...s };
    }

    case 'crypto': {
      const ids = coinIds(o.query);
      const c = await getCrypto(ids).catch(() => null);
      if (!c) return { ok: false, error: 'the crypto price service did not answer' };
      // Found live: query "BTC" came back ok with an EMPTY list; the model retried nine times, then guessed a price 60% too high.
      if (!c.length) return { ok: false, error: `no price found for "${o.query}" — use coin names like bitcoin, ethereum, solana` };
      return { ok: true, kind, prices: c, note: c.map((p) => `${p.id}: $${p.usd} = ₹${p.inr}${p.change24h != null ? ` (${p.change24h}% 24h)` : ''}`).join('; ') };
    }

    case 'stock': {
      if (!o.query) return { ok: false, error: 'no symbol or company name given' };
      const s = await getStock(o.query).catch(() => null);
      if (!s) return { ok: false, error: `could not find live data for "${o.query}"` };
      return { ok: true, kind, ...s };
    }

    case 'forex': {
      const [base, q] = parseCurrencyPair(o.query || [o.base, o.quote].filter(Boolean).join(' to ') || 'USD/INR');
      const f = await getForex(base || 'USD', [q]).catch(() => null);
      if (!f) return { ok: false, error: 'the currency service did not answer' };
      // BUG (found in audit, 2026-08-27): the dashboard widget reads flat
      // `rate`/`pair` fields that never existed on this response — getForex()
      // returns `rates: { [quote]: value }`, so the Currency widget always
      // rendered a bare "—" even though this call succeeded with real data.
      // Added alongside `rates`, not instead of it — the mission tool call
      // (research/live_data) still gets the original shape too.
      return { ok: true, kind, ...f, rate: f.rates?.[q] ?? null, pair: `${f.base || base}/${q}` };
    }

    case 'news': {
      const r = await resolveLoc().catch(() => ({ ok: false }));
      const cc = r.ok ? r.loc.countryCode : 'IN';
      // o.category lets a user pick what they actually want to see (AI/tech,
      // sports, business, politics...) instead of one generic country feed —
      // dashboard widgets and chat both go through this same real path.
      const n = await getNews(cc, o.category).catch(() => null);
      if (!n || !n.length) return { ok: true, kind, headlines: [], note: 'no current headlines available' };
      return { ok: true, kind, country: cc, category: o.category || null, headlines: n.slice(0, 10) };
    }

    default:
      return { ok: false, error: `unknown kind "${kind}" — use location, weather, cricket, sports, crypto, stock, forex or news` };
  }
}
