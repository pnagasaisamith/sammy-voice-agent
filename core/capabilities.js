// ── Platform capability registry ────────────────────────────────────────────
// One process is either the local Windows install (device control available —
// it IS the machine being controlled) or a hosted deployment (SAMMY_MODE=
// hosted — there is no "this machine" to control on a remote user's behalf).
// The future frontend asks "what can this device actually do?" via
// GET /api/capabilities instead of assuming; the web tier must never pretend
// to have Windows-only powers (WEB-004).
export const CAPABILITY_REGISTRY = {
  'system.volume':        { web: false, windows: true,  permission: 'system_control', description: 'Change system volume' },
  'system.brightness':    { web: false, windows: true,  permission: 'system_control', description: 'Change screen brightness' },
  'system.lock':           { web: false, windows: true,  permission: 'system_control', description: 'Lock the screen' },
  'system.screenshot':     { web: false, windows: true,  permission: 'system_control', description: 'Take a screenshot' },
  'app.open':              { web: false, windows: true,  permission: 'system_control', description: 'Open an installed application' },
  'media.control':         { web: false, windows: true,  permission: 'system_control', description: 'Play/pause/skip media via global keys' },
  'scene.run':             { web: false, windows: true,  permission: 'system_control', description: 'Run a multi-step device scene' },
  'browser.open_url':      { web: true,  windows: true,  permission: null, description: 'Open a website' },
  'chat.stream':           { web: true,  windows: true,  permission: null },
  'voice.stt':             { web: true,  windows: true,  permission: 'microphone' },
  'voice.tts':             { web: true,  windows: true,  permission: null },
  'voice.clone':           { web: false, windows: true,  permission: 'voice_clone_consent', description: 'Local voice cloning (CPU-heavy, desktop only today)' },
  'memory.read':           { web: true,  windows: true,  permission: null },
  'memory.write':          { web: true,  windows: true,  permission: null },
  'schedule.alarm.os':     { web: false, windows: true,  permission: 'system_control', description: 'Real OS-level alarm (Task Scheduler)' },
  'schedule.reminder.inapp': { web: true, windows: true, permission: null },
  'guardian.background':  { web: false, windows: true,  permission: 'background_operation', description: '24/7 background Guardian monitoring' },
  'files.local':            { web: false, windows: true, permission: 'file_access' },
  'backup.cloud':          { web: true,  windows: true,  permission: null },
  'installation.claim':    { web: true,  windows: true,  permission: null },
};

// The platform THIS running process is — not per-request, per-deployment.
// A hosted server is always 'web'; a non-hosted server is the local install,
// i.e. 'windows' (the only desktop target that exists today).
export function currentPlatform(hostedMode) {
  return hostedMode ? 'web' : 'windows';
}

export function canUse(capability, hostedMode) {
  const cap = CAPABILITY_REGISTRY[capability];
  if (!cap) return { known: false, allowed: false };
  const platform = currentPlatform(hostedMode);
  return { known: true, allowed: !!cap[platform], permission: cap.permission || null, description: cap.description || '' };
}

export function resolvedRegistry(hostedMode) {
  const platform = currentPlatform(hostedMode);
  const out = {};
  for (const [key, cap] of Object.entries(CAPABILITY_REGISTRY)) {
    out[key] = { allowed: !!cap[platform], permission: cap.permission || null, description: cap.description || '' };
  }
  return out;
}
