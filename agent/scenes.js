// ─────────────────────────────────────────────────────────────────────────────
// agent/scenes.js  —  SCENE MODE storage (V1 feature)
//
// A "scene" = one named setup the user can trigger with a single command:
//   "study mode"  → opens VS Code + Notion, sets volume 30%, plays lofi.
//   "gaming mode" → opens Steam + Discord, volume 70%.
// Pure JSON on disk (memory/scenes.json), ₹0, no packages. Seeded with sensible
// defaults so the feature WORKS the first time, and fully user-editable by voice
// or text ("create scene X with ...", "delete scene X").
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteJsonSync } from '../core/atomicFile.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, '..', 'memory', 'scenes.json');

// First-run defaults — real, useful, and a live demo of the feature.
const DEFAULT_SCENES = {
  study:  { emoji: '📚', apps: ['vscode', 'notion'],             volume: 30, music: 'lofi study beats',    musicService: 'youtube' },
  build:  { emoji: '🛠️', apps: ['vscode', 'chrome', 'spotify'],  volume: 40, music: 'deep focus playlist', musicService: 'spotify' },
  chill:  { emoji: '🛋️', apps: ['spotify'],                      volume: 55, music: 'focus mix',             musicService: 'spotify' },
  gaming: { emoji: '🎮', apps: ['steam', 'discord'],             volume: 70 },
};

let _cache = null;

export function loadScenes() {
  if (_cache) return _cache;
  try {
    if (fs.existsSync(FILE)) { _cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); return _cache; }
  } catch { /* corrupt file → reseed below */ }
  _cache = { ...DEFAULT_SCENES };
  persist(_cache);
  return _cache;
}

// Atomic write (tmp + rename) so a crash mid-write never corrupts the store.
function persist(scenes) {
  _cache = scenes;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    atomicWriteJsonSync(FILE, scenes);
    return true;
  } catch { return false; }
}

export function sceneNames() { return Object.keys(loadScenes()); }
export function getScene(name) { return loadScenes()[String(name || '').toLowerCase()] || null; }
export function listScenes() { return loadScenes(); }

// Create or update a scene (merges with any existing fields).
export function upsertScene(name, data) {
  const scenes = { ...loadScenes() };
  const key = String(name).toLowerCase();
  scenes[key] = { ...(scenes[key] || {}), ...data };
  persist(scenes);
  return scenes[key];
}

export function deleteScene(name) {
  const scenes = { ...loadScenes() };
  const key = String(name || '').toLowerCase();
  if (!(key in scenes)) return false;
  delete scenes[key];
  persist(scenes);
  return true;
}
