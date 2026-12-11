// agent/v3/cards.js: what Sammy shows on screen for a result. The voice HUD (public/hud.html) and the app render the same card.
// Pure: no I/O, so every shape is unit-tested. A card never carries anything the reply does not; it is the reply, laid out.
//
//   weather  { place, temp, feels, desc, high, low, humidity, wind, rain, aqi:{value,band}, tomorrow:{max,min,desc,rain} }
//   quote    { items:[{ label, value, sub?, change? }] }          crypto, stocks, currency
//   list     { title, items:[string] }                            headlines, matches
//   media    { title, thumb?, source }                            a song or video started
//   level    { what:'Volume'|'Brightness'|'Battery', value:0-100|null, muted?, charging? }
//   toggle   { what:'Wi-Fi'|'Bluetooth', on:true|false|null }
//   action   { icon, text }                                       any other done action
//   answer   { text }   ask { text }   error { text }
//   steps    { items:[card] }                                    several actions from one request

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const inr = (v) => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: v >= 100 ? 0 : 2 })}`;
const usd = (v) => `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 })}`;
const money = (v, cur) => (cur === 'INR' ? inr(v) : cur === 'USD' ? usd(v) : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur || ''}`.trim());
/** ₹43,88,190 -> "₹43.88 lakh"; ₹1,50,00,000 -> "₹1.5 crore". How the number is said and read in India. */
export function inrWords(v) {
  const n = Number(v); if (!Number.isFinite(n)) return '';
  if (n >= 1e7) return `₹${+(n / 1e7).toFixed(2)} crore`;
  if (n >= 1e5) return `₹${+(n / 1e5).toFixed(2)} lakh`;
  return inr(n);
}
const titleCase = (s) => String(s || '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Card for a getLiveData() result (agent/v3/liveData.js). null when the data has nothing worth showing. */
export function liveCard(data) {
  if (!data?.ok) return null;
  switch (data.kind) {
    case 'weather': {
      const n = data.now || {};
      if (num(n.temp) == null) return null;
      const aq = data.airQuality;
      return {
        type: 'weather', place: data.place || '', temp: Math.round(n.temp), feels: num(n.feels) != null ? Math.round(n.feels) : null,
        desc: n.desc || '', high: num(n.high), low: num(n.low), humidity: num(n.humidity), wind: num(n.wind), rain: num(n.rainChancePct),
        aqi: aq && num(aq.usAqi) != null ? { value: Math.round(aq.usAqi), band: aq.band || '' } : null,
        tomorrow: data.tomorrow && num(data.tomorrow.max) != null ? { max: data.tomorrow.max, min: data.tomorrow.min, desc: data.tomorrow.desc || '', rain: num(data.tomorrow.rainChancePct) } : null,
        windDir: n.windDir || '', sunset: n.sunset || '',
      };
    }
    case 'crypto': {
      const items = (data.prices || []).filter((p) => num(p.usd) != null).slice(0, 3)
        .map((p) => ({ label: titleCase(p.id), tag: 'Crypto · 24h', value: usd(p.usd), sub: num(p.inr) != null ? inrWords(p.inr) : '', change: num(p.change24h) }));
      return items.length ? { type: 'quote', items } : null;
    }
    case 'stock': {
      if (num(data.price) == null) return null;
      const range = num(data.dayLow) != null && num(data.dayHigh) != null && data.dayHigh > data.dayLow
        ? { low: money(data.dayLow, data.currency), high: money(data.dayHigh, data.currency), at: Math.max(0, Math.min(1, (data.price - data.dayLow) / (data.dayHigh - data.dayLow))) } : null;
      const name = String(data.name || data.symbol || 'Stock').replace(/\s+(Limited|Ltd\.?|Inc\.?|Corporation|Corp\.?)$/i, '');
      return { type: 'quote', items: [{ label: name, tag: [data.exchange, 'Today'].filter(Boolean).join(' · '), value: money(data.price, data.currency), change: num(data.changePct), range }] };
    }
    case 'forex': {
      if (num(data.rate) == null) return null;
      const [base, quote] = String(data.pair || 'USD/INR').split('/');
      return { type: 'quote', items: [{ label: `${base} → ${quote}`, tag: data.date ? `Rate of ${data.date}` : 'Exchange rate', value: money(data.rate, quote), sub: `for 1 ${base}`, change: null }] };
    }
    case 'news': {
      const items = (data.headlines || []).map((h) => (typeof h === 'string' ? h : h?.title)).filter(Boolean).slice(0, 4);
      return items.length ? { type: 'list', title: 'Headlines', items } : null;
    }
    case 'cricket': {
      const items = (data.matches || []).slice(0, 3).map((m) => [m.name || m.title || '', m.status || m.score || ''].filter(Boolean).join(' · ')).filter(Boolean);
      return items.length ? { type: 'list', title: data.live ? 'Live cricket' : 'Cricket', items } : null;
    }
    default: return null;
  }
}

const PCT = /(\d{1,3})\s*%/;

/** Card for a finished action, from the reply text and (when the brain chose it) the tool name and arguments. */
export function actionCard({ message = '', ok = true, ask = false, answered = false, tool = '', args = {} } = {}) {
  // Tool messages carry emoji for the chat log ("Volume set to 30%. 🔊"); a card draws its own icon.
  // Model answers can carry markdown; the card showed "**title**" and backticks raw (2026-12-07).
  const text = String(message || '').replace(/\s*(?:\p{Extended_Pictographic}|[\u2600-\u27BF])\uFE0F?/gu, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|`+/g, '').replace(/^\s*(?:#+|[-*\u2022])\s+/gm, '')
    .replace(/\s{2,}/g, ' ').trim();
  if (ask) return { type: 'ask', text };
  if (!ok) return { type: 'error', text: text || 'That did not work.' };
  if (answered) return { type: 'answer', text };
  const pct = (PCT.exec(text) || [])[1];
  const value = pct != null ? Math.min(100, Number(pct)) : null;
  if (tool === 'volume' || /^(volume|muted|unmuted)\b/i.test(text)) {
    const muted = /^muted\b/i.test(text) ? true : /^unmuted\b/i.test(text) ? false : undefined;
    return { type: 'level', what: 'Volume', value: value ?? (args.action === 'set' ? num(Number(args.level)) : null), ...(muted !== undefined ? { muted } : {}) };
  }
  if (tool === 'brightness' || /^brightness\b/i.test(text)) return { type: 'level', what: 'Brightness', value: value ?? (args.action === 'set' ? num(Number(args.level)) : null) };
  if (/^battery\b/i.test(text) && value != null) return { type: 'level', what: 'Battery', value, charging: /charging/i.test(text) && !/not charging|on battery/i.test(text) };
  const radio = /^(wi-?fi|bluetooth) is (on|off)\b/i.exec(text);
  if (radio) return { type: 'toggle', what: /blue/i.test(radio[1]) ? 'Bluetooth' : 'Wi-Fi', on: radio[2].toLowerCase() === 'on' };
  if (tool === 'radio' && args.device) return { type: 'toggle', what: args.device === 'bluetooth' ? 'Bluetooth' : 'Wi-Fi', on: /\bis on\b/i.test(text) ? true : /\bis off\b/i.test(text) ? false : null };
  const icon = tool === 'web_search' || /^searching\b/i.test(text) ? 'search'
    : tool === 'open_website' || /^opened .*\.(com|in|org|net|io)\b/i.test(text) ? 'globe'
      : tool === 'media_control' || /^(paused|resumed|playing|next|skipped|previous)\b/i.test(text) ? 'media'
        : tool === 'close_app' || /^closed\b/i.test(text) ? 'close'
          : tool === 'open_app' || /^(opened|opening|launched|started)\b/i.test(text) ? 'open'
            : 'check';
  return { type: 'action', icon, text: text || 'Done.' };
}

/** Two or more actions from one request ("volume up and open notepad"): each one's own card, in order. */
export function stepsCard(cards) {
  const items = (cards || []).filter(Boolean).slice(0, 4);
  return items.length > 1 ? { type: 'steps', items } : items[0] || null;
}

const TITLE_NOISE = /\b(with lyrics?|4k|8k|hd|full (video|song|audio)|official( music| lyric(al)?)?( video| audio)?|lyric(al|s)?( video)?|video song|audio song|music video|\d+\s*(million|m)\+?\s*views|new song \d{4}|t-series|latest)\b/gi;
/** "Kesariya - Brahmāstra | Ranbir Kapoor, Alia Bhatt | Pritam | Arijit Singh | 4K" -> { title: "Kesariya", sub: "Brahmāstra · Ranbir Kapoor, Alia Bhatt" }.
 *  A YouTube title is a pile of keywords; this keeps the song and the first credits. Pure; tested. */
export function cleanTitle(raw) {
  const s = String(raw || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/i, '').replace(/[[(][^\])]*[\])]/g, ' ').replace(TITLE_NOISE, ' ').replace(/\s+/g, ' ').trim();
  const parts = s.split(/\s*[|｜•]\s*/).map((p) => p.trim()).filter((p) => p && !/^[-–—\s]*$/.test(p));
  let first = parts.shift() || s;
  const by = /^([^:]{2,30}):\s+(.+)$/.exec(first);         // "Arijit Singh: Apna Bana Le" -> the song, then the artist
  if (by && by[1].split(/\s+/).length <= 3) { first = by[2]; parts.unshift(by[1]); }
  const head = first.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  const title = (head.shift() || String(raw || '')).replace(/["“”]/g, '').trim();
  const sub = [...head, ...parts].map((p) => p.replace(/[-–—,\s]+$/, '')).filter(Boolean).slice(0, 2).join(' · ');
  return { title: title.slice(0, 60), sub: sub.slice(0, 70) };
}

/** A video's card: its cleaned title and YouTube thumbnail (public image URL, no key). */
export function mediaCard(name, href = '') {
  const id = (/[?&]v=([\w-]{6,15})/.exec(String(href)) || [])[1];
  const { title, sub } = cleanTitle(name);
  return { type: 'media', title, sub, source: 'YouTube', ...(id ? { thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } : {}) };
}

const words = (t) => new Set(String(t || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !/^(the|video|song|official|full|lyrics?|youtube)$/.test(w)));
/** Whether two titles name the same song or video (a card title is the cleaned form of what Windows reports). */
export function sameTrack(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  return [...small].filter((w) => big.has(w)).length / small.size >= 0.6;
}

/** The session a card should follow. With a title (a video Sammy just started) only that one: never show the previous song. */
export function pickSession(rows, title = '') {
  const named = (rows || []).filter((r) => r.title);
  const playing = (r) => r.status === 'Playing';
  if (title) { const same = named.filter((r) => sameTrack(r.title, title)); return same.find(playing) || same[0] || null; }
  return named.find(playing) || [...named].sort((a, b) => a.age - b.age)[0] || null;
}

/** The live "Now playing" card from a Windows media session. prev supplies the thumbnail when it is the same track.
 *  held: Sammy paused it only to hear the user. */
export function nowPlayingCard(row, prev = null, { held = false } = {}) {
  const same = prev?.type === 'media' && sameTrack(prev.title, row.title);
  const clean = cleanTitle(row.title);
  const state = row.status === 'Playing' ? 'playing' : held ? 'held' : 'paused';
  const duration = row.duration > 0 ? row.duration : null;
  const position = duration == null ? null : Math.max(0, Math.min(duration, row.position + (state === 'playing' ? row.age : 0)));
  const source = /spotify/i.test(row.app) ? 'Spotify' : same && prev.source ? prev.source : 'Browser';
  return { type: 'media', title: same ? prev.title : clean.title, sub: same && prev.sub ? prev.sub : row.artist || clean.sub, source,
    ...(same && prev.thumb ? { thumb: prev.thumb } : {}), state, position, duration };
}

/** A reply that is about what is playing, so its card can become the live one. */
export const isMediaReply = (c) => c?.type === 'media' || (c?.type === 'action' && c.icon === 'media') || /^(playing now:|nothing is playing\. paused:)/i.test(c?.text || '');

/** A live-data card read aloud, for when no model is free to word it: the numbers are real, only the phrasing is plain. */
export function speakCard(c) {
  if (c?.type === 'weather') {
    const hl = c.high != null && c.low != null ? ` High ${Math.round(c.high)}°, low ${Math.round(c.low)}°.` : '';
    return `${c.place ? `${c.place}: ` : ''}${c.temp}°C${c.desc ? `, ${c.desc.toLowerCase()}` : ''}.${hl}${c.aqi ? ` Air quality ${c.aqi.value}.` : ''}`;
  }
  if (c?.type === 'quote' && c.items?.length) {
    return c.items.map((it) => `${it.label} ${it.value}${it.change != null ? `, ${it.change >= 0 ? 'up' : 'down'} ${Math.abs(it.change).toFixed(1)}%` : ''}.`).join(' ');
  }
  if (c?.type === 'list' && c.items?.length) return `${c.title}: ${c.items.slice(0, 3).join('. ')}.`;
  return '';
}

/** What Sammy says for a device-state card: a sentence a person would say, not the raw tool line. null: keep the tool's own. */
export function sayCard(c) {
  if (!c) return null;
  if (c.type === 'level' && c.what === 'Battery' && c.value != null) return `Battery is at ${c.value}%${c.charging ? ' and charging' : ''}.`;
  if (c.type === 'level' && c.value != null) return `${c.what} is at ${c.value}%.`;
  if (c.type === 'level' && c.muted) return 'Sound is muted.';
  if (c.type === 'toggle' && c.on != null) return `${c.what} is ${c.on ? 'on' : 'off'}.`;
  return null;
}
