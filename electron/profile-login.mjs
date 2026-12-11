// Profiles with an email, and logins that fill themselves. Pure rules, so they can be tested without a browser.
const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
export const isEmail = (s) => EMAIL.test(String(s || '').trim()) && String(s).trim().length <= 120;

/** What was typed as a profile name -> { name, email }. An email becomes the profile's email, with its first part as the name. */
export function profileFields(typed) {
  const text = String(typed || '').trim();
  if (isEmail(text)) return { name: text.split('@')[0].slice(0, 30), email: text };
  return { name: text.slice(0, 30), email: '' };
}

/** Passwords are only typed in by themselves on encrypted pages (or this PC's own test pages). */
export function safeToAutofill(origin) {
  try { const u = new URL(origin); return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)); }
  catch { return false; }
}

/** What to fill on a login form: the one saved login for this exact site, else the profile's email, else nothing.
 *  With two or more saved logins the user picks (nothing is guessed). */
export function autofillChoice({ origin, saved = [], email = '' }) {
  if (!safeToAutofill(origin)) return null;
  const mine = saved.filter((x) => x.origin === origin);
  if (mine.length === 1) return { kind: 'saved', entry: mine[0] };
  if (!mine.length && email) return { kind: 'email', email };
  return null;
}
