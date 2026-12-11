// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/observer.js — the INDEPENDENT ORACLE (docs/testing/
// FULL-SYSTEM-AUDIT.md §4/§5, founder's 250k-test directive §7).
//
// Deliberately NEVER imports anything from agent/actionEngine.js's ACTION
// layer (no ACTIONS table, no run() functions, no Sammy decision logic) —
// only the raw, already-proven `ps()` PowerShell-exec primitive (exported,
// battle-tested, used by dozens of existing action implementations) and
// plain Node fs. This module's whole purpose is to answer "did it actually
// happen" WITHOUT ever asking Sammy — every function here queries the real
// OS/filesystem directly, independent of whatever Sammy's own reply claims.
//
// Read-only. No function here can change system state.
// ─────────────────────────────────────────────────────────────────────────────
import { ps } from '../actionEngine.js';
import fs from 'fs';

// Common friendly-name -> real process-name mapping for the SAFE allowlisted
// apps this test framework is authorized to touch (docs/testing audit §1,
// founder's own "Notepad/Paint/Calculator/Chrome only, never disruptive").
// Extend this list deliberately, one entry at a time — never a blind guess.
const PROCESS_ALIASES = {
  chrome: 'chrome', notepad: 'notepad', calculator: 'CalculatorApp', calc: 'CalculatorApp',
  paint: 'mspaint', edge: 'msedge', spotify: 'Spotify', explorer: 'explorer',
};

function resolveProcessName(name) {
  const key = String(name || '').toLowerCase().trim();
  return PROCESS_ALIASES[key] || key;
}

// processExists(name) — real, independent check via Get-Process. Returns
// {exists, pids, titles} — never a boolean-only answer, so a caller can see
// WHICH windows/pids were actually found (evidence, not a verdict).
export async function processExists(name) {
  const proc = resolveProcessName(name);
  const out = await ps(
    `Get-Process -Name '${proc.replace(/'/g, "''")}' -ErrorAction SilentlyContinue | ` +
    `Select-Object Id, MainWindowTitle | ConvertTo-Json -Compress`
  ).catch(() => '');
  const trimmed = (out || '').trim();
  if (!trimmed) return { exists: false, pids: [], titles: [] };
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return { exists: false, pids: [], titles: [], raw: trimmed }; }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return {
    exists: rows.length > 0,
    pids: rows.map((r) => r.Id).filter((x) => x != null),
    titles: rows.map((r) => r.MainWindowTitle).filter(Boolean),
  };
}

// windowExists(titlePattern) — real, independent check for ANY open window
// whose title matches a regex-ish substring, across every process, not just
// one. Complements processExists (a process can exist with no visible window
// yet, e.g. still launching).
export async function windowExists(titlePattern) {
  const out = await ps(
    `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress`
  ).catch(() => '');
  const trimmed = (out || '').trim();
  if (!trimmed) return { exists: false, matches: [] };
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return { exists: false, matches: [], raw: trimmed }; }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const re = new RegExp(titlePattern, 'i');
  const matches = rows.filter((r) => re.test(r.MainWindowTitle || ''));
  return { exists: matches.length > 0, matches: matches.map((m) => ({ pid: m.Id, process: m.ProcessName, title: m.MainWindowTitle })) };
}

// foregroundProcessName() — real, independent read of whichever process
// currently owns the foreground window, via a plain Win32 call — same
// primitive class as agent/actionEngine.js's own foregroundTitle(), but this
// is a SEPARATE, independently-written query, not a re-export of Sammy's own
// function (deliberate — an oracle that calls the system-under-test's own
// helper to verify the system-under-test is not independent).
export async function foregroundProcessName() {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Fg2 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$h = [Fg2]::GetForegroundWindow()
$pid = 0
[Fg2]::GetWindowThreadProcessId($h, [ref]$pid) | Out-Null
(Get-Process -Id $pid -ErrorAction SilentlyContinue).ProcessName`;
  const out = await ps(script).catch(() => '');
  return (out || '').trim();
}

// fileExistsReal(path) — pure Node fs, no PowerShell needed, but kept in
// this module so every "did it really happen" check lives in one place with
// one calling convention. Real stat data returned as evidence, not a guess.
export function fileExistsReal(path) {
  try {
    const st = fs.statSync(path);
    return { exists: true, size: st.size, mtime: st.mtimeMs, isFile: st.isFile(), isDir: st.isDirectory() };
  } catch {
    return { exists: false };
  }
}
