// core/audioState.js — read-only exact system volume/mute snapshot via
// Windows Core Audio COM interop (IAudioEndpointVolume). Built ONLY to
// CAPTURE state for the revert-on-failure safety net in
// core/executionEngine.js (GOD-MODE DESKTOP CONTROLS, founder directive,
// 2026-07-18) — actual volume/mute CHANGES still go through the existing,
// proven key-simulation actions in agent/actionEngine.js (vkTap/vkRepeat,
// used by the mute/volume_set/volume_dir actions). This file never calls a
// COM setter, so a failure here can never itself leave the system's real
// audio state stuck somewhere new.
import { ps } from '../agent/actionEngine.js';

// Guarded with a PSTypeName existence check because agent/actionEngine.js's
// ps() runs every call through ONE persistent PowerShell host process — a
// second Add-Type for the same type name in that same process throws
// "type already exists" without this guard.
const READ_SCRIPT = `
if (-not ([System.Management.Automation.PSTypeName]'SammyAudioProbe').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int NotImpl1(); int NotImpl2(); int NotImpl3(); int NotImpl4();
  int SetMasterVolumeLevelScalar(float fLevel, Guid ctx);
  int NotImpl5();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int NotImpl6(); int NotImpl7(); int NotImpl8(); int NotImpl9();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid ctx);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, out IAudioEndpointVolume ep); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int NotImpl(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ep); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class SammyAudioProbe {
  public static void Read(out float vol, out bool muted) {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);
    var iid = typeof(IAudioEndpointVolume).GUID;
    IAudioEndpointVolume ep; dev.Activate(ref iid, 23, IntPtr.Zero, out ep);
    ep.GetMasterVolumeLevelScalar(out vol);
    ep.GetMute(out muted);
  }
}
'@ -ErrorAction Stop
}
$v = 0.0; $m = $false
[SammyAudioProbe]::Read([ref]$v, [ref]$m)
"$v|$m"
`;

// Returns { volume: 0-100, muted: bool } or null on any failure — best-effort,
// must never block or delay the real action it's protecting.
export async function readAudioState() {
  try {
    const raw = await ps(READ_SCRIPT, 5000);
    const [volStr, muteStr] = String(raw || '').trim().split('|');
    const volume = Math.round(parseFloat(volStr) * 100);
    if (!Number.isFinite(volume)) return null;
    return { volume, muted: /true/i.test(muteStr || '') };
  } catch {
    return null;
  }
}
