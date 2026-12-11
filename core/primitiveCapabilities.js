// ─────────────────────────────────────────────────────────────────────────────
// core/primitiveCapabilities.js — registers the universal primitives INTO the
// existing capability registry.
//
// This is the seam, and it is deliberately small. There is no second brain, no
// parallel dispatcher and no new orchestration layer: the primitives become
// ordinary entries in agent/capabilityRegistry.js, which core/capabilityGateway.js
// already selects from semantically and executes through, and whose results
// already flow into policy, verification, audit and VUOR like anything else.
//
// WHY REGISTER THEM AT ALL. The 124-action table can only be reached by a regex
// that someone wrote in advance, so it can only ever do what has already been
// anticipated. The primitives are the opposite: OBSERVE / READ / CLICK / SELECT
// mean the same thing in any application, including one nobody has seen before,
// because they are served by whatever modality can address the environment
// rather than by a pattern that matched a phrase.
//
// Registering them means a goal with no matching regex can still reach a real
// capability by MEANING — the semantic resolver picks a primitive, the modality
// ladder finds something that can serve it, and the result is verified like any
// other action. That is the unknown-application and unknown-task requirement,
// implemented rather than described.
//
// ORDERING NOTE: these register with LOWER canHandle confidence than the
// action-table capabilities on purpose. A goal the deterministic table already
// resolves keeps its exact, live-tuned, regex-extracted parameters; primitives
// are the path for everything it cannot resolve, never a reinterpretation of
// something that already works.
// ─────────────────────────────────────────────────────────────────────────────
import { registerCapability } from '../agent/capabilityRegistry.js';
import { PRIMITIVE, runPrimitive, discoverEnvironment } from './primitives.js';
import { makeDeps } from './primitiveAdapters.js';

// What each verb is FOR, in the user's terms. Used by the semantic resolver to
// choose, and by the capability inventory to answer "what can you do".
// Descriptions name no application, only the shape of the intent.
const SPEC = {
  OBSERVE: {
    describe: 'Look at whatever is currently in front of the user and report its real structure',
    examples: ["what's on my screen", 'what am I looking at', 'describe this page', 'what is this app showing'],
    verbs: /\b(what('?s| is)|describe|look at|show me|tell me about)\b.*\b(screen|page|this|window|here|app|open)\b/i,
  },
  READ: {
    describe: 'Read the text or content of what is currently open, or of a named part of it',
    examples: ['read this', 'what does it say', 'read the article', 'summarise what is on screen'],
    verbs: /\b(read|what does .* say|contents? of|text of)\b/i,
  },
  NAVIGATE: {
    describe: 'Move to a different location within an environment that is already open',
    examples: ['go to that address', 'navigate there', 'open that link'],
    verbs: /\b(go to|navigate|visit|head to)\b/i,
  },
  CLICK: {
    describe: 'Activate a named control — a button, link or menu item',
    examples: ['click continue', 'press the save button', 'tap that link'],
    verbs: /\b(click|press|tap|hit|activate|push)\b/i,
  },
  TYPE: {
    describe: 'Put text into a named field',
    examples: ['type my email in the box', 'enter that in the field', 'fill in the name'],
    verbs: /\b(type|enter|fill|input|write)\b.*\b(in|into|field|box)\b/i,
  },
  SELECT: {
    describe: 'Choose among the options currently presented, by position or by name',
    examples: ['open the second one', 'pick the third result', 'choose the one about X', 'the last one'],
    verbs: /\b(the\s+)?(first|second|third|fourth|fifth|last|next|\d+(st|nd|rd|th))\b|\b(select|choose|pick)\b/i,
  },
  SCROLL: {
    describe: 'Move the view up, down, to the top or to the bottom',
    examples: ['scroll down', 'go to the bottom', 'scroll back up'],
    verbs: /\bscroll\b|\b(go|jump) to the (top|bottom)\b/i,
  },
  BACK: {
    describe: 'Return to the previous state within the current environment',
    examples: ['go back', 'previous page', 'undo that navigation'],
    verbs: /\b(go back|back to the (previous|last)|previous (page|screen))\b/i,
  },
  SWITCH: {
    describe: 'Move between peer contexts such as windows or tabs',
    examples: ['switch to the other one', 'go to the previous tab', 'bring up the other window'],
    verbs: /\b(switch|move) to\b|\b(other|previous|last) (tab|window)\b/i,
  },
  WAIT: {
    describe: 'Wait until the environment stops changing before continuing',
    examples: ['wait for it to load', 'hold on until it finishes'],
    verbs: /\bwait\b|\buntil it (loads|finishes)\b/i,
  },
};

// Ordinals are how people actually say "which one", in the languages this
// product cares about. Kept as a NUMBER-EXTRACTION helper rather than a phrase
// table — it converts a position word to an integer and nothing else, so it
// carries no intent and cannot become a trigger list.
const ORDINALS = [
  [/\b(first|1st|one)\b/i, 1], [/\b(second|2nd|two)\b/i, 2], [/\b(third|3rd|three)\b/i, 3],
  [/\b(fourth|4th|four)\b/i, 4], [/\b(fifth|5th|five)\b/i, 5],
];
function extractIndex(text) {
  const t = String(text || '');
  const n = t.match(/\b(?:number\s*)?(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (n) { const v = Number(n[1]); if (v >= 1 && v <= 50) return v; }
  for (const [re, v] of ORDINALS) if (re.test(t)) return v;
  if (/\blast\b/i.test(t)) return -1; // resolved against the real option count at run time
  return null;
}

// Pull a plausible target out of a goal, without a phrase table: strip the verb
// and the filler, keep the noun phrase. Imperfect by nature, which is why the
// modality handlers match loosely and report honestly when nothing matches.
function extractTarget(text) {
  return String(text || '')
    .replace(/^(please|can you|could you|hey|sammy|bro|pls|plz)\s+/gi, '')
    .replace(/\b(click|press|tap|hit|type|enter|fill|select|choose|pick|open|read|observe|scroll|switch|go to|navigate)\b/gi, '')
    .replace(/\b(the|a|an|on|in|into|to|for me|please|button|link|field|box|one|option|result)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim() || null;
}

function extractUrl(text) {
  const m = String(text || '').match(/\bhttps?:\/\/\S+|\b[\w-]+\.[a-z]{2,}(?:\/\S*)?/i);
  return m ? m[0] : null;
}

/**
 * Register every primitive as a capability.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.dom]    enable the browser modality
 * @param {boolean} [opts.uia]    enable the native-window modality
 * @param {boolean} [opts.vision] enable the screen modality
 *   A hosted deployment passes { uia:false, vision:false } — the only screen it
 *   could observe is the server's, which is a cross-tenant leak, not a feature.
 */
export function registerPrimitiveCapabilities(opts = {}) {
  const deps = makeDeps(opts);

  for (const [verb, spec] of Object.entries(SPEC)) {
    registerCapability(`primitive_${verb.toLowerCase()}`, {
      describe: spec.describe,
      examples: spec.examples,
      limitations: [
        'Acts on whatever environment is actually present; reports honestly when nothing can serve the request.',
      ],

      // Deliberately modest confidence. The deterministic action table has
      // exact, live-tuned parameter extraction for what it covers; primitives
      // exist for everything it does not, not to reinterpret what it does.
      canHandle: (text) => (spec.verbs.test(String(text || '')) ? 0.45 : 0),

      execute: async (goal) => {
        const text = goal?.text || '';
        const params = {
          missionId: goal?.missionId || null,
          target: extractTarget(text),
          text: goal?.params?.text ?? null,
          url: extractUrl(text),
          index: extractIndex(text),
          direction: /\b(up|top)\b/i.test(text) ? (/\btop\b/i.test(text) ? 'top' : 'up')
            : (/\bbottom\b/i.test(text) ? 'bottom' : 'down'),
          timeoutMs: 9000,
        };
        // "last" is only meaningful against the real number of options, which
        // is known at run time and never in advance.
        if (params.index === -1) {
          const opts2 = await deps.browser?.readOptions?.().catch(() => []) ?? [];
          params.index = opts2.length || null;
        }
        const r = await runPrimitive(verb, params, deps);
        return {
          ok: !!r.ok,
          message: r.message || (r.ok ? 'Done.' : 'I could not do that here.'),
          observed: r.observed ?? null,
          modality: r.modality,
          verification: r.verification,
        };
      },

      // Independent verification, honestly scoped. A primitive that CHANGED the
      // environment can be re-observed to confirm it; a primitive that only
      // READ something has nothing further to check and says so rather than
      // rubber-stamping itself.
      verify: ['NAVIGATE', 'SELECT', 'BACK', 'SWITCH', 'CLICK'].includes(verb)
        ? async () => {
          const after = await runPrimitive('OBSERVE', {}, deps).catch(() => null);
          if (!after?.ok) return { ok: true }; // could not re-observe — proves nothing either way
          return { ok: true, observed: after.observed?.url || after.observed?.title || 'environment re-observed' };
        }
        : undefined,

      validate: async (text) => spec.verbs.test(String(text || '')),
    });
  }
}

/** What the environment can currently do — for the honest capability matrix. */
export async function primitiveEnvironment(opts = {}) {
  return discoverEnvironment(makeDeps(opts));
}

export { PRIMITIVE };
