// Phase 9 — login walls: notice them, pause the mission, let the user log in, then carry on.
//
// A login wall is decided from what is VISIBLE on the page, never from the URL alone ("account" or "auth" in a URL is not a wall:
// an account-settings page is not a sign-in page). It is a wall when:
//   • a password field is visible, or
//   • a visible form or dialog is headed/labelled/submitted as "log in" / "sign in" / "login" AND has a field to type into
//     (email, phone, username), which is how two-step logins start (email first, password on the next screen).
// Sammy never types passwords or reads them: the user logs in themself, in Sammy Browser, and saved sessions do the rest.

/** Runs IN THE PAGE (via cdpEvaluate). Returns plain facts; the decision is made by classifyLoginWall (pure, tested). */
export const LOGIN_FACTS_JS = `() => {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0.05 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
  const txt = (el) => (el && (el.getAttribute('aria-label') || el.innerText || el.value || el.textContent || '') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const passwords = [...document.querySelectorAll('input[type=password]')].filter(vis).length;
  const boxes = [...document.querySelectorAll('form, [role=dialog], dialog, [aria-modal=true]')].filter(vis).slice(0, 12).map((f) => {
    const heads = [...f.querySelectorAll('h1,h2,h3,legend,[role=heading]')].map(txt).filter(Boolean).slice(0, 3);
    const buttons = [...f.querySelectorAll('button,[type=submit],[role=button]')].filter(vis).map(txt).filter(Boolean).slice(0, 6);
    const fields = [...f.querySelectorAll('input')].filter(vis).filter((i) => !['hidden','checkbox','radio','submit','button','search'].includes((i.type || 'text').toLowerCase()))
      .map((i) => ({ type: (i.type || 'text').toLowerCase(), auto: i.autocomplete || '', name: (i.name || i.id || i.placeholder || i.getAttribute('aria-label') || '').slice(0, 40) })).slice(0, 6);
    return { label: (f.getAttribute('aria-label') || '').slice(0, 120), heads, buttons, fields };
  });
  const title = document.title || ''; const h1 = txt(document.querySelector('h1'));
  return { url: location.href, title, h1, passwords, boxes };
}`;

const SIGNIN = /\b(log ?in|sign ?in|login|signin|log on|sign on)\b/i;
const NOT_SIGNIN = /\b(sign ?up|register|create (an )?account|subscribe|newsletter|search)\b/i;
const IDENTITY_FIELD = (f) => /^(email|tel|text|number)$/.test(f.type) && (/email|user|login|phone|mobile|identifier|account|id\b/i.test(`${f.auto} ${f.name}`) || f.type === 'email' || f.type === 'tel');

/** Pure decision over LOGIN_FACTS_JS output → { wall:boolean, why, site } */
export function classifyLoginWall(facts) {
  if (!facts || typeof facts !== 'object') return { wall: false, why: 'no page facts' };
  const site = siteName(facts.url);
  if (Number(facts.passwords) > 0) return { wall: true, why: 'a password field is showing', site };
  for (const b of facts.boxes || []) {
    const words = [b.label, ...(b.heads || []), ...(b.buttons || [])].join(' | ');
    if (!SIGNIN.test(words)) continue;
    if (NOT_SIGNIN.test(words) && !SIGNIN.test([...(b.heads || []), ...(b.buttons || [])].join(' '))) continue;
    if ((b.fields || []).some(IDENTITY_FIELD)) return { wall: true, why: `a "${(b.heads?.[0] || b.buttons?.find((x) => SIGNIN.test(x)) || 'sign in').slice(0, 40)}" form is showing`, site };
  }
  return { wall: false, why: 'no visible sign-in form', site };
}

export function siteName(url) {
  try { const h = new URL(String(url)).hostname.replace(/^www\./, ''); const parts = h.split('.'); return parts.length > 2 ? parts.slice(-2).join('.') : h; } catch { return ''; }
}

/** Read the active page and decide. Any failure to read = "not a wall" (never park a mission on a guess). */
export async function checkLoginWall(evaluate) {
  try { const facts = await evaluate(LOGIN_FACTS_JS); return { ...classifyLoginWall(facts), url: facts?.url || '' }; }
  catch { return { wall: false, why: 'page not readable' }; }
}

/** Tools after which the page may have become a login wall. */
export const LOGIN_CHECK_AFTER = new Set(['browser_navigate', 'browser_open', 'browser_click', 'browser_act', 'click_control', 'browser_search', 'open_result', 'browser_open_result', 'browser_type']);
