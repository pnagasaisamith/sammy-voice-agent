// ─────────────────────────────────────────────────────────────────────────────
// voice/asrCorrections.js — Founder vision audit round 2 (2026-07-16):
// "better voice understanding" — speech-specific mistakes ("See Sharp" →
// C#, "VS Coat" → VS Code) that an edit-distance fuzzy matcher can never
// catch, because the mishear is a genuinely different, valid word/phrase,
// not a typo of the target. Two layers, both generic (no personal names,
// works identically for every user):
//   1. Whisper prompt-biasing (server.js's STT_PROMPT) — fixes recognition
//      AT THE SOURCE, the right place to fix it when possible.
//   2. This module — a small, curated, conservative post-hoc backstop for
//      the clearest remaining cases, applied to the raw transcript before
//      it ever reaches the chat pipeline.
// ─────────────────────────────────────────────────────────────────────────────

export const ASR_CORRECTIONS = [
  [/\bsee\s*sharp\b/gi, 'C#'],
  [/\bsee\s*plus\s*plus\b/gi, 'C++'],
  [/\bvs\s*coat\b/gi, 'VS Code'],
  [/\bvisual\s*studio\s*coat\b/gi, 'Visual Studio Code'],
  [/\bget\s*hub\b/gi, 'GitHub'],
  [/\bget\s*lab\b/gi, 'GitLab'],
  [/\bnode\s*jay\s*ess\b/gi, 'Node.js'],
  [/\bjava\s*script\b/gi, 'JavaScript'],
  [/\btype\s*script\b/gi, 'TypeScript'],
  [/\bnotion\s*app\b/gi, 'Notion'],
  [/\bdiscord\s*app\b/gi, 'Discord'],
  [/\bspot\s*if\s*y\b/gi, 'Spotify'],
  [/\bpower\s*shell\b/gi, 'PowerShell'],
];

export function correctAsrMishears(text) {
  let out = String(text || '');
  for (const [pattern, replacement] of ASR_CORRECTIONS) out = out.replace(pattern, replacement);
  return out;
}
