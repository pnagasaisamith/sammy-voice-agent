import fetch from 'node-fetch';

// Uses cricapi.com free tier (100 calls/day)
// Falls back gracefully if not configured
export async function getIndiaMatches() {
  const key = process.env.CRICKET_API_KEY;
  if (!key || key.startsWith('your_')) return null;
  try {
    const res = await fetch(
      `https://api.cricapi.com/v1/currentMatches?apikey=${key}&offset=0`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const indiaMatches = (data.data || []).filter(m =>
      m.teams?.some(t => t.toLowerCase().includes('india'))
    );
    if (!indiaMatches.length) return null;
    const m = indiaMatches[0];
    return {
      match: `${m.teams?.join(' vs ')}`,
      status: m.status,
      score: m.score?.[0]?.r ? `${m.score[0].r}/${m.score[0].w} (${m.score[0].o} ov)` : null,
    };
  } catch {
    return null;
  }
}
