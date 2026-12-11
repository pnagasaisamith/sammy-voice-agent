// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/toolSelect.js — SEND THE MODEL ONLY THE TOOLS THE REQUEST COULD NEED.
//
// Measured on the user's machine: the planner sent all 63 tool schemas with every request — about 7,800 tokens, 80% of a 9,450-token
// request. Groq's free tier allows 8,000 tokens per MINUTE for gpt-oss-20b, so the fast model rejected every real task as "request
// too large" and Sammy fell through to slower ones. Fewer tools = a request that fits, and fewer tokens to read = a faster answer.
//
// The rule is deliberately generous (a missing tool is a failed task; an extra tool just costs tokens):
//   • a small always-on core;
//   • groups switched on by words in the request AND in the conversation context (what is on screen, what was just asked);
//   • the whole set is restored after the model struggles (see mission.js: after 2 failures, or a turn with no tool call).
// ─────────────────────────────────────────────────────────────────────────────

import { personalIntent, PERSONAL_TOOL_NAMES } from '../../brain/recall.js';

const GROUPS = {
  core: ['finish', 'wait', 'plan'],
  web: ['browser_open', 'browser_search', 'browser_open_result', 'browser_navigate', 'browser_read_page', 'browser_click', 'browser_type', 'browser_back', 'browser_extract',
    'browser_tabs', 'browser_scroll', 'browser_new_tab', 'browser_switch_tab', 'browser_close_tab', 'browser_screenshot'],
  see: ['browser_see', 'browser_act', 'browser_controls', 'browser_click_control', 'browser_point_click'],
  media: ['media_status', 'media_control', 'feed_step', 'media_like', 'media_watch_feed'],
  computer: ['computer_open_app', 'computer_list_windows', 'computer_focus_window', 'computer_look_at_screen', 'computer_read_window', 'computer_click', 'computer_type', 'computer_press_keys', 'computer_do', 'system_control', 'app_ui'],
  shell: ['execute_command'],
  files: ['file_list', 'file_info', 'file_read', 'read_document', 'file_search', 'file_write', 'file_make_folder', 'file_copy', 'file_move', 'file_delete', 'create_document'],
  remind: ['create_reminder', 'schedule_task', 'schedule_list', 'schedule_cancel'],
  routines: ['run_mode', 'routine_list', 'routine_run'],
  research: ['research_topic', 'live_data'],
  memory: ['memory_remember', 'memory_recall'],
  gateway: ['gateway_status', 'gateway_models', 'gateway_ask'],
  builder: ['project_create', 'project_write_files', 'project_run', 'project_preview', 'project_logs', 'file_read', 'file_list'],   // Lane F (keep in step with tools/laneF.js)
};

const R = {
  web: /\b(go to|goto|visit|navigate|search|google|look ?up|website|web ?site|site|page|link|url|browser|tab|login|log ?in|sign ?in|download|buy|order|cart|checkout|amazon|flipkart|youtube|instagram|insta|facebook|twitter|x\.com|whatsapp web|netflix|hotstar|prime|spotify|tiktok|reddit|linkedin|github|gmail|maps|wikipedia|news|read|click|type|fill|form|scroll|watch|play|stream|screenshot|screen ?shot|\.com|\.in|\.org|http)/i,
  see: /\b(click|tap|press|select|choose|button|menu|icon|link|dots?|heart|toggle|checkbox|dropdown|tab|cookie|accept|agree|decline|login|log ?in|sign ?(in|up)|form|fill|add to|cart|buy|subscribe|follow|share|save|what.?s (on|here)|what is (on|this|here)|on (the |this )?(page|screen)|see|look|screen|page|find the|where is|how do i|unknown|corner|top|bottom|left|right|second|third|first|last)\b/i,
  media: /\b(video|reel|reels|short|shorts|song|music|track|playlist|episode|season|movie|film|play|pause|resume|mute|unmute|like|unlike|scroll|swipe|next|previous|skip|rewind|forward|seek|replay|watch|stream|podcast)\b|\b\d+:\d{2}\b/i,
  computer: /\b(notepad|wordpad|calculator|word|excel|powerpoint|paint|explorer|settings|task manager|cmd|terminal|powershell|vs ?code|code editor|apps?\b|application|window|desktop|taskbar|start menu|keyboard|shortcut|press|hotkey|type (it |this )?(in|into)|volume|brightness|bluetooth|wi-?fi|battery|disk|cpu|memory usage|lock|shut ?down|restart|sleep|screenshot|clipboard|spotify|whatsapp|slack|discord|zoom|teams|outlook|illustrator|photoshop|premiere|clock|calendar|camera|mic|microphone|speaker|print|install|uninstall|open (an? )?app|night ?light|do not disturb|dnd|focus assist|earphones?|headphones?|sound (output|device)|audio device)\b/i,
  shell: /\b(run|execute|command|terminal|powershell|cmd|bash|script|npm|pip|git|node|python|install|uninstall|ping|ipconfig|netstat|tasklist|kill|process|port)\b/i,
  files: /\b(file|files|folder|folders|document|docs?|docx|pdf|xlsx?|csv|txt|ppt|pptx|download(s|ed)?|desktop|documents|pictures|photos?|resume|cv|rename|copy|move|delete|remove|save (it |this )?(as|to|in)|write (a |the )?(file|doc|report|note)|create (a |the )?(file|doc|report|folder)|report|spreadsheet|attachment|zip|extract|path|directory|drive|onedrive)\b/i,
  remind: /\b(remind|reminder|alarm|schedule|scheduled|every (day|week|morning|evening|night|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|tomorrow|tonight|later|timer|recurring|repeat|at \d{1,2}(:\d{2})? ?(am|pm)?|in \d+ (minutes?|hours?|days?)|wake me|don.?t let me forget|calendar|meeting|appointment|deadline)\b/i,
  routines: /\b(mode|routine|workflow|my (morning|work|study|focus) (mode|routine)|run my|start my|taught|teach)\b/i,
  research: /\b(research|compare|comparison|latest|news|best|top \d+|vs\.?|versus|review|summar(y|ise|ize)|find out|what is|what are|what.?s|who is|who was|when (is|was|did)|where is|how (to|do|does|many|much|long|old|far)|why|explain|tell me about|weather|temperature|forecast|rain|score|match|cricket|ipl|price|stock|share price|crypto|bitcoin|rate|exchange|today|right now|currently|trending|population|capital|definition|meaning)\b/i,
  memory: /\b(remember|recall|memory|forget|my (name|favou?rite|birthday|number|address|email)|what did i|i told you|you know|about me|note that|keep in mind)\b/i,
  gateway: /\b(gateway|freellmapi|omniroute|second opinion|ask (another|a different|gpt|llama|gemini|claude|deepseek)|other model)\b/i,
  builder: /\b(build|make|mak|create|code|develop|generate|write|likh)\b[^.]{0,60}\b(website|web ?site|web ?page|landing page|portfolio|app|game|script|program|tool|cli|page|site|dashboard|chart|calculator|bot|project)\b|\b(todo|to-do) (app|list)\b|\b(python|node) (script|cli)\b|\bthree\.?js\b|\bvite\b/i,
};

// Lane E (personal brain). Its own group, switched on only by RETRIEVAL intent (look for / where is / from last month / duplicates…),
// never by the broad "files" words: the planning-size budget (tests/prompt.test.mjs) has ~10 tokens of headroom on the hardest request.
GROUPS.brain = ['brain_find_files', 'brain_folder_overview', 'organise_folder', 'organise_apply', 'organise_undo'];
const FILE_NOUN = /\b(files?|pdfs?|docx?|docs|documents?|excel|xlsx?|sheets?|spreadsheets?|csv|ppts?|pptx|slides?|presentations?|photos?|pictures?|images?|screenshots?|resumes?|cv|notes|assignments?|reports?|invoices?|downloads?|installers?|folders?|videos?)\b/i;
const FIND_VERB = /\b(find|locate|where(?:'s|s| is| are| did| was)?|search for|look(?:ing)? for|kaha|kahan|dhoondh|which|show me|pull up|get me|open (?:my|the|that))\b/i;
const MEMORY_CUE = /\b(last (?:week|month|year|night)|yesterday|days? ago|weeks? ago|earlier|(?:i|we) (?:made|saved|downloaded|wrote|had|got)|sent (?:me|by)|that (?:one|file|doc)|vachindi)\b/i;
const MAKE_VERB = /\b(create|make|build|generate|draft|compose|write|save|new)\b/i;
const SPACE_CUE = /\b(duplicates?|duplicated|taking (?:up )?(?:the )?(?:disk )?space|disk space|storage|biggest files|largest files|old (?:setup|installer)s?|installers?|clean ?up|clean (?:my|the) (?:downloads?|desktop|documents|pictures|folder)|tidy|organi[sz]e|sort (?:out )?(?:my |the )?(?:downloads?|desktop|documents|pictures|folder))\b/i;
export function brainIntent(goal) {
  const g = String(goal || '');
  if (SPACE_CUE.test(g)) return true;
  if (!FILE_NOUN.test(g)) return false;
  if (FIND_VERB.test(g)) return true;
  return MEMORY_CUE.test(g) && !MAKE_VERB.test(g);
}
R.brain = { test: brainIntent };
// Lane L (Phases 24-28): screen time, browsing history, memories, switching the personal sources. Own group, only on explicit intent.
GROUPS.personal = PERSONAL_TOOL_NAMES;
R.personal = { test: personalIntent };
// Lane J (Phase 17): the user's REAL Chrome/Edge via the Companion extension. Only when the request names that browser or its tabs,
// so Sammy Browser stays the default for plain web tasks.
GROUPS.companion = ['companion_status', 'companion_tabs', 'companion_read_page', 'companion_open_tab', 'companion_switch_tab', 'companion_click', 'companion_type', 'companion_scroll', 'companion_media', 'companion_close_tabs'];
R.companion = /\b(chrome|edge|my (real |own |normal )?browser|companion|(my|open|all|other|which|those|these) tabs|what am i (watching|reading|looking at)|in my (chrome|edge))\b/i;

// Lane R: "give me my daily brief" went to Google News because daily_brief was never offered. Own tiny group on explicit brief wording.
GROUPS.brief = ['daily_brief'];
R.brief = /\b(daily|morning|evening|today'?s|my|the) (brief|briefing|digest|summary of my day)\b|\bbrief me\b|\bbriefing\b|\bwhat'?s my day (look|like)|\bmy day (look|like)/i;

/** Which groups of tools/instructions this request touches. Pure (tested). */
export function groupsFor(goal, context = '') {
  const g = String(goal || ''), c = String(context || '');
  const on = (k) => R[k].test(g);
  const out = new Set(['core']);
  const screenCtx = /The browser is showing:/.test(c), mediaCtx = /A video\/audio player on that page/.test(c);
  if (on('web') || on('media') || screenCtx) out.add('web');
  if (on('see') || (screenCtx && /\b(it|this|that|the|one|click|tap|press|heart|dots?|menu|share|save|bookmark|follow|subscribe)\b/i.test(g))) out.add('see');
  if (on('media') || mediaCtx) out.add('media');
  for (const k of ['computer', 'shell', 'files', 'remind', 'routines', 'research', 'memory', 'gateway', 'brain', 'personal', 'companion', 'builder', 'brief']) if (on(k)) out.add(k);
  // Always include see tools when the browser is showing — users often want to interact with what's on screen
  if (screenCtx && !out.has('see')) out.add('see');
  // A request that matched nothing specific still gets the browser, desktop apps, research and memory — never a bare set.
  if (out.size <= 1) { for (const k of ['web', 'see', 'computer', 'research', 'memory']) out.add(k); }
  return out;
}

/** Which tool names to offer, given the request and any conversation context. Pure (tested). */
export function selectToolNames(goal, context = '') {
  const c = String(context || '');
  const names = new Set(GROUPS.core);
  const groups = groupsFor(goal, context);
  for (const k of groups) if (GROUPS[k]) GROUPS[k].forEach((n) => names.add(n));
  if (groups.size <= 1) ['computer_open_app', 'research_topic', 'live_data', 'memory_recall', 'create_reminder', 'file_search'].forEach((n) => names.add(n));
  // Short references to what was just done ("do that again", "the other one") need the tools that were just used.
  for (const m of c.matchAll(/\[tools: ([^\]]+)\]/g)) m[1].split(',').map((s) => s.trim()).forEach((n) => names.add(n));
  return names;
}

/** Filter a tool-schema list (OpenAI shape) to the selected names, keeping the original order. */
export function selectTools(goal, tools, context = '', extraNames = []) {
  const names = selectToolNames(goal, context);
  for (const n of extraNames || []) names.add(n);                   // the Thinker's hinted tools are always offered (R8/R12/R13: a skipped tool can't be called if it was never shown)
  const picked = tools.filter((t) => names.has(t.function?.name));
  return picked.length >= 4 ? picked : tools;                       // never offer a uselessly small set
}

/** Tool names of the broad everyday groups: the middle step between "just what the request needs" and "every tool" (which alone is ~7.8k tokens). */
export const everydayToolNames = () => ['web', 'see', 'computer', 'files', 'research', 'memory'].flatMap((k) => GROUPS[k]);

export const toolChars = (tools) => JSON.stringify(tools || []).length;
