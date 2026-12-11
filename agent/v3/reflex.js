// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/reflex.js — EVERYDAY COMMANDS WITHOUT THE AI: instant, exact, and aware of what is on screen.
//
// "like it", "next reel", "scroll", "skip 30 seconds", "go to 1:30:00", "pause", "mute", "go back", "refresh" and combinations
// like "like it and go to the next one" have exactly one right answer. Sending them through the planner costs seconds per step
// and used to get them wrong ("go back" played a song; scroll never moved a reels feed). A reflex parses the words, looks at the
// page ONCE (is this a reels/Shorts feed? is a video playing?), and calls the verified tool directly — the same media.js code the
// planner uses, acting on the video the user is actually watching.
//
//   parseReflex(text)  pure: text → [{ do, … }] (up to 4 steps) or null when ANY part is not a reflex (then the planner decides)
//   runReflex(steps)   executes them in order, stops at the first one that fails, and reports plainly what happened
// ─────────────────────────────────────────────────────────────────────────────
import { cdpEvaluate, cdpBack, cdpPage } from '../computer/cdpAutomation.js';
import { mediaState, mediaControl, likeCurrent, feedStep, pageScroll, doubleTapVideo, parseTimeSpec, fmtTime } from './media.js';

const FEED_URL = /instagram\.com\/(?:reels?|explore)|youtube\.com\/shorts|tiktok\.com|facebook\.com\/(?:reel|watch)|snapchat\.com\/spotlight|x\.com\/.*\/video/i;
export const isFeedUrl = (u) => FEED_URL.test(String(u || ''));

const clean = (t) => String(t || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9.:+ -]+/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^(?:hey |ok |okay |please |can you |could you |would you |just |sammy |now )+/g, '').replace(/(?: please| for me| now| quickly| fast| bro| yaar)+$/g, '').trim();

const UNIT = '(seconds?|secs?|sec|s|minutes?|mins?|min|m)';
const secs = (n, u) => Number(n) * (/^m/i.test(u) ? 60 : 1);
const IT = '(?: it| this| that| the| one| this one| that one)*';
const NOUN = '(?: (?:video|reel|post|short|clip|tiktok|one))?';

/** One clause → one step, or null. */
function parseOne(c) {
  let m;
  // ── like ──
  if (new RegExp(`^(?:un-?like|remove (?:my |the )?like(?: from)?)${IT}${NOUN}$`).test(c)) return { do: 'like', unlike: true };
  if (new RegExp(`^(?:like|heart|love|give(?: it)? a like(?: to)?|hit like(?: on)?|smash like(?: on)?)${IT}${NOUN}$`).test(c) && !/^like (?:a|the) (?:song|music)/.test(c)) return { do: 'like' };
  if (/^(?:double[ -]?(?:tap|click)|dbl ?tap)(?: it| the video| the reel| this)?$/.test(c)) return { do: 'doubletap' };
  // ── seek ──
  if ((m = c.match(new RegExp(`^(?:skip|forward|fast forward|ff|ahead|go forward|jump forward|move forward|seek forward|skip ahead|go ahead)(?: by)? (\\d+(?:\\.\\d+)?) ?${UNIT}$`)))) return { do: 'seek', by: secs(m[1], m[2]) };
  if ((m = c.match(new RegExp(`^(?:back|rewind|go back|skip back|backwards?|jump back|move back|seek back|replay)(?: by)? (\\d+(?:\\.\\d+)?) ?${UNIT}$`)))) return { do: 'seek', by: -secs(m[1], m[2]) };
  if ((m = c.match(/^(?:go to|jump to|seek to|skip to|move to|start at|play from|take me to|go on to|set it to)(?: the)?(?: time| timestamp| mark)? (.+)$/)) && parseTimeSpec(m[1]) != null) return { do: 'seek', time: m[1] };
  if (/^(?:restart|start over|from the (?:start|beginning)|replay (?:it|this|the video)|play again|go to the (?:start|beginning))$/.test(c)) return { do: 'seek', time: '0' };
  // ── playback ──
  if (/^(?:pause|pause (?:it|this|that|the (?:video|song|music|reel)|playback)|stop (?:the )?(?:video|song|music|playing|playback))$/.test(c)) return { do: 'media', action: 'pause' };
  if (/^(?:play|resume|continue|unpause|start|play (?:it|this|that|the (?:video|song|music|reel)))$/.test(c)) return { do: 'media', action: 'play' };
  if (/^(?:mute|silence|mute (?:it|this|the (?:video|sound|audio|reel)))$/.test(c)) return { do: 'media', action: 'mute' };
  if (/^(?:unmute|un-?mute (?:it|this|the (?:video|sound|audio|reel))|sound on|turn (?:the )?sound on)$/.test(c)) return { do: 'media', action: 'unmute' };
  // ── playback speed ──
  if ((m = c.match(/^(?:speed|playback speed|set speed|change speed)(?: to)? (0\.25|0\.5|0\.75|1|1\.25|1\.5|1\.75|2|2x|1\.5x|0\.5x|1x)$/))) return { do: 'speed', rate: parseFloat(m[1]) };
  if (/^(?:slow(?:er)?(?: down)?|half speed)$/.test(c)) return { do: 'speed', rate: 0.5 };
  if (/^(?:fast(?:er)?|double speed|2x speed?|speed up)$/.test(c)) return { do: 'speed', rate: 2 };
  if (/^(?:normal speed|regular speed|reset speed|1x speed?)$/.test(c)) return { do: 'speed', rate: 1 };
  // ── fullscreen ──
  if (/^(?:full ?screen|go full ?screen|enter full ?screen|maximize (?:the )?(?:video|player))$/.test(c)) return { do: 'fullscreen', enter: true };
  if (/^(?:exit full ?screen|leave full ?screen|minimize|escape|esc|exit)$/.test(c)) return { do: 'fullscreen', enter: false };
  // ── volume (system-level via system_control) ──
  if ((m = c.match(/^(?:(?:set |change )?volume(?: to)?|vol) (\d{1,3})(?: ?%)?$/))) return { do: 'volume', level: Math.min(100, Number(m[1])) };
  if (/^(?:volume up|louder|turn (?:it )?up|raise (?:the )?volume)$/.test(c)) return { do: 'volume', delta: 10 };
  if (/^(?:volume down|quieter|softer|turn (?:it )?down|lower (?:the )?volume)$/.test(c)) return { do: 'volume', delta: -10 };
  if (/^(?:max volume|full volume|volume max|loudest|blast (?:it|the volume))$/.test(c)) return { do: 'volume', level: 100 };
  // ── feeds (reels / Shorts / TikTok) and page scroll ──
  if (new RegExp(`^(?:(?:go|swipe|scroll|move|skip)(?: up| down)?(?: to)?(?: the)? )?next${NOUN}$|^(?:swipe|skip)(?: up)?$|^next$`).test(c)) return { do: 'feed', dir: 'next', bare: /^(?:next|skip)$/.test(c) };
  if (new RegExp(`^(?:(?:go|swipe|scroll|move)(?: back| down)?(?: to)?(?: the)? )?(?:previous|prev|last|earlier|before)${NOUN}$|^(?:swipe|scroll) back$`).test(c)) return { do: 'feed', dir: 'previous', bare: /^(?:previous|prev|last)$/.test(c) };
  if ((m = c.match(/^(?:scroll|page|go|move)(?: the page| the screen| the feed)?(?: (down|up))?$/)) && /scroll|page/.test(c)) return { do: 'scroll', dir: m[1] || 'down' };
  if ((m = c.match(/^(?:scroll|go|jump)(?: all the way)?(?: to)?(?: the)? (top|bottom)(?: of the page)?$/))) return { do: 'scroll', dir: m[1] };
  if (/^(?:scroll (?:a )?(?:little|bit|more)|more)$/.test(c) && /scroll/.test(c)) return { do: 'scroll', dir: 'down' };
  // ── browser history ──
  if (/^(?:go )?back(?: a page| one page| to the previous page)?$|^previous page$|^back button$|^go to the previous page$/.test(c)) return { do: 'nav', what: 'back' };
  if (/^(?:go )?forward(?: a page| one page)?$|^next page$/.test(c)) return { do: 'nav', what: 'forward' };
  if (/^(?:reload|refresh)(?: (?:this |the )?(?:page|tab))?$/.test(c)) return { do: 'nav', what: 'reload' };
  // ── close / new tab ──
  if (/^(?:close (?:this |the )?(?:tab|page)|close it)$/.test(c)) return { do: 'tab', action: 'close' };
  if (/^(?:new tab|open (?:a )?new tab)$/.test(c)) return { do: 'tab', action: 'new' };
  // ── screenshot ──
  if (/^(?:take (?:a )?screenshot|screenshot|capture (?:the )?screen|snap (?:the )?screen)$/.test(c)) return { do: 'screenshot' };
  // ── stop / cancel what Sammy is doing ──
  if (/^(?:cancel|abort|never ?mind|nvm|forget (?:it|that))$/.test(c)) return { do: 'cancel' };
  return null;
}

export function parseReflex(text) {
  const c = clean(text); if (!c || c.length > 140) return null;
  const parts = c.split(/\s*(?:,|;|\band then\b|\bthen\b|\bafter that\b|\band\b|&)\s*/).filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const steps = []; for (const p of parts) { const s = parseOne(p.trim()); if (!s) return null; steps.push(s); }
  return steps;
}

const say = {
  like: (r) => r.already ? (r.liked ? 'Already liked.' : 'It was not liked.') : r.verified === false ? 'I double-tapped it, but I could not confirm it was liked.' : 'Liked.',
};

/** Where are we? One quick look, used to decide what a bare "next" or "scroll" means. */
async function look() {
  const page = await cdpEvaluate(`() => ({ url: location.href, title: document.title })`).catch(() => null);
  if (!page) return { page: null, media: null, feed: false };
  const media = await mediaState().catch(() => null);
  return { page, media: media?.ok ? media : null, feed: isFeedUrl(page.url) };
}

async function runOne(s, env) {
  switch (s.do) {
    case 'like': { const r = await likeCurrent({ unlike: Boolean(s.unlike) }); return r.ok ? { ok: true, message: s.unlike ? 'Unliked.' : say.like(r), detail: r } : { ok: false, message: r.error }; }
    case 'doubletap': { const ok = await doubleTapVideo(); return ok ? { ok: true, message: 'Double-tapped the video.' } : { ok: false, message: 'There is no video on screen.' }; }
    case 'seek': {
      const r = await mediaControl(s.by != null ? { action: 'seek', by: s.by } : { action: 'seek', time: s.time });
      return r.ok ? { ok: true, message: `Jumped to ${fmtTime(r.state.t)}.`, detail: r } : { ok: false, message: r.error };
    }
    case 'media': {
      if (!env.media) return { ok: false, message: 'There is no video or music playing in the browser.' };
      const r = await mediaControl({ action: s.action });
      return r.ok ? { ok: true, message: { pause: 'Paused.', play: 'Playing.', mute: 'Muted.', unmute: 'Unmuted.' }[s.action] } : { ok: false, message: r.error };
    }
    case 'speed': {
      const ok = await cdpEvaluate(`(rate) => { const v = [...document.querySelectorAll('video')].find(v => !v.paused && v.readyState >= 2) || document.querySelector('video'); if (!v) return false; v.playbackRate = rate; return true; }`, s.rate).catch(() => false);
      return ok ? { ok: true, message: `Speed set to ${s.rate}x.` } : { ok: false, message: 'No video to change speed on.' };
    }
    case 'fullscreen': {
      if (s.enter) {
        const ok = await cdpEvaluate(`() => { const v = [...document.querySelectorAll('video')].find(v => !v.paused) || document.querySelector('video'); if (!v) return false; v.requestFullscreen?.(); return true; }`).catch(() => false);
        return ok ? { ok: true, message: 'Fullscreen.' } : { ok: false, message: 'No video to fullscreen.' };
      }
      await cdpEvaluate(`() => document.exitFullscreen?.() || true`).catch(() => {});
      return { ok: true, message: 'Exited fullscreen.' };
    }
    case 'volume': {
      // System volume belongs to the PC-action path (actionEngine volume_dir/volume_set). This used to import a
      // systemControl() that does not exist, so every "volume up" answered "Could not change the volume" (live 2026-12-03).
      return { notReflex: true };
    }
    case 'feed': {
      if (s.bare && !env.feed) return { ok: false, notReflex: true };
      const r = await feedStep(s.dir); return r.ok ? { ok: true, changed: Boolean(r.to?.ok !== false && r.to), message: r.to ? (s.dir === 'next' ? 'Next one.' : 'Previous one.') : 'Scrolled the page, but no video is on screen, so I cannot confirm it moved to another one.', detail: r } : { ok: false, message: r.error };
    }
    case 'scroll': {
      if (env.feed && (s.dir === 'down' || s.dir === 'up')) { const r = await feedStep(s.dir === 'up' ? 'previous' : 'next'); return r.ok ? { ok: true, message: s.dir === 'up' ? 'Previous one.' : 'Next one.', detail: r } : { ok: false, message: r.error }; }
      const r = await pageScroll({ direction: s.dir }); return r.ok ? { ok: true, message: 'Scrolled.' } : { ok: false, message: r.error };
    }
    case 'nav': {
      if (s.what === 'back') { await cdpBack(); return { ok: true, message: 'Went back.' }; }
      if (s.what === 'forward') { await cdpEvaluate(`() => { history.forward(); return true; }`); return { ok: true, message: 'Went forward.' }; }
      await cdpPage('Page.reload', {}); return { ok: true, message: 'Reloading.' };
    }
    case 'tab': {
      if (s.action === 'close') { await cdpPage('Target.closeTarget', {}).catch(() => cdpEvaluate(`() => window.close()`)); return { ok: true, message: 'Tab closed.' }; }
      await cdpEvaluate(`() => window.open('about:blank', '_blank')`).catch(() => {}); return { ok: true, message: 'New tab opened.' };
    }
    case 'screenshot': {
      try {
        const { cdpScreenshot } = await import('../computer/cdpAutomation.js');
        await cdpScreenshot(); return { ok: true, message: 'Screenshot taken.' };
      } catch { return { ok: false, message: 'Could not take a screenshot.' }; }
    }
    case 'cancel': return { ok: true, message: 'Cancelled.', cancel: true };
  }
  return { ok: false, notReflex: true };
}

/** Run parsed steps. Returns { handled, ok, message, steps:[…] } — handled:false means "give it to the planner". */
export async function runReflex(steps) {
  const env = await look(); if (!env.page) return { handled: false };
  const out = [];
  for (const s of steps) {
    let r; try { r = await runOne(s, env); } catch (e) { r = { ok: false, message: String(e?.message || e).slice(0, 160) }; }
    if (r.notReflex) return out.length ? { handled: true, ok: false, message: `${out.map((o) => o.message).join(' ')} (I stopped there: that part needs more than a quick action.)`, steps: out } : { handled: false };
    out.push(r);
    if (!r.ok) return { handled: true, ok: false, message: out.map((o) => o.message).join(' '), steps: out };
    if (steps.length > 1) await new Promise((x) => setTimeout(x, 450));        // let the page settle between "like it" and "next one"
  }
  return { handled: true, ok: true, message: out.map((o) => o.message).join(' '), steps: out };
}

/** A finished-mission-shaped record for a reflex, so the dashboard, the phone chat and task history show it like any other. */
export function reflexResult(goal, rr) {
  const steps = (rr.steps || []).map((s, i) => ({ step: i + 1, tool: 'reflex', args: {}, status: s.ok ? 'ok' : 'failed', verification: s.ok ? 'verified' : 'failed', evidence: s.message, error: s.ok ? undefined : s.message, attempts: 1, durationMs: 0 }));
  return {
    id: 'reflex-' + Date.now().toString(36), goal, state: rr.ok ? 'completed' : 'failed', succeeded: Boolean(rr.ok), reflex: true,
    report: { succeeded: Boolean(rr.ok), summary: rr.message }, steps,
  };
}
