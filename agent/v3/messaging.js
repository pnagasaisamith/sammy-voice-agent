// "Open WhatsApp and <find someone> and <type something>" is ONE request: a message to a person. It was split at "and search",
// and the second half became a Google search for "mom on type hi". Pure; tested. Nothing here sends anything.
const APP = '(?:whats ?app|whatsap|watsapp)';
const SAY = '(?:type|send|say|write|text|message|msg)';
const GREETING = '(?:hi+|hello|hey|good (?:morning|afternoon|evening|night))';

const tidy = (s) => String(s || '').trim().replace(/^["'“]+|["'”]+$/g, '').replace(/[.!,]+$/, '').trim();
const person = (s) => tidy(s).replace(/^(?:my|the)\s+/i, '').replace(/(?:'s)?\s+(?:chat|contact)$/i, '').trim();

function inner(rest) {
  let m;
  // "search for mom and type hi" (also heard as "search for mom on type hi")
  if ((m = rest.match(new RegExp(`^(?:search(?:\\s+for)?|find|open|go to|select)\\s+(.{1,40}?)\\s*(?:,|\\band then\\b|\\band\\b|\\bthen\\b|\\bon\\b)?\\s*\\b${SAY}\\b(?:\\s+(?:them|him|her))?(?:\\s+(?:saying|that|as))?\\s+(.+)$`, 'i')))) return { to: m[1], text: m[2] };
  if ((m = rest.match(new RegExp(`^${SAY}\\s+(?:a\\s+(?:message|msg)\\s+)?to\\s+(.{1,40}?)\\s+(?:saying|that|:)\\s+(.+)$`, 'i')))) return { to: m[1], text: m[2] };
  if ((m = rest.match(new RegExp(`^${SAY}\\s+(.+)\\s+to\\s+((?:(?:my|the)\\s+)?[^\\s]+(?:\\s+[^\\s]+){0,2})$`, 'i')))) return { to: m[2], text: m[1] };
  if ((m = rest.match(new RegExp(`^(?:message|msg|text)\\s+((?:(?:my|the)\\s+)?[^\\s]+)\\s+(?:(?:saying|that|:)\\s+)?(.+)$`, 'i')))) return { to: m[1], text: m[2] };
  if ((m = rest.match(new RegExp(`^(${GREETING})\\s+to\\s+(.{1,40})$`, 'i')))) return { to: m[2], text: m[1] };
  return null;
}

/** null: not a WhatsApp message request. {to, text}: who and what. {unclear:true}: it is about a chat, but not clear enough
 *  to act on here, so it must not be split into other commands. */
export function messagingRequest(raw) {
  const s = tidy(String(raw || '')
    .replace(/^\s*(?:hey|hi|okay)\s+sammy[,\s]*/i, '')
    .replace(/^\s*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '')
    .replace(/\s+for me\b/i, '')
    .replace(/,?\s*please\s*([.?!]*)$/i, '$1').replace(/[?]+$/, ''));
  let m;
  // Telugu in English letters: "whatsapp lo amma ki hi pampu"
  if ((m = s.match(new RegExp(`^${APP}\\s+(?:open chesi|lo)\\s+(.{1,30}?)\\s+ki\\s+(.+?)\\s+(?:ani\\s+)?(?:pampu|pampinchu|send cheyi|cheppu|type cheyi)$`, 'i')))) return { to: person(m[1]), text: tidy(m[2]) };
  const opened = s.match(new RegExp(`^(?:open|go to|launch|start)\\s+${APP}\\s*(?:,|\\band then\\b|\\band\\b|\\bthen\\b|\\bon\\b)?\\s*(.+)$`, 'i'))
    || s.match(new RegExp(`^(?:in|on)\\s+${APP}[,\\s]+(.+)$`, 'i'));
  const rest = opened ? opened[1] : (s.match(new RegExp(`^(.+?)\\s+(?:on|in)\\s+${APP}$`, 'i'))?.[1] || null);
  if (!rest) return null;
  const hit = inner(rest.trim());
  if (hit) {
    const to = person(hit.to), text = tidy(hit.text);
    if (to && text) return { to, text };
  }
  return new RegExp(`\\b(?:${SAY.slice(3, -1)}|search|find|chat|${GREETING.slice(3, -1)})\\b`, 'i').test(rest) ? { unclear: true } : null;
}
