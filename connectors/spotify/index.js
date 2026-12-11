// ── Spotify connector — real Spotify OAuth2 + Web API playback control ──────
// A DIFFERENT capability from agent/actionEngine.js's existing KEYLESS
// play_music action (deep-links via spotify:track:<id> — works without any
// OAuth, but has no real playback control beyond launching a track, no
// device targeting, no pause/resume). This connector adds real Web API
// playback control on the user's actual active device. Trigger phrases are
// deliberately distinct ("...on my spotify account" / "spotify play/pause")
// from the existing bare "play <song>" to avoid routing ambiguity between
// the two paths — this connector never tries to own the bare phrase.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  if (res.status === 204) return null; // Spotify playback endpoints often return no body on success
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

function parsePlayTrack(text) {
  const m = String(text || '').match(/^(?:spotify\s+play|play)\s+(.+?)\s+on\s+my\s+spotify\s+account$/i);
  if (!m) {
    const m2 = String(text || '').match(/^spotify\s+play\s+(.+)$/i);
    if (m2 && m2[1]?.trim()) return { query: m2[1].trim(), summary: m2[1].trim() };
    return null;
  }
  if (!m[1]?.trim()) return null;
  return { query: m[1].trim(), summary: m[1].trim() };
}

function parsePause(text) {
  const t = String(text || '').trim();
  if (/^(pause\s+my\s+spotify|spotify\s+pause)$/i.test(t)) return {};
  return null;
}

export default {
  id: 'spotify',
  name: 'Spotify',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://accounts.spotify.com/authorize',
    tokenUrl: 'https://accounts.spotify.com/api/token',
    clientIdEnv: 'SPOTIFY_CLIENT_ID',
    clientSecretEnv: 'SPOTIFY_CLIENT_SECRET',
    scopes: ['user-read-playback-state', 'user-modify-playback-state', 'playlist-read-private'],
  },

  capabilities: ['play_track', 'pause'],

  actions: [
    {
      id: 'play_track',
      description: 'play a specific song on your Spotify account via real playback control',
      effect: EFFECT.LOCAL_REVERSIBLE,
      commandExample: 'connector:spotify spotify play <song>',
      paramsSchema: { query: 'string' },
      parseCommand: parsePlayTrack,
      execute: async (params, ctx) => {
        try {
          const token = ctx?.token?.accessToken;
          const search = await fetchJson(`https://api.spotify.com/v1/search?q=${encodeURIComponent(params.query)}&type=track&limit=1`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const track = search?.tracks?.items?.[0];
          if (!track) return { ok: false, message: `Couldn't find "${params.query}" on Spotify.` };
          await fetchJson('https://api.spotify.com/v1/me/player/play', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ uris: [track.uri] }),
          });
          return { ok: true, message: `Playing "${track.name}" by ${track.artists?.[0]?.name || 'unknown artist'} on Spotify.` };
        } catch (e) {
          const msg = String(e.message);
          if (/404|NO_ACTIVE_DEVICE/i.test(msg)) return { ok: false, message: 'No active Spotify device found — open Spotify on a device first.' };
          console.error('[connector:spotify] play_track:', e);
          return { ok: false, message: `Couldn't play that on Spotify${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'pause',
      description: 'pause your active Spotify playback',
      effect: EFFECT.LOCAL_REVERSIBLE,
      commandExample: 'connector:spotify spotify pause',
      paramsSchema: {},
      parseCommand: parsePause,
      execute: async (_params, ctx) => {
        try {
          await fetchJson('https://api.spotify.com/v1/me/player/pause', {
            method: 'PUT',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          return { ok: true, message: 'Paused Spotify.' };
        } catch (e) {
          console.error('[connector:spotify] pause:', e);
          return { ok: false, message: `Couldn't pause Spotify${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['playback'],
  health: async (ctx) => {
    try {
      await fetchJson('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
