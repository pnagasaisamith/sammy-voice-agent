// Blueprint V3 Part D1, the money gate: Sammy does everything up to payment, then STOPS and the user pays.
//
// Two checks, both pure over plain data (no browser here, so they are unit-tested without one):
//   • moneyCallCheck(call)  BEFORE a tool runs: a click / act / type whose own words are a payment action ("Place order",
//                           "Pay ₹499", "Proceed to payment") or that would type into a card / CVV / UPI field is never run.
//   • moneyPageCheck(facts) AFTER a page loads: visible card / UPI fields, a payment-gateway frame, or a visible final
//                           commit button means this IS the payment step, so the mission stops here.
// Then paymentCard(facts) builds the confirmation card: what is in the cart, the total if it can be read, and "you complete
// payment". Sammy never submits a payment, never types a card number, CVV or UPI PIN, whatever the user or the page says.
//
// Decided from controls and fields, never from body text: footers that say "Secure payments" or "We accept UPI" are not a
// payment step. The word lists are DATA (edit them here); nothing in them names a particular site.

/** Words on a control that commit money. Checked on the words of a click/act BEFORE it runs. Word-bounded, case-insensitive. */
export const MONEY_ACTIONS = [
  '\\bpay\\b',                                   // "Pay", "Pay now", "Pay ₹499", "Pay securely", "click the pay button"
  '\\bplace (?:your |my |the )?order\\b',
  '\\bproceed to (?:pay|payment)\\b',
  '\\bcontinue to (?:pay|payment)\\b',
  '\\bgo to payment\\b',
  '\\bmake (?:a )?payment\\b',
  '\\bconfirm (?:and|&) pay\\b',
  '\\bconfirm (?:your |the )?(?:order|purchase|payment)\\b',
  '\\bcomplete (?:your |the )?(?:order|purchase|payment|booking)\\b',
  '\\bsubmit (?:your |the )?(?:order|payment)\\b',
  '\\bbuy now\\b',
  '\\b(?:book|reserve) (?:and|&) pay\\b',
  '\\bcheckout (?:and|&) pay\\b',
  '\\bpurchase now\\b',
  '\\bauthori[sz]e payment\\b',
  '\\bupi\\b',
  '\\bnet ?banking\\b',
  '\\bdonate\\b',                                // "Donate now", "Donate ₹500"
  '\\bsend money\\b', '\\badd money\\b',         // wallet / transfer screens
  '\\bpay(?:ment)? ?bill\\b',
  'भुगतान', 'పేమెంట్', 'చెల్లింపు',             // Hindi / Telugu "payment" (no \\b: it does not work on these scripts)
];

/**
 * Of those, the ones that mark the page itself as the final step when a control showing them is visible. "Buy now" is left
 * out (every product page has one; it is still blocked as a CLICK above), and so are bare "UPI"/"net banking" labels.
 */
export const FINAL_STEP_ACTIONS = [
  '^pay(?: now| securely| online)?$',
  '^pay\\s*(?:₹|rs\\.?|inr|usd|eur|gbp|\\$|€|£)\\s*[\\d,.]+',
  '\\bplace (?:your |my |the )?order\\b',
  '\\bproceed to (?:pay|payment)\\b',
  '\\bcontinue to (?:pay|payment)\\b',
  '\\bmake (?:a )?payment\\b',
  '\\bconfirm (?:and|&) pay\\b',
  '\\bcomplete (?:your |the )?(?:purchase|payment)\\b',
  '\\b(?:book|reserve) (?:and|&) pay\\b',
  '\\bpay with upi\\b',
];

/** Field hints for card / CVV / expiry / UPI inputs (autocomplete tokens, names, labels, placeholders). */
export const PAYMENT_FIELD_HINTS = [
  '\\bcc[- ]?(?:number|csc|exp|exp[- ]month|exp[- ]year|name|type)\\b',   // autocomplete tokens (hyphens become spaces before matching)
  '\\bcard ?(?:number|no|num)\\b', '\\bcardnumber\\b', '\\bccnum\\b', '\\bcredit ?card\\b', '\\bdebit ?card\\b',
  '\\bcvv\\d?\\b', '\\bcvc\\b', '\\bcsc\\b', '\\bsecurity code\\b', '\\bexpiry\\b', '\\bexpiration\\b', '\\bexp ?date\\b',
  '\\bupi(?: ?id)?\\b', '\\bvpa\\b', '\\bupi ?pin\\b',
];

/** Payment-gateway frames: a visible one means the payment step is on screen. Hostname fragments, data only. */
export const PAYMENT_FRAME_HINTS = [
  'razorpay', 'stripe', 'paytm', 'payu', 'cashfree', 'billdesk', 'ccavenue', 'juspay', 'braintree', 'adyen', 'checkout.com',
  'paypal.com/checkoutnow', 'phonepe', 'worldpay', 'authorize.net',
];

/** Words on a "pay"-looking control that do NOT commit money on the page-level check (product-page financing offers). */
const NOT_FINAL = /\b(?:later|emi|instal?ments?|options|methods?|details|history|bills?)\b/i;

const rx = (list, flags = 'i') => list.map((s) => new RegExp(s, flags));
const MONEY_RX = rx(MONEY_ACTIONS);
const FINAL_RX = rx(FINAL_STEP_ACTIONS);
const FIELD_RX = rx(PAYMENT_FIELD_HINTS);

/** "button#place-order" → "button place order": selectors and ids carry words too. */
const words = (s) => String(s || '').replace(/[-_#.[\]=:"'>/]+/g, ' ').replace(/\s+/g, ' ').trim();
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

export function isMoneyAction(text) {
  const t = words(text);
  return Boolean(t) && MONEY_RX.some((r) => r.test(t));
}

/** Page-level: is THIS control text a final commit button? Short control texts only. */
export function isFinalStepControl(text) {
  const t = norm(text);
  if (!t || t.length > 60 || NOT_FINAL.test(t)) return false;
  return FINAL_RX.some((r) => r.test(t));
}

export function isPaymentField(f) {
  if (!f) return false;
  const hay = words([f.auto, f.name, f.label, f.placeholder, f.id].filter(Boolean).join(' '));
  return FIELD_RX.some((r) => r.test(hay));
}

/** A card number typed as text: 13–19 digits with optional spaces/dashes. Sammy never types one. */
const CARD_DIGITS = /^(?:\d[ -]?){13,19}$/;

/** Tools that click or act on the page, and which of their arguments carry the words of what will be pressed. */
export const CLICK_ARGS = {
  browser_click: ['target'],
  browser_click_control: ['name'],
  browser_act: ['description'],
  browser_point_click: ['description'],
  computer_do: ['goal'],
  computer_click: ['element'],
};

/** Browser tools that press or type on the page: before one runs, the page itself is checked too (covers "#n" targets and vague descriptions). */
export const PAGE_ACTING = new Set(['browser_click', 'browser_click_control', 'browser_act', 'browser_point_click', 'browser_type']);

/** Tools after which the page may have BECOME the payment step. */
export const MONEY_CHECK_AFTER = new Set(['browser_navigate', 'browser_open', 'browser_open_result', 'browser_search', 'browser_click', 'browser_click_control',
  'browser_act', 'browser_point_click', 'browser_type', 'browser_scroll', 'browser_back', 'browser_switch_tab', 'browser_new_tab', 'click_control', 'open_result']);

/**
 * Pure, BEFORE a tool runs. @returns {{money:boolean, why?:string}}
 * Numbered targets ("#7") carry no words; the page-level check after each step is the cover for those.
 */
export function moneyCallCheck(call) {
  const name = String(call?.name || '');
  const args = call?.args || {};
  if (name === 'browser_type') {
    const into = String(args.target || args.field || args.selector || '');
    if (isPaymentField({ name: into })) return { money: true, why: `typing into a payment field ("${into.slice(0, 40)}")` };
    if (CARD_DIGITS.test(String(args.text || '').trim())) return { money: true, why: 'typing what looks like a card number' };
    return { money: false };
  }
  const keys = CLICK_ARGS[name];
  if (!keys) return { money: false };
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string' && isMoneyAction(v)) return { money: true, why: `pressing "${v.slice(0, 60)}" would commit a payment` };
  }
  return { money: false };
}

/**
 * Pure, AFTER a page loads, over page facts (unstuck.js PAGE_FACTS_JS shape: buttons, inputs, frames).
 * @returns {{money:boolean, why?:string}}
 */
export function moneyPageCheck(facts) {
  if (!facts || typeof facts !== 'object') return { money: false };
  const field = (facts.inputs || []).find(isPaymentField);
  if (field) return { money: true, why: `a payment field is showing (${(field.label || field.name || field.auto || 'card').slice(0, 40)})` };
  const frame = (facts.frames || []).find((src) => PAYMENT_FRAME_HINTS.some((h) => String(src || '').toLowerCase().includes(h)));
  if (frame) return { money: true, why: 'a payment window is showing' };
  // buttonsAll: displayed controls anywhere on the page, not only in the viewport (a "Place order" below the fold still counts).
  const btn = [...(facts.buttons || []), ...(facts.buttonsAll || [])].find((b) => isFinalStepControl(b?.text));
  if (btn) return { money: true, why: `the "${btn.text.slice(0, 40)}" button is showing` };
  return { money: false };
}

const AMOUNT = /(?:₹|rs\.?|inr|usd|eur|gbp|\$|€|£)\s*[\d,]+(?:\.\d{1,2})?/i;
const TOTAL_PREF = [/\b(?:grand|order|final|net)\s+total\b/i, /\b(?:amount|total)\s+(?:payable|due|to pay)\b/i, /\byou pay\b|\bto pay\b/i, /\btotal\b/i];

/** Pure: the best total line's amount, or null. Prefers "grand/order total" and "amount payable" over a plain "total"; never a subtotal. */
export function readTotal(lines = []) {
  const cand = lines.map((l) => String(l || '')).filter((l) => AMOUNT.test(l) && !/\bsub-?\s?total\b/i.test(l));
  for (const pref of TOTAL_PREF) {
    const hit = cand.find((l) => pref.test(l));
    if (hit) return hit.match(AMOUNT)[0].replace(/\s+/g, ' ').trim();
  }
  return null;
}

/** Pure: the confirmation card shown instead of paying. */
export function paymentCard(facts = {}, why = '') {
  let site = '';
  try { site = new URL(String(facts.url || '')).hostname.replace(/^www\./, ''); } catch { site = ''; }
  const items = [...new Set((facts.cart || []).map((s) => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 10);
  const total = readTotal([...(facts.totals || []), ...(facts.cart || [])]);
  const where = site || 'the site';
  const lines = [
    `I've got everything ready up to payment on ${where}, and stopped there${why ? ` (${why})` : ''}.`,
    items.length ? `In the cart: ${items.join('; ')}.` : 'I could not read the cart items from the page; please check them on screen.',
    total ? `Total shown: ${total}.` : 'I could not read the total; please check it on the page before paying.',
    'You complete payment: review the page and press pay yourself. I never submit payments or type card, CVV or UPI details.',
  ];
  return { kind: 'payment', site: where, url: facts.url || '', title: facts.title || '', items, total, why, youPay: true, message: lines.join(' ') };
}
