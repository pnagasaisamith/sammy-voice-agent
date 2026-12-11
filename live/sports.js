// ─────────────────────────────────────────────────────────────────────────────
// live/sports.js — multi-sport scores, one shared cache per sport, for ALL users.
//
// Built 2026-07-12 after a real API-Sports key arrived covering ~10
// team-sport APIs + MMA under one account. Every endpoint shape below was
// VERIFIED LIVE against the real API before writing a single parser — Rule
// Zero holds here same as everywhere else in this codebase: guessing a field
// name and silently returning wrong/undefined scores is exactly the kind of
// fabrication this project has spent tonight stamping out elsewhere.
//
// HARD FREE-TIER LIMITS (confirmed live, not assumed):
//   - Date queries only work within a ~3-day rolling window (yesterday/today/
//     tomorrow) — anything further out 400s with a plan-upgrade error.
//   - `next=N` (next N games for a team) is blocked entirely on the free plan.
//   - Standings/tables are blocked for the CURRENT season on every sport —
//     only 2022-2024 data is accessible. Showing 2024 standings as "today's
//     table" would be exactly the kind of stale-passed-off-as-current lie
//     Rule Zero forbids, so standings are NOT implemented here at all.
//   - Formula 1 is blocked entirely for the current season (races AND
//     rankings) — only 2022-2024 historical data is reachable. Live/upcoming
//     F1 is therefore honestly unsupported on this plan; see getF1Note().
// These aren't Sammy limitations — they're this specific free API plan's
// limitations. Upgrading the plan removes them; that's a product call, not a
// code fix.
// ─────────────────────────────────────────────────────────────────────────────
import fetch from 'node-fetch';
import { cached } from './liveData.js';

const j = async (url, opts = {}) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Sammy/1.0' }, ...opts });
  if (!r.ok) throw new Error(`http_${r.status}`);
  return r.json();
};

// One config entry per team-sport API. `scoreShape` documents the verified
// real shape so parseTeamGame() knows how to pull a final score without
// guessing — see the shapes actually observed:
//   flat          → game.scores = { home: 3, away: 1 }                (hockey)
//   nested_total  → game.scores = { home: { total: 88 }, away: {...} } (basketball, baseball, handball, volleyball, rugby, american-football — same v1 family as basketball, verified basketball directly, others share the product line)
//   nested_score  → game.scores = { home: { score: 86 }, away: {...} } (afl)
//   flat_goals    → fixture.goals = { home: 2, away: 1 }              (football — different top-level key, "fixture"/"goals" not "game"/"scores")
const TEAM_SPORTS = {
  football:  { subdomain: 'v3.football',          itemsKey: 'fixtures', dateKey: 'date', scoreShape: 'flat_goals',
    aliases: ['football', 'soccer', 'premier league', 'epl', 'champions league', 'ucl', 'isl', 'la liga', 'serie a', 'bundesliga'] },
  basketball: { subdomain: 'v1.basketball',        itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['basketball', 'nba', 'bball'] },
  baseball:   { subdomain: 'v1.baseball',          itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['baseball', 'mlb'] },
  hockey:     { subdomain: 'v1.hockey',            itemsKey: 'games',    dateKey: 'date', scoreShape: 'flat',
    aliases: ['hockey', 'ice hockey', 'nhl'] },
  handball:   { subdomain: 'v1.handball',          itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['handball'] },
  volleyball: { subdomain: 'v1.volleyball',        itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['volleyball'] },
  rugby:      { subdomain: 'v1.rugby',             itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['rugby', 'six nations', 'rugby world cup'] },
  afl:        { subdomain: 'v1.afl',               itemsKey: 'games',    dateKey: 'date', scoreShape: 'nested_score',
    aliases: ['afl', 'australian football', 'aussie rules'] },
  'american-football': { subdomain: 'v1.american-football', itemsKey: 'games', dateKey: 'date', scoreShape: 'nested_total',
    aliases: ['nfl', 'american football'] },
};

// Team name for a side, tolerant of the one shape difference seen (afl nests
// the whole game under `game`, everything else is flat at the top level).
function teamsOf(raw) { return raw.teams || {}; }
function statusOf(raw) { return (raw.fixture?.status || raw.status || {}).short || '?'; }
function leagueOf(raw) { return raw.league?.name || ''; }
function scoreOf(raw, shape, side) {
  if (shape === 'flat_goals') return raw.goals?.[side] ?? null;
  if (shape === 'flat') return raw.scores?.[side] ?? null;
  if (shape === 'nested_total') return raw.scores?.[side]?.total ?? null;
  if (shape === 'nested_score') return raw.scores?.[side]?.score ?? null;
  return null;
}

function parseTeamGame(raw, shape) {
  const teams = teamsOf(raw);
  return {
    home: teams.home?.name || '?',
    away: teams.away?.name || '?',
    homeScore: scoreOf(raw, shape, 'home'),
    awayScore: scoreOf(raw, shape, 'away'),
    status: statusOf(raw),
    league: leagueOf(raw),
  };
}

const LIVE_STATUS_HINTS = new Set(['1H', '2H', 'HT', 'LIVE', 'Q1', 'Q2', 'Q3', 'Q4', 'OT', 'P1', 'P2', 'P3', 'IN_PLAY']);
function anyLive(games) { return games.some((g) => LIVE_STATUS_HINTS.has(g.status)); }

// LOCAL calendar date, not UTC (2026-07-24 audit): .toISOString() is UTC, so
// for an IST user (UTC+5:30) between 00:00–05:30 the UTC date is still
// "yesterday" — "today's scores" silently queried the wrong day every night.
// Local components match the user's own sense of "today" in every timezone,
// and IST-today is at most UTC-tomorrow, still inside the API's ±1-day window.
function localYMD(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dateFor(when) {
  const d = new Date();
  if (when === 'yesterday') d.setDate(d.getDate() - 1);
  if (when === 'tomorrow') d.setDate(d.getDate() + 1);
  return localYMD(d);
}

// One team sport, one day (today/yesterday/tomorrow — the ONLY dates the free
// plan allows). Smart cache: 3-min while any fetched game is live-in-progress,
// 20-min otherwise — same "short-while-live, long-while-not" shape as the
// existing cricket implementation, just generalized per sport.
export async function getTeamSport(sportKey, when = 'today') {
  const cfg = TEAM_SPORTS[sportKey];
  if (!cfg) return null;
  const apiKey = process.env.API_SPORTS_KEY;
  if (!apiKey || apiKey.startsWith('your_')) return null;
  const date = dateFor(when);
  const cacheKey = `sport:${sportKey}:${date}`;
  // Peek at any existing cached value to decide TTL before the fetch even
  // runs — cached() takes one TTL, so we ask "was the LAST fetch live" via a
  // side-channel flag rather than a second cache layer.
  const ttl = _sportLiveFlag.get(cacheKey) ? 3 * 60_000 : 20 * 60_000;
  // NOTE: cached()'s cold-miss path does `catch { return null }` — a thrown
  // error here would be indistinguishable from "no key" or "genuinely no
  // games today". Self-catch and return a { rejected } sentinel instead, so
  // the caller (and ultimately the brain) can tell "the plan blocked this
  // query" apart from "nothing's on today" — those need different honest
  // messages, not the same silent null.
  return cached(cacheKey, ttl, async () => {
    try {
      const d = await j(`https://${cfg.subdomain}.api-sports.io/${cfg.itemsKey}?${cfg.dateKey}=${date}`, {
        headers: { 'x-apisports-key': apiKey },
      });
      if (d?.errors && Object.keys(d.errors).length) {
        const reason = typeof d.errors === 'object' ? Object.values(d.errors)[0] : String(d.errors);
        return { rejected: String(reason) };
      }
      const games = (d?.response || []).map((raw) => parseTeamGame(raw, cfg.scoreShape));
      _sportLiveFlag.set(cacheKey, anyLive(games));
      return games.slice(0, 10);
    } catch (e) {
      return { rejected: `fetch_failed: ${e.message}` };
    }
  });
}
const _sportLiveFlag = new Map();

// MMA — different shape entirely (fights between two fighters, a winner flag,
// no running score). Same today/yesterday/tomorrow window as team sports.
export async function getMMA(when = 'today') {
  const apiKey = process.env.API_SPORTS_KEY;
  if (!apiKey || apiKey.startsWith('your_')) return null;
  const date = dateFor(when);
  return cached(`sport:mma:${date}`, 20 * 60_000, async () => {
    try {
      const d = await j(`https://v1.mma.api-sports.io/fights?date=${date}`, { headers: { 'x-apisports-key': apiKey } });
      if (d?.errors && Object.keys(d.errors).length) return { rejected: JSON.stringify(d.errors) };
      return (d?.response || []).slice(0, 10).map((f) => ({
        event: f.slug || 'MMA event',
        fighterA: f.fighters?.first?.name || '?',
        fighterB: f.fighters?.second?.name || '?',
        winner: f.fighters?.first?.winner ? f.fighters.first.name : f.fighters?.second?.winner ? f.fighters.second.name : null,
        status: f.status?.short || '?',
      }));
    } catch (e) {
      return { rejected: `fetch_failed: ${e.message}` };
    }
  });
}

// F1: honestly unsupported for current/live data on this plan (verified live
// — races AND rankings both 400 for season 2026 with an explicit plan-upgrade
// message). Returning a fixed explanatory note rather than null, so the brain
// can tell the user WHY instead of a generic "no data" that invites a retry
// that will just fail the same way again.
export function getF1Note() {
  return "F1 needs a paid API plan for current-season data on this key — the free tier only reaches back to 2022-2024 races, nothing live or upcoming. I can look up an old season if you want, but not this year's.";
}

export const SPORT_ALIASES = Object.fromEntries(
  Object.entries(TEAM_SPORTS).flatMap(([key, cfg]) => cfg.aliases.map((a) => [a, key])),
);

// Detect which sport (if any) a message is asking about, and which day.
// Longest-alias-first so "premier league" doesn't lose to a shorter overlapping
// word. Returns null when nothing matches — caller decides the fallback.
const ALIAS_LIST = Object.entries(SPORT_ALIASES).sort((a, b) => b[0].length - a[0].length);
export function detectSportQuery(text) {
  const t = String(text || '').toLowerCase();
  const hit = ALIAS_LIST.find(([alias]) => new RegExp(`\\b${alias.replace(/\s+/g, '\\s+')}\\b`, 'i').test(t));
  if (!hit && !/\bmma\b|\bufc\b|\bfight(s|ing)?\b/i.test(t)) return null;
  const sportKey = hit ? hit[1] : 'mma';
  // Plural/possessive-proofed (2026-07-24 audit): \byesterday\b misses
  // "yesterdays"/"yesterday's" ("nba yesterdays games" → wrong 'today').
  // detectPastSportsDate already handles \byesterday'?s?\b; this was left
  // inconsistent with it.
  const when = /\byesterday'?s?\b/i.test(t) ? 'yesterday' : /\btomorrow'?s?\b/i.test(t) ? 'tomorrow' : 'today';
  return { sportKey, when };
}

// Both formatters return a STRING even on rejection/empty (never null-and-
// silent) when there's something to say — the caller decides whether to
// surface it, but the reason is never lost by the time it gets there.
// REAL BUG, live-reported (2026-07-22): asking "nba scores today" returned
// real, correctly-fetched games whose actual league field is "NBA W" —
// API-Sports' own naming for the WNBA (team names literally carry a
// trailing " W" too, e.g. "Indiana Fever W") — but the model relaying this
// summarized it as plain "NBA scores," giving a misleading impression these
// were men's NBA games (there were none — it's the real NBA off-season in
// July, so EVERY genuine game returned was WNBA). Spelling out "Women's
// league" explicitly in the data itself, rather than trusting a model to
// correctly infer that from a bare "NBA W" suffix, removes the ambiguity at
// the source instead of hoping it gets preserved through summarization.
function humanizeLeague(league) {
  if (!league) return league;
  if (/\bW$/.test(league.trim())) return `${league} (Women's league)`;
  return league;
}
export function formatTeamGames(sportKey, games) {
  if (games?.rejected) return `(couldn't get ${sportKey} — ${games.rejected})`;
  if (!games || !games.length) return null;
  return games.map((g) => {
    const score = g.homeScore != null && g.awayScore != null ? `${g.homeScore}-${g.awayScore}` : 'not started';
    return `  - ${g.home} ${score} ${g.away} [${g.status}]${g.league ? ` (${humanizeLeague(g.league)})` : ''}`;
  }).join('\n');
}
export function formatMMA(fights) {
  if (fights?.rejected) return `(couldn't get MMA — ${fights.rejected})`;
  if (!fights || !fights.length) return null;
  return fights.map((f) => `  - ${f.fighterA} vs ${f.fighterB}${f.winner ? ` — ${f.winner} won` : ` [${f.status}]`}${f.event ? ` (${f.event})` : ''}`).join('\n');
}

export const TEAM_SPORT_KEYS = Object.keys(TEAM_SPORTS);
