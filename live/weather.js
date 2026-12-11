import fetch from 'node-fetch';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchCityOnce(city) {
  const res = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, {
    headers: { 'User-Agent': 'sammy-v0/0.1 curl' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  // wttr.in returns the nearest city it matched — if it redirected to a weird city, data is still valid
  if (!data.current_condition?.[0]) return null;
  const cur = data.current_condition[0];
  // Richer fields (2026-07-23): wttr.in's ?format=j1 response already carries
  // all of this in the SAME request — UV index, wind direction, pressure,
  // visibility, today's forecast high/low, sunrise/sunset, and an hourly
  // rain-chance series — but only temp/feels/desc/humidity/wind were ever
  // being extracted. Zero extra network cost or API key, just parsing more
  // of what was already being fetched. Field names verified against a real
  // live response before writing this, not guessed.
  const today = data.weather?.[0];
  const astro = today?.astronomy?.[0];
  // Guard the empty-array case (2026-07-24 audit): Math.max(...[]) is -Infinity,
  // which would surface as a nonsense rainChancePct on a truncated wttr.in
  // response. Require at least one hourly entry before taking the max.
  const maxRainChance = Array.isArray(today?.hourly) && today.hourly.length
    ? Math.max(...today.hourly.map((h) => Number(h.chanceofrain) || 0))
    : null;
  // Return NUMBERS, not the raw strings wttr.in sends (2026-07-24 audit): the
  // OTHER weather path (live/liveData.js getWeather via Open-Meteo) returns
  // rounded numbers, and callers (clothesRec, the server's extras block) mix
  // arithmetic and comparisons — a string "27" silently breaks `>` comparisons
  // and `Math.round`. num() coerces safely, leaving genuine nulls as null.
  const num = (v) => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
  return {
    temp: num(cur.temp_C),
    feels: num(cur.FeelsLikeC),
    desc: cur.weatherDesc[0].value,
    humidity: num(cur.humidity),
    wind: num(cur.windspeedKmph),
    windDir: cur.winddir16Point,
    uvIndex: num(cur.uvIndex),
    pressure: num(cur.pressure),
    visibilityKm: num(cur.visibility),
    high: num(today?.maxtempC),
    low: num(today?.mintempC),
    sunrise: astro?.sunrise,
    sunset: astro?.sunset,
    rainChancePct: maxRainChance,
  };
}

// One retry on a genuine network-level failure (timeout/DNS/connection reset)
// — found live: a transient hiccup on the exact-city fetch looked identical to
// "this place doesn't resolve," which then chained into the short-name retry
// below for the WRONG reason and could still lose the whole lookup if that one
// also hit the same passing network blip. A response that came back OK but had
// no data for the place is a real "not found" and is NOT retried here — only
// the fetch throwing (network-level) gets one retry.
async function fetchCity(city) {
  try {
    return await fetchCityOnce(city);
  } catch {
    await sleep(500);
    try { return await fetchCityOnce(city); } catch { return null; }
  }
}

export async function getWeather(city) {
  if (!city) return null;
  // Try the exact city first.
  const result = await fetchCity(city);
  if (result) return result;
  // Small towns/villages may not resolve — retry with just the first part before a
  // comma (e.g. "Tenali, Andhra Pradesh" → "Tenali"), then give up honestly (null).
  const short = String(city).split(',')[0].trim();
  if (short && short.toLowerCase() !== String(city).toLowerCase()) {
    return fetchCity(short);
  }
  return null;
}
