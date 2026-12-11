// tests/unstuck.test.mjs — Blueprint V3 Part C (unstuck ladder) and Part D1 (money gate).
//
// Part 1: the ladder and the gate against a FAKE page model (plain objects, no browser, no network, no LLM).
// Part 2: the real mission loop with a FAKE model (fetch stub) and an injected fake page: a Pay click is never run, a payment
//         page ends with a confirmation card, a failed browser step climbs the ladder and the model is told what happened.
// What this does NOT prove: that PAGE_FACTS_JS reads real sites correctly, or that any real site's flow works end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-unstuck-test-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json');
// A closed random port: nothing in this file may reach a real browser.
const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
process.env.SAMMY_CDP_PORT = String(PORT);
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const U = await import('../agent/v3/unstuck.js');
const M = await import('../agent/v3/moneyGate.js');
const { runMission } = await import('../agent/v3/mission.js');
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } });

// ── A fake page model ────────────────────────────────────────────────────────────────────────────────────────────────────
// screens: { name: { url, title, buttons:[{text, at?:y, overlay?}], dialogs, inputs, frames, cart, totals, clicks:{text: nextScreen}, search?: screen } }
function fakePage(screens, start) {
  let cur = start; let y = 0; const history = []; const actions = [];
  const s = () => screens[cur];
  const view = () => {
    const sc = s();
    return { url: sc.url, title: sc.title || cur, heads: sc.heads || [], text: sc.text || cur,
      buttons: (sc.buttons || []).filter((b) => (b.at || 0) <= y).map(({ text, overlay }) => ({ text, overlay: Boolean(overlay) })),
      dialogs: sc.dialogs || [], inputs: sc.inputs || [], frames: sc.frames || [], cart: sc.cart || [], totals: sc.totals || [],
      scrollY: y, scrollMax: sc.scrollMax || 0, login: sc.login };
  };
  const go = (next) => { history.push(cur); cur = next; y = 0; };
  return {
    actions, get screen() { return cur; },
    facts: async () => view(),
    click: async (text) => { actions.push(`click:${text}`); const next = s().clicks?.[text]; if (!next) throw new Error(`cdp_click_failed: could not find "${text}"`); go(next); return { ok: true }; },
    wait: async (ms) => { actions.push(`wait:${ms}`); if (s().afterWait) go(s().afterWait); },
    scroll: async (dir) => { actions.push(`scroll:${dir}`); y = Math.min(y + 600, s().scrollMax || 0); return { ok: true, y }; },
    type: async (hint, text, submit) => { actions.push(`type:${hint}=${text}${submit ? '⏎' : ''}`); if (submit && s().search) go(s().search); return { ok: true }; },
    back: async () => { actions.push('back'); if (history.length) { cur = history.pop(); y = 0; } },
  };
}

// ── Part 1: the ladder ───────────────────────────────────────────────────────────────────────────────────────────────────
test('cookie banner: the most private choice is pressed ("Reject all", never "Accept all"), then the model is told to retry', async () => {
  const page = fakePage({
    banner: { url: 'https://shop.example/p/1', buttons: [{ text: 'Accept all', overlay: true }, { text: 'Reject all', overlay: true }, { text: 'Add to cart' }],
      dialogs: [{ text: 'We use cookies', buttons: ['Accept all', 'Reject all', 'Settings'] }], clicks: { 'Reject all': 'clear', 'Accept all': 'clear' } },
    clear: { url: 'https://shop.example/p/1', buttons: [{ text: 'Add to cart' }] },
  }, 'banner');
  const r = await U.runUnstuck({ page, target: 'Add to cart', goal: 'add the kettle to my cart' });
  assert.equal(r.outcome, 'resolved'); assert.equal(r.rung, 'dismiss');
  assert.deepEqual(page.actions, ['click:Reject all']);
  assert.match(r.note, /closed it/);
});

test('cookie banner offering only "Accept": Sammy does not accept; it moves on to the next rung', async () => {
  const page = fakePage({
    banner: { url: 'https://news.example/', buttons: [{ text: 'Accept', overlay: true }, { text: 'Got it', overlay: true }], dialogs: [{ text: 'Cookies', buttons: ['Accept', 'Got it'] }], afterWait: 'loaded' },
    loaded: { url: 'https://news.example/', buttons: [{ text: 'Accept', overlay: true }, { text: 'Read more' }] },
  }, 'banner');
  const r = await U.runUnstuck({ page, target: 'Read more' });
  assert.ok(!page.actions.some((a) => /click:(Accept|Got it)/.test(a)), page.actions.join(','));
  assert.equal(r.rung, 'settle'); assert.equal(r.outcome, 'resolved');
  assert.match(r.log[0].result, /only offers "accept"/);
  assert.equal(U.findDismissChoice({ dialogs: [{ buttons: ['Allow all', 'I agree', 'OK'] }] }).text, undefined);
  for (const t of ['Reject all', 'Decline', 'Only necessary cookies', 'Necessary only', 'Accept necessary cookies', 'Continue without accepting', 'No thanks', 'Close', '×']) {
    assert.equal(U.findDismissChoice({ dialogs: [{ buttons: ['Accept all', t] }] }).text, t, t);
  }
});

test('login wall goes straight to hand-over: nothing is clicked, typed or scrolled', async () => {
  const page = fakePage({
    login: { url: 'https://www.tickets.example/signin', heads: ['Sign in'], inputs: [{ type: 'email', name: 'email' }, { type: 'password', name: 'pw' }],
      buttons: [{ text: 'Sign in' }], login: { url: 'https://www.tickets.example/signin', passwords: 1, boxes: [] } },
  }, 'login');
  const r = await U.runUnstuck({ page, target: 'Book now', goal: 'book a ticket' });
  assert.equal(r.outcome, 'handover'); assert.equal(r.kind, 'login');
  assert.deepEqual(page.actions, []);
  assert.match(r.message, /never type passwords/i);
});

test('OTP and captcha also go straight to hand-over', async () => {
  const otp = fakePage({ s: { url: 'https://bank.example/verify', heads: ['Enter the OTP we sent to your phone'], inputs: [{ type: 'text', name: 'otp', auto: 'one-time-code' }] } }, 's');
  const r1 = await U.runUnstuck({ page: otp, target: 'Continue' });
  assert.equal(r1.kind, 'otp'); assert.deepEqual(otp.actions, []);
  const cap = fakePage({ s: { url: 'https://site.example/', frames: ['https://www.google.com/recaptcha/api2/anchor?k=x'], buttons: [{ text: 'Next' }] } }, 's');
  const r2 = await U.runUnstuck({ page: cap, target: 'Next' });
  assert.equal(r2.kind, 'captcha'); assert.deepEqual(cap.actions, []);
  assert.match(r2.message, /don't solve/);
});

test('scroll finds a button that is below the fold', async () => {
  const page = fakePage({
    product: { url: 'https://shop.example/p/2', scrollMax: 2400, buttons: [{ text: 'Home' }, { text: 'Add to cart', at: 1200 }] },
  }, 'product');
  const r = await U.runUnstuck({ page, target: 'Add to cart' });
  assert.equal(r.outcome, 'resolved'); assert.equal(r.rung, 'scroll');
  assert.deepEqual(page.actions, ['wait:2500', 'scroll:down', 'scroll:down']);
  assert.match(r.note, /"Add to cart" is now on screen/);
});

test('site search, alternative match (suggested, never clicked), back, other site, then hand-over: each rung once', async () => {
  const screens = {
    list: { url: 'https://shop.example/c/kettles', inputs: [{ type: 'search', name: 'q', placeholder: 'Search products' }], buttons: [{ text: 'Add to bag' }], search: 'results' },
    results: { url: 'https://shop.example/search?q=steel+kettle', buttons: [{ text: 'Steel kettle 1.5L' }] },
  };
  const page = fakePage(screens, 'list');
  const tried = {};
  const r1 = await U.runUnstuck({ page, target: 'steel kettle', tried });
  assert.equal(r1.rung, 'site_search'); assert.ok(page.actions.includes('type:q=steel kettle⏎'));

  const p2 = fakePage(screens, 'list');
  const r2 = await U.runUnstuck({ page: p2, target: 'Add to cart', tried: {} });
  assert.equal(r2.outcome, 'suggest'); assert.equal(r2.suggestion, 'Add to bag');
  assert.ok(!p2.actions.some((a) => a.startsWith('click:')), 'the ladder suggests; the model clicks through the normal tool path');

  // Same page + target again: rungs already tried are skipped, so the next run starts further down the ladder.
  const r3 = await U.runUnstuck({ page: p2, target: 'Add to cart', tried: (() => { const t = {}; for (const k of ['dismiss', 'settle', 'scroll', 'site_search', 'alt_match']) t[`${k}|https://shop.example/c/kettles|Add to cart`] = true; return t; })(), goal: 'buy a kettle' });
  assert.equal(r3.rung, 'alt_site'); assert.match(r3.note, /another well-known site/);

  const dead = fakePage({ x: { url: 'https://dead.example/', buttons: [] } }, 'x');
  const r4 = await U.runUnstuck({ page: dead, target: 'Submit', goal: '' });
  assert.equal(r4.outcome, 'handover'); assert.equal(r4.kind, 'stuck'); assert.match(r4.message, /couldn't get "Submit" to work/);
});

test('an alternative match is never a money button', () => {
  assert.equal(U.findAlternative({ buttons: [{ text: 'Place order' }, { text: 'Pay now' }] }, 'order'), null);
  assert.equal(U.findAlternative({ buttons: [{ text: 'Next step' }] }, 'Continue'), 'Next step');
});

// ── Part 1b: the money gate ──────────────────────────────────────────────────────────────────────────────────────────────
test('money gate: payment clicks and card typing are caught; cart and checkout steps are not', () => {
  const blocked = [['browser_click', { target: 'Place order' }], ['browser_click', { target: 'Pay ₹1,299' }], ['browser_click', { target: 'button#place-order' }],
    ['browser_click_control', { name: 'Proceed to payment' }], ['browser_act', { description: 'press the Pay now button' }], ['browser_point_click', { description: 'the Buy Now button' }],
    ['browser_type', { target: 'cardnumber', text: 'x' }], ['browser_type', { target: 'CVV', text: '1' }], ['browser_type', { target: 'UPI ID', text: 'me@bank' }],
    ['browser_type', { target: 'name', text: '4111 1111 1111 1111' }]];
  for (const [name, args] of blocked) assert.equal(M.moneyCallCheck({ name, args }).money, true, `${name} ${JSON.stringify(args)}`);
  const allowed = [['browser_click', { target: 'Add to cart' }], ['browser_click', { target: 'Proceed to checkout' }], ['browser_click', { target: 'Go to cart' }],
    ['browser_click', { target: 'PayPal help' }], ['browser_type', { target: 'search', text: 'kettle' }], ['browser_click', { target: '#4' }], ['browser_navigate', { url: 'https://x.example/pay' }]];
  for (const [name, args] of allowed) assert.equal(M.moneyCallCheck({ name, args }).money, false, `${name} ${JSON.stringify(args)}`);
});

test('money gate on the page: card fields / payment frame / final button stop it; a footer that mentions payments does not', () => {
  assert.equal(M.moneyPageCheck({ inputs: [{ type: 'text', auto: 'cc-number', name: 'num' }] }).money, true);
  assert.equal(M.moneyPageCheck({ frames: ['https://api.razorpay.com/v1/checkout/embedded'] }).money, true);
  assert.equal(M.moneyPageCheck({ buttons: [{ text: 'Place Order' }] }).money, true);
  assert.equal(M.moneyPageCheck({ buttons: [{ text: 'Pay ₹499' }] }).money, true);
  assert.equal(M.moneyPageCheck({ buttons: [{ text: 'Buy Now' }, { text: 'Add to cart' }, { text: 'Pay later with EMI' }], text: 'Secure payments. We accept UPI and cards.' }).money, false);
  assert.equal(M.readTotal(['Subtotal ₹1,000', 'Delivery ₹40', 'Order Total: ₹1,040']), '₹1,040');
});

test('checkout stopped: the ladder reaching a payment page returns a confirmation card and presses nothing more', async () => {
  const page = fakePage({
    review: { url: 'https://www.shop.example/checkout/review', buttons: [{ text: 'Place your order' }], cart: ['Steel kettle 1.5L  x1  ₹1,299'], totals: ['Items: ₹1,299', 'Order total: ₹1,339'] },
  }, 'review');
  const r = await U.runUnstuck({ page, target: 'Continue' });
  assert.equal(r.outcome, 'payment');
  assert.deepEqual(page.actions, []);
  assert.deepEqual(r.card.items, ['Steel kettle 1.5L x1 ₹1,299']);
  assert.equal(r.card.total, '₹1,339');
  assert.match(r.card.message, /You complete payment/);
  assert.equal(r.card.site, 'shop.example');
});

// ── Part 2: the real loop, fake model, fake page ─────────────────────────────────────────────────────────────────────────
const call = (name, args) => ({ id: 'c' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeModel(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    const body = JSON.parse(init.body); bodies.push(body);
    const s = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [call(s.name, s.args)] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}
const base = { mode: 'assist', thinker: false, loginCheck: async () => ({ wall: false }) };

test('loop: a "Place order" click is never run; the mission ends with the confirmation card (never a success)', async () => {
  const realFetch = globalThis.fetch;
  try {
    fakeModel([{ name: 'browser_click', args: { target: 'Place order' } }, { name: 'finish', args: { summary: 'Ordered!', succeeded: true } }]);
    const page = fakePage({ review: { url: 'https://shop.example/checkout', buttons: [{ text: 'Place order' }], cart: ['Kettle x1'], totals: ['Grand total ₹1,339'] } }, 'review');
    const events = [];
    const out = await runMission({ ...base, goal: 'order the kettle', actor: { storageKey: 'ug1', id: 'ug1' }, unstuckPage: page, onEvent: (e) => events.push(e) });
    assert.equal(out.succeeded, false);
    assert.equal(out.report.blocker, 'payment');
    assert.equal(out.report.card.total, '₹1,339');
    assert.match(out.report.summary, /You complete payment/);
    assert.deepEqual(page.actions, [], 'nothing was clicked');
    assert.equal(out.steps.at(-1).error, 'money_gate');
    assert.ok(events.some((e) => e.type === 'needs_user' && e.kind === 'payment'));
  } finally { globalThis.fetch = realFetch; }
});

test('loop: a "#5" click (no words to check) on a payment page is not run either; a below-the-fold Place order counts', async () => {
  const realFetch = globalThis.fetch;
  try {
    fakeModel([{ name: 'browser_click', args: { target: '#5' } }, { name: 'finish', args: { summary: 'Ordered', succeeded: true } }]);
    const page = fakePage({ review: { url: 'https://shop.example/review', buttons: [{ text: 'Edit address' }] } }, 'review');
    const facts0 = page.facts; page.facts = async () => ({ ...(await facts0()), buttonsAll: [{ text: 'Edit address' }, { text: 'Place order' }] });
    const out = await runMission({ ...base, goal: 'order it', actor: { storageKey: 'ug5', id: 'ug5' }, unstuckPage: page });
    assert.equal(out.succeeded, false); assert.equal(out.report.blocker, 'payment');
    assert.deepEqual(page.actions, []);
    assert.equal(out.steps.at(-1).error, 'money_gate');
  } finally { globalThis.fetch = realFetch; }
});

test('money gate argument names match the real tool schemas', async () => {
  const { getTool } = await import('../agent/v3/toolRegistry.js');
  for (const [name, keys] of Object.entries(M.CLICK_ARGS)) {
    const t = getTool(name);
    if (!t) continue;                                     // not every tool is registered in every build
    const props = Object.keys(t.schema?.properties || {});
    assert.ok(keys.some((k) => props.includes(k)), `${name}: gate reads ${keys} but the schema has ${props}`);
  }
  const bt = getTool('browser_type'); assert.ok(['target', 'text'].every((k) => Object.keys(bt.schema.properties).includes(k)));
});

test('loop: landing on a payment page stops at the money gate', async () => {
  const realFetch = globalThis.fetch;
  try {
    fakeModel([{ name: 'wait', args: { seconds: 0.1 } }, { name: 'finish', args: { summary: 'Paid', succeeded: true } }]);
    const page = fakePage({ pay: { url: 'https://shop.example/pay', inputs: [{ type: 'tel', auto: 'cc-number', name: 'card' }] } }, 'pay');
    const out = await runMission({ ...base, goal: 'buy it', actor: { storageKey: 'ug2', id: 'ug2' }, unstuckPage: page, moneyCheckAfter: new Set(['wait']) });
    assert.equal(out.succeeded, false); assert.equal(out.report.blocker, 'payment');
    assert.match(out.report.card.why, /payment field/);
  } finally { globalThis.fetch = realFetch; }
});

test('loop: a failed browser step climbs the ladder (cookie banner dismissed) and the model hears it', async () => {
  const realFetch = globalThis.fetch;
  try {
    // A step whose tool does not exist fails without touching any browser; the ladder is pointed at that tool name.
    const bodies = fakeModel([{ name: 'fake_click', args: { target: 'Add to cart' } }, { name: 'finish', args: { summary: 'Added to cart.', succeeded: true } }]);
    const page = fakePage({
      banner: { url: 'https://shop.example/p/1', buttons: [{ text: 'Accept all', overlay: true }, { text: 'Reject all', overlay: true }], dialogs: [{ text: 'Cookies', buttons: ['Accept all', 'Reject all'] }], clicks: { 'Reject all': 'clear' } },
      clear: { url: 'https://shop.example/p/1', buttons: [{ text: 'Add to cart' }] },
    }, 'banner');
    const events = [];
    const out = await runMission({ ...base, goal: 'add it to my cart', actor: { storageKey: 'ug3', id: 'ug3' }, unstuckPage: page, unstuckAfter: new Set(['fake_click']), onEvent: (e) => events.push(e) });
    assert.deepEqual(page.actions, ['click:Reject all']);
    assert.ok(events.some((e) => e.type === 'unstuck' && e.rung === 'dismiss'));
    assert.ok(bodies.some((b) => JSON.stringify(b.messages).includes('A pop-up was in the way')), 'the model is told');
    assert.equal(out.world.unstuck[0].outcome, 'resolved');
  } finally { globalThis.fetch = realFetch; }
});

test('loop: a login wall found by the ladder ends honestly when nobody is there to hand over to', async () => {
  const realFetch = globalThis.fetch;
  try {
    fakeModel([{ name: 'fake_click', args: { target: 'Book now' } }, { name: 'finish', args: { summary: 'Booked', succeeded: true } }]);
    const page = fakePage({ login: { url: 'https://tickets.example/login', inputs: [{ type: 'password', name: 'pw' }], login: { url: 'https://tickets.example/login', passwords: 1, boxes: [] } } }, 'login');
    const out = await runMission({ ...base, goal: 'book a ticket', actor: { storageKey: 'ug4', id: 'ug4' }, interactive: false, unstuckPage: page, unstuckAfter: new Set(['fake_click']) });
    assert.equal(out.succeeded, false); assert.equal(out.report.blocker, 'login');
    assert.match(out.report.summary, /never type passwords/i);
    assert.deepEqual(page.actions, []);
  } finally { globalThis.fetch = realFetch; }
});
