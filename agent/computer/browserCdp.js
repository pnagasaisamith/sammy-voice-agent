// agent/computer/browserCdp.js
// Promotes the REAL (previously orphaned) CDP client (cdpAutomation.js) into
// SAMMY's live capability registry. CDP is the primary browser-control
// mechanism per the build directive; UIA/screen vision remain fallbacks.
//
// Gated by SAMMY_ENABLE_CDP=1 (off by default) so the existing UIA path is
// untouched when no Chrome remote-debugging session is available. When off,
// the capabilities are simply not registered (honest: not available here).
import {
  cdpNavigate, cdpClick, cdpType, cdpExtractText, cdpScreenshot, cdpScroll,
} from './cdpAutomation.js';
import { registerCapability } from '../capabilityRegistry.js';

export const cdpEnabled = process.env.SAMMY_ENABLE_CDP === '1';

function urlFrom(goal) {
  const u = goal?.params?.url || goal?.params?.query || goal?.text || '';
  if (/^https?:\/\//i.test(u)) return u;
  if (/^www\./i.test(u)) return 'https://' + u;
  return u;
}

if (cdpEnabled) {
  registerCapability('browser_navigate', {
    describe: 'Navigate the browser to a URL via Chrome DevTools Protocol',
    canHandle: (t) => /(open|navigate|go to|visit|browse)/i.test(t) && /(https?:\/\/|www\.|\.[a-z]{2,})/i.test(t),
    execute: async (goal) => { const url = urlFrom(goal); await cdpNavigate(url); return { ok: true, message: 'Navigated to ' + url }; },
  });
  registerCapability('browser_click', {
    describe: 'Click an element in the browser via CDP',
    canHandle: (t) => /(click|press|tap)/i.test(t) && /selector|button|link|element/.test(t),
    // EMPTY-SELECTOR GUARD (2026-08-25, forensic finding C8): cdpClick('')
    // text-matched '' against every candidate — `norm(x).includes('')` is
    // always true — and clicked the FIRST element on the page. An absent
    // selector is a malformed goal, refused, never a blind click.
    execute: async (goal) => {
      const sel = String(goal.params?.selector || '').trim();
      if (!sel) return { ok: false, message: 'No target given for the click — tell me what to click.' };
      await cdpClick(sel);
      return { ok: true, message: 'Clicked selector ' + sel };
    },
  });
  registerCapability('browser_type', {
    describe: 'Type text into a browser field via CDP',
    canHandle: (t) => /(type|enter|fill|input)/i.test(t),
    execute: async (goal) => { await cdpType(goal.params?.selector, goal.params?.text || ''); return { ok: true, message: 'Typed into ' + goal.params?.selector }; },
  });
  registerCapability('browser_read', {
    describe: 'Read text/content from the current browser page via CDP',
    canHandle: (t) => /(read|extract|get text|scrape)/i.test(t) && /page|browser|website/.test(t),
    execute: async (goal) => { const text = await cdpExtractText(goal.params?.selector || 'body'); return { ok: true, message: text.slice(0, 500) }; },
  });
  registerCapability('browser_screenshot', {
    describe: 'Capture the browser viewport via CDP',
    canHandle: (t) => /(screenshot|capture|snapshot).*(browser|page|website)/i.test(t),
    execute: async () => { const b64 = await cdpScreenshot(); return { ok: true, message: 'Captured ' + (b64 ? b64.length : 0) + ' bytes' }; },
  });
  registerCapability('browser_scroll', {
    describe: 'Scroll the browser via CDP',
    canHandle: (t) => /scroll/i.test(t),
    execute: async (goal) => { await cdpScroll(goal.params?.direction || 'down'); return { ok: true, message: 'Scrolled ' + (goal.params?.direction || 'down') }; },
  });
}
