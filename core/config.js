import { c } from '../utils/colors.js';

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG + ENV VALIDATION
// Reads process.env at call time (after dotenv has loaded) and reports clearly
// what's wired and what's missing. Sammy never silently half-works.
// ─────────────────────────────────────────────────────────────────────────────

const clean = (k) => k && !k.startsWith('your_') ? k : null;

export function getConfig() {
  // Was hardcoded to only report keys 1-4 / 1-2 — a founder loading 100+ keys
  // would see a startup report claiming just 4 were configured. Scan the full
  // range so the diagnostic never lies about what's actually wired.
  const groqKeys = [];
  for (let i = 1; i <= 200; i++) { const k = clean(process.env[`GROK_API_KEY_${i}`]); if (k) groqKeys.push(k); }
  const geminiKeys = [];
  for (let i = 1; i <= 200; i++) { const k = clean(process.env[`GEMINI_API_KEY_${i}`]); if (k) geminiKeys.push(k); }

  return {
    user:    process.env.USER_NAME || 'friend',
    city:    process.env.USER_CITY || '',
    github:  process.env.GITHUB_USERNAME || '',
    brain: {
      groqKeys: groqKeys.length,
      geminiKeys: geminiKeys.length,
      hasAnyBrain: groqKeys.length > 0 || geminiKeys.length > 0,
    },
    integrations: {
      notion:  !!clean(process.env.NOTION_TOKEN),
      news:    !!clean(process.env.NEWSAPI_KEY),
      github:  !!process.env.GITHUB_USERNAME,
    },
  };
}

// Returns { ok, fatal, warnings }. fatal=true only when Sammy literally cannot think.
export function validateConfig() {
  const cfg = getConfig();
  const warnings = [];

  if (!cfg.brain.hasAnyBrain) {
    return {
      ok: false,
      fatal: true,
      message: 'No AI keys found. Sammy needs at least one free Groq or Gemini key in .env to think.',
      cfg,
      warnings,
    };
  }

  if (cfg.brain.groqKeys === 0) warnings.push('No Groq keys — running on Gemini only (slower fallback path).');
  if (cfg.brain.geminiKeys === 0) warnings.push('No Gemini fallback — if Groq is down, Sammy uses cached replies.');
  if (!cfg.integrations.news) warnings.push('No NewsAPI key — news sections will be skipped.');
  if (!cfg.integrations.notion) warnings.push('No Notion token — schedule/reminders disabled (optional).');

  return { ok: true, fatal: false, cfg, warnings };
}

// ── Live location-move detection ─────────────────────────────────────────────
// Pure text→city-string parser for "I'm in Tenali now" / "I moved to
// Varanasi" / "I am living in <city>" style location statements. Pulled out
// of server.js (2026-07-29) as its own exported, independently-testable
// function — the inline regex it replaces had a real, live-reported bug (see
// docs/sammy-build/42): "I am living in X man would you change my
// location to it" never matched at all, because (1) "living in"/"staying
// in"/"based in"/"located in"/the explicit "change my location to X" phrasing
// were never recognized lead-ins (only present-simple "i live in" was), and
// (2) the old pattern demanded the city be the very LAST thing in the
// message, so any trailing words after it (normal in real run-on speech)
// broke the match outright. Fixed here: wider lead-ins, and the city capture
// is bounded to 1-3 words (real city names are almost never longer) guarded
// by a small stoplist of common trailing connector/filler words, instead of
// requiring end-of-message. Returns the raw matched city text (untrimmed
// casing) or null — the caller still owns geocoding/trust-tier/persistence,
// this only answers "did the message name a place, and which words are it".
const LOC_TRAILING_STOP = '(?:now|man|bro|dude|please|pls|and|so|which|would|who|today|currently|these|days|change|update|okay|ok|for|from|since|only|just)';
const LOCATION_MOVE_RE = new RegExp(
  `\\b(?:i(?:'m| am)(?: now)? (?:in|living in|staying in|based in|located in)|i(?:'m| am) actually in|` +
  `i(?:'ve| have) moved to|i moved to|i'?m at|i live in|i stay in|` +
  `change my location to|update my location to|set my location to)\\s+` +
  `((?!${LOC_TRAILING_STOP}\\b)[a-z][a-z.'-]*(?:\\s+(?!${LOC_TRAILING_STOP}\\b)[a-z][a-z.'-]*){0,2})`,
  'i',
);
export function detectLocationMove(message) {
  const m = String(message || '').match(LOCATION_MOVE_RE);
  return m ? m[1].trim() : null;
}

// Prints a one-glance startup banner. Call after dotenv is loaded.
export function printStartupReport() {
  const { fatal, message, cfg, warnings } = validateConfig();

  if (fatal) {
    console.log(c.error(`\n  ⚠ STARTUP BLOCKED: ${message}\n`));
    console.log(c.dim('  Get a free Groq key at console.groq.com or Gemini at aistudio.google.com,'));
    console.log(c.dim('  paste it into .env, then run again. Sammy stays ₹0.\n'));
    return false;
  }

  const brain = `Groq:${cfg.brain.groqKeys} key${cfg.brain.groqKeys === 1 ? '' : 's'}  ·  Gemini:${cfg.brain.geminiKeys}`;
  const intg = [
    cfg.integrations.notion ? 'Notion ✓' : 'Notion ✗',
    cfg.integrations.news   ? 'News ✓'   : 'News ✗',
    cfg.integrations.github ? `GitHub @${cfg.github}` : 'GitHub ✗',
  ].join('  ·  ');

  console.log(c.dim(`  Brain: ${brain}   |   ${intg}`));
  warnings.forEach(w => console.log(c.dim(`  · ${w}`)));
  return true;
}
