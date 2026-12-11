// Finds the chat ID Sammy should send alerts to.
// Usage: 1) open your bot in Telegram and send it any message (e.g. "hi")
//        2) run: node scripts/telegram-chat-id.mjs
//        3) copy the printed TELEGRAM_CHAT_ID line into .env
// Reads the token from .env; never prints it.
import 'dotenv/config';

const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (!token) {
  console.log('TELEGRAM_BOT_TOKEN is not set in .env yet. Add it first, then run this again.');
  process.exit(1);
}

const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(10_000) });
const json = await res.json().catch(() => null);
if (!res.ok || json?.ok !== true) {
  console.log(`Telegram rejected the token (${String(json?.description || res.status).slice(0, 120)}). Check TELEGRAM_BOT_TOKEN in .env.`);
  process.exit(1);
}

const chats = new Map();
for (const u of json.result || []) {
  const c = u.message?.chat || u.edited_message?.chat || u.channel_post?.chat;
  if (c) chats.set(String(c.id), c.first_name || c.title || c.username || '');
}

if (chats.size === 0) {
  console.log('No messages found yet. Open your bot in Telegram, send it "hi", then run this again.');
  process.exit(0);
}
for (const [id, name] of chats) console.log(`TELEGRAM_CHAT_ID=${id}   (${name})`);
