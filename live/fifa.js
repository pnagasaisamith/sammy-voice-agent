import fetch from 'node-fetch';

// Uses api-football.com free tier (100 calls/day)
// OPTIONAL — graceful fallback if not configured
export async function getLiveMatches() {
  const key = process.env.FOOTBALL_API_KEY;
  if (!key || key.startsWith('your_')) return [];
  try {
    const res = await fetch('https://v3.football.api-sports.io/fixtures?live=all', {
      headers: { 'x-apisports-key': key },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.response || []).slice(0, 3).map(f => ({
      home: f.teams?.home?.name,
      away: f.teams?.away?.name,
      score: `${f.goals?.home ?? 0}–${f.goals?.away ?? 0}`,
      league: f.league?.name,
    }));
  } catch {
    return [];
  }
}
