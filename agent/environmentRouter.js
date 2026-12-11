// ─────────────────────────────────────────────────────────────────────────────
// agent/environmentRouter.js — ENVIRONMENT CONTINUITY / TARGET SELECTION
// (founder reconstruction directive, 2026-08-20: "APP VS ACTION SEPARATION —
// separate WHAT TO DO from WHERE TO DO IT ... the search capability must NOT
// decide the environment based solely on the word 'search'").
//
// THE DEFECT THIS REPLACES (verified in the repo, not assumed):
// agent/actionEngine.js's web_search.match() decided the search TARGET inline,
// from two hardcoded allowlists — SEARCH_AWARE_APPS (literally `new
// Set(['whatsapp'])`) and SEARCH_AWARE_SITES — keyed off a PROCESS-GLOBAL
// `lastAppOpenedName()`. Consequences, all real:
//   1. Any environment not on those lists had NO continuity at all. The
//      founder's own primary example — "open Swiggy" then "search biryani" —
//      silently ran a generic WEB search, because "swiggy" was on neither
//      list. That is a WRONG_ACTION, not a near miss.
//   2. `looksLikeRealWebQuery` (word-count > 3, or containing "near me" /
//      "best" / a question word) BROKE OUT of environment continuity even for
//      listed sites — so "find biryani near me" would leave Swiggy even once
//      Swiggy was listed. Query shape was overriding explicit user context.
//   3. When the environment was unknown, it fell through to a web search
//      SILENTLY — claiming a plausible-looking success for the wrong action
//      rather than admitting it could not act inside that environment.
//
// WHAT THIS DOES INSTEAD: one function that takes the resolved WHERE (active
// environment, per-user, from agent/conversationState.js) plus the WHAT
// (action + query) and returns a typed target decision. It NEVER invents a
// way to act inside an environment it has no real mechanism for — that case
// returns `unsupported_environment` so the caller can be HONEST about it
// (directive §5: "If evidence cannot establish success: UNKNOWN. Not
// SUCCESS."), instead of quietly doing something else.
//
// HONEST SCOPE: this routes SEARCH today, because search is where the
// founder's reported failures concentrate and where a real, verifiable
// in-environment mechanism (a search-results URL) exists. The returned shape
// is deliberately action-agnostic so CLICK/TYPE/READ can route through the
// same resolver later; those are NOT wired yet and are not claimed to be.
// ─────────────────────────────────────────────────────────────────────────────

// Environments Sammy can genuinely perform an in-environment SEARCH in,
// because a real, stable, publicly-navigable search-results URL exists.
// An entry here is a claim that searching this environment ACTUALLY WORKS —
// so nothing goes in without a real URL pattern. Everything absent is handled
// honestly by resolveSearchTarget()'s `unsupported_environment` branch rather
// than being silently redirected to a web search.
export const ENVIRONMENT_SEARCH = {
  youtube: { label: 'YouTube', url: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}` },
  google: { label: 'Google', url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  github: { label: 'GitHub', url: (q) => `https://github.com/search?q=${encodeURIComponent(q)}` },
  wikipedia: { label: 'Wikipedia', url: (q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}` },
  stackoverflow: { label: 'Stack Overflow', url: (q) => `https://stackoverflow.com/search?q=${encodeURIComponent(q)}` },
  reddit: { label: 'Reddit', url: (q) => `https://www.reddit.com/search/?q=${encodeURIComponent(q)}` },
  amazon: { label: 'Amazon', url: (q) => `https://www.amazon.in/s?k=${encodeURIComponent(q)}` },
  flipkart: { label: 'Flipkart', url: (q) => `https://www.flipkart.com/search?q=${encodeURIComponent(q)}` },
  netflix: { label: 'Netflix', url: (q) => `https://www.netflix.com/search?q=${encodeURIComponent(q)}` },
  x: { label: 'X', url: (q) => `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query` },
  gmail: { label: 'Gmail', url: (q) => `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(q)}` },
  drive: { label: 'Drive', url: (q) => `https://drive.google.com/drive/search?q=${encodeURIComponent(q)}` },
  // Google Docs files live IN Drive; Drive search surfaces them, so this
  // reuses the real Drive search rather than inventing a Docs-specific URL.
  docs: { label: 'Docs', url: (q) => `https://drive.google.com/drive/search?q=${encodeURIComponent(q)}` },
  linkedin: { label: 'LinkedIn', url: (q) => `https://www.linkedin.com/search/results/all/?keywords=${encodeURIComponent(q)}` },
  facebook: { label: 'Facebook', url: (q) => `https://www.facebook.com/search/top/?q=${encodeURIComponent(q)}` },
  // Food delivery — the founder's own primary reconstruction example
  // ("open Swiggy" → "search biryani nearby" must stay in Swiggy).
  swiggy: { label: 'Swiggy', url: (q) => `https://www.swiggy.com/search?query=${encodeURIComponent(q)}` },
  zomato: { label: 'Zomato', url: (q) => `https://www.zomato.com/india/search?q=${encodeURIComponent(q)}` },
  spotify: { label: 'Spotify', url: (q) => `https://open.spotify.com/search/${encodeURIComponent(q)}` },
};

// Environments that are genuinely ACTIVE but that Sammy has no real
// in-environment search mechanism for. Listed explicitly (rather than
// inferred) so the honest "I can't search inside this" message can name the
// environment properly instead of guessing. Anything not in either table is
// treated as "not a searchable environment" and simply doesn't hijack a
// normal web search.
export const KNOWN_UNSEARCHABLE_ENVIRONMENTS = {
  whatsapp: { label: 'WhatsApp', why: 'its chat search is inside the app, not a link I can open' },
  telegram: { label: 'Telegram', why: 'its search is inside the app, not a link I can open' },
  discord: { label: 'Discord', why: 'its search is inside the app, not a link I can open' },
  instagram: { label: 'Instagram', why: 'it has no stable public search link I can open directly' },
  notion: { label: 'Notion', why: 'its search is inside your workspace, not a link I can open' },
  figma: { label: 'Figma', why: 'its search is inside the app, not a link I can open' },
  canva: { label: 'Canva', why: 'its search is inside the app, not a link I can open' },
};

// ── Environment name canonicalization ───────────────────────────────────────
// An environment arrives named however the USER said it — "yt", "YouTube",
// "youtube.com", "whatsapp web". The capability tables above are keyed by ONE
// canonical name per environment, so every lookup must normalize first.
// Real bug this closes (caught by the paraphrase battery immediately after
// this router was built): `open yt` recorded the active environment as "yt",
// `ENVIRONMENT_SEARCH['yt']` was undefined, and continuity silently died for
// the single most common way people write YouTube — the feature would have
// looked fine in testing with the long spelling and broken in real use.
// Aliases are equivalence facts about the world, not per-app special cases:
// each line says "these strings name the same environment".
const ENVIRONMENT_ALIASES = {
  yt: 'youtube', 'youtube.com': 'youtube', 'yt.com': 'youtube',
  wa: 'whatsapp', 'whatsapp web': 'whatsapp', 'web.whatsapp.com': 'whatsapp',
  ig: 'instagram', insta: 'instagram', 'instagram.com': 'instagram',
  fb: 'facebook', 'facebook.com': 'facebook',
  twitter: 'x', 'twitter.com': 'x', 'x.com': 'x',
  amzn: 'amazon', 'amazon.in': 'amazon', 'amazon.com': 'amazon',
  'google.com': 'google', googl: 'google',
  'mail.google.com': 'gmail', googlemail: 'gmail',
  'drive.google.com': 'drive', 'google drive': 'drive',
  'docs.google.com': 'docs', 'google docs': 'docs',
  'netflix.com': 'netflix',
  'swiggy.com': 'swiggy',
  'zomato.com': 'zomato',
  'flipkart.com': 'flipkart',
  'linkedin.com': 'linkedin',
  'reddit.com': 'reddit',
  'github.com': 'github', gh: 'github',
  'stackoverflow.com': 'stackoverflow', so: 'stackoverflow', stackoverflow: 'stackoverflow',
  'en.wikipedia.org': 'wikipedia', wiki: 'wikipedia', 'wikipedia.org': 'wikipedia',
};

export function canonicalEnvironment(name) {
  let n = String(name || '').toLowerCase().trim();
  if (!n) return '';
  n = n.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  if (ENVIRONMENT_ALIASES[n]) return ENVIRONMENT_ALIASES[n];
  // A bare "<known>.com" not in the alias table still canonicalizes to its
  // stem, so a new site added to ENVIRONMENT_SEARCH works via its domain too
  // without needing its own alias line.
  const stem = n.replace(/\.(com|in|org|net|co|io|gov)(\.[a-z]{2})?$/, '');
  if (ENVIRONMENT_SEARCH[stem] || KNOWN_UNSEARCHABLE_ENVIRONMENTS[stem]) return stem;
  return n;
}

// Does this environment support a real in-environment search?
export function canSearchIn(envName) {
  return !!ENVIRONMENT_SEARCH[canonicalEnvironment(envName)];
}

// ── The core resolver: WHERE should this search actually happen? ────────────
// Inputs are already-resolved facts, never raw text:
//   activeEnvironment — { name, type, source, at, ageMs } | null (per-user)
//   query             — what to search for
//   explicitTarget    — an environment the USER named in this very message
//                       (always wins; the user's explicit word beats context)
//
// Returns one of:
//   { mode: 'in_environment', environment, label, url }
//       → a real in-environment search that genuinely works.
//   { mode: 'unsupported_environment', environment, label, why }
//       → the user IS in an environment, but Sammy has no honest way to
//         search inside it. Caller must SAY SO, not silently web-search.
//   { mode: 'web' }
//       → no active environment worth honoring; a normal web search is
//         genuinely the right action.
export function resolveSearchTarget({ activeEnvironment = null, query = '', explicitTarget = null } = {}) {
  const q = String(query || '').trim();
  if (!q) return { mode: 'web' };

  // 1. An environment the user named IN THIS MESSAGE always wins over
  //    remembered context — an explicit instruction is stronger evidence
  //    than continuity ("search netflix" while YouTube is open means Netflix).
  const explicit = canonicalEnvironment(explicitTarget);
  if (explicit) {
    const hit = ENVIRONMENT_SEARCH[explicit];
    if (hit) return { mode: 'in_environment', environment: explicit, label: hit.label, url: hit.url(q) };
    const un = KNOWN_UNSEARCHABLE_ENVIRONMENTS[explicit];
    if (un) return { mode: 'unsupported_environment', environment: explicit, label: un.label, why: un.why };
    return { mode: 'web' };
  }

  // 2. Otherwise honor the ACTIVE ENVIRONMENT — the whole point of continuity.
  //    Deliberately NOT gated on query shape. The old code broke continuity
  //    whenever the query was longer than 3 words or contained "near me" /
  //    "best" / a question word — which is exactly the shape of a real
  //    in-app query ("biryani near me" in Swiggy, "best noise cancelling
  //    headphones" in Amazon). Query wording is not evidence about WHERE the
  //    user wants to act; the environment they just opened is.
  const envName = canonicalEnvironment(activeEnvironment?.name);
  if (!envName) return { mode: 'web' };

  const searchable = ENVIRONMENT_SEARCH[envName];
  if (searchable) {
    return { mode: 'in_environment', environment: envName, label: searchable.label, url: searchable.url(q) };
  }
  const unsearchable = KNOWN_UNSEARCHABLE_ENVIRONMENTS[envName];
  if (unsearchable) {
    return { mode: 'unsupported_environment', environment: envName, label: unsearchable.label, why: unsearchable.why };
  }
  // Active environment exists but isn't a known searchable/unsearchable
  // surface (e.g. Notepad, a random desktop app). Searching the web is the
  // genuinely reasonable action there — a text editor being open is no
  // reason to refuse a web search.
  return { mode: 'web' };
}
