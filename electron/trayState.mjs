// electron/trayState.mjs — Phase 18.4 / 22.2: what the tray says. Pure (no Electron import) so it is unit-tested.
// The icon colour and tooltip come from voice/listenState.js, which reports the mic as listening ONLY when a page says its mic is open.

export const STATE_COLOR = {
  listening: [46, 204, 113],      // green: the mic is really open
  not_listening: [241, 196, 15],  // yellow: allowed, but no page has its mic open
  paused: [243, 156, 18],         // orange
  quiet: [142, 124, 195],         // purple
  mic_off: [231, 76, 60],         // red
  off: [127, 140, 141],           // grey: not enabled / not asked
};

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function statusText(snap) {
  const w = snap.working ? ' · working' : '';
  switch (snap.state) {
    case 'listening': return `Listening for “Hey Sammy”${w}`;
    case 'not_listening': return `Allowed, but the mic is not open${w}`;
    case 'paused': return `Paused until ${clock(snap.pausedUntil)}${w}`;
    case 'quiet': return `Quiet hours (${snap.quiet.start}–${snap.quiet.end})${w}`;
    case 'mic_off': return `Mic off until you turn it on${w}`;
    default: return `Listening is off${snap.consent?.asked ? '' : ' (not asked yet)'}${w}`;
  }
}

/** 16x16 BGRA bitmap of a filled dot (for nativeImage.createFromBitmap; Windows wants BGRA). Anti-aliased edge. */
export function dotBitmap(rgb, size = 16) {
  const buf = Buffer.alloc(size * size * 4), c = (size - 1) / 2, r = size / 2 - 1;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.hypot(x - c, y - c), a = Math.max(0, Math.min(1, r - d + 0.5)), i = (y * size + x) * 4;
    buf[i] = rgb[2]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[0]; buf[i + 3] = Math.round(a * 255);
  }
  return buf;
}

/** The menu as plain data: { id, label, type?, enabled?, checked? }. main.mjs maps `id` to a handler. */
export function trayModel(snap, tasks = []) {
  const paused = snap.state === 'paused';
  const items = [
    { id: 'status', label: statusText(snap), enabled: false },
    { type: 'separator' },
    paused || snap.micOff
      ? { id: 'resume', label: paused ? 'Resume listening' : 'Turn the mic on' }
      : { id: 'pause1h', label: 'Pause listening for 1 hour' },
    snap.micOff ? null : { id: 'micoff', label: 'Mic off until I turn it on' },
    { id: 'quiet', label: `Quiet hours ${snap.quiet.start}–${snap.quiet.end}`, type: 'checkbox', checked: Boolean(snap.quiet.enabled) },
    { type: 'separator' },
  ].filter(Boolean);
  if (tasks.length) {
    for (const t of tasks.slice(0, 5)) {
      const name = String(t.goal || 'task').replace(/\s+/g, ' ').slice(0, 42);
      items.push({ id: `show:${t.missionId || ''}`, label: `${name}${t.state === 'waiting' ? ' (waiting)' : ''} — Show me` });
      if (t.missionId) items.push({ id: `stop:${t.missionId}`, label: `Stop “${name.slice(0, 24)}”` });
    }
    items.push({ type: 'separator' });
  }
  items.push({ id: 'show', label: 'Show Sammy' }, { id: 'privacy', label: 'Privacy and first-run choices…' }, { type: 'separator' }, { id: 'quit', label: 'Quit Sammy' });
  const n = tasks.length;
  return {
    color: STATE_COLOR[snap.state] || STATE_COLOR.off,
    tooltip: `Sammy — ${statusText(snap)}${n ? ` — ${n} task${n > 1 ? 's' : ''} running` : ''}`.slice(0, 120),   // Windows truncates tooltips at ~127 chars
    items,
  };
}
