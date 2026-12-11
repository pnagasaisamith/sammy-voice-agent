// ── Google Calendar connector — real Google OAuth2 + Calendar REST API ──────
// Shares Google's identity platform with connectors/gmail and connectors/drive
// (same GOOGLE_CLIENT_ID/SECRET, connector-specific scope). See
// connectors/oauth.js for the fully generic authorize/callback/refresh flow
// this manifest's `oauth` block drives.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body, leave null */ }
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

// Parse a "H(:MM)?(am|pm)?" clock time into { h, min }. Pure, no guessing —
// returns null on anything ambiguous.
function parseTimeOfDay(str) {
  const m = String(str || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const ap = m[3]?.toLowerCase();
  if (h > 23 || min > 59) return null;
  if (ap) {
    if (h > 12 || h < 1) return null;
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
  }
  return { h, min };
}

// Deliberately small: real ISO-ish timestamps, or "today"/"tomorrow <time>".
// Anything else returns null rather than guessing a wrong timestamp.
function parseWhen(str) {
  const s = String(str || '').trim();
  if (!s) return null;

  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d;
  }

  const rel = s.match(/^(today|tomorrow)\s+(.+)$/i);
  if (rel) {
    const tod = parseTimeOfDay(rel[2]);
    if (!tod) return null;
    const d = new Date();
    if (rel[1].toLowerCase() === 'tomorrow') d.setDate(d.getDate() + 1);
    d.setHours(tod.h, tod.min, 0, 0);
    return d;
  }

  return null;
}

function parseCreateEvent(text) {
  const t = String(text || '');
  let title, whenStr;

  let m = t.match(/^add\s+event\s+(.+?)\s+at\s+(.+)$/i);
  if (m) {
    title = m[1].trim();
    whenStr = m[2].trim();
  } else {
    m = t.match(/^schedule\s+(.+?)\s+on\s+(.+?)\s+at\s+(.+)$/i);
    if (m) {
      title = m[1].trim();
      whenStr = `${m[2].trim()} ${m[3].trim()}`;
    } else {
      return null;
    }
  }
  if (!title) return null;

  const start = parseWhen(whenStr);
  if (!start) return null; // genuinely can't parse a real timestamp — never guess

  const end = new Date(start.getTime() + 60 * 60 * 1000); // default 1-hour event
  return {
    title,
    startISO: start.toISOString(),
    endISO: end.toISOString(),
    summary: `"${title}" at ${start.toISOString()}`,
  };
}

function parseListEvents(text) {
  const t = String(text || '').trim();
  if (/^(what'?s\s+on\s+my\s+calendar|list\s+(my\s+)?events|what\s+do\s+i\s+have\s+today)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'calendar',
  name: 'Google Calendar',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scopes: ['https://www.googleapis.com/auth/calendar.events'],
  },

  capabilities: ['create_event', 'list_events'],

  actions: [
    {
      id: 'create_event',
      description: 'add an event to your Google Calendar',
      // Your own calendar, trivially deletable — same class as a device
      // schedule add elsewhere in this codebase. NOT outbound: no other
      // person is directly contacted by default (no attendees added).
      effect: EFFECT.LOCAL_REVERSIBLE,
      commandExample: 'connector:calendar add event <title> at <time>',
      paramsSchema: { title: 'string', startISO: 'string', endISO: 'string' },
      parseCommand: parseCreateEvent,
      execute: async (params, ctx) => {
        try {
          await fetchJson('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ctx?.token?.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              summary: params.title,
              start: { dateTime: params.startISO },
              end: { dateTime: params.endISO },
            }),
          });
          return { ok: true, message: `Added "${params.title}" to your calendar at ${params.startISO}.` };
        } catch (e) {
          console.error('[connector:calendar] create_event:', e);
          return { ok: false, message: `Couldn't add that to your calendar${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_events',
      description: "list what's on your Google Calendar",
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:calendar what's on my calendar",
      paramsSchema: {},
      parseCommand: parseListEvents,
      execute: async (_params, ctx) => {
        try {
          const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
          url.searchParams.set('timeMin', new Date().toISOString());
          url.searchParams.set('maxResults', '10');
          url.searchParams.set('singleEvents', 'true');
          url.searchParams.set('orderBy', 'startTime');
          const json = await fetchJson(url.toString(), { headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` } });
          const events = json?.items || [];
          if (!events.length) return { ok: true, message: 'Nothing on your calendar.' };
          const lines = events.map((e) => `${e.summary || '(untitled)'} (${e.start?.dateTime || e.start?.date || 'unknown time'})`).join('; ');
          return { ok: true, message: `On your calendar: ${lines}.`, data: events };
        } catch (e) {
          console.error('[connector:calendar] list_events:', e);
          return { ok: false, message: `Couldn't check your calendar right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['events'],

  health: async (ctx) => {
    try {
      await fetchJson('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },

  rateLimit: { requestsPerMinute: 60 },
};
