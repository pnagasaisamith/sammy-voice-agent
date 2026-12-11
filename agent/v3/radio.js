// agent/v3/radio.js - turn Wi-Fi or Bluetooth on or off, the same way the Windows quick-settings toggles do
// (Windows.Devices.Radios). The result is read back from Windows after the change, never assumed.
//
// Listing the radios was checked live on 2026-12-07 (Wi-Fi and Bluetooth found, ~1.7 s). Switching was NOT tested on the
// owner's machine (it would cut the connection mid-session); the code reports the state Windows gives back, so a failure
// shows up as "still on/off", not as a false "done".

import { isFromPhone, CUTS_OFF } from './fromPhone.js';
import { execFile } from 'node:child_process';

const PS_EXE = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';

const script = (kind, want) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
[Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null
$access = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
$r = $radios | Where-Object { $_.Kind -eq '${kind}' } | Select-Object -First 1
if (-not $r) { 'MISSING'; exit }
${want ? `if ('${want}' -ne "$($r.State)") { $res = Await ($r.SetStateAsync([Windows.Devices.Radios.RadioState]::${want})) ([Windows.Devices.Radios.RadioAccessStatus]); Start-Sleep -Milliseconds 400 }` : ''}
$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
$r = $radios | Where-Object { $_.Kind -eq '${kind}' } | Select-Object -First 1
"STATE=$($r.State)|ACCESS=$access|RES=$res"`;

function runPs(text, timeoutMs = 12000) {
  return new Promise((resolve) => {
    execFile(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', text], { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => resolve({ err, out: String(stdout || '').trim() }));
  });
}

const KIND = { wifi: 'WiFi', bluetooth: 'Bluetooth' };
const NAME = { wifi: 'Wi-Fi', bluetooth: 'Bluetooth' };

/** device: 'wifi'|'bluetooth'; state: 'on'|'off'|undefined (undefined = just report). */
export async function setRadio(device, state, run = runPs) {
  if (device === 'wifi' && state === 'off' && isFromPhone()) return { handled: true, ok: false, message: CUTS_OFF };
  const kind = KIND[device];
  if (!kind) return { handled: false };
  const want = state === 'on' ? 'On' : state === 'off' ? 'Off' : '';
  const { err, out } = await run(script(kind, want));
  if (/MISSING/.test(out)) return { handled: true, ok: false, message: `This PC has no ${NAME[device]} radio.` };
  const now = out.match(/STATE=(\w+)/)?.[1];
  if (!now) return { handled: true, ok: false, message: `I couldn't reach the ${NAME[device]} switch${err ? ` (${String(err.message || err).slice(0, 60)})` : ''}.` };
  if (!want) return { handled: true, ok: true, message: `${NAME[device]} is ${now.toLowerCase()}.` };
  if (now === want) return { handled: true, ok: true, message: `${NAME[device]} is ${want.toLowerCase()}.` };
  const denied = /ACCESS=(DeniedByUser|DeniedBySystem)/.test(out) || /RES=(DeniedByUser|DeniedBySystem)/.test(out);
  return { handled: true, ok: false, message: `${NAME[device]} is still ${now.toLowerCase()}${denied ? ': Windows did not allow me to switch it' : ''}. You can use the quick settings in the taskbar.` };
}

/** "wifi on", "bluetooth band karo", "turn off wifi", "wifi chalu kar do" -> { device, state } or null. */
export function parseRadio(text) {
  const s = String(text || '').toLowerCase().replace(/[.!?]/g, '').trim();
  const dev = /\b(wi-?fi|wifi|wireless)\b/.test(s) ? 'wifi' : /\bblue\s*tooth\b/.test(s) ? 'bluetooth' : null;
  if (!dev) return null;
  const rest = s.replace(/\b(wi-?fi|wifi|wireless|blue\s*tooth|the|my|please|plz|sammy|ko|ka|kar ?do|karo|kardo|do|cheyyi|chey|cheyandi|cheyyandi|konchem)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const on = /^(turn on|switch on|enable|on|chalu|start|connect|activate)$/.test(rest);
  const off = /^(turn off|switch off|disable|off|band|bandh|stop|disconnect|deactivate|aapu|aapeyyi|aapey|aapandi)$/.test(rest);
  return on ? { device: dev, state: 'on' } : off ? { device: dev, state: 'off' } : null;
}
