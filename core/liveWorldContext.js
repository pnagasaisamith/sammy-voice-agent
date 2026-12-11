// ─────────────────────────────────────────────────────────────────────────────
// core/liveWorldContext.js — readLiveWorldContext (Founder directive, 2026-07-18):
// the connective tissue between the conversational brain's live-world awareness
// and core/executionEngine.js's multi-step execution loop. Real architectural
// gap this closes: core/reason.js explicitly routes weather/sports/news
// questions to mode:'respond' (the chat brain, which already has this data
// injected — see core/prompt.js), so a COMPOUND goal that needs a live-world
// FACT to decide a DESKTOP ACTION ("check the weather, and if it's raining,
// close the window app" / "check if Rohit Sharma retired, and if so, draft a
// tribute") had no path — respond mode can't act, and reason.js's own act-mode
// rules excluded live data from plan[] entirely.
//
// Reuses existing, already-cached fetch primitives — never a second pipeline:
//   - live/weather.js's getWeather(city) for weather (wttr.in, keyless).
//   - live/liveData.js's getCricket() for live cricket SCORES (SportMonks;
//     honest null when SPORTMONKS_API_KEY isn't configured, never faked).
//   - live/research.js's research() as the general, ALWAYS-available fallback
//     for anything the two narrow sources above can't answer (player news,
//     "did X retire", any other current-event fact) — this is what keeps the
//     tool from ever just shrugging: a genuine world-fact question always gets
//     a real lookup, even with zero paid API keys configured.
// "Zero-cost" in practice, not just in name: every one of these sources has
// its OWN cache (cached()/warmKey() in live/liveData.js, or the shared corpus
// research() reads) — a query that was already fetched recently for the chat
// brain's own live-data block is very often served from that same warm cache,
// not a fresh network round-trip.
// ─────────────────────────────────────────────────────────────────────────────
import { getWeather as getWeatherByCity } from '../live/weather.js';
import { getCricket } from '../live/liveData.js';
import { research } from '../live/research.js';
import { loadProfile } from './profile.js';

const WEATHER_RE = /\b(weather|temperature|rain(?:ing|y)?|forecast|hot|cold|humid|climate)\b/i;
const CRICKET_SCORE_RE = /\b(score|live match|is india playing|match status|how many (runs|wickets|overs))\b/i;

function formatWeather(w, city) {
  if (!w) return null;
  return `Weather in ${city}: ${w.temp}°C (feels ${w.feels}°C), ${w.desc}, humidity ${w.humidity}%, wind ${w.wind} km/h.`;
}

function formatCricket(matches) {
  if (!matches || !matches.length) return null;
  return matches.map((m) => `${m.match}${m.status ? ` — ${m.status}` : ''}${m.note ? ` (${m.note})` : ''}`).join('\n');
}

// The ONE tool this whole file exists to provide. query: plain-language ask
// ("did Rohit Sharma retire today", "is it raining right now"). storageKey:
// used to resolve the user's real city (core/profile.js) — never guessed,
// never hardcoded to one person.
export async function readLiveWorldContext(query, storageKey) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, message: 'No live-data question was given.' };

  try {
    if (WEATHER_RE.test(q)) {
      const profile = storageKey ? await loadProfile(storageKey).catch(() => null) : null;
      const city = profile?.city;
      if (!city) return { ok: false, message: "I don't know this user's city yet, so I can't check real weather." };
      const w = await getWeatherByCity(city).catch(() => null);
      const formatted = formatWeather(w, city);
      if (formatted) return { ok: true, message: formatted };
      return { ok: false, message: `Couldn't reach a weather source for ${city} right now.` };
    }

    if (CRICKET_SCORE_RE.test(q)) {
      const matches = await getCricket().catch(() => null);
      const formatted = formatCricket(matches);
      if (formatted) return { ok: true, message: formatted };
      // No SPORTMONKS_API_KEY configured, or genuinely nothing live right now —
      // fall through to a real search rather than a dead end.
    }

    // General fallback — ANY other current-event/world-fact question ("did X
    // retire", "who won", "what's happening with Y"). A real, single-pass
    // search+read+cite, the SAME primitive live/research.js's quick research
    // path already uses — never fabricated, never a guess.
    const r = await research(q, { readTop: 3 }).catch(() => null);
    if (r?.ok && r.answer) return { ok: true, message: r.answer };
    return { ok: false, message: `Couldn't find real, current information for "${q}" right now.` };
  } catch (e) {
    console.error('[liveWorldContext] lookup threw:', e);
    return { ok: false, message: `I couldn't find real, current information for "${q}" right now.` };
  }
}
