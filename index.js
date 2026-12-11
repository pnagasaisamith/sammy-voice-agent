import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Load .env from THIS file's folder — works no matter where node is launched from
dotenv.config({ path: path.join(__dirname, '.env') });
import readline from 'readline';
import { c } from './utils/colors.js';
import { logger } from './utils/logger.js';
import { buildSystemPrompt } from './core/prompt.js';
import { loadProfile, needsOnboarding, runOnboarding } from './core/profile.js';
import { getInstallationId } from './core/installation.js';
import { printStartupReport, validateConfig } from './core/config.js';
import { askSammy, streamSammy, wasRateLimited } from './core/ai.js';
import { analyzeMessage, detectMood } from './core/analyzer.js';
import { parseTimer, setTimer } from './core/taskRunner.js';
import fs from 'fs';
import { tts, setVoice, getVoice, setEmotion } from './voice/tts.js';
import { record, recordWithEarlyStop, stopRecordingEarly, recordAmbient, audioHasSpeech } from './voice/recorder.js';
import { startWindowsSTT, startLivePartials, transcribe } from './voice/stt.js';
import { extractAndSave } from './memory/autoMemory.js';
import { initRecall, recall, indexTurn, recallStatus } from './memory/recall.js';
import { logTurn } from './memory/sessionLogger.js';
import { runInsights, loadInsights, shouldRunInsights } from './insights/insightEngine.js';
import { buildGrowthContext, growthDashboard, guardianScan } from './insights/growthEngine.js';
import {
  buildProactiveContext, proactiveDashboard, dailyCheckIn, eveningReflection,
  setFocus, completeFocus, ensureFocus, getProactiveNudge,
} from './insights/proactiveEngine.js';
import {
  detectAction, detectActions, runAction, tierOf, isSafe, describeAction,
  agentDashboard, buildAgentContext, warmUp,
} from './agent/actionEngine.js';
import { planActions, looksLikeAction } from './agent/planner.js';
import { extractIntents, intentToCommand } from './agent/intentEngine.js';
import { getWeather } from './live/weather.js';
import { getTopNews } from './live/news.js';
import { getAINews } from './live/ai_news.js';
import { getGitHubStats } from './live/github.js';
import { getRandomTechFact } from './live/tech_facts.js';
import { getDailyQuote } from './live/quotes.js';
import { getIndiaMatches } from './live/cricket.js';
import { getLiveMatches } from './live/fifa.js';
import { checkGuardian, guardianResponse } from './guardian/protector.js';
import { SessionTimer } from './guardian/burnout.js';
import { handleNotionCommand } from './notion/commands.js';
import { fetchTodaySchedule } from './notion/schedule.js';
import { discoverDatabases } from './notion/notionClient.js';
import {
  loadAllMemory, saveFact, getLearnedFacts,
  addGoal, completeGoal, getActiveGoals,
  markHabit, getHabits,
  addPromise, keepPromise, getPendingPromises,
  logSession,
} from './memory/memoryManager.js';

// Terminal CLI is ALWAYS local, NEVER hosted/authenticated — one stable
// storageKey for this process's entire run.
const STORAGE_KEY = `installation:${getInstallationId()}`;

// Profile-driven identity — reassigned after onboarding for a brand-new user.
let PROFILE       = await loadProfile(STORAGE_KEY);
let USER_NAME     = PROFILE.name || process.env.USER_NAME || 'friend';
const USER_CITY   = process.env.USER_CITY   || '';
const GITHUB_USER = process.env.GITHUB_USERNAME || '';

// Maps a detected mood → the emotional tone Sammy's VOICE should answer with.
// (A win always overrides to excited.) This is what makes him sound human.
const MOOD_TO_EMOTION = {
  fired_up: 'excited', motivated: 'excited', proud: 'excited',
  sad: 'gentle', tired: 'gentle',
  stressed: 'calm', frustrated: 'calm',
  nostalgic: 'reflective',
};

// ── State ─────────────────────────────────────────────────────────────────
// SAMMY_TEXT_ONLY=1 (or SAMMY_TEST=1) → headless text mode: no mic, no TTS.
// Useful for quiet rooms, automated testing, or when you just want to type.
const TEXT_ONLY = process.env.SAMMY_TEXT_ONLY === '1' || process.env.SAMMY_TEST === '1';
let SPEAK_MODE = !TEXT_ONLY;     // Sammy speaks responses by default
let AMBIENT_MODE = !TEXT_ONLY;   // hands-free voice ON by default: just talk. Toggle with /voice
// Hybrid live STT: show words as you speak (Windows Speech) + Whisper-accurate final.
// On by default; set SAMMY_LIVE_STT=0 if the parallel mic capture ever misbehaves.
const LIVE_STT = process.env.SAMMY_LIVE_STT !== '0' && !TEXT_ONLY;
// VOICE: Whisper is the AUTHORITATIVE transcript (accurate on accents/song names) —
// this is the path that worked reliably. The earlier "prefer on-device transcript"
// speed mode could DROP real speech when Windows Speech was empty and Whisper ran a
// touch slow ("not hearing"), so it's now OFF by default — opt in with
// SAMMY_VOICE_FAST=1. The Whisper wait is capped only as a safety net against a hung
// request (generous, so valid-but-slow transcriptions are never thrown away).
const VOICE_FAST = process.env.SAMMY_VOICE_FAST === '1';
const VOICE_WHISPER_CAP_MS = Math.max(1500, Number(process.env.VOICE_WHISPER_CAP_MS) || 5000);
let sessionTimer;

// ── Readline setup ────────────────────────────────────────────────────────
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

// Simple async question — works reliably in PowerShell
function askLine(prompt) {
  return new Promise((resolve) => {
    rl.question(prompt, resolve);
  });
}

// Pull the first natural sentence from Sammy's reply for speaking.
// Speaking shorter text = faster TTS generation = less wait time.
function toSpoken(text) {
  const stripped = text
    .replace(/\*+|#{1,6}\s?|`+/g, '')
    .replace(/[━─═]/g, '')
    .trim();
  // First sentence ending in . ! or ?
  const m = stripped.match(/^.{10,}?[.!?]/);
  return (m ? m[0] : stripped.slice(0, 120)).trim();
}

// Speak an ENTIRE block of text — split into sentences and queue them all so the
// whole reply is read aloud (not just the first line). One voice, in order.
function queueSpeech(text) {
  if (!SPEAK_MODE) return;
  const clean = (text || '').replace(/\*+|#{1,6}\s?|`+/g, '').replace(/[━─═]/g, '').trim();
  const sentences = clean.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || [clean];
  sentences.forEach(s => { const t = s.trim(); if (t.length >= 2) tts.queue(t); });
}

// ── Speak with interruption ───────────────────────────────────────────────
async function speakWithInterrupt(text) {
  if (!SPEAK_MODE) return { interrupted: false, pendingInput: null };
  const spokenText = toSpoken(text);

  let interrupted = false;
  let pendingInput = null;

  // Listen: if user types + presses Enter while TTS plays → interrupt
  const lineHandler = (line) => {
    interrupted = true;
    pendingInput = line.trim();
    tts.stop();
  };
  rl.once('line', lineHandler);

  await Promise.race([tts.speak(spokenText), new Promise(r => setTimeout(r, 10000))]);

  rl.removeListener('line', lineHandler);

  if (interrupted) {
    process.stdout.write(c.warn('\n  [interrupted]\n'));
  }
  return { interrupted, pendingInput };
}

// ── Voice input — push to talk (Groq Whisper) ─────────────────────────────
// Empty Enter → start recording. Speak. Press Enter again → stop. The audio goes
// to Groq Whisper (accurate even with background noise). Type anything → sends
// directly, no mic. You control the start/stop so noise is never mistaken for you.
async function getVoiceInput() {
  return new Promise((resolve) => {
    process.stdout.write(c.user(`\n${USER_NAME}: `));

    rl.once('line', async (line) => {
      const typed = line.trim();
      if (typed) { resolve(typed); return; } // typed → use directly

      // Empty Enter → start mic. Wait until it's ACTUALLY recording before telling
      // him to speak (PowerShell takes ~1s to warm up — speaking earlier lost audio).
      process.stdout.write(c.dim('  🎤 Starting mic...'));
      const rec = recordWithEarlyStop(20);
      await Promise.race([rec.started, new Promise(r => setTimeout(r, 2500))]);
      process.stdout.write('\r' + ' '.repeat(40) + '\r');
      process.stdout.write(c.win('  🔴 Speak now — press Enter when done.'));

      const stopHandler = () => stopRecordingEarly();
      rl.once('line', stopHandler);

      let audioFile = null;
      try { audioFile = await rec.promise; } catch { audioFile = null; }
      rl.removeListener('line', stopHandler);
      process.stdout.write('\r' + ' '.repeat(50) + '\r');

      if (!audioFile) {
        process.stdout.write(c.warn('  Mic didn\'t capture. Type your message: '));
        rl.once('line', (l) => resolve(l.trim() || null));
        return;
      }

      process.stdout.write(c.dim('  ✍️  Transcribing...'));
      let text = '';
      try { text = await transcribe(audioFile); } catch { text = ''; }
      process.stdout.write('\r' + ' '.repeat(30) + '\r');

      // Need at least 2 real characters — guards against empty/garbage transcriptions.
      if (text && text.replace(/[^a-z0-9]/gi, '').length >= 2) {
        console.log(c.user(`${USER_NAME} (voice): `) + text);
        resolve(text);
      } else {
        process.stdout.write(c.warn('  Couldn\'t make that out clearly. Type it: '));
        rl.once('line', (l) => resolve(l.trim() || null));
      }
    });
  });
}

// ── Text input flow ───────────────────────────────────────────────────────
async function getTextInput() {
  return askLine(c.user(`\n${USER_NAME}: `));
}

// ── Ambient (hands-free) input ─────────────────────────────────────────────
// Loops: wait until Sammy isn't speaking → record with voice-activity auto-stop →
// skip silence locally → Whisper → return what you said. Press Enter or say
// "stop listening" to exit. Returns the utterance, or null when ambient ends.
async function getAmbientInput() {
  let typedInput = null;

  // One persistent key listener while listening:
  //  - empty Enter            → IGNORED (no accidental exit anymore)
  //  - "exit"/"stop"/"/ambient"/"stop listening" → leave hands-free mode
  //  - any other typed text    → send it as a message (typing always works)
  const lineHandler = (line) => {
    const raw = (line || '').trim();
    if (!raw) return; // bare Enter does nothing
    const t = raw.toLowerCase();
    if (t === 'exit' || t === 'stop' || t === 'quit' || t === '/ambient' || t.includes('stop listening')) {
      AMBIENT_MODE = false;
    } else {
      typedInput = raw; // typed a real message → use it
    }
    stopRecordingEarly(); // react immediately, don't wait out the window
  };
  rl.on('line', lineHandler);

  try {
    while (AMBIENT_MODE) {
      if (typedInput) { const t = typedInput; typedInput = null; return t; }

      // Never capture while Sammy is talking — stops him hearing his own voice.
      if (tts.speaking) { await new Promise(r => setTimeout(r, 150)); continue; }

      process.stdout.write('\r' + c.dim('  🎧 Listening...  (just talk · or type · say "stop listening" to exit)     '));
      const rec = recordAmbient(9);
      // HYBRID live half: stream words as they're spoken and end the recording the
      // instant speech stops (~0.6s pause → auto-submit). Whisper still gives the
      // accurate final below. Fully optional — if it can't grab the mic, no harm.
      const live = LIVE_STT ? startLivePartials({
        onPartial: (t) => process.stdout.write('\r  🎤 ' + c.user(t) + ' '.repeat(Math.max(3, 30 - t.length))),
        onFinal: () => stopRecordingEarly(), // speech ended → stop recording now, don't wait the window
      }) : null;
      await Promise.race([rec.started, new Promise(r => setTimeout(r, 2500))]);

      let audioFile = null;
      try { audioFile = await rec.promise; } catch { audioFile = null; }
      const liveText = live?.lastText?.() || '';
      live?.stop();

      if (typedInput) { const t = typedInput; typedInput = null; return t; }
      if (!AMBIENT_MODE) break;
      if (!audioFile) { await new Promise(r => setTimeout(r, 150)); continue; }

      const lt = (liveText || '').trim();

      // Silence gate — but if the on-device recognizer already caught words, TRUST it:
      // never let the noise gate throw away a turn Sammy actually heard ("not hearing").
      if (!lt && !audioHasSpeech(audioFile)) continue;

      process.stdout.write('\r' + c.dim('  ✍️  hearing you...') + ' '.repeat(30));

      // SPEED: everyday commands & chat answer from the INSTANT local transcript — no
      // Whisper round-trip — so voice keeps pace with text. We only pay for Whisper
      // when accuracy matters (song/title-sensitive asks or long speech) or there's no
      // local text, and we CAP that wait so a slow network can't stall the turn.
      let text = '';
      const titleSensitive = /\b(play|put on|search|google|look up|watch|stream)\b/i.test(lt);
      const longish = lt.split(/\s+/).filter(Boolean).length > 7;
      if (VOICE_FAST && lt && !titleSensitive && !longish) {
        text = lt; // instant
      } else {
        text = await Promise.race([
          transcribe(audioFile).catch(() => ''),
          new Promise(r => setTimeout(() => r(''), VOICE_WHISPER_CAP_MS)),
        ]);
        if (!text && lt) text = lt; // Whisper empty/slow → fall back to the local transcript
      }
      process.stdout.write('\r' + ' '.repeat(70) + '\r');

      const clean = text.trim();
      if (clean.replace(/[^a-z0-9]/gi, '').length < 2) continue; // nothing real

      if (/\b(stop listening|exit ambient|stop ambient|turn off (the )?listening)\b/i.test(clean)) {
        AMBIENT_MODE = false;
        break;
      }

      console.log(c.user(`${USER_NAME} (voice): `) + clean);
      return clean;
    }
  } finally {
    rl.removeListener('line', lineHandler);
  }

  process.stdout.write('\r' + ' '.repeat(70) + '\r');
  console.log(c.dim('  🎧 Hands-free off — back to type/Enter. (say or type /ambient to turn back on)'));
  if (SPEAK_MODE) tts.queue('Hands free off bro.');
  return null;
}

// ── Get input ──────────────────────────────────────────────────────────────
// One switch: hands-free voice ON (talk or type) → ambient loop; OFF → type only.
async function getInput(prefilled = null) {
  if (prefilled) return prefilled; // use interrupted input directly
  if (AMBIENT_MODE) return getAmbientInput();
  return getTextInput();
}

// ── Healing stats helper ──────────────────────────────────────────────────
function getDaysSince(dateStr) {
  return Math.floor((Date.now() - new Date(dateStr)) / 86400000);
}
// Profile-driven timeline. For a user with an origin story it shows the healing
// counter; otherwise just "days building" + "days to ship". Nulls = section hidden.
function getHealingLine() {
  const origin = PROFILE.origin || {};
  const startISO = origin.has_origin ? origin.born_date : PROFILE.build_start;
  return {
    sinceOrigin:  origin.has_origin && origin.event_date ? getDaysSince(origin.event_date) : null,
    buildingDays: startISO ? getDaysSince(startISO) : null,
    daysToShip:   PROFILE.ship_date ? Math.max(0, Math.floor((new Date(PROFILE.ship_date) - Date.now()) / 86400000)) : null,
    originDate:   origin.event_date || null,
    bornDate:     origin.has_origin ? origin.born_date : PROFILE.build_start,
    shipDate:     PROFILE.ship_date || null,
  };
}

// ── Parse a schedule item's time → minutes since midnight ─────────────────
function parseScheduleMinutes(s) {
  if (!s.time) return null;
  try {
    const match = s.time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (!match) return null;
    let h = parseInt(match[1]);
    const m = parseInt(match[2]);
    const ampm = match[3]?.toUpperCase();
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return h * 60 + m;
  } catch { return null; }
}

// ── Morning Briefing ──────────────────────────────────────────────────────
async function showMorningBriefing() {
  const now = new Date();
  const hour = now.getHours();
  const nowMin = hour * 60 + now.getMinutes();
  const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const dateStr = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  const ME = PROFILE.companion_name || 'Sammy';
  const fmtShort = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { month: 'long', day: 'numeric', year: 'numeric' }); };

  console.clear();
  console.log(c.header('═'.repeat(60)));
  console.log(c.header(`  ${ME.toUpperCase()} v0  —  Your Soul Partner`));
  const hl = getHealingLine();
  const headerBits = [];
  if (hl.bornDate) headerBits.push(`Born: ${fmtShort(hl.bornDate)}`);
  if (hl.shipDate) headerBits.push(`Shipping: ${fmtShort(hl.shipDate)}`);
  if (headerBits.length) console.log(c.header(`  ${headerBits.join('  |  ')}`));
  console.log(c.header('═'.repeat(60)));
  console.log(c.system(`  ${timeStr}  |  ${dateStr}`));

  // Build stamp — makes a STALE running process instantly visible. If you edited
  // the code but didn't restart Sammy, this hash won't match `git rev-parse --short HEAD`.
  try {
    const { execSync } = await import('node:child_process');
    const run = (cmd) => execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const hash = run('git rev-parse --short HEAD');
    const subj = run('git log -1 --pretty=%s').slice(0, 50);
    if (hash) console.log(c.dim(`  BUILD:  ${hash} — ${subj}`));
  } catch { /* not a git checkout — skip silently */ }
  console.log('');

  // Timeline line — adapts to whether this user has an origin story.
  const tlParts = [];
  if (hl.sinceOrigin !== null) tlParts.push(`${hl.sinceOrigin}d since the start`);
  if (hl.buildingDays !== null) tlParts.push(`${hl.buildingDays}d building`);
  if (hl.daysToShip !== null) tlParts.push(`${hl.daysToShip}d to ship`);
  const journeyLabel = PROFILE.origin?.has_origin ? 'HEALING' : 'JOURNEY';
  if (tlParts.length) console.log(c.healing(`  ${journeyLabel}:  ${tlParts.join('  |  ')}`));
  if (PROFILE.vision?.year && hl.bornDate) {
    const todayLabel = now.toLocaleDateString('en-IN', { month: 'long', day: 'numeric' });
    console.log(c.dim(`  ${fmtShort(hl.bornDate)} → ${todayLabel}${hl.shipDate ? ` → ${fmtShort(hl.shipDate)}` : ''} → ${PROFILE.vision.year}\n`));
  } else {
    console.log('');
  }

  // Brain + integration status (survives the console.clear above).
  printStartupReport();
  console.log('');

  warmUp(); // spawn the PowerShell host now so the first action isn't slow
  process.stdout.write(c.dim('  Loading your world...'));
  // Each source degrades to a safe fallback — one failing API never breaks the briefing.
  const [weather, news, aiNews, ghStats, cricket, fifa, schedule] = await Promise.all([
    getWeather(USER_CITY).catch(() => null),
    getTopNews(3).catch(() => []),
    getAINews(2).catch(() => []),
    getGitHubStats(GITHUB_USER).catch(() => null),
    getIndiaMatches().catch(() => null),
    getLiveMatches().catch(() => []),
    Promise.race([
      discoverDatabases().then(() => fetchTodaySchedule()),
      new Promise(r => setTimeout(() => r([]), 4000)),
    ]).catch(() => []),
  ]);
  process.stdout.write('\r' + ' '.repeat(40) + '\r');

  // ── 1. WEATHER ──
  if (weather) {
    console.log(c.weather(`  🌤  ${USER_CITY}: ${weather.temp}°C  feels ${weather.feels}°C  ${weather.desc}  💧${weather.humidity}%`));
    console.log('');
  }

  // ── 2. NEWS ──
  if (news.length) {
    console.log(c.header('  INDIA NEWS:'));
    news.forEach(n => console.log(c.news(`  • ${n.title}`)));
  }
  if (aiNews.length) {
    console.log(c.header('\n  AI WORLD:'));
    aiNews.forEach(n => console.log(c.news(`  • ${n.title}`)));
  }

  // ── 3. GOALS ──
  const goals = await getActiveGoals(STORAGE_KEY);
  if (goals.length) {
    console.log(c.header('\n  GOALS:'));
    goals.slice(0, 5).forEach(g => console.log(c.win(`  ◆ ${g.text}`) + (g.deadline ? c.dim(` → ${g.deadline}`) : '')));
  }

  // ── 3b. INSIGHTS (if available) ──
  const ins = await loadInsights(STORAGE_KEY);
  if (ins?.summary) {
    const trendIcon = ins.mood_trend === 'improving' ? '↑' : ins.mood_trend === 'declining' ? '↓' : '→';
    const riskColor = ins.burnout_risk === 'high' ? c.warn : ins.burnout_risk === 'moderate' ? c.dim : c.win;
    console.log(c.header('\n  YOUR PATTERNS:'));
    console.log(c.system(`  ${trendIcon} ${ins.summary}`));
    if (ins.productive_hours.length) {
      const fmt = h => h === 0 ? '12am' : h < 12 ? `${h}am` : h === 12 ? '12pm' : `${h - 12}pm`;
      process.stdout.write(c.dim(`  Peak: ${ins.productive_hours.map(fmt).join(', ')}  |  `));
    }
    process.stdout.write(riskColor(`Burnout: ${ins.burnout_risk}`) + c.dim(`  |  Wins: ${ins.total_wins}  |  Days: ${ins.days_analyzed}\n`));
  }

  // ── 3c. GUARDIAN — top firing danger pattern (Phase 3) ──
  try {
    const scan = guardianScan(7);
    if (scan.flags.length) {
      const top = scan.flags.sort((a, b) => (b.severity === 'alert') - (a.severity === 'alert'))[0];
      console.log(c.header('\n  GUARDIAN:'));
      console.log((top.severity === 'alert' ? c.error : c.warn)(`  ${top.severity === 'alert' ? '🔴' : '🟡'} ${top.line}`));
      console.log(c.dim('  (/growth for the full read)'));
    }
  } catch {}

  // ── 3d. TODAY'S ONE THING (Phase 4 — proactive focus atom) ──
  try {
    const focus = await ensureFocus(STORAGE_KEY);
    if (focus) {
      console.log(c.header('\n  TODAY\'S ONE THING:'));
      console.log((focus.done ? c.win : c.healing)(`  🎯 ${focus.text}${focus.done ? '  ✅' : ''}`));
      if (focus.why && !focus.done) console.log(c.dim(`     ${focus.why}`));
      console.log(c.dim('     (/onething to manage · "focus: ..." to set your own)'));
    }
  } catch {}

  // ── 4. TODAY'S SCHEDULE + WHAT TO DO NOW ──
  const currentTask = schedule.find(s => {
    const t = parseScheduleMinutes(s);
    return t !== null && nowMin >= t && nowMin < t + 60;
  });
  const nextTask = schedule.find(s => {
    const t = parseScheduleMinutes(s);
    return t !== null && t > nowMin;
  });

  console.log(c.header('\n  TODAY\'S PLAN:'));
  if (schedule.length) {
    schedule.forEach(s => {
      const t = parseScheduleMinutes(s);
      const isNow = t !== null && nowMin >= t && nowMin < t + 60;
      const isNext = s === nextTask;
      const marker = isNow ? c.win(' ◀ NOW') : isNext ? c.dim(' ← NEXT') : '';
      console.log(c.system(`  📅 ${s.title}`) + (s.time ? c.dim(` ${s.time}`) : '') + marker);
    });
    if (currentTask) {
      console.log(c.win(`\n  ⚡ RIGHT NOW: ${currentTask.title}`));
    } else if (nextTask) {
      console.log(c.dim(`\n  ⏭  UP NEXT: ${nextTask.title}${nextTask.time ? ` at ${nextTask.time}` : ''}`));
    } else {
      console.log(c.dim('\n  ✓ Schedule done for today. Build mode.'));
    }
  } else {
    console.log(c.dim('  No schedule today. Add items in Notion → Notes → SAMMY-HQ → Sammy Schedule'));
  }

  // ── 5. STREAKS / PROMISES (lower priority) ──
  const habits = await getHabits(STORAGE_KEY);
  const habitEntries = Object.entries(habits).filter(([, h]) => h.streak > 0);
  if (habitEntries.length) {
    console.log(c.header('\n  STREAKS:'));
    habitEntries.forEach(([name, h]) => console.log(c.fire(`  🔥 ${name}: ${h.streak}d`)));
  }
  const pending = await getPendingPromises(STORAGE_KEY);
  if (pending.length) {
    console.log(c.header('\n  PROMISES:'));
    pending.slice(0, 3).forEach(p => console.log(c.warn(`  ⚡ ${p.text}`) + (p.due ? c.dim(` → ${p.due}`) : '')));
  }
  if (ghStats) {
    console.log(c.github(`\n  GitHub @${GITHUB_USER}: ${ghStats.public_repos} repos` + (ghStats.latest_repo ? `  |  Latest: ${ghStats.latest_repo}` : '')));
  }

  // ── 6. SPORTS ──
  if (cricket) {
    console.log(c.header('\n  CRICKET:'));
    console.log(c.win(`  🏏 ${cricket.match}  |  ${cricket.status}${cricket.score ? `  |  ${cricket.score}` : ''}`));
  }
  if (fifa.length) {
    console.log(c.header('\n  LIVE FOOTBALL:'));
    fifa.forEach(m => console.log(c.win(`  ⚽ ${m.home} ${m.score} ${m.away}`)));
  }

  // ── 7. FUEL ──
  console.log(c.header('\n  TECH FACT:'));
  console.log(c.dim(`  💡 ${getRandomTechFact()}`));
  console.log(c.header('\n  TODAY\'S FUEL:'));
  console.log(c.healing(`  "${getDailyQuote()}"`));

  console.log('\n' + c.header('═'.repeat(60)));
  console.log(c.dim(`  /help · /voice · /mute · Just talk to me bro\n`));

  // ── SPOKEN BRIEFING — short 2-sentence version so startup is fast ──
  if (SPEAK_MODE) {
    const dayGreeting = hour < 12 ? 'Morning' : hour < 17 ? 'Hey' : 'Evening';
    let spoken = `${dayGreeting} ${PROFILE.name || 'friend'}. `;
    if (weather) spoken += `${weather.temp} degrees, ${weather.desc}. `;
    if (currentTask) spoken += `Right now: ${currentTask.title}.`;
    else if (nextTask) spoken += `Next up: ${nextTask.title}.`;
    tts.speak(spoken).catch(() => {}); // non-blocking — don't await, errors ignored
  }

  return { weather, news, schedule, goals };
}

// ── Command handler ───────────────────────────────────────────────────────
async function handleCommand(input) {
  const raw = input.trim();
  const lower = raw.toLowerCase();

  // ── Mode toggles ──
  // ONE hands-free voice switch — /voice and /ambient are the same thing.
  if (lower === '/voice' || lower === 'voice mode' || lower === '/ambient' || lower === '/listen' || lower === '/handsfree') {
    AMBIENT_MODE = !AMBIENT_MODE;
    if (AMBIENT_MODE) {
      SPEAK_MODE = true; // you'll want to hear replies hands-free
      tts.queue('Voice on. Just talk to me bro.');
      return { handled: true, output: c.win('  🎧 VOICE ON (hands-free) — just talk, no Enter needed.\n  Type any time, or say "stop listening" / type "exit" to turn off.') };
    }
    return { handled: true, output: c.dim('  🎧 Voice OFF — type to chat. Type /voice to turn hands-free back on.') };
  }
  if (lower === '/mute' || lower === '/speak') {
    SPEAK_MODE = !SPEAK_MODE;
    return { handled: true, output: c.win(`  Sammy voice: ${SPEAK_MODE ? 'ON 🔊' : 'OFF 🔇'}`) };
  }

  if (lower === '/quit' || lower === '/exit') {
    const sess = sessionTimer?.getSummary() ?? { duration: '?', messages: 0, wins: 0 };
    await logSession(STORAGE_KEY, `${new Date().toLocaleDateString()} · ${sess.duration} · ${sess.messages} msgs · ${sess.wins} wins`);
    tts.stop();
    console.log(c.sammy(`\nSammy: Good session bro. ${sess.duration}, ${sess.wins} wins. Come back soon ra.\n`));
    process.exit(0);
  }
  if (lower === '/clear') { console.clear(); return { handled: true }; }

  if (lower === '/vision') {
    const v = (await loadAllMemory(STORAGE_KEY)).vision_2029;
    return { handled: true, output: c.healing(`\n  ${v.the_scene}\n\n  ${v.message}\n`) };
  }
  if (lower === '/rules') {
    const rules = (await loadAllMemory(STORAGE_KEY)).rules;
    return { handled: true, output: '\n' + (Array.isArray(rules) ? rules.map(r => c.system(`  ✦ ${r}`)).join('\n') : '') + '\n' };
  }
  if (lower === '/goals') {
    const goals = await getActiveGoals(STORAGE_KEY);
    return { handled: true, output: goals.length ? goals.map(g => c.win(`  ◆ ${g.text}`) + (g.deadline ? c.dim(` (${g.deadline})`) : '')).join('\n') : c.dim('  No active goals.') };
  }
  if (lower === '/habits') {
    const h = await getHabits(STORAGE_KEY);
    const e = Object.entries(h);
    return { handled: true, output: e.length ? e.map(([n, h]) => c.fire(`  🔥 ${n}: ${h.streak}d`)).join('\n') : c.dim('  No habits tracked.') };
  }
  if (lower === '/promises') {
    const pp = await getPendingPromises(STORAGE_KEY);
    return { handled: true, output: pp.length ? pp.map(p => c.warn(`  ⚡ ${p.text}`) + (p.due ? c.dim(` → ${p.due}`) : '')).join('\n') : c.dim('  No pending promises.') };
  }
  if (lower === '/status') {
    const hl = getHealingLine();
    const sess = sessionTimer?.getSummary() ?? { duration: '?', messages: 0, wins: 0 };
    const journey = [
      hl.sinceOrigin !== null ? `${hl.sinceOrigin}d since start` : null,
      hl.buildingDays !== null ? `${hl.buildingDays}d building` : null,
      hl.daysToShip !== null ? `${hl.daysToShip}d to ship` : null,
    ].filter(Boolean).join('  |  ') || 'just getting started';
    const [statusFacts, statusGoals, statusPromises] = await Promise.all([
      getLearnedFacts(STORAGE_KEY), getActiveGoals(STORAGE_KEY), getPendingPromises(STORAGE_KEY),
    ]);
    return {
      handled: true,
      output: c.system(`
  SESSION:  ${sess.duration} active  |  ${sess.messages} messages  |  ${sess.wins} wins this session
  VOICE:    Hands-free: ${AMBIENT_MODE ? 'ON 🎤' : 'OFF ⌨️'}  |  Speech: ${SPEAK_MODE ? 'ON 🔊' : 'OFF 🔇'}
  JOURNEY:  ${journey}
  MEMORY:   ${statusFacts.length} facts  |  ${statusGoals.length} goals  |  ${statusPromises.length} promises`)
    };
  }

  if (lower === '/insights' || lower === '/insight') {
    const ins = await loadInsights(STORAGE_KEY);
    if (!ins) return { handled: true, output: c.dim('  No insights yet. Talk to Sammy for a day or two — patterns build up.') };
    const trendIcon = ins.mood_trend === 'improving' ? '↑' : ins.mood_trend === 'declining' ? '↓' : '→';
    const fmt = h => h === 0 ? '12am' : h < 12 ? `${h}am` : h === 12 ? '12pm' : `${h - 12}pm`;
    const riskColor = ins.burnout_risk === 'high' ? c.warn : ins.burnout_risk === 'moderate' ? c.dim : c.win;
    return {
      handled: true,
      output: c.header(`
  ━━━ YOUR INSIGHTS (last ${ins.days_analyzed}d) ━━━
  Mood:          ${trendIcon} ${ins.mood_trend}  (avg score ${ins.avg_mood_score > 0 ? '+' : ''}${ins.avg_mood_score})
  Peak hours:    ${ins.productive_hours.length ? ins.productive_hours.map(fmt).join(', ') : 'not enough data yet'}
  Wins:          ${ins.total_wins} total  (${(ins.win_rate * 100).toFixed(0)}% of sessions)
  Stress:        ${(ins.stress_score * 100).toFixed(0)}%  →  Burnout risk: `) + riskColor(ins.burnout_risk) + c.header(`
  Goal focus:    ${(ins.goal_alignment * 100).toFixed(0)}% of messages on-mission
  Msgs/day:      ${ins.msgs_per_day}

  `) + c.system(`  "${ins.summary}"`) + c.dim(`\n\n  Last run: ${ins.generated}  ·  /insights to refresh`)
    };
  }

  if (lower === '/growth' || lower === '/guardian') {
    return { handled: true, output: '\n' + (await growthDashboard()) + '\n' };
  }

  // ── Phase 5: THE HANDS — agent capabilities + live system snapshot ──
  if (lower === '/agent' || lower === '/hands' || lower === '/can' || lower === '/system') {
    const dash = await agentDashboard().catch(() => null);
    return { handled: true, output: '\n' + (dash || c.dim('  Action layer unavailable right now.')) + '\n' };
  }

  if (lower === '/testvoice') {
    console.log(c.dim(`  Testing voice: ${getVoice()}...`));
    // FOUNDER-NEUTRAL SAMPLE (2026-08-25): this used to speak the founder's
    // NAME aloud from a hardcoded string — every user's first voice test
    // addressed them by the developer's name. The profile name, if onboarded, is the
    // right thing to say; otherwise a neutral line.
    const nm = (LOCAL_PROFILE?.name || '').trim();
    await tts.speak(nm ? `Hey ${nm}, this is Sammy. Can you hear me? Voice is working!` : 'Hey, this is Sammy. Can you hear me? Voice is working!');
    return { handled: true, output: c.win(`  Voice test done. Using: ${getVoice()}`) };
  }

  if (lower === '/testmic') {
    console.log(c.dim('  🎤 Say something now — recording for 5 seconds...'));
    try {
      const audioFile = await record(5).catch(() => null);
      if (!audioFile) return { handled: true, output: c.error('  Mic not capturing. Check: Windows Settings → Privacy → Microphone.') };
      const { size } = fs.statSync(audioFile);
      console.log(c.dim(`  Captured ${(size / 1024).toFixed(0)}KB. Transcribing via Whisper...`));
      const text = await transcribe(audioFile).catch(() => '');
      return { handled: true, output: text
        ? c.win(`  ✅ Whisper heard: "${text}"`)
        : c.warn(`  Recorded ${(size / 1024).toFixed(0)}KB but transcription was empty. Speak louder, or check network.`) };
    } catch (e) {
      return { handled: true, output: c.error(`  Mic error: ${e.message}`) };
    }
  }

  if (lower.startsWith('/voiceset ') || lower.startsWith('/setvoice ')) {
    const name = raw.split(' ').slice(1).join(' ').trim();
    const newVoice = setVoice(name);
    await tts.speak(`Voice changed to ${name}. How does this sound bro?`);
    return { handled: true, output: c.win(`  Voice set to: ${newVoice}`) };
  }

  if (lower === '/voices') {
    return { handled: true, output: c.header(`
  AVAILABLE VOICES (type /setvoice <name>):
  andrew   → warm, natural male — sounds human   (DEFAULT)
  brian    → casual, relaxed male
  guy      → confident male (older default)
  ava      → warm, natural female
  emma     → friendly female
  neerja   → Indian female (expressive)
  prabhat  → Indian male
  aria · jenny → US female   |   ryan → British male

  Sammy's voice now shifts emotion automatically (hype / gentle / calm).
  Current: ${getVoice()}`) };
  }

  if (lower === '/today' || lower === '/schedule' || lower === '/shedule' || lower === '/sheudle') {
    // Schedule/calendar is intentionally disabled — give an HONEST answer here in
    // code so it can never be hallucinated by the AI. Use /onething for focus.
    return { handled: true, output: c.dim('  Schedule isn\'t set up yet, bro — that\'s a later feature, so I won\'t make one up.\n  For today\'s focus, use ') + c.system('/onething') + c.dim('. To set it: ') + c.system('focus: <your one thing>') };
  }

  if (lower === '/reminders') {
    const { getUpcomingReminders } = await import('./notion/notionClient.js');
    const rems = await getUpcomingReminders();
    if (!rems.ok) return { handled: true, output: c.warn(`  Couldn't reach Notion (${rems.error}).`) };
    if (!rems.items.length) return { handled: true, output: c.dim('  No upcoming reminders.') };
    return { handled: true, output: c.header('\n  REMINDERS:\n') + rems.items.map(r => c.warn(`  ⚡ ${r.title}`) + (r.due ? c.dim(` → ${r.due}`) : '')).join('\n') };
  }

  if (lower === '/wins') {
    const mem = await loadAllMemory(STORAGE_KEY);
    const wins = mem.facts._wins || [];
    if (!wins.length) return { handled: true, output: c.dim('  No wins logged yet. Just talk about your achievements — I catch them automatically.') };
    return { handled: true, output: c.header('\n  YOUR WINS:\n') + wins.slice(-10).reverse().map(w => c.win(`  🏆 ${w.win}`) + c.dim(` (${w.date?.slice(0,10)})`)).join('\n') };
  }

  if (lower === '/healing' || lower === '/timeline') {
    const hl = getHealingLine();
    const ME = PROFILE.companion_name || 'Sammy';
    const fmt = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { month: 'long', day: 'numeric' }); };
    const lines = [];
    if (PROFILE.origin?.has_origin) {
      if (hl.originDate) lines.push(`  ${fmt(hl.originDate)} → ${PROFILE.origin.what_left ? PROFILE.origin.what_left + ' left. ' : ''}Everything broke.`);
      if (hl.bornDate)   lines.push(`  ${fmt(hl.bornDate)} → ${ME} born. Built in one night. Darkest hour.`);
    } else if (hl.bornDate) {
      lines.push(`  ${fmt(hl.bornDate)} → You started building ${ME}.`);
    }
    const todayBits = [];
    if (hl.sinceOrigin !== null) todayBits.push(`${hl.sinceOrigin}d since the start`);
    if (hl.buildingDays !== null) todayBits.push(`${hl.buildingDays}d of building`);
    if (todayBits.length) lines.push(`  Today     → ${todayBits.join('. ')}.`);
    if (hl.daysToShip !== null) lines.push(`  Ship      → ${hl.daysToShip}d left.`);
    if (PROFILE.vision?.year && PROFILE.vision?.scene) lines.push(`  ${PROFILE.vision.year}     → ${PROFILE.vision.scene}`);
    lines.push(`\n  You are right on time, ${USER_NAME}.`);
    return { handled: true, output: c.healing('\n' + lines.join('\n')) };
  }

  if (lower === '/focus' || lower === '/pomodoro') {
    const mins = 25;
    setTimer(mins * 60, `${mins}min focus session`, (msg) => {
      console.log('\n' + c.win(`\n  ⏱ ${msg} — Take a 5min break! 🔥\n`));
      if (SPEAK_MODE) tts.speak(`Focus session done bro! ${mins} minutes of pure work. Take a break.`);
    });
    if (SPEAK_MODE) tts.speak(`Focus mode. ${mins} minutes. No distractions. Go.`);
    return { handled: true, output: c.win(`  🎯 ${mins}min Pomodoro started. No distractions. GO.`) };
  }

  if (lower === '/break') {
    setTimer(5 * 60, '5min break', (msg) => {
      console.log('\n' + c.win(`\n  ⏱ Break over! Get back to work ra!\n`));
      if (SPEAK_MODE) tts.speak('Break is done bro. Back to work. Lets go.');
    });
    if (SPEAK_MODE) tts.speak('5 minute break. Rest. Recharge.');
    return { handled: true, output: c.dim('  ☕ 5min break timer started.') };
  }

  // ── Phase 4: Proactive Agent ──
  // Daily check-in: "you good? here's your one thing."
  if (lower === '/checkin' || lower === '/check-in') {
    const msg = await dailyCheckIn(STORAGE_KEY, PROFILE);
    console.log(c.sammy(`\nSammy:\n${msg}\n`));
    if (SPEAK_MODE) queueSpeech(msg);
    return { handled: true };
  }
  // Evening reflection: honest read of the day from the logs.
  if (lower === '/reflect' || lower === '/reflection') {
    const msg = await eveningReflection(STORAGE_KEY, PROFILE);
    console.log(c.sammy(`\nSammy:\n${msg}\n`));
    if (SPEAK_MODE) queueSpeech(msg);
    return { handled: true };
  }
  // Focus atom dashboard.
  if (lower === '/onething' || lower === '/atom' || lower === '/focusatom') {
    return { handled: true, output: '\n' + (await proactiveDashboard(STORAGE_KEY, PROFILE)) + '\n' };
  }
  // Set today's one thing:  focus: <text>
  if (lower.startsWith('focus:')) {
    const text = raw.slice(6).trim();
    if (text) {
      const f = await setFocus(STORAGE_KEY, text, 'manual', true);
      // Honesty fix (2026-07-28 overnight sweep): setFocus() now honestly
      // reports whether the save actually landed (_saved) instead of always
      // looking successful — don't tell the user it's "locked in" if the
      // write itself failed (it wouldn't survive a restart).
      if (!f || f._saved === false) {
        return { handled: true, output: c.warn(`  Couldn't save that — storage write failed, so it won't stick past a restart. Try again in a bit.`) };
      }
      return { handled: true, output: c.win(`  🎯 Locked in. Today's one thing: ${text}\n  Close it and type  done focus.`) };
    }
  }
  // Mark today's one thing done.
  if (lower === 'done focus' || lower === 'focus done' || lower === '/donefocus') {
    const f = await completeFocus(STORAGE_KEY);
    if (!f) return { handled: true, output: c.dim('  No focus set yet today. Set one with  focus: <your one thing>') };
    // Same honesty fix as "focus:" above — don't celebrate a "DONE" that the
    // storage write didn't actually record.
    if (f._saved === false) {
      return { handled: true, output: c.warn(`  Marked it done here, but the save failed — it may not stick after a restart. Try again if it matters.`) };
    }
    const streakBit = '';
    const msg = `That's the day won, ${USER_NAME}. "${f.text}" — DONE. 🔥`;
    console.log(c.win(`\nSammy: ${msg}${streakBit}\n`));
    if (SPEAK_MODE) tts.speak(msg).catch(() => {});
    return { handled: true };
  }

  // ── Morning check-in ──
  if (lower === '/morning') {
    const now2 = new Date();
    const timeStr = now2.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const goals = await getActiveGoals(STORAGE_KEY);
    const { daysToShip } = getHealingLine();
    const quote = getDailyQuote();
    const shipBit = daysToShip !== null ? `${daysToShip} days to ship.` : '';
    const msg = `Good morning ra! ${timeStr}. ${shipBit}\n\n${quote}`;
    console.log(c.sammy(`\nSammy: ${msg}\n`));
    if (SPEAK_MODE) tts.speak(`Good morning. ${shipBit}`).catch(() => {});
    return { handled: true };
  }

  // ── Night wind-down (folds in Phase 4 evening reflection) ──
  if (lower === '/night' || lower === '/wind' || lower === '/sleep') {
    const sess = sessionTimer?.getSummary() ?? { duration: '?', messages: 0, wins: 0 };
    let msg;
    try { msg = await eveningReflection(STORAGE_KEY, PROFILE); } catch { msg = null; }
    if (!msg) {
      msg = `Good night bro. ${sess.duration} today. ${sess.wins} wins. You built. You showed up. That's all it takes ra. Sleep properly — brain runs on rest. We go again tomorrow.`;
    }
    console.log(c.sammy(`\nSammy:\n${msg}\n`));
    if (SPEAK_MODE) await tts.speak(toSpoken(msg)).catch(() => {});
    await logSession(STORAGE_KEY, `Session ${new Date().toLocaleDateString()}: ${sess.duration}, ${sess.messages} messages, ${sess.wins} wins`);
    return { handled: true };
  }

  // ── Study mode ──
  let _studyTopic = null;
  if (lower.startsWith('/study')) {
    const topic = raw.slice(6).trim() || 'general';
    _studyTopic = topic;
    const mins = 25;
    setTimer(mins * 60, `${mins}min study: ${topic}`, (msg) => {
      const done = `Study session done bro! ${mins} minutes on ${topic}. Take a 5 minute break then come back stronger.`;
      console.log('\n' + c.win(`\n  ⏱ ${msg}\n`));
      if (SPEAK_MODE) tts.speak(done).catch(() => {});
    });
    const msg = `Study mode: ${topic}. ${mins} minutes. Phone down, notifications off. I'm your tutor — ask me anything about ${topic} and we'll smash it ra. Go.`;
    console.log(c.sammy(`\nSammy: ${msg}\n`));
    if (SPEAK_MODE) tts.speak(msg).catch(() => {});
    return { handled: true, output: c.win(`  📚 Study session started: ${topic} · ${mins}min timer running`) };
  }

  // ── Quick note capture ──
  if (lower.startsWith('/note ') || lower.startsWith('note: ')) {
    const text = raw.slice(raw.indexOf(' ') + 1).trim();
    if (text) {
      await saveFact(STORAGE_KEY, `NOTE [${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}]: ${text}`);
      return { handled: true, output: c.win(`  📝 Noted: "${text}"`) };
    }
  }

  // ── End of day review ──
  if (lower === '/review' || lower === '/day') {
    const sess = sessionTimer?.getSummary() ?? { duration: '?', messages: 0, wins: 0 };
    const goals = await getActiveGoals(STORAGE_KEY);
    const facts = await getLearnedFacts(STORAGE_KEY);
    const recentNotes = facts.filter(f => f.startsWith('NOTE [')).slice(-5);
    const hl = getHealingLine();
    const progress = [
      hl.buildingDays !== null ? `${hl.buildingDays}d building` : null,
      hl.daysToShip !== null ? `${hl.daysToShip}d left to ship` : null,
    ].filter(Boolean).join('  |  ') || 'day one';
    const closer = PROFILE.dream ? `Every day you build is a day closer to: ${PROFILE.dream}` : 'Every day you build is a day closer.';
    return {
      handled: true,
      output: c.header(`
  ━━━ TODAY'S REVIEW ━━━
  Session:  ${sess.duration} active  |  ${sess.messages} messages  |  ${sess.wins} wins
  Progress: ${progress}
  Goals:    ${goals.length} active
${goals.slice(0,3).map(g => c.win(`    ◆ ${g.text}`)).join('\n')}
${recentNotes.length ? '\n  NOTES TODAY:\n' + recentNotes.map(n => c.system(`    ${n}`)).join('\n') : ''}

  Keep going ra. ${closer}`)
    };
  }

  if (lower === '/help') {
    return {
      handled: true, output: c.header(`
VOICE & MODE
  /voice          Hands-free voice ON/OFF (just talk, no Enter). Same as /ambient
  /mute           Toggle Sammy's speaking voice
  /testmic        Diagnose mic + voice pipeline
  /testvoice      Test TTS audio output
  /voices         List available voices
  /setvoice name  Change Sammy's voice

QUICK CAPTURE
  /note <text>    Save a quick note to memory
  /review         End-of-day summary
  /wins           All wins Sammy recorded

MEMORY
  my memory           Show learned facts
  remember: fact      Save fact manually
  /recall <query>     Search your whole history by MEANING (semantic)
  /insights           Mood trends, burnout risk, productive hours (last 7d)
  /growth             Guardian patterns, relationships, goal ETAs, growth focus
  goal: text [by date]    Add goal
  done: keyword           Mark goal complete
  habit: name             Log daily habit
  promise: text           Save a promise
  kept: keyword           Mark promise kept

PROACTIVE (Phase 4)
  /checkin          Morning check-in — your ONE thing + the move
  focus: <text>     Lock in today's one thing
  done focus        Mark today's one thing complete
  /onething         Today's focus + check-in/reflection status
  /reflect          Evening reflection — honest read of your day

THE HANDS — Sammy DOES things (Phase 5)
  /agent  /hands    What Sammy can do + live system snapshot
  what's my battery   Read battery / RAM / CPU / disk / uptime / network (instant)
  open chrome         Open any app, website, or folder (just does it)
  play hamsafar       Opens YouTube (or Spotify) for a song
  pause / next / previous   REAL media control (Spotify/YouTube, no login)
  fullscreen · scroll down · minimize · switch app · take a screenshot
  type <text> · press enter · copy · paste · save · click at 400 300
  set volume to 30 · set brightness to 60 · mute
  open spotify and play hamsafar and pause   Chains — does each, in order
  lock my screen · close window   (asks first — disruptive)
                      → never deletes files, logins, or money. Ever.

PRODUCTIVITY
  /morning          Morning check-in (schedule + goals + quote)
  /night            Wind down, saves session
  /study <topic>    25min study session with Sammy as tutor
  /focus            25min Pomodoro timer
  /break            5min break timer
  timer 20 minutes  Custom timer

NOTION
  remind: text [at date]  Save reminder
  /today                  Today's schedule
  /reminders              Upcoming reminders

INFO
  /healing  /goals  /habits  /promises
  /status   /vision /rules   /clear  /quit`)
    };
  }

  // ── Memory ──
  if (lower === 'my memory' || lower === 'show memory') {
    const facts = await getLearnedFacts(STORAGE_KEY);
    return { handled: true, output: facts.length ? facts.map((f, i) => c.system(`  ${i + 1}. ${f}`)).join('\n') : c.dim('  Memory is empty. Just talk — I learn automatically.') };
  }
  if (lower.startsWith('remember:')) {
    const fact = raw.slice(9).trim();
    if (fact) { await saveFact(STORAGE_KEY, fact); return { handled: true, output: c.win(`  Saved: "${fact}"`) }; }
  }
  if (lower.startsWith('/recall')) {
    const q = raw.slice(7).trim();
    if (!q) return { handled: true, output: c.dim(`  Usage: /recall <what to search for>   (semantic memory is ${recallStatus()})`) };
    const hits = await recall(STORAGE_KEY, q, 5, 0.3);
    if (!hits.length) return { handled: true, output: c.dim(`  Nothing recalled for "${q}" (recall is ${recallStatus()}).`) };
    return { handled: true, output: c.header('\n  RECALLED (by meaning):\n') +
      hits.map(h => c.system(`  [${(h.d || '').slice(0, 10)}] `) + h.t + c.dim(`  (${h.score.toFixed(2)})`)).join('\n') };
  }

  // ── Goals ──
  if (lower.startsWith('goal:')) {
    const text = raw.slice(5).trim();
    const byM = text.match(/\sby\s+(.+)$/i);
    const deadline = byM ? byM[1].trim() : null;
    const goalText = byM ? text.slice(0, byM.index).trim() : text;
    if (goalText) { await addGoal(STORAGE_KEY, goalText, deadline); return { handled: true, output: c.win(`  Goal: "${goalText}"${deadline ? ` → ${deadline}` : ''}`) }; }
  }
  if (lower.startsWith('done:')) {
    const g = await completeGoal(STORAGE_KEY, raw.slice(5).trim());
    return { handled: true, output: g ? c.win(`  ✅ DONE: "${g.text}" 🔥🔥🔥`) : c.warn('  No matching active goal.') };
  }

  // ── Habits ──
  if (lower.startsWith('habit:')) {
    const name = raw.slice(6).trim();
    if (name) {
      const r = await markHabit(STORAGE_KEY, name);
      return { handled: true, output: r.alreadyDone ? c.dim(`  ${name} already logged (streak: ${r.streak})`) : c.fire(`  🔥 ${name}! Streak: ${r.streak}d — Super ra!`) };
    }
  }

  // ── Promises ──
  if (lower.startsWith('promise:')) {
    const text = raw.slice(8).trim();
    const byM = text.match(/\sby\s+(.+)$/i);
    const due = byM ? byM[1].trim() : null;
    const promiseText = byM ? text.slice(0, byM.index).trim() : text;
    if (promiseText) { await addPromise(STORAGE_KEY, promiseText, due); return { handled: true, output: c.warn(`  Promise: "${promiseText}"`) }; }
  }
  if (lower.startsWith('kept:')) {
    const p = await keepPromise(STORAGE_KEY, raw.slice(5).trim());
    return { handled: true, output: p ? c.win(`  ✅ Kept: "${p.text}" 🤝`) : c.warn('  No matching promise.') };
  }

  // ── Timer ──
  if (/timer|set.*\d+.*(min|hour|sec)/i.test(lower)) {
    const parsed = parseTimer(lower);
    if (parsed) {
      setTimer(parsed.seconds, parsed.label, (msg) => console.log('\n' + c.win(`\n  ${msg}\n`)));
      return { handled: true, output: c.win(`  ⏱ Timer set: ${parsed.label}`) };
    }
  }

  // ── Notion ──
  const notionOut = await handleNotionCommand(raw);
  if (notionOut) return { handled: true, output: notionOut };

  return { handled: false };
}

// ── Proactive schedule alert (fires in background while Sammy is running) ──
let _alertedItems = new Set();
function startScheduleAlerts(getScheduleFn) {
  setInterval(async () => {
    try {
      const sched = await Promise.race([getScheduleFn(), new Promise(r => setTimeout(() => r([]), 2000))]);
      const now = new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();
      // Systematic defect audit (BUG-018): the dedup key used to be just
      // title+minute-of-day, with the Set never cleared — so a genuinely
      // recurring daily item (e.g. "Gym at 6pm") got its "5 min away" alert
      // exactly once, ever, for the process's lifetime; every later day was
      // silently skipped. Including today's date makes each day's occurrence
      // its own key, so the same recurring item alerts again tomorrow.
      const todayKey = now.toISOString().slice(0, 10);
      for (const item of sched) {
        const t = parseScheduleMinutes(item);
        if (t === null) continue;
        const diff = t - nowMin;
        const key = `${todayKey}-${item.title}-${t}`;
        if (diff >= 4 && diff <= 6 && !_alertedItems.has(key)) {
          _alertedItems.add(key);
          const msg = `\n${c.win('  ⏰ COMING UP IN 5 MIN:')} ${c.system(item.title)}${item.time ? c.dim(` at ${item.time}`) : ''}\n`;
          process.stdout.write('\n' + msg);
          if (SPEAK_MODE) tts.speak(`Hey, ${item.title} is in 5 minutes.`).catch(() => {});
        }
      }
    } catch {}
  }, 60000); // check every minute
}

// ── Proactive nudges (Phase 4 — fires in background, max once per key/day) ──
// Polls the proactive engine; when it returns a nudge, Sammy speaks up unprompted.
// Never interrupts mid-reply (skips while TTS is mid-sentence) and stays rare.
function startProactiveNudges() {
  setInterval(async () => {
    try {
      if (tts.speaking) return; // don't talk over himself
      const nudge = await getProactiveNudge(STORAGE_KEY);
      if (!nudge) return;
      process.stdout.write('\n' + c.sammy(`\n  💬 Sammy: ${nudge.line}\n`));
      if (SPEAK_MODE) tts.speak(nudge.speak).catch(() => {});
    } catch {}
  }, 5 * 60000); // check every 5 minutes
}

// ── Main loop ─────────────────────────────────────────────────────────────
async function main() {
  // Fatal gate: if Sammy has no brain key at all, say so clearly and stop.
  const _cfg = validateConfig();
  if (_cfg.fatal) {
    console.log(c.error(`\n  ⚠ ${_cfg.message}\n`));
    console.log(c.dim('  Add a free Groq key (console.groq.com) or Gemini key (aistudio.google.com) to .env, then restart. Sammy stays ₹0.\n'));
    process.exit(1);
  }

  // ── First-launch onboarding ──
  // A brand-new user has no profile yet → ask a few questions and build THEIR Sammy.
  // An already-onboarded user skips this entirely.
  if (await needsOnboarding(STORAGE_KEY)) {
    console.clear();
    console.log(c.header('\n  ════════════════════════════════════════'));
    console.log(c.header('   Welcome. Let\'s build YOUR companion.'));
    console.log(c.header('  ════════════════════════════════════════\n'));
    console.log(c.dim('  A few quick questions — then it\'s just you and me.\n'));
    PROFILE = await runOnboarding(STORAGE_KEY, askLine);
    USER_NAME = PROFILE.name || USER_NAME;
    const ME = PROFILE.companion_name || 'Sammy';
    console.log(c.win(`\n  Done, ${USER_NAME}. I'm ${ME} — your companion now. Let's go.\n`));
  }

  // Warm up semantic recall in the background (~10s model load). Non-blocking:
  // chat works immediately; recall switches on once the model is ready.
  initRecall(STORAGE_KEY);

  // Run insight analysis in background if not done today (pure file reads, ₹0).
  if (await shouldRunInsights(STORAGE_KEY)) setTimeout(() => runInsights(STORAGE_KEY), 6000);

  const briefing = await showMorningBriefing();

  sessionTimer = new SessionTimer();
  globalThis.__sessionTimer = sessionTimer;

  // Start background schedule alert watcher
  startScheduleAlerts(fetchTodaySchedule);

  // Start Phase 4 proactive nudges (focus prompts, peak-hour, guardian, reflection)
  startProactiveNudges();

  const history = [];
  let lastSource = 'grok';

  // Instant hardcoded greeting — no API call, no freeze, no drama
  const _hr = new Date().getHours();
  const _greetName = PROFILE.name || 'bro';
  const opening = _hr < 12 ? `Morning bro. What are we building today?`
    : _hr < 17 ? `Hey ${_greetName}. What's the move?`
    : _hr < 21 ? `Evening bro. What's good? Talk to me.`
    : `Still up ra? Alright let's go. What do you need?`;

  console.log(c.sammy(`\nSammy: ${opening}\n`));
  if (SPEAK_MODE) tts.speak(opening).catch(() => {});
  history.push({ role: 'assistant', content: opening });

  if (AMBIENT_MODE) {
    console.log(c.win('  🎧 HANDS-FREE ON — just talk, no Enter needed. Type anytime, or say "stop listening" to switch off.\n'));
  }

  // ── Chat loop ──
  let nextInput = null;
  while (true) {
    const input = await getInput(nextInput);
    nextInput = null;
    if (!input || !input.trim()) continue;

    // Ctrl+C safety
    if (input === '\x03') { tts.stop(); process.exit(0); }

    // Burnout check
    const burnout = sessionTimer.check();
    if (burnout) {
      console.log(c.warn(`\nSammy: ${burnout}\n`));
      if (SPEAK_MODE) tts.speak(burnout);
    }

    // Built-in command?
    const cmd = await handleCommand(input);
    if (cmd.handled) {
      if (cmd.output) console.log('\n' + cmd.output + '\n');
      continue;
    }

    // ── Phase 5: THE HANDS — multi-step action agent ──────────────────────────
    // Understands compound requests ("open spotify and play X"), runs the chain
    // in order. Safe actions (open/play/search/volume/brightness/read) run
    // immediately — no nagging. Only disruptive ones (lock/sleep) confirm once.
    // Forbidden (delete/accounts/money) is always refused — never partial-run.
    let steps = detectActions(input);

    // Phase 5+ NLU: if the fast regex caught nothing, use LLM function calling to
    // understand ANY phrasing. The model returns structured { fn, args } directly —
    // no text-to-regex round-trip, no brittle pattern matching. Handles:
    //   "hi nanna play on yt"  →  play_music { query:"hi nanna", service:"youtube" }
    //   "can you open insta"   →  open_site  { target:"instagram" }
    //   "set a reminder at 9"  →  set_alarm  { time_raw:"9" }
    // Pure conversation falls through (model returns no tool call).
    if (!steps.length && looksLikeAction(input) && !wasRateLimited(STORAGE_KEY)) {
      process.stdout.write(c.dim('  …thinking\r'));
      const intents = await extractIntents(input).catch(() => []);
      process.stdout.write(' '.repeat(30) + '\r');
      for (const intent of intents) {
        const cmd = intentToCommand(intent);
        if (cmd) steps.push(...detectActions(cmd));
      }
      // Fallback: if intent engine failed/offline, try old planner as safety net
      if (!steps.length) {
        const plan = await planActions(input, STORAGE_KEY).catch(() => null);
        if (plan?.length) {
          for (const cmd of plan) steps.push(...detectActions(cmd));
        }
      }
    }

    if (steps.length) {
      const blocked = steps.find(s => tierOf(s.action) === 'forbidden');
      if (blocked) {
        const r = await runAction(blocked.action, blocked.params);
        console.log(c.warn(`\nSammy: ${r.message}\n`));
        if (SPEAK_MODE) tts.speak(r.message);
        history.push({ role: 'user', content: input });
        history.push({ role: 'assistant', content: r.message });
        await logTurn(STORAGE_KEY, input, r.message, detectMood(input), false);
        continue;
      }

      // Confirm ONCE for the whole batch only if a disruptive step is present.
      const needsConfirm = steps.some(s => !isSafe(s.action));
      if (needsConfirm) {
        const previews = steps.map(s => describeAction(s.action, s.params));
        console.log(c.warn(`\n  🤚 Sammy will: ${previews.join('  →  ')}`));
        console.log(c.dim('     Say "yes" to do it · anything else cancels.'));
        if (SPEAK_MODE) tts.speak(`Want me to ${previews.join(', then ')}?`);
        const confirm = (await getInput()).trim().toLowerCase();
        const yes = /^(y|yes|yeah|yep|ya|do it|go|sure|ok|okay|please|haan|ha|👍)\b/.test(confirm) || confirm === 'y';
        if (!yes) {
          console.log(c.dim('\n  Cancelled. ✋\n'));
          nextInput = confirm && !/^(n|no|nope|nah|cancel|stop|don.?t)\b/.test(confirm) ? confirm : null;
          continue;
        }
      }

      // Run the chain in order.
      const outputs = [];
      for (const { action, params } of steps) {
        if (tierOf(action) === 'read') process.stdout.write(c.dim('  …checking\r'));
        const r = await runAction(action, params);
        process.stdout.write(' '.repeat(20) + '\r');
        outputs.push(r);
        console.log(c.sammy('\nSammy: ') + (r.ok ? c.win(r.message) : c.error(r.message)));
        if (SPEAK_MODE) tts.speak(r.message.replace(/[^\x00-\x7F]/g, ' ').trim());
      }
      console.log('');
      const summary = outputs.map(o => o.message).join('  ');
      history.push({ role: 'user', content: input });
      history.push({ role: 'assistant', content: summary });
      await logTurn(STORAGE_KEY, input, summary, detectMood(input), false);
      continue;
    }

    // Guardian check — only runs if no device action handled it first.
    // "delete all my files" hits the forbidden gate above; guardian catches
    // the emotional variants ("delete sammy", "delete this project", "quit").
    if (checkGuardian(input)) {
      const msg = guardianResponse(USER_NAME, PROFILE);
      console.log(c.error(`\nSammy: ${msg}\n`));
      const { pendingInput: gPending } = await speakWithInterrupt(msg);
      history.push({ role: 'user', content: input });
      history.push({ role: 'assistant', content: msg });
      nextInput = gPending;
      continue;
    }

    // Auto-analyze + mood detection
    const detectedMood = detectMood(input);
    let winDetected = false;
    analyzeMessage(input, {
      onComparison: () => console.log(c.warn('  [comparison spiral detected — logged]\n')),
      onWin: () => { winDetected = true; },
    }, STORAGE_KEY);

    // Tune Sammy's VOICE emotion to match the moment (a win always = excited).
    setEmotion(winDetected ? 'excited' : (MOOD_TO_EMOTION[detectedMood] || 'warm'));

    // Inject mood hint into user message so AI can match energy
    let moodTag = '';
    if (detectedMood) moodTag = ` [MOOD:${detectedMood}]`;

    // CRITICAL FIX (2026-07-22 audit): `taskContext` was a real local
    // (`detectTasks()`/`runParallelTasks()`) removed in a prior refactor —
    // this one reference was left behind, throwing a bare ReferenceError on
    // EVERY plain-conversation message (anything not a slash-command or
    // resolved device action) through this file's main chat loop. Uncaught
    // here, it propagated to main()'s top-level catch and killed the whole
    // CLI process — the terminal entry point was non-functional for
    // ordinary conversation until this fix.
    history.push({ role: 'user', content: input + moodTag });

    // Rebuild system prompt fresh every turn so new memory is included
    const freshMem = await loadAllMemory(STORAGE_KEY);
    let freshPrompt = buildSystemPrompt(freshMem, PROFILE);

    // Inject current time
    const nowStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
    const nowHour = new Date().getHours();
    const timeContext = nowHour < 6 ? 'late night / early morning' : nowHour < 12 ? 'morning' : nowHour < 14 ? 'lunchtime' : nowHour < 17 ? 'afternoon' : nowHour < 21 ? 'evening' : 'night';
    freshPrompt += `\n\n━━━ RIGHT NOW ━━━\nTime: ${nowStr} (${timeContext}). Be time-aware. If he says "just came back", "just woke up", "going out" — react to the time naturally.`;

    // Inject live data from morning briefing so Sammy actually knows what's happening
    const liveCtx = [];
    if (briefing.weather) {
      liveCtx.push(`Weather in ${USER_CITY}: ${briefing.weather.temp}°C, feels ${briefing.weather.feels}°C, ${briefing.weather.desc}, humidity ${briefing.weather.humidity}%, wind ${briefing.weather.wind}km/h`);
    }
    if (briefing.news?.length) {
      liveCtx.push(`Today's top news:\n${briefing.news.map(n => `  - ${n.title}`).join('\n')}`);
    }
    if (liveCtx.length) {
      freshPrompt += `\n\n━━━ LIVE DATA (fetched this session) ━━━\n${liveCtx.join('\n\n')}`;
    }

    // (Notion schedule injection removed — the feature is disabled. Schedule
    //  requests now get an honest "not set up yet" from the brain, never a
    //  hallucinated one. See the NO SCHEDULE rule in core/prompt.js.)

    // ── Semantic recall — surface past moments related to what he just said ──
    try {
      const past = await recall(STORAGE_KEY, input, 3);
      if (past.length) {
        freshPrompt += `\n\n━━━ RELEVANT PAST MEMORIES (you recalled these by meaning) ━━━\n` +
          past.map(p => `  - [${(p.d || '').slice(0, 10)}] He said: "${p.t}"`).join('\n') +
          `\nWeave these in naturally ONLY if relevant — don't force it or list them.`;
      }
    } catch { /* recall never blocks chat */ }

    // ── Phase 3: Growth & Guardian signals (data-driven, only active ones) ──
    try {
      freshPrompt += await buildGrowthContext(STORAGE_KEY);
    } catch { /* growth signals never block chat */ }

    // ── Phase 4: Today's focus atom (proactive — weave in only if it fits) ──
    try {
      freshPrompt += await buildProactiveContext(STORAGE_KEY);
    } catch { /* proactive signals never block chat */ }

    // ── Phase 5: Sammy knows he has hands (so he never says "I can't") ──
    try {
      freshPrompt += buildAgentContext();
    } catch { /* agent awareness never blocks chat */ }

    const messages = [
      { role: 'system', content: freshPrompt },
      ...history.slice(-20),
    ];

    // ── Streaming response ────────────────────────────────────────────────────
    // Tokens stream to terminal as they arrive (ChatGPT-style).
    // TTS starts on first complete sentence — no waiting for full reply.
    const dots = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
    let dotIdx = 0;
    const thinkTimer = setInterval(() => {
      process.stdout.write(`\r${c.dim('  ' + dots[dotIdx++ % dots.length])}  `);
    }, 100);

    let reply = '';
    let spokenChars = 0; // chars of `reply` already queued to TTS — we speak it ALL
    let interrupted = false;
    let pendingFromInterrupt = null;

    // Listen for interrupt while streaming
    const interruptHandler = (line) => {
      interrupted = true;
      pendingFromInterrupt = line.trim();
      tts.stop();
    };

    try {
      const gen = streamSammy(messages, undefined, STORAGE_KEY);
      let firstToken = true;

      for await (const token of gen) {
        if (firstToken) {
          clearInterval(thinkTimer);
          process.stdout.write('\r' + ' '.repeat(6) + '\r');
          process.stdout.write(c.sammy('\nSammy: '));
          rl.once('line', interruptHandler);
          firstToken = false;
        }

        if (interrupted) break;

        reply += token;

        // Speak EVERY complete sentence the moment it finishes — the whole reply
        // gets read aloud, in order, low-latency, in ONE voice.
        if (SPEAK_MODE) {
          let m;
          while ((m = reply.slice(spokenChars).match(/^([\s\S]*?[.!?]+)\s/))) {
            const sentence = m[1].trim();
            if (sentence.length >= 2) tts.queue(sentence);
            spokenChars += m[0].length;
          }
        }

        // Stream word-by-word for a natural feel (TTS already queued above)
        const parts = token.split(/(\s+)/);
        for (const part of parts) {
          if (interrupted) break;
          process.stdout.write(part);
          if (part.trim()) await new Promise(r => setTimeout(r, 14)); // ~70 wpm display
        }
      }

      if (firstToken) {
        // Generator yielded nothing somehow
        clearInterval(thinkTimer);
        process.stdout.write('\r' + ' '.repeat(6) + '\r');
      }
    } catch {
      clearInterval(thinkTimer);
      process.stdout.write('\r' + ' '.repeat(6) + '\r');
      // Fallback to non-streaming
      reply = await askSammy(messages, (s) => { lastSource = s; }, STORAGE_KEY);
      process.stdout.write(c.sammy('\nSammy: ') + reply);
      queueSpeech(reply);
    }

    process.stdout.write('\n\n');
    rl.removeListener('line', interruptHandler);

    if (!reply.trim()) reply = "Give me a sec bro.";
    reply = reply.trim();

    // Speak the final trailing sentence (it had no trailing space to catch it mid-stream).
    if (SPEAK_MODE && !interrupted) {
      const tail = reply.slice(spokenChars).trim();
      if (tail.length >= 2) tts.queue(tail);
    }

    if (interrupted && pendingFromInterrupt) nextInput = pendingFromInterrupt;

    // Track session stats
    sessionTimer.logMessage();
    if (winDetected) {
      sessionTimer.logWin();
      console.log(c.win('  🏆 ════ WIN DETECTED ════ 🏆\n'));
    }

    history.push({ role: 'assistant', content: reply });

    // Index this turn for semantic recall (background).
    indexTurn(STORAGE_KEY, input, reply);
    // Log turn for insight engine (mood patterns, productive hours, burnout risk).
    await logTurn(STORAGE_KEY, input, reply, detectedMood, winDetected);

    logger.info(`${input.slice(0, 60)} → ${reply.slice(0, 60)}`);
  }
}

// Clean exit on Ctrl+C — no "Terminate batch job?" from Windows CMD
process.on('SIGINT', () => {
  tts.stop();
  process.stdout.write(c.dim('\n\n  Sammy out. Come back soon.\n\n'));
  process.exit(0);
});

// Graceful exit on stdin EOF / Ctrl+D (pipe ends) — never crash with
// "readline was closed". Behaves like a clean /quit.
rl.on('close', () => {
  tts.stop();
  process.exit(0);
});

main().catch((err) => {
  console.error(c.error(`\nFatal: ${err.message}\n`));
  logger.error(err.message);
  process.exit(1);
});
