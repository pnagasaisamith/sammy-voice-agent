// "Open Chrome. Go to YouTube. Play a song." is one person giving several commands, not dialogue from a video or a list of
// app names. Whisper writes each part as its own sentence, so both quiet rules used to throw such requests away. Pure.
const STARTS = /^(?:open|close|play|pause|resume|stop|search|google|find|go|start|launch|type|write|save|set|turn|increase|decrease|volume|mute|unmute|next|previous|skip|full ?screen|minimi[sz]e|maximi[sz]e|scroll|click|press|select|copy|paste|send|show|tell|take|lock|switch|refresh|new|make|check|read|draw|sketch|what(?:'s| is)?|how)\b/i;
export const MAX_STEPS = 8;                          // one spoken request may carry this many steps (it used to stop at 4)
const FILLER = /^(?:(?:and|then|also|now|next(?=\s*,)|after that|please|can you|could you|will you|okay|ok|so)\b[\s,]*)+/i;

const sentences = (text) => String(text || '').split(/[.!?;]+(?:\s+|$)/).map((s) => s.trim().replace(FILLER, '')).filter(Boolean);

/** True when every sentence of the text starts like a command. */
export function isCommandChain(text) {
  const parts = sentences(text);
  return parts.length > 0 && parts.every((s) => STARTS.test(s));
}

/** The separate commands of a request spoken as several sentences, or null when it is not one. */
export function commandSentences(text) {
  const parts = sentences(text);
  return parts.length > 1 && parts.length <= MAX_STEPS && parts.every((s) => STARTS.test(s)) ? parts : null;
}

const THEN = /\s*,?\s*\b(?:and then|after that|then|aur phir|aur fir|uske baad|aa taruvata|aa tarvata)\b\s*/i;
const ONE_PIECE = /^(?:remember|note)\b|\b(?:send|message|messages|saying|mail|email)\b/i;          // the words are content, not steps
const PICKS = /\b(?:first|second|third|top)\s+(?:one|video|result|link|song)\b/i;                     // "search X then play the first one"

/** The steps of a request that must be done one after another, or null. The model alone did only the first of three or
 *  more ("open notepad, type hello, save it" opened Notepad and stopped). A single "and" is left to the model, because
 *  "open amazon and search headphones" is one thing. andSplit splits on "and <verb>" (quick.js splitChain). */
export function stepsFor(text, andSplit = () => null) {
  const t = String(text || '').trim().replace(/[.!?]+$/, '');
  const spoken = commandSentences(text);
  if (ONE_PIECE.test(t) && !spoken) return null;
  const first = spoken || t.split(THEN).map((p) => p.trim()).filter(Boolean);
  const parts = first.flatMap((p) => andSplit(p) || [p]).map((p) => p.trim().replace(FILLER, '')).filter(Boolean);
  const explicit = first.length > 1 || parts.length >= 3;
  if (!explicit || parts.length < 2 || parts.length > MAX_STEPS || parts.slice(1).some((p) => PICKS.test(p))) return null;
  return parts;
}

/** Runs the steps in order. It stops at a question or a failure and says which steps were not done, because a later step
 *  usually depends on the earlier one (typing into a window that never opened would type somewhere else). */
export async function runSteps(steps, run, pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const said = []; const done = [];
  for (const [i, part] of steps.entries()) {
    if (i) await pause(/^(?:open|launch|start|go to)\b/i.test(steps[i - 1]) ? 1500 : 300);
    const r = await run(part, i, done);
    if (!r?.handled && !i) return { handled: false };
    const left = steps.slice(i + 1);
    const rest = left.length ? ` Not done yet: ${left.join(', ')}.` : '';
    if (!r?.handled) return { handled: true, ok: false, message: `${said.join(' ')} I could not do "${part}".${rest}`.trim() };
    if (r.ask) return { ...r, message: `${said.join(' ')} ${rest} ${r.message}`.replace(/\s+/g, ' ').trim() };   // the question stays last
    said.push(r.message || '');
    done.push({ goal: part, summary: r.message || 'Done.', ok: r.ok });
    if (!r.ok) return { handled: true, ok: false, message: `${said.join(' ')}${rest}`.trim() };
  }
  return { handled: true, ok: true, message: said.join(' ').trim() || 'Done.', steps: done };
}
