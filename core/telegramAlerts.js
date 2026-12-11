// ─────────────────────────────────────────────────────────────────────────────
// core/telegramAlerts.js — push Sammy's alerts to the user's own Telegram chat.
//
// Sends guardian nudges and alarm reminders through the user's own bot
// (TELEGRAM_BOT_TOKEN from @BotFather) to their own chat (TELEGRAM_CHAT_ID).
//
// Honest boundaries:
//   • Does nothing unless BOTH variables are set in .env. No token = silent no-op.
//   • Local install only. Hosted accounts never broadcast through the operator's
//     bot — same rule as connectors/telegram/index.js.
//   • The same alert is sent at most once per 24h (dedupe key), so a poll loop
//     or a repeated tick cannot spam the chat.
//   • Never throws, never blocks the caller, and never logs the bot token.
// ─────────────────────────────────────────────────────────────────────────────

const SENT_TTL_MS = 24 * 3600_000;
const MAX_TEXT = 1000;
const _sent = new Map(); // dedupeKey -> sentAt

function config() {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  return token && chatId ? { token, chatId } : null;
}

export function telegramAlertsConfigured() {
  return Boolean(config());
}

function prune(now) {
  for (const [k, t] of _sent) if (now - t > SENT_TTL_MS) _sent.delete(k);
}

/**
 * Send one alert. Resolves to { ok, skipped?, error? }. Never rejects.
 * @param {string} text        what the user should read
 * @param {string} dedupeKey   same key = sent at most once per 24h
 */
export async function sendTelegramAlert(text, dedupeKey) {
  const cfg = config();
  if (!cfg) return { ok: false, skipped: 'not_configured' };

  const now = Date.now();
  prune(now);
  const key = String(dedupeKey || text);
  if (_sent.has(key)) return { ok: true, skipped: 'already_sent' };

  const body = String(text || '').slice(0, MAX_TEXT);
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text: body }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.ok !== true) {
      // Telegram's description never contains the token; the status is enough to act on.
      const reason = String(json?.description || `status ${res.status}`).slice(0, 120);
      console.error('[telegram-alert] not delivered:', reason);
      return { ok: false, error: reason };
    }
    _sent.set(key, now);
    return { ok: true };
  } catch (e) {
    const reason = String(e?.name === 'TimeoutError' ? 'timeout' : (e?.message || e)).slice(0, 120);
    console.error('[telegram-alert] not delivered:', reason);
    return { ok: false, error: reason };
  }
}
