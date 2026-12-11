// agent/computer/pageState.js — page-side JavaScript (as source text) that reads WHAT A PAGE LOOKS LIKE right now, so an
// action can be compared before and after. Shared by the CDP click (cdpAutomation.js) and the effect tracker (v3/effect.js).
//
// It runs INSIDE the page, so it is a string. Rules for editing it: no backticks, no ${ sequences, and every regex
// backslash is doubled (this is a template literal).
//
// Nothing here knows a site, a phrase or an example. It reads standard structure only: ARIA state, form state, <dialog> and
// role=dialog, focus, URL/title, and the size of the page.

export const PAGE_STATE_SRC = `
  const __norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const __vis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
  };
  const __label = (el) => {
    const a = el.getAttribute('aria-label'); if (__norm(a)) return __norm(a).slice(0, 60);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = __norm(lb.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ')); if (t) return t.slice(0, 60); }
    // A text field's name is never what is typed in it (that is its value); a button's value is its caption.
    const isField = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(submit|button|reset)$/i.test(el.getAttribute('type') || '');
    const t = __norm(isField ? el.innerText : (el.innerText || el.value || '')); if (t) return t.slice(0, 60);
    const inner = el.querySelector && el.querySelector('[aria-label]'); if (inner && __norm(inner.getAttribute('aria-label'))) return __norm(inner.getAttribute('aria-label')).slice(0, 60);
    const img = el.querySelector && el.querySelector('img[alt]'); if (img && __norm(img.getAttribute('alt'))) return __norm(img.getAttribute('alt')).slice(0, 60);
    return __norm(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '').slice(0, 60);
  };
  const __role = (el) => {
    const r = el.getAttribute('role'); if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'input') { const ty = (el.getAttribute('type') || 'text').toLowerCase(); return ty === 'checkbox' ? 'checkbox' : ty === 'radio' ? 'radio' : (ty === 'submit' || ty === 'button') ? 'button' : 'textbox'; }
    if (t === 'textarea') return 'textbox';
    if (t === 'select') return 'combobox';
    return t === 'button' ? 'button' : t;
  };
  const __state = (el) => ({
    tag: el.tagName.toLowerCase(),
    role: __role(el),
    label: __label(el),
    pressed: el.getAttribute('aria-pressed'),
    expanded: el.getAttribute('aria-expanded'),
    checked: (el.checked === true || el.checked === false) ? String(el.checked) : el.getAttribute('aria-checked'),
    selected: el.getAttribute('aria-selected'),
    value: (el.tagName === 'SELECT' || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.type !== 'password' ? String(el.value || '').slice(0, 40) : null,
    disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
    connected: el.isConnected === true,
    visible: __vis(el),
  });
  const __dialogName = (d) => {
    const a = __norm(d.getAttribute('aria-label')); if (a) return a.slice(0, 60);
    const lb = d.getAttribute('aria-labelledby');
    if (lb) { const t = __norm(lb.split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ')); if (t) return t.slice(0, 60); }
    const h = d.querySelector('h1,h2,h3,[role=heading]'); if (h && __norm(h.textContent)) return __norm(h.textContent).slice(0, 60);
    return __norm(d.innerText).slice(0, 40);
  };
  const __sig = () => {
    const act = document.activeElement;
    const editable = act && act !== document.body && (/^(INPUT|TEXTAREA|SELECT)$/.test(act.tagName) || act.isContentEditable);
    const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')].filter(__vis).map(__dialogName);
    return {
      url: location.href,
      title: document.title,
      textLen: ((document.body && document.body.innerText) || '').length,
      elCount: document.getElementsByTagName('*').length,
      focus: act && act !== document.body ? { role: __role(act), label: __label(act), editable: Boolean(editable) } : null,
      dialogs,
      clicked: window.__sammyClicked ? __state(window.__sammyClicked) : null,
    };
  };
`;

/** Source of a page function that returns the signature of the page now (including the last clicked element). */
export const SIGNATURE_FN = `() => { ${PAGE_STATE_SRC} return __sig(); }`;

/**
 * Source of a page function that finds the interactive element at a screen point, remembers it as the clicked element and
 * returns its state BEFORE the click. For real mouse clicks that choose their target by coordinates.
 */
export function markAtFn(x, y) {
  return `() => { ${PAGE_STATE_SRC}
    let el = document.elementFromPoint(${Number(x) || 0}, ${Number(y) || 0}); if (!el) return null;
    el = el.closest('button,[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=checkbox],[aria-pressed],[aria-expanded],a[href],input,select,textarea,[onclick],[tabindex="0"]') || el;
    window.__sammyClicked = el; return __state(el); }`;
}
