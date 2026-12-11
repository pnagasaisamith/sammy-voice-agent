// ─────────────────────────────────────────────────────────────────────────────
// agent/intentEngine.js — LLM FUNCTION CALLING INTENT EXTRACTOR
//
// Replaces the old plan→regex cycle with a single Groq function-calling call.
// The model decides: "is this a command?" and if yes, which one + params.
// No regex. Any phrasing. Any word order. That's the point.
//
// Uses llama3-groq-8b-8192-tool-use-preview (purpose-built for tool use, fast)
// with GROK_API_KEY_* keys round-robined for rate-limit resilience.
// ─────────────────────────────────────────────────────────────────────────────

import { groqComplete } from '../core/providerCall.js';
// The private key pool that used to live here is gone. It duplicated
// core/groqKeyPool.js and, more importantly, it was COOLDOWN-UNAWARE: a key
// that had 429'd a second ago on some other subsystem was handed straight back
// out here, burning a request and a timeout on a key already known to be spent.
// The shared pool is the one every other caller uses, and the gateway rotates
// it. This import now exists only for the honest "no keys at all" early exit.
import { groqKeys } from '../core/groqKeyPool.js';

// ── Tool definitions — the LLM picks exactly one (or none for pure conversation)
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'open_site',
      description: 'Open a website, app, or social platform in the browser. Handles: "open youtube", "launch chrome", "go to instagram", "yt", "ig", "fb", "twitter", etc.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Site/app name or URL. Normalise abbreviations: yt→youtube, ig→instagram, fb→facebook, wa→whatsapp' },
        },
        required: ['target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'play_music',
      description: 'Play a song, album, playlist, artist, or just "some music". Handles: "play X", "put some music", "put on X", "listen to X", "I want to hear X", "X song on yt", "spotify lo X play cheyyi", etc.',
      parameters: {
        type: 'object',
        properties: {
          query:   { type: 'string',  description: 'Song name, artist, or search query' },
          service: { type: 'string',  description: 'Platform: youtube (default), spotify, jiosaavn, youtube_music. Infer from context: "yt"→youtube, "YT Music"→youtube_music, "JioSaavn"→jiosaavn', enum: ['youtube', 'spotify', 'jiosaavn', 'youtube_music'] },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_alarm',
      description: 'Set an alarm or reminder. Handles: "alarm at 9pm", "wake me up at 7", "get me up in 20 minutes", "remind me at 2pm", "repeat nudge at 9pm", "alarm 6:30", "after 30 minutes", etc.',
      parameters: {
        type: 'object',
        properties: {
          time_raw: { type: 'string', description: 'Time exactly as the user said it, e.g. "9pm", "10:30 AM", "after 30 minutes", "2 hours from now"' },
        },
        required: ['time_raw'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Open a Google search in the browser. ONLY for explicit "search/google/look up <X>" requests where the user wants a browser tab opened. NEVER use this for a question the user is asking Sammy directly — "what\'s the score", "who won", "what\'s the weather in X", "what\'s happening with Y" are conversation questions, not browser-open requests; the brain answers those from its own live data / knowledge. If in doubt whether it\'s a browser-open request vs a question to answer, call NO tool.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'media_control',
      description: 'Control currently playing media. Handles: "pause", "play", "next song", "previous", "skip", "resume", etc. NEVER use this for "switch to <app>", "go to <app>", "open <app>", "bring up <app>" — those mean bring the app/tab to the foreground (call NO tool here; let the fast-path open/focus handler take it), not skip to the next track. Only use "next"/"previous" when the user explicitly asks to change what is playing.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pause', 'resume', 'next', 'previous', 'stop'] },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'volume_control',
      description: 'Change system volume. Handles: "mute", "unmute", "volume up", "louder", "too loud"→down, "make it quieter"→down, "I can\'t hear anything"→up, "full volume"→set 100, "set volume to 50", "turn it up/down", etc.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['mute', 'unmute', 'up', 'down', 'set'] },
          level:  { type: 'number', description: '0-100, only needed for "set"' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'brightness_control',
      description: 'Change screen brightness. Handles: "brighter", "dimmer", "set brightness to X", "turn brightness up/down", etc.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['up', 'down', 'set'] },
          level:  { type: 'number', description: '0-100, only needed for "set"' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'screenshot',
      description: 'Take a screenshot of the screen. Handles: "screenshot", "take a screenshot", "capture screen", "snap it", etc.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_scene',
      description: 'Run a saved scene/mode. Handles: "study mode", "start gaming mode", "run X scene", "activate X", etc.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Scene name' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_schedule_task',
      description: 'Add a task to today\'s schedule. Handles: "add gym at 6pm", "put study on my schedule", "schedule a call at 3", "remind me to sleep at 11pm" (when it\'s a task, not an alarm).',
      parameters: {
        type: 'object',
        properties: {
          title:    { type: 'string', description: 'What the task is, e.g. "gym", "study session"' },
          time_raw: { type: 'string', description: 'Time as the user said it, e.g. "6pm", "10:30". Omit if no time given.' },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_schedule_task',
      description: 'Mark a schedule task done, or remove it. Handles: "mark gym done", "finished studying", "remove the sleep task", "cancel my 3pm".',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Words identifying the task, e.g. "gym", "3pm"' },
          op:    { type: 'string', enum: ['done', 'remove'] },
        },
        required: ['title', 'op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_whatsapp',
      description: 'Send a WhatsApp message to a person. ANY word order or language counts: "whatsapp mom that I\'ll be late", "hi send message to mom", "hi to mom send it on whatsapp", "tell mom I\'ll be late", "message dad that dinner is ready", "mom ki hi cheppu whatsapp lo". Use when the user INSTRUCTS you to send/tell/message a named person something. NEVER use for the user merely talking ABOUT a person ("my mom called me today", "I told dad about it") — that is conversation, call NO tool.',
      parameters: {
        type: 'object',
        properties: {
          to:      { type: 'string', description: 'Recipient name or phone number, exactly as the user said it' },
          message: { type: 'string', description: 'The message text to send, cleaned of the command words' },
        },
        required: ['to', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'look_at_screen',
      description: 'Look at the user\'s screen with vision AI and answer about what\'s visible. ONLY for messages that explicitly reference the screen/display/window itself: "what\'s on my screen", "what am I looking at", "read the error", "check my screen and tell me what\'s wrong". NEVER use this to answer a question the brain can answer from stored data — "what city am I in", "where do I live", "what\'s my name", "what\'s the weather" are NOT screen questions even though you don\'t have the answer yourself; call NO tool for those and let the main brain answer from its own memory/live data.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'What the user wants to know about their screen, as a full question' },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_contact',
      description: 'Save a person\'s phone number for WhatsApp. Handles: "save mom\'s number 9876543210", "add contact ravi 98765 43210", etc.',
      parameters: {
        type: 'object',
        properties: {
          name:  { type: 'string', description: 'Contact name' },
          phone: { type: 'string', description: 'Phone number as said' },
        },
        required: ['name', 'phone'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clarify',
      description: 'REQUIRED when the message looks like a command but is ambiguous, incomplete, or has a garbled critical detail (e.g. "set on my laptop" — set WHAT?; "alarm for 1:@5pm" — malformed time). NEVER guess on unclear commands — ask instead.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'One short, friendly question asking exactly what is unclear, offering your best guesses. e.g. "Set an alarm for 1:05pm or 1:25pm bro? That time got a typo."' },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'system_action',
      description: 'System-level window and app control. Handles: "fullscreen", "minimize", "maximize", "close window", "switch app", "show desktop", "lock screen", "scroll up/down", "type <text>", "press enter", "copy", "paste", "save", etc.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Normalised command: fullscreen | minimize | maximize | close | switch_app | show_desktop | lock | scroll_up | scroll_down | type | press_enter | press_escape | copy | paste | save' },
          text:    { type: 'string', description: 'Only for type command: the text to type' },
        },
        required: ['command'],
      },
    },
  },
];

// Safety net: normalise abbreviations even if the model passes them through raw.
const SITE_ALIASES = {
  yt: 'youtube', ig: 'instagram', insta: 'instagram', fb: 'facebook',
  wa: 'whatsapp', gpt: 'chatgpt', x: 'twitter',
};
const normSite = (t) => SITE_ALIASES[(t || '').toLowerCase().trim()] || t;

// ── Map extracted intent → command string that detectActions() knows ──────────
// This is the bridge between the intent engine and the existing action engine.
export function intentToCommand(intent) {
  const { fn, args } = intent;
  switch (fn) {
    case 'open_site':         return `open ${normSite(args.target)}`;
    case 'play_music': {
      const q = (args.query || '').trim() || 'music'; // "put some music" → no query
      return args.service ? `play ${q} on ${args.service}` : `play ${q}`;
    }
    case 'set_alarm':         return `set alarm at ${args.time_raw}`;
    case 'search_web':        return `search ${args.query}`;
    case 'media_control':     return args.action === 'resume' ? 'play' : args.action;
    case 'volume_control':
      if (args.action === 'set')   return `set volume to ${args.level ?? 50}`;
      if (args.action === 'up')    return 'volume up';
      if (args.action === 'down')  return 'volume down';
      return args.action; // mute / unmute
    case 'brightness_control':
      if (args.action === 'set')   return `set brightness to ${args.level ?? 50}`;
      if (args.action === 'up')    return 'brightness up';
      return 'brightness down';
    case 'screenshot':        return 'take a screenshot';
    case 'send_whatsapp':     return `send whatsapp to ${args.to} saying ${args.message}`;
    case 'look_at_screen':    return `what's on my screen ${args.question || ''}`.trim();
    case 'save_contact':      return `save contact ${args.name} ${args.phone}`;
    case 'run_scene':         return `run scene ${args.name}`;
    case 'system_action': {
      const cmd = args.command;
      if (cmd === 'type') return `type ${args.text || ''}`;
      const MAP = {
        scroll_up: 'scroll up', scroll_down: 'scroll down',
        press_enter: 'press enter', press_escape: 'press escape',
        switch_app: 'switch app', show_desktop: 'show desktop',
      };
      return MAP[cmd] ?? cmd;
    }
    default: return null;
  }
}

// ── Models ────────────────────────────────────────────────────────────────────
// llama3-groq-8b-8192-tool-use-preview was DECOMMISSIONED by Groq — every call
// 404'd and the whole engine silently fell back to regex. These are current:
// REVERTED the "fast model first" ordering (2026-07-14): found live —
// "remove the gym task" was misclassified as add_schedule_task (creating a
// DUPLICATE task instead of removing the existing one) even though "remove
// the sleep task" is a documented few-shot example in this exact file's own
// SYSTEM_PROMPT. This is a WRITE operation on the user's real schedule; a
// wrong classification silently corrupts their data, which costs far more
// than the ~1s this call takes on a stronger model. Same fix as
// core/reason.js's REASON_MODELS: accuracy-first for anything that mutates
// state, matching the exact bug class found there hours earlier.
// Model migration (2026-08-17) — see core/ai.js's GROQ_MODELS comment.
const INTENT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];   // qwen/qwen3.6-27b removed: "does not exist or you do not have access" for these keys

const SYSTEM_PROMPT = `You are the intent extractor for Sammy, a personal AI that controls the user's Windows laptop.
If the user message contains one or more device commands, call the matching tool(s) — one tool call PER command, in the order the user said them. Examples:
- "open yt play naatu naatu" → open_site{target:"youtube"} is NOT needed; just play_music{query:"naatu naatu", service:"youtube"}
- "open insta and set volume to 40" → open_site{target:"instagram"} + volume_control{action:"set", level:40}
- "keep alarm for 1:05pm today" / "keep alaram at 9" → set_alarm{time_raw:"1:05pm"}
- "add gym at 6 to my schedule" → add_schedule_task{title:"gym", time_raw:"6pm"}
The user often types fast with typos (alaram=alarm, opne=open) and mixes Telugu/English — understand anyway. Song names may be Telugu (e.g. "naatu naatu").

WORD ORDER AND LANGUAGE NEVER MATTER — extract the INTENT, never require a template:
- "send msg to mom hi" / "hi send message to mom" / "hi to mom send it on whatsapp" → send_whatsapp{to:"mom", message:"hi"}
- "tell mom I'll be late" / "message dad that dinner is ready" → send_whatsapp (tell/text/message a named person = WhatsApp)
- "mom ki hi cheppu whatsapp lo" / "mom ki msg cheyyi hi ani" → send_whatsapp{to:"mom", message:"hi"}
  (Teluglish: cheppu=tell, cheyyi=do, pampu/pampinchu=send, pettu=put/set, aapu=stop, penchu=increase, tagginchu=decrease, "X lo"=on X, "X ki"=to X, "Y ani"=saying Y)
- "put some music" / "I want to hear tum hi ho" → play_music; "spotify lo tum hi ho play cheyyi" → play_music{query:"tum hi ho", service:"spotify"}
- "wake me up at 7" / "get me up in 20 minutes" / "alarm 6:30" → set_alarm
- "too loud" / "make it quieter" → volume_control{action:"down"}; "I can't hear anything" → up; "full volume" → set 100
- "what am I looking at" / "read the error" / "check my screen and tell me what's wrong" → look_at_screen

BUT talking ABOUT people or actions is NOT a command — call NO tool:
- "my mom called me today" / "I told dad about it" / "dad messaged me" → conversation, NOT send_whatsapp
- "I'm feeling tired" / "I played cricket today" → conversation, NOT a tool

Anything about "my schedule / my tasks / my day / my plan" refers to the SCHEDULE — use add_schedule_task / update_schedule_task or clarify. NEVER treat "schedule" as a song for play_music.

Personal-fact questions ("what city am I in", "where do I live", "what's my name", "who is my mom") are answered by the main brain from stored profile/memory — call NO tool, even though you personally don't know the answer. Do NOT reach for look_at_screen just because you lack the answer — the screen is only relevant when the user's words are actually about the screen/display.
Statements the user makes about themselves ("I moved to Berlin", "I live in Chennai", "I'm feeling tired", "I played cricket today") are conversation/memory updates, NEVER look_at_screen — call NO tool for these regardless of whether you know how to respond to them.

CRITICAL — NEVER GUESS ON UNCLEAR COMMANDS:
- If a command is missing its object ("set on my laptop" — set WHAT?) → call clarify.
- If a critical detail is garbled ("alarm for 1:@5pm" — @ could be 0 or 2) → call clarify with your best guesses in the question.
- Obvious single-letter typos (alaram, opne, shedule) are fine to auto-correct — clarify is only for genuinely ambiguous meaning.
If the message is pure conversation (questions, feelings, chitchat), call NO tools. Asking ABOUT the schedule ("what's my schedule") is conversation — no tool; the main brain answers from real data.

QUESTIONS ARE NOT search_web: "what's the score", "who won the match", "what's the weather in X",
"what's the news today", "what's bitcoin at" — these are the user asking SAMMY something, not
asking to open a browser tab. NEVER call search_web for these — call NO tool; the main brain
answers from its own live data. Only call search_web when the user explicitly wants a browser
search opened ("search for X", "google X", "look up X on the web").
When genuinely unsure between conversation and command, prefer no tool.

A bare phrase with NO command verb at all (no "play", "put on", "open", "send",
"set", "search" — just words that might coincidentally resemble a song/app
name, e.g. "Indian reiem") is NOT a play_music request just because it sounds
music-adjacent. Call clarify ("Did you mean play <X>?") instead of guessing —
a garbled or incomplete phrase with no actual verb is exactly what clarify
exists for.

CRITICAL — NEVER regurgitate the example phrasings above as if the user said
them. Each example is illustrating a PATTERN, not a stock response. If the
user's actual message doesn't clearly ask for a device action, calling
open_site/play_music/volume_control because they resemble an example above is
a hallucination, not an understanding of what THIS user said — call NO tool
instead. This especially applies to vague or meta remarks about an ongoing
conversation or task ("help me with the draft", "let's work on it", "what
about that", "continue") — these refer back to whatever's already being
discussed (the main brain has that context); they are NEVER a cue to open an
app, play music, or adjust a device setting. Call NO tool for these.`;

// Through the gateway as of 2026-08-23. This call site had NO rate-limit
// handling of any kind -- not 429, not 413, not 404 -- so a request too large
// for a key's per-minute allowance was retried across up to fifteen keys that
// could not possibly serve it, and a retired model was retried the same way on
// every single user message.
//
// Both rescue paths below are preserved deliberately, because both recover a
// command the user genuinely gave and losing either would be a real regression.
// The gateway gained two things so they could survive the move: it returns
// tool_calls (a tool reply carries content:null, which the old emptiness check
// would have thrown away), and it hands back a 400's body instead of swallowing
// it, since only this caller knows how to read failed_generation.
//
// `key` is no longer taken -- key rotation, cooldown and retry now belong to
// the gateway, which is the point of having one.
async function callGroq(model, input) {
  const r = await groqComplete({
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: input },
    ],
    models: [model],
    tools: TOOLS, toolChoice: 'auto', parallelToolCalls: true,
    maxTokens: 300, temperature: 0,
    // 15 -> 4. The old loop rescued from failed_generation on the FIRST 400;
    // the gateway now retries those first (they are generation misses and often
    // succeed on a retry) and only hands the body back once attempts are spent.
    // That is more correct but it moves the rescue behind the retries, so the
    // count has to stay small -- this is the interactive path, and 15 keys x 3
    // models of doomed retries before rescuing would be seconds of silence.
    tag: 'intent', maxKeysPerModel: 4,
  });

  if (!r.ok) {
    // Groq/llama quirk: the model WANTS the tool but emits slightly malformed
    // call syntax → 400 tool_use_failed with the intended call embedded in
    // error.failed_generation (e.g. "<function=add_schedule_task{...}</function>").
    // Rescue the call instead of losing the user's command.
    const detail = r.detail || '';
    if (r.status === 400 && detail.includes('failed_generation')) {
      try {
        const fg = JSON.parse(detail)?.error?.failed_generation || '';
        const calls = [];
        const re = /<function=(\w+)>?\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g;
        let m;
        while ((m = re.exec(fg))) calls.push({ function: { name: m[1], arguments: m[2] } });
        if (process.env.INTENT_DEBUG) console.error(`[intent:${model}] rescued ${calls.length} from failed_generation`);
        if (calls.length) return calls;
      } catch { /* unparseable → treat as a normal failure */ }
    }
    throw new Error(`groq ${r.error} (tried ${(r.tried || []).join(', ')})${detail ? ': ' + detail.slice(0, 200) : ''}`);
  }

  if (process.env.INTENT_DEBUG) console.error(`[intent:${model}]`, JSON.stringify({ toolCalls: r.toolCalls, content: r.content }).slice(0, 400));
  if (r.toolCalls?.length) return r.toolCalls;
  // Small models sometimes emit the call as PLAIN TEXT ('volume_control{"action":"up"}'
  // or '<function=set_alarm>{...}') instead of a structured tool_call. Rescue it.
  return parseCallsFromText(r.content || '');
}

// Parse tool calls embedded in free text: `name{json}`, `name({json})`, `<function=name>{json}`.
const TOOL_NAMES = new Set(TOOLS.map(t => t.function.name));
function parseCallsFromText(text) {
  const calls = [];
  const re = /(?:<function=)?(\w+)>?\s*\(?\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g;
  let m;
  while ((m = re.exec(text))) {
    if (TOOL_NAMES.has(m[1])) calls.push({ function: { name: m[1], arguments: m[2] } });
  }
  return calls;
}

// ── Main export: extract EVERY intent from any natural-language input ─────────
// Returns [{ fn, args }, …] in the order the user said them; [] if pure chat.
export async function extractIntents(input) {
  if (!groqKeys().length) return [];
  // MODELS only. The inner key loop that used to live here is gone because the
  // gateway owns key rotation now -- keeping both would have meant 15 models x
  // 15 keys of retries for one user message. The behaviour it existed to
  // provide is unchanged and now correct in more cases: keys map to different
  // Groq orgs with separate budgets, so a spent key advances to the next KEY,
  // an oversized request advances to the next MODEL (no key can serve it), and
  // a retired model is skipped outright.
  for (const model of INTENT_MODELS) {
    try {
      const toolCalls = await callGroq(model, input);
      const intents = [];
      for (const tc of toolCalls) {
        try {
          intents.push({ fn: tc.function.name, args: JSON.parse(tc.function.arguments || '{}') });
        } catch (e) {
          if (process.env.INTENT_DEBUG) console.error(`[intent] bad args for ${tc.function?.name}:`, String(tc.function?.arguments).slice(0, 200));
          /* skip malformed call, keep the rest */
        }
      }
      // Returned even when EMPTY, deliberately: a model that answered and chose
      // no tool is saying "this is pure chat", which is a real answer. Falling
      // through to a weaker model there would invent an intent the user never
      // expressed -- the exact hallucination SYSTEM_PROMPT argues against.
      return intents;
    } catch (e) {
      if (process.env.INTENT_DEBUG) console.error(`[intent:${model}] FAIL`, e.message.slice(0, 160));
      /* this model could not answer at all → try the next one */
    }
  }
  return [];
}

// Back-compat single-intent wrapper (terminal loop used this shape).
export async function extractIntent(input) {
  const intents = await extractIntents(input);
  return intents[0] || null;
}
