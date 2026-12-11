// ─────────────────────────────────────────────────────────────────────────────
// liveData.js — one shared, cached live-data layer for ALL users.
//
// THE LAW (per spec): no user request ever triggers a direct API call. Every read
// hits a SHARED cache keyed by location / country / global. Cache entries refresh
// on a TTL in the background; a stale entry is served instantly while it refreshes.
// This is what lets 1000s of users share the free tiers without hitting limits.
//
// Sources: Open-Meteo (weather, keyless) · CoinGecko (crypto, keyless) ·
//          ip-api.com (IP geolocation, keyless) · Currents (news, KEY) ·
//          API-Sports (sports, KEY). Keyed sources no-op cleanly until their key exists.
// ─────────────────────────────────────────────────────────────────────────────
import fetch from 'node-fetch';

// ── the ONE reusable cache-check-refresh helper ──────────────────────────────
// cached(key, ttlMs, fetcher):
//   • fresh hit  → return it, no network.
//   • stale hit  → return the stale value NOW, refresh in the background (once).
//   • cold miss  → fetch once, cache, return (the only time a request waits).
const _store = new Map(); // key → { data, at, refreshing }
// A null result (fetcher returned no data, or a transient bad-shape response)
// must NOT be cached as "fresh" for the full positive TTL — that was a real
// bug (2026-07-24 audit): a cold miss stored {data:null} and the fresh-check
// had no null guard, so e.g. a transient geocode miss made a real city
// ungeocodable for 24h, and a blipped weather/forex call blocked retry for
// the whole 20-30min window even after the API recovered. Cap negative
// entries at a short TTL so recovery is near-immediate while still absorbing a
// burst of identical failing lookups. (The stale-serve branch below always
// guarded `data != null`, so null-serving was never intended — this makes the
// fresh branch consistent with that.)
const NEG_TTL_MS = 60_000;
// Exported (2026-07-12) so live/sports.js can reuse the exact same shared-
// cache-across-all-users mechanism instead of a second, divergent copy of
// this logic — "one shared cache, THE LAW" per the file header above.
export async function cached(key, ttlMs, fetcher) {
  const hit = _store.get(key);
  if (hit) {
    const effTtl = hit.data == null ? Math.min(ttlMs, NEG_TTL_MS) : ttlMs;
    if (Date.now() - hit.at < effTtl) return hit.data;              // fresh (null only briefly)
    if (hit.data != null) {                                         // stale non-null → serve + bg refresh
      if (!hit.refreshing) {
        hit.refreshing = true;
        Promise.resolve().then(fetcher)
          .then((d) => { if (d != null) _store.set(key, { data: d, at: Date.now(), refreshing: false }); else hit.refreshing = false; })
          .catch(() => { hit.refreshing = false; });
      }
      return hit.data;
    }
    // else: a null entry past its short negative-TTL → fall through and re-fetch
  }
  try { const d = await fetcher(); _store.set(key, { data: d, at: Date.now(), refreshing: false }); return d; } // cold
  catch { return null; }
}
// Let a background timer keep a key warm without any user request.
export function warmKey(key, ttlMs, fetcher) { cached(key, 0, fetcher).catch(() => {}); }

/**
 * Does this key already hold a value? — WITHOUT fetching anything.
 *
 * The distinction matters because cached() blocks only on the COLD branch: once
 * a key holds a non-null value it is served instantly forever after, stale or
 * not. So "is it warm" is the question that predicts whether a caller is about
 * to wait, and there was no way to ask it. core/worldState.js needs it both to
 * report its own warmth honestly and to avoid stalling a request on a key that
 * has never been filled.
 *
 * Returns true only for a real value — a cached null is "we looked and there
 * was nothing", which is a legitimate answer but not a warm one.
 */
export function peek(key) {
  const hit = _store.get(key);
  return !!(hit && hit.data != null);
}

const j = async (url, opts = {}) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Sammy/1.0' }, ...opts });
  if (!r.ok) throw new Error(`http_${r.status}`);
  return r.json();
};

// ── 1. LOCATION (IP fallback; browser geolocation is done client-side) ───────
// Keyed by IP so the same network shares one lookup. ~45 req/min free — plenty.
export async function locationFromIP(ip) {
  const key = `loc:${ip || 'self'}`;
  return cached(key, 6 * 60 * 60_000, async () => { // 6h — an IP's city rarely moves
    const q = ip && ip !== '?' && !/^(127\.|::1|10\.|192\.168\.|172\.)/.test(ip) ? ip : '';
    const d = await j(`http://ip-api.com/json/${q}?fields=status,city,country,countryCode,lat,lon`);
    if (d?.status !== 'success') return null;
    return { city: d.city, country: d.country, countryCode: d.countryCode, lat: d.lat, long: d.lon };
  });
}

// ── 2. WEATHER — Open-Meteo, keyless. Cache by rounded coords (nearby users share) ──
const WMO = { 0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm w/ hail', 99: 'Thunderstorm w/ hail' };
// Turn a city NAME the user typed ("Tenali", "Varanasi") into {lat,long,city,country}
// via Open-Meteo's free keyless geocoder — so a chat mention like "I'm in X now"
// can actually move the user's live weather/news, not just their stored profile city.
// Optional { countryCode } filters ambiguous names ("Tenali" exists in Belarus AND
// Andhra Pradesh) to the right country. Open-Meteo's geocoder supports the
// &countryCode= param natively (verified live 2026-07-07). If the filtered lookup
// finds nothing (bad hint), we fall back to the unfiltered result rather than fail.
export async function geocodeCity(name, { countryCode } = {}) {
  const q = String(name || '').trim();
  if (!q) return null;
  const cc = String(countryCode || '').trim().toUpperCase();
  const lookup = (filter) => cached(`geocode:${q.toLowerCase()}${filter ? `:${filter}` : ''}`, 24 * 3600_000, async () => {
    const d = await j(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=5${filter ? `&countryCode=${filter}` : ''}`);
    const r = d?.results?.[0];
    if (!r) return null;
    return { lat: r.latitude, long: r.longitude, city: r.name, country: r.country || '', countryCode: r.country_code || '', admin1: r.admin1 || '' };
  });
  if (cc) { const hit = await lookup(cc); if (hit) return hit; }
  return lookup('');
}

// Compass direction from a degree bearing — Open-Meteo only gives degrees,
// not a 16-point name like wttr.in does; matching that same human-readable
// shape here so both weather sources look the same to a caller.
const COMPASS_16 = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
function compassOf(deg) {
  if (deg == null) return null;
  return COMPASS_16[Math.round((deg % 360) / 22.5) % 16];
}

export async function getWeather({ lat, long } = {}) {
  if (lat == null || long == null) return null;
  const rlat = Math.round(lat * 100) / 100, rlong = Math.round(long * 100) / 100; // 2dp = shared cell
  return cached(`wx:${rlat},${rlong}`, 20 * 60_000, async () => {
    // Extended (2026-07-23) — daily high/low, sunrise/sunset, UV max, and
    // rain probability added to the SAME request (Open-Meteo's forecast
    // endpoint bundles current+daily in one call, no extra network cost or
    // API key), matching the richer shape live/weather.js's wttr.in path
    // already returns. Field names verified against a real live response
    // before writing this, not guessed.
    // Hourly wind/rain/humidity ADDED (2026-08-28) for the dashboard's
    // sparkline cards — same request, no extra network call or API key,
    // exactly like the daily fields added 2026-07-23. Real hour-by-hour
    // numbers, not an interpolated or fabricated curve.
    const d = await j(`https://api.open-meteo.com/v1/forecast?latitude=${rlat}&longitude=${rlong}` +
      `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,relative_humidity_2m,surface_pressure,uv_index` +
      `&hourly=wind_speed_10m,precipitation_probability,relative_humidity_2m` +
      `&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_probability_max&timezone=auto&forecast_days=1`);
    const c = d?.current; if (!c) return null;
    // Daily arrays are timezone='auto' so index 0 is always "today" at the
    // queried location, not UTC-today — correct even close to local midnight.
    const dayIdx = 0;
    const h = d?.hourly;
    return {
      temp: Math.round(c.temperature_2m),
      feels: Math.round(c.apparent_temperature ?? c.temperature_2m),
      desc: WMO[c.weather_code] || 'Clear',
      wind: Math.round(c.wind_speed_10m),
      windDir: compassOf(c.wind_direction_10m),
      humidity: c.relative_humidity_2m != null ? Math.round(c.relative_humidity_2m) : null,
      pressure: c.surface_pressure != null ? Math.round(c.surface_pressure) : null,
      uvIndex: c.uv_index != null ? Math.round(c.uv_index) : null,
      high: d?.daily?.temperature_2m_max?.[dayIdx] != null ? Math.round(d.daily.temperature_2m_max[dayIdx]) : null,
      low: d?.daily?.temperature_2m_min?.[dayIdx] != null ? Math.round(d.daily.temperature_2m_min[dayIdx]) : null,
      sunrise: d?.daily?.sunrise?.[dayIdx]?.split('T')[1] || null,
      sunset: d?.daily?.sunset?.[dayIdx]?.split('T')[1] || null,
      rainChancePct: d?.daily?.precipitation_probability_max?.[dayIdx] ?? null,
      // 24 real hourly points for today, timezone='auto' so index 0 is local
      // midnight — the dashboard draws these as sparklines, never a guess.
      hourly: Array.isArray(h?.time) ? {
        time: h.time.slice(0, 24),
        wind: (h.wind_speed_10m || []).slice(0, 24),
        rainChance: (h.precipitation_probability || []).slice(0, 24),
        humidity: (h.relative_humidity_2m || []).slice(0, 24),
      } : null,
    };
  });
}

// PAST weather (keyless, Open-Meteo's separate archive API — the forecast
// endpoint above only carries a rolling recent window, not arbitrary history).
// "what was the weather last Tuesday" needs a REAL lookup, not a guess from
// today's numbers — verified live (2026-07-22) against Delhi's actual past week.
export async function getWeatherHistory({ lat, long } = {}, daysBack = 7) {
  if (lat == null || long == null) return null;
  const rlat = Math.round(lat * 100) / 100, rlong = Math.round(long * 100) / 100;
  const days = Math.max(1, Math.min(daysBack, 92)); // archive API's free tier is happy well past this, capped for sane replies
  const end = new Date(); const start = new Date(+end - days * 86400000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return cached(`wx:hist:${rlat},${rlong}:${days}`, 6 * 3600_000, async () => {
    const d = await j(`https://archive-api.open-meteo.com/v1/archive?latitude=${rlat}&longitude=${rlong}&start_date=${fmt(start)}&end_date=${fmt(end)}&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto`);
    const daily = d?.daily; if (!daily?.time?.length) return null;
    return daily.time.map((date, i) => ({
      date, max: Math.round(daily.temperature_2m_max[i]), min: Math.round(daily.temperature_2m_min[i]),
      desc: WMO[daily.weather_code[i]] || 'Clear',
    }));
  });
}

// Tomorrow's forecast (keyless, same Open-Meteo call, just daily params instead
// of current). Real "tomorrow?" follow-up needs this — without it, Sammy would
// have to honestly decline every "what about tomorrow" weather follow-up.
export async function getForecastTomorrow({ lat, long } = {}) {
  if (lat == null || long == null) return null;
  const rlat = Math.round(lat * 100) / 100, rlong = Math.round(long * 100) / 100;
  return cached(`wx:fc:${rlat},${rlong}`, 60 * 60_000, async () => {
    const d = await j(`https://api.open-meteo.com/v1/forecast?latitude=${rlat}&longitude=${rlong}&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max&forecast_days=2&timezone=auto`);
    const daily = d?.daily; if (!daily?.time?.[1]) return null;
    return {
      date: daily.time[1],
      max: Math.round(daily.temperature_2m_max[1]),
      min: Math.round(daily.temperature_2m_min[1]),
      desc: WMO[daily.weather_code[1]] || 'Clear',
      rainChancePct: daily.precipitation_probability_max?.[1] ?? null,   // same request; "will it rain tomorrow" needs it
    };
  });
}

// ── 2c. AIR QUALITY — Open-Meteo air-quality API, keyless (2026-07-24) ────────
// Genuinely high-value, especially in India where AQI swings hard and directly
// affects "should I go for a run / open the windows / mask up" decisions.
// Same shared-cache-by-rounded-coords pattern as weather; returns US AQI (the
// scale most people recognise) plus the raw PM2.5/PM10 the AQI is driven by,
// and a plain-language band so the brain can speak it like a person instead of
// reciting a bare number. Verified live against a real response before writing
// the parser — field names are not guessed.
function aqiBand(usAqi) {
  if (usAqi == null) return null;
  if (usAqi <= 50) return 'Good';
  if (usAqi <= 100) return 'Moderate';
  if (usAqi <= 150) return 'Unhealthy for sensitive groups';
  if (usAqi <= 200) return 'Unhealthy';
  if (usAqi <= 300) return 'Very unhealthy';
  return 'Hazardous';
}
export async function getAirQuality({ lat, long } = {}) {
  if (lat == null || long == null) return null;
  const rlat = Math.round(lat * 100) / 100, rlong = Math.round(long * 100) / 100;
  return cached(`aqi:${rlat},${rlong}`, 30 * 60_000, async () => {
    const d = await j(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${rlat}&longitude=${rlong}&current=us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide&timezone=auto`);
    const c = d?.current; if (!c || c.us_aqi == null) return null;
    return {
      usAqi: Math.round(c.us_aqi),
      band: aqiBand(Math.round(c.us_aqi)),
      pm25: c.pm2_5 != null ? Math.round(c.pm2_5 * 10) / 10 : null,
      pm10: c.pm10 != null ? Math.round(c.pm10 * 10) / 10 : null,
      ozone: c.ozone != null ? Math.round(c.ozone) : null,
      no2: c.nitrogen_dioxide != null ? Math.round(c.nitrogen_dioxide * 10) / 10 : null,
    };
  });
}

// ── 3. CRYPTO — CoinGecko, keyless, ONE global cache for everyone ────────────
export async function getCrypto(ids = 'bitcoin,ethereum,solana') {
  return cached(`crypto:${ids}`, 60_000, async () => {
    const d = await j(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd,inr&include_24hr_change=true`);
    return Object.entries(d || {}).map(([id, v]) => ({ id, usd: v.usd, inr: v.inr, change24h: v.usd_24h_change != null ? +v.usd_24h_change.toFixed(2) : null }));
  });
}

// PAST crypto prices — CoinGecko's market_chart endpoint, keyless. "how has
// bitcoin done this week/month" needs real daily closes, not just today's
// spot price — verified live (2026-07-22) against real BTC history.
export async function getCryptoHistory(id, days = 7) {
  const d = Math.max(1, Math.min(days, 365)); // CoinGecko's free tier daily-interval ceiling
  return cached(`crypto:hist:${id}:${d}`, 30 * 60_000, async () => {
    const data = await j(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${d}&interval=daily`);
    const prices = data?.prices; if (!Array.isArray(prices) || !prices.length) return null;
    return prices.map(([ts, usd]) => ({ date: new Date(ts).toISOString().slice(0, 10), usd: Math.round(usd * 100) / 100 }));
  });
}

// ── 3b. STOCKS — Yahoo Finance chart endpoint, keyless with a browser UA ──────
// Real quotes for individual tickers (Indian .NS names first-class). Alias map
// covers the big Indian names people say out loud; anything unknown falls back
// to Yahoo's public search endpoint to resolve a symbol (this is how we survive
// renames — e.g. Tata Motors' 2026 demerger delisted TATAMOTORS.NS → TMCV.NS).
// Rule Zero: every number comes straight off the API response, or we return null.
export const STOCK_ALIASES = {
  'tata motors': 'TMCV.NS', tatamotors: 'TMCV.NS', // demerged 2026-07-06: TMCV=commercial (kept the old listing), TMPV=passenger
  'tata motors passenger': 'TMPV.NS',
  'tata steel': 'TATASTEEL.NS', tatasteel: 'TATASTEEL.NS',
  'tata power': 'TATAPOWER.NS',
  'tata consultancy': 'TCS.NS', tcs: 'TCS.NS',
  reliance: 'RELIANCE.NS', 'reliance industries': 'RELIANCE.NS',
  infosys: 'INFY.NS', infy: 'INFY.NS',
  hdfc: 'HDFCBANK.NS', 'hdfc bank': 'HDFCBANK.NS',
  sbi: 'SBIN.NS', 'state bank': 'SBIN.NS', 'state bank of india': 'SBIN.NS',
  icici: 'ICICIBANK.NS', 'icici bank': 'ICICIBANK.NS',
  wipro: 'WIPRO.NS',
  adani: 'ADANIENT.NS', 'adani enterprises': 'ADANIENT.NS', 'adani ports': 'ADANIPORTS.NS', 'adani power': 'ADANIPOWER.NS',
  itc: 'ITC.NS',
  'bajaj finance': 'BAJFINANCE.NS',
  'bharti airtel': 'BHARTIARTL.NS', airtel: 'BHARTIARTL.NS',
  jio: 'RELIANCE.NS', // Jio trades under Reliance
  'l&t': 'LT.NS', 'larsen and toubro': 'LT.NS', larsen: 'LT.NS',
  maruti: 'MARUTI.NS', 'maruti suzuki': 'MARUTI.NS',
  'mahindra': 'M&M.NS', 'mahindra and mahindra': 'M&M.NS',
  hcl: 'HCLTECH.NS', 'hcl tech': 'HCLTECH.NS',
  'kotak': 'KOTAKBANK.NS', 'kotak bank': 'KOTAKBANK.NS',
  zomato: 'ETERNAL.NS', eternal: 'ETERNAL.NS', // Zomato renamed to Eternal (2025)
  paytm: 'PAYTM.NS',
  'sun pharma': 'SUNPHARMA.NS',
  ongc: 'ONGC.NS', 'asian paints': 'ASIANPAINT.NS', titan: 'TITAN.NS',
  'tesla': 'TSLA', apple: 'AAPL', google: 'GOOGL', alphabet: 'GOOGL',
  microsoft: 'MSFT', amazon: 'AMZN', nvidia: 'NVDA', meta: 'META', netflix: 'NFLX',
  // Indices (2026-08-13): named as a real gap ("no dedicated NIFTY/SENSEX
  // feed, only individual tickers") — turned out to need zero new fetch
  // logic. yahooChart() is already symbol-agnostic and Yahoo's own index
  // tickers pass the existing /^[A-Z0-9.^&-]{1,15}$/ symbol regex unchanged;
  // live-verified both return real quotes today (NIFTY 24395.85, SENSEX
  // 78079.96) through the exact same getStock() path individual stocks use.
  // Only the natural-language alias was missing.
  nifty: '^NSEI', 'nifty 50': '^NSEI', 'nifty50': '^NSEI',
  sensex: '^BSESN', 'bse sensex': '^BSESN',
};

async function yahooChart(symbol) {
  const d = await j(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
  const res = d?.chart?.result?.[0];
  const m = res?.meta;
  if (!m?.regularMarketPrice) return null;
  // Yesterday = the last FULLY CLOSED trading day (second-to-last bar when the
  // final bar is today's live/most-recent session).
  const q = res?.indicators?.quote?.[0] || {};
  const ts = res?.timestamp || [];
  let yesterday = null;
  const i = ts.length - 2; // previous trading day
  if (i >= 0 && q.close?.[i] != null) {
    const day = new Date(ts[i] * 1000).toISOString().slice(0, 10);
    const r2 = (x) => x != null ? Math.round(x * 100) / 100 : null;
    yesterday = { date: day, open: r2(q.open?.[i]), high: r2(q.high?.[i]), low: r2(q.low?.[i]), close: r2(q.close?.[i]) };
  }
  const prev = m.chartPreviousClose ?? null;
  return {
    symbol: m.symbol,
    name: m.longName || m.shortName || m.symbol,
    price: Math.round(m.regularMarketPrice * 100) / 100,
    prevClose: prev != null ? Math.round(prev * 100) / 100 : null,
    changePct: prev ? +(((m.regularMarketPrice - prev) / prev) * 100).toFixed(2) : null,
    dayHigh: m.regularMarketDayHigh != null ? Math.round(m.regularMarketDayHigh * 100) / 100 : null,
    dayLow: m.regularMarketDayLow != null ? Math.round(m.regularMarketDayLow * 100) / 100 : null,
    currency: m.currency || '',
    exchange: m.fullExchangeName || m.exchangeName || '',
    yesterday,
  };
}

// Resolve a free-text name to a symbol via Yahoo's public search (keyless).
async function yahooSearchSymbol(query) {
  return cached(`stocksym:${query.toLowerCase()}`, 24 * 3600_000, async () => {
    const d = await j(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=5&newsCount=0`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
    const eq = (d?.quotes || []).find((x) => x.quoteType === 'EQUITY' && x.symbol);
    return eq?.symbol || null;
  });
}

// getStock('tata motors') / getStock('TCS.NS') → real quote or null. Shared 3-min cache.
export async function getStock(symbolOrName) {
  const raw = String(symbolOrName || '').trim();
  if (!raw) return null;
  const alias = STOCK_ALIASES[raw.toLowerCase()];
  const sym = alias || (/^[A-Z0-9.^&-]{1,15}$/.test(raw) ? raw.toUpperCase() : null);
  const tryChart = (s) => cached(`stock:${s}`, 3 * 60_000, () => yahooChart(s));
  if (sym) {
    const hit = await tryChart(sym).catch(() => null);
    if (hit) return hit;
  }
  // Unknown name, or a stale/delisted symbol → resolve via search, then re-quote.
  const found = await yahooSearchSymbol(raw).catch(() => null);
  if (found && found !== sym) return tryChart(found).catch(() => null);
  return null;
}

async function yahooChartRange(symbol, range) {
  const d = await j(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
  const res = d?.chart?.result?.[0];
  const ts = res?.timestamp || []; const closes = res?.indicators?.quote?.[0]?.close || [];
  if (!ts.length) return null;
  const points = ts.map((t, i) => ({ date: new Date(t * 1000).toISOString().slice(0, 10), close: closes[i] != null ? Math.round(closes[i] * 100) / 100 : null }))
    .filter((p) => p.close != null);
  if (!points.length) return null;
  return { symbol: res.meta?.symbol, name: res.meta?.longName || res.meta?.shortName || res.meta?.symbol, currency: res.meta?.currency || '', points };
}

// PAST stock prices — same Yahoo chart endpoint getStock() uses, just a wider
// range (1mo/3mo/6mo/1y) instead of the live-quote's 5d window. "how has TCS
// done this month" needs actual historical closes — verified live
// (2026-07-22): 23 real daily points for TCS.NS over 1mo, first/last close
// both plausible against the live quote.
export async function getStockHistory(symbolOrName, range = '1mo') {
  const raw = String(symbolOrName || '').trim();
  if (!raw) return null;
  const okRange = ['5d', '1mo', '3mo', '6mo', '1y'].includes(range) ? range : '1mo';
  const alias = STOCK_ALIASES[raw.toLowerCase()];
  const sym = alias || (/^[A-Z0-9.^&-]{1,15}$/.test(raw) ? raw.toUpperCase() : null);
  const tryRange = (s) => cached(`stockhist:${s}:${okRange}`, 30 * 60_000, () => yahooChartRange(s, okRange));
  if (sym) {
    const hit = await tryRange(sym).catch(() => null);
    if (hit) return hit;
  }
  const found = await yahooSearchSymbol(raw).catch(() => null);
  if (found && found !== sym) return tryRange(found).catch(() => null);
  return null;
}

// Scan a chat message for a stock mention → resolved ticker (or null). Used by
// the server to inject real stock numbers only when the user is asking stocks.
// Company-name aliases that are ALSO everyday English words — matched bare,
// these injected stock quotes into innocent messages (2026-07-24 audit): "I
// love apple pie" → AAPL, "meta discussion" → META, "amazon rainforest" →
// AMZN, "titan watch" → TITAN.NS, "eternal love" → ETERNAL.NS. Require a stock
// context word for these specific words; the unambiguous ones (infosys, tcs,
// reliance, tsla, nvidia, …) still fire freely.
const STOCK_AMBIGUOUS = new Set(['apple', 'meta', 'amazon', 'titan', 'eternal']);
const STOCK_CONTEXT_RE = /\b(stocks?|shares?|price|market|nse|bse|ticker|equity|trading|invest|holding|nasdaq|nyse|sensex|nifty)\b/i;
export function detectStockQuery(text) {
  const t = String(text || '').toLowerCase();
  const hasStockContext = STOCK_CONTEXT_RE.test(text);
  for (const [name, sym] of Object.entries(STOCK_ALIASES)) {
    if (!new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t)) continue;
    if (STOCK_AMBIGUOUS.has(name) && !hasStockContext) continue; // common word, no stock context
    return sym;
  }
  // Explicit ticker with exchange suffix anywhere: "INFY.NS", "TMPV.BO"
  const suff = String(text || '').match(/\b([A-Z]{2,12}\.(?:NS|BO))\b/);
  if (suff) return suff[1];
  // Bare uppercase ticker only when the message is clearly stock-talk: "TSLA stock"
  if (/\b(stocks?|shares?|holding|nse|bse|market price)\b/i.test(t)) {
    // Scan ALL uppercase tokens for the first non-stopword (2026-07-24 audit):
    // the old code only tested the FIRST match, so "WHAT about ZZZZ shares?"
    // hit "WHAT" (a stopword), failed the guard, and returned null — missing
    // the real ticker ZZZZ entirely. matchAll walks past leading stopwords.
    const STOP = /^(THE|AND|FOR|WHAT|HOW|WHY|WHO|CAN|ARE|NSE|BSE|USD|INR|EUR|GBP)$/;
    for (const b of String(text || '').matchAll(/\b([A-Z]{2,6})\b/g)) {
      if (!STOP.test(b[1])) return b[1];
    }
  }
  return null;
}

// ── 3c. CRYPTO mention detection — top-coin alias map → CoinGecko ids ─────────
export const CRYPTO_ALIASES = {
  btc: 'bitcoin', bitcoin: 'bitcoin', eth: 'ethereum', ethereum: 'ethereum',
  sol: 'solana', solana: 'solana', doge: 'dogecoin', dogecoin: 'dogecoin',
  xrp: 'ripple', ripple: 'ripple', ada: 'cardano', cardano: 'cardano',
  bnb: 'binancecoin', shib: 'shiba-inu', 'shiba inu': 'shiba-inu', shiba: 'shiba-inu',
  matic: 'polygon-ecosystem-token', pol: 'polygon-ecosystem-token', polygon: 'polygon-ecosystem-token',
  dot: 'polkadot', polkadot: 'polkadot', ltc: 'litecoin', litecoin: 'litecoin',
  trx: 'tron', tron: 'tron', avax: 'avalanche-2', avalanche: 'avalanche-2',
  link: 'chainlink', chainlink: 'chainlink', uni: 'uniswap', uniswap: 'uniswap',
  atom: 'cosmos', cosmos: 'cosmos', xlm: 'stellar', stellar: 'stellar',
  near: 'near', apt: 'aptos', aptos: 'aptos', arb: 'arbitrum', arbitrum: 'arbitrum',
  op: 'optimism', optimism: 'optimism', pepe: 'pepe', ton: 'the-open-network',
  toncoin: 'the-open-network', sui: 'sui', hbar: 'hedera-hashgraph', hedera: 'hedera-hashgraph',
};
// Short crypto tickers that are ALSO everyday English words — matching these
// bare (2026-07-24 audit) injected coin prices into totally unrelated messages
// ("send me the link" → Chainlink, "a ton of work" → Toncoin, "the op" →
// Optimism, "uni student" → Uniswap, "come near me" → NEAR). Each of these has
// a separate UNAMBIGUOUS full-name alias in CRYPTO_ALIASES (chainlink/toncoin/
// optimism/uniswap/cosmos/aptos/arbitrum/polygon) that still fires freely — so
// gating the short form on real crypto context loses almost no real hits.
const CRYPTO_AMBIGUOUS = new Set(['link', 'near', 'ton', 'op', 'uni', 'atom', 'apt', 'arb', 'pol']);
const CRYPTO_CONTEXT_RE = /\b(crypto|coin|coins|token|tokens|blockchain|wallet|defi|price|prices|market\s*cap|\$)\b/i;
// Coins mentioned in a message BEYOND the default top-3 (those are always injected).
export function detectCoinQueries(text) {
  const t = String(text || '').toLowerCase();
  const hasCryptoContext = CRYPTO_CONTEXT_RE.test(text);
  const ids = new Set();
  for (const [name, id] of Object.entries(CRYPTO_ALIASES)) {
    if (!new RegExp(`\\b${name}\\b`).test(t)) continue;
    if (CRYPTO_AMBIGUOUS.has(name) && !hasCryptoContext) continue; // common word, no crypto context → not a coin mention
    ids.add(id);
  }
  ids.delete('bitcoin'); ids.delete('ethereum'); ids.delete('solana'); // already in default set
  return [...ids];
}

// ── 3d. FOREX — Frankfurter (ECB-backed, keyless, no rate limit hit yet) ─────
// Verified live (2026-07-22): both /latest and the /start..end range endpoint
// work with zero setup. ECB publishes weekday rates only — weekends/holidays
// are simply absent from the response, handled honestly below rather than
// papered over with a stale/interpolated number.
export const CURRENCY_ALIASES = {
  usd: 'USD', dollar: 'USD', dollars: 'USD', 'us dollar': 'USD',
  inr: 'INR', rupee: 'INR', rupees: 'INR', 'indian rupee': 'INR',
  eur: 'EUR', euro: 'EUR', euros: 'EUR',
  gbp: 'GBP', pound: 'GBP', pounds: 'GBP', sterling: 'GBP',
  jpy: 'JPY', yen: 'JPY',
  aud: 'AUD', 'australian dollar': 'AUD',
  cad: 'CAD', 'canadian dollar': 'CAD',
  chf: 'CHF', franc: 'CHF', 'swiss franc': 'CHF',
  cny: 'CNY', yuan: 'CNY', rmb: 'CNY',
  sgd: 'SGD', 'singapore dollar': 'SGD',
  aed: 'AED', dirham: 'AED',
};

export async function getForex(base = 'USD', quotes = ['INR']) {
  const b = String(base).toUpperCase();
  const qs = quotes.map((q) => String(q).toUpperCase()).filter((q) => q !== b);
  if (!qs.length) return null;
  return cached(`fx:${b}:${qs.join(',')}`, 30 * 60_000, async () => {
    const d = await j(`https://api.frankfurter.app/latest?from=${b}&to=${qs.join(',')}`);
    if (!d?.rates) return null;
    return { base: b, date: d.date, rates: d.rates };
  });
}

// PAST forex — a real date-ranged historical lookup, same pattern as
// getWeatherHistory/getCryptoHistory/getStockHistory above. Weekend/holiday
// gaps in the ECB series are just missing keys — passed through as-is so
// callers can see exactly which days had no published rate, never guessed.
export async function getForexHistory(base = 'USD', quote = 'INR', days = 7) {
  const b = String(base).toUpperCase(), q = String(quote).toUpperCase();
  if (b === q) return null;
  const d = Math.max(1, Math.min(days, 365));
  const end = new Date(); const start = new Date(+end - d * 86400000);
  const fmt = (x) => x.toISOString().slice(0, 10);
  return cached(`fx:hist:${b}:${q}:${d}`, 6 * 3600_000, async () => {
    const data = await j(`https://api.frankfurter.app/${fmt(start)}..${fmt(end)}?from=${b}&to=${q}`);
    const rates = data?.rates; if (!rates || typeof rates !== 'object') return null;
    const points = Object.entries(rates)
      .map(([date, r]) => ({ date, rate: r?.[q] ?? null }))
      .filter((p) => p.rate != null)
      .sort((a, b2) => a.date.localeCompare(b2.date));
    return points.length ? { base: b, quote: q, points } : null;
  });
}

// Scan a message for an explicit currency PAIR mention ("dollar to rupee",
// "usd to inr", "USD/INR", "euro exchange rate") → { base, quote } or null.
//
// REAL BUG found live (2026-07-22): the original version gated on a fixed
// set of phrase shapes that only recognized WORD forms ("dollar", "rupee")
// — "how has usd to inr done this week" (CODE forms) matched none of those
// gates and returned null before ever reaching the alias scan below, so
// historical forex silently never fired for anyone who types currency
// CODES instead of names (the more common form for anyone who trades forex
// at all). Fixed by using CURRENCY_ALIASES itself — which already maps both
// codes AND words — as the single source of truth: scan for every currency
// mentioned, any way it's spelled, THEN decide intent from how many were
// found, instead of duplicating a narrower, inconsistent copy of the same
// check beforehand.
export function detectForexQuery(text) {
  const t = String(text || '').toLowerCase();
  const pairMatch = t.match(/\b([a-z]{3})\s*\/\s*([a-z]{3})\b/i);
  if (pairMatch) return { base: pairMatch[1].toUpperCase(), quote: pairMatch[2].toUpperCase() };
  // Record the EARLIEST character position each currency is mentioned at, so
  // base/quote follow the order the user actually said them.
  const posByCode = new Map();
  for (const [name, code] of Object.entries(CURRENCY_ALIASES)) {
    const m = t.match(new RegExp(`\\b${name}\\b`));
    if (m && (!posByCode.has(code) || m.index < posByCode.get(code))) posByCode.set(code, m.index);
  }
  const distinct = [...posByCode.keys()];
  // Two+ distinct currencies named together is unambiguous forex intent on
  // its own — no extra keyword needed ("usd to inr", "dollar vs euro").
  // DIRECTION FIX (2026-07-24 audit): order base→quote by FIRST-MENTION
  // POSITION in the text, not by CURRENCY_ALIASES insertion order. The old
  // code returned distinct[0]/distinct[1] in map order, so "INR to USD" and
  // "USD to INR" gave byte-identical output — half of all natural-language
  // forex asks got the conversion direction (and thus the rate) reversed.
  if (distinct.length >= 2) {
    const ordered = distinct.slice().sort((a, b) => posByCode.get(a) - posByCode.get(b));
    return { base: ordered[0], quote: ordered[1] };
  }
  // Exactly one currency named needs an explicit forex/value signal word —
  // otherwise "I paid 500 rupees for lunch" would wrongly trigger a lookup.
  if (distinct.length === 1 && /\b(exchange rate|forex|currency|convert|conversion|worth|value|exchange)\b/.test(t)) {
    return { base: distinct[0], quote: distinct[0] === 'INR' ? 'USD' : 'INR' }; // sane default counterpart
  }
  return null;
}

// ── DICTIONARY — Free Dictionary API (dictionaryapi.dev), keyless. Cached
// GLOBALLY by word (not per-user) — a definition is objective, identical for
// every account, so "THE LAW" above applies exactly the same way it does to
// weather/forex: one shared cache entry serves every user who ever asks about
// that word. Real gap this closes (founder tip, public-apis repo, 2026-08-14):
// "what does X mean" / "define Y" had zero live-data path — either a general
// LLM guess (fine for common words, unreliable for rare/technical ones) or
// nothing. Long TTL (definitions don't change) — 7 days.
export async function getDefinition(word) {
  const w = String(word || '').trim().toLowerCase();
  if (!w || /[^a-z\-' ]/i.test(w)) return null; // keeps the URL path safe, no encoding surprises
  return cached(`dict:${w}`, 7 * 24 * 3600_000, async () => {
    const d = await j(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`);
    const entry = Array.isArray(d) ? d[0] : null;
    if (!entry?.meanings?.length) return null;
    const phonetic = entry.phonetic || entry.phonetics?.find((p) => p.text)?.text || null;
    const meanings = entry.meanings.slice(0, 3).map((m) => ({
      partOfSpeech: m.partOfSpeech,
      definitions: (m.definitions || []).slice(0, 2).map((def) => ({ definition: def.definition, example: def.example || null })),
    }));
    return { word: entry.word || w, phonetic, meanings };
  });
}

// "what does X mean", "define X", "meaning of X" → the word itself. Deliberately
// narrow (explicit definition-intent phrasing only) so normal conversation
// containing an unusual word never misfires into a dictionary lookup.
//
// REAL BUG found by its own eval script (2026-08-14): "what does that mean" —
// referring back to something just said, not asking for a dictionary
// definition at all — matched the captured-word group on the pronoun "that"
// and would have fired a bogus lookup for the literal word "that". Vague
// referents (this/that/it/this word/that word) are excluded from the capture.
const VAGUE_REFERENTS = new Set(['this', 'that', 'it', 'this word', 'that word', 'this one', 'that one']);
export function detectDefinitionQuery(text) {
  const t = String(text || '').trim();
  let m = t.match(/\b(?:what does|whats|what's)\s+(?:the word\s+)?["']?([a-z][a-z\-']{1,30})["']?\s+mean\b/i);
  if (m && !VAGUE_REFERENTS.has(m[1].toLowerCase())) return m[1];
  m = t.match(/\b(?:define|definition of|meaning of)\s+["']?([a-z][a-z\-']{1,30})["']?\b/i);
  if (m && !VAGUE_REFERENTS.has(m[1].toLowerCase())) return m[1];
  return null;
}

// ── PUBLIC HOLIDAYS — Nager.Date, keyless. Cached GLOBALLY by country code
// (shared across every user in that country, same law as everything else in
// this file). Real gap: "is there a holiday coming up" / "next public
// holiday" had no live-data path at all. 24h TTL — "next" holiday only
// changes once the current one passes.
export async function getNextPublicHoliday(countryCode = 'IN') {
  const cc = String(countryCode || 'IN').toUpperCase();
  return cached(`holiday:next:${cc}`, 24 * 3600_000, async () => {
    const d = await j(`https://date.nager.at/api/v3/NextPublicHolidays/${cc}`);
    if (!Array.isArray(d) || !d.length) return null;
    return { date: d[0].date, name: d[0].name, localName: d[0].localName, countryCode: cc };
  });
}

// "is there a holiday", "next public holiday", "when's the next holiday",
// "is tomorrow a holiday" → true. Narrow to explicit holiday-intent phrasing.
export function detectHolidayQuery(text) {
  return /\b(public\s+)?holiday(s)?\b/i.test(String(text || '')) &&
    /\b(next|upcoming|coming up|is (there|tomorrow|today))\b/i.test(String(text || ''));
}

// ── 4. NEWS — Currents, cache by COUNTRY (+ optional CATEGORY). Needs CURRENTS_API_KEY
//
// category is a real, documented Currents v1 category (technology, sports,
// business, politics, science, world, entertainment — verified against
// currentsapi.services/en/docs/search before adding, not guessed), routed to
// the /v1/search endpoint, which supports category filtering; the plain
// /v1/latest-news endpoint this used before does not take a category at all.
// Omitting category keeps every existing caller's behavior byte-identical.
export async function getNews(countryCode = 'IN', category) {
  const key = process.env.CURRENTS_API_KEY;
  if (!key || key.startsWith('your_')) return null; // no key yet → honest null (Rule Zero)
  const cat = String(category || '').trim().toLowerCase();
  const cacheKey = cat ? `news:${countryCode}:${cat}` : `news:${countryCode}`;
  return cached(cacheKey, 45 * 60_000, async () => {
    const url = cat
      ? `https://api.currentsapi.services/v1/search?language=en&country=${countryCode}&category=${encodeURIComponent(cat)}&page_size=6&apiKey=${key}`
      : `https://api.currentsapi.services/v1/latest-news?language=en&country=${countryCode}&apiKey=${key}`;
    const d = await j(url);
    // A 200 with a missing/malformed `news` field must NOT collapse to the same []
    // a genuine "no news today" produces — throwing here lets cached() treat it as
    // a failed fetch (null on cold miss, keep serving stale on a warm background
    // refresh) instead of silently overwriting good cached data with a fake empty list.
    const items = d?.news; // both /v1/latest-news and /v1/search return the same `news` array shape
    if (!Array.isArray(items)) throw new Error('malformed_news_response');
    // author/image/description added (2026-08-28) for the card-style news
    // layout — real fields per Currents' own documented response shape
    // (id, title, description, url, author, image, language, category,
    // published); image is legitimately absent on many articles, so it's
    // passed through as whatever the API gave (null/undefined), never a
    // stock-photo placeholder standing in for a missing one.
    // Raised 6 -> 9 (2026-08-28) so a "featured + list" layout has enough
    // secondary items to actually fill a list, not just 5 leftovers.
    return items.slice(0, 9).map((n) => ({
      title: n.title, url: n.url, published: n.published,
      author: n.author && n.author !== 'null' ? n.author : null,
      image: n.image && /^https?:\/\//.test(n.image) ? n.image : null,
      description: n.description || null,
      // A real topic tag when the API gives one — v1 returns a single string,
      // v2 an array; handled defensively rather than assumed, never shown at
      // all rather than guessed.
      category: Array.isArray(n.category) ? (n.category[0] || null) : (n.category || null),
    }));
  });
}

// ── 5. SPORTS — API-Sports, shared cache. Needs API_SPORTS_KEY ───────────────
// Football (soccer) fixtures as the first surface; cache short during live play.
// PAST-DATA (2026-07-22): accepts an optional YYYY-MM-DD `date` — the API
// itself already supports any date via this same `?date=` param, this was
// just never parameterized past "today". A past date's cache lives much
// longer (that day's results never change) than today's (still live).
export async function getSports(date) {
  const key = process.env.API_SPORTS_KEY;
  if (!key || key.startsWith('your_')) return null; // no key yet → honest null
  const today = new Date().toISOString().slice(0, 10);
  const d0 = date || today;
  return cached(`sports:football:${d0}`, d0 === today ? 3 * 60_000 : 6 * 3600_000, async () => {
    const d = await j(`https://v3.football.api-sports.io/fixtures?date=${d0}`, { headers: { 'x-apisports-key': key } });
    // See getNews() above for why malformed shape must throw rather than fall
    // through to the same [] a genuine no-fixtures-today response produces.
    if (!Array.isArray(d?.response)) throw new Error('malformed_sports_response');
    return d.response.slice(0, 8).map((f) => ({
      home: f.teams?.home?.name, away: f.teams?.away?.name,
      homeGoals: f.goals?.home, awayGoals: f.goals?.away,
      status: f.fixture?.status?.short, league: f.league?.name,
    }));
  });
}

// "yesterday's scores" / "how did the match go yesterday" → a real past date
// string, or null when the message doesn't ask about a specific past day (in
// which case callers keep using today's default, unchanged).
export function detectPastSportsDate(text) {
  const t = String(text || '').toLowerCase();
  // "yesterdays" (no apostrophe, the common typed form) needs its own
  // allowance — same \b-doesn't-span-two-\w-chars gap already found and
  // fixed for "whats" above; a bare \byesterday\b would silently miss it.
  if (!/\byesterday'?s?\b/.test(t)) return null;
  return new Date(Date.now() - 86400000).toISOString().slice(0, 10);
}

// ── 6. CRICKET — SportMonks, shared cache. Needs SPORTMONKS_API_KEY ──────────
// Live scores when matches are on (3-min cache), recent fixtures otherwise (30-min).
export async function getCricket() {
  const key = process.env.SPORTMONKS_API_KEY;
  if (!key || key.startsWith('your_')) return null; // no key → honest null
  const base = 'https://cricket.sportmonks.com/api/v2.0';
  // Live first — short cache while games are running.
  const live = await cached('cricket:live', 3 * 60_000, async () => {
    const d = await j(`${base}/livescores?api_token=${key}&include=localteam,visitorteam`);
    // See getNews() above for why malformed shape must throw rather than fall
    // through to the same [] a genuine no-live-matches response produces.
    if (!Array.isArray(d?.data)) throw new Error('malformed_cricket_live_response');
    return d.data.slice(0, 5).map((m) => ({
      match: `${m.localteam?.name || '?'} vs ${m.visitorteam?.name || '?'}`,
      status: m.status, note: m.note || '', live: true,
    }));
  });
  if (live && live.length) return live;
  // No live games → recent/upcoming fixtures, longer cache.
  return cached('cricket:fixtures', 30 * 60_000, async () => {
    const today = new Date(); const from = new Date(today - 3 * 86400000), to = new Date(+today + 3 * 86400000);
    const fmt = (d) => d.toISOString().slice(0, 10);
    const d = await j(`${base}/fixtures?api_token=${key}&filter[starts_between]=${fmt(from)},${fmt(to)}&include=localteam,visitorteam&sort=starting_at`);
    // See getNews() above for why malformed shape must throw rather than fall
    // through to the same [] a genuine no-fixtures-in-range response produces.
    if (!Array.isArray(d?.data)) throw new Error('malformed_cricket_fixtures_response');
    return d.data.slice(0, 5).map((m) => ({
      match: `${m.localteam?.name || '?'} vs ${m.visitorteam?.name || '?'}`,
      status: m.status, note: m.note || '', starting: m.starting_at, live: false,
    }));
  });
}

// ── PAST-DATA intent detection — shared by weather/stock/crypto history ─────
// A single, honest signal for "they want a range, not a single number" so the
// three history fetchers above only ever get called when actually asked for
// (same demand-driven discipline as the live-data detectors above them).
export function wantsHistory(text) {
  const t = String(text || '');
  return /\b(history|historical|trend|chart|performance)\b/i.test(t)
    || /\b(last|past|this)\s+(?:\d+\s+)?(weeks?|months?|years?|7\s*days|30\s*days|few days)\b/i.test(t)
    || /\bhow\s+(has|did|is)\b.*\b(done|perform(ed|ing)?|doing|moved|been)\b/i.test(t);
}
export function historyRangeDays(text) {
  const t = String(text || '');
  // Plural-proofed (2026-07-24 audit): \bmonth\b does NOT match "months" (the
  // trailing s is a word char, so no boundary) — "over the past 6 months" was
  // falling through to the 7-day default. Same plural-boundary class already
  // fixed in live/news.js; carried here.
  if (/\b(years?|12\s*months?|365\s*days)\b/i.test(t)) return 365;
  if (/\b(months?|30\s*days)\b/i.test(t)) return 30;
  return 7; // week is the sane default for a spoken/typed "how's it been" ask
}

export function _cacheStats() { return { entries: _store.size, keys: [..._store.keys()] }; }
